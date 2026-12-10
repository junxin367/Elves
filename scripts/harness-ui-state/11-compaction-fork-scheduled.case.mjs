import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { messageActionState, renderMessageActions } from "../../assets/harness/message-actions.js";
import { formatDateTime, formatExactTokenCount, formatQuotaResetCompact, formatQuotaResetDetailed, formatTokenCount } from "../../assets/harness/format.js";
import {
  deferred,
  nodeVm,
  remoteSource,
  settle,
  sourceSection,
  storage,
  vm,
  wiredVm,
} from "./shared-core.mjs";
import {
  claudeSlashMenuHarness,
  composerMetricsHarness,
  independentPromptOptimizationHarness,
  lifecycle,
  queuedReceiptHarness,
  usageBarPercent,
} from "./shared-harnesses.mjs";

test("压缩只在服务答复 pending 后补读，合并重复读取，旧页结果不触发提示", async () => {
  const h = compactionBoundaryHarness(), c = h.context, id = c.selectedId;
  const record = { state: "pending", deviceId: c.session.device.id, receiptId: "original" };
  c.compactions.set(id, record);
  vm.runInContext(sourceSection("async function resolveCompactionReceipt(", "async function recoverCompaction("), c);
  let count = 0, read;
  c.api = (path, _body, _id, _signal, options) => {
    assert.equal(path, "/api/receipts/original");
    assert.equal(options.resourcePriority, "background");
    count++; read = deferred(); return read.promise;
  };
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 0);
  await c.applyCompactionReceipt(id, "original", { state: "pending" });
  const check = c.checkPendingCompactionReceipt(id);
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 1);
  c.selectedId = "other";
  read.reject(new Error("迟到的旧页读取"));
  await check;
  assert.equal(record.state, "pending");
  assert.deepEqual(h.notices, []);
  c.selectedId = id;
  const recheck = c.checkPendingCompactionReceipt(id);
  read.resolve({ requestId: "original", state: "unknown" });
  await recheck;
  assert.equal(c.compactions.get(id).state, "unknown");
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 2);
});


function compactionBoundaryHarness({ storageFails = false, reloadFails = false } = {}) {
  const calls = [], notices = [];
  const context = nodeVm.createContext({
    selectedId: "boundary-thread", thread: { id: "boundary-thread", compaction: { state: "idle" } },
    session: { device: { id: "boundary-device", createdAtMs: 1 }, capabilities: { compactionQueueSend: true } },
    compactions: new Map(), compactionVersion: 0, stopping: false, busy: false, pending: null,
    connected: true, isClaude: () => false, claudeNativeQueue: () => false, threadReadOnly: () => false,
    selectedModel: "", selectedEffort: "", modelChoiceVersion: 0,
    setSelectedModel: value => context.selectedModel = value,
    setSelectedEffort: value => context.selectedEffort = value,
    privateInputScope: value => JSON.stringify([value?.device.id, value?.device.createdAtMs]),
    currentThreadDisplay: () => ({ model: "current-model" }),
    modelIdentityMatches: (left, right) => left === right,
    randomId: () => "boundary-receipt", updateComposer() {},
    sessionStorage: {
      setItem() { if (storageFails) throw new Error("storage unavailable"); },
      removeItem() { if (storageFails) throw new Error("storage unavailable"); },
    },
    notice: (text, error) => notices.push({ text, error }),
    reloadThread: async () => { if (reloadFails) throw new Error("读取暂时失败"); },
    api: async (path, body) => {
      calls.push({ path, body });
      return { state: "completed", result: { compaction: { state: "pending" } } };
    },
  });
  nodeVm.runInContext([
    sourceSection("function normalizeCompaction(", "function compactionAdvanced("),
    sourceSection("function compactionAdvanced(", "function renderCompactionBanner("),
    sourceSection("async function applyCompactionReceipt(", "async function resolveCompactionReceipt("),
    sourceSection("function compactionModelChoice(", "function compactionEventMatches("),
    sourceSection("function compactionEventMatches("),
    `function compactContext() {
      const capabilities = { fixedThread: false };
      const pane = {
        state: {
          get thread() { return thread; },
          set thread(v) { thread = v; },
        },
        isActiveThread: () => false,
        reloadThread: () => reloadThread(),
      };
      const state = {
        get sending() { return busy; },
        get stopping() { return stopping; },
        get modelChoiceVersion() { return modelChoiceVersion; },
        get selectedModel() { return selectedModel; },
        set selectedModel(v) { setSelectedModel(v); },
        get selectedEffort() { return selectedEffort; },
        set selectedEffort(v) { setSelectedEffort(v); },
        compactingSubmit: false,
      };
      const currentThreadId = () => selectedId, activeThread = () => thread, creatingNow = () => false;
      const activePaneBackend = () => (isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex"));
      const isReadOnly = () => threadReadOnly(), isScopeValid = () => true, isDisposed = () => false;
      const hasPendingReceipt = () => Boolean(pending), receiptActivityForThread = () => null;
      ${sourceSection("  async function runSessionCompaction() {", "  function syncOwnershipButtons() {")}
      return runSessionCompaction();
    }`,
  ].join("\n"), context);
  return { context, calls, notices };
}


test("压缩边界：回执持久化失败不能留下未提交的压缩锁", async () => {
  const h = compactionBoundaryHarness({ storageFails: true });
  await h.context.compactContext();
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.compactionLocked(), false);
  assert.equal(h.context.compactions.size, 0);
  assert.equal(h.context.thread.compaction.state, "idle");
  assert.equal(h.notices.length, 1);
});


test("压缩边界：已确认请求后的读取失败不能退回送达未知", async () => {
  const h = compactionBoundaryHarness({ reloadFails: true });
  await h.context.compactContext();
  const current = h.context.currentCompaction();
  assert.equal(current.acknowledged, true);
  assert.equal(current.state, "pending");
  assert.ok(h.notices.some(notice => /读取|刷新/.test(notice.text)));
  assert.ok(h.notices.every(notice => !/未收到压缩回执/.test(notice.text)));
});


test("压缩小事件：三端只在未收到同次开始时补读，受理和排队不产生正文", async () => {
  for (const backend of ["claude", "codex", "antigravity"]) {
    for (const order of ["event-first", "receipt-first", "lost", "changed-authorization", "queued"]) {
      const { context: h } = compactionBoundaryHarness();
      const timers = [];
      let reads = 0, queueReads = 0;
      Object.assign(h, { selectionVersion: 1, reloadThread: async () => ++reads,
        setTimeout: callback => timers.push(callback), applyQueuedSendResult: () => ++queueReads });
      h.session.capabilities.compactionItemEvents = true;
      h.thread.backend = backend;
      const id = h.selectedId;
      const item = { type: "contextCompaction", id: "operation", source: "manual", completed: false };
      const emit = () => h.receiveCompactionLifecycle({ method: "item/started" }, { threadId: id, turnId: "turn", item });
      h.setCompactionState(id, { state: "pending", receiptId: "receipt", deviceId: h.session.device.id });
      const queued = order === "queued";
      const result = queued ? { threadId: id, deliveryState: "queued" } : {
        compaction: backend === "codex" ? { state: "pending", itemId: "pending-manual-context-compaction" }
          : backend === "antigravity" ? { state: "running", itemId: "operation", turnId: "turn" }
          : { state: "pending", itemId: "operation" },
        ...(backend === "claude" ? { nativeCommand: { id: "operation" } } : {}),
      };
      if (order === "event-first") emit();
      await h.applyCompactionReceipt(id, "receipt", { state: "completed", result });
      assert.equal(reads, 0, `${backend}: ${order}`);
      if (order === "receipt-first") emit();
      if (order === "changed-authorization") h.session.device.id = "new-auth";
      for (const callback of timers) callback();
      assert.equal(reads, Number(order === "lost"), `${backend}: ${order} fallback`);
      assert.equal(queueReads, Number(queued));
      if (["event-first", "receipt-first"].includes(order)) {
        assert.equal(h.currentCompaction(id).turnId, "turn");
        h.receiveCompactionLifecycle({ method: "item/completed" }, { threadId: id, turnId: "turn",
          item: { ...item, completed: true } });
        emit();
        assert.equal(h.currentCompaction(id).state, "idle", "迟到开始不能复活已完成的操作");
      }
    }
  }
});


test("正文压缩小事件：按锚点原位合并，缺轮次或锚点不猜位置，自动完成不影响执行锁", async () => {
  const loaded = await loadHarnessAppSource();
  let renders = 0, lifecycle = 0, unappliedDispatches = 0;
  const ctx = wiredVm.createContext({
    session: { device: { id: "dev-1", createdAtMs: 1 } },
    privateInputScope: () => "scope-1",
    appearance: { liveThreadCacheLimit: 4 },
    liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
    completedItem: i => i?.completed === true,
    normalizeDisplayedTurnItems: items => Array.isArray(items) ? items : [],
    normalizeDisplayedUserMessage: item => item,
    mergeItemProjection: (previous, item) => previous?.completed ? previous : item,
    enrichTurnTranscriptEvents: t => t,
    receiveCompactionLifecycle: () => ++lifecycle,
    getSubscribedConversationPanes: threadId => threadId === "thread" ? [mockPane] : []
  });
  const mockPane = {
    mode: "main",
    disposed: false,
    state: {
      thread: { id: "thread" },
      turns: new Map([["turn", { id: "turn", status: "completed", items: [{ id: "answer" }, { id: "next" }] }]]),
      historyInitialized: true
    },
    handleBusEvent(packet) {
      if (packet?.kind === "anchoredCompaction") {
        if (packet.applied) ++renders;
        else ++unappliedDispatches;
      }
    }
  };
  ctx.dispatchToSubscribedPanes = (threadId, handler) => {
    const panes = ctx.getSubscribedConversationPanes(threadId);
    for (const pane of panes) handler(pane);
    return { deliveredPanes: panes, mainDelivered: panes.length > 0, errors: [] };
  };
  const liveApi = wiredVm.runInContext(
    `(() => {\n${loaded.moduleText("features/conversation/live-store.js")}\n${loaded.moduleText("features/conversation/live-ingest.js")}\n${sourceSection("function dispatchBusEvent(", "function receiveClaudeHistory(")}\n${sourceSection("function applyAnchoredCompactionsEvent(", "function receive(")}\nreturn { putLiveThreadStore, getLiveThreadStore, applyAnchoredCompactionsEvent };\n})()`,
    ctx
  );
  liveApi.putLiveThreadStore("scope-1", "thread", {
    thread: { id: "thread" },
    turns: [{ id: "turn", status: "completed", items: [{ id: "answer" }, { id: "next" }] }],
    hydrated: true,
    syncState: "live"
  });
  const start = { turnId: "turn", afterItemId: "answer", item: { type: "contextCompaction", id: "op", completed: false } };
  const checkpoint = { turnId: "turn", item: { type: "contextCompaction", id: "checkpoint", completed: true, beforeItemId: "next" } };
  assert.equal(liveApi.applyAnchoredCompactionsEvent("wrong", [start], { method: "remote/resync" }, {}, new Set()), false);
  assert.equal(liveApi.applyAnchoredCompactionsEvent("thread", [start, { ...start, afterItemId: "absent" }], { method: "remote/resync" }, {}, new Set()), false);
  assert.equal(liveApi.applyAnchoredCompactionsEvent("thread", [{ ...start, turnId: "missing" }], { method: "remote/resync" }, {}, new Set()), false);
  assert.equal(renders, 0, "整批定位成功前不改正文");
  assert.equal(unappliedDispatches, 2, "无法定位的锚点必须通过事件总线通知该线程订阅面板补拉");
  assert.equal(liveApi.getLiveThreadStore("scope-1", "thread").syncState, "stale", "无法定位的锚点必须将 liveStore 标脏");
  assert.equal(liveApi.applyAnchoredCompactionsEvent("thread", [start], { method: "remote/resync" }, {}, new Set()), true);
  assert.equal(renders, 1, "锚点定位成功后经事件总线通知订阅面板刷新");
  assert.equal(liveApi.applyAnchoredCompactionsEvent("thread", [checkpoint, checkpoint], { method: "remote/resync" }, {}, new Set()), true);
  assert.equal(renders, 2);
  assert.deepEqual(Array.from(liveApi.getLiveThreadStore("scope-1", "thread").turns.get("turn").items, i => i.id), ["answer", "op", "checkpoint", "next"]);
  assert.equal(lifecycle, 1);
});


test("压缩小事件：原生开始后迟到的未知回执、旧轮次结束都不能撤销真实开始", async () => {
  const { context: h } = compactionBoundaryHarness();
  const id = h.selectedId;
  h.setCompactionState(id, { state: "pending", receiptId: "receipt", itemId: "pending-manual-context-compaction" });
  const item = { type: "contextCompaction", id: "live", remoteCompactionLifecycle: true };
  const notify = source => h.receiveCompactionLifecycle({ method: "item/started" },
    { threadId: id, turnId: "turn", item: { ...item, source } });
  notify("automatic");
  assert.equal(h.currentCompaction(id).state,"pending");
  notify("manual");
  await h.applyCompactionReceipt(id, "receipt", { state: "unknown" });
  h.receiveCompactionLifecycle({ method: "turn/completed" }, { threadId: id, turn: { id: "turn", items: [] } });
  assert.equal(h.currentCompaction(id).state, "running");
  assert.equal(h.currentCompaction(id).receiptId, "receipt");
});


test("压缩边界：授权变化后的迟到回执不能清除新授权的模型选择", async () => {
  const h = compactionBoundaryHarness();
  h.context.isClaude = () => true;
  h.context.selectedModel = "selected-model";
  h.context.api = async () => {
    h.context.session = { device: { id: "another-device", createdAtMs: 2 } };
    h.context.compactions.clear();
    return { state: "completed", result: { deliveryState: "queued", queuedMessages: [] } };
  };
  await h.context.compactContext();
  assert.equal(h.context.selectedModel, "selected-model");
  assert.equal(h.context.compactions.size, 0);
  assert.deepEqual(h.notices, []);
});


test("压缩边界：上一轮迟到的完成事件不能解除新请求的回执锁", () => {
  for (const [turnId, itemId] of [["old-turn", "old-compact"], ["older-turn", "older-compact"]]) {
    for (const placeholder of [null, "pending-manual-context-compaction"]) {
      const h = compactionBoundaryHarness();
      h.context.compactions.set("boundary-thread", { state: "pending", receiptId: "new-receipt",
        baselineTurnId: "old-turn", baselineItemId: "old-compact", turnId: null, itemId: placeholder });
      h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
        threadId: "boundary-thread", turnId,
        item: { id: itemId, type: "contextCompaction", source: "manual", completed: true },
      });
      assert.equal(h.context.currentCompaction().state, "pending");
      assert.equal(h.context.currentCompaction().receiptId, "new-receipt");
    }
  }
});


test("压缩边界：服务端明确拒绝的回执保留原模型选择", async () => {
  const h = compactionBoundaryHarness();
  h.context.isClaude = () => true;
  h.context.selectedModel = "rejected-model";
  h.context.api = async () => ({ state: "failed", result: { notSent: true, message: "模型切换未通过" } });
  await h.context.compactContext();
  assert.equal(h.context.selectedModel, "rejected-model");
  assert.equal(h.context.compactionLocked(), false);
  assert.equal(h.notices[0].text, "模型切换未通过");
});


test("压缩边界：代理故障和明确未知不能解除回执锁，明确未提交可以解除", async () => {
  for (const [failure, expected] of [
    [{ code: 502 }, "unknown"],
    [{ code: 409, outcomeUnknown: true }, "unknown"],
    [{ code: 503, notSubmitted: true }, "idle"],
  ]) {
    const h = compactionBoundaryHarness();
    h.context.api = async () => { throw Object.assign(new Error("请求异常"), failure); };
    await h.context.compactContext();
    assert.equal(h.context.currentCompaction().state, expected);
    assert.equal(h.context.compactionLocked(), expected === "unknown");
  }
});


