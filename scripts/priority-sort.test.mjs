import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";

import { createSidebarPreferenceStore } from "../assets/harness/recovery-store.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";

const RealDate = globalThis.Date;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

// 多标签页并发隔离槽位栈：
// priority-sort 测试存在 tabA / tabB 同时存活并通过 localStorage 事件同步回调的场景；
// 通过动态 getter 将 globalThis 的 document / window / localStorage / Date / 定时器按当前活跃标签页切换，
// 配合每个标签页独立的 Harness ESM Loader，在不借助 node:vm 的前提下实现 100% 真实多页模块隔离。
const tabEnvStack = [];
const activeHarnesses = new Set();
let scopedGlobalsBackups = null;

function currentTabEnv() {
  return tabEnvStack.length ? tabEnvStack[tabEnvStack.length - 1] : null;
}

function runInTabEnv(env, fn) {
  tabEnvStack.push(env);
  try {
    return fn();
  } finally {
    tabEnvStack.pop();
  }
}

class ScopedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      const env = currentTabEnv();
      if (env?.clock) super(env.clock.now());
      else super();
    } else {
      super(...args);
    }
  }
  static now() {
    const env = currentTabEnv();
    return env?.clock ? env.clock.now() : RealDate.now();
  }
}

function ensureScopedGlobalsInstalled() {
  if (scopedGlobalsBackups) return;
  const backups = [];
  const defineProp = (key, descriptor) => {
    const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
    const prev = existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined;
    backups.push({ key, existed, prev });
    Object.defineProperty(globalThis, key, descriptor);
  };
  defineProp("document", {
    get: () => currentTabEnv()?.document,
    configurable: true,
    enumerable: true,
  });
  defineProp("window", {
    get: () => currentTabEnv()?.window,
    configurable: true,
    enumerable: true,
  });
  defineProp("localStorage", {
    get: () => {
      const env = currentTabEnv();
      return env ? env.readLocalStorage() : undefined;
    },
    configurable: true,
    enumerable: true,
  });
  defineProp("Date", {
    value: ScopedDate,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  defineProp("setTimeout", {
    value: (fn, delay, ...args) => {
      const env = currentTabEnv();
      if (!env) return realSetTimeout(fn, delay, ...args);
      if (env.clock) return env.clock.setTimeout(() => runInTabEnv(env, () => fn(...args)), delay);
      const id = realSetTimeout(() => {
        env.realTimers.delete(id);
        runInTabEnv(env, () => fn(...args));
      }, delay);
      env.realTimers.add(id);
      return id;
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });
  defineProp("clearTimeout", {
    value: id => {
      const env = currentTabEnv();
      if (env?.clock) return env.clock.clearTimeout(id);
      if (env) env.realTimers.delete(id);
      return realClearTimeout(id);
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });
  scopedGlobalsBackups = backups;
}

function maybeRestoreScopedGlobals() {
  if (activeHarnesses.size > 0 || !scopedGlobalsBackups) return;
  for (let i = scopedGlobalsBackups.length - 1; i >= 0; i--) {
    const { key, existed, prev } = scopedGlobalsBackups[i];
    if (existed && prev) Object.defineProperty(globalThis, key, prev);
    else delete globalThis[key];
  }
  scopedGlobalsBackups = null;
}

afterEach(() => {
  for (const h of [...activeHarnesses]) h.dispose();
});

// 真实加载 features/session/thread-cache.js 导出的无状态纯函数 sidebarSnapshot（供冷启动剥离缓存测试复用）
const realSidebarSnapshot = await withHarnessMocks(
  {
    "ui/dom.js": { $: () => null },
    "core/pane-registry.js": { notifySidePanesModelsUpdated() {}, readMainSessionState: () => ({}) },
    "core/state.js": { session: null },
    "core/stores.js": { readCache: { get: async () => null, set: async () => {}, invalidate() {} } },
    "features/composer/catalog-resource.js": {
      createTimestampedMemoryCache: () => ({ get: () => null, set() {}, clear() {}, delete() {} }),
    },
    "features/composer/options-state.js": {
      bumpModelSettingsVersion() {},
      clearModelCatalogEntries() {},
      invalidateModelSettings() {},
      markModelCatalogEntriesStale() {},
      minDisplayableModelCatalogVersion: 0,
      modelCatalogCacheVersion: 0,
      modelsPromise: null,
      modelsScope: null,
      removeModelCatalogEntry() {},
      resetMainModelCatalogMirror() {},
      setModelDefaults() {},
      setModelLoadError() {},
      setModels() {},
      setModelsLoadedAt() {},
      setModelsNeedsRevalidate() {},
      setModelsPromise() {},
      setModelsRetryAt() {},
      setModelsScope() {},
      syncMainModelCatalogMirror() {},
    },
    "features/composer/skill-catalog.js": {
      catalogFallbackMs: 0,
      catalogUsable: () => false,
      setAppliedGlobalSkills() {},
      setAppliedSkillCatalog() {},
      setGlobalSkillChoices() {},
      setGlobalSkillEpoch() {},
      setGlobalSkillsInvalidated() {},
      setGlobalSkillsLoadedAt() {},
      setMessageSkillLoadScope() {},
      setSkillCatalogRevision() {},
      setSkillChoices() {},
      setSkillLoadVersion() {},
      setSkillLoading() {},
      setSkillRenderVersion() {},
      setSkillScope() {},
      skillCatalogFailures: new Map(),
      skillCatalogHydrating: new Set(),
      skillCatalogPendingPromotions: new Set(),
      skillCatalogRequests: new Map(),
      skillCatalogRetryAt: new Map(),
      skillCatalogRevision: 0,
      skillCatalogs: new Map(),
      skillLoadVersion: 0,
      skillRenderVersion: 0,
      skillScopeAliases: new Map(),
      stopCatalogRefresh() {},
    },
    "features/conversation/history-state.js": { recentHistoryPage: () => null, visibleMessageAnchor: () => null },
    "features/session/capabilities.js": { normalizeRelatedView: v => v, privateInputScope: () => "scope" },
    "features/session/related-state.js": {
      relatedSessionView: null,
      relatedThreadViews: new Map(),
      threadSideCapabilities: new Map(),
      threadSubagentCapabilities: new Map(),
    },
  },
  async loader => (await loader.importModule("features/session/thread-cache.js")).sidebarSnapshot,
);

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
  };
}

function makeMiniDom() {
  class Node {
    constructor(tag, className = "", text = "") {
      Object.assign(this, {
        tag,
        className,
        ownText: text ?? "",
        children: [],
        attributes: new Map(),
        dataset: {},
        style: {},
        disabled: false,
        hidden: false,
        isConnected: true,
        nodeType: 1,
        listeners: new Map(),
        scrollTop: 0,
        tabIndex: 0,
        onclick: null,
        onkeydown: null,
        onfocus: null,
        onpointerenter: null,
        onpointerleave: null,
        onpointerdown: null,
        onmousedown: null,
      });
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => {
          this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" ");
        },
        remove: (...names) => {
          const drop = new Set(names);
          this.className = this.className
            .split(/\s+/)
            .filter(n => n && !drop.has(n))
            .join(" ");
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : !!force;
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
      };
    }
    get textContent() {
      return this.ownText + this.children.map(c => c.textContent).join("");
    }
    set textContent(value) {
      this.ownText = value ?? "";
      this.children = [];
    }
    append(...children) {
      for (const child of children) {
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        this.children.push(child);
      }
    }
    insertBefore(node, ref) {
      if (node.parentElement) node.parentElement.removeChild(node);
      node.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        node.parentElement = null;
      }
      return node;
    }
    remove() {
      this.parentElement?.removeChild(this);
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.ownText = "";
      this.append(...children);
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    contains(node) {
      return this === node || this.children.some(c => c.contains(node));
    }
    matches(selector) {
      const selectors = selector
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      return selectors.some(part => {
        if (part === "*") return true;
        const negated = part.match(/^([a-z0-9_-]*):not\(:disabled\)$/i);
        if (negated) {
          return (!negated[1] || this.tag === negated[1]) && !this.disabled;
        }
        const attrMatch = part.match(/^([a-z0-9_-]*)\[([a-z-]+)="([^"]+)"\](?::not\(:disabled\))?$/i);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          const notDisabled = part.includes(":not(:disabled)");
          return (!tag || this.tag === tag) && this.getAttribute(attr) === val && (!notDisabled || !this.disabled);
        }
        if (part.startsWith("."))
          return part
            .slice(1)
            .split(".")
            .every(n => this.classList.contains(n));
        if (part.startsWith("#")) return this.id === part.slice(1);
        return this.tag === part;
      });
    }
    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) || null;
    }
    querySelectorAll(selector) {
      const result = [];
      for (const child of this.children) {
        if (child.matches(selector)) result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    click() {
      if (!this.disabled) this.onclick?.({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(type, event = {}) {
      const payload = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event };
      const run = () => {
        for (const fn of this.listeners.get(type) || []) fn(payload);
      };
      if (typeof document._wrapEvent === "function") document._wrapEvent(run);
      else run();
    }
    focus() {
      document.activeElement = this;
      this.onfocus?.();
    }
    scrollIntoView() {}
    getBoundingClientRect() {
      return { left: 240, top: 80, right: 268, bottom: 108, width: 28, height: 28 };
    }
  }
  const element = (tag, className, text) => new Node(tag, className, text);
  const button = (text, label, action, className) => {
    const node = element("button", className, text);
    node.title = label;
    node.setAttribute("aria-label", label);
    node.onclick = action;
    return node;
  };
  const icon = name => {
    const node = element("span", "ui-icon");
    node.dataset.icon = name;
    return node;
  };
  const document = {
    body: element("body"),
    activeElement: null,
    hidden: false,
    listeners: new Map(),
    _wrapEvent: null,
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    dispatchEvent(type, event = {}) {
      const payload = { type, target: this, currentTarget: this, ...event };
      const run = () => {
        for (const fn of this.listeners.get(type) || []) fn(payload);
      };
      if (typeof this._wrapEvent === "function") this._wrapEvent(run);
      else run();
    },
    getElementById(id) {
      return [this.body, ...this.body.querySelectorAll("*")].find(n => n.id === id) || null;
    },
  };
  document.activeElement = document.body;
  return { Node, element, button, icon, document };
}

function createFakeClock(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextTimerId = 1;
  const timers = new Map();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() {
      return currentNow;
    }
  }
  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextTimerId++;
    const wait = Number.isFinite(delay) ? Math.max(0, Number(delay)) : 0;
    timers.set(id, { id, fn, dueAt: currentNow + wait });
    return id;
  };
  const clearTimeoutFn = id => {
    timers.delete(id);
  };
  const advance = ms => {
    const target = currentNow + Math.max(0, Number(ms) || 0);
    let guard = 0;
    while (true) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.dueAt <= target && (!next || entry.dueAt < next.dueAt || (entry.dueAt === next.dueAt && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      guard++;
      if (guard > 10_000) throw new Error("假时钟定时回调疑似死循环");
      timers.delete(next.id);
      currentNow = next.dueAt;
      next.fn();
    }
    currentNow = target;
  };
  return { Date: FakeDate, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, advance, now: () => currentNow };
}

async function createPopupHarness() {
  const { element, button, icon, document } = makeMiniDom();
  const trigger = button("", "优先事项更多功能", () => {}, "icon-button priority-options-button");
  trigger.id = "recent-priority-options";
  trigger.popupWidth = 176;
  trigger.popupAutoWidth = true;
  trigger.popupClassName = "priority-options-popup";
  document.body.append(trigger);
  const env = {
    document,
    window: { innerWidth: 1280, innerHeight: 800, visualViewport: null, addEventListener() {}, removeEventListener() {} },
    clock: null,
    realTimers: new Set(),
    readLocalStorage: () => undefined,
  };
  ensureScopedGlobalsInstalled();
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element, button },
      "ui/icons.js": { icon },
      "ui/input.js": { createSearchInput: () => element("input") },
      "ui/position.js": {
        menuHorizontalLeft: (box, w, vp, pad) => Math.max(vp.left + pad, Math.min(box.left, vp.left + vp.width - w - pad)),
      },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/notice.js": { notice() {} },
      "ui/select.js": { setSelectOptions() {} },
      "core/actions.js": { mutate: async () => {}, reloadThread: async () => {}, selectThread: async () => {} },
      "core/pane-registry.js": { getMainConversationPane: () => null, getMainPaneRef: () => null, readMainSessionState: () => ({}) },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": { api: async () => ({}), promoteReadPriority() {} },
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5 } },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject() {} },
      "features/conversation/selection-state.js": { selectionController: { isCurrent: () => true } },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        anyBackendConnected: () => true,
        claudeThreadId: () => false,
        isActiveThread: () => false,
        privateInputScope: () => "scope",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic() {},
      },
      "features/session/instances.js": { enabledInstanceIds: () => [] },
      "features/session/open-in.js": { applicationIcon: name => icon(name), projectOpenInExplorer: () => null, threadOpenInMenu: () => [] },
      "features/session/related-state.js": { relatedSessionView: null, syncSideThreadUnread() {} },
      "features/session/thread-cache.js": { cacheDisplayData() {}, sidebarSnapshot: v => v },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu() {},
        changeSidebar: async () => {},
        filterSideThreadSidebar() {},
        hasPendingRecentPrioritySort: () => false,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow() {},
        renameSidebarThread: async () => {},
        restoreSidebarPreferences() {},
        rowMenu: () => element("button"),
        setLazyRowMenuOptions() {},
        setRecentPrioritySort: async () => {},
        sidebarBusy: false,
        sidebarFilters: {},
        toggleRecentPinnedVisible: async () => {},
      },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: false, settings: { sidebar: {} } } },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar() {},
        threadDeletionChecks: new Set(),
        threadDeletionKey: id => id,
        threadDeletions: new Map(),
      },
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter() {}, sessionTypeVisible: () => true },
      "features/sidebar/selected-thread-reconcile.js": { createSelectedThreadReconciler: () => () => {} },
      "features/sidebar/thread-deletion.js": {
        checkThreadDeletion: async () => {},
        deleteSidebarThread: async () => {},
        threadDeletionConflict: () => false,
      },
      "session-id-copy.js": { copySessionId: async () => {}, formatSessionIdForCopy: id => id },
    },
  });
  let disposed = false;
  const handle = {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const id of env.realTimers) realClearTimeout(id);
      env.realTimers.clear();
      loader.dispose();
      activeHarnesses.delete(handle);
      maybeRestoreScopedGlobals();
    },
  };
  activeHarnesses.add(handle);
  const [popupMod, listMod] = await runInTabEnv(env, () =>
    Promise.all([loader.importModule("ui/popup.js"), loader.importModule("features/sidebar/list.js")]),
  );
  document._wrapEvent = fn => runInTabEnv(env, fn);
  const context = {
    recentPriorityMenuOptions: (...args) => runInTabEnv(env, () => listMod.recentPriorityMenuOptions(...args)),
    openPopup: (...args) => runInTabEnv(env, () => popupMod.openPopup(...args)),
    renderPopup: (...args) => runInTabEnv(env, () => popupMod.renderPopup(...args)),
    readActivePopup: () => popupMod.activePopup,
  };
  return { context, trigger, document, dispose: handle.dispose };
}

