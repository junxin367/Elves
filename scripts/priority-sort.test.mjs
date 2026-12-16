// 优先事项排序、防挤压、焦点/排队保位、冷启动防回滚、5 秒抑制与三端 Rust 后端事件口径单元测试
// （原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla DOM 渲染与弹窗组件（sidebar/list.js::renderSidebar、ui/popup.js、ui/icons.js、goal/status.js）的纯 DOM 渲染用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSidebarPreferenceStore } from "../assets/harness/recovery-store.js";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const noop = () => {};
const asyncNoop = async () => {};

let protocolTsHookReady = false;
function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        throw err;
      }
    },
  });
}

function addDualMock(mocks, relNoExt, value) {
  mocks[relNoExt] = value;
  mocks[relNoExt + ".ts"] = value;
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
    removeItem(key) {
      data.delete(String(key));
    },
  };
}

function createFakeClock(startMs = 1_765_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();
  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() {
      return nowMs;
    }
  };
  return {
    Date: FakeDate,
    now: () => nowMs,
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, at: nowMs + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = nowMs + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        nowMs = earliest.entry.at;
        earliest.entry.fn();
      }
      nowMs = target;
    },
  };
}

function makePriorityThread(id, { title = id, now = Date.now(), unread = false, active = false, waiting = false, error = false, ...extra } = {}) {
  const attentionState = waiting ? "waiting" : active ? "active" : error ? "error" : unread ? "unread" : "idle";
  return {
    id,
    title,
    backend: "codex",
    instanceId: "codex:local",
    cwd: "/work/a",
    createdAt: now,
    updatedAt: now,
    hasUnreadTurn: unread,
    status: { type: active || waiting ? "active" : error ? "failed" : "idle" },
    priority: { attentionState, active: active || waiting },
    ...extra,
  };
}

const listMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list.ts");
const listStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");
const threadCacheMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");

test("方案 B 优先事项更多功能菜单结构与互斥单选动作（recentPriorityMenuOptions / createPrioritySortSwitchAction）", () => {
  let showPinned = false;
  let sortMode = "default";
  const sortChanges = [];
  const build = () =>
    listMod.recentPriorityMenuOptions(
      showPinned,
      () => {
        showPinned = !showPinned;
      },
      sortMode,
      next => {
        sortChanges.push(next);
        sortMode = next;
      },
    );

  const opts = build();
  assert.deepEqual(
    opts.map(o => [o.groupLabel || null, o.value, o.label, o.selected, o.separatorBefore || false]),
    [
      ["分组显示", "pinned", "置顶", false, false],
      ["排序规则", "prioritySort:default", "加入顺序", true, true],
      [null, "prioritySort:status", "状态优先", false, false],
    ],
  );
  // 重复点击当前已选的「加入顺序」不触发回调
  opts[1].action();
  assert.deepEqual(sortChanges, []);
  // 切换到「状态优先」
  opts[2].action();
  assert.deepEqual(sortChanges, ["status"]);
  assert.equal(sortMode, "status");
  // allowPendingSortSwitch=true 时允许反向切回同值
  const allowPendingAction = listMod.createPrioritySortSwitchAction(
    "status",
    "status",
    () => true,
    next => sortChanges.push(`pending:${next}`),
  );
  allowPendingAction();
  assert.deepEqual(sortChanges, ["status", "pending:status"]);

  // 只读/离线禁用带说明
  const roOpts = listMod.recentPriorityMenuOptions(false, noop, "default", noop, {
    disabled: true,
    disabledReason: "只读模式下不可修改",
  });
  assert.equal(
    roOpts.every(o => o.disabled === true),
    true,
  );
  assert.match(roOpts[2].accessibleLabel, /只读模式下不可修改/);
});

