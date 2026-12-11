import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { loadHarnessCss, parseCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { renderActivityErrorItem } from "../../assets/harness/features/conversation/turn-error.js";
import {
  formatDate,
  formatDateTime,
  formatDateTimeLocalInput,
  formatDuration,
  formatDurationMs,
  formatExactTokenCount,
  formatMessageTimestamp,
  formatQuotaResetCompact,
  formatQuotaResetDetailed,
  formatResponsiveDateTimeParts,
  formatScheduledTime,
  formatTimeOnly,
  formatTokenCount,
} from "../../assets/harness/format.js";

// ---- 公共基础设施（零 VM，纯 Node 22 原生 ESM Loader 夹具底座） ----

const SCRIPTS_BASE_URL = new URL("../", import.meta.url);
const RealDate = Date;
const noop = () => {};
const asyncNoop = async () => {};

const activeCleanups = [];
function registerCleanup(fn) {
  activeCleanups.push(fn);
  return fn;
}
afterEach(() => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try { fn(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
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

function withMockDom(run) {
  const previousDocument = globalThis.document;
  const makeEl = tag => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      children: [],
      attributes: {},
      dataset: {},
      classList: {
        add(...names) { node.className = [node.className, ...names].filter(Boolean).join(" "); },
        contains(name) { return node.className.split(/\s+/u).includes(name); },
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          node.children.push(typeof item === "string" ? { nodeType: 3, textContent: item } : item);
        }
      },
      replaceChildren(...items) {
        node.children = [];
        node.append(...items);
      },
      setAttribute(name, value) { node.attributes[name] = String(value); },
      getAttribute(name) { return node.attributes[name] ?? null; },
    };
    return node;
  };
  globalThis.document = {
    createElement: tag => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
  };
  try {
    return run();
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
}

// 原生 ESM 夹具：真实加载 features/composer/metrics.js 与 features/composer/composer.js，仅 Mock 边界状态与网络。
async function composerMetricsHarness({ animate = false, reducedMotion = false } = {}) {
  const requests = [], timers = new Map(), properties = new Map(), remembered = [], animations = [];
  let now = 100000, timerSeq = 0;

  const element = (tag, className = "", text = "") => {
    let ownText = String(text ?? "");
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const item = {
      tag,
      tagName: String(tag).toUpperCase(),
      className,
      dataset: {},
      children: [],
      attributes: {},
      parentNode: null,
      hidden: false,
      style: { setProperty: (name, value) => properties.set(name, value) },
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) {
          if (child == null) continue;
          const next = typeof child === "string" ? { tag: "#text", textContent: child, children: [] } : child;
          next.parentNode = this;
          this.children.push(next);
        }
      },
      replaceChildren(...children) {
        this.children = [];
        ownText = "";
        this.append(...children);
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      },
      get textContent() {
        return ownText + this.children.map(child => child.textContent).join("");
      },
      set textContent(value) { ownText = String(value ?? ""); this.children = []; },
    };
    if (animate) {
      item.animate = (frames, options) => {
        let done, fail;
        const finished = new Promise((resolve, reject) => { done = resolve; fail = reject; });
        const animation = {
          target: item,
          frames,
          options,
          finished,
          cancelled: false,
          finish() { done(); },
          cancel() { this.cancelled = true; fail(new Error("动画取消")); },
        };
        animations.push(animation);
        return animation;
      };
    }
    return item;
  };

  const node = Object.assign(element("span", "composer-metrics"), {
    id: "session-metrics",
    hidden: true,
    isConnected: true,
    clientWidth: 260,
    scrollWidth: 160,
    closest: () => null,
  });
  const quota = { hidden: false, getBoundingClientRect: () => ({ width: 118 }) };
  let lastTooltip = "";
  let cachedDisplay = null;

  const state = {
    selectedId: "thread-a",
    creating: false,
    selectionVersion: 1,
    messageVersion: 1,
    tokenUsageVersion: 0,
    thread: { id: "thread-a", viewKind: "main" },
    turns: new Map([["turn-current", { id: "turn-current", status: "completed" }]]),
    backend: "codex",
    instance: "codex:local",
    active: true,
    connected: true,
    pageLeaving: false,
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { sessionMetrics: true } },
    document: { hidden: false },
    composerTooltips: {
      update: (_target, title) => { lastTooltip = title || ""; },
      clearContent: () => { lastTooltip = ""; },
      reposition: noop,
      setHooks: noop,
      isOpen: () => false,
    },
  };
  const composerTooltipsProxy = {
    update: (...args) => state.composerTooltips?.update?.(...args),
    clearContent: (...args) => state.composerTooltips?.clearContent?.(...args),
    reposition: (...args) => state.composerTooltips?.reposition?.(...args),
    setHooks: (...args) => state.composerTooltips?.setHooks?.(...args),
    isOpen: (...args) => state.composerTooltips?.isOpen?.(...args) ?? false,
  };

  const FakeDate = class extends RealDate {
    static now() { return now; }
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: selector => (selector === "#session-metrics" ? node : selector === "#claude-usage-button" ? quota : null),
        element,
      },
      "ui/tooltip.js": {
        HOVER_POPUP_DELAY_MS: 300,
        composerTooltips: composerTooltipsProxy,
        sideTooltipPoint: () => ({ left: 0, top: 0 }),
      },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup: noop,
        closeAppMenus: noop,
        closePopup: noop,
        contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
        fitPopup: noop,
        hasPendingPopup: () => false,
        isKeyboardContextMenuEvent: () => false,
        openDeferredPopup: noop,
        openPopup: noop,
        pendingPopup: null,
        registerAppMenuCloser: noop,
        registerSelectCommitter: noop,
        renderPopup: noop,
        resolveContextMenuPopupOptions: () => ({}),
        setActivePopup: noop,
        togglePopup: noop,
      },
      "ui/scroll-follow.js": { nestedVerticalScrollCanConsume: () => false },
      "core/actions.js": { closeComposerMenus: noop },
      "core/action-guards.js": {
        canScheduleMessage: () => false,
        canSendMessage: () => false,
        canStartGoal: () => false,
        evaluateComposerGuards: () => ({}),
      },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: ref => (ref === "metricsNode" ? node : ref === "claudeUsageBtn" ? quota : null),
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          selectionVersion: state.selectionVersion,
          messageVersion: state.messageVersion,
          tokenUsageVersion: state.tokenUsageVersion,
          thread: state.thread,
          turns: state.turns,
        }),
      },
      "features/api.js": {
        api: (path, payload, _rid, signal, options) => {
          const d = deferred();
          const req = { ...d, path, payload, signal, options };
          requests.push(req);
          return d.promise;
        },
      },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null, receiptInView: () => false },
      "features/conversation/task-plan-scroll.js": { taskPlanScrollHandled: () => false },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/capabilities.js": {
        activeBackend: () => state.backend,
        antigravityThreadId: () => false,
        claudeThreadId: () => false,
        conversationBackend: () => state.backend,
        isActiveThread: () => state.active,
        privateInputScope: s => JSON.stringify(s?.device || null),
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => state.instance,
        conversationInstanceId: () => state.instance,
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => cachedDisplay || state.thread,
      },
      "features/session/thread-display.js": {
        rememberThreadDisplay: (value, options) => {
          remembered.push({ value, options });
          if (value?.id === state.selectedId) {
            cachedDisplay = { ...(cachedDisplay || state.thread), ...value };
          }
        },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/composer-rules.js": { isThreadOwnedElsewhere: () => false },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop, resizeComposerInput: noop },
      "features/composer/send-state.js": {
        claudeGiveUpDelayMs: 60000,
        clearPendingFeedbackTimer: noop,
        pendingFeedbackReady: () => false,
        setPendingFeedbackTimer: noop,
      },
    },
    globals: {
      Date: FakeDate,
      document: state.document,
      window: { matchMedia: () => ({ matches: reducedMotion }) },
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout: (callback, delay) => {
        const id = ++timerSeq;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  });

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(state.connected);
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  const metricsMod = await loader.importModule("features/composer/metrics.js");
  const composerMod = await loader.importModule("features/composer/composer.js");

  registerCleanup(() => {
    try { metricsMod.resetComposerMetrics(); } catch {}
    loader.dispose();
  });

  const value = (overrides = {}) => {
    const metrics = {
      source: "codex-rollout",
      turnId: "turn-current",
      inputTokens: 999_952,
      outputTokens: 48,
      cachedInputTokens: 968_000,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      steps: 20,
      durationMs: 18_620,
      tokensPerSecond: 48,
      firstTokenMs: 1_240,
      cacheHitRate: 0.968,
      ...overrides,
    };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };

  const context = {
    Date: FakeDate,
    element,
    get document() { return state.document; },
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get creating() { return state.creating; },
    set creating(v) { state.creating = v; },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get messageVersion() { return state.messageVersion; },
    set messageVersion(v) { state.messageVersion = v; },
    get tokenUsageVersion() { return state.tokenUsageVersion; },
    set tokenUsageVersion(v) { state.tokenUsageVersion = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; cachedDisplay = null; },
    get turns() { return state.turns; },
    set turns(v) { state.turns = v; },
    get backend() { return state.backend; },
    set backend(v) { state.backend = v; },
    get instance() { return state.instance; },
    set instance(v) { state.instance = v; },
    get active() { return state.active; },
    set active(v) { state.active = v; },
    get connected() { return state.connected; },
    set connected(v) { state.connected = v; coreStateMod.setConnected(v); },
    get pageLeaving() { return state.pageLeaving; },
    set pageLeaving(v) { state.pageLeaving = v; coreStateMod.setPageLeaving(v); },
    get session() { return state.session; },
    set session(v) { state.session = v; coreStateMod.setSession(v); },
    get composerTooltips() { return state.composerTooltips; },
    set composerTooltips(v) { state.composerTooltips = v; },
    get composerMetricsState() { return metricsMod.composerMetricsState; },
    set composerMetricsState(v) { metricsMod.setComposerMetricsState(v); },
    composerMetricsCompact: metricsMod.composerMetricsCompact,
    normalizeComposerMetrics: metricsMod.normalizeComposerMetrics,
    composerMetricsTimingSummary: metricsMod.composerMetricsTimingSummary,
    composerMetricsDetail: metricsMod.composerMetricsDetail,
    composerRequestDuration: metricsMod.composerRequestDuration,
    composerRequestDurationDetail: metricsMod.composerRequestDurationDetail,
    composerMetricsCacheCountdown: metricsMod.composerMetricsCacheCountdown,
    composerMetricNumber: metricsMod.composerMetricNumber,
    fitComposerMetrics: metricsMod.fitComposerMetrics,
    resetComposerMetrics: metricsMod.resetComposerMetrics,
    renderComposerMetrics: metricsMod.renderComposerMetrics,
    syncComposerMetrics: composerMod.syncComposerMetrics,
  };

  return {
    context,
    node,
    quota,
    requests,
    timers,
    properties,
    remembered,
    animations,
    value,
    text: () => node.children.map(c => c.textContent).join("  "),
    tooltip: () => lastTooltip,
    advance: ms => { now += ms; },
    complete(index = 0, overrides = {}) {
      const req = requests[index];
      const metrics = value(overrides);
      req.resolve({ ok: true, threadId: req.payload.threadId, backend: req.payload.backend, metrics });
    },
    flush: () => flushMicrotasks(4),
  };
}

// 公共实例设置页原生 ESM 夹具（真实加载 instance-settings.js 及全套 ui/* 与 instance-settings-cache.js）。
async function mountInstanceSettingsScenario({
  desktopCapability = true,
  connection = { mode: "account", authenticated: true, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: false },
  websocket = { state: "official", enabled: true, canToggle: false, message: "" },
  memories = true,
  backend = "codex",
  instanceId = "codex:local",
  capabilities = {},
  capabilityError = "",
  models = [{ model: "gpt-5.4", displayName: "GPT-5.4", supportedReasoningEfforts: [], hiddenByInstance: false }],
  extraSettings = [
    { id: "remoteCompactionV2", kind: "boolean", label: "Remote Compaction V2", group: "缓存与压缩",
      description: "", readOnly: false, options: [] },
    { id: "threadStoreCompression", kind: "boolean", label: "压缩本地聊天历史", group: "高级选项",
      description: "", readOnly: false, options: [] },
  ],
  settingsOverrides = {},
  onConfirm = null,
  onLoginApi = null,
  onLogoutApi = null,
  onReadApi = null,
} = {}) {
  const makeNode = (tag, className = "", text = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const styleVars = {};
    const node = {
      tag: String(tag).toUpperCase(),
      tagName: String(tag).toUpperCase(),
      className,
      textContent: String(text ?? ""),
      children: [],
      parentNode: null,
      attributes: {},
      dataset: {},
      style: {
        setProperty(k, v) { styleVars[k] = v; },
        removeProperty(k) { delete styleVars[k]; },
      },
      hidden: false,
      disabled: false,
      checked: false,
      indeterminate: false,
      value: "",
      type: "",
      id: "",
      title: "",
      isConnected: true,
      classList: {
        add(...items) { for (const i of items) classes.add(i); node.className = [...classes].join(" "); },
        remove(...items) { for (const i of items) classes.delete(i); node.className = [...classes].join(" "); },
        toggle(item, force) {
          const next = force === undefined ? !classes.has(item) : !!force;
          if (next) classes.add(item); else classes.delete(item);
          node.className = [...classes].join(" ");
          return next;
        },
        contains: item => classes.has(item),
      },
      append(...children) {
        for (const c of children) {
          if (c == null) continue;
          const child = typeof c === "string" ? makeNode("#text", "", c) : c;
          child.parentNode = this;
          this.children.push(child);
        }
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
      removeAttribute(k) { delete this.attributes[k]; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
      closest(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        for (let cur = this; cur; cur = cur.parentNode) if (cls && cur.classList.contains(cls)) return cur;
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const match = n => {
          if (sel.startsWith(".")) {
            const parts = sel.split(".").filter(Boolean);
            return parts.every(p => n.classList?.contains(p));
          }
          return n.tag === sel.toUpperCase();
        };
        const walk = n => { for (const c of n.children || []) { if (match(c)) out.push(c); walk(c); } };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      focus() {},
      blur() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter(item => item !== fn));
      },
      click() {
        if (this.disabled) return;
        const ev = { target: this, preventDefault() {}, stopPropagation() {} };
        if (typeof this.onclick === "function") this.onclick(ev);
        for (const fn of [...(listeners.get("click") || [])]) fn(ev);
      },
    };
    return node;
  };

  const body = makeNode("body");
  const document = {
    body,
    activeElement: body,
    createElement: tag => makeNode(tag),
    createTextNode: text => makeNode("#text", "", text),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };
  const element = (tag, cls = "", text = "") => makeNode(tag, cls, text);
  const button = (label, aria, onClick, cls = "") => {
    const b = makeNode("button", cls, label);
    b.type = "button";
    if (aria) b.setAttribute("aria-label", aria);
    b.onclick = onClick;
    return b;
  };
  const instances = [{ id: instanceId, backend, label: backend === "antigravity" ? "Antigravity" : backend === "claude" ? "Claude" : "Codex", error: "" }];
  const apiCalls = [], confirms = [], mountedApiViews = [], notices = [], readCacheRemoved = [], modelCatalogInvalidations = [];
  let currentWs = { ...websocket };
  let currentConnection = { ...connection };
  const makeRecord = () => ({
    ok: true,
    instanceId,
    backend,
    path: "/home/codex/config.toml",
    revision: "rev-1",
    preferenceRevision: "pref-1",
    readOnly: false,
    readOnlyReason: "",
    updated: false,
    capabilities: { ...capabilities },
    capabilityError,
    connection: { ...currentConnection },
    websocket: { ...currentWs },
    extraSettings: [...extraSettings],
    models: [...models],
    settings: {
      todo: true,
      memories,
      memoriesAllowTools: true,
      multiAgent: true,
      goals: false,
      awaySummaryEnabled: false,
      promptSuggestionEnabled: null,
      persistentSideThreads: false,
      remoteCompactionV2: true,
      threadStoreCompression: false,
      responsesWebsocketEnabled: currentWs.enabled,
      ultraReasoningEnabled: false,
      hiddenModelIds: [],
      ...settingsOverrides,
    },
  });

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element, button },
      "ui/icons.js": { icon: name => makeNode("span", "ui-icon", name) },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dialog.js": {
        confirmAction: async (title, msg, action, danger, className) => {
          const entry = { title, msg, action, danger, className };
          confirms.push(entry);
          return typeof onConfirm === "function" ? Boolean(await onConfirm(entry)) : true;
        },
        createModalDialog: () => ({ open: noop, close: noop, dispose: noop }),
        openSettingsPrompt: () => null,
      },
      "ui/notice.js": { notice: (text, isError = false) => { notices.push({ text, isError: Boolean(isError) }); } },
      "core/pane-registry.js": {
        getAllRegisteredConversationPanes: () => [],
        readMainComposerState: () => ({}),
      },
      "core/stores.js": {
        readCache: {
          get: async () => null,
          put: async () => {},
          remove: async (...args) => { readCacheRemoved.push(args); },
        },
      },
      "core/actions.js": {
        loadModels: async () => [],
        refreshSkillCatalog: asyncNoop,
        updateComposer: noop,
      },
      "features/api.js": {
        api: async (path, payload) => {
          apiCalls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
          if (payload.operation === "login" && typeof onLoginApi === "function") {
            return await onLoginApi(payload);
          }
          if (payload.operation === "logout" && typeof onLogoutApi === "function") {
            return await onLogoutApi(payload);
          }
          if ((!payload.operation || payload.operation === "read") && typeof onReadApi === "function") {
            return await onReadApi(payload, makeRecord);
          }
          if (payload.operation === "save" && typeof payload.settings?.responsesWebsocketEnabled === "boolean") {
            currentWs = { ...currentWs, enabled: payload.settings.responsesWebsocketEnabled };
          }
          return makeRecord();
        },
      },
      "features/session/capabilities.js": {
        privateInputScope: s => s?.scope || "",
      },
      "features/session/instances.js": {
        activeInstanceId: () => instanceId,
        availableSessionInstances: () => instances,
        sessionInstanceEnabled: () => true,
        sessionInstances: instances,
      },
      "features/session/instance-catalog.js": {
        setInstanceDisplay: asyncNoop,
        loadSessionInstances: async () => instances,
      },
      "features/session/thread-cache.js": {
        invalidateModelCatalog: async (scopeArg, opts) => {
          modelCatalogInvalidations.push({
            scope: scopeArg,
            opts: opts ? JSON.parse(JSON.stringify(opts)) : opts,
          });
        },
      },
      "features/composer/options-state.js": {
        selectedEffort: "",
        setSelectedEffort: noop,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { epoch: 1, instanceRevision: 1 },
        sharedSettingsWritable: () => true,
        subscribeSharedSettings: () => noop,
      },
      "features/settings/instance-api-settings.js": {
        mountInstanceApiSettings: opts => {
          mountedApiViews.push(opts);
          return { dispose() {} };
        },
      },
    },
    globals: {
      window: { innerWidth: 1200, innerHeight: 800, visualViewport: null, addEventListener() {}, removeEventListener() {} },
      navigator: { platform: "Win32", userAgent: "" },
      document,
      localStorage: createMemoryStorage(),
    },
  });

  let disposed = false;
  const cleanupLoader = () => {
    if (disposed) return;
    disposed = true;
    loader.dispose();
  };
  registerCleanup(cleanupLoader);

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(true);
  coreStateMod.setNativeConnectionVersion(1);
  coreStateMod.setSession({
    scope: "local",
    readOnly: false,
    capabilities: { desktopInstanceApiSettings: desktopCapability },
  });
  const settingsMod = await loader.importModule("features/settings/instance-settings.js");

  const page = makeNode("div", "appearance-settings-page");
  body.append(page);
  const apiHeaderEvents = [];
  const apiTitleElement = makeNode("h3", "appearance-panel-title", "会话实例");
  apiTitleElement.id = "appearance-types-title";
  const rawMounted = settingsMod.mountInstanceSettingsPage({
    page,
    section: "general",
    apiTitleElement,
    onApiSettingsChange: target => apiHeaderEvents.push(target ? { backend: target.backend, label: target.label } : null),
  });
  const mounted = {
    ...rawMounted,
    dispose() {
      try { rawMounted.dispose(); } finally { cleanupLoader(); }
    },
  };
  await mounted.show();
  const findById = id => {
    const stack = [page];
    while (stack.length) {
      const n = stack.pop();
      if (n.id === id) return n;
      for (const c of n.children || []) stack.push(c);
    }
    return null;
  };
  return {
    page,
    mounted,
    apiCalls,
    confirms,
    mountedApiViews,
    notices,
    apiHeaderEvents,
    apiTitleElement,
    readCacheRemoved,
    modelCatalogInvalidations,
    findById,
    setConnection(next) { currentConnection = { ...currentConnection, ...next }; },
  };
}

test("Token 弹窗在新轮发起但数据未更新前仍可打开并展示上一轮数据，数据更新后自动刷新，切换会话立即清理", async () => {
  const h = await composerMetricsHarness(), c = h.context, updates = [], cleared = [];
  let open = false, currentContent = null, hooks = null;
  c.composerTooltips = {
    isOpen: target => open && target === h.node,
    setHooks(target, entry) { if (target === h.node) hooks = entry; },
    update(target, _title, content) {
      if (target !== h.node) return;
      currentContent = content;
      updates.push(content);
    },
    clearContent(target) {
      if (target !== h.node) return;
      open = false;
      currentContent = null;
      cleared.push(target);
    }
  };
  const renderedText = content => {
    if (!content) return "";
    const root = c.element("div");
    content.render(root);
    return root.textContent;
  };

  // 1) 上一轮已有完整统计数据并完成
  h.advance(100_000);
  const prevStart = c.Date.now() - 20_000;
  c.turns.set("turn-current", {
    id: "turn-current",
    status: "completed",
    turnStartedAtMs: prevStart,
    turnCompletedAtMs: prevStart + 18_000,
    items: []
  });
  c.active = false;
  c.syncComposerMetrics();
  h.complete(0, { steps: 20, turnTokens: 1_000_000, totalTokens: 5_000_000, requestDurationMs: 1000, outputTokens: 48, timedOutputTokens: 48, durationMs: 18_000 });
  await h.flush();
  const prevContent = updates.at(-1);
  assert.ok(prevContent, "上一轮应生成 Token 详情");
  assert.match(renderedText(prevContent), /本轮1M.*累计5M.*输出速度48tk\/s.*本轮耗时18s.*模型耗时1s/);

  // 2) 新一轮已发起（进行中），但新一轮 Token 数据尚未返回：
  //    底栏与弹窗均继续完整展示上一轮已有数据（含上一轮速度，绝不显示 —tk/s），且不对上一轮启动读秒计时器。
  const nextStart = c.Date.now();
  c.active = true;
  c.turns.set("next", { id: "next", status: "inProgress", turnStartedAtMs: nextStart, items: [] });
  ++c.messageVersion;
  c.renderComposerMetrics();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新轮首个数据未生成前应继续完整显示上一轮数据，绝不显示 —tk/s");
  hooks.beforeOpen();
  open = true;
  hooks.onOpen();
  assert.ok(currentContent, "新一轮数据未更新前点击弹窗必须能正常打开（content 非空）");
  assert.match(renderedText(currentContent), /本轮1M.*累计5M.*输出速度48tk\/s.*本轮耗时18s.*模型耗时1s/, "更新前弹窗继续展示上一轮完整数据");
  assert.equal(c.composerMetricsState.durationTimer, null, "展示上一轮冻结数据时不得误启动读秒计时器");

  // 3) 新一轮 Token 数据到达后，已打开的弹窗自动刷新为新一轮数据并按新轮启动墙钟读秒。
  h.advance(3000);
  c.syncComposerMetrics();
  h.complete(1, {
    turnId: "next",
    steps: 1,
    inputTokens: 1200,
    outputTokens: 100,
    timedOutputTokens: 100,
    turnTokens: 1300,
    totalTokens: 5_001_300,
    requestDurationMs: 1000,
    durationMs: 3000
  });
  await h.flush();
  assert.ok(currentContent, "新一轮数据到达后弹窗保持打开");
  assert.notEqual(currentContent.key, prevContent.key, "新一轮数据到达后详情 key 必须变化以触发原地刷新");
  assert.match(renderedText(currentContent), /本轮1\.3k.*累计5M.*输出速度100tk\/s.*本轮耗时3s.*模型耗时1s/, "新一轮数据到达后弹窗立即显示更新后的新轮数据");
  assert.ok(c.composerMetricsState.durationTimer != null, "切到运行中的新一轮数据后应启动每秒墙钟读秒");

  // 4) 切换会话 / resetComposerMetrics 仍立即清空并关闭旧浮层。
  c.resetComposerMetrics();
  assert.equal(cleared.at(-1), h.node);
  assert.equal(currentContent, null);

  // 5) 侧边面板 session-aux-controller.js 静态契约：
  //    同步采用 showSnapshot = sameTurn || hasMetricsSnapshot，且无数据时不构造空壳对象、绝不输出 —tk/s 占位。
  const auxSrc = await readFile(new URL("../../assets/harness/features/composer/session-aux-controller.js", import.meta.url), "utf8");
  assert.match(auxSrc, /const value = metricsState\?\.value;/);
  assert.doesNotMatch(auxSrc, /["'`]—tk\/s["'`]/);
  assert.match(auxSrc, /const hasMetricsSnapshot = Boolean\(metricsState\?\.value\);/);
  assert.match(auxSrc, /const showSnapshot = sameTurn \|\| hasMetricsSnapshot;/);
  assert.match(auxSrc, /composerMetricsTimingSummary\(value,\s*\{/);
  assert.match(auxSrc, /const content = showSnapshot \? composerMetricsDetail\(value, timingData\) : null;/);
  // 运行时校验主/侧共享的 composerMetricsTimingSummary 产出平均速度与轮数无障碍说明（并排除 0 速度）。
  const sideSummary = c.composerMetricsTimingSummary(
    c.normalizeComposerMetrics(h.value({ source: "codex-side", tokensPerSecond: null, requestDurationMs: null, timedRequests: null, timedOutputTokens: null, avgTokensPerSecond: 91.6, avgSpeedTurns: 3 })),
    { showSnapshot: true, turnDuration: { durationMs: 4000 } }
  );
  assert.ok(sideSummary.timingData.some(([k, v]) => k === "平均速度" && v === "92tk/s"));
  assert.ok(sideSummary.details.some(line => line.includes("平均速度 92tk/s（3轮均值）")));
  const zeroSummary = c.composerMetricsTimingSummary(
    c.normalizeComposerMetrics(h.value({ source: "codex-side", avgTokensPerSecond: 0, avgSpeedTurns: 1 })),
    { showSnapshot: true }
  );
  assert.ok(!zeroSummary.timingData.some(([k]) => k === "平均速度"), "0 速度不进入侧边或主面板弹窗");
});


test("Token 弹窗本轮耗时按墙钟刷新，工具等待期间保留后端仍能确认的请求前缀", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  let open = false, currentContent = null, hooks = null, patchTarget = null;
  c.composerTooltips = {
    isOpen: target => open && target === h.node,
    setHooks(target, entry) { if (target === h.node) hooks = entry; },
    update(target, text, content) {
      if (target !== h.node) return;
      if (open && currentContent && content?.patch?.(patchTarget, currentContent)) {
        currentContent = content;
      } else {
        currentContent = content;
      }
      h.latestText = text;
    },
    clearContent(target) { if (target === h.node) { open = false; currentContent = null; hooks = null; } },
  };
  // 模拟会话已运行 41分3秒（2463s），而后端旧观测耗时仅 11m13s（673s）。
  h.advance(3_000_000);
  const startMs = c.Date.now() - 2_463_000;
  c.turns.set("turn-current", { id: "turn-current", status: "inProgress", turnStartedAtMs: startMs, items: [] });
  c.syncComposerMetrics();
  h.complete(0, { durationMs: 673_000, outputTokens: 99, timedOutputTokens: 99, requestDurationMs: 1000, generationDurationMs: 207_000 });
  await h.flush();
  assert.match(h.latestText, /本轮耗时 41m3s/, "执行中本轮耗时应与正文已处理墙钟一致，而非停留在 11m13s");
  assert.equal(c.composerMetricsState.durationTimer, null, "弹窗未展开时不启动每秒计时器");

  // 模拟点击展开弹窗：触发 beforeOpen + onOpen，并验证每秒仅原地更新 <b> 不重建弹窗。
  const durationBold = { textContent: "41m3s" };
  patchTarget = { querySelector: sel => sel === '[data-metric-timing="本轮耗时"] b' ? durationBold : null };
  hooks.beforeOpen();
  open = true;
  hooks.onOpen();
  assert.ok(c.composerMetricsState.durationTimer != null, "弹窗展开且运行中应启动每秒读秒计时器");
  const tickId = c.composerMetricsState.durationTimer;
  const tickTask = h.timers.get(tickId);
  h.timers.delete(tickId);
  h.advance(tickTask.delay);
  tickTask.callback();
  assert.equal(durationBold.textContent, "41m4s", "每秒推进应通过 patch 原地更新本轮耗时");
  assert.equal(h.requests.length, 1, "弹窗本地读秒不触发额外统计请求");

  // 关闭弹窗立即停止本地读秒计时器。
  open = false;
  hooks.onClose();
  assert.equal(c.composerMetricsState.durationTimer, null);

  // 新步骤尚无时长，后端只结算已经配对的旧前缀；不能把新增的 7 步输出算进该前缀。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { steps: 27, turnTokens: 3_900_000, outputTokens: 170, timedRequests: 20, timedOutputTokens: 99,
    requestDurationMs: 1000, durationMs: 673_000 });
  await h.flush();
  assert.equal(c.composerMetricsState.value.tokensPerSecond, 99, "仅按配对的 99 个输出 token 和 1 秒计算");
  assert.match(h.text(), /^99tk\/s/);

  // 轮次完成后冻结为终态耗时（不会倒退回旧 metrics.durationMs）；
  // 普通会话转活跃（如发送下一轮或压缩）但未命中 AGY 被动唤醒时，已完成末轮仍保持终态耗时不消失不倒退。
  c.active = false;
  c.turns.set("turn-current", { id: "turn-current", status: "completed", turnStartedAtMs: startMs, turnCompletedAtMs: startMs + 2_500_000, items: [] });
  ++c.messageVersion;
  c.renderComposerMetrics();
  assert.match(h.latestText, /本轮耗时 41m40s/, "轮次完成后应优先使用精确终态起止，不倒退回旧观测耗时");
  c.active = true;
  c.thread = { id: "thread-a" };
  c.renderComposerMetrics();
  assert.match(h.latestText, /本轮耗时 41m40s/, "非被动唤醒时线程转活跃不得抹掉或倒退已完成轮次耗时");
  assert.equal(c.composerMetricsState.durationTimer, null, "已完成轮次在非被动唤醒时不得启动读秒");

  // AGY 被动唤醒复用旧终态末轮时按 passiveStartedAtMs 计时，不沿用旧起点。
  c.thread = { id: "thread-a", passiveActiveTurnId: "turn-current", passiveStartedAtMs: c.Date.now() - 12_000 };
  c.renderComposerMetrics();
  assert.match(h.latestText, /本轮耗时 12s/, "被动唤醒只按 passiveStartedAtMs 计时，不沿用旧 turnStartedAtMs");

  // Codex 流式输出 final_answer 期间（尚无 turnCompletedAtMs），应冻结在 final.startedAtMs - turnStartedAtMs，不回跳到滞后 metrics.durationMs。
  c.thread = { id: "thread-a" };
  c.turns.set("turn-current", {
    id: "turn-current",
    status: "inProgress",
    turnStartedAtMs: startMs,
    items: [{ id: "final-1", type: "agentMessage", phase: "final_answer", text: "最终答复", startedAtMs: startMs + 2_463_000 }],
  });
  ++c.messageVersion;
  c.renderComposerMetrics();
  assert.match(h.latestText, /本轮耗时 41m3s/, "final_answer 流式输出期间应按其起点冻结，不回跳到 11m13s");
});


async function taskPlanScrollHarness() {
  class Node {
    constructor(parent = null) {
      this.parentElement = parent; this.isConnected = true; this.open = true;
      this.clientHeight = 120; this.scrollHeight = 600; this.top = 0; this.listeners = new Map();
      const classes = new Set();
      this.classList = { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) };
    }
    get scrollTop() { return this.top; }
    set scrollTop(value) { this.top = Math.round(Math.max(0, Math.min(this.scrollHeight - this.clientHeight, value))); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    removeEventListener(name, callback) { if (this.listeners.get(name) === callback) this.listeners.delete(name); }
    contains(node) { for (; node; node = node.parentElement) if (node === this) return true; return false; }
    closest() { for (let node = this; node; node = node.parentElement) if (node.plan) return node; return null; }
    getBoundingClientRect() { return this.plan ? { top: 150, bottom: 270 } : { top: 0, bottom: 300 }; }
  }
  let now = 0, scope = 1, frameId = 0;
  const root = new Node(), list = new Node(new Node(root)), frames = new Map(), deltas = [];
  root.clientHeight = 300; root.scrollHeight = 1800; root.scrollTop = 500;
  list.plan = true; list.scrollTop = 160;
  const windowObj = new Node(), documentObj = new Node(); documentObj.hidden = false;
  windowObj.getSelection = () => ({ isCollapsed: true });

  const loader = createHarnessModuleLoader({
    globals: {
      Element: Node,
      window: windowObj,
      document: documentObj,
      performance: { now: () => now },
      getComputedStyle: node => ({ overflowY: node.overflow || "visible", lineHeight: "20px", fontSize: "14px" }),
      requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId; },
      cancelAnimationFrame: id => frames.delete(id),
    },
  });
  registerCleanup(() => loader.dispose());

  const { mountTaskPlanScroll, taskPlanScrollHandled } = await loader.importModule("features/conversation/task-plan-scroll.js");
  const controller = mountTaskPlanScroll(root, { getScope: () => scope, onConversationScroll: delta => deltas.push(delta) });
  registerCleanup(() => { try { controller.dispose(); } catch {} });

  const wheel = (deltaY, options = {}) => {
    const event = { target: list, deltaY, deltaX: 0, deltaMode: 0, cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, ...options };
    root.listeners.get("wheel")?.(event); return event;
  };
  const touch = (type, y, options = {}) => {
    const event = { target: list, touches: type === "touchend" ? [] : [{ identifier: 1, clientX: 80, clientY: y }],
      defaultPrevented: false, ...options };
    root.listeners.get(type)?.(event); return event;
  };
  return { root, list, window: windowObj, document: documentObj, frames, deltas, controller, wheel, touch,
    advance: ms => { now += ms; }, nextScope: () => { ++scope; },
    frame() { now += 16; const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(now)); },
    handled: event => taskPlanScrollHandled(event), node: parent => new Node(parent) };
}


