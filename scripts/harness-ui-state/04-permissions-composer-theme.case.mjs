import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader } from "../harness-esm-loader.mjs";
import { createSelectComponent } from "../../assets/harness/ui/select.js";
import {
  configurePermissionPopup,
  mountInstancePermissions,
  permissionLabel,
  permissionModeKnown,
  permissionOptions,
} from "../../assets/harness/permissions.js";
import {
  MODEL_MENU_MAX_WIDTH,
  MODEL_MENU_MIN_WIDTH,
  configureModelMenuWidth,
} from "../../assets/harness/ui/menu-parts.js";

// ---- 公共基础设施（零 VM，纯 Node 22 原生 ESM Loader 夹具底座） ----

const RealDate = Date;
const noop = () => {};
const asyncNoop = async () => {};

function createStateMock(overrides = {}) {
  const base = {
    app: null,
    session: null,
    sidebar: null,
    connected: false,
    busy: false,
    transportConnected: null,
    nativeConnectionVersion: 0,
    pageLeaving: false,
    stopping: false,
  };
  const readField = key => (Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : base[key]);
  const state = {
    app: readField("app"),
    session: readField("session"),
    getSidebar: () => readField("sidebar"),
    getConnected: () => readField("connected"),
    getTransportConnected: () => readField("transportConnected"),
    getBusy: () => readField("busy"),
    getNativeConnectionVersion: () => readField("nativeConnectionVersion"),
    getPageLeaving: () => readField("pageLeaving"),
    getStopping: () => readField("stopping"),
    setSession: noop,
    setSidebar: noop,
    setConnected: noop,
    setTransportConnected: noop,
    setBusy: noop,
    setNativeConnectionVersion: noop,
    setPageLeaving: noop,
    setStopping: noop,
    coreStateStore: {
      getState: () => ({}),
      getRevision: () => 0,
      setState: noop,
      subscribe: () => noop,
      subscribeSelector: () => noop,
      batch: fn => fn?.(),
    },
    syncCoreStateStore: noop,
    updateConnectionState: noop,
    getCoreState: () => ({}),
    getCoreStateRevision: () => 0,
    subscribeCoreState: () => noop,
    subscribeCoreStateSelector: () => noop,
    batchCoreState: fn => fn?.(),
    resetCoreStateStore: noop,
  };
  const omitted = new Set(["sidebar", "connected", "busy", "transportConnected", "nativeConnectionVersion", "pageLeaving", "stopping"]);
  for (const key of Object.getOwnPropertyNames(overrides)) {
    if (omitted.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(overrides, key);
    if (desc) Object.defineProperty(state, key, desc);
  }
  return state;
}

function createActionsMock(overrides = {}) {
  return {
    ACTION_NAMES: Object.freeze([]),
    registerActions: noop,
    applyQueuedSendResult: noop,
    closeComposerMenus: noop,
    loadModels: async () => [],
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
    resolvePending: asyncNoop,
    retryConnectionRecovery: noop,
    scheduleMessages: noop,
    scheduleStreamItemUpdate: noop,
    selectThread: asyncNoop,
    shell: noop,
    showWelcome: noop,
    startNewChat: noop,
    updateComposer: noop,
    ...overrides,
  };
}

function createDiagnosticsMock(overrides = {}) {
  return {
    diagnosticLocation: value => String(value || ""),
    recordDiagnostic: noop,
    setDiagnosticSink: noop,
    newDiagnosticRequestId: prefix => `${prefix || "req"}-1`,
    traceDiagnosticRequest: async () => null,
    exportAndroidDiagnostics: async () => ({}),
    sendAndroidDiagnostics: asyncNoop,
    receiveDiagnosticRequest: noop,
    configureAndroidDiagnostics: noop,
    ...overrides,
  };
}

function createPlatformMock(overrides = {}) {
  return {
    isAndroidContainer: () => false,
    desktopWindowBridge: () => null,
    performAndroidHapticFeedback: noop,
    installAndroidClickHapticFeedback: noop,
    postPlatformMessage: noop,
    syncAndroidSystemBars: noop,
    subscribeAndroidAmbientLight: () => noop,
    getAndroidAppInfo: () => null,
    getAndroidNotificationSettings: () => null,
    openAndroidBrowser: () => false,
    setAndroidNotificationSettings: () => false,
    requestAndroidNotificationPermission: () => false,
    openAndroidNotificationSystemSettings: () => false,
    subscribeAndroidNotificationSettings: () => noop,
    ...overrides,
  };
}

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

function createThreadCacheMock(overrides = {}) {
  return {
    threadDisplays: new Map(),
    cachedModelCatalogs: new Map(),
    readScope: null,
    readGeneration: 0,
    readingPositionTimer: null,
    setReadScope: noop,
    setReadGeneration: noop,
    threadEphemeralState: () => false,
    discardPersistentThreadDisplay: noop,
    persistentThreadDisplayAllowed: () => false,
    cacheDisplayData: noop,
    threadDisplayKey: id => id,
    currentThreadDisplay: () => null,
    workspaceViewCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
    relatedMenuCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
    validModelCatalogSnapshot: () => false,
    normalizeCachedModelCatalog: v => v,
    modelCatalogCacheKey: k => k,
    hasPersistentModelCatalogReader: () => false,
    captureModelCatalogRestoreState: () => null,
    restoreCachedModelCatalogEntry: noop,
    applyCachedModelCatalog: noop,
    peekCachedModelCatalog: () => null,
    rememberCachedModelCatalog: noop,
    removeCachedModelCatalog: noop,
    clearCachedModelCatalogs: noop,
    markCachedModelCatalogStale: noop,
    invalidateModelCatalog: noop,
    readCachedModelCatalog: async () => null,
    warmCachedModelCatalogs: noop,
    readCachedInstanceModels: () => null,
    optionalCachedRead: async () => null,
    readingPosition: () => null,
    rememberReadingPosition: noop,
    scheduleReadingPosition: noop,
    cachedReadingPosition: () => null,
    sidebarSnapshot: () => null,
    clearReadViews: noop,
    ...overrides,
  };
}

function createSendControllerMock(overrides = {}) {
  return {
    hasPendingReceipt: () => false,
    currentPendingReceipt: () => null,
    isReceiptSending: () => false,
    isFastWriting: () => false,
    syncOwnershipButtons: noop,
    updateFastButton: noop,
    updateOptimizationButton: noop,
    goalComposerReason: () => "",
    rememberDraft: noop,
    restoreDraft: noop,
    draftSnapshot: () => ({}),
    clearSubmittedInput: noop,
    restoreDraftFromRecovery: noop,
    triggerCompaction: noop,
    activateOptimization: noop,
    cancelPendingOptimization: noop,
    evaluateActionGuards: () => ({}),
    retryOwnership: asyncNoop,
    releaseOwnership: asyncNoop,
    canRetryFailedTurn: () => false,
    isRetryingTurn: () => false,
    retryFailedTurn: asyncNoop,
    sendMessage: asyncNoop,
    stopGeneration: asyncNoop,
    onRebind: noop,
    dispose: noop,
    ...overrides,
  };
}

function createAuxControllerMock(overrides = {}) {
  return {
    renderGoalStatus: noop,
    renderQueueArea: noop,
    renderScheduledArea: noop,
    renderPendingArea: noop,
    renderApprovals: noop,
    fitApprovalArea: noop,
    syncMetricsPolling: noop,
    resetMetrics: noop,
    loadScheduledMessages: asyncNoop,
    isScheduledLoaded: () => true,
    openSchedulePicker: noop,
    getScheduleDialog: () => null,
    onRebind: noop,
    onQueueSnapshotApplied: () => null,
    invalidateApprovalSignature: noop,
    cancelOwnedQueueDrag: noop,
    stopGoalLiveTimer: noop,
    dispose: noop,
    ...overrides,
  };
}

function createMenuControllerMock(overrides = {}) {
  return {
    syncAddMenuOptions: noop,
    syncPaneSkillCatalog: noop,
    closeAll: noop,
    closeMenus: noop,
    closeModelMenu: noop,
    closeSkillMenu: noop,
    closeFileMentionMenu: noop,
    closeOwnedOverlays: noop,
    refitAll: noop,
    refitMenus: noop,
    updateSkillMenu: noop,
    updateFileMentionMenu: noop,
    renderSkillMenu: noop,
    cancelComposedSlashSelection: noop,
    cancelComposedAtSelection: noop,
    finishComposedSlashSelection: () => false,
    finishComposedAtSelection: () => false,
    handleSlashKeydown: () => false,
    handleAtKeydown: () => false,
    resetSlashSuppression: noop,
    resetAtSuppression: noop,
    onModelsUpdated: noop,
    onSkillsUpdated: noop,
    dispose: noop,
    ...overrides,
  };
}

function createCapabilitiesMock(overrides = {}) {
  return {
    claudeThreadId: id => String(id || "").startsWith("claude-"),
    antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
    activeBackend: () => "codex",
    isClaude: () => false,
    isAntigravity: () => false,
    claudeNativeQueue: () => false,
    queueCapability: () => false,
    backendAvailableFor: () => true,
    backendAvailable: () => true,
    isTransportConnected: () => true,
    backendConnected: () => true,
    anyBackendConnected: () => true,
    approvalsAllowed: () => true,
    backendCapability: () => true,
    conversationBackend: item => (String(item?.id || "").startsWith("claude-") ? "claude" : "codex"),
    privateInputScope: value => value?.device?.id ?? null,
    validRelatedThreadId: () => false,
    normalizeRelatedView: v => v || null,
    subagentsEnabled: () => false,
    sideThreadsEnabled: () => false,
    panePollingEnabled: () => false,
    serviceSideThread: () => false,
    temporarySideThread: () => false,
    threadForkAllowed: () => false,
    threadForkHistoryAllowed: () => false,
    syncAntigravityForkCapability: noop,
    syncAntigravitySideCapability: noop,
    syncAntigravityGoalCapability: noop,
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

function createButtonMock(makeEl, overrides = {}) {
  return {
    BUTTON_HEIGHTS: Object.freeze({ sm: 32, md: 36, lg: 40 }),
    BUTTON_MIN_WIDTHS: Object.freeze({ sm: 48, md: 54, lg: 60 }),
    BUTTON_SIZES: Object.freeze(["sm", "md", "lg"]),
    BUTTON_VARIANTS: Object.freeze(["secondary", "primary", "text", "danger", "danger-soft", "accent"]),
    applyButton: node => node,
    createButton: ({ label = "", onClick = null, className = "" } = {}) => {
      const btn = makeEl("button", className, label);
      if (onClick && typeof btn.addEventListener === "function") btn.addEventListener("click", onClick);
      return btn;
    },
    setButtonLabel: (node, label) => { if (node) node.textContent = label; },
    setButtonLoading: noop,
    ...overrides,
  };
}

const activeCleanups = [];
function registerCleanup(fn) {
  if (typeof fn === "function") activeCleanups.push(fn);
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

function storage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() { return records.size; },
    key: index => [...records.keys()][index] ?? null,
    getItem: key => (records.has(String(key)) ? records.get(String(key)) : null),
    setItem: (key, value) => { records.set(String(key), String(value)); },
    removeItem: key => { records.delete(String(key)); },
    clear: () => { records.clear(); },
  };
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

function camelToKebab(name) {
  return String(name).replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function kebabToCamel(name) {
  return String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function createDomEnv({ width = 1200, height = 800, matchMedia = null, onStyleWrite = null } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const frames = new Map();
  let frameSeq = 0;

  function addMapListener(map, type, fn, options) {
    const signal = options && typeof options === "object" ? options.signal : null;
    if (signal?.aborted) return;
    if (!map.has(type)) map.set(type, new Set());
    const entry = { fn, once: Boolean(options && typeof options === "object" && options.once) };
    map.get(type).add(entry);
    if (signal) {
      signal.addEventListener("abort", () => { map.get(type)?.delete(entry); }, { once: true });
    }
  }

  function removeMapListener(map, type, fn) {
    const set = map.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.fn === fn) set.delete(entry);
    }
  }

  function dispatchMap(map, type, event = {}) {
    const set = map.get(type);
    if (!set) return;
    const evt = typeof event === "string" ? { type: event } : { type, ...event };
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn(evt);
    }
  }

  function matchesCompound(node, compound) {
    if (!node || node.nodeType !== 1) return false;
    let rest = compound.trim();
    if (!rest) return false;
    const notMatches = [...rest.matchAll(/:not\(([^)]+)\)/g)];
    for (const [, inner] of notMatches) {
      if (inner === ":disabled" && node.disabled) return false;
      if (inner === "[hidden]" && node.hidden) return false;
      if (inner === "[inert]" && node.inert) return false;
      if (inner.startsWith(".") && node.classList.contains(inner.slice(1))) return false;
    }
    rest = rest.replace(/:not\([^)]+\)/g, "");
    const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']([^"']*)["'])?\]/g)];
    for (const [, name, expected] of attrMatches) {
      if (name === "hidden") {
        if (!node.hidden) return false;
        continue;
      }
      if (name === "inert") {
        if (!node.inert) return false;
        continue;
      }
      if (name === "open") {
        if (!node.open) return false;
        continue;
      }
      if (expected === undefined) {
        if (!node.hasAttribute(name)) return false;
      } else if (node.getAttribute(name) !== expected) {
        return false;
      }
    }
    rest = rest.replace(/\[[^\]]+\]/g, "");
    const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch && node.id !== idMatch[1]) return false;
    rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
    const classMatches = rest.match(/\.[a-zA-Z0-9_-]+/g) || [];
    for (const cls of classMatches) {
      if (!node.classList.contains(cls.slice(1))) return false;
    }
    rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
    if (rest && rest !== "*" && node.tag !== rest.toLowerCase()) return false;
    return true;
  }

  function matchesSelector(node, rawSelector) {
    if (!node || node.nodeType !== 1 || !rawSelector) return false;
    return String(rawSelector).split(",").some(part => {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) return false;
      if (!matchesCompound(node, tokens.at(-1))) return false;
      let cursor = node.parentElement;
      for (let idx = tokens.length - 2; idx >= 0; idx--) {
        const needed = tokens[idx];
        while (cursor && !matchesCompound(cursor, needed)) cursor = cursor.parentElement;
        if (!cursor) return false;
        cursor = cursor.parentElement;
      }
      return true;
    });
  }

  class MockElement {
    constructor(tag, className = "", text = "") {
      this.nodeType = 1;
      this.tag = String(tag).toLowerCase();
      this.tagName = String(tag).toUpperCase();
      this.id = "";
      this._ownText = String(text ?? "");
      this._innerHTML = "";
      this.value = "";
      this.title = "";
      this.type = "";
      this.placeholder = "";
      this.href = "";
      this.target = "";
      this.rel = "";
      this.src = "";
      this.alt = "";
      this.min = "";
      this.max = "";
      this.step = "";
      this.tabIndex = 0;
      this.checked = false;
      this.indeterminate = false;
      this.disabled = false;
      this.readOnly = false;
      this.hidden = false;
      this.inert = false;
      this.open = false;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 40;
      this.clientHeight = 40;
      this.parentNode = null;
      this.parentElement = null;
      this.children = [];
      this._connectedOverride = undefined;
      this._classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
      this._attrs = new Map();
      this._listeners = new Map();
      this._events = [];
      this._styleProps = Object.create(null);
      this.rect = null;

      const self = this;
      this.dataset = new Proxy(Object.create(null), {
        get(target, prop) {
          if (typeof prop === "symbol") return target[prop];
          if (prop in target) return target[prop];
          const attrVal = self._attrs.get(`data-${camelToKebab(prop)}`);
          return attrVal === undefined ? undefined : attrVal;
        },
        set(target, prop, value) {
          if (typeof prop === "symbol") { target[prop] = value; return true; }
          const str = String(value);
          target[prop] = str;
          self._attrs.set(`data-${camelToKebab(prop)}`, str);
          return true;
        },
        deleteProperty(target, prop) {
          if (typeof prop === "string") {
            delete target[prop];
            self._attrs.delete(`data-${camelToKebab(prop)}`);
          }
          return true;
        },
        has(target, prop) {
          return prop in target || (typeof prop === "string" && self._attrs.has(`data-${camelToKebab(prop)}`));
        },
      });

      this.style = new Proxy(this._styleProps, {
        get(target, prop) {
          if (prop === "setProperty") {
            return (k, v) => {
              target[k] = String(v);
              onStyleWrite?.(self, k, String(v));
            };
          }
          if (prop === "removeProperty") return k => { delete target[k]; };
          if (prop === "getPropertyValue") return k => target[k] ?? "";
          if (prop === "values") return target;
          return target[prop] ?? "";
        },
        set(target, prop, value) {
          target[prop] = value;
          onStyleWrite?.(self, prop, value);
          return true;
        },
      });

      this.classList = {
        add(...names) {
          for (const raw of names) {
            for (const token of String(raw || "").split(/\s+/).filter(Boolean)) self._classes.add(token);
          }
        },
        remove(...names) {
          for (const raw of names) {
            for (const token of String(raw || "").split(/\s+/).filter(Boolean)) self._classes.delete(token);
          }
        },
        toggle(name, force) {
          const has = self._classes.has(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) self._classes.add(name);
          else self._classes.delete(name);
          return next;
        },
        contains(name) {
          return self._classes.has(name);
        },
      };
    }

    get className() {
      return [...this._classes].join(" ");
    }
    set className(value) {
      this._classes = new Set(String(value || "").split(/\s+/).filter(Boolean));
    }

    get childNodes() {
      return this.children;
    }
    get childElementCount() {
      return this.children.filter(child => child.nodeType === 1).length;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get firstElementChild() {
      return this.children.find(child => child.nodeType === 1) || null;
    }
    get isConnected() {
      if (this._connectedOverride !== undefined) return this._connectedOverride;
      if (this === document.body || this === document.documentElement) return true;
      let cur = this.parentElement;
      while (cur) {
        if (cur === document.body || cur === document.documentElement) return true;
        if (cur._connectedOverride !== undefined) return cur._connectedOverride;
        cur = cur.parentElement;
      }
      return false;
    }
    set isConnected(value) {
      this._connectedOverride = Boolean(value);
    }

    get textContent() {
      if (!this.children.length) return this._ownText;
      return this._ownText + this.children.map(child => child.textContent).join("");
    }
    set textContent(value) {
      for (const child of this.children) {
        child.parentNode = null;
        child.parentElement = null;
      }
      this.children = [];
      this._ownText = String(value ?? "");
    }

    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(value) {
      this._innerHTML = String(value ?? "");
    }

    _detachChild(child) {
      if (child && child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
    }

    _normalizeChild(item) {
      if (item == null) return null;
      if (typeof item === "string" || typeof item === "number") {
        return document.createTextNode(String(item));
      }
      return item;
    }

    append(...items) {
      for (const raw of items) {
        if (raw && raw.nodeType === 11) {
          this.append(...raw.children);
          raw.children = [];
          continue;
        }
        const child = this._normalizeChild(raw);
        if (!child) continue;
        this._detachChild(child);
        child.parentNode = this;
        child.parentElement = this;
        this.children.push(child);
      }
    }

    prepend(...items) {
      const normalized = [];
      for (const raw of items) {
        if (raw && raw.nodeType === 11) {
          normalized.push(...raw.children);
          raw.children = [];
        } else {
          const child = this._normalizeChild(raw);
          if (child) normalized.push(child);
        }
      }
      for (let i = normalized.length - 1; i >= 0; i--) {
        const child = normalized[i];
        this._detachChild(child);
        child.parentNode = this;
        child.parentElement = this;
        this.children.unshift(child);
      }
    }

    insertBefore(raw, before) {
      if (!before) {
        this.append(raw);
        return raw;
      }
      const index = this.children.indexOf(before);
      assert.ok(index >= 0, "insertBefore 参考节点必须属于当前父节点");
      const child = this._normalizeChild(raw);
      if (!child) return raw;
      this._detachChild(child);
      child.parentNode = this;
      child.parentElement = this;
      const nextIndex = this.children.indexOf(before);
      this.children.splice(nextIndex, 0, child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) {
        this.children.splice(index, 1);
        child.parentNode = null;
        child.parentElement = null;
      }
      return child;
    }

    before(...items) {
      if (!this.parentNode) return;
      for (const raw of items) {
        this.parentNode.insertBefore(raw, this);
      }
    }

    after(...items) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const idx = parent.children.indexOf(this);
      const ref = idx >= 0 ? parent.children[idx + 1] || null : null;
      for (const raw of items) {
        if (ref) parent.insertBefore(raw, ref);
        else parent.append(raw);
      }
    }

    replaceWith(raw) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const child = this._normalizeChild(raw);
      if (child) {
        this._detachChild(child);
        const idx = parent.children.indexOf(this);
        if (idx >= 0) {
          parent.children.splice(idx, 1, child);
          child.parentNode = parent;
          child.parentElement = parent;
        }
      }
      this.parentNode = null;
      this.parentElement = null;
    }

    replaceChildren(...items) {
      for (const child of this.children) {
        child.parentNode = null;
        child.parentElement = null;
      }
      this.children = [];
      this._ownText = "";
      this.append(...items);
    }

    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
      this.parentElement = null;
    }

    contains(node) {
      if (!node) return false;
      if (this === node) return true;
      return this.children.some(child => child === node || child.contains?.(node));
    }

    setAttribute(name, value) {
      const str = String(value);
      this._attrs.set(name, str);
      if (name === "id") this.id = str;
      else if (name === "title") this.title = str;
      else if (name === "class") this.className = str;
      else if (name.startsWith("data-")) this.dataset[kebabToCamel(name.slice(5))] = str;
    }

    getAttribute(name) {
      if (name === "id" && this.id) return this.id;
      if (name === "title" && this.title) return this.title;
      if (name === "src" && this.src) return this.src;
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }

    removeAttribute(name) {
      this._attrs.delete(name);
      if (name === "title") this.title = "";
      else if (name === "src") this.src = "";
      else if (name.startsWith("data-")) delete this.dataset[kebabToCamel(name.slice(5))];
    }

    hasAttribute(name) {
      if (name === "hidden") return Boolean(this.hidden);
      if (name === "inert") return Boolean(this.inert);
      return this._attrs.has(name);
    }

    matches(selector) {
      return matchesSelector(this, selector);
    }

    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selector) {
      const result = [];
      const visit = node => {
        for (const child of node.children) {
          if (child.nodeType === 1) {
            if (matchesSelector(child, selector)) result.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return result;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    addEventListener(type, fn, options) {
      addMapListener(this._listeners, type, fn, options);
    }

    removeEventListener(type, fn) {
      removeMapListener(this._listeners, type, fn);
    }

    dispatchEvent(event) {
      const evt = typeof event === "string"
        ? { type: event, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }
        : { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...event };
      this._events.push(evt);
      const set = this._listeners.get(evt.type);
      if (set) {
        for (const entry of [...set]) {
          if (entry.once) set.delete(entry);
          entry.fn.call(this, evt);
        }
      }
      this[`on${evt.type}`]?.call(this, evt);
      return true;
    }

    focus() {
      document.activeElement = this;
      this.onfocus?.();
    }

    blur() {
      if (document.activeElement === this) document.activeElement = document.body;
      this.onblur?.();
    }

    click(event = null) {
      if (this.disabled) return;
      const evt = event && typeof event === "object"
        ? { type: "click", ...event }
        : { type: "click", detail: 0, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
      this.dispatchEvent(evt);
    }

    scrollIntoView() {}
    setSelectionRange() {}

    getBoundingClientRect() {
      if (typeof this.rect === "function") return this.rect();
      if (this.rect) return this.rect;
      return { left: 100, top: 100, right: 324, bottom: 420, width: 224, height: 320 };
    }
  }

  const document = {
    activeElement: null,
    hidden: false,
    visibilityState: "visible",
    cookie: "",
    documentElement: null,
    body: null,
    createTextNode(text) {
      return {
        nodeType: 3,
        textContent: String(text ?? ""),
        parentNode: null,
        parentElement: null,
        remove() {
          if (this.parentNode) {
            const idx = this.parentNode.children.indexOf(this);
            if (idx >= 0) this.parentNode.children.splice(idx, 1);
          }
          this.parentNode = null;
          this.parentElement = null;
        },
      };
    },
    createDocumentFragment() {
      return {
        nodeType: 11,
        children: [],
        append(...items) {
          for (const item of items) if (item != null) this.children.push(item);
        },
      };
    },
    createElement(tag) {
      return new MockElement(tag);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag);
    },
    getElementById(id) {
      return document.body?.querySelector(`#${id}`) || null;
    },
    querySelector(selector) {
      return document.body?.querySelector(selector) || null;
    },
    querySelectorAll(selector) {
      return document.body?.querySelectorAll(selector) || [];
    },
    addEventListener(type, fn, opts) { addMapListener(docListeners, type, fn, opts); },
    removeEventListener(type, fn) { removeMapListener(docListeners, type, fn); },
    dispatchEvent(event) {
      const type = typeof event === "string" ? event : event.type;
      dispatchMap(docListeners, type, event);
    },
  };

  document.documentElement = new MockElement("html");
  document.documentElement._connectedOverride = true;
  document.body = new MockElement("body");
  document.body._connectedOverride = true;
  document.documentElement.append(document.body);

  const matchMediaFn = matchMedia || (query => {
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    const matches = minMatch ? width >= Number(minMatch[1])
      : maxMatch ? width <= Number(maxMatch[1]) : false;
    return {
      matches,
      addEventListener() {},
      removeEventListener() {},
    };
  });

  const windowObj = {
    innerWidth: width,
    innerHeight: height,
    visualViewport: null,
    document,
    location: new URL("http://127.0.0.1:45222/"),
    history: { state: {}, pushState(s) { this.state = s; }, replaceState(s) { this.state = s; } },
    matchMedia: matchMediaFn,
    getSelection: () => ({ isCollapsed: true }),
    getComputedStyle: el => ({ overflowY: el?.overflowY || "visible" }),
    requestAnimationFrame(cb) {
      const id = ++frameSeq;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    addEventListener(type, fn, opts) { addMapListener(winListeners, type, fn, opts); },
    removeEventListener(type, fn) { removeMapListener(winListeners, type, fn); },
    dispatchEvent(event) {
      const type = typeof event === "string" ? event : event.type;
      dispatchMap(winListeners, type, event);
    },
  };

  const element = (tag, className = "", text = "") => new MockElement(tag, className, text);

  return {
    MockElement,
    document,
    window: windowObj,
    element,
    frames,
    docListeners,
    winListeners,
    runFrames() {
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb();
    },
  };
}

function createFakeTimers() {
  const timers = new Map();
  let seq = 0;
  return {
    timers,
    setTimeout(callback, delay = 0) {
      const id = ++seq;
      timers.set(id, { id, callback, delay, interval: false });
      return id;
    },
    setInterval(callback, delay = 0) {
      const id = ++seq;
      timers.set(id, { id, callback, delay, interval: true });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    clearInterval(id) { timers.delete(id); },
  };
}

function createFakeClock(initialNow = 1000, { getHours = null, getTimezoneOffset = null } = {}) {
  let now = initialNow;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() { return now; }
    getHours() { return typeof getHours === "function" ? getHours() : super.getHours(); }
    getTimezoneOffset() { return typeof getTimezoneOffset === "function" ? getTimezoneOffset() : super.getTimezoneOffset(); }
  }
  return {
    Date: FakeDate,
    performance: { now: () => now },
    now: () => now,
    advance(ms) { now += ms; },
    setNow(next) { now = next; },
  };
}

// ---- 夹具 1：真实 assets/harness/session-menu.js 原生 ESM 夹具 ----

async function sessionMenuHarness({
  width = 1200,
  height = 800,
  related = false,
  initialContext = null,
  load = null,
  renameSideThread = undefined,
  closeSideThread = () => {},
  openSideThread = () => {},
  onError = error => { throw error; },
  forbidInterval = false,
  forbidRender = false,
} = {}) {
  const writes = [];
  const dom = createDomEnv({
    width,
    height,
    onStyleWrite(node, name, value) {
      if (node.classList.contains("session-related-menu") && !node.classList.contains("session-related-menu-context")) {
        writes.push([name, value]);
      }
    },
  });
  let anchor = { left: width - 62, top: 20, width: 32, height: 32 };
  let conversationBox = { left: width > 760 && !related ? 280 : 0, top: 0, height };
  conversationBox.width = width - conversationBox.left;
  let headerBox = { ...conversationBox, height: 64 };
  const rectOf = box => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });

  const conversationEl = dom.element("div", related ? "conversation related-session-view" : "conversation");
  conversationEl.rect = () => rectOf(conversationBox);
  const headerEl = dom.element("div", "conversation-header");
  headerEl.rect = () => rectOf(headerBox);
  const trigger = dom.element("button", "icon-button");
  trigger.rect = () => rectOf(anchor);
  headerEl.append(trigger);
  conversationEl.append(headerEl);
  dom.document.body.append(conversationEl);

  const timers = createFakeTimers();
  let ctxState = initialContext || {
    deviceId: "dev-1",
    cacheScope: "auth",
    threadId: "parent",
    connected: true,
    readOnly: false,
    subagentsEnabled: true,
    sideThreadsEnabled: true,
  };
  let loadCalls = 0;
  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      matchMedia: dom.window.matchMedia,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      setInterval: forbidInterval
        ? () => { assert.fail("隐藏菜单不能启动刷新"); }
        : timers.setInterval,
      clearInterval: timers.clearInterval,
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon icon-${name}`, name) },
    },
  });
  registerCleanup(() => loader.dispose());

  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const defaultLoad = async threadId => {
    loadCalls++;
    return {
      ok: true,
      threadId,
      subagents: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      sideThreads: [],
    };
  };
  const menu = mountSessionMenu({
    trigger,
    getContext: () => ctxState,
    load: load ? (tid, sig) => { loadCalls++; return load(tid, sig); } : defaultLoad,
    closeSideThread,
    renameSideThread,
    openSideThread,
    onError,
  });
  registerCleanup(() => menu.dispose());

  const getLayer = () => dom.document.body.querySelector(".session-related-menu-layer");
  const getMenuEl = () => dom.document.body.querySelector(".session-related-menu:not(.session-related-menu-context)");
  const getActionMenuEl = () => dom.document.body.querySelector(".session-related-menu-context");

  return {
    dom,
    trigger,
    menu,
    frames: dom.frames,
    writes,
    timers: timers.timers,
    getLayer,
    getMenuEl,
    getActionMenuEl,
    getLoadCalls: () => loadCalls,
    setContext(next) { ctxState = typeof next === "function" ? next(ctxState) : next; },
    move(box) { anchor = { ...anchor, ...box }; },
    moveConversation(box) { conversationBox = { ...conversationBox, ...box }; },
    moveHeader(box) { headerBox = { ...headerBox, ...box }; },
    frame() { dom.runFrames(); },
    visibility(hidden) {
      dom.document.hidden = hidden;
      dom.document.dispatchEvent("visibilitychange");
    },
  };
}

// ---- 夹具 2：零 VM 统一 Select 组件夹具（基于真实 ui/select.js） ----

function selectComponentHarness() {
  const opened = [];
  const refreshed = [];
  let activePopup = null;
  function element(tag, className = "", text = "") {
    const attributes = new Map();
    const listeners = new Map();
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = {
      tag: String(tag).toLowerCase(),
      tagName: String(tag).toUpperCase(),
      get className() { return [...classes].join(" "); },
      set className(v) {
        classes.clear();
        for (const t of String(v || "").split(/\s+/).filter(Boolean)) classes.add(t);
      },
      classList: {
        add(...names) { for (const r of names) for (const t of String(r || "").split(/\s+/).filter(Boolean)) classes.add(t); },
        remove(...names) { for (const r of names) for (const t of String(r || "").split(/\s+/).filter(Boolean)) classes.delete(t); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name); else classes.delete(name);
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      style: { setProperty: noop, removeProperty: noop, getPropertyValue: () => "" },
      textContent: String(text ?? ""),
      value: "",
      title: "",
      type: "",
      checked: false,
      indeterminate: false,
      disabled: false,
      hidden: false,
      inert: false,
      isConnected: true,
      parentNode: null,
      parentElement: null,
      children: [],
      events: [],
      dataset: {},
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
      hasAttribute(name) { return attributes.has(name); },
      addEventListener(name, listener) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(listener);
      },
      removeEventListener(name, listener) {
        const list = listeners.get(name);
        if (!list) return;
        listeners.set(name, list.filter(fn => fn !== listener));
      },
      dispatchEvent(event) {
        this.events.push(event);
        for (const listener of [...(listeners.get(event.type) || [])]) listener.call(this, event);
        this[`on${event.type}`]?.({ target: this, type: event.type });
        return true;
      },
      click() { if (!this.disabled) this.dispatchEvent(new Event("click")); },
      focus: noop,
      blur: noop,
      append(...children) {
        for (const c of children) {
          if (c && typeof c === "object") { c.parentNode = this; c.parentElement = this; }
          this.children.push(c);
        }
      },
      before(...items) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx < 0) return;
        for (const item of items) {
          if (item && typeof item === "object") { item.parentNode = this.parentNode; item.parentElement = this.parentNode; }
        }
        this.parentNode.children.splice(idx, 0, ...items);
      },
      after(...items) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx < 0) return;
        for (const item of items) {
          if (item && typeof item === "object") { item.parentNode = this.parentNode; item.parentElement = this.parentNode; }
        }
        this.parentNode.children.splice(idx + 1, 0, ...items);
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
        this.parentElement = null;
      },
      replaceChildren(...children) {
        this.children = [];
        this.append(...children);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c && typeof c.contains === "function" && c.contains(target));
      },
    };
    return node;
  }
  function button(text, label, action, className = "") {
    const node = element("button", className, text);
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    node.addEventListener("click", action);
    return node;
  }
  const togglePopup = node => {
    opened.push({ node });
    activePopup = activePopup?.trigger === node ? null : { trigger: node };
  };
  const component = createSelectComponent({
    element,
    icon: name => element("span", "ui-icon", name),
    button,
    togglePopup,
    openPopup(node, options) {
      opened.push({ node, ...options });
      activePopup = { trigger: node };
    },
    refreshPopup: node => refreshed.push(node),
  });
  return { element, button, ...component, togglePopup, opened, refreshed, activePopup: () => activePopup };
}

function permissionSettingsHarness(api) {
  const select = selectComponentHarness();
  const element = (tag, className = "", text = "") => ({ ...select.element(tag, className, text), className });
  const page = element("section");
  page.isConnected = true;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude:wsl:fixture", backend: "claude", label: "Claude · fixture" },
  ];
  let scope = "device-a";
  let readOnly = false;
  const settings = mountInstancePermissions({
    page,
    element,
    selectControl: select.selectControl,
    setSelectOptions: select.setSelectOptions,
    setSelectValue: select.setSelectValue,
    api,
    getInstances: () => instances,
    readOnly: () => readOnly,
    authorizationScope: () => scope,
  });
  const find = predicate => {
    const visit = node => (predicate(node) ? node : node.children?.map(visit).find(Boolean));
    return visit(page);
  };
  return {
    settings,
    page,
    instances,
    get: id => find(node => node.id === id),
    save: () => find(node => node.textContent === "保存" || node.textContent === "正在保存…" || node.textContent === "保存中…"),
    status: () => find(node => node.className === "appearance-hint permission-settings-status"),
    choose(id) { select.commitSelectValue(this.get("permission-instance"), id); },
    edit(name, value) { select.commitSelectValue(this.get(`permission-global-${name}`), value); },
    revoke() { scope = "device-b"; },
    setReadOnly() { readOnly = true; },
  };
}

function permissionRecord(id, settings, revision = "r1") {
  return {
    instanceId: id,
    backend: id.startsWith("claude:") ? "claude" : "codex",
    path: "/isolated/config",
    revision,
    settings,
    supportedModes: ["manual", "acceptEdits", "plan"],
  };
}

// ---- 夹具 3：真实 features/settings/remote-settings.js (Claude 回顾设置) ----

async function claudeRecapHarness(api) {
  const select = selectComponentHarness();
  const element = (tag, className = "", text = "") => ({ ...select.element(tag, className, text), className });
  const page = element("section");
  page.isConnected = true;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude-a", backend: "claude", label: "Claude · A", ready: true },
    { id: "claude-b", backend: "claude", label: "Claude · B", ready: true },
  ];
  let scope = "device-a";
  let readOnly = false;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element, button: select.button },
      "ui/icons.js": { icon: name => element("span", "ui-icon", name) },
      "ui/select.js": { setSelectOptions: select.setSelectOptions },
      "ui/dialog.js": { confirmAction: async () => true },
      "features/api.js": { api },
      "features/session/instance-catalog.js": { loadSessionInstances: asyncNoop },
    },
  });
  registerCleanup(() => loader.dispose());
  const { mountClaudeRecapSettings } = await loader.importModule("features/settings/remote-settings.js");
  const settings = mountClaudeRecapSettings({
    page,
    element,
    selectControl: select.selectControl,
    setSelectOptions: select.setSelectOptions,
    api,
    getInstances: () => instances,
    loadInstances: asyncNoop,
    readOnly: () => readOnly,
    authorizationScope: () => scope,
  });
  const find = predicate => {
    const visit = node => (predicate(node) ? node : node.children?.map(visit).find(Boolean));
    return visit(page);
  };
  return {
    settings,
    instances,
    page,
    control: () => find(node => node.id === "claude-recap-enabled"),
    status: () => find(node => node.id === "claude-recap-status").textContent,
    async toggle(enabled) {
      const control = this.control();
      control.checked = enabled;
      await control.onchange();
    },
    revoke() { scope = "device-b"; },
    setReadOnly() { readOnly = true; },
  };
}

const recapRecord = (id, enabled = true, revision = "r1") => ({
  instanceId: id,
  backend: "claude",
  enabled,
  revision,
  explicit: true,
  readOnly: false,
});

// ---- 夹具 4：真实 features/composer/permissions.js 原生 ESM 夹具 ----

async function composerPermissionHarness({ creating = false, backend = "codex", withRealComposerBtn = false } = {}) {
  const attributes = new Map();
  const requests = [];
  const notices = [];
  const dom = createDomEnv();
  const select = selectComponentHarness();
  const button = {
    dataset: {},
    value: "",
    disabled: false,
    hidden: false,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: name => attributes.get(name) ?? null,
  };

  let controlRef = button;
  let apiImpl = async (_path, body) => ({
    instanceId: body.instanceId,
    backend: "claude",
    supportedModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
    settings: { permissionMode: "default" },
  });
  let mutateImpl = async (action, payload, options) => {
    assert.equal(options.reliable, true);
    requests.push([action, payload]);
    return { ...payload, permissionRevision: 2 };
  };
  let setSelectOptionsImpl = (node, options, mode) => {
    node.options = options;
    node.value = mode;
  };
  let activeFlag = false;
  let readOnlyFlag = false;
  let deletionLockedFlag = false;
  let instanceEnabledFlag = true;
  let pendingState = null;
  let editingMsgState = null;
  let editingQueuedState = null;
  let relatedViewState = null;
  let draftKeyValue = "$new:fixture";
  let currentCreating = creating;
  let currentSelectedId = "thread-a";
  let currentThread = { id: "thread-a" };
  let currentBackend = backend;
  let currentInstanceId = backend === "claude" ? "claude:wsl:fixture" : "codex:local";
  let connectedVal = true;
  let busyVal = false;
  let stoppingVal = false;
  let sessionObj = { device: { id: "device-a" }, capabilities: { sessionPermissions: true } };
  let loadCatalogSpy = null;

  const host = withRealComposerBtn ? select.element("div") : dom.element("div");
  const mainPane = {
    id: "main-perm-test",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    root: host,
    capabilities: { permissions: true, semanticIds: true },
    get threadId() { return currentSelectedId; },
    refs: {
      get permissionsBtn() { return controlRef; },
    },
    state: {
      get threadId() { return currentSelectedId; },
      set threadId(v) { currentSelectedId = v; },
      get thread() { return currentThread; },
      set thread(v) { currentThread = v; },
      get creating() { return currentCreating; },
      set creating(v) { currentCreating = v; },
      bindingEpoch: 1,
      bindingToken: "sel-perm",
      turns: new Map(),
    },
    composer: {
      state: {
        selectedSkills: [],
        selectedFileMentions: [],
        quotedReferences: [],
        selectedGoal: null,
        selectedScheduledAt: null,
        selectedModel: "",
        selectedEffort: "",
        modelChoiceVersion: 0,
        sending: false,
        stopping: false,
      },
    },
  };

  let permissionsMod = null;
  let optionsStateMod = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      matchMedia: dom.window.matchMedia,
      Element: dom.MockElement,
    },
    mocks: {
      "core/actions.js": createActionsMock({
        mutate: (action, payload, options) => mutateImpl(action, payload, options),
        updateComposer: () => permissionsMod?.updateComposerPermissions(),
        loadModels: async () => [],
      }),
      "diagnostics.js": createDiagnosticsMock(),
      "background-tasks.js": { normalizeBackgroundTasks: () => [], updateSessionMenuAria: noop },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "ui/notice.js": { notice: (...args) => notices.push(args) },
      "ui/dom.js": {
        $: () => controlRef,
        element: withRealComposerBtn ? select.element : dom.element,
        button: withRealComposerBtn ? select.button : (text, label, action, cls) => {
          const n = dom.element("button", cls, text);
          n.title = label;
          n.addEventListener("click", action);
          return n;
        },
      },
      "ui/icons.js": {
        icon: name => (withRealComposerBtn ? select.element("span", "ui-icon", name) : dom.element("span", "ui-icon", name)),
        promptOptimizationIcon: () => select.element("span", "ui-icon", "sparkle"),
      },
      "ui/select.js": {
        selectControl: select.selectControl,
        setSelectOptions: (node, options, mode) => setSelectOptionsImpl(node, options, mode),
        setSelectValue: select.setSelectValue,
        commitSelectValue: select.commitSelectValue,
      },
      "ui/popup.js": {
        activePopup: null,
        closePopup: noop,
        openPopup: noop,
        togglePopup: select.togglePopup,
      },
      "ui/tooltip.js": {
        composerTooltips: { update: noop },
        installComposerTooltips: noop,
        setComposerTooltips: noop,
      },
      "features/api.js": {
        api: (path, body, id, sig) => apiImpl(path, body, id, sig),
        operationErrorState: () => "failed",
      },
      "features/composer/drafts.js": {
        draftKey: () => draftKeyValue,
        newDraftKey: () => draftKeyValue,
        snapshotDraft: () => ({ text: "草稿" }),
        storeDraft: (key, value) => optionsStateMod?.draftPermissionChoices.set(key, value.permissionMode),
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaults: () => null,
        newAntigravityPermissionMode: () => "",
        newClaudePermissionMode: () => "",
        newCodexPermissionMode: () => "",
        rememberNewChatSettings: noop,
        syncCodexCreationDefaults: noop,
      },
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: info => info,
        receiptNotice: (_owner, message, isError) => notices.push([message, isError]),
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
      },
      "features/messages/message-edit.js": {
        get editingMessage() { return editingMsgState; },
        queuedEditSubmittingAction: () => "",
      },
      "features/queue/state.js": {
        get editingQueuedMessage() { return editingQueuedState; },
        getPaneEditingQueuedMessage: () => editingQueuedState,
        setPaneEditingQueuedMessage: noop,
      },
      "features/session/capabilities.js": {
        activeBackend: () => currentBackend,
        antigravityThreadId: () => false,
        backendCapability: () => true,
        backendConnected: () => connectedVal,
        claudeNativeQueue: () => false,
        claudeThreadId: () => currentBackend === "claude",
        conversationBackend: () => currentBackend,
        isActiveThread: () => activeFlag,
        isAntigravity: () => currentBackend === "antigravity",
        isClaude: () => currentBackend === "claude",
        privateInputScope: value => value?.device?.id ?? null,
        queueCapability: () => false,
        threadReadOnly: () => readOnlyFlag,
        threadReadOnlyMessage: () => "",
      },
      "features/session/instances.js": {
        activeInstanceId: () => currentInstanceId,
        conversationInstanceId: () => currentInstanceId,
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => instanceEnabledFlag,
        threadInstanceConfirmed: () => true,
      },
      "features/session/related.js": { sideThreadExpired: () => false },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => currentThread,
      },
      "features/sidebar/deletion-state.js": {
        threadDeletionLocked: () => deletionLockedFlag,
      },
      ...(withRealComposerBtn ? {
        "attachments.js": {
          LONG_PASTE_TEXT_THRESHOLD: 10000,
          createComposerAttachmentsController: () => ({
            listNode: select.element("div"),
            isLoading: () => false,
            hasItems: () => false,
            snapshot: () => [],
            imagesPayload: () => [],
            localInputsPayload: () => [],
            isConvertingStagedImages: () => false,
            stagedImageConversionNote: () => "",
            canInlineStagedImages: () => false,
            inlineStagedImages: asyncNoop,
            setDisabled: noop,
            clear: noop,
            dispose: noop,
          }),
        },
        "channels.js": { prepareRemoteTunnelAccess: noop },
        "display-labels.js": { formatReasoningEffortLabel: v => v || "" },
        "platform.js": createPlatformMock({ getAndroidAppInfo: async () => ({}) }),
        "session-files.js": { createWorkspaceBranch: () => select.element("span") },
        "core/overlay-coordinator.js": { registerOverlay: () => noop },
        "ui/button.js": createButtonMock(select.element),
        "ui/clipboard.js": { copyRichContent: asyncNoop, copyText: asyncNoop },
        "features/approval-deck.js": {
          cancelQuestionAutoAdvance: noop,
          closeApprovalDeckOverlays: noop,
          expandComposerForApprovalEditing: noop,
          getApprovalPanelMode: () => "hidden",
          hasActiveApprovalRequests: () => false,
          resetApprovalPanelState: noop,
          setApprovalPanelMode: noop,
        },
        "features/conversation/compaction.js": {
          compactionInProgress: () => false,
          compactionLocked: () => false,
          compactionQueueSendReason: () => "",
          currentCompaction: () => ({ state: "idle" }),
        },
        "features/conversation/session-model.js": {
          isSessionMissing: () => false,
          resolveSessionComposerMode: () => ({ mode: "idle" }),
        },
        "features/goal/state.js": {
          antigravityUnsupportedGoalControl: () => false,
          goalComposerPlaceholder: () => "",
        },
        "features/main-navigation.js": { isElvesClient: () => false },
        "features/messages/media-state.js": { openImagePreview: noop },
        "features/queue/queued-edit.js": {
          maybeEditLastQueuedMessageFromKeydown: () => false,
          undoQueuedMessageEdit: noop,
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => false,
          claudeCommandSupported: () => false,
        },
        "features/session/connection-state.js": { recordRuntimeDiagnostic: noop, stream: null },
        "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ sync: noop, reset: noop, fit: noop, dispose: noop }) },
        "features/composer/composer.js": { mountComposerScroll: () => ({ dispose: noop }), syncComposerMetrics: noop },
        "features/composer/composer-rules.js": {
          formatSendShortcutLabels: () => ({ send: "Enter", newline: "Shift+Enter" }),
          isAppleTouchShortcutPlatform: () => false,
          isOpenableSkillPath: () => false,
          isSideThreadExpired: () => false,
          isThreadOwnedElsewhere: () => false,
          isTouchOnlyShortcutEnvironment: () => false,
          normalizeSendShortcut: v => v || "enter",
          normalizeSkillFilePath: v => v,
          parsePastedCodexSkills: () => null,
          parsePastedInlineMentionsFromHtml: () => null,
          resolveEffectiveSessionSendMode: () => ({ shortcut: "enter", restricted: false }),
          resolveSendShortcutAction: () => null,
          resolveTypedGoalPrefix: () => null,
          supportsSessionGoalComposer: () => false,
        },
        "features/settings/shared-state.js": {
          sharedSettingsState: { settings: {} },
          subscribeSharedSettings: () => noop,
        },
        "features/composer/creation-state.js": { creationInstanceId: currentInstanceId, creationProject: "" },
        "features/composer/file-mentions.js": {
          MAX_FILE_MENTIONS: 20,
          normalizeFileMentionPath: v => v,
          parseFileMentionPath: () => null,
        },
        "features/composer/metrics.js": {
          mountContextUsageFor: () => ({ update: noop, close: noop, dispose: noop }),
          resetComposerMetrics: noop,
          updateContextUsageFor: noop,
        },
        "features/composer/model-catalog.js": {
          claudePendingSetting: () => null,
          modelForId: () => null,
          readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, retryAt: 0, error: "", promise: null }),
        },
        "features/composer/model-choice.js": {
          currentEffort: () => "",
          currentModelId: () => "",
        },
        "features/composer/new-chat.js": { changeCreationBackend: noop, changeCreationProject: noop },
        "features/composer/prompt-edit-history.js": { configurePromptEditor: noop },
        "features/composer/prompt-editor.js": {
          blurPromptForApproval: noop,
          composerPrompt: () => "",
          focusPromptEditor: noop,
          focusPromptEnd: noop,
          getPromptPmView: () => null,
          insertPmFileMentionAtCaret: noop,
          insertPmInlineQuoteAtCaret: noop,
          pastePmCodexSkills: () => false,
          pastePmInlineMentions: () => false,
          promptPlainText: () => "",
          promptSelection: () => ({ start: 0, end: 0 }),
          removePmInlineQuoteById: noop,
          resizeEditorInput: noop,
          resolvePromptSelectionRange: () => ({ start: 0, end: 0 }),
          serializePromptSelectionForClipboard: () => null,
          skillIdentity: () => "",
          syncSelectedSkillsFromPrompt: noop,
          writePromptContent: noop,
        },
        "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
        "features/composer/send-state.js": {
          composerDiagnosticState: "",
          queuedEditHasOriginalImages: () => false,
          sendSyncSatisfied: () => true,
          setComposerDiagnosticState: noop,
        },
        "features/composer/skill-catalog.js": {
          catalogNeedsRefresh: () => false,
          globalSkillChoices: [],
          skillCatalogs: new Map(),
          skillChoices: [],
        },
        "features/composer/warm.js": { warmSessionOnInput: noop },
        "features/quotes/model.js": {
          MAX_INLINE_QUOTES: 10,
          MAX_TOTAL_QUOTE_CHARS: 20000,
          addQuoteToList: list => list,
          isGoalSlashPrompt: () => false,
          isInlineQuoteCandidate: () => false,
          normalizeQuoteInput: v => v,
          totalQuoteChars: () => 0,
        },
        "features/quotes/render.js": { openQuotePreviewPopover: noop, renderComposerQuotesBar: noop },
        "features/quotes/toolbar.js": { syncMobileQuoteDock: noop },
        "features/composer/session-aux-controller.js": {
          createSessionAuxController: () => createAuxControllerMock(),
        },
        "features/composer/session-menu-controller.js": {
          createSessionMenuController: () => createMenuControllerMock(),
        },
        "features/composer/session-send-controller.js": {
          createSessionSendController: () => createSendControllerMock(),
        },
      } : {}),
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, paneReg, pendingStateMod, relatedStateMod, optState, permMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/permissions.js"),
  ]);
  permissionsMod = permMod;
  optionsStateMod = optState;
  stateMod.setSession(sessionObj);
  stateMod.setConnected(connectedVal);
  stateMod.setBusy(busyVal);
  stateMod.setStopping(stoppingVal);
  stateMod.setNativeConnectionVersion(1);
  paneReg.registerMainConversationPane(mainPane);

  if (backend === "claude") {
    optState.instancePermissionCatalogs.set("claude:wsl:fixture", {
      scope: "device-a",
      defaultMode: "default",
      modes: ["default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions"],
      loadedAt: Date.now(),
    });
  }

  let composerInstance = null;
  if (withRealComposerBtn) {
    setSelectOptionsImpl = select.setSelectOptions;
    const { createSessionComposer } = await loader.importModule("features/composer/session-composer.js");
    composerInstance = createSessionComposer(mainPane, { permissions: true, semanticIds: true }, {
      mountTarget: host,
      deferInitialUpdate: true,
    });
    registerCleanup(() => composerInstance.dispose?.());
    controlRef = composerInstance.refs.permissionsBtn;
    // 观察点击/键盘时真实 loadInstancePermissionCatalog 调用（通过包裹 api 调用计数，绝不 self-mock permissions.js）
  }

  const context = {
    get creating() { return currentCreating; },
    set creating(v) { currentCreating = v; },
    get selectedId() { return currentSelectedId; },
    set selectedId(v) { currentSelectedId = v; },
    get thread() { return currentThread; },
    set thread(v) { currentThread = v; },
    get relatedSessionView() { return relatedViewState; },
    set relatedSessionView(v) { relatedViewState = v; relatedStateMod.setRelatedSessionView(v); },
    get session() { return sessionObj; },
    set session(v) { sessionObj = v; stateMod.setSession(v); },
    get connected() { return connectedVal; },
    set connected(v) { connectedVal = v; stateMod.setConnected(v); },
    get pending() { return pendingState; },
    set pending(v) { pendingState = v; pendingStateMod.setPending(v); },
    set isActiveThread(fn) { activeFlag = typeof fn === "function" ? fn() : Boolean(fn); },
    get isActiveThread() { return () => activeFlag; },
    set api(fn) { apiImpl = fn; },
    set mutate(fn) { mutateImpl = fn; },
    set loadCatalogSpy(fn) { loadCatalogSpy = fn; },
    draftPermissionChoices: optState.draftPermissionChoices,
    permissionSelections: optState.permissionSelections,
    permissionWrites: optState.permissionWrites,
    instancePermissionCatalogs: optState.instancePermissionCatalogs,
    instancePermissionReads: optState.instancePermissionReads,
    rememberPermissionSelection: optState.rememberPermissionSelection,
    updateComposerPermissions: permMod.updateComposerPermissions,
    changeComposerPermissions: permMod.changeComposerPermissions,
    loadInstancePermissionCatalog: id => {
      loadCatalogSpy?.(id);
      return permMod.loadInstancePermissionCatalog(id);
    },
  };

  return {
    context,
    button: controlRef,
    select,
    requests,
    notices,
    attributes,
    setActive(v) { activeFlag = Boolean(v); },
  };
}

// ---- 夹具 5：真实 ui/popup.js + ui/menu-parts.js + ui/input.js + features/sidebar/filters.js ----

async function sessionFilterPopupHarness({
  enabled = ["codex:local", "claude:wsl:a", "claude:wsl:b"],
  filter = "all",
  width = 1200,
  height = 800,
} = {}) {
  const dom = createDomEnv({ width, height });
  const saved = [];
  const trigger = dom.element("button", "icon-button sidebar-type-filter");
  trigger.id = "sidebar-type-filter";
  trigger.rect = { left: 100, top: 100, right: 132, bottom: 132, width: 32, height: 32 };
  dom.document.body.append(trigger);

  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · A", ready: true, legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · B", ready: true },
    { id: "claude:wsl:off", backend: "claude", label: "Claude · 未开启", ready: true },
  ];

  let filtersMod = null;
  let themeMod = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      matchMedia: dom.window.matchMedia,
      localStorage: storage(),
    },
    mocks: {
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/notice.js": { notice: noop },
      "core/actions.js": createActionsMock({
        renderSidebar: () => filtersMod?.renderSessionFilter(),
        saveSharedSettings(patch) {
          if (themeMod) Object.assign(themeMod.appearance, patch);
          saved.push(JSON.parse(JSON.stringify(patch)));
          filtersMod?.renderSessionFilter();
          return Promise.resolve();
        },
      }),
      "features/sidebar/list-state.js": {
        projectVisibleThreadCounts: new Map(),
        setRecentLimit: noop,
      },
      "core/state.js": createStateMock({ session: null, sidebar: null }),
      "features/composer/creation-state.js": { creationInstanceId: "codex:local", creationBackend: "codex" },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [popupMod, instMod, tMod, fMod] = await Promise.all([
    loader.importModule("ui/popup.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/sidebar/filters.js"),
  ]);
  themeMod = tMod;
  filtersMod = fMod;

  instMod.setSessionInstances(instances);
  tMod.appearance.sessionFilter = filter;
  tMod.appearance.sessionInstances = Object.fromEntries(
    instances.map(instance => [instance.id, enabled.includes(instance.id)])
  );
  fMod.renderSessionFilter();
  trigger.onclick = () => popupMod.togglePopup(trigger);
  registerCleanup(() => popupMod.closePopup(false, { immediate: true }));

  const options = () => popupMod.activePopup?.list.querySelectorAll("button") || [];
  const find = value => options().find(node => node.dataset.value === value);

  return {
    dom,
    trigger,
    instances,
    saved,
    popupMod,
    filtersMod: fMod,
    element: dom.element,
    options,
    find,
    open: () => trigger.onclick(),
    click(value) {
      const node = find(value);
      assert.ok(node, `菜单缺少 ${value}`);
      node.focus();
      node.click();
    },
    checked: () => options().filter(node => node.getAttribute("aria-checked") === "true").map(node => node.dataset.value),
  };
}

// ============================================================================
// 测试用例 T1 ~ T42（标题与顺序与 HEAD 100% 逐字一致）
// ============================================================================

test("会话菜单锚点隐藏、移除、禁用或移出视口时，即使 PC 固定显示也会清理", async () => {
  for (const invalidate of [
    h => { h.trigger.hidden = true; },
    h => { h.trigger.isConnected = false; },
    h => { h.trigger.disabled = true; },
    h => h.move({ left: 0, top: 0, width: 0, height: 0 }),
    h => h.move({ left: -40 }),
    h => h.move({ top: 800 }),
  ]) {
    const h = await sessionMenuHarness();
    await h.menu.open({ focus: false });
    assert.equal(h.menu.isOpen(), true);
    invalidate(h);
    h.frame();
    assert.equal(h.menu.isOpen(), false);
    assert.equal(h.getLayer().hidden, true);
    assert.equal(h.trigger.getAttribute("aria-expanded"), "false");
    assert.equal(h.frames.size, 0, "失去锚点后不能留下重试帧");
    h.menu.dispose();
  }
});


test("关联整页覆盖原菜单，入口不可见时不隐藏或重定位，返回后保留阅读位置", async () => {
  const h = await sessionMenuHarness({ width: 390, height: 844 });
  await h.menu.open({ focus: false });
  const menuEl = h.getMenuEl();
  const layer = h.getLayer();
  menuEl.scrollTop = 86;
  const initialWrites = h.writes.length;
  h.menu.setCovered(true);
  assert.equal(h.menu.isOpen(), true);
  assert.equal(layer.hidden, false, "原菜单节点仍在主会话层显示，由详情页覆盖");
  assert.equal(layer.inert, true, "下层菜单不得接收点击或键盘焦点");
  assert.equal(h.frames.size, 0, "覆盖期间停止跟踪子页的入口和动画");
  h.trigger.hidden = true;
  h.move({ left: 0, top: 0, width: 0, height: 0 });
  h.menu.reposition();
  h.visibility(true);
  h.visibility(false);
  assert.equal(h.menu.isOpen(), true);
  assert.equal(layer.hidden, false);
  assert.equal(h.writes.length, initialWrites);
  assert.equal(h.frames.size, 0);
  h.trigger.hidden = false;
  h.move({ left: 328, top: 20, width: 32, height: 32 });
  h.menu.setCovered(false);
  assert.equal(layer.inert, false);
  assert.equal(menuEl.style.left, "124.5px");
  assert.equal(menuEl.scrollTop, 86);
  assert.equal(h.frames.size, 1);
  h.menu.close(false, true);
  h.menu.setCovered(true);
  h.menu.setCovered(false);
  assert.equal(h.menu.isOpen(), false, "原来关闭的菜单不因子页返回而打开");
  assert.equal(layer.hidden, true);
});


test("菜单被覆盖时保留父会话归属并暂停读取，授权变化仍立即清理", async () => {
  const parentData = {
    ok: true,
    threadId: "parent",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    sideThreads: [{ id: "side-1", title: "侧边 1" }],
  };
  let readCount = 0;
  const h = await sessionMenuHarness({
    initialContext: {
      deviceId: "dev-1",
      cacheScope: "auth",
      threadId: "parent",
      connected: true,
      subagentsEnabled: true,
      sideThreadsEnabled: true,
    },
    load: async threadId => {
      readCount++;
      assert.equal(threadId, "parent", "被覆盖时不能发起子页或父菜单补读");
      return parentData;
    },
  });
  await h.menu.open({ focus: false });
  assert.equal(readCount, 1);
  const menuEl = h.getMenuEl();
  menuEl.scrollTop = 86;
  const sideBtnBefore = menuEl.querySelector('[data-menu-key="side:side-1"]');
  assert.ok(sideBtnBefore);

  h.menu.setCovered(true);
  h.setContext(prev => ({ ...prev, threadId: "child" }));
  h.menu.updateContext();
  const refreshed = await h.menu.refresh({ background: true });
  assert.equal(refreshed.threadId, "parent");
  assert.equal(readCount, 1, "被覆盖时不能发起补读");
  assert.equal(menuEl.querySelector('[data-menu-key="side:side-1"]'), sideBtnBefore, "不能用子页内容重绘父菜单");

  h.setContext(prev => ({ ...prev, cacheScope: "other-auth" }));
  h.menu.updateContext();
  assert.equal(h.menu.isOpen(), false);
  assert.equal(h.getLayer().hidden, true);
  assert.equal(menuEl.children.length, 0);
  assert.equal(h.menu.getSubagentsSnapshot("parent"), null);
});


test("首次打开时锚点不可见，不会在定位清理后重新显示弹层", async () => {
  const h = await sessionMenuHarness({ forbidInterval: true });
  h.trigger.hidden = true;
  await h.menu.open();
  assert.equal(h.menu.isOpen(), false);
  assert.equal(h.getLayer().hidden, true);
  assert.equal(h.trigger.getAttribute("aria-expanded"), "false");
  assert.equal(h.frames.size, 0);
});


test("侧边会话操作子菜单随所属菜单行移动，保留右键位置的行内偏移", async () => {
  const h = await sessionMenuHarness({
    load: async threadId => ({
      ok: true,
      threadId,
      subagents: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      sideThreads: [{ id: "side", title: "侧边任务" }],
    }),
  });
  await h.menu.open({ focus: false });
  const menuEl = h.getMenuEl();
  const actionMenu = h.getActionMenuEl();
  actionMenu.rect = () => ({ width: 180, height: 40, left: 0, top: 0, right: 180, bottom: 40 });
  const row = menuEl.querySelector('[data-menu-key="side:side"]');
  assert.ok(row);
  row.rect = () => {
    const left = parseFloat(menuEl.style.left) + 16;
    const top = parseFloat(menuEl.style.top) + 240;
    return { left, top, right: left + 268, bottom: top + 32, width: 268, height: 32 };
  };
  const original = row.getBoundingClientRect();
  row.dispatchEvent({
    type: "contextmenu",
    clientX: original.left + 12,
    clientY: original.top + 8,
    button: 2,
    pointerType: "mouse",
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(actionMenu.hidden, false);
  assert.equal(actionMenu.style.left, "916px");
  assert.equal(actionMenu.style.top, "324px");
  h.moveConversation({ width: 700 });
  h.moveHeader({ top: 10 });
  h.frame();
  assert.equal(actionMenu.style.left, "696px");
  assert.equal(actionMenu.style.top, "334px");
  h.menu.close(false, true);
  assert.equal(actionMenu.hidden, true);
});


test("侧边重命名入口把目标侧边交给共享弹窗，不因当前主会话不同而改名其他会话", async () => {
  const opened = [];
  const item = { id: "target-side", title: "原侧边名称" };
  const h = await sessionMenuHarness({
    renameSideThread: target => opened.push(target),
    load: async threadId => ({
      ok: true,
      threadId,
      subagents: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      sideThreads: [item],
    }),
  });
  await h.menu.open({ focus: false });
  const menuEl = h.getMenuEl();
  const actionMenu = h.getActionMenuEl();
  actionMenu.rect = () => ({ width: 180, height: 40, left: 0, top: 0, right: 180, bottom: 40 });
  const row = menuEl.querySelector('[data-menu-key="side:target-side"]');
  assert.ok(row);
  row.rect = () => ({ left: 900, top: 200, right: 1050, bottom: 232, width: 150, height: 32 });

  const openContext = () => {
    row.dispatchEvent({
      type: "keydown",
      key: "ContextMenu",
      preventDefault() {},
      stopPropagation() {},
    });
  };
  const renameAction = actionMenu.querySelectorAll("button")[0];
  assert.equal(renameAction.getAttribute("aria-label"), "重命名");

  openContext();
  assert.equal(h.dom.document.activeElement, renameAction);
  renameAction.dispatchEvent({ type: "click", detail: 0, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, [item]);
  assert.equal(actionMenu.hidden, true);

  for (const reject of [
    () => { renameAction.disabled = true; },
    () => { h.setContext(prev => ({ ...prev, threadId: "other-main" })); },
    () => { h.setContext(prev => ({ ...prev, readOnly: true })); },
  ]) {
    h.setContext({
      deviceId: "dev-1",
      cacheScope: "auth",
      threadId: "parent",
      connected: true,
      readOnly: false,
      subagentsEnabled: true,
      sideThreadsEnabled: true,
    });
    renameAction.disabled = false;
    openContext();
    reject();
    renameAction.dispatchEvent({ type: "click", detail: 0, preventDefault() {}, stopPropagation() {} });
    assert.equal(opened.length, 1, "禁用、授权切换或只读后不能打开写入弹窗");
  }
});


test("三个 Claude 与两个 Codex 实例独立迁移、启用和筛选，新类型沿用同一逻辑", async () => {
  const loader = createHarnessModuleLoader({
    globals: {
      localStorage: storage(),
      matchMedia: () => ({ matches: false }),
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: noop, button: noop },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, renderPopup: noop },
      "core/actions.js": createActionsMock({ renderSidebar: noop, saveSharedSettings: asyncNoop }),
      "core/state.js": createStateMock({ session: null, sidebar: null }),
      "features/composer/creation-state.js": { creationInstanceId: "codex:local", creationBackend: "codex" },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map(), setRecentLimit: noop },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [instMod, filterMod, themeMod] = await Promise.all([
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/sidebar/filters.js"),
    loader.importModule("features/appearance/theme.js"),
  ]);

  const instances = [
    { id: "codex:local", backend: "codex", ready: true, legacyDefault: true },
    { id: "codex:wsl:3", backend: "codex", ready: false },
    { id: "claude:local", backend: "claude", ready: false },
    { id: "claude:wsl:1", backend: "claude", ready: true, legacyDefault: true },
    { id: "claude:wsl:2", backend: "claude", ready: true },
  ].map(instance => ({ ...instance, label: instance.id }));
  const preferences = { sessionTypes: { codex: true, claude: true }, sessionFilter: "all" };
  instMod.setSessionInstances(instances);
  themeMod.setAppearance(preferences);

  assert.equal(instMod.migrateSessionInstances(preferences, instances), true);
  assert.deepEqual(
    Object.entries(preferences.sessionInstances).filter(([, enabled]) => enabled).map(([id]) => id),
    ["codex:local", "claude:wsl:1"],
  );
  preferences.sessionInstances["claude:wsl:1"] = false;
  preferences.sessionInstances["claude:wsl:2"] = true;
  preferences.sessionInstances["claude:local"] = true;
  assert.equal(instMod.migrateSessionInstances(preferences, instances), false);
  assert.equal(filterMod.sessionTypeVisible({ backend: "claude", instanceId: "claude:wsl:1" }), false);
  assert.equal(filterMod.sessionTypeVisible({ backend: "claude", instanceId: "claude:wsl:2" }), true);
  assert.deepEqual(Array.from(instMod.newChatBackendOptions(), option => option.value), ["codex:local", "claude:wsl:2"]);
  instances.push({ id: "future:wsl:4", backend: "future", ready: true, label: "Future · WSL4" });
  preferences.sessionInstances["future:wsl:4"] = true;
  assert.equal(instMod.newChatBackendOptions().at(-1).value, "future:wsl:4");
  assert.equal(filterMod.sessionTypeVisible({ backend: "future", instanceId: "future:wsl:4" }), true);
  preferences.sessionFilter = "claude";
  assert.equal(filterMod.sessionTypeVisible({ backend: "future", instanceId: "future:wsl:4" }), false);
  // 仅使用内存选项验证：环境名称不改变实例开关、列表和新建入口的规则。
  instances.push({
    id: "claude:wsl:third",
    backend: "claude",
    ready: true,
    label: "Claude · WSL · claude-us",
    distribution: "claude-us",
  });
  preferences.sessionInstances["claude:wsl:third"] = true;
  assert.equal(instMod.enabledInstanceIds().includes("claude:wsl:third"), true);
  assert.equal(instMod.newChatBackendOptions().some(option => option.value === "claude:wsl:third"), true);
  for (const id of Object.keys(preferences.sessionInstances)) preferences.sessionInstances[id] = false;
  assert.equal(instMod.newChatBackendOptions().length, 0, "允许所有实例关闭，不暗中重新启用默认实例");
});


test("实例偏好重新打开后保留全部关闭，新建草稿全局统一且模型上下文不跨 WSL 实例", async () => {
  const disk = storage();
  const dom = createDomEnv();
  const mainPane = {
    state: { creating: true, threadId: null, thread: null, turns: new Map() },
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      location: dom.window.location,
      localStorage: disk,
      matchMedia: dom.window.matchMedia,
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: noop, button: noop },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
      "core/stores.js": {
        recoveryStore: { get: async () => null, put: asyncNoop, delete: asyncNoop },
        transcriptCache: { get: async () => null, put: asyncNoop, delete: asyncNoop },
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop, delete: asyncNoop },
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: () => "",
        sameSkills: () => true,
        serializeComposerPromptParts: () => [],
        syncSelectedSkillsFromPrompt: noop,
      },
      "features/goal/state.js": { goalComposerAction: () => false, setSelectedGoal: noop },
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, paneReg, themeMod, instMod, creationMod, draftsMod, modelCatalogMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/model-catalog.js"),
  ]);

  paneReg.registerMainConversationPane(mainPane);
  stateMod.setSession({ claudeInstanceId: "claude:wsl:1" });
  creationMod.assignCreationBackend("claude");
  creationMod.setCreationInstanceId("claude:wsl:1");

  disk.setItem("elves-web-appearance", JSON.stringify({ sessionInstances: {}, sessionTypes: { codex: true, claude: true } }));
  themeMod.setAppearance({ ...themeMod.readAppearance(), ...themeMod.legacySharedAppearance() });

  assert.equal(instMod.sessionInstanceEnabled("codex:local"), false);
  assert.equal(instMod.newChatBackendOptions().length, 0);
  const a = draftsMod.newDraftKey("project", "claude", "claude:wsl:1");
  const b = draftsMod.newDraftKey("project", "claude", "claude:wsl:2");
  assert.equal(a, "$new");
  assert.equal(b, "$new", "对齐 Codex App：新建会话采用全局单一草稿槽位");
  assert.equal(draftsMod.newDraftKey("other-project", "codex", "codex:local"), "$new");
  const modelsA = modelCatalogMod.modelContextKey();
  creationMod.setCreationInstanceId("claude:wsl:2");
  assert.notEqual(modelCatalogMod.modelContextKey(), modelsA);
  assert.equal(modelCatalogMod.modelContext().instanceId, "claude:wsl:2");
});


test("设置强制切换新建类型时共用单一草稿保留文字图片，并清理跨后端 Skill 与旧模型目标", async () => {
  const selector = { value: "codex" };
  const saved = new Map();
  const initial = {
    text: "继续这项工作",
    attachments: [{ name: "proof.png" }],
    skills: [{ name: "codex-skill", path: "/skill" }],
    goalMode: "goal-id",
  };
  let current = structuredClone(initial);
  let selectedSkills = [...initial.skills];
  let selectedGoal = initial.goalMode;
  let selectedModel = "codex-model";
  let selectedEffort = "xhigh";

  const mainPane = {
    refs: { backendSelect: selector },
    state: { creating: true, threadId: null, thread: null, bindingEpoch: 2, bindingToken: "sel-old", turns: new Map() },
    composer: {
      state: {
        get selectedSkills() { return selectedSkills; },
        get selectedGoal() { return selectedGoal; },
        get selectedModel() { return selectedModel; },
        get selectedEffort() { return selectedEffort; },
        modelChoiceVersion: 0,
      },
    },
    bumpBinding() { this.state.bindingEpoch += 1; this.state.bindingToken = "new-selection"; },
  };

  let draftsModRef = null;
  const loader = createHarnessModuleLoader({
    globals: {
      localStorage: storage(),
      matchMedia: () => ({ matches: false }),
      EventSource: { OPEN: 1 },
    },
    mocks: {
      "ui/dom.js": { $: id => (id === "#new-chat-backend" ? selector : null), element: noop, button: noop },
      "ui/popup.js": createPopupMock(),
      "ui/select.js": { setSelectOptions: (node, options, value) => { node.value = value; node.selectOptions = options; } },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "core/actions.js": createActionsMock({ closeComposerMenus: noop, renderApprovals: noop, renderMessages: noop, updateComposer: noop }),
      "features/composer/draft-restore.js": {
        restoreDraft: key => {
          current = structuredClone(saved.get(key) || { text: "", attachments: [], skills: [], goalMode: null });
        },
      },
      "features/composer/drafts.js": {
        draftKey: () => "$new",
        inputDraftEmpty: draft => !draft?.text && !draft?.skills?.length && !draft?.attachments?.length && !draft?.goalMode,
        snapshotDraft: () => structuredClone(current),
        rememberDraft: () => saved.set("$new", structuredClone(current)),
        storeDraft: (key, value) => saved.set(key, structuredClone(value)),
        deleteDraft: key => saved.delete(key),
      },
      "features/composer/new-chat-settings.js": { refreshNewChatBranch: noop },
      "features/composer/prompt-editor.js": { getPromptPmView: () => null },
      "features/composer/options-state.js": {
        draftPermissionBackends: new Map(),
        draftPermissionChoices: new Map(),
        setModelChoiceVersion: v => { mainPane.composer.state.modelChoiceVersion = v; },
        setRemoteFastState: noop,
        setSelectedDraftFast: noop,
        setSelectedEffort: v => { selectedEffort = v; return v; },
        setSelectedModel: v => { selectedModel = v; return v; },
      },
      "features/composer/skill-catalog.js": {
        globalSkillChoices: [],
        setAppliedGlobalSkills: noop,
        setAppliedSkillCatalog: noop,
        setMessageSkillLoadScope: noop,
        setSelectedSkills: v => { selectedSkills = v; },
        setSkillChoices: noop,
        setSkillLoadVersion: noop,
        setSkillLoading: noop,
        setSkillRenderVersion: noop,
        setSkillScope: noop,
        skillLoadVersion: 0,
        skillRenderVersion: 0,
      },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: noop, scheduleCatalogRefresh: noop },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "features/goal/state.js": { setSelectedGoal: v => { selectedGoal = v; } },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/connection-state.js": { stream: null },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, themeMod, instMod, creationMod, newChatMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/new-chat.js"),
  ]);
  paneReg.registerMainConversationPane(mainPane);
  instMod.setSessionInstances([
    { id: "codex:local", backend: "codex", label: "Codex · 本机", ready: true, legacyDefault: true },
    { id: "claude:wsl:test", backend: "claude", label: "Claude · WSL · test", ready: true, legacyDefault: true },
  ]);
  themeMod.setAppearance({ sessionTypes: { codex: false, claude: true } });
  creationMod.assignCreationBackend("codex");
  creationMod.setCreationInstanceId("codex:local");
  creationMod.setCreationProject("original-project");

  newChatMod.setCreationBackend("claude");
  assert.equal(creationMod.creationProject, "original-project");
  assert.equal(creationMod.creationBackend, "claude");
  assert.equal(selector.value, "claude:wsl:test");
  assert.equal(mainPane.state.bindingEpoch, 3);
  assert.equal(selectedModel, "");
  assert.equal(selectedEffort, "");
  assert.equal(selectedGoal, null);
  assert.equal(selectedSkills.length, 0);
  assert.deepEqual(current, { ...initial, skills: [], goalMode: null });
  assert.deepEqual(saved.get("$new"), { ...initial, skills: [], goalMode: null }, "跨后端切换原位更新单一 $new 草稿");
  mainPane.state.creating = false;
  newChatMod.setCreationBackend("codex");
  assert.equal(creationMod.creationBackend, "claude", "已创建会话不能通过此入口切换类型");
  void draftsModRef;
});


test("新建会话在 Codex、Claude 与 Antigravity 间双向切换共用单一草稿保留文字图片且不串权限", async () => {
  const dom = createDomEnv();
  const selector = { value: "codex:local" };
  let current = { text: "", attachments: [], skills: [], goalMode: null };

  const mainPane = {
    refs: { backendSelect: selector },
    state: { creating: true, threadId: null, thread: null, bindingEpoch: 1, bindingToken: "sel-1", turns: new Map() },
    composer: {
      draftSnapshot: () => structuredClone(current),
      state: {
        selectedSkills: [],
        selectedFileMentions: [],
        quotedReferences: [],
        selectedGoal: null,
        selectedScheduledAt: null,
        selectedModel: "",
        selectedEffort: "",
        modelChoiceVersion: 0,
      },
    },
    bumpBinding() { this.state.bindingEpoch += 1; this.state.bindingToken = "sel-next"; },
  };

  let draftsMod = null;
  let optStateMod = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      location: dom.window.location,
      localStorage: storage(),
      matchMedia: dom.window.matchMedia,
      EventSource: { OPEN: 1 },
    },
    mocks: {
      "ui/dom.js": { $: id => (id === "#new-chat-backend" ? selector : null), element: noop, button: noop },
      "ui/popup.js": createPopupMock(),
      "ui/select.js": { setSelectOptions: (node, options, value) => { node.value = value; node.selectOptions = options; } },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "core/actions.js": createActionsMock({ closeComposerMenus: noop, renderApprovals: noop, renderMessages: noop, updateComposer: noop }),
      "core/stores.js": { recoveryStore: { put: asyncNoop, delete: asyncNoop } },
      "features/composer/draft-restore.js": {
        restoreDraft: key => {
          current = {
            text: draftsMod.drafts.get(key) || "",
            attachments: structuredClone(draftsMod.attachmentDrafts.get(key) || []),
            skills: structuredClone(draftsMod.skillDrafts.get(key) || []),
            goalMode: draftsMod.goalDrafts.get(key) || null,
            ...(optStateMod.draftPermissionChoices.has(key)
              ? { permissionMode: optStateMod.draftPermissionChoices.get(key) }
              : {}),
          };
        },
      },
      "features/composer/new-chat-settings.js": { refreshNewChatBranch: noop },
      "features/composer/prompt-editor.js": {
        getPromptPmView: () => null,
        sameSkills: () => true,
        serializeComposerPromptParts: () => [],
        syncSelectedSkillsFromPrompt: noop,
      },
      "features/composer/skill-catalog.js": {
        globalSkillChoices: [],
        setAppliedGlobalSkills: noop,
        setAppliedSkillCatalog: noop,
        setMessageSkillLoadScope: noop,
        setSelectedSkills: noop,
        setSkillChoices: noop,
        setSkillLoadVersion: noop,
        setSkillLoading: noop,
        setSkillRenderVersion: noop,
        setSkillScope: noop,
        skillLoadVersion: 0,
        skillRenderVersion: 0,
      },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: noop, scheduleCatalogRefresh: noop },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "features/goal/state.js": { goalComposerAction: () => false, setSelectedGoal: noop },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        queuedEdits: new Map(),
        sanitizeQueuedEdit: v => v,
      },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/connection-state.js": {
        stream: null,
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop,
        recordRuntimeDiagnostic: noop,
      },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null, threadEphemeralState: () => false },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, themeMod, instMod, creationMod, dMod, oMod, newChatMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/new-chat.js"),
  ]);
  draftsMod = dMod;
  optStateMod = oMod;
  paneReg.registerMainConversationPane(mainPane);
  instMod.setSessionInstances([
    { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
    { id: "claude:wsl:us", backend: "claude", label: "Claude · claude-us", ready: true, legacyDefault: true },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, legacyDefault: false },
  ]);
  themeMod.setAppearance({
    sessionInstances: { "codex:local": true, "claude:wsl:us": true, "antigravity:local": true },
  });
  creationMod.assignCreationBackend("codex");
  creationMod.setCreationInstanceId("codex:local");
  creationMod.setCreationProject("proj-a");

  // 1) 空态切实例后不留下空草稿记录
  newChatMod.setCreationBackend("claude:wsl:us");
  assert.equal(dMod.drafts.has("$new"), false);
  newChatMod.setCreationBackend("codex:local");
  // 2) Codex 输入文字 + staged-image + Codex 权限 full-access -> 切到 Claude
  current = {
    text: "请分析截图",
    attachments: [{
      kind: "staged-image",
      name: "a.png",
      mime: "image/png",
      size: 120,
      staged: { id: "00000000-0000-4000-8000-000000000099", index: 0, entries: 1 },
    }],
    skills: [{ name: "s", path: "/s" }],
    goalMode: "g",
    permissionMode: "full-access",
  };
  newChatMod.setCreationBackend("claude:wsl:us");
  assert.equal(creationMod.creationBackend, "claude");
  assert.equal(current.text, "请分析截图");
  assert.equal(current.attachments.length, 1);
  assert.equal(current.permissionMode, undefined, "Codex 专属权限不得带入 Claude");
  assert.equal(oMod.draftPermissionChoices.has("$new"), false);
  // 3) Claude 转为 inline 图片并设置 Claude 专属 bypassPermissions -> 切回 Codex
  current = {
    text: "切回 Codex 发送",
    attachments: [{ kind: "inline", name: "a.png", mime: "image/png", size: 120, dataUrl: "data:image/png;base64,AAAA" }],
    skills: [],
    goalMode: null,
    permissionMode: "bypassPermissions",
  };
  newChatMod.setCreationBackend("codex:local");
  assert.equal(creationMod.creationBackend, "codex");
  assert.equal(current.text, "切回 Codex 发送");
  assert.equal(current.attachments[0].kind, "inline");
  assert.equal(current.permissionMode, undefined, "Claude 专属权限 bypassPermissions 不得带入 Codex");
  assert.equal(oMod.draftPermissionChoices.has("$new"), false);
  // 4) 从 Codex 切到 Antigravity 同样保留文字和附件且隔离权限
  newChatMod.setCreationBackend("antigravity:local");
  assert.equal(creationMod.creationBackend, "antigravity");
  assert.equal(current.text, "切回 Codex 发送");
  assert.equal(current.attachments[0].kind, "inline");
  assert.equal(oMod.draftPermissionChoices.has("$new"), false);
});


test("新建会话切换项目或清空项目时保留全局单一草稿内容、附件与模型选择", async () => {
  const projectSelect = { value: "proj-b", closest: () => null };
  let restored = 0;
  let remembered = 0;
  let refreshedDisplays = 0;
  let bumpArgs = null;
  let selectedModel = "gpt-5.4";
  let selectedEffort = "high";
  let modelChoiceVersion = 5;

  const mainPane = {
    refs: { projectSelect, prompt: {} },
    state: { creating: true, threadId: null, thread: null, bindingEpoch: 1, bindingToken: "sel-a", turns: new Map() },
    composer: {
      state: {
        get selectedModel() { return selectedModel; },
        get selectedEffort() { return selectedEffort; },
        get modelChoiceVersion() { return modelChoiceVersion; },
      },
    },
    bumpBinding: args => { bumpArgs = args; },
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null },
      "ui/popup.js": { closePopup: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/actions.js": { closeComposerMenus: noop, renderApprovals: noop, renderMessages: noop, updateComposer: noop },
      "features/composer/draft-restore.js": { restoreDraft: () => { restored += 1; } },
      "features/composer/drafts.js": {
        deleteDraft: noop,
        draftKey: () => "$new",
        inputDraftEmpty: () => false,
        rememberDraft: () => { remembered += 1; },
        snapshotDraft: () => ({}),
        storeDraft: noop,
      },
      "features/composer/new-chat-settings.js": { refreshNewChatBranch: noop },
      "features/composer/prompt-editor.js": {
        getPromptPmView: () => ({ refreshFileMentionDisplays: () => { refreshedDisplays += 1; } }),
      },
      "features/composer/options-state.js": {
        draftPermissionBackends: new Map(),
        draftPermissionChoices: new Map(),
        setModelChoiceVersion: v => { modelChoiceVersion = v; },
        setRemoteFastState: noop,
        setSelectedDraftFast: noop,
        setSelectedEffort: v => { selectedEffort = v; return v; },
        setSelectedModel: v => { selectedModel = v; return v; },
      },
      "features/composer/skill-catalog.js": {
        globalSkillChoices: [],
        setAppliedGlobalSkills: noop,
        setAppliedSkillCatalog: noop,
        setMessageSkillLoadScope: noop,
        setSelectedSkills: noop,
        setSkillChoices: noop,
        setSkillLoadVersion: noop,
        setSkillLoading: noop,
        setSkillRenderVersion: noop,
        setSkillScope: noop,
        skillLoadVersion: 0,
        skillRenderVersion: 0,
      },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: noop, scheduleCatalogRefresh: noop },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "features/goal/state.js": { setSelectedGoal: noop },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/capabilities.js": {
        backendAvailable: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
      },
      "features/session/connection-state.js": { stream: null },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        creationLocationText: () => "",
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => true,
      },
      "features/shell-state.js": { sessionTools: { updateContext: noop } },
      "diagnostics.js": { recordDiagnostic: noop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, creationMod, newChatMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/new-chat.js"),
  ]);
  paneReg.registerMainConversationPane(mainPane);
  creationMod.assignCreationBackend("codex");
  creationMod.setCreationInstanceId("codex:local");
  creationMod.setCreationProject("proj-a");

  newChatMod.changeCreationProject();
  assert.equal(creationMod.creationProject, "proj-b");
  assert.equal(remembered, 1);
  assert.equal(restored, 0, "切项目不得用空草稿覆盖当前编辑区");
  assert.equal(refreshedDisplays, 1, "切项目应同步刷新编辑区跨项目文件提及芯片的项目提示");
  assert.deepEqual({ ...bumpArgs }, { resetToken: true, expectDraftRestore: false });
  assert.equal(selectedModel, "gpt-5.4", "切项目保留当前模型选择");
  assert.equal(selectedEffort, "high", "切项目保留当前思考深度");
  assert.equal(modelChoiceVersion, 5, "切项目保留模型版本不重置");
});


async function createSessionComposerImageHarness({
  creating = false,
  selectedId = null,
  thread = null,
  backend = "claude",
  instanceId = "claude:wsl:test",
  sessionCapabilities = {},
  editingQueued = null,
  imagesPayload = () => [],
  converting = () => false,
  conversionNote = () => "",
  canInline = () => false,
} = {}) {
  const dom = createDomEnv();
  const inlineCalls = [];
  const host = dom.element("div");
  dom.document.body.append(host);
  const mainPane = {
    id: "main-img-test",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    root: host,
    backend,
    capabilities: { semanticIds: true, queuedEdit: true, allowCreating: true },
    get threadId() { return selectedId; },
    get creating() { return this.state.creating; },
    isActiveThread: () => false,
    syncTabState: noop,
    sendMessage: asyncNoop,
    stopGeneration: asyncNoop,
    updateScrollControl: noop,
    state: {
      creating,
      threadId: selectedId,
      thread,
      bindingEpoch: 1,
      bindingToken: "sel-img",
      turns: new Map(),
    },
  };

  let currentImagesPayload = imagesPayload;
  let currentConverting = converting;
  let currentConversionNote = conversionNote;
  let currentCanInline = canInline;
  let currentEditingQueued = editingQueued;
  let currentSession = { device: { id: "dev-img" }, capabilities: { ...sessionCapabilities } };
  let currentThread = thread;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      matchMedia: dom.window.matchMedia,
      Element: dom.MockElement,
    },
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 10000,
        createComposerAttachmentsController: () => ({
          root: dom.element("div"),
          listNode: dom.element("div"),
          isLoading: () => false,
          hasItems: () => currentImagesPayload().length > 0,
          hasAttachments: () => currentImagesPayload().length > 0,
          snapshot: () => currentImagesPayload(),
          imagesPayload: () => currentImagesPayload(),
          localInputsPayload: () => [],
          isConvertingStagedImages: () => currentConverting(),
          stagedImageConversionNote: () => currentConversionNote(),
          canInlineStagedImages: () => currentCanInline(),
          inlineStagedImages: async opts => { inlineCalls.push(opts); },
          pasteFromContextMenu: async () => null,
          handleLocalPasteShortcut: noop,
          handleLocalPaste: () => false,
          handleImagePaste: () => false,
          shouldFoldPastedText: () => false,
          foldPastedTextToAttachment: async () => false,
          setDisabled: noop,
          clear: noop,
          dispose: noop,
        }),
      },
      "background-tasks.js": { normalizeBackgroundTasks: () => [] },
      "channels.js": { prepareRemoteTunnelAccess: noop },
      "display-labels.js": { formatReasoningEffortLabel: v => v || "" },
      "platform.js": createPlatformMock(),
      "session-files.js": { createWorkspaceBranch: () => dom.element("span") },
      "core/actions.js": createActionsMock({ loadModels: async () => [] }),
      "core/overlay-coordinator.js": { registerOverlay: () => noop },
      "ui/button.js": createButtonMock(dom.element),
      "ui/clipboard.js": { copyRichContent: asyncNoop, copyText: asyncNoop },
      "ui/icons.js": {
        icon: name => dom.element("span", "ui-icon", name),
        promptOptimizationIcon: () => dom.element("span", "ui-icon", "sparkle"),
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop },
      "ui/select.js": { selectControl: () => dom.element("button"), setSelectValue: noop },
      "ui/tooltip.js": { composerTooltips: { update: noop }, installComposerTooltips: noop, setComposerTooltips: noop },
      "features/approval-deck.js": {
        cancelQuestionAutoAdvance: noop,
        closeApprovalDeckOverlays: noop,
        expandComposerForApprovalEditing: noop,
        getApprovalPanelMode: () => "hidden",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: noop,
        setApprovalPanelMode: noop,
      },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionQueueSendReason: () => "",
        currentCompaction: () => ({ state: "idle" }),
      },
      "features/conversation/receipt-context.js": {
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
      },
      "features/conversation/session-model.js": {
        isSessionMissing: () => false,
        resolveSessionComposerMode: () => ({ mode: "idle" }),
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => false,
        goalComposerPlaceholder: () => "",
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/media-state.js": { openImagePreview: noop },
      "features/messages/message-edit.js": { editingMessage: null, queuedEditSubmittingAction: () => "" },
      "features/queue/queued-edit.js": {
        maybeEditLastQueuedMessageFromKeydown: () => false,
        undoQueuedMessageEdit: noop,
      },
      "features/queue/state.js": {
        get editingQueuedMessage() { return currentEditingQueued; },
        getPaneEditingQueuedMessage: () => currentEditingQueued,
        setPaneEditingQueuedMessage: noop,
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCommandSupported: () => false,
      },
      "features/session/connection-state.js": { recordRuntimeDiagnostic: noop, stream: null },
      "features/session/instances.js": {
        activeInstanceId: () => instanceId,
        conversationInstanceId: () => instanceId,
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/related-state.js": {
        relatedNavigationOwner: "own",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        syncRelatedMenuCapabilities: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/related.js": { sideThreadExpired: () => false },
      "features/session/thread-cache.js": { currentThreadDisplay: () => currentThread },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ sync: noop, reset: noop, fit: noop, dispose: noop }) },
      "features/composer/composer.js": { mountComposerScroll: () => ({ dispose: noop }), syncComposerMetrics: noop },
      "features/composer/composer-rules.js": {
        formatSendShortcutLabels: () => ({ send: "Enter", newline: "Shift+Enter" }),
        isAppleTouchShortcutPlatform: () => false,
        isOpenableSkillPath: () => false,
        isSideThreadExpired: () => false,
        isThreadOwnedElsewhere: () => false,
        isTouchOnlyShortcutEnvironment: () => false,
        normalizeSendShortcut: v => v || "enter",
        normalizeSkillFilePath: v => v,
        parsePastedCodexSkills: () => null,
        parsePastedInlineMentionsFromHtml: () => null,
        resolveEffectiveSessionSendMode: () => ({ shortcut: "enter", restricted: false }),
        resolveSendShortcutAction: () => null,
        resolveTypedGoalPrefix: () => null,
        supportsSessionGoalComposer: () => false,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { settings: {} },
        subscribeSharedSettings: () => noop,
      },
      "features/composer/creation-state.js": { creationBackend: backend, creationInstanceId: instanceId, creationProject: "" },
      "features/composer/drafts.js": { newDraftKey: () => "$new" },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 20,
        normalizeFileMentionPath: v => v,
        parseFileMentionPath: () => null,
      },
      "features/composer/metrics.js": {
        mountContextUsageFor: () => ({ update: noop, close: noop, dispose: noop }),
        resetComposerMetrics: noop,
        updateContextUsageFor: noop,
      },
      "features/composer/model-catalog.js": {
        claudePendingSetting: () => null,
        modelForId: () => null,
        readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, retryAt: 0, error: "", promise: null }),
      },
      "features/composer/model-choice.js": { currentEffort: () => "", currentModelId: () => "" },
      "features/composer/new-chat.js": { changeCreationBackend: noop, changeCreationProject: noop },
      "features/composer/options-state.js": {
        defaultModelEffort: () => "",
        modelDefaults: {},
        modelLoadError: "",
        models: [],
        modelsLoadedAt: 1,
        modelsPromise: null,
      },
      "features/composer/permissions.js": { changeComposerPermissions: asyncNoop, loadInstancePermissionCatalog: asyncNoop },
      "features/composer/prompt-edit-history.js": { configurePromptEditor: noop },
      "features/composer/prompt-editor.js": {
        blurPromptForApproval: noop,
        composerPrompt: () => "",
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: noop,
        insertPmInlineQuoteAtCaret: noop,
        pastePmCodexSkills: () => false,
        pastePmInlineMentions: () => false,
        promptPlainText: () => "",
        promptSelection: () => ({ start: 0, end: 0 }),
        removePmInlineQuoteById: noop,
        resizeEditorInput: noop,
        resolvePromptSelectionRange: () => ({ start: 0, end: 0 }),
        serializePromptSelectionForClipboard: () => null,
        skillIdentity: () => "",
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
      "features/composer/send-state.js": {
        composerDiagnosticState: "",
        queuedEditHasOriginalImages: () => false,
        sendSyncSatisfied: () => true,
        setComposerDiagnosticState: noop,
      },
      "features/composer/skill-catalog.js": {
        catalogNeedsRefresh: () => false,
        globalSkillChoices: [],
        skillCatalogs: new Map(),
        skillChoices: [],
      },
      "features/composer/warm.js": { warmSessionOnInput: noop },
      "features/quotes/model.js": {
        MAX_INLINE_QUOTES: 10,
        MAX_TOTAL_QUOTE_CHARS: 20000,
        addQuoteToList: list => list,
        isGoalSlashPrompt: () => false,
        isInlineQuoteCandidate: () => false,
        normalizeQuoteInput: v => v,
        totalQuoteChars: () => 0,
      },
      "features/quotes/render.js": { openQuotePreviewPopover: noop, renderComposerQuotesBar: noop },
      "features/quotes/toolbar.js": { syncMobileQuoteDock: noop },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => createAuxControllerMock(),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => createMenuControllerMock(),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => createSendControllerMock(),
      },
      "diagnostics.js": createDiagnosticsMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, paneReg, capsMod, composerMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/composer/session-composer.js"),
  ]);
  stateMod.setSession(currentSession);
  stateMod.setConnected(true);
  paneReg.registerMainConversationPane(mainPane);

  const composer = composerMod.createSessionComposer(mainPane, mainPane.capabilities, {
    mountTarget: host,
    deferInitialUpdate: true,
  });
  registerCleanup(() => composer.dispose?.());

  return {
    composer,
    refs: composer.refs,
    capsMod,
    inlineCalls,
    setImagesPayload(fn) { currentImagesPayload = fn; },
    setConverting(fn) { currentConverting = fn; },
    setConversionNote(fn) { currentConversionNote = fn; },
    setCanInline(fn) { currentCanInline = fn; },
    setSessionCapabilities(caps) {
      currentSession = { ...currentSession, capabilities: { ...caps } };
      stateMod.setSession(currentSession);
    },
    setThread(next) { currentThread = next; mainPane.state.thread = next; },
  };
}


test("Claude 输入区自动适配暂存原图期间不闪现错误提示，适配完成后放行发送", async () => {
  const h = await createSessionComposerImageHarness({
    creating: true,
    backend: "claude",
    instanceId: "claude:wsl:test",
    sessionCapabilities: { claudeSessions: true, desktopCodexImageInput: true },
    imagesPayload: () => [{
      name: "shot.png",
      mime: "image/png",
      size: 128,
      staged: { id: "00000000-0000-4000-8000-000000000020", index: 0, entries: 1 },
    }],
    canInline: () => true,
  });

  h.composer.updateComposer();
  assert.equal(h.refs.attachmentNote.textContent, "正在适配图片以供当前实例发送…");
  assert.equal(h.refs.attachmentNote.hidden, false);
  assert.notEqual(h.composer.state.blockedBy, "images-unsupported");
  assert.equal(h.inlineCalls.length, 1);

  // 转换失败后停止自动适配并标为 unsupportedStagedImages
  h.setCanInline(() => false);
  h.setConversionNote(() => "shot.png：单张图片不能超过 5 MiB。");
  h.composer.updateComposer();
  assert.equal(h.refs.attachmentNote.textContent, "shot.png：单张图片不能超过 5 MiB。");
  assert.equal(h.refs.sendBtn.title, "shot.png：单张图片不能超过 5 MiB。");
  assert.equal(h.composer.state.blockedBy, "images-unsupported");
  assert.equal(h.refs.sendBtn.disabled, true);

  // 转换成功后变为 inline 图片，放行发送
  h.setImagesPayload(() => [{ name: "shot.png", mime: "image/png", size: 128, dataUrl: "data:image/png;base64,AAAA" }]);
  h.setConversionNote(() => "");
  h.composer.updateComposer();
  assert.equal(h.refs.attachmentNote.textContent, "");
  assert.equal(h.refs.attachmentNote.hidden, true);
  assert.equal(h.composer.state.blockedBy, "ready");
  assert.equal(h.refs.sendBtn.disabled, false);
});


test("Claude 队列编辑使用会话图片能力，桌面离线不禁用保存且不借用其他会话能力", async () => {
  const id = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const thread = { id, backend: "claude", capabilities: { queuedImageEditing: true, queueEditRecovery: true } };
  const h = await createSessionComposerImageHarness({
    creating: false,
    selectedId: id,
    thread,
    backend: "claude",
    instanceId: "claude:wsl:test",
    sessionCapabilities: { queuedImageEditing: false, queueEditRecovery: false },
    editingQueued: { state: "editing", imageEditing: true },
    imagesPayload: () => [{ name: "new.png" }],
  });

  h.composer.updateComposer();
  assert.notEqual(h.composer.state.blockedBy, "images-unsupported");
  assert.equal(h.refs.attachmentNote.hidden, true);
  assert.equal(h.capsMod.queueCapability("queueEditRecovery"), true);
  assert.equal(h.capsMod.queueCapability("queueEditRecovery", "claude-11111111-1111-4111-8111-111111111111"), false);

  thread.capabilities.queuedImageEditing = false;
  h.setSessionCapabilities({ queuedImageEditing: true, queueEditRecovery: false });
  h.composer.updateComposer();
  assert.equal(h.composer.state.blockedBy, "images-unsupported", "Codex 的能力不能冒充 Claude 支持");
  assert.match(h.refs.attachmentNote.textContent, /尚不支持编辑队列图片/);
});


test("指令编辑将CRLF规范为textarea文本并恢复原换行，不制造未保存变更", async () => {
  const original = "# 全局指令\r\n中文说明。\r\n";
  const savedPayloads = [];
  const select = selectComponentHarness();
  const { element } = select;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: (id, root) => root?.nodes?.get(id) ?? null, element, button: select.button },
      "ui/icons.js": { icon: name => element("span", "ui-icon", name) },
      "ui/select.js": { setSelectOptions: select.setSelectOptions },
      "ui/dialog.js": { confirmAction: async () => true },
      "core/state.js": { getConnected: () => true, session: { device: { id: "crlf-device" } } },
      "features/session/capabilities.js": { privateInputScope: () => "crlf-device" },
      "features/session/instance-catalog.js": {
        loadSessionInstances: async () => ({
          environments: [{ id: "local", user: "" }],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", user: "" }],
        }),
      },
      "features/api.js": {
        api: async (_path, body) => {
          if (Object.hasOwn(body, "content")) {
            savedPayloads.push(body.content);
            return { content: body.content, revision: "r2", exists: true, path: "/fixture/AGENTS.md" };
          }
          return { content: original, revision: "r1", exists: true, path: "/fixture/AGENTS.md" };
        },
      },
    },
  });
  registerCleanup(() => loader.dispose());
  const { mountRemoteSettings } = await loader.importModule("features/settings/remote-settings.js");
  const nodes = new Map();
  for (const name of ["content", "status", "save", "reload", "path"]) nodes.set(`#instruction-${name}`, element("input"));
  nodes.get("#instruction-status").textContent = "默认说明";
  nodes.set("#instruction-instance", select.selectControl("instruction-instance", "会话实例", [], ""));
  const dialog = { isConnected: true, nodes };
  const settings = mountRemoteSettings(dialog);
  await settings.show("instructions");
  assert.equal(nodes.get("#instruction-content").value, "# 全局指令\n中文说明。\n");
  assert.equal(nodes.get("#instruction-save").disabled, true, "CRLF 规范为 LF 后不制造未保存变更");
  nodes.get("#instruction-content").value = "# 全局指令\n中文说明。\n补充一行\n";
  nodes.get("#instruction-content").oninput();
  assert.equal(nodes.get("#instruction-save").disabled, false);
  await nodes.get("#instruction-save").onclick();
  assert.equal(savedPayloads.at(-1), "# 全局指令\r\n中文说明。\r\n补充一行\r\n");
  settings.dispose();
});


