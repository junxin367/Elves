// 手动未读 / 已读防反冲协议回归测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla 视图辅助（user-content.js::markVisibleThreadRead 与 ui/icons.js::icon SVG）的少量断言已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { addDualMock, addSharedEventSyncAndHistoryMocks, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const noop = () => {};
const asyncNoop = async () => {};

function createProtocolLoader(mocks, globals = {}) {
  ensureProtocolTsHook();
  return createHarnessModuleLoader({ mocks, assetRoot: PROTOCOL_ROOT, globals });
}

function makeSidebarData(threadId = "codex-thread-1", extra = {}) {
  const row = {
    id: threadId,
    title: "示例主会话",
    backend: "codex",
    instanceId: "codex:local",
    cwd: "E:/repo",
    hasUnreadTurn: false,
    status: { type: "idle" },
    priority: { status: { type: "idle" }, active: false, attentionState: "idle", eligible: true },
    ...extra,
  };
  return {
    recent: [row],
    pinnedThreads: [],
    projects: [{ id: "proj-1", name: "repo", threads: [{ ...row }] }],
    recentPriorityIds: [],
    recentPriorityClearableIds: [threadId],
    unreadSideThreads: [],
  };
}

function makeMainPane(threadId, paneThread) {
  return {
    primaryMain: true,
    visible: true,
    disposed: false,
    threadId,
    windowController: { mode: "live" },
    state: {
      selectedId: threadId,
      thread: paneThread,
      creating: false,
      historyInitialized: true,
      historyError: null,
      transcriptChecking: false,
      followMessages: true,
      messageVersion: 1,
    },
    markThreadUnreadLocally({ threadId: targetId }) {
      if (targetId !== paneThread.id) return false;
      paneThread.hasUnreadTurn = true;
      return true;
    },
    markThreadReadLocally({ threadId: targetId }) {
      if (targetId !== paneThread.id) return false;
      const had = paneThread.hasUnreadTurn === true;
      paneThread.hasUnreadTurn = false;
      return had;
    },
  };
}

function registerDefaultActions(actionsCore, overrides = {}) {
  actionsCore.registerActions({
    ...Object.fromEntries(actionsCore.ACTION_NAMES.map(name => [name, asyncNoop])),
    renderSidebar: noop,
    closeComposerMenus: noop,
    receiveSharedSettings: noop,
    requireAuthentication: noop,
    ...overrides,
  });
}

function seedConnectedSession(stateCore, sidebar, deviceId, extra = {}) {
  stateCore.setConnected(true);
  stateCore.setTransportConnected(true);
  stateCore.setNativeConnectionVersion(1);
  stateCore.setSession({
    device: { id: deviceId, createdAtMs: 1 },
    readOnly: false,
    serviceConnected: true,
    capabilities: { claudeSessions: true, antigravitySessions: true },
    ...extra,
  });
  stateCore.setSidebar(sidebar);
}

async function createSidebarActionEnv({
  threadId,
  deviceId,
  rowExtra = {},
  paneExtra = {},
  enabledInstances = ["codex:local"],
  mutate = async (_action, payload) => ({ ok: true, threadId: payload?.threadId, changed: true }),
  onRender = noop,
  captureNotices = false,
}) {
  const sidebar = makeSidebarData(threadId, rowExtra);
  const paneThread = { id: threadId, hasUnreadTurn: false, ...paneExtra };
  const mainPane = makeMainPane(threadId, paneThread);
  const notices = [];
  const mocks = {};
  addDualMock(mocks, "core/pane-registry", {
    dispatchToSubscribedPanes: noop,
    getConversationPanesForThread: () => [],
    getMainConversationPane: () => mainPane,
    getMainPaneRef: () => null,
    getSubscribedConversationPanes: () => [],
    readMainSessionState: () => mainPane.state,
  });
  addDualMock(mocks, "session/instances", {
    enabledInstanceIds: () => enabledInstances,
  });
  addDualMock(mocks, "sidebar/deletion-state", {
    threadDeleted: () => false,
    threadDeletionLocked: () => false,
    filterDeletedSidebar: s => s,
  });
  addDualMock(mocks, "ui/host-hooks", {
    MODEL_MENU_MIN_WIDTH: 250,
    MODEL_MENU_MAX_WIDTH: 350,
    $: () => null,
    isElvesClient: () => false,
    registerProtocolUiHooks: noop,
    notice: captureNotices ? (msg, err) => notices.push({ msg, err }) : noop,
    syncNoticeOwner: noop,
    confirmAction: async () => true,
  });
  const loader = createProtocolLoader(mocks, {
    document: { hidden: false, createElement: tag => ({ tagName: tag, className: "", innerHTML: "", dataset: {}, setAttribute: noop, append: noop }) },
  });
  const [stateCore, actionsCore, capabilitiesMod, listState, actionsMod] = await Promise.all([
    loader.importModule("core/state.ts"),
    loader.importModule("core/actions.ts"),
    loader.importModule("session/capabilities.ts"),
    loader.importModule("sidebar/list-state.ts"),
    loader.importModule("sidebar/actions.ts"),
  ]);
  seedConnectedSession(stateCore, sidebar, deviceId);
  registerDefaultActions(actionsCore, { mutate, renderSidebar: onRender });
  const scope = capabilitiesMod.privateInputScope(stateCore.session);
  return { loader, sidebar, paneThread, mainPane, notices, scope, stateCore, capabilitiesMod, listState, actionsMod };
}

async function createEventsEnv({ threadId, deviceId, paneExtra = {}, onDispatch = null }) {
  const sidebar = makeSidebarData(threadId);
  const paneThread = { id: threadId, hasUnreadTurn: false, ...paneExtra };
  const mainPane = makeMainPane(threadId, paneThread);
  const mocks = {};
  mocks[path.join(HARNESS_ROOT, "channels.js")] = { handleRemoteChannelEvent: () => false };
  mocks[path.join(HARNESS_ROOT, "diagnostics.js")] = { receiveDiagnosticRequest: noop, recordDiagnostic: noop };
  addDualMock(mocks, "ui/host-hooks", {
    MODEL_MENU_MIN_WIDTH: 250,
    MODEL_MENU_MAX_WIDTH: 350,
    $: () => null,
    isElvesClient: () => false,
    registerProtocolUiHooks: noop,
    notice: noop,
    syncNoticeOwner: noop,
    confirmAction: async () => true,
  });
  addDualMock(mocks, "core/pane-registry", {
    getConversationPanesForThread: () => [],
    getMainConversationPane: () => mainPane,
    getMainPaneRef: () => null,
    readMainSessionState: () => mainPane.state,
    getSubscribedConversationPanes: () => [],
    dispatchToSubscribedPanes: onDispatch || noop,
  });
  addDualMock(mocks, "core/stores", {
    readCache: { invalidate: noop, delete: asyncNoop },
    transcriptCache: { invalidate: noop, delete: asyncNoop },
  });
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
  addSharedEventSyncAndHistoryMocks(addDualMock, mocks, { noop, asyncNoop });

  const loader = createProtocolLoader(mocks, { document: { hidden: false } });
  const [stateCore, actionsCore, capabilitiesMod, listState, eventsMod] = await Promise.all([
    loader.importModule("core/state.ts"),
    loader.importModule("core/actions.ts"),
    loader.importModule("session/capabilities.ts"),
    loader.importModule("sidebar/list-state.ts"),
    loader.importModule("conversation/events.ts"),
  ]);
  seedConnectedSession(stateCore, sidebar, deviceId);
  registerDefaultActions(actionsCore);
  const scope = capabilitiesMod.privateInputScope(stateCore.session);
  return { loader, sidebar, paneThread, mainPane, scope, listState, eventsMod };
}

test("threadMenuOptions 按固定顺序渲染对称“标记为未读 / 标记为已读”，并在执行中/等待态隐藏、删除中禁用", async () => {
  const loader = createProtocolLoader({}, { document: { hidden: false } });
  try {
    const { threadMenuOptions } = await loader.importModule("sidebar/list.ts");
    const item = { id: "thread-1", nativeId: "thread-1", backend: "codex", instanceId: "codex:local", cwd: "E:/repo" };
    const baseCallbacks = { rename: noop, togglePinned: noop, openWindow: noop, deleteThread: noop };

    // 1) 已读会话显示“标记为未读”在置顶正下方。
    const unreadMenu = threadMenuOptions(item, {
      ...baseCallbacks,
      independentWindow: true,
      unreadToggle: { unread: false, disabled: false, action: noop },
    });
    assert.deepEqual(
      unreadMenu.map(opt => opt.label),
      ["重命名", "置顶", "标记为未读", "独立窗口打开", "复制", "删除会话"],
    );
    assert.equal(unreadMenu[2].value, "markUnread");
    assert.equal(unreadMenu[2].icon, "markUnread");
    assert.equal(unreadMenu[2].disabled, false);

    // 2) 未读会话切换为对称“标记为已读”。
    const readMenu = threadMenuOptions(item, {
      ...baseCallbacks,
      unreadToggle: { unread: true, disabled: false, action: noop },
    });
    assert.deepEqual(
      readMenu.map(opt => opt.label),
      ["重命名", "置顶", "标记为已读", "复制", "删除会话"],
    );
    assert.equal(readMenu[2].value, "markRead");
    assert.equal(readMenu[2].icon, "markRead");

    // 3) 执行中/等待审批或回复态（unreadToggle=null）不显示该项且不留禁用占位。
    const hiddenMenu = threadMenuOptions(item, { ...baseCallbacks, unreadToggle: null });
    assert.equal(
      hiddenMenu.some(opt => opt.value === "markUnread" || opt.value === "markRead"),
      false,
    );

    // 4) 删除中或请求在途置灰禁用。
    const deletingMenu = threadMenuOptions(item, {
      ...baseCallbacks,
      deletion: { state: "submitting" },
      unreadToggle: { unread: false, disabled: false, action: noop },
    });
    assert.equal(deletingMenu[2].disabled, true);
    const pendingMenu = threadMenuOptions(item, {
      ...baseCallbacks,
      unreadToggle: { unread: false, disabled: true, action: noop },
    });
    assert.equal(pendingMenu[2].disabled, true);
  } finally {
    loader.dispose();
  }
});

test("list-state 本地标未读同步优先事项、移出可清除名单、角标 +1，且新轮次开始自动清未读", async () => {
  const sidebar = makeSidebarData("thread-u1");
  const mocks = {};
  addDualMock(mocks, "session/instances", { enabledInstanceIds: () => ["codex:local"] });
  const loader = createProtocolLoader(mocks, { document: { hidden: false } });
  try {
    const [stateCore, listState] = await Promise.all([loader.importModule("core/state.ts"), loader.importModule("sidebar/list-state.ts")]);
    stateCore.setSession({ device: { id: "dev-1" } });
    stateCore.setSidebar(sidebar);

    assert.equal(listState.clientUnreadThreadCount(sidebar), 0);
    const changed = listState.markSidebarThreadUnreadLocally("thread-u1", sidebar);
    assert.equal(changed, true);
    assert.equal(sidebar.recent[0].hasUnreadTurn, true);
    assert.equal(sidebar.recent[0].priority.attentionState, "unread");
    assert.equal(sidebar.projects[0].threads[0].hasUnreadTurn, true);
    assert.deepEqual(sidebar.recentPriorityIds, ["thread-u1"], "手动标未读应自动加入优先事项队头");
    assert.deepEqual(sidebar.recentPriorityClearableIds, [], "未读主会话必须立即从可清除名单移出");
    assert.equal(listState.clientUnreadThreadCount(sidebar), 1, "标未读后任务栏未读角标必须 +1");

    // 执行异常态标未读保留红三角优先级不覆盖。
    sidebar.recent[0].priority.attentionState = "error";
    sidebar.recent[0].hasUnreadTurn = false;
    listState.markSidebarThreadUnreadLocally("thread-u1", sidebar);
    assert.equal(sidebar.recent[0].hasUnreadTurn, true);
    assert.equal(sidebar.recent[0].priority.attentionState, "error");

    // 新轮次开始自动清除未读蓝点。
    const started = listState.applySidebarThreadStarted("thread-u1", { id: "turn-2", status: { type: "active" } });
    assert.equal(started, true);
    assert.equal(sidebar.recent[0].hasUnreadTurn, false);
    assert.equal(listState.clientUnreadThreadCount(sidebar), 0);
  } finally {
    loader.dispose();
  }
});