async function createPrioritySidebarHarness({
  prioritySort = "default",
  showPinned = false,
  readOnly = false,
  connected = true,
  sharedReady = true,
  localStorage = memoryStorage(),
  localStorageGetter = null,
  threads = null,
  sidebar = null,
  recentPriorityIds = null,
  recentPriorityClearableIds = [],
  useFakeClock = true,
} = {}) {
  const clock = useFakeClock ? createFakeClock() : null;
  const { element, button, icon, document } = makeMiniDom();
  const workspace = element("div", "workspace");
  const root = element("div", "sidebar-content");
  root.id = "sidebar-content";
  workspace.append(root);
  const controls = new Map([
    ["#sidebar-content", root],
    ["#sidebar-view-toggle", element("button")],
    ["#project-select", element("select")],
  ]);
  document.body.append(workspace);
  const now = clock ? clock.now() : RealDate.now();
  const defaultThreads = threads || [
    {
      id: "t1",
      title: "已读空闲会话1",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/work/a",
      createdAt: now - 60_000,
      updatedAt: now - 6_000,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
    },
    {
      id: "t2",
      title: "未读会话2",
      backend: "claude",
      instanceId: "claude:local",
      cwd: "/work/a",
      createdAt: now - 50_000,
      updatedAt: now - 5_000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t3",
      title: "未读会话3",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/work/b",
      createdAt: now - 40_000,
      updatedAt: now - 4_000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t4",
      title: "未读会话4",
      backend: "antigravity",
      instanceId: "antigravity:local",
      cwd: "/work/a",
      createdAt: now - 30_000,
      updatedAt: now - 3_000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t5",
      title: "已读空闲会话5",
      backend: "claude",
      instanceId: "claude:local",
      cwd: "/work/c",
      createdAt: now - 20_000,
      updatedAt: now - 2_000,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
    },
    {
      id: "t6",
      title: "等待审批会话6",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/work/a",
      createdAt: now - 10_000,
      updatedAt: now - 1_000,
      hasUnreadTurn: false,
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      priority: { attentionState: "waiting", active: true },
    },
  ];
  const savedPatches = [];
  const selectedCalls = [];
  const notices = [];
  const loadSidebarCalls = [];
  const unsentDraftIds = new Set();
  const scopeFor = sess => (sess?.device ? JSON.stringify([sess.device.id, sess.device.createdAtMs]) : null);
  const initialSession = { device: { id: "device-a", createdAtMs: 1 }, readOnly };
  const windowListeners = new Map();
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: null,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  const env = {
    document,
    window: fakeWindow,
    clock,
    realTimers: new Set(),
    readLocalStorage: () => (typeof localStorageGetter === "function" ? localStorageGetter() : localStorage),
  };
  document._wrapEvent = fn => runInTabEnv(env, fn);

  const mainSessionState = {
    selectedId: "t1",
    creating: false,
    thread: { id: "t1", requests: [] },
  };
  let enabledFilter = null;
  let stateMod;
  let sharedStateMod;
  let listStateMod;
  let actionsMod;
  let listMod;
  let popupMod;
  let relatedStateMod;

  const hooks = {
    saveSharedSettings: async patch => {
      if (stateMod.session.readOnly || !stateMod.getConnected()) {
        throw new Error("只读或离线不可修改共享设置");
      }
      savedPatches.push(structuredClone(patch));
      Object.assign(sharedStateMod.sharedSettingsState.settings.sidebar, patch.sidebar || {});
      actionsMod.setSidebarPreferenceScope(null);
      runInTabEnv(env, () => {
        actionsMod.restoreSidebarPreferences();
        listMod.renderSidebar();
      });
    },
  };

  ensureScopedGlobalsInstalled();
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: selector => controls.get(selector) || null, element, button },
      "ui/icons.js": { icon },
      "ui/input.js": { createSearchInput: () => element("input"), createTextInput: () => element("input") },
      "ui/button.js": { createButton: () => element("button") },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/dialog.js": { createModalDialog: () => element("dialog") },
      "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err }) },
      "ui/position.js": {
        menuHorizontalLeft: (box, w, vp, pad) => Math.max(vp.left + pad, Math.min(box.left, vp.left + vp.width - w - pad)),
      },
      "ui/select.js": { setSelectOptions() {} },
      "platform.js": { desktopWindowBridge: () => null, isAndroidContainer: () => false },
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow() {} },
      "core/actions.js": {
        closeComposerMenus() {},
        loadSidebar: async (cursor, opts) => {
          loadSidebarCalls.push({ cursor, opts });
        },
        mutate: async () => ({ ok: true }),
        reloadThread: async () => {},
        renderSidebar: () => runInTabEnv(env, () => listMod.renderSidebar()),
        saveSharedSettings: patch => runInTabEnv(env, () => hooks.saveSharedSettings(patch)),
        selectThread: async id => {
          selectedCalls.push(id);
          mainSessionState.selectedId = id;
          mainSessionState.creating = false;
          mainSessionState.thread = { id, requests: [] };
        },
      },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: () => null,
        readMainSessionState: () => mainSessionState,
      },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": {
        api: async (endpoint, payload, _id, _signal, options) => {
          if (endpoint === "/api/read/sidebar") {
            loadSidebarCalls.push({
              cursor: payload?.cursor ?? null,
              opts: { fresh: true, resourcePriority: options?.resourcePriority || "foreground" },
            });
            throw new Error("MOCK_SIDEBAR_FETCH_RECORDED");
          }
          return {};
        },
        promoteReadPriority() {},
      },
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5 } },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { recoveryGeneration: 0, threadHasUnsentDraft: id => unsentDraftIds.has(id) },
      "features/composer/new-chat.js": { changeCreationProject() {} },
      "features/conversation/selection-state.js": { selectionController: { isCurrent: () => true } },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/local-files.js": {
        buildFileContextMenuOptions: () => [],
        openLocalFileInBrowser() {},
        openPopupWithFileCapabilities() {},
        prefetchFileMenuCapabilities() {},
        resolveFileCopyPaths: () => ({}),
      },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("agy-"),
        anyBackendConnected: () => stateMod.getConnected(),
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => false,
        normalizeRelatedView: v => v,
        privateInputScope: scopeFor,
        validRelatedThreadId: () => false,
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic() {},
      },
      "features/session/instances.js": { enabledInstanceIds: () => ["codex:local", "claude:local", "antigravity:local"] },
      "features/session/open-in.js": {
        applicationIcon: name => icon(name),
        fileOpenInMenu: () => null,
        projectOpenInExplorer: () => null,
        threadOpenInMenu: () => null,
      },
      "features/session/thread-cache.js": { cacheDisplayData() {}, sidebarSnapshot: realSidebarSnapshot },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar() {},
        threadDeleted: () => false,
        threadDeletionChecks: new Set(),
        threadDeletionKey: id => JSON.stringify(["device-a", id]),
        threadDeletionLocked: () => false,
        threadDeletions: new Map(),
      },
      "features/sidebar/filters.js": {
        projectTypeVisible: () => true,
        renderSessionFilter() {},
        sessionTypeVisible: item => !enabledFilter || enabledFilter.has(item.instanceId),
      },
      "features/sidebar/selected-thread-reconcile.js": { createSelectedThreadReconciler: () => () => {} },
      "features/sidebar/thread-deletion.js": {
        checkThreadDeletion: async () => {},
        deleteSidebarThread: async () => {},
        threadDeletionConflict: () => false,
      },
      "session-id-copy.js": { copySessionId: async () => {}, formatSessionIdForCopy: id => id },
    },
  });
  let disposed = false;
  const handle = {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const id of env.realTimers) realClearTimeout(id);
      env.realTimers.clear();
      loader.dispose();
      activeHarnesses.delete(handle);
      maybeRestoreScopedGlobals();
    },
  };
  activeHarnesses.add(handle);

  [stateMod, sharedStateMod, listStateMod, actionsMod, listMod, popupMod, relatedStateMod] = await runInTabEnv(env, () =>
    Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/settings/shared-state.js"),
      loader.importModule("features/sidebar/list-state.js"),
      loader.importModule("features/sidebar/actions.js"),
      loader.importModule("features/sidebar/list.js"),
      loader.importModule("ui/popup.js"),
      loader.importModule("features/session/related-state.js"),
    ]),
  );

  // 初始化真实模块状态（与原 VM 初始值 100% 对齐）
  stateMod.setSession(initialSession);
  stateMod.setConnected(connected);
  stateMod.setPageLeaving(false);
  listStateMod.setSidebarFilterDeviceId(initialSession.device.id);
  stateMod.setSidebar(
    sidebar || {
      recent: defaultThreads,
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: recentPriorityIds ?? defaultThreads.map(t => t.id),
      recentPriorityClearableIds,
      preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
    },
  );
  sharedStateMod.sharedSettingsState.scope = scopeFor(initialSession);
  sharedStateMod.sharedSettingsState.ready = sharedReady;
  sharedStateMod.sharedSettingsState.error = "";
  sharedStateMod.sharedSettingsState.epoch = "";
  Object.assign(sharedStateMod.sharedSettingsState.settings.sidebar, {
    mode: null,
    chats: null,
    projects: null,
    pinned: null,
    showPinned,
    prioritySort,
  });
  actionsMod.setSidebarPreferenceScope(null);
  runInTabEnv(env, () => actionsMod.restoreSidebarPreferences());

  // 每次 renderSidebar 后将 #recent-priority-options 菜单动作绑定到当前 tab 上下文，保证多标签页并发互不串味
  const renderInTab = () =>
    runInTabEnv(env, () => {
      listMod.renderSidebar();
      const optsBtn = document.getElementById("recent-priority-options");
      if (optsBtn && Array.isArray(optsBtn.menuOptions)) {
        for (const opt of optsBtn.menuOptions) {
          if (typeof opt?.action === "function" && !opt._tabEnvWrapped) {
            const orig = opt.action;
            opt.action = (...args) => runInTabEnv(env, () => orig(...args));
            opt._tabEnvWrapped = true;
          }
        }
      }
    });

  const context = {
    get sidebar() {
      return stateMod.getSidebar();
    },
    set sidebar(v) {
      stateMod.setSidebar(v);
    },
    get session() {
      return stateMod.session;
    },
    set session(v) {
      stateMod.setSession(v);
    },
    get connected() {
      return stateMod.getConnected();
    },
    set connected(v) {
      stateMod.setConnected(v);
    },
    get selectedId() {
      return mainSessionState.selectedId;
    },
    set selectedId(v) {
      mainSessionState.selectedId = v;
    },
    get creating() {
      return mainSessionState.creating;
    },
    set creating(v) {
      mainSessionState.creating = v;
    },
    get thread() {
      return mainSessionState.thread;
    },
    set thread(v) {
      mainSessionState.thread = v;
    },
    get relatedSessionView() {
      return relatedStateMod.relatedSessionView;
    },
    set relatedSessionView(v) {
      relatedStateMod.setRelatedSessionView(v);
    },
    get search() {
      return listStateMod.search;
    },
    set search(v) {
      listStateMod.setSearch(v);
    },
    get enabled() {
      return enabledFilter;
    },
    set enabled(v) {
      enabledFilter = v;
    },
    get sharedSettingsState() {
      return sharedStateMod.sharedSettingsState;
    },
    get sidebarFilters() {
      return actionsMod.sidebarFilters;
    },
    get sidebarPreferenceScope() {
      return actionsMod.sidebarPreferenceScope;
    },
    set sidebarPreferenceScope(v) {
      actionsMod.setSidebarPreferenceScope(v);
    },
    get saveSharedSettings() {
      return hooks.saveSharedSettings;
    },
    set saveSharedSettings(fn) {
      hooks.saveSharedSettings = fn;
    },
    get activePopup() {
      return popupMod.activePopup;
    },
    openPopup: trigger => runInTabEnv(env, () => popupMod.openPopup(trigger)),
    closePopup: () => runInTabEnv(env, () => popupMod.closePopup()),
    renderSidebar: renderInTab,
    restoreSidebarPreferences: () => runInTabEnv(env, () => actionsMod.restoreSidebarPreferences()),
    setRecentPrioritySort: value => runInTabEnv(env, () => actionsMod.setRecentPrioritySort(value)),
    hasPendingRecentPrioritySort: () => runInTabEnv(env, () => actionsMod.hasPendingRecentPrioritySort()),
    installSidebarPrioritySortSync: () => runInTabEnv(env, () => listMod.installSidebarPrioritySortSync()),
    sidebarActiveQueueFromSnapshot: snapshot => listStateMod.sidebarActiveQueueFromSnapshot(snapshot),
    applySidebarThreadQueue: (id, snapshot) => runInTabEnv(env, () => listStateMod.applySidebarThreadQueue(id, snapshot)),
    mergeIncompleteSidebar: (prev, cur) => listStateMod.mergeIncompleteSidebar(prev, cur),
  };

  const priorityIdsRendered = () => {
    const body = document.getElementById("sidebar-section-list%3Apriority");
    return body ? body.querySelectorAll(".thread-row").map(n => n.dataset.threadId) : [];
  };
  const priorityRemoveOption = id => {
    const body = document.getElementById("sidebar-section-list%3Apriority");
    const row = body ? body.querySelectorAll(".thread-row").find(n => n.dataset.threadId === id) : null;
    const btn = row?.querySelector(".row-menu-button");
    const opt = btn?.menuOptions?.find(item => item.value === "removeFromPriority") || null;
    if (!opt) return null;
    const reasonPrefix = "移出分组：";
    const disabledReason =
      typeof opt.accessibleLabel === "string" && opt.accessibleLabel.startsWith(reasonPrefix)
        ? opt.accessibleLabel.slice(reasonPrefix.length)
        : undefined;
    return { ...opt, ...(disabledReason ? { disabledReason } : {}) };
  };
  const threadById = id => stateMod.getSidebar().recent.find(t => t.id === id);
  const emitWindowEvent = (type, event) =>
    runInTabEnv(env, () => {
      for (const fn of windowListeners.get(type) || []) fn(event);
    });
  const advanceTime = ms => {
    if (!clock) throw new Error("advanceTime 仅在 useFakeClock=true 时可用");
    runInTabEnv(env, () => clock.advance(ms));
  };
  renderInTab();
  return {
    context,
    workspace,
    root,
    document,
    localStorage,
    savedPatches,
    selectedCalls,
    notices,
    loadSidebarCalls,
    unsentDraftIds,
    sidebarDeferredReadRefreshIds: listStateMod.sidebarDeferredReadRefreshIds,
    priorityIdsRendered,
    priorityRemoveOption,
    threadById,
    emitWindowEvent,
    advanceTime,
    dispose: handle.dispose,
  };
}