test("统一 Select 的程序同步不触发 change，用户选择只触发一次并拒绝禁用项", () => {
  const h = selectComponentHarness();
  const node = h.selectControl("weight", "界面字重", [
    { value: "400", label: "常规" }, { value: "500", label: "中等" }, { value: "600", label: "半粗", disabled: true },
  ], 400);
  assert.equal(node.value, "400");
  assert.equal(node.children[0].textContent, "常规");
  assert.equal(node.getAttribute("aria-haspopup"), "listbox");
  assert.equal(h.commitSelectValue(node, 500), true);
  assert.equal(node.value, "500");
  assert.equal(node.events.length, 1);
  assert.equal(node.events[0].bubbles, true);
  assert.equal(h.commitSelectValue(node, "500"), false);
  assert.equal(h.commitSelectValue(node, "600"), false);
  assert.equal(h.commitSelectValue(node, "missing"), false);
  h.setSelectValue(node, "400");
  assert.equal(node.events.length, 1);
  node.disabled = true;
  assert.equal(h.commitSelectValue(node, "500"), false);
  assert.equal(node.events.length, 1);
});


test("统一 Select 保留失效目标及空状态，键盘打开不越过禁用或输入法状态", () => {
  const h = selectComponentHarness();
  const node = h.selectControl("environment", "指令环境", [], "");
  assert.equal(node.children[0].textContent, "暂无可用选项");
  h.setSelectOptions(node, [
    { value: "old", label: "原环境（暂不可用）", disabled: true },
    { value: "local", label: "本机" },
  ], "old");
  assert.equal(node.value, "old");
  assert.equal(node.children[0].textContent, "原环境（暂不可用）");
  assert.equal(h.commitSelectValue(node, "old"), false);
  let prevented = 0;
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    node.onkeydown({ key, preventDefault() { ++prevented; } });
  }
  assert.equal(prevented, 4);
  assert.deepEqual(h.opened.map(entry => entry.edge), [null, null, "first", "last"]);
  node.disabled = true;
  node.onkeydown({ key: "Home", preventDefault() { throw new Error("禁用时不能打开"); } });
  node.disabled = false;
  node.onkeydown({ key: "Home", isComposing: true, preventDefault() { throw new Error("输入法组合时不能打开"); } });
  assert.equal(h.opened.length, 4);
});