test("当前打开会话标未读后登记防反冲保护，失败自动回滚，后台会话标已读登记 5 秒抑制并支持跨授权隔离与清理", async () => {
  const mutations = [];
  let renderCount = 0;
  let failNextMarkUnread = false;
  const env = await createSidebarActionEnv({
    threadId: "thread-active-view",
    deviceId: "dev-a",
    captureNotices: true,
    onRender: () => {
      renderCount += 1;
    },
    mutate: async (action, payload) => {
      mutations.push({ action, payload });
      if (action === "markUnread" && failNextMarkUnread) {
        failNextMarkUnread = false;
        throw new Error("执行中或等待处理的会话暂不支持标记为未读");
      }
      return { ok: true, threadId: payload.threadId, changed: true };
    },
  });
  const { loader, sidebar, paneThread, notices, scope, capabilitiesMod, listState, actionsMod } = env;
  try {
    const scopeB = capabilitiesMod.privateInputScope({ device: { id: "dev-b", createdAtMs: 2 } });

    // 1) 右键标未读失败时：自动回滚提前登记的 hold，不伪造蓝点并提示错误。
    failNextMarkUnread = true;
    await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: true });
    assert.equal(listState.isManualUnreadHeld("thread-active-view", scope), false, "请求失败必须回滚手动未读保护");
    assert.equal(sidebar.recent[0].hasUnreadTurn, false);
    assert.match(notices.at(-1).msg, /执行中或等待处理的会话/);

    // 2) 右键标未读成功：留在当前会话、显示蓝点、加入优先事项并登记 hold。
    mutations.length = 0;
    await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: true });
    assert.deepEqual(mutations, [{ action: "markUnread", payload: { threadId: "thread-active-view" } }]);
    assert.equal(listState.isManualUnreadHeld("thread-active-view", scope), true);
    assert.equal(sidebar.recent[0].hasUnreadTurn, true);
    assert.equal(paneThread.hasUnreadTurn, true);
    assert.ok(renderCount > 0);

    // 3) 非当前打开的未读会话右键点“标记为已读”：无需切换会话即可直接提交 markRead 并消除蓝点。
    const otherRow = {
      id: "thread-other",
      title: "后台未读会话",
      backend: "claude",
      instanceId: "claude:local",
      hasUnreadTurn: true,
      status: { type: "idle" },
      priority: { status: { type: "idle" }, active: false, attentionState: "unread", eligible: true },
    };
    sidebar.recent.push(otherRow);
    sidebar.recentPriorityIds.push("thread-other");
    mutations.length = 0;
    await actionsMod.toggleSidebarThreadUnread(otherRow, { markUnread: false });
    assert.deepEqual(mutations, [{ action: "markRead", payload: { threadId: "thread-other" } }]);
    assert.equal(otherRow.hasUnreadTurn, false);
    assert.equal(listState.sidebarReadRefreshSuppressions.has("thread-other"), true);
    assert.equal(sidebar.recentPriorityClearableIds.includes("thread-other"), true, "已读空闲优先事项会话须立即解锁可移出分组");
    assert.equal(listState.sidebarDeferredReadRefreshIds.has("thread-other"), false, "已本地解锁可移出分组时不再登记 5 秒延迟补拉");

    // 4) 切换授权 / 登出清理全部手动未读保护。
    listState.holdManualUnread("thread-active-view", scope);
    assert.equal(listState.isManualUnreadHeld("thread-active-view", scopeB), false, "不同授权的保护必须互相隔离");
    listState.clearAllManualUnreadHolds();
    assert.equal(listState.isManualUnreadHeld("thread-active-view", scope), false);
    listState.cancelSidebarReadSuppression("thread-active-view");
    listState.cancelSidebarReadSuppression("thread-other");
  } finally {
    loader.dispose();
  }
});

test("跨窗口收到 remote/sidebarChanged(reason: unread / read) 同步防反冲保护、蓝点与原生 firstUnread=null 拦截", async () => {
  const { loader, sidebar, paneThread, scope, listState, eventsMod } = await createEventsEnv({
    threadId: "thread-sync-1",
    deviceId: "dev-win-a",
  });
  try {
    // 1) 另一窗口/设备对当前打开会话标未读 -> 本窗立即加 hold 且置未读蓝点。
    eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "thread-sync-1", reason: "unread" } });
    assert.equal(listState.isManualUnreadHeld("thread-sync-1", scope), true);
    assert.equal(sidebar.recent[0].hasUnreadTurn, true);
    assert.equal(paneThread.hasUnreadTurn, true);

    // 2) Codex 上游随后推送原生 readState.firstUnread=null -> 被 hold 保护，不得抹掉手动未读蓝点。
    eventsMod.receive({
      method: "thread/readState/changed",
      params: { threadId: "thread-sync-1", readState: { firstUnread: null, revision: "r2" } },
    });
    assert.equal(sidebar.recent[0].hasUnreadTurn, true, "手动未读保护期间原生 firstUnread=null 不得覆盖蓝点");

    // 3) 收到 turn/started（用户发了新消息开始新一轮）-> 解除 hold 并清未读蓝点。
    eventsMod.receive({ method: "turn/started", params: { threadId: "thread-sync-1", turn: { id: "turn-9", status: { type: "active" } } } });
    assert.equal(listState.isManualUnreadHeld("thread-sync-1", scope), false);
    assert.equal(sidebar.recent[0].hasUnreadTurn, false);

    // 4) 另一窗口标为已读广播 reason="read" -> 自动解除 hold 并 0ms 即时清除本地蓝点。
    listState.holdManualUnread("thread-sync-1", scope);
    sidebar.recent[0].hasUnreadTurn = true;
    paneThread.hasUnreadTurn = true;
    eventsMod.receive({ method: "remote/sidebarChanged", params: { threadId: "thread-sync-1", reason: "read" } });
    assert.equal(listState.isManualUnreadHeld("thread-sync-1", scope), false);
    assert.equal(sidebar.recent[0].hasUnreadTurn, false, "跨窗口收到 reason=read 必须即时清侧栏蓝点");
    assert.equal(paneThread.hasUnreadTurn, false, "跨窗口收到 reason=read 必须即时清主面板未读");
  } finally {
    loader.dispose();
  }
});

test("定向审查回归（P0-1 / P1-5 / P2-1）：外部占用主会话放行标未读/已读、穿透占用隐藏执行/等待态、并按目标后端拦截离线点击", async () => {
  const mutations = [];
  const { loader, sidebar, stateCore, capabilitiesMod, listState, actionsMod } = await createSidebarActionEnv({
    threadId: "thread-occ-1",
    deviceId: "dev-occ",
    rowExtra: { externalWriter: true, readOnly: true },
    paneExtra: { readOnly: true, externalWriter: true, viewKind: "main" },
    enabledInstances: ["codex:local", "claude:local"],
    mutate: async (action, payload) => {
      mutations.push({ action, payload });
      return { ok: true, threadId: payload.threadId, changed: true };
    },
  });
  try {
    // P0-1：外部占用导致 readOnly=true 的当前主会话允许 markUnread 与 markRead，但仍禁止其他写操作。
    assert.equal(capabilitiesMod.threadActionReadOnly("markUnread", "thread-occ-1"), false);
    assert.equal(capabilitiesMod.threadActionReadOnly("markRead", "thread-occ-1"), false);
    assert.equal(capabilitiesMod.threadActionReadOnly("send", "thread-occ-1"), true);

    // P1-5：穿透 externalWriter 后能识别底层 active / waiting，用于隐藏菜单项。
    const occupiedWaiting = { ...sidebar.recent[0], externalWriter: true, priority: { active: false, attentionState: "waiting" } };
    assert.equal(listState.sidebarAttentionState(occupiedWaiting), "occupied");
    assert.equal(listState.sidebarAttentionState({ ...occupiedWaiting, externalWriter: false }), "waiting");

    // P2-1：Codex 离线但 Claude 在线时，点 Codex 会话被 backendConnected(item) 精准拦住，不得发请求。
    seedConnectedSession(stateCore, sidebar, "dev-occ", {
      serviceConnected: false,
      capabilities: { claudeSessions: true, antigravitySessions: false },
    });
    await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: true });
    assert.deepEqual(mutations, [], "目标后端（Codex）离线时不得因其他后端在线而误发 markUnread");
  } finally {
    loader.dispose();
  }
});

test("定向审查回归（P0-2 / P1-4 / P1-6）：作废慢 loadSidebar、右键标已读失败不拆 hold 及发消息统一清未读", async () => {
  let failRead = false;
  let aborted = false;
  const { loader, sidebar, paneThread, mainPane, scope, listState, actionsMod } = await createSidebarActionEnv({
    threadId: "thread-race-1",
    deviceId: "dev-race",
    paneExtra: { hasUnreadTurn: true },
    mutate: async action => {
      if (action === "markRead" && failRead) throw new Error("网络临时中断");
      return { ok: true, threadId: "thread-race-1", changed: true };
    },
  });
  try {
    // P0-2：本地标未读递增 sidebarVersion 并中止在途旧 sidebarRequest。
    const prevVersion = listState.sidebarVersion;
    listState.setSidebarRequest({ controller: { abort: () => (aborted = true) } });
    listState.markSidebarThreadUnreadLocally("thread-race-1", sidebar);
    assert.equal(aborted, true, "标未读必须中止更早发起的在途侧栏请求");
    assert.ok(listState.sidebarVersion > prevVersion, "标未读必须递增 sidebarVersion 淘汰旧快照");

    // P1-4：右键标已读失败时不得提前拆除 manualUnreadHold。
    await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: true });
    assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), true);
    failRead = true;
    await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: false });
    assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), true, "右键标已读失败不得拆除原保护");

    // P1-6：clearThreadUnreadAfterSend 统一解除 hold 并清本地蓝点与面板未读。
    const cleared = listState.clearThreadUnreadAfterSend("thread-race-1", { scope, pane: mainPane });
    assert.equal(cleared, true);
    assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), false);
    assert.equal(sidebar.recent[0].hasUnreadTurn, false);
    assert.equal(paneThread.hasUnreadTurn, false);
    listState.cancelSidebarReadSuppression("thread-race-1");
  } finally {
    loader.dispose();
  }
});

test("定向审查回归（P1-2）：Codex 原生 firstUnread=null 在 hold 期间不得流入 dispatchToSubscribedPanes 覆写主面板未读", async () => {
  const dispatchedEvents = [];
  const { loader, scope, listState, eventsMod } = await createEventsEnv({
    threadId: "thread-pane-hold",
    deviceId: "dev-hold",
    paneExtra: { hasUnreadTurn: true },
    onDispatch: (id, payload) => dispatchedEvents.push({ id, payload }),
  });
  try {
    listState.holdManualUnread("thread-pane-hold", scope);
    eventsMod.receive({
      method: "thread/readState/changed",
      params: { threadId: "thread-pane-hold", readState: { firstUnread: null, revision: "r9" } },
    });
    assert.equal(dispatchedEvents.length, 0, "hold 期间原生 firstUnread=null 不得派发给订阅面板覆写 state.thread.hasUnreadTurn");
  } finally {
    loader.dispose();
  }
});

test("runWithSidebarReadSuppression 与 createDeferredSidebarReload 表驱动：scope 守卫、错误传播与 5 秒后台补拉", async () => {
  const scheduledTimers = [];
  const reloadCalls = [];
  const sidebarValue = {
    recentPriorityIds: ["t-1"],
    recentPriorityClearableIds: [],
  };
  const mocks = {};
  mocks[path.join(HARNESS_ROOT, "background-tasks.js")] = { normalizeBackgroundTasks: () => [] };
  addDualMock(mocks, "session/capabilities", { antigravityThreadId: () => false, claudeThreadId: () => false });
  addDualMock(mocks, "core/state", { getSidebar: () => sidebarValue });
  const loader = createProtocolLoader(mocks, {
    document: { hidden: false },
    setTimeout: fn => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
    clearTimeout: noop,
  });
  try {
    const listState = await loader.importModule("sidebar/list-state.ts");
    const cases = [
      {
        name: "成功且仍在原 scope：执行 onApplied 并在 5 秒到期后以 background fresh 补拉",
        sameScope: true,
        shouldFail: false,
        withOnError: false,
        expectReturn: true,
        expectApplied: true,
        expectSuppressed: true,
        expectDeferredReloads: [[null, { fresh: true, resourcePriority: "background" }]],
      },
      {
        name: "成功但 scope 已切换：跳过 onApplied",
        sameScope: false,
        shouldFail: false,
        withOnError: false,
        expectReturn: false,
        expectApplied: false,
        expectSuppressed: true,
        expectDeferredReloads: [],
      },
      {
        name: "失败且提供 onError：取消抑制并吞错回调",
        sameScope: true,
        shouldFail: true,
        withOnError: true,
        expectReturn: false,
        expectApplied: false,
        expectSuppressed: false,
        expectDeferredReloads: [],
      },
      {
        name: "失败且未提供 onError：取消抑制并原样重抛",
        sameScope: true,
        shouldFail: true,
        withOnError: false,
        expectReject: true,
        expectApplied: false,
        expectSuppressed: false,
        expectDeferredReloads: [],
      },
    ];

    for (const c of cases) {
      scheduledTimers.length = 0;
      reloadCalls.length = 0;
      listState.cancelSidebarReadSuppression("t-1");
      let appliedToken = null;
      let caughtError = null;
      const exec = () =>
        listState.runWithSidebarReadSuppression("t-1", {
          isCurrentScope: () => c.sameScope,
          loadSidebar: async (...args) => {
            reloadCalls.push(args);
          },
          run: async () => {
            if (c.shouldFail) throw new Error("markRead failed");
          },
          onApplied: token => {
            appliedToken = token;
            listState.markSidebarPriorityDeferredReadRefresh("t-1", token);
          },
          onError: c.withOnError
            ? err => {
                caughtError = err;
              }
            : null,
        });

      if (c.expectReject) {
        await assert.rejects(exec, /markRead failed/, c.name);
      } else {
        const ok = await exec();
        assert.equal(ok, c.expectReturn, c.name);
      }
      assert.equal(appliedToken !== null, c.expectApplied, c.name);
      assert.equal(Boolean(caughtError), Boolean(c.withOnError && c.shouldFail), c.name);
      assert.equal(listState.sidebarReadRefreshSuppressions.has("t-1"), c.expectSuppressed, c.name);
      if (scheduledTimers.length) scheduledTimers.at(-1)();
      assert.deepEqual(reloadCalls, c.expectDeferredReloads, c.name);
      listState.cancelSidebarReadSuppression("t-1");
    }
  } finally {
    loader.dispose();
  }
});