test("Claude 压缩与发送消息一样触发所选模型切换，选择未变化时不带多余设置", async () => {
  const calls = [], notices = [];
  const context = nodeVm.createContext({
    isClaude: () => true, selectedModel: "", selectedEffort: "", modelChoiceVersion: 0, selectedId: "claude-thread",
    setSelectedModel: value => (context.selectedModel = value), setSelectedEffort: value => (context.selectedEffort = value),
    currentThreadDisplay: () => ({ model: "claude-opus-5-5", reasoningEffort: "xhigh" }),
    modelIdentityMatches: (left, right) => !!left && !!right && left === right,
    stopping: false, busy: false, pending: null, connected: true, thread: { id: "claude-thread", compaction: {} },
    threadReadOnly: () => false, compactionLocked: () => false, normalizeCompaction: value => value || {},
    randomId: () => "receipt-1", session: { device: { id: "device-1" } }, compactions: new Map(),
    privateInputScope: value => JSON.stringify([value?.device.id, value?.device.createdAtMs]),
    setCompactionState() {}, updateComposer() {}, rememberThreadDisplay() {}, notice: (message, error) => notices.push([message, error]),
    applyCompactionReceipt: async () => {},
    api: async (path, body) => { calls.push([path, body]); return { state: "completed", result: { ok: true } }; }
  });
  nodeVm.runInContext([
    sourceSection("function compactionModelChoice(", "function compactionEventMatches("),
    `function compactContext() {
      const capabilities = { fixedThread: false };
      const pane = {
        state: {
          get thread() { return thread; },
          set thread(v) { thread = v; },
        },
        isActiveThread: () => false,
        patchThread(patch) { thread = { ...thread, ...patch }; return true; },
        reloadThread: () => Promise.resolve(),
      };
      const state = {
        get sending() { return busy; },
        get stopping() { return stopping; },
        get modelChoiceVersion() { return modelChoiceVersion; },
        get selectedModel() { return selectedModel; },
        set selectedModel(v) { setSelectedModel(v); },
        get selectedEffort() { return selectedEffort; },
        set selectedEffort(v) { setSelectedEffort(v); },
        compactingSubmit: false,
      };
      const currentThreadId = () => selectedId, activeThread = () => thread, creatingNow = () => false;
      const activePaneBackend = () => (isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex"));
      const isReadOnly = () => threadReadOnly(), isScopeValid = () => true, isDisposed = () => false;
      const hasPendingReceipt = () => Boolean(pending), receiptActivityForThread = () => null;
      const claudeNativeQueue = () => false;
      ${sourceSection("  async function runSessionCompaction() {", "  function syncOwnershipButtons() {")}
      return runSessionCompaction();
    }`,
  ].join("\n"), context);
  const run = async (state = {}) => {
    calls.length = 0;
    Object.assign(context, { selectedModel: "", selectedEffort: "", modelChoiceVersion: 0, isClaude: () => true }, state);
    await context.compactContext();
    return calls.at(-1)?.[1];
  };
  // 没有本地选择：普通压缩，不带模型，服务端不会因模型目录不可用而阻断。
  assert.deepEqual({ ...await run() }, { threadId: "claude-thread" });
  // 选了 haiku：随压缩请求带上模型和深度；送达后清掉本地覆盖值，交给原生设置状态展示。
  assert.deepEqual({ ...await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "high" }) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "high" });
  assert.equal(context.selectedModel, "");
  assert.equal(context.selectedEffort, "");
  // 选择与会话当前设置相同：不发切换，也不清除选择。
  assert.deepEqual({ ...await run({ selectedModel: "claude-opus-5-5", selectedEffort: "xhigh" }) }, { threadId: "claude-thread" });
  // 只改思考深度。
  assert.deepEqual({ ...await run({ selectedEffort: "max" }) }, { threadId: "claude-thread", reasoningEffort: "max" });
  // 换模型时深度一并带上，即使数值恰好与旧模型当前深度相同，避免服务端按“换模型即清空深度”处理。
  assert.deepEqual({ ...await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "xhigh" }) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "xhigh" });
  // 非 Claude 不带模型字段。
  assert.deepEqual({ ...await run({ selectedModel: "gpt-x", isClaude: () => false }) }, { threadId: "claude-thread" });
  // 请求期间菜单又做了新选择：迟到回执不能清掉新选择。
  context.api = async (path, body) => {
    calls.push([path, body]);
    context.modelChoiceVersion += 1; context.selectedModel = "claude-sonnet-5-5";
    return { state: "completed", result: { ok: true } };
  };
  await run({ selectedModel: "claude-haiku-5-5" });
  assert.equal(context.selectedModel, "claude-sonnet-5-5");
  // 服务端拒绝切换：提示原因、不清除选择，压缩状态回到空闲，不会静默按旧模型压缩。
  context.api = async () => { throw Object.assign(new Error("所选模型未在当前 Claude 的可用模型列表中"), { code: 400 }); };
  context.compactions.set("claude-thread", { receiptId: "receipt-1", state: "pending" });
  Object.assign(context, { selectedModel: "claude-haiku-5-5", selectedEffort: "", modelChoiceVersion: 0, isClaude: () => true });
  await context.compactContext();
  assert.equal(context.selectedModel, "claude-haiku-5-5");
  assert.deepEqual(notices.at(-1), ["所选模型未在当前 Claude 的可用模型列表中", true]);

  // Antigravity 与 Claude 一致：压缩前透传新选模型与思考深度，空闲受理后同步 thread 模型避免清空覆盖时闪回旧模型；
  // 执行中入队（deliveryState: "queued"）不提前改写当前轮模型，待出队开始压缩时经 thread/settings/updated 更新。
  context.selectedId = "antigravity-thread";
  context.thread = { id: "antigravity-thread", model: "gemini-4-neon", reasoningEffort: "medium", compaction: {} };
  context.currentThreadDisplay = () => context.thread;
  context.isClaude = () => false;
  context.isAntigravity = () => true;
  context.api = async (path, body) => {
    calls.push([path, body]);
    return { state: "completed", result: { ok: true, model: "gemini-4-pro", reasoningEffort: "high" } };
  };
  calls.length = 0;
  Object.assign(context, { selectedModel: "gemini-4-pro", selectedEffort: "high", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread", model: "gemini-4-pro", reasoningEffort: "high" });
  assert.equal(context.thread.model, "gemini-4-pro");
  assert.equal(context.thread.reasoningEffort, "high");
  assert.equal(context.selectedModel, "");
  assert.equal(context.selectedEffort, "");

  // 入队压缩不提前篡改正在运行轮次的 thread.model。
  context.api = async (path, body) => {
    calls.push([path, body]);
    return { state: "completed", result: { ok: true, deliveryState: "queued" } };
  };
  calls.length = 0;
  Object.assign(context, { selectedModel: "gemini-4-flash", selectedEffort: "low", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread", model: "gemini-4-flash", reasoningEffort: "low" });
  assert.equal(context.thread.model, "gemini-4-pro", "入队压缩尚未执行，不应提前改写当前活跃轮次模型");

  // Codex 仍不透传 model/reasoningEffort。
  context.isAntigravity = () => false;
  calls.length = 0;
  Object.assign(context, { selectedModel: "gpt-6", selectedEffort: "xhigh", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread" });
});


async function nativeProjectMenuFixture() {
  const source = await loadHarnessAppSource();
  const id = `elves-project-${"a".repeat(64)}`, calls = [], notices = [];
  let pending = { projectId: id, requestId: "request-a" };
  const context = {
    session: { device: { id: "desktop-a" }, readOnly: false }, selectionVersion: 1,
    sidebar: { projects: [{ id }] }, document: { documentElement: { dataset: {} } },
    window: { addEventListener() {} },
    privateInputScope: value => value?.device?.id || null,
    __ELVES_CLIENT__: { projectNavigation: async acknowledge => {
      calls.push(acknowledge ? "acknowledge" : "read");
      if (acknowledge === pending?.requestId) pending = null;
      return pending;
    } },
    loadSidebar: async () => { calls.push("sidebar"); },
    showConversationPage: () => calls.push("conversation"),
    showWelcome: () => { calls.push("retain-draft"); context.selectionVersion++; },
    startNewChat: async project => { calls.push(project); context.selectionVersion++; },
    notice: message => notices.push(message),
  };
  rawVm.createContext(context);
  wiredVm.runInContext(source.moduleText("features/session/native-projects.js"), context);
  return { context, calls, notices, id, pending: () => pending };
}


test("原生添加文件夹先刷新并选择项目，再确认请求；不发送消息", async () => {
  const h = await nativeProjectMenuFixture();
  await h.context.openPendingNativeProject();
  assert.deepEqual(h.calls, ["read", "sidebar", "conversation", "retain-draft", h.id, "acknowledge"]);
  assert.equal(h.pending(), null);
  assert.deepEqual(h.notices, []);
});


test("文件夹读取期间用户切换会话取消旧跳转，授权变化保留待处理请求", async () => {
  for (const changed of ["selection", "authorization"]) {
    const h = await nativeProjectMenuFixture();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    h.context.loadSidebar = () => held;
    const pending = h.context.openPendingNativeProject();
    await new Promise(resolve => setImmediate(resolve));
    if (changed === "selection") h.context.selectionVersion++;
    else h.context.session = { device: { id: "desktop-b" }, readOnly: false };
    release();
    await pending;
    assert.ok(!h.calls.includes("conversation"));
    assert.equal(h.pending() === null, changed === "selection");
    assert.deepEqual(h.notices, []);
  }
});


test("只读及独立会话窗口不消费主窗口菜单选择", async () => {
  for (const disabled of ["readonly", "session-window"]) {
    const h = await nativeProjectMenuFixture();
    if (disabled === "readonly") h.context.session.readOnly = true;
    else h.context.document.documentElement.dataset.sessionWindow = "true";
    await h.context.openPendingNativeProject();
    assert.deepEqual(h.calls, []);
    assert.ok(h.pending());
  }
});


test("回复更多菜单只在可分支的已结束主会话回复上生成，并绑定所属轮次", () => {
  const forks = [];
  const node = (tag = "div", className = "") => ({
    tag, className, children: [], attributes: {}, isConnected: true,
    classList: { add() {} }, setAttribute(key, value) { this.attributes[key] = value; },
    querySelector: () => null,
    append(...values) { for (const value of values) { value.parent = this; this.children.push(value); } },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(value => value !== this); this.isConnected = false; },
    ownerDocument: { createElement: tag => node(tag) },
  });
  const root = node(), item = { id: "reply", type: "agentMessage", status: "completed" };
  const options = { threadId: "main", turnId: "old-turn", completed: true, forkSupported: true };
  const callbacks = { icon: () => node("svg"), copy() {}, fork: turn => forks.push(turn) };
  renderMessageActions(root, item, options, callbacks);
  const more = root.messageActionBinding.more;
  assert.equal(more.attributes["aria-haspopup"], "menu");
  assert.equal(more.menuOptions[0].label, "分支到新聊天");
  more.menuOptions[0].action();
  assert.deepEqual(forks, ["old-turn"]);
  renderMessageActions(root, item, { ...options, forkSupported: false }, callbacks);
  assert.equal(root.messageActionBinding.more, undefined, "侧边不创建 disabled 分支占位");
  assert.equal(messageActionState({ item, ...options, forkDisabled: true }).forkDisabled, true);
  assert.equal(messageActionState({ item: { type: "userMessage" }, ...options }).canFork, false);
});


test("分支能力只属于持久 Codex 主会话，侧边、子智能体和其他实例直接隐藏", () => {
  const c = vm.createContext({
    selectedId: "main", creating: false, thread: { id: "main", viewKind: "main", capabilities: { forkThread: true } },
    relatedSessionView: null, relatedThreadViews: new Map(), normalizeRelatedView: value => value,
    isClaude: () => false, threadReadOnly: () => false,
  });
  vm.runInContext(sourceSection("function threadForkAllowed(", "function threadReadOnly("), c);
  assert.equal(c.threadForkAllowed(), true);
  for (const flags of [{ viewKind: "side" }, { viewKind: "subagent" }, { ephemeral: true }, { capabilities: {} }]) {
    const original = c.thread;
    c.thread = { ...original, ...flags };
    assert.equal(c.threadForkAllowed(), false);
    c.thread = original;
  }
  c.relatedSessionView = { threadId: "main", kind: "side" };
  assert.equal(c.threadForkAllowed(), false);
  c.relatedSessionView = null; c.relatedThreadViews.set("main", { kind: "side" });
  assert.equal(c.threadForkAllowed(), false);
  c.relatedThreadViews.clear(); c.isClaude = () => true;
  assert.equal(c.threadForkAllowed(), false);
  c.isClaude = () => false; c.threadReadOnly = () => true;
  assert.equal(c.threadForkAllowed(), false);
});


test("输入区斜杠菜单统一移除 /fork 分支项，主会话与侧边均不展示，侧边继续移除目标", () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  c.creating = false; c.selectedId = "main"; c.globalSkillChoices = [];
  c.threadForkAllowed = () => true; c.forkAvailable = () => true;
  // Codex 与 Antigravity 主会话即使开放回复下方分支能力，输入区 `/` 菜单也不再提供 fork 命令
  for (const [backend, expected] of [
    ["codex", ["compact", "goal", "promptOptimize"]],
    ["antigravity", ["compact", "promptOptimize"]]
  ]) {
    c.activeBackend = () => backend;
    h.prompt.value = "/"; h.prompt.selectionStart = h.prompt.selectionEnd = 1;
    assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), expected);
    for (const query of ["/fork", "/分支", "/分支到新聊天", "/在新聊天"]) {
      h.prompt.value = query; h.prompt.selectionStart = h.prompt.selectionEnd = query.length;
      assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), [], `${backend} 输入区不得再命中 ${query}`);
    }
  }
  c.activeBackend = () => "codex";
  c.threadForkAllowed = () => false; c.serviceSideThread = () => true; c.temporarySideThread = () => true;
  h.prompt.value = "/"; h.prompt.selectionStart = h.prompt.selectionEnd = 1;
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["compact", "promptOptimize"]);
  const tools = independentPromptOptimizationHarness("codex");
  tools.context.serviceSideThread = () => true; tools.context.temporarySideThread = () => true; tools.context.updateComposer();
  assert.equal(tools.add.menuOptions.some(option => option.value === "goal"), false);
  c.temporarySideThread = () => false;
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["compact", "goal", "promptOptimize"]);
  tools.context.temporarySideThread = () => false; tools.context.updateComposer();
  assert.equal(tools.add.menuOptions.some(option => option.value === "goal"), true);
});


function installForkReceiptHarness(h) {
  const c = h.context, selections = [], focused = [];
  Object.assign(c, {
    threadForkAllowed: () => true, validRelatedThreadId: id => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id),
    closeComposerMenus() {}, loadSidebar: async () => { h.refreshes.push("sidebar"); },
    selectThread: async id => { selections.push(id); c.selectedId = id; },
    $: () => ({ focus: () => focused.push(c.selectedId) }),
  });
  vm.runInContext(sourceSection("function forkAvailable("), c);
  return { c, selections, focused, result: {
    ok: true, status: "created", sourceThreadId: "main", threadId: "fork-new", conversationId: "fork-new",
  } };
}


test("分支创建只提交一次，不发送旧消息，成功后打开新会话并聚焦，保留源草稿", async () => {
  const h = queuedReceiptHarness(), { c, selections, focused, result } = installForkReceiptHarness(h);
  const original = h.draft.text;
  const request = c.forkThread("old-turn");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, "/api/action/forkThread");
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests[0].payload)), { threadId: "main", turnId: "old-turn" });
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).action, "forkThread");
  await c.forkThread();
  assert.equal(h.requests.length, 1);
  h.receipt(0, "completed", result); await request;
  assert.deepEqual(selections, ["fork-new"]); assert.deepEqual(focused, ["fork-new"]);
  assert.equal(h.draft.text, original);
  assert.equal(h.clearedDrafts.length, 0);
  await c.openForkResult({ payload: { threadId: "main" }, deviceId: c.session.device.id,
    operationScope: c.privateInputScope(c.session), selectionToken: c.selectionToken },
  { ...result, permissionWarning: "分支已创建，权限保存失败" });
  assert.ok(h.notices.some(value => value.error && value.message.includes("权限保存失败")));
});


test("分支结果未知或刷新后只查原回执，切换会话和授权后不强制跳转", async () => {
  const h = queuedReceiptHarness(), { c, selections, result } = installForkReceiptHarness(h);
  const operation = c.forkThread();
  h.receipt(0, "unknown", { outcomeUnknown: true, message: "创建结果待核对" }); await operation;
  assert.ok(c.pending);
  const restored = queuedReceiptHarness({ disk: h.disk });
  const next = installForkReceiptHarness(restored);
  assert.equal(next.c.pending.action, "forkThread", "分支回执在页面重开后有效");
  next.c.selectedId = "another"; next.c.selectionToken = "selected-b";
  const check = next.c.resolvePending();
  assert.match(restored.requests[0].path, /^\/api\/receipts\//);
  restored.receipt(0, "completed", result); await check;
  assert.equal(next.c.pending, null);
  assert.deepEqual(next.selections, []);
  assert.equal(next.c.selectedId, "another");
  assert.equal(restored.clearedDrafts.length, 0);
  assert.deepEqual(selections, []);
  const stale = queuedReceiptHarness(), old = installForkReceiptHarness(stale);
  const request = old.c.forkThread();
  old.c.session = { device: { id: "new-device", createdAtMs: 2 } };
  stale.receipt(0, "completed", result); await request;
  assert.deepEqual(old.selections, []);
});


test("分支回执串会话时保留原请求，不导航、不重新创建", async () => {
  const h = queuedReceiptHarness(), { c, selections, result } = installForkReceiptHarness(h);
  const operation = c.forkThread();
  h.receipt(0, "completed", { ...result, sourceThreadId: "foreign" });
  await operation;
  assert.ok(c.pending);
  assert.deepEqual(selections, []);
  assert.equal(h.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
  if (h.requests[1]) {
    h.receipt(1, "unknown", { outcomeUnknown: true });
    await new Promise(setImmediate);
  }
});


test("AGY 主会话按 ACP session/fork 能力开放分支，受运行/压缩/审批门控并按实例同步能力", () => {
  const mainPane = {
    mode: "main",
    state: {
      thread: {
        id: "antigravity-main-1",
        nativeId: "native-1",
        backend: "antigravity",
        instanceId: "antigravity:local",
        viewKind: "main",
        capabilities: { forkThread: false, forkHistory: false },
        nativeCapabilities: { goal: false, compact: true, fork: null }
      }
    }
  };
  const c = vm.createContext({
    selectedId: "antigravity-main-1",
    creating: false,
    get thread() { return mainPane.state.thread; },
    set thread(v) { mainPane.state.thread = v; },
    relatedSessionView: null,
    relatedThreadViews: new Map(),
    normalizeRelatedView: value => value,
    isClaude: () => false,
    threadReadOnly: () => false,
    getConversationPanesForThread: id => (id === mainPane.state.thread?.id ? [mainPane] : []),
    readMainSessionState: () => ({
      selectedId: c.selectedId,
      creating: c.creating,
      thread: mainPane.state.thread,
      turns: c.turns
    }),
    connected: true,
    busy: false,
    stopping: false,
    pending: null,
    turns: new Map([["t1", { id: "t1", status: "completed" }]])
  });
  vm.runInContext([
    sourceSection("function threadForkAllowed(", "function threadOwnedElsewhere("),
    sourceSection("function forkAvailable(", "function validForkResult(")
  ].join("\n"), c);

  // 1) 未宣告 fork 能力时不开放；收到同实例探测结果后同步启用（1.5.27 保持 forkHistory=false，1.5.28 同步开放 forkHistory=true）
  assert.equal(c.threadForkAllowed(), false);
  assert.equal(c.threadForkHistoryAllowed(), false);
  assert.equal(c.syncAntigravityForkCapability("antigravity:wsl:other", true), false, "跨实例探测结果不得串改当前实例");
  assert.equal(c.threadForkAllowed(), false);
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true), true);
  assert.equal(c.threadForkAllowed(), true);
  assert.equal(c.forkAvailable(), true);
  assert.equal(c.threadForkHistoryAllowed(), false, "旧版未声明 forkHistory 时禁止较早历史轮次分支");
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true, true), true);
  assert.equal(c.threadForkHistoryAllowed(), true, "1.5.28+ 声明 forkHistory=true 后应同步开放历史轮次分支");
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true, false), true);
  assert.equal(c.threadForkHistoryAllowed(), false, "降级声明 forkHistory=false 后应收回历史轮次分支");

  // 1b) 分批乱序到达：先收到 forkHistory=true、再收到 fork=true 时，不得把 forkHistory 永久锁死在 false
  mainPane.state.thread = {
    ...mainPane.state.thread,
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null }
  };
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", undefined, true), true);
  assert.equal(mainPane.state.thread.nativeCapabilities.forkHistory, true);
  assert.equal(c.threadForkHistoryAllowed(), false, "fork 尚未就绪前保持关闭");
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true), true);
  assert.equal(c.threadForkAllowed(), true);
  assert.equal(c.threadForkHistoryAllowed(), true, "随后收到 fork=true 后应根据已保存的 nativeCapabilities.forkHistory 开放历史轮次分支");
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", false), true);
  assert.equal(c.threadForkHistoryAllowed(), false, "fork 变为 false 时必须同步收回 forkHistory");
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true), true);
  assert.equal(c.threadForkHistoryAllowed(), true, "fork 恢复 true 时应继续保持历史轮次分支可用");

  // 2) AGY 运行中、被动唤醒、压缩中、存在审批或存在进行中轮次时，forkAvailable 必须返回 false
  mainPane.state.thread = { ...mainPane.state.thread, status: { type: "active" } };
  assert.equal(c.forkAvailable(), false);
  mainPane.state.thread = { ...mainPane.state.thread, status: { type: "idle" }, passiveActiveTurnId: "t2" };
  assert.equal(c.forkAvailable(), false);
  mainPane.state.thread = { ...mainPane.state.thread, passiveActiveTurnId: null, compaction: { state: "running" } };
  assert.equal(c.forkAvailable(), false);
  mainPane.state.thread = { ...mainPane.state.thread, compaction: { state: "idle" }, requests: [{ id: "req-1" }] };
  assert.equal(c.forkAvailable(), false);
  mainPane.state.thread = { ...mainPane.state.thread, requests: [] };
  c.turns = new Map([["t1", { id: "t1", status: "inProgress" }]]);
  assert.equal(c.forkAvailable(), false);
  c.turns = new Map([["t1", { id: "t1", status: "completed" }]]);
  assert.equal(c.forkAvailable(), true);

  // 3) 子智能体、外部占用只读、无 nativeId 或 nativeId 为 undefined 时禁止开放分支
  mainPane.state.thread = { ...mainPane.state.thread, nativeId: "", capabilities: { forkThread: false, forkHistory: false }, nativeCapabilities: { fork: null } };
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true), true);
  assert.equal(mainPane.state.thread.capabilities.forkThread, false, "尚无 nativeId 时不得误开 forkThread");
  mainPane.state.thread = { id: "antigravity-main-1", backend: "antigravity", instanceId: "antigravity:local", viewKind: "main", capabilities: { forkThread: false, forkHistory: false }, nativeCapabilities: { fork: null } };
  assert.equal(c.syncAntigravityForkCapability("antigravity:local", true), true);
  assert.equal(mainPane.state.thread.capabilities.forkThread, false, "缺失 nativeId（undefined）时不得误开 forkThread");
  mainPane.state.thread = { ...mainPane.state.thread, nativeId: "native-1", viewKind: "subagent", capabilities: { forkThread: true, forkHistory: false } };
  assert.equal(c.threadForkAllowed(), false);
});

