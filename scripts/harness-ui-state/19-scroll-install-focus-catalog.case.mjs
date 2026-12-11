import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadHarnessCss, parseCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";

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

async function readHarnessAsset(relPath) {
  return readFile(new URL(`../../assets/harness/${relPath}`, import.meta.url), "utf8");
}

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get length() { return store.size; },
    key: index => [...store.keys()][index] ?? null,
    getItem: key => (store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, value) => { store.set(String(key), String(value)); },
    removeItem: key => { store.delete(String(key)); },
    clear: () => { store.clear(); },
  };
}

class MiniDomNode {
  constructor(tag, className = "", text = "") {
    this.tag = String(tag || "div");
    this.tagName = this.tag.toUpperCase();
    this.nodeType = 1;
    this.className = className || "";
    this.children = [];
    this.childNodes = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = String(v); },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] || ""; },
    };
    this.listeners = new Map();
    this.events = [];
    this.parentElement = null;
    this.isConnected = this.tagName === "BODY";
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.value = "";
    this.checked = false;
    this.indeterminate = false;
    this.id = "";
    this.title = "";
    this.type = "";
    this.scrollTop = 0;
    this._text = text == null ? "" : String(text);
    if (this._text) {
      this.childNodes.push({ nodeType: 3, textContent: this._text, parentElement: this, setConnected() {}, contains: () => false });
    }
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
      contains: n => String(this.className || "").split(/\s+/).filter(Boolean).includes(n),
    };
  }
  get textContent() {
    if (this.childNodes.length) {
      return this.childNodes.map(c => c.textContent ?? "").join("");
    }
    return this._text;
  }
  set textContent(v) {
    this._text = v == null ? "" : String(v);
    for (const c of this.children) {
      c.parentElement = null;
      c.setConnected?.(false);
    }
    this.children = [];
    this.childNodes = this._text
      ? [{ nodeType: 3, textContent: this._text, parentElement: this, setConnected() {}, contains: () => false }]
      : [];
  }
  setConnected(state) {
    this.isConnected = state;
    for (const c of this.children) c.setConnected?.(state);
  }
  append(...items) {
    for (const item of items) {
      if (item == null) continue;
      const child = typeof item === "string"
        ? { nodeType: 3, textContent: item, parentElement: this, setConnected() {}, contains: () => false }
        : item;
      if (child.parentElement) {
        child.parentElement.children = child.parentElement.children.filter(c => c !== child);
        child.parentElement.childNodes = child.parentElement.childNodes.filter(c => c !== child);
      }
      child.parentElement = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) {
        this.children.push(child);
        child.setConnected?.(this.isConnected);
      }
    }
  }
  prepend(...items) {
    const prepared = [];
    for (const item of items) {
      if (item == null) continue;
      const child = typeof item === "string"
        ? { nodeType: 3, textContent: item, parentElement: this, setConnected() {}, contains: () => false }
        : item;
      if (child.parentElement) {
        child.parentElement.children = child.parentElement.children.filter(c => c !== child);
        child.parentElement.childNodes = child.parentElement.childNodes.filter(c => c !== child);
      }
      child.parentElement = this;
      prepared.push(child);
    }
    this.childNodes.unshift(...prepared);
    const elems = prepared.filter(c => c.nodeType === 1);
    if (elems.length) {
      this.children.unshift(...elems);
      for (const el of elems) el.setConnected?.(this.isConnected);
    }
  }
  insertBefore(child, ref) {
    if (!child) return child;
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter(c => c !== child);
      child.parentElement.childNodes = child.parentElement.childNodes.filter(c => c !== child);
    }
    child.parentElement = this;
    const nodeIdx = ref ? this.childNodes.indexOf(ref) : -1;
    if (nodeIdx >= 0) this.childNodes.splice(nodeIdx, 0, child);
    else this.childNodes.push(child);
    if (child.nodeType === 1) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      child.setConnected?.(this.isConnected);
    }
    return child;
  }
  before(...items) {
    if (!this.parentElement) return;
    const p = this.parentElement;
    for (const item of items) {
      if (item == null) continue;
      const child = typeof item === "string"
        ? { nodeType: 3, textContent: item, parentElement: p, setConnected() {}, contains: () => false }
        : item;
      p.insertBefore(child, this);
    }
  }
  after(...items) {
    if (!this.parentElement) return;
    const p = this.parentElement;
    const nodeIdx = p.childNodes.indexOf(this);
    const nextNode = nodeIdx >= 0 ? p.childNodes[nodeIdx + 1] : null;
    for (const item of items) {
      if (item == null) continue;
      const child = typeof item === "string"
        ? { nodeType: 3, textContent: item, parentElement: p, setConnected() {}, contains: () => false }
        : item;
      p.insertBefore(child, nextNode);
    }
  }
  replaceWith(...items) {
    if (!this.parentElement) return;
    this.before(...items);
    this.remove();
  }
  replaceChildren(...items) {
    for (const c of this.children) {
      c.parentElement = null;
      c.setConnected?.(false);
    }
    this.children = [];
    this.childNodes = [];
    this._text = "";
    this.append(...items);
  }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement.childNodes = this.parentElement.childNodes.filter(c => c !== this);
    }
    this.parentElement = null;
    this.setConnected(false);
  }
  contains(node) { return this === node || this.children.some(c => c.contains?.(node)); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  removeAttribute(k) { this.attributes.delete(k); }
  hasAttribute(k) { return this.attributes.has(k); }
  closest() { return null; }
  matches() { return false; }
  focus() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 280, height: 36, right: 280, bottom: 36 }; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    this.events.push(event);
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn.call(this, event);
    const handler = this[`on${event.type}`];
    if (typeof handler === "function") handler.call(this, event);
    return true;
  }
  click(event) {
    if (this.disabled) return;
    const ev = event || { type: "click", target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
    if (!ev.type) ev.type = "click";
    this.dispatchEvent(ev);
  }
  querySelectorAll(selector) {
    const descendants = [];
    const visit = node => { for (const c of node.children || []) { descendants.push(c); visit(c); } };
    visit(this);
    return descendants.filter(node => selector.split(",").map(s => s.trim()).some(part => {
      if (part.startsWith(".")) return node.classList.contains(part.slice(1));
      if (part.startsWith("#")) return node.id === part.slice(1);
      return node.tag.toLowerCase() === part.toLowerCase();
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  fullText() {
    return this.childNodes.length
      ? this.childNodes.map(c => (typeof c.fullText === "function" ? c.fullText() : c.textContent || "")).join("")
      : this._text;
  }
}

function createMiniDom() {
  const element = (tag, className = "", text = "") => new MiniDomNode(tag, className, text);
  const button = (text, label, action, className = "") => {
    const node = element("button", className, text);
    node.type = "button";
    if (label) {
      node.setAttribute("aria-label", label);
      node.title = label;
    }
    if (action) node.onclick = action;
    return node;
  };
  const body = element("body");
  const document = {
    activeElement: null,
    body,
    documentElement: element("html"),
    createElement: tag => element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text), setConnected() {}, contains: () => false }),
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = {
    innerWidth: 1200,
    innerHeight: 800,
    visualViewport: null,
    location: { origin: "http://127.0.0.1", hash: "", pathname: "/", search: "" },
    addEventListener: noop,
    removeEventListener: noop,
  };
  return { element, button, document, window };
}

async function createSelectComponentHarness() {
  const dom = createMiniDom();
  const opened = [];
  let activePopup = null;
  const loader = createHarnessModuleLoader({
    globals: { document: dom.document, window: dom.window },
    mocks: {
      "ui/dom.js": { element: dom.element, button: dom.button },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/popup.js": {
        get activePopup() { return activePopup; },
        openPopup: node => { opened.push({ node }); activePopup = { trigger: node }; },
        togglePopup: node => {
          opened.push({ node });
          activePopup = activePopup?.trigger === node ? null : { trigger: node };
        },
        renderPopup: noop,
        registerSelectCommitter: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());
  const selectMod = await loader.importModule("ui/select.js");
  return { ...selectMod, element: dom.element, button: dom.button, opened };
}

async function createInstructionSettingsHarness(apiFn) {
  const dom = createMiniDom();
  const loader = createHarnessModuleLoader({
    globals: { document: dom.document, window: dom.window },
    mocks: {
      "ui/dom.js": { $: (id, dialog) => dialog?.nodes?.get(id) ?? null, element: dom.element, button: dom.button },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/popup.js": {
        activePopup: null,
        openPopup: noop,
        togglePopup: noop,
        renderPopup: noop,
        registerSelectCommitter: noop,
      },
      "features/session/capabilities.js": { privateInputScope: () => "instruction-device" },
      "features/session/instance-catalog.js": {
        loadSessionInstances: force => apiFn("/api/settings/environments", { force }),
      },
      "features/api.js": { api: apiFn },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, selectMod, remoteSettingsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("ui/select.js"),
    loader.importModule("features/settings/remote-settings.js"),
  ]);
  stateMod.setConnected(true);
  stateMod.setSession({ device: { id: "instruction-device" } });
  function mount({ withDetectionControls = false } = {}) {
    const nodes = new Map();
    for (const name of ["content", "status", "save", "reload", "path"]) {
      nodes.set(`#instruction-${name}`, dom.element("input"));
    }
    nodes.get("#instruction-status").textContent = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
    nodes.set("#instruction-instance", selectMod.selectControl("instruction-instance", "会话实例", [], ""));
    if (withDetectionControls) {
      for (const name of ["detect-environments", "environments-status", "environments"]) {
        nodes.set(`#appearance-${name}`, dom.element("div"));
      }
    }
    const dialog = { isConnected: true, nodes };
    const settings = remoteSettingsMod.mountRemoteSettings(dialog);
    registerCleanup(() => settings.dispose());
    return {
      dialog,
      settings,
      get: id => nodes.get(`#${id}`),
      async chooseInstance(id) {
        selectMod.commitSelectValue(nodes.get("#instruction-instance"), id);
        await Promise.resolve();
      },
    };
  }
  return { mount, selectMod };
}

// 折叠 CSS 声明值中的格式化空白与前导零差异（如逗号/括号周边空格与 .96 / 0.96），保持值语义严格比对且免疫源码格式化/多文件拆分
const compactCssValue = value => String(value || "")
  .replace(/\s*,\s*/g, ",")
  .replace(/\(\s+/g, "(")
  .replace(/\s+\)/g, ")")
  .replace(/\s+/g, " ")
  .replace(/(^|[^\d.])\.(\d)/g, "$10.$2")
  .trim();

test("自动跟底滚动原语（ui/scroll-follow.js）：手势顺序、横滑过滤、RTL 滚动条、弹性越界、嵌套消费与隐藏态守护", async () => {
  const {
    createAutoFollowScroller, isElementLayoutHidden, isElementLayoutVisible,
    isVerticalScrollbarPointerDown, nestedVerticalScrollCanConsume
  } = await import("../../assets/harness/ui/scroll-follow.js");

  // 1) 布局显隐辅助函数
  assert.equal(isElementLayoutHidden(null), true);
  assert.equal(isElementLayoutHidden({ isConnected: false, clientHeight: 400, scrollHeight: 800 }), true);
  assert.equal(isElementLayoutHidden({ isConnected: true, clientHeight: 0, scrollHeight: 0 }), true);
  assert.equal(isElementLayoutHidden({ isConnected: true, clientHeight: 400, scrollHeight: 800 }), false);
  assert.equal(isElementLayoutVisible({ isConnected: true, clientHeight: 400 }), true);
  assert.equal(isElementLayoutVisible({ isConnected: true, clientHeight: 0 }), false);

  // 2) RTL / LTR 纵向滚动条命中判定（排除 scrollbar-gutter: stable both-edges 对称留白槽）
  const prevGetComputedStyle = globalThis.getComputedStyle;
  let mockDirection = "ltr";
  let mockOverflowY = "auto";
  let mockOverscrollY = "auto";
  globalThis.getComputedStyle = () => ({
    direction: mockDirection,
    overflowY: mockOverflowY,
    overscrollBehaviorY: mockOverscrollY
  });
  try {
    const scrollerEl = { clientWidth: 400, clientHeight: 500, scrollHeight: 1200 };
    assert.equal(isVerticalScrollbarPointerDown(scrollerEl, { target: scrollerEl, offsetX: 405, offsetY: 100 }), true, "LTR 右侧滚动条应命中");
    assert.equal(isVerticalScrollbarPointerDown(scrollerEl, { target: scrollerEl, offsetX: -5, offsetY: 100 }), false, "LTR 左侧 gutter 留白槽不得误命中");
    mockDirection = "rtl";
    assert.equal(isVerticalScrollbarPointerDown(scrollerEl, { target: scrollerEl, offsetX: -5, offsetY: 100 }), true, "RTL 左侧滚动条应命中");
    assert.equal(isVerticalScrollbarPointerDown(scrollerEl, { target: scrollerEl, offsetX: 405, offsetY: 100 }), false, "RTL 右侧 gutter 留白槽不得误命中");
    mockDirection = "ltr";

    // 3) 嵌套纵向可滚容器（含 overscroll-behavior: contain）消费判定
    const rootBox = { scrollHeight: 1500, clientHeight: 500, scrollTop: 1000 };
    const innerBox = { scrollHeight: 600, clientHeight: 200, scrollTop: 0, parentElement: rootBox };
    const leafNode = { parentElement: innerBox };
    assert.equal(nestedVerticalScrollCanConsume(leafNode, rootBox, 30), true, "内层未到底时向下滚轮由内层消费");
    assert.equal(nestedVerticalScrollCanConsume(leafNode, rootBox, -30), false, "内层到顶且 overscroll=auto 时向上滚轮交由外层");
    mockOverscrollY = "contain";
    assert.equal(nestedVerticalScrollCanConsume(leafNode, rootBox, -30), true, "overscroll-behavior-y: contain 时到顶仍阻断链式传递");
    mockOverscrollY = "auto";

    // 4) createAutoFollowScroller 全链路：单管线先 onGesture 再 reengage、横滑不退、弹性回弹不退、shouldIgnoreGesture 跳过、workspace 隐藏不改态
    const listeners = new Map();
    let top = 600;
    let height = 1000;
    let clientH = 400;
    let active = true;
    let composerCollapsed = false;
    const events = [];
    const ignoredEvent = { deltaY: -40, deltaX: 0, ctrlKey: false, metaKey: false, defaultPrevented: false, _ignored: true };
    const mockEl = {
      isConnected: true,
      clientWidth: 360,
      get clientHeight() { return clientH; },
      get scrollHeight() { return height; },
      get scrollTop() { return top; },
      set scrollTop(v) { top = Math.max(0, Math.min(Math.max(0, height - clientH), v)); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      emit(type, evt = {}) {
        for (const fn of listeners.get(type) || []) fn(evt);
      }
    };
    const scroller = createAutoFollowScroller(mockEl, {
      reengageThresholdPx: 24,
      upwardHoldMs: 0,
      initialFollow: true,
      checkNested: true,
      listenKeys: true,
      isActive: () => active,
      isBlockedFromReengage: () => composerCollapsed,
      shouldIgnoreGesture: evt => evt?._ignored === true,
      onGesture: ({ type, direction, deltaY }) => {
        events.push(`gesture:${type}:${direction}:${deltaY}`);
        if (direction === "down" && composerCollapsed) {
          composerCollapsed = false;
          // 模拟输入区展开同步增加 6px gap 导致距底变成 28px（在 24 + 6 容差内）
          clientH = 372;
          return { extraTolerance: 6 };
        }
        return { extraTolerance: 0 };
      },
      onDisengage: ({ reason }) => events.push(`disengage:${reason}`),
      onReengage: ({ reason }) => events.push(`reengage:${reason}`),
      onBottomScrollWhileBlocked: () => {
        events.push("expandAtBottom");
        composerCollapsed = false;
      }
    });

    // shouldIgnoreGesture 命中的事件（如 taskPlanScrollHandled）不触发脱附
    mockEl.emit("wheel", ignoredEvent);
    assert.equal(scroller.follow, true);
    assert.deepEqual(events, []);

    // 横向触摸滑动伴随轻微纵向抖动不退出跟随
    mockEl.emit("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
    mockEl.emit("touchmove", { touches: [{ clientX: 140, clientY: 106 }] });
    assert.equal(scroller.follow, true, "横向主手势不得误退贴底跟随");

    // 底部弹性越界回弹（top 从 630 回弹到 600，maxTop=600）不误判为 scrollingUp
    top = 630;
    mockEl.emit("scroll");
    top = 600;
    mockEl.emit("scroll");
    assert.equal(scroller.follow, true, "底部弹性越界回弹不得误判为上滚退出跟随");

    // 滚轮上滚立即脱附，且 onGesture 先于 disengage 执行
    mockEl.emit("wheel", { deltaY: -50, deltaX: 0, deltaMode: 0, ctrlKey: false, metaKey: false, defaultPrevented: false, target: mockEl });
    assert.equal(scroller.follow, false);
    assert.deepEqual(events.slice(-2), ["gesture:wheel:up:-50", "disengage:wheel"]);

    // 模拟移动端折叠态下滚回到距底 28px：同一周期内先 onGesture 展开输入区并返回 extraTolerance=6，随后立即 reengage
    composerCollapsed = true;
    top = 600;
    clientH = 400; // 展开后 clientH 变 372 => maxTop=628 => dist=28 <= 24+6
    mockEl.emit("wheel", { deltaY: 60, deltaX: 0, deltaMode: 0, ctrlKey: false, metaKey: false, defaultPrevented: false, target: mockEl });
    assert.equal(composerCollapsed, false);
    assert.equal(scroller.follow, true, "展开输入区后应在同一手势周期内按 24+6px 容差立即重吸附");
    assert.deepEqual(events.slice(-2), ["gesture:wheel:down:60", "reengage:wheel"]);

    // 工作区隐藏（isActive=false）期间的滚轮与 scroll 均被忽略，不破坏状态
    active = false;
    mockEl.emit("wheel", { deltaY: -80, deltaX: 0, deltaMode: 0, ctrlKey: false, metaKey: false, defaultPrevented: false, target: mockEl });
    assert.equal(scroller.follow, true, "非活跃/隐藏工作区期间不得响应滚轮改写跟随状态");

    // 5) restorePosition({ force: false }) 无待恢复标记返回 false；非跟随 lastTop=0 漂移后 force 恢复为 0；clientHeight=0 && scrollHeight>0 时 withUpdate 与 handleScroll 不吞状态
    active = true;
    scroller.setFollow(false);
    scroller.syncTop(0);
    top = 120;
    assert.equal(scroller.restorePosition({ force: false }), false, "无 pendingRestore/wasHidden 时 force=false 不应误写 scrollTop");
    assert.equal(top, 120);
    assert.equal(scroller.restorePosition({ force: true }), true);
    assert.equal(top, 0, "非跟随态 lastTop=0 漂移后 restorePosition 须准确归零");
    scroller.setFollow(true);
    clientH = 0; // clientHeight=0 但 scrollHeight=1000（折叠过渡态）
    top = 0;
    mockEl.emit("scroll");
    assert.equal(scroller.follow, true, "clientHeight=0 && scrollHeight>0 时 handleScroll 不得误退贴底跟随");
    scroller.withUpdate(() => { height = 1200; }, { streaming: true });
    clientH = 400;
    top = 0;
    assert.equal(scroller.restorePosition({ force: false }), true, "clientHeight=0 且 scrollHeight>0 期间 withUpdate 须保留 pendingRestore");
    assert.equal(top, 800, "容器恢复可见后应按原贴底态自动滚到底部");
    scroller.dispose();

    // 6) 已中止 AbortSignal 传入 observeVisibility=true 时不得创建悬空 ResizeObserver
    const prevRO = globalThis.ResizeObserver;
    let roCreated = 0;
    globalThis.ResizeObserver = class {
      constructor() { roCreated += 1; }
      observe() {}
      disconnect() {}
    };
    try {
      const aborted = new AbortController();
      aborted.abort();
      const deadScroller = createAutoFollowScroller(mockEl, { observeVisibility: true, signal: aborted.signal });
      assert.equal(roCreated, 0, "signal 已中止时不得创建无法释放的 ResizeObserver");
      deadScroller.dispose();
    } finally {
      globalThis.ResizeObserver = prevRO;
    }
  } finally {
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
});


function createPopupMock(overrides = {}) {
  return {
    activePopup: null,
    setActivePopup: noop,
    pendingPopup: null,
    hasPendingPopup: () => false,
    cancelPendingPopup: () => false,
    openDeferredPopup: noop,
    closeAppMenus: noop,
    registerAppMenuCloser: noop,
    registerSelectCommitter: noop,
    closePopup: noop,
    isKeyboardContextMenuEvent: () => false,
    contextMenuPointerPosition: () => null,
    resolveContextMenuPopupOptions: () => ({}),
    togglePopup: noop,
    openPopup: noop,
    renderPopup: noop,
    fitPopup: noop,
    ...overrides,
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
    getMainPaneComposer: () => ({ state: { selectedModel: "", selectedEffort: "", selectedSkills: [] } }),
    readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
    readMainSessionState: () => ({ selectedId: null, thread: null, creating: false, selectionVersion: 1 }),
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
    canPaneTakeFocus: () => false,
    canMainPaneTakeFocus: () => false,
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

function createCapabilitiesMock(overrides = {}) {
  return {
    claudeThreadId: id => String(id || "").startsWith("claude:"),
    antigravityThreadId: id => String(id || "").startsWith("antigravity:"),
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
    privateInputScope: s => s?.scope || (s?.device?.id ? JSON.stringify([s.device.id, s.device.createdAtMs ?? 0]) : null),
    validRelatedThreadId: () => false,
    normalizeRelatedView: () => null,
    subagentsEnabled: () => false,
    sideThreadsEnabled: () => false,
    panePollingEnabled: () => false,
    serviceSideThread: () => false,
    temporarySideThread: () => false,
    threadForkAllowed: () => false,
    threadForkHistoryAllowed: () => false,
    syncAntigravityForkCapability: () => false,
    syncAntigravitySideCapability: () => false,
    syncAntigravityGoalCapability: () => false,
    threadOwnedElsewhere: () => false,
    threadReadOnly: () => false,
    threadReadOnlyApartFromOwnership: () => false,
    threadActionReadOnly: () => false,
    threadReadOnlyMessage: () => "",
    isActiveThread: () => false,
    isComputerUseActive: () => false,
    ...overrides,
  };
}

async function createInstanceSettingsHarness({
  session = { scope: "local", readOnly: false },
  epoch = "ep-1",
  instanceRevision = 1,
  initialInstances = [],
  activeInstanceId = () => "codex:local",
  sessionInstanceEnabled = () => true,
  loadSessionInstances = null,
  api = async () => ({ ok: true }),
  copyText = async () => true,
  notice = noop,
  openedDialogs = [],
} = {}) {
  const dom = createMiniDom();
  const liveInstances = [...initialInstances];
  const syncInstances = next => {
    liveInstances.splice(0, liveInstances.length, ...next);
    return liveInstances;
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      navigator: { platform: "Win32", userAgent: "" },
      localStorage: createMemoryStorage(),
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: dom.element, button: dom.button },
      "ui/icons.js": {
        icon: name => {
          const s = dom.element("span", "ui-icon", name);
          s.dataset.icon = name;
          return s;
        },
      },
      "ui/clipboard.js": { copyText },
      "ui/dialog.js": {
        confirmAction: async () => true,
        openSettingsPrompt: () => ({ sync: noop, close: noop }),
        createModalDialog: opts => {
          const body = dom.element("div", "ui-modal-body");
          const foot = dom.element("div", "ui-modal-foot");
          const dialog = {
            dialog: dom.element("div"),
            opts,
            body,
            foot,
            open() { openedDialogs.push(dialog); },
            close() { opts?.onClose?.(); },
          };
          return dialog;
        },
      },
      "ui/notice.js": { notice },
      "core/pane-registry.js": {
        getAllRegisteredConversationPanes: () => [],
        getConversationPanesForThread: () => [],
        getMainPaneComposer: () => ({ state: { selectedEffort: "" } }),
        readMainComposerState: () => ({ selectedEffort: "" }),
      },
      "core/stores.js": {
        readCache: { get: async () => null, put: async () => {}, remove: async () => {} },
      },
      "core/actions.js": {
        loadModels: async () => [],
        refreshSkillCatalog: asyncNoop,
        updateComposer: noop,
      },
      "features/api.js": { api },
      "features/session/capabilities.js": createCapabilitiesMock({
        privateInputScope: s => s?.scope || s?.device?.id || "",
      }),
      "features/session/instances.js": {
        activeInstanceId,
        availableSessionInstances: () => liveInstances,
        sessionInstances: liveInstances,
        sessionInstanceEnabled,
      },
      "features/session/instance-catalog.js": {
        loadSessionInstances: async force => {
          if (typeof loadSessionInstances === "function") {
            const res = await loadSessionInstances(force, syncInstances);
            if (Array.isArray(res)) syncInstances(res);
            else if (Array.isArray(res?.instances)) syncInstances(res.instances);
            return res;
          }
          return { environments: [], instances: liveInstances };
        },
        setInstanceDisplay: asyncNoop,
      },
      "features/session/thread-cache.js": {
        invalidateModelCatalog: noop,
      },
      "features/settings/instance-api-settings.js": {
        mountInstanceApiSettings: () => ({ dispose: noop }),
      },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, sharedStateMod, cacheMod, pageMod, popupMod, menuPartsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/settings/shared-state.js"),
    loader.importModule("features/settings/instance-settings-cache.js"),
    loader.importModule("features/settings/instance-settings.js"),
    loader.importModule("ui/popup.js"),
    loader.importModule("ui/menu-parts.js"),
  ]);
  registerCleanup(() => {
    try { popupMod.closePopup(false, { immediate: true }); } catch {}
    try { menuPartsMod.flushClosingMenus(); } catch {}
  });
  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  sharedStateMod.sharedSettingsState.ready = true;
  sharedStateMod.sharedSettingsState.epoch = epoch;
  sharedStateMod.sharedSettingsState.instanceRevision = instanceRevision;
  return { dom, loader, stateMod, sharedStateMod, cacheMod, pageMod, syncInstances };
}


test("会话实例页版本与升级卡片：版本/保尾路径/合并紧凑操作标签、三端策略与失败详情弹窗", async () => {
  const apiCode = await readHarnessAsset("features/api.js");
  const styleSheet = loadHarnessCss();

  assert.match(apiCode, /path === "\/api\/settings\/instance" && body\?\.operation === "upgrade"/,
    "api.js 必须为手动升级放宽超时，避免长下载被 45 秒设置超时误断");
  const settingsBtnRules = styleSheet.findRules((_raw, _rule, sel) =>
    sel.includes(".appearance-screen")
    && sel.includes("button:not(")
    && sel.includes(".instance-version-tag")
    && sel.includes(".instance-version-inline-link")
  );
  assert.ok(
    settingsBtnRules.some(rule => rule.declarations.some(d => d.prop === "height" && d.value === "var(--settings-control-height)")),
    "28px 合并操作标签与行内详情链接必须豁免设置页 36px 通用按钮规则"
  );
  const versionTagTouchBefore = styleSheet.findRules(
    (_raw, _rule, sel) => sel.endsWith(".instance-version-tag::before"),
    { media: "max-width: 760px" }
  );
  assert.ok(
    versionTagTouchBefore.some(rule =>
      rule.declarations.some(d => d.prop === "content" && d.value === "\"\"")
      && rule.declarations.some(d => d.prop === "position" && d.value === "absolute")
      && rule.declarations.some(d => d.prop === "inset" && d.value === "-2px 0")
    ),
    "手机端 28px 操作标签必须通过透明伪元素满足 >=32px 触控热区"
  );

  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", ready: true, environmentId: "local", distribution: "", user: "", home: "C:\\Users\\dev", executable: "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd" },
    { id: "claude:wsl:u1", backend: "claude", label: "Claude · Ubuntu", ready: true, environmentId: "wsl:Ubuntu", distribution: "Ubuntu", user: "dev", home: "/home/dev", executable: "/home/dev/.local/bin/claude" },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, environmentId: "local", distribution: "", user: "", home: "C:\\Users\\dev", executable: "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe" },
  ];

  const copiedTexts = [];
  const openedDialogs = [];
  const apiCalls = [];
  let codexRuntime = {
    version: "0.170.0",
    path: "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
    installSource: "npm 全局安装 · Windows 本机",
    updateStrategy: "two-step",
    latestVersion: null,
    hasUpdate: false,
    lastCheckedAtMs: null,
    updating: false,
    blockedReason: "",
    externalReason: "",
    versionError: "",
    autoUpdateDescription: "写入 config.toml 关闭启动更新检查（check_for_update_on_startup = false），不影响手动升级。",
  };
  let codexDisableAuto = false;
  let nextUpgradeFails = false;

  const makeCodexPayload = (extra = {}) => ({
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    settingsEpoch: "ep-1",
    instanceRevision: 1,
    path: "C:\\Users\\dev\\.codex\\config.toml",
    revision: "rev-1",
    preferenceRevision: "pref-1",
    readOnly: false,
    readOnlyReason: "",
    updated: false,
    capabilities: {},
    capabilityError: "",
    extraSettings: [],
    models: [],
    settings: {
      todo: true, memories: false, memoriesAllowTools: true, multiAgent: true, goals: false,
      persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds: [],
      disableAutoUpdate: codexDisableAuto,
    },
    connection: { mode: "account", email: "dev@example.com", plan: "Pro", apiName: "", apiUrl: "", canConfigureApi: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    runtime: { ...codexRuntime },
    ...extra,
  });

  const h = await createInstanceSettingsHarness({
    session: { scope: "local", readOnly: false },
    epoch: "ep-1",
    instanceRevision: 1,
    initialInstances: instances,
    activeInstanceId: () => "codex:local",
    sessionInstanceEnabled: () => true,
    loadSessionInstances: async () => instances,
    copyText: async text => { copiedTexts.push(text); return true; },
    openedDialogs,
    api: async (path, payload) => {
      apiCalls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
      if (payload.instanceId === "codex:local") {
        if (payload.operation === "checkUpdate") {
          codexRuntime = { ...codexRuntime, latestVersion: "0.172.0", hasUpdate: true, lastCheckedAtMs: Date.now() };
          return makeCodexPayload({ updateCheck: { latestVersion: "0.172.0", hasUpdate: true, checkedAtMs: Date.now() } });
        }
        if (payload.operation === "upgrade") {
          if (nextUpgradeFails) {
            return makeCodexPayload({
              upgradeResult: { ok: false, upgraded: false, upToDate: false, message: "升级失败：EACCES", output: "npm ERR! code EACCES\npermission denied" },
            });
          }
          codexRuntime = { ...codexRuntime, version: "0.172.0", latestVersion: null, hasUpdate: false };
          return makeCodexPayload({
            upgradeResult: { ok: true, upgraded: true, upToDate: false, previousVersion: "0.170.0", currentVersion: "0.172.0", message: "已从 v0.170.0 升级至 v0.172.0，新会话将使用新版本。", output: "" },
          });
        }
        if (payload.operation === "save" && Object.hasOwn(payload.settings || {}, "disableAutoUpdate")) {
          codexDisableAuto = payload.settings.disableAutoUpdate;
          return makeCodexPayload({ updated: true });
        }
        return makeCodexPayload();
      }
      return {
        ok: true,
        instanceId: payload.instanceId,
        backend: payload.instanceId.startsWith("claude") ? "claude" : "antigravity",
        settingsEpoch: "ep-1", instanceRevision: 1, path: "/home/dev/.claude/settings.json",
        revision: "r1", preferenceRevision: "p1", readOnly: false, readOnlyReason: "", updated: false,
        capabilities: {}, capabilityError: "", extraSettings: [], models: [],
        settings: payload.instanceId.startsWith("claude")
          ? { awaySummaryEnabled: false, promptSuggestionEnabled: null, hiddenModelIds: [], disableAutoUpdate: false }
          : { hiddenModelIds: [], disableAutoUpdate: false },
        runtime: {
          version: payload.instanceId.startsWith("claude") ? "2.1.336" : "1.5.24",
          path: payload.instanceId.startsWith("claude") ? "/home/dev/.local/bin/claude" : "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe",
          installSource: "原生安装器", updateStrategy: "one-step",
          latestVersion: null, hasUpdate: false, lastCheckedAtMs: null, updating: false,
          blockedReason: payload.instanceId.startsWith("antigravity") ? "当前有 1 个进行中的会话，为避免中断任务请待会话结束后再升级。" : "",
          externalReason: "", versionError: "", autoUpdateDescription: "停止自动升级",
        },
        ...(payload.operation === "upgrade" ? { upgradeResult: { ok: true, upgraded: false, upToDate: true, message: "已是最新版本 v2.1.336。", output: "" } } : {}),
      };
    },
  });

  const page = h.dom.element("div", "appearance-settings-page");
  h.dom.document.body.append(page);
  const mounted = h.pageMod.mountInstanceSettingsPage({ page, section: "general" });
  registerCleanup(() => mounted.dispose());
  await mounted.show();

  // 1) 版本与升级卡片位于显示模型之前，展示当前版本、保尾路径与合并操作标签
  const headings = page.querySelectorAll(".instance-settings-section-heading").map(n => n.fullText());
  assert.equal(headings[0], "版本与升级");
  assert.equal(headings[1], "显示模型");
  const versionCtrl = page.querySelector(".instance-version-control");
  assert.equal(versionCtrl.children.length, 2, "当前版本行右侧必须严格只有版本号 + 1 个操作/状态标签");
  assert.equal(page.querySelector(".instance-version-number").textContent, "v0.170.0");
  const instSelectInitial = page.querySelector("#settings-general-instance");
  assert.ok(
    instSelectInitial.selectOptions.every(o => !o.description),
    "已安装实例在「会话实例」下拉列表中不得展示版本号或“选中后查看版本”",
  );
  const actionTag = page.querySelector("#settings-general-version-action");
  assert.equal(actionTag.textContent, "检查更新");
  assert.equal(page.querySelector(".instance-path-prefix").textContent, "C:\\Users\\dev\\AppData\\Roaming\\npm");
  assert.equal(page.querySelector(".instance-path-tail").textContent, "\\codex.cmd");

  // 复制路径按钮
  page.querySelector("#settings-general-copy-path").click();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(copiedTexts, ["C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd"]);

  // 2) 点击检查更新 -> 变为合并后的绿色「↑ 升级 v0.172.0」标签
  actionTag.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(apiCalls.at(-1).payload.operation, "checkUpdate");
  const upgradeTag = page.querySelector("#settings-general-version-action");
  assert.ok(upgradeTag.classList.contains("instance-version-tag--upgrade"));
  assert.ok(upgradeTag.fullText().includes("升级 v0.172.0"));
  assert.equal(page.querySelector(".instance-version-control").children.length, 2);
  assert.ok(
    instSelectInitial.selectOptions.every(o => !o.description),
    "检查更新发现新版本后，下拉列表仍不得显示版本或新版本提示",
  );

  // 3) 升级失败 -> 展示「查看详情」弹窗与「重试升级」红色标签
  nextUpgradeFails = true;
  upgradeTag.click();
  await new Promise(r => setTimeout(r, 10));
  const detailLink = page.querySelector(".instance-version-inline-link");
  assert.ok(detailLink, "升级失败且有输出日志时必须渲染行内「查看详情」按钮");
  detailLink.click();
  assert.equal(openedDialogs.length, 1);
  assert.match(openedDialogs[0].body.querySelector(".instance-upgrade-log-pre").textContent, /EACCES/);
  const retryTag = page.querySelector("#settings-general-version-action");
  assert.ok(retryTag.classList.contains("instance-version-tag--retry"));
  assert.ok(retryTag.fullText().includes("重试升级"));

  // 4) 重试升级成功 -> 更新为 v0.172.0
  nextUpgradeFails = false;
  retryTag.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(page.querySelector(".instance-version-number").textContent, "v0.172.0");

  // 5) 切换「禁用自动升级」开关 -> 提交 { disableAutoUpdate: true }
  const disableSwitch = page.querySelector("#settings-general-disableAutoUpdate");
  assert.equal(disableSwitch.checked, false);
  disableSwitch.checked = true;
  disableSwitch.onchange();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(apiCalls.at(-1).payload.settings, { disableAutoUpdate: true });
  assert.equal(page.querySelector("#settings-general-disableAutoUpdate").checked, true);

  // 6) Codex App 外部托管 -> 渲染静态「外部托管」徽章（无点击升级标签）
  codexRuntime = { ...codexRuntime, updateStrategy: "external", externalReason: "当前路径由 Codex App 托管，请通过 Codex App 更新。" };
  await mounted.show(true);
  assert.equal(page.querySelector("#settings-general-version-action"), null);
  assert.equal(page.querySelector(".instance-version-control").querySelector(".ui-badge").textContent, "外部托管");

  // 7) 切换到 Claude (one-step) 与 Antigravity (会话占用)
  const instSelect = page.querySelector("#settings-general-instance");
  instSelect.value = "claude:wsl:u1";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(page.querySelector("#settings-general-version-action").textContent, "检查并升级");
  page.querySelector("#settings-general-version-action").click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(apiCalls.at(-1).payload.operation, "upgrade");

  instSelect.value = "antigravity:local";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(page.querySelector("#settings-general-version-action"), null);
  assert.equal(page.querySelector(".instance-version-control").querySelector(".ui-badge").textContent, "会话占用");

  mounted.dispose();
});


test("会话实例默认提供本机三实例：未安装实例显示安装按钮、失败看日志重试、安装后自动刷新目录并解锁设置与显示开关", async () => {
  const apiCode = await readHarnessAsset("features/api.js");
  assert.match(apiCode, /body\?\.operation === "install"/, "api.js 必须为一键安装放宽 11 分钟超时");

  let claudeInstalled = false;
  let installFailsNext = true;
  let loadInstancesCalls = 0;
  const openedDialogs = [];
  const apiCalls = [];
  const getCatalog = () => [
    { id: "codex:local", backend: "codex", label: "Codex", installed: false, ready: false, status: "未安装", environmentId: "local", distribution: "", user: "", home: "C:\\Users\\dev", executable: "" },
    { id: "claude:local", backend: "claude", label: "Claude", installed: claudeInstalled, ready: claudeInstalled, status: claudeInstalled ? "可接入" : "未安装", environmentId: "local", distribution: "", user: "", home: "C:\\Users\\dev", executable: claudeInstalled ? "C:\\Users\\dev\\.local\\bin\\claude.exe" : "" },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: false, ready: false, status: "未安装", environmentId: "local", distribution: "", user: "", home: "C:\\Users\\dev", executable: "" },
  ];

  const makeClaudeResponse = (extra = {}) => ({
    ok: true,
    instanceId: "claude:local",
    backend: "claude",
    settingsEpoch: "ep-1",
    instanceRevision: 1,
    path: "C:\\Users\\dev\\.claude\\settings.json",
    revision: "rev-1",
    preferenceRevision: "pref-1",
    readOnly: false,
    readOnlyReason: "",
    updated: false,
    capabilities: {},
    capabilityError: "",
    extraSettings: [],
    ...(claudeInstalled ? { models: [], connection: { mode: "account", email: "", plan: "", apiName: "", apiUrl: "", canConfigureApi: false } } : {}),
    settings: { awaySummaryEnabled: false, promptSuggestionEnabled: null, hiddenModelIds: [], disableAutoUpdate: false },
    runtime: claudeInstalled ? {
      installed: true, version: "2.1.336", path: "C:\\Users\\dev\\.local\\bin\\claude.exe",
      installSource: "原生安装器 · Windows 本机", updateStrategy: "one-step",
      latestVersion: null, hasUpdate: false, lastCheckedAtMs: null, updating: false,
      blockedReason: "", externalReason: "", versionError: "",
      autoUpdateDescription: "在原生配置写入 env.DISABLE_AUTOUPDATER = \"1\"", installDescription: "",
    } : {
      installed: false, version: null, path: "",
      installSource: "未安装 · Windows 本机", updateStrategy: "installable",
      latestVersion: null, hasUpdate: false, lastCheckedAtMs: null, updating: false,
      blockedReason: "", externalReason: "", versionError: "",
      autoUpdateDescription: "", installDescription: "本机尚未安装 Claude CLI，点击右侧经 Anthropic 官方安装脚本一键安装（需已安装 Git for Windows）。",
    },
    ...extra,
  });

  const h = await createInstanceSettingsHarness({
    session: { scope: "local", readOnly: false },
    epoch: "ep-1",
    instanceRevision: 1,
    initialInstances: getCatalog(),
    activeInstanceId: () => "codex:local",
    sessionInstanceEnabled: () => false,
    openedDialogs,
    loadSessionInstances: async (_force, syncInstances) => {
      loadInstancesCalls += 1;
      const next = syncInstances(getCatalog());
      return { instances: next };
    },
    api: async (path, payload) => {
      apiCalls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
      if (payload.instanceId === "claude:local") {
        if (payload.operation === "install") {
          if (installFailsNext) {
            return makeClaudeResponse({
              installResult: { ok: false, installed: false, version: null, path: "", message: "安装失败：网络超时", output: "Invoke-WebRequest: unable to connect" },
            });
          }
          claudeInstalled = true;
          return makeClaudeResponse({
            installResult: { ok: true, installed: true, version: "2.1.336", path: "C:\\Users\\dev\\.local\\bin\\claude.exe", message: "已安装 Claude v2.1.336，现可开启「显示此实例」使用。", output: "" },
          });
        }
        return makeClaudeResponse();
      }
      return {
        ok: true, instanceId: payload.instanceId, backend: payload.instanceId.split(":")[0],
        settingsEpoch: "ep-1", instanceRevision: 1, path: "C:\\Users\\dev\\.codex\\config.toml",
        revision: "r1", preferenceRevision: "p1", readOnly: false, readOnlyReason: "", updated: false,
        capabilities: {}, capabilityError: "", extraSettings: [],
        settings: payload.instanceId.startsWith("codex")
          ? { todo: null, memories: null, memoriesAllowTools: true, multiAgent: null, goals: null, persistentSideThreads: false, disableAutoUpdate: false }
          : { hiddenModelIds: [], disableAutoUpdate: false },
        runtime: {
          installed: false, version: null, path: "", installSource: "未安装 · Windows 本机",
          updateStrategy: "installable", latestVersion: null, hasUpdate: false, lastCheckedAtMs: null,
          updating: false, blockedReason: "", externalReason: "", versionError: "",
          autoUpdateDescription: "", installDescription: "本机尚未安装，点击右侧一键安装。",
        },
      };
    },
  });

  const page = h.dom.element("div", "appearance-settings-page");
  h.dom.document.body.append(page);
  const mounted = h.pageMod.mountInstanceSettingsPage({ page, section: "general" });
  registerCleanup(() => mounted.dispose());
  await mounted.show();

  // 1) 默认三实例全部可选（即便均未安装）
  const instSelect = page.querySelector("#settings-general-instance");
  assert.deepEqual(instSelect.selectOptions.map(o => o.value), ["codex:local", "claude:local", "antigravity:local"]);
  assert.ok(instSelect.selectOptions.every(o => !o.disabled), "会话实例页应允许选中所有未安装的本机默认实例");
  assert.ok(instSelect.selectOptions.every(o => o.description === "未安装"));

  // 切换到未安装的 Claude
  instSelect.value = "claude:local";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 15));

  // 2) 未安装态：显示此实例禁用、版本显示「未安装」+ 绿色「安装」标签、不渲染下方显示模型/常规设置空卡片
  const displaySwitch = page.querySelector(".instance-settings-target").querySelector(".ui-switch");
  assert.equal(displaySwitch.disabled, true, "未安装实例必须禁用「显示此实例」开关");
  assert.equal(page.querySelector(".instance-version-number").textContent, "未安装");
  const installBtn = page.querySelector("#settings-general-version-action");
  assert.ok(installBtn.classList.contains("instance-version-tag--upgrade"));
  assert.ok(installBtn.fullText().includes("安装"));
  assert.deepEqual(page.querySelectorAll(".instance-settings-section-heading").map(n => n.fullText()), ["版本与升级"]);
  assert.equal(page.querySelector("#settings-general-disableAutoUpdate"), null, "未安装时不展示禁用自动升级开关");

  // 3) 安装失败 -> 显示「查看详情」弹窗与「重试安装」红色标签
  installBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.at(-1).payload.operation, "install");
  const detailLink = page.querySelector(".instance-version-inline-link");
  assert.ok(detailLink);
  detailLink.click();
  assert.equal(openedDialogs.length, 1);
  assert.match(openedDialogs[0].body.querySelector(".instance-upgrade-log-pre").textContent, /Invoke-WebRequest/);
  const retryBtn = page.querySelector("#settings-general-version-action");
  assert.ok(retryBtn.classList.contains("instance-version-tag--retry"));
  assert.ok(retryBtn.fullText().includes("重试安装"));

  // 4) 重试安装成功 -> 自动刷新实例目录、展示真实版本与路径、解锁「显示此实例」与完整配置卡片
  installFailsNext = false;
  const callsBefore = loadInstancesCalls;
  retryBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.ok(loadInstancesCalls > callsBefore, "安装成功后必须强制刷新全局实例目录");
  assert.equal(page.querySelector(".instance-version-number").textContent, "v2.1.336");
  assert.equal(page.querySelector(".instance-path-tail").textContent, "\\claude.exe");
  assert.equal(page.querySelector(".instance-settings-target").querySelector(".ui-switch").disabled, false, "安装完成后应解锁「显示此实例」开关");
  assert.ok(page.querySelector("#settings-general-disableAutoUpdate"), "安装完成后应展示禁用自动升级开关");
  assert.ok(page.querySelectorAll(".instance-settings-section-heading").map(n => n.fullText()).includes("显示模型"), "安装完成后应恢复完整实例配置卡片");

  mounted.dispose();
});


test("会话实例多轮排查回归：冷启动未安装不持久化误启、安装中切实例不误报错、远程 updating 不锁死重读、命名/优化隐藏未安装槽位及 CSS 优先级", async () => {
  const styleSheet = loadHarnessCss();

  // 1) CSS 优先级与交互状态核对（F10 / F11）
  assert.equal(styleSheet.hasDeclaration(".instance-version-tag--busy", "opacity", "1"), true,
    "busy 标签必须保持 opacity:1");
  assert.equal(styleSheet.hasDeclaration(".instance-version-tag--busy", "cursor", "default"), true,
    "busy 标签必须保持 cursor:default");
  assert.equal(styleSheet.hasDeclaration(".instance-version-tag.instance-version-tag--busy:disabled", "opacity", "1"), true,
    "busy 标签必须以更高优先级覆盖全局 button:disabled 的 opacity:.45");
  assert.equal(styleSheet.hasDeclaration(".instance-version-tag.instance-version-tag--busy:disabled", "cursor", "default"), true,
    "busy 标签禁用态必须以更高优先级覆盖全局 button:disabled 的 cursor");
  assert.ok(
    styleSheet.findRules(":root[data-theme=light] .instance-version-tag--upgrade:active:not(:disabled)").length > 0,
    "浅色主题绿色升级/安装标签必须具备独立 :active 规则，不被 :hover 覆盖"
  );
  assert.ok(
    styleSheet.findRules(".instance-path-copy:hover:not(:disabled)").length > 0,
    "程序路径复制按钮必须提供 :hover 反馈"
  );
  assert.equal(
    styleSheet.hasDeclaration(".appearance-card .appearance-field.instance-path-row > .appearance-field-copy", "flex", "1 1 180px"),
    true,
    "程序路径左侧说明列 flex-basis 优先级必须高于通用 .appearance-field-copy"
  );

  // 2) 冷启动未安装 Codex 迁移与 sessionInstanceEnabled 隔离（F1）
  const savedPatches = [];
  const coldAppearance = { sessionTypes: { codex: true, claude: false, antigravity: false }, sessionInstances: null, sessionFilter: "all" };
  let coldSharedStateMod = null;
  let coldCreationMod = null;
  const coldLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element: () => ({ append: noop, replaceChildren: noop, dataset: {} }) },
      "ui/notice.js": { notice: noop },
      "ui/switch.js": { createSwitch: () => ({ dataset: {} }) },
      "core/actions.js": {
        loadSidebar: asyncNoop,
        renderSidebar: noop,
        updateComposer: noop,
        saveSharedSettings: async patch => {
          savedPatches.push(patch);
          coldSharedStateMod.sharedSettingsState.settings.sessionInstances = { ...patch.sessionInstances };
          coldAppearance.sessionInstances = { ...patch.sessionInstances };
        },
      },
      "core/pane-registry.js": {
        getMainPaneRef: () => null,
        readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }),
      },
      "features/appearance/theme.js": { appearance: coldAppearance },
      "features/composer/new-chat.js": {
        setCreationBackend: v => coldCreationMod.setCreationInstanceId(v),
      },
      "features/session/capabilities.js": {
        conversationBackend: () => "codex",
        privateInputScope: () => "local",
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => null,
        warmCachedModelCatalogs: noop,
      },
      "features/sidebar/filters.js": { sessionFilterValue: () => "all" },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map() },
      "features/api.js": {
        api: async () => ({
          types: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }, { id: "antigravity", label: "Antigravity" }],
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", user: "", executable: "", installed: false, ready: false, legacyDefault: false, status: "未安装" },
            { id: "claude:local", backend: "claude", label: "Claude", environmentId: "local", distribution: "", user: "", executable: "C:\\claude.exe", installed: true, ready: true, legacyDefault: false, status: "可接入" },
            { id: "antigravity:local", backend: "antigravity", label: "Antigravity", environmentId: "local", distribution: "", user: "", executable: "", installed: false, ready: false, legacyDefault: false, status: "未安装" },
          ],
        }),
      },
    },
  });
  registerCleanup(() => coldLoader.dispose());
  const [coldStateMod, sharedStateModCold, creationStateModCold, instancesMod, catalogMod] = await Promise.all([
    coldLoader.importModule("core/state.js"),
    coldLoader.importModule("features/settings/shared-state.js"),
    coldLoader.importModule("features/composer/creation-state.js"),
    coldLoader.importModule("features/session/instances.js"),
    coldLoader.importModule("features/session/instance-catalog.js"),
  ]);
  coldSharedStateMod = sharedStateModCold;
  coldCreationMod = creationStateModCold;
  coldStateMod.setNativeConnectionVersion(1);
  coldStateMod.setSession({ device: { id: "dev-cold" }, scope: "local" });
  coldStateMod.setSidebar(null);
  sharedStateModCold.sharedSettingsState.ready = true;
  sharedStateModCold.sharedSettingsState.epoch = "ep-cold";
  sharedStateModCold.sharedSettingsState.settings.sessionInstances = null;
  creationStateModCold.setCreationInstanceId("codex:local");
  creationStateModCold.assignCreationBackend("codex");
  // 模拟冷启动先跑了 applySessionPreferences（此时 sessionInstances 为空，触发了回退目录）
  catalogMod.applySessionPreferences();
  // 随后 /api/settings/environments 返回：codex:local 实际未安装
  await catalogMod.loadSessionInstances(false);
  assert.equal(instancesMod.sessionInstanceEnabled("codex:local"), false, "未安装的 codex:local 不得视为已启用");
  assert.deepEqual([...instancesMod.enabledInstanceIds()], [], "未安装实例不得进入 enabledInstanceIds");
  // 开启已安装的 claude:local 后，提交给服务端的 sessionInstances 中 codex:local 必须为 false
  await catalogMod.setInstanceDisplay("claude:local", true);
  assert.equal(savedPatches.at(-1).sessionInstances["codex:local"], false, "冷启动未安装 Codex 绝不能被持久化为 true");
  assert.equal(savedPatches.at(-1).sessionInstances["claude:local"], true);
  assert.equal(creationStateModCold.creationInstanceId, "claude:local", "新建会话默认目标必须从未安装 codex:local 切到已安装就绪的 claude:local");
  // 即使历史偏好里强行残留 codex:local=true，未安装时 sessionInstanceEnabled 仍返回 false
  coldAppearance.sessionInstances["codex:local"] = true;
  assert.equal(instancesMod.sessionInstanceEnabled("codex:local"), false, "历史偏好残留 true 也不得暴露未安装实例");

  // 3) 安装中途切换实例不误触发 checkedResult 报错、远程 updating 不锁死重读、手动重读清除过期错误（F2 / F3 / F6 / F7）
  let claudeInstalled = false;
  let codexRemoteUpdating = true;
  let readCallsDuringInstall = 0;
  let installInFlight = false;
  let resolveInstall = null;
  const notices = [];
  const currentInstances = () => [
    { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", user: "", home: "C:\\Users\\t", executable: "C:\\codex.exe", installed: true, ready: true },
    { id: "claude:local", backend: "claude", label: "Claude", environmentId: "local", distribution: "", user: "", home: "C:\\Users\\t", executable: claudeInstalled ? "C:\\claude.exe" : "", installed: claudeInstalled, ready: claudeInstalled },
  ];
  let regHarness = null;
  regHarness = await createInstanceSettingsHarness({
    session: { readOnly: false, device: { id: "dev-reg" }, capabilities: { sharedSettings: true } },
    epoch: "ep-reg",
    instanceRevision: 1,
    initialInstances: currentInstances(),
    activeInstanceId: () => "codex:local",
    sessionInstanceEnabled: id => id === "codex:local",
    loadSessionInstances: async (_force, syncInstances) => {
      const next = syncInstances(currentInstances());
      return { environments: [], instances: next };
    },
    notice: (text, err = false) => notices.push({ text, err }),
    api: async (path, payload = {}) => {
      if (path !== "/api/settings/instance") return { ok: true };
      const id = payload.instanceId;
      const op = payload.operation || "read";
      if (op === "read" && installInFlight) readCallsDuringInstall += 1;
      if (op === "install" && id === "claude:local") {
        installInFlight = true;
        // 模拟后端在返回前先广播 instance_settings_changed
        regHarness.sharedStateMod.notifySharedSettings({ instance: true, instanceId: "claude:local", epoch: "ep-reg", instanceRevision: 2 });
        return new Promise(resolve => { resolveInstall = resolve; });
      }
      if (id === "codex:local") {
        return {
          ok: true, instanceId: "codex:local", backend: "codex", settingsEpoch: "ep-reg", instanceRevision: 1,
          path: "C:\\config.toml", revision: "r1", preferenceRevision: "p1", readOnly: false, readOnlyReason: "",
          settings: { todo: false, memories: false, multiAgent: false, goals: false, ultraReasoningEnabled: false, hiddenModelIds: [], disableAutoUpdate: false },
          capabilities: {}, capabilityError: "", extraSettings: [],
          models: [{ model: "gpt-5.4", displayName: "GPT-5.4" }],
          runtime: {
            installed: true, version: "0.170.0", path: "C:\\codex.exe", installSource: "npm · Windows 本机",
            updateStrategy: "two-step", latestVersion: null, hasUpdate: false, lastCheckedAtMs: null,
            updating: codexRemoteUpdating, blockedReason: "", externalReason: "", versionError: "",
            autoUpdateDescription: "Codex 自动升级", installDescription: "",
          },
        };
      }
      return {
        ok: true, instanceId: "claude:local", backend: "claude", settingsEpoch: "ep-reg", instanceRevision: 2,
        path: "C:\\settings.json", revision: claudeInstalled ? "rc1" : "", preferenceRevision: "", readOnly: false, readOnlyReason: "",
        settings: claudeInstalled ? { awaySummaryEnabled: false, promptSuggestionEnabled: null, hiddenModelIds: [], disableAutoUpdate: false } : {},
        capabilities: {}, capabilityError: "", extraSettings: [],
        models: claudeInstalled ? [{ model: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" }] : [],
        runtime: {
          installed: claudeInstalled, version: claudeInstalled ? "2.1.336" : null, path: claudeInstalled ? "C:\\claude.exe" : "",
          installSource: claudeInstalled ? "原生 CLI · Windows 本机" : "未安装 · Windows 本机",
          updateStrategy: claudeInstalled ? "one-step" : "installable",
          latestVersion: null, hasUpdate: false, lastCheckedAtMs: null,
          updating: false, blockedReason: "", externalReason: "", versionError: "",
          autoUpdateDescription: "", installDescription: "一键安装 Claude CLI。",
        },
      };
    },
  });
  const page = regHarness.dom.element("div", "appearance-settings-page");
  regHarness.dom.document.body.append(page);
  const mounted = regHarness.pageMod.mountInstanceSettingsPage({ page, section: "general" });
  registerCleanup(() => mounted.dispose());
  await mounted.show();

  // F6: 远程 runtime.updating === true 时，「重新读取」必须保持可用（不死锁）
  const reloadBtn = page.querySelectorAll("button").find(b => b.textContent.includes("重新读取"));
  assert.ok(reloadBtn, "应渲染重新读取按钮");
  assert.equal(reloadBtn.disabled, false, "远程 updating=true 不得禁用「重新读取」导致页面死锁");
  codexRemoteUpdating = false;
  reloadBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(page.querySelector("#settings-general-version-action").textContent, "检查更新");

  // F2 + F3: 切到未安装的 claude:local 点击安装，中途切回 codex:local，安装完成后不得报 backend 不匹配错误，也不得在安装途中触发重复 read()
  const instSelect = page.querySelector("#settings-general-instance");
  instSelect.value = "claude:local";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 15));
  const installBtn = page.querySelector("#settings-general-version-action");
  installBtn.click();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(readCallsDuringInstall, 0, "安装中途收到 instance_settings_changed 不得提前并发 read()");
  // 切回 codex:local
  instSelect.value = "codex:local";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 10));
  // 此时 claude:local 安装成功返回
  claudeInstalled = true;
  installInFlight = false;
  resolveInstall({
    ok: true, instanceId: "claude:local", backend: "claude", settingsEpoch: "ep-reg", instanceRevision: 2,
    path: "C:\\settings.json", revision: "rc1", preferenceRevision: "p2", readOnly: false, readOnlyReason: "",
    settings: { awaySummaryEnabled: false, promptSuggestionEnabled: null, hiddenModelIds: [], disableAutoUpdate: false },
    capabilities: {}, capabilityError: "", extraSettings: [],
    models: [{ model: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" }],
    installResult: { ok: true, installed: true, version: "2.1.336", path: "C:\\claude.exe", message: "已安装 Claude v2.1.336。", output: "" },
    runtime: {
      installed: true, version: "2.1.336", path: "C:\\claude.exe", installSource: "原生 CLI · Windows 本机",
      updateStrategy: "one-step", latestVersion: null, hasUpdate: false, lastCheckedAtMs: null,
      updating: false, blockedReason: "", externalReason: "", versionError: "",
      autoUpdateDescription: "Claude 自动升级", installDescription: "",
    },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(notices.some(n => n.err && n.text.includes("无法确认")), false, "安装中途切去其他实例时 checkedResult 不得误报 backend 不匹配");
  // 切回 claude:local 应已解锁为已安装态，没有假“重试升级”
  instSelect.value = "claude:local";
  instSelect.onchange();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(page.querySelector(".instance-version-number").textContent, "v2.1.336");
  assert.equal(page.querySelector("#settings-general-version-action").textContent, "检查并升级");
  assert.equal(
    instSelect.selectOptions.find(o => o.value === "claude:local").description,
    undefined,
    "安装完成后下拉项应清除「未安装」且不显示版本号",
  );

  mounted.dispose();

  // 4) R2-F1 + R2-F7: dialog.js 悬停预读对 null 免疫；remote-settings.js 在全未安装后安装 claude:local 返回指令页自动切换至已安装项
  const dialogCode = await readHarnessAsset("features/appearance/dialog.js");
  assert.match(dialogCode, /Promise\.resolve\(prepare\(\)\)\.catch/, "全未安装时悬停权限/指令入口不得因 null.catch 抛未捕获异常");
  let instrClaudeInstalled = false;
  const instrH = await createInstructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return {
      environments: [{ id: "local", user: "", executables: instrClaudeInstalled ? { claude: "C:\\claude.exe" } : {} }],
      instances: [
        { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", user: "", installed: false },
        { id: "claude:local", backend: "claude", label: "Claude", environmentId: "local", user: "", installed: instrClaudeInstalled },
      ],
    };
    assert.equal(body.instanceId, "claude:local");
    return { content: "Claude 指令\n", revision: "rc-1", exists: true, path: "C:\\CLAUDE.md" };
  });
  const instrPage = instrH.mount();
  await instrPage.settings.show("instructions");
  assert.equal(instrPage.get("instruction-instance").value, "", "全部未安装时自定义指令实例选择器应为空而非回落禁用 Codex");
  assert.equal(instrPage.get("instruction-instance").selectOptions.find(o => o.value === "codex:local").disabled, true);
  assert.equal(instrPage.get("instruction-instance").selectOptions.find(o => o.value === "codex:local").description, "未安装");
  // 安装 claude:local 后重新进入自定义指令页，自动从未安装的 codex:local 切到刚安装的 claude:local
  instrClaudeInstalled = true;
  await instrPage.settings.show("instructions");
  assert.equal(instrPage.get("instruction-instance").value, "claude:local", "安装 claude:local 后返回自定义指令页应自动切至已安装实例");
  assert.equal(instrPage.get("instruction-content").value, "Claude 指令\n");
  instrPage.settings.dispose();

  // 5) 架构收口回归：:where() 禁用悬停降权、select 全禁用空选不回落禁用项、abortInstanceSettingsRead 与 syncInstanceCatalogAndStore
  const disabledHoverRules = styleSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(":where(button:disabled:hover")
    && sel.includes(":not(.instance-version-tag))")
    && sel.endsWith(":not(.ui-segmented-item)")
  );
  assert.ok(
    disabledHoverRules.some(rule => rule.declarations.some(d => d.prop === "background" && d.value === "transparent")),
    "全局禁用悬停透明规则应经 :where() 降权并排除 .instance-version-tag，避免悬停 busy 标签时背景透明"
  );
  const bareBtnDisabled = styleSheet.findRules("button:disabled", { exact: true });
  assert.ok(
    bareBtnDisabled.some(rule =>
      rule.declarations.some(d => d.prop === "opacity" && /^0?\.45$/.test(d.value))
      && rule.declarations.some(d => d.prop === "cursor" && d.value === "not-allowed")
    ),
    "全局 button:disabled 应保持 (0,1,1) 覆盖 button,select{cursor:pointer}，同时由 .instance-version-tag.instance-version-tag--busy:disabled 覆盖"
  );
  assert.deepEqual(
    instancesMod.installedSessionInstances([
      { id: "codex:local", installed: false },
      { id: "claude:local", installed: true },
      { id: "claude:wsl:1" },
    ]).map(item => item.id),
    ["claude:local", "claude:wsl:1"],
    "installedSessionInstances 领域视图应统一过滤未安装本机默认槽位",
  );
  const selHarness = await createSelectComponentHarness();
  const emptySel = selHarness.selectControl("all-disabled-select", "全部未安装", [
    { value: "codex:local", label: "Codex", disabled: true },
    { value: "claude:local", label: "Claude", disabled: true },
  ], "");
  assert.equal(emptySel.value, "", "全部选项均禁用且当前值为空时不得回落选中已禁用项");
  emptySel.selectAllowEmpty = true;
  selHarness.setSelectValue(emptySel, "");
  assert.equal(emptySel.value, "");
  assert.equal(emptySel.children[0].textContent, "尚未选择");
  // syncInstanceCatalogAndStore 在目录缺失目标实例或含 error 时必须返回 synced: false
  const missingSync = await regHarness.cacheMod.syncInstanceCatalogAndStore("missing:local", "general", { ok: true }, { expectedInstalled: true });
  assert.equal(missingSync.synced, false, "目录同步后目标实例缺失时 synced 必须为 false");
});


