import assert from "node:assert/strict";
import test from "node:test";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";
import { cleanupStack, localPage } from "./harness-ui-state/fixtures.mjs";
import { moduleLoader } from "./harness-ui-state/modules.mjs";

const noop = () => {};
const asyncNoop = async () => {};
const registerCleanup = cleanupStack();
const loadFixture = moduleLoader(createHarnessModuleLoader, registerCleanup);

const SIDEBAR_ACTION_PLAIN_MOCKS = [
  "dialog",
  "popup",
  "button",
  "clipboard",
  "openIn",
  "quotesSelection",
  "drafts",
  "shared",
  "relatedState",
  "shellState",
  "deletionState",
];

const EVENTS_PLAIN_MOCKS = [
  "approvalRequests",
  "approvalState",
  "channels",
  "compaction",
  "connection",
  "connectionState",
  "diagnostics",
  "eventSync",
  "historyState",
  "liveStore",
  "messageEdit",
  "modelCatalog",
  "notice",
  "optionsState",
  "pendingState",
  "receiptContext",
  "receiptRegistry",
  "related",
  "relatedState",
  "scheduledMessage",
  "sendState",
  "sentDisplay",
  "skills",
  "stores",
  "streamPacer",
  "subagents",
  "threadCache",
  "transcript",
];

function visiblePage() {
  const page = localPage();
  page.document.hidden = false;
  page.document.createElement = tag => ({ tagName: tag, className: "", innerHTML: "", dataset: {}, setAttribute: noop, append: noop });
  return page;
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
  const plain = captureNotices ? SIDEBAR_ACTION_PLAIN_MOCKS : [...SIDEBAR_ACTION_PLAIN_MOCKS, "notice"];
  const loader = loadFixture(
    plain,
    {
      paneRegistry: { getMainConversationPane: () => mainPane, readMainSessionState: () => mainPane.state },
      instances: { enabledInstanceIds: () => enabledInstances },
      ...(captureNotices ? { notice: { notice: (msg, err) => notices.push({ msg, err }) } } : {}),
    },
    visiblePage(),
  );
  const [stateCore, actionsCore, capabilitiesMod, listState, actionsMod, userContentMod, iconsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/sidebar/actions.js"),
    loader.importModule("features/messages/user-content.js"),
    loader.importModule("ui/icons.js"),
  ]);
  seedConnectedSession(stateCore, sidebar, deviceId);
  registerDefaultActions(actionsCore, { mutate, renderSidebar: onRender });
  const scope = capabilitiesMod.privateInputScope(stateCore.session);
  return { sidebar, paneThread, mainPane, notices, scope, stateCore, capabilitiesMod, listState, actionsMod, userContentMod, iconsMod };
}

async function createEventsEnv({ threadId, deviceId, paneExtra = {}, onDispatch = null }) {
  const sidebar = makeSidebarData(threadId);
  const paneThread = { id: threadId, hasUnreadTurn: false, ...paneExtra };
  const mainPane = makeMainPane(threadId, paneThread);
  const loader = loadFixture(
    EVENTS_PLAIN_MOCKS,
    {
      paneRegistry: {
        getMainConversationPane: () => mainPane,
        readMainSessionState: () => mainPane.state,
        ...(onDispatch ? { dispatchToSubscribedPanes: onDispatch } : {}),
      },
      instances: { enabledInstanceIds: () => ["codex:local"] },
    },
    visiblePage(),
  );
  const [stateCore, actionsCore, capabilitiesMod, listState, eventsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/conversation/events.js"),
  ]);
  seedConnectedSession(stateCore, sidebar, deviceId);
  registerDefaultActions(actionsCore);
  const scope = capabilitiesMod.privateInputScope(stateCore.session);
  return { sidebar, paneThread, mainPane, scope, listState, eventsMod };
}

test("threadMenuOptions 按固定顺序渲染对称“标记为未读 / 标记为已读”，并在执行中/等待态隐藏、删除中禁用", async () => {
  const loader = loadFixture([], {}, visiblePage());
  const { threadMenuOptions } = await loader.importModule("features/sidebar/list.js");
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
});