test("AGY 分批收到 thread/settings/updated（forkHistory 与 fork 乱序到达）时仍正确开放历史轮次分支", async () => {
  const { mergeThreadMetaEvent } = await import("../../assets/harness/features/conversation/session-model.js");
  const baseThread = {
    id: "antigravity-main-split",
    nativeId: "native-split-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "main",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null }
  };
  // 1) session-model.js：先到 forkHistory=true，再到 fork=true，再撤回 fork=false
  const step1 = mergeThreadMetaEvent(baseThread, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { forkHistory: true }
  });
  assert.equal(step1.nativeCapabilities.forkHistory, true);
  assert.equal(step1.capabilities.forkHistory, false, "fork 尚未就绪前 forkHistory 保持 false");
  const step2 = mergeThreadMetaEvent(step1, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: true }
  });
  assert.equal(step2.capabilities.forkThread, true);
  assert.equal(step2.capabilities.forkHistory, true, "session-model 收到后续 fork=true 时应结合已保存 forkHistory 开放历史分支");
  const step3 = mergeThreadMetaEvent(step2, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: false }
  });
  assert.equal(step3.capabilities.forkThread, false);
  assert.equal(step3.capabilities.forkHistory, false, "fork 降级为 false 时必须收回 forkHistory");

  // 2) live-ingest.js：同步验证后台 liveStore 接收分批 thread/settings/updated
  const loaded = await loadHarnessAppSource();
  const liveCtx = wiredVm.createContext({
    Map, Set, Date, Array, Object, Number, String, Boolean, JSON, Math,
    appearance: { liveThreadCacheLimit: 4 },
    liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
    completedItem: i => i?.completed === true,
    normalizeDisplayedTurnItems: items => Array.isArray(items) ? items : [],
    mergeItemProjection: (prev, item) => prev?.completed ? prev : item,
    normalizeDisplayedUserMessage: item => item,
    enrichTurnTranscriptEvents: t => t,
    receiveCompactionLifecycle: () => {}
  });
  const liveMod = wiredVm.runInContext(
    `(() => {\n${loaded.moduleText("features/conversation/live-store.js")}\n${loaded.moduleText("features/conversation/live-ingest.js")}\nreturn { putLiveThreadStore, getLiveThreadStore, ingestBackgroundThreadEvent };\n})()`,
    liveCtx
  );
  liveMod.putLiveThreadStore("scope-split", baseThread.id, {
    thread: JSON.parse(JSON.stringify(baseThread)),
    turns: [],
    hydrated: true,
    syncState: "live"
  });
  liveMod.ingestBackgroundThreadEvent("scope-split", { method: "thread/settings/updated" }, {
    threadId: baseThread.id,
    nativeCapabilities: { forkHistory: true }
  });
  assert.equal(liveMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkHistory, false);
  liveMod.ingestBackgroundThreadEvent("scope-split", { method: "thread/settings/updated" }, {
    threadId: baseThread.id,
    nativeCapabilities: { fork: true }
  });
  assert.equal(liveMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkThread, true);
  assert.equal(liveMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkHistory, true, "live-ingest 收到后续 fork=true 时必须开放 forkHistory");
});


test("AGY 正文渲染（forkHistory=false）仅在最后一条已结束回复生成 ⋯ 分支菜单，较早历史与运行中不生成", () => {
  const makeNode = (tag = "div", className = "", text = "") => {
    const attrs = {};
    const node = {
      tag, className, textContent: text == null ? "" : String(text),
      children: [], dataset: {}, style: {},
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector: () => null,
      querySelectorAll: () => [],
      classList: {
        add(c) { node.className = `${node.className} ${c}`.trim(); },
        contains(c) { return String(node.className).split(/\s+/).includes(c); }
      }
    };
    return node;
  };

  const runScenario = ({ backend, capabilities, turns, active = false }) => {
    const root = Object.assign(makeNode("div", "messages"), { scrollHeight: 0, scrollTop: 0, clientHeight: 400 });
    const actionsByItem = new Map();
    const forkCalls = [];
    const threadId = backend === "antigravity" ? "antigravity-render-fork" : "codex-render-fork";
    const thread = { id: threadId, backend, viewKind: "main", capabilities };
    const turnMap = new Map(turns.map(t => [t.id, t]));
    const pane = {
      mode: "main",
      root,
      threadId,
      turns: turnMap,
      followMessages: true,
      sessionPlan: null,
      creating: false,
      thread,
      capabilities: { allowFork: true, allowEdit: true },
      renderedItems: new Map(),
      renderedTurns: new Map(),
      renderedActivities: new Map(),
      historyCursor: null,
      historyError: "",
      historyInitialized: true,
      backend,
      getSortedTurns: () => turns,
      isActiveThread: () => active,
      compactionLocked: () => false,
      isReadOnly: () => false,
    };
    const ctx = rawVm.createContext({
      document: { createElement: tag => makeNode(tag) },
      element: makeNode,
      icon: name => makeNode("span", `ui-icon icon-${name}`),
      readMainSessionState: () => ({ selectedId: threadId, creating: false, thread }),
      currentThreadDisplay: () => thread,
      privateInputScope: () => "scope-fork",
      session: { device: { id: "dev-1", createdAtMs: 1 } },
      selectThread() {},
      scheduleMermaidBlocks() {},
      visibleMessageAnchor: () => null,
      relatedSessionView: null,
      visibleTaskTurn: t => t,
      computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
      loadMessageSkillChoices() {},
      reconcileChildren: (parent, next) => { parent.children = [...next]; },
      syncActivityTimer() {},
      threadInlineErrorNotice: () => null,
      finalMessageIndex: t => {
        for (let i = (t.items || []).length - 1; i >= 0; i--) {
          if (t.items[i].type === "agentMessage") return i;
        }
        return -1;
      },
      historyGapIndex: () => -1,
      userMessageHasSkills: () => false,
      subagentsEnabled: () => false,
      itemMediaReadVersion: () => 0,
      markdownRenderVersion: 0,
      skillRenderVersion: 0,
      renderItem: item => makeNode("div", `item-${item.type}`),
      renderMessageActions(_node, item, options, callbacks) {
        actionsByItem.set(item.id, { options, callbacks });
      },
      renderEditedFiles: () => null,
      renderTurnPlan: () => null,
      renderActivity: () => makeNode("div", "activity"),
      isSubagentItem: () => false,
      subagentTool: () => "",
      reasoningPreviewText: () => "",
      textContent: item => item?.text || "",
      claudeQuestionReplies: () => null,
      claudeTurnAwaitingStart: () => false,
      activityPresentation: () => ({ live: false }),
      resolvePendingFileReferencesInRoot() {},
      resizeEditorInput() {},
      compactionAfterTurn: () => false,
      transcriptEventTypes: new Set(),
      threadForkAllowed: () => thread.capabilities?.forkThread === true,
      threadForkHistoryAllowed: () => thread.capabilities?.forkHistory !== false,
      threadSentMessageEditAllowed: () => false,
      forkAvailable: () => !active,
      forkThread: (turnId, tid) => forkCalls.push({ turnId, tid }),
      editingMessage: null,
      editingQueuedMessage: null,
      connected: true,
      busy: false,
      stopping: false,
      pending: null,
      copyText() {},
      notice() {},
      beginMessageEdit() {},
      messageCopyText: () => "",
      pane,
    });
    vm.runInContext(
      `${sourceSection("function renderMessages(", "function restoreTranscript(")}\nrenderMessages(true, pane);`,
      ctx
    );
    return { actionsByItem, forkCalls };
  };

  const twoCompletedTurns = [
    {
      id: "turn-1",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "q1" }] },
        { id: "a1", type: "agentMessage", status: "completed", text: "r1" }
      ]
    },
    {
      id: "turn-2",
      status: "completed",
      items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "q2" }] },
        { id: "a2", type: "agentMessage", status: "completed", text: "r2" }
      ]
    }
  ];

  // 1) AGY 空闲两轮：仅最后一轮 turn-2 回复开放 forkSupported，较早 turn-1 不开放
  const agyIdle = runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: twoCompletedTurns,
    active: false
  });
  assert.equal(agyIdle.actionsByItem.get("a1").options.forkSupported, false, "AGY 较早历史回复不得开放分支按钮");
  assert.equal(agyIdle.actionsByItem.get("a2").options.forkSupported, true, "AGY 最后一条已结束回复必须开放分支按钮");
  assert.equal(agyIdle.actionsByItem.get("a2").options.forkDisabled, false);
  agyIdle.actionsByItem.get("a2").callbacks.fork("turn-2");
  assert.deepEqual(agyIdle.forkCalls, [{ turnId: "turn-2", tid: "antigravity-render-fork" }]);

  // 2) AGY 出现运行中新轮次 turn-3：前一轮 turn-2 不再是最新进度，必须隐藏分支入口
  const agyRunning = runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: [
      ...twoCompletedTurns,
      { id: "turn-3", status: "inProgress", items: [{ id: "u3", type: "userMessage", content: [{ type: "text", text: "q3" }] }] }
    ],
    active: true
  });
  assert.equal(agyRunning.actionsByItem.get("a1").options.forkSupported, false);
  assert.equal(agyRunning.actionsByItem.get("a2").options.forkSupported, false, "AGY 新轮运行中时，上一轮已结束回复不得开放分支");

  // 2b) AGY 末轮为纯压缩轮次（无 agentMessage）：较早的 turn-2 不再是最后一轮，不得开放分支入口
  const agyTrailingCompact = runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: [
      ...twoCompletedTurns,
      { id: "agy-compact-turn-3", status: "completed", items: [{ id: "cmp-1", type: "contextCompaction", status: "completed", source: "manual" }] }
    ],
    active: false
  });
  assert.equal(agyTrailingCompact.actionsByItem.get("a2").options.forkSupported, false, "AGY 末轮为压缩轮次时，前一轮回复不得开放分支按钮");

  // 3) Codex 保持任意历史已结束回复均可分支
  const codexIdle = runScenario({
    backend: "codex",
    capabilities: { forkThread: true },
    turns: twoCompletedTurns,
    active: false
  });
  assert.equal(codexIdle.actionsByItem.get("a1").options.forkSupported, true);
  assert.equal(codexIdle.actionsByItem.get("a2").options.forkSupported, true);
});


// 用户要求（2026-11-25）：Claude 消息的送达结果由 Harness 自己判定，不再让用户“查回执”或“已人工确认”。
function claudeSendReceiptHarness() {
  const h = queuedReceiptHarness(), { context } = h, recovered = [];
  const threadId = "claude-11111111-1111-4111-8111-111111111111";
  Object.assign(context, {
    claudeGiveUpDelayMs: 180000, pendingSendRequest: null, sending: null,
    session: { ...context.session, capabilities: { queueSendRecovery: true } },
    selectedId: threadId,
  });
  vm.runInContext([
    sourceSection("function acceptedSendItem(", "async function confirmPendingSend("),
    sourceSection("async function confirmPendingSend(", "async function sendNotDelivered("),
    sourceSection("async function sendNotDelivered("),
  ].join("\n"), context);
  context.recoverFailedInput = async record => { recovered.push(record); };
  const pendingSend = (action = "send", id = threadId, age = 60000) => ({
    id: "send-receipt-1", action, deviceId: "device-a", time: Date.now() - age, selectionToken: "selected-a",
    payload: { threadId: id, clientUserMessageId: "client-1", prompt: "原文" },
    draft: { text: "原文", skills: [], attachments: [], goalMode: null },
  });
  const settle = async () => { for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve)); };
  const answer = (index, value) => h.requests[index].resolve(value);
  return { ...h, threadId, recovered, pendingSend, settle, answer };
}


test("Claude 明确未派发证据才恢复输入并解除锁定，不重发也不要求人工核对", async () => {
  for (const action of ["send", "editMessage"]) {
    const h = claudeSendReceiptHarness(), { context } = h;
    context.pending = h.pendingSend(action);
    const resolving = context.resolvePending();
    h.answer(0, { requestId: "send-receipt-1", state: "unknown", result: { message: "送达状态未知" } });
    await h.settle();
    assert.equal(h.requests[0].path, "/api/receipts/send-receipt-1");
    assert.equal(h.requests[1].path, "/api/read/sendState");
    h.answer(1, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
    await h.settle();
    assert.equal(h.requests[2].path, "/api/read/sendState", "确认未命中后再读一次服务端的结案判定");
    h.answer(2, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", notSent: true });
    await resolving;
    assert.equal(h.recovered.length, 1, `${action}：输入必须恢复`);
    assert.equal(context.pending, null, `${action}：锁定必须解除`);
    assert.match(h.notices.at(-1).message, /消息没有送达/);
    assert.equal(h.notices.at(-1).error, true);
    assert.ok(!h.requests.some(request => request.path.startsWith("/api/action/")), "绝不自动重发");
    assert.equal(h.timers.size, 0, "已结案，不再轮询");
  }
});


test("Claude 旧超时结案、串会话或明确未知均不能当作未派发：继续只读核对且不重发", async () => {
  for (const invalid of [{ threadId: "claude-other", notSent: true }, {}, { notSent: true, outcomeUnknown: true }]) {
    const h = claudeSendReceiptHarness(), { context } = h;
    context.pending = h.pendingSend();
    const resolving = context.resolvePending();
    h.answer(0, { requestId: "send-receipt-1", state: "unknown", result: {} });
    await h.settle();
    h.answer(1, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
    await h.settle();
    h.answer(2, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", ...invalid });
    await resolving;
    assert.equal(h.recovered.length, 0);
    assert.equal(context.pending.id, "send-receipt-1");
    assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [5000], "5 秒后只读核对");
    assert.ok(h.requests.every(request => !request.path.startsWith("/api/action/")));
  }
});


test("Claude 正常等待数分钟不提示，真正未知才展示恢复入口，不改 Codex 异常核对", () => {
  const h = claudeSendReceiptHarness(), { context } = h;
  context.pending = h.pendingSend("send", h.threadId, 6000);
  context.renderPending();
  assert.equal(h.area.children.length, 0);
  context.pending.receiptState = "unknown";
  context.renderPending();
  assert.match(h.area.children[0].text, /正在确认消息送达，确认后会自动更新/);
  assert.deepEqual(h.area.children[0].children, [], "自动结案期间没有任何需要用户处理的按钮");

  h.area.children.length = 0;
  context.pending.time -= 175000;
  context.renderPending();
  assert.deepEqual(h.area.children[0].children.map(node => node.label), ["放弃等待"]);

  // 历史编辑同样；非 Claude 会话保持原有的人工核对入口。
  h.area.children.length = 0;
  context.pending = h.pendingSend("editMessage", h.threadId, 6000);
  context.pending.receiptState = "unknown";
  context.renderPending();
  assert.deepEqual(h.area.children[0].children, []);
  h.area.children.length = 0;
  context.pending = h.pendingSend("send", "codex-thread", 6000);
  context.pending.receiptState = "unknown";
  context.selectedId = "codex-thread";
  context.renderPending();
  assert.deepEqual(h.area.children[0].children.map(node => node.label), ["查回执", "已人工确认"]);
});


test("AGY 正常等原生消息时不显示回执横幅；真正送达未知才自动核对，同条接受后静默结束", async () => {
  const h = claudeSendReceiptHarness(), { context } = h;
  const id = "antigravity-11111111-1111-4111-8111-111111111111";
  context.selectedId = id;
  context.antigravityThreadId = value => value === id;
  context.pending = { ...h.pendingSend("send", id, 60000), agySending: true };
  context.renderPending();
  assert.equal(h.area.children.length, 0, "正常等待即使满一分钟也不是异常或人工回执");
  const resolving = context.resolvePending();
  h.answer(0, { requestId: context.pending.id, state: "unknown", result: {} });
  await h.settle();
  context.renderPending();
  assert.equal(h.area.children.length, 0, "先只读核对原生证据，避免临时闪出待确认横幅");
  h.answer(1, { threadId: id, clientUserMessageId: "client-1", confirmed: true,
    deliveryState: "accepted", messageId: "native-message" });
  await resolving;
  assert.equal(context.pending, null);
  assert.deepEqual(h.notices, []);
  assert.ok(h.requests.every(request => !request.path.startsWith("/api/action/")));
});


test("AGY 迟到的原生拒绝只提示原文一次，不重复查询送达或重发", async () => {
  const h = claudeSendReceiptHarness(), { context } = h;
  const id = "antigravity-11111111-1111-4111-8111-111111111111", raw = " Native error\n  detail ";
  context.selectedId = id;
  context.antigravityThreadId = value => value === id;
  context.pending = { ...h.pendingSend("send", id), agySending: true };
  const resolving = context.resolvePending();
  h.answer(0, { requestId: context.pending.id, state: "unknown", result: {} });
  await h.settle();
  h.answer(1, { threadId: id, clientUserMessageId: "client-1", confirmed: false, deliveryState: "failed", message: raw });
  await resolving;
  assert.equal(context.pending, null);
  assert.equal(h.recovered.length, 1);
  assert.deepEqual(h.notices, [{ message: raw, error: true }]);
  assert.deepEqual(h.requests.map(r => r.path), ["/api/receipts/send-receipt-1", "/api/read/sendState"]);
});


test("AGY editMessage 回执 404 时继续走 sendState 自动核对，确认后关闭行内编辑并强刷会话", async () => {
  const h = claudeSendReceiptHarness(), { context } = h;
  const id = "antigravity-11111111-1111-4111-8111-111111111111";
  let canceled = 0, selected = 0, cleared = 0;
  context.selectedId = id;
  context.antigravityThreadId = value => value === id;
  context.editingMessage = { threadId: id, turnId: "t1", messageId: "m1", text: "修改稿" };
  context.cancelMessageEdit = () => { canceled += 1; context.editingMessage = null; };
  context.clearSentMessageDisplays = () => { cleared += 1; };
  context.selectThread = async () => { selected += 1; };
  context.pending = h.pendingSend("editMessage", id, 6000);
  const resolving = context.resolvePending();
  h.requests[0].reject(Object.assign(new Error("not found"), { code: 404 }));
  await h.settle();
  assert.equal(h.requests[1].path, "/api/read/sendState", "editMessage 遇 404 必须自动调用 /api/read/sendState 核对");
  h.answer(1, {
    threadId: id, clientUserMessageId: "client-1", confirmed: true,
    deliveryState: "accepted", messageId: "native-edited-msg",
  });
  await resolving;
  assert.equal(context.pending, null);
  assert.equal(canceled, 1, "核对成功后必须退出行内编辑态");
  assert.equal(cleared, 1);
  assert.equal(selected, 1, "核对成功后必须强制重选会话刷新正文");

  // 404 且 sendState 暂未确认时应继续 5 秒轮询，不得静默卡死。
  const h2 = claudeSendReceiptHarness(), c2 = h2.context;
  c2.selectedId = id;
  c2.antigravityThreadId = value => value === id;
  c2.pending = h2.pendingSend("editMessage", id, 6000);
  const resolving2 = c2.resolvePending();
  h2.requests[0].reject(Object.assign(new Error("not found"), { code: 404 }));
  await h2.settle();
  h2.answer(1, { threadId: id, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
  await resolving2;
  assert.equal(c2.pending?.id, "send-receipt-1");
  assert.deepEqual([...h2.timers.values()].map(timer => timer.delay), [5000]);

  // 超过 3 分钟后展示“放弃等待”，点击后须先退出行内编辑再恢复输入，避免正文无法回填主输入框。
  c2.pending.receiptState = "unknown";
  c2.pending.time -= 180000;
  c2.editingMessage = { threadId: id, turnId: "t1", messageId: "m1", text: "修改稿" };
  c2.setEditingMessage = value => { c2.editingMessage = value; };
  c2.scheduleMessages = () => {};
  c2.confirmAction = async () => true;
  let editingDuringRecover = "unset";
  c2.recoverFailedInput = async record => { editingDuringRecover = c2.editingMessage; h2.recovered.push(record); };
  h2.area.children.length = 0;
  c2.renderPending();
  const giveUp = h2.area.children[0].children.find(node => node.label === "放弃等待");
  assert.ok(giveUp, "AGY editMessage 超时后应提供放弃等待入口");
  (giveUp.action || giveUp.onClick)();
  await h2.settle();
  assert.equal(editingDuringRecover, null, "放弃等待恢复输入前必须先退出行内编辑态");
  assert.equal(h2.recovered.length, 1);
  assert.equal(c2.pending, null);
});


test("A 的送达回执不会出现在 B 的输入框", () => {
  const h = claudeSendReceiptHarness(), { context } = h;
  context.pending = h.pendingSend("send", h.threadId, 6000);
  context.selectedId = "other-thread";
  context.renderPending();
  assert.equal(h.area.children.length, 0);
});


test("两条会话可以各自等待回执，重复发送仍被本会话阻止，A 的迟到成功不解除 B", async () => {
  const h = queuedReceiptHarness(), c = h.context;
  const payload = id => ({ threadId: id, clientUserMessageId: `${id}-user`, prompt: `${id}-draft` });
  const a = payload("main"), b = payload("other");
  const first = c.mutate("send", a, { reliable: true });
  await new Promise(setImmediate);
  const idA = c.pending.id;
  const endA = c.beginReceiptActivity(a, "send", { payload: a });
  c.selectedId = "other"; c.syncReceiptSelection();
  assert.equal(c.pending, null); assert.equal(c.busy, false); assert.equal(c.sending, null);
  const second = c.mutate("send", b, { reliable: true });
  await new Promise(setImmediate);
  const idB = c.pending.id;
  assert.notEqual(idA, idB);
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).length, 2);
  const endB = c.beginReceiptActivity(b, "send", { payload: b });
  await assert.rejects(c.mutate("send", b, { reliable: true }), /待确认/);
  assert.equal(h.requests.length, 2);
  h.receipt(0, "completed", { ok: true, threadId: "main", clientUserMessageId: a.clientUserMessageId });
  await first; endA();
  assert.equal(c.pending.id, idB); assert.equal(c.sending.payload, b); assert.equal(c.busy, true);
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).id, idB);
  const reload = queuedReceiptHarness({ disk: h.disk });
  assert.equal(reload.context.pending, null);
  reload.context.selectedId = "other"; reload.context.syncReceiptSelection(); assert.equal(reload.context.pending.id, idB);
  h.receipt(1, "completed", { ok: true, threadId: "other" }); await second; endB();
  assert.equal(c.pending, null); assert.equal(c.busy, false);
});


test("同文档主会话与两个侧边面板共享存储并按 threadId 隔离回执与延迟错误提示", async () => {
  const disk = storage();
  let sideAVisible = false;
  const sideAPane = { threadId: "side-a", isVisible: () => sideAVisible };
  const sideBPane = { threadId: "side-b", isVisible: () => false };
  const h = queuedReceiptHarness({ disk });
  h.context.getConversationPanesForThread = id =>
    id === "side-a" ? [sideAPane] : id === "side-b" ? [sideBPane] : [];
  h.context.notifySidePanesReceiptChanged = () => {};
  const wMain = h.context.mutate("removeQueued", { threadId: "main", messageId: "q-0" }, { reliable: true, receiptId: "receipt-0" });
  const wSideA = h.context.mutate("removeQueued", { threadId: "side-a", messageId: "q-1" }, { reliable: true, receiptId: "receipt-1" });
  const wSideB = h.context.mutate("removeQueued", { threadId: "side-b", messageId: "q-2" }, { reliable: true, receiptId: "receipt-2" });
  assert.equal(h.context.allReceipts().length, 3);
  assert.equal(h.context.pending.id, "receipt-0", "主会话仅绑定自身 threadId 回执，不被侧边面板回执覆盖");
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }).id, "receipt-1");
  assert.equal(h.context.receiptForPayload({ threadId: "side-b" }).id, "receipt-2");
  // 隐藏的侧边面板 A 错误延后展示，切回可见后调用 syncReceiptActivity 立即弹出
  const recordA = h.context.receiptForPayload({ threadId: "side-a" });
  h.context.receiptNotice(recordA, "侧边 A 的错误", true);
  assert.equal(h.notices.length, 0, "隐藏侧边面板不提前弹出错误提示");
  sideAVisible = true;
  h.context.syncReceiptActivity();
  assert.deepEqual(h.notices, [{ message: "侧边 A 的错误", error: true }]);
  h.receipt(1, "completed", { threadId: "side-a", messageId: "q-1" }); await wSideA;
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }), null);
  assert.ok(h.context.receiptForPayload({ threadId: "main" }) && h.context.receiptForPayload({ threadId: "side-b" }));
  h.receipt(0, "completed", { threadId: "main", messageId: "q-0" }); await wMain;
  h.receipt(2, "completed", { threadId: "side-b", messageId: "q-2" }); await wSideB;
  assert.equal(disk.getItem("elves-pending"), null);
});