test("UI-003: 全库焦点治理（输入模态仲裁、动作/右键弹层回焦边界与 1px 内描边样式统一）", async () => {
  const [sessionMenuSrc, workspacePreviewSrc, markdownSrc, appearanceDialogSrc, bridgeCssText, managementCssText] = await Promise.all([
    readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/markdown.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-management/src/components/harness/harness-bridge.css", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-management/src/styles.css", import.meta.url), "utf8"),
  ]);
  const styleSheet = loadHarnessCss();
  const bridgeSheet = parseCss(bridgeCssText, { source: "apps/elves-management/src/components/harness/harness-bridge.css" });
  const managementSheet = parseCss(managementCssText, { source: "apps/elves-management/src/styles.css" });

  // 1) 核对 Harness 与代理管理器样式：1px 内描边统一、悬停操作栏单独拆分 :has() 防旧 WebView 丢弃、特指度不反压 PC 侧栏、指针模态屏蔽误触 :focus-visible
  assert.equal(styleSheet.hasDeclaration(".row-menu-button:focus-visible", "outline", "1px solid var(--focus-ring)"), true,
    "会话/项目行菜单按钮必须使用 1px 内描边，避免 2px 外描边被侧栏滚动条裁切");
  assert.equal(styleSheet.hasDeclaration(".row-menu-button:focus-visible", "outline-offset", "-1px"), true,
    "会话/项目行菜单按钮必须使用 -1px 内偏移");
  const threadRowHasFocusRules = styleSheet.findRules(
    ":where(:root:not([data-input-modality=pointer]) .thread-row:has(>:focus-visible)) .row-menu-button:not(:disabled)",
    { exact: true }
  );
  assert.ok(
    threadRowHasFocusRules.some(rule => rule.declarations.some(d => d.prop === "opacity" && d.value === "1")),
    "侧栏行菜单 :has() 规则须以 :where() 降权且独立成块，避免压过 :disabled 与 PC :not(:hover) 互斥规则"
  );
  for (const sel of [
    ".workspace-reader-tab-select:focus-visible",
    ".workspace-reader-tab-close:focus-visible",
    ".workspace-reader-toggle:focus-visible",
  ]) {
    assert.equal(styleSheet.hasDeclaration(sel, "outline", "1px solid var(--focus-ring)"), true);
    assert.equal(styleSheet.hasDeclaration(sel, "outline-offset", "-1px"), true);
  }
  assert.equal(styleSheet.hasDeclaration(".session-files-list .session-tools-file:focus-visible", "position", "relative"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-list .session-tools-file:focus-visible", "z-index", "1"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-list .session-tools-file:focus-visible", "outline", "1px solid var(--focus-ring)"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-list .session-tools-file:focus-visible", "outline-offset", "-1px"), true);
  // 悬停操作栏与 :has(:focus-visible) 必须拆分为独立规则，防止旧 WebView 整条丢弃悬停显示
  const userMsgHoverRules = styleSheet.findRules(".user-message:hover > .message-action-space .user-message-action");
  assert.ok(
    userMsgHoverRules.some(rule =>
      rule.declarations.some(d => d.prop === "opacity" && d.value === "1")
      && rule.selectors.every(sel => !sel.includes(":has("))
    ),
    ".user-message:hover 操作栏规则须声明 opacity:1 且不得与 :has() 混写在同一规则块"
  );
  const userMsgFocusHasRules = styleSheet.findRules(
    ":root:not([data-input-modality=pointer]) .user-message:has(:focus-visible) > .message-action-space .user-message-action",
    { exact: true }
  );
  assert.ok(
    userMsgFocusHasRules.some(rule => rule.declarations.some(d => d.prop === "opacity" && d.value === "1")),
    ".user-message:has(:focus-visible) 操作栏规则须独立成块且声明 opacity:1"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root:not([data-input-modality=pointer]) .composer-toolbar .permission-button:focus-visible", "background")),
    "var(--composer-hover,var(--hover))"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(".composer-toolbar .permission-button[aria-expanded=true]", "background")),
    "var(--composer-hover,var(--hover))"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root:not([data-input-modality=pointer]) .appearance-screen .select-trigger:focus-visible", "background")),
    "var(--composer-hover,var(--hover))"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(".appearance-screen .select-trigger[aria-expanded=true]", "background")),
    "var(--composer-hover,var(--hover))"
  );
  const harnessPointerSuppress = styleSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(":root[data-input-modality=pointer]") && sel.endsWith(":focus-visible")
  );
  assert.ok(
    harnessPointerSuppress.some(rule => rule.declarations.some(d => d.prop === "outline" && d.value === "none")),
    "Harness 指针模态必须屏蔽误触 :focus-visible 轮廓"
  );
  const bridgePointerSuppress = bridgeSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(':root[data-input-modality="pointer"]') && sel.endsWith(":focus-visible")
  );
  assert.ok(
    bridgePointerSuppress.some(rule => rule.declarations.some(d => d.prop === "outline" && d.value === "none")),
    "代理管理器桥接样式指针模态必须屏蔽误触 :focus-visible 轮廓"
  );
  for (const sel of [".proxy-status-address-copy:focus-visible", ".json-viewer button:focus-visible"]) {
    assert.equal(managementSheet.hasDeclaration(sel, "outline", "1px solid hsl(var(--ring))"), true);
    assert.equal(managementSheet.hasDeclaration(sel, "outline-offset", "-1px"), true);
  }
  // 1a) 核对第 1 轮审查修复点：session-menu 捕获阶段同步 keyboard、独立预览页初始化 inputModality、markdown 键盘传 position=null、取色器传 managesAria: true
  assert.match(sessionMenuSrc, /document\.documentElement\.dataset\.inputModality = "keyboard";/);
  assert.match(workspacePreviewSrc, /document\.documentElement\.dataset\.inputModality = "pointer";[\s\S]*window\.addEventListener\("keydown", syncKeyboardModality, true\);/);
  assert.match(markdownSrc, /showLocalFileMenu\(link, null, \{ openFile, openBrowser, getMenuOptions, openContextMenu, allowFilename \}\);/);
  assert.match(appearanceDialogSrc, /setActivePopup\(\{ node, trigger, managesAria: true, syncColor\(value\)/);

  // 1b) 核对 global-input.js 输入模态仲裁：仅键盘导航键切入 keyboard，普通打字/Enter/Esc 保持 pointer
  const captureListeners = new Map();
  const bubbleListeners = new Map();
  const modDoc = {
    documentElement: { dataset: { inputModality: "pointer" } },
    addEventListener(name, fn, opts) {
      const target = opts === true || opts?.capture ? captureListeners : bubbleListeners;
      target.set(name, fn);
    },
    querySelector: () => null,
  };
  await withHarnessMocks(
    {
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker: noop },
      "ui/dom.js": { $: () => null },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, hasPendingPopup: () => false },
      "core/overlay-coordinator.js": {
        WORKSPACE_READER_SELECTOR: ".workspace-reader",
        dismissOverlaysOutside: noop,
        dismissUnfocusedOverlays: noop,
        eventPathNodes: () => [],
        handleOverlayEscape: () => false,
        pathMatchesSelector: () => false,
        resolvePaneFromEvent: () => null,
      },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainConversationPane: () => null,
        setFocusedConversationPane: noop,
        readMainSessionState: () => ({}),
      },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/queue/state.js": { queueDrag: null },
      "features/session/related-state.js": {
        relatedNavigationOwner: null,
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        sideCreationHistoryKey: "",
        sideCreationView: null,
      },
      "features/session/related.js": {
        dismissSideCreation: noop,
        handleSideThreadShortcut: () => false,
        handleTransientHistoryPop: noop,
        ownsRelatedOperation: () => false,
        requestSideCreationBack: noop,
        returnToParentSession: noop,
        showSideCreation: noop,
        updateSideCreationStatus: noop,
      },
      "features/session/capabilities.js": createCapabilitiesMock({ isComputerUseActive: () => false }),
      "features/shell-state.js": { closeMobileSidebar: noop },
    },
    async loader => {
      const globalInputMod = await loader.importModule("features/global-input.js");
      globalInputMod.installGlobalInputHandlers();
      const fireKey = ev => captureListeners.get("keydown")({ isComposing: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...ev });
      const textInput = { tagName: "INPUT", type: "text", readOnly: false, disabled: false, classList: { contains: () => false } };
      const searchInput = { tagName: "INPUT", type: "search", readOnly: false, disabled: false, classList: { contains: c => c === "menu-search" } };
      const dtInput = { tagName: "INPUT", type: "text", readOnly: false, disabled: false, classList: { contains: c => c === "ui-datetime-input" } };
      const btnTarget = { tagName: "BUTTON", classList: { contains: () => false } };
      // 打字、Enter、Space、Escape、文本框内方向键均不得把 pointer 误切为 keyboard
      for (const ev of [
        { key: "Enter", target: btnTarget },
        { key: "Escape", target: btnTarget },
        { key: " ", target: btnTarget },
        { key: "a", target: textInput },
        { key: "ArrowLeft", target: textInput },
        { key: "Home", target: textInput },
      ]) {
        modDoc.documentElement.dataset.inputModality = "pointer";
        fireKey(ev);
        assert.equal(modDoc.documentElement.dataset.inputModality, "pointer", `按键 ${ev.key} 不得把 pointer 误切为 keyboard`);
      }
      // Tab、Shift+F10、非文本控件方向键、菜单搜索框上下键、日期输入框 Alt+ArrowDown 必须切入 keyboard
      for (const ev of [
        { key: "Tab", target: btnTarget },
        { key: "ContextMenu", target: btnTarget },
        { key: "F10", shiftKey: true, target: btnTarget },
        { key: "ArrowDown", target: btnTarget },
        { key: "ArrowDown", target: searchInput },
        { key: "ArrowDown", altKey: true, target: dtInput },
      ]) {
        modDoc.documentElement.dataset.inputModality = "pointer";
        fireKey(ev);
        assert.equal(modDoc.documentElement.dataset.inputModality, "keyboard", `导航键 ${ev.key} 必须切入 keyboard 模态`);
      }
      captureListeners.get("pointerdown")({});
      assert.equal(modDoc.documentElement.dataset.inputModality, "pointer", "捕获期 pointerdown 必须重置为 pointer 模态");
    },
    { globals: { document: modDoc, window: { addEventListener: noop } } },
  );

  // 2) 运行真实 ui/popup.js，验证指针点击动作项（含二级子菜单项）不回焦触发器，而键盘触发与 Select 下拉保留回焦
  const makeEl = (tag, className = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className,
      textContent: text == null ? "" : String(text),
      children: [],
      style: {},
      dataset: {},
      disabled: false,
      hidden: false,
      isConnected: true,
      parentElement: null,
      scrollTop: 0,
      classList: {
        add(...names) { for (const n of names) if (n && !el.className.split(/\s+/).includes(n)) el.className = `${el.className} ${n}`.trim(); },
        remove(...names) { el.className = el.className.split(/\s+/).filter(n => n && !names.includes(n)).join(" "); },
        toggle(name, force) { if (force) this.add(name); else this.remove(name); },
        contains(name) { return el.className.split(/\s+/).includes(name); },
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (typeof n === "string") { el.textContent = (el.textContent || "") + n; continue; }
          n.parentElement = el;
          el.children.push(n);
        }
      },
      insertBefore(n, ref) {
        n.parentElement = el;
        const idx = el.children.indexOf(ref);
        if (idx >= 0) el.children.splice(idx, 0, n);
        else el.children.push(n);
      },
      replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
      remove() {
        if (el.parentElement) el.parentElement.children = el.parentElement.children.filter(c => c !== el);
        el.parentElement = null;
        if (doc.activeElement === el || el.contains(doc.activeElement)) doc.activeElement = doc.body;
      },
      contains(target) {
        if (!target) return false;
        if (target === el) return true;
        return el.children.some(child => child.contains?.(target));
      },
      closest: () => null,
      matches: () => false,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      hasAttribute: k => attrs.has(k),
      removeAttribute: k => attrs.delete(k),
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      focus() { doc.activeElement = el; },
      scrollIntoView() {},
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 40, bottom: 40, width: 30, height: 30 }),
      querySelectorAll(selector) {
        const out = [];
        const walk = node => {
          for (const child of node.children || []) {
            if (selector.includes("button") && child.tagName === "BUTTON") {
              if (!selector.includes(":not(:disabled)") || !child.disabled) out.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
      click(event) {
        if (el.disabled) return;
        for (const fn of listeners.get("click") || []) fn(event);
        el.onclick?.(event);
      },
    };
    return el;
  };
  const body = makeEl("body");
  const doc = { body, activeElement: body };
  let committedSelect = null;
  const popupLoader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    },
    mocks: {
      "ui/position.js": { menuHorizontalLeft: () => 10 },
      "ui/dom.js": {
        element: makeEl,
        button: (text, label, onclick, cls = "") => {
          const node = makeEl("button", cls, text);
          node.onclick = onclick;
          if (label) node.setAttribute("aria-label", label);
          return node;
        },
      },
      "ui/icons.js": { icon: name => makeEl("span", `ui-icon ${name}`) },
    },
  });
  registerCleanup(() => popupLoader.dispose());
  const [popupMod, menuPartsMod] = await Promise.all([
    popupLoader.importModule("ui/popup.js"),
    popupLoader.importModule("ui/menu-parts.js"),
  ]);
  registerCleanup(() => {
    try { popupMod.closePopup(false, { immediate: true }); } catch {}
    try { menuPartsMod.flushClosingMenus(); } catch {}
  });
  popupMod.registerSelectCommitter((t, v) => { committedSelect = [t, v]; return true; });

  const rowMenuTrigger = makeEl("button", "icon-button row-menu-button");
  let activeElementDuringDelete = null;
  let activeElementDuringSubAction = null;
  rowMenuTrigger.menuOptions = [
    { value: "delete", label: "删除会话", action: () => { activeElementDuringDelete = doc.activeElement; } },
    { value: "copy", label: "复制", submenu: [{ value: "cwd", label: "复制工作路径", action: () => { activeElementDuringSubAction = doc.activeElement; } }] },
  ];

  const getPopup = () => popupMod.activePopup;

  // 2a) 鼠标点选“删除会话”：不回焦 rowMenuTrigger，确认弹窗捕获的 trigger 为 body 而非隐藏“…”按钮
  popupMod.openPopup(rowMenuTrigger);
  const deleteItem = getPopup().list.querySelectorAll("button")[0];
  deleteItem.click({ pointerType: "mouse", detail: 1 });
  assert.equal(activeElementDuringDelete, body, "鼠标点选动作项前不得将焦点回推给 row-menu-button");
  assert.equal(doc.activeElement, body);

  // 2b) 触控点选二级子菜单项：同样不回焦 rowMenuTrigger
  popupMod.openPopup(rowMenuTrigger);
  const copyParent = getPopup().list.querySelectorAll("button")[1];
  copyParent.click({ pointerType: "touch", detail: 1 });
  const copyChild = getPopup().submenu.list.querySelectorAll("button")[0];
  copyChild.click({ pointerType: "touch", detail: 1 });
  assert.equal(activeElementDuringSubAction, body, "指针点选二级子菜单项不得将焦点回推给 row-menu-button");

  // 2c) 键盘回车激活“删除会话”（pointerType="", detail=0）：仍回焦 rowMenuTrigger，保留键盘无障碍路径
  popupMod.openPopup(rowMenuTrigger);
  const deleteItemKey = getPopup().list.querySelectorAll("button")[0];
  deleteItemKey.click({ pointerType: "", detail: 0 });
  assert.equal(activeElementDuringDelete, rowMenuTrigger, "键盘回车激活菜单项必须保留回焦触发器");

  // 2d) Select 下拉鼠标点选选项：保留回焦 Select 触发器与提交值
  const selectTrigger = makeEl("button", "select-trigger select-trigger--md");
  selectTrigger.value = "a";
  selectTrigger.selectOptions = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
  popupMod.openPopup(selectTrigger);
  const optionB = getPopup().list.querySelectorAll("button")[1];
  optionB.click({ pointerType: "mouse", detail: 1 });
  assert.equal(doc.activeElement, selectTrigger, "Select 鼠标选定后仍应回焦触发器以保留表单 Tab 顺序");
  assert.deepEqual(committedSelect, [selectTrigger, "b"]);

  // 2e) 任意带坐标右键菜单（文件树、标签页、待发队列等）默认 restoreFocusOnClose=false，按 Esc 关闭不回焦锚点；无坐标菜单保留回焦
  const fileAnchor = makeEl("button", "session-tools-file");
  fileAnchor.menuOptions = [{ value: "open", label: "打开文件", action() {} }];
  popupMod.openPopup(fileAnchor, { position: { x: 100, y: 120 } });
  popupMod.closePopup(true);
  assert.equal(doc.activeElement, body, "带坐标展开的右键上下文菜单关闭时不得凭空回焦锚点元素");
  popupMod.openPopup(fileAnchor, { position: null });
  popupMod.closePopup(true);
  assert.equal(doc.activeElement, fileAnchor, "无坐标键盘上下文菜单按 Esc 应保留回焦锚点");

  // 3) 核对 features/sidebar/actions.js 中右键按坐标与长按打开时显式禁止回焦“…”按钮，键盘 ContextMenu/Shift+F10 保持默认回焦
  const openedCalls = [];
  await withHarnessMocks(
    {
      "platform.js": { desktopWindowBridge: null, isAndroidContainer: () => false },
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow: noop },
      "ui/button.js": { createButton: () => makeEl("button") },
      "ui/clipboard.js": { copyText: async () => true },
      "ui/dialog.js": { createModalDialog: () => ({ open: noop, close: noop }) },
      "ui/dom.js": { $: () => null, button: () => makeEl("button"), element: makeEl },
      "ui/icons.js": { icon: () => makeEl("span") },
      "ui/input.js": { createTextInput: () => makeEl("input") },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": {
        closePopup: noop,
        openPopup: (target, opts) => openedCalls.push({ target, opts }),
        togglePopup: noop,
      },
      "core/actions.js": {
        closeComposerMenus: noop, loadSidebar: asyncNoop, mutate: asyncNoop,
        reloadThread: asyncNoop, renderSidebar: noop, saveSharedSettings: asyncNoop,
      },
      "core/pane-registry.js": { readMainSessionState: () => ({}) },
      "core/state.js": { connected: true, session: null, sidebar: null },
      "features/local-files.js": {
        buildFileContextMenuOptions: () => [], openLocalFileInBrowser: noop,
        openPopupWithFileCapabilities: noop, prefetchFileMenuCapabilities: noop, resolveFileCopyPaths: () => [],
      },
      "features/composer/drafts.js": { recoveryGeneration: () => 0 },
      "features/session/capabilities.js": createCapabilitiesMock(),
      "features/session/open-in.js": { fileOpenInMenu: () => [] },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedThreadViews: new Map() },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/settings/shared-state.js": { sharedSettingsState: { settings: {} }, subscribeSharedSettings: () => noop },
    },
    async loader => {
      const actionsMod = await loader.importModule("features/sidebar/actions.js");
      const listeners = new Map();
      const container = {
        contains: () => false,
        addEventListener(type, fn) { listeners.set(type, fn); },
      };
      const menu = { id: "thread-menu-1", disabled: false, isConnected: true };
      actionsMod.bindSidebarRowMenu(container, menu);
      // 鼠标右键（带坐标）-> restoreFocus: false
      container.oncontextmenu({ clientX: 120, clientY: 80, preventDefault() {}, stopPropagation() {} });
      assert.equal(openedCalls.at(-1).target, menu);
      assert.deepEqual(JSON.parse(JSON.stringify(openedCalls.at(-1).opts)), { position: { x: 120, y: 80 }, restoreFocus: false });
      // 键盘 ContextMenu / Shift+F10（无坐标）-> 不传 restoreFocus: false，保留默认回焦
      listeners.get("keydown")({ key: "F10", shiftKey: true, preventDefault() {} });
      assert.equal(openedCalls.at(-1).target, menu);
      assert.equal(openedCalls.at(-1).opts, undefined);
      container.oncontextmenu({ clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} });
      assert.equal(openedCalls.at(-1).target, menu);
      assert.deepEqual(JSON.parse(JSON.stringify(openedCalls.at(-1).opts)), { position: null });
    },
    { globals: { window: { addEventListener: noop, removeEventListener: noop } } },
  );

  // 4) 第 2/3 轮对抗排查修复回归：管理器 Tooltip 模态守卫与状态解耦、侧边会话关闭前收起右键菜单、统一上下文菜单参数归一化与通用焦点兜底
  const [r2TooltipLayerTsx, r2SessionMenuJs, r2MediaMenuJs, r2TextMenuJs] = await Promise.all([
    readFile(new URL("../../apps/elves-management/src/components/ui/tooltip-layer.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/media-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/text-context-menu.js", import.meta.url), "utf8"),
  ]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: 120, clientY: 80 }, { host: "H" }))),
    { host: "H", position: { x: 120, y: 80 }, focus: false, restoreFocus: false },
    "指针右键归一化后应保留坐标、不抢焦点且关闭不回焦"
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: 0, clientY: 0 }, { host: "H" }))),
    { host: "H", position: null, focus: true, restoreFocus: true },
    "键盘无坐标触发归一化后应置空坐标、自动聚焦首项并关闭回焦"
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: 240, clientY: 160, button: -1, pointerType: "", pointerId: -1 }, { host: "H" }))),
    { host: "H", position: null, focus: true, restoreFocus: true },
    "真实 Chromium/WebView2 Shift+F10 派发的非零中心坐标 PointerEvent（button=-1）须识别为键盘触发"
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: 180, clientY: 260, button: -1, pointerType: "touch", pointerId: 2 }, { host: "H" }))),
    { host: "H", position: { x: 180, y: 260 }, focus: false, restoreFocus: false },
    "触屏长按 contextmenu（pointerType=touch 即使 button=-1）须识别为指针坐标触发，不得误判为键盘"
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: -1, clientY: -1 }, { fallbackPosition: { x: 16, y: 16 } }))),
    { position: { x: 16, y: 16 }, focus: true, restoreFocus: true },
    "负坐标应视为非指针坐标并回退 fallbackPosition"
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(popupMod.resolveContextMenuPopupOptions({ clientX: 120, clientY: Number.NaN }, { fallbackPosition: null }))),
    { position: null, focus: true, restoreFocus: true },
    "非有限坐标不得穿透产生 NaNpx 定位"
  );
  assert.match(r2TooltipLayerTsx, /if \(!\(target instanceof Node\) \|\| !active\.anchor\.contains\(target\)\) return;/,
    "TooltipLayer handleMouseOut 必须校验 event.target 归属当前锚点，防无关元素 mouseout 误杀键盘 Tooltip");
  assert.match(r2TooltipLayerTsx, /new MutationObserver\(syncAnchor\)/,
    "TooltipLayer 可见期间须经 MutationObserver 监测锚点卸载/禁用/隐藏并自动收起");
  const permLastChildRules = styleSheet.findRules(".instance-permission-fields > .appearance-field:last-child");
  assert.ok(
    permLastChildRules.some(rule =>
      rule.declarations.some(d => d.prop === "border-bottom" && d.value === "0")
      && rule.selectors.every(sel => !sel.includes(":has("))
    ),
    ".instance-permission-fields 末行去底边规则须与 :has() 拆分为独立规则"
  );
  const settingsInputRules = styleSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(".appearance-screen input:not(")
    && sel.includes(".ui-input-action-field")
    && sel.includes(".ui-datetime-input")
  );
  assert.ok(
    settingsInputRules.length > 0,
    "设置页通用输入框规则须同步豁免 .ui-datetime-input"
  );
  assert.match(r2TooltipLayerTsx, /document\.documentElement\.dataset\.inputModality !== "keyboard"/,
    "代理管理器 TooltipLayer 的 focusin 必须守卫 keyboard 模态，杜绝指针回焦滞留提示");
  assert.match(r2TooltipLayerTsx, /addEventListener\("pointerdown", handlePointerDown, true\)/,
    "代理管理器 TooltipLayer 须在 pointerdown 捕获期立即收起提示并取消悬停计时");
  assert.match(r2TooltipLayerTsx, /window\.addEventListener\("blur", hide\)/,
    "代理管理器 TooltipLayer 须监听窗口失焦清理滞留提示");
  assert.match(r2TooltipLayerTsx, /if \(event\.key === "Escape" && tooltipStateRef\.current\) \{\s*(?:\/\/[^\n]*\n\s*)?event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*hide\(\);/,
    "代理管理器 TooltipLayer 在 Escape 关闭提示时须消费事件防止穿透关闭外层模态弹窗");
  assert.match(r2TooltipLayerTsx, /\}, \[clearHoverTimer, hide, scheduleShow, show, updatePosition\]\);/,
    "代理管理器 TooltipLayer 全局监听 effect 不得依赖 tooltip 状态避免切换相邻控件误杀悬停计时器");
  assert.match(r2SessionMenuJs, /listen\(closeAction, "click", event => \{[\s\S]*?hideContext\(!isPointerActionClick\(event\)\);[\s\S]*?invoke\(closeSideThread/,
    "会话菜单点击关闭侧边会话前须收起 actionMenu 并按激活方式决定是否回焦");
  assert.match(r2MediaMenuJs, /resolveContextMenuPopupOptions\(event,\s*\{\s*host\s*\}\)/,
    "媒体右键菜单须经统一原语归一化指针与键盘触发参数");
  assert.doesNotMatch(r2TextMenuJs, /restoreFocus:\s*false/,
    "文本上下文菜单不得硬编码 restoreFocus: false，键盘触发 Esc 须回焦原编辑框");
  assert.match(r2TextMenuJs, /restoreFocus:\s*keyboardTrigger/,
    "文本上下文菜单须按 keyboardTrigger 对称控制关闭回焦");
  const bridgeTabindexFocusRules = bridgeSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(":where(")
    && sel.includes(':root:not([data-input-modality="pointer"])')
    && sel.includes('[tabindex]:not([tabindex="-1"])')
    && sel.includes(":focus-visible")
  );
  assert.ok(
    bridgeTabindexFocusRules.some(rule =>
      rule.declarations.some(d => d.prop === "outline" && d.value === "1px solid var(--focus-ring)")
      && rule.declarations.some(d => d.prop === "outline-offset" && d.value === "-1px")
    ),
    "代理管理器桥接样式须提供排除 tabindex=-1 的零权重键盘 1px 内描边兜底"
  );
  const bridgeNegativeTabindexRules = bridgeSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(':where([tabindex="-1"]:not(')
    && sel.includes(":is(:focus, :focus-visible)")
  );
  assert.ok(
    bridgeNegativeTabindexRules.some(rule => rule.declarations.some(d => d.prop === "outline" && d.value === "none")),
    "代理管理器桥接样式须为非交互 tabindex=-1 语义容器提供零权重去框规则"
  );
  assert.ok(
    bridgePointerSuppress.some(rule => rule.normalizedSelectors.some(sel =>
      sel.includes('.select-trigger[aria-expanded="true"]')
      && sel.includes('.ui-datetime-trigger[aria-expanded="true"]')
      && !sel.includes(', [aria-expanded="true"]')
    )),
    "代理管理器指针抑制豁免须收窄到下拉与日期触发器，不得放行普通折叠按钮"
  );
  for (const sel of ["a:focus-visible", "summary:focus-visible"]) {
    assert.equal(styleSheet.hasDeclaration(sel, "outline", "1px solid var(--focus-ring)"), true,
      "Harness 全局基础焦点规则须覆盖 a 与 summary");
    assert.equal(styleSheet.hasDeclaration(sel, "outline-offset", "-1px"), true,
      "Harness 全局基础焦点规则须覆盖 a 与 summary 内偏移");
  }
  const harnessTabindexRules = styleSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(':where([tabindex]:not([tabindex="-1"]')
    && sel.includes(":focus-visible")
  );
  assert.ok(
    harnessTabindexRules.some(rule => rule.declarations.some(d => d.prop === "outline" && d.value === "1px solid var(--focus-ring)")),
    "Harness 全局 tabindex 兜底须排除 tabindex=-1"
  );
  const harnessNegTabindexRules = styleSheet.findRules((_raw, _rule, sel) =>
    sel.startsWith(':where([tabindex="-1"]:not(button, a, summary,')
    && sel.includes(":is(:focus, :focus-visible)")
  );
  assert.ok(
    harnessNegTabindexRules.some(rule => rule.declarations.some(d => d.prop === "outline" && d.value === "none")),
    "Harness 须为非交互 tabindex=-1 语义标题/容器提供零权重去框规则"
  );
  assert.ok(
    styleSheet.findRules(
      ":root:not([data-input-modality=pointer]) :is(.appearance-screen, .settings-prompt-dialog) button:not(.popup-option, .ui-input-action-btn, .ui-datetime-icon-btn):focus-visible"
    ).length > 0,
    "设置页通用按钮焦点规则须豁免 .ui-input-action-btn 与 .ui-datetime-icon-btn 防止覆写再现双层套框"
  );
  const threadSelectedRules = styleSheet.findRules(".thread-row.selected");
  assert.ok(
    threadSelectedRules.some(rule =>
      rule.declarations.some(d => d.prop === "background" && d.value === "var(--sidebar-row-highlight)")
      && rule.selectors.every(sel => !sel.includes(":has("))
    ),
    ".thread-row.selected 须与 :has() 拆分为独立规则兼容旧版 WebView"
  );
  const actionBtnFocusSel = ":root:not([data-input-modality=pointer]) .ui-input-action-btn:focus-visible";
  assert.equal(styleSheet.hasDeclaration(actionBtnFocusSel, "outline", "none"), true,
    "复合输入框后置按钮采用方案 C 纯净透明无底框，在键盘态由外框承接单一 1px 内描边并仅以 ::before 圆环标示按钮落点");
  assert.equal(styleSheet.hasDeclaration(actionBtnFocusSel, "background", "transparent"), true);
  assert.equal(styleSheet.hasDeclaration(actionBtnFocusSel, "color", "var(--text)"), true);
  const actionBtnFocusBeforeSel = ":root:not([data-input-modality=pointer]) .ui-input-action-btn:focus-visible::before";
  assert.equal(styleSheet.hasDeclaration(actionBtnFocusBeforeSel, "border-radius", "50%"), true,
    "方案 C 键盘聚焦态须为输入框内后置按钮提供居中圆形焦点环提示");
  assert.equal(styleSheet.hasDeclaration(actionBtnFocusBeforeSel, "border", "1px solid var(--focus-ring)"), true);
  assert.equal(styleSheet.hasDeclaration(".ui-input-action-btn:hover:not(:disabled)", "background", "transparent"), true,
    "方案 C 悬停态不得再铺全高贴边灰块，仅提亮图标");
  assert.equal(styleSheet.hasDeclaration(".ui-input-action-btn:hover:not(:disabled)", "color", "var(--text)"), true);
  assert.equal(styleSheet.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn:hover:not(:disabled)", "background", "transparent"), true,
    "日期时间输入框内日历按钮同步对齐方案 C 纯净透明无底框");
  assert.equal(styleSheet.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn:hover:not(:disabled)", "color", "var(--text)"), true);
  assert.equal(styleSheet.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "min-width", "32px"), true,
    "日期时间输入框内日历按钮须保证 >=32px 最小点击热区宽度");
  assert.ok(
    styleSheet.findRules(".appearance-screen .ui-input-action-wrap:not(.menu-search-wrap)").length > 0,
    "设置页作为弹层宿主时须排除 .menu-search-wrap，防止覆写菜单搜索框 32px 高度与 8px 内边距"
  );
});


