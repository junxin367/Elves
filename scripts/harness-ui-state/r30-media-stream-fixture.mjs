// ARCH-R30 第 1 波跨文件共享测试夹具：收口 14/15/16 与 file-mentions 共用的内存 DOM、全局环境、
// 设置页/Shell/文件列表/编辑绑定边界组装，全部经 modules.mjs 显式声明依赖，禁止出现 .js 键内联模拟。
// 注意：不在顶层静态导入未普遍用到的 assets/harness 业务模块，避免向单文件 V8 覆盖率统计注入无关分母。
import { createMemoryStorage } from "./fixtures.mjs";
import { testNode } from "./element.mjs";
import { createPopupMock, mockModules, stub } from "./modules.mjs";
import { mergeClassList, normalizeSize, setAttr } from "../../assets/harness/ui/dom.js";

const noop = () => {};
const asyncNoop = async () => {};

// 仅在调用方确实需要继承真实模块全部具名导出时按需动态加载，避免跨用例污染 V8 覆盖率分母。
export async function realModuleWith(relPath, overrides = {}) {
  const real = await import(`../../assets/harness/${relPath}`);
  return { ...real, ...overrides };
}

export function createNoopObserverClass() {
  return class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

export function createCustomEventClass() {
  return class {
    constructor(type, options) {
      this.type = type;
      this.detail = options?.detail;
    }
  };
}

export function createUnrefSetTimeout(nativeSetTimeout = globalThis.setTimeout) {
  return (fn, ms) => {
    const timer = nativeSetTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  };
}

export function createMiniDom({
  matchMediaMatches = true,
  origin = "http://127.0.0.1:45223/",
  computedStyleValue = "#ffffff",
  rect = { left: 0, top: 0, right: 200, bottom: 120, width: 200, height: 120 },
  defaultClientHeight = 200,
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const addMap = (m, t, fn) => {
    if (!m.has(t)) m.set(t, new Set());
    m.get(t).add(fn);
  };
  const remMap = (m, t, fn) => {
    m.get(t)?.delete(fn);
  };
  const fireMap = (m, t, ev) => {
    for (const fn of [...(m.get(t) || [])]) fn(ev);
  };
  const toCamel = k => k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

  const matchesPart = (el, sel) => {
    if (!sel || !el) return false;
    if (sel.includes(":not(:disabled)") && el.disabled) return false;
    const notAttrMatches = [...sel.matchAll(/:not\(\[([^\]=]+)=([^\]]+)\]\)/g)];
    for (const [, k, rawV] of notAttrMatches) {
      const v = rawV.replace(/^"|"$/g, "");
      const actual = k.startsWith("data-") ? (el.dataset?.[toCamel(k)] ?? el.getAttribute(k)) : el.getAttribute(k);
      if (String(actual) === v) return false;
    }
    const stripped = sel.replace(/:not\([^)]+\)/g, "");
    if (stripped.startsWith("#") && !stripped.includes("[") && !stripped.includes(".")) return el.id === stripped.slice(1);
    const idMatch = stripped.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch && el.id !== idMatch[1]) return false;
    const tagMatch = stripped.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch && el.tag !== tagMatch[1].toLowerCase()) return false;
    const classTokens = [...stripped.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
    if (classTokens.length && !classTokens.every(c => el.classList.contains(c))) return false;
    const attrMatches = [...stripped.matchAll(/\[([^\]=]+)(?:="?([^"\]]*)"?)?\]/g)];
    for (const [, k, v] of attrMatches) {
      let actual;
      if (k === "open") actual = el.open ? "" : el.getAttribute("open");
      else if (k === "hidden") actual = el.hidden ? "" : el.getAttribute("hidden");
      else if (k === "inert") actual = el.inert ? "" : el.getAttribute("inert");
      else if (k.startsWith("data-")) actual = el.dataset?.[toCamel(k)] ?? el.getAttribute(k);
      else actual = el.getAttribute(k);
      if (v === undefined) {
        if (actual == null) return false;
      } else if (String(actual) !== v) return false;
    }
    return Boolean(idMatch || tagMatch || classTokens.length || attrMatches.length || notAttrMatches.length);
  };
  const matchesSel = (el, sel) =>
    String(sel || "")
      .split(",")
      .some(p => matchesPart(el, p.trim()));

  const makeEl = (tag, className = "", text = null) => {
    const attrs = new Map();
    const listeners = new Map();
    const styleMap = new Map();
    const children = [];
    const el = {
      tag: String(tag || "div").toLowerCase(),
      tagName: String(tag || "div").toUpperCase(),
      nodeType: 1,
      id: "",
      className: className || "",
      _ownText: text == null ? "" : String(text),
      _innerHTML: "",
      children,
      dataset: {},
      style: {
        setProperty(k, v) {
          styleMap.set(k, String(v));
          this[k] = String(v);
        },
        getPropertyValue(k) {
          return styleMap.get(k) || this[k] || "";
        },
        removeProperty(k) {
          styleMap.delete(k);
          delete this[k];
        },
      },
      disabled: false,
      hidden: false,
      inert: false,
      open: false,
      checked: false,
      type: "",
      isConnected: true,
      tabIndex: 0,
      value: "",
      src: "",
      alt: "",
      readyState: 0,
      currentTime: 0,
      duration: 0,
      paused: true,
      ended: false,
      scrollTop: 0,
      scrollHeight: defaultClientHeight,
      clientHeight: defaultClientHeight,
      offsetWidth: rect.width,
      offsetHeight: rect.height,
      parentElement: null,
      parentNode: null,
      focusCalls: 0,
      classList: {
        contains: n => el.className.split(/\s+/).includes(n),
        add: (...names) => {
          el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...names.filter(Boolean)])].join(" ");
        },
        remove: (...names) => {
          const d = new Set(names);
          el.className = el.className
            .split(/\s+/)
            .filter(n => n && !d.has(n))
            .join(" ");
        },
        toggle: (n, f) => {
          const on = f === undefined ? !el.classList.contains(n) : !!f;
          on ? el.classList.add(n) : el.classList.remove(n);
          return on;
        },
      },
      get childNodes() {
        return el.children;
      },
      get textContent() {
        return el._ownText + el.children.map(c => c.textContent ?? "").join("");
      },
      set textContent(v) {
        el._ownText = String(v ?? "");
        el.children.length = 0;
      },
      get innerHTML() {
        return el._innerHTML;
      },
      set innerHTML(v) {
        el._innerHTML = String(v ?? "");
      },
      set title(v) {
        if (v) attrs.set("title", String(v));
        else attrs.delete("title");
      },
      get title() {
        return attrs.get("title") || "";
      },
      get firstChild() {
        return el.children[0] || null;
      },
      get firstElementChild() {
        return el.children[0] || null;
      },
      get lastElementChild() {
        return el.children.at(-1) || null;
      },
      get nextSibling() {
        const siblings = el.parentElement?.children;
        if (!siblings) return null;
        const idx = siblings.indexOf(el);
        return idx >= 0 ? siblings[idx + 1] || null : null;
      },
      setAttribute(k, v) {
        const s = String(v);
        attrs.set(k, s);
        if (k === "id") el.id = s;
        if (k === "class") el.className = s;
        if (k === "open") el.open = true;
        if (k === "src") el.src = s;
        if (k.startsWith("data-")) el.dataset[toCamel(k)] = s;
      },
      getAttribute(k) {
        if (k === "src" && !attrs.has("src") && el.src) return el.src;
        if (k === "id" && !attrs.has("id") && el.id) return el.id;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return k === "open" ? el.open || attrs.has("open") : attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === "open") el.open = false;
        if (k === "src") el.src = "";
      },
      append(...nodes) {
        for (const c of nodes) {
          if (c == null || typeof c === "boolean") continue;
          if (typeof c === "string" || typeof c === "number") {
            el._ownText += String(c);
            continue;
          }
          if (c.parentElement) c.parentElement.removeChild?.(c);
          c.parentElement = el;
          c.parentNode = el;
          children.push(c);
        }
      },
      prepend(...nodes) {
        const items = nodes.filter(c => c != null && typeof c === "object");
        for (const c of items) {
          if (c.parentElement) c.parentElement.removeChild?.(c);
          c.parentElement = el;
          c.parentNode = el;
        }
        children.unshift(...items);
      },
      appendChild(c) {
        el.append(c);
        return c;
      },
      insertBefore(c, ref) {
        if (!c) return c;
        if (c.parentElement) c.parentElement.removeChild?.(c);
        c.parentElement = el;
        c.parentNode = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, c);
        else children.push(c);
        return c;
      },
      removeChild(c) {
        const idx = children.indexOf(c);
        if (idx >= 0) {
          children.splice(idx, 1);
          c.parentElement = null;
          c.parentNode = null;
        }
        return c;
      },
      before(...nodes) {
        if (el.parentElement) for (const c of nodes) if (c != null && typeof c === "object") el.parentElement.insertBefore(c, el);
      },
      after(...nodes) {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        const ref = idx >= 0 ? el.parentElement.children[idx + 1] || null : null;
        for (const c of nodes) if (c != null && typeof c === "object") el.parentElement.insertBefore(c, ref);
      },
      replaceChildren(...nodes) {
        for (const c of children) {
          c.parentElement = null;
          c.parentNode = null;
        }
        children.length = 0;
        el._ownText = "";
        el.append(...nodes);
      },
      replaceWith(...nodes) {
        el.before(...nodes);
        el.remove();
      },
      remove() {
        el.parentElement?.removeChild?.(el);
      },
      contains(target) {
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
          if (matchesSel(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of n.children || []) {
            if (matchesSel(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      addEventListener(type, fn) {
        addMap(listeners, type, fn);
      },
      removeEventListener(type, fn) {
        remMap(listeners, type, fn);
      },
      dispatchEvent(ev) {
        const event = typeof ev === "string" ? { type: ev } : { ...ev };
        event.target ??= el;
        event.currentTarget = el;
        event.preventDefault ??= noop;
        event.stopPropagation ??= noop;
        fireMap(listeners, event.type, event);
        if (event.type === "click" && typeof el.onclick === "function") el.onclick(event);
        return !event.defaultPrevented;
      },
      focus() {
        el.focusCalls += 1;
        document.activeElement = el;
      },
      blur() {
        if (document.activeElement === el) document.activeElement = null;
      },
      click() {
        el.dispatchEvent({ type: "click" });
      },
      showModal() {
        el.open = true;
        attrs.set("open", "");
      },
      close() {
        if (!el.open) return;
        el.open = false;
        attrs.delete("open");
        if (typeof el.onclose === "function") el.onclose();
        el.dispatchEvent({ type: "close" });
      },
      play() {
        el.paused = false;
        return Promise.resolve();
      },
      pause() {
        el.paused = true;
      },
      load: noop,
      decode: asyncNoop,
      scrollIntoView: noop,
      getBoundingClientRect: () => ({ ...rect }),
    };
    if (el.tag === "canvas") {
      el.getContext = () => ({ font: "", measureText: t => ({ width: String(t || "").length * 8 }) });
    }
    return el;
  };

  const body = makeEl("body");
  const documentElement = makeEl("html");
  documentElement.append(body);
  const document = {
    body,
    documentElement,
    activeElement: null,
    hidden: false,
    title: "",
    createElement: tag => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    createDocumentFragment: () => makeEl("fragment"),
    getElementById: id => body.querySelector(`#${id}`),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: (t, fn) => addMap(docListeners, t, fn),
    removeEventListener: (t, fn) => remMap(docListeners, t, fn),
    dispatchEvent: ev => {
      fireMap(docListeners, ev.type, ev);
      return true;
    },
  };
  const window = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: null,
    location: new URL(origin),
    history: {
      state: {},
      pushState(s) {
        this.state = s;
      },
      replaceState(s) {
        this.state = s;
      },
      back: noop,
    },
    matchMedia: () => ({ matches: matchMediaMatches, addEventListener: noop, removeEventListener: noop }),
    getSelection: () => ({ isCollapsed: true }),
    getComputedStyle: () => ({ getPropertyValue: () => computedStyleValue, fontSize: "14px", fontFamily: "sans-serif" }),
    requestAnimationFrame: cb => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame: noop,
    addEventListener: (t, fn) => addMap(winListeners, t, fn),
    removeEventListener: (t, fn) => remMap(winListeners, t, fn),
    dispatchEvent: ev => {
      fireMap(winListeners, ev.type, ev);
      return true;
    },
  };
  return { makeEl, document, window };
}

export function createMiniDomGlobals(dom, extra = {}) {
  const Observer = createNoopObserverClass();
  return {
    document: dom.document,
    window: dom.window,
    location: dom.window.location,
    history: dom.window.history,
    matchMedia: dom.window.matchMedia,
    getComputedStyle: dom.window.getComputedStyle,
    requestAnimationFrame: dom.window.requestAnimationFrame,
    cancelAnimationFrame: dom.window.cancelAnimationFrame,
    ResizeObserver: Observer,
    MutationObserver: Observer,
    CustomEvent: createCustomEventClass(),
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    ...extra,
  };
}

export function createWindowGlobals(document, { origin = "http://127.0.0.1:45222/", withObservers = false, extra = {} } = {}) {
  const matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop });
  const getComputedStyle = () => ({ getPropertyValue: () => "" });
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => true,
    matchMedia,
    getComputedStyle,
    requestAnimationFrame: cb => {
      cb();
      return 1;
    },
    cancelAnimationFrame: noop,
  };
  const Observer = createNoopObserverClass();
  return {
    document,
    window,
    CustomEvent: createCustomEventClass(),
    matchMedia,
    getComputedStyle,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: noop,
    location: new URL(origin),
    history: { state: null, pushState: noop, replaceState: noop, back: noop },
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    ...(withObservers ? { ResizeObserver: Observer, MutationObserver: Observer } : {}),
    ...extra,
  };
}

