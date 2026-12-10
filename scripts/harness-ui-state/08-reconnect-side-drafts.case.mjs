import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";
import {
  channels,
  currentModelCatalogCacheVersion,
  deferred,
  jsonResponse,
  mountSingleSourceMainPane,
  nodeVm,
  sessionMenuSource,
  sessionTools,
  sourceSection,
  storage,
  vm,
} from "./shared-core.mjs";
import {
  cachedControlsHarness,
  queueReloadHarness,
  sharedOrdinaryDraftHarness,
  sideCreationNavigationHarness,
  threadDisplayCacheHarness,
} from "./shared-harnesses.mjs";

function connectionRecoveryHarness() {
  const { context, threadReads, historyReads, notices } = queueReloadHarness();
  const probes = [], sidebarReads = [], frames = [], receiptChecks = [], writes = [], intervals = new Map();
  const listeners = new Map(), pendingWrite = new AbortController(), connectionIndicator = {};
  const question = {
    id: "existing-question", method: "item/tool/requestUserInput",
    params: { questions: [{ id: "existing-field", question: "断线期间已生成的问题" }] },
  };
  const snapshot = (overrides = {}) => ({
    device: { id: "device-a", createdAtMs: 1 }, serviceConnected: true, ...overrides,
  });
  const makeStream = () => ({ readyState: 1, transport: "shared", close() { this.readyState = 2; } });
  let routeReady = false, intervalId = 0;
  const readThread = context.api, node = context.$;
  Object.assign(context, {
    DOMException, EventSource: { OPEN: 1, CLOSED: 2 },
    session: snapshot(), thread: { id: "main", title: "原会话", requests: [], queuedMessages: [] },
    connected: false, stream: makeStream(), streamRetry: null, streamBackoff: 1000,
    refreshRequest: null,
    creating: false, historyInitialized: true, transcriptChecking: false, historyError: "",
    threadReadFailed: false, latestHistoryReadFailed: false,
    selectionController: null, historyRequest: null, sideThreadExpired: () => false,
    isMissingThreadError: () => false,
    nativeConnectionVersion: 0, connectionCycleVersion: 0, connectionPollVersion: 0,
    connectionPollPending: null, recoveryErrorSilenceDepth: 0, connectionRecoveryRequest: null,
    renderConnectionIndicator() {},
    navigator: { onLine: true }, initialAuthenticationRequired: false, connecting: null,
    pending: { id: "original-write", state: "unknown", controller: pendingWrite },
    scheduledReloads: [], reloadScheduledMessages: async id => { context.scheduledReloads.push(id); },
    drafts: new Map([["main", "保留普通草稿"]]),
    questionDrafts: new Map([["existing-question", "保留未提交回答"]]),
    window: { addEventListener: (name, callback) => listeners.set(name, callback) },
    $: selector => selector === "#connection-state" ? connectionIndicator : node(selector),
    setConnection: value => { context.connected = value; },
    readConnectionSession: async (_signal, _observation, options) => {
      const probe = { ...deferred(), options }; probes.push(probe);
      const latest = await probe.promise;
      routeReady = true;
      return latest;
    },
    api: async (...args) => {
      assert.equal(routeReady, true, "线路尚未探测恢复时不得提前消耗当前线程读取");
      return readThread(...args);
    },
    loadSidebar: async (_payload, options) => {
      sidebarReads.push(options);
      assert.equal(routeReady, true, "线路尚未探测恢复时不得提前读取侧栏");
    },
    renderApprovals: () => frames.push((context.thread?.requests || []).map(request => request.id)),
    reconnectChangedAuthorization: async () => { receiptChecks.push("authorization-changed"); },
    resolvePending: async () => { receiptChecks.push("original-receipt"); },
    mutate: async (...args) => { writes.push(args); assert.fail("恢复连接不得自动重新派发写操作"); },
    recoverQuestionReceipts: async () => {},
    refreshCachedCatalogs() {}, ensureStream() {}, stopCatalogRefresh() {}, showConnectionRecovery() {},
    syncGoalLiveTimer() {}, scheduleRelatedOperationCheck() {}, scheduleRelatedSessionCheck() {}, drainPendingNotificationOpen() {},
    clearPendingFeedbackTimer() {},
    syncActivityTimer() {}, stopActivityTimer() {}, stopGoalLiveTimer() {}, finishQueueDrag() {},
    closeContextUsageTip() {}, rememberDraft() {}, rememberTranscript() {}, rememberReadingPosition() {},
    stopRelatedSessionTimers() {}, sessionMenu: null, sessionTools: null, cancelConnectionProbe() {}, syncHistoryButtons() {},
    sidebarRequest: null, sidebarTimer: null, historyController: null,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {},
    createRemoteEventStream: makeStream, sharedEventsAvailable: () => true,
    loadModels: async () => {}, refreshSkillCatalog: async () => {},
    connect: { poll: null },
    setInterval(callback, delay) {
      assert.equal(delay, 15000, "沿用既有连接轮询周期");
      const id = ++intervalId; intervals.set(id, callback); return id;
    },
    clearInterval(id) { intervals.delete(id); },
  });
  context.document.addEventListener = (name, callback) => listeners.set(name, callback);
  vm.runInContext([
    sourceSection("function connectionE", "let sessionR"),
    sourceSection("async function syncConnectionState(", "function setConnection("),
    sourceSection("function withRecoveryErrorSilence(", "async function refreshAll("),
    sourceSection("async function refreshAl", "function rec"),
    sourceSection("function openStream(", "function stopConnectionPoll("),
    (sourceSection("function stopCon", "function ret") + "\n" + sourceSection("function selectedThreadR")),
    (sourceSection("function retireF", "async functi") + "\n" + sourceSection("function recordR")),
    sourceSection("let promptFocusSnapshot", "function resumePage"),
    sourceSection("function resumePage(", "function ret"),
    (sourceSection("function probeCo") + "\n" + sourceSection("function retryCo", "function ins")),
    `${sourceSection("function receive(event) {", "  const params = { ...event.params || {} };")}\n}`,
    sourceSection('  $("#connection-state").onclick =', "  const toolsTrigger ="),
    sourceSection('window.addEventListener("online",', 'document.addEventListener("visibilitychange", () => {\n    if (document.hidden) {\n      stopCatalogRefresh();'),
    sourceSection('document.addEventListener("visibilitychange", () => {\n    if (document.hidden) {\n      stopCatalogRefresh();',
      'window.addEventListener("popstate",'),
  ].join("\n"), context);
  const recover = source => {
    if (source === "open") { context.openStream(); return context.stream.onopen(); }
    if (source === "resync" || source === "reconnected")
      return context.receive({ method: `remote/${source}`, params: { serviceConnected: true } });
    if (source === "resume") { context.pageLeaving = true; return context.resumePage(); }
    if (source === "online") return listeners.get("online")();
    assert.equal(source, "manual");
    return connectionIndicator.onclick();
  };
  const completeRead = index => threadReads[index].resolve({
    thread: { id: "main", title: "原会话", cwd: "", requests: [question], queuedMessages: [] },
  });
  return {
    context, probes, sidebarReads, frames, receiptChecks, writes, threadReads, historyReads, notices,
    pendingWrite, question, snapshot, recover, completeRead, listeners,
    poll: () => {
      const callback = intervals.get(context.connect.poll);
      assert.equal(typeof callback, "function");
      return callback();
    },
  };
}


function transportRecoveryHarness() {
  const h = connectionRecoveryHarness(), context = h.context;
  const calls = [], sockets = [], pending = [], catalogReads = [], refreshes = [], timers = new Map();
  const listeners = new Map([...h.listeners].map(([name, callback]) => [name, new Set([callback])]));
  let now = 1000, sequence = 0, networkReady = false, sessionReply = null;
  const node = () => ({
    textContent: "", children: [], disabled: false, attributes: new Map(), classes: new Map(),
    setAttribute(key, value) { this.attributes.set(key, value); },
    replaceChildren(...children) { this.children = children; },
    classList: { toggle() {} },
  });
  const indicator = node();
  indicator.onclick = context.refreshConnectionFromIndicator;
  const timer = (callback, delay, interval = false) => {
    timers.set(++sequence, { callback, at: now + delay, delay, interval });
    return sequence;
  };
  const json = value => jsonResponse(value);
  Object.assign(context, {
    URL, Headers, Response, TextEncoder, queueMicrotask,
    Date: class extends Date { static now() { return now; } },
    performance: { now: () => now },
    location: new URL("http://recovery.example:39399/"),
    setTimeout: (callback, delay) => timer(callback, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => timer(callback, delay, true),
    clearInterval: id => timers.delete(id),
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
    },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback); },
    isAndroidContainer: () => false, getAndroidAppInfo: async () => ({}),
    diagnosticLocation: () => ({}), newDiagnosticRequestId: () => `test-${++sequence}`,
    recordDiagnostic() {}, traceDiagnosticRequest: () => ({ response() {}, finish() {} }),
    beginPwaForegroundWork: () => () => {}, requireAuthentication() { assert.fail("网络恢复不能清除授权"); },
    threadDeletionLocked: () => false, threadDeleted: () => false,
    recoveryStore: { observe: async () => ({}) }, sessionRecoveryReads: new WeakMap(),
    sessionRequest: null, connectionRtt: null, connectionLatencyVersion: 0, connectionLatencyFloor: 0,
    channelRtts: new Map(), connectionRttDescription: "点击探测连接并刷新会话",
    $: selector => selector === "#connection-state" ? indicator : null,
    refreshAll: async () => { refreshes.push("read"); },
    loadSidebar: async () => {},
    loadModels: async () => { catalogReads.push("models"); },
    refreshSkillCatalog: async () => { catalogReads.push("skills"); },
    fetch(url, options) {
      const path = new URL(url).pathname;
      calls.push({ path, time: now, method: options.method });
      assert.equal(options.method, "GET", "恢复探测不能发送写请求");
      if (networkReady) {
        if (path === "/api/session") return sessionReply ? sessionReply.promise : Promise.resolve(json(h.snapshot()));
        return Promise.resolve(json({
          ok: true, schemaVersion: 1, deviceId: "device-a",
          serverId: "12345678-1234-1234-1234-123456789abc", token: "a".repeat(64),
          expiresAtMs: now + 3600000, origins: [context.location.origin],
        }));
      }
      const result = deferred(); pending.push({ path, ...result });
      options.signal?.addEventListener("abort", () => result.reject(options.signal.reason), { once: true });
      return result.promise;
    },
    WebSocket: class {
      constructor() { sockets.push({ socket: this, time: now }); }
      addEventListener() {}
      close() {}
    },
  });
  context.window = context;
  context.document.createElement = node;
  context.document.addEventListener = () => {};
  context.document.removeEventListener = () => {};
  vm.runInContext(channels.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
  vm.runInContext([
    sourceSection("function threadActionReadOnly(", "function threadReadOnlyMessage("),
    (sourceSection("async function api(") + (sourceSection("function readCon", "async function r") + "\n" + sourceSection("function cancelConnectionProbe", "function cur"))),
    sourceSection("function currentChan", "let stream ="),
  ].join("\n"), context);
  context.createRemoteEventStream = () => context.createChannelEventStream();
  context.sharedEventsAvailable = () => false;
  context.ensureStream = () => {};
  const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };
  const advance = async target => {
    for (;;) {
      const next = [...timers].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, item] = next;
      now = item.at; timers.delete(id);
      if (item.interval) timers.set(id, { ...item, at: now + item.delay });
      item.callback(); await flush();
    }
    now = target; await flush();
  };
  const establishCooldown = async () => {
    context.openStream(); await flush();
    const probe = context.readConnectionSession().catch(error => error);
    await flush();
    await advance(11000);
    const discovery = context.api("/api/channels").catch(error => error);
    await flush();
    await advance(16000); await probe;
    await advance(17000);
    pending.find(item => item.path === "/api/channels").reject(new TypeError("network unavailable"));
    await discovery; await flush();
    assert.equal(sockets.length, 1);
    networkReady = true;
  };
  return { ...h, context, indicator, calls, sockets, catalogReads, refreshes, flush, advance, establishCooldown,
    fire: name => { for (const callback of [...listeners.get(name) || []]) callback({ isTrusted: true }); },
    setNetworkReady: () => { networkReady = true; },
    holdSession: () => (sessionReply = deferred()),
    json,
    dispose: () => { context.stream?.close(); context.stopConnectionPoll(); context.clearRemoteChannels(); timers.clear(); },
  };
}


for (const source of ["online", "manual"])
  test(`${source}通过真实HTTP和事件线路绕过30秒网络退避，成功前仍禁止普通请求`, async () => {
    const h = transportRecoveryHarness(), pending = h.context.pending;
    try {
      await h.establishCooldown();
      const before = h.calls.length, reply = h.holdSession();
      if (source === "online") h.fire("online");
      else void h.indicator.onclick();
      await h.flush();
      assert.equal(h.calls.length, before + 1);
      assert.equal(h.calls.at(-1).path, "/api/session");
      assert.equal(h.calls.at(-1).time, 17000, "不能等到47000毫秒的旧退避截止时间");
      assert.equal(h.indicator.textContent, "连接中断", "静默探测期间应保持当前状态显示，不切换为正在探测…");
      assert.equal(h.indicator.disabled, true);
      assert.equal(h.indicator.attributes.get("aria-busy"), "true");
      assert.equal(h.catalogReads.length, 0);
      await assert.rejects(h.context.requestRemote("/api/read/thread", { method: "POST" }, r => r.json()),
        error => error.notSubmitted === true);
      const duplicate = h.indicator.onclick();
      h.fire("online"); await h.flush();
      assert.equal(h.calls.length, before + 1, "点击与在线事件合并为一次探测");
      reply.resolve(h.json(h.snapshot())); await duplicate; await h.flush();
      assert.equal(h.sockets.length, 2, "探测成功后事件通道立即重新握手");
      assert.equal(h.sockets[1].time, 17000);
      assert.equal(h.indicator.disabled, false);
      assert.equal(h.context.pending, pending);
      assert.equal(h.pendingWrite.signal.aborted, false);
      assert.equal(h.context.drafts.get("main"), "保留普通草稿");
      assert.equal(h.writes.length, 0);
    } finally { h.dispose(); }
  });


for (const [status, headers] of [[429, {}], [429, { "Retry-After": "60" }], [503, { "Retry-After": "60" }]])
  test(`手动探测保留HTTP ${status}及${headers["Retry-After"] || "默认"}限流等待`, async () => {
    const h = transportRecoveryHarness();
    try {
      h.context.fetch = async () => {
        h.calls.push("limited");
        return jsonResponse({ message: "limited" }, status, headers);
      };
      await assert.rejects(h.context.raceRemoteRead("/api/session", { method: "GET" }, response => {
        if (!response.ok) throw new Error("limited");
        return response.json();
      }, () => {}));
      await h.indicator.onclick();
      assert.equal(h.calls.length, 1, "手动点击不能越过服务端限流");
      assert.match(h.notices.at(-1), /服务暂时限制请求/);
      assert.equal(h.indicator.disabled, false);
    } finally { h.dispose(); }
  });


