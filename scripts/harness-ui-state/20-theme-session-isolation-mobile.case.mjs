import test from "node:test";
import assert from "node:assert/strict";
import { emptyDraft } from "./composer-fixture.mjs";
import { moduleLoader, mockModules } from "./modules.mjs";
import {
  noop,
  asyncNoop,
  createFakeClock,
  createFakeTimers,
  diagnosticsFixture,
  cleanupStack,
  deferred,
  nextTick as settle,
  createMemoryStorage,
} from "./fixtures.mjs";
import { TestElement } from "./element.mjs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import "../harness-esm-loader.mjs";
import { boundaryLoader } from "./module-fixture.mjs";

const ELVES_WEB_ROOT = resolve(import.meta.dirname, "../../apps/elves/web");
const registerCleanup = cleanupStack({ async: true });

const loadBoundary = boundaryLoader();

function createHarnessModuleLoader({ mocks, globals, assetRoot } = {}) {
  const trackedTimeouts = new Set();
  const trackedIntervals = new Set();
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const nativeSetInterval = globalThis.setInterval;
  const nativeClearInterval = globalThis.clearInterval;
  const mergedGlobals = { ...(globals || {}) };
  if (!Object.hasOwn(mergedGlobals, "setTimeout")) {
    mergedGlobals.setTimeout = (fn, delay, ...args) => {
      const id = nativeSetTimeout(
        (...cbArgs) => {
          trackedTimeouts.delete(id);
          return fn(...cbArgs);
        },
        delay,
        ...args,
      );
      trackedTimeouts.add(id);
      return id;
    };
  }
  if (!Object.hasOwn(mergedGlobals, "clearTimeout")) {
    mergedGlobals.clearTimeout = id => {
      trackedTimeouts.delete(id);
      return nativeClearTimeout(id);
    };
  }
  if (!Object.hasOwn(mergedGlobals, "setInterval")) {
    mergedGlobals.setInterval = (fn, delay, ...args) => {
      const id = nativeSetInterval(fn, delay, ...args);
      trackedIntervals.add(id);
      return id;
    };
  }
  if (!Object.hasOwn(mergedGlobals, "clearInterval")) {
    mergedGlobals.clearInterval = id => {
      trackedIntervals.delete(id);
      return nativeClearInterval(id);
    };
  }
  const loader = loadBoundary({ mocks, globals: mergedGlobals, assetRoot });
  const wrapped = {
    ...loader,
    dispose() {
      for (const id of trackedTimeouts) nativeClearTimeout(id);
      trackedTimeouts.clear();
      for (const id of trackedIntervals) nativeClearInterval(id);
      trackedIntervals.clear();
      loader.dispose();
    },
  };
  registerCleanup(() => wrapped.dispose());
  return wrapped;
}
const openModules = moduleLoader(createHarnessModuleLoader);

class FakeNode extends TestElement {
  constructor(tag = "div", className = "", text = "", ownerDoc = null) {
    super(tag, className, text);
    Object.assign(this, {
      _ownerDoc: ownerDoc,
      dataset: {},
      hidden: false,
      disabled: false,
      inert: false,
      checked: false,
      open: false,
      value: "",
      title: "",
      placeholder: "",
      id: "",
      type: "",
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      offsetWidth: 240,
      clientWidth: 240,
      selectionStart: 0,
      selectionEnd: 0,
    });
  }
  get ownerDocument() {
    return this._ownerDoc || globalThis.document || null;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "id") this.id = String(v);
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }
  dispatchEvent(event) {
    const ev = typeof event === "string" ? { type: event, target: this } : event;
    for (const fn of [...(this.listeners.get(ev?.type) || [])]) fn.call(this, ev);
    return true;
  }
  dispatch(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn.call(this, event);
  }
  focus() {
    const doc = this.ownerDocument;
    if (doc) doc.activeElement = this;
    this.onfocus?.();
  }
  blur() {
    this.onblur?.();
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  scrollIntoView() {}
  hasPointerCapture() {
    return false;
  }
  releasePointerCapture() {}
  click() {
    if (this.disabled) return;
    const ev = { target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop };
    this.onclick?.(ev);
    for (const fn of [...(this.listeners.get("click") || [])]) fn.call(this, ev);
  }
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 300, bottom: 136, width: 200, height: 36 };
  }
  _matchesSimple(part) {
    let rest = String(part || "").trim();
    if (!rest) return false;
    if (rest.includes(":not(:disabled)")) {
      if (this.disabled) return false;
      rest = rest.replace(/:not\(:disabled\)/g, "");
    }
    const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:=["']?([^\]"']*)["']?)?\]/g)];
    for (const [, attr, expected] of attrMatches) {
      if (attr === "hidden" && expected === undefined) {
        if (!this.hidden && !this.hasAttribute("hidden")) return false;
      } else if (attr === "inert" && expected === undefined) {
        if (!this.inert && !this.hasAttribute("inert")) return false;
      } else if (expected === undefined) {
        if (!this.hasAttribute(attr)) return false;
      } else if (String(this.getAttribute(attr) ?? "") !== expected) {
        return false;
      }
    }
    rest = rest.replace(/\[[^\]]+\]/g, "");
    const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch && this.id !== idMatch[1]) return false;
    rest = rest.replace(/#[A-Za-z0-9_-]+/g, "");
    const tagMatch = rest.match(/^([A-Za-z][A-Za-z0-9-]*)/);
    if (tagMatch && this.tag !== tagMatch[1].toLowerCase()) return false;
    const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
    for (const m of clsMatches) {
      if (!this.classList.contains(m[1])) return false;
    }
    return true;
  }
  _matchesSelector(selector) {
    return String(selector || "")
      .split(",")
      .some(group => {
        const parts = group.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0) return false;
        if (!this._matchesSimple(parts[parts.length - 1])) return false;
        let parent = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
          while (parent && (!parent._matchesSimple || !parent._matchesSimple(parts[i]))) {
            parent = parent.parentElement;
          }
          if (!parent) return false;
          parent = parent.parentElement;
        }
        return true;
      });
  }
  matches(selector) {
    return this._matchesSelector(selector);
  }
}

function makeEl(tag = "div", className = "", text = "", ownerDoc = null) {
  return new FakeNode(tag, className, text, ownerDoc);
}

function makeBtn(text = "", label = "", onclick = noop, className = "", ownerDoc = null) {
  const node = makeEl("button", className, text, ownerDoc);
  node.type = "button";
  if (label) node.setAttribute("aria-label", label);
  if (typeof onclick === "function") node.onclick = onclick;
  return node;
}

function createBaseDomGlobals(overrides = {}) {
  const body = makeEl("body");
  const documentElement = makeEl("html");
  documentElement.append(body);
  documentElement.setConnected(true);
  const doc = {
    hidden: false,
    visibilityState: "visible",
    readyState: "complete",
    body,
    documentElement,
    activeElement: null,
    createElement: tag => makeEl(tag, "", "", doc),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    getElementById: id => body.querySelector(`#${id}`),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: noop,
    removeEventListener: noop,
    ...(overrides.document || {}),
  };
  body._ownerDoc = doc;
  documentElement._ownerDoc = doc;
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    requestAnimationFrame: fn => {
      fn();
      return 1;
    },
    cancelAnimationFrame: noop,
    ...(overrides.window || {}),
  };
  const loc = {
    origin: "http://127.0.0.1:45222",
    href: "http://127.0.0.1:45222/",
    pathname: "/",
    search: "",
    hash: "",
    ...(overrides.location || {}),
  };
  return {
    document: doc,
    window: win,
    location: loc,
    navigator: { onLine: true, ...(overrides.navigator || {}) },
    sessionStorage: overrides.sessionStorage || createMemoryStorage(),
    localStorage: overrides.localStorage || createMemoryStorage(),
    matchMedia: overrides.matchMedia || win.matchMedia,
    requestAnimationFrame: overrides.requestAnimationFrame || win.requestAnimationFrame,
    cancelAnimationFrame: overrides.cancelAnimationFrame || win.cancelAnimationFrame,
    ResizeObserver:
      overrides.ResizeObserver ||
      class {
        observe() {}
        disconnect() {}
      },
    EventSource: overrides.EventSource || { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
    ...(overrides.extra || {}),
  };
}

function connectionDiagnosticsHarness(options = {}) {
  const timers = createFakeTimers(({ callback, delay, interval }) => ({
    callback,
    delay: Number(delay) || 0,
    interval,
  }));
  return diagnosticsFixture(createHarnessModuleLoader, createFakeClock(1000), timers, options);
}

function catalogSkillDomAndIcons() {
  return {
    dom: { element: () => ({ classList: { add: noop }, setAttribute: noop, innerHTML: "" }) },
    icons: { icon: () => ({ classList: { add: noop } }) },
  };
}

function antigravityCapOverrides(extra = {}) {
  return {
    privateInputScope: s => (s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null),
    syncAntigravityForkCapability: () => false,
    syncAntigravityGoalCapability: () => false,
    syncAntigravitySideCapability: () => false,
    ...extra,
  };
}

function shellDomIconMocks(getShellNode, doc) {
  return {
    dom: { $: getShellNode, element: (t, c, x) => makeEl(t, c, x, doc), button: makeBtn },
    icons: { icon: name => makeEl("span", `ui-icon icon-${name}`), productLogoSrc: () => "/logo.svg" },
  };
}

function createF5KeyDispatcher(getListeners) {
  return props => {
    let prevented = 0;
    let stopped = 0;
    const ev = {
      key: "F5",
      code: "F5",
      keyCode: 116,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      preventDefault() {
        prevented++;
      },
      stopImmediatePropagation() {
        stopped++;
      },
      ...props,
    };
    for (const fn of getListeners()) fn(ev);
    return { prevented, stopped };
  };
}

function createActiveQueueDrag(pane, threadId, ids, order) {
  return {
    pane,
    threadId,
    ids,
    order,
    active: true,
    row: makeEl("div"),
    queue: makeEl("div"),
    pointerId: 1,
    timer: null,
    frame: null,
    move() {},
    up() {},
    cancel() {},
  };
}

function initCodexCoreAndCreationState(coreState, creationState, sessionObj) {
  coreState.setSession(sessionObj);
  coreState.setConnected(true);
  coreState.setBusy(false);
  coreState.setStopping(false);
  creationState.assignCreationBackend("codex");
  creationState.setCreationInstanceId("codex:local");
  creationState.setCreationProject("");
}

function codexMainSessionReader() {
  return {
    readMainSessionState: () => ({
      selectedId: "codex-main",
      creating: false,
      thread: { id: "codex-main", backend: "codex" },
    }),
  };
}

function recordingMutate(list) {
  return {
    mutate: async (action, payload) => {
      list.push({ action, payload });
      return { ok: true };
    },
  };
}

// ---- 测试用例（共 17 项，标题与顺序与 HEAD 100% 逐字一致） ----

async function verifyCatalogKernelPrimitivesAndSlashStateMachine() {
  const { awaitCatalogReplacement, createCatalogBackoff, createSingleFlightTracker, createTimestampedMemoryCache } = await import(
    "../../assets/harness/features/composer/catalog-resource.js"
  );
  const { deriveSlashMenuViewState, resolveSessionSkillList } = await import("../../assets/harness/features/composer/composer-rules.js");

  // 1) A3: createTimestampedMemoryCache 单调防回滚、驱逐代数与 LRU 淘汰
  const store = new Map();
  const evicted = [];
  const cache = createTimestampedMemoryCache({ store, maxEntries: 2 });
  cache.put("k1", { loadedAt: 200, val: "fresh" });
  const kept = cache.put("k1", { loadedAt: 100, val: "stale" });
  assert.equal(kept.val, "fresh", "非强写时旧 loadedAt 绝不得覆盖更新鲜的内存条目");
  assert.equal(cache.peek("k1").val, "fresh");
  let releaseSlow;
  const slowRead = cache.readThroughDisk(
    "k2",
    () =>
      new Promise(r => {
        releaseSlow = r;
      }),
    { validator: v => Boolean(v?.loadedAt) },
  );
  cache.evict("k2");
  releaseSlow({ loadedAt: 500, val: "ghost-after-evict" });
  assert.equal(await slowRead, null, "读盘在途期间触发 evict 后，迟到磁盘数据不得写回内存");
  cache.put("k2", { loadedAt: 300, val: "v2" }, { onEvict: k => evicted.push(k) });
  cache.put("k3", { loadedAt: 400, val: "v3" }, { onEvict: k => evicted.push(k) });
  assert.deepEqual(evicted, ["k1"], "超出 maxEntries 时按 LRU 淘汰最旧条目并回调 onEvict");

  // 2) A3: createCatalogBackoff 多键同步指数退避与清零
  const backoff = createCatalogBackoff({ baseMs: 1000, maxMs: 5000 });
  const r1 = backoff.recordFailure(["context:t1", "cwd:/repo"], 10_000);
  assert.equal(r1.failures, 1);
  assert.equal(r1.retryAt, 11_000);
  assert.equal(backoff.canAutoRetry("cwd:/repo", 10_500), false);
  const r2 = backoff.recordFailure("cwd:/repo", 11_000);
  assert.equal(r2.failures, 2);
  assert.equal(r2.retryAt, 13_000);
  backoff.clear(["context:t1", "cwd:/repo"]);
  assert.equal(backoff.canAutoRetry("cwd:/repo", 11_000), true);

  // 3) A3: createSingleFlightTracker 查盘期间 P3→P2 提权、多消费者保护与替换链跟随
  const promoted = [];
  const flight = createSingleFlightTracker({
    promotePriority: (req, prio) => {
      req.resourcePriority = prio;
      promoted.push(prio);
    },
  });
  const releaseHydrate = flight.beginHydrating("k-hyd");
  assert.equal(flight.isPending("k-hyd"), true);
  assert.equal(flight.promote("k-hyd", "foreground"), true, "查盘期间提权须记录 pendingPromotion");
  releaseHydrate();
  assert.equal(flight.resolveEffectiveBackground("k-hyd", { background: true }), false, "查盘期间已提权的请求转入网络阶段时必须以 foreground 发起");

  const c1 = new AbortController();
  const d1 = deferred();
  const req1 = d1.promise;
  flight.register("k-chain", req1, { controller: c1, background: true, paneScope: false });
  flight.attachConsumer(req1, { paneScope: true, foreground: true });
  assert.deepEqual(promoted, ["foreground"]);
  assert.equal(req1.paneScope, true);
  flight.abortStaleMainRequests(["k-other"]);
  assert.equal(c1.signal.aborted, false, "已挂载侧边消费者的请求受 paneScope 保护不被主面板切换误杀");

  const c2 = new AbortController();
  const d2 = deferred();
  const req2 = d2.promise;
  c1.abort();
  flight.settle("k-chain", req1);
  flight.register("k-chain", req2, { controller: c2, force: true, background: true, replacedRequest: req1 });
  assert.equal(req2.paneScope, true, "替换请求须自动继承旧请求的 paneScope");
  assert.equal(req2.resourcePriority, "foreground", "替换请求须自动继承旧请求的前台优先级");
  d1.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  d2.resolve({ ok: true, tag: "v2" });
  const followed = await awaitCatalogReplacement(req1);
  assert.deepEqual(followed, { ok: true, tag: "v2" });

  // 4) A1: resolveSessionSkillList 以 skillCatalogs 为单一真相源（即使旧 skillChoices 镜像陈旧也不得遮挡最新目录）
  const catalogs = new Map();
  catalogs.set("cwd:/repo", {
    backend: "codex",
    globalPaths: ["C:/g/keep.md"],
    data: [{ name: "latest-repo-skill", path: "/repo/latest.md" }],
  });
  const resolved = resolveSessionSkillList("thread:t1", {
    skillScope: "thread:t1",
    skillChoices: [{ name: "stale-mirror-skill", path: "/stale.md" }],
    skillCatalogs: catalogs,
    globalSkillChoices: [
      { name: "keep-global", path: "C:/g/keep.md" },
      { name: "drop-global", path: "C:/g/drop.md" },
    ],
    skillScopeKey: () => "cwd:/repo",
  });
  assert.deepEqual(
    resolved.map(s => s.name),
    ["keep-global", "latest-repo-skill"],
    "共享 skillCatalogs 存在记录时须直接作为单一真相源，不被陈旧 skillChoices 镜像遮挡",
  );

  // 5) A2: deriveSlashMenuViewState 显式状态机跃迁验证
  const sErr = deriveSlashMenuViewState(
    { phase: "idle", queryKey: "", errorMessage: "" },
    {
      queryKey: "0:rev",
      hasEntries: false,
      hasSkills: false,
      catalogUsable: false,
      catalogPending: false,
      explicitError: "网络异常",
      reason: "interactive",
    },
  );
  assert.deepEqual(sErr, { phase: "error", queryKey: "0:rev", errorMessage: "网络异常" });
  const sPassiveKeep = deriveSlashMenuViewState(sErr, {
    queryKey: "0:rev",
    hasEntries: true,
    hasSkills: false,
    catalogUsable: false,
    catalogPending: false,
    explicitError: "",
    reason: "passive",
  });
  assert.deepEqual(sPassiveKeep, sErr, "同 queryKey 被动重绘且无新目录时保持错误态");
  const sRecovered = deriveSlashMenuViewState(sErr, {
    queryKey: "0:rev",
    hasEntries: true,
    hasSkills: true,
    catalogUsable: true,
    catalogPending: false,
    explicitError: "",
    reason: "passive",
  });
  assert.equal(sRecovered.phase, "ready", "目录恢复可用后被动通知自动退出错误态进入 ready");
  const sChangedQuery = deriveSlashMenuViewState(sErr, {
    queryKey: "0:revi",
    hasEntries: false,
    hasSkills: false,
    catalogUsable: false,
    catalogPending: true,
    explicitError: "",
    reason: "interactive",
  });
  assert.equal(sChangedQuery.phase, "loading", "查询变化且冷加载在途时进入 loading 阶段");
  const sSilentRefresh = deriveSlashMenuViewState(
    { phase: "idle", queryKey: "", errorMessage: "" },
    {
      queryKey: "0:rev",
      hasEntries: true,
      hasSkills: false,
      catalogUsable: true,
      catalogPending: true,
      explicitError: "",
      reason: "interactive",
    },
  );
  assert.equal(sSilentRefresh.phase, "ready", "有可用缓存且后台静默刷新时绝不进入 loading 阶段");
}

async function verifyCatalogR1AgyDiskAndUserContentIsolation(agySession, agyReadScope) {
  const { createSingleFlightTracker } = await import("../../assets/harness/features/composer/catalog-resource.js");
  // 6) R1 审查 P2-1/P2-2/P2-3 回归验证：
  // 6a) pendingPromotions 多键消费不短路、换授权清空、动态键漂移不漏提权
  const promoSet = new Set();
  const driftFlight = createSingleFlightTracker({ pendingPromotionsSet: promoSet });
  const relDrift = driftFlight.beginHydrating("context:thread:drift-1");
  assert.equal(driftFlight.isPending(["cwd:/repo", "context:thread:drift-1"]), true);
  assert.equal(driftFlight.promote(["cwd:/repo", "context:thread:drift-1"], "foreground"), true);
  assert.equal(promoSet.has("context:thread:drift-1"), true);
  promoSet.add("cwd:/repo");
  assert.equal(driftFlight.consumePromotedForeground(["context:thread:drift-1", "cwd:/repo"]), true);
  assert.equal(promoSet.size, 0, "多键消费必须清空全部等价键，不得因逻辑或短路留下残留");
  relDrift();

  // 6b) 冷启动/并发读盘命中缺 fork 的旧 AGY 磁盘缓存仍补发一次 fork 探测
  const agyDiskStore = new Map();
  const agyCalls = [];
  let releaseDiskAgy;
  const agyDiskKey = '["antigravity","antigravity:local","cwd:e:/agy-disk"]';
  agyDiskStore.set(`skills:${agyDiskKey}`, {
    cwd: "E:/agy-disk",
    loadedAt: Date.now(),
    epoch: "",
    backend: "antigravity",
    instanceId: "antigravity:local",
    globalPaths: [],
    nativeCapabilities: { goal: true },
    data: [
      {
        name: "disk-cmd",
        command: "disk-cmd",
        path: "antigravity-skill:disk-cmd",
        backend: "antigravity",
        scope: "native",
      },
    ],
  });
  const agyLoader = openModules(
    ["coreActions"],
    {
      ...catalogSkillDomAndIcons(),
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: null, thread: null, creating: true, selectionVersion: 1 }),
        getMainConversationPane: () => ({ state: { threadMissing: false, threadMissingChecking: false } }),
        getMainPaneRef: name => (name === "projectSelect" ? { value: "proj-agy-disk" } : null),
        getMainPaneComposer: () => ({ state: { selectedSkills: [] } }),
      },
      stores: {
        readCache: {
          async get(_o, kind, id) {
            if (kind === "skills" && id === agyDiskKey)
              return await new Promise(r => {
                releaseDiskAgy = () => r(agyDiskStore.get(`${kind}:${id}`));
              });
            return null;
          },
          async put(_o, kind, id, val) {
            agyDiskStore.set(`${kind}:${id}`, val);
            return true;
          },
        },
      },
      util: { randomId: () => "ep-agy" },
      api: {
        api: async (_p, payload, _id, _sig, opts) => {
          agyCalls.push({ payload: { ...payload }, opts: opts || null });
          return {
            ok: true,
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd: "E:/agy-disk",
            data: [
              {
                name: "disk-cmd",
                command: "disk-cmd",
                path: "antigravity-skill:disk-cmd",
                backend: "antigravity",
                scope: "native",
              },
            ],
            nativeCapabilities: { goal: true, fork: true },
          };
        },
      },
      modelCatalog: { modelContextKey: () => "antigravity:local" },
      capabilities: antigravityCapOverrides({ activeBackend: () => "antigravity", isAntigravity: () => true }),
      instances: { activeInstanceId: () => "antigravity:local" },
      threadCache: {
        readScope: agyReadScope,
        cacheDisplayData: (kind, id, val) => {
          agyDiskStore.set(`${kind}:${id}`, val);
        },
      },
    },
    { document: { hidden: false }, navigator: { onLine: true }, setTimeout: () => 1, clearTimeout: noop },
  );
  const agyCoreState = await agyLoader.importModule("core/state.js");
  const agyCreationState = await agyLoader.importModule("features/composer/creation-state.js");
  const agySkills = await agyLoader.importModule("features/composer/skills.js");
  agyCoreState.setConnected(true);
  agyCoreState.setPageLeaving(false);
  agyCoreState.setSession(agySession);
  agyCoreState.setSidebar({
    recent: [],
    pinnedThreads: [],
    projects: [{ id: "proj-agy-disk", roots: ["E:/agy-disk"], threads: [] }],
  });
  agyCreationState.setCreationProject("proj-agy-disk");
  agyCreationState.assignCreationBackend("antigravity");
  agyCreationState.setCreationInstanceId("antigravity:local");

  // 模拟 syncBackendSkills 先发起读盘，期间 ensureAntigravityCommandCatalog 并发到来
  agySkills.syncBackendSkills({ syncFromComposer: true });
  await settle();
  agySkills.ensureAntigravityCommandCatalog({ interactive: true });
  releaseDiskAgy();
  await new Promise(r => setImmediate(() => setImmediate(r)));
  await settle();
  assert.equal(agyCalls.length, 1, "并发读盘命中缺 fork 的旧磁盘缓存后必须自动补发一次 fork 探测");
  assert.equal(agyCalls[0].payload.forceReload, true);
  assert.equal(agyCalls[0].opts, null, "interactive:true 合并到读盘在途后补探须以前台优先级发出");
  agyLoader.dispose();

  // 6c) userMessageSkillOptions 运行时行为验证：Claude/Antigravity 无 threadId 时直接返回 {}（不构造 thread:null 回退读 Codex 全局目录），
  //     有 threadId 时仅从各自隔离作用域读取（globalSkillChoices 置空，绝不混入 Codex 全局 Skill）。
  {
    const claudeScope = "claude:claude:local:thread:t-cl";
    const agyScope = "antigravity:antigravity:local:thread:t-agy";
    const catalogMap = new Map([
      [claudeScope, { data: [{ name: "cl-only", command: "cl-only", backend: "claude", path: "claude-skill:cl-only" }] }],
      [
        agyScope,
        {
          data: [{ name: "agy-only", command: "agy-only", backend: "antigravity", path: "antigravity-skill:agy-only" }],
        },
      ],
      ["thread:null", { data: [{ name: "bad-null", command: "bad-null", backend: "claude", path: "claude-skill:bad-null" }] }],
    ]);
    const ucIsoLoader = openModules(
      ["dom", "skills", "model", "capabilities", "relatedState", "related", "threadCache", "listState"],
      {
        paneRegistry: { readMainSessionState: () => ({ selectedId: "", creating: false, thread: null }) },
        skillCatalog: {
          globalSkillChoices: [
            { name: "codex-global", command: "codex-global", backend: "codex", path: "E:/codex/SKILL.md" },
            { name: "leak-claude", command: "leak-claude", backend: "claude", path: "claude-skill:leak-claude" },
          ],
          skillCatalogs: catalogMap,
        },
        skillContext: {
          resolveSkillTargetContext: ({ threadId, backend, instanceId }) =>
            threadId ? { scope: `${backend}:${instanceId || `${backend}:local`}:thread:${threadId}` } : null,
        },
      },
      createBaseDomGlobals(),
    );
    const ucMod = await ucIsoLoader.importModule("features/messages/user-content.js");
    const claudeMsg = { type: "userMessage", content: [{ type: "text", text: "/cl-only /leak-claude" }] };
    const agyMsg = { type: "userMessage", content: [{ type: "text", text: "/agy-only" }] };
    assert.deepEqual(
      ucMod.userMessageSkillOptions(claudeMsg, "", { backend: "claude", instanceId: "claude:local" }),
      {},
      "Claude 无 threadId 时必须直接返回 {}，不得构造 thread:null 或回退 Codex 全局目录",
    );
    assert.deepEqual(
      ucMod.userMessageSkillOptions(agyMsg, "", { backend: "antigravity", instanceId: "antigravity:local" }),
      {},
      "Antigravity 无 threadId 时必须直接返回 {}",
    );
    const clOpts = ucMod.userMessageSkillOptions(claudeMsg, "t-cl", { backend: "claude", instanceId: "claude:local" });
    assert.deepEqual(
      (clOpts.slashSkills || []).map(s => s.command),
      ["cl-only"],
      "Claude 历史消息仅从自身隔离作用域读取，绝不混入 globalSkillChoices",
    );
    const agyOpts = ucMod.userMessageSkillOptions(agyMsg, "t-agy", {
      backend: "antigravity",
      instanceId: "antigravity:local",
    });
    assert.deepEqual(
      (agyOpts.slashSkills || []).map(s => s.command),
      ["agy-only"],
      "Antigravity 历史消息仅从自身隔离作用域读取",
    );
    ucIsoLoader.dispose();
  }
}