test("新建首条回执按项目和实例隔离，换授权或没有归属的记录不能锁住当前草稿", () => {
  const h = queuedReceiptHarness(), c = h.context;
  Object.assign(c, { selectedId: null, creating: true, creationBackend: "claude", creationInstanceId: "wsl:test-a", creationProject: "p" });
  const payload = { backend: "claude", instanceId: "wsl:test-a", projectId: "p", prompt: "fixture" };
  const record = { ...c.captureReceiptOwner(payload), action: "create", id: "create-one" };
  c.savePending(record);
  assert.equal(c.pending.id, "create-one");
  c.creationProject = "other"; c.syncReceiptSelection(); assert.equal(c.pending, null);
  c.creationProject = "p"; c.creationInstanceId = "wsl:test-b"; c.syncReceiptSelection(); assert.equal(c.pending, null);
  c.creationInstanceId = "wsl:test-a"; c.syncReceiptSelection(); assert.equal(c.pending.id, "create-one");
  c.session.device.createdAtMs++; c.syncReceiptSelection(); assert.equal(c.pending, null);
  c.installReceipt({ invalid: true }); assert.equal(c.receiptForPayload(payload), null);
  c.receiptNotice(record, "旧授权失败", true); assert.deepEqual(h.notices, []);
});


test("同文档存储恢复保留主会话与所有侧边回执，清理授权同步移除历史 :side: 残留键", () => {
  const records = new Map();
  const disk = {
    records,
    get length() { return records.size; },
    key: index => [...records.keys()][index] ?? null,
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key),
  };
  const base = { action: "removeQueued", deviceId: "device-a", operationScope: '["device-a",1]', time: 1 };
  const entries = ["main", "side-a", "side-b"].map(id => ({ ...base, id: `r-${id}`, payload: { threadId: id, messageId: "q" } }));
  disk.setItem("elves-pending", JSON.stringify(entries));
  disk.setItem("elves-pending:side:legacy-a", JSON.stringify({ ...base, id: "r-legacy", payload: { threadId: "legacy-a" } }));
  const h = queuedReceiptHarness({ disk });
  assert.equal(h.context.pending.id, "r-main");
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }).id, "r-side-a");
  assert.equal(h.context.receiptForPayload({ threadId: "side-b" }).id, "r-side-b");
  h.context.clearStoredReceipts('["device-a",1]');
  assert.equal(disk.getItem("elves-pending"), null);
  assert.equal(disk.getItem("elves-pending:side:legacy-a"), null, "显式清理授权时连带清除历史 :side: 残留键");
});


test("三种实例正常等待只用原会话的发送按钮，不覆盖其他会话和真实执行中的停止入口", () => {
  const code = `(() => {
    const currentPendingReceipt = () => pending;
    const currentScope = () => privateInputScope();
    const currentThreadId = () => selectedId;
    const creatingNow = () => creating;
    const pane = { state: { bindingToken: selectionToken || "" } };
    ${sourceSection("  function isReceiptSending(active) {", "  function resolveGoalComposerBlockReason(")}
    return isReceiptSending(active);
  })()`;
  const ctx = { active: false, pending: { agySending: true, deviceId: "device", operationScope: "scope",
    payload: { threadId: "antigravity-a" } }, selectedId: "antigravity-a", session: { device: { id: "device" } },
    privateInputScope: () => "scope", creating: false, selectionToken: "" };
  assert.equal(nodeVm.runInNewContext(code, ctx), true);
  for (const id of ["codex-a", "claude-a", "antigravity-a"]) for (const state of ["pending", "unknown"]) {
    assert.equal(nodeVm.runInNewContext(code, { ...ctx, selectedId: id, pending: { ...ctx.pending, agySending: false,
      action: "send", receiptState: state, payload: { threadId: id } } }), state === "pending");
  }
  for (const changed of [{ active: true }, { selectedId: "antigravity-b" }, { privateInputScope: () => "other" },
    { session: { device: { id: "new" } } }]) assert.equal(nodeVm.runInNewContext(code, { ...ctx, ...changed }), false);
});


function warmHarness(overrides = {}) {
  const calls = [];
  const context = nodeVm.createContext({
    Date, Map, selectedId: "claude-thread", session: { capabilities: { warmSession: true } },
    connected: true, creating: false, busy: false, thread: { id: "claude-thread", status: { type: "idle" } },
    isClaude: () => true, threadReadOnly: () => false, isActiveThread: () => false,
    $: () => ({ text: "写一半的消息" }), promptDomText: node => node.text,
    mutate: async (action, payload) => { calls.push({ action, payload }); },
    ...overrides
  });
  nodeVm.runInContext(sourceSection("const warmedAt = new Map()"), context);
  return { calls, context };
}


test("输入时提前启动 Claude CLI：同一会话 90 秒最多提交一次，输入持续时在收回前续期", () => {
  const h = warmHarness();
  const realNow = Date.now;
  let now = 1_000_000;
  h.context.Date = { now: () => now };
  try {
    h.context.warmSessionOnInput();
    h.context.warmSessionOnInput();
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [{ action: "warmSession", payload: { threadId: "claude-thread" } }]);
    now += 89_000; h.context.warmSessionOnInput();
    assert.equal(h.calls.length, 1, "90 秒内不重复提交，不是每个按键一次请求");
    now += 2_000; h.context.warmSessionOnInput();
    assert.equal(h.calls.length, 2, "服务端 2 分钟收回未使用的预热 CLI，输入持续时续一次");
  } finally { Date.now = realNow; }
});


test("输入时提前启动 Claude CLI：只在可写、空闲、有文字且服务端声明能力时提交", () => {
  const cases = {
    "没有声明能力的旧服务端": { session: { capabilities: {} } },
    "未连接": { connected: false },
    "新建会话": { creating: true },
    "正在发送": { busy: true },
    "不是 Claude 会话": { isClaude: () => false },
    "会话详情尚未载入": { thread: { id: "other" } },
    "只读（设备只读或被别的应用占用）": { threadReadOnly: () => true },
    "会话正在执行": { isActiveThread: () => true },
    "编辑框没有文字": { promptDomText: () => "   \n" },
    "没有选中会话": { selectedId: null }
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const h = warmHarness(overrides);
    h.context.warmSessionOnInput();
    assert.equal(h.calls.length, 0, name);
  }
});


test("输入时提前启动 Claude CLI：请求失败静默，不提示也不影响输入", async () => {
  const h = warmHarness({ mutate: async () => { throw new Error("服务端暂时不可用"); } });
  h.context.warmSessionOnInput();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodeVm.runInContext("warmedAt.size", h.context), 1, "失败后仍按间隔限频，不会被每个按键重试");
});


// 定时发送：整模块装入 vm，DOM 只保留渲染用到的属性。
function scheduledMessageHarness(overrides = {}) {
  const nodes = [], notices = [], reads = [], actions = [], menus = [];
  const element = (tag, className = "", text = "") => {
    const listeners = new Map();
    const node = {
      tag, className, textContent: text, dataset: {}, children: [], disabled: false, hidden: false,
      isConnected: true, open: false,
      classList: { add: (...names) => { node.className = [node.className, ...names].filter(Boolean).join(" "); } },
      append: (...children) => node.children.push(...children),
      replaceChildren: (...children) => { node.children = children; },
      setAttribute(name, value) { node[`attr:${name}`] = value; },
      addEventListener(type, listener) { listeners.set(type, listener); }, focus() {},
      emit(type) { listeners.get(type)?.(); },
      showModal() { node.open = true; }, close() { node.open = false; listeners.get("close")?.(); },
    };
    nodes.push(node);
    return node;
  };
  const root = element("div");
  const find = (node, className) => node.className.split(" ").includes(className)
    ? node : node.children.map(child => find(child, className)).find(Boolean);
  const context = vm.createContext({
    selectedId: "thread-a", selectionVersion: 1, connected: true, pageLeaving: false, AbortController, thread: { id: "thread-a" },
    nativeConnectionVersion: 1, privateInputScope: value => value?.device?.id || "fixture",
    session: { device: { id: "fixture" }, capabilities: { scheduledMessages: true, scheduledMessageWithdrawal: true } }, selectedGoal: null,
    busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    selectedSkills: [], selectionToken: "selection-a", recoveryGeneration: 1,
    composerAttachmentsLoading: () => false, updateComposer() {},
    promptPlainText: node => node?.value || "", writePromptContent: (node, text) => { node.value = text; },
    TextEncoder, queueMicrotask, document: { body: { append() {}, classList: { add() {}, toggle() {} } }, querySelector() {} },
    window: { addEventListener() {} },
    activePopup: null, closePopup() {}, closeComposerMenus() {}, confirmAction: async () => true,
    togglePopup: trigger => menus.push(trigger), openPopup: trigger => menus.push(trigger),
    $: (selector, base) => base ? find(base, selector.slice(1)) : selector === "#scheduled-area" ? root : null,
    element, button: (label, ariaLabel, onClick, className) => Object.assign(element("button", className, label), { ariaLabel, onClick }),
    icon: name => element("span", `ui-icon ${name}`),
    threadReadOnly: () => false, randomId: () => "request-id",
    notice: (message, error) => notices.push({ message, error }),
    api: (url, payload, _id, signal) => {
      if (url.startsWith("/api/read/")) {
        return new Promise((resolve, reject) => reads.push({ payload, signal, resolve, reject }));
      }
      return new Promise(resolve => actions.push({ url, payload, resolve }));
    },
    ...overrides,
  });
  vm.runInContext([
    remoteSource.moduleText("features/composer/scheduled-state.js"),
    remoteSource.section("function ensureScheduledPromptSpacing(", "function syncSelectedSkillsFromPrompt("),
    remoteSource.section("function inputDraftEmpty(", "function persistInputDraft("),
    remoteSource.moduleText("features/composer/scheduled-message.js"),
  ].join("\n"), context);
  const rows = () => root.children;
  return { context, root, rows, find, nodes, reads, actions, notices, menus };
}

const scheduledRow = (id, status, extra = {}) => ({
  id, threadId: "thread-a", sendAtMs: Date.now() + 180_000, prompt: `消息 ${id}`, status,
  updatedAtMs: 10, canEdit: ["scheduled", "error"].includes(status), canCancel: status !== "running",
  attachmentCount: 0, ...extra,
});


test("时间弹窗点确定后先画出编辑框标记再记录草稿，首次选择的时间不丢失", () => {
  let token = false, remembered = "未记录";
  const state = code => vm.runInContext(code, h.context);
  const h = scheduledMessageHarness({
    document: { body: { append() {} } }, queueMicrotask() {}, closeComposerMenus() {}, updateComposer() {},
    renderSelectedSkills: () => { token = state("selectedScheduledAt") != null; },
    // 与真实草稿快照一致：先以编辑框实际标记为准，没有定时标记即视为已删除（syncSelectedSkillsFromPrompt）。
    rememberDraft: () => {
      if (!token) state("setSelectedScheduledAt(null)");
      remembered = state("selectedScheduledAt");
    },
  });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
  const input = h.find(dialog, "scheduled-send-input");
  assert.equal(dialog.open, true);
  assert.ok(input.value >= input.min && input.value <= input.max);
  h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
  assert.equal(dialog.open, false);
  assert.equal(remembered, Date.parse(input.value), "记录进草稿的就是所选时间");
  assert.equal(state("selectedScheduledAt"), Date.parse(input.value));
});


test("定时发送补一个空格并保留正文位置与 Skill 边界，再次改期不重复加空格", () => {
  for (const [text, start, end] of [["", 0, 0], ["已有消息正文", 0, 0], ["已有消息正文", 3, 3], ["已有消息正文", 1, 5], [" 已有空格", 2, 2]]) {
    const events = [], tokens = new Set(["skill-before-caret"]);
    const saved = { start, end, startTokens: tokens, endTokens: tokens };
    const prompt = { isConnected: true, value: text, focus() { events.push("focus"); } };
    let current = saved;
    const h = scheduledMessageHarness({
      document: { activeElement: prompt, body: { append() {} } }, queueMicrotask() {},
      $: selector => selector === "#prompt" ? prompt : null,
      promptSelection: () => current,
      setPromptSelection: (node, first, last, selection) => {
        assert.equal(node, prompt);
        current = { start: first, end: last, startTokens: selection.startTokens, endTokens: selection.endTokens };
        events.push("selection");
      },
      renderSelectedSkills() { events.push("render"); current = { start: 0, end: 0 }; },
      rememberDraft() { events.push("draft"); }, updateComposer() { events.push("update"); },
    });
    h.context.openScheduledMessagePicker();
    const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
    current = { start: text.length, end: text.length }; // 时间输入框取得焦点后，页面选区不再代表正文原位置。
    dialog.close = () => { dialog.open = false; };
    h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
    current = { start: 0, end: 0 }; // 模拟原生 dialog 关闭时恢复焦点造成的默认光标。
    dialog.emit("close");
    const shift = text.startsWith(" ") ? 0 : 1;
    assert.equal(current.start, start + shift);
    assert.equal(current.end, end + shift);
    assert.equal(prompt.value, `${shift ? " " : ""}${text}`);
    assert.equal(current.startTokens, tokens);
    assert.equal(current.endTokens, tokens);
    assert.ok(events.indexOf("render") < events.indexOf("draft"));
    assert.equal(events.at(-1), "selection", "最后恢复正文选区，而不是只调用 focus");
    h.context.openScheduledMessagePicker();
    h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
    dialog.emit("close");
    assert.equal(prompt.value, `${shift ? " " : ""}${text}`, "再次改期不再追加空格");
    assert.equal(current.start, start + shift);
  }
});


test("定时发送取消或关闭前切换会话不应用旧选区", () => {
  let restored = 0, captured = 0;
  const prompt = { isConnected: true, focus() {} };
  const h = scheduledMessageHarness({
    $: selector => selector === "#prompt" ? prompt : null,
    promptSelection: () => { captured++; return { start: 2, end: 2 }; },
    setPromptSelection: () => restored++,
    renderSelectedSkills() {}, rememberDraft() {}, updateComposer() {}, queueMicrotask() {},
  });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
  h.nodes.find(node => node.ariaLabel === "取消定时发送设置").onClick();
  assert.equal(restored, 0);
  h.context.openScheduledMessagePicker();
  dialog.close = () => { dialog.open = false; };
  h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
  h.context.selectedId = "another-thread";
  dialog.emit("close");
  assert.equal(restored, 0, "迟到关闭不能恢复旧会话的光标");
});


test("定时消息列表按状态显示标签和原因，发送中的消息不能取消", async () => {
  const h = scheduledMessageHarness();
  const done = h.context.reloadScheduledMessages("thread-a");
  h.reads[0].resolve({ messages: [
    scheduledRow("1", "scheduled"), scheduledRow("2", "running"),
    scheduledRow("3", "error", { lastError: "会话已被其他应用打开" }),
    scheduledRow("4", "unknown", { lastError: "定时消息发送结果待确认" }),
  ] });
  await done;
  assert.equal(h.root.hidden, false);
  const label = row => h.find(row, "scheduled-message-status")?.textContent ?? null;
  assert.deepEqual(h.rows().map(label), [null, "发送中", "发送失败", "结果待确认"]);
  assert.deepEqual(h.rows().map(row => row.dataset.status), ["scheduled", "running", "error", "unknown"]);
  const menus = h.rows().map(row => h.find(row, "scheduled-message-menu"));
  assert.deepEqual(menus.map(menu => menu.menuOptions[1].disabled), [false, true, false, false]);
  assert.deepEqual(menus.map(menu => menu.menuOptions[0].disabled), [false, true, false, true]);
  assert.ok(menus.every(menu => menu.children[0].className.includes("more")));
  assert.deepEqual(Array.from(menus[0].menuOptions, option => option.label), ["编辑", "删除"]);
  menus[0].onClick();
  assert.equal(h.menus[0], menus[0], "单击只打开菜单，不删除任务");
  assert.equal(h.actions.length, 0);
  assert.equal(h.find(h.rows()[2], "scheduled-message-reason").textContent, "会话已被其他应用打开");
  assert.ok(h.rows().every(row => row.className === "scheduled-message"), "行只用基础类名，状态走 data-status，不与原因文字共用样式");
});


test("定时消息读取进行中又收到变更时补读一次，切走又切回不复用被丢弃的旧读取", async () => {
  const h = scheduledMessageHarness();
  const first = h.context.reloadScheduledMessages("thread-a");
  const again = h.context.reloadScheduledMessages("thread-a");
  assert.equal(h.reads.length, 1, "同一会话合并进行中的读取");
  h.reads[0].resolve({ messages: [scheduledRow("1", "scheduled")] });
  await settle();
  assert.equal(h.reads.length, 2, "读取期间的变更通知要再读一次");
  h.reads[1].resolve({ messages: [] });
  await Promise.all([first, again]);
  assert.equal(h.root.hidden, true, "以最后一次读取为准");

  const stale = h.context.reloadScheduledMessages("thread-a");
  h.context.selectionVersion = 2;
  const fresh = h.context.reloadScheduledMessages("thread-a");
  assert.equal(h.reads.length, 4, "切换过会话后另起读取");
  h.reads[2].resolve({ messages: [scheduledRow("old", "scheduled")] });
  h.reads[3].resolve({ messages: [scheduledRow("new", "scheduled")] });
  await Promise.all([stale, fresh]);
  assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["new"]);
});


