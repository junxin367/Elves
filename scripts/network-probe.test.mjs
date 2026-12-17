import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./harness-test-safety.mjs";
import { browserNetworkAvailable, createStreamNetworkGuard, notifyStreamOnlineIfNotGuarded, usesLoopbackTransport } from "../assets/harness/channels.js";
import { ACTION_GUARD_CODES, canQueueMessage, canScheduleMessage, canSendMessage, evaluateComposerGuards } from "../assets/harness/core/action-guards.js";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();
const REPO_ROOT = resolve(import.meta.dirname, "..");

const TS_EXT_HOOK_SYMBOL = Symbol.for("elves.test.tsFileExtResolveHook");
if (!globalThis[TS_EXT_HOOK_SYMBOL]) {
  globalThis[TS_EXT_HOOK_SYMBOL] = registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith("file:") && !/\.(?:m?js|cjs|ts|tsx|json)(?:[?#]|$)/.test(specifier)) {
          const parsed = new URL(specifier);
          const fsPath = fileURLToPath(parsed);
          for (const candidate of [`${fsPath}.ts`, `${fsPath}/index.ts`]) {
            if (existsSync(candidate)) {
              const nextUrl = pathToFileURL(candidate);
              nextUrl.search = parsed.search;
              nextUrl.hash = parsed.hash;
              return nextResolve(nextUrl.href, context);
            }
          }
        }
        throw error;
      }
    },
  });
}

function createFakeElement(tagName = "button") {
  const classes = new Set();
  const attrs = new Map();
  const el = {
    tagName: String(tagName).toUpperCase(),
    textContent: "",
    title: "",
    disabled: false,
    children: [],
    get className() {
      return [...classes].join(" ");
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || "")
        .split(/\s+/)
        .filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    replaceChildren(...nodes) {
      el.children = [...nodes];
      el.textContent = nodes.map(n => n.textContent || "").join("");
    },
  };
  return el;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
}

function createAbortablePendingApi(capturedSignals) {
  return async (_path, _body, _id, signal) =>
    new Promise((_res, rej) => {
      capturedSignals.push(signal);
      const onAbort = () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
}

// 真实 ESM 加载迁移后的 protocol/session/{connection-state,connection,lifecycle,page-lifecycle}.ts，
// 按用例完全隔离状态、DOM 指示器、网络事件监听与虚拟时钟。
async function withConnectionStateHarness(
  {
    connected = true,
    nativeVersion = 1,
    pageLeaving = false,
    deviceId = "dev-1",
    createdAtMs = 1700000000000,
    routes = [{ name: "zrok", origin: "https://mobile.shares.zrok.io" }],
    onLine = true,
    hidden = false,
    isElvesClient = false,
    selectedId = null,
    creating = false,
    hash = "",
    browserConn = null,
    loadSidebarImpl = async () => {},
    reloadThreadImpl = async () => {},
    selectThreadImpl = async () => {},
    api = async () => ({ device: { id: deviceId, createdAtMs }, serviceConnected: true }),
    onRetireScheduledMessageRead = () => {},
    onCatalogRefresh = () => {},
    onNotifySidePanesConnectionChanged = () => {},
    loadConnection = false,
    loadLifecycle = false,
    loadPageLifecycle = false,
  } = {},
  fn,
) {
  const fullStack = Boolean(loadConnection || loadLifecycle || loadPageLifecycle);
  const clock = createFakeClock();
  const indicator = createFakeElement("button");
  const winHub = createListenerHub();
  const docHub = createListenerHub();
  const nav = { onLine, ...(browserConn ? { connection: browserConn } : {}) };
  const doc = {
    hidden,
    activeElement: null,
    body: createFakeElement("body"),
    documentElement: { dataset: {} },
    createElement: tag => createFakeElement(tag),
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
    querySelector: () => null,
    hasFocus: () => true,
  };
  const win = {
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
  };
  const sessStorage = createMemoryStorage();
  const locStorage = createMemoryStorage();
  const diagnostics = [];
  const publishedMeasurements = [];
  const notices = [];
  let apiImpl = api;
  const state = {
    connected,
    nativeVersion,
    pageLeaving,
    isElvesClient,
    routes: [...routes],
    selectedId: fullStack && selectedId === null ? "t1" : selectedId,
    creating,
    session: deviceId ? { device: { id: deviceId, createdAtMs }, serviceConnected: true } : null,
  };
  const loc = { hash };

  const mocks = {
    "assets/harness/channels.js": {
      browserNetworkAvailable,
      createStreamNetworkGuard,
      usesLoopbackTransport,
      isNetworkFailure: err => Boolean(err?.networkFailure || err?.name === "TypeError"),
      remoteChannelRoutes: () => state.routes,
      setRemoteChannelMeasurements: list => {
        publishedMeasurements.push(list);
      },
      observeChannelConfiguration: () => () => {},
      clearRemoteChannels: () => {},
      abortError: () => Object.assign(new Error("aborted"), { name: "AbortError" }),
      notifyStreamOnlineIfNotGuarded,
      setReadOverWsBridge: () => () => {},
      createChannelEventStream: () => ({
        transport: "fallback",
        readyState: 1,
        hasContinuousCursor: true,
        networkChanges: 0,
        noteNetworkChange() {
          this.networkChanges++;
        },
        close() {
          this.readyState = 2;
        },
      }),
    },
    "assets/harness/diagnostics.js": {
      recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
      newDiagnosticRequestId: () => "diag-1",
    },
    "apps/elves-workspace/src/protocol/ui/host-hooks": {
      $: selector => (selector === "#connection-state" ? indicator : null),
      isElvesClient: () => state.isElvesClient,
      notice: (msg, err) => notices.push({ msg, err }),
      syncNoticeOwner: noop,
      confirmAction: async () => false,
      registerProtocolUiHooks: noop,
      MODEL_MENU_MIN_WIDTH: 250,
      MODEL_MENU_MAX_WIDTH: 350,
    },
    "apps/elves-workspace/src/protocol/core/pane-registry": {
      readMainSessionState: () => ({
        selectedId: state.selectedId,
        thread: state.selectedId ? { id: state.selectedId, requests: [] } : null,
        creating: state.creating,
        selectionToken: 1,
      }),
      readMainComposerState: () => ({}),
      getMainConversationPane: () => ({ setThreadReadState: noop, setHistoryState: noop, bumpBinding: noop, clearBinding: noop }),
      getMainPaneRef: () => null,
      getMainPaneComposer: () => null,
      getConversationPanesForThread: () => [],
      getSubscribedConversationPanes: () => [],
      isWorkspaceVisible: () => !doc.hidden,
      isProtectedLiveThread: () => false,
      notifySidePanesConnectionChanged: (...args) => onNotifySidePanesConnectionChanged(...args),
      notifySidePanesVisibilityChanged: noop,
      notifySidePanesReceiptChanged: noop,
      notifySidePanesModelsUpdated: noop,
      dispatchToSubscribedPanes: noop,
      scheduleInitializedMainPaneMessages: () => false,
      abortAllPaneReads: noop,
      disposeAllConversationPanes: noop,
      canMainPaneTakeFocus: () => false,
    },
  };

  if (fullStack) {
    Object.assign(mocks, {
      "apps/elves-workspace/src/protocol/api": {
        api: (...args) => apiImpl(...args),
        promoteReadPriority: noop,
      },
      "apps/elves-workspace/src/protocol/core/stores": {
        recoveryStore: { observe: async () => null },
        readCache: { get: async () => null, set: async () => {}, remove: async () => {} },
        transcriptCache: { get: () => null, set: noop, remove: noop },
      },
      "apps/elves-workspace/src/protocol/composer/skills": {
        refreshCachedCatalogs: opts => onCatalogRefresh(opts),
        refreshSkillCatalog: async () => {},
      },
      "apps/elves-workspace/src/protocol/approval-requests": {
        recoverQuestionReceipts: async () => {},
      },
      "apps/elves-workspace/src/protocol/conversation/compaction": {
        checkPendingCompactionReceipt: noop,
      },
      "apps/elves-workspace/src/protocol/sidebar/list": {
        startClientUnreadBadgePolling: noop,
        stopClientUnreadBadgePolling: noop,
        syncClientUnreadBadge: noop,
      },
    });
  } else {
    Object.assign(mocks, {
      "apps/elves-workspace/src/protocol/core/actions": {
        loadSidebar: (...args) => loadSidebarImpl(...args),
        reloadThread: (...args) => reloadThreadImpl(...args),
        selectThread: (...args) => selectThreadImpl(...args),
      },
      "apps/elves-workspace/src/protocol/core/state": {
        getConnected: () => state.connected,
        getTransportConnected: () => state.connected,
        getNativeConnectionVersion: () => state.nativeVersion,
        getPageLeaving: () => state.pageLeaving,
        get session() {
          return state.session;
        },
      },
      "apps/elves-workspace/src/protocol/session/capabilities": {
        isTransportConnected: () => state.connected,
        privateInputScope: s => (s?.device?.id ? `${s.device.id}:${s.device.createdAtMs ?? ""}` : ""),
      },
    });
  }

  return withHarnessMocks(
    mocks,
    async loader => {
      let coreState = null;
      let coreActions = null;
      let lifecycleHooks = null;
      if (fullStack) {
        coreState = await loader.importModule("apps/elves-workspace/src/protocol/core/state.ts");
        coreActions = await loader.importModule("apps/elves-workspace/src/protocol/core/actions.ts");
        lifecycleHooks = await loader.importModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
        coreState.setConnected(connected);
        coreState.setTransportConnected(connected);
        coreState.setNativeConnectionVersion(nativeVersion);
        coreState.setPageLeaving(pageLeaving);
        coreState.setSession(state.session);
        coreActions.registerActions({
          loadSidebar: (...args) => loadSidebarImpl(...args),
          reloadThread: (...args) => reloadThreadImpl(...args),
          selectThread: (...args) => selectThreadImpl(...args),
          loadModels: async () => {},
          refreshSkillCatalog: async () => {},
          receive: noop,
          reconnectChangedAuthorization: async () => {},
          renderApprovals: noop,
          renderSidebar: noop,
          resolvePending: async () => {},
          scheduleMessages: noop,
          shell: noop,
          showWelcome: noop,
          syncSharedSettings: noop,
          updateComposer: noop,
        });
        lifecycleHooks.registerSessionLifecycleHooks({
          retireScheduledMessageRead: (...args) => onRetireScheduledMessageRead(...args),
          syncAppearanceThemeControls: noop,
        });
      }
      const cs = await loader.importModule("apps/elves-workspace/src/protocol/session/connection-state.ts");
      const connection = fullStack ? await loader.importModule("apps/elves-workspace/src/protocol/session/connection.ts") : null;
      const lifecycle = loadLifecycle || loadPageLifecycle ? await loader.importModule("apps/elves-workspace/src/protocol/session/lifecycle.ts") : null;
      const pageLifecycle = loadPageLifecycle ? await loader.importModule("apps/elves-workspace/src/protocol/session/page-lifecycle.ts") : null;
      try {
        return await fn({
          cs,
          connState: cs,
          coreState,
          connection,
          lifecycle,
          pageLifecycle,
          clock,
          state,
          indicator,
          navigator: nav,
          document: doc,
          window: win,
          winListeners: winHub.listeners,
          docListeners: docHub.listeners,
          location: loc,
          sessionStorage: sessStorage,
          localStorage: locStorage,
          diagnostics,
          publishedMeasurements,
          notices,
          setApi(next) {
            apiImpl = next;
          },
        });
      } finally {
        pageLifecycle?.uninstallPageLifecycle?.();
        lifecycle?.stopConnectionPoll?.();
        cs.cancelConnectionProbe();
        cs.cancelPendingNetworkProbeTimer();
        connection?.clearConnectionGrace?.({ render: false });
      }
    },
    {
      assetRoot: REPO_ROOT,
      globals: {
        Date: clock.Date,
        performance: clock.performance,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        navigator: nav,
        document: doc,
        window: win,
        location: loc,
        sessionStorage: sessStorage,
        localStorage: locStorage,
        EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
      },
    },
  );
}

function withConnectionLifecycleHarness(options, fn) {
  return withConnectionStateHarness({ ...options, loadConnection: true }, fn);
}

const noop = () => {};

async function flushMicrotasks(rounds = 20) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createListenerHub() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    fire(type, event = {}) {
      for (const cb of [...(listeners.get(type) || [])]) cb(event);
    },
  };
}

function createWorkerPort() {
  return {
    sent: [],
    onmessage: null,
    onmessageerror: null,
    start() {},
    close() {},
    postMessage(msg) {
      this.sent.push(msg);
    },
  };
}

async function openReadyStream(h, { channelEpoch = "epoch-1", cursor = 1, reset = false, pingSupported = true, connectDelayMs = 0, handlers = {} } = {}) {
  const stream = h.channels.createChannelEventStream();
  Object.assign(stream, handlers);
  await h.clock.flushMicrotasks();
  const ws = h.sockets[0];
  if (connectDelayMs > 0) await h.clock.advance(connectDelayMs);
  ws.open();
  const readyPayload = { method: "remote/streamReady", channelEpoch, cursor, reset, events: [] };
  if (pingSupported !== null) readyPayload.pingSupported = pingSupported;
  ws.emitJson(readyPayload);
  return { stream, ws };
}
const mainActivitySource = await readFile(new URL("../apps/elves-android/app/src/main/java/com/junxin367/elves/MainActivity.java", import.meta.url), "utf8");
const notificationServiceSource = await readFile(
  new URL("../apps/elves-android/app/src/main/java/com/junxin367/elves/NotificationService.java", import.meta.url),
  "utf8",
);
const notificationStreamClientSource = await readFile(
  new URL("../apps/elves-android/app/src/main/java/com/junxin367/elves/NotificationStreamClient.java", import.meta.url),
  "utf8",
);

function createFakeClock() {
  let now = 10_000;
  let seq = 0;
  const timers = new Map();
  const schedule = (fn, delay = 0, interval = false) => {
    const id = ++seq;
    timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0), delay: Math.max(0, Number(delay) || 0), interval });
    return id;
  };
  const cancel = id => timers.delete(id);
  const advance = async ms => {
    const target = now + ms;
    while (true) {
      let nextId = null;
      let nextTimer = null;
      for (const [id, item] of timers) {
        if (item.at <= target && (!nextTimer || item.at < nextTimer.at)) {
          nextId = id;
          nextTimer = item;
        }
      }
      if (!nextTimer) break;
      now = nextTimer.at;
      timers.delete(nextId);
      if (nextTimer.interval) {
        timers.set(nextId, { ...nextTimer, at: now + Math.max(1, nextTimer.delay) });
      }
      nextTimer.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };
  return {
    get now() {
      return now;
    },
    timers,
    setTimeout: (fn, delay) => schedule(fn, delay, false),
    clearTimeout: cancel,
    setInterval: (fn, delay) => schedule(fn, delay, true),
    clearInterval: cancel,
    flushMicrotasks,
    advance,
    Date: class FakeDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(now);
        else super(...args);
      }
      static now() {
        return now;
      }
    },
    performance: { now: () => now },
  };
}
// 真实 ESM 加载 channels.js，按用例隔离模块级状态与时钟/WebSocket 全局对象。
async function withChannelsHarness(fn, origin = "https://mobile.shares.zrok.io/") {
  const clock = createFakeClock();
  const sockets = [];
  const winHub = createListenerHub();
  const docHub = createListenerHub();
  const diagnostics = [];
  const nav = { onLine: true };
  let fetchImpl = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });

  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = String(url);
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, cb) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(cb);
    }
    send(data) {
      if (this.closed || this.readyState !== 1) throw new Error("socket not open");
      this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    emitJson(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }

  const doc = {
    hidden: false,
    cookie: "",
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };

  return withHarnessMocks(
    {
      "platform.js": { getAndroidAppInfo: async () => ({}), isAndroidContainer: () => false },
      "diagnostics.js": {
        diagnosticLocation: () => ({}),
        newDiagnosticRequestId: () => "ws-diag",
        recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
        traceDiagnosticRequest: () => ({ response: noop, finish: noop }),
      },
    },
    async loader => {
      const channels = await loader.importModule("channels.js");
      return await fn({
        clock,
        channels,
        sockets,
        diagnostics,
        navigator: nav,
        document: doc,
        setFetch(next) {
          fetchImpl = next;
        },
        fireWindow: winHub.fire,
        fireDocument: docHub.fire,
      });
    },
    {
      globals: {
        Date: clock.Date,
        performance: clock.performance,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        location: new URL(origin),
        navigator: nav,
        document: doc,
        addEventListener: winHub.addEventListener,
        removeEventListener: winHub.removeEventListener,
        WebSocket: FakeWebSocket,
        fetch: (...args) => fetchImpl(...args),
      },
    },
  );
}

// 真实 ESM 加载 events-client.js，注入隔离的 SharedWorker 与虚拟时钟。
async function withEventsClientHarness({ hidden = false, onLine = true, createChannelEventStream, origin = "https://mobile.shares.zrok.io/" } = {}, fn) {
  const clock = createFakeClock();
  const winHub = createListenerHub();
  const docHub = createListenerHub();
  const sent = [];
  const logs = [];
  let worker = null;
  let fallbacks = 0;
  let rpcBridge = null;
  const nav = { onLine };

  class FakeSharedWorker {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.port = {
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(m) {
          sent.push(m);
        },
      };
      worker = this;
    }
  }

  const doc = {
    hidden,
    addEventListener: docHub.addEventListener,
    removeEventListener: docHub.removeEventListener,
  };
  const win = {
    addEventListener: winHub.addEventListener,
    removeEventListener: winHub.removeEventListener,
  };

  return withHarnessMocks(
    {
      "channels.js": {
        browserNetworkAvailable,
        usesLoopbackTransport,
        createStreamNetworkGuard,
        abortError: () => Object.assign(new Error("aborted"), { name: "AbortError" }),
        createChannelEventStream: (...args) => {
          fallbacks++;
          if (typeof createChannelEventStream === "function") return createChannelEventStream(...args);
          return { readyState: 1, hasContinuousCursor: false, close: noop };
        },
        notifyStreamOnlineIfNotGuarded,
        observeChannelConfiguration: () => noop,
        setReadOverWsBridge: bridgeFn => {
          rpcBridge = bridgeFn;
          return noop;
        },
      },
      "diagnostics.js": {
        newDiagnosticRequestId: () => "w-test",
        recordDiagnostic: (name, fields) => logs.push({ name, fields }),
      },
    },
    async loader => {
      const client = await loader.importModule("events-client.js");
      return await fn({
        clock,
        client,
        sent,
        logs,
        navigator: nav,
        document: doc,
        winListeners: winHub.listeners,
        docListeners: docHub.listeners,
        get worker() {
          return worker;
        },
        get fallbacks() {
          return fallbacks;
        },
        get rpcBridge() {
          return rpcBridge;
        },
        fireWindow: winHub.fire,
        fireVisibility(isHidden) {
          doc.hidden = isHidden;
          docHub.fire("visibilitychange");
        },
      });
    },
    {
      globals: {
        Date: clock.Date,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        navigator: nav,
        document: doc,
        window: win,
        SharedWorker: FakeSharedWorker,
        location: new URL(origin),
      },
    },
  );
}

// 真实 ESM 加载 events-worker.js，注入独立 self 端口宿主。
async function withEventsWorkerHarness({ createChannelEventStream, clock = null } = {}, fn) {
  const workerSelf = { onconnect: null };
  return withHarnessMocks(
    {
      "diagnostics.js": { setDiagnosticSink: noop },
      "channels.js": {
        applyChannelConfiguration: noop,
        createChannelEventStream,
        requestReadOverWs: async () => null,
      },
    },
    async loader => {
      await loader.importModule("events-worker.js");
      return await fn({ workerSelf });
    },
    {
      globals: {
        self: workerSelf,
        ...(clock ? { Date: clock.Date } : {}),
      },
    },
  );
}