// 复用 TestElement 并以独立 Map 存储属性，避免 16 号分片在多处重复编写 attribute/title/href/src 包装器。
export function createAttrTestNode(tag, className = "", text = null, overrides = {}) {
  const attrs = new Map();
  const node = testNode(tag, className, text, {
    get title() {
      return attrs.get("title") || "";
    },
    set title(v) {
      attrs.set("title", String(v));
    },
    get href() {
      return attrs.get("href") || "";
    },
    set href(v) {
      attrs.set("href", String(v));
    },
    get src() {
      return attrs.get("src") || "";
    },
    set src(v) {
      attrs.set("src", String(v));
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    addEventListener: noop,
  });
  Object.defineProperties(node, Object.getOwnPropertyDescriptors(overrides));
  return node;
}

export function createDomOverrides(makeEl, doc, { querySelector, button } = {}) {
  return {
    $: querySelector || ((sel, scope) => (scope || doc?.body || doc)?.querySelector?.(sel) ?? null),
    element: makeEl,
    button:
      button ||
      ((text, label, action, className = "") => {
        const node = makeEl("button", className, text);
        node.type = "button";
        if (label) {
          node.title = label;
          node.setAttribute("aria-label", label);
        }
        if (action) node.onclick = action;
        return node;
      }),
    mergeClassList,
    normalizeSize,
    setAttr,
  };
}

export function createIconOverrides(makeEl, classPrefix = "icon-") {
  return {
    icon: name => makeEl("span", `${classPrefix}${name}`, classPrefix === "ui-icon" ? name : null),
    promptOptimizationIcon: () => makeEl("span", "opt-icon"),
    productLogo: () => makeEl("span", "ui-icon", "logo"),
  };
}

export function createApiOverrides(apiFn = async () => ({ ok: true }), overrides = {}) {
  return {
    operationErrorState: () => "failed",
    receiptResultState: () => "completed",
    promoteReadPriority: noop,
    readTurnIndex: async () => ({}),
    readTurnsAround: async () => ({}),
    hydrateToolOutput: async () => ({}),
    api: apiFn,
    ...overrides,
  };
}

export async function registerDefaultActions(loader, overrides = {}) {
  const actionsMod = await loader.importModule("core/actions.js");
  actionsMod.registerActions({
    ...Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, asyncNoop])),
    ...overrides,
  });
  return actionsMod;
}