test("服务端未声明定时发送能力时不读取，也不打开时间选择", async () => {
  const h = scheduledMessageHarness({ session: { capabilities: {} } });
  await h.context.reloadScheduledMessages("thread-a");
  h.context.openScheduledMessagePicker();
  assert.equal(h.reads.length, 0);
  assert.equal(h.notices.length, 0);
});


test("定时消息恢复只读一次，退后台的成功或超时均不抢占当前请求", async () => {
  for (const oldFails of [false, true]) {
    const h = scheduledMessageHarness(), { context: page, pendingWrite } = lifecycle();
    const restore = () => h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
    page.retireScheduledMessageRead = h.context.retireScheduledMessageRead;
    const initial = restore();
    h.reads[0].resolve({ messages: [scheduledRow("shown", "scheduled")] }); await initial;
    const obsolete = h.context.reloadScheduledMessages();
    void h.context.reloadScheduledMessages(); // 真实变更要求补读，但旧请求退役后不能派生新请求。
    h.context.document.hidden = true; page.retireForegroundReads();
    assert.equal(h.reads[1].signal.aborted, true);
    await h.context.reloadScheduledMessages();
    assert.equal(h.reads.length, 2);
    assert.equal(pendingWrite.signal.aborted, false);
    h.context.document.hidden = false;
    const first = restore(), duplicate = restore();
    assert.equal(h.reads.length, 3);
    if (oldFails) h.reads[1].reject(new Error("已过期的超时"));
    else h.reads[1].resolve({ messages: [] });
    await obsolete;
    assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["shown"]);
    assert.deepEqual(h.notices, []);
    const another = restore();
    h.reads[2].resolve({ messages: [scheduledRow("fresh", "scheduled")] });
    await Promise.all([first, duplicate, another]);
    await restore();
    assert.equal(h.reads.length, 3);
    assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["fresh"]);
    assert.equal(h.actions.length, 0);
  }
});


test("定时消息只提示当前前台的真实读取错误，离线或页面离开不补读", async () => {
  const h = scheduledMessageHarness();
  const restore = () => h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
  h.context.connected = false; await restore();
  h.context.connected = true; h.context.pageLeaving = true; await restore();
  h.context.pageLeaving = false; await h.context.reloadScheduledMessages("already-left");
  assert.equal(h.reads.length, 0);
  const first = restore(), duplicate = restore();
  h.reads[0].reject(new Error("新的读取失败"));
  await Promise.all([first, duplicate]); await restore();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.notices, [{ message: "定时消息读取失败：新的读取失败", error: true }]);
  assert.equal(h.actions.length, 0);
});


test("定时消息读取期间收到真实变更，第一次超时仍补读且不弹旧错", async () => {
  const h = scheduledMessageHarness();
  const first = h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
  const changed = h.context.reloadScheduledMessages();
  h.reads[0].reject(new Error("变更前的读取超时")); await settle();
  assert.deepEqual(h.notices, []);
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve({ messages: [scheduledRow("updated", "scheduled")] });
  await Promise.all([first, changed]);
  assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["updated"]);
});


test("取消定时消息被服务端拒绝时提示原因", async () => {
  const h = scheduledMessageHarness();
  const done = h.context.cancelScheduledMessage({ id: "m-1", threadId: "thread-a" });
  h.actions[0].resolve({ state: "failed", result: { ok: false, message: "定时消息正在发送，无法取消" } });
  await settle();
  h.reads[0].resolve({ messages: [] });
  await done;
  assert.equal(h.actions[0].url, "/api/action/cancelScheduledMessage");
  assert.deepEqual(h.notices, [{ message: "定时消息正在发送，无法取消", error: true }]);
});


function scheduledWithdrawalHarness() {
  const copy = value => JSON.parse(JSON.stringify(value));
  const empty = () => ({ text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null });
  let draft = empty();
  const saved = new Map(), recoveries = new Map(), writes = [];
  const prompt = { isConnected: true, focus() {}, get value() { return draft.text; }, set value(text) { draft.text = text; } };
  const h = scheduledMessageHarness({
    snapshotDraft: () => copy(draft), storedDraft: key => copy(saved.get(key) || empty()),
    storeDraft: (key, value) => saved.set(key, copy(value)),
    restoreDraft: key => { draft = copy(saved.get(key)); },
    persistInputDraft: async () => {}, rememberDraft() {}, setPromptSelection() {}, renderSelectedSkills() {},
    failedInputRecoveries: recoveries,
    recoveryStore: {
      put: async (scope, entries) => { writes.push(...copy(entries)); },
      remove: async () => {},
    },
    reportMutationError: error => h.notices.push({ message: error.message, error: true }),
    beginReceiptActivity: () => { h.context.busy = true; return () => { h.context.busy = false; }; },
  });
  const originalQuery = h.context.$;
  h.context.$ = (selector, base) => selector === "#prompt" ? prompt : originalQuery(selector, base);
  h.context.mutate = async (action, payload, options) => {
    assert.equal(options.reliable, true);
    assert.equal(options.recoveryData.draft.prompt, "$review 原内容");
    const record = { id: "withdraw-id", action, payload, deviceId: "fixture", operationScope: "fixture",
      selectionToken: h.context.selectionToken, draft: copy(options.recoveryDraft || draft) };
    h.context.pending = record;
    const receipt = await h.context.api(`/api/action/${action}`, payload, record.id);
    if (receipt.state === "completed") {
      await h.context.applyScheduledMessageWithdrawal(record, receipt.result);
      h.context.pending = null;
      return receipt.result;
    }
    if (receipt.state === "failed") h.context.pending = null;
    throw new Error(receipt.result?.message || "撤回结果待确认");
  };
  const result = { ok: true, threadId: "thread-a", messageId: "edit", sendAtMs: Date.now() + 180_000,
    draft: { threadId: "thread-a", prompt: "$review 原内容", skills: [{ name: "review", path: "/review/SKILL.md" }],
      composerDraft: { text: " 原内容", skills: [{ name: "review", path: "/review/SKILL.md", _offset: 0 }] },
      images: [{ name: "图.png", mime: "image/png", size: 1, dataUrl: "data:image/png;base64,AQ==" }],
      files: [{ kind: "file", name: "文.txt", dataUrl: "data:text/plain;base64,AQ==" }],
      model: "original-model", reasoningEffort: "high" } };
  return { ...h, prompt, saved, recoveries, writes, result, get draft() { return draft; },
    setDraft(value) { draft = { ...empty(), ...copy(value) }; } };
}


test("定时消息编辑先撤回再回填完整草稿，保留原草稿且只点击时间标签才打开时间弹窗", async () => {
  const h = scheduledWithdrawalHarness();
  h.setDraft({ text: "原普通草稿", attachments: [{ kind: "file", name: "保留.txt" }] });
  const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
  assert.equal(h.actions.length, 0, "原输入未备份前不能撤回");
  h.reads[0].resolve(h.result); await settle();
  assert.equal(h.actions[0].url, "/api/action/withdrawScheduledMessage");
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].payload)),
    { threadId: "thread-a", messageId: "edit", expectedUpdatedAtMs: 10 });
  assert.equal(h.prompt.value, "原普通草稿", "成功回执前不回填");
  h.actions[0].resolve({ state: "completed", result: h.result });
  await done;
  assert.equal(h.nodes.some(node => node.tag === "dialog"), false, "编辑内容不使用独立弹窗");
  assert.equal(h.draft.text, "  原内容");
  assert.equal(h.draft.skills[0].name, "review");
  assert.deepEqual(h.draft.attachments.map(entry => entry.kind), ["inline", "file"]);
  assert.equal(h.draft.scheduledAtMs, h.result.sendAtMs);
  assert.equal(h.draft.scheduledMessage.model, "original-model");
  assert.equal(h.recoveries.get("scheduled-backup-withdraw-id").draft.text, "原普通草稿");
  assert.equal(h.recoveries.has("scheduled-withdraw-id"), false);
  h.context.promptSelection = () => ({ start: 2, end: 2 });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.tag === "dialog");
  assert.equal(dialog.open, true);
  assert.equal(dialog.children.flatMap(node => node.children || []).some(node => node.tag === "textarea"), false);
});


test("定时消息撤回失败或结果待确认不回填、不重复撤回；已派发与旧服务禁用编辑", async () => {
  for (const state of ["failed", "unknown"]) {
    const h = scheduledWithdrawalHarness();
    h.setDraft({ text: "保留输入" });
    const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
    h.reads[0].resolve(h.result); await settle();
    h.actions[0].resolve({ state, result: { message: state === "failed" ? "任务已变化" : "撤回结果待确认" } });
    await done;
    assert.equal(h.prompt.value, "保留输入");
    assert.equal(h.writes.length, 0);
    if (state === "unknown") {
      await h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
      assert.equal(h.actions.length, 1);
    }
  }
  for (const status of ["running", "unknown"]) {
    const h = scheduledWithdrawalHarness();
    await h.context.openScheduledMessageEditor(scheduledRow("edit", status));
    assert.equal(h.reads.length, 0);
    assert.match(h.notices[0].message, /发送流程/);
  }
  const h = scheduledWithdrawalHarness();
  h.context.session.capabilities.scheduledMessageWithdrawal = false;
  await h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
  assert.equal(h.reads.length, 0);
  assert.match(h.notices[0].message, /不支持/);
});


test("定时消息撤回迟到结果保留新草稿，切换会话或授权不覆盖当前输入", async () => {
  for (const change of ["while-reading", "new-draft", "new-thread", "new-authorization"]) {
    const h = scheduledWithdrawalHarness();
    h.setDraft({ text: "原草稿" });
    const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
    if (change === "while-reading") h.setDraft({ text: "新输入" });
    h.reads[0].resolve(h.result); await settle();
    h.setDraft({ text: "新输入" });
    if (change === "new-thread") { h.context.selectedId = "thread-b"; h.context.selectionToken = "selection-b"; }
    if (change === "new-authorization") h.context.session.device = { id: "new-authorization" };
    h.actions[0].resolve({ state: "completed", result: h.result }); await done;
    assert.equal(h.prompt.value, "新输入");
    if (["while-reading", "new-draft"].includes(change)) assert.equal(h.recoveries.get("scheduled-withdraw-id").draft.text, "  原内容");
    if (change === "new-thread") assert.equal(h.saved.get("thread-a").text, "  原内容");
    if (change === "new-authorization") assert.equal(h.writes.length, 0);
  }
});


test("定时消息撤回回执重复恢复不覆盖已回填后的修改，存储失败保留原回执可再次恢复", async () => {
  const h = scheduledWithdrawalHarness();
  const record = { id: "recover", payload: { threadId: "thread-a", messageId: "edit" },
    deviceId: "fixture", operationScope: "fixture", selectionToken: "selection-a", draft: h.draft };
  const put = h.context.recoveryStore.put;
  h.context.recoveryStore.put = async () => { throw new Error("存储不可用"); };
  await assert.rejects(h.context.applyScheduledMessageWithdrawal(record, h.result), /存储不可用/);
  assert.equal(h.prompt.value, "");
  h.context.recoveryStore.put = put;
  await h.context.applyScheduledMessageWithdrawal(record, h.result);
  h.prompt.value = "回填后修改";
  await h.context.applyScheduledMessageWithdrawal({ ...record }, h.result);
  assert.equal(h.prompt.value, "回填后修改");
  await assert.rejects(h.context.applyScheduledMessageWithdrawal({ ...record }, { ...h.result, messageId: "another" }), /身份不匹配/);
});


test("定时消息撤回确认立即移除等待项，撤回前的迟到列表不能复活旧任务", async () => {
  const h = scheduledWithdrawalHarness(), message = scheduledRow("edit", "scheduled");
  const load = h.context.reloadScheduledMessages();
  h.reads[0].resolve({ messages: [message] }); await load;
  const stale = h.context.reloadScheduledMessages();
  const record = { id: "withdraw-list", payload: { threadId: "thread-a", messageId: "edit" },
    deviceId: "fixture", operationScope: "fixture", selectionToken: "selection-a", draft: h.draft };
  await h.context.applyScheduledMessageWithdrawal(record, h.result);
  assert.equal(h.rows().length, 0);
  assert.equal(h.reads[1].signal.aborted, true);
  h.reads[1].resolve({ messages: [message] }); await stale;
  assert.equal(h.rows().length, 0);
});


test("编辑框的定时标记显示“定时发送 · 时间”，按目标标记的结构渲染并具备可点击光标与悬停反馈", async () => {
  const made = [];
  const context = vm.createContext({
    Intl, Date,
    element: (tag, className = "", text = "") => {
      const node = { tag, className, textContent: text, children: [], append: (...children) => node.children.push(...children),
        setAttribute(name, value) { node[name] = value; } };
      made.push(node);
      return node;
    },
    icon: () => ({ className: "ui-icon" }),
  });
  vm.runInContext([
    remoteSource.moduleText("features/composer/scheduled-state.js"),
    remoteSource.section("function createScheduledChipElement(", "const promptSchema ="),
  ].join("\n"), context);
  const today = new Date(); today.setHours(23, 5, 0, 0);
  const token = context.createScheduledChipElement(today.getTime());
  assert.equal(token.className, "inline-scheduled");
  assert.equal(token.contentEditable, "false");
  assert.equal(token.role, "button", "定时标签具备可点击按钮语义");
  assert.deepEqual(token.children.map(child => child.className), ["inline-skill-icon", "inline-skill-name"]);
  assert.match(token.children[1].textContent, /^定时发送 · 今天 .*05$/);
  let prevented = 0;
  token.onpointerdown({ isPrimary: true, button: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "点击已有定时标签不能先移动正文光标");
  token.onpointerdown({ isPrimary: true, button: 2, preventDefault: () => prevented++ });
  token.onpointerdown({ isPrimary: false, button: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "只处理主指针的普通点击");
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".inline-scheduled", "cursor", "pointer"), "可用态鼠标悬停显示手型光标");
  assert.ok(
    css.hasDeclaration(".prompt-editor:not([aria-disabled=true]) .inline-scheduled:hover > .inline-skill-name", "text-decoration", "underline")
      && css.hasDeclaration(".prompt-editor:not([aria-disabled=true]) .inline-scheduled:hover > .inline-skill-name", "text-underline-offset", "3px"),
    "悬停显示文字下划线反馈且不改变行内尺寸",
  );
  assert.ok(css.hasDeclaration(".prompt-editor[aria-disabled=true] .inline-scheduled", "cursor", "not-allowed"), "禁用态编辑框显示禁止光标");
  const composerJs = await readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8");
  assert.match(composerJs, /closest\?\.\("\.inline-scheduled"\)\s*&&\s*prompt\.getAttribute\("aria-disabled"\)\s*!==\s*"true"/, "禁用态点击定时标签不打开选择器");
});