test("Harness 可达但 Codex 不健康时保留延迟与设置连接，不放开 Codex 操作", async () => {
  await withConnectionLifecycleHarness({ loadPageLifecycle: true, createdAtMs: 1 }, async h => {
    const { coreState, cs, connection } = h;
    const stream = { readyState: 1, lastActivityAt: h.clock.now };
    cs.setStream(stream);
    h.setApi(async () => ({ device: { id: "dev-1", createdAtMs: 1 }, serviceConnected: false, capabilities: { antigravitySessions: true } }));
    assert.equal(await connection.syncConnectionState(stream), true);
    assert.equal(coreState.getConnected(), false);
    assert.equal(coreState.getTransportConnected(), true);
    assert.equal(cs.readConnectionIndicatorSnapshot().connected, true);
    assert.notEqual(cs.readConnectionIndicatorSnapshot().rttMs, null);
    h.setApi(async () => {
      throw new TypeError("Harness unreachable");
    });
    await assert.rejects(connection.syncConnectionState(stream), /Harness unreachable/);
    assert.equal(cs.readConnectionIndicatorSnapshot().connected, true, "HTTP 失败不应覆盖实时通道的活动证据");
    assert.equal(coreState.getConnected(), false, "保留通道不能同时放开离线的 Codex");
    assert.equal(coreState.getTransportConnected(), true);
  });
});

test("Harness 手动测速、回前台与轮询遇到持续 HTTP 故障，只要实时流还活着就不离线", async () => {
  await withConnectionLifecycleHarness({ loadPageLifecycle: true }, async h => {
    const { cs, clock, connection, lifecycle, coreState } = h;
    let reads = 0;
    const stream = { readyState: 1, lastActivityAt: clock.now, noteNetworkChange() {} };
    cs.setStream(stream);
    h.setApi(async () => {
      reads++;
      throw Object.assign(new Error("Harness busy"), { code: 503 });
    });
    await lifecycle.refreshConnectionFromIndicator();
    assert.equal(coreState.getTransportConnected(), true);
    await assert.rejects(connection.refreshConnectedSession(), /Harness busy/);
    assert.equal(coreState.getTransportConnected(), true);
    lifecycle.startConnectionPoll("dev-1");
    for (let i = 0; i < 4; i++) {
      stream.lastActivityAt = clock.now;
      await clock.advance(15000);
      assert.equal(coreState.getTransportConnected(), true);
      assert.equal(cs.connectionReconnecting, false);
    }
    assert.ok(reads >= 3, "必须覆盖周期轮询失败");
    stream.lastActivityAt = 0;
    await assert.rejects(connection.syncConnectionState(stream), /Harness busy/);
    assert.equal(cs.connectionReconnecting, true, "没有新帧时先验活，不直接断开");
    await clock.advance(5000);
    stream.lastActivityAt = clock.now;
    await clock.advance(1000);
    assert.equal(coreState.getTransportConnected(), true, "宽限期内收到新帧，即使最终 HTTP 复核失败也不离线");
    assert.equal(cs.connectionReconnecting, false);
  });
});

test("Harness 实时流断开后，成功的手动或后台 HTTP 探测既不打断宽限，也不让断流假在线", async () => {
  await withConnectionLifecycleHarness({ loadLifecycle: true }, async ({ cs, clock, connection, lifecycle, coreState }) => {
    const stream = { readyState: 0, lastActivityAt: clock.now, noteNetworkChange() {} };
    cs.setStream(stream);
    connection.beginConnectionGrace({ reason: "all-channels-disconnected" });
    await clock.advance(3000);
    await lifecycle.refreshConnectionFromIndicator();
    assert.equal(cs.connectionReconnecting, true);
    assert.equal(coreState.getTransportConnected(), true);
    // 实例健康通知会让旧 HTTP 快照失效，但不能撤销这条 WS 的断线截止时间。
    connection.observeBackendAvailability(false);
    connection.observeBackendAvailability(true);
    await clock.advance(2999);
    await connection.syncConnectionState(stream);
    assert.equal(cs.connectionReconnecting, true);
    await clock.advance(1);
    assert.equal(coreState.getTransportConnected(), false);
    assert.equal(cs.readConnectionIndicatorSnapshot().connected, false);
    await connection.syncConnectionState(stream);
    assert.equal(coreState.getTransportConnected(), false, "只有 HTTP 正常不能恢复实时会话");
  });
});

test("Harness 直连测速超时、繁忙或限流不拆健康 WebSocket，真实断流仍遵守退避", async () => {
  for (const status of [0, 503, 429]) {
    await withChannelsHarness(async h => {
      const { stream, ws } = await openReadyStream(h);
      const failures = [];
      stream.onerror = e => failures.push(e.reason);
      h.setFetch(async () => {
        if (!status) throw new TypeError("timeout");
        return new Response("busy", { status, headers: status === 429 ? { "Retry-After": "60" } : {} });
      });
      await assert.rejects(
        h.channels.raceRemoteRead(
          "/api/session",
          { method: "GET" },
          async response => {
            if (!response.ok) throw new Error("busy");
          },
          noop,
          { recoveryProbe: true },
        ),
        /timeout|busy/,
      );
      await h.clock.advance(6500);
      assert.equal(ws.closed, false, `HTTP ${status} 不得关闭实时通道`);
      ws.emitJson({ method: "remote/heartbeat" });
      assert.equal(stream.lastActivityAt, h.clock.now);
      assert.deepEqual(failures, []);
      ws.onerror();
      assert.equal(stream.readyState, 0);
      assert.deepEqual(failures, ["all-channels-disconnected"]);
      await h.clock.advance(1000);
      assert.equal(h.sockets.length, 1, "发生真实故障后的新握手仍需遵守等待时间");
      stream.close();
    });
  }
});

test("Harness 设备授权失效不享受 HTTP 容错，下游或次通道错误不影响已授权的实时连接", async () => {
  await withConnectionLifecycleHarness({}, async h => {
    const stream = { readyState: 1, lastActivityAt: h.clock.now };
    h.cs.setStream(stream);
    for (const extra of [{ backendAuthRequired: true }, { secondaryChannel: true }, {}]) {
      h.setApi(async () => {
        throw Object.assign(new Error("unauthorized"), { code: 401, ...extra });
      });
      await assert.rejects(h.connection.syncConnectionState(stream), /unauthorized/);
      assert.equal(h.coreState.getTransportConnected(), Boolean(extra.backendAuthRequired || extra.secondaryChannel));
    }
  });
});

test("回环工作区收到系统 offline 后不拆直连和共享流，冷启动与回前台也可连接", async () => {
  const origin = "http://127.0.0.1:45223/";
  await withChannelsHarness(async h => {
    h.navigator.onLine = false;
    const stream = h.channels.createChannelEventStream();
    await h.clock.flushMicrotasks();
    assert.equal(h.sockets.length, 1);
    const ws = h.sockets[0];
    ws.open();
    ws.emitJson({ method: "remote/streamReady", channelEpoch: "local", cursor: 1, events: [] });
    h.fireWindow("offline");
    await h.clock.advance(6500);
    h.fireDocument("visibilitychange");
    assert.equal(ws.closed, false);
    assert.equal(stream.readyState, 1);
    stream.close();
  }, origin);
  await withEventsClientHarness({ origin: "http://[::1]:45223/", onLine: false }, async h => {
    const stream = h.client.createRemoteEventStream();
    h.fireWindow("offline");
    await h.clock.advance(6500);
    h.fireVisibility(true);
    h.fireVisibility(false);
    assert.ok(h.sent.some(msg => msg.online === true));
    assert.equal(
      h.sent.some(msg => msg.online === false),
      false,
    );
    stream.close();
  });
});

test("本机页面在离线事件和宽限期后仍按实际 Harness 通道判定", async () => {
  await withConnectionLifecycleHarness({ loadPageLifecycle: true, createdAtMs: 1 }, async h => {
    Object.assign(h.location, { hostname: "localhost", protocol: "http:" });
    const changes = [];
    h.cs.setStream({ readyState: 1, noteNetworkChange: options => changes.push(options) });
    h.pageLifecycle.installPageLifecycle();
    h.navigator.onLine = false;
    for (const cb of h.winListeners.get("offline")) cb();
    await h.clock.advance(6500);
    assert.equal(h.cs.isNetworkOnline(), true);
    assert.equal(h.coreState.getTransportConnected(), true);
    assert.equal(
      changes.some(event => event.online === false),
      false,
    );
  });
});

test("Windows 自动恢复与用户唤醒合并探活，只处理本机客户端，复用既有在线连接", async () => {
  for (const isElvesClient of [false, true]) {
    await withConnectionLifecycleHarness({ loadPageLifecycle: true, createdAtMs: 1, isElvesClient }, async h => {
      Object.assign(h.location, { hostname: "127.0.0.1", protocol: "http:" });
      const changes = [];
      const source = { readyState: 1, hasContinuousCursor: true, noteNetworkChange: opts => changes.push(opts) };
      h.cs.setStream(source);
      h.pageLifecycle.installPageLifecycle();
      for (const cb of h.winListeners.get("elves:system-resume")) {
        cb();
        await h.clock.advance(200);
        cb();
      }
      await h.clock.advance(200);
      assert.equal(changes.filter(opts => opts.reason === "route-change").length, isElvesClient ? 1 : 0);
      assert.equal(h.cs.stream, source);
      assert.equal(h.coreState.getTransportConnected(), true);
    });
  }
});

test("主通道首帧撤权直接交给授权控制器，不先报在线或丢弃撤权", async () => {
  await withChannelsHarness(async h => {
    const stream = h.channels.createChannelEventStream();
    const events = [];
    stream.onmessage = event => events.push(JSON.parse(event.data).method);
    await h.clock.flushMicrotasks();
    h.sockets[0].open();
    h.sockets[0].emitJson({ method: "remote/unauthorized" });
    assert.deepEqual(events, ["remote/unauthorized"]);
    assert.equal(stream.readyState, 0);
    stream.close();
  });
});

test("手机端短暂 offline (<1.2s) 切回 online 不拆活连接，通过 ping/pong 验活保持零断连", async () => {
  await withChannelsHarness(async h => {
    const stream = h.channels.createChannelEventStream();
    let errors = 0;
    let fluctuations = 0;
    let opens = 0;
    stream.onopen = () => {
      opens++;
    };
    stream.onerror = () => {
      errors++;
    };
    stream.onfluctuation = () => {
      fluctuations++;
    };

    await h.clock.flushMicrotasks();
    assert.equal(h.sockets.length, 1);
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "epoch-1", cursor: 5, reset: false, events: [], pingSupported: true });
    assert.equal(opens, 1);

    // 模拟 Wi-Fi 切换触发 500ms 短暂 offline -> online
    h.navigator.onLine = false;
    h.fireWindow("offline");
    assert.equal(fluctuations, 1, "瞬时 offline 先触发软波动回调");
    assert.equal(errors, 0, "1.2s 防抖期内不得立即触发硬断线 onerror");
    assert.equal(ws1.closed, false, "防抖期内不立即拆掉原连接");

    await h.clock.advance(500);
    assert.equal(errors, 0);
    h.navigator.onLine = true;
    h.fireWindow("online");

    // 回到 online 后主动对存活连接发轻量 ping 验活
    const pingFrame = ws1.sent.find(frame => frame.type === "ping");
    assert.ok(pingFrame, "切回 online 必须主动发轻量 ping 验活");
    ws1.emitJson({ method: "remote/pong", id: pingFrame.id });

    await h.clock.advance(4000);
    assert.equal(errors, 0, "收到 remote/pong 确认存活后零断连");
    assert.equal(h.sockets.length, 1, "活连接不无谓重建");
    assert.equal(stream.readyState, 1);
    stream.close();
  });
});

test("Harness 同一缺口日志两次无进展后只要求一次快照，保留连接并继续消费", async () => {
  await withChannelsHarness(async h => {
    const { stream, ws } = await openReadyStream(h);
    const methods = [];
    stream.onmessage = event => methods.push(JSON.parse(event.data).method);
    let reads = 0;
    h.setFetch(async () => {
      reads++;
      return Response.json({ method: "remote/streamReady", channelEpoch: "epoch-1", cursor: 1, events: [] });
    });
    ws.emitJson({ method: "turn/started", channelEpoch: "epoch-1", channelSequence: 3 });
    for (let i = 0; i < 8; i++) {
      await h.clock.advance(1000);
      await h.clock.flushMicrotasks();
    }
    assert.equal(reads, 2);
    ws.emitJson({ method: "turn/completed", channelEpoch: "epoch-1", channelSequence: 4 });
    assert.deepEqual(methods, ["remote/resync", "turn/completed"]);
    assert.equal(stream.readyState, 1);
    stream.close();
  });
});

test("Harness 握手拒绝嵌套握手和跨代回放，不投递错误事件", async () => {
  for (const invalid of [
    { method: "remote/streamReady", channelEpoch: "server", cursor: 1, channelSequence: 1, events: [] },
    { method: "turn/started", channelEpoch: "older", channelSequence: 1 },
  ]) {
    await withChannelsHarness(async h => {
      const stream = h.channels.createChannelEventStream();
      const methods = [];
      stream.onmessage = event => methods.push(JSON.parse(event.data).method);
      await h.clock.flushMicrotasks();
      h.sockets[0].open();
      h.sockets[0].emitJson({ method: "remote/streamReady", channelEpoch: "server", cursor: 0, events: [invalid] });
      assert.equal(stream.readyState, 0);
      assert.deepEqual(methods, []);
      stream.close();
    });
  }
});

test("Harness 补读返回其他服务的日志时不切换在线 WS 的代次，后续合法帧仍能应用", async () => {
  await withChannelsHarness(async h => {
    const { stream, ws } = await openReadyStream(h);
    const applied = [];
    stream.onmessage = event => applied.push(JSON.parse(event.data).method);
    h.setFetch(async () =>
      Response.json({
        method: "remote/streamReady",
        channelEpoch: "retired",
        cursor: 0,
        reset: true,
        events: [{ method: "stale/event", channelEpoch: "retired", channelSequence: 1 }],
      }),
    );
    ws.emitJson({ method: "turn/started", channelEpoch: "epoch-1", channelSequence: 3 });
    await h.clock.advance(500);
    await h.clock.flushMicrotasks();
    ws.emitJson({ method: "turn/completed", channelEpoch: "epoch-1", channelSequence: 4 });
    assert.deepEqual(applied, ["remote/resync", "turn/completed"]);
    assert.equal(stream.readyState, 1);
    stream.close();
  });
});

test("Harness 连接监督：首帧确认、短连接保留退避、稳定 30 秒才重新从 500ms 开始", async () => {
  await withChannelsHarness(async h => {
    const stream = h.channels.createChannelEventStream();
    const ready = { method: "remote/streamReady", channelEpoch: "supervised", cursor: 0, events: [] };
    await h.clock.flushMicrotasks();
    for (const [index, delay] of [500, 1000, 2000, 4000, 8000, 10000, 500].entries()) {
      const ws = h.sockets[index];
      ws.open();
      assert.equal(stream.readyState, 0, "HTTP 101 还不能证明实时流就绪");
      ws.emitJson(ready);
      assert.equal(stream.readyState, 1);
      if (index === 6) await h.clock.advance(30000);
      ws.onerror();
      stream.noteNetworkChange({ reason: "resume-open", online: true });
      await h.clock.advance(delay - 1);
      assert.equal(h.sockets.length, index + 1, "重复探测不得击穿退避");
      await h.clock.advance(1);
      assert.equal(h.sockets.length, index + 2);
    }
    h.sockets.at(-1).open();
    h.sockets.at(-1).emitJson({ method: "remote/heartbeat" });
    assert.equal(stream.readyState, 0, "普通心跳不得顶替握手");
    stream.close();
    await h.clock.advance(30000);
    assert.equal(h.sockets.length, 8);
  });
});

test("Wi-Fi↔5G 静默半开死链：noteNetworkChange 触发 ping 超时 2.5s 内无感切链并保留增量游标", async () => {
  await withChannelsHarness(async h => {
    let errors = 0;
    const { stream, ws: ws1 } = await openReadyStream(h, {
      cursor: 12,
      handlers: {
        onerror: () => {
          errors++;
        },
      },
    });

    // 模拟 Wi-Fi 切 5G，navigator.onLine 始终为 true，旧 TCP 静默半开无回包
    stream.noteNetworkChange({ reason: "route-change", online: true });
    assert.equal(
      ws1.sent.some(frame => frame.type === "ping"),
      true,
    );
    assert.equal(errors, 0);

    // 2.5s 无 pong 即判定半开死亡并重连（不再等 75s）
    await h.clock.advance(2500);
    assert.equal(ws1.closed, true, "2.5s 无回包必须切断半开死链");
    assert.equal(errors, 1);

    // 内层 500ms 退避后立刻建立新连接且携带原 epoch & after=12 增量游标
    await h.clock.advance(500);
    assert.equal(h.sockets.length, 2);
    assert.match(h.sockets[1].url, /epoch=epoch-1&after=12/, "重建连接必须保留 ChannelEventMerger 增量游标");
    stream.close();
  });
});

test("Read-Over-WS 5s 静默主动 ping：健康慢查询收到 pong 继续等待，半开死链 8s 内切出回落 HTTP", async () => {
  await withChannelsHarness(async h => {
    const { stream, ws: ws1 } = await openReadyStream(h);

    // 1) 健康慢查询：5s 触发 ping -> 收到 pong -> 10s 返回真实结果，不误杀
    const slowRpc = h.channels.requestReadOverWs("thread", { threadId: "t1" });
    const rpcReq = ws1.sent.find(frame => frame.type === "rpc");
    assert.ok(rpcReq);
    await h.clock.advance(5000);
    const ping1 = ws1.sent.find(frame => frame.type === "ping");
    assert.ok(ping1, "RPC 5s 零下行帧应主动发 ping 验活");
    ws1.emitJson({ method: "remote/pong", id: ping1.id });
    await h.clock.advance(5000);
    ws1.emitJson({ method: "remote/rpcResult", id: rpcReq.id, status: 200, body: { ok: true } });
    const slowResult = await slowRpc;
    assert.equal(slowResult.status, 200);
    assert.equal(ws1.closed, false, "健康慢查询绝不能被 ping 误杀");

    // 2) 半开死链：5s 触发 ping -> 3s 无 pong -> 8s 内切断并 reject wsTransportUnavailable 回落 HTTP
    const deadRpc = h.channels.requestReadOverWs("thread", { threadId: "t2" });
    await h.clock.advance(5000);
    assert.equal(ws1.sent.filter(frame => frame.type === "ping").length, 2);
    await h.clock.advance(3000);
    await assert.rejects(deadRpc, error => error.wsTransportUnavailable === true);
    assert.equal(ws1.closed, true, "半开死链应在 8s 内切出，而非等待 22s");
    stream.close();
  });
});