export async function initConnectedSession(loader, sessionOverrides = {}) {
  const stateMod = await loader.importModule("core/state.js");
  stateMod.setSession({
    device: { id: "d1", createdAtMs: 1 },
    readOnly: false,
    capabilities: {},
    ...sessionOverrides,
  });
  stateMod.setConnected(true);
  return stateMod;
}

export async function createTestMarkdown({ onAddHook } = {}) {
  const [{ marked, Marked, Renderer }, { createMarkdownRenderer }] = await Promise.all([
    import("../../assets/harness/vendor/marked.esm.js"),
    import("../../assets/harness/markdown-renderer.js"),
  ]);
  return createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({
      addHook(name, fn) {
        onAddHook?.(name, fn);
      },
      sanitize: html => html,
    }),
  });
}

// 15 与 16 共用：构造标准双通道（主通道 + 快速次通道）配置，避免多处复制 12 行结构字面量。
export function createDualChannelConfig(overrides = {}) {
  return {
    serverId: "55555555-5555-5555-5555-555555555555",
    revision: 1,
    token: "d".repeat(64),
    secondaryEnabled: true,
    requestRoutingVersion: 2,
    expiresAtMs: Date.now() + 60000,
    origins: ["https://primary.example.com", "https://fast-secondary.shares.zrok.io"],
    measurements: [
      { origin: "https://primary.example.com", status: "ready", milliseconds: 500 },
      { origin: "https://fast-secondary.shares.zrok.io", status: "ready", milliseconds: 20 },
    ],
    ...overrides,
  };
}