test("Antigravity 权限模式、无限制警示色、会话身份与图标品牌标记符合约定", async () => {
  const { permissionOptions, permissionModeKnown, permissionLabel } = await import("../../assets/harness/permissions.js");
  const modes = permissionOptions("antigravity");
  assert.deepEqual(modes.map(item => item.value), ["default", "accept-edits", "auto", "bypassPermissions"]);
  assert.equal(modes.some(item => item.value === "plan"), false);
  const unlimited = modes.find(item => item.value === "bypassPermissions");
  assert.equal(unlimited?.label, "无限制模式");
  assert.equal(unlimited?.icon, "claudeBypass");
  assert.equal(permissionModeKnown("antigravity", "accept-edits"), true);
  assert.equal(permissionModeKnown("antigravity", "bypassPermissions"), true);
  assert.equal(permissionModeKnown("antigravity", "plan"), false);
  assert.equal(permissionLabel("antigravity", "accept-edits"), "自动编辑");
  assert.equal(permissionLabel("antigravity", "bypassPermissions"), "无限制");
  assert.equal(permissionLabel("antigravity", ""), "询问确认");

  const css = loadHarnessCss();
  assert.ok(css.findRules(".permission-button[data-permission-backend=antigravity][data-permission-mode=bypassPermissions]").length > 0);
  assert.ok(css.findRules(/\.composer-antigravity-permissions-popup \.popup-option\[data-value=bypassPermissions\]/).length > 0);
  assert.ok(css.findRules(".composer-antigravity-permissions-popup .popup-note").length > 0);

  const capabilitiesSource = await readFile(new URL("../../assets/harness/features/session/capabilities.js", import.meta.url), "utf8");
  const iconsSource = await readFile(new URL("../../assets/harness/ui/icons.js", import.meta.url), "utf8");
  assert.match(capabilitiesSource, /export function antigravityThreadId\(id\)/);
  assert.match(capabilitiesSource, /antigravityThreadId\(id\) \? "antigravity"/);
  assert.match(iconsSource, /antigravity:\s*'<path /);
  assert.match(iconsSource, /\["codex", "claude", "antigravity"\]\.includes\(name\)/);
});


test("Antigravity 无需点击自动刷新，5h/7d 分组一起展示并支持邮箱脱敏与本地预测", async () => {
  const [badgeSource, segmentedSource, source] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/badge.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/segmented.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/claude-usage.js", import.meta.url), "utf8"),
  ]);
  const requests = [], nodes = [];
  const makeNode = (tag, className = "", text = "") => {
    let ownText = String(text);
    return {
      tag, className, hidden: false, dataset: {}, attributes: {}, style: {}, children: [], isConnected: true,
      get textContent() { return ownText + this.children.map(child => child.textContent).join(""); },
      set textContent(value) { ownText = String(value); this.children = []; },
      append(...items) { this.children.push(...items.filter(Boolean)); },
      replaceChildren(...items) { this.children = items.filter(Boolean); },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      hasAttribute(k) { return Object.hasOwn(this.attributes, k); },
      matches() { return false; },
      showPopover() {}, hidePopover() {}, remove() { this.isConnected = false; },
      getBoundingClientRect() { return { left: 900, right: 1000, top: 700, bottom: 724, width: 100, height: 24 }; }
    };
  };
  const trigger = makeNode("button", "claude-usage");
  let tick = Date.parse("2026-11-26T15:00:00Z");
  const context = rawVm.createContext({
    Date: class extends Date { static now() { return tick; } },
    Math, Number, Object, Array, Set, Map, JSON, Intl, AbortController,
    formatDateTime, formatExactTokenCount, formatQuotaResetCompact, formatQuotaResetDetailed, formatTokenCount,
    setTimeout() { return 1; }, clearTimeout() {},
    $: selector => selector === "#claude-usage" ? trigger : selector === "#prompt" ? makeNode("textarea") : null,
    element: makeNode,
    icon: name => makeNode("span", `ui-icon ${name}`),
    closePopup() {}, closeComposerMenus() {}, fitComposerMetrics() {},
    api(path, payload) {
      let resolve, reject;
      const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
      requests.push({ path, payload, resolve, reject });
      return promise;
    },
    connected: true, creating: false, pageLeaving: false, selectedId: "antigravity-demo-1",
    selectedModel: "gemini-4-neon",
    modelDefaults: { model: "gemini-4-neon" },
    session: { device: { id: "dev-1", createdAtMs: 1 }, capabilities: { claudeSubscriptionUsage: true, antigravityUsage: true } },
    sidebar: { recent: [{ id: "antigravity-demo-1", backend: "antigravity", instanceId: "antigravity:local" }], pinnedThreads: [], projects: [] },
    thread: { id: "antigravity-demo-1", backend: "antigravity", instanceId: "antigravity:local", model: "gemini-4-neon" },
    document: { hidden: false, activeElement: null, body: { append: node => nodes.push(node) } },
    window: { innerWidth: 1200, innerHeight: 800, visualViewport: null },
    isClaude: () => false,
    isAntigravity: () => true,
    privateInputScope: () => "scope-1",
    activeInstanceId: () => "antigravity:local",
    sessionInstanceEnabled: () => true,
    currentThreadDisplay: () => ({ id: "antigravity-demo-1", model: context.selectedModel }),
  });
  const strip = code => code
    .replace(/^import[\s\S]*?;\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:let|const|function)\b)/g, "");
  const body = [badgeSource, segmentedSource, source].map(strip).join("\n");
  wiredVm.runInContext(body + "\nthis.mount = mountClaudeUsage; this.sync = syncClaudeUsage;", context);
  context.mount();
  context.sync();
  assert.equal(trigger.hidden, true);
  assert.equal(trigger.children.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.backend, "antigravity");
  assert.equal(requests[0].payload.bootstrapGroup, undefined);
  assert.equal(requests[0].payload.manualRefresh, undefined);
  assert.equal(requests[0].payload.includeLocal, undefined,"首次查询不扫描预测");
  context.sync();
  assert.equal(requests.length, 1, "自动读取进行中不重复发起查询");
  assert.equal(nodes.length,0);
  const fiveHourReset = "2026-11-26T17:00:00Z";
  const sevenDayReset = "2026-12-03T07:00:00Z";
  requests[0].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    usage: {
      source: "antigravity-native-usage",
      observedAtMs: tick,
      hostLocal: true,
      accountEmail: "demo.user@example.com",
      subscriptionType: "Google AI Pro",
      groups: [
        {
          id: "gemini",
          label: "Gemini",
          name: "Gemini Models",
          fiveHour: { usedPercentage: 16.25, resetsAt: fiveHourReset },
          sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset }
        },
        {
          id: "thirdParty",
          label: "Claude · GPT",
          name: "Claude and GPT models",
          fiveHour: { usedPercentage: 0, resetsAt: null },
          sevenDay: { usedPercentage: 0, resetsAt: null }
        }
      ],
      fiveHour: { usedPercentage: 16.25, resetsAt: fiveHourReset },
      sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset }
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(trigger.hidden, false);
  assert.deepEqual(Array.from(trigger.children, node => node.children[0]?.textContent), ["5h", "7d"]);
  assert.equal(usageBarPercent(trigger, "5h"), "84%");
  assert.equal(usageBarPercent(trigger, "7d"), "70%");

  // 切换到 Claude Opus 5.5 模型时，右下角自动展示 Claude · GPT 分组额度（100% / 100%）
  context.selectedModel = "claude-opus-5-5";
  context.sync();
  assert.equal(usageBarPercent(trigger, "5h"), "100%");
  assert.equal(usageBarPercent(trigger, "7d"), "100%");

  // 切回 Gemini 模型并展开弹层：验证邮箱脱敏、眼睛开关、简化等级标签与本地消耗预测。
  context.selectedModel = "gemini-4-neon";
  context.sync();
  trigger.onclick();
  assert.equal(nodes.filter(node => node.isConnected).length, 1);
  assert.equal(requests.length, 2, "第二次打开只发一个请求，由服务端检查账号并复用额度");
  assert.equal(requests[1].payload.includeLocal, true);
  assert.equal(requests[1].payload.manualRefresh, undefined, "正常请求不再受手动刷新标记控制");
  requests[1].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "first-login", profile: { accountEmail:"demo.user@example.com", subscriptionType:"Google AI Pro" },
    usage: {
      source: "antigravity-native-usage",
      accountEmail:"demo.user@example.com", subscriptionType:"Google AI Pro",
      observedAtMs: tick,
      hostLocal: true,
      groups: [
        {
          id: "thirdParty",
          label: "Claude · GPT",
          fiveHour: { usedPercentage: 0, resetsAt: null },
          sevenDay: { usedPercentage: 0, resetsAt: null }
        },
        {
          id: "gemini",
          label: "Gemini",
          fiveHour: {
            usedPercentage: 16.25,
            resetsAt: fiveHourReset,
            metrics: {
              source: "antigravity-local-journal",
              observedAtMs: tick,
              tokensObservedAtMs: tick,
              costObservedAtMs: tick,
              windowStartMs: Date.parse(fiveHourReset) - 18000000,
              windowEndMs: Date.parse(fiveHourReset),
              usedCostUsd: 3.25,
              usedTokens: 1625000
            }
          },
          sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset }
        }
      ]
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  const tipNode = nodes.at(-1);
  const titleRow = tipNode.children[0];
  assert.equal(titleRow.children[0].textContent, "dem***@example.com");
  assert.equal(titleRow.children[2].textContent, "Pro");
  assert.equal(titleRow.children[2].attributes["aria-label"], "订阅等级：Pro");
  assert.doesNotMatch(titleRow.children[2].title, /Google AI/);
  assert.equal(rawVm.runInContext("claudeUsageState.value.subscriptionType", context),
    "Google AI Pro", "只简化显示，不改原始等级");
  for (const [type, label] of [["Google AI Ultra", "Ultra"], ["google ai plus", "Plus"],
    ["Pro", "Pro"], ["Google AI", ""]]) {
    const subscription = context.claudeUsageSubscription({ source: "antigravity-native-usage", subscriptionType: type });
    assert.equal(subscription.label, label);
    assert.equal(subscription.type, type);
  }
  assert.equal(context.claudeUsageSubscription({
    source: "claude-native-usage", subscriptionType: "Google AI Pro"
  }).label, "Google AI Pro", "AGY 的显示规则不能影响 Claude");
  titleRow.children[1].onclick();
  assert.equal(titleRow.children[0].textContent, "demo.user@example.com");

  const tabs = tipNode.children[1];
  assert.ok(tabs.className.includes("claude-usage-groups"));
  assert.ok(tabs.className.includes("ui-segmented"));
  assert.equal(tabs.children.length, 2);
  assert.deepEqual(
    Array.from(tabs.children, tab => tab.textContent),
    ["Gemini", "Claude · GPT"],
    "即使上游或旧缓存按 thirdParty 在前返回，弹层分组按钮仍须固定为左 Gemini、右 Claude · GPT"
  );
  const firstSectionStats = tipNode.children[2].children[2].children[0];
  assert.equal(firstSectionStats.children[0].children[1].textContent, "$3.25");
  assert.equal(firstSectionStats.children[0].children[3].textContent, "1.6M");
  assert.equal(firstSectionStats.children[1].children[1].textContent, "$20.00");
  assert.equal(firstSectionStats.children[1].children[3].textContent, "10M");

  // 点击弹层分组切换到 Claude · GPT：满额未开始计时窗口固定显示完整时长（5h / 7d，hover 为 5小时 / 7天），不显示“未开始”或多余解释
  tabs.children[1].onclick();
  const thirdParty5h = tipNode.children[2].children[2].children.at(-1);
  const thirdParty7d = tipNode.children[3].children[2].children.at(-1);
  assert.equal(thirdParty5h.textContent, "5h");
  assert.equal(thirdParty5h.title, "5小时");
  assert.equal(thirdParty5h.attributes["aria-label"], "重置时间：5小时");
  assert.equal(thirdParty7d.textContent, "7d");
  assert.equal(thirdParty7d.title, "7天");
  assert.equal(thirdParty7d.attributes["aria-label"], "重置时间：7天");
  trigger.onclick();
  tick += 60001;
  context.sync();
  assert.equal(requests.length, 3, "超过 60 秒后无需点击就自动查询");
  assert.equal(requests[2].payload.includeLocal, undefined, "弹窗关闭时自动查询不扫描本地转录");
  trigger.onclick();
  assert.equal(requests.length, 3, "自动查询进行中点击不会重复请求");
  requests[2].resolve({ ok:true, backend:"antigravity", instanceId:"antigravity:local",
    accountScope:"second-login", profile:{accountEmail:"new.user@example.com",subscriptionType:null}, usage:null });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.at(-1).isConnected,false);
  assert.equal(trigger.hidden,true,"换号后没有双窗口就隐藏全部旧数据");
  assert.equal(requests.length,3,"空额度响应和保持弹窗打开不会发起第二次读取");
  assert.equal(rawVm.runInContext("claudeUsageCache.get(claudeUsageState.key)?.profile?.accountEmail",context),
    "new.user@example.com","账号资料独立于额度窗口缓存");
  tick += 8 * 24 * 60 * 60 * 1000;
  rawVm.runInContext("rememberClaudeUsage(claudeUsageState)", context);
  assert.equal(rawVm.runInContext("claudeUsageCache.get(claudeUsageState.key)?.profile?.accountEmail",context),
    "new.user@example.com","账号资料超过 72 小时仍应长期保留复用，不按时间自动淘汰");
  context.document.hidden = true;
  tick += 60001;
  context.sync();
  assert.equal(requests.length, 3, "后台页面不继续查询");
  context.document.hidden = false;
  context.sync();
  assert.equal(requests.length, 4, "恢复前台后自动补查，不需要点击");
  requests[3].reject(new Error("TUI 额度查询超时"));
  context.notice = () => {};
  await new Promise(resolve => setImmediate(resolve));
  context.sync();
  assert.equal(requests.length, 4, "查询失败后遵守 60 秒退避");

  // 额外核对：斜杠技能缓存隔离、权限目录缓存无死循环与内置工具展示语义
  const skillCatalogSource = await readFile(new URL("../../assets/harness/features/composer/skill-catalog.js", import.meta.url), "utf8");
  const optionsStateSource = await readFile(new URL("../../assets/harness/features/composer/options-state.js", import.meta.url), "utf8");
  const activityStateSource = await readFile(new URL("../../assets/harness/features/messages/activity-state.js", import.meta.url), "utf8");
  assert.match(skillCatalogSource, /isolatedSkillBackend\(scope\)/);
  assert.match(optionsStateSource, /\["claude", "antigravity"\]\.includes\(value\.backend\)/);
  assert.match(activityStateSource, /\["claude", "antigravity"\]\.includes\(item\.source\)/);
});


test("Antigravity 历史会话在详情尚未加载时也能识别已启用实例，并支持完整实例设置", async () => {
  const instancesSource = await readFile(new URL("../../assets/harness/features/session/instances.js", import.meta.url), "utf8");
  const context = rawVm.createContext({
    Object, Array, Map, Set, JSON,
    notice() {},
    creating: false,
    selectedId: "antigravity-discovered-1",
    session: { device: { id: "dev-1" } },
    sidebar: {
      recent: [{ id: "antigravity-discovered-1", backend: "antigravity", instanceId: "antigravity:local" }],
      pinnedThreads: [],
      projects: []
    },
    thread: null,
    appearance: { sessionInstances: { "codex:local": true, "antigravity:local": true }, sessionTypes: { codex: true } },
    creationInstanceId: "codex:local",
    conversationBackend: item => item?.backend || (String(item?.id || "").startsWith("antigravity-") ? "antigravity" : "codex"),
    currentThreadDisplay: () => null,
  });
  const body = instancesSource
    .replace(/^import[\s\S]*?;\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:let|const|function)\b)/g, "");
  wiredVm.runInContext(
    body + "\nthis.activeId = activeInstanceId; this.enabled = sessionInstanceEnabled; this.convId = conversationInstanceId;",
    context
  );
  // 即使 sessionInstances 尚未返回且 thread=null，点击已发现的 Antigravity 会话仍能识别出已启用实例
  assert.equal(context.activeId(), "antigravity:local");
  assert.equal(context.enabled(context.activeId()), true);
  // 即使 sidebar 尚未命中、仅有会话 ID，也应回退到已启用的 Antigravity 实例而非返回空字符串
  assert.equal(context.convId({ id: "antigravity-other-2" }), "antigravity:local");

  // 验证权限与实例设置前端已放开所有实例统一模型显示设置及 Antigravity 钩子
  const permissionsSource = await readFile(new URL("../../assets/harness/permissions.js", import.meta.url), "utf8");
  const instanceSettingsSource = await readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8");
  assert.match(permissionsSource, /permissionOptions\(record\.backend, record\.supportedModes\)/);
  assert.doesNotMatch(instanceSettingsSource, /\["claude", "antigravity"\]\.includes\(record\.backend\)/);
  assert.match(instanceSettingsSource, /instance-model-visibility-trigger/);
  assert.match(instanceSettingsSource, /name === "hooks" \? "hook" : "server"/);
});


test("所有会话实例统一使用多选菜单管理显示模型并支持连续勾选串行保存", async () => {
  const module = await readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8");
  const popupSource = await readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8");
  assert.match(popupSource, /const hasPinned = hasHeader \|\| hasFooter;/);
  assert.match(popupSource, /trigger\.popupEmptyText \|\| \(hasPinned \? "本机暂无可用项目" : "暂无可用选项"\)/);

  const start = module.indexOf("  function currentHiddenModelIds()");
  const end = module.indexOf("  function renderInventory()", start);
  assert.ok(start >= 0 && end > start);

  const element = (tag, className = "", text = "") => {
    const node = {
      tag, className, textContent: String(text), children: [], attributes: {}, isConnected: true,
      disabled: false, settingsUnsupported: false,
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = [...children]; },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return this.attributes[key] ?? null; },
    };
    return node;
  };

  for (const backend of ["codex", "claude", "antigravity"]) {
    const saved = [];
    let popupRenders = 0;
    const visibilityTrigger = element("button", "select-trigger instance-model-visibility-trigger");
    const context = {
      record: {
        backend,
        settings: { hiddenModelIds: ["m2"] },
        models: [
          { model: "m1", displayName: "Model One" },
          { model: "m2", displayName: "Model Two" },
          { model: "m3", displayName: "m3" },
        ],
        capabilityError: "",
      },
      selected: `${backend}:local`,
      recordIdentity: `id:${backend}`,
      savingHidden: false,
      pendingHidden: null,
      queuedHidden: null,
      visibilityTrigger,
      content: element("div"),
      controls: new Set(),
      activePopup: { trigger: visibilityTrigger },
      element,
      icon: name => element("span", `icon-${name}`),
      fieldCopy: (label, description) => ({ label, description }),
      section(parent, label) { const card = element("section"); card.label = label; parent.append(card); return card; },
      identityWritable: () => true,
      writable: () => true,
      sync: () => {},
      renderPopup: () => { popupRenders++; },
      save: payload => { saved.push(JSON.parse(JSON.stringify(payload))); },
    };
    rawVm.createContext(context);
    rawVm.runInContext(module.slice(start, end), context);

    context.renderModelVisibility();
    assert.equal(context.content.children.length, 1, `${backend} 应渲染单张显示模型卡片`);
    assert.equal(context.content.children[0].label, "显示模型");
    assert.equal(visibilityTrigger.children[0].textContent, "已显示 2/3 个模型");
    assert.equal(visibilityTrigger.settingsUnsupported, false);
    assert.equal(visibilityTrigger.menuOptions.length, 4, "3 个模型 + 底部全部显示");
    assert.deepEqual(
      Array.from(visibilityTrigger.menuOptions.slice(0, 3), o => [o.value, o.checkable, o.selected, o.keepOpen, o.description]),
      [
        ["m1", true, true, true, "m1"],
        ["m2", true, false, true, "m2"],
        ["m3", true, true, true, ""],
      ],
    );
    const showAll = visibilityTrigger.menuOptions[3];
    assert.equal(showAll.footer, true);
    assert.equal(showAll.separatorBefore, true);
    assert.equal(showAll.keepOpen, true);
    assert.equal(showAll.disabled, false);

    // 连续勾选两次：第一次立即发起保存，第二次在 savingHidden=true 期间入队合并并立即刷新多选菜单
    visibilityTrigger.menuOptions[0].action();
    assert.equal(context.savingHidden, true);
    assert.deepEqual(saved, [{ hiddenModelIds: ["m2", "m1"] }]);
    assert.equal(visibilityTrigger.children[0].textContent, "已显示 1/3 个模型");
    assert.equal(popupRenders, 1);

    visibilityTrigger.menuOptions[2].action();
    assert.deepEqual(saved, [{ hiddenModelIds: ["m2", "m1"] }], "保存飞行中不并发重复请求");
    assert.deepEqual(Array.from(context.queuedHidden), ["m2", "m1", "m3"]);
    assert.equal(visibilityTrigger.children[0].textContent, "已全部隐藏（0/3）");
    assert.equal(popupRenders, 2);

    // 点击底部“全部显示”清空隐藏名单
    visibilityTrigger.menuOptions[3].action();
    assert.deepEqual(Array.from(context.queuedHidden), []);
    assert.equal(visibilityTrigger.children[0].textContent, "全部显示（3）");
    assert.equal(visibilityTrigger.menuOptions[3].disabled, true);
  }

  // 空目录但有历史隐藏项时允许打开菜单恢复全部显示；无目录且无隐藏项时禁用
  const emptyTrigger = element("button", "select-trigger instance-model-visibility-trigger");
  const emptyCtx = {
    record: { backend: "codex", settings: { hiddenModelIds: [] }, models: [], capabilityError: "CLI 未响应" },
    selected: "codex:local", recordIdentity: "id:codex",
    savingHidden: false, pendingHidden: null, queuedHidden: null,
    visibilityTrigger: emptyTrigger, content: element("div"), controls: new Set(),
    activePopup: null, element, icon: name => element("span", `icon-${name}`),
    fieldCopy: (label, description) => ({ label, description }),
    section(parent, label) { const card = element("section"); card.label = label; parent.append(card); return card; },
    writable: () => true, renderPopup() {}, save() {},
  };
  rawVm.createContext(emptyCtx);
  rawVm.runInContext(module.slice(start, end), emptyCtx);
  emptyCtx.renderModelVisibility();
  assert.equal(emptyTrigger.settingsUnsupported, true);
  assert.equal(emptyTrigger.children[0].textContent, "暂无可选模型");
  assert.match(emptyTrigger.popupEmptyText, /CLI 未响应/);
  assert.ok(emptyCtx.content.children.some(node => node.textContent.includes("CLI 未响应")));

  emptyCtx.record.settings.hiddenModelIds = ["old-model"];
  emptyCtx.content.children = [];
  emptyCtx.renderModelVisibility();
  assert.equal(emptyTrigger.settingsUnsupported, false, "存在历史隐藏项时须允许打开恢复全部显示");
  assert.equal(emptyTrigger.children[0].textContent, "已隐藏 1 个模型");
  assert.equal(emptyTrigger.menuOptions.at(-1).disabled, false);
});