test("显式点击在浏览器offline标记尚未更新时仍执行只读探测", async () => {
  const h = transportRecoveryHarness();
  try {
    await h.establishCooldown();
    h.context.navigator.onLine = false;
    const before = h.calls.length, reply = h.holdSession(), probe = h.indicator.onclick();
    await h.flush();
    assert.equal(h.calls.length, before + 1);
    assert.equal(h.calls.at(-1).path, "/api/session");
    assert.equal(h.indicator.disabled, true);
    reply.reject(new TypeError("network unavailable"));
    await probe;
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.writes.length, 0);
  } finally { h.dispose(); }
});


test("手动探测失败会释放按钮，下次点击仍能越过网络退避，迟到页面结果不弹提示", async () => {
  const h = transportRecoveryHarness();
  try {
    await h.establishCooldown();
    const first = h.holdSession(), failed = h.indicator.onclick();
    await h.flush();
    first.reject(new TypeError("network unavailable")); await failed;
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.notices.length, 1);
    const count = h.calls.length, second = h.holdSession(), recovered = h.indicator.onclick();
    await h.flush();
    assert.equal(h.calls.length, count + 1);
    h.context.pageLeaving = true;
    second.reject(new TypeError("late failure")); await recovered;
    assert.equal(h.notices.length, 1, "已离开页面不得弹出旧请求错误");
    assert.equal(h.context.pending.id, "original-write");
    assert.equal(h.pendingWrite.signal.aborted, false);
  } finally { h.dispose(); }
});


for (const phase of ["connecting", "retrying", "open"])
  test(`成功探测处理${phase}事件通道，只重新建立过时握手或解除旧退避`, async () => {
    const h = transportRecoveryHarness();
    try {
      h.context.openStream(); await h.flush();
      const original = h.sockets[0].socket;
      if (phase === "retrying") original.onerror();
      if (phase === "open") {
        // 本例只验证传输层与手动探测，避免初次 onopen 同时派发独立会话读取。
        h.context.stream.onopen = () => {};
        original.onopen();
      }
      h.setNetworkReady();
      await h.indicator.onclick(); await h.flush();
      assert.equal(h.sockets.length, phase === "open" ? 1 : 2);
      assert.ok(h.sockets.every(entry => entry.time === 1000), "成功探测后不得等待旧重试或握手超时");
      if (phase === "retrying") {
        h.sockets.at(-1).socket.onopen(); await h.flush();
        await h.advance(2000);
        assert.equal(h.sockets.length, 2, "已恢复的连接不能被外层旧重试计时器再次关闭");
      }
      assert.equal(h.writes.length, 0);
    } finally { h.dispose(); }
  });


test("手动恢复退役旧onopen探测，旧取消错误不覆盖新连接或弹出提示", async () => {
  const h = transportRecoveryHarness();
  try {
    h.context.openStream(); await h.flush();
    h.sockets[0].socket.onopen(); await h.flush();
    assert.equal(h.calls.filter(call => call.path === "/api/session").length, 1);
    h.setNetworkReady();
    await h.indicator.onclick(); await h.flush();
    assert.equal(h.calls.filter(call => call.path === "/api/session").length, 2);
    assert.equal(h.context.connected, true);
    assert.deepEqual(h.notices, []);
    assert.equal(h.indicator.disabled, false);
  } finally { h.dispose(); }
});


test("HTTP探测成功但WebSocket构造失败时保留新退避，不递归重连", async () => {
  const h = transportRecoveryHarness();
  let attempts = 0;
  try {
    h.context.WebSocket = class { constructor() { attempts++; throw new Error("socket unavailable"); } };
    h.context.openStream(); await h.flush();
    assert.equal(attempts, 1);
    h.setNetworkReady();
    await h.indicator.onclick(); await h.flush();
    assert.equal(attempts, 2);
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.context.connected, false);
  } finally { h.dispose(); }
});


test("准备导航但仍停留原页面时，beforeunload 不关闭实时连接或连接轮询", () => {
  const h = connectionRecoveryHarness(), original = h.context.stream;
  h.context.connected = true;
  h.context.startConnectionPoll("device-a");
  const poll = h.context.connect.poll;
  h.listeners.get("beforeunload")();
  assert.equal(h.context.pageLeaving, false, "准备导航不等于原文档已经离开");
  assert.equal(h.context.stream, original);
  assert.equal(original.readyState, 1);
  assert.equal(h.context.connect.poll, poll);
  assert.equal(h.pendingWrite.signal.aborted, false);
});


test("发送状态诊断区分未读完整、回执和压缩锁定，只在状态变化时记录计数", () => {
  const events = [], receipt = { id: "original-write" };
  const context = {
    editingMessage: null, editingQueuedMessage: null, editing: false, scheduling: false,
    deleting: false, busy: false, stopping: false, compacting: false,
    compactionSendReason: "", compaction: { state: "idle" },
    session: { device: { id: "device-a" } }, connected: true, pageLeaving: false,
    stream: { readyState: 1 }, threadReadOnly: () => false,
    unsupportedImages: false, unsupportedProjectless: false, goalReason: "", sessionTypeEnabled: true,
    composerAttachmentsLoading: () => false, action: "send", pending: null,
    prompt: "不应进入日志的私人正文", hasAttachments: false, creating: false,
    selectedId: "main", thread: null, send: {}, composerDiagnosticState: "",
    privateInputScope: () => "device-a",
    composerAttachmentSnapshot: () => [],
    recordRuntimeDiagnostic: (name, fields) => events.push({ name, fields }),
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  const update = vm.runInContext(`() => {
    const id = selectedId, t = thread, editingMsg = editingMessage, editingQueued = editingQueuedMessage;
    const busySending = busy, busyStopping = stopping, permissionsBtn = null, sendController = { isFastWriting: () => false };
    const backend = typeof isClaude === "function" && isClaude() ? "claude" : "codex";
    const claudeNativeQ = false, fixedThread = false, readOnly = threadReadOnly(), closed = false;
    const attachments = { isLoading: composerAttachmentsLoading, snapshot: composerAttachmentSnapshot };
    const hasPendingReceipt = !!pending, effectivePrompt = prompt, sendBtn = send;
    const capabilities = { recordDiagnostics: true }, getOwnerScope = privateInputScope;
    ${sourceSection("  const blockedBy =", "    prompt.disabled =")}
  }`, context);
  update();
  assert.equal(context.send.disabled, true);
  assert.equal(events.at(-1).fields.blockedBy, "thread-not-loaded");
  context.thread = { id: "main" };
  update();
  assert.equal(context.send.disabled, false);
  assert.equal(events.at(-1).fields.blockedBy, "ready");
  context.prompt += "继续编辑";
  update();
  assert.equal(events.length, 2, "普通输入不得逐键刷日志");
  context.pending = receipt;
  update();
  assert.equal(context.send.disabled, true);
  assert.equal(events.at(-1).fields.blockedBy, "pending-receipt");
  assert.equal(context.pending, receipt, "记录诊断不能解除未知回执锁");
  context.pending = null;
  context.compacting = true; context.compaction = { state: "unknown" };
  context.compactionSendReason = "等待原压缩回执";
  update();
  assert.equal(context.send.disabled, true);
  assert.equal(events.at(-1).fields.blockedBy, "compaction-unknown");
  context.compaction = { state: "running", nativeConfirmed: true };
  context.compactionSendReason = "";
  update();
  assert.equal(context.send.disabled, false, "已确认压缩且可排队时不能因诊断改动禁用发送");
  assert.equal(events.at(-1).fields.blockedBy, "ready");
  context.isClaude = () => true;
  context.active = false; context.modelsLoadedAt = 0;
  context.currentThreadDisplay = () => context.thread;
  update();
  assert.equal(events.at(-1).fields.blockedBy, "claude-models");
  context.thread.model = "history-model";
  update();
  assert.equal(context.send.disabled, false, "历史已知当前模型时，完整目录尚未加载也可续发");
  assert.equal(JSON.stringify(events).includes("私人正文"), false);
  assert.ok(events.every(({ fields }) => Number.isInteger(fields.draftChars) && fields.attachmentCount === 0));
});


for (const source of ["visibility", "cancelled-navigation", "pagehide-visible", "pagehide-pageshow"])
  test(`${source}通过实际生命周期事件恢复读取，保留草稿与未知回执`, async () => {
    const h = connectionRecoveryHarness(), pending = h.context.pending;
    h.context.connected = true;
    h.context.startConnectionPoll("device-a");
    if (source === "cancelled-navigation") h.listeners.get("beforeunload")();
    if (source.startsWith("pagehide")) h.listeners.get("pagehide")();
    h.context.document.hidden = true;
    h.listeners.get("visibilitychange")();
    h.context.document.hidden = false;
    if (source === "pagehide-pageshow") h.listeners.get("pageshow")();
    else h.listeners.get("visibilitychange")();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.pageLeaving, false);
    assert.equal(h.probes.length, 1, "恢复后必须实际发起连接读取，不能只恢复界面可见性");
    h.probes[0].resolve(h.snapshot());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.threadReads.length, 1);
    assert.equal(h.historyReads.length, 1);
    h.completeRead(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.context.pending, pending);
    assert.equal(h.pendingWrite.signal.aborted, false);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
  });


for (const source of ["open", "resync", "reconnected", "resume", "online", "manual"])
  test(`${source}恢复先完成连接探测，再自动读出原问题，未决写和草稿保持`, async () => {
    const h = connectionRecoveryHarness(), pending = h.context.pending;
    const recovery = h.recover(source);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.probes.length, 1);
    assert.equal(h.threadReads.length, 0, "探测尚未完成时不得先派发当前会话读取");
    assert.equal(h.historyReads.length, 0, "探测尚未完成时不得先消耗历史刷新机会");
    assert.equal(h.sidebarReads.length, 0);
    assert.equal(h.context.refreshRequest, null);
    assert.deepEqual(h.context.thread.requests, []);
    h.probes[0].resolve(h.snapshot());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.connected, true);
    assert.equal(h.threadReads.length, 1);
    assert.equal(h.historyReads.length, 1);
    h.completeRead(0);
    await recovery;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.frames.some(ids => ids.includes(h.question.id)), true);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.pending.state, "unknown");
    assert.equal(h.pendingWrite.signal.aborted, false);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
    assert.equal(h.notices.length, 0);
  });


for (const [label, invalidate, latest] of [
  ["旧事件流", context => { context.stream = { readyState: 1 }; }],
  ["旧原生连接代次", context => { ++context.nativeConnectionVersion; }],
  ["旧连接周期", context => { ++context.connectionCycleVersion; }],
  ["旧轮询代次", context => { ++context.connectionPollVersion; }],
  ["已离开页面", context => { context.pageLeaving = true; }],
  ["设备授权已更换", context => { context.session = { device: { id: "device-b", createdAtMs: 1 } }; }],
  ["同设备授权范围已更换", () => {}, { device: { id: "device-a", createdAtMs: 2 } }],
])
  test(`${label}的探测结果不得派生当前会话或历史读取`, async () => {
    const h = connectionRecoveryHarness(), pending = h.context.pending;
    h.context.connected = true;
    h.recover("online");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.probes.length, 1);
    invalidate(h.context);
    h.probes[0].resolve(h.snapshot(latest));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.threadReads.length, 0);
    assert.equal(h.historyReads.length, 0);
    assert.equal(h.sidebarReads.length, 0);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.writes.length, 0);
  });


for (const [label, source, prepare, latest] of [
  ["WS仍在连接时手动刷新", "manual", context => { context.stream.readyState = 0; }, {}],
  ["原生尚未就绪时open核对原回执", "open", () => {}, { serviceConnected: false }],
])
  test(`${label}只要session探测已应用就允许补读原问题`, async () => {
    const h = connectionRecoveryHarness(), pending = h.context.pending;
    prepare(h.context);
    const recovery = h.recover(source);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.probes.length, 1);
    assert.equal(h.threadReads.length, 0);
    assert.equal(h.historyReads.length, 0);
    h.probes[0].resolve(h.snapshot(latest));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.connected, false);
    assert.equal(h.threadReads.length, 1, "已应用session结果后不得额外用WS或原生状态封锁读取");
    assert.equal(h.historyReads.length, 1);
    if (source === "open")
      assert.deepEqual(h.receiptChecks, ["original-receipt"], "原回执核对不等待原生ready或全文读取完成");
    h.completeRead(0);
    await recovery;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
  });


test("open探测被冷却拒绝后，既有轮询恢复连接会补出原问题，连续在线轮询不重复读全文", async () => {
  const h = connectionRecoveryHarness(), pending = h.context.pending;
  const opened = h.recover("open");
  await new Promise(resolve => setImmediate(resolve));
  const unavailable = Object.assign(new Error("所有线路仍在冷却"), { notSubmitted: true });
  h.probes[0].reject(unavailable);
  await opened;
  assert.equal(h.context.connected, false);
  assert.equal(h.threadReads.length, 0);
  assert.equal(h.historyReads.length, 0);
  assert.equal(h.sidebarReads.length, 0);
  h.context.startConnectionPoll("device-a");
  const restored = h.poll();
  assert.equal(h.probes.length, 2);
  h.probes[1].resolve(h.snapshot());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.connected, true);
  assert.equal(h.threadReads.length, 1);
  assert.equal(h.historyReads.length, 1);
  h.completeRead(0);
  await restored;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.thread.requests[0].id, h.question.id);
  assert.equal(h.frames.some(ids => ids.includes(h.question.id)), true);
  for (let index = 2; index < 4; index++) {
    const online = h.poll();
    assert.equal(h.probes.length, index + 1);
    h.probes[index].resolve(h.snapshot());
    await online;
  }
  assert.equal(h.threadReads.length, 1, "持续在线的轮询只更新连接与侧栏，不重复读取全文");
  assert.equal(h.historyReads.length, 1);
  assert.equal(h.context.pending, pending);
  assert.equal(h.context.pending.state, "unknown");
  assert.equal(h.pendingWrite.signal.aborted, false);
  assert.equal(h.context.drafts.get("main"), "保留普通草稿");
  assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
  assert.equal(h.writes.length, 0);
});


test("连接一直在线但只恢复旧消息、会话设置缺失时，既有轮询自动补读并保留草稿", async () => {
  const h = connectionRecoveryHarness();
  h.context.connected = true;
  h.context.thread = null;
  h.context.transcriptChecking = true;
  h.context.startConnectionPoll("device-a");
  const poll = h.poll();
  h.probes[0].resolve(h.snapshot());
  await poll;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.threadReads.length, 1, "连接成功不能掩盖当前会话设置仍未取得");
  assert.equal(h.historyReads.length, 1);
  h.completeRead(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.thread.id, "main");
  assert.equal(h.context.drafts.get("main"), "保留普通草稿");
  assert.equal(h.writes.length, 0);
});