test("Claude 回顾默认关闭失败按实例提示，不冒充成功并按授权隔离重复提示", async () => {
  const notices = [];
  const loader = createHarnessModuleLoader({
    globals: { localStorage: storage(), matchMedia: () => ({ matches: false }) },
    mocks: {
      "ui/notice.js": { notice: (...value) => notices.push(value) },
      "core/state.js": createStateMock({ session: null, sidebar: null }),
      "features/composer/creation-state.js": { creationInstanceId: "codex:local", creationBackend: "codex" },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());
  const { reportClaudeRecapDefaults } = await loader.importModule("features/session/instances.js");
  const result = {
    instances: [{ id: "claude-a", label: "Claude · A" }],
    claudeRecapDefaults: [{ instanceId: "claude-a", initialized: false, error: "配置为只读" }],
  };
  reportClaudeRecapDefaults(result, "device-a");
  assert.match(notices[0][0], /Claude · A.*未能默认关闭.*配置为只读/);
  assert.equal(notices[0][1], true);
  reportClaudeRecapDefaults(result, "device-a");
  assert.equal(notices.length, 1);
  reportClaudeRecapDefaults(result, "device-b");
  assert.equal(notices.length, 2);
  reportClaudeRecapDefaults({ claudeRecapDefaults: [{ instanceId: "claude-a", initialized: true }] }, "device-a");
  reportClaudeRecapDefaults(result, "device-a");
  assert.equal(notices.length, 3, "恢复成功后再次失败需要重新提示");
  reportClaudeRecapDefaults({}, "device-a");
  assert.equal(notices.length, 3, "兼容没有初始化结果字段的旧服务");
});


test("Claude 回顾实例目录的迟到结果不能向新授权显示默认关闭失败提示", async () => {
  const response = deferred();
  const notices = [];
  const sessionObj = { device: { id: "same-device", createdAtMs: 1 } };
  const loader = createHarnessModuleLoader({
    globals: { localStorage: storage(), matchMedia: () => ({ matches: false }) },
    mocks: {
      "ui/dom.js": { $: () => null, element: () => ({}), button: () => ({}) },
      "ui/notice.js": { notice: (...value) => notices.push(value) },
      "ui/switch.js": { createSwitch: () => ({}) },
      "core/actions.js": createActionsMock({ loadSidebar: asyncNoop, renderSidebar: noop, saveSharedSettings: asyncNoop, updateComposer: noop }),
      "core/state.js": createStateMock({ session: sessionObj, nativeConnectionVersion: 1, sidebar: null }),
      "features/api.js": { api: () => response.promise },
      "features/composer/creation-state.js": { assignCreationBackend: noop, creationBackend: "codex", creationInstanceId: "codex:local", setCreationInstanceId: noop },
      "features/composer/new-chat.js": { setCreationBackend: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null, warmCachedModelCatalogs: noop },
      "features/sidebar/filters.js": { sessionFilterValue: () => "all" },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map() },
      "features/settings/shared-state.js": { sharedSettingsState: { epoch: 1, settings: { sessionInstances: null } } },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());
  const [catalogMod, instMod] = await Promise.all([
    loader.importModule("features/session/instance-catalog.js"),
    loader.importModule("features/session/instances.js"),
  ]);
  const reading = catalogMod.loadSessionInstances();
  sessionObj.device.createdAtMs = 2;
  response.resolve({
    types: [{ id: "claude", label: "Claude" }],
    instances: [{ id: "claude-a", backend: "claude", label: "Claude · A" }],
    claudeRecapDefaults: [{ instanceId: "claude-a", error: "旧授权失败" }],
  });
  await reading;
  assert.equal(instMod.sessionInstances.length, 0);
  assert.equal(notices.length, 0);
});


test("Claude 回顾开关只保存所选实例的原生配置，确认回执后才改变开关状态", async () => {
  const requests = [];
  const save = deferred();
  const h = await claudeRecapHarness(async (path, body) => {
    assert.equal(path, "/api/settings/claude-recap");
    requests.push(JSON.parse(JSON.stringify(body)));
    return body.operation === "save" ? save.promise : recapRecord(body.instanceId);
  });
  await h.settings.show("claude-b");
  assert.equal(h.control().checked, true);
  const pending = h.toggle(false);
  assert.equal(h.control().disabled, true);
  assert.equal(h.control().checked, true, "等待保存时保持最后确认的原生状态");
  assert.deepEqual(requests, [{ instanceId: "claude-b" }, {
    instanceId: "claude-b", operation: "save", enabled: false, expectedRevision: "r1",
  }]);
  save.resolve(recapRecord("claude-b", false, "r2"));
  await pending;
  assert.equal(h.control().checked, false);
  assert.equal(h.control().disabled, false);
  assert.match(h.status(), /已关闭/);
});


test("Claude 回顾读取按实例及授权隔离，迟到回包不能覆盖另一个实例或已关闭窗口", async () => {
  const late = deferred();
  const h = await claudeRecapHarness(async (_path, body) =>
    body.instanceId === "claude-a" ? late.promise : recapRecord("claude-b", false));
  const pending = h.settings.show("claude-a");
  await flushMicrotasks();
  await h.settings.show("claude-b");
  late.resolve(recapRecord("claude-a", true));
  await pending;
  assert.equal(h.control().checked, false);
  const saving = deferred();
  const revoked = await claudeRecapHarness(async (_path, body) =>
    body.operation === "save" ? saving.promise : recapRecord(body.instanceId));
  await revoked.settings.show("claude-a");
  const write = revoked.toggle(false);
  revoked.revoke();
  saving.resolve(recapRecord("claude-a", false, "r2"));
  await write;
  assert.doesNotMatch(revoked.status(), /已关闭/);
  h.settings.dispose();
  await h.toggle(true);
  assert.equal(h.control().disabled, true);
});


test("Claude 回顾保存结果未知时禁止重复写入，重新读取后才恢复操作；只读访问不能修改", async () => {
  let saves = 0;
  const h = await claudeRecapHarness(async (_path, body) => {
    if (body.operation === "save") { saves++; throw new Error("结果未知"); }
    return recapRecord(body.instanceId, false, "r2");
  });
  await h.settings.show("claude-a");
  await h.toggle(true);
  assert.equal(h.control().checked, false);
  assert.equal(h.control().disabled, true);
  assert.match(h.status(), /重新读取核对/);
  await h.toggle(true);
  assert.equal(saves, 1);
  await h.settings.show();
  assert.equal(h.control().disabled, false);
  h.setReadOnly();
  await h.toggle(true);
  assert.equal(saves, 1);
  assert.equal(h.control().disabled, true);
});


test("Claude 回顾读取失败或实例不可用时保持未知，不能冒用 Codex 或虚报关闭", async () => {
  let reads = 0;
  const h = await claudeRecapHarness(async () => { reads++; throw new Error("配置格式无效"); });
  await h.settings.show("claude-a");
  assert.equal(h.control().disabled, true);
  assert.equal(h.control().indeterminate, true);
  assert.match(h.status(), /配置格式无效/);
  h.instances.splice(1);
  await h.settings.show();
  assert.equal(reads, 1);
  assert.match(h.status(), /所选 Claude 实例暂不可用/);
  const empty = await claudeRecapHarness(async () => { throw new Error("不应读取 Codex 配置"); });
  empty.instances.splice(1);
  await empty.settings.show("codex:local");
  assert.match(empty.status(), /尚未检测到 Claude/);
});


test("实例全局权限草稿按实例隔离，保存只包含所选实例改动的字段", async () => {
  const requests = [];
  const h = permissionSettingsHarness(async (path, body) => {
    assert.equal(path, "/api/settings/permissions");
    requests.push(body);
    return body.instanceId.startsWith("claude:")
      ? permissionRecord(body.instanceId, { permissionMode: body.settings?.permissionMode || "manual" }, body.operation ? "r2" : "r1")
      : permissionRecord(body.instanceId, { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  await h.settings.show("codex:local");
  h.edit("approvalPolicy", "never");
  assert.equal(h.save().disabled, false);
  await h.settings.show("claude:wsl:fixture");
  h.edit("permissionMode", "acceptEdits");
  await h.save().onclick();
  assert.deepEqual(requests.at(-1), {
    operation: "save",
    instanceId: "claude:wsl:fixture",
    expectedRevision: "r1",
    settings: { permissionMode: "acceptEdits" },
  });
  assert.equal(h.save().disabled, true);
  await h.settings.show("codex:local");
  assert.equal(h.get("permission-global-approvalPolicy").value, "never");
  assert.equal(h.get("permission-global-sandboxMode").value, "workspace-write");
});


test("实例权限迟到读取与保存不能污染另一实例或新的授权", async () => {
  const pendingRead = deferred();
  const pendingSave = deferred();
  const h = permissionSettingsHarness((_, body) => (
    body.operation === "save" ? pendingSave.promise
      : body.instanceId === "codex:local" ? pendingRead.promise
        : Promise.resolve(permissionRecord(body.instanceId, { permissionMode: "manual" }))
  ));
  const first = h.settings.show("codex:local");
  await h.settings.show("claude:wsl:fixture");
  pendingRead.resolve(permissionRecord("codex:local", { approvalPolicy: "on-request", sandboxMode: "workspace-write" }));
  await first;
  assert.equal(h.get("permission-global-approvalPolicy"), undefined);
  h.edit("permissionMode", "acceptEdits");
  const saving = h.save().onclick();
  h.revoke();
  pendingSave.resolve(permissionRecord("claude:wsl:fixture", { permissionMode: "acceptEdits" }, "r2"));
  await saving;
  assert.equal(h.get("permission-global-permissionMode").value, "acceptEdits");
  assert.doesNotMatch(h.status().textContent, /已保存/);
});


test("权限配置未知、只读或使用命名权限配置时不能误覆盖", async () => {
  const failed = permissionSettingsHarness(async () => { throw new Error("隔离读取失败"); });
  await failed.settings.show();
  assert.equal(failed.save().disabled, true);
  assert.match(failed.status().textContent, /隔离读取失败/);
  const profile = permissionSettingsHarness(async (_, body) => permissionRecord(body.instanceId,
    { approvalPolicy: "", sandboxMode: "", permissionProfile: "managed", customApproval: true }));
  await profile.settings.show();
  assert.equal(profile.get("permission-global-sandboxMode").disabled, true);
  assert.equal(profile.get("permission-global-approvalPolicy").value, "__custom__");
  assert.equal(profile.save().disabled, true);
  const readonly = permissionSettingsHarness(async (_, body) => permissionRecord(body.instanceId,
    { approvalPolicy: "on-request", sandboxMode: "workspace-write" }));
  readonly.setReadOnly();
  await readonly.settings.show();
  assert.equal(readonly.get("permission-global-approvalPolicy").disabled, true);
  assert.equal(readonly.save().disabled, true);
});


test("全局权限保存失败保留原草稿且不会自动重试", async () => {
  let saves = 0;
  const h = permissionSettingsHarness(async (_, body) => {
    if (body.operation) { ++saves; throw new Error("原配置已变化"); }
    return permissionRecord(body.instanceId, { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  await h.settings.show();
  h.edit("approvalPolicy", "never");
  await h.save().onclick();
  assert.equal(saves, 1);
  assert.equal(h.get("permission-global-approvalPolicy").value, "never");
  assert.match(h.status().textContent, /未自动重复保存/);
});


test("设置页默认权限模式菜单复用会话区权限菜单配置，公共菜单项描述统一单行隐藏截断", async () => {
  const h = permissionSettingsHarness(async (_, body) => {
    if (body.instanceId.startsWith("antigravity:")) {
      return {
        instanceId: body.instanceId,
        backend: "antigravity",
        path: "Elves 实例偏好（默认权限模式）",
        revision: "r1",
        settings: { permissionMode: "" },
        supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"],
      };
    }
    return permissionRecord(body.instanceId, body.instanceId.startsWith("claude:")
      ? { permissionMode: "manual" }
      : { approvalPolicy: "on-request", sandboxMode: "workspace-write" });
  });
  h.instances.push({ id: "antigravity:wsl:fixture", backend: "antigravity", label: "Antigravity · fixture" });

  await h.settings.show("antigravity:wsl:fixture");
  const agyControl = h.get("permission-global-permissionMode");
  assert.equal(agyControl.popupClassName, "composer-permissions-popup composer-antigravity-permissions-popup");
  assert.equal(agyControl.popupWidth, 340);
  assert.equal(agyControl.popupMaxHeight, 340);
  assert.equal(agyControl.popupNote, "", "设置页默认权限模式菜单不展示顶部说明");
  assert.equal(agyControl.value, "default", "后端未显式配置空值时归一化为默认询问确认模式");
  assert.equal(h.save().disabled, true, "空值归一化为默认模式不得误触发未保存状态");
  assert.deepEqual(agyControl.selectOptions.map(o => o.value), ["default", "accept-edits", "auto", "bypassPermissions"]);

  await h.settings.show("claude:wsl:fixture");
  const claudeControl = h.get("permission-global-permissionMode");
  assert.equal(claudeControl.popupClassName, "composer-permissions-popup composer-claude-permissions-popup");
  assert.equal(claudeControl.popupWidth, 340);
  assert.equal(claudeControl.popupMaxHeight, 440);
  assert.equal(claudeControl.popupNote, "", "设置页 Claude 默认权限模式菜单不展示顶部说明");
  assert.equal(claudeControl.selectOptions.some(o => o.value === ""), false, "设置页默认权限模式不再包含使用原生默认项");

  await h.settings.show("codex:local");
  assert.equal(h.get("permission-global-approvalPolicy").popupWidth, undefined);
  assert.equal(h.get("permission-global-sandboxMode").popupWidth, undefined);

  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".menu-item-label > .menu-description", "display", "block", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "max-width", "100%", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "min-width", "0", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "overflow", "hidden", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "text-overflow", "ellipsis", { media: null })
      && sheet.hasDeclaration(".menu-item-label > .menu-description", "white-space", "nowrap", { media: null }),
  );
  assert.equal(
    sheet.hasAnyDeclaration(".composer-permissions-popup .popup-option-label small", "text-wrap", "pretty"),
    false,
  );
});


test("Android 内置浏览器打开入口支持传递当前会话 threadId 并优先传工作区相对路径", async () => {
  const [previewJava, routeJava, sessionJava, activityJava, mainJava] = await Promise.all([
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/WorkspacePreview.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserRoutePolicy.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserSession.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/MainActivity.java", import.meta.url), "utf8"),
  ]);
  assert.match(previewJava, /resolveRootSegments\(WorkspaceDocumentClient\.ParsedWorkspacePath parsed\)/);
  assert.match(routeJava, /static boolean isRelativeLocalFileInput\(String input\)/);
  assert.match(sessionJava, /void setWorkspaceThreadId\(String threadId\)/);
  assert.match(sessionJava, /void clearWorkspaceThreadId\(\)/);
  assert.match(activityJava, /session\.setWorkspaceThreadId\(pendingThreadId\)/);
  assert.match(mainJava, /parameters\.putString\("threadId", threadId\)/);

  // 1) 真实挂载 features/shell.js 验证会话菜单「打开内置浏览器」向 openAndroidBrowser 传递当前会话 threadId
  {
    const env = createDomEnv({ width: 1280, height: 800 });
    const appNode = env.element("div");
    const domBySel = new Map();
    const getSel = sel => {
      if (!domBySel.has(sel)) {
        const el = env.element("div");
        el.id = sel.replace(/^#/, "");
        domBySel.set(sel, el);
      }
      return domBySel.get(sel);
    };
    const browserCalls = [];
    let capturedMenuOpts = null;
    let mainState = { creating: false, selectedId: "thread_42", thread: { id: "thread_42" } };
    const shellLoader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        matchMedia: env.window.matchMedia,
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        ResizeObserver: class { observe() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        localStorage: storage(),
        sessionStorage: storage(),
        location: new URL("https://harness.example/"),
        history: env.window.history,
      },
      mocks: {
        "ui/dom.js": {
          $: sel => getSel(sel),
          element: env.element,
          button: (text, label, onClick, cls) => {
            const b = env.element("button", cls, text);
            if (label) b.setAttribute("aria-label", label);
            if (onClick) b.onclick = onClick;
            return b;
          },
        },
        "ui/popup.js": createPopupMock(),
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
        "ui/input.js": { ...(await import("../../assets/harness/ui/input.js")), applySearchInput: () => ({ sync() {}, dispose() {} }) },
        "ui/select.js": { ...(await import("../../assets/harness/ui/select.js")), setSelectOptions() {} },
        "ui/motion.js": { ...(await import("../../assets/harness/ui/motion.js")), canAnimateMotion: () => false, waitForMotionEnd: () => null },
        "diagnostics.js": createDiagnosticsMock(),
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")), openVideoPreview: () => ({ close() {} }) },
        "channels.js": {
          ...(await import("../../assets/harness/channels.js")),
          measurementsExcludingOrigin: (_o, list) => list || [],
          prepareRemoteTunnelAccess: async () => {},
          remoteChannelRoutes: () => [{ name: "FRP" }],
          requestRemote: async () => ({}),
        },
        "background-tasks.js": {
          ...(await import("../../assets/harness/background-tasks.js")),
          watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose() {}, observe() {} }),
        },
        "features/main-navigation.js": { mainNavigationItems: [], isElvesClient: () => false, showConversationPage: () => true, disposeMainNavigation() {}, mountMainNavigation() {} },
        "features/api.js": { api: async () => ({ ok: true }), operationErrorState: () => null, receiptResultState: () => null, promoteReadPriority() {}, readTurnIndex: async () => ({}), readTurnsAround: async () => ({}), hydrateToolOutput: async () => ({}) },
        "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
        "features/session/login.js": { showLogin() {} },
        "features/session/open-in.js": { clientOpenInContext: () => ({}), applicationIcon: () => env.element("span"), mountWorkspaceOpenIn: () => ({ dispose() {} }), threadOpenInMenu: () => [], fileOpenInMenu: () => [], projectOpenInExplorer: async () => {} },
        "features/conversation/conversation-pane.js": {
          createSessionPanel: () => new Proxy({
            id: "main",
            mode: "main",
            get state() { return mainState; },
            get threadId() { return mainState.selectedId; },
            get creating() { return mainState.creating; },
            widthAnchor: { preserve(fn) { fn?.(); }, invalidate() {}, dispose() {} },
            refs: new Proxy({}, { get: () => env.element("div") }),
            elements: { messages: getSel("#messages") },
            dispose() {},
            setThread() {},
          }, { get: (t, p) => (p in t ? t[p] : () => {}) }),
        },
        "features/session/lazy-session-tools.js": {
          mountLazySessionTools: () => new Proxy({ hasMobileOverlay: () => false }, { get: (t, p) => (p in t ? t[p] : () => {}) }),
        },
        "session-menu.js": {
          mountSessionMenu: opts => {
            capturedMenuOpts = opts;
            return new Proxy({}, { get: () => () => {} });
          },
        },
        "platform.js": createPlatformMock({
          isAndroidContainer: () => true,
          openAndroidBrowser: (url, opts) => {
            browserCalls.push({ url, opts });
            return Promise.resolve();
          },
        }),
      },
    });
    try {
      const actionsMod = await shellLoader.importModule("core/actions.js");
      actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
      const stateMod = await shellLoader.importModule("core/state.js");
      stateMod.setSession({ transport: "remote", readOnly: false, device: { id: "dev-android", createdAtMs: 1 }, capabilities: {} });
      stateMod.setConnected(true);
      const paneReg = await shellLoader.importModule("core/pane-registry.js");
      const shellMod = await shellLoader.importModule("features/shell.js");
      // 将 app 指向假节点供 shell() 挂载
      env.document.querySelector = sel => (sel === "#app" ? appNode : getSel(sel));
      shellMod.shell();
      assert.ok(capturedMenuOpts?.openBrowser, "shell.js 必须为会话菜单提供 openBrowser 回调");
      // 确认 paneRegistry 返回的主会话状态供 shell.openBrowser 读取
      const registeredMain = paneReg.getMainConversationPane?.();
      if (registeredMain) registeredMain.state = mainState;
      await capturedMenuOpts.openBrowser();
      assert.deepEqual(browserCalls.at(-1), { url: "", opts: { threadId: "thread_42" } }, "主会话应将 threadId 传给 openAndroidBrowser");
      mainState = { creating: true, selectedId: "thread_42", thread: null };
      if (registeredMain) registeredMain.state = mainState;
      await capturedMenuOpts.openBrowser();
      assert.deepEqual(browserCalls.at(-1), { url: "", opts: { threadId: "" } }, "新建会话态不传递旧 threadId");
    } finally {
      shellLoader.dispose();
    }
  }

  // 2) 真实执行 features/local-files.js 验证 Android 内置浏览器优先传工作区相对路径，工作区外回退绝对路径
  {
    const browserUrls = [];
    const lfLoader = createHarnessModuleLoader({
      globals: {
        location: new URL("https://harness.example/"),
      },
      mocks: {
        "platform.js": createPlatformMock({
          isAndroidContainer: () => true,
          openAndroidBrowser: url => {
            browserUrls.push(url);
            return Promise.resolve();
          },
        }),
        "workspace-preview.js": { openWorkspacePreviewWindow() {} },
        "ui/notice.js": { notice() {} },
        "ui/clipboard.js": { copyText: async () => true },
        "ui/popup.js": createPopupMock(),
        "core/pane-registry.js": {
          readMainSessionState: () => ({ creating: false, selectedId: "thread_42", thread: { id: "thread_42", cwd: "/workspace" } }),
        },
        "core/state.js": createStateMock({
          session: { device: { id: "dev-android" }, readOnly: false },
        }),
        "features/api.js": { api: async () => ({ ok: true }) },
        "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "dev-android" }),
        "features/session/open-in.js": { applicationIcon: () => null, fileOpenInMenu: () => [] },
        "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
        "features/session/related-state.js": { relatedSessionView: null },
      },
    });
    try {
      const lfMod = await lfLoader.importModule("features/local-files.js");
      const refActions = lfMod.localFileReferenceActions({ openFile: () => {} });
      const insideOptions = refActions.getMenuOptions("/workspace/temp/preview.html", null, {
        exists: true,
        kind: "file",
        outsideWorkspace: false,
        workspaceRelativePath: "temp/preview.html",
        canPreview: true,
        canOpenBrowserDesktop: true,
        canOpenBrowserAndroid: true,
        canReveal: false,
        canOpenIn: false,
        openInCategory: "none",
      });
      const insideBrowserItem = insideOptions.find(opt => opt?.value === "openBrowser");
      assert.ok(insideBrowserItem?.action, "Android 工作区内文件应提供浏览器打开菜单项");
      insideBrowserItem.action();
      await flushMicrotasks();
      assert.equal(
        browserUrls.at(-1),
        "https://harness.example/api/workspace/view/thread_42/temp/preview.html",
        "Android 工作区内文件应优先使用 workspaceRelativePath 构造内置浏览器 URL",
      );

      const outsideOptions = refActions.getMenuOptions("/etc/hosts", null, {
        exists: true,
        kind: "file",
        outsideWorkspace: true,
        workspaceRelativePath: "should-not-use",
        canPreview: true,
        canOpenBrowserDesktop: true,
        canOpenBrowserAndroid: true,
        canReveal: false,
        canOpenIn: false,
        openInCategory: "none",
      });
      const outsideBrowserItem = outsideOptions.find(opt => opt?.value === "openBrowser");
      assert.ok(outsideBrowserItem?.action);
      outsideBrowserItem.action();
      await flushMicrotasks();
      assert.equal(
        browserUrls.at(-1),
        "https://harness.example/api/workspace/view/thread_42/%2Fetc/hosts",
        "工作区外文件不得误用 workspaceRelativePath，应保留绝对路径",
      );
    } finally {
      lfLoader.dispose();
    }
  }

  // 3) 实际运行 openAndroidBrowser 验证桥接载荷结构（无 initialUrl 时带 threadId，有 initialUrl 时不重复带 threadId）
  const sent = [];
  const listeners = new Set();
  const loader = createHarnessModuleLoader({
    globals: {
      ElvesAndroid: {
        addEventListener(type, fn) { if (type === "message") listeners.add(fn); },
        removeEventListener(type, fn) { if (type === "message") listeners.delete(fn); },
        postMessage(raw) {
          const msg = JSON.parse(raw);
          sent.push(msg);
          if (msg.type === "app-info") {
            for (const fn of [...listeners]) {
              fn({ data: JSON.stringify({ type: "app-info", versionName: "1.0.0", versionCode: 1, updateSupported: true, browserVersion: 1 }) });
            }
          } else if (msg.type === "browser-open") {
            for (const fn of [...listeners]) {
              fn({ data: JSON.stringify({ type: "browser-open-result", requestId: msg.requestId, ok: true }) });
            }
          }
          return true;
        },
      },
      location: new URL("https://harness.example/"),
      navigator: { userAgent: "ElvesAndroid/1.0" },
      window: globalThis,
    },
  });
  registerCleanup(() => loader.dispose());

  const platformMod = await loader.importModule("platform.js");
  await platformMod.openAndroidBrowser("", { threadId: "thread_42" });
  await platformMod.openAndroidBrowser("/api/workspace/view/thread_42/temp/preview.html", { threadId: "thread_42" });
  await platformMod.openAndroidBrowser("", { threadId: "" });

  const opens = sent.filter(m => m.type === "browser-open");
  assert.equal(opens.length, 3);
  assert.equal(opens[0].threadId, "thread_42");
  assert.equal("initialUrl" in opens[0], false);
  assert.equal(opens[1].initialUrl, "https://harness.example/api/workspace/view/thread_42/temp/preview.html");
  assert.equal("threadId" in opens[1], false);
  assert.equal("threadId" in opens[2], false);
  assert.equal("initialUrl" in opens[2], false);
});


test("编辑区权限覆盖只保存当前会话，迟到版本不能覆盖新的选择", async () => {
  const h = await composerPermissionHarness();
  h.context.updateComposerPermissions();
  h.button.value = "full-access";
  await h.context.changeComposerPermissions();
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests)), [["setPermissions",
    { threadId: "thread-a", instanceId: "codex:local", permissionMode: "full-access" }]]);
  assert.equal(h.button.value, "full-access");
  h.context.rememberPermissionSelection("thread-a", "read-only", 1);
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "full-access");
  h.context.selectedId = "thread-b";
  h.context.thread = { id: "thread-b" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured");
  h.context.session.device.id = "device-b";
  h.context.selectedId = "thread-a";
  h.context.thread = { id: "thread-a" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured", "新授权不能使用旧授权的会话选择");
});


test("PC 侧边与手机关联侧边均隐藏权限入口，回主会话恢复且隐藏入口不能提交", async () => {
  for (const view of [
    { thread: { id: "thread-a", serviceSide: true } },
    { thread: { id: "thread-a", viewKind: "side" } },
    { thread: { id: "thread-a" }, relatedSessionView: { kind: "side", threadId: "thread-a" } },
  ]) {
    const h = await composerPermissionHarness();
    h.context.thread = view.thread;
    h.context.relatedSessionView = view.relatedSessionView || null;
    h.context.updateComposerPermissions();
    assert.equal(h.button.hidden, true);
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.dataset.saving, "false");
    h.button.value = "full-access";
    await h.context.changeComposerPermissions();
    assert.equal(h.requests.length, 0);
    h.context.thread = { id: "thread-a", permissionMode: "auto" };
    h.context.relatedSessionView = null;
    h.context.updateComposerPermissions();
    assert.equal(h.button.hidden, false);
    assert.equal(h.button.disabled, false);
    assert.equal(h.button.value, "auto");
  }
});


test("主会话权限保存提供完成结果，供侧边创建等待成功且失败不误报已保存", async () => {
  for (const fail of [false, true]) {
    const h = await composerPermissionHarness();
    let finish;
    h.context.mutate = () => new Promise((resolve, reject) => {
      finish = () => (fail ? reject(new Error("权限保存失败"))
        : resolve({ threadId: "thread-a", instanceId: "codex:local", permissionMode: "auto", permissionRevision: 2 }));
    });
    h.context.updateComposerPermissions();
    h.button.value = "auto";
    const change = h.context.changeComposerPermissions();
    const writing = h.context.permissionWrites.get("thread-a");
    assert.ok(writing.completion);
    finish();
    await change;
    assert.equal(await writing.completion, !fail);
    assert.equal(h.context.permissionWrites.size, 0);
  }
});


test("Codex 权限只展示 App 四项，旧只读归类展示但不修改已保存权限", async () => {
  const h = await composerPermissionHarness();
  h.context.thread.permissionMode = "read-only";
  h.context.thread.permissionRevision = 3;
  h.context.updateComposerPermissions();
  assert.deepEqual(Array.from(h.button.options, option => [option.value, option.label, option.icon]), [
    ["auto", "请求批准", "permissionAsk"],
    ["guardian-approvals", "帮我批准", "shield"],
    ["full-access", "完全访问权限", "permissionFull"],
    ["configured", "自定义 (config.toml)", "settings"],
  ]);
  assert.equal(h.button.value, "auto");
  assert.equal(h.context.permissionSelections.get("thread-a").mode, "read-only");
  assert.equal(h.context.thread.permissionMode, "read-only");
  assert.equal(h.requests.length, 0, "展示归类不能静默保存或扩大权限");
  assert.equal(permissionLabel("codex", "read-only"), "请求批准");
  assert.equal(permissionLabel("codex", "configured"), "自定义");
  assert.equal(permissionLabel("codex", "full-access"), "完全访问");
  assert.equal(h.button.popupTitle, "应如何批准 Codex 操作？");
  assert.equal(h.button.popupWidth, 340);
  assert.equal(h.button.popupHelp.label, "了解更多");
  assert.equal(h.button.popupHelpAfterTitle, true);
  assert.equal(h.button.popupNotePosition, "bottom");
});


test("菜单搜索默认关闭，自动在第九个候选出现且保持到本次展开结束", async () => {
  const h = await sessionFilterPopupHarness();
  const choices = Array.from({ length: 9 }, (_, index) => ({
    value: String(index),
    label: `候选 ${index}`,
    action() {},
  }));
  h.trigger.menuOptions = choices;
  h.popupMod.openPopup(h.trigger);
  assert.equal(h.popupMod.activePopup.input, null, "未配置搜索时，条目再多也不能自动开启");
  h.popupMod.closePopup(false, { immediate: true });
  Object.assign(h.trigger, {
    searchMode: "auto",
    popupNote: "顶部说明",
    popupNotePosition: "top",
    menuOptions: [...choices.slice(0, 8), { label: "当前值占位", disabled: true }, { label: "底部操作", footer: true, action() {} }],
  });
  h.popupMod.openPopup(h.trigger);
  const popup = h.popupMod.activePopup;
  assert.equal(popup.input, null, "八个候选加占位、底部操作不越过门槛");
  h.trigger.menuOptions.push(choices[8]);
  h.popupMod.renderPopup();
  const input = popup.input;
  assert.ok(input);
  assert.ok(popup.searchWrap, "菜单搜索框应通过公共 ui/input.js 容器挂载");
  assert.equal(popup.node.children[0], popup.searchWrap, "异步加入搜索仍放在顶部说明之前");
  assert.ok(popup.searchWrap.contains(input));
  const clearBtn = popup.searchWrap.querySelector(".ui-input-search-clear");
  assert.ok(clearBtn, "菜单搜索框应内置公共清除按钮");
  assert.equal(clearBtn.hidden, true, "空态时隐藏菜单搜索清除按钮");
  input.value = "候选 1";
  input.oninput({ isComposing: false });
  assert.equal(clearBtn.hidden, false, "输入搜索词后显示菜单搜索清除按钮");
  // Tab / Shift+Tab 须可在搜索输入框与可见清除按钮间往返而不误关弹层
  input.focus();
  let tabPrevented = false;
  popup.node.onkeydown({ key: "Tab", shiftKey: false, isComposing: false, target: input, preventDefault() { tabPrevented = true; } });
  assert.equal(tabPrevented, true, "有可见清除按钮时在菜单搜索框按 Tab 应阻止默认跳出");
  assert.equal(h.popupMod.activePopup, popup, "按 Tab 切到清除按钮不得关闭弹层");
  assert.equal(h.dom.document.activeElement, clearBtn, "按 Tab 应聚焦菜单搜索清除按钮");
  let shiftTabPrevented = false;
  popup.node.onkeydown({ key: "Tab", shiftKey: true, isComposing: false, target: clearBtn, preventDefault() { shiftTabPrevented = true; } });
  assert.equal(shiftTabPrevented, true, "在清除按钮按 Shift+Tab 应阻止默认跳出");
  assert.equal(h.popupMod.activePopup, popup, "在清除按钮按 Shift+Tab 不得关闭弹层");
  assert.equal(h.dom.document.activeElement, input, "在清除按钮按 Shift+Tab 应回焦搜索输入框");
  assert.equal(popup.choices.filter(option => !option.footer).length, 1);
  assert.equal(popup.input, input, "筛选后只有一个结果仍保留搜索");
  h.trigger.menuOptions = choices.slice(0, 1);
  h.popupMod.renderPopup();
  assert.equal(popup.input, input, "目录刷新减少候选也不能移除已出现的搜索");
  clearBtn.dispatchEvent({ type: "click" });
  assert.equal(input.value, "", "点击清除按钮应清空菜单搜索词");
  assert.equal(clearBtn.hidden, true, "清空后清除按钮重新隐藏");
  assert.equal(popup.input, input, "清空查询后仍保留到关闭");
  h.popupMod.closePopup(false, { immediate: true });
  h.popupMod.openPopup(h.trigger);
  assert.equal(h.popupMod.activePopup.input, null, "重新打开时按最新数量判断");
});


test("显示模式保留空目录的自定义输入，关闭模式清除隐藏查询并恢复选项焦点", async () => {
  const h = await sessionFilterPopupHarness();
  const commits = [];
  Object.assign(h.trigger, {
    searchMode: "on",
    selectOptions: [],
    value: "",
    selectCustomOption: value => (value ? { value, label: value } : null),
  });
  h.popupMod.registerSelectCommitter((_trigger, value) => { commits.push(value); return true; });
  h.popupMod.openPopup(h.trigger);
  const input = h.popupMod.activePopup.input;
  assert.ok(input, "显示模式不受空目录影响");
  input.value = "custom-model";
  input.oninput({ isComposing: false });
  h.popupMod.activePopup.list.querySelector("button").click();
  assert.deepEqual(commits, ["custom-model"]);

  h.trigger.selectOptions = [{ value: "one", label: "第一个" }, { value: "two", label: "第二个" }];
  h.popupMod.openPopup(h.trigger);
  const popup = h.popupMod.activePopup;
  const previousInput = popup.input;
  popup.input.value = "第一个";
  popup.input.oninput({ isComposing: false });
  popup.input.focus();
  h.trigger.searchMode = "off";
  h.popupMod.renderPopup();
  assert.equal(popup.input, null);
  assert.equal(popup.query, "");
  assert.equal(popup.choices.length, 2);
  assert.ok(popup.list.contains(h.dom.document.activeElement));
  h.trigger.searchMode = "on";
  h.popupMod.renderPopup();
  previousInput.value = "迟到查询";
  previousInput.oninput({ isComposing: false });
  assert.equal(popup.query, "", "同一弹层关闭再启用搜索后，旧输入节点不能污染新查询");
  assert.equal(popup.input.value, "");
});


test("公共菜单搜索等待输入法完成、通过标准 compositionend 监听上屏去重且旧输入不能污染新菜单", async () => {
  const h = await sessionFilterPopupHarness();
  h.trigger.searchMode = "on";
  h.open();
  const oldPopup = h.popupMod.activePopup;
  const input = oldPopup.input;
  assert.equal(input.oncompositionend, undefined, "不得依赖真实浏览器不存在的 input.oncompositionend 属性");
  const origReplace = oldPopup.list.replaceChildren.bind(oldPopup.list);
  let renders = 0;
  oldPopup.list.replaceChildren = (...args) => {
    renders++;
    return origReplace(...args);
  };
  input.value = "中文";
  input.oninput({ isComposing: true });
  assert.equal(oldPopup.query, "");
  assert.equal(renders, 0);
  input.dispatchEvent({ type: "compositionend" });
  input.oninput({ isComposing: false });
  assert.equal(oldPopup.query, "中文");
  assert.equal(renders, 1, "组合结束和随后的 input 只提交一次查询");
  // 兼容部分中文输入法在 compositionend 当刻尚未写完最终值、紧随微任务才刷新的场景
  input.dispatchEvent({ type: "compositionend" });
  input.value = "git";
  await Promise.resolve();
  assert.equal(oldPopup.query, "git");
  assert.equal(renders, 2, "微任务兜底应在 compositionend 晚写值时提交查询且不重复触发");
  const another = h.element("button");
  h.dom.document.body.append(another);
  another.menuOptions = [{ label: "另一个菜单", action() {} }];
  h.popupMod.openPopup(another);
  const current = h.popupMod.activePopup;
  input.value = "迟到输入";
  input.oninput({ isComposing: false });
  assert.equal(h.popupMod.activePopup, current);
  assert.equal(current.query, "");
});


test("公共菜单重绘保留有效焦点和列表阅读位置", async () => {
  const h = await sessionFilterPopupHarness();
  h.open();
  const popup = h.popupMod.activePopup;
  popup.list.scrollTop = 120;
  h.find("claude:wsl:a").focus();
  h.popupMod.renderPopup();
  assert.equal(h.popupMod.activePopup, popup);
  assert.equal(popup.list.scrollTop, 120);
  assert.equal(h.dom.document.activeElement.dataset.value, "claude:wsl:a");
  assert.ok(popup.list.contains(h.dom.document.activeElement));
});


test("弹层标题与顶部帮助同行，说明位置及帮助唯一性保持不变", async () => {
  const h = await sessionFilterPopupHarness();
  Object.assign(h.trigger, {
    popupTitle: "标题",
    popupHelp: { label: "了解更多", href: "https://example.com" },
    popupHelpAfterTitle: true,
    popupNote: "顶部说明",
    popupNotePosition: "top",
  });
  h.open();
  const children = h.popupMod.activePopup.node.children;
  const popupKind = node => node.className.split(" ").find(name => name.startsWith("popup-"));
  assert.deepEqual(children.map(popupKind), ["popup-header", "popup-note", "popup-list"]);
  assert.deepEqual(children[0].children.map(popupKind), ["popup-title", "popup-help"]);
  assert.equal(h.popupMod.activePopup.node.querySelectorAll(".popup-help").length, 1);
  assert.equal(children.filter(node => popupKind(node) === "popup-note").length, 1);

  const bottom = await sessionFilterPopupHarness();
  Object.assign(bottom.trigger, {
    popupTitle: "标题",
    popupNote: "底部说明",
    popupHelp: { label: "了解更多", href: "https://example.com" },
  });
  bottom.open();
  assert.deepEqual(
    bottom.popupMod.activePopup.node.children.map(popupKind),
    ["popup-title", "popup-list", "popup-note", "popup-help"],
    "未启用顶部定位的普通弹层保持原布局",
  );
});


test("控件与菜单字号从界面设置统一取整，外观变化后重新定位已打开菜单", async () => {
  const values = new Map();
  let refits = 0;
  const root = {
    dataset: {},
    classList: { add: noop, remove: noop },
    style: { setProperty: (key, value) => values.set(key, value) },
    getAnimations: () => [],
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: { documentElement: root, querySelector: () => null, querySelectorAll: () => [] },
      localStorage: storage(),
      matchMedia: () => ({ matches: false }),
    },
    mocks: {
      "platform.js": {
        isAndroidContainer: () => false,
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => null, element: () => ({}) },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/composer/composer-menus.js": { refitComposerMenus: () => { refits++; } },
      "features/composer/prompt-editor.js": {
        invalidateEditorHeightCache: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/messages/media-state.js": { scheduleMermaidBlocks: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "core/pane-registry.js": { notifySidePanesThemeOrLayoutChanged: noop },
      "diagnostics.js": { recordDiagnostic: noop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [themeMod, applyMod] = await Promise.all([
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/appearance/apply.js"),
  ]);
  Object.assign(themeMod.appearance, {
    theme: "dark",
    colors: { dark: { background: "#222222", foreground: "#ffffff", accent: "#007aff", contrast: 60 } },
    fontSize: 14,
    uiFont: "系统",
    uiFontWeight: 500,
    codeFont: "等宽",
    codeFontWeight: 400,
    codeFontSize: 12,
    conversationWidth: 950,
  });

  for (const [base, main, detail, search] of [
    [10, 9, 8, 9], [11, 10, 9, 9], [12, 11, 9, 10], [13, 12, 10, 11],
    [14, 13, 11, 12], [15, 14, 12, 13], [16, 15, 13, 14], [17, 16, 13, 15],
    [18, 17, 14, 15], [19, 18, 15, 16], [20, 19, 16, 17],
  ]) {
    themeMod.appearance.fontSize = base;
    applyMod.applyAppearance();
    assert.equal(values.get("--font-size"), `${base}px`);
    assert.equal(values.get("--control-font-size-lg"), `${base}px`);
    assert.equal(values.get("--control-font-size-md"), `${main}px`);
    assert.equal(values.get("--control-font-size-sm"), `${search}px`);
    assert.equal(values.get("--menu-font-size"), `${main}px`);
    assert.equal(values.get("--menu-description-font-size"), `${detail}px`);
    assert.equal(values.get("--menu-search-font-size"), `${search}px`);
    assert.equal(values.get("--ui-font-weight"), "500");
  }
  assert.equal(refits, 11);
});


test("权限菜单复用公共字号和选中规则，保留顶部说明边界与外部入口", async () => {
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(".permission-button > .ui-icon:last-child", "display", "none", { media: null }));
  // 按权限菜单选择器前缀筛选规则集合（替代原源码物理位置切片），解除对文件排布顺序的依赖并免疫多文件拆分与 @layer 包裹。
  const permissionPopupRules = sheet.findRules(/\.composer-(?:[a-z-]+-)?permissions-popup\b/);
  assert.ok(permissionPopupRules.length > 0);
  for (const rule of permissionPopupRules) {
    assert.equal(
      rule.declarations.some(decl => decl.prop === "font-size"),
      false,
      `权限菜单规则不得覆写公共字号：${rule.selectorText}`,
    );
    assert.equal(
      rule.declarations.some(decl => decl.prop === "width" && decl.value === "20px"),
      false,
      `权限菜单规则不得写死 20px 图标宽度：${rule.selectorText}`,
    );
    assert.equal(
      /aria-selected\s*=\s*["']?true["']?/.test(rule.selectorText),
      false,
      `权限菜单规则不得另写 aria-selected=true 选中态：${rule.selectorText}`,
    );
  }
  assert.ok(sheet.hasDeclaration(".menu-item", "font-size", "var(--menu-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".menu-description", "font-size", "var(--menu-description-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".menu-search", "font-size", "var(--menu-search-font-size)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".ui-menu .menu-icon", "width", "1em", { media: null })
      && sheet.hasDeclaration(".ui-menu .menu-icon", "height", "1em", { media: null }),
  );
  assert.ok(sheet.hasDeclaration(".popup-header", "border-bottom", /^1px solid\b/, { media: null }));
  // 结构化查询按单个选择器匹配，无论多个后端共享逗号规则或拆分为独立规则均稳定生效。
  for (const backend of ["claude", "antigravity"]) {
    const selector = `.composer-${backend}-permissions-popup .popup-note`;
    assert.ok(sheet.hasDeclaration(selector, "border-top", "0", { media: null }), `缺少 ${selector} border-top:0`);
    assert.ok(sheet.hasDeclaration(selector, "border-bottom", /^1px solid\b/, { media: null }), `缺少 ${selector} border-bottom`);
  }
});


test("公共菜单全端统一采用 32px 行高与 5px 10px 内边距，且不影响菜单外页面控件变量", () => {
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(":root", "--control-menu-height", "36px", { media: null }));
  assert.ok(
    sheet.hasDeclaration(":root", "--control-menu-height", "44px", {
      media: "(hover: none), (pointer: coarse), (max-width: 760px)",
    }),
  );
  assert.ok(sheet.hasDeclaration(":root", "--menu-padding", "4px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-height", "32px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-padding-block", "5px", { media: null }));
  assert.ok(sheet.hasDeclaration(":root", "--menu-item-padding-inline", "10px", { media: null }));
  assert.equal(
    sheet.hasAnyDeclaration(null, "--menu-item-height", "36px"),
    false,
    "窄屏与触屏不再将公共菜单行高撑高到 36px",
  );
  assert.ok(
    sheet.hasDeclaration(".menu-item", "min-height", "var(--menu-item-height)", { media: null })
      && sheet.hasDeclaration(
        ".menu-item",
        "padding",
        "var(--menu-item-padding-block) var(--menu-item-padding-inline)",
        { media: null },
      ),
  );
  assert.ok(sheet.hasDeclaration(".menu-button", "min-height", "var(--menu-item-height)", { media: null }));
  assert.ok(sheet.hasDeclaration(".popup-header > .popup-help", "min-height", "var(--menu-item-height)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".menu-search-wrap", "--ui-input-height", "32px", { media: null })
      && sheet.hasDeclaration(".menu-search-wrap", "--ui-input-pad-x", "8px", { media: null })
      && sheet.hasDeclaration(".menu-search-wrap", "min-height", "32px", { media: null }),
  );
});


test("触发按钮、标准按钮、输入框与工具栏字号对齐 Codex App 视觉层级且保留正文与代码字号边界", () => {
  const sheet = loadHarnessCss();
  for (const [token, value] of [
    ["--control-font-size-lg", "14px"],
    ["--control-font-size-md", "13px"],
    ["--control-font-size-sm", "12px"],
    ["--menu-font-size", "13px"],
    ["--menu-description-font-size", "11px"],
    ["--menu-search-font-size", "12px"],
  ]) {
    assert.ok(sheet.hasDeclaration(":root", token, value, { media: null }), `:root 应声明 ${token}: ${value}`);
  }
  // 标准控件与触发器：92.86% 取整，与下拉菜单主文字同档
  for (const selector of [
    ".select-trigger",
    ".appearance-screen :is(input:not([type=range],[type=checkbox],[type=radio],[type=file],[type=color],[type=hidden],.popup-search,.ui-datetime-input),.select-trigger)",
    /^:is\(\.appearance-screen,\s*\.settings-prompt-dialog\) button:not\([^)]+\)$/,
    ".composer-toolbar .model-button",
    ".composer-toolbar .permission-button",
    "#project-select.new-chat-project-select",
    ".new-chat-project > .new-chat-backend",
    ".remote-action-button",
    ".remote-secondary-button",
    ".ui-input",
    ".ui-input-action-wrap",
    ".scheduled-primary-button",
    ".scheduled-editor-actions .primary-button",
    ".ui-textarea",
    ".scheduled-select",
    ".scheduled-editor-actions button",
    ".confirmation-actions button",
    ".goal-edit-actions button",
    ".approval-actions button",
    ".prompt-optimization-settings-footer button",
    ".new-chat",
    ".thread-link",
    ".message-editor-actions > button",
    ".ui-datetime-trigger",
    ".scheduled-send-actions button",
    ".goal-edit-input",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "font-size", "var(--control-font-size-md)", { media: null }),
      `${selector} 应采用标准控件字号 var(--control-font-size-md)`,
    );
  }
  // 紧凑控件与搜索框：85.71% 取整，与菜单搜索框同档
  for (const selector of [
    ".search",
    ".sidebar-search-control",
    ".session-tools-file-search-control",
    ".session-tools-file-search",
    "#related-session-back",
    ".session-tools-back",
    ".workspace-reader-tab-select",
    ".queued-steer-button",
    ".question-card .question-options button",
    ".question-card .approval-actions button",
    ".composer-tooltip",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "font-size", "var(--control-font-size-sm)", { media: null }),
      `${selector} 应采用紧凑控件字号 var(--control-font-size-sm)`,
    );
  }
  // 大号登录控件保留 100%，正文、代码与设置控件高度边界不变
  assert.ok(sheet.hasDeclaration(".pair-key-field", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".pair-key-field > .ui-input-action-field", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".pair-submit", "font-size", "var(--control-font-size-lg)", { media: null }));
  assert.ok(sheet.hasDeclaration(".composer .prompt-editor", "font-size", "var(--font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".instruction-content", "font-size", /^var\(--code-font-size,\s*12px\)$/, { media: null }));
  // 会话 Markdown 表格字号对齐 Codex App：max(代码字号, 正文 × 0.875)；文件查看器 .session-files-markdown 全部相对 --file-reading-font-size（默认 13px）独立缩放并对齐比例
  const markdownTableRules = sheet.findRules(".markdown table", { media: null });
  const baseMarkdownTableRule = markdownTableRules.find(rule =>
    rule.declarations.some(decl => decl.prop === "border-collapse" && decl.value === "collapse"),
  );
  const markdownTableFallbackRule = markdownTableRules.find(rule =>
    rule.declarations.some(decl => decl.prop === "font-size" && /^max\(var\(--code-font-size,\s*12px\),\s*(?:0)?\.875em\)$/.test(decl.value)),
  );
  const sessionFilesTableRule = sheet
    .findRules(".session-files-markdown table", { media: null })
    .find(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^(?:0)?\.875em$/.test(decl.value)));
  assert.ok(baseMarkdownTableRule, "须存在基础 .markdown table 规则以验证层叠顺序");
  assert.ok(markdownTableFallbackRule);
  assert.ok(sessionFilesTableRule);
  const globalMarkdownCodeSelectors = [
    ".markdown code",
    ".code-block pre",
    ".tool-output",
    ".approval-command-code",
    ".appearance-code-preview",
  ];
  const globalMarkdownCodeRules = globalMarkdownCodeSelectors.map(selector => {
    const matched = sheet
      .findRules(selector, { media: null })
      .filter(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^var\(--code-font-size,\s*12px\)$/.test(decl.value)));
    assert.ok(matched.length > 0, `缺少全局代码字号规则：${selector}`);
    return matched.at(-1);
  });
  const sessionFilesCodeSelectors = [
    ".markdown.session-files-markdown code",
    ".markdown.session-files-markdown .code-block pre",
    ".markdown.session-files-markdown a.message-file-reference.message-file-reference--code",
  ];
  const sessionFilesCodeRules = sessionFilesCodeSelectors.map(selector => {
    const matched = sheet
      .findRules(selector, { media: null })
      .filter(rule => rule.declarations.some(decl => decl.prop === "font-size" && /^(?:0)?\.92em$/.test(decl.value)));
    assert.ok(matched.length > 0, `缺少文件查看器代码相对字号规则：${selector}`);
    return matched.at(-1);
  });
  assert.ok(sheet.hasDeclaration(".session-files-markdown", "font-size", /^var\(--file-reading-font-size,\s*13px\)$/, { media: null }));
  assert.equal(
    sheet.findRules(/\.session-files-markdown\s+h[1-6]\b/).length,
    0,
    "文件 Markdown 标题应直接继承 .markdown 的 1.5/1.25/1.125/1em 比例，不再使用旧版覆写",
  );
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .code-block pre code", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .code-header", "font-size", /^(?:0)?\.85em$/, { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .copy-code", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .attachment-placeholder", "font-size", /^(?:0)?\.85714em$/, { media: null }));
  assert.ok(sheet.hasDeclaration(".markdown.session-files-markdown .markdown-deferred", "font-size", /^(?:0)?\.85714em$/, { media: null }));
  assert.ok(
    markdownTableFallbackRule.order > baseMarkdownTableRule.order,
    "会话 Markdown 表格兜底规则须覆写基础 0.85714rem 规则",
  );
  assert.ok(
    markdownTableFallbackRule.order < sessionFilesTableRule.order,
    "会话 Markdown 表格规则须位于文件查看器 .session-files-markdown table 之前",
  );
  const globalMarkdownCodeMaxOrder = Math.max(...globalMarkdownCodeRules.map(rule => rule.order));
  const sessionFilesCodeMinOrder = Math.min(...sessionFilesCodeRules.map(rule => rule.order));
  assert.ok(
    sessionFilesCodeMinOrder > globalMarkdownCodeMaxOrder,
    "文件 Markdown 代码相对字号规则须位于全局 .markdown code 规则之后，确保完全跟随 --file-reading-font-size",
  );
  assert.ok(sheet.hasDeclaration(".appearance-screen .appearance-reading-font-hint > .text-button", "font-size", "inherit", { media: null }));
  assert.ok(sheet.hasAnyDeclaration(null, "--settings-control-height", "36px", { media: null }));
  assert.ok(sheet.hasDeclaration(".session-related-menu", "font-size", "var(--menu-font-size)", { media: null }));
  assert.ok(sheet.hasDeclaration(".session-related-menu-heading", "font-size", "var(--menu-description-font-size)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(
      ".session-related-menu-item.session-related-menu-heading-action",
      "font-size",
      "var(--menu-description-font-size)",
      { media: null },
    ),
  );
  assert.equal(
    sheet.hasAnyDeclaration(
      /\.session-related-menu-item\.session-related-menu-thread/,
      "font-size",
      /^calc\(var\(--font-size\)\s*-\s*1px\)$/,
    ),
    false,
  );
  const mobileMedia = { media: "(max-width: 760px)" };
  assert.ok(
    sheet.hasDeclaration(".session-tools-heading", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading", "padding-inline", "12px 8px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading-copy", "gap", "3px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-heading-location", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "--ui-button-height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "--ui-button-pad-x", "5px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "min-width", "48px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "min-height", "32px", mobileMedia)
      && sheet.hasDeclaration(".session-tools-back", "padding", "0 5px", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".question-card .approval-actions button", "height", "32px", { media: null })
      && sheet.hasDeclaration(".question-card .approval-actions button", "min-height", "32px", { media: null }),
  );
  for (const selector of [".question-card .question-options .question-option", ".question-option"]) {
    assert.ok(
      sheet.hasDeclaration(selector, "height", "auto", { media: null })
        && sheet.hasDeclaration(selector, "min-height", "34px", { media: null })
        && sheet.hasDeclaration(selector, "white-space", "normal", { media: null }),
    );
  }
  assert.ok(sheet.findRules(/\.async-question-option\.is-checked/).length > 0);
});


test("聊天、设置及定时任务的模型菜单统一最小宽度 250px 与 350px 自适应上限", async () => {
  assert.equal(MODEL_MENU_MIN_WIDTH, 250);
  assert.equal(MODEL_MENU_MAX_WIDTH, 350);

  // 1) 输入区模型菜单（桌面、手机与极窄视口）
  const runFitComposer = async viewportWidth => {
    const effort = { style: { setProperty() {} } };
    const menu = {
      id: "model-settings",
      hidden: false,
      style: {},
      dataset: {},
      getBoundingClientRect: () => ({ width: 250, height: 260 }),
      querySelector: selector => (selector === ".effort-options" ? effort : null),
    };
    const anchor = { getBoundingClientRect: () => ({ top: 400, bottom: 432, left: 20, right: 120, width: 100, height: 32 }) };
    const loader = createHarnessModuleLoader({
      globals: {
        window: { innerWidth: viewportWidth, innerHeight: 800, visualViewport: null },
      },
    });
    try {
      const { fitFloatingModelMenu } = await loader.importModule("features/composer/composer-rules.js");
      fitFloatingModelMenu(menu, anchor);
      return menu.style;
    } finally {
      loader.dispose();
    }
  };
  for (const vw of [1280, 390]) {
    const style = await runFitComposer(vw);
    assert.equal(style.width, "max-content", `vw=${vw} 应按内容自适应`);
    assert.equal(style.minWidth, "250px", `vw=${vw} 模型菜单最小宽度应为 250px`);
    assert.equal(style.maxWidth, "350px", `vw=${vw} 模型菜单最大宽度应为 350px`);
  }
  const narrowStyle = await runFitComposer(240);
  assert.equal(narrowStyle.minWidth, "224px", "极窄视口须保留两侧各 8px 安全边距");
  assert.equal(narrowStyle.maxWidth, "224px");

  // 2) 公共 Popup（设置/定时任务模型菜单使用 configureModelMenuWidth）
  const runFitPopup = async (triggerConfig, viewportWidth) => {
    const dom = createDomEnv({ width: viewportWidth, height: 800 });
    const loader = createHarnessModuleLoader({
      globals: { document: dom.document, window: dom.window },
      mocks: { "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) } },
    });
    try {
      const popupMod = await loader.importModule("ui/popup.js");
      const node = dom.element("div", "ui-popup");
      node.rect = { width: 250, height: 200, left: 0, top: 0, right: 250, bottom: 200 };
      const trigger = Object.assign(dom.element("button"), {
        rect: { top: 100, bottom: 136, left: 40, right: 280, width: 240, height: 36 },
        ...triggerConfig,
      });
      dom.document.body.append(trigger, node);
      popupMod.setActivePopup({ node, trigger, position: null, submenu: null });
      popupMod.fitPopup();
      return node.style;
    } finally {
      loader.dispose();
    }
  };
  const modelTrigger = configureModelMenuWidth({ searchMode: "auto" });
  const popupDesktop = await runFitPopup(modelTrigger, 1280);
  assert.equal(popupDesktop.width, "max-content");
  assert.equal(popupDesktop.minWidth, "250px");
  assert.equal(popupDesktop.maxWidth, "350px");
  const popupUltraNarrow = await runFitPopup(modelTrigger, 240);
  assert.equal(popupUltraNarrow.minWidth, "224px");
  assert.equal(popupUltraNarrow.maxWidth, "224px");
  // 未设 popupMaxWidth 的自适应菜单（如会话类型）仍保持原视口可用上限
  const backendPopup = await runFitPopup({ popupWidth: 200, popupAutoWidth: true }, 1280);
  assert.equal(backendPopup.minWidth, "200px");
  assert.equal(backendPopup.maxWidth, "1264px");

  // 右键指针锚定在整行/大图触发器（如 680px 宽文件行）上时，不得继承整行 box.width 把菜单无意义拉宽
  const runContextPopup = async ({
    triggerConfig = {},
    position = { x: 260, y: 120 },
    scrollerRect = null,
    hiddenAncestor = false,
    inertAncestor = false,
  } = {}) => {
    const dom = createDomEnv({ width: 1280, height: 800 });
    const loader = createHarnessModuleLoader({
      globals: { document: dom.document, window: dom.window },
      mocks: { "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) } },
    });
    try {
      const popupMod = await loader.importModule("ui/popup.js");
      const node = dom.element("div", "ui-popup");
      node.rect = { width: 172, height: 42, left: 0, top: 0, right: 172, bottom: 42 };
      const host = dom.element("div", scrollerRect ? "session-tools-file-list" : "");
      if (scrollerRect) host.rect = scrollerRect;
      if (hiddenAncestor) host.hidden = true;
      if (inertAncestor) host.inert = true;
      const trigger = Object.assign(dom.element("button"), {
        rect: { top: 100, bottom: 130, left: 40, right: 720, width: 680, height: 30 },
        ...triggerConfig,
      });
      host.append(trigger);
      dom.document.body.append(host, node);
      popupMod.setActivePopup({ node, trigger, position, submenu: null });
      popupMod.fitPopup();
      return { style: node.style, closed: popupMod.activePopup === null ? 1 : 0 };
    } finally {
      loader.dispose();
    }
  };
  const pointerContext = await runContextPopup({ triggerConfig: { popupWidth: 172 } });
  assert.equal(pointerContext.style.width, "172px", "指针右键菜单只按偏好宽度排版，不拉伸到 680px 整行宽");
  const autoFileContext = await runContextPopup({ triggerConfig: { popupWidth: 172, popupAutoWidth: true }, position: null });
  assert.equal(autoFileContext.style.width, "max-content");
  assert.equal(autoFileContext.style.minWidth, "172px", "键盘打开文件右键菜单也保持紧凑自适应宽度");
  const scrolledOut = await runContextPopup({ scrollerRect: { top: 140, bottom: 700, left: 0, right: 800 } });
  assert.equal(scrolledOut.closed, 1, "文件行滚出 .session-tools-file-list 可视区时自动关闭右键菜单");
  const hiddenView = await runContextPopup({ hiddenAncestor: true });
  assert.equal(hiddenView.closed, 1, "所属标签视图隐藏时自动关闭右键菜单");
  const inertView = await runContextPopup({ inertAncestor: true });
  assert.equal(inertView.closed, 1, "所属列表容器进入 inert 惰性态时自动关闭右键菜单");

  // role="treeitem" 打开与关闭上下文菜单不得污染其 aria-expanded / aria-controls / aria-label
  {
    const dom = createDomEnv({ width: 1280, height: 800 });
    const loader = createHarnessModuleLoader({
      globals: { document: dom.document, window: dom.window },
      mocks: { "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) } },
    });
    try {
      const popupMod = await loader.importModule("ui/popup.js");
      const trigger = dom.element("button");
      trigger.setAttribute("role", "treeitem");
      trigger.setAttribute("aria-selected", "false");
      trigger.popupLabel = "AGENTS.md 文件操作";
      trigger.menuOptions = [{ value: "openPreviewWindow", label: "在独立窗口中打开", action() {} }];
      dom.document.body.append(trigger);
      popupMod.openPopup(trigger, { position: { x: 100, y: 120 }, focus: false });
      assert.equal(trigger.hasAttribute("aria-expanded"), false, "treeitem 打开右键菜单不得写入 aria-expanded");
      assert.equal(trigger.hasAttribute("aria-controls"), false, "treeitem 打开右键菜单不得写入 aria-controls");
      assert.equal(popupMod.activePopup.node.getAttribute("aria-label"), "AGENTS.md 文件操作");
      popupMod.closePopup(false, { immediate: true });
      assert.equal(trigger.hasAttribute("aria-expanded"), false, "treeitem 关闭右键菜单后不得残留 aria-expanded=false");
    } finally {
      loader.dispose();
    }
  }

  // 3) 真实挂载设置与定时任务 4 个模块，核对全部 5 处模型菜单触发器均应用统一宽度配置
  {
    const assertModelMenuWidth = (trigger, name) => {
      assert.ok(trigger, `应能挂载并找到模型触发器：${name}`);
      assert.equal(trigger.popupWidth, MODEL_MENU_MIN_WIDTH, `${name} 须设置统一最小宽度`);
      assert.equal(trigger.popupMaxWidth, MODEL_MENU_MAX_WIDTH, `${name} 须设置统一最大宽度`);
      assert.equal(trigger.popupAutoWidth, true, `${name} 须开启自适应宽度`);
    };
    const env = createDomEnv({ width: 1280, height: 800 });
    const select = selectComponentHarness();
    const sharedSettingsStub = {
      ready: true,
      revision: 1,
      epoch: "ep-1",
      error: "",
      settings: {
        conversationNaming: { enabled: true, refresh: false, instanceId: "codex:local", model: "gpt-5", maxTitleChars: 24, systemPrompt: "" },
        promptOptimization: { instanceId: "codex:local", model: "gpt-5", reasoningEffort: "medium", style: "concise", includeRecentContext: false, prompts: { concise: "p" } },
      },
    };
    const menuLoader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        matchMedia: env.window.matchMedia,
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        ResizeObserver: class { observe() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        localStorage: storage(),
        sessionStorage: storage(),
        location: new URL("http://127.0.0.1:45222/"),
        history: env.window.history,
      },
      mocks: {
        "ui/dom.js": {
          $: (sel, root) => root?.querySelector?.(sel) ?? env.document.querySelector(sel),
          element: env.element,
          button: (text, label, onClick, cls) => {
            const b = env.element("button", cls, text);
            if (label) b.setAttribute("aria-label", label);
            if (onClick) b.onclick = onClick;
            return b;
          },
        },
        "ui/button.js": createButtonMock(env.element),
        "ui/icons.js": {
          icon: name => env.element("span", `ui-icon ui-icon--${name}`, name),
          promptOptimizationIcon: () => env.element("span", "opt-icon"),
        },
        "ui/select.js": {
          selectControl: (id, label, options, value, cls) => {
            const c = env.element("button", `select-trigger ${cls || ""}`.trim());
            if (id) c.id = id;
            if (label) c.setAttribute("aria-label", label);
            c.selectOptions = options || [];
            c.value = value ?? "";
            return c;
          },
          setSelectOptions: (c, options, value) => { c.selectOptions = options || []; if (value !== undefined) c.value = value; },
          setSelectValue: (c, value) => { c.value = value; },
        },
        "ui/switch.js": {
          createSwitch: ({ checked = false, ariaLabel = "" } = {}) => {
            const s = env.element("input", "ui-switch");
            s.type = "checkbox";
            s.checked = Boolean(checked);
            if (ariaLabel) s.setAttribute("aria-label", ariaLabel);
            return s;
          },
          setSwitchState: (s, { checked } = {}) => { if (checked !== undefined) s.checked = Boolean(checked); },
        },
        "ui/badge.js": { createBadge: ({ label = "" } = {}) => env.element("span", "ui-badge", label), setBadgeVariant() {} },
        "ui/segmented.js": {
          createSegmented: (opts = {}) => ({
            root: env.element("div"),
            items: (opts.items || opts.options || []).map(() => env.element("button")),
            setValue() {},
            setDisabled() {},
          }),
        },
        "ui/datetime.js": {
          closeDateTimePicker() {},
          createDateTimePicker: () => env.element("div", "ui-datetime"),
          setDateTimeInvalid() {},
          setDateTimePresets() {},
          setDateTimeValue() {},
        },
        "ui/input.js": {
          ...(await import("../../assets/harness/ui/input.js")),
          createTextInput: ({ id = "" } = {}) => Object.assign(env.element("input"), id ? { id } : {}),
          createTextarea: ({ id = "" } = {}) => Object.assign(env.element("textarea"), id ? { id } : {}),
          createSearchInput: () => ({ root: env.element("div"), input: env.element("input"), sync() {} }),
          createUnitInput: ({ id = "" } = {}) => ({ root: env.element("div"), input: Object.assign(env.element("input"), id ? { id } : {}), setError() {} }),
        },
        "ui/state-block.js": { createStateBlock: () => env.element("div", "ui-state-block"), syncStateStage() {} },
        "ui/dialog.js": {
          confirmAction: async () => true,
          openSettingsPrompt: async () => null,
          createModalDialog: ({ id = "" } = {}) => {
            const dialog = env.element("div", "ui-modal");
            if (id) dialog.id = id;
            const body = env.element("div");
            const foot = env.element("div");
            const closeButton = env.element("button");
            dialog.append(body, foot);
            dialog.close = () => { dialog.isConnected = false; };
            return {
              dialog,
              body,
              foot,
              closeButton,
              open: () => { env.document.body.append(dialog); },
              requestClose: () => { dialog.isConnected = false; },
            };
          },
        },
        "ui/notice.js": { notice() {} },
        "ui/popup.js": createPopupMock(),
        "ui/tooltip.js": { bindRichTooltip: () => () => {} },
        "platform.js": createPlatformMock({ isAndroidContainer: () => false }),
        "core/actions.js": createActionsMock(),
        "core/pane-registry.js": {
          ...(await import("../../assets/harness/core/pane-registry.js")),
          getAllRegisteredConversationPanes: () => [],
          getConversationPanesForThread: () => [],
          getMainConversationPane: () => null,
          readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }),
        },
        "core/state.js": createStateMock({
          connected: true,
          session: {
            device: { id: "dev-menu-width" },
            readOnly: false,
            capabilities: { promptOptimizationSettings: true, scheduledTasks: true },
          },
          sidebar: { threads: [], projects: [], preferences: { mode: "list" } },
        }),
        "features/main-navigation.js": { isElvesClient: () => true, showConversationPage: () => true },
        "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "dev-menu-width" }),
        "features/session/instances.js": {
          sessionInstances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }],
          sessionTypes: [],
          activeInstanceId: () => "codex:local",
          conversationInstanceId: () => "codex:local",
          enabledInstanceIds: () => ["codex:local"],
          availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }],
          installedSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }],
          sessionInstanceEnabled: () => true,
          applySessionInstances() {},
          sessionInstanceInfo: () => ({ id: "codex:local", backend: "codex", label: "Codex", ready: true }),
          instancePickerOptions: () => [{ value: "codex:local", label: "Codex", icon: "codex" }],
        },
        "features/session/instance-catalog.js": {
          applySessionPreferences() {},
          loadSessionInstances: async () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }],
          setInstanceDisplay: async () => {},
          renderSessionInstances() {},
        },
        "features/session/thread-cache.js": createThreadCacheMock({ readCachedInstanceModels: () => null }),
        "features/settings/shared-state.js": {
          sharedSettingsState: sharedSettingsStub,
          sharedSettingsWritable: () => true,
          subscribeSharedSettings: () => () => {},
        },
        "features/settings/instance-settings-cache.js": {
          abortInstanceSettingsRead() {},
          cachedInstanceSettings: () => null,
          hydratePersistedInstanceSettings: async () => null,
          instanceSettingsIdentity: (id, section) => `${id}:${section}`,
          invalidateInstanceSettings() {},
          purgeInstanceSettings() {},
          readInstanceSettings: async (_id, _section, opts = {}) => {
            const res = {
              ok: true,
              instanceId: "codex:local",
              backend: "codex",
              readOnly: false,
              revision: "r1",
              preferenceRevision: "p1",
              models: [{ model: "gpt-5", displayName: "GPT-5" }],
              settings: {
                hiddenModelIds: [],
                todo: true,
                memories: false,
                multiAgent: false,
                goals: false,
                ultraReasoningEnabled: false,
                compactionModelEnabled: true,
                compactionModel: "gpt-5",
                compactionModelMode: "auto",
              },
              extraSettings: [{
                id: "compactionModel",
                group: "缓存与压缩",
                kind: "enum",
                label: "手动压缩模型",
                description: "指定手动压缩使用的模型",
                readOnly: false,
                enabledKey: "compactionModelEnabled",
                modeKey: "compactionModelMode",
                modeOptions: [{ value: "auto", label: "自动" }],
                options: [{ value: "session", label: "跟随会话模型" }, { value: "gpt-5", label: "GPT-5" }],
              }],
            };
            opts?.onUpdate?.(res);
            return res;
          },
          storeInstanceSettings() {},
          syncInstanceCatalogAndStore: async (_id, _section, value) => value,
          settingsEnvironments: async () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }],
          settingsPageCache: () => ({ get: () => null, set() {}, delete() {}, clear() {} }),
        },
        "features/settings/instance-api-settings.js": { mountInstanceApiSettings: () => ({ dispose() {} }) },
        "features/api.js": {
          api: async path => {
            if (path === "/api/settings/prompt-optimization") {
              return { defaults: { instanceId: "codex:local", model: "gpt-5", reasoningEffort: "medium", style: "concise", includeRecentContext: false, prompts: { concise: "p" } } };
            }
            if (path === "/api/settings/environments") {
              return { instances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, enabled: true }] };
            }
            if (path === "/api/models" || path.startsWith("/api/models?")) {
              return { models: [{ id: "gpt-5", label: "GPT-5" }] };
            }
            if (path === "/api/settings/instances") {
              return {
                instances: [{
                  id: "codex:local",
                  backend: "codex",
                  label: "Codex",
                  ready: true,
                  installed: true,
                  enabled: true,
                  revision: "r1",
                  settings: { compactionModelEnabled: true, compactionModel: "gpt-5", compactionModelMode: "auto" },
                  options: [{
                    id: "compactionModel",
                    section: "general",
                    kind: "enum",
                    label: "手动压缩模型",
                    enabledKey: "compactionModelEnabled",
                    modeKey: "compactionModelMode",
                    modeOptions: [{ value: "auto", label: "自动" }],
                    options: [{ value: "session", label: "跟随会话模型" }, { value: "gpt-5", label: "GPT-5" }],
                  }],
                }],
              };
            }
            if (path === "/api/scheduled-tasks") return { tasks: [] };
            return { ok: true };
          },
        },
      },
    });
    try {
      // 3.1 instance-settings.js：显示模型触发器 + 手动压缩模型选择器（2 处）
      const instSettingsMod = await menuLoader.importModule("features/settings/instance-settings.js");
      const instHost = env.element("div");
      env.document.body.append(instHost);
      const instView = instSettingsMod.mountInstanceSettingsPage({
        page: instHost,
        section: "general",
        getSelectedInstance: () => "codex:local",
        setSelectedInstance: noop,
      });
      await instView.show(true);
      await flushMicrotasks();
      assertModelMenuWidth(instHost.querySelector("#settings-general-hiddenModelIds"), "instance-settings 显示模型");
      assertModelMenuWidth(instHost.querySelector(".instance-setting-compaction-model-select"), "instance-settings 手动压缩模型");
      instView.dispose();

      // 3.2 conversation-naming.js：命名模型选择器（1 处）
      const namingMod = await menuLoader.importModule("features/settings/conversation-naming.js");
      const namingHost = env.element("div");
      env.document.body.append(namingHost);
      const namingView = namingMod.mountConversationNaming(namingHost);
      assertModelMenuWidth(namingHost.querySelector("#conversation-naming-model"), "conversation-naming 命名模型");
      namingView?.dispose?.();

      // 3.3 prompt-optimization.js：优化模型选择器（1 处）
      const promptOptMod = await menuLoader.importModule("features/composer/prompt-optimization.js");
      await promptOptMod.openPromptOptimizationSettings();
      await flushMicrotasks();
      assertModelMenuWidth(env.document.body.querySelector("#prompt-optimization-model"), "prompt-optimization 优化模型");
      promptOptMod.promptOptimizationSettingsDialog?.close?.();

      // 3.4 scheduled-tasks.js：定时任务请求模型选择器（1 处）
      const scheduledMod = await menuLoader.importModule("features/scheduled-tasks.js");
      const scheduledHost = env.element("div");
      env.document.body.append(scheduledHost);
      const scheduledPage = scheduledMod.mountScheduledTasksPage(scheduledHost);
      assertModelMenuWidth(scheduledHost.querySelector("#scheduled-model"), "scheduled-tasks 请求模型");
      if (typeof scheduledPage === "function") scheduledPage();
      else scheduledPage?.dispose?.();
    } finally {
      menuLoader.dispose();
    }
  }
});