test("需求原例与核心防挤压规则 + 九态分层边界（isRecentPriorityPendingState & reconcileRecentPriorityStatusState）", () => {
  const now = Date.now();
  const baseIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  const pending1 = new Map([
    ["t1", false],
    ["t2", true],
    ["t3", true],
    ["t4", true],
    ["t5", false],
    ["t6", true],
  ]);

  // 1) 初始切换至「状态优先」：待处理层 [t2, t3, t4, t6] 在前，已消除层 [t1, t5] 在后
  const s1 = listMod.reconcileRecentPriorityStatusState(null, baseIds, pending1);
  assert.deepEqual(s1.order, ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 2) 需求原例：第 3 项 t4 在待处理层内从未读变执行中/等待审批/异常（仍 pending=true）-> 绝不挤压前置未读 t2、t3！
  const s2 = listMod.reconcileRecentPriorityStatusState(s1, baseIds, pending1);
  assert.deepEqual(s2.order, ["t2", "t3", "t4", "t6", "t1", "t5"], "待处理层内状态变化不得挤压前置未读会话");

  // 3) 第 1 项 t2 状态消除 -> 沉入已消除层顶部（t1 之前），后置项自然前移补位
  const pending3 = new Map(pending1);
  pending3.set("t2", false);
  const s3 = listMod.reconcileRecentPriorityStatusState(s2, baseIds, pending3);
  assert.deepEqual(s3.order, ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 4) 已消除层的 t5 重新变为执行中 -> 升入待处理层最前面（t3 之前）
  const pending4 = new Map(pending3);
  pending4.set("t5", true);
  const s4 = listMod.reconcileRecentPriorityStatusState(s3, baseIds, pending4);
  assert.deepEqual(s4.order, ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 5) 新会话 t7（执行中）由服务端插入 baseIds 头部 -> 排入待处理层最前面
  const pending5 = new Map(pending4);
  pending5.set("t7", true);
  const s5 = listMod.reconcileRecentPriorityStatusState(s4, ["t7", ...baseIds], pending5);
  assert.deepEqual(s5.order, ["t7", "t5", "t3", "t4", "t6", "t2", "t1"]);

  // 6) 新会话 t8（空闲已读）插入头部 -> 排入已消除层最前面（全部待处理之后、t2 之前）
  const pending6 = new Map(pending5);
  pending6.set("t8", false);
  const s6 = listMod.reconcileRecentPriorityStatusState(s5, ["t8", "t7", ...baseIds], pending6);
  assert.deepEqual(s6.order, ["t7", "t5", "t3", "t4", "t6", "t8", "t2", "t1"]);

  // 7) 九态分层边界：后台任务/待定时发送/仅占用空闲属已消除层，占用+底层未读/侧边异常/执行中/等待审批属待处理层
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("bg", { now, backgroundTaskItems: [{ id: "task-1" }] })), false);
  assert.equal(
    listMod.isRecentPriorityPendingState(makePriorityThread("sched", { now, scheduledMessageSummary: { count: 1, nextSendAtMs: now + 60_000 } })),
    false,
  );
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("occ-idle", { now, externalWriter: true })), false);
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("occ-unread", { now, externalWriter: true, unread: true })), true);
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("side-err", { now, sideThreadAttention: { error: true } })), true);
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("act", { now, active: true })), true);
  assert.equal(listMod.isRecentPriorityPendingState(makePriorityThread("wait", { now, waiting: true })), true);
});

test("recovery-store 正确规范化 prioritySort，sidebarSnapshot 冷启动剥离状态与 hasActiveQueue", () => {
  // 1) recovery-store 规范化校验
  const disk = memoryStorage();
  const store = createSidebarPreferenceStore({ storage: disk });
  store.write("dev-1", { prioritySort: "status", showPinned: true });
  assert.deepEqual(store.read("dev-1"), { showPinned: true, prioritySort: "status" });
  store.write("dev-1", { prioritySort: "invalid-value" });
  assert.equal(store.read("dev-1").prioritySort, "status", "非法值不得覆盖已保存的有效排序偏好");

  // 2) 冷启动 sidebarSnapshot 剥离未核验状态与 hasActiveQueue
  const now = Date.now();
  const fullThreads = [
    makePriorityThread("t1", { title: "未读1", now: now - 3000, unread: true, hasActiveQueue: true }),
    makePriorityThread("t2", { title: "未读2", now: now - 2000, unread: true, hasActiveQueue: true }),
  ];
  const coldSnapshot = threadCacheMod.sidebarSnapshot({
    recent: fullThreads,
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2"],
    recentPriorityClearableIds: [],
    unreadSideThreads: [],
    nativeBridge: "harness",
  });
  assert.equal(coldSnapshot.statusAuthoritative, false);
  assert.equal(coldSnapshot.recent[0].statusUnverified, true);
  assert.equal(coldSnapshot.recent[0].hasActiveQueue, undefined, "冷启动剥离缓存必须同步剥离 hasActiveQueue");

  // 3) 排队消息活跃态判定：paused / 非数组 / outcome-unknown 不视为活跃队列
  assert.equal(listStateMod.sidebarActiveQueueFromSnapshot({ queuePaused: false, queuedMessages: [{ id: "m1" }] }), true);
  assert.equal(listStateMod.sidebarActiveQueueFromSnapshot({ queuePaused: true, queuedMessages: [{ id: "m1" }] }), false);
  assert.equal(listStateMod.sidebarActiveQueueFromSnapshot({ queuePaused: false, queuedMessages: [] }), false);
  assert.equal(
    listStateMod.sidebarActiveQueueFromSnapshot({ queuePaused: false, queuedMessages: [{ id: "m1", remoteDeliveryState: "outcome-unknown" }] }),
    false,
  );
});