// LP-0325：旧用例原样对齐 temp/logic-parity/ref/scripts/manual-unread.test.mjs:294「当前打开会话标未读后拦截被动自动已读反冲，仅再次点击、右键标已读或授权清理后解除」
test("[LP-0325] conversationController.reportThreadRead 与 WorkspaceRootApp 接入 manualUnreadHold 防反冲与显式解除", async () => {
  const { readFileSync } = await import("node:fs");
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );

  const scopeA = '["dev-a",1]';
  const scopeB = '["dev-b",2]';
  let activeScope = scopeA;
  let failNextMarkRead = false;
  let holdDuringInFlightRead = null;
  const markReadCalls = [];

  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  sidebarStore.getState().setScope(scopeA);
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-a", selectedThreadId: "thread-active-view" });

  const seedUnread = threadId => {
    liveStore.getState().ingestThreadMeta(threadId, { id: threadId, hasUnreadTurn: true, status: { type: "idle" }, updatedAt: 1 });
  };
  seedUnread("thread-active-view");

  const controller = createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: "thread-active-view",
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => activeScope,
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      requestJson: async (apiPath, body) => {
        if (apiPath === "/api/action/markRead") {
          markReadCalls.push(body);
          if (holdDuringInFlightRead) {
            const fn = holdDuringInFlightRead;
            holdDuringInFlightRead = null;
            fn();
          }
          if (failNextMarkRead) {
            failNextMarkRead = false;
            throw new Error("markRead 临时失败");
          }
          return { ok: true, threadId: body.threadId };
        }
        if (apiPath === "/api/read/thread") {
          return { thread: { id: body.threadId, hasUnreadTurn: true, status: { type: "idle" } } };
        }
        if (apiPath === "/api/read/history") {
          return { data: [], order: [] };
        }
        return { ok: true };
      },
    },
  });

  // 1) 手动标未读登记 hold 后，被动 reportThreadRead 与 reloadThread 均被静默拦截，不得反冲蓝点
  sidebarStore.getState().holdManualUnread("thread-active-view", scopeA);
  const passiveRes = await controller.reportThreadRead("thread-active-view");
  assert.deepEqual(passiveRes, { reported: false, suppressed: true }, "手动标未读 hold 期间被动 reportThreadRead 必须拦截");
  assert.deepEqual(markReadCalls, [], "被 hold 拦截时不得发送 /api/action/markRead");
  assert.equal(liveStore.getState().byThreadId["thread-active-view"]?.thread?.hasUnreadTurn, true);

  await controller.reloadThread("thread-active-view");
  assert.deepEqual(markReadCalls, [], "reloadThread 触发的被动自动已读同样不得反冲手动未读");
  assert.equal(liveStore.getState().byThreadId["thread-active-view"]?.thread?.hasUnreadTurn, true);

  // 2) 主动再次点击（clearManualUnreadHold: true）：失败不拆 hold；成功后解除 hold 并清未读
  failNextMarkRead = true;
  const failedClear = await controller.reportThreadRead("thread-active-view", { clearManualUnreadHold: true });
  assert.equal(failedClear.reported, false);
  assert.equal(sidebarStore.getState().isManualUnreadHeld("thread-active-view", scopeA), true, "显式已读失败不得提前拆除 hold");
  assert.equal(liveStore.getState().byThreadId["thread-active-view"]?.thread?.hasUnreadTurn, true);

  markReadCalls.length = 0;
  const cleared = await controller.reportThreadRead("thread-active-view", { clearManualUnreadHold: true });
  assert.deepEqual(cleared, { reported: true, suppressed: false });
  assert.deepEqual(markReadCalls, [{ threadId: "thread-active-view" }]);
  assert.equal(sidebarStore.getState().isManualUnreadHeld("thread-active-view", scopeA), false, "显式再次点击 markRead 成功后必须解除 hold");
  assert.equal(liveStore.getState().byThreadId["thread-active-view"]?.thread?.hasUnreadTurn, false);

  // 3) 在途自动已读返回期间用户手动标了未读：放弃迟到的已读收尾，不得反冲抹掉蓝点
  seedUnread("thread-active-view");
  holdDuringInFlightRead = () => {
    sidebarStore.getState().holdManualUnread("thread-active-view", scopeA);
  };
  const raced = await controller.reportThreadRead("thread-active-view");
  assert.equal(raced.suppressed, true, "在途期间收到手动标未读后必须放弃已读收尾");
  assert.equal(liveStore.getState().byThreadId["thread-active-view"]?.thread?.hasUnreadTurn, true);

  // 4) 跨授权隔离：scopeB 不受 scopeA 的 hold 拦截
  activeScope = scopeB;
  const scopeBRes = await controller.reportThreadRead("thread-active-view");
  assert.equal(scopeBRes.reported, true, "不同授权作用域不得被旧作用域 hold 阻塞");

  // 5) 切离当前会话（selectAndLoadThread 到另一会话）自动解除原会话 hold
  activeScope = scopeA;
  sidebarStore.getState().holdManualUnread("thread-active-view", scopeA);
  seedUnread("thread-other");
  await controller.selectAndLoadThread("thread-other");
  assert.equal(sidebarStore.getState().isManualUnreadHeld("thread-active-view", scopeA), false, "切离当前会话必须解除原会话 manualUnreadHold");

  // 6) 侧边面板不拦截于主面板 manualUnreadHold
  sidebarStore.getState().holdManualUnread("thread-side-1", scopeA);
  seedUnread("thread-side-1");
  const sideController = createConversationController({
    paneId: "side-pane",
    paneKind: "side",
    initialThreadId: "thread-side-1",
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => scopeA,
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      requestJson: async () => ({ ok: true }),
    },
  });
  const sideRes = await sideController.reportThreadRead("thread-side-1");
  assert.equal(sideRes.reported, true, "侧边面板自动已读不受主面板 manualUnreadHold 拦截");

  // 7) 宿主 WorkspaceRootApp 再次点击当前打开会话时显式传 clearManualUnreadHold: true
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /clearManualUnreadHold\s*:\s*true/, "LP-0325：WorkspaceRootApp 再次点击当前打开会话必须显式解除 manualUnreadHold");
});

// LP-0048：旧用例原样对齐 temp/logic-parity/ref/scripts/manual-unread.test.mjs:441
// 「定向审查回归（P0-2 / P1-1 / P1-3 / P1-4 / P1-6）：作废慢 loadSidebar、拦截迟到 markRead 反冲、失败不拆 hold 及发消息统一清未读」
test("[LP-0048] 定向审查回归（P0-2 / P1-1 / P1-3 / P1-4 / P1-6）：作废慢 loadSidebar、拦截迟到 markRead 反冲、失败不拆 hold 及发消息统一清未读", async () => {
  const { readFileSync } = await import("node:fs");
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );

  const threadId = "thread-race-1";
  const scope = '["dev-race",1]';
  const sidebarStore = createSidebarStore();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  sidebarStore.getState().setScope(scope);

  const makeRow = (hasUnreadTurn = false) => ({
    id: threadId,
    title: "竞态会话",
    backend: "codex",
    hasUnreadTurn,
    priority: { attentionState: hasUnreadTurn ? "unread" : "idle", active: false },
  });

  useSessionStore.setState({
    connected: true,
    transportConnected: true,
    readOnly: false,
    deviceId: "dev-race",
    selectedThreadId: threadId,
    sidebar: { threads: [makeRow(false)], pinned: [], projects: [] },
  });
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, hasUnreadTurn: true, status: { type: "idle" }, updatedAt: 1 });

  let resolveSlowSidebar;
  let slowSidebarSignal = null;
  let resolveSlowRead;
  let failSidebarMarkRead = false;
  let failConvMarkRead = false;

  const sidebarCtrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    isDocumentHidden: () => false,
    isPageLeaving: () => false,
    transport: {
      getDeviceId: () => "dev-race",
      getScope: () => scope,
      getReadOnly: () => false,
      getConnected: () => true,
      request: async (apiPath, init = {}) => {
        if (apiPath === "/api/read/sidebar") {
          slowSidebarSignal = init.signal ?? null;
          return new Promise(resolve => {
            resolveSlowSidebar = () =>
              resolve({
                recent: [makeRow(false)],
                pinnedThreads: [],
                projects: [],
                recentPriorityIds: [],
                recentPriorityClearableIds: [threadId],
              });
          });
        }
        return { ok: true };
      },
      action: async action => {
        if (action === "markRead" && failSidebarMarkRead) throw new Error("网络临时中断");
        return { ok: true, threadId, changed: true };
      },
    },
  });

  const convCtrl = createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    sessionStore: useSessionStore,
    transport: {
      getAuthScope: () => scope,
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      requestJson: async apiPath => {
        if (apiPath === "/api/action/markRead") {
          if (failConvMarkRead) throw new Error("网络临时中断");
          return new Promise(resolve => {
            resolveSlowRead = () => resolve({ ok: true, threadId });
          });
        }
        return { ok: true };
      },
    },
  });

  const composerCtrl = createComposerController({
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    recoveryStore: null,
    transport: {
      getAuthScope: () => scope,
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      requestJson: async (apiPath, body) => {
        if (apiPath === "/api/action/send") {
          return {
            ok: true,
            state: "completed",
            result: { threadId: body.threadId, turnId: "turn-sent-1", messageId: "msg-sent-1", deliveryState: "accepted" },
          };
        }
        return { ok: true };
      },
    },
  });

  try {
    // P0-2：存在在途慢 loadSidebar 时标未读必须中止旧请求并递增 loadVersion 淘汰旧快照，且本地蓝点即时生效
    const slowLoadPromise = sidebarCtrl.loadSidebar({ cursor: null, fresh: true });
    assert.ok(slowSidebarSignal, "慢 loadSidebar 应传递 AbortSignal");
    const markOk = await sidebarCtrl.toggleThreadUnread(threadId, true);
    assert.equal(markOk, true);
    assert.equal(slowSidebarSignal.aborted, true, "标未读必须中止更早发起的在途侧栏请求");
    assert.equal(
      useSessionStore.getState().sidebar?.threads?.find(item => item.id === threadId)?.hasUnreadTurn,
      true,
      "标未读后本地侧栏必须立即更新 hasUnreadTurn=true",
    );
    // 即使慢响应无视 abort 仍返回旧快照（hasUnreadTurn=false），也不得覆写刚标好的未读蓝点
    resolveSlowSidebar();
    await slowLoadPromise;
    assert.equal(
      useSessionStore.getState().sidebar?.threads?.find(item => item.id === threadId)?.hasUnreadTurn,
      true,
      "标未读递增 loadVersion 后旧慢快照不得覆盖未读蓝点",
    );

    // P1-3：在途自动 markRead 飞行期间用户点“标记为未读”，迟到回执不得抹掉刚标好的蓝点
    sidebarStore.getState().clearManualUnreadHold(threadId, scope);
    const inFlightRead = convCtrl.reportThreadRead(threadId, { opened: true });
    await sidebarCtrl.toggleThreadUnread(threadId, true);
    resolveSlowRead();
    await inFlightRead;
    assert.equal(sidebarStore.getState().isManualUnreadHeld(threadId, scope), true);
    assert.equal(
      useSessionStore.getState().sidebar?.threads?.find(item => item.id === threadId)?.hasUnreadTurn,
      true,
      "迟到的旧 markRead 回执不得反冲新标未读",
    );
    assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, true);

    // P1-4：右键标已读与显式再点失败时均不得提前拆除 manualUnreadHold
    failSidebarMarkRead = true;
    const rightClickFailed = await sidebarCtrl.toggleThreadUnread(threadId, false);
    assert.equal(rightClickFailed, false);
    assert.equal(sidebarStore.getState().isManualUnreadHeld(threadId, scope), true, "右键标已读失败不得拆除原保护");
    failConvMarkRead = true;
    const explicitReadFailed = await convCtrl.reportThreadRead(threadId, { opened: true, clearManualUnreadHold: true });
    assert.equal(explicitReadFailed.reported, false);
    assert.equal(sidebarStore.getState().isManualUnreadHeld(threadId, scope), true, "显式再点失败不得拆除原保护");

    // P1-6：发消息确认后 composerController 统一解除 hold 并清本地侧栏蓝点与面板未读（不依赖外部额外注入 onClearThreadUnread）
    const sendOutcome = await composerCtrl.submitMessage({
      creating: false,
      threadId,
      backend: "codex",
      draft: { text: "继续处理", attachments: [], quotes: [] },
    });
    assert.equal(sendOutcome.status, "completed");
    assert.equal(sidebarStore.getState().isManualUnreadHeld(threadId, scope), false, "发消息确认后必须解除 manualUnreadHold");
    assert.equal(useSessionStore.getState().sidebar?.threads?.find(item => item.id === threadId)?.hasUnreadTurn, false, "发消息确认后必须清除本地侧栏未读蓝点");
    assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, false, "发消息确认后必须清除正文面板未读标记");

    // P1-1：markUnread / markRead 与 chatMore 共用 r=9 精准气泡弧
    const iconSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Icon.tsx"), "utf8");
    assert.match(iconSrc, /M12 3a9 9 0 0 0-7\.8 13\.5L3 21l4\.5-1\.2A9 9 0 0 0 21 12/, "markUnread 必须保留 r=9 气泡弧");
    assert.match(iconSrc, /M12 3a9 9 0 0 0-7\.8 13\.5L3 21l4\.5-1\.2A9 9 0 1 0 12 3Z/, "markRead 必须保留 r=9 完整气泡弧");
  } finally {
    sidebarCtrl.dispose();
    convCtrl.dispose();
    composerCtrl.dispose();
  }
});