test("任务清单滚轮交接保持位移总量，交接后固定会话，停顿和换会话重新判断", async () => {
  const h = await taskPlanScrollHarness();
  h.list.scrollTop = 460;
  assert.equal(h.wheel(80).defaultPrevented, true);
  assert.equal(h.list.scrollTop, 480); assert.equal(h.root.scrollTop, 560);
  assert.deepEqual(h.deltas, [60]);
  h.wheel(-40);
  assert.equal(h.list.scrollTop, 480); assert.equal(h.root.scrollTop, 520);
  h.advance(251); h.wheel(-40);
  assert.equal(h.list.scrollTop, 440); assert.equal(h.root.scrollTop, 520);
  h.list.scrollTop = 460; h.wheel(80);
  h.nextScope(); h.wheel(-40);
  assert.equal(h.list.scrollTop, 440, "新会话不能继承前次交给外层的状态");
  h.controller.dispose();
});


test("任务清单累计触控板小数像素，按行和页换算，保留缩放与其他滚动控件", async () => {
  const h = await taskPlanScrollHarness();
  for (let index = 0; index < 4; index++) h.wheel(0.25);
  assert.equal(h.list.scrollTop, 161, "不能把四次小数位移都舍入丢弃");
  h.wheel(2, { deltaMode: 1 }); assert.equal(h.list.scrollTop, 201);
  h.wheel(1, { deltaMode: 2 }); assert.equal(h.list.scrollTop, 321);
  for (const options of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true },
    { deltaX: 100 }, { cancelable: false }, { defaultPrevented: true }]) {
    const before = h.list.scrollTop;
    const event = h.wheel(40, options);
    assert.equal(h.list.scrollTop, before); assert.equal(h.handled(event), false);
  }
  const code = h.node(h.root); code.overflow = "auto";
  assert.equal(h.wheel(50, { target: code }).defaultPrevented, false);
  assert.equal(h.root.scrollTop, 500);
  h.controller.dispose();
});


test("任务清单触摸越过起始边界只交接后段位移，惯性不能跨会话继续", async () => {
  const h = await taskPlanScrollHarness();
  h.touch("touchstart", 240); h.advance(16);
  const first = h.touch("touchmove", 200);
  assert.equal(h.list.scrollTop, 200); assert.equal(h.root.scrollTop, 500);
  assert.equal(h.handled(first), true);
  h.advance(16); h.touch("touchmove", 100);
  assert.equal(h.list.scrollTop, 250); assert.equal(h.root.scrollTop, 550);
  assert.deepEqual(h.deltas, [50]);
  h.advance(16); h.touch("touchmove", 120);
  assert.equal(h.list.scrollTop, 250); assert.equal(h.root.scrollTop, 530);
  h.touch("touchend"); assert.equal(h.frames.size, 1);
  h.nextScope(); h.frame();
  assert.equal(h.frames.size, 0); assert.equal(h.root.scrollTop, 530);
  h.controller.dispose();
});


test("任务清单正文起始滚动不被清单接管，释放后撤销所有手势监听", async () => {
  const h = await taskPlanScrollHarness();
  const event = h.wheel(40, { target: h.root });
  assert.equal(event.defaultPrevented, false);
  h.root.scrollTop += 40; h.wheel(80);
  assert.equal(h.list.scrollTop, 160); assert.equal(h.root.scrollTop, 620);
  h.controller.dispose();
  assert.equal(h.root.classList.contains("task-plan-scroll-enabled"), false);
  assert.equal(h.root.listeners.size, 0);
  assert.equal(h.window.listeners.size, 0);
  assert.equal(h.document.listeners.size, 0);
});


test("会话实例接入方式、WebSocket 开关、删除 Codex 记忆与本机专属 API 设置入口边界", async () => {
  const mountScenario = mountInstanceSettingsScenario;

  // 1. 远程网页端 API 模式（有名称时优先显示名称），绝不显示「设置」入口；官方接入 WebSocket 开关只读。
  const remoteNamed = await mountScenario({
    desktopCapability: false,
    connection: { mode: "api", apiName: "我的中转", apiUrl: "http://127.0.0.1:45221/v1", canConfigureApi: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。" },
  });
  assert.equal(remoteNamed.page.querySelector(".instance-identity-api-name")?.textContent, "我的中转");
  assert.equal(remoteNamed.page.querySelector(".instance-identity-url"), null);
  assert.equal(remoteNamed.page.querySelector(".instance-api-entry-btn"), null, "远程端必须隐藏 API 设置按钮");
  assert.equal(remoteNamed.findById("settings-general-websocket-probe"), null, "不再渲染 WebSocket 探测按钮");
  assert.equal(remoteNamed.findById("settings-general-responsesWebsocketEnabled")?.disabled, true);
  remoteNamed.mounted.dispose();

  // 2. 本机端 API 模式（无名称回退 URL），显示「设置」按钮并进入独立 API 设置页；自定义 provider 直接开关 WebSocket，并支持删除记忆确认。
  const desktopUnnamed = await mountScenario({
    desktopCapability: true,
    connection: { mode: "api", apiName: "", apiUrl: "https://api.example.com/v1", canConfigureApi: true },
    websocket: { state: "custom", enabled: false, canToggle: true, message: "" },
    memories: true,
  });
  assert.equal(desktopUnnamed.page.querySelector(".instance-identity-url")?.textContent, "https://api.example.com/v1");
  assert.equal(desktopUnnamed.findById("settings-general-memoriesAllowTools")?.disabled, false, "开启记忆总开关后工具记忆开关可用");
  assert.equal(desktopUnnamed.findById("settings-general-threadStoreCompression")?.type, "checkbox", "压缩本地聊天历史渲染为开关");

  // 直接切换 WebSocket 开关保存 supports_websockets，无需探测。
  const wsSwitch = desktopUnnamed.findById("settings-general-responsesWebsocketEnabled");
  assert.equal(wsSwitch?.disabled, false);
  wsSwitch.checked = true;
  wsSwitch.onchange();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(desktopUnnamed.apiCalls.some(call => call.payload.operation === "save" && call.payload.settings?.responsesWebsocketEnabled === true));
  assert.equal(desktopUnnamed.findById("settings-general-responsesWebsocketEnabled")?.checked, true);

  // 点击「删除」按钮经二次危险确认后调用 resetMemories。
  desktopUnnamed.findById("settings-general-resetMemories").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(desktopUnnamed.confirms.length, 1);
  assert.equal(desktopUnnamed.confirms[0].danger, true);
  assert.ok(desktopUnnamed.apiCalls.some(call => call.payload.operation === "resetMemories"));

  // 点击本机端「设置」按钮进入独立 API 设置页，隐藏主视图、同步外层顶部标题并挂载 API 视图。
  const entryBtn = desktopUnnamed.findById("settings-general-api-entry");
  assert.ok(entryBtn && !entryBtn.disabled);
  entryBtn.click();
  assert.equal(desktopUnnamed.mountedApiViews.length, 1);
  assert.equal(desktopUnnamed.mountedApiViews[0].titleElement, desktopUnnamed.apiTitleElement);
  assert.deepEqual(desktopUnnamed.apiHeaderEvents, [{ backend: "codex", label: "Codex" }]);
  assert.equal(desktopUnnamed.page.querySelector(".instance-settings-main-view")?.hidden, true);
  assert.equal(desktopUnnamed.page.querySelector(".instance-settings-api-view")?.hidden, false);
  desktopUnnamed.mountedApiViews[0].onBack();
  assert.equal(desktopUnnamed.page.querySelector(".instance-settings-main-view")?.hidden, false);
  assert.equal(desktopUnnamed.page.querySelector(".instance-settings-api-view")?.hidden, true);
  assert.deepEqual(desktopUnnamed.apiHeaderEvents, [{ backend: "codex", label: "Codex" }, null]);

  // 再次进入后点击保存或销毁页面，均应同步还原外层标题状态。
  entryBtn.click();
  assert.deepEqual(desktopUnnamed.apiHeaderEvents.at(-1), { backend: "codex", label: "Codex" });
  desktopUnnamed.mountedApiViews[1].onSaved();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(desktopUnnamed.apiHeaderEvents.at(-1), null);
  desktopUnnamed.findById("settings-general-api-entry").click();
  assert.deepEqual(desktopUnnamed.apiHeaderEvents.at(-1), { backend: "codex", label: "Codex" });
  desktopUnnamed.mounted.dispose();
  assert.equal(desktopUnnamed.apiHeaderEvents.at(-1), null);

  // 3. Antigravity 不支持 API 模式接入与设置：即使本机端且收到异常 API 响应，仍绝不展示 API 接入行或「设置」按钮。
  const agyDesktop = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "api", apiName: "非法中转", apiUrl: "https://api.example.com/v1", email: "user@example.com", plan: "Pro", canConfigureApi: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
  });
  assert.equal(agyDesktop.page.querySelector(".instance-identity-api-name"), null, "Antigravity 不得渲染 API 名称");
  assert.equal(agyDesktop.page.querySelector(".instance-identity-url"), null, "Antigravity 不得渲染 API 地址");
  assert.equal(agyDesktop.page.querySelector(".instance-api-entry-btn"), null, "Antigravity 不得展示 API 设置入口按钮");
  assert.equal(agyDesktop.page.querySelector(".instance-identity-email")?.textContent, "use***@example.com");
  agyDesktop.mounted.dispose();

  // 4. 方案 B：未登录、未接入 API 时，本机桌面端 Codex 提供「API 接入」+「账号登录」，Antigravity 仅提供「登录」，远程端只读无按钮。
  const codexUnconfigured = await mountScenario({
    desktopCapability: true,
    backend: "codex",
    instanceId: "codex:local",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: true, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
  });
  assert.equal(codexUnconfigured.page.querySelector(".instance-identity-hint")?.textContent, "尚未登录账号或配置 API，任选一种方式接入。");
  assert.ok(codexUnconfigured.findById("settings-general-api-entry"), "未接入 Codex 应显示 API 接入按钮");
  assert.ok(codexUnconfigured.findById("settings-general-login-entry"), "未接入 Codex 应显示账号登录按钮");
  codexUnconfigured.findById("settings-general-api-entry").click();
  assert.equal(codexUnconfigured.mountedApiViews.length, 1, "未接入 Codex 点击 API 接入应进入独立 API 设置页");
  codexUnconfigured.mountedApiViews[0].onBack();
  codexUnconfigured.findById("settings-general-login-entry").click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(codexUnconfigured.apiCalls.some(call => call.payload.operation === "login" && call.payload.instanceId === "codex:local"));
  codexUnconfigured.mounted.dispose();

  const agyUnconfigured = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-elves-us",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
  });
  assert.equal(agyUnconfigured.page.querySelector(".instance-identity-hint")?.textContent, "尚未登录账号，登录后即可使用此实例。");
  assert.equal(agyUnconfigured.findById("settings-general-api-entry"), null, "未登录 Antigravity 不得显示 API 接入按钮");
  assert.ok(agyUnconfigured.findById("settings-general-login-entry"), "未登录 Antigravity 应显示登录按钮");
  agyUnconfigured.mounted.dispose();

  const remoteUnconfigured = await mountScenario({
    desktopCapability: false,
    backend: "claude",
    instanceId: "claude:wsl:wsl-elves-us",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
  });
  assert.equal(remoteUnconfigured.findById("settings-general-api-entry"), null, "远程端不得显示 API 接入按钮");
  assert.equal(remoteUnconfigured.findById("settings-general-login-entry"), null, "远程端不得显示登录按钮");
  assert.equal(remoteUnconfigured.page.querySelector(".instance-identity-value")?.children?.[0]?.textContent, "未接入");
  assert.equal(remoteUnconfigured.page.querySelector(".instance-identity-hint")?.textContent, "请在本机桌面端完成账号登录或 API 接入。");
  remoteUnconfigured.mounted.dispose();

  // 5. Antigravity 触发登录前检测需要首次引导：弹窗取消时不得拉起终端；弹窗确认后以 confirmOnboarding=true 启动纯 agy 并进入登录与引导等待态。
  let confirmDuringDisabled = null;
  const agyNeedOnboardingCancel = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-elves-us",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onLoginApi: async payload => {
      assert.equal(payload.confirmOnboarding, undefined, "取消引导后不得二次发送 confirmOnboarding");
      return {
        ok: true,
        launched: false,
        onboardingRequired: true,
        instanceLabel: "WSL wsl-elves-us",
        command: "wsl.exe -d wsl-elves-us -u elves-test -- agy",
        message: "当前 Antigravity 实例（WSL wsl-elves-us）尚未完成 CLI 首次引导。",
      };
    },
    onConfirm: async () => {
      confirmDuringDisabled = agyNeedOnboardingCancel.findById("settings-general-login-entry")?.disabled;
      return false;
    },
  });
  agyNeedOnboardingCancel.findById("settings-general-login-entry").click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(confirmDuringDisabled, true, "引导确认弹窗打开期间登录按钮应保持禁用");
  assert.equal(agyNeedOnboardingCancel.confirms.length, 1, "未完成引导时应弹出引导确认弹窗");
  assert.equal(agyNeedOnboardingCancel.confirms[0].title, "需要先完成 Antigravity 首次引导");
  assert.match(agyNeedOnboardingCancel.confirms[0].msg, /WSL wsl-elves-us/);
  assert.equal(agyNeedOnboardingCancel.confirms[0].action, "打开终端完成登录与引导");
  assert.equal(agyNeedOnboardingCancel.confirms[0].danger, false);
  assert.equal(agyNeedOnboardingCancel.confirms[0].className, "agy-onboarding-confirmation");
  assert.equal(
    agyNeedOnboardingCancel.apiCalls.filter(call => call.payload.operation === "login").length,
    1,
    "取消弹窗后不得发起第二次登录启动请求"
  );
  assert.equal(agyNeedOnboardingCancel.findById("settings-general-login-entry")?.disabled, false, "取消后应恢复登录按钮可用");
  assert.equal(
    agyNeedOnboardingCancel.page.querySelector(".instance-identity-hint")?.textContent,
    "尚未登录账号，登录后即可使用此实例。"
  );
  agyNeedOnboardingCancel.mounted.dispose();

  const agyNeedOnboardingConfirm = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-elves-us",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onLoginApi: async payload => {
      if (!payload.confirmOnboarding) {
        return {
          ok: true,
          launched: false,
          onboardingRequired: true,
          instanceLabel: "WSL wsl-elves-us",
          command: "wsl.exe -d wsl-elves-us -u elves-test -- agy",
        };
      }
      return {
        ok: true,
        launched: true,
        onboarding: true,
        command: "agy",
        message: "已在终端启动 agy，请依次完成登录与首次引导并退出关闭窗口，页面将自动刷新。",
      };
    },
    onConfirm: async () => true,
  });
  agyNeedOnboardingConfirm.findById("settings-general-login-entry").click();
  await new Promise(resolve => setTimeout(resolve, 15));
  const confirmLoginCalls = agyNeedOnboardingConfirm.apiCalls.filter(call => call.payload.operation === "login");
  assert.equal(confirmLoginCalls.length, 2, "确认引导弹窗后应自动发起带 confirmOnboarding=true 的第二次登录请求");
  assert.equal(confirmLoginCalls[0].payload.confirmOnboarding, undefined);
  assert.equal(confirmLoginCalls[1].payload.confirmOnboarding, true);
  assert.equal(agyNeedOnboardingConfirm.confirms.length, 1);
  assert.equal(
    agyNeedOnboardingConfirm.page.querySelector(".instance-identity-hint")?.textContent,
    "已在终端启动 agy，完成登录与引导后将自动刷新，也可点击重新读取。"
  );
  assert.ok(
    agyNeedOnboardingConfirm.notices.some(n => !n.isError && n.text.includes("请依次完成登录与首次引导")),
    "拉起纯 agy 后应展示登录与引导提示"
  );
  // 模拟外部登录与引导完成后刷新设置页，接入方式应自动收敛为已登录状态。
  agyNeedOnboardingConfirm.setConnection({ authenticated: true, canLogin: false, email: "tester@example.com", plan: "Pro" });
  await agyNeedOnboardingConfirm.mounted.show(true);
  assert.equal(agyNeedOnboardingConfirm.page.querySelector(".instance-identity-email")?.textContent, "tes***@example.com");
  agyNeedOnboardingConfirm.mounted.dispose();

  // 6. 已完成首次引导的 Antigravity 点击登录直接启动 agy acp --login，不弹出确认弹窗。
  const agyOnboarded = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onLoginApi: async () => ({
      ok: true,
      launched: true,
      onboarding: false,
      command: "agy acp --login",
      message: "已在终端启动 agy acp --login，完成登录后页面将自动刷新。",
    }),
  });
  agyOnboarded.findById("settings-general-login-entry").click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(agyOnboarded.confirms.length, 0, "已完成引导的 Antigravity 不得弹出引导确认弹窗");
  assert.equal(
    agyOnboarded.page.querySelector(".instance-identity-hint")?.textContent,
    "已在终端启动 agy acp --login，完成登录后将自动刷新，也可点击重新读取。"
  );
  agyOnboarded.mounted.dispose();

  // 7. 弹窗等待期间外部刷新已变为已登录时，即便确认弹窗返回 true 也不得再拉起终端。
  let resolveDeferredConfirm = null;
  const agyExternalLoginWhileConfirming = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-elves-us",
    connection: { mode: "account", authenticated: false, apiName: "", apiUrl: "", email: null, plan: null, canConfigureApi: false, canLogin: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onLoginApi: async () => ({
      ok: true,
      launched: false,
      onboardingRequired: true,
      instanceLabel: "WSL wsl-elves-us",
      command: "wsl.exe -d wsl-elves-us -u elves-test -- agy",
    }),
    onConfirm: () => new Promise(resolve => { resolveDeferredConfirm = resolve; }),
  });
  agyExternalLoginWhileConfirming.findById("settings-general-login-entry").click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(typeof resolveDeferredConfirm, "function", "应进入确认弹窗等待态");
  agyExternalLoginWhileConfirming.setConnection({ authenticated: true, canLogin: false, email: "done@example.com", plan: "Pro" });
  await agyExternalLoginWhileConfirming.mounted.show(true);
  resolveDeferredConfirm(true);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(
    agyExternalLoginWhileConfirming.apiCalls.filter(call => call.payload.operation === "login").length,
    1,
    "弹窗期间已登录时不得再二次请求拉起终端"
  );
  assert.equal(agyExternalLoginWhileConfirming.page.querySelector(".instance-identity-email")?.textContent, "don***@example.com");
  agyExternalLoginWhileConfirming.mounted.dispose();

  // 8. Antigravity 1.5.28+ 本机桌面端退出登录（canLogout=true）：取消弹窗不调 logout；确认后调用 operation="logout" 并切回未登录；远程端/旧版严格隐藏按钮。
  const agyLogoutCancel = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "account", authenticated: true, apiName: "", apiUrl: "", email: "user@example.com", plan: "Ultra", canConfigureApi: false, canLogin: false, canLogout: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onConfirm: async () => false,
  });
  const logoutBtnCancel = agyLogoutCancel.findById("settings-general-logout-entry");
  assert.ok(logoutBtnCancel, "本机桌面端已登录且 canLogout=true 的 Antigravity 应显示退出登录按钮");
  logoutBtnCancel.click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(agyLogoutCancel.confirms.length, 1);
  assert.equal(agyLogoutCancel.confirms[0].danger, true);
  assert.equal(agyLogoutCancel.confirms[0].action, "退出登录");
  assert.equal(agyLogoutCancel.apiCalls.filter(call => call.payload.operation === "logout").length, 0, "取消确认后不得调用 logout");
  agyLogoutCancel.mounted.dispose();

  const agyLogoutConfirm = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "account", authenticated: true, apiName: "", apiUrl: "", email: "user@example.com", plan: "Ultra", canConfigureApi: false, canLogin: false, canLogout: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onConfirm: async () => true,
    onLogoutApi: async () => {
      agyLogoutConfirm.setConnection({ authenticated: false, email: null, plan: null, canLogin: true, canLogout: false });
      return { ok: true, loggedOut: true, message: "已退出 Antigravity 账号登录。" };
    },
  });
  agyLogoutConfirm.findById("settings-general-logout-entry").click();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(agyLogoutConfirm.apiCalls.filter(call => call.payload.operation === "logout").length, 1);
  assert.ok(agyLogoutConfirm.notices.some(n => !n.isError && n.text.includes("已退出 Antigravity 账号登录")));
  assert.equal(agyLogoutConfirm.findById("settings-general-logout-entry"), null, "退出成功后不应再展示退出登录按钮");
  assert.ok(agyLogoutConfirm.findById("settings-general-login-entry"), "退出成功后应原地切回登录按钮");
  agyLogoutConfirm.mounted.dispose();

  const agyRemoteNoLogout = await mountScenario({
    desktopCapability: false,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "account", authenticated: true, apiName: "", apiUrl: "", email: "user@example.com", plan: "Ultra", canConfigureApi: false, canLogin: false, canLogout: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
  });
  assert.equal(agyRemoteNoLogout.findById("settings-general-logout-entry"), null, "远程端即使收到 canLogout=true 也不得展示退出登录按钮");
  agyRemoteNoLogout.mounted.dispose();

  // 9. Antigravity 退出登录进行中锁定实例切换与重新读取；退出成功但后续 refresh(true) 失败时，
  //    必须已清除缓存并原地收敛为未登录按钮，绝不残留旧邮箱或误报退出失败。
  let resolveDeferredLogout = null;
  let failReadsAfterLogout = false;
  const agyLogoutBusyAndRefreshFail = await mountScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    connection: { mode: "account", authenticated: true, apiName: "", apiUrl: "", email: "stale@example.com", plan: "Ultra", canConfigureApi: false, canLogin: false, canLogout: true },
    websocket: { state: "official", enabled: true, canToggle: false, message: "" },
    onConfirm: async () => true,
    onLogoutApi: () => new Promise(resolve => {
      resolveDeferredLogout = () => {
        failReadsAfterLogout = true;
        resolve({ ok: true, loggedOut: true, message: "已退出 Antigravity 账号登录。" });
      };
    }),
    onReadApi: async (_payload, makeRecord) => {
      if (failReadsAfterLogout) throw new Error("模拟网络抖动");
      return makeRecord();
    },
  });
  agyLogoutBusyAndRefreshFail.findById("settings-general-logout-entry").click();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(typeof resolveDeferredLogout, "function", "应进入 logging_out 异步请求窗口");
  const instanceSelect = agyLogoutBusyAndRefreshFail.findById("settings-general-instance");
  const reloadBtn = agyLogoutBusyAndRefreshFail.page
    .querySelectorAll("button")
    .find(btn => btn.getAttribute("aria-label") === "重新读取当前实例设置");
  assert.equal(instanceSelect?.disabled, true, "logging_out 期间必须锁定实例切换下拉");
  assert.equal(reloadBtn?.disabled, true, "logging_out 期间必须锁定重新读取按钮");
  resolveDeferredLogout();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(agyLogoutBusyAndRefreshFail.readCacheRemoved.length >= 1, "退出成功后必须清除持久化缓存");
  assert.deepEqual(
    agyLogoutBusyAndRefreshFail.modelCatalogInvalidations.at(-1),
    { scope: "local", opts: { mode: "hard", instanceId: "antigravity:local", notifySidePanes: true } },
    "退出成功后必须按授权 scope 与目标 instanceId 硬失效模型目录缓存"
  );
  assert.equal(agyLogoutBusyAndRefreshFail.findById("settings-general-logout-entry"), null, "refresh 失败也不得残留退出按钮");
  assert.equal(agyLogoutBusyAndRefreshFail.page.querySelector(".instance-identity-email"), null, "refresh 失败也不得残留旧账号邮箱");
  const loginAfterRefreshFail = agyLogoutBusyAndRefreshFail.findById("settings-general-login-entry");
  assert.ok(loginAfterRefreshFail, "退出成功后即使 refresh 失败也应收敛展示登录按钮");
  assert.equal(loginAfterRefreshFail.disabled, false, "logout 成功后即使 refresh(true) 失败，登录按钮也必须保持可点击");
  assert.equal(
    agyLogoutBusyAndRefreshFail.notices.some(n => n.isError && n.text.includes("退出登录失败")),
    false,
    "logout 已成功后 refresh 失败不得误弹退出登录失败提示"
  );
  assert.equal(instanceSelect?.disabled, false, "退出收尾后应恢复实例切换下拉");
  assert.equal(reloadBtn?.disabled, false, "退出收尾后应恢复重新读取按钮");
  agyLogoutBusyAndRefreshFail.mounted.dispose();
});