test("方案 B 优先事项更多功能菜单结构：分组显示(置顶) + 分隔线 + 排序规则(加入顺序/状态优先互斥单选)", async () => {
  const h = await createPopupHarness();
  let showPinned = false;
  let sortMode = "default";
  const sortChanges = [];
  const sync = () => {
    h.trigger.menuOptions = h.context.recentPriorityMenuOptions(
      showPinned,
      () => {
        showPinned = !showPinned;
        sync();
        h.context.renderPopup();
      },
      sortMode,
      next => {
        sortChanges.push(next);
        sortMode = next;
        sync();
        h.context.renderPopup();
      },
    );
  };
  sync();
  h.context.openPopup(h.trigger);
  const popup = h.context.readActivePopup();

  // 验证分组标签与分隔线顺序（方案 B 紧凑单行，无下方说明文字）
  const children = popup.list.children;
  assert.deepEqual(
    children.map(n => [n.className, n.textContent]),
    [
      ["menu-group-label popup-group-label", "分组显示"],
      ["menu-item popup-option", "置顶"],
      ["menu-separator popup-separator", ""],
      ["menu-group-label popup-group-label", "排序规则"],
      ["menu-item popup-option", "加入顺序✓"],
      ["menu-item popup-option", "状态优先"],
    ],
  );
  assert.equal(popup.list.querySelectorAll(".menu-description").length, 0, "方案 B 为紧凑单行，不得包含副标题说明");

  const buttons = popup.list.querySelectorAll("button");
  assert.deepEqual(
    buttons.map(b => b.dataset.value),
    ["pinned", "prioritySort:default", "prioritySort:status"],
  );
  assert.deepEqual(
    buttons.map(b => b.getAttribute("role")),
    ["menuitemcheckbox", "menuitemradio", "menuitemradio"],
  );
  assert.deepEqual(
    buttons.map(b => b.getAttribute("aria-checked")),
    ["false", "true", "false"],
  );

  // 互斥验证：重复点击当前已选的「加入顺序」不触发回调
  buttons[1].click();
  assert.deepEqual(sortChanges, []);
  assert.equal(h.context.readActivePopup(), popup, "点击菜单项后菜单保持展开");

  // 切换到「状态优先」：旧项取消勾选、新项勾选
  buttons[2].click();
  assert.deepEqual(sortChanges, ["status"]);
  const afterStatus = popup.list.querySelectorAll("button");
  assert.deepEqual(
    afterStatus.map(b => b.getAttribute("aria-checked")),
    ["false", "false", "true"],
  );
  assert.equal(afterStatus[1].querySelector(".choice-check").textContent, "");
  assert.equal(afterStatus[2].querySelector(".choice-check").textContent, "✓");

  // 独立开关「置顶」与排序规则互不干扰，且统一使用公共菜单勾号 ✓
  afterStatus[0].click();
  const afterPin = popup.list.querySelectorAll("button");
  assert.deepEqual(
    afterPin.map(b => b.getAttribute("aria-checked")),
    ["true", "false", "true"],
  );
  assert.equal(afterPin[0].querySelector(".choice-check").textContent, "✓");

  // 确认图标均已在 ui/icons.js 注册并真实渲染出对应 SVG，且样式表配置了分组标签与 priority-options-popup
  await withHarnessMocks(
    {
      "ui/dom.js": {
        element: (tag, className = "") => ({
          tag,
          className,
          dataset: {},
          attrs: new Map(),
          innerHTML: "",
          setAttribute(k, v) {
            this.attrs.set(k, v);
          },
        }),
      },
    },
    async loader => {
      const { icon } = await loader.importModule("ui/icons.js");
      const sortOrderNode = icon("sortOrder");
      const sortStatusNode = icon("sortStatus");
      assert.match(sortOrderNode.innerHTML, /<path\b/, "sortOrder 图标应渲染有效 SVG path");
      assert.match(sortStatusNode.innerHTML, /<circle\b/, "sortStatus 图标应渲染有效 SVG circle");
      assert.notEqual(sortOrderNode.innerHTML, sortStatusNode.innerHTML, "sortOrder 与 sortStatus 图标路径不应退化为相同占位");
    },
  );
  const css = loadHarnessCss();
  assert.ok(css.findRules(".menu-group-label", { exact: true }).length > 0, "须定义 .menu-group-label 分组标签规则");
  assert.equal(css.getDeclarationValue(".priority-options-popup .popup-option > .ui-icon", "color"), "var(--muted)");
});

test("需求原例与核心防挤压规则：第 3 项未读变执行中不挤压前置未读，前置消除后才前移补位", async () => {
  const h = await createPrioritySidebarHarness({ prioritySort: "default" });
  // 默认「加入顺序」保持原始 recentPriorityIds 顺序
  assert.deepEqual(h.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);

  // 切换至「状态优先」：待处理层 [t2(未读), t3(未读), t4(未读), t6(审批)] 在前，已消除层 [t1(空闲), t5(空闲)] 在后
  const opts = h.document.getElementById("recent-priority-options");
  assert.equal(opts.popupWidth, 176);
  assert.equal(opts.popupAutoWidth, true);
  assert.equal(opts.popupClassName, "priority-options-popup");
  await opts.menuOptions.find(o => o.value === "prioritySort:status").action();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  assert.deepEqual(h.selectedCalls, [], "切换排序规则不得切换当前会话");

  // 场景 A（需求原例）：分组第 3 个会话 t4 原为未读，变为执行中 -> 必须继续排在未读的 t2、t3 之后，绝不挤压！
  const t4 = h.threadById("t4");
  t4.hasUnreadTurn = false;
  t4.status = { type: "active" };
  t4.priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "第 3 项未读变为执行中不得挤压前置未读会话");

  // 再次在待处理层内互转：t4 执行中 -> 等待审批 / 执行异常 -> 仍保持第 3 位
  t4.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  t4.priority = { attentionState: "waiting", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  t4.status = { type: "failed" };
  t4.lastTurnOutcome = { status: "failed", kind: "failed" };
  t4.priority = { attentionState: "error", active: false };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 场景 B：第 1 个未读会话 t2（非当前查看会话）状态消除（变已读空闲）-> 3 秒防抖宽限期内不跳位，到期后沉入已消除层顶部
  const t2 = h.threadById("t2");
  t2.hasUnreadTurn = false;
  t2.priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  assert.deepEqual(
    h.priorityIdsRendered(),
    ["t2", "t3", "t4", "t6", "t1", "t5"],
    "非当前会话刚变为已读空闲时须保留 3 秒防抖宽限期，避免瞬时毛刺跳位",
  );
  h.advanceTime(2_999);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  h.advanceTime(1);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 场景 C：已消除层的 t5 重新变为执行中 -> 升入待处理层最前面（t3 之前）
  const t5 = h.threadById("t5");
  t5.status = { type: "active" };
  t5.priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 场景 D：新会话 t7（执行中）由服务端 promote 插入 recentPriorityIds 头部 -> 状态优先下排入待处理层最前面
  const t7 = {
    id: "t7",
    title: "新入组执行会话",
    backend: "codex",
    instanceId: "codex:local",
    cwd: "/work/a",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    hasUnreadTurn: false,
    status: { type: "active" },
    priority: { attentionState: "active", active: true },
  };
  h.context.sidebar.recent.unshift(t7);
  h.context.sidebar.recentPriorityIds = ["t7", ...h.context.sidebar.recentPriorityIds];
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t7", "t5", "t3", "t4", "t6", "t2", "t1"]);

  // 场景 E：首次加入优先事项但当前为空闲已读的 t8（如刚分支出的空闲会话）-> 排入已消除层最前面（全部待处理之后、t2 之前）
  const t8 = {
    id: "t8",
    title: "新分支空闲会话",
    backend: "codex",
    instanceId: "codex:local",
    cwd: "/work/a",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    hasUnreadTurn: false,
    status: { type: "idle" },
    priority: { attentionState: "idle", active: false },
  };
  h.context.sidebar.recent.unshift(t8);
  h.context.sidebar.recentPriorityIds = ["t8", ...h.context.sidebar.recentPriorityIds];
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t7", "t5", "t3", "t4", "t6", "t8", "t2", "t1"]);

  // 切回「加入顺序」：无损恢复服务端 recentPriorityIds 顺序（新入组 t8、t7 位于最前）
  await h.document
    .getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:default")
    .action();
  assert.deepEqual(h.priorityIdsRendered(), ["t8", "t7", "t1", "t2", "t3", "t4", "t5", "t6"]);
});

test("九态分层边界：后台任务/待定时发送属已消除层，外部占用穿透底层状态，当前会话实时请求即时触发待处理层", async () => {
  const now = Date.now();
  const threads = [
    {
      id: "bg",
      title: "仅后台任务",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
      backgroundTaskItems: [{ id: "task-1" }],
    },
    {
      id: "sched",
      title: "仅待定时发送",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
      scheduledMessageSummary: { count: 1, nextSendAtMs: now + 60_000 },
    },
    {
      id: "occ-idle",
      title: "占用但底层空闲已读",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      externalWriter: true,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
    },
    {
      id: "occ-unread",
      title: "占用且底层未读",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      externalWriter: true,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "side-err",
      title: "侧边异常会话",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
      sideThreadAttention: { error: true },
    },
    {
      id: "current",
      title: "当前选中会话",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now,
      updatedAt: now,
      hasUnreadTurn: false,
      status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
    },
  ];
  const h = await createPrioritySidebarHarness({ prioritySort: "status", threads });
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "bg", "sched", "occ-idle", "current"]);

  // 当前选中会话收到实时审批请求 -> 重新激活升入待处理层最前面
  h.context.selectedId = "current";
  h.context.thread = { id: "current", requests: [{ method: "item/commandExecution/requestApproval" }] };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["current", "occ-unread", "side-err", "bg", "sched", "occ-idle"]);

  // 审批处理完成但用户仍停留在 current 中 -> 焦点保位持续停留原位（60 秒不下沉）
  h.context.thread = { id: "current", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(60_000);
  assert.deepEqual(h.priorityIdsRendered(), ["current", "occ-unread", "side-err", "bg", "sched", "occ-idle"]);

  // 切离 current 到 occ-idle 并度过 4 秒无草稿缓冲 -> current 正式沉入已消除层顶部
  h.context.selectedId = "occ-idle";
  h.context.thread = { id: "occ-idle", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(3_999);
  assert.deepEqual(h.priorityIdsRendered(), ["current", "occ-unread", "side-err", "bg", "sched", "occ-idle"]);
  h.advanceTime(1);
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "current", "bg", "sched", "occ-idle"]);

  // 再激活 bg -> bg 排入待处理层最前面，且 current 已位于已消除层
  const bg = h.threadById("bg");
  bg.hasUnreadTurn = true;
  bg.priority = { attentionState: "unread", active: false };
  h.context.renderSidebar();
  assert.deepEqual(
    h.priorityIdsRendered(),
    ["bg", "occ-unread", "side-err", "current", "sched", "occ-idle"],
    "current 切离结算后须位于已消除层，新激活的 bg 应排在待处理层最前面",
  );
});