test("恢复补读失败后下次在线探测重试读取，成功后停止补读而不重发消息", async () => {
  const h = connectionRecoveryHarness(), pending = h.context.pending;
  h.context.connected = true;
  h.context.startConnectionPoll("device-a");
  h.recover("online");
  await new Promise(resolve => setImmediate(resolve));
  h.probes[0].resolve(h.snapshot());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.threadReads.length, 1);
  h.threadReads[0].reject(Object.assign(new Error("暂时无法读取会话设置"), { code: 503 }));
  await new Promise(resolve => setImmediate(resolve));
  const retry = h.poll();
  h.probes[1].resolve(h.snapshot());
  await retry;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.threadReads.length, 2, "首次恢复失败后不能永远只刷新连接和侧栏");
  h.completeRead(1);
  await new Promise(resolve => setImmediate(resolve));
  const settled = h.poll();
  h.probes[2].resolve(h.snapshot());
  await settled;
  assert.equal(h.threadReads.length, 2, "成功后不增加持续全文轮询");
  assert.equal(h.context.pending, pending);
  assert.equal(h.pendingWrite.signal.aborted, false);
  assert.equal(h.writes.length, 0);
});


test("再次点击当前会话也提交已读，不能被同会话快速返回路径跳过", async () => {
  const h = sideCreationNavigationHarness(), reads = [];
  h.context.markVisibleThreadRead = async (...args) => reads.push(args);
  h.context.thread = { id: "main", title: "M", status: { type: "idle" }, hasUnreadTurn: true };
  await h.context.selectThread("main");
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], "main");
  assert.equal(reads[0][1].opened, true);
});


test("PC 打开侧边会话交给右侧标签，不切换主会话、不改主草稿和历史", async () => {
  const h = sideCreationNavigationHarness(), opened = [];
  const beforeHistory = JSON.stringify(h.historyEntries), beforeDraft = h.prompt.value;
  h.context.sessionTools = { openSideThread: item => { opened.push(item); return true; } };
  let ready = false;
  await h.context.openRelatedThread({ id: "side-one", title: "侧边一" }, "side", "main",
    { onViewReady: () => { ready = true; } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, "side-one");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.context.relatedSessionView, null);
  assert.equal(h.prompt.value, beforeDraft);
  assert.equal(JSON.stringify(h.historyEntries), beforeHistory);
  assert.equal(ready, true);
});


test("侧边关联读取不完整时保留持久标签，完整列表才确认已移除", () => {
  const h = sideCreationNavigationHarness(), c = h.context, retired = [];
  const scope = c.privateInputScope(c.session);
  c.retireNativeSideThreads = ids => { retired.push(...ids); };
  c.relatedThreadViews.set("saved", { scope, threadId: "saved", kind: "side",
    parentThreadId: "main", ephemeral: false });
  c.relatedThreadViews.set("temporary", { scope, threadId: "temporary", kind: "side",
    parentThreadId: "main", ephemeral: true });
  vm.runInContext(sourceSection("function adoptRelatedMenu(", "async function retireNativeSideThreads("), c);
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [], sideThreadsComplete: false });
  assert.deepEqual(retired, ["temporary"]);
  retired.length = 0;
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [], sideThreadsComplete: true });
  assert.ok(retired.includes("saved"));
});


test("关联列表和名称事件同步侧边标签标题，不依赖当前选中的会话", () => {
  const h = sideCreationNavigationHarness(), c = h.context, titles = [];
  c.sessionTools = { updateThreadTitle: (...values) => titles.push(values) };
  c.discardPersistentThreadDisplay = () => {};
  c.retireNativeSideThreads = async () => {};
  vm.runInContext(sourceSection("function adoptRelatedMenu(", "async function retireNativeSideThreads("), c);
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [
    { id: "side-a", title: "列表中的新名称", ephemeral: true }
  ] });
  assert.deepEqual(titles, [["side-a", "列表中的新名称", "related"]]);
  c.applySidebarThreadTitle = () => false;
  c.document.getElementById = () => null;
  c.sessionMenu.invalidate ||= () => false;
  mountSingleSourceMainPane(c, { loadHistory: true, loadEvents: true });
  c.receive({ method: "thread/name/updated", params: { threadId: "side-a", name: "命名事件的新名称" } });
  assert.deepEqual(titles.at(-1), ["side-a", "命名事件的新名称"]);
  assert.equal(c.selectedId, "main");
  c.selectedId = "side-a"; c.thread = { id: "side-a", viewKind: "side", title: "旧名称" };
  c.receive({ method: "thread/name/updated", params: { threadId: "side-a", name: "当前侧边新名称" } });
  assert.equal(c.thread.title, "当前侧边新名称");
  assert.deepEqual(titles.at(-1), ["side-a", "当前侧边新名称"], "名称变化立即同步已打开标签，不依赖运行状态变化");
});


test("临时侧边关闭回执确认后清理对应标签，未确认关闭时保留", async () => {
  const h = sideCreationNavigationHarness(), c = h.context, closed = [];
  c.sessionTools = { closeThread: (...values) => closed.push(values) };
  c.sessionMenu.removeThread = () => {};
  c.transcriptCache = { remove() {} }; c.threadDisplays = new Map();
  c.threadDisplayKey = id => id; c.discardPersistentThreadDisplay = () => {};
  c.syncSideThreadUnread = () => {};
  vm.runInContext(sourceSection("async function retireNativeSideThreads(", "async function openRelatedThread("), c);
  const record = { id: "close-temporary", action: "closeSideThread", parentThreadId: "main",
    threadId: "temporary-side", scope: c.privateInputScope(c.session) };
  c.relatedThreadOperations.set(c.relatedOperationKey(record), record);
  c.selectedId = "other";
  await assert.rejects(c.finishRelatedOperation(record, { ok: true, threadId: record.threadId,
    parentThreadId: "main", closed: false }), /回执内容无效/);
  assert.equal(closed.length, 0);
  await c.finishRelatedOperation(record, { ok: true, threadId: record.threadId,
    parentThreadId: "main", closed: true, ephemeral: true });
  assert.deepEqual(closed, [["temporary-side", "side", null]]);
  assert.equal(c.selectedId, "other");
});


test("确认关闭侧边会话时关闭同文档标签，手机整页查看中则返回主会话", async () => {
  const h = sideCreationNavigationHarness(), c = h.context, closed = [];
  let returned = 0;
  c.selectedId = "main";
  c.sessionTools = { closeThread: (...args) => closed.push(args) };
  c.sessionMenu.removeThread = () => {};
  c.transcriptCache = { remove() {} }; c.threadDisplays = new Map();
  c.threadDisplayKey = id => id; c.discardPersistentThreadDisplay = () => {};
  c.syncSideThreadUnread = () => {}; c.updateComposer = () => {};
  c.returnToParentSession = async () => returned++;
  vm.runInContext(sourceSection("async function retireNativeSideThreads(", "async function openRelatedThread("), c);
  await c.retireNativeSideThreads(["temporary-side"]);
  assert.deepEqual(closed, [["temporary-side", "side", null]], "同文档侧边标签同步卸载");
  assert.equal(returned, 0, "主会话视图不变");
  // 手机整页查看该侧边时返回父会话
  c.selectedId = "temporary-side";
  c.relatedSessionView = { threadId: c.selectedId, kind: "side", parentThreadId: "main",
    ephemeral: true, scope: c.privateInputScope(c.session) };
  c.thread = { id: c.selectedId, viewKind: "side" };
  await c.retireNativeSideThreads(["temporary-side"]);
  assert.equal(c.thread.sideThreadClosed, true);
  assert.equal(returned, 1);
});


test("菜单失败快照保留上次持久侧边行，临时侧边不由旧快照复活", () => {
  const entry = { snapshot: { data: { sideThreads: [
    { id: "saved", ephemeral: false }, { id: "temporary", ephemeral: true }
  ] } }, context: { owner: "main" } };
  const c = vm.createContext({
    menuSignature: JSON.stringify, owns: () => false, save() {},
  });
  vm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function applySnapshot("),
    sessionMenuSource.indexOf("  function restore(")), c);
  c.applySnapshot(entry, { data: { sideThreadsComplete: false, sideThreads: [{ id: "new", ephemeral: false }] } });
  assert.deepEqual(Array.from(entry.snapshot.data.sideThreads, item => item.id), ["new", "saved"]);
  c.applySnapshot(entry, { data: { sideThreadsComplete: true, sideThreads: [] } });
  assert.equal(entry.snapshot.data.sideThreads.length, 0);
});


test("持久侧边关闭的迟到回执绑定原主会话，关闭隐藏标签不操作当前会话", async () => {
  const h = sideCreationNavigationHarness(), c = h.context, calls = [];
  const record = { id: "close-record", action: "closeSideThread", parentThreadId: "main",
    threadId: "saved-side", scope: c.privateInputScope(c.session) };
  c.relatedThreadOperations.set(c.relatedOperationKey(record), record);
  c.selectedId = "other";
  c.sessionTools = { closeThread: (...values) => calls.push(values) };
  await c.finishRelatedOperation(record, { ok: true, threadId: "saved-side", parentThreadId: "main",
    closed: true, ephemeral: false, historyRetained: true });
  assert.deepEqual(calls, [["saved-side", "side", "main"]]);
  assert.equal(c.selectedId, "other");
  const original = { value: { threadId: "main", deviceId: "device" } };
  const current = { value: { threadId: "other", deviceId: "device" } };
  const closed = [];
  const tools = vm.createContext({
    disposed: false, authorizationKey: "device", authorizationIdentity: value => value?.deviceId || "device",
    getContext: () => current.value, contexts: new Map([["main", original], ["other", current]]),
    currentContext: current, tabKey: value => value.threadId,
    closeTab: (key, focus, context) => closed.push({ key, focus, context }),
  });
  const start = sessionTools.indexOf("    closeThread("), end = sessionTools.indexOf("    close: ", start);
  vm.runInContext(`globalThis.tools = {${sessionTools.slice(start, end)}}`, tools);
  tools.tools.closeThread("saved-side", "side", "main");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].context, original);
  assert.equal(closed[0].focus, false);
  tools.authorizationKey = "old-device";
  tools.tools.closeThread("saved-side", "side", "main");
  assert.equal(closed.length, 1, "更换授权后不得应用旧关闭回执");
});


test("菜单及正文打开子智能体交给右侧只读标签，不切换主会话、草稿和历史", async () => {
  const h = sideCreationNavigationHarness(), opened = [];
  const beforeHistory = JSON.stringify(h.historyEntries), beforeDraft = h.prompt.value;
  h.context.sessionTools = {
    openSubagent: (item, options) => { opened.push({ item, options }); return true; },
    openSideThread: () => assert.fail("子智能体不能被当成可写侧边会话"),
  };
  let ready = false;
  await h.context.openRelatedThread({ id: "agent-one", name: "子智能体一", ephemeral: true }, "subagent", "main",
    { onViewReady: () => { ready = true; } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].item.id, "agent-one");
  assert.equal(opened[0].item.ephemeral, true);
  assert.equal(opened[0].options.reveal, true);
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.context.relatedSessionView, null);
  assert.equal(h.prompt.value, beforeDraft);
  assert.equal(JSON.stringify(h.historyEntries), beforeHistory);
  assert.equal(ready, true);
  h.context.subagentsEnabled = () => false;
  await h.context.openRelatedThread({ id: "agent-two" }, "subagent", "main");
  assert.equal(opened.length, 1, "能力关闭后不能打开子智能体标签");
});


test("新建侧边继承主会话尚未发送的模型和深度，创建后更改主会话不改原请求", async () => {
  const h = sideCreationNavigationHarness();
  h.context.thread.model = "parent-previous";
  h.context.thread.reasoningEffort = "low";
  h.context.currentModelId = () => "parent-selected";
  h.context.currentEffort = () => "xhigh";
  const operation = h.start();
  assert.equal(h.writes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.writes[0].payload)),
    { threadId: "main", model: "parent-selected", reasoningEffort: "xhigh" });
  h.context.currentModelId = () => "later-choice";
  await h.complete(operation);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].payload.model, "parent-selected");
});


test("侧边创建等待主会话权限保存，重复点击仅创建一次", async () => {
  const h = sideCreationNavigationHarness();
  let finish;
  h.context.permissionWrites.set("main", { scope: h.context.privateInputScope(h.context.session),
    completion: new Promise(resolve => { finish = resolve; }) });
  const first = h.start(), second = h.start();
  assert.equal(h.writes.length, 0);
  assert.equal(h.context.relatedThreadOperations.size, 0);
  finish(true);
  await h.settle();
  assert.equal(h.writes.length, 1);
  await h.complete(first);
  await second.promise;
});


test("等待主会话权限期间保存失败或切换会话，不创建侧边也不留待核对操作", async () => {
  for (const changedThread of [false, true]) {
    const h = sideCreationNavigationHarness();
    let finish;
    h.context.permissionWrites.set("main", { scope: h.context.privateInputScope(h.context.session),
      completion: new Promise(resolve => { finish = resolve; }) });
    const operation = h.start();
    if (changedThread) h.context.selectedId = "other";
    finish(changedThread);
    await operation.promise;
    assert.equal(h.writes.length, 0);
    assert.equal(h.context.relatedThreadOperations.size, 0);
    assert.equal(h.context.sideCreationView, null);
  }
});


test("PC 新建侧边直接显示右侧等待标签，成功沿用原回执且主会话始终可操作", async () => {
  const h = sideCreationNavigationHarness(), opened = [];
  let closed = 0;
  h.context.sessionTools = {
    openSideCreation: () => ({ update() {}, close: () => closed++ }),
    openSideThread: item => { opened.push(item); return true; },
  };
  const operation = h.start();
  assert.ok(operation.view.dock);
  assert.equal(h.workspace.inert, false);
  assert.equal(h.body.children.length, 0);
  assert.equal(h.historyEntries.length, 1);
  await h.context.runRelatedOperation("createSideThread");
  assert.equal(h.writes.length, 1, "同一待确认创建不能重复派发");
  h.prompt.value = "等待期间继续编辑的主会话草稿";
  await h.complete(operation);
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.prompt.value, "等待期间继续编辑的主会话草稿");
  assert.equal(h.historyEntries.length, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, "created-side");
  assert.equal(closed, 1);
  assert.equal(h.context.sideCreationView, null);
  assert.equal(operation.record.autoOpen, true);
});