// ============================================================================
// 测试用例 T43 ~ T93（标题与顺序与 HEAD 100% 逐字一致）
// ============================================================================

test("Claude 权限待生效时说明实际权限和原因，不阻断消息或继续选择", async () => {
  const h = await composerPermissionHarness({ backend: "claude" });
  h.context.thread.permissionMode = "plan";
  h.context.thread.nativeSettings = {
    permissionMode: "acceptEdits",
    changes: { permissionMode: { requested: "plan", state: "pending", reason: "原生正在等待审批" } },
  };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "true");
  assert.equal(h.button.disabled, false);
  assert.match(h.button.title, /待生效/);
  assert.match(h.button.title, /接受编辑/);
  assert.match(h.button.title, /已选“计划”/);
  assert.match(h.button.title, /当前“接受编辑”/);
  assert.match(h.button.popupNote, /原生正在等待审批/);
  assert.equal(h.context.permissionWrites.size, 0);
  h.context.thread.nativeSettings = {
    permissionMode: "plan",
    changes: { permissionMode: { requested: "plan", state: "applied" } },
  };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.doesNotMatch(h.button.popupNote, /待生效/);
});


test("Claude 未切换权限或原生已应用时不显示待生效说明", async () => {
  const h = await composerPermissionHarness({ backend: "claude" });
  h.context.thread.permissionMode = "bypassPermissions";
  // 只有目标值和原生值不同，但没有实际切换记录时不显示待生效。
  h.context.thread.nativeSettings = { permissionMode: "acceptEdits" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.equal(h.button.popupNote, "“绕过权限”仅在该实例 CLI 支持且已允许时显示");
  assert.doesNotMatch(h.button.title, /待生效/);
  // 即使残留 pending 记录，原生已经达到目标时也不能继续显示等待说明。
  h.context.thread.nativeSettings = {
    permissionMode: "bypassPermissions",
    changes: {
      permissionMode: {
        requested: "bypassPermissions",
        state: "pending",
        reason: "当前轮次尚未结束，绕过权限将在会话空闲后自动应用",
      },
    },
  };
  h.context.updateComposerPermissions();
  assert.equal(h.button.dataset.permissionPending, "false");
  assert.equal(h.button.popupNote, "“绕过权限”仅在该实例 CLI 支持且已允许时显示");
  assert.doesNotMatch(h.button.title, /待生效/);
});


test("Claude 权限保存分别提示立即生效与等待原生安全切换", async () => {
  for (const immediate of [true, false]) {
    const h = await composerPermissionHarness({ backend: "claude" });
    h.context.updateComposerPermissions();
    h.context.mutate = async (_action, payload) => ({
      ...payload,
      permissionRevision: 2,
      appliesTo: immediate ? "immediate" : "whenReady",
      permissionPending: !immediate,
    });
    h.button.value = "plan";
    await h.context.changeComposerPermissions();
    assert.match(h.notices.at(-1)[0], immediate ? /已生效/ : /等待原生可安全切换/);
    assert.equal(h.context.permissionWrites.size, 0);
  }
});


test("新会话权限保留在本实例草稿中，执行与已有队列均允许保存后续权限", async () => {
  const h = await composerPermissionHarness({ creating: true });
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "configured");
  h.button.value = "guardian-approvals";
  await h.context.changeComposerPermissions();
  assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), "guardian-approvals");
  assert.equal(h.requests.length, 0, "新建草稿选择不能提前写入全局配置或原生会话");
  h.context.creating = false;
  h.setActive(true);
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, false);
  h.setActive(false);
  h.context.thread.queuedMessages = [{ id: "awaiting" }];
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, false);
  h.context.thread.queuedMessages = [];
  h.context.pending = { state: "unknown" };
  h.context.updateComposerPermissions();
  assert.equal(h.button.disabled, true);
});