test("loadSidebar 在并发 recentPriorityClearableComplete=false 时保留同代次已确认资格并执行有界延迟重试", async () => {
  ensureProtocolTsHook();
  const clock = createFakeClock();
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const makeRetryResponse = (recent, { clearable = [], complete = false, epoch = "ep-1", revision, extra = {} }) => ({
    recent,
    pinnedThreads: [],
    projects: [],
    unreadSideThreads: [],
    recentPriorityIds: recent.map(t => t.id),
    recentPriorityClearableIds: clearable,
    recentPriorityClearableComplete: complete,
    priorityEpoch: epoch,
    priorityRevision: revision,
    ...extra,
  });
  const makeRetryThread = (id, { active = false, ...extra } = {}) => ({
    id,
    hasUnreadTurn: false,
    status: { type: active ? "active" : "idle" },
    priority: { attentionState: active ? "active" : "idle", active },
    ...extra,
  });
  const t1Idle = makeRetryThread("t1");
  const t2Active = makeRetryThread("t2", { active: true });
  const t2Idle = makeRetryThread("t2");
  const apiResponses = [
    makeRetryResponse([t1Idle, t2Active], { revision: 10 }),
    makeRetryResponse([t1Idle, t2Active], { revision: 11 }),
    makeRetryResponse([t1Idle, t2Idle], { clearable: ["t1", "t2"], complete: true, revision: 12 }),
  ];
  let apiCalls = 0;
  const hooks = {
    api: async () => apiResponses[Math.min(apiCalls++, apiResponses.length - 1)],
  };

  const mocks = {};
  addDualMock(mocks, "ui/host-hooks", { $: () => null, notice: noop });
  addDualMock(mocks, "core/pane-registry", { readMainSessionState: () => ({ selectedId: null, thread: null }) });
  addDualMock(mocks, "api", { api: (...args) => hooks.api(...args), promoteReadPriority: noop });
  addDualMock(mocks, "session/capabilities", {
    antigravityThreadId: id => String(id || "").startsWith("agy-"),
    claudeThreadId: id => String(id || "").startsWith("claude-"),
    isActiveThread: () => false,
    privateInputScope: () => "dev-1",
  });
  addDualMock(mocks, "session/connection-state", { foregroundReadGeneration: 0, initialAuthenticationRequired: false });
  addDualMock(mocks, "session/instances", { enabledInstanceIds: () => ["codex:local", "claude:local", "antigravity:local"] });
  addDualMock(mocks, "session/related-state", { relatedSessionView: () => null });
  addDualMock(mocks, "session/thread-cache", { cacheDisplayData: noop, sidebarSnapshot: v => v });
  addDualMock(mocks, "settings/shared-state", { sharedSettingsState: { ready: false, settings: { sidebar: {} } } });
  addDualMock(mocks, "sidebar/actions", {
    filterSideThreadSidebar: v => v,
    restoreSidebarPreferences: noop,
    sidebarFilters: { prioritySort: "default" },
  });
  addDualMock(mocks, "sidebar/deletion-state", { filterDeletedSidebar: v => v });

  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, localListState, localListMod] = await Promise.all([
        loader.importModule("core/state.ts"),
        loader.importModule("sidebar/list-state.ts"),
        loader.importModule("sidebar/list.ts"),
      ]);
      stateMod.setSession({ device: { id: "dev-1" } });
      stateMod.setPageLeaving(false);
      stateMod.setSidebar(makeRetryResponse([t1Idle, t2Idle], { clearable: ["t1", "t2"], complete: true, revision: 9 }));
      localListState.setSidebarVersion(1);
      localListState.setSidebarFilterDeviceId("dev-1");
      localListState.sidebarDeferredReadRefreshIds.add("t1");
      localListState.sidebarDeferredReadRefreshIds.add("t2");
      const { sidebarClearableRetryState, sidebarDeferredReadRefreshIds } = localListState;

      await localListMod.loadSidebar(null, { fresh: true });
      assert.equal(apiCalls, 2, "首次撞车后应立即执行 1 次重试");
      assert.deepEqual(
        Array.from(stateMod.getSidebar().recentPriorityClearableIds),
        ["t1"],
        "不完整响应期间应保留同代次仍空闲的 t1 旧资格，并剔除已重入执行中的 t2",
      );
      assert.equal(stateMod.getSidebar().recentPriorityClearableComplete, false);
      assert.equal(sidebarClearableRetryState.attempts, 1, "立即重试仍不完整后应排程第 1 档 600ms 延迟重试");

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
      const initialEp2Threads = [
        makeRetryThread("codex-ok", { backend: "codex" }),
        makeRetryThread("codex-unverified", { backend: "codex" }),
        makeRetryThread("codex-req-unknown", { backend: "codex" }),
        makeRetryThread("claude-ok", { backend: "claude" }),
      ];
      stateMod.setSidebar(
        makeRetryResponse(initialEp2Threads, {
          clearable: initialEp2Threads.map(t => t.id),
          complete: true,
          epoch: "ep-2",
          revision: 1,
        }),
      );
      const alwaysIncomplete = true;
      let rev = 2;
      hooks.api = async () => {
        apiCalls++;
        return makeRetryResponse(
          [
            makeRetryThread("codex-ok", { backend: "codex" }),
            makeRetryThread("codex-unverified", { backend: "codex", statusUnverified: true }),
            makeRetryThread("codex-req-unknown", { backend: "codex", requestsKnown: false }),
            makeRetryThread("claude-ok", { backend: "claude" }),
          ],
          {
            clearable: alwaysIncomplete ? [] : ["codex-ok", "claude-ok"],
            complete: !alwaysIncomplete,
            epoch: "ep-2",
            revision: rev++,
            extra: { sideThreadsComplete: false },
          },
        );
      };
      const baseCalls = apiCalls;
      await localListMod.loadSidebar(null, { fresh: true });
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
        return makeRetryResponse([makeRetryThread("claude-ok", { backend: "claude" })], {
          clearable: complete ? ["claude-ok"] : [],
          complete,
          epoch: "ep-2",
          revision: rev++,
        });
      };
      await localListMod.loadSidebar(null, { fresh: true });
      assert.equal(sidebarClearableRetryState.attempts, 1, "外部新发起 loadSidebar 须重置已耗尽的退避计数并重新排程 600ms 自愈");
      clock.advance(600);
      await flushMicrotasks();
      assert.equal(stateMod.getSidebar().recentPriorityClearableComplete, true);
      assert.equal(sidebarClearableRetryState.attempts, 0);
    },
    {
      assetRoot: PROTOCOL_ROOT,
      globals: {
        Date: clock.Date,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        document: { hidden: false },
      },
    },
  );
});