test("PC 关闭新建等待标签后，迟到成功只登记侧边关系，不强行再打开", async () => {
  const h = sideCreationNavigationHarness(), opened = [];
  let dismiss;
  h.context.sessionTools = {
    openSideCreation: options => { dismiss = options.onClose; return { update() {}, close() {} }; },
    openSideThread: item => { opened.push(item); return true; },
  };
  const operation = h.start();
  dismiss();
  assert.equal(operation.record.autoOpen, false);
  assert.equal(h.context.sideCreationView, null);
  assert.equal(h.context.relatedThreadOperations.size, 1);
  await h.complete(operation);
  assert.equal(opened.length, 0);
  assert.equal(h.context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
});


test("PC 只隐藏等待面板时仍登记并接替创建结果，保留面板隐藏状态", async () => {
  const h = sideCreationNavigationHarness(), opened = [];
  h.context.sessionTools = {
    openSideCreation: () => ({ isVisible: () => false, update() {}, close() {} }),
    openSideThread: (item, options) => { opened.push({ item, options }); return true; },
  };
  const operation = h.start();
  await h.complete(operation);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].options.reveal, false);
  assert.equal(operation.record.autoOpen, true, "只隐藏面板不能取消原创建操作的接替");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.writes.length, 1);
});


test("新建侧边快捷键兼容 Ctrl+Alt+S 与 Cmd+Option+S，手机、只读与子智能体面板不触发", () => {
  const calls = [];
  let targetPane = null;
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    isAndroidContainer: () => false, matchMedia: () => ({ matches: true }),
    session: {}, creating: false, relatedSessionView: null, connected: true,
    selectedId: "main", thread: { id: "main" }, sideThreadsEnabled: () => true, threadReadOnly: () => false,
    document: { hidden: false, querySelector: () => null, documentElement: { dataset: {} } },
    sessionMenu: { canCreateSideThread: () => true },
    conversationPaneFromNode: () => targetPane,
    runRelatedOperation: async action => calls.push(action), notice() {},
  });
  nodeVm.runInContext(sourceSection("function createDesktopSideThread(", "function showSideCreation("), context);
  const key = changes => ({ key: "s", code: "KeyS", ctrlKey: true, altKey: true, metaKey: false,
    preventDefault() { this.defaultPrevented = true; }, ...changes });
  const windows = key();
  assert.equal(context.handleSideThreadShortcut(windows), true);
  assert.equal(windows.defaultPrevented, true);
  assert.equal(context.handleSideThreadShortcut(key({ ctrlKey: false, metaKey: true, key: "ß" })), true);
  for (const changes of [{ repeat: true }, { isComposing: true }, { shiftKey: true }, { altKey: false },
    { getModifierState: () => true }, { code: "KeyA", key: "a" }])
    assert.equal(context.handleSideThreadShortcut(key(changes)), false);
  context.matchMedia = () => ({ matches: false });
  assert.equal(context.handleSideThreadShortcut(key()), false);
  context.matchMedia = () => ({ matches: true });
  context.threadReadOnly = () => true;
  assert.equal(context.handleSideThreadShortcut(key()), false);
  context.threadReadOnly = () => false;
  context.sessionMenu.canCreateSideThread = () => false;
  assert.equal(context.handleSideThreadShortcut(key()), false);
  context.sessionMenu.canCreateSideThread = () => true;
  assert.equal(calls.length, 2);
  // 同文档可写侧边面板允许触发创建；只读子智能体面板不得获得创建写入能力
  targetPane = { mode: "subagent" };
  assert.equal(context.handleSideThreadShortcut(key()), false, "只读子智能体面板不响应新建侧边快捷键");
  targetPane = { mode: "side" };
  assert.equal(context.handleSideThreadShortcut(key()), true, "同文档可写侧边面板直接触发主会话创建");
  assert.equal(calls.length, 3);
});


test("隐藏的侧边标签即使请求打开确认也不标记已读，显示后沿用原确认流程", async () => {
  const calls = [], readNotified = [], synced = [];
  const document = { hidden: false, documentElement: { dataset: {} } };
  const pane = {
    threadId: "side-a",
    disposed: false, visible: false,
    state: { thread: { id: "side-a", hasUnreadTurn: true }, historyInitialized: true, historyError: "",
      transcriptChecking: false, followMessages: true, messageVersion: 1 },
    callbacks: { onThreadRead: id => readNotified.push(id) },
    syncTabState: force => synced.push(force),
    markThreadReadLocally: ({ threadId, expectedMessageVersion } = {}) => {
      if (pane.disposed || pane.threadId !== threadId || pane.state.thread?.id !== threadId) return false;
      if (expectedMessageVersion !== null && expectedMessageVersion !== pane.state.messageVersion) return false;
      const hadUnread = pane.state.thread.hasUnreadTurn === true;
      pane.state.thread = { ...pane.state.thread, hasUnreadTurn: false };
      pane.syncTabState(true);
      return hadUnread;
    },
  };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    document, selectedId: "main", thread: { id: "main" }, connected: true,
    historyInitialized: true, historyError: "", transcriptChecking: false, followMessages: true,
    threadActionReadOnly: () => false, threadDeletionLocked: () => false, threadDeleted: () => false,
    readMarkRequests: new Map(), recentPrioritySelectionSuppressions: new Set(), sidebarReadRefreshSuppressions: new Set(),
    session: { device: { id: "fixture-device" } }, messageVersion: 1, setTimeout() {},
    mutate: async (...args) => calls.push(args), sessionMenu: { markSideThreadRead() {} },
    markSidebarThreadReadLocally() {}, syncSideThreadUnread() {}, renderSidebar() {},
  });
  nodeVm.runInContext(sourceSection("async function markVisibleThreadRead("), context);
  await context.markVisibleThreadRead("side-a", { opened: true, pane });
  assert.equal(calls.length, 0);
  assert.equal(pane.state.thread.hasUnreadTurn, true);
  pane.visible = true;
  await context.markVisibleThreadRead("side-a", { pane });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "markRead");
  assert.equal(pane.state.thread.hasUnreadTurn, false);
  assert.deepEqual(readNotified, ["side-a"]);
  assert.deepEqual(synced, [true]);
});


test("页面可见性监听同步主页面与所有同文档侧边面板租约，手机侧边输入框延迟聚焦一次", async () => {
  const handlers = new Map(), focused = [], mainPresences = [], panePresences = [];
  const document = { hidden: false, documentElement: { dataset: {} }, querySelector: () => null,
    addEventListener: (name, fn) => handlers.set(name, fn) };
  const prompt = { isConnected: true, isContentEditable: true, disabled: false,
    closest: () => null, focus: options => focused.push(options.preventScroll) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    window: { addEventListener: (name, fn) => handlers.set(name, fn) },
    document,
    session: { readOnly: false }, privateInputScope: () => "scope", selectedId: "side-a", selectionVersion: 1,
    thread: { id: "side-a", viewKind: "side" }, creating: false, pageLeaving: false,
    $: () => prompt, threadReadOnly: () => context.session.readOnly,
    focusPromptEnd: () => false,
    syncSideThreadPresence: (leaving = false) => mainPresences.push(leaving),
    syncAllSidePanePresences: (leaving = false) => panePresences.push(leaving),
  });
  nodeVm.runInContext(sourceSection("function sideComposerEditor(", "let sidePresenceViewId"), context);
  context.installSidePanelMessageListener();
  // 页面可见性与 pagehide/pageshow 同步主页面与全部同文档侧边面板租约
  handlers.get("visibilitychange")();
  handlers.get("pagehide")();
  handlers.get("pageshow")();
  assert.deepEqual(mainPresences, [false, true, false]);
  assert.deepEqual(panePresences, [false, true, false]);
  // 手机整页侧边延迟聚焦：只读或过期不聚焦，中途交互取消聚焦，解锁后仅聚焦一次
  context.session.readOnly = true;
  context.requestSideComposerFocus("side-a");
  context.syncRequestedSideInput();
  assert.equal(focused.length, 0, "只读时不聚焦");
  context.session.readOnly = false;
  context.thread.sideThreadExpired = true;
  context.requestSideComposerFocus("side-a");
  context.syncRequestedSideInput();
  assert.equal(focused.length, 0, "已过期时不聚焦");
  context.thread.sideThreadExpired = false;
  context.requestSideComposerFocus("side-a");
  handlers.get("pointerdown")();
  context.syncRequestedSideInput();
  assert.equal(focused.length, 0, "异步等待期间的新输入意图取消旧聚焦");
  context.requestSideComposerFocus("side-a");
  prompt.disabled = true; context.syncRequestedSideInput();
  prompt.disabled = false; context.syncRequestedSideInput();
  context.syncRequestedSideInput();
  assert.deepEqual(focused, [true], "手机只在输入框可编辑后聚焦一次");
});


test("侧边查看租约只为可见页面与同文档可见面板续期，隐藏、切换与旧授权停止续租", () => {
  let now = 1000, idSeq = 0;
  const timers = new Map(), calls = [];
  const c = nodeVm.createContext({
    sidePresenceViewId: null, sidePresenceSequence: 0, sidePresenceRecord: null, sidePresenceTimer: null,
    SIDE_PRESENCE_INTERVAL: 30000, Date: { now: () => now }, Map, Math,
    session: { device: { id: "device" }, capabilities: { sideIdleRelease: true } },
    scope: "scope-a", privateInputScope: () => c.scope, randomId: () => `page-id-${++idSeq}`,
    selectedId: "side-a", thread: { id: "side-a", serviceSide: true }, connected: true,
    creating: false, pageLeaving: false,
    document: { hidden: false, documentElement: { dataset: {} } },
    api: async (path, payload) => { calls.push({ path, payload }); return { ok: true }; },
    clearTimeout: token => timers.delete(token),
    setTimeout: (callback, delay) => { const token = {}; timers.set(token, { callback, delay }); return token; },
  });
  nodeVm.runInContext(sourceSection("function syncSideThreadPresence("), c);
  // 1) 同文档多面板租约：隐藏面板不续租，可见后独立 viewId 续租并支持释放
  const sideThreadA = { id: "pane-side-1", serviceSide: true };
  c.syncPaneSidePresence("pane-1", { threadId: "pane-side-1", thread: sideThreadA, visible: false });
  assert.equal(calls.length, 0, "隐藏的同文档侧边面板不能延长查看租约");
  c.syncPaneSidePresence("pane-1", { threadId: "pane-side-1", thread: sideThreadA, visible: true });
  assert.equal(calls[0].payload.threadId, "pane-side-1");
  assert.equal(calls[0].payload.visible, true);
  c.releasePaneSidePresence("pane-1");
  assert.equal(calls[1].payload.visible, false);
  calls.length = 0;
  // 2) 主页面/手机整页侧边租约：可见续租、后台/切换/换授权/离页停止续租
  c.syncSideThreadPresence(); assert.equal(calls[0].payload.visible, true);
  c.syncSideThreadPresence(); assert.equal(calls.length, 1, "普通重绘不重复发送心跳");
  assert.equal([...timers.values()][0].delay, 30000);
  now += 30000; [...timers.values()][0].callback(); assert.equal(calls.length, 2);
  c.document.hidden = true; c.syncSideThreadPresence();
  assert.equal(calls.at(-1).payload.visible, false); assert.equal(timers.size, 0);
  c.document.hidden = false; c.syncSideThreadPresence();
  c.selectedId = "side-b"; c.thread = { id: "side-b", serviceSide: true }; c.syncSideThreadPresence();
  assert.equal(calls.at(-2).payload.threadId, "side-a"); assert.equal(calls.at(-2).payload.visible, false);
  assert.equal(calls.at(-1).payload.threadId, "side-b");
  const previous = calls.length; c.scope = "scope-b"; c.syncSideThreadPresence();
  assert.equal(calls.length, previous + 1, "新授权不能代替旧授权提交隐藏旧页面");
  assert.ok(calls.every((call, index) => call.path === "/api/read/sidePresence"
    && call.payload.sequence === index + 1));
  c.syncSideThreadPresence(true); assert.equal(calls.at(-1).payload.visible, false); assert.equal(timers.size, 0);
});


test("主会话和侧边的完整请求快照同步审批与异步问答，旧快照不恢复已处理请求", () => {
  const paneNotified = [], refreshes = [], states = new Map();
  const row = { id: "side-a", hasUnreadTurn: false, priority: { active: true, attentionState: "active" } };
  const other = { id: "other-main", hasUnreadTurn: false, priority: { active: false, attentionState: "idle" } };
  const context = nodeVm.createContext({
    creating: false, selectedId: row.id, connected: true, pageLeaving: false,
    document: { hidden: false, documentElement: { dataset: {} } }, followMessages: true,
    session: { device: { id: "device" } }, thread: { ...row, status: { type: "active" }, requests: [] },
    sidebar: { recent: [row, other], pinnedThreads: [{ ...row }], projects: [{ threads: [{ ...row }] }] },
    blockingRequestStates: states, approvalReplies: new Map(), questionVersion: 0, notifiedQuestions: null,
    renderSidebar: () => refreshes.push(true),
    renderApprovals: () => { context.renderSidebar(); },
    notifySidePanesApprovalChanged: id => paneNotified.push(id),
  });
  nodeVm.runInContext([
    sourceSection("function blockingRequestState(", "function approvalReplyKey("),
    sourceSection("function replaceAsyncQuestions(", "function setQuestionReceipt("),
    sourceSection("function replaceRequestSnapshot(", "async function submitBlockingRequest("),
    sourceSection("function sidebarAttentionState("),
  ].join("\n"), context);
  const snapshot = requestsRevision => ({ requestsEpoch: "native-epoch", requestsRevision });
  const approval = { id: "approve", method: "item/commandExecution/requestApproval" };
  const question = { id: "ask", method: "remote/requestUserInputAsync" };
  context.applyBlockingRequestsSnapshot(row.id, [approval, question], snapshot(1));
  assert.equal(context.thread.requests.length, 2);
  assert.equal(context.notifiedQuestions[0].id, question.id);
  assert.equal(context.sidebarAttentionState(row), "waiting");
  assert.equal(sessionStatusPresentation(context.thread).state, "approval");
  assert.equal(paneNotified.at(-1), row.id, "请求快照变化立即广播到同文档侧边面板");
  assert.equal(context.sidebarAttentionState(context.sidebar.pinnedThreads[0]), "waiting");
  assert.equal(context.sidebarAttentionState(context.sidebar.projects[0].threads[0]), "waiting");
  context.thread.hasUnreadTurn = false;
  assert.equal(sessionStatusPresentation(context.thread).state, "approval", "正文已读不能消除审批、问答提醒");
  context.applyBlockingRequestsSnapshot(row.id, [question], snapshot(2));
  assert.equal(sessionStatusPresentation(context.thread).state, "reply", "审批处理后自动露出仍未回答的提问");
  const late = { id: row.id, requests: [approval, question], ...snapshot(1) };
  context.mergeBlockingRequestsRead(row.id, late, 0);
  assert.deepEqual(Array.from(late.requests, request => request.id), [question.id]);
  context.thread.priority = { active: true, attentionState: "waiting" };
  context.applyBlockingRequestsSnapshot(row.id, [], snapshot(3));
  assert.equal(context.thread.requests.length, 0);
  assert.equal(context.notifiedQuestions.length, 0);
  assert.equal(context.sidebarAttentionState(row), "active");
  context.applyBlockingRequestsSnapshot(other.id, [question], snapshot(1));
  assert.equal(context.sidebarAttentionState(other), "waiting", "后台主会话的问答立即提醒");
  assert.equal(context.thread.id, row.id);
  context.applyBlockingRequestsSnapshot(other.id, [], snapshot(2));
  assert.equal(context.sidebarAttentionState(other), "idle");
  context.applyBlockingRequestsSnapshot(row.id, [question], snapshot(4));
  context.invalidateBlockingRequests(row.id, question.id, true);
  assert.equal(context.thread.requests.length, 0, "原生 resolved 也移除完整快照中的异步问答");
  context.mergeBlockingRequestsRead(row.id, { ...row, requests: [question], ...snapshot(4) }, 0);
  assert.equal(context.thread.requests.length, 0, "相同版本的迟到读取不恢复已处理问答");
  assert.ok(refreshes.length >= 5);
});