test("新建及已有会话的权限按钮单击只切换一次，鼠标和键盘均可打开并选择", async () => {
  for (const backend of ["codex", "claude"]) {
    for (const creating of [true, false]) {
      const h = await composerPermissionHarness({ backend, creating, withRealComposerBtn: true });
      const reads = [];
      // 设缓存为 error 态，避免第一次 updateComposerPermissions 静默拉取，且让后续每次 click/keydown 显式触发真实 API 读取以验证触发次数。
      if (backend === "claude") {
        h.context.instancePermissionCatalogs.set("claude:wsl:fixture", {
          scope: "device-a",
          modes: [],
          defaultMode: "",
          error: "pending-explicit",
        });
      }
      h.context.api = async (_path, body) => {
        reads.push(body.instanceId);
        throw new Error("read-probe");
      };
      const control = h.button;
      h.context.updateComposerPermissions();
      assert.equal(control.disabled, false, `${backend} ${creating ? "新建" : "已有"}会话可操作`);
      control.click();
      await flushMicrotasks();
      assert.equal(h.select.activePopup()?.trigger, control, "单击后菜单必须保持打开");
      assert.equal(h.select.opened.length, 1, "单次点击只能切换一次");
      assert.equal(reads.length, backend === "claude" ? 1 : 0);
      control.click();
      await flushMicrotasks();
      assert.equal(h.select.activePopup(), null, "再次单击关闭菜单");
      control.onkeydown({ key: "ArrowDown", preventDefault() {} });
      await flushMicrotasks();
      assert.equal(h.select.activePopup()?.trigger, control, "键盘仍可打开菜单");
      assert.equal(reads.length, backend === "claude" ? 3 : 0);
      if (backend === "claude") {
        h.context.instancePermissionCatalogs.set("claude:wsl:fixture", {
          scope: "device-a",
          modes: ["default", "acceptEdits", "plan"],
          loadedAt: Date.now(),
        });
        h.context.updateComposerPermissions();
      }
      const mode = backend === "claude" ? "acceptEdits" : "guardian-approvals";
      assert.equal(h.select.commitSelectValue(control, mode), true);
      await flushMicrotasks();
      assert.equal(control.value, mode);
      assert.equal(h.requests.length, creating ? 0 : 1);
      if (creating) assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
    }
  }
});


test("Codex 四种权限选择后编辑区入口同步图标和短标题，重复选择不重新保存", async () => {
  const h = await composerPermissionHarness({ creating: true, withRealComposerBtn: true });
  const control = h.button;
  h.context.updateComposerPermissions();
  for (const [mode, iconName, label] of [
    ["auto", "permissionAsk", "请求批准"],
    ["guardian-approvals", "shield", "帮我批准"],
    ["full-access", "permissionFull", "完全访问"],
    ["configured", "settings", "自定义"],
  ]) {
    assert.equal(h.select.commitSelectValue(control, mode), true);
    await flushMicrotasks();
    assert.deepEqual(control.children.map(node => node.textContent), [iconName, label, "chevron"]);
    assert.equal(control.dataset.permissionMode, mode);
    assert.equal(h.select.commitSelectValue(control, mode), false);
    assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
  }
  assert.equal(h.requests.length, 0);
});


test("Claude 菜单按 CLI 和原生会话开放能力筛选模式", async () => {
  const h = await composerPermissionHarness({ backend: "claude" });
  h.context.instancePermissionCatalogs.set("claude:wsl:fixture", {
    scope: "device-a",
    modes: ["manual", "acceptEdits", "plan", "bypassPermissions"],
    loadedAt: Date.now(),
  });
  h.context.thread.permissionModes = ["default", "acceptEdits", "plan"];
  h.context.updateComposerPermissions();
  assert.equal(h.button.popupWidth, 340);
  assert.equal(h.button.popupTitle, "");
  assert.equal(h.button.popupHelp, null);
  assert.equal(h.button.popupNotePosition, "top");
  assert.deepEqual(Array.from(h.button.options, option => option.value), ["manual", "acceptEdits", "plan"]);
  h.context.creating = true;
  h.context.updateComposerPermissions();
  assert.ok(h.button.options.some(option => option.value === "bypassPermissions"));
});


test("Claude 菜单只提供五种 App 模式，手动别名只显示一次，旧值仅兼容保存记录", () => {
  assert.deepEqual(permissionOptions("claude").map(option => [option.value, option.label, option.icon]), [
    ["default", "手动", "claudeManual"],
    ["acceptEdits", "接受编辑", "claudeEdits"],
    ["plan", "计划", "claudePlan"],
    ["auto", "自动", "claudeAuto"],
    ["bypassPermissions", "绕过权限", "claudeBypass"],
  ]);
  assert.deepEqual(permissionOptions("claude", ["manual", "default", "plan"]).map(option => option.value),
    ["default", "plan"]);
  assert.deepEqual(permissionOptions("claude", ["manual", "plan"]).map(option => option.value), ["manual", "plan"]);
  for (const mode of ["configured", "manual", "dontAsk"]) assert.equal(permissionModeKnown("claude", mode), true);
  assert.equal(permissionLabel("claude", "manual"), "手动");
  assert.equal(permissionModeKnown("claude", "full-access"), false);
});


test("Claude 入口按原生实际模式和实例默认显示，不写入隐式权限覆盖", async () => {
  const h = await composerPermissionHarness({ backend: "claude" });
  h.context.thread.nativeSettings = { permissionMode: "acceptEdits" };
  h.context.instancePermissionCatalogs.get("claude:wsl:fixture").defaultMode = "plan";
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "acceptEdits");
  assert.match(h.attributes.get("aria-label"), /接受编辑/);
  h.context.thread.permissionMode = "configured";
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "acceptEdits", "配置继承会话仍以原生实际模式为准");
  h.context.creating = true;
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "plan", "新建草稿显示所选实例配置");
  assert.equal(h.context.draftPermissionChoices.size, 0);
  assert.equal(h.requests.length, 0);
  h.context.thread.permissionMode = "dontAsk";
  h.context.thread.permissionRevision = 5;
  h.context.creating = false;
  h.context.updateComposerPermissions();
  assert.equal(h.button.value, "", "旧 CLI 专有模式保留占位，不伪装为手动或绕过权限");
  assert.equal(h.context.permissionSelections.get("thread-a").mode, "dontAsk");
  assert.equal(h.button.options.some(option => ["dontAsk", "configured", ""].includes(option.value)), false);
});


test("Claude 五种模式选择后入口同步原生图标和标题", async () => {
  const h = await composerPermissionHarness({ backend: "claude", creating: true, withRealComposerBtn: true });
  const control = h.button;
  h.context.updateComposerPermissions();
  for (const [mode, name, label] of [
    ["acceptEdits", "claudeEdits", "接受编辑"],
    ["plan", "claudePlan", "计划"],
    ["auto", "claudeAuto", "自动"],
    ["bypassPermissions", "claudeBypass", "绕过权限"],
    ["default", "claudeManual", "手动"],
  ]) {
    assert.equal(h.select.commitSelectValue(control, mode), true);
    await flushMicrotasks();
    assert.deepEqual(control.children.map(node => node.textContent), [name, label, "chevron"]);
    assert.equal(control.dataset.permissionMode, mode);
    assert.equal(h.context.draftPermissionChoices.get("$new:fixture"), mode);
  }
  assert.equal(h.requests.length, 0);
});


test("Claude 权限读取失败不自动循环重试，实例不匹配不接收，显式重读可恢复", async () => {
  const h = await composerPermissionHarness({ backend: "claude", creating: true });
  h.context.instancePermissionCatalogs.clear();
  let reads = 0;
  h.context.api = async () => {
    ++reads;
    return {
      instanceId: "claude:wsl:other",
      backend: "claude",
      supportedModes: ["bypassPermissions"],
      settings: { permissionMode: "bypassPermissions" },
    };
  };
  h.context.updateComposerPermissions();
  await h.context.instancePermissionReads.get("claude:wsl:fixture");
  assert.equal(reads, 1);
  assert.equal(h.button.value, "");
  assert.equal(h.button.options.length, 0);
  assert.match(h.notices.at(-1)[0], /不匹配/);
  h.context.updateComposerPermissions();
  await Promise.resolve();
  assert.equal(reads, 1, "失败后的页面刷新不得形成读取循环");
  h.context.api = async (_, body) => {
    ++reads;
    return {
      instanceId: body.instanceId,
      backend: "claude",
      supportedModes: ["manual", "acceptEdits", "plan"],
      settings: { permissionMode: "manual" },
    };
  };
  await h.context.loadInstancePermissionCatalog("claude:wsl:fixture");
  assert.equal(reads, 2);
  assert.equal(h.button.value, "manual");
  assert.match(h.attributes.get("aria-label"), /手动/);
});


test("权限选择器可保留未确认占位，显式选择才触发 change", () => {
  const h = selectComponentHarness();
  const control = h.selectControl("permission", "权限", permissionOptions("claude"), "default");
  control.selectAllowEmpty = true;
  h.setSelectValue(control, "");
  assert.equal(control.value, "");
  assert.equal(control.events.length, 0);
  assert.equal(h.commitSelectValue(control, "plan"), true);
  assert.equal(control.value, "plan");
  assert.equal(control.events.length, 1);
});


test("权限入口紧邻加号，手机固定图标宽度且底栏强制单行", async () => {
  const devServerSrc = await readFile(new URL("../dev-harness.mjs", import.meta.url), "utf8");
  assert.match(devServerSrc, /"\/api\/settings\/permissions"/);

  // 1) 真实调用 createComposerDom 验证权限按钮挂载在 addBtn 紧邻其后（无权限能力时不插入）
  {
    const env = createDomEnv({ width: 390, height: 844 });
    const composerLoader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { $: () => null, element: env.element, button: () => env.element("button") },
        "ui/icons.js": {
          icon: name => env.element("span", `ui-icon ui-icon--${name}`, name),
          promptOptimizationIcon: () => env.element("span", "opt-icon"),
        },
        "ui/select.js": {
          ...(await import("../../assets/harness/ui/select.js")),
          selectControl: (id, label, options, value, cls) => {
            const btn = env.element("button", `select-trigger ${cls || ""}`.trim());
            if (id) btn.id = id;
            if (label) btn.setAttribute("aria-label", label);
            btn.selectOptions = options;
            btn.value = value;
            return btn;
          },
        },
        "features/composer/prompt-optimization-icon.js": { promptOptimizationIcon: () => env.element("span", "opt-icon") },
      },
    });
    try {
      const { createComposerDom } = await composerLoader.importModule("features/composer/composer-dom.js");
      const withPerm = createComposerDom({ pane: { root: env.element("div") }, semanticIds: true, capabilities: { permissions: true } }).dom;
      const controls = withPerm.form.querySelector(".composer-controls");
      assert.ok(controls && withPerm.permissionsBtn, "开启 permissions 能力时应渲染权限按钮");
      assert.equal(controls.children[0], withPerm.addBtn, "加号按钮应位于控制区首位");
      assert.equal(controls.children[1], withPerm.permissionsBtn, "权限入口必须紧邻加号按钮");
      assert.equal(controls.children[2], withPerm.optimizeBtn);

      const withoutPerm = createComposerDom({ pane: { root: env.element("div") }, semanticIds: false, capabilities: { permissions: false } }).dom;
      const controlsNoPerm = withoutPerm.form.querySelector(".composer-controls");
      assert.equal(withoutPerm.permissionsBtn, null);
      assert.equal(controlsNoPerm.children[0], withoutPerm.addBtn);
      assert.equal(controlsNoPerm.children[1], withoutPerm.optimizeBtn);
    } finally {
      composerLoader.dispose();
    }
  }

  // 2) 真实挂载 features/shell.js 验证主会话面板使用 createSessionComposer 挂载输入区
  {
    const env = createDomEnv({ width: 1280, height: 800 });
    const appNode = env.element("div");
    const domBySel = new Map();
    const getSel = sel => {
      if (!domBySel.has(sel)) {
        const el = env.element("div");
        el.id = sel.replace(/^#/, "");
        domBySel.set(sel, el);
      }
      return domBySel.get(sel);
    };
    const fakeCreateSessionComposer = function fakeCreateSessionComposer() {};
    let capturedPanelOptions = null;
    const shellLoader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        matchMedia: env.window.matchMedia,
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        ResizeObserver: class { observe() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        localStorage: storage(),
        sessionStorage: storage(),
        location: new URL("http://127.0.0.1:45222/"),
        history: env.window.history,
      },
      mocks: {
        "ui/dom.js": {
          $: sel => getSel(sel),
          element: env.element,
          button: (text, label, onClick, cls) => {
            const b = env.element("button", cls, text);
            if (label) b.setAttribute("aria-label", label);
            if (onClick) b.onclick = onClick;
            return b;
          },
        },
        "ui/popup.js": createPopupMock(),
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
        "ui/input.js": { ...(await import("../../assets/harness/ui/input.js")), applySearchInput: () => ({ sync() {}, dispose() {} }) },
        "ui/select.js": { ...(await import("../../assets/harness/ui/select.js")), setSelectOptions() {} },
        "ui/motion.js": { ...(await import("../../assets/harness/ui/motion.js")), canAnimateMotion: () => false, waitForMotionEnd: () => null },
        "diagnostics.js": createDiagnosticsMock(),
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")), openVideoPreview: () => ({ close() {} }) },
        "channels.js": {
          ...(await import("../../assets/harness/channels.js")),
          measurementsExcludingOrigin: (_o, list) => list || [],
          prepareRemoteTunnelAccess: async () => {},
          remoteChannelRoutes: () => [],
          requestRemote: async () => ({}),
        },
        "background-tasks.js": {
          ...(await import("../../assets/harness/background-tasks.js")),
          watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose() {}, observe() {} }),
        },
        "features/main-navigation.js": { mainNavigationItems: [], isElvesClient: () => true, showConversationPage: () => true, disposeMainNavigation() {}, mountMainNavigation() {} },
        "features/api.js": { api: async () => ({ ok: true }), operationErrorState: () => null, receiptResultState: () => null, promoteReadPriority() {}, readTurnIndex: async () => ({}), readTurnsAround: async () => ({}), hydrateToolOutput: async () => ({}) },
        "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
        "features/session/login.js": { showLogin() {} },
        "features/session/open-in.js": { clientOpenInContext: () => ({}), applicationIcon: () => env.element("span"), mountWorkspaceOpenIn: () => ({ dispose() {} }), threadOpenInMenu: () => [], fileOpenInMenu: () => [], projectOpenInExplorer: async () => {} },
        "features/composer/session-composer.js": { createSessionComposer: fakeCreateSessionComposer },
        "features/conversation/conversation-pane.js": {
          createSessionPanel: opts => {
            capturedPanelOptions = opts;
            return new Proxy({
              id: "main",
              mode: "main",
              state: { turns: new Map(), selectedId: null, creating: false },
              widthAnchor: { preserve(fn) { fn?.(); }, invalidate() {}, dispose() {} },
              refs: new Proxy({}, { get: () => env.element("div") }),
              elements: { messages: getSel("#messages") },
              dispose() {},
              setThread() {},
            }, { get: (t, p) => (p in t ? t[p] : () => {}) });
          },
        },
        "features/session/lazy-session-tools.js": {
          mountLazySessionTools: () => new Proxy({ hasMobileOverlay: () => false }, { get: (t, p) => (p in t ? t[p] : () => {}) }),
        },
        "session-menu.js": { mountSessionMenu: () => new Proxy({}, { get: () => () => {} }) },
        "platform.js": createPlatformMock(),
      },
    });
    registerCleanup(() => shellLoader.dispose());
    const actionsMod = await shellLoader.importModule("core/actions.js");
    actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
    const stateMod = await shellLoader.importModule("core/state.js");
    stateMod.setSession({ transport: "desktop", readOnly: false, device: { id: "dev-shell", createdAtMs: 1 }, capabilities: {} });
    stateMod.setConnected(true);
    env.document.querySelector = sel => (sel === "#app" ? appNode : getSel(sel));
    const shellMod = await shellLoader.importModule("features/shell.js");
    shellMod.shell();
    assert.equal(capturedPanelOptions?.mode, "main");
    assert.equal(capturedPanelOptions?.mountComposer, fakeCreateSessionComposer, "主会话面板必须挂载统一 createSessionComposer");
  }

  const sheet = loadHarnessCss();
  const mobileMedia = { media: "(max-width: 760px)" };
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar", "gap", "6px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar", "flex-wrap", "nowrap", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar > .composer-controls", "gap", "0", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar > .composer-controls", "flex-wrap", "nowrap", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar .permission-button", "flex", "0 0 28px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar .permission-button", "width", "28px", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar .permission-button", "max-width", "28px", mobileMedia),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-toolbar > .composer-send", "flex", "0 0 auto", mobileMedia)
      && sheet.hasDeclaration(".composer-toolbar > .composer-send", "flex-wrap", "nowrap", mobileMedia),
  );
});

