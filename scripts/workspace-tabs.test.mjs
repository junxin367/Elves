import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { desktopImagePattern } from "../assets/harness/local-inputs.js";
import { applyWorkspaceFileIcon } from "../assets/harness/ui/file-icons.js";
import { MOTION_ENTER_FALLBACK_MS, MOTION_EXIT_FALLBACK_MS, computePanelExitDurationMs } from "../assets/harness/ui/motion.js";
import {
  MOBILE_SCREEN_ENTER_DURATION_MS,
  MOBILE_SCREEN_EXIT_DURATION_MS,
  MOBILE_SCREEN_FALLBACK_MS,
  PANEL_EXIT_MIN_DURATION_MS,
  PANEL_EXIT_RATIO,
} from "../assets/harness/ui/mobile-screen.js";
import { normalizeSessionStatus, sessionStatusPresentation } from "../assets/harness/session-status.js";
import { formatDateTime, formatDurationMs, formatResponsiveDateTimeParts } from "../assets/harness/format.js";
import { buildTaskActionDescriptors, describeTaskObject } from "../assets/harness/core/object-capabilities.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";

// 统一追踪每个测试创建的隔离 ESM loader 与清理函数，afterEach 按 LIFO 先释放实例再还原 globalThis，防止异步微任务或钩子泄漏。
const activeCleanups = [];
function trackCleanup(fn) {
  activeCleanups.push(fn);
  return () => {
    const idx = activeCleanups.indexOf(fn);
    if (idx >= 0) activeCleanups.splice(idx, 1);
    fn();
  };
}
function trackLoader(loader) {
  return trackCleanup(() => loader.dispose());
}
afterEach(() => {
  while (activeCleanups.length) {
    try {
      activeCleanups.pop()();
    } catch {}
  }
});

function keyframeStepMap(sheet, name, key) {
  const kf = sheet.getKeyframes(name)[0];
  assert.ok(kf, `须定义 @keyframes ${name}`);
  const step = kf.steps.find(s => s.keys.includes(key));
  assert.ok(step, `@keyframes ${name} 须包含 ${key} 关键帧`);
  return new Map(step.declarations.map(d => [d.prop, d.value]));
}

// 轻量运行时 DOM 节点工厂，供行为化模块测试共用（不依赖源码正则）。
function makeBehaviorNode(tag = "div", className = "") {
  const classes = new Set(
    String(className || "")
      .split(/\s+/)
      .filter(Boolean),
  );
  const attrs = new Map();
  const styleProps = new Map();
  const listeners = new Map();
  const el = {
    nodeType: 1,
    tagName: String(tag || "div").toUpperCase(),
    id: "",
    type: "",
    value: "",
    href: "",
    src: "",
    alt: "",
    title: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    inert: false,
    disabled: false,
    open: false,
    checked: false,
    readOnly: false,
    isConnected: true,
    tabIndex: 0,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 600,
    clientWidth: 480,
    clientHeight: 600,
    offsetWidth: 480,
    offsetHeight: 600,
    dataset: {},
    children: [],
    parentElement: null,
    get firstElementChild() {
      return el.children[0] || null;
    },
    get childElementCount() {
      return el.children.length;
    },
    get className() {
      return [...classes].join(" ");
    },
    set className(v) {
      classes.clear();
      for (const c of String(v || "")
        .split(/\s+/)
        .filter(Boolean))
        classes.add(c);
    },
    classList: {
      add(...names) {
        names.forEach(n => {
          if (n) classes.add(n);
        });
      },
      remove(...names) {
        names.forEach(n => classes.delete(n));
      },
      contains: n => classes.has(n),
      toggle(n, force) {
        const next = force === undefined ? !classes.has(n) : !!force;
        if (next) classes.add(n);
        else classes.delete(n);
        return next;
      },
    },
    style: new Proxy(
      {},
      {
        get(target, prop) {
          if (prop === "setProperty") return (k, v) => styleProps.set(k, String(v));
          if (prop === "getPropertyValue") return k => styleProps.get(k) || "";
          if (prop === "removeProperty") return k => styleProps.delete(k);
          return target[prop] ?? "";
        },
        set(target, prop, v) {
          target[prop] = v;
          return true;
        },
      },
    ),
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "id") el.id = String(v);
      if (k === "href") el.href = String(v);
    },
    getAttribute(k) {
      if (attrs.has(k)) return attrs.get(k);
      if (k === "href" && el.href) return el.href;
      if (k === "src" && el.src) return el.src;
      return null;
    },
    removeAttribute(k) {
      attrs.delete(k);
      if (k === "src") el.src = "";
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    append(...items) {
      for (const item of items) {
        if (item && typeof item === "object") {
          if (item.parentElement && item.parentElement !== el) {
            item.parentElement.children = item.parentElement.children.filter(c => c !== item);
          }
          item.parentElement = el;
          el.children.push(item);
        }
      }
    },
    prepend(...items) {
      const objs = items.filter(x => x && typeof x === "object");
      for (const item of objs) item.parentElement = el;
      el.children.unshift(...objs);
    },
    insertBefore(item, ref) {
      if (item && typeof item === "object") {
        item.parentElement = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, item);
        else el.children.push(item);
      }
      return item;
    },
    removeChild(item) {
      el.children = el.children.filter(c => c !== item);
      if (item && typeof item === "object") item.parentElement = null;
      return item;
    },
    replaceChildren(...items) {
      for (const c of el.children) if (c && typeof c === "object") c.parentElement = null;
      el.children = [];
      el.append(...items);
    },
    replaceWith(...items) {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) {
        const objs = items.filter(x => x && typeof x === "object");
        objs.forEach(o => {
          o.parentElement = el.parentElement;
        });
        siblings.splice(idx, 1, ...objs);
      }
      el.parentElement = null;
    },
    before(...items) {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) {
        const objs = items.filter(x => x && typeof x === "object");
        objs.forEach(o => {
          o.parentElement = el.parentElement;
        });
        siblings.splice(idx, 0, ...objs);
      }
    },
    after(...items) {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) {
        const objs = items.filter(x => x && typeof x === "object");
        objs.forEach(o => {
          o.parentElement = el.parentElement;
        });
        siblings.splice(idx + 1, 0, ...objs);
      }
    },
    remove() {
      if (el.parentElement) {
        el.parentElement.children = el.parentElement.children.filter(c => c !== el);
        el.parentElement = null;
      }
      el.isConnected = false;
    },
    contains(target) {
      if (!target) return false;
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel) {
      return String(sel || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .some(part => {
          const negations = [];
          const base = part
            .replace(/:not\(([^)]+)\)/g, (_m, inner) => {
              negations.push(inner.trim());
              return "";
            })
            .trim();
          if (negations.some(neg => el.matches(neg))) return false;
          if (!base) return true;
          let rest = base;
          const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)\]/g)].map(m => m[1]);
          rest = rest.replace(/\[[^\]]+\]/g, "");
          for (const attr of attrMatches) {
            if (attr === "hidden" && !el.hidden) return false;
            else if (attr === "inert" && !el.inert) return false;
            else if (attr === "open" && !el.open) return false;
            else if (!["hidden", "inert", "open"].includes(attr) && !attrs.has(attr)) return false;
          }
          const classParts = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
          rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "");
          for (const c of classParts) if (!classes.has(c)) return false;
          const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
          if (idMatch) {
            if (el.id !== idMatch[1]) return false;
            rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
          }
          if (rest && el.tagName !== rest.toUpperCase()) return false;
          return true;
        });
    },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (child && typeof child === "object") {
            if (typeof child.matches === "function" && child.matches(sel)) out.push(child);
            walk(child);
          }
        }
      };
      walk(el);
      return out;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    click() {
      const ev = { preventDefault() {}, stopPropagation() {} };
      el.onclick?.(ev);
      el.dispatch("click", ev);
    },
    focus() {},
    blur() {},
    showModal() {
      el.open = true;
    },
    close() {
      if (!el.open) return;
      el.open = false;
      el.onclose?.();
      el.dispatch("close");
    },
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: el.clientWidth,
      height: el.clientHeight,
      right: el.clientWidth,
      bottom: el.clientHeight,
    }),
    getClientRects: () => [{ width: el.clientWidth, height: el.clientHeight }],
    getAnimations: () => [],
    listeners,
  };
  return el;
}

// 隔离加载真实 ui/icons.js，验证指定名称图标的实际渲染路径。
async function renderRealIconMarkup(name) {
  const loader = createHarnessModuleLoader({
    globals: {
      document: {
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
      },
    },
  });
  trackLoader(loader);
  const { icon } = await loader.importModule("ui/icons.js");
  const svg = icon(name);
  return String(svg?.innerHTML || "");
}

// 隔离执行真实 features/shell.js::shell()，捕获主壳对 sessionTools、sessionMenu 与 syncSidebarLayout 的真实运行时接线。
async function mountShellWiringProbe() {
  const domBySelector = new Map();
  const getSelNode = sel => {
    if (!domBySelector.has(sel)) {
      const node = makeBehaviorNode(sel.includes("button") ? "button" : "div");
      if (sel.startsWith("#")) node.id = sel.slice(1);
      else if (sel.startsWith(".")) node.classList.add(sel.slice(1));
      domBySelector.set(sel, node);
    }
    return domBySelector.get(sel);
  };
  const videoPreviewCalls = [];
  const prepareTunnelSentinel = function prepareRemoteTunnelAccessStub() {};
  let sessionToolsOpts = null;
  let sessionMenuOpts = null;
  let capturedSyncSidebarLayout = null;
  let mobileOverlayActive = false;
  const mainPaneState = {
    selectedId: "main-thread",
    creating: false,
    thread: { id: "main-thread", backend: "codex" },
    threadReadFailed: false,
  };
  const docBody = makeBehaviorNode("body");
  const doc = {
    hidden: false,
    body: docBody,
    head: makeBehaviorNode("head"),
    documentElement: makeBehaviorNode("html"),
    activeElement: null,
    createElement: tag => makeBehaviorNode(tag),
    createElementNS: (_ns, tag) => makeBehaviorNode(tag),
    createTextNode: text => ({ textContent: String(text ?? "") }),
    getElementById: id => getSelNode(`#${id}`),
    querySelector: sel => getSelNode(sel),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: sel => getSelNode(sel),
        element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
        button: (text, label, onClick, cls) => {
          const b = Object.assign(makeBehaviorNode("button", cls), { textContent: text });
          if (label) b.setAttribute("aria-label", label);
          if (onClick) b.onclick = onClick;
          return b;
        },
      },
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 16 * 1024,
        videoPreviewMarkup: () => "",
        openVideoPreview: (...args) => {
          videoPreviewCalls.push(args);
          return { close() {} };
        },
        bindMediaPreviewDismiss: () => () => {},
        bindMessageVideos() {},
        closeActiveMediaPreviews() {},
        fitMediaPreview: () => ({ resize() {}, update() {}, dispose() {} }),
        mediaPreviewContainsPoint: () => false,
        retryOriginalImage() {},
        loadAttachmentThumbnail() {},
        safeInlineImageSource: () => "",
        setVideoPreviewObserver() {},
        composerLocalInputsSupported: () => false,
        attachmentsFromRemoteImages: () => [],
        attachmentsFromQueuedMessage: async () => [],
        renderQueuedMessageAttachments: () => makeBehaviorNode("div"),
        renderMessageFileAttachment: () => makeBehaviorNode("div"),
        createComposerAttachmentsController: () => ({}),
      },
      "channels.js": {
        WORKSPACE_READ_ENDPOINTS: [],
        WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
        measurementsExcludingOrigin: (_o, list) => list || [],
        prepareRemoteTunnelAccess: prepareTunnelSentinel,
        clearRemoteChannels() {},
        remoteChannelRoutes: () => [],
        setRemoteChannelMeasurements() {},
        remoteMediaCandidates: p => [p],
        remoteMediaUrl: s => s,
        validateRemoteReceipt: () => true,
        requestRemote: async () => ({}),
        sendRemoteMessage: async () => ({}),
        raceRemoteRead: async () => ({}),
        activateRemoteChannels() {},
        observeChannelConfiguration: () => () => {},
        applyChannelConfiguration() {},
        handleRemoteChannelEvent() {},
        ChannelEventMerger: class {},
        decodeWsBinaryJsonFrame: async () => null,
        setReadOverWsBridge() {},
        requestReadOverWs: async () => null,
        createChannelEventStream: () => ({}),
      },
      "background-tasks.js": {
        normalizeBackgroundTasks: () => [],
        backgroundTaskCount: () => 0,
        taskNoticeText: () => "",
        visibleTaskTurn: () => false,
        preserveBackgroundTaskSnapshot: t => t,
        updateSessionMenuAria() {},
        watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose() {}, observe() {} }),
      },
      "features/main-navigation.js": {
        mainNavigationItems: [],
        isElvesClient: () => true,
        showConversationPage: () => true,
        disposeMainNavigation() {},
        mountMainNavigation() {},
      },
      "features/session/open-in.js": {
        clientOpenInContext: () => ({}),
        applicationIcon: () => makeBehaviorNode("span"),
        mountWorkspaceOpenIn: () => ({ dispose() {} }),
        threadOpenInMenu: () => [],
        fileOpenInMenu: () => [],
        projectOpenInExplorer: async () => {},
      },
      "features/conversation/conversation-pane.js": {
        createSessionPanel: () => {
          const refMap = new Map([["messages", getSelNode("#messages")]]);
          const refs = new Proxy(
            {},
            {
              get(_t, prop) {
                if (!refMap.has(prop)) refMap.set(prop, makeBehaviorNode("div"));
                return refMap.get(prop);
              },
            },
          );
          return new Proxy(
            {
              id: "main",
              mode: "main",
              state: mainPaneState,
              get threadId() {
                return mainPaneState.selectedId;
              },
              get creating() {
                return mainPaneState.creating;
              },
              composerScroll: null,
              widthAnchor: { invalidate() {}, dispose() {} },
              taskPlanScroll: { dispose() {} },
              refs,
              elements: { messages: getSelNode("#messages") },
              dispose() {},
              setThread(v) {
                mainPaneState.thread = v;
              },
            },
            {
              get(target, prop) {
                return prop in target ? target[prop] : () => {};
              },
            },
          );
        },
      },
      "features/session/lazy-session-tools.js": {
        mountLazySessionTools: opts => {
          sessionToolsOpts = opts;
          return {
            hasMobileOverlay: () => mobileOverlayActive,
            syncReaderBounds() {},
            dispose() {},
            updateContext() {},
            open() {},
            openSubagents() {},
            openTask() {},
            openTaskRecords() {},
            updateThreadTitle() {},
            updateThreadStatus() {},
            updateSubagents() {},
            closeThread() {},
          };
        },
      },
      "session-menu.js": {
        mountSessionMenu: opts => {
          sessionMenuOpts = opts;
          return {
            dispose() {},
            close() {},
            updateContext() {},
            updateSideThreadState() {},
            getSubagentsSnapshot: () => null,
            canCreateSideThread: () => true,
            isOpen: () => false,
            isSuspended: () => false,
          };
        },
      },
    },
    globals: {
      document: doc,
      window: win,
      matchMedia: win.matchMedia,
      getComputedStyle: win.getComputedStyle,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      location: { href: "http://127.0.0.1/", pathname: "/", hash: "" },
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      CustomEvent: class {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    },
  });
  trackLoader(loader);
  const actionsMod = await loader.importModule("core/actions.js");
  actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
  const stateMod = await loader.importModule("core/state.js");
  stateMod.setSession({
    transport: "desktop",
    readOnly: false,
    device: { id: "dev-1", createdAtMs: 100 },
    capabilities: { serviceSubagents: true, serviceSideThreads: true },
  });
  stateMod.setConnected(true);
  const paneRegistryMod = await loader.importModule("core/pane-registry.js");
  const shellStateMod = await loader.importModule("features/shell-state.js");
  const origSetSync = shellStateMod.setSyncRelatedSidebarLayout;
  const relatedStateMod = await loader.importModule("features/session/related-state.js");
  const shellMod = await loader.importModule("features/shell.js");
  shellMod.shell();
  paneRegistryMod.registerMainConversationPane({
    id: "main",
    mode: "main",
    state: mainPaneState,
    refs: { composerInput: makeBehaviorNode("div") },
    elements: { messages: getSelNode("#messages") },
    dispose() {},
    setThread(v) {
      mainPaneState.thread = v;
    },
  });
  capturedSyncSidebarLayout = shellStateMod.syncRelatedSidebarLayout;
  assert.equal(typeof origSetSync, "function");
  return {
    sessionToolsOpts,
    sessionMenuOpts,
    syncSidebarLayout: capturedSyncSidebarLayout,
    videoPreviewCalls,
    prepareTunnelSentinel,
    sidebarPanel: getSelNode("#session-sidebar"),
    conversationEl: getSelNode(".conversation"),
    mainPaneState,
    relatedStateMod,
    setMobileOverlay(active) {
      mobileOverlayActive = Boolean(active);
    },
  };
}

async function harness({
  desktop = true,
  android = false,
  createSideThread,
  openImagePreview,
  openVideoPreview,
  onSideThreadRead,
  onSideThreadState,
  onMobileOverlayChange,
  requestRemote: customRequestRemote,
  mobileScreenMocks = null,
} = {}) {
  const renderers = [],
    panes = [],
    disk = new Map(),
    observers = [],
    messageListeners = new Set();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const mutationObservers = new Set();
  const notifyMutations = target => {
    for (const obs of [...mutationObservers]) {
      if (obs.targets.has(target)) obs.cb([{ target }]);
    }
  };
  class Element {
    constructor(tag, className = "", text = "") {
      this.tag = tag;
      this.tagName = String(tag || "div").toUpperCase();
      this.nodeType = 1;
      this.className = className;
      this._text = String(text ?? "");
      this.children = [];
      this.attributes = new Map();
      this.events = new Map();
      this.dataset = {};
      this._hidden = false;
      this._inert = false;
      this.disabled = false;
      this.isConnected = true;
      this.tabIndex = 0;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      const values = new Map();
      this.style = {
        values,
        setProperty: (key, value) => values.set(key, value),
        getPropertyValue: key => values.get(key) || "",
        removeProperty: key => values.delete(key),
      };
      this.classList = {
        toggle: (name, force) => {
          const names = new Set(this.className.split(" ").filter(Boolean));
          const include = force ?? !names.has(name);
          if (include) names.add(name);
          else names.delete(name);
          this.className = [...names].join(" ");
          return include;
        },
        add: (...names) => names.forEach(name => this.classList.toggle(name, true)),
        remove: (...names) => names.forEach(name => this.classList.toggle(name, false)),
        contains: name => this.className.split(" ").includes(name),
      };
    }
    get hidden() {
      return this._hidden;
    }
    set hidden(value) {
      const next = Boolean(value);
      if (this._hidden === next) return;
      this._hidden = next;
      notifyMutations(this);
    }
    get inert() {
      return this._inert;
    }
    set inert(value) {
      const next = Boolean(value);
      if (this._inert === next) return;
      this._inert = next;
      notifyMutations(this);
    }
    get textContent() {
      return this._text + this.children.map(child => (typeof child === "string" ? child : child?.textContent || "")).join("");
    }
    set textContent(value) {
      this._text = String(value ?? "");
      this.children = [];
    }
    get parentElement() {
      return this.parent || null;
    }
    append(...children) {
      for (const child of children) {
        if (child == null) continue;
        if (typeof child === "string") {
          this._text += child;
          continue;
        }
        if (child.nodeType === 11) {
          this.append(...child.children);
          child.children = [];
          continue;
        }
        if (child.parent) child.parent.children = child.parent.children.filter(value => value !== child);
        child.parent = this;
        this.children.push(child);
      }
    }
    prepend(...children) {
      for (const child of [...children].reverse()) {
        if (child == null) continue;
        if (child.parent) child.parent.children = child.parent.children.filter(value => value !== child);
        child.parent = this;
        this.children.unshift(child);
      }
    }
    replaceChildren(...children) {
      this._text = "";
      for (const child of this.children) if (child && typeof child === "object") child.parent = null;
      this.children = [];
      this.append(...children);
    }
    insertBefore(child, anchor) {
      if (child.parent) child.parent.children = child.parent.children.filter(x => x !== child);
      child.parent = this;
      const idx = anchor ? this.children.indexOf(anchor) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
    }
    after(child) {
      if (child.parent) child.parent.children = child.parent.children.filter(value => value !== child);
      child.parent = this.parent;
      this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child);
    }
    remove() {
      this.isConnected = false;
      if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    }
    setAttribute(key, value) {
      this.attributes.set(key, String(value));
    }
    getAttribute(key) {
      return this.attributes.get(key) ?? null;
    }
    removeAttribute(key) {
      this.attributes.delete(key);
    }
    hasAttribute(key) {
      return this.attributes.has(key);
    }
    addEventListener(name, action) {
      this.events.set(name, action);
    }
    removeEventListener(name, action) {
      if (!action || this.events.get(name) === action) this.events.delete(name);
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some(child => child && typeof child.contains === "function" && child.contains(target));
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector === "[hidden],[inert]" && (cur.hidden || cur.inert)) return cur;
        if (selector.startsWith(".") && cur.classList?.contains(selector.slice(1))) return cur;
        cur = cur.parent || null;
      }
      return null;
    }
    querySelector(selector) {
      if (selector.startsWith(":scope > .")) {
        const name = selector.slice(":scope > .".length);
        return this.children.find(child => child.classList?.contains(name)) || null;
      }
      const cls = selector.startsWith(".") ? selector.slice(1) : null;
      const walk = node => {
        for (const child of node.children || []) {
          if (cls && child.classList?.contains(cls)) return child;
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll(selector) {
      const cls = selector.startsWith(".") ? selector.slice(1) : null;
      const result = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (cls && child.classList?.contains(cls)) result.push(child);
          walk(child);
        }
      };
      walk(this);
      return result;
    }
    getBoundingClientRect() {
      return { width: this.width || 0, height: 0, left: 0, top: 0, right: this.width || 0, bottom: 0 };
    }
    scrollIntoView() {}
    focus() {
      document.activeElement = this;
    }
    setPointerCapture(pointer) {
      this.pointer = pointer;
    }
    hasPointerCapture(pointer) {
      return this.pointer === pointer;
    }
    releasePointerCapture() {
      this.pointer = null;
    }
    emit(name, input = {}) {
      const event = {
        target: this,
        preventDefault() {
          this.prevented = true;
        },
        stopPropagation() {},
        ...input,
      };
      this.events.get(name)?.(event);
      return event;
    }
  }
  const node = (tag, className = "", text = "") => new Element(tag, className, text);
  const document = {
    activeElement: null,
    hidden: false,
    body: node("body"),
    documentElement: { dataset: {} },
    createElement: tag => node(tag),
    createDocumentFragment: () => {
      const frag = node("fragment");
      frag.nodeType = 11;
      return frag;
    },
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(name, action) {
      if (!documentListeners.has(name)) documentListeners.set(name, new Set());
      documentListeners.get(name).add(action);
    },
    removeEventListener(name, action) {
      documentListeners.get(name)?.delete(action);
    },
  };
  function renderer(options, kind) {
    const value = {
      options,
      kind,
      calls: [],
      disposed: false,
      open: (...args) => value.calls.push(["open", ...args]),
      openFile: (...args) => value.calls.push(["file", ...args]),
      openChange: (...args) => value.calls.push(["change", ...args]),
      updateContext: () => value.calls.push(["context"]),
      hide: () => value.calls.push(["hide"]),
      close: () => value.calls.push(["close"]),
      dispose: () => {
        value.disposed = true;
      },
    };
    renderers.push(value);
    return value;
  }
  const media = {
    matches: desktop,
    addEventListener(_event, action) {
      this.change = action;
    },
    removeEventListener() {
      this.change = null;
    },
  };
  const workspace = node("div", "workspace"),
    sidebar = node("aside", "sidebar"),
    conversation = node("main", "conversation");
  workspace.clientWidth = 1400;
  sidebar.width = 280;
  workspace.append(sidebar, conversation);
  const trigger = node("button"),
    state = { deviceId: "test-device", cacheScope: "scope-a", threadId: "thread-a" };
  const header = node("header", "conversation-header");
  header.append(trigger);
  conversation.append(header);
  class Observer {
    constructor(action) {
      this.action = action;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  let currentPopup = null;
  // 通过可变 trigger 属性对象使 ESM 静态绑定 activePopup 在 openPopup/closePopup 后实时可见。
  const activePopupRef = { trigger: null };
  const popupHistory = [];
  const openPopup = (popupTrigger, options = {}) => {
    currentPopup = { trigger: popupTrigger, options, menuOptions: popupTrigger.menuOptions };
    activePopupRef.trigger = popupTrigger;
    popupHistory.push(currentPopup);
  };
  const closePopup = (restoreFocus = false) => {
    if (!currentPopup) return;
    const prev = currentPopup;
    currentPopup = null;
    activePopupRef.trigger = null;
    if (restoreFocus && prev.trigger?.isConnected && !prev.trigger?.disabled) prev.trigger.focus?.();
  };
  const historyObj = {
    state: null,
    pushState(s) {
      this.state = s;
    },
    replaceState(s) {
      this.state = s;
    },
    back() {},
  };
  const loc = { href: "http://127.0.0.1:45222/", origin: "http://127.0.0.1:45222" };
  const win = {
    matchMedia: () => media,
    location: loc,
    history: historyObj,
    addEventListener: (name, callback) => {
      if (name === "message") messageListeners.add(callback);
      if (!windowListeners.has(name)) windowListeners.set(name, new Set());
      windowListeners.get(name).add(callback);
    },
    removeEventListener: (name, callback) => {
      if (name === "message") messageListeners.delete(callback);
      windowListeners.get(name)?.delete(callback);
    },
  };
  win.parent = win;
  const defaultRequestRemote = async (reqPath, init, parse) => {
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const resp = customRequestRemote
      ? await customRequestRemote(reqPath, init)
      : {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "/repo",
            revision: "a".repeat(64),
            truncated: false,
            files: [],
          }),
        };
    return typeof parse === "function" ? await parse(resp) : resp;
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        requestReadOverWs: async () => null,
        requestRemote: defaultRequestRemote,
      },
      "session-files.js": {
        createWorkspaceBranch: () => node("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: node("div"), branch: node("span"), set() {}, clear() {} }),
        displayWorkspaceName: value => value,
        displayWorkspacePath: value => value,
        mountPreviewControlsScroll: () => ({ sync() {}, reset() {}, dispose() {} }),
        mountSessionFiles: options => renderer(options, "files"),
        setWorkspaceBranch: () => {},
      },
      "attachments.js": { safeInlineImageSource: value => value },
      "platform.js": { isAndroidContainer: () => android },
      "ui/button.js": {
        createButton: (opts = {}) => {
          const btn = node("button", opts.className || "", opts.label || "");
          if (opts.ariaLabel) btn.setAttribute("aria-label", opts.ariaLabel);
          if (typeof opts.onClick === "function") btn.addEventListener("click", opts.onClick);
          return btn;
        },
      },
      "ui/icons.js": {
        icon: name => Object.assign(node("span", "ui-icon"), { innerHTML: `<svg data-icon="${name || ""}"></svg>` }),
      },
      "ui/input.js": {
        createSearchInput: () => ({
          wrap: node("div"),
          root: node("div"),
          input: node("input"),
          clear: node("button"),
          sync() {},
          dispose() {},
        }),
      },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/popup.js": {
        activePopup: activePopupRef,
        cancelPendingPopup: () => {},
        closePopup,
        openPopup,
        pendingPopup: null,
      },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: () => {},
        cancelMobileScreenExit: () => {},
        clearMobileScreenRoutes: s => ({ ...(s || {}) }),
        enterMobileScreen: el => {
          if (el) {
            el.hidden = false;
            el.inert = false;
          }
        },
        exitMobileScreen: (_el, opts, onDone) => {
          if (_el) {
            _el.hidden = true;
            _el.inert = true;
          }
          opts?.onFinish?.();
          onDone?.();
          return { active: false, flush() {}, cancel() {} };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: () => {},
        restoreMobileScreenFocus: () => {},
        stripRelatedReturnToParent: s => ({ ...(s || {}) }),
        trapMobileScreenTabFocus: () => false,
        ...(mobileScreenMocks || {}),
      },
      "task-views.js": {
        mountTaskLauncher: (host, getContext, choose) => Object.assign(renderer({ workspace: host, getContext }, "launcher"), { choose }),
        mountTaskView: (host, options) => renderer({ ...options, workspace: host }, options.item.kind),
        mountMobileTaskView: (host, options) => renderer({ ...options, workspace: host }, "mobile-task"),
      },
      "subagent-views.js": {
        mountSubagentsView: (host, options) =>
          Object.assign(renderer({ ...options, workspace: host }, "subagents"), {
            applySnapshot: (data, stamp) => {
              renderers.at(-1)?.calls.push(["snapshot", data, stamp]);
            },
          }),
        mountMobileSubagentsView: (host, options) => {
          let suspended = false;
          const base = renderer({ ...options, workspace: host }, "mobile-subagents");
          return Object.assign(base, {
            parentThreadId: options.getContext?.()?.threadId || "",
            isSuspended: () => suspended,
            setSuspended: v => {
              suspended = v;
            },
            applySnapshot: (data, stamp) => base.calls.push(["snapshot", data, stamp]),
            back: () => base.calls.push(["back"]),
            dispose: () => {
              base.disposed = true;
              options.onClose?.();
            },
          });
        },
      },
    },
    globals: {
      document,
      window: win,
      location: loc,
      history: historyObj,
      ResizeObserver: Observer,
      MutationObserver: class {
        constructor(cb) {
          this.cb = cb;
          this.targets = new Set();
          mutationObservers.add(this);
        }
        observe(target) {
          this.targets.add(target);
        }
        disconnect() {
          this.targets.clear();
          mutationObservers.delete(this);
        }
      },
      localStorage: { getItem: key => disk.get(key) ?? null, setItem: (key, value) => disk.set(key, value) },
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame: () => {},
    },
  });
  const releaseLoader = trackLoader(loader);

  function mountConversationPane(paneOptions) {
    const root = node("div", `conversation-pane conversation-pane--${paneOptions.mode}`);
    root.dataset = { mode: paneOptions.mode, threadId: paneOptions.threadId };
    root.title = paneOptions.initialTitle || "";
    paneOptions.container.append(root);
    const pane = {
      ...paneOptions,
      root,
      visible: false,
      opened: false,
      disposed: false,
      focusCalls: 0,
      visibilityHistory: [],
      open() {
        pane.opened = true;
      },
      updateTitle(nextTitle) {
        root.title = nextTitle;
      },
      focusComposer() {
        if (pane.visible && paneOptions.mode === "side") pane.focusCalls++;
      },
      setVisible(value) {
        if (pane.visible === value) return;
        pane.visible = value;
        pane.visibilityHistory.push(value);
      },
      dispose() {
        if (pane.disposed) return;
        pane.disposed = true;
        pane.visible = false;
        root.remove();
      },
    };
    panes.push(pane);
    return pane;
  }

  const { mountSessionTools } = await loader.importModule("session-tools.js");
  const rawApi = mountSessionTools({
    workspace,
    trigger,
    getContext: () => state,
    createSideThread,
    openImagePreview,
    openVideoPreview,
    onSideThreadRead,
    onSideThreadState,
    onMobileOverlayChange,
    mountConversationPane,
  });
  let disposedAll = false;
  const disposeAll = (...args) => {
    if (disposedAll) return;
    disposedAll = true;
    try {
      rawApi.dispose(...args);
    } finally {
      releaseLoader();
    }
  };
  trackCleanup(() => disposeAll());
  const api = {
    ...rawApi,
    dispose: disposeAll,
  };
  const dock = workspace.children.at(-1),
    [separator, toolbar, views, empty] = dock.children;
  const tablist = toolbar.children[0],
    toggle = header.children[1];
  const visibleTabs = () => tablist.children.filter(tab => !tab.hidden);
  const visibleViews = () => views.children.filter(view => !view.hidden);
  const selected = () => visibleTabs().find(tab => tab.children[0].getAttribute("aria-selected") === "true");
  return {
    api,
    state,
    workspace,
    sidebar,
    conversation,
    trigger,
    dock,
    separator,
    views,
    tablist,
    header,
    toolbar,
    toggle,
    empty,
    renderers,
    panes,
    document,
    window: win,
    history: historyObj,
    windowListeners,
    documentListeners,
    media,
    disk,
    observers,
    selected,
    visibleTabs,
    visibleViews,
    messageListeners,
    popup: () => currentPopup,
    popupHistory,
    openPopup,
    closePopup,
    dispose: releaseLoader,
    message: event => {
      for (const callback of [...messageListeners]) callback(event);
    },
  };
}

test("文件标签按类型显示共用图标，专用文件名优先且不改变工具入口图标", async () => {
  const h = await harness();
  for (const [path, kind] of [
    ["assets/PHOTO.PNG", "image"],
    ["assets/demo.mp4", "video"],
    ["sounds/record.wav", "audio"],
    ["docs/guide.pdf", "pdf"],
    ["src/app.ts", "typescript"],
    ["config/settings.json", "config"],
    ["package.json", "package"],
    ["pnpm-lock.yaml", "lock"],
    ["Dockerfile", "docker"],
    ["files/unknown.bin", "file"],
  ]) {
    h.api.openFile(path);
    const symbol = h.selected().children[0].children[0];
    assert.equal(symbol.getAttribute("data-file-icon"), kind);
    assert.equal(symbol.getAttribute("aria-hidden"), "true");
    assert.match(symbol.innerHTML, /stroke-width="1\.3"/);
    assert.match(symbol.style.values.get("--file-icon-light"), /^#[a-f0-9]{6}$/);
    assert.match(symbol.style.values.get("--file-icon-dark"), /^#[a-f0-9]{6}$/);
  }
  h.api.open("files");
  assert.equal(h.selected().children[0].children[0].getAttribute("data-file-icon"), null);
  h.api.open("changes");
  assert.equal(h.selected().children[0].children[0].getAttribute("data-file-icon"), null);
  h.api.dispose();
});

test("桌面文件、变更与详情保留多个标签，重复路径复用，切换保留原视图", async () => {
  const h = await harness({
    requestRemote: async (reqPath, init) => {
      if (String(reqPath).includes("/api/workspace/changes")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "/repo",
            revision: "b".repeat(64),
            truncated: false,
            repositories: [
              { path: "api", root: "/repo/api", fileCount: 1, truncated: false },
              { path: "web", root: "/repo/web", fileCount: 2, truncated: false },
            ],
            files: [
              { repository: "api", path: "src/app.js", section: "unstaged", status: "M" },
              { repository: "web", path: "src/app.js", section: "unstaged", status: "M" },
              { repository: "web", path: "src/app.js", section: "staged", status: "M" },
            ],
          }),
        };
      }
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: "b".repeat(64),
          path: reqBody.path || "src/app.js",
          section: reqBody.section || "unstaged",
          ...(reqBody.repository != null ? { repository: reqBody.repository } : {}),
          kind: "text",
          diff: "+line",
          truncated: false,
        }),
      };
    },
  });
  h.api.open("files");
  const list = h.renderers[0],
    originalView = list.options.workspace;
  originalView.readingPosition = 125;
  list.options.embedded.onOpenFile("src/app.js");
  list.options.embedded.onOpenFile("docs/guide.md", 12);
  assert.equal(h.tablist.children.length, 3);
  assert.equal(h.views.children.length, 3);
  assert.equal(h.conversation.inert, false);
  assert.equal(h.sidebar.inert, false);
  assert.equal(h.dock.hidden, false);
  h.api.openFile("src\\app.js");
  assert.equal(h.tablist.children.length, 3, "重复地址不会建立第二份标签");
  assert.equal(h.renderers[1].options.workspace.hidden, false);
  h.tablist.children[0].children[0].emit("click");
  assert.equal(h.renderers[0].options.workspace, originalView);
  assert.equal(originalView.readingPosition, 125);
  assert.equal(originalView.hidden, false);
  h.api.open("changes");
  // 等待真实 mountSessionToolPages 通过 scheduleLive(0) 拉取变更列表并渲染文件入口。
  await new Promise(resolve => setTimeout(resolve, 20));
  const changesView = h.views.children.at(-1);
  const changeButtons = changesView.querySelectorAll(".session-tools-file");
  assert.equal(changeButtons.length, 3, "变更列表应渲染三个按仓库与分区分隔的文件入口");
  for (const button of changeButtons) button.emit("click");
  assert.equal(h.tablist.children.length, 7, "仓库、分区和文件内容各自独立");
  const calls = h.renderers.map(value => value.calls.length);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, true);
  assert.ok(h.renderers.every(value => !value.disposed));
  assert.equal(h.document.activeElement, h.toggle);
  assert.equal(h.tablist.children.length, 7);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.renderers[0].options.workspace, originalView);
  assert.equal(originalView.readingPosition, 125);
  assert.deepEqual(
    h.renderers.map(value => value.calls.length),
    calls,
    "重新展开不能重新读取或初始化页面",
  );
  h.api.dispose();
  assert.ok(h.renderers.every(value => value.disposed));
});

test("关闭当前标签选择相邻项，键盘与中键关闭不触发聊天导航", async () => {
  const h = await harness();
  h.api.openFile("one.md");
  h.api.openFile("two.md");
  h.api.openFile("three.md");
  const middle = h.tablist.children[1].children[0];
  h.tablist.emit("keydown", { target: middle, key: "Home" });
  assert.equal(h.selected(), h.tablist.children[0]);
  assert.equal(h.document.activeElement, h.selected().children[0]);
  h.tablist.emit("keydown", { target: h.selected().children[0], key: "ArrowRight" });
  assert.equal(h.selected(), h.tablist.children[1]);
  h.tablist.emit("keydown", { target: h.selected().children[0], key: "Delete" });
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.renderers[1].disposed, true);
  assert.equal(h.selected(), h.tablist.children[1]);
  h.tablist.children[1].children[1].emit("click");
  h.tablist.children[0].children[1].emit("click");
  assert.equal(h.dock.hidden, true);
  assert.equal(h.workspace.classList.contains("workspace-reader-open"), false);
  h.api.openFile("one.md");
  h.api.openFile("two.md");
  h.api.openFile("three.md");
  const last = h.selected(),
    first = h.tablist.children[0];
  assert.equal(first.emit("mousedown", { button: 1 }).prevented, true, "中键按下阻止浏览器自动滚屏");
  assert.equal(h.tablist.children.length, 3, "按下时不提前关闭，等待完整中键点击");
  first.emit("auxclick", { button: 0 });
  first.emit("auxclick", { button: 2 });
  assert.equal(h.tablist.children.length, 3, "左键和右键不触发中键关闭");
  assert.equal(first.emit("auxclick", { button: 1 }).prevented, true);
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.selected(), last, "关闭非当前标签不改变选中项");
  assert.equal(h.renderers[3].disposed, true);
  last.emit("auxclick", { button: 1 });
  assert.equal(h.selected(), h.tablist.children[0], "关闭当前标签后选择相邻项");
  h.selected().emit("auxclick", { button: 1 });
  assert.equal(h.tablist.children.length, 0);
  assert.equal(h.dock.hidden, true, "中键关闭最后一个标签后收起面板");
  h.api.dispose();
});

test("标签栏将鼠标竖向滚轮和触控板横向滚动映射到标签，保留浏览器缩放", async () => {
  const h = await harness(),
    bar = h.tablist;
  h.api.openFile("one.md");
  bar.clientWidth = 300;
  bar.scrollWidth = 1000;
  const wheel = values => bar.emit("wheel", { deltaX: 0, deltaY: 0, deltaMode: 0, ...values });
  assert.equal(wheel({ deltaY: 120 }).prevented, true);
  assert.equal(bar.scrollLeft, 120);
  wheel({ deltaX: 80, deltaY: 5 });
  assert.equal(bar.scrollLeft, 200);
  wheel({ deltaY: -3, deltaMode: 1 });
  assert.equal(bar.scrollLeft, 152);
  wheel({ deltaY: 1, deltaMode: 2 });
  assert.equal(bar.scrollLeft, 452);
  wheel({ deltaY: 1000 });
  assert.equal(bar.scrollLeft, 700);
  assert.equal(wheel({ deltaY: 100 }).prevented, true, "到达边缘后也不让滚轮误滚主聊天");
  assert.equal(wheel({ deltaY: -100, ctrlKey: true }).prevented, undefined);
  assert.equal(bar.scrollLeft, 700);
  wheel({ deltaY: -1000 });
  assert.equal(bar.scrollLeft, 0);
  bar.scrollWidth = bar.clientWidth;
  assert.equal(wheel({ deltaY: 50 }).prevented, undefined);
  h.api.dispose();
});

test("拖动及键盘调宽遵守窗口边界，取消恢复，临时窄窗不覆盖已选宽度", async () => {
  const h = await harness();
  h.api.open("files");
  const width = () => Number(h.separator.getAttribute("aria-valuenow"));
  assert.equal(width(), 480);
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 920 });
  h.separator.emit("pointermove", { pointerId: 1, clientX: 800 });
  assert.equal(width(), 600);
  h.separator.emit("pointerup", { pointerId: 1 });
  assert.equal([...h.disk.values()][0], "600");
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 2, clientX: 800 });
  h.separator.emit("pointermove", { pointerId: 2, clientX: 10000 });
  assert.equal(width(), 320);
  h.separator.emit("pointercancel");
  assert.equal(width(), 600);
  h.separator.emit("keydown", { key: "ArrowLeft" });
  assert.equal(width(), 620);
  h.workspace.clientWidth = 900;
  h.observers[0].action();
  assert.equal(width(), 320, "扣除侧栏只剩 620px 时也不再把面板缩到一半");
  assert.equal(h.separator.getAttribute("aria-valuemin"), "320");
  assert.equal(h.separator.getAttribute("aria-valuemax"), "320");
  assert.equal(h.workspace.style.values.get("--workspace-reader-width"), "320px");
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 3, clientX: 580 });
  h.separator.emit("pointermove", { pointerId: 3, clientX: 850 });
  assert.equal(width(), 320);
  h.separator.emit("pointercancel");
  assert.equal([...h.disk.values()][0], "620");
  h.workspace.clientWidth = 1400;
  h.observers[0].action();
  assert.equal(width(), 620);
  h.separator.emit("keydown", { key: "Home" });
  assert.equal(width(), 320);
  h.separator.emit("keydown", { key: "ArrowRight" });
  assert.equal(width(), 320);
  assert.equal([...h.disk.values()][0], "320");
  h.api.dispose();
  assert.equal(h.workspace.classList.contains("workspace-reader-resizing"), false);
  assert.equal(h.observers[0].disconnected, true);
});

test("切换会话保留各自标签与内容，后台回调不跨目标，授权变化释放全部页面", async () => {
  const h = await harness();
  h.api.open("files");
  h.api.openFile("old.md");
  const original = h.renderers[1],
    stale = h.renderers[0].options.embedded;
  const oldTab = h.selected();
  original.options.workspace.readingPosition = 125;
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.visibleViews().length, 0);
  assert.equal(h.dock.hidden, true);
  assert.ok(h.renderers.every(value => !value.disposed));
  assert.equal(original.options.getContext().threadId, "thread-a", "后台读取固定在原会话");
  stale.onOpenFile("late.md");
  stale.onOpenChange({ path: "late.md", section: "unstaged" }, {});
  assert.equal(h.visibleTabs().length, 0);
  h.api.openFile("old.md");
  assert.equal(h.visibleTabs().length, 1, "不同会话的同名文件分别创建标签");
  assert.equal(h.renderers[2].options.getContext().threadId, "thread-b");
  oldTab.children[0].emit("click");
  oldTab.children[1].emit("click");
  oldTab.emit("auxclick", { button: 1 });
  assert.equal(h.visibleTabs().length, 1, "隐藏旧标签的按钮不能选中或关闭新会话的同名标签");
  const calls = original.calls.length;
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 2);
  assert.equal(h.selected(), oldTab);
  assert.equal(h.visibleViews()[0], original.options.workspace);
  assert.equal(original.options.workspace.readingPosition, 125);
  assert.equal(original.calls.length, calls, "切回不能重新读取、初始化或关闭已打开内容");
  stale.onOpenFile("added.md");
  assert.equal(h.visibleTabs().length, 3, "恢复后的原页面可以继续打开所属文件");
  h.state.cacheScope = "scope-b";
  h.api.updateContext();
  assert.equal(h.tablist.children.length, 0);
  assert.ok(h.renderers.every(value => value.disposed));
  assert.equal(original.options.getContext().threadId, undefined, "旧授权不能继续提供读取身份");
  stale.onOpenFile("unauthorized.md");
  assert.equal(h.tablist.children.length, 0);
  h.state.cacheScope = "scope-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0, "切回旧授权不能恢复已清理的标签");
  h.api.openFile("device.md");
  h.state.deviceId = "other-device";
  h.api.updateContext();
  assert.equal(h.tablist.children.length, 0);
  assert.ok(h.renderers.every(value => value.disposed));
  h.api.dispose();
});

test("各会话分别恢复面板显隐、选中项、调整宽度及标签滚动，新建项目也彼此独立", async () => {
  const h = await harness(),
    width = () => Number(h.separator.getAttribute("aria-valuenow"));
  h.api.openFile("one.md");
  h.api.openFile("two.md");
  const first = h.tablist.children[0];
  first.children[0].emit("click");
  h.separator.emit("keydown", { key: "End" });
  const firstWidth = width();
  h.tablist.scrollLeft = 130;
  h.toggle.emit("click");
  h.state.threadId = "thread-b";
  h.api.updateContext();
  h.api.openFile("other.md");
  h.separator.emit("keydown", { key: "Home" });
  const otherWidth = width();
  h.tablist.scrollLeft = 45;
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.dock.hidden, true, "会话 A 保留关闭状态，不能被会话 B 的展开状态覆盖");
  assert.equal(h.selected(), first);
  h.toggle.emit("click");
  assert.equal(width(), firstWidth);
  assert.equal(h.tablist.scrollLeft, 130);
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.dock.hidden, false);
  assert.equal(width(), otherWidth);
  assert.equal(h.tablist.scrollLeft, 45);
  h.state.threadId = null;
  h.state.creating = true;
  h.state.projectId = "project-a";
  h.api.updateContext();
  h.api.openFile("draft.md");
  const projectView = h.visibleViews()[0];
  h.state.projectId = "project-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  h.api.open("changes");
  h.state.projectId = "project-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleViews()[0], projectView);
  h.state.threadId = "thread-a";
  h.state.creating = false;
  h.api.updateContext();
  assert.equal(h.selected(), first);
  assert.equal(width(), firstWidth);
  h.api.dispose();
  assert.ok(h.renderers.every(value => value.disposed));
});

test("窄屏和 Android 沿用原工具页，桌面标签缩窄后仍可恢复", async () => {
  const h = await harness();
  h.api.openFile("keep.md");
  h.media.matches = false;
  h.media.change();
  assert.equal(h.dock.hidden, true);
  h.api.open("files");
  assert.equal(h.renderers.at(-1).options.embedded, undefined);
  assert.equal(h.renderers.at(-1).options.isAvailable(), true);
  h.media.matches = true;
  h.media.change();
  assert.equal(h.dock.hidden, false);
  assert.equal(h.tablist.children.length, 1);
  // 真实 session-tools.js 移动端 mobile.hide() 通过 projectFiles.close() 关闭文件整页。
  assert.equal(h.renderers.at(-1).calls.at(-1)[0], "close");
  h.api.dispose();
  const android = await harness({ android: true });
  android.api.open("changes");
  assert.equal(android.dock.hidden, true);
  assert.equal(android.toggle.hidden, true);
  assert.equal(android.renderers[0].options.embedded, undefined);
  android.api.dispose();
});

test("PC 侧边会话与文件共用标签，使用同文档面板重复打开不重载，主聊天和滚动状态独立", async () => {
  const h = await harness();
  h.api.openFile("notes.md");
  assert.equal(h.api.openSideThread({ id: "side-a", title: "侧边 A" }), true);
  const sideView = h.views.children[1],
    paneRoot = sideView.children[0],
    pane = h.panes[0];
  assert.equal(paneRoot.tag, "div");
  assert.equal(paneRoot.classList.contains("conversation-pane--side"), true);
  assert.equal(pane.mode, "side");
  assert.equal(pane.threadId, "side-a");
  assert.equal(pane.opened, true);
  assert.equal(pane.focusCalls, 1, "首次显式打开可写侧边标签触发输入区聚焦");
  assert.equal(h.messageListeners.size, 0, "同文档面板不注册任何 postMessage 监听");
  assert.equal(h.state.threadId, "thread-a");
  assert.equal(h.conversation.inert, false);
  paneRoot.savedDraft = "侧边独立输入";
  h.tablist.children[0].children[0].emit("click");
  assert.equal(sideView.hidden, true);
  assert.equal(pane.visible, false);
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.views.children[1].children[0], paneRoot);
  assert.equal(paneRoot.savedDraft, "侧边独立输入");
  assert.equal(sideView.hidden, false);
  assert.equal(pane.visible, true);
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  assert.equal(h.tablist.children.length, 3);
  h.api.close();
  assert.equal(h.tablist.children.length, 3);
  assert.equal(paneRoot.isConnected, true);
  h.toggle.emit("click");
  assert.equal(h.views.children[1].children[0], paneRoot);
  assert.equal(paneRoot.savedDraft, "侧边独立输入");
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(sideView.hidden, true);
  assert.equal(paneRoot.isConnected, true, "切换主会话不能卸载或移动同文档侧边面板");
  h.api.openFile("other.md");
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 3);
  assert.equal(sideView.children[0], paneRoot);
  assert.equal(paneRoot.savedDraft, "侧边独立输入");
  assert.equal(h.selected().children[0].getAttribute("aria-label"), "侧边 B");
  h.api.dispose();
  assert.equal(pane.disposed, true);
  assert.equal(paneRoot.isConnected, false);
});

test("PC 子智能体与侧边会话共用标签，重复打开和切换主会话保留原同文档面板及阅读位置", async () => {
  const h = await harness();
  h.api.openFile("notes.md");
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  assert.equal(h.api.openSubagent({ id: "agent-a", name: "子智能体 A", status: "active" }), true);
  const agentView = h.views.children[2],
    paneRoot = agentView.children[0],
    pane = h.panes[1];
  assert.equal(paneRoot.tag, "div");
  assert.equal(paneRoot.classList.contains("conversation-pane--subagent"), true);
  assert.equal(pane.mode, "subagent");
  assert.equal(pane.threadId, "agent-a");
  assert.equal(paneRoot.title, "子智能体 A");
  assert.equal(pane.focusCalls, 0, "只读子智能体不索取输入焦点");
  assert.equal(h.tablist.children[2].children[0].children[0].classList.contains("spinner"), true);
  assert.equal(h.state.threadId, "thread-a");
  assert.equal(h.conversation.inert, false);
  paneRoot.savedScrollTop = 456;
  h.api.openSideThread({ id: "side-a" });
  assert.equal(agentView.hidden, true);
  h.api.openSubagent({ id: "agent-a", name: "子智能体 A" });
  assert.equal(h.tablist.children.length, 3);
  assert.equal(agentView.children[0], paneRoot);
  assert.equal(paneRoot.savedScrollTop, 456);
  assert.equal(agentView.hidden, false);
  h.api.close();
  assert.equal(paneRoot.isConnected, true);
  h.toggle.emit("click");
  assert.equal(agentView.children[0], paneRoot);
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(agentView.hidden, true);
  assert.equal(paneRoot.isConnected, true);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.selected().children[0].getAttribute("aria-label"), "子智能体 A，正在运行");
  assert.equal(agentView.children[0], paneRoot);
  assert.equal(paneRoot.savedScrollTop, 456);
  h.state.cacheScope = "scope-b";
  h.api.updateContext();
  assert.equal(pane.disposed, true, "授权变化必须释放子智能体同文档面板");
  assert.equal(paneRoot.isConnected, false);
  h.api.dispose();
});

test("手机和 Android 拒绝打开子智能体标签，保留关联会话整页入口", async () => {
  for (const options of [{ desktop: false }, { android: true }]) {
    const h = await harness(options);
    assert.equal(h.api.openSubagent({ id: "agent-a" }), false);
    assert.equal(h.tablist.children.length, 0);
    h.api.dispose();
  }
});

test("侧边名称变化原位同步标签、提示与面板标题，后台标签不重载或抢焦点", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "旧名称", unread: true });
  const tab = h.tablist.children[0],
    view = h.views.children[0],
    pane = h.panes[0],
    paneRoot = pane.root;
  paneRoot.savedDraft = "未发送草稿";
  paneRoot.savedScrollTop = 321;
  pane.callbacks.onStateChange({ threadId: "side-a", running: false, unread: true, title: "命名后的侧边" });
  assert.equal(tab.children[0].children[1].textContent, "命名后的侧边");
  assert.equal(tab.children[0].getAttribute("aria-label"), "命名后的侧边，有未读消息");
  assert.equal(tab.children[1].getAttribute("aria-label"), "关闭命名后的侧边");
  assert.equal(paneRoot.title, "命名后的侧边");
  h.state.threadId = "thread-b";
  h.api.updateContext();
  h.api.openFile("other.md");
  const selected = h.selected();
  pane.callbacks.onStateChange({ threadId: "side-a", title: "后台新名称", unread: false, running: true });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后台新名称，正在运行");
  assert.equal(h.selected(), selected);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(view.children[0], paneRoot);
  assert.equal(paneRoot.savedDraft, "未发送草稿");
  assert.equal(paneRoot.savedScrollTop, 321);
  pane.callbacks.onStateChange({ threadId: "side-a", title: "", unread: false, running: false });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后台新名称", "空名称不覆盖已有有效名称");
  h.api.dispose();
});

test("侧边名称事件能更新其他主会话下的标签，旧授权与子智能体不受影响", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "原名称" });
  const tab = h.tablist.children[0],
    pane = h.panes[0],
    paneRoot = pane.root;
  pane.callbacks.onStateChange({ threadId: "side-a", running: false, title: "原名称" });
  h.api.openSubagent({ id: "agent-a", name: "原子智能体" });
  const agent = h.tablist.children[1];
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.api.updateThreadTitle("side-a", "事件名称"), true);
  assert.equal(tab.children[0].children[1].textContent, "事件名称");
  assert.equal(h.api.updateThreadTitle("side-a", "原名称", "related"), false, "切回主会话时重复的菜单缓存名称不能回退已收到的命名事件");
  pane.callbacks.onStateChange({ threadId: "side-a", running: true, title: "原名称" });
  assert.equal(tab.children[0].getAttribute("aria-label"), "事件名称，正在运行", "只变化执行状态的旧标题快照不能回退新名称");
  pane.callbacks.onStateChange({ threadId: "side-a", running: true, title: "事件名称" });
  pane.callbacks.onStateChange({ threadId: "side-a", running: true, title: "后续名称" });
  assert.equal(tab.children[0].children[1].textContent, "后续名称", "后续真实改名仍须同步");
  assert.equal(h.api.updateThreadTitle("side-a", "后续列表名称", "related"), true);
  pane.callbacks.onStateChange({ threadId: "side-a", running: true, title: "后续名称" });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后续列表名称，正在运行");
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.api.updateThreadTitle("agent-a", "不应修改"), false);
  assert.equal(agent.children[0].children[1].textContent, "原子智能体");
  h.state.cacheScope = "other-authorization";
  assert.equal(h.api.updateThreadTitle("side-a", "旧授权迟到名称"), false);
  assert.equal(paneRoot.title, "后续列表名称");
  h.api.updateContext();
  assert.equal(pane.disposed, true);
  assert.equal(paneRoot.isConnected, false);
  h.api.dispose();
});

test("确认关闭的侧边只移除所属标签与面板，背景关闭不影响当前主会话", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const pane = h.panes[0],
    paneRoot = pane.root;
  h.api.openSubagent({ id: "agent-a", name: "子智能体" });
  h.state.threadId = "thread-b";
  h.api.updateContext();
  h.api.openFile("other.md");
  const selected = h.selected();
  pane.callbacks.onStateChange({ threadId: "side-a", running: false, closed: "true" });
  assert.equal(paneRoot.isConnected, true, "非布尔 closed 不能误关闭标签");
  pane.callbacks.onStateChange({ threadId: "side-a", running: false, closed: true });
  assert.equal(pane.disposed, true);
  assert.equal(paneRoot.isConnected, false);
  assert.equal(h.selected(), selected);
  assert.equal(h.state.threadId, "thread-b");
  pane.callbacks.onStateChange({ threadId: "side-a", running: false, closed: true });
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleTabs()[0].children[0].children[1].textContent, "子智能体");
  h.api.dispose();
});

test("原生关闭事件按会话身份清理保留标签，不依赖当前选中的主会话", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const paneRoot = h.panes[0].root;
  h.state.threadId = "thread-b";
  h.api.updateContext();
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  const selected = h.selected();
  h.api.closeThread("side-a", "side", null);
  assert.equal(h.panes[0].disposed, true);
  assert.equal(paneRoot.isConnected, false);
  assert.equal(h.selected(), selected);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  h.api.dispose();
});

test("侧边标签向同文档面板同步显示状态，隐藏标签不会继续作为可见面板", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a" });
  const pane = h.panes[0];
  assert.equal(pane.visible, true);
  h.api.open("files");
  assert.equal(pane.visible, false);
  h.api.openSideThread({ id: "side-a" });
  assert.equal(pane.visible, true);
  h.toggle.emit("click");
  assert.equal(pane.visible, false);
  h.toggle.emit("click");
  assert.equal(pane.visible, true);
  h.media.matches = false;
  h.media.change();
  assert.equal(pane.visible, false);
  h.api.dispose();
  assert.equal(pane.disposed, true);
});

test("会话标签栏和面板内按 Escape 保持展开，文件标签仍沿用原快捷键", async () => {
  const h = await harness();
  for (const open of [
    () => h.api.openSideThread({ id: "side-a", title: "侧边 A" }),
    () => h.api.openSubagent({ id: "agent-a", name: "子智能体 A" }),
  ]) {
    open();
    const selected = h.selected(),
      paneRoot = h.visibleViews()[0].children[0];
    const escape = h.dock.emit("keydown", {
      key: "Escape",
      target: selected.children[0],
      stopPropagation() {
        this.stopped = true;
      },
    });
    assert.equal(h.dock.hidden, false);
    assert.equal(h.selected(), selected);
    assert.equal(paneRoot.isConnected, true);
    assert.equal(escape.stopped, true, "外层 Esc 不再冒泡影响主会话");
  }
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, true, "主动点击开关仍可隐藏面板");
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  h.api.openFile("readme.md");
  h.dock.emit("keydown", { key: "Escape" });
  assert.equal(h.dock.hidden, true, "文件标签原有 Esc 隐藏行为保持");
  h.api.dispose();
});

// 缓存纯逻辑图片安全校验与命中辅助函数（来自真实 attachments.js ESM），避免在多次预览用例间重复解析大模块。
let attachmentsPreviewHelpersPromise = null;
function loadAttachmentsPreviewHelpers() {
  if (!attachmentsPreviewHelpersPromise) {
    attachmentsPreviewHelpersPromise = withHarnessMocks(
      {
        "channels.js": { remoteMediaCandidates: () => [], remoteMediaUrl: value => value },
        "local-inputs.js": {
          copyLocalInput() {},
          desktopImagePattern,
          imageAttachmentPayload() {},
          isLocalInput: () => false,
          localInputBridge: () => null,
          stagedImageUrl: () => "",
          stagedVideoPosterUrl: () => "",
          stagedVideoUrl: () => "",
          validStagedSingleSlot: () => false,
          validateLocalInputs: () => ({}),
        },
        "transfer-inputs.js": {
          captureTransferInputs: () => null,
          hasTransferFiles: () => false,
          readTransferInputs: async () => [],
          stageTransferredInputs: async () => [],
        },
        "ui/clipboard.js": { readClipboardContent: async () => null },
        "ui/icons.js": { icon: () => null },
        "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
        "ui/media-menu.js": { bindImageContextMenu() {} },
      },
      async loader => {
        const mod = await loader.importModule("attachments.js");
        return {
          safeInlineImageSource: mod.safeInlineImageSource,
          mediaPreviewContainsPoint: mod.mediaPreviewContainsPoint,
        };
      },
    );
  }
  return attachmentsPreviewHelpersPromise;
}

async function imagePreviewHarness({ onPaneNote } = {}) {
  const { safeInlineImageSource, mediaPreviewContainsPoint } = await loadAttachmentsPreviewHelpers();
  const timers = new Map();
  let nextTimerId = 1;
  const makeClassList = initial => {
    const set = new Set(
      String(initial || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    return {
      add(...items) {
        for (const item of items) if (item) set.add(item);
      },
      remove(...items) {
        for (const item of items) set.delete(item);
      },
      toggle(item, force) {
        if (force === undefined) return set.has(item) ? (set.delete(item), false) : (set.add(item), true);
        if (force) set.add(item);
        else set.delete(item);
        return Boolean(force);
      },
      contains(item) {
        return set.has(item);
      },
    };
  };
  const node = (tag, className = "", text = undefined) => {
    const el = {
      tag,
      tagName: String(tag).toUpperCase(),
      children: [],
      complete: false,
      naturalWidth: 0,
      naturalHeight: 0,
      style: {},
      classList: makeClassList(className),
      textContent: text ?? "",
      focused: false,
      removed: false,
      attributes: new Map(),
      append(...items) {
        this.children.push(...items);
      },
      prepend(...items) {
        this.children.unshift(...items);
      },
      setAttribute(name, value) {
        this.attributes.set(name, String(value));
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null;
      },
      removeAttribute(name) {
        this.attributes.delete(name);
        if (name === "src") this.src = "";
      },
      addEventListener() {},
      removeEventListener() {},
      remove() {
        this.removed = true;
      },
      focus() {
        this.focused = true;
      },
      showModal() {
        if (this.open) throw new Error("InvalidStateError: dialog already open");
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.onclose?.();
      },
    };
    return el;
  };
  const body = node("body"),
    win = {};
  win.parent = win;
  const doc = { body, activeElement: null, documentElement: { dataset: {} }, querySelector: () => null };
  const loader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": {
        bindMediaPreviewDismiss: () => () => {},
        closeActiveMediaPreviews() {
          for (const dialog of body.children) if (dialog.open) dialog.close();
        },
        fitMediaPreview: () => ({ resize() {}, dispose() {} }),
        mediaPreviewContainsPoint,
        safeInlineImageSource,
        setVideoPreviewObserver() {},
      },
      "channels.js": { remoteMediaUrl: value => value },
      "local-inputs.js": { desktopImagePattern },
      "markdown.js": { renderMermaidBlocks() {}, withStableMessageLayout: (_a, fn) => fn?.() },
      "ui/dom.js": {
        $: () => null,
        element: node,
        button: (text = "", aria = "", onClick = null, className = "") => {
          const b = node("button", className, text);
          if (aria) b.setAttribute("aria-label", aria);
          if (typeof onClick === "function") b.onclick = onClick;
          return b;
        },
      },
      "ui/icons.js": { icon: () => node("icon") },
      "ui/media-menu.js": { bindImageContextMenu() {} },
      "ui/popup.js": { activePopup: null, closePopup() {} },
      "ui/image-zoom.js": { enableImagePreviewZoom: () => () => {} },
      "core/state.js": { getPageLeaving: () => false, session: {} },
      "core/pane-registry.js": {
        conversationPaneFromNode: onPaneNote ? () => ({ noteOpenedMediaPreview: onPaneNote }) : () => null,
        getMainConversationPane: () => null,
        getSideConversationPanes: () => [],
        readMainSessionState: () => ({}),
      },
      "features/session/capabilities.js": { privateInputScope: () => "" },
      "features/session/related.js": { rememberTransientHistory() {} },
      "features/shell-state.js": { composerScroll: null, messagesWidthAnchor: null },
    },
    globals: {
      window: win,
      location: { origin: "http://127.0.0.1:45222" },
      document: doc,
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        timers.set(id, { fn, delay: Number(delay) || 0 });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
  });
  trackLoader(loader);
  const { openImagePreview } = await loader.importModule("features/messages/media-state.js");
  return {
    body,
    timers,
    show: openImagePreview,
    mediaPreviewContainsPoint,
    runTimersUpTo(maxDelay) {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.delay <= maxDelay) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    open: source =>
      openImagePreview({ getAttribute: () => null, isConnected: true, focus() {} }, { originalImageSource: source, alt: "图片.png" }),
  };
}

const stagedPreviewImage = "/api/desktop/input-files/00000000-0000-4000-8000-000000000001/0/image";
const workspacePreviewImage = `/api/workspace/media/${"a".repeat(64)}`;
const previewImageSources = [
  "/api/images/abcdefghijklmnopqrst",
  stagedPreviewImage,
  workspacePreviewImage,
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42kAAAAASUVORK5CYII=",
];

test("同文档侧边与主会话共用顶层图片预览容器，登记来源面板归属且保留原图地址", async () => {
  for (const source of previewImageSources) {
    let noted = 0;
    const page = await imagePreviewHarness({
      onPaneNote: () => {
        noted++;
      },
    });
    page.open(source);
    assert.equal(noted, 1, "从同文档侧边面板触发图片预览时必须登记来源面板以便隐藏/关闭时自动收起");
    assert.equal(page.body.children.length, 1, "复用顶层主文档已有预览器覆盖整个 Elves 可视区域");
    const dialog = page.body.children[0];
    assert.equal(dialog.open, true);
    assert.equal(dialog.children[0].children[1].children[0].src, source, "加载原图地址，避免转成缩略图");
  }
});

test("主会话、同文档侧边与手机整页图片预览保留地址校验，非法地址与主动 SVG 均不接受", async () => {
  const page = await imagePreviewHarness();
  for (const source of [
    "https://other.example/image.png",
    stagedPreviewImage.replace("/0/", "/16/"),
    "/api/desktop/input-files/../../private/image",
    `${stagedPreviewImage}?path=other`,
    `/api/workspace/media/${"a".repeat(63)}`,
    `/api/workspace/media/${"A".repeat(64)}`,
    `${workspacePreviewImage}?download=1`,
    "/api/workspace/media/../secret",
    `data:image/svg+xml;base64,${Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64")}`,
  ]) {
    page.open(source);
  }
  assert.equal(page.body.children.length, 0);
});

test("图片预览加载态不再渲染取消按钮，超时读取不到图片自动显示超时描述且关闭时清理计时器", async () => {
  const page = await imagePreviewHarness();
  page.open("/api/images/abcdefghijklmnopqrst");
  const dialog = page.body.children[0];
  const [panel, loading] = dialog.children;
  const [closeButton, viewport, caption] = panel.children;
  const preview = viewport.children[0];
  assert.equal(loading.children.length, 1, "加载指示器仅保留状态文本，不再包含取消按钮");
  assert.equal(
    loading.children.some(child => child.tag === "button"),
    false,
    "加载浮层不得存在取消按钮",
  );
  assert.equal(
    page.mediaPreviewContainsPoint(preview, viewport, 10, 10),
    false,
    "加载中无自然尺寸的图片不得占据命中区域，确保点击空白遮罩随时可关闭",
  );
  assert.equal(loading.hidden, true);
  page.runTimersUpTo(150);
  assert.equal(loading.hidden, false, "超过 150ms 后应显示加载状态提示");
  page.runTimersUpTo(15_000);
  assert.equal(dialog.classList.contains("media-preview-loading"), false, "15s 超时后应退出 loading 态");
  assert.equal(loading.removed, true, "15s 超时后应移除加载指示器");
  assert.equal(viewport.classList.contains("image-preview-unavailable"), true);
  assert.equal(viewport.textContent, "图片加载超时，请检查网络或关闭后重试");
  assert.equal(caption.textContent, "图片加载超时：图片.png");
  assert.equal(closeButton.focused, true, "超时后应展示并将焦点交给右上角关闭按钮");
  assert.equal(preview.src, "", "超时后应卸除挂起的 src 避免迟到回调覆盖");
  assert.equal(preview.onload, null);
  assert.equal(preview.onerror, null);

  // 关闭弹窗时清理未到期的超时计时器
  const page2 = await imagePreviewHarness();
  page2.open("/api/images/abcdefghijklmnopqrst");
  assert.ok(page2.timers.size >= 2, "打开预览后应登记 loading 与超时定时器");
  page2.body.children[0].close();
  assert.equal(page2.timers.size, 0, "关闭弹窗必须清理全部加载与超时定时器");
});

test("侧边标签只接受自身原生执行状态，隐藏后仍同步旋转图标并在结束时恢复", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A", running: true });
  const button = h.tablist.children[0].children[0],
    symbol = button.children[0];
  const paneA = h.panes[0];
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.match(button.getAttribute("aria-label"), /正在运行/);
  paneA.callbacks.onStateChange({ threadId: "side-a", running: "false" });
  assert.equal(symbol.classList.contains("spinner"), true, "非布尔 running 不能覆盖运行态");
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  paneA.callbacks.onStateChange({ threadId: "side-a", running: false });
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.equal(button.getAttribute("aria-label"), "侧边 A");
  h.api.close();
  paneA.callbacks.onStateChange({ threadId: "side-a", running: true });
  assert.equal(symbol.classList.contains("spinner"), true);
  const otherSymbol = h.tablist.children[1].children[0].children[0];
  assert.equal(otherSymbol.classList.contains("spinner"), false);
  paneA.callbacks.onStateChange({ threadId: "side-a", running: false });
  assert.equal(symbol.classList.contains("spinner"), false);
  h.api.dispose();
  assert.equal(paneA.disposed, true);
});

test("侧边执行优先于未读，隐藏标签和切换主会话保持独立并只接受自身已读确认", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A", running: true, hasUnreadTurn: true });
  const button = h.tablist.children[0].children[0],
    symbol = button.children[0];
  const original = symbol.innerHTML,
    paneA = h.panes[0];
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.equal(button.children[1].textContent, "侧边 A");
  assert.match(button.getAttribute("aria-label"), /正在运行/);
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  h.api.close();
  paneA.callbacks.onStateChange({ threadId: "side-a", running: true, unread: "false" });
  assert.equal(symbol.classList.contains("unread"), false);
  h.state.threadId = "thread-b";
  h.api.updateContext();
  paneA.callbacks.onStateChange({ threadId: "side-a", running: true, unread: false });
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.equal(symbol.innerHTML, original);
  paneA.callbacks.onStateChange({ threadId: "side-a", running: false, unread: true });
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(symbol.classList.contains("unread"), true);
  const otherSymbol = h.tablist.children[1].children[0].children[0];
  assert.equal(otherSymbol.classList.contains("unread"), false);
  paneA.callbacks.onStateChange({ threadId: "side-a", running: false, unread: false });
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.equal(button.getAttribute("aria-label"), "侧边 A");
  const css = loadHarnessCss();
  assert.equal(css.getDeclarationValue(".workspace-reader-tab-icon.unread > svg", "display"), "none");
  const unreadDot = css.getDeclarations(".workspace-reader-tab-icon.unread::before", { media: null });
  assert.equal(unreadDot.get("width"), "6px");
  assert.equal(unreadDot.get("height"), "6px");
  assert.equal(unreadDot.get("background"), "#3076df");
  h.api.dispose();
});

test("侧边同文档面板的已读确认同步外层菜单，隐藏与切换主会话保留同步，释放后停止", async () => {
  const read = [];
  const h = await harness({ onSideThreadRead: threadId => read.push(threadId) });
  h.api.openSideThread({ id: "side-a", title: "侧边 A", hasUnreadTurn: true });
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  h.api.openSubagent({ id: "agent-a", name: "子智能体 A" });
  const paneA = h.panes[0],
    agentPane = h.panes[2];
  agentPane.callbacks.onThreadRead("agent-a");
  assert.deepEqual(read, [], "只读子智能体不触发侧边已读同步");
  paneA.callbacks.onThreadRead("side-a");
  assert.deepEqual(read, ["side-a"]);
  h.state.threadId = "thread-b";
  h.api.updateContext();
  paneA.callbacks.onThreadRead("side-a");
  assert.deepEqual(read, ["side-a", "side-a"], "切换主会话后侧边面板仍保留，已读确认继续同步外层");
  h.api.dispose();
  paneA.callbacks.onThreadRead("side-a");
  assert.deepEqual(read, ["side-a", "side-a"], "释放后不再触发外层已读回调");
});

test("侧边初次打开区分审批、回复及类型未知的等待，普通文件标签保持图标", async () => {
  for (const [state, extra] of [
    ["waiting", { priority: { attentionState: "waiting" } }],
    ["approval", { requests: [{ method: "item/permissions/requestApproval" }] }],
    ["reply", { requests: [{ id: "question", method: "remote/requestUserInputAsync" }] }],
  ]) {
    const h = await harness();
    h.api.openSideThread({ id: "side-a", title: "待处理", ...extra });
    assert.equal(h.tablist.children[0].children[0].children[0].classList.contains(state), true);
    assert.equal(h.tablist.children[0].children[0].children[0].classList.contains("unread"), false);
    h.api.openFile("src/app.js");
    assert.equal(h.tablist.children[1].children[0].children[0].classList.contains("unread"), false);
    h.api.dispose();
  }
});

test("侧边标签按统一九状态显示，后台异常与定时更新保留原面板和选中项", async () => {
  const updates = [],
    h = await harness({ onSideThreadState: (id, value) => updates.push({ id, value }) });
  const schedule = { count: 2, nextSendAtMs: Date.now() + 60_000 };
  const cases = [
    ["approval", { running: true, hasUnreadTurn: true, requests: [{ method: "item/permissions/requestApproval" }] }],
    ["reply", { requests: [{ method: "item/tool/requestUserInput" }] }],
    ["active", { running: true, hasUnreadTurn: true, scheduledMessageSummary: schedule }],
    ["error", { lastTurnOutcome: { status: "failed", kind: "rateLimit" }, hasUnreadTurn: true }],
    ["unread", { hasUnreadTurn: true, scheduledMessageSummary: schedule }],
    ["scheduled", { scheduledMessageSummary: schedule }],
    ["background", { backgroundTaskItems: [{ id: "native-task", status: "running" }], scheduledMessageSummary: schedule }],
    [
      "occupied",
      {
        externalWriter: true,
        running: true,
        hasUnreadTurn: true,
        requests: [{ method: "item/permissions/requestApproval" }],
        scheduledMessageSummary: schedule,
      },
    ],
    ["idle", {}],
  ];
  for (const [state, detail] of cases) {
    h.api.openSideThread({ id: `side-${state}`, title: state, ...detail });
    const symbol = h.tablist.children.at(-1).children[0].children[0];
    assert.equal(symbol.getAttribute("data-state"), state);
    assert.equal(symbol.classList.contains("active"), state === "active");
    assert.equal(symbol.classList.contains("spinner"), state === "active");
    assert.equal(symbol.classList.contains("unread"), state === "unread");
    if (state === "active") assert.match(symbol.innerHTML, /data-icon="sessionActive"/);
  }
  const tab = h.tablist.children[0],
    pane = h.panes[0],
    paneRoot = pane.root;
  paneRoot.savedDraft = "保留草稿";
  h.state.threadId = "other-parent";
  h.api.updateContext();
  h.api.openFile("other.md");
  const selected = h.selected();
  pane.callbacks.onStateChange({
    threadId: "side-approval",
    running: false,
    unread: false,
    displayStatus: { state: "error", label: "触发流量限制" },
  });
  assert.equal(tab.children[0].children[0].getAttribute("data-state"), "error");
  assert.match(tab.children[0].title, /触发流量限制/);
  assert.equal(updates.at(-1).id, "side-approval");
  assert.equal(h.selected(), selected);
  assert.equal(paneRoot.savedDraft, "保留草稿");
  pane.callbacks.onStateChange({
    threadId: "side-approval",
    running: false,
    unread: false,
    displayStatus: { state: "unknown", label: "非法状态" },
  });
  assert.equal(tab.children[0].children[0].getAttribute("data-state"), "error");
  assert.equal(updates.length, 1);
  h.api.dispose();
});

test("占用锁只认明确外部持有，解除后恢复剩余状态且隐藏标签同步菜单", async () => {
  for (const detail of [
    { readOnly: true },
    { externalWriter: "true" },
    { externalWriter: null },
    { sideThreadAttention: { externalWriter: true } },
  ])
    assert.equal(sessionStatusPresentation(detail).state, "idle");
  const schedule = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  for (const [detail, expected] of [
    [{ requests: [{ method: "item/tool/requestUserInput" }] }, "reply"],
    [{ running: true }, "active"],
    [{ lastTurnOutcome: { status: "failed" } }, "error"],
    [{ hasUnreadTurn: true }, "unread"],
    [{ scheduledMessageSummary: schedule }, "scheduled"],
    [{}, "idle"],
  ]) {
    assert.equal(sessionStatusPresentation({ ...detail, externalWriter: true }).state, "occupied");
    assert.equal(sessionStatusPresentation({ ...detail, externalWriter: false }).state, expected);
  }
  const updates = [],
    h = await harness({ onSideThreadState: (id, value) => updates.push([id, value]) });
  h.api.openSideThread({ id: "held-side", title: "占用的侧边", externalWriter: true, hasUnreadTurn: true });
  const tab = h.tablist.children[0],
    symbol = tab.children[0].children[0],
    pane = h.panes[0];
  assert.equal(symbol.getAttribute("data-state"), "occupied");
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.match(tab.children[0].title, /已在另一个应用中打开，当前仅可查看/);
  h.api.openFile("keep.md");
  const selected = h.selected();
  pane.callbacks.onStateChange({
    threadId: "held-side",
    running: false,
    unread: true,
    displayStatus: { state: "unread", label: "有未读消息" },
  });
  assert.equal(symbol.getAttribute("data-state"), "unread");
  assert.equal(symbol.classList.contains("occupied"), false);
  assert.equal(updates.at(-1)[1].displayStatus.state, "unread");
  assert.equal(h.selected(), selected);
  h.api.dispose();
});

test("侧边定时摘要按版本更新，取消后的旧面板状态和旧目录不能恢复时钟", async () => {
  const h = await harness(),
    summary = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  h.api.openSideThread({ id: "side-clock", title: "定时侧边", scheduledMessageSummary: summary, scheduledMessageRevision: 10 });
  const symbol = h.tablist.children[0].children[0].children[0],
    pane = h.panes[0];
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.updateThreadStatus("side-clock", { scheduledMessageSummary: { count: 0, nextSendAtMs: null }, scheduledMessageRevision: 11 });
  assert.equal(symbol.getAttribute("data-state"), "idle");
  pane.callbacks.onStateChange({
    threadId: "side-clock",
    running: false,
    unread: false,
    displayStatus: { state: "scheduled", label: "旧定时消息" },
    scheduledMessageSummary: summary,
    scheduledMessageRevision: 10,
  });
  assert.equal(symbol.getAttribute("data-state"), "idle");
  pane.callbacks.onStateChange({
    threadId: "side-clock",
    running: false,
    unread: false,
    displayStatus: { state: "scheduled", label: "新定时消息" },
    scheduledMessageSummary: summary,
    scheduledMessageRevision: 12,
  });
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.updateThreadStatus("side-clock", { scheduledMessageSummary: { count: 0, nextSendAtMs: null }, scheduledMessageRevision: 11 });
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.dispose();
});

test("九状态逐级回落：审批优先回复，未读优先后台，隐藏状态不被展示判断清除", () => {
  const task = { id: "native-background", kind: "shell", status: "running" };
  const item = {
    externalWriter: true,
    running: true,
    hasUnreadTurn: true,
    requests: [{ method: "item/tool/requestUserInput" }, { method: "item/permissions/requestApproval" }],
    lastTurnOutcome: { status: "failed" },
    backgroundTaskItems: [task],
    scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 },
  };
  const state = expected => {
    const before = structuredClone(item),
      shown = sessionStatusPresentation(item);
    assert.equal(shown.state, expected);
    assert.deepEqual(item, before, "展示不能消费未读、请求、后台任务或定时摘要");
    return shown;
  };
  state("occupied");
  item.externalWriter = false;
  assert.equal(state("approval").label, "等待你的回复或审批");
  item.requests.pop();
  state("reply");
  item.requests = [];
  state("active");
  item.running = false;
  state("error");
  item.lastTurnOutcome = null;
  state("unread");
  item.hasUnreadTurn = false;
  assert.equal(state("background").label, "后台任务运行中 · 1 项");
  item.backgroundTaskItems = [];
  state("scheduled");
  item.scheduledMessageSummary = null;
  state("idle");
});

test("后台图标只接受原生任务明细或摘要，空明细撤下旧摘要且不会覆盖未读", async () => {
  for (const item of [
    { queuedMessages: [{ id: "queued" }], turns: [{ status: "completed" }] },
    { backgroundTaskItems: [], backgroundTasks: "3 shells" },
    { backgroundTaskItems: [{ id: "done", status: "completed" }] },
    { backgroundTaskItems: [{ id: "ambient", status: "running", ambient: true }] },
    { backgroundTasks: "0 shells" },
  ])
    assert.equal(sessionStatusPresentation(item).state, "idle");
  assert.equal(sessionStatusPresentation({ backgroundTasks: "2 shells, 1 monitor" }).label, "后台任务运行中 · 3 项");
  assert.equal(sessionStatusPresentation({ hasUnreadTurn: true, backgroundTasks: "1 shell" }).state, "unread");
  const h = await harness(),
    snapshot = { backgroundTaskItems: [{ id: "task", status: "running" }] };
  h.api.openSideThread({ id: "background-side", title: "后台侧边", ...snapshot, hasUnreadTurn: true });
  const symbol = h.tablist.children[0].children[0].children[0];
  assert.equal(symbol.getAttribute("data-state"), "unread");
  h.api.updateThreadStatus("background-side", { ...snapshot, hasUnreadTurn: false });
  assert.equal(symbol.getAttribute("data-state"), "background");
  assert.equal(symbol.classList.contains("unread"), false);
  h.api.updateThreadStatus("background-side", { backgroundTaskItems: [] });
  assert.equal(symbol.getAttribute("data-state"), "idle");
  assert.equal(symbol.classList.contains("background"), false);
  h.api.dispose();
});

test("父会话的回复不会盖住侧边审批，未知等待保留综合提示且 iframe 不能自选图标", () => {
  const item = { requests: [{ method: "remote/requestUserInputAsync" }], sideThreadAttention: { waiting: true, approval: true } };
  assert.deepEqual(sessionStatusPresentation(item), { state: "approval", label: "等待你的回复或审批", icon: "textCheck" });
  item.sideThreadAttention = { waiting: true, reply: true };
  assert.equal(sessionStatusPresentation(item).state, "reply");
  assert.equal(sessionStatusPresentation(item).label, "等待你的回复");
  assert.equal(sessionStatusPresentation({ priority: { attentionState: "waiting" } }).state, "waiting");
  for (const [state, icon] of [
    ["approval", "textCheck"],
    ["reply", "chatMore"],
    ["background", "terminal"],
  ])
    assert.equal(normalizeSessionStatus({ state, label: "说明", icon: "<script>" }).icon, icon);
});

test("手机和 Android 不打开右侧会话标签，非法目标不创建面板", async () => {
  for (const options of [{ desktop: false }, { android: true }]) {
    const h = await harness(options);
    assert.equal(h.api.openSideThread({ id: "side-a" }), false);
    assert.equal(h.api.openSideCreation({ requestId: "request-a" }), null);
    assert.equal(h.tablist.children.length, 0);
    assert.equal(h.toggle.hidden, true);
    h.api.dispose();
  }
  const h = await harness();
  assert.equal(h.api.openSideThread({ id: "thread-a" }), false);
  assert.equal(h.api.openSideThread({ id: "../outside" }), false);
  assert.equal(h.tablist.children.length, 0);
  h.api.dispose();
});

test("PC 标签开关位于会话菜单右侧，展开空面板默认打开新标签页且不发读取，隐藏复开不重复新建", async () => {
  const h = await harness();
  assert.equal(h.header.children[1], h.toggle);
  assert.equal(h.toggle.getAttribute("aria-expanded"), "false");
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.toolbar.children.at(-1), h.toggle);
  assert.equal(h.toggle.getAttribute("aria-label"), "隐藏标签页");
  assert.equal(h.empty.hidden, true, "展开空面板默认直接进入新标签页，不显示“暂无打开的标签页”");
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "新标签页");
  assert.equal(h.renderers.length, 1);
  assert.equal(h.renderers[0].kind, "launcher");
  assert.equal(h.toolbar.children.filter(child => child.getAttribute("aria-label") === "新建标签页").length, 1);
  assert.equal(
    h.toolbar.children.some(
      child => child.classList.contains("workspace-reader-add") || child.classList.contains("workspace-reader-close"),
    ),
    false,
  );
  // 隐藏再重新展开复用既有新标签页，不重复新建
  h.toggle.emit("click");
  assert.equal(h.header.children[1], h.toggle);
  assert.equal(h.toggle.getAttribute("aria-label"), "打开标签页");
  assert.equal(h.dock.hidden, true);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.renderers.length, 1);
  // 关闭唯一新标签页后收起面板；再次点击“打开标签页”重新打开新标签页，且选中入口后原位替换
  h.selected().children[1].emit("click");
  assert.equal(h.dock.hidden, true);
  assert.equal(h.visibleTabs().length, 0);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.visibleTabs().length, 1);
  const launcher = h.renderers.at(-1);
  assert.equal(launcher.kind, "launcher");
  launcher.choose("files");
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(launcher.disposed, true);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "打开文件");
  h.api.dispose();
  assert.equal(h.toggle.isConnected, false);
});

const settleTask = () => new Promise(resolve => setImmediate(resolve));
async function taskHarness({ detail = true, mobile = false } = {}) {
  const timers = new Map(),
    listeners = new Map(),
    windowListeners = new Map(),
    copies = [],
    reads = [],
    stops = [];
  let serial = 0;
  const document = {
    hidden: false,
    activeElement: null,
    addEventListener: (name, action) => listeners.set(name, action),
    removeEventListener: name => listeners.delete(name),
  };
  class Node {
    constructor(tag, className = "", text = "") {
      this.tag = tag;
      this.className = className;
      this.children = [];
      this.textContent = text;
      this.hidden = this.disabled = this.inert = false;
      this.attributes = new Map();
      this.events = new Map();
      this.clientHeight = 200;
      this.scrollHeight = 1000;
      this.scrollTop = this.scrollLeft = 0;
      this.classList = {
        contains: name => this.className.split(" ").includes(name),
        add: (...names) => names.forEach(name => this.classList.toggle(name, true)),
        remove: (...names) => names.forEach(name => this.classList.toggle(name, false)),
        toggle: (name, force) => {
          const names = new Set(this.className.split(" ").filter(Boolean));
          const active = force ?? !names.has(name);
          if (active) names.add(name);
          else names.delete(name);
          this.className = [...names].join(" ");
          return active;
        },
      };
    }
    get textContent() {
      return this.text + this.children.map(node => node.textContent).join("");
    }
    set textContent(value) {
      this.text = String(value);
      this.children = [];
      this.writes = (this.writes || 0) + 1;
    }
    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        node.parent = this;
        this.children.push(node);
        this.mounts = (this.mounts || 0) + 1;
      }
    }
    insertBefore(node, reference) {
      node.remove();
      node.parent = this;
      this.mounts = (this.mounts || 0) + 1;
      const index = reference ? this.children.indexOf(reference) : -1;
      if (index >= 0) this.children.splice(index, 0, node);
      else this.children.push(node);
    }
    replaceChildren(...nodes) {
      this.replaces = (this.replaces || 0) + 1;
      this.textContent = "";
      this.append(...nodes);
    }
    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter(node => node !== this);
        this.parent = null;
      }
    }
    setAttribute(key, value) {
      this.attributes.set(key, String(value));
    }
    getAttribute(key) {
      return this.attributes.get(key) ?? null;
    }
    removeAttribute(key) {
      this.attributes.delete(key);
    }
    addEventListener(name, action) {
      this.events.set(name, action);
    }
    removeEventListener(name, action) {
      if (this.events.get(name) === action) this.events.delete(name);
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 390, height: 844 };
    }
    focus() {
      document.activeElement = this;
    }
    emit(name, input = {}) {
      const event = { preventDefault() {}, ...input };
      if (name !== "click" || !this.disabled) this.events.get(name)?.(event);
      return event;
    }
  }
  const node = (tag, className, text) => new Node(tag, className, text);
  const historyStack = [null],
    history = {
      state: null,
      pushState(state) {
        historyStack.push(state);
        this.state = state;
      },
      back() {
        historyStack.pop();
        this.state = historyStack.at(-1);
        windowListeners.get("popstate")?.({ state: this.state });
      },
    };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element: node,
        button: (text, label, action, className) => {
          const b = node("button", className, text);
          b.title = label;
          b.setAttribute("aria-label", label);
          b.addEventListener("click", action);
          return b;
        },
      },
      "ui/icons.js": { icon: () => node("svg") },
      "ui/clipboard.js": { copyText: async text => copies.push(text) },
    },
    globals: {
      document,
      history,
      window: {
        addEventListener: (name, action) => windowListeners.set(name, action),
        removeEventListener: name => windowListeners.delete(name),
      },
      setTimeout: (action, delay) => {
        const id = ++serial;
        timers.set(id, { action, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  });
  const releaseLoader = trackLoader(loader);
  const { mountMobileTaskView, mountTaskView } = await loader.importModule("task-views.js");
  const host = node("main"),
    pending = new Map(),
    opened = [];
  const h = {
    host,
    timers,
    listeners,
    windowListeners,
    copies,
    reads,
    stops,
    opened,
    pending,
    document,
    identity: { deviceId: "device", cacheScope: "scope-a", connectionVersion: 1, threadId: "thread-a", connected: true },
    row: {
      id: "task-a",
      name: "验证后台任务的原生命令",
      status: detail ? "running" : "completed",
      canStop: true,
      token: "run-a",
      command: "node ./scripts/example.mjs\n--mode sample",
      outputKind: "live",
      output: "第一行\n第二行\n",
      outputTruncated: true,
      elapsedMs: 92345,
      startedAtMs: Date.UTC(2026, 10, 28, 14, 32, 12),
    },
    response: () => ({
      ok: true,
      threadId: "thread-a",
      ...(detail ? { taskId: "task-a", task: { ...h.row } } : { records: [{ ...h.row }] }),
    }),
    reader: () => h.response(),
    stopper: () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" }),
  };
  const options = {
    item: detail ? { kind: "task", taskId: "task-a", title: h.row.name } : { kind: "records" },
    getContext: () => h.identity,
    read: async (...args) => {
      reads.push(args);
      return h.reader(...args);
    },
    stop: async args => {
      stops.push(args);
      return h.stopper(args);
    },
    pending,
    openTask: task => opened.push(task),
    describeTask: describeTaskObject,
    buildTaskActions: buildTaskActionDescriptors,
  };
  const rawPage = mobile ? mountMobileTaskView(host, options) : mountTaskView(host, options);
  let pageDisposed = false;
  const disposePage = (...args) => {
    if (pageDisposed) return;
    pageDisposed = true;
    try {
      rawPage.dispose(...args);
    } finally {
      releaseLoader();
    }
  };
  trackCleanup(() => disposePage());
  h.page = { ...rawPage, dispose: disposePage };
  const flatten = root => [root, ...root.children.flatMap(flatten)];
  h.all = className => flatten(host).filter(node => node.classList.contains(className));
  h.find = className => h.all(className)[0];
  h.start = async () => {
    if (mobile) h.page.open(options.item);
    else h.page.setVisible(true);
    await settleTask();
  };
  h.refresh = async () => {
    h.page.open();
    await settleTask();
  };
  h.update = async () => {
    h.page.updateContext();
    await settleTask();
  };
  h.tab = name => h.all("task-detail-tab").find(tab => tab.id.endsWith(`-${name}`));
  return h;
}

test("后台任务能力失效时清除旧记录、名称与详情内容，不再展示停止按钮或轮询", async () => {
  for (const detail of [false, true]) {
    const h = await taskHarness({ detail });
    await h.start();
    assert.equal(h.timers.size, 1);
    if (detail) {
      assert.equal(h.find("task-stop").hidden, false);
      assert.ok(h.find("task-detail-content").textContent);
    } else assert.equal(h.all("task-record").length, 1);
    h.reader = () => ({ ...h.response(), supported: false, reason: "无法区分后台任务与普通命令" });
    await h.refresh();
    assert.equal(h.reads.length, 2);
    if (detail) {
      assert.equal(h.find("task-detail-name").textContent, "");
      assert.equal(h.find("task-detail-content").textContent, "");
      assert.equal(h.find("task-stop").hidden, true);
      assert.equal(h.find("task-detail-viewer").hidden, true);
    } else assert.equal(h.all("task-record").length, 0);
    assert.match(h.find("task-view-note").textContent, /普通命令/);
    assert.equal(h.timers.size, 0);
    assert.equal(h.stops.length, 0);
    h.page.dispose();
    assert.equal(h.listeners.size, 0);
  }
});

test("任务详情保留完整原名，元数据按状态、耗时、开始时间排列，结束后原位显示真实退出码", async () => {
  const h = await taskHarness();
  h.row.name = "<script>原生命令</script>\n" + "很长的任务名称".repeat(40);
  await h.start();
  assert.equal(h.find("task-detail-name").textContent, h.row.name);
  assert.equal(h.find("task-detail-name").title, h.row.name);
  assert.equal(h.all("task-view-heading").length, 0, "PC 内容不重复提供任务详情页头");
  const left = h.find("task-detail-facts");
  assert.equal(left.tabIndex, 0, "窄面板的执行信息可用键盘横向阅读");
  assert.deepEqual(
    left.children.filter(node => !node.classList.contains("task-detail-separator")).map(node => node.className),
    ["task-state task-running", "task-detail-duration", "task-detail-started"],
  );
  assert.equal(h.find("task-detail-duration").textContent, "1m32s");
  assert.match(h.find("task-detail-started").textContent, /^\d{4}-\d{2}-\d{2} \d{2}-\d{2} \d{2}:\d{2}:\d{2}开始$/);
  assert.equal(h.find("task-detail-exit").hidden, true);
  const slot = h.find("task-detail-action");
  h.row = { ...h.row, status: "completed", exitCode: 0, outputKind: "final" };
  await h.refresh();
  assert.equal(h.find("task-detail-action"), slot);
  assert.equal(h.find("task-stop").hidden, true);
  assert.equal(h.find("task-state").textContent, "已完成");
  assert.equal(h.find("task-detail-exit").textContent, "退出码0");
  assert.equal(h.find("task-detail-exit").hidden, false);
  assert.equal(h.timers.size, 0);
  h.row = { ...h.row, exitCode: null, elapsedMs: -1, startedAtMs: NaN };
  await h.refresh();
  assert.equal(h.find("task-detail-exit").hidden, true);
  assert.equal(h.find("task-detail-duration").hidden, true);
  assert.equal(h.find("task-detail-started").hidden, true);
  h.page.dispose();
});

test("任务详情停止在途与已受理保持原生执行状态，重复点击不重发，原生终态接替右侧按钮", async () => {
  const h = await taskHarness();
  let finish;
  h.stopper = () =>
    new Promise(resolve => {
      finish = resolve;
    });
  await h.start();
  const action = h.find("task-stop");
  action.emit("click");
  // 停止请求在途使用锁宽 Loading：保留“停止任务”原宽度并通过 aria-busy / aria-label 表达“正在请求停止”，不再切换为“请求中…”引起横向抖动。
  assert.equal(action.textContent, "停止任务");
  assert.equal(action.disabled, true);
  assert.equal(action.getAttribute("aria-busy"), "true");
  assert.equal(action.getAttribute("aria-label"), "正在请求停止");
  assert.equal(h.find("task-state").textContent, "执行中");
  action.emit("click");
  assert.equal(h.stops.length, 1);
  finish({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
  await settleTask();
  assert.equal(action.textContent, "已请求停止");
  assert.equal(action.disabled, true);
  assert.equal(action.hidden, false);
  assert.equal(h.find("task-state").textContent, "执行中");
  assert.equal(h.pending.size, 1);
  h.row = { ...h.row, status: "stopped", exitCode: 130 };
  await h.refresh();
  assert.equal(h.find("task-state").textContent, "已停止");
  assert.equal(action.hidden, true);
  assert.equal(h.find("task-detail-exit").textContent, "退出码130");
  assert.equal(h.pending.size, 0);
  assert.equal(h.stops[0].threadId, "thread-a");
  assert.equal(h.stops[0].token, "run-a");
  h.page.dispose();
});

test("任务详情自然完成先于停止回执时保留完成结果，迟到失败也不重建停止状态", async () => {
  for (const failure of [false, true]) {
    const h = await taskHarness();
    let resolve, reject;
    h.stopper = () =>
      new Promise((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
    await h.start();
    h.find("task-stop").emit("click");
    h.row = { ...h.row, status: "completed", exitCode: 0 };
    await h.refresh();
    if (failure) reject(new Error("迟到传输失败"));
    else resolve({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await settleTask();
    assert.equal(h.find("task-state").textContent, "已完成");
    assert.equal(h.find("task-stop").hidden, true);
    assert.equal(h.pending.size, 0);
    assert.equal(h.find("task-view-note").textContent, "");
    h.page.dispose();
  }
});

test("任务详情明确停止失败保留错误并允许主动重试，未知回执禁用按钮且不重发", async () => {
  for (const outcomeUnknown of [false, true]) {
    const h = await taskHarness();
    h.stopper = () => {
      throw Object.assign(new Error("原生停止失败详情"), { code: 409, outcomeUnknown });
    };
    await h.start();
    h.find("task-stop").emit("click");
    await settleTask();
    await h.refresh();
    assert.match(h.find("task-view-note").textContent, /原生停止失败详情/);
    assert.equal(h.find("task-state").textContent, "执行中");
    assert.equal(h.pending.size, outcomeUnknown ? 1 : 0);
    const action = h.find("task-stop");
    assert.equal(action.disabled, outcomeUnknown);
    assert.equal(action.textContent, outcomeUnknown ? "结果待确认" : "停止任务");
    h.stopper = () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    action.emit("click");
    await settleTask();
    assert.equal(h.stops.length, outcomeUnknown ? 1 : 2);
    h.page.dispose();
  }
});

test("任务详情停止响应身份不匹配保留未知回执，原生已请求停止不会再派发", async () => {
  const h = await taskHarness();
  h.stopper = () => ({ ok: true, threadId: "another", taskId: "task-a", status: "requested" });
  await h.start();
  h.find("task-stop").emit("click");
  await settleTask();
  assert.equal(h.find("task-stop").textContent, "结果待确认");
  assert.equal(h.pending.size, 1);
  h.page.dispose();
  const native = await taskHarness();
  native.row.stopRequested = true;
  await native.start();
  assert.equal(native.find("task-stop").textContent, "已请求停止");
  assert.equal(native.find("task-stop").disabled, true);
  native.find("task-stop").emit("click");
  assert.equal(native.stops.length, 0);
  native.page.dispose();
});

test("任务详情只读、断线、缺少停止能力和状态不可靠时不能停止，最近输出不冒充实时输出", async () => {
  for (const kind of ["readonly", "disconnected", "no-capability", "no-token", "unknown", "reason"]) {
    const h = await taskHarness();
    await h.start();
    if (kind === "readonly") h.identity.readOnly = true;
    if (kind === "disconnected") h.identity.connected = false;
    if (kind === "no-capability") h.row.canStop = false;
    if (kind === "no-token") h.row.token = "";
    if (kind === "unknown") h.row.status = "unknown";
    if (kind === "reason") h.reader = () => ({ ...h.response(), reason: "原生身份待核对" });
    if (["readonly", "disconnected"].includes(kind)) await h.update();
    else await h.refresh();
    assert.equal(h.find("task-stop").hidden, true, kind);
    h.find("task-stop").emit("click");
    assert.equal(h.stops.length, 0);
    if (kind === "disconnected") {
      assert.equal(h.tab("output").title, "最近输出");
      assert.equal(h.find("task-detail-content").textContent, h.row.output);
      assert.match(h.find("task-view-note").textContent, /断开/);
      assert.equal(h.timers.size, 0);
    }
    h.page.dispose();
  }
});

test("任务详情标签、换行和复制保留原文，刷新不抢选中标签与阅读位置", async () => {
  const h = await taskHarness();
  h.row.summary = "原生执行摘要";
  await h.start();
  const content = h.find("task-detail-content"),
    output = h.tab("output"),
    command = h.tab("command");
  assert.equal(output.getAttribute("aria-selected"), "true");
  assert.equal(h.find("task-detail-truncated").hidden, false);
  assert.equal(output.getAttribute("aria-label"), "实时输出（已截取）");
  content.scrollTop = 137;
  content.scrollLeft = 29;
  const writes = content.writes;
  await h.refresh();
  assert.equal(h.find("task-detail-content"), content);
  assert.equal(content.writes, writes);
  assert.equal(content.scrollTop, 137);
  command.emit("click");
  assert.equal(content.textContent, h.row.command);
  content.scrollTop = 45;
  content.scrollLeft = 11;
  h.row.output += "新输出\n";
  await h.refresh();
  assert.equal(command.getAttribute("aria-selected"), "true");
  assert.equal(content.scrollTop, 45);
  h.find("task-detail-wrap").emit("click");
  assert.equal(content.classList.contains("task-detail-no-wrap"), true);
  h.all("task-detail-control")
    .find(node => node.title === "复制命令")
    .emit("click");
  await settleTask();
  assert.equal(h.copies.at(-1), h.row.command);
  output.emit("click");
  assert.equal(content.scrollTop, 137);
  assert.equal(content.scrollLeft, 29);
  assert.equal(content.textContent, h.row.output);
  h.all("task-detail-control")
    .find(node => node.title === "复制实时输出")
    .emit("click");
  await settleTask();
  assert.equal(h.copies.at(-1), h.row.output, "复制原始输出，不包含截取标签或空状态文字");
  content.scrollTop = content.scrollHeight - content.clientHeight;
  h.row.output += "底部更新\n";
  await h.refresh();
  assert.equal(content.scrollTop, content.scrollHeight, "处于底部才继续跟随输出，真实浏览器会约束到最大 scrollTop");
  output.emit("keydown", { key: "End" });
  assert.equal(h.tab("summary").getAttribute("aria-selected"), "true");
  assert.equal(content.textContent, "原生执行摘要");
  assert.equal(h.document.activeElement, h.tab("summary"));
  h.page.dispose();
});

test("任务详情保留原生摘要和输出错误，结束输出未补齐时保留最近输出及真实截取标记", async () => {
  const h = await taskHarness();
  await h.start();
  const original = h.row.output;
  h.row.outputError = "实时读取失败";
  await h.refresh();
  assert.equal(h.tab("output").title, "最近输出");
  h.row = {
    ...h.row,
    status: "completed",
    output: undefined,
    outputKind: "final",
    outputPending: true,
    outputError: "原生输出暂不可读",
    summary: "任务已完成",
  };
  await h.refresh();
  assert.equal(h.find("task-detail-content").textContent, original);
  assert.equal(h.tab("output").title, "最近输出");
  assert.equal(h.find("task-detail-truncated").hidden, false);
  assert.equal(h.tab("summary").hidden, false);
  assert.match(h.find("task-view-note").textContent, /暂不可读/);
  assert.equal([...h.timers.values()][0].delay, 1000);
  h.row = { ...h.row, output: "最终原文", outputTruncated: false, outputPending: false, outputError: "" };
  await h.refresh();
  assert.equal(h.tab("output").title, "输出");
  assert.equal(h.find("task-detail-truncated").hidden, true);
  assert.equal(h.find("task-detail-content").textContent, "最终原文");
  assert.equal(h.timers.size, 0);
  h.page.dispose();
});

test("任务详情空输出不伪造退出码或复制占位，原生运行代次变化清掉旧输出", async () => {
  const h = await taskHarness();
  await h.start();
  h.row = { ...h.row, token: "run-b", output: undefined, command: "", outputKind: undefined, elapsedMs: undefined, startedAtMs: undefined };
  await h.refresh();
  assert.equal(h.find("task-detail-content").textContent, "暂无输出");
  assert.equal(h.find("task-detail-exit").hidden, true);
  assert.equal(h.find("task-detail-truncated").hidden, true);
  const copy = h.all("task-detail-control").find(node => node.title === "复制输出");
  assert.equal(copy.disabled, true);
  copy.emit("click");
  assert.equal(h.copies.length, 0);
  h.page.dispose();
});

test("任务详情隐藏和关闭只取消读取，迟到读取或停止回执不能污染新授权", async () => {
  const h = await taskHarness();
  await h.start();
  let readDone, stopDone;
  h.find("task-detail-content").scrollTop = 80;
  h.stopper = () =>
    new Promise(resolve => {
      stopDone = resolve;
    });
  h.find("task-stop").emit("click");
  h.reader = () =>
    new Promise(resolve => {
      readDone = resolve;
    });
  h.page.open();
  h.page.setVisible(false);
  assert.equal(h.reads.at(-1)[2].aborted, true);
  assert.equal(h.timers.size, 0);
  h.identity.cacheScope = "scope-b";
  h.pending.clear();
  h.page.updateContext();
  assert.equal(h.find("task-detail-name").textContent, "");
  assert.equal(h.find("task-detail-content").textContent, "");
  readDone(h.response());
  stopDone({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
  await settleTask();
  assert.equal(h.find("task-detail-content").textContent, "");
  assert.equal(h.pending.size, 0);
  assert.equal(h.stops.length, 1);
  h.reader = () => h.response();
  h.page.setVisible(true);
  await settleTask();
  assert.equal(h.find("task-state").textContent, "执行中");
  h.page.dispose();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.stops.length, 1);
});

test("任务详情读取身份错配时禁用停止，未通知刷新前更换会话身份也不能派发", async () => {
  const h = await taskHarness();
  await h.start();
  h.reader = () => ({ ...h.response(), taskId: "wrong-task" });
  await h.refresh();
  assert.equal(h.find("task-stop").hidden, true);
  assert.match(h.find("task-view-note").textContent, /身份/);
  h.reader = () => h.response();
  await h.refresh();
  h.identity.cacheScope = "scope-other";
  h.find("task-stop").emit("click");
  assert.equal(h.stops.length, 0);
  h.page.dispose();
});

test("手机任务详情页头固定显示任务详情与返回，不带原生长名称，返回仅释放视图", async () => {
  const flushExitTimers = h => {
    for (const [id, entry] of [...h.timers.entries()]) {
      if (entry.delay === MOBILE_SCREEN_FALLBACK_MS) {
        h.timers.delete(id);
        entry.action();
      }
    }
  };
  const h = await taskHarness({ mobile: true });
  h.row.name = "很长的原生命令".repeat(40);
  await h.start();
  const head = h.find("session-tools-heading");
  assert.equal(head.children[0].textContent, "任务详情");
  assert.equal(head.children[1].textContent, "返回");
  assert.equal(h.find("task-detail-name").textContent, h.row.name);
  h.page.back();
  assert.equal(
    h.host.children[0]?.classList.contains("session-tools-visible"),
    false,
    "返回时应先移除 session-tools-visible 播放 165ms 退场动画",
  );
  flushExitTimers(h);
  assert.equal(h.host.children.length, 0);
  assert.equal(h.stops.length, 0);
  assert.equal(h.listeners.size, 0);
  assert.equal(h.windowListeners.size, 0);
  const listH = await taskHarness({ mobile: true, detail: false });
  await listH.start();
  assert.equal(listH.find("session-tools-heading").children[0].textContent, "后台任务");
  listH.page.back();
  assert.equal(
    listH.host.children[0]?.classList.contains("session-tools-visible"),
    false,
    "列表返回时应先移除 session-tools-visible 播放 165ms 退场动画",
  );
  flushExitTimers(listH);
  assert.equal(listH.host.children.length, 0);
});

test("任务记录切回可见、只读态变化、失败恢复及增量轮询均原位复用按钮节点，避免 hover 高亮重复闪烁", async () => {
  const h = await taskHarness({ detail: false });
  const rowA = {
    id: "task-a",
    name: "node --test a.mjs",
    status: "completed",
    elapsedMs: 12000,
    completedAtMs: Date.UTC(2026, 11, 1, 5, 50, 0),
    exitCode: 0,
  };
  const rowB = {
    id: "task-b",
    name: "node --test b.mjs",
    status: "failed",
    elapsedMs: 33000,
    completedAtMs: Date.UTC(2026, 11, 1, 5, 54, 0),
    exitCode: 1,
  };
  let rows = [rowB, rowA];
  h.reader = () => ({ ok: true, threadId: "thread-a", records: rows.map(r => ({ ...r })) });

  // 1. 首次打开记录列表：加载前提示“正在读取…”，完成后渲染两行记录
  await h.start();
  const body = h.find("task-view-body");
  const note = h.find("task-view-note");
  const [btnB, btnA] = h.all("task-record");
  assert.equal(h.all("task-record").length, 2);
  assert.equal(note.hidden, true);
  const mountsAfterInitial = body.mounts;
  const replacesAfterInitial = body.replaces || 0;

  // 2. 切回可见（隐藏后重新显示同一会话的任务记录）：不闪现“正在读取…”，数据未变时不重建或重插节点
  let resolveReopen;
  h.reader = () =>
    new Promise(resolve => {
      resolveReopen = resolve;
    });
  h.page.setVisible(false);
  h.page.setVisible(true);
  assert.equal(note.hidden, true, "已有记录切回可见时不得先闪出“正在读取…”顶动布局");
  assert.equal(note.textContent, "");
  resolveReopen({ ok: true, threadId: "thread-a", records: rows.map(r => ({ ...r })) });
  await settleTask();
  assert.equal(h.all("task-record")[0], btnB, "相同记录切回可见后原位保留按钮节点");
  assert.equal(h.all("task-record")[1], btnA);
  assert.equal(body.mounts, mountsAfterInitial, "数据未变不得重复插入既有节点");
  assert.equal(body.replaces || 0, replacesAfterInitial);

  // 3. 记录列表纯只读：外部占用等原因引起 readOnly 翻转时，不触发无意义重读或节点重建
  const readsBeforeReadOnly = h.reads.length;
  h.identity.readOnly = true;
  await h.update();
  assert.equal(h.reads.length, readsBeforeReadOnly, "记录列表不应因 readOnly 变化重复拉取与重建");
  assert.equal(h.all("task-record")[0], btnB);
  assert.equal(h.all("task-record")[1], btnA);

  // 4. 偶发读取失败后恢复且数据未变：展示后清除错误提示，但全程保留原按钮节点
  h.reader = () => {
    throw new Error("AGY 会话历史已变化，请重新读取任务记录");
  };
  await h.refresh();
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /会话历史已变化/);
  assert.equal(h.all("task-record")[0], btnB);
  h.reader = () => ({ ok: true, threadId: "thread-a", records: rows.map(r => ({ ...r })) });
  await h.refresh();
  assert.equal(note.hidden, true, "恢复成功后应清除旧错误提示");
  assert.equal(h.all("task-record")[0], btnB, "失败恢复且记录未变时原位保留既有按钮");
  assert.equal(h.all("task-record")[1], btnA);
  assert.equal(body.mounts, mountsAfterInitial);

  // 5. 轮询头部新增记录且其中一条原记录标题更新：未变化的 btnA 原位不动，btnB 保留原按钮并更新标题与点击名称，新记录插到首位
  const rowC = {
    id: "task-c",
    name: "git push origin main",
    status: "completed",
    elapsedMs: 17000,
    completedAtMs: Date.UTC(2026, 11, 1, 5, 58, 0),
    exitCode: 0,
  };
  const rowBUpdated = { ...rowB, name: "node --test b-renamed.mjs" };
  rows = [rowC, rowBUpdated, rowA];
  await h.refresh();
  const listAfterAppend = h.all("task-record");
  assert.equal(listAfterAppend.length, 3);
  assert.equal(listAfterAppend[0].title, "git push origin main");
  assert.equal(listAfterAppend[1], btnB, "内容变更的行仍应原位保留按钮节点");
  assert.equal(listAfterAppend[2], btnA, "未变化的既有行应原位保留按钮节点");
  assert.equal(body.mounts, mountsAfterInitial + 1, "头部新增一条记录时仅插入 1 个新按钮，不重插后续已有按钮");
  btnB.emit("click");
  assert.deepEqual({ ...h.opened.at(-1) }, { id: "task-b", name: "node --test b-renamed.mjs" });

  // 6. 切换授权/连接代次（identity 变化）时仍彻底清理旧节点，不跨上下文复用
  h.identity.connectionVersion = 2;
  await h.update();
  const listAfterReconnect = h.all("task-record");
  assert.equal(listAfterReconnect.length, 3);
  assert.notEqual(listAfterReconnect[1], btnB, "连接代次变化时须清理并重建节点，防止跨代次残留");
  assert.notEqual(listAfterReconnect[2], btnA);
  h.page.dispose();
});

test("新标签入口原位替换、记录按会话复用，失效标签不能借用当前身份", async () => {
  const h = await harness();
  h.api.openFile("README.md");
  const file = h.visibleTabs()[0],
    view = h.visibleViews()[0];
  view.readingPosition = 47;
  const plus = h.toolbar.children.find(n => n.getAttribute("aria-label") === "新建标签页");
  plus.emit("click");
  const first = h.renderers.at(-1);
  plus.emit("click");
  const next = h.renderers.at(-1);
  h.visibleTabs()[1].children[0].emit("click");
  first.choose("records");
  assert.equal(h.visibleTabs()[0], file);
  assert.equal(h.visibleTabs()[1], h.selected());
  assert.equal(first.disposed, true);
  const record = h.selected(),
    records = h.renderers.at(-1);
  assert.equal(record.children[0].children.at(-1).textContent, "后台任务");
  h.visibleTabs()[2].children[0].emit("click");
  next.choose("records");
  assert.equal(h.selected(), record);
  assert.equal(h.visibleTabs().length, 2);
  assert.equal(view.readingPosition, 47);
  records.options.openTask({ id: "A", name: "原生命令" });
  assert.equal(h.renderers.at(-1).kind, "task");
  assert.equal(h.selected().children[0].getAttribute("aria-label"), "原生命令");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "任务详情");
  h.state.threadId = "thread-b";
  h.api.updateContext();
  records.options.openTask({ id: "A", name: "旧会话" });
  assert.equal(h.visibleTabs().length, 0);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 3);
  h.api.dispose();
});

test("隐藏创建等待面板保留原操作，迟到会话标签可在隐藏状态接替", async () => {
  const h = await harness(),
    closed = [];
  const pending = h.api.openSideCreation({ requestId: "request-a", onClose: () => closed.push(true) });
  h.toggle.emit("click");
  assert.equal(pending.isVisible(), false);
  assert.equal(h.tablist.children.length, 1);
  assert.equal(closed.length, 0, "隐藏不能当成用户关闭等待标签");
  h.api.openSideThread({ id: "side-a" }, { reveal: pending.isVisible() });
  pending.close();
  assert.equal(h.dock.hidden, true);
  assert.equal(h.tablist.children.length, 1);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.views.children[0].children[0].classList.contains("conversation-pane--side"), true);
  h.api.dispose();
});

test("PC 新建等待在右侧标签显示，重复操作复用标签，关闭只结束展示", async () => {
  const h = await harness(),
    closed = [];
  h.api.openFile("keep.md");
  const pending = h.api.openSideCreation({ requestId: "request-a", onClose: () => closed.push("a") });
  assert.equal(h.dock.hidden, false);
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.conversation.inert, false);
  const status = h.views.children[1].children[0];
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.children[1].textContent, "正在创建侧边会话…");
  h.api.openSideCreation({ requestId: "request-a" });
  assert.equal(h.tablist.children.length, 2);
  pending.update(true);
  assert.equal(status.children[0].hidden, true);
  assert.match(status.children[1].textContent, /确认创建结果/);
  h.api.openSideThread({ id: "side-a" });
  pending.close();
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.selected(), h.tablist.children[1]);
  assert.deepEqual(closed, ["a"]);
  pending.close();
  assert.deepEqual(closed, ["a"]);
  h.api.dispose();
});

test("后台创建等待句柄只更新或关闭所属会话，不操作当前会话的同名等待标签", async () => {
  const h = await harness();
  const first = h.api.openSideCreation({ requestId: "request-a" });
  h.state.threadId = "thread-b";
  h.api.updateContext();
  const second = h.api.openSideCreation({ requestId: "request-a" });
  const current = h.visibleViews()[0];
  assert.equal(first.isVisible(), false);
  assert.equal(second.isVisible(), true);
  first.update(true);
  assert.equal(current.children[0].children[1].textContent, "正在创建侧边会话…");
  first.close();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleViews()[0], current);
  assert.equal(second.isVisible(), true);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  second.close();
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.dock.hidden, true);
  h.api.dispose();
});

test("侧边正文打开文件交给外层同级标签，保留侧边面板、行号和读取身份", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const pane = h.panes[0],
    paneRoot = pane.root,
    paneView = h.views.children[0];
  const draft = { text: "侧边原草稿", scroll: 120 };
  paneRoot.draft = draft;
  paneRoot.readingPosition = 260;
  pane.callbacks.onOpenFile("E:/repo/src/app.js", 12);
  assert.equal(h.tablist.children.length, 2);
  assert.equal(paneView.hidden, true);
  assert.equal(paneRoot.isConnected, true);
  assert.equal(paneRoot.draft, draft);
  assert.equal(paneRoot.readingPosition, 260);
  const file = h.renderers[0];
  assert.deepEqual(file.calls, [["file", "E:/repo/src/app.js", 12]]);
  assert.equal(file.options.getContext().threadId, "side-a", "文件读取使用来源侧边而非当前主会话");
  h.api.openSideThread({ id: "side-a" });
  pane.callbacks.onOpenFile("E:/repo/src/app.js", 25);
  assert.equal(h.tablist.children.length, 2, "重复文件复用原来源标签");
  assert.deepEqual(file.calls.at(-1), ["file", "E:/repo/src/app.js", 25]);
  h.api.openSideThread({ id: "side-a" });
  assert.equal(h.views.children[0].children[0], paneRoot);
  assert.equal(paneRoot.draft, draft);
  assert.equal(paneRoot.readingPosition, 260);
  h.api.dispose();
});

test("侧边文件回调拒绝非激活标签、后台主会话及授权失效后的请求", async () => {
  const h = await harness();
  h.api.openSideThread({ id: "side-a" });
  const pane = h.panes[0];
  h.api.openSideThread({ id: "side-b" });
  pane.callbacks.onOpenFile("src/app.js", 8);
  assert.equal(h.renderers.length, 0, "未选中的侧边标签不能打开文件");
  h.api.openSideThread({ id: "side-a" });
  h.state.threadId = "thread-b";
  h.api.updateContext();
  pane.callbacks.onOpenFile("src/app.js", 8);
  assert.equal(h.renderers.length, 0, "后台主会话不能在当前会话打开文件");
  h.state.threadId = "thread-a";
  h.api.updateContext();
  h.state.cacheScope = "scope-b";
  pane.callbacks.onOpenFile("src/app.js", 8);
  assert.equal(h.renderers.length, 0, "授权改变后即使布局尚未刷新也拒绝旧请求");
  h.api.updateContext();
  assert.equal(pane.disposed, true);
  h.api.dispose();
});

test("侧边与主会话及不同侧边的同名文件分别读取，切换后保留来源标签", async () => {
  const h = await harness(),
    path = "/repo/readme.md";
  h.api.openFile(path);
  const mainFile = h.renderers[0];
  const sendFrom = (id, kind = "side") => {
    h.api[kind === "side" ? "openSideThread" : "openSubagent"]({ id });
    const pane = h.panes.find(item => item.threadId === id && item.mode === kind);
    pane.callbacks.onOpenFile(path, 4);
  };
  sendFrom("side-a");
  const sideA = h.renderers[1];
  sendFrom("side-b");
  const sideB = h.renderers[2];
  sendFrom("agent-a", "subagent");
  const agent = h.renderers[3];
  assert.equal(h.tablist.children.length, 7);
  assert.deepEqual(
    [mainFile, sideA, sideB, agent].map(file => file.options.getContext().threadId),
    ["thread-a", "side-a", "side-b", "agent-a"],
  );
  sideA.options.embedded.onOpenFile("/repo/other.md", 9);
  const nested = h.renderers[4];
  assert.equal(nested.options.getContext().threadId, "side-a");
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(sideA.options.getContext().threadId, "side-a", "后台读取不借用新的主会话");
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 8);
  h.state.cacheScope = "scope-b";
  h.api.updateContext();
  assert.equal(sideA.options.getContext().threadId, undefined);
  assert.equal(h.visibleTabs().length, 0);
  h.api.dispose();
});

test("普通手机和 Android 保留原页文件预览，销毁后不再响应打开文件", async () => {
  for (const options of [{ desktop: false }, { android: true }]) {
    const mobile = await harness(options);
    mobile.api.openFile("src/app.js", 7);
    assert.equal(mobile.renderers.length, 1);
    // 移动端首次创建原页预览（mountSessionToolPages 内部 updateContext）+ applyMobileOverride 同步上下文 + openFile("src/app.js", 7)。
    assert.deepEqual(mobile.renderers[0].calls, [["context"], ["context"], ["file", "src/app.js", 7]]);
    mobile.api.dispose();
    mobile.api.openFile("src/other.js", 1);
    assert.equal(mobile.renderers.length, 1);
  }
});

test("新标签页功能入口包在居中内容区中，样式限制卡片最小/最大尺寸并按 4/6 线居中", async () => {
  const chosen = [];
  const makeNode = (tag, className = "", text = "") => {
    const node = {
      tag,
      className,
      text,
      children: [],
      attributes: new Map(),
      disabled: false,
      title: "",
      append(...items) {
        for (const item of items) {
          item.parent = this;
          this.children.push(item);
        }
      },
      remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this);
      },
      replaceChildren(...items) {
        this.text = "";
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      get textContent() {
        return this.text + this.children.map(c => c.textContent).join("");
      },
      set textContent(v) {
        this.text = String(v);
        this.children = [];
      },
    };
    return node;
  };
  const host = makeNode("main");
  await withHarnessMocks(
    {
      "ui/dom.js": {
        element: makeNode,
        button: (text, label, action, className) => ({
          tag: "button",
          className,
          text,
          label,
          action,
          disabled: false,
          children: [],
          attributes: new Map(),
          append(...items) {
            this.children.push(...items);
          },
          get textContent() {
            return this.text + this.children.map(c => c.textContent).join("");
          },
        }),
      },
      "ui/icons.js": {
        icon: name => ({
          tag: "svg",
          className: `icon-${name}`,
          text: "",
          children: [],
          get textContent() {
            return "";
          },
        }),
      },
      "ui/clipboard.js": { copyText: async () => {} },
    },
    async loader => {
      const { mountTaskLauncher } = await loader.importModule("task-views.js");
      const launcher = mountTaskLauncher(
        host,
        () => ({ threadId: "t1", canCreateSide: true, taskScopeSupported: true, subagentsEnabled: true }),
        id => chosen.push(id),
      );
      launcher.open();
      const section = host.children[0];
      assert.equal(section.className, "task-launcher");
      assert.equal(section.children.length, 1);
      const content = section.children[0];
      assert.equal(content.className, "task-launcher-content");
      assert.equal(content.children[0].tag, "h2");
      assert.equal(content.children[0].textContent, "打开");
      const grid = content.children[1];
      assert.equal(grid.className, "task-launcher-grid");
      assert.deepEqual(
        grid.children.map(card => card.label),
        ["查看变更", "浏览文件", "创建侧边会话", "子智能体", "后台任务", "终端"],
      );
      assert.equal(grid.children[3].disabled, false);
      assert.equal(grid.children.at(-1).disabled, true);
      grid.children[0].action();
      grid.children[3].action();
      assert.deepEqual(chosen, ["changes", "subagents"]);
      const disabledLauncher = mountTaskLauncher(
        host,
        () => ({ threadId: "t1", canCreateSide: true, taskScopeSupported: true, subagentsEnabled: false }),
        () => {},
      );
      disabledLauncher.open();
      assert.equal(host.children[1].children[0].children[1].children[3].disabled, true, "当前会话不支持子智能体时禁用该入口");
      disabledLauncher.dispose();
      let dynCtx = { threadId: "t1", canCreateSide: true, taskScopeSupported: true, subagentsEnabled: true, relatedViewKind: "subagent" };
      const dynLauncher = mountTaskLauncher(
        host,
        () => dynCtx,
        () => {},
      );
      dynLauncher.open();
      const dynSubCard = host.children[1].children[0].children[1].children[3];
      assert.equal(dynSubCard.disabled, true, "主视图处于关联会话时新标签页应禁用子智能体卡片");
      dynCtx = { ...dynCtx, relatedViewKind: "" };
      dynLauncher.setVisible(true);
      assert.equal(dynSubCard.disabled, false, "隐藏切回可见时应即时刷新新标签页禁用态");
      dynLauncher.dispose();
      launcher.dispose();
      assert.equal(host.children.length, 0);
    },
  );

  const css = loadHarnessCss();
  const launcherDecls = css.getDeclarations(".task-launcher", { media: null, container: null });
  assert.equal(launcherDecls.get("--task-launcher-card-min-w"), "120px");
  assert.equal(launcherDecls.get("--task-launcher-card-max-w"), "168px");
  assert.equal(launcherDecls.get("--task-launcher-card-min-h"), "68px");
  assert.equal(launcherDecls.get("--task-launcher-card-max-h"), "108px");
  assert.equal(launcherDecls.get("grid-template-rows"), "minmax(20px,4fr) auto minmax(20px,6fr)");
  assert.equal(launcherDecls.get("justify-items"), "center");

  const contentDecls = css.getDeclarations(".task-launcher-content", { media: null, container: null });
  assert.equal(contentDecls.get("grid-row"), "2");
  assert.equal(contentDecls.get("width"), "100%");
  assert.equal(contentDecls.get("max-width"), "calc(var(--task-launcher-card-max-w) * 2 + var(--task-launcher-gap))");
  assert.equal(contentDecls.get("min-width"), "0");

  assert.equal(
    css.getDeclarationValue(".task-launcher-content", "max-width", { container: "min-width: 384px" }),
    "calc(var(--task-launcher-card-max-w) * 3 + var(--task-launcher-gap) * 2)",
  );
  assert.equal(
    css.getDeclarationValue(".task-launcher-grid", "grid-template-columns", { container: "min-width: 384px" }),
    "repeat(3,minmax(var(--task-launcher-card-min-w),var(--task-launcher-card-max-w)))",
  );

  const actionDecls = css.getDeclarations(".task-launcher-action", { media: null, container: null });
  assert.equal(actionDecls.get("max-width"), "var(--task-launcher-card-max-w)");
  assert.equal(actionDecls.get("min-height"), "var(--task-launcher-card-min-h)");
  assert.equal(actionDecls.get("max-height"), "var(--task-launcher-card-max-h)");
  assert.equal(actionDecls.get("align-items"), "flex-start");
  assert.equal(actionDecls.get("text-align"), "left");
});

test("标签页去除 hover 底色高亮，并支持右键菜单关闭其他、左侧、右侧和全部标签页", async () => {
  const closeOthersSvg = await renderRealIconMarkup("closeOthers");
  const css = loadHarnessCss();
  assert.equal(css.hasAnyDeclaration(".workspace-reader-tab:hover", "background"), false, "标签页本身不再渲染 hover 底色高亮");
  assert.equal(
    css.hasAnyDeclaration(".workspace-reader-tab:hover", "background-color"),
    false,
    "标签页本身不再渲染 hover background-color",
  );
  const buttonHoverRule = css.findRules(
    (_sel, _rule, normSel) =>
      normSel.startsWith(":where(button:not(:disabled):not(") &&
      normSel.endsWith(")):hover") &&
      normSel.includes(".workspace-reader-tab-select") &&
      normSel.includes(".workspace-reader-tab-close"),
  );
  assert.ok(
    buttonHoverRule.some(r => r.declarations.some(d => d.prop === "background" && d.value === "var(--hover)")),
    "通用按钮 hover 底色规则须排除 .workspace-reader-tab-select 与 .workspace-reader-tab-close",
  );
  assert.equal(css.getDeclarationValue(".workspace-reader-tab:hover > .workspace-reader-tab-close", "visibility"), "visible");
  assert.match(closeOthersSvg, /<path /, "icons.js 应提供关闭其他标签页线性图标");

  const h = await harness();
  // 在另一个会话中也放一个标签，确认批量关闭只影响当前会话
  h.state.threadId = "thread-other";
  h.api.openFile("other.md");
  h.state.threadId = "thread-a";
  h.api.updateContext();

  const closed = [];
  h.api.openFile("a.md");
  h.api.openFile("b.md");
  h.api.openFile("c.md");
  h.api.openFile("d.md");
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["a.md", "b.md", "c.md", "d.md"],
  );
  assert.equal(h.selected(), h.visibleTabs()[3], "默认选中最后一个打开的 d.md");

  // 1. 在首标签 a.md 右键：不切换当前选中标签，关闭其他可用、关闭左侧禁用、关闭右侧和全部可用，不覆盖 role=tab 的 aria-controls
  const tabA = h.visibleTabs()[0];
  const ariaControlsBefore = tabA.children[0].getAttribute("aria-controls");
  const ctxEvent = tabA.emit("contextmenu", { clientX: 120, clientY: 28 });
  assert.equal(ctxEvent.prevented, true);
  assert.equal(h.selected(), h.visibleTabs()[3], "右键未选中标签不得切换当前标签");
  assert.equal(tabA.children[0].getAttribute("aria-controls"), ariaControlsBefore);
  assert.ok(h.popup());
  assert.deepEqual({ ...h.popup().options.position }, { x: 120, y: 28 });
  assert.deepEqual(
    Array.from(h.popup().menuOptions, o => [o.value, o.label, o.disabled]),
    [
      ["closeOthers", "关闭其他标签页", false],
      ["closeLeft", "关闭左侧标签页", true],
      ["closeRight", "关闭右侧标签页", false],
      ["closeAll", "关闭全部标签页", false],
    ],
  );

  // Esc 关闭标签菜单时仅收起菜单并恢复焦点到标签按钮，不隐藏面板
  const escEvent = h.dock.emit("keydown", { key: "Escape" });
  assert.equal(escEvent.prevented, true);
  assert.equal(h.popup(), null);
  assert.equal(h.dock.hidden, false);
  assert.equal(h.document.activeElement, tabA.children[0]);

  // 2. 在 c.md（index 2）右键执行“关闭左侧标签页”，当前选中 d.md 保持不动
  h.visibleTabs()[2].emit("contextmenu", { clientX: 300, clientY: 28 });
  assert.deepEqual(
    Array.from(h.popup().menuOptions, o => o.disabled),
    [false, false, false, false],
  );
  const closeLeft = h.popup().menuOptions.find(o => o.value === "closeLeft");
  h.closePopup(true);
  closeLeft.action();
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["c.md", "d.md"],
  );
  assert.equal(h.selected().children[0].children.at(-1).textContent, "d.md", "关闭左侧未命中当前标签时保持原选中标签");
  assert.equal(h.renderers[1].disposed, true);
  assert.equal(h.renderers[2].disposed, true);

  // 3. 再追加 e.md，选中 e.md；在 c.md（index 0）右键执行“关闭右侧标签页”，选中态切回 c.md
  h.api.openFile("e.md");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "e.md");
  h.visibleTabs()[0].emit("contextmenu", { clientX: 110, clientY: 28 });
  const closeRight = h.popup().menuOptions.find(o => o.value === "closeRight");
  h.closePopup(true);
  closeRight.action();
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["c.md"],
  );
  assert.equal(h.selected().children[0].children.at(-1).textContent, "c.md", "关闭右侧包含原选中标签时切回触发菜单的标签");

  // 4. 仅剩单标签 c.md 时，键盘 ContextMenu 打开菜单，关闭其他与左右关闭均禁用，关闭全部可用
  h.tablist.emit("keydown", { key: "ContextMenu", target: h.visibleTabs()[0].children[0] });
  assert.ok(h.popup());
  assert.equal(h.popup().options.position, null);
  assert.deepEqual(
    Array.from(h.popup().menuOptions, o => [o.value, o.disabled]),
    [
      ["closeOthers", true],
      ["closeLeft", true],
      ["closeRight", true],
      ["closeAll", false],
    ],
  );

  // 4b. 追加 f.md 与 g.md（当前选中 g.md），在未选中的 f.md 右键执行“关闭其他标签页”：仅保留 f.md 并切换选中态到 f.md
  h.closePopup(true);
  h.api.openFile("f.md");
  h.api.openFile("g.md");
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["c.md", "f.md", "g.md"],
  );
  assert.equal(h.selected().children[0].children.at(-1).textContent, "g.md");
  h.visibleTabs()[1].emit("contextmenu", { clientX: 210, clientY: 28 });
  assert.deepEqual(
    Array.from(h.popup().menuOptions, o => [o.value, o.disabled]),
    [
      ["closeOthers", false],
      ["closeLeft", false],
      ["closeRight", false],
      ["closeAll", false],
    ],
  );
  const closeOthers = h.popup().menuOptions.find(o => o.value === "closeOthers");
  h.closePopup(true);
  closeOthers.action();
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["f.md"],
  );
  assert.equal(h.selected().children[0].children.at(-1).textContent, "f.md", "关闭其他包含原选中标签时切回触发菜单的标签");
  // 再打开 h.md，在当前已选中的 h.md 上执行“关闭其他标签页”：保留 h.md 且选中不变，同时触发被关侧边创建页的 onClose
  h.api.openSideCreation({ requestId: "req-close-others", onClose: () => closed.push("req-close-others") });
  h.api.openFile("h.md");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "h.md");
  h.visibleTabs()[2].emit("contextmenu", { clientX: 260, clientY: 28 });
  const closeOthersOnActive = h.popup().menuOptions.find(o => o.value === "closeOthers");
  h.closePopup(true);
  closeOthersOnActive.action();
  assert.deepEqual(
    h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent),
    ["h.md"],
  );
  assert.equal(h.selected().children[0].children.at(-1).textContent, "h.md");
  assert.deepEqual(closed, ["req-close-others"]);

  // 5. 切会话后自动收起原标签菜单，且迟到的旧菜单回调不得关闭当前会话标签
  h.visibleTabs()[0].emit("contextmenu", { clientX: 140, clientY: 28 });
  const staleCloseAll = h.popup().menuOptions.find(o => o.value === "closeAll").action;
  const staleCloseOthers = h.popup().menuOptions.find(o => o.value === "closeOthers").action;
  h.state.threadId = "thread-other";
  h.api.updateContext();
  assert.equal(h.popup(), null, "切换会话必须关闭原标签右键菜单");
  staleCloseAll();
  staleCloseOthers();
  assert.equal(h.visibleTabs().length, 1, "旧会话的菜单动作不能关闭新会话标签");
  assert.equal(h.visibleTabs()[0].children[0].children.at(-1).textContent, "other.md");

  // 6. 切回 thread-a 并追加 side-creation，执行“关闭全部标签页”释放全部标签、触发 onClose 并收起面板
  h.state.threadId = "thread-a";
  h.api.updateContext();
  h.api.openSideCreation({ requestId: "req-close-all", onClose: () => closed.push("req-close-all") });
  assert.equal(h.visibleTabs().length, 2);
  h.visibleTabs()[1].emit("contextmenu", { clientX: 220, clientY: 28 });
  assert.deepEqual(
    Array.from(h.popup().menuOptions, o => [o.value, o.disabled]),
    [
      ["closeOthers", false],
      ["closeLeft", false],
      ["closeRight", true],
      ["closeAll", false],
    ],
  );
  const closeAll = h.popup().menuOptions.find(o => o.value === "closeAll");
  h.closePopup(true);
  closeAll.action();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.dock.hidden, true, "关闭全部标签后收起面板并恢复聊天宽度");
  assert.equal(h.document.activeElement, h.trigger);
  assert.deepEqual(closed, ["req-close-others", "req-close-all"]);

  // 确认另一个会话的标签未受影响
  h.state.threadId = "thread-other";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);

  // 面板内文件行打开的右键菜单在按 Esc、切换标签或隐藏面板时也自动收起
  h.api.openFile("second.md");
  const fileRow = {
    isConnected: true,
    disabled: false,
    menuOptions: [{ value: "openPreviewWindow", label: "在独立窗口中打开", action() {} }],
    focus() {
      h.document.activeElement = this;
    },
  };
  h.dock.contains = target => target === fileRow;
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  assert.equal(h.popup()?.trigger, fileRow);
  const fileEsc = h.dock.emit("keydown", { key: "Escape" });
  assert.equal(fileEsc.prevented, true);
  assert.equal(h.popup(), null, "在右侧面板内按 Esc 先关闭文件右键菜单，不隐藏整个面板");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.document.activeElement, fileRow);
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  h.visibleTabs()[0].children[0].emit("click");
  assert.equal(h.popup(), null, "切换标签页时自动关闭右侧面板内的文件右键菜单");
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  h.toggle.emit("click");
  assert.equal(h.popup(), null, "隐藏右侧标签面板时自动关闭面板内的文件右键菜单");
  h.api.dispose();
});

test("任务记录列表项保持固定高度，超长或多行标题单行省略且完整命令保留在提示中", async () => {
  const h = await taskHarness({ detail: false });
  const multiLineCommand = "Write-Output 'line1'\nGet-ChildItem -Path 'E:\\\\code\\\\very-long-path'\nFormat-Table -AutoSize";
  h.row = {
    id: "task-long",
    name: multiLineCommand,
    status: "cancelled",
    elapsedMs: 37000,
    completedAtMs: Date.UTC(2026, 11, 1, 4, 51, 56),
  };
  await h.start();

  const recordBtn = h.find("task-record");
  const titleWrap = h.find("task-record-title");
  const nameNode = h.find("task-record-name");
  assert.ok(recordBtn, "应渲染 .task-record 列表项");
  assert.ok(titleWrap, "应渲染 .task-record-title 标题行");
  assert.ok(nameNode, "标题文本应挂载 .task-record-name 以便单行省略");
  assert.equal(nameNode.textContent, multiLineCommand);
  assert.equal(recordBtn.title, multiLineCommand, "完整命令保留在 title 提示中");
  assert.equal(recordBtn.getAttribute("aria-label"), multiLineCommand);
  h.page.dispose();

  const css = loadHarnessCss();
  const recordDecls = css.getDeclarations(".task-record", { media: null });
  assert.equal(
    recordDecls.get("--task-record-height"),
    "calc(var(--menu-font-size) * 1.4 + var(--menu-description-font-size) * 1.5 + 26px)",
    "任务记录项应计算固定高度变量 --task-record-height",
  );
  assert.equal(recordDecls.get("height"), "var(--task-record-height)", "任务记录项应使用固定高度");
  assert.equal(recordDecls.get("min-height"), "var(--task-record-height)", "任务记录项 min-height 应绑定固定高度");
  assert.equal(recordDecls.get("max-height"), "var(--task-record-height)", "任务记录项 max-height 应绑定固定高度");
  assert.equal(recordDecls.get("overflow"), "hidden", "任务记录项应裁切溢出，避免被多行命令撑高");

  const titleDecls = css.getDeclarations(".task-record-title", { media: null });
  assert.equal(titleDecls.get("width"), "100%", "标题行应受父容器宽度约束");
  assert.equal(titleDecls.get("min-width"), "0", "标题行应允许 flex 子项收缩");
  assert.equal(titleDecls.get("line-height"), "1.4");

  const nameDecls = css.getDeclarations(".task-record-name", { media: null });
  assert.equal(nameDecls.get("flex"), "1 1 auto");
  assert.equal(nameDecls.get("min-width"), "0");
  assert.equal(nameDecls.get("overflow"), "hidden");
  assert.equal(nameDecls.get("text-overflow"), "ellipsis");
  assert.equal(nameDecls.get("white-space"), "nowrap", "超长或多行标题应单行省略截断");

  const factsDecls = css.getDeclarations(".task-record .task-facts", { media: null });
  assert.equal(factsDecls.get("min-width"), "0");
  assert.equal(factsDecls.get("margin"), "0");
  assert.equal(factsDecls.get("margin-inline-start"), "22px");
  assert.equal(factsDecls.get("flex-wrap"), "nowrap");
  assert.equal(factsDecls.get("line-height"), "1.5");
  assert.equal(factsDecls.get("white-space"), "nowrap", "元信息行应保持单行不折行，避免窄屏换行撑破固定高度");
  assert.equal(factsDecls.get("overflow"), "hidden");
  assert.equal(factsDecls.get("text-overflow"), "ellipsis");
});

test("文件页图片仅静态完整展示且禁止滚动，点击复用现有弹窗并在 PC 整屏展示，来源标签切换或关闭同步收起弹窗", async () => {
  // 1) mountPicture 行为验证：静态容器无滚轮缩放、不调用 enableImagePreviewZoom，支持 picture（/api/workspace/media/）与 image（安全 SVG），
  //    加载前禁止点击弹窗，加载后写入尺寸变量并可点击触发既有弹窗、右键保留复制，closePreview 仅关弹窗不卸载图片。
  const contextMenus = [],
    opened = [];
  let closedCount = 0;
  let imageZoomCalls = 0;
  const makeNode = tagName => {
    const attrs = new Map(),
      props = new Map(),
      listeners = new Map();
    return {
      tagName: tagName.toUpperCase(),
      children: [],
      hidden: false,
      className: "",
      classList: { toggle() {}, add() {}, remove() {} },
      textContent: "",
      style: {
        setProperty(k, v) {
          props.set(k, v);
        },
        getPropertyValue(k) {
          return props.get(k) || "";
        },
        removeProperty(k) {
          props.delete(k);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "src") delete this.src;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      append(...items) {
        this.children.push(...items);
      },
      listeners,
    };
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeNode("button"), { textContent: label, onClick }),
      },
      "ui/icons.js": { icon: () => makeNode("span") },
      "ui/media-menu.js": {
        bindImageContextMenu: (trigger, image) => contextMenus.push({ trigger, image }),
      },
      "ui/image-zoom.js": {
        enableImagePreviewZoom: () => {
          imageZoomCalls += 1;
          return () => {};
        },
      },
    },
    globals: {
      document: { createElement: makeNode, createTextNode: text => ({ text }) },
      fetch: async () => ({ status: 200 }),
    },
  });
  trackLoader(loader);
  const ctx = await loader.importModule("file-preview.js");

  for (const sample of [
    { kind: "picture", path: "docs/wide.png", resource: `/api/workspace/media/${"c".repeat(64)}`, w: 2400, h: 1200 },
    { kind: "image", path: "assets/logo.svg", resource: "data:image/svg+xml;base64,PHN2Zy8+", w: 150, h: 150 },
  ]) {
    const body = makeNode("div");
    const openBefore = opened.length,
      closeBefore = closedCount;
    const dispose = ctx.mountPicture(
      sample,
      body,
      () => {},
      (trigger, image) => {
        opened.push({ trigger, image });
        return {
          close() {
            closedCount += 1;
          },
        };
      },
    );
    const stage = body.children[0],
      viewport = stage.children[0],
      trigger = viewport.children[0],
      img = trigger.children[0];
    assert.equal(viewport.className, "file-image-viewport");
    assert.equal(viewport.listeners.has("wheel"), false, "文件图片区不得绑定滚轮缩放/滚动");
    assert.equal(trigger.tagName, "BUTTON");
    assert.equal(trigger.className, "file-image-trigger");
    assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
    assert.equal(img.className, "file-image-preview");
    assert.equal(img.originalImageSource, sample.resource);
    trigger.dispatch("click");
    assert.equal(opened.length, openBefore, "加载完成前点击不得打开弹窗");
    img.naturalWidth = sample.w;
    img.naturalHeight = sample.h;
    img.onload();
    assert.equal(viewport.hidden, false);
    assert.equal(img.style.getPropertyValue("--file-image-width"), `${sample.w}px`);
    assert.equal(img.style.getPropertyValue("--file-image-ratio"), String(sample.w / sample.h));
    trigger.dispatch("click");
    assert.equal(opened.length, openBefore + 1);
    assert.equal(opened.at(-1).image.originalImageSource, sample.resource);
    dispose.closePreview();
    assert.equal(closedCount, closeBefore + 1);
    assert.equal(img.src, sample.resource, "切换或隐藏标签关弹窗时不得卸载文件页已加载图片");
    dispose();
    assert.equal(img.src, undefined);
  }
  assert.equal(contextMenus.length, 2, "两类文件图片均保留右键复制菜单");

  // 2) enableImagePreviewZoom：PC 端弹窗可视区内按实际布局盒尺寸完整等比适配（含大图、小图不放大与无显式宽高 SVG）。
  const zoomLoader = createHarnessModuleLoader({
    globals: {
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
    },
  });
  trackLoader(zoomLoader);
  const zoomCtx = await zoomLoader.importModule("ui/image-zoom.js");
  const makeViewport = (w, h) => ({
    clientWidth: w,
    clientHeight: h,
    classList: { toggle() {} },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: w, height: h }),
  });
  for (const [label, imgSpec, expectedScale] of [
    ["超大宽图完整适配", { naturalWidth: 3840, naturalHeight: 2160, offsetWidth: 3840, offsetHeight: 2160 }, 640 / 2160],
    ["小图不主动放大", { naturalWidth: 96, naturalHeight: 96, offsetWidth: 96, offsetHeight: 96 }, 1],
    ["无显式宽高 SVG 按布局盒完整适配", { naturalWidth: 150, naturalHeight: 150, offsetWidth: 640, offsetHeight: 640 }, 640 / 640],
    ["超高 SVG 按视口高度完整适配", { naturalWidth: 100, naturalHeight: 200, offsetWidth: 640, offsetHeight: 1280 }, 640 / 1280],
  ]) {
    const img = { ...imgSpec, style: {} };
    const disposeZoom = zoomCtx.enableImagePreviewZoom(makeViewport(1280, 640), img);
    const scaleMatch = img.style.transform.match(/scale\(([^)]+)\)/);
    assert.ok(scaleMatch, `${label}应写入 scale`);
    assert.ok(Math.abs(Number(scaleMatch[1]) - expectedScale) < 1e-4, `${label}缩放比例应准确`);
    disposeZoom();
  }

  // 3) 跨模块行为接线、媒体滚动归零、切标签同步关弹窗与 /api/workspace/media/<64hex> 白名单行为验证
  assert.equal(imageZoomCalls, 0, "文件页内图片渲染 mountPicture 不得调用 enableImagePreviewZoom");

  // 3a) session-files.js：图片打开后强制归零滚动、setVisible(false) 同步收起弹窗但不卸载图片、切回可见不恢复媒体滚动
  const validWorkspaceMedia = `/api/workspace/media/${"c".repeat(64)}`;
  const filesWorkspace = makeBehaviorNode("div", "workspace");
  let sfOpened = 0,
    sfClosed = 0;
  const sfLoader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeBehaviorNode("button"), { textContent: label, onclick: onClick }),
        setButtonLabel() {},
        setButtonLoading() {},
      },
      "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
      "ui/media-menu.js": { bindImageContextMenu() {} },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
    },
    globals: {
      document: {
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
        createTextNode: text => ({ textContent: String(text ?? "") }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: fn => {
          fn();
          return 1;
        },
        cancelAnimationFrame() {},
        addEventListener() {},
        removeEventListener() {},
      },
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame() {},
      fetch: async () => ({ status: 200 }),
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      location: { href: "http://127.0.0.1/", hash: "" },
    },
  });
  trackLoader(sfLoader);
  const { mountSessionFiles } = await sfLoader.importModule("session-files.js");
  const sfApi = mountSessionFiles({
    workspace: filesWorkspace,
    trigger: makeBehaviorNode("button"),
    getContext: () => ({ deviceId: "dev-1", cacheScope: "s-1", threadId: "t-1", workspaceFilePreview: true, connected: true }),
    beforeOpen() {},
    onUnauthorized() {},
    openImagePreview: () => {
      sfOpened += 1;
      return {
        close() {
          sfClosed += 1;
        },
      };
    },
    openVideoPreview: () => ({ close() {} }),
    copyText: async () => {},
    embedded: { id: "tab-img" },
    request: async (_path, _opts, consume) =>
      consume({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          kind: "picture",
          mime: "image/png",
          width: 1200,
          height: 800,
          localOriginal: true,
          path: "docs/wide.png",
          root: "/repo",
          revision: "a".repeat(64),
          truncated: false,
          resource: validWorkspaceMedia,
          size: 1024,
          fileVersion: "b".repeat(64),
        }),
      }),
  });
  const sfBody = filesWorkspace.querySelector(".session-files-content");
  assert.ok(sfBody, "嵌入式 session-files 应渲染 .session-files-content 容器");
  sfBody.scrollTop = 128;
  sfBody.scrollLeft = 44;
  await sfApi.openFile("docs/wide.png", null, { recordHistory: false });
  assert.equal(sfBody.scrollTop, 0, "打开媒体/图片文件后须强制将内容区 scrollTop 归零");
  assert.equal(sfBody.scrollLeft, 0, "打开媒体/图片文件后须强制将内容区 scrollLeft 归零");
  const sfImgTrigger = sfBody.querySelector(".file-image-trigger");
  const sfImg = sfBody.querySelector(".file-image-preview");
  assert.ok(sfImgTrigger && sfImg, "session-files 应经 mountPicture 渲染图片触发按钮与图片");
  sfImg.naturalWidth = 1200;
  sfImg.naturalHeight = 800;
  sfImg.onload();
  sfImgTrigger.dispatch("click");
  assert.equal(sfOpened, 1, "加载完成后点击文件页图片应打开预览弹窗");
  sfApi.setVisible(false);
  assert.equal(sfClosed, 1, "来源文件标签隐藏 setVisible(false) 须同步关闭图片弹窗");
  assert.equal(sfImg.src, validWorkspaceMedia, "隐藏文件标签仅关闭弹窗，不得卸载已加载图片");
  sfBody.scrollTop = 0;
  sfApi.setVisible(true);
  assert.equal(sfBody.scrollTop, 0, "媒体文件切回可见时不得恢复历史滚动偏移");
  sfApi.dispose();

  // 3b) changes-views.js + changes-pages.js：变更页点击图片打开弹窗，setVisible(false) 时同步关闭弹窗
  const cpWorkspace = makeBehaviorNode("div", "workspace");
  let cpOpened = 0,
    cpClosed = 0;
  const cpLoader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeBehaviorNode("button"), { textContent: label, onclick: onClick }),
        setButtonLabel() {},
        setButtonLoading() {},
      },
      "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
    },
    globals: {
      document: {
        hidden: false,
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
        createTextNode: text => ({ textContent: String(text ?? "") }),
        createDocumentFragment: () => makeBehaviorNode("fragment"),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: fn => {
          fn();
          return 1;
        },
        cancelAnimationFrame() {},
        addEventListener() {},
        removeEventListener() {},
      },
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame() {},
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      location: { href: "http://127.0.0.1/", hash: "" },
    },
  });
  trackLoader(cpLoader);
  const { mountSessionToolPages } = await cpLoader.importModule("session-tools/changes-pages.js");
  const imgFileEntry = { path: "assets/shot.png", section: "unstaged", status: "modified" };
  const cpApi = mountSessionToolPages({
    workspace: cpWorkspace,
    trigger: makeBehaviorNode("button"),
    getContext: () => ({ deviceId: "dev-1", cacheScope: "s-1", threadId: "t-1", connected: true, workspaceChangesLive: false }),
    beforeOpen() {},
    onUnauthorized() {},
    openImagePreview: () => {
      cpOpened += 1;
      return {
        close() {
          cpClosed += 1;
        },
      };
    },
    openVideoPreview: () => ({ close() {} }),
    copyText: async () => {},
    embedded: { id: "tab-chg" },
    request: async (path, _opts, consume) =>
      consume({
        ok: true,
        status: 200,
        json: async () =>
          path === "/api/workspace/change"
            ? {
                ok: true,
                kind: "image",
                path: "assets/shot.png",
                section: "unstaged",
                root: "/repo",
                revision: "a".repeat(64),
                truncated: false,
                before: { exists: false, size: 0 },
                after: {
                  exists: true,
                  dataUrl:
                    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  mime: "image/png",
                  size: 128,
                },
              }
            : {
                ok: true,
                root: "/repo",
                revision: "a".repeat(64),
                truncated: false,
                files: [imgFileEntry],
                counts: { staged: 0, unstaged: 1, untracked: 0 },
              },
      }),
  });
  cpApi.setVisible(true);
  try {
    const openedChange = await cpApi.openChange(imgFileEntry, {
      ok: true,
      root: "/repo",
      revision: "a".repeat(64),
      truncated: false,
      files: [imgFileEntry],
    });
    const noticeText = cpWorkspace.querySelector(".session-tools-cache-note")?.textContent || "";
    const diffImgLink = cpWorkspace.querySelector(".session-tools-image-link");
    assert.ok(diffImgLink, `changes-views 应为图片变更渲染可点击预览链接 (opened=${openedChange}, notice=${noticeText})`);
    diffImgLink.dispatch("click");
    assert.equal(cpOpened, 1, "点击变更页图片应调用 openImagePreview 并保存句柄");
    cpApi.setVisible(false);
    assert.equal(cpClosed, 1, "变更页标签隐藏 setVisible(false) 须同步关闭图片弹窗");
  } finally {
    cpApi.dispose();
  }

  // 3c) media-state.js 与 workspace-preview.js：严格放行 /api/workspace/media/<64hex>，拒绝非法路径
  const mediaBody = makeBehaviorNode("body");
  const msLoader = createHarnessModuleLoader({
    mocks: {
      "ui/media-menu.js": { bindImageContextMenu() {} },
      "ui/image-zoom.js": { enableImagePreviewZoom: () => () => {} },
    },
    globals: {
      document: {
        body: mediaBody,
        head: makeBehaviorNode("head"),
        documentElement: makeBehaviorNode("html"),
        activeElement: null,
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        matchMedia: () => ({ matches: false }),
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
      },
      CustomEvent: class {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      location: { href: "http://127.0.0.1/", hash: "" },
      getComputedStyle: () => ({
        paddingLeft: "0",
        paddingRight: "0",
        paddingTop: "0",
        paddingBottom: "0",
        gap: "0",
        getPropertyValue: () => "",
      }),
    },
  });
  trackLoader(msLoader);
  const { openImagePreview: realOpenImagePreview } = await msLoader.importModule("features/messages/media-state.js");
  assert.equal(
    realOpenImagePreview(null, { originalImageSource: `/api/workspace/media/${"a".repeat(63)}`, alt: "bad" }),
    undefined,
    "非 64 位 hex 的 workspace 媒体路径应被拒绝",
  );
  assert.equal(
    realOpenImagePreview(null, { originalImageSource: `/api/workspace/media/${"z".repeat(64)}`, alt: "bad" }),
    undefined,
    "含非 hex 字符的 workspace 媒体路径应被拒绝",
  );
  const validDialogHandle = realOpenImagePreview(null, { originalImageSource: validWorkspaceMedia, alt: "ok.png" });
  assert.ok(
    validDialogHandle && mediaBody.querySelector("#image-preview-dialog"),
    "media-state.js 应放行合法 64 位 hex 的 /api/workspace/media/ 图片",
  );
  validDialogHandle.close?.();

  let wpMountedOpts = null;
  const wpVideoCalls = [];
  const wpBody = makeBehaviorNode("body");
  const wpHost = makeBehaviorNode("div");
  wpHost.id = "file-preview";
  const wpLoader = createHarnessModuleLoader({
    mocks: {
      "channels.js": {
        activateRemoteChannels() {},
        clearRemoteChannels() {},
        requestRemote: async (_path, _opts, consume) =>
          consume({
            ok: true,
            status: 200,
            json: async () => ({
              transport: "desktop",
              device: { id: "dev-1", createdAtMs: 1 },
              capabilities: { workspaceFilePreview: true },
            }),
          }),
      },
      "attachments.js": {
        safeInlineImageSource: () => "",
        closeActiveMediaPreviews() {},
        fitMediaPreview: () => ({ resize() {}, update() {}, dispose() {} }),
        bindMediaPreviewDismiss: () => () => {},
        mediaPreviewContainsPoint: () => false,
        openVideoPreview: (...args) => {
          wpVideoCalls.push(args);
          return { close() {} };
        },
      },
      "platform.js": { desktopWindowBridge: () => ({ openPreview() {} }) },
      "ui/button.js": { createButton: () => makeBehaviorNode("button") },
      "ui/icons.js": { icon: () => makeBehaviorNode("span") },
      "ui/image-zoom.js": { enableImagePreviewZoom: () => () => {} },
      "ui/media-menu.js": { bindImageContextMenu() {} },
      "ui/text-context-menu.js": { installTextContextMenu() {} },
      "session-tools.js": {
        mountWorkspacePreview: opts => {
          wpMountedOpts = opts;
          return { dispose() {} };
        },
      },
    },
    globals: {
      document: {
        hidden: false,
        title: "",
        body: wpBody,
        documentElement: makeBehaviorNode("html"),
        createElement: tag => makeBehaviorNode(tag),
        querySelector: sel => (sel === "#file-preview" ? wpHost : null),
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: { addEventListener() {}, removeEventListener() {} },
      location: { pathname: "/file-preview.html", hash: "#kind=file&path=docs%2Fwide.png&threadId=t-1" },
      localStorage: { getItem: () => null, setItem() {} },
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
    },
  });
  trackLoader(wpLoader);
  await wpLoader.importModule("workspace-preview.js");
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(wpMountedOpts, "独立预览页应动态装配 mountWorkspacePreview");
  assert.equal(
    wpMountedOpts.openImagePreview(null, { originalImageSource: `/api/workspace/media/${"b".repeat(63)}`, alt: "bad" }),
    undefined,
  );
  const wpImgHandle = wpMountedOpts.openImagePreview(null, { originalImageSource: validWorkspaceMedia, alt: "ok.png" });
  assert.ok(
    wpImgHandle && wpBody.querySelector("#image-preview-dialog"),
    "workspace-preview.js 应放行合法 64 位 hex 的 /api/workspace/media/ 图片",
  );
  wpImgHandle.close?.();
  wpMountedOpts.openVideoPreview("trig", validWorkspaceMedia, `${validWorkspaceMedia}/poster`, "v.mp4", { position: 9 });
  assert.equal(wpVideoCalls.length, 1, "workspace-preview.js 应将 openVideoPreview 透传至 attachments.js");
  assert.deepEqual(wpVideoCalls[0][5], { position: 9 }, "workspace-preview.js 应透传第 5 参数 fileAccess");

  const css = loadHarnessCss();
  const mediaContentDecls = css.getDeclarations(".session-files-content.session-files-media-content", { media: null });
  assert.equal(mediaContentDecls.get("display"), "flex");
  assert.equal(mediaContentDecls.get("overflow"), "hidden");

  const viewportDecls = css.getDeclarations(".file-image-viewport", { media: null });
  assert.equal(viewportDecls.get("overflow"), "hidden");
  assert.equal(viewportDecls.get("container-type"), "size");

  const previewEntries = css.getDeclarationEntries(".file-image-preview", { media: null });
  assert.ok(
    previewEntries.some(d => d.value.includes("100cqw")),
    ".file-image-preview 须绑定 100cqw 容器宽度单位",
  );
  assert.ok(
    previewEntries.some(d => d.value.includes("100cqh")),
    ".file-image-preview 须绑定 100cqh 容器高度单位",
  );

  const dialogDecls = css.getDeclarations(".image-preview-dialog", { media: null });
  assert.equal(dialogDecls.get("width"), "90vw");
  assert.equal(dialogDecls.get("max-width"), "90vw");
  assert.equal(dialogDecls.get("max-height"), "var(--popup-max-height)");

  for (const sel of ["#image-preview-dialog", "#video-preview-dialog"]) {
    assert.equal(css.getDeclarationValue(sel, "position", { media: null }), "fixed", `${sel} 须 position:fixed`);
    assert.equal(css.getDeclarationValue(sel, "inset", { media: null }), "0", `${sel} 须 inset:0`);
  }
});

test("文件页视频保留页内直接播放，禁用原生全屏并在点击全屏时复用视频弹窗组件同步进度", async () => {
  const docListeners = new Map();
  let exitFullscreenCalls = 0,
    fullscreenElement = null;
  const makeNode = tagName => {
    const attrs = new Map(),
      listeners = new Map();
    const node = {
      tagName: tagName.toUpperCase(),
      children: [],
      hidden: false,
      isConnected: true,
      parentElement: null,
      className: "",
      classList: { toggle() {}, add() {}, remove() {} },
      textContent: "",
      style: {},
      clientWidth: 480,
      clientHeight: 624,
      paused: true,
      ended: false,
      readyState: 0,
      currentTime: 0,
      duration: NaN,
      videoWidth: 0,
      videoHeight: 0,
      naturalWidth: 0,
      naturalHeight: 0,
      pauseCalls: 0,
      loadCalls: 0,
      pause() {
        this.paused = true;
        this.pauseCalls += 1;
      },
      load() {
        this.loadCalls += 1;
      },
      play: async () => {
        node.paused = false;
        node.dispatch("play");
      },
      closest: () => null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : k === "src" && this.src ? this.src : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "src") delete this.src;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === "object") item.parentElement = this;
          this.children.push(item);
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      listeners,
    };
    return node;
  };
  const document = {
    hidden: false,
    get fullscreenElement() {
      return fullscreenElement;
    },
    exitFullscreen: async () => {
      exitFullscreenCalls += 1;
      fullscreenElement = null;
    },
    createElement: makeNode,
    createTextNode: text => ({ text }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeNode("button"), { textContent: label, onClick }),
      },
      "ui/icons.js": {
        icon: name => Object.assign(makeNode("span"), { className: "ui-icon", iconName: name }),
      },
      "ui/media-menu.js": { bindImageContextMenu() {} },
    },
    globals: {
      document,
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      fetch: async () => ({ status: 200 }),
    },
  });
  trackLoader(loader);
  const ctx = await loader.importModule("file-preview.js");

  // 1) 竖屏视频（带真实尺寸/时长/封面）：打开即按 9:16 竖屏显示，展示封面和居中播放按钮，不默认横屏，点击全屏复用弹窗并传递封面与尺寸
  const body = makeNode("div");
  const view = {};
  const opened = [];
  let previewClosed = 0;
  const resource = `/api/workspace/media/${"d".repeat(64)}`;
  const posterResource = `${resource}/poster`;
  const disposeVideo = ctx.mountFileMedia(
    {
      kind: "media",
      mime: "video/mp4",
      path: "demos/vertical.mp4",
      resource,
      poster: posterResource,
      width: 1080,
      height: 1920,
      duration: 28,
      fileVersion: "v1",
    },
    body,
    view,
    () => {},
    (trigger, src, poster, name, fileAccess) => {
      opened.push({ trigger, src, poster, name, fileAccess });
      return {
        close() {
          previewClosed += 1;
        },
      };
    },
  );
  const stage = body.children[0],
    viewport = stage.children[0],
    box = viewport.children[0];
  const video = box.children[0],
    posterImg = box.children[1],
    overlayPlay = box.children[2],
    controlsBar = box.children[3];
  const playBtn = controlsBar.children[0],
    progress = controlsBar.children[1],
    timeLabel = controlsBar.children[2],
    muteBtn = controlsBar.children[3],
    expand = controlsBar.children[4];
  assert.equal(box.className, "file-video-box");
  assert.equal(parseFloat(box.style.width), 337.5, "1080×1920 竖屏视频在 480×624 视口（扣 24px 留白）应立即按 9:16 竖屏显示");
  assert.equal(parseFloat(box.style.height), 600);
  assert.equal(video.tagName, "VIDEO");
  assert.equal(video.controls, false, "文件内视频改用统一自绘轻量控制栏，避免 Chromium 残留禁用态原生全屏图标");
  assert.equal(video.preload, "none", "已拿到真实尺寸与封面时，未点击播放前不预读整段视频正文");
  assert.equal(video.getAttribute("controlsList"), "nodownload noremoteplayback nofullscreen", "须禁用原生全屏避免覆盖 Harness");
  assert.equal(posterImg.tagName, "IMG");
  assert.equal(posterImg.className, "file-video-poster");
  assert.equal(posterImg.src, posterResource);
  posterImg.naturalWidth = 405;
  posterImg.naturalHeight = 720;
  posterImg.onload();
  assert.equal(posterImg.hidden, false, "未开播前应展示视频封面");
  assert.equal(overlayPlay.className, "file-video-overlay-play");
  assert.equal(overlayPlay.hidden, false, "封面状态下居中播放按钮必须显示");
  assert.equal(controlsBar.className, "file-video-controls");
  assert.equal(playBtn.className, "file-video-btn file-video-play");
  assert.equal(progress.className, "file-video-progress");
  assert.equal(timeLabel.className, "file-video-time");
  assert.equal(timeLabel.textContent, "0:00 / 0:28", "未开播时底栏应立即展示服务端探测到的真实时长");
  assert.equal(muteBtn.className, "file-video-btn file-video-mute");
  assert.equal(expand.tagName, "BUTTON");
  assert.equal(expand.className, "file-video-btn file-video-expand");
  assert.equal(expand.getAttribute("aria-haspopup"), "dialog");
  assert.equal(expand.children[0].iconName, "fullscreen");

  // 点击居中播放按钮可直接开始页内播放，播放中隐藏封面与居中按钮；暂停后重新展示居中播放按钮
  overlayPlay.dispatch("click");
  assert.equal(video.paused, false, "点击居中播放按钮应直接开始播放");
  assert.equal(posterImg.hidden, true, "播放中应隐藏静态封面");
  assert.equal(overlayPlay.hidden, true, "播放中应隐藏居中播放按钮");
  muteBtn.dispatch("click");
  assert.equal(video.muted, true, "点击页内静音按钮应切换静音态");

  // 模拟正在页内播放到 12.5s（1080×1920），点击右下角全屏按钮转交视频弹窗
  video.readyState = 2;
  video.duration = 28;
  video.paused = false;
  video.currentTime = 12.5;
  video.videoWidth = 1080;
  video.videoHeight = 1920;
  expand.dispatch("click");
  assert.equal(video.paused, true, "打开视频弹窗前应暂停页内播放器，防止双声道播放");
  assert.equal(overlayPlay.hidden, false, "暂停后居中播放按钮应恢复可见");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].src, resource);
  assert.equal(opened[0].poster, posterResource, "打开弹窗时应透传同源封面地址");
  assert.equal(opened[0].name, "demos/vertical.mp4");
  assert.equal(opened[0].fileAccess.position, 12.5);
  assert.deepEqual({ ...opened[0].fileAccess.dimensions }, { width: 1080, height: 1920 });
  assert.equal(opened[0].fileAccess.autoplay, true, "页内正在播放时弹窗应自动续播");

  // 弹窗播放至 21s 后关闭：弹窗期间页内视频源先释放防双流 429，关闭重挂并在 loadedmetadata 后同步进度
  assert.equal(video.getAttribute("src"), null, "打开视频弹窗期间应释放页内视频源避免双流竞争");
  opened[0].fileAccess.onStop(21);
  opened[0].fileAccess.onClose();
  assert.equal(view.mediaTime, 21);
  assert.equal(video.src, resource, "关闭视频弹窗后应重挂页内视频源");
  video.dispatch("loadedmetadata");
  assert.equal(video.currentTime, 21);

  // 页内处于暂停态（21s）再次点全屏：弹窗不应强行出声（autoplay: false）
  expand.dispatch("click");
  assert.equal(opened.length, 2);
  assert.equal(opened[1].fileAccess.position, 21);
  assert.equal(opened[1].fileAccess.autoplay, false, "页内暂停在非零进度时，弹窗放大不应意外出声");

  // 兜底拦截原生全屏事件：立即退出系统全屏并改由弹窗打开
  fullscreenElement = video;
  for (const fn of docListeners.get("fullscreenchange") || []) fn();
  assert.equal(exitFullscreenCalls, 1);
  assert.equal(opened.length, 3);

  // 切换标签仅关闭弹窗；彻底释放清理监听
  disposeVideo.closePreview();
  assert.ok(previewClosed >= 1);
  disposeVideo();
  assert.equal(docListeners.get("fullscreenchange")?.size || 0, 0, "释放后应移除 fullscreenchange 监听");

  // 2) 无封面/无预探测尺寸降级：自动切到 preload=metadata，收到真实尺寸后按竖屏重排并解码首帧，同时保持居中播放按钮与 0:00 计时
  const fallbackBody = makeNode("div");
  const fallbackView = {};
  const disposeFallback = ctx.mountFileMedia(
    { kind: "media", mime: "video/webm", path: "demos/fallback-portrait.webm", resource, fileVersion: "v2" },
    fallbackBody,
    fallbackView,
    () => {},
    () => {},
  );
  const fbBox = fallbackBody.children[0].children[0].children[0];
  const fbVideo = fbBox.children[0],
    fbOverlay = fbBox.children[2],
    fbTime = fbBox.children[3].children[2];
  assert.equal(fbVideo.preload, "metadata", "无封面/无尺寸信息时应自动降级读取视频元数据以确定真实比例与首帧");
  fbVideo.videoWidth = 720;
  fbVideo.videoHeight = 1280;
  fbVideo.duration = 15;
  fbVideo.readyState = 1;
  fbVideo.dispatch("loadedmetadata");
  assert.equal(parseFloat(fbBox.style.width), 337.5, "元数据返回 720×1280 后应立即按竖屏重算尺寸");
  assert.equal(parseFloat(fbBox.style.height), 600);
  assert.equal(fbVideo.currentTime, 0.05, "无独立封面时应请求解码首帧作为静态封面");
  fbVideo.readyState = 2;
  fbVideo.dispatch("seeked");
  assert.equal(fbOverlay.hidden, false, "解码首帧静态封面后居中播放按钮仍须保持可见");
  assert.equal(fbTime.textContent, "0:00 / 0:15", "首帧预览跳转不应污染展示计时");
  assert.equal(fallbackView.mediaTime, undefined, "首帧预览跳转不应记作用户已观看进度");
  disposeFallback();

  // 3) 音频文件保持原状：保留原生 controls，不加 nofullscreen 也不挂载视频全屏按钮
  const audioBody = makeNode("div");
  const disposeAudio = ctx.mountFileMedia(
    { kind: "media", mime: "audio/mpeg", path: "demos/voice.mp3", resource, fileVersion: "v1" },
    audioBody,
    {},
    () => {},
    () => {},
  );
  const audio = audioBody.children[0].children[0].children[0];
  assert.equal(audio.tagName, "AUDIO");
  assert.equal(audio.controls, true);
  assert.equal(audio.getAttribute("controlsList"), "nodownload noremoteplayback");
  disposeAudio();

  // 4) 跨模块行为透传、图标渲染与样式契约核对
  for (const iconName of ["fullscreen", "volume", "volumeOff"]) {
    assert.match(await renderRealIconMarkup(iconName), /<path /, `icons.js 应提供 ${iconName} 线性图标`);
  }

  // 4a) attachments.js::openVideoPreview：fileAccess.dimensions 布局尺寸、autoplay:false 不自动播放、未 loadedmetadata 即关闭时按 pendingSeek 回传进度
  const attBody = makeBehaviorNode("body");
  let attPlayCalls = 0;
  let attStoppedAt = null;
  let attClosedCount = 0;
  let attVideoNode = null;
  const attDoc = {
    hidden: false,
    body: attBody,
    documentElement: makeBehaviorNode("html"),
    activeElement: null,
    createElement: tag => {
      const n = makeBehaviorNode(tag);
      if (tag === "video") {
        n.paused = true;
        n.readyState = 0;
        n.currentTime = 0;
        n.duration = 28;
        n.pause = () => {
          n.paused = true;
        };
        n.load = () => {};
        n.play = async () => {
          attPlayCalls += 1;
          n.paused = false;
        };
        attVideoNode = n;
      }
      return n;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const attLoader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeBehaviorNode("button"), { textContent: label, onclick: onClick }),
      },
      "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
    },
    globals: {
      document: attDoc,
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        visualViewport: { width: 1280, height: 800 },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({
          paddingLeft: "0",
          paddingRight: "0",
          paddingTop: "0",
          paddingBottom: "0",
          gap: "0",
          getPropertyValue: () => "",
        }),
        addEventListener() {},
        removeEventListener() {},
      },
      getComputedStyle: () => ({
        paddingLeft: "0",
        paddingRight: "0",
        paddingTop: "0",
        paddingBottom: "0",
        gap: "0",
        getPropertyValue: () => "",
      }),
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      Image: class {
        constructor() {
          this._src = "";
        }
        set src(v) {
          this._src = v;
        }
        get src() {
          return this._src;
        }
        removeAttribute() {}
      },
      fetch: async () => ({ status: 200 }),
    },
  });
  trackLoader(attLoader);
  const { openVideoPreview: realOpenVideoPreview } = await attLoader.importModule("attachments.js");
  const attDialogHandle = realOpenVideoPreview(makeBehaviorNode("button"), resource, posterResource, "demos/vertical.mp4", () => {}, {
    position: 21,
    dimensions: { width: 1080, height: 1920 },
    autoplay: false,
    onStop: pos => {
      attStoppedAt = pos;
    },
    onClose: () => {
      attClosedCount += 1;
    },
  });
  const attStage = attBody.querySelector(".video-preview-stage");
  assert.ok(attVideoNode && attStage, "openVideoPreview 应创建视频元素与画面容器");
  assert.equal(attPlayCalls, 0, "fileAccess.autoplay === false 时弹窗不得自动播放出声");
  assert.ok(
    Number.parseFloat(attStage.style.width) > 0 && Number.parseFloat(attStage.style.height) > Number.parseFloat(attStage.style.width),
    "fileAccess.dimensions 传入 1080×1920 竖屏宽高时应按竖屏比例计算画面容器尺寸而非回落 16:9 横屏",
  );
  // 未触发 loadedmetadata（video.currentTime 仍为 0）即关闭：须回传 pendingSeek(21) 而非 0
  attDialogHandle.close();
  assert.equal(attStoppedAt, 21, "未完成 seek 前关闭弹窗须按 pendingSeek ?? video.currentTime 回传 21s");
  assert.equal(attClosedCount, 1);

  // 4b) session-files.js 透传 openVideoPreview 给 mountFileMedia
  const videoFileOpenSpy = () => ({ close() {} });
  let capturedFileMediaVideoOpener = null;
  const sfVideoLoader = createHarnessModuleLoader({
    mocks: {
      "file-preview.js": {
        validFileWindow: () => false,
        renderTextWindow: () => () => {},
        virtualSource: () => "",
        validResource: () => true,
        validFormat: () => false,
        formatNav() {},
        mountFileMedia: (_val, _body, _view, _inv, opener) => {
          capturedFileMediaVideoOpener = opener;
          return () => {};
        },
        mountPicture: () => () => {},
        renderArchive() {},
        renderUnavailableFile() {},
        isSpreadsheetPreview: () => false,
      },
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeBehaviorNode("button"), { textContent: label, onclick: onClick }),
        setButtonLabel() {},
        setButtonLoading() {},
      },
      "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
    },
    globals: {
      document: {
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
        createTextNode: text => ({ textContent: String(text ?? "") }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: fn => {
          fn();
          return 1;
        },
        cancelAnimationFrame() {},
        addEventListener() {},
        removeEventListener() {},
      },
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame() {},
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      location: { href: "http://127.0.0.1/", hash: "" },
    },
  });
  trackLoader(sfVideoLoader);
  const { mountSessionFiles: mountVideoSessionFiles } = await sfVideoLoader.importModule("session-files.js");
  const sfVideoApi = mountVideoSessionFiles({
    workspace: makeBehaviorNode("div", "workspace"),
    trigger: makeBehaviorNode("button"),
    getContext: () => ({ deviceId: "dev-1", cacheScope: "s-1", threadId: "t-1", workspaceFilePreview: true, connected: true }),
    beforeOpen() {},
    onUnauthorized() {},
    openImagePreview: () => null,
    openVideoPreview: videoFileOpenSpy,
    copyText: async () => {},
    embedded: { id: "tab-vid" },
    request: async (_path, _opts, consume) =>
      consume({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          kind: "media",
          mime: "video/mp4",
          path: "demos/v.mp4",
          root: "/repo",
          revision: "a".repeat(64),
          truncated: false,
          resource,
          poster: posterResource,
          fileVersion: "b".repeat(64),
        }),
      }),
  });
  await sfVideoApi.openFile("demos/v.mp4", null, { recordHistory: false });
  assert.equal(capturedFileMediaVideoOpener, videoFileOpenSpy, "session-files.js 须将 openVideoPreview 原样透传给 mountFileMedia");
  sfVideoApi.dispose();

  // 4c) changes-pages.js 非嵌入态将 openImagePreview / openVideoPreview / copyText 透传给 mountSessionFiles
  const imgSpy = () => null,
    vidSpy = () => null,
    copySpy = async () => {};
  let capturedProjectFilesOpts = null;
  const cpPassLoader = createHarnessModuleLoader({
    mocks: {
      "session-files.js": {
        createWorkspaceBranch: () => makeBehaviorNode("span"),
        setWorkspaceBranch() {},
        displayWorkspacePath: p => p,
        displayWorkspaceName: p => p,
        createWorkspaceLocation: () => ({ node: makeBehaviorNode("div"), set() {} }),
        mountPreviewControlsScroll: () => ({ dispose() {}, sync() {} }),
        mountSessionFiles: opts => {
          capturedProjectFilesOpts = opts;
          return { updateContext() {}, close() {}, dispose() {}, open() {}, openFile() {} };
        },
      },
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeBehaviorNode("button"), { textContent: label, onclick: onClick }),
        setButtonLabel() {},
        setButtonLoading() {},
      },
      "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
    },
    globals: {
      document: {
        hidden: false,
        createElement: tag => makeBehaviorNode(tag),
        createElementNS: (_ns, tag) => makeBehaviorNode(tag),
        createTextNode: text => ({ textContent: String(text ?? "") }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      history: { state: {}, pushState() {}, replaceState() {}, back() {} },
      location: { href: "http://127.0.0.1/", hash: "" },
    },
  });
  trackLoader(cpPassLoader);
  const { mountSessionToolPages: mountPassPages } = await cpPassLoader.importModule("session-tools/changes-pages.js");
  const passPagesApi = mountPassPages({
    workspace: makeBehaviorNode("div", "workspace"),
    trigger: makeBehaviorNode("button"),
    getContext: () => ({ deviceId: "dev-1", cacheScope: "s-1", threadId: "t-1", connected: true }),
    beforeOpen() {},
    onUnauthorized() {},
    openImagePreview: imgSpy,
    openVideoPreview: vidSpy,
    copyText: copySpy,
  });
  assert.equal(capturedProjectFilesOpts?.openImagePreview, imgSpy);
  assert.equal(capturedProjectFilesOpts?.openVideoPreview, vidSpy);
  assert.equal(capturedProjectFilesOpts?.copyText, copySpy);
  passPagesApi.dispose();

  // 4d) features/shell.js 主壳将 openVideoPreview 透传 prepareRemoteTunnelAccess 与 fileAccess 给 attachments.js
  const shellProbe = await mountShellWiringProbe();
  const sampleAccess = { position: 15, autoplay: true };
  shellProbe.sessionToolsOpts.openVideoPreview("btn", resource, posterResource, "demos/vertical.mp4", sampleAccess);
  assert.equal(shellProbe.videoPreviewCalls.length, 1);
  assert.equal(shellProbe.videoPreviewCalls[0][4], shellProbe.prepareTunnelSentinel, "shell.js 须透传 prepareRemoteTunnelAccess");
  assert.equal(shellProbe.videoPreviewCalls[0][5], sampleAccess, "shell.js 须透传 fileAccess");

  const css = loadHarnessCss();
  assert.equal(css.getDeclarationValue(".file-video-box", "position", { media: null }), "relative");
  const posterDecls = css.getDeclarations(".file-video-poster", { media: null });
  assert.equal(posterDecls.get("position"), "absolute");
  assert.equal(posterDecls.get("inset"), "0");
  assert.equal(css.getDeclarationValue(".file-video-overlay-play[hidden]", "display", { media: null }), "none");
  const controlsDecls = css.getDeclarations(".file-video-controls", { media: null });
  assert.equal(controlsDecls.get("position"), "absolute");
  assert.equal(controlsDecls.get("inset"), "auto 0 0 0");
  const loadingDecls = css.getDeclarations(".file-video-loading", { media: null });
  assert.equal(loadingDecls.get("position"), "absolute");
  assert.equal(loadingDecls.get("pointer-events"), "none");
  const spinnerDecls = css.getDeclarations(".file-video-loading-spinner", { media: null });
  assert.equal(spinnerDecls.get("display"), "inline-flex");
  assert.equal(spinnerDecls.get("align-items"), "center");
  assert.equal(spinnerDecls.get("justify-content"), "center");
  assert.equal(spinnerDecls.get("width"), "15px");
  assert.equal(spinnerDecls.get("height"), "15px");
  assert.equal(spinnerDecls.get("flex"), "0 0 15px");
  assert.equal(spinnerDecls.get("color"), "#fff");
  const errorDecls = css.getDeclarations(".file-video-error", { media: null });
  assert.equal(errorDecls.get("position"), "absolute");
  assert.equal(errorDecls.get("inset"), "0");
  assert.equal(errorDecls.get("padding"), "12px 12px 44px");
  assert.equal(css.getDeclarationValue(".file-video-error-card", "min-width", { media: null }), "0");
  assert.equal(css.getDeclarationValue(".file-video-retry", "max-width", { media: null }), "100%");
  const retryFocusDecls = css.getDeclarations(".file-video-retry:focus-visible", { media: null });
  assert.equal(retryFocusDecls.get("outline"), "1px solid #7b9eff");
  assert.equal(retryFocusDecls.get("outline-offset"), "-1px");
  assert.equal(css.getDeclarationValue(".file-preview-status.file-media-floating-status", "position", { media: null }), "absolute");
  assert.equal(css.getDeclarationValue(".file-video-loading-spinner", "animation", { media: "prefers-reduced-motion: reduce" }), "none");
});

test("文件音视频播放加载与失败提示采用脱离文档流浮层（方案 A），防本地秒开闪烁、暂停清理残留且不挤压画面", async () => {
  let nextTimerId = 1;
  const timers = new Map();
  let now = 0;
  const fakeSetTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, at: now + Math.max(0, Number(delay) || 0) });
    return id;
  };
  const fakeClearTimeout = id => {
    timers.delete(id);
  };
  const advanceTime = ms => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const item of timers.values()) {
        if (item.at <= target && (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id))) {
          earliest = item;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };

  const makeNode = tag => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      hidden: false,
      disabled: false,
      isConnected: true,
      parentElement: null,
      className: "",
      classList: {
        toggle(name, force) {
          const next = force == null ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains: name => classes.has(name),
        add: name => classes.add(name),
        remove: name => classes.delete(name),
      },
      textContent: "",
      style: {},
      clientWidth: 480,
      clientHeight: 624,
      paused: true,
      ended: false,
      readyState: 0,
      currentTime: 0,
      duration: 24,
      videoWidth: 1080,
      videoHeight: 1920,
      pause() {
        const wasPaused = this.paused;
        this.paused = true;
        if (!wasPaused) this.dispatch("pause");
      },
      load() {},
      play: async () => {
        node.paused = false;
        node.dispatch("play");
      },
      closest: () => null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : k === "src" && this.src ? this.src : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "src") delete this.src;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      focus() {
        document.activeElement = this;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(child => child && typeof child.contains === "function" && child.contains(target));
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === "object") item.parentElement = this;
          this.children.push(item);
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
    };
    return node;
  };
  const document = {
    hidden: false,
    activeElement: null,
    createElement: makeNode,
    createTextNode: text => ({ text }),
    addEventListener() {},
    removeEventListener() {},
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/button.js": {
        createButton: ({ label, onClick }) => Object.assign(makeNode("button"), { textContent: label, onClick }),
      },
      "ui/icons.js": {
        icon: name => Object.assign(makeNode("span"), { className: "ui-icon", iconName: name }),
      },
      "ui/media-menu.js": { bindImageContextMenu() {} },
    },
    globals: {
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      document,
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      fetch: async () => ({ status: 200 }),
    },
  });
  trackLoader(loader);
  const ctx = await loader.importModule("file-preview.js");

  // 1) 视频：stage 下不再挂载流式 .file-preview-status，加载胶囊与错误浮层均位于 .file-video-box 内部
  const body = makeNode("div");
  const resource = `/api/workspace/media/${"e".repeat(64)}`;
  const disposeVideo = ctx.mountFileMedia(
    { kind: "media", mime: "video/mp4", path: "demos/video.mp4", resource, width: 1080, height: 1920, duration: 24, fileVersion: "v1" },
    body,
    {},
    () => {},
    null,
  );
  const stage = body.children[0],
    viewport = stage.children[0],
    box = viewport.children[0];
  assert.equal(stage.children.length, 1, "视频预览舞台不再在底部插入会挤压画面的普通文档流状态栏");
  const video = box.children[0],
    posterImg = box.children[1],
    overlayPlay = box.children[2],
    controlsBar = box.children[3],
    loadingOverlay = box.children[4],
    errorOverlay = box.children[5],
    noPosterChip = box.children[6];
  const playBtn = controlsBar.children[0];
  const errorCard = errorOverlay.children[0],
    errorIcon = errorCard.children[0],
    errorText = errorCard.children[1],
    retryBtn = errorCard.children[2];
  assert.equal(noPosterChip.className, "video-no-poster-chip file-video-no-poster-chip");
  assert.equal(box.classList.contains("is-no-poster"), true, "未提供 poster 且未解码出首帧时启用方案 C 细斜纹暗底");
  assert.equal(noPosterChip.hidden, false, "无首帧封面且未播放时应显示无首帧封面胶囊");
  video.readyState = 2;
  video.dispatch("loadeddata");
  assert.equal(box.classList.contains("is-no-poster"), false, "解码出真实视频帧后应自动撤除无首帧暗底");
  assert.equal(noPosterChip.hidden, true, "解码出真实视频帧后应自动隐藏无首帧封面胶囊");
  video.readyState = 0;
  assert.equal(loadingOverlay.className, "file-video-loading");
  assert.equal(loadingOverlay.getAttribute("aria-hidden"), "true");
  assert.equal(errorOverlay.className, "file-video-error");
  assert.equal(errorOverlay.getAttribute("aria-hidden"), "true");
  assert.equal(errorIcon.iconName, "errorCircle");
  assert.equal(retryBtn.disabled, true);
  const initialW = box.style.width,
    initialH = box.style.height;

  // 2) 本地秒开（<180ms 缓冲）：waiting 在 180ms 内恢复 playing 时全程不闪现加载胶囊；timeupdate(readyState>=3) 同样清除 15s 超时
  overlayPlay.dispatch("click");
  video.readyState = 1;
  video.dispatch("waiting");
  advanceTime(100);
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "180ms 防闪烁窗口内不应闪现加载胶囊");
  video.readyState = 3;
  video.dispatch("timeupdate");
  advanceTime(15_500);
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "timeupdate 已达 readyState>=3 后不得再弹出加载胶囊");
  assert.equal(errorOverlay.classList.contains("is-visible"), false, "180ms 内经 timeupdate 恢复后不得遗留 15s 超时误报错");
  assert.equal(box.style.width, initialW);
  assert.equal(box.style.height, initialH);

  // 2b) stalled 仅在 readyState < 3 时触发加载与兜底，readyState >= 3 不误报
  video.readyState = 3;
  video.dispatch("stalled");
  advanceTime(300);
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "已缓存 readyState>=3 时 stalled 不得误弹加载");
  video.readyState = 2;
  video.dispatch("stalled");
  advanceTime(180);
  assert.equal(loadingOverlay.classList.contains("is-visible"), true, "停流 readyState<3 时 stalled 超过 180ms 应显示加载胶囊");
  video.readyState = 3;
  video.dispatch("canplay");
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "canplay(readyState>=3) 应立即隐藏加载胶囊");

  // 3) 真实缓冲（>=180ms）显示胶囊；缓冲期间暂停立即清理，不残留“正在加载…”
  video.readyState = 2;
  video.dispatch("waiting");
  advanceTime(180);
  assert.equal(loadingOverlay.classList.contains("is-visible"), true, "超过 180ms 仍在缓冲时应显示画面内加载胶囊");
  assert.equal(loadingOverlay.getAttribute("aria-hidden"), "false");
  assert.equal(box.style.width, initialW, "显示加载胶囊不得改变视频盒宽度");
  assert.equal(box.style.height, initialH, "显示加载胶囊不得改变视频盒高度");
  video.pause();
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "缓冲期间暂停必须立即隐藏加载胶囊，不得残留");
  assert.equal(loadingOverlay.getAttribute("aria-hidden"), "true");

  // 4) 缓冲 15s 超时进入失败浮层：隐藏居中播放按钮防叠层、启用重试按钮、不挤压视频盒；键盘激活重试前先转移焦点避免 aria-hidden 告警
  overlayPlay.dispatch("click");
  video.readyState = 1;
  video.dispatch("waiting");
  advanceTime(15_000);
  assert.equal(video.paused, true, "超时失败后应暂停卡死拉流");
  assert.equal(loadingOverlay.classList.contains("is-visible"), false);
  assert.equal(errorOverlay.classList.contains("is-visible"), true, "15s 无进度后应显示画面内失败浮层");
  assert.equal(errorOverlay.getAttribute("aria-hidden"), "false");
  assert.equal(errorText.textContent, "播放暂时中断，请检查线路后重试。");
  assert.equal(retryBtn.disabled, false);
  assert.equal(overlayPlay.hidden, true, "失败浮层显示期间必须隐藏居中播放按钮，避免叠层");
  assert.equal(box.style.width, initialW);
  assert.equal(box.style.height, initialH);

  retryBtn.focus();
  assert.equal(document.activeElement, retryBtn);
  retryBtn.dispatch("click");
  assert.equal(document.activeElement, playBtn, "隐藏并禁用错误浮层前须先将焦点归还播放按钮");
  assert.equal(errorOverlay.classList.contains("is-visible"), false, "点击重试应关闭失败浮层");
  assert.equal(retryBtn.disabled, true);
  assert.equal(video.paused, false, "点击重试应立即重新发起播放");
  video.dispatch("ended");
  assert.equal(loadingOverlay.classList.contains("is-visible"), false);
  disposeVideo();

  // 5) 音频：状态提示同样脱离文档流挂在 viewport 内，支持 180ms 防闪烁、暂停清理、15s 超时重试及焦点回收
  const audioBody = makeNode("div");
  const disposeAudio = ctx.mountFileMedia(
    { kind: "media", mime: "audio/mpeg", path: "demos/voice.mp3", resource, fileVersion: "v1" },
    audioBody,
    {},
    () => {},
    null,
  );
  const audioStage = audioBody.children[0],
    audioViewport = audioStage.children[0];
  assert.equal(audioStage.children.length, 1, "音频预览舞台底部不再插入流式状态栏");
  const audio = audioViewport.children[0],
    audioStatus = audioViewport.children[1];
  assert.equal(audioStatus.className, "file-preview-status file-media-floating-status");
  assert.equal(audioStatus.hidden, true);
  audio.paused = false;
  audio.readyState = 1;
  audio.dispatch("waiting");
  advanceTime(100);
  assert.equal(audioStatus.hidden, true, "音频同样在 180ms 内防闪烁");
  advanceTime(100);
  assert.equal(audioStatus.hidden, false, "超过 180ms 后在音频下方浮层槽位显示正在加载");
  audio.pause();
  assert.equal(audioStatus.hidden, true, "音频暂停后立即清理正在加载提示");
  audio.paused = false;
  audio.readyState = 1;
  audio.dispatch("waiting");
  advanceTime(15_000);
  assert.equal(audioStatus.hidden, false, "音频 15s 超时后应在浮层槽位显示失败原因与重试按钮");
  const audioRetryBtn = audioStatus.children[1];
  audioRetryBtn.focus();
  audioRetryBtn.onClick();
  assert.equal(document.activeElement, audio, "音频移除重试按钮前应归还焦点至音频控件");
  assert.equal(audioStatus.hidden, true);
  disposeAudio();
});

test("视频预览弹窗（#video-preview-dialog）复用方案 A 画面内浮层提示，防闪烁、切线文案保留、旧失败不覆写且不误关", async () => {
  let nextTimerId = 1,
    now = 0;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, at: now + Math.max(0, Number(delay) || 0) });
    return id;
  };
  const fakeClearTimeout = id => {
    timers.delete(id);
  };
  const advanceTime = ms => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const item of timers.values()) {
        if (item.at <= target && (!earliest || item.at < earliest.at || (item.at === earliest.at && item.id < earliest.id))) {
          earliest = item;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };

  const makeNode = tag => {
    const attrs = new Map(),
      listeners = new Map(),
      classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      id: "",
      children: [],
      get childElementCount() {
        return this.children.length;
      },
      hidden: false,
      disabled: false,
      open: false,
      isConnected: true,
      className: "",
      classList: {
        toggle(name, force) {
          const next = force == null ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains: name => classes.has(name),
        add: name => classes.add(name),
        remove: name => classes.delete(name),
      },
      textContent: "",
      innerHTML: "",
      style: {},
      paused: true,
      ended: false,
      readyState: 0,
      currentTime: 0,
      duration: 24,
      videoWidth: 1080,
      videoHeight: 1920,
      error: null,
      showModal() {
        if (this.open) throw new Error("InvalidStateError: dialog already open");
        this.open = true;
      },
      close() {
        if (!this.open) return;
        this.open = false;
        this.onclose?.();
      },
      click() {
        this.onclick?.({ preventDefault() {}, stopPropagation() {} });
      },
      focus() {
        document.activeElement = this;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(child => child && typeof child.contains === "function" && child.contains(target));
      },
      remove() {
        this.isConnected = false;
      },
      pause() {
        this.paused = true;
      },
      load() {},
      play: async () => {
        node.paused = false;
      },
      querySelector: () => null,
      closest(sel) {
        if (sel.includes(".file-video-error") && this.className.includes("file-video-error")) return this;
        if (sel.includes("button") && this.tagName === "BUTTON") return this;
        return null;
      },
      getBoundingClientRect: () => ({ left: 100, top: 100, width: 320, height: 320, right: 420, bottom: 420 }),
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : k === "src" && this.src ? this.src : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "src") delete this.src;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      append(...items) {
        this.children.push(...items);
      },
      replaceChildren(...items) {
        this.children = [...items];
      },
    };
    return node;
  };

  let mountedDialog = null;
  const bodyClasses = new Set();
  const docListeners = new Map();
  let candidateList = [];
  const document = {
    visibilityState: "visible",
    activeElement: null,
    documentElement: { dataset: {} },
    body: {
      append(node) {
        mountedDialog = node;
      },
      classList: {
        add: name => bodyClasses.add(name),
        toggle(name, force) {
          if (force) bodyClasses.add(name);
          else bodyClasses.delete(name);
        },
      },
    },
    querySelector: sel => (sel.includes("#video-preview-dialog") && mountedDialog?.open ? mountedDialog : null),
    getElementById: () => null,
    createElement: makeNode,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  window.parent = window;
  const loader = createHarnessModuleLoader({
    mocks: {
      "channels.js": {
        remoteMediaCandidates: url => (candidateList.length ? candidateList : [url]),
        remoteMediaUrl: url => url,
      },
      "local-inputs.js": {
        copyLocalInput() {},
        desktopImagePattern,
        imageAttachmentPayload() {},
        isLocalInput: () => false,
        localInputBridge: () => null,
        stagedImageUrl: () => "",
        stagedVideoPosterUrl: () => "",
        stagedVideoUrl: () => "",
        validStagedSingleSlot: () => false,
        validateLocalInputs: () => ({}),
      },
      "transfer-inputs.js": {
        captureTransferInputs: () => null,
        hasTransferFiles: () => false,
        readTransferInputs: async () => [],
        stageTransferredInputs: async () => [],
      },
      "ui/clipboard.js": { readClipboardContent: async () => null },
      "ui/icons.js": {
        icon: name => Object.assign(makeNode("span"), { className: "ui-icon", iconName: name }),
      },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
      "ui/media-menu.js": { bindImageContextMenu() {} },
    },
    globals: {
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      document,
      window,
      location: { href: "http://127.0.0.1:45223/", origin: "http://127.0.0.1:45223" },
      Image: class {
        removeAttribute() {}
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      getComputedStyle: () => ({
        objectFit: "contain",
        position: "static",
        display: "block",
        getPropertyValue(prop) {
          if (prop === "max-width") return "1152";
          if (prop === "max-height") return "640";
          if (prop === "--preview-margin") return "16";
          if (prop === "padding-top") return "44";
          if (prop === "padding-bottom") return "12";
          if (prop === "padding-left" || prop === "padding-right") return "16";
          return "0";
        },
      }),
    },
  });
  trackLoader(loader);
  const ctx = await loader.importModule("attachments.js");

  // 1) 文件静帧打开（autoplay: false）：不触发加载胶囊或超时失败
  const resource = `/api/workspace/media/${"f".repeat(64)}`;
  const posterResource = `${resource}/poster`;
  const staticHandle = ctx.openVideoPreview(makeNode("button"), resource, posterResource, "paused.mp4", () => {}, {
    position: 8,
    dimensions: { width: 1080, height: 1920 },
    autoplay: false,
    onStop() {},
    onClose() {},
  });
  const staticStage = mountedDialog.children[0].children[1];
  advanceTime(16_000);
  assert.equal(staticStage.children[1].classList.contains("is-visible"), false, "静帧打开不得误弹加载胶囊");
  assert.equal(staticStage.children[2].classList.contains("is-visible"), false, "静帧打开不得误触发超时错误");
  staticHandle.close();

  // 2) 文件自动续播（autoplay: true）：180ms 防闪烁、缓冲/暂停/切后台、旧 onFailure 迟到不覆写、焦点归还与点击错误浮层不关窗
  const failResolvers = [];
  const handle = ctx.openVideoPreview(makeNode("button"), resource, posterResource, "demo.mp4", () => {}, {
    position: 0,
    dimensions: { width: 1080, height: 1920 },
    autoplay: true,
    onStop() {},
    onFailure: () =>
      new Promise(resolve => {
        failResolvers.push(resolve);
      }),
    onClose() {},
  });
  assert.ok(mountedDialog && mountedDialog.open);
  const panel = mountedDialog.children[0];
  assert.equal(panel.children.length, 4, "弹窗面板仅含关闭按钮、画面舞台、控制栏与标题，不再包含流式 .video-preview-status");
  const stage = panel.children[1],
    controls = panel.children[2];
  const video = stage.children[0],
    loadingOverlay = stage.children[1],
    errorOverlay = stage.children[2];
  const loadingText = loadingOverlay.children[1];
  const errorCard = errorOverlay.children[0],
    errorIcon = errorCard.children[0],
    errorText = errorCard.children[1],
    retryBtn = errorCard.children[2];
  const playBtn = controls.children[0];
  assert.equal(stage.className, "video-preview-stage");
  assert.equal(loadingOverlay.className, "file-video-loading");
  assert.equal(errorOverlay.className, "file-video-error");
  assert.equal(errorIcon.iconName, "errorCircle");
  assert.equal(retryBtn.disabled, true);
  const stageW = stage.style.width,
    stageH = stage.style.height;

  // 2a) 180ms 防闪烁：100ms 内触发 onplaying 不显示胶囊，且清除首播恢复计时
  advanceTime(100);
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "180ms 内不应闪现弹窗加载胶囊");
  video.readyState = 3;
  video.onplaying();
  advanceTime(16_000);
  assert.equal(loadingOverlay.classList.contains("is-visible"), false);
  assert.equal(errorOverlay.classList.contains("is-visible"), false, "onplaying 应清除旧恢复计时器，避免正常播放期间误触发超时");

  // 2b) 缓冲超过 180ms 显示“正在缓冲…”，切后台 visibilitychange 立即隐藏并停止
  video.readyState = 2;
  video.onwaiting();
  advanceTime(180);
  assert.equal(loadingOverlay.classList.contains("is-visible"), true, "缓冲超过 180ms 应在画面中央显示毛玻璃胶囊");
  assert.equal(loadingText.textContent, "正在缓冲…");
  assert.equal(stage.style.width, stageW);
  assert.equal(stage.style.height, stageH);
  document.visibilityState = "hidden";
  for (const fn of docListeners.get("visibilitychange") || []) fn();
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "切后台 visibilitychange 必须立即清除加载胶囊");
  document.visibilityState = "visible";

  // 2c) 暂停立即清除加载胶囊
  playBtn.click();
  video.readyState = 2;
  video.onwaiting();
  advanceTime(180);
  assert.equal(loadingOverlay.classList.contains("is-visible"), true);
  playBtn.click();
  assert.equal(loadingOverlay.classList.contains("is-visible"), false, "弹窗暂停后必须立即隐藏加载胶囊");

  // 2d) 播放失败：点击错误浮层空白处不误关弹窗；重试后再失败时，旧 onFailure 迟到解析不得覆写新失败原因；键盘重试归还焦点
  playBtn.click();
  video.error = { code: 3 };
  video.onerror();
  assert.equal(errorOverlay.classList.contains("is-visible"), true);
  assert.equal(retryBtn.disabled, false);
  const tapErrorEv = {
    pointerId: 1,
    isPrimary: true,
    button: 0,
    clientX: 20,
    clientY: 20,
    target: errorOverlay,
    preventDefault() {},
    stopPropagation() {},
  };
  mountedDialog.dispatch("pointerdown", tapErrorEv);
  mountedDialog.dispatch("pointerup", tapErrorEv);
  mountedDialog.dispatch("click", tapErrorEv);
  assert.equal(mountedDialog.open, true, "点击错误浮层不得触发背景空白关闭弹窗");

  retryBtn.focus();
  video.error = null;
  retryBtn.click();
  assert.equal(document.activeElement, playBtn, "隐藏并禁用弹窗重试按钮前应先将焦点归还播放按钮");
  assert.equal(errorOverlay.classList.contains("is-visible"), false);
  video.error = { code: 4 };
  video.onerror();
  assert.equal(errorOverlay.classList.contains("is-visible"), true);
  failResolvers[0]("第1次过期探测原因");
  await Promise.resolve();
  assert.notEqual(errorText.textContent, "第1次过期探测原因", "重试前的旧 onFailure 迟到回调不得覆写新失败文案");
  failResolvers[1]("当前设备不支持这种媒体格式或编码。");
  await Promise.resolve();
  assert.equal(errorText.textContent, "当前设备不支持这种媒体格式或编码。");
  handle.close();

  // 3) 会话多线路视频：recover() 切换线路时，即便紧随 onwaiting 仍保留“正在切换播放线路…”，全部线路耗尽后进入失败浮层
  const chatVideo = `/api/videos/${"a".repeat(64)}`;
  const chatPoster = `${chatVideo}/poster`;
  candidateList = [`http://127.0.0.1:45223${chatVideo}`, `http://127.0.0.1:45224${chatVideo}`];
  const chatHandle = ctx.openVideoPreview(makeNode("button"), chatVideo, chatPoster, "chat.mp4", () => {}, null);
  const chatPanel = mountedDialog.children[0];
  const chatStage = chatPanel.children[1],
    chatPlayBtn = chatPanel.children[2].children[0];
  const chatMedia = chatStage.children[0],
    chatLoading = chatStage.children[1],
    chatError = chatStage.children[2];
  const chatLoadingText = chatLoading.children[1];
  chatPlayBtn.click();
  chatMedia.readyState = 1;
  chatMedia.onwaiting();
  advanceTime(180);
  assert.equal(chatLoading.classList.contains("is-visible"), true);
  assert.equal(chatLoadingText.textContent, "正在加载…", "首次切源起播期间 waiting 不得将“正在加载…”覆写为“正在缓冲…”");
  chatMedia.error = { code: 2 };
  chatMedia.onerror();
  chatMedia.error = null;
  chatMedia.onwaiting();
  assert.equal(chatLoadingText.textContent, "正在切换播放线路…", "切线后紧随的 waiting 仍须保留“正在切换播放线路…”提示");
  chatMedia.error = { code: 2 };
  chatMedia.onerror();
  assert.equal(chatLoading.classList.contains("is-visible"), false);
  assert.equal(chatError.classList.contains("is-visible"), true, "全部候选线路耗尽后应显示画面内失败浮层");
  assert.equal(chatError.children[0].children[1].textContent, "播放线路暂不可用，请重试或在电脑端查看");
  chatHandle.close();

  // 4) 方案 C 无首帧封面占位（poster 204 传 null）：初始展示斜纹暗底与居中播放钮 + 「无首帧封面」胶囊，点击居中播放进入加载态并归还焦点，出帧后恢复透明底板
  const noPosterHandle = ctx.openVideoPreview(makeNode("button"), resource, null, "vertical-no-poster.mp4", () => {}, {
    position: 0,
    dimensions: { width: 1080, height: 1920 },
    autoplay: false,
    onStop() {},
    onClose() {},
  });
  const noPosterStage = mountedDialog.children[0].children[1];
  const noPosterControls = mountedDialog.children[0].children[2];
  const noPosterVideo = noPosterStage.children[0];
  const noPosterLoading = noPosterStage.children[1];
  const noPosterOverlay = noPosterStage.children[3];
  const noPosterPlayBtn = noPosterOverlay.children[0];
  const noPosterChip = noPosterOverlay.children[1];
  const noPosterBottomPlay = noPosterControls.children[0];
  assert.equal(noPosterStage.classList.contains("is-no-poster"), true, "无封面打开弹窗时须启用方案 C 细斜纹暗底画框");
  assert.equal(noPosterOverlay.classList.contains("is-visible"), true, "未播放且无封面时须显示居中播放按钮与无首帧封面胶囊");
  assert.equal(noPosterPlayBtn.disabled, false);
  assert.equal(noPosterChip.children[1].textContent, "无首帧封面");
  noPosterPlayBtn.focus();
  noPosterPlayBtn.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(noPosterOverlay.classList.contains("is-visible"), false, "点击居中播放起播后应隐藏居中播放浮层防与加载胶囊叠层");
  assert.equal(noPosterStage.classList.contains("is-no-poster"), true, "尚未解码出真实帧前仍保留斜纹暗底画框避免透明发空");
  assert.equal(document.activeElement, noPosterBottomPlay, "隐藏并禁用居中播放按钮前须先归还焦点");
  advanceTime(180);
  assert.equal(noPosterLoading.classList.contains("is-visible"), true);
  noPosterVideo.readyState = 2;
  noPosterVideo.dispatch("loadeddata");
  assert.equal(noPosterStage.classList.contains("is-no-poster"), false, "解码出真实视频帧后应撤除斜纹暗底恢复透明底板");
  noPosterHandle.close();

  const css = loadHarnessCss();
  assert.equal(css.getDeclarationValue(".video-preview-stage", "position", { media: null }), "relative");
  assert.equal(css.getDeclarationValue(".video-preview-stage > .file-video-error", "padding", { media: null }), "12px");
  assert.ok(css.findRules(".video-preview-stage.is-no-poster").length > 0, "须定义 .video-preview-stage.is-no-poster 样式");
  assert.ok(css.findRules(".file-video-box.is-no-poster").length > 0, "须定义 .file-video-box.is-no-poster 样式");
  assert.equal(css.findRules(".video-preview-status").length, 0, "不得残留旧 .video-preview-status 规则");
});

test("任务记录与详情首次读取渲染等高纯骨架且不显示重复提示，已有记录静默刷新仅亮标题微旋转环", async () => {
  // 1) 任务记录列表：首读渲染 4 张独立类名纯骨架卡，.task-view-note 为空且隐藏；二次静默刷新保留既有按钮节点并点亮标题微旋转环
  let resolveList1, resolveList2;
  let listCalls = 0;
  const listH = await taskHarness({ detail: false });
  listH.reader = () => {
    listCalls += 1;
    if (listCalls === 1)
      return new Promise(resolve => {
        resolveList1 = resolve;
      });
    return new Promise(resolve => {
      resolveList2 = resolve;
    });
  };
  listH.page.setVisible(true);
  await settleTask();
  const skeletons = listH.all("task-record-skeleton");
  assert.equal(listH.find("task-view-heading").children[0].textContent, "后台任务");
  assert.equal(skeletons.length, 4, "任务记录冷启动应渲染 4 张等高纯骨架卡");
  assert.ok(listH.find("task-record-skeleton-title"));
  assert.ok(listH.find("task-record-skeleton-facts"));
  assert.equal(listH.find("task-view-note").textContent, "", "已有骨架时不得在顶部插入“正在读取…”");
  assert.equal(listH.find("task-view-note").hidden, true);
  assert.equal(listH.find("task-heading-status").classList.contains("is-visible"), false);

  resolveList1({
    ok: true,
    threadId: "thread-a",
    records: [{ id: "rec-1", name: "npm test", status: "completed", startedAtMs: 1000, completedAtMs: 3000, exitCode: 0 }],
  });
  await settleTask();
  assert.equal(listH.all("task-record-skeleton").length, 0);
  const firstBtn = listH.find("task-record");
  assert.ok(firstBtn, "真实记录返回后应替换骨架为任务记录按钮");

  // 切隐藏再切回触发静默刷新：原位保留按钮节点且标题右侧亮微旋转环
  listH.page.setVisible(false);
  listH.page.setVisible(true);
  await settleTask();
  assert.strictEqual(listH.find("task-record"), firstBtn, "已有记录静默刷新不得清空为骨架");
  assert.equal(listH.find("task-heading-status").classList.contains("is-visible"), true, "静默同步期应点亮标题右侧微旋转环");
  assert.equal(listH.find("task-view-note").textContent, "");
  resolveList2({
    ok: true,
    threadId: "thread-a",
    records: [{ id: "rec-1", name: "npm test", status: "completed", startedAtMs: 1000, completedAtMs: 3000, exitCode: 0 }],
  });
  await settleTask();
  assert.equal(listH.find("task-heading-status").classList.contains("is-visible"), false, "静默同步完成后应关闭标题微旋转环");
  listH.page.dispose();

  // 2) 任务详情：首读显示独立类名 .task-detail-skeleton，隐藏真实 summary/viewer 且不写“正在读取…”
  let resolveDetail;
  const detailH = await taskHarness({ detail: true });
  detailH.reader = () =>
    new Promise(resolve => {
      resolveDetail = resolve;
    });
  detailH.page.setVisible(true);
  await settleTask();
  assert.equal(detailH.find("task-detail-skeleton").hidden, false, "任务详情首读应展示纯骨架");
  assert.equal(detailH.find("task-detail-summary").hidden, true);
  assert.equal(detailH.find("task-detail-viewer").hidden, true);
  assert.equal(detailH.find("task-view-note").textContent, "", "任务详情首读不得重复显示“正在读取…”");
  resolveDetail({ ok: true, threadId: "thread-a", taskId: "task-a", task: detailH.row });
  await settleTask();
  assert.equal(detailH.find("task-detail-skeleton").hidden, true);
  assert.equal(detailH.find("task-detail-summary").hidden, false);
  assert.equal(detailH.find("task-detail-name").textContent, detailH.row.name);
  detailH.page.dispose();
});

test("PC 与手机端“子智能体”标签页入口、复用、会话隔离、快照同步及移动端挂起返回", async () => {
  // 1) PC 端：从新标签页选择“子智能体”原位替换；重复 openSubagents 复用；updateSubagents 按会话精准同步
  const h = await harness({ desktop: true });
  h.toggle.emit("click");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "新标签页");
  const launcher = h.renderers.find(r => r.kind === "launcher");
  launcher.choose("subagents");
  assert.equal(h.visibleTabs().length, 1, "从新标签页选择“子智能体”应原位替换新标签");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "子智能体");
  const listRenderer = h.renderers.find(r => r.kind === "subagents");
  assert.ok(listRenderer);
  h.api.openSubagents();
  assert.equal(h.visibleTabs().length, 1, "重复打开子智能体列表复用同一标签");
  h.api.updateSubagents({ ok: true, threadId: "thread-a", subagents: [{ id: "sa-1", name: "Reviewer" }], completedSubagents: [] }, 12345);
  assert.ok(listRenderer.calls.some(([type, data]) => type === "snapshot" && data.threadId === "thread-a"));
  // 切换到其他主会话后不串数据，旧会话标签隐藏保留
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  h.state.threadId = "thread-a";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);
  h.api.dispose();

  // 2) 手机端：openSubagents 打开独立列表整页；拉宽到 PC 不锁死 dock.inert；关联会话态拒绝嵌套；挂起进详情不销毁
  const mh = await harness({ desktop: true });
  mh.api.open("files");
  assert.equal(mh.dock.inert, false);
  // 缩窄到手机端，dock 变 hidden + inert=true；打开手机子智能体列表后再拉宽，dock 不得被锁死为 inert=true
  mh.media.matches = false;
  mh.media.change?.();
  assert.equal(mh.dock.inert, true);
  mh.state.relatedViewKind = "side";
  mh.api.openSubagents();
  assert.equal(
    mh.renderers.some(r => r.kind === "mobile-subagents"),
    false,
    "侧边会话整页中不得嵌套打开子智能体列表",
  );
  mh.state.relatedViewKind = "";
  mh.api.openSubagents();
  const firstMobileRec = mh.renderers.find(r => r.kind === "mobile-subagents");
  assert.ok(firstMobileRec, "手机端应打开独立子智能体列表整页");
  mh.media.matches = true;
  mh.media.change?.();
  assert.equal(firstMobileRec.disposed, true, "拉宽回桌面应销毁非挂起的移动端列表整页");
  assert.equal(mh.dock.inert, false, "拉宽回桌面后右侧多标签面板不得被 unlockWorkspace 锁死 inert");
  // 再缩窄并测试挂起进入详情页场景
  mh.media.matches = false;
  mh.media.change?.();
  mh.api.openSubagents();
  const mobileRec = mh.renderers.filter(r => r.kind === "mobile-subagents").at(-1);
  assert.equal(mobileRec.disposed, false);
  // 进入所属子智能体详情整页（挂起态）时保留列表整页供返回恢复，且临时拉宽到桌面也不误销毁
  mobileRec.setSuspended(true);
  mh.state.threadId = "subagent-1";
  mh.state.relatedViewKind = "subagent";
  mh.state.relatedParentThreadId = "thread-a";
  mh.api.updateContext();
  assert.equal(mobileRec.disposed, false, "挂起进入所属子智能体详情时不得销毁列表整页");
  mh.media.matches = true;
  mh.media.change?.();
  assert.equal(mobileRec.disposed, false, "挂起展示只读详情期间窗口拉宽不得误销毁列表整页");
  mh.media.matches = false;
  mh.media.change?.();
  // 模拟真实 H2 -> H1 popstate 返回链路：捕获期先解除挂起（setSuspended(false)），随后冒泡期 selectThread 切回 thread-a 并调 updateContext
  // （含 Claude/AGY 切回瞬间 subagentsEnabled 暂为 false 的过渡态），不得误销毁列表整页！
  mobileRec.setSuspended(false);
  mh.state.threadId = "thread-a";
  mh.state.relatedViewKind = "";
  mh.state.relatedParentThreadId = "";
  mh.state.subagentsEnabled = false;
  mh.api.updateContext();
  assert.equal(mobileRec.disposed, false, "H2 -> H1 经 popstate 恢复回父会话时不得误销毁子智能体列表整页");
  mh.state.subagentsEnabled = true;
  // 再次进入详情挂起，模拟绕过 popstate 直接回主会话（isSuspended 仍为 true），应自动清理且不抢焦点回 trigger
  mobileRec.setSuspended(true);
  mh.state.threadId = "subagent-1";
  mh.state.relatedViewKind = "subagent";
  mh.state.relatedParentThreadId = "thread-a";
  mh.api.updateContext();
  mh.document.activeElement = null;
  mh.state.threadId = "thread-a";
  mh.state.relatedViewKind = "";
  mh.state.relatedParentThreadId = "";
  mh.api.updateContext();
  assert.equal(mobileRec.disposed, true, "未通过 popstate 恢复而直接回主会话时应清理挂起列表页");
  assert.notEqual(mh.document.activeElement, mh.trigger, "被动销毁不得把焦点抢回会话菜单入口");

  // 移动端全屏页互斥：非挂起态下打开 files/task 须先释放 mobileSubagents，挂起态（从详情正文打开文件）须保留
  mh.api.openSubagents();
  const activeMobileSub = mh.renderers.filter(r => r.kind === "mobile-subagents").at(-1);
  assert.equal(activeMobileSub.disposed, false);
  mh.api.open("files");
  assert.equal(activeMobileSub.disposed, true, "非挂起 mobileSubagents 打开期间切换 files 须先销毁列表整页");
  mh.api.openSubagents();
  const suspendedMobileSub = mh.renderers.filter(r => r.kind === "mobile-subagents").at(-1);
  suspendedMobileSub.setSuspended(true);
  mh.state.threadId = "subagent-1";
  mh.state.relatedViewKind = "subagent";
  mh.state.relatedParentThreadId = "thread-a";
  mh.api.openFile("src/main.rs", 1);
  assert.equal(suspendedMobileSub.disposed, false, "挂起态（详情页内打开文件）须保留 mobileSubagents 以便逐级返回");
  mh.api.removeThreadContext("thread-a");
  assert.equal(suspendedMobileSub.disposed, true, "删除父会话 removeThreadContext 须立即清理挂起态 mobileSubagents");
  mh.api.dispose();
});

test("subagent-views.js：首读骨架、缓存秒开、执行中与已完成同显、原位防闪烁复用、1 秒计时与手机挂起恢复", async () => {
  let sandbox = null;
  const windowListeners = new Map();
  const docListeners = new Map();
  const intervals = [];
  const historyStack = [{ state: {}, url: "#thread=thread-a" }];
  let historyIdx = 0;

  class VNode {
    constructor(tag, className = "", text = "") {
      this.tagName = tag.toUpperCase();
      this.className = className;
      this.textContent = text;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.inert = false;
      this.disabled = false;
      this.title = "";
      this.parent = null;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.add(n));
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.delete(n));
          this.className = [...set].join(" ");
        },
        toggle: (name, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const on = force ?? !set.has(name);
          if (on) set.add(name);
          else set.delete(name);
          this.className = [...set].join(" ");
          return on;
        },
        contains: name => this.className.split(/\s+/).includes(name),
      };
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
        n.parent = this;
        this.children.push(n);
      }
    }
    insertBefore(node, ref) {
      if (node.parent) node.parent.children = node.parent.children.filter(c => c !== node);
      node.parent = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
    }
    removeChild(node) {
      this.children = this.children.filter(c => c !== node);
      if (node.parent === this) node.parent = null;
    }
    replaceChildren(...nodes) {
      this.children.forEach(c => {
        if (c.parent === this) c.parent = null;
      });
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (this.parent) this.parent.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    addEventListener(k, fn) {
      if (!this.listeners.has(k)) this.listeners.set(k, []);
      this.listeners.get(k).push(fn);
    }
    removeEventListener(k, fn) {
      this.listeners.set(
        k,
        (this.listeners.get(k) || []).filter(item => item !== fn),
      );
    }
    dispatch(k, event = {}) {
      (this.listeners.get(k) || []).forEach(fn => fn(event));
    }
    click() {
      (this.listeners.get("click") || []).forEach(fn => fn({ preventDefault() {}, stopPropagation() {} }));
    }
    get parentElement() {
      return this.parent;
    }
    closest(sel) {
      const parts = String(sel || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      for (let n = this; n; n = n.parent) {
        for (const p of parts) {
          if (p === "[hidden]" && n.hidden) return n;
          if (p === "[inert]" && n.inert) return n;
          if (p.startsWith(".") && n.classList?.contains(p.slice(1))) return n;
        }
      }
      return null;
    }
    contains(target) {
      for (let n = target; n; n = n.parent) if (n === this) return true;
      return false;
    }
    querySelector(sel) {
      if (sel === ":scope > .main-navigation") {
        return this.children.find(c => c.classList?.contains("main-navigation")) || null;
      }
      return null;
    }
    querySelectorAll(sel) {
      if (!sel.includes("button")) return [];
      const out = [];
      const walk = n => {
        if (n.tagName === "BUTTON" && !n.disabled) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(this);
      return out;
    }
    getClientRects() {
      return this.hidden ? [] : [{ width: 40, height: 32 }];
    }
    focus() {
      sandbox.document.activeElement = this;
    }
    getBoundingClientRect() {
      return { width: 360, height: 640 };
    }
    findAll(cls) {
      const out = [];
      const walk = n => {
        if (n.classList?.contains(cls)) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(this);
      return out;
    }
  }

  let fakeNow = 1_000_000;
  const mutationObservers = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target) {
      if (!this.disconnected) this.targets.add(target);
    }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }
  const timeouts = [];
  let reducedMotionMatches = false;
  const ctxState = {
    deviceId: "d1",
    cacheScope: "s1",
    threadId: "thread-a",
    connectionVersion: 1,
    connected: true,
    subagentsEnabled: true,
    relatedViewKind: "",
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() {
      return fakeNow;
    }
  }
  const loc = { href: "http://127.0.0.1:45222/#thread=thread-a", hash: "#thread=thread-a" };
  const hist = {
    get state() {
      return historyStack[historyIdx].state;
    },
    pushState(state, _title, url) {
      historyStack.splice(historyIdx + 1);
      historyStack.push({ state, url });
      historyIdx = historyStack.length - 1;
    },
    replaceState(state, _title, url) {
      historyStack[historyIdx] = { state, url };
    },
    back() {
      if (historyIdx > 0) {
        historyIdx -= 1;
        const ev = { state: historyStack[historyIdx].state };
        (windowListeners.get("popstate") || []).forEach(({ fn }) => fn(ev));
      }
    },
  };
  const win = {
    addEventListener(name, fn, capture = false) {
      if (!windowListeners.has(name)) windowListeners.set(name, []);
      windowListeners.get(name).push({ fn, capture });
    },
    removeEventListener(name, fn, capture = false) {
      windowListeners.set(
        name,
        (windowListeners.get(name) || []).filter(item => item.fn !== fn || item.capture !== capture),
      );
    },
  };
  const doc = {
    hidden: false,
    addEventListener(name, fn, capture = false) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push({ fn, capture });
    },
    removeEventListener(name, fn, capture = false) {
      docListeners.set(
        name,
        (docListeners.get(name) || []).filter(item => item.fn !== fn || item.capture !== capture),
      );
    },
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { element: (tag, cls, text) => new VNode(tag, cls, text) },
      "ui/icons.js": { icon: name => Object.assign(new VNode("span", "ui-icon"), { iconName: name }) },
      "ui/button.js": {
        createButton: ({ label, className, onClick }) => {
          const btn = new VNode("button", className, label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
    },
    globals: {
      Date: FakeDate,
      MutationObserver: FakeMutationObserver,
      matchMedia: q => ({ matches: q === "(prefers-reduced-motion: reduce)" ? reducedMotionMatches : false }),
      setTimeout: (fn, ms) => {
        const item = { fn, ms, cleared: false };
        timeouts.push(item);
        return item;
      },
      clearTimeout: item => {
        if (item) item.cleared = true;
      },
      setInterval: (fn, ms) => {
        const item = { fn, ms, cleared: false };
        intervals.push(item);
        return item;
      },
      clearInterval: item => {
        if (item) item.cleared = true;
      },
      location: loc,
      history: hist,
      window: win,
      document: doc,
    },
  });
  trackLoader(loader);
  const subagentMod = await loader.importModule("subagent-views.js");
  sandbox = { ...subagentMod, document: doc, history: hist, location: loc };

  // 1) 桌面列表：首读骨架 → 同时展示执行中与已完成 → 原位复用防闪烁 → 1 秒计时更新
  const host = new VNode("div", "host");
  let resolveRead1;
  const openedAgents = [];
  const view = sandbox.mountSubagentsView(host, {
    getContext: () => ctxState,
    read: () =>
      new Promise(resolve => {
        resolveRead1 = resolve;
      }),
    renderSubagentIcon: item => Object.assign(new VNode("span", "subagent-icon"), { agentName: item.name }),
    openSubagent: (item, pid) => openedAgents.push({ id: item.id, pid }),
  });
  view.setVisible(true);
  assert.equal(host.findAll("subagents-skeleton-row").length, 4, "无缓存首读应显示 4 行等高纯骨架");

  const payload = {
    ok: true,
    threadId: "thread-a",
    subagentsComplete: true,
    subagents: [
      { id: "sa-run", name: "Flash Reviewer", status: "active", elapsedMs: 65_000 },
      { id: "sa-wait", name: "Style Verifier", status: "waiting", elapsedMs: 12_000 },
    ],
    completedSubagents: [
      { id: "sa-done", name: "Research Agent", outcome: "completed" },
      { id: "sa-fail", name: "Audit Agent", outcome: "failed" },
      { id: "sa-stop", name: "Scanner Agent", outcome: "interrupted" },
      { id: "sa-claude-stop", name: "Claude Stopped Agent", outcome: "stopped" },
    ],
    completedSubagentCount: 4,
  };
  resolveRead1(payload);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(host.findAll("subagents-skeleton-row").length, 0);
  const rows = host.findAll("subagent-list-row");
  assert.equal(rows.length, 6, "应同时展示执行中与已完成全部 6 条子智能体");
  assert.equal(rows[0].children[0].children[0].agentName, "Flash Reviewer");
  assert.equal(rows[0].children[2].children[1].textContent, "执行中 · 1m5s");
  assert.equal(rows[1].children[2].children[1].textContent, "等待 · 12s");
  assert.equal(rows[2].children[2].children[1].textContent, "已完成");
  assert.equal(rows[3].children[2].children[1].textContent, "执行失败");
  assert.equal(rows[4].children[2].children[1].textContent, "已停止");
  assert.equal(rows[5].children[2].children[1].textContent, "已停止", "Claude outcome=stopped 应显示“已停止”而非“已完成”");
  assert.equal(rows[5].children[2].classList.contains("is-stopped"), true);

  // 1 秒计时原位刷新不重建行节点
  fakeNow += 3000;
  intervals.find(item => !item.cleared).fn();
  assert.equal(rows[0].children[2].children[1].textContent, "执行中 · 1m8s");
  assert.equal(rows[1].children[2].children[1].textContent, "等待 · 15s");

  // 相同快照更新必须原位复用 DOM 节点（防 hover 闪烁）
  view.applySnapshot(payload, fakeNow);
  assert.strictEqual(host.findAll("subagent-list-row")[0], rows[0]);

  // 切隐藏再切回可见（模拟慢网络 refresh 在途）：1 秒计时器必须持续有效不中断
  view.setVisible(false);
  fakeNow += 4000;
  view.setVisible(true);
  assert.equal(rows[0].children[2].children[1].textContent, "执行中 · 1m9s", "切回可见时应立即刷新耗时，不等慢请求返回");
  const activeTickerAfterVisible = intervals.filter(item => !item.cleared);
  assert.equal(activeTickerAfterVisible.length, 1, "setVisible(true) 后在途刷新期间 1 秒计时器不得被 pause() 掐断");
  fakeNow += 2000;
  activeTickerAfterVisible[0].fn();
  assert.equal(rows[0].children[2].children[1].textContent, "执行中 · 1m11s");
  // visibilitychange 后台切回前台同样立即更新耗时并保活 1 秒计时器
  sandbox.document.hidden = true;
  (docListeners.get("visibilitychange") || []).forEach(({ fn }) => fn());
  assert.equal(intervals.filter(item => !item.cleared).length, 0);
  fakeNow += 3000;
  sandbox.document.hidden = false;
  (docListeners.get("visibilitychange") || []).forEach(({ fn }) => fn());
  assert.equal(rows[0].children[2].children[1].textContent, "执行中 · 1m14s", "前台恢复时应立即更新经过时间");
  assert.equal(intervals.filter(item => !item.cleared).length, 1, "前台恢复时在途刷新期间应立即重启 1 秒计时器");

  // 断线或能力未知状态下切回前台：不得推进已冻结耗时或无效重启计时器；
  // 同时 remote/disconnected 与 remote/reconnected 递增 connectionVersion 不得误清空既有列表或闪现骨架
  ctxState.connected = false;
  ctxState.connectionVersion = 2;
  view.updateContext();
  assert.strictEqual(host.findAll("subagent-list-row")[0], rows[0], "断线递增 connectionVersion 不得清空已渲染列表与原位行节点");
  assert.match(host.findAll("task-view-note")[0].textContent, /连接已断开，当前显示上次记录/);
  assert.equal(intervals.filter(item => !item.cleared).length, 0);
  const frozenText = rows[0].children[2].children[1].textContent;
  sandbox.document.hidden = true;
  (docListeners.get("visibilitychange") || []).forEach(({ fn }) => fn());
  fakeNow += 5000;
  sandbox.document.hidden = false;
  (docListeners.get("visibilitychange") || []).forEach(({ fn }) => fn());
  assert.equal(rows[0].children[2].children[1].textContent, frozenText, "离线切回前台不得推进已冻结耗时");
  assert.equal(intervals.filter(item => !item.cleared).length, 0, "离线切回前台不得启动 1 秒计时器");
  // 离线冻结期间收到同基准戳的陈旧/错误回推 applySnapshot，不得将已冻结耗时倒退回较早时刻
  view.applySnapshot({ ...payload, subagentsStale: true, subagentsError: "断线" }, 1_003_000);
  assert.equal(rows[0].children[2].children[1].textContent, frozenText, "离线冻结期间同基准戳回推不得导致冻结耗时倒退");
  assert.equal(intervals.filter(item => !item.cleared).length, 0);
  ctxState.connected = true;
  ctxState.connectionVersion = 3;
  view.updateContext();
  assert.strictEqual(host.findAll("subagent-list-row")[0], rows[0], "重连递增 connectionVersion 不得清空列表或闪现骨架");
  assert.equal(host.findAll("subagents-skeleton-row").length, 0);

  // 独立客户端主导航切离“会话”页（workspace.hidden / inert）：暂停轮询与 1 秒计时；切回后立即同步耗时并补刷
  const navWorkspace = new VNode("div", "workspace");
  const navHost = new VNode("div", "host");
  navWorkspace.append(navHost);
  let navReads = 0;
  const navView = sandbox.mountSubagentsView(navHost, {
    getContext: () => ctxState,
    read: async () => {
      navReads += 1;
      return payload;
    },
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  navView.setVisible(true);
  await new Promise(resolve => setImmediate(resolve));
  const navObserver = mutationObservers.at(-1);
  assert.equal(navObserver.targets.has(navWorkspace), true, "应监听祖先 workspace 的 hidden/inert 属性");
  assert.equal(intervals.filter(item => !item.cleared).length >= 1, true);
  const readsBeforeHide = navReads;
  navWorkspace.hidden = true;
  navWorkspace.inert = true;
  navObserver.trigger();
  assert.equal(navReads, readsBeforeHide);
  const activeIntervalsWhileHidden = intervals.filter(item => !item.cleared).length;
  navWorkspace.hidden = false;
  navWorkspace.inert = false;
  navObserver.trigger();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(navReads, readsBeforeHide + 1, "主导航切回会话页应立即补发子智能体刷新");
  assert.equal(intervals.filter(item => !item.cleared).length, activeIntervalsWhileHidden + 1, "主导航切回会话页应重启 1 秒计时器");
  navView.dispose();
  assert.equal(navObserver.disconnected, true, "dispose 应断开祖先 MutationObserver");

  // 点击条目派发 openSubagent 并带上锁定主会话 ID
  rows[2].click();
  assert.deepEqual(openedAgents, [{ id: "sa-done", pid: "thread-a" }]);

  // 竞态验证：在途 refresh() 未返回时收到更新的 applySnapshot()，旧请求随后返回不得覆写新快照
  let resolveStaleRead;
  const raceHost = new VNode("div", "host");
  const raceView = sandbox.mountSubagentsView(raceHost, {
    getContext: () => ctxState,
    read: () =>
      new Promise(resolve => {
        resolveStaleRead = resolve;
      }),
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  raceView.setVisible(true);
  const freshPayload = {
    ok: true,
    threadId: "thread-a",
    subagentsComplete: true,
    subagents: [],
    completedSubagents: [{ id: "sa-fresh", name: "Fresh Done", outcome: "completed" }],
    completedSubagentCount: 1,
  };
  raceView.applySnapshot(freshPayload, fakeNow + 5000);
  // 滞后到达的旧请求返回旧数据
  resolveStaleRead(payload);
  await new Promise(resolve => setImmediate(resolve));
  const raceRows = raceHost.findAll("subagent-list-row");
  assert.equal(raceRows.length, 1, "早发滞后的旧 refresh() 响应不得覆写更新的 applySnapshot()");
  assert.equal(raceRows[0].children[1].textContent, "Fresh Done");
  // 更老时间戳的推送不得回退已有较新快照
  raceView.applySnapshot(payload, fakeNow + 1000);
  assert.equal(raceHost.findAll("subagent-list-row").length, 1);
  raceView.dispose();

  // 离线首开同样应先展示既有缓存并给出离线说明，且断线收到含活跃条目的 applySnapshot 不得启动 1 秒计时器
  const offHost = new VNode("div", "host");
  const offView = sandbox.mountSubagentsView(offHost, {
    getContext: () => ({ ...ctxState, connected: false }),
    read: async () => {
      throw new Error("should not fetch offline");
    },
    getCachedSnapshot: () => ({ data: freshPayload, loadedAtMs: fakeNow }),
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  offView.setVisible(true);
  assert.equal(offHost.findAll("subagent-list-row").length, 1, "离线首开应优先展示同作用域缓存列表");
  assert.match(offHost.findAll("task-view-note")[0].textContent, /连接已断开/);
  const activeIntervalsBeforeOfflinePush = intervals.filter(item => !item.cleared).length;
  offView.applySnapshot(payload, fakeNow + 1000);
  assert.equal(
    intervals.filter(item => !item.cleared).length,
    activeIntervalsBeforeOfflinePush,
    "离线期间通过 applySnapshot 推送活跃快照不得启动 1 秒计时器",
  );
  offView.dispose();

  // 仅有 completedSubagentCount > 0 而缺少明细数组时不得误报“暂无子智能体”
  view.applySnapshot({ ok: true, threadId: "thread-a", subagents: [], completedSubagents: [], completedSubagentCount: 2 }, fakeNow);
  assert.equal(host.findAll("subagents-empty").length, 0, "仅有完成计数缺少明细时不得显示“暂无子智能体”");
  assert.match(host.findAll("task-view-note")[0].textContent, /尚未完整/);
  view.dispose();

  // 首读失败后的重试不得在错误提示与 4 行骨架之间周期性闪烁
  const failHost = new VNode("div", "host");
  let failAttempts = 0;
  let rejectSecond = null;
  const failView = sandbox.mountSubagentsView(failHost, {
    getContext: () => ctxState,
    read: () => {
      failAttempts += 1;
      if (failAttempts === 1) return Promise.reject(new Error("网络异常"));
      return new Promise((_, reject) => {
        rejectSecond = reject;
      });
    },
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  failView.setVisible(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failHost.findAll("task-view-note")[0].textContent, "网络异常");
  failView.open();
  assert.equal(failHost.findAll("subagents-skeleton-row").length, 0, "失败后重试不得重新把错误提示替换为骨架闪烁");
  assert.equal(failHost.findAll("task-view-note")[0].textContent, "网络异常");
  assert.equal(failHost.findAll("task-heading-status")[0].classList.contains("is-visible"), true);
  rejectSecond?.(new Error("仍离线"));
  await new Promise(resolve => setImmediate(resolve));
  failView.dispose();

  // Claude/Antigravity 冷加载失败（subagentsCapabilityUnknown=true）：应保留既有列表并提示读取失败，不得误报“不支持”或卡死 pending
  let toggleUnknown = false;
  const toggleHost = new VNode("div", "host");
  let toggleEnabled = true;
  let togglePending = false;
  let resolveToggleRead;
  const toggleView = sandbox.mountSubagentsView(toggleHost, {
    getContext: () => ({
      ...ctxState,
      subagentsEnabled: toggleEnabled,
      subagentsPending: togglePending,
      subagentsCapabilityUnknown: toggleUnknown,
    }),
    read: () =>
      new Promise(resolve => {
        resolveToggleRead = resolve;
      }),
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  toggleView.setVisible(true);
  resolveToggleRead(freshPayload);
  await new Promise(resolve => setImmediate(resolve));
  const preservedRow = toggleHost.findAll("subagent-list-row")[0];
  assert.ok(preservedRow);
  toggleEnabled = false;
  togglePending = true;
  toggleView.updateContext();
  assert.strictEqual(toggleHost.findAll("subagent-list-row")[0], preservedRow, "subagentsPending 瞬态不得清空既有列表与原位节点");
  assert.equal(toggleHost.findAll("task-view-note")[0].textContent, "", "subagentsPending 瞬态不得闪烁“不支持子智能体”");
  // 冷加载失败转为 subagentsCapabilityUnknown=true：保留既有列表并显示读取失败，不误报“不支持”
  togglePending = false;
  toggleUnknown = true;
  toggleView.updateContext();
  assert.strictEqual(toggleHost.findAll("subagent-list-row")[0], preservedRow, "冷加载失败时应保留既有子智能体列表");
  assert.match(toggleHost.findAll("task-view-note")[0].textContent, /会话读取失败，当前显示上次记录/);
  toggleUnknown = false;
  // 后端部分读取失败返回 subagentsError 且空数组时，应保留既有列表并标明“上次结果”
  toggleEnabled = true;
  togglePending = false;
  toggleView.updateContext();
  resolveToggleRead({
    ok: true,
    threadId: "thread-a",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    subagentsComplete: false,
    subagentsError: "上游超时",
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(toggleHost.findAll("subagent-list-row")[0], preservedRow, "部分失败空数组时应保留既有子智能体条目不清空");
  assert.match(toggleHost.findAll("task-view-note")[0].textContent, /当前显示上次结果：上游超时/);
  // 确认不支持（subagentsPending=false, subagentsEnabled=false）时才清空并提示，之后恢复时清空旧提示并显示骨架
  toggleEnabled = false;
  togglePending = false;
  toggleView.updateContext();
  assert.match(toggleHost.findAll("task-view-note")[0].textContent, /不支持子智能体/);
  toggleEnabled = true;
  toggleView.updateContext();
  assert.equal(toggleHost.findAll("task-view-note")[0].textContent, "", "恢复 subagentsEnabled=true 重新加载时应立即清空禁用提示");
  assert.equal(toggleHost.findAll("subagents-skeleton-row").length, 4, "无缓存恢复加载应正常显示首读纯骨架");
  toggleView.dispose();

  // 空快照之后再收到 subagentsError 空数组，不得误标“当前显示上次结果”
  const emptyErrHost = new VNode("div", "host");
  const emptyErrView = sandbox.mountSubagentsView(emptyErrHost, {
    getContext: () => ctxState,
    read: async () => ({
      ok: true,
      threadId: "thread-a",
      subagents: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      subagentsComplete: true,
    }),
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    openSubagent() {},
  });
  emptyErrView.setVisible(true);
  await new Promise(resolve => setImmediate(resolve));
  emptyErrView.applySnapshot(
    {
      ok: true,
      threadId: "thread-a",
      subagents: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      subagentsComplete: false,
      subagentsError: "接口超时",
    },
    fakeNow + 1000,
  );
  assert.equal(
    emptyErrHost.findAll("task-view-note")[0].textContent,
    "子智能体读取失败：接口超时",
    "空列表后失败不得误显示“当前显示上次结果”",
  );
  emptyErrView.dispose();

  // 2) 手机端独立整页：排除 .workspace-reader、锁定同级 .main-navigation、Tab 焦点环、dialog 拦截、挂起不抖动菜单、同步 focusin 不误清待补焦、前进回 H2 失败兜底
  const shellRoot = new VNode("div", "remote-shell");
  const mainNavEl = new VNode("nav", "main-navigation");
  const workspace = new VNode("div", "workspace");
  const mainConv = new VNode("main", "conversation");
  const dockEl = new VNode("aside", "workspace-reader");
  dockEl.inert = true;
  const dockTabView = new VNode("div", "workspace-reader-view");
  const hiddenDesktopFileScreen = new VNode("section", "session-tools-screen");
  dockTabView.append(hiddenDesktopFileScreen);
  dockEl.append(dockTabView);
  workspace.append(mainConv, dockEl);
  shellRoot.append(mainNavEl, workspace);
  let openDialog = null;
  let extraVisibleToolScreen = null;
  sandbox.document.querySelector = sel => (sel.includes("dialog[open]") ? openDialog : null);
  sandbox.document.querySelectorAll = sel => {
    if (!sel.includes(".session-tools-screen")) return [];
    const list = [hiddenDesktopFileScreen];
    if (extraVisibleToolScreen && !extraVisibleToolScreen.hidden) list.push(extraVisibleToolScreen);
    return list;
  };
  let closedEvents = [];
  const overlayEvents = [];
  let beforeResumeCalls = 0;
  let pendingFileExitLock = false;
  const mobile = sandbox.mountMobileSubagentsView(workspace, {
    getContext: () => ctxState,
    read: async () => payload,
    getCachedSnapshot: () => ({ data: payload, loadedAtMs: fakeNow }),
    renderSubagentIcon: () => new VNode("span", "subagent-icon"),
    beforeResume: () => {
      beforeResumeCalls += 1;
      if (pendingFileExitLock) {
        // 模拟同步冲刷 session-files.js / session-tools.js 250ms 退出定时器并恢复旧 inert
        pendingFileExitLock = false;
        mainConv.inert = false;
      }
    },
    onOverlayChange: (active, opts) => overlayEvents.push({ active, notify: opts?.notify !== false }),
    openSubagent: async item => {
      // 模拟手机 selectThread 进入子智能体详情（推入 elvesRelatedSession 的 H2 并更新上下文）
      ctxState.threadId = item.id;
      ctxState.relatedViewKind = "subagent";
      sandbox.history.pushState(
        { elvesRelatedSession: { kind: "subagent", threadId: item.id, openedFromThreadId: "thread-a" } },
        "",
        `#thread=${item.id}`,
      );
    },
    onClose: detail => {
      closedEvents.push(detail);
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(overlayEvents.length, 1);
  assert.equal(overlayEvents[0].active, true);
  assert.equal(overlayEvents[0].notify, true);
  assert.equal(mainConv.inert, true, "列表整页打开时应锁定下层工作区");
  assert.equal(mainNavEl.inert, true, "窄窗口独立客户端下列表整页应同步锁定同级 .main-navigation");
  // 若外部将 dock 切为可用，列表页销毁绝不能把 dock.inert 回写为旧 true
  dockEl.inert = false;
  const panel = workspace.children[2];
  let backFocused = 0;
  const backBtn = panel.findAll("session-tools-back")[0];
  // 模拟真实浏览器 focus() 同步冒泡 focusin 到 panel，验证不会误清 pendingFocusRestore
  backBtn.focus = () => {
    backFocused += 1;
    sandbox.document.activeElement = backBtn;
    panel.dispatch("focusin", { target: backBtn });
  };
  assert.equal(panel.classList.contains("session-tools-visible"), true);
  assert.equal(
    windowListeners.get("popstate").some(item => item.capture === true),
    true,
    "popstate 必须在捕获阶段监听",
  );

  // Tab / Shift+Tab 应将焦点环限制在 panel 内部循环，防止逃逸到 .main-navigation
  const panelRows = panel.findAll("subagent-list-row");
  const lastRow = panelRows.at(-1);
  sandbox.document.activeElement = backBtn;
  let shiftTabPrevented = false;
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Tab",
      shiftKey: true,
      defaultPrevented: false,
      preventDefault() {
        shiftTabPrevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(shiftTabPrevented, true, "首元素按 Shift+Tab 应拦截并回绕到末元素");
  assert.strictEqual(sandbox.document.activeElement, lastRow);
  let tabPrevented = false;
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Tab",
      shiftKey: false,
      defaultPrevented: false,
      preventDefault() {
        tabPrevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(tabPrevented, true, "末元素按 Tab 应拦截并回绕到返回按钮");
  assert.strictEqual(sandbox.document.activeElement, backBtn);

  // 打开模态 <dialog open> 时，Escape 与原生返回键均不得穿透关闭列表页
  openDialog = new VNode("dialog", "");
  let dialogEscPrevented = false;
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() {
        dialogEscPrevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(dialogEscPrevented, false, "存在打开的 dialog 时 Escape 不得穿透关闭列表页");
  let dialogNativePrevented = false;
  (windowListeners.get("elves-native-back") || []).forEach(({ fn }) =>
    fn({
      defaultPrevented: false,
      preventDefault() {
        dialogNativePrevented = true;
      },
    }),
  );
  assert.equal(dialogNativePrevented, false, "存在打开的 dialog 时原生返回键不得穿透关闭列表页");
  openDialog = null;

  // 存在真正可见的上层移动端 .session-tools-screen 时，Escape 与原生返回不得穿透；
  // 但隐藏在 .workspace-reader-view 内的桌面文件/变更标签页绝不得阻断移动端列表页返回。
  extraVisibleToolScreen = new VNode("section", "session-tools-screen");
  let topScreenEscPrevented = false;
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() {
        topScreenEscPrevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(topScreenEscPrevented, false, "存在可见上层移动端工具整页时 Escape 不得穿透");
  extraVisibleToolScreen = null;
  dockEl.hidden = true;
  // 此时仅存在隐藏桌面标签内的 hiddenDesktopFileScreen（自身 hidden=false），Esc 与原生返回必须正常触发返回逻辑（验证不被误拦）
  let desktopTabBackCount = 0;
  const origBackForOverlayCheck = sandbox.history.back;
  sandbox.history.back = () => {
    desktopTabBackCount += 1;
  };
  let desktopTabEscPrevented = false;
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() {
        desktopTabEscPrevented = true;
      },
      stopPropagation() {},
    }),
  );
  assert.equal(desktopTabEscPrevented, true, "隐藏在 .workspace-reader-view 内的桌面标签 .session-tools-screen 不得阻断移动端 Escape 返回");
  assert.equal(desktopTabBackCount, 1);
  // 复位 backPending 后继续后续状态机断言
  (windowListeners.get("popstate") || []).forEach(({ fn }) => fn({ state: historyStack[historyIdx].state }));
  sandbox.history.back = origBackForOverlayCheck;
  dockEl.hidden = false;

  // 点击某子智能体进入详情：挂起时保留 z-index:200 列表页作为 220ms 入场底衬（置 inert + aria-hidden + 过渡类），
  // 待详情页 related-session-enter 动画结束后再真正隐藏，避免切换瞬间暴露主会话背景与常驻会话菜单；
  // 同时仅置覆盖标记为 false（notify: false），不抖动唤醒下层会话菜单。
  panel.findAll("subagent-list-row")[0].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mobile.isSuspended(), true);
  assert.equal(panel.hidden, false, "详情页 220ms 滑入动画完成前，子代理列表须保持可见垫底，不得先隐藏露出下层主会话");
  assert.equal(panel.inert, true, "挂起垫底期间子代理列表须立即置 inert 禁用交互");
  assert.equal(panel.getAttribute("aria-hidden"), "true");
  assert.equal(panel.classList.contains("subagents-mobile-suspended"), true);
  assert.equal(panel.classList.contains("session-tools-visible"), true);
  assert.equal(mainConv.inert, false, "挂起进入只读详情页时应立即释放下层 inert");
  assert.equal(overlayEvents.at(-1).active, false);
  assert.equal(overlayEvents.at(-1).notify, false, "进入只读详情瞬间不得先 notify 解除会话菜单覆盖造成抖动");
  // 无关动画结束不得提前隐藏底衬
  mainConv.dispatch("animationend", { target: mainConv, animationName: "unrelated-anim" });
  assert.equal(panel.hidden, false, "无关动画结束不得提前隐藏挂起中的子代理列表");
  // 详情页 related-session-enter 动画结束后自动隐藏并移除过渡类
  mainConv.dispatch("animationend", { target: mainConv, animationName: "related-session-enter" });
  assert.equal(panel.hidden, true, "详情页滑入动画结束后应隐藏子代理列表释出合成层");
  assert.equal(panel.classList.contains("session-tools-visible"), false);
  assert.equal(panel.classList.contains("subagents-mobile-suspended"), false);

  // 详情页点返回触发 history.back() 回到 H1：严格按真实浏览器时序——捕获期 popstate 触发时 ctxState.threadId 仍为 "sa-run"，
  // 此时不得把 snapshot 和既有行 DOM 当作 identityChanged 清空；随后冒泡期 selectThread 切回 thread-a 再刷新！
  // 同时模拟 H3(文件页) -> H2 -> H1 快速返回：文件页 250ms 退出定时器尚未结束（mainConv.inert 仍为 true），
  // beforeResume 必须在 lockWorkspace 之前同步冲刷将其还原为 false，避免 inertBackup 备份脏值导致退出后死锁。
  pendingFileExitLock = true;
  mainConv.inert = true;
  const rowBeforeBack = panel.findAll("subagent-list-row")[0];
  assert.ok(rowBeforeBack);
  sandbox.location.hash = "#thread=thread-a";
  sandbox.history.back();
  assert.equal(beforeResumeCalls, 1, "从详情恢复列表整页前须触发 beforeResume 同步冲刷残留工具页退出定时器");
  assert.equal(pendingFileExitLock, false);
  assert.equal(mobile.isSuspended(), false, "从只读详情页返回应恢复子智能体列表整页");
  assert.equal(panel.hidden, false);
  assert.equal(panel.inert, false, "恢复列表整页时须解除挂起期间的 inert");
  assert.equal(panel.getAttribute("aria-hidden"), null);
  assert.equal(panel.classList.contains("subagents-mobile-suspended"), false);
  assert.equal(mainConv.inert, true);
  assert.equal(closedEvents.length, 0);
  assert.strictEqual(panel.findAll("subagent-list-row")[0], rowBeforeBack, "捕获期全局 threadId 尚未切回时不得清空已有列表与行节点");
  // 模拟冒泡阶段 selectThread 切回 thread-a 并触发 updateContext，以及 prepareRelatedSessionExit 锁定 workspace.inert=true
  ctxState.threadId = "thread-a";
  ctxState.relatedViewKind = "";
  mobile.updateContext();
  workspace.inert = true;
  // 220ms 动画期 workspace.inert=true 时 Esc / 系统返回不得穿透触发列表 back()
  let nativePrevented = false;
  (windowListeners.get("elves-native-back") || []).forEach(({ fn }) =>
    fn({
      defaultPrevented: false,
      preventDefault() {
        nativePrevented = true;
      },
    }),
  );
  assert.equal(nativePrevented, false, "退出动画锁定 workspace.inert 期间原生返回键不得穿透列表页");
  assert.equal(closedEvents.length, 0);
  // 退出动画完成解锁 inert 后，onExitTransitionFinished 应再次补焦给返回按钮（即使之前同步触发过 focusin）
  workspace.inert = false;
  const beforeFocus = backFocused;
  mobile.onExitTransitionFinished();
  assert.equal(backFocused, beforeFocus + 1, "同步 focusin 不得误清 pendingFocusRestore，动画结束后仍须补聚焦");
  // 若用户通过浏览器前进键从 H1 前进回 H2（hash 与 elvesRelatedSession 匹配且进入详情），应挂起而非销毁
  sandbox.location.hash = "#thread=sa-run";
  ctxState.threadId = "sa-run";
  ctxState.relatedViewKind = "subagent";
  (windowListeners.get("popstate") || []).forEach(({ fn }) =>
    fn({
      state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-run", openedFromThreadId: "thread-a" } },
    }),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mobile.isSuspended(), true, "浏览器前进回到所属子智能体详情时应挂起保留列表整页");
  assert.equal(panel.hidden, false, "浏览器前进 H1 -> H2 在详情滑入完成前同样保留列表底衬");
  assert.equal(panel.inert, true);
  assert.equal(closedEvents.length, 0);
  const forwardHideTimer = timeouts.filter(item => item.ms === 280).at(-1);
  assert.ok(forwardHideTimer && !forwardHideTimer.cleared, "前进进入详情应注册 280ms 兜底隐藏定时器（对齐 220ms 入场）");
  // 在 220ms 动画结束前快速返回 H1：应取消待隐藏定时器且后续超时不得误隐藏已恢复的列表
  sandbox.location.hash = "#thread=thread-a";
  ctxState.threadId = "thread-a";
  ctxState.relatedViewKind = "";
  (windowListeners.get("popstate") || []).forEach(({ fn }) => fn({ state: historyStack[historyIdx].state }));
  assert.equal(mobile.isSuspended(), false);
  assert.equal(forwardHideTimer.cleared, true, "快速返回列表时必须取消未触发的 280ms 隐藏定时器");
  assert.equal(panel.hidden, false);
  assert.equal(panel.inert, false);
  assert.equal(panel.classList.contains("subagents-mobile-suspended"), false);

  // prefers-reduced-motion: reduce 下进入详情无需等待动画，应立即隐藏底衬
  reducedMotionMatches = true;
  sandbox.location.hash = "#thread=sa-run";
  ctxState.threadId = "sa-run";
  ctxState.relatedViewKind = "subagent";
  (windowListeners.get("popstate") || []).forEach(({ fn }) =>
    fn({
      state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-run", openedFromThreadId: "thread-a" } },
    }),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mobile.isSuspended(), true);
  assert.equal(panel.hidden, true, "prefers-reduced-motion: reduce 时应立即隐藏挂起列表");
  reducedMotionMatches = false;
  sandbox.location.hash = "#thread=thread-a";
  ctxState.threadId = "thread-a";
  ctxState.relatedViewKind = "";
  (windowListeners.get("popstate") || []).forEach(({ fn }) => fn({ state: historyStack[historyIdx].state }));
  assert.equal(mobile.isSuspended(), false);

  // 前进回 H2 但冒泡阶段 selectThread 未进入详情（如已删除/异常早退）：微任务应自动兜底释放，避免 sessionMenu 永久冻结
  const beforeFallbackOverlay = overlayEvents.length;
  sandbox.location.hash = "#thread=sa-deleted";
  (windowListeners.get("popstate") || []).forEach(({ fn }) =>
    fn({
      state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-deleted", openedFromThreadId: "thread-a" } },
    }),
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mobile.isSuspended(), false, "前进失败未进入详情时微任务应自动恢复列表页，避免永久死锁");
  assert.equal(overlayEvents.length > beforeFallbackOverlay, true);
  sandbox.location.hash = "#thread=thread-a";

  // 异步 history.back() 尚未派发 popstate 期间，快速连点返回或连按 Escape 不得二次调用 history.back() 穿透主会话
  let asyncBackCount = 0;
  let pendingBackPop = null;
  const origBack = sandbox.history.back;
  sandbox.history.back = () => {
    asyncBackCount += 1;
    pendingBackPop = () => {
      if (historyIdx > 0) {
        historyIdx -= 1;
        const ev = { state: historyStack[historyIdx].state };
        (windowListeners.get("popstate") || []).forEach(({ fn }) => fn(ev));
      }
    };
  };
  mobile.back();
  assert.equal(asyncBackCount, 1);
  assert.equal(panel.inert, true, "触发异步返回后须立即惰性锁定列表页防重入");
  assert.equal(backBtn.disabled, true, "触发异步返回后须立即禁用返回按钮防双击");
  mobile.back();
  backBtn.click();
  (docListeners.get("keydown") || []).forEach(({ fn }) =>
    fn({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
    }),
  );
  assert.equal(asyncBackCount, 1, "异步 popstate 未到前连点返回/连按 Escape 绝不得重复触发 history.back()");
  // 模拟意外返回仍落回自身路由（恢复可交互）再测被动 dispose
  (windowListeners.get("popstate") || []).forEach(({ fn }) => fn({ state: historyStack[historyIdx].state }));
  assert.equal(panel.inert, false);
  assert.equal(backBtn.disabled, false);
  sandbox.history.back = origBack;

  // 被动销毁时应自动清除 history.state.elvesSubagentsView、保留 dockEl.inert=false 且不要求恢复焦点
  assert.ok(sandbox.history.state.elvesSubagentsView);
  mobile.dispose();
  assert.equal(dockEl.inert, false, "列表销毁不得回写锁死 .workspace-reader");
  assert.equal(sandbox.history.state.elvesSubagentsView, undefined, "被动销毁应清理残留路由键");
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].restoreFocus, false);
  assert.equal(mainConv.inert, false);
  assert.equal(mainNavEl.inert, false, "列表整页销毁后应还原 .main-navigation 的 inert 状态");
  assert.equal(workspace.children.length, 2);

  // 删除父会话时（含挂起停留在只读详情态），removeThreadContext 须立即销毁 mobileSubagents 并复位覆盖标记
  {
    let toolsCtx = {
      deviceId: "dev-1",
      cacheScope: "s-1",
      threadId: "parent-del",
      connected: true,
      subagentsEnabled: true,
      relatedViewKind: "",
      relatedParentThreadId: "",
    };
    const toolsWs = makeBehaviorNode("div", "workspace");
    const toolsConv = makeBehaviorNode("main", "conversation");
    toolsWs.append(toolsConv);
    let openSubResolve = null;
    const toolsLoader = createHarnessModuleLoader({
      mocks: {
        "ui/button.js": {
          createButton: ({ label, onClick, className }) =>
            Object.assign(makeBehaviorNode("button", className), { textContent: label, onclick: onClick }),
          setButtonLabel() {},
          setButtonLoading() {},
        },
        "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
        "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
        "session-tools/changes-pages.js": {
          mountSessionToolPages: () => ({
            updateContext() {},
            setVisible() {},
            setConnection() {},
            workspaceChanged() {},
            open() {},
            openFile() {},
            openChange: async () => false,
            hide() {},
            close() {},
            dispose() {},
            getCachedChanges: () => null,
          }),
        },
      },
      globals: {
        document: {
          hidden: false,
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
          addEventListener() {},
          removeEventListener() {},
        },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        history: {
          state: {},
          pushState(s) {
            this.state = s;
          },
          replaceState(s) {
            this.state = s;
          },
          back() {},
        },
        location: { href: "http://127.0.0.1/#thread=parent-del", hash: "#thread=parent-del" },
      },
    });
    trackLoader(toolsLoader);
    const { mountSessionTools } = await toolsLoader.importModule("session-tools.js");
    const toolsApi = mountSessionTools({
      workspace: toolsWs,
      trigger: makeBehaviorNode("button"),
      getContext: () => ({ ...toolsCtx }),
      readSubagents: async () => ({
        ok: true,
        threadId: "parent-del",
        subagents: [],
        completedSubagents: [{ id: "sa-del-1", name: "子代理", status: "completed" }],
        completedSubagentCount: 1,
        subagentsComplete: true,
      }),
      getCachedSubagents: () => ({
        data: {
          ok: true,
          threadId: "parent-del",
          subagents: [],
          completedSubagents: [{ id: "sa-del-1", name: "子代理", status: "completed" }],
          completedSubagentCount: 1,
          subagentsComplete: true,
        },
        loadedAtMs: Date.now(),
      }),
      openSubagent: () =>
        new Promise(r => {
          openSubResolve = r;
        }),
      renderSubagentIcon: () => makeBehaviorNode("span", "subagent-icon"),
    });
    toolsApi.openSubagents();
    const rowBtn = toolsWs.querySelectorAll("button").find(b => b.dataset?.subagentId === "sa-del-1");
    assert.ok(rowBtn, "移动端子智能体列表应渲染子代理条目");
    rowBtn.dispatch("click");
    toolsCtx = { ...toolsCtx, threadId: "sa-del-1", relatedViewKind: "subagent", relatedParentThreadId: "parent-del" };
    openSubResolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(toolsApi.hasSuspendedMobileSubagents("parent-del"), true, "进入详情后列表页应处于挂起态");
    toolsApi.removeThreadContext("parent-del");
    assert.equal(toolsApi.hasSuspendedMobileSubagents("parent-del"), false, "removeThreadContext 须立即销毁挂起的 mobileSubagents 整页");
    assert.equal(toolsApi.hasMobileOverlay(), false, "removeThreadContext 须同步复位 mobileSubagentsOverlayActive 覆盖标记");
    assert.equal(toolsWs.querySelector(".subagents-mobile-screen"), null, "销毁后列表中不得遗留移动端子智能体 DOM");
    toolsApi.dispose();
  }

  // 从子智能体/侧边整页返回已删父会话时，selectThread 须退出关联视图并回欢迎页（clearHash: true），避免早退死锁
  {
    const rebindCalls = [];
    const replacedUrls = [];
    const delLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
        "features/sidebar/deletion.js": {
          applyThreadDeletion() {},
          applySidebarDeletionSnapshot() {},
          deleteThread() {},
          restorePendingThreadDeletions() {},
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        matchMedia: () => ({ matches: true }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: {
          state: {},
          pushState() {},
          replaceState(_s, _t, url) {
            replacedUrls.push(String(url || ""));
          },
          back() {},
        },
        location: { href: "http://127.0.0.1/#thread=sa-1", hash: "#thread=sa-1", origin: "http://127.0.0.1", pathname: "/", search: "" },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(delLoader);
    const delActions = await delLoader.importModule("core/actions.js");
    delActions.registerActions(Object.fromEntries(delActions.ACTION_NAMES.map(name => [name, async () => {}])));
    const delState = await delLoader.importModule("core/state.js");
    const delSession = { readOnly: true, device: { id: "dev-1", createdAtMs: 1 }, capabilities: { serviceSubagents: true } };
    delState.setSession(delSession);
    delState.setConnected(true);
    const delCap = await delLoader.importModule("features/session/capabilities.js");
    const delPaneReg = await delLoader.importModule("core/pane-registry.js");
    delPaneReg.registerMainConversationPane(
      new Proxy(
        {
          id: "main",
          mode: "main",
          disposed: false,
          state: { threadId: "sa-1", creating: false, thread: { id: "sa-1" } },
          refs: { goalArea: makeBehaviorNode("div"), messages: makeBehaviorNode("div"), prompt: makeBehaviorNode("div") },
          rebind(arg) {
            rebindCalls.push(arg);
          },
          dispose() {},
        },
        {
          get(t, p) {
            return p in t ? t[p] : () => {};
          },
        },
      ),
    );
    const delRelatedState = await delLoader.importModule("features/session/related-state.js");
    delRelatedState.setRelatedSessionView({
      scope: delCap.privateInputScope(delSession),
      kind: "subagent",
      threadId: "sa-1",
      parentThreadId: "parent-deleted",
      openedFromThreadId: "parent-deleted",
    });
    const deletionState = await delLoader.importModule("features/sidebar/deletion-state.js");
    deletionState.setThreadDeletion(deletionState.threadDeletionKey("parent-deleted", "dev-1"), {
      id: "parent-deleted",
      deviceId: "dev-1",
      state: "deleted",
    });
    const selectionMod = await delLoader.importModule("features/conversation/selection.js");
    await selectionMod.selectThread("parent-deleted");
    assert.equal(delRelatedState.relatedSessionView, null, "从子智能体整页返回已删父会话时须退出关联视图");
    assert.ok(
      rebindCalls.some(c => c?.threadId === null),
      "须调用 showWelcome 将主面板解绑回欢迎页",
    );
    assert.ok(
      replacedUrls.some(u => !u.includes("#thread=")),
      "showWelcome({ clearHash: true }) 须清理地址栏 #thread 路由",
    );
  }

  // shell.js 的 syncSidebarLayout 在移动端列表整页覆盖期间须保持底层侧栏与主会话 inert
  {
    const probe = await mountShellWiringProbe();
    probe.setMobileOverlay(true);
    probe.syncSidebarLayout();
    assert.equal(probe.sidebarPanel.inert, true, "mobileOverlay 期间底层侧栏必须 inert");
    assert.equal(probe.conversationEl.inert, true, "mobileOverlay 期间底层主会话必须 inert");
    probe.setMobileOverlay(false);
    probe.syncSidebarLayout();
    assert.equal(probe.conversationEl.inert, false, "mobileOverlay 解除后桌面态主会话应恢复可交互");
  }

  // session-tools/changes-pages.js 的 mobile.hide() 在退出动画倒计时期间须关闭 projectFiles 并同步冲刷进行中的变更页与详情页退出句柄
  {
    let projectFilesClosed = 0;
    let exitFlushCalls = 0;
    const activeHandles = [];
    const hideWs = makeBehaviorNode("div", "workspace");
    const hideLoader = createHarnessModuleLoader({
      mocks: {
        "ui/mobile-screen.js": {
          clearMobileScreenRoutes: s => ({ ...(s || {}) }),
          stripRelatedReturnToParent: s => ({ ...(s || {}) }),
          acquireWorkspaceInertLock() {},
          releaseWorkspaceInertLock() {},
          cancelMobileScreenExit() {},
          enterMobileScreen(screen) {
            screen.hidden = false;
            screen.inert = false;
          },
          exitMobileScreen(screen, { animate = true, onFinish = null } = {}) {
            if (!animate) {
              screen.hidden = true;
              screen.inert = true;
              const done = { active: false, flush() {}, cancel() {} };
              onFinish?.(done);
              return done;
            }
            const handle = {
              active: true,
              flush() {
                if (!handle.active) return;
                handle.active = false;
                exitFlushCalls += 1;
                screen.hidden = true;
                screen.inert = true;
                onFinish?.(handle);
              },
              cancel() {
                handle.active = false;
              },
            };
            activeHandles.push(handle);
            return handle;
          },
          hasTopModalOrPopup: () => false,
          restoreMobileScreenFocus() {},
          trapMobileScreenTabFocus() {},
        },
        "session-files.js": {
          createWorkspaceBranch: () => makeBehaviorNode("span"),
          setWorkspaceBranch() {},
          displayWorkspacePath: p => p,
          displayWorkspaceName: p => p,
          createWorkspaceLocation: () => ({ element: makeBehaviorNode("div"), set() {} }),
          mountPreviewControlsScroll: () => ({ dispose() {}, sync() {}, reset() {} }),
          mountSessionFiles: () => ({
            updateContext() {},
            close() {
              projectFilesClosed += 1;
            },
            dispose() {},
            open() {},
            openFile() {},
          }),
        },
        "ui/button.js": {
          createButton: ({ label, onClick, className }) =>
            Object.assign(makeBehaviorNode("button", className), { textContent: label, onclick: onClick }),
          setButtonLabel() {},
          setButtonLoading() {},
        },
        "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
        "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
      },
      globals: {
        document: {
          hidden: false,
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          matchMedia: () => ({ matches: true }),
          addEventListener() {},
          removeEventListener() {},
        },
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        history: {
          state: {},
          pushState(s) {
            this.state = s;
          },
          replaceState(s) {
            this.state = s;
          },
          back() {},
        },
        location: { href: "http://127.0.0.1/", hash: "" },
      },
    });
    trackLoader(hideLoader);
    const { mountSessionToolPages } = await hideLoader.importModule("session-tools/changes-pages.js");
    const hideApi = mountSessionToolPages({
      workspace: hideWs,
      trigger: makeBehaviorNode("button"),
      getContext: () => ({ deviceId: "dev-1", cacheScope: "s-1", threadId: "t-1", connected: true, workspaceChangesLive: false }),
      beforeOpen() {},
      onUnauthorized() {},
      openImagePreview: () => null,
      openVideoPreview: () => null,
      copyText: async () => {},
      request: async (_path, _opts, consume) =>
        consume({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, root: "/repo", revision: "a".repeat(64), truncated: false, files: [] }),
        }),
    });
    try {
      hideApi.open("changes");
      // 触发异步退出动画（不推进定时器，保持退出句柄 active）
      hideApi.close();
      assert.ok(
        activeHandles.some(h => h.active),
        "返回变更页应产生进行中的异步退出句柄",
      );
      const closedBeforeHide = projectFilesClosed;
      hideApi.hide();
      assert.equal(projectFilesClosed, closedBeforeHide + 1, "mobile.hide() 须先关闭 projectFiles");
      assert.ok(exitFlushCalls >= 1, "mobile.hide() -> hideChangesImmediate() 须同步冲刷进行中的退出句柄");
      assert.equal(hideWs.querySelector("#session-tools-screen").hidden, true, "冲刷后变更页须立即隐藏归位");
    } finally {
      hideApi.dispose();
    }
  }
});

test("方案 B 样式契约：主会话未开标签保留整窗 50vw 居中，开右侧标签改为主会话列内对称居中且支持拖宽收窄", async () => {
  const css = loadHarnessCss();
  const openConvDecls = css.getDeclarations(".workspace-reader-open > .conversation", { media: "min-width: 761px" });
  assert.equal(
    openConvDecls.get("--content-padding-start"),
    "max(var(--layout-content-gutter,24px),calc(50% - var(--content-half-width)))",
    "展开右侧标签页后主会话须按自身列宽 50% - --content-half-width 左侧对称居中并受 24px 最小边距约束",
  );
  assert.equal(
    openConvDecls.get("--content-padding-end"),
    "max(var(--layout-content-gutter,24px),calc(50% - var(--content-half-width)))",
    "展开右侧标签页后主会话须按自身列宽 50% - --content-half-width 右侧对称居中并受 24px 最小边距约束",
  );
  assert.doesNotMatch(
    css.strippedCss,
    /100vw\s*-\s*var\(--workspace-reader-width/,
    "禁止回退到未扣左导航与侧栏宽度的 (100vw - --workspace-reader-width)/2 偏移公式",
  );
  const wsDesktopDecls = css.getDeclarations(".workspace", { media: "min-width: 761px" });
  assert.equal(wsDesktopDecls.get("--layout-content-limit"), "var(--conversation-max-width,950px)");
  assert.equal(wsDesktopDecls.get("--layout-content-gutter"), "24px");
  const expectedHalfWidth = "min(calc(var(--layout-content-limit)/2),max(0px,calc((100% - 2 * var(--layout-content-gutter))/2)))";
  const expectedPaddingStart = "max(var(--layout-content-gutter),calc(100% - 50vw - var(--content-half-width)))";
  for (const sel of [".workspace", ".appearance-panels"]) {
    const decls = css.getDeclarations(sel, { media: "min-width: 761px" });
    assert.equal(
      decls.get("--content-half-width"),
      expectedHalfWidth,
      `未开右侧标签页时 ${sel} 须保留空间不足自动收窄的 --content-half-width 规则`,
    );
    assert.equal(decls.get("--content-padding-start"), expectedPaddingStart, `未开右侧标签页时 ${sel} 须保留整窗 50vw 居中规则`);
  }
});

test("UI-007/UI-008 模块级行为回归：后台任务/子智能体覆盖隔离、跨后端能力判定、菜单 pending 防空覆写与弱网退避", async () => {
  const makeNode = (tag, cls = "") => {
    const classes = new Set(cls.split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      get className() {
        return [...classes].join(" ");
      },
      set className(value) {
        classes.clear();
        for (const c of String(value || "")
          .split(/\s+/)
          .filter(Boolean))
          classes.add(c);
      },
      children: [],
      parentElement: null,
      inert: false,
      hidden: false,
      disabled: false,
      isConnected: true,
      tabIndex: 0,
      scrollTop: 0,
      style: {},
      dataset: {},
      textContent: "",
      innerHTML: "",
      classList: {
        add(...names) {
          names.forEach(n => classes.add(n));
        },
        remove(...names) {
          names.forEach(n => classes.delete(n));
        },
        contains: n => classes.has(n),
        toggle(n, force) {
          const next = force === undefined ? !classes.has(n) : !!force;
          next ? classes.add(n) : classes.delete(n);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      focus() {
        el._focused = (el._focused || 0) + 1;
      },
      blur() {},
      contains(target) {
        if (!target) return false;
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (sel === "[hidden]" && cur.hidden) return cur;
          if (sel === "[inert]" && cur.inert) return cur;
          if (sel === ".conversation" && cur.classList.contains("conversation")) return cur;
          if (sel === ".conversation-header" && cur.classList.contains("conversation-header")) return cur;
          if (sel === ".related-session-view" && cur.classList.contains("related-session-view")) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect: () => ({ left: 20, top: 20, right: 320, bottom: 52, width: 300, height: 32 }),
      getClientRects: () => [{ width: 300, height: 32 }],
      get childElementCount() {
        return el.children.length;
      },
      querySelector(sel) {
        if (sel === ":scope > .main-navigation") return el.children.find(c => c.classList.contains("main-navigation")) || null;
        return el.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const child of node.children || []) {
            if (sel.includes(".session-related-menu-group-header") && child.classList.contains("session-related-menu-group-header"))
              out.push(child);
            else if (sel.includes(".session-related-menu-status") && child.classList.contains("session-related-menu-status"))
              out.push(child);
            else if (sel.includes("button:not(:disabled)") && child.tagName === "BUTTON" && !child.disabled) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === "object") {
            if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(c => c !== n);
            n.parentElement = el;
            el.children.push(n);
          }
        }
      },
      insertBefore(n, ref) {
        if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(c => c !== n);
        n.parentElement = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, n);
        else el.children.push(n);
      },
      removeChild(n) {
        el.children = el.children.filter(c => c !== n);
        if (n) n.parentElement = null;
      },
      replaceChildren(...nodes) {
        el.children.forEach(c => {
          if (c) c.parentElement = null;
        });
        el.children = [];
        el.append(...nodes);
      },
      remove() {
        if (el.parentElement) {
          el.parentElement.children = el.parentElement.children.filter(c => c !== el);
          el.parentElement = null;
        }
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
    };
    return el;
  };

  // 1) mountMobileTaskView：锁定工作区排除 .workspace-reader、锁定 .main-navigation、区分被动销毁与主动返回焦点恢复
  const shell = makeNode("div", "remote-shell");
  const mainNav = makeNode("nav", "main-navigation");
  const workspace = makeNode("div", "workspace");
  const conv = makeNode("main", "conversation");
  const reader = makeNode("aside", "workspace-reader");
  reader.inert = true;
  workspace.append(conv, reader);
  shell.append(mainNav, workspace);
  const overlays = [],
    closeEvents = [];
  const taskLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element: (tag, cls, text = "") => Object.assign(makeNode(tag, cls), { textContent: text }),
        button: (text, label, onClick, className) => {
          const btn = Object.assign(makeNode("button", className), { textContent: text });
          if (label) btn.setAttribute("aria-label", label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
      "ui/button.js": {
        createButton: ({ label, className, onClick }) => {
          const btn = Object.assign(makeNode("button", className), { textContent: label });
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
        setButtonLabel: (btn, label) => {
          if (btn) btn.textContent = label;
        },
        setButtonLoading() {},
      },
      "ui/icons.js": { icon: () => makeNode("span", "ui-icon") },
      "ui/clipboard.js": { copyText: async () => {} },
      "format.js": {
        formatDateTime: () => "",
        formatDurationMs: () => "0s",
        formatResponsiveDateTimeParts: () => ({ full: "", short: "" }),
      },
    },
    globals: {
      document: { createElement: tag => makeNode(tag), addEventListener() {}, removeEventListener() {} },
      window: { addEventListener() {}, removeEventListener() {} },
      history: {
        state: {},
        pushState(s) {
          this.state = s;
        },
        back() {},
      },
    },
  });
  const releaseTaskLoader = trackLoader(taskLoader);
  const taskCtx = await taskLoader.importModule("task-views.js");
  const mobileTask = taskCtx.mountMobileTaskView(workspace, {
    getContext: () => ({ threadId: "t-1", connected: true }),
    read: async () => ({ items: [] }),
    describeTask: describeTaskObject,
    buildTaskActions: buildTaskActionDescriptors,
    onOverlayChange: active => overlays.push(active),
    onClose: detail => closeEvents.push(detail),
  });
  assert.deepEqual(overlays, [true], "打开移动端后台任务整页时须通知 onOverlayChange(true)");
  assert.equal(conv.inert, true);
  assert.equal(mainNav.inert, true, "移动端后台任务整页须锁定同级 .main-navigation");
  reader.inert = false;
  mobileTask.dispose();
  assert.deepEqual(overlays, [true, false]);
  assert.equal(closeEvents[0]?.restoreFocus, false, "被动 dispose 不得恢复主会话按钮焦点");
  assert.equal(conv.inert, false);
  assert.equal(mainNav.inert, false);
  assert.equal(reader.inert, false, "移动端后台任务销毁不得把 .workspace-reader 回写为旧 inert=true");
  const mobileTask2 = taskCtx.mountMobileTaskView(workspace, {
    getContext: () => ({ threadId: "t-1", connected: true }),
    read: async () => ({ items: [] }),
    describeTask: describeTaskObject,
    buildTaskActions: buildTaskActionDescriptors,
    onOverlayChange: active => overlays.push(active),
    onClose: detail => closeEvents.push(detail),
  });
  mobileTask2.back();
  assert.equal(closeEvents[1]?.restoreFocus, true, "用户主动返回关闭后台任务页应允许恢复焦点");
  releaseTaskLoader();

  // 2) capabilities.js subagentsEnabled(id)：显式传跨后端 id 时严格按目标后端与同授权能力缓存判定
  const capState = { selectedId: "codex-main", creating: false, thread: { id: "codex-main", backend: "codex" } };
  const capCache = new Map();
  const capSession = { device: { id: "dev-1", createdAtMs: 100 }, capabilities: { serviceSubagents: true, serviceSideThreads: true } };
  const capLoader = createHarnessModuleLoader({
    mocks: {
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        getSubscribedConversationPanes: () => [],
        readMainSessionState: () => capState,
      },
      "core/state.js": {
        getConnected: () => true,
        session: capSession,
        getTransportConnected: () => true,
      },
      "features/composer/creation-state.js": { creationBackend: "codex" },
      "features/session/related-state.js": {
        relatedNavigationOwner: "own-1",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        syncRelatedMenuCapabilities() {},
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: capCache,
      },
    },
  });
  const releaseCapLoader = trackLoader(capLoader);
  const capCtx = { ...(await capLoader.importModule("features/session/capabilities.js")), session: capSession };
  const agyId = "antigravity-11111111-2222-3333-4444-555555555555";
  const claudeId = "claude-11111111-2222-3333-4444-555555555555";
  const scopeKey = JSON.stringify([capCtx.privateInputScope(capCtx.session), agyId]);
  assert.equal(capCtx.subagentsEnabled(), true, "当前 Codex 会话走 serviceSubagents");
  assert.equal(capCtx.subagentsEnabled(agyId), false, "Codex 活跃态下传 AGY id 不得误走 Codex serviceSubagents");
  capCache.set(scopeKey, true);
  assert.equal(capCtx.subagentsEnabled(agyId), true, "AGY id 命中同授权能力缓存应返回 true");
  assert.equal(capCtx.subagentsEnabled(claudeId), false, "未缓存的 Claude id 应返回 false");
  assert.equal(capCtx.subagentsEnabled(null), false, "显式传 null 不得静默回退 selectedId");
  capState.selectedId = agyId;
  capState.thread = null;
  assert.equal(capCtx.subagentsEnabled("codex-other"), true, "AGY 活跃态下显式传 Codex id 应按 Codex serviceSubagents 返回 true");
  capState.creating = true;
  assert.equal(capCtx.subagentsEnabled(), false, "新建会话态无参查询应返回 false");

  // 3) session-menu.js 运行时行为：keepPendingSubagents 暂停刷新防假空覆写 + 四分支恢复/退出 + visibilitychange 覆盖守卫
  const docListeners = new Map(),
    winListeners = new Map();
  let intervalCb = null,
    rafCount = 0;
  const menuBody = makeNode("body");
  const menuTrigger = makeNode("button", "session-tools-trigger");
  const menuConv = makeNode("main", "conversation");
  const menuHeader = makeNode("header", "conversation-header");
  menuHeader.append(menuTrigger);
  menuConv.append(menuHeader);
  menuBody.append(menuConv);
  let menuCtxState = {
    deviceId: "dev-1",
    cacheScope: "scope-1",
    threadId: agyId,
    readOnly: false,
    connected: true,
    subagentsEnabled: true,
    subagentsPending: false,
    sideThreadsEnabled: false,
    relatedScope: "dev-1:1",
    sideThreadView: false,
    taskRecordsAvailable: true,
    createPending: false,
  };
  let loadCalls = 0;
  const menuDocument = {
    hidden: false,
    activeElement: null,
    body: menuBody,
    createElement: tag => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const menuWindow = {
    innerWidth: 390,
    innerHeight: 844,
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: () => ++rafCount,
    cancelAnimationFrame() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  const menuLoader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 12 },
      "ui/icons.js": { icon: () => makeNode("span", "ui-icon") },
      "format.js": { formatDurationMs: () => "1s" },
      "session-status.js": {
        normalizeSessionStatus: () => null,
        sessionStatusPresentation: () => ({ state: "idle", label: "" }),
      },
      "background-tasks.js": {
        backgroundTaskCount: () => 0,
        normalizeBackgroundTasks: () => [],
        updateSessionMenuAria() {},
      },
    },
    globals: {
      document: menuDocument,
      window: menuWindow,
      matchMedia: menuWindow.matchMedia,
      requestAnimationFrame: menuWindow.requestAnimationFrame,
      cancelAnimationFrame: menuWindow.cancelAnimationFrame,
      setInterval: fn => {
        intervalCb = fn;
        return 1;
      },
      clearInterval: () => {
        intervalCb = null;
      },
      performance: { now: () => 1000 },
    },
  });
  releaseCapLoader();
  const releaseMenuLoader = trackLoader(menuLoader);
  const menuVm = await menuLoader.importModule("session-menu.js");
  const menuApi = menuVm.mountSessionMenu({
    trigger: menuTrigger,
    getContext: () => ({ ...menuCtxState }),
    getBackgroundTasks: () => ({ scope: "", connected: true, items: [], summary: "" }),
    load: async tid => {
      loadCalls += 1;
      return {
        ok: true,
        threadId: tid,
        subagents: [{ id: "sub-run-1", name: "运行中子代理", status: "active", elapsedMs: 1000 }],
        completedSubagents: [],
        completedSubagentCount: 0,
        subagentsComplete: true,
        sideThreads: [],
        sideThreadsComplete: true,
        canCreateSideThread: false,
      };
    },
    renderSubagentIcon: () => makeNode("span", "subagent-icon"),
    openChanges() {},
    openFiles() {},
    openBrowser() {},
    openSubagent() {},
    openSubagents() {},
    createSideThread() {},
    openSideThread() {},
    closeSideThread() {},
    renameSideThread() {},
    onData() {},
    onError() {},
  });
  await menuApi.open({ focus: false });
  assert.equal(loadCalls, 1, "首次打开应拉取一次关联列表");
  // 进入 rebind 暂态：subagentsEnabled=false + subagentsPending=true，必须保住原列表且 0 次触发 load()
  menuCtxState = { ...menuCtxState, subagentsEnabled: false, subagentsPending: true };
  menuApi.invalidate(agyId);
  menuApi.updateContext();
  await menuApi.refresh();
  intervalCb?.();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loadCalls, 1, "keepPendingSubagents 生效期间 updateContext/refresh/ticker 均不得调用 load()");
  const layerNode = menuBody.children.find(c => c.classList.contains("session-related-menu-layer"));
  assert.equal(
    layerNode.querySelectorAll("button:not(:disabled)").some(b => b.dataset.menuKey === "subagent:sub-run-1"),
    true,
    "pending 期间原子智能体列表按钮必须保持在场不清空",
  );
  // 退出 pending 且后端确认 true -> 恢复正常拉取
  menuCtxState = { ...menuCtxState, subagentsEnabled: true, subagentsPending: false };
  menuApi.updateContext();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loadCalls, 2, "退出 pending 并确认 subagentsEnabled=true 后应立即恢复拉取");
  // covered 态下收到 visibilitychange 切回前台，不得恢复位置跟踪
  menuApi.setCovered(true);
  const rafBeforeVis = rafCount;
  menuDocument.hidden = false;
  for (const fn of docListeners.get("visibilitychange") || []) fn();
  assert.equal(rafCount, rafBeforeVis, "covered 冻结期间切回前台不得启动位置跟踪");
  menuApi.setCovered(false);
  // 退出 pending 且后端确认 false（或失败）-> 正确切回禁用态
  menuCtxState = { ...menuCtxState, subagentsEnabled: false, subagentsPending: false };
  menuApi.updateContext();
  assert.equal(
    layerNode.querySelectorAll("button:not(:disabled)").some(b => b.dataset.menuKey === "subagent:sub-run-1"),
    false,
    "确认 subagentsEnabled=false 后应退出保留态",
  );
  menuApi.dispose();
  releaseMenuLoader();

  // 4) subagent-views.js：handlePopState 同事件去重 + canResume()===false 桌面隔离行为测试
  const subWinListeners = new Map();
  let canResumeFlag = true;
  let subOverlayCalls = [];
  const subWorkspace = makeNode("div", "workspace");
  const subConv = makeNode("main", "conversation");
  subWorkspace.append(subConv);
  const subHistory = {
    state: {},
    pushState(s) {
      this.state = s;
    },
    replaceState(s) {
      this.state = s;
    },
    back() {},
  };
  const subLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element: (tag, cls, text = "") => Object.assign(makeNode(tag, cls), { textContent: text }),
      },
      "ui/button.js": {
        createButton: ({ label, className, onClick }) => {
          const btn = Object.assign(makeNode("button", className), { textContent: label });
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
      "ui/icons.js": { icon: () => makeNode("span", "ui-icon") },
      "format.js": { formatDurationMs: () => "0s" },
    },
    globals: {
      location: { hash: "#thread=parent-1", href: "http://127.0.0.1/#thread=parent-1" },
      history: subHistory,
      document: {
        createElement: tag => makeNode(tag),
        activeElement: null,
        hidden: false,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        addEventListener(type, fn, cap) {
          if (!subWinListeners.has(type)) subWinListeners.set(type, []);
          subWinListeners.get(type).push({ fn, cap: !!cap });
        },
        removeEventListener(type, fn) {
          if (subWinListeners.has(type))
            subWinListeners.set(
              type,
              subWinListeners.get(type).filter(x => x.fn !== fn),
            );
        },
      },
    },
  });
  trackLoader(subLoader);
  const subVm = await subLoader.importModule("subagent-views.js");
  let subCtx = { threadId: "parent-1", connected: true, subagentsEnabled: true };
  let openPromiseResolve = null;
  const subMobile = subVm.mountMobileSubagentsView(subWorkspace, {
    getContext: () => ({ ...subCtx }),
    read: async () => ({
      ok: true,
      threadId: "parent-1",
      subagents: [],
      completedSubagents: [{ id: "sub-1", name: "子代理1", status: "completed" }],
      completedSubagentCount: 1,
      subagentsComplete: true,
    }),
    getCachedSnapshot: () => ({
      data: {
        ok: true,
        threadId: "parent-1",
        subagents: [],
        completedSubagents: [{ id: "sub-1", name: "子代理1", status: "completed" }],
        completedSubagentCount: 1,
        subagentsComplete: true,
      },
      loadedAtMs: Date.now(),
    }),
    canResume: () => canResumeFlag,
    openSubagent: () =>
      new Promise(r => {
        openPromiseResolve = r;
      }),
    onOverlayChange: (active, opts) => subOverlayCalls.push({ active, notify: opts?.notify !== false }),
  });
  const listRouteState = { ...subHistory.state };
  // 点击行挂起进入 H2，再以同一 popEvent 对象依次调用 handlePopState + window 监听器验证严格去重
  const firstRow = subWorkspace.children[1].querySelectorAll("button:not(:disabled)").find(b => b.dataset.subagentId === "sub-1");
  firstRow.dispatch("click");
  subCtx = { threadId: "sub-1", connected: true, subagentsEnabled: true, relatedViewKind: "subagent", relatedParentThreadId: "parent-1" };
  openPromiseResolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subMobile.isSuspended(), true);
  const overlayCountBeforeDedup = subOverlayCalls.length;
  const samePopEvent = { state: listRouteState };
  subMobile.handlePopState(samePopEvent);
  for (const { fn } of subWinListeners.get("popstate") || []) fn(samePopEvent);
  assert.equal(subMobile.isSuspended(), false, "handlePopState 应恢复列表页");
  assert.equal(subOverlayCalls.length, overlayCountBeforeDedup + 1, "同一 popstate 事件对象只允许消费一次");
  // 模拟返回 H1 后主会话恢复到 parent-1，再次进入 H2 后切到桌面态（canResume=false）返回：必须直接销毁而不恢复显形/锁工作区
  subCtx = { threadId: "parent-1", connected: true, subagentsEnabled: true };
  firstRow.dispatch("click");
  subCtx = { threadId: "sub-1", connected: true, subagentsEnabled: true, relatedViewKind: "subagent", relatedParentThreadId: "parent-1" };
  openPromiseResolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subMobile.isSuspended(), true);
  canResumeFlag = false;
  subMobile.handlePopState({ state: listRouteState });
  assert.equal(subConv.inert, false, "桌面态 canResume=false 返回时不得瞬时锁定底层对话区");
  assert.equal(subWorkspace.children.length, 1, "桌面态 canResume=false 返回时应直接销毁移动端列表页");

  // 5) 关键全链路协同顺序与防回流行为回归（全部走真实 ESM 模块执行，零源码正则）

  // 5a) selection.js：selectThread 必须先落位 relatedSessionView、同步覆盖布局、更新 sessionTools、写入历史路由，再调 setConnection
  {
    const order = [];
    const selNodes = new Map();
    const getNode = sel => {
      if (!selNodes.has(sel)) selNodes.set(sel, makeBehaviorNode("div"));
      return selNodes.get(sel);
    };
    const selHistory = {
      state: {},
      pushState(s, _t, url) {
        this.state = s;
        if (String(url || "").includes("#thread=sub-order")) order.push("syncThreadHash");
      },
      replaceState(s, _t, url) {
        this.state = s;
        if (String(url || "").includes("#thread=sub-order")) order.push("syncThreadHash");
      },
      back() {},
    };
    const selLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: sel => getNode(sel),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: sel => getNode(sel),
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        matchMedia: () => ({ matches: true }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        EventSource: { OPEN: 1 },
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: selHistory,
        location: {
          href: "http://127.0.0.1/#thread=parent-order",
          hash: "#thread=parent-order",
          origin: "http://127.0.0.1",
          pathname: "/",
          search: "",
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(selLoader);
    const selActions = await selLoader.importModule("core/actions.js");
    selActions.registerActions(Object.fromEntries(selActions.ACTION_NAMES.map(name => [name, async () => {}])));
    selActions.registerActions({
      updateComposer: () => {
        order.push("setConnection");
      },
    });
    const selState = await selLoader.importModule("core/state.js");
    const selSession = { device: { id: "dev-1", createdAtMs: 1 }, capabilities: { serviceSubagents: true } };
    selState.setSession(selSession);
    selState.setConnected(true);
    const selCap = await selLoader.importModule("features/session/capabilities.js");
    const selPaneReg = await selLoader.importModule("core/pane-registry.js");
    const paneState = {
      threadId: "parent-order",
      creating: false,
      thread: { id: "parent-order", backend: "codex" },
      bindingToken: "tok-1",
      bindingEpoch: 1,
      historyInitialized: true,
      historyLoading: false,
      turns: new Map(),
    };
    const mainPaneMock = new Proxy(
      {
        id: "main",
        mode: "main",
        disposed: false,
        state: paneState,
        get threadId() {
          return paneState.threadId;
        },
        refs: {
          messages: makeBehaviorNode("div"),
          composerArea: makeBehaviorNode("div"),
          prompt: makeBehaviorNode("div"),
          goalArea: makeBehaviorNode("div"),
        },
        rebind({ threadId }) {
          paneState.threadId = threadId;
          paneState.bindingEpoch += 1;
          return { bindingEpoch: paneState.bindingEpoch, bindingToken: "tok-2", threadId };
        },
        reloadThread: async () => ({}),
        loadThreadAndHistory: async () => {},
        dispose() {},
      },
      {
        get(t, p) {
          return p in t ? t[p] : () => {};
        },
      },
    );
    selPaneReg.registerMainConversationPane(mainPaneMock);
    const selRelatedState = await selLoader.importModule("features/session/related-state.js");
    const selShellState = await selLoader.importModule("features/shell-state.js");
    selShellState.setSyncRelatedSidebarLayout(() => {
      assert.equal(selRelatedState.relatedSessionView?.threadId, "sub-order", "同步覆盖布局时 relatedSessionView 必须已先落位");
      order.push("syncRelatedSessionLayout");
    });
    selShellState.setSessionTools({
      updateContext() {
        order.push("sessionTools.updateContext");
      },
      hideMobileOverlays() {},
    });
    const selMod = await selLoader.importModule("features/conversation/selection.js");
    await selMod.selectThread("sub-order", {
      relatedView: {
        scope: selCap.privateInputScope(selSession),
        kind: "subagent",
        threadId: "sub-order",
        parentThreadId: "parent-order",
        openedFromThreadId: "parent-order",
      },
    });
    const iLayout = order.indexOf("syncRelatedSessionLayout");
    const iTools = order.indexOf("sessionTools.updateContext");
    const iHash = order.indexOf("syncThreadHash");
    const iConn = order.indexOf("setConnection");
    assert.ok(
      iLayout >= 0 && iTools > iLayout && iHash > iTools && iConn > iHash,
      `UI-007/UI-008：selectThread 调用序须满足 setRelatedSessionView->syncRelatedSessionLayout->sessionTools.updateContext->syncThreadHash->setConnection，实际序：${order.join(" -> ")}`,
    );
  }

  // 5b) page-lifecycle.js：popstate 必须在 selectThread 前先驱动 sessionTools.preparePopState(event)
  {
    const order = [];
    const plWinListeners = new Map();
    const plLocation = { href: "http://127.0.0.1/#thread=t-pop-next", hash: "#thread=t-pop-next" };
    const plLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          addEventListener(type, fn) {
            if (!plWinListeners.has(type)) plWinListeners.set(type, []);
            plWinListeners.get(type).push(fn);
          },
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: { state: {}, pushState() {}, replaceState() {}, back() {} },
        location: plLocation,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(plLoader);
    const plActions = await plLoader.importModule("core/actions.js");
    plActions.registerActions(Object.fromEntries(plActions.ACTION_NAMES.map(name => [name, async () => {}])));
    plActions.registerActions({
      selectThread: async id => {
        order.push(`selectThread:${id}`);
      },
    });
    const plState = await plLoader.importModule("core/state.js");
    plState.setSession({ device: { id: "dev-1", createdAtMs: 1 }, capabilities: {} });
    const plPaneReg = await plLoader.importModule("core/pane-registry.js");
    plPaneReg.registerMainConversationPane({
      id: "main",
      mode: "main",
      state: { threadId: "t-old", creating: false },
      refs: {},
      dispose() {},
    });
    const plShellState = await plLoader.importModule("features/shell-state.js");
    plShellState.setSessionTools({
      preparePopState: ev => {
        order.push(`preparePopState:${ev.tag}`);
      },
    });
    const plMod = await plLoader.importModule("features/session/page-lifecycle.js");
    plMod.installPageLifecycle();
    for (const fn of plWinListeners.get("popstate") || []) fn({ tag: "ev-1", state: {} });
    assert.deepEqual(
      order.slice(0, 2),
      ["preparePopState:ev-1", "selectThread:t-pop-next"],
      "UI-008：page-lifecycle.js 的 popstate 必须在 selectThread 前先驱动 sessionTools.preparePopState(event)",
    );
  }

  // 5c) global-input.js：挂起垫底中的移动端子智能体列表不得拦截详情页原生返回键，非挂起可见工具屏须拦截
  {
    let returnCalls = 0;
    const giWinListeners = new Map();
    const giRoot = makeBehaviorNode("body");
    const screenNode = makeBehaviorNode("section", "session-tools-screen session-tools-visible subagents-mobile-suspended");
    giRoot.append(screenNode);
    const giLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: giRoot,
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: sel => giRoot.querySelector(sel),
          querySelectorAll: sel => giRoot.querySelectorAll(sel),
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          addEventListener(type, fn) {
            if (!giWinListeners.has(type)) giWinListeners.set(type, []);
            giWinListeners.get(type).push(fn);
          },
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        matchMedia: () => ({ matches: true }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: { state: {}, pushState() {}, replaceState() {}, back() {} },
        location: { href: "http://127.0.0.1/#thread=sub-1", hash: "#thread=sub-1", origin: "http://127.0.0.1", pathname: "/", search: "" },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(giLoader);
    const giActions = await giLoader.importModule("core/actions.js");
    giActions.registerActions(Object.fromEntries(giActions.ACTION_NAMES.map(name => [name, async () => {}])));
    giActions.registerActions({
      selectThread: async id => {
        if (id === "parent-1") returnCalls += 1;
      },
    });
    const giState = await giLoader.importModule("core/state.js");
    const giSession = { device: { id: "dev-1", createdAtMs: 1 }, capabilities: {} };
    giState.setSession(giSession);
    const giCap = await giLoader.importModule("features/session/capabilities.js");
    const giPaneReg = await giLoader.importModule("core/pane-registry.js");
    giPaneReg.registerMainConversationPane({
      id: "main",
      mode: "main",
      disposed: false,
      state: { threadId: "sub-1", creating: false },
      refs: {},
      dispose() {},
    });
    const giRelatedState = await giLoader.importModule("features/session/related-state.js");
    giRelatedState.setRelatedSessionView({
      scope: giCap.privateInputScope(giSession),
      kind: "subagent",
      threadId: "sub-1",
      parentThreadId: "parent-1",
      openedFromThreadId: "parent-1",
    });
    const giMod = await giLoader.importModule("features/global-input.js");
    giMod.installBackNavigationHandlers();
    const fireNativeBack = async () => {
      const ev = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      for (const fn of giWinListeners.get("elves-native-back") || []) fn(ev);
      await new Promise(resolve => setImmediate(resolve));
      return ev;
    };
    const evSuspended = await fireNativeBack();
    assert.equal(evSuspended.defaultPrevented, true);
    assert.equal(returnCalls, 1, "挂起垫底态 .subagents-mobile-suspended 不得拦截子代理详情原生返回键");
    screenNode.classList.remove("subagents-mobile-suspended");
    const evVisible = await fireNativeBack();
    assert.equal(evVisible.defaultPrevented, false);
    assert.equal(returnCalls, 1, "真实覆盖中的非挂起可见工具屏应拦截返回键，不得穿透退出子代理详情");
  }

  // 5d) quotes/toolbar.js：挂起垫底中的移动端子智能体列表不得误触发移动端全屏引用返回条
  {
    const qtBody = makeBehaviorNode("body");
    const qtScreen = makeBehaviorNode("section", "session-tools-screen subagents-mobile-suspended");
    qtBody.append(qtScreen);
    const qtLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: qtBody,
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          getElementById: () => null,
          querySelector: sel => qtBody.querySelector(sel),
          querySelectorAll: sel => qtBody.querySelectorAll(sel),
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        matchMedia: () => ({ matches: true }),
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: { state: {}, pushState() {}, replaceState() {}, back() {} },
        location: { href: "http://127.0.0.1/", hash: "" },
      },
    });
    trackLoader(qtLoader);
    const qtMod = await qtLoader.importModule("features/quotes/toolbar.js");
    const targetPane = { disposed: false, composer: { state: { quotedReferences: [{ id: "q1" }], selectedInlineQuotes: [] } } };
    qtMod.syncMobileQuoteDock(targetPane);
    const dockWhileSuspended = qtBody.querySelector(".quote-mobile-dock");
    assert.ok(
      !dockWhileSuspended || dockWhileSuspended.hidden === true,
      "挂起垫底态 .subagents-mobile-suspended 不得误触发移动端全屏引用返回条",
    );
    qtScreen.classList.remove("subagents-mobile-suspended");
    qtMod.syncMobileQuoteDock(targetPane);
    const dockWhileActive = qtBody.querySelector(".quote-mobile-dock");
    assert.ok(dockWhileActive && dockWhileActive.hidden === false, "真实覆盖中的非挂起全屏工具页应正常展示移动端全屏引用返回条");
  }

  // 5e) session-menu.js：外部点击守卫忽略挂起垫底的 .subagents-mobile-suspended，仅在非挂起可见工具屏覆盖时阻断关闭
  {
    const smWinListeners = new Map();
    const smBody = makeBehaviorNode("body");
    const smConv = makeBehaviorNode("main", "conversation");
    const smHeader = makeBehaviorNode("header", "conversation-header");
    const smTrigger = makeBehaviorNode("button", "session-tools-trigger");
    const smMessages = makeBehaviorNode("div", "messages");
    smHeader.append(smTrigger);
    smConv.append(smHeader, smMessages);
    const smSuspendedScreen = makeBehaviorNode("section", "session-tools-screen subagents-mobile-suspended");
    smBody.append(smConv, smSuspendedScreen);
    const smLoader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/position.js": { menuHorizontalLeft: () => 12 },
        "ui/icons.js": { icon: () => makeBehaviorNode("span", "ui-icon") },
        "format.js": { formatDurationMs: () => "1s" },
        "session-status.js": {
          normalizeSessionStatus: () => null,
          sessionStatusPresentation: () => ({ state: "idle", label: "" }),
        },
        "background-tasks.js": {
          backgroundTaskCount: () => 0,
          normalizeBackgroundTasks: () => [],
          updateSessionMenuAria() {},
        },
      },
      globals: {
        document: {
          hidden: false,
          activeElement: null,
          body: smBody,
          createElement: tag => makeBehaviorNode(tag),
          querySelector: sel => smBody.querySelector(sel),
          querySelectorAll: sel => smBody.querySelectorAll(sel),
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerWidth: 390,
          innerHeight: 844,
          matchMedia: () => ({ matches: true }),
          requestAnimationFrame: () => 1,
          cancelAnimationFrame() {},
          addEventListener(type, fn) {
            if (!smWinListeners.has(type)) smWinListeners.set(type, new Set());
            smWinListeners.get(type).add(fn);
          },
          removeEventListener(type, fn) {
            smWinListeners.get(type)?.delete(fn);
          },
        },
        matchMedia: () => ({ matches: true }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        setInterval: () => 1,
        clearInterval() {},
        performance: { now: () => 1000 },
      },
    });
    trackLoader(smLoader);
    const smMod = await smLoader.importModule("session-menu.js");
    const smApi = smMod.mountSessionMenu({
      trigger: smTrigger,
      getContext: () => ({
        deviceId: "dev-1",
        cacheScope: "s-1",
        threadId: "t-1",
        readOnly: false,
        connected: true,
        subagentsEnabled: false,
        sideThreadsEnabled: false,
        relatedScope: "dev-1:1",
        sideThreadView: false,
        taskRecordsAvailable: true,
        createPending: false,
      }),
      getBackgroundTasks: () => ({ scope: "", connected: true, items: [], summary: "" }),
      load: async tid => ({
        ok: true,
        threadId: tid,
        subagents: [],
        completedSubagents: [],
        completedSubagentCount: 0,
        subagentsComplete: true,
        sideThreads: [],
        sideThreadsComplete: true,
        canCreateSideThread: false,
      }),
      renderSubagentIcon: () => makeBehaviorNode("span"),
      openChanges() {},
      openFiles() {},
      openBrowser() {},
      openSubagent() {},
      openSubagents() {},
      createSideThread() {},
      openSideThread() {},
      closeSideThread() {},
      renameSideThread() {},
      onData() {},
      onError() {},
    });
    const tapOutside = () => {
      for (const fn of smWinListeners.get("pointerdown") || [])
        fn({ type: "pointerdown", isPrimary: true, button: 0, pointerId: 1, clientX: 20, clientY: 200, target: smMessages });
      for (const fn of smWinListeners.get("pointerup") || [])
        fn({ type: "pointerup", isPrimary: true, button: 0, pointerId: 1, clientX: 20, clientY: 200, target: smMessages });
    };
    await smApi.open({ focus: false });
    assert.equal(smApi.isOpen(), true);
    tapOutside();
    assert.equal(smApi.isOpen(), false, "仅有挂起垫底态 .subagents-mobile-suspended 时外部轻点应正常关闭会话菜单");
    smSuspendedScreen.classList.remove("subagents-mobile-suspended");
    await smApi.open({ focus: false });
    assert.equal(smApi.isOpen(), true);
    tapOutside();
    assert.equal(smApi.isOpen(), true, "存在非挂起全屏工具页覆盖时外部点击不得关闭下层会话菜单");
    smApi.dispose();
  }

  // 5f) features/shell.js：sessionMenu.getContext 须同时为 subagent 与 side 关联视图保留父会话 threadId
  {
    const shellProbe = await mountShellWiringProbe();
    shellProbe.mainPaneState.selectedId = "sub-view-1";
    shellProbe.relatedStateMod.setRelatedSessionView({
      kind: "subagent",
      threadId: "sub-view-1",
      openedFromThreadId: "parent-from",
      parentThreadId: "parent-raw",
    });
    assert.equal(
      shellProbe.sessionMenuOpts.getContext().threadId,
      "parent-from",
      "UI-007：subagent 关联视图下 sessionMenu.getContext 须优先保留 openedFromThreadId",
    );
    shellProbe.relatedStateMod.setRelatedSessionView({
      kind: "side",
      threadId: "side-view-1",
      parentThreadId: "parent-side",
    });
    assert.equal(
      shellProbe.sessionMenuOpts.getContext().threadId,
      "parent-side",
      "UI-007：side 关联视图下 sessionMenu.getContext 须保留 parentThreadId",
    );
  }

  // 5g) features/conversation/history.js：onThreadReadError 须同步通知 sessionTools 与 sessionMenu 退出 subagentsPending
  {
    let toolsCtxUpdated = 0,
      menuCtxUpdated = 0;
    const histLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          matchMedia: () => ({ matches: false }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: { state: {}, pushState() {}, replaceState() {}, back() {} },
        location: { href: "http://127.0.0.1/", hash: "" },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(histLoader);
    const histShellState = await histLoader.importModule("features/shell-state.js");
    histShellState.setSessionTools({
      updateContext() {
        toolsCtxUpdated += 1;
      },
    });
    histShellState.setSessionMenu({
      updateContext() {
        menuCtxUpdated += 1;
      },
    });
    const histMod = await histLoader.importModule("features/conversation/history.js");
    const callbacks = histMod.createMainSessionPanelCallbacks();
    callbacks.onThreadReadError("t-err", new Error("network error"), { initialSelection: false });
    assert.equal(toolsCtxUpdated, 1, "onThreadReadError 须通知 sessionTools.updateContext()");
    assert.equal(menuCtxUpdated, 1, "onThreadReadError 须通知 sessionMenu.updateContext() 退出 subagentsPending");
  }

  // 5h) features/session/thread-display.js：capabilities 对象不再包含布尔 subagents 时须清除旧能力缓存
  {
    const tdLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          matchMedia: () => ({ matches: false }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: { state: {}, pushState() {}, replaceState() {}, back() {} },
        location: { href: "http://127.0.0.1/", hash: "" },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(tdLoader);
    const tdState = await tdLoader.importModule("core/state.js");
    tdState.setSession({ device: { id: "dev-1", createdAtMs: 1 }, capabilities: {} });
    const tdRelatedState = await tdLoader.importModule("features/session/related-state.js");
    const tdMod = await tdLoader.importModule("features/session/thread-display.js");
    tdMod.rememberThreadDisplay({ id: "agy-cap-1", capabilities: { subagents: true } }, { persist: false });
    assert.equal(tdRelatedState.threadSubagentCapabilities.size, 1);
    tdMod.rememberThreadDisplay({ id: "agy-cap-1", capabilities: {} }, { persist: false });
    assert.equal(tdRelatedState.threadSubagentCapabilities.size, 0, "capabilities 对象不再包含布尔 subagents 时须清除旧能力缓存");
  }

  // 5i) features/session/related.js：clearMissingThreadSelection 清理顺序 + returnToParentSession H3 嵌套路由直返父会话
  {
    const order = [];
    let backCalls = 0;
    let hideOverlaysCalls = 0;
    const selectCalls = [];
    const relHistory = {
      state: {},
      pushState(s) {
        this.state = s;
      },
      replaceState(s) {
        this.state = s;
      },
      back() {
        backCalls += 1;
      },
    };
    const relLoader = createHarnessModuleLoader({
      mocks: {
        "ui/notice.js": { notice() {}, syncNoticeOwner() {}, hideNotice() {} },
        "ui/dom.js": {
          $: () => makeBehaviorNode("div"),
          element: (tag, cls, text = "") => Object.assign(makeBehaviorNode(tag, cls), { textContent: text }),
          button: (text, label, onClick, cls) => Object.assign(makeBehaviorNode("button", cls), { textContent: text, onclick: onClick }),
        },
      },
      globals: {
        document: {
          hidden: false,
          body: makeBehaviorNode("body"),
          head: makeBehaviorNode("head"),
          documentElement: makeBehaviorNode("html"),
          activeElement: null,
          createElement: tag => makeBehaviorNode(tag),
          createElementNS: (_ns, tag) => makeBehaviorNode(tag),
          createTextNode: text => ({ textContent: String(text ?? "") }),
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          matchMedia: () => ({ matches: true }),
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        },
        CustomEvent: class {
          constructor(type, init) {
            this.type = type;
            this.detail = init?.detail;
          }
        },
        history: relHistory,
        location: {
          href: "http://127.0.0.1/#thread=miss-1",
          hash: "#thread=miss-1",
          origin: "http://127.0.0.1",
          pathname: "/",
          search: "",
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
    });
    trackLoader(relLoader);
    const relActions = await relLoader.importModule("core/actions.js");
    relActions.registerActions(Object.fromEntries(relActions.ACTION_NAMES.map(name => [name, async () => {}])));
    relActions.registerActions({
      showWelcome: opts => {
        order.push(["showWelcome", opts]);
      },
      selectThread: async (id, opts) => {
        selectCalls.push({ id, opts });
      },
    });
    const relState = await relLoader.importModule("core/state.js");
    const relSession = { device: { id: "dev-1", createdAtMs: 1 }, capabilities: {} };
    relState.setSession(relSession);
    const relCap = await relLoader.importModule("features/session/capabilities.js");
    const relPaneState = { threadId: "miss-1", creating: false, thread: { id: "miss-1" } };
    const relPaneReg = await relLoader.importModule("core/pane-registry.js");
    relPaneReg.registerMainConversationPane({ id: "main", mode: "main", state: relPaneState, refs: {}, dispose() {} });
    const relShellState = await relLoader.importModule("features/shell-state.js");
    relShellState.setSessionTools({
      removeThreadContext: id => {
        order.push(["removeThreadContext", id]);
      },
      hideMobileOverlays: () => {
        hideOverlaysCalls += 1;
      },
    });
    relShellState.setSessionMenu({
      close: () => {
        order.push(["menu.close"]);
      },
      removeThread: id => {
        order.push(["menu.removeThread", id]);
      },
      updateContext() {},
      setCovered() {},
      dispose() {},
    });
    const relRelatedState = await relLoader.importModule("features/session/related-state.js");
    const relMod = await relLoader.importModule("features/session/related.js");

    // 5i-1: 缺失主会话退回欢迎页的精确清理时序
    await relMod.clearMissingThreadSelection("miss-1");
    const keys = order.map(entry => entry[0]);
    const idxClose = keys.indexOf("menu.close");
    const idxRemoveCtx = keys.indexOf("removeThreadContext");
    const idxWelcome = keys.indexOf("showWelcome");
    const idxRemoveThread = keys.indexOf("menu.removeThread");
    assert.ok(
      idxClose >= 0 && idxRemoveCtx > idxClose && idxWelcome > idxRemoveCtx && idxRemoveThread > idxWelcome,
      `缺失主会话退回欢迎页须按 resetRelatedSessions(disposeMenu:false)->removeThreadContext->showWelcome->menu.removeThread 执行，实际序：${keys.join(" -> ")}`,
    );
    assert.deepEqual(order[idxWelcome][1], { startNew: false, clearHash: true });

    // 5i-2: returnToParentSession 检测到 H3 工具覆盖路由时直返父会话，纯 H2 路由走 history.back()
    const h2View = {
      scope: relCap.privateInputScope(relSession),
      kind: "subagent",
      threadId: "sub-h3",
      parentThreadId: "parent-h3",
      openedFromThreadId: "parent-h3",
      owner: relRelatedState.relatedNavigationOwner,
      returnToParent: true,
    };
    relPaneState.threadId = "sub-h3";
    relRelatedState.setRelatedSessionView(h2View);
    relRelatedState.setRelatedBackPending(false);
    relHistory.state = { [relRelatedState.relatedHistoryKey]: h2View, elvesFiles: { kind: "file", path: "a.md" } };
    await relMod.returnToParentSession();
    assert.equal(backCalls, 0, "检测到 H3 嵌套工具路由时不得调 history.back()，防止 relatedBackPending 永久死锁");
    assert.equal(hideOverlaysCalls, 1, "直返父会话前须隐藏移动端工具覆盖层");
    assert.equal(selectCalls.length, 1);
    assert.equal(selectCalls[0].id, "parent-h3");
    assert.deepEqual(selectCalls[0].opts, { closeSidebar: false, relatedView: null, replaceHistory: true });

    // 纯 H2 路由（无嵌套工具键）：正常走 history.back() 并置位 relatedBackPending
    relHistory.state = { [relRelatedState.relatedHistoryKey]: h2View };
    await relMod.returnToParentSession();
    assert.equal(backCalls, 1, "纯 H2 本页路由返回父会话应走 history.back()");
    assert.equal(relRelatedState.relatedBackPending, true);
  }
});

test("手机端统一整页底座 ui/mobile-screen.js：后台任务双层进出动画、子代理列表退出动画、弹入 220ms / 弹出 165ms（75%+150ms 下限）与工作区 inert 持有者锁防互踩", async () => {
  const css = loadHarnessCss();

  // 0) 统一弹出时长公式：round(弹入 * 75%) 且不低于 150ms 兜底最小值
  assert.equal(PANEL_EXIT_RATIO, 0.75);
  assert.equal(PANEL_EXIT_MIN_DURATION_MS, 150);
  assert.equal(MOBILE_SCREEN_ENTER_DURATION_MS, 220);
  assert.equal(MOBILE_SCREEN_EXIT_DURATION_MS, 165);
  assert.equal(computePanelExitDurationMs(220), 165, "手机端 220ms * 75% = 165ms");
  assert.equal(computePanelExitDurationMs(240), 180, "PC 端 240ms * 75% = 180ms");
  assert.equal(computePanelExitDurationMs(201), 151, "201 * 0.75 = 150.75 须四舍五入取整为 151ms");
  assert.equal(computePanelExitDurationMs(180), 150, "180 * 0.75 = 135 低于 150ms 时须触发 150ms 兜底最小值");
  assert.equal(computePanelExitDurationMs(0), 150, "极小值须受 150ms 兜底最小值保护");

  // 1) 样式契约：全站统一引用 @harness-shared-ui:start motion-tokens 中的 --motion-* 单一真源，reduced-motion 覆盖高特异性规则，PC 嵌入容器保持不透明且关闭位移动画
  const motionTokensSheet = css.getSharedUiBlock("motion-tokens");
  assert.ok(motionTokensSheet, "须存在 @harness-shared-ui:start motion-tokens 共享动效区块");
  const motionTokens = motionTokensSheet.getCustomProperties(":root");
  assert.equal(motionTokens.get("--motion-enter-ms"), "220ms", "须在 motion-tokens 中声明全站动效 Token 单一真源");
  assert.equal(motionTokens.get("--motion-exit-ms"), "165ms");
  assert.equal(motionTokens.get("--motion-ease-enter"), "cubic-bezier(0.22,1,0.36,1)");
  assert.equal(motionTokens.get("--motion-ease-exit"), "cubic-bezier(0.4,0,1,1)");
  assert.equal(motionTokens.get("--motion-scale-from"), ".96");
  assert.equal(motionTokens.get("--motion-shift-panel"), "14px");

  const relatedEnterDecls = css.getDeclarations(".workspace.related-session-view > .conversation", { media: null });
  assert.equal(relatedEnterDecls.get("transform-origin"), "right center", "手机端关联会话入场动效须设置右侧缩放锚点");
  assert.equal(
    relatedEnterDecls.get("animation"),
    "related-session-enter var(--motion-enter-ms) var(--motion-ease-enter)",
    "手机端关联会话入场动效须引用 --motion-enter-ms / --motion-ease-enter",
  );
  const relatedExitDecls = css.getDeclarations(".workspace.related-session-view.related-session-exiting > .conversation", { media: null });
  assert.equal(relatedExitDecls.get("transform-origin"), "right center");
  assert.equal(
    relatedExitDecls.get("animation"),
    "related-session-exit var(--motion-exit-ms) var(--motion-ease-exit) forwards",
    "手机端关联会话退场动效须引用 --motion-exit-ms / --motion-ease-exit",
  );

  const relatedEnterFrom = keyframeStepMap(css, "related-session-enter", "from");
  const relatedEnterTo = keyframeStepMap(css, "related-session-enter", "to");
  assert.equal(
    relatedEnterFrom.get("transform"),
    "translate3d(100%,0,0) scale(var(--motion-scale-from))",
    "关联会话/设置页入场关键帧须同步微缩放 0.96->1 与透明度 0->1",
  );
  assert.equal(relatedEnterFrom.get("opacity"), "0");
  assert.equal(relatedEnterTo.get("transform"), "translate3d(0,0,0) scale(1)");
  assert.equal(relatedEnterTo.get("opacity"), "1");

  const relatedExitFrom = keyframeStepMap(css, "related-session-exit", "from");
  const relatedExitTo = keyframeStepMap(css, "related-session-exit", "to");
  assert.equal(
    relatedExitFrom.get("transform"),
    "var(--related-session-exit-from,translate3d(0,0,0) scale(1))",
    "关联会话/设置页退场关键帧须同步微缩放 1->0.96 与透明度 1->0",
  );
  assert.equal(relatedExitFrom.get("opacity"), "var(--related-session-exit-opacity-from,1)");
  assert.equal(relatedExitTo.get("transform"), "translate3d(100%,0,0) scale(var(--motion-scale-from))");
  assert.equal(relatedExitTo.get("opacity"), "0");

  const settingsEnterDecls = css.getDeclarations(".appearance-screen[data-settings-mobile=true]", {
    media: "prefers-reduced-motion: no-preference",
  });
  assert.equal(settingsEnterDecls.get("transform-origin"), "right center");
  assert.equal(
    settingsEnterDecls.get("animation"),
    "related-session-enter var(--motion-enter-ms) var(--motion-ease-enter)",
    "手机端设置页入场动效须引用 --motion-enter-ms / --motion-ease-enter",
  );
  const settingsExitDecls = css.getDeclarations(".appearance-screen[data-settings-mobile=true][data-settings-leaving=true]", {
    media: "prefers-reduced-motion: no-preference",
  });
  assert.equal(settingsExitDecls.get("transform-origin"), "right center");
  assert.equal(
    settingsExitDecls.get("animation"),
    "related-session-exit var(--motion-exit-ms) var(--motion-ease-exit) forwards",
    "手机端设置页退场动效须引用 --motion-exit-ms / --motion-ease-exit",
  );

  const toolsScreenDecls = css.getDeclarations(".session-tools-screen", { media: null });
  assert.equal(toolsScreenDecls.get("transform"), "translate3d(100%,0,0) scale(var(--motion-scale-from))");
  assert.equal(toolsScreenDecls.get("transform-origin"), "right center");
  assert.equal(toolsScreenDecls.get("opacity"), "0");
  assert.equal(
    toolsScreenDecls.get("transition"),
    "transform var(--motion-exit-ms) var(--motion-ease-exit),opacity var(--motion-exit-ms) var(--motion-ease-exit)",
    "手机端工具整页退场过渡须引用 --motion-exit-ms / --motion-ease-exit 并同步微缩放与透明度",
  );

  const toolsVisibleDecls = css.getDeclarations(".session-tools-screen.session-tools-visible", { media: null });
  assert.equal(toolsVisibleDecls.get("transform"), "translate3d(0,0,0) scale(1)");
  assert.equal(toolsVisibleDecls.get("opacity"), "1");
  assert.equal(
    toolsVisibleDecls.get("transition"),
    "transform var(--motion-enter-ms) var(--motion-ease-enter),opacity var(--motion-enter-ms) var(--motion-ease-enter)",
    "手机端工具整页入场过渡须引用 --motion-enter-ms / --motion-ease-enter 并同步微缩放与透明度",
  );

  for (const sel of [".session-tools-screen", ".session-tools-screen.session-tools-visible"]) {
    assert.equal(
      css.getDeclarationValue(sel, "transition-duration", { media: "prefers-reduced-motion: reduce" }),
      "1ms",
      `reduced-motion 须同时覆盖 ${sel}`,
    );
  }

  const embeddedToolsDecls = css.getDeclarations(".workspace-reader-view > .session-tools-screen", { media: null });
  assert.equal(embeddedToolsDecls.get("transform"), "none", "PC 右侧标签页嵌入容器必须关闭手机整页滑入滑出动效");
  assert.equal(embeddedToolsDecls.get("transform-origin"), "initial");
  assert.equal(embeddedToolsDecls.get("opacity"), "1", "PC 右侧标签页嵌入容器必须重置 opacity:1");
  assert.equal(embeddedToolsDecls.get("transition"), "none");

  // 2) 构建共享 DOM 沙箱，验证工作区 inert 引用计数锁、后台任务双层滑入/滑出、子代理列表退出动画与中途被动冲刷
  const makeNode = (tag, className = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set(
      String(className || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    let reflows = 0;
    const el = {
      tagName: tag.toUpperCase(),
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(c => classes.add(c));
      },
      textContent: text,
      dataset: {},
      style: {},
      children: [],
      parent: null,
      get parentElement() {
        return this.parent;
      },
      hidden: false,
      inert: false,
      disabled: false,
      tabIndex: 0,
      get reflowCount() {
        return reflows;
      },
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, f) => {
          const on = f ?? !classes.has(n);
          if (on) classes.add(n);
          else classes.delete(n);
          return on;
        },
        contains: n => classes.has(n),
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          n.remove?.();
          n.parent = this;
          this.children.push(n);
        }
      },
      replaceChildren(...nodes) {
        for (const c of this.children) if (c.parent === this) c.parent = null;
        this.children = [];
        this.append(...nodes);
      },
      remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(c => c !== this);
        this.parent = null;
      },
      getBoundingClientRect() {
        reflows += 1;
        return { top: 0, left: 0, width: 390, height: 844 };
      },
      getClientRects() {
        return this.hidden ? [] : [{ width: 40, height: 32 }];
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      focus() {
        doc.activeElement = this;
      },
      contains(target) {
        for (let n = target; n; n = n.parent) if (n === this) return true;
        return false;
      },
      closest(sel) {
        const parts = String(sel || "")
          .split(",")
          .map(s => s.trim())
          .filter(Boolean);
        for (let n = this; n; n = n.parent) {
          for (const p of parts) {
            if (p === "[hidden]" && n.hidden) return n;
            if (p === "[inert]" && n.inert) return n;
            if (p.startsWith(".") && n.classList.contains(p.slice(1))) return n;
          }
        }
        return null;
      },
      querySelector(sel) {
        if (sel === ":scope > .main-navigation") return this.children.find(c => c.classList.contains("main-navigation")) || null;
        return null;
      },
      querySelectorAll(sel) {
        const found = [];
        const walk = cur => {
          for (const c of cur.children) {
            if (sel.includes("button") && c.tagName === "BUTTON" && !c.disabled) found.push(c);
            walk(c);
          }
        };
        walk(this);
        return found;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type, event = { target: null }) {
        const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
        for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      },
    };
    return el;
  };

  const timers = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const historyStack = [{ state: {} }];
  let historyIdx = 0;
  const pendingCloseEvents = [];
  const flushAsyncCloseEvents = () => {
    for (const run of pendingCloseEvents.splice(0)) run();
  };
  let reducedMotion = false;
  const doc = {
    hidden: false,
    activeElement: null,
    createElement: tag => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn, cap) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, cap: !!cap });
    },
    removeEventListener(type, fn) {
      if (docListeners.has(type))
        docListeners.set(
          type,
          docListeners.get(type).filter(x => x.fn !== fn),
        );
    },
  };
  const win = {
    addEventListener(type, fn, cap) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push({ fn, cap: !!cap });
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type))
        winListeners.set(
          type,
          winListeners.get(type).filter(x => x.fn !== fn),
        );
    },
  };
  const history = {
    get state() {
      return historyStack[historyIdx]?.state;
    },
    pushState(state) {
      historyStack.splice(historyIdx + 1);
      historyStack.push({ state });
      historyIdx = historyStack.length - 1;
    },
    replaceState(state) {
      historyStack[historyIdx] = { state };
    },
    back() {
      if (historyIdx <= 0) return;
      historyIdx -= 1;
      const ev = { state: historyStack[historyIdx].state };
      for (const { fn } of [...(winListeners.get("popstate") || [])]) fn(ev);
    },
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element: (tag, cls, text = "") => makeNode(tag, cls, text),
        button: (text, label, onClick, cls) => {
          const btn = makeNode("button", cls, text);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
      "ui/button.js": {
        createButton: ({ label, className, onClick }) => {
          const btn = makeNode("button", className, label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
        setButtonLabel: (btn, label) => {
          if (btn) btn.textContent = label;
        },
        setButtonLoading: () => {},
      },
      "ui/icons.js": { icon: () => makeNode("span", "ui-icon") },
      "ui/clipboard.js": { copyText: async () => {} },
      "format.js": {
        formatDateTime: () => "2026-12-09 18:00",
        formatDurationMs: () => "2s",
        formatResponsiveDateTimeParts: () => ({ full: "2026-12-09 18:00", short: "18:00" }),
      },
    },
    globals: {
      location: { hash: "#thread=thread-a", href: "http://127.0.0.1/#thread=thread-a" },
      history,
      document: doc,
      window: win,
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimeout(entry) {
        if (entry) entry.cleared = true;
      },
      setInterval: () => 0,
      clearInterval() {},
    },
  });
  trackLoader(loader);
  // 在同一 loader 实例中加载三个真实 ESM 模块，保证共享同一个 ui/mobile-screen.js inert 引用计数锁。
  const [mobileScreenMod, taskViewsMod, subagentViewsMod] = await Promise.all([
    loader.importModule("ui/mobile-screen.js"),
    loader.importModule("task-views.js"),
    loader.importModule("subagent-views.js"),
  ]);
  const sandbox = { ...mobileScreenMod, ...taskViewsMod, ...subagentViewsMod };

  const shell = makeNode("div", "remote-shell");
  const mainNav = makeNode("nav", "main-navigation");
  const workspace = makeNode("div", "workspace");
  const conv = makeNode("main", "conversation");
  const reader = makeNode("aside", "workspace-reader");
  reader.inert = true;
  workspace.append(conv, reader);
  shell.append(mainNav, workspace);

  // 2a) 工作区 inert 引用计数锁：A/B 交错持有期间，A 释放不得解锁底层工作区，直到最后一个持有者 B 释放
  const lockA = Symbol("A"),
    lockB = Symbol("B");
  sandbox.acquireWorkspaceInertLock(workspace, lockA);
  assert.equal(conv.inert, true);
  assert.equal(mainNav.inert, true);
  reader.inert = false;
  sandbox.acquireWorkspaceInertLock(workspace, lockB);
  sandbox.releaseWorkspaceInertLock(lockA);
  assert.equal(conv.inert, true, "尚有其他手机整页持有锁时，前一个整页释放不得解锁底层主会话");
  assert.equal(mainNav.inert, true);
  sandbox.releaseWorkspaceInertLock(lockB);
  assert.equal(conv.inert, false);
  assert.equal(mainNav.inert, false);
  assert.equal(reader.inert, false, "统一 inert 锁绝不得改动或回写 .workspace-reader");

  // 2b) 后台任务手机端：列表进入动画（先回流再加 session-tools-visible）→ 详情二级独立整页滑入 → 详情滑出露出原列表 → 列表滑出退出主会话
  const taskOverlays = [];
  const taskCloses = [];
  const mobileTasks = sandbox.mountMobileTaskView(workspace, {
    getContext: () => ({ threadId: "thread-a", connected: true }),
    read: async ({ taskId } = {}) =>
      taskId
        ? { ok: true, threadId: "thread-a", taskId, task: { id: taskId, name: "任务一", status: "completed" } }
        : { ok: true, threadId: "thread-a", records: [{ id: "task-1", name: "任务一", status: "completed" }] },
    describeTask: describeTaskObject,
    buildTaskActions: buildTaskActionDescriptors,
    onOverlayChange: active => taskOverlays.push(active),
    onClose: detail => taskCloses.push(detail),
  });
  mobileTasks.open({ kind: "records" });
  const listPanel = workspace.children.find(n => n.classList.contains("task-mobile"));
  assert.ok(listPanel, "打开后台任务列表应挂载独立 .task-mobile 整页");
  assert.equal(listPanel.reflowCount >= 1, true, "后台任务进入前必须强制回流以触发 220ms 滑入动画");
  assert.equal(listPanel.classList.contains("session-tools-visible"), true);
  assert.equal(conv.inert, true);

  // 打开任务详情（二级独立屏滑入，底层列表保留且 inert=true）
  mobileTasks.open({ kind: "task", taskId: "task-1", title: "任务一" });
  const detailPanel = workspace.children.find(n => n.classList.contains("task-mobile-detail"));
  assert.ok(detailPanel, "进入任务详情应挂载第二层独立 .task-mobile-detail 整页");
  assert.notStrictEqual(detailPanel, listPanel);
  assert.equal(detailPanel.reflowCount >= 1, true, "二级任务详情进入前须回流触发 220ms 滑入动画");
  assert.equal(detailPanel.classList.contains("session-tools-visible"), true);
  assert.equal(listPanel.inert, true, "二级任务详情覆盖期间底层列表应保持挂起不可交互并保留 DOM");

  // 从任务详情返回列表：详情屏先播退场动画（去 session-tools-visible、尚未移除），底层列表立刻恢复可交互
  mobileTasks.back();
  assert.equal(
    detailPanel.classList.contains("session-tools-visible"),
    false,
    "详情返回列表时应移除 session-tools-visible 触发 220ms 滑出动画",
  );
  assert.equal(detailPanel.parent, workspace, "详情退场动画未结束前面板应留在 DOM 播放滑出");
  assert.equal(listPanel.inert, false, "返回列表时底层列表应恢复可交互且不重建节点");
  detailPanel.dispatch("transitionend", { target: detailPanel, propertyName: "transform" });
  assert.equal(detailPanel.parent, null, "详情退场动画结束后应移除详情 DOM");

  // 从后台任务列表返回主会话：列表屏先播退场动画，结束后才移除 DOM、解锁底层工作区并触发 onClose(restoreFocus: true)
  mobileTasks.back();
  assert.equal(mobileTasks.isClosing(), true, "后台任务列表退回主会话期间应标记 closing");
  assert.equal(
    listPanel.classList.contains("session-tools-visible"),
    false,
    "后台任务列表退出时须移除 session-tools-visible 播放 220ms 滑出动画",
  );
  assert.equal(listPanel.inert, true);
  assert.equal(listPanel.parent, workspace, "退场动画结束前列表面板不得瞬时移除");
  assert.equal(conv.inert, true, "退场动画结束前底层主会话应保持锁态");
  assert.equal(taskCloses.length, 0);
  listPanel.dispatch("transitionend", { target: listPanel, propertyName: "transform" });
  assert.equal(listPanel.parent, null, "后台任务退场动画结束后应移除 DOM");
  assert.equal(conv.inert, false, "后台任务退场动画结束后应释放底层工作区 inert");
  assert.deepEqual(taskOverlays, [true, false]);
  assert.equal(taskCloses[0]?.restoreFocus, true);

  // 2c) 子代理列表手机端：退回主会话播放 220ms 退出动画，动画完成后再移除 DOM 与释放 inert；退场中途被动 dispose() 立即同步冲刷
  const subOverlays = [];
  const subCloses = [];
  const subPayload = {
    ok: true,
    threadId: "thread-a",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    subagentsComplete: true,
  };
  const mobileSub = sandbox.mountMobileSubagentsView(workspace, {
    getContext: () => ({ threadId: "thread-a", connected: true, subagentsEnabled: true }),
    read: async () => subPayload,
    getCachedSnapshot: () => ({ data: subPayload, loadedAtMs: Date.now() }),
    renderSubagentIcon: () => makeNode("span", "subagent-icon"),
    onOverlayChange: active => subOverlays.push(active),
    onClose: detail => subCloses.push(detail),
  });
  const subPanel = workspace.children.find(n => n.classList.contains("subagents-mobile"));
  assert.ok(subPanel);
  assert.equal(subPanel.reflowCount >= 1, true);
  assert.equal(subPanel.classList.contains("session-tools-visible"), true);
  assert.equal(conv.inert, true);

  // 主动返回主会话：触发 220ms 滑出动画而非瞬间消失
  mobileSub.back();
  assert.equal(mobileSub.isClosing(), true);
  assert.equal(
    subPanel.classList.contains("session-tools-visible"),
    false,
    "子代理列表退出主会话时须移除 session-tools-visible 播放 220ms 滑出动画",
  );
  assert.equal(subPanel.inert, true);
  assert.equal(subPanel.parent, workspace, "子代理列表退场动画完成前不得瞬时移除 DOM");
  assert.equal(conv.inert, true, "子代理列表退场动画完成前应保持底层锁定防止闪烁或误点");
  assert.equal(subCloses.length, 0);
  subPanel.dispatch("transitionend", { target: subPanel, propertyName: "transform" });
  assert.equal(subPanel.parent, null, "子代理列表退场动画结束后应移除 DOM");
  assert.equal(conv.inert, false);
  assert.deepEqual(subOverlays, [true, false]);
  assert.equal(subCloses[0]?.restoreFocus, true);

  // 子代理列表退场中途被被动 dispose()（如切会话/打开其他整页/拉宽桌面）：必须同步冲刷退场、不恢复旧按钮焦点
  const subCloses2 = [];
  const mobileSub2 = sandbox.mountMobileSubagentsView(workspace, {
    getContext: () => ({ threadId: "thread-a", connected: true, subagentsEnabled: true }),
    read: async () => subPayload,
    getCachedSnapshot: () => ({ data: subPayload, loadedAtMs: Date.now() }),
    renderSubagentIcon: () => makeNode("span", "subagent-icon"),
    onClose: detail => subCloses2.push(detail),
  });
  const subPanel2 = workspace.children.find(n => n.classList.contains("subagents-mobile"));
  mobileSub2.back();
  assert.equal(mobileSub2.isClosing(), true);
  assert.equal(subPanel2.parent, workspace);
  mobileSub2.dispose();
  assert.equal(subPanel2.parent, null, "退场中途被动 dispose 必须立即同步冲刷并移除 DOM");
  assert.equal(conv.inert, false);
  assert.equal(subCloses2.length, 1);
  assert.equal(subCloses2[0]?.restoreFocus, false, "退场中途被动打断不得把焦点抢回旧按钮");

  // 2d) R1 回归：transitioncancel 不得掐断刚启动的退场动画；afterFinish 可安全挂载在途退场；后台任务 backPending 防连点与前进重建详情
  const cancelScreen = makeNode("section", "session-tools-screen session-tools-visible");
  workspace.append(cancelScreen);
  let cancelFinished = 0;
  let afterFinishCalled = 0;
  const cancelHandle = sandbox.exitMobileScreen(cancelScreen, {
    animate: true,
    remove: false,
    onFinish: () => {
      cancelFinished += 1;
    },
  });
  cancelHandle.afterFinish(() => {
    afterFinishCalled += 1;
  });
  cancelScreen.dispatch("transitioncancel", { target: cancelScreen, propertyName: "transform" });
  assert.equal(cancelFinished, 0, "旧入场过渡被反向打断派发的 transitioncancel 不得提前掐断退场动画");
  assert.equal(cancelScreen.hidden, false);
  cancelScreen.dispatch("transitionend", { target: cancelScreen, propertyName: "transform" });
  assert.equal(cancelFinished, 1);
  assert.equal(afterFinishCalled, 1, "afterFinish 应在退场真正结束时触发");
  assert.equal(cancelScreen.hidden, true);
  cancelScreen.remove();

  // 后台任务异步 history.back() 期间连点返回/Esc 不得二次触发 history.back()，且浏览器前进回已关闭详情可重建详情层
  let asyncTaskBackCalls = 0;
  const origHistoryBack = history.back;
  history.back = () => {
    asyncTaskBackCalls += 1;
  };
  const mobileTasks2 = sandbox.mountMobileTaskView(workspace, {
    getContext: () => ({ threadId: "thread-a", connected: true }),
    read: async ({ taskId } = {}) =>
      taskId
        ? { ok: true, threadId: "thread-a", taskId, task: { id: taskId, name: "任务二", status: "completed" } }
        : { ok: true, threadId: "thread-a", records: [{ id: "task-2", name: "任务二", status: "completed" }] },
    describeTask: describeTaskObject,
    buildTaskActions: buildTaskActionDescriptors,
  });
  mobileTasks2.open({ kind: "records" });
  mobileTasks2.open({ kind: "task", taskId: "task-2", title: "任务二" });
  const detailRouteState = { ...history.state };
  mobileTasks2.back();
  mobileTasks2.back();
  for (const { fn } of docListeners.get("keydown") || []) {
    fn({ key: "Escape", defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(asyncTaskBackCalls, 1, "异步 popstate 到达前连点返回/Esc 不得触发多次 history.back()");
  history.back = origHistoryBack;
  // 模拟返回到列表（depth: 1）后再浏览器前进回详情（depth: 2）
  historyIdx -= 1;
  for (const { fn } of [...(winListeners.get("popstate") || [])]) fn({ state: historyStack[historyIdx].state });
  assert.equal(workspace.children.filter(n => n.classList.contains("task-mobile-detail")).length, 1);
  workspace.children.find(n => n.classList.contains("task-mobile-detail")).dispatch("transitionend", { propertyName: "transform" });
  assert.equal(workspace.children.filter(n => n.classList.contains("task-mobile-detail")).length, 0);
  historyIdx += 1;
  for (const { fn } of [...(winListeners.get("popstate") || [])]) fn({ state: detailRouteState });
  assert.equal(
    workspace.children.filter(n => n.classList.contains("task-mobile-detail")).length,
    1,
    "浏览器前进回到任务详情路由时应重建详情层",
  );
  mobileTasks2.dispose();
});

test("PC 端右侧多标签面板方案 A（OPT-013 零逐帧重排纯 GPU 推栏）：反向红线、纯 GPU 合成层、classifyPushTransition 双路径、rAF 拖拽合帧、反向打断、切会话瞬收与 reduced-motion", async () => {
  const css = loadHarnessCss();

  // 1) 反向红线断言：彻底禁止推栏过渡期驱动 --workspace-reader-track / grid-template-columns / padding-left / padding-right
  const readerEnteringDecls = css.getDeclarations(".workspace.workspace-reader-entering", { media: "min-width: 761px" });
  const readerClosingDecls = css.getDeclarations(".workspace.workspace-reader-closing", { media: "min-width: 761px" });
  assert.equal(readerEnteringDecls.has("transition"), false, "红线：.workspace.workspace-reader-entering 严禁存在逐帧网格/轨道 transition");
  assert.equal(readerClosingDecls.has("transition"), false, "红线：.workspace.workspace-reader-closing 严禁存在逐帧网格/轨道 transition");
  const forbiddenTransitionPropRe = /(?:--workspace-reader-track|--sidebar-layout-width|grid-template-columns|padding-left|padding-right)/i;
  for (const rule of css.allRules) {
    const selText = Array.isArray(rule.selectors) ? rule.selectors.join(",") : String(rule.selector || "");
    if (!/(?:workspace-reader-entering|workspace-reader-closing)/.test(selText)) continue;
    for (const decl of rule.declarations || []) {
      if (decl.prop === "transition" || decl.prop === "transition-property") {
        assert.equal(
          forbiddenTransitionPropRe.test(decl.value),
          false,
          `红线：右侧推栏动画规则 ${selText} 禁止过渡布局属性（实得 ${decl.prop}: ${decl.value}）`,
        );
      }
    }
  }
  assert.equal(
    css.findRules(".workspace.workspace-reader-entering > .conversation > :is(.messages, .composer-area, .approval-area)", {
      media: "min-width: 761px",
    }).length,
    0,
    "红线：禁止 .workspace-reader-entering 期间逐帧过渡主会话 padding-left/right",
  );
  assert.equal(
    css.findRules(".workspace.workspace-reader-closing > .conversation > :is(.messages, .composer-area, .approval-area)", {
      media: "min-width: 761px",
    }).length,
    0,
    "红线：禁止 .workspace-reader-closing 期间逐帧过渡主会话 padding-left/right",
  );

  // 2) 正向纯 GPU 合成层规则断言
  assert.equal(
    css.getDeclarationValue(".workspace", "position", { media: null }),
    "relative",
    ".workspace 须声明 position:relative 作为离流面板绝对定位参照",
  );
  const readerClosingPanelDecls = css.getDeclarations(".workspace.workspace-reader-closing > .workspace-reader", {
    media: "min-width: 761px",
  });
  assert.equal(readerClosingPanelDecls.get("position"), "absolute", "右侧面板收起动画期间须脱离三列占位，防止主列逐帧挤压重排");
  assert.equal(readerClosingPanelDecls.get("top"), "0");
  assert.equal(readerClosingPanelDecls.get("right"), "0");
  assert.equal(readerClosingPanelDecls.get("bottom"), "0");
  assert.equal(readerClosingPanelDecls.get("width"), "var(--workspace-reader-width,480px)");
  assert.equal(readerClosingPanelDecls.get("z-index"), "12");
  assert.equal(readerClosingPanelDecls.get("pointer-events"), "none");
  assert.equal(readerClosingPanelDecls.get("transform-origin"), "right center");
  assert.equal(readerClosingPanelDecls.get("will-change"), "transform,opacity");

  const readerEnterStartDecls = css.getDeclarations(
    ".workspace.workspace-reader-entering:not(.workspace-reader-open) > .workspace-reader",
    { media: "min-width: 761px" },
  );
  assert.equal(readerEnterStartDecls.get("opacity"), "0", "方案 A 右侧面板弹入起始态须绑定透明度 0");
  assert.equal(
    readerEnterStartDecls.get("transform"),
    "scale(var(--motion-scale-from)) translate3d(var(--motion-shift-panel),0,0)",
    "方案 A 右侧面板弹入起始态须绑定微缩放与右缘位移",
  );

  const readerEnterEndDecls = css.getDeclarations(".workspace.workspace-reader-entering.workspace-reader-open > .workspace-reader", {
    media: "min-width: 761px",
  });
  assert.equal(readerEnterEndDecls.get("opacity"), "1");
  assert.equal(readerEnterEndDecls.get("transform"), "scale(1) translate3d(0,0,0)");
  assert.equal(
    readerEnterEndDecls.get("transition"),
    "transform var(--motion-enter-ms) var(--motion-ease-enter),opacity var(--motion-enter-ms) var(--motion-ease-enter)",
    "方案 A 右侧面板弹入须仅走纯 GPU transform + opacity（220ms）",
  );

  const readerExitEndDecls = css.getDeclarations(".workspace.workspace-reader-closing:not(.workspace-reader-open) > .workspace-reader", {
    media: "min-width: 761px",
  });
  assert.equal(readerExitEndDecls.get("opacity"), "0");
  assert.equal(readerExitEndDecls.get("transform"), "scale(var(--motion-scale-from)) translate3d(var(--motion-shift-panel),0,0)");
  assert.equal(
    readerExitEndDecls.get("transition"),
    "transform var(--motion-exit-ms) var(--motion-ease-exit),opacity var(--motion-exit-ms) var(--motion-ease-exit)",
    "方案 A 右侧面板弹出须仅走纯 GPU transform + opacity（165ms）",
  );

  // 路径 A1 强制红线：绝不再给 <main class="conversation"> 外壳本身设置 transform/will-change，避免顶栏断裂、滚动条飞出及污染 position:fixed 包含块
  const convSelfGpuDecls = css.getDeclarations(".workspace > .conversation.push-motion-gpu-shift", { media: "min-width: 761px" });
  assert.equal(convSelfGpuDecls.has("transform"), false, "红线：.conversation 外壳自身严禁设置 transform");
  assert.equal(convSelfGpuDecls.has("will-change"), false, "红线：.conversation 外壳自身严禁设置 will-change");
  assert.equal(convSelfGpuDecls.has("transition"), false, "红线：.conversation 外壳自身严禁设置 transition");
  assert.equal(
    css.getDeclarationValue(".workspace > .conversation.push-motion-gpu-shift > .messages-shell > .messages", "overflow-x", {
      media: "min-width: 761px",
      layer: "overrides",
    }),
    "hidden",
    "路径 A1 动画期 .messages 滚动容器须在 @layer overrides 禁用临时横向滚动条（压过 @layer features 的 overflow:auto）并保持滚动条槽右缘 0 位移",
  );
  assert.equal(
    css.getDeclarationValue(".workspace > .conversation.push-motion-gpu-shift > :is(.composer-area, .approval-area)", "overflow-x", {
      media: "min-width: 761px",
      layer: "overrides",
    }),
    "clip",
    "路径 A1 动画期 .composer-area / .approval-area 须在 @layer overrides 使用 overflow-x:clip 裁剪瞬态水平溢出且不截断垂直弹层",
  );
  for (const childSel of [
    ".workspace > .conversation.push-motion-gpu-shift.push-motion-gpu-shift-from > .messages-shell > .messages > *",
    ".workspace > .conversation.push-motion-gpu-shift.push-motion-gpu-shift-from > :is(.messages, .approval-area) > *",
    ".workspace > .conversation.push-motion-gpu-shift.push-motion-gpu-shift-from > .composer-area > :not(.model-settings)",
  ]) {
    const fromDecls = css.getDeclarations(childSel, { media: "min-width: 761px" });
    assert.equal(fromDecls.get("transform"), "translate3d(var(--push-shift-from,0px),0,0)", `${childSel} 起始帧须锁定反向位移`);
    assert.equal(fromDecls.get("transition"), "none", `${childSel} 起始帧须关闭过渡`);
  }
  for (const childSel of [
    ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > .messages-shell > .messages > *",
    ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > :is(.messages, .approval-area) > *",
    ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > .composer-area > :not(.model-settings)",
  ]) {
    const gpuShiftDecls = css.getDeclarations(childSel, { media: "min-width: 761px" });
    assert.equal(gpuShiftDecls.get("transform"), "translate3d(0,0,0)");
    assert.equal(gpuShiftDecls.get("will-change"), "transform");
    assert.equal(
      gpuShiftDecls.get("transition"),
      "transform var(--push-motion-duration,var(--motion-enter-ms)) var(--push-motion-easing,var(--motion-ease-enter))",
      `路径 A1 仅内容子块（${childSel}）在动画瞬态纯 GPU 过渡归零`,
    );
  }

  assert.equal(
    css.getDeclarationValue(".workspace.workspace-reader-entering.workspace-reader-open > .workspace-reader", "transition", {
      media: "prefers-reduced-motion: reduce",
    }),
    "none",
    "prefers-reduced-motion: reduce 下右侧面板弹入须瞬时收敛",
  );
  assert.equal(
    css.getDeclarationValue(".workspace.workspace-reader-closing:not(.workspace-reader-open) > .workspace-reader", "transition", {
      media: "prefers-reduced-motion: reduce",
    }),
    "none",
    "prefers-reduced-motion: reduce 下右侧面板弹出须瞬时收敛",
  );
  assert.equal(
    css.getDeclarationValue(
      ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > .messages-shell > .messages > *",
      "transition",
      { media: "prefers-reduced-motion: reduce" },
    ),
    "none",
    "prefers-reduced-motion: reduce 下正文子块 GPU 平移须瞬时收敛",
  );
  assert.equal(
    css.getDeclarationValue(
      ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > :is(.messages, .approval-area) > *",
      "transition",
      { media: "prefers-reduced-motion: reduce" },
    ),
    "none",
    "prefers-reduced-motion: reduce 下消息/审批子块 GPU 平移须瞬时收敛",
  );
  assert.equal(
    css.getDeclarationValue(
      ".workspace > .conversation.push-motion-gpu-shift:not(.push-motion-gpu-shift-from) > .composer-area > :not(.model-settings)",
      "transition",
      { media: "prefers-reduced-motion: reduce" },
    ),
    "none",
    "prefers-reduced-motion: reduce 下输入区子块（排除 .model-settings）GPU 平移须瞬时收敛",
  );

  const desktopWsTrackRules = css
    .findRules(".workspace", { media: "min-width: 761px" })
    .filter(r => r.declarations.some(d => d.prop === "--workspace-reader-track"));
  const relatedDesktopRules = css.findRules(".workspace.related-session-view", { media: "min-width: 761px" });
  const relatedWindowRules = css.findRules("html[data-session-window=true] .workspace.related-session-view", { media: "min-width: 761px" });
  assert.ok(
    desktopWsTrackRules.length > 0 && relatedDesktopRules.length > 0 && relatedWindowRules.length > 0,
    "关联会话与独立会话窗在桌面端须声明单列覆盖规则",
  );
  for (const sel of [".workspace.related-session-view", "html[data-session-window=true] .workspace.related-session-view"]) {
    assert.equal(css.getDeclarationValue(sel, "--workspace-reader-track", { media: "min-width: 761px" }), "0px");
    assert.equal(css.getDeclarationValue(sel, "grid-template-columns", { media: "min-width: 761px" }), "minmax(0,1fr)");
  }
  assert.ok(relatedDesktopRules.at(-1).order > desktopWsTrackRules.at(-1).order, "关联会话单列布局须位于桌面规则之后防止级联被覆盖");

  const pinnedToggleDecls = css.getDeclarations(".workspace-reader-toggle.workspace-reader-toggle-pinned", { media: "min-width: 761px" });
  assert.equal(pinnedToggleDecls.get("position"), "fixed", "推栏动画期间右上角开关须通过 pinned 固定在视口右上角不跳动");
  assert.equal(pinnedToggleDecls.get("z-index"), "30");
  assert.equal(pinnedToggleDecls.get("margin"), "0");
  assert.equal(
    css.getDeclarationValue(".workspace-reader-toolbar.workspace-reader-toolbar-toggle-detached", "padding-right", {
      media: "min-width: 761px",
    }),
    "59px",
    "toggle 移出 toolbar 期间须补足 59px 右内边距占位，防止多标签时 + 按钮与开关重叠并在归位时左跳",
  );
  assert.ok(css.getKeyframes("workspace-reader-tab-in").length > 0, "单标签新增应包含轻量入场关键帧");

  // 3) 纯函数单元测试：classifyPushTransition（4 类几何场景）与 createRafCoalescer
  const motionUnitLoader = createHarnessModuleLoader({});
  trackLoader(motionUnitLoader);
  const { classifyPushTransition, createRafCoalescer } = await motionUnitLoader.importModule("ui/panel-push-motion.js");

  // 3a) 宽屏（1920）右栏展开/收起：有效正文宽度保持 950 未缩窄 -> gpu-shift，平移 -100px / +100px
  const wideReaderOpen = classifyPushTransition({
    hostWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(wideReaderOpen.mode, "gpu-shift");
  assert.equal(wideReaderOpen.widthChanged, false);
  assert.equal(wideReaderOpen.effBefore, 950);
  assert.equal(wideReaderOpen.effAfter, 950);
  assert.equal(wideReaderOpen.mainColBefore, 1640);
  assert.equal(wideReaderOpen.mainColAfter, 1160);
  assert.equal(wideReaderOpen.shiftX, -100);

  const wideReaderClose = classifyPushTransition({
    hostWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: true,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(wideReaderClose.mode, "gpu-shift");
  assert.equal(wideReaderClose.shiftX, 100);

  // 3b) 窄桌面屏（1400）右栏展开：有效正文从 950 缩窄为 592 -> single-reflow-slide
  const narrowReaderOpen = classifyPushTransition({
    hostWidth: 1400,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(narrowReaderOpen.mode, "single-reflow-slide");
  assert.equal(narrowReaderOpen.widthChanged, true);
  assert.equal(narrowReaderOpen.effBefore, 950);
  assert.equal(narrowReaderOpen.effAfter, 592);

  // 3c) 宽屏（1920）但用户将右侧标签页调宽至 800px 导致主列缩窄 -> single-reflow-slide
  const widenedReaderOpen = classifyPushTransition({
    hostWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 800,
  });
  assert.equal(widenedReaderOpen.mode, "single-reflow-slide");
  assert.equal(widenedReaderOpen.widthChanged, true);
  assert.equal(widenedReaderOpen.effBefore, 950);
  assert.equal(widenedReaderOpen.effAfter, 792);

  // 3d) 左栏几何分流：1400 无右栏不缩窄（-79px gpu-shift）、1920 无右栏全窗居中零位移、1000 无右栏缩窄（single-reflow-slide）
  const leftWideShift = classifyPushTransition({
    hostWidth: 1400,
    sidebarOpenBefore: true,
    sidebarOpenAfter: false,
    readerOpenBefore: false,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(leftWideShift.mode, "gpu-shift");
  assert.equal(leftWideShift.shiftX, -79);

  const leftUltraWideZero = classifyPushTransition({
    hostWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: false,
    readerOpenBefore: false,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(leftUltraWideZero.mode, "gpu-shift");
  assert.equal(leftUltraWideZero.shiftX, 0);

  const leftNarrowReflow = classifyPushTransition({
    hostWidth: 1000,
    sidebarOpenBefore: false,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(leftNarrowReflow.mode, "single-reflow-slide");
  assert.equal(leftNarrowReflow.widthChanged, true);
  assert.equal(leftNarrowReflow.effBefore, 950);
  assert.equal(leftNarrowReflow.effAfter, 672);

  // 3e) createRafCoalescer：同帧合帧、flush 同步收敛、cancel 取消与无 rAF 降级
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  try {
    const rafQueue = [];
    const canceledIds = [];
    let rafSeq = 0;
    globalThis.requestAnimationFrame = fn => {
      const id = ++rafSeq;
      rafQueue.push({ id, fn });
      return id;
    };
    globalThis.cancelAnimationFrame = id => canceledIds.push(id);
    const seen = [];
    const coalescer = createRafCoalescer(v => seen.push(v));
    coalescer.schedule(480);
    coalescer.schedule(510);
    coalescer.schedule(540);
    assert.equal(rafQueue.length, 1, "单帧内多次 schedule 须合并为 1 次 rAF 调度");
    assert.deepEqual(seen, [], "rAF 未触发前不得重复写入");
    rafQueue.shift().fn();
    assert.deepEqual(seen, [540], "rAF 触发后须仅以最新值写入一次");

    coalescer.schedule(600);
    coalescer.schedule(620);
    assert.equal(coalescer.flush(), true, "松手 flush 须立即同步提交挂起值");
    assert.deepEqual(seen, [540, 620]);
    assert.equal(canceledIds.length, 1, "flush 须取消已排队但未执行的 rAF");

    coalescer.schedule(660);
    coalescer.cancel();
    assert.equal(coalescer.flush(), false, "cancel 后 flush 不得再触发旧值");
    assert.deepEqual(seen, [540, 620]);

    globalThis.requestAnimationFrame = undefined;
    coalescer.schedule(700);
    assert.deepEqual(seen, [540, 620, 700], "无 requestAnimationFrame 环境须自动降级同步调用");
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  // 4) 构建带异步 rAF 队列与动画能力的 PC 端沙箱验证 reader-layout.js 运行时双路径与分隔线拖拽合帧
  let reducedMotion = false;
  let desktopMatches = true;
  const timers = [];
  const dragCalls = [];
  const preserveCalls = [];
  const rafQueue = [];
  let rafSeq = 0;
  const flushRafQueue = () => {
    for (const entry of rafQueue.splice(0)) {
      if (!entry.canceled) entry.fn();
    }
  };
  const makeEl = (tag, className = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const styles = new Map();
    const capturedPointers = new Set();
    const classes = new Set(
      String(className || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const el = {
      tag,
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(c => classes.add(c));
      },
      textContent: text,
      innerHTML: "",
      children: [],
      parent: null,
      get parentElement() {
        return this.parent;
      },
      hidden: false,
      inert: false,
      disabled: false,
      isConnected: true,
      tabIndex: 0,
      scrollLeft: 0,
      clientWidth: 1920,
      style: {
        values: styles,
        getPropertyValue: k => styles.get(k) ?? "",
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
      },
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, f) => {
          const on = f ?? !classes.has(n);
          if (on) classes.add(n);
          else classes.delete(n);
          return on;
        },
        contains: n => classes.has(n),
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this;
          this.children.push(n);
        }
      },
      insertBefore(child, ref) {
        if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
        child.parent = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      after(child) {
        if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
        child.parent = this.parent;
        this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child);
      },
      remove() {
        this.isConnected = false;
        if (this.parent) {
          this.parent.children = this.parent.children.filter(c => c !== this);
          this.parent = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      setPointerCapture(id) {
        capturedPointers.add(id);
      },
      hasPointerCapture(id) {
        return capturedPointers.has(id);
      },
      releasePointerCapture(id) {
        capturedPointers.delete(id);
      },
      querySelector(sel) {
        const name = sel.replace(":scope > ", "").slice(1);
        return this.children.find(c => c.classList.contains(name)) || null;
      },
      getBoundingClientRect() {
        return { top: 10, right: 1896, width: this.width || 32, height: 32 };
      },
      scrollIntoView() {},
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, ev = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
    };
    return el;
  };
  const node = (tag, cls, text) => makeEl(tag, cls, text);
  const workspace = node("div", "workspace");
  workspace.clientWidth = 1920;
  const sidebar = node("aside", "sidebar");
  sidebar.width = 280;
  const conversation = node("main", "conversation");
  const header = node("header", "conversation-header");
  const trigger = node("button", "session-tools-trigger");
  header.append(trigger);
  conversation.append(header);
  workspace.append(sidebar, conversation);

  const state = { deviceId: "dev", cacheScope: "scope-1", threadId: "thread-a" };
  const renderer = () => ({ open() {}, updateContext() {}, hide() {}, close() {}, dispose() {}, setVisible() {} });
  const pushDoc = {
    activeElement: null,
    hidden: false,
    body: node("body"),
    documentElement: { dataset: {} },
    createElement: tag => node(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const pushWin = {
    innerWidth: 1920,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: q => ({
      matches: q.includes("prefers-reduced-motion") ? reducedMotion : desktopMatches,
      addEventListener() {},
      removeEventListener() {},
    }),
    location: { href: "http://127.0.0.1:45222/" },
    addEventListener() {},
    removeEventListener() {},
  };
  pushWin.parent = pushWin;
  const savedStorage = new Map();
  const pushLoader = createHarnessModuleLoader({
    mocks: {
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: async () => null, requestRemote: async () => ({}) },
      "session-files.js": {
        createWorkspaceBranch: () => node("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: node("div"), set() {}, clear() {} }),
        displayWorkspaceName: v => v,
        displayWorkspacePath: v => v,
        mountPreviewControlsScroll: () => ({ sync() {}, dispose() {} }),
        mountSessionFiles: renderer,
        setWorkspaceBranch: () => {},
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "platform.js": { isAndroidContainer: () => false },
      "ui/button.js": { createButton: (opts = {}) => node("button", opts.className || "", opts.label || "") },
      "ui/icons.js": { icon: () => node("span", "ui-icon") },
      "ui/input.js": {
        createSearchInput: () => ({ root: node("div"), input: node("input"), clear: node("button"), sync() {}, dispose() {} }),
      },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: () => {}, closePopup: () => {}, openPopup: () => {}, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: () => {},
        cancelMobileScreenExit: () => {},
        clearMobileScreenRoutes: s => ({ ...(s || {}) }),
        enterMobileScreen: () => {},
        exitMobileScreen: (_el, _opts, onDone) => {
          onDone?.();
          return { cancel() {} };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: () => {},
        restoreMobileScreenFocus: () => {},
        stripRelatedReturnToParent: s => ({ ...(s || {}) }),
        trapMobileScreenTabFocus: () => false,
      },
      "task-views.js": { mountTaskLauncher: renderer, mountTaskView: renderer, mountMobileTaskView: renderer },
      "subagent-views.js": { mountSubagentsView: renderer, mountMobileSubagentsView: renderer },
    },
    globals: {
      document: pushDoc,
      window: pushWin,
      location: pushWin.location,
      history: { state: null, pushState() {}, replaceState() {}, back() {} },
      requestAnimationFrame: fn => {
        const entry = { id: ++rafSeq, fn, canceled: false };
        rafQueue.push(entry);
        return entry.id;
      },
      cancelAnimationFrame: id => {
        const entry = rafQueue.find(item => item.id === id);
        if (entry) entry.canceled = true;
      },
      setTimeout(fn, ms) {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout(t) {
        if (t) t.cleared = true;
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      localStorage: {
        getItem: k => savedStorage.get(k) ?? null,
        setItem: (k, v) => savedStorage.set(k, String(v)),
      },
    },
  });
  trackLoader(pushLoader);
  const { mountSessionTools } = await pushLoader.importModule("session-tools.js");
  const api = mountSessionTools({
    workspace,
    trigger,
    getContext: () => state,
    preserveHostWidth: fn => {
      preserveCalls.push("preserve");
      return fn();
    },
    beginHostWidthDrag: () => {
      dragCalls.push("begin");
      return Symbol("drag");
    },
    endHostWidthDrag: () => dragCalls.push("end"),
  });
  const dock = workspace.children.at(-1);
  const [separator, toolbar, , empty] = dock.children;
  const toggle = header.children[1];

  // 4a) 宽屏（1920）路径 A1（gpu-shift）：点击开关展开，首帧切终态列宽 + .conversation 挂状态类驱动子块平移（外壳自身无 transform）+ toggle 脱壳固定，不调用 beginHostWidthDrag
  preserveCalls.length = 0;
  dragCalls.length = 0;
  toggle.emit("click");
  assert.equal(dock.hidden, false);
  assert.equal(workspace.classList.contains("workspace-reader-entering"), true, "展开时须挂载 workspace-reader-entering");
  assert.equal(workspace.classList.contains("workspace-reader-open"), true);
  assert.equal(
    conversation.classList.contains("push-motion-gpu-shift"),
    true,
    "宽屏未缩窄路径 A1 须挂载 push-motion-gpu-shift 驱动子块平移",
  );
  assert.equal(conversation.classList.contains("push-motion-gpu-shift-from"), false, "锁定首帧后须立即移除 -from 类启动子块归零过渡");
  assert.equal(conversation.style.getPropertyValue("--push-shift-from"), "100px", "宽屏 1920 展开右栏反向初始位移须为 +100px");
  assert.equal(
    conversation.style.getPropertyValue("transform"),
    "",
    ".conversation 外壳自身严禁设置内联 transform，确保顶栏与滚动条槽零位移",
  );
  assert.equal(toggle.classList.contains("workspace-reader-toggle-pinned"), true, "展开动画期间右上角开关须固定坐标不跳动");
  assert.equal(
    toolbar.classList.contains("workspace-reader-toolbar-toggle-detached"),
    true,
    "toggle 移出期间 toolbar 须保留右内边距占位类",
  );
  assert.strictEqual(
    toggle.parentElement,
    workspace,
    "推栏动画期间开关须挂在 workspace 下，避免被 dock.inert 或 header backdrop-filter 干扰",
  );
  assert.strictEqual(workspace.children.at(-1), dock, "临时挂载 toggle 不得破坏 dock 作为 workspace 末节点的契约");
  assert.equal(toggle.style.values.get("right"), "24px");
  assert.deepEqual(dragCalls, [], "方案 A 展开推栏不得挂 beginHostWidthDrag 逐帧锚点锁");
  assert.ok(preserveCalls.length >= 1, "首帧切终态列宽须走 preserveHostWidth 单次校准");
  // 入场未完成时同会话二次 syncLayout 不得提前搬回 pinned 开关踢焦
  api.updateContext();
  assert.strictEqual(toggle.parentElement, workspace, "入场推栏期间同会话二次 syncLayout 不得提前搬移 pinned 开关");
  assert.equal(toolbar.classList.contains("workspace-reader-toolbar-toggle-detached"), true);
  // 监听 dock 自身的 transform transitionend 完成收敛，并彻底清除 .conversation 的 GPU shift 类与 3 个 CSS 变量
  dock.emit("transitionend", { propertyName: "transform" });
  assert.equal(workspace.classList.contains("workspace-reader-entering"), false);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false, "动画结束后必须移除 push-motion-gpu-shift");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift-from"), false, "动画结束后不得残留 push-motion-gpu-shift-from");
  assert.equal(conversation.style.getPropertyValue("--push-shift-from"), "", "动画结束后须清除 --push-shift-from");
  assert.equal(conversation.style.getPropertyValue("--push-motion-duration"), "", "动画结束后须清除 --push-motion-duration");
  assert.equal(conversation.style.getPropertyValue("--push-motion-easing"), "", "动画结束后须清除 --push-motion-easing");
  assert.equal(conversation.style.getPropertyValue("transform"), "", "动画结束后 .conversation 外壳仍无内联 transform");
  assert.equal(toggle.classList.contains("workspace-reader-toggle-pinned"), false);
  assert.equal(toolbar.classList.contains("workspace-reader-toolbar-toggle-detached"), false, "动画结束后应移除 toolbar 占位类");
  assert.strictEqual(toggle.parentElement, toolbar, "展开动画结束后开关应归位至 toolbar");

  // 4b) 窄桌面屏（1400）路径 A2（single-reflow-slide）：关闭最后一个标签，首帧单次重排校准且不挂 push-motion-gpu-shift，dock 纯 GPU 165ms 退场
  workspace.clientWidth = 1400;
  pushWin.innerWidth = 1400;
  const firstCloseBtn = toolbar.children[0].children[0].children[1];
  firstCloseBtn.emit("click");
  assert.equal(workspace.classList.contains("workspace-reader-open"), false);
  assert.equal(workspace.classList.contains("workspace-reader-closing"), true, "关闭最后一个标签须触发 165ms 纯 GPU 推栏收起动画");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false, "窄屏宽度变化路径 A2 不得对 .conversation 施加 GPU 平移");
  assert.equal(dock.hidden, false, "关闭推栏动画完成前 dock 不得立即 display:none");
  assert.equal(dock.inert, true, "关闭推栏动画期间 dock 须立即 inert 禁止点击");
  assert.strictEqual(toggle.parentElement, workspace, "关闭动画期间开关必须已移出 dock.inert 子树，保证点击反向重开与 focus 有效");
  assert.equal(empty.hidden, true, "关闭最后一个标签退场期间不得闪出“暂无打开的标签页”文字");
  api.updateContext();
  assert.equal(workspace.classList.contains("workspace-reader-closing"), true, "退场期间同会话普通 updateContext 不得提前掐断关闭动画");
  dock.emit("transitionend", { propertyName: "transform" });
  assert.equal(workspace.classList.contains("workspace-reader-closing"), false);
  assert.equal(dock.hidden, true, "推栏关闭动画结束后应隐藏 dock");
  assert.strictEqual(toggle.parentElement, header, "推栏关闭动画结束后开关应回归会话页头");

  // 4c) 宽屏恢复 + 关闭途中反向重开：应无缝切回展开动画而不隐藏 dock
  workspace.clientWidth = 1920;
  pushWin.innerWidth = 1920;
  toggle.emit("click");
  dock.emit("transitionend", { propertyName: "transform" });
  toggle.emit("click"); // 开始关闭（gpu-shift）
  assert.equal(workspace.classList.contains("workspace-reader-closing"), true);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true);
  toggle.emit("click"); // 中途反向重开
  assert.equal(workspace.classList.contains("workspace-reader-closing"), false);
  assert.equal(workspace.classList.contains("workspace-reader-entering"), true);
  assert.equal(workspace.classList.contains("workspace-reader-open"), true);
  assert.equal(dock.hidden, false);
  dock.emit("transitionend", { propertyName: "opacity" });
  assert.equal(workspace.classList.contains("workspace-reader-entering"), false);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false);

  // 4d) 分隔线指针拖拽 rAF 合帧与松手 flush：单帧多次 pointermove 合并为 1 次宽度写入，松手立即 flush 持久化
  dragCalls.length = 0;
  rafQueue.length = 0;
  separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 7, clientX: 1440 });
  assert.deepEqual(dragCalls, ["begin"], "分隔线指针按下须锁定单一阅读锚点");
  assert.equal(workspace.classList.contains("workspace-reader-resizing"), true);
  // 同一帧连续 3 次移动（每次向左拉 20px：500 -> 520 -> 540），rAF 触发前不应重复写入
  separator.emit("pointermove", { pointerId: 7, clientX: 1420 });
  separator.emit("pointermove", { pointerId: 7, clientX: 1400 });
  separator.emit("pointermove", { pointerId: 7, clientX: 1380 });
  assert.equal(rafQueue.length, 1, "单帧多次 pointermove 须合并为 1 次 rAF 调度");
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "480px", "rAF 未刷新前暂不重复改写宽度");
  flushRafQueue();
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "540px", "rAF 触发后须一次性写入最新宽度 540px");
  // 再移动一次并在 rAF 执行前立刻抬起鼠标：finishDrag 须立即 flush 并落盘持久化
  separator.emit("pointermove", { pointerId: 7, clientX: 1340 }); // 目标 580px
  separator.emit("pointerup", { pointerId: 7, clientX: 1340 });
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "580px", "松手抬起须立即 flush 同步收敛至 580px");
  assert.equal(savedStorage.get("elvesWorkspacePanelWidth"), "580", "松手后须立即持久化最终宽度");
  assert.equal(workspace.classList.contains("workspace-reader-resizing"), false);
  assert.deepEqual(dragCalls, ["begin", "end"], "松手后须成对释放拖拽阅读锚点");

  // 4e) 切换到未展开面板的会话 B：应立即瞬时收起，不进入 closing 动画
  state.threadId = "thread-b";
  api.updateContext();
  assert.equal(workspace.classList.contains("workspace-reader-closing"), false, "切换会话不得播放上一会话的关闭推栏动画");
  assert.equal(dock.hidden, true);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false);

  // 4f) prefers-reduced-motion: reduce 下展开与关闭直接同步完成
  reducedMotion = true;
  toggle.emit("click");
  assert.equal(dock.hidden, false);
  assert.equal(workspace.classList.contains("workspace-reader-entering"), false, "减少动效时展开应跳过 entering 过渡");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false);
  toggle.emit("click");
  assert.equal(dock.hidden, true, "减少动效时关闭应立即隐藏");
  assert.equal(workspace.classList.contains("workspace-reader-closing"), false);

  api.dispose();
});

test("弹窗、遮罩层与顶部 Toast 统一 220ms 弹入 / 165ms 弹出（75%+150ms 下限）、微缩放与透明度过渡及退场编排", async () => {
  const css = loadHarnessCss();
  // 1) 样式契约：弹窗、遮罩层、移动端侧栏遮罩与顶部 Toast 统一引用 --motion-* 单一真源 Token
  const modalInFrom = keyframeStepMap(css, "ui-modal-in", "from");
  const modalInTo = keyframeStepMap(css, "ui-modal-in", "to");
  assert.equal(modalInFrom.get("opacity"), "0", "弹窗入场须同步微缩放 0.96->1 与透明度 0->1 且不覆写 transform");
  assert.equal(modalInFrom.get("translate"), "0 8px");
  assert.equal(modalInFrom.get("scale"), "var(--motion-scale-from,.96)");
  assert.equal(modalInTo.get("opacity"), "1");
  assert.equal(modalInTo.get("translate"), "0 0");
  assert.equal(modalInTo.get("scale"), "1");

  const modalOutFrom = keyframeStepMap(css, "ui-modal-out", "from");
  const modalOutTo = keyframeStepMap(css, "ui-modal-out", "to");
  assert.equal(modalOutFrom.get("opacity"), "1", "弹窗退场须同步微缩放 1->0.96 与透明度 1->0");
  assert.equal(modalOutFrom.get("translate"), "0 0");
  assert.equal(modalOutFrom.get("scale"), "1");
  assert.equal(modalOutTo.get("opacity"), "0");
  assert.equal(modalOutTo.get("translate"), "0 6px");
  assert.equal(modalOutTo.get("scale"), "var(--motion-scale-from,.96)");

  assert.equal(keyframeStepMap(css, "ui-backdrop-in", "from").get("opacity"), "0", "遮罩入场须使用纯透明度 0->1");
  assert.equal(keyframeStepMap(css, "ui-backdrop-in", "to").get("opacity"), "1");
  assert.equal(keyframeStepMap(css, "ui-backdrop-out", "from").get("opacity"), "1", "遮罩退场须使用纯透明度 1->0");
  assert.equal(keyframeStepMap(css, "ui-backdrop-out", "to").get("opacity"), "0");

  const enterAnim = "var(--motion-enter-ms,220ms) var(--motion-ease-enter,cubic-bezier(0.22,1,0.36,1))";
  const exitAnim = "var(--motion-exit-ms,165ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1))";
  assert.equal(css.getDeclarationValue(".confirmation-dialog[open]", "animation", { media: null }), `ui-modal-in ${enterAnim}`);
  const confirmCloseDecls = css.getDeclarations(".confirmation-dialog[open].ui-modal-closing", { media: null });
  assert.equal(confirmCloseDecls.get("animation"), `ui-modal-out ${exitAnim} forwards`);
  assert.equal(confirmCloseDecls.get("pointer-events"), "none");
  assert.equal(
    css.getDeclarationValue(".confirmation-dialog[open]::backdrop", "animation", { media: null }),
    `ui-backdrop-in ${enterAnim}`,
  );
  assert.equal(
    css.getDeclarationValue(".confirmation-dialog[open].ui-modal-closing::backdrop", "animation", { media: null }),
    `ui-backdrop-out ${exitAnim} forwards`,
  );

  const uiModalCloseDecls = css.getDeclarations(":where(dialog.ui-modal[open].ui-modal-closing)", { media: null });
  assert.equal(uiModalCloseDecls.get("animation"), `ui-modal-out ${exitAnim} forwards`);
  assert.equal(uiModalCloseDecls.get("pointer-events"), "none");
  const uiBackdropCloseDecls = css.getDeclarations(".ui-modal-backdrop.ui-modal-closing", { media: null });
  assert.equal(uiBackdropCloseDecls.get("animation"), `ui-backdrop-out ${exitAnim} forwards`);
  assert.equal(uiBackdropCloseDecls.get("pointer-events"), "none");

  const noticeSheet = css.getSharedUiBlock("notice");
  assert.ok(noticeSheet, "须存在 @harness-shared-ui:start notice 共享 Toast 区块");
  const noticeDecls = noticeSheet.getDeclarations("#notice", { media: null });
  assert.equal(noticeDecls.get("opacity"), "0");
  assert.equal(noticeDecls.get("translate"), "0 -6px");
  assert.equal(noticeDecls.get("scale"), "var(--motion-scale-from,.96)");
  assert.equal(noticeDecls.get("transform-origin"), "center top");
  assert.equal(noticeDecls.get("pointer-events"), "none");
  assert.equal(
    noticeDecls.get("transition"),
    `opacity ${exitAnim},translate ${exitAnim},scale ${exitAnim}`,
    "Toast 退场须通过 --motion-* Token 播放 165ms 微缩放 + 透明度，且保留水平居中 transform",
  );
  assert.equal(noticeDecls.get("padding"), "12px 16px", "Toast 内间距须按左右:上下约 1.3:1 设置：桌面端 12px 16px");

  const noticeMobileDecls = noticeSheet.getDeclarations("#notice", { media: "(max-width: 760px)" });
  assert.equal(noticeMobileDecls.get("top"), "max(16px,calc(10px + var(--safe-area-top, 0px)))");
  assert.equal(noticeMobileDecls.get("padding"), "8px 10px", "Toast 手机端（<=760px）内间距须为紧凑 8px 10px");

  const noticeVisibleDecls = noticeSheet.getDeclarations("#notice.visible", { media: null });
  assert.equal(noticeVisibleDecls.get("opacity"), "1");
  assert.equal(noticeVisibleDecls.get("translate"), "0 0");
  assert.equal(noticeVisibleDecls.get("scale"), "1");
  assert.equal(
    noticeVisibleDecls.get("transition"),
    `opacity ${enterAnim},translate ${enterAnim},scale ${enterAnim}`,
    "Toast 入场须通过 --motion-* Token 播放 220ms 微缩放 + 透明度",
  );

  const sidebarBackdropDecls = css.getDeclarations(".sidebar-backdrop", { media: "max-width: 760px" });
  assert.equal(sidebarBackdropDecls.get("display"), "block");
  assert.equal(sidebarBackdropDecls.get("position"), "fixed");
  assert.equal(sidebarBackdropDecls.get("inset"), "0");
  assert.equal(sidebarBackdropDecls.get("background"), "#0007");
  assert.equal(sidebarBackdropDecls.get("z-index"), "19");
  assert.equal(sidebarBackdropDecls.get("opacity"), "0");
  assert.equal(sidebarBackdropDecls.get("visibility"), "hidden");
  assert.equal(sidebarBackdropDecls.get("pointer-events"), "none");
  assert.equal(
    sidebarBackdropDecls.get("transition"),
    "opacity var(--motion-exit-ms) var(--motion-ease-exit),visibility 0s linear var(--motion-exit-ms)",
    "移动端侧栏遮罩须引用 --motion-exit-ms 淡出且隐藏态不拦截指针",
  );

  // 2) 运行时动画环境验证：ui/dialog.js 退场播放 165ms 动画后才 close()，连续 confirmAction 冲刷前一个退场框，reduced-motion 同步直关
  const { createModalDialog, confirmAction } = await import("../assets/harness/ui/dialog.js");
  const { notice, syncNoticeOwner } = await import("../assets/harness/ui/notice.js");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevMatchMedia = globalThis.matchMedia;
  const pendingCloseEvents = [];
  const flushAsyncCloseEvents = () => {
    for (const run of pendingCloseEvents.splice(0)) run();
  };
  let reducedMotion = false;
  const makeNode = tag => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    let popoverOpen = false;
    let reflows = 0;
    const node = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      innerHTML: "",
      open: false,
      inert: false,
      disabled: false,
      returnValue: "",
      isConnected: true,
      children: [],
      style: { setProperty() {} },
      classList: {
        add: (...xs) => xs.forEach(x => x && classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => {
          const on = f ?? !classes.has(x);
          if (on) classes.add(x);
          else classes.delete(x);
          return on;
        },
        contains: x => classes.has(x),
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(x => classes.add(x));
      },
      get reflowCount() {
        return reflows;
      },
      get popoverOpen() {
        return popoverOpen;
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      hasAttribute: k => attrs.has(k),
      matches: sel => (sel === ":popover-open" ? popoverOpen : false),
      showPopover() {
        popoverOpen = true;
      },
      hidePopover() {
        popoverOpen = false;
      },
      getBoundingClientRect() {
        reflows += 1;
        return { left: 100, right: 400, top: 100, bottom: 300 };
      },
      append(...xs) {
        for (const x of xs) {
          if (x && typeof x === "object") x.isConnected = true;
          this.children.push(x);
        }
      },
      remove() {
        this.isConnected = false;
        body.children = body.children.filter(c => c !== this);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev, detail = {}) {
        const event = { target: this, preventDefault() {}, ...detail };
        for (const fn of [...(listeners.get(ev) || [])]) fn(event);
      },
      click() {
        this.emit("click");
      },
      focus() {
        globalThis.document.activeElement = this;
      },
      showModal() {
        if (this.open) throw new Error("InvalidStateError: dialog already open");
        this.open = true;
      },
      close(val = "") {
        this.open = false;
        this.returnValue = val;
        // 严格模拟 WHATWG HTMLDialogElement 规范：close() 同步置 open=false，但 close 事件异步派发。
        pendingCloseEvents.push(() => {
          this.onclose?.();
          this.emit("close");
        });
      },
      querySelector(sel) {
        const q = [...this.children];
        while (q.length) {
          const cur = q.shift();
          if (!cur || typeof cur !== "object") continue;
          if (
            (sel === "button" && cur.tagName === "BUTTON") ||
            (sel.startsWith("#") && cur.id === sel.slice(1)) ||
            (sel.startsWith(".") && cur.classList?.contains(sel.slice(1))) ||
            (sel === "dialog[open]" && cur.tagName === "DIALOG" && cur.open)
          )
            return cur;
          if (cur.children) q.push(...cur.children);
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const q = [...this.children];
        while (q.length) {
          const cur = q.shift();
          if (!cur || typeof cur !== "object") continue;
          if (sel === "dialog[open]" && cur.tagName === "DIALOG" && cur.open) out.push(cur);
          if (cur.children) q.push(...cur.children);
        }
        return out;
      },
    };
    return node;
  };
  const body = makeNode("body");
  const noticeEl = makeNode("div");
  noticeEl.id = "notice";
  body.append(noticeEl);
  globalThis.document = {
    body,
    activeElement: body,
    createElement: makeNode,
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
  };
  globalThis.matchMedia = q => ({ matches: q.includes("prefers-reduced-motion") ? reducedMotion : false });
  globalThis.window = {
    getComputedStyle: () => ({}),
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    // 2a) createModalDialog 退场挂 .ui-modal-closing + inert，animationend(ui-modal-out) 后真正关闭
    let closedCount = 0;
    const modal = createModalDialog({
      id: "motion-modal",
      title: "测试弹窗",
      onClose: () => {
        closedCount += 1;
      },
    });
    modal.open();
    modal.close("cancel");
    assert.equal(modal.dialog.open, true, "动画环境下关闭弹窗应先播放 165ms 退场，不立即瞬关");
    assert.equal(modal.dialog.classList.contains("ui-modal-closing"), true);
    assert.equal(modal.dialog.inert, true, "退场期间须置 inert 防重复点击");
    modal.dialog.emit("animationend", { animationName: "ui-modal-out" });
    flushAsyncCloseEvents();
    assert.equal(modal.dialog.open, false, "ui-modal-out 结束后应正式关闭弹窗");
    assert.equal(modal.dialog.classList.contains("ui-modal-closing"), false);
    assert.equal(closedCount, 1);

    // 2a-2) 真实浏览器异步 close 场景：复用弹窗在 165ms 退场期间再次 open()，同步结算前一次关闭且迟到的旧 close 事件不得误删新开弹窗
    modal.open();
    modal.close("cancel");
    assert.equal(modal.dialog.classList.contains("ui-modal-closing"), true);
    modal.open();
    assert.equal(modal.dialog.open, true, "退场期间重开须正常打开且不抛 InvalidStateError");
    assert.equal(modal.dialog.isConnected, true);
    assert.equal(modal.dialog.classList.contains("ui-modal-closing"), false);
    assert.equal(closedCount, 2, "退场期间重开须先同步结算前一次 onClose");
    flushAsyncCloseEvents();
    assert.equal(modal.dialog.open, true, "迟到的旧异步 close 事件不得关闭或移除已重开的新弹窗");
    assert.equal(modal.dialog.isConnected, true, "迟到的旧异步 close 事件不得误删新弹窗 DOM");
    assert.equal(closedCount, 2, "迟到的旧异步 close 事件不得重复触发 onClose");
    modal.close("cancel");
    modal.dialog.emit("animationend", { animationName: "ui-modal-out" });
    flushAsyncCloseEvents();
    assert.equal(closedCount, 3);

    // 2b) confirmAction 连续触发（真实异步 close 尚未派发）：前一个确认框尚在 165ms 退场中，新 confirmAction 须同步冲刷并移除旧 DOM 而不吞单
    const p1 = confirmAction("第一步确认", "继续吗？", "确定", true);
    const dlg1 = body.querySelector("#confirmation-dialog");
    dlg1.querySelector(".confirmation-actions").children[1].click();
    assert.equal(dlg1.classList.contains("ui-modal-closing"), true, "点击确认后应先播 165ms 退场动画");
    const p2 = confirmAction("第二步确认", "再次确认？", "执行", false);
    assert.equal(await p1, true, "连续发起第二个确认框时，前一个退场中的确认框须同步收尾并 resolve 原结果");
    const dlg2 = body.querySelector("#confirmation-dialog");
    assert.ok(dlg2 && dlg2 !== dlg1, "第二个确认框不得被尚未派发异步 close 的旧 DOM 阻塞");
    flushAsyncCloseEvents();
    assert.equal(dlg2.open, true, "旧确认框迟到的异步 close 事件不得干扰新确认框");
    reducedMotion = true;
    dlg2.querySelector(".confirmation-actions").children[0].click();
    flushAsyncCloseEvents();
    assert.equal(dlg2.open, false, "prefers-reduced-motion 下关闭确认框应同步直关");
    assert.equal(await p2, false);

    // 2c) ui/notice.js：错误 Toast 入场先回流再挂 visible，退场期保留 .error 不闪灰且延迟到 transitionend 再 hidePopover()
    reducedMotion = false;
    let ownerAlive = true;
    notice("只读模式禁止修改", true, () => ownerAlive);
    assert.equal(noticeEl.reflowCount >= 1, true, "Toast 入场前须强制回流以稳定触发 220ms 缩放淡入");
    assert.equal(noticeEl.classList.contains("visible"), true);
    assert.equal(noticeEl.classList.contains("error"), true);
    assert.equal(noticeEl.popoverOpen, true);
    ownerAlive = false;
    syncNoticeOwner();
    assert.equal(noticeEl.classList.contains("visible"), false, "隐藏 Toast 应先移除 visible 触发 165ms 退场");
    assert.equal(noticeEl.classList.contains("error"), true, "退场期间须保留 error 类，防止错误提示淡出瞬间变灰");
    assert.equal(noticeEl.popoverOpen, true, "退场动画完成前不得提前 hidePopover() 切断动画");
    noticeEl.emit("transitionend", { propertyName: "opacity" });
    assert.equal(noticeEl.className, "", "transitionend 后须清空类名");
    assert.equal(noticeEl.popoverOpen, false, "transitionend 后须正式关闭 popover");

    // 2d) 退场中途重新弹出新 Toast：须取消旧退场监听，不把新 Toast 误关闭
    notice("第一条", false, () => ownerAlive);
    ownerAlive = false;
    syncNoticeOwner();
    assert.equal(noticeEl.popoverOpen, true);
    ownerAlive = true;
    notice("第二条", false, () => ownerAlive);
    noticeEl.emit("transitionend", { propertyName: "opacity" });
    assert.equal(noticeEl.classList.contains("visible"), true, "重弹新 Toast 后旧退场监听须已取消");
    assert.equal(noticeEl.popoverOpen, true);
    reducedMotion = true;
    ownerAlive = false;
    syncNoticeOwner();
    assert.equal(noticeEl.popoverOpen, false, "prefers-reduced-motion 下隐藏 Toast 应同步关闭 popover");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.matchMedia = prevMatchMedia;
  }
});

test("PC 端左侧会话列表方案 A（OPT-013 零逐帧重排纯 GPU 推栏）：反向红线、独立合成层 220ms/165ms、双路径分流、反向打断零回流与搜索框动效", async () => {
  const css = loadHarnessCss();

  // 1) CSS 反向红线 + 纯 GPU 合成层契约
  const sidebarEnteringDecls = css.getDeclarations(".workspace.sidebar-entering", { media: "min-width: 761px" });
  const sidebarClosingDecls = css.getDeclarations(".workspace.sidebar-closing", { media: "min-width: 761px" });
  assert.equal(
    sidebarEnteringDecls.has("transition"),
    false,
    "红线：.workspace.sidebar-entering 严禁逐帧过渡 --sidebar-layout-width / grid-template-columns",
  );
  assert.equal(
    sidebarClosingDecls.has("transition"),
    false,
    "红线：.workspace.sidebar-closing 严禁逐帧过渡 --sidebar-layout-width / grid-template-columns",
  );
  const forbiddenTransitionPropRe = /(?:--sidebar-layout-width|--workspace-reader-track|grid-template-columns|padding-left|padding-right)/i;
  for (const rule of css.allRules) {
    const selText = Array.isArray(rule.selectors) ? rule.selectors.join(",") : String(rule.selector || "");
    if (!/(?:sidebar-entering|sidebar-closing)/.test(selText)) continue;
    for (const decl of rule.declarations || []) {
      if (decl.prop === "transition" || decl.prop === "transition-property") {
        assert.equal(
          forbiddenTransitionPropRe.test(decl.value),
          false,
          `红线：左侧栏推栏规则 ${selText} 禁止过渡布局属性（实得 ${decl.prop}: ${decl.value}）`,
        );
      }
    }
  }
  assert.equal(
    css.findRules(".workspace.sidebar-entering > .conversation > :is(.messages, .composer-area, .approval-area)", {
      media: "min-width: 761px",
    }).length,
    0,
    "红线：禁止 .workspace.sidebar-entering 期间逐帧过渡主会话 padding-left/right",
  );
  assert.equal(
    css.findRules(".workspace.sidebar-closing > .conversation > :is(.messages, .composer-area, .approval-area)", {
      media: "min-width: 761px",
    }).length,
    0,
    "红线：禁止 .workspace.sidebar-closing 期间逐帧过渡主会话 padding-left/right",
  );

  // 侧栏动画离流期间显式锁定主会话第 2 列与右栏第 3 列，防止网格自动排布错位且不干扰非动画双列宿主
  assert.equal(css.getDeclarationValue(".workspace.sidebar-entering > .conversation", "grid-column", { media: "min-width: 761px" }), "2");
  assert.equal(css.getDeclarationValue(".workspace.sidebar-closing > .conversation", "grid-column", { media: "min-width: 761px" }), "2");
  assert.equal(
    css.getDeclarationValue(".workspace.sidebar-closing > .workspace-reader", "grid-column", { media: "min-width: 761px" }),
    "3",
  );

  const sidebarClosingShellDecls = css.getDeclarations(".workspace.sidebar-closing > .sidebar", { media: "min-width: 761px" });
  assert.equal(sidebarClosingShellDecls.get("position"), "absolute", "桌面侧栏收起动画期间须脱离网格列流，防止主列逐帧重排");
  assert.equal(sidebarClosingShellDecls.get("top"), "0");
  assert.equal(sidebarClosingShellDecls.get("left"), "0");
  assert.equal(sidebarClosingShellDecls.get("bottom"), "0");
  assert.equal(sidebarClosingShellDecls.get("width"), "280px");
  assert.equal(sidebarClosingShellDecls.get("z-index"), "12");
  assert.equal(sidebarClosingShellDecls.get("pointer-events"), "none");
  assert.equal(sidebarClosingShellDecls.get("transform-origin"), "left center");
  assert.equal(sidebarClosingShellDecls.get("will-change"), "transform,opacity");

  const sidebarEnterStartDecls = css.getDeclarations(".workspace.sidebar-entering.sidebar-collapsed > .sidebar", {
    media: "min-width: 761px",
  });
  assert.equal(sidebarEnterStartDecls.get("opacity"), "0", "桌面侧栏展开起始态须通过 --motion-* 绑定透明度");
  assert.equal(
    sidebarEnterStartDecls.get("transform"),
    "scale(var(--motion-scale-from)) translate3d(calc(var(--motion-shift-panel) * -1),0,0)",
    "桌面侧栏展开起始态须通过 --motion-* 绑定左侧微缩放",
  );

  const sidebarEnterEndDecls = css.getDeclarations(".workspace.sidebar-entering:not(.sidebar-collapsed) > .sidebar", {
    media: "min-width: 761px",
  });
  assert.equal(sidebarEnterEndDecls.get("opacity"), "1");
  assert.equal(sidebarEnterEndDecls.get("transform"), "scale(1) translate3d(0,0,0)");
  assert.equal(
    sidebarEnterEndDecls.get("transition"),
    "transform var(--motion-enter-ms) var(--motion-ease-enter),opacity var(--motion-enter-ms) var(--motion-ease-enter)",
    "桌面侧栏展开态须仅走纯 GPU transform + opacity（220ms）",
  );

  const sidebarClosingEndDecls = css.getDeclarations(".workspace.sidebar-closing.sidebar-collapsed > .sidebar", {
    media: "min-width: 761px",
  });
  assert.equal(sidebarClosingEndDecls.get("opacity"), "0");
  assert.equal(
    sidebarClosingEndDecls.get("transform"),
    "scale(var(--motion-scale-from)) translate3d(calc(var(--motion-shift-panel) * -1),0,0)",
  );
  assert.equal(
    sidebarClosingEndDecls.get("transition"),
    "transform var(--motion-exit-ms) var(--motion-ease-exit),opacity var(--motion-exit-ms) var(--motion-ease-exit)",
    "桌面侧栏收起态须引用 --motion-exit-ms / --motion-ease-exit 同步微缩放与淡出（165ms）",
  );
  assert.equal(
    css.getDeclarationValue(".workspace.sidebar-entering:not(.sidebar-collapsed) > .sidebar", "transition", {
      media: "prefers-reduced-motion: reduce",
    }),
    "none",
  );
  assert.equal(
    css.getDeclarationValue(".workspace.sidebar-closing.sidebar-collapsed > .sidebar", "transition", {
      media: "prefers-reduced-motion: reduce",
    }),
    "none",
  );

  const sidebarActionDecls = css.getDeclarations(".sidebar-action", { media: null });
  assert.equal(sidebarActionDecls.get("display"), "grid", "侧栏新建/搜索槽须使用单格 Grid 保证交叉过渡期间 36px 恒高不跳动");
  assert.equal(sidebarActionDecls.get("grid-template-columns"), "minmax(0,1fr)");
  assert.equal(sidebarActionDecls.get("align-items"), "center");
  assert.equal(sidebarActionDecls.get("flex-shrink"), "0");
  assert.equal(sidebarActionDecls.get("margin-bottom"), "0");

  const searchEnterDecls = css.getDeclarations(".sidebar-search-control.sidebar-search-entering", { media: null });
  assert.equal(searchEnterDecls.get("transform-origin"), "right center");
  assert.equal(
    searchEnterDecls.get("animation"),
    "sidebar-search-in var(--motion-enter-ms) var(--motion-ease-enter) both",
    "侧栏搜索框弹入须引用 --motion-enter-ms / --motion-ease-enter",
  );

  const searchCloseDecls = css.getDeclarations(".sidebar-search-control.sidebar-search-closing", { media: null });
  assert.equal(searchCloseDecls.get("transform-origin"), "right center");
  assert.equal(
    searchCloseDecls.get("animation"),
    "sidebar-search-out var(--motion-exit-ms) var(--motion-ease-exit) forwards",
    "侧栏搜索框弹出须引用 --motion-exit-ms / --motion-ease-exit",
  );
  assert.equal(searchCloseDecls.get("pointer-events"), "none");

  // 2) 运行时状态机验证（加载真实 features/shell.js + features/shell-state.js + ui/panel-push-motion.js + ui/motion.js 执行 shell()）
  const anchorCalls = [];
  const preserveEntrySnapshots = [];
  let reducedMotion = false;
  let compactMatches = false;
  let mediaListener = null;
  let autoCloseState = [];
  let searchValue = "";
  const timers = [];
  const makeNode = (extra = {}) => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const styles = new Map();
    let reflows = 0;
    return {
      hidden: false,
      inert: false,
      disabled: false,
      value: "",
      dataset: {},
      offsetWidth: 280,
      clientWidth: 280,
      focused: 0,
      style: {
        values: styles,
        getPropertyValue: k => styles.get(k) ?? "",
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      append() {},
      remove() {},
      focus() {
        this.focused += 1;
      },
      querySelector() {
        return this;
      },
      getBoundingClientRect() {
        reflows += 1;
        return { width: this.clientWidth || 280 };
      },
      get reflowCount() {
        return reflows;
      },
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => {
          const on = f ?? !classes.has(x);
          if (on) classes.add(x);
          else classes.delete(x);
          return on;
        },
        contains: x => classes.has(x),
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev, detail = {}) {
        const event = { target: this, ...detail };
        for (const fn of [...(listeners.get(ev) || [])]) fn(event);
      },
      ...extra,
    };
  };
  const nodes = new Map([
    [".workspace", makeNode({ clientWidth: 1400 })],
    ["#session-sidebar", makeNode({ clientWidth: 280 })],
    [".sidebar-backdrop", makeNode()],
    [".conversation", makeNode({ clientWidth: 1120 })],
    ["#open-sidebar", makeNode()],
    ["#sidebar-content", makeNode()],
    ["#sidebar-search", makeNode()],
    ["#sidebar-search-control", makeNode({ hidden: true })],
    ["#sidebar-search-toggle", makeNode()],
    ["#sidebar-type-filter", makeNode()],
    ["#sidebar-view-toggle", makeNode()],
    ["#new-chat", makeNode()],
  ]);
  const $ = sel => {
    if (!nodes.has(sel)) nodes.set(sel, makeNode());
    return nodes.get(sel);
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": { openVideoPreview() {} },
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        prepareRemoteTunnelAccess() {},
        remoteChannelRoutes: () => [],
        requestRemote: async () => ({}),
      },
      "platform.js": { isAndroidContainer: () => false, openAndroidBrowser() {}, postPlatformMessage() {} },
      "session-menu.js": {
        mountSessionMenu: () => ({
          dispose() {},
          updateContext() {},
          close() {},
          hasBackgroundTasks: () => false,
          getSubagentsSnapshot: () => null,
        }),
      },
      "background-tasks.js": {
        backgroundTaskCount: () => 0,
        normalizeBackgroundTasks: () => [],
        watchTaskList: () => ({ value: () => ({ items: [] }), dispose() {}, refresh() {} }),
      },
      "session-tools.js": { mountSessionTools: () => ({ dispose() {}, updateContext() {}, open() {}, openSubagents() {} }) },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/dialog.js": { confirmAction: async () => false },
      "ui/dom.js": { $ },
      "ui/icons.js": { icon: () => makeNode(), productLogoSrc: () => "" },
      "ui/input.js": { applySearchInput: () => ({ sync() {} }) },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": { activePopup: null, closePopup() {}, fitPopup() {}, openPopup() {}, togglePopup() {} },
      "ui/select.js": { setSelectOptions() {} },
      "core/actions.js": {
        closeComposerMenus() {},
        loadModels: async () => {},
        mutate: async () => ({}),
        renderSidebar() {},
        requireAuthentication() {},
        updateComposer() {},
      },
      "core/lazy-page.js": { SETTINGS_PAGE_PRELOAD_DEPS: [], mountLazyPage() {}, loadDeferredModule: (_key, load) => load(0) },
      "core/overlay-coordinator.js": { handleOverlayEscape() {} },
      "core/pane-registry.js": {
        disposeAllConversationPanes() {},
        getMainConversationPane: () => null,
        notifyAllPanesWorkspaceVisibility() {},
      },
      "core/state.js": {
        app: makeNode(),
        getConnected: () => true,
        getNativeConnectionVersion: () => 1,
        session: { device: { id: "dev-1" }, capabilities: {} },
        setSession() {},
        setPageVisible() {},
        getSidebar: () => ({ preferences: { mode: "project" } }),
      },
      "features/api.js": { api: async () => ({}) },
      "features/main-navigation.js": { disposeMainNavigation() {}, mountMainNavigation() {} },
      "features/appearance/theme.js": { appearance: { theme: "dark" } },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance() {} },
      "features/approval-state.js": { setApprovalSignature() {} },
      "features/composer/claude-usage.js": { fitClaudeUsageTip() {}, resetClaudeUsage() {}, syncClaudeUsage() {} },
      "features/composer/composer-menus.js": { fitApprovalArea() {} },
      "features/composer/composer.js": { syncPendingFeedbackTimer() {} },
      "features/composer/creation-state.js": { creationInstanceId: "", creationProject: null, syncNewChatProjectPicker() {} },
      "features/composer/draft-restore.js": { clearPrivateInputs: async () => {} },
      "features/composer/metrics.js": {
        closeContextUsageTip() {},
        fitComposerMetrics() {},
        fitContextUsageTip() {},
        resetComposerMetrics() {},
      },
      "features/composer/model-catalog.js": { syncBackendModels() {} },
      "features/composer/permissions.js": { updateComposerPermissions() {} },
      "features/composer/prompt-editor.js": { resizeEditorInput() {}, syncRequestedPromptEndFocus() {} },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog() {}, syncBackendSkills() {} },
      "features/composer/session-composer.js": { createSessionComposer() {} },
      "features/conversation/conversation-pane.js": {
        createSessionPanel: () => ({
          setVisible() {},
          updateComposer() {},
          widthAnchor: {
            preserve: fn => {
              anchorCalls.push("preserve");
              const wsNode = nodes.get(".workspace");
              // 真实模拟 widthAnchor.preserve 入口先读 clientWidth 时看到的 workspace.classList 状态，
              // 用于校验反向打断进入 preserve 前 sidebar-entering / sidebar-closing 未被提前篡改引发回流闪跳。
              preserveEntrySnapshots.push({
                entering: wsNode?.classList.contains("sidebar-entering") === true,
                closing: wsNode?.classList.contains("sidebar-closing") === true,
                collapsed: wsNode?.classList.contains("sidebar-collapsed") === true,
              });
              fn();
            },
            beginDrag: () => anchorCalls.push("begin"),
            endDrag: () => anchorCalls.push("end"),
            dispose() {},
          },
          composerScroll: null,
          taskPlanScroll: null,
          refs: { messages: makeNode() },
          state: { thread: null },
          threadId: "",
          creating: false,
        }),
      },
      "features/conversation/history.js": { createMainSessionPanelCallbacks: () => ({}) },
      "features/conversation/history-view.js": { syncMessagesEmptyState() {} },
      "features/conversation/pending-store.js": { savePending() {} },
      "features/conversation/receipt-context.js": { syncReceiptNotices() {} },
      "features/quotes/render.js": { closeQuotePreviewPopover() {} },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays() {}, syncMobileQuoteDock() {} },
      "features/conversation/receipt-registry.js": { syncReceiptSelection() {} },
      "features/conversation/selection-state.js": { welcomeNode: () => makeNode() },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/messages/media-state.js": { openImagePreview() {} },
      "features/messages/message-edit.js": { editingMessage: null, updateMessageEditor() {} },
      "features/messages/subagents.js": { createSubagentIcon: () => makeNode(), subagentName: () => "" },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/notifications.js": { setPendingNotificationOpen() {} },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        anyBackendConnected: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
        isTransportConnected: () => true,
        privateInputScope: () => "scope",
        sideThreadsEnabled: () => false,
        subagentsEnabled: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection-state.js": {
        connectionRttDescription: "",
        currentChannelMeasurements: () => [],
        loginPageCleanup: null,
        markMessageChannelUnavailable() {},
        setAuthenticationRequired() {},
        stream: null,
      },
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        creationLocationText: () => "",
        newChatBackendOptions: () => [],
      },
      "features/session/open-in.js": { mountWorkspaceOpenIn: () => ({ dispose() {} }) },
      "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
      "features/session/login.js": { showLogin() {} },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        stopRelatedSessionTimers() {},
        syncSideThreadUnread() {},
      },
      "features/session/related.js": {
        adoptRelatedMenu() {},
        createDesktopSideThread() {},
        loadRelatedThreads: async () => ({}),
        openRelatedThread: async () => {},
        ownsRelatedOperation: () => false,
        rememberTransientHistory() {},
        restoreRelatedOperations() {},
        returnToParentSession: async () => {},
        runRelatedOperation() {},
        syncRelatedSessionLayout() {},
      },
      "features/session/side-panel.js": { syncRequestedSideInput() {} },
      "features/session/thread-cache.js": { relatedMenuCache: new Map(), scheduleReadingPosition() {}, workspaceViewCache: null },
      "features/session/thread-display.js": { syncRelatedModelDisplay() {} },
      "features/sidebar/actions.js": {
        changeSidebar: async () => {},
        openWorkspaceFileContextMenu() {},
        renameSidebarThread() {},
        sidebarBusy: false,
        sidebarFilters: {},
      },
      "features/sidebar/filters.js": { renderSessionFilter() {} },
      "features/sidebar/list-state.js": {
        applySidebarThreadBackgroundTasks: () => false,
        markSidebarThreadReadLocally() {},
        search: "",
        setSearch: v => {
          searchValue = v;
        },
      },
      "features/sidebar/search-auto-close.js": {
        createSidebarSearchAutoClose: () => ({
          onOpenStateChange: v => autoCloseState.push(v),
          closeNowIfEmpty() {},
          dispose() {},
        }),
      },
    },
    globals: {
      performance: { now: () => 1000 },
      window: {
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        dispatchEvent() {},
        addEventListener() {},
        removeEventListener() {},
      },
      document: { querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
      matchMedia: q => ({
        get matches() {
          return q.includes("prefers-reduced-motion") ? reducedMotion : compactMatches;
        },
        addEventListener(_t, fn) {
          if (!q.includes("prefers-reduced-motion")) mediaListener = fn;
        },
        removeEventListener() {},
      }),
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout: t => {
        if (t) t.cleared = true;
      },
    },
  });
  trackLoader(loader);
  const [shellState, { shell }] = await Promise.all([
    loader.importModule("features/shell-state.js"),
    loader.importModule("features/shell.js"),
  ]);
  shell();
  const ws = nodes.get(".workspace");
  const sidebarEl = nodes.get("#session-sidebar");
  const convEl = nodes.get(".conversation");
  const toggleBtn = nodes.get("#open-sidebar");
  const searchToggle = nodes.get("#sidebar-search-toggle");
  const searchControl = nodes.get("#sidebar-search-control");
  const searchInput = nodes.get("#sidebar-search");
  const newChatBtn = nodes.get("#new-chat");

  // 2a) 路径 A1（1400px 未缩窄）：点击收起，首帧一次性切终态列宽 + 单次 widthAnchor.preserve + 子块纯 GPU 平移，sidebarEl.transitionend 后清类与 CSS 变量
  toggleBtn.onclick();
  assert.equal(shellState.desktopSidebarOpen, false);
  assert.deepEqual(
    preserveEntrySnapshots.at(-1),
    { entering: false, closing: false, collapsed: false },
    "稳态收起进入 widthAnchor.preserve 前不得提前挂载 sidebar-closing",
  );
  assert.equal(ws.classList.contains("sidebar-closing"), true, "桌面收起应挂载 sidebar-closing 播放 165ms 纯 GPU 退场");
  assert.equal(ws.classList.contains("sidebar-collapsed"), true);
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), true, "路径 A1 收起左侧栏须启用纯 GPU FLIP 子块平移");
  assert.equal(convEl.classList.contains("push-motion-gpu-shift-from"), false);
  assert.equal(convEl.style.getPropertyValue("--push-shift-from"), "79px");
  assert.equal(convEl.style.getPropertyValue("transform"), "", ".conversation 外壳自身严禁设置内联 transform");
  assert.deepEqual(anchorCalls, ["preserve"], "方案 A 收起仅走单次 preserve，不再挂 beginDrag 逐帧锚点锁");
  assert.equal(timers.at(-1).ms, MOTION_EXIT_FALLBACK_MS, "收起兜底定时器须统一对齐 MOTION_EXIT_FALLBACK_MS (205ms)");
  sidebarEl.emit("transitionend", { propertyName: "transform" });
  assert.equal(ws.classList.contains("sidebar-closing"), false);
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), false, "动画结束后须移除 push-motion-gpu-shift");
  assert.equal(convEl.style.getPropertyValue("--push-shift-from"), "", "动画结束后须清除 --push-shift-from");
  assert.equal(convEl.style.getPropertyValue("--push-motion-duration"), "", "动画结束后须清除 --push-motion-duration");
  assert.equal(convEl.style.getPropertyValue("--push-motion-easing"), "", "动画结束后须清除 --push-motion-easing");
  assert.equal(convEl.style.getPropertyValue("transform"), "", "动画结束后 .conversation 外壳仍无内联 transform");

  // 2b) 点击展开：挂 sidebar-entering 并移除 sidebar-collapsed，路径 A1 反向位移 -79px，统一对齐 MOTION_ENTER_FALLBACK_MS (280ms)
  toggleBtn.onclick();
  assert.equal(shellState.desktopSidebarOpen, true);
  assert.deepEqual(
    preserveEntrySnapshots.at(-1),
    { entering: false, closing: false, collapsed: true },
    "稳态展开进入 widthAnchor.preserve 前不得提前挂载 sidebar-entering",
  );
  assert.equal(ws.classList.contains("sidebar-entering"), true, "桌面展开应挂载 sidebar-entering 播放 220ms 纯 GPU 入场");
  assert.equal(ws.classList.contains("sidebar-collapsed"), false);
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), true);
  assert.equal(convEl.style.getPropertyValue("--push-shift-from"), "-79px");
  assert.equal(timers.at(-1).ms, MOTION_ENTER_FALLBACK_MS, "展开兜底定时器须统一对齐 MOTION_ENTER_FALLBACK_MS (280ms)");

  // 2c) 展开中途反向打断立刻点收起：进入 preserve 前不得提前篡改 sidebar-entering/sidebar-closing，sidebarEl 零中间强制回流，无缝切到 sidebar-closing
  const sidebarReflowsBeforeReverse = sidebarEl.reflowCount;
  toggleBtn.onclick();
  assert.deepEqual(
    preserveEntrySnapshots.at(-1),
    { entering: true, closing: false, collapsed: false },
    "[P1-3] 反向打断进入 widthAnchor.preserve 前须保留原 sidebar-entering 且不得提前挂载 sidebar-closing，防止入口读 clientWidth 闪跳",
  );
  assert.equal(shellState.desktopSidebarOpen, false);
  assert.equal(ws.classList.contains("sidebar-entering"), false);
  assert.equal(ws.classList.contains("sidebar-closing"), true);
  assert.equal(sidebarEl.reflowCount, sidebarReflowsBeforeReverse, "反向打断不得对侧栏插入中间态强制回流防止位置闪跳");

  // 2d) 跨 760px 断点切入手机模式：瞬时收敛桌面过渡类并彻底清理 push-motion-gpu-shift
  compactMatches = true;
  mediaListener();
  assert.equal(ws.classList.contains("sidebar-closing"), false);
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), false, "跨断点切换须彻底清理主会话 GPU 平移状态");

  // 2d-2) 切回窄桌面屏（1000px）走路径 A2（single-reflow-slide）：展开左栏使正文从 950 缩窄至 672，首帧单次 preserve 且不挂 push-motion-gpu-shift
  compactMatches = false;
  ws.clientWidth = 1000;
  mediaListener();
  const preservesBeforeA2 = anchorCalls.length;
  toggleBtn.onclick();
  assert.equal(shellState.desktopSidebarOpen, true);
  assert.equal(ws.classList.contains("sidebar-entering"), true);
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), false, "窄屏缩窄路径 A2 不得对 .conversation 挂载 GPU 平移");
  assert.equal(anchorCalls.length, preservesBeforeA2 + 1, "路径 A2 须由 widthAnchor.preserve 执行首帧单次滚动锚点校准");
  sidebarEl.emit("transitionend", { propertyName: "transform" });
  assert.equal(ws.classList.contains("sidebar-entering"), false);
  // 恢复收起状态供后续 2f 测试从关闭 -> 展开
  toggleBtn.onclick();
  sidebarEl.emit("transitionend", { propertyName: "transform" });

  // 2e) 侧栏搜索输入框：单击搜索图标 220ms 弹入并聚焦，再次点击播放 165ms 退场同时 #new-chat 淡入回归，中途重开无缝打断
  reducedMotion = false;
  searchToggle.onclick();
  assert.equal(searchControl.hidden, false);
  assert.equal(newChatBtn.hidden, true);
  assert.equal(
    searchControl.classList.contains("sidebar-search-entering"),
    true,
    "点击搜索须挂载 sidebar-search-entering 播放 220ms 微缩放淡入",
  );
  assert.equal(searchInput.focused, 1, "展开搜索框须立即聚焦输入框");
  searchControl.emit("animationend", { animationName: "sidebar-search-in" });
  assert.equal(searchControl.classList.contains("sidebar-search-entering"), false);

  // 点击关闭搜索：先挂 sidebar-search-closing + inert 并显示 #new-chat 轻柔淡入，animationend 后才真正隐藏搜索框
  searchToggle.onclick();
  assert.equal(searchControl.hidden, false, "165ms 退场动画完成前搜索框不得立即 display:none");
  assert.equal(searchControl.inert, true);
  assert.equal(searchControl.classList.contains("sidebar-search-closing"), true);
  assert.equal(newChatBtn.hidden, false);
  assert.equal(newChatBtn.classList.contains("sidebar-new-chat-entering"), true);
  // 退场中途立刻再次点开搜索：取消收起动画并无缝重新进入
  searchToggle.onclick();
  assert.equal(searchControl.classList.contains("sidebar-search-closing"), false);
  assert.equal(searchControl.classList.contains("sidebar-search-entering"), true);
  assert.equal(searchControl.inert, false);
  assert.equal(newChatBtn.hidden, true);
  // 再次正常关闭并触发 animationend 收尾
  searchToggle.onclick();
  searchControl.emit("animationend", { animationName: "sidebar-search-out" });
  newChatBtn.emit("animationend", { animationName: "sidebar-new-chat-in" });
  assert.equal(searchControl.hidden, true, "sidebar-search-out 结束后应正式隐藏搜索框");
  assert.equal(searchControl.classList.contains("sidebar-search-closing"), false);
  assert.equal(newChatBtn.classList.contains("sidebar-new-chat-entering"), false);

  // 2f) prefers-reduced-motion 下桌面侧栏与搜索框均跳过过渡直接同步完成
  reducedMotion = true;
  toggleBtn.onclick();
  assert.equal(shellState.desktopSidebarOpen, true);
  assert.equal(ws.classList.contains("sidebar-entering"), false, "减少动效时桌面侧栏展开须跳过过渡动画");
  assert.equal(convEl.classList.contains("push-motion-gpu-shift"), false);
  assert.equal(anchorCalls.at(-1), "preserve");
  searchToggle.onclick();
  assert.equal(searchControl.hidden, false);
  assert.equal(searchControl.classList.contains("sidebar-search-entering"), false, "减少动效时搜索框展开须跳过过渡");
  searchToggle.onclick();
  assert.equal(searchControl.hidden, true, "减少动效时搜索框关闭须同步隐藏");
  assert.equal(searchControl.classList.contains("sidebar-search-closing"), false);
  assert.deepEqual(autoCloseState.slice(0, 2), [true, false]);
});

test("[W5-4 回归] api.openChange 列表新对象引用直接命中、跨分区回退（含旧缓存清理）及异步切换中止竞态", async () => {
  const revA = "1".repeat(64);
  const revB = "2".repeat(64);
  const desktopChangeRequests = [];
  const h = await harness({
    desktop: true,
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "/repo",
            revision: revA,
            truncated: false,
            files: [
              { path: "src/app.js", section: "unstaged", status: "M" },
              { path: "src/staged-only.js", section: "staged", status: "M" },
            ],
          }),
        };
      }
      desktopChangeRequests.push(reqBody);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const opened = "${reqBody.section}:${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  // 1) 列表同 key 新对象引用直接命中：acceptList 用 listResponse 新对象替换 selectedFile 后，openChange 必须按 detailKey 比对返回 true 并渲染详情。
  const directOk = await h.api.openChange("src/app.js", { section: "unstaged" });
  assert.equal(directOk, true, "同 key 列表新对象引用命中时 api.openChange 须返回 true");
  assert.equal(h.tablist.children.length, 1, "命中变更后标签应保留，不得误判失败并关闭");
  assert.equal(desktopChangeRequests.length, 1);
  assert.equal(desktopChangeRequests[0].path, "src/app.js");
  assert.equal(desktopChangeRequests[0].section, "unstaged");
  const directDiff = h.views.children[0].querySelector(".session-tools-diff");
  assert.ok(directDiff, "直接命中后必须真正渲染 .session-tools-diff 差异视图");
  assert.equal(directDiff.dataset.quoteFilePath, "src/app.js");
  assert.equal(directDiff.dataset.quoteDiffSection, "unstaged");
  assert.match(directDiff.textContent, /const opened = "unstaged:src\/app\.js"/);

  // 2) 跨分区回退命中：请求默认 unstaged 分区但变更实际在 staged 时，acceptList 不得提前递增 detailEpoch 误杀跨分区匹配。
  const fallbackOk = await h.api.openChange("src/staged-only.js", { section: "unstaged" });
  assert.equal(fallbackOk, true, "跨分区回退命中 staged 变更时 api.openChange 须返回 true");
  assert.equal(h.tablist.children.length, 2, "跨分区命中后应保留新打开的变更标签");
  assert.equal(desktopChangeRequests.length, 2);
  assert.equal(desktopChangeRequests[1].path, "src/staged-only.js");
  assert.equal(desktopChangeRequests[1].section, "staged");
  const fallbackDiff = h.views.children[1].querySelector(".session-tools-diff");
  assert.ok(fallbackDiff, "跨分区回退命中后必须渲染实际分区 diff");
  assert.equal(fallbackDiff.dataset.quoteFilePath, "src/staged-only.js");
  assert.equal(fallbackDiff.dataset.quoteDiffSection, "staged");
  assert.match(fallbackDiff.textContent, /const opened = "staged:src\/staged-only\.js"/);

  // 3) 所有分区均无差异的文件：仍须返回 false，不请求详情且自动关闭临时空标签。
  const missingOk = await h.api.openChange("src/no-diff.js", { section: "unstaged" });
  assert.equal(missingOk, false, "全部分区均无差异时 api.openChange 须返回 false 供降级打开文件");
  assert.equal(h.tablist.children.length, 2, "无差异文件的临时空标签应自动关闭");
  assert.equal(desktopChangeRequests.length, 2, "无差异文件不得发起 /api/workspace/change 请求");
  h.api.dispose();

  // 4) 移动端共享单实例：验证「旧分区缓存存在时的跨分区回退」以及「异步刷新期间用户真正切换到另一文件 / 关闭页面时中止返回 false」。
  const deferredListCalls = [];
  const mobileChangeRequests = [];
  let mobileFiles = [{ path: "src/moved.js", section: "unstaged", status: "M" }];
  let mobileRev = revA;
  let holdList = false;
  let ignoreListAbort = false;
  const waitForListCalls = async count => {
    for (let i = 0; i < 20 && deferredListCalls.length < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(deferredListCalls.length, count, `应捕获到 ${count} 次挂起的 /api/workspace/changes 请求`);
  };

  const m = await harness({
    desktop: false,
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        const makeResp = () => ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "/repo",
            revision: mobileRev,
            truncated: false,
            files: mobileFiles.map(item => ({ ...item })),
          }),
        });
        if (!holdList) return makeResp();
        return await new Promise((resolve, reject) => {
          const entry = {
            signal: init?.signal || null,
            resolve: () => resolve(makeResp()),
          };
          deferredListCalls.push(entry);
          if (!ignoreListAbort) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                reject(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          }
        });
      }
      mobileChangeRequests.push(reqBody);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: mobileRev,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const mobile = "${reqBody.section}:${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  // 4a) 先打开 src/moved.js（unstaged）使其写入详情缓存，随后该文件移至 staged，再以 unstaged 打开须成功跨分区回退返回 true。
  assert.equal(await m.api.openChange("src/moved.js", { section: "unstaged" }), true);
  mobileFiles = [{ path: "src/moved.js", section: "staged", status: "M" }];
  mobileRev = revB;
  const movedFallbackOk = await m.api.openChange("src/moved.js", { section: "unstaged" });
  assert.equal(movedFallbackOk, true, "旧分区缓存失效但目标仍在另一分区时，清理旧缓存不得递增 detailEpoch 误杀跨分区回退");
  assert.equal(mobileChangeRequests.at(-1).section, "staged");
  assert.match(m.workspace.querySelector(".session-tools-diff")?.textContent || "", /mobile = "staged:src\/moved\.js"/);

  // 4b) 异步刷新期间用户真正切换到另一文件：旧 openChange 必须中止返回 false、不请求旧文件 diff、且不误关新目标详情。
  mobileFiles = [
    { path: "src/first.js", section: "unstaged", status: "M" },
    { path: "src/second.js", section: "unstaged", status: "M" },
  ];
  mobileRev = "3".repeat(64);
  holdList = true;
  const beforeRaceRequests = mobileChangeRequests.length;
  const firstPromise = m.api.openChange("src/first.js", { section: "unstaged" });
  await waitForListCalls(1);
  const secondPromise = m.api.openChange("src/second.js", { section: "unstaged" });
  await waitForListCalls(2);
  assert.equal(deferredListCalls[0].signal?.aborted, true, "切换到新文件时应中止前一次挂起的列表请求");
  const firstResult = await firstPromise;
  assert.equal(firstResult, false, "异步刷新期间用户切换到另一文件时，旧 openChange 必须中止并返回 false");
  deferredListCalls[1].resolve();
  const secondResult = await secondPromise;
  assert.equal(secondResult, true, "新目标 openChange 不得被旧请求返 false 误关，须成功返回 true");
  const raceDiffRequests = mobileChangeRequests.slice(beforeRaceRequests);
  assert.deepEqual(
    raceDiffRequests.map(item => item.path),
    ["src/second.js"],
    "竞态中止的旧目标绝不能再发 /api/workspace/change 请求",
  );
  const mobileDiff = m.workspace.querySelector(".session-tools-diff");
  assert.ok(mobileDiff, "新目标详情容器必须保持渲染");
  assert.equal(mobileDiff.dataset.quoteFilePath, "src/second.js");
  assert.match(mobileDiff.textContent, /mobile = "unstaged:src\/second\.js"/);

  // 4c) 即使挂起的旧列表响应未抛 AbortError 而强行返回，目标语义主键与 detailEpoch 守卫仍须拦截旧调用返回 false。
  ignoreListAbort = true;
  const beforeLateResolveRequests = mobileChangeRequests.length;
  const lateFirstPromise = m.api.openChange("src/first.js", { section: "unstaged" });
  await waitForListCalls(3);
  const lateSecondPromise = m.api.openChange("src/second.js", { section: "unstaged" });
  await waitForListCalls(4);
  deferredListCalls[2].resolve();
  assert.equal(await lateFirstPromise, false, "切走目标后旧列表迟到回包仍须由语义主键与代次守卫拦截返回 false");
  deferredListCalls[3].resolve();
  assert.equal(await lateSecondPromise, true);
  assert.deepEqual(
    mobileChangeRequests.slice(beforeLateResolveRequests).map(item => item.path),
    ["src/second.js"],
    "迟到回包的旧目标绝不能发起 /api/workspace/change",
  );

  // 4d) 异步刷新期间用户关闭页面：须中止返回 false 且不再请求详情。
  ignoreListAbort = false;
  const beforeCloseRequests = mobileChangeRequests.length;
  const closingPromise = m.api.openChange("src/first.js", { section: "unstaged" });
  await waitForListCalls(5);
  m.api.closeAllMobileScreens();
  assert.equal(await closingPromise, false, "异步刷新期间退出全屏页时 openChange 须中止返回 false");
  assert.equal(mobileChangeRequests.length, beforeCloseRequests, "退出页面后不得继续拉取差异详情");
  m.api.dispose();
});

test("[Fix-2 / P1-6 & P2-3 回归] 桌面端并发双击同一变更文件不销毁标签且保留骨架，移动端切上下文与切任务/子智能体后迟到 openChange 不误关新页", async () => {
  const revA = "a".repeat(64);
  const revB = "b".repeat(64);

  // 1) 桌面端并发双击同一变更文件（标签尚不存在 -> 请求 1 hadExisting=false，请求 2 紧随其后）：
  //    旧请求 1 返回 false 时，既不得 closeTab 销毁正在加载的标签，也不得清空请求 2 正在展示的加载骨架。
  const desktopDeferredLists = [];
  const desktopChangeRequests = [];
  let desktopIgnoreAbort = false;
  const waitForCalls = async (bucket, count) => {
    for (let i = 0; i < 30 && bucket.length < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(bucket.length, count, `应捕获到 ${count} 次挂起的 /api/workspace/changes 请求`);
  };

  const h = await harness({
    desktop: true,
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        return await new Promise((resolve, reject) => {
          const entry = {
            signal: init?.signal || null,
            resolve: (files = [{ path: "src/double-click.js", section: "unstaged", status: "M" }], revision = revA) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision,
                  truncated: false,
                  files,
                }),
              }),
          };
          desktopDeferredLists.push(entry);
          if (!desktopIgnoreAbort) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                reject(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          }
        });
      }
      desktopChangeRequests.push(reqBody);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const loaded = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  // 1a) 标准 AbortError 路径：请求 1 被请求 2 中止并返回 false，标签和请求 2 骨架均须完好保留
  const firstDoubleClick = h.api.openChange("src/double-click.js", { section: "unstaged" });
  await waitForCalls(desktopDeferredLists, 1);
  assert.equal(h.tablist.children.length, 1, "首次 openChange 应创建 1 个变更标签");

  const secondDoubleClick = h.api.openChange("src/double-click.js", { section: "unstaged" });
  await waitForCalls(desktopDeferredLists, 2);
  assert.equal(desktopDeferredLists[0].signal?.aborted, true, "第二次双击同文件时应中止前一次列表请求");

  const firstDoubleClickOk = await firstDoubleClick;
  assert.equal(firstDoubleClickOk, false, "被新点击取代的旧 openChange 须返回 false");
  assert.equal(h.tablist.children.length, 1, "旧请求 1 返回 false 绝不能反杀关闭请求 2 正在加载的标签");
  const viewNode = h.views.children[0];
  assert.ok(viewNode?.querySelector(".ui-skel"), "旧请求 1 的 targetEpoch 已过期，绝不能清空请求 2 正在显示的骨架");

  desktopDeferredLists[1].resolve();
  assert.equal(await secondDoubleClick, true, "请求 2 须成功完成加载并返回 true");
  assert.equal(h.tablist.children.length, 1);
  assert.deepEqual(
    desktopChangeRequests.map(r => r.path),
    ["src/double-click.js"],
  );
  const loadedDiff = viewNode.querySelector(".session-tools-diff");
  assert.ok(loadedDiff, "请求 2 完成后须渲染完整 diff 视图");
  assert.match(loadedDiff.textContent, /const loaded = "src\/double-click\.js"/);

  // 1b) 忽略 AbortError 的迟到回包路径：新建第二个文件的双击并发，即便请求 1 强行回包也不得销毁标签或清空骨架
  desktopIgnoreAbort = true;
  const lateFirst = h.api.openChange("src/double-click-late.js", { section: "unstaged" });
  await waitForCalls(desktopDeferredLists, 3);
  const lateSecond = h.api.openChange("src/double-click-late.js", { section: "unstaged" });
  await waitForCalls(desktopDeferredLists, 4);
  desktopDeferredLists[2].resolve([{ path: "src/double-click-late.js", section: "unstaged", status: "M" }], revB);
  assert.equal(await lateFirst, false, "迟到回包的旧请求须返回 false");
  assert.equal(h.tablist.children.length, 2, "迟到旧请求不得反杀新标签");
  const lateViewNode = h.views.children[1];
  assert.ok(lateViewNode?.querySelector(".ui-skel"), "迟到旧请求绝不得清空请求 2 正在显示的骨架");
  desktopDeferredLists[3].resolve([{ path: "src/double-click-late.js", section: "unstaged", status: "M" }], revB);
  assert.equal(await lateSecond, true);
  assert.ok(lateViewNode.querySelector(".session-tools-diff"));
  h.api.dispose();

  // 2) 移动端切上下文 / 切后台任务 / 切子智能体后，迟到 openChange 返回 false 不得误关新页面
  const mobileDeferredLists = [];
  let mobileFiles = [{ path: "src/ctx-old.js", section: "unstaged", status: "M" }];
  const m = await harness({
    desktop: false,
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        return await new Promise(resolve => {
          mobileDeferredLists.push({
            signal: init?.signal || null,
            resolve: (files = mobileFiles) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision: revA,
                  truncated: false,
                  files,
                }),
              }),
          });
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const mobile = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  // 2a) 纯 updateContext() 切上下文（不触发其他 open()）：
  //     在 thread-1 挂起 openChange（模拟无 AbortError 迟到回包），切到 thread-2 调用 updateContext()，
  //     随后释放 thread-1 的迟到 openChange 返回 false，绝不能再次触发 mobile.hide()！
  m.state.threadId = "thread-ctx-1";
  m.api.updateContext();
  const staleCtxOnlyChange = m.api.openChange("src/ctx-old.js", { section: "unstaged" });
  await waitForCalls(mobileDeferredLists, 1);
  const filesRenderer = m.renderers.find(r => r.kind === "files");
  assert.ok(filesRenderer, "移动端应已挂载共享文件页实例");

  m.state.threadId = "thread-ctx-2";
  m.api.updateContext();
  const closeCallsAfterSwitchOnly = filesRenderer.calls.filter(c => c[0] === "close").length;
  mobileDeferredLists[0].resolve([]);
  assert.equal(await staleCtxOnlyChange, false, "切上下文后的迟到 openChange 须返回 false");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsAfterSwitchOnly,
    "updateContext() 自身必须推进 mobileOpenChangeEpoch，禁止旧上下文迟到 openChange 返回 false 后再次调用 mobile.hide()",
  );

  // 2a-2) 切上下文后立即打开新上下文文件页，旧上下文迟到 openChange 同样不得误关新页面
  m.state.threadId = "thread-ctx-3";
  m.api.updateContext();
  const staleCtxChange = m.api.openChange("src/ctx-old-2.js", { section: "unstaged" });
  await waitForCalls(mobileDeferredLists, 2);

  m.state.threadId = "thread-ctx-4";
  m.api.updateContext();
  m.api.open("files");
  const closeCallsBeforeStale = filesRenderer.calls.filter(c => c[0] === "close").length;
  mobileDeferredLists[1].resolve([]);
  assert.equal(await staleCtxChange, false, "切上下文后的迟到 openChange 须返回 false");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeStale,
    "旧上下文迟到 openChange 返回 false 绝不能调用 mobile.hide 误关新上下文文件页",
  );

  // 2b) 发起 openChange 挂起期间切到移动端后台任务页与子智能体页，迟到 openChange 返回 false 同样不得误调 hide
  const staleTaskChange = m.api.openChange("src/before-task.js", { section: "unstaged" });
  await waitForCalls(mobileDeferredLists, 3);
  m.api.openTask({ id: "task-mobile-1", name: "后台任务" });
  const closeCallsBeforeTaskStale = filesRenderer.calls.filter(c => c[0] === "close").length;
  mobileDeferredLists[2].resolve([]);
  assert.equal(await staleTaskChange, false);
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeTaskStale,
    "taskPageFor 已推进 mobileOpenChangeEpoch，迟到 openChange 不得再触发 mobile.hide",
  );

  const staleSubagentChange = m.api.openChange("src/before-subagents.js", { section: "unstaged" });
  await waitForCalls(mobileDeferredLists, 4);
  m.api.openSubagents();
  const closeCallsBeforeSubagentStale = filesRenderer.calls.filter(c => c[0] === "close").length;
  mobileDeferredLists[3].resolve([]);
  assert.equal(await staleSubagentChange, false);
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeSubagentStale,
    "openSubagents 已推进 mobileOpenChangeEpoch，迟到 openChange 不得再触发 mobile.hide",
  );

  m.api.dispose();
});

test("[Fix2-2 / P1-3] 桌面端并发双击「已无差异」新变更文件自动关闭临时标签不残留空标签，已确认命中的标签后续无差异不误关", async () => {
  const revA = "c".repeat(64);
  const revB = "d".repeat(64);
  const deferredLists = [];
  let currentFiles = [];
  let currentRev = revA;

  const waitForCalls = async (bucket, count) => {
    for (let i = 0; i < 30 && bucket.length < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(bucket.length, count, `应捕获到 ${count} 次挂起的 /api/workspace/changes 请求`);
  };

  const h = await harness({
    desktop: true,
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        return await new Promise((resolve, reject) => {
          deferredLists.push({
            signal: init?.signal || null,
            resolve: (files = currentFiles, revision = currentRev) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision,
                  truncated: false,
                  files,
                }),
              }),
          });
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: currentRev,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const diff = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  // 1) 并发双击尚无标签且已无差异的新变更文件：
  //    请求 1 建临时标签（provisionalChange=true），请求 2 复用该标签时不能因 hadExisting=true 跳过关标签。
  const click1 = h.api.openChange("src/gone.js", { section: "unstaged" });
  await waitForCalls(deferredLists, 1);
  assert.equal(h.tablist.children.length, 1, "首次 openChange 应先建临时变更标签");

  const click2 = h.api.openChange("src/gone.js", { section: "unstaged" });
  await waitForCalls(deferredLists, 2);
  assert.equal(deferredLists[0].signal?.aborted, true);
  assert.equal(await click1, false, "被新点击中止的请求 1 返回 false");
  assert.equal(h.tablist.children.length, 1, "请求 1 过期中止时不得提前销毁请求 2 正在加载的标签");

  // 请求 2 确认该文件确实无差异返回空列表 -> 必须自动关闭临时空标签
  deferredLists[1].resolve([], revA);
  assert.equal(await click2, false, "请求 2 确认无差异时须返回 false");
  assert.equal(h.tablist.children.length, 0, "并发双击已无差异新变更文件后必须自动关闭临时标签，绝不残留空标签");

  // 2) 已确认命中真实差异的标签清除 provisionalChange，后续即便文件无差异也不误关既有标签
  currentFiles = [{ path: "src/confirmed.js", section: "unstaged", status: "M" }];
  const confirmedOpen = h.api.openChange("src/confirmed.js", { section: "unstaged" });
  await waitForCalls(deferredLists, 3);
  deferredLists[2].resolve(currentFiles, revA);
  assert.equal(await confirmedOpen, true, "命中真实差异时须返回 true 并清除 provisionalChange");
  assert.equal(h.tablist.children.length, 1);

  currentFiles = [];
  currentRev = revB;
  const reopenAfterClean = h.api.openChange("src/confirmed.js", { section: "unstaged" });
  await waitForCalls(deferredLists, 4);
  deferredLists[3].resolve([], revB);
  assert.equal(await reopenAfterClean, false);
  assert.equal(h.tablist.children.length, 1, "已确认存在过的既有变更标签在后续无差异时不得被误关");

  h.api.dispose();
});

test("[Fix2-2 / P1-4 & P2-7] 移动端异步 openChange 期间返回不泄漏 mobileOverride，且返回后经 popstate 重进变更页不被迟到旧请求反杀", async () => {
  const revA = "e".repeat(64);
  const deferredLists = [];
  const listRequestBodies = [];
  const overlayEvents = [];
  let ignoreAbort = true;

  const waitForCalls = async (bucket, count, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (bucket.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(bucket.length, count, `应捕获到 ${count} 次 /api/workspace/changes 请求`);
  };

  const m = await harness({
    desktop: false,
    onMobileOverlayChange: active => overlayEvents.push(active),
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        listRequestBodies.push(reqBody);
        return await new Promise((resolve, reject) => {
          deferredLists.push({
            body: reqBody,
            signal: init?.signal || null,
            resolve: (files = []) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision: revA,
                  truncated: false,
                  files,
                }),
              }),
          });
          if (!ignoreAbort) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                reject(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          }
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const mobile = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  m.state.threadId = "thread-main-1";
  m.api.updateContext();

  // 1) [P1-4] 移动端发起跨项目 openChange（挂起列表请求），在异步等待期间通过页面内返回退出覆盖层：
  //    因 mobileSwitchDepth 不再跨越 await，onOverlayChange(false) 必须立即清空 mobileOverride 并推进 mobileOpenChangeEpoch。
  const crossOpen = m.api.openChange("src/cross-leak.js", { section: "unstaged", projectId: "proj-cross-99" });
  await waitForCalls(deferredLists, 1);
  assert.equal(listRequestBodies[0].projectId, "proj-cross-99", "首次跨项目 openChange 须携带跨项目上下文");
  assert.equal(overlayEvents.at(-1), true, "同步切页阶段应激活移动端覆盖层");

  // 模拟用户在异步加载期间触发 Android 返回（直达 requestBack -> hidePage -> finishPageExit -> onOverlayChange(false)）
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  assert.equal(overlayEvents.at(-1), false, "页面内返回后移动端覆盖层应退出");

  // 随即打开主会话自身的文件页与变更页：上下文必须已恢复为 thread-main-1，绝不能泄漏 proj-cross-99！
  const filesRenderer = m.renderers.find(r => r.kind === "files");
  assert.ok(filesRenderer, "移动端应已挂载共享文件页实例");
  assert.equal(
    filesRenderer.options.getContext().threadId,
    "thread-main-1",
    "退出跨项目变更页后 mobileOverride 必须立即清零恢复主会话 threadId",
  );
  assert.equal(filesRenderer.options.getContext().projectId || "", "", "退出跨项目变更页后不得残留 projectId 覆写");

  m.api.open("changes");
  await waitForCalls(deferredLists, 2);
  assert.equal(listRequestBodies[1].threadId, "thread-main-1", "重开主会话变更页须请求主会话 threadId 而非泄漏的跨项目");
  assert.equal(listRequestBodies[1].projectId, undefined);
  const closeCallsBeforeLateCross = filesRenderer.calls.filter(c => c[0] === "close").length;

  // 释放前一次跨项目迟到回包 -> 须返回 false 且不得误关当前已打开的主会话变更页
  deferredLists[0].resolve([]);
  assert.equal(await crossOpen, false);
  assert.equal(overlayEvents.at(-1), true, "旧跨项目 openChange 迟到返回 false 不得关闭新打开的主会话变更页");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeLateCross,
    "旧跨项目 openChange 迟到返回 false 不得再次触发 mobile.hide()",
  );
  deferredLists[1].resolve([{ path: "src/main-file.js", section: "unstaged", status: "M" }]);

  // 先退回主会话清理历史状态，准备测试 [P2-7]
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  assert.equal(overlayEvents.at(-1), false);

  // 2) [P2-7] 页面内返回退出变更页后，用户随即经浏览器 popstate 重进变更页（未经过 api.open / api.openChange），
  //    前一次迟到的 openChange 返回 false 绝不得调用 mobile.hide() 反杀经 popstate 重进的变更页！
  // 先正常打开一次变更页以获取当前 navigationOwner + contextKey 的合法 elvesTools 路由对象
  m.api.open("changes");
  await waitForCalls(deferredLists, 3);
  const savedChangesRouteState = { ...(m.history.state || {}) };
  assert.ok(savedChangesRouteState.elvesTools?.owner, "应已写入带 navigationOwner 的 elvesTools 历史路由");
  deferredLists[2].resolve([{ path: "src/popstate-target.js", section: "unstaged", status: "M" }]);
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  assert.equal(overlayEvents.at(-1), false);

  // 发起新的 openChange（挂起列表请求，忽略 abort 模拟迟到回包）
  const popRaceOpen = m.api.openChange("src/popstate-target.js", { section: "unstaged" });
  await waitForCalls(deferredLists, 4);
  assert.equal(overlayEvents.at(-1), true);

  // 用户在页面内点返回退出（触发 onOverlayChange(false) -> 递增 mobileOpenChangeEpoch）
  const detailBackBtn = m.workspace.querySelector(".session-tools-file-screen")?.querySelector(".session-tools-back");
  assert.ok(detailBackBtn, "应存在变更详情页返回按钮");
  detailBackBtn.emit("click");
  assert.equal(overlayEvents.at(-1), false, "点击详情页返回按钮应退出移动端变更覆盖层");

  // 用户随即通过浏览器前进 / popstate 重进变更页
  for (const fn of [...(m.windowListeners.get("popstate") || [])]) {
    fn({ state: savedChangesRouteState });
  }
  assert.equal(overlayEvents.at(-1), true, "popstate 重进变更页后覆盖层应重新激活");
  const closeCallsBeforePopStale = filesRenderer.calls.filter(c => c[0] === "close").length;

  // 此时前一次挂起的 openChange 迟到回包返回无差异（触发 openChange 返回 false）
  deferredLists[3].resolve([]);
  assert.equal(await popRaceOpen, false, "被页面内返回中断的旧 openChange 须返回 false");
  assert.equal(overlayEvents.at(-1), true, "onOverlayChange(false) 推进代次后，迟到旧 openChange 绝不能反杀经 popstate 重进的变更页");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforePopStale,
    "迟到旧 openChange 绝不能调用 mobile.hide() 关闭 popstate 重进后的变更页",
  );

  m.api.dispose();
});

test("[StructFix-3 / 用例 1] 移动端 openChange 挂起期间返回：保留 165ms 异步退场动画与主会话回焦，不被 AbortError 微任务强刷砍断", async () => {
  const revA = "1".repeat(64);
  const deferredLists = [];
  const overlayEvents = [];
  const exitRecords = [];
  const restoreFocusCalls = [];

  const createAsyncMobileScreenMocks = () => ({
    exitMobileScreen: (el, opts = {}) => {
      const record = {
        el,
        opts,
        animate: opts?.animate !== false,
        active: false,
        finished: false,
        flushed: false,
        cancelled: false,
        complete() {},
      };
      exitRecords.push(record);
      if (opts?.animate === false) {
        if (el) {
          el.hidden = true;
          el.inert = true;
        }
        record.finished = true;
        opts?.onFinish?.();
        return { active: false, flush() {}, cancel() {} };
      }
      if (el) el.inert = true;
      let done = false;
      const handle = {
        active: true,
        flush() {
          if (done) return;
          done = true;
          handle.active = false;
          record.active = false;
          record.flushed = true;
          record.finished = true;
          if (el) el.hidden = true;
          opts?.onFinish?.(handle);
        },
        cancel() {
          if (done) return;
          done = true;
          handle.active = false;
          record.active = false;
          record.cancelled = true;
        },
      };
      record.active = true;
      record.complete = () => {
        if (done) return;
        done = true;
        handle.active = false;
        record.active = false;
        record.finished = true;
        if (el) el.hidden = true;
        opts?.onFinish?.(handle);
      };
      return handle;
    },
    restoreMobileScreenFocus: (trg, ws) => {
      restoreFocusCalls.push({ trigger: trg, workspace: ws });
    },
  });

  const waitForCalls = async (bucket, count) => {
    for (let i = 0; i < 30 && bucket.length < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    assert.equal(bucket.length, count, `应捕获到 ${count} 次挂起的 /api/workspace/changes 请求`);
  };

  const m = await harness({
    desktop: false,
    onMobileOverlayChange: active => overlayEvents.push(active),
    mobileScreenMocks: createAsyncMobileScreenMocks(),
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        return await new Promise((resolve, reject) => {
          deferredLists.push({
            body: reqBody,
            signal: init?.signal || null,
            resolve: (files = []) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision: revA,
                  truncated: false,
                  files,
                }),
              }),
          });
          // 还原真实 fetch：changesController.abort() 后同 tick 微任务抛出 AbortError
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const mobile = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  m.state.threadId = "thread-async-1";
  m.api.updateContext();

  // 1) 发起跨项目 openChange 并挂起于网络请求
  const openPromise = m.api.openChange("src/async-exit.js", { section: "unstaged", projectId: "proj-async-1" });
  await waitForCalls(deferredLists, 1);
  const filesRenderer = m.renderers.find(r => r.kind === "files");
  assert.ok(filesRenderer, "移动端应已挂载共享文件页实例");
  assert.equal(filesRenderer.options.getContext().projectId, "proj-async-1", "加载期间跨项目覆写应生效");
  assert.equal(overlayEvents.at(-1), true, "加载期间覆盖层应处于激活态");

  const closeCallsBeforeBack = filesRenderer.calls.filter(c => c[0] === "close").length;
  const panel = m.workspace.querySelector(".session-tools-screen");
  const detailPanel = m.workspace.querySelector(".session-tools-file-screen");
  const detailBackBtn = detailPanel?.querySelector(".session-tools-back");
  assert.ok(panel && detailPanel && detailBackBtn, "应存在变更列表页、详情页及详情返回按钮");

  // 2) 挂起期间用户点击返回触发 requestBack() -> hidePage()
  detailBackBtn.emit("click");

  assert.equal(deferredLists[0].signal?.aborted, true, "逻辑关闭应立即中止在途变更列表请求");
  const detailExit = exitRecords.find(r => r.el === detailPanel && r.animate);
  const panelExit = exitRecords.find(r => r.el === panel && r.animate);
  assert.ok(detailExit && panelExit, "requestBack 必须为详情页与列表页启动异步退场动画");
  assert.equal(panelExit.active, true, "异步退场启动后 panel 退场句柄须处于活跃态");
  assert.equal(panel.hidden, false, "退场动画播完前 panel 须保持可见");
  assert.equal(
    filesRenderer.options.getContext().projectId,
    "proj-async-1",
    "165ms 退场播放期间不得提前清空 mobileOverride，避免退场画面闪变标题/内容",
  );

  // 3) 等待同 tick AbortError 微任务回流：因 onOverlayExitStart 已在 abort 前递增代次，外层绝不能调 mobile.hide()
  assert.equal(await openPromise, false, "被用户返回中断的 openChange 须返回 false");
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(panelExit.flushed, false, "AbortError 微任务绝不得经 mobile.hide() 强刷 flush() 砍断列表退场动画");
  assert.equal(detailExit.flushed, false, "AbortError 微任务绝不得经 mobile.hide() 强刷 flush() 砍断详情退场动画");
  assert.equal(panelExit.active, true, "等待微任务后列表退场动画仍应平滑进行中");
  assert.equal(panel.hidden, false, "退场动画结束前 panel 不得被 0ms 强隐");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeBack,
    "外层绝不能因 AbortError 再次调用 mobile.hide() 强关",
  );
  assert.equal(restoreFocusCalls.length, 0, "退场动画结束前尚未触发主会话回焦");
  assert.equal(overlayEvents.at(-1), true, "165ms 视觉退场未结束前覆盖层仍应维持激活态");

  // 4) 模拟 165ms 异步退场动画自然完成 -> 干净收尾、恢复焦点并清零 mobileOverride
  detailExit.complete();
  panelExit.complete();

  assert.equal(panel.hidden, true, "退场动画完成后 panel 应隐藏");
  assert.equal(detailPanel.hidden, true, "退场动画完成后 detailPanel 应隐藏");
  assert.equal(overlayEvents.at(-1), false, "退场动画完成后应触发 onOverlayChange(false)");
  assert.equal(restoreFocusCalls.length, 1, "restoreFocus 不得被误置为 false，动画完成后须恢复主会话焦点");
  assert.equal(restoreFocusCalls[0].trigger, m.trigger, "回焦目标应为主会话 trigger");
  assert.equal(filesRenderer.options.getContext().threadId, "thread-async-1", "动画完成后须清零 mobileOverride 恢复主会话 threadId");
  assert.equal(filesRenderer.options.getContext().projectId || "", "", "动画完成后不得残留跨项目 projectId");

  // 5) 对照组：用户未点返回、文件真实无差异返回空列表时，外层仍须立即收起并清零 mobileOverride
  const missingOpen = m.api.openChange("src/already-clean.js", { section: "unstaged", projectId: "proj-async-2" });
  await waitForCalls(deferredLists, 2);
  deferredLists[1].resolve([]);
  assert.equal(await missingOpen, false, "无差异文件 openChange 须返回 false");
  assert.equal(overlayEvents.at(-1), false, "无差异场景仍应立即收起移动端覆盖层");
  assert.equal(filesRenderer.options.getContext().threadId, "thread-async-1", "无差异自动关闭后应清零 mobileOverride");
  assert.equal(filesRenderer.options.getContext().projectId || "", "", "无差异自动关闭后不得残留跨项目覆写");

  m.api.dispose();
});

test("[StructFix-3 / 用例 2] 移动端跨项目 openChange 异步退场期内 popstate 重进：取消退场并清零旧 mobileOverride，旧迟到请求不反杀且边界退出全部闭合", async () => {
  const revA = "2".repeat(64);
  const deferredLists = [];
  const listRequestBodies = [];
  const overlayEvents = [];
  const exitRecords = [];
  const restoreFocusCalls = [];

  const createAsyncMobileScreenMocks = () => ({
    exitMobileScreen: (el, opts = {}) => {
      const record = {
        el,
        opts,
        animate: opts?.animate !== false,
        active: false,
        finished: false,
        flushed: false,
        cancelled: false,
        complete() {},
      };
      exitRecords.push(record);
      if (opts?.animate === false) {
        if (el) {
          el.hidden = true;
          el.inert = true;
        }
        record.finished = true;
        opts?.onFinish?.();
        return { active: false, flush() {}, cancel() {} };
      }
      if (el) el.inert = true;
      let done = false;
      const handle = {
        active: true,
        flush() {
          if (done) return;
          done = true;
          handle.active = false;
          record.active = false;
          record.flushed = true;
          record.finished = true;
          if (el) el.hidden = true;
          opts?.onFinish?.(handle);
        },
        cancel() {
          if (done) return;
          done = true;
          handle.active = false;
          record.active = false;
          record.cancelled = true;
        },
      };
      record.active = true;
      record.complete = () => {
        if (done) return;
        done = true;
        handle.active = false;
        record.active = false;
        record.finished = true;
        if (el) el.hidden = true;
        opts?.onFinish?.(handle);
      };
      return handle;
    },
    restoreMobileScreenFocus: (trg, ws) => {
      restoreFocusCalls.push({ trigger: trg, workspace: ws });
    },
  });

  const waitForCalls = async (bucket, count, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (bucket.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(bucket.length, count, `应捕获到 ${count} 次 /api/workspace/changes 请求`);
  };

  const m = await harness({
    desktop: false,
    onMobileOverlayChange: active => overlayEvents.push(active),
    mobileScreenMocks: createAsyncMobileScreenMocks(),
    requestRemote: async (reqPath, init) => {
      const reqBody = init?.body ? JSON.parse(init.body) : {};
      if (String(reqPath).includes("/api/workspace/changes")) {
        listRequestBodies.push(reqBody);
        return await new Promise(resolve => {
          // 刻意忽略 abort，模拟底层迟到回包在 popstate 重进之后才抵达
          deferredLists.push({
            body: reqBody,
            signal: init?.signal || null,
            resolve: (files = []) =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  root: "/repo",
                  revision: revA,
                  truncated: false,
                  files,
                }),
              }),
          });
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          root: "/repo",
          revision: revA,
          path: reqBody.path,
          section: reqBody.section,
          kind: "text",
          diff: `@@ -1,1 +1,2 @@\n const keep = 1;\n+const mobile = "${reqBody.path}";\n`,
          truncated: false,
        }),
      };
    },
  });

  m.state.threadId = "thread-pop-main";
  m.api.updateContext();

  // 1) 主会话先打开一次变更页获取带 navigationOwner 与主会话 contextKey 的合法历史路由，随后完成退场回主会话
  m.api.open("changes");
  await waitForCalls(deferredLists, 1);
  const savedMainRouteState = { ...(m.history.state || {}) };
  assert.ok(savedMainRouteState.elvesTools?.owner, "应已写入带 navigationOwner 的主会话 elvesTools 路由");
  deferredLists[0].resolve([{ path: "src/main-a.js", section: "unstaged", status: "M" }]);

  const panel = m.workspace.querySelector(".session-tools-screen");
  const detailPanel = m.workspace.querySelector(".session-tools-file-screen");
  const filesRenderer = m.renderers.find(r => r.kind === "files");
  assert.ok(panel && detailPanel && filesRenderer);

  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const initialExit = exitRecords.at(-1);
  assert.equal(initialExit?.active, true, "主会话变更页退出应进入异步退场");
  initialExit.complete();
  assert.equal(overlayEvents.at(-1), false, "主会话变更页退场完成后应恢复主会话");

  // 2) 发起跨项目 openChange 并挂起于网络请求
  const crossOpen = m.api.openChange("src/cross-reenter.js", { section: "unstaged", projectId: "proj-cross-99" });
  await waitForCalls(deferredLists, 2);
  assert.equal(listRequestBodies[1].projectId, "proj-cross-99", "跨项目 openChange 须携带 proj-cross-99");
  assert.equal(filesRenderer.options.getContext().projectId, "proj-cross-99");
  assert.equal(overlayEvents.at(-1), true);

  // 3) 挂起期间用户触发返回启动异步退场（onFinish 尚未触发）
  const exitCountBeforeBack = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const activeExits = exitRecords.slice(exitCountBeforeBack);
  const detailExit = activeExits.find(r => r.el === detailPanel && r.animate);
  const panelExit = activeExits.find(r => r.el === panel && r.animate);
  assert.ok(detailExit && panelExit, "跨项目 openChange 返回应启动异步退场");
  assert.equal(panelExit.active, true);
  assert.equal(detailExit.active, true);

  // 4a) 在 onFinish 触发前，若浏览器 popstate 指向已过期的跨项目路由，绝不得借滞留 mobileOverride 复活跨项目页
  const expiredCrossRouteState = {
    elvesTools: {
      ...savedMainRouteState.elvesTools,
      context: JSON.stringify(["test-device", "scope-a", ["project", "proj-cross-99"]]),
    },
  };
  for (const fn of [...(m.windowListeners.get("popstate") || [])]) {
    fn({ state: expiredCrossRouteState });
  }
  assert.equal(panelExit.cancelled, false, "过期跨项目路由不得取消当前在途退场或复活旧跨项目页");
  assert.equal(panelExit.active, true, "拒绝过期跨项目路由后退场动画仍应继续进行");

  // 4b) 在 onFinish 触发前，浏览器触发 popstate 重进主会话变更页路由
  const overlayEventsLenBeforePop = overlayEvents.length;
  for (const fn of [...(m.windowListeners.get("popstate") || [])]) {
    fn({ state: savedMainRouteState });
  }

  assert.equal(panelExit.cancelled, true, "165ms 退场期内经 popstate 重进必须调用 pageExitHandle.cancel()");
  assert.equal(panelExit.flushed, false, "popstate 重进绝不能经 updateContext -> hideChangesImmediate 强刷 flush()");
  assert.equal(detailExit.cancelled, true, "重进列表页时须同步取消残留的 detailExitHandle");
  assert.equal(detailPanel.hidden, true, "取消残留详情退场后 detailPanel 须立即隐藏");
  assert.equal(
    filesRenderer.options.getContext().threadId,
    "thread-pop-main",
    "popstate 重进主会话路由时必须立即清零旧跨项目 mobileOverride 并恢复主会话 threadId",
  );
  assert.equal(filesRenderer.options.getContext().projectId || "", "", "重进后绝不得滞留旧跨项目 projectId");
  assert.equal(overlayEvents.length, overlayEventsLenBeforePop, "取消退场重进不得触发假 onOverlayChange(false) 抖动");
  assert.equal(overlayEvents.at(-1), true);

  // 重进后的列表刷新请求必须携带主会话 threadId，绝非泄漏的 proj-cross-99
  await waitForCalls(deferredLists, 3);
  assert.equal(listRequestBodies[2].threadId, "thread-pop-main", "重进后刷新须请求主会话 threadId");
  assert.equal(listRequestBodies[2].projectId, undefined, "重进后刷新绝不得携带过期 projectId");
  deferredLists[2].resolve([{ path: "src/main-reentered.js", section: "unstaged", status: "M" }]);

  // 5) 此时旧跨项目 openChange 迟到回包返回空列表（resolve 为 false），绝不得误关新重进的主会话变更页
  const closeCallsBeforeLate = filesRenderer.calls.filter(c => c[0] === "close").length;
  deferredLists[1].resolve([]);
  assert.equal(await crossOpen, false, "被返回中断的旧跨项目 openChange 须返回 false");
  assert.equal(overlayEvents.at(-1), true, "旧跨项目 openChange 迟到返回 false 绝不能关闭经 popstate 重进的变更页");
  assert.equal(panel.hidden, false, "重进后的变更页须保持可见");
  assert.equal(
    filesRenderer.calls.filter(c => c[0] === "close").length,
    closeCallsBeforeLate,
    "旧跨项目 openChange 迟到返回 false 绝不能调用 mobile.hide()",
  );

  // 6) 额外闭合验证：165ms 异步退场期内外部调用 closeAllMobileScreens / updateContext 切会话 / hideMobileOverlays
  // 6a) closeAllMobileScreens 立即结算在途退场并清零 mobileOverride
  const crossCloseAll = m.api.openChange("src/close-all.js", { section: "unstaged", projectId: "proj-cross-closeall" });
  await waitForCalls(deferredLists, 4);
  const exitCountBeforeCloseAll = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const closeAllPanelExit = exitRecords.slice(exitCountBeforeCloseAll).find(r => r.el === panel && r.animate);
  assert.equal(closeAllPanelExit?.active, true);
  const focusCountBeforeCloseAll = restoreFocusCalls.length;
  m.api.closeAllMobileScreens();
  assert.equal(closeAllPanelExit.flushed, true, "退场期内调用 closeAllMobileScreens 应立即 flush 结算退场");
  assert.equal(m.api.hasMobileOverlay(), false, "closeAllMobileScreens 后 mobileToolsOverlayActive 须为 false");
  assert.equal(filesRenderer.options.getContext().threadId, "thread-pop-main", "closeAllMobileScreens 须清零 mobileOverride");
  assert.equal(restoreFocusCalls.length, focusCountBeforeCloseAll, "closeAllMobileScreens 静默收起不应抢焦");
  deferredLists[3].resolve([]);
  assert.equal(await crossCloseAll, false);

  // 6b) 退场期内切主会话 updateContext 立即结算退场、清零 mobileOverride，且迟到请求不反杀
  const crossSwitchCtx = m.api.openChange("src/switch-ctx.js", { section: "unstaged", projectId: "proj-cross-ctx" });
  await waitForCalls(deferredLists, 5);
  const exitCountBeforeSwitch = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const switchPanelExit = exitRecords.slice(exitCountBeforeSwitch).find(r => r.el === panel && r.animate);
  assert.equal(switchPanelExit?.active, true);
  m.state.threadId = "thread-pop-next";
  m.api.updateContext();
  assert.equal(switchPanelExit.flushed, true, "退场期内切主会话应立即 flush 结算旧退场");
  assert.equal(m.api.hasMobileOverlay(), false);
  assert.equal(filesRenderer.options.getContext().threadId, "thread-pop-next", "切会话后 mobileOverride 须清零并切至新会话");
  assert.equal(filesRenderer.options.getContext().projectId || "", "");
  deferredLists[4].resolve([]);
  assert.equal(await crossSwitchCtx, false);

  // 6c) 退场期内 hideMobileOverlays 立即结算退场并清零 mobileOverride
  const crossHideOverlays = m.api.openChange("src/hide-overlays.js", { section: "unstaged", projectId: "proj-cross-hide" });
  await waitForCalls(deferredLists, 6);
  const exitCountBeforeHide = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const hidePanelExit = exitRecords.slice(exitCountBeforeHide).find(r => r.el === panel && r.animate);
  assert.equal(hidePanelExit?.active, true);
  m.api.hideMobileOverlays();
  assert.equal(hidePanelExit.flushed, true, "退场期内调用 hideMobileOverlays 应立即 flush 结算退场");
  assert.equal(m.api.hasMobileOverlay(), false);
  assert.equal(filesRenderer.options.getContext().threadId, "thread-pop-next", "hideMobileOverlays 须清零 mobileOverride");
  assert.equal(filesRenderer.options.getContext().projectId || "", "");
  deferredLists[5].resolve([]);
  assert.equal(await crossHideOverlays, false);

  // 6d) 退场期内 removeThreadContext 删除当前会话：立即结算退场、清零 mobileOverride 且迟到请求不反杀
  const crossRemoveCtx = m.api.openChange("src/remove-ctx.js", { section: "unstaged", projectId: "proj-cross-remove" });
  await waitForCalls(deferredLists, 7);
  const exitCountBeforeRemove = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const removePanelExit = exitRecords.slice(exitCountBeforeRemove).find(r => r.el === panel && r.animate);
  assert.equal(removePanelExit?.active, true);
  m.api.removeThreadContext("thread-pop-next");
  assert.equal(removePanelExit.flushed, true, "退场期内删除当前会话须立即 flush 结算退场");
  assert.equal(m.api.hasMobileOverlay(), false);
  assert.equal(filesRenderer.options.getContext().projectId || "", "", "removeThreadContext 须清零 mobileOverride");
  deferredLists[6].resolve([]);
  assert.equal(await crossRemoveCtx, false);

  // 6e) 退场期内外部触发新跨项目 openChange：安全切至新跨项目且不被旧迟到请求误清或反杀
  m.state.threadId = "thread-pop-final";
  m.api.updateContext();
  const oldCrossOpen = m.api.openChange("src/old-cross.js", { section: "unstaged", projectId: "proj-cross-old" });
  await waitForCalls(deferredLists, 8);
  const exitCountBeforeReopen = exitRecords.length;
  for (const fn of [...(m.windowListeners.get("elves-native-back") || [])]) {
    fn({ defaultPrevented: false, preventDefault() {} });
  }
  const reopenOldExit = exitRecords.slice(exitCountBeforeReopen).find(r => r.el === panel && r.animate);
  assert.equal(reopenOldExit?.active, true);

  const newCrossOpen = m.api.openChange("src/new-cross.js", { section: "unstaged", projectId: "proj-cross-new" });
  await waitForCalls(deferredLists, 9);
  assert.equal(reopenOldExit.flushed, true, "跨项目切至另一新跨项目 openChange 时应冲刷旧退场");
  assert.equal(listRequestBodies[8].projectId, "proj-cross-new", "新跨项目 openChange 必须保持新 mobileOverride 不被旧退场回调误清");
  assert.equal(filesRenderer.options.getContext().projectId, "proj-cross-new");
  assert.equal(m.api.hasMobileOverlay(), true);

  deferredLists[7].resolve([]);
  assert.equal(await oldCrossOpen, false, "旧跨项目迟到请求须返回 false");
  assert.equal(m.api.hasMobileOverlay(), true, "旧跨项目迟到请求绝不能反杀新跨项目 openChange");
  assert.equal(filesRenderer.options.getContext().projectId, "proj-cross-new");

  deferredLists[8].resolve([{ path: "src/new-cross.js", section: "unstaged", status: "M" }]);
  assert.equal(await newCrossOpen, true, "新跨项目 openChange 应正常完成加载");

  m.api.dispose();
});

test("[F1-A / OPT-013 回归] 52px 主导航像素级公式、子块纯 GPU 平移与令牌隔离、退场期 widthBounds、ResizeObserver 防误掐及收尾顺序", async () => {
  // 1) [P1-1] 52px 主导航（1920/1868 与 1600/1548）像素级 classifyPushTransition 验证 + [P1-2 & P1-4] 原语令牌隔离与打断进度衔接
  let fakeNow = 1000;
  let sampleTransform = "";
  const prevPerf = globalThis.performance;
  const prevWin = globalThis.window;
  const unitLoader = createHarnessModuleLoader({
    globals: {
      performance: { now: () => fakeNow },
      window: {
        getComputedStyle: el => ({ transform: el?.dataset?.sample === "true" ? sampleTransform : "" }),
      },
    },
  });
  trackLoader(unitLoader);
  const { classifyPushTransition, applyConversationGpuShift, clearConversationGpuShift } =
    await unitLoader.importModule("ui/panel-push-motion.js");

  // 1a) 1920 视口 + 52px 主导航（hostWidth = 1868），sidebar = 280, reader = 480：
  //     打开右栏前：padStart = max(24, 1588 - 960 - 475) = 153 -> center = 280 + 153 + 475 = 908；
  //     打开右栏后：padStart = (1108 - 950) / 2 = 79 -> center = 280 + 79 + 475 = 834；
  //     精准位移 shiftX = -74（初始偏移 +74px，彻底消除原 26px 跳变）。
  const nav1920Open = classifyPushTransition({
    hostWidth: 1868,
    viewportWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1920Open.mode, "gpu-shift");
  assert.equal(nav1920Open.widthChanged, false);
  assert.equal(nav1920Open.mainColBefore, 1588);
  assert.equal(nav1920Open.mainColAfter, 1108);
  assert.equal(nav1920Open.shiftX, -74, "1920/1868 展开右栏须精确平移 -74px（零 26px 跳变）");

  const nav1920Close = classifyPushTransition({
    hostWidth: 1868,
    viewportWidth: 1920,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: true,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1920Close.mode, "gpu-shift");
  assert.equal(nav1920Close.shiftX, 74, "1920/1868 关闭右栏须精确平移 +74px");

  // 1b) 1600 视口 + 52px 主导航（hostWidth = 1548），sidebar = 280, reader = 480：
  //     无右栏收起左栏：收起前 padStart = max(24, 1268 - 800 - 475) = 24 (center = 779)；
  //     收起后 padStart = max(24, 1548 - 800 - 475) = 273 (center = 748) -> shiftX = -31；
  //     左栏收起态打开右栏：center 748 -> (1068 - 950)/2 + 475 = 534 -> shiftX = -214；
  //     左栏展开态打开右栏：eff 950 -> 740 -> single-reflow-slide。
  const nav1600LeftClose = classifyPushTransition({
    hostWidth: 1548,
    viewportWidth: 1600,
    sidebarOpenBefore: true,
    sidebarOpenAfter: false,
    readerOpenBefore: false,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1600LeftClose.mode, "gpu-shift");
  assert.equal(nav1600LeftClose.shiftX, -31, "1600/1548 无右栏收起左栏须精确平移 -31px");

  const nav1600LeftOpen = classifyPushTransition({
    hostWidth: 1548,
    viewportWidth: 1600,
    sidebarOpenBefore: false,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: false,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1600LeftOpen.mode, "gpu-shift");
  assert.equal(nav1600LeftOpen.shiftX, 31, "1600/1548 无右栏展开左栏须精确平移 +31px");

  const nav1600ReaderWithCollapsedLeft = classifyPushTransition({
    hostWidth: 1548,
    viewportWidth: 1600,
    sidebarOpenBefore: false,
    sidebarOpenAfter: false,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1600ReaderWithCollapsedLeft.mode, "gpu-shift");
  assert.equal(nav1600ReaderWithCollapsedLeft.shiftX, -214, "1600/1548 左栏收起态展开右栏须精确平移 -214px");

  const nav1600ReaderWithOpenLeft = classifyPushTransition({
    hostWidth: 1548,
    viewportWidth: 1600,
    sidebarOpenBefore: true,
    sidebarOpenAfter: true,
    readerOpenBefore: false,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidth: 480,
  });
  assert.equal(nav1600ReaderWithOpenLeft.mode, "single-reflow-slide");
  assert.equal(nav1600ReaderWithOpenLeft.effBefore, 950);
  assert.equal(nav1600ReaderWithOpenLeft.effAfter, 740);

  // 1c) [P1-2 & P1-4] applyConversationGpuShift / clearConversationGpuShift 令牌隔离 + 反向打断实测矩阵与时间戳估算
  const makeMiniEl = (cls = "", dataset = {}) => {
    const styles = new Map();
    const classes = new Set(cls.split(/\s+/).filter(Boolean));
    return {
      hidden: false,
      dataset,
      children: [],
      style: {
        values: styles,
        getPropertyValue: k => styles.get(k) ?? "",
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
      },
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
      },
      getBoundingClientRect() {
        return { width: 1000, height: 600 };
      },
    };
  };
  const mockConv = makeMiniEl("conversation");
  const mockShell = makeMiniEl("messages-shell");
  const mockMessages = makeMiniEl("messages");
  const mockTurn = makeMiniEl("turn", { sample: "true" });
  mockMessages.children.push(mockTurn);
  mockShell.children.push(mockMessages);
  mockConv.children.push(mockShell);

  // 无 getComputedStyle 矩阵时按内部时间戳估算剩余位移
  fakeNow = 1000;
  sampleTransform = "";
  const token1 = applyConversationGpuShift(mockConv, -74, { durationMs: 200 });
  assert.equal(typeof token1, "number");
  assert.equal(mockConv.classList.contains("push-motion-gpu-shift"), true);
  assert.equal(mockConv.classList.contains("push-motion-gpu-shift-from"), false);
  assert.equal(mockConv.style.getPropertyValue("--push-shift-from"), "74px");
  assert.equal(mockConv.style.getPropertyValue("transform"), "", "外壳绝不得设置内联 transform");

  // 经过 100ms（50% 进度，估算 currentTx = +37px），并发另一侧叠加 shiftX = -31px -> 新起点 37 - (-31) = +68px
  fakeNow = 1100;
  const token2 = applyConversationGpuShift(mockConv, -31, { durationMs: 200 });
  assert.ok(typeof token2 === "number" && token2 > token1, "新所有权令牌须严格递增");
  assert.equal(mockConv.style.getPropertyValue("--push-shift-from"), "68px", "无真实 getComputedStyle 时须按进度精确估算衔接位移");

  // 旧持有者 token1 结束释放：绝不得误掐当前持有者 token2！
  assert.equal(clearConversationGpuShift(mockConv, { token: token1 }), false, "过期令牌绝不得清除当前活跃 GPU 平移");
  assert.equal(mockConv.classList.contains("push-motion-gpu-shift"), true);
  assert.equal(mockConv.style.getPropertyValue("--push-shift-from"), "68px");

  // 若子块存在真实 getComputedStyle 矩阵（如 matrix(1, 0, 0, 1, 20, 0)），优先按实测矩阵计算打断起点：20 - 74 = -54px
  sampleTransform = "matrix(1, 0, 0, 1, 20, 0)";
  const token3 = applyConversationGpuShift(mockConv, 74, { durationMs: 165, previousToken: token2 });
  assert.equal(mockConv.style.getPropertyValue("--push-shift-from"), "-54px", "有真实计算矩阵时须优先按子块实测 translateX 无缝衔接");
  assert.equal(clearConversationGpuShift(mockConv, { token: token2 }), false);
  assert.equal(clearConversationGpuShift(mockConv, { token: token3 }), true, "当前持有者释放须彻底清理");
  assert.equal(mockConv.classList.contains("push-motion-gpu-shift"), false);
  assert.equal(mockConv.style.getPropertyValue("--push-shift-from"), "");
  assert.equal(mockConv.style.getPropertyValue("--push-motion-duration"), "");
  assert.equal(mockConv.style.getPropertyValue("--push-motion-easing"), "");
  void prevPerf;
  void prevWin;

  // 2) [P1-1, P1-4, P2-1] reader-layout.js 运行时沙箱：
  //    - 1920 视口 / 1868 hostWidth 精确计算 +74px；
  //    - 退场期 widthBounds() 不扣减折叠离流侧栏 280px（即便 sidebar.width = 268.8）；
  //    - ResizeObserver 仅观察 workspace 且在侧栏动画期未缩放 workspace 时不误掐并发动画；
  //    - 左右双栏并发令牌隔离，右栏先结束不误清左栏在途 GPU shift；
  //    - 关闭分支先 finishDrag(false) 再 planReaderPush + onSeparatorDblClick 先结算 readerMotion。
  const observedTargets = [];
  const resizeCallbacks = [];
  const timers = [];
  const makeEl = (tag, className = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const styles = new Map();
    const capturedPointers = new Set();
    const classes = new Set(
      String(className || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    return {
      tag,
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(c => classes.add(c));
      },
      textContent: text,
      innerHTML: "",
      children: [],
      parent: null,
      get parentElement() {
        return this.parent;
      },
      hidden: false,
      inert: false,
      disabled: false,
      isConnected: true,
      tabIndex: 0,
      scrollLeft: 0,
      clientWidth: 1868,
      width: 32,
      style: {
        values: styles,
        getPropertyValue: k => styles.get(k) ?? "",
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
      },
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, f) => {
          const on = f ?? !classes.has(n);
          if (on) classes.add(n);
          else classes.delete(n);
          return on;
        },
        contains: n => classes.has(n),
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this;
          this.children.push(n);
        }
      },
      insertBefore(child, ref) {
        if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
        child.parent = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      after(child) {
        if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
        child.parent = this.parent;
        this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child);
      },
      remove() {
        this.isConnected = false;
        if (this.parent) {
          this.parent.children = this.parent.children.filter(c => c !== this);
          this.parent = null;
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      setPointerCapture(id) {
        capturedPointers.add(id);
      },
      hasPointerCapture(id) {
        return capturedPointers.has(id);
      },
      releasePointerCapture(id) {
        capturedPointers.delete(id);
      },
      querySelector(sel) {
        const name = sel.replace(":scope > ", "").slice(1);
        return this.children.find(c => c.classList.contains(name)) || null;
      },
      getBoundingClientRect() {
        return { top: 10, right: 1896, width: this.width || 32, height: 32 };
      },
      scrollIntoView() {},
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, ev = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
    };
  };
  const workspace = makeEl("div", "workspace");
  workspace.clientWidth = 1868;
  const sidebar = makeEl("aside", "sidebar");
  sidebar.width = 280;
  const conversation = makeEl("main", "conversation");
  const header = makeEl("header", "conversation-header");
  const trigger = makeEl("button", "session-tools-trigger");
  header.append(trigger);
  conversation.append(header);
  workspace.append(sidebar, conversation);

  const state = { deviceId: "dev", cacheScope: "scope-f1a", threadId: "thread-f1a" };
  const dummyRenderer = () => ({ open() {}, updateContext() {}, hide() {}, close() {}, dispose() {}, setVisible() {} });
  const sandboxDoc = {
    activeElement: null,
    hidden: false,
    body: makeEl("body"),
    documentElement: { dataset: {} },
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const sandboxWin = {
    innerWidth: 1920,
    getComputedStyle: () => ({ getPropertyValue: () => "", display: "flex" }),
    matchMedia: q => ({
      matches: !q.includes("prefers-reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }),
    location: { href: "http://127.0.0.1:45222/" },
    addEventListener() {},
    removeEventListener() {},
  };
  sandboxWin.parent = sandboxWin;
  const storage = new Map();
  let sandboxNow = 5000;
  const sandboxLoader = createHarnessModuleLoader({
    mocks: {
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: async () => null, requestRemote: async () => ({}) },
      "session-files.js": {
        createWorkspaceBranch: () => makeEl("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: makeEl("div"), set() {}, clear() {} }),
        displayWorkspaceName: v => v,
        displayWorkspacePath: v => v,
        mountPreviewControlsScroll: () => ({ sync() {}, dispose() {} }),
        mountSessionFiles: dummyRenderer,
        setWorkspaceBranch: () => {},
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "platform.js": { isAndroidContainer: () => false },
      "ui/button.js": { createButton: (opts = {}) => makeEl("button", opts.className || "", opts.label || "") },
      "ui/icons.js": { icon: () => makeEl("span", "ui-icon") },
      "ui/input.js": {
        createSearchInput: () => ({ root: makeEl("div"), input: makeEl("input"), clear: makeEl("button"), sync() {}, dispose() {} }),
      },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: () => {}, closePopup: () => {}, openPopup: () => {}, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: () => {},
        cancelMobileScreenExit: () => {},
        clearMobileScreenRoutes: s => ({ ...(s || {}) }),
        enterMobileScreen: () => {},
        exitMobileScreen: (_el, _opts, onDone) => {
          onDone?.();
          return { cancel() {} };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: () => {},
        restoreMobileScreenFocus: () => {},
        stripRelatedReturnToParent: s => ({ ...(s || {}) }),
        trapMobileScreenTabFocus: () => false,
      },
      "task-views.js": { mountTaskLauncher: dummyRenderer, mountTaskView: dummyRenderer, mountMobileTaskView: dummyRenderer },
      "subagent-views.js": { mountSubagentsView: dummyRenderer, mountMobileSubagentsView: dummyRenderer },
    },
    globals: {
      document: sandboxDoc,
      window: sandboxWin,
      location: sandboxWin.location,
      performance: { now: () => sandboxNow },
      history: { state: null, pushState() {}, replaceState() {}, back() {} },
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame: () => {},
      setTimeout(fn, ms) {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout(t) {
        if (t) t.cleared = true;
      },
      ResizeObserver: class {
        constructor(cb) {
          resizeCallbacks.push(cb);
        }
        observe(target) {
          observedTargets.push(target);
        }
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
    },
  });
  trackLoader(sandboxLoader);
  const [{ mountSessionTools }, sandboxPushMotion] = await Promise.all([
    sandboxLoader.importModule("session-tools.js"),
    sandboxLoader.importModule("ui/panel-push-motion.js"),
  ]);
  const api = mountSessionTools({
    workspace,
    trigger,
    getContext: () => state,
    preserveHostWidth: fn => fn(),
  });
  const dock = workspace.children.at(-1);
  const [separator, toolbar] = dock.children;
  const toggle = header.children[1];

  // 2a) [P1-4] ResizeObserver 仅观察 workspace，绝不观察 .sidebar
  assert.deepEqual(observedTargets, [workspace], "reader-layout ResizeObserver 须仅观察 workspace，绝不观察 .sidebar");

  // 2b) [P1-1 & P1-2] 1920 视口 + 1868 hostWidth 展开右栏：初始偏移精准 +74px，外壳自身无 transform
  toggle.emit("click");
  assert.equal(workspace.classList.contains("workspace-reader-entering"), true);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true);
  assert.equal(conversation.style.getPropertyValue("--push-shift-from"), "74px", "1920/1868 展开右栏须为 +74px 零偏差");
  assert.equal(conversation.style.getPropertyValue("transform"), "");

  // 2c) [P1-4] 并发开合令牌隔离 + ResizeObserver 不误掐并发动画：
  //     右栏仍在 workspace-reader-entering 时，模拟左栏进入 sidebar-closing 并抢占新 GPU shift token
  sandboxNow = 5050;
  workspace.classList.add("sidebar-closing", "sidebar-collapsed");
  sidebar.width = 268.8; // 模拟 scale(0.96) 离流退场中的视觉包围盒宽度
  const leftToken = sandboxPushMotion.applyConversationGpuShift(conversation, -31, { durationMs: 165 });
  assert.equal(typeof leftToken, "number");
  // 侧栏动画期触发 ResizeObserver（workspace.clientWidth 未变）：绝不得误掐右栏或清除左栏 GPU shift！
  for (const cb of resizeCallbacks) cb([{ target: workspace }]);
  assert.equal(workspace.classList.contains("workspace-reader-entering"), true, "侧栏动画期冗余 ResizeObserver 回调不得掐断在途右栏动画");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true, "侧栏动画期冗余 ResizeObserver 回调不得清除左栏 GPU shift");

  // 右栏先结束 transitionend：只尝试释放右栏旧令牌，绝不得误清左栏在途 GPU shift！
  dock.emit("transitionend", { propertyName: "transform" });
  assert.equal(workspace.classList.contains("workspace-reader-entering"), false);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true, "右栏先结束时按旧令牌释放，绝不得误掐左栏仍活跃的 GPU 平移");

  // 左栏随后以自己的令牌释放：彻底清除 GPU shift
  assert.equal(sandboxPushMotion.clearConversationGpuShift(conversation, { token: leftToken }), true);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false);

  // 2d) [P1-4] 左栏处于 sidebar-closing + sidebar-collapsed 退场期且 sidebar.width = 268.8 时，
  //     widthBounds() 不得扣减已折叠离流侧栏的 268.8px / 280px！
  workspace.clientWidth = 1200;
  sandboxWin.innerWidth = 1252;
  separator.emit("keydown", { key: "End" });
  assert.equal(
    separator.getAttribute("aria-valuemax"),
    String(1200 - 360),
    "左栏退场折叠态（sidebar-collapsed + scale 268.8px）下 widthBounds 不得误扣 268.8px/280px",
  );
  assert.equal(separator.getAttribute("aria-valuenow"), String(1200 - 360));

  // 2e) [P2-1] 关闭分支先 finishDrag(false) 回滚临时拖拽宽度再 planReaderPush：
  //     先回到 1920/1868 且左栏展开态、偏好宽度 480px，开始拖拽到 860px（会缩窄触发 A2），不松手直接点击关闭
  workspace.classList.remove("sidebar-closing", "sidebar-collapsed");
  sidebar.width = 280;
  workspace.clientWidth = 1868;
  sandboxWin.innerWidth = 1920;
  separator.emit("dblclick"); // 恢复持久化 480px
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "480px");
  separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 9, clientX: 1400 });
  separator.emit("pointermove", { pointerId: 9, clientX: 1020 }); // 临时拖宽至 860px（未持久化）
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "860px");
  // 未松手直接触发关闭：先 finishDrag(false) 回滚至 480px，再 planReaderPush(false, 480) -> 精准命中路径 A1（shiftX = +74, --push-shift-from = -74px）
  toggle.emit("click");
  assert.equal(workspace.classList.contains("workspace-reader-resizing"), false, "关闭分支须先收敛拖拽态");
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "480px", "关闭分支须先回滚临时拖拽宽度");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true, "回滚至 480px 后应按未缩窄路径 A1 播放纯 GPU 平移");
  assert.equal(conversation.style.getPropertyValue("--push-shift-from"), "-74px");
  dock.emit("transitionend", { propertyName: "transform" });
  assert.equal(dock.hidden, true);

  // 2f) [P2-1] onSeparatorDblClick 入口须先结算在途 readerMotion 再重置宽度为 480px
  toggle.emit("click"); // 开始展开（entering 中）
  assert.equal(workspace.classList.contains("workspace-reader-entering"), true);
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), true);
  separator.emit("dblclick");
  assert.equal(workspace.classList.contains("workspace-reader-entering"), false, "双击分隔线入口须先结算在途入场动画");
  assert.equal(conversation.classList.contains("push-motion-gpu-shift"), false, "双击结算动画后须释放 GPU shift");
  assert.strictEqual(toggle.parentElement, toolbar, "双击结算动画后须将开关归位至 toolbar");
  assert.equal(workspace.style.getPropertyValue("--workspace-reader-width"), "480px");

  api.dispose();
});

test("[F2-A / OPT-013 回归] @layer overrides 胜过 @layer features、#model-settings 零包含块污染、左栏开合联动右栏边界与过期令牌抵消清零", async () => {
  // 1) [P1-1] 使用 loadHarnessCss 校验全量合并样式表（含 conversation.css）的真实 @layer 级联胜负：
  //    @layer overrides 必须严格高于 @layer features 中的 .messages/.approval-area { overflow: auto }，且 @layer layout 中无重复声明。
  const css = loadHarnessCss();
  const layerOrderDecl = css.getAtRules("layer").find(r => !r.hasBlock && r.prelude.includes(","));
  assert.ok(layerOrderDecl, "全量样式表须存在顶层 7 层 @layer 顺序声明");
  const layerOrder = layerOrderDecl.prelude.split(",").map(s => s.trim());
  const layoutIdx = layerOrder.indexOf("layout");
  const featuresIdx = layerOrder.indexOf("features");
  const overridesIdx = layerOrder.indexOf("overrides");
  assert.ok(
    layoutIdx >= 0 && featuresIdx > layoutIdx && overridesIdx > featuresIdx,
    `层序须严格满足 layout < features < overrides（实得：${layerOrder.join(", ")}）`,
  );

  const messagesOverflowEntries = css.getDeclarationEntries(".messages").filter(e => e.prop === "overflow" && e.value === "auto");
  assert.ok(messagesOverflowEntries.length > 0, "conversation.css 应声明 .messages { overflow: auto }");
  assert.equal(messagesOverflowEntries.at(-1).layer[0], "features");

  const approvalOverflowEntries = css.getDeclarationEntries(".approval-area").filter(e => e.prop === "overflow" && e.value === "auto");
  assert.ok(approvalOverflowEntries.length > 0, "conversation.css 应声明 .approval-area { overflow: auto }");
  assert.equal(approvalOverflowEntries.at(-1).layer[0], "features");

  for (const [sel, expectedOverflowX] of [
    [".workspace > .conversation.push-motion-gpu-shift > .messages-shell > .messages", "hidden"],
    [".workspace > .conversation.push-motion-gpu-shift > .messages", "hidden"],
    [".workspace > .conversation.push-motion-gpu-shift > .messages-shell", "clip"],
    [".workspace > .conversation.push-motion-gpu-shift > :is(.composer-area, .approval-area)", "clip"],
  ]) {
    const entries = css.getDeclarationEntries(sel, { media: "min-width: 761px" }).filter(e => e.prop === "overflow-x");
    assert.equal(entries.length, 1, `${sel} 的 overflow-x 应保持单源声明（不得在 @layer layout 中重复）`);
    assert.equal(entries[0].value, expectedOverflowX);
    assert.equal(entries[0].layer[0], "overrides", `${sel} 的 overflow-x 须归属 @layer overrides 以胜过 @layer features`);
    assert.ok(layerOrder.indexOf(entries[0].layer[0]) > featuresIdx, `${sel} 层序须高于 @layer features`);
  }

  // 2) [P1-2] 彻底根除 position: fixed 包含块污染：
  //    modelMenu 挂载于 composerArea 直接子级（与 composerAnchor 同级、不在 form 内），
  //    layout.css 对 .composer-area 子块平移精确排除 :not(.model-settings)，且审批外部点击豁免含 .model-settings。
  for (const rule of css.allRules) {
    const selText = Array.isArray(rule.selectors) ? rule.selectors.join(",") : String(rule.selector || "");
    if (!selText.includes("push-motion-gpu-shift")) continue;
    assert.equal(
      /composer-area\s*>\s*\*/.test(selText) || /:is\([^)]*\.composer-area[^)]*\)\s*>\s*\*/.test(selText),
      false,
      `红线：push-motion-gpu-shift 规则禁止无差别匹配 .composer-area > *（必须排除 :not(.model-settings)），违规选择器：${selText}`,
    );
  }
  for (const ancestorSel of [
    ".workspace > .conversation.push-motion-gpu-shift",
    ".workspace > .conversation.push-motion-gpu-shift > .composer-area",
  ]) {
    const decls = css.getDeclarations(ancestorSel, { media: "min-width: 761px" });
    assert.equal(decls.has("transform"), false, `红线：#model-settings 祖先 ${ancestorSel} 严禁挂载 transform`);
    assert.equal(decls.has("will-change"), false, `红线：#model-settings 祖先 ${ancestorSel} 严禁挂载 will-change`);
  }

  // 2a) 真实运行 createComposerDom + createComposerApprovalFocusController 验证 DOM 层次与审批外部点击豁免
  class FakeElement {
    constructor(tag, className = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.id = "";
      this.hidden = false;
      this.inert = false;
      this.disabled = false;
      this.isConnected = true;
      this.dataset = {};
      this.style = {
        values: new Map(),
        setProperty(k, v) {
          this.values.set(k, String(v));
        },
        getPropertyValue(k) {
          return this.values.get(k) ?? "";
        },
        removeProperty(k) {
          this.values.delete(k);
        },
      };
      this.attrs = new Map();
      this.listeners = new Map();
      const set = new Set(
        String(className || "")
          .split(/\s+/)
          .filter(Boolean),
      );
      this._classSet = set;
      this.classList = {
        add: (...xs) =>
          xs.forEach(x => {
            if (x) set.add(x);
          }),
        remove: (...xs) => xs.forEach(x => set.delete(x)),
        toggle: (x, f) => {
          const on = f ?? !set.has(x);
          if (on) set.add(x);
          else set.delete(x);
          return on;
        },
        contains: x => set.has(x),
      };
    }
    get className() {
      return [...this._classSet].join(" ");
    }
    set className(v) {
      this._classSet.clear();
      String(v || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach(x => this._classSet.add(x));
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(c => c !== n);
        n.parentElement = this;
        this.children.push(n);
      }
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selector) {
      return String(selector || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .some(part => {
          if (part.startsWith(".")) return this._classSet.has(part.slice(1));
          if (part === "dialog[open]") return this.tagName === "DIALOG" && this.attrs.has("open");
          return false;
        });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.get(k) ?? null;
    }
    addEventListener(type, fn, opts) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
      if (opts?.signal) opts.signal.addEventListener("abort", () => this.listeners.get(type)?.delete(fn), { once: true });
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    focus() {}
  }

  const docListeners = new Map();
  const fakeDoc = {
    activeElement: null,
    documentElement: { dataset: {} },
    hasFocus: () => true,
    createElement: tag => new FakeElement(tag),
    querySelector: () => null,
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (opts?.signal) opts.signal.addEventListener("abort", () => docListeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type, ev) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };
  let approvalMode = "composer-focus";
  const composerLoader = createHarnessModuleLoader({
    mocks: {
      "permissions.js": { permissionOptions: () => [] },
      "platform.js": { isAndroidContainer: () => false },
      "session-files.js": { createWorkspaceBranch: () => new FakeElement("span", "workspace-branch") },
      "core/util.js": { randomId: () => "f2a" },
      "core/overlay-coordinator.js": { registerOverlay: () => () => {} },
      "core/pane-registry.js": { setFocusedConversationPane() {} },
      "ui/button.js": { createButton: () => new FakeElement("button") },
      "ui/dom.js": {
        element: (tag, cls, text) => {
          const el = new FakeElement(tag, cls);
          if (text != null) el.textContent = String(text);
          return el;
        },
        button: (text, label, _onClick, cls) => {
          const el = new FakeElement("button", cls);
          el.textContent = text;
          el.setAttribute("aria-label", label);
          return el;
        },
      },
      "ui/icons.js": { icon: () => new FakeElement("span", "ui-icon"), promptOptimizationIcon: () => new FakeElement("span", "ui-icon") },
      "ui/popup.js": { closePopup() {} },
      "ui/select.js": { selectControl: (_id, _label, _opts, _val, cls) => new FakeElement("button", cls), setSelectValue() {} },
      "features/main-navigation.js": { isElvesClient: () => true },
      "features/session/instances.js": { newChatBackendOptions: () => [] },
      "features/composer/creation-state.js": { creationInstanceId: "codex:local" },
      "features/approval-deck.js": {
        cancelQuestionAutoAdvance() {},
        closeApprovalDeckOverlays() {},
        getApprovalPanelMode: () => approvalMode,
        hasActiveApprovalRequests: () => true,
        resetApprovalPanelState() {},
        setApprovalPanelMode: (_area, mode) => {
          approvalMode = mode;
        },
      },
      "features/composer/prompt-editor.js": {
        blurPromptForApproval() {},
        focusPromptEditor: () => true,
        focusPromptEnd: () => true,
        promptPlainText: () => "",
        resizeEditorInput() {},
      },
    },
    globals: {
      Element: FakeElement,
      document: fakeDoc,
      window: { addEventListener() {}, removeEventListener() {}, getSelection: () => null },
      matchMedia: () => ({ matches: true }),
    },
  });
  trackLoader(composerLoader);
  const [{ createComposerDom }, { createComposerApprovalFocusController }] = await Promise.all([
    composerLoader.importModule("features/composer/composer-dom.js"),
    composerLoader.importModule("features/composer/composer-approval-focus.js"),
  ]);
  const paneRoot = new FakeElement("main", "conversation");
  const built = createComposerDom({
    pane: { id: "main", root: paneRoot },
    capabilities: { allowCreating: true, permissions: true, claudeUsage: true, floatingModelPopover: true },
    semanticIds: true,
  });
  assert.strictEqual(
    built.refs.modelMenu.parentElement,
    built.refs.composerArea,
    "modelMenu 须挂载在 composerArea 直接子级，与 composerAnchor 同级",
  );
  assert.equal(
    built.refs.form.contains(built.refs.modelMenu),
    false,
    "modelMenu 严禁留在 form（.composer）内部以免继承 composer-anchor 的平移 transform",
  );
  assert.equal(built.refs.composerArea.children.includes(built.refs.composerAnchor), true);
  assert.equal(built.refs.composerArea.children.includes(built.refs.modelMenu), true);
  assert.equal(built.refs.modelMenu.id, "model-settings");
  assert.equal(built.refs.modelMenu.classList.contains("model-settings"), true);

  // 校验审批外部点击监听：即便目标仅带 .model-settings 且位于 composerArea 之外，也不会误将 composer-focus 回弹为 card
  const abortController = new AbortController();
  const focusCtrl = createComposerApprovalFocusController({
    pane: { id: "main", visible: true, refs: { messages: new FakeElement("div", "messages") } },
    refs: built.refs,
    draftLineBadge: built.elements.draftLineBadge,
    lifecycleAbort: abortController,
    composerScroll: null,
    isDisposed: () => false,
    isPromptReadOnly: () => false,
    isComposerReady: () => true,
    canTakeFocus: () => true,
    isInComposerPass: () => false,
    updateSessionComposer() {},
    syncQuotesBar() {},
    closeSkillMenu() {},
    closeFileMentionMenu() {},
    fitApprovalArea() {},
  });
  const standaloneModelSettings = new FakeElement("div", "model-settings");
  const modelOptionChild = new FakeElement("button", "menu-item");
  standaloneModelSettings.append(modelOptionChild);
  fakeDoc.emit("pointerdown", { target: modelOptionChild, clientX: 20, clientY: 20 });
  assert.equal(approvalMode, "composer-focus", "点击 .model-settings 须受 OUTSIDE_EXEMPT_SELECTOR 豁免，不得误收起审批紧凑输入态");
  focusCtrl.dispose();
  abortController.abort();

  // 3) [P1-3] 左栏开关同步重算右栏宽度边界（守住主会话 360px 最小宽与偏好宽自动恢复）：
  // 3a) 先验证 classifyPushTransition 的 readerWidthBefore / readerWidthAfter 几何精度
  const motionLoader = createHarnessModuleLoader({
    globals: { performance: { now: () => 1000 } },
  });
  trackLoader(motionLoader);
  const { classifyPushTransition, applyConversationGpuShift, clearConversationGpuShift } =
    await motionLoader.importModule("ui/panel-push-motion.js");

  // 1000px + 右栏 600px -> 展开左栏 280px 后右栏钳制到 360px：主会话从 400px 缩窄至 360px -> 路径 A2
  const clampedShrink = classifyPushTransition({
    hostWidth: 1000,
    viewportWidth: 1052,
    sidebarOpenBefore: false,
    sidebarOpenAfter: true,
    readerOpenBefore: true,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidthBefore: 600,
    readerWidthAfter: 360,
  });
  assert.equal(clampedShrink.mode, "single-reflow-slide");
  assert.equal(clampedShrink.mainColBefore, 400);
  assert.equal(clampedShrink.mainColAfter, 360, "展开左栏并钳制右栏后主会话须精准守住 360px");
  assert.equal(clampedShrink.widthChanged, true);

  // 1000px + 右栏 640px（主会话已 360px）-> 展开左栏 280px 后右栏钳制到 360px：主会话保持 360px 等宽纯平移 +280px -> 路径 A1
  const clampedSameWidth = classifyPushTransition({
    hostWidth: 1000,
    viewportWidth: 1052,
    sidebarOpenBefore: false,
    sidebarOpenAfter: true,
    readerOpenBefore: true,
    readerOpenAfter: true,
    sidebarWidth: 280,
    readerWidthBefore: 640,
    readerWidthAfter: 360,
  });
  assert.equal(clampedSameWidth.mode, "gpu-shift");
  assert.equal(clampedSameWidth.mainColBefore, 360);
  assert.equal(clampedSameWidth.mainColAfter, 360);
  assert.equal(clampedSameWidth.shiftX, 280);

  // 3b) 端到端集成真实 shell.js + 真实 session-tools.js（含 reader-layout.js）：
  //     1000px 工作区 + 右栏偏好 600px -> 展开左栏 280px -> 立即钳制右栏至 360px（aria-valuemax === "360"）-> 折叠左栏自动恢复 600px
  const makeJointEl = (tag = "div", cls = "", extra = {}) => {
    const classes = new Set(
      String(cls || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const attrs = new Map();
    const listeners = new Map();
    const captured = new Set();
    const styleValues = new Map();
    return {
      tagName: String(tag).toUpperCase(),
      children: [],
      parent: null,
      get parentElement() {
        return this.parent;
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(x => classes.add(x));
      },
      hidden: false,
      inert: false,
      disabled: false,
      isConnected: true,
      clientWidth: 0,
      offsetWidth: 0,
      scrollLeft: 0,
      value: "",
      dataset: {},
      style: {
        values: styleValues,
        setProperty(k, v) {
          styleValues.set(k, String(v));
        },
        getPropertyValue(k) {
          return styleValues.get(k) ?? "";
        },
        removeProperty(k) {
          styleValues.delete(k);
        },
      },
      classList: {
        add: (...xs) =>
          xs.forEach(x => {
            if (x) classes.add(x);
          }),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => {
          const on = f ?? !classes.has(x);
          if (on) classes.add(x);
          else classes.delete(x);
          return on;
        },
        contains: x => classes.has(x),
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n || typeof n === "string") continue;
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this;
          this.children.push(n);
        }
      },
      insertBefore(node, ref) {
        if (!node) return node;
        if (node.parent) node.parent.children = node.parent.children.filter(c => c !== node);
        node.parent = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        return node;
      },
      after(...nodes) {
        if (!this.parent) return;
        const idx = this.parent.children.indexOf(this);
        for (const [i, n] of nodes.entries()) {
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this.parent;
          this.parent.children.splice(idx + 1 + i, 0, n);
        }
      },
      remove() {
        if (this.parent) {
          this.parent.children = this.parent.children.filter(c => c !== this);
          this.parent = null;
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      setPointerCapture(id) {
        captured.add(id);
      },
      hasPointerCapture(id) {
        return captured.has(id);
      },
      releasePointerCapture(id) {
        captured.delete(id);
      },
      querySelector(sel) {
        const clean = String(sel).replace(":scope > ", "").replace(/^\./, "");
        return this.children.find(c => c.classList?.contains?.(clean)) || null;
      },
      getBoundingClientRect() {
        return { top: 10, right: 1028, width: this.clientWidth || 32, height: 32 };
      },
      focus() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev, detail = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, ...detail };
        for (const fn of [...(listeners.get(ev) || [])]) fn(event);
      },
      ...extra,
    };
  };

  const jointWorkspace = makeJointEl("div", "workspace", { clientWidth: 1000 });
  const jointSidebar = makeJointEl("aside", "sidebar", { clientWidth: 280, offsetWidth: 280 });
  const jointBackdrop = makeJointEl("div", "sidebar-backdrop");
  const jointConv = makeJointEl("main", "conversation", { clientWidth: 1000 });
  const jointHeader = makeJointEl("header", "conversation-header");
  const jointOpenSidebar = makeJointEl("button", "icon-button");
  const jointToolsTrigger = makeJointEl("button", "icon-button session-tools-trigger");
  jointHeader.append(jointOpenSidebar, jointToolsTrigger);
  jointConv.append(jointHeader);
  jointWorkspace.append(jointBackdrop, jointSidebar, jointConv);

  const jointNodes = new Map([
    [".workspace", jointWorkspace],
    ["#session-sidebar", jointSidebar],
    [".sidebar-backdrop", jointBackdrop],
    [".conversation", jointConv],
    ["#open-sidebar", jointOpenSidebar],
    ["#open-session-tools", jointToolsTrigger],
    ["#sidebar-content", makeJointEl("div", "sidebar-content")],
    ["#sidebar-search", makeJointEl("input", "search")],
    ["#sidebar-search-control", makeJointEl("div", "sidebar-search-control", { hidden: true })],
    ["#sidebar-search-toggle", makeJointEl("button", "sidebar-search-toggle")],
    ["#sidebar-type-filter", makeJointEl("button", "sidebar-type-filter")],
    ["#sidebar-view-toggle", makeJointEl("button", "sidebar-view-toggle")],
    ["#new-chat", makeJointEl("button", "new-chat")],
  ]);
  const joint$ = sel => {
    if (!jointNodes.has(sel)) jointNodes.set(sel, makeJointEl());
    return jointNodes.get(sel);
  };
  let jointPreserveCount = 0;
  const jointStorage = new Map();
  const jointTimers = [];
  const jointDummyRenderer = () => ({ open() {}, updateContext() {}, hide() {}, close() {}, dispose() {}, setVisible() {} });
  const jointDoc = {
    activeElement: null,
    hidden: false,
    body: makeJointEl("body"),
    documentElement: { dataset: {} },
    createElement: tag => makeJointEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const jointWin = {
    innerWidth: 1052,
    getComputedStyle: () => ({ getPropertyValue: () => "", display: "flex" }),
    matchMedia: q => ({
      matches: q.includes("min-width:761px"),
      addEventListener() {},
      removeEventListener() {},
    }),
    location: { href: "http://127.0.0.1:45222/" },
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  jointWin.parent = jointWin;
  const jointLoader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": { openVideoPreview() {}, safeInlineImageSource: v => v },
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        prepareRemoteTunnelAccess() {},
        remoteChannelRoutes: () => [],
        requestReadOverWs: async () => null,
        requestRemote: async () => ({}),
      },
      "platform.js": { isAndroidContainer: () => false, openAndroidBrowser() {}, postPlatformMessage() {} },
      "session-files.js": {
        createWorkspaceBranch: () => makeJointEl("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: makeJointEl("div"), set() {}, clear() {} }),
        displayWorkspaceName: v => v,
        displayWorkspacePath: v => v,
        mountPreviewControlsScroll: () => ({ sync() {}, dispose() {} }),
        mountSessionFiles: jointDummyRenderer,
        setWorkspaceBranch: () => {},
      },
      "session-menu.js": {
        mountSessionMenu: () => ({
          dispose() {},
          updateContext() {},
          close() {},
          hasBackgroundTasks: () => false,
          getSubagentsSnapshot: () => null,
        }),
      },
      "background-tasks.js": {
        backgroundTaskCount: () => 0,
        normalizeBackgroundTasks: () => [],
        watchTaskList: () => ({ value: () => ({ items: [] }), dispose() {}, refresh() {} }),
      },
      "task-views.js": {
        mountTaskLauncher: jointDummyRenderer,
        mountTaskView: jointDummyRenderer,
        mountMobileTaskView: jointDummyRenderer,
      },
      "subagent-views.js": { mountSubagentsView: jointDummyRenderer, mountMobileSubagentsView: jointDummyRenderer },
      "ui/button.js": { createButton: (opts = {}) => makeJointEl("button", opts.className || "") },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/dialog.js": { confirmAction: async () => false },
      "ui/dom.js": { $: joint$ },
      "ui/icons.js": { icon: () => makeJointEl("span", "ui-icon"), productLogoSrc: () => "" },
      "ui/input.js": {
        applySearchInput: () => ({ sync() {} }),
        createSearchInput: () => ({
          root: makeJointEl("div"),
          input: makeJointEl("input"),
          clear: makeJointEl("button"),
          sync() {},
          dispose() {},
        }),
      },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock() {},
        cancelMobileScreenExit() {},
        clearMobileScreenRoutes: s => ({ ...(s || {}) }),
        enterMobileScreen() {},
        exitMobileScreen: (_el, _opts, onDone) => {
          onDone?.();
          return { cancel() {} };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock() {},
        restoreMobileScreenFocus() {},
        stripRelatedReturnToParent: s => ({ ...(s || {}) }),
        trapMobileScreenTabFocus: () => false,
      },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup() {},
        closePopup() {},
        fitPopup() {},
        openPopup() {},
        pendingPopup: null,
        togglePopup() {},
      },
      "ui/select.js": { setSelectOptions() {} },
      "core/actions.js": {
        closeComposerMenus() {},
        loadModels: async () => {},
        mutate: async () => ({}),
        renderSidebar() {},
        requireAuthentication() {},
        updateComposer() {},
      },
      "core/lazy-page.js": { SETTINGS_PAGE_PRELOAD_DEPS: [], mountLazyPage() {}, loadDeferredModule: (_key, load) => load(0) },
      "core/overlay-coordinator.js": { handleOverlayEscape() {} },
      "core/pane-registry.js": {
        disposeAllConversationPanes() {},
        getMainConversationPane: () => null,
        notifyAllPanesWorkspaceVisibility() {},
      },
      "core/state.js": {
        app: makeJointEl(),
        getConnected: () => true,
        getNativeConnectionVersion: () => 1,
        session: { device: { id: "dev-f2a" }, capabilities: {} },
        setSession() {},
        setPageVisible() {},
        getSidebar: () => ({ preferences: { mode: "project" } }),
      },
      "features/api.js": { api: async () => ({}) },
      "features/main-navigation.js": { disposeMainNavigation() {}, mountMainNavigation() {} },
      "features/appearance/theme.js": { appearance: { theme: "dark" } },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance() {} },
      "features/approval-state.js": { setApprovalSignature() {} },
      "features/composer/claude-usage.js": { fitClaudeUsageTip() {}, resetClaudeUsage() {}, syncClaudeUsage() {} },
      "features/composer/composer-menus.js": { fitApprovalArea() {} },
      "features/composer/composer.js": { syncPendingFeedbackTimer() {} },
      "features/composer/creation-state.js": { creationInstanceId: "", creationProject: null, syncNewChatProjectPicker() {} },
      "features/composer/draft-restore.js": { clearPrivateInputs: async () => {} },
      "features/composer/metrics.js": {
        closeContextUsageTip() {},
        fitComposerMetrics() {},
        fitContextUsageTip() {},
        resetComposerMetrics() {},
      },
      "features/composer/model-catalog.js": { syncBackendModels() {} },
      "features/composer/permissions.js": { updateComposerPermissions() {} },
      "features/composer/prompt-editor.js": { resizeEditorInput() {}, syncRequestedPromptEndFocus() {} },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog() {}, syncBackendSkills() {} },
      "features/composer/session-composer.js": { createSessionComposer() {} },
      "features/conversation/conversation-pane.js": {
        createSessionPanel: () => ({
          setVisible() {},
          updateComposer() {},
          widthAnchor: {
            preserve: fn => {
              jointPreserveCount += 1;
              return fn();
            },
            beginDrag: () => 1,
            endDrag() {},
            dispose() {},
          },
          composerScroll: null,
          taskPlanScroll: null,
          refs: { messages: makeJointEl("div", "messages") },
          state: { thread: { id: "thread-f2a" } },
          threadId: "thread-f2a",
          creating: false,
        }),
      },
      "features/conversation/history.js": { createMainSessionPanelCallbacks: () => ({}) },
      "features/conversation/history-view.js": { syncMessagesEmptyState() {} },
      "features/conversation/pending-store.js": { savePending() {} },
      "features/conversation/receipt-context.js": { syncReceiptNotices() {} },
      "features/quotes/render.js": { closeQuotePreviewPopover() {} },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays() {}, syncMobileQuoteDock() {} },
      "features/conversation/receipt-registry.js": { syncReceiptSelection() {} },
      "features/conversation/selection-state.js": { welcomeNode: () => makeJointEl() },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/messages/media-state.js": { openImagePreview() {} },
      "features/messages/message-edit.js": { editingMessage: null, updateMessageEditor() {} },
      "features/messages/subagents.js": { createSubagentIcon: () => makeJointEl(), subagentName: () => "" },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/notifications.js": { setPendingNotificationOpen() {} },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        anyBackendConnected: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
        isTransportConnected: () => true,
        privateInputScope: () => "scope-f2a",
        sideThreadsEnabled: () => false,
        subagentsEnabled: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection-state.js": {
        connectionRttDescription: "",
        currentChannelMeasurements: () => [],
        loginPageCleanup: null,
        markMessageChannelUnavailable() {},
        setAuthenticationRequired() {},
        stream: null,
      },
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        creationLocationText: () => "",
        newChatBackendOptions: () => [],
      },
      "features/session/open-in.js": { mountWorkspaceOpenIn: () => ({ dispose() {}, updateContext() {} }) },
      "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
      "features/session/login.js": { showLogin() {} },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        stopRelatedSessionTimers() {},
        syncSideThreadUnread() {},
      },
      "features/session/related.js": {
        adoptRelatedMenu() {},
        createDesktopSideThread() {},
        loadRelatedThreads: async () => ({}),
        openRelatedThread: async () => {},
        ownsRelatedOperation: () => false,
        rememberTransientHistory() {},
        restoreRelatedOperations() {},
        returnToParentSession: async () => {},
        runRelatedOperation() {},
        syncRelatedSessionLayout() {},
      },
      "features/session/side-panel.js": { syncRequestedSideInput() {} },
      "features/session/thread-cache.js": { relatedMenuCache: new Map(), scheduleReadingPosition() {}, workspaceViewCache: null },
      "features/session/thread-display.js": { syncRelatedModelDisplay() {} },
      "features/sidebar/actions.js": {
        changeSidebar: async () => {},
        openWorkspaceFileContextMenu() {},
        renameSidebarThread() {},
        sidebarBusy: false,
        sidebarFilters: {},
      },
      "features/sidebar/filters.js": { renderSessionFilter() {} },
      "features/sidebar/list-state.js": {
        applySidebarThreadBackgroundTasks: () => false,
        markSidebarThreadReadLocally() {},
        search: "",
        setSearch() {},
      },
      "features/sidebar/search-auto-close.js": {
        createSidebarSearchAutoClose: () => ({ onOpenStateChange() {}, closeNowIfEmpty() {}, dispose() {} }),
      },
    },
    globals: {
      document: jointDoc,
      window: jointWin,
      location: jointWin.location,
      matchMedia: jointWin.matchMedia,
      performance: { now: () => 2000 },
      history: { state: null, pushState() {}, replaceState() {}, back() {} },
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        jointTimers.push(t);
        return t;
      },
      clearTimeout: t => {
        if (t) t.cleared = true;
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      localStorage: {
        getItem: k => jointStorage.get(k) ?? null,
        setItem: (k, v) => jointStorage.set(k, String(v)),
      },
    },
  });
  trackLoader(jointLoader);
  const [jointShellState, { shell: mountJointShell }] = await Promise.all([
    jointLoader.importModule("features/shell-state.js"),
    jointLoader.importModule("features/shell.js"),
  ]);
  // 初始左栏折叠（1000px 全归主会话与右栏），再打开右栏并拖宽持久化到 600px
  jointShellState.setDesktopSidebarOpen(false);
  mountJointShell();
  const jointTools = jointShellState.sessionTools;
  assert.equal(typeof jointTools.syncReaderBounds, "function", "session-tools 须对外暴露 syncReaderBounds");
  await jointTools.ensureMounted?.();
  const jointDock = jointWorkspace.children.at(-1);
  const [jointSep] = jointDock.children;
  const jointToggle = jointHeader.children.find(c => c.classList?.contains?.("workspace-reader-toggle"));
  assert.ok(jointToggle, "桌面工作区须挂载右侧面板开关");

  // 展开右栏并完成入场，再通过分隔线指针拖拽持久化偏好宽至 600px
  jointToggle.emit("click");
  jointDock.emit("transitionend", { propertyName: "transform" });
  jointSep.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 3, clientX: 520 });
  jointSep.emit("pointermove", { pointerId: 3, clientX: 400 }); // 480 + (520 - 400) = 600
  jointSep.emit("pointerup", { pointerId: 3 });
  assert.equal(jointWorkspace.style.getPropertyValue("--workspace-reader-width"), "600px");
  assert.equal(jointSep.getAttribute("aria-valuemax"), "640");
  assert.equal(jointSep.getAttribute("aria-valuenow"), "600");

  // 展开左栏（280px）：右栏立即同帧钳制至 360px（守住 1000 - 280 - 360 = 360px 主会话最小宽），单次 preserve 且不挂错误 GPU shift
  const preservesBeforeOpen = jointPreserveCount;
  jointOpenSidebar.onclick();
  assert.equal(jointShellState.desktopSidebarOpen, true);
  assert.equal(jointWorkspace.classList.contains("sidebar-collapsed"), false);
  assert.equal(jointPreserveCount, preservesBeforeOpen + 1, "左栏展开联动右栏重算须合并进同帧单次 widthAnchor.preserve");
  assert.equal(
    jointWorkspace.style.getPropertyValue("--workspace-reader-width"),
    "360px",
    "1000px + 左栏 280px 下右栏须立即钳制至 360px 守住主会话 360px",
  );
  assert.equal(jointSep.getAttribute("aria-valuemax"), "360");
  assert.equal(jointSep.getAttribute("aria-valuenow"), "360");
  assert.equal(jointConv.classList.contains("push-motion-gpu-shift"), false, "右栏钳制致主会话 400 -> 360 缩窄须精确走路径 A2");
  jointSidebar.emit("transitionend", { propertyName: "transform" });

  // 再次折叠左栏（0px）：右栏自动无损恢复用户偏好宽 600px，aria-valuemax 同步回到 640
  const preservesBeforeClose = jointPreserveCount;
  jointOpenSidebar.onclick();
  assert.equal(jointShellState.desktopSidebarOpen, false);
  assert.equal(jointWorkspace.classList.contains("sidebar-collapsed"), true);
  assert.equal(jointPreserveCount, preservesBeforeClose + 1, "左栏折叠恢复偏好宽须合并进同帧单次 widthAnchor.preserve");
  assert.equal(jointWorkspace.style.getPropertyValue("--workspace-reader-width"), "600px", "左栏折叠后右栏须自动恢复偏好宽 600px");
  assert.equal(jointSep.getAttribute("aria-valuemax"), "640");
  assert.equal(jointSep.getAttribute("aria-valuenow"), "600");
  jointSidebar.emit("transitionend", { propertyName: "transform" });

  // 右栏处于 workspace-reader-entering 入场动画中时展开左栏：syncReaderBounds 必须钳制宽至 360px 且绝不中断在途 readerMotion
  jointToggle.emit("click");
  jointDock.emit("transitionend", { propertyName: "transform" }); // 关闭右栏
  assert.equal(jointDock.hidden, true);
  // 未展开态展开左栏：仅更新 separator aria-valuemax，不改写 --workspace-reader-width
  jointWorkspace.style.setProperty("--workspace-reader-width", "600px");
  jointOpenSidebar.onclick();
  assert.equal(jointSep.getAttribute("aria-valuemax"), "360", "右栏未展开时 syncReaderBounds 须同步更新 aria-valuemax");
  assert.equal(jointWorkspace.style.getPropertyValue("--workspace-reader-width"), "600px", "右栏未展开时不得改写 --workspace-reader-width");
  jointSidebar.emit("transitionend", { propertyName: "transform" });
  // 折叠左栏后重新点击打开右栏（进入 workspace-reader-entering），中途立刻展开左栏：不掐断 workspace-reader-entering
  jointOpenSidebar.onclick();
  jointSidebar.emit("transitionend", { propertyName: "transform" });
  jointToggle.emit("click");
  assert.equal(jointWorkspace.classList.contains("workspace-reader-entering"), true);
  jointOpenSidebar.onclick();
  assert.equal(jointWorkspace.classList.contains("workspace-reader-entering"), true, "syncReaderBounds 绝不得中断在途 readerMotion");
  assert.equal(jointWorkspace.style.getPropertyValue("--workspace-reader-width"), "360px");
  assert.equal(jointSep.getAttribute("aria-valuemax"), "360");
  jointDock.emit("transitionend", { propertyName: "transform" });
  jointSidebar.emit("transitionend", { propertyName: "transform" });
  jointTools.dispose();

  // 4) [P2-1] panel-push-motion.js 过期 previousToken 且新非零位移恰好抵消 currentTx 时强制清除残留平移，防反向跳变
  let mockNow = 1000;
  let mockTransform = "";
  const p2Loader = createHarnessModuleLoader({
    globals: {
      performance: { now: () => mockNow },
      window: {
        getComputedStyle: el => ({ transform: el?.dataset?.sample === "true" ? mockTransform : "" }),
      },
    },
  });
  trackLoader(p2Loader);
  const p2Motion = await p2Loader.importModule("ui/panel-push-motion.js");
  const p2Conv = makeJointEl("main", "conversation");
  const p2ComposerArea = makeJointEl("div", "composer-area");
  const p2ModelMenu = makeJointEl("div", "model-settings");
  const p2Anchor = makeJointEl("div", "composer-anchor");
  p2Anchor.dataset.sample = "true";
  p2ComposerArea.append(p2ModelMenu, p2Anchor);
  p2Conv.append(p2ComposerArea);

  // 左栏先拿到 tokenA，右栏并发覆盖拿到 tokenB（令 tokenA 过期）
  const tokenA = p2Motion.applyConversationGpuShift(p2Conv, -80, { durationMs: 220 });
  assert.equal(typeof tokenA, "number");
  mockNow = 1050;
  mockTransform = "matrix(1, 0, 0, 1, 60, 0)";
  const tokenB = p2Motion.applyConversationGpuShift(p2Conv, -40, { durationMs: 220 });
  assert.ok(typeof tokenB === "number" && tokenB !== tokenA);
  assert.equal(p2Conv.style.getPropertyValue("--push-shift-from"), "100px", "采样须跳过 .model-settings 并准确叠加实时 currentTx");

  // 4a) 零位移 + 过期 tokenA：仍须受零位移保护保留 tokenB 的在途动画
  mockTransform = "matrix(1, 0, 0, 1, 60, 0)";
  assert.equal(p2Motion.applyConversationGpuShift(p2Conv, 0, { durationMs: 165, previousToken: tokenA }), null);
  assert.equal(p2Conv.classList.contains("push-motion-gpu-shift"), true, "零位移且过期 previousToken 须保留对方在途动画");

  // 4b) 非零位移 (+60) + 过期 tokenA 恰好抵消当前 currentTx (+60)（startOffset = 0）：
  //     元素已精准落位终态，无论 previousToken 是否过期均必须强制清除残留平移与全部 --push-* 变量！
  assert.equal(p2Motion.applyConversationGpuShift(p2Conv, 60, { durationMs: 165, previousToken: tokenA }), null);
  assert.equal(
    p2Conv.classList.contains("push-motion-gpu-shift"),
    false,
    "非零位移抵消 currentTx 时即使 previousToken 已过期也须强制清除残留平移",
  );
  assert.equal(p2Conv.style.getPropertyValue("--push-shift-from"), "");
  assert.equal(p2Conv.style.getPropertyValue("--push-motion-duration"), "");
  assert.equal(p2Conv.style.getPropertyValue("--push-motion-easing"), "");
  // 随后对方以旧 tokenB 收尾：安全无副作用返回 false
  assert.equal(p2Motion.clearConversationGpuShift(p2Conv, { token: tokenB }), false);
});

test("回归 [ARCH-004 R1 / 项 3 & 7c]：左右并发推栏 A1/A2 交叉强制清除对侧过期 GPU 平移，且移动端 open/openFile finally 兜底清零 mobileOverride", async () => {
  // 1) [项 3] 真实 shell.js + 真实 reader-layout.js + 真实 panel-push-motion.js 端到端交叉验证 A1 <-> A2
  const makeCrossEl = (tag = "div", cls = "", extra = {}) => {
    const classes = new Set(
      String(cls || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const attrs = new Map();
    const listeners = new Map();
    const styleValues = new Map();
    return {
      tagName: String(tag).toUpperCase(),
      children: [],
      parent: null,
      get parentElement() {
        return this.parent;
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach(x => classes.add(x));
      },
      hidden: false,
      inert: false,
      disabled: false,
      isConnected: true,
      clientWidth: 0,
      offsetWidth: 0,
      scrollLeft: 0,
      value: "",
      dataset: {},
      style: {
        values: styleValues,
        setProperty(k, v) {
          styleValues.set(k, String(v));
        },
        getPropertyValue(k) {
          return styleValues.get(k) ?? "";
        },
        removeProperty(k) {
          styleValues.delete(k);
        },
      },
      classList: {
        add: (...xs) =>
          xs.forEach(x => {
            if (x) classes.add(x);
          }),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, f) => {
          const on = f ?? !classes.has(x);
          if (on) classes.add(x);
          else classes.delete(x);
          return on;
        },
        contains: x => classes.has(x),
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n || typeof n === "string") continue;
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this;
          this.children.push(n);
        }
      },
      insertBefore(node, ref) {
        if (!node) return node;
        if (node.parent) node.parent.children = node.parent.children.filter(c => c !== node);
        node.parent = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        return node;
      },
      after(...nodes) {
        if (!this.parent) return;
        const idx = this.parent.children.indexOf(this);
        for (const [i, n] of nodes.entries()) {
          if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n);
          n.parent = this.parent;
          this.parent.children.splice(idx + 1 + i, 0, n);
        }
      },
      remove() {
        if (this.parent) {
          this.parent.children = this.parent.children.filter(c => c !== this);
          this.parent = null;
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      querySelector(sel) {
        const clean = String(sel).replace(":scope > ", "").replace(/^\./, "");
        return this.children.find(c => c.classList?.contains?.(clean)) || null;
      },
      getBoundingClientRect() {
        return { top: 10, right: 1500, width: this.clientWidth || 32, height: 32 };
      },
      focus() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev, detail = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, ...detail };
        for (const fn of [...(listeners.get(ev) || [])]) fn(event);
      },
      ...extra,
    };
  };

  // hostWidth=1520, viewportWidth=1572（52px 主导航）：
  // - 仅开左栏（mainCol 1520->1240>=998, eff=950, shiftX=+45）-> A1 gpu-shift
  // - 仅开右栏（mainCol 1520->1040>=998, eff=950, shiftX=-214）-> A1 gpu-shift
  // - 双栏同开（mainCol 760<998, eff 950->712）-> 任一后发侧均落入 A2 single-reflow-slide！
  const crossWorkspace = makeCrossEl("div", "workspace", { clientWidth: 1520 });
  const crossSidebar = makeCrossEl("aside", "sidebar", { clientWidth: 280, offsetWidth: 280 });
  const crossBackdrop = makeCrossEl("div", "sidebar-backdrop");
  const crossConv = makeCrossEl("main", "conversation", { clientWidth: 1520 });
  const crossHeader = makeCrossEl("header", "conversation-header");
  const crossOpenSidebar = makeCrossEl("button", "icon-button");
  const crossToolsTrigger = makeCrossEl("button", "icon-button session-tools-trigger");
  crossHeader.append(crossOpenSidebar, crossToolsTrigger);
  crossConv.append(crossHeader);
  crossWorkspace.append(crossBackdrop, crossSidebar, crossConv);

  const crossNodes = new Map([
    [".workspace", crossWorkspace],
    ["#session-sidebar", crossSidebar],
    [".sidebar-backdrop", crossBackdrop],
    [".conversation", crossConv],
    ["#open-sidebar", crossOpenSidebar],
    ["#open-session-tools", crossToolsTrigger],
    ["#sidebar-content", makeCrossEl("div", "sidebar-content")],
    ["#sidebar-search", makeCrossEl("input", "search")],
    ["#sidebar-search-control", makeCrossEl("div", "sidebar-search-control", { hidden: true })],
    ["#sidebar-search-toggle", makeCrossEl("button", "icon-button")],
    ["#sidebar-type-filter", makeCrossEl("button", "icon-button")],
    ["#new-chat", makeCrossEl("button", "new-chat")],
    ["#new-chat-desktop", makeCrossEl("button", "new-chat")],
    ["#messages", makeCrossEl("div", "messages")],
    [".messages-shell", makeCrossEl("div", "messages-shell")],
    ["#scroll-to-bottom", makeCrossEl("button", "scroll-to-bottom")],
    ["#approval-area", makeCrossEl("div", "approval-area")],
    [".composer-area", makeCrossEl("div", "composer-area")],
    ["#composer", makeCrossEl("form", "composer")],
    ["#prompt", makeCrossEl("textarea", "prompt")],
    ["#send", makeCrossEl("button", "send")],
    ["#queue-area", makeCrossEl("div", "queue-area")],
    ["#goal-status", makeCrossEl("div", "goal-status")],
    ["#chat-title", makeCrossEl("h1", "chat-title")],
    ["#thread-menu", makeCrossEl("button", "thread-menu")],
    ["#session-status", makeCrossEl("div", "session-status")],
  ]);
  const cross$ = sel => crossNodes.get(sel) || makeCrossEl("div");
  const crossDoc = {
    documentElement: { dataset: {} },
    activeElement: null,
    body: crossWorkspace,
    createElement: tag => makeCrossEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    querySelector: sel => crossNodes.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const crossWin = {
    innerWidth: 1572,
    innerHeight: 900,
    location: { href: "http://127.0.0.1:45222/", search: "", pathname: "/", origin: "http://127.0.0.1:45222" },
    matchMedia: query => ({
      matches: String(query).includes("min-width:761px"),
      addEventListener() {},
      removeEventListener() {},
    }),
    getComputedStyle: () => ({
      display: "flex",
      getPropertyValue: prop =>
        ({
          "--sidebar-layout-width": "280px",
          "--conversation-max-width": "950px",
          "--layout-content-gutter": "24px",
        })[prop] || "",
    }),
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  crossWin.parent = crossWin;
  const crossStorage = new Map();
  const crossTimers = [];
  const crossDummyRenderer = () => ({
    open() {},
    openFile() {},
    openChange: async () => false,
    setVisible() {},
    setConnection() {},
    updateContext() {},
    workspaceChanged() {},
    focusComposer() {},
    dispose() {},
  });
  const crossLoader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": { openVideoPreview() {}, safeInlineImageSource: v => v },
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        prepareRemoteTunnelAccess() {},
        remoteChannelRoutes: () => [],
        requestReadOverWs: async () => null,
        requestRemote: async () => ({}),
      },
      "platform.js": { isAndroidContainer: () => false, openAndroidBrowser() {}, postPlatformMessage() {} },
      "session-files.js": {
        createWorkspaceBranch: () => makeCrossEl("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: makeCrossEl("div"), set() {}, clear() {} }),
        displayWorkspaceName: v => v,
        displayWorkspacePath: v => v,
        mountPreviewControlsScroll: () => ({ sync() {}, dispose() {} }),
        mountSessionFiles: crossDummyRenderer,
        setWorkspaceBranch: () => {},
      },
      "session-menu.js": {
        mountSessionMenu: () => ({
          dispose() {},
          updateContext() {},
          close() {},
          hasBackgroundTasks: () => false,
          getSubagentsSnapshot: () => null,
        }),
      },
      "background-tasks.js": {
        backgroundTaskCount: () => 0,
        normalizeBackgroundTasks: () => [],
        watchTaskList: () => ({ value: () => ({ items: [] }), dispose() {}, refresh() {} }),
      },
      "session-tools/changes-pages.js": { mountSessionToolPages: crossDummyRenderer },
      "task-views.js": {
        mountTaskLauncher: crossDummyRenderer,
        mountTaskView: crossDummyRenderer,
        mountMobileTaskView: crossDummyRenderer,
      },
      "subagent-views.js": { mountSubagentsView: crossDummyRenderer, mountMobileSubagentsView: crossDummyRenderer },
      "ui/button.js": { createButton: (opts = {}) => makeCrossEl("button", opts.className || "") },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/dialog.js": { confirmAction: async () => false },
      "ui/dom.js": {
        $: cross$,
        element: (tag, cls = "") => makeCrossEl(tag, cls),
      },
      "ui/icons.js": { icon: () => makeCrossEl("span", "ui-icon"), productLogoSrc: () => "" },
      "ui/input.js": {
        applySearchInput: () => ({ sync() {} }),
        createSearchInput: () => ({
          root: makeCrossEl("div"),
          input: makeCrossEl("input"),
          clear: makeCrossEl("button"),
          sync() {},
          dispose() {},
        }),
      },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock() {},
        cancelMobileScreenExit() {},
        clearMobileScreenRoutes: s => ({ ...(s || {}) }),
        enterMobileScreen() {},
        exitMobileScreen: (_el, _opts, onDone) => {
          onDone?.();
          return { cancel() {} };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock() {},
        restoreMobileScreenFocus() {},
        stripRelatedReturnToParent: s => ({ ...(s || {}) }),
        trapMobileScreenTabFocus: () => false,
      },
      "ui/motion.js": {
        MOTION_ENTER_MS: 220,
        MOTION_EXIT_MS: 165,
        MOTION_ENTER_FALLBACK_MS: 280,
        MOTION_EXIT_FALLBACK_MS: 205,
        canAnimateMotion: () => true,
        waitForMotionEnd: (el, { onFinish } = {}) => {
          const handler = () => {
            el.removeEventListener("transitionend", handler);
            onFinish?.();
          };
          el.addEventListener("transitionend", handler);
          return {
            cancel() {
              el.removeEventListener("transitionend", handler);
            },
          };
        },
      },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup() {},
        closePopup() {},
        fitPopup() {},
        openPopup() {},
        pendingPopup: null,
        togglePopup() {},
      },
      "ui/select.js": { setSelectOptions() {} },
      "core/actions.js": {
        closeComposerMenus() {},
        loadModels: async () => {},
        mutate: async () => ({}),
        renderSidebar() {},
        requireAuthentication() {},
        updateComposer() {},
      },
      "core/bootstrap.js": { announceAppReady() {} },
      "core/lazy-page.js": { SETTINGS_PAGE_PRELOAD_DEPS: [], mountLazyPage() {}, loadDeferredModule: (_key, load) => load(0) },
      "core/overlay-coordinator.js": { handleOverlayEscape() {} },
      "core/pane-registry.js": {
        disposeAllConversationPanes() {},
        getMainConversationPane: () => null,
        notifyAllPanesWorkspaceVisibility() {},
      },
      "core/state.js": {
        app: makeCrossEl(),
        getConnected: () => true,
        getNativeConnectionVersion: () => 1,
        session: { device: { id: "d-cross" }, capabilities: {} },
        setSession() {},
        setPageVisible() {},
        getSidebar: () => ({ preferences: { mode: "project" } }),
      },
      "features/api.js": { api: async () => ({}) },
      "features/main-navigation.js": { disposeMainNavigation() {}, mountMainNavigation() {} },
      "features/appearance/theme.js": { appearance: { theme: "dark" } },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance() {} },
      "features/approval-state.js": { setApprovalSignature() {} },
      "features/composer/claude-usage.js": { fitClaudeUsageTip() {}, resetClaudeUsage() {}, syncClaudeUsage() {} },
      "features/composer/composer-menus.js": { fitApprovalArea() {} },
      "features/composer/composer.js": { syncPendingFeedbackTimer() {} },
      "features/composer/creation-state.js": { creationInstanceId: "", creationProject: null, syncNewChatProjectPicker() {} },
      "features/composer/draft-restore.js": { clearPrivateInputs: async () => {} },
      "features/composer/metrics.js": {
        closeContextUsageTip() {},
        fitComposerMetrics() {},
        fitContextUsageTip() {},
        resetComposerMetrics() {},
      },
      "features/composer/model-catalog.js": { syncBackendModels() {} },
      "features/composer/permissions.js": { updateComposerPermissions() {} },
      "features/composer/prompt-editor.js": { resizeEditorInput() {}, syncRequestedPromptEndFocus() {} },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog() {}, syncBackendSkills() {} },
      "features/composer/session-composer.js": { createSessionComposer() {} },
      "features/conversation/conversation-pane.js": {
        createSessionPanel: () => ({
          setVisible() {},
          updateComposer() {},
          widthAnchor: { preserve: fn => fn(), beginDrag: () => 1, endDrag() {}, dispose() {} },
          composerScroll: null,
          taskPlanScroll: null,
          refs: { messages: crossNodes.get("#messages") },
          state: { thread: { id: "t-cross" } },
          threadId: "t-cross",
          creating: false,
        }),
      },
      "features/conversation/history.js": { createMainSessionPanelCallbacks: () => ({}) },
      "features/conversation/history-view.js": { syncMessagesEmptyState() {} },
      "features/conversation/pending-store.js": { savePending() {} },
      "features/conversation/receipt-context.js": { syncReceiptNotices() {} },
      "features/quotes/render.js": { closeQuotePreviewPopover() {} },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays() {}, syncMobileQuoteDock() {} },
      "features/conversation/receipt-registry.js": { syncReceiptSelection() {} },
      "features/conversation/selection-state.js": { welcomeNode: () => makeCrossEl("div", "welcome") },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/messages/media-state.js": { openImagePreview() {} },
      "features/messages/message-edit.js": { editingMessage: null, updateMessageEditor() {} },
      "features/messages/subagents.js": { createSubagentIcon: () => makeCrossEl(), subagentName: () => "" },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/notifications.js": { setPendingNotificationOpen() {} },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        anyBackendConnected: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
        isTransportConnected: () => true,
        privateInputScope: () => "scope-cross",
        sideThreadsEnabled: () => false,
        subagentsEnabled: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection-state.js": {
        connectionRttDescription: "",
        currentChannelMeasurements: () => [],
        loginPageCleanup: null,
        markMessageChannelUnavailable() {},
        setAuthenticationRequired() {},
        stream: null,
      },
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        creationLocationText: () => "",
        newChatBackendOptions: () => [],
      },
      "features/session/open-in.js": { mountWorkspaceOpenIn: () => ({ dispose() {}, updateContext() {} }) },
      "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
      "features/session/login.js": { showLogin() {} },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        stopRelatedSessionTimers() {},
        syncSideThreadUnread() {},
      },
      "features/session/related.js": {
        adoptRelatedMenu() {},
        createDesktopSideThread() {},
        loadRelatedThreads: async () => ({}),
        openRelatedThread: async () => {},
        ownsRelatedOperation: () => false,
        rememberTransientHistory() {},
        restoreRelatedOperations() {},
        returnToParentSession: async () => {},
        runRelatedOperation() {},
        syncRelatedSessionLayout() {},
      },
      "features/session/side-panel.js": { syncRequestedSideInput() {} },
      "features/session/thread-cache.js": { relatedMenuCache: new Map(), scheduleReadingPosition() {}, workspaceViewCache: null },
      "features/session/thread-display.js": { syncRelatedModelDisplay() {} },
      "features/sidebar/actions.js": {
        changeSidebar: async () => {},
        openWorkspaceFileContextMenu() {},
        renameSidebarThread() {},
        sidebarBusy: false,
        sidebarFilters: {},
      },
      "features/sidebar/filters.js": { renderSessionFilter() {} },
      "features/sidebar/list-state.js": {
        applySidebarThreadBackgroundTasks: () => false,
        markSidebarThreadReadLocally() {},
        search: "",
        setSearch() {},
      },
      "features/sidebar/search-auto-close.js": {
        createSidebarSearchAutoClose: () => ({ onOpenStateChange() {}, closeNowIfEmpty() {}, dispose() {} }),
      },
    },
    globals: {
      document: crossDoc,
      window: crossWin,
      location: crossWin.location,
      matchMedia: crossWin.matchMedia,
      performance: { now: () => 3000 },
      history: { state: null, pushState() {}, replaceState() {}, back() {} },
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        crossTimers.push(t);
        return t;
      },
      clearTimeout: t => {
        if (t) t.cleared = true;
      },
      ResizeObserver: class {
        observe() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      localStorage: {
        getItem: k => crossStorage.get(k) ?? null,
        setItem: (k, v) => crossStorage.set(k, String(v)),
      },
    },
  });
  trackLoader(crossLoader);
  const [crossShellState, { shell: mountCrossShell }, crossMotion] = await Promise.all([
    crossLoader.importModule("features/shell-state.js"),
    crossLoader.importModule("features/shell.js"),
    crossLoader.importModule("ui/panel-push-motion.js"),
  ]);

  crossShellState.setDesktopSidebarOpen(false);
  mountCrossShell();
  const crossTools = crossShellState.sessionTools;
  await crossTools.ensureMounted?.();
  const crossDock = crossWorkspace.children.at(-1);
  const crossToggle = crossHeader.children.find(c => c.classList?.contains?.("workspace-reader-toggle"));

  // 1a) 左栏先展开进入 A1（gpu-shift，挂上左栏 token），在途期间右栏展开进入 A2（single-reflow-slide）：
  //     右栏自身 gpuShiftToken=null，但必须强制清除左栏在途的 push-motion-gpu-shift 与全部 --push-* 变量！
  crossOpenSidebar.onclick();
  assert.equal(crossWorkspace.classList.contains("sidebar-entering"), true);
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), true, "左栏单独展开（1520->1240）应走路径 A1");
  assert.notEqual(crossConv.style.getPropertyValue("--push-shift-from"), "");

  crossToggle.emit("click"); // 此时 mainCol 1240 -> 760 < 998 -> 右栏走 A2 single-reflow-slide
  assert.equal(crossWorkspace.classList.contains("workspace-reader-entering"), true);
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), false, "右栏进入 A2 时必须强制清除左栏过期 A1 GPU 平移");
  assert.equal(crossConv.style.getPropertyValue("--push-shift-from"), "");
  assert.equal(crossConv.style.getPropertyValue("--push-motion-duration"), "");
  assert.equal(crossConv.style.getPropertyValue("--push-motion-easing"), "");

  // 1b) 右栏处于稳态展开且左栏展开时，若对侧挂载了 A1 平移（模拟对侧动画），右栏关闭进入 A2（mainCol 760->1240）同样强制清零
  crossSidebar.emit("transitionend", { propertyName: "transform" });
  crossDock.emit("transitionend", { propertyName: "transform" });
  crossMotion.applyConversationGpuShift(crossConv, 45, { durationMs: 220 });
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), true);
  crossToggle.emit("click"); // 关闭右栏：eff 712 -> 950 -> A2 single-reflow-slide
  assert.equal(crossWorkspace.classList.contains("workspace-reader-closing"), true);
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), false, "右栏退场进入 A2 时必须强制清除对侧在途 A1 GPU 平移");
  assert.equal(crossConv.style.getPropertyValue("--push-shift-from"), "");
  crossDock.emit("transitionend", { propertyName: "transform" });

  // 1c) 折叠左栏归位后，右栏先展开进入 A1（gpu-shift，挂上右栏 token），在途期间左栏展开进入 A2（single-reflow-slide）：
  //     shell.js 左栏自身 desktopSidebarGpuShiftToken=null，也必须强制清除右栏在途的 push-motion-gpu-shift！
  crossOpenSidebar.onclick();
  crossSidebar.emit("transitionend", { propertyName: "transform" });
  assert.equal(crossWorkspace.classList.contains("sidebar-collapsed"), true);

  crossToggle.emit("click"); // 右栏单独展开（1520->1040>=998）-> A1 gpu-shift
  assert.equal(crossWorkspace.classList.contains("workspace-reader-entering"), true);
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), true, "右栏单独展开（1520->1040）应走路径 A1");
  assert.notEqual(crossConv.style.getPropertyValue("--push-shift-from"), "");

  crossOpenSidebar.onclick(); // 左栏展开（1040->760<998）-> A2 single-reflow-slide
  assert.equal(crossWorkspace.classList.contains("sidebar-entering"), true);
  assert.equal(crossConv.classList.contains("push-motion-gpu-shift"), false, "左栏进入 A2 时必须强制清除右栏过期 A1 GPU 平移");
  assert.equal(crossConv.style.getPropertyValue("--push-shift-from"), "");
  assert.equal(crossConv.style.getPropertyValue("--push-motion-duration"), "");
  assert.equal(crossConv.style.getPropertyValue("--push-motion-easing"), "");

  crossSidebar.emit("transitionend", { propertyName: "transform" });
  crossDock.emit("transitionend", { propertyName: "transform" });
  crossTools.dispose();

  // 2) [项 7c] 移动端 open() 与 openFile() finally 兜底清零 stale mobileOverride
  let mobileGetContext = null;
  let mobileOnOverlayChange = null;
  let shouldActivateOverlay = false;
  let shouldThrowOnOpen = false;
  const mobileWorkspace = makeCrossEl("div", "workspace", { clientWidth: 390 });
  const mobileHeader = makeCrossEl("header", "conversation-header");
  const mobileTrigger = makeCrossEl("button", "icon-button");
  mobileHeader.append(mobileTrigger);
  mobileWorkspace.append(mobileHeader);

  const mobileLoader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "session-files.js": {
        createWorkspaceBranch: () => makeCrossEl("span", "workspace-branch"),
        createWorkspaceLocation: () => ({ element: makeCrossEl("div"), set() {}, clear() {} }),
        displayWorkspaceName: v => v,
        displayWorkspacePath: v => v,
        mountPreviewControlsScroll: () => ({ sync() {}, dispose() {} }),
        mountSessionFiles: crossDummyRenderer,
        setWorkspaceBranch: () => {},
      },
      "task-views.js": {
        mountTaskLauncher: crossDummyRenderer,
        mountTaskView: crossDummyRenderer,
        mountMobileTaskView: crossDummyRenderer,
      },
      "subagent-views.js": { mountSubagentsView: crossDummyRenderer, mountMobileSubagentsView: crossDummyRenderer },
      "ui/icons.js": { icon: () => makeCrossEl("span", "ui-icon") },
      "session-tools/changes-pages.js": {
        mountSessionToolPages: opts => {
          mobileGetContext = opts.getContext;
          mobileOnOverlayChange = opts.onOverlayChange;
          return {
            open() {
              if (shouldThrowOnOpen) throw new Error("mock open boom");
              if (shouldActivateOverlay) mobileOnOverlayChange?.(true);
            },
            openFile() {
              if (shouldThrowOnOpen) throw new Error("mock openFile boom");
              if (shouldActivateOverlay) mobileOnOverlayChange?.(true);
            },
            openChange: async () => false,
            updateContext() {},
            hide() {
              mobileOnOverlayChange?.(false);
            },
            close() {
              mobileOnOverlayChange?.(false);
            },
            dispose() {},
          };
        },
      },
    },
    globals: {
      document: {
        documentElement: { dataset: {} },
        activeElement: null,
        createElement: tag => makeCrossEl(tag),
      },
      window: {
        innerWidth: 390,
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      },
      localStorage: { getItem: () => null, setItem() {} },
    },
  });
  trackLoader(mobileLoader);
  const { mountSessionTools } = await mobileLoader.importModule("session-tools.js");
  const baseMobileCtx = { deviceId: "d-m", cacheScope: "s-m", threadId: "main-thread-1", projectId: "", creating: false };
  const mobileTools = mountSessionTools({
    workspace: mobileWorkspace,
    trigger: mobileTrigger,
    getContext: () => baseMobileCtx,
  });

  // 2a) open() 同步未激活覆盖层：finally 必须立刻清零 cross-project mobileOverride
  shouldActivateOverlay = false;
  shouldThrowOnOpen = false;
  mobileTools.open("files", { projectId: "cross-proj-1" });
  assert.equal(mobileGetContext().threadId, "main-thread-1", "open() 未激活覆盖层时 finally 必须清零跨项目 mobileOverride");
  assert.equal(mobileGetContext().projectId, "");
  assert.equal(mobileGetContext().creating, false);

  // 2b) openFile() 同步未激活覆盖层：finally 必须立刻清零 cross-thread mobileOverride
  mobileTools.openFile("src/app.js", 20, { threadId: "cross-thread-9" });
  assert.equal(mobileGetContext().threadId, "main-thread-1", "openFile() 未激活覆盖层时 finally 必须清零跨会话 mobileOverride");

  // 2c) open() / openFile() 抛异常：finally 同样必须兜底清零 mobileOverride
  shouldThrowOnOpen = true;
  assert.throws(() => mobileTools.open("changes", { projectId: "cross-proj-err" }), /mock open boom/);
  assert.equal(mobileGetContext().threadId, "main-thread-1");
  assert.throws(() => mobileTools.openFile("src/err.js", 1, { threadId: "cross-thread-err" }), /mock openFile boom/);
  assert.equal(mobileGetContext().threadId, "main-thread-1");

  // 2d) 正向路径：正常激活覆盖层时保留 mobileOverride，退出覆盖层后正常恢复主会话上下文
  shouldThrowOnOpen = false;
  shouldActivateOverlay = true;
  mobileTools.openFile("src/ok.js", 8, { threadId: "cross-thread-ok" });
  assert.equal(mobileGetContext().threadId, "cross-thread-ok", "正常激活覆盖层期间应保留跨会话 mobileOverride");
  mobileOnOverlayChange(false);
  assert.equal(mobileGetContext().threadId, "main-thread-1", "覆盖层关闭后应恢复主会话上下文");

  mobileTools.dispose();
});

test("ARCH-R17: lazy-session-tools 复用 loadDeferredModule 管理重试上限、按钮忙态与销毁前加载释放", async () => {
  const makeStubEl = (tag, cls = "") => {
    const attrs = new Map();
    return {
      tagName: String(tag || "div").toUpperCase(),
      className: cls,
      disabled: false,
      hidden: false,
      removed: false,
      attrs,
      classList: { contains: () => false, add() {}, remove() {} },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener() {},
      removeEventListener() {},
      remove() {
        this.removed = true;
      },
      after() {},
    };
  };

  // 1) 真实 loadDeferredModule 驱动：前 3 次加载失败触发普通中文提示，第 4 次达上限仅提示一次且不再加载
  {
    const notices = [];
    const observedRetries = [];
    let failCount = 0;

    const realLazyLoader = createHarnessModuleLoader({
      mocks: {
        "ui/button.js": { createButton: () => makeStubEl("button") },
        "ui/dom.js": { element: tag => makeStubEl(tag) },
        "ui/notice.js": { notice: () => {} },
      },
    });
    trackLoader(realLazyLoader);
    const { loadDeferredModule: realLoadDeferred } = await realLazyLoader.importModule("core/lazy-page.js");

    const trigger = makeStubEl("button", "icon-button");
    let insertedBtn = null;
    trigger.after = node => {
      insertedBtn = node;
    };

    const loader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/notice.js": { notice: (msg, isErr) => notices.push({ msg, isErr }) },
        "core/lazy-page.js": {
          loadDeferredModule: (key, _loadFn) =>
            realLoadDeferred(key, async retry => {
              observedRetries.push(retry);
              failCount += 1;
              throw new Error(`network fail ${failCount}`);
            }),
        },
      },
      globals: {
        document: { createElement: tag => makeStubEl(tag) },
        window: {
          matchMedia: () => ({
            matches: true,
            addEventListener() {},
            removeEventListener() {},
          }),
        },
      },
    });
    trackLoader(loader);
    const { mountLazySessionTools } = await loader.importModule("features/session/lazy-session-tools.js");
    const tools = mountLazySessionTools({
      trigger,
      getContext: () => ({ threadId: "t-r17", creating: false, projectId: "" }),
    });
    assert.ok(insertedBtn, "桌面端应插入占位工具按钮");
    assert.equal(insertedBtn.hidden, false);

    // 连续 3 次加载失败（retry = 0, 1, 2）
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => tools.ensureMounted(), /network fail/);
      assert.equal(insertedBtn.disabled, false, "失败后应解除按钮禁用");
      assert.equal(insertedBtn.getAttribute("aria-busy"), "false", "失败后应清除 aria-busy");
    }
    assert.deepEqual(observedRetries, [0, 1, 2], "应由 loadDeferredModule 递进传递 retry=0,1,2");
    assert.deepEqual(
      notices.map(item => item.msg),
      ["工作区工具加载失败，请重试。", "工作区工具加载失败，请重试。", "工作区工具加载失败，请重试。"],
    );

    // 第 4 次触发：命中 loadDeferredModule 3 次上限，仅提示一次刷新文案
    const r4 = await tools.ensureMounted();
    assert.equal(r4, null);
    assert.equal(notices.length, 4);
    assert.equal(notices[3].msg, "页面模块多次加载失败，请刷新页面后重试。");

    // 第 5 次触发：不再自动加载，也不再重复提示
    const r5 = await tools.ensureMounted();
    assert.equal(r5, null);
    assert.equal(notices.length, 4, "达重试上限后每个实例只提示一次，不再重复弹窗");
    assert.deepEqual(observedRetries, [0, 1, 2], "达重试上限后不得再发起模块加载");
    tools.dispose();
  }

  // 2) 加载中按钮保持 disabled/aria-busy，且加载完成前销毁会立即释放已挂载实例；390 移动端按钮隐藏且不触发加载
  {
    let resolveLoad = null;
    let mountedDisposed = false;
    let loadCalls = 0;
    let insertedBtn = null;
    const trigger = makeStubEl("button", "icon-button");
    trigger.after = node => {
      insertedBtn = node;
    };

    const loader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/notice.js": { notice: () => {} },
        "core/lazy-page.js": {
          loadDeferredModule: () => {
            loadCalls += 1;
            return new Promise(resolve => {
              resolveLoad = resolve;
            });
          },
        },
      },
      globals: {
        document: {
          createElement: tag => makeStubEl(tag),
        },
        window: {
          matchMedia: () => ({
            matches: true,
            addEventListener() {},
            removeEventListener() {},
          }),
        },
      },
    });
    trackLoader(loader);
    const { mountLazySessionTools } = await loader.importModule("features/session/lazy-session-tools.js");
    const tools = mountLazySessionTools({
      trigger,
      getContext: () => ({ threadId: "t-r17-busy", creating: false, projectId: "" }),
    });

    const pending = tools.ensureMounted();
    assert.equal(insertedBtn.disabled, true, "加载中按钮必须 disabled");
    assert.equal(insertedBtn.getAttribute("aria-busy"), "true", "加载中按钮必须 aria-busy=true");

    // 加载返回时在 mountSessionTools 回调期间或返回前销毁
    let mountedCount = 0;
    resolveLoad({
      mountSessionTools: () => {
        mountedCount += 1;
        tools.dispose();
        return {
          dispose: () => {
            mountedDisposed = true;
          },
          updateContext() {},
        };
      },
    });
    const res = await pending;
    assert.equal(res, null);
    assert.equal(mountedCount, 1);
    assert.equal(mountedDisposed, true, "加载完成前面板已销毁时必须立即释放实例");
    assert.equal(loadCalls, 1);
  }

  // 3) 390 窄屏：按钮隐藏，点击与桌面分栏入口均不触发模块加载
  {
    let mobileLoadCalls = 0;
    let insertedBtn = null;
    let clickHandler = null;
    const trigger = makeStubEl("button", "icon-button");
    trigger.after = node => {
      insertedBtn = node;
    };
    const mobileLoader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/notice.js": { notice: () => {} },
        "core/lazy-page.js": {
          loadDeferredModule: () => {
            mobileLoadCalls += 1;
            return Promise.resolve({});
          },
        },
      },
      globals: {
        document: {
          createElement: tag => {
            const el = makeStubEl(tag);
            el.addEventListener = (type, fn) => {
              if (type === "click") clickHandler = fn;
            };
            return el;
          },
        },
        window: {
          innerWidth: 390,
          matchMedia: () => ({
            matches: false,
            addEventListener() {},
            removeEventListener() {},
          }),
        },
      },
    });
    trackLoader(mobileLoader);
    const { mountLazySessionTools } = await mobileLoader.importModule("features/session/lazy-session-tools.js");
    const tools = mountLazySessionTools({
      trigger,
      getContext: () => ({ threadId: "t-r17-390", creating: false, projectId: "" }),
    });
    assert.equal(insertedBtn.hidden, true, "390 窄屏下占位按钮必须隐藏");
    clickHandler?.();
    assert.equal(tools.openSideThread({ id: "side-1" }), false, "390 窄屏下桌面侧边入口应同步返回 false");
    assert.equal(tools.openSideCreation(), null, "390 窄屏下桌面侧边创建应同步返回 null");
    assert.equal(mobileLoadCalls, 0, "390 窄屏下不得触发工作区工具加载");
    tools.dispose();
  }
});