// file-mentions 与 16 共用：挂载真实 session-files.js / changes-store.js 所需的显式边界模拟。
export function createSessionFilesMocks(dom, overrides = {}) {
  return mockModules(["fileIcons", "filePreview"], {
    channels: {
      isNetworkFailure: error => error instanceof TypeError,
      measurementsExcludingOrigin: (_o, list) => list || [],
      requestReadOverWs: async () => null,
      requestRemote: async () => ({ ok: true }),
    },
    markdown: {
      bindLocalFileReferences: noop,
      markdown: text => text,
      releaseMermaidBlocks: noop,
      renderMermaidBlocks: noop,
      withStableMessageLayout: (_root, fn) => fn?.(),
    },
    attachments: { safeInlineImageSource: source => source },
    button: {
      createButton: ({ label = "", className = "", onClick } = {}) => {
        const b = dom.makeEl("button", className, label);
        if (onClick) b.onclick = onClick;
        return b;
      },
    },
    input: {
      createSearchInput: () => {
        const wrap = dom.makeEl("div");
        const input = dom.makeEl("input");
        const clearButton = dom.makeEl("button");
        wrap.append(input, clearButton);
        return { wrap, root: wrap, input, clearButton, sync: noop, dispose: noop };
      },
    },
    icons: createIconOverrides(dom.makeEl),
    popup: createPopupMock({ activePopup: null, pendingPopup: null }),
    mobileScreen: {
      clearMobileScreenRoutes: s => ({ ...(s || {}) }),
      exitMobileScreen: () => ({ active: false, cancel: noop }),
      stripRelatedReturnToParent: s => ({ ...(s || {}) }),
    },
    workspaceBranch: {
      createWorkspaceBranch: () => dom.makeEl("span"),
      setWorkspaceBranch: noop,
      workspaceBranchLabel: () => "",
    },
    ...overrides,
  });
}