// LP-0553：旧用例对齐 temp/logic-parity/ref/scripts/windowed-transcript.test.mjs:2711,3423
// 及 temp/logic-parity/ref/assets/harness/features/conversation/conversation-pane.js:1386-1528、C1b-0053
test("[LP-0553] 工具输出多 blob/侧边补水去重、DETACHED/LIVE_TAIL 版本面隔离、重挂载回填与粘贴折叠 isStillCurrent", async () => {
  const { createServer } = await import("vite");
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createConversationController, lookupActivePendingHydration } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/runtime/conversationController.ts",
  );
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const viteServer = await createServer({
    configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { createLocalPasteCoordinator } = await viteServer.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");
    const { CommandShellBlock } = await viteServer.ssrLoadModule("/src/workspace/conversation/ToolOutputViews.tsx");
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");

    // 1) 主/侧边面板 isSidePanel 透传 + 纯 blobs 批量补水 + 重叠 blobId 单飞去重 + 切会话失败静默 stale
    {
      const threadId = "thread-hyd-batch";
      const liveStore = createThreadLiveStore();
      const receiptStore = createReceiptStore();
      const sidebarStore = createSidebarStore();
      const hydrateReqs = [];
      const blobGates = new Map();

      const makeGate = key => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        blobGates.set(key, { resolve, reject });
        return promise;
      };

      liveStore.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: [
          {
            id: "turn-batch-1",
            status: "completed",
            items: [
              {
                id: "fc-batch-1",
                type: "fileChange",
                status: "completed",
                changes: [
                  { path: "a.ts", diff: { deferred: true, blobId: "blob-a", byteLen: 5000, preview: "a..." } },
                  { path: "b.ts", diff: { deferred: true, blobId: "blob-b", byteLen: 6000, preview: "b..." } },
                ],
              },
              {
                id: "cmd-defer-out",
                type: "commandExecution",
                status: "completed",
                command: "cat log",
                deferredOutput: { deferred: true, blobId: "blob-c", byteLen: 9000, preview: "c..." },
              },
            ],
          },
        ],
        updatedAt: 1,
      });

      const sideCtrl = createConversationController({
        paneId: "side-pane",
        paneKind: "side",
        initialThreadId: threadId,
        threadLiveStore: liveStore,
        receiptStore,
        sidebarStore,
        sessionStore: useSessionStore,
        transport: {
          getAuthScope: () => "scope-hyd",
          getAuthEpoch: () => receiptStore.getState().authEpoch,
          isReadOnly: () => false,
          requestJson: async (apiPath, body, opts) => {
            if (apiPath === "/api/read/hydrateOutput") {
              hydrateReqs.push({ body, isSidePanel: opts?.isSidePanel });
              return makeGate(body.blobId);
            }
            return { ok: true };
          },
        },
      });

      // 并发发起仅含 blob-a 与重叠多 blobs [blob-a, blob-c]（不传顶层 blobId）：
      // blob-a 必须经单 blob 级去重只发 1 次请求，且纯 blobs 批量补水正确按 fieldName 写回 changes[0].diff 与 deferredOutput
      const singleP = sideCtrl.hydrateToolOutput(threadId, {
        blobId: "blob-a",
        turnId: "turn-batch-1",
        itemId: "fc-batch-1",
        fieldName: "changes[0].diff",
      });
      const overlapP = sideCtrl.hydrateToolOutput(threadId, {
        blobs: [
          { blobId: "blob-a", fieldName: "changes[0].diff" },
          { blobId: "blob-c", fieldName: "deferredOutput" },
        ],
        turnId: "turn-batch-1",
        itemId: "cmd-defer-out",
      });

      assert.equal(hydrateReqs.filter(r => r.body.blobId === "blob-a").length, 1, "重叠的 (threadId, blob-a) 并发补水必须按单 blob 去重只发 1 次请求");
      assert.equal(
        hydrateReqs.every(r => r.isSidePanel === true),
        true,
        "侧边面板补水必须透传 isSidePanel: true",
      );
      assert.ok(sideCtrl.getPendingHydration(threadId, ["blob-a"]), "在途期间 getPendingHydration 必须命中 blob-a");
      assert.ok(lookupActivePendingHydration(["blob-b"]), "在途期间全局注册表必须命中 blob-b 供虚拟重挂载回填 loading");

      blobGates.get("blob-a").resolve({ ok: true, content: "DIFF_A_FULL" });
      blobGates.get("blob-b").resolve({ ok: true, content: "DIFF_B_FULL" });
      blobGates.get("blob-c").resolve({ ok: true, content: "CMD_C_FULL" });
      const [resSingle, resOverlap] = await Promise.all([singleP, overlapP]);
      assert.equal(resSingle.hydrated, true);
      assert.equal(resOverlap.hydrated, true);
      const updatedFc = liveStore.getState().byThreadId[threadId].turns[0].items[0];
      assert.equal(updatedFc.changes[0].diff, "DIFF_A_FULL");
      assert.equal(updatedFc.changes[1].diff, "DIFF_B_FULL");
      const updatedCmd = liveStore.getState().byThreadId[threadId].turns[0].items[1];
      assert.equal(updatedCmd.aggregatedOutput, "CMD_C_FULL", "commandExecution 的 deferredOutput 补水后应写入 aggregatedOutput");
      assert.equal(updatedCmd.deferredOutput, undefined, "commandExecution 的 deferredOutput 补水后应删除旧存根键");

      // 补水失败但期间侧边面板已关闭/失效（stale）：静默返回 { hydrated: false, stale: true } 不抛错
      const staleFailP = sideCtrl.hydrateToolOutput(threadId, {
        blobs: [{ blobId: "blob-stale-fail", fieldName: "output" }],
        turnId: "turn-batch-1",
        itemId: "cmd-defer-out",
      });
      sideCtrl.dispose();
      blobGates.get("blob-stale-fail").reject(new Error("网络断开"));
      const staleRes = await staleFailP;
      assert.deepEqual(staleRes, { hydrated: false, stale: true }, "失败时若面板已关闭/过期必须静默返回 stale 而非抛错");
    }

    // 2) R4 P1-1：DETACHED 期间补水绝不推进 touchRevision / touchedTurns / touchedItems，returnToLiveTail 零蒸发；LIVE_TAIL 正常推进
    {
      const threadId = "codex-thread-r4-p1-1";
      const liveStore = createThreadLiveStore();
      const receiptStore = createReceiptStore();
      const sidebarStore = createSidebarStore();
      const makeDeferredTurn198 = () => ({
        id: "t-198",
        turnSeq: 198,
        status: "completed",
        items: [
          { id: "u-198", type: "userMessage", status: "completed", text: "运行构建检查" },
          {
            id: "cmd-198",
            type: "commandExecution",
            status: "completed",
            command: "npm run check",
            aggregatedOutput: { deferred: true, blob_id: "blob-198", byte_len: 8192, preview: "构建日志前段..." },
          },
        ],
      });
      const makeSimple = (id, seq) => ({
        id,
        turnSeq: seq,
        status: "completed",
        items: [{ id: `u-${seq}`, type: "userMessage", status: "completed", text: `turn ${seq}` }],
      });

      const mainReqs = [];
      const mainCtrl = createConversationController({
        paneId: "main-pane",
        paneKind: "main",
        initialThreadId: threadId,
        threadLiveStore: liveStore,
        receiptStore,
        sidebarStore,
        sessionStore: useSessionStore,
        transport: {
          getAuthScope: () => "scope-r4",
          getAuthEpoch: () => receiptStore.getState().authEpoch,
          isReadOnly: () => false,
          requestJson: async (apiPath, body, opts) => {
            if (apiPath === "/api/read/hydrateOutput") {
              mainReqs.push({ body, isSidePanel: opts?.isSidePanel });
              return { ok: true, content: "DETACHED_FULL_OUTPUT" };
            }
            if (apiPath === "/api/read/turnsAround") {
              return {
                anchorTurnId: "t-190",
                anchorTurnSeq: 190,
                hasOlder: true,
                hasNewer: false,
                totalTurns: 200,
                turns: [makeSimple("t-190", 190), makeDeferredTurn198()],
              };
            }
            if (apiPath === "/api/read/history") {
              return {
                data: [makeSimple("t-199", 199), makeDeferredTurn198(), makeSimple("t-197", 197)],
                nextCursor: "opaque-before-197",
              };
            }
            return { ok: true };
          },
        },
      });

      liveStore.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: [makeSimple("t-197", 197), makeDeferredTurn198(), makeSimple("t-199", 199)],
        olderCursor: "opaque-before-197",
        hasOlder: true,
        hasNewer: false,
        updatedAt: 1,
      });

      // 进入 DETACHED 模式
      const jumpRes = await mainCtrl.jumpToTurn(threadId, { turnId: "t-190" });
      assert.equal(jumpRes.ok, true);
      assert.equal(liveStore.getState().byThreadId[threadId].windowMode, "detached");

      const beforeDetached = liveStore.getState().byThreadId[threadId];
      const touchRevBefore = beforeDetached.touchRevision;
      const detHyd = await mainCtrl.hydrateToolOutput(threadId, {
        blobId: "blob-198",
        turnId: "t-198",
        itemId: "cmd-198",
        fieldName: "aggregatedOutput",
      });
      assert.equal(detHyd.hydrated, true);
      assert.equal(mainReqs[0]?.isSidePanel, false, "主面板补水必须透传 isSidePanel: false");
      const afterDetached = liveStore.getState().byThreadId[threadId];
      assert.equal(
        afterDetached.turns.find(t => t.id === "t-198")?.items.find(it => it.id === "cmd-198")?.aggregatedOutput,
        "DETACHED_FULL_OUTPUT",
        "DETACHED 补水应就地更新当前窗口视图",
      );
      assert.equal(afterDetached.touchRevision, touchRevBefore, "DETACHED 补水严禁推进 touchRevision 污染版本面");
      assert.equal(afterDetached.touchedTurnSeq.has("t-198"), false, "DETACHED 补水严禁写入 touchedTurnSeq");
      assert.equal(afterDetached.touchedItemSeq.has("t-198:cmd-198"), false, "DETACHED 补水严禁写入 touchedItemSeq");

      // 回归 LIVE_TAIL：t-198 零蒸发，随后 LIVE_TAIL 补水必须推进 touchRevision / touchedTurnSeq / touchedItemSeq
      const ret = await mainCtrl.returnToLiveTail(threadId);
      assert.equal(ret.ok, true);
      assert.equal(liveStore.getState().byThreadId[threadId].windowMode, "live_tail");
      assert.equal(
        liveStore.getState().byThreadId[threadId].turns.some(t => t.id === "t-198"),
        true,
        "returnToLiveTail 后 t-198 绝不蒸发",
      );

      const liveRevBefore = liveStore.getState().byThreadId[threadId].touchRevision;
      const liveHyd = await mainCtrl.hydrateToolOutput(threadId, {
        blobId: "blob-198",
        turnId: "t-198",
        itemId: "cmd-198",
        fieldName: "aggregatedOutput",
      });
      assert.equal(liveHyd.hydrated, true);
      const afterLive = liveStore.getState().byThreadId[threadId];
      assert.ok(afterLive.touchRevision > liveRevBefore, "LIVE_TAIL 补水必须推进 touchRevision 以防止并发历史读冲回存根");
      assert.ok((afterLive.touchedTurnSeq.get("t-198") ?? 0) > liveRevBefore, "LIVE_TAIL 补水必须标记 touchedTurnSeq");
      assert.ok((afterLive.touchedItemSeq.get("t-198:cmd-198") ?? 0) > liveRevBefore, "LIVE_TAIL 补水必须标记 touchedItemSeq");
      mainCtrl.dispose();
    }

    // 3) C1b-0053：usePromptComposerHandlers 粘贴超长文本向 foldPastedTextImpl 透传 isStillCurrent，编辑态切换/销毁时中止不写入附件
    {
      let editingQueued = false;
      let disposed = false;
      let receivedIsStillCurrent = null;
      let resolveFold;
      const addedCalls = [];
      const coordinator = createLocalPasteCoordinator({
        getBridge: () => null,
        getVersion: () => 1,
        isDisabled: () => false,
        isLocked: () => false,
        isReading: () => false,
        setReading: () => {},
        getAttachments: () => [],
        allowFileInputs: () => true,
        getEditingQueued: () => editingQueued,
        isDisposed: () => disposed,
        onAddAttachments: (next, notice) => addedCalls.push({ next, notice }),
        foldPastedTextImpl: async (_raw, opts) => {
          receivedIsStillCurrent = opts.isStillCurrent ?? null;
          return new Promise(resolve => {
            resolveFold = resolve;
          });
        },
      });
      const handled = coordinator.handlePaste({
        clipboardData: {
          files: [],
          types: ["text/plain"],
          getData: type => (type === "text/plain" ? "X".repeat(17_000) : ""),
        },
        preventDefault: () => {},
      });
      assert.equal(handled, true);
      assert.equal(typeof receivedIsStillCurrent, "function", "handlePaste 必须向 foldPastedText 传入 isStillCurrent");
      assert.equal(receivedIsStillCurrent(), true, "未切态前 isStillCurrent 应返回 true");
      editingQueued = true;
      assert.equal(receivedIsStillCurrent(), false, "粘贴折叠期间编辑态变化后 isStillCurrent 必须返回 false");
      resolveFold({ handled: true, attachment: { id: "att-1", kind: "file", name: "pasted-text-1.txt" } });
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(addedCalls.length, 0, "isStillCurrent 失效后不得将旧折叠附件写入新状态");
      disposed = true;
      assert.equal(receivedIsStillCurrent(), false, "销毁后 isStillCurrent 必须返回 false");
    }

    // 4) ToolOutputViews 虚拟重挂载命中 getPendingHydration 立即回填 .tool-hydrate-loading 与禁用按钮态
    {
      const inflightPromise = new Promise(() => {});
      const remountHtml = renderToStaticMarkup(
        React.createElement(CommandShellBlock, {
          commandText: "git status",
          outputText: "",
          outputPreview: "preview...",
          outputDeferred: true,
          deferredBlobIds: ["blob-remount-1"],
          onHydrate: () => inflightPromise,
          getPendingHydration: ids => (ids.includes("blob-remount-1") ? inflightPromise : null),
        }),
      );
      assert.match(remountHtml, /tool-hydrate-loading/, "虚拟重挂载命中在途补水时必须立即挂载 .tool-hydrate-loading");
      assert.match(remountHtml, /正在加载完整输出/, "虚拟重挂载命中在途补水时按钮必须回填加载中文案");
      assert.match(remountHtml, /disabled=""/, "虚拟重挂载命中在途补水时按钮必须保持禁用态");
    }
  } finally {
    await viteServer.close();
  }
});