test("背景图片作用范围覆盖设置页、功能页与会话栏：主题派生透明层、镜像覆盖层与无底图零变化", async () => {
  // 1) appearanceThemeColors 派生 --side-tint 与 --appearance-card-translucent，且保留原不透明 --side / --appearance-card-bg
  const { appearanceThemeColors } = await import("../../assets/harness/features/appearance/theme.js");
  const elverDark = appearanceThemeColors("dark", {
    background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60
  });
  const elverLight = appearanceThemeColors("light", {
    background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45
  });
  assert.equal(elverDark["side-tint"], "rgba(0, 0, 0, 0.160)");
  assert.equal(elverLight["side-tint"], "rgba(26, 28, 31, 0.040)");
  assert.equal(elverDark["appearance-card-bg"], "#323232");
  assert.equal(elverDark["appearance-card-translucent"], "rgba(50, 50, 50, 0.520)");
  assert.equal(elverLight["appearance-card-bg"], "#ffffff");
  assert.equal(elverLight["appearance-card-translucent"], "rgba(255, 255, 255, 0.520)");

  // 2) syncRemoteBackground 同步 data-has-background、移动端覆盖层镜像底图、排除 PC 右侧标签工具页并支持移除清理
  const makeNode = (tag, className = "", id = "") => {
    const attrs = new Map();
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), id,
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); String(v || "").split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      classList: {
        contains: name => classes.has(name),
        add: name => classes.add(name),
        remove: name => classes.delete(name),
      },
      children: [], parent: null, hidden: false, style: {},
      getAttribute: name => attrs.get(name) ?? null,
      setAttribute: (name, value) => attrs.set(name, String(value)),
      removeAttribute: name => attrs.delete(name),
      get src() { return attrs.get("src") || ""; },
      set src(value) { attrs.set("src", String(value)); },
      prepend(child) {
        child.parent = node;
        node.children.unshift(child);
      },
      append(child) {
        child.parent = node;
        node.children.push(child);
      },
      remove() {
        if (!node.parent) return;
        node.parent.children = node.parent.children.filter(c => c !== node);
        node.parent = null;
      },
      closest(selector) {
        let cur = node;
        while (cur) {
          if (selector === ".workspace-reader-view" && cur.classList.contains("workspace-reader-view")) return cur;
          cur = cur.parent;
        }
        return null;
      },
    };
    return node;
  };
  const rootBg = makeNode("img", "", "remote-background");
  const appNode = makeNode("div", "", "app");
  const sidebarHost = makeNode("aside", "sidebar", "session-sidebar");
  const sidebarHeader = makeNode("div", "sidebar-header");
  const sidebarFooter = makeNode("div", "sidebar-footer mobile-sidebar-footer");
  sidebarHost.append(sidebarHeader); sidebarHost.append(sidebarFooter);
  const convHost = makeNode("main", "conversation");
  const mobileToolsHost = makeNode("section", "session-tools-screen");
  const readerView = makeNode("section", "workspace-reader-view");
  const embeddedToolsHost = makeNode("section", "session-tools-screen");
  readerView.append(embeddedToolsHost);

  const observedCallbacks = [];
  let observerDisconnected = false;
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; observedCallbacks.push(cb); }
    observe() { observerDisconnected = false; }
    disconnect() { observerDisconnected = true; }
  }
  const allHosts = [sidebarHost, convHost, mobileToolsHost, embeddedToolsHost];
  const fakeDocument = {
    documentElement: { dataset: {} },
    getElementById: id => id === "app" ? appNode : null,
    createElement: tag => makeNode(tag),
    querySelectorAll: selector => {
      if (selector === "img.remote-background-layer") {
        return allHosts.flatMap(h => h.children.filter(c => c.tagName === "IMG" && c.classList.contains("remote-background-layer")));
      }
      return allHosts;
    },
  };
  await withHarnessMocks(
    {
      "platform.js": {
        getAndroidAppInfo: () => null,
        isAndroidContainer: () => false,
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => rootBg, element: makeNode },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/composer/composer-menus.js": { refitComposerMenus: noop },
      "features/composer/prompt-editor.js": { invalidateEditorHeightCache: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/messages/media-state.js": { scheduleMermaidBlocks: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "core/pane-registry.js": { notifySidePanesThemeOrLayoutChanged: noop },
    },
    async loader => {
      const themeMod = await loader.importModule("features/appearance/theme.js");
      const { syncRemoteBackground } = await loader.importModule("features/appearance/apply.js");
      themeMod.remoteBackground.dataUrl = "data:image/png;base64,cHJldmlldw==";
      themeMod.appearance.backgroundOpacity = 40;
      themeMod.appearance.backgroundFit = "contain";
      syncRemoteBackground();

      assert.equal(fakeDocument.documentElement.dataset.hasBackground, "true");
      assert.equal(sidebarHost.children[0].className, "remote-background-layer", "镜像层须前置插入，不破坏 sidebar.children.at(-1) 为 footer");
      assert.equal(sidebarHost.children.at(-1), sidebarFooter);
      assert.equal(sidebarHost.children[0].style.opacity, "0.4");
      assert.equal(sidebarHost.children[0].style.objectFit, "contain");
      assert.equal(sidebarHost.children[0].getAttribute("src"), themeMod.remoteBackground.dataUrl);
      assert.equal(convHost.children[0].className, "remote-background-layer");
      assert.equal(mobileToolsHost.children[0].className, "remote-background-layer");
      assert.equal(embeddedToolsHost.children.length, 0, "PC 右侧标签内嵌 .session-tools-screen 保持透明，不得重复挂载镜像底图");

      // 动态新增移动端工具整页时 MutationObserver 自动镜像底图
      const dynamicMobileTools = makeNode("section", "session-tools-screen task-mobile");
      allHosts.push(dynamicMobileTools);
      observedCallbacks[0]([{ addedNodes: [dynamicMobileTools] }]);
      assert.equal(dynamicMobileTools.children[0]?.className, "remote-background-layer");
      assert.equal(dynamicMobileTools.children[0]?.style.opacity, "0.4");

      // 移除背景图片后清除所有镜像层并断开观察者
      themeMod.remoteBackground.dataUrl = "";
      syncRemoteBackground();
      assert.equal(fakeDocument.documentElement.dataset.hasBackground, "false");
      assert.equal(observerDisconnected, true);
      for (const host of allHosts) {
        assert.equal(host.children.some(c => c.classList.contains("remote-background-layer")), false);
      }
    },
    { globals: { document: fakeDocument, MutationObserver: FakeMutationObserver } },
  );

  // 3) Harness 样式契约：仅 data-has-background=true 放开透明画布、--side-tint、半透明卡片、MCP 横向滚动实底保护与移动端抽屉对齐
  const styleSheet = loadHarnessCss();
  for (const propName of ["--side-tint", "--appearance-card-translucent"]) {
    assert.ok(
      styleSheet.getProperties(propName).some(p =>
        p.declarations.get("syntax") === "\"<color>\"" && p.declarations.get("inherits") === "true"
      ),
      `应注册 @property ${propName}`
    );
  }
  for (const sel of [
    ":root[data-has-background=true] .appearance-screen",
    ":root[data-has-background=true] .appearance-panels",
    ":root[data-has-background=true] .scheduled-workspace",
    ":root[data-has-background=true] .remote-access-workspace",
  ]) {
    assert.equal(styleSheet.hasDeclaration(sel, "background", "transparent", { media: null }), true, `${sel} 须透明`);
  }
  for (const sel of [
    ":root[data-has-background=true] .main-navigation",
    ":root[data-has-background=true] .sidebar",
    ":root[data-has-background=true] .appearance-nav",
    ":root[data-has-background=true] .workspace-reader-toolbar",
  ]) {
    assert.equal(styleSheet.hasDeclaration(sel, "background", "var(--side-tint)", { media: null }), true, `${sel} 须采用 --side-tint`);
  }
  for (const sel of [
    ":root[data-has-background=true] .appearance-card",
    ":root[data-has-background=true] .scheduled-row",
    ":root[data-has-background=true] .scheduled-card",
    ":root[data-has-background=true] .remote-access-panel",
    ":root[data-has-background=true] .ui-state-block",
  ]) {
    assert.equal(styleSheet.hasDeclaration(sel, "background", "var(--appearance-card-translucent)", { media: null }), true, `${sel} 须采用 --appearance-card-translucent`);
  }
  assert.equal(
    styleSheet.hasDeclaration(":root[data-has-background=true] .mcp-table-scroll.is-scrolled-left .mcp-table tbody .is-sticky-left", "background", "var(--appearance-card-bg)"),
    true
  );
  assert.equal(
    styleSheet.hasDeclaration(":root[data-has-background=true] .mcp-table-scroll.is-scrolled-right .mcp-table tbody .is-sticky-right", "background", "var(--appearance-card-bg)"),
    true
  );
  assert.equal(styleSheet.hasDeclaration(":root[data-has-background=true] .sidebar", "background", "var(--bg)", { media: "max-width: 760px" }), true);
  assert.equal(styleSheet.hasDeclaration(":root[data-has-background=true] .sidebar", "overflow", "hidden", { media: "max-width: 760px" }), true);
  const mobileBgLayerDecls = styleSheet.getDeclarations(":root[data-has-background=true] .sidebar > .remote-background-layer", { media: "max-width: 760px" });
  assert.equal(mobileBgLayerDecls.get("display"), "block");
  assert.equal(mobileBgLayerDecls.get("top"), "0");
  assert.equal(compactCssValue(mobileBgLayerDecls.get("left")), "calc(0px - var(--main-nav-width,0px))");
  assert.equal(mobileBgLayerDecls.get("right"), "auto");
  assert.equal(mobileBgLayerDecls.get("width"), "100vw");
  assert.equal(mobileBgLayerDecls.get("height"), "100%");
  assert.equal(mobileBgLayerDecls.get("z-index"), "-2");
  assert.equal(
    styleSheet.hasDeclaration(":root[data-has-background=true] .workspace-reader-view > .session-tools-screen > .remote-background-layer", "display", "none"),
    true
  );
});