// 14 与 15 共用：测试 features/appearance/dialog.js 模板与挂载流程时的虚拟屏幕与显式依赖模拟。
export function createSettingsScreenFixture(element, { trackElement } = {}) {
  let capturedHtml = "";
  const screen = element("div");
  Object.defineProperty(screen, "innerHTML", {
    get: () => capturedHtml,
    set: value => {
      capturedHtml = String(value ?? "");
    },
    configurable: true,
  });
  const fakeNode = () => {
    const n = element("div");
    n.querySelector = () => fakeNode();
    n.querySelectorAll = () => [];
    n.closest = () => {
      const p = element("div");
      p.append(element("span"));
      return p;
    };
    return n;
  };
  const nodesBySel = new Map();
  const getNode = sel => {
    if (!nodesBySel.has(sel)) nodesBySel.set(sel, fakeNode());
    return nodesBySel.get(sel);
  };
  screen.querySelector = sel => getNode(sel);
  screen.querySelectorAll = () => [];
  return {
    screen,
    fakeNode,
    getNode,
    getCapturedHtml: () => capturedHtml,
    element: trackElement || element,
  };
}

export async function createSettingsDialogMocks(screenFixture, overrides = {}) {
  const { fakeNode, getNode, element } = screenFixture;
  const pageView = () => ({ refresh: asyncNoop, dispose: noop });
  const [inputMod, dialogMod, platformMod, popupMod] = await Promise.all([
    realModuleWith("ui/input.js", { applyUnitInput: () => ({ setError: noop, sync: noop }), createTextInput: () => fakeNode() }),
    realModuleWith("ui/dialog.js", { confirmAction: async () => true }),
    realModuleWith("platform.js", {
      getAndroidAppInfo: async () => null,
      getAndroidNotificationSettings: async () => null,
      openAndroidNotificationSystemSettings: asyncNoop,
      requestAndroidNotificationPermission: asyncNoop,
      subscribeAndroidNotificationSettings: () => noop,
    }),
    realModuleWith("ui/popup.js", { activePopup: () => null, closePopup: noop, fitPopup: noop, openPopup: noop, togglePopup: noop }),
  ]);
  return mockModules(["notice", "tooltip", "diagnostics", "pwa", "liveStore", "optionsState", "instanceCatalog", "instances"], {
    dom: { $: sel => getNode(sel), element, button: () => fakeNode() },
    button: { applyButton: btn => btn, createButton: () => fakeNode(), setButtonLoading: noop },
    icons: { icon: name => element("span", "ui-icon", name) },
    input: inputMod,
    motion: { MOTION_EXIT_FALLBACK_MS: 200, prefersReducedMotion: () => true, waitForMotionEnd: () => null },
    popup: popupMod,
    select: { selectControl: () => fakeNode(), setSelectOptions: noop, setSelectValue: noop },
    segmented: { createSegmented: () => ({ root: fakeNode(), setValue: noop, setDisabled: noop }) },
    switch: { createSwitch: () => fakeNode(), setSwitchState: noop },
    dialog: dialogMod,
    permissions: { mountInstancePermissions: pageView },
    platform: platformMod,
    paneRegistry: { readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }) },
    api: createApiOverrides(),
    apply: { applyAppearance: noop, mountAutomaticThemeLightSetting: () => noop, setAppearanceThemeMode: noop, syncRemoteBackground: asyncNoop },
    capabilities: {
      isAndroidContainer: () => false,
      isElvesClient: () => true,
      privateInputScope: () => "d1:1",
      threadReadOnly: () => false,
    },
    remoteSettings: { mountRemoteSettings: pageView },
    conversationNaming: { mountConversationNaming: pageView },
    mcpSettings: { mountMcpSettings: pageView },
    skillsSettings: { mountSkillsSettings: pageView },
    instanceSettingsCache: {
      settingsEnvironments: async () => [],
      settingsPageCache: () => ({ get: () => null, set: noop, clear: noop }),
    },
    instanceSettings: {
      instanceSettingPages: [{ id: "types", section: "general", pageId: "appearance-types-page" }],
      mountInstanceSettingsPage: () => ({ show: asyncNoop, refresh: asyncNoop, dispose: noop, showApiSettings: () => false }),
      mountShortcuts: () => ({ refresh: noop, dispose: noop }),
      readRememberedSettingsInstance: () => "",
      settingsNavigation: [{ id: "personal", label: "个人", items: [{ id: "customization", label: "外观" }] }],
    },
    shellState: { sessionMenu: null },
    listState: { projectVisibleThreadCounts: () => new Map() },
    ...overrides,
  });
}