test("审批面板变化同步主侧栏，并支持按 target 隔离渲染同文档侧边面板审批区", () => {
  const calls = [], root = { children: [] }, paneRoot = { children: [] };
  const context = nodeVm.createContext({
    syncPendingFeedbackTimer() {},
    renderSidebar: () => calls.push("sidebar"), renderQueueArea: () => calls.push("queue"), $: () => root,
    session: { device: { id: "device" } }, thread: { id: "main", requests: [] },
    connected: true, threadReadOnly: () => false, approvalsAllowed: () => true,
    blockingRequestState: () => ({ epoch: "epoch", sourceVersion: 1 }),
    approvalReplies: new Map(), questionReplyReceipts: new Map(), approvalSignature: null,
    pendingFeedbackReady: () => false,
  });
  nodeVm.runInContext(sourceSection("function renderApprovals() {", "  disconnectApprovalResizeObserver(root);") + "\n}", context);
  context.renderApprovals();
  assert.deepEqual(calls, ["sidebar"]);
  context.renderApprovals();
  assert.deepEqual(calls, ["sidebar"], "无变化时跳过重复侧栏重绘");
  context.thread.backend = "antigravity";
  context.thread.requests = [{ id: "form", method: "item/tool/requestUserInput", params: { nativeForm: true } }];
  context.renderApprovals();
  assert.deepEqual(calls.slice(-2), ["queue", "sidebar"]);
  context.thread.requests = [];
  context.renderApprovals();
  assert.deepEqual(calls.slice(-2), ["queue", "sidebar"]);
  const beforePane = calls.length;
  context.renderApprovals({ root: paneRoot, thread: { id: "side-a", requests: [] } });
  assert.equal(calls.length, beforePane, "渲染侧边面板审批区不影响主会话队列与侧栏签名");
  assert.equal(typeof paneRoot._paneApprovalSignature, "string");
});


test("同文档侧边面板九状态与执行判断沿用原生状态，排队占位和等待用户不显示执行中", () => {
  const context = nodeVm.createContext({});
  nodeVm.runInContext(sourceSection("function sidebarAttentionState("), context);
  const runningFor = (thread, connected = true) => {
    const status = thread.status?.status || thread.status;
    const type = typeof status === "string" ? status : status?.type;
    const attention = context.sidebarAttentionState(thread);
    return connected && thread.sideThreadClosed !== true
      && ["active", "inProgress", "running"].includes(type) && attention !== "waiting";
  };
  assert.equal(runningFor({ id: "side-a", status: { type: "active" } }), true);
  assert.equal(runningFor({ id: "side-a", status: { type: "idle" }, queuedMessages: [{ text: "尚未执行" }] }), false);
  assert.equal(runningFor({ id: "side-a", status: { type: "pending" } }), false);
  assert.equal(runningFor({ id: "side-a", status: { type: "running" } }), true);
  assert.equal(runningFor({ id: "side-a", status: { type: "active", activeFlags: ["waitingOnApproval"] } }), false);
  assert.equal(runningFor({ id: "side-a", status: "active" }), true);
  assert.equal(runningFor({ id: "side-a", status: "active" }, false), false);
  assert.equal(runningFor({ id: "side-a", status: "active", sideThreadClosed: true }), false);
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state, "idle",
    "明确的已读状态优先于尚未更新的 priority");
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true }).state, "unread");
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true, requests: [{ method: "item/commandExecution/requestApproval" }] }).state, "approval");
});


test("自动进入新建页保留用户已经展开的侧栏，显式新建仍关闭侧栏", async () => {
  const h = sideCreationNavigationHarness();
  h.context.selectedId = null;
  h.context.thread = null;
  h.openSidebar();
  h.context.showWelcome({ startNew: true });
  await h.settle();
  assert.equal(h.context.creating, true);
  assert.equal(h.isSidebarOpen(), true, "自动初始化不能覆盖用户较新的展开操作");
  await h.context.startNewChat("", { focus: false });
  assert.equal(h.isSidebarOpen(), false, "用户明确点击新建时仍按原交互关闭侧栏");
});


test("切换会话等待缓存时重新展开侧栏，迟到缓存不得再关闭", async () => {
  const h = sideCreationNavigationHarness(), cache = deferred();
  Object.assign(h.context, {
    readScope: "cache-scope", threadEphemeralState: () => false,
    readCache: { get: () => cache.promise },
    optionalCachedRead: task => task, persistentThreadDisplayAllowed: () => true,
    notifiedQueue: null, notifiedQueueEdits: null, isMissingThreadError: () => false,
  });
  h.openSidebar();
  const navigation = h.context.selectThread("other");
  await h.settle();
  h.openSidebar();
  cache.resolve(null);
  await navigation;
  assert.equal(h.context.selectedId, "other");
  assert.equal(h.isSidebarOpen(), true);
  assert.equal(h.prompt.value, "C 的原有草稿");
  assert.equal(h.writes.length, 0);
});


test("显式新建等待项目读取时重新展开侧栏，迟到读取不得再关闭", async () => {
  const h = sideCreationNavigationHarness(), sidebarRead = deferred();
  h.context.loadSidebar = () => sidebarRead.promise;
  h.openSidebar();
  const creating = h.context.startNewChat(undefined, { focus: false });
  await h.settle();
  h.openSidebar();
  h.context.sidebar = { projects: [], recent: [], pinnedThreads: [] };
  sidebarRead.resolve();
  await creating;
  assert.equal(h.context.creating, true);
  assert.equal(h.isSidebarOpen(), true);
});


test("通知切换在侧边创建回执未到时立即解除面板，并保留两端草稿和原事务", async () => {
  const h = sideCreationNavigationHarness(), { context, workspace, prompt, historyEntries, disk } = h;
  const operation = h.start();
  assert.equal(workspace.inert, true);
  assert.equal(h.body.children.includes(operation.view.panel), true);
  context.openNotificationThread("other");
  await h.settle();
  assert.equal(context.selectedId, "other");
  assert.equal(prompt.value, "C 的原有草稿");
  assert.equal(prompt.disabled, false);
  assert.equal(workspace.inert, false, "创建回执未到时 C 就必须解除 inert，不能等收尾才关面板");
  assert.equal(context.sideCreationView, null);
  assert.equal(h.body.children.includes(operation.view.panel), false);
  assert.equal(operation.record.autoOpen, false);
  assert.equal(context.relatedThreadOperations.size, 1, "关闭面板不能取消或丢弃原创建事务");
  assert.equal(JSON.parse(disk.getItem("operations"))[0].autoOpen, false);
  assert.equal(context.drafts.get("main"), "M 的未发送草稿");
  assert.equal(context.skillDrafts.get("main")[0].name, "M-skill");
  assert.equal(context.attachmentDrafts.get("main")[0].name, "main.png");
  assert.equal(context.selectedSkills[0].name, "C-skill");
  assert.equal(context.composerAttachmentSnapshot()[0].name, "other.png");
  assert.equal(historyEntries.length, 3);
  for (const entry of historyEntries) {
    assert.equal(entry.state.creation, undefined, "不能把创建标记留在原条目或复制到 C");
    assert.deepEqual(entry.state.keep, { source: "unrelated" });
  }
  assert.equal(historyEntries[1].state.position, 4);
  assert.equal(historyEntries[2].state.position, 5);
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
  await h.complete(operation);
});


test("同一会话只有缓存历史但缺少设置时，再次选择会话会补读而非直接返回", async () => {
  const h = sideCreationNavigationHarness(), before = h.prompt.value;
  h.context.thread = null;
  h.context.transcriptChecking = true;
  let reads = 0;
  h.context.reloadThread = async () => { reads++; h.context.thread = { id: "main", title: "M" }; };
  await h.context.selectThread("main");
  assert.equal(reads, 1);
  assert.equal(h.prompt.value, before);
  assert.equal(h.writes.length, 0);
});


test("侧边创建迟到回执只登记原父关系，不回退通知会话或覆盖继续编辑的草稿", async () => {
  const h = sideCreationNavigationHarness(), { context, prompt } = h, operation = h.start();
  context.openNotificationThread("other");
  await h.settle();
  prompt.value = "C 在等待期间继续编辑";
  context.setComposerAttachments([{ name: "C-new.png" }]);
  context.rememberDraft();
  await h.complete(operation);
  assert.equal(h.backCalls, 0, "迟到成功不能借用创建页返回动作回退当前历史");
  assert.equal(context.location.hash, "#thread=other");
  assert.equal(context.selectedId, "other");
  assert.equal(prompt.value, "C 在等待期间继续编辑");
  assert.equal(context.drafts.get("other"), prompt.value);
  assert.equal(context.drafts.get("main"), "M 的未发送草稿");
  assert.equal(context.composerAttachmentSnapshot()[0].name, "C-new.png");
  assert.equal(context.attachmentDrafts.get("other")[0].name, "C-new.png");
  assert.equal(context.selectedSkills[0].name, "C-skill");
  assert.equal(context.sideCreationView, null);
  assert.equal(context.relatedSessionView, null);
  assert.equal(context.relatedThreadOperations.size, 0);
  assert.equal(context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(context.relatedThreadViews.get("created-side").kind, "side");
  assert.deepEqual(h.menuChanges.map(change => [change.parent, change.item.id]), [["main", "created-side"]]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].options.receiptId, operation.record.id);
});


test("正常侧边创建仍保留 preparedView 过渡并自动进入新侧边", async () => {
  const h = sideCreationNavigationHarness(), { context, workspace } = h, operation = h.start();
  await h.complete(operation);
  assert.equal(context.selectedId, "created-side");
  assert.equal(context.location.hash, "#thread=created-side");
  assert.equal(context.relatedSessionView.kind, "side");
  assert.equal(context.relatedSessionView.parentThreadId, "main");
  assert.equal(h.preparedStates[0].view, operation.view, "正常成功进入 S 时应保留面板到 onViewReady");
  assert.equal(h.preparedStates[0].inert, true);
  assert.equal(operation.record.autoOpen, true, "正常自动打开不能被误判为用户取消");
  assert.equal(context.sideCreationView, null);
  assert.equal(workspace.inert, false);
  assert.equal(h.historyEntries.length, 2, "成功使用创建页条目，不额外增加一层历史");
  assert.equal(context.history.state.creation, undefined);
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
});


test("侧边创建主动返回仍后退一次，迟到成功只登记关系且保留父会话草稿", async () => {
  const h = sideCreationNavigationHarness(), { context, workspace, prompt } = h, operation = h.start();
  context.requestSideCreationBack();
  assert.equal(h.backCalls, 1);
  assert.equal(context.sideCreationView, null);
  assert.equal(workspace.inert, false);
  assert.equal(operation.record.autoOpen, false);
  assert.equal(context.selectedId, "main");
  assert.equal(prompt.value, "M 的未发送草稿");
  await h.complete(operation);
  assert.equal(h.backCalls, 1);
  assert.equal(context.selectedId, "main");
  assert.equal(context.location.hash, "#thread=main");
  assert.equal(prompt.value, "M 的未发送草稿");
  assert.equal(context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(h.writes.length, 1);
});


test("离开创建父会话仅清理本页本记录的历史键，不删除其他记录或其他页面的标记", async () => {
  for (const mismatch of [{ owner: "other-page" }, { requestId: "other-operation" }]) {
    const h = sideCreationNavigationHarness(), { context } = h, operation = h.start();
    const foreign = { ...context.history.state.creation, ...mismatch };
    context.history.replaceState({ ...context.history.state, creation: foreign }, "", context.location.href);
    context.openNotificationThread("other");
    await h.settle();
    assert.equal(context.sideCreationView, null);
    assert.equal(h.workspace.inert, false);
    assert.deepEqual(context.history.state.creation, foreign);
    assert.deepEqual(context.history.state.keep, { source: "unrelated" });
    await h.complete(operation);
    assert.equal(h.backCalls, 0);
    assert.equal(context.selectedId, "other");
  }
});


function approvalAreaHarness(preceding = [], viewport = { offsetTop: 0, height: 900 }, question = true) {
  const styles = new Map(), anchor = { previousElementSibling: null,
    getBoundingClientRect: () => ({ top: 735 }) };
  for (const box of preceding) {
    anchor.previousElementSibling = {
      hidden: box.hidden === true, previousElementSibling: anchor.previousElementSibling,
      getBoundingClientRect: () => box,
    };
  }
  const root = { parentElement: anchor, childElementCount: 1, questionCard: question,
    querySelector: selector => selector === ".question-card" && root.questionCard ? {} : null,
    style: { setProperty: (key, value) => styles.set(key, value) } };
  const context = { $: () => root, window: { visualViewport: viewport, innerHeight: 900 } };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function fitApprovalArea()", "function refitComposerMenus("), context);
  return { context, root, anchor, styles, fit: () => context.fitApprovalArea(),
    bottom: () => anchor.getBoundingClientRect().top - 3 - parseFloat(styles.get("--approval-lift")) };
}


test("问答卡紧贴输入栏上沿并覆盖队列，不再为队列菜单抬升", () => {
  // 用户要求（2026-12-07）：输入栏 top=735，卡片保留 3px 间隔，允许叠在队列 top=701 上方。
  const queueContext = { top: 701, width: 760, height: 36 };
  const h = approvalAreaHarness([queueContext]);
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "724px");
  assert.equal(h.bottom(), 732);
  assert.ok(h.bottom() > queueContext.top, "问答弹层覆盖排队区域，不能抬到队列上方");
});


test("问答卡不因目标、pending 条或项目选择抬升，普通权限审批仍避让", () => {
  for (const preceding of [
    [{ top: 560, width: 760, height: 100 }, { top: 660, width: 760, height: 30 }],
    [{ top: 640, width: 760, height: 40, childElementCount: 0 }],
    [{ top: 610, width: 760, height: 80 }],
  ]) {
    const h = approvalAreaHarness(preceding);
    h.fit();
    assert.equal(h.bottom(), 732);
    assert.equal(h.styles.get("--approval-available-height"), "724px");
    h.root.questionCard = false; h.fit();
    assert.equal(h.bottom(), preceding[0].top - 3);
    assert.equal(h.styles.get("--approval-available-height"), `${preceding[0].top - 11}px`);
  }
});


test("无前置内容、空容器或隐藏元素保留原问答卡位置与视口高度限制", () => {
  const hidden = [
    { top: 400, width: 760, height: 60, hidden: true },
    { top: 500, width: 760, height: 0 },
    { top: 600, width: 0, height: 34 },
    { top: 0, width: 0, height: 0 },
  ];
  for (const preceding of [[], hidden]) {
    const h = approvalAreaHarness(preceding);
    h.fit();
    assert.equal(h.styles.get("--approval-lift"), "0px");
    assert.equal(h.styles.get("--approval-available-height"), "724px");
    h.context.window.visualViewport = { offsetTop: 120, height: 400 };
    h.fit();
    assert.equal(h.bottom(), 512);
    assert.equal(h.styles.get("--approval-available-height"), "384px");
    h.context.window.visualViewport = null;
    h.context.window.innerHeight = 600;
    h.fit();
    assert.equal(h.bottom(), 592);
    assert.equal(h.styles.get("--approval-available-height"), "584px");
  }
});


test("权限审批切换为问答后清理旧抬升，队列目标展开或收起都贴住输入栏", () => {
  const content = { top: 701, width: 760, height: 36 }, h = approvalAreaHarness([content], undefined, false);
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "34px");
  content.top = 560; content.height = 177;
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "175px");
  h.root.questionCard = true; h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.bottom(), 732);
  content.height = 0;
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  h.anchor.previousElementSibling.hidden = true;
  content.height = 177;
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "724px");
});