test("三端统一 5 秒防重复刷新抑制：Codex/Claude/AGY reason=read 被抑、reason=sideRead 与新增未读放行、turn/started 清抑制", async () => {
  ensureProtocolTsHook();
  const clock = createFakeClock();
  const sidebarRefreshes = [];
  const makeThread = id => ({
    id,
    title: id,
    hasUnreadTurn: true,
    status: { type: "idle" },
    priority: { attentionState: "unread", active: false },
  });
  const sidebar = {
    recent: [makeThread("codex-1"), makeThread("claude-1"), makeThread("agy-1")],
    pinnedThreads: [],
    projects: [],
    unreadSideThreads: [],
    recentPriorityIds: ["codex-1", "claude-1", "agy-1"],
    recentPriorityClearableIds: [],
  };
  const mainState = {
    selectedId: "codex-1",
    thread: { id: "codex-1", hasUnreadTurn: true, requests: [] },
    turns: new Map(),
  };

  const mocks = {};
  mocks[path.join(HARNESS_ROOT, "channels.js")] = { handleRemoteChannelEvent: () => false };
  mocks[path.join(HARNESS_ROOT, "diagnostics.js")] = { receiveDiagnosticRequest: noop, recordDiagnostic: noop };
  addDualMock(mocks, "ui/host-hooks", { $: () => null, notice: noop });
  addDualMock(mocks, "core/pane-registry", {
    dispatchToSubscribedPanes: noop,
    getConversationPanesForThread: () => [],
    getMainConversationPane: () => null,
    getMainPaneRef: () => null,
    getSubscribedConversationPanes: () => [],
    readMainSessionState: () => mainState,
  });
  addDualMock(mocks, "core/stores", { readCache: { invalidate: noop }, transcriptCache: { invalidate: noop } });
  addDualMock(mocks, "approval-requests", {
    applyBlockingRequestsSnapshot: noop,
    invalidateBlockingRequests: noop,
    syncAsyncQuestionsInBlockingState: noop,
  });
  addDualMock(mocks, "approval-state", { blockingRequestState: () => ({ requests: [] }) });
  addDualMock(mocks, "composer/model-catalog", { rememberRemoteFastPreference: noop });
  addDualMock(mocks, "composer/options-state", { rememberPermissionSelection: noop });
  addDualMock(mocks, "composer/send-state", { sending: false });
  addDualMock(mocks, "conversation/compaction", { receiveCompactionLifecycle: noop });
  addDualMock(mocks, "conversation/event-sync", {
    scheduleSidebarRefresh: () => {
      sidebarRefreshes.push(clock.now());
    },
  });
  addDualMock(mocks, "conversation/history-state", {
    clearThreadInlineError: noop,
    normalizeDisplayedTurnItems: x => x,
    normalizeDisplayedUserMessage: x => x,
    setRecentHistoryPage: noop,
  });
  addDualMock(mocks, "conversation/live-ingest", {
    applyAnchoredCompactionsToLiveStore: noop,
    ingestBackgroundThreadEvent: noop,
    pruneLiveStoreBranch: noop,
  });
  addDualMock(mocks, "conversation/live-store", { markLiveThreadStale: noop, removeLiveThreadStore: noop });
  addDualMock(mocks, "conversation/stream-pacer", { flushStreamPacer: noop });
  addDualMock(mocks, "conversation/pending-state", { acceptedSendItem: () => null });
  addDualMock(mocks, "conversation/receipt-context", { receiptActivityForThread: () => null });
  addDualMock(mocks, "conversation/receipt-registry", { receiptForPayload: () => null });
  addDualMock(mocks, "messages/message-edit", {
    abortIdleMessageEdit: noop,
    cancelPendingTranscriptPersist: noop,
    clearCompletedLocalEditReverts: noop,
    consumeLocalEditRevertEcho: () => null,
    editingMessage: null,
    isLocalMessageEditInFlight: () => false,
    markMessageEditApplied: noop,
    noteLocalEditReverted: noop,
    setEditingMessage: noop,
    settleLocalEditRevertAfterApply: noop,
  });
  addDualMock(mocks, "messages/subagents", { isSubagentItem: () => false });
  addDualMock(mocks, "queue/sent-display", { clearSentMessageDisplays: noop, retiredSendPayloads: new Set() });
  addDualMock(mocks, "session/connection-state", { stream: { readyState: 1 }, withRecoveryErrorSilence: fn => fn() });
  addDualMock(mocks, "session/related", { retireNativeSideThreads: asyncNoop });
  addDualMock(mocks, "session/thread-cache", { readScope: () => "scope-a", threadDisplayKey: () => "k", threadDisplays: new Map() });
  addDualMock(mocks, "session/thread-display", { rememberBackgroundThreadDisplay: noop });
  addDualMock(mocks, "session/shell-hooks", { sessionMenu: { markSideThreadRead: noop, invalidate: () => false }, sessionTools: null });
  addDualMock(mocks, "sidebar/deletion-state", { threadDeleted: () => false });
  addDualMock(mocks, "sidebar/thread-deletion", { applyThreadDeletion: noop });

  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, actionsMod, localListState, eventsMod] = await Promise.all([
        loader.importModule("core/state.ts"),
        loader.importModule("core/actions.ts"),
        loader.importModule("sidebar/list-state.ts"),
        loader.importModule("conversation/events.ts"),
      ]);
      actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, asyncNoop])));
      stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      stateMod.setBusy(false);
      stateMod.setNativeConnectionVersion(1);
      stateMod.setSidebar(sidebar);

      const loadSidebarCalls = [];
      for (const id of ["codex-1", "claude-1", "agy-1"]) {
        const token = localListState.beginSidebarReadSuppression(id, {
          isCurrentScope: () => true,
          onDeferredReload: () => {
            loadSidebarCalls.push({ cursor: null, opts: { fresh: true, resourcePriority: "background" } });
            sidebar.recentPriorityClearableIds = ["codex-1", "claude-1", "agy-1"];
          },
        });
        localListState.markSidebarPriorityDeferredReadRefresh(id, token);
      }

      // 模拟三端后端广播：全部被 5 秒抑制，不触发 scheduleSidebarRefresh
      eventsMod.receive({ method: "thread/readState/changed", params: { threadId: "codex-1", readState: { firstUnread: null } } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "codex-1", reason: "read" } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "claude-1", reason: "read" } });
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "agy-1", reason: "read" } });
      assert.equal(sidebarRefreshes.length, 0, "三端主会话已读在 5 秒窗口内必须统一抑制 scheduleSidebarRefresh");
      assert.deepEqual([...localListState.sidebarDeferredReadRefreshIds].sort(), ["agy-1", "claude-1", "codex-1"]);

      // 侧边已读（reason: "sideRead"）及非纯已读的 readState 不被抑制
      eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "agy-1", reason: "sideRead" } });
      assert.equal(sidebarRefreshes.length, 1, "侧边已读 reason=sideRead 必须照常触发侧栏刷新");
      eventsMod.receive({ method: "thread/readState/changed", params: { threadId: "codex-1", readState: { firstUnread: "turn-2" } } });
      assert.equal(sidebarRefreshes.length, 2, "新增未读的 readState 事件不得被误抑制");

      // 4999ms 未到期；满 5000ms 时自动后台补拉一次
      clock.advance(4_999);
      assert.equal(loadSidebarCalls.length, 0);
      clock.advance(1);
      assert.equal(loadSidebarCalls.length, 1, "5 秒防重复刷新到期后应自动后台补拉一次侧栏同步清除资格");
      assert.deepEqual(loadSidebarCalls[0], { cursor: null, opts: { fresh: true, resourcePriority: "background" } });

      // turn/started 立即清除抑制与 _tokens
      localListState.beginSidebarReadSuppression("codex-1", { isCurrentScope: () => true });
      eventsMod.receive({ method: "turn/started", params: { threadId: "codex-1", turn: { id: "turn-new" } } });
      assert.equal(localListState.sidebarReadRefreshSuppressions.has("codex-1"), false);
      assert.equal(localListState.sidebarReadRefreshSuppressions._tokens?.has("codex-1"), false, "turn/started 必须同时清除 _tokens");

      for (const id of ["codex-1", "claude-1", "agy-1"]) localListState.cancelSidebarReadSuppression(id);
    },
    {
      assetRoot: PROTOCOL_ROOT,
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

test("三端 Rust 后端 markRead / markUnread 事件口径一致：主会话统一 reason=read/unread，侧边会话统一 reason=sideRead 且推进修订号", async () => {
  const [codexCommands, codexSides, claudeCommands, agyDispatch, commandGuard] = await Promise.all([
    readFile(new URL("../crates/elves-harness/src/codex/commands.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/codex/sides.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/claude/commands.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/antigravity/turn_dispatch.rs", import.meta.url), "utf8"),
    readFile(new URL("../crates/elves-harness/src/session_command_guard.rs", import.meta.url), "utf8"),
  ]);
  assert.equal(codexCommands.includes('"priorityRead"'), false, "Codex 主会话 markRead 不得继续发 priorityRead 绕过前端 5 秒防重复刷新");
  assert.match(codexCommands, /"method":"remote\/sidebarChanged","params":\{"threadId":id,"reason":"read"\}/);
  assert.match(
    codexCommands,
    /"method":\s*"remote\/sidebarChanged",\s*"params":\s*\{\s*"threadId":\s*id,\s*"reason":\s*"unread"\s*\}/,
    "Codex 主会话 markUnread 必须广播 reason=unread",
  );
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
  assert.match(claudeCommands, /metadata_sidebar_reason\(action\)/);
  assert.match(agyDispatch, /"params":\s*\{\s*"threadId":\s*parent_id,\s*"reason":\s*"sideRead"\s*\}/);
  assert.match(agyDispatch, /metadata_sidebar_reason\(action\)/);
  assert.match(
    commandGuard,
    /"markRead"\s*=>\s*"read"[\s\S]*"markUnread"\s*=>\s*"unread"[\s\S]*_\s*=>\s*"metadata"/,
    "Claude 与 Antigravity 共享的 metadata_sidebar_reason 必须统一输出 read / unread / metadata",
  );
});