// ---- 夹具 6：真实 features/settings/remote-settings.js（全局指令设置） ----

async function instructionSettingsHarness(api) {
  const select = selectComponentHarness();
  const { element } = select;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: (id, dialog) => dialog?.nodes?.get(id) ?? null, element, button: select.button },
      "ui/icons.js": { icon: name => element("span", "ui-icon", name) },
      "ui/select.js": { setSelectOptions: select.setSelectOptions },
      "ui/dialog.js": { confirmAction: async () => true },
      "core/state.js": { getConnected: () => true, session: { device: { id: "instruction-device" } } },
      "features/session/capabilities.js": { privateInputScope: () => "instruction-device" },
      "features/session/instance-catalog.js": {
        loadSessionInstances: force => api("/api/settings/environments", { force }),
      },
      "features/api.js": { api },
    },
  });
  registerCleanup(() => loader.dispose());
  const { mountRemoteSettings } = await loader.importModule("features/settings/remote-settings.js");
  function mount({ withDetectionControls = false } = {}) {
    const nodes = new Map();
    for (const name of ["content", "status", "save", "reload", "path"]) {
      nodes.set(`#instruction-${name}`, element("input"));
    }
    nodes.get("#instruction-status").textContent = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
    nodes.set("#instruction-instance", select.selectControl("instruction-instance", "会话实例", [], ""));
    if (withDetectionControls) {
      for (const name of ["detect-environments", "environments-status", "environments"]) {
        nodes.set(`#appearance-${name}`, element("div"));
      }
    }
    const dialog = { isConnected: true, nodes };
    const settings = mountRemoteSettings(dialog);
    return {
      dialog,
      settings,
      get: id => nodes.get(`#${id}`),
      async chooseInstance(id) {
        select.commitSelectValue(nodes.get("#instruction-instance"), id);
        await flushMicrotasks();
      },
      edit(text) {
        const input = nodes.get("#instruction-content");
        input.value = text;
        input.oninput();
      },
    };
  }
  return { mount };
}


test("指令保存迟到不能清掉重新打开窗口后的新草稿", async () => {
  const pendingSave = deferred();
  let stored = { content: "旧指令\n", revision: "r1", exists: true, path: "/fixture/AGENTS.md" };
  const h = await instructionSettingsHarness((path, body) => {
    if (path.endsWith("environments")) {
      return Promise.resolve({
        environments: [
          { id: "local", label: "本机" },
          { id: "wsl:claude-us", label: "WSL · claude-us", executables: { claude: "/fixture/bin/claude" } },
          { id: "wsl:unavailable", label: "不可用环境", error: "模拟环境不可用" },
        ],
        instances: [
          { id: "codex:local", label: "Codex · 本机", backend: "codex", environmentId: "local" },
          { id: "claude:wsl:fixture", label: "Claude · WSL · claude-us", backend: "claude", environmentId: "wsl:claude-us" },
          { id: "claude:wsl:unavailable", label: "Claude · 不可用环境", backend: "claude", environmentId: "wsl:unavailable" },
        ],
      });
    }
    return Object.hasOwn(body, "content") ? pendingSave.promise : Promise.resolve(stored);
  });
  const a = h.mount();
  await a.settings.show("instructions");
  assert.deepEqual(
    Array.from(a.get("instruction-instance").selectOptions.filter(option => !option.disabled), option => option.value),
    ["codex:local", "claude:wsl:fixture"],
    "所有正常实例均可编辑全局指令，不按发行版名称限制",
  );
  a.edit("第一次保存\n");
  const save = a.get("instruction-save").onclick();
  a.settings.dispose();
  a.dialog.isConnected = false;
  const b = h.mount();
  await b.settings.show("instructions");
  b.edit("第二个窗口尚未保存的新草稿\n");
  stored = { ...stored, content: "第一次保存\n", revision: "r2" };
  pendingSave.resolve(stored);
  await save;
  b.settings.dispose();
  b.dialog.isConnected = false;
  const c = h.mount();
  await c.settings.show("instructions");
  assert.equal(c.get("instruction-content").value, "第二个窗口尚未保存的新草稿\n");
  assert.match(c.get("instruction-status").textContent, /原文件也已变化/);
});


test("重新检测实例失效时保留明确的目标与草稿，并禁用保存", async () => {
  let available = true;
  let writes = 0;
  const h = await instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) {
      return {
        environments: available
          ? [{ id: "wsl:test", label: "测试 WSL", executables: { claude: "/fixture/bin/claude" } }, { id: "local", label: "本机" }]
          : [{ id: "local", label: "本机" }],
        instances: [
          ...(available ? [{ id: "claude:wsl:test", backend: "claude", label: "Claude · 测试 WSL", environmentId: "wsl:test" }] : []),
          { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local" },
        ],
      };
    }
    if (Object.hasOwn(body, "content")) ++writes;
    return { content: "WSL 指令", revision: "r1", exists: true, path: "/test/AGENTS.md" };
  });
  const page = h.mount({ withDetectionControls: true });
  await page.settings.show("instructions");
  await page.chooseInstance("claude:wsl:test");
  page.edit("保留 WSL 草稿");
  available = false;
  await page.get("appearance-detect-environments").onclick();
  await flushMicrotasks();
  assert.equal(page.get("instruction-instance").value, "claude:wsl:test", "不能自动跳成本机并保留旧实例的正文");
  assert.equal(page.get("instruction-instance").selectOptions.find(option => option.value === "claude:wsl:test").disabled, true);
  assert.equal(page.get("instruction-content").value, "保留 WSL 草稿");
  assert.equal(page.get("instruction-save").disabled, true);
  await page.get("instruction-save").onclick();
  assert.equal(writes, 0);
});


test("全局指令只按实例读写，实例开关不限制编辑，草稿和换行各自保留", async () => {
  const catalog = {
    environments: [
      { id: "local", user: "" },
      { id: "wsl:fixture", user: "fixture-user", executables: { claude: "/fixture/bin/claude" } },
    ],
    instances: [
      { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", user: "" },
      { id: "claude:wsl:fixture", backend: "claude", label: "Claude · WSL · fixture", environmentId: "wsl:fixture", user: "fixture-user" },
    ],
  };
  const stored = new Map([
    ["codex:local", { content: "Codex 原文\r\n", revision: "c1", exists: true, path: "/fixture/.codex/AGENTS.md" }],
    ["claude:wsl:fixture", { content: "Claude 原文\r\n", revision: "a1", exists: true, path: "/fixture/.claude/CLAUDE.md" }],
  ]);
  const requests = [];
  const h = await instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) return catalog;
    requests.push({ ...body });
    if (Object.hasOwn(body, "content")) {
      stored.set(body.instanceId, { ...stored.get(body.instanceId), content: body.content, revision: "saved" });
    }
    return stored.get(body.instanceId);
  });
  const page = h.mount();
  await page.settings.show("instructions");
  const description = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
  const status = page.get("instruction-status");
  assert.equal(status.textContent, description);
  page.edit("Codex 未保存草稿\n");
  assert.equal(status.textContent, "未保存的草稿", "有提示时替换默认说明");
  page.edit("Codex 原文\n");
  assert.equal(status.textContent, description, "撤销编辑后恢复默认说明");
  page.edit("Codex 未保存草稿\n");
  await page.chooseInstance("claude:wsl:fixture");
  assert.equal(status.textContent, description, "切换至没有草稿的实例时恢复说明");
  assert.equal(page.get("instruction-content").value, "Claude 原文\n");
  page.edit("Claude 全局新指令\n");
  await page.get("instruction-save").onclick();
  assert.equal(status.textContent, "已保存至原生指令文件。", "保存结果仍显示在同一个说明节点");
  assert.deepEqual(requests.at(-1), {
    instanceId: "claude:wsl:fixture",
    content: "Claude 全局新指令\r\n",
    expectedRevision: "a1",
  });
  assert.equal(page.get("instruction-save").disabled, true);
  await page.chooseInstance("codex:local");
  assert.equal(status.textContent, "未保存的草稿");
  assert.equal(page.get("instruction-content").value, "Codex 未保存草稿\n");
  assert.equal(stored.get("codex:local").content, "Codex 原文\r\n");
  assert.ok(requests.filter(body => !Object.hasOwn(body, "content")).every(body => Object.keys(body).join() === "instanceId"));
});


test("切换指令实例后忽略旧实例的迟到回包，不能覆盖当前文件", async () => {
  const pending = deferred();
  const h = await instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) {
      return {
        environments: [
          { id: "local" },
          { id: "wsl:fixture", executables: { claude: "/fixture/bin/claude" } },
        ],
        instances: [
          { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local" },
          { id: "claude:wsl:fixture", backend: "claude", label: "Claude · WSL · fixture", environmentId: "wsl:fixture" },
        ],
      };
    }
    if (body.instanceId === "codex:local") return pending.promise;
    return { content: "当前 Claude 指令", revision: "a1", exists: true, path: "/fixture/CLAUDE.md" };
  });
  const page = h.mount();
  const initialRead = page.settings.show("instructions");
  await flushMicrotasks();
  await page.chooseInstance("claude:wsl:fixture");
  pending.resolve({ content: "迟到 Codex 指令", revision: "c1", exists: true, path: "/fixture/AGENTS.md" });
  await initialRead;
  assert.equal(page.get("instruction-content").value, "当前 Claude 指令");
  assert.equal(page.get("instruction-path").textContent, "/fixture/CLAUDE.md");
});


test("历史保留实例缺少安装或用户不匹配时不能读取全局指令", async () => {
  let reads = 0;
  const h = await instructionSettingsHarness(async (path, body) => {
    if (path.endsWith("environments")) {
      return {
        environments: [
          { id: "local", user: "" },
          { id: "wsl:uninstalled", user: "fixture", executables: {} },
          { id: "wsl:other-user", user: "current", executables: { claude: "/fixture/bin/claude" } },
        ],
        instances: [
          { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", user: "" },
          { id: "claude:wsl:uninstalled", backend: "claude", label: "Claude · 已卸载", environmentId: "wsl:uninstalled", user: "fixture" },
          { id: "claude:wsl:other-user", backend: "claude", label: "Claude · 其他用户", environmentId: "wsl:other-user", user: "saved" },
        ],
      };
    }
    ++reads;
    assert.equal(body.instanceId, "codex:local");
    return { content: "Codex 全局指令", revision: "c1", exists: true, path: "/fixture/AGENTS.md" };
  });
  const page = h.mount();
  await page.settings.show("instructions");
  for (const id of ["claude:wsl:uninstalled", "claude:wsl:other-user"]) {
    assert.equal(page.get("instruction-instance").selectOptions.find(option => option.value === id).disabled, true);
    await page.chooseInstance(id);
    assert.equal(page.get("instruction-instance").value, "codex:local");
  }
  assert.equal(reads, 1);
});


test("Claude 中断修复退役旧气泡并重算分页，同时保留待发送输入和较新的原生消息", async () => {
  const state = {
    turns: new Map([
      ["real", { _nativeUserId: "real" }],
      ["interruption", { _nativeUserId: "interruption", items: [{ id: "control-item" }] }],
      ["pending", { items: [{ id: "pending-item", remotePendingInput: true }] }],
      ["new-live", { _nativeUserId: "new-live" }],
    ]),
    turnVersions: new Map([["new-live", 20]]),
    itemVersions: new Map(),
    partialItems: new Set(["interruption:control-item"]),
    transcriptEvents: new Map([["old-event", { turnId: "interruption" }]]),
    messageVersion: 20,
  };
  const dom = createDomEnv();
  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      location: dom.window.location,
      localStorage: storage(),
      sessionStorage: storage(),
      matchMedia: dom.window.matchMedia,
    },
    mocks: {
      "core/actions.js": createActionsMock({
        renderMessages: noop,
        scheduleMessages: noop,
        scheduleReload: noop,
        selectThread: asyncNoop,
        updateComposer: noop,
      }),
      "core/state.js": createStateMock({ session: null, connected: true, pageLeaving: false }),
      "features/api.js": {
        api: asyncNoop,
        operationErrorState: () => "failed",
        receiptResultState: () => "unknown",
        promoteReadPriority: noop,
      },
      "features/composer/draft-restore.js": {
        clearPrivateInputs: noop,
        restorePrivateInputs: asyncNoop,
        recoverFailedInput: asyncNoop,
        restoreDraft: noop,
        restoreQueuedMessageEdit: noop,
        clearSubmittedDraft: noop,
      },
      "features/composer/drafts.js": {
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
        normalizeQueueInsertBeforeIds: v => v || [],
        sameQueueInsertBeforeIds: () => true,
        draftWrites: new Map(),
        failedInputRecoveries: new Map(),
        recoveryScope: null,
        recoveryGeneration: 0,
        draftStorageError: "",
        setRecoveryGeneration: noop,
        setRecoveryScope: noop,
        submittedDrafts: new WeakMap(),
        NEW_DRAFT_KEY: "$new",
        isNewDraftKey: k => k === "$new",
        newDraftKey: () => "$new",
        validFileMentionSelection: () => true,
        validInlineQuoteSelection: () => true,
        snapshotDraft: () => ({}),
        draftKey: () => "",
        storedDraft: () => ({}),
        draftKeyBackend: () => "codex",
        storeDraft: noop,
        deleteDraft: noop,
        inputDraftEmpty: () => true,
        threadHasUnsentDraft: () => false,
        persistInputDraft: noop,
        restoreSmallInputRecoveries: noop,
        smallInputStorageRecord: v => v,
        persistSmallInputRecoveries: noop,
        ordinaryInputRecord: v => v,
        rememberDraft: noop,
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        rememberQueuedMessageEdit: noop,
        matchingDraft: () => false,
      },
      "features/conversation/compaction.js": {
        compactionVersion: 0,
        compactions: new Map(),
        restoreCompactions: noop,
        normalizeCompaction: v => v,
        currentCompaction: () => ({ state: "idle" }),
        compactionLocked: () => false,
        compactionInProgress: () => false,
        compactionQueueSendReason: () => "",
        persistCompactions: noop,
        reconcileCompaction: noop,
        renderCompactionBanner: noop,
        checkPendingCompactionReceipt: noop,
        resolveCompactionReceipt: asyncNoop,
        compactionModelChoice: () => null,
        compactContextForThread: asyncNoop,
        receiveCompactionLifecycle: noop,
        manuallyUnlockCompaction: asyncNoop,
      },
      "features/conversation/live-ingest.js": {
        ingestBackgroundThreadEvent: noop,
        applyAnchoredCompactionsToLiveStore: noop,
        pruneLiveStoreBranch: noop,
        mergeItemProjection: (_a, b) => b,
        mergeLiveText: (_a, b) => b,
      },
      "features/conversation/live-store.js": {
        liveThreadStore: { get: () => null },
        currentLiveThreadLimit: () => 5,
        isFingerprintItemCompleted: () => true,
        cloneTurnShallow: t => t,
        cloneTurnsMap: m => new Map(m),
        isLiveStoreActive: () => false,
        touchLiveThreadStore: noop,
        pruneLiveThreadStores: noop,
        getLiveThreadStore: () => null,
        putLiveThreadStore: noop,
        takeLiveThreadView: () => null,
        markLiveThreadStale: noop,
        removeLiveThreadStore: noop,
        clearLiveThreadStores: noop,
        liveThreadStoreCount: () => 0,
        liveThreadMatchesFingerprint: () => false,
        preserveUnchangedHistoryItems: (_a, b) => b,
      },
      "features/conversation/pending.js": {
        mutate: asyncNoop,
        resolvePending: asyncNoop,
        checkPendingReceipt: noop,
      },
      "features/conversation/transcript-events.js": {
        storedTranscriptEventTypes: new Set(),
        transcriptEventTypes: new Set(),
        replaceTranscriptEvents: noop,
        mergeTranscriptEventEntry: noop,
        mergeTranscriptEvents: noop,
        compactionAfterTurn: () => null,
        enrichTurnTranscriptEvents: v => v,
        refreshTranscriptEvents: noop,
        mergeRemoteImageProjection: (_a, _b, item) => item,
        mergeItemProjection: (_a, item) => item,
      },
      "features/conversation/transcript.js": {
        resetMessages: noop,
        flushPendingTranscriptPersists: noop,
        cancelPendingTranscriptPersist: noop,
        rememberTranscript: noop,
      },
      "features/messages/items.js": {
        completedItem: () => true,
        normalizeDisplayedTurnItems: v => v,
        normalizeDisplayedUserMessage: v => v,
        preserveUnchangedHistoryItems: (_a, b) => b,
      },
      "features/messages/media.js": {
        messageImage: () => null,
        resolvePendingFileReferencesInRoot: noop,
        setMarkdown: noop,
        installMarkdownRefresh: noop,
        renderImageViewGroup: () => null,
        renderImageViewItem: () => null,
        mergeRemoteImageProjection: (_a, _b, item) => item,
      },
      "features/messages/message-edit.js": {
        editingMessage: null,
        setEditingMessage: noop,
        registerTranscriptPersistCanceler: noop,
        registerMessageEditRecovery: noop,
        abortIdleMessageEdit: noop,
        noteLocalMessageEditStarted: noop,
        noteLocalEditReverted: noop,
        noteLocalMessageEditFailed: noop,
        clearCompletedLocalEditReverts: noop,
        settleLocalEditRevertAfterApply: noop,
        consumeLocalEditRevertEcho: () => false,
        markMessageEditApplied: noop,
        isMessageEditApplied: () => false,
        isLocalMessageEditInFlight: () => false,
        prepareHistoryPageEditHandoff: () => null,
        applyAcceptedMessageEdit: noop,
        beginMessageEdit: noop,
        cancelMessageEdit: noop,
        applyMessageEditProgress: noop,
        updateMessageEditor: noop,
        messageEditor: noop,
        applyAgyOnboardingFailure: noop,
        queuedEditSubmittingAction: () => "",
      },
      "features/queue/sent-display.js": {
        sentMessageDisplays: new Map(),
        retiredSendPayloads: new WeakSet(),
        rememberSendDisplay: noop,
        clearSentMessageDisplays: noop,
        settleSentMessageDisplays: noop,
        sentMessageDisplayFor: () => null,
        confirmSendDisplay: noop,
        confirmedSendDisplayFor: () => null,
        legacySentDisplayTurn: () => false,
        reconcileConfirmedInputOrder: () => false,
        reconcileSentMessageDisplays: () => false,
        withSentMessageDisplays: source => source || [],
        finishSendDisplay: noop,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => "claude",
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: () => true,
        conversationBackend: item => (String(item?.id || "").startsWith("claude-") ? "claude" : "codex"),
        isActiveThread: () => false,
        isAntigravity: () => false,
        isClaude: () => true,
        privateInputScope: () => "scope",
        threadReadOnly: () => false,
        threadReadOnlyMessage: () => "",
      }),
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/sidebar/deletion-state.js": {
        threadDeletions: new Map(),
        threadDeletionChecks: new Set(),
        threadDeletionPollTimers: new Map(),
        threadDeletionStorageKey: "elves-thread-deletions",
        restoreThreadDeletions: noop,
        threadDeletionKey: id => id,
        threadDeleted: () => false,
        threadDeletionLocked: () => false,
        setThreadDeletion: noop,
        filterDeletedSidebar: v => v,
        clearThreadDeletionPoll: noop,
        clearAllThreadDeletionPolls: noop,
      },
      "diagnostics.js": createDiagnosticsMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, histMod, histStateMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/history-state.js"),
  ]);
  paneReg.registerMainConversationPane({ state });

  assert.equal(histMod.retireNativeHistoryTurns(["older", "real"], 10, 21, undefined, { state }), true);
  assert.deepEqual([...state.turns.keys()], ["real", "pending", "new-live"]);
  assert.equal(state.turnVersions.get("interruption"), 21);
  assert.equal(state.itemVersions.get("interruption:control-item"), 21);
  assert.equal(state.partialItems.size, 0);
  assert.equal(state.transcriptEvents.size, 0);
  assert.equal(histStateMod.claudeHistoryCursor(["older", "real"], state), "1");
  state.turns.set("older", { _nativeUserId: "older" });
  assert.equal(histStateMod.claudeHistoryCursor(["older", "real"], state), null);
  assert.equal(histStateMod.claudeHistoryCursor(undefined, state), undefined);
});


test("自动主题浅色阈值默认10，旧设置兼容且保存值收敛至5至40", async () => {
  const disk = storage();
  const loader = createHarnessModuleLoader({
    globals: {
      localStorage: disk,
      matchMedia: () => ({ matches: false }),
    },
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());
  const themeMod = await loader.importModule("features/appearance/theme.js");
  for (const [saved, expected] of [
    [undefined, 10], [null, 10], [5, 5], [10, 10], [25, 25], [35, 35], [40, 40],
    [4, 5], [24, 24], [41, 40], [45, 40], [50, 40], ["40", 10], [35.5, 10],
  ]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ themeMode: "auto", automaticThemeLightLux: saved }));
    const next = themeMod.readAppearance();
    themeMod.setAppearance(next);
    assert.equal(themeMod.currentAutomaticThemeLightLux(), expected);
    assert.equal(themeMod.appearance.themeMode, "auto");
  }
  assert.equal(themeMod.defaultAppearance().automaticThemeLightLux, 10);
});

// ---- 夹具 7：真实 session-files.js（预览手势） ----

async function previewControlsScrollHarness() {
  const dom = createDomEnv();
  const screen = dom.element("section");
  const controls = dom.element("div");
  const body = dom.element("div");
  body.scrollHeight = 2000;
  body.clientHeight = 600;
  body.scrollTop = 100;
  screen.append(controls, body);
  dom.document.body.append(screen);
  let active = true;

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      Element: dom.MockElement,
      getComputedStyle: el => ({ overflowY: el?.overflowY || "visible" }),
    },
    mocks: {
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: asyncNoop, requestRemote: asyncNoop },
      "markdown.js": {
        bindLocalFileReferences: noop,
        markdown: v => v,
        releaseMermaidBlocks: noop,
        renderMermaidBlocks: noop,
        withStableMessageLayout: (_b, fn) => fn(),
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "ui/button.js": {
        createButton: () => dom.element("button"),
        applyButton: n => n,
        setButtonLoading: noop,
        setButtonLabel: noop,
      },
      "ui/input.js": { createSearchInput: () => ({ wrap: dom.element("div"), input: dom.element("input"), clearButton: dom.element("button"), dispose: noop }) },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop,
        cancelMobileScreenExit: noop,
        clearMobileScreenRoutes: s => s || {},
        enterMobileScreen: screen => { if (screen) { screen.hidden = false; screen.inert = false; } },
        exitMobileScreen: screen => {
          if (screen) { screen.hidden = true; screen.inert = true; }
          return { active: false, cancel: noop };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop,
        restoreMobileScreenFocus: noop,
        stripRelatedReturnToParent: s => s || {},
        trapMobileScreenTabFocus: noop,
      },
      "file-preview.js": {
        validFileWindow: () => false,
        renderTextWindow: noop,
        virtualSource: noop,
        validResource: () => false,
        mountFileMedia: noop,
        validFormat: () => false,
        formatNav: noop,
        mountPicture: noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const { mountPreviewControlsScroll } = await loader.importModule("session-files.js");
  const controller = mountPreviewControlsScroll({ body, controls, isActive: () => active });
  registerCleanup(() => controller.dispose());
  const shell = screen.children[0];
  const wheel = options => body.dispatchEvent({
    type: "wheel",
    deltaY: 0,
    deltaX: 0,
    deltaMode: 0,
    target: body,
    ...options,
  });
  return {
    controller,
    dom,
    screen,
    shell,
    controls,
    body,
    wheel,
    reveal: () => Number(shell.style.getPropertyValue("--preview-controls-reveal") || 1),
    active: value => { active = value; },
  };
}


test("文件预览第二行在80px手势内收展，聚焦与重新打开恢复完整工具行", async () => {
  const h = await previewControlsScrollHarness();
  h.wheel({ deltaY: 40 });
  assert.equal(h.reveal(), 0.5);
  h.wheel({ deltaY: 120 });
  assert.equal(h.reveal(), 0);
  assert.equal(h.shell.inert, true);
  h.wheel({ deltaY: -80 });
  assert.equal(h.reveal(), 1);
  assert.equal(h.shell.inert, false);
  h.wheel({ deltaY: 80 });
  assert.equal(h.reveal(), 0);
  h.controls.dispatchEvent("focusin");
  assert.equal(h.reveal(), 1);
  assert.equal(h.shell.style.getPropertyValue("--preview-controls-rows"), "");
  h.wheel({ deltaY: 500 });
  h.controller.reset();
  assert.equal(h.reveal(), 1);
  h.controller.dispose();
  assert.deepEqual(h.screen.children, [h.controls, h.body]);
  assert.equal([...h.body._listeners.values()].reduce((acc, set) => acc + set.size, 0), 0);
  assert.equal([...h.controls._listeners.values()].reduce((acc, set) => acc + set.size, 0), 0);
});


test("文件预览只响应正文纵向手势，短文件、横向滚动、缩放及内层滚动不会误收起", async () => {
  const h = await previewControlsScrollHarness();
  h.body.scrollHeight = 600;
  h.body.scrollTop = 0;
  h.wheel({ deltaY: 100 });
  assert.equal(h.reveal(), 1);
  h.body.scrollHeight = 2000;
  h.wheel({ deltaX: 200, deltaY: 50 });
  h.wheel({ ctrlKey: true, deltaY: 200 });
  assert.equal(h.reveal(), 1);
  const nested = h.dom.element("div");
  nested.scrollHeight = 800;
  nested.clientHeight = 100;
  nested.scrollTop = 100;
  nested.overflowY = "auto";
  h.body.append(nested);
  h.wheel({ deltaY: 200, target: nested });
  assert.equal(h.reveal(), 1);
  h.active(false);
  h.wheel({ deltaY: 200 });
  assert.equal(h.reveal(), 1);
  h.active(true);
  h.body.dispatchEvent({ type: "touchstart", touches: [{ clientX: 100, clientY: 300 }] });
  h.body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 100, clientY: 260 }], target: h.body });
  assert.equal(h.reveal(), 0.5);
  h.body.dispatchEvent({ type: "touchmove", touches: [{ clientX: 200, clientY: 250 }], target: h.body });
  assert.equal(h.reveal(), 0.5);
  h.body.scrollTop = 800;
  assert.equal(h.reveal(), 0.5, "恢复滚动位置不应改变工具行展开比例");
  h.controller.dispose();
});

// ---- 夹具 8：真实 features/composer/new-chat-settings.js（新建页分支） ----

async function newChatBranchHarness() {
  const reads = [];
  const label = { textContent: "" };
  const attributes = new Map();
  const badge = {
    hidden: false,
    title: "",
    querySelector: () => label,
    setAttribute: (name, value) => attributes.set(name, value),
  };
  const clock = createFakeClock(1000);
  const sessionObj = { device: { id: "branch-device", createdAtMs: 1 }, runtime: { revision: 1 } };
  const mainPane = {
    refs: { branchBadge: badge },
    state: {
      creating: true,
      threadId: null,
      thread: null,
      bindingToken: "selection-alpha",
      bindingEpoch: 1,
      turns: new Map(),
    },
  };

  const loader = createHarnessModuleLoader({
    globals: { Date: clock.Date },
    mocks: {
      "ui/notice.js": { notice: noop },
      "core/actions.js": createActionsMock({ saveSharedSettings: asyncNoop, selectThread: asyncNoop, updateComposer: noop }),
      "core/state.js": createStateMock({
        connected: true,
        transportConnected: true,
        nativeConnectionVersion: 1,
        sidebar: null,
        session: sessionObj,
      }),
      "features/api.js": {
        api: (path, payload, _id, signal) => {
          const response = deferred();
          reads.push({ path, payload, signal, response });
          return response.promise;
        },
      },
      "features/composer/drafts.js": { deleteDraft: noop, draftKey: () => "$new", snapshotDraft: () => ({}), storeDraft: noop },
      "features/composer/model-catalog.js": { modelForId: () => null },
      "features/composer/options-state.js": {
        getModelSettingsVersion: () => 0,
        instancePermissionCatalogs: new Map(),
        modelSettingsVersion: 0,
      },
      "features/session/instances.js": { activeInstanceId: () => "codex:local" },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: true, scope: "", settings: { newChat: {} } } },
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: asyncNoop, requestRemote: asyncNoop },
      "markdown.js": { bindLocalFileReferences: noop, markdown: v => v, releaseMermaidBlocks: noop, renderMermaidBlocks: noop, withStableMessageLayout: (_b, fn) => fn() },
      "attachments.js": { safeInlineImageSource: v => v },
      "ui/button.js": createButtonMock(() => ({})),
      "ui/input.js": { createSearchInput: () => ({ wrap: {}, input: {}, dispose: noop }) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop, cancelMobileScreenExit: noop, clearMobileScreenRoutes: s => s,
        enterMobileScreen: noop, exitMobileScreen: noop, hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop, restoreMobileScreenFocus: noop, stripRelatedReturnToParent: s => s,
        trapMobileScreenTabFocus: noop,
      },
      "file-preview.js": {
        validFileWindow: () => false, renderTextWindow: noop, virtualSource: noop, validResource: () => false,
        mountFileMedia: noop, validFormat: () => false, formatNav: noop, mountPicture: noop,
        renderArchive: noop, renderUnavailableFile: noop,
      },
      "diagnostics.js": createDiagnosticsMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, creationMod, newChatSettingsMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/new-chat-settings.js"),
  ]);
  paneReg.registerMainConversationPane(mainPane);
  creationMod.setCreationProject("alpha");

  return {
    reads,
    badge,
    label,
    attributes,
    session: sessionObj,
    setProject(value) { creationMod.setCreationProject(value); },
    setSelectionToken(value) { mainPane.state.bindingToken = value; },
    refreshNewChatBranch: newChatSettingsMod.refreshNewChatBranch,
    advance: ms => clock.advance(ms),
  };
}


test("新建页切换项目或授权时不显示旧请求的分支，查询只携带项目身份", async () => {
  const h = await newChatBranchHarness();
  const first = h.refreshNewChatBranch();
  assert.equal(h.label.textContent, "读取分支…");
  h.setProject("beta");
  h.setSelectionToken("selection-beta");
  const second = h.refreshNewChatBranch();
  assert.equal(h.reads[0].signal.aborted, true);
  h.reads[0].response.resolve({ ok: true, git: { branch: "old-alpha", detachedHead: null } });
  await first;
  assert.equal(h.label.textContent, "读取分支…");
  h.reads[1].response.resolve({ ok: true, git: { branch: "feature/界面优化", detachedHead: null } });
  await second;
  assert.equal(h.label.textContent, "feature/界面优化");
  assert.equal(h.badge.title, "当前分支：feature/界面优化");
  assert.equal(h.attributes.get("aria-label"), h.badge.title);
  assert.equal(h.reads.every(read => read.path === "/api/workspace/context"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.reads[1].payload)), { projectId: "beta" });

  h.advance(15000);
  const previousAuthorization = h.refreshNewChatBranch();
  h.session.device.createdAtMs = 2;
  const newAuthorization = h.refreshNewChatBranch();
  h.reads[2].response.resolve({ ok: true, git: { branch: "old-authorization", detachedHead: null } });
  await previousAuthorization;
  assert.equal(h.label.textContent, "读取分支…");
  h.reads[3].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await newAuthorization;
  assert.equal(h.label.textContent, "main");
});


test("分支随现有轮询刷新，未选项目、读取失败和重新打开不沿用错误状态", async () => {
  const h = await newChatBranchHarness();
  const first = h.refreshNewChatBranch();
  h.refreshNewChatBranch();
  assert.equal(h.reads.length, 1, "并发渲染应共享当前读取");
  h.reads[0].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await first;
  h.refreshNewChatBranch();
  assert.equal(h.reads.length, 1, "15 秒内重复渲染不重复启动 Git");
  h.advance(15000);
  const updated = h.refreshNewChatBranch();
  h.reads[1].response.resolve({ ok: true, git: { branch: "release/next", detachedHead: null } });
  await updated;
  assert.equal(h.label.textContent, "release/next");
  h.setSelectionToken("reopened-new-chat");
  const reopened = h.refreshNewChatBranch();
  h.reads[2].response.reject(new Error("后台暂不可用"));
  await reopened;
  assert.equal(h.label.textContent, "分支不可用", "查询失败不能继续冒充当前分支");
  h.setProject("");
  h.refreshNewChatBranch();
  assert.equal(h.label.textContent, "");
  assert.equal(h.badge.hidden, true, "不在项目中工作时分支标签不占布局");
  assert.equal(h.reads.length, 3);
});