// 搬自 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3628,3928,4585（LP-0039）
test("[LP-0039] 再次点击当前会话携带 opened:true 解手动未读、隐藏侧边标签不标已读、发送状态诊断按变化记数且不泄露正文", async () => {
  const { createServer } = await import("vite");
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const viteServer = await createServer({
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });
  try {
    const rootMod = await viteServer.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");

    // 1) C2-0706：再次点击当前已打开且手动标未读的会话，携带 { opened: true, clearManualUnreadHold: true } 主动提交 markRead（即使不在底部也解除）
    assert.match(
      rootSrc,
      /reportThreadRead\([^)]*opened:\s*true[^)]*clearManualUnreadHold:\s*true|reportThreadRead\([^)]*clearManualUnreadHold:\s*true[^)]*opened:\s*true/,
      "LP-0039 C2-0706：WorkspaceRootApp 再次点击当前会话必须携带 opened: true 与 clearManualUnreadHold: true 提交已读",
    );
    {
      const reads = [];
      const liveStore = createThreadLiveStore();
      const sidebarStore = createSidebarStore();
      const receiptStore = createReceiptStore();
      const scope = "dev-lp0039";
      liveStore.getState().ingestThreadMeta("main", { id: "main", title: "M", status: { type: "idle" }, hasUnreadTurn: true });
      sidebarStore.getState().setScope(scope);
      sidebarStore.getState().holdManualUnread("main", scope);
      useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-lp0039", selectedThreadId: "main" });
      const ctrl = createConversationController({
        paneKind: "main",
        threadLiveStore: liveStore,
        sidebarStore,
        receiptStore,
        sessionStore: useSessionStore,
        transport: {
          randomId: () => "id-read-1",
          getAuthScope: () => scope,
          isReadOnly: () => false,
          requestJson: async (apiPath, body) => {
            reads.push([apiPath, body]);
            return { ok: true };
          },
        },
      });
      const res = await ctrl.reportThreadRead("main", { opened: true, clearManualUnreadHold: true, followMessages: false });
      assert.equal(res.reported, true);
      assert.equal(reads.length, 1);
      assert.equal(reads[0][0], "/api/action/markRead");
      assert.equal(reads[0][1].threadId, "main");
      assert.equal(sidebarStore.getState().isManualUnreadHeld("main", scope), false);
      ctrl.dispose();
    }

    // 2) C2-0722：隐藏态侧边标签即使携带 opened: true 也不标记已读，切为可见后沿用原确认流程提交已读并同步
    {
      const calls = [];
      const readNotified = [];
      let sideVisible = false;
      const liveStore = createThreadLiveStore();
      const sidebarStore = createSidebarStore();
      const receiptStore = createReceiptStore();
      liveStore.getState().ingestThreadMeta("side-a", { id: "side-a", title: "Side A", viewKind: "side", status: { type: "idle" }, hasUnreadTurn: true });
      useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-lp0039" });
      const sideCtrl = createConversationController({
        paneKind: "side",
        threadLiveStore: liveStore,
        sidebarStore,
        receiptStore,
        sessionStore: useSessionStore,
        isPaneVisible: () => sideVisible,
        onThreadRead: id => readNotified.push(id),
        transport: {
          randomId: () => "id-side-read",
          getAuthScope: () => "dev-lp0039",
          isReadOnly: () => false,
          requestJson: async (apiPath, body) => {
            calls.push([apiPath, body]);
            return { ok: true };
          },
        },
      });
      const hiddenRes = await sideCtrl.reportThreadRead("side-a", { opened: true });
      assert.equal(hiddenRes.reported, false, "隐藏侧边标签即使携带 opened: true 也不得提交已读");
      assert.equal(calls.length, 0);
      assert.equal(liveStore.getState().byThreadId["side-a"]?.thread?.hasUnreadTurn, true);

      sideVisible = true;
      const visibleRes = await sideCtrl.reportThreadRead("side-a", { opened: true });
      assert.equal(visibleRes.reported, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "/api/action/markRead");
      assert.equal(liveStore.getState().byThreadId["side-a"]?.thread?.hasUnreadTurn, false);
      assert.deepEqual(readNotified, ["side-a"]);
      sideCtrl.dispose();
    }

    // 3) C2-0698：发送状态诊断区分未读完整、回执、压缩锁定和 Claude 模型目录，仅变化时记数且不泄露正文
    assert.equal(typeof rootMod.computeComposerDiagnosticBlockedBy, "function", "LP-0039 C2-0698：须导出 computeComposerDiagnosticBlockedBy");
    assert.equal(typeof rootMod.createComposerDiagnosticTracker, "function", "LP-0039 C2-0698：须导出 createComposerDiagnosticTracker");
    {
      const events = [];
      const tracker = rootMod.createComposerDiagnosticTracker((name, fields) => events.push({ name, fields }));
      const base = {
        scope: "dev-a",
        threadId: "main",
        creating: false,
        threadLoaded: false,
        connected: true,
        readOnly: false,
        deleting: false,
        pendingReceipt: null,
        compactionState: null,
        compactionSendReason: "",
        backend: "codex",
        active: false,
        modelsLoaded: true,
        threadModelKnown: false,
        draftText: "不应进入日志的私人正文",
        attachmentCount: 0,
      };
      const receipt = { id: "original-write" };

      assert.equal(tracker.report(base).blockedBy, "thread-not-loaded");
      assert.equal(events.at(-1).fields.blockedBy, "thread-not-loaded");

      assert.equal(tracker.report({ ...base, threadLoaded: true }).blockedBy, "ready");
      assert.equal(events.at(-1).fields.blockedBy, "ready");

      tracker.report({ ...base, threadLoaded: true, draftText: "不应进入日志的私人正文继续编辑" });
      assert.equal(events.length, 2, "普通输入不得逐键刷日志");

      const pendingState = { ...base, threadLoaded: true, pendingReceipt: receipt };
      assert.equal(tracker.report(pendingState).blockedBy, "pending-receipt");
      assert.equal(events.at(-1).fields.blockedBy, "pending-receipt");
      assert.equal(pendingState.pendingReceipt, receipt, "记录诊断不能解除未知回执锁");

      assert.equal(
        tracker.report({ ...base, threadLoaded: true, compactionState: { state: "unknown" }, compactionSendReason: "等待原压缩回执" }).blockedBy,
        "compaction-unknown",
      );
      assert.equal(events.at(-1).fields.blockedBy, "compaction-unknown");

      assert.equal(
        tracker.report({ ...base, threadLoaded: true, compactionState: { state: "running", nativeConfirmed: true }, compactionSendReason: "" }).blockedBy,
        "ready",
      );
      assert.equal(events.at(-1).fields.blockedBy, "ready");

      assert.equal(
        tracker.report({ ...base, threadLoaded: true, backend: "claude", active: false, modelsLoaded: false, threadModelKnown: false }).blockedBy,
        "claude-models",
      );
      assert.equal(events.at(-1).fields.blockedBy, "claude-models");

      assert.equal(
        tracker.report({ ...base, threadLoaded: true, backend: "claude", active: false, modelsLoaded: false, threadModelKnown: true }).blockedBy,
        "ready",
      );
      assert.equal(JSON.stringify(events).includes("私人正文"), false, "诊断日志不得泄露用户正文");
      assert.ok(events.every(({ fields }) => Number.isInteger(fields.draftChars) && fields.attachmentCount === 0));
    }
  } finally {
    await viteServer.close();
  }
});

