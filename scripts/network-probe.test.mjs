import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as realFormat from "../assets/harness/format.js";
import { blockF5Shortcut, installInputModalityAndF5Guards, isKeyboardNavigationKey, markPointerModality } from "../assets/harness/ui/text-context-menu.js";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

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
  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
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

function createIndicatorStub() {
  const classes = new Set();
  const attrs = new Map();
  return {
    textContent: "",
    disabled: false,
    title: "",
    children: [],
    attrs,
    classes,
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    replaceChildren(...children) {
      this.children = children;
    },
    classList: {
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) {
        return classes.has(name);
      },
    },
  };
}

// 真实 ESM 加载 channels.js，按用例隔离模块级状态与时钟/WebSocket 全局对象。
async function withChannelsHarness(fn) {
  const clock = createFakeClock();
  const sockets = [];
  const winListeners = new Map();
  const docListeners = new Map();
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
    addEventListener(type, cb) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      docListeners.get(type)?.delete(cb);
    },
  };
  const addWinListener = (type, cb) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(cb);
  };
  const removeWinListener = (type, cb) => {
    winListeners.get(type)?.delete(cb);
  };

  return withHarnessMocks(
    {
      "platform.js": {
        isAndroidContainer: () => false,
        getAndroidAppInfo: async () => ({}),
      },
      "diagnostics.js": {
        diagnosticLocation: () => ({}),
        newDiagnosticRequestId: () => "ws-diag",
        recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
        traceDiagnosticRequest: () => ({ response() {}, finish() {} }),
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
        fireWindow(type, event = {}) {
          for (const cb of [...(winListeners.get(type) || [])]) cb(event);
        },
        fireDocument(type, event = {}) {
          for (const cb of [...(docListeners.get(type) || [])]) cb(event);
        },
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
        location: new URL("https://mobile.shares.zrok.io/"),
        navigator: nav,
        document: doc,
        addEventListener: addWinListener,
        removeEventListener: removeWinListener,
        WebSocket: FakeWebSocket,
        fetch: (...args) => fetchImpl(...args),
      },
    },
  );
}

// 真实 ESM 加载 events-client.js，注入隔离的 SharedWorker 与虚拟时钟。
async function withEventsClientHarness({ hidden = false, onLine = true, createChannelEventStream } = {}, fn) {
  const clock = createFakeClock();
  const winListeners = new Map();
  const docListeners = new Map();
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
    addEventListener(t, cb) {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(cb);
    },
    removeEventListener(t, cb) {
      docListeners.get(t)?.delete(cb);
    },
  };
  const win = {
    addEventListener(t, cb) {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(cb);
    },
    removeEventListener(t, cb) {
      winListeners.get(t)?.delete(cb);
    },
  };

  return withHarnessMocks(
    {
      "channels.js": {
        createChannelEventStream: (...args) => {
          fallbacks++;
          if (typeof createChannelEventStream === "function") return createChannelEventStream(...args);
          return { readyState: 1, hasContinuousCursor: false, close() {} };
        },
        observeChannelConfiguration: () => () => {},
        setReadOverWsBridge: bridgeFn => {
          rpcBridge = bridgeFn;
          return () => {};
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
        winListeners,
        docListeners,
        get worker() {
          return worker;
        },
        get fallbacks() {
          return fallbacks;
        },
        get rpcBridge() {
          return rpcBridge;
        },
        fireWindow(type, event = {}) {
          for (const cb of [...(winListeners.get(type) || [])]) cb(event);
        },
        fireVisibility(isHidden) {
          doc.hidden = isHidden;
          for (const cb of [...(docListeners.get("visibilitychange") || [])]) cb();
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
      },
    },
  );
}

// 真实 ESM 加载 events-worker.js，注入独立 self 端口宿主。
async function withEventsWorkerHarness({ createChannelEventStream, clock = null } = {}, fn) {
  const workerSelf = { onconnect: null };
  return withHarnessMocks(
    {
      "channels.js": {
        applyChannelConfiguration: () => {},
        createChannelEventStream,
        requestReadOverWs: async () => null,
      },
      "diagnostics.js": {
        setDiagnosticSink: () => {},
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

// 真实 ESM 联调 core/state + connection-state + connection（及可选 lifecycle / page-lifecycle）。
async function withConnectionHarness(
  {
    deviceId = "dev-1",
    routes = [{ origin: "https://example.test", name: "主通道" }],
    api = async () => ({ device: { id: deviceId, createdAtMs: 1 }, serviceConnected: true }),
    browserConn = null,
    loadLifecycle = false,
    loadPageLifecycle = false,
    onCatalogRefresh = () => {},
    onRetireScheduledMessageRead = () => {},
    onNotifySidePanesConnectionChanged = () => {},
  } = {},
  fn,
) {
  const clock = createFakeClock();
  const indicator = createIndicatorStub();
  const winListeners = new Map();
  const docListeners = new Map();
  let apiImpl = api;

  const nav = browserConn ? { onLine: true, connection: browserConn } : { onLine: true };
  const doc = {
    hidden: false,
    visibilityState: "visible",
    activeElement: null,
    hasFocus: () => true,
    documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => null },
    createElement: () => ({ className: "", textContent: "" }),
    querySelector: () => null,
    addEventListener(type, cb) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      docListeners.get(type)?.delete(cb);
    },
  };
  const win = {
    addEventListener(type, cb) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      winListeners.get(type)?.delete(cb);
    },
    dispatchEvent() {},
  };

  return withHarnessMocks(
    {
      "attachments.js": { closeActiveMediaPreviews: () => {} },
      "channels.js": {
        isNetworkFailure: error => error instanceof TypeError,
        clearRemoteChannels: () => {},
        observeChannelConfiguration: () => () => {},
        remoteChannelRoutes: () => routes,
        setRemoteChannelMeasurements: () => {},
      },
      "diagnostics.js": { recordDiagnostic: () => {} },
      "events-client.js": {
        createRemoteEventStream: () => ({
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
        sharedEventsAvailable: () => false,
      },
      "format.js": { ...realFormat, formatDurationMs: ms => `${Math.round(ms)}ms` },
      "markdown.js": { warmMarkdownRenderer: () => {} },
      "platform.js": { postPlatformMessage: () => {} },
      "recovery-store.js": { recoveryStorageMessage: e => String(e?.message || e || "") },
      "ui/dom.js": { $: sel => (sel === "#connection-state" ? indicator : null) },
      "ui/icons.js": { syncSessionActiveAnimations: () => {} },
      "ui/notice.js": { notice: () => {} },
      "core/actions.js": {
        loadModels: async () => {},
        loadSidebar: async () => {},
        receive: () => {},
        reconnectChangedAuthorization: async () => {},
        reloadThread: async () => {},
        renderApprovals: () => {},
        renderSidebar: () => {},
        resolvePending: async () => {},
        scheduleMessages: () => {},
        selectThread: async () => {},
        shell: () => {},
        showWelcome: () => {},
        syncSharedSettings: () => {},
        updateComposer: () => {},
      },
      "core/pane-registry.js": {
        abortAllPaneReads: () => {},
        canMainPaneTakeFocus: () => false,
        disposeAllConversationPanes: () => {},
        getMainConversationPane: () => ({ setThreadReadState() {}, setHistoryState() {} }),
        getMainPaneRef: () => null,
        notifySidePanesConnectionChanged: (...args) => onNotifySidePanesConnectionChanged(...args),
        notifySidePanesVisibilityChanged: () => {},
        readMainSessionState: () => ({ selectedId: "t1", thread: { id: "t1", requests: [] }, creating: false }),
      },
      "core/stores.js": { recoveryStore: { observe: async () => null } },
      "features/api.js": {
        api: (...args) => apiImpl(...args),
        promoteReadPriority: () => {},
      },
      "features/appearance/theme.js": { syncAppearanceThemeControls: () => {} },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance: () => {} },
      "features/approval-requests.js": { recoverQuestionReceipts: async () => {} },
      "features/approval-state.js": { disconnectApprovalResizeObserver: () => {} },
      "features/composer/claude-usage.js": { resetClaudeUsage: () => {}, syncClaudeUsage: () => {} },
      "features/composer/composer.js": { syncComposerMetrics: () => {} },
      "features/composer/draft-restore.js": { clearPrivateInputs: () => {}, restorePrivateInputs: async () => {} },
      "features/composer/drafts.js": {
        recoveryGeneration: 1,
        rememberDraft: () => {},
        restoreSmallInputRecoveries: () => {},
      },
      "features/composer/metrics.js": { closeContextUsageTip: () => {}, resetComposerMetrics: () => {} },
      "features/composer/prompt-editor.js": { focusPromptEditor: () => {}, promptSelection: () => null },
      "features/composer/scheduled-message.js": {
        reloadScheduledMessages: async () => {},
        retireScheduledMessageRead: (...args) => onRetireScheduledMessageRead(...args),
      },
      "features/composer/send-state.js": { clearPendingFeedbackTimer: () => {} },
      "features/composer/skill-catalog.js": {
        messageSkillLoadScope: "",
        setMessageSkillLoadScope: () => {},
        skillLoading: null,
        skillScope: "",
        stopCatalogRefresh: () => {},
      },
      "features/composer/skills.js": {
        refreshCachedCatalogs: opts => onCatalogRefresh(opts),
        refreshSkillCatalog: () => {},
      },
      "features/conversation/compaction.js": { checkPendingCompactionReceipt: () => {} },
      "features/conversation/history-state.js": {
        clearAllThreadInlineErrors: () => {},
        syncHistoryButtons: () => {},
      },
      "features/conversation/live-store.js": { markLiveThreadStale: () => {} },
      "features/conversation/receipt-registry.js": { allReceipts: () => [], stopReceiptChecks: () => {} },
      "features/conversation/selection-state.js": {
        selectionController: null,
        setSelectionController: () => {},
        suppressAutomaticNewChat: () => {},
      },
      "features/conversation/selection.js": { selectedThreadReadIncomplete: () => false },
      "features/conversation/transcript.js": {
        flushPendingTranscriptPersists: () => {},
        rememberTranscript: () => {},
        resetMessages: () => {},
      },
      "features/goal/composer.js": { restoreGoalComposerDrafts: () => {} },
      "features/goal/state.js": { stopGoalLiveTimer: () => {}, syncGoalLiveTimer: () => {} },
      "features/goal/status.js": { resumePendingGoalEditReceipts: () => {} },
      "features/local-files.js": {
        cancelPendingFileContextMenu: () => {},
        invalidateFileMenuCapabilities: () => {},
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/activity-state.js": { stopActivityTimer: () => {}, syncActivityTimer: () => {} },
      "features/messages/media-state.js": { abortMessageImageRefreshes: () => {} },
      "features/notifications.js": {
        drainPendingNotificationOpen: () => {},
        setPendingNotificationOpen: () => {},
      },
      "features/queue/queue.js": { finishQueueDrag: () => {} },
      "features/session/capabilities.js": {
        backendAvailable: s => s?.serviceConnected === true,
        isTransportConnected: () => true,
        normalizeRelatedView: () => null,
        privateInputScope: s => s?.device?.id || null,
      },
      "features/session/instance-catalog.js": { loadSessionInstances: async () => {} },
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        sessionInstanceEnabled: () => true,
      },
      "features/session/login.js": {
        handleInitialConnectionError: () => {},
        showConnectionRecovery: () => {},
      },
      "features/session/related-state.js": {
        relatedExitTransition: null,
        relatedHistoryKey: () => "",
        relatedSessionView: null,
        stopRelatedSessionTimers: () => {},
      },
      "features/session/related.js": {
        resetRelatedSessions: () => {},
        scheduleRelatedOperationCheck: () => {},
        scheduleRelatedSessionCheck: () => {},
      },
      "features/session/side-panel.js": {
        applyWorkspaceWindowMode: () => {},
        installSessionWindowTitleSync: () => {},
        syncSideThreadPresence: () => {},
      },
      "features/session/thread-cache.js": {
        rememberReadingPosition: () => {},
        warmCachedModelCatalogs: () => {},
      },
      "features/session/thread-display.js": {
        prefetchReadViews: () => {},
        restoreReadViews: () => {},
      },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null, setSessionTools: () => {} },
      "features/sidebar/actions.js": { setSidebarPreferenceScope: () => {} },
      "features/sidebar/deletion-state.js": { threadDeletions: new Map() },
      "features/sidebar/list-state.js": {
        cancelSidebarClearableRetry: () => {},
        setSidebarRequest: () => {},
        setSidebarVersion: () => {},
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarReadRefreshSuppressions: new Map(),
        sidebarRequest: null,
        sidebarVersion: 0,
      },
      "features/sidebar/list.js": {
        flushDeferredSidebarRender: () => {},
        startClientUnreadBadgePolling: () => {},
        stopClientUnreadBadgePolling: () => {},
        syncClientUnreadBadge: () => {},
      },
      "features/sidebar/thread-deletion.js": { checkThreadDeletion: async () => {} },
    },
    async loader => {
      // 真实加载 core/state + connection-state + connection (+ lifecycle / page-lifecycle)，共享原生 ESM 活绑定。
      const coreState = await loader.importModule("core/state.js");
      coreState.setConnected(true);
      coreState.setTransportConnected(true);
      coreState.setNativeConnectionVersion(1);
      coreState.setPageLeaving(false);
      coreState.setSession({ device: { id: deviceId, createdAtMs: 1 }, serviceConnected: true });

      const connState = await loader.importModule("features/session/connection-state.js");
      const connection = await loader.importModule("features/session/connection.js");
      const lifecycle = loadLifecycle || loadPageLifecycle ? await loader.importModule("features/session/lifecycle.js") : null;
      const pageLifecycle = loadPageLifecycle ? await loader.importModule("features/session/page-lifecycle.js") : null;

      try {
        return await fn({
          clock,
          indicator,
          navigator: nav,
          document: doc,
          window: win,
          winListeners,
          docListeners,
          coreState,
          connState,
          connection,
          lifecycle,
          pageLifecycle,
          setApi(next) {
            apiImpl = next;
          },
        });
      } finally {
        lifecycle?.stopConnectionPoll?.();
        connState.cancelConnectionProbe();
        connState.cancelPendingNetworkProbeTimer();
        connection.clearConnectionGrace({ render: false });
      }
    },
    {
      globals: {
        EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
        Date: clock.Date,
        performance: clock.performance,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        navigator: nav,
        document: doc,
        window: win,
      },
    },
  );
}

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

test("Wi-Fi↔5G 静默半开死链：noteNetworkChange 触发 ping 超时 2.5s 内无感切链并保留增量游标", async () => {
  await withChannelsHarness(async h => {
    const stream = h.channels.createChannelEventStream();
    let errors = 0;
    stream.onerror = () => {
      errors++;
    };

    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "epoch-1", cursor: 12, reset: false, events: [], pingSupported: true });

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
    const stream = h.channels.createChannelEventStream();
    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "epoch-1", cursor: 1, reset: false, events: [], pingSupported: true });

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
    const stream = h.channels.createChannelEventStream();
    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "epoch-legacy", cursor: 1, reset: false, events: [] });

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