test("搜索与实例筛选只过滤视图不破坏完整演进序，且刷新冷启动保留已持久化的状态优先序", async () => {
  const storage = memoryStorage();
  const h1 = await createPrioritySidebarHarness({ prioritySort: "status", localStorage: storage });
  assert.deepEqual(h1.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // t2 消除（度过 3 秒防抖宽限），t5 重新激活 -> [t5, t3, t4, t6, t2, t1]
  h1.threadById("t2").hasUnreadTurn = false;
  h1.threadById("t2").priority = { attentionState: "idle", active: false };
  h1.threadById("t5").status = { type: "active" };
  h1.threadById("t5").priority = { attentionState: "active", active: true };
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t5", "t2", "t3", "t4", "t6", "t1"]);
  h1.advanceTime(3_000);
  assert.deepEqual(h1.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 搜索仅命中 t3 和 t1，随后清空搜索 -> 完整顺序丝毫不乱
  h1.context.search = "会话3";
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t3"]);
  h1.context.search = "";
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 模拟页面刷新冷启动：第 1 帧共享设置尚未就绪（默认回落 default），不得擦除 localStorage 中的状态优先序！
  const clonedThreads = structuredClone(h1.context.sidebar.recent);
  const h2 = await createPrioritySidebarHarness({
    prioritySort: "default",
    sharedReady: false,
    localStorage: storage,
    threads: clonedThreads,
  });
  assert.deepEqual(h2.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);

  // 第 2 帧共享设置就绪且为 status -> 精准恢复刷新前的演进顺序 [t5, t3, t4, t6, t2, t1]
  h2.context.sharedSettingsState.ready = true;
  h2.context.sharedSettingsState.settings.sidebar.prioritySort = "status";
  h2.context.sidebarPreferenceScope = null;
  h2.context.restoreSidebarPreferences();
  h2.context.renderSidebar();
  assert.deepEqual(h2.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);
});

test("只读与离线禁用排序菜单项并拒绝改写，recovery-store 正确规范化 prioritySort", async () => {
  // 1) recovery-store 规范化校验
  const disk = memoryStorage();
  const store = createSidebarPreferenceStore({ storage: disk });
  store.write("dev-1", { prioritySort: "status", showPinned: true });
  assert.deepEqual(store.read("dev-1"), { showPinned: true, prioritySort: "status" });
  store.write("dev-1", { prioritySort: "invalid-value" });
  assert.equal(store.read("dev-1").prioritySort, "status", "非法值不得覆盖已保存的有效排序偏好");

  // 2) 只读态菜单项置灰并带明确说明
  const ro = await createPrioritySidebarHarness({ prioritySort: "default", readOnly: true });
  const roOpts = ro.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(
    roOpts.every(o => o.disabled === true),
    true,
  );
  assert.match(roOpts[2].accessibleLabel, /只读模式下不可修改/);
  await ro.context.setRecentPrioritySort("status");
  assert.equal(ro.savedPatches.length, 0);
  assert.equal(ro.context.sidebarFilters.prioritySort, "default");

  // 3) 离线态菜单项置灰并带明确说明
  const off = await createPrioritySidebarHarness({ prioritySort: "default", connected: false });
  const offOpts = off.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(
    offOpts.every(o => o.disabled === true),
    true,
  );
  assert.match(offOpts[2].accessibleLabel, /当前离线，暂不可修改/);
  await off.context.setRecentPrioritySort("status");
  assert.equal(off.savedPatches.length, 0);

  // 4) 共享设置尚未就绪或旧服务不支持时禁用菜单项并说明原因
  const unready = await createPrioritySidebarHarness({ prioritySort: "default", sharedReady: false });
  unready.context.sharedSettingsState.error = "当前服务不支持共享设置，请更新服务后修改。";
  unready.context.renderSidebar();
  const unreadyOpts = unready.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(
    unreadyOpts.every(o => o.disabled === true),
    true,
  );
  assert.match(unreadyOpts[2].accessibleLabel, /当前服务不支持共享设置/);
});

test("第 1 轮审查回归（P0）：冷启动 sidebarSnapshot 剥离状态后首读前到达实时事件/请求不得覆写 localStorage 或挤压前置未消除会话", async () => {
  const storage = memoryStorage();
  const now = Date.now();
  const fullThreads = [
    {
      id: "t1",
      title: "未读1",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 3000,
      updatedAt: now - 3000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t2",
      title: "未读2",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 2000,
      updatedAt: now - 2000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t3",
      title: "未读3",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 1000,
      updatedAt: now - 1000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
  ];
  // 刷新前已处于状态优先并落盘 ["t1","t2","t3"] 且均为 pending
  const before = await createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: storage,
    threads: structuredClone(fullThreads),
  });
  assert.deepEqual(before.priorityIdsRendered(), ["t1", "t2", "t3"]);
  const persistedBefore = [...storage.data.values()][0];
  assert.ok(persistedBefore);

  // 通过真实 sidebarSnapshot 生成冷启动剥离缓存（statusAuthoritative: false, statusUnverified: true）
  const coldSnapshot = realSidebarSnapshot({
    nativeBridge: "harness",
    recent: structuredClone(fullThreads).map(item => ({ ...item, hasActiveQueue: true })),
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  });
  assert.equal(coldSnapshot.statusAuthoritative, false);
  assert.equal(coldSnapshot.recent[0].statusUnverified, true);
  assert.equal(coldSnapshot.recent[0].hasActiveQueue, undefined, "冷启动剥离缓存必须同步剥离 hasActiveQueue");

  // 冷启动：sharedSettings 已就绪为 status，先渲染 coldSnapshot，随后在 loadSidebar 返回前 t3 收到 SSE 执行中
  const cold = await createPrioritySidebarHarness({
    prioritySort: "status",
    sharedReady: true,
    localStorage: storage,
    sidebar: structuredClone(coldSnapshot),
  });
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  assert.equal([...storage.data.values()][0], persistedBefore, "冷启动剥离缓存不得覆写 localStorage");

  const coldT3 = cold.threadById("t3");
  coldT3.status = { type: "active" };
  coldT3.priority = { attentionState: "active", active: true };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"], "首读前单条 SSE 不得把 t3 顶到未读 t1/t2 之前");
  assert.equal([...storage.data.values()][0], persistedBefore, "statusAuthoritative=false 期间不得改写 localStorage");

  // 首读返回部分快照（complete=false），mergeIncompleteSidebar 仅刷新了 t3，t1/t2 仍带 statusUnverified
  const partialFresh = {
    nativeBridge: "harness",
    complete: false,
    pinnedThreadsComplete: false,
    recent: [
      {
        ...structuredClone(fullThreads[2]),
        hasUnreadTurn: false,
        status: { type: "active" },
        priority: { attentionState: "active", active: true },
      },
    ],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  };
  cold.context.sidebar = cold.context.mergeIncompleteSidebar(cold.context.sidebar, partialFresh);
  cold.context.renderSidebar();
  assert.deepEqual(
    cold.priorityIdsRendered(),
    ["t1", "t2", "t3"],
    "mergeIncompleteSidebar 保留的未核验旧条目不得被判为已消除从而让 t3 插队",
  );

  // 完整首读到达（t1 未读、t2 未读、t3 执行中）-> 依然严格保持 ["t1", "t2", "t3"]
  cold.context.sidebar = {
    ...partialFresh,
    complete: true,
    recent: [
      structuredClone(fullThreads[0]),
      structuredClone(fullThreads[1]),
      {
        ...structuredClone(fullThreads[2]),
        hasUnreadTurn: false,
        status: { type: "active" },
        priority: { attentionState: "active", active: true },
      },
    ],
  };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
});

test("第 1 轮审查回归（P1）：共享设置瞬时失联不擦除持久化顺序、多标签页 storage 同步、以及在途快速连点/反向切换不丢序", async () => {
  // 1) 共享设置瞬时 ready=false（非权威回落 default）不得清空 localStorage 中已有演进顺序
  const storage = memoryStorage();
  const h = await createPrioritySidebarHarness({ prioritySort: "status", localStorage: storage });
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.threadById("t5").status = { type: "active" };
  h.threadById("t5").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  h.advanceTime(3_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  h.context.sharedSettingsState.ready = false;
  h.context.sidebarPreferenceScope = null;
  h.context.restoreSidebarPreferences();
  h.context.renderSidebar();
  assert.equal(storage.data.size, 1, "共享设置瞬时未就绪不得擦除 localStorage 持久化排序");

  // 恢复 ready=true 后精准回到原演进序
  h.context.sharedSettingsState.ready = true;
  h.context.sidebarPreferenceScope = null;
  h.context.restoreSidebarPreferences();
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 2) 多标签页同步：外部标签页改写或清空 localStorage 后，本页再次渲染能感知新序而不覆写旧内存态
  const tabB = await createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: storage,
    threads: structuredClone(h.context.sidebar.recent),
  });
  assert.deepEqual(tabB.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);
  // 标签页 A 发生 t1 重激活 -> [t1, t5, t3, t4, t6, t2] 并写入 storage
  h.threadById("t1").status = { type: "active" };
  h.threadById("t1").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t1", "t5", "t3", "t4", "t6", "t2"]);
  // 标签页 B 收到新快照渲染，须先采用 storage 中标签页 A 的最新序，不能用旧内存态覆写
  tabB.threadById("t1").status = { type: "active" };
  tabB.threadById("t1").priority = { attentionState: "active", active: true };
  tabB.context.renderSidebar();
  assert.deepEqual(tabB.priorityIdsRendered(), ["t1", "t5", "t3", "t4", "t6", "t2"]);

  // 3) 在途快速连点与反向切换竞态：双击同项去重，反向切换不丢单，置顶连点连续反转
  const pendingWrites = [];
  const race = await createPrioritySidebarHarness({ prioritySort: "default" });
  race.context.saveSharedSettings = patch =>
    new Promise(resolve => {
      pendingWrites.push({ patch: structuredClone(patch), resolve });
    });
  const opts = race.document.getElementById("recent-priority-options").menuOptions;
  const optPin = opts.find(o => o.value === "pinned");
  const optDefault = opts.find(o => o.value === "prioritySort:default");
  const optStatus = opts.find(o => o.value === "prioritySort:status");

  // 连续双击「状态优先」：只入队 1 次
  optStatus.action();
  optStatus.action();
  assert.equal(pendingWrites.length, 1);
  assert.deepEqual(pendingWrites[0].patch, { sidebar: { prioritySort: "status" } });

  // 第 1 次尚未返回时立刻反向点回「加入顺序」：不得被陈旧闭包吞掉，须排队第 2 次写入
  optDefault.action();
  assert.equal(pendingWrites.length, 2);
  assert.deepEqual(pendingWrites[1].patch, { sidebar: { prioritySort: "default" } });

  // 连续点击两次「置顶」：须依次提交 true 与 false，而非双发 true
  optPin.action();
  optPin.action();
  assert.equal(pendingWrites.length, 4);
  assert.deepEqual(pendingWrites[2].patch, { sidebar: { showPinned: true } });
  assert.deepEqual(pendingWrites[3].patch, { sidebar: { showPinned: false } });

  for (const write of pendingWrites) write.resolve();
  await new Promise(resolve => setImmediate(resolve));
});

test("第 2 轮审查回归（P0）：多标签页双向 storage 事件严格只读投影，杜绝前景/后台/异选中/删键无限乒乓循环", async () => {
  // 带真实跨页 storage 事件广播的共享存储
  const data = new Map();
  const tabs = [];
  let storageWriteCount = 0;
  function createBroadcastingStorage(ownerIndex) {
    const broadcast = (key, oldValue, newValue) => {
      tabs.forEach((tab, idx) => {
        if (idx !== ownerIndex) tab.emitWindowEvent("storage", { key, oldValue, newValue });
      });
    };
    return {
      data,
      getItem: key => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => {
        storageWriteCount++;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 无限乒乓写循环");
        const str = String(value);
        const oldValue = data.has(key) ? data.get(key) : null;
        data.set(key, str);
        if (oldValue !== str) broadcast(key, oldValue, str);
      },
      removeItem: key => {
        storageWriteCount++;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 删写无限循环");
        const oldValue = data.has(key) ? data.get(key) : null;
        data.delete(key);
        if (oldValue !== null) broadcast(key, oldValue, null);
      },
    };
  }

  const tabA = await createPrioritySidebarHarness({ prioritySort: "status", localStorage: createBroadcastingStorage(0) });
  const tabB = await createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: createBroadcastingStorage(1),
    threads: structuredClone(tabA.context.sidebar.recent),
  });
  tabs.push(tabA, tabB);
  tabA.context.installSidebarPrioritySortSync();
  tabB.context.installSidebarPrioritySortSync();

  // 场景 1：tabB 在后台（hidden=true）且状态陈旧（t2 仍为 idle），tabA 中 t2 未读并激活 t5
  tabB.document.hidden = true;
  tabB.threadById("t2").hasUnreadTurn = false;
  tabB.threadById("t2").priority = { attentionState: "idle", active: false };
  const writesBefore1 = storageWriteCount;
  tabA.threadById("t5").status = { type: "active" };
  tabA.threadById("t5").priority = { attentionState: "active", active: true };
  tabA.context.renderSidebar();
  assert.equal(storageWriteCount, writesBefore1 + 1, "后台陈旧 tabB 收到 storage 事件不得回写 localStorage");
  assert.deepEqual(tabA.priorityIdsRendered(), ["t5", "t2", "t3", "t4", "t6", "t1"]);

  // 场景 2：tabB 回到前台但选中会话不同且持有实时 requests，tabA 宽限期内不提前写盘，满 3 秒沉降后 tabB 仅做只读投影，绝不回写触发乒乓
  tabB.document.hidden = false;
  tabB.context.selectedId = "t1";
  tabB.context.thread = { id: "t1", requests: [{ method: "item/commandExecution/requestApproval" }] };
  const writesBefore2 = storageWriteCount;
  tabA.threadById("t2").hasUnreadTurn = false;
  tabA.threadById("t2").priority = { attentionState: "idle", active: false };
  tabA.context.renderSidebar();
  assert.equal(storageWriteCount, writesBefore2, "保护/宽限期内不得提前将 pending:false 写盘触发跨页跳位");
  tabA.advanceTime(3_000);
  assert.equal(storageWriteCount, writesBefore2 + 1, "前景 tabB 收到 storage 事件只能只读投影，不得回写");
  assert.deepEqual(tabA.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);
  assert.deepEqual(tabB.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 场景 3：tabA 切回「加入顺序」清空 localStorage 键，tabB 尚未收到共享设置事件（仍为 status）时不得复活该键
  const writesBefore3 = storageWriteCount;
  await tabA.document
    .getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:default")
    .action();
  assert.equal(storageWriteCount, writesBefore3 + 1, "tabA 清键时 tabB 不得复活该键触发删写循环");
  assert.equal(data.size, 0, "tabA 切回默认后持久化键必须保持已清空状态");
});