test("list-state 本地标未读同步优先事项、移出可清除名单、角标 +1，且新轮次开始自动清未读", async () => {
  const sidebar = makeSidebarData("thread-u1");
  const loader = loadFixture([], { instances: { enabledInstanceIds: () => ["codex:local"] } }, visiblePage());
  const [stateCore, listState] = await Promise.all([loader.importModule("core/state.js"), loader.importModule("features/sidebar/list-state.js")]);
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
});

test("当前打开会话标未读后拦截被动自动已读反冲，仅再次点击、右键标已读或授权清理后解除", async () => {
  const mutations = [];
  let renderCount = 0;
  let failNextMarkUnread = false;
  const { sidebar, paneThread, notices, scope, capabilitiesMod, listState, actionsMod, userContentMod } = await createSidebarActionEnv({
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

  // 3) 模拟全部被动自动已读路径（loadSidebar / reloadThread / 切回前台 / 滚回底部）：一律被 hold 静默拦截！
  mutations.length = 0;
  await userContentMod.markVisibleThreadRead("thread-active-view");
  await userContentMod.markVisibleThreadRead("thread-active-view", { opened: true });
  assert.deepEqual(mutations, [], "被动自动已读路径不得反冲当前打开会话的手动未读");
  assert.equal(sidebar.recent[0].hasUnreadTurn, true);

  // 4) 模拟再次主动点击当前侧栏行（clearManualUnreadHold: true）：解除保护并提交 markRead 清除蓝点。
  await userContentMod.markVisibleThreadRead("thread-active-view", { opened: true, clearManualUnreadHold: true });
  assert.deepEqual(mutations, [{ action: "markRead", payload: { threadId: "thread-active-view" } }]);
  assert.equal(listState.isManualUnreadHeld("thread-active-view", scope), false);
  assert.equal(sidebar.recent[0].hasUnreadTurn, false);
  assert.equal(paneThread.hasUnreadTurn, false);

  // 5) 非当前打开的未读会话右键点“标记为已读”：无需切换会话即可直接提交 markRead 并消除蓝点。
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

  // 6) 切换授权 / 登出清理全部手动未读保护。
  listState.holdManualUnread("thread-active-view", scope);
  assert.equal(listState.isManualUnreadHeld("thread-active-view", scopeB), false, "不同授权的保护必须互相隔离");
  listState.clearAllManualUnreadHolds();
  assert.equal(listState.isManualUnreadHeld("thread-active-view", scope), false);
  listState.cancelSidebarReadSuppression("thread-active-view");
  listState.cancelSidebarReadSuppression("thread-other");
});

test("跨窗口收到 remote/sidebarChanged(reason: unread / read) 同步防反冲保护、蓝点与原生 firstUnread=null 拦截", async () => {
  const { sidebar, paneThread, scope, listState, eventsMod } = await createEventsEnv({
    threadId: "thread-sync-1",
    deviceId: "dev-win-a",
  });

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
});

test("定向审查回归（P0-1 / P1-5 / P2-1）：外部占用主会话放行标未读/已读、穿透占用隐藏执行/等待态、并按目标后端拦截离线点击", async () => {
  const mutations = [];
  const { sidebar, stateCore, capabilitiesMod, listState, actionsMod } = await createSidebarActionEnv({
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
});

test("定向审查回归（P0-2 / P1-1 / P1-3 / P1-4 / P1-6）：作废慢 loadSidebar、拦截迟到 markRead 反冲、失败不拆 hold 及发消息统一清未读", async () => {
  let resolveSlowRead;
  let failRead = false;
  let aborted = false;
  const { sidebar, paneThread, mainPane, scope, listState, actionsMod, userContentMod, iconsMod } = await createSidebarActionEnv({
    threadId: "thread-race-1",
    deviceId: "dev-race",
    paneExtra: { hasUnreadTurn: true },
    mutate: async action => {
      if (action === "markRead") {
        if (failRead) throw new Error("网络临时中断");
        return new Promise(resolve => {
          resolveSlowRead = () => resolve({ ok: true, threadId: "thread-race-1" });
        });
      }
      return { ok: true, threadId: "thread-race-1", changed: true };
    },
  });

  // P0-2：本地标未读递增 sidebarVersion 并中止在途旧 sidebarRequest。
  const prevVersion = listState.sidebarVersion;
  listState.setSidebarRequest({ controller: { abort: () => (aborted = true) } });
  listState.markSidebarThreadUnreadLocally("thread-race-1", sidebar);
  assert.equal(aborted, true, "标未读必须中止更早发起的在途侧栏请求");
  assert.ok(listState.sidebarVersion > prevVersion, "标未读必须递增 sidebarVersion 淘汰旧快照");

  // P1-3：在途自动 markRead 飞行期间用户点“标记为未读”，迟到回执不得抹掉刚标好的蓝点。
  listState.clearManualUnreadHold("thread-race-1", scope);
  const inFlightRead = userContentMod.markVisibleThreadRead("thread-race-1", { opened: true });
  await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: true });
  resolveSlowRead();
  await inFlightRead;
  assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), true);
  assert.equal(sidebar.recent[0].hasUnreadTurn, true, "迟到的旧 markRead 回执不得反冲新标未读");
  assert.equal(paneThread.hasUnreadTurn, true);

  // P1-4：右键标已读与显式再点失败时均不得提前拆除 manualUnreadHold。
  failRead = true;
  await actionsMod.toggleSidebarThreadUnread(sidebar.recent[0], { markUnread: false });
  assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), true, "右键标已读失败不得拆除原保护");
  await assert.rejects(() => userContentMod.markVisibleThreadRead("thread-race-1", { opened: true, clearManualUnreadHold: true }));
  assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), true, "显式再点失败不得拆除原保护");

  // P1-6：clearThreadUnreadAfterSend 统一解除 hold 并清本地蓝点与面板未读。
  const cleared = listState.clearThreadUnreadAfterSend("thread-race-1", { scope, pane: mainPane });
  assert.equal(cleared, true);
  assert.equal(listState.isManualUnreadHeld("thread-race-1", scope), false);
  assert.equal(sidebar.recent[0].hasUnreadTurn, false);
  assert.equal(paneThread.hasUnreadTurn, false);

  // P1-1：markUnread / markRead 与 chatMore 共用 r=9 精准气泡弧，避免弦长超直径导致的裁切与折角。
  const unreadSvg = String(iconsMod.icon("markUnread")?.innerHTML || "");
  const readSvg = String(iconsMod.icon("markRead")?.innerHTML || "");
  assert.match(unreadSvg, /M12 3a9 9 0 0 0-7\.8 13\.5L3 21l4\.5-1\.2A9 9 0 0 0 21 12/);
  assert.match(readSvg, /M12 3a9 9 0 0 0-7\.8 13\.5L3 21l4\.5-1\.2A9 9 0 1 0 12 3Z/);
  listState.cancelSidebarReadSuppression("thread-race-1");
});

