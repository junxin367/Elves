// 优先事项排序、防挤压、焦点/排队保位、冷启动防回滚、5 秒抑制与三端 Rust 后端事件口径单元测试
// （原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla DOM 渲染与弹窗组件（sidebar/list.js::renderSidebar、ui/popup.js、ui/icons.js、goal/status.js）的纯 DOM 渲染用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createSidebarPreferenceStore } from "../assets/harness/recovery-store.js";
import { addDualMock, addSharedEventSyncAndHistoryMocks, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { compactRustCode } from "./harness-ast.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const noop = () => {};
const asyncNoop = async () => {};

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

test("方案 B 优先事项更多功能菜单结构与互斥单选动作（recentPriorityMenuOptions / createPrioritySortSwitchAction）", async () => {
  const sharedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/settings/shared-state.ts");
  const sidebarActionsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/actions.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  assert.equal(sharedStateMod.defaultSharedSettings().sidebar.prioritySort, "status", "共享设置默认应为状态优先");
  assert.equal(sidebarActionsMod.sidebarFilters.prioritySort, "status", "协议侧栏筛选默认应为状态优先");
  const initialStore = createSidebarStore();
  assert.equal(initialStore.getState().prioritySort, "status", "sidebarStore 初始排序默认应为状态优先");
  initialStore.getState().dispose();

  let showPinned = false;
  let sortMode = undefined;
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
      ["排序规则", "prioritySort:status", "状态优先", true, true],
      [null, "prioritySort:default", "加入顺序", false, false],
    ],
  );
  // 重复点击当前已选的「状态优先」不触发回调
  opts[1].action();
  assert.deepEqual(sortChanges, []);
  // 切换到「加入顺序」
  opts[2].action();
  assert.deepEqual(sortChanges, ["default"]);
  assert.equal(sortMode, "default");
  // allowPendingSortSwitch=true 时允许反向切回同值
  const allowPendingAction = listMod.createPrioritySortSwitchAction(
    "default",
    "default",
    () => true,
    next => sortChanges.push(`pending:${next}`),
  );
  allowPendingAction();
  assert.deepEqual(sortChanges, ["default", "pending:default"]);

  // 只读/离线禁用带说明
  const roOpts = listMod.recentPriorityMenuOptions(false, noop, "status", noop, {
    disabled: true,
    disabledReason: "只读模式下不可修改",
  });
  assert.equal(
    roOpts.every(o => o.disabled === true),
    true,
  );
  assert.match(roOpts[1].accessibleLabel, /只读模式下不可修改/);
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
  let s2 = s1;
  for (const [label, t4Patch] of [
    ["执行中", { active: true }],
    ["等待审批", { waiting: true }],
    ["异常", { sideThreadAttention: { error: true } }],
  ]) {
    const threads2 = [
      makePriorityThread("t1", { now }),
      makePriorityThread("t2", { now, unread: true }),
      makePriorityThread("t3", { now, unread: true }),
      makePriorityThread("t4", { now, ...t4Patch }),
      makePriorityThread("t5", { now }),
      makePriorityThread("t6", { now, unread: true }),
    ];
    const pending2 = new Map(threads2.map(t => [t.id, listMod.isRecentPriorityPendingState(t)]));
    assert.equal(pending2.get("t4"), true, `t4 切为${label}后仍须属于待处理层`);
    s2 = listMod.reconcileRecentPriorityStatusState(s2, baseIds, pending2);
    assert.deepEqual(s2.order, ["t2", "t3", "t4", "t6", "t1", "t5"], `待处理层内 t4 切为${label}不得挤压前置未读会话`);
  }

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
  addSharedEventSyncAndHistoryMocks(addDualMock, mocks, {
    noop,
    asyncNoop,
    scheduleSidebarRefresh: () => {
      sidebarRefreshes.push(clock.now());
    },
    readScope: () => "scope-a",
    threadDisplayKey: () => "k",
  });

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
      let clearableBatches = [
        ["codex-1", "claude-1"],
        ["codex-1", "claude-1", "agy-1"],
      ];
      // 使用生产 createDeferredSidebarReload 校验真实传入 loadSidebar 的参数，并按调用批次动态推进 recentPriorityClearableIds 状态流转
      const deferredReload = localListState.createDeferredSidebarReload(async (cursor, opts) => {
        loadSidebarCalls.push({ cursor, opts });
        const nextBatch = clearableBatches.shift();
        if (nextBatch) sidebar.recentPriorityClearableIds = [...nextBatch];
      });
      for (const id of ["codex-1", "claude-1", "agy-1"]) {
        const token = localListState.beginSidebarReadSuppression(id, {
          isCurrentScope: () => true,
          onDeferredReload: deferredReload,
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

      // 4999ms 未到期；满 5000ms 时首次补拉先解锁 codex-1 与 claude-1（claude-1 被抑制不重复补拉），未解锁的 agy-1 继续触发第 2 次补拉
      clock.advance(4_999);
      assert.equal(loadSidebarCalls.length, 0);
      clock.advance(1);
      assert.equal(loadSidebarCalls.length, 2, "已解锁的 claude-1 应抑制重复补拉，尚未解锁的 agy-1 应继续触发后台补拉");
      assert.deepEqual(
        loadSidebarCalls.map(call => ({ cursor: call.cursor, fresh: call.opts?.fresh, resourcePriority: call.opts?.resourcePriority })),
        [
          { cursor: null, fresh: true, resourcePriority: "background" },
          { cursor: null, fresh: true, resourcePriority: "background" },
        ],
        "生产 createDeferredSidebarReload 必须向 loadSidebar 传入 (null, { fresh: true, resourcePriority: 'background' })",
      );
      assert.deepEqual(sidebar.recentPriorityClearableIds, ["codex-1", "claude-1", "agy-1"]);

      // 对照验证：当首次补拉已将三端全部标记为 clearable 时，5 秒到期仅触发 1 次后台补拉
      loadSidebarCalls.length = 0;
      sidebar.recentPriorityClearableIds = [];
      clearableBatches = [["codex-1", "claude-1", "agy-1"]];
      for (const id of ["codex-1", "claude-1", "agy-1"]) {
        const token = localListState.beginSidebarReadSuppression(id, {
          isCurrentScope: () => true,
          onDeferredReload: deferredReload,
        });
        localListState.markSidebarPriorityDeferredReadRefresh(id, token);
      }
      clock.advance(4_999);
      assert.equal(loadSidebarCalls.length, 0);
      clock.advance(1);
      assert.equal(loadSidebarCalls.length, 1, "首次补拉已同步全部清除资格时，同批到期项只应补拉 1 次");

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
  // 复用线性 O(N) Rust 词法空白/标点压缩器（零引号奇偶翻转），保留完整跨端事件口径守卫
  const cc = compactRustCode(codexCommands);
  const cs = compactRustCode(codexSides);
  const cl = compactRustCode(claudeCommands);
  const agy = compactRustCode(agyDispatch);
  const guard = compactRustCode(commandGuard);

  assert.equal(cc.includes('"priorityRead"'), false, "Codex 主会话 markRead 不得继续发 priorityRead 绕过前端 5 秒防重复刷新");
  assert.ok(cc.includes('"method":"remote/sidebarChanged","params":{"threadId":id,"reason":"read"}'), "Codex 主会话 markRead 必须广播 reason=read");
  assert.ok(cc.includes('"method":"remote/sidebarChanged","params":{"threadId":id,"reason":"unread"}'), "Codex 主会话 markUnread 必须广播 reason=unread");
  assert.ok(
    cc.includes('"method":"remote/sidebarChanged","params":{"threadId":parent,"reason":"sideRead"}'),
    "Codex 持久侧边 markRead 必须与临时侧边、Antigravity 侧边一致向父会话广播 reason=sideRead",
  );
  assert.ok(
    cs.includes("projection.priority_runtime_changed();"),
    "Codex 临时侧边 markRead 清除未读后须推进 priority_runtime_changed 防止并发读取漏算清除资格",
  );
  assert.match(cl, /change_if_changed[\s\S]*if !c\.unread\{return Ok\(\(\(\),false\)\);/, "Claude markRead 须在写锁内二次复核未读态实现并发幂等短路");
  assert.ok(cl.includes("metadata_sidebar_reason(action)"), "Claude 须复用 metadata_sidebar_reason(action)");
  assert.ok(agy.includes('"params":{"threadId":parent_id,"reason":"sideRead"}'), "Antigravity 侧边 markRead 须广播 reason=sideRead");
  assert.ok(agy.includes("metadata_sidebar_reason(action)"), "Antigravity 须复用 metadata_sidebar_reason(action)");
  assert.match(
    guard,
    /"markRead"\s*=>\s*"read"[\s\S]*"markUnread"\s*=>\s*"unread"[\s\S]*_\s*=>\s*"metadata"/,
    "Claude 与 Antigravity 共享的 metadata_sidebar_reason 必须统一输出 read / unread / metadata",
  );
});

test("[LP-0190] 离线与共享设置未就绪拒绝改写 prioritySort，多标签页 storage 严格只读投影杜绝乒乓，配额满不回滚且按压期延后 storage 零回写（搬运 priority-sort.test.mjs:1077,1284,1439）", async () => {
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sidebarControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createSidebarStore } = sidebarStoreMod;
  const { createSidebarController } = sidebarControllerMod;

  assert.equal(
    sidebarStoreMod.installSidebarPriorityStorageSync,
    undefined,
    "废弃的 installSidebarPriorityStorageSync 必须删除，跨页优先序监听统一收口至 installSidebarPrioritySortSync",
  );

  // 1) C2-1364（priority-sort:1077）：只读、离线及共享设置未就绪时 setPrioritySort 拒绝改写本地排序且零发保存请求
  const makeControllerEnv = ({ readOnly = false, connected = true, sharedReady = true, sharedError = null, sharedSupported = true }) => {
    const store = createSidebarStore();
    store.getState().syncSharedPreferences({
      scope: "dev-190",
      epoch: "ep-1",
      ready: sharedReady,
      error: sharedError,
      sidebar: { prioritySort: "default", showPinned: false },
    });
    const saves = [];
    const notices = [];
    const controller = createSidebarController({
      sidebarStore: store,
      getCapabilities: () => ({ sharedSettings: sharedSupported }),
      isBackendConnected: () => connected,
      saveSharedSettings: async patch => {
        saves.push(patch);
      },
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      transport: {
        getDeviceId: () => "dev-190",
        getScope: () => "dev-190",
        getReadOnly: () => readOnly,
        getConnected: () => connected,
        request: async () => ({ ok: true }),
        action: async () => ({ ok: true }),
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    return { store, controller, saves, notices };
  };

  for (const [label, opts, expectedNotice] of [
    ["只读态", { readOnly: true }, /只读/],
    ["离线态", { connected: false }, /当前离线，暂不可修改/],
    ["共享设置未就绪", { sharedReady: false, sharedError: "当前服务不支持共享设置，请更新服务后修改。" }, /当前服务不支持共享设置/],
    ["共享设置能力关闭", { sharedSupported: false }, /当前服务不支持共享设置/],
  ]) {
    const env = makeControllerEnv(opts);
    await env.controller.setPrioritySort("status");
    assert.equal(env.saves.length, 0, `${label}调用 setPrioritySort 不得发送保存请求`);
    assert.equal(env.store.getState().prioritySort, "default", `${label}调用 setPrioritySort 不得改写本地 prioritySort`);
    assert.equal(env.store.getState().hasPendingPrioritySort(), false, `${label}拒绝后不得残留 pending target`);
    assert.match(env.notices[0]?.msg ?? "", expectedNotice, `${label}须提示明确禁用原因`);
    env.controller.dispose();
    env.store.getState().dispose();
  }

  // 2) C2-1367（priority-sort:1284）：双标签页真实 storage 广播严格只读投影，杜绝前景/后台/异选中/删键无限乒乓循环
  const sharedData = new Map();
  const tabs = [];
  let storageWriteCount = 0;
  const makeTab = ownerIndex => {
    const clock = createFakeClock();
    const listeners = new Map();
    const win = {
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
      emit: (type, ev) => {
        for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
      },
    };
    const doc = { hidden: false };
    const broadcast = (key, oldValue, newValue) => {
      tabs.forEach((tab, idx) => {
        if (idx !== ownerIndex) tab.win.emit("storage", { key, oldValue, newValue });
      });
    };
    const storage = {
      getItem: key => (sharedData.has(key) ? sharedData.get(key) : null),
      setItem: (key, value) => {
        storageWriteCount += 1;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 无限乒乓写循环");
        const str = String(value);
        const oldValue = sharedData.has(key) ? sharedData.get(key) : null;
        sharedData.set(key, str);
        if (oldValue !== str) broadcast(key, oldValue, str);
      },
      removeItem: key => {
        storageWriteCount += 1;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 删写无限循环");
        const oldValue = sharedData.has(key) ? sharedData.get(key) : null;
        sharedData.delete(key);
        if (oldValue !== null) broadcast(key, oldValue, null);
      },
    };
    const store = createSidebarStore({
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
      localStorage: storage,
    });
    store.getState().syncSharedPreferences({
      scope: "dev-tab",
      epoch: "ep-1",
      ready: true,
      sidebar: { prioritySort: "status", showPinned: false },
    });
    const disposeSync = listMod.installSidebarPrioritySortSync({ win, doc, sidebarStore: store });
    const baseIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const pendingMap = new Map([
      ["t1", false],
      ["t2", true],
      ["t3", true],
      ["t4", true],
      ["t5", false],
      ["t6", true],
    ]);
    const evalNow = (focusedThreadId = null) => store.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: new Map(pendingMap), focusedThreadId });
    return {
      clock,
      win,
      doc,
      storage,
      store,
      pendingMap,
      evalNow,
      dispose: () => {
        disposeSync();
        store.getState().dispose();
      },
    };
  };

  const tabA = makeTab(0);
  const tabB = makeTab(1);
  tabs.push(tabA, tabB);
  assert.deepEqual(tabA.evalNow().order, ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 场景 1：tabB 在后台且状态陈旧，tabA 激活 t5 写入 1 次，tabB 不得回写
  tabB.doc.hidden = true;
  tabB.pendingMap.set("t2", false);
  const writesBefore1 = storageWriteCount;
  tabA.pendingMap.set("t5", true);
  assert.deepEqual(tabA.evalNow().order, ["t5", "t2", "t3", "t4", "t6", "t1"]);
  assert.equal(storageWriteCount, writesBefore1 + 1, "后台陈旧 tabB 收到 storage 事件不得回写 localStorage");

  // 场景 2：tabB 回到前台但持有异选中与实时待处理态；tabA 宽限期内不写盘，满 3 秒沉降后写 1 次，tabB 仅只读投影零回写
  tabB.doc.hidden = false;
  tabB.pendingMap.set("t1", true);
  const writesBefore2 = storageWriteCount;
  tabA.pendingMap.set("t2", false);
  tabA.evalNow();
  assert.equal(storageWriteCount, writesBefore2, "保护/宽限期内不得提前将 pending:false 写盘触发跨页跳位");
  tabA.clock.advance(3_000);
  const orderAfterDemote = tabA.evalNow().order;
  assert.equal(storageWriteCount, writesBefore2 + 1, "前景 tabB 收到 storage 事件只能只读投影，不得回写");
  assert.deepEqual(orderAfterDemote, ["t5", "t3", "t4", "t6", "t2", "t1"]);
  assert.deepEqual(tabB.store.getState().priorityStatusOrder?.order, ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 场景 3：tabA 切回加入顺序清空存储键，tabB 仍为 status 时不得复活该键
  const writesBefore3 = storageWriteCount;
  tabA.store.getState().setPrioritySort("default");
  assert.equal(storageWriteCount, writesBefore3 + 1, "tabA 清键时 tabB 不得复活该键触发删写循环");
  assert.equal(sharedData.has("elves-priority-status-order-v1:dev-tab"), false, "tabA 切回默认后持久化键必须保持已清空状态");
  assert.equal(tabB.store.getState().priorityStatusOrder, null);
  tabA.dispose();
  tabB.dispose();

  // 3) C2-1369（priority-sort:1439）：隐私模式抛错不崩、配额满不回滚内存序且感知外部更新、分页缺项不伪造已消除、按压期延迟 storage 保持只读零回写
  const throwingStorage = {
    getItem: () => {
      throw new DOMException("blocked", "SecurityError");
    },
    setItem: () => {
      throw new DOMException("blocked", "SecurityError");
    },
    removeItem: () => {
      throw new DOMException("blocked", "SecurityError");
    },
  };
  const privStore = createSidebarStore({ localStorage: throwingStorage });
  privStore.getState().syncSharedPreferences({ scope: "dev-priv", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  const privRes = privStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2"],
    pendingById: new Map([
      ["t1", false],
      ["t2", true],
    ]),
  });
  assert.deepEqual(privRes.order, ["t2", "t1"], "隐私模式存储抛错时须在内存中维持正常状态优先序");
  privStore.getState().dispose();

  // 配额满不回滚陈旧磁盘快照，但外部标签页改写磁盘仍可感知
  const qClock = createFakeClock();
  const quotaData = new Map();
  let quotaFull = false;
  const quotaStorage = {
    getItem: key => (quotaData.has(key) ? quotaData.get(key) : null),
    setItem: (key, value) => {
      if (quotaFull) throw new DOMException("quota", "QuotaExceededError");
      quotaData.set(key, String(value));
    },
    removeItem: key => quotaData.delete(key),
  };
  const qStore = createSidebarStore({
    now: qClock.now,
    setTimer: (fn, ms) => qClock.setTimeout(fn, ms),
    clearTimer: id => qClock.clearTimeout(id),
    localStorage: quotaStorage,
  });
  qStore.getState().syncSharedPreferences({ scope: "dev-quota", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  const qBase = ["t1", "t2", "t3", "t4", "t5", "t6"];
  const qPending = new Map([
    ["t1", false],
    ["t2", true],
    ["t3", true],
    ["t4", true],
    ["t5", false],
    ["t6", true],
  ]);
  assert.deepEqual(qStore.getState().evaluatePriorityStatusOrder({ baseIds: qBase, pendingById: new Map(qPending) }).order, [
    "t2",
    "t3",
    "t4",
    "t6",
    "t1",
    "t5",
  ]);
  const storageKey = [...quotaData.keys()].find(k => k.includes("priority-status-order"));
  assert.ok(storageKey, "必须已持久化 priority-status-order 键");
  const staleDiskValue = quotaData.get(storageKey);
  quotaFull = true;
  qPending.set("t2", false);
  qPending.set("t5", true);
  qStore.getState().evaluatePriorityStatusOrder({ baseIds: qBase, pendingById: new Map(qPending) });
  qClock.advance(3_000);
  assert.deepEqual(qStore.getState().evaluatePriorityStatusOrder({ baseIds: qBase, pendingById: new Map(qPending) }).order, [
    "t5",
    "t3",
    "t4",
    "t6",
    "t2",
    "t1",
  ]);
  assert.equal(quotaData.get(storageKey), staleDiskValue, "配额满时磁盘仍保留旧快照");
  qPending.set("t1", true);
  assert.deepEqual(
    qStore.getState().evaluatePriorityStatusOrder({ baseIds: qBase, pendingById: new Map(qPending) }).order,
    ["t1", "t5", "t3", "t4", "t6", "t2"],
    "配额满后连续渲染必须基于内存最新序继续演进，不得回滚到陈旧磁盘快照",
  );
  // 外部标签页更新磁盘快照后仍应被正确感知
  quotaData.set(storageKey, JSON.stringify({ version: 1, order: ["t6", "t4", "t3", "t5", "t1", "t2"], pending: ["t6", "t4", "t3", "t5", "t1"] }));
  assert.deepEqual(
    qStore.getState().evaluatePriorityStatusOrder({ baseIds: qBase, pendingById: new Map(qPending) }).order,
    ["t6", "t4", "t3", "t5", "t1", "t2"],
    "外部标签页更新磁盘快照后仍应被正确感知",
  );
  qStore.getState().dispose();

  // complete:false 缺项只读投影零落盘；complete:true 未加载 ID 不伪造已消除落盘
  const partialData = new Map();
  const partialStorage = {
    getItem: key => (partialData.has(key) ? partialData.get(key) : null),
    setItem: (key, value) => partialData.set(key, String(value)),
    removeItem: key => partialData.delete(key),
  };
  const pStore = createSidebarStore({ localStorage: partialStorage });
  pStore.getState().syncSharedPreferences({ scope: "dev-part", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  const partialPriorityKey = "elves-priority-status-order-v1:dev-part";
  const roPartial = pStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t-hidden", "t-loaded"],
    pendingById: new Map([["t-loaded", true]]),
    complete: false,
  });
  assert.equal(partialData.has(partialPriorityKey), false, "complete:false 且存在缺失优先事项条目时必须保持只读投影，零落盘");
  assert.deepEqual(roPartial.order, ["t-hidden", "t-loaded"]);
  pStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t-hidden", "t-loaded"],
    pendingById: new Map([["t-loaded", true]]),
    complete: true,
  });
  assert.equal(partialData.has(partialPriorityKey), true);
  const persistedAfterComplete = JSON.parse(partialData.get(partialPriorityKey));
  assert.deepEqual(persistedAfterComplete.order, ["t-loaded"], "未加载 ID 不得伪造为已消除落盘");
  assert.deepEqual(persistedAfterComplete.pending, ["t-loaded"]);
  const afterHiddenLoaded = pStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t-hidden", "t-loaded"],
    pendingById: new Map([
      ["t-hidden", true],
      ["t-loaded", true],
    ]),
    complete: true,
  });
  assert.deepEqual(afterHiddenLoaded.order, ["t-hidden", "t-loaded"], "随后 t-hidden 加载为未读应进入待处理层最前面");
  pStore.getState().dispose();

  // 按压期收到跨页 storage 事件：松手补绘保持只读零回写；混合本页权威刷新则降为权威模式落盘 1 次
  const pgData = new Map();
  let pgWrites = 0;
  const pgStorage = {
    getItem: key => (pgData.has(key) ? pgData.get(key) : null),
    setItem: (key, value) => {
      pgWrites += 1;
      pgData.set(key, String(value));
    },
    removeItem: key => {
      pgWrites += 1;
      pgData.delete(key);
    },
  };
  const pgStore = createSidebarStore({ localStorage: pgStorage });
  pgStore.getState().syncSharedPreferences({ scope: "dev-pg", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  const pgBase = ["t1", "t2", "t3", "t4", "t5", "t6"];
  pgStore.getState().evaluatePriorityStatusOrder({
    baseIds: pgBase,
    pendingById: new Map([
      ["t1", false],
      ["t2", true],
      ["t3", true],
      ["t4", true],
      ["t5", false],
      ["t6", true],
    ]),
  });
  const pgKey = [...pgData.keys()].find(k => k.includes("priority-status-order"));
  assert.ok(pgKey, "必须已持久化 priority-status-order 键");
  const externalValue = JSON.stringify({ version: 1, order: ["t6", "t4", "t3", "t2", "t5", "t1"], pending: ["t6", "t4", "t3", "t2"] });
  const writesBeforePress = pgWrites;
  pgStore.getState().setSidebarPressing(true);
  pgData.set(pgKey, externalValue);
  assert.equal(pgStore.getState().handlePriorityOrderStorageEvent({ key: pgKey, newValue: externalValue }, { documentHidden: false }), "deferred");
  assert.deepEqual(pgStore.getState().priorityStatusOrder?.order, ["t2", "t3", "t4", "t6", "t1", "t5"], "按压期间顺序应冻结不重排");
  pgStore.getState().setSidebarPressing(false);
  assert.deepEqual(pgStore.getState().priorityStatusOrder?.order, ["t6", "t4", "t3", "t2", "t5", "t1"], "松手补绘应投影跨页最新序");
  assert.equal(pgWrites, writesBeforePress, "按压期延后的纯 storage 补绘必须严格只读投影，零回写");

  // 混合 storage 事件与本页权威刷新（t1 持有实时审批请求 -> pending=true）：松手后执行权威演进并落盘 1 次
  const writesBeforeMixed = pgWrites;
  pgStore.getState().setSidebarPressing(true);
  pgStore.getState().handlePriorityOrderStorageEvent({ key: pgKey, newValue: externalValue }, { documentHidden: false });
  pgStore.getState().evaluatePriorityStatusOrder({
    baseIds: pgBase,
    pendingById: new Map([
      ["t1", true],
      ["t2", true],
      ["t3", true],
      ["t4", true],
      ["t5", false],
      ["t6", true],
    ]),
  });
  assert.equal(pgWrites, writesBeforeMixed, "按压期间本页权威刷新也必须延后，不得提前写盘");
  pgStore.getState().setSidebarPressing(false);
  assert.deepEqual(
    pgStore.getState().priorityStatusOrder?.order,
    ["t1", "t6", "t4", "t3", "t2", "t5"],
    "混合本页权威刷新后，松手应把重激活的 t1 排入待处理层最前面",
  );
  assert.equal(pgWrites, writesBeforeMixed + 1, "混合本页权威刷新后松手应落盘最新权威状态");
  pgStore.getState().dispose();

  // OPT-052（阶段 3.9-6）：跨标签页优先序 storage 同步已统一收口至 useWorkspaceRuntime -> installSidebarPrioritySortSync 单一监听入口，
  // WorkspaceSidebar 不再重复挂载 installSidebarPriorityStorageSync，仅保留隐藏态延后重绘（ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT）
  const sidebarSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.doesNotMatch(sidebarSrc, /\binstallSidebarPriorityStorageSync\b/, "WorkspaceSidebar 不得再重复挂载 installSidebarPriorityStorageSync");
  assert.match(sidebarSrc, /\bELVES_FLUSH_DEFERRED_SIDEBAR_EVENT\b/, "WorkspaceSidebar 必须保留隐藏态延迟重绘监听");

  // 行为级单次同步断言：单一 installSidebarPrioritySortSync 监听器收到同 scope StorageEvent 只读投影 1 次且零写盘
  const singleStorage = new Map();
  let singleWrites = 0;
  const singleStore = createSidebarStore({
    localStorage: {
      getItem: k => (singleStorage.has(k) ? singleStorage.get(k) : null),
      setItem: (k, v) => {
        singleWrites += 1;
        singleStorage.set(k, String(v));
      },
      removeItem: k => {
        singleWrites += 1;
        singleStorage.delete(k);
      },
    },
  });
  singleStore.getState().syncSharedPreferences({ scope: "dev-single-sync", epoch: "ep-s1", ready: true, sidebar: { prioritySort: "status" } });
  const singleListeners = [];
  const singleWin = {
    addEventListener: (type, fn) => {
      if (type === "storage") singleListeners.push(fn);
    },
    removeEventListener: (type, fn) => {
      const idx = singleListeners.indexOf(fn);
      if (idx >= 0) singleListeners.splice(idx, 1);
    },
  };
  const singleDoc = { hidden: false };
  const stopSingleSync = listMod.installSidebarPrioritySortSync({ win: singleWin, doc: singleDoc, sidebarStore: singleStore });
  try {
    assert.equal(singleListeners.length, 1, "跨页优先序同步必须仅注册 1 个 window storage 监听器");
    const revBefore = singleStore.getState().revision;
    const writesBefore = singleWrites;
    singleListeners[0]({
      key: listMod.recentPriorityOrderStorageKey("dev-single-sync"),
      newValue: JSON.stringify({ version: 1, order: ["s2", "s1"], pending: ["s2"] }),
    });
    assert.equal(singleStore.getState().revision, revBefore + 1, "单次 StorageEvent 应仅投影 sidebarStore 一次");
    assert.deepEqual(singleStore.getState().priorityStatusOrder?.order, ["s2", "s1"]);
    assert.equal(singleWrites, writesBefore, "跨页 storage 同步回调严禁回写 localStorage");
  } finally {
    stopSingleSync();
    singleStore.getState().dispose();
  }
});

test("[LP-0080] 九态分层边界与焦点保位、冷启动只读投影传参、三端活跃队列 hasActiveQueue 实时同步及侧边队列聚合保位（搬运 priority-sort.test.mjs:989,1121,1695）", async () => {
  const { createSidebarStore, isRecentPriorityPendingState, prepareRecentSidebarView } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/sidebarStore.ts",
  );
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { sidebarSnapshot } = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");
  const { sidebarActiveQueueFromSnapshot } = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");

  // 1) 九态分层边界 + 当前会话实时请求即时触发待处理层 + 60s 聚焦保位 / 4s 切离下沉（搬运 priority-sort.test.mjs:989）
  {
    const clock = createFakeClock();
    const storage = memoryStorage();
    const store = createSidebarStore({
      localStorage: storage,
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
    });
    store.getState().syncSharedPreferences({ scope: "dev-9state", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    const now = clock.now();
    const threads = [
      { id: "bg", title: "仅后台任务", updatedAt: now, backgroundTaskItems: [{ id: "task-1" }] },
      { id: "occ-idle", title: "占用但底层空闲已读", updatedAt: now, externalWriter: true },
      { id: "occ-unread", title: "占用且底层未读", updatedAt: now, externalWriter: true, hasUnreadTurn: true, priority: { attentionState: "unread" } },
      { id: "side-err", title: "侧边异常会话", updatedAt: now, sideThreadAttention: { error: true } },
      { id: "current", title: "当前选中会话", updatedAt: now },
    ];
    const baseIds = threads.map(t => t.id);
    const evalWith = (focusedId, overrides = {}) => {
      const pendingById = new Map(threads.map(t => [t.id, isRecentPriorityPendingState(overrides[t.id] ? { ...t, ...overrides[t.id] } : t)]));
      return store.getState().evaluatePriorityStatusOrder({ baseIds, pendingById, focusedThreadId: focusedId });
    };
    assert.deepEqual(evalWith(null).order, ["occ-unread", "side-err", "bg", "occ-idle", "current"]);
    // 当前选中会话收到实时审批请求 -> 重新激活升入待处理层最前面
    assert.deepEqual(evalWith("current", { current: { requests: [{ id: "r1", method: "item/commandExecution/requestApproval" }] } }).order, [
      "current",
      "occ-unread",
      "side-err",
      "bg",
      "occ-idle",
    ]);
    // 审批处理完成但停留在 current 中 -> 焦点保位持续 60s 不下沉
    evalWith("current", { current: { requests: [] } });
    clock.advance(60_000);
    assert.deepEqual(store.getState().priorityStatusOrder?.order, ["current", "occ-unread", "side-err", "bg", "occ-idle"]);
    // 切离 current 到 occ-idle 并度过 4s 无草稿缓冲 -> 3999ms 仍在原位，满 4000ms 沉入已消除层顶部
    evalWith("occ-idle", { current: { requests: [] } });
    clock.advance(3_999);
    assert.deepEqual(evalWith("occ-idle", { current: { requests: [] } }).order, ["current", "occ-unread", "side-err", "bg", "occ-idle"]);
    clock.advance(1);
    assert.deepEqual(evalWith("occ-idle", { current: { requests: [] } }).order, ["occ-unread", "side-err", "current", "bg", "occ-idle"]);
    // 再激活 bg -> 排入待处理层最前面，current 留在已消除层
    assert.deepEqual(evalWith("occ-idle", { bg: { hasUnreadTurn: true, priority: { attentionState: "unread", active: false } } }).order, [
      "bg",
      "occ-unread",
      "side-err",
      "current",
      "occ-idle",
    ]);
    store.getState().dispose();
  }

  // 2) 冷启动 sidebarSnapshot 剥离状态后首读前实时事件 / complete=false 部分首读不写盘、不插队（搬运 priority-sort.test.mjs:1121）
  {
    const storage = memoryStorage();
    const sessionStore = useSessionStore;
    sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null });
    const sidebarStore = createSidebarStore({ localStorage: storage });
    sidebarStore.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    const fullThreads = [
      { id: "t1", title: "未读1", hasUnreadTurn: true, priority: { attentionState: "unread", active: false }, hasActiveQueue: true },
      { id: "t2", title: "未读2", hasUnreadTurn: true, priority: { attentionState: "unread", active: false }, hasActiveQueue: true },
      { id: "t3", title: "未读3", hasUnreadTurn: true, priority: { attentionState: "unread", active: false }, hasActiveQueue: true },
    ];
    sidebarStore.getState().evaluatePriorityStatusOrder({
      baseIds: ["t1", "t2", "t3"],
      pendingById: new Map([
        ["t1", true],
        ["t2", true],
        ["t3", true],
      ]),
    });
    const persistedBefore = [...storage.data.values()][0];
    assert.ok(persistedBefore);

    const coldSnapshot = sidebarSnapshot({
      nativeBridge: "harness",
      recent: structuredClone(fullThreads),
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: ["t1", "t2", "t3"],
      recentPriorityClearableIds: ["t1"],
    });
    assert.equal(coldSnapshot.statusAuthoritative, false);
    assert.equal(coldSnapshot.recent[0].statusUnverified, true);
    assert.equal(coldSnapshot.recent[0].hasActiveQueue, undefined, "冷启动剥离缓存必须同步剥离 hasActiveQueue");

    const coldStore = createSidebarStore({ localStorage: storage });
    coldStore.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    const controller = createSidebarController({
      transport: { request: async () => ({}), getDeviceId: () => "dev-cold", getScope: () => "dev-cold" },
      sidebarStore: coldStore,
      sessionStore,
    });
    assert.equal(typeof controller.applyCachedSidebarSnapshot, "function", "sidebarController 必须提供冷启动展示缓存装载入口");
    controller.applyCachedSidebarSnapshot(coldSnapshot);
    assert.equal(coldStore.getState().sidebarStatusAuthoritative, false, "冷启动展示缓存必须将 sidebarStatusAuthoritative 标记为 false");
    // 首读前单条 SSE 激活 t3：不得插队到 t1/t2 前面，不得覆写 localStorage
    const resCold = coldStore.getState().evaluatePriorityStatusOrder({
      baseIds: ["t1", "t2", "t3"],
      pendingById: new Map([
        ["t1", false],
        ["t2", false],
        ["t3", true],
      ]),
      statusAuthoritative: coldStore.getState().sidebarStatusAuthoritative,
      complete: coldStore.getState().sidebarComplete,
    });
    assert.deepEqual(resCold.order, ["t1", "t2", "t3"], "首读前单条 SSE 不得把 t3 顶到未读 t1/t2 之前");
    assert.equal([...storage.data.values()][0], persistedBefore, "statusAuthoritative=false 期间不得改写 localStorage");

    // 校验 WorkspaceSidebar 生产调用 evaluatePriorityStatusOrder 时透传 statusAuthoritative / complete / hasUnverified
    const sidebarSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
    assert.match(sidebarSrc, /statusAuthoritative\s*:/, "WorkspaceSidebar 调用 evaluatePriorityStatusOrder 必须传入 statusAuthoritative");
    assert.match(sidebarSrc, /hasUnverified\s*:/, "WorkspaceSidebar 调用 evaluatePriorityStatusOrder 必须传入 hasUnverified");
    controller.dispose();
    coldStore.getState().dispose();
    sidebarStore.getState().dispose();
  }

  // 3) 排队消息处理保位：eventsBridge 实时同步 hasActiveQueue 与侧边活跃队列聚合至父会话 sideThreadAttention.activeQueue + 3s 防抖（搬运 priority-sort.test.mjs:1695）
  {
    assert.equal(sidebarActiveQueueFromSnapshot({ queuedMessages: [] }), false);
    assert.equal(
      sidebarActiveQueueFromSnapshot({
        queuedMessages: [{ id: "q1", paused: false, manualPaused: false, submission: { status: "queued" } }],
        queuePaused: false,
      }),
      true,
    );
    assert.equal(
      sidebarActiveQueueFromSnapshot({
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
      sidebarActiveQueueFromSnapshot({
        queuedMessages: [{ id: "q1", paused: true, submission: { status: "sending" } }],
        queuePaused: true,
      }),
      true,
      "正在派发（sending）即使整队 paused 也必须视为活跃队列",
    );
    assert.equal(
      sidebarActiveQueueFromSnapshot({
        queuedMessages: [{ id: "q1", remoteDeliveryState: "outcome-unknown", submission: { status: "outcome-unknown" } }],
        queuePaused: false,
      }),
      false,
      "送达待核对消息不自动派发，不得视为活跃队列",
    );

    const clock = createFakeClock();
    const sessionStore = useSessionStore;
    sessionStore.getState().syncFromCoreState({ sidebar: null, selectedThreadId: null });
    const sidebarStore = createSidebarStore({
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
    });
    const threadLiveStore = createThreadLiveStore({ now: clock.now });
    const receiptStore = createReceiptStore();
    sidebarStore.getState().syncSharedPreferences({ scope: "dev-q", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    const initialThreads = [
      { id: "t1", title: "会话1" },
      { id: "t2", title: "会话2", hasUnreadTurn: true, priority: { attentionState: "unread" } },
      { id: "t3", title: "会话3", hasUnreadTurn: true, priority: { attentionState: "unread" } },
      { id: "t4", title: "会话4", hasUnreadTurn: true, priority: { attentionState: "unread" } },
      { id: "t5", title: "会话5" },
      { id: "t6", title: "会话6", status: { type: "active" }, priority: { active: true, attentionState: "active" } },
    ];
    sessionStore.getState().syncFromCoreState({
      sidebar: { projects: [], threads: initialThreads, pinned: [], nextCursor: null, hasMore: false },
    });
    sidebarStore.getState().syncPrioritySnapshot({
      recent: initialThreads,
      recentPriorityIds: ["t1", "t2", "t3", "t4", "t5", "t6"],
      sideThreadParents: { "side-1": "t3" },
    });
    const bridge = createWorkspaceEventsBridge({
      sessionStore,
      sidebarStore,
      threadLiveStore,
      receiptStore,
      now: clock.now,
    });
    const renderOrder = () => {
      const threads = sessionStore.getState().sidebar?.threads ?? [];
      const pendingById = new Map(threads.map(t => [t.id, isRecentPriorityPendingState(t)]));
      return sidebarStore.getState().evaluatePriorityStatusOrder({
        baseIds: ["t1", "t2", "t3", "t4", "t5", "t6"],
        pendingById,
      }).order;
    };
    assert.deepEqual(renderOrder(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

    // 非当前会话 t2 收到活跃队列事件，随后完成变 idle -> hasActiveQueue=true 保位不跳位
    bridge.receive({
      method: "thread/queue/changed",
      params: { threadId: "t2", queuedMessages: [{ id: "q1", paused: false, submission: { status: "queued" } }], queuePaused: false },
    });
    assert.equal(
      sessionStore.getState().sidebar?.threads.find(t => t.id === "t2")?.hasActiveQueue,
      true,
      "eventsBridge 必须将活跃队列同步至侧栏 hasActiveQueue",
    );
    sessionStore.getState().syncFromCoreState({
      sidebar: {
        ...sessionStore.getState().sidebar,
        threads: sessionStore
          .getState()
          .sidebar.threads.map(t =>
            t.id === "t2" ? { ...t, hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle", active: false } } : t,
          ),
      },
    });
    renderOrder();
    clock.advance(30_000);
    assert.deepEqual(renderOrder(), ["t2", "t3", "t4", "t6", "t1", "t5"], "存在活跃排队消息时，两轮切换间隙绝不沉降跳位");

    // 队列出队变空 -> 1500ms 后下一轮启动 -> 3s 防抖吸收空窗，全程原位不动
    bridge.receive({ method: "thread/queue/changed", params: { threadId: "t2", queuedMessages: [], queuePaused: false } });
    assert.equal(sessionStore.getState().sidebar?.threads.find(t => t.id === "t2")?.hasActiveQueue, false);
    renderOrder();
    clock.advance(1_500);
    assert.deepEqual(renderOrder(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
    bridge.receive({ method: "turn/started", params: { threadId: "t2", turn: { id: "turn-next", status: { type: "active" } } } });
    renderOrder();
    clock.advance(10_000);
    assert.deepEqual(renderOrder(), ["t2", "t3", "t4", "t6", "t1", "t5"], "队列出队 1.5s 空窗被 3s 防抖吸收后 t2 须稳居第 1 位");

    // 侧边会话 side-1 存在活跃队列 -> 聚合至父会话 t3.sideThreadAttention.activeQueue 保位不沉降
    bridge.receive({
      method: "thread/queue/changed",
      params: { threadId: "side-1", queuedMessages: [{ id: "sq1", paused: false, submission: { status: "queued" } }], queuePaused: false },
    });
    assert.equal(
      sessionStore.getState().sidebar?.threads.find(t => t.id === "t3")?.sideThreadAttention?.activeQueue,
      true,
      "侧边会话活跃队列必须聚合至父会话 sideThreadAttention.activeQueue",
    );
    sessionStore.getState().syncFromCoreState({
      sidebar: {
        ...sessionStore.getState().sidebar,
        threads: sessionStore
          .getState()
          .sidebar.threads.map(t => (t.id === "t3" ? { ...t, hasUnreadTurn: false, priority: { attentionState: "idle", active: false } } : t)),
      },
    });
    renderOrder();
    clock.advance(20_000);
    assert.deepEqual(renderOrder(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

    // 侧边队列手动暂停 -> activeQueue 转 false -> 3s 后 t3 沉降
    bridge.receive({
      method: "thread/queue/changed",
      params: { threadId: "side-1", queuedMessages: [{ id: "sq1", paused: true, manualPaused: true, submission: { status: "queued" } }], queuePaused: false },
    });
    assert.equal(sessionStore.getState().sidebar?.threads.find(t => t.id === "t3")?.sideThreadAttention?.activeQueue, false);
    renderOrder();
    clock.advance(3_000);
    assert.deepEqual(renderOrder(), ["t2", "t4", "t6", "t3", "t1", "t5"]);
    sidebarStore.getState().dispose();
  }
});

test("[LP-0049] 优先事项菜单门控、冷启动保护、焦点保位(侧边整页/草稿/离页)与交互防误触（搬运 priority-sort.test.mjs:806,1035,1606,1793）", async () => {
  const shellModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const { createSidebarStore, isRecentPriorityPendingState, prepareRecentSidebarView } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/sidebarStore.ts",
  );

  // 1) 方案 B 优先事项更多功能菜单结构、互斥单选与离线/只读/未就绪禁用原因（搬运 priority-sort.test.mjs:806）
  const activeMenu = shellModel.buildPriorityHeaderMenuItems({
    showPinned: false,
    prioritySort: "status",
    disabled: false,
  });
  assert.deepEqual(
    activeMenu.map(item => [item.group, item.label, item.role, item.selected]),
    [
      ["分组显示", "置顶", "menuitemcheckbox", false],
      ["排序规则", "状态优先", "menuitemradio", true],
      ["排序规则", "加入顺序", "menuitemradio", false],
    ],
  );
  assert.equal(shellModel.shouldTriggerPrioritySortSwitch("default", "default", false), false, "重复点击已选排序不得触发回调");
  assert.equal(shellModel.shouldTriggerPrioritySortSwitch("status", "default", false), true);
  assert.equal(activeMenu[1].icon, "sortStatus");
  assert.equal(activeMenu[2].icon, "sortOrder");

  const roControls = shellModel.resolvePriorityControlsState({
    scope: "dev-1",
    online: true,
    readOnly: true,
    clearing: false,
    sharedPreferencesReady: true,
  });
  assert.equal(roControls.menuDisabled, true);
  assert.match(roControls.menuDisabledReason, /只读模式下不可修改/);
  const offControls = shellModel.resolvePriorityControlsState({
    scope: "dev-1",
    online: false,
    readOnly: false,
    clearing: false,
    sharedPreferencesReady: true,
  });
  assert.equal(offControls.menuDisabled, true);
  assert.match(offControls.menuDisabledReason, /当前离线，暂不可修改/);
  const unreadyControls = shellModel.resolvePriorityControlsState({
    scope: "dev-1",
    online: true,
    readOnly: false,
    clearing: false,
    sharedPreferencesReady: false,
    sharedPreferencesError: "当前服务不支持共享设置，请更新服务后修改。",
  });
  assert.equal(unreadyControls.menuDisabled, true);
  assert.match(unreadyControls.menuDisabledReason, /当前服务不支持共享设置/);

  // 2) 搜索筛选不破坏完整演进序，刷新冷启动 sharedPreferencesReady=false 不擦除 localStorage（搬运 priority-sort.test.mjs:1035）
  {
    const clock = createFakeClock();
    const storage = memoryStorage();
    const baseIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const mkThreads = () => [
      makePriorityThread("t1", { title: "会话1", now: clock.now() }),
      makePriorityThread("t2", { title: "会话2", now: clock.now(), unread: true }),
      makePriorityThread("t3", { title: "会话3", now: clock.now(), unread: true }),
      makePriorityThread("t4", { title: "会话4", now: clock.now(), unread: true }),
      makePriorityThread("t5", { title: "会话5", now: clock.now() }),
      makePriorityThread("t6", { title: "会话6", now: clock.now(), waiting: true }),
    ];
    const threads = mkThreads();
    const store1 = createSidebarStore({
      localStorage: storage,
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
    });
    store1.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    const evalOrder = (st, list, extra = {}) => {
      const pendingById = new Map(list.map(item => [item.id, isRecentPriorityPendingState(item)]));
      return st.getState().evaluatePriorityStatusOrder({ baseIds, pendingById, ...extra }).order;
    };
    assert.deepEqual(evalOrder(store1, threads), ["t2", "t3", "t4", "t6", "t1", "t5"]);
    threads[1].hasUnreadTurn = false;
    threads[1].priority = { attentionState: "idle", active: false };
    threads[4].status = { type: "active" };
    threads[4].priority = { attentionState: "active", active: true };
    assert.deepEqual(evalOrder(store1, threads), ["t5", "t2", "t3", "t4", "t6", "t1"]);
    clock.advance(3_000);
    assert.deepEqual(evalOrder(store1, threads), ["t5", "t3", "t4", "t6", "t2", "t1"]);

    // 搜索仅过滤视图，清空后恢复完整演进序
    const filtered = prepareRecentSidebarView({
      groups: [],
      recentThreads: threads,
      recentPriorityIds: baseIds,
      orderedPriorityIds: store1.getState().priorityStatusOrder.order,
      query: "会话3",
    });
    assert.deepEqual(
      filtered.priorityThreads.map(item => item.id),
      ["t3"],
    );
    const unfiltered = prepareRecentSidebarView({
      groups: [],
      recentThreads: threads,
      recentPriorityIds: baseIds,
      orderedPriorityIds: store1.getState().priorityStatusOrder.order,
      query: "",
    });
    assert.deepEqual(
      unfiltered.priorityThreads.map(item => item.id),
      ["t5", "t3", "t4", "t6", "t2", "t1"],
    );

    // 冷启动首帧 sharedPreferencesReady=false 回落 default，不得擦除 localStorage
    const store2 = createSidebarStore({
      localStorage: storage,
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
    });
    store2.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-1", ready: false, sidebar: { prioritySort: "default" } });
    assert.equal(storage.data.size > 0, true, "冷启动未就绪时不得擦除已持久化的状态优先序");
    // 次帧共享设置就绪且为 status -> 精准恢复演进序
    store2.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    assert.deepEqual(evalOrder(store2, structuredClone(threads)), ["t5", "t3", "t4", "t6", "t2", "t1"]);
    store1.getState().dispose();
    store2.getState().dispose();
  }

  // 3) 焦点会话保位与切离缓冲：整页侧边归属主会话保位、有草稿 10s、无草稿 4s、离开会话页 4s（搬运 priority-sort.test.mjs:1606）
  {
    assert.equal(typeof shellModel.resolvePriorityFocusedThreadId, "function", "必须导出 resolvePriorityFocusedThreadId");
    assert.equal(
      shellModel.resolvePriorityFocusedThreadId({
        activeRoute: "sessions",
        creating: false,
        selectedThreadId: "side-of-t2",
        relatedSessionView: { kind: "side", parentThreadId: "t2", openedFromThreadId: "t2" },
      }),
      "t2",
      "手机/整页进入所属侧边会话时须按所属主会话 ID 继续保位",
    );
    assert.equal(
      shellModel.resolvePriorityFocusedThreadId({
        activeRoute: "settings",
        creating: false,
        selectedThreadId: "t3",
        relatedSessionView: null,
      }),
      null,
      "离开主会话页切往设置页时聚焦主会话 ID 必须为 null",
    );
    assert.equal(
      shellModel.resolvePriorityFocusedThreadId({
        activeRoute: "sessions",
        creating: true,
        selectedThreadId: "t2",
        relatedSessionView: null,
      }),
      null,
      "新建会话态聚焦主会话 ID 必须为 null",
    );

    const clock = createFakeClock();
    const storage = memoryStorage();
    const unsentDraftIds = new Set();
    const baseIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const threads = [
      makePriorityThread("t1", { title: "会话1", now: clock.now() }),
      makePriorityThread("t2", { title: "会话2", now: clock.now(), unread: true }),
      makePriorityThread("t3", { title: "会话3", now: clock.now(), unread: true }),
      makePriorityThread("t4", { title: "会话4", now: clock.now(), unread: true }),
      makePriorityThread("t5", { title: "会话5", now: clock.now() }),
      makePriorityThread("t6", { title: "会话6", now: clock.now(), waiting: true }),
    ];
    const store = createSidebarStore({
      localStorage: storage,
      now: clock.now,
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: id => clock.clearTimeout(id),
    });
    store.getState().syncSharedPreferences({ scope: "dev-focus", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
    let focusInput = { activeRoute: "sessions", creating: false, selectedThreadId: null, relatedSessionView: null };
    const runEval = () => {
      const pendingById = new Map(threads.map(item => [item.id, isRecentPriorityPendingState(item)]));
      return store.getState().evaluatePriorityStatusOrder({
        baseIds,
        pendingById,
        focusedThreadId: shellModel.resolvePriorityFocusedThreadId(focusInput),
        hasUnsentDraft: id => unsentDraftIds.has(id),
      });
    };
    assert.deepEqual(runEval().order, ["t2", "t3", "t4", "t6", "t1", "t5"]);

    // 点进 t2 并标已读 -> 120s 排序仍原地保位，但已读空闲后“移出分组”立即可点（不受排序保护期限制）
    focusInput = { activeRoute: "sessions", creating: false, selectedThreadId: "t2", relatedSessionView: null };
    threads[1].hasUnreadTurn = false;
    threads[1].priority = { attentionState: "idle", active: false };
    let evalRes = runEval();
    clock.advance(120_000);
    evalRes = runEval();
    assert.deepEqual(evalRes.order, ["t2", "t3", "t4", "t6", "t1", "t5"], "停留当前会话期间须持续原地保位");
    assert.equal(evalRes.protectedIds.has("t2"), true, "排序保护集合仍保留聚焦保位条目");
    const t2Remove = shellModel.resolvePriorityRemoveState({
      scope: "dev-focus",
      online: true,
      readOnly: false,
      clearing: false,
      clearable: true,
    });
    assert.equal(t2Remove.disabled, false);
    assert.equal(t2Remove.disabledReason, "");

    // 切入 t2 所属侧边整页 -> 15s 不触发切离下沉
    focusInput = {
      activeRoute: "sessions",
      creating: false,
      selectedThreadId: "side-of-t2",
      relatedSessionView: { kind: "side", parentThreadId: "t2", openedFromThreadId: "t2" },
    };
    runEval();
    clock.advance(15_000);
    assert.deepEqual(runEval().order, ["t2", "t3", "t4", "t6", "t1", "t5"], "查看所属侧边整页时不得触发主会话下沉");

    // t2 存在未发送草稿切离至新建会话 -> 10s 宽限（9999ms 在原位，10000ms 沉降）
    unsentDraftIds.add("t2");
    focusInput = { activeRoute: "sessions", creating: true, selectedThreadId: null, relatedSessionView: null };
    runEval();
    clock.advance(9_999);
    assert.deepEqual(runEval().order, ["t2", "t3", "t4", "t6", "t1", "t5"], "有未发送草稿须保留 10 秒宽限");
    clock.advance(1);
    assert.deepEqual(runEval().order, ["t3", "t4", "t6", "t2", "t1", "t5"]);

    // 离开主会话页（切往设置）-> t3 已读空闲后走 4s 缓冲下沉
    unsentDraftIds.delete("t2");
    focusInput = { activeRoute: "sessions", creating: false, selectedThreadId: "t3", relatedSessionView: null };
    threads[2].hasUnreadTurn = false;
    threads[2].priority = { attentionState: "idle", active: false };
    runEval();
    clock.advance(30_000);
    assert.deepEqual(runEval().order, ["t3", "t4", "t6", "t2", "t1", "t5"]);
    focusInput = { activeRoute: "settings", creating: false, selectedThreadId: "t3", relatedSessionView: null };
    runEval();
    clock.advance(3_999);
    assert.deepEqual(runEval().order, ["t3", "t4", "t6", "t2", "t1", "t5"]);
    clock.advance(1);
    assert.deepEqual(runEval().order, ["t4", "t6", "t3", "t2", "t1", "t5"], "离开主会话页后 4 秒须下沉");

    // 4) 交互防误触：mouse 悬停 / touch 不卡死 / 侧栏弹层展开冻结并在关闭后结算（搬运 priority-sort.test.mjs:1793）
    // 保持 t6 处于待处理层，让 t4（鼠标悬停）与 t1（重激活后再消除，弹层展开期间）先后越过 t6 沉降
    store.getState().setPriorityHovering(true, "mouse");
    threads[3].hasUnreadTurn = false;
    threads[3].priority = { attentionState: "idle", active: false };
    runEval();
    clock.advance(10_000);
    assert.deepEqual(runEval().order, ["t4", "t6", "t3", "t2", "t1", "t5"], "鼠标悬停优先事项区期间不得在指针下跳行");
    store.getState().setPriorityHovering(false, "mouse");
    assert.deepEqual(runEval().order, ["t6", "t4", "t3", "t2", "t1", "t5"], "鼠标移出后应立即结算挂起沉降");

    store.getState().setPriorityHovering(true, "touch");
    assert.equal(store.getState().priorityDemotionState.hoveringPriorityArea, false, "touch 指针不得锁死悬停守卫");

    threads[0].hasUnreadTurn = true;
    threads[0].priority = { attentionState: "unread", active: false };
    assert.deepEqual(runEval().order, ["t1", "t6", "t4", "t3", "t2", "t5"]);
    store.getState().setSidebarPopupOpen(true);
    threads[0].hasUnreadTurn = false;
    threads[0].priority = { attentionState: "idle", active: false };
    runEval();
    clock.advance(5_000);
    assert.deepEqual(runEval().order, ["t1", "t6", "t4", "t3", "t2", "t5"], "侧栏弹层展开期间不得重排");
    const tickBeforeClose = store.getState().priorityDemotionState.demotionTick;
    store.getState().setSidebarPopupOpen(false);
    clock.advance(250);
    assert.ok(store.getState().priorityDemotionState.demotionTick > tickBeforeClose, "侧栏弹层关闭后须推进 demotionTick 唤醒结算");
    assert.deepEqual(runEval().order, ["t6", "t1", "t4", "t3", "t2", "t5"], "侧栏弹层关闭后须自动结算已到期沉降项");

    // 核对生产接线：WorkspaceSidebar 不再用 sidebarVisible 截断 focusedThreadId，WorkspaceRootApp 透传 focusedThreadId
    const sidebarSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.doesNotMatch(sidebarSrc, /focusedThreadId:\s*sidebarVisible\s*\?\s*selectedThreadId\s*:\s*null/, "不得用 sidebarVisible 误判离开会话页");
    assert.match(rootSrc, /focusedThreadId\s*:\s*resolvePriorityFocusedThreadId/, "WorkspaceRootApp 必须计算并透传 focusedThreadId");
    store.getState().dispose();
  }
});

test("[LP-0733] 侧栏实例筛选共享设置持久化与旧版单选类型字符串迁移（搬运 03-files-subagents-filters.case.mjs:2975,3840）", async () => {
  const shellModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const { createSidebarStore, isRecentPriorityPendingState, prepareRecentSidebarView } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/sidebarStore.ts",
  );
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  // 1) 旧版单选类型字符串迁移：优先 legacyDefault 启用实例 -> 同类型首个启用实例 -> 全关时保留该类型默认实例不扩大到其他类型
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true, enabled: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · Ubuntu", legacyDefault: true, enabled: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · Debian", enabled: true },
  ];
  assert.deepEqual(shellModel.normalizeInstanceFilter("claude:wsl:b", instances), ["claude:wsl:b"]);
  assert.deepEqual(shellModel.normalizeInstanceFilter("claude", instances), ["claude:wsl:a"], "旧类型 'claude' 须优先迁到启用的 legacyDefault 实例");
  const aDisabled = instances.map(i => (i.id === "claude:wsl:a" ? { ...i, enabled: false } : i));
  assert.deepEqual(shellModel.normalizeInstanceFilter("claude", aDisabled), ["claude:wsl:b"], "默认实例关闭后须迁到同类型首个启用实例");
  const allClaudeDisabled = instances.map(i => (i.backend === "claude" ? { ...i, enabled: false } : i));
  const migratedAllClosed = shellModel.normalizeInstanceFilter("claude", allClaudeDisabled);
  assert.deepEqual(migratedAllClosed, ["claude:wsl:a"], "同类型全部关闭时须保留默认实例筛选，绝不意外回退 all 扩大到其他类型");
  const tree = shellModel.filterAndFlattenSidebar({
    groups: [],
    pinnedThreads: [],
    recentThreads: [{ id: "cx-1", title: "Codex 会话", instanceId: "codex:local", backend: "codex" }],
    instances: allClaudeDisabled,
    instanceFilter: migratedAllClosed,
  });
  assert.equal(tree.recentThreads.length, 0, "旧 Claude 类型全关迁移后不得放出 codex:local 会话");

  // 2) 去重、混入 all 以 all 为准、非法项剔除
  assert.equal(shellModel.normalizeInstanceFilter(["codex:local", "all"], instances), "all");
  assert.deepEqual(shellModel.normalizeInstanceFilter(["codex:local", "codex:local", "BAD ID!"], instances), ["codex:local"]);

  // 3) 持久化到共享设置：成功重置 recentLimit=40 与 expandedProjectLimits，失败弹错误 Toast 且不写本地状态
  const savedPatches = [];
  const notices = [];
  let failSave = false;
  const sidebarStore = createSidebarStore();
  sidebarStore.getState().setScope("dev-filter");
  sidebarStore.getState().expandRecentLimit(40);
  sidebarStore.getState().expandProjectLimit("p1", 20, 5);
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    transport: {
      getDeviceId: () => "dev-filter",
      getScope: () => "dev-filter",
      getConnected: () => true,
      getReadOnly: () => false,
      request: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
    saveSharedSettings: async patch => {
      if (failSave) throw new Error("共享保存冲突");
      savedPatches.push(patch);
    },
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });

  assert.equal(typeof ctrl.setSessionFilter, "function", "sidebarController 必须提供 setSessionFilter");
  const ok = await ctrl.setSessionFilter(["claude:wsl:a"]);
  assert.equal(ok, true);
  assert.deepEqual(savedPatches, [{ sessionFilter: ["claude:wsl:a"] }]);
  assert.deepEqual(sidebarStore.getState().instanceFilter, ["claude:wsl:a"]);
  assert.equal(sidebarStore.getState().recentLimit, 40, "切换实例筛选成功后须重置 recentLimit=40");
  assert.deepEqual(sidebarStore.getState().expandedProjectLimits, {}, "切换实例筛选成功后须清空 expandedProjectLimits");

  failSave = true;
  const failed = await ctrl.setSessionFilter("all");
  assert.equal(failed, false);
  assert.deepEqual(sidebarStore.getState().instanceFilter, ["claude:wsl:a"], "共享设置保存失败时不得覆盖本地筛选态");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].isError, true);
  assert.match(notices[0].msg, /共享保存冲突/);

  // 4) 核对 WorkspaceRootApp 透传 instanceFilter 与 onInstanceFilterChange
  const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /instanceFilter\s*:/, "WorkspaceRootApp 必须向 WorkspaceSidebar 透传受控 instanceFilter");
  assert.match(rootSrc, /onInstanceFilterChange\s*:/, "WorkspaceRootApp 必须向 WorkspaceSidebar 透传 onInstanceFilterChange");
  ctrl.dispose();
  sidebarStore.getState().dispose();
});

test("[LP-0732] 侧栏重命名自动命名入口门控、刷新失败提示与授权 scope 校验（对齐 features/sidebar/actions.js:671-773）", async () => {
  const shellModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const { createSidebarStore, isRecentPriorityPendingState, prepareRecentSidebarView } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/sidebarStore.ts",
  );
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  // 1) 自动命名入口门控：必须同时满足 conversationNamingMessages===true 且 sharedSettings.settings.conversationNaming.enabled===true
  assert.equal(typeof shellModel.canShowThreadAutoNamingActions, "function", "必须导出 canShowThreadAutoNamingActions");
  assert.equal(
    shellModel.canShowThreadAutoNamingActions({
      capabilities: { conversationNaming: true },
      sharedSettings: { ready: true, scope: "s1", settings: { conversationNaming: { enabled: true } } },
      currentScope: "s1",
    }),
    false,
    "缺少 conversationNamingMessages===true 时不得展示自动命名入口",
  );
  assert.equal(
    shellModel.canShowThreadAutoNamingActions({
      capabilities: { conversationNamingMessages: true },
      sharedSettings: { ready: true, scope: "s1", settings: { conversationNaming: { enabled: false } } },
      currentScope: "s1",
    }),
    false,
    "共享设置关闭自动命名时不得展示自动命名入口",
  );
  assert.equal(
    shellModel.canShowThreadAutoNamingActions({
      capabilities: { conversationNamingMessages: true },
      sharedSettings: { ready: true, scope: "other-scope", settings: { conversationNaming: { enabled: true } } },
      currentScope: "s1",
    }),
    false,
    "共享设置 scope 不匹配当前授权时不得展示自动命名入口",
  );
  assert.equal(
    shellModel.canShowThreadAutoNamingActions({
      capabilities: { conversationNamingMessages: true },
      sharedSettings: { ready: true, scope: "s1", settings: { conversationNaming: { enabled: true } } },
      currentScope: "s1",
    }),
    true,
  );

  // 2) 重命名保存后刷新侧栏/顶部标题失败时分别弹错误 Toast；授权切换后静默中止不误报
  const notices = [];
  const noticeWaiters = [];
  const waitForNotices = (count, timeoutMs = 2_000) => {
    if (notices.length >= count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { count, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = noticeWaiters.indexOf(waiter);
        if (idx >= 0) noticeWaiters.splice(idx, 1);
        reject(new Error(`等待 ${count} 条提示超时 (${timeoutMs}ms)，当前=${JSON.stringify(notices)}`));
      }, timeoutMs);
      waiter.timer.unref?.();
      noticeWaiters.push(waiter);
    });
  };
  const { track, drainInFlight } = createInFlightTracker();
  let currentScope = "scope-a";
  let switchScopeDuringAction = false;
  let reloadCalls = 0;
  let reloadSettled = Promise.withResolvers();
  const sidebarStore = createSidebarStore();
  sidebarStore.getState().setScope("scope-a");
  useSessionStore.getState().syncFromCoreState({ selectedThreadId: "th-1" });

  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    transport: {
      getDeviceId: () => currentScope,
      getScope: () => currentScope,
      getConnected: () => true,
      getReadOnly: () => false,
      request: track(async () => {
        throw new Error("侧栏接口超时");
      }),
      action: track(async () => {
        if (switchScopeDuringAction) currentScope = "scope-b";
        return { ok: true };
      }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
    onReloadSelectedThread: track(async () => {
      reloadCalls += 1;
      try {
        throw new Error("详情接口超时");
      } finally {
        reloadSettled.resolve();
      }
    }),
    onNotice: (msg, isError) => {
      notices.push({ msg, isError });
      for (let i = noticeWaiters.length - 1; i >= 0; i -= 1) {
        if (notices.length >= noticeWaiters[i].count) {
          const [waiter] = noticeWaiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
      }
    },
  });

  const saved = await ctrl.renameThread("th-1", "新标题");
  assert.equal(saved, true);
  await Promise.all([reloadSettled.promise, waitForNotices(2)]);
  await drainInFlight();
  assert.equal(reloadCalls, 1);
  assert.ok(
    notices.some(n => n.isError && n.msg.includes("名称已保存，列表刷新失败：") && n.msg.includes("侧栏接口超时")),
    `列表刷新失败须弹错误 Toast，实际: ${JSON.stringify(notices)}`,
  );
  assert.ok(
    notices.some(n => n.isError && n.msg.includes("名称已保存，顶部标题刷新失败：") && n.msg.includes("详情接口超时")),
    `顶部标题刷新失败须弹错误 Toast，实际: ${JSON.stringify(notices)}`,
  );

  // 请求返回后授权已切换 -> 静默返回 false，不弹提示不触发刷新
  notices.length = 0;
  reloadCalls = 0;
  reloadSettled = Promise.withResolvers();
  switchScopeDuringAction = true;
  const staleRename = await ctrl.renameThread("th-1", "切号标题");
  assert.equal(staleRename, false);
  await drainInFlight();
  assert.equal(reloadCalls, 0);
  assert.equal(notices.length, 0);

  currentScope = "scope-a";
  const staleAutoName = await ctrl.triggerConversationNaming("th-1", "regenerate");
  assert.equal(staleAutoName, false);
  assert.equal(notices.length, 0, "自动命名请求期间授权切换后不得弹成功提示");

  const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /canShowThreadAutoNamingActions\(/, "WorkspaceRootApp 必须使用 canShowThreadAutoNamingActions");
  assert.doesNotMatch(
    rootSrc,
    /onSubmitRenameThread:\s*async\s*\(thread,\s*title\)\s*=>\s*void\s*\(await sidebar\.renameThread/,
    "不得吞掉 renameThread 返回值导致误关弹窗",
  );
  ctrl.dispose();
  sidebarStore.getState().dispose();
});

function createInFlightTracker() {
  const inFlight = [];
  const track =
    fn =>
    (...args) => {
      const p = Promise.resolve().then(() => fn(...args));
      inFlight.push(p);
      return p;
    };
  const drainInFlight = async () => {
    while (inFlight.length > 0) {
      const batch = inFlight.splice(0, inFlight.length);
      await Promise.allSettled(batch);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    }
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return { track, drainInFlight };
}

test("[LP-0338] 侧栏后台任务实时同步与三实例持久化异常/等待状态映射一致（搬运 13-context-menu-live-store.case.mjs:2937）", async () => {
  const shellModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const { createSidebarStore, isRecentPriorityPendingState, prepareRecentSidebarView } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/sidebarStore.ts",
  );
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { normalizeBackgroundTasks } = await import("../assets/harness/background-tasks.js");
  const { sessionStatusPresentation } = await import("../assets/harness/session-status.js");
  const { reconcileThreadReadSnapshot } = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");

  // 1) 独立克隆对象跨最近/项目列表同步；undefined -> [] 不触发重绘，elapsedMs 推进不重绘，1->2/撤旧摘要准确重绘
  const mkRow = (extra = {}) => ({
    id: "codex-bg-1",
    title: "后台命令",
    cwd: "C:/repo",
    status: { type: "idle" },
    hasUnreadTurn: false,
    updatedAt: Date.now(),
    ...extra,
  });
  const sidebarStore = createSidebarStore();
  sidebarStore.getState().setScope("dev-bg");
  useSessionStore.getState().syncFromCoreState({
    sidebar: {
      threads: [mkRow()],
      pinned: [],
      projects: [{ id: "p1", name: "repo", cwd: "C:/repo", threads: [mkRow()] }],
      nextCursor: null,
      hasMore: false,
    },
  });
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    transport: {
      getDeviceId: () => "dev-bg",
      getScope: () => "dev-bg",
      getConnected: () => true,
      getReadOnly: () => false,
      request: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  assert.equal(typeof ctrl.applyThreadBackgroundTasks, "function", "sidebarController 必须提供 applyThreadBackgroundTasks");
  const getRecentRow = () => useSessionStore.getState().sidebar.threads.find(t => t.id === "codex-bg-1");
  const getProjectRow = () => useSessionStore.getState().sidebar.projects[0].threads.find(t => t.id === "codex-bg-1");

  assert.equal(shellModel.resolveSessionStatus(getRecentRow()).state, "idle");
  assert.equal(ctrl.applyThreadBackgroundTasks("codex-bg-1", []), false, "未预热会话首次 undefined -> [] 不得触发多余侧栏重绘");
  assert.equal(ctrl.applyThreadBackgroundTasks("codex-bg-1", normalizeBackgroundTasks([{ id: "B", status: "running", elapsedMs: 1000 }])), true);
  assert.equal(shellModel.resolveSessionStatus(getRecentRow()).icon, "terminal");
  assert.match(shellModel.resolveSessionStatus(getRecentRow()).ariaLabel, /后台任务运行中 · 1 项/);
  assert.match(shellModel.resolveSessionStatus(getProjectRow()).ariaLabel, /后台任务运行中 · 1 项/);
  assert.equal(
    ctrl.applyThreadBackgroundTasks("codex-bg-1", normalizeBackgroundTasks([{ id: "B", status: "running", elapsedMs: 4000 }])),
    false,
    "仅 elapsedMs 变化不应触发侧栏重绘",
  );
  assert.equal(
    ctrl.applyThreadBackgroundTasks(
      "codex-bg-1",
      normalizeBackgroundTasks([
        { id: "B", status: "running", elapsedMs: 4000 },
        { id: "C", status: "running", elapsedMs: 500 },
      ]),
    ),
    true,
    "后台任务从 1 项增至 2 项须触发侧栏刷新",
  );
  assert.match(shellModel.resolveSessionStatus(getRecentRow()).ariaLabel, /后台任务运行中 · 2 项/);
  assert.equal(ctrl.applyThreadBackgroundTasks("codex-bg-1", []), true);
  assert.equal(shellModel.resolveSessionStatus(getRecentRow()).state, "idle");

  // 旧字符串摘要被空明细撤下须返回 true
  useSessionStore.getState().syncFromCoreState({
    sidebar: {
      threads: [mkRow({ backgroundTasks: "1 shell" })],
      pinned: [],
      projects: [{ id: "p1", name: "repo", cwd: "C:/repo", threads: [mkRow({ backgroundTasks: "1 shell" })] }],
      nextCursor: null,
      hasMore: false,
    },
  });
  assert.equal(ctrl.applyThreadBackgroundTasks("codex-bg-1", []), true);

  // 2) PC 侧栏 error 行悬停 title 同步展示「触发流量限制」，已读后仍保留 warning 红三角
  const failedRow = {
    id: "claude-1",
    backend: "claude",
    title: "限流会话",
    cwd: "C:/repo",
    status: { type: "idle" },
    hasUnreadTurn: false,
    lastTurnOutcome: { turnId: "t1", status: "failed", kind: "rateLimit" },
    priority: { active: false, attentionState: "error", error: true },
    updatedAt: Date.now(),
  };
  const errStatus = shellModel.resolveSessionStatus(failedRow);
  assert.equal(errStatus.icon, "warning");
  assert.match(shellModel.buildThreadRowTitleTooltip(failedRow, errStatus, null), /触发流量限制/, "PC 鼠标悬停红三角行须能看见限流文案");

  // 3) normalizeTurnOutcome 与后端 service_history::latest_turn_outcome 口径一致
  assert.equal(listStateMod.normalizeTurnOutcome({ id: "t1", status: "failed", error: { upstreamStatusCode: "429" } }).kind, "rateLimit");
  assert.equal(listStateMod.normalizeTurnOutcome({ id: "t2", status: "failed", error: { nativeMessage: "RESOURCE_EXHAUSTED" } }).kind, "rateLimit");
  assert.equal(
    listStateMod.normalizeTurnOutcome({ id: "t3", status: "failed", error: { statusCode: 429, message: "insufficient_quota" } }).kind,
    "failed",
    "计费余额不足不误判为流量限制",
  );
  assert.equal(
    listStateMod.normalizeTurnOutcome({ id: "t4", status: "failed", error: { statusCode: 429, statusCodeSource: "localFallback", message: "boom" } }).kind,
    "failed",
  );
  const interrupted = listStateMod.normalizeTurnOutcome({
    id: "t5",
    status: "interrupted",
    error: { message: "服务曾重启，请核对上下文后继续；未自动重发消息" },
  });
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.kind, "interrupted");

  // 4) Antigravity 仅凭 status.activeFlags 时准确区分问答回复与未知等待，shellModel 与 session-status.js 单一真源一致
  const agyReplyInput = {
    id: "antigravity-2",
    status: { type: "waiting", activeFlags: ["waitingOnUserInput"] },
    requests: [],
    priority: { attentionState: "waiting" },
  };
  const agyReply = sessionStatusPresentation(agyReplyInput);
  assert.equal(agyReply.state, "reply");
  assert.equal(agyReply.icon, "chatMore");
  assert.equal(shellModel.resolveSessionStatus(agyReplyInput).ariaLabel, "等待你的回复");

  const agyUnknownInput = {
    id: "antigravity-3",
    status: { type: "waiting", activeFlags: [] },
    requests: [],
    priority: { attentionState: "waiting" },
  };
  const agyUnknown = sessionStatusPresentation(agyUnknownInput);
  assert.equal(agyUnknown.state, "waiting");
  assert.equal(agyUnknown.icon, "chatMore");
  assert.equal(shellModel.resolveSessionStatus(agyUnknownInput).ariaLabel, "等待你的回复或审批");

  // 5) reconcileThreadReadSnapshot：新快照缺少 backgroundTaskItems 时保护既有任务列表不被抹空
  const merged = reconcileThreadReadSnapshot(
    { id: "codex-bg-1", status: { type: "active" } },
    { id: "codex-bg-1", backgroundTaskItems: [{ id: "B", status: "running" }] },
  );
  assert.deepEqual(merged.backgroundTaskItems, [{ id: "B", status: "running" }], "快照未携带 backgroundTaskItems 字段时必须保留本地既有后台任务明细");

  // 6) 核对消除双份状态实现及生产调用接入
  const shellModelSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/shellModel.ts"), "utf8");
  const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(shellModelSrc, /session-status\.js/, "shellModel.ts 必须直接委托 assets/harness/session-status.js 单一真源");
  assert.doesNotMatch(shellModelSrc, /function resolveWaitingFlags\(/, "shellModel.ts 不得保留与 session-status.js 重复的 resolveWaitingFlags");
  assert.match(rootSrc, /applyThreadBackgroundTasks\(/, "WorkspaceRootApp 必须接入 sidebar.applyThreadBackgroundTasks");
  ctrl.dispose();
  sidebarStore.getState().dispose();
});

test("优先事项会话标已读后立即解锁移出分组（不等 5s 抑制补拉或排序保护期）", async () => {
  const { createSidebarStore, prepareRecentSidebarView } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { resolvePriorityRemoveState } = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const { isLocalPriorityClearableInSidebar, markSidebarThreadReadLocally } = await importWorkspaceModule(
    "apps/elves-workspace/src/protocol/sidebar/list-state.ts",
  );

  // 1) markSidebarThreadReadLocally 在满足空闲/已读/无异常/无待处理条件时立即写入 recentPriorityClearableIds
  const idleSidebar = {
    statusAuthoritative: true,
    sideThreadsComplete: true,
    recentPriorityIds: ["idle-1", "active-1", "error-1", "waiting-1", "queue-1"],
    recentPriorityClearableIds: [],
    recent: [
      { id: "idle-1", status: { type: "idle" }, hasUnreadTurn: true, requestsKnown: true, priority: { attentionState: "unread", active: false } },
      { id: "active-1", status: { type: "active" }, hasUnreadTurn: true, requestsKnown: true, priority: { attentionState: "active", active: true } },
      {
        id: "error-1",
        status: { type: "idle" },
        hasUnreadTurn: true,
        requestsKnown: true,
        priority: { attentionState: "error", active: false },
        lastTurnOutcome: { kind: "failed", status: "failed" },
      },
      {
        id: "waiting-1",
        status: { type: "idle", activeFlags: ["waitingOnApproval"] },
        hasUnreadTurn: true,
        requestsKnown: true,
        priority: { attentionState: "waiting", active: false },
      },
      { id: "queue-1", status: { type: "idle" }, hasUnreadTurn: true, requestsKnown: true, hasActiveQueue: true, priority: { attentionState: "unread" } },
    ],
    pinnedThreads: [],
    projects: [],
    unreadSideThreads: [],
  };
  assert.equal(markSidebarThreadReadLocally("idle-1", idleSidebar), true);
  assert.deepEqual(idleSidebar.recentPriorityClearableIds, ["idle-1"], "已读空闲优先事项会话须立即加入可清除名单");
  markSidebarThreadReadLocally("error-1", idleSidebar);
  assert.equal(idleSidebar.recentPriorityClearableIds.includes("error-1"), true, "标已读后无运行/等待/队列的异常会话应同步解锁可移出分组");
  for (const blockedId of ["active-1", "waiting-1", "queue-1"]) {
    markSidebarThreadReadLocally(blockedId, idleSidebar);
    assert.equal(idleSidebar.recentPriorityClearableIds.includes(blockedId), false, `${blockedId} 非空闲/等待/有队列时不得加入可清除名单`);
  }

  // 非权威展示缓存及 Codex 侧边不完整时均不得本地提前授予清除资格
  assert.equal(
    isLocalPriorityClearableInSidebar("idle-1", { ...idleSidebar, statusAuthoritative: false }),
    false,
    "展示缓存（statusAuthoritative=false）不得解锁移出分组",
  );
  assert.equal(isLocalPriorityClearableInSidebar("idle-1", { ...idleSidebar, sideThreadsComplete: false }), false, "Codex 侧边关系不完整时不得解锁移出分组");
  assert.equal(
    isLocalPriorityClearableInSidebar("claude:c1", {
      statusAuthoritative: true,
      sideThreadsComplete: false,
      recent: [{ id: "claude:c1", backend: "claude", status: "idle", hasUnreadTurn: false, requestsKnown: true, priority: { attentionState: "idle" } }],
      pinnedThreads: [],
      projects: [],
    }),
    true,
    "Claude 已读空闲会话不受 Codex sideThreadsComplete=false 阻断",
  );

  // 2) sidebarController.toggleThreadUnread(id, false) 成功后不等 5s 抑制到期即可在 recentView 与右键菜单中移出
  const clock = createFakeClock();
  const prevSessionSidebar = useSessionStore.getState().sidebar;
  const sidebarStore = createSidebarStore({
    now: clock.now,
    setTimer: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimer: id => clock.clearTimeout(id),
    localStorage: memoryStorage(),
  });
  sidebarStore.getState().setScope("dev-immediate-clear");
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    isDocumentHidden: () => false,
    transport: {
      getDeviceId: () => "dev-immediate-clear",
      getScope: () => "dev-immediate-clear",
      getConnected: () => true,
      getReadOnly: () => false,
      request: async url => {
        if (url === "/api/read/sidebar") {
          return {
            recent: [{ id: "p1", title: "优先一", status: { type: "idle" }, hasUnreadTurn: true, requestsKnown: true, priority: { attentionState: "unread" } }],
            pinnedThreads: [],
            projects: [],
            recentPriorityIds: ["p1"],
            recentPriorityClearableIds: [],
            sideThreadsComplete: true,
            statusAuthoritative: true,
            complete: true,
          };
        }
        return { ok: true };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  try {
    await ctrl.loadSidebar({ cursor: null, fresh: true });
    assert.deepEqual(sidebarStore.getState().recentPriorityClearableIds, []);
    const ok = await ctrl.toggleThreadUnread("p1", false);
    assert.equal(ok, true);
    assert.deepEqual(sidebarStore.getState().recentPriorityClearableIds, ["p1"], "markRead 成功后无需等 5s 抑制到期即加入可清除名单");
    const view = prepareRecentSidebarView({
      groups: [],
      recentThreads: useSessionStore.getState().sidebar?.threads ?? [],
      recentPriorityIds: sidebarStore.getState().recentPriorityIds,
      recentPriorityClearableIds: sidebarStore.getState().recentPriorityClearableIds,
    });
    assert.deepEqual(view.clearablePriorityIds, ["p1"]);
    assert.deepEqual(resolvePriorityRemoveState({ scope: "dev-immediate-clear", online: true, readOnly: false, clearing: false, clearable: true }), {
      disabled: false,
      disabledReason: "",
    });
  } finally {
    ctrl.dispose();
    sidebarStore.getState().dispose();
    useSessionStore.getState().syncFromCoreState({ sidebar: prevSessionSidebar });
  }
});

test("授权更新中止错误（AbortError）不触发错误提示，普通失败仍正常提示", async () => {
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");

  const notices = [];
  const { track, drainInFlight } = createInFlightTracker();
  let failMode = "ok";
  const prevSessionSidebar = useSessionStore.getState().sidebar;
  const sidebarStore = createSidebarStore({ storage: memoryStorage() });
  sidebarStore.getState().setScope("dev-abort");
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    onNotice: (message, isError) => notices.push({ message, isError }),
    transport: {
      getDeviceId: () => "dev-abort",
      getScope: () => "dev-abort",
      getConnected: () => true,
      getReadOnly: () => false,
      request: track(async () => {
        if (failMode === "abort") throw new DOMException("授权已更新", "AbortError");
        if (failMode === "error") throw new Error("网络异常");
        return { recent: [], pinnedThreads: [], projects: [{ id: "proj-1", name: "P1", threads: [] }] };
      }),
      action: track(async actionName => {
        if (actionName === "rename") return { ok: true };
        if (failMode === "abort") throw new DOMException("授权已更新", "AbortError");
        throw new Error("业务失败");
      }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  try {
    await ctrl.loadSidebar({ cursor: null, fresh: true });
    failMode = "abort";
    await ctrl.removeProject("proj-1");
    await ctrl.clearRecentPriority(["t1"]);
    await ctrl.toggleThreadUnread("t1", false);
    await ctrl.renameThread("t1", "新名称", {
      reloadSelectedThread: track(() => Promise.reject(new DOMException("授权已更新", "AbortError"))),
    });
    await drainInFlight();
    assert.equal(notices.length, 0, `AbortError（授权已更新）不应弹任何提示，实际：${JSON.stringify(notices)}`);

    failMode = "error";
    await ctrl.removeProject("proj-1");
    await ctrl.clearRecentPriority(["t1"]);
    await ctrl.toggleThreadUnread("t1", false);
    await ctrl.renameThread("t1", "新名称2");
    await drainInFlight();
    assert.equal(notices.length, 4, `普通业务/网络失败仍须正常触发错误提示，实际：${JSON.stringify(notices)}`);
    assert.ok(notices.slice(0, 3).every(entry => entry.isError === true && entry.message === "业务失败"));
    assert.equal(notices[3].isError, true);
    assert.match(notices[3].message, /名称已保存，列表刷新失败：网络异常/);
  } finally {
    ctrl.dispose();
    sidebarStore.getState().dispose();
    useSessionStore.getState().syncFromCoreState({ sidebar: prevSessionSidebar });
  }
});

test("统一清除与移出分组（allowError）均允许移出异常状态会话，且仅针对当前可见列表并阻断运行/等待/队列/普通未读", async () => {
  const { createSidebarStore, prepareRecentSidebarView } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { isLocalPriorityClearableInSidebar, isLocalPriorityThreadClearable } = await importWorkspaceModule(
    "apps/elves-workspace/src/protocol/sidebar/list-state.ts",
  );

  const authSidebar = { statusAuthoritative: true, sideThreadsComplete: true };
  const errOpts = { allowError: true, requireError: true };
  const failedRead = {
    id: "claude-err-read",
    backend: "claude",
    status: { type: "idle" },
    hasUnreadTurn: false,
    requestsKnown: true,
    lastTurnOutcome: { status: "failed", kind: "failed" },
    priority: { attentionState: "error", error: true },
  };
  const failedUnread = {
    id: "codex-err-unread",
    backend: "codex",
    status: "failed",
    hasUnreadTurn: true,
    requestsKnown: true,
    lastTurnOutcome: { status: "failed", kind: "rateLimit" },
    priority: { attentionState: "error", error: true },
  };
  const sideFailed = {
    id: "codex-side-err",
    backend: "codex",
    status: { type: "idle" },
    hasUnreadTurn: false,
    requestsKnown: true,
    sideThreadAttention: { error: true },
  };
  const plainIdle = { id: "codex-idle", backend: "codex", status: { type: "idle" }, hasUnreadTurn: false, requestsKnown: true };
  const plainUnread = { id: "codex-unread", backend: "codex", status: { type: "idle" }, hasUnreadTurn: true, requestsKnown: true };
  const errActive = { ...failedRead, id: "err-active", status: { type: "active" }, priority: { attentionState: "active", active: true, error: true } };
  const errWaiting = {
    ...failedRead,
    id: "err-waiting",
    status: { type: "idle", activeFlags: ["waitingOnApproval"] },
    priority: { attentionState: "waiting", error: true },
  };
  const errQueue = { ...failedRead, id: "err-queue", hasActiveQueue: true };

  assert.equal(isLocalPriorityThreadClearable(failedRead, authSidebar), false, "默认批量清除口径仍须排除已读异常会话");
  assert.equal(isLocalPriorityThreadClearable(failedRead, authSidebar, errOpts), true);
  assert.equal(isLocalPriorityThreadClearable(failedUnread, authSidebar, errOpts), true, "伴随未读且 status=failed 的异常会话允许移出分组");
  assert.equal(isLocalPriorityThreadClearable(sideFailed, authSidebar, errOpts), true);
  assert.equal(isLocalPriorityThreadClearable(plainIdle, authSidebar, errOpts), false, "requireError 模式仅用于补充放行异常会话");
  assert.equal(isLocalPriorityThreadClearable(plainUnread, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable(errActive, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable(errWaiting, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable(errQueue, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable({ ...failedRead, running: true }, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable({ ...failedRead, sideThreadAttention: { approval: true } }, authSidebar, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable(failedUnread, { statusAuthoritative: true, sideThreadsComplete: false }, errOpts), false);
  assert.equal(isLocalPriorityThreadClearable(failedRead, { statusAuthoritative: false, sideThreadsComplete: true }, errOpts), false);
  assert.equal(
    isLocalPriorityClearableInSidebar("codex-err-unread", { ...authSidebar, recent: [failedUnread], pinnedThreads: [], projects: [] }, errOpts),
    true,
  );

  // prepareRecentSidebarView：异常会话不被 !isRecentPriorityPendingState 误杀，且受实例筛选与非权威缓存限制
  const preparedAll = prepareRecentSidebarView({
    groups: [],
    instances: [
      { id: "claude:wsl", enabled: true },
      { id: "codex:local", enabled: true },
    ],
    recentThreads: [
      { ...failedRead, instanceId: "claude:wsl" },
      { ...failedUnread, instanceId: "codex:local" },
      { ...plainIdle, instanceId: "codex:local" },
      { ...plainUnread, instanceId: "codex:local" },
      { ...errActive, instanceId: "claude:wsl" },
      { ...errQueue, instanceId: "claude:wsl" },
    ],
    recentPriorityIds: ["claude-err-read", "codex-err-unread", "codex-idle", "codex-unread", "err-active", "err-queue"],
    recentPriorityClearableIds: ["codex-idle", "err-queue"],
    statusAuthoritative: true,
    sideThreadsComplete: true,
  });
  assert.deepEqual(
    preparedAll.clearablePriorityIds,
    ["claude-err-read", "codex-err-unread", "codex-idle"],
    "分组统一清除名单须包含无运行/等待/队列的异常会话并排除普通未读/运行/活跃队列（即使服务端旧名单漏含异常或错含队列）",
  );
  const preparedFiltered = prepareRecentSidebarView({
    groups: [],
    instances: [
      { id: "claude:wsl", enabled: true },
      { id: "codex:local", enabled: true },
    ],
    instanceFilter: ["claude:wsl"],
    recentThreads: [
      { ...failedRead, instanceId: "claude:wsl" },
      { ...plainIdle, instanceId: "codex:local" },
    ],
    recentPriorityIds: ["claude-err-read", "codex-idle"],
    recentPriorityClearableIds: ["codex-idle"],
    statusAuthoritative: true,
    sideThreadsComplete: true,
  });
  assert.deepEqual(preparedFiltered.clearablePriorityIds, ["claude-err-read"], "实例筛选态下统一清除名单仅包含当前可见的优先事项会话");
  const preparedCold = prepareRecentSidebarView({
    groups: [],
    recentThreads: [failedRead, plainIdle],
    recentPriorityIds: ["claude-err-read", "codex-idle"],
    recentPriorityClearableIds: ["codex-idle"],
    statusAuthoritative: false,
    sideThreadsComplete: true,
  });
  assert.deepEqual(preparedCold.clearablePriorityIds, [], "非权威展示缓存不得解锁统一清除");

  const actionCalls = [];
  const notices = [];
  const sidebarStore = createSidebarStore({ storage: memoryStorage() });
  sidebarStore.getState().setScope("dev-err-remove");
  const ctrl = createSidebarController({
    sidebarStore,
    onNotice: (message, isError) => notices.push({ message, isError }),
    transport: {
      getDeviceId: () => "dev-err-remove",
      getScope: () => "dev-err-remove",
      getConnected: () => true,
      getReadOnly: () => false,
      request: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
      action: async (name, payload) => {
        actionCalls.push({ name, payload });
        return { ok: true, removed: 0 };
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  try {
    await ctrl.clearRecentPriority(["codex-err-unread"], { single: true, allowError: true });
    assert.equal(actionCalls[0]?.payload?.allowError, true, "单条移出异常会话须透传 allowError: true");
    assert.equal(notices[0]?.message, "该会话当前非空闲或存在待处理请求，未移出分组。");
    await ctrl.clearRecentPriority(["codex-idle", "codex-err-unread"], { allowError: true });
    assert.equal(actionCalls[1]?.payload?.allowError, true, "分组统一清除按钮须透传 allowError: true");
    assert.equal(notices[1]?.message, "没有仍可清除的已读或异常会话。");
    await ctrl.clearRecentPriority(["codex-idle"]);
    assert.equal("allowError" in (actionCalls[2]?.payload ?? {}), false, "未显式传 allowError 时保持默认不含该字段");
  } finally {
    ctrl.dispose();
    sidebarStore.getState().dispose();
  }
});