// 搬自 assets/harness/features/conversation/selection.js:204,330-341,386-402,429-441（LP-0576）
test("[LP-0576] 新建副标题动态展示、再点当前会话走快路径清手动未读蓝点、关联会话先落位布局、首次冷切在线不闪旧快照而离线/退避回退缓存", async () => {
  const { createServer } = await import("vite");
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const viteServer = await createServer({
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });
  try {
    const rootMod = await viteServer.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");

    // 1) C3-0151：新建副标题随本机/WSL 实例动态展示（通过 resolveSelectionHeaderText -> creationLocationText）
    const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
    const wslHeader = composerModelMod.resolveSelectionHeaderText({
      creating: true,
      selectedThreadId: null,
      thread: null,
      summary: null,
      activeInstanceId: "codex:wsl:Ubuntu",
      instances: [{ id: "codex:wsl:Ubuntu", label: "WSL (Ubuntu)", backend: "codex", environment: "wsl", wslDistro: "Ubuntu", ready: true }],
    });
    assert.match(wslHeader.subtitle, /Ubuntu|WSL/, "LP-0576 C3-0151：新建副标题须随当前所选本机/WSL 实例动态展示");

    // 2) C3-0152：再次点击当前已选会话在详情完整时走快路径（不重刷完整详情）并携带 opened: true, clearManualUnreadHold: true 立即清蓝点
    assert.equal(typeof rootMod.shouldUseActiveThreadFastPath, "function", "LP-0576 C3-0152：WorkspaceRootApp 须导出 shouldUseActiveThreadFastPath");
    assert.equal(
      rootMod.shouldUseActiveThreadFastPath({
        isReclickingActiveThread: true,
        sameRelatedView: true,
        threadId: "t-1",
        slice: { thread: { id: "t-1" }, turns: [{ id: "turn-1" }], historyError: null },
      }),
      true,
      "当前会话详情已加载且无错时，再点应走同会话快路径不重发 /api/read/thread",
    );
    assert.equal(
      rootMod.shouldUseActiveThreadFastPath({
        isReclickingActiveThread: true,
        sameRelatedView: true,
        threadId: "t-1",
        slice: { thread: null, turns: [], historyError: null },
      }),
      false,
      "当前会话尚未读取完整时，再点不得走快路径而应补读",
    );

    // 3) C3-0153：切换关联会话时先落位 relatedSessionView 与 syncRelatedSessionLayout，再触发连接/切会话
    assert.match(rootSrc, /setRelatedSessionView\([\s\S]{0,450}switchSessionView\(/, "LP-0576 C3-0153：必须先落位 relatedSessionView 再切会话");

    // 4) C3-0154：首次冷切在线（含首次 SSE CONNECTING 无退避）不闪现 IndexedDB 旧快照；离线或错误退避时回退读取持久化快照并合并 view:last
    // 注：用户明确要求注释保留于生产源码 conversationController.ts，此处改为直接实测 runColdOpen 冷启动运行时行为。
    const runColdOpen = async streamState => {
      const liveStore = createThreadLiveStore();
      const sidebarStore = createSidebarStore();
      const receiptStore = createReceiptStore();
      const cacheReads = [];
      const apiReads = [];
      useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-cold" });
      const ctrl = createConversationController({
        paneKind: "main",
        threadLiveStore: liveStore,
        sidebarStore,
        receiptStore,
        sessionStore: useSessionStore,
        getStreamState: () => streamState,
        readCache: {
          get: async (_scope, store, key) => {
            cacheReads.push(`${store}:${key}`);
            if (store === "transcript") return { turns: [{ id: "cached-turn", items: [] }], followMessages: false, scrollTop: 120 };
            if (store === "view") return { threadId: "t-cold", followMessages: false, scrollTop: 240 };
            return null;
          },
        },
        transport: {
          randomId: () => "id-cold",
          getAuthScope: () => "scope-cold",
          isReadOnly: () => false,
          requestJson: async apiPath => {
            apiReads.push(apiPath);
            if (apiPath === "/api/read/thread") return { thread: { id: "t-cold", title: "Live", status: { type: "idle" } } };
            if (apiPath === "/api/read/history") return { data: [{ id: "live-turn", items: [] }], nextCursor: null };
            return {};
          },
        },
      });
      const res = await ctrl.selectAndLoadThread("t-cold");
      const slice = liveStore.getState().byThreadId["t-cold"];
      ctrl.dispose();
      return { res, cacheReads, apiReads, slice };
    };

    // 在线冷启动（SSE 正常 CONNECTING 无退避）：允许 LP-0068 预恢复 thread 展示元数据，但绝不得读取 transcript 或 view 快照、不得闪现旧轮次
    const onlineCold = await runColdOpen({ connected: false, readyState: 0, inErrorBackoff: false, streamRetry: null, streamBackoff: 1000 });
    assert.equal(
      onlineCold.cacheReads.filter(k => k.startsWith("transcript:") || k.startsWith("view:")).length,
      0,
      "首次冷启动 SSE 正常握手视作在线态，不得闪现 IndexedDB 旧快照",
    );
    assert.equal(onlineCold.slice?.turns?.[0]?.id, "live-turn");

    // 断连错误退避：允许回退持久化快照并合并 view:last
    const backoffCold = await runColdOpen({ connected: false, readyState: 0, inErrorBackoff: true, streamRetry: 1, streamBackoff: 2000 });
    assert.ok(backoffCold.cacheReads.includes("transcript:t-cold"), "断连退避期必须回退读取持久化正文快照");
    assert.equal(backoffCold.res.fromCache, true);
    assert.equal(backoffCold.slice?.turns?.[0]?.id, "cached-turn");
    assert.equal(backoffCold.slice?.savedView?.scrollTop, 240);
  } finally {
    await viteServer.close();
  }
});

// ---------------------------------------------------------------------------
// LPK-sidebar-nav-p1-01 行为恢复回归测试（LP-0731 / LP-0735 / LP-0743 / LP-0167 / LP-0280）
// ---------------------------------------------------------------------------

let lpkViteServer = null;
async function getLpkViteServer() {
  if (!lpkViteServer) {
    const { createServer } = await import("vite");
    lpkViteServer = await createServer({
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
    });
  }
  return lpkViteServer;
}

test.after(async () => {
  if (lpkViteServer) {
    await lpkViteServer.close();
    lpkViteServer = null;
  }
});

// LP-0731：对齐 ref/assets/harness/features/sidebar/actions.js:50-101,144-286,540,600
test("[LP-0731] 侧栏标已读按 sidebarChanged 延迟刷新、reconcile 尊重手动未读保护、行菜单键盘/长按/右键预热与文件操作无障碍标签", async () => {
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const server = await getLpkViteServer();
  const badgesMod = await server.ssrLoadModule("/src/workspace/shell/SidebarRowBadges.tsx");
  const sidebarMod = await server.ssrLoadModule("/src/workspace/shell/WorkspaceSidebar.tsx");
  const readerMenuMod = await server.ssrLoadModule("/src/workspace/reader/ReaderFileContextMenu.tsx");

  // 1) reconcileSelectedThread 处于手动未读保护期时绝不触发 onMarkVisibleThreadRead；标已读仅在 sidebarChanged 时登记延迟刷新且无 latestSnapshot 也同步角标
  {
    const scope = '["dev-731",1]';
    const sidebarStore = createSidebarStore();
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    sidebarStore.getState().setScope(scope);
    const threadId = "thread-731-a";
    const row = { id: threadId, title: "未读保护会话", backend: "codex", hasUnreadTurn: false, updatedAt: 100 };
    useSessionStore.setState({
      connected: true,
      transportConnected: true,
      readOnly: false,
      deviceId: "dev-731",
      selectedThreadId: threadId,
      sidebar: { threads: [row], pinned: [], projects: [] },
    });
    const visibleReadCalls = [];
    const badgeCounts = [];
    const ctrl = createSidebarController({
      sidebarStore,
      sessionStore: useSessionStore,
      threadLiveStore: liveStore,
      receiptStore,
      isDocumentHidden: () => false,
      isPageLeaving: () => false,
      getActiveThreadState: () => ({ selectedId: threadId, thread: { id: threadId, externalWriter: false }, active: false }),
      onMarkVisibleThreadRead: id => visibleReadCalls.push(id),
      onUnreadBadgeSync: count => badgeCounts.push(count),
      transport: {
        getDeviceId: () => "dev-731",
        getScope: () => scope,
        getReadOnly: () => false,
        getConnected: () => true,
        request: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
        action: async () => ({ ok: true }),
      },
    });
    try {
      // 无 latestSnapshot 时标未读仍同步未读角标
      const unreadOk = await ctrl.toggleThreadUnread(threadId, true);
      assert.equal(unreadOk, true);
      assert.ok(badgeCounts.length > 0 && badgeCounts.at(-1) >= 1, "无 latestSnapshot 兜底分支标未读也必须同步未读角标");

      // 手动未读保护期内 reconcileSelectedThread 不得调用 onMarkVisibleThreadRead
      ctrl.reconcileSelectedThread({
        recent: [{ ...row, hasUnreadTurn: true }],
        pinnedThreads: [],
        projects: [],
      });
      assert.deepEqual(visibleReadCalls, [], "手动未读保护期内 reconcileSelectedThread 不得触发自动标已读");

      // 解除保护后再 reconcileSelectedThread 正常触发自动标已读
      sidebarStore.getState().clearManualUnreadHold(threadId, scope);
      ctrl.reconcileSelectedThread({
        recent: [{ ...row, hasUnreadTurn: true }],
        pinnedThreads: [],
        projects: [],
      });
      assert.deepEqual(visibleReadCalls, [threadId]);

      // 对本已已读的会话执行 markRead：sidebarChanged=false 不得登记延迟优先事项刷新
      const origMarkDeferred = sidebarStore.getState().markDeferredPriorityReadRefresh;
      let deferredCalls = 0;
      sidebarStore.setState({
        markDeferredPriorityReadRefresh: (...args) => {
          deferredCalls += 1;
          return origMarkDeferred(...args);
        },
      });
      useSessionStore.setState({
        sidebar: { threads: [{ ...row, hasUnreadTurn: false, unread: false }], pinned: [], projects: [] },
      });
      await ctrl.toggleThreadUnread(threadId, false);
      assert.equal(deferredCalls, 0, "侧栏原本已读（sidebarChanged=false）时不得登记 markDeferredPriorityReadRefresh");
    } finally {
      ctrl.dispose();
    }
  }

  // 2) 行菜单「…」按钮 ArrowDown / ArrowUp 键盘展开（对齐 actions.js:152 createPopupArrowOpenKeyHandler）
  assert.equal(typeof badgesMod.handleRowMenuButtonKeyDown, "function", "SidebarRowBadges 须导出 handleRowMenuButtonKeyDown");
  {
    const opened = [];
    const fakeBtn = { getBoundingClientRect: () => ({ right: 120, bottom: 44 }) };
    let prevented = 0;
    let stopped = 0;
    badgesMod.handleRowMenuButtonKeyDown(
      {
        key: "ArrowDown",
        currentTarget: fakeBtn,
        preventDefault: () => ++prevented,
        stopPropagation: () => ++stopped,
      },
      { disabled: false, onOpenMenu: (pt, opts) => opened.push({ pt, opts }) },
    );
    badgesMod.handleRowMenuButtonKeyDown(
      {
        key: "ArrowUp",
        currentTarget: fakeBtn,
        preventDefault: () => ++prevented,
        stopPropagation: () => ++stopped,
      },
      { disabled: false, onOpenMenu: (pt, opts) => opened.push({ pt, opts }) },
    );
    assert.equal(prevented, 2);
    assert.equal(stopped, 2);
    assert.deepEqual(
      opened.map(item => ({ pt: item.pt, edge: item.opts?.focusEdge, restoreFocus: item.opts?.restoreFocusOnClose })),
      [
        { pt: { x: 120, y: 44 }, edge: "first", restoreFocus: true },
        { pt: { x: 120, y: 44 }, edge: "last", restoreFocus: true },
      ],
    );
  }

  // 3) 侧栏行右键按下预热、触屏长按 550ms 与 pointercancel -> contextmenu 衔接及 UI-003 restoreFocusOnClose
  assert.equal(typeof sidebarMod.createSidebarRowMenuGestureController, "function", "WorkspaceSidebar 须导出 createSidebarRowMenuGestureController");
  {
    const timers = [];
    const prefetches = [];
    const opens = [];
    const winListeners = new Map();
    const fakeWin = {
      addEventListener: (type, fn, opts) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
        opts?.signal?.addEventListener?.("abort", () => winListeners.get(type)?.delete(fn), { once: true });
      },
    };
    const emitWin = (type, evt) => {
      for (const fn of [...(winListeners.get(type) || [])]) fn(evt);
    };
    const gesture = sidebarMod.createSidebarRowMenuGestureController({
      targetWindow: fakeWin,
      setTimer: (cb, ms) => {
        const entry = { cb, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimer: handle => {
        if (handle) handle.cleared = true;
      },
    });

    // 3a) 鼠标右键按下（button===2）立即预热子菜单，不启动长按定时器
    gesture.onPointerDown(
      { button: 2, isPrimary: true, pointerType: "mouse", pointerId: 1, clientX: 50, clientY: 60, target: null },
      { rowKey: "thread:t1", onOpen: (pt, opts) => opens.push({ pt, opts }), onPrefetch: () => prefetches.push("mouse-right") },
    );
    assert.deepEqual(prefetches, ["mouse-right"], "鼠标右键按下必须立即预热打开方式子菜单");
    assert.equal(timers.length, 0);

    // 3b) 触屏按下立即预热，pointercancel 取消定时器但保留 press 记录供紧随 contextmenu 接管打开
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 11, clientX: 80, clientY: 90, target: null },
      { rowKey: "thread:t1", onOpen: (pt, opts) => opens.push({ pt, opts }), onPrefetch: () => prefetches.push("touch-start") },
    );
    assert.deepEqual(prefetches, ["mouse-right", "touch-start"]);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 550);

    emitWin("pointercancel", { pointerId: 11, preventDefault: () => {}, stopPropagation: () => {} });
    assert.equal(timers[0].cleared, true, "pointercancel 必须取消本地长按定时器");
    const handled = gesture.onContextMenu(
      { clientX: 82, clientY: 92, button: 0, pointerType: "touch", pointerId: 11 },
      { rowKey: "thread:t1", onOpen: (pt, opts) => opens.push({ pt, opts }) },
    );
    assert.equal(handled, true, "pointercancel 后紧随的 contextmenu 必须由保留的 press 接管打开");
    assert.equal(opens.length, 1);
    assert.equal(opens[0].opts?.restoreFocusOnClose, false, "触屏长按/指针右键展开必须传 restoreFocusOnClose: false");
    assert.equal(gesture.consumeSwallowedClick("thread:t1"), true, "pointercancel->contextmenu 打开后必须吞掉紧随 click");

    // 3c) 触屏滑动超 10px 取消后，即使浏览器补发 pointercancel->contextmenu 也不得误弹
    gesture.onPointerDown(
      { button: 0, isPrimary: true, pointerType: "touch", pointerId: 12, clientX: 10, clientY: 10, target: null },
      { rowKey: "thread:t2", onOpen: (pt, opts) => opens.push({ pt, opts }) },
    );
    emitWin("pointermove", { pointerId: 12, clientX: 30, clientY: 10 });
    emitWin("pointercancel", { pointerId: 12, preventDefault: () => {}, stopPropagation: () => {} });
    gesture.onContextMenu(
      { clientX: 30, clientY: 10, button: 0, pointerType: "touch", pointerId: 12 },
      { rowKey: "thread:t2", onOpen: (pt, opts) => opens.push({ pt, opts }) },
    );
    assert.equal(opens.length, 1, "已因滑动取消的手势，后续 contextmenu 不得误弹");
    gesture.dispose();
  }

  // 4) 文件右键菜单无障碍标签恢复为「<相对路径> 文件操作」（C4-1076 / actions.js:540）
  assert.equal(typeof readerMenuMod.buildReaderFileContextMenuAriaLabel, "function", "ReaderFileContextMenu 须导出 buildReaderFileContextMenuAriaLabel");
  assert.equal(readerMenuMod.buildReaderFileContextMenuAriaLabel({ kind: "change", path: "src/main.rs", repository: "nested" }), "nested/src/main.rs 文件操作");
  assert.equal(readerMenuMod.buildReaderFileContextMenuAriaLabel(null), "工作区文件操作菜单");

  // 5) 源码接线校验：项目行按钮 aria-haspopup="menu" & onKeyDown、ContextMenu restoreFocusOnClose 与 validRelatedThreadId 守卫
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /restoreFocusOnClose=\{/, "WorkspaceSidebar 渲染 ContextMenu 必须显式透传 restoreFocusOnClose");
  assert.match(sidebarSrc, /validRelatedThreadId\(/, "WorkspaceSidebar 打开独立窗口前必须校验 validRelatedThreadId");
});

// LP-0735：对齐 ref/assets/harness/features/sidebar/list.js:87-108,179-203
test("[LP-0735] reconcileSelectedThread 保留 AGY-008 注释与诊断日志、busy/creating 守卫及侧栏删除冲突实时禁用保护", async () => {
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const server = await getLpkViteServer();
  const sidebarMod = await server.ssrLoadModule("/src/workspace/shell/WorkspaceSidebar.tsx");

  // 1) AGY-008：用户要求注释保留于生产源码 sidebarController.ts，此处以运行时静默重读行为核验外部 CLI 继续/回退场景（C3-0251）

  // 2) reconcileSelectedThread 重载时写 sidebar.reconcileSelectedThread 诊断日志，creating/busy 时跳过重载
  const sidebarStore = createSidebarStore();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const diagnostics = [];
  const reloads = [];
  let activeState = {
    selectedId: "antigravity-735",
    creating: false,
    busy: false,
    active: false,
    thread: { id: "antigravity-735", externalWriter: false },
  };
  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    getActiveThreadState: () => activeState,
    onReloadSelectedThread: reason => reloads.push(reason),
    recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
    transport: {
      getDeviceId: () => "dev-735",
      getScope: () => '["dev-735",1]',
      getReadOnly: () => false,
      getConnected: () => true,
      request: async () => ({}),
      action: async () => ({ ok: true }),
    },
  });
  try {
    // 首次建立基线，第二次外部占用变化 -> 触发重载并记录诊断日志
    ctrl.reconcileSelectedThread({
      recent: [{ id: "antigravity-735", externalWriter: false, updatedAt: 1000 }],
      pinnedThreads: [],
      projects: [],
    });
    ctrl.reconcileSelectedThread({
      recent: [{ id: "antigravity-735", externalWriter: true, updatedAt: 1000 }],
      pinnedThreads: [],
      projects: [],
    });
    assert.equal(reloads.length, 1);
    assert.ok(
      diagnostics.some(item => item.name === "sidebar.reconcileSelectedThread" && item.fields?.reason === reloads[0]),
      "reconcileSelectedThread 重载时必须记录 sidebar.reconcileSelectedThread 诊断日志",
    );

    // creating=true 或 busy=true 时不触发重载
    activeState = { ...activeState, creating: true, thread: { id: "antigravity-735", externalWriter: true } };
    ctrl.reconcileSelectedThread({
      recent: [{ id: "antigravity-735", externalWriter: false, updatedAt: 2000 }],
      pinnedThreads: [],
      projects: [],
    });
    assert.equal(reloads.length, 1, "creating=true 时不得误触发 reconcileSelectedThread 重载");

    activeState = { ...activeState, creating: false, busy: true };
    ctrl.reconcileSelectedThread({
      recent: [{ id: "antigravity-735", externalWriter: false, updatedAt: 3000 }],
      pinnedThreads: [],
      projects: [],
    });
    assert.equal(reloads.length, 1, "busy=true（切换中/在途读）时不得误触发 reconcileSelectedThread 重载");

    // 恢复空闲后，按 AGY-008 用户要求（外部 CLI 继续或回退后静默重读详情）仅推进 updatedAt 也须静默重读并写诊断日志
    activeState = { ...activeState, creating: false, busy: false, thread: { id: "antigravity-735", externalWriter: false } };
    ctrl.reconcileSelectedThread({
      recent: [{ id: "antigravity-735", externalWriter: false, updatedAt: 4000 }],
      pinnedThreads: [],
      projects: [],
    });
    assert.equal(reloads.length, 2, "AGY-008：空闲会话在外部更新 updatedAt 后必须静默重读详情");
    assert.equal(reloads.at(-1), "content", "AGY-008：外部 updatedAt 推进必须走 content 重读而非 ownership");
    assert.ok(
      diagnostics.some(item => item.name === "sidebar.reconcileSelectedThread" && item.fields?.reason === "content"),
      "AGY-008：内容过期重读必须写入 reason=content 的 sidebar.reconcileSelectedThread 诊断日志",
    );

    // 负向边界（对齐 sidebarController.ts AGY-008 用户要求）：非 antigravity-* 会话仅外部推进 updatedAt 不得触发内容过期重读
    for (const nonAgyId of ["codex-735", "claude-735"]) {
      const reloadsBefore = reloads.length;
      const diagBefore = diagnostics.length;
      activeState = {
        selectedId: nonAgyId,
        creating: false,
        busy: false,
        active: false,
        thread: { id: nonAgyId, externalWriter: false },
      };
      ctrl.reconcileSelectedThread({
        recent: [{ id: nonAgyId, externalWriter: false, updatedAt: 5000 }],
        pinnedThreads: [],
        projects: [],
      });
      ctrl.reconcileSelectedThread({
        recent: [{ id: nonAgyId, externalWriter: false, updatedAt: 6000 }],
        pinnedThreads: [],
        projects: [],
      });
      assert.equal(reloads.length, reloadsBefore, `AGY-008 负向边界：${nonAgyId} 外部推进 updatedAt 不得触发内容过期重读`);
      assert.equal(diagnostics.length, diagBefore, `AGY-008 负向边界：${nonAgyId} 不得记录多余的 reconcileSelectedThread 日志`);
    }
  } finally {
    ctrl.dispose();
  }

  // 3) WorkspaceSidebar 未传 deletionConflictIds 时也能按实时 Store 状态裁决删除冲突禁用，且不误伤无关空闲会话
  assert.equal(typeof sidebarMod.hasLiveThreadDeletionConflict, "function", "WorkspaceSidebar 须导出 hasLiveThreadDeletionConflict");
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict("t-busy", {
      sidebarBusy: false,
      selectedThreadId: "t-busy",
      threadLiveById: { "t-busy": { status: "inProgress" } },
      receiptOwners: {},
    }),
    true,
    "目标会话正在执行时删除菜单项必须禁用",
  );
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict("t-active", {
      sidebarBusy: false,
      selectedThreadId: "t-active",
      threadLiveById: { "t-active": { status: { type: "active" } } },
      receiptOwners: {},
    }),
    true,
    "LP-0838：目标会话 status.type=active 时删除菜单项必须禁用",
  );
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict("t-running", {
      sidebarBusy: false,
      selectedThreadId: "t-running",
      threadLiveById: { "t-running": { status: "running" } },
      receiptOwners: {},
    }),
    true,
    "LP-0838：目标会话 status=running 时删除菜单项必须禁用",
  );
  assert.equal(typeof sidebarMod.resolveDeletionDeviceId, "function", "LP-0743：WorkspaceSidebar 须导出 resolveDeletionDeviceId");
  assert.equal(sidebarMod.resolveDeletionDeviceId("dev-743", '["dev-743",1797]'), "dev-743");
  assert.equal(sidebarMod.resolveDeletionDeviceId("", '["dev-743",1797]'), "dev-743");
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict("t-idle", {
      sidebarBusy: false,
      selectedThreadId: "t-busy",
      threadLiveById: { "t-busy": { status: "inProgress" }, "t-idle": { status: "idle" } },
      receiptOwners: {},
    }),
    false,
    "另一会话执行不得误禁空闲会话的删除菜单项",
  );
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict("t-pending", {
      sidebarBusy: false,
      selectedThreadId: "other",
      threadLiveById: {},
      receiptOwners: {},
      // 对齐 49cc6a077 后的真实签名：待确认发送回执已由 owner.pending 迁移至 receiptPendings
      receiptPendings: { "thread:t-pending": { threadId: "t-pending" } },
    }),
    true,
    "存在待确认发送回执时删除菜单项必须禁用",
  );
});