test("第 2 轮审查回归（P1/P2）：跨 epoch token 不碰撞、空缓存冷启动部分快照不误落盘、新增图标几何不重叠", async () => {
  // 1) pendingSidebarTargets 跨 epoch 迟到请求不得误清当前周期在途目标
  const writes = [];
  const h = await createPrioritySidebarHarness({ prioritySort: "default" });
  h.context.sharedSettingsState.epoch = "epoch-1";
  h.context.saveSharedSettings = patch =>
    new Promise(resolve => {
      writes.push({ patch: structuredClone(patch), resolve });
    });
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 1);
  assert.equal(h.context.hasPendingRecentPrioritySort(), true);

  // 服务重启切换至 epoch-2，新周期也发起 1 次 status 写入
  h.context.sharedSettingsState.epoch = "epoch-2";
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 2);
  assert.equal(h.context.hasPendingRecentPrioritySort(), true);

  // 旧周期 epoch-1 的请求迟到结算 -> 不得清掉 epoch-2 的在途目标！
  writes[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.hasPendingRecentPrioritySort(), true, "旧 epoch 迟到请求不得误清当前 epoch 的在途目标");
  // 在 epoch-2 仍可立即反向切回 default（且不会被误吞），且重复点 status 仍被去重
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 2, "epoch-2 在途目标保持有效，重复点击 status 须继续去重");
  h.context.setRecentPrioritySort("default");
  assert.equal(writes.length, 3, "epoch-2 反向切回 default 不得被吞掉");
  writes[1].resolve();
  writes[2].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.hasPendingRecentPrioritySort(), false);

  // 2) 空 localStorage 冷启动 + complete:false 部分快照（含 statusUnverified）不得把未核验条目误落盘为已消除
  const emptyStorage = memoryStorage();
  const now = Date.now();
  const full = [
    {
      id: "t1",
      title: "未读1",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 3000,
      updatedAt: now - 3000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t2",
      title: "未读2",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 2000,
      updatedAt: now - 2000,
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { attentionState: "unread", active: false },
    },
    {
      id: "t3",
      title: "执行中3",
      backend: "codex",
      instanceId: "codex:local",
      cwd: "/w",
      createdAt: now - 1000,
      updatedAt: now - 1000,
      hasUnreadTurn: false,
      status: { type: "active" },
      priority: { attentionState: "active", active: true },
    },
  ];
  const coldSnap = realSidebarSnapshot({
    nativeBridge: "harness",
    recent: structuredClone(full),
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  });
  const cold = await createPrioritySidebarHarness({
    prioritySort: "status",
    sharedReady: true,
    localStorage: emptyStorage,
    sidebar: structuredClone(coldSnap),
  });
  assert.equal(emptyStorage.data.size, 0, "冷启动剥离缓存期间不得写入空本地缓存");
  // 部分首读仅核验了 t3，t1/t2 仍带 statusUnverified
  const partial = {
    nativeBridge: "harness",
    complete: false,
    pinnedThreadsComplete: false,
    recent: [structuredClone(full[2])],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  };
  cold.context.sidebar = cold.context.mergeIncompleteSidebar(cold.context.sidebar, partial);
  cold.context.renderSidebar();
  assert.equal(emptyStorage.data.size, 0, "存在 statusUnverified 优先事项条目时不得落盘把未读误记为已消除");
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  // 完整首读到达后，t1/t2/t3 均已核验，严格保持 ["t1", "t2", "t3"] 且 t3 未挤压 t1/t2
  cold.context.sidebar = { ...partial, complete: true, recent: structuredClone(full) };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  assert.equal(emptyStorage.data.size, 1);

  // 3) 图标几何检查：通过真实调用 ui/icons.js icon("sortStatus") 检查两圆半径与圆心距满足无描边重叠（1.6px 线宽 -> 半径+0.8 须小于圆心半距）
  let statusSvg = "";
  await withHarnessMocks(
    {
      "ui/dom.js": {
        element: (tag, className = "") => ({
          tag,
          className,
          dataset: {},
          attrs: new Map(),
          innerHTML: "",
          setAttribute(k, v) {
            this.attrs.set(k, v);
          },
        }),
      },
    },
    async loader => {
      const { icon } = await loader.importModule("ui/icons.js");
      statusSvg = icon("sortStatus").innerHTML || "";
    },
  );
  const circles = [...statusSvg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)].map(m => ({
    cx: Number(m[1]),
    cy: Number(m[2]),
    r: Number(m[3]),
  }));
  assert.equal(circles.length, 2);
  const gap = Math.abs(circles[1].cy - circles[0].cy) - (circles[0].r + circles[1].r + 1.6);
  assert.ok(gap > 0.5, `sortStatus 两圆描边间必须存在正间距，实际为 ${gap}`);
});

test("第 3 轮审查回归（P1/P2）：隐私模式 localStorage getter 抛错不崩、配额满不回滚内存序、缺项不伪造已消除、按压期延迟 storage 保持只读投影", async () => {
  // 1) 严格隐私模式：访问 globalThis.localStorage getter 本身抛 SecurityError，在 default 与 status 模式下均不得崩溃
  const secErr = () => {
    const err = new Error("SecurityError: localStorage is denied");
    err.name = "SecurityError";
    throw err;
  };
  const privDefault = await createPrioritySidebarHarness({ prioritySort: "default", localStorageGetter: secErr });
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);
  await privDefault.document
    .getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:status")
    .action();
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  // 内存态仍维持非挤压演进：t4 未读变执行中保持原位，t2 消除经 3 秒宽限后后方顺次前移
  privDefault.threadById("t4").hasUnreadTurn = false;
  privDefault.threadById("t4").status = { type: "active" };
  privDefault.threadById("t4").priority = { attentionState: "active", active: true };
  privDefault.context.renderSidebar();
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  privDefault.threadById("t2").hasUnreadTurn = false;
  privDefault.threadById("t2").priority = { attentionState: "idle", active: false };
  privDefault.context.renderSidebar();
  privDefault.advanceTime(3_000);
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 2) QuotaExceededError：落盘失败时内存序不得在下一帧回滚到陈旧磁盘快照，同时外部标签页真改写仍可被感知
  const quotaData = new Map();
  let failWrites = false;
  const quotaStorage = {
    data: quotaData,
    getItem: key => (quotaData.has(key) ? quotaData.get(key) : null),
    setItem: (key, value) => {
      if (failWrites) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      quotaData.set(key, String(value));
    },
    removeItem: key => quotaData.delete(key),
  };
  const qh = await createPrioritySidebarHarness({ prioritySort: "status", localStorage: quotaStorage });
  assert.deepEqual(qh.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  const staleDiskValue = [...quotaData.values()][0];
  assert.ok(staleDiskValue);
  // 开始模拟配额满
  failWrites = true;
  // 第 1 帧演进：t2 消除（满 3 秒）、t5 重激活 -> 内存序为 [t5, t3, t4, t6, t2, t1]，磁盘仍停留在 staleDiskValue
  qh.threadById("t2").hasUnreadTurn = false;
  qh.threadById("t2").priority = { attentionState: "idle", active: false };
  qh.threadById("t5").status = { type: "active" };
  qh.threadById("t5").priority = { attentionState: "active", active: true };
  qh.context.renderSidebar();
  qh.advanceTime(3_000);
  assert.deepEqual(qh.priorityIdsRendered(), ["t5", "t3", "t4", "t6", "t2", "t1"]);
  assert.equal([...quotaData.values()][0], staleDiskValue, "配额满时磁盘仍保留旧快照");
  // 第 2 帧重绘（如 t1 也激活）：绝不能因为 observedRaw 与磁盘不匹配而回滚到 staleDiskValue 导致顺序错乱
  qh.threadById("t1").status = { type: "active" };
  qh.threadById("t1").priority = { attentionState: "active", active: true };
  qh.context.renderSidebar();
  assert.deepEqual(
    qh.priorityIdsRendered(),
    ["t1", "t5", "t3", "t4", "t6", "t2"],
    "配额满后连续渲染必须基于内存最新序继续演进，不得回滚到陈旧磁盘快照",
  );
  // 若外部标签页确实把磁盘改写成新值，本页仍能感知变化
  const storageKey = [...quotaData.keys()][0];
  quotaData.set(
    storageKey,
    JSON.stringify({
      version: 1,
      order: ["t6", "t4", "t3", "t5", "t1", "t2"],
      pending: ["t6", "t4", "t3", "t5", "t1"],
    }),
  );
  qh.context.renderSidebar();
  assert.deepEqual(qh.priorityIdsRendered(), ["t6", "t4", "t3", "t5", "t1", "t2"], "外部标签页更新磁盘快照后仍应被正确感知");

  // 3) complete:false 缺失目录条目保持只读投影；complete:true 中未加载/禁用实例 ID 不伪造为已消除落盘
  const partialStorage = memoryStorage();
  const now = Date.now();
  const tLoaded = {
    id: "t-loaded",
    title: "已加载执行中",
    backend: "codex",
    instanceId: "codex:local",
    cwd: "/w",
    createdAt: now - 1000,
    updatedAt: now - 1000,
    hasUnreadTurn: false,
    status: { type: "active" },
    priority: { attentionState: "active", active: true },
  };
  const tHiddenUnread = {
    id: "t-hidden",
    title: "尚未加载的未读会话",
    backend: "claude",
    instanceId: "claude:local",
    cwd: "/w",
    createdAt: now - 2000,
    updatedAt: now - 2000,
    hasUnreadTurn: true,
    status: { type: "idle" },
    priority: { attentionState: "unread", active: false },
  };
  const ph = await createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: partialStorage,
    sidebar: {
      complete: false,
      recent: [structuredClone(tLoaded)],
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: ["t-hidden", "t-loaded"],
      recentPriorityClearableIds: [],
      preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
    },
  });
  assert.equal(partialStorage.data.size, 0, "complete:false 且存在缺失优先事项条目时必须保持只读投影，零落盘");
  assert.deepEqual(ph.priorityIdsRendered(), ["t-loaded"]);

  // complete:true 但 t-hidden 因分页或禁用实例暂不在目录中 -> 不得把 t-hidden 伪造为已消除写入磁盘
  ph.context.sidebar = {
    ...ph.context.sidebar,
    complete: true,
    recent: [structuredClone(tLoaded)],
    recentPriorityIds: ["t-hidden", "t-loaded"],
  };
  ph.context.renderSidebar();
  assert.equal(partialStorage.data.size, 1);
  const persistedAfterComplete = JSON.parse([...partialStorage.data.values()][0]);
  assert.deepEqual(persistedAfterComplete.order, ["t-loaded"], "未加载 ID 不得伪造为已消除落盘");
  assert.deepEqual(persistedAfterComplete.pending, ["t-loaded"]);

  // 随后 t-hidden 加载进来且为未读 -> 首次进入待处理层并排在最前面
  ph.context.sidebar = {
    ...ph.context.sidebar,
    complete: true,
    recent: [structuredClone(tHiddenUnread), structuredClone(tLoaded)],
    recentPriorityIds: ["t-hidden", "t-loaded"],
  };
  ph.context.renderSidebar();
  assert.deepEqual(ph.priorityIdsRendered(), ["t-hidden", "t-loaded"]);

  // 4) pressGuard 激活期间收到跨页 storage 事件：松手补绘须保持只读投影、零回写；若夹杂权威刷新则恢复正常演进
  const pgData = new Map();
  let pgWrites = 0;
  const pgStorage = {
    data: pgData,
    getItem: key => (pgData.has(key) ? pgData.get(key) : null),
    setItem: (key, value) => {
      pgWrites++;
      pgData.set(key, String(value));
    },
    removeItem: key => {
      pgWrites++;
      pgData.delete(key);
    },
  };
  const pg = await createPrioritySidebarHarness({ prioritySort: "status", localStorage: pgStorage, useFakeClock: false });
  pg.context.installSidebarPrioritySortSync();
  // 本地构造与磁盘不同的选中实时请求（如果误走权威写路径会立刻产生写盘）
  pg.context.selectedId = "t1";
  pg.context.thread = { id: "t1", requests: [{ method: "item/commandExecution/requestApproval" }] };
  const pgKey = [...pgData.keys()][0];
  const externalValue = JSON.stringify({
    version: 1,
    order: ["t6", "t4", "t3", "t2", "t5", "t1"],
    pending: ["t6", "t4", "t3", "t2"],
  });
  const writesBeforePress = pgWrites;
  const firstRow = pg.root.querySelector(".thread-row");
  assert.ok(firstRow);
  // 模拟 pointerdown 激活 pressGuard
  pg.root.dispatchEvent("pointerdown", { target: firstRow, isPrimary: true, button: 0, pointerId: 1 });
  // 按压期间外部页改写磁盘并触发 storage 事件（被 pressGuard 延后）
  pgData.set(pgKey, externalValue);
  pg.emitWindowEvent("storage", { key: pgKey, oldValue: null, newValue: externalValue });
  assert.deepEqual(pg.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "按压期间 DOM 应冻结不重排");
  // pointercancel 拖出取消，触发下一宏任务 flushDeferred()
  pg.emitWindowEvent("pointercancel", { target: firstRow, pointerId: 1 });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(pg.priorityIdsRendered(), ["t6", "t4", "t3", "t2", "t5", "t1"], "松手补绘应投影跨页最新序");
  assert.equal(pgWrites, writesBeforePress, "按压期延后的纯 storage 补绘必须严格只读投影，零回写");

  // 若按压期间同时收到 storage 事件与本页权威 renderSidebar，松手补绘须降为权威模式执行本地演进
  const writesBeforeMixed = pgWrites;
  const row2 = pg.root.querySelector(".thread-row");
  pg.root.dispatchEvent("pointerdown", { target: row2, isPrimary: true, button: 0, pointerId: 2 });
  pg.emitWindowEvent("storage", { key: pgKey, oldValue: null, newValue: externalValue });
  pg.context.renderSidebar(); // 本页权威刷新（此时 t1 持有实时审批请求）
  pg.emitWindowEvent("pointercancel", { target: row2, pointerId: 2 });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(
    pg.priorityIdsRendered(),
    ["t1", "t6", "t4", "t3", "t2", "t5"],
    "混合了本页权威刷新后，松手补绘应正常把重激活的 t1 排入待处理层最前面",
  );
  assert.equal(pgWrites, writesBeforeMixed + 1, "混合本页权威刷新后松手应落盘最新权威状态");
});