async function verifyCatalogR2R3RefreshLoopAndSidePaneSync(agySession, agyReadScope) {
  // 7) R2 审查 P1-1/P1-2 回归验证：
  // 7a) 活跃实例被禁用时，scheduleCatalogRefresh 不得调度 0ms 定时器造成无限死循环
  let scheduledTimers = 0;
  let disabledInst = true;
  let curActiveInstanceId = () => "codex:local";
  let curSessionInstanceEnabled = () => !disabledInst;
  let curMainSessionState = () => ({
    selectedId: "codex-dis-1",
    thread: { id: "codex-dis-1", cwd: "E:/repo-dis" },
    creating: false,
    selectionVersion: 1,
  });
  let curApi = async () => ({ ok: true, data: [] });

  const loopLoader = openModules(
    ["coreActions", "historyState"],
    {
      ...catalogSkillDomAndIcons(),
      paneRegistry: {
        readMainSessionState: () => curMainSessionState(),
        getMainConversationPane: () => ({ state: { threadMissing: false, threadMissingChecking: false } }),
        getMainPaneComposer: () => ({ state: { selectedSkills: [] } }),
      },
      stores: {
        readCache: {
          async get() {
            return null;
          },
          async put() {
            return true;
          },
          async remove() {},
          async clear() {},
        },
      },
      util: { randomId: () => "ep-loop" },
      api: { api: (...args) => curApi(...args) },
      modelCatalog: { modelContextKey: () => "codex" },
      capabilities: antigravityCapOverrides({ backendConnected: () => loopCoreState.getConnected() }),
      instances: {
        activeInstanceId: (...args) => curActiveInstanceId(...args),
        sessionInstanceEnabled: (...args) => curSessionInstanceEnabled(...args),
      },
      relatedState: { normalizeRelatedView: () => null },
    },
    {
      document: { hidden: false },
      navigator: { onLine: true },
      setTimeout: () => {
        scheduledTimers += 1;
        return 1;
      },
      clearTimeout: noop,
    },
  );
  const loopCoreState = await loopLoader.importModule("core/state.js");
  const loopCreationState = await loopLoader.importModule("features/composer/creation-state.js");
  const loopOptionsState = await loopLoader.importModule("features/composer/options-state.js");
  const loopSkillCatalog = await loopLoader.importModule("features/composer/skill-catalog.js");
  const loopSkills = await loopLoader.importModule("features/composer/skills.js");
  const loopThreadCache = await loopLoader.importModule("features/session/thread-cache.js");

  loopCoreState.setConnected(true);
  loopCoreState.setPageLeaving(false);
  loopCoreState.setSession(agySession);
  loopCoreState.setSidebar({
    recent: [{ id: "codex-dis-1", backend: "codex", cwd: "E:/repo-dis" }],
    pinnedThreads: [],
    projects: [],
  });
  loopCreationState.setCreationProject("");
  loopOptionsState.setModelsLoadedAt(Date.now() - 120 * 60 * 1000);
  loopOptionsState.setModelsPromise(null);
  loopOptionsState.setModelsRetryAt(0);
  loopOptionsState.setModelsScope("codex");
  loopOptionsState.setModelDefaults({ model: "", reasoningEffort: "", fastModeAvailability: { available: null } });
  loopThreadCache.setReadScope(agyReadScope);

  loopSkillCatalog.setGlobalSkillsLoadedAt(Date.now() - 120 * 60 * 1000);
  loopSkills.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "活跃实例已禁用时，scheduleCatalogRefresh 不得调度 0ms 定时刷新避免死循环");
  disabledInst = false;
  loopSkills.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 1, "活跃实例启用时应正常调度目录刷新");

  // 7b) clearReadViews() 换授权时必须同步重置 skillChoices / skillScope / skillLoading / messageSkillLoadScope 与 pendingPromotions
  loopSkillCatalog.setSkillChoices([{ name: "auth-a-skill", path: "/a/SKILL.md" }]);
  loopSkillCatalog.setSkillScope("thread:codex-dis-1");
  loopSkillCatalog.setSkillLoading({ scope: "thread:codex-dis-1", promise: Promise.resolve(null) });
  loopSkillCatalog.setMessageSkillLoadScope("thread:codex-dis-1");
  loopSkillCatalog.skillCatalogPendingPromotions.add("cwd:e:/repo-dis");
  await loopThreadCache.clearReadViews();
  assert.deepEqual(Array.from(loopSkillCatalog.skillChoices), [], "clearReadViews 后必须清空主面板 skillChoices 镜像防跨授权串味");
  assert.equal(loopSkillCatalog.skillScope, "", "clearReadViews 后必须清空 skillScope");
  assert.equal(loopSkillCatalog.skillLoading, null, "clearReadViews 后必须清空 skillLoading 防旧 Promise 复用");
  assert.equal(loopSkillCatalog.messageSkillLoadScope, "", "clearReadViews 后必须清空 messageSkillLoadScope");
  assert.equal(loopSkillCatalog.skillCatalogPendingPromotions.size, 0, "clearReadViews 后必须清空 skillCatalogPendingPromotions");

  // 8) R3 审查 P1/P2 回归验证：
  // 8a) activeInstanceId() 为空串且 sessionInstanceEnabled("") 返回 false 时，scheduleCatalogRefresh 不得放行导致 0ms 死循环
  scheduledTimers = 0;
  curActiveInstanceId = () => "";
  curSessionInstanceEnabled = id => Boolean(id);
  loopSkills.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "activeInstanceId() 为空串时必须被实例启用守卫拦截，不得调度 0ms 死循环");
  // 断连态（connected === false）即使模型过期也不得调度刷新
  curActiveInstanceId = () => "codex:local";
  loopCoreState.setConnected(false);
  loopSkills.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "connected === false 时不得调度过期模型或 Skill 刷新");

  // 8b) 跨项目侧边面板异步加载目录必须递增 skillRenderVersion，且 conversation-pane.js 按 skillScopeKey 等价匹配触发重绘
  loopCoreState.setConnected(true);
  loopCoreState.setSidebar({
    recent: [
      { id: "codex-main-a", backend: "codex", cwd: "E:/repo-a" },
      { id: "codex-side-b", backend: "codex", cwd: "E:/repo-b" },
    ],
    pinnedThreads: [],
    projects: [],
  });
  curMainSessionState = () => ({
    selectedId: "codex-main-a",
    thread: { id: "codex-main-a", cwd: "E:/repo-a" },
    creating: false,
    selectionVersion: 1,
  });
  curApi = async () => ({
    ok: true,
    cwd: "E:/repo-b",
    data: [{ name: "side-skill", path: "E:/repo-b/.codex/skills/side-skill/SKILL.md", scope: "repo" }],
  });
  const verBeforeSide = loopSkillCatalog.skillRenderVersion;
  await loopSkills.loadPaneSkillChoices("thread:codex-side-b", { threadId: "codex-side-b" });
  const verAfterSide = loopSkillCatalog.skillRenderVersion;
  assert.ok(verAfterSide > verBeforeSide, "跨项目侧边面板加载目录后必须递增 skillRenderVersion 驱动历史消息重绘");

  // 运行时验证 conversation-pane.js handleSkillsUpdated 通过 skillScopeKey(scope) === skillScopeKey(`thread:${id}`) 触发消息重绘
  {
    const paneGlobals = createBaseDomGlobals();
    let scheduledFrames = 0;
    paneGlobals.requestAnimationFrame = () => {
      scheduledFrames += 1;
      return scheduledFrames;
    };
    paneGlobals.cancelAnimationFrame = noop;
    const paneSkillLoader = createHarnessModuleLoader({
      globals: paneGlobals,
      mocks: mockModules([], {
        skillCatalog: {
          skillScopeKey: value => (value === "alias:shared-cwd" || value === "thread:codex-side-b" ? "cwd:E:/repo-b" : String(value || "")),
        },
      }),
    });
    const paneMod = await paneSkillLoader.importModule("features/conversation/conversation-pane.js");
    const container = makeEl("div", "", "", paneGlobals.document);
    const sidePane = paneMod.createSessionPanel({
      container,
      mode: "subagent",
      threadId: "codex-side-b",
      initialTitle: "侧边 Skill 同步测试",
    });
    try {
      sidePane.setVisible(true);
      sidePane.state.turns.set("turn-1", {
        id: "turn-1",
        items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "$side-skill" }] }],
      });
      const beforeUnrelated = scheduledFrames;
      sidePane.handleSkillsUpdated("thread:unrelated-other");
      assert.equal(scheduledFrames, beforeUnrelated, "不匹配的 skillScopeKey 不得触发当前侧边面板消息重绘");
      sidePane.handleSkillsUpdated("alias:shared-cwd");
      assert.ok(scheduledFrames > beforeUnrelated, "同一规范化 skillScopeKey 更新后必须触发当前侧边面板消息重绘");
    } finally {
      sidePane.dispose({ sync: false });
      await settle();
      paneSkillLoader.dispose();
    }
  }
}

function catalogReadContext() {
  const agySession = { device: { id: "dev-agy-disk", createdAtMs: 1700000000000 }, readOnly: false };
  const agyReadScope = JSON.stringify([agySession.device.id, agySession.device.createdAtMs]);
  return { agySession, agyReadScope };
}

test("目录资源：上下文解析与斜杠菜单状态", verifyCatalogKernelPrimitivesAndSlashStateMachine);

test("目录资源：Antigravity 磁盘与用户内容隔离", async () => {
  const { agySession, agyReadScope } = catalogReadContext();
  await verifyCatalogR1AgyDiskAndUserContentIsolation(agySession, agyReadScope);
});

test("目录资源：避免循环刷新并同步侧边面板", async () => {
  const { agySession, agyReadScope } = catalogReadContext();
  await verifyCatalogR2R3RefreshLoopAndSidePaneSync(agySession, agyReadScope);
});

test("新建会话：切换实例后同步本机或 WSL 创建位置", async () => {
  const selector = { value: "codex:local", disabled: false, selectOptions: [] };
  const titleNode = { textContent: "" };
  const pathNode = { textContent: "" };
  let mainSelectedId = null;
  let mainCreating = true;
  let mainSelectionVersion = 1;

  const appearanceObj = {
    sessionInstances: {
      "codex:local": true,
      "claude:local": true,
      "claude:wsl:ubuntu": true,
      "antigravity:wsl:debian": true,
    },
  };

  const loader = openModules(
    [
      "notice",
      "popup",
      "coreActions",
      "markdown",
      "draftRestore",
      "promptEditor",
      "selectedSkills",
      "skillCatalog",
      "scheduledState",
      "scheduledMessage",
      "skills",
      "historyState",
      "receiptRegistry",
      "transcript",
      "goalState",
      "messageEdit",
      "userContent",
      "queue",
      "sentDisplay",
      "queueState",
      "render",
      "toolbar",
      "capabilities",
      "connectionState",
      "connection",
      "related",
      "shellState",
    ],
    {
      dom: {
        $: id => (id === "#new-chat-backend" ? selector : id === "#thread-title" ? titleNode : id === "#thread-path" ? pathNode : null),
      },
      select: {
        setSelectOptions: (node, options, value) => {
          node.value = value;
          node.selectOptions = options;
        },
        setSelectValue: (node, value) => {
          node.value = value;
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({
          selectedId: mainSelectedId,
          creating: mainCreating,
          selectionVersion: mainSelectionVersion,
        }),
        getMainConversationPane: () => ({
          rebind({ threadId, creating }) {
            mainSelectedId = threadId;
            mainCreating = creating === true;
          },
          bumpBinding() {
            mainSelectionVersion += 1;
          },
        }),
        getMainPaneRef: key => (key === "backendSelect" ? selector : null),
      },
      stores: { readCache: null, transcriptCache: null },
      util: { randomId: () => "sel-wsl-path" },
      theme: { appearance: appearanceObj },
      draftState: { deleteDraft: noop, inputDraftEmpty: () => true, storeDraft: noop },
      drafts: { snapshotDraft: () => ({ text: "", attachments: [], skills: [], goalMode: null }) },
      newChatSettings: { refreshNewChatBranch: asyncNoop },
      modelCatalog: {
        modelContextKey: () => "codex:local",
        readModelCatalogForInstance: () => ({ models: [{ id: "m1" }], loadedAt: 1, catalogComplete: true }),
      },
      messages: { messagesWidthAnchor: { invalidate: noop } },
      transcriptCache: { rememberTranscript: noop },
      sessionNavigation: { setSuppressAutomaticNewChat: noop, syncNewChatHash: noop },
      relatedState: { setRelatedReturnTranscript: noop },
      threadCache: { selectedThreadProjectId: () => "" },
    },
    createBaseDomGlobals(),
  );

  const coreStateMod = await loader.importModule("core/state.js");
  const creationStateMod = await loader.importModule("features/composer/creation-state.js");
  const optionsStateMod = await loader.importModule("features/composer/options-state.js");
  const instancesMod = await loader.importModule("features/session/instances.js");
  const newChatMod = await loader.importModule("features/composer/new-chat.js");
  const selectionMod = await loader.importModule("features/conversation/selection.js");

  coreStateMod.setNativeConnectionVersion(1);
  coreStateMod.setSession({ readOnly: false, device: { id: "dev-1" } });
  coreStateMod.setConnected(true);
  creationStateMod.assignCreationBackend("codex");
  creationStateMod.setCreationInstanceId("codex:local");
  creationStateMod.setCreationProject("");
  optionsStateMod.setModelsLoadedAt(1);
  optionsStateMod.setModelsPromise(null);
  instancesMod.setSessionInstances([
    {
      id: "codex:local",
      backend: "codex",
      label: "Codex",
      environmentId: "local",
      distribution: "",
      ready: true,
      legacyDefault: true,
    },
    {
      id: "claude:local",
      backend: "claude",
      label: "Claude",
      environmentId: "local",
      distribution: "",
      ready: true,
      legacyDefault: false,
    },
    {
      id: "claude:wsl:ubuntu",
      backend: "claude",
      label: "Claude · Ubuntu",
      environmentId: "wsl:Ubuntu",
      distribution: "Ubuntu",
      ready: true,
      legacyDefault: true,
    },
    {
      id: "antigravity:wsl:debian",
      backend: "antigravity",
      label: "Antigravity · Debian",
      environmentId: "wsl:Debian",
      distribution: "Debian",
      ready: true,
      legacyDefault: false,
    },
  ]);

  // 1) creationLocationText 区分本机与各 WSL 发行版
  assert.equal(instancesMod.creationLocationText("codex:local"), "在本机创建会话");
  assert.equal(instancesMod.creationLocationText("claude:local"), "在本机创建会话");
  assert.equal(instancesMod.creationLocationText("claude:wsl:ubuntu"), "在 WSL（Ubuntu）创建会话");
  assert.equal(instancesMod.creationLocationText("antigravity:wsl:debian"), "在 WSL（Debian）创建会话");

  // 2) startNewChat 按当前实例初始化顶部副标题，setCreationBackend 切换时即时同步
  await selectionMod.startNewChat("", { focus: false });
  assert.equal(titleNode.textContent, "新建会话");
  assert.equal(pathNode.textContent, "在本机创建会话");

  newChatMod.setCreationBackend("claude:wsl:ubuntu");
  assert.equal(pathNode.textContent, "在 WSL（Ubuntu）创建会话");

  newChatMod.setCreationBackend("antigravity:wsl:debian");
  assert.equal(pathNode.textContent, "在 WSL（Debian）创建会话");

  newChatMod.setCreationBackend("claude:local");
  assert.equal(pathNode.textContent, "在本机创建会话");

  // 3) 若进入新建会话时已选 WSL 实例，startNewChat 直接显示对应 WSL 文案
  creationStateMod.setCreationInstanceId("claude:wsl:ubuntu");
  await selectionMod.startNewChat("", { focus: false });
  assert.equal(pathNode.textContent, "在 WSL（Ubuntu）创建会话");
  loader.dispose();
});

test("新建会话：目录未加载时按实例标识展示创建位置", async () => {
  // 4) 冷启动尚未加载 /api/settings/environments 时：有 session.claudeWslDistribution 显示发行版，未知发行版回退“在 WSL 创建会话”
  const fallbackLoader = openModules(
    ["dom", "notice", "capabilities", "threadCache"],
    {
      paneRegistry: { readMainSessionState: () => ({ selectedId: null, creating: true }) },
      theme: {
        appearance: {
          sessionInstances: {
            "codex:local": true,
            "claude:wsl:default": true,
            "antigravity:wsl:unknown": true,
            "antigravity:local": true,
          },
        },
      },
    },
    createBaseDomGlobals(),
  );
  const fbCoreState = await fallbackLoader.importModule("core/state.js");
  const fbInstances = await fallbackLoader.importModule("features/session/instances.js");
  fbCoreState.setNativeConnectionVersion(1);
  fbCoreState.setSession({ claudeInstanceId: "claude:wsl:default", claudeWslDistribution: "Ubuntu-24.04" });
  fbInstances.setSessionInstances([]);

  assert.equal(fbInstances.creationLocationText("codex:local"), "在本机创建会话");
  assert.equal(fbInstances.creationLocationText("antigravity:local"), "在本机创建会话");
  assert.equal(fbInstances.creationLocationText("claude:wsl:default"), "在 WSL（Ubuntu-24.04）创建会话");
  assert.equal(fbInstances.creationLocationText("antigravity:wsl:unknown"), "在 WSL 创建会话");
});

test("新建会话：实例目录补齐后更新顶栏路径", async () => {
  // 5) 运行时验证 shell.js onBeforeComposerUpdate 在新建会话态持续同步 #thread-path（覆盖异步加载实例目录补齐发行版名）
  {
    const shellGlobals = createBaseDomGlobals();
    const shellNodes = new Map();
    const getShellNode = sel => {
      if (!shellNodes.has(sel)) shellNodes.set(sel, makeEl("div", "", "", shellGlobals.document));
      return shellNodes.get(sel);
    };
    let capturedBeforeUpdate = null;
    let fakeMainPane = null;
    let currentLocationText = "在 WSL 创建会话";
    const SHELL_CAPTURED = Symbol("shell-before-update-captured");
    const shellLoader = openModules(
      ["select", "mainNavigation", "openIn", "modelCatalog", "skills", "composerPermissions", "receiptRegistry"],
      {
        ...shellDomIconMocks(getShellNode, shellGlobals.document),
        coreState: { app: makeEl("div", "", "", shellGlobals.document) },
        creationState: { creationInstanceId: "claude:wsl:default" },
        related: { stopRelatedSessionTimers: noop },
        instances: { creationLocationText: () => currentLocationText },
        theme: { appearance: { theme: "dark", sessionInstances: {} } },
        conversationPane: {
          createSessionPanel: opts => {
            capturedBeforeUpdate = opts.callbacks?.onBeforeComposerUpdate;
            fakeMainPane = {
              creating: true,
              threadId: "",
              setVisible() {
                throw SHELL_CAPTURED;
              },
            };
            return fakeMainPane;
          },
        },
      },
      shellGlobals,
    );
    const { shell } = await shellLoader.importModule("features/shell.js");
    try {
      shell();
    } catch (err) {
      if (err !== SHELL_CAPTURED) throw err;
    }
    assert.equal(typeof capturedBeforeUpdate, "function");
    capturedBeforeUpdate({ refs: {} });
    assert.equal(getShellNode("#thread-path").textContent, "在 WSL 创建会话");
    currentLocationText = "在 WSL（Ubuntu-24.04）创建会话";
    capturedBeforeUpdate({ refs: {} });
    assert.equal(getShellNode("#thread-path").textContent, "在 WSL（Ubuntu-24.04）创建会话");
    shellLoader.dispose();
  }
});

test("browserAppearance 传入 Android 内置浏览器时按背景色预乘合成 rgba 主题色", async () => {
  const vars = {
    "--bg": "#222222",
    "--text": "#d4d4d4",
    "--muted": "rgba(212, 212, 212, 0.675)",
    "--line": "rgba(212, 212, 212, 0.084)",
    "--side": "#1d1d1d",
    "--accent": "#0078d4",
  };
  const bridgeListeners = new Set();
  let lastBrowserOpenMessage = null;
  const loader = createHarnessModuleLoader({
    globals: {
      document: { body: {} },
      getComputedStyle: () => ({ fontSize: "14px", getPropertyValue: name => vars[name] || "" }),
      window: {},
      navigator: {},
      location: { origin: "https://example.test", href: "https://example.test/" },
      ElvesAndroid: {
        addEventListener(type, fn) {
          if (type === "message") bridgeListeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === "message") bridgeListeners.delete(fn);
        },
        postMessage(raw) {
          const msg = JSON.parse(raw);
          if (msg.type === "app-info") {
            queueMicrotask(() => {
              const payload = JSON.stringify({
                type: "app-info",
                versionName: "1.0.0",
                versionCode: 100,
                updateSupported: true,
                browserVersion: 1,
              });
              for (const fn of [...bridgeListeners]) fn({ data: payload });
            });
            return true;
          }
          if (msg.type === "browser-open") {
            lastBrowserOpenMessage = msg;
            queueMicrotask(() => {
              const payload = JSON.stringify({ type: "browser-open-result", requestId: msg.requestId, ok: true });
              for (const fn of [...bridgeListeners]) fn({ data: payload });
            });
            return true;
          }
          return true;
        },
      },
    },
  });
  const platformMod = await loader.importModule("platform.js");
  const readBrowserAppearance = async () => {
    lastBrowserOpenMessage = null;
    await platformMod.openAndroidBrowser("");
    return { colors: lastBrowserOpenMessage.colors, fontSize: lastBrowserOpenMessage.fontSize };
  };

  const dark = await readBrowserAppearance();
  assert.equal(dark.colors.background, "#222222");
  assert.equal(dark.colors.foreground, "#d4d4d4");
  assert.equal(dark.colors.muted, "#9a9a9a");
  assert.equal(dark.colors.line, "#313131");
  assert.equal(dark.colors.surface, "#1d1d1d");
  assert.equal(dark.colors.accent, "#0078d4");
  assert.equal(dark.fontSize, 14);
  Object.assign(vars, {
    "--bg": "#ffffff",
    "--text": "#1a1c1f",
    "--muted": "rgba(26, 28, 31, 0.621)",
    "--line": "rgba(26, 28, 31, 0.078)",
    "--side": "#f6f6f6",
  });
  const light = await readBrowserAppearance();
  assert.equal(light.colors.muted, "#717274");
  assert.equal(light.colors.line, "#ededee");

  // 扩展色值格式（#rgba / #rrggbbaa / transparent / 百分比 RGB / 科学计数法）与畸形色值降级
  Object.assign(vars, {
    "--bg": "#202020",
    "--text": "#fff8",
    "--muted": "#ffffff80",
    "--line": "rgb(100% 0% 0% / 50%)",
    "--side": "rgba(255, 255, 255, 5e-1)",
    "--accent": "rgba(., 0, 0, 0.5)",
  });
  const extended = await readBrowserAppearance();
  assert.equal(extended.colors.foreground, "#979797");
  assert.equal(extended.colors.muted, "#909090");
  assert.equal(extended.colors.line, "#901010");
  assert.equal(extended.colors.surface, "#909090");
  assert.equal(extended.colors.accent, "#4da3ff", "畸形色值 rgba(., 0, 0, 0.5) 应回退深色默认色");

  Object.assign(vars, { "--bg": "#222222", "--muted": "transparent" });
  const transparentCheck = await readBrowserAppearance();
  assert.equal(transparentCheck.colors.muted, "#222222");

  // 无底色预乘时半透明 --bg 不合法（browserHexColor("rgba(255, 255, 255, 0.5)", "") === ""），回退浅色默认底色 #ffffff
  Object.assign(vars, { "--bg": "rgba(255, 255, 255, 0.5)" });
  const translucentBg = await readBrowserAppearance();
  assert.equal(translucentBg.colors.background, "#ffffff");

  // 深色底色下 CSS 变量缺失或为不支持色域时，降级采用深色默认色而非浅色黑字
  Object.assign(vars, {
    "--bg": "#1e1e1e",
    "--text": "oklch(0.9 0 0)",
    "--muted": "rgba(., 0, 0, 0.5)",
    "--line": "",
    "--side": "",
    "--accent": "",
  });
  const darkFallback = await readBrowserAppearance();
  assert.equal(darkFallback.colors.background, "#1e1e1e");
  assert.equal(darkFallback.colors.foreground, "#e5e5e5");
  assert.equal(darkFallback.colors.muted, "#9a9a9a");
  assert.equal(darkFallback.colors.line, "#333333");
  assert.equal(darkFallback.colors.surface, "#242424");
  assert.equal(darkFallback.colors.accent, "#4da3ff");
});