// 14 与 15 共用：挂载设置子页（permissions / instance-api / conversation-naming / remote-settings / instance-settings）的基础模拟。
export async function createSettingsPagesMocks({ doc, element, button, api, isAndroid = false, mockIcons = true, buttonOverrides = {}, overrides = {} }) {
  const selectControl = (id, ariaLabel = "", opts = [], val = "") => {
    const s = element("button", "ui-select");
    s.id = id;
    s.options = opts || [];
    s.value = val != null && val !== "" ? String(val) : String(opts?.[0]?.value ?? "");
    s.setAttribute("aria-label", ariaLabel);
    return s;
  };
  const [platformMod, inputMod, popupMod, dialogMod, menuPartsMod] = await Promise.all([
    realModuleWith("platform.js", { isAndroidContainer: () => isAndroid }),
    realModuleWith("ui/input.js", { applyUnitInput: () => ({ setError: noop, sync: noop }), createTextInput: () => element("input") }),
    realModuleWith("ui/popup.js", { activePopup: () => null, closePopup: noop, fitPopup: noop, openPopup: noop, togglePopup: noop }),
    realModuleWith("ui/dialog.js", { confirmAction: async () => true }),
    realModuleWith("ui/menu-parts.js", { configureModelMenuWidth: noop }),
  ]);
  return mockModules(["notice"], {
    platform: platformMod,
    dom: createDomOverrides(element, doc, { button }),
    ...(mockIcons ? { icons: createIconOverrides(element, "ui-icon") } : {}),
    button: {
      applyButton: b => b,
      createButton: (tx, opts = {}) => {
        const b = element("button", opts.className || "", typeof tx === "string" ? tx : tx?.label || "");
        if (typeof tx === "object" && tx?.onClick) b.onclick = tx.onClick;
        return b;
      },
      setButtonLoading: noop,
      ...buttonOverrides,
    },
    input: inputMod,
    popup: popupMod,
    select: {
      selectControl,
      setSelectOptions: (s, opts, val) => {
        if (!s) return;
        s.options = opts || [];
        s.value = val != null && val !== "" ? String(val) : String(opts?.[0]?.value ?? "");
      },
      setSelectValue: (s, val) => {
        if (s) s.value = String(val ?? "");
      },
    },
    switch: {
      applySwitch: s => {
        s.type = "checkbox";
        return s;
      },
      createSwitch: () => element("input", "ui-switch"),
      setSwitchState: (s, opts) => {
        if (s && opts) {
          if ("checked" in opts) s.checked = !!opts.checked;
          if ("disabled" in opts) s.disabled = !!opts.disabled;
        }
      },
    },
    dialog: dialogMod,
    menuParts: menuPartsMod,
    paneRegistry: stub("paneRegistry", { readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }) }),
    api: createApiOverrides(api),
    ...overrides,
  });
}