test("真实实例设置页、缓存与公共菜单联动：首次保存不禁用多选触发器，支持连续勾选串行合并保存并保留只读与跨端冲突拦截", async () => {
  const stripModule = code => code
    .replace(/^\s*import\s[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/g, "");
  const [badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode, cacheCode, pageCode] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/badge.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/button.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/switch.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/state-block.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/position.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/select.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings-cache.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
  ]);

  let document;
  class FakeNode {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.textContent = String(text);
      this.children = []; this.attributes = new Map(); this.dataset = {};
      this.style = { setProperty() {} }; this.parentElement = null;
      this.isConnected = tag === "body"; this.disabled = false; this.hidden = false;
      this.value = ""; this.checked = false; this.indeterminate = false; this.scrollTop = 0;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(" ").filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        toggle: (n, force) => {
          const set = new Set(this.className.split(" ").filter(Boolean));
          if (force ?? !set.has(n)) set.add(n); else set.delete(n);
          this.className = [...set].join(" ");
        },
      };
    }
    setConnected(state) {
      this.isConnected = state;
      for (const child of this.children) child.setConnected?.(state);
    }
    append(...children) {
      for (const child of children) {
        if (!child) continue;
        if (child.parentElement) {
          child.parentElement.children = child.parentElement.children.filter(c => c !== child);
        }
        child.parentElement = this;
        this.children.push(child);
        child.setConnected?.(this.isConnected);
      }
    }
    insertBefore(child, before) {
      const index = this.children.indexOf(before);
      assert.ok(index >= 0);
      if (child.parentElement) {
        child.parentElement.children = child.parentElement.children.filter(c => c !== child);
      }
      child.parentElement = this;
      this.children.splice(index, 0, child);
      child.setConnected?.(this.isConnected);
    }
    replaceChildren(...children) {
      for (const child of this.children) { child.parentElement = null; child.setConnected?.(false); }
      this.children = [];
      this.append(...children);
    }
    contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    closest() { return null; }
    focus() { document.activeElement = this; this.onfocus?.(); }
    click() { if (!this.disabled) this.onclick?.(); }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 200, top: 120, right: 440, bottom: 156, width: 240, height: 36 }; }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      }
      this.parentElement = null;
      this.setConnected(false);
    }
    querySelectorAll(selector) {
      const descendants = [];
      const visit = node => {
        for (const child of node.children || []) { descendants.push(child); visit(child); }
      };
      visit(this);
      return descendants.filter(node => selector.split(",").some(part => {
        if (part.startsWith(".") && !(node.className || "").split(" ").includes(part.slice(1))) return false;
        if (part.startsWith("button") && node.tag !== "button") return false;
        if (part.includes(":not(:disabled)") && node.disabled) return false;
        const checked = part.match(/\[(aria-selected|aria-checked)="true"\]/);
        return !checked || node.getAttribute(checked[1]) === "true";
      }));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    dispatchEvent(event) { if (event.type === "change") this.onchange?.(event); }
  }
  const element = (tag, className = "", text = "") => new FakeNode(tag, className, text);
  const button = (text, label, action, className = "") => {
    const node = element("button", className, text);
    node.setAttribute("aria-label", label);
    node.title = label;
    node.onclick = action;
    return node;
  };
  document = {
    activeElement: null,
    body: element("body"),
    createTextNode: text => ({ textContent: String(text), setConnected() {}, contains: () => false }),
  };

  const instances = [{
    id: "codex:local", backend: "codex", label: "Codex", ready: true,
    environmentId: "local", distribution: "", user: "", home: "/home/codex", executable: "codex.exe",
  }];
  const sharedListeners = new Set();
  const sharedSettingsState = { epoch: "ep-1", instanceRevision: 1 };
  const pendingSaves = [];
  const apiCalls = [];
  let serverHidden = ["m2"];
  let serverPrefRev = 1;
  let serverInstRev = 1;
  const makeSnapshot = (updated = false) => ({
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    settingsEpoch: sharedSettingsState.epoch,
    instanceRevision: serverInstRev,
    path: "/home/codex/config.toml",
    revision: "rev-1",
    preferenceRevision: `pref-${serverPrefRev}`,
    readOnly: false,
    readOnlyReason: "",
    updated,
    capabilities: {},
    capabilityError: "",
    extraSettings: [
      { id: "compactionModel", kind: "enum", label: "压缩模型", group: "缓存与压缩", description: "",
        readOnly: true, readOnlyReason: "暂跟随会话模型", options: [{ value: "session", label: "跟随会话模型" }] },
      { id: "remoteCompactionV2", kind: "boolean", label: "Remote Compaction V2", group: "缓存与压缩",
        description: "开启时将 provider name 写为 OpenAI，启用 Codex 远程压缩 V2。", readOnly: false, options: [] },
      { id: "reasoningSummary", kind: "enum", label: "思考摘要", group: "连接与模型推理", description: "测试",
        readOnly: false, options: [{ value: "detailed", label: "详细" }] },
    ],
    models: [
      { model: "m1", displayName: "Model One", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m1") },
      { model: "m2", displayName: "Model Two", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m2") },
      { model: "m3", displayName: "Model Three", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m3") },
    ],
    settings: {
      todo: true, memories: false, memoriesAllowTools: true, multiAgent: true, goals: false,
      persistentSideThreads: false, compactionModel: "session", remoteCompactionV2: true,
      reasoningSummary: null, ultraReasoningEnabled: false, hiddenModelIds: [...serverHidden],
    },
    connection: { mode: "account", email: "alice@example.com", plan: "Pro", apiName: "", apiUrl: "", canConfigureApi: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。" },
  });

  const context = rawVm.createContext({
    AbortController, DOMException, Event, Set, Map, JSON, Date, Object, Array, Number, String, Boolean, Math, Error, Promise,
    setTimeout, clearTimeout,
    window: { innerWidth: 1200, innerHeight: 800, visualViewport: null },
    navigator: { platform: "Win32", userAgent: "" },
    document,
    element,
    button,
    icon: name => element("span", "ui-icon", name),
    confirmAction: async () => true,
    openSettingsPrompt: () => null,
    mountInstanceApiSettings: () => ({ dispose() {} }),
    connected: true,
    nativeConnectionVersion: 1,
    session: { scope: "local", readOnly: false },
    readCache: { remove: async () => {} },
    loadModels: async () => [],
    refreshSkillCatalog: async () => {},
    updateComposer: () => {},
    privateInputScope: s => s?.scope || "",
    activeInstanceId: () => "codex:local",
    availableSessionInstances: () => instances,
    sessionInstances: instances,
    sessionInstanceEnabled: () => true,
    loadSessionInstances: async () => instances,
    setInstanceDisplay: async () => {},
    invalidateModelSettings: () => {},
    selectedEffort: "",
    readMainComposerState: () => ({ selectedEffort: context.selectedEffort }),
    setSelectedEffort: () => {},
    effortLabels: { low: "低", medium: "中", high: "高", xhigh: "极高", ultra: "Ultra" },
    sharedSettingsWritable: s => !!s && !s.readOnly,
    sharedSettingsState,
    subscribeSharedSettings: fn => { sharedListeners.add(fn); return () => sharedListeners.delete(fn); },
    notice: () => {},
    api: (path, payload) => {
      apiCalls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
      if (path === "/api/settings/instance" && payload.operation !== "save") {
        return Promise.resolve(makeSnapshot(false));
      }
      if (path === "/api/settings/instance" && payload.operation === "save") {
        return new Promise((resolve, reject) => {
          pendingSaves.push({ payload: JSON.parse(JSON.stringify(payload)), resolve, reject });
        });
      }
      return Promise.reject(new Error(`unexpected api ${path}`));
    },
  });

  rawVm.runInContext(
    [badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode, cacheCode, pageCode].map(stripModule).join("\n"),
    context,
  );
  const getActivePopup = () => rawVm.runInContext("activePopup", context);

  const page = element("div", "appearance-settings-page");
  document.body.append(page);
  const mounted = context.mountInstanceSettingsPage({ page, section: "general" });
  await mounted.show();

  const findById = id => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const c of node.children || []) stack.push(c);
    }
    return null;
  };
  const trigger = findById("settings-general-hiddenModelIds");
  const todoSwitch = findById("settings-general-todo");
  assert.ok(trigger && todoSwitch);
  const visibilityRows = page.querySelectorAll(".instance-model-visibility-row");
  assert.equal(visibilityRows.length, 1, "显示模型行应带专用类名以便手机端纵向排列");
  assert.ok(visibilityRows[0].children.includes(trigger), "显示模型多选触发器应位于该行内");
  // 使用结构化规则级联序号与媒体查询上下文校验先后顺序，兼容样式拆文件与 @layer 包裹。
  const css = loadHarnessCss();
  const baseVisibilityRule = css.findRules(
    ".appearance-screen .select-trigger.instance-model-visibility-trigger",
    { media: null },
  ).at(-1);
  const mobileVisibilityRule = css.findRules(
    ".appearance-screen .instance-settings-content .select-trigger.instance-model-visibility-trigger",
    { media: /max-width:\s*760px/ },
  ).at(-1);
  assert.ok(
    baseVisibilityRule && mobileVisibilityRule && mobileVisibilityRule.order > baseVisibilityRule.order,
    "手机端显示模型 100% 宽度规则必须位于基础 240px 规则之后，防止窄屏将左侧文案挤成单字竖排",
  );
  const mobileRowRule = css.findRules(
    ".appearance-screen .instance-settings-content .appearance-card .instance-model-visibility-row",
    { media: /max-width:\s*760px/ },
  ).at(-1);
  assert.ok(
    mobileRowRule && mobileRowRule.order > baseVisibilityRule.order,
    "手机端显示模型纵向排列规则必须位于后置媒体查询内",
  );
  assert.equal(findById("settings-general-model"), null, "实例默认值（默认模型）已移除");
  assert.equal(findById("settings-general-reasoningEffort"), null, "实例默认值（默认思考深度）已移除");
  const sectionHeadings = page.querySelectorAll(".instance-settings-section-heading")
    .map(node => node.children.map(child => child.textContent || "").join(""));
  assert.deepEqual(
    sectionHeadings,
    ["显示模型", "缓存与压缩", "连接与模型推理", "子智能体", "记忆", "高级选项"],
    "Codex 会话实例主体应严格按「显示模型 → 缓存与压缩 → 连接与模型推理 → 子智能体 → 记忆 → 高级选项」顺序呈现",
  );
  // 核对接入方式默认脱敏展示与 20px 紫色计划标签，以及账号模式不显示 API 设置按钮。
  const emailSpan = page.querySelectorAll(".instance-identity-email")[0];
  assert.equal(emailSpan?.textContent, "ali***@example.com");
  assert.equal(page.querySelectorAll(".instance-identity-plan")[0]?.textContent, "Pro");
  assert.equal(page.querySelectorAll(".instance-api-entry-btn").length, 0, "账号模式不应渲染 API 设置入口按钮");
  // 点击眼睛按钮展开完整邮箱，再次点击恢复脱敏。
  const eyeBtn = page.querySelectorAll(".instance-identity-eye")[0];
  assert.ok(eyeBtn);
  eyeBtn.click();
  assert.equal(page.querySelectorAll(".instance-identity-email")[0]?.textContent, "alice@example.com");
  page.querySelectorAll(".instance-identity-eye")[0].click();
  assert.equal(page.querySelectorAll(".instance-identity-email")[0]?.textContent, "ali***@example.com");
  // 记忆总开关关闭时，工具记忆子开关自动禁用；Remote Compaction V2 渲染为开关。
  assert.equal(findById("settings-general-memoriesAllowTools")?.disabled, true);
  assert.equal(findById("settings-general-remoteCompactionV2")?.type, "checkbox");
  assert.equal(findById("settings-general-responsesWebsocketEnabled")?.disabled, true, "官方接入 WebSocket 开关只读");
  assert.equal(findById("settings-general-responsesWebsocketEnabled")?.checked, true, "官方接入 WebSocket 默认展示开启");
  assert.equal(findById("settings-general-websocket-probe"), null, "已简化为纯开关，不再渲染探测按钮");
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.children[0].textContent, "已显示 2/3 个模型");

  // 1) 打开公共多选弹层并点击第一个模型，触发真实 save()
  trigger.click();
  assert.equal(getActivePopup()?.trigger, trigger, "多选菜单应打开");
  const clickOption = value => {
    const option = getActivePopup()?.list.querySelectorAll("button").find(n => n.dataset.value === value);
    assert.ok(option, `弹层中应存在选项 ${value}`);
    option.click();
  };

  clickOption("m1");
  assert.equal(pendingSaves.length, 1, "首次勾选应立即发出保存请求");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-1");
  assert.equal(context.cachedInstanceSettings("codex:local", "general")?.blocked, true,
    "save() 会先使实例缓存失效（blocked=true）");
  assert.equal(todoSwitch.disabled, true, "保存期间其他控件仍应保持禁用");
  assert.equal(trigger.disabled, false, "本次显示模型保存期间多选触发器不能因自身缓存失效被禁用");
  assert.equal(getActivePopup()?.trigger, trigger, "首次保存期间多选菜单应保持打开");

  // 触发 fitPopup() 不能关闭正在连续勾选的多选菜单
  context.fitPopup();
  assert.equal(getActivePopup()?.trigger, trigger, "fitPopup() 不得关闭未禁用的多选菜单");

  // 2) 首次保存尚未完成时，通过真实 popup.js 按钮点击勾选第二个模型
  clickOption("m3");
  assert.equal(pendingSaves.length, 1, "保存飞行中第二次勾选不能并发重复请求");
  assert.equal(trigger.children[0].textContent, "已全部隐藏（0/3）");
  assert.deepEqual(
    getActivePopup().list.querySelectorAll('button[aria-checked="true"]').map(n => n.dataset.value),
    [],
    "弹层勾选状态应立即反映连续勾选结果",
  );

  // 3) 放行第一次保存回执（带新 preferenceRevision=pref-2），应自动串行发出第二次合并保存
  serverHidden = ["m2", "m1"];
  serverPrefRev = 2;
  serverInstRev = 2;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 1, "第一次保存完成后应自动用新版本发出排队中的第二次保存");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1", "m3"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-2");
  assert.equal(trigger.disabled, false, "第二次保存飞行期间触发器仍保持可连续勾选");
  assert.equal(getActivePopup()?.trigger, trigger);

  // 4) 放行第二次保存回执，全部完成且弹层持续保持打开，其他控件恢复可用
  serverHidden = ["m2", "m1", "m3"];
  serverPrefRev = 3;
  serverInstRev = 3;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 0);
  assert.equal(getActivePopup()?.trigger, trigger, "全部保存完成后多选菜单仍保持打开");
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.children[0].textContent, "已全部隐藏（0/3）");
  assert.equal(findById("settings-general-todo").disabled, false);

  // 5) 权限变只读时，即使处于保存飞行中也立即禁用触发器并关闭菜单
  clickOption("m1"); // 恢复显示 m1
  assert.equal(pendingSaves.length, 1);
  assert.equal(trigger.disabled, false);
  context.session.readOnly = true;
  for (const fn of sharedListeners) fn({ instance: false });
  assert.equal(trigger.disabled, true, "只读切换后必须立即禁用多选触发器");
  assert.equal(getActivePopup(), null, "只读禁用后必须关闭多选菜单");
  serverHidden = ["m2", "m3"];
  serverPrefRev = 4;
  serverInstRev = 4;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  // 6) 第 5 步权限变更导致保存被拒绝后处于待重新读取状态；恢复可写并重新核对后，再测他端更晚变更拦截
  assert.equal(trigger.disabled, true, "只读打断保存后须保持禁用直至重新读取核对");
  context.session.readOnly = false;
  await mounted.show();
  assert.equal(trigger.disabled, false);
  trigger.click();
  assert.equal(getActivePopup()?.trigger, trigger, "重新核对后应可再次打开多选菜单");
  clickOption("m2"); // 发出第 1 次保存：恢复 m2 -> ["m3"]
  assert.equal(pendingSaves.length, 1);
  clickOption("m3"); // 排队第 2 次保存：恢复 m3 -> []
  assert.equal(pendingSaves.length, 1);
  // 模拟他端发布了更晚版本 instanceRevision=10
  for (const fn of sharedListeners) {
    fn({ instance: true, instanceId: "codex:local", epoch: sharedSettingsState.epoch, instanceRevision: 10 });
  }
  serverHidden = ["m3"];
  serverPrefRev = 5;
  serverInstRev = 5; // 落后于 10
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 0, "发现他端更晚变更时不能继续发出旧的排队保存覆盖他端配置");
  mounted.dispose();
});


test("设置页会话实例按上次选择记忆恢复，不再跟随当前选中会话所属实例", async () => {
  const [
    badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode,
    cacheCode, pageCode, dialogCode,
  ] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/badge.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/button.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/switch.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/state-block.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/position.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/select.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings-cache.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(dialogCode, /\bactiveInstanceId\b/, "设置页 dialog.js 不再按当前活跃会话所属实例决定默认目标");
  const stripModule = source => source
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, "");

  const storageMap = new Map();
  const mockStorage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => storageMap.set(key, String(value)),
    removeItem: key => storageMap.delete(key),
  };
  let activeChatInstance = "antigravity:local";
  let instanceCatalog = [
    { id: "codex:local", backend: "codex", label: "Codex 本机", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "codex.exe", error: "" },
    { id: "claude:wsl-ubuntu", backend: "claude", label: "Claude Ubuntu", environmentId: "wsl:Ubuntu", distribution: "Ubuntu", user: "dev", home: "/home/dev", executable: "claude", error: "" },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity 本机", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "agy.exe", error: "" },
  ];

  const mountFreshSession = async (scope = "scope-a") => {
    const makeNode = (tag, className = "", text = "") => {
      const listeners = new Map();
      const node = {
        tagName: String(tag).toUpperCase(), className, textContent: text, children: [], parentElement: null,
        attributes: {}, dataset: {}, style: {}, value: "", checked: false, disabled: false, hidden: false,
        isConnected: true, id: "", title: "", selectOptions: [],
        get classList() {
          const list = () => String(node.className || "").split(/\s+/).filter(Boolean);
          return {
            add: (...names) => { const s = new Set(list()); for (const n of names) if (n) s.add(n); node.className = [...s].join(" "); },
            remove: (...names) => { const s = new Set(list()); for (const n of names) s.delete(n); node.className = [...s].join(" "); },
            toggle: (n, f) => { const s = new Set(list()); const next = f === undefined ? !s.has(n) : !!f; if (next) s.add(n); else s.delete(n); node.className = [...s].join(" "); return next; },
            contains: n => list().includes(n),
          };
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        removeAttribute(k) { delete this.attributes[k]; },
        append(...items) { for (const c of items) if (c && typeof c === "object") { c.parentElement = this; this.children.push(c); } },
        replaceChildren(...items) { this.children = []; this.append(...items); },
        addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
        removeEventListener() {},
        focus() {}, blur() {}, contains: () => false, closest: () => null,
        querySelector: () => null, querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 32, width: 200, height: 32 }),
      };
      return node;
    };
    const element = (t, c, text) => makeNode(t, c, text);
    const button = (text, label, onClick, className = "") => Object.assign(makeNode("button", className, text), { title: label, onclick: onClick });
    const body = makeNode("body");
    const document = {
      body, activeElement: null,
      createElement: t => makeNode(t),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
      addEventListener() {}, removeEventListener() {},
    };
    const requestedInstances = [];
    const context = rawVm.createContext({
      AbortController, DOMException, Event, Set, Map, JSON, Date, Object, Array, Number, String, Boolean, Math, Error, Promise,
      setTimeout, clearTimeout, localStorage: mockStorage,
      window: { innerWidth: 1200, innerHeight: 800, visualViewport: null },
      navigator: { platform: "Win32", userAgent: "" },
      document, element, button, icon: name => makeNode("span", "ui-icon", name),
      confirmAction: async () => true, openSettingsPrompt: () => null,
      mountInstanceApiSettings: () => ({ dispose() {} }),
      connected: true, nativeConnectionVersion: 1,
      session: { scope, readOnly: false },
      readCache: { remove: async () => {} },
      loadModels: async () => [], refreshSkillCatalog: async () => {}, updateComposer: () => {},
      privateInputScope: s => s?.scope || "",
      activeInstanceId: () => activeChatInstance,
      availableSessionInstances: () => instanceCatalog,
      sessionInstances: instanceCatalog,
      sessionInstanceEnabled: () => true,
      loadSessionInstances: async () => instanceCatalog,
      setInstanceDisplay: async () => {}, invalidateModelSettings: () => {},
      selectedEffort: "", setSelectedEffort: () => {},
      sharedSettingsWritable: () => true,
      sharedSettingsState: { epoch: 1, instanceRevision: 1 },
      subscribeSharedSettings: () => () => {},
      notice: () => {},
      api: async (path, payload) => {
        requestedInstances.push(payload.instanceId);
        const inst = instanceCatalog.find(item => item.id === payload.instanceId) || instanceCatalog[0];
        return {
          ok: true, instanceId: inst.id, backend: inst.backend, revision: "r1", preferenceRevision: "p1",
          readOnly: false, settingsEpoch: 1, instanceRevision: 1, models: [], extraSettings: [],
          settings: inst.backend === "codex"
            ? { todo: false, memories: false, multiAgent: false, goals: false, persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds: [] }
            : inst.backend === "claude"
              ? { awaySummaryEnabled: false, promptSuggestionEnabled: false, hiddenModelIds: [] }
              : { hiddenModelIds: [] },
        };
      },
    });
    rawVm.runInContext(
      [badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode, cacheCode, pageCode].map(stripModule).join("\n"),
      context,
    );
    let sharedSelection = "";
    const page = makeNode("div", "appearance-settings-page");
    body.append(page);
    const mounted = context.mountInstanceSettingsPage({
      page, section: "general",
      getSelectedInstance: () => sharedSelection,
      setSelectedInstance: value => { sharedSelection = value; },
    });
    await mounted.show();
    const findSelect = node => {
      if (node.id === "settings-general-instance") return node;
      for (const child of node.children || []) {
        const hit = findSelect(child);
        if (hit) return hit;
      }
      return null;
    };
    return { context, mounted, requestedInstances, select: findSelect(page), getShared: () => sharedSelection };
  };

  // 1) 首次无记忆时，即便当前选中会话是 antigravity:local，进入设置页也选首个可用实例而非跟随当前会话。
  const first = await mountFreshSession("scope-a");
  assert.equal(first.getShared(), "codex:local");
  assert.equal(first.requestedInstances.at(-1), "codex:local");

  // 2) 手动切换到 Claude，退出设置并重建全新模块上下文（模拟刷新/重启），当前会话仍是 Antigravity，再次进入应恢复 Claude。
  first.select.value = "claude:wsl-ubuntu";
  first.select.onchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.getShared(), "claude:wsl-ubuntu");
  first.mounted.dispose();

  activeChatInstance = "codex:local";
  const second = await mountFreshSession("scope-a");
  assert.equal(second.getShared(), "claude:wsl-ubuntu", "再次进入设置页应恢复上一次选择的 Claude 实例，不跟随当前 Codex 会话");
  assert.equal(second.requestedInstances.at(-1), "claude:wsl-ubuntu");

  // 3) 页面内已显式选中 Claude 后，若 Claude 从目录中消失并重新检测，仍保留原目标不悄悄改投其他实例。
  const savedCatalog = instanceCatalog;
  instanceCatalog = savedCatalog.filter(item => item.id !== "claude:wsl-ubuntu");
  await second.mounted.show(true);
  assert.equal(second.select.value, "claude:wsl-ubuntu", "页面内已选实例失效时应保留原目标并停止写入");
  second.mounted.dispose();

  // 4) 退出后重新进入设置页时，若旧记忆实例已不存在，平滑回退首个可用实例；切换不同授权 scope 时不串用记忆。
  const third = await mountFreshSession("scope-a");
  assert.equal(third.getShared(), "codex:local");
  third.mounted.dispose();

  instanceCatalog = savedCatalog;
  const otherScope = await mountFreshSession("scope-b");
  assert.equal(otherScope.getShared(), "codex:local", "不同授权 scope 不应串用另一 scope 的实例记忆");
  otherScope.mounted.dispose();
});