test("定时任务项目菜单：独立工作区入口固定顶部且不计入搜索门槛", async () => {
  // 1) scheduledProjectOptions 与触发器契约（通过真实 mountScheduledTasksPage 打开任务编辑器触发 renderProjectOptions("p-missing")）
  const projects = [
    { id: "p-dup-1", name: "同名项目", roots: ["E:/repo/one"] },
    { id: "p-dup-2", name: "同名项目", roots: ["E:/repo/two"] },
    { id: "p-long", name: "超长项目名称用于验证菜单单行超出隐藏不要换行展示效果", roots: ["E:/repo/long"] },
    { id: "p-syn", name: "合成目录", roots: ["E:/tmp"], synthetic: true },
  ];
  const schGlobals = createBaseDomGlobals();
  const doc1 = schGlobals.document;
  const el1 = (tag, cls = "", text = "") => makeEl(tag, cls, text, doc1);
  const btn1 = (text, label, onclick, cls = "") => makeBtn(text, label, onclick, cls, doc1);
  const selectOptionsByNode = new Map();
  let capturedProjectSelect = null;

  const schLoader = openModules(
    ["dialog", "notice", "platform", "instanceCatalog", "threadCache"],
    {
      datetime: {
        createDateTimePicker: ({ id = "" } = {}) => {
          const n = el1("input");
          if (id) n.id = id;
          return n;
        },
        setDateTimeValue: (node, value) => {
          node.value = value;
        },
      },
      dom: { element: el1, button: btn1, $: (sel, r = doc1.body) => r?.querySelector?.(sel) ?? null },
      icons: { icon: name => el1("span", "ui-icon", name) },
      select: {
        selectControl: (id = "", label = "", options = [], value = "", className = "") => {
          const node = el1("button", className);
          if (id) node.id = id;
          if (label) node.setAttribute("aria-label", label);
          node.selectOptions = options;
          node.value = value;
          if (id === "scheduled-project") capturedProjectSelect = node;
          return node;
        },
        setSelectOptions: (node, options, value) => {
          node.selectOptions = options;
          node.value = value;
          selectOptionsByNode.set(node, options);
        },
        setSelectValue: (node, value) => {
          node.value = value;
        },
      },
      coreActions: { selectThread: noop },
      format: { formatDateTime: ts => String(ts || ""), formatDateTimeLocalInput: ts => String(ts || "") },
      mainNavigation: { isElvesClient: () => true, showConversationPage: () => true },
      instances: {
        availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
      },
      api: {
        api: async path => {
          if (path === "/api/read/scheduledTasks")
            return {
              ok: true,
              tasks: [
                {
                  id: "task-missing-proj",
                  name: "验证项目选项",
                  prompt: "hello",
                  enabled: true,
                  status: "active",
                  instanceId: "codex:local",
                  backend: "codex",
                  projectId: "p-missing",
                  schedule: { kind: "interval", everyMinutes: 60 },
                },
              ],
            };
          if (path === "/api/read/models") return { data: [] };
          return { ok: true };
        },
      },
    },
    schGlobals,
  );
  const schCoreState = await schLoader.importModule("core/state.js");
  schCoreState.setSidebar({ projects });
  const { mountScheduledTasksPage } = await schLoader.importModule("features/scheduled-tasks.js");
  const schRoot = el1("div");
  doc1.body.append(schRoot);
  const disposeSch = mountScheduledTasksPage(schRoot);
  registerCleanup(() => disposeSch());
  await settle();
  await settle();
  const editBtn = schRoot.querySelector('button[aria-label="编辑任务"]');
  assert.ok(editBtn, "应渲染任务编辑按钮以触发 scheduledProjectOptions");
  editBtn.click();
  await settle();
  assert.ok(capturedProjectSelect, "编辑器应挂载定时任务项目选择器");
  const options = selectOptionsByNode.get(capturedProjectSelect);
  assert.ok(Array.isArray(options) && options.length > 0);
  assert.equal(options[0].value, "");
  assert.equal(options[0].label, "不在项目中工作");
  assert.equal(options[0].icon, "close");
  assert.equal(options[0].header, true, "定时任务项目菜单须将“不在项目中工作”固定在顶部");
  assert.deepEqual(
    Array.from(options.slice(1), o => o.value),
    ["p-dup-1", "p-dup-2", "p-long", "p-missing"],
    "合成项目应过滤，已保存缺失项目仍保留兜底项",
  );
  assert.equal(options[1].description, "E:/repo/one");
  assert.equal(options[3].description, "");
  assert.equal(options[3].title, "超长项目名称用于验证菜单单行超出隐藏不要换行展示效果");
  assert.ok(
    options.slice(1).every(o => o.searchText === undefined && o.searchLabelOnly === true),
    "定时任务项目选项不得注入路径 searchText，且须仅按项目名搜索",
  );
  assert.equal(capturedProjectSelect.popupClassName, "project-picker-popup");
  assert.equal(capturedProjectSelect.popupWidth, 400);
  assert.equal(capturedProjectSelect.popupMaxHeight, 400);
  assert.equal(typeof capturedProjectSelect.selectFocusSearch, "function");
  assert.equal(
    options.some(o => o.label === "独立工作区（不绑定项目）"),
    false,
  );
  assert.notEqual(capturedProjectSelect.selectSearchPlaceholder, "搜索项目");
  disposeSch();
  schLoader.dispose();
});

test("项目菜单：按项目名过滤，回车选中首个命中项", async () => {
  // 2) ui/popup.js 运行时：header: true 固定在 .popup-options 之前、不计入 9 项搜索门槛、搜索后回车提交首个命中项目
  const doc = { activeElement: null, body: null, documentElement: { dataset: {} }, querySelector: () => null };
  const el = (tag, className, text) => makeEl(tag, className, text, doc);
  doc.body = el("body");
  doc.body.setConnected(true);
  const btn = (text, label, action, className) => makeBtn(text, label, action, className, doc);
  const committed = [];

  const popupLoader = openModules(
    [],
    {
      dom: { element: el, button: btn },
      icons: { icon: name => el("span", "ui-icon", name) },
      position: { menuHorizontalLeft: () => 100 },
    },
    { window: { innerWidth: 1280, innerHeight: 800 }, document: doc },
  );
  const popupMod = await popupLoader.importModule("ui/popup.js");
  popupMod.registerSelectCommitter((_trigger, value) => {
    committed.push(value);
    _trigger.value = value;
    return true;
  });

  // 8 个项目 + 1 个顶部固定项：业务候选为 8，不显示搜索框
  const trigger8 = el("button", "scheduled-select");
  doc.body.append(trigger8);
  trigger8.searchMode = "auto";
  trigger8.popupClassName = "project-picker-popup";
  trigger8.value = "";
  trigger8.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    ...Array.from({ length: 8 }, (_, i) => ({
      value: `p-${i}`,
      label: `Project-${i}`,
      title: `Project-${i}`,
      icon: "folder",
    })),
  ];
  popupMod.openPopup(trigger8);
  const popup8 = popupMod.activePopup;
  assert.equal(popup8.input, null, "顶部固定项不得计入自动搜索 9 项门槛");
  assert.equal(popup8.list.classList.contains("has-header"), true);
  assert.equal(popup8.list.children[0].classList.contains("popup-option-header"), true, "顶部固定项须位于滚动容器之前");
  assert.equal(popup8.list.children[1].classList.contains("popup-options"), true);
  assert.equal(popup8.list.children[0].dataset.value, "");
  assert.equal(popup8.list.children[0].getAttribute("aria-selected"), "true");
  popupMod.closePopup(false, { immediate: true });

  // 9 个项目 + 1 个顶部固定项：显示搜索框，搜索后顶部固定项仍保留，按 Enter 优先选中首个命中项目
  const trigger9 = el("button", "scheduled-select");
  doc.body.append(trigger9);
  trigger9.searchMode = "auto";
  trigger9.selectFocusSearch = () => true;
  trigger9.popupClassName = "project-picker-popup";
  trigger9.value = "p-0";
  trigger9.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    ...Array.from({ length: 9 }, (_, i) => ({
      value: `p-${i}`,
      label: `Project-${i}`,
      title: `Project-${i}`,
      icon: "folder",
    })),
  ];
  popupMod.openPopup(trigger9);
  const popup9 = popupMod.activePopup;
  const searchInput = popup9.input;
  assert.ok(searchInput, "9 个项目应自动显示搜索框");
  assert.equal(searchInput.placeholder, "搜索项目名称");
  assert.equal(doc.activeElement, searchInput, "PC 应自动聚焦搜索框");

  searchInput.value = "Project-7";
  searchInput.oninput({ isComposing: false });
  assert.equal(popup9.list.children[0].classList.contains("popup-option-header"), true, "搜索后“不在项目中工作”仍固定在顶部");
  assert.equal(popup9.list.children[1].querySelectorAll("button").length, 1);
  assert.equal(popup9.list.children[1].querySelector("button").dataset.value, "p-7");
  assert.equal(popup9.list.children[1].querySelector(".menu-item-name").title, "Project-7");

  popup9.node.onkeydown({
    target: searchInput,
    key: "Enter",
    isComposing: false,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(committed, ["p-7"], "搜索后在输入框直接回车应提交首个命中的项目而非顶部固定项");

  // 2.1) 仅按项目名搜索：不匹配 roots/cwd 及同名项目用于展示区分的路径 description
  popupMod.closePopup(false, { immediate: true });
  const triggerNameOnly = el("button", "scheduled-select");
  doc.body.append(triggerNameOnly);
  triggerNameOnly.searchMode = "on";
  triggerNameOnly.popupClassName = "project-picker-popup";
  triggerNameOnly.value = "";
  triggerNameOnly.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    { value: "p-zero", label: "ZeroOne", title: "ZeroOne", description: "", searchLabelOnly: true, icon: "folder" },
    {
      value: "p-dup-git",
      label: "sc_code",
      title: "sc_code",
      description: "E:\\code\\junes\\github\\sc_code",
      searchLabelOnly: true,
      icon: "folder",
    },
    {
      value: "p-dup-d",
      label: "sc_code",
      title: "sc_code",
      description: "D:\\code\\sc\\sc_code",
      searchLabelOnly: true,
      icon: "folder",
    },
    { value: "p-gitnest", label: "GitNest", title: "GitNest", description: "", searchLabelOnly: true, icon: "folder" },
  ];
  popupMod.openPopup(triggerNameOnly);
  const nameOnlyPopup = popupMod.activePopup;
  nameOnlyPopup.input.value = "git";
  nameOnlyPopup.input.oninput({ isComposing: false });
  assert.deepEqual(
    Array.from(nameOnlyPopup.list.children[1].querySelectorAll("button"), node => node.dataset.value),
    ["p-gitnest"],
    "搜索 git 时不得命中路径或同名项目 description 中含 github 的其他项目",
  );
  popupMod.closePopup(false, { immediate: true });
});

test("项目菜单：固定入口分隔线和单行省略", async () => {
  // 3) 样式契约：顶部固定分隔线 + 单行超出隐藏不换行
  const sheet = loadHarnessCss();
  for (const sel of [".ui-popup .popup-list.has-header", ".ui-popup .popup-list.has-footer"]) {
    assert.equal(sheet.hasDeclaration(sel, "display", "flex"), true);
    assert.equal(sheet.hasDeclaration(sel, "flex-direction", "column"), true);
    assert.equal(sheet.hasDeclaration(sel, "overflow", "hidden"), true);
  }
  assert.equal(sheet.hasDeclaration(".ui-popup .popup-option-header", "flex-shrink", "0"), true);
  assert.equal(sheet.hasDeclaration(".ui-popup .popup-option-footer", "flex-shrink", "0"), true);
  assert.equal(sheet.hasDeclaration(".project-picker-popup .popup-option-header", "margin-bottom", "4px"), true);
  assert.equal(sheet.hasDeclaration(".project-picker-popup .popup-option-header", "border-bottom", "1px solid var(--line)"), true);
  for (const sel of [".project-picker-popup .popup-option-label > .menu-item-name", ".project-picker-popup .popup-option-label > .menu-description"]) {
    assert.equal(sheet.hasDeclaration(sel, "display", "block"), true);
    assert.equal(sheet.hasDeclaration(sel, "min-width", "0"), true);
    assert.equal(sheet.hasDeclaration(sel, "overflow", "hidden"), true);
    assert.equal(sheet.hasDeclaration(sel, "text-overflow", "ellipsis"), true);
    assert.equal(sheet.hasDeclaration(sel, "white-space", "nowrap"), true);
  }
});

test("SharedWorker 启动无响应时不受 15s 轮询 resume-open 影响，10s 内自动降级到直连通道", async () => {
  let fallbacks = 0;
  const h = await connectionDiagnosticsHarness({
    extraGlobals: {
      SharedWorker: class {
        constructor() {
          this.port = { postMessage() {}, start() {}, close() {} };
        }
      },
    },
    extraMocks: mockModules([], {
      channels: {
        observeChannelConfiguration: () => () => {},
        setReadOverWsBridge: () => noop,
        createChannelEventStream: () => {
          fallbacks++;
          return { readyState: 1, close() {} };
        },
      },
    }),
  });
  const { createRemoteEventStream } = await h.loader.importModule("events-client.js");
  const stream = createRemoteEventStream();
  h.advance(5000);
  stream.noteNetworkChange({ reason: "resume-open", online: true });
  let watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
  assert.ok(watcher);
  h.timers.delete(watcher[0]);
  watcher[1].callback();
  assert.equal(stream.transport, "shared-worker", "5s 时尚未达到 10s 启动超时");

  h.advance(5000);
  stream.noteNetworkChange({ reason: "resume-open", online: true });
  watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
  assert.ok(watcher);
  h.timers.delete(watcher[0]);
  watcher[1].callback();
  assert.equal(fallbacks, 1, "达到 10s 启动超时后必须降级到直连 WebSocket");
  assert.equal(stream.transport, "fallback");
  assert.ok(h.logs.some(event => event.name === "worker.timeout" && event.fields.reason === "worker-timeout"));
  stream.close();
});

test("工作区与独立文件预览页统一禁用普通 F5 及其他 F5 组合，仅放行纯 Ctrl+F5", async () => {
  const desktopRsSrc = await readFile(new URL("../../apps/elves/src-tauri/src/desktop.rs", import.meta.url), "utf8");

  // 1) 工作区 global-input.js：在 window 捕获阶段测试各种 F5 组合
  const winCaptureListeners = new Map();
  const docListeners = new Map();
  const loader = openModules(
    ["datetime", "dom", "notice", "popup", "overlayCoordinator", "queue", "queueState", "capabilities", "relatedState", "related", "shellState"],
    { paneRegistry: { resolvePaneFromEvent: () => null } },
    {
      document: {
        documentElement: { dataset: { inputModality: "pointer" } },
        querySelector: () => null,
        addEventListener(type, fn, opts) {
          const key = `${type}:${opts === true || opts?.capture ? "capture" : "bubble"}`;
          if (!docListeners.has(key)) docListeners.set(key, []);
          docListeners.get(key).push(fn);
        },
        removeEventListener: noop,
      },
      window: {
        addEventListener(type, fn, opts) {
          const key = `${type}:${opts === true || opts?.capture ? "capture" : "bubble"}`;
          if (!winCaptureListeners.has(key)) winCaptureListeners.set(key, []);
          winCaptureListeners.get(key).push(fn);
        },
        removeEventListener: noop,
      },
    },
  );
  const globalInputMod = await loader.importModule("features/global-input.js");
  globalInputMod.installGlobalInputHandlers();

  const dispatchKey = createF5KeyDispatcher(() => winCaptureListeners.get("keydown:capture") || []);

  assert.equal(dispatchKey({}).prevented, 1, "裸 F5 必须被阻止");
  assert.equal(dispatchKey({ shiftKey: true }).prevented, 1, "Shift+F5 必须被阻止");
  assert.equal(dispatchKey({ altKey: true }).prevented, 1, "Alt+F5 必须被阻止");
  assert.equal(dispatchKey({ metaKey: true }).prevented, 1, "Meta+F5 必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true, shiftKey: true }).prevented, 1, "Ctrl+Shift+F5 必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true, altKey: true }).prevented, 1, "Ctrl+Alt+F5 必须被阻止");
  assert.equal(dispatchKey({ isComposing: true }).prevented, 1, "输入法组合态按裸 F5 也必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true }).prevented, 0, "纯 Ctrl+F5 必须放行");
  assert.equal(dispatchKey({ key: "r", code: "KeyR", keyCode: 82, ctrlKey: true }).prevented, 0, "其他快捷键不受影响");

  // 2) 独立文件预览页（真实加载 workspace-preview.js）与桌面端 WebView2 加速键同步覆盖同一规则
  {
    const pvWinListeners = new Map();
    const pvDoc = createBaseDomGlobals().document;
    const pvHost = makeEl("div", "", "", pvDoc);
    pvHost.id = "file-preview";
    pvDoc.body.append(pvHost);
    const pvLoader = openModules(
      ["platform", "imageZoom", "mediaMenu", "popup"],
      {
        channels: { requestRemote: async () => ({}) },
        attachments: { bindMediaPreviewDismiss: () => noop },
        button: { createButton: ({ label = "" }) => makeEl("button", "", label, pvDoc) },
        icons: { icon: name => makeEl("span", `ui-icon ${name}`, "", pvDoc) },
        textContextMenu: { installTextContextMenu: noop },
      },
      {
        document: pvDoc,
        location: {
          href: "http://127.0.0.1:45223/file-preview.html",
          origin: "http://127.0.0.1:45223",
          pathname: "/file-preview.html",
          search: "",
          hash: "",
        },
        localStorage: createMemoryStorage(),
        window: {
          addEventListener(type, fn, opts) {
            const key = `${type}:${opts === true || opts?.capture ? "capture" : "bubble"}`;
            if (!pvWinListeners.has(key)) pvWinListeners.set(key, []);
            pvWinListeners.get(key).push(fn);
          },
          removeEventListener: noop,
        },
      },
    );
    await pvLoader.importModule("workspace-preview.js");
    const pvCaptureKeydowns = pvWinListeners.get("keydown:capture") || [];
    assert.ok(pvCaptureKeydowns.length > 0, "workspace-preview.js 应在 window 捕获阶段注册 keydown 监听器");
    const dispatchPvKey = createF5KeyDispatcher(() => pvCaptureKeydowns);
    assert.equal(dispatchPvKey({}).prevented, 1, "预览页裸 F5 必须被阻止");
    assert.equal(dispatchPvKey({ shiftKey: true }).prevented, 1, "预览页 Shift+F5 必须被阻止");
    assert.equal(dispatchPvKey({ altKey: true }).prevented, 1, "预览页 Alt+F5 必须被阻止");
    assert.equal(dispatchPvKey({ metaKey: true }).prevented, 1, "预览页 Meta+F5 必须被阻止");
    assert.equal(dispatchPvKey({ ctrlKey: true, shiftKey: true }).prevented, 1, "预览页 Ctrl+Shift+F5 必须被阻止");
    assert.equal(dispatchPvKey({ ctrlKey: true }).prevented, 0, "预览页纯 Ctrl+F5 必须放行");
    pvLoader.dispose();
  }
  assert.match(desktopRsSrc, /fn should_block_f5_accelerator\([\s\S]*VK_F5 as u32[\s\S]*!\(ctrl && !shift && !alt && !meta\)/);
  assert.match(desktopRsSrc, /add_AcceleratorKeyPressed/);
});

test("会话实例页已有目录时进入页面后台静默强扫、15 秒内防抖，点击重新读取立即强扫并更新 WSL 列表", async () => {
  const doc = {
    body: null,
    documentElement: { dataset: {} },
    activeElement: null,
    createTextNode: text => ({ textContent: String(text) }),
    querySelector: () => null,
  };
  const element = (tag, className = "", textContent = "") => makeEl(tag, className, textContent, doc);
  const button = (text, label, onclick, className = "") => makeBtn(text, label, onclick, className, doc);
  const body = element("body");
  body.setConnected(true);
  doc.body = body;

  const makeInstanceEntry = (id, backend, label, { dist = "", user = "", home = "C:\\u", executable }) => ({
    id,
    backend,
    label,
    environmentId: dist ? `wsl:${dist}` : "local",
    distribution: dist,
    user,
    home,
    executable,
    installed: true,
    ready: true,
  });
  const codexLocalInst = makeInstanceEntry("codex:local", "codex", "Codex", { executable: "codex.exe" });
  const claudeOldInst = makeInstanceEntry("claude:wsl:old", "claude", "Claude · claude-us", {
    dist: "claude-us",
    user: "junes",
    home: "/home/junes",
    executable: "/home/junes/.local/bin/claude",
  });
  const claudeNew1Inst = makeInstanceEntry("claude:wsl:new1", "claude", "Claude · wsl-cc-us", {
    dist: "wsl-cc-us",
    user: "junes",
    home: "/home/junes",
    executable: "/home/junes/.local/bin/claude",
  });
  const agyNew2Inst = makeInstanceEntry("antigravity:wsl:new2", "antigravity", "Antigravity · wsl-elves-us", {
    dist: "wsl-elves-us",
    user: "elves-test",
    home: "/home/elves-test",
    executable: "/home/elves-test/.local/bin/agy",
  });
  let instances = [codexLocalInst, claudeOldInst];
  const loadCalls = [];
  const nextCatalogs = [
    [codexLocalInst, claudeNew1Inst],
    [codexLocalInst, claudeNew1Inst, agyNew2Inst],
  ];
  const makeRecord = id => {
    const inst = instances.find(item => item.id === id) || instances[0];
    return {
      ok: true,
      instanceId: id,
      backend: inst.backend,
      revision: "r1",
      preferenceRevision: "p1",
      readOnly: false,
      settings: { hiddenModelIds: [] },
      availableModels: [],
      runtime: { installed: true, updating: false },
    };
  };

  const loader = openModules(
    ["notice", "coreActions", "optionsState", "threadCache"],
    {
      dom: { element, button },
      icons: { icon: name => element("span", `ui-icon ${name}`) },
      dialog: { openSettingsPrompt: noop },
      clipboard: { copyText: async () => true },
      stores: { readCache: null },
      paneRegistry: { readMainComposerState: () => ({ selectedEffort: "" }) },
      displayLabels: { effortLabels: { low: "低", medium: "中", high: "高", xhigh: "极高", ultra: "Ultra" } },
      capabilities: { privateInputScope: s => s?.scope || "" },
      instanceCatalog: {
        loadSessionInstances: async force => {
          loadCalls.push(force);
          if (nextCatalogs.length) {
            instances = nextCatalogs.shift();
            instancesMod.setSessionInstances(instances);
          }
          return { instances };
        },
      },
      sharedState: { sharedSettingsState: { epoch: "e1", instanceRevision: 1, settings: {} } },
      theme: { appearance: { sessionInstances: null } },
      api: {
        api: async (path, payload) => {
          if (path === "/api/settings/instance") return makeRecord(payload.instanceId);
          throw new Error(`unexpected api ${path}`);
        },
      },
    },
    {
      localStorage: createMemoryStorage(),
      window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
      document: doc,
    },
  );

  const coreStateMod = await loader.importModule("core/state.js");
  const instancesMod = await loader.importModule("features/session/instances.js");
  const pageMod = await loader.importModule("features/settings/instance-settings.js");

  coreStateMod.setSession({
    scope: "local",
    transport: "desktop",
    readOnly: false,
    device: { id: "d1" },
    capabilities: {},
  });
  coreStateMod.setConnected(true);
  coreStateMod.setNativeConnectionVersion(1);
  instancesMod.setSessionInstances(instances);

  const page = element("div", "appearance-settings-page");
  body.append(page);
  const mounted = pageMod.mountInstanceSettingsPage({ page, section: "general" });
  registerCleanup(() => mounted.dispose());
  const findById = id => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const c of node.children || []) if (c && typeof c === "object") stack.push(c);
    }
    return null;
  };
  const findReloadButton = () => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.tag === "button" && node.getAttribute("aria-label") === "重新读取当前实例设置") return node;
      for (const c of node.children || []) if (c && typeof c === "object") stack.push(c);
    }
    return null;
  };

  // 1) 已有 sessionInstances 时进入「会话实例」页，后台静默强扫并自动同步新 WSL、移除旧 WSL
  await mounted.show(false);
  await settle();
  assert.deepEqual(loadCalls, [true], "已有目录进入会话实例页须后台触发一次 force=true 强扫");
  const selectNode = findById("settings-general-instance");
  assert.deepEqual(
    selectNode.selectOptions.map(o => o.value),
    ["codex:local", "claude:wsl:new1"],
  );

  // 2) 15 秒内再次切回会话实例页命中静默防抖，不重复拉起 wsl.exe
  await mounted.show(false);
  await settle();
  assert.deepEqual(loadCalls, [true], "15 秒冷却内重复进入会话实例页不应重复强扫");

  // 3) 点击底部「重新读取」绕过冷却立即强扫目录并同步最新新增 WSL
  const reloadBtn = findReloadButton();
  assert.ok(reloadBtn);
  reloadBtn.onclick();
  await settle();
  assert.deepEqual(loadCalls, [true, true], "点击重新读取必须立即触发 force=true 目录重扫");
  assert.deepEqual(
    selectNode.selectOptions.map(o => o.value),
    ["codex:local", "claude:wsl:new1", "antigravity:wsl:new2"],
  );
  mounted.dispose();
});