test("焦点会话保位与切离缓冲：点进未读原地不掉位，续聊无缝衔接；切离无草稿 4 秒、有草稿 10 秒、切回或离开会话页准确切换", async () => {
  const storage = memoryStorage();
  const h = await createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: storage,
    recentPriorityClearableIds: ["t1", "t2", "t3", "t5"],
  });
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 1) 用户点击第 1 个未读会话 t2 并立即标记已读 -> 蓝点消失但原位保位，停留 120 秒都不掉下去
  h.context.selectedId = "t2";
  h.context.thread = { id: "t2", requests: [] };
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(120_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "停留当前会话期间持续原地保位，不因已读立即下沉");

  // 保护期内 t2 的“移出分组”应保持锁定（避免未下沉前与“移出分组”状态割裂），已下沉的 t1 仍可移出且顶部清除按钮仍覆盖已下沉项
  const clearBtn = h.document.getElementById("clear-recent-priority");
  assert.ok(clearBtn, "存在已下沉空闲已读会话 t1/t5 时顶部清除按钮仍应显示");
  const t2RemoveProtected = h.priorityRemoveOption("t2");
  assert.equal(t2RemoveProtected?.disabled, true, "焦点保位期间 t2 的移出分组必须保持禁用");
  assert.equal(t2RemoveProtected?.disabledReason, "保护期内暂不可移出分组，下沉后可移出");
  assert.equal(h.priorityRemoveOption("t1")?.disabled, false, "已下沉的空闲已读会话 t1 不受保位锁定影响");

  // 2) 用户在 t2 看完后直接发新消息继续沟通 -> 转为 active，取消保位，全程零跳位且稳居第 1 位
  h.threadById("t2").status = { type: "active" };
  h.threadById("t2").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 3) t2 跑完变为已读空闲（仍在当前会话中）-> 再次进入焦点保位
  h.threadById("t2").status = { type: "idle" };
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(30_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 4) 切离无草稿的 t2 到 t3 -> 4000ms 内保留原位；2000ms 时切回 t2 则恢复焦点保位不沉降
  h.context.selectedId = "t3";
  h.context.thread = { id: "t3", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(2_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  h.context.selectedId = "t2";
  h.context.thread = { id: "t2", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(20_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "切离缓冲期内切回原会话必须恢复焦点保位");

  // 5) 手机整页进入 t2 所属侧边会话 -> 仍视作聚焦 t2 不触发切离下沉
  h.context.selectedId = "side-of-t2";
  h.context.relatedSessionView = { kind: "side", parentThreadId: "t2", openedFromThreadId: "t2" };
  h.context.renderSidebar();
  h.advanceTime(15_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "查看主会话关联侧边/子智能体整页时不得误触发主会话下沉");
  h.context.relatedSessionView = null;
  h.context.selectedId = "t2";
  h.context.renderSidebar();

  // 6) t2 存在未发送草稿时切离至新建会话 -> 享受 10 秒宽限（9999ms 仍在原位，10000ms 沉降）
  h.unsentDraftIds.add("t2");
  h.context.creating = true;
  h.context.selectedId = null;
  h.context.renderSidebar();
  h.advanceTime(9_999);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "有未发送草稿的会话切离后须保留 10 秒宽限");
  h.advanceTime(1);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 7) 离开主会话页（.workspace hidden=true，如切往定时任务/设置）-> 当前聚焦会话 t3 变为已读后走 4 秒切离缓冲
  h.unsentDraftIds.delete("t2");
  h.context.creating = false;
  h.context.selectedId = "t3";
  h.context.thread = { id: "t3", requests: [] };
  h.threadById("t3").hasUnreadTurn = false;
  h.threadById("t3").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(30_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);
  h.workspace.hidden = true;
  h.context.renderSidebar();
  h.advanceTime(3_999);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);
  h.advanceTime(1);
  assert.deepEqual(h.priorityIdsRendered(), ["t4", "t6", "t3", "t2", "t1", "t5"], "离开主会话页后当前聚焦的已读空闲会话应在 4 秒后下沉");
});