test("Claude 本机独立 API 设置页采用单表合并模型映射（4 档固定角色 + 自定义追加行 + 鉴权切换）", async () => {
  const apiPageCode = await readFile(new URL("../../assets/harness/features/settings/instance-api-settings.js", import.meta.url), "utf8");

  const makeNode = (tag, cls = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const styleVars = {};
    const node = {
      tagName: String(tag).toUpperCase(),
      className: cls,
      textContent: text,
      value: "",
      type: "",
      checked: false,
      hidden: false,
      disabled: false,
      required: false,
      spellcheck: true,
      noValidate: false,
      autocomplete: "",
      maxLength: 0,
      placeholder: "",
      id: "",
      name: "",
      tabIndex: 0,
      title: "",
      dataset: {},
      style: {
        setProperty(k, v) { styleVars[k] = v; },
        removeProperty(k) { delete styleVars[k]; },
      },
      children: [],
      parentNode: null,
      isConnected: true,
      classList: {
        add(...names) { node.className = [...new Set([...node.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove(...names) { node.className = node.className.split(/\s+/).filter(c => c && !names.includes(c)).join(" "); },
        contains(name) { return node.className.split(/\s+/).includes(name); },
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          const child = typeof item === "string" ? makeNode("#text", "", item) : item;
          child.parentNode = node;
          node.children.push(child);
        }
      },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      remove() {
        if (node.parentNode) {
          const idx = node.parentNode.children.indexOf(node);
          if (idx >= 0) node.parentNode.children.splice(idx, 1);
          node.parentNode = null;
        }
        node.isConnected = false;
      },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === node) return true; cur = cur.parentNode; }
        return false;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter(item => item !== fn));
      },
      focus() {},
      getBoundingClientRect() { return { left: 100, top: 200, right: 320, bottom: 236, width: 220, height: 36 }; },
      click() {
        if (node.disabled) return;
        const ev = { target: node, preventDefault() {} };
        if (typeof node.onclick === "function") node.onclick(ev);
        for (const fn of [...(listeners.get("click") || [])]) fn(ev);
      },
      querySelectorAll(sel) {
        const out = [];
        const match = el => {
          if (sel === "input, button") return el.tagName === "INPUT" || el.tagName === "BUTTON";
          if (sel === "tr") return el.tagName === "TR";
          if (sel === "tr:last-child input[data-field='request']") return false;
          if (sel.startsWith(".")) return el.className.split(/\s+/).includes(sel.slice(1));
          const attrMatch = sel.match(/^([a-z]+)\[data-field='([^']+)'\]$/);
          if (attrMatch) return el.tagName === attrMatch[1].toUpperCase() && el.dataset.field === attrMatch[2];
          return el.tagName === sel.toUpperCase();
        };
        const walk = cur => {
          for (const c of cur.children) {
            if (match(c)) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      querySelector(sel) {
        if (sel === "tr:last-child input[data-field='request']") {
          const rows = node.querySelectorAll("tr");
          const last = rows[rows.length - 1];
          return last ? last.querySelector("input[data-field='request']") : null;
        }
        return node.querySelectorAll(sel)[0] || null;
      },
    };
    return node;
  };

  // 1-3. 正常读取、交互与提交
  {
    const body = makeNode("body");
    const container = makeNode("div", "instance-settings-api-view");
    body.append(container);
    const documentObj = {
      body,
      createElement: tag => makeNode(tag),
      createTextNode: text => makeNode("#text", "", text),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
    };
    const apiCalls = [];
    const savedResults = [];
    const notices = [];
    const loader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => null,
          element: (tag, cls = "", text = "") => makeNode(tag, cls, text),
          button: (label, aria, onClick, cls = "") => {
            const b = makeNode("button", cls, label);
            b.type = "button";
            if (aria) b.setAttribute("aria-label", aria);
            b.onclick = onClick;
            return b;
          },
        },
        "ui/icons.js": { icon: name => makeNode("span", "ui-icon", name) },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/notice.js": { notice: (msg, isErr) => notices.push({ msg, isErr: !!isErr }) },
        "features/api.js": {
          api: async (endpoint, payload) => {
            apiCalls.push({ endpoint, payload: JSON.parse(JSON.stringify(payload)) });
            if (payload.operation === "read") {
              return {
                ok: true,
                instanceId: "claude:wsl:test",
                backend: "claude",
                revision: "rev-claude-1",
                preferenceRevision: "pref-claude-1",
                name: "中转 Claude",
                url: "https://gateway.example.com",
                key: "sk-ant-preview",
                authMode: "auth_token",
                mappings: [
                  { role: "sonnet", alias: "GPT 6.1 Sol", request: "gpt-6.1-sol", supports1m: true },
                  { role: "opus", alias: "GPT 6.1 Sol", request: "gpt-6.1-sol", supports1m: true },
                  { role: "fable", alias: "", request: "", supports1m: false },
                  { role: "haiku", alias: "", request: "", supports1m: false },
                ],
                modelChoices: [
                  { model: "gpt-6.1-sol", context: 1000000 },
                  { model: "deepseek-reasoner", context: 128000 },
                ],
              };
            }
            return { ok: true, updated: true };
          },
        },
      },
      globals: {
        document: documentObj,
        window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {}, setTimeout },
      },
    });
    registerCleanup(() => loader.dispose());

    const apiMod = await loader.importModule("features/settings/instance-api-settings.js");
    let focusedOuterTitle = false;
    const outerTitle = makeNode("h3", "appearance-panel-title", "API 设置");
    outerTitle.id = "appearance-types-title";
    outerTitle.focus = () => { focusedOuterTitle = true; };
    const view = apiMod.mountInstanceApiSettings({
      container,
      instanceId: "claude:wsl:test",
      instanceLabel: "Claude · WSL",
      backend: "claude",
      titleElement: outerTitle,
      onSaved: res => savedResults.push(res),
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    // 1. 渲染验证：方案 B 子页不再渲染重复内部标题与副标题，直接由面包屑进入表单；4 行固定角色（无删除按钮），标题为「模型映射」。
    assert.equal(container.querySelector(".instance-api-heading"), null, "子页不再渲染重复的内部 API 设置标题区");
    assert.equal(container.querySelector("h3"), null, "子页内部不得出现第二个 API 设置标题");
    assert.ok(container.querySelector(".instance-api-breadcrumb"), "子页保留顶部返回面包屑");
    assert.equal(container.querySelector(".instance-api-settings-page")?.getAttribute("aria-labelledby"), "appearance-types-title");
    assert.equal(focusedOuterTitle, true, "读取完成后焦点应移至外层顶部主标题");
    const tbody = container.querySelector("tbody");
    const initialRows = tbody.querySelectorAll("tr");
    assert.equal(initialRows.length, 4);
    assert.deepEqual(
      initialRows.map(r => r.dataset.role),
      ["sonnet", "opus", "fable", "haiku"],
    );
    assert.equal(tbody.querySelectorAll(".instance-api-remove-btn").length, 0, "固定 4 档角色不可删除");
    assert.equal(container.querySelector(".instance-api-map-table") !== null, true);
    assert.equal(container.querySelector(".instance-api-map-desc"), null, "模型映射不显示描述信息");
    assert.deepEqual(
      container.querySelector(".instance-api-map-table").querySelectorAll("th").map(th => th.textContent),
      ["模型角色", "菜单显示名", "实际请求模型", "支持 1M", ""],
    );

    // 2. 切换鉴权方式为 api_key，点「手动添加」追加 1 行自定义模型并从组合框选择 deepseek-reasoner。
    const apiKeyAuthBtn = container.querySelectorAll(".instance-api-auth-btn").find(b => b.dataset.authMode === "api_key");
    assert.ok(apiKeyAuthBtn);
    apiKeyAuthBtn.click();
    assert.equal(apiKeyAuthBtn.getAttribute("aria-pressed"), "true");

    const addBtn = container.querySelectorAll(".instance-api-btn").find(b => b.getAttribute("aria-label") === "手动添加模型");
    assert.ok(addBtn);
    addBtn.click();
    const rowsAfterAdd = tbody.querySelectorAll("tr");
    assert.equal(rowsAfterAdd.length, 5);
    assert.equal(rowsAfterAdd[4].dataset.role, "custom");
    assert.equal(rowsAfterAdd[4].classList.contains("is-custom-first"), true);
    assert.equal(tbody.querySelectorAll(".instance-api-remove-btn").length, 1);

    const customReq = rowsAfterAdd[4].querySelector("input[data-field='request']");
    const customAlias = rowsAfterAdd[4].querySelector("input[data-field='alias']");
    const custom1m = rowsAfterAdd[4].querySelector("input[data-field='supports1m']");
    assert.equal(customReq.getAttribute("aria-controls"), "instance-api-model-listbox");
    customReq.onfocus();
    const comboOptions = body.querySelectorAll(".instance-api-model-option");
    const dsOption = comboOptions.find(opt => opt.textContent === "deepseek-reasoner");
    assert.ok(dsOption, "实际请求模型组合框应展示预设候选");
    // 键盘高亮同步 aria-activedescendant，Esc 先收起下拉菜单而非直接关页。
    customReq.onkeydown({ key: "ArrowDown", isComposing: false, preventDefault() {} });
    assert.equal(customReq.getAttribute("aria-activedescendant"), "instance-api-model-opt-0");
    assert.equal(view.handleEscape(), true);
    assert.equal(customReq.getAttribute("aria-expanded"), "false");
    assert.equal(customReq.getAttribute("aria-activedescendant"), null);
    customReq.onfocus();
    const dsOption2 = body.querySelectorAll(".instance-api-model-option").find(opt => opt.textContent === "deepseek-reasoner");
    dsOption2.onmousedown({ preventDefault() {} });
    assert.equal(customReq.value, "deepseek-reasoner");
    assert.equal(customAlias.value, "deepseek-reasoner", "空显示名应跟随组合框选择同步填入");
    custom1m.checked = false;
    custom1m.onchange();

    // 3. 提交表单，确认发送 authMode 与完整 5 行 mappings（不发送 Codex 的 models），且保存按钮保持稳定标签占位不撑宽。
    const form = container.querySelector("form");
    const saveButton = form.querySelectorAll(".instance-api-btn").find(b => b.classList.contains("primary"));
    assert.equal(saveButton.querySelector(".instance-api-btn-label")?.textContent, "保存");
    await form.onsubmit({ preventDefault() {} });
    const saveCall = apiCalls.find(c => c.payload.operation === "save");
    assert.ok(saveCall, "校验通过应触发保存请求");
    assert.equal(saveCall.payload.authMode, "api_key");
    assert.equal(saveCall.payload.models, undefined);
    assert.equal(saveCall.payload.mappings.length, 5);
    assert.deepEqual(saveCall.payload.mappings[4], {
      role: "custom",
      alias: "deepseek-reasoner",
      request: "deepseek-reasoner",
      supports1m: false,
    });
    assert.equal(savedResults.length, 1);
    view.dispose();
    loader.dispose();
  }

  // 4. 初始读取失败：遵循 DESIGN.md 第 9.1 节隐藏空表单并展示错误缺省状态，支持点击重试恢复表单。
  {
    let readAttempt = 0;
    const errContainer = makeNode("div");
    const errBody = makeNode("body");
    const errLoader = createHarnessModuleLoader({
      mocks: {
        "ui/dom.js": {
          $: () => null,
          element(tag, className, text) {
            return makeNode(tag, className || "", text === undefined ? "" : String(text));
          },
          button(text, aria, onClick, className) {
            const node = makeNode("button", className || "", text || "");
            node.type = "button";
            if (aria) node.setAttribute("aria-label", aria);
            if (onClick) node.onclick = onClick;
            return node;
          },
        },
        "ui/icons.js": {
          icon: name => {
            const node = makeNode("span", "ui-icon");
            node.dataset.icon = name;
            return node;
          },
        },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/notice.js": { notice: noop },
        "features/api.js": {
          api: async (_endpoint, payload) => {
            if (payload.operation === "read") {
              readAttempt += 1;
              if (readAttempt === 1) throw new Error("WSL 实例配置暂不可达");
              return {
                ok: true,
                instanceId: "claude:wsl:test",
                backend: "claude",
                revision: "rev-2",
                preferenceRevision: "pref-2",
                name: "重试成功",
                url: "https://gateway.example.com",
                key: "sk-ant-retry",
                authMode: "auth_token",
                mappings: [{ role: "sonnet", alias: "GPT", request: "gpt-6.1-sol", supports1m: true }],
                modelChoices: [],
              };
            }
            return { ok: true, updated: true };
          },
        },
      },
      globals: {
        document: {
          body: errBody,
          createElement: tag => makeNode(tag),
          createTextNode: text => makeNode("#text", "", String(text ?? "")),
          querySelector: () => null,
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          innerHeight: 900,
          innerWidth: 1280,
          setTimeout: fn => fn(),
          addEventListener() {},
          removeEventListener() {},
        },
      },
    });
    registerCleanup(() => errLoader.dispose());

    const errApiMod = await errLoader.importModule("features/settings/instance-api-settings.js");
    const errView = errApiMod.mountInstanceApiSettings({
      container: errContainer,
      instanceId: "claude:wsl:test",
      instanceLabel: "Claude · WSL",
      backend: "claude",
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    const errForm = errContainer.querySelector("form");
    const errBlock = errContainer.querySelector(".instance-api-load-error");
    assert.equal(errForm.hidden, true, "读取失败时不得继续展示无效空表单");
    assert.equal(errBlock.hidden, false, "读取失败时应展示错误缺省状态");
    assert.match(errBlock.querySelector("p").textContent, /WSL 实例配置暂不可达/);
    const retryBtn = errBlock.querySelectorAll(".instance-api-btn").find(b => b.classList.contains("primary"));
    assert.ok(retryBtn);
    retryBtn.click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(readAttempt, 2);
    assert.equal(errBlock.hidden, true, "重试成功后应隐藏错误缺省状态");
    assert.equal(errForm.hidden, false, "重试成功后应恢复表单");
    // 手输 [1m] 后缀与 supports1m 复选框语义等价，且不影响脏状态判断。
    const sonnetReq = errForm.querySelector("tbody").querySelectorAll("tr")[0].querySelector("input[data-field='request']");
    const sonnet1m = errForm.querySelector("tbody").querySelectorAll("tr")[0].querySelector("input[data-field='supports1m']");
    sonnet1m.checked = false;
    sonnet1m.onchange();
    assert.equal(errView.isDirty(), true);
    sonnetReq.value = "gpt-6.1-sol[1m]";
    sonnetReq.oninput();
    assert.equal(errView.isDirty(), false, "手输 [1m] 与初始 supports1m=true 语义等价");
    sonnetReq.value = "gpt-6.2-astra";
    sonnetReq.oninput();
    assert.equal(errView.isDirty(), true);
    errView.dispose();
    errLoader.dispose();
  }

  // 5. 样式规范防线：无横向滚动条、鉴权不撑高标题行、不被设置页后置通用规则覆写、按钮配色与层级符合 DESIGN.md。
  const styleCss = loadHarnessCss();
  assert.ok(styleCss.hasDeclaration(".instance-api-field-label-row", "min-height", "22px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-auth-seg", "box-sizing", "border-box"));
  assert.ok(styleCss.hasDeclaration(".instance-api-auth-seg", "height", "22px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-auth-seg", "padding", "1px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-auth-btn", "height", "18px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-model-scroll", "width", "100%", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-model-scroll", "overflow", "visible", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-map-table", "width", "100%", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-map-table", "min-width", "0", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-map-table col.ctx1m", "width", "68px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-model-table", "width", "100%", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-model-table", "min-width", "0", { media: null }));
  assert.equal(styleCss.hasAnyDeclaration(/^\.instance-api-map-table col\.(?:alias|request)$/, "width"), false);
  assert.ok(styleCss.hasDeclaration(".appearance-screen .instance-api-settings-page .instance-api-input", "width", "100%"));
  assert.ok(styleCss.hasDeclaration(".appearance-screen .instance-api-settings-page .instance-api-input", "min-width", "0"));
  assert.ok(
    styleCss.hasDeclaration(".instance-api-context-input", "text-align", "left")
      && styleCss.hasDeclaration(".instance-api-context-input", "font-variant-numeric", "tabular-nums"),
    "API 设置模型列表上下文窗口数字框应统一左对齐并保留等宽数字",
  );
  assert.equal(styleCss.hasAnyDeclaration(".instance-api-context-input", "text-align", "right"), false);
  assert.match(apiPageCode, /createActionInput\(/, "API Key 显隐框应复用 ui/input.js createActionInput");
  assert.match(apiPageCode, /createTextInput\(/, "API 设置页单行输入框应复用 ui/input.js createTextInput");
  assert.ok(styleCss.hasDeclaration(".ui-input-action-wrap", "--ui-input-height", "36px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-wrap", "--ui-input-pad-x", /^var\(--ui-control-pad-x,\s*10px\)$/, { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-wrap", "display", "flex", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-wrap", "align-items", "center", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "display", "inline-flex", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "align-items", "center", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "justify-content", "center", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "flex", "0 0 auto", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "width", "auto", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "min-width", "32px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".ui-input-action-btn", "height", "100%", { media: null }));
  assert.ok(
    styleCss.findRules(sel =>
      /^:is\(\.appearance-screen,\s*\.settings-prompt-dialog\)\s+button:not\(([^)]+)\)$/.test(sel)
      && sel.includes(".ui-input-action-btn")
      && sel.includes(".instance-api-auth-btn")
      && sel.includes(".instance-api-back-btn")
      && sel.includes(".instance-api-drag-handle"),
    ).length > 0,
  );
  assert.ok(styleCss.hasDeclaration(".instance-api-btn.primary", "background", /^var\(--surface-button-bg,\s*var\(--button-bg\)\)$/));
  assert.equal(
    styleCss.allRules.some(rule => rule.declarations.some(d => d.prop === "--accent-fg" || d.value.includes("--accent-fg"))),
    false,
  );
  assert.doesNotMatch(styleCss.strippedCss, /--accent-fg/);
  assert.ok(styleCss.hasDeclaration(".instance-api-model-menu", "position", "fixed", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-model-menu", "z-index", "var(--layer-menu)", { media: null }));
  assert.match(apiPageCode, /createCheckbox\(/, "Claude 1M 勾选框应复用 ui/checkbox.js createCheckbox");
  assert.ok(styleCss.hasDeclaration(/(?:^|\s)\.ui-checkbox:focus-visible$/, "outline", "1px solid var(--focus-ring)", { media: null }));
  assert.ok(styleCss.hasDeclaration(/(?:^|\s)\.ui-checkbox:focus-visible$/, "outline-offset", "-1px", { media: null }));
  assert.ok(styleCss.hasDeclaration(/(?:^|\s)\.ui-checkbox:focus-visible$/, "border-color", "transparent", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-api-connection-grid", "grid-template-columns", "1fr", { media: "(max-width: 520px)" }));
  assert.ok(styleCss.hasDeclaration(".appearance-panel-title", "margin", "0 0 36px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".appearance-panel-title", "font-size", "1.65rem", { media: null }));
  assert.ok(styleCss.hasDeclaration(".appearance-panel-title", "line-height", "1.35", { media: null }));
  assert.ok(styleCss.hasDeclaration(/^\.appearance-panel-title:has\(\s*\+\s*\.appearance-hint:not\(\[hidden\]\)\)$/, "margin-bottom", "0", { media: null }));
  assert.ok(styleCss.hasDeclaration(/^\.appearance-panel-heading:has\(\s*\+\s*\.appearance-hint:not\(\[hidden\]\)\)$/, "margin-bottom", "0", { media: null }));
  assert.ok(styleCss.hasDeclaration(":is(.appearance-panel-title, .appearance-panel-heading) + .appearance-hint", "margin", "4px 0 14px", { media: null }));
  assert.ok(styleCss.hasDeclaration(":is(.appearance-panel-title, .appearance-panel-heading) + .appearance-hint", "line-height", "1.5", { media: null }));
  assert.ok(styleCss.hasDeclaration(".appearance-section > h4", "margin", "0 0 10px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-settings-target", "margin-bottom", "26px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-settings-panel-heading", "margin", "0 0 36px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".instance-settings-panel-heading.is-api-subpage", "margin", "0 0 12px", { media: null }));
  assert.ok(styleCss.hasDeclaration(".appearance-hint[hidden]", "display", "none"));
  assert.ok(styleCss.hasDeclaration(".instance-api-instance-tag[hidden]", "display", "none"));
  assert.ok(styleCss.hasDeclaration(".instance-api-breadcrumb", "padding-bottom", "12px"));
  assert.ok(styleCss.hasDeclaration(".instance-api-breadcrumb", "border-bottom", "1px solid var(--line)"));
  assert.equal(styleCss.findRules(".instance-api-heading").length, 0);
  const dialogCode = await readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8");
  assert.match(dialogCode, /id="appearance-types-heading"/);
  assert.match(dialogCode, /id="appearance-types-description"/);
  assert.match(dialogCode, /typesPageTitle\.textContent = active \? "API 设置" : "会话实例"/);
  assert.match(dialogCode, /typesPageDescription\.hidden = active/);
});


test("统一 Token 与时间格式化工具覆盖 k/M/B、d/h/m/s/ms 与 24 小时制补零日期，工作区与代理管理器口径一致", async () => {
  // 1. Token 简写（含 B 单位与边界进位，不出现 1000k / 1000M）
  for (const [input, expected] of [
    [0, "0"], [120, "120"], [999, "999"], [999.4, "999"], [999.5, "1k"],
    [1000, "1k"], [9878, "9.9k"], [12400, "12.4k"], [283393, "283.4k"],
    [999949, "999.9k"], [999950, "1M"], [1000000, "1M"], [7900000, "7.9M"], [12800000, "12.8M"],
    [999949999, "999.9M"], [999950000, "1B"], [1000000000, "1B"], [1240000000, "1.2B"], [12800000000, "12.8B"],
  ]) {
    assert.equal(formatTokenCount(input), expected, `formatTokenCount(${input})`);
  }
  for (const invalid of [null, undefined, NaN, Infinity, -1, "100", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatTokenCount(invalid), "—");
    assert.equal(formatExactTokenCount(invalid), "—");
  }
  assert.equal(formatExactTokenCount(283393), "283,393");

  // 2. B 单位支持底栏滚轮动画同单位逐位滚动与 M -> B 跨单位整体过渡
  const h = await composerMetricsHarness({ animate: true }), c = h.context, rollState = {};
  const node = c.composerMetricNumber(rollState, "total", 999_900_000, c.composerMetricsCompact);
  assert.equal(node.textContent, "999.9M");
  const beforeCross = h.animations.length;
  c.composerMetricNumber(rollState, "total", 1_000_000_000, c.composerMetricsCompact);
  assert.equal(node.textContent, "1B");
  assert.equal(h.animations.length, beforeCross + 1, "M -> B 跨单位应触发整体过渡");
  const beforeRoll = h.animations.length;
  c.composerMetricNumber(rollState, "total", 1_200_000_000, c.composerMetricsCompact);
  assert.equal(node.textContent, "1.2B");
  assert.ok(h.animations.slice(beforeRoll).some(a => a.target.className === "composer-metric-track"), "B 单位内变化应逐位滚动");

  // 3. 精确耗时与整秒耗时（默认紧凑英文，同时支持显式指定 locale: "en" | "zh"）
  for (const [ms, expectedEn, expectedZh] of [
    [0, "0ms", "0毫秒"], [1, "1ms", "1毫秒"], [250, "250ms", "250毫秒"], [999, "999ms", "999毫秒"], [999.6, "1s", "1秒"],
    [1000, "1s", "1秒"], [1234, "1.23s", "1.23秒"], [1240, "1.24s", "1.24秒"], [1500, "1.5s", "1.5秒"],
    [59994, "59.99s", "59.99秒"], [59995, "1m", "1分"], [60000, "1m", "1分"], [61000, "1m1s", "1分1秒"],
    [198244, "3m18s", "3分18秒"], [215000, "3m35s", "3分35秒"], [5876390, "1h37m56s", "1小时37分56秒"], [90061000, "1d1h1m1s", "1天1小时1分1秒"],
  ]) {
    assert.equal(formatDurationMs(ms), expectedEn, `formatDurationMs(${ms}) 默认英文`);
    assert.equal(formatDurationMs(ms, { locale: "en" }), expectedEn, `formatDurationMs(${ms}, en)`);
    assert.equal(formatDurationMs(ms, { locale: "zh" }), expectedZh, `formatDurationMs(${ms}, zh)`);
  }
  assert.equal(formatDurationMs(0, { precision: "seconds", minSeconds: 1 }), "1s");
  assert.equal(formatDurationMs(999, { precision: "seconds", minSeconds: 1 }), "1s");
  assert.equal(formatDurationMs(92345, { precision: "seconds" }), "1m32s");
  assert.equal(formatDurationMs(0, { precision: "seconds", minSeconds: 1, locale: "zh" }), "1秒");
  assert.equal(formatDurationMs(999, { precision: "seconds", minSeconds: 1, locale: "zh" }), "1秒");
  assert.equal(formatDurationMs(215400, { precision: "seconds", locale: "zh" }), "3分35秒");
  assert.equal(formatDuration(90061), "1d1h1m1s");
  assert.equal(formatDuration(90061, { locale: "zh" }), "1天1小时1分1秒");
  assert.equal(formatDuration(215, { locale: "zh" }), "3分35秒");
  assert.equal(formatDuration(215, { locale: "unknown" }), "3m35s");
  assert.equal(formatDuration(-1), null);

  // 4. 24 小时制补零日期时间（含午夜 00 点防 24:xx 回归、指定时区、响应式三档、定时发送、消息气泡）
  const localMidnight = new Date(2026, 2, 5, 0, 5, 9).getTime();
  assert.equal(formatDateTime(localMidnight), "2026-03-05 00:05:09");
  assert.equal(formatDateTime(localMidnight, { includeSeconds: false }), "2026-03-05 00:05");
  assert.equal(formatDateTime(localMidnight, { includeYear: false }), "03-05 00:05:09");
  assert.equal(formatDate(localMidnight), "2026-03-05");
  assert.equal(formatTimeOnly(localMidnight), "00:05:09");
  assert.equal(formatTimeOnly(localMidnight, { includeSeconds: false }), "00:05");
  assert.equal(formatDateTimeLocalInput(localMidnight), "2026-03-05T00:05");
  assert.deepEqual(formatResponsiveDateTimeParts(localMidnight), {
    fullDate: "2026-03-05 ",
    shortDate: "03-05 ",
    time: "00:05:09",
    full: "2026-03-05 00:05:09",
    iso: new Date(localMidnight).toISOString(),
  });
  const utcMidnight = Date.UTC(2026, 2, 5, 0, 5, 9);
  assert.equal(formatDateTime(utcMidnight, { includeSeconds: false, timeZone: "UTC", includeTimeZoneName: true }), "2026-03-05 00:05 UTC");
  assert.equal(formatDateTime(0, { fallback: "-" }), "-");
  assert.equal(formatScheduledTime(localMidnight, new Date(2026, 2, 5, 12, 0, 0).getTime()), "今天 00:05");
  assert.equal(formatScheduledTime(localMidnight, new Date(2026, 2, 6, 12, 0, 0).getTime()), "3月5日 00:05");
  const msgSameDay = formatMessageTimestamp(localMidnight, new Date(2026, 2, 5, 12, 0, 0).getTime());
  assert.equal(msgSameDay.text, "00:05");
  assert.equal(msgSameDay.title, "2026-03-05 00:05:09");
  assert.equal(msgSameDay.iso, new Date(localMidnight).toISOString());
  const msgYesterday = formatMessageTimestamp(localMidnight, new Date(2026, 2, 6, 12, 0, 0).getTime());
  assert.equal(msgYesterday.text, "星期四00:05");
  assert.equal(msgYesterday.title, "2026-03-05 00:05:09");
  const msgAcrossMidnight = formatMessageTimestamp(
    new Date(2026, 2, 5, 23, 59, 59).getTime(),
    new Date(2026, 2, 6, 0, 0, 0).getTime(),
  );
  assert.equal(msgAcrossMidnight.text, "星期四23:59");
  const msgSixDaysAgo = formatMessageTimestamp(localMidnight, new Date(2026, 2, 11, 23, 59, 0).getTime());
  assert.equal(msgSixDaysAgo.text, "星期四00:05");
  const msgSevenDaysAgo = formatMessageTimestamp(localMidnight, new Date(2026, 2, 12, 0, 0, 0).getTime());
  assert.equal(msgSevenDaysAgo.text, "3月5日 00:05");
  assert.equal(msgSevenDaysAgo.title, "2026-03-05 00:05:09");
  const msgLeapDay = formatMessageTimestamp(
    new Date(2024, 1, 29, 9, 8, 7).getTime(),
    new Date(2024, 2, 7, 9, 8, 7).getTime(),
  );
  assert.equal(msgLeapDay.text, "2月29日 09:08");
  assert.equal(msgLeapDay.title, "2024-02-29 09:08:07");
  const msgLastYear = formatMessageTimestamp(localMidnight, new Date(2027, 2, 5, 12, 0, 0).getTime());
  assert.equal(msgLastYear.text, "3月5日 00:05");
  assert.equal(msgLastYear.title, "2026-03-05 00:05:09");
  const msgFuture = formatMessageTimestamp(localMidnight, new Date(2026, 2, 4, 12, 0, 0).getTime());
  assert.equal(msgFuture.text, "3月5日 00:05");
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, 8640000000000001]) {
    assert.equal(formatMessageTimestamp(invalid, localMidnight), null);
  }
  assert.equal(formatQuotaResetCompact(1000 + 25 * 60000, 1000), "25m");
  assert.equal(formatQuotaResetCompact(1000, 1000, { fullWindow: "5h" }), "5h");
  assert.equal(formatQuotaResetCompact(500, 1000), "");
  assert.equal(formatQuotaResetDetailed(1000 + 138 * 60000, 1000), "2小时18分钟");
  assert.equal(formatQuotaResetDetailed(1000, 1000, { fullWindow: "5小时" }), "5小时");
  assert.equal(formatQuotaResetDetailed(500, 1000), "");

  // 5. 活动摘要与目标卡片均使用统一格式（活动显式采用中文并保持 1秒 下限、目标显示简写并在 title 保留精确值）
  await withHarnessMocks(
    {
      "core/state.js": { connected: true, pageLeaving: false, session: null },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/messages/item-presentation.js": { genericToolPresentation: () => null, reasoningPreviewText: () => "" },
      "features/messages/tool-info.js": { skillReadInfo: () => null },
      "features/messages/user-content.js": { textContent: () => "" },
      "markdown.js": { stripGoalSentinelForDisplay: v => String(v || "") },
      "ui/dom.js": { $: () => null, element: () => ({}) },
      "ui/notice.js": { notice: noop },
      "core/pane-registry.js": {
        getMainPaneComposer: () => null,
        isWorkspaceVisible: () => true,
        readMainSessionState: () => ({ selectedId: "", creating: false, thread: null }),
      },
      "features/composer/composer-rules.js": { SLASH_COMMAND_ALIASES: new Map(), scoreSlashCandidate: () => 0 },
      "features/session/capabilities.js": { backendConnected: () => true, isAntigravity: () => false },
    },
    async loader => {
      const { activityPresentation } = await loader.importModule("features/messages/activity-state.js");
      assert.equal(activityPresentation({ id: "t1", status: "completed", durationMs: 0, items: [] }, false).text, "用时 1秒");
      assert.equal(activityPresentation({ id: "t2", status: "completed", durationMs: 92345, items: [] }, false).text, "用时 1分32秒");
      assert.equal(activityPresentation({ id: "t3", status: "inProgress", turnStartedAtMs: 1000, items: [] }, true, 1200).text, "已处理 1秒");
      assert.equal(activityPresentation({ id: "t4", status: "inProgress", turnStartedAtMs: 1000, items: [] }, true, 216000).text, "已处理 3分35秒");

      const { updateGoalLiveView } = await loader.importModule("features/goal/state.js");
      const goalRows = new Map(["tokens-used", "token-budget", "tokens-remaining", "iterations", "duration"]
        .map(key => [key, { hidden: false, output: {}, querySelector() { return this.output; } }]));
      const goalRoot = { querySelector: selector => selector === ".goal-metrics" ? {} : goalRows.get(selector.replace(".goal-metric-", "")) };
      updateGoalLiveView(goalRoot, { source: "codex", status: "active", tokensUsed: 1_240_000_000, tokenBudget: 2_000_000_000 }, { syncTimer: false });
      assert.equal(goalRows.get("tokens-used").output.textContent, "1.2B");
      assert.equal(goalRows.get("tokens-used").output.title, "1,240,000,000 Token");
      assert.equal(goalRows.get("token-budget").output.textContent, "2B");
      assert.equal(goalRows.get("tokens-remaining").output.textContent, "760M");
    },
    {
      globals: {
        window: { innerWidth: 1200, innerHeight: 800, visualViewport: null },
      },
    }
  );

  // 6. 校验独立代理管理器 lib/format.ts 与工作区 format.js 的输出完全一致（零 VM：通过 TS 转译为 ESM + data URL 原生 import）
  const managerFormatTs = await readFile(new URL("../../apps/elves-management/src/lib/format.ts", import.meta.url), "utf8");
  const { loadTypeScript } = await import("../harness-undeclared-names.mjs");
  const ts = loadTypeScript(new URL("../../apps/elves-management/package.json", import.meta.url));
  assert.ok(ts, "管理端 TypeScript 编译器可用");
  const js = ts.transpileModule(managerFormatTs, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText;
  const m = await import(`data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`);
  for (const v of [0, 999, 999.5, 12400, 999949, 999950, 7900000, 999949999, 999950000, 1240000000])
    assert.equal(m.formatTokenCount(v), formatTokenCount(v));
  for (const ms of [0, 250, 999.6, 1234, 59995, 61000, 198244, 215000, 5876390, 90061000]) {
    assert.equal(m.formatDurationMs(ms), formatDurationMs(ms));
    assert.equal(m.formatDurationMs(ms, { locale: "zh" }), formatDurationMs(ms, { locale: "zh" }));
    assert.equal(m.formatDurationMs(ms, { precision: "seconds", minSeconds: 1, locale: "zh" }),
      formatDurationMs(ms, { precision: "seconds", minSeconds: 1, locale: "zh" }));
  }
  assert.equal(m.formatDuration(90061, { locale: "zh" }), formatDuration(90061, { locale: "zh" }));
  assert.equal(m.formatDateTime(localMidnight), formatDateTime(localMidnight));
  assert.equal(m.formatDateTime(localMidnight, { includeYear: false }), formatDateTime(localMidnight, { includeYear: false }));
  assert.equal(m.formatDate(localMidnight), formatDate(localMidnight));
  assert.equal(m.formatTimeOnly(localMidnight), formatTimeOnly(localMidnight));
});


test("会话存在后台任务时点亮对应编辑框强调色发光描边，并为编辑区全部提示文字添加统一前缀", async () => {
  // 1. 编辑区所有占位提示文字在存在后台任务时统一加上“后台任务执行中，”前缀，状态清除后全部还原
  const makeComposerNode = (tag = "div", className = "", text = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className,
      textContent: String(text ?? ""),
      value: "",
      placeholder: "",
      type: "",
      id: "",
      title: "",
      hidden: false,
      disabled: false,
      readOnly: false,
      isConnected: true,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      children: [],
      parentNode: null,
      classList: {
        add(...names) { names.forEach(n => classes.add(n)); node.className = [...classes].join(" "); },
        remove(...names) { names.forEach(n => classes.delete(n)); node.className = [...classes].join(" "); },
        contains: name => classes.has(name),
        toggle(name, force) {
          const next = force == null ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name); else classes.delete(name);
          node.className = [...classes].join(" ");
          return next;
        },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: k => attrs.delete(k),
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          const child = typeof item === "string" ? makeComposerNode("#text", "", item) : item;
          child.parentNode = node;
          node.children.push(child);
        }
      },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      before(...items) {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        const nodes = items.filter(x => x != null).map(x => (typeof x === "string" ? makeComposerNode("#text", "", x) : x));
        for (const n of nodes) n.parentNode = node.parentNode;
        if (idx >= 0) node.parentNode.children.splice(idx, 0, ...nodes);
        else node.parentNode.children.push(...nodes);
      },
      after(...items) {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        const nodes = items.filter(x => x != null).map(x => (typeof x === "string" ? makeComposerNode("#text", "", x) : x));
        for (const n of nodes) n.parentNode = node.parentNode;
        if (idx >= 0) node.parentNode.children.splice(idx + 1, 0, ...nodes);
        else node.parentNode.children.push(...nodes);
      },
      remove() { node.isConnected = false; },
      contains(target) { return target === node || node.children.some(c => c?.contains?.(target)); },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      focus: noop,
      blur: noop,
    };
    return node;
  };

  let hasTasks = false;
  const env = {
    creating: false,
    connected: true,
    selectedId: "t-1",
    thread: { id: "t-1", capabilities: {} },
    compacting: false,
    editing: false,
    goalMode: false,
    queueOnly: false,
    active: false,
    readOnly: false,
    readOnlyMessage: "当前设备为只读模式",
    backend: "codex",
    nativeQueue: false,
    sideThread: false,
  };

  const host = makeComposerNode("div", "composer-host");
  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    root: host,
    get threadId() { return env.selectedId; },
    get creating() { return env.creating; },
    capabilities: { allowCreating: true, writable: true, queuedEdit: false, claudeUsage: false, backgroundTasksIndicator: true },
    state: {
      get selectedId() { return env.selectedId; },
      get creating() { return env.creating; },
      get thread() { return env.thread ? { ...env.thread, serviceSide: env.sideThread } : null; },
      turns: new Map(),
      selectionVersion: 1,
      lifecycle: "ready",
    },
    refs: { composerHost: host, messages: makeComposerNode("div", "messages") },
    isActiveThread: () => env.active,
    syncTabState: noop,
    sendMessage: asyncNoop,
    stopGeneration: asyncNoop,
  };

  const composerLoader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 10000,
        createComposerAttachmentsController: () => new Proxy({
          snapshot: () => [],
          payload: () => [],
          imagesPayload: () => [],
          localInputsPayload: () => [],
          hasAttachments: () => false,
          isLoading: () => false,
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          count: () => 0,
          render: noop,
          clear: noop,
          restore: noop,
          addFiles: asyncNoop,
          addPasteItems: asyncNoop,
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "background-tasks.js": { normalizeBackgroundTasks: () => [] },
      "channels.js": {
        WORKSPACE_READ_ENDPOINT_BY_PATH: {},
        activateRemoteChannels: noop,
        prepareRemoteTunnelAccess: asyncNoop,
        raceRemoteRead: asyncNoop,
        requestReadOverWs: asyncNoop,
        requestRemote: asyncNoop,
        validateRemoteReceipt: v => v,
      },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "permissions.js": { permissionOptions: () => [] },
      "platform.js": { getAndroidAppInfo: () => null, isAndroidContainer: () => false },
      "session-files.js": { createWorkspaceBranch: () => makeComposerNode("span") },
      "core/actions.js": { loadModels: asyncNoop, requireAuthentication: noop },
      "core/overlay-coordinator.js": { registerOverlay: () => noop },
      "core/pane-registry.js": {
        canPaneTakeFocus: () => true,
        setFocusedConversationPane: noop,
        getMainConversationPane: () => pane,
        getMainPaneComposer: () => null,
        readMainSessionState: () => pane.state,
      },
      "core/util.js": { randomId: () => "rid-1" },
      "ui/button.js": {
        createButton: ({ label = "", className = "", onClick } = {}) => {
          const b = makeComposerNode("button", className, label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/clipboard.js": { copyRichContent: asyncNoop, copyText: asyncNoop },
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls, text) => makeComposerNode(tag, cls, text),
        button: (text, label, onClick, cls) => {
          const b = makeComposerNode("button", cls, text);
          if (label) b.setAttribute("aria-label", label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/icons.js": {
        icon: name => makeComposerNode("span", `ui-icon ${name}`),
        promptOptimizationIcon: () => makeComposerNode("span", "ui-icon opt"),
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop },
      "ui/select.js": { selectControl: () => makeComposerNode("div"), setSelectOptions: noop, setSelectValue: noop },
      "ui/tooltip.js": {
        composerTooltips: { update: noop, clearContent: noop, reposition: noop },
        installComposerTooltips: () => ({ update: noop, clearContent: noop, reposition: noop }),
        setComposerTooltips: noop,
      },
      "features/approval-deck.js": {
        cancelQuestionAutoAdvance: noop,
        closeApprovalDeckOverlays: noop,
        expandComposerForApprovalEditing: noop,
        getApprovalPanelMode: () => "card",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: noop,
        setApprovalPanelMode: noop,
      },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => env.compacting,
        compactionQueueSendReason: () => (env.compacting && !env.queueOnly ? "压缩期间暂不能发送" : ""),
        currentCompaction: () => ({ state: env.compacting ? "running" : "idle" }),
      },
      "features/conversation/receipt-context.js": {
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
      },
      "features/conversation/session-model.js": {
        isSessionMissing: () => false,
        resolveSessionComposerMode: () => "form",
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => "",
        goalComposerPlaceholder: "描述你的目标，定义可衡量的成果，以获得最佳效果",
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/media-state.js": { openImagePreview: noop },
      "features/messages/message-edit.js": { editingMessage: null, queuedEditSubmittingAction: () => null },
      "features/queue/queued-edit.js": {
        maybeEditLastQueuedMessageFromKeydown: () => false,
        undoQueuedMessageEdit: asyncNoop,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        setPaneEditingQueuedMessage: noop,
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true,
      },
      "features/session/capabilities.js": {
        activeBackend: () => env.backend,
        backendCapability: () => true,
        backendConnected: () => env.connected,
        claudeNativeQueue: () => env.nativeQueue,
        conversationBackend: () => env.backend,
        privateInputScope: () => "dev-1",
        queueCapability: () => true,
        threadReadOnly: () => env.readOnly,
        threadReadOnlyMessage: () => env.readOnlyMessage,
      },
      "features/session/connection-state.js": { recordRuntimeDiagnostic: noop, stream: null },
      "features/session/instances.js": {
        activeInstanceId: () => `${env.backend}:local`,
        conversationInstanceId: () => `${env.backend}:local`,
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/related.js": { sideThreadExpired: () => false },
      "features/session/thread-cache.js": { currentThreadDisplay: () => pane.state.thread },
      "features/shell-state.js": {
        sessionMenu: { hasBackgroundTasks: () => hasTasks },
        sessionTools: null,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ sync: noop, dispose: noop }) },
      "features/composer/composer.js": {
        mountComposerScroll: () => ({ expand: noop, collapse: noop, dispose: noop }),
        syncComposerMetrics: noop,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { sendShortcut: "enter", sessionSendMode: "queue" },
        subscribeSharedSettings: () => noop,
      },
      "features/composer/creation-state.js": { creationInstanceId: "", creationProject: "" },
      "features/composer/drafts.js": { newDraftKey: () => "new" },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 16,
        normalizeFileMentionPath: v => v,
        parseFileMentionPath: v => ({ path: v }),
      },
      "features/composer/metrics.js": {
        mountContextUsageFor: () => noop,
        resetComposerMetrics: noop,
        updateContextUsageFor: noop,
      },
      "features/composer/model-catalog.js": {
        claudePendingSetting: () => null,
        modelForId: () => null,
        readModelCatalogForInstance: () => null,
      },
      "features/composer/model-choice.js": { currentEffort: () => "", currentModelId: () => "" },
      "features/composer/new-chat.js": { changeCreationBackend: asyncNoop, changeCreationProject: asyncNoop },
      "features/composer/options-state.js": {
        defaultModelEffort: () => "",
        modelDefaults: {},
        modelLoadError: "",
        models: [],
        modelsLoadedAt: 0,
        modelsPromise: null,
      },
      "features/composer/permissions.js": {
        changeComposerPermissions: asyncNoop,
        loadInstancePermissionCatalog: asyncNoop,
      },
      "features/composer/prompt-edit-history.js": { configurePromptEditor: noop },
      "features/composer/prompt-editor.js": {
        blurPromptForApproval: noop,
        composerPrompt: () => "",
        focusPromptEditor: () => true,
        focusPromptEnd: () => true,
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: noop,
        insertPmInlineQuoteAtCaret: noop,
        pastePmCodexSkills: noop,
        pastePmInlineMentions: noop,
        promptPlainText: () => "",
        promptSelection: () => ({ start: 0, end: 0 }),
        removePmInlineQuoteById: noop,
        resizeEditorInput: noop,
        resolvePromptSelectionRange: () => ({ start: 0, end: 0 }),
        serializePromptSelectionForClipboard: () => "",
        skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
      "features/composer/send-state.js": {
        composerDiagnosticState: {},
        queuedEditHasOriginalImages: () => false,
        sendSyncSatisfied: () => false,
        setComposerDiagnosticState: noop,
      },
      "features/composer/skill-catalog.js": {
        catalogNeedsRefresh: () => false,
        globalSkillChoices: [],
        skillCatalogs: new Map(),
        skillChoices: [],
      },
      "features/composer/warm.js": { warmSessionOnInput: noop },
      "features/quotes/render.js": {
        openQuotePreviewPopover: noop,
        renderComposerQuotesBar: noop,
      },
      "features/quotes/toolbar.js": { syncMobileQuoteDock: noop },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => new Proxy({
          getScheduleDialog: () => null,
          loadScheduledMessages: asyncNoop,
          isScheduledLoaded: () => true,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => new Proxy({
          finishComposedSlashSelection: () => false,
          finishComposedAtSelection: () => false,
          handleSlashKeydown: () => false,
          handleAtKeydown: () => false,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => new Proxy({
          rememberDraft: noop,
          restoreDraft: noop,
          draftSnapshot: () => ({ text: "", skills: [], attachments: [], goalMode: null }),
          currentPendingReceipt: () => null,
          hasPendingReceipt: () => false,
          goalComposerReason: () => "",
          triggerCompaction: asyncNoop,
          activateOptimization: asyncNoop,
          sendMessage: asyncNoop,
          stopGeneration: asyncNoop,
          dispose: noop,
        }, { get: (target, prop) => (prop in target ? target[prop] : noop) }),
      },
    },
    globals: {
      document: {
        activeElement: null,
        body: makeComposerNode("body"),
        documentElement: makeComposerNode("html"),
        createElement: tag => makeComposerNode(tag),
        createTextNode: text => makeComposerNode("#text", "", text),
        addEventListener: noop,
        removeEventListener: noop,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener: noop,
        removeEventListener: noop,
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        setTimeout,
        clearTimeout,
      },
      navigator: { platform: "Win32", userAgent: "Mozilla/5.0" },
    },
  });
  registerCleanup(() => composerLoader.dispose());

  const coreStateMod = await composerLoader.importModule("core/state.js");
  coreStateMod.setConnected(true);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession({ device: { id: "dev-1" }, capabilities: {} });
  const { createSessionComposer } = await composerLoader.importModule("features/composer/session-composer.js");
  const composer = createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
  registerCleanup(() => { try { composer.dispose(); } catch {} });

  const composerEl = composer.refs.form;
  const promptEl = composer.refs.prompt;
  const syncBackgroundUi = () => {
    coreStateMod.setConnected(env.connected);
    composer.state.selectedGoal = env.goalMode ? { active: true } : null;
    composer.updateComposer();
  };

  const cases = [
    ["Codex 空闲", { backend: "codex", active: false, readOnly: false, compacting: false, goalMode: false }, "给 Codex 发送消息，输入 / 选择命令或 Skill…"],
    ["Codex 执行中（主会话）", { backend: "codex", active: true, sideThread: false }, "补充要求，会使用原生消息队列…"],
    ["Codex 执行中（侧边会话）", { backend: "codex", active: true, sideThread: true }, "继续输入，消息会排队等待当前任务完成…"],
    ["Claude 空闲", { backend: "claude", active: false }, "给 Claude 发送消息…"],
    ["Claude 执行中（无队列）", { backend: "claude", active: true, nativeQueue: false }, "Claude 正在执行，可停止后发送新消息…"],
    ["Claude 执行中（原生队列）", { backend: "claude", active: true, nativeQueue: true, thread: { id: "t-1", capabilities: {} } }, "继续输入，消息会进入 Claude 原生队列…"],
    ["Claude 执行中（远程队列）", { backend: "claude", active: true, nativeQueue: true, thread: { id: "t-1", capabilities: { remoteQueue: true } } }, "继续输入，消息会排队等待发送…"],
    ["Antigravity 空闲", { backend: "antigravity", active: false }, "给 Antigravity 发送消息，输入 / 选择命令…"],
    ["Antigravity 执行中", { backend: "antigravity", active: true }, "继续输入，消息会排队等待发送…"],
    ["目标模式", { backend: "codex", goalMode: true }, "描述你的目标，定义可衡量的成果，以获得最佳效果"],
    ["压缩中可排队", { backend: "codex", goalMode: false, compacting: true, queueOnly: true }, "继续输入，发送后会排队等待压缩完成…"],
    ["压缩中仅编辑草稿", { backend: "codex", goalMode: false, compacting: true, queueOnly: false }, "可继续编辑草稿，压缩期间暂不能发送…"],
    ["只读模式", { backend: "codex", compacting: false, readOnly: true, readOnlyMessage: "当前设备为只读模式" }, "当前设备为只读模式"],
  ];

  for (const [label, patch, base] of cases) {
    Object.assign(env, { readOnly: false, compacting: false, goalMode: false, queueOnly: false, active: false,
      nativeQueue: false, sideThread: false, thread: { id: "t-1", capabilities: {} } }, patch);
    hasTasks = false;
    syncBackgroundUi();
    assert.equal(composerEl.classList.contains("has-background-tasks"), false, `${label} 无后台任务时不应亮描边`);
    assert.equal(promptEl.placeholder, base, `${label} 无后台任务时保持原提示`);

    hasTasks = true;
    syncBackgroundUi();
    assert.equal(composerEl.classList.contains("has-background-tasks"), true, `${label} 有后台任务时应亮描边`);
    assert.equal(promptEl.placeholder, `后台任务执行中，${base}`, `${label} 有后台任务时应加统一前缀`);
  }

  // 防重复前缀与非当前会话/断线/新建会话隔离
  hasTasks = true;
  Object.assign(env, { readOnly: true, readOnlyMessage: "后台任务执行中，已是前缀", compacting: false, goalMode: false, active: false, backend: "codex" });
  syncBackgroundUi();
  assert.equal(promptEl.placeholder, "后台任务执行中，已是前缀");
  env.readOnlyMessage = "";
  syncBackgroundUi();
  assert.equal(promptEl.placeholder, "");

  Object.assign(env, { readOnly: false, readOnlyMessage: "当前设备为只读模式", compacting: false, goalMode: false, active: false, backend: "codex" });
  for (const [reason, patch, expectedPlaceholder] of [
    ["断线", { connected: false }, "连接已中断，可继续编辑草稿，恢复连接后发送…"],
    ["新建会话", { connected: true, creating: true }, "给 Codex 发送消息，输入 / 选择命令或 Skill…"],
    ["会话切换未加载完", { connected: true, creating: false, selectedId: "t-2" }, "给 Codex 发送消息，输入 / 选择命令或 Skill…"],
  ]) {
    Object.assign(env, patch);
    syncBackgroundUi();
    assert.equal(composerEl.classList.contains("has-background-tasks"), false, `${reason} 时应熄灭描边`);
    assert.equal(promptEl.placeholder, expectedPlaceholder, `${reason} 时应恢复对应原提示`);
  }
  composer.dispose();
  composerLoader.dispose();

  // 2. sessionMenu.hasBackgroundTasks() 在主视图与 covered 侧边视图间各自独立，且防止断线/切换前旧快照复燃
  const makeNode = (tag = "div", className = "") => {
    const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(), className, children: [], dataset: {}, style: { setProperty() {}, removeProperty() {} },
      hidden: false, disabled: false, isConnected: true, tabIndex: 0, scrollTop: 0,
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        contains: name => classes.has(name),
        toggle: (name, force) => { const next = force == null ? !classes.has(name) : !!force; next ? classes.add(name) : classes.delete(name); return next; },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      removeAttribute: k => attrs.delete(k),
      append(...items) { this.children.push(...items.filter(Boolean)); },
      replaceChildren(...items) { this.children = items.filter(Boolean); },
      remove() { this.isConnected = false; },
      contains(target) { return target === this || this.children.some(c => c?.contains?.(target)); },
      querySelector: () => null, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 32, bottom: 32, width: 32, height: 32 }),
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    };
    return node;
  };
  const trigger = makeNode("button", "session-tools-trigger");
  const body = makeNode("body");
  let bgState = { scope: "dev:parent", connected: true, items: [{ id: "p-1", kind: "bash", name: "父任务", elapsedMs: 1000 }] };

  const menuLoader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 0, viewportRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }) },
      "ui/icons.js": { icon: name => makeNode("svg", `ui-icon ${name}`) },
      "session-status.js": {
        normalizeSessionStatus: () => null,
        sessionStatusPresentation: () => ({ state: "idle", label: "", title: "" }),
      },
    },
    globals: {
      window: {
        addEventListener() {},
        removeEventListener() {},
        innerWidth: 1200,
        innerHeight: 800,
        matchMedia: () => ({ matches: false }),
        setTimeout,
        clearTimeout,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
      },
      document: {
        body,
        hidden: false,
        activeElement: null,
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        createElement: tag => makeNode(tag),
      },
    },
  });
  registerCleanup(() => menuLoader.dispose());

  const { mountSessionMenu } = await menuLoader.importModule("session-menu.js");
  const menuApi = mountSessionMenu({
    trigger,
    getContext: () => ({ deviceId: "dev", cacheScope: "dev", threadId: "parent", connected: bgState.connected, readOnly: false }),
    getBackgroundTasks: () => bgState,
    read: async () => ({ subagents: [], completedSubagents: [], sideThreads: [] }),
  });
  registerCleanup(() => { try { menuApi.dispose(); } catch {} });

  assert.equal(trigger.classList.contains("has-background-tasks"), true);
  assert.equal(menuApi.hasBackgroundTasks(), true);

  // 切入 covered 侧边会话（无后台任务）：底层主菜单 trigger 保留原状态，但当前侧边会话 hasBackgroundTasks 为 false
  menuApi.setCovered(true);
  bgState = { scope: "dev:side", connected: true, items: [] };
  menuApi.updateContext();
  assert.equal(trigger.classList.contains("has-background-tasks"), true, "covered 时底层主会话菜单触发器不应被覆写");
  assert.equal(menuApi.hasBackgroundTasks(), false, "无后台任务的侧边会话不能继承父会话的发光描边与前缀");

  // 侧边会话自身出现后台任务 -> 点亮；断线 -> 熄灭；重连拿旧快照 -> 不复燃；新快照 -> 再点亮
  const sideItems = [{ id: "s-1", kind: "bash", name: "侧边任务", elapsedMs: 500 }];
  bgState = { scope: "dev:side", connected: true, items: sideItems };
  menuApi.updateContext();
  assert.equal(menuApi.hasBackgroundTasks(), true);
  bgState = { scope: "dev:side", connected: false, items: sideItems };
  menuApi.updateContext();
  assert.equal(menuApi.hasBackgroundTasks(), false, "断线应立即熄灭侧边会话后台任务提示");
  bgState = { scope: "dev:side", connected: true, items: sideItems };
  menuApi.updateContext();
  assert.equal(menuApi.hasBackgroundTasks(), false, "重连不能让断线前的同一份侧边任务快照复活");
  bgState = { scope: "dev:side", connected: true, items: [{ ...sideItems[0], elapsedMs: 1500 }] };
  menuApi.updateContext();
  assert.equal(menuApi.hasBackgroundTasks(), true, "收到新的侧边任务快照后应重新点亮");

  // 返回父会话并解除 covered，以及 dispose 后清理
  bgState = { scope: "dev:parent", connected: true, items: [] };
  menuApi.setCovered(false);
  menuApi.updateContext();
  assert.equal(menuApi.hasBackgroundTasks(), false);
  assert.equal(trigger.classList.contains("has-background-tasks"), false);
  menuApi.dispose();
  assert.equal(menuApi.hasBackgroundTasks(), false);

  // 3. 核对 shell.js 轮询回调联动与 style.css 强调色发光描边规则
  const shellSource = await readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8");
  assert.match(shellSource, /watchTaskList\([\s\S]*?hasBackgroundTasks\?\.\(\)[\s\S]*?sessionMenu\?\.updateContext\(\)[\s\S]*?updateComposer\(\)/,
    "Codex 后台任务轮询结果改变状态时必须联动刷新输入区");
  const styleSheet = loadHarnessCss();
  const glowDecls = styleSheet.getDeclarations(".composer.has-background-tasks", { media: null });
  assert.ok(glowDecls.size > 0, "style.css 应定义 .composer.has-background-tasks 发光描边规则");
  assert.match(glowDecls.get("border-color") || "", /var\(--accent-indicator\)/, "发光描边应使用当前主题强调色 --accent-indicator");
  assert.match(glowDecls.get("box-shadow") || "", /var\(--accent-indicator\)/, "发光效果应通过外/内发光 box-shadow 呈现");
  assert.equal(styleSheet.hasAnyDeclaration(".composer.has-background-tasks", "border-width"), false, "发光描边不得改变边框宽度以免引起布局抖动");
  assert.ok(
    styleSheet.hasDeclaration(".composer", "transition", "none", { media: "(prefers-reduced-motion: reduce)" }),
    "减少动画模式下应关闭编辑框过渡动画",
  );
});


test("AGY 投影工具卡支持 edit/write 失败展示，网页搜索与动态工具按 contentItems 展示结果正文", async () => {
  const toolOutputSource = await readFile(new URL("../../assets/harness/features/messages/tool-output.js", import.meta.url), "utf8");
  assert.match(toolOutputSource, /item\.type === "webSearch" && \["claude", "antigravity"\]\.includes\(item\.source\)/,
    "AGY 网页搜索展开时应按通用结果正文展示 contentItems，而非吐出原始 JSON");

  await withHarnessMocks(
    {
      "ui/dom.js": { element: () => ({}), button: () => ({}) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/scroll-follow.js": {
        isElementLayoutVisible: () => true,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollersIn: noop,
      },
      "ui/tooltip.js": { composerTooltips: { update: noop, clearContent: noop } },
      "features/composer/options-state.js": { models: [] },
      "features/conversation/compaction.js": { compactionQueueSendReason: () => "" },
      "features/composer/prompt-editor.js": { skillVisibleName: s => s?.name || "" },
      "features/composer/skill-catalog.js": {
        readSkillsForScope: () => [],
        skillChoices: [],
        skillScope: "",
      },
    },
    async loader => {
      const { genericToolPresentation } = await loader.importModule("features/messages/item-presentation.js");
      const { toolResultParts } = await loader.importModule("features/messages/tool-info.js");

      assert.deepEqual(
        { ...genericToolPresentation({ type: "dynamicToolCall", source: "antigravity", tool: "read_file", arguments: { Path: "E:\\code\\repo\\src\\lib.rs" } }) },
        { icon: "eye", description: "读取文件 · lib.rs", explore: true },
      );
      assert.deepEqual(
        { ...genericToolPresentation({ type: "dynamicToolCall", source: "antigravity", tool: "edit_file", arguments: { Path: "E:\\code\\repo\\src\\lib.rs" } }) },
        { icon: "edit", description: "修改文件 · lib.rs" },
      );
      assert.deepEqual(
        { ...genericToolPresentation({ type: "dynamicToolCall", source: "antigravity", tool: "write_file", arguments: { Path: "E:\\code\\repo\\src\\new.rs" } }) },
        { icon: "edit", description: "写入文件 · new.rs" },
      );
      assert.deepEqual(
        { ...genericToolPresentation({ type: "dynamicToolCall", source: "antigravity", tool: "update_steps", arguments: {} }) },
        { icon: "queue", description: "更新任务状态" },
      );
      assert.deepEqual(
        { ...genericToolPresentation({ type: "dynamicToolCall", source: "antigravity", tool: "manage_task", arguments: { Action: "status" } }) },
        { icon: "terminal", description: "管理后台任务 · status" },
      );

      // dynamicToolCall、webSearch 均通过 contentItems 输出结果；mcpToolCall 通过 result.content 输出结果。
      const dynParts = toolResultParts({
        type: "dynamicToolCall", source: "antigravity", tool: "edit_file", status: "failed",
        contentItems: [{ type: "text", text: "target content not found" }],
      });
      assert.equal(dynParts.length, 1);
      assert.equal(dynParts[0].text, "target content not found");

      const webParts = toolResultParts({
        type: "webSearch", source: "antigravity", action: { type: "search", query: "rust myers" },
        contentItems: [{ type: "text", text: "Search summary" }],
      });
      assert.equal(webParts.length, 1);
      assert.equal(webParts[0].text, "Search summary");

      const mcpParts = toolResultParts({
        type: "mcpToolCall", source: "antigravity", server: "figma", tool: "get_design",
        result: { content: [{ type: "text", text: "design-ok" }], isError: false },
      });
      assert.equal(mcpParts.length, 1);
      assert.equal(mcpParts[0].text, "design-ok");
    }
  );
});


test("hover 触发气泡弹窗统一规范：上下文进度环与代理管理器均至少延迟 300ms 后再显示", async () => {
  const timers = new Map();
  let timerId = 0;
  const nodes = [];
  const ring = { textContent: "", style: { setProperty(name, data) { this[name] = data; } } };
  const makeNode = (tag, className = "", textContent = "") => {
    const attributes = {};
    const item = {
      tag, className, textContent, children: [], attributes, dataset: {}, style: {}, isConnected: true, hidden: false,
      get firstElementChild() { return this.children[0]; },
      append(...children) { this.children.push(...children); },
      setAttribute(name, value) { attributes[name] = String(value); },
      getAttribute(name) { return attributes[name] ?? null; },
      removeAttribute(name) { delete attributes[name]; },
      hasAttribute(name) { return Object.hasOwn(attributes, name); },
      closest(selector) { return selector.includes(".conversation-pane--side") ? {} : null; },
      getBoundingClientRect() { return { left: 100, top: 200, bottom: 228, right: 140, width: 120, height: 28 }; },
      matches() { return false; },
      showPopover() {},
      hidePopover() {},
      remove() { const idx = nodes.indexOf(this); if (idx >= 0) nodes.splice(idx, 1); },
    };
    return item;
  };
  const trigger = makeNode("button");
  const documentObj = {
    activeElement: null,
    documentElement: { dataset: { inputModality: "pointer", workspaceSidePanel: "true", workspaceSidePanelVisible: "true" } },
    body: { append: node => nodes.push(node) },
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element: makeNode,
        $: selector => (selector === "#context-info" ? trigger : selector === ".context-usage-ring" ? ring : null),
      },
      "ui/popup.js": { closePopup: noop },
      "core/actions.js": { closeComposerMenus: noop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: ref => (ref === "contextInfoBtn" ? trigger : null),
        readMainSessionState: () => ({ selectedId: "", creating: false, thread: null, turns: new Map() }),
      },
      "core/state.js": { connected: true, nativeConnectionVersion: 1, pageLeaving: false, session: null },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        isActiveThread: () => false,
        privateInputScope: () => "",
      },
      "features/session/instances.js": { activeInstanceId: () => "codex:local" },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => ({ tokenUsage: { modelContextWindow: 1000000, last: { totalTokens: 200000 } } }),
      },
    },
    globals: {
      document: documentObj,
      window: { innerWidth: 800, innerHeight: 600, visualViewport: null },
      setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
      clearTimeout: id => timers.delete(id),
    },
  });
  registerCleanup(() => loader.dispose());

  const tooltipMod = await loader.importModule("ui/tooltip.js");
  const metricsMod = await loader.importModule("features/composer/metrics.js");
  assert.equal(tooltipMod.HOVER_POPUP_DELAY_MS, 300);
  metricsMod.mountContextUsage();

  // 1. 触屏 pointerenter 不启动 hover 计时
  trigger.onpointerenter({ pointerType: "touch", clientX: 120, clientY: 210 });
  assert.equal(timers.size, 0);
  assert.equal(nodes.length, 0);

  // 2. 鼠标悬停至少延迟 300ms 才显示；未满 300ms 移出则取消，不闪现气泡
  trigger.onpointerenter({ pointerType: "mouse", clientX: 120, clientY: 210 });
  assert.equal(nodes.length, 0, "上下文环 hover 不得零延迟弹出");
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 300);
  trigger.onpointerleave();
  assert.equal(timers.size, 0, "等待期内离开必须取消挂起计时");
  assert.equal(nodes.length, 0);

  // 3. 300ms 等待期间移动鼠标采用最后坐标，满 300ms 后弹出
  trigger.onpointerenter({ pointerType: "mouse", clientX: 120, clientY: 210 });
  trigger.onpointermove({ pointerType: "mouse", clientX: 200, clientY: 220 });
  const flush = () => { const entries = [...timers.values()]; timers.clear(); for (const entry of entries) entry.fn(); };
  flush();
  assert.equal(nodes.length, 1);
  assert.equal(metricsMod.contextUsageTip.point.x, 200);
  assert.equal(metricsMod.contextUsageTip.point.y, 220);

  // 4. 关闭与点击固定：等待期间点击应立即显示并取消 hover 计时
  metricsMod.closeContextUsageTip();
  assert.equal(nodes.length, 0);
  trigger.onpointerenter({ pointerType: "mouse", clientX: 120, clientY: 210 });
  assert.equal(timers.size, 1);
  trigger.onclick();
  assert.equal(timers.size, 0, "点击固定应立即取消挂起的 hover 计时");
  assert.equal(nodes.length, 1);
  assert.equal(metricsMod.contextUsageTip.pinned, true);
  trigger.onclick();
  assert.equal(nodes.length, 0);

  // 5. 等待期间触发 closeContextUsageTip（如切换会话）同样取消挂起计时
  trigger.onpointerenter({ pointerType: "mouse", clientX: 120, clientY: 210 });
  assert.equal(timers.size, 1);
  metricsMod.closeContextUsageTip();
  assert.equal(timers.size, 0);
  assert.equal(nodes.length, 0);

  // 6. 键盘聚焦立即显示，不等待 hover 延迟
  documentObj.documentElement.dataset.inputModality = "keyboard";
  trigger.onfocus();
  assert.equal(timers.size, 0);
  assert.equal(nodes.length, 1);
  metricsMod.closeContextUsageTip();

  // 7. 核对独立代理管理器全局 TooltipLayer 的悬停延迟同样满足 >= 300ms 下限
  const managerTooltip = await readFile(new URL("../../apps/elves-management/src/components/ui/tooltip-layer.tsx", import.meta.url), "utf8");
  const delayMatch = managerTooltip.match(/const\s+HOVER_SHOW_DELAY_MS\s*=\s*(\d+)/);
  assert.ok(delayMatch, "代理管理器应显式定义 HOVER_SHOW_DELAY_MS");
  assert.ok(Number(delayMatch[1]) >= 300, "代理管理器 hover 气泡延迟必须至少 300ms");
});


test("统一公共按钮组件 ui/button.js：变体、高度档位、紧凑内边距、图标排列、禁用/Loading 锁宽与防重入点击拦截", async () => {
  const makeFakeNode = tag => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tag: String(tag).toLowerCase(),
      className: "",
      textContent: "",
      type: "",
      id: "",
      title: "",
      disabled: false,
      children: [],
      append(...items) { this.children.push(...items.filter(Boolean)); },
      replaceChildren(...items) { this.children = items.filter(Boolean); },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      addEventListener(name, fn) { listeners.set(name, fn); },
      click() { listeners.get("click")?.({ target: node }); },
    };
    return node;
  };

  await withHarnessMocks(
    {
      "ui/icons.js": {
        icon: name => { const n = makeFakeNode("svg"); n.className = `ui-icon icon-${name}`; return n; },
      },
    },
    async loader => {
      const buttonMod = await loader.importModule("ui/button.js");

      assert.deepEqual({ ...buttonMod.BUTTON_HEIGHTS }, { sm: 32, md: 36, lg: 40 });
      assert.deepEqual({ ...buttonMod.BUTTON_MIN_WIDTHS }, { sm: 48, md: 54, lg: 60 });
      assert.deepEqual([...buttonMod.BUTTON_SIZES], ["sm", "md", "lg"]);
      assert.deepEqual([...buttonMod.BUTTON_VARIANTS], ["secondary", "primary", "text", "danger", "danger-soft", "accent"]);

      // 1. 默认 secondary + md 及变体兼容类
      let clicks = 0;
      const primary = buttonMod.createButton({
        label: "保存",
        ariaLabel: "保存配置",
        variant: "primary",
        size: "md",
        onClick: () => { clicks++; },
      });
      assert.equal(primary.type, "button");
      assert.equal(primary.textContent, "保存");
      assert.equal(primary.getAttribute("aria-label"), "保存配置");
      assert.ok(primary.className.includes("ui-button"));
      assert.ok(primary.className.includes("ui-button--primary"));
      assert.ok(primary.className.includes("primary"));
      assert.ok(primary.className.includes("ui-button--md"));
      primary.click();
      assert.equal(clicks, 1);

      // 2. 禁用态拦截点击
      primary.disabled = true;
      primary.click();
      assert.equal(clicks, 1, "禁用按钮必须拦截点击回调");

      // 3. 紧凑模式 + 图标前置/后置 + labelClassName
      const withStartIcon = buttonMod.createButton({
        label: "添加",
        variant: "secondary",
        size: "sm",
        compact: true,
        icon: "plus",
        labelClassName: "custom-label",
      });
      assert.ok(withStartIcon.className.includes("ui-button--sm"));
      assert.ok(withStartIcon.className.includes("ui-button--compact"));
      assert.equal(withStartIcon.children.length, 2);
      assert.ok(withStartIcon.children[0].className.includes("icon-plus"));
      assert.ok(withStartIcon.children[1].className.includes("custom-label"));

      const withEndIcon = buttonMod.createButton({
        label: "下一步",
        variant: "accent",
        size: "lg",
        icon: "chevron",
        iconPosition: "end",
      });
      assert.ok(withEndIcon.className.includes("ui-button--accent"));
      assert.ok(withEndIcon.className.includes("ui-button--lg"));
      assert.equal(withEndIcon.children[0].textContent, "下一步");
      assert.ok(withEndIcon.children[1].className.includes("icon-chevron"));

      // 4. supportLoading + setButtonLoading 锁宽结构、setButtonLabel 与防重入拦截
      let submitCount = 0;
      const saveBtn = buttonMod.createButton({
        label: "保存",
        variant: "primary",
        supportLoading: true,
        labelClassName: "instance-api-btn-label",
        onClick: () => { submitCount++; },
      });
      assert.equal(saveBtn.getAttribute("aria-busy"), "false");
      assert.equal(saveBtn.children.length, 2);
      assert.equal(saveBtn.children[0].className, "ui-button-content");
      assert.equal(saveBtn.children[1].className, "ui-button-spinner");
      assert.ok(saveBtn.children[1].children[0].className.includes("icon-sessionActive"), "默认按钮加载态应挂载星轨彗星 sessionActive 图标");
      assert.equal(saveBtn.children[0].children[0].textContent, "保存");
      buttonMod.setButtonLabel(saveBtn, "确认保存");
      assert.equal(saveBtn.children[0].children[0].textContent, "确认保存");
      buttonMod.setButtonLoading(saveBtn, true, { busyLabel: "正在保存…" });
      assert.equal(saveBtn.disabled, true);
      assert.equal(saveBtn.getAttribute("aria-busy"), "true");
      assert.equal(saveBtn.getAttribute("aria-label"), "正在保存…");
      saveBtn.click();
      assert.equal(submitCount, 0, "Loading 中按钮禁止重复触发 onClick");
      buttonMod.setButtonLoading(saveBtn, false);
      assert.equal(saveBtn.disabled, false);
      assert.equal(saveBtn.getAttribute("aria-busy"), "false");
      assert.equal(saveBtn.getAttribute("aria-label"), "保存");
      saveBtn.click();
      assert.equal(submitCount, 1);

      // 4b. loadingIcon: "sessionActive" 挂载星轨彗星加载图标并保持锁宽结构（用于编辑会话消息发送按钮）
      const editSendBtn = buttonMod.createButton({
        label: "发送",
        variant: "primary",
        size: "sm",
        compact: true,
        type: "submit",
        className: "message-editor-send",
        loadingIcon: "sessionActive",
      });
      buttonMod.setButtonLoading(editSendBtn, true, { busyLabel: "正在提交修改后的消息" });
      assert.equal(editSendBtn.getAttribute("aria-busy"), "true");
      assert.equal(editSendBtn.children.length, 2);
      assert.equal(editSendBtn.children[0].className, "ui-button-content");
      assert.equal(editSendBtn.children[1].className, "ui-button-spinner");
      assert.ok(editSendBtn.children[1].children[0].className.includes("icon-sessionActive"), "星轨彗星加载态应挂载 sessionActive 图标");
      buttonMod.setButtonLoading(editSendBtn, false);
      assert.equal(editSendBtn.getAttribute("aria-busy"), "false");

      // 5. applyButton 对静态按钮补齐并切换变体与尺寸类（不重复叠加）
      const staticNode = makeFakeNode("button");
      staticNode.className = "custom-btn";
      buttonMod.applyButton(staticNode, { variant: "danger-soft", size: "sm", compact: true });
      assert.ok(staticNode.className.includes("ui-button"));
      assert.ok(staticNode.className.includes("ui-button--danger-soft"));
      assert.ok(staticNode.className.includes("ui-button--sm"));
      assert.ok(staticNode.className.includes("ui-button--compact"));
      assert.ok(staticNode.className.includes("custom-btn"));
      buttonMod.applyButton(staticNode, { variant: "text", size: "lg" });
      assert.equal(staticNode.className.includes("ui-button--danger-soft"), false);
      assert.equal(staticNode.className.includes("ui-button--sm"), false);
      assert.ok(staticNode.className.includes("ui-button--text"));
      assert.ok(staticNode.className.includes("ui-button--lg"));
    },
    { globals: { document: { createElement: makeFakeNode } } }
  );
});