test("定向审查回归（P1-2）：Codex 原生 firstUnread=null 在 hold 期间不得流入 dispatchToSubscribedPanes 覆写主面板未读", async () => {
  const dispatchedEvents = [];
  const { scope, listState, eventsMod } = await createEventsEnv({
    threadId: "thread-pane-hold",
    deviceId: "dev-hold",
    paneExtra: { hasUnreadTurn: true },
    onDispatch: (id, payload) => dispatchedEvents.push({ id, payload }),
  });

  listState.holdManualUnread("thread-pane-hold", scope);
  eventsMod.receive({
    method: "thread/readState/changed",
    params: { threadId: "thread-pane-hold", readState: { firstUnread: null, revision: "r9" } },
  });
  assert.equal(dispatchedEvents.length, 0, "hold 期间原生 firstUnread=null 不得派发给订阅面板覆写 state.thread.hasUnreadTurn");
});

test("runWithSidebarReadSuppression 与 createDeferredSidebarReload 表驱动：scope 守卫、错误传播与 5 秒后台补拉", async () => {
  const scheduledTimers = [];
  const reloadCalls = [];
  let sidebarValue = {
    recentPriorityIds: ["t-1"],
    recentPriorityClearableIds: [],
  };
  const loader = loadFixture(
    ["backgroundTasks", "capabilities"],
    {
      coreState: { getSidebar: () => sidebarValue },
    },
    {
      document: { hidden: false },
      setTimeout: fn => {
        scheduledTimers.push(fn);
        return scheduledTimers.length;
      },
      clearTimeout: noop,
    },
  );
  const listState = await loader.importModule("features/sidebar/list-state.js");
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
});