test("软重连宽限态：已在线遇短波动保持 connected=true、顶栏柔和显示重连中、快速复探恢复或超时降级硬离线", async () => {
  let retiredCount = 0;
  let scheduledRetiredCount = 0;
  let sessionProbeCalls = 0;
  let nextProbeShouldFail = true;

  await withConnectionHarness(
    {
      deviceId: "dev-1",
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
    async ({ clock, indicator, navigator, coreState, connState, connection }) => {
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
      assert.equal(indicator.textContent, "48ms");
      assert.equal(indicator.classes.has("online"), true);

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
      assert.equal(indicator.textContent, "重连中…");
      assert.equal(indicator.classes.has("pending"), true);
      assert.equal(indicator.classes.has("online"), false);
      assert.equal(indicator.disabled, false);
      assert.equal(scheduledRetiredCount, 0, "进入宽限期不触发硬离线副作用");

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
      assert.equal(indicator.textContent, "连接中断");
      assert.ok(sessionProbeCalls >= 2);
    },
  );
});

test("硬离线时编辑框保持可编辑草稿不踢焦，仅禁用联机发送并提示明确原因", async () => {
  const makeNode = (tag = "div") => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      value: "",
      textContent: "",
      title: "",
      hidden: false,
      disabled: false,
      isConnected: true,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      children: [],
      classList: {
        add: (...xs) => xs.forEach(x => x && classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
        toggle: (x, f) => {
          const on = f === undefined ? !classes.has(x) : Boolean(f);
          if (on) classes.add(x);
          else classes.delete(x);
          return on;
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
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (arr) {
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        }
      },
      dispatch(type, evt = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn(evt);
      },
      append(...xs) {
        this.children.push(...xs);
      },
      replaceChildren(...xs) {
        this.children = [...xs];
      },
      closest: () => null,
      contains: target => target === node,
      querySelector: () => null,
      querySelectorAll: () => [],
      focus() {},
      blur() {},
    };
    return node;
  };

  // 1) 真实加载 composer-view-model.js：硬离线时 isPromptReadOnly=false、isReadOnly=true；
  // 编辑框保持可编辑草稿与离线提示文案，sendBtn.title 为“连接中断，恢复连接后可发送”，并保留审批区焦点与上下文提示。
  const overlayClosures = [];
  await withHarnessMocks(
    {
      "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
      "features/composer/prompt-editor.js": {
        promptPlainText: node => String(node?.value ?? ""),
        syncPromptEmptyClasses() {},
        resizeEditorInput() {},
        focusPromptEditor: () => true,
        focusPromptEnd() {},
        promptSelection: () => ({ start: 0, end: 0 }),
        setPromptSelection() {},
        writePromptContent() {},
        syncSelectedSkillsFromPrompt() {},
        sameSkills: () => true,
        skillIdentity: () => "",
        skillNodeKey: () => "",
        skillVisibleName: () => "",
        composerPrompt: () => makeNode("div"),
        serializeComposerPromptParts: () => ({ text: "" }),
        requestPromptEndFocus() {},
        syncRequestedPromptEndFocus() {},
        effortLabels: {},
        clampInlinePos: (_d, p) => p,
        createFileMentionChipElement: () => makeNode("span"),
        createInlineQuoteChipElement: () => makeNode("span"),
        createSkillChipElement: () => makeNode("span"),
        destroyProseMirrorPrompt() {},
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: () => null,
        insertPmFileMentionAtRange: () => null,
        insertPmGoalAtSlash: () => false,
        insertPmInlineQuoteAtCaret: () => null,
        insertPmInlineQuoteAtRange: () => null,
        insertPmSkillAtSlash: () => null,
        mountProseMirrorPrompt: (_node, cfg) => {
          capturedPromptConfig = cfg;
          return null;
        },
        pastePmCodexSkills: () => false,
        pastePmInlineMentions: () => false,
        pmFileMentionNodeKey: () => "",
        pmInlineQuoteNodeKey: () => "",
        removePmInlineQuoteById: () => false,
        resolvePmDocRange: () => null,
        syncPmSkillMentions() {},
        promptDomText: () => "",
        promptHasContent: () => false,
        promptSlashSnapshot: () => null,
        skillToken: () => "",
        promptTokenPlacements: () => [],
        promptSkillPlacements: () => [],
        promptFileMentionPlacements: () => [],
        promptSlashSegmentStart: () => 0,
        ensureScheduledPromptSpacing() {},
        replacePromptRange() {},
        invalidateEditorHeightCache() {},
        resizeComposerInput() {},
        serializePromptSelectionForClipboard: () => "",
        blurPromptForApproval() {},
        syncPromptTrailingBreak() {},
        promptBoundaryOffset: () => 0,
        resolvePromptSelectionRange: () => null,
        promptTokensBeforeBoundary: () => new Set(),
      },
    },
    async loader => {
      const actionsMod = await loader.importModule("core/actions.js");
      actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
      const coreState = await loader.importModule("core/state.js");
      coreState.setConnected(false);
      coreState.setSession({ readOnly: false, device: { id: "d1", createdAtMs: 1 }, capabilities: {} });
      const vmMod = await loader.importModule("features/composer/composer-view-model.js");

      const prompt = makeNode("div");
      const sendBtn = makeNode("button");
      const form = makeNode("form");
      const ctx = {
        pane: {
          id: "main",
          primaryMain: true,
          visible: true,
          syncTabState() {},
          isActiveThread: () => false,
          state: { turns: new Map(), lifecycle: { status: "ready" } },
        },
        capabilities: { allowCreating: true, allowEdit: true, queuedEdit: true },
        fixedThread: false,
        refs: new Proxy(
          {
            composerArea: makeNode("div"),
            composerDockStage: makeNode("div"),
            form,
            prompt,
            sendBtn,
            stopBtn: makeNode("button"),
            addBtn: makeNode("button"),
            optimizeBtn: makeNode("button"),
            fastBtn: makeNode("button"),
            modelBtn: makeNode("button"),
            permissionsBtn: makeNode("button"),
            contextInfoBtn: makeNode("button"),
            claudeUsageBtn: makeNode("button"),
            approvalArea: makeNode("div"),
            pendingArea: makeNode("div"),
            queueArea: makeNode("div"),
            scheduledArea: makeNode("div"),
            ownershipBanner: makeNode("div"),
            ownershipText: makeNode("span"),
            ownershipRetryBtn: makeNode("button"),
            ownershipReleaseBtn: makeNode("button"),
            projectSelect: makeNode("select"),
            projectSelectSlot: makeNode("div"),
            backendSelect: makeNode("select"),
            backendSelectSlot: makeNode("div"),
            quotesBar: makeNode("div"),
            skillMenu: Object.assign(makeNode("div"), { hidden: true }),
            fileMentionMenu: Object.assign(makeNode("div"), { hidden: true }),
            modelMenu: Object.assign(makeNode("div"), { hidden: true }),
            metricsNode: makeNode("div"),
          },
          {
            get(t, k) {
              if (!(k in t) && typeof k === "string") t[k] = makeNode("div");
              return t[k];
            },
          },
        ),
        elements: new Proxy(
          {
            draftLineBadge: makeNode("span"),
            readonlyNote: makeNode("div"),
            composerNotice: makeNode("div"),
            sendModeBadge: makeNode("span"),
          },
          {
            get(t, k) {
              if (!(k in t) && typeof k === "string") t[k] = makeNode("div");
              return t[k];
            },
          },
        ),
        state: {
          selectedSkills: [],
          selectedFileMentions: [],
          selectedInlineQuotes: [],
          selectedQuotes: [],
          selectedGoal: null,
          selectedScheduledAt: null,
          sending: false,
          stopping: false,
          compactingSubmit: false,
        },
        attachments: {
          list: () => [],
          snapshot: () => [],
          hasAttachments: () => false,
          localInputsPayload: () => [],
          imagesPayload: () => [],
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          isLoading: () => false,
          hasPending: () => false,
          setDisabled() {},
          inlineStagedImages: async () => {},
          render() {},
          setReadOnly() {},
        },
        isDisposed: () => false,
        isPaneConnected: () => false,
        isPromptReadOnly: () => false,
        isReadOnly: () => true,
        activeEditingQueued: () => null,
        effectiveModelId: () => "gpt-5",
        effectiveEffort: () => "medium",
        currentSendShortcutMode: () => "enter",
        currentSessionSendMode: () => "queue",
        getThreadId: () => "t-offline",
        isCreating: () => false,
        activeThread: () => ({ id: "t-offline", backend: "codex", status: { type: "idle" } }),
        activePaneBackend: () => "codex",
        activePaneInstanceId: () => "codex:local",
        isMissing: () => false,
        sendController: {
          hasPendingReceipt: () => false,
          isReceiptSending: () => false,
          isFastWriting: () => false,
          activeSubmissionForCurrent: () => null,
          goalComposerReason: () => "",
          syncOwnershipButtons() {},
          updateOptimizationButton() {},
          updateFastButton() {},
          renderPendingArea() {},
          renderOwnershipBanner() {},
        },
        menuController: {
          closeOwnedOverlays: (reason, opts) => overlayClosures.push({ reason, opts }),
          syncPaneSkillCatalog() {},
          syncAddMenuOptions() {},
          renderSkillMenu() {},
          refitMenus() {},
          syncModelButton() {},
          syncPermissionsButton() {},
          syncContextInfoButton() {},
          syncClaudeUsageButton() {},
        },
        auxController: new Proxy({}, { get: () => () => {} }),
        approvalFocus: { sync() {} },
        getOwnerScope: () => "d1",
        syncQuotesBar() {},
        syncApprovalDockState() {},
        tryTransferFocus() {},
      };
      const prepared = {
        id: "t-offline",
        creating: false,
        t: { id: "t-offline", backend: "codex", status: { type: "idle" } },
        closed: false,
        expired: false,
        ownedElsewhere: false,
        bgTasks: false,
        backend: "codex",
        instanceId: "codex:local",
        active: false,
        activity: null,
        activeSubmission: null,
        paneOnline: false,
        followEnd: false,
      };
      const snap = vmMod.deriveComposerSnapshot(ctx, prepared);
      assert.equal(snap.readOnly, true);
      assert.equal(snap.promptDisabled, false, "硬离线时业务编辑态应保持可编辑，不将断网混入 promptDisabled");
      assert.equal(snap.sendTitle, "连接中断，恢复连接后可发送");
      assert.equal(snap.promptPlaceholder, "连接已中断，可继续编辑草稿，恢复连接后发送…");
      assert.equal(snap.readOnlyOverlayOptions.keepContextUsage, true, "离线只读时应保留上下文提示");
      assert.equal(snap.readOnlyOverlayOptions.keepApprovalComposerFocus, true, "离线可写草稿时应保留审批输入区焦点，不踢焦");

      const updater = vmMod.createComposerViewUpdater(ctx);
      updater.updateSessionComposer();
      assert.equal(sendBtn.title, "连接中断，恢复连接后可发送");
      assert.equal(prompt.disabled, false, "硬离线时编辑框不得 disabled");
      assert.ok(
        overlayClosures.some(c => c.reason === "owner-readonly" && c.opts?.keepApprovalComposerFocus === true && c.opts?.keepContextUsage === true),
        "离线时 closeOwnedOverlays 必须携带 keepApprovalComposerFocus 与 keepContextUsage",
      );
    },
    {
      globals: {
        document: {
          hidden: false,
          documentElement: { style: {} },
          createElement: makeNode,
          createTextNode: t => ({ textContent: String(t ?? "") }),
          querySelector: () => null,
          querySelectorAll: () => [],
          getElementById: () => null,
          head: makeNode("head"),
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
        history: { state: {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        navigator: { onLine: false, userAgent: "" },
      },
    },
  );

  // 2) 真实加载 composer-editor-bindings.js：验证硬离线时编辑框 isReadOnly 指向 isPromptReadOnly、右键粘贴放行纯文本路径、点击定时标签提示明确离线文案
  const bindingNotices = [];
  let capturedPromptConfig = null;
  let schedulePickerCalls = 0;
  await withHarnessMocks(
    {
      "ui/notice.js": { notice: (msg, err) => bindingNotices.push({ msg, err }), syncNoticeOwner() {} },
      "ui/text-context-menu.js": {
        installTextContextMenu: () => () => {},
        blockF5Shortcut,
        installInputModalityAndF5Guards,
        isKeyboardNavigationKey,
        markPointerModality,
      },
      "features/composer/prompt-edit-history.js": {
        configurePromptEditor: (_node, cfg) => {
          capturedPromptConfig = cfg?.pmHooks || null;
        },
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: (_node, cfg) => {
          capturedPromptConfig = cfg;
          return { dispose() {} };
        },
        focusPromptEditor: () => true,
        promptPlainText: node => String(node?.value ?? ""),
        promptSelection: () => ({ start: 0, end: 0 }),
        setPromptSelection() {},
        replacePromptRange() {},
        resolvePromptSelectionRange: () => null,
        serializePromptSelectionForClipboard: () => null,
        skillIdentity: () => "",
        syncSelectedSkillsFromPrompt() {},
        writePromptContent() {},
        sameSkills: () => true,
        skillNodeKey: () => "",
        skillVisibleName: () => "",
        resizeEditorInput() {},
        serializeComposerPromptParts: () => ({ text: "" }),
        focusPromptEnd() {},
        requestPromptEndFocus() {},
        syncRequestedPromptEndFocus() {},
        effortLabels: {},
        clampInlinePos: (_d, p) => p,
        createFileMentionChipElement: () => makeNode("span"),
        createInlineQuoteChipElement: () => makeNode("span"),
        createSkillChipElement: () => makeNode("span"),
        destroyProseMirrorPrompt() {},
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: () => null,
        insertPmFileMentionAtRange: () => null,
        insertPmGoalAtSlash: () => false,
        insertPmInlineQuoteAtCaret: () => null,
        insertPmInlineQuoteAtRange: () => null,
        insertPmSkillAtSlash: () => null,
        mountProseMirrorPrompt: (_node, cfg) => {
          capturedPromptConfig = cfg;
          return null;
        },
        pastePmCodexSkills: () => false,
        pastePmInlineMentions: () => false,
        pmFileMentionNodeKey: () => "",
        pmInlineQuoteNodeKey: () => "",
        removePmInlineQuoteById: () => false,
        resolvePmDocRange: () => null,
        syncPmSkillMentions() {},
        promptDomText: () => "",
        promptHasContent: () => false,
        promptSlashSnapshot: () => null,
        syncPromptEmptyClasses() {},
        skillToken: () => "",
        promptTokenPlacements: () => [],
        promptSkillPlacements: () => [],
        promptFileMentionPlacements: () => [],
        promptSlashSegmentStart: () => 0,
        ensureScheduledPromptSpacing() {},
        invalidateEditorHeightCache() {},
        resizeComposerInput() {},
        blurPromptForApproval() {},
        syncPromptTrailingBreak() {},
        promptBoundaryOffset: () => 0,
        promptTokensBeforeBoundary: () => new Set(),
      },
    },
    async loader => {
      const bindMod = await loader.importModule("features/composer/composer-editor-bindings.js");
      const prompt = makeNode("div");
      const form = makeNode("form");
      const lifecycleAbort = new AbortController();
      let paneConnected = false;
      let promptReadOnly = false;
      bindMod.bindComposerEditor({
        pane: { id: "main", primaryMain: true, bindingEpoch: 1, visible: true },
        capabilities: { allowEdit: true, queuedEdit: true },
        refs: { form, prompt, sendBtn: makeNode("button") },
        state: { selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], selectedGoal: null, selectedScheduledAt: null },
        attachments: { list: () => [], pasteFromContextMenu: async () => ({ handled: true }) },
        lifecycleAbort,
        isDisposed: () => false,
        isPaneConnected: () => paneConnected,
        isPromptReadOnly: () => promptReadOnly,
        isReadOnly: () => !paneConnected || promptReadOnly,
        getOwnerScope: () => "d1",
        getDraftKey: () => "t-offline",
        getThreadId: () => "t-offline",
        isCreating: () => false,
        activeEditingQueued: () => null,
        activePaneBackend: () => "codex",
        currentSendShortcutMode: () => "enter",
        sendController: { rememberDraft() {}, submit: async () => {} },
        menuController: { updateSkillMenu() {}, updateFileMentionMenu() {}, handleKeydown: () => false, closeOwnedOverlays() {} },
        auxController: {
          openSchedulePicker: () => {
            schedulePickerCalls += 1;
          },
        },
        approvalFocus: { notifyEditing() {} },
        updateSessionComposer() {},
      });
      assert.equal(capturedPromptConfig.isReadOnly(), false, "硬离线但非业务只读时 composerPrompt.isReadOnly() 应返回 false");
      promptReadOnly = true;
      assert.equal(capturedPromptConfig.isReadOnly(), true, "业务只读时 composerPrompt.isReadOnly() 应返回 true");
      promptReadOnly = false;
      const pasteRes = await prompt.handleContextMenuPaste({});
      assert.deepEqual(pasteRes, { handled: false }, "硬离线时右键粘贴应返回 { handled: false } 交还原生纯文本剪贴板路径");
      prompt.dispatch("click", {
        target: { closest: sel => (sel === ".inline-scheduled" ? {} : null) },
        clientX: 0,
        clientY: 0,
      });
      assert.equal(schedulePickerCalls, 0, "硬离线时点击定时标签不得打开定时选择器");
      assert.ok(
        bindingNotices.some(n => n.msg === "连接已中断，恢复连接后可修改定时发送" && n.err === true),
        "硬离线时点击定时标签须提示明确离线原因",
      );
      lifecycleAbort.abort();
    },
    {
      globals: {
        document: {
          hidden: false,
          documentElement: { style: {} },
          createElement: makeNode,
          createTextNode: t => ({ textContent: String(t ?? "") }),
          querySelector: () => null,
          querySelectorAll: () => [],
          getElementById: () => null,
          head: makeNode("head"),
          addEventListener() {},
          removeEventListener() {},
        },
        window: { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, getSelection: () => ({ isCollapsed: true }) },
        location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
        history: { state: {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        navigator: { onLine: false, userAgent: "" },
      },
    },
  );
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
    await h.clock.advance(500);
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
      const makePort = () => ({
        sent: [],
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(msg) {
          this.sent.push(msg);
        },
      });
      const portA = makePort(),
        portB = makePort();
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

test("第 1 轮回归：在线直接切网首探失败自动入宽限态、宽限期切会话不击穿宽限态、双通道宽限期柔和显示重连中", async () => {
  const routes = [
    { origin: "https://a.shares.zrok.io", name: "zrok" },
    { origin: "https://b.ngrok-free.app", name: "ngrok" },
  ];
  await withConnectionHarness(
    {
      deviceId: "dev-2",
      routes,
      api: async () => {
        throw new TypeError("5g dns warming up");
      },
    },
    async ({ clock, indicator, coreState, connState, connection }) => {
      const mockStream = { readyState: 0, noteNetworkChange() {} };
      connState.setStream(mockStream);
      // 写入已有双通道绿色 RTT，验证进入软重连宽限态时双通道统一转为柔和“重连中…”
      const cycle = connState.connectionCycleVersion;
      const latVer = connState.connectionLatencyVersion;
      for (const r of routes) {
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

      // 1) 在线态直接 Wi-Fi↔5G 切网（未先入宽限态）发起 preserveGrace:true 探测失败：应自动进入宽限态而非硬离线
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

      // 2) 宽限期内切换会话调用 syncConnectionForActiveBackend：保持宽限态且不递增 connectionCycleVersion
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), true, "宽限期切换会话不得击穿宽限态");
      assert.equal(connState.connectionReconnecting, true);
      assert.equal(connState.connectionCycleVersion, cycle, "宽限期切换会话不得递增 connectionCycleVersion 废掉在途探测");

      // 3) 重复进入 beginConnectionGrace 且传入更短 4500ms + onExpire：必须保留最新 onExpire 并按更早时间到期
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
      const port = {
        sent: [],
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(m) {
          this.sent.push(m);
        },
      };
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

test("第 2 轮回归：半开 OPEN 宽限期切会话不误清宽限、重复 onExpire 单次幂等、宽限到期不先闪绿、切网替换陈旧探测", async () => {
  let sessionCallCount = 0;
  let pendingResolve = null;
  let failFinalCheck = true;

  await withConnectionHarness(
    {
      deviceId: "dev-r2",
      api: async (_p, _o, _m, signal) => {
        sessionCallCount++;
        if (failFinalCheck) {
          return new Promise((_res, rej) => {
            pendingResolve = () => rej(new TypeError("half-open dead"));
            signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return { device: { id: "dev-r2", createdAtMs: 1 }, serviceConnected: true };
      },
    },
    async ({ clock, indicator, coreState, connState, connection }) => {
      // 1) 半开假 OPEN（stream.readyState === 1）处于宽限态时，切会话调用 syncConnectionForActiveBackend 不得误清宽限闪绿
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
      // 重复设置 onExpire 只保留最后一次单次幂等回调，绝不嵌套翻倍执行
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
      assert.equal(indicator.classes.has("online"), false);

      // 2) 宽限到期且流看似 OPEN、无 connectionOfflinePending 时：发起最终核对，在核对完成前不得提前闪绿，核对失败才切硬离线
      await clock.advance(4500);
      assert.equal(sessionCallCount, 1, "到期流为 OPEN 时应发起最终核对");
      assert.equal(connState.connectionReconnecting, true, "核对完成前不得提前清宽限闪绿");
      assert.equal(indicator.classes.has("online"), false, "核对完成前指示器绝不能闪绿");
      pendingResolve();
      await clock.flushMicrotasks();
      assert.equal(coreState.getConnected(), false, "最终核对失败后应正式转硬离线");
      assert.equal(expireCount, 0);

      // 3) 若离线态到期走 expireHandler：只执行最新 1 次回调（expireCount === 1 而非 11）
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
});

test("方案 A / 第 3 轮回归：单一网络事实源消除 300ms 延迟快照反杀、回前台离线拆除防切会话假复活、原生联网穿透快探与宽限核对、SharedWorker 先建流再投递、Android backoff 锁序无死锁", async () => {
  // 1) P1-2 (L1): 直连模式后台断网回前台，channels.js resume() 绝不续期 20s 假 OPEN，立即拆除死链使 readyState 归 0
  await withChannelsHarness(async h => {
    const stream = h.channels.createChannelEventStream();
    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({ method: "remote/streamReady", channelEpoch: "ep-bg", cursor: 1, reset: false, events: [], pingSupported: true });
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

  // 2) P1-1 + P1-2 (L3) + P2-1: 真实联调 connection-state + connection + lifecycle + page-lifecycle
  const connListeners = new Map();
  const browserConn = {
    type: "wifi",
    effectiveType: "4g",
    downlink: 10,
    addEventListener(type, cb) {
      if (!connListeners.has(type)) connListeners.set(type, new Set());
      connListeners.get(type).add(cb);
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

  await withConnectionHarness(
    {
      deviceId: "dev-a",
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
      await clock.advance(500); // 跨过原 300ms 定时器到期点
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
      await clock.advance(250); // 触发首探（失败）-> 调度 800ms 快探
      assert.equal(probeCalls, 1);
      await clock.advance(800); // 即使 navigator.onLine 仍滞后为 false，800ms 快探也必须触发！
      assert.equal(probeCalls, 2, "原生权威联网遇滞后 navigator.onLine=false 时，800ms 快探绝不能被吞掉");
      // 随后网络完全就绪但 navigator.onLine 依然滞后为 false：宽限到期时流已 OPEN，必须执行最终核对恢复在线而非直接硬离线
      apiShouldFail = false;
      fakeStream.readyState = 1;
      await clock.advance(3500);
      assert.equal(coreState.getConnected(), true, "原生权威联网且流已 OPEN 时，宽限到期最终核对必须放行并恢复在线");
      assert.equal(connState.connectionReconnecting, false);
    },
  );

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
      const wPort = {
        sent: [],
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(m) {
          this.sent.push(m);
        },
      };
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
      const p1 = {
        sent: [],
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(m) {
          this.sent.push(m);
        },
      };
      const p2 = {
        sent: [],
        onmessage: null,
        onmessageerror: null,
        start() {},
        close() {},
        postMessage(m) {
          this.sent.push(m);
        },
      };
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

  // 3) Bug 1 + Bug 2 + Bug 3(路径 A/B) + Bug 4 + Bug 6 及后续回归联合联调（真实加载完整 connection-state + connection + lifecycle + page-lifecycle）
  const streamCalls = [];
  const fakeStream = {
    readyState: 1,
    hasContinuousCursor: true,
    noteNetworkChange(opts) {
      streamCalls.push(opts);
      if (opts?.online === false && opts?.immediate) this.readyState = 0;
    },
    close() {},
  };
  let apiMode = "ok"; // "ok" | "fail" | "manual-pending"
  let resolvePendingApi = null;
  let apiCount = 0;

  await withConnectionHarness(
    {
      deviceId: "dev-r4",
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
      connState.setStream(fakeStream);
      pageLifecycle.installPageLifecycle();

      // (3a) Bug 1 [P0]: 断网宽限尾段（t=4200ms）恢复在线且新 WS 仍在握手（readyState=0），
      //      跨过原 t=4500ms 倒计时时绝不执行旧离线 onExpire 反杀新 WS 或打入硬离线
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      fakeStream.readyState = 0; // 模拟 1.2s 后旧 WS 拆断
      await clock.advance(4200);
      assert.equal(coreState.getConnected(), true);
      streamCalls.length = 0;
      navigator.onLine = true;
      // 新 WS 仍在握手（readyState=0），HTTP 探测正常返回
      for (const cb of winListeners.get("online")) cb();
      await clock.flushMicrotasks();
      await clock.advance(500); // 跨过原 t=4500ms 截止点（t=4700ms）
      assert.equal(coreState.getConnected(), true, "宽限尾段恢复在线后，原 4500ms 旧离线倒计时绝不能把正在握手的新连接反杀为硬离线");
      assert.equal(
        streamCalls.some(c => c.online === false && c.immediate),
        false,
        "恢复在线后绝不得再执行旧离线 immediate 拆流",
      );
      assert.equal(
        streamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
      );

      // (3b) Bug 2 [P1]: 硬离线恢复遇首探 HTTP 失败，probeConnectionRecovery 必须在 catch 中补调 resume-open 启动内层退避重连
      connection.setConnection(false);
      fakeStream.readyState = 0;
      streamCalls.length = 0;
      apiMode = "fail";
      await assert.rejects(lifecycle.probeConnectionRecovery({ quiet: false, preserveGrace: false, reason: "route-change" }));
      assert.equal(
        streamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
        "硬离线首次 HTTP 探测失败后必须补调 resume-open 启动内层 500ms 退避重连，绝不干等 15s",
      );

      // (3c) Bug 3 路径 A [P1]: 原生 5G 联网（priority=3）后 80ms 滞后旧 Wi-Fi window.offline 到达，
      //      1500ms 保护窗内绝不取消原生 250ms 探测，也不抹除 isNetworkOnline()=true
      apiMode = "ok";
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = true;
      apiCount = 0;
      streamCalls.length = 0;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(80);
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      assert.equal(connState.isNetworkOnline(), true, "原生保护窗内滞后 window.offline 绝不能抹除原生 5G 在线权威");
      assert.equal(connState.connectionOfflinePending, false, "滞后 window.offline 不得挂起离线待确认态");
      await clock.advance(200); // t=280ms 跨过 250ms 原生探测点
      assert.ok(apiCount >= 1, "原生 250ms 探测定时器绝不能被滞后 window.offline 取消");

      // (3d) Bug 3 路径 B [P1]: 在途旧 HTTP 响应在原生宣告断网后迟到返回，syncConnectionState 直接丢弃且绝不反杀原生断网态或清空宽限
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(true);
      fakeStream.readyState = 1;
      connection.beginConnectionGrace({ reason: "offline", graceMs: 4500, onExpire: () => connection.setConnection(false) });
      connState.setConnectionOfflinePending(true);
      apiMode = "manual-pending";
      const inFlightSync = connection.syncConnectionState(fakeStream, { recoveryProbe: true, preserveGrace: true });
      await clock.flushMicrotasks();
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      assert.equal(connState.isNetworkOnline(), false);
      const offlineGen = connState.networkAuthority.generation;
      resolvePendingApi(); // 断网前发出的旧 HTTP 响应迟到返回
      const syncApplied = await inFlightSync;
      assert.equal(syncApplied, false, "断网前发出的旧 HTTP 迟到响应必须被 syncConnectionState 直接丢弃");
      assert.equal(connState.isNetworkOnline(), false, "断网前发出的陈旧 HTTP 响应绝不得反杀原生断网态");
      assert.equal(connState.connectionReconnecting, true, "旧 HTTP 迟到响应绝不得清空刚建立的断网宽限态");
      assert.equal(connState.networkAuthority.generation, offlineGen, "陈旧 HTTP 响应不得递增 generation 吞掉待执行的原生离线回调");

      // (3d-2) 收尾 Bug 1 路径 A: 普通浏览器 window.offline 后旧 HTTP 迟到返回同样被丢弃，不写入粘滞 overrideOnline=true
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      fakeStream.readyState = 1;
      apiMode = "manual-pending";
      const browserInFlight = connection.syncConnectionState(fakeStream, { recoveryProbe: false });
      await clock.flushMicrotasks();
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      resolvePendingApi();
      assert.equal(await browserInFlight, false, "window.offline 后迟到的旧 HTTP 必须直接丢弃");
      assert.equal(connState.isNetworkOnline(), false, "不得因断网前旧 HTTP 写入粘滞 overrideOnline=true");
      assert.equal(connState.connectionReconnecting, true, "必须保留 window.offline 建立的 4.5s 断网宽限");

      // (3d-3) 收尾 Bug 2: 正常 navigator.onLine=true 下 Android 原生切 5G，保护窗到期后退后台断网回前台必须识别离线进入 4.5s 宽限（绝不脑裂）
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = true;
      apiMode = "ok";
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      assert.equal(connState.networkAuthority.overrideOnline, null, "navigator.onLine=true 无滞后时不得写入粘滞 overrideOnline");
      await clock.advance(2000); // 跨过 1500ms 保护窗
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      navigator.onLine = false;
      await clock.advance(2000);
      document.hidden = false;
      for (const cb of docListeners.get("visibilitychange")) cb();
      assert.equal(connState.isNetworkOnline(), false, "无滞后正常切 5G 后退后台断网回前台必须准确识别离线");
      assert.equal(coreState.getConnected(), true, "首次后台断网回前台应进入 4.5s 软重连宽限而非瞬间硬离线");
      assert.equal(connState.connectionReconnecting, true);

      // (3d-4) 收尾 Bug 3: 断网宽限尾段 [4250ms, 4500ms] 收到原生 5G 恢复，同步撤销旧离线 onExpire，跨过 4500ms 绝不反杀硬离线
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 0;
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      await clock.advance(4350); // 距 4500ms 到期仅剩 150ms
      streamCalls.length = 0;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(200); // 跨过原 t=4500ms（到达 t=4550ms，尚在 250ms 防抖前）
      assert.equal(coreState.getConnected(), true, "宽限尾段收到原生 5G 恢复必须同步延长宽限并撤销旧离线 onExpire，绝不提前反杀硬离线");
      assert.equal(
        streamCalls.some(c => c.online === false && c.immediate),
        false,
      );

      // (3e) Bug 4 [P1]: 5G 在线（原生 overrideOnline=true + 滞后 navigator.onLine=false）退后台 2 秒未切网再回前台，
      //      不得抹除权威在线而当场拆毁健康 WS
      apiMode = "ok";
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(300);
      streamCalls.length = 0;
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      await clock.advance(2000);
      document.hidden = false;
      for (const cb of docListeners.get("visibilitychange")) cb();
      await clock.flushMicrotasks();
      assert.equal(connState.isNetworkOnline(), true, "退后台不得无条件清除原生在线权威态");
      assert.equal(
        streamCalls.some(c => c.online === false && c.immediate),
        false,
        "网络未变切回前台绝不得当场拆毁健康 5G 连接",
      );
      assert.equal(coreState.getConnected(), true);

      // (3f) Bug 6 [P2]: startConnectionPoll 15s 轮询在滞后 navigator.onLine=false 下恢复在线后，
      //      必须校准 noteHttpNetworkReachable，随后切会话调用 syncConnectionForActiveBackend 绝不掉回硬离线
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(false);
      fakeStream.readyState = 1;
      lifecycle.startConnectionPoll("dev-r4");
      await clock.advance(15000);
      assert.equal(coreState.getConnected(), true, "15s 轮询证实服务与流在线后应恢复在线");
      assert.equal(connState.isNetworkOnline(), true, "15s 轮询恢复在线必须同步校准网络事实源");
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), true, "轮询恢复在线后切会话绝不得因滞后 navigator.onLine=false 掉回硬离线");
      lifecycle.stopConnectionPoll();

      //     (6b) Bug 2: 断网后触发的新 readConnectionSession/startConnectionPoll 绝不复用断网前在途 sessionRequest 冒领新代次
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      fakeStream.readyState = 1;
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
      const oldSync = connection.syncConnectionState(fakeStream, { recoveryProbe: false });
      await clock.flushMicrotasks();
      assert.equal(pollCalls, 1);
      // T+100ms 断网（generation 0 -> 1）
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      // T+200ms 15s 轮询或新的 syncConnectionState 发起：绝不复用断网前在途 sessionRequest
      lifecycle.startConnectionPoll("dev-r4");
      await clock.advance(15000);
      assert.ok(pollCalls >= 2, "断网后的轮询必须发起独立请求，绝不得复用断网前旧 generation 的 sessionRequest");
      resolveOldInFlight();
      assert.equal(await oldSync, false, "断网前发出的旧请求迟到返回必须被丢弃");
      assert.equal(connState.isNetworkOnline(), false, "绝不得冒领新代次写入粘滞 overrideOnline=true");
      lifecycle.stopConnectionPoll();

      //     (6c) Bug 3: 原生 1500ms 保护窗内滞后反向 window.offline/online 翻转 navigator.onLine 时同步补写 overrideOnline，
      //          跨过 1500ms 保护窗后不反转脑裂，且后续 navigator.onLine 追平仍自动卸载
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = true;
      setApi(async () => ({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true }));
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      await clock.advance(400);
      // 保护窗内旧 Wi-Fi 滞后 window.offline 将 navigator.onLine 翻为 false
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      await clock.advance(1500); // 跨过 1500ms 原生保护窗
      assert.equal(connState.isNetworkOnline(), true, "保护窗内被拦截的滞后 window.offline 必须同步补写 overrideOnline=true，到期绝不脑裂翻为 false");
      connection.syncConnectionForActiveBackend();
      assert.equal(coreState.getConnected(), true, "跨过 1500ms 后切会话不得误掉回硬离线");
      // 一旦 WebView navigator.onLine 追平回 true，isNetworkOnline() 立刻自动卸载 overrideOnline
      navigator.onLine = true;
      assert.equal(connState.isNetworkOnline(), true);
      assert.equal(connState.networkAuthority.overrideOnline, null, "navigator.onLine 追平后必须自动卸载 overrideOnline");

      //     对称：原生断网（navOnline=false）后 400ms 滞后 window.online 翻 navOnline=true，跨过 1500ms 仍稳定为 false
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      await clock.advance(400);
      navigator.onLine = true;
      for (const cb of winListeners.get("online")) cb();
      await clock.advance(1500);
      assert.equal(connState.isNetworkOnline(), false, "原生断网保护窗内被拦截的滞后 window.online 必须补写 overrideOnline=false，到期绝不翻回假在线");

      // (7) 签收门禁最后 3 项边界回归：
      //     (7a) 纯离线/飞行模式下手动点击顶部“连接中断”失败，绝不提前调 noteNetworkChange 写脏 explicitOnlineOverride 或触发 resume-open
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      connection.setConnection(false);
      fakeStream.readyState = 0;
      streamCalls.length = 0;
      setApi(async () => {
        throw new TypeError("airplane mode offline");
      });
      await assert.rejects(lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }));
      assert.equal(streamCalls.length, 0, "离线态手动点击重连失败前/后绝不得向底层发 noteNetworkChange 写脏 explicitOnlineOverride");
      // 若离线滞后但网络实已通，手动点击 HTTP 成功后再经 resume-open 拉起建连
      setApi(async () => ({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true }));
      assert.equal(await lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }), true);
      assert.equal(
        streamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
        "离线滞后下手动探测 HTTP 成功后必须经 resume-open 拉起 WS",
      );

      //     (7b) readConnectionSession 代次变更放弃复用旧 sessionRequest 时必须同步 abort 旧 controller（杜绝孤儿 probe）
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      fakeStream.readyState = 1;
      const capturedSignals = [];
      setApi(async (_path, _body, _method, signal) => {
        capturedSignals.push(signal);
        return new Promise((_res, rej) => {
          signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        });
      });
      const req0 = connection.readConnectionSession(undefined, null).catch(() => "aborted-0");
      await clock.flushMicrotasks();
      assert.equal(capturedSignals.length, 1);
      assert.equal(capturedSignals[0].aborted, false);
      // 断网升代次后发起新 readConnectionSession：旧 req0 必须同步 abort，绝不沦为孤儿占用 connectionProbes
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      const req1 = connection.readConnectionSession(undefined, null).catch(() => "aborted-1");
      await clock.flushMicrotasks();
      assert.equal(capturedSignals[0].aborted, true, "代次变更覆写 sessionRequest 前必须同步 abort 旧请求防止孤儿 probe 污染");
      connState.cancelConnectionProbe();
      await Promise.all([req0, req1]);

      //     (7c) 保护窗内 navigator.onLine 追平（含事件追平与静默追平后退后台）必须立即清零 overrideOnline，防退后台切网双向脑裂
      //     路径 A：原生 5G(navOnline=false -> overrideOnline=true) -> 600ms 追平 window.online(navOnline=true) -> 800ms 退后台断网 -> 2500ms 回前台判 false
      connState.clearNetworkAuthority();
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "cellular", connected: true, changed: true, reason: "route-change" } });
      }
      assert.equal(connState.networkAuthority.overrideOnline, true);
      await clock.advance(600);
      navigator.onLine = true;
      for (const cb of winListeners.get("online")) cb();
      assert.equal(connState.networkAuthority.overrideOnline, null, "保护窗内 window.online 追平后必须立即清零 overrideOnline");
      await clock.advance(200);
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      navigator.onLine = false;
      await clock.advance(1700);
      document.hidden = false;
      assert.equal(connState.isNetworkOnline(), false, "追平后退后台断网再回前台必须准确判定离线，绝不残留假在线");

      //     路径 B：原生断网(navOnline=true -> overrideOnline=false) -> 300ms 静默追平(navOnline=false) -> 500ms 退后台联网 -> 2500ms 回前台判 true
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      assert.equal(connState.networkAuthority.overrideOnline, false);
      await clock.advance(300);
      navigator.onLine = false; // 静默追平无事件
      await clock.advance(200);
      document.hidden = true;
      for (const cb of docListeners.get("visibilitychange")) cb();
      assert.equal(connState.networkAuthority.overrideOnline, null, "切后台前静默追平也必须清零 overrideOnline");
      navigator.onLine = true;
      await clock.advance(2000);
      document.hidden = false;
      assert.equal(connState.isNetworkOnline(), true, "追平后退后台恢复联网再回前台必须准确判定在线，绝不残留假离线");

      // (8) 终审签收 2 项 P1 回归：
      //     (8a) 离线 1.2s 防抖期内 stream.readyState===OPEN 时手点顶部指示器，探测前不碰底层流
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      streamCalls.length = 0;
      setApi(async () => {
        throw new TypeError("offline during debounce");
      });
      await assert.rejects(lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }));
      assert.equal(streamCalls.length, 0, "离线 1.2s 防抖期 stream=OPEN 时手点重连不得提前调 noteNetworkChange 撤销防抖或写脏 explicitOnlineOverride");

      //     (8b) 正常切 5G 或离线 4.5s 宽限期内，在途 syncConnectionState / startConnectionPoll 被跨 networkGeneration 的
      //          readConnectionSession 同步 abort() 时必须静默退役，不打硬离线、不抛错、不击穿 4.5s 宽限、不误报 poll 失败
      connState.clearNetworkAuthority();
      navigator.onLine = true;
      connection.setConnection(true);
      fakeStream.readyState = 1;
      const abortedSignals = [];
      setApi(async (_p, _b, _m, signal) => {
        abortedSignals.push(signal);
        return new Promise((_res, rej) => {
          signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
        });
      });
      const syncInFlight = connection.syncConnectionState(fakeStream, { preserveGrace: false });
      await clock.flushMicrotasks();
      // T=50ms 离线建立 4.5s 宽限（generation 递增）
      navigator.onLine = false;
      for (const cb of winListeners.get("offline")) cb();
      assert.equal(connState.connectionReconnecting, true);
      // T=110ms 新代次 readConnectionSession 触发同步 abort 旧请求
      const newerRead = connection.readConnectionSession(undefined, null).catch(() => "aborted");
      await clock.flushMicrotasks();
      assert.equal(abortedSignals[0].aborted, true);
      const oldResult = await syncInFlight; // 必须静默 resolve false，绝不 reject 弹红错也不调用 setConnection(false)
      assert.equal(oldResult, false, "跨 networkGeneration 被主动中止的旧 syncConnectionState 必须静默返回 false");
      assert.equal(coreState.getConnected(), true, "跨代次主动中止旧请求绝不得击穿 4.5s 软重连宽限或将正常切网打入硬离线");
      assert.equal(connState.connectionReconnecting, true);
      connState.cancelConnectionProbe();
      await newerRead;

      // (9) 最终 2 项精准 P1 回归：
      //     (9a) 1.2s 离线防抖期内 stream.readyState===OPEN 时手点顶栏重连 HTTP 成功，必须通知底层发 route-change 撤防抖并 ping 验活，
      //          且在 Android 原生离线保护窗内手动实测 200 OK 必须解除滞后 nativeHoldOnline=false
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 1;
      navigator.onLine = false;
      for (const cb of winListeners.get("elves-network-changed")) {
        cb({ detail: { transport: "none", connected: false, changed: true, reason: "offline" } });
      }
      await clock.advance(300); // 仍在 1500ms 原生离线保护窗与 1.2s 底层防抖期内，readyState===1
      streamCalls.length = 0;
      setApi(async () => ({ device: { id: "dev-r4", createdAtMs: 1 }, serviceConnected: true }));
      assert.equal(await lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true }), true);
      assert.equal(connState.isNetworkOnline(), true, "当前代次手动实测 HTTP 200 OK 必须解除过时的原生离线保护窗");
      assert.equal(
        streamCalls.some(c => c.reason === "route-change" && c.online === true),
        true,
        "防抖期内 readyState===OPEN 手点重连成功后必须补发 route-change 撤防抖并触发 2.5s ping 验活",
      );

      //     (9b) route-change 后 200ms window.online 合并复用探测遇真实 DNS TypeError（非 abort 且仍在线）绝不能被跨 generation 静默吞错
      connState.clearNetworkAuthority();
      connection.setConnection(true);
      fakeStream.readyState = 0;
      navigator.onLine = true;
      connection.beginConnectionGrace({ reason: "route-change", graceMs: 6000 });
      streamCalls.length = 0;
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
      await clock.advance(200); // <400ms 合并窗内触发 window.online 递增 generation
      for (const cb of winListeners.get("online")) cb();
      rejectDnsError();
      await assert.rejects(mergedProbe, TypeError, "同在线态合并复用探测遇真实 DNS TypeError 必须正常抛错，绝不得被跨 generation 静默吞错");
      assert.equal(
        streamCalls.some(c => c.reason === "resume-open" && c.online === true),
        true,
        "真实 DNS 失败抛错后 probeConnectionRecovery catch 必须补调 resume-open",
      );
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
});

test("page-lifecycle.js 与 Android 原生层接入统一网络切换感知、去重与无自旋并发约束", async () => {
  // 1) 真实加载 page-lifecycle.js：验证 navigator.connection change 与 window elves-network-changed 事件监听与触发
  await withConnectionHarness({ loadPageLifecycle: true }, async h => {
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
    h.pageLifecycle.installPageLifecycle();
    assert.ok(connListeners.get("change")?.size >= 1, "page-lifecycle.js 须监听 navigator.connection change 事件");
    assert.ok(h.winListeners.get("elves-network-changed")?.size >= 1, "page-lifecycle.js 须监听 window elves-network-changed 事件");

    // 触发网络类型切换与原生 elves-network-changed 事件均能驱动连接探测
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
  });

  // 2) 真实加载 lifecycle.js：验证快速恢复探活按 [800, 1600, 2600] ms 步进，且滞留 >= 400ms 的同 scope 探测可被 route-change 替换
  await withConnectionHarness({ loadLifecycle: true }, async h => {
    const probeTimes = [];
    const pendingResolvers = [];
    let holdRequests = false;
    h.setApi(async path => {
      if (path === "/api/session") {
        probeTimes.push(h.clock.now);
        if (holdRequests) {
          return new Promise(resolve => pendingResolvers.push(resolve));
        }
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
  await withConnectionHarness({ loadLifecycle: true }, async h => {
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
    await h.clock.advance(250); // 累计 450ms >= 400ms
    const pReplaced = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "route-change" });
    await h.clock.flushMicrotasks();
    assert.notEqual(pReplaced, p1, "滞留 >=400ms 的过期探测须被 route-change 替换");
    await h.clock.advance(700); // 累计 1150ms >= 1000ms，退役旧在途 /api/session 并发起新探测
    const pReplacedFresh = h.lifecycle.probeConnectionRecovery({ quiet: true, reason: "route-change" });
    await h.clock.flushMicrotasks();
    assert.notEqual(pReplacedFresh, pReplaced);
    assert.equal(probeTimes.length, 2, "超过 1000ms 滞留后替换过期探测须发起新的 /api/session 请求");
    while (pendingResolvers.length) {
      pendingResolvers.shift()({ device: { id: "dev-1", createdAtMs: 1 }, serviceConnected: true });
    }
    await Promise.allSettled([p1, pReplaced, pReplacedFresh]);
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

test("SharedWorker 僵死时不被周期性 noteNetworkChange(resume-open) 饿死降级，且后台隐藏仅顺延暂停时长", async () => {
  // 1) 启动握手僵死：期间反复调用 noteNetworkChange({ reason: "resume-open", online: true }) 必须补发 subscribe，
  // 且绝不重置 startedAt / graceUntil，必须在 10s WORKER_START_TIMEOUT 触发 fallback。
  await withEventsClientHarness({}, async h1 => {
    const s1 = h1.client.createRemoteEventStream();
    await h1.clock.advance(4000);
    s1.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(h1.sent.filter(m => m.type === "subscribe").length, 2, "未 ready 时 resume-open 应补发幂等 subscribe");
    await h1.clock.advance(4000);
    s1.noteNetworkChange({ reason: "resume-open", online: true });
    assert.equal(s1.transport, "shared-worker", "8s 未满 10s 启动超时前不应提前降级");
    await h1.clock.advance(2500);
    assert.equal(h1.fallbacks, 1, "累计 10s 未收到 ready 即使中途不断触发 resume-open 也必须自动降级直连");
    assert.equal(s1.transport, "fallback");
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
    const stream = h.channels.createChannelEventStream();
    let errors = 0;
    stream.onerror = () => {
      errors++;
    };

    await h.clock.flushMicrotasks();
    const ws1 = h.sockets[0];
    // 模拟建连耗时 3400ms 的高延迟线路
    await h.clock.advance(3400);
    ws1.open();
    ws1.emitJson({
      method: "remote/streamReady",
      channelEpoch: "epoch-high-rtt",
      cursor: 5,
      reset: false,
      events: [],
      pingSupported: true,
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
    ws2.emitJson({
      method: "remote/streamReady",
      channelEpoch: "epoch-high-rtt",
      cursor: 5,
      reset: false,
      events: [],
      pingSupported: true,
    });
    h.channels.setRemoteChannelMeasurements([{ origin: "https://mobile.shares.zrok.io", status: "ready", milliseconds: 120 }]);
    stream.noteNetworkChange({ reason: "route-change", online: true });
    await h.clock.advance(2500);
    assert.equal(ws2.closed, true, "线路恢复低延迟后必须立刻回落到 2.5s 快速切死链");
    stream.close();
  });
});

test("probeConnectionRecovery 复用同网新鲜在途 /api/session 不重复取消，跨代次/滞留仍替换并错峰刷新目录", async () => {
  const pendingApiCalls = [];
  const catalogRefreshCalls = [];

  await withConnectionHarness(
    {
      deviceId: "dev-reuse",
      loadLifecycle: true,
      onCatalogRefresh: opts => catalogRefreshCalls.push(opts || {}),
      api: (reqPath, _body, _method, signal) => {
        assert.equal(reqPath, "/api/session");
        let resolve, reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const entry = { aborted: false, resolve, reject };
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

      // 1) 同网络代次下刚发出 300ms 的在途 /api/session，被 probeConnectionRecovery 重叠触发时直接复用不 abort 不重发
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

      // 2) 在途 /api/session 已滞留 >= 1000ms 时，probeConnectionRecovery 必须 abort 旧请求并重发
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

      // 3) 真实跨网络代次（networkAuthority.generation 变更）即使 <300ms 也必须 abort 旧网请求重发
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
});

test("WS 活跃期 /api/session 降频至 45s、单通道 /api/channels 降频至 5m 且同会话 relatedThreads 不自取消", async () => {
  // 1) WS 活跃期 /api/session 降频至 45s；WS 超过 30s 无帧或断开后立即恢复 15s 兜底
  let sessionPollCount = 0;
  await withConnectionHarness(
    {
      deviceId: "dev-poll",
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

      // 15s / 30s 时 WS 均在近期收到心跳，应跳过 HTTP /api/session
      await clock.advance(15000);
      fakeStream.lastActivityAt = clock.now;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 0, "WS 持续活跃时 15s/30s 应跳过背景 /api/session 轮询");
      // 45s 达到降频阈值，应触发一次 /api/session
      fakeStream.lastActivityAt = clock.now;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 1, "达到 45s 后必须执行一次 /api/session 校准");
      // 若 WS 断开，15s 后必须立即恢复轮询
      fakeStream.readyState = 0;
      await clock.advance(15000);
      assert.equal(sessionPollCount, 2, "WS 断开后必须立即恢复 15s /api/session 轮询");
      lifecycle.stopConnectionPoll();
    },
  );

  // 2) 单通道稳态下 /api/channels 从 60s 降频至 5 分钟（300s）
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

  // 3) session-menu.js：同会话重复 updateContext 与能力位收敛不得取消在途 relatedThreads，切其他会话仍立即取消
  const makeMiniEl = tag => ({
    tagName: String(tag || "div").toUpperCase(),
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    isConnected: true,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    removeAttribute() {},
    hasAttribute: () => false,
    addEventListener() {},
    removeEventListener() {},
    append() {},
    prepend() {},
    replaceChildren() {},
    remove() {},
    closest: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  });
  const received = [];
  let activeThread = "thread-1";
  let sideEnabled = false;
  const miniDoc = {
    body: makeMiniEl("body"),
    createElement: makeMiniEl,
    addEventListener() {},
    removeEventListener() {},
    hidden: false,
  };
  const miniWin = {
    innerWidth: 400,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  await withHarnessMocks(
    {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "ui/icons.js": { icon: () => makeMiniEl("span") },
      "format.js": { ...realFormat, formatDurationMs: () => "0s" },
      "session-status.js": {
        normalizeSessionStatus: () => null,
        sessionStatusPresentation: () => ({ state: "idle", label: "" }),
      },
      "background-tasks.js": {
        backgroundTaskCount: () => null,
        normalizeBackgroundTasks: () => [],
        updateSessionMenuAria: () => {},
      },
    },
    async loader => {
      const { mountSessionMenu } = await loader.importModule("session-menu.js");
      const menuApi = mountSessionMenu({
        trigger: makeMiniEl("button"),
        getContext: () => ({
          deviceId: "dev",
          cacheScope: "scope",
          threadId: activeThread,
          connected: true,
          subagentsEnabled: true,
          sideThreadsEnabled: sideEnabled,
          relatedScope: "dev:1",
        }),
        load: (tid, signal) =>
          new Promise(() => {
            received.push({ tid, signal });
          }),
        openChanges() {},
        openFiles() {},
        openBrowser() {},
      });
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(received.length, 1);
      // 同 owner 再次 updateContext 不得自杀
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(received[0].signal.aborted, false, "同一会话重复 updateContext 绝不得取消自身在途 relatedThreads");
      assert.equal(received.length, 1);
      // 同 threadId 能力位收敛（sideThreadsEnabled false -> true）应无缝过户复用，不取消不重发
      sideEnabled = true;
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(received[0].signal.aborted, false, "同一 threadId 能力位收敛必须过户复用在途请求");
      assert.equal(received.length, 1);
      // 切换到不同 threadId 必须立即取消旧会话请求
      activeThread = "thread-2";
      menuApi.updateContext();
      await Promise.resolve();
      assert.equal(received[0].signal.aborted, true, "切换到其他主会话仍必须立即取消旧会话在途请求");
      assert.equal(received.length, 2);
      menuApi.dispose();
    },
    {
      globals: {
        document: miniDoc,
        window: miniWin,
        matchMedia: miniWin.matchMedia,
        requestAnimationFrame: fn => {
          fn();
          return 1;
        },
        cancelAnimationFrame: () => {},
      },
    },
  );

  // 4) Android MainActivity 翻滚防抖逻辑约束
  assert.match(mainActivitySource, /NETWORK_FLAP_WINDOW_MS = 5000L/);
  assert.match(mainActivitySource, /private long networkDispatchDelayMs\(long nowElapsedMs\)/);
  assert.match(mainActivitySource, /mainHandler\.postDelayed\(task, delayMs\)/);
});

test("右上角连接指示器静默探测：11ms 在线点击探测保持 11ms 不切换状态显示，后台探测完成后更新，硬断连显示短描述“连接中断”", async () => {
  let pendingResolve = null;
  let apiCalls = 0;

  await withConnectionHarness(
    {
      deviceId: "dev-silent",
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
      assert.equal(indicator.classes.has("online"), true);

      // 手动触发探测：后台已发出 /api/session，但界面稳稳保持 "11ms" 和 online 绿态，绝不切换为 "正在探测…" 或 "连接中…"
      const probePromise = lifecycle.probeConnectionRecovery({ reason: "manual", replacePending: true });
      await clock.flushMicrotasks();
      assert.equal(apiCalls, 1, "后台必须照常发起 /api/session 探测");
      assert.equal(indicator.textContent, "11ms", "静默探测期间必须保持 11ms 显示不变");
      assert.equal(indicator.classes.has("online"), true, "静默探测期间必须保持在线绿态");

      // 24ms 后探测返回：无缝刷新为最新延迟 24ms
      await clock.advance(24);
      pendingResolve({ device: { id: "dev-silent", createdAtMs: 1 }, serviceConnected: true });
      assert.equal(await probePromise, true);
      assert.equal(indicator.textContent, "24ms");

      // 硬断连显示短描述 "连接中断"，静默探测期间仍保持 "连接中断"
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
});