test("桌面自动主题：系统变化同步标题栏与网页而不写共享配置", async () => {
  const [desktopRs, bridgeJs] = await Promise.all([
    readFile(new URL("../../apps/elves/src-tauri/src/desktop.rs", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves/web/theme-bridge.js", import.meta.url), "utf8"),
  ]);

  // 1) 桌面壳不再通过 window.set_theme 污染共享 WebView2 Profile，并在 ThemeChanged 后主线程恢复 AUTO + 推送系统主题
  const desktopCodeLines = desktopRs.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(desktopCodeLines, /window\.set_theme\(/, "桌面壳不得调用 window.set_theme 防止污染共享 WebView2 Profile");
  assert.match(desktopRs, /fn apply_native_titlebar_dark_mode\([\s\S]*DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(
    desktopRs,
    /WindowEvent::ThemeChanged\(theme\)[\s\S]*run_on_main_thread[\s\S]*ensure_webview_auto_color_scheme[\s\S]*__ELVES_SET_SYSTEM_THEME__/,
  );
  assert.match(bridgeJs, /getSystemTheme:\s*\(\)\s*=>\s*nativeSystemTheme/);
  assert.match(bridgeJs, /elves-system-theme-change/);
});

test("自动主题：隔离桌面、网页和 Android 的主题来源并响应系统变化", async () => {
  // 2) 验证三端行为隔离：独立桌面端 / 普通网页 / Android App
  const listeners = new Map();
  let isAndroid = false;
  let mediaDark = false;
  const root = {
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {} },
    addEventListener() {},
  };
  const win = {
    top: null,
    __ELVES_NATIVE_SYSTEM_THEME__: "dark",
    __TAURI__: { core: { invoke: async () => {} } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
    },
    matchMedia: () => ({ matches: mediaDark, addEventListener() {} }),
    requestAnimationFrame: () => {},
    getComputedStyle: () => ({ colorScheme: "", getPropertyValue: () => "", backgroundColor: "", color: "" }),
  };
  win.top = win;

  const bridgeLoader = createHarnessModuleLoader({
    assetRoot: ELVES_WEB_ROOT,
    globals: {
      window: win,
      document: { readyState: "complete", visibilityState: "visible", documentElement: root, addEventListener() {} },
      MutationObserver: class {
        observe() {}
      },
      CustomEvent: class {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      matchMedia: win.matchMedia,
      requestAnimationFrame: win.requestAnimationFrame,
      getComputedStyle: win.getComputedStyle,
    },
  });
  await bridgeLoader.importModule("theme-bridge.js");
  assert.equal(win.__ELVES_CLIENT__.getSystemTheme(), "dark", "桌面桥应暴露初始 Windows 深色系统主题");

  // 用原生 ESM Loader 加载真实 features/appearance/theme.js 验证 systemAppearanceTheme 与 automaticAppearanceTheme
  const desktopThemeLoader = openModules(
    ["diagnostics"],
    { platform: { isAndroidContainer: () => isAndroid } },
    {
      __ELVES_CLIENT__: win.__ELVES_CLIENT__,
      matchMedia: () => ({ matches: mediaDark }),
      localStorage: createMemoryStorage(),
      document: { documentElement: root },
    },
  );
  const desktopThemeMod = await desktopThemeLoader.importModule("features/appearance/theme.js");

  // 独立桌面客户端：即便 matchMedia 被旧缓存污染返回 false，仍必须严格跟随 Windows 原生深色
  mediaDark = false;
  assert.equal(
    desktopThemeMod.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")),
    "dark",
    "独立桌面端自动主题在白天且 matchMedia=false 时仍须按原生 Windows 深色返回 dark",
  );

  // Windows 系统实时切回浅色时，桥更新并派发 elves-system-theme-change
  let eventCount = 0;
  win.addEventListener("elves-system-theme-change", () => {
    eventCount++;
  });
  win.__ELVES_SET_SYSTEM_THEME__("light");
  assert.equal(eventCount, 1);
  assert.equal(
    desktopThemeMod.automaticAppearanceTheme(new Date("2026-12-08T23:00:00")),
    "light",
    "独立桌面端在夜间若 Windows 系统为浅色，仍须跟随系统返回 light",
  );

  // Android App：彻底隔离，白天返回 light、夜间无光感返回 dark，不受桌面桥干扰
  isAndroid = true;
  win.__ELVES_SET_SYSTEM_THEME__("dark");
  assert.equal(
    desktopThemeMod.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")),
    "light",
    "Android App 白天必须保持原有时间逻辑返回 light，不受桌面桥影响",
  );
  win.__ELVES_SET_SYSTEM_THEME__("light");
  assert.equal(
    desktopThemeMod.automaticAppearanceTheme(new Date("2026-12-08T22:00:00")),
    "dark",
    "Android App 21:00 后必须保持原有夜间逻辑返回 dark，不受桌面桥影响",
  );
  desktopThemeLoader.dispose();
  bridgeLoader.dispose();

  // 普通网页 / PWA（无 __ELVES_CLIENT__）：回退浏览器 matchMedia
  isAndroid = false;
  const webThemeLoader = openModules(
    ["diagnostics", "platform"],
    {},
    {
      __ELVES_CLIENT__: undefined,
      matchMedia: () => ({ matches: true }),
      localStorage: createMemoryStorage(),
      document: { documentElement: root },
    },
  );
  const webThemeMod = await webThemeLoader.importModule("features/appearance/theme.js");
  assert.equal(webThemeMod.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")), "dark", "普通网页无桌面桥时继续按浏览器 matchMedia 跟随系统");

  // 运行时验证 features/appearance/apply.js 的 startAppearance() 在非 Android 端注册 elves-system-theme-change 监听并在触发时实时重算自动主题
  {
    const globalEvents = new Map();
    const applyRoot = makeEl("html");
    const applyDoc = createBaseDomGlobals().document;
    applyDoc.documentElement = applyRoot;
    let nativeThemeNow = "dark";
    const applyLoader = openModules(
      ["diagnostics", "pwa", "platform", "paneRegistry"],
      {
        icons: { productLogoSrc: () => "/logo.svg" },
        theme: {
          appearance: {
            themeMode: "auto",
            theme: "dark",
            themeId: "elver",
            colors: { dark: { background: "#111111" }, light: { background: "#ffffff" } },
            uiFont: "",
            codeFont: "",
            uiFontWeight: 400,
            codeFontWeight: 400,
            fontSize: 14,
            codeFontSize: 13,
            fileReadingFontSize: 14,
            conversationWidth: 950,
            backgroundOpacity: 15,
            backgroundFit: "cover",
          },
          appearanceThemeColors: () => ({}),
          automaticAppearanceTheme: () => nativeThemeNow,
          fontStack: desktopThemeMod.fontStack,
          appearanceButtonColor: desktopThemeMod.appearanceButtonColor,
          currentFileReadingFontSize: () => 14,
          localAppearance: desktopThemeMod.localAppearance,
          setAutomaticThemeCandidate: desktopThemeMod.setAutomaticThemeCandidate,
          get automaticThemeCandidate() {
            return desktopThemeMod.automaticThemeCandidate;
          },
          beginThemeDiagnosticTransition: () => null,
          finishThemeDiagnosticTransition: noop,
          recordThemeDiagnostic: noop,
          builtinThemesLoaded: true,
          consumeRepairedThemeFallback: () => false,
          hasKnownCustomRemoteBackground: () => "0",
          hasSavedAppearancePalette: () => true,
          hydrateCachedBuiltinThemes: () => false,
          loadBuiltinThemes: async () => ({ ok: true }),
          persistLegacyPaletteOverrideMigration: noop,
          readRemoteBackground: async () => null,
          reconcileAppearanceWithThemes: noop,
          remoteBackgroundDataPattern: /^data:image\//,
          saveAppearance: noop,
          themeDiagnosticsPayload: () => ({}),
        },
      },
      {
        document: applyDoc,
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true },
        localStorage: createMemoryStorage(),
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        __ELVES_CLIENT__: { getSystemTheme: () => nativeThemeNow },
        addEventListener(type, fn) {
          if (!globalEvents.has(type)) globalEvents.set(type, []);
          globalEvents.get(type).push(fn);
        },
        removeEventListener: noop,
      },
    );
    const applyMod = await applyLoader.importModule("features/appearance/apply.js");
    applyMod.startAppearance();
    const handlers = globalEvents.get("elves-system-theme-change") || [];
    assert.ok(handlers.length > 0, "apply.js startAppearance 必须注册 elves-system-theme-change 系统主题事件监听");
    nativeThemeNow = "light";
    for (const fn of handlers) fn({ type: "elves-system-theme-change" });
    assert.equal(applyRoot.dataset.theme, "light", "收到 elves-system-theme-change 后应实时切换到浅色系统主题");
    applyLoader.dispose();
  }
});

test("Android 系统栏：旧版容器回退原协议", async () => {
  // 1. platform.js：旧版 APK（无 __ELVES_ANDROID_SYSTEM_BARS_V2__）仍仅发送 2 字段，确保旧版 validSystemBars 不拒收
  const legacyPosted = [];
  const legacyLoader = createHarnessModuleLoader({
    globals: {
      __ELVES_ANDROID_SYSTEM_BARS_V2__: undefined,
      ElvesAndroid: {
        postMessage: message => {
          legacyPosted.push(JSON.parse(message));
        },
      },
    },
  });
  const legacyPlatform = await legacyLoader.importModule("platform.js");
  assert.equal(legacyPlatform.syncAndroidSystemBars("#171717", { statusBarLight: true, navigationBarLight: false }), true);
  assert.deepEqual(
    legacyPosted,
    [{ type: "system-bars", background: "#171717" }],
    "旧版 APK 不应附带 statusBarLight/navigationBarLight 避免被旧版长度校验拦截",
  );
  legacyLoader.dispose();
});

test("Android 系统栏：新版协议同步顶底亮度及透明背景", async () => {
  // 2. platform.js：新版 APK（__ELVES_ANDROID_SYSTEM_BARS_V2__ = true）发送顶/底独立明暗并按完整签名去重
  const v2Posted = [];
  const v2Loader = createHarnessModuleLoader({
    globals: {
      __ELVES_ANDROID_SYSTEM_BARS_V2__: true,
      ElvesAndroid: {
        postMessage: message => {
          v2Posted.push(JSON.parse(message));
        },
      },
    },
  });
  const v2Platform = await v2Loader.importModule("platform.js");
  assert.equal(v2Platform.syncAndroidSystemBars("#171717", { statusBarLight: false, navigationBarLight: false }), true);
  assert.equal(v2Platform.syncAndroidSystemBars("#171717", { statusBarLight: false, navigationBarLight: false }), true);
  assert.equal(
    v2Platform.syncAndroidSystemBars("#171717", { statusBarLight: true, navigationBarLight: false }),
    true,
    "底色不变但背景图/透明度使顶部变亮时必须重新发送 system-bars",
  );
  assert.deepEqual(v2Posted, [
    { type: "system-bars", background: "#171717", statusBarLight: false, navigationBarLight: false },
    { type: "system-bars", background: "#171717", statusBarLight: true, navigationBarLight: false },
  ]);
  v2Loader.dispose();
});

test("Android 系统栏：底色、图片铺法与透明度共同决定图标亮度", async () => {
  // 3. apply.js：computeAndroidSystemBarLights 按底色、背景图、铺法与透明度计算顶/底明暗
  // 构造最小离屏画布模拟：支持 fillRect + alpha 混合 drawImage + getImageData
  const makeMockCanvasDoc = pixelAt => ({
    documentElement: { style: { getPropertyValue: () => "" } },
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = { width: 0, height: 0 };
      let buf = null;
      let fillRgb = [0, 0, 0];
      let alpha = 1;
      const parseHex = hex => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
      canvas.getContext = () => ({
        set fillStyle(v) {
          fillRgb = parseHex(v);
        },
        set globalAlpha(v) {
          alpha = v;
        },
        save() {},
        restore() {
          alpha = 1;
        },
        fillRect(x, y, w, h) {
          buf = new Uint8ClampedArray(canvas.width * canvas.height * 4);
          for (let i = 0; i < canvas.width * canvas.height; i++) {
            buf[i * 4] = fillRgb[0];
            buf[i * 4 + 1] = fillRgb[1];
            buf[i * 4 + 2] = fillRgb[2];
            buf[i * 4 + 3] = 255;
          }
        },
        drawImage(img, dx, dy, dw, dh) {
          for (let py = 0; py < canvas.height; py++) {
            for (let px = 0; px < canvas.width; px++) {
              if (px < dx || px >= dx + dw || py < dy || py >= dy + dh) continue;
              const u = (px - dx) / dw;
              const v = (py - dy) / dh;
              const [sr, sg, sb] = pixelAt(u, v);
              const off = (py * canvas.width + px) * 4;
              buf[off] = Math.round(sr * alpha + buf[off] * (1 - alpha));
              buf[off + 1] = Math.round(sg * alpha + buf[off + 1] * (1 - alpha));
              buf[off + 2] = Math.round(sb * alpha + buf[off + 2] * (1 - alpha));
            }
          }
        },
        getImageData(sx, sy, sw, sh) {
          const out = new Uint8ClampedArray(sw * sh * 4);
          for (let row = 0; row < sh; row++) {
            for (let col = 0; col < sw; col++) {
              const srcOff = ((sy + row) * canvas.width + (sx + col)) * 4;
              const dstOff = (row * sw + col) * 4;
              out[dstOff] = buf[srcOff];
              out[dstOff + 1] = buf[srcOff + 1];
              out[dstOff + 2] = buf[srcOff + 2];
              out[dstOff + 3] = buf[srcOff + 3];
            }
          }
          return { data: out };
        },
      });
      return canvas;
    },
  });

  // 上半纯白、下半纯黑的背景图
  const splitImage = { complete: true, naturalWidth: 400, naturalHeight: 800 };
  const sampleAppearance = { backgroundOpacity: 5, backgroundFit: "cover" };
  const sampleLoader = openModules(
    ["icons", "notice", "composerMenus", "promptEditor", "mediaState", "messageEdit", "paneRegistry"],
    {
      platform: { isAndroidContainer: () => true, subscribeAndroidAmbientLight: noop },
      dom: { $: () => splitImage, element: makeEl },
      theme: { appearance: sampleAppearance, remoteBackground: { dataUrl: "data:image/png;base64,AA==" } },
      themeFiles: { hydrateCachedBuiltinThemes: noop },
    },
    {
      document: makeMockCanvasDoc((_u, v) => (v < 0.5 ? [255, 255, 255] : [0, 0, 0])),
      innerWidth: 400,
      innerHeight: 800,
    },
  );
  const applyMod = await sampleLoader.importModule("features/appearance/apply.js");

  assert.deepEqual(
    { ...applyMod.computeAndroidSystemBarLights("#171717", splitImage) },
    { statusBarLight: false, navigationBarLight: false },
    "深色主题叠加 5% 透明度白顶图时仍偏暗，顶/底均保持浅色系统图标",
  );

  sampleAppearance.backgroundOpacity = 80;
  assert.deepEqual(
    { ...applyMod.computeAndroidSystemBarLights("#171717", splitImage) },
    { statusBarLight: true, navigationBarLight: false },
    "深色主题叠加 80% 透明度上白下黑图时，顶部切深色图标、底部保持浅色图标",
  );

  // 横图在 contain 模式下上下留黑边（纯主题底色），即使 100% 透明度也不应误判上下为白
  const wideImage = { complete: true, naturalWidth: 1600, naturalHeight: 400 };
  sampleAppearance.backgroundOpacity = 100;
  sampleAppearance.backgroundFit = "contain";
  assert.deepEqual(
    { ...applyMod.computeAndroidSystemBarLights("#171717", wideImage) },
    { statusBarLight: false, navigationBarLight: false },
    "contain 模式上下留边区显示深色底色时，顶/底必须按真实底色保持浅色图标",
  );
});

test("Android 系统栏：工作区沉浸布局保留安全区，内置浏览器保持实色", async () => {
  // 4. CSS 与 MainActivity 原生静态契约：主程序全屏透明沉浸，内置浏览器保持原有实色
  const sheet = loadHarnessCss();
  const mainActivity = await readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/MainActivity.java", import.meta.url), "utf8");
  const browserActivity = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url),
    "utf8",
  );
  assert.equal(sheet.hasDeclaration(":root", "--safe-area-top", /^var\(--android-safe-top,\s*env\(safe-area-inset-top,\s*0px\)\)$/), true);
  assert.ok(sheet.getDeclarationEntries(".conversation-header").some(d => d.value.includes("var(--safe-area-top)")));
  assert.ok(sheet.getDeclarationEntries(".sidebar").some(d => d.value.includes("var(--safe-area-top)")));
  // 防级联覆盖回归：后续所有会重写 .conversation-header / .sidebar 顶部内边距或最小高度的规则均必须保留 --safe-area-top，
  // 且顶部栏须配置半透明背景色与背景模糊。
  const isTopPaddingProp = prop => prop === "padding" || prop === "padding-top" || prop === "padding-block" || prop === "padding-block-start";
  const headerRules = sheet.findRules(".conversation-header");
  assert.ok(headerRules.length >= 2);
  const lastHeaderPaddingRule = headerRules.filter(r => r.declarations.some(d => isTopPaddingProp(d.prop))).at(-1);
  const lastHeaderMinHeightRule = headerRules.filter(r => r.declarations.some(d => d.prop === "min-height")).at(-1);
  assert.ok(
    lastHeaderPaddingRule?.declarations
      .filter(d => isTopPaddingProp(d.prop))
      .at(-1)
      ?.value.includes("var(--safe-area-top)"),
    "最终生效的 .conversation-header 顶部内边距必须保留 var(--safe-area-top)，不得被后续 padding-block 覆盖",
  );
  assert.ok(
    lastHeaderMinHeightRule?.declarations
      .filter(d => d.prop === "min-height")
      .at(-1)
      ?.value.includes("var(--safe-area-top)"),
    "最终生效的 .conversation-header min-height 必须保留 var(--safe-area-top)",
  );
  const sharedHeaderPaddingBlock = sheet
    .findRules(".conversation-header")
    .some(rule => rule.normalizedSelectors.includes(".session-tools-heading") && rule.declarations.some(d => d.prop === "padding-block"));
  assert.equal(sharedHeaderPaddingBlock, false, ".conversation-header 不得与 .session-tools-heading 共享不含 --safe-area-top 的 padding-block 规则");
  assert.equal(
    sheet.hasDeclaration(".conversation-header", "background", /^color-mix\(in srgb,\s*var\(--bg\) 72%,\s*transparent\)$/),
    true,
    "顶部栏背景色须增加透明度",
  );
  const sidebarPaddingRules = sheet.findRules(".sidebar").filter(r => r.declarations.some(d => isTopPaddingProp(d.prop)));
  assert.ok(
    sidebarPaddingRules
      .at(-1)
      ?.declarations.filter(d => isTopPaddingProp(d.prop))
      .at(-1)
      ?.value.includes("var(--safe-area-top)"),
    "最终生效的 .sidebar 顶部内边距必须保留 var(--safe-area-top)",
  );
  assert.equal(sheet.hasDeclaration(".composer-area", "padding-top", "4px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-area", "padding-bottom", "calc(20px + var(--safe-area-bottom))", { media: null }), true);
  assert.match(mainActivity, /setDecorFitsSystemWindows\(false\)/);
  assert.match(mainActivity, /edgeToEdge \? Color\.TRANSPARENT : background/);
  assert.match(mainActivity, /"systemBarsVersion", 2/);
  assert.match(mainActivity, /__ELVES_ANDROID_SYSTEM_BARS_V2__/);
  assert.match(
    browserActivity,
    /private void applySystemBars\(int navColor\)\s*\{\s*applySystemBars\(background,\s*navColor\);\s*\}/,
    "内置浏览器单参 applySystemBars 默认沿用实色 background 作为状态栏底色",
  );
  assert.match(
    browserActivity,
    /private void applySystemBars\(int statusColor,\s*int navColor\)[\s\S]*?getWindow\(\)\.setStatusBarColor\(statusColor\);/,
    "内置浏览器双参 applySystemBars 须按显式实色设置状态栏颜色",
  );
  assert.doesNotMatch(browserActivity, /setDecorFitsSystemWindows\(false\)/, "内置浏览器不得接入全屏透明背景图 edge-to-edge 逻辑");
});

test("Android 内置浏览器手势返回与系统返回键统一走分层策略 handleSystemBack，且提供一键退出会话入口", async () => {
  const browserActivity = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url),
    "utf8",
  );
  assert.match(browserActivity, /backCallback = this::handleSystemBack;/, "API 33+ 手势返回回调须统一调用 handleSystemBack 执行分层返回策略");
  assert.match(
    browserActivity,
    /private void exitToMainSession\(\)\s*\{\s*hideKeyboard\(\);\s*finish\(\);\s*\}/,
    "exitToMainSession 须收起键盘并 finish()，直接返回主会话",
  );
  assert.match(
    browserActivity,
    /public void onBackPressed\(\)\s*\{\s*handleSystemBack\(\);\s*\}/,
    "API < 33 系统返回键须调用 handleSystemBack() 与 API 33+ 保持一致",
  );
  assert.match(
    browserActivity,
    /BrowserUiState\.BackDecision decision = uiState\.handleSystemBack\(sessionReady,\s*sessionHome,\s*canGoBack\);[\s\S]*?case EXIT_SESSION -> finish\(\);/,
    "handleSystemBack 须委托 uiState 分层决策并在 EXIT_SESSION 时 finish()",
  );
  assert.doesNotMatch(browserActivity, /dispatchKeyEvent\(KeyEvent event\)/, "不得在 dispatchKeyEvent 中吞掉 KEYCODE_BACK 导致旧版系统无法执行返回策略");
});

test("Harness 品牌 Logo 固定使用深色主版 elves-logo.svg，不随主题切换", async () => {
  const { productLogoSrc } = await import("../../assets/harness/ui/icons.js");
  assert.equal(productLogoSrc("light"), "/icons/elves-logo.svg");
  assert.equal(productLogoSrc("dark"), "/icons/elves-logo.svg");
  assert.equal(productLogoSrc(), "/icons/elves-logo.svg");
});