test("路径仅在展示时去掉长路径前缀，分离 HEAD 与无分支状态清楚区分", async () => {
  const dom = createDomEnv();
  const loader = createHarnessModuleLoader({
    globals: { document: dom.document, window: dom.window },
    mocks: {
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: asyncNoop, requestRemote: asyncNoop },
      "markdown.js": { bindLocalFileReferences: noop, markdown: v => v, releaseMermaidBlocks: noop, renderMermaidBlocks: noop, withStableMessageLayout: (_b, fn) => fn() },
      "attachments.js": { safeInlineImageSource: v => v },
      "ui/button.js": {
        createButton: () => dom.element("button"),
        applyButton: n => n,
        setButtonLoading: noop,
        setButtonLabel: noop,
      },
      "ui/input.js": { createSearchInput: () => ({ wrap: dom.element("div"), input: dom.element("input"), dispose: noop }) },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop, cancelMobileScreenExit: noop, clearMobileScreenRoutes: s => s,
        enterMobileScreen: noop, exitMobileScreen: noop, hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop, restoreMobileScreenFocus: noop, stripRelatedReturnToParent: s => s,
        trapMobileScreenTabFocus: noop,
      },
      "file-preview.js": {
        validFileWindow: () => false, renderTextWindow: noop, virtualSource: noop, validResource: () => false,
        mountFileMedia: noop, validFormat: () => false, formatNav: noop, mountPicture: noop,
        renderArchive: noop, renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());
  const { displayWorkspaceName, displayWorkspacePath, workspaceBranchLabel } = await loader.importModule("session-files.js");
  for (const [input, expected] of [
    [String.raw`\\?\E:\workspace\project`, String.raw`E:\workspace\project`],
    ["//?/E:/workspace/project", "E:/workspace/project"],
    [String.raw`\\?\UNC\server\share\project`, String.raw`\\server\share\project`],
    ["/home/workspace/project", "/home/workspace/project"],
    ["E\uf03a\uf05cAppData\uf05cLocal\uf05cnpm-cache", String.raw`E:\AppData\Local\npm-cache`],
    ["C:/项目/中文\uf03a缓存/报告\uf03f.md", "C:/项目/中文:缓存/报告?.md"],
    ["\\\\?\\C:\\项目\\E\uf03a\uf05ccache", String.raw`C:\项目\E:\cache`],
    ["图标\ue000\uf000\uf009\uf020\uf02f\uf8ff", "图标\ue000\uf000\uf009\uf020\uf02f\uf8ff"],
  ]) assert.equal(displayWorkspacePath(input), expected);
  assert.equal(displayWorkspaceName("\uf022\uf02a\uf03a\uf03c\uf03e\uf03f\uf05c\uf07c"), '"*:<>?\\|');
  assert.equal(workspaceBranchLabel({ branch: null, detachedHead: "a".repeat(40) }), "分离 HEAD · aaaaaaaa");
  assert.equal(workspaceBranchLabel({ branch: null, detachedHead: null }), "无 Git 分支");
  assert.equal(workspaceBranchLabel({ unavailable: true }), "分支不可用");
  assert.equal(workspaceBranchLabel(undefined), "", "旧后台没有分支字段时不能伪造分支");
  assert.equal(workspaceBranchLabel({ branch: "\nmain" }), "分支不可用");
});

// ---- 夹具 9：真实 session-files.js / session-tools.js（工作区文件树、相对链接与变更列表） ----

async function mountSessionFilesHarness({
  request,
  onFileContextMenu = null,
  embedded = null,
  threadId = "original-thread",
  fakeClock = null,
  fakeTimers = null,
  onBindReferences = null,
} = {}) {
  const dom = createDomEnv();
  const scrollSignals = [];
  const origWinAdd = dom.window.addEventListener.bind(dom.window);
  dom.window.addEventListener = (name, cb, opts) => {
    if (name === "scroll" && opts?.signal) scrollSignals.push(opts.signal);
    return origWinAdd(name, cb, opts);
  };
  const workspace = dom.element("div", "workspace");
  const trigger = dom.element("button");
  dom.document.body.append(workspace, trigger);

  const globals = {
    document: dom.document,
    window: dom.window,
    location: dom.window.location,
    history: dom.window.history,
    Element: dom.MockElement,
    getComputedStyle: el => ({ overflowY: el?.overflowY || "visible" }),
    ...(fakeClock ? { Date: fakeClock.Date, performance: fakeClock.performance } : {}),
    ...(fakeTimers ? {
      setTimeout: fakeTimers.setTimeout,
      clearTimeout: fakeTimers.clearTimeout,
      setInterval: fakeTimers.setInterval,
      clearInterval: fakeTimers.clearInterval,
    } : {}),
  };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        requestReadOverWs: async () => null,
        requestRemote: async (path, options, consume) => {
          const resp = await request(path, options);
          return consume ? consume(resp) : resp;
        },
      },
      "markdown.js": {
        bindLocalFileReferences(container, handlers) { onBindReferences?.(container, handlers); },
        markdown: text => String(text || ""),
        releaseMermaidBlocks: noop,
        renderMermaidBlocks: noop,
        withStableMessageLayout: (_b, fn) => fn(),
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "ui/button.js": {
        createButton: ({ label = "", onClick = null, className = "" } = {}) => {
          const btn = dom.element("button", className, label);
          if (onClick) btn.addEventListener("click", onClick);
          return btn;
        },
      },
      "ui/input.js": {
        createSearchInput: ({ placeholder = "" } = {}) => {
          const wrap = dom.element("div", "ui-search-wrap");
          const input = dom.element("input", "session-tools-file-search");
          input.placeholder = placeholder;
          const clearButton = dom.element("button", "ui-input-search-clear");
          wrap.append(input, clearButton);
          return { wrap, input, clearButton, sync: noop, dispose: noop };
        },
      },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop,
        cancelMobileScreenExit: noop,
        clearMobileScreenRoutes: s => s || {},
        enterMobileScreen: screen => { if (screen) { screen.hidden = false; screen.inert = false; } },
        exitMobileScreen: screen => {
          if (screen) { screen.hidden = true; screen.inert = true; }
          return { active: false, cancel: noop };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop,
        restoreMobileScreenFocus: noop,
        stripRelatedReturnToParent: s => s || {},
        trapMobileScreenTabFocus: noop,
      },
      "file-preview.js": {
        validFileWindow: () => false,
        renderTextWindow: noop,
        virtualSource: noop,
        validResource: () => false,
        mountFileMedia: noop,
        validFormat: () => false,
        formatNav: noop,
        mountPicture: noop,
        renderArchive: noop,
        renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const { mountSessionFiles } = await loader.importModule("session-files.js");
  const filesCtrl = mountSessionFiles({
    workspace,
    trigger,
    getContext: () => ({
      deviceId: "dev-1",
      threadId,
      projectId: "proj-1",
      connected: true,
      workspaceFilePreview: true,
    }),
    onFileContextMenu,
    embedded,
    request: async (path, options, consume) => {
      const resp = await request(path, options);
      return consume ? consume(resp) : resp;
    },
  });
  registerCleanup(() => filesCtrl.dispose());

  return { dom, workspace, filesCtrl, scrollSignals };
}


test("harness 文件相对链接沿实际引擎目录解析，并继续拒绝越出读取根目录", async () => {
  let boundHandlers = null;
  const openedTargets = [];
  let currentResponse = null;
  const h = await mountSessionFilesHarness({
    embedded: {
      id: "emb-ref",
      onOpenFile: (path, line) => openedTargets.push([path, line ?? null]),
    },
    onBindReferences: (_container, handlers) => { boundHandlers = handlers; },
    request: async () => jsonResponse(currentResponse),
  });

  const fileStatus = h.workspace.querySelector(".session-tools-status");
  for (const root of ["C:/Users/fixture/.codex", "//wsl.localhost/Fixture/home/user/.claude", "/home/user/.agents"]) {
    currentResponse = {
      ok: true,
      kind: "text",
      root,
      path: "skills/example/SKILL.md",
      revision: "a".repeat(64),
      size: 20,
      truncated: false,
      text: "# Skill",
    };
    await h.filesCtrl.openFile(`${root}/skills/example/SKILL.md`);
    assert.ok(boundHandlers?.openFile, "渲染 Markdown 文件必须绑定相对文件链接处理器");
    openedTargets.length = 0;
    boundHandlers.openFile("references/example.md");
    assert.equal(openedTargets.at(-1)[0], `${root}/skills/example/references/example.md`);
    boundHandlers.openFile("../other/SKILL.md");
    assert.equal(openedTargets.at(-1)[0], `${root}/skills/other/SKILL.md`);
    const beforeReject = openedTargets.length;
    boundHandlers.openFile("../../../private.txt");
    assert.equal(openedTargets.length, beforeReject, "越出根目录的相对链接必须被拒绝");
    assert.match(fileStatus.textContent, /超出了当前项目/);
    boundHandlers.openFile(String.raw`C:\Users\fixture\.codex\config.toml`);
    assert.equal(openedTargets.at(-1)[0], "C:/Users/fixture/.codex/config.toml");
  }

  currentResponse = {
    ok: true,
    kind: "text",
    root: "E:/project",
    path: "docs/readme.md",
    revision: "b".repeat(64),
    size: 16,
    truncated: false,
    text: "# Readme",
  };
  await h.filesCtrl.openFile("docs/readme.md");
  openedTargets.length = 0;
  boundHandlers.openFile("../src/main.rs");
  assert.equal(openedTargets.at(-1)[0], "E:/project/src/main.rs");
});


test("WSL 映射文件名只在界面还原，展开目录与打开文件仍保留原始路径和目录层级", async () => {
  const rawDirectory = "E\uf03a\uf05cAppData\uf05cLocal\uf05cnpm-cache";
  const readableDirectory = String.raw`E:\AppData\Local\npm-cache`;
  const rawName = "报告\uf05c第一版\uf03f.md";
  const rawPath = `${rawDirectory}/${rawName}`;
  const opened = [];
  const requestedDirs = [];
  const rev = "1".repeat(64);
  const timers = createFakeTimers();

  const h = await mountSessionFilesHarness({
    fakeTimers: timers,
    threadId: "original-thread",
    embedded: {
      id: "emb-wsl",
      onOpenFile: path => opened.push(["file", path]),
    },
    onFileContextMenu: (_event, preview, owner) => opened.push(["menu", preview.path, owner.threadId]),
    request: async (_path, options) => {
      const body = JSON.parse(options?.body || "{}");
      if (body.query) {
        return jsonResponse({
          ok: true,
          root: "E:/wsl-root",
          revision: rev,
          path: "",
          query: body.query,
          truncated: false,
          files: [
            { name: rawName, path: rawPath, kind: "file", size: 128 },
            { name: "broken.lnk", path: `${rawDirectory}/broken.lnk`, kind: "unsupported", size: 0 },
          ],
        });
      }
      if (body.path) requestedDirs.push(body.path);
      return jsonResponse({
        ok: true,
        root: "E:/wsl-root",
        revision: rev,
        path: body.path || "",
        truncated: false,
        files: body.path
          ? []
          : [{ name: rawDirectory, path: rawDirectory, kind: "directory" }],
      });
    },
  });

  await h.filesCtrl.open();
  const list = h.workspace.querySelector(".session-files-list");
  const directoryButton = list.querySelector(".session-tools-file");
  assert.ok(directoryButton);
  assert.equal(directoryButton.querySelector(".session-tools-file-name").textContent, readableDirectory);
  assert.equal(directoryButton.title, readableDirectory);
  assert.equal(directoryButton.dataset.path, rawDirectory);
  assert.equal(directoryButton.getAttribute("aria-level"), "1");
  directoryButton.click();
  await flushMicrotasks();
  assert.deepEqual(requestedDirs, [rawDirectory], "展开目录请求必须保留原始路径");
  directoryButton.dispatchEvent({ type: "contextmenu", preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened.at(-1), ["menu", rawDirectory, "original-thread"], "目录右键菜单保留原始路径和来源会话");

  // 通过搜索进入二级文件列表，验证搜索结果项与不支持项的展示和交互边界
  const searchInput = h.workspace.querySelector(".session-tools-file-search");
  searchInput.value = "报告";
  searchInput.dispatchEvent("input");
  const searchTimer = [...timers.timers.values()].find(t => t.delay === 180);
  assert.ok(searchTimer);
  searchTimer.callback();
  await flushMicrotasks();

  const searchRows = list.querySelectorAll(".session-tools-file");
  const fileButton = searchRows[0];
  assert.equal(fileButton.querySelector(".session-tools-file-name").textContent, String.raw`报告\第一版?.md`);
  assert.equal(fileButton.querySelector(".session-tools-file-directory").textContent, readableDirectory);
  assert.equal(fileButton.dataset.path, rawPath);
  assert.equal(fileButton.getAttribute("aria-level"), "1");
  fileButton.click();
  assert.deepEqual(opened.at(-1), ["file", rawPath]);
  fileButton.dispatchEvent({ type: "contextmenu", preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened.at(-1), ["menu", rawPath, "original-thread"], "右键预览保留原始文件路径和来源会话");

  const unsupportedButton = searchRows[1];
  const menusBefore = opened.length;
  unsupportedButton.dispatchEvent({ type: "contextmenu", preventDefault() {}, stopPropagation() {} });
  assert.equal(opened.length, menusBefore, "不支持条目不挂载右键菜单");

  // 真实 mountSessionTools 校验变更列表的 fileParts / displayedPath / detailKey 原始路径保留
  const dom = createDomEnv();
  const toolsWorkspace = dom.element("div", "workspace");
  const toolsTimers = createFakeTimers();
  const toolsTrigger = dom.element("button");
  dom.document.body.append(toolsWorkspace, toolsTrigger);
  const detailRequests = [];
  const toolsLoader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      location: dom.window.location,
      history: dom.window.history,
      Element: dom.MockElement,
      getComputedStyle: el => ({ overflowY: el?.overflowY || "visible" }),
      setTimeout: toolsTimers.setTimeout,
      clearTimeout: toolsTimers.clearTimeout,
      setInterval: toolsTimers.setInterval,
      clearInterval: toolsTimers.clearInterval,
    },
    mocks: {
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        requestReadOverWs: async () => null,
        requestRemote: async (path, options, consume) => {
          const body = JSON.parse(options?.body || "{}");
          if (path.endsWith("/api/workspace/change")) {
            detailRequests.push(body);
            const resp = jsonResponse({
              ok: true,
              root: "E:/wsl-root",
              revision: rev,
              repository: body.repository,
              section: body.section,
              path: body.path,
              kind: "text",
              truncated: false,
              diff: "+hello",
            });
            return consume ? consume(resp) : resp;
          }
          const resp = jsonResponse({
            ok: true,
            root: "E:/wsl-root",
            revision: rev,
            truncated: false,
            repositories: [{ path: "tools", root: "E:/wsl-root/tools", fileCount: 1, truncated: false }],
            files: [{ repository: "tools", path: rawPath, section: "unstaged", status: "M" }],
          });
          return consume ? consume(resp) : resp;
        },
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "platform.js": createPlatformMock(),
      "ui/button.js": createButtonMock(dom.element),
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/input.js": {
        createSearchInput: () => {
          const wrap = dom.element("div");
          const input = dom.element("input");
          const clearButton = dom.element("button");
          wrap.append(input, clearButton);
          return { wrap, input, clearButton, sync: noop, dispose: noop };
        },
      },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/popup.js": createPopupMock(),
      "ui/motion.js": { MOTION_ENTER_FALLBACK_MS: 0, MOTION_EXIT_FALLBACK_MS: 0 },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop, cancelMobileScreenExit: noop, clearMobileScreenRoutes: s => s || {},
        enterMobileScreen: screen => { if (screen) { screen.hidden = false; screen.inert = false; } },
        exitMobileScreen: screen => {
          if (screen) { screen.hidden = true; screen.inert = true; }
          return { active: false, cancel: noop };
        },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop, restoreMobileScreenFocus: noop, stripRelatedReturnToParent: s => s || {},
        trapMobileScreenTabFocus: noop,
      },
      "task-views.js": { mountMobileTaskView: () => ({ dispose: noop }), mountTaskLauncher: () => ({ dispose: noop }), mountTaskView: () => ({ dispose: noop }) },
      "subagent-views.js": { mountMobileSubagentsView: () => ({ dispose: noop }), mountSubagentsView: () => ({ dispose: noop }) },
      "markdown.js": { bindLocalFileReferences: noop, markdown: v => v, releaseMermaidBlocks: noop, renderMermaidBlocks: noop, withStableMessageLayout: (_b, fn) => fn() },
      "file-preview.js": {
        validFileWindow: () => false, renderTextWindow: noop, virtualSource: noop, validResource: () => false,
        mountFileMedia: noop, validFormat: () => false, formatNav: noop, mountPicture: noop,
        renderArchive: noop, renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => toolsLoader.dispose());
  const { mountSessionTools } = await toolsLoader.importModule("session-tools.js");
  const tools = mountSessionTools({
    workspace: toolsWorkspace,
    trigger: toolsTrigger,
    getContext: () => ({ deviceId: "dev-1", threadId: "original-thread", projectId: "proj-1", connected: true }),
    embedded: { id: "emb-tools", onTitle: noop },
  });
  registerCleanup(() => tools.dispose());
  tools.open("changes");
  for (const t of [...toolsTimers.timers.values()]) {
    if (t.delay === 0) {
      toolsTimers.timers.delete(t.id);
      t.callback();
    }
  }
  await flushMicrotasks();
  await flushMicrotasks();
  const changeBtn = toolsWorkspace.querySelector(".session-tools-file");
  assert.ok(changeBtn);
  assert.equal(changeBtn.querySelector(".session-tools-file-name").textContent, String.raw`报告\第一版?.md`);
  assert.equal(changeBtn.querySelector(".session-tools-file-directory").textContent, readableDirectory, "显示用的反斜杠不能被重新拆成真实目录");
  assert.equal(changeBtn.querySelector(".session-tools-file-copy").title, `tools/${readableDirectory}/报告\\第一版?.md`);
  changeBtn.click();
  await flushMicrotasks();
  assert.equal(detailRequests.at(-1).path, rawPath, "变更详情的身份不能使用显示路径");
  assert.equal(detailRequests.at(-1).repository, "tools");
  assert.equal(detailRequests.at(-1).section, "unstaged");
});


test("文件树触屏长按 500ms 弹出右键菜单并抑制合成 click 与迟发 contextmenu，滑动取消不误吞正常点击", async () => {
  const clock = createFakeClock(10000);
  const timers = createFakeTimers();
  const opened = [];
  const rev = "2".repeat(64);
  const h = await mountSessionFilesHarness({
    fakeClock: clock,
    fakeTimers: timers,
    threadId: "mobile-thread",
    embedded: { id: "emb-touch", onOpenFile: path => opened.push(["file", path]) },
    onFileContextMenu: (_event, preview, owner) => opened.push(["menu", preview.path, preview.root, owner.threadId]),
    request: async () => jsonResponse({
      ok: true,
      root: "E:/repo",
      revision: rev,
      path: "",
      truncated: false,
      files: [{ name: "app.ts", path: "src/app.ts", kind: "file", size: 64 }],
    }),
  });

  await h.filesCtrl.open();
  const button = h.workspace.querySelector(".session-tools-file");
  assert.ok(button);

  const findLongPressTimer = () => [...timers.timers.values()].filter(t => t.delay === 500).at(-1);

  // 1) 长按 500ms 触发同款菜单，松手后的合成 click 与迟发 contextmenu 均被抑制。
  button.dispatchEvent({ type: "pointerdown", isPrimary: true, button: 0, pointerType: "touch", pointerId: 1, clientX: 40, clientY: 60 });
  const t1 = findLongPressTimer();
  assert.ok(t1);
  assert.equal(t1.delay, 500);
  clock.advance(500);
  timers.timers.delete(t1.id);
  t1.callback();
  assert.deepEqual(opened, [["menu", "src/app.ts", "E:/repo", "mobile-thread"]]);
  let upPrevented = 0;
  button.dispatchEvent({ type: "pointerup", pointerId: 1, preventDefault() { upPrevented++; }, stopImmediatePropagation() {} });
  assert.equal(upPrevented, 1);
  let ctxPrevented = 0;
  clock.advance(50);
  button.dispatchEvent({ type: "contextmenu", preventDefault() { ctxPrevented++; }, stopPropagation() {} });
  assert.equal(ctxPrevented, 1, "长按松手后迟发的 contextmenu 不得重复弹出");
  assert.equal(opened.length, 1);
  let clickPrevented = 0;
  button.click({ preventDefault() { clickPrevented++; } });
  assert.equal(clickPrevented, 1, "长按触发菜单后的合成 click 必须被抑制");
  assert.equal(opened.length, 1);

  // 2) 移动超过 10px 取消长按，不弹菜单，且不误吞随后的正常点击。
  clock.advance(2000);
  button.dispatchEvent({ type: "pointerdown", isPrimary: true, button: 0, pointerType: "touch", pointerId: 2, clientX: 40, clientY: 60 });
  const t2 = findLongPressTimer();
  assert.ok(t2);
  button.dispatchEvent({ type: "pointermove", pointerId: 2, clientX: 40, clientY: 80 });
  assert.equal(timers.timers.has(t2.id), false);
  assert.equal(h.scrollSignals.at(-1).aborted, true);
  button.click({});
  assert.deepEqual(opened.at(-1), ["file", "src/app.ts"]);

  // 3) 长按 500ms 期间按钮所在列表进入 inert 惰性态或被移出 DOM，定时器触发时必须中止 scroll 监听且不弹菜单。
  clock.advance(2000);
  const list = h.workspace.querySelector(".session-files-list");
  list.inert = true;
  button.dispatchEvent({ type: "pointerdown", isPrimary: true, button: 0, pointerType: "touch", pointerId: 3, clientX: 40, clientY: 60 });
  const inertSignal = h.scrollSignals.at(-1);
  assert.equal(inertSignal.aborted, false);
  const t3 = findLongPressTimer();
  clock.advance(500);
  timers.timers.delete(t3.id);
  t3.callback();
  assert.equal(inertSignal.aborted, true, "inert 容器内按钮长按到期必须中止 scroll 监听");
  assert.equal(opened.length, 2, "inert 容器内按钮不得弹出菜单");

  clock.advance(2000);
  list.inert = false;
  button.dispatchEvent({ type: "pointerdown", isPrimary: true, button: 0, pointerType: "touch", pointerId: 4, clientX: 40, clientY: 60 });
  const pendingSignal = h.scrollSignals.at(-1);
  assert.equal(pendingSignal.aborted, false);
  button.isConnected = false;
  const t4 = findLongPressTimer();
  clock.advance(500);
  timers.timers.delete(t4.id);
  t4.callback();
  assert.equal(pendingSignal.aborted, true, "按钮移出 DOM 后必须中止 window scroll 捕获监听");
  assert.equal(opened.length, 2, "已离树按钮不得弹出菜单");
});


test("文件树右侧显示各仓库的分支和图标，缺失分支时不使用仓库名兜底", async () => {
  const dom = createDomEnv();
  const loader = createHarnessModuleLoader({
    globals: { document: dom.document, window: dom.window },
    mocks: {
      "channels.js": { measurementsExcludingOrigin: () => [], requestReadOverWs: asyncNoop, requestRemote: asyncNoop },
      "markdown.js": { bindLocalFileReferences: noop, markdown: v => v, releaseMermaidBlocks: noop, renderMermaidBlocks: noop, withStableMessageLayout: (_b, fn) => fn() },
      "attachments.js": { safeInlineImageSource: v => v },
      "ui/button.js": {
        createButton: () => dom.element("button"),
        applyButton: n => n,
        setButtonLoading: noop,
        setButtonLabel: noop,
      },
      "ui/input.js": { createSearchInput: () => ({ wrap: dom.element("div"), input: dom.element("input"), dispose: noop }) },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: noop, cancelMobileScreenExit: noop, clearMobileScreenRoutes: s => s,
        enterMobileScreen: noop, exitMobileScreen: noop, hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop, restoreMobileScreenFocus: noop, stripRelatedReturnToParent: s => s,
        trapMobileScreenTabFocus: noop,
      },
      "file-preview.js": {
        validFileWindow: () => false, renderTextWindow: noop, virtualSource: noop, validResource: () => false,
        mountFileMedia: noop, validFormat: () => false, formatNav: noop, mountPicture: noop,
        renderArchive: noop, renderUnavailableFile: noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const { createWorkspaceRepository } = await loader.importModule("session-files.js");
  for (const [name, branch] of [
    ["core", "pre-production"],
    ["sc-video-engine", "feature/render"],
    ["仓库-前端", "feature/界面优化"],
    ["<img src=x>", "<img src=branch>"],
  ]) {
    const badge = createWorkspaceRepository({ name, git: { branch, detachedHead: null } });
    assert.equal(badge.querySelector(".workspace-branch-label").textContent, branch);
    assert.equal(badge.querySelector(".workspace-branch-icon").getAttribute("aria-hidden"), "true");
    assert.ok(badge.querySelector(".workspace-branch-icon").innerHTML.includes("<svg"));
    assert.equal(badge.title, `当前分支：${branch}`);
    assert.equal(badge.getAttribute("aria-label"), badge.title);
    assert.equal(badge.hidden, false);
    assert.ok(badge.className.includes("session-files-repository"));
  }
  for (const [git, label] of [
    [undefined, "分支不可用"],
    [{ unavailable: true }, "分支不可用"],
    [{ branch: null, detachedHead: "a".repeat(40) }, "分离 HEAD · aaaaaaaa"],
    [{ branch: "\nmain" }, "分支不可用"],
  ]) {
    const badge = createWorkspaceRepository({ name: "不能冒充当前分支的仓库名", git });
    assert.equal(badge.querySelector(".workspace-branch-label").textContent, label);
    assert.equal(badge.title, label);
    assert.equal(badge.getAttribute("aria-label"), label);
    assert.equal(badge.hidden, false);
  }
  for (const input of [undefined, null, {}, { name: "" }, { name: "core\nmain" }]) {
    assert.equal(createWorkspaceRepository(input), null);
  }
});

// ---- 夹具 10：真实 diagnostics.js / channels.js / events-client.js 原生 ESM 夹具 ----

async function connectionDiagnosticsHarness({
  android = true,
  extraGlobals = {},
  extraMocks = {},
  getHours = null,
  getTimezoneOffset = null,
} = {}) {
  const logs = [];
  const documentListeners = new Map();
  const windowListeners = new Map();
  const bridgeMessages = [];
  const bridgeListeners = new Map();
  const clock = createFakeClock(1000, { getHours, getTimezoneOffset });
  const fakeTimers = createFakeTimers();

  const addSingle = (map, type, cb) => map.set(type, cb);
  const removeSingle = (map, type) => map.delete(type);

  const docObj = {
    hidden: false,
    cookie: "",
    documentElement: {
      dataset: {},
      classList: { add: noop, remove: noop },
      style: { setProperty: noop, getPropertyValue: () => "" },
      getAnimations: () => [],
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, cb) => addSingle(documentListeners, type, cb),
    removeEventListener: type => removeSingle(documentListeners, type),
  };

  const winObj = {
    location: new URL("https://diagnostics.example/"),
    addEventListener: (type, cb) => addSingle(windowListeners, type, cb),
    removeEventListener: type => removeSingle(windowListeners, type),
  };

  const loader = createHarnessModuleLoader({
    globals: {
      Date: clock.Date,
      performance: clock.performance,
      location: winObj.location,
      window: winObj,
      navigator: { onLine: true },
      document: docObj,
      addEventListener: winObj.addEventListener,
      removeEventListener: winObj.removeEventListener,
      setTimeout: fakeTimers.setTimeout,
      setInterval: fakeTimers.setInterval,
      clearTimeout: fakeTimers.clearTimeout,
      clearInterval: fakeTimers.clearInterval,
      ElvesAndroid: {
        addEventListener: (type, cb) => bridgeListeners.set(type, cb),
        postMessage: text => {
          const message = JSON.parse(text);
          if (message.type === "diagnostics-log") logs.push(message.event);
          else bridgeMessages.push(message);
        },
      },
      ...extraGlobals,
    },
    mocks: {
      "platform.js": {
        isAndroidContainer: () => android,
        getAndroidAppInfo: async () => ({ diagnosticsVersion: 1, requestRoutingVersion: 2 }),
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      ...extraMocks,
    },
  });
  registerCleanup(() => loader.dispose());

  const diagMod = await loader.importModule("diagnostics.js");
  await Promise.resolve();
  await Promise.resolve();

  return {
    loader,
    diagMod,
    document: docObj,
    logs,
    timers: fakeTimers.timers,
    documentListeners,
    windowListeners,
    bridgeMessages,
    bridgeListeners,
    advance: ms => clock.advance(ms),
    now: () => clock.now(),
  };
}


test("诊断快照兼容旧APK并接收一万条日志，拒绝超量和超大桥消息", async () => {
  const h = await connectionDiagnosticsHarness();
  const uploaded = [];
  h.diagMod.configureAndroidDiagnostics({
    getSession: () => ({ device: { id: "diag-dev" } }),
    upload: async (id, bundle) => {
      uploaded.push(bundle);
      return { ok: true, requestId: id };
    },
  });

  const events = Array.from({ length: 10000 }, (_, index) => ({
    timeMs: index,
    source: "web",
    name: "http.complete",
    fields: { path: "/api/read/history", requestId: `history-${index}`, phase: "complete", status: 200 },
  }));
  const snapshot = (requestId, value) => JSON.stringify({
    type: "diagnostics-snapshot",
    requestId,
    bundle: { schemaVersion: 1, capturedAtMs: 10000, app: {}, events: value },
  });

  for (const count of [400, 10000]) {
    const operation = h.diagMod.sendAndroidDiagnostics(`req-${count}`);
    await flushMicrotasks();
    const { requestId } = h.bridgeMessages.at(-1);
    const data = snapshot(requestId, events.slice(0, count));
    if (count === 10000) assert.ok(data.length > 384 * 1024, "大快照不能再被旧桥消息上限丢弃");
    h.bridgeListeners.get("message")({ data });
    await operation;
    const result = uploaded.at(-1);
    assert.equal(result.events.length, count);
    assert.equal(result.events[0].timeMs, 0);
    assert.equal(result.events.at(-1).timeMs, count - 1);
  }

  for (const kind of ["count", "bytes"]) {
    let completed = false;
    const operation = h.diagMod.sendAndroidDiagnostics(`req-${kind}`).then(result => {
      completed = true;
      return result;
    });
    await flushMicrotasks();
    const { requestId } = h.bridgeMessages.at(-1);
    const data = kind === "count"
      ? snapshot(requestId, [...events, events[0]])
      : snapshot(requestId, []) + " ".repeat(4 * 1024 * 1024 + 64 * 1024);
    h.bridgeListeners.get("message")({ data });
    await Promise.resolve();
    assert.equal(completed, false, "超限桥消息不能作为成功快照交付");
    h.bridgeListeners.get("message")({ data: snapshot(requestId, []) });
    await operation;
    assert.equal(uploaded.at(-1).events.length, 0);
  }
  assert.equal(h.timers.size, 0);
});


test("连接诊断关联标识只附加到状态探测，保留业务请求和既有查询参数", async () => {
  const h = await connectionDiagnosticsHarness();
  const origin = "https://diagnostics.example";
  const options = { method: "GET" };
  const trace = h.diagMod.traceDiagnosticRequest("/api/session?existing=1", options, origin);
  const url = new URL(trace.path, origin);
  const requestId = url.searchParams.get("diag");
  assert.match(requestId, /^http-[A-Za-z0-9_-]+$/);
  assert.equal(url.searchParams.get("existing"), "1");
  trace.response(jsonResponse({ ok: true }));
  trace.finish();
  assert.deepEqual(h.logs.map(event => event.fields.requestId), [requestId, requestId, requestId]);
  assert.equal(h.logs[0].fields.path, "/api/session");
  assert.equal(JSON.stringify(h.logs).includes("existing"), false);
  const action = h.diagMod.traceDiagnosticRequest("/api/action/send", { method: "POST" }, origin);
  assert.equal(action.path, "/api/action/send");
  assert.deepEqual(options, { method: "GET" });
  const browser = await connectionDiagnosticsHarness({ android: false });
  assert.equal(browser.diagMod.traceDiagnosticRequest("/api/session", options, origin).path, "/api/session");
});


test("连接诊断保留关闭码与恢复状态，剔除消息凭证、原始关闭文本和越界字段", async () => {
  const h = await connectionDiagnosticsHarness();
  h.diagMod.recordDiagnostic("socket.closed", {
    path: "/api/events/ws?channel_token=secret",
    requestId: "ws-test",
    closeCode: 1006,
    wasClean: false,
    isTrusted: true,
    delayMs: 500,
    backgroundMs: 4 * 60 * 60 * 1000,
    attempt: 2,
    prompt: "private-message",
    token: "secret",
    cookie: "secret",
    closeReason: "private-server-text",
    reason: "private-server-text",
  });
  assert.deepEqual(h.logs[0].fields, {
    path: "/api/events/ws",
    requestId: "ws-test",
    closeCode: 1006,
    wasClean: false,
    isTrusted: true,
    delayMs: 500,
    backgroundMs: 14400000,
    attempt: 2,
  });
  h.diagMod.recordDiagnostic("socket.closed", {
    closeCode: 65536,
    wasClean: "false",
    isTrusted: 1,
    delayMs: 86400001,
    backgroundMs: -1,
    attempt: 1.5,
  });
  assert.deepEqual(h.logs[1].fields, {});
  h.diagMod.setDiagnosticSink(() => { throw new Error("diagnostic failure"); });
  assert.doesNotThrow(() => h.diagMod.recordDiagnostic("socket.error", { reason: "network-error" }));
});


test("主题日志保留小数光照和固定判断字段，未知文本及非法年龄不会上传", async () => {
  const h = await connectionDiagnosticsHarness();
  h.diagMod.recordDiagnostic("theme.transition", {
    lux: 44.99,
    previousLux: 10.01,
    theme: "dark",
    previousTheme: "light",
    targetTheme: "dark",
    themeMode: "auto",
    decision: "applied",
    reason: "sensor",
    phase: "after",
    sampleAgeMs: 2100,
    stableMs: 5000,
    themeSequence: 1,
    localHour: 21,
    timezoneOffsetMinutes: -480,
    lightLux: 5,
    darkLux: 4,
    effectiveLightLux: 13.125,
    themeLuxShift: 8.125,
    supported: true,
    registered: false,
    token: "private",
    message: "private",
  });
  assert.deepEqual(h.logs[0].fields, {
    lux: 44.99,
    previousLux: 10.01,
    theme: "dark",
    previousTheme: "light",
    targetTheme: "dark",
    themeMode: "auto",
    decision: "applied",
    reason: "sensor",
    phase: "after",
    sampleAgeMs: 2100,
    stableMs: 5000,
    themeSequence: 1,
    localHour: 21,
    timezoneOffsetMinutes: -480,
    lightLux: 5,
    darkLux: 4,
    effectiveLightLux: 13.125,
    themeLuxShift: 8.125,
    supported: true,
    registered: false,
  });
  h.diagMod.recordDiagnostic("theme.sample", {
    lux: Infinity,
    previousLux: -1,
    sampleAgeMs: -1,
    themeSequence: NaN,
    localHour: 24,
    timezoneOffsetMinutes: -841,
    theme: "private",
    themeMode: "private",
    phase: "private",
    reason: "private",
    lightLux: 41,
    darkLux: -1,
    effectiveLightLux: -1,
    themeLuxShift: Infinity,
  });
  assert.deepEqual(h.logs[1].fields, {});
});


test("光照桥兼容旧APK，非法诊断年龄不改变原有光照回调", async () => {
  const values = [];
  const messages = [];
  const listeners = new Map();
  const loader = createHarnessModuleLoader({
    globals: {
      ElvesAndroid: { postMessage: value => messages.push(JSON.parse(value)) },
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: name => listeners.delete(name),
    },
  });
  registerCleanup(() => loader.dispose());

  const { subscribeAndroidAmbientLight } = await loader.importModule("platform.js");
  const unsubscribe = subscribeAndroidAmbientLight(status => values.push(status));
  const emit = detail => listeners.get("elves-ambient-light")({ detail });
  for (const detail of [
    { type: "ambient-light", supported: true, lux: 9.99 },
    { type: "ambient-light", supported: true, lux: 45.125, sampleAgeMs: 90000 },
    { type: "ambient-light", supported: true, lux: 20.5, sampleAgeMs: -1 },
    { type: "ambient-light", supported: false },
  ]) emit(detail);
  assert.deepEqual(values.map(value => ({ ...value })), [
    { supported: true, lux: 9.99, sampleAgeMs: null },
    { supported: true, lux: 45.125, sampleAgeMs: 90000 },
    { supported: true, lux: 20.5, sampleAgeMs: null },
    { supported: false, lux: null, sampleAgeMs: null },
  ]);
  assert.ok(values.every(Object.isFrozen));
  emit({ type: "ambient-light", supported: true, lux: -1 });
  assert.equal(values.length, 4);
  unsubscribe();
  assert.equal(listeners.size, 0);
  assert.deepEqual(messages.map(value => value.type), ["ambient-light-subscribe", "ambient-light-unsubscribe"]);
});

// ---- 夹具 11：真实 features/appearance/theme.js + apply.js + diagnostics.js ----

async function themeDiagnosticsHarness({ android = true, systemDark = false } = {}) {
  let hour = 21;
  let ambient = null;
  let darkScheme = systemDark;
  const mediaListeners = new Set();
  const disk = storage({ "elves-has-remote-background-v1": "0" });
  const dom = createDomEnv();

  const h = await connectionDiagnosticsHarness({
    android,
    getHours: () => hour,
    getTimezoneOffset: () => -480,
    extraGlobals: {
      localStorage: disk,
      matchMedia: query => ({
        matches: /\(prefers-color-scheme:\s*dark\)/.test(query) ? darkScheme : false,
        addEventListener: (type, callback) => { if (type === "change") mediaListeners.add(callback); },
        removeEventListener: (type, callback) => { if (type === "change") mediaListeners.delete(callback); },
      }),
    },
    extraMocks: {
      "platform.js": {
        isAndroidContainer: () => android,
        getAndroidAppInfo: async () => ({ diagnosticsVersion: 1, requestRoutingVersion: 2 }),
        subscribeAndroidAmbientLight: callback => { ambient = callback; return noop; },
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => null, element: dom.element },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/appearance/theme-files.js": {
        THEME_ID_PATTERN: /^[a-z0-9-]+$/,
        appearanceContrastMax: 100,
        appearanceContrastMin: 0,
        appearanceThemes: {
          elver: {
            colors: {
              light: { background: "#ffffff", foreground: "#111111", accent: "#007aff", contrast: 45 },
              dark: { background: "#111111", foreground: "#ffffff", accent: "#007aff", contrast: 60 },
            },
          },
        },
        builtinThemesLoaded: true,
        cloneThemeColors: v => structuredClone(v),
        defaultThemePresetId: "elver",
        fallbackThemePalette: {
          light: { background: "#ffffff", foreground: "#111111", accent: "#007aff", contrast: 45 },
          dark: { background: "#111111", foreground: "#ffffff", accent: "#007aff", contrast: 60 },
        },
        hydrateCachedBuiltinThemes: () => false,
        listAppearanceThemes: () => [],
        loadBuiltinThemes: async () => ({ ok: true }),
        parseThemeDocument: v => v,
        parseThemeManifest: v => v,
        registerAppearanceThemes: noop,
        removeAppearanceTheme: noop,
        resetAppearanceThemeRegistry: noop,
        resolveThemePalette: () => ({
          light: { background: "#ffffff", foreground: "#111111", accent: "#007aff", contrast: 45 },
          dark: { background: "#111111", foreground: "#ffffff", accent: "#007aff", contrast: 60 },
        }),
        serializeThemeDocument: v => JSON.stringify(v),
        upsertAppearanceTheme: noop,
      },
      "features/composer/composer-menus.js": { refitComposerMenus: noop },
      "features/composer/prompt-editor.js": {
        invalidateEditorHeightCache: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/messages/media-state.js": { scheduleMermaidBlocks: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "core/pane-registry.js": { notifySidePanesThemeOrLayoutChanged: noop },
    },
  });

  const [themeMod, applyMod] = await Promise.all([
    h.loader.importModule("features/appearance/theme.js"),
    h.loader.importModule("features/appearance/apply.js"),
  ]);

  // 先在 manual 模式启动挂载定时器和传感器订阅（不触发 startup 的自动切换与 themeDiagnosticSequence 递增），再进入 auto 干净测试态。
  themeMod.appearance.themeMode = "manual";
  themeMod.appearance.theme = "light";
  applyMod.startAppearance();
  h.logs.length = 0;
  themeMod.appearance.themeMode = "auto";
  themeMod.appearance.theme = "light";
  themeMod.setAmbientLightStatus({ supported: false, lux: null });

  // 通过公开 mountAutomaticThemeLightSetting 取得真实滑块控件，供测试驱动 setAutomaticThemeLightLux
  const sliderHost = dom.element("div");
  applyMod.mountAutomaticThemeLightSetting(sliderHost);
  const sliderInput = sliderHost.querySelector("#appearance-auto-light-lux");

  const timerEntry = [...h.timers.values()].find(t => t.interval && t.delay === 60_000);
  assert.ok(timerEntry, "startAppearance 必须注册 60 秒自动主题定时器");

  return {
    ...h,
    dom,
    disk,
    themeMod,
    applyMod,
    appearance: themeMod.appearance,
    hour: value => { hour = value; },
    setSystemDark: value => {
      darkScheme = Boolean(value);
      for (const listener of mediaListeners) listener({ matches: darkScheme });
    },
    sensor: (lux, sampleAgeMs = 0) => ambient?.({ supported: lux !== null, lux, sampleAgeMs }),
    tickAutoTheme: () => timerEntry.callback(),
    setLightLuxViaSlider(value) {
      assert.ok(sliderInput, "Android 端应挂载光照阈值滑块");
      sliderInput.value = String(value);
      return sliderInput.oninput();
    },
    runAfter: delay => {
      const timer = [...h.timers.entries()].find(([, value]) => !value.interval && value.delay === delay);
      assert.ok(timer, `缺少 ${delay}ms 诊断回调`);
      h.timers.delete(timer[0]);
      timer[1].callback();
    },
  };
}


test("主题切换保留前后真实光照及年龄，延迟采证不会提前应用下一次切换", async () => {
  const h = await themeDiagnosticsHarness();
  h.sensor(60.25);
  h.advance(2000);
  h.sensor(8.5);
  assert.equal(h.appearance.theme, "light");
  assert.equal([...h.timers.values()].filter(timer => !timer.interval).length, 0);
  h.advance(4999);
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "light");
  h.advance(1);
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "dark");
  const before = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before");
  assert.deepEqual(before.map(event => event.fields.lux), [60.25, 8.5]);
  const after = h.logs.find(event => event.name === "theme.transition" && event.fields.phase === "after").fields;
  assert.deepEqual({ ...after }, {
    theme: "dark",
    themeMode: "auto",
    themeSequence: 1,
    supported: true,
    lux: 8.5,
    previousLux: 60.25,
    sampleAgeMs: 5000,
    localHour: 21,
    timezoneOffsetMinutes: -480,
    visible: true,
    lightLux: 10,
    darkLux: 9,
    effectiveLightLux: 10,
    themeLuxShift: 0,
    previousTheme: "light",
    targetTheme: "dark",
    reason: "timer",
    phase: "after",
  });
  h.advance(2000);
  h.sensor(12.25);
  h.runAfter(2000);
  h.advance(3000);
  h.sensor(60.125);
  h.runAfter(5000);
  h.advance(5000);
  h.runAfter(10000);
  const samples = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "after");
  assert.deepEqual(samples.map(event => event.fields.lux), [12.25, 60.125, 60.125]);
  assert.deepEqual(samples.map(event => event.fields.durationMs), [2000, 5000, 10000]);
  assert.deepEqual(samples.map(event => event.fields.sampleAgeMs), [0, 0, 5000]);
  assert.equal(h.appearance.theme, "dark", "诊断回调不能推进已满 5 秒的切换候选");
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "light", "原有业务触发仍可应用稳定候选");
  h.windowListeners.get("pagehide")();
  assert.equal([...h.timers.values()].filter(timer => !timer.interval).length, 0);
});


test("自动主题使用21:00至次日08:00夜间范围，默认9/10lux滞回并保留候选取消规则", async () => {
  const h = await themeDiagnosticsHarness();
  for (const hour of [7, 8, 19, 20, 21, 22]) {
    h.hour(hour);
    for (const lux of [null, 0, 9, 9.01, 9.99, 10, 35, 100]) {
      h.themeMod.setAmbientLightStatus({ supported: lux !== null, lux });
      for (const current of ["light", "dark"]) {
        const expected = hour >= 8 && hour < 21 ? "light"
          : lux === null || lux <= 9 ? "dark" : lux >= 10 ? "light" : current;
        assert.equal(h.themeMod.automaticAppearanceTheme(undefined, current), expected);
      }
    }
  }
  h.hour(20);
  h.sensor(0);
  h.advance(5000);
  h.sensor(0);
  assert.equal(h.appearance.theme, "light", "21:00 前即使光线为 0 lux 也不得切深色");
  h.hour(21);
  h.sensor(5);
  h.advance(3000);
  h.sensor(50);
  assert.equal(h.appearance.theme, "light");
  assert.equal(h.logs.find(event => event.fields.decision === "cancelled").fields.durationMs, 3000);

  const browser = await themeDiagnosticsHarness({ android: false, systemDark: false });
  browser.hour(21);
  browser.sensor(0);
  browser.advance(5000);
  browser.tickAutoTheme();
  assert.equal(browser.appearance.theme, "light", "PC 与独立 Harness 在系统为浅色时不得按夜间时间或光线切深色");
  browser.hour(12);
  browser.setSystemDark(true);
  assert.equal(browser.appearance.theme, "dark", "PC 与独立 Harness 系统切换深色时应即时跟随，不等待 5 秒且不受白天时间限制");
  browser.hour(22);
  browser.setSystemDark(false);
  assert.equal(browser.appearance.theme, "light", "PC 与独立 Harness 系统切回浅色时应即时恢复浅色");
  assert.equal(browser.logs.length, 0);
  assert.equal([...browser.timers.values()].filter(timer => !timer.interval).length, 0);
});


test("自定义光照阈值按所选数值切回浅色，修改后重新累计五秒稳定时间", async () => {
  const h = await themeDiagnosticsHarness();
  for (const threshold of [5, 10, 25, 35, 40]) {
    h.appearance.automaticThemeLightLux = threshold;
    const darkLux = Math.min(10, threshold - 1);
    for (const [lux, current, expected] of [
      [darkLux, "light", "dark"], [darkLux + 0.01, "light", "light"],
      [threshold - 0.01, "dark", "dark"], [threshold - 0.01, "light", "light"],
      [threshold, "dark", "light"], [threshold + 0.01, "dark", "light"],
    ]) {
      h.themeMod.setAmbientLightStatus({ supported: true, lux });
      assert.equal(h.themeMod.automaticAppearanceTheme(undefined, current), expected, `${threshold} lux/${lux} lux`);
    }
  }
  h.appearance.theme = "dark";
  h.appearance.automaticThemeLightLux = 35;
  h.sensor(37);
  h.advance(4000);
  assert.equal(h.setLightLuxViaSlider(40), true);
  h.advance(5000);
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "dark", "升高阈值后原有切亮候选必须失效");
  assert.equal(h.setLightLuxViaSlider(35), true);
  h.advance(4999);
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "dark");
  h.advance(1);
  h.tickAutoTheme();
  assert.equal(h.appearance.theme, "light");
  for (const invalid of [4, 41, 35.5, NaN, "invalid", ""]) {
    assert.equal(h.setLightLuxViaSlider(invalid), false);
    assert.equal(h.appearance.automaticThemeLightLux, 35);
  }
  // 同时验证字符串数字持久化值（"40"）被 readAppearance 拒绝并回退默认 10
  h.disk.setItem("elves-web-appearance", JSON.stringify({ themeMode: "auto", automaticThemeLightLux: "40" }));
  assert.equal(h.themeMod.readAppearance().automaticThemeLightLux, 10);
});


