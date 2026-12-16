// 手动未读 / 已读防反冲协议回归测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）。
// 注：原基线中依赖已删除旧 Vanilla 视图辅助（user-content.js::markVisibleThreadRead 与 ui/icons.js::icon SVG）的少量断言已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";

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
  addDualMock(mocks, "conversation/event-sync", { scheduleSidebarRefresh: noop });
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
  addDualMock(mocks, "session/instances", { enabledInstanceIds: () => ["codex:local"] });
  addDualMock(mocks, "session/related", { retireNativeSideThreads: asyncNoop });
  addDualMock(mocks, "session/thread-cache", { readScope: () => "scope", threadDisplayKey: () => "", threadDisplays: new Map() });
  addDualMock(mocks, "session/thread-display", { rememberBackgroundThreadDisplay: noop });
  addDualMock(mocks, "session/shell-hooks", { sessionMenu: { markSideThreadRead: noop, invalidate: () => false }, sessionTools: null });
  addDualMock(mocks, "sidebar/deletion-state", { threadDeleted: () => false });
  addDualMock(mocks, "sidebar/thread-deletion", { applyThreadDeletion: noop });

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
    assert.equal(listState.sidebarDeferredReadRefreshIds.has("thread-other"), true);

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