// LP-0743：对齐 ref/assets/harness/features/sidebar/thread-deletion.js:194-353（C4-1084~C4-1088）
test("[LP-0743] deleteThread 矛盾成功拒绝透传误导文案并使用 C4-1086 文案，checkThreadDeletion 串回执与 fromConnection 不打断已有轮询定时器", async () => {
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );

  const notices = [];
  const receiptReads = [];
  let nextDeleteResponse = { ok: true, deleted: false, threadId: "del-contradict", message: "会话已永久删除" };
  let nextReceiptResponse = { requestId: "wrong-req", state: "completed", result: { ok: true, deleted: true, threadId: "del-contradict" } };
  const sidebarStore = createSidebarStore();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  useSessionStore.setState({ connected: true, transportConnected: true, readOnly: false, deviceId: "dev-743", selectedThreadId: "del-contradict" });

  const ctrl = createSidebarController({
    sidebarStore,
    sessionStore: useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    transport: {
      getDeviceId: () => "dev-743",
      getScope: () => '["dev-743",1]',
      getReadOnly: () => false,
      getConnected: () => true,
      request: async () => ({}),
      action: async name => {
        if (name === "deleteThread") return nextDeleteResponse;
        return { ok: true };
      },
      readReceipt: async id => {
        receiptReads.push(id);
        return nextReceiptResponse;
      },
    },
  });

  try {
    // 1) C4-1086：deleteThread 返回矛盾成功响应（ok=true 但 deleted=false），禁止透传误导成功文案，提示「删除结果尚未确认，请核对回执，勿重复删除。」
    const decision = await ctrl.deleteThread({ id: "del-contradict", title: "矛盾回执会话" }, { requireStorage: false });
    assert.equal(decision?.nextState, "unknown");
    assert.equal(notices.at(-1)?.msg, "删除结果尚未确认，请核对回执，勿重复删除。");
    assert.equal(notices.at(-1)?.isError, true);

    // 2) C4-1087：checkThreadDeletion 收到缺失 requestId 的回执，即使 followPending=true 也必须立即转 unknown 并提示专属文案
    const rec = sidebarStore.getState().getThreadDeletion("del-contradict", "dev-743");
    assert.ok(rec);
    nextReceiptResponse = { state: "completed", result: { ok: true, deleted: true, threadId: "del-contradict" } };
    const mismatchDecision = await ctrl.checkThreadDeletion(rec, { background: true, followPending: true });
    assert.equal(mismatchDecision?.nextState, "unknown");
    assert.equal(notices.at(-1)?.msg, "删除回执与原请求不匹配，原记录已保留；不会重复删除。");

    // 3) fromConnection 遇到已有退避轮询定时器在途时直接跳过，不打断也不发起重复 readReceipt
    sidebarStore.getState().beginDeletionConfirm("del-poll", "轮询中会话", "req-poll-1", "dev-743");
    sidebarStore.getState().markDeletionSubmitting("del-poll", "dev-743", { requiredStorage: false });
    const pollRec = sidebarStore.getState().getThreadDeletion("del-poll", "dev-743");
    nextReceiptResponse = { requestId: "req-poll-1", state: "pending", result: { ok: false, operationState: "pending" } };
    await ctrl.checkThreadDeletion(pollRec, { background: false, followPending: false });
    const readsBeforeConn = receiptReads.length;
    const skipped = await ctrl.checkThreadDeletion(sidebarStore.getState().getThreadDeletion("del-poll", "dev-743"), {
      background: true,
      fromConnection: true,
    });
    assert.equal(skipped, null, "已有退避轮询定时器时 fromConnection 必须跳过");
    assert.equal(receiptReads.length, readsBeforeConn, "fromConnection 跳过时不得发起重复 /api/receipts 请求");

    // 4) C4-1088：手动点击「核对删除结果」成功默认提示「已确认会话永久删除」
    nextReceiptResponse = { requestId: "req-poll-1", state: "completed", result: { ok: true, deleted: true, threadId: "del-poll" } };
    const confirmed = await ctrl.checkThreadDeletion(sidebarStore.getState().getThreadDeletion("del-poll", "dev-743"), { background: false });
    assert.equal(confirmed?.nextState, "deleted");
    assert.equal(notices.at(-1)?.msg, "已确认会话永久删除");
  } finally {
    ctrl.dispose();
  }
});