test("Token 明细按双列显示整串数量与金额，汇总行同排显示本轮与累计，悬停与固定均不提供关闭按钮", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const billing = { models: ["model-a"], rows: [
    { kind: "input", tokens: 18400, costUsd: .0368 },
    { kind: "output", tokens: 4800, costUsd: .048 },
    { kind: "cacheRead", tokens: 63200, costUsd: .01264 },
  ], totalTokens: 86400, totalCostUsd: .09744, sessionTotalCostUsd: 3.84 };
  const value = c.normalizeComposerMetrics(h.value({ billing, totalTokens: 20_000_000 }));
  const content = c.composerMetricsDetail(value, [
    ["平均首字", "420ms"], ["本轮耗时", "32s"], ["缓存命中", "77.5%"],
    ["输出速度", "150tk/s"], ["平均速度", "128tk/s"], ["模型耗时", "28.4s"], ["工具耗时", "31.2s"],
  ]);
  const root = c.element("div", "");
  content.render(root, false, () => {});
  assert.match(root.textContent, /model-a输入18\.4k \/ \$0\.04输出4\.8k \/ \$0\.05缓存读取63\.2k \/ \$0\.01/);
  assert.match(root.textContent, /本轮86\.4k \/ \$0\.10累计20M \/ \$3\.84/);
  assert.doesNotMatch(root.textContent, /类型|费用 \$|单价|公式|口径|未缓存|其中|每百万|合计/);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const nodes = flatten(root);
  assert.ok(nodes.every(node => !["table", "thead", "tbody", "tfoot", "tr", "td", "th"].includes(node.tag)));
  assert.equal(nodes.filter(node => node.attributes.role === "listitem").length, 5);
  assert.deepEqual(nodes.filter(node => node.className === "composer-metrics-detail-timing-item")
    .map(node => node.textContent), ["输出速度150tk/s", "平均速度128tk/s", "平均首字420ms", "缓存命中77.5%", "本轮耗时32s", "模型耗时28.4s", "工具耗时31.2s"]);
  assert.deepEqual(nodes.filter(node => node.dataset.slot).map(node => node.dataset.slot),
    ["input", "output", "read", "turn-total", "session-total"]);
  const totalsRow = nodes.find(node => node.className === "composer-metrics-detail-totals");
  assert.ok(totalsRow, "双列汇总行应由 composer-metrics-detail-totals 容器包裹");
  assert.match(nodes.find(node => node.dataset.slot === "input").attributes["aria-label"], /18,400 Token/);
  assert.match(nodes.find(node => node.dataset.slot === "session-total").attributes["aria-label"], /累计 20,000,000 Token，费用 \$3\.84/);
  assert.equal(nodes.filter(node => node.tag === "button").length, 0, "悬停不显示关闭按钮");
  const pinned = c.element("div", "");
  content.render(pinned, true);
  assert.equal(pinned.textContent, root.textContent);
  assert.equal(flatten(pinned).filter(node => node.tag === "button").length, 0);
  // 同轮调用多模型时标题使用 " / " 拼接。
  const multiModelRoot = c.element("div", "");
  c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({ billing: { ...billing, models: ["model-a", "model-b"] } })), [])
    .render(multiModelRoot);
  assert.equal(multiModelRoot.children[0].children[0].textContent, "model-a / model-b");
  // 校验两列等宽网格布局、方案 A 双列汇总行（左本轮/右累计）与单侧汇总跨列回退。
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".composer-metrics-detail-body", "grid-template-columns", /^repeat\(2,\s*minmax\(0,\s*1fr\)\)$/));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-usage", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-timings", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "grid-column", /^1\s*\/\s*-1$/));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "display", "grid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals:first-child", "border-top", "0"));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field :is(.composer-metrics-detail-label, .composer-metrics-detail-fee)",
    "color",
    "inherit",
  ));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field .composer-metrics-detail-value::before",
    "font-weight",
    "400",
  ));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field .composer-metrics-detail-value::after",
    "font-weight",
    "400",
  ));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals.is-single > .composer-metrics-detail-field", "grid-column", /^1\s*\/\s*-1$/));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-pad", "7px", { media: "(max-width: 340px)" }));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-gutter", "8px", { media: "(max-width: 340px)" }));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-gap", "5px", { media: "(max-width: 340px)" }));
  assert.equal(
    css.findRules(/\.composer-metrics-detail-(?:field:nth-child|timing-item:last-child)/)
      .some(rule => rule.declarations.some(d => d.prop === "grid-column" && /^1\s*\/\s*-1$/.test(d.value))),
    false,
  );
  assert.ok(css.hasDeclaration(".composer-metrics-detail-value", "min-width", "0"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-value", "max-width", "100%"));
  assert.ok(css.hasDeclaration(".composer-anchor > .composer-metrics", "cursor", "pointer", { media: null }));
});


test("Token 明细保留未知费用，极小非零费用不显示免费，非法或缺失累计时不伪造整会话费用", () => {
  const h = composerMetricsHarness(), c = h.context;
  const billing = { models: ["model-a"], rows: [
    { kind: "input", tokens: 10, costUsd: .000001 },
    { kind: "output", tokens: 5, costUsd: null },
    { kind: "cacheRead", tokens: 20, costUsd: .00001 },
  ], totalTokens: 35, totalCostUsd: .000011, sessionTotalCostUsd: null };
  const value = c.normalizeComposerMetrics(h.value({ billing }));
  assert.equal(value.billing.totalCostUsd, null);
  assert.equal(value.billing.sessionTotalCostUsd, null);
  const root = c.element("div", "");
  c.composerMetricsDetail(value, []).render(root, false, () => {});
  assert.match(root.textContent, /<\$0\.01/);
  assert.match(root.textContent, /输出5 \/ —/);
  assert.match(root.textContent, /本轮35 \/ —累计5M \/ —/);
  // totalIncomplete=true 时隐藏累计列并清掉整会话费用，单列本轮回退为 is-single 占满整行。
  const incomplete = c.normalizeComposerMetrics(h.value({
    source: "antigravity-acp",
    totalIncomplete: true,
    totalTokens: 5_000_000,
    billing: { ...billing, sessionTotalCostUsd: 9.99 },
  }));
  assert.equal(incomplete.billing.sessionTotalCostUsd, null);
  const incompleteRoot = c.element("div", "");
  c.composerMetricsDetail(incomplete, []).render(incompleteRoot, false, () => {});
  assert.match(incompleteRoot.textContent, /本轮35 \/ —/);
  assert.doesNotMatch(incompleteRoot.textContent, /累计/);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  assert.ok(flatten(incompleteRoot).some(n => n.className === "composer-metrics-detail-totals is-single"));
  // 整会话累计刷新时详情缓存键必须同步变化，驱动已展开浮层原位更新。
  const prevKey = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({
    billing: { models: ["model-a"], rows: [{ kind: "input", tokens: 10, costUsd: .01 }], totalTokens: 10, totalCostUsd: .01, sessionTotalCostUsd: 1.2 },
    totalTokens: 1000,
  })), []).key;
  const nextKey = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({
    billing: { models: ["model-a"], rows: [{ kind: "input", tokens: 10, costUsd: .01 }], totalTokens: 10, totalCostUsd: .01, sessionTotalCostUsd: 1.5 },
    totalTokens: 1000,
  })), []).key;
  assert.notEqual(prevKey, nextKey);
  const invalid = structuredClone(billing);
  invalid.rows.push(invalid.rows[0]);
  assert.equal(c.normalizeComposerMetrics(h.value({ billing: invalid })).billing, null);
  invalid.rows = [{ kind: "input", tokens: -1, costUsd: 1 }];
  assert.equal(c.normalizeComposerMetrics(h.value({ billing: invalid })).billing, null);
  const oldClaude = c.normalizeComposerMetrics(h.value({ source: "claude-native", billing: null,
    inputTokens: 150, cachedInputTokens: 40, outputTokens: 20, turnTokens: 170 }));
  const legacyRoot = c.element("div", "");
  c.composerMetricsDetail(oldClaude, []).render(legacyRoot, false, () => {});
  assert.doesNotMatch(legacyRoot.textContent, /输入/, "没有缓存写入明细时不能把含写入的 Token 当成普通输入");
  const cacheWrites = c.normalizeComposerMetrics(h.value({ totalTokens: null, billing: {
    models: [], rows: [
      { kind: "cacheWrite5m", tokens: 0, costUsd: 0 },
      { kind: "cacheWrite1h", tokens: 2, costUsd: .00001 },
      { kind: "cacheWrite", tokens: 3, costUsd: null },
    ], totalTokens: 5, totalCostUsd: null,
  } }));
  const cacheRoot = c.element("div", "");
  c.composerMetricsDetail(cacheWrites, []).render(cacheRoot, false, () => {});
  assert.match(cacheRoot.textContent, /缓存写入5 \/ —本轮5 \/ —/);
  assert.doesNotMatch(cacheRoot.textContent, /输入|输出|缓存读取|5m|1h|累计/, "有缓存写入也不能为缺失项目补占位");
  // 仅有整会话累计且无分项明细行时，汇总行应为 usage 首子元素并跨满整行（is-single），且正确保留 0 Token / $0.00 与 0 / —。
  const sessionOnlyZero = c.normalizeComposerMetrics(h.value({
    inputTokens: null, outputTokens: null, cachedInputTokens: null, turnTokens: null,
    totalTokens: 0,
    billing: { models: ["model-a"], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: 0 },
  }));
  const sessionOnlyRoot = c.element("div", "");
  c.composerMetricsDetail(sessionOnlyZero, []).render(sessionOnlyRoot, false, () => {});
  const usageChildren = sessionOnlyRoot.children[1].children[0].children;
  assert.equal(usageChildren.length, 1);
  assert.equal(usageChildren[0].className, "composer-metrics-detail-totals is-single");
  assert.equal(usageChildren[0].textContent, "累计0 / $0.00");
  const sessionOnlyUnknownCost = c.normalizeComposerMetrics(h.value({
    inputTokens: null, outputTokens: null, cachedInputTokens: null, turnTokens: null,
    totalTokens: 0,
    billing: { models: ["model-a"], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: null },
  }));
  const sessionUnknownRoot = c.element("div", "");
  c.composerMetricsDetail(sessionOnlyUnknownCost, []).render(sessionUnknownRoot, false, () => {});
  assert.equal(sessionUnknownRoot.children[1].children[0].children[0].textContent, "累计0 / —");
  // 非两源（codex-rollout）上报 totalIncomplete=true 时归一化阶段同样清零整会话费用并隐藏累计列。
  const codexIncomplete = c.normalizeComposerMetrics(h.value({
    source: "codex-rollout",
    totalIncomplete: true,
    totalTokens: 5_000_000,
    billing: { ...billing, sessionTotalCostUsd: 12.34 },
  }));
  assert.equal(codexIncomplete.totalIncomplete, true);
  assert.equal(codexIncomplete.billing.sessionTotalCostUsd, null);
});


test("Token 详情各类指标缺项后保持既有顺序，空指标不产生空容器", () => {
  const c = composerMetricsHarness().context;
  const metrics = { source: "codex-rollout", turnId: "turn", cachedInputTokens: null,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null } };
  const order = ["输出速度", "平均速度", "平均首字", "缓存命中", "本轮耗时", "模型耗时", "工具耗时", "压缩耗时"];
  for (let mask = 0; mask < 1 << order.length; mask++) {
    const entries = order.map((label, index) => [label, mask & 1 << index ? "0ms" : index % 2 ? null : " "]);
    const detail = c.composerMetricsDetail(metrics, [...entries].reverse().concat([["未知指标", "不展示"]]));
    const expected = order.filter((_, index) => mask & 1 << index);
    if (!expected.length) { assert.equal(detail, null); continue; }
    const root = c.element("div"); detail.render(root);
    const sections = root.children[1].children;
    assert.equal(sections.length, 1, "只有指标时不生成空用量区和分隔占位");
    assert.deepEqual(sections[0].children.map(item => item.children[0].textContent), expected);
    assert.ok(sections[0].children.every(item => item.children[1].textContent === "0ms"), "有效零值不能隐藏");
    assert.equal(detail.key, c.composerMetricsDetail(metrics, entries).key, "原始顺序变化不重建同一份详情");
  }
});


test("Token 详情只排列有数据的用量项，保留零值、未知费用并省略未知合计", () => {
  const c = composerMetricsHarness().context;
  const metrics = { source: "claude-native", turnId: "turn", cachedInputTokens: null,
    billing: { models: [], rows: [
      { kind: "cacheWrite", tokens: 5, costUsd: null },
      { kind: "cacheRead", tokens: 0, costUsd: 0 },
      { kind: "output", tokens: 0, costUsd: null }
    ], totalTokens: null, totalCostUsd: null } };
  const root = c.element("div"); c.composerMetricsDetail(metrics, []).render(root);
  const rows = root.children[1].children[0].children;
  assert.deepEqual(rows.map(row => row.dataset.slot), ["output", "read", "write"]);
  assert.match(root.textContent, /输出0 \/ —缓存读取0 \/ \$0\.00缓存写入5 \/ —/);
  assert.doesNotMatch(root.textContent, /输入|本轮|累计|合计/);
  assert.equal(root.children[1].children.length, 1, "没有指标时不生成下方空区");
});


test("缓存写入的三种计价档只显示一格，先合计原始费用再保留两位小数", () => {
  const h = composerMetricsHarness(), c = h.context;
  const rows = [
    { kind: "cacheWrite1h", tokens: 2000, costUsd: .0041 },
    { kind: "input", tokens: 12_800_000, costUsd: 38.4 },
    { kind: "cacheWrite", tokens: 1000, costUsd: .0041 },
    { kind: "output", tokens: 0, costUsd: 0 },
    { kind: "cacheWrite5m", tokens: 100_000, costUsd: .0041 },
  ];
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const render = (rows, tokens) => {
    const billing = {rows, totalTokens: tokens, totalCostUsd: rows.reduce((a,r) => a+r.costUsd, 0), sessionTotalCostUsd: 80};
    const detail = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({billing, cachedInputTokens:0, totalTokens: 25_000_000})), []);
    const root = c.element("div"); detail.render(root);
    return flatten(root.children[1].children[0]).filter(r => r.dataset.slot).map(r => [r.dataset.slot, r.textContent]);
  };
  assert.deepEqual(render(rows, 12_903_000), [
    ["input","输入12.8M / $38.40"], ["output","输出0 / $0.00"], ["read","缓存读取0 / $0.00"],
    ["write","缓存写入103k / $0.01"], ["turn-total","本轮12.9M / $38.41"], ["session-total","累计25M / $80.00"]
  ]);
  const zero = rows.filter(r => !r.kind.startsWith("cacheWrite"));
  zero.push({kind:"cacheWrite5m",tokens:0,costUsd:0});
  assert.deepEqual(render(zero,12_800_000).map(([k]) => k), ["input","output","read","turn-total","session-total"]);
  assert.equal(c.composerMetricsFee(.00499), "<$0.01");
  assert.equal(c.composerMetricsFee(.005), "$0.01");
  assert.equal(c.composerMetricsCompact(999950), "1M");
  assert.equal(c.composerMetricsCompact(999950000), "1B");
});


test("模型耗时、平均速度与平均首字遵循 8 项定稿口径：模型耗时含首字且与输出速度同分母，平均速度展示多轮均值且单轮也显示", async () => {
  const h = composerMetricsHarness(), c = h.context; let detail;
  c.composerTooltips = {update: (_node,_title,content) => {detail=content}};
  const shown = () => { const root=c.element("div"); detail?.render(root); return root.textContent };
  c.syncComposerMetrics();
  h.complete(0, { outputTokens: 4800, timedOutputTokens: 4800, timedRequests: 4, steps: 4, requestDurationMs: 82_360, avgTokensPerSecond: 72.4, avgSpeedTurns: 3, avgFirstTokenMs: 7741, firstTokenMs: 12_580, generationDurationMs: 38_690, llmDurationMs: 9999 });
  await h.flush();
  assert.match(shown(), /输出速度58tk\/s平均速度72tk\/s.*平均首字7\.74s.*模型耗时1m22s/);
  assert.match(h.node.attributes["aria-label"], /平均速度 72tk\/s（3轮均值）/);
  assert.doesNotMatch(shown(), /生成耗时|模型请求耗时|推理|LLM 耗时|9999|3轮均值/);
  assert.doesNotMatch(h.text(), /模型耗时|平均速度|7\.74s/);
  // 单轮有效（avgSpeedTurns === 1）时同样显示平均速度；无 avgFirstTokenMs 时自动回退本轮首字耗时 firstTokenMs。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { outputTokens: 1000, timedOutputTokens: 1000, timedRequests: 2, steps: 2, requestDurationMs: 20_000, avgTokensPerSecond: 50, avgSpeedTurns: 1, avgFirstTokenMs: null, firstTokenMs: 1240, generationDurationMs: 137 });
  await h.flush();
  assert.match(shown(), /输出速度50tk\/s平均速度50tk\/s.*平均首字1\.24s.*模型耗时20s/);
  assert.doesNotMatch(shown(), /生成耗时|模型请求耗时/);
  // 有效请求计时缺失时隐藏输出速度、模型耗时与无效 avgFirstTokenMs；缺少有效 avgSpeedTurns 或 0 速度时忽略平均速度。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { requestDurationMs: null, timedRequests: null, timedOutputTokens: null, tokensPerSecond: null, avgTokensPerSecond: 88, avgSpeedTurns: 0, avgFirstTokenMs: 999, firstTokenMs: 850, llmDurationMs: 9999 });
  await h.flush();
  assert.match(shown(), /平均首字850ms/);
  assert.doesNotMatch(shown(), /输出速度|平均速度|模型耗时|生成耗时|999ms/);
  assert.equal(c.normalizeComposerMetrics(h.value({ avgTokensPerSecond: 0, avgSpeedTurns: 1 })).avgTokensPerSecond, null, "0 输出平均速度应被忽略");
  // 新一轮发起但数据未更新前继续保留上一轮输出速度、平均速度、模型耗时与平均首字，新轮数据到达后立即切换。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, { outputTokens: 480, timedOutputTokens: 480, timedRequests: 2, steps: 2, requestDurationMs: 10_000, avgTokensPerSecond: 64, avgSpeedTurns: 2, avgFirstTokenMs: 973, firstTokenMs: 1180 });
  await h.flush();
  assert.match(shown(), /输出速度48tk\/s平均速度64tk\/s.*平均首字973ms.*模型耗时10s/);
  c.turns.set("next", {id:"next",items:[]}); c.renderComposerMetrics();
  assert.ok(detail, "新一轮数据尚未到达时仍保留上一轮弹窗详情");
  assert.match(shown(), /输出速度48tk\/s平均速度64tk\/s.*平均首字973ms.*模型耗时10s/, "新一轮数据尚未到达时弹窗继续显示上一轮已有数据");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(4, { turnId:"next", steps:1, turnTokens:100, tokensPerSecond:null, requestDurationMs:null, timedRequests:null, timedOutputTokens:null, avgTokensPerSecond:64, avgSpeedTurns:2, avgFirstTokenMs:null, firstTokenMs:null });
  await h.flush();
  assert.match(shown(), /平均速度64tk\/s/, "新轮尚无本轮速度时仍可展示历史有效轮次的平均速度");
  assert.doesNotMatch(shown(), /输出速度|模型耗时|平均首字|生成耗时/, "新一轮数据到达后即切为新轮结果，不沿用上一轮模型耗时");
});