// 14、15、16 共用：挂载真实 features/shell.js 的显式边界模拟；features/session/lazy-session-tools.js 走真实模块。
export async function createShellFixtureMocks({ element, button, getSel, onCreatePanel, mockSessionComposer = true, mockHistory = true, overrides = {} }) {
  const noopProxy = () => new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : noop) });
  const defaultPanel = () =>
    new Proxy(
      {
        id: "main",
        mode: "main",
        state: { turns: new Map(), selectedId: null, creating: false },
        widthAnchor: { preserve: fn => fn?.(), invalidate: noop, dispose: noop },
        refs: new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : element("div")) }),
        elements: { messages: getSel("#messages") },
        dispose: noop,
        setThread: noop,
      },
      { get: (t, p) => (p === "then" ? undefined : p in t ? t[p] : noop) },
    );
  const [attachmentsMod, bgTasksMod, channelsMod, platformMod, clipboardMod, dialogMod, inputMod, motionMod, popupMod, selectMod] = await Promise.all([
    realModuleWith("attachments.js", { openVideoPreview: () => ({ close: noop }) }),
    realModuleWith("background-tasks.js", {
      watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose: noop, observe: noop }),
    }),
    realModuleWith("channels.js", {
      measurementsExcludingOrigin: () => [],
      prepareRemoteTunnelAccess: asyncNoop,
      remoteChannelRoutes: () => [],
      requestRemote: asyncNoop,
    }),
    realModuleWith("platform.js", {
      isAndroidContainer: () => false,
      getAndroidAppInfo: async () => null,
      openAndroidBrowser: asyncNoop,
      postPlatformMessage: noop,
    }),
    realModuleWith("ui/clipboard.js", { copyText: async () => true }),
    realModuleWith("ui/dialog.js", { confirmAction: async () => true }),
    realModuleWith("ui/input.js", { applySearchInput: () => ({ sync: noop, dispose: noop }) }),
    realModuleWith("ui/motion.js", { canAnimateMotion: () => false, waitForMotionEnd: () => null }),
    realModuleWith("ui/popup.js", { activePopup: () => null, closePopup: noop, fitPopup: noop, openPopup: noop, togglePopup: noop }),
    realModuleWith("ui/select.js", { setSelectOptions: noop }),
  ]);
  return mockModules(["notice"], {
    attachments: attachmentsMod,
    backgroundTasks: bgTasksMod,
    channels: channelsMod,
    platform: platformMod,
    sessionMenu: { mountSessionMenu: () => noopProxy() },
    clipboard: clipboardMod,
    dialog: dialogMod,
    dom: createDomOverrides(element, null, { querySelector: sel => getSel(sel), button }),
    input: inputMod,
    motion: motionMod,
    popup: popupMod,
    select: selectMod,
    api: createApiOverrides(),
    mainNavigation: {
      mainNavigationItems: [],
      disposeMainNavigation: noop,
      mountMainNavigation: noop,
      isElvesClient: () => true,
      showConversationPage: () => true,
    },
    ...(mockSessionComposer ? { sessionComposer: { createSessionComposer: noop } } : {}),
    conversationPane: {
      createSessionPanel: opts => {
        onCreatePanel?.(opts);
        return defaultPanel();
      },
    },
    ...(mockHistory
      ? {
          history: {
            createMainSessionPanelCallbacks: () => ({}),
            loadHistory: asyncNoop,
            mergeHistoryTurn: () => null,
            reloadThread: asyncNoop,
            historyPlaceholder: () => null,
            scheduleHistoryLoad: noop,
          },
        }
      : {}),
    lifecycle: { disconnect: noop, refreshConnectionFromIndicator: noop },
    login: { showLogin: noop },
    ...overrides,
  });
}

export function createFullCoreActionsOverrides(overrides = {}) {
  return {
    ACTION_NAMES: [],
    registerActions: noop,
    applyQueuedSendResult: noop,
    closeComposerMenus: noop,
    loadModels: asyncNoop,
    loadSidebar: asyncNoop,
    loadSkillChoices: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    refreshSkillCatalog: asyncNoop,
    refreshSharedSettings: asyncNoop,
    saveSharedSettings: asyncNoop,
    syncSharedSettings: noop,
    receiveSharedSettings: noop,
    messageEditor: noop,
    mutate: asyncNoop,
    receive: noop,
    reconnectChangedAuthorization: asyncNoop,
    reloadThread: asyncNoop,
    renderApprovals: noop,
    renderItem: noop,
    renderMessages: noop,
    renderQueueArea: noop,
    renderQueuedEditRecoveryControls: noop,
    renderSidebar: noop,
    requireAuthentication: noop,
    resolvePending: noop,
    retryConnectionRecovery: asyncNoop,
    scheduleMessages: noop,
    scheduleStreamItemUpdate: noop,
    selectThread: asyncNoop,
    shell: noop,
    showWelcome: noop,
    startNewChat: asyncNoop,
    updateComposer: noop,
    ...overrides,
  };
}

export function createFullCoreStateOverrides(overrides = {}) {
  let currentSession = overrides.session ?? null;
  let currentSidebar = overrides.sidebar ?? { projects: [], threads: [] };
  let connected = overrides.connected ?? true;
  let transportConnected = overrides.transportConnected ?? connected;
  return {
    app: {
      get session() {
        return currentSession;
      },
      set session(v) {
        currentSession = v;
      },
      get sidebar() {
        return currentSidebar;
      },
      set sidebar(v) {
        currentSidebar = v;
      },
      get connected() {
        return connected;
      },
      set connected(v) {
        connected = !!v;
      },
      get transportConnected() {
        return transportConnected;
      },
      set transportConnected(v) {
        transportConnected = !!v;
      },
      busy: false,
      stopping: false,
      pageLeaving: false,
      nativeConnectionVersion: 1,
    },
    get session() {
      return currentSession;
    },
    getConnected: () => connected,
    getTransportConnected: () => transportConnected,
    getPageLeaving: () => false,
    getSidebar: () => currentSidebar,
    getNativeConnectionVersion: () => 1,
    getBusy: () => false,
    getStopping: () => false,
    setSession: v => {
      currentSession = v;
    },
    setSidebar: v => {
      currentSidebar = v;
    },
    setPageLeaving: noop,
    setBusy: noop,
    setStopping: noop,
    setPageVisible: noop,
    setActiveRoute: noop,
    setConnected: v => {
      connected = !!v;
    },
    setTransportConnected: v => {
      transportConnected = !!v;
    },
    setNativeConnectionVersion: noop,
    syncCoreStateStore: noop,
    updateConnectionState: noop,
    resetCoreStateStore: noop,
    getCoreState: () => ({
      session: currentSession,
      sidebar: currentSidebar,
      connected,
      transportConnected,
      busy: false,
      stopping: false,
      pageLeaving: false,
      nativeConnectionVersion: 1,
    }),
    getCoreStateRevision: () => 1,
    subscribeCoreState: () => noop,
    subscribeCoreStateSelector: () => noop,
    batchCoreState: fn => fn?.(),
    coreStateStore: { getState: () => ({}), subscribe: () => noop },
    ...overrides,
  };
}