test("问答卡无内容或没有定位锚点时不写布局，无可用视口空间时高度为零", () => {
  const h = approvalAreaHarness([{ top: 100, width: 760, height: 80 }], { offsetTop: 200, height: 300 });
  h.anchor.getBoundingClientRect = () => ({ top: 203 });
  h.fit();
  assert.equal(h.styles.get("--approval-available-height"), "0px");
  assert.equal(h.bottom(), 200);
  h.styles.clear(); h.root.childElementCount = 0;
  h.fit();
  assert.equal(h.styles.size, 0);
  h.root.childElementCount = 1; h.root.parentElement = null;
  h.fit();
  assert.equal(h.styles.size, 0);
});


test("同scope旧空稿页面卸载或切换不删除另一页已持久化的新稿", async () => {
  for (const leaving of ["unload", "switch"]) {
    const shared = sharedOrdinaryDraftHarness(), a = shared.page("A"), b = shared.page("B");
    await a.input("QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留");
    assert.equal(b.context.drafts.has("main"), false);
    if (leaving === "unload") b.context.suspendPage();
    else b.context.rememberDraft();
    await b.settled();
    assert.equal(shared.disk.get("main")?.text, "QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留", leaving);
    assert.equal(shared.writes.some(write => write.page === "B"), false, leaving);
    assert.equal(a.prompt.value, "QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留");
  }
});


test("同scope旧非空稿页面未编辑时卸载或切换不覆盖另一页的新稿", async () => {
  const original = { text: "两页最初共同恢复的原稿", skills: [], attachments: [], goalMode: null };
  for (const leaving of ["unload", "switch"]) {
    const shared = sharedOrdinaryDraftHarness(original), a = shared.page("A", original), b = shared.page("B", original);
    await a.input("A后来编辑的新稿");
    if (leaving === "unload") b.context.suspendPage();
    else b.context.rememberDraft();
    await b.settled();
    assert.equal(shared.disk.get("main")?.text, "A后来编辑的新稿", leaving);
    assert.equal(shared.writes.some(write => write.page === "B"), false, leaving);
    assert.equal(b.prompt.value, original.text);
  }
});


test("同scope页面主动清空自己的普通草稿仍删除持久记录，卸载不重复保存", async () => {
  const original = { text: "用户准备主动清空的草稿", skills: [], attachments: [], goalMode: null };
  const shared = sharedOrdinaryDraftHarness(original), b = shared.page("B", original);
  await b.input("");
  assert.equal(shared.disk.has("main"), false);
  assert.deepEqual(shared.writes, [{ page: "B", kind: "remove" }]);
  b.context.suspendPage();
  await b.settled();
  assert.equal(shared.writes.length, 1);
});


test("普通输入及Skill位置、附件和目标模式的实际改动继续持久化，未改动离开不重写", async () => {
  const shared = sharedOrdinaryDraftHarness(), a = shared.page("A");
  await a.input("普通输入");
  assert.equal(shared.disk.get("main").text, "普通输入");
  a.context.selectedSkills = [{ name: "chosen", path: "/test/SKILL.md", _offset: 0 }];
  a.context.rememberDraft(); await a.settled();
  a.context.selectedSkills = [{ ...a.context.selectedSkills[0], _offset: 2 }];
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").skills[0]._offset, 2);
  a.context.currentAttachments = [{ kind: "inline", name: "draft.png", mime: "image/png",
    dataUrl: "data:image/png;base64,ZHJhZnQ=", size: 5 }];
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").attachments[0].dataUrl, a.context.currentAttachments[0].dataUrl);
  a.context.selectedGoal = "goal-draft";
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").goalMode, "goal-draft");
  const count = shared.writes.length;
  a.context.rememberDraft(); a.context.suspendPage(); await a.settled();
  assert.equal(shared.writes.length, count);
});


test("队列内容不变时，运行状态切换仍立即刷新重试和引导按钮", () => {
  const { context, queue, display, render } = cachedControlsHarness();
  display.queuedMessages[0].pausedReason = "消息已暂停";
  display.queuedMessages[0].submission = { status: "queued" };
  context.rememberThreadDisplay(display);
  context.thread = { ...display, status: { type: "idle" } };
  const action = () => queue.querySelector(".queued-steer-button");
  render();
  assert.equal(action().children[1].text, "重试");
  const initial = queue.firstElementChild;
  render();
  assert.equal(queue.firstElementChild, initial, "状态未变时仍复用已有队列区域");
  context.thread.status = { type: "active" };
  render();
  assert.notEqual(queue.firstElementChild, initial);
  assert.equal(action().children[1].text, "引导");
  assert.equal(action().children[0].className, "steer");
  context.thread.status = { type: "idle" };
  render();
  assert.equal(action().children[1].text, "重试");
  assert.equal(action().children[0].className, "retry");
  assert.equal(context.thread.queuedMessages[0].pausedReason, "消息已暂停");
});


test("会话尚未返回时立即渲染缓存目标和队列，相同内容不重建区域", () => {
  const { context, goal, queue, display, render } = cachedControlsHarness();
  context.rememberThreadDisplay(display);
  render();
  assert.equal(context.thread, null, "展示缓存不能伪装为已读取的实时会话");
  assert.equal(goal.hidden, false);
  assert.equal(goal.querySelector(".goal-preview").text, display.goal.objective);
  assert.equal(queue.querySelector(".queued-message-text").text, display.queuedMessages[0].text);
  assert.equal(queue.querySelector(".queued-steer-button").disabled, true);
  assert.equal(goal.querySelector(".goal-edit-button").disabled, true);
  const previousGoal = goal.firstElementChild, previousQueue = queue.firstElementChild;
  render();
  assert.equal(goal.firstElementChild, previousGoal);
  assert.equal(queue.firstElementChild, previousQueue);
  context.thread = structuredClone(display);
  render();
  assert.equal(queue.querySelector(".queued-steer-button").disabled, false);
  assert.equal(goal.querySelector(".goal-edit-button").disabled, false);
});


test("详情缺少队列字段时保留展示，确认空队列和空目标后不能复活旧缓存", () => {
  const { context, goal, queue, display, render } = cachedControlsHarness();
  context.rememberThreadDisplay(display);
  context.thread = { id: "main", model: "fresh-model" };
  context.rememberThreadDisplay();
  render();
  assert.equal(context.currentThreadDisplay().model, "fresh-model");
  assert.equal(goal.hidden, false);
  assert.equal(queue.hidden, false);
  context.thread = { id: "main", goal: null, queuedMessages: [] };
  context.rememberThreadDisplay();
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
  context.thread = null;
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
});


test("查看侧边期间更新父会话缓存，返回时显示最新目标与队列", () => {
  const { context, goal, queue, display, render } = cachedControlsHarness();
  context.rememberThreadDisplay(display);
  context.selectedId = "side";
  context.thread = { id: "side", ephemeral: true };
  context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, {
    threadId: "main", queuedMessages: [{ id: "queued-b", text: "后台新增排队消息" }],
  });
  context.rememberBackgroundThreadDisplay({ method: "thread/goal/updated" }, {
    threadId: "main", goal: { ...display.goal, objective: "后台修改后的目标", status: "paused" },
  });
  assert.equal(context.currentThreadDisplay().id, "side");
  context.selectedId = "main"; context.thread = null;
  render();
  assert.equal(goal.querySelector(".goal-preview").text, "后台修改后的目标");
  assert.equal(queue.querySelector(".queued-message-text").text, "后台新增排队消息");
  context.selectedId = "side";
  context.rememberBackgroundThreadDisplay({ method: "thread/goal/cleared" }, { threadId: "main" });
  context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, { threadId: "main", queuedMessages: [] });
  context.selectedId = "main";
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
});


test("后台迟到的旧队列事件不能覆盖已清空的较新展示快照", () => {
  const { context, display } = cachedControlsHarness();
  context.rememberThreadDisplay({ ...display, queuedMessages: [],
    queueSnapshotVersion: { queueEpoch: "native-a", queueRevision: 20 } });
  context.selectedId = "side";
  for (const version of [{ queueEpoch: "native-a", queueRevision: 19 }, {}])
    context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, {
      threadId: "main", queuedMessages: display.queuedMessages, ...version,
    });
  context.selectedId = "main";
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("后台会话收到上下文用量事件同步更新缓存，当前会话先即时刷新上下文环", () => {
  const { context, display } = cachedControlsHarness();
  context.rememberThreadDisplay({
    ...display,
    tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 100_000 } },
  });
  context.selectedId = "side";
  context.thread = { id: "side", ephemeral: true };
  context.rememberBackgroundThreadDisplay({ method: "thread/tokenUsage/updated" }, {
    threadId: "main",
    tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 350_818 } },
  });
  context.selectedId = "main";
  context.thread = null;
  assert.equal(context.currentThreadDisplay().tokenUsage.last.totalTokens, 350_818, "切回后台会话时应立即读到最新上下文占用");

  // 当前会话收到 thread/tokenUsage/updated 时，即使后续 updateComposer 抛错，上下文环也须在之前已刷新。
  const calls = [];
  const receiveCtx = nodeVm.createContext({
    nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "main", privateInputScope: () => "scope",
    sessionMenu: { invalidate: () => null }, relatedSessionView: null, relatedMenuTimer: null, connected: true,
    thread: { id: "main", status: { type: "active" }, tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 100_000 } } },
    turns: new Map(), pending: null, sending: false, followMessages: true,
    messageVersion: 0, statusVersion: 0, tokenUsageVersion: 0, notifiedTokenUsage: null,
    itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(), threadDeleted: () => false,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {},
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }), enrichTurnTranscriptEvents: value => value,
    setMessageVersion(v) { return receiveCtx.messageVersion = v; },
    setNotifiedTokenUsage(v) { return receiveCtx.notifiedTokenUsage = v; },
    setTokenUsageVersion(v) { return receiveCtx.tokenUsageVersion = v; },
    currentThreadDisplay: () => receiveCtx.thread,
    rememberThreadDisplay(v) { calls.push(["remember", v.tokenUsage?.last?.totalTokens]); },
    updateContextUsage() { calls.push(["updateContextUsage", receiveCtx.thread.tokenUsage?.last?.totalTokens]); },
    updateComposer() { calls.push(["updateComposer"]); throw new Error("boom"); },
    scheduleReload() {}, scheduleMessages() {}, rememberTranscript() {}, scheduleSidebarRefresh() {},
  });
  mountSingleSourceMainPane(receiveCtx, { loadHistory: true, loadEvents: true });
  assert.throws(() => receiveCtx.receive({
    method: "thread/tokenUsage/updated",
    params: { threadId: "main", tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 350_818 } } },
  }), /boom/);
  assert.deepEqual(calls, [
    ["remember", 350_818],
    ["updateContextUsage", 350_818],
    ["updateComposer"],
  ]);
});