test("session-files directory preview renders entries, supports drilldown, and matches style contract", async () => {
  const styleSheet = loadHarnessCss();
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-preview", "display", "flex"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-preview", "flex-direction", "column"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-entry:focus-visible", "position", "relative"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-entry:focus-visible", "z-index", "1"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-entry:focus-visible", "outline", "1px solid var(--focus-ring)"), true);
  assert.equal(styleSheet.hasDeclaration(".session-files-directory-entry:focus-visible", "outline-offset", "-1px"), true);

  const dom = createMiniDom();
  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      history: { state: null, pushState: noop, replaceState: noop, back: noop },
      MutationObserver: class { observe() {} disconnect() {} },
    },
    mocks: {
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        requestReadOverWs: async () => null,
        requestRemote: async () => ({}),
      },
      "markdown.js": {
        bindLocalFileReferences: noop,
        markdown: t => dom.element("div", "", t),
        renderMermaidBlocks: noop,
        releaseMermaidBlocks: noop,
        withStableMessageLayout: (_b, fn) => fn(),
      },
      "attachments.js": { safeInlineImageSource: s => s },
      "ui/dom.js": { $: () => null, element: dom.element, button: dom.button },
      "ui/icons.js": { icon: n => dom.element("span", "ui-icon", n) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "file-preview.js": {
        validFileWindow: () => false,
        renderTextWindow: noop,
        virtualSource: () => noop,
        validResource: () => true,
        validFormat: () => false,
        formatNav: () => "",
        mountFileMedia: () => noop,
        mountPicture: () => noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());
  const sessionFilesMod = await loader.importModule("session-files.js");

  const host = dom.element("div");
  dom.document.body.append(host);
  const openedExternal = [];
  const requestedPaths = [];
  const sf = sessionFilesMod.mountSessionFiles({
    workspace: host,
    embedded: { id: "dir-test", onClose() {}, onOpenFile(p) { openedExternal.push(p); } },
    getContext: () => ({ threadId: "t-dir", deviceId: "d1", cacheScope: "s1", workspaceFilePreview: true }),
    request: async (endpoint, init) => {
      const payload = JSON.parse(init?.body || "{}");
      if (endpoint === "/api/workspace/preview") {
        requestedPaths.push(payload.path);
        if (payload.path === "skills/demo" || payload.path === "/home/u/.agents/skills/demo") {
          return {
            ok: true,
            revision: "c".repeat(64),
            fileVersion: "d".repeat(64),
            root: "/home/u/.agents",
            path: "skills/demo",
            kind: "directory",
            size: 0,
            format: "目录",
            count: 2,
            truncated: false,
            files: [
              { name: "SKILL.md", path: "skills/demo/SKILL.md", kind: "file", size: 128 },
              { name: "sub", path: "skills/demo/sub", kind: "directory", size: null },
            ],
          };
        }
        return {
          ok: true,
          revision: "e".repeat(64),
          fileVersion: "f".repeat(64),
          root: "/home/u/.agents",
          path: "skills/demo/sub",
          kind: "directory",
          size: 0,
          format: "目录",
          count: 0,
          truncated: false,
          files: [],
        };
      }
      return { ok: true, revision: "a".repeat(64), root: "/proj", path: "", files: [], truncated: false };
    },
  });
  registerCleanup(() => sf.dispose());
  await sf.openFile("skills/demo");
  const panel = host.querySelector(".session-files-directory-preview");
  assert.ok(panel, "目录预览必须渲染 .session-files-directory-preview 列表");
  const rows = panel.querySelectorAll(".session-files-directory-entry");
  assert.equal(rows.length, 3, "应包含上级目录项、sub 子目录与 SKILL.md 文件");
  // 点击文件项 -> 经 embedded.onOpenFile 按响应真实 root 解析路径打开
  rows[2].click();
  assert.deepEqual(openedExternal, ["/home/u/.agents/skills/demo/SKILL.md"]);
  // 点击子目录项 -> 在当前预览区钻取并渲染空目录提示
  rows[1].click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requestedPaths.at(-1), "/home/u/.agents/skills/demo/sub");
  assert.ok(host.querySelector(".session-files-directory-preview")?.querySelectorAll(".session-tools-status").some(n => n.textContent === "此目录为空。"));
  sf.dispose();
});


test("全系统滚动条统一采用 Codex App 边框色逻辑，会话栏滚动条位于右侧边距内不占用内容区", async () => {
  const [shellSource, previewSource, bridgeCssText] = await Promise.all([
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-management/src/components/harness/harness-bridge.css", import.meta.url), "utf8"),
  ]);
  const styleSheet = loadHarnessCss();
  const bridgeSheet = parseCss(bridgeCssText, { source: "apps/elves-management/src/components/harness/harness-bridge.css" });

  assert.equal(
    styleSheet.hasAnyDeclaration("html", "scrollbar-color", /var\(--muted\)/, { exact: true }),
    false,
    "不能继续用高对比 --muted 直接着色全局滚动条"
  );
  assert.ok(
    styleSheet.getProperties("--line-heavy").some(p =>
      p.declarations.get("syntax") === "\"<color>\"" && p.declarations.get("inherits") === "true"
    ),
    "样式表应注册 --line-heavy 以支持主题切换同帧过渡"
  );
  assert.equal(styleSheet.getDeclarationValue(":root", "--scrollbar-thumb", { media: null }), "var(--line)",
    ":root 应定义基于 --line 的统一滚动条语义变量");
  assert.equal(styleSheet.getDeclarationValue(":root", "--scrollbar-thumb-hover", { media: null }), "var(--line-heavy)",
    ":root 应定义基于 --line-heavy 的统一滚动条悬停语义变量");

  const scrollbarBlock = styleSheet.getSharedUiBlock("scrollbar");
  assert.ok(scrollbarBlock, "全系统滚动条配色规则须纳入 @harness-shared-ui scrollbar 区块");
  assert.equal(
    compactCssValue(scrollbarBlock.getDeclarationValue(":where(*)", "scrollbar-color", { media: null })),
    "var(--scrollbar-thumb,var(--line)) transparent",
    "全系统滚动条默认配色须纳入 @harness-shared-ui:start scrollbar 单一真源"
  );
  assert.equal(
    compactCssValue(scrollbarBlock.getDeclarationValue(":where(*:hover, *:active)", "scrollbar-color", { media: null })),
    "var(--scrollbar-thumb-hover,var(--line-heavy,var(--line))) transparent",
    "全系统滚动条悬停/激活配色须纳入 @harness-shared-ui:start scrollbar 单一真源"
  );
  assert.equal(
    scrollbarBlock.hasDeclaration(":where(*)", "scrollbar-color", "CanvasText Canvas", { media: "prefers-contrast: more" }),
    true,
    "全系统滚动条高对比度默认配色须纳入 @harness-shared-ui:start scrollbar 单一真源"
  );
  assert.equal(
    scrollbarBlock.hasDeclaration(":where(*:hover, *:active)", "scrollbar-color", "CanvasText Canvas", { media: "prefers-contrast: more" }),
    true,
    "全系统滚动条高对比度悬停/激活配色须纳入 @harness-shared-ui:start scrollbar 单一真源"
  );

  const sidebarDecls = styleSheet.getDeclarations(".sidebar", { media: null });
  assert.equal(sidebarDecls.get("--sidebar-padding-inline"), "12px",
    ".sidebar 应以 --sidebar-padding-inline 统一维护左右 12px 边距");
  assert.equal(sidebarDecls.get("z-index"), "var(--layer-sidebar)");
  assert.equal(
    compactCssValue(sidebarDecls.get("padding")),
    "calc(16px + var(--safe-area-top)) var(--sidebar-padding-inline) 12px calc(var(--sidebar-padding-inline) + var(--safe-area-left))",
    ".sidebar 应以 --sidebar-padding-inline 统一维护左右 12px 边距并保留安全区补偿"
  );
  const sidebarContentDecls = styleSheet.getDeclarations(".sidebar-content", { media: null });
  assert.equal(sidebarContentDecls.get("overflow-x"), "hidden");
  assert.equal(sidebarContentDecls.get("overflow-y"), "auto");
  assert.equal(sidebarContentDecls.get("scrollbar-gutter"), "stable");
  assert.equal(compactCssValue(sidebarContentDecls.get("margin-right")), "calc(-1 * var(--sidebar-padding-inline,12px))");
  assert.equal(
    compactCssValue(sidebarContentDecls.get("padding-right")),
    "max(0px,calc(var(--sidebar-padding-inline,12px) - var(--sidebar-scrollbar-width,0px)))",
    ".sidebar-content 应延伸至侧栏右边界并按实测滚动条宽度精确补偿右侧内边距"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root:not([data-theme=light])", "--line-heavy", { media: "prefers-color-scheme: dark" })),
    "rgba(237,237,237,0.156)",
    "深色系统媒体查询的 --line-heavy 必须限定在 :root:not([data-theme=light])，避免覆盖手动浅色"
  );
  assert.equal(
    styleSheet.hasAnyDeclaration(":root", "--line-heavy", { exact: true, media: "prefers-color-scheme: dark" }),
    false,
    "深色系统媒体查询不得在无 :not([data-theme=light]) 守卫的裸 :root 上写入 --line-heavy"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root[data-theme=dark]", "--line-heavy", { media: null })),
    "rgba(237,237,237,0.156)",
    ":root[data-theme=dark] 应提供深色 --line-heavy 回退"
  );
  assert.match(shellSource, /sidebarPanel\?\.offsetWidth > 0/,
    "shell.js 应同时校验外层 sidebarPanel.offsetWidth > 0，防止桌面折叠态误写 --sidebar-scrollbar-width");
  assert.match(shellSource, /--sidebar-scrollbar-width/,
    "shell.js 应实测 #sidebar-content 的真实滚动条宽度并写入 --sidebar-scrollbar-width");
  assert.match(shellSource, /sidebarContent\.offsetWidth - sidebarContent\.clientWidth/,
    "shell.js 应以 offsetWidth - clientWidth 计算真实滚动条占位宽度");
  assert.match(previewSource, /"line-heavy"/,
    "独立文件预览窗应同步 --line-heavy 以复用同一套悬停滚动条颜色");
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(":root", "--scrollbar-thumb")),
    "hsl(var(--foreground) / 0.084)",
    "代理管理器深色主题应桥接与 Codex App 默认深色对比度一致的滚动条滑块色"
  );
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(":root", "--scrollbar-thumb-hover")),
    "hsl(var(--foreground) / 0.156)",
    "代理管理器深色主题应桥接与 Codex App 默认深色对比度一致的悬停滚动条色"
  );
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(".light", "--scrollbar-thumb")),
    "hsl(var(--foreground) / 0.078)",
    "代理管理器浅色主题应桥接与 Codex App 默认浅色对比度一致的滚动条滑块色"
  );
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(".light", "--scrollbar-thumb-hover")),
    "hsl(var(--foreground) / 0.117)",
    "代理管理器浅色主题应桥接与 Codex App 默认浅色对比度一致的悬停滚动条色"
  );
});