function enterAutomaticDarkTheme(h, beforeLux = 0, afterLux = 8) {
  h.appearance.automaticThemeLightLux = 5;
  h.sensor(beforeLux);
  h.advance(5000);
  h.sensor(beforeLux);
  assert.equal(h.appearance.theme, "dark");
  h.advance(1000);
  h.sensor(afterLux);
  h.advance(2001);
  h.sensor(afterLux);
}


test("自动主题从第一次切换补偿0到8lux偏移，环境继续变亮仍按原五秒切回浅色", async () => {
  const h = await themeDiagnosticsHarness();
  enterAutomaticDarkTheme(h);
  for (let sample = 0; sample < 40; sample++) {
    h.advance(2000);
    h.sensor(8);
  }
  const applied = h.logs.filter(event => event.name === "theme.decision" && event.fields.decision === "applied");
  assert.deepEqual(applied.map(event => event.fields.theme), ["dark"]);
  assert.equal(h.appearance.theme, "dark");
  assert.equal(h.appearance.automaticThemeLightLux, 5, "补偿不能改写用户保存的浅色阈值");
  const calibration = h.logs.filter(event => event.name === "theme.calibration");
  assert.equal(calibration.length, 1, "稳定读数不重复校准或刷日志");
  assert.equal(calibration[0].fields.previousLux, 0);
  assert.equal(calibration[0].fields.themeLuxShift, 8);
  assert.equal(calibration[0].fields.effectiveLightLux, 13);
  h.sensor(12.99);
  h.advance(6000);
  h.sensor(12.99);
  assert.equal(h.appearance.theme, "dark");
  h.sensor(13);
  h.advance(4999);
  h.sensor(13);
  assert.equal(h.appearance.theme, "dark");
  h.advance(1);
  h.sensor(13);
  assert.equal(h.appearance.theme, "light");
});


test("自动主题偏移按变化量计算，正负及零偏移都保留原阈值间隔", async () => {
  for (const [before, after, expectedShift] of [[4, 12, 8], [4, 0, -4], [0, 0, 0]]) {
    const h = await themeDiagnosticsHarness();
    enterAutomaticDarkTheme(h, before, after);
    assert.equal(h.appearance.theme, "dark");
    assert.equal(h.logs.find(event => event.name === "theme.calibration").fields.themeLuxShift, expectedShift);
    const target = 5 + expectedShift;
    h.sensor(target - 0.01);
    h.advance(6000);
    h.sensor(target - 0.01);
    assert.equal(h.appearance.theme, "dark");
    h.sensor(target);
    h.advance(5000);
    h.sensor(target);
    assert.equal(h.appearance.theme, "light");
  }
});


test("自动主题校准排除切换前缓存，三秒后环境变化不再归为界面偏移，手动和白天可重置", async () => {
  const cached = await themeDiagnosticsHarness();
  cached.appearance.automaticThemeLightLux = 5;
  cached.sensor(0);
  cached.advance(5000);
  cached.sensor(0);
  cached.advance(1000);
  cached.sensor(8, 6000);
  assert.equal(cached.logs.filter(event => event.name === "theme.calibration").length, 0);
  cached.advance(500);
  cached.sensor(8);
  assert.equal(cached.logs.find(event => event.name === "theme.calibration").fields.themeLuxShift, 8);
  cached.advance(2000);
  cached.sensor(9);
  assert.equal(cached.logs.filter(event => event.name === "theme.calibration").length, 1);

  for (const action of ["manual", "threshold", "daytime"]) {
    const h = await themeDiagnosticsHarness();
    enterAutomaticDarkTheme(h);
    if (action === "manual") {
      h.applyMod.setAppearanceThemeMode("manual", { theme: "light" });
    } else if (action === "threshold") {
      h.setLightLuxViaSlider(6);
      h.sensor(8);
      h.advance(5000);
      h.sensor(8);
    } else {
      h.hour(8);
      h.tickAutoTheme();
      h.advance(5000);
      h.tickAutoTheme();
    }
    assert.equal(h.appearance.theme, "light", action);
    assert.equal(h.logs.at(-1).fields.themeLuxShift, 0, action);
  }
});


test("自动主题支持深色切浅色白屏压低双向补偿，读数归零仍可切深色且单次偏移受20lux上限保护", async () => {
  const h = await themeDiagnosticsHarness();
  h.appearance.theme = "dark";
  h.appearance.automaticThemeLightLux = 12;
  h.sensor(13.97);
  h.advance(5000);
  h.sensor(13.97);
  assert.equal(h.appearance.theme, "light", "深色下 13.97 lux 满 5 秒应切到浅色");
  // 模拟屏下白屏过扣：切浅色 2 秒后读数从 13.97 压低至 3.74（非零）
  h.advance(2000);
  h.sensor(3.74);
  const lightCalibration = h.logs.filter(event => event.name === "theme.calibration").at(-1);
  assert.ok(lightCalibration, "切浅色后的白屏压低应记录 theme.calibration");
  assert.equal(Number(lightCalibration.fields.themeLuxShift.toFixed(2)), -10.23);
  for (let sample = 0; sample < 6; sample++) {
    h.advance(2000);
    h.sensor(3.51);
  }
  assert.equal(h.appearance.theme, "light", "补回 10.23 lux 压低量后 3.51 -> 13.74 > 10，不得在灯光下反弹回深色");
  // 真正关灯读数跌至 0（饱和截断）时不能继续加回压低量，须在 5 秒后切回深色
  h.advance(2000);
  h.sensor(0);
  h.advance(4999);
  h.sensor(0);
  assert.equal(h.appearance.theme, "light");
  h.advance(1);
  h.sensor(0);
  assert.equal(h.appearance.theme, "dark", "读数归零时必须允许切回深色");

  // 验证切深色后手移开/开灯引起的大幅上升（如 4.89 -> 35.12）受 20 lux 上限约束
  const capped = await themeDiagnosticsHarness();
  capped.appearance.automaticThemeLightLux = 12;
  capped.sensor(4.89);
  capped.advance(5000);
  capped.sensor(4.89);
  assert.equal(capped.appearance.theme, "dark");
  capped.advance(1000);
  capped.sensor(35.12);
  const darkCalibration = capped.logs.filter(event => event.name === "theme.calibration").at(-1);
  assert.equal(darkCalibration.fields.themeLuxShift, 20, "正向偏移上限应收敛为 20 lux");
  assert.equal(darkCalibration.fields.effectiveLightLux, 32, "35.12 应大于 12 + 20，不应锁死深色");
  capped.advance(5000);
  capped.sensor(35.12);
  assert.equal(capped.appearance.theme, "light");
});


test("Android 主容器主题变更通过 system-bars 桥接同步状态栏与导航栏背景色并去重", async () => {
  const posted = [];
  const androidLoader = createHarnessModuleLoader({
    globals: {
      ElvesAndroid: { postMessage: message => { posted.push(JSON.parse(message)); } },
    },
  });
  registerCleanup(() => androidLoader.dispose());
  const androidPlatform = await androidLoader.importModule("platform.js");
  assert.equal(androidPlatform.syncAndroidSystemBars("#222222"), true);
  assert.equal(androidPlatform.syncAndroidSystemBars("#222222"), true, "同色重复调用应去重不重复发桥消息");
  assert.equal(androidPlatform.syncAndroidSystemBars("#FFFFFF"), true);
  assert.equal(androidPlatform.syncAndroidSystemBars("rgb(0,0,0)"), false, "非法色值不得发往原生");
  assert.deepEqual(posted, [
    { type: "system-bars", background: "#222222" },
    { type: "system-bars", background: "#ffffff" },
  ]);

  const desktopLoader = createHarnessModuleLoader({
    globals: { ElvesAndroid: undefined },
  });
  registerCleanup(() => desktopLoader.dispose());
  const desktopPlatform = await desktopLoader.importModule("platform.js");
  assert.equal(desktopPlatform.syncAndroidSystemBars("#222222"), false, "非 Android 容器不得发送 system-bars");
});


test("光照滑块仅在自动主题下显示，5至40可保存并在切换模式后保留", async () => {
  const h = await themeDiagnosticsHarness();
  h.appearance.themeMode = "manual";
  const host = h.dom.element("div");
  const sync = h.applyMod.mountAutomaticThemeLightSetting(host);
  h.themeMod.setSyncAppearanceThemeControls(sync);
  const input = host.children[0].children[1].children[0];
  const output = host.children[0].children[1].children[1];
  const hint = host.children[1];
  assert.equal(host.hidden, true);
  assert.equal(input.disabled, true);
  assert.equal(input.min, "5");
  assert.equal(input.max, "40");
  assert.equal(input.step, "1");
  assert.equal(output.getAttribute("for"), input.id);
  h.applyMod.setAppearanceThemeMode("auto");
  assert.equal(host.hidden, false);
  assert.equal(input.disabled, false);
  assert.equal(input.value, "10");
  assert.equal(output.textContent, "10 lux");
  assert.equal(input.style.getPropertyValue("--range-fill"), `${5 / 35 * 100}%`);
  assert.equal(hint.textContent, "光线达到此数值后切换为浅色，当前 -- lux");
  for (const [lux, displayed] of [[26.544523, "26.54"], [79.308532, "79.31"], [0, "0"], [null, "--"]]) {
    h.sensor(lux);
    assert.equal(hint.textContent, `光线达到此数值后切换为浅色，当前 ${displayed} lux`);
    assert.equal(input.value, "10", "实时光照不能覆盖设置的切换阈值");
  }
  for (const value of [5, 40]) {
    input.value = String(value);
    input.oninput();
    assert.equal(output.textContent, `${value} lux`);
    assert.equal(h.themeMod.readAppearance().automaticThemeLightLux, value);
    assert.equal(input.style.getPropertyValue("--range-fill"), value === 5 ? "0%" : "100%");
  }
  h.applyMod.setAppearanceThemeMode("manual");
  assert.equal(host.hidden, true);
  assert.equal(input.disabled, true);
  assert.equal(h.themeMod.readAppearance().automaticThemeLightLux, 40);
  h.applyMod.setAppearanceThemeMode("auto");
  assert.equal(input.value, "40");
  Object.assign(h.appearance, h.themeMod.defaultAppearance());
  sync();
  assert.equal(input.value, "10");

  // 非 Android 端（PC 与独立 Harness 网页）：不挂载且始终隐藏光照阈值设置，外观标题为“主题模式”。
  const pc = await themeDiagnosticsHarness({ android: false, systemDark: true });
  const pcHost = pc.dom.element("div");
  const pcSync = pc.applyMod.mountAutomaticThemeLightSetting(pcHost);
  pc.themeMod.setSyncAppearanceThemeControls(pcSync);
  assert.equal(pcHost.hidden, true);
  assert.equal(pcHost.children.length, 0);
  pc.applyMod.setAppearanceThemeMode("auto");
  assert.equal(pcHost.hidden, true, "非 Android 切换自动主题模式后也不应显示光照阈值");
  assert.equal(pcHost.children.length, 0);
  assert.equal(pc.appearance.theme, "dark", "非 Android 切换自动主题模式时应按系统颜色立即生效");
  pc.setSystemDark(false);
  assert.equal(pc.appearance.theme, "light");
  pc.applyMod.setAppearanceThemeMode("manual", { theme: "dark" });
  pc.setSystemDark(false);
  assert.equal(pc.appearance.theme, "dark", "手动深色模式不应受系统颜色变化覆盖");

  // 真实挂载 features/appearance/dialog.js 校验设置→外观页渲染“主题模式”标签及 aria-labelledby 绑定
  {
    const env = createDomEnv({ width: 1280, height: 800 });
    const screen = env.element("div");
    let capturedHtml = "";
    Object.defineProperty(screen, "innerHTML", {
      get() { return capturedHtml; },
      set(val) { capturedHtml = String(val ?? ""); },
    });
    const fakeNode = () => {
      const node = env.element("div");
      node.value = "";
      node.checked = false;
      node.focus = noop;
      node.click = noop;
      node.querySelector = () => fakeNode();
      node.querySelectorAll = () => [];
      node.closest = () => {
        const parent = env.element("div");
        parent.append(env.element("span"));
        return parent;
      };
      return node;
    };
    const nodesBySel = new Map();
    const getNode = sel => {
      if (!nodesBySel.has(sel)) nodesBySel.set(sel, fakeNode());
      return nodesBySel.get(sel);
    };
    screen.querySelector = sel => getNode(sel);
    screen.querySelectorAll = () => [];
    const origCreateElement = env.document.createElement.bind(env.document);
    env.document.createElement = tag => {
      const el = origCreateElement(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: text => ({ width: String(text || "").length * 8 }) });
      }
      return el;
    };
    const dialogLoader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        matchMedia: env.window.matchMedia,
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        ResizeObserver: class { observe() {} disconnect() {} },
        MutationObserver: class { observe() {} disconnect() {} },
        localStorage: storage(),
        sessionStorage: storage(),
        location: new URL("http://127.0.0.1:45222/"),
        history: env.window.history,
      },
      mocks: {
        "ui/dom.js": { $: sel => getNode(sel), element: env.element, button: () => fakeNode() },
        "ui/button.js": createButtonMock(env.element),
        "ui/icons.js": { icon: name => env.element("span", "ui-icon", name) },
        "ui/input.js": {
          ...(await import("../../assets/harness/ui/input.js")),
          applyUnitInput: () => ({ setError() {}, sync() {} }),
          createTextInput: () => fakeNode(),
        },
        "ui/motion.js": { MOTION_EXIT_FALLBACK_MS: 200, prefersReducedMotion: () => true, waitForMotionEnd: () => null },
        "ui/notice.js": { notice() {} },
        "ui/popup.js": createPopupMock(),
        "ui/select.js": { selectControl: () => fakeNode(), setSelectOptions() {}, setSelectValue() {} },
        "ui/segmented.js": { createSegmented: () => ({ root: fakeNode(), setValue() {}, setDisabled() {} }) },
        "ui/switch.js": { createSwitch: () => fakeNode(), setSwitchState() {} },
        "ui/tooltip.js": { dismissPinnedRichTooltip() {} },
        "ui/dialog.js": { confirmAction: async () => true },
        "diagnostics.js": createDiagnosticsMock({ exportAndroidDiagnostics() {}, sendAndroidDiagnostics: async () => {} }),
        "permissions.js": { mountInstancePermissions: () => ({ refresh: async () => {}, dispose() {} }) },
        "platform.js": createPlatformMock({
          getAndroidAppInfo: async () => null,
          getAndroidNotificationSettings: async () => null,
          openAndroidNotificationSystemSettings: async () => {},
          requestAndroidNotificationPermission: async () => {},
          subscribeAndroidNotificationSettings: () => () => {},
        }),
        "pwa.js": { getPwaCacheState: () => ({ status: "idle" }), retryPwaCache: async () => {} },
        "core/actions.js": createActionsMock(),
        "core/pane-registry.js": { readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }) },
        "core/state.js": createStateMock({ connected: true, session: { device: { id: "dev-theme" }, readOnly: false, capabilities: {} } }),
        "features/api.js": { api: async () => ({ ok: true }) },
        "features/appearance/apply.js": {
          applyAppearance() {},
          mountAutomaticThemeLightSetting: () => () => {},
          setAppearanceThemeMode() {},
          syncRemoteBackground: async () => {},
        },
        "features/conversation/live-store.js": { pruneLiveThreadStores() {} },
        "features/composer/options-state.js": { rememberInstancePermissionCatalog() {} },
        "features/session/capabilities.js": createCapabilitiesMock(),
        "features/session/instance-catalog.js": { renderSessionInstances() {} },
        "features/session/instances.js": { availableSessionInstances: () => [], installedSessionInstances: () => [] },
        "features/settings/remote-settings.js": { mountRemoteSettings: () => ({ refresh: async () => {}, dispose() {} }) },
        "features/settings/conversation-naming.js": { mountConversationNaming: () => ({ refresh: async () => {}, dispose() {} }) },
        "features/settings/mcp-settings.js": { mountMcpSettings: () => ({ refresh: async () => {}, dispose() {} }) },
        "features/settings/skills-settings.js": { mountSkillsSettings: () => ({ refresh: async () => {}, dispose() {} }) },
        "features/settings/instance-settings-cache.js": { settingsEnvironments: async () => [], settingsPageCache: () => ({ get: () => null, set() {}, clear() {} }) },
        "features/settings/instance-settings.js": {
          instanceSettingPages: [{ id: "types", section: "general", pageId: "appearance-types-page" }],
          mountInstanceSettingsPage: () => ({ show: async () => {}, refresh: async () => {}, dispose() {}, showApiSettings: () => false }),
          mountShortcuts: () => ({ refresh() {}, dispose() {} }),
          readRememberedSettingsInstance: () => "",
          settingsNavigation: [{ id: "personal", label: "个人", items: [{ id: "customization", label: "外观" }] }],
        },
        "features/shell-state.js": { sessionMenu: null },
        "features/sidebar/list-state.js": { projectVisibleThreadCounts: () => new Map() },
      },
    });
    try {
      const dialogMod = await dialogLoader.importModule("features/appearance/dialog.js");
      const settingsPage = dialogMod.mountSettingsPage(screen, { onBack: noop, onBeforeBack: () => true });
      assert.match(capturedHtml, /<span id="appearance-theme-label">主题模式<\/span>/, "设置→外观页应渲染“主题模式”标签");
      assert.match(capturedHtml, /id="appearance-theme-slot"[^>]*aria-labelledby="appearance-theme-label"/);
      if (typeof settingsPage === "function") settingsPage();
      else settingsPage?.dispose?.();
    } finally {
      dialogLoader.dispose();
    }
  }
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(
      ".appearance-card > .appearance-field:has(+#appearance-auto-light-setting[hidden])",
      "border-bottom",
      "0",
      { media: null },
    )
      && sheet.hasDeclaration(
        ".appearance-card > .appearance-field:has(+#appearance-auto-light-setting[hidden])",
        "min-height",
        /^calc\(var\(--settings-control-height,\s*36px\)\s*\+\s*24px\)$/,
        { media: null },
      ),
  );
});


test("主题诊断限制前序采样数量，缓存及旧APK缺少的采样时间不会伪装成新读数", async () => {
  const h = await themeDiagnosticsHarness();
  for (let index = 0; index < 12; index++) {
    h.sensor(60 + index, 90_000);
    h.advance(1000);
  }
  h.applyMod.setAppearanceThemeMode("manual");
  const samples = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before");
  assert.equal(samples.length, 8);
  assert.equal(samples[0].fields.sampleAgeMs, 98_000);
  const transitions = h.logs.filter(event => event.name === "theme.transition");
  assert.deepEqual(transitions.map(event => event.fields.themeMode), ["auto", "manual"]);
  h.advance(31_000);
  h.applyMod.setAppearanceThemeMode("auto");
  const latest = h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before").at(-1);
  assert.equal(latest.fields.sampleAgeMs, 122_000);
  assert.equal(h.logs.filter(event => event.name === "theme.sample" && event.fields.phase === "before").length, 9);
  h.sensor(80, null);
  assert.equal(h.logs.filter(event => event.name === "theme.ambient").at(-1).fields.sampleAgeMs, undefined);
});


test("前后台日志保留后台时长及网络事件来源，online值仍反映当前浏览器状态", async () => {
  const h = await connectionDiagnosticsHarness();
  h.diagMod.configureAndroidDiagnostics({ getSession: () => null, upload: async () => {} });
  h.document.hidden = true;
  h.documentListeners.get("visibilitychange")({ isTrusted: true });
  h.advance(14400000);
  h.document.hidden = false;
  h.documentListeners.get("visibilitychange")({ isTrusted: true });
  h.windowListeners.get("offline")({ isTrusted: true });
  const events = h.logs.filter(event => event.name === "page.lifecycle");
  assert.equal(events[1].fields.backgroundMs, 14400000);
  assert.equal(events[1].fields.isTrusted, true);
  assert.deepEqual(events[2].fields, { reason: "offline", visible: true, online: true, isTrusted: true });
});


test("WebSocket异常关闭及重试记录同一握手标识，诊断不修改原有500毫秒退避", async () => {
  const sockets = [];
  class Socket {
    constructor(url) {
      this.url = new URL(url);
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    close() { this.closed = true; }
  }
  const h = await connectionDiagnosticsHarness({
    extraGlobals: { WebSocket: Socket },
  });
  const { createChannelEventStream } = await h.loader.importModule("channels.js");
  const stream = createChannelEventStream();
  registerCleanup(() => stream.close());
  let errors = 0;
  stream.onerror = () => { errors++; };
  await Promise.resolve();
  const socket = sockets[0];
  const requestId = socket.url.searchParams.get("diag");
  assert.match(requestId, /^ws-[A-Za-z0-9_-]+$/);
  socket.onopen();
  assert.equal(stream.readyState, 1);
  const logsBeforeMessage = h.logs.length;
  socket.onmessage({ data: JSON.stringify({ method: "remote/heartbeat" }) });
  assert.equal(h.logs.length, logsBeforeMessage, "每条消息及心跳不刷诊断日志");
  socket.onerror();
  socket.listeners.get("close")({ code: 1006, wasClean: false, reason: "private text" });
  assert.equal(errors, 1);
  assert.equal(stream.readyState, 0);
  const close = h.logs.find(event => event.name === "socket.closed");
  assert.equal(close.fields.requestId, requestId);
  assert.equal(close.fields.closeCode, 1006);
  assert.equal(close.fields.wasClean, false);
  assert.equal(JSON.stringify(h.logs).includes("private text"), false);
  assert.equal(h.logs.find(event => event.name === "socket.retry").fields.delayMs, 500);
  const retry = [...h.timers.values()].find(timer => !timer.interval && timer.delay === 500);
  assert.ok(retry);
  h.advance(500);
  retry.callback();
  assert.equal(sockets.length, 2);
  assert.notEqual(sockets[1].url.searchParams.get("diag"), requestId);
  stream.close();
});


test("SharedWorker转交日志不算作心跳，也不推迟原有失联降级", async () => {
  let worker = null;
  let fallbacks = 0;
  class FakeSharedWorker {
    constructor() {
      worker = this;
      this.port = { postMessage() {}, start() {}, close() {} };
    }
  }
  const h = await connectionDiagnosticsHarness({
    extraGlobals: { SharedWorker: FakeSharedWorker },
    extraMocks: {
      "channels.js": {
        observeChannelConfiguration: () => noop,
        setReadOverWsBridge: () => noop,
        createChannelEventStream: () => {
          fallbacks++;
          return { readyState: 0, close() {} };
        },
      },
    },
  });
  const { createRemoteEventStream } = await h.loader.importModule("events-client.js");
  const stream = createRemoteEventStream();
  registerCleanup(() => stream.close());
  worker.port.onmessage({ data: { type: "ready" } });
  for (let tick = 1; tick <= 18; tick++) {
    h.advance(5000);
    worker.port.onmessage({
      data: {
        type: "diagnostic",
        event: { name: "socket.retry", fields: { requestId: "ws-test", delayMs: 500 } },
      },
    });
    const watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
    assert.ok(watcher);
    h.timers.delete(watcher[0]);
    watcher[1].callback();
  }
  assert.equal(fallbacks, 1);
  assert.equal(stream.transport, "fallback");
  assert.ok(h.logs.some(event => event.name === "worker.timeout" && event.fields.reason === "worker-response-timeout"));
  stream.close();
});

// ---- 夹具 12：真实 features/goal/status.js + features/goal/state.js ----

async function goalControlHarness({ status = "active", readOnly = false } = {}) {
  const disk = storage();
  const calls = [];
  const notices = [];
  const dom = createDomEnv();
  const goal = {
    objective: "手机目标操作回归",
    status,
    createdAt: 100,
    updatedAt: 110,
    tokenBudget: 8000,
    tokensUsed: 1200,
    timeUsedSeconds: 60,
  };
  let thread = { id: "main", goal, messages: ["保留原会话消息"] };
  let respondImpl = (_path, payload, receiptId) => ({
    requestId: receiptId,
    state: "completed",
    result: {
      threadId: "main",
      goal: payload.operation === "delete"
        ? null
        : {
          ...thread.goal,
          objective: payload.objective,
          status: payload.operation === "pause" ? "paused"
            : payload.operation === "resume" ? "active" : payload.expectedStatus,
        },
    },
  });

  const root = dom.element("div", "goal-area");
  dom.document.body.append(root);
  const timers = createFakeTimers();
  let controller = null;

  const mainPane = {
    id: "main-goal-test",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    capabilities: { fullGoalControls: true },
    get threadId() { return "main"; },
    state: {
      get threadId() { return "main"; },
      get thread() { return thread; },
      set thread(v) { thread = v; },
      creating: false,
      turns: new Map(),
    },
    composer: {
      renderGoalStatus: () => controller?.render(),
    },
    applyGoalUpdate(nextGoal) {
      thread = { ...thread, goal: nextGoal };
    },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      document: dom.document,
      window: dom.window,
      sessionStorage: disk,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
    },
    mocks: {
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: () => ({}) },
      "ui/notice.js": { notice: text => notices.push(text) },
      "core/actions.js": createActionsMock({ reloadThread: asyncNoop }),
      "core/state.js": createStateMock({ connected: true, pageLeaving: false, session: { device: { id: "device-a" } } }),
      "core/util.js": { randomId: () => `goal-${calls.length}` },
      "features/api.js": {
        api: async (path, payload, receiptId) => {
          calls.push({ path, payload, receiptId });
          return respondImpl(path, payload, receiptId);
        },
        operationErrorState: () => "failed",
        receiptResultState: r => r?.state || "unknown",
      },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
        threadReadOnly: () => readOnly,
      },
      "features/session/thread-cache.js": createThreadCacheMock({
        currentThreadDisplay: () => thread,
        readScope: () => "dev",
      }),
      "features/conversation/receipt-context.js": {
        receiptNotice: (_record, text) => notices.push(text),
      },
      "diagnostics.js": { recordDiagnostic: noop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, goalStateMod, goalStatusMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/goal/state.js"),
    loader.importModule("features/goal/status.js"),
  ]);
  paneReg.registerMainConversationPane(mainPane);
  controller = goalStatusMod.createGoalStatusController({
    root,
    pane: mainPane,
    capabilities: { fullGoalControls: true },
  });
  registerCleanup(() => controller.dispose());
  controller.render();

  const clickAction = async operation => {
    controller.render();
    const selector = operation === "delete"
      ? ".goal-delete-button"
      : ".goal-action-button:not(.goal-delete-button)";
    const btn = root.querySelector(selector);
    assert.ok(btn, `目标栏缺少 ${operation} 按钮`);
    btn.click();
    await flushMicrotasks();
    await flushMicrotasks();
  };

  return {
    get thread() { return thread; },
    calls,
    notices,
    disk,
    setRespond(fn) { respondImpl = fn; },
    clickAction,
    pending: () => goalStateMod.goalEditPendingFor("main"),
  };
}


test("Claude 目标回执只确认原生命令受理，不提前改写目标或正文", async () => {
  const h = await goalControlHarness();
  const before = JSON.stringify(h.thread);
  h.setRespond((_path, _payload, receiptId) => ({
    requestId: receiptId,
    state: "completed",
    result: {
      ok: true,
      backend: "claude",
      threadId: "main",
      nativeCommand: { id: "native-clear", name: "goal", state: "pending" },
      goal: null,
    },
  }));
  await h.clickAction("delete");
  assert.equal(JSON.stringify(h.thread), before, "受理不能冒充已经清除原生目标");
  assert.equal(h.pending(), null);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.notices, [], "已受理不另发回执通知");
});


test("Claude 新目标已受理后读取失败不恢复发送锁，也不提前展示目标正文", async () => {
  const notices = [];
  const cleared = [];
  let pendingRecord = { id: "receipt" };
  const thread = { id: "claude-fixture", goal: null };

  const mainPane = {
    id: "main-claude-goal",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    get threadId() { return "claude-fixture"; },
    state: {
      threadId: "claude-fixture",
      thread,
      creating: false,
      bindingToken: "selection",
      bindingEpoch: 1,
      turns: new Map(),
    },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      sessionStorage: storage(),
    },
    mocks: {
      "recovery-store.js": { recoveryStorageMessage: e => e?.message || "" },
      "ui/button.js": { createButton: () => ({}), applyButton: n => n, setButtonLoading: noop, setButtonLabel: noop },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": { $: () => null, element: () => ({}), button: () => ({}) },
      "ui/notice.js": { notice: value => notices.push(value) },
      "core/actions.js": createActionsMock({
        loadSidebar: asyncNoop,
        reloadThread: async () => { throw new Error("暂时离线"); },
        resolvePending: asyncNoop,
        selectThread: asyncNoop,
        updateComposer: noop,
      }),
      "core/state.js": createStateMock({ busy: false, connected: true, session: { device: { id: "device" } } }),
      "core/stores.js": { recoveryStore: { put: asyncNoop } },
      "features/api.js": { api: asyncNoop },
      "features/composer/draft-restore.js": {
        clearSubmittedDraft: (...value) => cleared.push(value),
        restoreDraft: noop,
      },
      "features/composer/drafts.js": {
        draftKey: () => "claude-fixture",
        drafts: new Map(),
        goalDrafts: new Map(),
        matchingDraft: () => true,
        newDraftKey: () => "$new",
        recoveryScope: null,
        snapshotDraft: () => ({}),
        storeDraft: noop,
      },
      "features/composer/new-chat-settings.js": { selectCreatedThread: asyncNoop },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/conversation/receipt-registry.js": {
        installReceipt: noop,
        receiptById: id => (pendingRecord?.id === id ? pendingRecord : null),
        receiptForPayload: () => null,
      },
      "features/conversation/receipt-context.js": {
        receiptInView: record => record.selectionToken === "selection",
        receiptNotice: (_record, msg) => notices.push(msg),
      },
      "features/conversation/pending-store.js": {
        savePending: value => {
          pendingRecord = value;
          pendingStateModRef?.setPending(value);
        },
      },
      "features/goal/composer.js": {
        dismissGoalComposerRecovery: noop,
        goalPayloadForThread: r => r.payload,
        persistGoalComposerRecoveries: noop,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/capabilities.js": {
        activeBackend: () => "claude",
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isAntigravity: () => false,
        isClaude: () => true,
        privateInputScope: value => value?.device?.id ?? null,
        threadReadOnly: () => false,
        validRelatedThreadId: id => id === "claude-fixture",
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "diagnostics.js": createDiagnosticsMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  let pendingStateModRef = null;
  const [paneReg, pendingStateMod, goalSubMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/goal/composer-submission.js"),
  ]);
  pendingStateModRef = pendingStateMod;
  pendingStateMod.setPending(pendingRecord);
  paneReg.registerMainConversationPane(mainPane);

  const result = await goalSubMod.applyGoalComposerReceipt(
    {
      id: "receipt",
      deviceId: "device",
      action: "setGoal",
      selectionToken: "selection",
      payload: { threadId: "claude-fixture", goalMode: true },
    },
    {
      state: "completed",
      result: {
        ok: true,
        backend: "claude",
        threadId: "claude-fixture",
        nativeCommand: { id: "native-goal", name: "goal", state: "pending" },
      },
    },
  );
  assert.equal(result, "succeeded");
  assert.equal(pendingRecord, null);
  assert.equal(thread.goal, null);
  assert.equal(cleared.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /状态读取失败：暂时离线/);
});


test("Claude 原生命令能力按实例目录读取，压缩回执未知也不强制排队普通消息", async () => {
  const thread = {
    id: "claude-fixture",
    backend: "claude",
    instanceId: "claude:wsl:test",
    capabilities: { goalComposer: true, compact: true, queue: true },
    compaction: { state: "unknown" },
  };
  const mainPane = {
    id: "main-claude-cmd",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    get threadId() { return "claude-fixture"; },
    state: {
      threadId: "claude-fixture",
      thread,
      creating: false,
      turns: new Map(),
    },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      sessionStorage: storage(),
      localStorage: storage(),
      matchMedia: () => ({ matches: false }),
    },
    mocks: {
      "ui/button.js": createButtonMock(() => ({})),
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": { $: () => null, element: () => ({}), button: () => ({}) },
      "ui/notice.js": { notice: noop },
      "core/actions.js": createActionsMock({ applyQueuedSendResult: noop, reloadThread: asyncNoop, scheduleMessages: noop, updateComposer: noop }),
      "core/state.js": createStateMock({ connected: true, session: { device: { id: "dev" } }, sidebar: null, transportConnected: null }),
      "core/util.js": { randomId: () => "rnd" },
      "features/api.js": { api: asyncNoop, operationErrorState: () => "failed", receiptResultState: () => "unknown" },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/composer/skill-context.js": { readSkillCatalogRecordForContext: () => null },
      "features/conversation/receipt-context.js": { captureReceiptOwner: v => v, receiptNotice: noop },
      "features/session/related.js": { relatedViewForThread: () => null },
      "features/session/related-state.js": {
        relatedSessionView: null,
        setRelatedSessionView: noop,
        relatedBackPending: false,
        setRelatedBackPending: noop,
        relatedExitTransition: null,
        setRelatedExitTransition: noop,
        sideCreationView: null,
        setSideCreationView: noop,
        relatedMenuTimer: null,
        relatedOperationTimer: null,
        relatedSessionCheckTimer: null,
        setRelatedOperationTimer: noop,
        setRelatedSessionCheckTimer: noop,
        setRelatedMenuTimer: noop,
        transientHistoryView: null,
        restoringTransientHistory: null,
        setTransientHistoryView: noop,
        setRestoringTransientHistory: noop,
        relatedThreadViews: new Map(),
        relatedThreadOperations: new Map(),
        threadSubagentCapabilities: new Map(),
        threadSideCapabilities: new Map(),
        syncRelatedMenuCapabilities: noop,
        relatedHistoryKey: "elvesRelatedSession",
        relatedOperationStorageKey: "elves-related-operations",
        sideCreationHistoryKey: "elvesSideCreation",
        conversationHistoryKey: "elvesConversationPosition",
        relatedNavigationOwner: "own",
        syncSideThreadUnread: noop,
        sessionMenuIsOpen: () => false,
        conversationHistoryPosition: () => 0,
        stopRelatedSessionTimers: noop,
        persistRelatedOperations: noop,
        relatedOperationKey: () => "",
      },
      "features/session/thread-cache.js": createThreadCacheMock({
        currentThreadDisplay: () => thread,
        readScope: () => "dev",
      }),
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [paneReg, optStateMod, actionCapsMod, compactionMod] = await Promise.all([
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/session/action-capabilities.js"),
    loader.importModule("features/conversation/compaction.js"),
  ]);
  paneReg.registerMainConversationPane(mainPane);
  optStateMod.setModelsScope("claude:wsl:test");
  optStateMod.setModelDefaults({ nativeCapabilities: { goal: true, compact: false } });

  assert.equal(actionCapsMod.claudeCommandSupported("goal"), true);
  assert.equal(actionCapsMod.claudeCommandSupported("compact"), false, "新目录明确不支持时不借用历史能力");
  optStateMod.setModelsScope("codex");
  assert.equal(actionCapsMod.claudeCommandSupported("compact"), true, "其他实例目录不能覆盖此会话");
  assert.equal(compactionMod.compactionQueueSendReason(), "");
  assert.equal(compactionMod.compactionInProgress({ state: "pending", acknowledged: true }), false);
  assert.equal(compactionMod.compactionInProgress({ state: "running" }), true);
  thread.capabilities.queue = false;
  assert.equal(actionCapsMod.claudeCommandSupported("goal"), false, "旧 print 会话不能借用目录能力开放控制入口");
});


test("目标暂停、开始、删除提交准确目标，保留计数、预算和会话消息", async () => {
  const h = await goalControlHarness();
  for (const [operation, status] of [["pause", "paused"], ["resume", "active"]]) {
    await h.clickAction(operation);
    assert.equal(h.thread.goal.status, status);
    assert.equal(h.thread.goal.tokensUsed, 1200);
    assert.equal(h.thread.goal.tokenBudget, 8000);
    assert.equal(h.thread.goal.createdAt, 100);
  }
  await h.clickAction("delete");
  assert.equal(h.thread.goal, null);
  assert.deepEqual(h.thread.messages, ["保留原会话消息"]);
  assert.deepEqual(h.calls.map(call => call.payload.operation), ["pause", "resume", "delete"]);
  assert.ok(h.calls.every(call => (
    call.path === "/api/action/updateGoal"
    && call.payload.threadId === "main"
    && call.payload.expectedCreatedAt === 100
  )));
});