// 操作反馈由结果驱动；假时钟验证长时间在途不会被误报为未知。
function delayFeedbackHarness() {
  let now = 100000, nextTimer = 0;
  const timers = new Map(), notices = [], disk = storage(), area = {
    children: [], replaceChildren() { this.children = []; }, append(node) { this.children.push(node); },
  };
  disk.removeItem = key => disk.records.delete(key);
  const element = (tag, className = "", text = "") => ({
    tag, className, text, children: [], attributes: {},
    get textContent() { return this.text; }, set textContent(value) { this.text = value; },
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); },
    setAttribute(key, value) { this.attributes[key] = value; },
    querySelectorAll(selector) {
      const matches = node => selector.startsWith(".") ? node.className?.split(" ").includes(selector.slice(1))
        : selector.split(",").includes(node.tag);
      return this.children.flatMap(node => [...(matches(node) ? [node] : []), ...(node.querySelectorAll?.(selector) || [])]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  });
  const context = {
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { compactionQueueSend: true }, allowApprovals: true },
    selectedId: "main", selectionVersion: 1, pageLeaving: false, document: { hidden: false },
    pending: null, pendingTimer: null, sending: null, connected: true, busy: false,
    threadDeletions: new Map(), threadDeletionChecks: new Set(), goalEditPending: null, relatedThreadOperations: new Map(),
    goalComposerRecoveries: new Map(), approvalReplies: new Map(), questionReplyReceipts: new Map(),
    questionDrafts: new Map(), compactions: new Map(),
    sideCreationView: null, relatedSessionView: null, unsupportedProjectless: false, goalMode: false, goalReason: "",
    recoveryScope: null, sessionStorage: disk, approvalSignature: "previous",
    queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]),
    privateInputScope: value => JSON.stringify([value?.device.id, value?.device.createdAtMs]),
    threadDeletionKey: id => JSON.stringify(["device-a", id]),
    currentCompaction: id => context.compactions.get(id || context.selectedId) || { state: "idle" },
    compactionLocked: id => ["pending", "running", "unknown"].includes(context.currentCompaction(id).state),
    ownsRelatedOperation: record => record.scope === context.privateInputScope(context.session),
    goalRecordThreadId: record => record.payload.threadId,
    goalComposerAction: (_action, payload) => payload?.goalMode === true,
    goalComposerStorageRecord: record => record,
    renderQueuedEditRecoveryControls: node => node.append({ label: "查回执" }),
    compactionQueueSendReason: () => "", threadReadOnly: () => false,
    // 这些用例针对 Codex 会话；Claude 压缩等待另有专项用例。
    isClaude: () => false, isActiveThread: () => false, thread: null,
    element, button: (label, aria, action) => Object.assign(element("button", "", label), { label, aria, action }), $: () => area,
    notice: (message, error = false) => notices.push({ message, error }),
    renderApprovals() {}, reloadThread: async () => {}, reconcileCompaction() {},
    resolvePending: () => assert.fail("显示提示不能查询回执"),
    resolveRelatedOperation: () => assert.fail("显示提示不能查询侧边会话回执"),
    resolveCompactionReceipt: () => assert.fail("显示提示不能查询压缩回执"),
    setCompactionState: (id, value) => context.compactions.set(id, value),
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    sourceSection("const claudeGiveUpDelayMs =", "function queuedEditHasOriginalImages("),
    sourceSection("function syncPendingFeedbackTimer(", "function updateComposer("),
    sourceSection("function savePen"),
    sourceSection("function renderRelatedOperationStatus("),
    sourceSection("function renderAsync", "function ren"),
    sourceSection("function updateB"),
    sourceSection("function renderCompactionBanner(", "async function applyCompactionReceipt("),
    sourceSection("async function applyCompactionReceipt(", "async function resolveCompactionReceipt("),
    `function renderFeedback() {
      const stage = $("#pending-area");
      const id = selectedId, creating = false, backend = isClaude() ? "claude" : "codex";
      const scope = privateInputScope(session);
      const capabilities = { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true };
      const state = { sending: Boolean(sending), sendingPayload: sending?.payload || null, selectedGoal: null };
      const projectSelect = null, isReadOnly = () => threadReadOnly(), isDisposed = () => false;
      const getPendingReceipt = () => pending, currentThreadId = () => selectedId;
      const createButton = ({ label, accessibleLabel, onClick }) => button(label, accessibleLabel, onClick);
      const pane = { reloadThread: () => reloadThread(), reloadQueue: () => reloadQueue(), scheduleMessages() {} };
      const renderClaudeControlNotices = () => {};
      ${sourceSection("    const receipt = typeof getPendingReceipt === \"function\"", "    // 失败输入恢复横幅")}
    }`,
  ].join("\n"), context);
  context.updateComposer = () => {
    area.replaceChildren();
    context.renderFeedback();
    context.renderRelatedOperationStatus(area);
    context.renderCompactionBanner(area, context.selectedId, context.currentCompaction());
    context.syncPendingFeedbackTimer();
  };
  const advance = async milliseconds => {
    const target = now + milliseconds;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at; timers.delete(next[0]); next[1].callback();
      await Promise.resolve();
    }
    now = target;
  };
  const pending = action => {
    const record = { id: `receipt-${action}`, action, deviceId: "device-a", time: now,
      payload: { threadId: "main", messageId: "q", editId: "edit", ...(action === "setGoal" ? { goalMode: true } : {}) },
      draft: { text: "保留草稿" } };
    context.savePending(record);
    context.updateComposer();
    return record;
  };
  return { context, timers, notices, area, advance, pending, now: () => now };
}


test("快速操作完成不出现额外回执提示，也不留下延时刷新", async () => {
  const h = delayFeedbackHarness();
  const record = h.pending("steerQueued");
  assert.equal(h.area.children.length, 0);
  assert.equal(h.timers.size, 0);
  await h.advance(100);
  h.context.savePending(null);
  h.context.updateComposer();
  assert.equal(h.timers.size, 0);
  await h.advance(9000);
  assert.equal(h.area.children.length, 0);
  assert.equal(record.draft.text, "保留草稿");
  assert.deepEqual(h.notices, []);
});


test("各操作正常在途不按时长提醒，只有结果未知才显示，原草稿与回执锁保持", async () => {
  for (const action of ["send", "create", "editMessage", "setPermissions", "forkThread", "setGoal",
    "steerQueued", "removeQueued", "reorderQueued", "beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]) {
    const h = delayFeedbackHarness(), record = h.pending(action);
    for (const state of [undefined, "pending"]) {
      record.receiptState = state;
      await h.advance(300000);
      h.context.updateComposer();
      assert.equal(h.area.children.length, 0, action);
      assert.equal(h.timers.size, 0);
    }
    record.receiptState = "unknown";
    h.context.updateComposer();
    assert.equal(h.area.children.length, 1, action);
    assert.match(h.area.children[0].text, /^正在确认/);
    assert.equal(h.context.pending, record, "展示不能解除未知回执锁");
    assert.equal(record.draft.text, "保留草稿");
    assert.equal(h.timers.size, 0, "只重绘一次，没有新增轮询");
    assert.deepEqual(h.notices, []);
  }
});


test("侧边操作和压缩在途保持静默，真实未知才在原会话显示（删除核对已收口至侧栏行菜单）", async () => {
  for (const kind of ["side-create", "side-close", "compact"]) {
    const h = delayFeedbackHarness(), record = { id: kind, time: h.now(), state: "pending",
      deviceId: "device-a", threadId: "main" };
    if (kind.startsWith("side")) h.context.relatedThreadOperations.set(kind, Object.assign(record, {
      parentThreadId: "main", scope: h.context.privateInputScope(h.context.session),
      action: kind === "side-create" ? "createSideThread" : "closeSideThread",
    }));
    else h.context.compactions.set("main", Object.assign(record, { receiptId: "compact-receipt" }));
    h.context.updateComposer();
    assert.equal(h.area.children.length, 0, kind);
    assert.equal(h.timers.size, 0, kind);
    await h.advance(300000);
    h.context.updateComposer();
    assert.equal(h.area.children.length, 0, kind);
    record.state = "unknown";
    h.context.updateComposer();
    assert.equal(h.area.children.length, 1, kind);
    assert.match(h.area.children[0].text, /^正在确认.+结果。$/);
    assert.equal(h.timers.size, 0, kind);
  }
});


test("切换、离开页面或更换授权后旧定时器不能显示迟到提示", async () => {
  for (const change of ["selection", "authorization", "page", "hidden"]) {
    const h = delayFeedbackHarness(), record = h.pending("steerQueued");
    if (change === "selection") ++h.context.selectionVersion;
    else if (change === "authorization") h.context.session.device.createdAtMs = 2;
    else if (change === "page") h.context.pageLeaving = true;
    else h.context.document.hidden = true;
    await h.advance(8000);
    assert.equal(h.area.children.length, 0, change);
    assert.equal(h.timers.size, 0, change);
    assert.equal(h.context.pending, record);
  }
});


test("明确失败在五秒内立即提示，已确认压缩不继续显示未确认横幅", async () => {
  const h = delayFeedbackHarness();
  h.context.compactions.set("main", { state: "pending", receiptId: "compact-receipt", time: h.now() });
  h.context.updateComposer();
  await h.context.applyCompactionReceipt("main", "compact-receipt", {
    state: "failed", result: { message: "压缩请求明确失败" },
  });
  assert.deepEqual(h.notices, [{ message: "压缩请求明确失败", error: true }]);
  assert.equal(h.timers.size, 0);
  h.context.compactions.set("main", { state: "pending", receiptId: "other", time: h.now(), acknowledged: true });
  h.context.updateComposer();
  await h.advance(5000);
  assert.equal(h.area.children.length, 0);
});


test("压缩完成的回执和实时事件静默解除锁定，失败仍给出错误提示", async () => {
  const h = delayFeedbackHarness();
  h.context.setCompactionState = (id, value) => { h.context.compactions.set(id, value); return value; };
  h.context.reconcileCompaction = (id, value) => h.context.setCompactionState(id, value);
  h.context.compactions.set("main", { state: "pending", receiptId: "compact-receipt", time: h.now() });
  await h.context.applyCompactionReceipt("main", "compact-receipt", {
    state: "completed", result: { compaction: { state: "idle", turnId: "turn", itemId: "compact" } },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);
  vm.runInContext(sourceSection("function compactionEventMatches("), h.context);
  for (const source of ["manual", "automatic"]) {
    h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
    h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
      threadId: "main", turnId: "turn",
      item: { type: "contextCompaction", id: "compact", source, completed: true, status: "completed" },
    });
    assert.equal(h.context.compactionLocked("main"), false);
    assert.deepEqual(h.notices, []);
  }
  h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main", turn: { id: "turn", status: "completed", items: [] },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);
  h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
  h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
    threadId: "main", turnId: "turn",
    item: { type: "contextCompaction", id: "compact", completed: true, status: "failed" },
  });
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);
  // 同一失败压缩紧接着随 turn/completed 到达时，不得重复弹出第二次失败提示。
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "turn", status: "failed",
      items: [{ type: "contextCompaction", id: "compact", completed: true, status: "failed" }],
    },
  });
  assert.equal(h.notices.length, 1);

  // 普通轮次内早先已完成的自动压缩，在同轮后续因其他原因（如 ACP 进程退出）失败时，不得误报压缩失败。
  h.notices.length = 0;
  h.context.compactions.delete("main");
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "agy-turn-1", status: "failed",
      items: [
        { type: "userMessage", id: "u-1" },
        { type: "contextCompaction", id: "agy-local-compact-2123", source: "automatic", status: "completed", completed: true },
        { type: "commandExecution", id: "cmd-1", status: "completed" },
      ],
    },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);

  // 进行中且尚未收到条目终态的压缩随所属轮次失败结束时，仍须提示压缩失败。
  h.context.compactions.set("main", { state: "running", turnId: "compact-turn", itemId: "compact-in-flight" });
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: { id: "compact-turn", status: "failed", items: [] },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);

  // 漏掉 item/completed 时，turn/completed 中明确 status:"failed" 的压缩项仍须提示失败。
  h.notices.length = 0;
  h.context.compactions.delete("main");
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "compact-turn-2", status: "failed",
      items: [{ type: "contextCompaction", id: "compact-missed", completed: true, status: "failed" }],
    },
  });
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);
});


test("手动压缩入队回执解除请求占位，迟到回执不覆盖已确认的真实压缩", async () => {
  for (const running of [false, true]) {
    const h = delayFeedbackHarness();
    let reloads = 0;
    h.context.reloadThread = async () => ++reloads;
    h.context.compactions.set("main", { state: running ? "running" : "pending",
      nativeConfirmed: running, receiptId: "compact-receipt", time: h.now() });
    await h.context.applyCompactionReceipt("main", "compact-receipt", {
      state: "completed", result: { deliveryState: "queued", queuedMessages: [{ id: "compact", action: "compact" }] },
    });
    assert.equal(h.context.compactionLocked("main"), running);
    assert.equal(reloads, 1);
    assert.deepEqual(h.notices, []);
  }
});


test("问答只在结果未知时增加说明，正常等待保留提交按钮状态及原回答回执", async () => {
  for (const skip of [false, true]) {
    const h = delayFeedbackHarness(), key = JSON.stringify(["device-a", "main", "question"]);
    const request = { id: "question", params: { questions: [{ id: "field", question: "问题" }] } };
    const record = { id: "answer-receipt", deviceId: "device-a", threadId: "main",
      requestId: "question", state: "pending", time: h.now(), skip };
    h.context.questionReplyReceipts.set(key, record);
    let card;
    h.context.renderApprovals = () => {
      card = h.context.element("section");
      h.context.renderAsyncQuestion(card, request, "main");
    };
    h.context.renderApprovals(); h.context.updateComposer();
    assert.equal(card.querySelector(".async-question-status").textContent, "");
    assert.match(card.querySelectorAll("button").find(node => /中…$/.test(node.textContent)).textContent,
      skip ? /^跳过中/ : /^提交中/);
    await h.advance(300000);
    h.context.renderApprovals();
    assert.equal(card.querySelector(".async-question-status").textContent, "");
    record.state = "unknown";
    h.context.renderApprovals();
    assert.match(card.querySelector(".async-question-status").textContent, /^正在确认.+结果。$/);
    assert.equal(h.context.questionReplyReceipts.get(key), record);
  }
});


test("审批等待期间保留控件锁，确实未知才增加核对入口，不解除原授权状态", async () => {
  const h = delayFeedbackHarness(), key = "approval", card = h.context.element("section");
  card.append(h.context.button("允许一次", "允许一次", () => assert.fail("不能重新提交")));
  const record = { deviceId: "device-a", threadId: "main", state: "pending", time: h.now() };
  h.context.approvalReplies.set(key, record);
  h.context.renderApprovals = () => h.context.updateBlockingApprovalControls(card, key);
  h.context.renderApprovals(); h.context.updateComposer();
  assert.equal(card.querySelector("button").disabled, true);
  assert.equal(card.querySelector(".remote-approval-reply-status"), null);
  await h.advance(300000);
  h.context.renderApprovals();
  assert.equal(card.querySelector(".remote-approval-reply-status"), null);
  record.state = "unknown";
  h.context.renderApprovals();
  assert.match(card.querySelector(".remote-approval-reply-status").children[0].textContent, /^正在确认操作结果。$/);
  assert.equal(card.querySelector("button").disabled, true);
  assert.equal(h.context.approvalReplies.get(key), record);
});


test("目标队列缓存按授权隔离，临时侧边仅留内存，缓存不携带审批和权限", () => {
  const { context, persisted } = threadDisplayCacheHarness();
  context.rememberThreadDisplay({ id: "main", goal: { objective: "目标", status: "paused" },
    queuedMessages: [{ id: "q", text: "排队" }], requests: [{ id: "approval" }],
    readOnly: false, status: { type: "active" } });
  const saved = context.currentThreadDisplay();
  assert.equal(saved.requests, undefined);
  assert.equal(saved.readOnly, undefined);
  assert.equal(saved.status, undefined);
  assert.equal(persisted[0].value.queuedMessages[0].text, "排队");
  context.rememberThreadDisplay({ id: "side", ephemeral: true, goal: null, queuedMessages: [] });
  assert.equal(persisted.length, 1);
  context.session = { device: { id: "other-device", createdAtMs: 2 } };
  assert.equal(context.currentThreadDisplay(), null);
});