async function createSendingIsolationHarness(sessionObj) {
  const draftsMap = new Map();
  const submittedDrafts = new WeakMap();
  const mutatedCalls = [];
  const notices = [];
  let seq = 0;
  let receiptForPayloadFn = () => null;
  let selectCreatedThreadFn = asyncNoop;
  const promptOptimizationHosts = new Set();

  const paneRoot = makeEl("div", "conversation");
  const paneState = {
    threadId: "thread-a",
    bindingEpoch: 1,
    bindingToken: "tok-1",
    creating: false,
    thread: { id: "thread-a", backend: "codex", instanceId: "codex:local", status: { type: "idle" } },
    turns: new Map(),
    lifecycle: { availability: "ready" },
    goalVersion: 0,
    queueVersion: 0,
    relatedView: null,
  };

  const pane = {
    id: "main-test",
    mode: "main",
    primaryMain: true,
    visible: true,
    root: paneRoot,
    capabilities: { allowCreating: true, fixedThread: false, writable: true, allowEdit: false, queuedEdit: false },
    state: paneState,
    callbacks: {},
    get threadId() {
      return paneState.threadId;
    },
    get bindingEpoch() {
      return paneState.bindingEpoch;
    },
    get bindingToken() {
      return paneState.bindingToken;
    },
    get creating() {
      return paneState.creating;
    },
    isActiveThread: () => false,
    reloadThread: asyncNoop,
    scheduleMessages: noop,
    syncTabState: noop,
    updateScrollControl: noop,
  };

  let attachmentsDisabled = false;
  const attachmentsDisabledLog = [];
  const fakeAttachments = {
    snapshot: () => [],
    clear: noop,
    setAttachments: noop,
    isLoading: () => false,
    hasAttachments: () => false,
    localInputsPayload: () => [],
    imagesPayload: () => [],
    isConvertingStagedImages: () => false,
    stagedImageConversionNote: () => "",
    canInlineStagedImages: () => false,
    inlineStagedImages: asyncNoop,
    setDisabled: value => {
      attachmentsDisabled = Boolean(value);
      attachmentsDisabledLog.push(attachmentsDisabled);
    },
    dispose: noop,
  };

  const domGlobals = createBaseDomGlobals();
  const el = (tag, cls = "", text = "") => makeEl(tag, cls, text, domGlobals.document);
  const btn = (text, label, action, cls = "") => makeBtn(text, label, action, cls, domGlobals.document);

  const composerLoader = openModules(
    [
      "backgroundTasks",
      "channels",
      "diagnostics",
      "platform",
      "skillPath",
      "dialog",
      "popup",
      "overlayCoordinator",
      "api",
      "approvalDeck",
      "mainNavigation",
      "compaction",
      "historyState",
      "pendingState",
      "streamPacer",
      "turnError",
      "goalComposer",
      "mediaState",
      "messageEdit",
      "userContent",
      "queue",
      "queueState",
      "model",
      "actionCapabilities",
      "connectionState",
      "relatedState",
      "related",
      "threadCache",
      "threadDisplay",
      "shellState",
      "deletionState",
      "fileMentions",
      "newChat",
      "promptEditHistory",
      "scheduledState",
      "warm",
    ],
    {
      attachments: { LONG_PASTE_TEXT_THRESHOLD: 16 * 1024, createComposerAttachmentsController: () => fakeAttachments },
      displayLabels: { formatReasoningEffortLabel: v => v || "" },
      permissions: { permissionModeKnown: () => false },
      sessionFiles: { createWorkspaceBranch: () => el("div") },
      button: {
        createButton: ({ label = "", className = "", onClick = noop } = {}) => btn(label, label, onClick, className),
      },
      clipboard: { copyRichContent: async () => true, copyText: async () => true },
      dom: { element: el, button: btn },
      icons: { icon: name => el(`icon-${name}`), promptOptimizationIcon: () => el("icon-opt") },
      notice: { notice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }) },
      select: {
        selectControl: (id = "", label = "", options = [], value = "", className = "") => {
          const n = el("button", className);
          if (id) n.id = id;
          if (label) n.setAttribute("aria-label", label);
          n.selectOptions = options;
          n.value = value;
          return n;
        },
        setSelectValue: (n, v) => {
          n.value = v;
        },
      },
      tooltip: { composerTooltips: { update: noop, reposition: noop } },
      coreActions: {
        applyQueuedSendResult: () => false,
        mutate: (action, payload) => {
          const d = deferred();
          mutatedCalls.push({ action, payload, deferred: d });
          return d.promise;
        },
      },
      lazyPage: { loadDeferredModule: async () => ({ openPromptOptimizationSettings: asyncNoop }) },
      paneRegistry: {
        canPaneTakeFocus: () => false,
        readMainSessionState: () => ({
          selectedId: paneState.threadId || null,
          creating: paneState.creating,
          selectionToken: paneState.bindingToken,
          selectionVersion: paneState.bindingEpoch,
          thread: paneState.thread,
          turns: paneState.turns,
        }),
        getMainConversationPane: () => pane,
      },
      stores: { recoveryStore: { remove: asyncNoop } },
      util: { randomId: () => `id-${++seq}` },
      receiptRegistry: { receiptForPayload: query => receiptForPayloadFn(query) },
      conversationSelection: { selectCreatedThread: nextId => selectCreatedThreadFn(nextId) },
      sessionModel: { resolveSessionComposerMode: () => "form" },
      composerSubmission: { applyGoalComposerReceipt: async () => "completed" },
      goalState: { antigravityUnsupportedGoalControl: () => "", goalComposerPlaceholder: "目标…" },
      queuedEdit: { submitQueuedMessageEdit: async () => false },
      sentDisplay: { rememberSendDisplay: () => null },
      capabilities: {
        conversationBackend: t => t?.backend || "codex",
        privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : ""),
        queueCapability: () => false,
      },
      instances: { listSessionInstanceOptions: () => [{ value: "codex:local", label: "Codex", backend: "codex" }] },
      sharedState: { sharedSettingsState: { settings: { sendShortcut: "enter", sessionSendMode: "queue" } } },
      claudeUsage: { mountClaudeUsage: () => ({ update: noop, dispose: noop }) },
      composerComposer: { mountComposerScroll: () => ({ update: noop, dispose: noop }) },
      composerRules: {
        classifyInlineSendFailure: () => ({ inline: false, message: "发送失败" }),
        evaluateFastModePolicy: () => ({
          modelSupported: false,
          supported: false,
          canDisable: false,
          enabled: false,
          reason: "",
        }),
        externalHolderLabelFor: () => "",
        formatSendShortcutLabels: () => ({ sendKey: "Enter", sidePlaceholder: "", touchSidePlaceholder: "" }),
        isFastModelSupported: () => false,
        isThreadReleasableElsewhere: () => false,
        maxScheduledAtMs: () => Date.now() + 86_400_000,
        parsePastedCodexSkills: () => [],
        parsePastedInlineMentionsFromHtml: () => [],
        resolveEffectiveSessionSendMode: () => ({
          preferred: "queue",
          effective: "idle",
          restricted: false,
          restrictedReason: "",
        }),
        shouldResetComposerModelChoice: () => false,
      },
      draftState: {
        deleteDraft: key => draftsMap.delete(key),
        failedInputRecoveries: new Map(),
        inputDraftEmpty: d => !d?.text,
        matchingDraft: (a, b) => (a?.text || "") === (b?.prompt || ""),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
        persistSmallInputRecoveries: noop,
        rememberQueuedMessageEdit: noop,
        scheduledMessageDrafts: new Map(),
        storeDraft: (key, draft) => draftsMap.set(key, draft),
        storedDraft: key =>
          draftsMap.get(key) || {
            text: "",
            skills: [],
            attachments: [],
            quotes: [],
            goalMode: null,
            scheduledAtMs: null,
          },
        submittedDrafts,
      },
      drafts: { newDraftKey: (proj, backend, inst) => `$new:${backend}:${inst}:${proj || ""}` },
      inputContent: {
        composerInputContent: draft => ({
          prompt: (draft.text || "").trim(),
          images: [],
          files: [],
          quotes: [],
          composerDraft: {},
        }),
      },
      metrics: { mountContextUsageFor: () => noop, tokenCount: n => String(n) },
      modelCatalog: {
        modelContext: () => ({ backend: "codex", instanceId: "codex:local" }),
        modelForId: () => ({ model: "gpt-5", displayName: "GPT-5" }),
        readModelCatalogForInstance: () => ({
          models: [{ model: "gpt-5", displayName: "GPT-5" }],
          defaults: {},
          loadedAt: Date.now(),
          error: "",
          promise: null,
        }),
      },
      modelChoice: { currentEffort: () => "medium", currentModelId: () => "gpt-5" },
      newChatSettings: {
        codexCreationDefaultsKey: () => "codex:local",
        loadCodexCreationDefaults: async () => ({}),
        newAntigravityPermissionMode: () => "default",
        newChatPreferenceScope: () => "scope",
        newClaudePermissionMode: () => "configured",
        newCodexPermissionMode: () => "configured",
        rememberedNewChatSettings: () => null,
        selectCreatedThread: nextId => selectCreatedThreadFn(nextId),
      },
      optionsState: { modelSettingsVersion: 1, modelsLoadedAt: Date.now() },
      composerPermissions: { changeComposerPermissions: noop },
      promptEditor: {
        composerPrompt: text => String(text || "").trim(),
        focusPromptEditor: () => true,
        promptPlainText: node => String(node?.value || ""),
        writePromptContent: (node, text) => {
          node.value = String(text || "");
        },
      },
      promptOptimization: {
        cancelPromptOptimizationForScope: noop,
        clampPromptOptimizationSkills: (_t, s) => s || [],
        normalizePromptOptimizationText: t => t,
        promptOptimizationHosts,
        promptOptimizationScopeKey: (scope, key) => `${scope}:${key}`,
        promptOptimizationSignature: text => String(text || ""),
        promptOptimizations: new Map(),
        prunePromptOptimizations: noop,
        registerPromptOptimizationHost: host => {
          promptOptimizationHosts.add(host);
          return () => promptOptimizationHosts.delete(host);
        },
      },
      scheduledMessage: { submitScheduledMessage: async () => ({}) },
      sendTiming: { beginSendTiming: () => null },
      skillCatalog: { catalogWithinMaxAge: () => true },
      sessionMenuController: {
        createSessionMenuController: () => ({
          syncAddMenuOptions: noop,
          renderSkillMenu: noop,
          closeMenus: noop,
          closeModelMenu: noop,
          closeSkillMenu: noop,
          closeFileMentionMenu: noop,
          closeOwnedOverlays: noop,
          refitMenus: noop,
          resetAtSuppression: noop,
          resetSlashSuppression: noop,
          onModelsUpdated: noop,
          onSkillsUpdated: noop,
          dispose: noop,
        }),
      },
      sessionAuxController: {
        createSessionAuxController: () => ({
          renderGoalStatus: noop,
          renderQueueArea: noop,
          renderScheduledArea: noop,
          renderPendingArea: noop,
          renderApprovals: noop,
          syncMetricsPolling: noop,
          fitApprovalArea: noop,
          invalidateApprovalSignature: noop,
          isScheduledLoaded: () => true,
          loadScheduledMessages: asyncNoop,
          onRebind: noop,
          onQueueSnapshotApplied: () => null,
          dispose: noop,
        }),
      },
    },
    domGlobals,
  );

  const coreStateMod = await composerLoader.importModule("core/state.js");
  const creationStateMod = await composerLoader.importModule("features/composer/creation-state.js");
  const receiptContextMod = await composerLoader.importModule("features/conversation/receipt-context.js");
  const sendCtrlMod = await composerLoader.importModule("features/composer/session-send-controller.js");
  const sessionComposerMod = await composerLoader.importModule("features/composer/session-composer.js");

  coreStateMod.setSession(sessionObj);
  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setNativeConnectionVersion(1);
  creationStateMod.assignCreationBackend("codex");
  creationStateMod.setCreationInstanceId("codex:local");
  creationStateMod.setCreationProject("proj-1");

  const composer = sessionComposerMod.createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
  registerCleanup(() => composer.dispose());

  // 另建一个绑定到同一 pane / refs 的真实 sendController 用于直接核对 isReceiptSending(false) 返回值
  const probeSendController = sendCtrlMod.createSessionSendController({
    pane,
    capabilities: pane.capabilities,
    getThreadId: () => pane.threadId || "",
    isCreating: () => pane.capabilities.allowCreating === true && pane.creating === true,
    getOwnerScope: () => `scope:${sessionObj.device.id}`,
    getDraftKey: () =>
      pane.creating
        ? `$new:${creationStateMod.creationBackend}:${creationStateMod.creationInstanceId}:${creationStateMod.creationProject}`
        : pane.threadId || "",
    dom: {
      prompt: composer.refs.prompt,
      optimizeBtn: composer.refs.optimizeBtn,
      fastBtn: composer.refs.fastBtn,
      ownershipRetryBtn: composer.refs.ownershipRetryBtn,
      ownershipReleaseBtn: composer.refs.ownershipReleaseBtn,
      permissionsBtn: null,
      projectSelect: composer.refs.projectSelect,
    },
    state: composer.state,
    attachments: fakeAttachments,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => !coreStateMod.getConnected(),
    activeThread: () => (pane.threadId && pane.state.thread?.id === pane.threadId ? pane.state.thread : null),
    activePaneBackend: () => (pane.creating ? creationStateMod.creationBackend : pane.state.thread?.backend || "codex"),
    activePaneInstanceId: () => (pane.creating ? creationStateMod.creationInstanceId : pane.state.thread?.instanceId || "codex:local"),
    effectiveModelId: () => "gpt-5",
    effectiveEffort: () => "medium",
    canTakeFocus: () => false,
    updateComposer: () => composer.updateComposer(),
    renderPendingArea: noop,
    loadScheduledMessages: noop,
  });

  const { prompt, sendBtn, sendStatus, projectSelect, backendSelect } = composer.refs;
  const composerState = composer.state;
  const updateComposer = () => composer.updateComposer();

  const switchToThread = threadId => {
    paneState.threadId = threadId;
    paneState.creating = false;
    paneState.bindingEpoch += 1;
    paneState.bindingToken = `tok-${paneState.bindingEpoch}`;
    paneState.thread = { id: threadId, backend: "codex", instanceId: "codex:local", status: { type: "idle" } };
    composer.onRebind({ expectDraftRestore: true });
    receiptContextMod.syncReceiptActivity();
    updateComposer();
  };
  const switchToNewChat = (projectId, { instanceId = "codex:local", backend = "codex" } = {}) => {
    paneState.threadId = "";
    paneState.creating = true;
    paneState.bindingEpoch += 1;
    paneState.bindingToken = `tok-${paneState.bindingEpoch}`;
    paneState.thread = null;
    creationStateMod.setCreationProject(projectId);
    creationStateMod.setCreationInstanceId(instanceId);
    creationStateMod.assignCreationBackend(backend);
    projectSelect.value = projectId;
    composer.onRebind({ expectDraftRestore: true });
    receiptContextMod.syncReceiptActivity();
    updateComposer();
  };

  return {
    pane,
    paneState,
    composer,
    composerLoader,
    probeSendController,
    coreStateMod,
    receiptContextMod,
    mutatedCalls,
    prompt,
    sendBtn,
    sendStatus,
    projectSelect,
    backendSelect,
    composerState,
    updateComposer,
    switchToThread,
    switchToNewChat,
    getAttachmentsDisabled: () => attachmentsDisabled,
    setReceiptForPayload: fn => {
      receiptForPayloadFn = fn;
    },
    setSelectCreatedThread: fn => {
      selectCreatedThreadFn = fn;
    },
  };
}

async function verifyConcurrentSendingAndSlowReceipts(h) {
  const {
    pane,
    paneState,
    composer,
    probeSendController,
    coreStateMod,
    receiptContextMod,
    mutatedCalls,
    prompt,
    sendBtn,
    sendStatus,
    backendSelect,
    composerState,
    updateComposer,
    switchToThread,
    switchToNewChat,
  } = h;

  // 1) 会话 A 发起发送，请求保持在途
  prompt.value = "会话 A 的消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false);
  const sendAPromise = composer.sendMessage();
  await settle();
  assert.equal(mutatedCalls.length, 1);
  assert.equal(mutatedCalls[0].action, "send");
  assert.equal(mutatedCalls[0].payload.threadId, "thread-a");
  assert.equal(sendStatus.textContent, "发送中…");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");

  // 2) A 发送中时切换到已有会话 B：B 不显示发送中且可正常输入并独立发送
  switchToThread("thread-b");
  assert.equal(composerState.sending, false, "切换会话后主面板残留 state.sending 必须立即清除");
  assert.equal(sendStatus.textContent, "", "已有会话 B 不得误显示“发送中…”");
  assert.equal(sendBtn.dataset.action, "send", "已有会话 B 按钮不得停留在发送中加载态");
  assert.equal(h.getAttachmentsDisabled(), false, "已有会话 B 附件区不得被会话 A 的发送态锁死");
  prompt.value = "会话 B 的独立消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false, "已有会话 B 有输入时发送按钮必须可用");
  assert.equal(composerState.blockedBy, "ready");
  const sendBPromise = composer.sendMessage();
  await settle();
  assert.equal(mutatedCalls.length, 2, "已有会话 B 必须能并发发起独立发送");
  assert.equal(mutatedCalls[1].payload.threadId, "thread-b");
  assert.equal(sendStatus.textContent, "发送中…");

  // 3) A、B 均发送中时进入新建会话（proj-1）：新建会话不显示发送中且可正常切换实例和发送
  switchToNewChat("proj-1");
  assert.equal(composerState.sending, false);
  assert.equal(sendStatus.textContent, "", "新建会话不得误显示“发送中…”");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(backendSelect.disabled, false, "新建会话的实例选择不得被其他会话的发送态禁用");
  prompt.value = "新建会话 proj-1 首条消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false, "新建会话必须可正常发送");
  assert.equal(composerState.blockedBy, "ready");
  const sendNew1Promise = composer.sendMessage();
  await settle();
  assert.equal(mutatedCalls.length, 3, "新建会话 proj-1 必须能独立发起创建请求");
  assert.equal(mutatedCalls[2].action, "create");
  assert.equal(mutatedCalls[2].payload.projectId, "proj-1");
  assert.equal(sendStatus.textContent, "发送中…");

  // 4) 新建会话 proj-1 发送中时切到 proj-2 新建会话：proj-2 不显示发送中且可正常使用
  switchToNewChat("proj-2");
  assert.equal(sendStatus.textContent, "", "切换到其他项目新建会话不得串显示发送中");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(backendSelect.disabled, false);
  prompt.value = "新建会话 proj-2 首条消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false);
  assert.equal(composerState.blockedBy, "ready");

  // 5) 切回仍在发送中的新建会话 proj-1：由归属活动恢复“发送中…”且拦截重复提交
  switchToNewChat("proj-1");
  assert.equal(sendStatus.textContent, "发送中…", "切回仍在发送中的同一新建会话应恢复“发送中…”");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");
  prompt.value = "重复点击测试";
  await composer.sendMessage();
  assert.equal(mutatedCalls.length, 3, "切回仍在发送中的同一新建会话不得重复发送");

  // 6) 切回仍在发送中的已有会话 A：由 receiptActivityForThread 恢复“发送中…”且拦截重复提交
  switchToThread("thread-a");
  assert.equal(sendStatus.textContent, "发送中…", "切回仍在发送中的已有会话 A 应恢复“发送中…”");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");
  prompt.value = "A 重复提交测试";
  await composer.sendMessage();
  assert.equal(mutatedCalls.length, 3, "切回仍在发送中的会话 A 不得重复提交");

  // 7) 仅结束会话 A：A 立即恢复可用，切到会话 B 仍正确显示“发送中…”，直到 B 结束才释放
  mutatedCalls[0].deferred.resolve({ ok: true, threadId: "thread-a", deliveryState: "accepted" });
  await sendAPromise;
  prompt.value = "A 发送完成后的下一条";
  updateComposer();
  assert.equal(sendStatus.textContent, "", "会话 A 完成后应立即解除“发送中…”");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(sendBtn.disabled, false);

  switchToThread("thread-b");
  assert.equal(sendStatus.textContent, "发送中…", "会话 A 完成不得误清仍在发送中的会话 B");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);

  mutatedCalls[1].deferred.resolve({ ok: true, threadId: "thread-b", deliveryState: "accepted" });
  mutatedCalls[2].deferred.resolve({ ok: true, threadId: "thread-new-1", deliveryState: "accepted" });
  await Promise.all([sendBPromise, sendNew1Promise]);
  prompt.value = "B 发送完成后的下一条";
  updateComposer();
  assert.equal(sendStatus.textContent, "");
  assert.equal(sendBtn.disabled, false);

  // 8) 新建会话慢回执（pending / agySending）切走再切回：不因 bindingToken 变化丢失“发送中…”与加载图标
  const slowCreateReceipt = {
    id: "rcpt-slow-create",
    action: "create",
    receiptState: "pending",
    agySending: true,
    deviceId: "dev-1",
    operationScope: "scope:dev-1",
    selectionToken: "tok-old-stale",
    payload: { backend: "codex", instanceId: "codex:local", projectId: "proj-1", prompt: "慢创建" },
  };
  h.setReceiptForPayload(query =>
    receiptContextMod.receiptOwnerKey(query) === receiptContextMod.receiptOwnerKey(slowCreateReceipt.payload) ? slowCreateReceipt : null,
  );
  switchToNewChat("proj-1");
  assert.equal(probeSendController.isReceiptSending(false), true, "切回同一新建页后慢回执应仍由归属键识别为发送中");
  assert.equal(sendStatus.textContent, "发送中…");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  switchToNewChat("proj-2");
  assert.equal(probeSendController.isReceiptSending(false), false, "其他项目新建页不得命中 proj-1 的慢回执");
  assert.equal(sendStatus.textContent, "");
  assert.equal(sendBtn.dataset.action, "send");
  h.setReceiptForPayload(() => null);

  // 9) 切走后再切回同一新建页 P1 等待完成，创建成功后仍自动调用 selectCreatedThread 跳入新线程；停在别处则不强切
  const selectedCreated = [];
  h.setSelectCreatedThread(async nextId => {
    selectedCreated.push(nextId);
  });
  switchToNewChat("proj-1");
  prompt.value = "切走切回后等待跳转";
  updateComposer();
  const returnCreatePromise = composer.sendMessage();
  await settle();
  const createCallIdx = mutatedCalls.length - 1;
  switchToThread("thread-b");
  switchToNewChat("proj-1");
  mutatedCalls[createCallIdx].deferred.resolve({
    ok: true,
    threadId: "thread-created-after-return",
    deliveryState: "accepted",
  });
  await returnCreatePromise;
  assert.deepEqual(selectedCreated, ["thread-created-after-return"], "切回同一新建目标等待完成时应自动跳入新创建会话");

  // 10) 同线程活动变化通知主面板 handleReceiptChanged，且 sendSyncSatisfied 在 onBeforeComposerUpdate 前释放
  let mainReceiptNotifyCount = 0;
  pane.handleReceiptChanged = () => {
    mainReceiptNotifyCount += 1;
  };
  switchToThread("thread-a");
  const prevNotify = mainReceiptNotifyCount;
  const finishSideActivity = receiptContextMod.beginReceiptActivity({ threadId: "thread-a" }, "send", {
    payload: { threadId: "thread-a" },
    phase: "syncing",
    threadId: "thread-a",
    turnId: "t-sync",
    release: () => finishSideActivity(),
  });
  assert.ok(mainReceiptNotifyCount > prevNotify, "共享线程新增活动时应通知主面板刷新输入区");
  let busySeenInBeforeHook = null;
  pane.callbacks.onBeforeComposerUpdate = () => {
    busySeenInBeforeHook = coreStateMod.getBusy();
  };
  paneState.turns.set("t-sync", {
    id: "t-sync",
    status: "inProgress",
    items: [{ id: "r1", type: "reasoning", summary: ["思考"] }],
  });
  updateComposer();
  assert.equal(busySeenInBeforeHook, false, "sendSyncSatisfied 应在 onBeforeComposerUpdate 前先释放活动锁，保证当帧全部控件解锁一致");
  pane.callbacks.onBeforeComposerUpdate = null;

  // 12) releaseSending 先清 state.sending 再 finishActivity：主面板在 handleReceiptChanged 同步回调中不再看到半更新态
  switchToThread("thread-a");
  let sendingInsideNotify = null;
  pane.handleReceiptChanged = () => {
    sendingInsideNotify = composerState.sending;
    updateComposer();
  };
  prompt.value = "检验释放顺序";
  updateComposer();
  const orderCheckPromise = composer.sendMessage();
  await settle();
  const orderIdx = mutatedCalls.length - 1;
  assert.equal(sendingInsideNotify, true, "发起发送通知主面板时 state.sending 应已同步为 true");
  mutatedCalls[orderIdx].deferred.resolve({ ok: true, threadId: "thread-a", deliveryState: "accepted" });
  await orderCheckPromise;
  assert.equal(sendingInsideNotify, false, "释放发送通知主面板时 state.sending 必须已先清为 false");
  assert.equal(sendStatus.textContent, "");
  composer.dispose();
  h.composerLoader.dispose();
}