// LP-0167：搬自 ref/scripts/harness-ui-state/03-files-subagents-filters.case.mjs:605,1274,1389,1471,1569（C2-0278/0283/0284/0285/0287）
test("[LP-0167] 服务/Claude 子代理独立能力与只读、7 环境文件/变更菜单权限及 2000ms 只读补读定时调度", async () => {
  const { importWorkspaceModule } = await import("./workspace-ts-test-loader.mjs");
  const coreModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");
  const capsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/capabilities.ts");
  const server = await getLpkViteServer();
  const readerMenuMod = await server.ssrLoadModule("/src/workspace/reader/ReaderFileContextMenu.tsx");
  const subagentMod = await server.ssrLoadModule("/src/workspace/reader/SubagentSessionView.tsx");

  // 1) C2-0278 & C2-0284：serviceSubagents 独立能力、Claude 原生子代理 ID 路由与只读
  const parent = "claude-00000000-0000-4000-8000-000000000001";
  const child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  assert.equal(
    coreModelMod.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: "main",
      backend: "codex",
      thread: { id: "main" },
      sessionCapabilities: {},
    }),
    false,
    "旧后台未声明 serviceSubagents 时必须禁用",
  );
  assert.equal(
    coreModelMod.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: "main",
      backend: "codex",
      thread: { id: "main" },
      sessionCapabilities: { serviceSubagents: true },
    }),
    true,
  );
  assert.equal(capsMod.claudeThreadId(child), true);
  assert.equal(capsMod.conversationBackend({ id: child }), "claude");
  assert.equal(capsMod.claudeThreadId("claude-agent-invalid-parent-agent_fixture"), false);
  assert.equal(
    coreModelMod.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: child,
      backend: "claude",
      thread: { id: child, backend: "claude", capabilities: {} },
      sessionCapabilities: { serviceSubagents: true },
    }),
    false,
    "Codex serviceSubagents 不能替代 Claude 自身 capabilities.subagents",
  );
  assert.equal(
    coreModelMod.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: child,
      backend: "claude",
      thread: { id: child, backend: "claude", capabilities: { subagents: true } },
      sessionCapabilities: { serviceSubagents: true },
    }),
    true,
  );

  // 2) C2-0283：7 种环境文件/变更右键菜单权限与无障碍标签（代码 .rs 与 HTML .html）
  const envFixtures = [
    { label: "本机桌面宽屏有桥", isDesktopClient: true, isAndroidContainer: false, hasNativePreviewBridge: true, supported: true },
    { label: "远程 PC", isDesktopClient: false, isAndroidContainer: false, hasNativePreviewBridge: false, supported: false },
    { label: "远程手机", isDesktopClient: false, isAndroidContainer: false, hasNativePreviewBridge: false, supported: false },
    { label: "PWA", isDesktopClient: false, isAndroidContainer: false, hasNativePreviewBridge: false, supported: false },
    { label: "Android 宽屏", isDesktopClient: false, isAndroidContainer: true, hasNativePreviewBridge: false, supported: false },
    { label: "远程即使有桥也不可打开", isDesktopClient: false, isAndroidContainer: false, hasNativePreviewBridge: true, supported: false },
    { label: "没有原生桥的本机入口", isDesktopClient: true, isAndroidContainer: false, hasNativePreviewBridge: false, supported: false },
  ];
  for (const fx of envFixtures) {
    const rsTarget = { kind: "change", path: "src/main.rs", repository: "nested", absolutePath: "E:/repo/nested/src/main.rs" };
    const htmlTarget = { kind: "change", path: "pages/demo.html", repository: "nested", absolutePath: "E:/repo/nested/pages/demo.html" };
    assert.equal(readerMenuMod.buildReaderFileContextMenuAriaLabel(rsTarget), "nested/src/main.rs 文件操作", fx.label);

    const commonArgs = {
      isDesktopClient: fx.isDesktopClient,
      isAndroidContainer: fx.isAndroidContainer,
      hasNativePreviewBridge: fx.hasNativePreviewBridge,
      canOpenBrowser: true,
      openInApps: [{ target: "vscode", label: "VS Code", available: true }],
      onOpenInRightTab: () => {},
      onOpenIndependentWindow: () => {},
      onOpenBrowser: () => {},
      onRevealInFolder: () => {},
      onOpenInApp: () => {},
      copyText: () => {},
    };
    const rsLabels = readerMenuMod.buildReaderFileContextMenuItems({ ...commonArgs, target: rsTarget }).map(item => item.label);
    const htmlLabels = readerMenuMod.buildReaderFileContextMenuItems({ ...commonArgs, target: htmlTarget }).map(item => item.label);
    if (fx.supported) {
      assert.deepEqual(rsLabels, ["打开文件", "独立窗口打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"], fx.label);
      assert.deepEqual(htmlLabels, ["打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"], fx.label);
    } else {
      assert.deepEqual(rsLabels, ["打开文件", "复制路径", "复制相对路径"], fx.label);
      assert.deepEqual(htmlLabels, ["打开文件", "浏览器打开", "复制路径", "复制相对路径"], fx.label);
    }
  }

  // 3) C2-0285 & C2-0287：Claude 原生子代理与服务子智能体每 2000ms 只读补读，切回主会话或 document.hidden=true 后停止
  assert.equal(subagentMod.SUBAGENT_POLL_INTERVAL_MS, 2000, "SubagentSessionView 须导出 2000ms 补读周期常量");
  assert.equal(typeof subagentMod.createSubagentReadPollController, "function", "SubagentSessionView 须导出 createSubagentReadPollController");
  {
    const timers = [];
    const reads = [];
    let hidden = false;
    const poll = subagentMod.createSubagentReadPollController({
      intervalMs: subagentMod.SUBAGENT_POLL_INTERVAL_MS,
      isDocumentHidden: () => hidden,
      readThread: async id => {
        reads.push(id);
      },
      setTimer: (cb, delay) => {
        const handle = { cb, delay, cleared: false };
        timers.push(handle);
        return handle;
      },
      clearTimer: handle => {
        if (handle) handle.cleared = true;
      },
    });

    // Claude 子代理每 2000ms 补读，离开后旧定时器不再读取
    poll.sync({ threadId: child, visible: true, connected: true });
    assert.equal(timers[0].delay, 2000);
    await timers[0].cb();
    assert.deepEqual(reads, [child]);
    assert.equal(timers.length, 2);
    poll.sync({ threadId: parent, visible: false, connected: true });
    assert.equal(timers[1].cleared, true);
    await timers[1].cb();
    assert.deepEqual(reads, [child], "离开 Claude 子代理后旧回调不得继续刷新");

    // 服务子智能体补读仅在可见页运行，document.hidden=true 时停止调度
    const beforeCount = timers.length;
    poll.sync({ threadId: "child", visible: true, connected: true });
    assert.equal(timers[beforeCount].delay, 2000);
    await timers[beforeCount].cb();
    assert.deepEqual(reads, [child, "child"]);
    hidden = true;
    poll.handleVisibilityChange();
    const afterHiddenCount = timers.length;
    assert.equal(timers[afterHiddenCount - 1].cleared, true, "页面隐藏后必须立即清除补读定时器");
    poll.sync({ threadId: "child", visible: true, connected: true });
    assert.equal(timers.length, afterHiddenCount, "document.hidden=true 时不得新建补读定时器");
    poll.dispose();
  }

  // 4) 子智能体元信息条右侧执行时间计算与渲染（双端保留 36px 条、移除「只读子智能体」、展示执行时间）
  assert.equal(typeof subagentMod.resolveSubagentDetailElapsedMs, "function", "SubagentSessionView 须导出 resolveSubagentDetailElapsedMs");
  const calc = subagentMod.resolveSubagentDetailElapsedMs;
  const BASE = 1_700_000_000_000;
  assert.equal(
    calc({ subagentData: { startedAtMs: BASE + 1_000 }, live: true, nowMs: BASE + 13_000, sampledAtMs: BASE + 10_000 }),
    12_000,
    "运行中优先按 startedAtMs 实时计算",
  );
  assert.equal(calc({ subagentData: { startedAtMs: 1_700_000_000 }, live: true, nowMs: BASE + 5_000, sampledAtMs: BASE }), 5_000, "秒级时间戳须归一化为毫秒");
  assert.equal(
    calc({ subagentData: { elapsedMs: 4_000 }, live: true, nowMs: BASE + 13_000, sampledAtMs: BASE + 10_000 }),
    7_000,
    "运行中仅含 elapsedMs 时须叠加采样差值",
  );
  assert.equal(
    calc({
      subagentData: {},
      turns: [{ startedAtMs: BASE + 2_000 }, { startedAtMs: BASE + 5_000 }],
      live: true,
      nowMs: BASE + 10_000,
      sampledAtMs: BASE + 10_000,
    }),
    8_000,
    "运行中无 subagentData 时间时回退轮次最早 startedAtMs",
  );
  assert.equal(
    calc({ subagentData: { startedAtMs: BASE + 1_000, completedAtMs: BASE + 210_000 }, live: false, nowMs: BASE + 999_000, sampledAtMs: BASE + 10_000 }),
    209_000,
    "终态优先使用 completedAtMs - startedAtMs 且不随 nowMs 增长",
  );
  assert.equal(
    calc({ subagentData: {}, turns: [{ durationMs: 3_000 }, { durationMs: 4_000 }], live: false, nowMs: BASE + 999_000, sampledAtMs: BASE + 10_000 }),
    7_000,
    "终态无 completedAtMs 时回退轮次 durationMs 累加",
  );
  assert.equal(
    calc({ subagentData: { elapsedMs: 9_000 }, live: false, nowMs: BASE + 999_000, sampledAtMs: BASE + 10_000 }),
    9_000,
    "终态仅含 elapsedMs 时冻结不递增",
  );
  assert.equal(
    calc({ subagentData: { startedAtMs: BASE + 2_000, updatedAtMs: BASE + 8_000 }, live: false, nowMs: BASE + 999_000, sampledAtMs: BASE + 10_000 }),
    6_000,
    "终态兜底 updatedAtMs - startedAtMs",
  );
  assert.equal(calc({ subagentData: {}, turns: [], live: true, nowMs: BASE + 10_000, sampledAtMs: BASE + 10_000 }), null, "无可靠时间证据时返回 null");

  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const helpersMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const headerWithTime = renderToStaticMarkup(
    createElement(helpersMod.SubagentMetaHeader, {
      backend: "codex",
      modelLabel: "gpt-6.2-sol",
      effortLabel: "高",
      durationLabel: "3m29s",
    }),
  );
  assert.ok(headerWithTime.includes('data-role="subagent-meta-duration"'), "提供 durationLabel 时须渲染执行时间节点");
  assert.ok(headerWithTime.includes('title="执行时间"'), "执行时间节点须设置 title=执行时间");
  assert.ok(headerWithTime.includes("3m29s"), "执行时间节点须展示 3m29s");
  assert.equal(headerWithTime.includes("只读子智能体"), false, "不得再渲染「只读子智能体」文案");

  const headerNoTime = renderToStaticMarkup(
    createElement(helpersMod.SubagentMetaHeader, {
      backend: "codex",
      modelLabel: "gpt-6.2-sol",
      effortLabel: "高",
      durationLabel: null,
    }),
  );
  assert.equal(headerNoTime.includes('data-role="subagent-meta-duration"'), false, "无时间证据时不得渲染执行时间节点");
});

// LP-0280：对齐 ref/scripts/user-message-nav.test.mjs:1330-1388,1502-1556（C2-1407 / C2-1410 / C2-1420）
test("[LP-0280] 用户消息导航远端 turnIndex 切会话/换授权/留白<48px 隐藏立即 abort，晚到旧结果绝不污染新会话", async () => {
  const server = await getLpkViteServer();
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");

  assert.equal(typeof navMod.createNavRailTurnIndexDriver, "function", "UserMessageNavRail 须导出 createNavRailTurnIndexDriver");
  assert.match(paneSrc, /onNavGutterEligibleChange/, "ConversationPane 须透传 onNavGutterEligibleChange");

  const pendingCalls = [];
  const visibilityChanges = [];
  const driver = navMod.createNavRailTurnIndexDriver({
    scheduleIdle: cb => {
      cb();
      return () => {};
    },
    readTurnIndex: (id, signal) =>
      new Promise(resolve => {
        pendingCalls.push({ id, signal, resolve });
      }),
    onEligibilityChange: eligible => visibilityChanges.push(eligible),
  });

  try {
    // 1) 桌面主会话且留白 >= 48px -> 发起 thread-A turnIndex 请求
    driver.sync({ isDesktopMain: true, enabled: true, leftGutterPx: 80, ownerScope: "scope-1", threadId: "thread-A" });
    assert.equal(pendingCalls.length, 1);
    assert.equal(pendingCalls[0].id, "thread-A");
    assert.equal(pendingCalls[0].signal.aborted, false);
    assert.equal(visibilityChanges.at(-1), true);

    // 2) 切换到 thread-B -> 立即 abort 旧请求，旧结果晚到绝不污染新会话
    driver.sync({ isDesktopMain: true, enabled: true, leftGutterPx: 80, ownerScope: "scope-1", threadId: "thread-B" });
    assert.equal(pendingCalls[0].signal.aborted, true, "切会话必须立即 abort 旧会话 turnIndex 请求");
    assert.equal(pendingCalls.length, 2);
    assert.equal(pendingCalls[1].id, "thread-B");

    pendingCalls[0].resolve({
      ok: true,
      entries: Array.from({ length: 5 }, (_, i) => ({ turnSeq: i, turnId: `stale-${i}`, role: "user", userPreview: `旧会话 ${i}` })),
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(driver.getState().entries.length, 0, "旧会话晚到结果绝不得污染新会话");

    // 3) 新会话返回 4 条 -> 正常更新
    pendingCalls[1].resolve({
      ok: true,
      entries: Array.from({ length: 4 }, (_, i) => ({ turnSeq: i, turnId: `fresh-${i}`, role: "user", userPreview: `新会话 ${i}` })),
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(
      driver.getState().entries.map(item => item.turnId),
      ["fresh-0", "fresh-1", "fresh-2", "fresh-3"],
    );

    // 4) 变更授权 scope-2 -> 立即清空并不复用 scope-1 缓存
    driver.sync({ isDesktopMain: true, enabled: true, leftGutterPx: 80, ownerScope: "scope-2", threadId: "thread-B" });
    assert.equal(pendingCalls.length, 3);
    assert.equal(driver.getState().entries.length, 0);

    // 5) 留白缩窄至 < 48px 隐藏 -> 立即 abort 在途 turnIndex 请求并通知外层不可用
    assert.equal(pendingCalls[2].signal.aborted, false);
    driver.sync({ isDesktopMain: true, enabled: true, leftGutterPx: 24, ownerScope: "scope-2", threadId: "thread-B" });
    assert.equal(pendingCalls[2].signal.aborted, true, "导航栏因留白不足（<48px）隐藏时必须立即 abort 在途 turnIndex 请求");
    assert.equal(visibilityChanges.at(-1), false);
  } finally {
    driver.dispose();
  }
});