test("排队消息处理保位：三端活跃队列 hasActiveQueue + 实时同步 + 3 秒毛刺防抖，且暂停/未知不保位", async () => {
  const h = await createPrioritySidebarHarness({ prioritySort: "status" });
  h.context.sidebar.sideThreadParents = { "side-1": "t3" };
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 1) sidebarActiveQueueFromSnapshot 边界验证
  assert.equal(h.context.sidebarActiveQueueFromSnapshot({ queuedMessages: [] }), false);
  assert.equal(
    h.context.sidebarActiveQueueFromSnapshot({
      queuedMessages: [{ id: "q1", paused: false, manualPaused: false, submission: { status: "queued" } }],
      queuePaused: false,
    }),
    true,
  );
  assert.equal(
    h.context.sidebarActiveQueueFromSnapshot({
      queuedMessages: [
        { id: "q1", paused: true, manualPaused: true, submission: { status: "queued" } },
        { id: "q2", paused: false, manualPaused: false, submission: { status: "queued" } },
      ],
      queuePaused: false,
    }),
    false,
    "队头手动暂停阻塞 FIFO 自动发送时不得视为活跃队列",
  );
  assert.equal(
    h.context.sidebarActiveQueueFromSnapshot({
      queuedMessages: [{ id: "q1", paused: true, submission: { status: "sending" } }],
      queuePaused: true,
    }),
    true,
    "正在派发（sending）即使整队 paused 也必须视为活跃队列",
  );
  assert.equal(
    h.context.sidebarActiveQueueFromSnapshot({
      queuedMessages: [{ id: "q1", remoteDeliveryState: "outcome-unknown", submission: { status: "outcome-unknown" } }],
      queuePaused: false,
    }),
    false,
    "送达待核对消息不自动派发，不得视为活跃队列",
  );

  // 2) 非当前会话 t2 处理连续排队消息：第 1 轮完成变 idle 但仍有未暂停排队消息 -> 经 applySidebarThreadQueue 同步，长等待不跳位
  assert.equal(
    h.context.applySidebarThreadQueue("t2", {
      queuedMessages: [{ id: "q1", paused: false, submission: { status: "queued" } }],
      queuePaused: false,
    }),
    true,
  );
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").status = { type: "idle" };
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(30_000);
  assert.deepEqual(
    h.priorityIdsRendered(),
    ["t2", "t3", "t4", "t6", "t1", "t5"],
    "存在未暂停待自动派发排队消息时，两轮切换间隙绝不沉降跳位",
  );

  // 3) 排队消息刚出队（queuedMessages 变空）-> 1500ms 后下一轮 turn/started 到达 -> 3 秒防抖完全吸收空窗，全程原位不动
  assert.equal(h.context.applySidebarThreadQueue("t2", { queuedMessages: [], queuePaused: false }), true);
  h.context.renderSidebar();
  h.advanceTime(1_500);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  h.threadById("t2").status = { type: "active" };
  h.threadById("t2").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  h.advanceTime(10_000);
  assert.deepEqual(
    h.priorityIdsRendered(),
    ["t2", "t3", "t4", "t6", "t1", "t5"],
    "队列出队到新轮启动之间的 1.5 秒空窗被 3 秒防抖吸收后，t2 必须稳居原第 1 位而不掉队尾",
  );

  // 4) 侧边会话 side-1 存在活跃队列 -> 聚合至父会话 t3.sideThreadAttention.activeQueue，保位不沉降
  assert.equal(
    h.context.applySidebarThreadQueue("side-1", {
      queuedMessages: [{ id: "sq1", paused: false, submission: { status: "queued" } }],
      queuePaused: false,
    }),
    true,
  );
  h.threadById("t3").hasUnreadTurn = false;
  h.threadById("t3").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(20_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  // 侧边队列手动暂停 -> activeQueue 转 false -> 3 秒后 t3 沉降
  assert.equal(
    h.context.applySidebarThreadQueue("side-1", {
      queuedMessages: [{ id: "sq1", paused: true, manualPaused: true, submission: { status: "queued" } }],
      queuePaused: false,
    }),
    true,
  );
  h.context.renderSidebar();
  h.advanceTime(3_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t4", "t6", "t3", "t1", "t5"]);
});

test("交互防误触：鼠标悬停优先事项区或侧栏弹层展开期间延后到期沉降，移出或关闭后立刻结算，且 touch 不卡死", async () => {
  const h = await createPrioritySidebarHarness({ prioritySort: "status" });
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  const priorityBody = h.document.getElementById("sidebar-section-list%3Apriority");
  const firstRow = priorityBody.querySelector(".thread-row");
  assert.ok(firstRow);

  // 1) 鼠标悬停在优先事项区 -> t2 满 3 秒到期时不跳行，移出后立刻结算沉降
  h.root.dispatchEvent("pointermove", { target: firstRow, pointerType: "mouse" });
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(10_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "鼠标悬停优先事项区期间即使宽限到期也不得在指针下跳行");
  h.root.dispatchEvent("pointerleave", { target: h.root, pointerType: "mouse" });
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"], "鼠标移出优先事项区后应立即结算挂起的沉降项");

  // 2) touch 指针移动/点击不置 hovering，确保触屏端按时正常沉降
  const rowAfter = priorityBody.querySelector(".thread-row");
  h.root.dispatchEvent("pointermove", { target: rowAfter, pointerType: "touch" });
  h.threadById("t3").hasUnreadTurn = false;
  h.threadById("t3").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(3_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t4", "t6", "t3", "t2", "t1", "t5"], "touch 指针不得卡住悬停守卫导致长期不沉降");

  // 3) 侧栏弹层菜单（如右键菜单/更多功能菜单）展开期间延后沉降，关闭菜单后自动复检结算
  const optsBtn = h.document.getElementById("recent-priority-options");
  h.context.openPopup(optsBtn);
  h.threadById("t4").hasUnreadTurn = false;
  h.threadById("t4").priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  h.advanceTime(5_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t4", "t6", "t3", "t2", "t1", "t5"], "侧栏菜单展开期间不得在用户操作菜单时突兀重排");
  h.context.closePopup();
  h.advanceTime(250);
  assert.deepEqual(h.priorityIdsRendered(), ["t6", "t4", "t3", "t2", "t1", "t5"], "侧栏菜单关闭后须自动结算已到期沉降项");
});

test("保护期同步锁定移出分组，正式下沉时若缺服务端清除资格则自动后台补拉解锁并去重 5 秒定时器", async () => {
  const h = await createPrioritySidebarHarness({
    prioritySort: "status",
    recentPriorityClearableIds: [],
  });
  // t2(未读)、t6(执行/等待中) 都在待处理层
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 1) 点进 t2 标已读（此时服务端 recentPriorityClearableIds 尚未刷新，且 t2 已登记进待补拉集合）
  h.context.selectedId = "t2";
  h.context.thread = { id: "t2", requests: [] };
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.sidebarDeferredReadRefreshIds.add("t2");
  h.context.renderSidebar();

  assert.equal(h.priorityRemoveOption("t2")?.disabled, true, "焦点保位期间移出分组禁用");
  assert.equal(h.priorityRemoveOption("t2")?.disabledReason, "保护期内暂不可移出分组，下沉后可移出");
  assert.equal(h.document.getElementById("clear-recent-priority"), null, "仅存在保护期会话时不显示顶部清除按钮");
  assert.equal(h.loadSidebarCalls.length, 0, "保护期内不得提前触发侧栏补拉");

  // 2) 切离 t2 到 t3 -> 进入 4000ms 切离宽限期，3999ms 时仍在等待中会话前面且按钮保持禁用
  h.context.selectedId = "t3";
  h.context.thread = { id: "t3", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(3_999);
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  assert.equal(h.priorityRemoveOption("t2")?.disabled, true, "切离宽限期内移出分组仍须禁用");
  assert.equal(h.loadSidebarCalls.length, 0);

  // 3) 4000ms 到期正式下沉到 t6 后面 -> 立即触发一次后台 fresh loadSidebar 并清除待补拉去重标记
  h.advanceTime(1);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);
  assert.equal(h.loadSidebarCalls.length, 1, "正式下沉且缺 recentPriorityClearableIds 时必须立即后台补拉侧栏");
  assert.deepEqual(JSON.parse(JSON.stringify(h.loadSidebarCalls[0])), {
    cursor: null,
    opts: { fresh: true, resourcePriority: "background" },
  });
  assert.equal(h.sidebarDeferredReadRefreshIds.has("t2"), false, "下沉已接管补拉后应清掉待补拉标记，避免 5 秒定时器重复拉取");

  // 4) 补拉返回含 t2 的 recentPriorityClearableIds -> 立刻解锁移出分组与清除已读会话
  h.context.sidebar.recentPriorityClearableIds = ["t2"];
  h.context.renderSidebar();
  assert.equal(h.priorityRemoveOption("t2")?.disabled, false, "补拉完成后已下沉会话应立即可移出分组");
  assert.ok(h.document.getElementById("clear-recent-priority"), "补拉完成后顶部清除按钮应立即可用");

  // 5) 若保护期结束前已提前拿到服务端清除资格（如 5 秒预热已完成），则保护期内仍禁用，下沉瞬间 0 次多余请求直接解锁
  h.context.selectedId = "t4";
  h.context.thread = { id: "t4", requests: [] };
  h.threadById("t4").hasUnreadTurn = false;
  h.threadById("t4").priority = { attentionState: "idle", active: false };
  h.context.sidebar.recentPriorityClearableIds = ["t2", "t4"];
  h.context.renderSidebar();
  assert.equal(h.priorityRemoveOption("t4")?.disabled, true, "即使已预热清除资格，保护期内仍须锁定移出分组");

  h.context.selectedId = "t6";
  h.context.thread = { id: "t6", requests: [] };
  h.context.renderSidebar();
  h.advanceTime(4_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t6", "t4", "t2", "t1", "t5"]);
  assert.equal(h.loadSidebarCalls.length, 1, "已持有清除资格时下沉瞬间直接解锁，不得重复调用 loadSidebar");
  assert.equal(h.priorityRemoveOption("t4")?.disabled, false, "预热命中时正式下沉瞬间零延迟解锁移出分组");

  // 6) 离线状态正式下沉时不提前清除 sidebarDeferredReadRefreshIds，也不发起无效补拉
  h.context.selectedId = "t3";
  h.context.thread = { id: "t3", requests: [] };
  h.threadById("t3").hasUnreadTurn = false;
  h.threadById("t3").priority = { attentionState: "idle", active: false };
  h.sidebarDeferredReadRefreshIds.add("t3");
  h.context.renderSidebar();
  h.context.selectedId = "t6";
  h.context.thread = { id: "t6", requests: [] };
  h.context.connected = false;
  h.context.renderSidebar();
  h.advanceTime(4_000);
  assert.deepEqual(h.priorityIdsRendered(), ["t6", "t3", "t4", "t2", "t1", "t5"]);
  assert.equal(h.loadSidebarCalls.length, 1, "离线时下沉不得发起无效 loadSidebar");
  assert.equal(h.sidebarDeferredReadRefreshIds.has("t3"), true, "离线未补拉时须保留待补拉标记，避免丢状态");
});

test("三端统一 5 秒防重复刷新抑制与到期补拉（含 Codex readState、侧边不误抑与非优先事项零请求）", async () => {
  const clock = createFakeClock();
  const loadSidebarCalls = [];
  const sidebarRefreshes = [];
  const mutateCalls = [];
  const makeThread = id => ({
    id,
    title: id,
    hasUnreadTurn: true,
    status: { type: "idle" },
    priority: { attentionState: "unread", active: false },
  });
  const sidebar = {
    recent: [makeThread("codex-1"), makeThread("claude-1"), makeThread("agy-1"), makeThread("non-priority-1")],
    pinnedThreads: [],
    projects: [],
    unreadSideThreads: [],
    recentPriorityIds: ["codex-1", "claude-1", "agy-1"],
    recentPriorityClearableIds: [],
  };
  const mainState = {
    selectedId: "codex-1",
    thread: { id: "codex-1", hasUnreadTurn: true, requests: [] },
    historyInitialized: true,
    historyError: "",
    transcriptChecking: false,
    followMessages: true,
    messageVersion: 1,
  };
  const hooks = {
    mutate: async (action, payload) => {
      mutateCalls.push({ action, payload });
      return { ok: true };
    },
    loadSidebar: async (cursor, opts) => {
      loadSidebarCalls.push({ cursor, opts });
    },
  };

  await withHarnessMocks(
    {
      "ui/dom.js": { $: () => null },
      "ui/notice.js": { notice() {} },
      "channels.js": { handleRemoteChannelEvent: () => false },
      "diagnostics.js": { receiveDiagnosticRequest() {} },
      "markdown.js": { stripGoalSentinelForDisplay: t => String(t || "") },
      "skill-path.js": { COMMAND_SKILL_NAME_RE: /^$/, canonicalSkillPathKey: p => p, resolveMessageSkillPath: () => "" },
      "core/actions.js": {
        loadPaneSkillChoices: async () => {},
        loadSidebar: (cursor, opts) => hooks.loadSidebar(cursor, opts),
        loadSkillChoices: async () => {},
        mutate: (action, payload) => hooks.mutate(action, payload),
        receiveSharedSettings() {},
        renderSidebar() {},
        requireAuthentication() {},
        resolvePending() {},
      },
      "core/pane-registry.js": {
        dispatchToSubscribedPanes() {},
        getMainConversationPane: () => null,
        getSubscribedConversationPanes: () => [],
        readMainSessionState: () => mainState,
      },
      "core/stores.js": {
        readCache: { invalidate() {} },
        transcriptCache: { invalidate() {} },
      },
      "features/approval-requests.js": {
        applyBlockingRequestsSnapshot() {},
        invalidateBlockingRequests() {},
        syncAsyncQuestionsInBlockingState() {},
      },
      "features/approval-state.js": { blockingRequestState: { requests: [] } },
      "features/composer/composer-rules.js": { resolveSessionSkillList: () => [] },
      "features/composer/model-catalog.js": { rememberRemoteFastPreference() {} },
      "features/composer/options-state.js": { rememberPermissionSelection() {} },
      "features/composer/prompt-editor.js": { skillVisibleName: s => s?.name || "" },
      "features/composer/scheduled-message.js": { retireScheduledMessageRead() {} },
      "features/composer/send-state.js": { sending: false },
      "features/composer/skill-catalog.js": {
        globalSkillChoices: [],
        messageSkillLoadScope: null,
        setMessageSkillLoadScope() {},
        skillCatalogUsable: () => false,
        skillCatalogs: new Map(),
        skillChoices: [],
        skillScope: () => "scope-a",
        skillScopeKey: () => "scope-a",
      },
      "features/composer/skill-context.js": { resolveSkillTargetContext: () => ({}) },
      "features/composer/skills.js": { refreshSkillCatalog: async () => {} },
      "features/conversation/compaction.js": { receiveCompactionLifecycle() {} },
      "features/conversation/event-sync.js": {
        scheduleSidebarRefresh: () => {
          sidebarRefreshes.push(clock.now());
        },
      },
      "features/conversation/history-state.js": {
        clearThreadInlineError() {},
        normalizeDisplayedTurnItems: items => items,
        normalizeDisplayedUserMessage: item => item,
        setRecentHistoryPage() {},
      },
      "features/conversation/live-ingest.js": {
        applyAnchoredCompactionsToLiveStore() {},
        ingestBackgroundThreadEvent() {},
        pruneLiveStoreBranch() {},
      },
      "features/conversation/live-store.js": { markLiveThreadStale() {}, removeLiveThreadStore() {} },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/stream-pacer.js": { flushStreamPacer() {} },
      "features/conversation/transcript.js": { cancelPendingTranscriptPersist() {} },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit() {},
        applyMessageEditProgress() {},
        clearCompletedLocalEditReverts() {},
        consumeLocalEditRevertEcho: () => false,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        markMessageEditApplied() {},
        noteLocalEditReverted() {},
        setEditingMessage() {},
        settleLocalEditRevertAfterApply() {},
      },
      "features/messages/subagents.js": { isSubagentItem: () => false },
      "features/queue/sent-display.js": { clearSentMessageDisplays() {}, retiredSendPayloads: new Set() },
      "features/quotes/model.js": { extractEditableQuotesFromItem: () => [], formatQuotesForCopy: () => "" },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("agy-"),
        backendAvailable: () => true,
        backendConnected: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isAntigravity: () => false,
        isClaude: () => false,
        privateInputScope: () => "scope-a",
        threadActionReadOnly: () => false,
      },
      "features/session/connection-state.js": { stream: { readyState: 1 }, withRecoveryErrorSilence: fn => fn() },
      "features/session/connection.js": { refreshConnectedSession: async () => {}, setConnection() {} },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSessionView: null,
        setRelatedMenuTimer() {},
        syncSideThreadUnread() {},
      },
      "features/session/related.js": { retireNativeSideThreads: async () => {} },
      "features/session/thread-cache.js": {
        readScope: () => "scope-a",
        threadDisplayKey: () => "k",
        threadDisplays: new Map(),
      },
      "features/session/thread-display.js": { rememberBackgroundThreadDisplay() {} },
      "features/settings/conversation-naming.js": { receiveConversationNaming() {} },
      "features/shell-state.js": {
        sessionMenu: { markSideThreadRead() {}, invalidate: () => false },
        sessionTools: null,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion() {} },
    },
    async loader => {
      const [stateMod, listStateMod, userContentMod, eventsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/sidebar/list-state.js"),
        loader.importModule("features/messages/user-content.js"),
        loader.importModule("features/conversation/events.js"),
      ]);
      stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      stateMod.setBusy(false);
      stateMod.setNativeConnectionVersion(1);
      stateMod.setSidebar(sidebar);
      const { sidebarReadRefreshSuppressions, sidebarDeferredReadRefreshIds } = listStateMod;

      // 1) Codex / Claude / Antigravity 三端均在 5 秒窗口内抑制主会话已读刷新
      for (const id of ["codex-1", "claude-1", "agy-1"]) {
        mainState.selectedId = id;
        mainState.thread = { id, hasUnreadTurn: true, requests: [] };
        await userContentMod.markVisibleThreadRead(id, { opened: true });
      }
      assert.equal(mutateCalls.length, 3);

      // 模拟三端后端广播：全部被 5 秒抑制，不触发 scheduleSidebarRefresh
      eventsMod.receive({ method: "thread/readState/changed", params: { threadId: "codex-1", readState: { firstUnread: null } } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "codex-1", reason: "read" } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "claude-1", reason: "read" } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "agy-1", reason: "read" } });
      assert.equal(sidebarRefreshes.length, 0, "三端主会话已读在 5 秒窗口内必须统一抑制 scheduleSidebarRefresh");
      assert.deepEqual([...sidebarDeferredReadRefreshIds].sort(), ["agy-1", "claude-1", "codex-1"]);

      // 侧边已读（reason: "sideRead"）及非纯已读的 readState 不被抑制
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "agy-1", reason: "sideRead" } });
      assert.equal(sidebarRefreshes.length, 1, "侧边已读 reason=sideRead 必须照常触发侧栏刷新");
      eventsMod.receive({ method: "thread/readState/changed", params: { threadId: "codex-1", readState: { firstUnread: "turn-2" } } });
      assert.equal(sidebarRefreshes.length, 2, "新增未读的 readState 事件不得被误抑制");

      // 2) 非优先事项会话满 5 秒后不触发冗余 loadSidebar
      mainState.selectedId = "non-priority-1";
      mainState.thread = { id: "non-priority-1", hasUnreadTurn: true, requests: [] };
      await userContentMod.markVisibleThreadRead("non-priority-1", { opened: true });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "non-priority-1", reason: "read" } });
      assert.equal(sidebarRefreshes.length, 2);

      // 3) 4999ms 仍未到期；满 5000ms 时优先事项会话自动后台补拉（模拟第一次补拉后服务端已返回三者清除资格，后续到期不再重复拉）
      clock.advance(4_999);
      assert.equal(loadSidebarCalls.length, 0);
      hooks.loadSidebar = async (cursor, opts) => {
        loadSidebarCalls.push({ cursor, opts });
        sidebar.recentPriorityClearableIds = ["codex-1", "claude-1", "agy-1"];
      };
      clock.advance(1);
      assert.equal(loadSidebarCalls.length, 1, "5 秒防重复刷新到期后应自动后台补拉一次侧栏同步清除资格");
      assert.deepEqual(JSON.parse(JSON.stringify(loadSidebarCalls[0])), {
        cursor: null,
        opts: { fresh: true, resourcePriority: "background" },
      });
      assert.equal(sidebarReadRefreshSuppressions.size, 0);
      assert.equal(sidebarDeferredReadRefreshIds.size, 0);

      // 4) 在途 markRead 期间到达 turn/started：立即清除抑制与 _tokens，后续回执返回不得把已执行会话写回待补拉或触发 5 秒补拉
      let resolveSlowRead;
      hooks.mutate = () =>
        new Promise(resolve => {
          resolveSlowRead = resolve;
        });
      sidebar.recent[0].hasUnreadTurn = true;
      sidebar.recent[0].priority = { attentionState: "unread", active: false };
      sidebar.recentPriorityClearableIds = [];
      mainState.selectedId = "codex-1";
      mainState.thread = { id: "codex-1", hasUnreadTurn: true, requests: [] };
      const slowReadPromise = userContentMod.markVisibleThreadRead("codex-1", { opened: true });
      eventsMod.receive({ method: "turn/started", params: { threadId: "codex-1", turn: { id: "turn-new" } } });
      assert.equal(sidebarReadRefreshSuppressions.has("codex-1"), false);
      assert.equal(
        sidebarReadRefreshSuppressions._tokens?.has("codex-1"),
        false,
        "turn/started 必须同时清除 _tokens，防止在途 markRead 回执误写回待补拉集合",
      );
      resolveSlowRead({ ok: true });
      await slowReadPromise;
      assert.equal(
        sidebarDeferredReadRefreshIds.has("codex-1"),
        false,
        "已被 turn/started 取消抑制的在途 markRead 回执不得再写入 sidebarDeferredReadRefreshIds",
      );
      clock.advance(5_000);
      assert.equal(loadSidebarCalls.length, 1, "已被取消的 5 秒定时器不得触发多余 loadSidebar");

      // 5) 侧边会话 markVisibleThreadRead 保留 sidebarReadRefreshSuppressions（护 related.js 防蓝点闪回），但不登记主会话待补拉
      hooks.mutate = async () => ({ ok: true });
      sidebar.unreadSideThreads = [{ id: "side-1", parentThreadId: "codex-1" }];
      mainState.selectedId = "side-1";
      mainState.thread = { id: "side-1", viewKind: "side", hasUnreadTurn: true, requests: [] };
      await userContentMod.markVisibleThreadRead("side-1", { opened: true });
      assert.equal(sidebarReadRefreshSuppressions.has("side-1"), true);
      assert.equal(sidebarDeferredReadRefreshIds.has("side-1"), false, "侧边会话不得登记进主会话待补拉集合");
      clock.advance(5_000);
      assert.equal(loadSidebarCalls.length, 1);
    },
    {
      globals: {
        Date: clock.Date,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        document: { hidden: false },
        EventSource: { OPEN: 1 },
      },
    },
  );
});