async function verifyNewChatBindingQueueBusyAndRemoveReceipt(sessionObj) {
  // 11) 运行时契约：new-chat 切项目/切实例均先 bumpBinding 再 syncReceiptSelection；hasQueuedActionBusyForThread 按线程隔离
  {
    const newChatOrder = [];
    const projSelect = { value: "proj-2" };
    const backendSelect = { value: "claude:local", disabled: false };
    let curProject = "proj-1";
    let curBackend = "codex";
    let curInstanceId = "codex:local";
    const composer = { modelChoiceVersion: 0 };
    let creationDefaults = {};
    const ncLoader = openModules(
      ["dom", "popup", "select", "coreActions", "draftRestore", "promptPm", "skills", "render", "toolbar", "capabilities", "connection"],
      {
        paneRegistry: {
          readMainSessionState: () => ({ creating: true, selectedId: null }),
          readMainComposerState: () => composer,
          getMainPaneRef: key => (key === "projectSelect" ? projSelect : key === "backendSelect" ? backendSelect : null),
          getMainConversationPane: () => ({ bumpBinding: () => newChatOrder.push("bumpBinding") }),
        },
        creationState: {
          setCodexCreationDefaultsState: value => (creationDefaults = value),
          get creationBackend() {
            return curBackend;
          },
          get creationInstanceId() {
            return curInstanceId;
          },
          get creationProject() {
            return curProject;
          },
          assignCreationBackend: v => {
            curBackend = v;
          },
          setCreationInstanceId: v => {
            curInstanceId = v;
          },
          setCreationProject: v => {
            curProject = v;
          },
          refreshNewChatBranch: asyncNoop,
        },
        drafts: { snapshotDraft: emptyDraft },
        optionsState: { setSelectedGoal: noop, setSelectedSkills: noop, setModelChoiceVersion: value => (composer.modelChoiceVersion = value) },
        receiptRegistry: { syncReceiptSelection: () => newChatOrder.push("syncReceiptSelection") },
        connectionState: { stream: { readyState: 1 } },
        instances: {
          availableSessionInstances: () => [
            { id: "codex:local", backend: "codex", ready: true },
            { id: "claude:local", backend: "claude", ready: true },
          ],
          creationLocationText: () => "在本机创建会话",
        },
        shellState: { sessionTools: { updateContext: noop } },
      },
      createBaseDomGlobals(),
    );
    const ncMod = await ncLoader.importModule("features/composer/new-chat.js");
    ncMod.changeCreationProject();
    assert.equal(creationDefaults, null);
    assert.equal(composer.modelChoiceVersion, 0);
    assert.deepEqual(newChatOrder, ["bumpBinding", "syncReceiptSelection"], "changeCreationProject 必须先 bumpBinding 再 syncReceiptSelection");
    newChatOrder.length = 0;
    creationDefaults = {};
    ncMod.setCreationBackend("claude:local");
    assert.equal(creationDefaults, null);
    assert.equal(composer.modelChoiceVersion, 1);
    assert.deepEqual(newChatOrder, ["bumpBinding", "syncReceiptSelection"], "setCreationBackend 必须先 bumpBinding 再 syncReceiptSelection");
    ncLoader.dispose();
  }
  const queueBusyLoader = createHarnessModuleLoader({
    globals: createBaseDomGlobals(),
    mocks: mockModules([], { paneRegistry: { readMainSessionState: () => ({ selectedId: null }) } }),
  });
  const { queuedActionBusy, hasQueuedActionBusyForThread } = await queueBusyLoader.importModule("features/queue/state.js");
  queuedActionBusy.add("thread-a:msg-1");
  assert.equal(hasQueuedActionBusyForThread("thread-a"), true);
  assert.equal(hasQueuedActionBusyForThread("thread-b"), false);
  queuedActionBusy.clear();
  assert.equal(hasQueuedActionBusyForThread("thread-a"), false);
  queueBusyLoader.dispose();

  // 13) removeReceipt 清除待确认回执时同步通知主面板 handleReceiptChanged（避免双开时主面板卡在 pending-receipt）
  let removeNotifyCount = 0;
  const regLoader = openModules(
    ["dom"],
    {
      paneRegistry: {
        getMainConversationPane: () => ({
          threadId: "thread-a",
          state: { historyInitialized: true, creating: false },
          scheduleMessages: noop,
          handleReceiptChanged: () => {
            removeNotifyCount += 1;
          },
        }),
      },
      capabilities: { privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : "") },
      receiptContext: {
        receiptInView: r => r?.payload?.threadId === "thread-a",
        receiptOwnerKey: p => (p?.threadId ? `t:${p.threadId}` : null),
      },
    },
    createBaseDomGlobals(),
  );
  const regCoreState = await regLoader.importModule("core/state.js");
  regCoreState.setSession(sessionObj);
  const regMod = await regLoader.importModule("features/conversation/receipt-registry.js");
  const mockRec = {
    id: "rec-clear-1",
    deviceId: "dev-1",
    operationScope: "scope:dev-1",
    payload: { threadId: "thread-a" },
  };
  regMod.installReceipt(mockRec);
  const notifyBeforeRemove = removeNotifyCount;
  regMod.removeReceipt(mockRec);
  assert.equal(removeNotifyCount, notifyBeforeRemove + 1, "removeReceipt 清空 pending 后必须通知主面板刷新输入区");
  regLoader.dispose();
}

async function verifyGoalEditPerThreadIsolation(sessionObj) {
  // 14) 方案 B：goalEditPendings / goalEditDrafts 按 threadId Map 隔离，A 保留目标编辑草稿且 B 存在在途目标回执时双方完全独立无死按钮
  const goalStorage = new Map();
  const goalSessionStorage = {
    getItem: key => (goalStorage.has(key) ? goalStorage.get(key) : null),
    setItem: (key, val) => goalStorage.set(key, String(val)),
    removeItem: key => goalStorage.delete(key),
  };
  const goalThreads = {
    "thread-a": { id: "thread-a", goal: { objective: "目标 A 原文", status: "active", createdAt: 100 } },
    "thread-b": { id: "thread-b", goal: { objective: "目标 B 原文", status: "active", createdAt: 200 } },
  };
  let activeGoalThreadId = "thread-a";
  const goalApiCalls = [];
  const goalNotices = [];

  let activeGoalDialog = null;
  const goalRoot = makeEl("div", "goal-area");
  const goalLoader = openModules(
    ["coreActions", "capabilities"],
    {
      button: {
        createButton: ({ label = "", accessibleLabel = "", onClick = noop, className = "" } = {}) =>
          makeBtn(label, accessibleLabel || label, onClick, className),
      },
      dialog: {
        createModalDialog: ({ className = "" } = {}) => {
          const dialog = makeEl("dialog", className);
          const title = makeEl("h2");
          const body = makeEl("div");
          const foot = makeEl("div");
          dialog.append(title, body, foot);
          dialog.close = () => {
            dialog.open = false;
            activeGoalDialog = null;
          };
          return {
            dialog,
            title,
            body,
            foot,
            open: () => {
              dialog.open = true;
              activeGoalDialog = dialog;
            },
            close: () => {
              dialog.close();
            },
          };
        },
      },
      dom: {
        $: sel => (sel === "#goal-edit-dialog" || sel === ".goal-edit-dialog" || sel === "dialog.goal-edit-dialog" ? activeGoalDialog : null),
        button: (text, label, action, cls = "") => makeBtn(text, label, action, cls),
        element: (tag, cls = "", text = "") => makeEl(tag, cls, text),
      },
      icons: { icon: name => makeEl(`icon-${name}`) },
      input: {
        createTextarea: ({ value = "", className = "" } = {}) => {
          const ta = makeEl("textarea", className);
          ta.value = value;
          return ta;
        },
      },
      notice: { notice: (msg, err) => goalNotices.push({ msg, err: Boolean(err) }) },
      paneRegistry: {
        getMainPaneRef: name => (name === "goalArea" ? goalRoot : null),
        readMainSessionState: () => ({
          selectedId: activeGoalThreadId,
          thread: goalThreads[activeGoalThreadId] || null,
        }),
      },
      util: { randomId: () => `goal-req-${goalApiCalls.length + 1}` },
      format: { formatDuration: () => "1s", formatExactTokenCount: () => "0", formatTokenCount: () => "0" },
      api: {
        api: (path, payload, id) => {
          const d = deferred();
          goalApiCalls.push({ path, payload, id, deferred: d });
          return d.promise;
        },
        operationErrorState: () => "unknown",
      },
      composerRules: { SLASH_COMMAND_ALIASES: {} },
      sendState: { pendingFeedbackReady: rec => rec?.state === "unknown" },
      receiptContext: { receiptNotice: (_rec, msg, err) => goalNotices.push({ msg, err: Boolean(err) }) },
      threadCache: { currentThreadDisplay: () => goalThreads[activeGoalThreadId] || null },
    },
    createBaseDomGlobals({
      window: { innerWidth: 1280, innerHeight: 800 },
      document: { hidden: false },
      sessionStorage: goalSessionStorage,
    }),
  );

  const goalCoreState = await goalLoader.importModule("core/state.js");
  goalCoreState.setSession(sessionObj);
  goalCoreState.setConnected(true);
  goalCoreState.setPageLeaving(false);
  const goalStateMod = await goalLoader.importModule("features/goal/state.js");
  const goalStatusMod = await goalLoader.importModule("features/goal/status.js");
  const goalCtrl = goalStatusMod.createGoalStatusController({
    root: goalRoot,
    capabilities: { fullGoalControls: true },
  });
  registerCleanup(() => goalCtrl.dispose());

  // 会话 A 打开编辑保留草稿 -> 切到会话 B 发起暂停（在途 pending）-> 切回会话 A 独立提交编辑并互不覆盖
  goalStateMod.setGoalEditDraftFor("thread-a", {
    threadId: "thread-a",
    baseline: { objective: "目标 A 原文", status: "active", createdAt: 100 },
    objective: "目标 A 修改后",
  });
  activeGoalThreadId = "thread-b";
  goalCtrl.render();
  const pauseBBtn = goalRoot.querySelector('button[aria-label="暂停目标"]');
  assert.ok(pauseBBtn, "会话 B 目标卡应渲染暂停目标按钮");
  pauseBBtn.click();
  await settle();
  assert.equal(goalApiCalls.length, 1, "会话 A 保留未提交草稿不得阻塞会话 B 发起暂停目标");
  assert.equal(goalApiCalls[0].payload.threadId, "thread-b");
  assert.ok(goalStateMod.goalEditPendingFor("thread-b"), "会话 B 应拥有独立 goalEditPending");
  assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null, "会话 B 的目标操作不得污染会话 A");

  activeGoalThreadId = "thread-a";
  goalCtrl.render();
  const editABtn = goalRoot.querySelector('button[aria-label="继续编辑目标"]');
  assert.ok(editABtn, "会话 A 目标卡应渲染继续编辑目标按钮");
  editABtn.click();
  assert.ok(activeGoalDialog, "点击继续编辑目标应打开编辑模态框");
  const saveABtn = activeGoalDialog.querySelector('button[aria-label="保存目标内容"]');
  assert.ok(saveABtn, "编辑模态框应包含保存按钮");
  saveABtn.click();
  await settle();
  assert.equal(goalApiCalls.length, 2, "会话 B 存在在途 goalEditPending 时，会话 A 仍应独立提交目标编辑而非静默失效");
  assert.equal(goalApiCalls[1].payload.threadId, "thread-a");
  assert.equal(goalApiCalls[1].payload.objective, "目标 A 修改后");
  assert.ok(goalStateMod.goalEditPendingFor("thread-a") && goalStateMod.goalEditPendingFor("thread-b"), "两个会话的待确认目标回执应同时持久化共存，互不覆盖");
  const persistedGoalPendings = JSON.parse(goalStorage.get("elves-goal-edit-pending") || "[]");
  assert.equal(persistedGoalPendings.length, 2, "sessionStorage 应持久化两条按线程隔离的目标回执");

  // 会话 A 完成不影响会话 B 的待确认回执
  goalApiCalls[1].deferred.resolve({
    requestId: goalApiCalls[1].id,
    state: "completed",
    result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "active", createdAt: 100 } },
  });
  await settle();
  await settle();
  assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null);
  assert.equal(goalStateMod.goalEditDraftFor("thread-a"), null);
  assert.ok(goalStateMod.goalEditPendingFor("thread-b"), "会话 A 结案不得误清会话 B 的在途目标回执");

  // 会话 B 结案
  goalApiCalls[0].deferred.resolve({
    requestId: goalApiCalls[0].id,
    state: "completed",
    result: { threadId: "thread-b", goal: { objective: "目标 B 原文", status: "paused", createdAt: 200 } },
  });
  await settle();
  await settle();
  assert.equal(goalStateMod.goalEditPendingFor("thread-b"), null);
  assert.equal(goalStorage.has("elves-goal-edit-pending"), false);

  // 15) 查回执在途 -> 解锁 -> 立即新提交进入 pending：新回执查询不得被旧在途查回执短路劫持
  const rec1 = {
    id: "goal-old-1",
    deviceId: sessionObj.device.id,
    state: "unknown",
    payload: {
      threadId: "thread-a",
      operation: "pause",
      objective: "目标 A 修改后",
      expectedCreatedAt: 100,
      expectedObjective: "目标 A 修改后",
      expectedStatus: "active",
    },
  };
  goalStateMod.setGoalEditPendingFor("thread-a", rec1);
  activeGoalThreadId = "thread-a";
  activeGoalDialog?.close();
  goalCtrl.render();
  const inspectBtn = goalRoot.querySelector('button[aria-label="核对目标操作回执"]');
  assert.ok(inspectBtn, "待核对目标卡应渲染核对按钮");
  inspectBtn.click();
  goalCtrl.render();
  assert.ok(activeGoalDialog, "点击核对按钮应打开回执核对模态框");
  const checkBtn = activeGoalDialog.querySelector('button[aria-label="只查询目标操作回执，不会重复提交"]');
  assert.ok(checkBtn, "模态框应包含查回执按钮");
  checkBtn.click();
  const oldPollIdx = goalApiCalls.length - 1;
  assert.equal(goalApiCalls[oldPollIdx].path, "/api/receipts/goal-old-1");
  // 在旧查回执尚在途时解锁并立即写入新 pending 记录
  goalStateMod.setGoalEditPendingFor("thread-a", null);
  assert.equal(goalStateMod.goalEditReceiptRequestFor("thread-a"), null, "清空 pending 时须同步清理作废的在途查回执请求");
  const rec2 = { ...rec1, id: "goal-new-2", state: "pending" };
  goalStateMod.setGoalEditPendingFor("thread-a", rec2);
  goalStatusMod.resumePendingGoalEditReceipts();
  await settle();
  const newPollIdx = goalApiCalls.length - 1;
  assert.equal(goalApiCalls[newPollIdx].path, "/api/receipts/goal-new-2", "新回执必须发出自身查询而非复用已作废的旧查回执 Promise");
  goalApiCalls[oldPollIdx].deferred.resolve({ requestId: "goal-old-1", state: "completed", result: {} });
  goalApiCalls[newPollIdx].deferred.resolve({
    requestId: "goal-new-2",
    state: "completed",
    result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "paused", createdAt: 100 } },
  });
  await settle();
  await settle();
  assert.equal(goalStateMod.goalEditPendingFor("thread-a"), null);
  goalCtrl.dispose();
}

function createSendingSession() {
  return {
    device: { id: "dev-1", createdAtMs: 1 },
    readOnly: false,
    capabilities: {
      queueSendRecovery: true,
      promptOptimization: true,
      projectlessCreation: true,
      sessionPermissions: false,
      fastMode: false,
      serviceFastMode: false,
      quotedReferences: true,
    },
  };
}

test("跨会话发送：切走后不串发送状态，切回原会话恢复保护", async () => {
  const h = await createSendingIsolationHarness(createSendingSession());
  await verifyConcurrentSendingAndSlowReceipts(h);
});

test("跨会话发送：新建会话绑定、排队忙态与移除回执", async () => {
  await verifyNewChatBindingQueueBusyAndRemoveReceipt(createSendingSession());
});

test("跨会话发送：每个会话独立编辑目标", async () => {
  await verifyGoalEditPerThreadIsolation(createSendingSession());
});

async function verifySlowCreateReceiptAutoSelect(sessionObj) {
  // 1) 新建会话慢回执查回执期间切走再切回原新建页（selectionVersion 自增）仍自动切入新会话
  const selectedCreated = [];
  const pendingApiCalls = [];
  let mainState = { selectedId: null, creating: true, selectionToken: "tok-1", selectionVersion: 1, goalVersion: 1 };
  let activePendingRec = null;

  const receiptOwnerKey = payload => {
    if (payload?.threadId) return JSON.stringify(["thread", payload.threadId]);
    if (!payload || !("projectId" in payload || "backend" in payload)) return null;
    return JSON.stringify(["new", payload.backend || "codex", payload.instanceId || "codex:local", payload.projectId || ""]);
  };

  const pendingLoader = openModules(
    ["coreActions", "draftRestore", "scheduledMessage", "goalState", "queue", "queuedEditRecovery", "queuedEdit", "sentDisplay"],
    {
      recoveryStore: { recoveryStorageMessage: e => e?.message || "err" },
      paneRegistry: { readMainSessionState: () => mainState },
      stores: { recoveryStore: { activate: asyncNoop, put: asyncNoop } },
      util: { randomId: () => "req-create-1" },
      api: {
        api: (path, payload, id) => {
          const d = deferred();
          pendingApiCalls.push({ path, payload, id, deferred: d });
          return d.promise;
        },
      },
      drafts: {
        smallInputStorageRecord: () => true,
        snapshotDraft: () => ({ text: "hello", skills: [], attachments: [], quotes: [], goalMode: null }),
      },
      newChatSettings: {
        selectCreatedThread: async id => {
          selectedCreated.push(id);
        },
      },
      fork: { validForkResult: () => true },
      pendingState: { confirmPendingSend: async () => null },
      pendingStore: {
        savePending: rec => {
          activePendingRec = rec || null;
        },
      },
      receiptContext: {
        receiptSurface: "main",
        receiptOwnerKey,
        receiptInView: rec => {
          const target = mainState.selectedId
            ? { threadId: mainState.selectedId }
            : mainState.creating
              ? {
                  backend: pendingCreationState.creationBackend,
                  instanceId: pendingCreationState.creationInstanceId,
                  projectId: pendingCreationState.creationProject,
                }
              : null;
          return receiptOwnerKey(rec?.payload) === receiptOwnerKey(target);
        },
        captureReceiptOwner: payload => ({
          payload,
          deviceId: sessionObj.device.id,
          operationScope: "scope-r1",
          receiptSurface: "main",
        }),
        beginReceiptActivity: () => {
          const f = () => {};
          f.rebind = () => {};
          return f;
        },
      },
      receiptRegistry: {
        receiptById: id => (activePendingRec?.id === id ? activePendingRec : null),
        reserveReceipt: () => noop,
      },
      composerSubmission: { applyGoalComposerReceipt: async () => "completed" },
      messageEdit: { applyAcceptedMessageEdit: () => null, noteLocalMessageEditFailed: () => false },
      queueState: { queuedEditActions: new Set() },
      capabilities: { privateInputScope: () => "scope-r1" },
    },
    createBaseDomGlobals(),
  );

  const pendingCoreState = await pendingLoader.importModule("core/state.js");
  const pendingCreationState = await pendingLoader.importModule("features/composer/creation-state.js");
  const pendingMod = await pendingLoader.importModule("features/conversation/pending.js");

  pendingCoreState.setSession(sessionObj);
  pendingCoreState.setConnected(true);
  pendingCreationState.setCreationProject("proj-1");
  pendingCreationState.assignCreationBackend("codex");
  pendingCreationState.setCreationInstanceId("codex:local");

  const createRec = {
    id: "slow-create-1",
    action: "create",
    deviceId: sessionObj.device.id,
    operationScope: "scope-r1",
    receiptSurface: "main",
    selectionToken: "tok-1",
    payload: { projectId: "proj-1", backend: "codex", instanceId: "codex:local", prompt: "hi" },
  };
  activePendingRec = createRec;
  const pollPromise = pendingMod.resolvePending(createRec);
  assert.equal(pendingApiCalls.length, 1);
  // 查回执在途时切到会话 B 再切回原新建页：selectionToken 与 selectionVersion 均改变
  mainState = { ...mainState, selectedId: "thread-b", creating: false, selectionToken: "tok-2", selectionVersion: 2 };
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-3", selectionVersion: 3 };
  pendingApiCalls[0].deferred.resolve({
    requestId: "slow-create-1",
    state: "completed",
    result: { threadId: "created-thread-1", turnId: "turn-1" },
  });
  await pollPromise;
  assert.deepEqual(selectedCreated, ["created-thread-1"], "慢回执查回执在途期间切走再切回原新建页时，仍应自动切入新建会话而非滞留空白新建页");

  // 兄弟路径：mutate("create") 失败但已建出 threadId，在途切走再切回原新建页仍切入；停留在其他项目则不误切
  const mutatePromise1 = pendingMod.mutate("create", {
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    prompt: "hi",
  });
  mainState = { ...mainState, selectedId: "thread-b", creating: false, selectionToken: "tok-4", selectionVersion: 4 };
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-5", selectionVersion: 5 };
  pendingApiCalls[1].deferred.resolve({
    requestId: pendingApiCalls[1].id,
    state: "failed",
    result: { threadId: "created-on-fail-1", message: "首轮失败" },
  });
  await assert.rejects(mutatePromise1, /首轮失败/);
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"], "mutate(create) 在途切走再切回原新建页时，失败但已建出 threadId 仍应切入");

  const mutatePromise2 = pendingMod.mutate("create", {
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    prompt: "hi",
  });
  pendingCreationState.setCreationProject("proj-2");
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-6", selectionVersion: 6 };
  pendingApiCalls[2].deferred.resolve({
    requestId: pendingApiCalls[2].id,
    state: "failed",
    result: { threadId: "created-on-fail-2", message: "首轮失败2" },
  });
  await assert.rejects(mutatePromise2, /首轮失败2/);
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"], "切去其他项目的新建页时不得误强切入原项目新建的会话");
  pendingLoader.dispose();
}

async function verifyQueueReorderAndCompactionFailureIsolation(sessionObj) {
  // 2) 队列重排预览按 threadId 隔离 + 3) 主面板重绘不打断侧边面板队列拖拽
  const mainQueuedArea = makeEl("div");
  const sideQueuedArea = makeEl("div");
  const mainPaneObj = {
    id: "main",
    primaryMain: true,
    threadId: "thread-a",
    state: { thread: { id: "thread-a", queuedMessages: [{ id: "a1" }, { id: "a2" }] } },
  };
  const sidePaneObj = {
    id: "side-b",
    primaryMain: false,
    threadId: "thread-b",
    disposed: false,
    state: { thread: { id: "thread-b", queuedMessages: [{ id: "b1" }, { id: "b2" }] } },
    composer: { refs: { queuedArea: sideQueuedArea }, state: {}, updateComposer() {} },
    isActiveThread: () => true,
  };
  let dragFinishedCount = 0;

  const queueLoader = openModules(
    ["attachments", "notice", "sendTiming", "compaction", "pendingState", "receiptRegistry", "messageEdit", "queuedEdit", "sentDisplay"],
    {
      dom: { element: tag => makeEl(tag), button: () => makeEl("button") },
      icons: { icon: () => makeEl("svg") },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: "thread-a", thread: mainPaneObj.state.thread, queueVersion: 1 }),
        getMainPaneRef: name => (name === "queuedArea" ? mainQueuedArea : null),
      },
      receiptContext: { receiptActivityForThread: () => ({ busy: false, stopping: false, sending: null }) },
      capabilities: { isActiveThread: () => true },
      threadCache: { currentThreadDisplay: () => mainPaneObj.state.thread },
    },
    createBaseDomGlobals({ document: { removeEventListener: noop } }),
  );
  const queueCoreState = await queueLoader.importModule("core/state.js");
  queueCoreState.setSession(sessionObj);
  queueCoreState.setConnected(true);
  queueCoreState.setBusy(false);
  queueCoreState.setStopping(false);
  const queueStateMod = await queueLoader.importModule("features/queue/state.js");
  const queueMod = await queueLoader.importModule("features/queue/queue.js");

  // 并发设置会话 A 与会话 B 的重排预览：互不覆盖
  queueStateMod.setQueueReorderFor("thread-a", {
    threadId: "thread-a",
    deviceId: sessionObj.device.id,
    expectedMessageIds: ["a1", "a2"],
    messageIds: ["a2", "a1"],
  });
  queueStateMod.setQueueReorderFor("thread-b", {
    threadId: "thread-b",
    deviceId: sessionObj.device.id,
    expectedMessageIds: ["b1", "b2"],
    messageIds: ["b2", "b1"],
  });
  assert.deepEqual(
    queueMod.queueDisplayMessages([{ id: "a1" }, { id: "a2" }], mainPaneObj).map(m => m.id),
    ["a2", "a1"],
    "侧边会话 B 写入重排预览后，主面板会话 A 的重排预览顺序不得回弹",
  );
  assert.deepEqual(
    queueMod.queueDisplayMessages([{ id: "b1" }, { id: "b2" }], sidePaneObj).map(m => m.id),
    ["b2", "b1"],
    "侧边会话 B 的重排预览顺序应独立生效",
  );

  // 侧边面板会话 B 正在拖拽队列，主面板会话 A 重绘队列区不得中断 B 的拖拽
  const sideDrag = createActiveQueueDrag(sidePaneObj, "thread-b", ["b1", "b2"], ["b2", "b1"]);
  queueStateMod.setQueueDrag(sideDrag);
  queueMod.renderQueueArea(mainQueuedArea, mainPaneObj);
  assert.equal(queueStateMod.queueDrag, sideDrag, "主面板重绘会话 A 队列区不得强行中断侧边面板会话 B 的队列拖拽");
  // 侧边面板 B 自身重绘才会正常终止拖拽
  queueMod.renderQueueArea(sideQueuedArea, sidePaneObj);
  assert.equal(queueStateMod.queueDrag, null, "拖拽所属侧边面板 B 自身队列重绘时应正常取消拖拽");
  assert.equal(dragFinishedCount, 0);
  queueLoader.dispose();

  // 4) 会话 A 压缩失败期间切到会话 B：错误提示不串显到 B，切回 A 后由 receiptNotice 补显
  const shownNotices = [];
  let activeCompactionThread = "thread-a";
  const compStorage = createMemoryStorage();
  const compApiCalls = [];

  const compLoader = openModules(
    ["dialog", "coreActions", "modelIdentity", "sendState", "threadCache"],
    {
      button: { createButton: () => makeEl("button") },
      dom: { element: tag => makeEl(tag) },
      notice: {
        notice: (msg, err, ownerFn) => {
          shownNotices.push({ msg, err, ownerFn, atThread: activeCompactionThread });
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: activeCompactionThread, creating: false, selectionVersion: 1 }),
      },
      util: { randomId: () => "compact-r1" },
      api: {
        api: (path, payload, id) => {
          const d = deferred();
          compApiCalls.push({ path, payload, id, deferred: d });
          return d.promise;
        },
      },
      capabilities: { privateInputScope: () => "scope-r1" },
    },
    {
      document: { hidden: false, querySelector: () => ({ hidden: false }) },
      sessionStorage: compStorage,
      location: { pathname: "/", search: "", hash: "" },
    },
  );
  const compCoreState = await compLoader.importModule("core/state.js");
  const compCreationState = await compLoader.importModule("features/composer/creation-state.js");
  const compReceiptCtx = await compLoader.importModule("features/conversation/receipt-context.js");
  const compMod = await compLoader.importModule("features/conversation/compaction.js");
  initCodexCoreAndCreationState(compCoreState, compCreationState, sessionObj);

  const compPromise = compMod.compactContextForThread("thread-a", { id: "thread-a", compaction: null });
  // 压缩请求在途时切到会话 B
  activeCompactionThread = "thread-b";
  compApiCalls[0].deferred.reject(new Error("会话 A 压缩超时失败"));
  await compPromise;
  assert.equal(shownNotices.length, 0, "切到会话 B 后不得弹出原会话 A 的压缩失败提示");
  // 切回会话 A 后由 syncReceiptNotices 补显
  activeCompactionThread = "thread-a";
  compReceiptCtx.syncReceiptNotices();
  assert.equal(shownNotices.length, 1, "切回会话 A 后应补显延迟的压缩失败提示");
  assert.equal(shownNotices[0].msg, "会话 A 压缩超时失败");
  assert.equal(shownNotices[0].atThread, "thread-a");
}