test("兼容旧版服务端（未宣告 pingSupported）：切网和慢查询绝不发送 ping 误杀连接", async () => {
  await withChannelsHarness(async h => {
    const { stream, ws: ws1 } = await openReadyStream(h, { channelEpoch: "epoch-legacy", pingSupported: null });

    stream.noteNetworkChange({ reason: "route-change", online: true });
    const slowRpc = h.channels.requestReadOverWs("thread", { threadId: "legacy-1" });
    await h.clock.advance(10_000);
    assert.equal(
      ws1.sent.some(frame => frame.type === "ping"),
      false,
      "旧服务端未宣告 pingSupported 不得发 ping",
    );
    assert.equal(ws1.closed, false, "不得误杀旧版服务端连接");
    const req = ws1.sent.find(frame => frame.type === "rpc");
    ws1.emitJson({ method: "remote/rpcResult", id: req.id, status: 200, body: { ok: true } });
    assert.equal((await slowRpc).status, 200);
    stream.close();
  });
});
test("第 1 轮回归：Read-Over-WS 收到无关帧后自重挂 5s 探活、watch send 抛错不双 fail、原生显式断网不被滞后 onLine 反转、同 epoch reset 清连续游标", async () => {
  await withChannelsHarness(async h => {
    // 1) Read-Over-WS 在前 5s 收到无关帧后切网进入半开，自重挂 5s ping 仍能在 ~8s 切出（不退化到 24s）
    const stream = h.channels.createChannelEventStream();
    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "ep-1", cursor: 1, reset: false, events: [], pingSupported: true });
    assert.equal(stream.hasContinuousCursor, true, "首次冷启动无 reset/gap 建立基线后持续存活应视为连续游标");

    const rpc = h.channels.requestReadOverWs("thread", { threadId: "t-rearm" });
    await h.clock.advance(1000);
    // T=1s 收到无关帧刷新 activitySeq，之后进入静默半开
    ws1.emitJson({ method: "remote/heartbeat" });
    await h.clock.advance(4000); // T=5s 首次 5s 巡检看到 seq 已推进，自动重挂下一轮 5s
    assert.equal(
      ws1.sent.some(frame => frame.type === "ping"),
      false,
    );
    await h.clock.advance(5000); // T=10s 连续 5s 零下行帧，发 ping
    assert.equal(
      ws1.sent.some(frame => frame.type === "ping"),
      true,
    );
    await h.clock.advance(3000); // T=13s 无 pong，立即切出
    await assert.rejects(rpc, error => error.wsTransportUnavailable === true);
    assert.equal(ws1.closed, true);

    // 2) 重连后同 epoch 且无 reset 才是连续游标；若服务端发同 epoch reset:true（即使 cursor 不变）必须清连续标记并投递 resync
    const receivedMethods = [];
    stream.onmessage = e => receivedMethods.push(JSON.parse(e.data).method);
    await h.clock.advance(500);
    const ws2 = h.sockets[1];
    ws2.open();
    ws2.emitJson({ method: "remote/streamReady", channelEpoch: "ep-1", cursor: 1, reset: false, events: [], pingSupported: true });
    assert.equal(stream.hasContinuousCursor, true, "同 epoch 无 reset/gap 必须标记连续游标");
    ws2.emitJson({ method: "remote/streamReady", channelEpoch: "ep-1", cursor: 1, reset: true, events: [], pingSupported: true });
    assert.equal(stream.hasContinuousCursor, false, "同 epoch reset:true 必须清除连续游标标记");
    assert.equal(receivedMethods.includes("remote/resync"), true, "同 epoch reset:true 必须投递 remote/resync");

    // 3) entry.watch 空闲 20s 发 ping 时若 socket.send 同步抛错，仅触发 1 次 fail（绝不二次误报 socket-open-timeout）
    let watchErrors = 0;
    stream.onerror = () => {
      watchErrors++;
    };
    ws2.send = () => {
      throw new Error("broken pipe");
    };
    await h.clock.advance(20_000);
    assert.equal(watchErrors, 1, "send 抛错后不得在同一次 watch 周期内二次 fail");
    assert.equal(h.diagnostics.filter(d => d.name === "socket.timeout" && d.fields.reason === "socket-open-timeout").length, 0);

    // 4) Android 原生显式传 online:false 但 WebView navigator.onLine 滞后为 true，1.2s 到期必须真实断开而非反转成 online:true
    await h.clock.advance(1000); // 第二次闪断，上一条流只稳定了 20 秒。
    const ws3 = h.sockets[2];
    ws3.open();
    ws3.emitJson({ method: "remote/streamReady", channelEpoch: "ep-1", cursor: 1, reset: false, events: [], pingSupported: true });
    h.navigator.onLine = true;
    const errorsBeforeExplicitOffline = watchErrors;
    stream.noteNetworkChange({ reason: "offline", online: false });
    await h.clock.advance(1200);
    assert.equal(ws3.closed, true, "显式原生断网在 1.2s 防抖到期后必须拆除死链");
    assert.equal(watchErrors, errorsBeforeExplicitOffline + 1);
    assert.equal(h.sockets.length, 3, "显式断网期间不得自动重建新连接");
    stream.close();
  });
});

test("第 1 轮回归：SharedWorker 离线防抖不假在线死锁、旧 worker 回落 resume、多标签单标签离线不拆健康标签共享流", async () => {
  await withEventsClientHarness({ onLine: true }, async h => {
    const s = h.client.createRemoteEventStream();
    let streamErrors = 0;
    s.onerror = () => {
      streamErrors++;
    };
    // 模拟旧版 elves-events-v4 worker（不带 networkChange: true）
    h.worker.port.onmessage({ data: { type: "ready", rpc: true } });
    h.worker.port.onmessage({ data: { type: "open", continuous: true } });
    assert.equal(s.hasContinuousCursor, true, "SharedWorker 模式必须透传 hasContinuousCursor");
    const openedAt = s.lastActivityAt;
    await h.clock.advance(1000);
    h.worker.port.onmessage({ data: { type: "pong" } });
    h.worker.port.onmessage({ data: { type: "open", continuous: true } });
    assert.equal(s.lastActivityAt, openedAt, "Worker 自身存活或重复报告 OPEN 不是服务端新心跳");
    h.worker.port.onmessage({ data: { type: "event", data: JSON.stringify({ method: "remote/heartbeat" }) } });
    assert.equal(s.lastActivityAt, h.clock.now);

    // 触发 offline 防抖期间（<1.2s）收到 poll 触发的 noteNetworkChange 或页面切后台回前台，不得误清防抖造成假 OPEN 死锁
    h.navigator.onLine = false;
    h.fireWindow("offline");
    const pendingRpcDuringDebounce = await h.rpcBridge("thread", { threadId: "t1" });
    assert.equal(pendingRpcDuringDebounce, null, "离线防抖期内 Read-Over-WS 应直接回落 HTTP");
    s.noteNetworkChange({ reason: "poll", online: true });
    h.fireVisibility(true);
    h.fireVisibility(false);
    await h.clock.advance(1200);
    assert.equal(streamErrors, 1, "离线防抖到期必须落地 enterOffline 报 onerror，绝不卡死在假 OPEN");
    assert.equal(s.readyState, 0);

    // 网络恢复时对旧版 worker 必须回落发 resume 而非被旧 worker 静默丢弃的 network-change
    h.sent.length = 0;
    h.navigator.onLine = true;
    h.fireWindow("online");
    assert.equal(
      h.sent.some(m => m.type === "resume" && m.online === true),
      true,
      "旧 worker 必须回落发送 resume",
    );
    assert.equal(
      h.sent.some(m => m.type === "network-change"),
      false,
    );
    s.close();
  });

  // 验证 Worker 端多标签隔离：标签 A 报 network-change(online:false) 时，标签 B 仍在线不得拆毁共享流
  const workerNoteChangeCalls = [];
  let workerStreamClosed = 0;
  await withEventsWorkerHarness(
    {
      createChannelEventStream: () => ({
        readyState: 1,
        hasContinuousCursor: true,
        noteNetworkChange(opts) {
          workerNoteChangeCalls.push(opts);
        },
        noteResume() {},
        close() {
          workerStreamClosed++;
        },
      }),
    },
    async ({ workerSelf }) => {
      const portA = createWorkerPort();
      const portB = createWorkerPort();
      workerSelf.onconnect({ ports: [portA] });
      workerSelf.onconnect({ ports: [portB] });
      portA.onmessage({ data: { type: "subscribe", online: true } });
      portB.onmessage({ data: { type: "subscribe", online: true } });
      assert.equal(portA.sent[0].networkChange, true, "新版 worker ready 必须声明 networkChange:true");
      portA.onmessage({ data: { type: "network-change", online: false, reason: "offline" } });
      assert.equal(workerStreamClosed, 0, "标签 B 仍在线时标签 A 离线绝不能关闭共享流");
      assert.equal(workerNoteChangeCalls.length, 0, "标签 B 仍在线时不得将单标签离线透传给共享 stream");
    },
  );
});
test("第 2 轮回归：显式离线后滞后 onLine=false 仍可恢复、1000ms ping 防节流误杀、oncursor/SharedWorker 游标同步、poll 不破坏防抖、宽限态半开防闪绿", async () => {
  await withChannelsHarness(async h => {
    // 1) Android 显式离线 + 滞后 navigator.onLine=false，经 deferOpen + resume-open 成功清死锁重建连接
    const cursorEvents = [];
    const stream = h.channels.createChannelEventStream();
    stream.oncursor = info => cursorEvents.push(info.continuous);
    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "ep-a", cursor: 2, reset: false, events: [], pingSupported: true });
    assert.equal(cursorEvents.at(-1), true, "主通道首帧 streamReady 后必须通过 oncursor 推送 true");

    // 1000ms 内连续两次切网探活：第一次发 ping 后 100ms 收到 pong，300ms 后再切网须延迟到 1000ms 后才发第二次 ping，
    // 且超时从实际发包时刻起算（不被服务端 250ms 节流丢包误杀）
    stream.noteNetworkChange({ reason: "route-change", online: true });
    assert.equal(ws1.sent.filter(f => f.type === "ping").length, 1);
    await h.clock.advance(100);
    ws1.emitJson({ method: "remote/pong", id: ws1.sent.at(-1).id });
    await h.clock.advance(200); // 距上次发包仅 300ms
    stream.noteNetworkChange({ reason: "route-change", online: true });
    assert.equal(ws1.sent.filter(f => f.type === "ping").length, 1, "<1000ms 内的第二次切网不得立刻连发 ping 撞服务端节流");
    await h.clock.advance(699);
    assert.equal(ws1.sent.filter(f => f.type === "ping").length, 1);
    await h.clock.advance(1); // 刚好满 1000ms 补发第二次 ping
    assert.equal(ws1.sent.filter(f => f.type === "ping").length, 2, "满 1000ms 后必须自动补发延迟的 ping");
    await h.clock.advance(2000); // 距实际发包 2000ms < 2500ms，不得提前判死
    assert.equal(ws1.closed, false);
    ws1.emitJson({ method: "remote/pong", id: ws1.sent.at(-1).id });
    await h.clock.advance(1000);
    assert.equal(ws1.closed, false, "延迟补发的 ping 收到 pong 后连接必须保持健康");

    // 2) 直连 channels.js 在离线防抖期间收到 reason="poll" 不得误清 offlineTimer / explicitOffline
    h.navigator.onLine = false;
    stream.noteNetworkChange({ reason: "offline", online: false });
    await h.clock.advance(500);
    stream.noteNetworkChange({ reason: "poll", online: true });
    await h.clock.advance(700); // 满 1200ms 到期
    assert.equal(ws1.closed, true, "防抖期内 poll 不得撤销显式离线拆除");

    // 3) 显式离线且 navigator.onLine 仍滞后为 false 时，先 deferOpen 再 resume-open 必须解除死锁并建新连
    const socketsBeforeRecovery = h.sockets.length;
    stream.noteNetworkChange({ reason: "route-change", online: true, deferOpen: true });
    assert.equal(h.sockets.length, socketsBeforeRecovery, "deferOpen:true 仅清标志不立即重复开新连");
    stream.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(h.sockets.length, socketsBeforeRecovery + 1, "resume-open 在 navigator.onLine=false 滞后下也必须立即恢复建连");

    // 4) 服务端重启换新 channelEpoch 时连续游标必须置为 false，并经 oncursor 广播
    const ws2 = h.sockets.at(-1);
    ws2.open();
    ws2.emitJson({ method: "remote/streamReady", channelEpoch: "ep-b", cursor: 0, reset: false, events: [], pingSupported: true });
    assert.equal(stream.hasContinuousCursor, false, "服务端重启切换 epoch 时连续游标必须降为 false");
    assert.equal(cursorEvents.at(-1), false);
    stream.close();
  });

  // 5) SharedWorker 端收到 network-change(deferOpen:true) 绝不跳过立即重连，且透传 { type: "cursor" }
  const workerCalls = [];
  let workerStreamRef = null;
  await withEventsWorkerHarness(
    {
      createChannelEventStream: () => {
        workerStreamRef = {
          readyState: 1,
          hasContinuousCursor: false,
          oncursor: null,
          noteNetworkChange(opts) {
            workerCalls.push(opts);
          },
          noteResume() {},
          close() {},
        };
        return workerStreamRef;
      },
    },
    async ({ workerSelf }) => {
      const port = createWorkerPort();
      workerSelf.onconnect({ ports: [port] });
      port.onmessage({ data: { type: "subscribe", online: true } });
      port.onmessage({ data: { type: "network-change", online: true, reason: "route-change", deferOpen: true } });
      assert.equal(workerCalls.length, 1);
      assert.equal(workerCalls[0].deferOpen, undefined, "SharedWorker 独立上下文不得透传 deferOpen:true 跳过 update()");
      workerStreamRef.oncursor?.({ continuous: true });
      assert.equal(
        port.sent.some(m => m.type === "cursor" && m.continuous === true),
        true,
        "Worker 必须向端口广播 cursor 连续态变化",
      );
    },
  );
});
test("软重连宽限态：已在线遇短波动保持 connected=true、顶栏柔和显示重连中、快速复探恢复或超时降级硬离线", async () => {
  let retiredCount = 0;
  let scheduledRetiredCount = 0;
  let sessionProbeCalls = 0;
  let nextProbeShouldFail = true;

  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-1",
      createdAtMs: 1,
      routes: [{ origin: "https://mobile.shares.zrok.io", name: "zrok" }],
      onRetireScheduledMessageRead: () => {
        scheduledRetiredCount++;
      },
      api: async reqPath => {
        if (reqPath === "/api/session") {
          sessionProbeCalls++;
          if (nextProbeShouldFail) throw new TypeError("transient route switch");
          return { device: { id: "dev-1", createdAtMs: 1 }, serviceConnected: true };
        }
        return { ok: true };
      },
    },
    async ({ clock, indicator, navigator, coreState, connState, connection, publishedMeasurements }) => {
      const snapshots = [];
      const unsubIndicator = connState.subscribeConnectionIndicator(snap => snapshots.push(snap));
      const mockStream = {
        transport: "fallback",
        readyState: 1,
        hasContinuousCursor: true,
        networkChanges: 0,
        noteNetworkChange() {
          this.networkChanges++;
        },
        close() {
          this.readyState = 2;
        },
      };
      connState.setStream(mockStream);
      connState.setConnectionRtt({
        deviceId: "dev-1",
        nativeVersion: 1,
        connectionVersion: connState.connectionCycleVersion,
        milliseconds: 48,
      });
      connState.renderConnectionIndicator();
      assert.equal(indicator.textContent, "48ms", "已在线稳态单通道应显示实时延迟");
      assert.equal(indicator.classList.contains("online"), true);
      assert.equal(indicator.classList.contains("pending"), false);
      assert.equal(indicator.disabled, false);
      assert.equal(indicator.getAttribute("aria-busy"), "false");
      assert.equal(snapshots.at(-1)?.rttMs, 48);
      assert.equal(snapshots.at(-1)?.reconnecting, false);

      // 1) 发生短暂波动进入宽限态：connected 保持 true，顶栏柔和显示“重连中…”且按钮可点击
      mockStream.readyState = 0;
      const entered = connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 4500,
        onExpire: () => {
          retiredCount++;
          connection.setConnection(false);
        },
      });
      assert.equal(entered, true);
      assert.equal(coreState.getConnected(), true, "宽限期内不得把 connected 置为 false");
      assert.equal(connState.connectionReconnecting, true);
      assert.equal(connState.foregroundReadsRetired, false, "宽限期不得提前退役前台读取");
      assert.equal(indicator.textContent, "重连中…", "软重连宽限期单通道顶栏应柔和显示重连中…");
      assert.equal(indicator.classList.contains("pending"), true);
      assert.equal(indicator.classList.contains("online"), false);
      assert.equal(indicator.disabled, false);
      assert.equal(scheduledRetiredCount, 0, "进入宽限期不触发硬离线副作用");
      assert.equal(snapshots.at(-1)?.reconnecting, true);
      assert.equal(snapshots.at(-1)?.connected, true);

      // 2) 宽限期内探测返回失败且 preserveGrace=true 时，仍不提前降级硬离线
      await assert.rejects(connection.syncConnectionState(mockStream, { recoveryProbe: true, preserveGrace: true }));
      assert.equal(coreState.getConnected(), true);
      assert.equal(scheduledRetiredCount, 0);

      // 3) 2 秒后网络恢复、WS 打开且探测成功：立即无缝恢复在线，且宽限到期后不再误触发硬离线
      await clock.advance(2000);
      nextProbeShouldFail = false;
      mockStream.readyState = 1;
      const synced = await connection.syncConnectionState(mockStream, { recoveryProbe: true, preserveGrace: true });
      assert.equal(synced, true);
      assert.equal(coreState.getConnected(), true);
      assert.equal(connState.connectionReconnecting, false);
      await clock.advance(5000);
      assert.equal(retiredCount, 0, "恢复后旧宽限计时器必须已撤销");
      assert.equal(coreState.getConnected(), true);

      // 4) 再次进入宽限态且持续断网超过 4500ms：到期正式降级硬离线并退役读取
      mockStream.readyState = 0;
      navigator.onLine = false;
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 4500,
        onExpire: () => {
          retiredCount++;
          connection.setConnection(false);
        },
      });
      await clock.advance(4499);
      assert.equal(coreState.getConnected(), true);
      await clock.advance(1);
      assert.equal(retiredCount, 1);
      assert.equal(scheduledRetiredCount, 1);
      assert.equal(coreState.getConnected(), false, "持续断网超过宽限期必须正式降级为硬离线");
      assert.equal(indicator.textContent, "连接中断", "硬离线必须显示短描述「连接中断」");
      assert.equal(indicator.classList.contains("online"), false);
      assert.equal(indicator.classList.contains("pending"), false);
      assert.equal(snapshots.at(-1)?.connected, false);
      const latestMeasurements = publishedMeasurements.at(-1);
      assert.equal(latestMeasurements.length, 1);
      assert.equal(latestMeasurements[0].status, "unknown", "硬离线后广播给 channels 的测量状态必须回归 unknown");
      assert.ok(sessionProbeCalls >= 2);
      unsubIndicator();
    },
  );
});