test("loadSidebar 在并发 recentPriorityClearableComplete=false 时保留同代次已确认资格并执行有界延迟重试", async () => {
  const clock = createFakeClock();
  const apiResponses = [
    // 第 1 次：并发不完整（t1 仍空闲应保留旧资格，t2 重入执行中应剔除）
    {
      recent: [
        { id: "t1", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
        { id: "t2", hasUnreadTurn: false, status: { type: "active" }, priority: { attentionState: "active", active: true } },
      ],
      pinnedThreads: [],
      projects: [],
      unreadSideThreads: [],
      recentPriorityIds: ["t1", "t2"],
      recentPriorityClearableIds: [],
      recentPriorityClearableComplete: false,
      priorityEpoch: "ep-1",
      priorityRevision: 10,
    },
    // 第 2 次（立即单次重试）：仍并发撞车 -> 触发 600ms 延迟重试
    {
      recent: [
        { id: "t1", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
        { id: "t2", hasUnreadTurn: false, status: { type: "active" }, priority: { attentionState: "active", active: true } },
      ],
      pinnedThreads: [],
      projects: [],
      unreadSideThreads: [],
      recentPriorityIds: ["t1", "t2"],
      recentPriorityClearableIds: [],
      recentPriorityClearableComplete: false,
      priorityEpoch: "ep-1",
      priorityRevision: 11,
    },
    // 第 3 次（600ms 延迟重试）：返回完整权威表
    {
      recent: [
        { id: "t1", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
        { id: "t2", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
      ],
      pinnedThreads: [],
      projects: [],
      unreadSideThreads: [],
      recentPriorityIds: ["t1", "t2"],
      recentPriorityClearableIds: ["t1", "t2"],
      recentPriorityClearableComplete: true,
      priorityEpoch: "ep-1",
      priorityRevision: 12,
    },
  ];
  let apiCalls = 0;
  const hooks = {
    api: async () => apiResponses[Math.min(apiCalls++, apiResponses.length - 1)],
  };

  await withHarnessMocks(
    {
      "ui/dom.js": { $: () => null, button: () => ({}), element: () => ({}) },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/icons.js": { icon: () => ({}) },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": { activePopup: null, closePopup() {}, fitPopup() {}, openPopup() {}, renderPopup() {}, togglePopup() {} },
      "ui/select.js": { setSelectOptions() {} },
      "core/actions.js": { mutate: async () => {}, reloadThread: async () => {}, selectThread: async () => {} },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: () => null,
        readMainSessionState: () => ({ selectedId: null, thread: null }),
      },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": { api: (...args) => hooks.api(...args), promoteReadPriority() {} },
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5 } },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject() {} },
      "features/conversation/selection-state.js": { selectionController: { isCurrent: () => true } },
      "features/conversation/selection.js": { startNewChat() {} },
      "features/messages/user-content.js": { markVisibleThreadRead: async () => {} },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("agy-"),
        anyBackendConnected: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => false,
        privateInputScope: () => "dev-1",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic() {},
      },
      "features/session/instances.js": { enabledInstanceIds: () => ["codex:local", "claude:local", "antigravity:local"] },
      "features/session/open-in.js": { applicationIcon: () => ({}), projectOpenInExplorer: () => null, threadOpenInMenu: () => [] },
      "features/session/related-state.js": { relatedSessionView: null, syncSideThreadUnread() {} },
      "features/session/thread-cache.js": { cacheDisplayData() {}, sidebarSnapshot: v => v },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: false, settings: { sidebar: {} } } },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu() {},
        changeSidebar: async () => {},
        filterSideThreadSidebar() {},
        hasPendingRecentPrioritySort: () => false,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow() {},
        renameSidebarThread: async () => {},
        restoreSidebarPreferences() {},
        rowMenu: () => ({}),
        setLazyRowMenuOptions() {},
        setRecentPrioritySort: async () => {},
        sidebarBusy: false,
        sidebarFilters: {},
        toggleRecentPinnedVisible: async () => {},
      },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar() {},
        threadDeletionChecks: new Set(),
        threadDeletionKey: id => id,
        threadDeletions: new Map(),
      },
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter() {}, sessionTypeVisible: () => true },
      "features/sidebar/selected-thread-reconcile.js": { createSelectedThreadReconciler: () => () => {} },
      "features/sidebar/thread-deletion.js": {
        checkThreadDeletion: async () => {},
        deleteSidebarThread: async () => {},
        threadDeletionConflict: () => false,
      },
      "session-id-copy.js": { copySessionId: async () => {}, formatSessionIdForCopy: id => id },
    },
    async loader => {
      const [stateMod, listStateMod, listMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/sidebar/list-state.js"),
        loader.importModule("features/sidebar/list.js"),
      ]);
      stateMod.setSession({ device: { id: "dev-1" } });
      stateMod.setPageLeaving(false);
      stateMod.setSidebar({
        recent: [
          { id: "t1", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
          { id: "t2", hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } },
        ],
        pinnedThreads: [],
        projects: [],
        unreadSideThreads: [],
        recentPriorityIds: ["t1", "t2"],
        recentPriorityClearableIds: ["t1", "t2"],
        recentPriorityClearableComplete: true,
        priorityEpoch: "ep-1",
        priorityRevision: 9,
      });
      listStateMod.setSidebarVersion(1);
      listStateMod.setSidebarFilterDeviceId("dev-1");
      listStateMod.sidebarDeferredReadRefreshIds.add("t1");
      listStateMod.sidebarDeferredReadRefreshIds.add("t2");
      const { sidebarClearableRetryState, sidebarDeferredReadRefreshIds } = listStateMod;

      await listMod.loadSidebar(null, { fresh: true });
      assert.equal(apiCalls, 2, "首次撞车后应立即执行 1 次重试");
      assert.deepEqual(
        Array.from(stateMod.getSidebar().recentPriorityClearableIds),
        ["t1"],
        "不完整响应期间应保留同代次仍空闲的 t1 旧资格，并剔除已重入执行中的 t2",
      );
      assert.equal(stateMod.getSidebar().recentPriorityClearableComplete, false);
      assert.equal(sidebarClearableRetryState.attempts, 1, "立即重试仍不完整后应排程第 1 档 600ms 延迟重试");

      const flushMicrotasks = async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      };
      clock.advance(599);
      assert.equal(apiCalls, 2);
      clock.advance(1);
      await flushMicrotasks();
      assert.equal(apiCalls, 3, "满 600ms 后延迟退避重试应触发并拉回完整可清除名单");
      assert.equal(stateMod.getSidebar().recentPriorityClearableComplete, true);
      assert.deepEqual(Array.from(stateMod.getSidebar().recentPriorityClearableIds), ["t1", "t2"]);
      assert.equal(sidebarClearableRetryState.attempts, 0, "拿到完整名单后应归零重试计数");
      assert.equal(sidebarDeferredReadRefreshIds.size, 0, "拿到完整清除资格后应同步清理待补拉集合");

      // 2) 未核验状态（statusUnverified / requestsKnown=false / Codex sideThreadsComplete=false）不得误保留旧清除资格，
      //    且 3 档退避 [600, 1500, 3000]ms 耗尽后停止重试；后续外部新调用 loadSidebar 须重置计数重新获得自愈能力。
      stateMod.setSidebar({
        recent: [
          {
            id: "codex-ok",
            backend: "codex",
            hasUnreadTurn: false,
            status: { type: "idle" },
            priority: { attentionState: "idle", active: false },
          },
          {
            id: "codex-unverified",
            backend: "codex",
            hasUnreadTurn: false,
            status: { type: "idle" },
            priority: { attentionState: "idle", active: false },
          },
          {
            id: "codex-req-unknown",
            backend: "codex",
            hasUnreadTurn: false,
            status: { type: "idle" },
            priority: { attentionState: "idle", active: false },
          },
          {
            id: "claude-ok",
            backend: "claude",
            hasUnreadTurn: false,
            status: { type: "idle" },
            priority: { attentionState: "idle", active: false },
          },
        ],
        pinnedThreads: [],
        projects: [],
        unreadSideThreads: [],
        recentPriorityIds: ["codex-ok", "codex-unverified", "codex-req-unknown", "claude-ok"],
        recentPriorityClearableIds: ["codex-ok", "codex-unverified", "codex-req-unknown", "claude-ok"],
        recentPriorityClearableComplete: true,
        priorityEpoch: "ep-2",
        priorityRevision: 1,
      });
      let alwaysIncomplete = true;
      let rev = 2;
      hooks.api = async () => {
        apiCalls++;
        return {
          recent: [
            {
              id: "codex-ok",
              backend: "codex",
              hasUnreadTurn: false,
              status: { type: "idle" },
              priority: { attentionState: "idle", active: false },
            },
            {
              id: "codex-unverified",
              backend: "codex",
              statusUnverified: true,
              hasUnreadTurn: false,
              status: { type: "idle" },
              priority: { attentionState: "idle", active: false },
            },
            {
              id: "codex-req-unknown",
              backend: "codex",
              requestsKnown: false,
              hasUnreadTurn: false,
              status: { type: "idle" },
              priority: { attentionState: "idle", active: false },
            },
            {
              id: "claude-ok",
              backend: "claude",
              hasUnreadTurn: false,
              status: { type: "idle" },
              priority: { attentionState: "idle", active: false },
            },
          ],
          pinnedThreads: [],
          projects: [],
          unreadSideThreads: [],
          sideThreadsComplete: false,
          recentPriorityIds: ["codex-ok", "codex-unverified", "codex-req-unknown", "claude-ok"],
          recentPriorityClearableIds: alwaysIncomplete ? [] : ["codex-ok", "claude-ok"],
          recentPriorityClearableComplete: !alwaysIncomplete,
          priorityEpoch: "ep-2",
          priorityRevision: rev++,
        };
      };
      const baseCalls = apiCalls;
      await listMod.loadSidebar(null, { fresh: true });
      assert.equal(apiCalls, baseCalls + 2, "首次 + 立即单次重试共 2 次");
      assert.deepEqual(
        Array.from(stateMod.getSidebar().recentPriorityClearableIds),
        ["claude-ok"],
        "sideThreadsComplete=false 时仅保留不受 Codex 侧边影响的 claude-ok，排除 codex-ok、statusUnverified 与 requestsKnown=false",
      );
      assert.equal(sidebarClearableRetryState.attempts, 1);

      // 走完 600ms / 1500ms / 3000ms 三档退避并耗尽停止（每档含首读 + 立即单次重试 = 2 次请求）
      clock.advance(600);
      await flushMicrotasks();
      assert.equal(sidebarClearableRetryState.attempts, 2);
      clock.advance(1_500);
      await flushMicrotasks();
      assert.equal(sidebarClearableRetryState.attempts, 3);
      clock.advance(3_000);
      await flushMicrotasks();
      const exhaustedCalls = apiCalls;
      clock.advance(10_000);
      await flushMicrotasks();
      assert.equal(apiCalls, exhaustedCalls, "3 档退避耗尽后必须停止，不得无限循环请求");

      // 随后外部发起一次新 loadSidebar（先仍不完整 2 次，再在第 1 档 600ms 退避时恢复完整）
      let externalRound = 0;
      hooks.api = async () => {
        apiCalls++;
        externalRound++;
        const complete = externalRound >= 3;
        return {
          recent: [
            {
              id: "claude-ok",
              backend: "claude",
              hasUnreadTurn: false,
              status: { type: "idle" },
              priority: { attentionState: "idle", active: false },
            },
          ],
          pinnedThreads: [],
          projects: [],
          unreadSideThreads: [],
          recentPriorityIds: ["claude-ok"],
          recentPriorityClearableIds: complete ? ["claude-ok"] : [],
          recentPriorityClearableComplete: complete,
          priorityEpoch: "ep-2",
          priorityRevision: rev++,
        };
      };
      await listMod.loadSidebar(null, { fresh: true });
      assert.equal(sidebarClearableRetryState.attempts, 1, "外部新发起 loadSidebar 须重置已耗尽的退避计数并重新排程 600ms 自愈");
      clock.advance(600);
      await flushMicrotasks();
      assert.equal(stateMod.getSidebar().recentPriorityClearableComplete, true);
      assert.equal(sidebarClearableRetryState.attempts, 0);
    },
    {
      globals: {
        Date: clock.Date,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        document: { hidden: false },
      },
    },
  );
});

test("三端 Rust 后端 markRead 事件口径一致：主会话统一 reason=read，侧边会话统一 reason=sideRead 且推进修订号", async () => {
  const [codexCommands, codexSides, claudeCommands, agyDispatch] = await Promise.all([
    readFile(new URL("../crates/elves-harness/src/codex/commands.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/codex/sides.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/claude/commands.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/antigravity/turn_dispatch.rs", import.meta.url), "utf8"),
  ]);
  assert.equal(codexCommands.includes('"priorityRead"'), false, "Codex 主会话 markRead 不得继续发 priorityRead 绕过前端 5 秒防重复刷新");
  assert.match(codexCommands, /"method":"remote\/sidebarChanged","params":\{"threadId":id,"reason":"read"\}/);
  assert.match(
    codexCommands,
    /"method":"remote\/sidebarChanged","params":\{"threadId":parent,"reason":"sideRead"\}/,
    "Codex 持久侧边 markRead 必须与临时侧边、Antigravity 侧边一致向父会话广播 reason=sideRead",
  );
  assert.match(
    codexSides,
    /projection\.priority_runtime_changed\(\);/,
    "Codex 临时侧边 markRead 清除未读后须推进 priority_runtime_changed 防止并发读取漏算清除资格",
  );
  assert.match(
    claudeCommands,
    /change_if_changed[\s\S]*if !c\.unread \{[\s\S]*return Ok\(\(\(\), false\)\);/,
    "Claude markRead 须在写锁内二次复核未读态实现并发幂等短路",
  );
  assert.match(claudeCommands, /"reason":\s*if action == "markRead" \{ "read" \} else \{ "metadata" \}/);
  assert.match(agyDispatch, /"params":\s*\{\s*"threadId":\s*parent_id,\s*"reason":\s*"sideRead"\s*\}/);
  assert.match(agyDispatch, /"reason":\s*if action == "markRead" \{ "read" \} else \{ "metadata" \}/);
});