// 14 与 file-mentions 共用：挂载真实 composer-editor-bindings.js 的显式边界模拟与绑定参数构造器。
export function createComposerEditorBindingsMocks({
  popupOverrides = {},
  queuedEditOverrides = {},
  promptEditorOverrides = {},
  onConfigurePromptEditor,
  shellStateOverrides = {},
  attachmentsOverrides = {},
  plainExtra = [],
  extraMocks = {},
  overrides = {},
} = {}) {
  return {
    ...mockModules(["platform", "notice", "approvalDeck", "newChat", "composerPermissions", "warm", "render", ...plainExtra], {
      attachments: { LONG_PASTE_TEXT_THRESHOLD: 16 * 1024, ...attachmentsOverrides },
      clipboard: { copyRichContent: async () => true, copyText: async () => true },
      popup: createPopupMock({ activePopup: null, ...popupOverrides }),
      queuedEdit: {
        maybeEditLastQueuedMessageFromKeydown: () => false,
        undoQueuedMessageEdit: asyncNoop,
        ...queuedEditOverrides,
      },
      shellState: { sessionTools: null, ...shellStateOverrides },
      promptEditHistory: {
        configurePromptEditor: (prompt, hooks) => {
          onConfigurePromptEditor?.(prompt, hooks);
          return noop;
        },
      },
      promptEditor: stub("promptEditor", {
        composerPrompt: () => "",
        promptPlainText: () => "",
        promptSelection: () => ({ start: 0, end: 0 }),
        resolvePromptSelectionRange: () => null,
        serializePromptSelectionForClipboard: () => null,
        skillIdentity: s => s?.name || "",
        ...promptEditorOverrides,
      }),
      ...overrides,
    }),
    ...extraMocks,
  };
}

export function createComposerEditorBindingParams(el, overrides = {}) {
  const lifecycleAbort = overrides.lifecycleAbort || new AbortController();
  return {
    pane: { id: "main-pane", mode: "main", primaryMain: true, visible: true, refs: {}, state: { thread: { id: "t1" } } },
    capabilities: { queuedEdit: true, writable: true },
    options: {},
    refs: {
      form: el("form"),
      prompt: el("div"),
      permissionsBtn: null,
      backendSelect: null,
      projectSelect: null,
      sendBtn: el("button"),
      skillMenu: Object.assign(el("div"), { hidden: true }),
      fileMentionMenu: Object.assign(el("div"), { hidden: true }),
      modelMenu: Object.assign(el("div"), { hidden: true }),
    },
    state: { selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], quotedReferences: [], selectedQuotes: [] },
    attachments: { addFiles: asyncNoop, addImages: asyncNoop, handleLocalPasteShortcut: () => false, pasteImages: () => false, addLocalFiles: noop },
    menuController: {
      handleKeydown: () => false,
      handleSlashKeydown: () => false,
      handleAtKeydown: () => false,
      handleFileMentionKeydown: () => false,
      closeSkillMenu: noop,
      closeFileMentionMenu: noop,
      updateSkillMenu: noop,
      updateFileMentionMenu: noop,
      cancelComposedSlashSelection: noop,
      cancelComposedAtSelection: noop,
      finishComposedSlashSelection: () => false,
      finishComposedAtSelection: () => false,
    },
    auxController: { openSchedulePicker: noop },
    sendController: {
      rememberDraft: noop,
      send: asyncNoop,
      sendMessage: asyncNoop,
      activeQuoteConflict: () => "",
      resolveSubmitBlockState: () => ({ blockedBy: "ready" }),
    },
    lifecycleAbort,
    isDisposed: () => false,
    isReadOnly: () => false,
    isPromptReadOnly: () => false,
    isPaneConnected: () => true,
    isCreating: () => false,
    getThreadId: () => "t1",
    activeThread: () => ({ id: "t1", cwd: "/repo" }),
    activePaneBackend: () => "codex",
    activePaneInstanceId: () => "codex:local",
    activeEditingQueued: () => null,
    getOwnerScope: () => "d1",
    getDraftKey: () => "t1",
    currentSendShortcutMode: () => "enter",
    isQuotesDisabled: () => false,
    updateSessionComposer: noop,
    syncQuotesBar: noop,
    ...overrides,
  };
}