test("编辑器与门禁区分业务只读与硬离线：硬离线允许继续编辑草稿但拦截定时发送/修改，业务只读才锁编辑器", async () => {
  const pmModule = await import("../assets/harness/features/composer/prosemirror-prompt.js");
  const { createProseMirrorPromptBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts");

  // 1) 硬离线 + 非业务只读：action-guards 以 OFFLINE 拦截定时与即时发送
  const offlineBase = {
    connected: false,
    readOnly: false,
    hasThread: true,
    supportsScheduled: true,
    hasDraft: true,
    nowMs: 1_000_000,
    scheduledAtMs: 1_060_000,
  };
  const offlineSchedule = canScheduleMessage(offlineBase);
  assert.equal(offlineSchedule.allowed, false, "硬离线必须阻止定时发送/修改");
  assert.equal(offlineSchedule.code, ACTION_GUARD_CODES.OFFLINE);
  assert.match(offlineSchedule.reason, /离线|断开|连接/);
  const offlineSend = canSendMessage(offlineBase);
  assert.equal(offlineSend.allowed, false);
  assert.equal(offlineSend.code, ACTION_GUARD_CODES.OFFLINE);
  const offlineQueue = canQueueMessage({ ...offlineBase, running: true, supportsQueue: true });
  assert.equal(offlineQueue.allowed, false);
  assert.equal(offlineQueue.code, ACTION_GUARD_CODES.OFFLINE);
  const offlineAll = evaluateComposerGuards(offlineBase);
  assert.equal(offlineAll.schedule.code, ACTION_GUARD_CODES.OFFLINE);
  assert.equal(offlineAll.send.code, ACTION_GUARD_CODES.OFFLINE);
  assert.equal(offlineAll.startGoal.code, ACTION_GUARD_CODES.SCHEDULE_MODE_CONFLICT, "含定时时间时目标模式优先报定时冲突");
  const offlineGoal = evaluateComposerGuards({ ...offlineBase, scheduledAtMs: null });
  assert.equal(offlineGoal.startGoal.code, ACTION_GUARD_CODES.OFFLINE, "无定时冲突时硬离线拦截目标模式");

  // 2) 业务只读（即使在线）：action-guards 以 READ_ONLY 拦截（与 OFFLINE 语义严格区分）
  const readOnlySchedule = canScheduleMessage({ ...offlineBase, connected: true, readOnly: true });
  assert.equal(readOnlySchedule.allowed, false);
  assert.equal(readOnlySchedule.code, ACTION_GUARD_CODES.READ_ONLY);
  assert.notEqual(readOnlySchedule.code, ACTION_GUARD_CODES.OFFLINE);

  // 3) 在线可写（含软重连宽限态 connected=true）：允许合法未来定时，拦截过期时间
  const onlineSchedule = canScheduleMessage({ ...offlineBase, connected: true, readOnly: false });
  assert.equal(onlineSchedule.allowed, true);
  assert.equal(onlineSchedule.code, ACTION_GUARD_CODES.ALLOWED);
  const pastSchedule = canScheduleMessage({ ...offlineBase, connected: true, readOnly: false, scheduledAtMs: 999_000 });
  assert.equal(pastSchedule.allowed, false);
  assert.equal(pastSchedule.code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);

  // 4) ProseMirror 桥接器仅受业务 readOnly 约束，硬离线非业务只读保持可编辑，并完整保留 .inline-scheduled 节点
  let capturedReadOnlyFn = null;
  let capturedDoc = null;
  const fakePmModule = {
    ...pmModule,
    mountProseMirrorPrompt(_el, hooks) {
      capturedReadOnlyFn = hooks.isReadOnly;
      capturedDoc = pmModule.buildDocFromParts("", [], false, null);
      return {
        view: { isDestroyed: false, focus() {} },
        getExtracted: () => pmModule.extractStateFromDoc(capturedDoc),
        resetState: doc => {
          capturedDoc = doc;
        },
        setDisabled() {},
        focus() {},
        insertText() {},
        destroy() {},
      };
    },
  };
  const bridge = createProseMirrorPromptBridge(fakePmModule);
  const makePromptEl = () => ({ dataset: {}, addEventListener: noop, removeEventListener: noop });
  const initialSnapshot = {
    text: "离线保留草稿",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    hasGoal: false,
    scheduledAtMs: 1_060_000,
  };
  const writableHandle = bridge.createPromptEditor({
    element: makePromptEl(),
    initialSnapshot,
    readOnly: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    sendShortcut: "ctrl_enter",
    onDocChanged() {},
  });
  assert.equal(capturedReadOnlyFn(), false, "硬离线但非业务只读时编辑器 isReadOnly() 必须为 false");
  const extracted = pmModule.extractStateFromDoc(capturedDoc);
  assert.equal(extracted.text, "离线保留草稿");
  assert.equal(extracted.scheduledAtMs, 1_060_000, "ProseMirror 文档模型必须完整保留定时发送节点");
  writableHandle.destroy();

  const readOnlyHandle = bridge.createPromptEditor({
    element: makePromptEl(),
    initialSnapshot,
    readOnly: true,
    allowSkills: false,
    allowedSkillBackend: "",
    sendShortcut: "ctrl_enter",
    onDocChanged() {},
  });
  assert.equal(capturedReadOnlyFn(), true, "业务只读时编辑器 isReadOnly() 必须为 true");
  readOnlyHandle.destroy();
});

test("第 1 轮回归：在线直接切网首探失败自动入宽限态、宽限期切会话不击穿宽限态、双通道宽限期柔和显示重连中", async () => {
  const dualRoutes = [
    { name: "zrok", origin: "https://mobile.shares.zrok.io" },
    { name: "ngrok", origin: "https://backup.ngrok-free.app" },
  ];
  // 1) 真实加载 connection.ts：在线直接切网首探失败自动进入宽限态、双通道柔和重连中、切会话不击穿宽限态、更短 4500ms + onExpire 生效
  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-2",
      routes: dualRoutes,
      api: async () => {
        throw new TypeError("5g dns warming up");
      },
    },
    async ({ clock, indicator, coreState, connState, connection }) => {
      const mockStream = { readyState: 0, noteNetworkChange() {} };
      connState.setStream(mockStream);
      const cycle = connState.connectionCycleVersion;
      const latVer = connState.connectionLatencyVersion;
      for (const r of dualRoutes) {
        connState.channelRtts.set(r.origin, {
          origin: r.origin,
          name: r.name,
          status: "ready",
          milliseconds: 32,
          deviceId: "dev-2",
          nativeVersion: 1,
          connectionVersion: cycle,
          latencyVersion: latVer,
        });
      }

      // 在线态直接 Wi-Fi↔5G 切网（未先入宽限态）发起 preserveGrace:true 探测失败：自动进入宽限态而非硬离线
      await assert.rejects(connection.syncConnectionState(mockStream, { recoveryProbe: true, preserveGrace: true, reason: "route-change" }));
      assert.equal(coreState.getConnected(), true, "在线直接切网首探失败必须自动进入宽限态，不得直接打入硬离线");
      assert.equal(connState.connectionReconnecting, true);
      assert.deepEqual(
        indicator.children.map(c => c.textContent),
        ["zrok 重连中…", "ngrok 重连中…"],
      );
      assert.deepEqual(
        indicator.children.map(c => c.className),
        ["connection-route pending", "connection-route pending"],
      );

      // 宽限期内切换会话调用 syncConnectionForActiveBackend：保持宽限态且不递增 connectionCycleVersion
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), true, "宽限期切换会话不得击穿宽限态");
      assert.equal(connState.connectionReconnecting, true);
      assert.equal(connState.connectionCycleVersion, cycle, "宽限期切换会话不得递增 connectionCycleVersion 废掉在途探测");

      // 重复进入 beginConnectionGrace 且传入更短 4500ms + onExpire：保留最新 onExpire 并按更早时间到期
      let expiredCalled = 0;
      connState.setConnectionOfflinePending(true);
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 4500,
        onExpire: () => {
          expiredCalled++;
          connection.setConnection(false);
        },
      });
      await clock.advance(4500);
      assert.equal(expiredCalled, 1, "后传入的 onExpire 与更短截止时间必须生效");
      assert.equal(coreState.getConnected(), false);
    },
  );

  // 2) connection-state.ts 双通道单路不可用标记、四重防污染、cancelConnectionProbe 与 isCurrentConnectionContext
  await withConnectionStateHarness({ connected: true, deviceId: "dev-dual", routes: dualRoutes }, async h => {
    const { cs, state, indicator } = h;
    const baseMeta = {
      deviceId: "dev-dual",
      nativeVersion: 1,
      connectionVersion: cs.connectionCycleVersion,
      latencyVersion: cs.connectionLatencyVersion,
    };
    cs.channelRtts.set(dualRoutes[0].origin, { ...dualRoutes[0], ...baseMeta, status: "ready", milliseconds: 15 });
    cs.channelRtts.set(dualRoutes[1].origin, { ...dualRoutes[1], ...baseMeta, status: "ready", milliseconds: 28 });
    cs.renderConnectionIndicator();

    assert.equal(indicator.classList.contains("dual-channel"), true);
    assert.equal(indicator.classList.contains("online"), true);
    assert.equal(indicator.classList.contains("pending"), false);
    assert.equal(indicator.children.length, 2);
    assert.equal(indicator.children[0].textContent, "zrok 15ms");
    assert.equal(indicator.children[0].className, "connection-route online");
    assert.equal(indicator.children[1].textContent, "ngrok 28ms");
    assert.equal(indicator.children[1].className, "connection-route online");

    const observedNow = cs.currentChannelMeasurements();
    cs.markMessageChannelUnavailable(dualRoutes[1].origin, observedNow);
    assert.equal(indicator.children[0].textContent, "zrok 15ms");
    assert.equal(indicator.children[1].textContent, "ngrok 暂不可用");
    assert.equal(indicator.children[1].className, "connection-route unavailable");
    assert.equal(indicator.classList.contains("online"), true, "另一条通道仍就绪时整体保持 online");

    const freshAfterFail = { ...dualRoutes[1], ...baseMeta, status: "ready", milliseconds: 19, latencyVersion: cs.connectionLatencyVersion + 1 };
    cs.setConnectionLatencyVersion(cs.connectionLatencyVersion + 1);
    cs.channelRtts.set(dualRoutes[1].origin, freshAfterFail);
    cs.renderConnectionIndicator();
    assert.equal(indicator.children[1].textContent, "ngrok 19ms");
    cs.markMessageChannelUnavailable(dualRoutes[1].origin, observedNow);
    assert.equal(indicator.children[1].textContent, "ngrok 19ms", "旧观测结果不得覆盖后续已完成的连接测量");
    cs.markMessageChannelUnavailable(dualRoutes[0].origin, [{ ...observedNow[0], deviceId: "other-dev" }]);
    assert.equal(indicator.children[0].textContent, "zrok 15ms", "跨设备旧观测不得污染当前设备");

    const ac1 = new AbortController();
    cs.setSessionRequest({ controller: ac1 });
    cs.setConnectionRtt({ milliseconds: 22, deviceId: "dev-dual", nativeVersion: 1, connectionVersion: cs.connectionCycleVersion });
    cs.cancelConnectionProbe({ preserveDisplay: true });
    assert.equal(ac1.signal.aborted, true, "preserveDisplay=true 仍须中止旧探测请求");
    assert.equal(cs.sessionRequest, null);
    assert.equal(cs.connectionRtt.milliseconds, 22, "preserveDisplay=true 必须保留当前延迟展示");
    assert.equal(cs.channelRtts.size, 2, "preserveDisplay=true 必须保留双通道测量缓存");

    const ac2 = new AbortController();
    const prevLatVer = cs.connectionLatencyVersion;
    cs.setSessionRequest({ controller: ac2 });
    cs.cancelConnectionProbe({ preserveDisplay: false });
    assert.equal(ac2.signal.aborted, true);
    assert.equal(cs.connectionRtt, null, "preserveDisplay=false 必须清空延迟缓存");
    assert.equal(cs.channelRtts.size, 0, "preserveDisplay=false 必须清空通道 RTT Map");
    assert.equal(cs.connectionLatencyVersion, prevLatVer + 1);
    assert.equal(cs.connectionLatencyFloor, prevLatVer + 1);

    const fakeStream = { readyState: 1 };
    cs.setStream(fakeStream);
    const validCtx = {
      source: fakeStream,
      deviceId: "dev-dual",
      nativeVersion: 1,
      connectionVersion: cs.connectionCycleVersion,
      pollVersion: cs.connectionPollVersion,
    };
    assert.equal(cs.isCurrentConnectionContext(validCtx), true);
    assert.equal(cs.isCurrentConnectionContext({ ...validCtx, source: {} }), false);
    assert.equal(cs.isCurrentConnectionContext({ ...validCtx, deviceId: "other" }), false);
    assert.equal(cs.isCurrentConnectionContext({ ...validCtx, nativeVersion: 2 }), false);
    assert.equal(cs.isCurrentConnectionContext({ ...validCtx, connectionVersion: cs.connectionCycleVersion + 1 }), false);
    assert.equal(cs.isCurrentConnectionContext({ ...validCtx, pollVersion: cs.connectionPollVersion + 1 }), false);
    state.pageLeaving = true;
    assert.equal(cs.isCurrentConnectionContext(validCtx), false, "页面离开时上下文必须判失效");
  });
});

test("第 2 轮回归：半开 OPEN 宽限期切会话不误清宽限、重复 onExpire 单次幂等、宽限到期不先闪绿、refreshAll 合流与半开流切断", async () => {
  // 0) 真实加载 connection.ts：半开 OPEN 宽限期切会话不误清宽限、到期最终核对不先闪绿、重复 onExpire 单次幂等
  let sessionCallCount = 0;
  let pendingResolve = null;
  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-r2",
      api: async (_p, _o, _m, signal) => {
        sessionCallCount++;
        return new Promise((_res, rej) => {
          pendingResolve = () => rej(new TypeError("half-open dead"));
          signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    },
    async ({ clock, indicator, coreState, connState, connection }) => {
      const halfOpenStream = { readyState: 1, noteNetworkChange() {} };
      connState.setStream(halfOpenStream);
      let expireCount = 0;
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 4500,
        onExpire: () => {
          expireCount += 10;
          connection.setConnection(false);
        },
      });
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 4500,
        onExpire: () => {
          expireCount += 1;
          connection.setConnection(false);
        },
      });
      connection.syncConnectionForActiveBackend();
      assert.equal(connState.connectionReconnecting, true, "半开 OPEN 宽限期切会话必须维持软重连宽限态");
      assert.equal(indicator.classList.contains("online"), false);

      await clock.advance(4500);
      assert.equal(sessionCallCount, 1, "到期流为 OPEN 时应发起最终核对");
      assert.equal(connState.connectionReconnecting, true, "核对完成前不得提前清宽限闪绿");
      assert.equal(indicator.classList.contains("online"), false, "核对完成前指示器绝不能闪绿");
      pendingResolve();
      await clock.flushMicrotasks();
      assert.equal(coreState.getConnected(), false, "最终核对失败后应正式转硬离线");
      assert.equal(expireCount, 0);

      connection.setConnection(true);
      connState.setConnectionOfflinePending(true);
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 2000,
        onExpire: () => {
          expireCount += 10;
          connection.setConnection(false);
        },
      });
      connection.beginConnectionGrace({
        reason: "offline",
        graceMs: 1000,
        onExpire: () => {
          expireCount += 1;
          connection.setConnection(false);
        },
      });
      await clock.advance(1000);
      assert.equal(expireCount, 1, "重复注册 onExpire 仅执行一次幂等清理，不嵌套翻倍");
    },
  );

  // 1) connection-state.ts: refreshAll 并发合流、fresh 升级补拉、跨 foregroundReadGeneration 隔离
  const sidebarCalls = [];
  const reloadCalls = [];
  const selectCalls = [];
  let releaseFirstReload = null;
  await withConnectionStateHarness(
    {
      connected: true,
      deviceId: "dev-ref",
      selectedId: "t-1",
      loadSidebarImpl: async (_arg, opts) => {
        sidebarCalls.push(opts);
      },
      reloadThreadImpl: async () => {
        reloadCalls.push("reload");
        if (reloadCalls.length === 1) {
          await new Promise(resolve => {
            releaseFirstReload = resolve;
          });
        }
      },
      selectThreadImpl: async (id, opts) => {
        selectCalls.push({ id, opts });
      },
    },
    async h => {
      const { cs, state, sessionStorage, localStorage } = h;
      const p1 = cs.refreshAll({ fresh: false });
      const p2 = cs.refreshAll({ fresh: true });
      await flushMicrotasks();
      assert.equal(sidebarCalls.length, 1, "同设备同代次并发 refreshAll 必须合并为单一在途请求不并发重入");
      assert.equal(reloadCalls.length, 1);
      releaseFirstReload();
      await Promise.all([p1, p2]);
      assert.equal(sidebarCalls.length, 2, "合并期间收到 fresh=true 应在首轮完成后再补拉一轮");
      assert.equal(sidebarCalls[0].fresh, false);
      assert.equal(sidebarCalls[1].fresh, true);
      assert.equal(reloadCalls.length, 2);

      // 未选中会话但 hash 携带 thread 时经 selectThread 恢复
      state.selectedId = null;
      h.location.hash = "#thread=t-hash";
      await cs.refreshAll({ fresh: false });
      assert.deepEqual(selectCalls, [{ id: "t-hash", opts: { closeSidebar: false } }]);

      // 页面隐藏或无会话时跳过 refreshAll
      h.document.hidden = true;
      await cs.refreshAll({ fresh: true });
      assert.equal(sidebarCalls.length, 3, "document.hidden=true 时 refreshAll 必须跳过");
      h.document.hidden = false;

      // 2) restoreAuthenticationRequirement / setAuthenticationRequired：远程持久化，本机 Elves 客户端强制清除（AGENTS.md）
      cs.setAuthenticationRequired(true);
      assert.equal(cs.initialAuthenticationRequired, true);
      assert.equal(sessionStorage.getItem("elves-auth-required"), "1");
      cs.setAuthenticationRequired(false);
      assert.equal(sessionStorage.getItem("elves-auth-required"), null);
      sessionStorage.setItem("elves-auth-required", "1");
      cs.restoreAuthenticationRequirement();
      assert.equal(cs.initialAuthenticationRequired, true, "远程端必须从 sessionStorage 恢复 401 标记");

      state.isElvesClient = true;
      cs.restoreAuthenticationRequirement();
      assert.equal(cs.initialAuthenticationRequired, false, "本机 Elves 客户端绝不进入远程密码页，须清除历史 401 标记");
      assert.equal(sessionStorage.getItem("elves-auth-required"), null);
      cs.setAuthenticationRequired(true);
      assert.equal(cs.initialAuthenticationRequired, false, "本机 Elves 客户端禁止置位 initialAuthenticationRequired");

      // 3) remoteLoginClientId 生成稳定 UUID v4 并持久化去重
      const cid1 = cs.remoteLoginClientId();
      const cid2 = cs.remoteLoginClientId();
      assert.match(cid1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.equal(cid1, cid2, "同一浏览器重复读取 remoteLoginClientId 必须返回稳定标识");
      assert.equal(localStorage.getItem("elves-login-client-id"), cid1);

      // 4) connectionErrorMessage 与 withRecoveryErrorSilence 嵌套及异常安全
      assert.match(cs.connectionErrorMessage({ networkFailure: true }), /无法连接服务/);
      assert.equal(cs.connectionErrorMessage(new Error("上游繁忙")), "上游繁忙");
      assert.equal(cs.recoveryErrorSilenceDepth, 0);
      await cs.withRecoveryErrorSilence(async () => {
        assert.equal(cs.recoveryErrorSilenceDepth, 1);
        await assert.rejects(
          cs.withRecoveryErrorSilence(async () => {
            assert.equal(cs.recoveryErrorSilenceDepth, 2);
            throw new Error("boom");
          }),
          /boom/,
        );
        assert.equal(cs.recoveryErrorSilenceDepth, 1, "内层抛错后静默深度必须准确回退");
      });
      assert.equal(cs.recoveryErrorSilenceDepth, 0, "外层结束后静默深度必须归零");
    },
  );

  // 5) 半开 readyState=1 的事件流在切网 route-change 后主动 ping 探活，超时无回包切断死链并重连
  await withChannelsHarness(async h => {
    let errors = 0;
    const { stream, ws: wsHalfOpen } = await openReadyStream(h, {
      channelEpoch: "ep-halfopen",
      handlers: {
        onerror: () => {
          errors += 1;
        },
      },
    });
    assert.equal(stream.readyState, 1);
    stream.noteNetworkChange({ reason: "route-change", online: true });
    assert.ok(
      wsHalfOpen.sent.some(frame => frame.type === "ping"),
      "半开流遇到切网必须立即主动 ping 核对存活",
    );
    await h.clock.advance(2500);
    assert.equal(wsHalfOpen.closed, true, "半开死链 2.5s 未回 pong 必须切断防止假复活");
    assert.equal(errors, 1);
    await h.clock.advance(1000);
    assert.ok(h.sockets.length >= 2, "切断死链后应按退避重建新连接");
    stream.close();
  });
});