test("Harness 普通按钮 CSS 与页面迁移：.ui-button 遵循 DESIGN.md 规范且核心页面已统一接入", async () => {
  const css = loadHarnessCss();
  const [indexHtml, dialogJs, remoteJs, scheduledJs, apiSettingsJs, instanceJs, approvalsJs, loginJs, shellJs, taskViewsJs, messageEditJs] = await Promise.all([
    readFile(new URL("../../assets/harness/index.html", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/remote-access.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-api-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/approvals.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/session/login.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/task-views.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/message-edit.js", import.meta.url), "utf8"),
  ]);

  // 1. index.html 预加载 ui/button.js，启动缓存重试按钮使用 .ui-button
  assert.ok(indexHtml.includes('<link rel="modulepreload" href="/ui/button.js">'));
  assert.match(indexHtml, /id="initial-cache-retry"[^>]*ui-button/);

  // 2. style.css .ui-button 严格满足 DESIGN.md 普通 Button 尺寸、最小宽（1.5×高）、图标与文字等大（1em）、连续线性窄屏内边距、图标间距、1px 内描边与锁宽 Loading
  assert.ok(css.hasDeclaration(".ui-button", "--ui-button-height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-button", "--ui-button-pad-x", /^var\(--ui-control-pad-x,\s*10px\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-button", "gap", "5px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-button", "width", "max-content", { media: null }));
  assert.ok(css.hasDeclaration(".ui-button", "min-width", "calc(var(--ui-button-height) * 1.5)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-button", "line-height", "1.2", { media: null }));
  for (const iconSel of [".ui-button > .ui-icon", ".ui-button-content > .ui-icon"]) {
    assert.ok(css.hasDeclaration(iconSel, "flex", "0 0 1em", { media: null }));
    assert.ok(css.hasDeclaration(iconSel, "width", "1em", { media: null }));
    assert.ok(css.hasDeclaration(iconSel, "height", "1em", { media: null }));
  }
  assert.ok(css.hasDeclaration(".ui-button--sm", "--ui-button-height", "32px"));
  assert.ok(css.hasDeclaration(".ui-button--sm", "font-size", "var(--control-font-size-sm)"));
  assert.ok(css.hasDeclaration(".ui-button--md", "--ui-button-height", "36px"));
  assert.ok(css.hasDeclaration(".ui-button--md", "font-size", "var(--control-font-size-md)"));
  assert.ok(css.hasDeclaration(".ui-button--lg", "--ui-button-height", "40px"));
  assert.ok(css.hasDeclaration(".ui-button--lg", "font-size", "var(--control-font-size-lg)"));
  assert.ok(css.hasDeclaration(".ui-button--compact", "--ui-button-pad-x", "5px"));
  assert.ok(css.hasDeclaration(":root", "--ui-control-pad-x", /^calc\(5px \+ \(clamp\(360px,\s*100vw,\s*760px\) - 360px\) \/ 80\)$/, { media: null }));
  assert.ok(css.hasDeclaration(/(?:^|\s)\.ui-button:focus-visible$/, "outline", "1px solid var(--focus-ring)", { media: null }));
  assert.ok(css.hasDeclaration(/(?:^|\s)\.ui-button:focus-visible$/, "outline-offset", "-1px", { media: null }));
  assert.ok(css.hasDeclaration(/(?:^|\s)\.ui-button:focus-visible$/, "border-color", "transparent", { media: null }));
  assert.ok(css.hasDeclaration(".ui-button[aria-busy=true] > .ui-button-content", "visibility", "hidden"));
  assert.ok(css.hasDeclaration(".ui-button[aria-busy=true] > .ui-button-spinner", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".ui-button[aria-busy=true]", "opacity", "1"));
  assert.ok(css.hasDeclaration(".ui-button[aria-busy=true]", "cursor", "wait"));
  const spinnerTrackSel = sel => /(?::is\([^)]*\.ui-button-spinner[^)]*\)|\.ui-button-spinner)\s+\.session-active-track$/.test(sel);
  assert.ok(css.hasDeclaration(spinnerTrackSel, "stroke", "currentColor"));
  assert.ok(css.hasDeclaration(spinnerTrackSel, "stroke-opacity", /^(?:0)?\.24$/));
  assert.equal(css.hasAnyDeclaration(".ui-button-spinner", "border-radius", "50%"), false, "全站按钮加载态已切为星轨彗星，不得保留旧 CSS 边框圆环");
  assert.equal(css.hasAnyDeclaration(".ui-spinner", "border-radius", "50%"), false, "全站状态块加载态已切为星轨彗星，不得保留旧 CSS 边框圆环");
  assert.equal(css.hasAnyDeclaration(".ui-mini-spinner", "border-radius", "50%"), false, "轻量加载态已切为星轨彗星，不得保留旧 CSS 边框圆环");
  assert.equal(css.hasAnyDeclaration(".mcp-cell-spinner", "border-radius", "50%"), false, "MCP/Skills 加载态已切为星轨彗星，不得保留旧 CSS 边框圆环");
  assert.ok(css.hasDeclaration(".message-editor-send[aria-busy=true]", "opacity", "1"));
  assert.ok(css.hasDeclaration(".message-editor-send[aria-busy=true]", "cursor", "wait"));
  assert.match(messageEditJs, /className:\s*"message-editor-send",\s*loadingIcon:\s*"sessionActive"/);
  assert.match(messageEditJs, /setButtonLoading\(edit\.send,\s*submitting,\s*\{[\s\S]*?loadingIcon:\s*"sessionActive"/);
  assert.ok(css.hasDeclaration(".ui-button--primary", "background", /^var\(--surface-button-bg,\s*var\(--button-bg\)\)$/));

  // 3. 关键页面均已统一接入 ui/button.js / .ui-button
  for (const [name, content] of [
    ["ui/dialog.js", dialogJs],
    ["features/remote-access.js", remoteJs],
    ["features/scheduled-tasks.js", scheduledJs],
    ["features/settings/instance-api-settings.js", apiSettingsJs],
    ["features/settings/instance-settings.js", instanceJs],
    ["features/approvals.js", approvalsJs],
    ["features/session/login.js", loginJs],
    ["task-views.js", taskViewsJs],
  ]) {
    assert.match(content, /from\s+["'][^"']*button\.js["']/, `${name} 应通过 ui/button.js 统一创建普通按钮`);
  }
  assert.match(taskViewsJs, /createButton\(\{[^}]*variant:"danger-soft"[^}]*className:"task-stop"/);
  assert.equal(css.hasAnyDeclaration(".task-stop", "border-radius", "6px"), false);
  assert.equal(css.findRules(/\.task-stop:focus-visible/).length, 0);
  const sessionComposerJs = await readFile(new URL("../../assets/harness/features/composer/composer-dom.js", import.meta.url), "utf8");
  assert.match(shellJs, /id="related-session-back" class="ui-button ui-button--text/);
  assert.match(shellJs, /mountComposer:\s*createSessionComposer/);
  assert.match(sessionComposerJs, /ownershipRetryBtn = createButton\(\{/);
  assert.match(sessionComposerJs, /ownershipReleaseBtn = createButton\(\{/);
  // 专用按钮保持豁免（#send 圆形发送按钮不误加 ui-button）
  assert.match(sessionComposerJs, /sendBtn = element\("button", "send-button"\)/);
});


test("侧栏搜索框与公共日期时间触发器遵循 DESIGN.md 36px 高度、连续线性 10px/5px 边距、1px 内描边与等高防跳动", async () => {
  const css = loadHarnessCss();
  const shellJs = await readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8");
  assert.match(shellJs, /applySearchInput\(searchControl,/);
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "--ui-input-height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "--ui-input-pad-x", /^var\(--ui-control-pad-x,\s*10px\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "display", "flex", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "align-items", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "min-width", "60px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "height", "var(--ui-input-height)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "min-height", "var(--ui-input-height)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "border", "1px solid var(--line)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "border-radius", "var(--radius-control)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-wrap", "background", /^var\(--composer-bg,\s*var\(--bg\)\)$/, { media: null }));
  for (const focusSel of [
    ":is(:root, :root[data-input-modality=pointer]) .ui-input-action-wrap[data-input-focused=true]:focus-within",
    ":root:not([data-input-modality=pointer]) .ui-input-action-wrap:focus-within",
  ]) {
    assert.ok(css.hasDeclaration(focusSel, "outline", "1px solid var(--focus-ring)", { media: null }));
    assert.ok(css.hasDeclaration(focusSel, "outline-offset", "-1px", { media: null }));
    assert.ok(css.hasDeclaration(focusSel, "border-color", "transparent", { media: null }));
  }
  assert.ok(css.hasDeclaration(".ui-input-search > .ui-input-search-field", "padding-right", "var(--ui-input-pad-x)"));
  assert.ok(css.hasDeclaration(/^\.ui-input-search:has\(\s*>\s*\.ui-input-search-clear:not\(\[hidden\]\)\)\s*>\s*\.ui-input-search-field$/, "padding-right", "0"));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "display", "inline-flex", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "align-items", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "justify-content", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "flex", "0 0 auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "width", "auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "min-width", "32px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "height", "100%", { media: null }));
  assert.ok(css.hasDeclaration(".sidebar-search-control", "font-size", "var(--control-font-size-sm)"));
  assert.ok(css.hasDeclaration(":root", "--ui-control-pad-x", /^calc\(5px \+ \(clamp\(360px,\s*100vw,\s*760px\) - 360px\) \/ 80\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".new-chat", "height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".new-chat", "min-height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".new-chat", "font-size", "var(--control-font-size-md)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "--ui-datetime-height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "--ui-datetime-pad-x", /^var\(--ui-control-pad-x,\s*10px\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "min-width", "60px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "height", "var(--ui-datetime-height)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "min-height", "var(--ui-datetime-height)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "padding", "0 var(--ui-datetime-pad-x)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "border", "1px solid var(--line)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "border-radius", "var(--radius-control)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "background", /^var\(--composer-bg,\s*var\(--bg\)\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "color", "var(--text)", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger", "font-size", "var(--control-font-size-md)", { media: null }));
  for (const dtFocusSel of [
    ":root:not([data-input-modality=pointer]) .ui-datetime-trigger:focus-visible",
    ":root:not([data-input-modality=pointer]) .ui-datetime-trigger--mode-icon:focus-within",
    ":is(:root, :root[data-input-modality=pointer]) .ui-datetime-trigger--mode-icon[data-input-focused=true]:focus-within",
    ":is(:root, :root[data-input-modality=pointer]) .ui-datetime-trigger[aria-expanded=true]",
  ]) {
    assert.ok(css.hasDeclaration(dtFocusSel, "outline", "1px solid var(--focus-ring)", { media: null }));
    assert.ok(css.hasDeclaration(dtFocusSel, "outline-offset", "-1px", { media: null }));
    assert.ok(css.hasDeclaration(dtFocusSel, "border-color", "transparent", { media: null }));
  }
  assert.ok(css.hasDeclaration(".ui-datetime-trigger[aria-invalid=true]", "border-color", "var(--danger)"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger--compact", "--ui-datetime-pad-x", "5px"));
});


function createSelectionMocks(state) {
  return {
    "markdown.js": { warmMarkdownRenderer: noop },
    "ui/dom.js": { $: () => null, element: () => ({}) },
    "ui/notice.js": { notice: noop },
    "ui/popup.js": { closePopup: noop },
    "ui/select.js": { setSelectValue: noop },
    "core/actions.js": {
      closeComposerMenus: noop,
      loadSidebar: asyncNoop,
      reloadThread: asyncNoop,
      renderApprovals: noop,
      renderMessages: noop,
      renderSidebar: noop,
      updateComposer: noop,
    },
    "core/pane-registry.js": {
      canMainPaneTakeFocus: () => false,
      getMainConversationPane: () => null,
      getMainPaneAttachments: () => null,
      getMainPaneComposer: () => null,
      getMainPaneRef: () => null,
      getConversationPanesForThread: () => [],
      getSubscribedConversationPanes: () => [],
      readMainSessionState: () => ({
        creating: state.creating,
        selectedId: state.selectedId,
        thread: state.thread,
        selectionVersion: state.selectionVersion ?? 1,
        turns: new Map(),
      }),
    },
    "core/stores.js": { readCache: {}, transcriptCache: {} },
    "features/composer/creation-state.js": {
      creationBackend: "codex",
      assignCreationBackend: noop,
      creationInstanceId: "",
      setCreationInstanceId: noop,
      setCreationProject: noop,
    },
    "features/composer/draft-restore.js": { restoreDraft: noop, restoreQueuedMessageEdit: noop },
    "features/composer/drafts.js": { draftKey: () => "", rememberDraft: noop },
    "features/composer/model-catalog.js": {
      modelContextKey: () => "",
      reconcileRemoteFastPreference: noop,
    },
    "features/composer/new-chat.js": { resetComposerOptions: noop },
    "features/composer/options-state.js": {
      modelCatalogByKey: new Map(),
      modelDefaults: {},
      modelsLoadedAt: 0,
      modelsPromise: null,
      modelsScope: "",
      setModelLoadError: noop,
      setModelsPromise: noop,
      setModelsRetryAt: noop,
    },
    "features/composer/prompt-editor.js": {
      focusPromptEnd: noop,
      requestPromptEndFocus: noop,
      syncRequestedPromptEndFocus: noop,
    },
    "features/composer/selected-skills.js": { renderSelectedSkills: noop },
    "features/composer/skill-catalog.js": { setSelectedSkills: noop },
    "features/composer/skill-context.js": { readSkillCatalogRecordForContext: () => null },
    "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
    "features/quotes/render.js": { closeQuotePreviewPopover: noop },
    "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
    "features/conversation/compaction.js": { compactionLocked: () => false, reconcileCompaction: noop },
    "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
    "features/conversation/history-state.js": { clearThreadInlineError: noop, setRecentHistoryPage: noop },
    "features/conversation/history-view.js": { restoreTranscript: noop, syncMessagesEmptyState: noop },
    "features/conversation/history.js": { historyPlaceholder: noop },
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
    "features/session/connection-state.js": { stream: null, streamBackoff: 0, streamRetry: 0 },
    "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
    "features/session/instances.js": {
      activeInstanceId: () => state.thread?.instanceId || "antigravity:local",
      creationLocationText: () => "",
      newChatBackendOptions: () => [],
      threadLocation: () => "",
    },
    "features/session/related.js": {
      animateRelatedSessionExit: noop,
      dismissSideCreation: noop,
      finishRelatedSessionExit: noop,
      prepareRelatedSessionExit: noop,
      relatedViewForThread: id => state.relatedViewForThread?.(id) ?? null,
      sideThreadExpired: () => false,
      syncRelatedSessionLayout: noop,
    },
    "features/session/side-panel.js": { requestSideComposerFocus: noop, syncRequestedSideInput: noop },
    "features/session/thread-cache.js": {
      cachedReadingPosition: () => null,
      currentThreadDisplay: () => state.thread,
      discardPersistentThreadDisplay: noop,
      optionalCachedRead: async () => null,
      persistentThreadDisplayAllowed: () => false,
      readScope: () => "",
      rememberReadingPosition: noop,
      threadEphemeralState: () => null,
    },
    "features/session/thread-display.js": { rememberThreadDisplay: noop },
    "features/shell-state.js": {
      closeMobileSidebar: noop,
      messagesWidthAnchor: null,
      sessionMenu: null,
      sessionTools: null,
    },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    "features/approval-requests.js": { mergeBlockingRequestsRead: noop },
    "features/approval-state.js": { blockingRequestState: () => ({}) },
    "ui/tooltip.js": {
      HOVER_POPUP_DELAY_MS: 300,
      composerTooltips: { update: noop, clearContent: noop },
      sideTooltipPoint: () => ({ left: 0, top: 0 }),
    },
  };
}

test("Antigravity 实例开放本地转录只读子智能体：仅在后台声明 subagents 能力时启用菜单与正文卡片，侧边保持禁用", async () => {
  const parentId = "antigravity-027a2c7f-9939-46e3-a555-607bfd5db7c7";
  const childId = "antigravity-agent-027a2c7f-9939-46e3-a555-607bfd5db7c7__945a55fc-4560-4180-8d04-304de672710a";
  const state = {
    creating: false,
    selectedId: parentId,
    thread: { id: parentId, backend: "antigravity", capabilities: { subagents: false, sideThreads: false } },
  };

  const loader = createHarnessModuleLoader({
    mocks: createSelectionMocks(state),
  });
  registerCleanup(() => loader.dispose());

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setSession({ capabilities: { serviceSubagents: true, serviceSideThreads: true, antigravitySessions: true } });
  const capMod = await loader.importModule("features/session/capabilities.js");
  const selMod = await loader.importModule("features/conversation/selection.js");

  // 1. 合法 AGY 子智能体 ID 满足 antigravityThreadId 与 validRelatedThreadId 路由规则
  assert.equal(capMod.antigravityThreadId(parentId), true);
  assert.equal(capMod.antigravityThreadId(childId), true);
  assert.equal(capMod.validRelatedThreadId(childId), true);
  assert.equal(capMod.conversationBackend({ id: childId }), "antigravity");

  // 2. 未声明 subagents 能力的旧 AGY 后台保持禁用（不借用 Codex 的 serviceSubagents）
  assert.equal(capMod.subagentsEnabled(), false);
  assert.equal(capMod.sideThreadsEnabled(), false);

  // 3. 新后台明确声明 capabilities.subagents === true 时开放只读子智能体，侧边仍禁用
  state.thread = { id: parentId, backend: "antigravity", capabilities: { subagents: true, sideThreads: false } };
  assert.equal(capMod.subagentsEnabled(), true);
  assert.equal(capMod.sideThreadsEnabled(), false);

  // 4. 打开 AGY 子智能体详情时保持只读且仍识别为 antigravity 后端
  state.selectedId = childId;
  state.thread = { id: childId, backend: "antigravity", viewKind: "subagent", readOnly: true,
    capabilities: { subagents: true, sideThreads: false } };
  assert.equal(capMod.isAntigravity(), true);
  assert.equal(capMod.threadReadOnly(childId), true);
  assert.equal(capMod.subagentsEnabled(), true);
  assert.equal(capMod.sideThreadsEnabled(), false);

  // 5. 刷新或从新建页/其他会话回退到 AGY/Claude 子代理时，不因 thread 尚未加载或 Codex serviceSubagents=false 而误弹回主会话
  const agyView = { kind: "subagent", threadId: childId, parentThreadId: parentId };
  const claudeParent = "claude-00000000-0000-4000-8000-000000000001";
  const claudeChild = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  const claudeView = { kind: "subagent", threadId: claudeChild, parentThreadId: claudeParent };
  coreStateMod.setSession({ capabilities: { serviceSubagents: false, serviceSideThreads: false,
    antigravitySessions: true, claudeSessions: true } });
  state.thread = null;
  state.selectedId = null;
  assert.equal(selMod.canSelectRelatedView(agyView, childId), true, "冷刷新 AGY 子代理不应借 Codex 能力误拒");
  assert.equal(selMod.canSelectRelatedView(claudeView, claudeChild), true, "冷刷新 Claude 子代理不应借 Codex 能力误拒");
  assert.equal(selMod.canSelectRelatedView({ kind: "side", threadId: childId, parentThreadId: parentId }, childId), false);
  // 已加载旧后台主会话且明确声明 subagents: false 时仍立即拦截
  state.thread = { id: parentId, backend: "antigravity", capabilities: { subagents: false } };
  assert.equal(selMod.canSelectRelatedView(agyView, childId), false);
  // 切换至 Codex 子代理仍严格遵循 serviceSubagents
  assert.equal(selMod.canSelectRelatedView({ kind: "subagent", threadId: "codex-sub", parentThreadId: "codex-main" }, "codex-sub"), false);
});


test("Antigravity 侧边会话前端全链路：能力门禁、手机整页禁编辑、metrics 源隔离、实例高级选项开关与主会话删除提示", async () => {
  const parentId = "antigravity-027a2c7f-9939-46e3-a555-607bfd5db7c7";
  const sideId = "antigravity-99999999-1111-4000-8000-000000000002";
  const state = {
    creating: false,
    selectedId: parentId,
    selectionVersion: 1,
    thread: { id: parentId, backend: "antigravity", capabilities: { subagents: true, sideThreads: true } },
    relatedViewForThread: id => (relatedStateMod.relatedSessionView?.threadId === id ? relatedStateMod.relatedSessionView : null),
  };

  const loader = createHarnessModuleLoader({
    mocks: createSelectionMocks(state),
    globals: {
      location: { origin: "http://127.0.0.1:45223" },
      document: { hidden: false },
    },
  });
  registerCleanup(() => loader.dispose());

  const coreStateMod = await loader.importModule("core/state.js");
  const sessionObj = {
    device: { id: "dev-1" },
    capabilities: {
      serviceSubagents: true,
      serviceSideThreads: true,
      antigravitySessions: true,
      sessionMetrics: true,
    },
  };
  coreStateMod.setSession(sessionObj);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setNativeConnectionVersion(1);
  const relatedStateMod = await loader.importModule("features/session/related-state.js");
  const capMod = await loader.importModule("features/session/capabilities.js");
  const actionCapMod = await loader.importModule("features/session/action-capabilities.js");
  const selMod = await loader.importModule("features/conversation/selection.js");
  const metricsMod = await loader.importModule("features/composer/metrics.js");

  // 1) AGY 主会话声明 capabilities.sideThreads === true 时开放侧边，rebind 暂态走缓存不闪灰；Claude 仍禁用。
  assert.equal(capMod.sideThreadsEnabled(), true);
  relatedStateMod.threadSideCapabilities.set(JSON.stringify([capMod.privateInputScope(sessionObj), parentId]), true);
  state.thread = null;
  assert.equal(capMod.sideThreadsEnabled(parentId), true, "rebind 暂态应命中 threadSideCapabilities 缓存");
  assert.equal(capMod.sideThreadsEnabled("claude-00000000-0000-4000-8000-000000000001"), false, "Claude 侧边仍保持禁用");

  // 2) AGY 侧边会话本身 sideThreadsEnabled() 保持 true（保障轮询/租约），但严格禁止手机整页历史消息编辑，且 metrics.source 为 antigravity-acp。
  state.selectedId = sideId;
  relatedStateMod.setRelatedSessionView({ kind: "side", threadId: sideId, parentThreadId: parentId });
  state.thread = {
    id: sideId,
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "side",
    serviceSide: true,
    ephemeral: false,
    parentThreadId: parentId,
    messageEditReady: true,
    capabilities: { sideThreads: false, messageEdit: true },
  };
  assert.equal(capMod.sideThreadsEnabled(), true);
  assert.equal(actionCapMod.threadSentMessageEditAllowed(sideId), false, "AGY 侧边会话必须优先拦截历史消息编辑入口");
  const metricsCtx = metricsMod.composerMetricsContext();
  assert.equal(metricsCtx?.source, "antigravity-acp", "AGY 侧边底栏统计必须使用 antigravity-acp，不得写死 codex-side");

  // 3) canSelectRelatedView 对 AGY 侧边在冷刷新放行，主会话显式声明 sideThreads: false 时拦截。
  state.thread = null;
  assert.equal(selMod.canSelectRelatedView({ kind: "side", threadId: sideId, parentThreadId: parentId }, sideId), true);
  state.thread = { id: parentId, backend: "antigravity", capabilities: { sideThreads: false } };
  assert.equal(selMod.canSelectRelatedView({ kind: "side", threadId: sideId, parentThreadId: parentId }, sideId), false);

  // 4) Antigravity 实例设置页高级选项：渲染“持久侧边会话”开关，并在旧 CLI 不支持侧边时禁用提示升级。
  const collectNodeText = n => (!n ? "" : (n.textContent || "") + (n.children || []).map(collectNodeText).join(""));
  for (const [val, capSide, expectDisabled] of [
    [false, true, false],
    [true, true, false],
    [false, false, true],
  ]) {
    const scenario = await mountInstanceSettingsScenario({
      desktopCapability: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      capabilities: { sideThreads: capSide },
      extraSettings: [],
      settingsOverrides: { persistentSideThreads: val },
    });
    const sectionTitles = scenario.page.querySelectorAll("h4").map(collectNodeText);
    assert.ok(sectionTitles.includes("高级选项"), "Antigravity 设置页应渲染高级选项分组");
    const persistentSwitch = scenario.findById("settings-general-persistentSideThreads");
    assert.ok(persistentSwitch, "高级选项应渲染持久侧边会话开关");
    assert.equal(persistentSwitch.checked, val);
    assert.equal(persistentSwitch.disabled, expectDisabled);
    scenario.mounted.dispose();
  }

  // 5) 删除确认弹窗：统一简化为永久删除原生会话历史与草稿提示，并保留 nativePermanent = claude || antigravity 永久删除门禁。
  const deletionSource = await readFile(new URL("../../assets/harness/features/sidebar/thread-deletion.js", import.meta.url), "utf8");
  assert.match(deletionSource, /const nativePermanent = claude \|\| antigravity;/);
  assert.match(deletionSource, /`将永久删除「\$\{record\.title\}」及其原生会话历史与草稿，不可恢复；项目文件不受影响。`/);

  // 6) R1/方案A 回归：手机整页 AGY 侧边占位符不误显 Codex 文案且不依赖外层闭包 fixedThread；闲置退订临时侧边允许 markRead；设置页 capabilityError 不重复渲染。
  const composerSource = await readFile(new URL("../../assets/harness/features/composer/composer-view-model.js", import.meta.url), "utf8");
  assert.match(
    composerSource,
    /backend === "antigravity" \? \(active \? \(runningPlaceholder \|\| "继续输入，消息会排队等待发送…"\)\s*:\s*\(capabilities\?\.fixedThread === true && sideIdlePlaceholder \? sideIdlePlaceholder\s*:\s*"给 Antigravity 发送消息，输入 \/ 选择命令…"\)\)/
  );
  state.selectedId = sideId;
  state.thread = {
    id: sideId,
    backend: "antigravity",
    viewKind: "side",
    serviceSide: true,
    ephemeral: true,
    readOnly: true,
    sideIdleReleased: true,
    sideThreadExpired: false,
  };
  assert.equal(capMod.threadReadOnly(sideId), true);
  assert.equal(capMod.threadActionReadOnly("markRead", sideId), false, "闲置退订的临时侧边必须放行 markRead 以清除未读蓝点");
  const relatedSource = await readFile(new URL("../../assets/harness/features/session/related.js", import.meta.url), "utf8");
  assert.match(relatedSource, /会话不存在或已删除\|会话已永久删除/);

  const dedupScenario = await mountInstanceSettingsScenario({
    desktopCapability: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    models: [],
    capabilities: { sideThreads: true },
    capabilityError: "探活超时",
    extraSettings: [],
    settingsOverrides: { hiddenModelIds: [], persistentSideThreads: false },
  });
  const hintTexts = dedupScenario.page.querySelectorAll(".appearance-hint").map(collectNodeText);
  assert.equal(hintTexts.filter(text => text.includes("探活超时")).length, 1, "探活超时错误应仅由 renderModelVisibility 渲染一次");
  assert.equal(
    hintTexts.filter(text => text.includes("部分 Antigravity 实例能力核对失败")).length,
    0,
    "当 renderModelVisibility 已渲染过空目录 capabilityError 时，常规与高级选项不得重复渲染"
  );
  dedupScenario.mounted.dispose();

  // 7) 方案 A 架构收口回归：
  // 7a) panePollingEnabled 面板级纯判定不耦合左侧主面板单例状态（切 Claude / 新建态 / 不支持侧边的 AGY 主会话均不中断右侧轮询）。
  const agySubagentId = "antigravity-agent-parent__child";
  const claudeMainId = "claude-00000000-0000-4000-8000-000000000001";
  for (const mainSetup of [
    { creating: false, selectedId: claudeMainId, thread: { id: claudeMainId, backend: "claude", capabilities: {} } },
    { creating: true, selectedId: "", thread: null },
    { creating: false, selectedId: parentId, thread: { id: parentId, backend: "antigravity", capabilities: { sideThreads: false } } },
  ]) {
    state.creating = mainSetup.creating;
    state.selectedId = mainSetup.selectedId;
    state.thread = mainSetup.thread;
    assert.equal(capMod.panePollingEnabled("side", sideId, null, sessionObj), true, "AGY 侧边面板冷启动轮询不得受主面板状态干扰");
    assert.equal(
      capMod.panePollingEnabled("side", sideId, { id: sideId, backend: "antigravity", viewKind: "side", serviceSide: true }, sessionObj),
      true,
      "AGY 侧边面板就绪轮询不得受主面板切换影响"
    );
    assert.equal(capMod.panePollingEnabled("subagent", agySubagentId, null, sessionObj), true, "AGY 子智能体面板轮询不得受主面板影响");
  }
  assert.equal(capMod.panePollingEnabled("side", claudeMainId, null, sessionObj), false, "Claude 不开放侧边轮询");
  assert.equal(
    capMod.panePollingEnabled("subagent", agySubagentId, { id: agySubagentId, backend: "antigravity", capabilities: { subagents: false } }, sessionObj),
    false,
    "显式声明 subagents: false 的子智能体面板应停止轮询"
  );
  const readerSource = await readFile(new URL("../../assets/harness/features/conversation/session-reader.js", import.meta.url), "utf8");
  assert.match(readerSource, /const allowed = panePollingEnabled\(paneMode, activeThreadId\(\), state\.thread\);/);

  // 7b) dismissSideCreation 手机全屏退出（无动画与带动画两条路径）均必须调用 updateComposer 解除输入锁。
  for (const animate of [false, true]) {
    let composerUpdated = 0;
    let coveredDuringComposerUpdate = false;
    let layoutSynced = 0;
    let panelRemoved = false;
    let lastCovered = null;
    const panel = {
      inert: false,
      classList: { removed: [], remove(name) { this.removed.push(name); } },
      remove() { panelRemoved = true; },
      addEventListener() {},
      removeEventListener() {},
    };
    const workspace = {
      hidden: false,
      inert: true,
      classList: { toggle() {}, remove() {} },
    };
    let relatedModRef = null;
    const dismissLoader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/button.js": { createButton: () => ({}) },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/dom.js": { $: sel => (sel === ".workspace" ? workspace : null), element: () => ({}) },
        "ui/icons.js": { icon: () => ({}) },
        "ui/notice.js": { notice: noop },
        "ui/popup.js": { closePopup: noop },
        "core/actions.js": {
          closeComposerMenus: noop,
          mutate: asyncNoop,
          reloadThread: asyncNoop,
          renderMessages: noop,
          renderSidebar: noop,
          retryConnectionRecovery: noop,
          selectThread: asyncNoop,
          showWelcome: noop,
          updateComposer() {
            composerUpdated += 1;
            // 在 updateComposer 同步触发真实 syncRelatedSessionLayout()，校验 sideCreationExitHandle 已就位维持 sessionMenu.setCovered(true)
            relatedModRef?.syncRelatedSessionLayout?.();
            coveredDuringComposerUpdate = lastCovered === true;
          },
        },
        "core/pane-registry.js": {
          conversationPaneFromNode: () => null,
          getMainConversationPane: () => null,
          getMainPaneRef: () => null,
          readMainSessionState: () => ({ selectedId: "", creating: false, thread: null }),
        },
        "core/stores.js": { readCache: {}, transcriptCache: {} },
        "core/util.js": { randomId: () => "nav-owner" },
        "features/api.js": { api: asyncNoop, operationErrorState: () => "unknown", receiptResultState: () => "unknown" },
        "features/composer/model-choice.js": { currentEffort: () => "", currentModelId: () => "" },
        "features/composer/options-state.js": { permissionWrites: new Map() },
        "features/composer/send-state.js": { pendingFeedbackReady: () => false },
        "features/conversation/live-store.js": { removeLiveThreadStore: noop },
        "features/conversation/selection-state.js": {
          relatedSelectionVersion: 0,
          setRelatedReturnTranscript: noop,
          setRelatedSelectionVersion: noop,
          setSuppressAutomaticNewChat: noop,
          syncThreadHash: noop,
        },
        "features/messages/user-content.js": { markVisibleThreadRead: noop },
        "features/session/capabilities.js": {
          antigravityThreadId: () => false,
          normalizeRelatedView: () => null,
          privateInputScope: () => "scope-1",
          sideThreadsEnabled: () => true,
          subagentsEnabled: () => true,
          threadOwnedElsewhere: () => false,
          threadReadOnly: () => false,
          validRelatedThreadId: () => true,
        },
        "features/session/side-panel.js": {
          syncSideThreadPresence() { layoutSynced += 1; },
        },
        "features/session/thread-cache.js": {
          discardPersistentThreadDisplay: noop,
          readScope: () => "",
          threadDisplayKey: () => "",
          threadDisplays: new Map(),
        },
        "features/session/thread-display.js": { syncRelatedModelDisplay: noop },
        "features/shell-state.js": {
          sessionMenu: { setCovered(v) { lastCovered = v; }, updateContext: noop, reposition: noop },
          sessionTools: null,
          setSessionMenu: noop,
          syncRelatedSidebarLayout: noop,
        },
        "features/sidebar/actions.js": { filterSideThreadSidebar: noop },
        "features/sidebar/list-state.js": {
          applySidebarThreadOwnership: noop,
          markSidebarThreadReadLocally: noop,
          sidebarReadRefreshSuppressions: new Map(),
        },
      },
      globals: {
        matchMedia: () => ({ matches: false }),
        window: { matchMedia: () => ({ matches: false }) },
        setTimeout: fn => ({ fn }),
        clearTimeout() {},
      },
    });
    registerCleanup(() => dismissLoader.dispose());

    const relStateMod = await dismissLoader.importModule("features/session/related-state.js");
    relatedModRef = await dismissLoader.importModule("features/session/related.js");
    relStateMod.setRelatedExitTransition(null);
    relStateMod.setSideCreationView({ record: { id: "req-1", autoOpen: true, scope: "other" }, workspace, panel, status: {} });

    relatedModRef.dismissSideCreation({ canceled: true, animate });
    assert.equal(relStateMod.sideCreationView, null);
    assert.equal(workspace.inert, false);
    assert.equal(composerUpdated, 1, `手机全屏 dismissSideCreation(animate=${animate}) 退出时必须调用 updateComposer()`);
    if (!animate) {
      assert.equal(panelRemoved, true);
      assert.equal(layoutSynced >= 1, true);
    } else {
      assert.equal(panel.inert, true);
      assert.deepEqual(panel.classList.removed, ["session-tools-visible"]);
      assert.equal(coveredDuringComposerUpdate, true, "带动画退场调用 updateComposer() 时 sideCreationExitHandle 必须已就位，防止提前解除 sessionMenu 冻结");
    }
    dismissLoader.dispose();
  }
});


test("统一公共日期时间组件 ui/datetime.js：触发器三档尺寸、左侧无标题快捷栏、复用公共 Select、日历列内同行底栏与 Esc 撤销回焦", async () => {
  const docListeners = new Map();
  const bodyChildren = [];
  let activeElement = null;

  function makeNode(tag, className = "", text = undefined) {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className,
      textContent: text ?? "",
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      disabled: false,
      hidden: false,
      isConnected: true,
      focusCount: 0,
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      removeAttribute(name) { attrs.delete(name); },
      append(...items) {
        for (const item of items) {
          if (!item) continue;
          item.parentNode = node;
          node.children.push(item);
        }
      },
      insertBefore(item, ref) {
        if (!item) return;
        item.parentNode = node;
        const idx = node.children.indexOf(ref);
        if (idx >= 0) node.children.splice(idx, 0, item);
        else node.children.unshift(item);
      },
      replaceChildren(...items) {
        node.children = [];
        node.append(...items);
      },
      remove() {
        if (!node.parentNode) return;
        const list = node.parentNode.children;
        const idx = list.indexOf(node);
        if (idx >= 0) list.splice(idx, 1);
        node.parentNode = null;
      },
      contains(target) {
        if (target === node) return true;
        return node.children.some(child => child.contains?.(target));
      },
      closest(selector) { return selector.includes(".conversation-pane--side") ? {} : null; },
      getBoundingClientRect() { return { left: 100, top: 100, right: 320, bottom: 136, width: 220, height: 36 }; },
      querySelector(selector) {
        const all = collectAll(node);
        if (selector.includes("is-selected")) {
          return all.find(n => n.className.split(" ").includes("is-selected") && !n.disabled)
            || all.find(n => n.tagName === "BUTTON" && !n.disabled) || null;
        }
        return null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
        if (ev.type === "change" && typeof node.onchange === "function") node.onchange(ev);
        return true;
      },
      focus() { node.focusCount += 1; activeElement = node; },
      click() {
        if (typeof node.onclick === "function") node.onclick({ target: node });
        for (const fn of listeners.get("click") || []) fn({ target: node });
      },
    };
    return node;
  }

  function collectAll(root) {
    const out = [root];
    for (const child of root.children || []) out.push(...collectAll(child));
    return out;
  }

  const fakeBody = makeNode("body");
  fakeBody.children = bodyChildren;
  const fakeDocument = {
    body: fakeBody,
    createElement: tag => makeNode(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  let openedSelectPopup = null;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: () => null,
        element: (tag, className = "", text = undefined) => makeNode(tag, className, text),
        button: (label, ariaLabel, onClick, className = "") => {
          const node = makeNode("button", className, label);
          node.type = "button";
          if (ariaLabel) node.setAttribute("aria-label", ariaLabel);
          node.onclick = onClick;
          return node;
        },
      },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon ${name}`) },
      "ui/popup.js": {
        activePopup: null,
        closePopup() { openedSelectPopup = null; },
        togglePopup(trigger) { openedSelectPopup = trigger; },
        openPopup(trigger) { openedSelectPopup = trigger; },
        registerSelectCommitter() {},
        renderPopup() {},
      },
      "ui/position.js": { menuHorizontalLeft: box => box.left },
    },
    globals: {
      document: fakeDocument,
      window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    },
  });
  registerCleanup(() => loader.dispose());

  const selectMod = await loader.importModule("ui/select.js");
  const datetimeMod = await loader.importModule("ui/datetime.js");
  registerCleanup(() => { try { datetimeMod.closeDateTimePicker({ immediate: true }); } catch {} });

  assert.deepEqual({ ...datetimeMod.DATETIME_HEIGHTS }, { sm: 32, md: 36, lg: 40 });
  assert.deepEqual([...datetimeMod.DATETIME_SIZES], ["sm", "md", "lg"]);
  assert.deepEqual([...datetimeMod.DATETIME_MODES], ["datetime", "date", "date-range"]);
  assert.deepEqual([...datetimeMod.DATETIME_TRIGGER_MODES], ["icon", "trigger"]);

  const changes = [];
  const baseMs = new Date(2026, 11, 1, 9, 30, 0, 0).getTime();
  const minMs = new Date(2026, 11, 1, 9, 0, 0, 0).getTime();
  const maxMs = new Date(2026, 11, 2, 9, 0, 0, 0).getTime();
  // 默认模式为 icon 触发方式：仅点击右侧图标触发，左侧文本支持直接修改
  const picker = datetimeMod.createDateTimePicker({
    id: "test-dt",
    label: "发送时间",
    mode: "datetime",
    size: "md",
    value: baseMs,
    min: minMs,
    max: maxMs,
    presets: [
      { label: "今天 10:00", resolve: () => new Date(2026, 11, 1, 10, 0, 0, 0).getTime() },
      { label: "超范围预设", resolve: () => new Date(2026, 11, 5, 10, 0, 0, 0).getTime() },
    ],
    onChange: (val, ms) => changes.push({ val, ms }),
  });

  assert.equal(picker.tagName, "DIV");
  assert.equal(picker.triggerMode, "icon");
  assert.ok(picker.className.includes("ui-datetime-trigger"));
  assert.ok(picker.className.includes("ui-datetime-trigger--md"));
  assert.ok(picker.className.includes("ui-datetime-trigger--mode-icon"));
  assert.equal(picker.value, "2026-12-01T09:30");
  assert.equal(picker.min, "2026-12-01T09:00");
  assert.equal(picker.max, "2026-12-02T09:00");
  assert.equal(picker.inputElement.tagName, "INPUT");
  assert.equal(picker.inputElement.value, "2026-12-01 09:30");
  assert.equal(picker.iconButton.tagName, "BUTTON");
  assert.ok(picker.iconButton.children[0].className.includes("ui-datetime-icon"));

  // icon 模式下点击输入区域或容器本身不打开浮层，直接修改文本即可更新值并规范格式化
  picker.click();
  picker.inputElement.click();
  assert.equal(datetimeMod.activeDateTimePicker, null, "icon 模式下点击输入区不得弹出日历浮层");

  picker.inputElement.value = "2026/12/1 9:5";
  picker.inputElement.dispatchEvent(new Event("input"));
  assert.equal(picker.value, "2026-12-01T09:05");
  assert.equal(changes.at(-1).val, "2026-12-01T09:05");
  picker.inputElement.dispatchEvent(new Event("blur"));
  assert.equal(picker.inputElement.value, "2026-12-01 09:05", "失焦后自动规范化为 YYYY-MM-DD HH:mm");

  // 非法日期文本清空结构化值但保留用户输入原文，避免无提示清空
  picker.inputElement.value = "2026-02-30 10:00";
  picker.inputElement.dispatchEvent(new Event("input"));
  assert.equal(picker.value, "");
  assert.equal(picker.inputElement.value, "2026-02-30 10:00");

  // 程序同步不触发 change，错误态同步到外框与内部输入框，禁用同步到输入框与图标按钮
  const changeCountBeforeSync = changes.length;
  datetimeMod.setDateTimeValue(picker, new Date(2026, 11, 1, 9, 45, 0, 0).getTime());
  assert.equal(picker.value, "2026-12-01T09:45");
  assert.equal(picker.inputElement.value, "2026-12-01 09:45");
  assert.equal(changes.length, changeCountBeforeSync);
  datetimeMod.setDateTimeInvalid(picker, true);
  assert.equal(picker.getAttribute("aria-invalid"), "true");
  assert.equal(picker.inputElement.getAttribute("aria-invalid"), "true");
  datetimeMod.setDateTimeInvalid(picker, false);
  assert.equal(picker.getAttribute("aria-invalid"), null);
  assert.equal(picker.inputElement.getAttribute("aria-invalid"), null);
  picker.disabled = true;
  assert.equal(picker.inputElement.disabled, true);
  assert.equal(picker.iconButton.disabled, true);
  assert.equal(picker.dataset.disabled, "true");
  picker.iconButton.click();
  assert.equal(datetimeMod.activeDateTimePicker, null, "禁用时点击图标不打开浮层");
  picker.disabled = false;

  // 仅点击右侧日历图标才打开浮层：验证左侧无标题快捷栏、无原生 <select>、无冗长描述文案、日历列内底栏同行布局
  picker.iconButton.click();
  const popover = datetimeMod.activeDateTimePicker?.node;
  assert.ok(popover);
  assert.equal(picker.getAttribute("aria-expanded"), "true");
  assert.equal(picker.iconButton.getAttribute("aria-expanded"), "true");
  const allNodes = collectAll(popover);
  assert.equal(allNodes.some(n => n.tagName === "SELECT"), false, "时间选择不得使用原生 <select>");
  assert.equal(allNodes.some(n => /快捷选择|可选范围|UTC\+/.test(n.textContent)), false, "不显示快捷选择标题及冗长格式/时区/范围描述");

  const body = popover.children[0];
  assert.equal(body.className, "ui-datetime-body");
  assert.equal(body.children[0].className, "ui-datetime-presets", "快捷栏位于日历左侧");
  assert.equal(body.children[1].className, "ui-datetime-content", "右侧为日历与底栏列");
  assert.equal(popover.children.length, 1, "底栏不跨越到快捷栏下方");

  const presetBtns = body.children[0].children;
  assert.equal(presetBtns.length, 2);
  assert.equal(presetBtns[0].disabled, false);
  assert.equal(presetBtns[1].disabled, true, "超出范围的快捷项应禁用");

  const contentChildren = body.children[1].children;
  assert.equal(contentChildren[0].className, "ui-datetime-calendar");
  assert.equal(contentChildren[1].className, "ui-datetime-footer", "时间与确定底栏严格位于日历列内");

  const { hourSelect, minSelect, confirmBtn } = datetimeMod.activeDateTimePicker;
  assert.ok(hourSelect.className.includes("select-trigger"), "小时复用公共 ui/select.js");
  assert.ok(minSelect.className.includes("select-trigger"), "分钟复用公共 ui/select.js");
  assert.equal(hourSelect.popupWidth, 96);
  assert.equal(minSelect.popupWidth, 96);
  assert.ok(confirmBtn.className.includes("ui-button--primary") && confirmBtn.className.includes("ui-button--sm"));
  assert.equal(confirmBtn.textContent, "确定");

  // 点击快捷项立即更新值；随后通过公共 Select 提交小时与分钟，输入框同步显示
  presetBtns[0].click();
  assert.equal(picker.value, "2026-12-01T10:00");
  assert.equal(picker.inputElement.value, "2026-12-01 10:00");
  assert.equal(changes.at(-1).val, "2026-12-01T10:00");

  selectMod.commitSelectValue(hourSelect, "14");
  assert.equal(picker.value, "2026-12-01T14:00");
  selectMod.commitSelectValue(minSelect, "25");
  assert.equal(picker.value, "2026-12-01T14:25");
  assert.equal(picker.inputElement.value, "2026-12-01 14:25");

  // Esc 撤销本次未确认修改并恢复图标按钮焦点
  const iconFocusBefore = picker.iconButton.focusCount;
  const escEvent = { key: "Escape", defaultPrevented: false, isComposing: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  for (const fn of [...(docListeners.get("keydown") || [])]) fn(escEvent);
  assert.equal(datetimeMod.activeDateTimePicker, null);
  assert.equal(picker.value, "2026-12-01T09:45", "Esc 应撤销回打开前的值");
  assert.equal(picker.inputElement.value, "2026-12-01 09:45");
  assert.equal(picker.iconButton.focusCount, iconFocusBefore + 1, "Esc 关闭后应恢复图标触发器焦点");

  // 再次打开修改并点击确定：保留新值且恢复焦点
  picker.iconButton.click();
  selectMod.commitSelectValue(datetimeMod.activeDateTimePicker.hourSelect, "11");
  datetimeMod.activeDateTimePicker.confirmBtn.click();
  assert.equal(datetimeMod.activeDateTimePicker, null);
  assert.equal(picker.value, "2026-12-01T11:45");

  // 显式 triggerMode: "trigger"（点击整块触发器打开浮层）与仅日期模式
  const datePicker = datetimeMod.createDateTimePicker({ label: "日期", mode: "date", triggerMode: "trigger", size: "sm", compact: true, value: "2026-12-01" });
  assert.equal(datePicker.tagName, "BUTTON");
  assert.equal(datePicker.triggerMode, "trigger");
  assert.equal(datePicker.inputElement, null);
  assert.equal(datePicker.iconButton, null);
  assert.ok(datePicker.className.includes("ui-datetime-trigger--sm"));
  assert.ok(datePicker.className.includes("ui-datetime-trigger--compact"));
  assert.ok(datePicker.className.includes("ui-datetime-trigger--mode-trigger"));
  datePicker.click();
  const datePop = datetimeMod.activeDateTimePicker?.node;
  assert.ok(datePop, "trigger 模式下点击整块触发器即打开浮层");
  const dateBody = datePop.children[0];
  assert.equal(dateBody.children.length, 1, "无预设时自动隐藏左侧快捷栏");
  assert.equal(dateBody.children[0].children.length, 1, "date 模式不渲染底部时间确认栏");
  const day15 = collectAll(datePop).find(n => n.className.includes("ui-datetime-day") && n.textContent === "15" && !n.className.includes("is-outside"));
  day15.click();
  assert.equal(datePicker.value, "2026-12-15");
  assert.equal(datetimeMod.activeDateTimePicker, null);
  void openedSelectPopup;
  void activeElement;
});


test("Harness 日期时间入口迁移与 CSS 几何契约：定时发送与定时任务统一接入 ui/datetime.js、无原生 datetime-local、满足第 55 条比例与分层关闭", async () => {
  const css = loadHarnessCss();
  const [scheduledMessageJs, scheduledTasksJs, globalInputJs, datetimeJs] = await Promise.all([
    readFile(new URL("../../assets/harness/features/composer/scheduled-message.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/global-input.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/datetime.js", import.meta.url), "utf8"),
  ]);

  assert.match(scheduledMessageJs, /from\s+["']\.\.\/\.\.\/ui\/datetime\.js["']/);
  assert.match(scheduledTasksJs, /from\s+["']\.\.\/ui\/datetime\.js["']/);
  assert.doesNotMatch(scheduledMessageJs, /type\s*=\s*["']datetime-local["']/);
  assert.doesNotMatch(scheduledTasksJs, /type\s*=\s*["']datetime-local["']/);
  assert.match(scheduledMessageJs, /element\("div",\s*"scheduled-send-field"\)/, "定时发送时间字段标题不使用 <label> 转发点击触发");
  assert.match(scheduledTasksJs, /field\("首次执行",\s*runAtInput,\s*"",\s*\{\s*interactiveLabel:\s*false\s*\}\)/, "定时任务首次执行标题不使用 <label> 转发点击触发");
  assert.doesNotMatch(datetimeJs, /createNode\(["']select["']|element\(["']select["']|createElement\(["']select["']/);

  const overlayCoordinatorJs = await readFile(new URL("../../assets/harness/core/overlay-coordinator.js", import.meta.url), "utf8");
  // 阶段 B4：global-input 分层关闭统一委托 overlay-coordinator；Escape 先按优先级 20 关 activePopup 子下拉，再按优先级 30 撤销关闭 activeDateTimePicker，且外部点击识别 isDateTimeOwnedPopup。
  assert.match(globalInputJs, /handleOverlayEscape\(event,\s*\{\s*preferredOwnerPaneId:/);
  assert.match(globalInputJs, /dismissOverlaysOutside\(event,\s*\{\s*kinds:\s*\["popup",\s*"datetime",\s*"tooltip",\s*"model-menu",\s*"skill-menu",\s*"file-mention-menu"\]\s*\}\)/);
  assert.match(overlayCoordinatorJs, /id:\s*"global-popup"[\s\S]*?escPriority:\s*20[\s\S]*?closePopup\(true\)/);
  assert.match(overlayCoordinatorJs, /id:\s*"global-datetime"[\s\S]*?escPriority:\s*30[\s\S]*?isDateTimeOwnedPopup\(activePopup\)[\s\S]*?closeDateTimePicker\(\{\s*restoreFocus:\s*true,\s*revert:\s*true\s*\}\)/);

  // CSS 几何契约：宽大于高日期格（38×28px）、列距 6px > 行距 3px、左快捷栏 118px、右日历列 326px、时间双 Select 80×32px、双触发模式与顶层 popover 显隐
  assert.ok(css.hasDeclaration(".ui-datetime-trigger--mode-icon", "gap", "0"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger--mode-icon", "padding", "0"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger--mode-icon", "cursor", "text"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "flex", "1 1 auto"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "min-width", "0"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "width", "100%"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "height", "100%"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "padding", "0 0 0 var(--ui-datetime-pad-x)"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-input", "border", "0"));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "display", "inline-flex", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "align-items", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "justify-content", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "flex", "0 0 auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "height", "100%", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-trigger > .ui-datetime-icon-btn", "padding", "0 var(--ui-datetime-pad-x) 0 8px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "--dt-cell-w", "38px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "--dt-cell-h", "28px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "--dt-col-gap", "6px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "--dt-row-gap", "3px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "position", "fixed", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "inset", "auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover", "margin", "0", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-popover[popover]:not(:popover-open)", "display", "none"));
  assert.ok(css.hasDeclaration(".ui-datetime-presets", "width", "118px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-content", "width", "326px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-time-select", "width", /^calc\(80 \* var\(--ui-narrow-unit,\s*1px\)\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-time-select", "min-width", "60px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-time-select", "height", "32px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-time-select", "min-height", "32px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-datetime-footer", "display", "flex"));
  assert.ok(css.hasDeclaration(".ui-datetime-footer", "align-items", "center"));
  assert.ok(css.hasDeclaration(".ui-datetime-footer", "justify-content", "space-between"));
  assert.ok(css.hasDeclaration(".ui-datetime-body", "flex-direction", "column", { media: "(max-width: 760px)" }));
});


test("Harness 图标遵循 DESIGN.md 第 12.1 / 56.1 条：.ui-icon 仅按图形规格设置，不承担布局、边距、底框或热区职责", async () => {
  const css = loadHarnessCss();
  const [editedFilesJs, taskViewsJs, dialogJs, apiSettingsJs, historyViewJs, turnErrorJs] = await Promise.all([
    readFile(new URL("../../assets/harness/features/messages/edited-files.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/task-views.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-api-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/turn-error.js", import.meta.url), "utf8"),
  ]);

  // 1. 全量校验 .ui-icon 及所有附加在 icon() 节点上的扩展图标类不得通过非零 padding / margin（含逻辑属性）承担布局职责；
  //    经 harness-css-helper 遍历结构化规则，天然覆盖多文件拆分、@layer、多行及媒体查询内规则，防止改用别名类或换行写法绕过门禁。
  const iconClasses = new Set(["ui-icon"]);
  async function collectIconClasses(dirUrl) {
    const entries = await readdir(dirUrl, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === "vendor") continue;
        await collectIconClasses(new URL(`${entry.name}/`, dirUrl));
      } else if (entry.name.endsWith(".js")) {
        const src = await readFile(new URL(entry.name, dirUrl), "utf8");
        for (const match of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*icon\([^)]*\)\s*;(?:[^\n]*\n){0,4}/g)) {
          const varName = match[1];
          const block = match[0];
          const classAssignRe = new RegExp(`\\b${varName}\\.(?:classList\\.add\\(([^)]+)\\)|className\\s*\\+?=\\s*([^;\\n]+))`, "g");
          for (const cm of block.matchAll(classAssignRe)) {
            for (const lit of (cm[1] || cm[2] || "").matchAll(/["']([^"']+)["']/g)) {
              for (const cls of lit[1].split(/\s+/).filter(Boolean)) iconClasses.add(cls);
            }
          }
        }
      }
    }
  }
  await collectIconClasses(new URL("../../assets/harness/", import.meta.url));
  assert.ok(iconClasses.has("reconnecting-chevron"), "门禁应自动覆盖附加在 icon() 上的扩展图标类");

  const spacingPropRe = /^(?:padding|margin)(?:-(?:top|right|bottom|left|inline(?:-(?:start|end))?|block(?:-(?:start|end))?))?$/i;
  const zeroSpacingValRe = /^0(?:[a-z%]+)?(?:\s+0(?:[a-z%]+)?)*$/i;
  const extractSelectorSubject = sel => {
    // 仅按顶层组合器切取复合选择器末段（目标元素自身），并剥离 :has(...) / :not(...) 条件参数，避免把外层容器误判为图标本体。
    let depth = 0;
    let lastCut = -1;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === "(" || ch === "[") depth++;
      else if ((ch === ")" || ch === "]") && depth > 0) depth--;
      else if (depth === 0 && /[\s>+~]/.test(ch)) lastCut = i;
    }
    return sel.slice(lastCut + 1).replace(/:(?:has|not)\([^)]*\)/g, "");
  };
  const findIconSpacingViolations = (sheetOrCss) => {
    const sheet = typeof sheetOrCss === "string" ? parseCss(sheetOrCss) : sheetOrCss;
    const found = [];
    for (const rule of sheet.allRules) {
      const badDecls = rule.declarations.filter(d => spacingPropRe.test(d.prop) && !zeroSpacingValRe.test(d.value.trim()));
      if (badDecls.length === 0) continue;
      const targetsIcon = rule.normalizedSelectors.some(sel => {
        const subject = extractSelectorSubject(sel);
        const classTokens = [...subject.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
        return classTokens.some(cls => iconClasses.has(cls));
      });
      if (targetsIcon) {
        found.push(`${rule.source}#${rule.order}: ${rule.selectorText}{${badDecls.map(d => `${d.prop}:${d.value}`).join(";")}}`);
      }
    }
    return found;
  };
  // 自检门禁有效性：确保 .ui-icon、icon() 扩展类、多行规则与逻辑边距均会被拦截，且外层容器与显式 0 不误报。
  assert.equal(findIconSpacingViolations(".fork-source>.ui-icon{margin-top:2px}").length, 1);
  assert.equal(findIconSpacingViolations(".activity-error-summary>.reconnecting-chevron{\n  margin-block-start:2px\n}").length, 1);
  assert.equal(findIconSpacingViolations(".fork-source-icon{margin-top:2px}\n.ui-icon{padding:0;margin:0}").length, 0);

  const violations = findIconSpacingViolations(css);
  assert.deepEqual(violations, [], `禁止在 .ui-icon 及 icon() 扩展图标类上使用 padding/margin 承担布局职责: ${violations.join("; ")}`);

  // 2. 图标底框与首行居中槽位由独立容器承载
  assert.match(editedFilesJs, /element\("span",\s*"edited-files-icon"\)/);
  assert.match(taskViewsJs, /element\("span",\s*"task-detail-state-check"\)/);
  assert.match(dialogJs, /element\("span",\s*"confirmation-icon"\)/);
  assert.match(apiSettingsJs, /createStateBlock\(/);
  assert.match(historyViewJs, /element\("span",\s*"fork-source-icon"\)/);
  assert.match(turnErrorJs, /element\("span",\s*"activity-error-chevron"\)/);
  assert.ok(css.hasDeclaration(".edited-files-icon", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".edited-files-icon", "align-items", "center"));
  assert.ok(css.hasDeclaration(".edited-files-icon", "justify-content", "center"));
  assert.ok(css.hasDeclaration(".edited-files-icon", "width", "40px"));
  assert.ok(css.hasDeclaration(".edited-files-icon", "height", "40px"));
  assert.ok(css.hasDeclaration(".edited-files-icon > .ui-icon", "width", "20px"));
  assert.ok(css.hasDeclaration(".edited-files-icon > .ui-icon", "height", "20px"));
  assert.ok(css.hasDeclaration(".task-detail-state-check", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".task-detail-state-check", "align-items", "center"));
  assert.ok(css.hasDeclaration(".task-detail-state-check", "justify-content", "center"));
  assert.ok(css.hasDeclaration(".task-detail-state-check", "width", "12px"));
  assert.ok(css.hasDeclaration(".task-detail-state-check", "height", "12px"));
  assert.ok(css.hasDeclaration(".confirmation-icon", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".confirmation-icon", "align-items", "center"));
  assert.ok(css.hasDeclaration(".confirmation-icon", "justify-content", "center"));
  assert.ok(css.hasDeclaration(".confirmation-icon", "width", "36px"));
  assert.ok(css.hasDeclaration(".confirmation-icon", "height", "36px"));
  assert.ok(css.hasDeclaration(".confirmation-icon > .ui-icon", "width", "18px"));
  assert.ok(css.hasDeclaration(".confirmation-icon > .ui-icon", "height", "18px"));
  assert.ok(css.hasDeclaration(".confirmation-close", "width", "28px"));
  assert.ok(css.hasDeclaration(".confirmation-close", "height", "28px"));
  assert.ok(css.hasDeclaration(".confirmation-close > .ui-icon", "width", "15px"));
  assert.ok(css.hasDeclaration(".confirmation-close > .ui-icon", "height", "15px"));
  assert.ok(css.hasDeclaration(".ui-button--danger", "background", /^var\(--danger-solid,\s*var\(--danger\)\)$/));
  assert.match(dialogJs, /confirmation-dialog--danger/);
  assert.match(dialogJs, /confirmation-close/);
  assert.ok(css.hasDeclaration(".ui-state-icon", "display", "inline-grid"));
  assert.ok(css.hasDeclaration(".ui-state-icon", "place-items", "center"));
  assert.ok(css.hasDeclaration(".ui-state-icon", "width", "40px"));
  assert.ok(css.hasDeclaration(".ui-state-icon", "height", "40px"));
  assert.ok(css.hasDeclaration(".ui-state-icon > .ui-icon", "width", "18px"));
  assert.ok(css.hasDeclaration(".ui-state-icon > .ui-icon", "height", "18px"));
  assert.ok(css.hasDeclaration(".ui-state-icon > svg", "width", "18px"));
  assert.ok(css.hasDeclaration(".ui-state-icon > svg", "height", "18px"));
  assert.ok(css.hasDeclaration(".fork-source-icon", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".fork-source-icon", "align-items", "center"));
  assert.ok(css.hasDeclaration(".fork-source-icon", "justify-content", "center"));
  assert.ok(css.hasDeclaration(".fork-source-icon", "flex", "0 0 16px"));
  assert.ok(css.hasDeclaration(".fork-source-icon", "width", "16px"));
  assert.deepEqual(css.getDeclarationValues(".fork-source-icon", "height", { media: null }), ["1.5em", "1lh"]);
  assert.ok(css.hasDeclaration(".fork-source-icon > .ui-icon", "width", "16px"));
  assert.ok(css.hasDeclaration(".fork-source-icon > .ui-icon", "height", "16px"));
  assert.ok(css.hasDeclaration(".activity-error-chevron", "flex", "0 0 12px"));
  assert.ok(css.hasDeclaration(".activity-error-chevron", "width", "12px"));
  assert.deepEqual(css.getDeclarationValues(".activity-error-chevron", "height", { media: null }), ["1.55em", "1lh"]);
  assert.ok(css.hasDeclaration(".activity-error-chevron", "display", "inline-flex"));
  assert.ok(css.hasDeclaration(".activity-error-chevron", "align-items", "center"));
  assert.ok(css.hasDeclaration(".activity-error-chevron", "justify-content", "center"));

  // 2.1 运行时 DOM 校验：可展开过程错误箭头通过独立 .activity-error-chevron 槽位包裹 .reconnecting-chevron
  withMockDom(() => {
    const actNode = renderActivityErrorItem({ message: "错误概要", additionalDetails: "展开明细" });
    const summaryNode = actNode.children.find(n => n?.className === "activity-error-summary");
    assert.ok(summaryNode, "可展开过程错误应渲染 .activity-error-summary");
    const chevronSlot = summaryNode.children.find(n => n?.className === "activity-error-chevron");
    assert.ok(chevronSlot, "过程错误折叠箭头应包裹在独立 .activity-error-chevron 槽位中");
    assert.equal(chevronSlot.attrs?.["aria-hidden"] ?? chevronSlot.getAttribute?.("aria-hidden"), "true");
    assert.ok(chevronSlot.children.some(n => n?.classList?.contains?.("reconnecting-chevron")), "槽位内应保留 .reconnecting-chevron 图标");
  });

  // 2.2 运行时 DOM 校验：继续自聊天按钮以独立 .fork-source-icon 槽位包裹 .ui-icon，标题位于 .fork-source-label 且点击跳转原会话
  const forkSelected = [];
  const makeForkNode = (tag, className = "", textContent = "") => {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      className,
      textContent,
      children: [],
      attrs,
      dataset: {},
      style: {},
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      classList: {
        contains(c) { return String(node.className).split(/\s+/).includes(c); },
        toggle() {},
        add() {},
        remove() {},
      },
    };
    return node;
  };
  const forkRoot = Object.assign(makeForkNode("div", "messages"), { scrollHeight: 0, scrollTop: 0, clientHeight: 400 });
  const forkPane = {
    mode: "main",
    root: forkRoot,
    threadId: "child-1",
    turns: new Map(),
    followMessages: true,
    sessionPlan: null,
    creating: false,
    thread: { id: "child-1", forkedFrom: { threadId: "origin-1", title: "很长的源会话标题用于验证折行首行对齐" } },
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    historyCursor: null,
    historyError: "",
    historyInitialized: true,
    backend: "codex",
    getSortedTurns: () => [],
    isActiveThread: () => false,
    compactionLocked: () => false,
  };

  await withHarnessMocks(
    {
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: v => String(v || ""),
      },
      "message-actions.js": { renderMessageActions: noop },
      "background-tasks.js": { visibleTaskTurn: t => t },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": { $: () => null, element: makeForkNode },
      "ui/icons.js": { icon: name => Object.assign(makeForkNode("span", "ui-icon"), { iconName: name }) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": { restoreTrackedScrollersIn: noop },
      "ui/state-block.js": { syncExclusiveEmptyStage: () => false },
      "core/actions.js": { renderItem: () => null, selectThread: id => { forkSelected.push(id); } },
      "core/object-capabilities.js": { describeMessageObject: () => ({}) },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        readMainSessionState: () => ({ selectedId: "child-1", creating: false, thread: forkPane.thread }),
      },
      "core/state.js": { busy: false, connected: true, session: { id: "s1" }, stopping: false },
      "core/stores.js": { readCache: {}, transcriptCache: {} },
      "features/approval-state.js": { blockingRequestState: () => ({}), replaceBlockingRequests: noop },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": { resizeEditorInput: noop },
      "features/composer/skill-catalog.js": { skillRenderVersion: 0 },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/history-state.js": {
        historyLoadButton: () => null,
        legacySentDisplayTurn: () => null,
        renderTurnPlan: () => null,
        setRecentHistoryPage: noop,
        threadInlineError: () => null,
        visibleMessageAnchor: () => null,
      },
      "features/conversation/live-store.js": {
        cloneTurnsMap: m => new Map(m),
        getLiveThreadStore: () => null,
        removeLiveThreadStore: noop,
        takeLiveThreadView: () => null,
      },
      "features/conversation/stream-pacer.js": {
        feedStreamText: noop,
        pruneStreamPacer: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => null,
      },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        welcomeNode: null,
      },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => [],
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/turn-error.js": {
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderTurnErrorNotice: () => null,
        turnErrorSignature: () => "",
      },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ text: "" }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: () => -1,
        syncActivityTimer: noop,
      },
      "features/messages/activity.js": { renderActivity: () => null },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        reasoningPreviewText: () => "",
        reconcileChildren: (parent, next) => { parent.children = [...next]; },
      },
      "features/messages/media-state.js": {
        itemMediaReadVersion: 0,
        markdownRenderVersion: 0,
        scheduleMermaidBlocks: noop,
      },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        beginMessageEdit: noop,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": { claudeQuestionReplies: new Map() },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        messageCopyText: () => "",
        textContent: () => "",
        userMessageHasSkills: () => false,
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": {
        claudeThreadId: () => false,
        normalizeRelatedView: () => null,
        privateInputScope: () => "scope-1",
        subagentsEnabled: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
      },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedSessionView: noop,
      },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => ({ id: "child-1", forkedFrom: { threadId: "origin-1", title: "很长的源会话标题用于验证折行首行对齐" } }),
        readScope: () => "scope-1",
      },
      "features/shell-state.js": { messagesWidthAnchor: null },
    },
    async loader => {
      const { renderMessages } = await loader.importModule("features/conversation/history-view.js");
      renderMessages(true, forkPane);
      const forkBtn = forkRoot.children.find(n => n?.classList?.contains?.("fork-source"));
      assert.ok(forkBtn, "有 forkedFrom 时应渲染 .fork-source 按钮");
      assert.equal(forkBtn.type, "button");
      const forkIconSlot = forkBtn.children.find(n => n?.className === "fork-source-icon");
      const forkLabel = forkBtn.children.find(n => n?.className === "fork-source-label");
      assert.ok(forkIconSlot, ".fork-source 左侧图标应由独立 .fork-source-icon 槽位包裹");
      assert.equal(forkIconSlot.getAttribute("aria-hidden"), "true");
      assert.equal(forkIconSlot.children.length, 1);
      assert.equal(forkIconSlot.children[0].className, "ui-icon");
      assert.equal(forkIconSlot.children[0].iconName, "fork");
      assert.ok(forkLabel, ".fork-source 文案应位于 .fork-source-label 容器内");
      assert.equal(forkLabel.textContent, "继续自聊天：很长的源会话标题用于验证折行首行对齐");
      forkBtn.onclick();
      assert.deepEqual(forkSelected, ["origin-1"], "点击继续自聊天按钮应跳转到原会话");
    },
    { globals: { document: { createElement: tag => makeForkNode(tag) } } }
  );

  // 3. 四类带后置图标普通单行输入框统一收口到 ui/input.js（.ui-input-action-wrap + 全高 ≥32px .ui-input-action-btn + 16px 图标规格）
  const [shellCode, instanceSettingsCode, remoteAccessCode] = await Promise.all([
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/remote-access.js", import.meta.url), "utf8"),
  ]);
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "display", "inline-flex", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "align-items", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "justify-content", "center", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "flex", "0 0 auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "width", "auto", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "min-width", "32px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "height", "100%", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "min-height", "0", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn", "padding", "0 8px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-action-btn:last-child", "padding-right", "var(--ui-input-pad-x)"));
  for (const iconSel of [".ui-input-action-btn > .ui-icon", ".ui-input-action-btn > svg"]) {
    assert.ok(css.hasDeclaration(iconSel, "width", "16px", { media: null }));
    assert.ok(css.hasDeclaration(iconSel, "height", "16px", { media: null }));
    assert.ok(css.hasDeclaration(iconSel, "flex", "0 0 16px", { media: null }));
  }
  assert.match(shellCode, /applySearchInput\(searchControl,/);
  assert.match(instanceSettingsCode, /createSearchInput\(/);
  assert.match(apiSettingsJs, /createActionInput\(/);
  assert.match(remoteAccessCode, /createActionInput\(/);
  assert.equal(css.hasAnyDeclaration(".instruction-selector-field .select-trigger", "padding", /^8px\b/), false);

  // 4. 公共菜单项统一高度与防压缩契约（DESIGN.md 第 54.1 条）：无描述项在含描述分组内留空但不缩高，且菜单项禁止被弹性容器压扁
  assert.ok(css.hasDeclaration(
    ":root",
    "--menu-item-described-height",
    "calc(var(--menu-font-size) * 1.4 + var(--menu-label-gap) + var(--menu-description-font-size) * 1.5 + var(--menu-item-padding-block) * 2)",
    { media: null },
  ));
  assert.ok(css.hasDeclaration(".menu-item", "flex-shrink", "0", { media: null }));
  assert.ok(css.hasDeclaration(".menu-item", "min-height", "var(--menu-item-height)", { media: null }));
  assert.ok(css.hasDeclaration(
    /^:is\(\.popup-list,\s*\.popup-options,\s*\.menu-group\):has\(\s*>\s*\.menu-item:not\(\.popup-option-footer\)\s*>\s*\.menu-item-label:not\(\.menu-item-label-inline\)\s*>\s*\.menu-description\)\s*>\s*\.menu-item:not\(\.popup-option-footer\)$/,
    "min-height",
    "var(--menu-item-described-height)",
  ));
});


test("统一带单位后缀数字框组件 ui/input.js 与设置页全面落地（常规、外观、会话命名、会话实例）", async () => {
  const inputModule = await import(new URL("../../assets/harness/ui/input.js", import.meta.url));
  const css = loadHarnessCss();
  const [dialogJs, namingJs, instanceJs] = await Promise.all([
    readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/conversation-naming.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
  ]);

  assert.deepEqual(inputModule.INPUT_HEIGHTS, { sm: 32, md: 36, lg: 40 });
  assert.deepEqual(inputModule.INPUT_WIDTHS, [80, 100, 120, 160, 200, 240]);

  // 1. 组件创建、后缀渲染与点击后缀转发聚焦
  let focused = 0;
  const makeFakeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      attributes: {},
      dataset: {},
      style: {
        vars: {},
        setProperty(k, v) { this.vars[k] = v; },
      },
      children: [],
      isConnected: true,
      disabled: false,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      append(...nodes) { this.children.push(...nodes); },
      focus() { focused += 1; },
      querySelector(sel) {
        if (sel === "input") return this.children.find(c => c.tagName === "INPUT") || null;
        if (sel === ".ui-input-unit-suffix") return this.children.find(c => c.className.includes("ui-input-unit-suffix")) || null;
        if (sel === "span") return this.children.find(c => c.tagName === "SPAN") || null;
        return null;
      },
    };
    return el;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeFakeEl };
  try {
    const created = inputModule.createUnitInput({
      id: "demo-pct", ariaLabel: "压缩阈值", min: 50, max: 98, value: 85, unit: "%", width: 100,
    });
    assert.match(created.wrap.className, /\bui-input-unit\b/);
    assert.match(created.wrap.className, /\bui-input-unit--md\b/);
    assert.equal(created.wrap.style.vars["--ui-input-width"], "100px");
    assert.equal(created.wrap.style.vars["--ui-input-responsive-width"], "calc(100 * var(--ui-narrow-unit, 1px))");
    assert.equal(created.input.type, "number");
    assert.equal(created.input.value, "85");
    assert.equal(created.suffix.textContent, "%");
    assert.equal(created.suffix.attributes["aria-hidden"], "true");

    let prevented = false;
    created.wrap.onpointerdown({ target: created.suffix, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(focused, 1, "点击单位后缀应自动聚焦输入框");
    created.input.disabled = true;
    created.wrap.onpointerdown({ target: created.suffix, preventDefault() {} });
    assert.equal(focused, 1, "禁用态点击后缀不聚焦");

    // 2. applyUnitInput 增强静态 HTML 节点
    const staticWrap = makeFakeEl("span");
    const staticInput = makeFakeEl("input");
    const staticSuffix = makeFakeEl("span");
    staticSuffix.textContent = "px";
    staticWrap.append(staticInput, staticSuffix);
    const enhanced = inputModule.applyUnitInput(staticWrap, { size: "sm", compact: true });
    assert.match(enhanced.wrap.className, /\bui-input-unit--sm\b/);
    assert.match(enhanced.wrap.className, /\bui-input-unit--compact\b/);
    assert.match(enhanced.input.className, /\bui-input-unit-field\b/);
    assert.match(enhanced.suffix.className, /\bui-input-unit-suffix\b/);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // 3. 设置页三处模块全部接入 ui/input.js，无残留外置单位拼装
  assert.match(dialogJs, /from\s+["']\.\.\/\.\.\/ui\/input\.js["']/);
  assert.match(namingJs, /from\s+["']\.\.\/\.\.\/ui\/input\.js["']/);
  assert.match(instanceJs, /from\s+["']\.\.\/\.\.\/ui\/input\.js["']/);
  assert.equal((dialogJs.match(/data-unit-input="true"/g) || []).length, 6, "常规与外观 6 处带单位数字框均应接入 ui-input-unit");
  assert.doesNotMatch(dialogJs, /class="appearance-number"/, "常规与外观页不再使用旧的外置单位 appearance-number 包装");
  assert.doesNotMatch(namingJs, /appearance-number conversation-naming-number/, "会话命名页不再使用旧的外置单位包装");
  assert.match(instanceJs, /createUnitInput\(/, "会话实例设置带单位数字框统一调用 createUnitInput");

  // 4. CSS 契约：单圈 1px 内描边、隐藏原生数字微调箭头、公共默认 100px 与设置页统一 120px 连续线性收缩联动
  assert.ok(css.hasDeclaration(".ui-input-unit", "--ui-input-height", "36px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-unit", "--ui-input-width", "100px", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-unit", "--ui-input-responsive-width", /^calc\(100 \* var\(--ui-narrow-unit,\s*1px\)\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-unit", "--ui-input-pad-x", /^var\(--ui-control-pad-x,\s*10px\)$/, { media: null }));
  const unitFocusSel = sel => !sel.includes(".appearance-screen") && /(?:^|\s)\.ui-input-unit:focus-within$/.test(sel);
  assert.ok(css.hasDeclaration(unitFocusSel, "outline", "1px solid var(--focus-ring)", { media: null }));
  assert.ok(css.hasDeclaration(unitFocusSel, "outline-offset", "-1px", { media: null }));
  assert.ok(css.hasDeclaration(unitFocusSel, "border-color", "transparent", { media: null }));
  const unitInvalidFocusSel = sel => !sel.includes(".appearance-screen")
    && /(?:^|\s)\.ui-input-unit:has\(\s*>\s*\.ui-input-unit-field\[aria-invalid=true\]\):focus-within$/.test(sel);
  assert.ok(css.hasDeclaration(unitInvalidFocusSel, "outline-color", "var(--danger)", { media: null }));
  assert.ok(css.hasDeclaration(unitInvalidFocusSel, "border-color", "transparent", { media: null }));
  assert.ok(css.hasDeclaration(".ui-input-unit > .ui-input-unit-field::-webkit-inner-spin-button", "appearance", "none"));
  assert.ok(css.hasDeclaration(".appearance-screen .ui-input-unit", "--ui-input-width", "120px", { media: null }));
  assert.ok(css.hasDeclaration(".appearance-screen .ui-input-unit", "--ui-input-responsive-width", "var(--settings-input-width)", { media: null }));
});


test("Harness 公共组件扩展（date-range / 普通单行与动作输入框）行为与共享样式标记契约", async () => {
  const styleCss = loadHarnessCss();
  const [inputModule, viteConfig] = await Promise.all([
    import("../../assets/harness/ui/input.js"),
    readFile(new URL("../../apps/elves-management/vite.config.ts", import.meta.url), "utf8"),
  ]);

  // 1. ui/input.js 新增普通单行输入与后置图标动作输入封装
  const makeFakeInputEl = tag => {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      type: "",
      value: "",
      placeholder: "",
      disabled: false,
      readOnly: false,
      children: [],
      style: { vars: {}, setProperty(k, v) { this.vars[k] = v; } },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      append(...items) { this.children.push(...items.filter(Boolean)); },
    };
    return node;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeFakeInputEl };
  try {
    const textInput = inputModule.createTextInput({
      id: "gw-name", ariaLabel: "渠道名称", placeholder: "输入名称", size: "sm", width: 200, compact: true,
    });
    assert.match(textInput.className, /\bui-input\b/);
    assert.match(textInput.className, /\bui-input--sm\b/);
    assert.match(textInput.className, /\bui-input--compact\b/);
    assert.equal(textInput.style.vars["--ui-input-width"], "200px");

    const wrap = makeFakeInputEl("div");
    const inner = makeFakeInputEl("input");
    wrap.append(inner);
    const enhanced = inputModule.applyActionInput(wrap, { size: "md" });
    assert.match(enhanced.wrap.className, /\bui-input-action-wrap\b/);
    assert.match(enhanced.wrap.className, /\bui-input-action-wrap--md\b/);
    assert.match(enhanced.input.className, /\bui-input-action-field\b/);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // 2. ui/datetime.js date-range 范围模式：预设应用、点选起止与自动排序、清空、Esc 撤销回焦
  const bodyChildren = [];
  const docListeners = new Map();
  const makeNode = (tag, cls = "", text = undefined) => {
    const attrs = new Map();
    const node = {
      tag: String(tag).toLowerCase(),
      tagName: String(tag).toUpperCase(),
      className: cls,
      textContent: text ?? "",
      type: "",
      id: "",
      title: "",
      disabled: false,
      isConnected: true,
      dataset: {},
      style: {},
      children: [],
      append(...items) {
        for (const item of items.filter(Boolean)) { item.parentNode = node; this.children.push(item); }
      },
      insertBefore(item, ref) {
        if (!item) return;
        item.parentNode = node;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, item);
        else this.children.unshift(item);
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      remove() {
        const idx = bodyChildren.indexOf(node);
        if (idx >= 0) bodyChildren.splice(idx, 1);
      },
      contains(target) {
        if (target === node) return true;
        return this.children.some(child => child?.contains?.(target));
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      getBoundingClientRect: () => ({ left: 100, top: 80, right: 340, bottom: 116, width: 240, height: 36 }),
      focus() {},
      querySelectorAll(sel) {
        const out = [];
        const walk = cur => {
          for (const child of cur.children || []) {
            if (sel === ".ui-datetime-preset" && /\bui-datetime-preset\b/.test(child.className)) out.push(child);
            if (sel === ".ui-datetime-day" && /\bui-datetime-day\b/.test(child.className)) out.push(child);
            walk(child);
          }
        };
        walk(node);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  };

  const dtLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls = "", text = undefined) => makeNode(tag, cls, text),
        button: (text, label, onClick, cls = "") => {
          const btn = makeNode("button", cls, text);
          btn.type = "button";
          btn.setAttribute("aria-label", label);
          btn.onclick = onClick;
          return btn;
        },
      },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon icon-${name}`) },
      "ui/popup.js": {
        activePopup: null,
        openPopup() {},
        togglePopup() {},
        closePopup() {},
        registerSelectCommitter() {},
        renderPopup() {},
      },
      "ui/position.js": { menuHorizontalLeft: box => box.left },
    },
    globals: {
      document: {
        body: {
          children: bodyChildren,
          append(...items) { bodyChildren.push(...items.filter(Boolean)); },
        },
        createElement: tag => makeNode(tag),
        addEventListener(name, fn) { docListeners.set(name, fn); },
        removeEventListener(name) { docListeners.delete(name); },
      },
      window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    },
  });
  registerCleanup(() => dtLoader.dispose());

  const dtApi = await dtLoader.importModule("ui/datetime.js");
  registerCleanup(() => { try { dtApi.closeDateTimePicker({ immediate: true }); } catch {} });

  const rangeEvents = [];
  const d1 = new Date(2026, 11, 5, 0, 0, 0, 0).getTime();
  const d2 = new Date(2026, 11, 12, 0, 0, 0, 0).getTime();
  const rangePicker = dtApi.createDateTimePicker({
    id: "test-range",
    ariaLabel: "时间范围",
    mode: "date-range",
    placeholder: "全部时间",
    presets: [{ label: "12月5日至12日", resolve: () => ({ start: d1, end: d2 }) }],
    onRangeChange: (start, end) => rangeEvents.push([start, end]),
  });
  assert.equal(rangePicker.triggerMode, "trigger", "date-range 模式固定使用 trigger 整块触发");
  const pop = dtApi.openDateTimePicker(rangePicker);
  assert.ok(pop && /\bui-datetime-popover--range\b/.test(pop.className), "应打开 date-range 范围浮层");
  const presetBtn = pop.querySelector(".ui-datetime-preset");
  assert.ok(presetBtn, "应渲染左侧快捷范围预设按钮");
  presetBtn.onclick();
  assert.deepEqual(rangeEvents.at(-1), [d1, d2]);
  const dayCells = pop.querySelectorAll(".ui-datetime-day");
  assert.ok(dayCells.some(cell => /\bis-in-range\b/.test(cell.className)), "区间中间日期应具备 is-in-range 高亮类");
  // 点选新日期再反序点击更早日期应自动互换为有序区间
  const dec10 = dayCells.find(cell => cell.dataset.date === "2026-12-10");
  const dec08 = dayCells.find(cell => cell.dataset.date === "2026-12-08");
  assert.ok(dec10 && dec08);
  dec10.onclick();
  assert.deepEqual(rangeEvents.at(-1), [new Date(2026, 11, 10).getTime(), null]);
  dec08.onclick();
  assert.deepEqual(rangeEvents.at(-1), [new Date(2026, 11, 8).getTime(), new Date(2026, 11, 10).getTime()]);
  // 按 Esc 应撤销本次未确认修改并恢复打开前的空范围
  docListeners.get("keydown")?.({ key: "Escape", defaultPrevented: false, isComposing: false, preventDefault() {}, stopPropagation() {} });
  assert.equal(dtApi.activeDateTimePicker, null);
  assert.equal(rangePicker.startMs, null);
  assert.equal(rangePicker.endMs, null);

  // 3. 共享样式的 @harness-shared-ui 标记完整配对并覆盖核心公共组件
  const { blocks, errors } = styleCss.listSharedUiBlocks();
  assert.deepEqual(errors, [], `@harness-shared-ui 起止标记名称和顺序必须一一配对: ${errors.join("; ")}`);
  assert.ok(blocks.length >= 6, "style.css 应标记全部公共组件共享样式块");
  assert.match(viteConfig, /virtual:harness-ui-components\.css/, "vite.config.ts 应直接提取共享公共组件样式");
  assert.match(viteConfig, /"@harness-ui"/, "vite.config.ts 应声明 @harness-ui 别名指向 assets/harness/ui");
});


test("ui/input.js 扩展（createActionInput / createSearchInput / applySearchInput）与 Harness 全仓单行输入迁入回归", async () => {
  const inputModule = await import(new URL("../../assets/harness/ui/input.js", import.meta.url));
  const makeNode = (tag, cls = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const vars = {};
    const node = {
      tagName: String(tag).toUpperCase(),
      className: cls,
      textContent: text,
      type: "",
      value: "",
      placeholder: "",
      autocomplete: "",
      title: "",
      hidden: false,
      disabled: false,
      isConnected: true,
      focused: false,
      children: [],
      childNodes: [],
      dataset: {},
      style: {
        vars,
        setProperty(k, v) { vars[k] = v; },
        removeProperty(k) { delete vars[k]; },
      },
      append(...items) {
        for (const item of items) {
          this.children.push(item);
          this.childNodes.push(item);
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchEvent(event) {
        for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
        return true;
      },
      focus() { this.focused = true; },
      querySelector(sel) {
        for (const child of this.children) {
          if (sel === "input" && child.tagName === "INPUT") return child;
          if (sel === "button" && child.tagName === "BUTTON") return child;
          if (sel.startsWith(".") && String(child.className || "").split(/\s+/).includes(sel.slice(1))) return child;
        }
        return null;
      },
    };
    return node;
  };
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: tag => makeNode(tag),
  };
  try {
    // 1. createActionInput：外层 .ui-input-action-wrap、内部 .ui-input-action-field、动作按钮自动补齐 .ui-input-action-btn
    const toggleBtn = makeNode("button", "custom-toggle");
    const copyBtn = makeNode("button", "custom-copy");
    const actionCreated = inputModule.createActionInput({
      id: "demo-secret",
      type: "password",
      size: "lg",
      width: 240,
      className: "secret-wrap",
      inputClassName: "secret-field",
      actions: [toggleBtn, copyBtn],
    });
    assert.match(actionCreated.wrap.className, /\bui-input-action-wrap\b/);
    assert.match(actionCreated.wrap.className, /\bui-input-action-wrap--lg\b/);
    assert.match(actionCreated.wrap.className, /\bsecret-wrap\b/);
    assert.equal(actionCreated.wrap.style.vars["--ui-input-responsive-width"], "calc(240 * var(--ui-narrow-unit, 1px))");
    assert.match(actionCreated.input.className, /\bui-input-action-field\b/);
    assert.match(actionCreated.input.className, /\bsecret-field\b/);
    assert.match(actionCreated.actionsWrap.className, /\bui-input-action-buttons\b/);
    assert.match(toggleBtn.className, /\bui-input-action-btn\b/);
    assert.match(copyBtn.className, /\bui-input-action-btn\b/);

    // 2. createSearchInput：输入显示清除按钮、点击清空并回焦、Esc 清空（尊重 IME 组合态）、sync 与 dispose
    const events = [];
    const searchCreated = inputModule.createSearchInput({
      width: 240,
      placeholder: "搜索 Skill",
      clearLabel: "清除 Skill 搜索",
      onInput: val => events.push(["input", val]),
      onClear: () => events.push(["clear"]),
    });
    assert.match(searchCreated.wrap.className, /\bui-input-action-wrap\b/);
    assert.match(searchCreated.wrap.className, /\bui-input-search\b/);
    assert.match(searchCreated.input.className, /\bui-input-search-field\b/);
    assert.equal(searchCreated.input.type, "search");
    assert.equal(searchCreated.input.autocomplete, "off");
    assert.equal(searchCreated.clearButton.hidden, true, "初始空值应隐藏清除按钮");
    assert.equal(searchCreated.clearButton.getAttribute("aria-label"), "清除 Skill 搜索");

    searchCreated.input.value = "mcp";
    searchCreated.input.dispatchEvent({ type: "input" });
    assert.equal(searchCreated.clearButton.hidden, false, "有输入内容时应显示清除按钮");
    assert.deepEqual(events.at(-1), ["input", "mcp"]);

    // IME 组合态按 Esc 不得误清空
    searchCreated.input.dispatchEvent({ type: "keydown", key: "Escape", isComposing: true, preventDefault() {}, stopPropagation() {} });
    assert.equal(searchCreated.input.value, "mcp");

    // 非组合态按 Esc 清空并回焦
    let prevented = false;
    searchCreated.input.dispatchEvent({ type: "keydown", key: "Escape", isComposing: false, preventDefault() { prevented = true; }, stopPropagation() {} });
    assert.equal(prevented, true);
    assert.equal(searchCreated.input.value, "");
    assert.equal(searchCreated.clearButton.hidden, true);
    assert.equal(searchCreated.input.focused, true);
    assert.deepEqual(events.at(-1), ["clear"]);

    // 外部程序改值后 sync() 同步清除按钮显隐，禁用时隐藏
    searchCreated.input.value = "skill";
    searchCreated.sync();
    assert.equal(searchCreated.clearButton.hidden, false);
    searchCreated.input.disabled = true;
    searchCreated.sync();
    assert.equal(searchCreated.clearButton.hidden, true);
    searchCreated.input.disabled = false;
    searchCreated.sync();
    searchCreated.clearButton.dispatchEvent({ type: "click" });
    assert.equal(searchCreated.input.value, "");
    assert.equal(searchCreated.clearButton.hidden, true);
    searchCreated.dispose();

    // 3. applySearchInput：支持 clearOnEscape: false（保留侧栏 Esc 关闭搜索栏）且未传 onClear 时派发 input 事件
    const host = makeNode("div", "sidebar-search-control");
    const rawInput = makeNode("input", "search");
    const rawClear = makeNode("button", "sidebar-search-clear");
    host.append(rawInput, rawClear);
    let dispatchedInput = 0;
    rawInput.addEventListener("input", () => { dispatchedInput += 1; });
    const enhanced = inputModule.applySearchInput(host, { clearOnEscape: false });
    rawInput.value = "abc";
    enhanced.sync();
    assert.equal(rawClear.hidden, false);
    let escPrevented = false;
    rawInput.dispatchEvent({ type: "keydown", key: "Escape", isComposing: false, preventDefault() { escPrevented = true; }, stopPropagation() {} });
    assert.equal(escPrevented, false, "clearOnEscape: false 时不得拦截外层 Esc 关闭交互");
    assert.equal(rawInput.value, "abc");
    rawClear.dispatchEvent({ type: "click" });
    assert.equal(rawInput.value, "");
    assert.equal(dispatchedInput, 1, "未提供 onClear 时清除按钮应派发 input 事件通知调用方");
    enhanced.dispose();
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }

  // 4. 全仓迁入回归防线：所有业务单行输入与 4 处页面级搜索框均已接入 ui/input.js，冗余私有外框 CSS 已清除
  const migratedChecks = [
    ["../assets/harness/features/settings/instance-api-settings.js", /from "\.\.\/\.\.\/ui\/input\.js"/],
    ["../assets/harness/features/settings/instance-settings.js", /createSearchInput\(/],
    ["../assets/harness/features/settings/instance-settings.js", /applyTextInput\(/],
    ["../assets/harness/features/remote-access.js", /from "\.\.\/ui\/input\.js"/],
    ["../assets/harness/features/scheduled-tasks.js", /from "\.\.\/ui\/input\.js"/],
    ["../assets/harness/features/appearance/dialog.js", /createTextInput\(/],
    ["../assets/harness/features/sidebar/actions.js", /createTextInput\(/],
    ["../assets/harness/features/approvals.js", /createTextInput\(/],
    ["../assets/harness/features/elicitation-form.js", /createTextInput\(/],
    ["../assets/harness/features/session/login.js", /createActionInput\(/],
    ["../assets/harness/features/shell.js", /applySearchInput\(/],
    ["../assets/harness/session-files.js", /createSearchInput\(/],
    ["../assets/harness/session-tools/changes-pages.js", /createSearchInput\(/],
  ];
  for (const [relPath, pattern] of migratedChecks) {
    const content = await readFile(new URL(relPath, SCRIPTS_BASE_URL), "utf8");
    assert.match(content, pattern, `${relPath} 应已迁入公共 ui/input.js`);
  }
  const styleCss = loadHarnessCss();
  assert.equal(styleCss.findRules(".instance-api-secret-wrap").length, 0, "API Key 密文框私有外框样式应已收口至 .ui-input-action-wrap");
  assert.equal(styleCss.findRules(".instance-api-input").length, 0, "API 设置页普通输入框私有样式应已收口至 .ui-input");
  assert.equal(styleCss.findRules(".remote-input").length, 0, "远程页输入框私有样式应已收口至 .ui-input");
  assert.equal(styleCss.findRules(".sidebar-search-clear").length, 0, "侧栏搜索清除按钮私有样式应已收口至 .ui-input-action-btn");
  assert.equal(styleCss.findRules(".instance-settings-search-clear").length, 0, "设置搜索清除按钮私有样式应已收口至 .ui-input-action-btn");
});


test("切换会话期间 Open in 复用侧栏摘要保持显示，不出现先隐藏再显示或图标闪回默认窗口", async () => {
  const itemA = { id: "thread-a", cwd: "E:\\repo", instanceId: "codex:local" };
  const itemB = { id: "thread-b", cwd: "E:\\repo", instanceId: "codex:local" };
  const itemSubagent = { id: "thread-sub", cwd: "E:\\repo", instanceId: "codex:local", viewKind: "subagent" };
  const itemReadOnly = { id: "thread-ro", cwd: "E:\\repo", instanceId: "codex:local", readOnly: true, externalWriter: false };
  const requests = [], localDisk = new Map([
    ['elves-open-in-v1:["scope","E:\\\\repo"]', "powershell"],
  ]);
  const makeNode = (tag, className = "") => ({
    tag, className, hidden: false, disabled: false, isConnected: true, title: "",
    children: [], attributes: {}, innerHTML: "", textContent: "", replaceCount: 0,
    setAttribute(k, v) { this.attributes[k] = v; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.replaceCount += 1; this.children = items; },
    before() {}, remove() {}, addEventListener() {},
  });
  let createdGroup = null, createdPrimary = null;
  const mainState = {
    creating: false,
    selectedId: itemA.id,
    thread: { ...itemA },
  };
  const sessionObj = { transport: "desktop", readOnly: false, device: { id: "device-a" }, capabilities: { workspaceOpenIn: true } };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: () => null,
        element: (tag, className = "") => {
          const node = makeNode(tag, className);
          if (className === "workspace-open-in") createdGroup = node;
          return node;
        },
        button: (_text, _label, _action, className = "") => {
          const node = makeNode("button", className);
          if (className === "workspace-open-in-primary") createdPrimary = node;
          return node;
        },
      },
      "ui/icons.js": { icon: name => makeNode("span", `ui-icon ${name}`) },
      "ui/notice.js": { notice: noop },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop },
      "core/pane-registry.js": { readMainSessionState: () => mainState },
      "core/util.js": { randomId: () => "open-in-rid" },
      "core/actions.js": { reloadThread: asyncNoop },
      "channels.js": { validateRemoteReceipt: v => v },
      "features/api.js": {
        api: (path, payload) => new Promise((resolve, reject) => {
          requests.push({ path, payload, resolve, reject });
        }),
      },
      "features/session/capabilities.js": {
        privateInputScope: () => "scope",
        threadReadOnlyApartFromOwnership: () => !!(sessionObj?.readOnly
          || mainState.thread?.id === mainState.selectedId && (mainState.thread.viewKind === "subagent"
            || mainState.thread.readOnly === true && mainState.thread.externalWriter !== true)),
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
    },
    globals: {
      window: { __TAURI__: { core: { invoke() {} } }, addEventListener() {}, removeEventListener() {} },
      document: { hidden: false, addEventListener() {}, removeEventListener() {} },
      localStorage: { getItem: k => localDisk.get(k) ?? null, setItem: (k, v) => localDisk.set(k, v) },
    },
  });
  registerCleanup(() => loader.dispose());

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setNativeConnectionVersion(1);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession(sessionObj);
  coreStateMod.setSidebar({ recent: [itemA, itemB, itemSubagent, itemReadOnly], pinnedThreads: [], projects: [] });
  const { mountWorkspaceOpenIn } = await loader.importModule("features/session/open-in.js");

  const mounted = mountWorkspaceOpenIn({ anchor: { before() {}, parentElement: {} } });
  registerCleanup(() => { try { mounted.dispose(); } catch {} });

  assert.equal(createdGroup.hidden, false, "初始已选会话时应立即显示 Open in");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.threadId, "thread-a");
  assert.match(createdPrimary.children[0].className, /workspace-open-in-powershell/,
    "命中已保存首选应用时首次展示即显示 PowerShell 图标");
  requests[0].resolve({
    ok: true, root: "E:\\repo",
    targets: [
      { target: "vscode", label: "VS Code", available: true },
      { target: "powershell", label: "PowerShell", available: true },
    ],
  });
  await Promise.resolve(); await Promise.resolve();
  const replacesAfterA = createdPrimary.replaceCount;
  assert.match(createdPrimary.children[0].className, /workspace-open-in-powershell/);

  // 模拟 selection.js 切换会话初期：先置 selectedId=thread-b 且 thread=null，尚未收到 /api/read/thread
  mainState.selectedId = itemB.id;
  mainState.thread = null;
  mounted.updateContext();
  assert.equal(createdGroup.hidden, false, "切换会话等待详情期间 Open in 不得先隐藏");
  assert.equal(createdPrimary.replaceCount, replacesAfterA, "同项目切换会话不得把图标重置回默认窗口图标");
  assert.match(createdPrimary.children[0].className, /workspace-open-in-powershell/);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].payload.threadId, "thread-b");

  // 模拟 /api/read/thread 返回完整 thread-b 后再次 updateContext：不应重复发请求或闪烁
  mainState.thread = { ...itemB };
  mounted.updateContext();
  assert.equal(createdGroup.hidden, false);
  assert.equal(requests.length, 2, "元数据一致时 /api/read/thread 返回后不应重复请求应用列表");
  requests[1].resolve({
    ok: true, root: "E:\\repo",
    targets: [
      { target: "vscode", label: "VS Code", available: true },
      { target: "powershell", label: "PowerShell", available: true },
    ],
  });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(createdPrimary.replaceCount, replacesAfterA, "返回相同首选图标时保持 DOM 稳定无闪烁");

  // 切换到子代理、非占用只读会话、新建会话时仍必须立即隐藏
  mainState.selectedId = itemSubagent.id; mainState.thread = null;
  mounted.updateContext();
  assert.equal(createdGroup.hidden, true, "子代理会话仍立即隐藏");

  mainState.selectedId = itemReadOnly.id; mainState.thread = null;
  mounted.updateContext();
  assert.equal(createdGroup.hidden, true, "非占用只读会话仍立即隐藏");

  mainState.selectedId = itemB.id; mainState.thread = { ...itemB };
  mounted.updateContext();
  assert.equal(createdGroup.hidden, false);
  mainState.creating = true; mainState.selectedId = null; mainState.thread = null;
  mounted.updateContext();
  assert.equal(createdGroup.hidden, true, "新建会话页仍立即隐藏");

  mounted.dispose();
});


test("PC 主会话宽度变化锚定（createWidthScrollAnchor）：展开/收起标签、拖拽调宽与窗口缩放保持历史阅读位置且不误触发 onscroll", async () => {
  await withHarnessMocks(
    {
      "ui/icons.js": { icon: () => ({}) },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop },
    },
    async loader => {
      const { createWidthScrollAnchor } = await loader.importModule("markdown.js");
      // 模拟一个主会话消息容器：宽度越窄，目标段落的相对高度增长越多（模拟换行撑高）。
      let following = false, captureCalls = 0, adjustCalls = 0;
      const paragraphTopAtWidth = width => Math.round(1200 * (960 / width));
      const root = {
        isConnected: true, clientWidth: 960, clientHeight: 600,
        scrollTop: 1180, scrollHeight: 4000,
        getBoundingClientRect: () => ({ top: 52, bottom: 652, left: 0, width: root.clientWidth, height: 600 }),
      };
      const visibleParagraphTop = () => paragraphTopAtWidth(root.clientWidth) - root.scrollTop;
      const anchorCtrl = createWidthScrollAnchor({
        getRoot: () => root,
        isFollowing: () => following,
        onAdjust: () => { adjustCalls += 1; },
        capture: () => {
          captureCalls += 1;
          return { id: `anchor-${captureCalls}`, screenOffset: visibleParagraphTop() };
        },
        restore: (node, anchor) => {
          const delta = visibleParagraphTop() - anchor.screenOffset;
          if (Math.abs(delta) >= 0.5) node.scrollTop += delta;
          return true;
        },
      });
      registerCleanup(() => { try { anchorCtrl.dispose(); } catch {} });

      // 1. 打开右侧标签页（主会话 960px → 480px，含嵌套 preserve 重入）：同帧补偿 scrollTop，目标段落仍停在原视口偏移 20px
      const initialScreenOffset = visibleParagraphTop();
      assert.equal(initialScreenOffset, 20);
      anchorCtrl.preserve(() => {
        root.clientWidth = 480;
        root.scrollHeight = 7200;
        // 模拟 syncLayout 内部嵌套调用 resize()，不得重采已漂移后的锚点
        anchorCtrl.preserve(() => {
          root.clientWidth = 480;
        });
      });
      assert.equal(captureCalls, 1, "嵌套 preserve 只应在外层变更前采样一次");
      assert.equal(visibleParagraphTop(), initialScreenOffset, "打开标签页后原阅读段落应停在原视觉位置");
      assert.equal(root.scrollTop, 2380);
      assert.equal(adjustCalls, 1);
      assert.equal(anchorCtrl.consumeProgrammaticScroll(root), true, "紧随其后的程序滚动事件应被识别并屏蔽");
      assert.equal(anchorCtrl.consumeProgrammaticScroll(root), false, "屏蔽只生效一次，后续真实滚动正常处理");

      // 2. 连续拖拽分隔线调宽（480 → 640 → 800 → 600）：全过程锁定单个基准锚点，不逐帧重采
      anchorCtrl.beginDrag();
      const capturesAfterBegin = captureCalls;
      for (const nextWidth of [640, 800, 600]) {
        anchorCtrl.preserve(() => { root.clientWidth = nextWidth; });
        assert.equal(visibleParagraphTop(), initialScreenOffset, `拖拽到 ${nextWidth}px 时仍对齐同一基准段落`);
      }
      assert.equal(captureCalls, capturesAfterBegin, "连续拖拽期间不得重复采样，避免累积漂移");
      anchorCtrl.endDrag();

      // 3. 关闭右侧标签页（600 → 960）：段落回退到原高度，scrollTop 同步回退至 1180
      anchorCtrl.preserve(() => { root.clientWidth = 960; root.scrollHeight = 4000; });
      assert.equal(root.scrollTop, 1180);
      assert.equal(visibleParagraphTop(), initialScreenOffset);
      assert.equal(anchorCtrl.consumeProgrammaticScroll(root), true);

      // 4. 外部窗口缩放（ResizeObserver 触发 handleResize）：宽变化按缓存锚点恢复，仅高度变化不动历史阅读位置
      root.clientHeight = 520;
      assert.equal(anchorCtrl.handleResize(), false, "仅高度变化（如编辑框增高）不应误触发宽度锚定");
      assert.equal(root.scrollTop, 1180);
      root.clientWidth = 720;
      assert.equal(anchorCtrl.handleResize(), true, "外部宽度变化应按缓存锚点回补");
      assert.equal(visibleParagraphTop(), initialScreenOffset);

      // 5. 用户拖拽期间手动滚动滚轮：立即解除锁定锚点，不再抢回旧位置
      anchorCtrl.beginDrag();
      root.scrollTop += 300;
      assert.equal(anchorCtrl.consumeProgrammaticScroll(root), false, "用户大幅滚动不应被误判为程序补偿");
      anchorCtrl.onUserScroll();
      const afterUserScrollOffset = visibleParagraphTop();
      anchorCtrl.preserve(() => { root.clientWidth = 600; });
      assert.equal(visibleParagraphTop(), afterUserScrollOffset, "用户手动滚动后应改按新阅读位置锚定");

      // 6. 贴底跟随态：宽度变化直接保持贴底
      following = true;
      anchorCtrl.onUserScroll();
      root.scrollHeight = 8500;
      anchorCtrl.preserve(() => { root.clientWidth = 480; });
      assert.equal(root.scrollTop, 8500, "贴底跟随态宽度变化应继续贴底");

      anchorCtrl.dispose();
    },
    {
      globals: {
        document: { addEventListener: noop, removeEventListener: noop, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      },
    }
  );
});