test("从侧边返回时不等待父会话网络响应，迟到侧边详情不能覆盖父会话缓存", async () => {
  const h = sideCreationNavigationHarness(), { context } = threadDisplayCacheHarness(h.context);
  const reads = [], frames = [];
  context.thread = { id: "main", title: "M", goal: { objective: "主目标", status: "paused" },
    queuedMessages: [{ id: "main-q", text: "主会话排队" }] };
  context.rememberTranscript = () => context.rememberThreadDisplay();
  context.prepareRelatedSessionExit = () => null;
  context.updateComposer = () => frames.push(structuredClone(context.currentThreadDisplay()));
  context.api = (path, payload) => {
    const pending = deferred(); reads.push({ path, payload, ...pending }); return pending.promise;
  };
  const view = context.rememberRelatedView("side", "side", "main", "侧边", { ephemeral: true });
  const opening = context.selectThread("side", { relatedView: view });
  await h.settle();
  const returning = context.returnToParentSession();
  await h.settle();
  assert.equal(context.selectedId, "main");
  assert.equal(context.thread, null);
  assert.equal(frames.at(-1).goal.objective, "主目标");
  assert.equal(frames.at(-1).queuedMessages[0].text, "主会话排队");
  assert.deepEqual(reads.map(read => read.payload.threadId), ["side", "main"]);
  reads[1].resolve({ thread: { id: "main", title: "M", goal: null, queuedMessages: [] } });
  await returning;
  reads[0].resolve({ thread: { id: "side", title: "迟到侧边", goal: { objective: "不能覆盖", status: "active" },
    queuedMessages: [{ id: "side-q", text: "不能覆盖" }] } });
  await opening;
  assert.equal(context.selectedId, "main");
  assert.equal(context.currentThreadDisplay().goal, null);
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("没有内存记录时先恢复本地展示缓存，再等待会话网络刷新", async () => {
  const h = sideCreationNavigationHarness(), { context } = threadDisplayCacheHarness(h.context);
  const response = deferred(), frames = [];
  context.selectedId = "other"; context.thread = { id: "other" };
  context.readScope = context.privateInputScope(context.session);
  context.optionalCachedRead = task => task;
  context.readCache.get = async (_scope, kind, id) => kind === "thread" && id === "main"
    ? { id: "main", ephemeral: false, model: "cached-model",
      goal: { objective: "本地保存的目标", status: "paused" },
      queuedMessages: [{ id: "disk-q", text: "本地保存的排队消息" }] } : null;
  context.updateComposer = () => frames.push(structuredClone(context.currentThreadDisplay()));
  context.api = () => response.promise;
  const opening = context.selectThread("main");
  await h.settle();
  assert.equal(context.thread, null);
  assert.equal(frames.at(-1).goal.objective, "本地保存的目标");
  assert.equal(frames.at(-1).queuedMessages[0].text, "本地保存的排队消息");
  response.resolve({ thread: { id: "main", title: "M", goal: null, queuedMessages: [] } });
  await opening;
  assert.equal(context.currentThreadDisplay().goal, null);
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("模型目录统一保存 Fast 档位、实例限制和缓存身份，Ultra 遵循实例开关", async () => {
  const writes = [];
  const context = {
    models: [], modelsPromise: null, modelsLoadedAt: 0, modelsRetryAt: 0,
    modelDefaults: {}, modelCatalogCacheVersion: currentModelCatalogCacheVersion, catalogFallbackMs: 10000,
    session: { device: { id: "device-a" } }, privateInputScope: () => "device-a",
    cacheDisplayData: (...args) => writes.push(args),
    catalogUsable: () => false, scheduleCatalogRefresh() {}, updateComposer() {}, $: () => ({ hidden: true }),
    api: async path => {
      assert.equal(path, "/api/read/models");
      return { defaultModel: "gpt-6.1-sol", defaultReasoningEffort: "xhigh", ultraReasoningEnabled: false,
        fastModeAvailability: { available: true }, fastModelAliases: { "API别名": "gpt-6.1-sol" },
        data: [{ model: "gpt-6.1-sol", requestModel: "gpt-6.1-sol",
          serviceTiers: [{ id: "priority" }], fastModeSupported: true, supportedReasoningEfforts: [
          { reasoningEffort: "xhigh" }, { reasoningEffort: "max" }, { reasoningEffort: "ultra" },
        ] }] };
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("async function loadModels("), context);
  const models = await context.loadModels(true);
  assert.deepEqual(Array.from(models[0].supportedReasoningEfforts, effort => effort.reasoningEffort), ["xhigh", "max"]);
  assert.equal(writes[0][2].version, currentModelCatalogCacheVersion);
  assert.equal(context.modelDefaults.reasoningEffort, "xhigh");
  assert.equal(writes[0][2].models[0].serviceTiers[0].id, "priority");
  assert.equal(writes[0][2].models[0].fastModeSupported, true);
  assert.equal(writes[0][2].models[0].requestModel, "gpt-6.1-sol");
  assert.equal(writes[0][2].defaults.fastModeAvailability.available, true);
  assert.equal(writes[0][2].defaults.fastModelAliases["API别名"], "gpt-6.1-sol");
  assert.equal(writes[0][2].defaults.fastModeOwner,
    JSON.stringify(["device-a", "codex:local", context.nativeConnectionVersion]));
});


test("模型目录恢复保留 Fast 元数据，缺失 Fast 或 Ultra 过滤的旧目录重新读取", async () => {
  const owner = JSON.stringify(["device-a", "codex:local", 1]);
  for (const version of [undefined, 1, 2, 3, currentModelCatalogCacheVersion]) {
    const modelCatalog = { version, loadedAt: Date.now(),
      defaults: { fastModeAvailability: { available: true }, fastModeOwner: owner,
        fastModelAliases: { "API别名": "gpt-6.1-sol" } }, models: [
      { model: "gpt-6.1-sol", requestModel: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }],
        fastModeSupported: true, supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }] },
    ] };
    const context = {
      URLSearchParams, location: { hash: "" }, session: { device: { id: "device-a" } },
      readScope: null, readGeneration: 0, sidebar: null, privateInputScope: () => "device-a",
      models: [], modelsLoadedAt: 0, modelDefaults: {}, modelCatalogCacheVersion: currentModelCatalogCacheVersion,
      readCache: { activate: async () => {}, get: async (_scope, kind) => kind === "models" ? modelCatalog : null },
      optionalCachedRead: value => value, catalogUsable: () => true,
    };
    vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
    vm.runInContext(
      sourceSection("async function prefetchReadViews(", "async function restoreReadViews(")
      + "\n"
      + sourceSection("async function restoreReadViews("),
      context
    );
    await context.restoreReadViews(context.session);
    assert.equal(context.models.length, version === currentModelCatalogCacheVersion ? 1 : 0);
    if (version === currentModelCatalogCacheVersion) {
      assert.equal(context.modelDefaults.fastModeAvailability.available, true);
      assert.equal(context.modelDefaults.fastModeOwner, owner);
      assert.equal(context.modelDefaults.fastModelAliases["API别名"], "gpt-6.1-sol");
      assert.equal(context.models[0].serviceTiers[0].id, "priority");
      assert.equal(context.models[0].requestModel, "gpt-6.1-sol");
    }
  }
});


test("Fast 环境暂不可读时复用目录重试，不清空模型；普通目录失败保留最后已确认能力", async () => {
  const calls = [], delays = [], state = { now: 1000, available: null, fail: false };
  const context = {
    models: [], modelsPromise: null, modelsLoadedAt: 0, modelsRetryAt: 0, modelDefaults: {},
    modelCatalogCacheVersion: currentModelCatalogCacheVersion, catalogFallbackMs: 604800000,
    catalogRetryMs: 10000, catalogCacheMs: 600000, catalogRefreshAheadMs: 60000,
    session: { device: { id: "device-a" }, runtime: { revision: 1 } },
    privateInputScope: () => "device-a", Date: { now: () => state.now },
    cacheDisplayData() {}, updateComposer() {}, $: () => null,
    catalogUsable: value => value.loadedAt > 0, catalogFresh: () => true, catalogNeedsRefresh: () => false,
    pageLeaving: false, document: { hidden: false }, navigator: { onLine: true },
    stopCatalogRefresh() {}, activeSkillCatalogContext: () => null, skillCatalogs: new Map(),
    catalogRefreshTimer: null, setTimeout: (_callback, delay) => { delays.push(delay); return 1; },
    refreshCachedCatalogs() {},
    api: async path => {
      calls.push(path);
      if (state.fail) throw Error("目录临时不可读");
      return { data: [{ model: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }] }],
        fastModeAvailability: { available: state.available } };
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("async function loadModels(")
    + sourceSection("function scheduleCatalogRefresh(", "function refreshCachedCatalogs("), context);
  await context.loadModels(true);
  assert.equal(context.models.length, 1);
  assert.equal(context.modelsRetryAt, 11000);
  assert.equal(delays.at(-1), 10000, "Fast 失败沿用目录调度器稍后重试");
  await context.loadModels();
  assert.deepEqual(calls, ["/api/read/models"]);
  state.available = true; state.now = 11000;
  await context.loadModels();
  assert.equal(calls.length, 2);
  assert.equal(context.modelDefaults.fastModeAvailability.available, true);
  assert.equal(context.modelsRetryAt, 0);
  state.fail = true;
  await assert.rejects(context.loadModels(true), /临时不可读/);
  assert.equal(context.modelDefaults.fastModeAvailability.available, true);
  assert.equal(context.models[0].serviceTiers[0].id, "priority");
});


function initialPageHarness({ readOnly = false, suppress = false } = {}) {
  const h = sideCreationNavigationHarness(), sidebarRead = deferred();
  const latest = { device: { id: "initial-device", createdAtMs: 1 }, readOnly,
    capabilities: { projectlessCreation: true }, };
  Object.assign(h.context, {
    session: null, selectedId: null, thread: null, sidebar: null, creating: false,
    recoveryGeneration: 0, recoveryStore: { observe: async () => null },
    sessionRecoveryReads: new WeakMap(), restorePrivateInputs: async () => {},
    restoreReadViews: async () => {}, setAuthenticationRequired() {}, restoreSmallInputRecoveries() {},
    applyWorkspaceWindowMode() { assert.equal(h.context.session, latest); }, installSessionWindowTitleSync() {},
    postPlatformMessage() {}, restoreGoalComposerDrafts() {}, setConnection() {}, openStream() {},
    startConnectionPoll() {}, recoverQuestionReceipts() {}, resolvePending() {}, drainPendingNotificationOpen() {},
    readConnectionSession: async () => latest, suppressAutomaticNewChat: suppress,
    refreshRequest: null, foregroundReadGeneration: 0, clearComposerAttachments() {},
    loadSidebar: () => sidebarRead.promise,
    shell() {
      h.context.$("#thread-title").textContent = "远程会话";
      h.context.$("#project-select-slot").hidden = true;
      h.context.updateComposer();
    },
    updateComposer() { h.prompt.disabled = readOnly || !h.context.creating && !h.context.selectedId; },
    welcomeNode: () => ({ textContent: "欢迎页" }),
  });
  h.context.location.hash = "";
  vm.runInContext([
    sourceSection("async function refreshAl", "function rec"),
    sourceSection("async function connectPage(", "function probeConnectionRecovery("),
  ].join("\n"), h.context);
  return { ...h, sidebarRead };
}


test("首次连接及恢复新建页时，慢侧栏不能阻塞标题、项目区、输入和已有草稿", async () => {
  {
    const h = initialPageHarness();
    h.context.drafts.set("$new", "尚未发送的新建草稿");
    const connection = h.context.connectPage();
    await h.settle();
    assert.equal(h.context.creating, true);
    assert.equal(h.context.$("#thread-title").textContent, "新建会话");
    assert.equal(h.context.$("#project-select-slot").hidden, false);
    assert.equal(h.prompt.disabled, false);
    assert.equal(h.prompt.value, "尚未发送的新建草稿");
    h.context.selectedId = "newer-selection";
    h.context.creating = false;
    h.context.$("#thread-title").textContent = "用户后来选择的会话";
    h.sidebarRead.resolve();
    await connection;
    assert.equal(h.context.selectedId, "newer-selection");
    assert.equal(h.context.$("#thread-title").textContent, "用户后来选择的会话");
    assert.equal(h.writes.length, 0, "初始化只能恢复页面，不能实际新建或发送会话");
  }
});


test("初始只读设备及明确禁止自动新建时保留欢迎页约束", async () => {
  for (const options of [{ readOnly: true }, { suppress: true }]) {
    const h = initialPageHarness(options);
    const connection = h.context.connectPage();
    await h.settle();
    assert.equal(h.context.creating, false);
    assert.equal(h.context.$("#project-select-slot").hidden, true);
    assert.equal(h.prompt.disabled, true);
    h.sidebarRead.resolve();
    await connection;
    assert.equal(h.writes.length, 0);
  }
});


test("服务连接变化后，旧模型读取晚到不能覆盖新目录", async () => {
  const reads = [];
  const context = {
    session: { device: { id: "model-device" }, },
    models: [], modelsPromise: null, modelsLoadedAt: 0, modelsRetryAt: 0, modelDefaults: {},
    modelCatalogCacheVersion: 1, catalogFallbackMs: 1000, catalogRetryMs: 1000,
    privateInputScope: () => "model-device", catalogUsable: () => false,
    api: (_path, payload) => { const response = deferred(); reads.push({ response, payload }); return response.promise; },
    cacheDisplayData() {}, updateComposer() {}, scheduleCatalogRefresh() {}, $: () => null,
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("async function loadModels("), context);
  const oldRead = context.loadModels(true);
  ++context.nativeConnectionVersion;
  context.modelsPromise = null;
  const newRead = context.loadModels(true);
  reads[1].response.resolve({ data: [{ model: "service-model" }], defaultModel: "service-model" });
  await newRead;
  reads[0].response.resolve({ data: [{ model: "old-connection-model" }], defaultModel: "old-connection-model" });
  await oldRead;
  assert.equal(context.models[0].model, "service-model");
  assert.equal(context.modelDefaults.model, "service-model");
  assert.equal(reads[1].payload.forceReload, true);
});


test("Claude 会话图标使用品牌色，间距仅由列表 gap 提供", async () => {
  const css = await readFile(new URL("../../assets/harness/style.css", import.meta.url), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(",").some(selector => selector.trim() === ".thread-link>.claude-session-icon"))
    .map(([, , declarations]) => declarations).join(";");
  assert.match(rules, /(?:^|;)\s*color\s*:\s*#d97757\s*(?:;|$)/);
  assert.doesNotMatch(rules, /\bmargin(?:-right)?\s*:/);
});


test("Claude 类型跟随已有会话身份，能力与 Codex 分开且新建共用单一草稿", () => {
  const context = {
    creating: true, creationBackend: "claude", creationProject: "shared-project",
    session: { capabilities: { claudeSessions: true, goalComposer: true },
      claudeAllowApprovals: true, },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function subagentsEnabled(", "function threadReadOnly("), context);
  assert.equal(context.activeBackend(), "claude");
  assert.equal(context.modelContext().projectId, "shared-project");
  assert.equal(context.subagentsEnabled(), false);
  assert.equal(context.sideThreadsEnabled(), false);
  assert.equal(context.newDraftKey("shared-project", "claude"), "$new");
  assert.equal(context.newDraftKey("shared-project", "codex"), "$new");
  context.creating = false;
  context.creationBackend = "codex";
  context.selectedId = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  assert.equal(context.activeBackend(), "claude");
  assert.equal(context.approvalsAllowed(), true);
  context.selectedId = "codex-existing";
  assert.equal(context.activeBackend(), "codex");
});