test("方案 A / 第 3 轮回归：单一网络事实源消除 300ms 延迟快照反杀、回前台离线拆除防切会话假复活、原生联网穿透快探与宽限核对、SharedWorker 先建流再投递、Android backoff 锁序无死锁", async () => {
  // 1) P1-2 (L1): 直连模式后台断网回前台，channels.js resume() 绝不续期 20s 假 OPEN，立即拆除死链使 readyState 归 0
  await withChannelsHarness(async h => {
    const { stream, ws: ws1 } = await openReadyStream(h, { channelEpoch: "ep-bg" });
    assert.equal(stream.readyState, 1);
    let offlineErrors = 0;
    stream.onerror = e => {
      if (e?.reason === "offline") offlineErrors++;
    };
    // 切后台并断网，再切回前台
    h.document.hidden = true;
    h.fireDocument("visibilitychange");
    h.navigator.onLine = false;
    h.document.hidden = false;
    h.fireDocument("visibilitychange");
    assert.equal(ws1.closed, true, "后台断网回前台必须立即拆除陈旧 socket，绝不续期 20s 假 OPEN");
    assert.equal(stream.readyState, 0, "回前台离线后 readyState 必须立即归 0");
    assert.equal(offlineErrors, 1);
    // 再次切回前台且仍无活跃 socket 时不再重复报错
    h.fireDocument("visibilitychange");
    assert.equal(offlineErrors, 1);
    // 验证 explicit:false 离线不会锁死 explicitOffline：一旦 navigator.onLine 恢复 true 且页面再次触发 online 即可重建
    h.navigator.onLine = true;
    h.fireWindow("online");
    assert.equal(h.sockets.length, 2, "非原生 explicit:false 离线在网络恢复后可正常重建");
    stream.close();
  });

  // 2) P1-1 + P1-2 (L3) + P2-1: 真实联调迁移落地的 protocol/session/{connection-state,connection,lifecycle,page-lifecycle}.ts
  const connListeners = new Map();
  const browserConn = {
    type: "wifi",
    effectiveType: "4g",
    downlink: 10,
    addEventListener(type, cb) {
      if (!connListeners.has(type)) connListeners.set(type, new Set());
      connListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      connListeners.get(type)?.delete(cb);
    },
  };
  const streamCalls = [];
  const fakeStream = {
    readyState: 1,
    hasContinuousCursor: true,
    noteNetworkChange(opts) {
      streamCalls.push(opts);
    },
    close() {},
  };
  let probeCalls = 0;
  let apiShouldFail = false;

  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-a",
      createdAtMs: 1,
      browserConn,
      loadLifecycle: true,
      loadPageLifecycle: true,
      api: async () => {
        probeCalls++;
        if (apiShouldFail) throw new TypeError("5g dns warming");
        return { device: { id: "dev-a", createdAtMs: 1 }, serviceConnected: true };
      },
    },
    async ({ clock, navigator, winListeners, coreState, connState, connection, pageLifecycle }) => {
      connState.setStream(fakeStream);
      pageLifecycle.installPageLifecycle();

      // (2a) P1-1: t=0ms 闪断触发 window.offline + navigator.connection.change；t=100ms 恢复 window.online；
      //      t=300ms 旧 300ms 定时器必须已被取消且代次作废，绝不反杀健康连接或锁死 explicitOffline
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      browserConn.type = "cellular";
      browserConn.downlink = 0;
      for (const cb of connListeners.get("change")) cb();
      await clock.advance(100);
      navigator.onLine = true;
      streamCalls.length = 0;
      for (const cb of winListeners.get("online")) cb();
      await clock.flushMicrotasks();
      assert.equal(coreState.getConnected(), true);
      assert.equal(connState.connectionReconnecting, false, "online 恢复后应已退出宽限态");
      await clock.advance(500);
      assert.equal(coreState.getConnected(), true, "t=300ms 陈旧 navigator.connection 快照绝不能反杀已恢复的在线连接");
      assert.equal(connState.connectionReconnecting, false);
      assert.equal(
        streamCalls.some(c => c.online === false),
        false,
        "不得向底层派发过期离线信号",
      );

      // (2b) P1-2 (L3 防线): 硬离线态下即使 fakeStream.readyState 仍残留 1 (OPEN)，切会话调 syncConnectionForActiveBackend 绝不假复活
      navigator.onLine = false;
      connection.setConnection(false);
      fakeStream.readyState = 1;
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), false, "离线态切会话绝不能借残留 stream.readyState=OPEN 把硬离线复活成假在线");

      // (2c) P2-1: Android 原生权威联网（connected:true）遇 WebView 滞后 navigator.onLine=false 时，
      //      单一网络事实源立即可见，首探失败后 800ms 快探顺利执行且宽限到期能发起最终核对不误落硬离线
      connection.setConnection(true);
      navigator.onLine = false;
      connection.beginConnectionGrace({ reason: "offline", graceMs: 4500, onExpire: () => connection.setConnection(false) });
      connState.setConnectionOfflinePending(true);
      apiShouldFail = true;
      probeCalls = 0;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      assert.equal(connState.isNetworkOnline(), true, "收到原生 connected:true 瞬间，单一事实源 isNetworkOnline() 必须立即为 true");
      await clock.advance(250);
      assert.equal(probeCalls, 1);
      await clock.advance(800);
      assert.equal(probeCalls, 2, "原生权威联网遇滞后 navigator.onLine=false 时，800ms 快探绝不能被吞掉");
      apiShouldFail = false;
      fakeStream.readyState = 1;
      await clock.advance(3500);
      assert.equal(coreState.getConnected(), true, "原生权威联网且流已 OPEN 时，宽限到期最终核对必须放行并恢复在线");
      assert.equal(connState.connectionReconnecting, false);
    },
  );

  // 2d) 单一网络环境权威事实源（protocol/session/connection-state.ts）细节保护窗与对齐单测
  await withConnectionStateHarness({ connected: true, onLine: true }, async h => {
    const { cs, clock } = h;
    let cancelCalledWith = null;
    cs.setPendingNetworkProbeCancel(minPriority => {
      cancelCalledWith = minPriority;
    });
    cs.cancelPendingNetworkProbeTimer({ minPriority: 3 });
    assert.equal(cancelCalledWith, 3, "cancelPendingNetworkProbeTimer 必须透传 minPriority 给已注册取消器");

    // 2a) 原生切网联网（priority=3, online=true）遭遇 WebView 滞后 navigator.onLine=false：
    //     权威判定穿透滞后返回 true，并设置 overrideOnline=true；300ms 后低优浏览器 offline 快照不得反杀
    h.navigator.onLine = false;
    const genOnline = cs.setNetworkAuthority({ online: true, priority: 3, reason: "native-online" });
    assert.equal(cs.isNativeAuthorityProtected(clock.now), true);
    assert.equal(cs.isNetworkOnline(), true, "原生联网必须穿透滞后 navigator.onLine=false 返回 true");
    assert.equal(cs.networkAuthority.overrideOnline, true);
    assert.equal(cs.networkAuthority.nativeHoldOnline, true);

    await clock.advance(300);
    const genBlocked = cs.setNetworkAuthority({ online: false, priority: 1, reason: "navigator-connection-stale" });
    assert.equal(genBlocked, genOnline, "1500ms 原生保护窗内低优先级反向快照不得推进 generation");
    assert.equal(cs.isNetworkOnline(), true, "300ms 滞后 navigator.connection 快照绝不得反杀原生在线态");
    assert.equal(cs.networkAuthority.reason, "native-online");

    // 2b) 原生断网（priority=3, online=false）切入保护窗：滞后 300ms 的浏览器 online 事件同样被屏蔽
    h.navigator.onLine = true;
    const genOffline = cs.setNetworkAuthority({ online: false, priority: 3, reason: "native-offline" });
    assert.equal(genOffline, genOnline + 1);
    assert.equal(cs.isNetworkOnline(), false, "原生断网必须立即压过滞后 navigator.onLine=true");
    assert.equal(cs.networkAuthority.overrideOnline, false);
    await clock.advance(300);
    const genBlockedOnline = cs.setNetworkAuthority({ online: true, priority: 2, reason: "window-online-lag" });
    assert.equal(genBlockedOnline, genOffline, "原生断网保护窗内滞后 window.online 不得反杀离线态");
    assert.equal(cs.isNetworkOnline(), false);

    // 2c) syncNativeHoldOverride 双向精确对齐：navigator.onLine 追平后立刻清零 overrideOnline，杜绝退后台脑裂
    h.navigator.onLine = false;
    cs.syncNativeHoldOverride(clock.now);
    assert.equal(cs.networkAuthority.overrideOnline, null, "navigator.onLine 追平原生离线后 overrideOnline 必须立即清零");
  });

  // 3) P2-2: SharedWorker 全标签离线销毁流后，收到 online:true network-change 必须先 update() 建流再投递 noteNetworkChange
  const workerNoteCalls = [];
  let createdStreams = 0;
  await withEventsWorkerHarness(
    {
      createChannelEventStream: () => {
        const id = ++createdStreams;
        return {
          id,
          readyState: 0,
          hasContinuousCursor: false,
          noteNetworkChange(opts) {
            workerNoteCalls.push({ id, ...opts });
          },
          noteResume() {},
          close() {},
        };
      },
    },
    async ({ workerSelf }) => {
      const wPort = createWorkerPort();
      workerSelf.onconnect({ ports: [wPort] });
      wPort.onmessage({ data: { type: "subscribe", online: true } });
      assert.equal(createdStreams, 1);
      // 全标签离线销毁流（stream -> null）
      wPort.onmessage({ data: { type: "network", online: false } });
      // 恢复上线（模拟浏览器滞后 navigator.onLine=false 时的 route-change）
      wPort.onmessage({ data: { type: "network-change", online: true, reason: "route-change" } });
      assert.equal(createdStreams, 2, "全标签离线恢复必须新建 stream");
      assert.equal(workerNoteCalls.length, 1, "新建 stream 必须立即收到本次 network-change 而不是对 null 落空");
      assert.equal(workerNoteCalls[0].id, 2);
      assert.equal(workerNoteCalls[0].online, true);
    },
  );

  // 4) P0-1: 静态验证 Android NotificationStreamClient.backoff() 绝不在 synchronized (this) 块内调用 callback.active()
  const backoffMatch = notificationStreamClientSource.match(/private boolean backoff\(long delay, int observedEpoch\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(backoffMatch, "必须存在带 observedEpoch 的 backoff 方法");
  const syncBlockMatch = backoffMatch[0].match(/synchronized\s*\(this\)\s*\{([\s\S]*?)\n        \}/);
  assert.ok(syncBlockMatch, "backoff 必须包含 synchronized (this) 块");
  const syncCodeWithoutComments = syncBlockMatch[1].replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(syncCodeWithoutComments, /callback\.active\(/, "严禁在 synchronized (this) 内调用 callback.active() 引发与 IDENTITY_LOCK 的 AB-BA 死锁");
  assert.match(backoffMatch[0], /return !closed && callback\.active\(\);/, "callback.active() 必须在同步块外调用");
});

test("终审 7 项回归：宽限尾段恢复不反杀、硬离线首探失败补拉重连、原生保护窗防滞后 offline 与旧 HTTP 反杀、退后台保留权威在线、Worker 防 2N 握手自杀、15s 轮询校准与 explicitOnlineOverride 防粘滞", async () => {
  // 1) Bug 7: channels.js 在 navigator.onLine=true 下经历过 route-change / manual / resume-open 后，
  //    explicitOnlineOverride 不得永久粘滞；后续切后台静默断网再回前台，直连 L1 resume() 必须立即拆链归零
  await withChannelsHarness(async h7 => {
    const s7 = h7.channels.createChannelEventStream();
    await h7.clock.flushMicrotasks();
    const ws7 = h7.sockets[0];
    ws7.open();
    ws7.emitJson({ method: "remote/streamReady", channelEpoch: "ep-7", cursor: 1, reset: false, events: [], pingSupported: true });
    h7.navigator.onLine = true;
    s7.noteNetworkChange({ reason: "route-change", online: true });
    s7.noteNetworkChange({ reason: "manual", online: true });
    s7.noteNetworkChange({ reason: "resume-open", online: true });
    // 模拟后台期间静默断网（无 window.offline），再切回前台
    h7.document.hidden = true;
    h7.fireDocument("visibilitychange");
    h7.navigator.onLine = false;
    h7.document.hidden = false;
    h7.fireDocument("visibilitychange");
    assert.equal(ws7.closed, true, "正常在线切网不得令 explicitOnlineOverride 永久粘滞，静默断网回前台 L1 必须拆链");
    assert.equal(s7.readyState, 0);
    s7.close();
  });

  // 2) Bug 5: SharedWorker 单次 window.online 连发 2N 条同 reason="online" 消息在 300ms 内合并为 1 次不自杀，
  //    但不同 reason="route-change" 正常放行
  const wClock = createFakeClock();
  const workerCalls = [];
  await withEventsWorkerHarness(
    {
      clock: wClock,
      createChannelEventStream: () => ({
        readyState: 0,
        hasContinuousCursor: false,
        noteNetworkChange(opts) {
          workerCalls.push(opts);
        },
        noteResume() {},
        close() {},
      }),
    },
    async ({ workerSelf }) => {
      const p1 = createWorkerPort();
      const p2 = createWorkerPort();
      workerSelf.onconnect({ ports: [p1] });
      workerSelf.onconnect({ ports: [p2] });
      p1.onmessage({ data: { type: "subscribe", online: true } });
      p2.onmessage({ data: { type: "subscribe", online: true } });
      // 模拟 2 个标签页同一次 window.online 各发 2 条（page-lifecycle + events-client = 4 条）
      p1.onmessage({ data: { type: "network-change", online: true, reason: "online", deferOpen: true } });
      p1.onmessage({ data: { type: "network-change", online: true, reason: "online", deferOpen: false } });
      p2.onmessage({ data: { type: "network-change", online: true, reason: "online", deferOpen: true } });
      p2.onmessage({ data: { type: "network-change", online: true, reason: "online", deferOpen: false } });
      assert.equal(workerCalls.length, 1, "单次 window.online 在 300ms 内连发 2N 条必须合并为 1 次，防止掐死新 WS 握手");
      // 100ms 后真正发生不同 reason 的切网（route-change）必须放行
      await wClock.advance(100);
      p1.onmessage({ data: { type: "network-change", online: true, reason: "route-change" } });
      assert.equal(workerCalls.length, 2, "300ms 内不同 reason 的真实切网不得被误吞");
    },
  );

  // (4) 收尾 Bug 5 + Bug 6: 直连 channels.js 单次 online 后微任务 deferOpen + resume-open 不自杀刚建握手；
  //     原生 explicitOffline 1500ms 保护窗内滞后 window.online 不提前撤销 1.2s 拆流防抖
  await withChannelsHarness(async h56 => {
    const s56 = h56.channels.createChannelEventStream();
    await h56.clock.flushMicrotasks();
    const wsInitial = h56.sockets[0];
    wsInitial.open();
    wsInitial.emitJson({ method: "remote/streamReady", channelEpoch: "ep-56", cursor: 1, reset: false, events: [], pingSupported: true });
    // (4a) Bug 6: 原生断网后 400ms 内滞后 window.online 到达，1.2s 防抖仍须如期拆毁死链
    s56.noteNetworkChange({ reason: "offline", online: false, explicit: true });
    await h56.clock.advance(400);
    h56.navigator.onLine = true;
    h56.fireWindow("online");
    await h56.clock.advance(800); // 满 1200ms
    assert.equal(wsInitial.closed, true, "原生 explicitOffline 1500ms 保护窗内滞后 window.online 不得撤销 1.2s 拆流防抖");
    // (4b) Bug 5: 过 1500ms 保护窗后恢复触发单次 window.online，微任务再跟 deferOpen + resume-open 绝不掐死刚发起的 ws1
    await h56.clock.advance(400);
    const countBeforeOnline = h56.sockets.length;
    h56.fireWindow("online");
    assert.equal(h56.sockets.length, countBeforeOnline + 1);
    const wsFresh = h56.sockets.at(-1);
    s56.noteNetworkChange({ reason: "online", online: true, deferOpen: true });
    s56.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(wsFresh.closed, false, "单次 window.online 后紧跟 deferOpen+resume-open 绝不得掐死刚建好的新握手");
    assert.equal(h56.sockets.length, countBeforeOnline + 1);
    s56.close();
  });

  // (5) 收尾 Bug 7: SharedWorker 客户端 events-client.js 经滞后 navigator.onLine=false 恢复在线后切标签回前台不误踢离线
  await withEventsClientHarness({ onLine: false }, async ec => {
    const ecStream = ec.client.createRemoteEventStream();
    let ecErrors = 0;
    ecStream.onerror = () => {
      ecErrors++;
    };
    ec.worker.port.onmessage({ data: { type: "ready", rpc: true, networkChange: true } });
    ecStream.noteNetworkChange({ reason: "resume-open", online: true });
    ec.worker.port.onmessage({ data: { type: "open", continuous: true } });
    assert.equal(ecStream.readyState, 1);
    // 切换标签页再返回（navigator.onLine 仍滞后为 false）：绝不误踢离线
    ec.fireVisibility(true);
    await ec.clock.advance(2000);
    ec.fireVisibility(false);
    assert.equal(ecStream.readyState, 1, "SharedWorker 模式滞后 navigator.onLine=false 恢复后切标签页绝不得误踢离线");
    assert.equal(ecErrors, 0);
    ecStream.close();
  });

  // (6a) Bug 1: 历史成功过 recoveryProbe 后进入纯离线（navigator.onLine=false），触发 changed()/update() 绝不无限重建 WS
  await withChannelsHarness(async hPureOff => {
    hPureOff.setFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    const sPureOff = hPureOff.channels.createChannelEventStream();
    await hPureOff.clock.flushMicrotasks();
    const wsOff0 = hPureOff.sockets[0];
    wsOff0.open();
    wsOff0.emitJson({ method: "remote/streamReady", channelEpoch: "ep-off", cursor: 1, reset: false, events: [], pingSupported: true });
    await hPureOff.channels.raceRemoteRead(
      "/api/session",
      { method: "GET", credentials: "same-origin" },
      r => r.json(),
      () => {},
      { recoveryProbe: true },
    );
    hPureOff.navigator.onLine = false;
    hPureOff.fireWindow("offline");
    await hPureOff.clock.advance(1200);
    assert.equal(wsOff0.closed, true);
    const countAfterOffline = hPureOff.sockets.length;
    // 模拟 setConnection(false) -> renderConnectionIndicator() -> setRemoteChannelMeasurements() 触发 changed()
    hPureOff.channels.setRemoteChannelMeasurements([{ origin: "https://mobile.shares.zrok.io", status: "unknown" }]);
    await hPureOff.clock.advance(10_000);
    assert.equal(hPureOff.sockets.length, countAfterOffline, "历史成功过 recoveryProbe 在纯离线态下绝不得无限重建 WebSocket");
    sPureOff.close();
  });

  // (8a 底层纵深防线): 1.2s 防抖期内即使直接收到 reason="manual" 亦不得撤销 offlineTimer 或置位 explicitOnlineOverride
  await withChannelsHarness(async hMan => {
    const sMan = hMan.channels.createChannelEventStream();
    await hMan.clock.flushMicrotasks();
    const wsMan = hMan.sockets[0];
    wsMan.open();
    wsMan.emitJson({ method: "remote/streamReady", channelEpoch: "ep-man", cursor: 1, reset: false, events: [], pingSupported: true });
    hMan.navigator.onLine = false;
    hMan.fireWindow("offline");
    await hMan.clock.advance(500);
    sMan.noteNetworkChange({ reason: "manual", online: true, deferOpen: true });
    await hMan.clock.advance(700); // 满 1200ms 到期
    assert.equal(wsMan.closed, true, "防抖期内 manual 不得撤销 1.2s 离线拆流");
    const socketsAfterManOff = hMan.sockets.length;
    await hMan.clock.advance(20_000);
    assert.equal(hMan.sockets.length, socketsAfterManOff, "纯离线防抖期手点重连后绝不得陷入无限重建 WS 循环");
    sMan.close();
  });

  // (3) 终审联合回归：真实加载迁移落地的 protocol/session/{connection-state,connection,lifecycle,page-lifecycle}.ts
  const r4StreamCalls = [];
  const r4FakeStream = {
    readyState: 1,
    hasContinuousCursor: true,
    noteNetworkChange(opts) {
      r4StreamCalls.push(opts);
      if (opts?.online === false && opts?.immediate) this.readyState = 0;
    },
    close() {},
  };
  let apiMode = "ok";
  let resolvePendingApi = null;
  let apiCount = 0;

  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-r4",
      createdAtMs: 1,
      loadLifecycle: true,
      loadPageLifecycle: true,
      api: async () => {
        apiCount++;
        if (apiMode === "fail") throw new TypeError("dns warming");
        if (apiMode === "manual-pending") {
          return new Promise(res => {
            resolvePendingApi = () => res({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true });
          });
        }
        return { device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true };
      },
    },
    async ({ clock, navigator, document, winListeners, docListeners, coreState, connState, connection, lifecycle, pageLifecycle, setApi }) => {
      connState.setStream(r4FakeStream);
      pageLifecycle.installPageLifecycle();

      // (3a) Bug 1 [P0]: 断网宽限尾段（t=4200ms）恢复在线且新 WS 仍在握手（readyState=0），跨过原 t=4500ms 绝不反杀硬离线
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      r4FakeStream.readyState = 0;
      await clock.advance(4200);
      assert.equal(coreState.getConnected(), true);
      r4StreamCalls.length = 0;
      navigator.onLine = true;
      for (const cb of winListeners.get("online")) cb();
      await clock.flushMicrotasks();
      await clock.advance(500);
      assert.equal(coreState.getConnected(), true, "宽限尾段恢复在线后，原 4500ms 旧离线倒计时绝不能把正在握手的新连接反杀为硬离线");
      assert.equal(
        r4StreamCalls.some(c => c.online === false && c.immediate),
        false,
        "恢复在线后绝不得再执行旧离线 immediate 拆流",
      );
      assert.equal(
        r4StreamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
      );

      // (3b) Bug 2 [P1]: 硬离线恢复遇首探 HTTP 失败，probeConnectionRecovery 补调 resume-open 启动内层退避重连
      connection.setConnection(false);
      r4FakeStream.readyState = 0;
      r4StreamCalls.length = 0;
      apiMode = "fail";
      await assert.rejects(lifecycle.probeConnectionRecovery({ quiet: false, preserveGrace: false, reason: "route-change" }));
      assert.equal(
        r4StreamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
        "硬离线首次 HTTP 探测失败后必须补调 resume-open 启动内层 500ms 退避重连，绝不干等 15s",
      );

      // (3c) Bug 3 路径 A [P1]: 原生 5G 联网后 80ms 滞后旧 Wi-Fi window.offline 到达，1500ms 保护窗内绝不取消 250ms 探测
      apiMode = "ok";
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      navigator.onLine = true;
      apiCount = 0;
      r4StreamCalls.length = 0;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(80);
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      assert.equal(connState.isNetworkOnline(), true, "原生保护窗内滞后 window.offline 绝不能抹除原生 5G 在线权威");
      assert.equal(connState.connectionOfflinePending, false, "滞后 window.offline 不得挂起离线待确认态");
      await clock.advance(200);
      assert.ok(apiCount >= 1, "原生 250ms 探测定时器绝不能被滞后 window.offline 取消");

      // (3d) Bug 3 路径 B [P1]: 在途旧 HTTP 响应在原生宣告断网后迟到返回，syncConnectionState 直接丢弃
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      connection.beginConnectionGrace({ reason: "offline", graceMs: 4500, onExpire: () => connection.setConnection(false) });
      connState.setConnectionOfflinePending(true);
      apiMode = "manual-pending";
      const inFlightSync = connection.syncConnectionState(r4FakeStream, { recoveryProbe: true, preserveGrace: true });
      await clock.flushMicrotasks();
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      assert.equal(connState.isNetworkOnline(), false);
      const offlineGen = connState.networkAuthority.generation;
      resolvePendingApi();
      const syncApplied = await inFlightSync;
      assert.equal(syncApplied, false, "断网前发出的旧 HTTP 迟到响应必须被 syncConnectionState 直接丢弃");
      assert.equal(connState.isNetworkOnline(), false);
      assert.equal(connState.connectionReconnecting, true);
      assert.equal(connState.networkAuthority.generation, offlineGen);

      // (3d-2) 普通浏览器 window.offline 后旧 HTTP 迟到返回同样被丢弃
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      apiMode = "manual-pending";
      const browserInFlight = connection.syncConnectionState(r4FakeStream, { recoveryProbe: false });
      await clock.flushMicrotasks();
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      resolvePendingApi();
      assert.equal(await browserInFlight, false, "window.offline 后迟到的旧 HTTP 必须直接丢弃");
      assert.equal(connState.isNetworkOnline(), false);
      assert.equal(connState.connectionReconnecting, true);

      // (3d-3) 正常 navigator.onLine=true 下原生切 5G，过保护窗后退后台断网回前台识别离线进 4.5s 宽限
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      navigator.onLine = true;
      apiMode = "ok";
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      assert.equal(connState.networkAuthority.overrideOnline, null);
      await clock.advance(2000);
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      navigator.onLine = false;
      await clock.advance(2000);
      document.hidden = false;
      for (const cb of docListeners.get("visibilitychange")) cb();
      assert.equal(connState.isNetworkOnline(), false);
      assert.equal(coreState.getConnected(), true);
      assert.equal(connState.connectionReconnecting, true);

      // (3d-4) 断网宽限尾段 [4250ms, 4500ms] 收到原生 5G 恢复，同步撤销旧离线 onExpire
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      r4FakeStream.readyState = 0;
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      await clock.advance(4350);
      r4StreamCalls.length = 0;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(200);
      assert.equal(coreState.getConnected(), true);
      assert.equal(
        r4StreamCalls.some(c => c.online === false && c.immediate),
        false,
      );

      // (3e) 5G 在线（overrideOnline=true + 滞后 navigator.onLine=false）退后台 2s 回前台不拆毁健康 WS
      apiMode = "ok";
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(300);
      r4StreamCalls.length = 0;
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      await clock.advance(2000);
      document.hidden = false;
      for (const cb of docListeners.get("visibilitychange")) cb();
      await clock.flushMicrotasks();
      assert.equal(connState.isNetworkOnline(), true);
      assert.equal(
        r4StreamCalls.some(c => c.online === false && c.immediate),
        false,
      );
      assert.equal(coreState.getConnected(), true);

      // (3f) startConnectionPoll 15s 轮询在滞后 navigator.onLine=false 下恢复在线后校准网络事实源
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(false);
      r4FakeStream.readyState = 1;
      lifecycle.startConnectionPoll("dev-r4");
      await clock.advance(15000);
      assert.equal(coreState.getConnected(), true);
      assert.equal(connState.isNetworkOnline(), true);
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), true);
      lifecycle.stopConnectionPoll();

      // (6b) 断网后触发的新 startConnectionPoll 绝不复用断网前旧代次 sessionRequest
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      let pollCalls = 0;
      let resolveOldInFlight = null;
      setApi(async () => {
        pollCalls++;
        if (pollCalls === 1) {
          return new Promise(res => {
            resolveOldInFlight = () => res({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true });
          });
        }
        throw new TypeError("offline real failure");
      });
      const oldSync = connection.syncConnectionState(r4FakeStream, { recoveryProbe: false });
      await clock.flushMicrotasks();
      assert.equal(pollCalls, 1);
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      lifecycle.startConnectionPoll("dev-r4");
      await clock.advance(15000);
      assert.ok(pollCalls >= 2, "断网后的轮询必须发起独立请求，绝不得复用断网前旧 generation 的 sessionRequest");
      resolveOldInFlight();
      assert.equal(await oldSync, false);
      assert.equal(connState.isNetworkOnline(), false);
      lifecycle.stopConnectionPoll();

      // (7a) 纯离线手点顶部重连失败不碰底层流，成功后经 resume-open 拉起 WS
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(false);
      r4FakeStream.readyState = 0;
      r4StreamCalls.length = 0;
      setApi(async () => {
        throw new TypeError("airplane mode offline");
      });
      await assert.rejects(lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }));
      assert.equal(r4StreamCalls.length, 0);
      setApi(async () => ({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true }));
      assert.equal(await lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }), true);
      assert.equal(
        r4StreamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
      );

      // (7b) readConnectionSession 代次变更放弃复用旧 sessionRequest 时同步 abort 旧 controller
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      const capturedSignals = [];
      setApi(createAbortablePendingApi(capturedSignals));
      const req0 = connection.readConnectionSession(undefined, null).catch(() => "aborted-0");
      await clock.flushMicrotasks();
      assert.equal(capturedSignals.length, 1);
      assert.equal(capturedSignals[0].aborted, false);
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      const req1 = connection.readConnectionSession(undefined, null).catch(() => "aborted-1");
      await clock.flushMicrotasks();
      assert.equal(capturedSignals[0].aborted, true);
      connState.cancelConnectionProbe();
      await Promise.all([req0, req1]);

      // (8b) 跨 networkGeneration 主动 abort 旧 syncConnectionState 静默返回 false 不击穿 4.5s 宽限
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      const abortedSignals = [];
      setApi(createAbortablePendingApi(abortedSignals));
      const syncInFlight = connection.syncConnectionState(r4FakeStream, { preserveGrace: false });
      await clock.flushMicrotasks();
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      assert.equal(connState.connectionReconnecting, true);
      const newerRead = connection.readConnectionSession(undefined, null).catch(() => "aborted");
      await clock.flushMicrotasks();
      assert.equal(abortedSignals[0].aborted, true);
      assert.equal(await syncInFlight, false);
      assert.equal(coreState.getConnected(), true);
      assert.equal(connState.connectionReconnecting, true);
      connState.cancelConnectionProbe();
      await newerRead;

      // (9a) 1.2s 离线防抖期内 stream=OPEN 手点重连 HTTP 200 OK 解除原生离线保护窗并补发 route-change
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      r4FakeStream.readyState = 1;
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      await clock.advance(300);
      r4StreamCalls.length = 0;
      setApi(async () => ({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true }));
      assert.equal(await lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }), true);
      assert.equal(connState.isNetworkOnline(), true);
      assert.equal(
        r4StreamCalls.some(c => c.reason === "route-change" && c.online === true),
        true,
      );

      // (9b) 400ms 合并窗内 window.online 合并复用探测遇真实 DNS TypeError 不吞错且补调 resume-open
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      r4FakeStream.readyState = 0;
      navigator.onLine = true;
      connection.beginConnectionGrace({ reason: "route-change", graceMs: 6000 });
      r4StreamCalls.length = 0;
      let rejectDnsError = null;
      setApi(
        async () =>
          new Promise((_res, rej) => {
            rejectDnsError = () => rej(new TypeError("dns warmup fail"));
          }),
      );
      const mergedProbe = lifecycle.probeConnectionRecovery({
        quiet: true,
        preserveGrace: true,
        reason: "route-change",
        replacePending: true,
      });
      await clock.flushMicrotasks();
      await clock.advance(200);
      for (const cb of winListeners.get("online")) cb();
      rejectDnsError();
      await assert.rejects(mergedProbe, TypeError);
      assert.equal(
        r4StreamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
      );
    },
  );

  // (3') 终审核心回归（protocol/session/connection-state.ts 单一权威事实源）：
  //     原生 1500ms 保护窗防滞后反向事件与旧在途 HTTP 反杀、手动探测 HTTP 200 解锁过时原生离线窗、
  //     navigator.onLine 追平自动卸载 overrideOnline 杜绝退后台脑裂，以及 clearNetworkAuthority 强制重置。
  await withConnectionStateHarness({ connected: true, onLine: true }, async hAuth => {
    const { cs, clock } = hAuth;

    // (3a) 旧在途 HTTP 请求跨代次返回不得反杀离线态
    const genBeforeOffline = cs.networkAuthority.generation;
    hAuth.navigator.onLine = false;
    const genOffline = cs.setNetworkAuthority({ online: false, priority: 2, reason: "window-offline" });
    assert.equal(genOffline, genBeforeOffline + 1);
    assert.equal(cs.isNetworkOnline(), false);
    cs.noteHttpNetworkReachable(genBeforeOffline);
    assert.equal(cs.isNetworkOnline(), false, "断网前发出的旧代次 HTTP 响应绝不得反杀离线态");
    assert.equal(cs.networkAuthority.overrideOnline, null, "旧代次 HTTP 响应不得写入滞后 overrideOnline");

    // (3b) 原生 1500ms 离线保护窗内，后台/自动 HTTP（manual:false）尊重保护窗，但用户手点探测（manual:true）收到 200 OK 可解锁防死锁
    const genNativeOff = cs.setNetworkAuthority({ online: false, priority: 3, reason: "native-offline" });
    assert.equal(cs.isNativeAuthorityProtected(clock.now), true);
    cs.noteHttpNetworkReachable(genNativeOff, { manual: false });
    assert.equal(cs.isNetworkOnline(), false, "自动 HTTP 响应必须尊重 1500ms 原生离线保护窗");
    assert.equal(cs.networkAuthority.nativeHoldOnline, false);

    cs.noteHttpNetworkReachable(genNativeOff, { manual: true });
    assert.equal(cs.networkAuthority.nativeHoldOnline, null, "手动探测真实收到 HTTP 200 OK 必须解除过时原生离线保护窗避免死锁");
    assert.equal(cs.networkAuthority.nativeHoldUntil, 0);
    assert.equal(cs.networkAuthority.overrideOnline, true, "navigator.onLine 仍滞后 false 时手动探测成功应写入 overrideOnline=true");
    assert.equal(cs.networkAuthority.reason, "http-ok");
    assert.equal(cs.isNetworkOnline(), true);

    // (3c) 一旦 navigator.onLine 追平 true，isNetworkOnline() 立刻卸载 overrideOnline=null，避免后续静默断网脑裂
    hAuth.navigator.onLine = true;
    assert.equal(cs.isNetworkOnline(), true);
    assert.equal(cs.networkAuthority.overrideOnline, null, "navigator.onLine 追平后 overrideOnline 必须自动卸载防粘滞");
    hAuth.navigator.onLine = false;
    assert.equal(cs.isNetworkOnline(), false, "卸载冗余覆盖后后续退后台静默断网可被立刻感知");

    // (3d) 原生 1500ms 保护窗到期后自动失效，允许普通浏览器事件重新生效
    hAuth.navigator.onLine = true;
    const genHold = cs.setNetworkAuthority({ online: false, priority: 3, reason: "native-offline-hold" });
    assert.equal(cs.isNativeAuthorityProtected(clock.now), true);
    await clock.advance(1499);
    assert.equal(cs.isNativeAuthorityProtected(clock.now), true, "1499ms 仍在 1500ms 保护窗内");
    assert.equal(cs.setNetworkAuthority({ online: true, priority: 1, reason: "browser-early" }), genHold);
    await clock.advance(2);
    assert.equal(cs.isNativeAuthorityProtected(clock.now), false, "超过 1500ms 保护窗自动失效");
    const genAfterHold = cs.setNetworkAuthority({ online: true, priority: 1, reason: "browser-after-hold" });
    assert.equal(genAfterHold, genHold + 1);
    assert.equal(cs.isNetworkOnline(), true);

    // (3e) clearNetworkAuthority 强制清除保护窗与覆盖回归浏览器实时态
    cs.setNetworkAuthority({ online: false, priority: 3, reason: "native-lock" });
    const genCleared = cs.clearNetworkAuthority();
    assert.equal(genCleared, genAfterHold + 2);
    assert.equal(cs.networkAuthority.nativeHoldOnline, null);
    assert.equal(cs.networkAuthority.nativeHoldUntil, 0);
    assert.equal(cs.networkAuthority.overrideOnline, null);
    assert.equal(cs.networkAuthority.reason, "reset");
    assert.equal(cs.isNetworkOnline(), true);
  });

  // (9) channels.js 恢复探测遇真实网络/DNS 错误不吞错、直接抛出供上层裁决
  await withChannelsHarness(async hErr => {
    hErr.setFetch(async () => {
      throw new TypeError("Failed to fetch (DNS error)");
    });
    await assert.rejects(
      hErr.channels.raceRemoteRead(
        "/api/session",
        { method: "GET" },
        r => r.json(),
        () => {},
        { recoveryProbe: true },
      ),
      err => {
        assert.match(String(err?.message || err), /Failed to fetch/);
        return true;
      },
      "恢复探测遇到真实 DNS/网络错误不得吞错",
    );
  });
});