test("跨会话：慢回执返回后切回自动进入新建会话", async () => {
  const sessionObj = { device: { id: "dev-r1" }, capabilities: {} };
  await verifySlowCreateReceiptAutoSelect(sessionObj);
});

test("跨会话：队列重排与压缩失败按面板隔离", async () => {
  const sessionObj = { device: { id: "dev-r1" }, capabilities: {} };
  await verifyQueueReorderAndCompactionFailureIsolation(sessionObj);
});

function isolatedCodexSession() {
  return {
    device: { id: "dev-r2" },
    allowApprovals: false,
    claudeAllowApprovals: true,
    antigravityAllowApprovals: true,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };
}

test("跨会话隔离：按目标后端判断审批权限", async () => {
  const sessionObj = isolatedCodexSession();
  // 1) approvalsAllowed(target) 按目标会话后端独立判定，不随主面板 Codex 状态误禁侧边 AGY/Claude 审批
  const capLoader = openModules(["dom", "relatedState", "related"], {
    paneRegistry: {
      readMainSessionState: () => ({
        creating: false,
        selectedId: "codex-main",
        thread: { id: "codex-main", backend: "codex" },
      }),
    },
  });
  const capCoreState = await capLoader.importModule("core/state.js");
  const capCreationState = await capLoader.importModule("features/composer/creation-state.js");
  const capMod = await capLoader.importModule("features/session/capabilities.js");
  capCoreState.setSession(sessionObj);
  capCreationState.assignCreationBackend("codex");

  assert.equal(capMod.approvalsAllowed(), false, "无参调用保持主面板 Codex 判定结果");
  assert.equal(
    capMod.approvalsAllowed({ id: "antigravity-side-1", backend: "antigravity" }),
    true,
    "主面板在 Codex 时，侧边 Antigravity 会话仍应独立读取 antigravityAllowApprovals",
  );
  assert.equal(capMod.approvalsAllowed("antigravity-side-1"), true, "仅传 threadId 时也能识别 Antigravity 审批权限");
  assert.equal(
    capMod.approvalsAllowed({ id: "claude-00000000-0000-0000-0000-000000000001", backend: "claude" }),
    true,
    "主面板在 Codex 时，侧边 Claude 会话应独立读取 claudeAllowApprovals",
  );
  capLoader.dispose();
});

test("跨会话隔离：销毁与隐藏面板的队列拖动互不干扰", async () => {
  const sessionObj = isolatedCodexSession();
  // 2) queueReorderAvailable 与 finishQueueDrag 拒绝已销毁/隐藏面板，且 reloadQueue 失败按归属隔离并忽略 AbortError
  const queueNotices = [];
  const queueMutates = [];
  let mainThreadSelected = "thread-b";
  const disposedSidePane = {
    id: "side-a",
    primaryMain: false,
    threadId: "thread-a",
    disposed: true,
    visible: false,
    state: { thread: { id: "thread-a", queuedMessages: [{ id: "m1" }, { id: "m2" }] }, queueVersion: 1 },
    isActiveThread: () => true,
    reloadQueue: () => Promise.reject(Object.assign(new Error("切换会话"), { name: "AbortError" })),
  };
  const liveHiddenSidePane = {
    id: "side-hidden-a",
    primaryMain: false,
    threadId: "thread-a",
    disposed: false,
    visible: false,
    state: {
      threadId: "thread-a",
      thread: { id: "thread-a", queuedMessages: [{ id: "m1" }, { id: "m2" }] },
      queueVersion: 2,
    },
    isActiveThread: () => true,
    isVisible: () => false,
    reloadQueue: () => Promise.reject(new Error("网络抖动")),
    applyQueueSnapshot: () => ({ needsReload: true }),
  };

  const qLoader = openModules(
    ["attachments", "sendTiming", "compaction", "pendingState", "receiptRegistry", "messageEdit", "queuedEdit", "sentDisplay"],
    {
      dom: {
        element: (tag, cls, text) => makeEl(tag, cls, text),
        button: (text, label, action, cls) => makeBtn(text, label, action, cls),
      },
      icons: { icon: () => makeEl("svg") },
      notice: {
        notice: (msg, err) => {
          queueNotices.push({ msg, err, at: mainThreadSelected });
        },
      },
      coreActions: {
        mutate: (...args) => {
          queueMutates.push(args);
          return Promise.resolve({});
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({
          selectedId: mainThreadSelected,
          creating: false,
          thread: { id: mainThreadSelected, queuedMessages: [] },
          queueVersion: 1,
        }),
        getConversationPanesForThread: id => (id === "thread-a" ? [liveHiddenSidePane] : []),
      },
      capabilities: { isActiveThread: () => true, privateInputScope: () => "scope-r2" },
      sidebar: { applySidebarThreadQueue: () => false },
    },
    createBaseDomGlobals({
      document: {
        hidden: false,
        querySelector: sel => (sel === "#app > .initial-loading" ? null : { hidden: false }),
        removeEventListener: noop,
      },
      location: { pathname: "/", search: "", hash: "" },
    }),
  );
  const qCoreState = await qLoader.importModule("core/state.js");
  const qCreationState = await qLoader.importModule("features/composer/creation-state.js");
  const qReceiptCtx = await qLoader.importModule("features/conversation/receipt-context.js");
  const qStateMod = await qLoader.importModule("features/queue/state.js");
  const qMod = await qLoader.importModule("features/queue/queue.js");

  initCodexCoreAndCreationState(qCoreState, qCreationState, sessionObj);

  for (const [pane, message] of [
    [disposedSidePane, "已销毁侧边面板必须禁用队列排序"],
    [liveHiddenSidePane, "隐藏态侧边面板必须禁用队列排序"],
  ]) {
    const area = makeEl("div");
    qMod.renderQueueArea(area, pane);
    assert.equal(area.querySelector(".queued-drag-handle")?.disabled, true, message);
  }

  function finishDrag(pane) {
    qStateMod.setQueueDrag(createActiveQueueDrag(pane, "thread-a", ["m1", "m2"], ["m2", "m1"]));
    qMod.finishQueueDrag({ commit: true, render: true });
  }
  finishDrag(disposedSidePane);
  assert.equal(queueMutates.length, 0, "已销毁面板结束拖拽时不得提交 reorderQueued 写请求");
  assert.equal(qStateMod.queueDrag, null, "finishQueueDrag 应清理全局 queueDrag");
  finishDrag(liveHiddenSidePane);
  assert.equal(queueMutates.length, 0, "隐藏态面板结束拖拽时也不得提交 reorderQueued 写请求");

  // 隐藏侧边面板 A 回退 reloadQueue 失败时不得在主面板 B 弹出红字，切回 A 后补显
  qMod.applyQueueReorderResult("thread-a", { queuedMessages: [{ id: "m1" }, { id: "m2" }] }, -1, liveHiddenSidePane);
  await settle();
  assert.equal(queueNotices.length, 0, "隐藏侧边面板 A 的 reloadQueue 失败不得串显到当前会话 B");
  mainThreadSelected = "thread-a";
  qReceiptCtx.syncReceiptNotices();
  assert.equal(queueNotices.length, 1, "切回会话 A 后应补显延迟的队列同步失败提示");
  assert.match(queueNotices[0].msg, /队列顺序同步失败：网络抖动/);

  // AbortError 中止错误静默忽略不弹提示
  queueNotices.length = 0;
  const abortPane = {
    ...liveHiddenSidePane,
    reloadQueue: () => Promise.reject(Object.assign(new Error("切换会话"), { name: "AbortError" })),
  };
  qMod.applyQueueRead("thread-a", { queuedMessages: [{ id: "m1" }] }, 999, abortPane);
  await settle();
  assert.equal(queueNotices.length, 0, "切会话中止 reloadQueue 产生的 AbortError 不得弹出错误提示");
  qLoader.dispose();
});

test("跨会话隔离：重读期间切会话不回填旧压缩状态", async () => {
  const sessionObj = isolatedCodexSession();
  // 3) recoverCompaction 在 reloadThread 期间切会话后不得把原会话状态提示串显到新会话
  const compNotices = [];
  let compSelected = "thread-a";
  let resolveReload;
  let reloadCalled = 0;
  const compLoader = openModules(
    ["dialog", "api", "modelIdentity", "threadCache"],
    {
      button: {
        createButton: ({ label = "", accessibleLabel = "", onClick = noop, className = "" } = {}) => {
          const b = makeBtn(label, accessibleLabel || label, onClick, className);
          return b;
        },
      },
      dom: { element: (tag, cls, text) => makeEl(tag, cls, text) },
      notice: {
        notice: (msg, err) => {
          compNotices.push({ msg, err, at: compSelected });
        },
      },
      coreActions: {
        reloadThread: () => {
          reloadCalled += 1;
          return new Promise(res => {
            resolveReload = res;
          });
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: compSelected, creating: false, selectionVersion: 1 }),
      },
      util: { randomId: () => "c-r2" },
      sendState: { pendingFeedbackReady: () => true },
      capabilities: { privateInputScope: () => "scope-r2" },
    },
    {
      document: { hidden: false, querySelector: () => ({ hidden: false }) },
      sessionStorage: createMemoryStorage(),
      location: { pathname: "/", search: "", hash: "" },
    },
  );
  const compCoreState = await compLoader.importModule("core/state.js");
  const compCreationState = await compLoader.importModule("features/composer/creation-state.js");
  await compLoader.importModule("features/conversation/receipt-context.js");
  const compMod = await compLoader.importModule("features/conversation/compaction.js");
  initCodexCoreAndCreationState(compCoreState, compCreationState, sessionObj);

  const bannerRoot = makeEl("div");
  const recoverCompRecord = {
    threadId: "thread-a",
    state: "unknown",
    receiptId: "r-recover-a",
    deviceId: sessionObj.device.id,
  };
  compMod.compactions.set("thread-a", recoverCompRecord);
  compMod.renderCompactionBanner(bannerRoot, "thread-a", recoverCompRecord);
  const reloadCompBtn = bannerRoot.querySelectorAll("button").find(b => b.textContent === "重新读取");
  assert.ok(reloadCompBtn, "renderCompactionBanner 应渲染触发 recoverCompaction 的重新读取按钮");
  reloadCompBtn.click();
  assert.equal(reloadCalled, 1, "点击重新读取按钮应调用 reloadThread");
  compSelected = "thread-b";
  resolveReload();
  await settle();
  await settle();
  assert.equal(compNotices.length, 0, "recoverCompaction 等待 reloadThread 期间切去会话 B，不得在 B 弹出 A 的压缩状态提示");
});

async function verifyTransportAndModelCatalogArchZeroing() {
  // 1) 传输在线但 Codex 离线、AGY/Claude 在线：主面板切去 Codex 时 connected=false，但 AGY/Claude 侧边面板与全局新建保持在线；反向亦然
  const sess = {
    device: { id: "dev-arch" },
    serviceConnected: false,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };
  const capLoader = openModules(["dom", "relatedState", "related"], {
    paneRegistry: { readMainSessionState: () => ({ creating: true, selectedId: null, thread: null }) },
  });
  const capCoreState = await capLoader.importModule("core/state.js");
  const capCreationState = await capLoader.importModule("features/composer/creation-state.js");
  const capMod = await capLoader.importModule("features/session/capabilities.js");

  capCoreState.setSession(sess);
  capCoreState.setConnected(false);
  capCoreState.setTransportConnected(true);
  capCreationState.assignCreationBackend("codex");

  assert.equal(capMod.backendConnected("codex"), false, "Codex 离线时 codex 面板应为离线");
  assert.equal(
    capMod.backendConnected({ id: "antigravity-side-1", backend: "antigravity" }),
    true,
    "主面板切去离线 Codex 时，在线 Antigravity 侧边面板不得被全局 connected=false 锁死",
  );
  assert.equal(capMod.backendConnected("claude-00000000-0000-0000-0000-000000000001"), true, "主面板切去离线 Codex 时，在线 Claude 侧边面板不得被锁死");
  assert.equal(capMod.anyBackendConnected(), true, "任一后端在线时全局新建与侧栏仍保持可用");

  // 反向：主面板切到在线 Antigravity（connected=true），离线 Codex 侧边面板仍严格保持离线
  capCreationState.assignCreationBackend("antigravity");
  capCoreState.setConnected(true);
  assert.equal(capMod.backendConnected({ id: "codex-side-1", backend: "codex" }), false, "主面板切回在线 Antigravity 时，离线 Codex 侧边面板不得错误解锁");

  // 传输层断开时全部后端一律离线
  capCoreState.setTransportConnected(false);
  assert.equal(capMod.backendConnected("antigravity"), false, "传输层断线时所有后端必须离线");
  assert.equal(capMod.anyBackendConnected(), false, "传输层断线时全局在线态必须为 false");
  capLoader.dispose();

  // 2) 按实例隔离模型目录：主面板切到 Claude 加载 Claude 模型，侧边 Codex 面板独立加载 Codex 模型互不覆写，且 modelForId 按列表精准匹配
  const apiModelCalls = [];
  let mainInst = "claude:wsl-us";
  let mainBack = "claude";
  let needsRefresh = false;

  const modelLoader = openModules(["dom", "permissions", "coreActions", "skills", "threadCache", "threadDisplay", "deletionState"], {
    paneRegistry: {
      readMainSessionState: () => ({ selectedId: "claude-main", creating: false }),
      readMainComposerState: () => ({ selectedEffort: "" }),
    },
    api: {
      api: async (path, payload) => {
        apiModelCalls.push({ path, payload });
        if (payload.backend === "codex")
          return {
            data: [{ model: "gpt-5.4", displayName: "GPT 5.4", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
            defaultModel: "gpt-5.4",
            defaultReasoningEffort: "high",
            fastModeAvailability: { available: true },
            fastModelAliases: ["gpt-5.4"],
          };
        return {
          data: [
            {
              model: "claude-sonnet-4-6",
              resolvedModel: "claude-sonnet-4-6-2026",
              displayName: "Sonnet 4.6",
              supportedReasoningEfforts: [{ reasoningEffort: "max" }],
            },
          ],
          defaultModel: "claude-sonnet-4-6",
          defaultReasoningEffort: "max",
        };
      },
    },
    catalogResource: { awaitCatalogReplacement: async p => p },
    skillCatalog: {
      catalogFallbackMs: 600_000,
      catalogRetryMs: 10_000,
      catalogWithinMaxAge: v => Boolean(v?.loadedAt > 0),
      catalogNeedsRefresh: () => needsRefresh,
    },
    capabilities: {
      activeBackend: () => mainBack,
      antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
      claudeThreadId: id => String(id || "").startsWith("claude-"),
      isClaude: () => mainBack === "claude",
      privateInputScope: () => "scope-arch",
    },
    instances: { activeInstanceId: () => mainInst },
  });

  const modelCoreState = await modelLoader.importModule("core/state.js");
  const modelCreationState = await modelLoader.importModule("features/composer/creation-state.js");
  const optionsStateMod = await modelLoader.importModule("features/composer/options-state.js");
  const modelCatalogMod = await modelLoader.importModule("features/composer/model-catalog.js");
  const modelsMod = await modelLoader.importModule("features/composer/models.js");

  modelCoreState.setSession({
    device: { id: "dev-arch", createdAtMs: 1 },
    capabilities: { fastMode: true, serviceFastMode: true },
  });
  modelCoreState.setNativeConnectionVersion(7);
  modelCreationState.setCreationProject("");

  optionsStateMod.setModelsScope("claude:wsl-us");
  await modelsMod.loadModels(true);
  // 主面板在 Claude，侧边 Codex 面板独立加载 codex:local
  await modelsMod.loadModels(true, {
    context: { backend: "codex", instanceId: "codex:local", threadId: "codex-side-1" },
  });

  const mainCatalog = modelCatalogMod.readModelCatalogForInstance("claude:wsl-us");
  const sideCodexCatalog = modelCatalogMod.readModelCatalogForInstance("codex:local");
  assert.equal(mainCatalog.models[0]?.model, "claude-sonnet-4-6", "侧边 Codex 加载不得覆写主面板 Claude 模型目录");
  assert.equal(sideCodexCatalog.models[0]?.model, "gpt-5.4", "侧边 Codex 面板应拥有独立的 Codex 模型目录");
  assert.equal(
    sideCodexCatalog.defaults.fastModeOwner,
    JSON.stringify(["scope-arch", "codex:local", 7]),
    "侧边 Codex 面板应写入归属自身实例的 fastModeOwner，不再被主面板 Claude 实例导致 Fast 永久 loading",
  );
  assert.equal(
    modelCatalogMod.modelForId("gpt-5.4", { backend: "codex", modelsList: sideCodexCatalog.models })?.displayName,
    "GPT 5.4",
    "modelForId 显式传入 backend 与 modelsList 后不串用主面板全局 models",
  );
  assert.equal(
    modelCatalogMod.modelForId("claude-sonnet-4-6-2026", { backend: "claude", modelsList: mainCatalog.models })?.model,
    "claude-sonnet-4-6",
    "Claude 别名解析在显式传入 backend='claude' 与 modelsList 时正常工作",
  );

  // 3) 回归 P0 #1 与 P1 #8：主面板加载 Claude 后切去 Codex，再由侧边面板对 Claude 发起 includeAvailable:true（即使目录需要刷新），
  //    syncMainModelCatalogMirror 不得把旧 modelsPromise 写入 entry.promise 引发死循环；切回 Claude 时 syncBackendModels 从注册表即时恢复不清空。
  needsRefresh = true;
  const claudeEntryBefore = optionsStateMod.modelCatalogByKey.get("claude:wsl-us");
  assert.equal(claudeEntryBefore.promise, null, "syncMainModelCatalogMirror 绝不能把主面板 modelsPromise 写入 entry.promise");
  mainBack = "codex";
  mainInst = "codex:local";
  modelCatalogMod.syncBackendModels();
  assert.equal(
    modelCatalogMod.readModelCatalogForInstance("codex:local").models[0]?.model,
    "gpt-5.4",
    "主面板切入 codex:local 时应直接从 modelCatalogByKey 恢复已有目录而非清空",
  );
  const callsBeforeSideInclude = apiModelCalls.length;
  const sideClaudeRefresh = await modelsMod.loadModels(false, {
    includeAvailable: true,
    context: { backend: "claude", instanceId: "claude:wsl-us", threadId: "claude-side-2" },
  });
  assert.equal(sideClaudeRefresh[0]?.model, "claude-sonnet-4-6", "主面板切走后，侧边面板带 includeAvailable:true 刷新原主面板实例必须正常返回而非死循环");
  assert.equal(apiModelCalls.length, callsBeforeSideInclude + 1, "应只发出一次 /api/read/models 请求");
  assert.equal(optionsStateMod.modelCatalogByKey.get("claude:wsl-us").promise, null, "侧边请求结束后 entry.promise 必须清零");
  needsRefresh = false;
  modelLoader.dispose();
}

test("侧边会话：主面板离线时按自身后端同步存在状态", async () => {
  // 4) 回归 P0 #3：主面板 Codex 离线（connected=false, transportConnected=true）时，在线 AGY 侧边面板租约不得被提前释放
  const presenceCalls = [];
  const presenceSession = {
    device: { id: "dev-presence" },
    serviceConnected: false,
    capabilities: { sideIdleRelease: true, antigravitySessions: true, claudeSessions: false },
  };
  const spLoader = openModules(
    ["dom", "platform", "relatedState", "related"],
    {
      paneRegistry: {
        readMainSessionState: () => ({
          selectedId: "codex-main",
          creating: false,
          thread: { id: "codex-main", backend: "codex" },
        }),
      },
      util: { randomId: () => "view-1" },
      api: {
        api: async (path, body) => {
          presenceCalls.push({ path, body });
          return {};
        },
      },
      promptEditor: { focusPromptEnd: () => false },
    },
    { document: { hidden: false } },
  );
  const spCoreState = await spLoader.importModule("core/state.js");
  const spCreationState = await spLoader.importModule("features/composer/creation-state.js");
  const sidePanelMod = await spLoader.importModule("features/session/side-panel.js");

  spCoreState.setSession(presenceSession);
  spCoreState.setConnected(false);
  spCoreState.setTransportConnected(true);
  spCoreState.setPageLeaving(false);
  spCreationState.assignCreationBackend("codex");

  const agySideThread = { id: "antigravity-side-9", backend: "antigravity", serviceSide: true };
  sidePanelMod.syncPaneSidePresence("pane-agy-1", {
    threadId: "antigravity-side-9",
    thread: agySideThread,
    visible: true,
  });
  assert.equal(presenceCalls.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，AGY 侧边面板必须正常续租");
  assert.equal(presenceCalls[0].body.visible, true);
  spCoreState.setTransportConnected(false);
  sidePanelMod.syncPaneSidePresence("pane-agy-1", {
    threadId: "antigravity-side-9",
    thread: agySideThread,
    visible: true,
  });
  assert.equal(presenceCalls.length, 2, "传输层真正断线时，AGY 侧边面板应立即释放租约");
  assert.equal(presenceCalls[1].body.visible, false);
  spLoader.dispose();
});

function createSideActionSession() {
  return {
    device: { id: "dev-act" },
    readOnly: false,
    serviceConnected: false,
    capabilities: { antigravitySessions: true, nativePermanentDeletion: true },
  };
}

test("侧栏：主面板 Codex 离线时仍可操作在线的 Antigravity 会话", async () => {
  //    主面板 Codex 离线但 AGY 在线时，侧栏 pin/rename/delete/receipt 核对仍正常放行。
  const sideActionMutates = [];
  const actSession = createSideActionSession();
  const actLoader = openModules(
    ["platform", "button", "icons", "notice", "popup", "draftState", "relatedState", "related", "deletionState"],
    {
      workspacePreviewLink: { normalizeWorkspacePreview: () => null, openWorkspacePreviewWindow: noop },
      clipboard: { copyText: noop },
      dialog: { createModalDialog: () => ({}) },
      dom: { $: () => ({ contains: () => false, querySelectorAll: () => [] }), button: () => ({}) },
      input: { createTextInput: () => ({}) },
      coreActions: recordingMutate(sideActionMutates),
      paneRegistry: codexMainSessionReader(),
      fileActions: {
        buildFileContextMenuOptions: () => [],
        fileOpenInMenu: () => [],
        openLocalFileInBrowser: noop,
        openPopupWithFileCapabilities: noop,
        resolveFileCopyPaths: () => [],
      },
      quotesActions: { resolveTargetWritablePane: () => null },
      sharedState: { subscribeSharedSettings: noop },
    },
    createBaseDomGlobals({ document: { activeElement: null, getElementById: () => null } }),
  );
  const actCoreState = await actLoader.importModule("core/state.js");
  const actCreationState = await actLoader.importModule("features/composer/creation-state.js");
  const sidebarActionsMod = await actLoader.importModule("features/sidebar/actions.js");

  actCoreState.setSession(actSession);
  actCoreState.setSidebar({});
  actCoreState.setConnected(false);
  actCoreState.setTransportConnected(true);
  actCreationState.assignCreationBackend("codex");

  await sidebarActionsMod.changeSidebar({ threadId: "antigravity-side-9", pinned: true });
  assert.equal(sideActionMutates.length, 1, "主面板 Codex 离线但 AGY 在线时，侧栏置顶操作必须正常执行");
  assert.equal(sideActionMutates[0].action, "pinThread");
  actCoreState.setTransportConnected(false);
  await sidebarActionsMod.changeSidebar({ threadId: "antigravity-side-9", pinned: false });
  assert.equal(sideActionMutates.length, 1, "传输层离线时侧栏置顶操作必须被拦截");
  actLoader.dispose();
});

test("新建会话：传输已断开时不受残留的连接就绪状态影响", async () => {
  // 运行时验证：shell.js #new-chat 严格以 anyBackendConnected() 为事实源，不得被残留 stream.readyState===OPEN 绕过放行
  {
    const shellGlobals = createBaseDomGlobals();
    const shellNodes = new Map();
    const getShellNode = sel => {
      if (!shellNodes.has(sel)) shellNodes.set(sel, makeEl("button", "", "", shellGlobals.document));
      return shellNodes.get(sel);
    };
    let capturedAfterUpdate = null;
    let fakeAnyConnected = false;
    const SHELL_AFTER_CAPTURED = Symbol("shell-after-update-captured");
    const newChatGateLoader = openModules(
      ["popup", "mainNavigation", "openIn", "sidePanel", "promptEditor", "threadDisplay", "claudeUsage", "messageEdit", "composerComposer"],
      {
        ...shellDomIconMocks(getShellNode, shellGlobals.document),
        coreState: {
          app: makeEl("div", "", "", shellGlobals.document),
          getConnected: () => false,
          session: { readOnly: false, capabilities: { claudeSessions: true, antigravitySessions: true } },
          getSidebar: () => ({ projects: [] }),
        },
        capabilities: { anyBackendConnected: () => fakeAnyConnected, isTransportConnected: () => fakeAnyConnected },
        connectionState: { stream: { readyState: 1 } },
        theme: { appearance: { theme: "dark", sessionInstances: {} } },
        conversationPane: {
          createSessionPanel: opts => {
            capturedAfterUpdate = opts.callbacks?.onAfterComposerUpdate;
            return {
              setVisible() {
                throw SHELL_AFTER_CAPTURED;
              },
            };
          },
        },
      },
      shellGlobals,
    );
    const { shell } = await newChatGateLoader.importModule("features/shell.js");
    try {
      shell();
    } catch (err) {
      if (err !== SHELL_AFTER_CAPTURED) throw err;
    }
    assert.equal(typeof capturedAfterUpdate, "function");
    fakeAnyConnected = false;
    capturedAfterUpdate();
    assert.equal(getShellNode("#new-chat").disabled, true, "即使 stream.readyState===OPEN，anyBackendConnected()===false 时 #new-chat 必须禁用");
    fakeAnyConnected = true;
    capturedAfterUpdate();
    assert.equal(getShellNode("#new-chat").disabled, false, "anyBackendConnected()===true 且非设备只读时 #new-chat 应恢复可用");
    newChatGateLoader.dispose();
  }
});

test("侧边会话：主面板离线不妨碍在线面板上报已读", async () => {
  const actSession = createSideActionSession();
  // 6) 回归新增 P1/P2：主面板 Codex 离线但传输与 AGY 在线时，侧边 AGY 面板已读上报与 Skill 预热不被主面板 connected=false 拦截
  const readMutates = [];
  const ucLoader = openModules(
    ["dom", "skillContext", "skills", "model", "relatedState", "related", "deletionState"],
    {
      skillPath: { COMMAND_SKILL_NAME_RE: /[a-z]/, canonicalSkillPathKey: s => s, resolveMessageSkillPath: () => null },
      coreActions: recordingMutate(readMutates),
      paneRegistry: codexMainSessionReader(),
      composerRules: { resolveSessionSkillList: () => [], skillVisibleName: s => s },
      skillCatalog: { skillCatalogUsable: () => false },
      shellState: { sessionMenu: { markSideThreadRead() {} } },
      sidebar: { markSidebarThreadReadLocally: () => true, sidebarReadRefreshSuppressions: new Set() },
    },
    createBaseDomGlobals({ document: { hidden: false } }),
  );
  const ucCoreState = await ucLoader.importModule("core/state.js");
  const ucCreationState = await ucLoader.importModule("features/composer/creation-state.js");
  const userContentMod = await ucLoader.importModule("features/messages/user-content.js");

  ucCoreState.setSession(actSession);
  ucCoreState.setConnected(false);
  ucCoreState.setTransportConnected(true);
  ucCreationState.assignCreationBackend("codex");

  const agyPane = {
    primaryMain: false,
    disposed: false,
    visible: true,
    threadId: "antigravity-side-9",
    state: {
      thread: { id: "antigravity-side-9", backend: "antigravity" },
      historyInitialized: true,
      historyError: false,
      transcriptChecking: false,
      followMessages: true,
      messageVersion: 1,
    },
    markThreadReadLocally: () => true,
    callbacks: {},
  };
  await userContentMod.markVisibleThreadRead("antigravity-side-9", { opened: true, pane: agyPane });
  assert.equal(readMutates.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，侧边 AGY 面板应正常上报 markRead 消除未读蓝点");
  assert.equal(readMutates[0].action, "markRead");
  assert.equal(readMutates[0].payload.threadId, "antigravity-side-9");
});

test("实例状态：按后端判断在线，按实例隔离模型和 Fast", verifyTransportAndModelCatalogArchZeroing);

test("已发送用户消息按「图片 → 文件 → 引用 → 会话」四层独立渲染，文件胶囊不被图片撑高", async () => {
  const makeNode = (tag, className = "", text = null) => makeEl(tag, className, text);
  const itemsLoader = openModules(["channels", "markdown", "coreActions", "transcriptEvents", "messageEdit", "fileMentions", "toolOutput"], {
    attachments: {
      renderMessageFileAttachment: content => makeNode("span", "message-file-attachment", content.name || content.path || ""),
    },
    dom: {
      element: (tag, className = "", text = null) => makeNode(tag, className, text),
      $: (sel, root) => root?.querySelector?.(sel) || null,
    },
    icons: { icon: name => makeNode("span", `ui-icon icon-${name}`) },
    paneRegistry: { readMainSessionState: () => ({ selectedId: "t-4layer", thread: { cwd: "" } }) },
    streamPacer: { syncStreamText: (_k, t) => ({ text: t, streaming: false }) },
    turnError: { renderActivityErrorItem: () => makeNode("div") },
    itemPresentation: {
      genericToolPresentation: () => ({ icon: "tools", description: "工具" }),
      reconcileChildren(parent, children) {
        parent.replaceChildren(...children);
      },
      renderTranscriptEvent: () => makeNode("div"),
    },
    media: {
      messageImage: (asset, alt, src) => makeNode("button", "message-image-link", `${alt}:${src}`),
      renderImageViewItem: () => makeNode("div"),
      setMarkdown(node, text) {
        node.textContent = text;
      },
    },
    questionReply: { renderClaudeQuestionReply: () => makeNode("div") },
    model: { splitQuotesByPlacement: quotes => ({ topQuotes: quotes || [], inlineQuotes: [] }) },
    render: { renderMessageQuotesBar: () => makeNode("div", "message-quotes-bar") },
    subagents: { renderSubagentItem: () => makeNode("div") },
    toolInfo: { commandText: () => "", renderSkillReadItem: () => makeNode("div") },
    userContent: { userDisplayContent: item => ({ text: item.displayText ?? "", questionReplies: null }) },
  });
  const itemsMod = await itemsLoader.importModule("features/messages/items.js");

  // 1) 四层齐全：图片 → 文件 → 引用 → 会话
  const fullNode = itemsMod.renderItem({
    id: "u-1",
    type: "userMessage",
    displayText: "核对四层结构",
    content: [
      { type: "localImage", path: "C:/tmp/photo.jpg" },
      { type: "localImage", path: "C:/tmp/screen.png" },
    ],
    remoteImages: [
      { source: "C:/tmp/photo.jpg", url: "/api/images/aaaaaaaaaaaaaaaaaaaa" },
      { source: "C:/tmp/screen.png", url: "/api/images/bbbbbbbbbbbbbbbbbbbb" },
    ],
    fileAttachments: [
      { kind: "file", name: "下载.mp4", path: "C:/tmp/下载.mp4" },
      { kind: "file", name: "月度汇报.xlsx", path: "C:/tmp/月度汇报.xlsx" },
    ],
    quotedReferences: [{ id: "q-1", kind: "message", preview: "摘录片段" }],
  });
  assert.deepEqual(
    fullNode.children.map(c => c.className),
    ["user-attachments", "user-file-attachments", "message-quotes-bar", "user-bubble markdown"],
    "已发送用户消息必须严格按 图片 → 文件 → 引用 → 会话 四层排布",
  );
  assert.equal(fullNode.children[0].children.length, 2, "图片层仅包含图片/视频缩略图");
  assert.ok(fullNode.children[0].children.every(c => c.className === "message-image-link"));
  assert.equal(fullNode.children[1].children.length, 2, "文件层仅包含文件/文件夹胶囊");
  assert.ok(fullNode.children[1].children.every(c => c.className === "message-file-attachment"));

  // 2) 空层省略：仅文件 + 会话时不渲染空的 .user-attachments
  const fileOnlyNode = itemsMod.renderItem({
    id: "u-2",
    type: "userMessage",
    displayText: "仅文件消息",
    content: [],
    fileAttachments: [{ kind: "file", name: "report.xlsx", path: "C:/tmp/report.xlsx" }],
  });
  assert.deepEqual(
    fileOnlyNode.children.map(c => c.className),
    ["user-file-attachments", "user-bubble markdown"],
    "无图片时应省略图片层，仅保留文件层与会话气泡",
  );
  itemsLoader.dispose();

  // 3) CSS 契约：.user-file-attachments 独立单行横向滚动，.message-file-attachment 桌面 200px / 手机 168px 允许窄屏省略收缩，且不覆写彩色格式图标
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".user-attachments", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".user-attachments", "justify-content", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-attachments", "align-items", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "justify-content", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "flex-wrap", "nowrap"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "gap", "6px"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "max-width", "100%"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "min-width", "0"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "overflow-x", "auto"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "overflow-y", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments > .message-file-attachment", "flex", "0 0 auto"), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "display", "inline-flex", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "align-items", "center", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "gap", "6px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "min-width", "0", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "max-width", /^min\(100%,\s*200px\)$/, { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment > .ui-icon:not(.workspace-file-icon)", "color", "var(--muted)"), true);
  assert.equal(
    sheet.hasDeclaration(".message-file-attachment", "max-width", /^min\(100%,\s*168px\)$/, {
      media: "max-width: 760px",
    }),
    true,
  );

  // 4) 文件与文件夹附件图标按格式对齐 ui/file-icons.js（.mp4 / .wav / .xlsx / 文件夹）
  const attLoader = createHarnessModuleLoader({ globals: { document: { createElement: tag => makeEl(tag, "") } } });
  const attachmentsMod = await attLoader.importModule("attachments.js");
  const mp4Chip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "下载.mp4" });
  const wavChip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "audio.wav" });
  const xlsxChip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "月度汇报.xlsx" });
  const folderChip = attachmentsMod.renderMessageFileAttachment({
    type: "mention",
    kind: "folder",
    name: "logs-archive",
  });
  assert.equal(mp4Chip.children[0].getAttribute("data-file-icon"), "video");
  assert.equal(wavChip.children[0].getAttribute("data-file-icon"), "audio");
  assert.equal(xlsxChip.children[0].getAttribute("data-file-icon"), "spreadsheet");
  assert.equal(folderChip.children[0].getAttribute("data-file-icon"), "folder");
  assert.ok(xlsxChip.children[0].classList.contains("workspace-file-icon"));
  const queued = attachmentsMod.renderQueuedMessageAttachments({
    context: { fileAttachments: [{ kind: "file", name: "月度汇报.xlsx" }] },
  });
  assert.equal(queued.children[0].children[0].getAttribute("data-file-icon"), "spreadsheet");
});