test("文件与变更页非主要文字对比度（方案 B）与三道架构门禁：表面分层、语义文字防误用、四端令牌单一真源", async () => {
  const [{ appearanceThemeColors, appearanceSurfaceColors, appearanceContrastRatio, mixColor }, previewSource] = await Promise.all([
    import("../../assets/harness/features/appearance/theme.js"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
  ]);
  const styleSheet = loadHarnessCss();
  const parseRgba = value => {
    const match = String(value || "").match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
    assert.ok(match, `应返回合法 rgb/rgba 色值: ${value}`);
    const hex = "#" + [match[1], match[2], match[3]].map(n => Number(n).toString(16).padStart(2, "0")).join("");
    return { hex, alpha: match[4] === undefined ? 1 : Number(match[4]) };
  };

  // 门禁 1：表面全覆盖校验（自动枚举 appearanceSurfaceColors 全部背景/悬停表面，禁止漏检 composer-hover / control-hover 等抬升表面）
  const verifyPaletteSurfaces = (label, mode, palette) => {
    const colors = appearanceThemeColors(mode, palette);
    const derivedSurfaces = appearanceSurfaceColors(mode, palette);
    const muted = parseRgba(colors.muted);
    const secondary = parseRgba(colors["text-secondary"]);
    assert.ok(
      secondary.alpha >= muted.alpha,
      `${label}: --text-secondary (${secondary.alpha}) 不得低于 --muted (${muted.alpha})`
    );
    assert.equal(colors.skill, mode === "dark" ? "#75b7ef" : "#3f86c7", `${label} 应显式输出对应模式的 --skill`);
    const hover = parseRgba(colors.hover);
    const bgHover = mixColor(colors.bg, hover.hex, hover.alpha);
    const sideHover = mixColor(colors.side, hover.hex, hover.alpha);
    for (const [surfaceName, surfaceHex] of [
      ["bg", colors.bg],
      ["side", colors.side],
      ["code", colors.code],
      ["control-bg", colors["control-bg"]],
      ["appearance-card-bg", colors["appearance-card-bg"]],
      ["composer-bg", colors["composer-bg"]],
      ["bg-hover", bgHover],
      ["side-hover", sideHover],
    ]) {
      const mutedRatio = appearanceContrastRatio(mixColor(surfaceHex, muted.hex, muted.alpha), surfaceHex);
      const secRatio = appearanceContrastRatio(mixColor(surfaceHex, secondary.hex, secondary.alpha), surfaceHex);
      assert.ok(mutedRatio >= 4.5, `${label} --muted 在 ${surfaceName} 上应 >= 4.5:1，实测 ${mutedRatio.toFixed(2)}`);
      assert.ok(secRatio >= 4.5, `${label} --text-secondary 在 ${surfaceName} 上应 >= 4.5:1，实测 ${secRatio.toFixed(2)}`);
    }
    // 自动遍历 appearanceSurfaceColors 产出的全部 *-bg / *-hover 表面（tooltip-bg 除外），以及选中/定位高亮底
    const elevatedSurfaces = Object.entries(derivedSurfaces)
      .filter(([key]) => key !== "tooltip-bg" && (key.endsWith("-bg") || key.endsWith("-hover")));
    assert.ok(elevatedSurfaces.some(([k]) => k === "composer-hover"), "surface 枚举应包含 composer-hover");
    assert.ok(elevatedSurfaces.some(([k]) => k === "control-hover"), "surface 枚举应包含 control-hover");
    for (const [surfaceName, surfaceHex] of [
      ...elevatedSurfaces,
      ["selected", mixColor(colors.side, colors.skill, 0.18)],
      ["selected-hover", mixColor(colors.side, colors.skill, 0.24)],
      ["selected-line", mixColor(colors.bg, "#3b82f6", 0.16)],
    ]) {
      const secRatio = appearanceContrastRatio(mixColor(surfaceHex, secondary.hex, secondary.alpha), surfaceHex);
      assert.ok(secRatio >= 4.5, `${label} --text-secondary 在抬升表面 ${surfaceName} 上应 >= 4.5:1，实测 ${secRatio.toFixed(2)}`);
    }
    // 四组语义文字色在基底、卡片、控件底、控件悬停与 bg/side 悬停表面，以及 10%/12% 语义轻底上均须满足 4.5:1
    for (const token of ["warning-text", "danger-text", "green-text", "skill-text"]) {
      for (const [surfaceName, surfaceHex] of [
        ["bg", colors.bg],
        ["side", colors.side],
        ["appearance-card-bg", colors["appearance-card-bg"]],
        ["control-bg", colors["control-bg"]],
        ["control-hover", colors["control-hover"]],
        ["bg-hover", bgHover],
        ["side-hover", sideHover],
      ]) {
        const ratio = appearanceContrastRatio(colors[token], surfaceHex);
        assert.ok(ratio >= 4.5, `${label} --${token} (${colors[token]}) 在 ${surfaceName} 上应 >= 4.5:1，实测 ${ratio.toFixed(2)}`);
      }
    }
    assert.ok(appearanceContrastRatio(colors["green-text"], mixColor(colors.bg, colors.green, 0.10)) >= 4.5, `${label} --green-text 徽章对比度应 >= 4.5:1`);
    assert.ok(appearanceContrastRatio(colors["skill-text"], mixColor(colors.bg, colors.skill, 0.10)) >= 4.5, `${label} --skill-text 徽章对比度应 >= 4.5:1`);
    assert.ok(appearanceContrastRatio(colors["skill-text"], mixColor(colors.bg, colors.skill, 0.12)) >= 4.5, `${label} --skill-text 激活工作表标签对比度应 >= 4.5:1`);
    assert.ok(appearanceContrastRatio(colors["danger-text"], mixColor(colors.bg, colors.danger, 0.10)) >= 4.5, `${label} --danger-text 徽章对比度应 >= 4.5:1`);
    return { colors, muted, secondary };
  };

  for (const themeFile of ["elver.json", "chatgpt.json", "vscode-plus.json"]) {
    const doc = JSON.parse(await readFile(new URL(`../../assets/harness/themes/${themeFile}`, import.meta.url), "utf8"));
    for (const mode of ["light", "dark"]) {
      const basePalette = doc.colors[mode];
      for (const contrastOverride of [basePalette.contrast, 0]) {
        const { muted, secondary } = verifyPaletteSurfaces(
          `${themeFile} ${mode} contrast=${contrastOverride}`,
          mode,
          { ...basePalette, contrast: contrastOverride }
        );
        assert.ok(
          secondary.alpha > muted.alpha,
          `${themeFile} ${mode} contrast=${contrastOverride}: --text-secondary (${secondary.alpha}) 应严格高于 --muted (${muted.alpha})`
        );
      }
    }
  }

  // 极端与边界自定义主题：mutedAlpha > 0.86 时不得层级倒挂；三位小数舍入边界不得跌破 4.5:1；中等灰底（浅/深）全表面均达标
  const extreme = appearanceThemeColors("dark", { background: "#000000", foreground: "#777777", accent: "#0078d4", contrast: 0 });
  assert.ok(parseRgba(extreme["text-secondary"]).alpha >= parseRgba(extreme.muted).alpha, "极端低对比自定义主题下 --text-secondary 不得低于 --muted");
  for (let contrastStep = 0; contrastStep <= 100; contrastStep += 1) {
    const sample = appearanceThemeColors("light", { background: "#f5f5f5", foreground: "#1f1f1f", accent: "#0078d4", contrast: contrastStep });
    const parsedMuted = parseRgba(sample.muted);
    const ratio = appearanceContrastRatio(mixColor(sample.bg, parsedMuted.hex, parsedMuted.alpha), sample.bg);
    assert.ok(ratio >= 4.5, `contrast=${contrastStep} 量化后 --muted (${sample.muted}) 在主背景上应 >= 4.5:1，实测 ${ratio.toFixed(3)}`);
  }
  for (const [label, mode, bgHex, fgHex] of [
    ["浅蓝灰", "light", "#b8c7d9", "#111111"],
    ["暖灰", "light", "#c8c4be", "#111111"],
    ["Nord 深灰蓝", "dark", "#3b4252", "#eceff4"],
  ]) {
    verifyPaletteSurfaces(`${label} 自定义主题`, mode, {
      background: bgHex, foreground: fgHex, accent: "#0078d4", contrast: mode === "dark" ? 60 : 45
    });
  }

  // 门禁 2：语义文字防误用门禁（按结构化规则集合扫描工作区阅读页与文件预览全区，免疫样式多文件拆分与 @layer 包裹，禁止文字 color 裸用或复合引用未校验的 --green/--warning/--danger/--skill）
  assert.ok(styleSheet.findRules(".workspace-reader").length > 0, "应能定位工作区阅读页样式规则");
  assert.ok(styleSheet.findRules(".file-preview-paging:not([hidden])").length > 0, "应能定位文件预览与不可预览样式规则");
  const workspaceAuditPrefixes = [
    ".workspace-",
    ".session-tools-",
    ".session-files-",
    ".session-preview-",
    ".session-related-menu",
    ".related-session-",
    ".file-preview-",
    ".file-unavailable-",
    ".file-archive-",
    ".file-audio-",
    ".file-image-",
    ".file-media-",
    ".file-page-",
    ".file-video-",
    ".video-no-poster",
    ".conversation-pane--side",
    ".conversation-pane--subagent",
    ".side-creation-",
    ".task-",
    ".subagent-list-",
    ".subagents-",
  ];
  const matchesWorkspaceAuditScope = sel => workspaceAuditPrefixes.some(prefix => sel.includes(prefix));
  const iconOnlyBareSemanticAllowlist = new Set([
    ".workspace-reader-tab-icon.approval",
    ".workspace-reader-tab-icon.error",
    ".session-related-menu-state.approval",
    ".session-related-menu-state.error",
    ".conversation-pane--side .queued-delete:hover:not(:disabled)",
  ]);
  const auditedWorkspaceRules = styleSheet.allRules.filter(rule => rule.normalizedSelectors.some(matchesWorkspaceAuditScope));
  assert.ok(auditedWorkspaceRules.length > 0, "工作区阅读页与文件预览待审计规则集不能为空");
  const bareSemanticViolations = [];
  for (const rule of auditedWorkspaceRules) {
    for (const decl of rule.declarations) {
      if (decl.prop !== "color") continue;
      const normalizedValue = decl.value.replace(/var\(--(green|warning|danger|skill)-text\s*,\s*var\(--\1(?:\s*,[^)]+)?\)\)/g, "var(--$1-text)");
      if (/var\(--(?:green|warning|danger|skill)(?!-text)(?:\s*[,)])/.test(normalizedValue)) {
        const offendingSelectors = rule.normalizedSelectors.filter(sel =>
          matchesWorkspaceAuditScope(sel) && !iconOnlyBareSemanticAllowlist.has(sel)
        );
        if (offendingSelectors.length > 0) {
          bareSemanticViolations.push(`${offendingSelectors.join(", ")} -> color:${decl.value.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(
    bareSemanticViolations,
    [],
    `工作区阅读页与文件预览文字规则禁止裸用或复合引用未校验的 --green/--warning/--danger/--skill，发现违规：\n${bareSemanticViolations.join("\n")}`
  );

  // 门禁 3：四端语义令牌单一真源对齐（结构化校验顶层亮色令牌、暗色 @media 守卫与裸 :root 禁令、手动暗色令牌、@property、theme-transition 与 workspace-preview.js colorTokens）
  const darkMediaAtRules = styleSheet.getAtRules("media").filter(rule => rule.normalizedPrelude.includes("prefers-color-scheme: dark"));
  assert.ok(darkMediaAtRules.length >= 2, "样式表应包含系统暗色媒体查询块");
  const lightRootTokens = new Set(styleSheet.getCustomProperties(":root", { media: null }).keys());
  const systemDarkGuardedTokens = new Set(
    styleSheet.findRules(":root:not([data-theme=light])", { media: "prefers-color-scheme: dark" })
      .flatMap(rule => rule.declarations.filter(d => d.prop.startsWith("--")).map(d => d.prop))
  );
  const systemDarkUnguardedTokens = new Set(
    styleSheet.findRules(":root", { exact: true, media: "prefers-color-scheme: dark" })
      .flatMap(rule => rule.declarations.filter(d => d.prop.startsWith("--")).map(d => d.prop))
  );
  const manualDarkTokens = new Set(styleSheet.getCustomProperties(":root[data-theme=dark]", { exact: true, media: null }).keys());
  const transitionPropValue = styleSheet.getDeclarationValue("html.theme-transition", "transition-property", { media: null }) || "";
  const transitionTokens = new Set([...transitionPropValue.matchAll(/--[a-z0-9-]+/g)].map(m => m[0]));
  const previewTokensSlice = previewSource.match(/const colorTokens = new Set\(\[([\s\S]*?)\]\);/)?.[1] || "";
  const previewColorTokenSet = new Set([...previewTokensSlice.matchAll(/"([a-z0-9-]+)"/g)].map(m => m[1]));
  const hasRegisteredColorProperty = propName => styleSheet.getProperties(propName).some(p =>
    p.declarations.get("syntax") === "\"<color>\""
    && p.declarations.get("inherits") === "true"
    && /^#[0-9a-f]{6}$/i.test(p.declarations.get("initial-value") || "")
  );
  const semanticPairs = ["warning", "danger", "green", "skill"];
  const allSemanticTokens = semanticPairs.flatMap(name => [name, `${name}-text`]);
  const sampleThemeColors = appearanceThemeColors("dark", { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", contrast: 60 });
  for (const token of allSemanticTokens) {
    assert.ok(typeof sampleThemeColors[token] === "string" && sampleThemeColors[token].startsWith("#"), `theme.js 应输出 --${token}`);
    assert.equal(hasRegisteredColorProperty(`--${token}`), true, `应注册 @property --${token}`);
    assert.ok(transitionTokens.has(`--${token}`), `html.theme-transition 应精确包含 --${token}`);
    assert.ok(lightRootTokens.has(`--${token}`), `浅色 :root 静态回退应包含 --${token}`);
    assert.ok(systemDarkGuardedTokens.has(`--${token}`), `系统暗色 :root:not([data-theme=light]) 静态回退应包含 --${token}`);
    assert.ok(manualDarkTokens.has(`--${token}`), `手动暗色 :root[data-theme=dark] 静态回退应包含 --${token}`);
    assert.ok(!systemDarkUnguardedTokens.has(`--${token}`), `禁止在任意无 :not([data-theme=light]) 守卫的暗色裸 :root 中定义 --${token}`);
    assert.ok(previewColorTokenSet.has(token), `workspace-preview.js colorTokens 集合应精确包含 "${token}"`);
  }
  assert.ok(typeof sampleThemeColors["text-secondary"] === "string", "theme.js 应输出 --text-secondary");
  assert.equal(hasRegisteredColorProperty("--text-secondary"), true, "应注册 @property --text-secondary");
  assert.ok(transitionTokens.has("--text-secondary"), "html.theme-transition 应精确包含 --text-secondary");
  assert.ok(lightRootTokens.has("--text-secondary"), "浅色 :root 静态回退应包含 --text-secondary");
  assert.ok(previewColorTokenSet.has("text-secondary"), 'workspace-preview.js colorTokens 集合应精确包含 "text-secondary"');

  // CSS 关键规则契约校验（含悬停/展开抬升控件占位符与描述、菜单危险项及工作区阅读页/后台任务/子智能体状态文字）
  for (const sel of [
    ".ui-input:hover:not(:disabled, :focus)::placeholder",
    ".ui-input-action-wrap:hover:not(:has(>.ui-input-action-field:disabled), :focus-within) > .ui-input-action-field::placeholder",
    ".ui-input-unit:hover:not(:has(>.ui-input-unit-field:disabled), :focus-within) > .ui-input-unit-field::placeholder",
    ".ui-input-unit:hover:not(:has(>.ui-input-unit-field:disabled), :focus-within) > .ui-input-unit-suffix",
    ".ui-textarea:hover:not(:disabled, :focus)::placeholder",
    ".ui-datetime-trigger--mode-trigger[data-empty=true]:hover:not(:disabled) > .ui-datetime-value",
    ".ui-datetime-trigger--mode-icon:hover:not([data-disabled=true], :focus-within) > .ui-datetime-input::placeholder",
    ".ui-datetime-trigger--mode-trigger[aria-expanded=true][data-empty=true] > .ui-datetime-value",
    ".menu-item:not(:disabled):hover :is(.menu-description, .menu-shortcut)",
    ".session-related-menu-item:hover .session-related-menu-time",
    ":root:not([data-input-modality=pointer]) .session-related-menu-item:focus-visible .session-related-menu-time",
    ".appearance-screen input:not([type=range], [type=checkbox], [type=radio], [type=file], [type=color], [type=hidden]):hover:not(:disabled, :active)::placeholder",
    ".approval-split-item:hover:not(:disabled) .approval-split-item-desc",
  ]) {
    assert.equal(compactCssValue(styleSheet.getDeclarationValue(sel, "color")), "var(--text-secondary,var(--muted))", `${sel} 须采用 --text-secondary 回退 --muted`);
  }
  for (const sel of [
    ".workspace-reader-tab",
    ".session-tools-heading-path",
    ".session-tools-file-group h3",
    ".session-tools-file-directory",
    ".session-files-meta-bar",
    ".session-tools-diff-line.meta",
    ".session-files-list .session-tools-file.session-files-selected .session-files-metadata",
    ".session-files-selected-line > .session-tools-line-number",
    ".session-files-selected-line .session-files-token-comment",
    ".file-unavailable-copy p",
  ]) {
    assert.equal(compactCssValue(styleSheet.getDeclarationValue(sel, "color")), "var(--text-secondary)", `${sel} 须采用 --text-secondary`);
  }
  for (const [sel, expectedColor] of [
    [".thread-row-popup .popup-option-danger", "var(--danger-text,var(--danger))"],
    [".thread-row-popup .popup-option-danger > .ui-icon", "var(--danger-text,var(--danger))"],
    [".task-running", "var(--green-text,var(--green))"],
    [".task-completed", "var(--green-text,var(--green))"],
    [".task-failed", "var(--danger-text,var(--danger))"],
    [".subagent-list-row-status.is-active", "var(--green-text,var(--green))"],
    [".subagent-list-row-status.is-waiting", "var(--warning-text,var(--warning))"],
    [".subagent-list-row-status.is-failed", "var(--danger-text,var(--danger))"],
    [".session-related-menu-danger", "var(--danger-text,var(--danger))"],
    [".session-files-tree-status.error-text", "var(--danger-text,var(--danger))"],
    [".session-tools-additions", "var(--green-text,var(--green))"],
    [".session-tools-deletions", "var(--danger-text,var(--danger))"],
  ]) {
    assert.equal(compactCssValue(styleSheet.getDeclarationValue(sel, "color")), expectedColor, `${sel} color 须符合语义文字色契约`);
  }
  const activeSheetTabDecls = styleSheet.getDeclarations(".session-files-sheet-tabs > button[aria-selected=true]");
  assert.equal(compactCssValue(activeSheetTabDecls.get("background")), "color-mix(in srgb,var(--skill) 12%,var(--bg))");
  assert.equal(compactCssValue(activeSheetTabDecls.get("color")), "var(--skill-text,var(--skill))");
  assert.equal(compactCssValue(activeSheetTabDecls.get("border-color")), "var(--skill)");
  for (const [sel, expectedColor, expectedBg] of [
    [".session-tools-file-status[data-status=A]", "var(--green-text,var(--green))", "color-mix(in srgb,var(--green) 10%,var(--bg))"],
    ['.session-tools-file-status[data-status="?"]', "var(--green-text,var(--green))", "color-mix(in srgb,var(--green) 10%,var(--bg))"],
    [".session-tools-file-status[data-status=M]", "var(--skill-text,var(--skill))", "color-mix(in srgb,var(--skill) 10%,var(--bg))"],
    [".session-tools-file-status[data-status=R]", "var(--skill-text,var(--skill))", "color-mix(in srgb,var(--skill) 10%,var(--bg))"],
    [".session-tools-file-status[data-status=D]", "var(--danger-text,var(--danger))", "color-mix(in srgb,var(--danger) 10%,var(--bg))"],
    [".session-tools-file-status[data-status=U]", "var(--danger-text,var(--danger))", "color-mix(in srgb,var(--danger) 10%,var(--bg))"],
  ]) {
    const decls = styleSheet.getDeclarations(sel);
    assert.equal(compactCssValue(decls.get("color")), expectedColor, `${sel} color 须符合语义文字色契约`);
    assert.equal(compactCssValue(decls.get("background")), expectedBg, `${sel} background 须符合 10% 语义轻底契约`);
  }
});


test("会话菜单与弹出菜单统一使用方案 A 双层阴影 --menu-shadow 且按深浅主题四象限生效", async () => {
  const bridgeCssText = await readFile(
    new URL("../../apps/elves-management/src/components/harness/harness-bridge.css", import.meta.url),
    "utf8"
  );
  const styleSheet = loadHarnessCss();
  const bridgeSheet = parseCss(bridgeCssText, { source: "apps/elves-management/src/components/harness/harness-bridge.css" });

  assert.equal(styleSheet.hasDeclaration(".session-related-menu", "box-shadow", "var(--menu-shadow)"), true,
    ".session-related-menu 应复用统一 --menu-shadow 变量");
  assert.equal(styleSheet.hasDeclaration(".ui-popup", "box-shadow", "var(--menu-shadow)"), true,
    ".ui-popup 应复用统一 --menu-shadow 变量");
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root", "--menu-shadow", { media: null })),
    "0 10px 28px rgba(15,23,42,0.12),0 2px 6px rgba(15,23,42,0.06)",
    "浅色默认 --menu-shadow 应采用方案 A 双层阴影"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root:not([data-theme=light])", "--menu-shadow", { media: "prefers-color-scheme: dark" })),
    "0 12px 32px rgba(0,0,0,0.44),0 2px 8px rgba(0,0,0,0.28)",
    "系统深色媒体查询的 --menu-shadow 必须限定在 :root:not([data-theme=light])"
  );
  assert.equal(
    compactCssValue(styleSheet.getDeclarationValue(":root[data-theme=dark]", "--menu-shadow", { media: null })),
    "0 12px 32px rgba(0,0,0,0.44),0 2px 8px rgba(0,0,0,0.28)",
    ":root[data-theme=dark] 应提供方案 A 深色 --menu-shadow"
  );
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(":root", "--menu-shadow")),
    "0 12px 32px rgb(0 0 0 / 0.44),0 2px 8px rgb(0 0 0 / 0.28)",
    "代理管理器深色主题应同步方案 A 双层菜单阴影"
  );
  assert.equal(
    compactCssValue(bridgeSheet.getDeclarationValue(".light", "--menu-shadow")),
    "0 10px 28px rgb(15 23 42 / 0.12),0 2px 6px rgb(15 23 42 / 0.06)",
    "代理管理器浅色主题应同步方案 A 双层菜单阴影"
  );
});


test("主内容区独占缺省效果统一采用 4:6 视觉重心定位且显式类名切换不依赖 :has()", async () => {
  const [historyViewJs, shellJs, selectionJs, scheduledTasksJs, managementAppTsx] = await Promise.all([
    readFile(new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/selection.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-management/src/ManagementApp.tsx", import.meta.url), "utf8"),
  ]);
  const styleSheet = loadHarnessCss();

  const sharedSheet = styleSheet.getSharedUiBlock("button-input-datetime");
  assert.ok(sharedSheet, "必须包含 @harness-shared-ui button-input-datetime 区块");

  const stageDecls = sharedSheet.getDeclarations(".ui-state-stage");
  assert.equal(stageDecls.get("display"), "flex", ".ui-state-stage 应定义在 @harness-shared-ui 中供 Harness 与代理管理器共用");
  assert.equal(stageDecls.get("flex-direction"), "column");
  assert.equal(stageDecls.get("gap"), "0");
  const stageBeforeDecls = sharedSheet.getDeclarations(".ui-state-stage::before");
  assert.equal(stageBeforeDecls.get("content"), "\"\"", ".ui-state-stage 上方留白伪元素比例应为 4");
  assert.equal(stageBeforeDecls.get("display"), "block");
  assert.equal(stageBeforeDecls.get("flex"), "4 0 0");
  const stageAfterDecls = sharedSheet.getDeclarations(".ui-state-stage::after");
  assert.equal(stageAfterDecls.get("content"), "\"\"", ".ui-state-stage 下方留白伪元素比例应为 6");
  assert.equal(stageAfterDecls.get("display"), "block");
  assert.equal(stageAfterDecls.get("flex"), "6 0 0");
  assert.equal(sharedSheet.hasDeclaration(".ui-state-stage > *", "flex-shrink", "0"), true,
    ".ui-state-stage 直接子项在矮视口不得被压扁");
  assert.equal(styleSheet.findRules((_raw, _rule, sel) => sel.includes(".ui-state-stage:has(")).length, 0,
    "主区缺省态定位不得依赖 :has() 以兼容旧版 Android WebView");

  assert.equal(styleSheet.hasDeclaration(".scheduled-list-view", "flex", "1 0 auto"), true);
  assert.equal(styleSheet.hasDeclaration(".scheduled-list-host", "display", "flex"), true);
  assert.equal(styleSheet.hasDeclaration(".scheduled-list-host", "flex-direction", "column"), true);
  assert.equal(styleSheet.hasDeclaration(".scheduled-list-host", "flex", "1 0 auto"), true);
  assert.equal(styleSheet.hasDeclaration(".scheduled-list.ui-state-stage", "flex", "1 0 auto"), true);
  assert.equal(styleSheet.hasDeclaration(".messages.ui-state-stage > .welcome", "margin", "0 auto"), true);
  assert.equal(styleSheet.hasDeclaration(".messages.ui-state-stage > .empty-conversation", "padding", "16px"), true);
  for (const baseSel of [".initial-loading", ".workspace-reader-empty", ".file-unavailable-preview"]) {
    const before = styleSheet.getDeclarations(`${baseSel}::before`);
    assert.equal(before.get("content"), "\"\"");
    assert.equal(before.get("display"), "block");
    assert.equal(before.get("flex"), "4 0 0");
    const after = styleSheet.getDeclarations(`${baseSel}::after`);
    assert.equal(after.get("content"), "\"\"");
    assert.equal(after.get("display"), "block");
    assert.equal(after.get("flex"), "6 0 0");
  }
  assert.equal(
    styleSheet.hasAnyDeclaration(".file-unavailable-preview", "justify-content", "center"),
    false,
    "不可预览缺省态应改为 4:6 伪元素弹簧，不再使用 50/50 justify-content:center"
  );

  assert.match(historyViewJs, /export function syncMessagesEmptyState\(root\)/);
  assert.match(historyViewJs, /reconcileChildren\(root, children\);\s*if \(typeof syncMessagesEmptyState === "function"\) syncMessagesEmptyState\(root\);/);
  assert.match(shellJs, /syncMessagesEmptyState\(mainPane\.refs\.messages\)/);
  assert.match(selectionJs, /syncMessagesEmptyState\(messagesRoot\)/);
  assert.match(scheduledTasksJs, /function setListEmptyStage\(active\)/);
  assert.match(scheduledTasksJs, /syncStateStage\(list, active\)/);
  assert.match(managementAppTsx, /className=\{initialized \? "screen" : "screen ui-state-stage"\}/);
});


test("OPT-002 契约：全部菜单组件与日期时间浮层统一接入 120ms 关闭淡出且逻辑立即关闭", async () => {
  const [menuPartsJs, popupJs, datetimeJs, approvalDeckJs, instanceApiJs, sessionMenuJs, sessionComposerJs, sessionMenuControllerJs, modalDialogTsx, dialogJs, attachmentsJs, scheduledJs, mobileScreenJs] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/datetime.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/approval-deck.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-api-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/composer-dom.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-menu-controller.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-management/src/components/harness/HarnessModalDialog.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/mobile-screen.js", import.meta.url), "utf8"),
  ]);
  const styleSheet = loadHarnessCss();

  const popupBlock = styleSheet.getSharedUiBlock("popup-menu");
  const keyframesBlock = styleSheet.getSharedUiBlock("keyframes");
  assert.ok(popupBlock, "必须包含 @harness-shared-ui popup-menu 区块");
  assert.ok(keyframesBlock, "必须包含 @harness-shared-ui keyframes 区块");

  assert.equal(popupBlock.getDeclarationValue(":root", "--duration-menu-exit"), "120ms",
    "共享弹窗变量必须定义 --duration-menu-exit:120ms");
  const closingDecls = popupBlock.getDeclarations(".ui-menu-closing.ui-menu-closing[data-menu-closing=true]");
  assert.equal(
    compactCssValue(closingDecls.get("animation")),
    "menu-fade-out var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)) forwards"
  );
  assert.equal(closingDecls.get("pointer-events"), "none");
  assert.equal(
    styleSheet.getKeyframes(/popup-appear/).length,
    0,
    "所有菜单与日期时间浮层打开须立即显示，不得保留 popup-appear 渐显动画"
  );
  assert.equal(
    styleSheet.allRules.some(rule => rule.declarations.some(d => d.value.includes("popup-appear"))),
    false,
    "任何样式规则均不得引用 popup-appear 动画"
  );

  const menuFadeOutKfs = keyframesBlock.getKeyframes("menu-fade-out");
  assert.ok(menuFadeOutKfs.length > 0, "@harness-shared-ui keyframes 区块应定义 @keyframes menu-fade-out");
  const fromStep = menuFadeOutKfs[0].steps.find(step => step.keys.includes("from"));
  const toStep = menuFadeOutKfs[0].steps.find(step => step.keys.includes("to"));
  assert.ok(fromStep && toStep, "@keyframes menu-fade-out 应包含 from/to 关键帧");
  const stepToMap = step => new Map(step.declarations.map(d => [d.prop, compactCssValue(d.value)]));
  const fromMap = stepToMap(fromStep);
  const toMap = stepToMap(toStep);
  assert.equal(fromMap.get("opacity"), "1");
  assert.equal(fromMap.get("scale"), "1");
  assert.equal(fromMap.get("translate"), "0 0");
  assert.equal(toMap.get("opacity"), "0");
  assert.equal(toMap.get("scale"), "var(--motion-scale-from,0.96)");
  assert.equal(toMap.get("translate"), "0 var(--menu-exit-shift,-4px)");

  for (const sel of [".composer-popover.ui-menu", ".session-related-menu-context", ".instance-api-model-menu"]) {
    const decls = styleSheet.getDeclarations(sel, { media: null });
    assert.equal(decls.get("opacity"), "1");
    assert.equal(decls.get("scale"), "1");
    assert.equal(decls.get("translate"), "0 0");
    assert.equal(decls.get("transition"), "none", "复用类菜单打开态必须禁用 transition，避免关闭中途快速重开反向淡入");
  }
  assert.equal(styleSheet.hasDeclaration(".session-related-menu-layer", "opacity", "1", { media: null }), true);
  assert.equal(styleSheet.hasDeclaration(".session-related-menu-layer", "transition", "none", { media: null }), true);

  const expectedHiddenPopoverTransition =
    "opacity var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)),scale var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)),translate var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)),display var(--duration-menu-exit,120ms) allow-discrete,overlay var(--duration-menu-exit,120ms) allow-discrete";
  for (const sel of [".composer-popover.ui-menu[hidden]", ".session-related-menu-context[hidden]", ".instance-api-model-menu[hidden]"]) {
    const decls = styleSheet.getDeclarations(sel, { media: null });
    assert.equal(decls.get("opacity"), "0");
    assert.equal(compactCssValue(decls.get("scale")), "var(--motion-scale-from,0.96)");
    assert.equal(compactCssValue(decls.get("translate")), "0 var(--menu-exit-shift,-4px)");
    assert.equal(decls.get("pointer-events"), "none");
    assert.equal(compactCssValue(decls.get("transition")), expectedHiddenPopoverTransition);
  }
  const hiddenLayerDecls = styleSheet.getDeclarations(".session-related-menu-layer[hidden]", { media: null });
  assert.equal(hiddenLayerDecls.get("opacity"), "0");
  assert.equal(hiddenLayerDecls.get("pointer-events"), "none");
  assert.equal(
    compactCssValue(hiddenLayerDecls.get("transition")),
    "opacity var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)),display var(--duration-menu-exit,120ms) allow-discrete,overlay var(--duration-menu-exit,120ms) allow-discrete"
  );
  const hiddenLayerMenuDecls = styleSheet.getDeclarations(
    ".session-related-menu-layer[hidden] > .session-related-menu:not(.session-related-menu-context)",
    { media: null }
  );
  assert.equal(compactCssValue(hiddenLayerMenuDecls.get("scale")), "var(--motion-scale-from,0.96)");
  assert.equal(compactCssValue(hiddenLayerMenuDecls.get("translate")), "0 var(--menu-exit-shift,-4px)");
  assert.equal(
    compactCssValue(hiddenLayerMenuDecls.get("transition")),
    "scale var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1)),translate var(--duration-menu-exit,120ms) var(--motion-ease-exit,cubic-bezier(0.4,0,1,1))"
  );
  for (const sel of [
    ".session-related-menu-suspended",
    ".ui-menu-no-exit",
    ".session-related-menu-suspended > .session-related-menu",
    ".ui-menu-no-exit > .session-related-menu",
  ]) {
    assert.equal(
      styleSheet.hasDeclaration(sel, "transition", "none", { important: true }),
      true,
      `${sel} 须通过 transition:none !important 跳过退场动画`
    );
  }
  assert.equal(
    styleSheet.hasDeclaration(".session-related-menu-layer.session-menu-pinned:not([hidden]) > .session-related-menu:not([hidden])", "pointer-events", "auto"),
    true,
    "固定会话菜单的 pointer-events:auto 必须限定在 :not([hidden])，防止关闭 120ms 淡出期间拦截点击"
  );

  assert.match(menuPartsJs, /export const MENU_EXIT_DURATION_MS = 120;/);
  assert.match(menuPartsJs, /export function dismissMenuNode\(/);
  assert.match(menuPartsJs, /export function flushClosingMenus\(/);
  assert.match(popupJs, /dismissMenuNode\(node, \{ immediate, trigger \}\)/);
  assert.match(popupJs, /dismissMenuNode\(submenu\.node, \{ immediate, trigger: submenu\.source \}\)/);
  assert.match(datetimeJs, /dismissMenuNode\(current\.node, \{ immediate, trigger: current\.trigger \}\)/);
  assert.match(approvalDeckJs, /dismissMenuNode\(node, \{ immediate, trigger \}\)/);
  assert.match(instanceApiJs, /comboClearTimer = setTimeout\(/);
  assert.match(instanceApiJs, /comboMenu\.inert = true;/);
  assert.match(instanceApiJs, /comboMenu\.inert = false;/);
  assert.match(sessionComposerJs, /modelMenu\.inert = true;/);
  assert.match(sessionComposerJs, /skillMenu\.inert = true;/);
  assert.match(sessionMenuControllerJs, /modelMenu\.inert = true;/);
  assert.match(sessionMenuControllerJs, /modelMenu\.inert = false;/);
  assert.match(sessionMenuControllerJs, /skillMenu\.inert = true;/);
  assert.match(sessionMenuControllerJs, /skillMenu\.inert = false;/);
  assert.match(sessionMenuJs, /close\(false, authorizationChanged, \{ immediate: authorizationChanged \}\)/);
  assert.match(sessionMenuJs, /layer\.inert = covered \|\| !opened;/);
  assert.match(sessionMenuJs, /if \(!opened \|\| suspended \|\| !owns\(expected\)/);
  assert.match(modalDialogTsx, /closePopup\(false, \{ immediate: true \}\)/);
  assert.match(modalDialogTsx, /closeDateTimePicker\(\{ restoreFocus: false, revert: false, immediate: true \}\)/);
  assert.match(modalDialogTsx, /flushClosingMenus\(\)/);

  assert.match(dialogJs, /\.ui-popup:not\(\.ui-menu-closing\)/);
  assert.match(attachmentsJs, /\.ui-popup:not\(\.ui-menu-closing\)/);
  assert.match(scheduledJs, /\.ui-popup:not\(\[hidden\]\):not\(\.ui-menu-closing\)/);
  assert.match(scheduledJs, /\.ui-datetime-popover:not\(\[hidden\]\):not\(\.ui-menu-closing\)/);
  assert.match(mobileScreenJs, /\.ui-popup\[popover\]:popover-open:not\(\.ui-menu-closing\)/);
  assert.match(mobileScreenJs, /\.ui-datetime-popover\[popover\]:popover-open:not\(\.ui-menu-closing\)/);
});


test("子智能体内置图标扩展为 12 套独立几何 SVG 与 12 色变体，同名映射稳定且新增色在浅深背景满足非文本 3:1", async () => {
  const { appearanceContrastRatio } = await import("../../assets/harness/features/appearance/theme.js");
  const styleSheet = loadHarnessCss();
  const makeIconNode = (tag, className = "") => ({
    tagName: tag.toUpperCase(),
    className,
    dataset: {},
    attrs: {},
    innerHTML: "",
    setAttribute(name, value) { this.attrs[name] = String(value); },
  });

  await withHarnessMocks(
    {
      "ui/dom.js": { element: makeIconNode },
      "ui/notice.js": { notice: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({}) },
      "features/session/capabilities.js": createCapabilitiesMock(),
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/related.js": { openRelatedThread: noop },
    },
    async loader => {
      const { createSubagentIcon } = await loader.importModule("features/messages/subagents.js");
      const byVariant = new Map();
      for (let index = 0; index < 400 && byVariant.size < 12; index += 1) {
        const node = createSubagentIcon(`subagent-role-${index}`);
        const variant = Number(node.dataset.variant);
        assert.ok(Number.isInteger(variant) && variant >= 0 && variant < 12, `变体索引应落在 0..11，实测 ${variant}`);
        assert.match(node.innerHTML, /^<svg viewBox="0 0 20 20"[^>]*>.+<\/svg>$/);
        if (!byVariant.has(variant)) byVariant.set(variant, node.innerHTML);
      }
      assert.equal(byVariant.size, 12, "应能完整命中 0～11 共 12 个子智能体图标变体");
      assert.equal(new Set(byVariant.values()).size, 12, "12 个子智能体图标变体的 SVG 图形应互不重复");
      const repeatA = createSubagentIcon("Codebase Researcher");
      const repeatB = createSubagentIcon("Codebase Researcher");
      assert.equal(repeatA.dataset.variant, repeatB.dataset.variant, "同名子智能体哈希变体应稳定一致");
      assert.equal(repeatA.innerHTML, repeatB.innerHTML, "同名子智能体渲染的 SVG 应完全一致");
    },
  );

  for (let variant = 0; variant < 12; variant += 1) {
    const hex = styleSheet.getDeclarationValue(`.subagent-icon[data-variant="${variant}"]`, "color");
    assert.ok(typeof hex === "string" && /^#[0-9a-f]{6}$/i.test(hex), `应定义 .subagent-icon[data-variant="${variant}"] 六位十六进制配色`);
    if (variant >= 6) {
      assert.ok(appearanceContrastRatio(hex, "#f5f5f5") >= 3, `新增子智能体色 variant=${variant} (${hex}) 在浅色侧栏上应 >= 3:1`);
      assert.ok(appearanceContrastRatio(hex, "#222222") >= 3, `新增子智能体色 variant=${variant} (${hex}) 在深色背景上应 >= 3:1`);
    }
  }
});


test("主会话与侧边会话统一复用 renderCompactionBanner：正常压缩不弹横幅，未知或旧授权仍支持各自恢复解锁", async () => {
  const element = (tag, className = "", text = "") => ({
    tag, className, text, children: [],
    append(...children) { this.children.push(...children); },
  });
  let mainReloads = 0, sideReloads = 0, sideUnlocks = 0, mainUpdates = 0, mainScheduled = 0;
  const loader = createHarnessModuleLoader({
    globals: { sessionStorage: createMemoryStorage() },
    mocks: {
      "ui/dom.js": { $: () => null, element },
      "ui/button.js": {
        applyButton: b => b,
        setButtonLoading: noop,
        createButton: ({ label, onClick, disabled }) => ({ tag: "button", text: label, disabled: !!disabled, click: onClick }),
      },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/notice.js": { notice: noop },
      "core/actions.js": {
        applyQueuedSendResult: noop,
        reloadThread: async () => { mainReloads += 1; },
        scheduleMessages: () => { mainScheduled += 1; },
        updateComposer: () => { mainUpdates += 1; },
      },
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => ({ selectedId: "main-1", thread: { id: "main-1", backend: "codex" } }),
      }),
      "features/api.js": {
        api: async () => ({ ok: true }),
        operationErrorState: () => "unknown",
        receiptResultState: () => "unknown",
      },
      "features/composer/send-state.js": { pendingFeedbackReady: () => true },
      "features/conversation/receipt-context.js": { captureReceiptOwner: () => null, receiptNotice: noop },
      "features/session/capabilities.js": createCapabilitiesMock({
        backendConnected: () => true,
        isClaude: () => false,
      }),
      "features/session/thread-cache.js": { currentThreadDisplay: () => ({ id: "main-1", backend: "codex" }) },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, compactionMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/conversation/compaction.js"),
  ]);
  stateMod.setConnected(true);
  const { compactions, renderCompactionBanner, manuallyUnlockCompaction } = compactionMod;

  // 1) 主会话与侧边会话正常压缩（含已确认 pending 与旧服务 sendReason）均不渲染输入区横幅
  for (const compactionQueueSend of [true, false]) {
    stateMod.setSession({ device: { id: "dev-1" }, capabilities: { compactionQueueSend } });
    for (const [id, options] of [
      ["main-1", undefined],
      ["side-1", { thread: { id: "side-1", backend: "codex" }, isClaude: false, canReload: true, compactButtons: true, onReload: () => { sideReloads += 1; }, onUnlocked: () => { sideUnlocks += 1; } }],
    ]) {
      for (const record of [
        { state: "running", deviceId: "dev-1", turnId: "t1", itemId: "i1" },
        { state: "pending", deviceId: "dev-1", acknowledged: true, receiptId: "r1" },
      ]) {
        compactions.set(id, record);
        const root = element("div");
        renderCompactionBanner(root, id, record, options);
        assert.equal(root.children.length, 0, `${id} 在正常压缩态 (${record.state}) 不应渲染输入区横幅`);
      }
    }
  }

  // 2) 侧边会话在结果未知态仍展示恢复横幅，并正确走侧边 onReload 与 onUnlocked 回调
  stateMod.setSession({ device: { id: "dev-1" }, capabilities: { compactionQueueSend: true } });
  const unknownSide = { state: "unknown", deviceId: "dev-1", receiptId: "r-side" };
  compactions.set("side-1", unknownSide);
  const sideRoot = element("div");
  renderCompactionBanner(sideRoot, "side-1", unknownSide, {
    thread: { id: "side-1", backend: "codex" },
    isClaude: false,
    canReload: true,
    compactButtons: true,
    onReload: () => { sideReloads += 1; },
    onUnlocked: () => { sideUnlocks += 1; },
  });
  assert.equal(sideRoot.children.length, 1);
  assert.equal(sideRoot.children[0].text, "正在确认压缩结果。");
  const sideReloadBtn = sideRoot.children[0].children.find(c => c.text === "重新读取");
  assert.equal(sideReloadBtn.disabled, false, "侧边会话恢复按钮应可用");
  sideReloadBtn.click();
  assert.equal(sideReloads, 1);
  assert.equal(mainReloads, 0);
  await sideRoot.children[0].children.find(c => c.text === "已人工确认").click();
  assert.equal(compactions.get("side-1")?.state, "idle");
  assert.equal(sideUnlocks, 1);
  assert.equal(mainUpdates, 1);
  assert.equal(mainScheduled, 0, "解除侧边会话压缩锁定时不应误触发主会话 scheduleMessages");

  // 2b) 主会话人工解除压缩锁定（横幅按钮与 manuallyUnlockCompaction）均须补调 scheduleMessages 重绘消息操作栏
  const unknownMain = { state: "unknown", deviceId: "dev-1", receiptId: "r-main" };
  compactions.set("main-1", unknownMain);
  const mainRoot = element("div");
  renderCompactionBanner(mainRoot, "main-1", unknownMain);
  await mainRoot.children[0].children.find(c => c.text === "已人工确认").click();
  assert.equal(compactions.get("main-1")?.state, "idle");
  assert.equal(mainScheduled, 1, "主会话横幅人工解除压缩锁定后必须补调 scheduleMessages");

  compactions.set("main-1", { state: "unknown", deviceId: "dev-1", receiptId: "r-main-2" });
  assert.equal(await manuallyUnlockCompaction("main-1"), true);
  assert.equal(mainScheduled, 2, "manuallyUnlockCompaction 解除当前主会话压缩锁定后必须补调 scheduleMessages");

  // 3) 旧设备授权异常态仍展示恢复解锁横幅
  const staleDevice = { state: "running", deviceId: "old-device" };
  compactions.set("side-1", staleDevice);
  const staleRoot = element("div");
  renderCompactionBanner(staleRoot, "side-1", staleDevice, {
    thread: { id: "side-1", backend: "codex" }, isClaude: false, canReload: true, onReload: () => {},
  });
  assert.equal(staleRoot.children.length, 1);
  assert.match(staleRoot.children[0].text, /不会自动重发压缩请求/);
});


test("OPT-001 回归：冷启动 syncSharedSettings 不得清空持久化模型目录，但运行中 instanceRevision 与 epoch 变更仍正确驱逐内存与磁盘缓存", async () => {
  const store = new Map(), removed = [];
  const now = Date.now();
  const readCache = {
    async activate() {},
    async get(_scope, kind, id) { return store.get(`${kind}:${id}`) ?? null; },
    async put(_scope, kind, id, val) { store.set(`${kind}:${id}`, val); return true; },
    async remove(_scope, kind, id) { removed.push(`${kind}:${id}`); store.delete(`${kind}:${id}`); },
    async invalidate(_scope, kind) {
      removed.push(`invalidate:${kind}`);
      for (const key of [...store.keys()]) if (key.startsWith(`${kind}:`)) store.delete(key);
    },
  };
  const makeSnapshot = (epoch, instanceRevision, revision = 1) => ({
    revision,
    epoch,
    instanceRevision,
    stored: {},
    settings: {
      conversationWidth: 950,
      projectThreadLimit: 5,
      sessionTypes: { codex: true, claude: true, antigravity: true },
      sessionInstances: { "codex:local": true, "claude:local": true, "antigravity:local": true },
      sessionFilter: "all",
      sidebar: {},
      newChat: { "antigravity:local": { model: "gemini-4-neon", reasoningEffort: "xhigh" } },
      notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    },
  });
  const session = {
    device: { id: "dev-opt001", createdAtMs: 1700000000000 },
    readOnly: false,
    claudeInstanceId: "claude:local",
    capabilities: { sharedSettings: true },
    sharedSettings: makeSnapshot("epoch-1", 0, 1),
  };

  let forceReloads = 0;
  let nextSharedSnapshot = null;
  let mainPaneRefFn = () => null;
  const scopeOf = s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null);
  const loader = createHarnessModuleLoader({
    globals: {
      location: { hash: "", pathname: "/", search: "" },
      history: { state: null, replaceState: noop },
      localStorage: createMemoryStorage(),
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: noop, button: noop },
      "ui/notice.js": { notice: noop },
      "platform.js": {
        isAndroidContainer: () => false,
        getAndroidNotificationSettings: async () => null,
        setAndroidNotificationSettings: asyncNoop,
      },
      "recovery-store.js": { createSidebarPreferenceStore: () => ({ read: () => ({}) }) },
      "permissions.js": { permissionModeKnown: () => true },
      "core/actions.js": {
        loadModels: async force => { if (force) forceReloads += 1; return []; },
        refreshSkillCatalog: asyncNoop,
        renderSidebar: noop,
        updateComposer: noop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: key => mainPaneRefFn(key),
      }),
      "core/stores.js": { readCache },
      "features/api.js": {
        api: async path => {
          if (path === "/api/settings/shared" && nextSharedSnapshot) {
            return { ok: true, snapshot: nextSharedSnapshot };
          }
          return { ok: true };
        },
      },
      "features/appearance/apply.js": { applyAppearance: noop },
      "features/appearance/theme.js": {
        appearance: { sessionTypes: { codex: true, claude: false, antigravity: false }, sessionInstances: null },
        legacySharedAppearance: () => ({}),
        syncAppearanceThemeControls: noop,
      },
      "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
      "features/messages/item-presentation.js": { transcriptModelName: () => "" },
      "features/conversation/session-model.js": { evaluateQueueSnapshot: () => null },
      "features/queue/sent-display.js": { reconcileSentMessageDisplays: noop },
      "features/conversation/history-state.js": { recentHistoryPage: null, visibleMessageAnchor: () => null },
      "features/session/capabilities.js": createCapabilitiesMock({
        conversationBackend: () => "codex",
        privateInputScope: scopeOf,
      }),
      "features/session/instance-catalog.js": { applySessionPreferences: noop, loadSessionInstances: asyncNoop },
      "features/session/related-state.js": {
        relatedHistoryKey: "k",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map() },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, creationMod, optStateMod, skillCatalogMod, instancesMod, threadCacheMod, threadDisplayMod, sharedMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
    loader.importModule("features/settings/shared.js"),
  ]);
  registerCleanup(() => {
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
  });

  stateMod.setConnected(true);
  stateMod.setSession(session);
  stateMod.setSidebar(null);
  creationMod.setCreationInstanceId("codex:local");

  const snap = (model, displayName) => ({
    version: optStateMod.modelCatalogCacheVersion,
    loadedAt: now - 60_000,
    models: [{ id: model, model, displayName, supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }] }],
    defaults: { model, reasoningEffort: "xhigh" },
  });
  store.set("models:global", snap("gpt-5.4", "GPT-5.4"));
  store.set("models:antigravity:local", snap("gemini-4-neon", "Gemini 4 Neon"));
  store.set("models:claude:local", snap("claude-opus-4-6", "Claude Opus 4.6"));
  store.set("models:antigravity:wsl:unlisted", snap("gemini-4-hydrogen", "Gemini 4 Hydrogen"));

  // 0) 若首次连接旧服务不含 sharedSettings（state.scope 非空但 state.epoch 为空），随后升级为支持 sharedSettings 时首包也不得误删缓存
  const legacySession = { ...session, capabilities: { sharedSettings: false }, sharedSettings: undefined };
  await threadDisplayMod.restoreReadViews(session);
  sharedMod.syncSharedSettings(legacySession);
  sharedMod.syncSharedSettings(session);
  threadCacheMod.warmCachedModelCatalogs(instancesMod.availableSessionInstances().map(i => i.id));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(removed, [], "冷启动（含旧服务升级后首包 sharedSettings）不得删除持久化模型目录缓存");
  assert.equal(optStateMod.models.length, 1, "restoreReadViews 刚恢复的 Codex 目录不得被冷启动同步清空");
  assert.equal(threadCacheMod.peekCachedModelCatalog("codex")?.models[0]?.model, "gpt-5.4");
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:local")?.models[0]?.model, "gemini-4-neon");
  assert.equal(threadCacheMod.peekCachedModelCatalog("claude:local")?.models[0]?.model, "claude-opus-4-6");

  // 1.5) 慢速后台读盘返回旧快照时，不得覆盖期间已由网络写入内存热缓存的更新鲜快照
  const freshSnap = {
    version: optStateMod.modelCatalogCacheVersion,
    loadedAt: now,
    models: [{ id: "gemini-4-neon-new", model: "gemini-4-neon-new", displayName: "Gemini 4 Neon New", supportedReasoningEfforts: [] }],
    defaults: { model: "gemini-4-neon-new", reasoningEffort: "" },
  };
  let releaseSlowRead;
  const origGet = readCache.get;
  readCache.get = async (_scope, kind, id) => {
    if (kind === "models" && id === "antigravity:local") {
      return await new Promise(r => { releaseSlowRead = () => r(store.get("models:antigravity:local")); });
    }
    return origGet(_scope, kind, id);
  };
  threadCacheMod.cachedModelCatalogs.delete(JSON.stringify([scopeOf(session), "antigravity:local"]));
  const slowWarm = threadCacheMod.readCachedModelCatalog("antigravity:local");
  threadCacheMod.rememberCachedModelCatalog("antigravity:local", freshSnap, { persist: false });
  releaseSlowRead();
  const warmResult = await slowWarm;
  readCache.get = origGet;
  assert.equal(warmResult?.models[0]?.model, "gemini-4-neon-new");
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:local")?.models[0]?.model, "gemini-4-neon-new",
    "慢速读盘旧快照不得回盖更新鲜的内存热缓存");

  // 2) 运行中单实例 instanceRevision 递增（modelCatalogChanged !== false）：只驱逐受影响实例的内存与磁盘缓存
  nextSharedSnapshot = makeSnapshot("epoch-1", 1, 1);
  await sharedMod.refreshSharedSettings({
    instanceId: "antigravity:local",
    instanceRevision: 1,
    modelCatalogChanged: true,
  });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(removed, ["models:antigravity:local"]);
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:local"), null, "变更实例的内存热缓存必须同步驱逐");
  assert.equal(threadCacheMod.peekCachedModelCatalog("codex")?.models[0]?.model, "gpt-5.4", "无关实例缓存应保留");

  // 3) 运行中同授权服务端 epoch 变更（服务升级重启）：走软失效，保留现有可展示目录并标记 needsRevalidate，同时触发后台静默强刷
  await threadCacheMod.readCachedModelCatalog("antigravity:wsl:unlisted");
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:wsl:unlisted")?.models[0]?.model, "gemini-4-hydrogen");
  mainPaneRefFn = key => (key === "form" ? {} : null);
  nextSharedSnapshot = makeSnapshot("epoch-2", 0, 1);
  await sharedMod.refreshSharedSettings({});
  await new Promise(r => setTimeout(r, 10));
  assert.ok(!removed.includes("invalidate:models"), "同授权 epoch 重启走软失效，不得先清空整类 models 缓存");
  assert.equal(threadCacheMod.peekCachedModelCatalog("codex")?.models[0]?.model, "gpt-5.4");
  assert.equal(threadCacheMod.peekCachedModelCatalog("codex")?.needsRevalidate, true, "codex 应标记待后台核对");
  assert.equal(threadCacheMod.peekCachedModelCatalog("claude:local")?.needsRevalidate, true, "claude 应标记待后台核对");
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:wsl:unlisted")?.needsRevalidate, true, "未在实例列表的旧缓存也应标记待核对");
  assert.equal(forceReloads, 1, "运行中 epoch 变更应触发当前实例后台强制重读");

  // 4) 运行中 instanceRevision 跨版本跳号（无单实例 ID）：仍走全量硬驱逐，清理整类 models 缓存
  nextSharedSnapshot = makeSnapshot("epoch-2", 3, 1);
  await sharedMod.refreshSharedSettings({});
  await new Promise(r => setTimeout(r, 10));
  assert.ok(removed.includes("invalidate:models"), "跨版本跳号全量硬失效须调用 readCache.invalidate 清理整类 models");
  assert.equal(threadCacheMod.peekCachedModelCatalog("codex"), null);
  assert.equal(threadCacheMod.peekCachedModelCatalog("claude:local"), null);
  assert.equal(threadCacheMod.peekCachedModelCatalog("antigravity:wsl:unlisted"), null, "未出现在当前实例列表的旧缓存也必须同步驱逐");
  assert.equal(store.size, 0, "磁盘 models 持久缓存应已全部失效");
  assert.equal(forceReloads, 2, "跨版本跳号硬失效后应触发当前实例强制重读");
});


test("架构升级回归：v7 兼容旧目录安全降级展示并触发后台强刷，冷启动 list() 一次恢复全实例缓存", async () => {
  const RealDate = Date;
  const now = 1_700_000_000_000;
  class FixedDate extends RealDate {
    static now() { return now; }
  }
  const store = new Map([
    ["models:global", {
      version: 7,
      loadedAt: now - 10_000,
      models: [{
        id: "gpt-6.1-sol", model: "gpt-6.1-sol", displayName: "GPT 6.1 Sol",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }]
      }],
      defaults: { model: "gpt-6.1-sol", reasoningEffort: "ultra", fastModeAvailability: { available: true } }
    }],
    ["models:antigravity:wsl:wsl-cc-us:junes", {
      version: 7,
      loadedAt: now - 10_000,
      models: [{ id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon", supportedReasoningEfforts: [] }],
      defaults: { model: "gemini-4-neon", reasoningEffort: "", nativeCapabilities: { goal: true, compact: true } }
    }],
  ]);
  const apiCalls = [];
  const session = { device: { id: "dev-upgrade", createdAtMs: now }, readOnly: false };
  const readCache = {
    async activate() {},
    async get(_scope, kind, id) { return store.get(`${kind}:${id}`) ?? null; },
    async list(_scope, kind) {
      const out = [];
      for (const [k, value] of store.entries()) {
        if (k.startsWith(`${kind}:`)) out.push({ id: k.slice(kind.length + 1), value });
      }
      return out;
    },
    async put(_scope, kind, id, value) { store.set(`${kind}:${id}`, value); return true; },
    async remove(_scope, kind, id) { store.delete(`${kind}:${id}`); },
  };
  let modelsModRef = null;
  const loader = createHarnessModuleLoader({
    globals: {
      Date: FixedDate,
      location: { hash: "", pathname: "/", search: "" },
      history: { state: null, replaceState: noop },
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: noop, button: noop },
      "ui/notice.js": { notice: noop },
      "permissions.js": { permissionModeKnown: () => true },
      "core/actions.js": {
        loadModels: (...args) => modelsModRef.loadModels(...args),
        scheduleMessages: noop,
        updateComposer: noop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => ({ selectedId: null, thread: null, creating: true }),
        readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
      }),
      "core/stores.js": { readCache },
      "features/api.js": {
        api: async (path, payload) => {
          apiCalls.push({ path, payload });
          return {
            ok: true,
            catalogComplete: true,
            defaultModel: "gemini-4-neon",
            defaultReasoningEffort: "",
            nativeCapabilities: { goal: false, compact: true },
            data: [{ id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon Fresh", supportedReasoningEfforts: [] }],
          };
        },
      },
      "features/composer/creation-state.js": { creationProject: "" },
      "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/messages/item-presentation.js": { transcriptModelName: () => "" },
      "features/conversation/session-model.js": { evaluateQueueSnapshot: () => null },
      "features/conversation/history-state.js": { recentHistoryPage: null, visibleMessageAnchor: () => null },
      "features/queue/sent-display.js": { reconcileSentMessageDisplays: noop },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => "antigravity",
        isAntigravity: () => true,
        isClaude: () => false,
        privateInputScope: s => s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => "antigravity:wsl:wsl-cc-us:junes",
        sessionInstanceEnabled: () => true,
      },
      "features/session/related-state.js": {
        relatedHistoryKey: "k",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, optStateMod, skillCatalogMod, threadCacheMod, threadDisplayMod, modelCatalogMod, modelsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/composer/models.js"),
  ]);
  modelsModRef = modelsMod;
  registerCleanup(() => {
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
  });
  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  stateMod.setSidebar(null);

  // 1) 冷启动单次 readCache.list 恢复全部实例，并对 v7 旧快照安全降级（过滤 Ultra、归零 Fast、关闭未验 goal）
  await threadDisplayMod.restoreReadViews(session);
  const codexMem = threadCacheMod.peekCachedModelCatalog("codex");
  assert.equal(codexMem?.models[0]?.model, "gpt-6.1-sol");
  assert.deepEqual(Array.from(codexMem.models[0].supportedReasoningEfforts, e => e.reasoningEffort), ["high"],
    "v7 降级快照必须过滤未核对的 Ultra 思考深度");
  assert.equal(codexMem.defaults.fastModeAvailability, undefined, "v7 降级快照不得放行未核对的 Fast 可用性");
  assert.equal(codexMem.needsRevalidate, true);

  const agyMem = threadCacheMod.peekCachedModelCatalog("antigravity:wsl:wsl-cc-us:junes");
  assert.equal(agyMem?.models[0]?.model, "gemini-4-neon", "非 Codex 实例冷启动首帧即可直接命中内存热缓存");
  assert.equal(agyMem?.defaults?.nativeCapabilities?.goal, false, "v7 降级快照必须关闭旧版硬编码 goal:true");
  assert.equal(agyMem?.needsRevalidate, true);

  // 2) 切入 Antigravity 新建会话：同步展示降级目录（不闪“正在读取模型…”），同时后台静默强刷覆盖为最新 v8 快照
  modelCatalogMod.syncBackendModels();
  assert.equal(optStateMod.models[0]?.displayName, "Gemini 4 Neon",
    "切换实例同步帧立即展示兼容降级目录，不退回“正在读取模型…”");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, 1, "needsRevalidate 快照应自动触发后台强刷");
  assert.equal(apiCalls[0].payload.forceReload, true);
  assert.equal(optStateMod.models[0]?.displayName, "Gemini 4 Neon Fresh",
    "后台强刷完成后原子替换为最新模型目录");
  assert.equal(optStateMod.modelsNeedsRevalidate, false, "刷新完成后清除 needsRevalidate 标记");
  assert.equal(store.get("models:antigravity:wsl:wsl-cc-us:junes")?.version, optStateMod.modelCatalogCacheVersion);
});


test("OPT-001 回归：新建会话切换实例优先同步命中内存热缓存，未命中时同步登记 modelsPromise 绝不显示“模型信息暂不可用”", async () => {
  const store = new Map();
  let resolveApi = null, apiCalls = 0;
  const rendered = [];

  async function buildCtx() {
    rendered.length = 0;
    apiCalls = 0;
    resolveApi = null;
    const session = { device: { id: "dev-switch", createdAtMs: 1700000000000 }, readOnly: false };
    const scopeOf = s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null);
    const mainSession = { selectedId: null, thread: null, creating: true };
    let onSideModelsUpdated = noop;
    let modelsModRef = null;
    let modelCatalogModRef = null;
    let modelChoiceModRef = null;
    let optStateModRef = null;
    const labelOf = () => {
      const id = modelChoiceModRef.currentModelId();
      const matched = modelCatalogModRef.modelForId(id);
      return matched?.displayName || id || (optStateModRef.modelsPromise || (mainSession.selectedId && !mainSession.thread) ? "正在读取模型…" : "模型信息暂不可用");
    };
    const loader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": { $: () => null, element: noop, button: noop },
        "ui/notice.js": { notice: noop },
        "permissions.js": { permissionModeKnown: () => true },
        "core/actions.js": {
          loadModels: (...args) => modelsModRef.loadModels(...args),
          scheduleMessages: noop,
          updateComposer: () => {
            modelCatalogModRef.syncBackendModels();
            rendered.push(labelOf());
          },
        },
        "core/pane-registry.js": createPaneRegistryMock({
          readMainSessionState: () => mainSession,
          readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
          notifySidePanesModelsUpdated: () => onSideModelsUpdated(),
        }),
        "core/stores.js": {
          readCache: {
            async get(_s, kind, id) {
              await new Promise(r => setTimeout(r, 8));
              return store.get(`${kind}:${id}`) ?? null;
            },
            async put(_s, kind, id, val) { store.set(`${kind}:${id}`, val); return true; },
            async remove(_s, kind, id) { store.delete(`${kind}:${id}`); },
          },
        },
        "features/api.js": {
          api: async () => {
            apiCalls += 1;
            return await new Promise(r => { resolveApi = r; });
          },
        },
        "features/composer/creation-state.js": { creationProject: "" },
        "features/composer/drafts.js": { draftKey: () => "" },
        "features/composer/new-chat-settings.js": {
          codexCreationDefaults: () => null,
          rememberedNewChatSettings: () => ({ model: "gemini-4-neon", reasoningEffort: "xhigh" }),
          rememberedNewChatModel: () => modelCatalogModRef.modelForId("gemini-4-neon"),
        },
        "features/composer/skills.js": { scheduleCatalogRefresh: noop },
        "features/conversation/history-state.js": { recentHistoryPage: null, visibleMessageAnchor: () => null },
        "features/session/capabilities.js": createCapabilitiesMock({
          activeBackend: () => "antigravity",
          isClaude: () => false,
          isAntigravity: () => true,
          privateInputScope: scopeOf,
        }),
        "features/session/instances.js": {
          activeInstanceId: () => "antigravity:local",
          sessionInstanceEnabled: () => true,
        },
        "features/session/related-state.js": {
          relatedSessionView: null,
          relatedThreadViews: new Map(),
          threadSideCapabilities: new Map(),
          threadSubagentCapabilities: new Map(),
        },
        "features/session/thread-display.js": { rememberThreadDisplay: noop },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      },
    });
    registerCleanup(() => loader.dispose());
    const [stateMod, optStateMod, skillCatalogMod, threadCacheMod, modelCatalogMod, modelChoiceMod, modelsMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/composer/options-state.js"),
      loader.importModule("features/composer/skill-catalog.js"),
      loader.importModule("features/session/thread-cache.js"),
      loader.importModule("features/composer/model-catalog.js"),
      loader.importModule("features/composer/model-choice.js"),
      loader.importModule("features/composer/models.js"),
    ]);
    modelsModRef = modelsMod;
    modelCatalogModRef = modelCatalogMod;
    modelChoiceModRef = modelChoiceMod;
    optStateModRef = optStateMod;
    registerCleanup(() => {
      try { skillCatalogMod.stopCatalogRefresh(); } catch {}
    });
    stateMod.setConnected(true);
    stateMod.setNativeConnectionVersion(1);
    stateMod.setSession(session);
    threadCacheMod.setReadScope(scopeOf(session));
    return {
      optStateMod,
      modelCatalogMod,
      updateComposer() {
        modelCatalogMod.syncBackendModels();
        rendered.push(labelOf());
      },
      setOnSideModelsUpdated(fn) { onSideModelsUpdated = fn; },
    };
  }

  // 场景 A：无任何缓存（首次使用），同步帧立即显示“正在读取模型…”，整个网络探测期间不得显示“模型信息暂不可用”
  store.clear();
  const ctxMiss = await buildCtx();
  ctxMiss.updateComposer();
  assert.equal(rendered[0], "正在读取模型…", "同步首帧应为“正在读取模型…”，不得闪出“模型信息暂不可用”");
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls, 1);
  assert.equal(rendered.at(-1), "正在读取模型…", "网络探测在途期间不得停在“模型信息暂不可用”");
  resolveApi({
    ok: true, catalogComplete: true, defaultModel: "gemini-4-neon", defaultReasoningEffort: "xhigh",
    data: [{ id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon", supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }] }],
  });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(rendered.at(-1), "Gemini 4 Neon");
  assert.ok(!rendered.includes("模型信息暂不可用"));

  // 场景 B：仅存在持久化缓存（刚重启尚未预热内存），同步帧显示“正在读取模型…”随后直接从磁盘恢复且不发网络
  const ctxDisk = await buildCtx();
  ctxDisk.updateComposer();
  assert.equal(rendered[0], "正在读取模型…");
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls, 0, "磁盘缓存新鲜时不应发起网络请求");
  assert.equal(rendered.at(-1), "Gemini 4 Neon");
  assert.ok(!rendered.includes("模型信息暂不可用"));

  // 场景 C：已预热内存热缓存，切回实例首帧 0ms 直接显示“Gemini 4 Neon”，连“正在读取模型…”都不闪，且通知侧边面板同步刷新
  let sideNotifies = 0;
  ctxDisk.setOnSideModelsUpdated(() => { sideNotifies += 1; });
  ctxDisk.optStateMod.clearModelCatalogEntries();
  ctxDisk.optStateMod.setModelsScope("codex");
  ctxDisk.optStateMod.setModels([]);
  ctxDisk.optStateMod.setModelsLoadedAt(0);
  ctxDisk.optStateMod.setModelDefaults({ model: "", reasoningEffort: "" });
  rendered.length = 0;
  ctxDisk.updateComposer();
  assert.deepEqual(rendered, ["Gemini 4 Neon"], "命中内存热缓存时同步首帧应直接展示模型名");
  assert.equal(sideNotifies, 1, "同步命中内存热缓存也应通知侧边会话面板刷新");
  assert.equal(apiCalls, 0);
});


test("OPT-001 回归：Claude 历史会话仅返回 catalogComplete:false 后进入同实例新建会话立即补读完整目录", async () => {
  const calls = [];
  let pendingHistory = null;
  const session = { device: { id: "dev-claude", createdAtMs: 1700000000000 }, readOnly: false };
  const scopeOf = s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null);
  const mainSession = { selectedId: "claude-old-1", thread: { id: "claude-old-1", model: "claude-opus-4-6" }, creating: false };
  let modelsModRef = null;
  let modelCatalogModRef = null;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element: noop, button: noop },
      "ui/notice.js": { notice: noop },
      "permissions.js": { permissionModeKnown: () => true },
      "core/actions.js": {
        loadModels: (...args) => modelsModRef.loadModels(...args),
        scheduleMessages: noop,
        updateComposer: () => modelCatalogModRef.syncBackendModels(),
      },
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => mainSession,
        readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
      }),
      "core/stores.js": {
        readCache: { async get() { return null; }, async put() { return true; }, async remove() {} },
      },
      "features/api.js": {
        api: async (_path, payload) => {
          calls.push({ ...payload });
          if (payload.threadId) {
            return await new Promise(r => { pendingHistory = r; });
          }
          return {
            ok: true, backend: "claude", catalogComplete: true,
            defaultModel: "claude-opus-4-6", defaultReasoningEffort: "high",
            data: [{ id: "claude-opus-4-6", model: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
          };
        },
      },
      "features/composer/creation-state.js": { creationProject: "" },
      "features/composer/drafts.js": { draftKey: () => "" },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaults: () => null,
        rememberedNewChatSettings: () => ({ model: "claude-opus-4-6", reasoningEffort: "high" }),
        rememberedNewChatModel: () => modelCatalogModRef.modelForId("claude-opus-4-6"),
      },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/conversation/history-state.js": { recentHistoryPage: null, visibleMessageAnchor: () => null },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => "claude",
        isClaude: () => true,
        isAntigravity: () => false,
        privateInputScope: scopeOf,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => "claude:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, optStateMod, skillCatalogMod, threadCacheMod, modelCatalogMod, modelsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/composer/models.js"),
  ]);
  modelsModRef = modelsMod;
  modelCatalogModRef = modelCatalogMod;
  registerCleanup(() => {
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
  });
  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  threadCacheMod.setReadScope(scopeOf(session));

  // 1) 浏览历史 Claude 会话期间即切入同实例新建会话，历史请求随后返回 catalogComplete:false 也不得阻断新建补读
  modelCatalogMod.syncBackendModels();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, "claude-old-1");
  mainSession.selectedId = null; mainSession.thread = null; mainSession.creating = true;
  pendingHistory({ ok: true, backend: "claude", catalogComplete: false, data: [{ id: "claude-opus-4-6", model: "claude-opus-4-6" }] });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(calls.length, 2, "历史 catalogComplete:false 后进入同实例新建会话必须自动补读完整目录");
  assert.equal(calls[1].threadId, undefined);
  assert.equal(optStateMod.models.length, 1);
  assert.ok(optStateMod.modelsLoadedAt > 0);
});


test("OPT-001 回归：强刷升级不吞 forceReload、超 55 分钟发送不阻塞、后台核对失败不污染错误提示，且 startNewChat() 清除历史退避", async () => {
  const apiRequests = [];
  const store = new Map();
  let failNextApi = false;
  const session = { device: { id: "dev-review", createdAtMs: 1700000000000 }, readOnly: false };
  const scopeOf = s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null);
  const mainSession = { selectedId: null, thread: null, creating: true, selectionVersion: 1 };
  const readCache = {
    async get(_s, kind, id) { return store.get(`${kind}:${id}`) ?? null; },
    async put(_s, kind, id, val) { store.set(`${kind}:${id}`, val); return true; },
    async remove(_s, kind, id) { store.delete(`${kind}:${id}`); },
    async invalidate() { store.clear(); },
  };
  let modelsModRef = null;
  let modelCatalogModRef = null;
  const loader = createHarnessModuleLoader({
    mocks: {
      "markdown.js": { warmMarkdownRenderer: noop },
      "permissions.js": { permissionModeKnown: () => true },
      "ui/dom.js": { $: () => ({ textContent: "", hidden: false }), element: noop, button: noop },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": createPopupMock(),
      "ui/select.js": { setSelectValue: noop },
      "core/actions.js": {
        loadModels: (...args) => modelsModRef.loadModels(...args),
        loadSidebar: asyncNoop,
        reloadThread: asyncNoop,
        renderApprovals: noop,
        renderMessages: noop,
        renderSidebar: noop,
        scheduleMessages: noop,
        updateComposer: () => modelCatalogModRef.syncBackendModels(),
      },
      "core/pane-registry.js": createPaneRegistryMock({
        canMainPaneTakeFocus: () => false,
        getMainConversationPane: () => ({
          rebind({ threadId, creating }) {
            mainSession.selectedId = threadId;
            mainSession.thread = null;
            mainSession.creating = creating === true;
          },
        }),
        getMainPaneRef: () => null,
        readMainSessionState: () => mainSession,
        readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
      }),
      "core/stores.js": { readCache, transcriptCache: null },
      "features/api.js": {
        api: async (_path, payload, _id, signal) => {
          const req = { payload: { ...payload }, aborted: false, deferred: deferred() };
          signal?.addEventListener?.("abort", () => {
            req.aborted = true;
            req.deferred.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          apiRequests.push(req);
          if (failNextApi) {
            failNextApi = false;
            throw new Error("后台刷新临时失败");
          }
          return await req.deferred.promise;
        },
      },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop },
      "features/composer/draft-restore.js": { restoreDraft: noop, restoreQueuedMessageEdit: noop },
      "features/composer/drafts.js": { draftKey: () => "", rememberDraft: noop },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/prompt-editor.js": { focusPromptEnd: noop, requestPromptEndFocus: noop, syncRequestedPromptEndFocus: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/conversation/compaction.js": { reconcileCompaction: noop },
      "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
        recentHistoryPage: null,
        setRecentHistoryPage: noop,
        visibleMessageAnchor: () => null,
      },
      "features/conversation/history-view.js": { restoreTranscript: noop, syncMessagesEmptyState: noop },
      "features/conversation/history.js": { historyPlaceholder: () => null },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        relatedSelectionVersion: 0,
        selectedThreadProjectId: () => "",
        selectionController: null,
        setRelatedReturnTranscript: noop,
        setRelatedSelectionVersion: noop,
        setSuppressAutomaticNewChat: noop,
        syncNewChatHash: noop,
        syncThreadHash: noop,
        welcomeNode: null,
      },
      "features/conversation/transcript.js": { rememberTranscript: noop, resetMessages: noop },
      "features/goal/state.js": { setSelectedGoal: noop, stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop },
      "features/messages/message-edit.js": { cancelMessageEdit: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/queue/queue.js": { applyQueueRead: noop },
      "features/queue/sent-display.js": { settleSentMessageDisplays: noop },
      "features/queue/state.js": { setEditingQueuedMessage: noop, setPendingSteer: noop },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => "claude",
        isClaude: () => true,
        isAntigravity: () => false,
        privateInputScope: scopeOf,
      }),
      "features/session/connection-state.js": { stream: null, streamBackoff: 0, streamRetry: null },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/instances.js": {
        activeInstanceId: () => "claude:local",
        creationLocationText: () => "",
        newChatBackendOptions: () => [{ value: "claude:local", backend: "claude" }],
        sessionInstanceEnabled: () => true,
        threadLocation: () => "",
      },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedNavigationOwner: null,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedBackPending: noop,
        setRelatedMenuTimer: noop,
        setRelatedSessionView: noop,
        sideCreationHistoryKey: "",
        sideCreationView: null,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/related.js": {
        animateRelatedSessionExit: noop,
        dismissSideCreation: noop,
        finishRelatedSessionExit: noop,
        prepareRelatedSessionExit: noop,
        relatedViewForThread: () => null,
        sideThreadExpired: () => false,
        syncRelatedSessionLayout: noop,
      },
      "features/session/side-panel.js": { requestSideComposerFocus: noop, syncRequestedSideInput: noop },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/shell-state.js": { closeMobileSidebar: noop, messagesWidthAnchor: null, sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
  });
  registerCleanup(() => loader.dispose());
  const [stateMod, creationMod, optStateMod, skillCatalogMod, threadCacheMod, modelCatalogMod, modelsMod, selectionMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/composer/models.js"),
    loader.importModule("features/conversation/selection.js"),
  ]);
  modelsModRef = modelsMod;
  modelCatalogModRef = modelCatalogMod;
  registerCleanup(() => {
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
  });
  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  creationMod.setCreationProject("");
  creationMod.setCreationInstanceId("claude:local");
  creationMod.assignCreationBackend("claude");
  threadCacheMod.setReadScope(scopeOf(session));

  // 1) 同上下文非强刷在途时，loadModels(true) 必须中止旧请求并真正发送 forceReload:true，且旧调用方跟随替代请求收到完整目录而非 []
  const normal = modelsMod.loadModels(false);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(apiRequests.length, 1);
  assert.equal(apiRequests[0].payload.forceReload, false);
  const forced = modelsMod.loadModels(true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(apiRequests[0].aborted, true, "强刷应立即中止同上下文的非强刷在途请求");
  assert.equal(apiRequests.length, 2);
  assert.equal(apiRequests[1].payload.forceReload, true, "loadModels(true) 不得被旧非强刷请求吞掉");
  apiRequests[1].deferred.resolve({
    ok: true, catalogComplete: true, defaultModel: "claude-opus-4-6", defaultReasoningEffort: "high",
    data: [{ id: "claude-opus-4-6", model: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
  });
  const [normalResult, forcedResult] = await Promise.all([normal, forced]);
  assert.equal(normalResult.length, 1, "被同上下文强刷升级中止的旧调用方应跟随替代请求收到目录，避免发送预检误收空数组");
  assert.equal(forcedResult.length, 1);
  assert.equal(optStateMod.models.length, 1);

  // 2) 超 55 分钟（但在 7 天内）的已有目录，allowStaleCache:true 立即返回不阻塞，同时后台静默刷新失败不污染 modelLoadError
  optStateMod.setModelsLoadedAt(Date.now() - 58 * 60 * 1000);
  failNextApi = true;
  const beforeBg = apiRequests.length;
  const fastResult = await modelsMod.loadModels(false, { includeAvailable: true, allowStaleCache: true });
  assert.equal(fastResult.length, 1, "超 55 分钟目录带 allowStaleCache 应立即复用不阻塞发送");
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiRequests.length, beforeBg + 1, "应已在后台触发静默刷新");
  assert.equal(optStateMod.modelLoadError, "", "已有可用目录时后台刷新失败不得覆盖 modelLoadError");

  // 3) 历史 Claude 会话已完成并返回 catalogComplete:false 写入 60s 退避后，显式调用 startNewChat() 必须清退避并立即拉取完整目录
  optStateMod.setModelsScope("claude:local");
  optStateMod.setModels([]);
  optStateMod.setModelsLoadedAt(0);
  optStateMod.setModelsRetryAt(Date.now() + 60_000);
  optStateMod.setModelLoadError("");
  mainSession.selectedId = "claude-history-done"; mainSession.thread = { id: "claude-history-done" }; mainSession.creating = false;
  store.clear();
  threadCacheMod.cachedModelCatalogs.clear();
  const beforeStartNew = apiRequests.length;
  await selectionMod.startNewChat("");
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiRequests.length, beforeStartNew + 1, "startNewChat() 必须清除历史 catalogComplete:false 留下的 60s 退避并立即补读目录");
  assert.equal(apiRequests.at(-1).payload.threadId, undefined);
  apiRequests.at(-1).deferred.resolve({
    ok: true, catalogComplete: true, defaultModel: "claude-opus-4-6", defaultReasoningEffort: "high",
    data: [{ id: "claude-opus-4-6", model: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
  });
  await new Promise(r => setTimeout(r, 10));
  assert.ok(optStateMod.modelsLoadedAt > 0);

  // 4) request1 在 readCachedModelCatalog 阶段被同上下文强刷 request2 中止，随后 request2 抛出真实网络错误时不得被旧 catch 吞成 []
  optStateMod.setModels([]);
  optStateMod.setModelsLoadedAt(0);
  optStateMod.setModelsRetryAt(0);
  optStateMod.setModelLoadError("");
  threadCacheMod.cachedModelCatalogs.clear();
  store.clear();
  let releaseSlowCache;
  const origCacheGet = readCache.get;
  readCache.get = async () => await new Promise(r => { releaseSlowCache = () => r(null); });
  const waitingCache = modelsMod.loadModels(false);
  failNextApi = true;
  const forcedFail = modelsMod.loadModels(true);
  releaseSlowCache();
  await assert.rejects(forcedFail, /后台刷新临时失败/);
  await assert.rejects(waitingCache, /后台刷新临时失败/, "替代请求抛出的非 AbortError 异常必须透传给跟随方，不得被旧请求 catch 吞成 []");
  readCache.get = origCacheGet;
});


async function createSkillCatalogTestHarness({
  session,
  sidebar,
  store,
  online = true,
  initialSelectedId = null,
  initialCreating = true,
  initialThread = null,
  initialCreationProject = "",
  initialCreationBackend = "claude",
  initialCreationInstanceId = "claude:local",
  randomEpoch = "epoch-next",
  useRealInstances = false,
  enabledInstances = null,
  appearance = null,
  sessionInstanceEnabled = () => true,
  threadInstanceConfirmed = () => true,
  activeBackendFn = null,
  activeInstanceIdFn = null,
  conversationBackendFn = null,
  syncAntigravityForkCapability = () => false,
  promoteReadPriority = noop,
  notifyAllPanesSkillsUpdated = noop,
  notifySidePanesSkillsUpdated = noop,
  getMainPaneMissing = () => false,
  api = async () => ({ ok: true }),
} = {}) {
  const scopeOf = s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null);
  const readScope = scopeOf(session);
  const nav = { onLine: online };
  const doc = { hidden: false };
  const viewState = {
    selectedId: initialSelectedId,
    thread: initialThread,
    creating: initialCreating,
    creationProject: initialCreationProject,
    creationBackend: initialCreationBackend,
    creationInstanceId: initialCreationInstanceId,
  };
  let currentApi = api;
  const readCache = {
    async get(_owner, kind, id) { return store.get(`${kind}:${id}`) ?? null; },
    async put(_owner, kind, id, val) { store.set(`${kind}:${id}`, val); return true; },
  };
  let instancesModRef = null;
  const resolveActiveBackend = () => (
    typeof activeBackendFn === "function"
      ? activeBackendFn(viewState)
      : (viewState.creating ? viewState.creationBackend : (viewState.thread?.backend || "claude"))
  );
  const resolveActiveInstanceId = () => (
    typeof activeInstanceIdFn === "function"
      ? activeInstanceIdFn(viewState)
      : (viewState.creating ? viewState.creationInstanceId : (viewState.thread?.instanceId || viewState.creationInstanceId))
  );
  const mocks = {
    "ui/dom.js": { $: () => null, element: () => ({ classList: { add: noop }, setAttribute: noop, innerHTML: "" }), button: noop },
    "ui/icons.js": { icon: () => ({ classList: { add: noop } }), promptOptimizationIcon: () => ({ classList: { add: noop } }) },
    "ui/notice.js": { notice: noop },
    "permissions.js": { permissionModeKnown: () => true },
    "core/actions.js": {
      loadModels: async () => [],
      scheduleMessages: noop,
      updateComposer: noop,
    },
    "core/pane-registry.js": createPaneRegistryMock({
      getMainConversationPane: () => ({ state: { threadMissing: getMainPaneMissing(), threadMissingChecking: false } }),
      getMainPaneRef: name => (name === "projectSelect" ? { value: viewState.creationProject } : null),
      getMainPaneComposer: () => ({ state: { selectedSkills: [] } }),
      readMainSessionState: () => ({
        selectedId: viewState.selectedId,
        thread: viewState.thread,
        creating: viewState.creating,
        selectionVersion: 1,
      }),
      notifyAllPanesSkillsUpdated,
      notifySidePanesSkillsUpdated,
    }),
    "core/stores.js": { readCache },
    "core/util.js": { randomId: () => randomEpoch },
    "features/api.js": {
      api: (...args) => currentApi(...args),
      promoteReadPriority: (...args) => promoteReadPriority(...args),
    },
    "features/composer/model-catalog.js": {
      modelContextKey: () => (useRealInstances ? instancesModRef.activeInstanceId() : resolveActiveInstanceId()),
    },
    "features/session/capabilities.js": createCapabilitiesMock({
      activeBackend: resolveActiveBackend,
      conversationBackend: v => (typeof conversationBackendFn === "function" ? conversationBackendFn(v) : (v?.backend || "codex")),
      isClaude: () => resolveActiveBackend() === "claude",
      isAntigravity: () => resolveActiveBackend() === "antigravity",
      backendCapability: () => true,
      backendConnected: () => stateModRef.connected,
      threadReadOnly: () => false,
      privateInputScope: scopeOf,
      syncAntigravityForkCapability,
    }),
    "features/session/thread-cache.js": {
      readScope,
      optionalCachedRead: p => p,
      cacheDisplayData: (kind, id, val) => { store.set(`${kind}:${id}`, val); },
      currentThreadDisplay: () => viewState.thread,
    },
  };
  if (useRealInstances) {
    mocks["features/appearance/theme.js"] = {
      appearance: appearance || { sessionInstances: {}, sessionTypes: {} },
    };
  } else {
    mocks["features/session/instances.js"] = {
      activeInstanceId: resolveActiveInstanceId,
      sessionInstanceEnabled: (...args) => sessionInstanceEnabled(...args),
      threadInstanceConfirmed: (...args) => threadInstanceConfirmed(...args),
    };
  }
  const loader = createHarnessModuleLoader({
    globals: { document: doc, navigator: nav },
    mocks,
  });
  registerCleanup(() => loader.dispose());
  let stateModRef = null;
  const imports = [
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/composer/skill-context.js"),
    loader.importModule("features/composer/skills.js"),
  ];
  if (useRealInstances) imports.push(loader.importModule("features/session/instances.js"));
  const [stateMod, creationMod, optStateMod, skillCatalogMod, skillContextMod, skillsMod, instancesMod] = await Promise.all(imports);
  stateModRef = stateMod;
  instancesModRef = instancesMod || null;
  registerCleanup(() => {
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
  });
  stateMod.setConnected(online);
  stateMod.setPageLeaving(false);
  stateMod.setSession(session);
  stateMod.setSidebar(sidebar);
  creationMod.setCreationProject(initialCreationProject);
  creationMod.setCreationInstanceId(initialCreationInstanceId);
  creationMod.assignCreationBackend(initialCreationBackend);
  if (useRealInstances && Array.isArray(enabledInstances)) {
    instancesMod.setSessionInstances(enabledInstances);
  }
  const syncCreationState = () => {
    creationMod.setCreationProject(viewState.creationProject);
    creationMod.setCreationInstanceId(viewState.creationInstanceId);
    creationMod.assignCreationBackend(viewState.creationBackend);
  };
  return {
    loader,
    nav,
    doc,
    viewState,
    readCache,
    stateMod,
    creationMod,
    optStateMod,
    skillCatalogMod,
    skillContextMod,
    skillsMod,
    instancesMod: instancesMod || null,
    syncCreationState,
    setApi(fn) { currentApi = fn; },
    getApi() { return currentApi; },
  };
}

async function createClaudeSlashMenuHarness() {
  const dom = createMiniDom();
  const calls = [];
  const writes = [];
  const prompt = Object.assign(dom.element("div"), {
    value: "/",
    selectionStart: 1,
    selectionEnd: 1,
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    },
  });
  const menu = dom.element("div");
  menu.id = "skill-menu";
  menu.hidden = true;
  const modelMenu = dom.element("div");
  modelMenu.hidden = true;
  const modelBtn = dom.element("button");
  const addBtn = dom.element("button");
  const optimize = Object.assign(dom.element("button"), { disabled: false });
  const form = dom.element("form");
  const project = { value: "project-a" };
  dom.document.activeElement = prompt;
  dom.document.hidden = false;

  const composerState = {
    selectedSkills: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
  };
  let stateModRef = null;
  let skillsModRef = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      navigator: { onLine: true, platform: "Win32", userAgent: "" },
    },
    mocks: {
      "attachments.js": { composerLocalInputsSupported: () => true },
      "permissions.js": { permissionModeKnown: () => true },
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker: noop },
      "ui/dom.js": { $: () => null, element: dom.element, button: dom.button },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/icons.js": {
        icon: name => dom.element("span", "ui-icon", name),
        promptOptimizationIcon: () => dom.element("span", "ui-icon", "opt"),
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": createPopupMock(),
      "core/actions.js": {
        closeComposerMenus: () => { menu.hidden = true; },
        loadModels: async () => [],
        loadSkillChoices: (...args) => skillsModRef.loadSkillChoices(...args),
        loadPaneSkillChoices: (...args) => skillsModRef.loadPaneSkillChoices(...args),
        scheduleMessages: noop,
        updateComposer: noop,
      },
      "core/overlay-coordinator.js": {
        closeOverlaysForOwner: noop,
        pathContainsNode: () => false,
        registerOverlay: () => noop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: name => (name === "projectSelect" ? project : null),
        getMainConversationPane: () => ({ state: { threadMissing: false, threadMissingChecking: false } }),
        getMainPaneComposer: () => ({ state: composerState }),
        readMainSessionState: () => ({ selectedId: null, thread: null, creating: true, selectionVersion: 1 }),
      }),
      "core/stores.js": { readCache: { get: async () => null, put: async () => true } },
      "core/util.js": { randomId: () => "goal-id" },
      "features/api.js": {
        api: (path, payload) => {
          const req = { ...deferred(), path, payload };
          calls.push(req);
          return req.promise;
        },
        promoteReadPriority: noop,
      },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true,
        claudeCompactMenuVisible: () => true,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => "claude",
        isClaude: () => true,
        isAntigravity: () => false,
        backendCapability: () => true,
        backendConnected: () => stateModRef.connected,
        claudeNativeQueue: () => true,
        queueCapability: () => true,
        temporarySideThread: () => false,
        threadReadOnly: () => false,
        privateInputScope: s => s?.device?.id || null,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => "claude:wsl:test",
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/thread-cache.js": {
        cacheDisplayData: (...values) => writes.push(values),
        optionalCachedRead: p => p,
        readScope: "device",
        currentThreadDisplay: () => null,
      },
      "features/shell-state.js": { sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { claudeUsageState: { tip: null }, closeClaudeUsageTip: noop },
      "features/composer/drafts.js": { scheduledMessageDrafts: new Map() },
      "features/composer/metrics.js": {
        closeContextUsageTip: noop,
        compactUsageDescription: () => "",
        contextUsage: () => null,
        contextUsageTip: null,
      },
      "features/composer/model-catalog.js": {
        modelContextKey: () => "claude:wsl:test",
        modelForId: () => null,
        readModelCatalogForInstance: () => null,
      },
      "features/composer/new-chat-settings.js": { rememberNewChatSettings: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        insertPmFileMentionAtRange: () => false,
        insertPmGoalAtSlash: () => false,
        insertPmSkillAtSlash: () => false,
        promptPlainText: node => node?.value || "",
        promptSelection: node => ({
          start: node?.selectionStart ?? 0,
          end: node?.selectionEnd ?? 0,
          startTokens: new Set(),
          endTokens: new Set(),
        }),
        promptSlashSnapshot: node => (node ? {
          value: String(node.value ?? ""),
          selectionStart: node.selectionStart,
          selectionEnd: node.selectionEnd,
          minStart: Number.isFinite(node._minStart) ? node._minStart : 0,
        } : null),
        skillIdentity: s => `${s.name}\0${s.path}`,
        skillNodeKey: s => `${s.name}\0${s.path}`,
        skillVisibleName: s => s?.name || "",
        syncPmSkillMentions: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (node, text) => { node.value = text; },
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
    },
  });

  registerCleanup(() => loader.dispose());
  const [stateMod, creationMod, optStateMod, skillCatalogMod, skillContextMod, skillsMod, menuCtrlMod, menuPartsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/composer/skill-context.js"),
    loader.importModule("features/composer/skills.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
    loader.importModule("ui/menu-parts.js"),
  ]);
  stateModRef = stateMod;
  skillsModRef = skillsMod;

  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setPageLeaving(false);
  stateMod.setSession({
    device: { id: "device" },
    capabilities: { claudeSessions: true, projectlessCreation: true },
  });
  stateMod.setSidebar({ projects: [{ id: "project-a", roots: ["E:/project-a"] }] });
  creationMod.setCreationProject("project-a");
  creationMod.setCreationInstanceId("claude:wsl:test");
  creationMod.assignCreationBackend("claude");
  optStateMod.setModelsScope("claude:wsl:test");
  optStateMod.setModelDefaults({ nativeCapabilities: { goal: true, compact: true } });
  skillCatalogMod.setGlobalSkillChoices([{ name: "codex-only", path: "C:/codex/SKILL.md", scope: "user" }]);
  skillCatalogMod.setGlobalSkillsLoadedAt(Date.now());
  skillCatalogMod.setGlobalSkillEpoch("epoch");

  const lifecycleAbort = new AbortController();
  const pane = { id: "main", visible: true, bindingEpoch: 1 };
  const controller = menuCtrlMod.createSessionMenuController({
    pane,
    capabilities: { allowCreating: true, allowFork: true, fullGoalControls: true, allowEdit: true, queuedEdit: true },
    getThreadId: () => null,
    isCreating: () => true,
    getDraftKey: () => "new",
    dom: {
      form,
      prompt,
      addBtn,
      optimizeBtn: optimize,
      modelBtn,
      modelMenu,
      skillMenu: menu,
      contextInfoBtn: null,
      claudeUsageBtn: null,
      projectSelect: project,
      skillMenuId: "skill-menu",
    },
    state: composerState,
    attachments: {
      list: () => [],
      canAddLocalInputs: () => true,
      canAddImages: () => true,
      canAddFiles: () => true,
      openImagePicker: noop,
      openFilePicker: noop,
    },
    lifecycleAbort,
    isDisposed: () => lifecycleAbort.signal.aborted,
    isReadOnly: () => false,
    activeThread: () => null,
    activePaneBackend: () => "claude",
    activePaneInstanceId: () => "claude:wsl:test",
    goalComposerReason: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    rememberDraft: noop,
    updateComposer: noop,
    triggerCompaction: noop,
    activateOptimization: noop,
    openSchedulePicker: noop,
    getScheduleDialog: () => null,
    fitApprovalArea: noop,
  });

  registerCleanup(() => {
    try { lifecycleAbort.abort(); } catch {}
    try { controller.dispose(); } catch {}
    try { skillCatalogMod.stopCatalogRefresh(); } catch {}
    try { menuPartsMod.flushClosingMenus(); } catch {}
  });

  const skill = name => ({
    name,
    command: name,
    path: `claude-skill:${name}`,
    backend: "claude",
    scope: "native",
    description: `说明 ${name}`,
    argumentHint: "[参数]",
  });
  const response = (name, instanceId = "claude:wsl:test") => ({
    ok: true,
    backend: "claude",
    instanceId,
    cwd: "E:/project-a",
    data: [skill(name)],
    nativeCapabilities: { compact: true, goal: true },
  });

  return {
    controller,
    stateMod,
    skillCatalogMod,
    skillContextMod,
    skillsMod,
    prompt,
    menu,
    project,
    optimize,
    calls,
    writes,
    skill,
    response,
  };
}


test("Skill 缓存优先与静默更新：三端按实例+cwd统一键共享缓存、projectless 别名落盘与旧 context 兼容回退", async () => {
  const store = new Map();
  const apiCalls = [];
  const session = { device: { id: "dev-skill", createdAtMs: 1700000000000 }, readOnly: false };
  const sidebarData = {
    recent: [
      { id: "claude-t1", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice", cwd: "E:\\proj-a" },
      { id: "claude-t2", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice", cwd: "E:/proj-a/" },
      { id: "claude-b1", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice", cwd: "E:\\proj-b" },
    ],
    pinnedThreads: [],
    projects: [
      { id: "proj-a", roots: ["E:\\proj-a"], threads: [] },
      { id: "proj-b", roots: ["E:\\proj-b"], threads: [] },
    ],
  };
  async function makeSkillCtx({ online = true } = {}) {
    const appliedNotifications = [];
    const h = await createSkillCatalogTestHarness({
      session,
      sidebar: sidebarData,
      store,
      online,
      initialSelectedId: null,
      initialCreating: true,
      initialThread: null,
      initialCreationProject: "proj-a",
      initialCreationBackend: "claude",
      initialCreationInstanceId: "claude:wsl:Ubuntu:alice",
      randomEpoch: "epoch-next",
      notifyAllPanesSkillsUpdated: scope => appliedNotifications.push(scope),
      notifySidePanesSkillsUpdated: scope => appliedNotifications.push(`side:${scope}`),
      api: async (path, payload, _id, _sig, opts) => {
        apiCalls.push({ path, payload: { ...payload }, opts: opts || null });
        if (payload.backend === "claude") {
          const cwd = payload.projectId === "proj-a" || payload.threadId === "claude-t1" || payload.threadId === "claude-t2"
            ? "E:/proj-a" : payload.projectId === "proj-b" ? "E:/proj-b" : "C:/Users/default";
          return {
            ok: true, backend: "claude", instanceId: payload.instanceId, cwd,
            data: [{ name: "review", command: "review", path: "claude-skill:review", backend: "claude", scope: "native", description: "代码审查" }],
            nativeCapabilities: { compact: true, goal: true },
          };
        }
        return {
          ok: true, cwd: "C:/Users/default",
          data: [
            { name: "global-s", path: "C:/global/SKILL.md", scope: "user" },
            { name: "repo-s", path: "C:/Users/default/.codex/skills/repo-s/SKILL.md", scope: "repo" },
          ],
        };
      },
    });
    return { h, appliedNotifications };
  }

  // 1) 同实例同项目的项目新建页与两个历史会话归一化到同一缓存键；跨实例、跨后端、跨项目严格隔离
  const { h } = await makeSkillCtx({ online: true });
  const keyProjectA = h.skillCatalogMod.skillScopeKey("claude:claude:wsl:Ubuntu:alice:project:proj-a");
  const keyThread1 = h.skillCatalogMod.skillScopeKey("claude:claude:wsl:Ubuntu:alice:thread:claude-t1");
  const keyThread2 = h.skillCatalogMod.skillScopeKey("claude:claude:wsl:Ubuntu:alice:thread:claude-t2");
  const keyProjectB = h.skillCatalogMod.skillScopeKey("claude:claude:wsl:Ubuntu:alice:project:proj-b");
  const keyOtherInst = h.skillCatalogMod.skillScopeKey("claude:claude:local:project:proj-a");
  const keyAgy = h.skillCatalogMod.skillScopeKey("antigravity:antigravity:local:project:proj-a");
  const keyCodex = h.skillCatalogMod.skillScopeKey("project:proj-a");
  assert.equal(keyProjectA, '["claude","claude:wsl:Ubuntu:alice","cwd:e:/proj-a"]');
  assert.equal(keyThread1, keyProjectA, "含多段冒号的 WSL 实例历史会话应与同项目新建页共用缓存键");
  assert.equal(keyThread2, keyProjectA, "路径分隔符/尾斜杠规范化后同项目会话共用缓存键");
  assert.notEqual(keyProjectB, keyProjectA, "不同项目严格隔离");
  assert.notEqual(keyOtherInst, keyProjectA, "同后端不同实例严格隔离");
  assert.notEqual(keyAgy, keyProjectA, "跨后端严格隔离");
  assert.notEqual(keyCodex, keyProjectA, "Codex 与 Claude 严格隔离");

  // 2) 新建页首次加载落盘只写归一化单键，同项目切换历史会话 0 网络直接命中内存缓存
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].opts?.resourcePriority, "background", "后台预热应使用 background 优先级避免抢占核心读取");
  assert.ok(store.has(`skills:${keyProjectA}`));
  assert.equal(store.has("skills:context:claude:claude:wsl:Ubuntu:alice:project:proj-a"), false, "有 cwd 时不再冗余双写 context 键");

  h.viewState.creating = false; h.viewState.selectedId = "claude-t2"; h.viewState.thread = sidebarData.recent[1];
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  assert.equal(apiCalls.length, 1, "同实例同项目切换历史会话应 0ms 同步命中内存缓存且不发网络");
  assert.deepEqual(Array.from(h.skillCatalogMod.skillChoices, s => s.name), ["review"]);

  // 3) 模拟重启（新内存上下文）且离线：syncBackendSkills 仅读 IndexedDB 预热内存且 0 网络请求；上线后新鲜期内仍 0 网络
  const { h: coldOffline } = await makeSkillCtx({ online: false });
  coldOffline.viewState.creating = false; coldOffline.viewState.selectedId = "claude-t2"; coldOffline.viewState.thread = sidebarData.recent[1];
  const callsBeforeOffline = apiCalls.length;
  coldOffline.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, callsBeforeOffline, "离线预热只能读本地缓存，绝不发网络请求");
  assert.deepEqual(Array.from(coldOffline.skillCatalogMod.skillChoices, s => s.name), ["review"]);
  coldOffline.stateMod.setConnected(true); coldOffline.nav.onLine = true;
  coldOffline.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, callsBeforeOffline, "重启恢复的持久化缓存仍在 55 分钟新鲜期内，上线后不发网络请求");

  // 4) 缓存超过 55 分钟（仍在 7 天内）：先立即展示旧数据不闪空，再静默发 background forceReload 刷新
  const staleRecord = { ...store.get(`skills:${keyProjectA}`), loadedAt: Date.now() - 58 * 60 * 1000 };
  store.set(`skills:${keyProjectA}`, staleRecord);
  const { h: staleCtx } = await makeSkillCtx({ online: true });
  staleCtx.viewState.creating = false; staleCtx.viewState.selectedId = "claude-t1"; staleCtx.viewState.thread = sidebarData.recent[0];
  const callsBeforeStale = apiCalls.length;
  staleCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(Array.from(staleCtx.skillCatalogMod.skillChoices, s => s.name), ["review"]);
  assert.equal(apiCalls.length, callsBeforeStale + 1, "超 55 分钟磁盘缓存应在后台静默刷新");
  assert.equal(apiCalls.at(-1).payload.forceReload, true);
  assert.equal(apiCalls.at(-1).opts?.resourcePriority, "background");

  // 5) Codex 无项目新建会话（projectless）落盘补写 context:projectless 别名，重启后可直中 IndexedDB
  const { h: codexCtx } = await makeSkillCtx({ online: true });
  codexCtx.viewState.creationBackend = "codex"; codexCtx.viewState.creationInstanceId = "codex:local"; codexCtx.viewState.creationProject = "";
  codexCtx.syncCreationState();
  const callsBeforeCodex = apiCalls.length;
  codexCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls.length, callsBeforeCodex + 1);
  assert.ok(store.has("skills:context:projectless"), "Codex projectless 必须补写 context:projectless 别名以支持冷启动命中");
  const { h: codexCold } = await makeSkillCtx({ online: true });
  codexCold.viewState.creationBackend = "codex"; codexCold.viewState.creationInstanceId = "codex:local"; codexCold.viewState.creationProject = "";
  codexCold.syncCreationState();
  const callsBeforeCodexCold = apiCalls.length;
  codexCold.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls.length, callsBeforeCodexCold, "重启后 Codex projectless 应直接命中 IndexedDB 且不发网络");
  assert.deepEqual(Array.from(codexCold.skillCatalogMod.skillChoices, s => s.name), ["global-s", "repo-s"]);

  // 6) 升级平滑兼容：仅存在旧版 context:claude:... 键且 cwd 匹配时可回退命中；cwd 不匹配的不同项目记录必须拒绝
  store.clear();
  const legacyScope = "claude:claude:wsl:Ubuntu:alice:project:proj-a";
  store.set(`skills:context:${legacyScope}`, {
    cwd: "E:/proj-a", loadedAt: Date.now(), epoch: "", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice",
    globalPaths: [], data: [{ name: "legacy-ok", command: "legacy-ok", path: "claude-skill:legacy-ok", backend: "claude", scope: "native" }],
  });
  const { h: legacyCtx } = await makeSkillCtx({ online: true });
  const callsBeforeLegacy = apiCalls.length;
  legacyCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, callsBeforeLegacy, "同目录旧版 context 键应平滑命中不穿网络");
  assert.deepEqual(Array.from(legacyCtx.skillCatalogMod.skillChoices, s => s.name), ["legacy-ok"]);

  store.clear();
  store.set(`skills:context:${legacyScope}`, {
    cwd: "E:/other-proj", loadedAt: Date.now(), epoch: "", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice",
    globalPaths: [], data: [{ name: "wrong-proj", command: "wrong-proj", path: "claude-skill:wrong-proj", backend: "claude", scope: "native" }],
  });
  const { h: mismatchCtx } = await makeSkillCtx({ online: true });
  const callsBeforeMismatch = apiCalls.length;
  mismatchCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(apiCalls.length, callsBeforeMismatch + 1, "旧版 context 键若 cwd 与当前项目不符必须拒绝复用并重新读取");

  // 7) 离线读磁盘未命中期间连接刚切回在线，hydrateSkillCatalogOnly 必须自动续热一次后台加载；侧边面板 syncPaneSkills 不污染主面板 skillChoices
  store.clear();
  let releaseOfflineDisk;
  const { h: transitionCtx } = await makeSkillCtx({ online: false });
  const origTransitionGet = transitionCtx.readCache.get;
  transitionCtx.readCache.get = async (...args) => {
    transitionCtx.readCache.get = origTransitionGet;
    return await new Promise(r => { releaseOfflineDisk = () => r(null); });
  };
  const callsBeforeTransition = apiCalls.length;
  transitionCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  // 磁盘读取在途期间连接恢复在线，并再次触发 syncBackendSkills（被 hydrating 去重）
  transitionCtx.stateMod.setConnected(true); transitionCtx.nav.onLine = true;
  transitionCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  assert.equal(apiCalls.length, callsBeforeTransition);
  releaseOfflineDisk();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls.length, callsBeforeTransition + 1, "离线读磁盘 miss 期间刚切回在线，结束后应自动续热一次后台加载");

  // 8) 刷新失效（refreshSkillCatalog）期间保留旧缓存不先清成 []，新回包到达后原子替换
  let releaseRefreshApi;
  const { h: refreshCtx } = await makeSkillCtx({ online: true });
  refreshCtx.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(Array.from(refreshCtx.skillCatalogMod.skillChoices, s => s.name), ["review"]);
  // 模拟 resetComposerOptions 把 skillScope 置空后再触发 refreshSkillCatalog
  refreshCtx.skillCatalogMod.setSkillScope("");
  const origApi = refreshCtx.getApi();
  refreshCtx.setApi(async (path, payload, id, sig, opts) => {
    apiCalls.push({ path, payload: { ...payload }, opts: opts || null });
    return await new Promise(r => {
      releaseRefreshApi = () => r({
        ok: true, backend: "claude", instanceId: payload.instanceId, cwd: "E:/proj-a",
        data: [{ name: "review-fresh", command: "review-fresh", path: "claude-skill:review-fresh", backend: "claude", scope: "native" }],
        nativeCapabilities: { compact: true, goal: true },
      });
    });
  });
  const refreshing = refreshCtx.skillsMod.refreshSkillCatalog({ reload: true });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(Array.from(refreshCtx.skillCatalogMod.skillChoices, s => s.name), ["review"], "强制刷新在途期间必须继续展示旧缓存，不能先清为 []");
  releaseRefreshApi();
  await refreshing;
  assert.deepEqual(Array.from(refreshCtx.skillCatalogMod.skillChoices, s => s.name), ["review-fresh"]);
  refreshCtx.setApi(origApi);

  // 9) 侧边可写面板 syncPaneSkills 独立写入 skillCatalogs，不覆写主面板当前 skillChoices
  const { h: paneCtx } = await makeSkillCtx({ online: true });
  const mainScope = "claude:claude:wsl:Ubuntu:alice:project:proj-a";
  paneCtx.skillCatalogMod.setSkillScope(mainScope);
  paneCtx.skillCatalogMod.setSkillChoices([{ name: "main-only", path: "claude-skill:main-only", command: "main-only", backend: "claude" }]);
  const callsBeforePane = apiCalls.length;
  paneCtx.skillsMod.syncPaneSkills("claude:claude:wsl:Ubuntu:alice:thread:claude-b1", { threadId: "claude-b1", backend: "claude", instanceId: "claude:wsl:Ubuntu:alice" });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(apiCalls.length, callsBeforePane + 1);
  assert.equal(apiCalls.at(-1).opts?.resourcePriority, "background");
  assert.deepEqual(Array.from(paneCtx.skillCatalogMod.skillChoices, s => s.name), ["main-only"], "侧边面板预热不得改写主面板 skillChoices");
  assert.equal(paneCtx.skillCatalogMod.skillCatalogUsable("claude:claude:wsl:Ubuntu:alice:thread:claude-b1"), true);
});


test("Skill 菜单冷加载防闪关与有缓存静默更新零占位，以及主面板/侧边面板预热接线契约", async () => {
  const h = await createClaudeSlashMenuHarness();
  h.stateMod.setConnected(true);
  // 1) 首次完全无可用缓存且输入 /rev：同步帧不提前关闭菜单并展示轻量“正在读取 Skill…”，异步回包后无缝切换为真实 Skill
  h.prompt.value = "/rev"; h.prompt.selectionStart = h.prompt.selectionEnd = 4;
  h.controller.updateSkillMenu();
  assert.equal(h.menu.hidden, false, "首次冷加载期间输入 /rev 不得提前关闭菜单");
  assert.equal(h.menu.children[0].children[0]?.textContent, "正在读取 Skill…");
  await new Promise(setImmediate);
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(h.response("review"));
  await new Promise(setImmediate);
  h.controller.onSkillsUpdated(h.skillContextMod.resolveSkillTargetContext().scope);
  assert.equal(h.menu.hidden, false);
  assert.equal(h.menu.children[0].fullText().includes("review"), true);
  assert.equal(h.menu.children[0].fullText().includes("正在读取 Skill…"), false);

  // 2) 已有可用缓存且正在后台强刷：绝不展示“正在读取 Skill…”，继续保留旧列表展示
  const active = h.skillContextMod.resolveSkillTargetContext();
  const pendingForce = h.skillsMod.loadSkillChoices(active.scope, active.payload, { force: true, background: true });
  await new Promise(setImmediate);
  assert.equal(h.calls.length, 2);
  h.prompt.value = "/"; h.prompt.selectionStart = h.prompt.selectionEnd = 1;
  h.controller.renderSkillMenu();
  const renderedTexts = h.menu.children[0].fullText();
  assert.equal(renderedTexts.includes("正在读取 Skill…"), false, "已有可用缓存后台静默刷新时绝不显示加载占位");
  assert.equal(renderedTexts.includes("review"), true, "后台强刷期间必须保留旧 Skill 列表");
  h.calls[1].resolve(h.response("review-v2"));
  await pendingForce;
  assert.deepEqual(Array.from(h.skillCatalogMod.skillChoices, s => s.name), ["review-v2"]);

  // 3) 源码接线契约：主面板 shell.js 调 syncBackendSkills，侧边可写面板 composer-view-model.js 调 syncPaneSkillCatalog
  const [shellSrc, sessionComposerSrc, sessionMenuCtrlSrc] = await Promise.all([
    readHarnessAsset("features/shell.js"),
    readHarnessAsset("features/composer/composer-view-model.js"),
    readHarnessAsset("features/composer/session-menu-controller.js"),
  ]);
  assert.match(shellSrc, /syncBackendModels\(\);\s*syncBackendSkills\(\{\s*syncFromComposer:\s*true\s*\}\);/);
  assert.match(sessionComposerSrc, /menuController\.syncPaneSkillCatalog\?\.\(\{\s*syncFromComposer:\s*true\s*\}\);/);
  assert.match(sessionMenuCtrlSrc, /function syncPaneSkillCatalog\(\{\s*syncFromComposer\s*=\s*false\s*\}\s*=\s*\{\}\)/);
});


test("Skill 缓存审查 R1 回归：能力补同步、慢盘防覆写、优先级提升、多实例防错猜、纯隔离后端持久化失效代次、盘符根目录与防卡死", async () => {
  const store = new Map();
  const promoted = [];
  const apiCalls = [];
  const settledNotifies = [];
  const session = { device: { id: "dev-r1", createdAtMs: 1700000000000 }, readOnly: false };
  const sidebarData = {
    recent: [{ id: "agy-t1", backend: "antigravity", instanceId: "antigravity:local", cwd: "C:\\" }],
    pinnedThreads: [],
    projects: [{ id: "proj-c", roots: ["c:/"], threads: [] }],
  };
  let forkSyncCalls = 0;
  let mainPaneMissing = false;
  let mainThread = null;
  const enabledInstances = [
    { id: "claude:local", backend: "claude", ready: true, installed: true },
    { id: "claude:wsl:Ubuntu:alice", backend: "claude", ready: true, installed: true },
    { id: "antigravity:local", backend: "antigravity", ready: true, installed: true },
  ];

  async function buildR1Ctx({ connected = true, globalEpoch = "", storeRef = store } = {}) {
    const h = await createSkillCatalogTestHarness({
      session,
      sidebar: sidebarData,
      store: storeRef,
      online: connected,
      initialSelectedId: null,
      initialCreating: true,
      initialThread: mainThread,
      initialCreationProject: "proj-c",
      initialCreationBackend: "antigravity",
      initialCreationInstanceId: "antigravity:local",
      randomEpoch: "epoch-r1-inv",
      useRealInstances: true,
      enabledInstances,
      appearance: { sessionInstances: { "claude:local": true, "claude:wsl:Ubuntu:alice": true, "antigravity:local": true }, sessionTypes: {} },
      activeBackendFn: vs => (vs.creating ? vs.creationBackend : (mainThread?.backend || (String(vs.selectedId || "").startsWith("claude-") ? "claude" : "antigravity"))),
      conversationBackendFn: v => v?.backend || (String(v?.id || "").startsWith("claude-") ? "claude" : "antigravity"),
      getMainPaneMissing: () => mainPaneMissing,
      notifyAllPanesSkillsUpdated: scope => settledNotifies.push(scope),
      notifySidePanesSkillsUpdated: scope => settledNotifies.push(`side:${scope}`),
      syncAntigravityForkCapability: (_inst, fork) => {
        if (!mainThread) return false;
        forkSyncCalls += 1;
        mainThread.capabilities = { ...(mainThread.capabilities || {}), forkThread: fork === true };
        return true;
      },
      promoteReadPriority: (req, prio) => {
        if (prio !== "background" && req.resourcePriority === "background") {
          req.resourcePriority = "foreground";
          promoted.push(prio);
        }
      },
      api: async (path, payload, _id, signal, opts) => {
        const entry = { path, payload: { ...payload }, opts: opts || null, aborted: false, deferred: deferred() };
        signal?.addEventListener?.("abort", () => {
          entry.aborted = true;
          entry.deferred.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
        apiCalls.push(entry);
        return await entry.deferred.promise;
      },
    });
    Object.defineProperty(h.viewState, "thread", {
      get: () => mainThread,
      set: v => { mainThread = v; },
      enumerable: true,
      configurable: true,
    });
    if (globalEpoch) h.skillCatalogMod.setGlobalSkillEpoch(globalEpoch);
    return h;
  }

  // 1) Bug 9: Windows 盘符根目录大小写统一
  const h = await buildR1Ctx();
  assert.equal(h.skillCatalogMod.skillCwdKey("C:\\"), "cwd:c:");
  assert.equal(h.skillCatalogMod.skillCwdKey("c:/"), "cwd:c:");
  assert.equal(
    h.skillCatalogMod.skillScopeKey("antigravity:antigravity:local:thread:agy-t1"),
    h.skillCatalogMod.skillScopeKey("antigravity:antigravity:local:project:proj-c"),
    "C:\\ 与 c:/ 应归一化为同一缓存键"
  );

  // 2) Bug 1: Antigravity 首次 applySkillCatalog 时 mainThread 尚未就绪，后续 thread 落位再调不得因去重早退永久跳过 fork 同步
  h.viewState.creating = false; h.viewState.selectedId = "agy-t1"; mainThread = null;
  const agyRecord = {
    cwd: "C:/", loadedAt: Date.now(), epoch: "", backend: "antigravity", instanceId: "antigravity:local",
    globalPaths: [], nativeCapabilities: { goal: true, fork: true },
    data: [{ name: "agy-cmd", command: "agy-cmd", path: "antigravity-skill:agy-cmd", backend: "antigravity", scope: "native" }],
  };
  const agyKey = h.skillCatalogMod.skillScopeKey("antigravity:antigravity:local:thread:agy-t1");
  h.skillCatalogMod.skillCatalogs.set(agyKey, agyRecord);
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  assert.equal(forkSyncCalls, 0);
  mainThread = { id: "agy-t1", backend: "antigravity", instanceId: "antigravity:local", cwd: "C:\\", capabilities: {} };
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  assert.equal(forkSyncCalls, 1, "thread 就绪后二次进入 applySkillCatalog 必须补同步 Antigravity fork 能力");
  assert.equal(mainThread.capabilities.forkThread, true);

  // 3) Bug 10: sideIdleReleased 或 threadMissing 态不得触发后台请求
  const beforeGuard = apiCalls.length;
  h.skillCatalogMod.skillCatalogs.clear();
  mainThread.sideIdleReleased = true;
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, beforeGuard, "sideIdleReleased 会话不得触发后台 Skill 预热");
  delete mainThread.sideIdleReleased;
  mainPaneMissing = true;
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, beforeGuard, "threadMissing 会话不得触发后台 Skill 预热");
  mainPaneMissing = false;

  // 4) Bug 7: 多实例 Claude 会话在 thread/summary 均无实例元数据时，不得错猜默认实例发起探测
  h.viewState.creating = false; h.viewState.selectedId = "claude-unknown-inst"; mainThread = null;
  assert.equal(h.instancesMod.threadInstanceConfirmed("claude-unknown-inst", "claude", null), false);
  const beforeUnknownInst = apiCalls.length;
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, beforeUnknownInst, "多实例未确认归属前不得盲目按默认实例发请求");

  // 5) Bug 6: 后台 P3 预热在途时，用户按 /（foreground）必须提升在途请求优先级
  h.viewState.creating = true; h.viewState.selectedId = null; h.viewState.creationBackend = "claude"; h.viewState.creationInstanceId = "claude:local";
  h.syncCreationState();
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, beforeUnknownInst + 1);
  assert.equal(apiCalls.at(-1).opts?.resourcePriority, "background");
  const fgScope = "claude:claude:local:project:proj-c";
  const fgLoad = h.skillsMod.loadSkillChoices(fgScope, { projectId: "proj-c", backend: "claude", instanceId: "claude:local" });
  assert.deepEqual(promoted, ["foreground"], "前景打开 / 菜单复用在途后台预热时必须提升优先级至 foreground");
  apiCalls.at(-1).deferred.resolve({
    ok: true, backend: "claude", instanceId: "claude:local", cwd: "c:/",
    data: [{ name: "review", command: "review", path: "claude-skill:review", backend: "claude", scope: "native" }],
    nativeCapabilities: { compact: true, goal: true },
  });
  await fgLoad;

  // 6) Bug 8: 纯 Claude 用户（globalSkillsLoadedAt === 0）调用 invalidateSkillCatalogs 必须落盘 epoch 并清 skillScopeAliases，重启后旧缓存判 stale 并在后台静默重刷
  h.skillCatalogMod.skillScopeAliases.set("stale-alias", "old-key");
  settledNotifies.length = 0;
  await h.skillsMod.refreshSkillCatalog({ reload: false });
  assert.equal(h.skillCatalogMod.skillScopeAliases.size, 0, "invalidateSkillCatalogs 必须清理 skillScopeAliases");
  assert.equal(store.get("skills:global")?.epoch, "epoch-r1-inv", "纯隔离后端失效也必须持久化 epoch");
  await new Promise(r => setTimeout(r, 10));
  assert.ok(settledNotifies.includes(""), "reload:false 失效必须广播空作用域通知以解除打开菜单的读取态卡死");

  const coldAfterInv = await buildR1Ctx({ connected: true, globalEpoch: "" });
  coldAfterInv.viewState.creating = true; coldAfterInv.viewState.creationBackend = "claude"; coldAfterInv.viewState.creationInstanceId = "claude:local";
  coldAfterInv.syncCreationState();
  const beforeColdInv = apiCalls.length;
  coldAfterInv.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(Array.from(coldAfterInv.skillCatalogMod.skillChoices, s => s.name), ["review"], "重启后仍先展示旧缓存不闪空");
  assert.equal(apiCalls.length, beforeColdInv + 1, "恢复失效 epoch 后应识别旧磁盘缓存为 stale 并后台静默重刷");
  assert.equal(apiCalls.at(-1).payload.forceReload, true);
  apiCalls.at(-1).deferred.resolve({
    ok: true, backend: "claude", instanceId: "claude:local", cwd: "c:/",
    data: [{ name: "review-new", command: "review-new", path: "claude-skill:review-new", backend: "claude", scope: "native" }],
    nativeCapabilities: { compact: true, goal: true },
  });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(Array.from(coldAfterInv.skillCatalogMod.skillChoices, s => s.name), ["review-new"]);

  // 7) Bug 5: 慢速读盘返回旧记录不得覆写内存中已拉回的更新鲜网络目录
  const freshLoadedAt = Date.now();
  const slowStore = new Map();
  let releaseSlowDisk;
  const freshCtx = await buildR1Ctx({ connected: true, storeRef: slowStore });
  freshCtx.viewState.creating = true; freshCtx.viewState.creationBackend = "claude"; freshCtx.viewState.creationInstanceId = "claude:local";
  freshCtx.syncCreationState();
  const keyC = freshCtx.skillCatalogMod.skillScopeKey("claude:claude:local:project:proj-c");
  freshCtx.readCache.get = async (_o, kind, id) => {
    if (kind === "skills" && id === keyC) {
      return await new Promise(r => {
        releaseSlowDisk = () => r({
          cwd: "c:/", loadedAt: freshLoadedAt - 60_000, epoch: "", backend: "claude", instanceId: "claude:local",
          globalPaths: [], data: [{ name: "old-disk", command: "old-disk", path: "claude-skill:old-disk", backend: "claude", scope: "native" }],
        });
      });
    }
    return null;
  };
  const paneHydrate = freshCtx.skillsMod.loadPaneSkillChoices("claude:claude:local:project:proj-c", { projectId: "proj-c", backend: "claude", instanceId: "claude:local" });
  // 读盘尚未返回时，内存已写入更新鲜的网络结果
  freshCtx.skillCatalogMod.skillCatalogs.set(keyC, {
    cwd: "c:/", loadedAt: freshLoadedAt, epoch: "", backend: "claude", instanceId: "claude:local",
    globalPaths: [], data: [{ name: "fresh-net", command: "fresh-net", path: "claude-skill:fresh-net", backend: "claude", scope: "native" }],
  });
  releaseSlowDisk();
  await paneHydrate;
  assert.equal(freshCtx.skillCatalogMod.skillCatalogs.get(keyC).data[0].name, "fresh-net", "慢盘旧缓存绝不得覆盖内存中更新鲜的网络目录");

  // 8) Bug 4: refreshCachedCatalogs 遵守退避、断连与只读守卫，不再绕过退避重发
  const backoffCtx = await buildR1Ctx({ connected: true });
  backoffCtx.viewState.creating = true; backoffCtx.viewState.creationBackend = "codex"; backoffCtx.viewState.creationInstanceId = "codex:local";
  backoffCtx.syncCreationState();
  backoffCtx.skillCatalogMod.setGlobalSkillsLoadedAt(Date.now());
  const codexKey = backoffCtx.skillCatalogMod.skillScopeKey("project:proj-c");
  backoffCtx.skillCatalogMod.skillCatalogRetryAt.set(codexKey, Date.now() + 120_000);
  const beforeBackoff = apiCalls.length;
  backoffCtx.skillsMod.refreshCachedCatalogs();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, beforeBackoff, "refreshCachedCatalogs 必须遵守 skillCatalogRetryAt 退避，不得绕过重发");

  // 9) Bug 2 & Bug 3 源码契约：侧边面板 onSkillsUpdated 先同步 + 菜单，经显式状态机被动重绘保护错误态并支持全局失效自动续拉
  const menuSrc = await readHarnessAsset("features/composer/session-menu-controller.js");
  assert.match(menuSrc, /onSkillsUpdated:\s*\(scope = ""\) => \{[\s\S]*?syncAddMenuOptions\(\);[\s\S]*?if \(isSlashContextBlocked\(\) \|\| document\.activeElement !== prompt\)/);
  assert.match(menuSrc, /deriveSlashMenuViewState\(prevState,/);
  assert.match(menuSrc, /renderSessionSkillMenu\("",\s*\{\s*\.\.\.active,\s*reason:\s*"passive"\s*\}\)/);
  assert.match(menuSrc, /if \(!scope && active\.query && targetScope && !skillCatalogUsable\(targetScope\)/);
});


test("Skill 缓存审查 R2 回归：复用在途防AbortError与误杀侧边、错误态防updateComposer擦除、Codex强刷清僵尸全局项、cwd补齐退避对齐与AGY旧缓存补探", async () => {
  const store = new Map();
  const apiCalls = [];
  const session = { device: { id: "dev-r2", createdAtMs: 1700000000000 }, readOnly: false };
  const sidebarData = {
    recent: [
      { id: "t-same-1", backend: "codex", cwd: "E:/repo-shared" },
      { id: "t-same-2", backend: "codex", cwd: "E:/repo-shared" },
      { id: "t-other", backend: "codex", cwd: "E:/repo-other" },
      { id: "t-late-cwd", backend: "codex", cwd: "" },
    ],
    pinnedThreads: [],
    projects: [{ id: "proj-agy", roots: ["E:/agy-proj"], threads: [] }],
  };
  let mainThread = null;
  let agyEnabled = true;

  async function buildR2Ctx() {
    const h = await createSkillCatalogTestHarness({
      session,
      sidebar: sidebarData,
      store,
      online: true,
      initialSelectedId: "t-same-1",
      initialCreating: false,
      initialThread: mainThread,
      initialCreationProject: "proj-agy",
      initialCreationBackend: "codex",
      initialCreationInstanceId: "codex:local",
      randomEpoch: "epoch-r2",
      activeBackendFn: vs => (vs.creating ? vs.creationBackend : (mainThread?.backend || "codex")),
      activeInstanceIdFn: vs => (vs.creating ? vs.creationInstanceId : (mainThread?.instanceId || "codex:local")),
      sessionInstanceEnabled: id => (id === "antigravity:local" ? agyEnabled : true),
      threadInstanceConfirmed: () => true,
      api: async (path, payload, _id, signal, opts) => {
        const entry = { path, payload: { ...payload }, opts: opts || null, aborted: false, deferred: deferred() };
        signal?.addEventListener?.("abort", () => {
          entry.aborted = true;
          entry.deferred.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
        apiCalls.push(entry);
        return await entry.deferred.promise;
      },
    });
    Object.defineProperty(h.viewState, "thread", {
      get: () => mainThread,
      set: v => { mainThread = v; },
      enumerable: true,
      configurable: true,
    });
    return h;
  }

  // 1) Bug R2-1 路径 A：主面板与侧边面板复用同目录在途请求，主面板切往另一项目不得误杀侧边共享请求
  const h = await buildR2Ctx();
  const mainLoad = h.skillsMod.loadSkillChoices("thread:t-same-1", { threadId: "t-same-1" });
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, 1);
  const sideLoad = h.skillsMod.loadPaneSkillChoices("thread:t-same-2", { threadId: "t-same-2" });
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, 1, "同 cwd 侧边面板应复用主面板在途请求");
  h.viewState.selectedId = "t-other";
  const otherLoad = h.skillsMod.loadSkillChoices("thread:t-other", { threadId: "t-other" });
  await new Promise(setImmediate);
  assert.equal(apiCalls[0].aborted, false, "已被侧边面板复用的请求在主面板切走时不得被误 abort");
  apiCalls[0].deferred.resolve({
    ok: true, cwd: "E:/repo-shared",
    data: [{ name: "global-old", path: "C:/g/old/SKILL.md", scope: "user" }, { name: "global-keep", path: "C:/g/keep/SKILL.md", scope: "user" }],
  });
  apiCalls[1].deferred.resolve({
    ok: true, cwd: "E:/repo-other",
    data: [{ name: "global-old", path: "C:/g/old/SKILL.md", scope: "user" }, { name: "global-keep", path: "C:/g/keep/SKILL.md", scope: "user" }],
  });
  const [sideRec] = await Promise.all([sideLoad, mainLoad, otherLoad]);
  assert.ok(sideRec, "侧边面板应完整收到共享目录结果");

  // 2) Bug R2-1 路径 B：侧边面板复用在途非强刷请求时被 force:true 替换，不得抛 AbortError 而应跟随 replacedBy 拿到新结果
  store.clear();
  h.skillCatalogMod.skillCatalogs.clear();
  const bgReq = h.skillsMod.loadPaneSkillChoices("thread:t-same-1", { threadId: "t-same-1" }, { background: true });
  await new Promise(setImmediate);
  const idxBeforeReplace = apiCalls.length - 1;
  const followerReq = h.skillsMod.loadPaneSkillChoices("thread:t-same-2", { threadId: "t-same-2" });
  const forcedReq = h.skillsMod.loadPaneSkillChoices("thread:t-same-1", { threadId: "t-same-1" }, { force: true });
  await new Promise(setImmediate);
  assert.equal(apiCalls[idxBeforeReplace].aborted, true);
  apiCalls.at(-1).deferred.resolve({
    ok: true, cwd: "E:/repo-shared",
    data: [{ name: "global-keep", path: "C:/g/keep/SKILL.md", scope: "user" }, { name: "repo-v2", path: "E:/repo-shared/SKILL.md", scope: "repo" }],
  });
  const [followerRec, forcedRec] = await Promise.all([followerReq, forcedReq, bgReq]);
  assert.equal(followerRec?.data?.[0]?.name, "repo-v2", "复用方被强刷替换后不得泄漏 AbortError，须跟随 replacedBy 拿到最新目录");
  assert.equal(forcedRec?.data?.[0]?.name, "repo-v2");

  // 3) Bug R2-3：强刷/失效后 Codex 全局 Skill 必须以最新返回为权威，清除已删除的 global-old
  assert.deepEqual(Array.from(h.skillCatalogMod.globalSkillChoices, s => s.name), ["global-keep"], "强刷/失效后已删除的旧全局 Skill 不得僵尸残留");

  // 4) Bug R2-4：请求以 context: 键发起期间 cwd 补齐，失败后退避必须同步落到最新 cwd: 键
  h.viewState.selectedId = "t-late-cwd"; mainThread = { id: "t-late-cwd", backend: "codex", cwd: "" };
  const lateFail = h.skillsMod.loadSkillChoices("thread:t-late-cwd", { threadId: "t-late-cwd" });
  await new Promise(setImmediate);
  const lateCallIdx = apiCalls.length - 1;
  mainThread.cwd = "E:/repo-late";
  apiCalls[lateCallIdx].deferred.reject(new Error("read failed"));
  await assert.rejects(lateFail, /read failed/);
  const lateCwdKey = h.skillCatalogMod.skillScopeKey("thread:t-late-cwd");
  assert.equal(lateCwdKey, "cwd:e:/repo-late");
  assert.ok((h.skillCatalogMod.skillCatalogRetryAt.get(lateCwdKey) || 0) > Date.now(), "cwd 在途补齐后失败退避必须写入最新 cwd 键");
  const callsBeforeLateSync = apiCalls.length;
  h.skillsMod.syncBackendSkills({ syncFromComposer: true });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(apiCalls.length, callsBeforeLateSync, "最新 cwd 键退避生效，后台 syncBackendSkills 不得立即重发");

  // 5) Bug R2-5：ensureAntigravityCommandCatalog 尊重停用/隐藏门禁，且对缺 fork 的旧缓存先应用再后台强刷补齐
  h.viewState.creating = true; h.viewState.selectedId = null; h.viewState.creationBackend = "antigravity"; h.viewState.creationInstanceId = "antigravity:local";
  h.syncCreationState();
  agyEnabled = false;
  const callsBeforeDisabled = apiCalls.length;
  h.skillsMod.ensureAntigravityCommandCatalog();
  assert.equal(apiCalls.length, callsBeforeDisabled, "停用的 Antigravity 实例不得由 ensureAntigravityCommandCatalog 触发探测");
  agyEnabled = true;
  const agyScope = "antigravity:antigravity:local:project:proj-agy";
  const agyKey = h.skillCatalogMod.skillScopeKey(agyScope);
  h.skillCatalogMod.skillCatalogs.set(agyKey, {
    cwd: "E:/agy-proj", loadedAt: Date.now(), epoch: "epoch-r2", backend: "antigravity", instanceId: "antigravity:local",
    globalPaths: [], nativeCapabilities: { goal: true },
    data: [{ name: "old-agy", command: "old-agy", path: "antigravity-skill:old-agy", backend: "antigravity", scope: "native" }],
  });
  h.skillsMod.ensureAntigravityCommandCatalog();
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, callsBeforeDisabled + 1, "缺少 fork 字段的旧 Antigravity 缓存应在后台强刷补齐");
  assert.equal(apiCalls.at(-1).payload.forceReload, true);
  assert.equal(apiCalls.at(-1).opts?.resourcePriority, "background");
  apiCalls.at(-1).deferred.resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/agy-proj",
    data: [{ name: "old-agy", command: "old-agy", path: "antigravity-skill:old-agy", backend: "antigravity", scope: "native" }],
    nativeCapabilities: { goal: true, fork: true, compact: true },
  });
  await new Promise(setImmediate);

  // 6) Bug R2-2：错误态菜单在被动 reason:"passive" 重绘时不被擦除/关闭，且 closeSessionSkillMenu 重置状态并清理 dataset.state
  const mh = await createClaudeSlashMenuHarness();
  mh.prompt.value = "/rev"; mh.prompt.selectionStart = mh.prompt.selectionEnd = 4;
  mh.controller.renderSkillMenu("读取 Skill 列表失败");
  assert.equal(mh.menu.hidden, false);
  assert.equal(mh.menu.dataset.state, "error");
  mh.controller.renderSkillMenu("", { reason: "passive" });
  assert.equal(mh.menu.hidden, false, "updateComposer 触发的被动重绘不得关闭已展示的错误提示");
  assert.equal(mh.menu.dataset.state, "error");
  assert.equal(mh.menu.children[0].children[0]?.textContent, "读取 Skill 列表失败");
  mh.controller.closeSkillMenu();
  assert.equal(mh.menu.dataset.state, undefined, "关闭菜单后必须清理 dataset.state");
  assert.match(await readHarnessAsset("features/composer/composer-view-model.js"), /renderSkillMenu\("",\s*\{\s*reason:\s*"passive"\s*\}\)/);
});


test("Skill 缓存审查 R3 回归：强刷替换继承paneScope防误杀、AGY旧服务端缺fork不反复强刷、错误态方向键保留错误与主面板实例摘要对齐", async () => {
  const store = new Map();
  const apiCalls = [];
  const session = { device: { id: "dev-r3", createdAtMs: 1700000000000 }, readOnly: false };
  const sidebarData = {
    recent: [
      { id: "r3-same-1", backend: "codex", cwd: "E:/r3-shared" },
      { id: "r3-same-2", backend: "codex", cwd: "E:/r3-shared" },
      { id: "r3-other", backend: "codex", cwd: "E:/r3-other" },
    ],
    pinnedThreads: [],
    projects: [{ id: "proj-agy-old", roots: ["E:/agy-old"], threads: [] }],
  };
  const h = await createSkillCatalogTestHarness({
    session,
    sidebar: sidebarData,
    store,
    online: true,
    initialSelectedId: "r3-same-1",
    initialCreating: false,
    initialThread: null,
    initialCreationProject: "proj-agy-old",
    initialCreationBackend: "codex",
    initialCreationInstanceId: "codex:local",
    randomEpoch: "epoch-r3",
    activeBackendFn: vs => (vs.creating ? vs.creationBackend : "codex"),
    activeInstanceIdFn: vs => (vs.creating ? vs.creationInstanceId : "codex:local"),
    api: async (path, payload, _id, signal, opts) => {
      const entry = { path, payload: { ...payload }, opts: opts || null, aborted: false, deferred: deferred() };
      signal?.addEventListener?.("abort", () => {
        entry.aborted = true;
        entry.deferred.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
      apiCalls.push(entry);
      return await entry.deferred.promise;
    },
  });

  // 1) Bug R3-2: 主面板 reqA 被侧边面板复用后，再被主面板 force:true 替换为 reqB，reqB 须继承 paneScope，主面板切往他处不得误杀 reqB
  const mainA = h.skillsMod.loadSkillChoices("thread:r3-same-1", { threadId: "r3-same-1" });
  await new Promise(setImmediate);
  const sideFollow = h.skillsMod.loadPaneSkillChoices("thread:r3-same-2", { threadId: "r3-same-2" });
  await new Promise(setImmediate);
  const mainForceB = h.skillsMod.loadSkillChoices("thread:r3-same-1", { threadId: "r3-same-1" }, { force: true });
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[0].aborted, true);
  // 主面板切往另一项目
  h.viewState.selectedId = "r3-other";
  const mainOther = h.skillsMod.loadSkillChoices("thread:r3-other", { threadId: "r3-other" });
  await new Promise(setImmediate);
  assert.equal(apiCalls[1].aborted, false, "强刷替换后的 reqB 必须继承 replacedRequest.paneScope，主面板切走不得误杀侧边共享请求");
  apiCalls[1].deferred.resolve({ ok: true, cwd: "E:/r3-shared", data: [{ name: "shared-ok", path: "E:/r3-shared/SKILL.md", scope: "repo" }] });
  apiCalls[2].deferred.resolve({ ok: true, cwd: "E:/r3-other", data: [{ name: "other-ok", path: "E:/r3-other/SKILL.md", scope: "repo" }] });
  const [sideResult] = await Promise.all([sideFollow, mainA, mainForceB, mainOther]);
  assert.equal(sideResult?.data?.[0]?.name, "shared-ok");

  // 2) Bug R3-3: Antigravity 旧服务端成功返回但仍不含 fork 字段时，记录 forkProbed:true，后续点击 + 或切会话不再反复强刷
  h.viewState.creating = true; h.viewState.selectedId = null; h.viewState.creationBackend = "antigravity"; h.viewState.creationInstanceId = "antigravity:local";
  h.syncCreationState();
  const agyScope = "antigravity:antigravity:local:project:proj-agy-old";
  const agyKey = h.skillCatalogMod.skillScopeKey(agyScope);
  h.skillCatalogMod.skillCatalogs.set(agyKey, {
    cwd: "E:/agy-old", loadedAt: Date.now(), epoch: "", backend: "antigravity", instanceId: "antigravity:local",
    globalPaths: [], nativeCapabilities: { goal: true },
    data: [{ name: "old-cmd", command: "old-cmd", path: "antigravity-skill:old-cmd", backend: "antigravity", scope: "native" }],
  });
  const beforeProbe = apiCalls.length;
  h.skillsMod.ensureAntigravityCommandCatalog({ interactive: true });
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, beforeProbe + 1, "缺 fork 的旧缓存首次应触发补探");
  apiCalls.at(-1).deferred.resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/agy-old",
    data: [{ name: "old-cmd", command: "old-cmd", path: "antigravity-skill:old-cmd", backend: "antigravity", scope: "native" }],
    nativeCapabilities: { goal: true }, // 模拟旧服务端不返回 fork
  });
  await new Promise(setImmediate);
  assert.equal(h.skillCatalogMod.skillCatalogs.get(agyKey)?.forkProbed, true);
  h.skillsMod.ensureAntigravityCommandCatalog({ interactive: true });
  h.skillsMod.ensureAntigravityCommandCatalog();
  await new Promise(setImmediate);
  assert.equal(apiCalls.length, beforeProbe + 1, "已探测过的旧服务端响应标记 forkProbed:true，不得每次点击 + 反复强刷");

  // 3) Bug R3-4: 错误态菜单按方向键切换底部内置命令高亮时由显式状态机保留顶部错误提示，关闭后重置并清理 dataset.state
  const mh = await createClaudeSlashMenuHarness();
  const optionNodes = () => mh.menu.querySelectorAll(".skill-option");
  const selectedOptionIndex = () => optionNodes().findIndex(n => n.getAttribute("aria-selected") === "true");
  mh.prompt.value = "/"; mh.prompt.selectionStart = mh.prompt.selectionEnd = 1;
  mh.controller.renderSkillMenu("自定义 Skill 读取失败");
  assert.equal(mh.menu.dataset.state, "error");
  assert.equal(mh.menu.dataset.errorMessage, undefined, "错误文案不再写入 DOM dataset.errorMessage");
  // 新建页底部命令首项“压缩”为禁用态，初始高亮自动落在首个可用命令（目标，idx=1），按 ArrowDown 移至下一可用命令（提示词优化，idx=2）
  const enabledIndexes = optionNodes().map((n, idx) => (n.disabled ? -1 : idx)).filter(idx => idx >= 0);
  assert.ok(enabledIndexes.length >= 2, "底部内置命令应至少包含 2 个可用项以便方向键切换");
  assert.equal(selectedOptionIndex(), enabledIndexes[0]);
  assert.equal(mh.prompt.getAttribute("aria-activedescendant"), `skill-menu-opt-${enabledIndexes[0]}`);
  mh.controller.handleSlashKeydown({ key: "ArrowDown", preventDefault() {} });
  assert.equal(selectedOptionIndex(), enabledIndexes[1], "方向键应正常移动底部命令高亮");
  assert.equal(mh.prompt.getAttribute("aria-activedescendant"), `skill-menu-opt-${enabledIndexes[1]}`);
  assert.equal(mh.menu.dataset.state, "error", "按方向键切换命令高亮不得清除错误状态");
  assert.equal(mh.menu.children[0].children[0]?.textContent, "自定义 Skill 读取失败");
  mh.controller.closeSkillMenu();
  assert.equal(mh.menu.dataset.state, undefined, "关闭菜单后必须清理 dataset.state");
  mh.controller.renderSkillMenu("", { reason: "passive" });
  assert.equal(mh.menu.dataset.state, undefined, "关闭后再重绘不得残留上次关闭前的旧错误文案");

  // 4) Bug R3-1 源码契约：主面板 activePaneInstanceId 优先走 activeInstanceId()，避免 thread 未加载前错猜默认实例
  assert.match(
    await readHarnessAsset("features/composer/session-composer.js"),
    /const activePaneInstanceId = \(\) => \{\s*if \(!fixedThread \|\| isCreating\(\)\) return activeInstanceId\(\);/
  );
});