test("page-lifecycle.ts 与 Android 原生层接入统一网络切换感知、去重与无自旋并发约束", async () => {
  // 1) 真实加载迁移落地的 protocol/session/page-lifecycle.ts：验证 navigator.connection change 与 window elves-network-changed 监听、触发探测与卸载防重
  await withConnectionLifecycleHarness({ loadPageLifecycle: true, createdAtMs: 1 }, async h => {
    const connListeners = new Map();
    h.navigator.connection = {
      type: "wifi",
      effectiveType: "4g",
      addEventListener(type, fn) {
        if (!connListeners.has(type)) connListeners.set(type, new Set());
        connListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        connListeners.get(type)?.delete(fn);
      },
    };
    let probeCalls = 0;
    h.setApi(async path => {
      if (path === "/api/session") {
        probeCalls += 1;
        return { device: { id: "dev-1", createdAtMs: 1 }, serviceConnected: true };
      }
      return { ok: true };
    });
    const dispose = h.pageLifecycle.installPageLifecycle();
    assert.ok(connListeners.get("change")?.size >= 1, "page-lifecycle.ts 须监听 navigator.connection change 事件");
    assert.ok(h.winListeners.get("elves-network-changed")?.size >= 1, "page-lifecycle.ts 须监听 window elves-network-changed 事件");

    // 重复安装应自动卸载旧监听，绝不叠加重复回调
    const dispose2 = h.pageLifecycle.installPageLifecycle();
    assert.equal(connListeners.get("change")?.size, 1, "重复 installPageLifecycle 不得叠加 navigator.connection 监听");
    assert.equal(h.winListeners.get("elves-network-changed")?.size, 1, "重复 installPageLifecycle 不得叠加 elves-network-changed 监听");
    assert.equal(typeof dispose, "function");

    h.connection.beginConnectionGrace();
    h.navigator.connection.type = "cellular";
    for (const cb of connListeners.get("change")) cb();
    await h.clock.advance(400);
    assert.ok(probeCalls >= 1, "navigator.connection change 应触发连接恢复探测");
    const callsBeforeNative = probeCalls;
    await h.clock.advance(500);
    for (const cb of h.winListeners.get("elves-network-changed")) cb({ detail: { connected: true, handle: 42 } });
    await h.clock.advance(400);
    assert.ok(probeCalls > callsBeforeNative, "window elves-network-changed 应触发连接恢复探测");

    dispose2();
    assert.equal(connListeners.get("change")?.size, 0, "uninstallPageLifecycle 后必须清理 navigator.connection 监听");
    assert.equal(h.winListeners.get("elves-network-changed")?.size, 0, "uninstallPageLifecycle 后必须清理 elves-network-changed 监听");
  });

  // 2) 真实加载迁移落地的 protocol/session/lifecycle.ts：验证快速恢复探活按 [800, 1600, 2600] ms 步进
  await withConnectionLifecycleHarness({ loadLifecycle: true, createdAtMs: 1 }, async h => {
    const probeTimes = [];
    h.setApi(async path => {
      if (path === "/api/session") {
        probeTimes.push(h.clock.now);
        throw new Error("network down");
      }
      return { ok: true };
    });
    h.connection.beginConnectionGrace();
    const t0 = h.clock.now;
    h.lifecycle.scheduleFastRecoveryProbe({ reason: "route-change", reset: true });
    await h.clock.advance(799);
    assert.equal(probeTimes.length, 0, "800ms 前不得提前触发首轮快速探活");
    await h.clock.advance(1);
    assert.equal(probeTimes.length, 1);
    assert.equal(probeTimes[0] - t0, 800, "首轮快速探活延迟应为 800ms");
    await h.clock.advance(1599);
    assert.equal(probeTimes.length, 1);
    await h.clock.advance(1);
    assert.equal(probeTimes.length, 2);
    assert.equal(probeTimes[1] - probeTimes[0], 1600, "第二轮快速探活延迟应为 1600ms");
    await h.clock.advance(2599);
    assert.equal(probeTimes.length, 2);
    await h.clock.advance(1);
    assert.equal(probeTimes.length, 3);
    assert.equal(probeTimes[2] - probeTimes[1], 2600, "第三轮快速探活延迟应为 2600ms");
    assert.equal(h.connState.connectionFastProbeTimer, null, "三轮快速探活结束后快探定时器应归空");
    h.lifecycle.scheduleFastRecoveryProbe({ reason: "route-change" });
    assert.equal(h.connState.connectionFastProbeTimer, null, "已走完 [800, 1600, 2600] 全部步进后不再安排第 4 轮自动快探");
  });

  // 2b) 滞留替换：400ms 内合并为同一请求，>=400ms 后 route-change 主动替换过期探活，>=1000ms 发起新的 /api/session
  await withConnectionLifecycleHarness({ loadLifecycle: true, createdAtMs: 1 }, async h => {
    const probeTimes = [];
    const pendingResolvers = [];
    h.setApi(async (path, _body, _id, signal) => {
      if (path === "/api/session") {
        probeTimes.push(h.clock.now);
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener?.("abort", onAbort, { once: true });
          pendingResolvers.push(resolve);
        });
      }
      return { ok: true };
    });
    const p1 = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "online" });
    await h.clock.advance(200);
    const pMerged = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "route-change" });
    assert.equal(pMerged, p1, "400ms 内的并发触发应合并为同一探测 Promise");
    assert.equal(probeTimes.length, 1);
    await h.clock.advance(250);
    const pReplaced = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "route-change" });
    await h.clock.flushMicrotasks();
    assert.notEqual(pReplaced, p1, "滞留 >=400ms 的过期探测须被 route-change 替换");
    await h.clock.advance(700);
    const pReplacedFresh = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "route-change" });
    await h.clock.flushMicrotasks();
    assert.notEqual(pReplacedFresh, pReplaced);
    assert.equal(probeTimes.length, 2, "超过 1000ms 滞留后替换过期探测须发起新的 /api/session 请求");
    while (pendingResolvers.length) {
      pendingResolvers.shift()({ device: { id: "dev-1", createdAtMs: 1 }, serviceConnected: true });
    }
    await Promise.allSettled([p1, pReplaced, pReplacedFresh]);
  });

  // 3) events-client.js：window online/offline 与 visibilitychange 统一驱动 SharedWorker 网络感知与显式去重
  await withEventsClientHarness({ onLine: true }, async ec => {
    const stream = ec.client.createRemoteEventStream();
    ec.worker.port.onmessage({ data: { type: "ready", rpc: true, networkChange: true } });
    ec.sent.length = 0;

    // 显式切网路由通知转发至 SharedWorker
    stream.noteNetworkChange({ reason: "route-change", online: true });
    assert.equal(
      ec.sent.some(m => m.type === "network-change" && m.reason === "route-change" && m.online === true),
      true,
      "events-client 必须将 route-change 转发给 SharedWorker",
    );

    // 浏览器 offline 经过 1200ms 防抖落地后同步向 SharedWorker 报告离线，online 立即上报恢复
    ec.navigator.onLine = false;
    ec.fireWindow("offline");
    await ec.clock.advance(400);
    assert.equal(
      ec.sent.some(m => m.type === "network" && m.online === false),
      false,
      "window.offline 在 1200ms 防抖窗口内不得提前上报离线",
    );
    await ec.clock.advance(800);
    assert.equal(
      ec.sent.some(m => (m.type === "network" || m.type === "network-change") && m.online === false),
      true,
      "window.offline 满 1200ms 防抖后必须同步向 SharedWorker 报告离线",
    );
    ec.sent.length = 0;
    ec.navigator.onLine = true;
    ec.fireWindow("online");
    assert.equal(
      ec.sent.some(m => (m.type === "network" || m.type === "network-change") && m.online === true),
      true,
      "window.online 必须同步向 SharedWorker 报告联网",
    );
    stream.close();
  });

  // 2) channels.js：持续断连时重连退避按 500ms -> 1000ms -> 2000ms 指数递增（封顶 10s），无紧密自旋
  await withChannelsHarness(async hSpin => {
    const s = hSpin.channels.createChannelEventStream();
    await hSpin.clock.flushMicrotasks();
    assert.equal(hSpin.sockets.length, 1);
    const ws1 = hSpin.sockets[0];
    ws1.onclose?.({ code: 1006 });
    await hSpin.clock.advance(499);
    assert.equal(hSpin.sockets.length, 1, "首次断连 500ms 退避期内不得自旋立刻重连");
    await hSpin.clock.advance(1);
    assert.equal(hSpin.sockets.length, 2, "满 500ms 初始退避后触发第 2 次建连");
    const ws2 = hSpin.sockets[1];
    ws2.onclose?.({ code: 1006 });
    await hSpin.clock.advance(999);
    assert.equal(hSpin.sockets.length, 2, "第 2 次失败后退避时间必须翻倍至 1000ms，禁止紧密自旋");
    await hSpin.clock.advance(1);
    assert.equal(hSpin.sockets.length, 3, "满 1000ms 翻倍退避后才发起第 3 次建连");
    const ws3 = hSpin.sockets[2];
    ws3.onclose?.({ code: 1006 });
    await hSpin.clock.advance(1999);
    assert.equal(hSpin.sockets.length, 3, "第 3 次失败后退避时间必须翻倍至 2000ms");
    await hSpin.clock.advance(1);
    assert.equal(hSpin.sockets.length, 4);
    s.close();
  });

  // 3) Android 原生 Java 源码约束（非 assets/harness JS）
  assert.match(mainActivitySource, /registerDefaultNetworkCallback/);
  assert.match(mainActivitySource, /elves-network-changed/);
  assert.match(mainActivitySource, /NotificationService\.onNetworkChanged\(snapshot\.connected \? snapshot\.handle : -1L\)/);
  assert.match(mainActivitySource, /private volatile long lastObservedNetworkHandle/);
  assert.match(mainActivitySource, /private volatile String lastObservedNetworkTransport/);
  assert.match(mainActivitySource, /private volatile boolean lastObservedNetworkConnected/);
  assert.match(mainActivitySource, /NetworkSnapshot initial = readNetworkSnapshot\(manager\);\s*if \(initial != null\)/);
  assert.match(notificationServiceSource, /private static long lastNotifiedNetworkHandle = -1L;/);
  assert.match(notificationServiceSource, /static void onNetworkChanged\(long networkHandle\)/);
  assert.match(notificationStreamClientSource, /private int networkResetEpoch;/);
  assert.match(notificationStreamClientSource, /private volatile long nextDiscoveryAt;/);
  assert.doesNotMatch(notificationStreamClientSource, /networkResetRequested/);
});