async function verifyMobileSettingsCssAndDialogLoginBack(sheet) {
  // 1) CSS 网格叠放、层级高于侧栏且低于浮层菜单、背景图不透明阻隔与镜像层契约
  assert.equal(sheet.hasDeclaration(".remote-shell[data-mobile-navigation=true] > .workspace", "grid-column", "1"), true);
  assert.equal(sheet.hasDeclaration(".remote-shell[data-mobile-navigation=true] > .workspace", "grid-row", "1"), true);
  const mobileWorkspaceSel = ".remote-shell[data-mobile-navigation=true] > :is(.scheduled-workspace, .remote-access-workspace, .appearance-screen)";
  assert.equal(sheet.hasDeclaration(mobileWorkspaceSel, "grid-column", "1"), true);
  assert.equal(sheet.hasDeclaration(mobileWorkspaceSel, "grid-row", "1"), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "position", "relative"), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "z-index", /^calc\(var\(--layer-sidebar,\s*20\) \+ 10\)$/), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "isolation", "isolate"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "position", "fixed"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "inset", "0"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "width", "100%"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "height", "100dvh"), true);
  assert.equal(sheet.hasDeclaration(":root[data-has-background=true] .appearance-screen[data-settings-mobile=true]", "background", "var(--bg)"), true);
  assert.equal(
    sheet.hasDeclaration(":root[data-has-background=true] .appearance-screen[data-settings-mobile=true] > .remote-background-layer", "display", "block"),
    true,
  );

  // 1b) 运行时验证：apply.js syncRemoteBackground 为 .appearance-screen 注入镜像背景图层；
  //     dialog.js mountSettingsPage 首帧调用 syncRemoteBackground 且返回时先调 onBeforeBack 再置 settingsLeaving="true"；
  //     login.js showLogin 传入设置页的 onBeforeBack 先恢复 page.hidden = false。
  {
    const bgDoc = createBaseDomGlobals().document;
    const appearanceScreen = makeEl("section", "appearance-screen", "", bgDoc);
    const bgImg = makeEl("img", "remote-background-image", "", bgDoc);
    bgImg.id = "remote-background";
    bgDoc.body.append(bgImg, appearanceScreen);
    const rawQsa = bgDoc.querySelectorAll.bind(bgDoc);
    bgDoc.querySelectorAll = sel => {
      const parts = String(sel || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      const out = [];
      for (const part of parts) {
        if (part === ".appearance-screen") out.push(appearanceScreen);
        else out.push(...rawQsa(part));
      }
      return out;
    };
    const bgLoader = openModules(
      ["diagnostics", "pwa", "platform"],
      {
        icons: { productLogoSrc: () => "/logo.svg" },
        theme: {
          appearance: {
            theme: "dark",
            backgroundOpacity: 20,
            backgroundFit: "cover",
            colors: { dark: { background: "#111" } },
          },
          remoteBackground: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", name: "bg.png" },
          remoteBackgroundDataPattern: /^data:image\//,
        },
      },
      {
        document: bgDoc,
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true },
        localStorage: createMemoryStorage(),
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
      },
    );
    const bgApplyMod = await bgLoader.importModule("features/appearance/apply.js");
    bgApplyMod.syncRemoteBackground();
    assert.ok(
      appearanceScreen.children.some(c => c.tagName === "IMG" && c.classList.contains("remote-background-layer")),
      "apply.js syncRemoteBackground 必须为 .appearance-screen 挂载 .remote-background-layer 背景图层",
    );
    bgLoader.dispose();
  }

  {
    const dlgGlobals = createBaseDomGlobals();
    const dlgDoc = dlgGlobals.document;
    const origCreateEl = dlgDoc.createElement.bind(dlgDoc);
    dlgDoc.createElement = tag => {
      const node = origCreateEl(tag);
      if (String(tag).toLowerCase() === "canvas") {
        node.getContext = () => ({ font: "", measureText: t => ({ width: String(t || "").length * 8 }) });
      }
      return node;
    };
    const dlgEvents = [];
    const screen = makeEl("section", "appearance-screen", "", dlgDoc);
    screen.dataset.settingsMobile = "true";
    screen.isConnected = true;
    dlgDoc.body.append(screen);
    const virtualNodes = new Map();
    const getVirtual = sel => {
      if (!virtualNodes.has(sel)) {
        const node = makeEl("div", "", "", dlgDoc);
        node.querySelector = inner => getVirtual(`${sel} ${inner}`);
        node.querySelectorAll = () => [];
        node.closest = inner => {
          const parent = getVirtual(`${sel}>closest:${inner}`);
          if (parent.children.length === 0) parent.append(makeEl("div", "", "", dlgDoc));
          return parent;
        };
        virtualNodes.set(sel, node);
      }
      return virtualNodes.get(sel);
    };
    const mountSubPageStub = () => ({ dispose: noop, show: noop, sync: noop, preload: noop, hasUnsavedChanges: () => false });
    const dlgLoader = openModules(
      ["notice", "popup", "coreActions", "coreState", "platform", "pwa", "shellState"],
      {
        dom: {
          $: sel => getVirtual(sel),
          element: (t, c, x) => makeEl(t, c, x, dlgDoc),
          button: (x, l, a, c) => makeBtn(x, l, a, c, dlgDoc),
        },
        icons: { icon: name => makeEl("span", `ui-icon ${name}`, "", dlgDoc) },
        input: { createTextInput: () => makeEl("input", "", "", dlgDoc) },
        motion: {
          prefersReducedMotion: () => false,
          waitForMotionEnd: (_el, opts) => ({ cancel: noop, finish: opts?.onFinish }),
        },
        segmented: { createSegmented: () => ({ root: makeEl("div"), items: [], setValue: noop, setDisabled: noop }) },
        select: { selectControl: () => makeEl("button"), watchSelectWidths: () => noop },
        tooltip: { dismissPinnedRichTooltip: () => false },
        apply: { applyAutomaticAppearance: noop, syncRemoteBackground: () => dlgEvents.push("syncRemoteBackground") },
        conversationNaming: { mountConversationNaming: mountSubPageStub },
        mcpSettings: { mountMcpSettings: mountSubPageStub },
        skillsSettings: { mountSkillsSettings: mountSubPageStub },
        instanceSettings: {
          instanceSettingPages: [],
          mountInstanceSettingsPage: mountSubPageStub,
          mountShortcuts: mountSubPageStub,
        },
        sharedState: { sharedSettingsState: { ready: true, settings: {} } },
      },
      {
        ...dlgGlobals,
        localStorage: createMemoryStorage(),
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        ResizeObserver: class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      },
    );
    const dialogMod = await dlgLoader.importModule("features/appearance/dialog.js");
    const disposeDlg = dialogMod.mountSettingsPage(screen, {
      onBeforeBack: () => {
        dlgEvents.push(["onBeforeBack", screen.dataset.settingsLeaving || ""]);
      },
      onBack: () => dlgEvents.push("onBack"),
    });
    assert.ok(dlgEvents.includes("syncRemoteBackground"), "mountSettingsPage 首帧必须调用 syncRemoteBackground()");
    const closeBtn = getVirtual(".appearance-close");
    assert.equal(typeof closeBtn.onclick, "function");
    closeBtn.onclick();
    assert.deepEqual(
      dlgEvents.find(e => Array.isArray(e) && e[0] === "onBeforeBack"),
      ["onBeforeBack", ""],
      "dialog.js 手机端返回必须先调用 onBeforeBack() 再置 screen.dataset.settingsLeaving = 'true'",
    );
    assert.equal(screen.dataset.settingsLeaving, "true");
    disposeDlg();
    dlgLoader.dispose();
  }

  {
    const loginGlobals = createBaseDomGlobals();
    const loginDoc = loginGlobals.document;
    const loginApp = makeEl("div", "", "", loginDoc);
    loginApp.id = "app";
    loginDoc.body.append(loginApp);
    let capturedSettingsOpts = null;
    const loginLoader = openModules(
      ["notice", "popup", "platform", "mainNavigation", "apply"],
      {
        button: {
          createButton: ({ label = "", className = "", onClick = noop } = {}) => makeBtn(label, label, onClick, className, loginDoc),
        },
        dom: {
          $: sel => (sel === "#app" ? loginApp : null),
          element: (t, c, x) => makeEl(t, c, x, loginDoc),
          button: (x, l, a, c) => makeBtn(x, l, a, c, loginDoc),
        },
        icons: {
          icon: name => makeEl("span", `ui-icon ${name}`, "", loginDoc),
          productLogo: () => makeEl("img", "brand-logo", "", loginDoc),
          productLogoSrc: () => "/logo.svg",
        },
        input: {
          createActionInput: () => {
            const wrap = makeEl("div", "", "", loginDoc);
            const input = makeEl("input", "", "", loginDoc);
            input.focus = noop;
            input.setSelectionRange = noop;
            return { wrap, input };
          },
        },
        lazyPage: {
          mountLazyPage: (target, _key, _importer, mountFn) => {
            mountFn(
              {
                mountSettingsPage: (_t, opts) => {
                  capturedSettingsOpts = opts;
                  return noop;
                },
              },
              target,
            );
            return noop;
          },
        },
        theme: { appearance: { theme: "dark" } },
      },
      {
        ...loginGlobals,
        matchMedia: query => ({
          matches: !query.includes("prefers-reduced-motion"),
          addEventListener: noop,
          removeEventListener: noop,
        }),
      },
    );
    const loginMod = await loginLoader.importModule("features/session/login.js");
    loginMod.showLogin();
    const pairPage = loginApp.querySelector(".pair-page");
    const appearanceBtn = loginApp.querySelector(".pair-appearance-button");
    assert.ok(pairPage && appearanceBtn, "登录页应渲染 .pair-page 与设置入口按钮");
    appearanceBtn.click();
    assert.equal(typeof capturedSettingsOpts?.onBeforeBack, "function", "登录页打开设置页必须传入 onBeforeBack");
    pairPage.hidden = true;
    capturedSettingsOpts.onBeforeBack();
    assert.equal(pairPage.hidden, false, "login.js 传给设置页的 onBeforeBack 必须立即恢复 page.hidden = false");
    assert.equal(pairPage.inert, true);
    loginLoader.dispose();
  }
}

async function verifyMobileNavigationSettingsTransition() {
  // 2) 运行时状态机：手机端进设置页滑入期间 workspace 保持可见（inert），animationend 后再隐藏；
  //    返回开始（onBeforeBack）立即复显 workspace 并广播一次 onConversationVisibility(true)，onBack 结束后解锁且不重复广播。
  const sidebar = makeEl("aside", "sidebar");
  sidebar.id = "session-sidebar";
  const workspace = makeEl("div", "workspace");
  workspace.append(sidebar);
  const visibilityEvents = [];
  const openedSettings = [];
  const timers = new Map();
  let nextTimerId = 1;

  const navLoader = openModules(
    ["popup", "diagnostics", "platform", "approvalDeck"],
    {
      dom: {
        element: (tag, cls = "", text = "") => makeEl(tag, cls, text),
        button: (text, title, action, cls = "") => {
          const n = makeEl("button", cls, text);
          n.title = title;
          n.action = action;
          return n;
        },
      },
      icons: { icon: name => makeEl("span", `ui-icon icon-${name}`) },
      lazyPage: { loadDeferredModule: async () => ({ mountDesktopUpdateControl: () => noop }) },
    },
    {
      document: { activeElement: null },
      matchMedia: query => ({
        matches: !query.includes("prefers-reduced-motion"),
        addEventListener: noop,
        removeEventListener: noop,
      }),
      requestAnimationFrame: fn => fn(),
      setTimeout: fn => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: id => {
        timers.delete(id);
      },
    },
  );
  const navCoreState = await navLoader.importModule("core/state.js");
  navCoreState.setSession({ transport: "remote", capabilities: {} });
  const navMod = await navLoader.importModule("features/main-navigation.js");
  registerCleanup(() => navMod.disposeMainNavigation());

  const nav = navMod.mountMainNavigation({
    workspace,
    openSettings: (host, hooks) => {
      const rec = { host, ...hooks, disposed: false };
      openedSettings.push(rec);
      return () => {
        rec.disposed = true;
      };
    },
    openScheduledTasks: () => noop,
    openRemoteAccess: () => noop,
    logout: noop,
    onConversationVisibility: visible => visibilityEvents.push(visible),
  });

  // 进入设置页：滑入动画期间 workspace 仍保持可见（hidden=false, inert=true）
  nav.choose("settings");
  assert.equal(nav.settingsPage.hidden, false);
  assert.equal(workspace.hidden, false, "手机端滑入设置页期间原页面须保持可见，不得露出空白");
  assert.equal(workspace.inert, true, "滑入期间底层原页面须置 inert 防误触");
  assert.deepEqual(visibilityEvents, [false]);

  // 滑入动画结束：才隐藏底层 workspace
  nav.settingsPage.dispatch("animationend", { target: nav.settingsPage, animationName: "related-session-enter" });
  assert.equal(workspace.hidden, true);

  // 触发退出动画前回调（onBeforeBack）：底层 workspace 立刻恢复可见并广播一次复显
  openedSettings[0].onBeforeBack();
  assert.equal(workspace.hidden, false, "手机端滑出设置页开始时底层原页面须立刻可见，不得露出空白");
  assert.equal(workspace.inert, true, "滑出动画未结束前底层保持 inert 防误触");
  assert.deepEqual(visibilityEvents, [false, true]);

  // 退出动画完成（onBack）：卸载设置页、隐藏 settingsPage、解锁 workspace 且不重复广播复显
  openedSettings[0].onBack();
  assert.equal(openedSettings[0].disposed, true);
  assert.equal(nav.settingsPage.hidden, true);
  assert.equal(workspace.hidden, false);
  assert.equal(workspace.inert, false);
  assert.deepEqual(visibilityEvents, [false, true]);

  // 边界场景：入场动画未结束即立即返回，迟到的入场 animationend 不得错误隐藏已复显的 workspace
  nav.choose("settings");
  assert.equal(workspace.hidden, false);
  openedSettings[1].onBeforeBack();
  nav.settingsPage.dispatch("animationend", { target: nav.settingsPage, animationName: "related-session-enter" });
  assert.equal(workspace.hidden, false);
  openedSettings[1].onBack();
  assert.equal(workspace.hidden, false);
  assert.equal(workspace.inert, false);
  navMod.disposeMainNavigation();
}

test("手机设置：叠层背景与弹窗登录返回", async () => {
  const sheet = loadHarnessCss();
  await verifyMobileSettingsCssAndDialogLoginBack(sheet);
});

test("手机设置：进入和返回过渡时保留原页面", verifyMobileNavigationSettingsTransition);