test("probeConnectionRecovery 复用同网新鲜在途 /api/session 不重复取消，跨代次/滞留仍替换并错峰刷新目录", async () => {
  // 0) 真实加载迁移落地的 protocol/session/{connection,lifecycle}.ts：300ms 复用、1000ms 替换、跨代次立即 abort 与 1200ms 错峰刷新目录
  const pendingApiCalls = [];
  const catalogRefreshCalls = [];
  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-reuse",
      createdAtMs: 1,
      loadLifecycle: true,
      onCatalogRefresh: opts => catalogRefreshCalls.push(opts),
      api: (reqPath, _body, _id, signal) => {
        assert.equal(reqPath, "/api/session");
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const entry = { resolve, reject, aborted: false };
        signal?.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
        pendingApiCalls.push(entry);
        return promise;
      },
    },
    async ({ clock, connState, connection, lifecycle }) => {
      connState.setStream({ readyState: 1, hasContinuousCursor: true, noteNetworkChange() {} });

      // 同网络代次下刚发出 300ms 的在途 /api/session，被 probeConnectionRecovery 重叠触发时直接复用不 abort 不重发
      const p1 = connection.readConnectionSession();
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls.length, 1);
      await clock.advance(300);
      const rec1 = lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls[0].aborted, false, "同网 300ms 新鲜在途 /api/session 不得被无故 abort");
      assert.equal(pendingApiCalls.length, 1, "应直接复用同网在途 /api/session 而不重发第二条请求");
      pendingApiCalls[0].resolve({ device: { id: "dev-reuse", createdAtMs: 1 }, serviceConnected: true });
      assert.equal(await rec1, true);
      await p1;
      assert.equal(catalogRefreshCalls.length, 1, "恢复后应触发一次目录错峰刷新");
      assert.equal(catalogRefreshCalls[0]?.deferMs, 1200, "恢复后目录刷新必须错峰延后 1200ms");

      // 在途 /api/session 已滞留 >= 1000ms 时，probeConnectionRecovery 必须 abort 旧请求并重发
      const p2 = connection.readConnectionSession().catch(() => "aborted");
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls.length, 2);
      await clock.advance(1100);
      const rec2 = lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls[1].aborted, true, "滞留 >=1000ms 的旧 /api/session 必须被 abort 替换");
      assert.equal(pendingApiCalls.length, 3);
      pendingApiCalls[2].resolve({ device: { id: "dev-reuse", createdAtMs: 1 }, serviceConnected: true });
      assert.equal(await rec2, true);
      await p2;

      // 真实跨网络代次（networkAuthority.generation 变更）即使 <300ms 也必须 abort 旧网请求重发
      const p3 = connection.readConnectionSession().catch(() => "aborted");
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls.length, 4);
      await clock.advance(100);
      connState.setNetworkAuthority({ online: true, priority: 3, reason: "route-change", force: true });
      const rec3 = lifecycle.probeConnectionRecovery({ reason: "route-change", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(pendingApiCalls[3].aborted, true, "跨网络代次后旧网卡上的在途探测必须立即 abort");
      assert.equal(pendingApiCalls.length, 5);
      pendingApiCalls[4].resolve({ device: { id: "dev-reuse", createdAtMs: 1 }, serviceConnected: true });
      assert.equal(await rec3, true);
      await p3;
      lifecycle.stopConnectionPoll();
    },
  );

  // 1) channels.js::raceRemoteRead({ recoveryProbe: true }) 双通道竞速与胜出通路回调
  await withChannelsHarness(async h => {
    const primaryOrigin = "https://mobile.shares.zrok.io";
    const secondaryOrigin = "https://backup.ngrok-free.app";
    let secondaryCalls = 0;
    let primaryCalls = 0;
    h.setFetch(async (url, init) => {
      const target = String(url);
      if (target.includes("/api/channels")) {
        return new Response(
          JSON.stringify({
            ok: true,
            schemaVersion: 1,
            deviceId: "dev-race",
            serverId: "22222222-2222-2222-2222-222222222222",
            token: "b".repeat(64),
            expiresAtMs: h.clock.now + 3600_000,
            secondaryEnabled: true,
            origins: [primaryOrigin, secondaryOrigin],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith(secondaryOrigin)) {
        secondaryCalls += 1;
        return new Response(JSON.stringify({ ok: true, from: "secondary" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      primaryCalls += 1;
      return await new Promise((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        h.clock.setTimeout(() => {
          resolve(new Response(JSON.stringify({ ok: true, from: "primary" }), { status: 200, headers: { "content-type": "application/json" } }));
        }, 2500);
      });
    });

    h.channels.activateRemoteChannels("dev-race");
    await h.clock.flushMicrotasks();
    const settledOrigins = [];
    const probePromise = h.channels.raceRemoteRead(
      "/api/session",
      { method: "GET" },
      r => r.json(),
      info => settledOrigins.push(info),
      { recoveryProbe: true },
    );
    await h.clock.advance(3000);
    const result = await probePromise;
    assert.equal(result.ok, true);
    assert.ok(primaryCalls >= 1, "恢复探测必须向主通道发起请求");
    assert.ok(secondaryCalls >= 0);
    assert.ok(settledOrigins.length >= 1, "恢复探测完成后必须回调胜出线路元信息");

    // 外部 AbortController 取消恢复探测必须立刻透传 AbortError
    const ac = new AbortController();
    ac.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    await assert.rejects(
      h.channels.raceRemoteRead(
        "/api/session",
        { method: "GET", signal: ac.signal },
        r => r.json(),
        () => {},
        { recoveryProbe: true },
      ),
      err => err?.name === "AbortError",
      "已取消的恢复探测必须直接抛出 AbortError",
    );
    h.channels.clearRemoteChannels();
  });

  // 2) connection-state.ts：跨 networkAuthority.generation 切换后旧在途会话探测可被立即 abort 替换，且旧代次响应不污染权威态
  await withConnectionStateHarness({ connected: true, onLine: true }, async h => {
    const { cs } = h;
    const oldCtrl = new AbortController();
    const gen1 = cs.setNetworkAuthority({ online: true, priority: 3, reason: "wifi-a" });
    cs.setSessionRequest({ controller: oldCtrl, generation: gen1, startedAt: h.clock.now });
    // 切换网络到新代次并取消旧探测
    h.navigator.onLine = false;
    const gen2 = cs.setNetworkAuthority({ online: false, priority: 3, reason: "cell-offline" });
    assert.equal(gen2, gen1 + 1);
    cs.cancelConnectionProbe({ preserveDisplay: true });
    assert.equal(oldCtrl.signal.aborted, true, "跨代次切网取消旧探测必须立即 abort 旧 controller");
    assert.equal(cs.sessionRequest, null);
    // 即使旧网请求迟到回包调用 noteHttpNetworkReachable(gen1)，也不得污染新代次离线态
    cs.noteHttpNetworkReachable(gen1);
    assert.equal(cs.isNetworkOnline(), false, "旧代次 gen1 迟到响应不得污染新代次 gen2 离线状态");
  });
});

test("SharedWorker 僵死时不被周期性 noteNetworkChange(resume-open) 饿死降级，且后台隐藏仅顺延暂停时长", async () => {
  // 1) 启动握手僵死：期间反复调用 noteNetworkChange({ reason: "resume-open", online: true }) 必须补发 subscribe，
  // 且绝不重置 startedAt / graceUntil，必须在 10s WORKER_START_TIMEOUT 触发 fallback。
  await withEventsClientHarness({}, async h1 => {
    const s1 = h1.client.createRemoteEventStream();
    const transitions = [];
    s1.onfluctuation = () => transitions.push("switching");
    s1.onerror = () => transitions.push("disconnected");
    await h1.clock.advance(4000);
    s1.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(h1.sent.filter(m => m.type === "subscribe").length, 2, "未 ready 时 resume-open 应补发幂等 subscribe");
    await h1.clock.advance(4000);
    s1.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(s1.transport, "shared-worker", "8s 未满 10s 启动超时前不应提前降级");
    await h1.clock.advance(2500);
    assert.equal(h1.fallbacks, 1, "累计 10s 未收到 ready 即使中途不断触发 resume-open 也必须自动降级直连");
    assert.equal(s1.transport, "fallback");
    assert.deepEqual(transitions, ["switching"], "新直连尚在握手，不能把 Worker 降级直接上报成断线");
    assert.ok(h1.logs.some(e => e.name === "worker.timeout" && e.fields?.reason === "worker-timeout"));
    s1.close();
  });

  // 2) 运行中途僵死（已 ready，随后不再回 pong）：每 15s 轮询触发 resume-open 绝不能无限续期 graceUntil，90s 必须降级。
  await withEventsClientHarness({}, async h2 => {
    const s2 = h2.client.createRemoteEventStream();
    h2.worker.port.onmessage({ data: { type: "ready", rpc: true, networkChange: true } });
    for (let i = 0; i < 6; i++) {
      await h2.clock.advance(15000);
      if (s2.transport === "shared-worker") {
        s2.noteNetworkChange({ reason: "resume-open", online: true });
      }
    }
    assert.equal(h2.fallbacks, 1, "已 ready 的 Worker 僵死不回 pong 时，15s 轮询绝不能饿死 90s worker-response-timeout");
    assert.equal(s2.transport, "fallback");
    assert.ok(h2.logs.some(e => e.name === "worker.timeout" && e.fields?.reason === "worker-response-timeout"));
    s2.close();
  });

  // 3) 后台隐藏 30s 后切回前台：未 ready 时仅扣除后台隐藏时长，既不立即误杀，也不会把前台已等待时长归零。
  await withEventsClientHarness({}, async h3 => {
    const s3 = h3.client.createRemoteEventStream();
    await h3.clock.advance(5000); // 前台已等 5s
    h3.fireVisibility(true);
    await h3.clock.advance(30000); // 后台隐藏 30s
    h3.fireVisibility(false);
    assert.equal(s3.transport, "shared-worker", "切回前台瞬间不得因后台隐藏 30s 误杀刚恢复的启动倒计时");
    await h3.clock.advance(5000); // 再等 5s（前台累计 10s）
    assert.equal(h3.fallbacks, 1, "切回前台后应保留隐藏前已等待的 5s，再等 5s 满 10s 必须降级");
    assert.equal(s3.transport, "fallback");
    s3.close();
  });
});

test("高延迟可达线路：ping 探活按实测 RTT 自适应放宽（封顶 12s）避免 2.5s 误杀，恢复低延迟后自动回落", async () => {
  await withChannelsHarness(async h => {
    let errors = 0;
    const readyHighRtt = {
      method: "remote/streamReady",
      channelEpoch: "epoch-high-rtt",
      cursor: 5,
      reset: false,
      events: [],
      pingSupported: true,
    };
    const { stream, ws: ws1 } = await openReadyStream(h, {
      channelEpoch: "epoch-high-rtt",
      cursor: 5,
      connectDelayMs: 3400,
      handlers: {
        onerror: () => {
          errors++;
        },
      },
    });
    h.channels.setRemoteChannelMeasurements([{ origin: "https://mobile.shares.zrok.io", status: "ready", milliseconds: 3400 }]);

    // 触发手动/切网探活：按 2*3400+1000 = 7800ms 放宽超时，3.5s 收到 pong 绝不误杀
    stream.noteNetworkChange({ reason: "manual", online: true, deferOpen: true });
    const ping1 = ws1.sent.find(frame => frame.type === "ping");
    assert.ok(ping1, "高延迟线路仍应正常发送主动 ping");
    await h.clock.advance(3500);
    assert.equal(ws1.closed, false, "3.5s 内仍在自适应窗口（7.8s）内，不得按 2.5s 误杀存活 WS");
    ws1.emitJson({ method: "remote/pong", id: ping1.id });
    await h.clock.advance(5000);
    assert.equal(ws1.closed, false, "收到 pong 后连接必须继续保持健康");
    assert.equal(errors, 0);

    // 若极端高延迟（8000ms）下真正断死不回 pong，必须受 12s 上限约束及时切链
    h.channels.setRemoteChannelMeasurements([{ origin: "https://mobile.shares.zrok.io", status: "ready", milliseconds: 8000 }]);
    stream.noteNetworkChange({ reason: "route-change", online: true });
    await h.clock.advance(11999);
    assert.equal(ws1.closed, false, "未达 12s 封顶前继续等待");
    await h.clock.advance(1);
    assert.equal(ws1.closed, true, "超过 12s 自适应封顶仍无 pong 必须切断死链");
    assert.equal(errors, 1);

    // 重连后线路恢复低延迟（120ms），探活超时必须立即回落到 2.5s
    await h.clock.advance(500);
    const ws2 = h.sockets[1];
    await h.clock.advance(120);
    ws2.open();
    ws2.emitJson(readyHighRtt);
    h.channels.setRemoteChannelMeasurements([{ origin: "https://mobile.shares.zrok.io", status: "ready", milliseconds: 120 }]);
    stream.noteNetworkChange({ reason: "route-change", online: true });
    await h.clock.advance(2500);
    assert.equal(ws2.closed, true, "线路恢复低延迟后必须立刻回落到 2.5s 快速切死链");
    stream.close();
  });
});

test("WS 活跃期 /api/session 降频至 45s、单通道 /api/channels 降频至 5m 且同会话 relatedThreads 复用不自取消", async () => {
  // 0) 真实加载迁移落地的 protocol/session/lifecycle.ts::startConnectionPoll：WS 活跃期 /api/session 降频至 45s，断开后 15s 恢复兜底
  let sessionPollCount = 0;
  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-poll",
      createdAtMs: 1,
      loadLifecycle: true,
      api: async reqPath => {
        assert.equal(reqPath, "/api/session");
        sessionPollCount++;
        return { device: { id: "dev-poll", createdAtMs: 1 }, serviceConnected: true };
      },
    },
    async ({ clock, connState, lifecycle }) => {
      const fakeStream = { readyState: 1, lastActivityAt: clock.now, noteNetworkChange() {} };
      connState.setStream(fakeStream);
      lifecycle.startConnectionPoll("dev-poll");

      await clock.advance(15000);
      fakeStream.lastActivityAt = clock.now;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 0, "WS 持续活跃时 15s/30s 应跳过背景 /api/session 轮询");
      fakeStream.lastActivityAt = clock.now;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 1, "达到 45s 后必须执行一次 /api/session 校准");
      fakeStream.readyState = 0;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 2, "WS 断开后必须立即恢复 15s /api/session 轮询");
      lifecycle.stopConnectionPoll();
    },
  );

  // 1) 单通道稳态下 /api/channels 降频至 300s
  let channelDiscoverCalls = 0;
  await withChannelsHarness(async hCh => {
    hCh.setFetch(async url => {
      if (String(url).includes("/api/channels")) {
        channelDiscoverCalls++;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            ok: true,
            schemaVersion: 1,
            deviceId: "dev-single",
            serverId: "11111111-1111-1111-1111-111111111111",
            token: "a".repeat(64),
            expiresAtMs: hCh.clock.now + 3600_000,
            secondaryEnabled: false,
            origins: ["https://mobile.shares.zrok.io"],
          }),
        };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
    });
    hCh.channels.activateRemoteChannels("dev-single");
    await hCh.clock.flushMicrotasks();
    assert.equal(channelDiscoverCalls, 1, "启动时应拉取一次 /api/channels");
    await hCh.clock.advance(240_000);
    assert.equal(channelDiscoverCalls, 1, "单通道稳态 4 分钟内不得重复轮询 /api/channels");
    await hCh.clock.advance(60_000);
    assert.equal(channelDiscoverCalls, 2, "满 5 分钟后应刷新一次 /api/channels");
    hCh.channels.clearRemoteChannels();
  });

  // 2) 双通道启用时保持 60s 巡检刷新（与单通道 300s 降频形成对比）
  let dualDiscoverCalls = 0;
  await withChannelsHarness(async hDual => {
    hDual.setFetch(async url => {
      if (String(url).includes("/api/channels")) {
        dualDiscoverCalls++;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            ok: true,
            schemaVersion: 1,
            deviceId: "dev-dual-poll",
            serverId: "33333333-3333-3333-3333-333333333333",
            token: "c".repeat(64),
            expiresAtMs: hDual.clock.now + 3600_000,
            secondaryEnabled: true,
            origins: ["https://mobile.shares.zrok.io", "https://backup.ngrok-free.app"],
          }),
        };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
    });
    hDual.channels.activateRemoteChannels("dev-dual-poll");
    await hDual.clock.flushMicrotasks();
    assert.equal(dualDiscoverCalls, 1);
    await hDual.clock.advance(60_000);
    assert.equal(dualDiscoverCalls, 2, "双通道活跃时应按 60s 刷新 /api/channels");
    hDual.channels.clearRemoteChannels();
  });

  // 3) 真实加载生产 workspace/runtime/readerController.ts（Node 22 原生 strip-only 直载）：
  //    同会话 relatedThreads 在途请求复用与去重（不自取消、不发重复请求），切换不同会话并行独立，销毁会话或换授权立即 abort
  const { createReaderStore } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  const { createReaderController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const readerStore = createReaderStore();
  const relatedRequests = [];
  const readerCtrl = createReaderController({
    readerStore,
    now: () => 50_000,
    transport: {
      request: (path, opts = {}) => {
        if (path !== "/api/read/relatedThreads") return Promise.resolve({ ok: true });
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const entry = { threadId: opts.body?.threadId, signal: opts.signal, aborted: false, resolve, reject };
        opts.signal?.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
        relatedRequests.push(entry);
        return promise;
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed" }),
    },
  });

  // 同会话短时间并发两次 refreshRelatedSnapshot：严格复用同一在途 Promise，仅发出 1 次 /api/read/relatedThreads 且不自取消
  const relP1 = readerCtrl.refreshRelatedSnapshot("t-keep");
  const relP2 = readerCtrl.refreshRelatedSnapshot("t-keep");
  assert.equal(relP2, relP1, "同会话并发 refreshRelatedSnapshot 必须直接复用同一在途 Promise");
  assert.equal(relatedRequests.length, 1, "同会话短时间并发加载不得发出重复 /api/read/relatedThreads 请求");
  assert.equal(relatedRequests[0].signal.aborted, false, "同会话在途 relatedThreads 绝不得因重复刷新自取消");

  // 另一会话 t-cancel 并行发起请求互不干扰
  const relCancelP = readerCtrl.refreshRelatedSnapshot("t-cancel");
  assert.equal(relatedRequests.length, 2);
  assert.equal(relatedRequests[1].threadId, "t-cancel");
  assert.equal(relatedRequests[0].signal.aborted, false);

  // 销毁 t-cancel 会话作用域：立即 abort t-cancel 在途请求，不影响 t-keep
  readerCtrl.disposeSession("thread:t-cancel");
  assert.equal(relatedRequests[1].aborted, true, "销毁/切离原会话作用域必须立即 abort 在途 relatedThreads 请求");
  assert.equal(relatedRequests[0].aborted, false, "销毁会话 B 不得误取消会话 A 的在途请求");
  await relCancelP;

  // t-keep 在途请求返回后合并快照并释放槽位，后续刷新可发新一轮请求
  relatedRequests[0].resolve({
    subagents: [{ id: "sub-1", name: "worker-1", status: "running" }],
    completedSubagents: [],
    sideThreads: [{ id: "side-1", parentThreadId: "t-keep", title: "侧边排查", running: false, hasUnreadTurn: true }],
  });
  const snapKeep = await relP1;
  assert.equal(snapKeep?.threadId, "t-keep");
  assert.equal(snapKeep?.sideThreads.length, 1);
  assert.equal(snapKeep?.sideThreads[0].unread, true);
  assert.equal(readerCtrl.getCachedRelatedSnapshot("t-keep")?.sideThreads[0].threadId, "side-1");

  // 换授权必须立即取消全部在途 relatedThreads 并清空缓存
  const relAfterAuth = readerCtrl.refreshRelatedSnapshot("t-keep");
  assert.equal(relatedRequests.length, 3, "上一轮完成后再次刷新应发起新一轮请求");
  readerCtrl.handleAuthChanged(2);
  assert.equal(relatedRequests[2].aborted, true, "换授权必须立即取消全部旧会话在途请求");
  assert.equal(readerCtrl.getCachedRelatedSnapshot("t-keep"), null);
  await relAfterAuth;
  readerCtrl.dispose();

  // 4) Android MainActivity 5000ms 翻滚防抖源码契约
  assert.match(mainActivitySource, /NETWORK_FLAP_WINDOW_MS\s*=\s*5000L/, "Android MainActivity 必须保留 5000ms 网络翻滚防抖窗口常量");
  assert.match(mainActivitySource, /private long networkDispatchDelayMs\(long nowElapsedMs\)/, "Android MainActivity 必须保留翻滚延迟计算方法");
  assert.match(mainActivitySource, /mainHandler\.postDelayed\(task,\s*delayMs\)/, "Android MainActivity 必须在翻滚窗口内经 postDelayed 延后派发网络事件");
});

test("右上角连接指示器静默探测：11ms 在线点击探测保持 11ms 不切换状态显示，后台探测完成后更新，硬断连显示短描述“连接中断”", async () => {
  // 0) 真实加载迁移落地的 protocol/session/{connection,lifecycle}.ts::probeConnectionRecovery 全链路静默探测
  let pendingResolve = null;
  let apiCalls = 0;
  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-silent",
      createdAtMs: 1,
      routes: [{ origin: "https://example.test", name: "FRP" }],
      loadLifecycle: true,
      api: reqPath => {
        assert.equal(reqPath, "/api/session");
        apiCalls++;
        return new Promise(res => {
          pendingResolve = res;
        });
      },
    },
    async ({ clock, indicator, connState, connection, lifecycle }) => {
      connState.setStream({ readyState: 1, hasContinuousCursor: true, noteNetworkChange() {} });
      connState.setConnectionRtt({ deviceId: "dev-silent", nativeVersion: 1, connectionVersion: 0, milliseconds: 11 });
      connState.renderConnectionIndicator();
      assert.equal(indicator.textContent, "11ms");
      assert.equal(indicator.classList.contains("online"), true);

      const probePromise = lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(apiCalls, 1, "后台必须照常发起 /api/session 探测");
      assert.equal(indicator.textContent, "11ms", "静默探测期间必须保持 11ms 显示不变");
      assert.equal(indicator.classList.contains("online"), true, "静默探测期间必须保持在线绿态");

      await clock.advance(24);
      pendingResolve({ device: { id: "dev-silent", createdAtMs: 1 }, serviceConnected: true });
      assert.equal(await probePromise, true);
      assert.equal(indicator.textContent, "24ms", "后台静默探测完成后应无缝更新为最新延迟 24ms");

      connection.setConnection(false);
      assert.equal(indicator.textContent, "连接中断");
      const offlineProbe = lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(apiCalls, 2);
      assert.equal(indicator.textContent, "连接中断", "硬断连静默探测期间同样不切为正在探测…");
      pendingResolve({ device: { id: "dev-silent", createdAtMs: 1 }, serviceConnected: true });
      await offlineProbe;
      lifecycle.stopConnectionPoll();
    },
  );

  // 1) 单通道静默探测全链路（protocol/session/connection-state.ts）
  await withConnectionStateHarness({ connected: true, deviceId: "dev-quiet", createdAtMs: 1700000000000 }, async h => {
    const { cs, state, indicator } = h;
    const scope = "dev-quiet:1700000000000";

    // 已在线 11ms
    cs.setConnectionRtt({
      milliseconds: 11,
      deviceId: "dev-quiet",
      nativeVersion: 1,
      connectionVersion: cs.connectionCycleVersion,
    });
    cs.renderConnectionIndicator();
    assert.equal(indicator.textContent, "11ms");
    assert.equal(indicator.classList.contains("online"), true);
    assert.equal(indicator.classList.contains("pending"), false);
    assert.equal(indicator.disabled, false);
    assert.equal(indicator.getAttribute("aria-busy"), "false");

    // 点击静默探测（quiet: true）：取消旧请求保留展示，不闪「正在探测…」，按钮不 disabled，保持 11ms 与 .online
    const prevReq = new AbortController();
    cs.setSessionRequest({ controller: prevReq });
    cs.cancelConnectionProbe({ preserveDisplay: true });
    assert.equal(prevReq.signal.aborted, true);
    cs.setConnectionRecoveryRequest({ scope, quiet: true });
    cs.renderConnectionIndicator();
    assert.equal(indicator.textContent, "11ms", "静默探测期间必须保持 11ms，严禁切为「正在探测…」");
    assert.equal(indicator.classList.contains("online"), true, "静默探测期间必须保持 .online 态");
    assert.equal(indicator.classList.contains("pending"), false);
    assert.equal(indicator.disabled, false, "静默探测期间按钮不得 disabled 闪灰");
    assert.equal(indicator.getAttribute("aria-busy"), "false");

    // 后台探测返回新 RTT 24ms：无缝更新为 24ms
    cs.setConnectionRtt({
      milliseconds: 24,
      deviceId: "dev-quiet",
      nativeVersion: 1,
      connectionVersion: cs.connectionCycleVersion,
    });
    cs.setConnectionRecoveryRequest(null);
    cs.renderConnectionIndicator();
    assert.equal(indicator.textContent, "24ms", "后台静默探测完成后应无缝更新为新延迟 24ms");
    assert.equal(indicator.classList.contains("online"), true);

    // 非静默探测（quiet: false）：置 disabled/aria-busy 但文案仍不闪「正在探测…」
    cs.setConnectionRecoveryRequest({ scope, quiet: false });
    cs.renderConnectionIndicator();
    assert.equal(indicator.disabled, true);
    assert.equal(indicator.getAttribute("aria-busy"), "true");
    assert.equal(indicator.textContent, "24ms");
    cs.setConnectionRecoveryRequest(null);

    // 硬断连：显示短描述「连接中断」，静默探测期间同样保持「连接中断」不置灰
    state.connected = false;
    cs.setConnectionReconnecting(false);
    cs.renderConnectionIndicator();
    assert.equal(indicator.textContent, "连接中断", "单通道硬断连必须显示短描述「连接中断」");
    assert.equal(indicator.classList.contains("online"), false);
    assert.equal(indicator.classList.contains("pending"), false);

    cs.setConnectionRecoveryRequest({ scope, quiet: true });
    cs.renderConnectionIndicator();
    assert.equal(indicator.textContent, "连接中断", "硬断连静默探测期间必须继续保持「连接中断」");
    assert.equal(indicator.disabled, false);
    assert.equal(indicator.getAttribute("aria-busy"), "false");
  });

  // 2) 双通道静默探测同样保持各自延迟不闪「正在探测…」，完成后更新
  const dualRoutes = [
    { name: "zrok", origin: "https://mobile.shares.zrok.io" },
    { name: "ngrok", origin: "https://backup.ngrok-free.app" },
  ];
  await withConnectionStateHarness({ connected: true, deviceId: "dev-quiet-dual", createdAtMs: 1700000000000, routes: dualRoutes }, async h => {
    const { cs, indicator } = h;
    const scope = "dev-quiet-dual:1700000000000";
    const meta = {
      deviceId: "dev-quiet-dual",
      nativeVersion: 1,
      connectionVersion: cs.connectionCycleVersion,
      latencyVersion: cs.connectionLatencyVersion,
    };
    cs.channelRtts.set(dualRoutes[0].origin, { ...dualRoutes[0], ...meta, status: "ready", milliseconds: 11 });
    cs.channelRtts.set(dualRoutes[1].origin, { ...dualRoutes[1], ...meta, status: "ready", milliseconds: 19 });
    cs.setConnectionRecoveryRequest({ scope, quiet: true });
    cs.renderConnectionIndicator();
    assert.equal(indicator.children[0].textContent, "zrok 11ms");
    assert.equal(indicator.children[1].textContent, "ngrok 19ms");
    assert.equal(indicator.classList.contains("online"), true);
    assert.equal(indicator.disabled, false);

    cs.channelRtts.set(dualRoutes[0].origin, { ...dualRoutes[0], ...meta, status: "ready", milliseconds: 24 });
    cs.channelRtts.set(dualRoutes[1].origin, { ...dualRoutes[1], ...meta, status: "ready", milliseconds: 31 });
    cs.setConnectionRecoveryRequest(null);
    cs.renderConnectionIndicator();
    assert.equal(indicator.children[0].textContent, "zrok 24ms");
    assert.equal(indicator.children[1].textContent, "ngrok 31ms");
  });
});

test("[ARCH-R45 单元测试] channels.js::readJsonOverWsOrFallback 覆盖 2xx 校验、401 backendAuthRequired 保护、次通道故障与异常回落", async () => {
  const { readJsonOverWsOrFallback } = await import("../assets/harness/channels.js");
  const cases = [
    {
      name: "rpc 为 null 回落 HTTP",
      rpc: () => null,
      expect: { handled: false, failedOrigins: [] },
    },
    {
      name: "2xx 无 isOkBody 接受 null 响应体（api.js 语义）",
      rpc: () => ({ status: 200, body: null }),
      expect: { handled: true, value: null, failedOrigins: [] },
    },
    {
      name: "2xx isOkBody 拦截 ok===false（changes-store.js 语义）",
      rpc: () => ({ status: 200, body: { ok: false }, secondaryChannel: true }),
      isOkBody: body => body?.ok !== false,
      buildError: (status, body) => Object.assign(new Error(body?.message || `请求失败（HTTP ${status}）`), { code: status }),
      expectError: { message: "请求失败（HTTP 200）", code: 200, secondaryChannel: true },
    },
    {
      name: "2xx isOkBody 要求 ok===true（session-files.js 语义）",
      rpc: () => ({ status: 200, body: { files: [] } }),
      isOkBody: body => body?.ok === true,
      buildError: status => Object.assign(new Error(`读取失败（HTTP ${status}）`), { code: status }),
      expectError: { message: "读取失败（HTTP 200）", code: 200 },
    },
    {
      name: "afterRpc 抛 AbortError 直接重抛",
      rpc: () => ({ status: 200, body: { ok: true } }),
      afterRpc: () => {
        throw Object.assign(new Error("请求已取消。"), { name: "AbortError" });
      },
      expectError: { name: "AbortError", message: "请求已取消。" },
    },
    {
      name: "429 与 413 wsPayloadTooLarge 静默回落且不标脏",
      rpc: () => ({ status: 413, body: { ok: false, wsPayloadTooLarge: true }, origin: "https://alt.example", secondaryChannel: true }),
      expect: { handled: false, failedOrigins: [] },
    },
    {
      name: "413 非 wsPayloadTooLarge 原样抛错",
      rpc: () => ({ status: 413, body: { ok: false, message: "太大" } }),
      expectError: { message: "太大", code: 413 },
    },
    {
      name: "次通道 401 且非 backendAuthRequired 判定通道故障并回落",
      rpc: () => ({ status: 401, body: { ok: false }, origin: "https://alt.example", secondaryChannel: true }),
      expect: { handled: false, failedOrigins: ["https://alt.example"] },
    },
    {
      name: "次通道 401 且 backendAuthRequired===true 原样抛错且不标脏",
      rpc: () => ({ status: 401, body: { ok: false, backendAuthRequired: true, message: "需登录" }, origin: "https://alt.example", secondaryChannel: true }),
      expectError: { message: "需登录", code: 401, secondaryChannel: true },
      expectFailedOrigins: [],
    },
    {
      name: "次通道非结构化 503 标脏并回落",
      rpc: () => ({ status: 503, body: {}, origin: "https://alt.example", secondaryChannel: true }),
      expect: { handled: false, failedOrigins: ["https://alt.example"] },
    },
    {
      name: "次通道结构化 503(ok===false) 原样抛错且不标脏",
      rpc: () => ({ status: 503, body: { ok: false, message: "后端忙" }, origin: "https://alt.example", secondaryChannel: true }),
      expectError: { message: "后端忙", code: 503, secondaryChannel: true },
      expectFailedOrigins: [],
    },
    {
      name: "wsTransportUnavailable 且次通道标脏后回落",
      rpc: () => {
        throw Object.assign(new Error("断流"), { wsTransportUnavailable: true, secondaryChannel: true, origin: "https://alt.example" });
      },
      expect: { handled: false, failedOrigins: ["https://alt.example"] },
    },
    {
      name: "wsTransportUnavailable 但 signal 已取消须直接重抛",
      aborted: true,
      rpc: () => {
        throw Object.assign(new Error("断流"), { wsTransportUnavailable: true, secondaryChannel: true, origin: "https://alt.example" });
      },
      expectError: { message: "断流" },
      expectFailedOrigins: [],
    },
  ];
  for (const row of cases) {
    const failedOrigins = [];
    const ac = new AbortController();
    if (row.aborted) ac.abort(new Error("cancelled"));
    const call = () =>
      readJsonOverWsOrFallback({
        action: "workspace/files",
        payload: { path: "" },
        signal: ac.signal,
        afterRpc: row.afterRpc || null,
        isOkBody: row.isOkBody || null,
        buildError: row.buildError || null,
        onChannelFailure: origin => failedOrigins.push(origin),
        readOverWs: async () => row.rpc(),
      });
    if (row.expectError) {
      await assert.rejects(call, err => {
        for (const [k, v] of Object.entries(row.expectError)) assert.equal(err[k], v, `${row.name}: err.${k}`);
        return true;
      });
      if (row.expectFailedOrigins) assert.deepEqual(failedOrigins, row.expectFailedOrigins, row.name);
    } else {
      const res = await call();
      assert.equal(res.handled, row.expect.handled, row.name);
      if ("value" in row.expect) assert.deepEqual(res.value, row.expect.value, row.name);
      assert.deepEqual(failedOrigins, row.expect.failedOrigins, row.name);
    }
  }
});

test("Runtime Lifecycle 集成：eventsBridge 软重连宽限与活跃时间戳联动 + connection-state 订阅快照直驱 ConnectionStateButton", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { formatConnectionIndicatorText } = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  await withConnectionLifecycleHarness(
    {
      deviceId: "dev-bridge",
      createdAtMs: 1,
      loadLifecycle: true,
      api: async () => {
        throw new TypeError("transient");
      },
    },
    async ({ clock, indicator, coreState, connState, connection, lifecycle }) => {
      // 模拟 React ConnectionStateButton（带 data-slot="connection-state"）：验证 renderConnectionIndicator 走订阅快照且不篡改 React DOM
      indicator.setAttribute("data-slot", "connection-state");
      indicator.textContent = "react-owned";
      const snapshots = [];
      const unsub = connState.subscribeConnectionIndicator(snap => snapshots.push(snap));

      const bridgeStream = { readyState: 1, lastActivityAt: 0, hasContinuousCursor: true, noteNetworkChange() {} };
      connState.setStream(bridgeStream);
      useSessionStore.getState().syncFromCoreState({ connected: true, transportConnected: true });

      const bridge = createWorkspaceEventsBridge({
        sessionStore: useSessionStore,
        now: () => clock.now,
        onStreamActivity: atMs => {
          bridgeStream.lastActivityAt = atMs;
          bridgeStream.readyState = 1;
        },
        onConnectionFluctuation: reason => {
          const graceMs = reason === "offline" ? connection.CONNECTION_OFFLINE_GRACE_MS : connection.CONNECTION_FLUCTUATION_GRACE_MS;
          const entered = connection.beginConnectionGrace({ reason, graceMs });
          if (entered && connState.isNetworkOnline()) lifecycle.scheduleFastRecoveryProbe({ reason });
          return entered;
        },
        onDisconnected: reason => {
          bridgeStream.readyState = 0;
          const graceMs = reason === "offline" ? connection.CONNECTION_OFFLINE_GRACE_MS : connection.CONNECTION_FLUCTUATION_GRACE_MS;
          const entered = coreState.getConnected() && connection.beginConnectionGrace({ reason, graceMs });
          if (entered) {
            if (connState.isNetworkOnline()) lifecycle.scheduleFastRecoveryProbe({ reason });
            return true;
          }
          connection.setConnection(false);
          return false;
        },
      });

      // 1) 普通实时事件驱动 onStreamActivity 刷新 lastActivityAt，支撑 45s 降频判定
      bridge.receive({ method: "thread/status/changed", params: { threadId: "t-1", status: { type: "active" } } });
      assert.equal(bridgeStream.lastActivityAt, clock.now, "eventsBridge 收到业务事件帧必须刷新 bridgeStream.lastActivityAt");

      // 2) remote/disconnected 经由迁移后的 beginConnectionGrace 接管进入软重连宽限态：不打硬离线，订阅快照直接驱动 ConnectionStateButton 文案
      bridge.receive({ method: "remote/disconnected", params: { reason: "offline" } });
      assert.equal(coreState.getConnected(), true, "软重连宽限期 coreState.connected 必须保持 true");
      assert.equal(useSessionStore.getState().connected, true, "软重连宽限期 sessionStore.connected 不得瞬间打成 false");
      assert.equal(connState.connectionReconnecting, true);
      assert.equal(indicator.textContent, "react-owned", '带 data-slot="connection-state" 的 React 按钮不得被命令式 DOM 覆写');
      const snap = snapshots.at(-1);
      assert.equal(snap?.connected, true);
      assert.equal(snap?.reconnecting, true);
      assert.deepEqual(formatConnectionIndicatorText(snap), { text: "重连中…", tone: "pending" });

      // 3) 恢复连接并测量 16ms 延迟：快照直驱单通道 16ms 绿态
      connState.setConnectionRtt({ deviceId: "dev-bridge", nativeVersion: 1, connectionVersion: connState.connectionCycleVersion, milliseconds: 16 });
      connection.setConnection(true, { transport: true });
      const onlineSnap = connState.readConnectionIndicatorSnapshot();
      assert.deepEqual(formatConnectionIndicatorText(onlineSnap), { text: "16ms", tone: "online" });
      unsub();
      bridge.dispose();
    },
  );
});
