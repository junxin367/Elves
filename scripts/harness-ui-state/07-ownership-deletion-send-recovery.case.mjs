import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { visibleTaskTurn } from "../../assets/harness/background-tasks.js";
import {
  deferred,
  jsonResponse,
  nodeVm,
  remoteSource,
  sourceSection,
  storage,
  vm,
  wiredVm,
  workspaceOpenInSource,
} from "./shared-core.mjs";
import {
  cachedControlsHarness,
  installUnifiedModelMenuHarness,
  lifecycle,
  localInputFixtures,
  queueReloadHarness,
  sendRecoveryHarness,
  sentDisplayWindowHarness,
  sideCreationNavigationHarness,
  transportClient,
} from "./shared-harnesses.mjs";

// [M1 VM 迁移] 原 7 条切片旧 history.js:reloadThread / threadRequest.again / historyRequest 的测试已改写为单源行为测试，
// 见 scripts/session-model.test.mjs 中“[M1] 单源 reloadSessionThread...”与“[M1] 单源 abortReads...”用例。
function installMessageResetHarness(context) {
  Object.assign(context, {
    messageImageRefreshes: new Map(), composerScroll: null, clearPendingFeedbackTimer() {},
    stopActivityTimer() {}, finishQueueDrag() {}, cancelAnimationFrame() {},
    clearTaskPanel() {},
    historyController: new AbortController(), historyRequest: {},
    selectionController: new AbortController(), historyLoadFrame: null, messageFrame: null,
    renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(), partialItems: new Set(),
  });
  vm.runInContext(sourceSection("function resetMessages()", "function rememberTranscript("), context);
}


function threadOwnershipHarness({ claude = false, remote = false, legacyServer = false } = {}) {
  const focusCalls = [], notices = [], reads = [], confirms = [], calls = [];
  let resolveRead, rejectRead, resolveApi, rejectApi, confirmAnswer = true;
  const makeNode = () => ({ hidden: false, disabled: false, textContent: "", attributes: {},
    classList: { toggle() {}, remove() {} }, setAttribute(key, value) { this.attributes[key] = value; } });
  const nodes = new Map([".workspace", "#composer", "#thread-ownership", "#thread-ownership-retry",
    "#thread-ownership-release", "#side-thread-expired", "#open-sidebar", "#connection-state", "#open-session-tools",
    "#related-session-back", "#pending-area", "#prompt"].map(key => [key, makeNode()]));
  const draft = { text: "保留未发送草稿", attachments: [{ name: "kept.png" }] };
  const queue = [{ id: "queued", text: "保留排队消息" }];
  const context = {
    selectedId: "owned", selectionToken: "selection-a", nativeConnectionVersion: 4, scope: "device-a",
    // remote 只改变传输类型：用户要求网页、手机和 Android 与本机客户端一样提供“关闭其他占用”；
    // legacyServer 模拟尚未声明该能力的旧后台（如 Android 内置网页比服务端新）。
    session: { readOnly: false, transport: remote ? "remote" : "desktop",
      capabilities: legacyServer ? {} : { releaseExternalHolders: true } },
    thread: claude
      ? { id: "owned", backend: "claude", externalWriter: true, readOnly: true,
        externalHolders: [{ pid: 4242, kind: "interactive", entrypoint: "cli" },
          { pid: 4300, kind: "bg", entrypoint: "cli" }] }
      : { id: "owned", backend: "codex", externalWriter: true, readOnly: true },
    confirmAction: async (...args) => { confirms.push(args); return confirmAnswer; },
    api: (path, body, id) => {
      calls.push({ path, body, id });
      return new Promise((resolve, reject) => { resolveApi = resolve; rejectApi = reject; });
    },
    randomId: () => "request-1", validateRemoteReceipt: value => value,
    relatedSessionView: null, relatedThreadViews: new Map(), relatedBackPending: false,
    connected: true, pageLeaving: false, document: { hidden: false }, expired: false,
    threadOwnershipRetry: null, draft, queue,
    privateInputScope: () => context.scope, normalizeRelatedView: value => value,
    sideThreadExpired: () => context.expired, validRelatedThreadId: () => true,
    syncSideThreadPresence() {}, syncRelatedModelDisplay() {}, syncSideThreadUnread() {},
    scheduleRelatedSessionCheck() {}, syncRelatedSidebarLayout: null, sessionMenu: null,
    $: key => nodes.get(key), notice: (message, error) => notices.push({ message, error }),
    setThreadOwnershipRetry: value => { context.threadOwnershipRetry = value; },
    reloadThread() {
      reads.push(context.selectedId);
      return new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    }
  };
  nodes.get("#prompt").value = draft.text;
  nodes.get("#prompt").disabled = true;
  nodes.get("#prompt").focus = options => focusCalls.push(options);
  vm.createContext(context);
  vm.runInContext([
    sourceSection("function threadOwnedElsewhere(", "function threadActionReadOnly("),
    sourceSection("function syncRelatedSessionLayout()", "function finishRelatedSessionExit("),
    `(() => {
      let ownershipOp = null;
      const ownershipRetryBtn = $("#thread-ownership-retry");
      const ownershipReleaseBtn = $("#thread-ownership-release");
      const prompt = $("#prompt");
      const pane = {
        get bindingEpoch() { return selectionVersion; },
        get bindingToken() { return selectionToken; },
        reloadThread: () => reloadThread(),
      };
      const currentThreadId = () => selectedId;
      const activeThread = () => thread;
      const currentScope = () => privateInputScope();
      const isScopeValid = () => true, isDisposed = () => false, isReadOnly = () => threadReadOnly();
      const updateComposer = () => {};
      const focusPromptEndIfAllowed = () => { prompt.focus({ preventScroll: true }); return true; };
      ${sourceSection("  function syncOwnershipButtons() {", "  async function sendSessionMessage() {")}
      globalThis.renderThreadOwnership = syncOwnershipButtons;
      globalThis.retryThreadOwnership = retryOwnership;
      globalThis.releaseThreadHolders = releaseOwnership;
    })();`,
  ].join("\n"), context);
  context.syncRelatedSessionLayout(); context.renderThreadOwnership();
  return { context, nodes, focusCalls, notices, reads, draft, queue, confirms, calls,
    answer(value) { confirmAnswer = value; },
    respond(value) { resolveApi(value); }, fail(error) { rejectApi(error); },
    resolve() { resolveRead(); }, reject(error) { rejectRead(error); },
    release() {
      context.thread = { ...context.thread, externalWriter: false, readOnly: false, externalHolders: undefined };
      nodes.get("#prompt").disabled = false;
      context.syncRelatedSessionLayout();
    }
  };
}


test("其他 Codex 持有时原编辑器隐藏，提示仅提供重试且保留草稿和队列", () => {
  const h = threadOwnershipHarness();
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#thread-ownership").hidden, false);
  assert.equal(h.context.threadReadOnly(), true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.context.draft, h.draft); assert.equal(h.context.queue, h.queue);
  const composerSrc = remoteSource.moduleText("features/composer/session-composer.js");
  assert.match(composerSrc, /composerDockStage\.append\(approvalArea,\s*composerContext\)/);
  assert.match(composerSrc, /composerAnchor\.append\(\s*expiredBanner,\s*ownershipBanner,\s*form,/);
  assert.match(composerSrc, /ownershipBanner\.id\s*=\s*"thread-ownership"/, "占用提示在统一 session-composer 中挂于 composerAnchor");
  const banner = sourceSection('  const ownershipBanner = element("div", "thread-ownership-banner");', '  const skillMenuId =');
  assert.match(banner, /"已在另一个应用中打开"/);
  assert.match(banner, /请先在那边关闭会话，才能在这里继续。/);
  assert.match(banner, /ownershipRetryBtn/);
  assert.ok(banner.indexOf("ownershipRetryBtn") < banner.indexOf("ownershipReleaseBtn"),
    "“关闭其他占用”排在重试按钮右侧");
  assert.match(banner, /ownershipReleaseBtn\.hidden\s*=\s*true/, "默认隐藏，由服务端能力决定是否显示");
  assert.doesNotMatch(banner, /fork|分叉/);
  h.context.thread = { id: "another", backend: "codex", externalWriter: true, readOnly: true };
  assert.equal(h.context.threadOwnedElsewhere(), false, "其他会话的状态不能隐藏当前编辑器");
  h.context.thread = { id: "owned", backend: "claude", externalWriter: true };
  assert.equal(h.context.threadOwnedElsewhere(), true, "Claude 会话被别的应用持有时同样原位提示");
  h.context.thread = { id: "owned", backend: "claude", externalWriter: false };
  assert.equal(h.context.threadOwnedElsewhere(), false, "服务端未报告占用时不显示提示");
});


test("外部占用与单会话局部只读均仅限制当前会话，新建及侧栏菜单仅遵守设备只读和离线限制", () => {
  const h = threadOwnershipHarness(), newChat = { disabled: true }, rowMenu = { disabled: true };
  h.nodes.set("#new-chat", newChat); h.context.sidebarBusy = false;
  h.context.document.querySelectorAll = () => [rowMenu];
  const apply = () => vm.runInContext(
    `(() => {\n${sourceSection('        const newChatBtn = $("#new-chat");', '        fitPopup();')}\n})();`, h.context);
  apply(); assert.equal(newChat.disabled, false); assert.equal(rowMenu.disabled, false);
  h.context.session.readOnly = true; apply();
  assert.equal(newChat.disabled, true); assert.equal(rowMenu.disabled, true);
  h.context.session.readOnly = false; h.context.connected = false; apply();
  assert.equal(newChat.disabled, true); assert.equal(rowMenu.disabled, true);
  // 非外部占用的单会话局部只读（如子智能体、缺失会话、已过期临时侧边）也不得连坐禁用全局新建和侧栏行菜单。
  h.context.connected = true; h.context.thread.externalWriter = false; apply();
  assert.equal(newChat.disabled, false); assert.equal(rowMenu.disabled, false);
});


test("占用重试只核对一次，仍被持有时保留提示和原输入", async () => {
  const h = threadOwnershipHarness(), retry = h.nodes.get("#thread-ownership-retry");
  const pending = h.context.retryThreadOwnership();
  assert.equal(retry.disabled, true); assert.equal(retry.attributes["aria-busy"], "true");
  assert.equal(retry.textContent, "重试中…");
  await h.context.retryThreadOwnership();
  assert.deepEqual(h.reads, ["owned"]);
  h.resolve(); await pending;
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(retry.disabled, false); assert.equal(retry.textContent, "重试");
  assert.equal(retry.attributes["aria-busy"], "false");
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.focusCalls, []); assert.deepEqual(h.notices, []);
});


test("确认外部锁释放后恢复原编辑器，手动重试可继续原草稿", async () => {
  const h = threadOwnershipHarness(), pending = h.context.retryThreadOwnership();
  h.release(); h.resolve(); await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.nodes.get("#thread-ownership").hidden, true);
  assert.equal(h.context.threadReadOnly(), false);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.context.queue, h.queue);
  assert.deepEqual(h.focusCalls.map(options => options.preventScroll), [true]);
});


test("Claude 会话在本机客户端、网页、手机和 Android 上都提供“关闭其他占用”，Codex 和旧后台只有重试", () => {
  const claude = threadOwnershipHarness({ claude: true }).nodes;
  const release = claude.get("#thread-ownership-release");
  assert.equal(release.hidden, false);
  assert.equal(release.textContent, "关闭其他占用");
  assert.equal(claude.get("#thread-ownership-retry").hidden, false);
  assert.equal(threadOwnershipHarness().nodes.get("#thread-ownership-release").hidden, true, "Codex 的占用提示仍只有重试");
  const remote = threadOwnershipHarness({ claude: true, remote: true }).nodes;
  assert.equal(remote.get("#thread-ownership-release").hidden, false, "远程网页、手机和 Android 与本机客户端一样显示");
  assert.equal(remote.get("#thread-ownership-release").textContent, "关闭其他占用");
  assert.equal(threadOwnershipHarness({ claude: true, legacyServer: true }).nodes.get("#thread-ownership-release").hidden, true,
    "旧后台没有声明该能力，不显示一个会 404 的按钮");
  const readOnly = threadOwnershipHarness({ claude: true });
  readOnly.context.session.readOnly = true; readOnly.context.renderThreadOwnership();
  assert.equal(readOnly.nodes.get("#thread-ownership-release").hidden, true, "设备只读授权时不能结束别的进程");
});


test("远程网页、手机和 Android 点“关闭其他占用”与本机客户端提交同一个请求并恢复输入", async () => {
  const h = threadOwnershipHarness({ claude: true, remote: true });
  const pending = h.context.releaseThreadHolders();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.confirms.length, 1, "同样先弹出危险确认");
  assert.equal(h.confirms[0][3], true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/action/releaseExternalHolders");
  assert.deepEqual({ ...h.calls[0].body }, { threadId: "owned" });
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.reads, ["owned"]);
  h.release(); h.resolve(); await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.notices.at(-1).message, "已关闭其他占用，可以继续使用这个会话。");
});


test("关闭其他占用：弹窗写明占用进程，确认后由服务端结束并恢复编辑器，期间不重复提交", async () => {
  const h = threadOwnershipHarness({ claude: true }), release = h.nodes.get("#thread-ownership-release");
  const pending = h.context.releaseThreadHolders();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.confirms.length, 1);
  const [title, message, action, danger] = h.confirms[0];
  assert.equal(title, "关闭其他占用"); assert.equal(action, "关闭其他占用");
  assert.equal(danger, true, "结束别的应用的进程必须使用危险确认");
  assert.match(message, /2 个进程/);
  assert.match(message, /终端里打开的 claude（PID 4242）/);
  assert.match(message, /后台任务（旧版 Elves 或 claude --bg 启动，PID 4300）/);
  assert.match(message, /正在执行的任务会被中断/);
  assert.match(message, /Elves 自己的会话进程不受影响/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/action/releaseExternalHolders");
  assert.deepEqual(Object.keys(h.calls[0].body), ["threadId"], "只提交会话标识，要结束哪些进程由服务端核对");
  assert.equal(h.calls[0].body.threadId, "owned"); assert.equal(h.calls[0].id, "request-1");
  // 处理中：两个按钮都禁用，只有发起的按钮显示处理中，保留原宽度由样式负责。
  assert.equal(release.disabled, true); assert.equal(release.textContent, "关闭中…");
  assert.equal(release.attributes["aria-busy"], "true");
  const retry = h.nodes.get("#thread-ownership-retry");
  assert.equal(retry.disabled, true); assert.equal(retry.textContent, "重试");
  await h.context.releaseThreadHolders(); await h.context.retryThreadOwnership();
  assert.equal(h.calls.length, 1, "进行中再次点击不重复提交");
  assert.deepEqual(h.reads, []);
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 2 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.reads, ["owned"], "服务端确认后重新读取会话，由服务端判定是否仍被占用");
  h.release(); h.resolve(); await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.nodes.get("#thread-ownership").hidden, true);
  assert.equal(h.notices.at(-1).message, "已关闭其他占用，可以继续使用这个会话。");
  assert.equal(h.notices.at(-1).error, undefined);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text, "草稿原样保留");
  assert.equal(h.context.queue, h.queue);
  assert.deepEqual(h.focusCalls.map(options => options.preventScroll), [true]);
  assert.equal(release.disabled, false); assert.equal(release.attributes["aria-busy"], "false");
});


test("取消关闭其他占用不发请求，会话仍被占用时给出提示并保留输入", async () => {
  const h = threadOwnershipHarness({ claude: true });
  h.answer(false);
  await h.context.releaseThreadHolders();
  assert.equal(h.confirms.length, 1); assert.deepEqual(h.calls, []); assert.deepEqual(h.notices, []);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  h.answer(true);
  const pending = h.context.releaseThreadHolders();
  await new Promise(resolve => setImmediate(resolve));
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  h.resolve(); await pending;
  assert.match(h.notices.at(-1).message, /仍被占用/); assert.equal(h.notices.at(-1).error, true);
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.focusCalls, []);
});


test("服务端拒绝关闭其他占用时说明原因、重新读取实际占用并保留提示和输入", async () => {
  const h = threadOwnershipHarness({ claude: true });
  const pending = h.context.releaseThreadHolders();
  await new Promise(resolve => setImmediate(resolve));
  h.respond({ requestId: "request-1", state: "failed", result: { ok: false, code: 409,
    message: "仍有 1 个进程没有退出，未能关闭其他占用" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.reads, ["owned"], "失败时可能已有部分进程退出，重新读取让提示反映实际占用");
  h.resolve(); await pending;
  assert.deepEqual(h.notices, [{ message: "关闭其他占用失败：仍有 1 个进程没有退出，未能关闭其他占用", error: true }]);
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用");
});


test("关闭其他占用成功后重新读取会话失败时，不报成关闭失败", async () => {
  const h = threadOwnershipHarness({ claude: true }), pending = h.context.releaseThreadHolders();
  await new Promise(resolve => setImmediate(resolve));
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 2 } });
  await new Promise(resolve => setImmediate(resolve));
  h.reject(new Error("网络中断")); await pending;
  assert.deepEqual(h.notices, [{ message: "已关闭其他占用，但重新读取会话失败：网络中断，请点“重试”核对。", error: true }]);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用");
});


test("确认弹窗期间切换会话或连接后，旧确认不会结束别的会话的占用", async () => {
  for (const change of ["selectedId", "selectionToken", "scope", "nativeConnectionVersion"]) {
    const h = threadOwnershipHarness({ claude: true }), pending = h.context.releaseThreadHolders();
    h.context[change] = change === "nativeConnectionVersion" ? 5 : "changed";
    await pending;
    assert.deepEqual(h.calls, [], change);
    assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用", change);
  }
});


test("会话被其他应用占用时只限制输入：关闭其他占用可提交，设备只读和子代理仍拒绝", () => {
  const context = vm.createContext({
    selectedId: "owned", session: { readOnly: false }, thread: { id: "owned", externalWriter: true, readOnly: true },
    relatedSessionView: null, relatedThreadViews: new Map(), normalizeRelatedView: value => value || null
  });
  vm.runInContext(sourceSection("function threadOwnedElsewhere(", "function threadReadOnlyMessage("), context);
  assert.equal(context.threadActionReadOnly("send"), true, "占用中仍不能发送");
  assert.equal(context.threadActionReadOnly("releaseExternalHolders"), false);
  assert.equal(context.threadReadOnlyApartFromOwnership(), false);
  context.session.readOnly = true;
  assert.equal(context.threadActionReadOnly("releaseExternalHolders"), true, "设备只读授权不能结束别的进程");
  context.session.readOnly = false;
  context.thread = { id: "owned", externalWriter: true, readOnly: true, viewKind: "subagent" };
  assert.equal(context.threadActionReadOnly("releaseExternalHolders"), true);
  context.thread = { id: "owned", externalWriter: false, readOnly: true };
  assert.equal(context.threadReadOnlyApartFromOwnership(), true, "并非因占用而只读时不放行");
});


test("Open in 不因会话被其他应用占用而隐藏，设备只读和子代理仍隐藏", () => {
  const item = { id: "main", instanceId: "claude:wsl:fixture", wslDistribution: "claude-test", wslUser: "junes", cwd: "E:\\code" };
  const context = rawVm.createContext({
    window: { __TAURI__: { core: { invoke() {} } } }, pageLeaving: false, creating: false,
    selectedId: "main", nativeConnectionVersion: 1,
    session: { transport: "desktop", readOnly: false, capabilities: { workspaceOpenIn: true } },
    thread: { ...item, externalWriter: true, readOnly: true },
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    relatedSessionView: null, relatedThreadViews: new Map(), normalizeRelatedView: value => value || null,
    workspaceSidePanel: false, privateInputScope: () => "scope"
  });
  wiredVm.runInContext(
    sourceSection("function threadOwnedElsewhere(", "function threadReadOnlyMessage(").replace(/^export /gm, "")
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
      workspaceOpenInSource.indexOf("export function applicationIcon(")).replace(/^export /gm, "")
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
      .replace(/^export /gm, ""), context);
  assert.equal(context.threadReadOnly(), true, "占用时会话本身仍是只读");
  assert.equal(context.clientOpenInContext()?.wslInstance, true, "顶部 Open in 入口保留");
  assert.ok(context.threadOpenInMenu(item), "会话右键菜单里的打开方式保留");
  context.session.readOnly = true;
  assert.equal(context.clientOpenInContext(), null, "设备只读授权时仍不提供");
  context.session.readOnly = false; context.thread.viewKind = "subagent";
  assert.equal(context.clientOpenInContext(), null, "子代理阅读页仍不提供");
  context.thread = { ...item, externalWriter: false, readOnly: true };
  assert.equal(context.clientOpenInContext(), null, "并非因占用而只读的会话仍不提供");
});


test("占用检查失败保留提示与输入，离线不发起重试", async () => {
  const h = threadOwnershipHarness(), pending = h.context.retryThreadOwnership();
  h.reject(new Error("读取失败")); await pending;
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.notices, [{ message: "检查会话占用失败：读取失败", error: true }]);
  h.context.connected = false; h.context.renderThreadOwnership();
  assert.equal(h.nodes.get("#thread-ownership-retry").disabled, true);
  await h.context.retryThreadOwnership(); assert.deepEqual(h.reads, ["owned"]);
});


for (const change of ["selectedId", "selectionToken", "scope", "nativeConnectionVersion"])
  test(`切换${change}后迟到的占用重试不抢焦点、不清理草稿`, async () => {
    const h = threadOwnershipHarness(), pending = h.context.retryThreadOwnership();
    h.context[change] = change === "nativeConnectionVersion" ? 5 : "changed";
    h.release(); h.resolve(); await pending;
    assert.deepEqual(h.focusCalls, []);
    assert.deepEqual(h.notices, []);
    assert.equal(h.context.queue, h.queue);
    assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  });


// 摘自 119 的 closed-test-probe.json；测试不依赖本机 dist 取证目录。
const expiredSideProbe = {
  threadId: "01a19a9a-0435-70b1-b979-e041ed4e25ed",
  thread: { code: -32600, message: "thread not loaded: 01a19a9a-0435-70b1-b979-e041ed4e25ed" },
};


// [M1 VM 迁移] 原 10 条切片旧 history.js:readHistoryPage / reloadThread 的侧边过期与缺失归属测试已改写为单源行为测试，
// 见 scripts/session-model.test.mjs“[M1] 单源侧边过期与缺失错误归属矩阵...”与 scripts/conversation-pane-parity.test.mjs Suite 8。

test("过期侧边阅读后提交已读，清除父会话蓝点并保留其它侧边未读", async () => {
  const acknowledgements = [], timers = [];
  const transport = transportClient(({ path, options }) => {
    acknowledgements.push({ action: path.split("/").at(-1), payload: JSON.parse(options.body) });
    return jsonResponse({ requestId: options.headers.get("Idempotency-Key"),
      state: "completed", result: { ok: true } });
  });
  const parent = { id: "parent", hasUnreadTurn: false, sideThreadAttention: { unread: true } };
  const otherParent = { id: "other-parent", sideThreadAttention: { unread: true } };
  const context = Object.assign(transport.context, {
    session: { device: { id: "device" }, readOnly: false }, selectedId: "side",
    thread: { id: "side", viewKind: "side", readOnly: true, sideThreadExpired: true, hasUnreadTurn: true },
    relatedSessionView: { threadId: "side", kind: "side" }, relatedThreadViews: new Map(),
    normalizeRelatedView: value => value, connected: true, historyInitialized: true, historyError: "",
    transcriptChecking: false, document: { hidden: false }, followMessages: true,
    threadDeletionLocked: () => false, threadDeleted: () => false,
    readMarkRequests: new Map(), recentPrioritySelectionSuppressions: new Set(),
    sidebarReadRefreshSuppressions: new Set(), setTimeout: callback => timers.push(callback),
    selectionVersion: 1, messageVersion: 0, recoveryGeneration: 0, randomId: () => "read-receipt",
    privateInputScope: value => value.device.id, goalComposerAction: () => false,
    sidebar: { recent: [parent, otherParent], pinnedThreads: [], projects: [],
      unreadSideThreads: [{ id: "side", parentThreadId: "parent" },
        { id: "other-side", parentThreadId: "other-parent" }] },
    sessionMenu: { markSideThreadRead() {} }, syncSideThreadUnread() {}, renderSidebar() {}
  });
  vm.runInContext([
    sourceSection("function threadReadOnly(", "function threadReadOnlyMessage("),
    sourceSection("async function mutat", "async functi"),
    sourceSection("function markSidebarThreadReadLocally(", "function sidebarAttentionState("),
    sourceSection("async function markVisibleThreadRead(")
  ].join("\n"), context);
  await context.markVisibleThreadRead();
  assert.equal(acknowledgements.length, 1, "侧边只读不应禁止已读回执");
  assert.equal(acknowledgements[0].action, "markRead");
  assert.equal(acknowledgements[0].payload.threadId, "side");
  assert.equal(transport.calls.length, 1, "已读须通过真实 api 和传输层，不得被中间的只读检查拦截");
  assert.equal(context.thread.hasUnreadTurn, false);
  assert.equal(parent.sideThreadAttention.unread, false);
  assert.equal(otherParent.sideThreadAttention.unread, true);
  assert.deepEqual(context.sidebar.unreadSideThreads.map(item => item.id), ["other-side"]);
  parent.sideThreadAttention.unread = true;
  context.sidebar.unreadSideThreads.push({ id: "side", parentThreadId: "parent" },
    { id: "same-parent-side", parentThreadId: "parent" });
  context.markSidebarThreadReadLocally("side");
  assert.equal(parent.sideThreadAttention.unread, true, "同父会话仍有未读侧边时保留蓝点");
  context.markSidebarThreadReadLocally("same-parent-side");
  assert.equal(parent.sideThreadAttention.unread, false);
  context.session.readOnly = true;
  await context.markVisibleThreadRead();
  assert.equal(acknowledgements.length, 1, "设备只读授权仍不允许提交已读");
  await assert.rejects(context.mutate("markRead", { threadId: "side" }), error => error.code === 403);
  context.session.readOnly = false;
  await assert.rejects(context.mutate("send", { threadId: "side" }), error => error.code === 403);
  context.thread.viewKind = "subagent";
  await assert.rejects(context.mutate("markRead", { threadId: "side" }), error => error.code === 403);
});


test("显式打开主会话即使历史仍在读取且阅读位置不在底部也提交已读", async () => {
  const acknowledgements = [], timers = [];
  const transport = transportClient(({ path, options }) => {
    acknowledgements.push({ action: path.split("/").at(-1), payload: JSON.parse(options.body) });
    return jsonResponse({ requestId: options.headers.get("Idempotency-Key"),
      state: "completed", result: { ok: true } });
  });
  const context = Object.assign(transport.context, {
    session: { device: { id: "device" }, readOnly: false }, selectedId: "main",
    thread: { id: "main", hasUnreadTurn: true }, connected: true, historyInitialized: false,
    historyError: "最新历史仍在读取", transcriptChecking: true, followMessages: false, document: { hidden: false },
    normalizeRelatedView: value => value, relatedThreadViews: new Map(), relatedSessionView: null,
    threadDeletionLocked: () => false, threadDeleted: () => false,
    readMarkRequests: new Map(), recentPrioritySelectionSuppressions: new Set(),
    sidebarReadRefreshSuppressions: new Set(), setTimeout: callback => timers.push(callback),
    selectionVersion: 1, messageVersion: 0, recoveryGeneration: 0, randomId: () => "read-receipt",
    privateInputScope: value => value.device.id, goalComposerAction: () => false,
    sidebar: { recent: [{ id: "main", hasUnreadTurn: true }], pinnedThreads: [], projects: [],
      unreadSideThreads: [] },
    sessionMenu: { markSideThreadRead() {} }, syncSideThreadUnread() {}, renderSidebar() {}
  });
  vm.runInContext([
    sourceSection("function threadReadOnly(", "function threadReadOnlyMessage("),
    sourceSection("async function mutat", "async functi"),
    sourceSection("function markSidebarThreadReadLocally(", "function sidebarAttentionState("),
    sourceSection("async function markVisibleThreadRead(")
  ].join("\n"), context);
  await context.markVisibleThreadRead("main", { opened: true });
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].action, "markRead");
  assert.equal(context.thread.hasUnreadTurn, false);
});


function sidebarDeletionHarness() {
  const reply = deferred(), calls = [], notices = [], disk = new Map(), removedDrafts = [];
  const target = { id: "delete-target", title: "本轮删除目标" };
  const control = { id: "control", title: "另一会话" };
  const controlRecord = {
    id: "control-receipt", deviceId: "device-a", threadId: control.id, state: "unknown",
  };
  const context = {
    URLSearchParams, session: { device: { id: "device-a" }, readOnly: false }, connected: true,
    selectedId: control.id, busy: false, stopping: false, sidebarBusy: false,
    pending: null, goalEditPending: null, goalEditDraft: null, recoveryScope: null,
    threadDeletionStorageKey: "elves-thread-deletions",
    threadDeletions: new Map([[JSON.stringify(["device-a", control.id]), controlRecord]]),
    sessionStorage: { setItem: (key, value) => disk.set(key, value) },
    randomId: () => "original-delete-receipt", confirmAction: async () => true,
    mutate: async (action, payload, options) => {
      calls.push({ action, payload, options }); return reply.promise;
    },
    notice: (message, error) => notices.push({ message, error }),
    loadSidebar: async () => { assert.fail("未知或原生已确认的迟到失败不得额外重新读取侧栏"); },
    compactionLocked: () => false, queuedActionBusy: new Set(), queuedEditChecks: new Set(),
    drafts: new Map([[target.id, "删除目标草稿"], [control.id, "另一会话草稿"]]),
    skillDrafts: new Map(), attachmentDrafts: new Map(), goalDrafts: new Map(),
    persistInputDraft: async (id, remove) => { removedDrafts.push({ id, remove }); },
    transcriptCache: { remove() {} }, threadDisplays: new Map(), threadDisplayKey: id => id,
    readScope: null, sessionMenu: { removeThread() {} }, persistGoalComposerRecoveries: () => true,
    persistQueuedEdits() {}, persistCompactions() {}, cancelPromptOptimization() {},
    persistSmallInputRecoveries() {}, persistQueuedEditDraft: async () => {},
    recentPriorityIds: new Set([target.id, control.id]),
    recentPriorityKnownIds: new Set([target.id, control.id]), recentPrioritySelectionSuppressions: new Set(),
    sidebar: { recent: [target, control], pinnedThreads: [target, control],
      projects: [{ id: "project", threads: [target, control] }] },
    cacheDisplayData() {}, sidebarSnapshot: value => value,
    location: { hash: "#thread=control", pathname: "/", search: "" },
    history: { replaceState() { assert.fail("删除其他会话不得改写当前会话路由"); } },
    renderSidebar() {}, updateComposer() {}, renderApprovals() {},
  };
  for (const name of ["goalComposerRecoveries", "failedInputRecoveries", "promptOptimizations", "readMarkRequests", "queuedEdits",
    "compactions", "blockingRequestStates", "approvalReplies", "approvalDrafts",
    "questionReplyReceipts", "questionDrafts", "sentMessageDisplays"]) context[name] = new Map();
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    sourceSection("function clearSentMessageDisplays(", "function sentMessageIdentities("),
    sourceSection("function deleteDraft(", "function inputDraftEmpty("),
    (sourceSection("function threadDeletionK") + "\n" + sourceSection("function filterSideThreadSidebar", "function res") + "\n" + sourceSection("function applyTh", "async function c")),
  ].join("\n"), context);
  const failReply = () => reply.reject(Object.assign(new TypeError("Failed to fetch"),
    { outcomeUnknown: true, operationState: "unknown" }));
  const assertControlRetained = () => {
    assert.equal(context.selectedId, control.id);
    assert.equal(context.drafts.get(control.id), "另一会话草稿");
    assert.equal(context.threadDeletions.get(context.threadDeletionKey(control.id, "device-a")), controlRecord);
    assert.equal(context.sidebar.recent.some(item => item.id === control.id), true);
    assert.equal(removedDrafts.some(record => record.id === control.id), false);
  };
  const persisted = () => JSON.parse(disk.get(context.threadDeletionStorageKey));
  return { context, reply, calls, notices, target, control, failReply, persisted, assertControlRetained };
}


test("删除主会话的确认文案保持精简并保留目标、永久删除、不可恢复与项目文件不受影响边界", async () => {
  const h = sidebarDeletionHarness();
  let confirmation = "";
  h.context.confirmAction = async (_title, message) => { confirmation = message; return true; };
  h.context.loadSidebar = async () => {};
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(confirmation.includes(h.target.title));
  assert.match(confirmation, /永久删除/);
  assert.match(confirmation, /原生会话历史/);
  assert.match(confirmation, /不可恢复/);
  assert.match(confirmation, /项目文件不受影响/);
  assert.doesNotMatch(confirmation, /执行中的任务需先停止/);
  h.reply.resolve({ ok: true, threadId: h.target.id, deleted: true, status: "local_deleted" });
  await deletion;
});


test("confirmAction 方案 A：区分 danger/info 语义槽、提供右上角关闭按钮且初始焦点落于取消按钮", async () => {
  const { confirmAction } = await import("../../assets/harness/ui/dialog.js");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const created = [];
  const makeEl = tag => {
    const classes = new Set();
    const attrs = {};
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      innerHTML: "",
      type: "",
      title: "",
      open: false,
      returnValue: "",
      disabled: false,
      isConnected: true,
      children: [],
      dataset: {},
      style: {},
      classList: {
        add: (...xs) => xs.forEach(x => x && classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        toggle: (x, force) => (force === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (force ? (classes.add(x), true) : (classes.delete(x), false))),
        contains: x => classes.has(x),
      },
      get className() { return [...classes].join(" "); },
      set className(val) { classes.clear(); String(val || "").split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: k => attrs[k] ?? null,
      append: (...xs) => { node.children.push(...xs); },
      addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
      removeEventListener: (ev, fn) => { const list = listeners.get(ev); if (list) listeners.set(ev, list.filter(f => f !== fn)); },
      click: () => { (listeners.get("click") || []).forEach(fn => fn({ target: node })); },
      focus: () => { globalThis.document.activeElement = node; },
      showModal: () => { node.open = true; },
      close: value => { node.open = false; node.returnValue = value ?? ""; node.onclose?.(); },
      remove: () => { node.isConnected = false; body.children = body.children.filter(c => c !== node); },
      querySelector: sel => {
        const match = n => {
          if (!n || typeof n !== "object") return false;
          if (sel === "button") return n.tagName === "BUTTON";
          if (sel.startsWith("#")) return n.id === sel.slice(1);
          if (sel.startsWith(".")) return n.classList?.contains(sel.slice(1));
          if (sel === "dialog[open]") return n.tagName === "DIALOG" && n.open;
          return false;
        };
        const queue = [...node.children];
        while (queue.length) {
          const cur = queue.shift();
          if (match(cur)) return cur;
          if (cur?.children) queue.push(...cur.children);
        }
        return null;
      },
      querySelectorAll: sel => {
        const res = [];
        const match = n => sel === "dialog[open]" ? (n.tagName === "DIALOG" && n.open) : false;
        const queue = [...node.children];
        while (queue.length) {
          const cur = queue.shift();
          if (match(cur)) res.push(cur);
          if (cur?.children) queue.push(...cur.children);
        }
        return res;
      },
    };
    created.push(node);
    return node;
  };
  const body = makeEl("body");
  globalThis.document = {
    body,
    activeElement: body,
    createElement: makeEl,
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    // 1) 危险确认：danger 语义类、右上角关闭按钮、初始焦点在取消按钮、点关闭返回 false
    const p1 = confirmAction("删除定时任务", "删除「每日巡检」？", "删除", true);
    const dlg1 = body.querySelector("#confirmation-dialog");
    assert.ok(dlg1, "应创建 #confirmation-dialog");
    assert.ok(dlg1.classList.contains("confirmation-dialog--danger"));
    assert.ok(dlg1.querySelector(".confirmation-icon"), "应包含左侧独立图标槽");
    const closeBtn1 = dlg1.querySelector(".confirmation-close");
    assert.ok(closeBtn1, "应包含右上角关闭按钮");
    assert.equal(globalThis.document.activeElement.textContent, "取消", "打开后初始焦点必须落在取消按钮上");
    closeBtn1.click();
    assert.equal(await p1, false, "点击右上角关闭应返回 false");

    // 2) 普通确认：info 语义类，点击确认按钮返回 true
    const p2 = confirmAction("重新读取设置", "未保存修改将被替换。", "重新读取", false);
    const dlg2 = body.querySelector("#confirmation-dialog");
    assert.ok(dlg2.classList.contains("confirmation-dialog--info"));
    const actions2 = dlg2.querySelector(".confirmation-actions");
    const confirmBtn2 = actions2.children[1];
    assert.ok(confirmBtn2.classList.contains("ui-button--primary"));
    confirmBtn2.click();
    assert.equal(await p2, true, "点击主操作按钮应返回 true");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});


test("Claude 和 Antigravity 删除须由新服务声明能力且确认永久删除", async () => {
  for (const kind of ["claude", "antigravity"]) {
    const h = sidebarDeletionHarness(), c = h.context;
    c.claudeThreadId = () => kind === "claude";
    c.antigravityThreadId = () => kind === "antigravity";
    await c.deleteSidebarThread(h.target);
    assert.equal(h.calls.length, 0);
    assert.match(h.notices.at(-1).message, /更新 Elves/);
    c.session.capabilities = { nativePermanentDeletion: true };
    let confirmation;
    c.confirmAction = async (title, body, label) => { confirmation = { title, body, label }; return true; };
    c.loadSidebar = async () => {};
    const operation = c.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(confirmation.title, "删除会话");
    assert.equal(confirmation.label, "删除会话");
    assert.match(confirmation.body, /原生会话历史/);
    assert.match(confirmation.body, /项目文件不受影响/);
    assert.equal(h.calls[0].payload.permanent, true);
    h.reply.resolve({ ok: true, threadId: h.target.id, deleted: true, status: "permanently_deleted" });
    await operation;
    assert.equal(h.notices.at(-1).message, "会话已永久删除");
  }
});


test("确认删除清理取回及冲突草稿的持久记录，只作用于准确会话", async () => {
  const h = sidebarDeletionHarness(), c = h.context, removed = [];
  c.recoveryScope = "scope";
  c.recoveryStore = { remove: async (...args) => removed.push(args) };
  c.persistQueuedEditDraft = async (edit, remove) => removed.push(["queue-edit", edit.editId, remove]);
  c.queuedEdits.set(h.target.id, { editId: "target-edit", state: "editing", threadId: h.target.id });
  c.failedInputRecoveries.set("target", { deviceId: "device-a", payload: { threadId: h.target.id } });
  c.failedInputRecoveries.set("control", { deviceId: "device-a", payload: { threadId: h.control.id } });
  c.applyThreadDeletion(h.target.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.failedInputRecoveries.has("target"), false);
  assert.equal(c.failedInputRecoveries.has("control"), true);
  assert.deepEqual(removed, [["scope", "failed", "target"], ["queue-edit", "target-edit", true]]);
  h.assertControlRetained();
});


test("删除空闲目标不受另一会话 busy/stopping 状态误阻止", () => {
  const context = nodeVm.createContext({
    selectedId: "running", busy: true, stopping: false, sidebarBusy: false, pending: null,
    session: { device: { id: "device" } }, goalEditPending: null, queuedActionBusy: new Set(),
    queuedEdits: new Map(), approvalReplies: new Map(), questionReplyReceipts: new Map(),
    compactionLocked: () => false,
  });
  nodeVm.runInContext(sourceSection("function threadDeletionConflict(", "function deletionMessage("), context);
  assert.equal(context.threadDeletionConflict("idle"), false);
  assert.equal(context.threadDeletionConflict("running"), true);
  context.busy = false; context.stopping = true;
  assert.equal(context.threadDeletionConflict("idle"), false);
  assert.equal(context.threadDeletionConflict("running"), true);
  context.queuedEdits.set("idle", { state: "editing" });
  assert.equal(context.threadDeletionConflict("idle"), false, "仅有取回草稿允许删除");
  context.queuedEdits.get("idle").state = "starting";
  assert.equal(context.threadDeletionConflict("idle"), true, "取回请求在途仍须保护");
  context.queuedEdits.get("idle").state = "editing";
  context.queuedActionBusy.add("idle:message");
  assert.equal(context.threadDeletionConflict("idle"), true, "编辑提交中仍须保护");
});


test("删除成功回执后迟到详情409只保留成功提示，不恢复会话或重发删除", async () => {
  const h = sidebarDeletionHarness(), { context } = h;
  const read = deferred(), timers = [], sidebarReads = [], locations = [];
  Object.assign(context, {
    AbortController, performance, pageLeaving: false, document: { hidden: false },
    selectedId: h.target.id, thread: { id: h.target.id }, selectionVersion: 1, foregroundReadGeneration: 0,
    threadRequest: null, threadReadVersion: 0, threadReadFailed: false,
    tokenUsageVersion: 0, questionVersion: 0, statusVersion: 0, compactionVersion: 0, messageVersion: 0,
    queueVersion: 0, queueSnapshotVersion: null, retiredQueueEpochs: new Set(),
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs ?? null]),
    blockingRequestState: () => ({ generation: 0 }), loadHistory: async () => {}, isMissingThreadError: () => false,
    setTimeout(callback) { timers.push(callback); return timers.length; }, clearTimeout() {}, refreshTimer: null,
    api: async (path, payload, _id, signal) => {
      assert.equal(path, "/api/read/thread"); assert.equal(payload.threadId, h.target.id);
      read.signal = signal;
      return read.promise;
    },
    location: { hash: `#thread=${h.target.id}`, pathname: "/", search: "" },
    history: { replaceState(_state, _title, value) { locations.push(value); } },
    loadSidebar: async () => { sidebarReads.push(true); }, stopGoalLiveTimer() {},
    showWelcome() {
      context.resetMessages();
      context.selectionVersion++; context.threadReadVersion++;
      context.selectedId = null; context.thread = null; context.creating = true;
    },
  });
  installMessageResetHarness(context);
  vm.runInContext(sourceSection("async function reloadThread()", "function retireMissingEphemeralTranscript(")
    + sourceSection("let emptyTurnReload =", "function scheduleSidebarRefresh("), context);
  context.scheduleReload(); timers.shift()();
  const deletion = context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  h.reply.resolve({ ok: true, deleted: true, threadId: h.target.id, status: "local_deleted" });
  await deletion;
  assert.equal(read.signal.aborted, true);
  assert.equal(context.threadDeleted(h.target.id), true);
  assert.equal(context.selectedId, null);
  assert.equal(context.drafts.has(h.target.id), false);
  assert.equal(context.sidebar.recent.some(item => item.id === h.target.id), false);
  assert.deepEqual(locations, ["/"]);
  read.reject(Object.assign(new Error(`Codex 操作失败：thread not loaded: ${h.target.id}`), { code: 409 }));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.notices, [{ message: "会话已永久删除", error: false }]);
  assert.equal(context.threadDeletions.get(context.threadDeletionKey(h.target.id)).state, "deleted");
  assert.equal(context.drafts.get(h.control.id), "另一会话草稿");
  assert.equal(h.calls.length, 1);
  assert.equal(sidebarReads.length, 1);
});


test("删除挂起期间同设备同会话的原生删除事实先生效，迟到HTTP失败不得重建unknown或提示失败", async () => {
  const h = sidebarDeletionHarness();
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].action, "deleteThread");
  assert.equal(h.calls[0].payload.threadId, h.target.id);
  assert.equal(h.calls[0].options.receiptId, "original-delete-receipt");
  const key = h.context.threadDeletionKey(h.target.id, "device-a");
  assert.equal(h.context.threadDeletions.get(key).state, "submitting");
  h.context.applyThreadDeletion(h.target.id, "device-a");
  const confirmed = h.context.threadDeletions.get(key);
  assert.equal(confirmed.state, "deleted");
  assert.equal(confirmed.id, "original-delete-receipt");
  assert.equal(h.context.drafts.has(h.target.id), false);
  assert.equal(h.context.sidebar.recent.some(item => item.id === h.target.id), false);
  h.failReply();
  await deletion;
  assert.equal(h.context.threadDeletions.get(key), confirmed);
  assert.equal(h.persisted().find(record => record.threadId === h.target.id).state, "deleted");
  assert.deepEqual(h.notices, []);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("删除尚无原生确认时迟到HTTP失败保留原回执unknown并弹出错误提示", async () => {
  const h = sidebarDeletionHarness();
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  h.failReply();
  await deletion;
  const record = h.context.threadDeletions.get(h.context.threadDeletionKey(h.target.id, "device-a"));
  assert.equal(record.id, "original-delete-receipt");
  assert.equal(record.state, "unknown");
  assert.equal(h.persisted().find(item => item.threadId === h.target.id).state, "unknown");
  assert.equal(h.context.drafts.get(h.target.id), "删除目标草稿");
  assert.equal(h.context.sidebar.recent.some(item => item.id === h.target.id), true);
  assert.deepEqual(h.notices, [{ message: "Failed to fetch", error: true }]);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("其他 Codex 持有明确拒绝删除时展示简洁提示，解除锁定并保留会话和草稿", async () => {
  const h = sidebarDeletionHarness();
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  const message = "该会话由其他 Codex 持有，当前无法删除。";
  h.reply.reject(Object.assign(new Error(message), { code: 409, operationState: "failed" }));
  await deletion;
  assert.equal(h.context.threadDeletions.has(h.context.threadDeletionKey(h.target.id)), false);
  assert.equal(h.context.drafts.get(h.target.id), "删除目标草稿");
  assert.equal(h.context.sidebar.recent.some(item => item.id === h.target.id), true);
  assert.deepEqual(h.notices, [{ message, error: true }]);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("旧版删除unknown回执使用删除提示且手动核对仍未知时反馈提示且绝不重发", async () => {
  const h = sidebarDeletionHarness();
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  const legacy = "送达状态未知，请查看原生会话，不要重复发送";
  const expected = "删除结果尚未确认，请在原生客户端核对，勿重复删除。";
  h.reply.reject(Object.assign(new Error(legacy), { operationState: "unknown", outcomeUnknown: true }));
  await deletion;
  const key = h.context.threadDeletionKey(h.target.id);
  const record = h.context.threadDeletions.get(key);
  assert.equal(record.state, "unknown");
  assert.deepEqual(h.notices, [{ message: expected, error: true }], "输入区无删除横幅时，unknown 结果必须立即弹删除提示");
  const reads = [];
  h.context.threadDeletionChecks = new Set();
  h.context.api = async path => {
    reads.push(path);
    return { requestId: record.id, state: "unknown", result: { message: legacy } };
  };
  vm.runInContext(sourceSection("async function checkThre"), h.context);
  await h.context.checkThreadDeletion(record);
  assert.deepEqual(reads, ["/api/receipts/original-delete-receipt"]);
  assert.equal(h.context.threadDeletions.get(key).state, "unknown");
  assert.equal(h.context.drafts.get(h.target.id), "删除目标草稿");
  assert.deepEqual(h.notices, [{ message: expected, error: true }, { message: expected, error: true }],
    "用户主动点击核对删除结果且仍未知时必须反馈提示");
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("服务模式返回明确删除回执后立即清理目标，不提示未确认", async () => {
  const h = sidebarDeletionHarness();
  let refreshed = 0;
  h.context.loadSidebar = async () => { refreshed++; };
  const deletion = h.context.deleteSidebarThread(h.target);
  await new Promise(resolve => setImmediate(resolve));
  h.reply.resolve({ ok: true, threadId: h.target.id, deleted: true, status: "local_deleted",
    executionTransport: "app-server-stdio" });
  await deletion;
  assert.equal(h.context.threadDeleted(h.target.id), true);
  assert.equal(h.context.sidebar.recent.some(item => item.id === h.target.id), false);
  assert.deepEqual(h.notices, [{ message: "会话已永久删除", error: false }]);
  assert.equal(refreshed, 1);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("旧服务删除回执恢复后只核对原回执，不再次派发删除", async () => {
  const h = sidebarDeletionHarness(), reads = [];
  h.context.threadDeletionChecks = new Set();
  const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
  h.context.threadDeletions.set(h.context.threadDeletionKey(h.target.id), record);
  h.context.api = async path => {
    reads.push(path);
    return { requestId: record.id, state: "completed", result: {
      ok: true, threadId: h.target.id, deleted: true, status: "local_deleted", executionTransport: "app-server-stdio",
    } };
  };
  vm.runInContext(sourceSection("async function checkThre"), h.context);
  await h.context.checkThreadDeletion(record);
  assert.deepEqual(reads, ["/api/receipts/original-delete-receipt"]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.threadDeleted(h.target.id), true);
  assert.deepEqual(h.notices, [{ message: "已确认会话永久删除", error: false }]);
  h.assertControlRetained();
});


test("删除在后台读取原回执，pending 不提醒，切换会话后迟到结果不显示", async () => {
  const h = sidebarDeletionHarness(), c = h.context, key = c.threadDeletionKey(h.target.id);
  c.threadDeletionChecks = new Set();
  c.selectedId = h.target.id;
  c.threadDeletions.set(key, { id: "original", threadId: h.target.id, deviceId: "device-a", state: "pending" });
  vm.runInContext(sourceSection("async function checkThreadDeletion("), c);
  let response;
  c.api = (path, _body, _id, _signal, options) => {
    assert.equal(path, "/api/receipts/original");
    assert.equal(options.resourcePriority, "background");
    response = deferred(); return response.promise;
  };
  for (const changeThread of [false, true, false]) {
    const check = c.checkThreadDeletion(c.threadDeletions.get(key), { background: true });
    if (changeThread) { c.selectedId = "other"; response.reject(new Error("旧页读取失败")); }
    else response.resolve({ requestId: "original", state: "pending", result: {} });
    await check;
    assert.equal(c.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, []);
    c.selectedId = h.target.id;
  }
  assert.equal(h.calls.length, 0);
});


test("删除核对拒绝串回执和矛盾成功，始终保留原会话、草稿和请求标识", async () => {
  for (const override of [
    { requestId: "different-request" },
    { state: "pending" },
    { state: "unknown" },
    { state: "failed" },
    { result: { ok: true, deleted: true, threadId: "delete-target", outcomeUnknown: true } },
    { result: { ok: true, deleted: true, threadId: "another-thread" } },
  ]) {
    const h = sidebarDeletionHarness();
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = h.context.threadDeletionKey(h.target.id);
    h.context.threadDeletions.set(key, record);
    h.context.threadDeletionChecks = new Set();
    h.context.api = async () => ({ requestId: record.id, state: "completed",
      result: { ok: true, deleted: true, threadId: h.target.id }, ...override });
    vm.runInContext(sourceSection("async function checkThre"), h.context);
    await h.context.checkThreadDeletion(record);
    assert.equal(h.context.threadDeleted(h.target.id), false);
    assert.equal(h.context.threadDeletions.get(key).id, record.id);
    assert.equal(h.context.drafts.get(h.target.id), "删除目标草稿");
    assert.equal(h.calls.length, 0);
    h.assertControlRetained();
  }
});


test("明确删除失败核对解除锁定，部分清理成功仍移除已删除会话", async () => {
  for (const outcome of ["failed", "partial"]) {
    const h = sidebarDeletionHarness();
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = h.context.threadDeletionKey(h.target.id);
    h.context.threadDeletions.set(key, record);
    h.context.threadDeletionChecks = new Set();
    h.context.api = async () => ({ requestId: record.id, state: outcome === "failed" ? "failed" : "completed",
      result: outcome === "failed" ? { ok: false, notSent: true, message: "本次未删除" }
        : { ok: true, deleted: true, threadId: h.target.id, status: "partial", message: "已删除，清理待完成" } });
    vm.runInContext(sourceSection("async function checkThre"), h.context);
    await h.context.checkThreadDeletion(record);
    assert.equal(h.context.threadDeleted(h.target.id), outcome === "partial");
    assert.equal(h.context.drafts.has(h.target.id), outcome === "failed");
    assert.equal(h.calls.length, 0);
    h.assertControlRetained();
  }
});


for (const [label, deletedId, deviceId] of [
  ["其他设备的同ID", "delete-target", "device-b"],
  ["同设备的其他会话", "another-deleted-thread", "device-a"],
])
  test(`${label}已删除不得清除当前删除的未知结果或改写其原回执`, async () => {
    const h = sidebarDeletionHarness();
    const deletion = h.context.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    h.context.applyThreadDeletion(deletedId, deviceId);
    const otherKey = h.context.threadDeletionKey(deletedId, deviceId);
    const confirmedOther = h.context.threadDeletions.get(otherKey);
    h.failReply();
    await deletion;
    const record = h.context.threadDeletions.get(h.context.threadDeletionKey(h.target.id, "device-a"));
    assert.equal(record.id, "original-delete-receipt");
    assert.equal(record.state, "unknown");
    assert.equal(h.context.threadDeletions.get(otherKey), confirmedOther);
    assert.equal(confirmedOther.state, "deleted");
    assert.equal(h.context.drafts.get(h.target.id), "删除目标草稿");
    assert.deepEqual(h.notices, [{ message: "Failed to fetch", error: true }]);
    assert.equal(h.calls.length, 1);
    h.assertControlRetained();
  });


test("删除超时返回 pending 后自动按退避轮询原回执：非当前会话异步失败解锁提示、超时转 unknown、原生删除取消定时器", async () => {
  // 场景 A：删除非当前选中会话后 40s 返回 pending，随后后台轮询收到明确 failed -> 解锁并弹错，绝不重发删除。
  {
    const h = sidebarDeletionHarness(), c = h.context;
    const timers = new Map(), reads = [];
    let nextTimer = 1;
    c.threadDeletionChecks = new Set();
    c.threadDeletionPollTimers = new Map();
    c.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
    c.clearTimeout = id => { timers.delete(id); };
    vm.runInContext(sourceSection("async function checkThre"), c);
    let step = 0;
    c.api = async (path, _b, _id, _s, options) => {
      reads.push({ path, priority: options?.resourcePriority });
      return ++step === 1
        ? { requestId: "original-delete-receipt", state: "pending", result: {} }
        : { requestId: "original-delete-receipt", state: "failed", result: { ok: false, message: "WSL 删除进程超时前已被占用拒绝" } };
    };
    const deletion = c.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    h.reply.reject(Object.assign(new Error("操作仍在处理，请稍后查看会话或回执"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    const key = c.threadDeletionKey(h.target.id, "device-a");
    assert.equal(c.selectedId, h.control.id, "目标会话非当前选中会话");
    assert.equal(c.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, [], "刚转入 pending 保持静默");
    assert.equal(timers.size, 1, "必须自动排入退避轮询定时器");
    // 触发第 1 次轮询（仍 pending -> 静默并排入第 2 次退避）
    const [firstId, first] = [...timers.entries()][0];
    timers.delete(firstId);
    assert.equal(first.ms, 2000);
    first.fn();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, []);
    assert.equal(timers.size, 1);
    // 触发第 2 次轮询（明确 failed -> 解锁并提示原因，定时器清空）
    const [secondId, second] = [...timers.entries()][0];
    timers.delete(secondId);
    assert.equal(second.ms, 3000);
    second.fn();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.threadDeletions.has(key), false, "明确失败必须解除锁定");
    assert.equal(timers.size, 0);
    assert.deepEqual(h.notices, [{ message: "WSL 删除进程超时前已被占用拒绝", error: true }]);
    assert.equal(h.calls.length, 1, "轮询只查原回执，绝不重发删除");
    assert.deepEqual(reads, [
      { path: "/api/receipts/original-delete-receipt", priority: "background" },
      { path: "/api/receipts/original-delete-receipt", priority: "background" },
    ]);
    h.assertControlRetained();
  }

  // 场景 B：6 次退避轮询均返回 pending -> 收敛为 unknown 并弹超时核对提示，保留原回执 ID。
  {
    const h = sidebarDeletionHarness(), c = h.context;
    const timers = new Map(), delays = [];
    let nextTimer = 1;
    c.threadDeletionChecks = new Set();
    c.threadDeletionPollTimers = new Map();
    c.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); delays.push(ms); return id; };
    c.clearTimeout = id => { timers.delete(id); };
    vm.runInContext(sourceSection("async function checkThre"), c);
    c.api = async () => ({ requestId: "original-delete-receipt", state: "pending", result: {} });
    const deletion = c.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    h.reply.reject(Object.assign(new Error("pending"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    while (timers.size > 0) {
      const [id, entry] = [...timers.entries()][0];
      timers.delete(id);
      entry.fn();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    }
    const key = c.threadDeletionKey(h.target.id, "device-a");
    assert.deepEqual(delays, [2000, 3000, 4000, 5000, 5000, 5000]);
    assert.equal(c.threadDeletions.get(key).state, "unknown");
    assert.equal(c.threadDeletions.get(key).id, "original-delete-receipt");
    assert.equal(h.notices.length, 1);
    assert.match(h.notices[0].message, /删除处理超时/);
    assert.equal(h.notices[0].error, true);
    assert.equal(h.calls.length, 1);
  }

  // 场景 C：轮询待触发期间收到原生 thread/deleted（applyThreadDeletion）-> 立即取消定时器，不发多余查询。
  {
    const h = sidebarDeletionHarness(), c = h.context;
    const timers = new Map();
    let nextTimer = 1, apiCalled = 0;
    c.threadDeletionChecks = new Set();
    c.threadDeletionPollTimers = new Map();
    c.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
    c.clearTimeout = id => { timers.delete(id); };
    c.api = async () => { apiCalled++; return {}; };
    vm.runInContext(sourceSection("async function checkThre"), c);
    const deletion = c.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    h.reply.reject(Object.assign(new Error("pending"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    assert.equal(timers.size, 1);
    c.applyThreadDeletion(h.target.id, "device-a");
    assert.equal(timers.size, 0, "applyThreadDeletion 必须立即清理待触发轮询定时器");
    assert.equal(c.threadDeletionPollTimers.size, 0);
    assert.equal(apiCalled, 0);
  }
});


test("删除核对与提交遇到矛盾成功或矛盾失败回执时，禁止透传误导性成功文案", async () => {
  // 1) checkThreadDeletion 遇到矛盾 completed / 矛盾 failed
  for (const response of [
    { requestId: "original-delete-receipt", state: "completed",
      result: { ok: true, deleted: true, threadId: "another-thread", message: "会话已永久删除" } },
    { requestId: "original-delete-receipt", state: "failed",
      result: { ok: true, deleted: true, threadId: "delete-target", message: "会话已永久删除" } },
  ]) {
    const h = sidebarDeletionHarness(), c = h.context;
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = c.threadDeletionKey(h.target.id);
    c.threadDeletions.set(key, record);
    c.threadDeletionChecks = new Set();
    c.api = async () => response;
    vm.runInContext(sourceSection("async function checkThre"), c);
    await c.checkThreadDeletion(record);
    assert.equal(c.threadDeletions.get(key).state, "unknown");
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].error, true);
    assert.doesNotMatch(h.notices[0].message, /会话已永久删除/);
    assert.match(h.notices[0].message, /删除结果尚未确认/);
  }
  // 2) deleteSidebarThread 收到矛盾成功回执
  {
    const h = sidebarDeletionHarness(), c = h.context;
    const deletion = c.deleteSidebarThread(h.target);
    await new Promise(resolve => setImmediate(resolve));
    h.reply.resolve({ ok: true, deleted: true, threadId: "another-thread", message: "会话已永久删除" });
    await deletion;
    const key = c.threadDeletionKey(h.target.id);
    assert.equal(c.threadDeletions.get(key).state, "unknown");
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].error, true);
    assert.doesNotMatch(h.notices[0].message, /会话已永久删除/);
    assert.match(h.notices[0].message, /删除结果尚未确认/);
  }
});


test("删除锁定时可写设备在输入区与侧栏提示核对入口，全局只读设备保持只读提示优先", async () => {
  const [composerSrc, menuSrc, listSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-menu-controller.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/sidebar/list.js", import.meta.url), "utf8"),
  ]);
  assert.match(composerSrc, /const deleting = !session\?\.readOnly && id \? threadDeletionLocked\(id\) : false;/);
  assert.match(menuSrc, /const deleting = !creating && !session\?\.readOnly && !!id && threadDeletionLocked\(id\);/);
  assert.match(listSrc, /nextTitleTooltip = `\$\{item\.title\} · \$\{deletion\.state === "submitting" \? "正在删除会话…" : "待核对删除结果"\}`;/);

  // 运行时验证 session-composer 的 deleting / readOnly 优先级计算
  const placeholderExpr = composerSrc.slice(
    composerSrc.indexOf("prompt.placeholder = withBackgroundTaskPlaceholder("),
    composerSrc.indexOf("const modelId = effectiveModelId();")
  );
  const blockedExpr = composerSrc.slice(
    composerSrc.indexOf("const blockedBy = !sessionTypeEnabled"),
    composerSrc.indexOf("if (capabilities?.recordDiagnostics === true)")
  );
  const runState = ({ sessionReadOnly, locked }) => {
    const prompt = { placeholder: "" }, sendBtn = { disabled: false, title: "" };
    const ctx = {
      session: { readOnly: sessionReadOnly, device: { id: "dev-1" } },
      id: "t-1", t: { id: "t-1" }, creating: false, connected: true, closed: false,
      sessionTypeEnabled: true, action: "send", editingMsg: null, editingQueued: null,
      busySending: false, busyStopping: false, permissionsBtn: null,
      sendController: { isFastWriting: () => false }, compactionSendReason: "", compaction: null,
      scheduling: false, backend: "antigravity", claudeNativeQ: false, active: false, modelsLoadedAt: 1,
      fixedThread: false, currentThreadDisplay: () => null, unsupportedImages: false, unsupportedFiles: false,
      unsupportedProjectless: false, goalReason: "", attachments: { isLoading: () => false },
      hasPendingReceipt: false, effectivePrompt: "hi", hasAttachments: false,
      promptReadOnly: sessionReadOnly, readOnly: sessionReadOnly,
      compacting: false, editing: false, goalMode: false, goalAllowed: false, queueOnly: false,
      goalComposerPlaceholder: "", capabilities: {}, bgTasks: false, prompt, sendBtn,
      threadDeletionLocked: () => locked,
      withBackgroundTaskPlaceholder: text => text,
      threadReadOnlyMessage: () => (sessionReadOnly ? "当前设备为只读模式" : "当前会话仅支持只读查看"),
    };
    vm.createContext(ctx);
    vm.runInContext(
      `const deleting = !session?.readOnly && id ? threadDeletionLocked(id) : false;\n${blockedExpr}\n${placeholderExpr}`,
      ctx
    );
    return { promptPlaceholder: prompt.placeholder, sendDisabled: sendBtn.disabled, sendTitle: sendBtn.title };
  };
  const writableLocked = runState({ sessionReadOnly: false, locked: true });
  assert.equal(writableLocked.sendDisabled, true);
  assert.match(writableLocked.sendTitle, /侧栏菜单核对/);
  assert.match(writableLocked.promptPlaceholder, /侧栏菜单核对/);
  const readOnlyLocked = runState({ sessionReadOnly: true, locked: true });
  assert.equal(readOnlyLocked.sendDisabled, true);
  assert.equal(readOnlyLocked.promptPlaceholder, "当前设备为只读模式");
  assert.doesNotMatch(readOnlyLocked.sendTitle, /侧栏菜单核对/);
});


test("Codex 新建发送等待模型目录，默认设置先返回时仍保留记住的模型和深度", async () => {
  const h = sendRecoveryHarness(), c = h.context;
  const defaults = deferred(), catalog = deferred();
  let catalogReady = false;
  Object.assign(c, {
    creating: true, selectedId: null,
    isClaude: () => false, activeBackend: () => "codex", activeInstanceId: () => "codex:local",
    codexCreationDefaultsKey: () => "same-project-and-authorization",
    loadCodexCreationDefaults: () => defaults.promise,
    loadModels: async () => { await catalog.promise; catalogReady = true; },
    rememberedNewChatModel: () => catalogReady ? { model: "remembered-model" } : null,
    currentModelId: () => catalogReady ? "remembered-model" : "native-model",
    currentEffort: () => catalogReady ? "high" : "xhigh",
    newCodexPermissionMode: () => "full-access",
    selectCreatedThread: async () => {},
  });
  c.session.capabilities.codexSessionDefaults = c.session.capabilities.sessionPermissions = true;
  const query = c.$;
  c.$ = (selector, root) => selector === "#project-select" ? { value: "project" }
    : selector === "#permission-button" ? { value: "full-access", dataset: {} } : query(selector, root);
  const sending = c.sendMessage();
  defaults.resolve({ model: "native-model", reasoningEffort: "xhigh" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.actions.length, 0, "目录尚未返回时不能发送原生默认模型");
  catalog.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].payload.model, "remembered-model");
  assert.equal(h.actions[0].payload.reasoningEffort, "high");
  assert.equal(h.actions[0].payload.permissionMode, "full-access");
  h.complete(0);
  await sending;
});


test("新建发送保留显式和旧草稿权限，Claude 展示实例默认时仍传配置继承", async () => {
  for (const [backend, draftMode, displayMode, expected] of [
    ["claude", null, "plan", "configured"],
    ["claude", null, "bypassPermissions", "configured"],
    ["claude", "bypassPermissions", "bypassPermissions", "bypassPermissions"],
    ["claude", "dontAsk", "", "dontAsk"],
    ["claude", "configured", "", "configured"],
    ["codex", "read-only", "auto", "read-only"]
  ]) {
    const h = sendRecoveryHarness(), { context } = h;
    context.selectedId = null; context.creating = true;
    context.session.capabilities.sessionPermissions = true;
    context.isClaude = () => backend === "claude";
    context.activeBackend = () => backend;
    context.activeInstanceId = () => backend === "claude" ? "claude:wsl:fixture" : "codex:local";
    context.sessionInstanceEnabled = () => true;
    context.selectCreatedThread = async () => {};
    context.snapshotDraft = () => ({ text: h.prompt.value, skills: [], attachments: [], goalMode: null,
      ...(draftMode ? { permissionMode: draftMode } : {}) });
    const query = context.$;
    context.$ = (selector, root) => selector === "#project-select" ? { value: "project" }
      : selector === "#permission-button" ? { value: displayMode, dataset: {} } : query(selector, root);
    const sending = context.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/action/create");
    assert.equal(h.actions[0].payload.permissionMode, expected);
    h.complete(0); await sending;
    assert.equal(h.actions.length, 1, "发送不得额外改写实例全局权限");
  }
});


test("Claude 新建发送等待完整目录与同一权限读取，恢复 Max 和权限且不误用展示默认值", async () => {
  for (const scenario of ["remembered", "unsupported-permission", "explicit-draft", "changed-project", "catalog-failure"]) {
    const h = sendRecoveryHarness(), c = h.context, catalog = deferred(), permissionRead = deferred();
    const instanceId = "claude:wsl:wsl-elves-us", permissionRequests = [];
    Object.assign(c, {
      creating: true, creationBackend: "claude", creationInstanceId: instanceId,
      selectedId: null, thread: null, newChatModels: new Map(), localStorage: storage(),
      models: [], modelDefaults: {}, currentThreadDisplay: () => c.thread,
      sessionInstanceEnabled: () => true, updateComposerPermissions() {},
      loadModels: async (_force, options) => {
        assert.equal(options.includeAvailable, true);
        await catalog.promise;
        c.models = [{ model: "gpt-6.1-sol", defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }] }];
        c.modelDefaults = { model: "gpt-6.1-sol", reasoningEffort: "high" };
        return c.models;
      },
      selectCreatedThread: async () => {},
    });
    c.session.capabilities.sessionPermissions = true;
    const sendApi = c.api;
    c.api = (path, payload, ...args) => {
      if (path !== "/api/settings/permissions") return sendApi(path, payload, ...args);
      permissionRequests.push({ path, payload });
      return permissionRead.promise;
    };
    vm.runInContext((sourceSection("function rememberIns", "let modelsRetryAt =") + "\n" + sourceSection("async function loadI", "function upd")), c);
    installUnifiedModelMenuHarness(c, vm);
    c.rememberNewChatSettings({ model: "gpt-6.1-sol", reasoningEffort: "max",
      permissionMode: scenario === "unsupported-permission" ? "bypassPermissions" : "plan" });
    c.newChatModels.clear();
    if (scenario === "explicit-draft") {
      const snapshot = c.snapshotDraft;
      c.snapshotDraft = () => ({ ...snapshot(), permissionMode: "acceptEdits" });
    }
    const query = c.$;
    c.$ = (selector, root) => selector === "#project-select" ? { value: "project" }
      : selector === "#permission-button" ? { value: "acceptEdits", dataset: {} } : query(selector, root);
    const readingPermissions = c.loadInstancePermissionCatalog(instanceId);
    const sending = c.sendMessage();
    assert.equal(permissionRequests.length, 1, "发送复用已经开始的权限读取");
    if (scenario === "changed-project") { c.creationProject = "other-project"; ++c.selectionVersion; }
    if (scenario !== "catalog-failure") catalog.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.actions.length, 0, "权限目录未返回时不能提前发送");
    permissionRead.resolve({ backend: "claude", instanceId, settings: { permissionMode: "acceptEdits" },
      supportedModes: ["default", "acceptEdits", "plan"] });
    await readingPermissions;
    if (scenario === "catalog-failure") catalog.reject(new Error("隔离模型目录读取失败"));
    await new Promise(resolve => setImmediate(resolve));
    if (scenario === "changed-project" || scenario === "catalog-failure") {
      await sending;
      assert.equal(h.actions.length, 0);
      assert.equal(h.prompt.value, h.originalText);
      if (scenario === "catalog-failure") assert.match(h.notices.at(-1), /模型目录读取失败/);
      continue;
    }
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].payload.instanceId, instanceId);
    assert.equal(h.actions[0].payload.model, "gpt-6.1-sol");
    assert.equal(h.actions[0].payload.reasoningEffort, "max");
    assert.equal(h.actions[0].payload.permissionMode, scenario === "explicit-draft" ? "acceptEdits"
      : scenario === "unsupported-permission" ? "configured" : "plan");
    assert.deepEqual({ ...permissionRequests[0].payload }, { instanceId });
    h.complete(0); await sending;
    assert.equal(h.prompt.value, "", "恢复的权限属于发送参数，不能阻止成功后的输入框清空");
  }
});


test("继承权限的回执匹配原始草稿，不清除后来显式修改的权限或文字", () => {
  for (const backend of ["codex", "claude"]) {
    const h = sendRecoveryHarness(), c = h.context;
    const draft = c.snapshotDraft();
    const payload = { backend, projectId: "project", prompt: draft.text, permissionMode: "plan" };
    c.submittedDrafts.set(payload, draft);
    assert.equal(c.matchingDraft(draft, payload), true);
    assert.equal(c.matchingDraft({ ...draft, permissionMode: "plan" }, payload), false,
      "后来显式选择即使与发送时的默认权限相同，也属于新草稿");
    assert.equal(c.matchingDraft({ ...draft, text: "后来编辑的文字" }, payload), false);
    c.submittedDrafts.delete(payload);
    assert.equal(c.matchingDraft(draft, payload), false, "没有原始提交快照时保留原权限匹配约束");
  }
});


test("远程新建首条携带草稿 Fast 布尔值，开启时明确默认模型，发送不再额外查询能力", async () => {
  for (const enabled of [false, true]) {
    const h = sendRecoveryHarness(), { context } = h;
    context.selectedId = null; context.creating = true;
    context.session.capabilities.fastMode = true;
    context.selectedDraftFast = enabled;
    context.remoteFastKey = () => "fast-new";
    context.remoteFastState = { key: "fast-new", supported: true };
    context.currentModelId = () => "gpt-default";
    context.selectCreatedThread = async () => {};
    const query = context.$;
    context.$ = (selector, root) => selector === "#project-select" ? { value: "project" } : query(selector, root);
    const sending = context.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/action/create");
    assert.equal(h.actions[0].payload.fastMode, enabled);
    if (enabled) assert.equal(h.actions[0].payload.model, "gpt-default");
    h.complete(0); await sending;
    assert.equal(h.actions.length, 1, "Fast 能力展示不成为每次发送的串行前置请求");
  }
});


test("Codex 新建将已解析的模型、思考深度和权限一并送达，读取期间换项目则取消发送", async () => {
  for (const changeProject of [false, true]) {
    const h = sendRecoveryHarness(), c = h.context, defaults = deferred();
    Object.assign(c, { creating: true, selectedId: null, isClaude: () => false,
      currentModelId: () => "gpt-default", currentEffort: () => "medium",
      newCodexPermissionMode: () => "full-access", selectionVersion: 1,
      codexCreationDefaultsKey: () => `project-${c.selectionVersion}`,
      loadCodexCreationDefaults: () => defaults.promise,
      loadModels: async () => [], codexCreationDefaultsState: null,
      selectCreatedThread: async () => {} });
    c.session.capabilities.codexSessionDefaults = true;
    c.session.capabilities.sessionPermissions = true;
    const query = c.$;
    c.$ = (selector, root) => selector === "#project-select" ? { value: "project" }
      : selector === "#permission-button" ? { value: "full-access", dataset: {} } : query(selector, root);
    const sending = c.sendMessage();
    assert.equal(h.actions.length, 0);
    if (changeProject) ++c.selectionVersion;
    defaults.resolve({ model: "gpt-default", reasoningEffort: "medium", permissionMode: "full-access" });
    await new Promise(resolve => setImmediate(resolve));
    if (changeProject) {
      await sending;
      assert.equal(h.actions.length, 0);
      assert.equal(h.prompt.value, h.originalText);
    } else {
      assert.equal(h.actions.length, 1);
      assert.equal(h.actions[0].payload.model, "gpt-default");
      assert.equal(h.actions[0].payload.reasoningEffort, "medium");
      assert.equal(h.actions[0].payload.permissionMode, "full-access");
      h.complete(0); await sending;
    }
  }
});


test("仅当前会话保存 Fast 期间阻止抢先发送，其他会话的保存不阻塞输入", async () => {
  const h = sendRecoveryHarness(), { context } = h;
  context.remoteFastKey = () => "fast-current";
  context.remoteFastWriting = { key: "fast-current" };
  await context.sendMessage();
  assert.equal(h.actions.length, 0);
  assert.match(h.notices.at(-1), /正在保存 Fast/);
  assert.equal(h.prompt.value, h.originalText);
  context.remoteFastWriting = { key: "fast-other" };
  const sending = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  assert.equal(Object.hasOwn(h.actions[0].payload, "fastMode"), false, "旧会话直接复用原生偏好");
  h.complete(0); await sending;
});


test("Claude 目录信任检查只在明确确认后附加精确目录，取消和已信任均不写确认参数", async () => {
  for (const state of ["trusted", "confirm", "cancel"]) {
    const calls = [];
    const context = vm.createContext({ nativeConnectionVersion: 1,
      api: async (path, payload) => {
        calls.push({ path, payload });
        return { ok: true, instanceId: "claude:fixture", instanceLabel: "Claude · 测试",
          trusted: state === "trusted", trustPath: "/project" };
      },
      confirmAction: async (title, message, action) => {
        calls.push({ title, message, action });
        return state === "confirm";
      },
    });
    vm.runInContext(sourceSection("async function prepa"), context);
    const payload = { backend: "claude", instanceId: "claude:fixture", projectId: "project", prompt: "原消息" };
    assert.equal(await context.prepareClaudeProjectCreation(payload, () => true), state !== "cancel");
    assert.equal(calls[0].path, "/api/read/projectTrust");
    assert.equal(payload.trustProject, state === "confirm" ? true : undefined);
    assert.equal(payload.expectedProjectPath, state === "confirm" ? "/project" : undefined);
    assert.equal(payload.prompt, "原消息");
    if (state === "trusted") assert.equal(calls.length, 1);
    else {
      assert.match(calls[1].message, /Claude · 测试/);
      assert.match(calls[1].message, /\/project/);
      assert.equal(calls[1].action, "信任并继续");
    }
  }
});


test("Claude 信任结果实例不匹配或确认期间切换选择时不能继续发送", async () => {
  let selected = true;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    api: async () => ({ ok: true, trusted: false, instanceId: "claude:fixture", trustPath: "/project" }),
    confirmAction: async () => { selected = false; return true; },
  });
  vm.runInContext(sourceSection("async function prepa"), context);
  const payload = { backend: "claude", instanceId: "claude:fixture", projectId: "project" };
  assert.equal(await context.prepareClaudeProjectCreation(payload, () => selected), false);
  assert.equal(payload.trustProject, undefined);
  await assert.rejects(context.prepareClaudeProjectCreation({ instanceId: "claude:other" }, () => true),
    /检查结果不匹配/);
});


test("Claude 新建入口先等待目录信任，确认才提交一次创建，取消保留输入且不创建空会话", async () => {
  for (const accepted of [false, true]) {
    const h = sendRecoveryHarness(), { context } = h, approval = deferred();
    context.creating = true;
    context.creationBackend = "claude";
    context.creationInstanceId = "claude:wsl:test";
    context.appearance.sessionTypes.claude = true;
    context.session.capabilities.claudeProjectTrust = true;
    context.confirmAction = () => approval.promise;
    context.selectCreatedThread = async () => {};
    const query = context.$;
    context.$ = (selector, root) => selector === "#project-select" ? { value: "project" } : query(selector, root);
    vm.runInContext(sourceSection("async function prepa"), context);
    const sending = context.sendMessage();
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/read/projectTrust");
    h.actions[0].resolve({ ok: true, instanceId: "claude:wsl:test", trusted: false, trustPath: "/project" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.actions.length, 1, "确认前不得派发 create 或首条消息");
    approval.resolve(accepted);
    await new Promise(resolve => setImmediate(resolve));
    if (accepted) {
      assert.equal(h.actions.length, 2);
      const create = h.actions[1];
      assert.equal(create.path, "/api/action/create");
      assert.equal(create.payload.trustProject, true);
      assert.equal(create.payload.expectedProjectPath, "/project");
      create.resolve({ requestId: create.requestId, state: "completed", result: { ok: true, threadId: "created" } });
    }
    await sending;
    if (!accepted) {
      assert.equal(h.actions.length, 1);
      assert.equal(h.prompt.value, h.originalText);
      assert.equal(context.submittedDrafts.size, 0);
      assert.equal(context.busy, false);
    }
  }
});


function idleSendDisplayHarness(mode = "native") {
  const h = sendRecoveryHarness(), controls = cachedControlsHarness(h.context);
  const { context } = h, frames = [], reloads = [];
  const controlsQuery = context.$;
  Object.assign(context, {
    session: { ...context.session, runtime: { mode }, capabilities: { queueSendRecovery: true, compactionQueueSend: true } },
    relatedSessionView: null, recentHistoryPage: null, relatedThreadViews: new Map(), normalizeRelatedView: () => null,
    validRelatedThreadId: value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value),
    thread: { id: "main", status: { type: "idle" }, queuedMessages: [], queuedEdits: [] },
    turns: new Map([["previous", { id: "previous", status: "completed", items: [] }]]),
    notifiedQueue: [], notifiedQueueEdits: [], queueSnapshotVersion: null, retiredQueueEpochs: new Set(),
    recordDiagnostic() {}, compactionQueueSendReason: () => "",
    scheduleReload: () => reloads.push("thread"), reloadQueue: async () => reloads.push("queue"),
    renderMessages: () => frames.push(context.withSentMessageDisplays()),
    updateComposer: () => context.renderQueueArea(),
    $: (selector, root) => !root && selector === "#prompt" ? h.prompt : controlsQuery(selector, root),
  });
  vm.runInContext([
    sourceSection("function acceptedSendItem(", "async function confirmPendingSend("),
    (sourceSection("function queueSn", "function queueMessageTex") + "\n" + sourceSection("function reconcileQu", "async functi")),
    sourceSection("function applyQueued", "function con"),
  ].join("\n"), context);
  const snapshot = (messages, revision) => ({
    ok: true, threadId: "main", queuedMessages: messages, queuedEdits: [],
    queueEpoch: "send-display-epoch", queueRevision: revision
  });
  const queued = action => ({
    id: "server-message", text: action.payload.prompt, createdAt: 1, submission: { status: "queued" },
    ...(mode === "native"
      ? { serverQueuedMessageId: "native-message", submissionOptions: { clientUserMessageId: action.payload.clientUserMessageId } }
      : { clientUserMessageId: action.payload.clientUserMessageId })
  });
  const completeQueued = (action, messages, revision) => action.resolve({
    requestId: action.requestId, state: "completed",
    result: { ...snapshot(messages, revision), deliveryState: "queued", confirmed: true }
  });
  return { ...h, queue: controls.queue, frames, reloads, snapshot, queued, completeQueued };
}


const displayedUserMessages = context => context.withSentMessageDisplays().flatMap(turn => turn.items)
  .filter(item => item.type === "userMessage");


test("纯文件和文件夹输入经过原可靠发送，成功前不显示正文且旧服务保留附件", async () => {
  const h = idleSendDisplayHarness(), c = h.context, files = localInputFixtures();
  h.prompt.value = "";
  c.session.capabilities.localFileInput = true;
  c.composerLocalInputsSupported = () => false;
  c.composerLocalInputsPayload = () => files;
  c.snapshotDraft = () => ({ text: "", skills: [], attachments: structuredClone(files), goalMode: null });
  const sending = c.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].payload.prompt, "");
  assert.deepEqual(h.actions[0].payload.files, files);
  assert.equal(displayedUserMessages(c).length, 0);
  const action = h.actions[0];
  action.resolve({ requestId: action.requestId, state: "completed", result: {
    ok: true, threadId: "main", clientUserMessageId: action.payload.clientUserMessageId, deliveryState: "accepted"
  } });
  await sending;
  const confirmed = displayedUserMessages(c);
  assert.equal(confirmed.length, 1);
  assert.deepEqual(Array.from(confirmed[0].content, part => part.type), ["mention", "mention", "mention"]);
  assert.deepEqual(Array.from(confirmed[0].content, part => part.name), ["需求说明.txt", "素材", "空文件夹"]);
  assert.equal(confirmed[0].content.some(part => part.type === "text"), false);
  assert.equal(h.notices.length, 0);
  const old = sendRecoveryHarness();
  old.prompt.value = "";
  old.context.composerLocalInputsSupported = () => true;
  old.context.composerLocalInputsPayload = () => files;
  await old.context.sendMessage();
  assert.equal(old.actions.length, 0);
  assert.match(old.notices[0], /附件已保留/);
});


test("仅确认入队的消息留在队列，运行状态变化不能提前展示正文", async () => {
  for (const mode of ["native", "service"]) {
    const h = idleSendDisplayHarness(mode), { context } = h;
    context.thread.status = { type: "active" };
    const send = context.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    const action = h.actions[0], queued = h.queued(action);
    context.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
    h.completeQueued(action, [queued], 1);
    await send;
    assert.equal(h.queue.hidden, false);
    assert.equal(displayedUserMessages(context).length, 0);
    context.thread.status = { type: "idle" };
    context.renderMessages();
    assert.equal(displayedUserMessages(context).length, 0, "空闲本身不证明队列消息已发送");
    const accepted = { ...queued, remoteDeliveryState: "accepted" };
    context.applyQueueSnapshot("main", [accepted], [], h.snapshot([accepted], 2));
    assert.equal(displayedUserMessages(context).length, 1, "原生接受证据可确认后续自动发送");
    context.applyQueueSnapshot("main", [], [], h.snapshot([], 3));
    assert.equal(displayedUserMessages(context).length, 1);
    assert.equal(h.actions.length, 1);
  }
});


test("发送成功完整保留图片和技能，原生身份先到正文后到时不闪空", async () => {
  const h = idleSendDisplayHarness("service"), { context } = h;
  const image = { id: "image-1", name: "附件.png", dataUrl: "data:image/png;base64,AA==" };
  context.composerAttachmentsPayload = () => [image];
  context.session.capabilities.imageInput = true;
  context.snapshotDraft = () => ({ text: h.originalText, skills: [{ name: "示例", path: "/skills/example" }], attachments: [image] });
  const send = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  const action = h.actions[0];
  assert.equal(displayedUserMessages(context).length, 0);
  action.resolve({ requestId: action.requestId, state: "completed", result: {
    ok: true, threadId: "main", deliveryState: "accepted", result: { status: "sent", turnId: "native-turn" }
  } });
  await send;
  const confirmed = displayedUserMessages(context)[0];
  assert.equal(confirmed.content.find(part => part.type === "image").url, image.dataUrl);
  assert.equal(confirmed.content.find(part => part.type === "skill").name, "示例");
  context.turns.set("native-turn", { id: "native-turn", items: [{ id: "native-input", type: "userMessage",
    clientId: action.payload.clientUserMessageId, content: [] }] });
  const adopted = displayedUserMessages(context);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].id, "native-input");
  assert.equal(adopted[0].content.find(part => part.type === "image").url, image.dataUrl);
  assert.equal(h.actions.length, 1);
});


test("重进成功消息缓存后原生跨轮接替，正文和附件保留且只显示一次", () => {
  for (const remoteHistoryContext of [false, true]) {
    const { context } = idleSendDisplayHarness();
    const cached = { id: "cached-input", type: "userMessage", clientId: "cache-client",
      remotePendingInput: true, remoteConfirmedInput: true, remoteDirectSend: true,
      content: [{ type: "text", text: "已成功消息" }, { type: "image", url: "data:image/png;base64,AA==" }] };
    context.turns.set("cached-turn", { id: "cached-turn", status: "completed", items: [cached] });
    context.turns.set("native-turn", { id: "native-turn", status: "completed", items: [
      { id: "native-input", type: "userMessage", clientId: "cache-client", remoteHistoryContext, content: [] }
    ] });
    const messages = displayedUserMessages(context);
    assert.equal(messages.length, 1, "分页补回的原生输入也应接替缓存中的成功副本");
    assert.equal(messages[0].id, "native-input");
    assert.equal(messages[0].content.length, 2);
    context.turns.clear();
    assert.equal(displayedUserMessages(context).length, 1, "原生接替后短暂空历史也不能删除已显示消息");
  }
});


test("Claude 和 AGY 的文件展示原文随原生接替及历史重读保留，普通路径引用不被隐藏", async () => {
  const source = await loadHarnessAppSource();
  const display = rawVm.createContext({});
  rawVm.runInContext(source.moduleText("features/messages/user-content.js"), display);
  for (const backend of ["claude", "antigravity"]) for (const prompt of ["查看第一行", ""]) {
    const { context } = idleSendDisplayHarness();
    const files = [{ kind: "file", name: "SKILL (1).md", path: "/fixture/SKILL (1).md" },
      { kind: "folder", name: "中文目录", path: "/fixture/中文目录" }];
    const transport = `${prompt}\n\n附加的本地文件和文件夹：\n"/fixture/SKILL (1).md"\n"/fixture/中文目录"`;
    const payload = { threadId: "main", clientUserMessageId: `${backend}-files`, prompt, files };
    context.confirmSendDisplay(payload, { ok: true, threadId: "main", turnId: "native-turn", deliveryState: "accepted" });
    assert.equal(displayedUserMessages(context)[0].content.filter(part => part.type === "mention").length, 2);
    const native = { id: "native-user", type: "userMessage", clientId: payload.clientUserMessageId,
      content: [{ type: "text", text: transport }], displayText: prompt, fileAttachments: files };
    context.turns.set("native-turn", { id: "native-turn", items: [native] });
    const adopted = displayedUserMessages(context);
    assert.equal(adopted.length, 1);
    assert.equal(adopted[0].fileAttachments.length, 2);
    assert.equal(display.userDisplayContent(adopted[0]).text, prompt);
    assert.equal(display.messageCopyText(adopted[0]), prompt);
    assert.equal(adopted[0].content[0].text, transport, "展示不能改写原生输入");
    context.clearSentMessageDisplays("main");
    context.turns.clear();
    context.turns.set("native-turn", { id: "native-turn", items: [JSON.parse(JSON.stringify(native))] });
    assert.equal(displayedUserMessages(context)[0].fileAttachments.length, 2, "重开不能依赖发送窗口缓存");
    assert.equal(display.userDisplayContent(displayedUserMessages(context)[0]).text, prompt);
    const quote = { type: "userMessage", content: [{ type: "text", text: transport }] };
    assert.equal(display.userDisplayContent(quote).text, transport, "没有后端核对信息时保留原文");
  }
});


test("附件展示元数据仅随相同正文合并，编辑后的新正文不能沿用旧文件或旧文字", async () => {
  const source = await loadHarnessAppSource();
  const context = rawVm.createContext({ messageImageMediaReads: new WeakMap() });
  rawVm.runInContext(source.moduleText("features/conversation/transcript-events.js"), context);
  const previous = { id: "user", type: "userMessage", content: [{ type: "text", text: "原生路径块" }],
    displayText: "原问题", fileAttachments: [{ kind: "folder", name: "目录", path: "/fixture/目录" }] };
  const unchanged = context.mergeItemProjection(previous, {
    id: "user", type: "userMessage", content: structuredClone(previous.content)
  });
  assert.equal(unchanged.displayText, "原问题");
  assert.equal(unchanged.fileAttachments.length, 1);
  const changed = context.mergeItemProjection(previous, {
    id: "user", type: "userMessage", content: [{ type: "text", text: "新问题" }]
  });
  assert.equal(changed.displayText, undefined);
  assert.equal(changed.fileAttachments, undefined);
  const enriched = context.mergeItemProjection(previous, {
    id: "user", type: "userMessage", content: [{ type: "text", text: "新原生路径块" }],
    displayText: "", fileAttachments: [{ kind: "file", name: "新附件", path: "/fixture/new" }]
  });
  assert.equal(enriched.displayText, "");
  assert.equal(enriched.fileAttachments[0].name, "新附件");
});


test("附件边界：已核对原文不再解释为 Codex 包装，复制和编辑保留用户完整内容", async () => {
  const source = await loadHarnessAppSource(), context = rawVm.createContext({});
  rawVm.runInContext(source.moduleText("features/messages/user-content.js"), context);
  for (const text of [
    "这是文档示例\n## My request:\n保留标题之前的内容",
    "# Browser comments:\n## Comment 1\nComment:\n这也是原文\n## My request:\n末尾",
    '<send_user_message_question_reply>[{"questionItemId":"q","question":"示例","answer":"原文"}]</send_user_message_question_reply>',
  ]) {
    const item = { type: "userMessage", displayText: text,
      content: [{ type: "text", text: `${text}\n\n附加的本地文件和文件夹：\n"/fixture/file"` }] };
    assert.equal(context.userDisplayContent(item).text, text);
    assert.equal(context.messageCopyText(item), text);
    const unavailable = { ...item, displayText: null, fileAttachments: [] };
    assert.equal(context.userDisplayContent(unavailable).text, item.content[0].text,
      "暂存核对失败时应完整展示原生文本，不能再次剥离用户标题");
  }
});


test("附件边界：不同消息和明确失效结果不复用旧展示元数据", async () => {
  const source = await loadHarnessAppSource(), context = rawVm.createContext({ messageImageMediaReads: new WeakMap() });
  rawVm.runInContext(source.moduleText("features/conversation/transcript-events.js"), context);
  const previous = { id: "one", type: "userMessage", displayText: "原问题",
    content: [{ type: "text", text: "同一文字" }], fileAttachments: [{ name: "file", path: "/fixture/file" }] };
  const foreign = context.mergeItemProjection(previous, { id: "two", type: "userMessage", content: previous.content });
  assert.equal(foreign.displayText, undefined);
  assert.equal(foreign.fileAttachments, undefined, "文字相同不足以借用另一条消息的附件");
  const invalidated = context.mergeItemProjection(previous, {
    id: "one", type: "userMessage", content: previous.content, displayText: null, fileAttachments: []
  });
  assert.equal(invalidated.displayText, null);
  assert.equal(invalidated.fileAttachments.length, 0);
});


test("历史同步空档内连续成功的消息按确认顺序显示，队列登记顺序不能把正文倒排", () => {
  const { context } = idleSendDisplayHarness();
  const first = { threadId: "main", clientUserMessageId: "first", prompt: "先登记后发送" };
  const second = { threadId: "main", clientUserMessageId: "second", prompt: "后登记先发送" };
  context.rememberSendDisplay(first);
  context.rememberSendDisplay(second);
  context.confirmSendDisplay(second, { ok: true, threadId: "main", deliveryState: "accepted" });
  context.confirmSendDisplay(first, { ok: true, threadId: "main", deliveryState: "accepted" });
  assert.deepEqual(Array.from(displayedUserMessages(context), item => item.clientId), ["second", "first"]);
  context.applyQueueSnapshot("main", [], [], { queueEpoch: "order", queueRevision: 1 });
  assert.deepEqual(Array.from(displayedUserMessages(context), item => item.clientId), ["second", "first"]);
});


test("主会话和侧边会话的长轮次分页输入接替发送副本，附件、回复顺序与分页锚点保持一致", () => {
  for (const kind of ["main", "side"]) for (const withImage of [false, true])
    for (const receiptFirst of [false, true]) {
      const { context } = sentDisplayWindowHarness();
      Object.assign(context, {
        selectedId: kind, relatedSessionView: kind === "side" ? { kind: "side", parentId: "parent" } : null,
        transcriptEvents: new Map(), itemVersions: new Map(), turnVersions: new Map(),
        turnFieldVersions: new Map(), partialItems: new Set(),
      });
      vm.runInContext([
        (sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
        sourceSection("function mergeLi"), sourceSection("function mergeRe"),
        sourceSection("function mergeHi", "async functi"),
      ].join("\n"), context);
      const image = { url: "data:image/png;base64,AA==" };
      const payload = { threadId: kind, clientUserMessageId: "page-client", prompt: "生成效果图",
        images: withImage ? [image] : [] };
      const receipt = { ok: true, threadId: kind, turnId: "long-turn",
        clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" };
      const input = { id: "native-input", type: "userMessage", clientId: payload.clientUserMessageId,
        content: [{ type: "text", text: payload.prompt },
          ...(withImage ? [{ type: "image", url: image.url }] : [])] };
      const items = [input, ...Array.from({ length: 82 }, (_, index) => ({
        id: `tool-${index}`, type: "commandExecution", status: "completed", command: "echo check",
      })), { id: "final", type: "agentMessage", text: "效果图已生成", phase: "final_answer" }];
      context.rememberSendDisplay(payload);
      if (receiptFirst) context.confirmSendDisplay(payload, receipt);
      // 主会话和侧边历史都按最新 40 条记录返回，并额外补回被分页截走的原生首条输入。
      let turn = context.mergeHistoryTurn({ id: "long-turn", status: "completed",
        items: [{ ...input, remoteHistoryContext: true }, ...items.slice(-40)],
        itemsPageComplete: true, itemsComplete: false, itemsNextCursor: "older-page" }, 0);
      context.turns.set(turn.id, turn);
      if (!receiptFirst) {
        context.withSentMessageDisplays();
        context.confirmSendDisplay(payload, receipt);
      }
      const checkDisplay = () => {
        const displayed = context.withSentMessageDisplays()[0].items;
        const messages = displayed.filter(item => item.type === "userMessage");
        assert.equal(messages.length, 1, `${kind} 的分页输入不能在回复后再显示一份`);
        assert.equal(messages[0].id, input.id);
        assert.equal(messages[0].remotePendingInput, undefined);
        assert.equal(messages[0].content.filter(part => part.type === "image").length, withImage ? 1 : 0);
        assert.equal(displayed[0].id, input.id);
        assert.equal(displayed.at(-1).id, "final");
      };
      checkDisplay();
      assert.equal(turn.items.length, 41, "发送副本接替不修改历史源数组");
      assert.equal(turn.items[0].remoteHistoryContext, true, "保留分页标记，不能把补回输入当作游标");
      assert.equal(turn.itemsCursorAnchor, items.at(-40).id);
      for (const [page, next] of [[items.slice(4, 44), "first-page"], [items.slice(0, 4), null]]) {
        turn = context.mergeHistoryTurn({ id: turn.id, items: page, itemsPageComplete: true,
          itemsComplete: next === null, itemsNextCursor: next }, 0,
        { older: true, beforeId: turn.itemsCursorAnchor });
        context.turns.set(turn.id, turn);
        checkDisplay();
      }
      assert.deepEqual(Array.from(turn.items, item => item.id), items.map(item => item.id));
      assert.equal(turn.itemsComplete, true);
      assert.equal(turn.itemsNextCursor, null);
    }
});


test("分页补回输入只按稳定身份接替，不合并同文新消息或确认未送达输入", () => {
  for (const confirmed of [false, true]) {
    const { context, user } = sentDisplayWindowHarness();
    const payload = { threadId: "main", clientUserMessageId: "new-client", prompt: "继续" };
    context.turns.set("old-turn", { id: "old-turn", status: "completed", items: [
      user("old", "old-client", payload.prompt, { remoteHistoryContext: true }),
      { id: "old-final", type: "agentMessage", text: "上一轮已完成" },
    ] });
    context.rememberSendDisplay(payload);
    if (confirmed) context.confirmSendDisplay(payload, { ok: true, threadId: "main", deliveryState: "accepted" });
    const messages = displayedUserMessages(context);
    assert.deepEqual(Array.from(messages, item => item.clientId),
      confirmed ? ["old-client", "new-client"] : ["old-client"]);
    assert.equal([...context.sentMessageDisplays.values()][0].confirmed, confirmed);
  }
});


test("切换会话后只读到最新几轮时，已被原生接替的旧消息不按旧窗口位置补插", () => {
  const { context, turn, texts } = sentDisplayWindowHarness();
  context.turns = new Map([["early", turn("early", "early-client", "早期消息")]]);
  // Codex 队列自动投递不给 accepted，原生正文出现后才确认；“立即发送”先由成功回执确认，再由原生正文接替。
  context.reconcileSentMessageDisplays("main", [{ id: "queued-x", clientUserMessageId: "x", text: "队列消息",
    submission: { status: "queued" } }]);
  context.turns.set("turn-x", turn("turn-x", "x", "队列消息"));
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "y", prompt: "立即发送消息" },
    { ok: true, threadId: "main", clientUserMessageId: "y", deliveryState: "accepted", turnId: "turn-y" });
  context.turns.set("turn-y", turn("turn-y", "y", "立即发送消息"));
  assert.deepEqual(texts(), ["早期消息", "队列消息", "立即发送消息"]);
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "z", prompt: "尚未同步的成功消息" },
    { ok: true, threadId: "main", clientUserMessageId: "z", deliveryState: "accepted" });

  // 切到其他会话再切回：清空旧轮次后重新读取，最新一页不含旧消息所在轮次。
  context.settleSentMessageDisplays("main");
  context.turns = new Map([["latest", turn("latest", "latest-client", "最近一轮")],
    ["running", turn("running", "running-client", "执行中的提问", "inProgress")]]);
  assert.deepEqual(texts(), ["最近一轮", "执行中的提问", "尚未同步的成功消息"],
    "旧消息属于未加载的更早历史，不能补到执行中轮次前后；仍未见原生正文的成功消息继续显示");

  // 加载更早历史后，旧消息回到所在轮次且各只显示一次。
  context.turns = new Map([["turn-x", turn("turn-x", "x", "队列消息")],
    ["turn-y", turn("turn-y", "y", "立即发送消息")], ...context.turns]);
  const loaded = texts();
  assert.deepEqual(loaded.slice(0, 2), ["队列消息", "立即发送消息"]);
  assert.equal(loaded.filter(text => text === "队列消息" || text === "立即发送消息").length, 2);

  // 切回后本视图内接替的消息仍保留原保护：整轮暂缺时不消失。
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "w", prompt: "切回后发送" },
    { ok: true, threadId: "main", clientUserMessageId: "w", deliveryState: "accepted", turnId: "turn-w" });
  context.turns.set("turn-w", turn("turn-w", "w", "切回后发送"));
  assert.equal(texts().filter(text => text === "切回后发送").length, 1);
  context.turns.delete("turn-w");
  assert.equal(texts().filter(text => text === "切回后发送").length, 1, "本视图内已显示的成功消息不因整轮暂缺消失");
});


test("重启后从缓存恢复的原生副本以新读取的历史为准，旧缓存补插轮次不再插到执行中轮次之前", () => {
  const { context, user, turn, texts } = sentDisplayWindowHarness();
  const copy = (id, clientId, text) => ({ id, status: "completed",
    items: [user(id, clientId, text, { remoteConfirmedInput: true })] });
  // 旧版本把补插出来的原生副本当作完成轮次写入缓存；未见原生正文的成功投影也随缓存恢复。
  context.turns = new Map([
    ["latest", copy("latest", "latest-client", "最近一轮")],
    ["turn-y", copy("turn-y", "y", "立即发送消息")],
    ["turn-x", copy("turn-x", "x", "队列消息")],
    ["remote-confirmed-turn:p", { id: "remote-confirmed-turn:p", status: "completed", items: [
      { id: "remote-confirmed-input:p", type: "userMessage", clientId: "p", remotePendingInput: true,
        remoteConfirmedInput: true, content: [{ type: "text", text: "尚未同步的成功消息" }] }] }],
  ]);
  assert.equal(texts().length, 4, "恢复缓存时先按缓存显示");
  // 最新一页只有最近两轮，核对缓存时已剪除多出的旧轮次。
  context.turns = new Map([["latest", turn("latest", "latest-client", "最近一轮")],
    ["running", turn("running", "running-client", "执行中的提问", "inProgress")]]);
  assert.deepEqual(texts(), ["最近一轮", "执行中的提问", "尚未同步的成功消息"]);
});


test("离开会话时只缓存已加载轮次和未见原生正文的成功投影，补插的原生副本不写成历史轮次", () => {
  const saved = [], persisted = [];
  const { context, turn, texts } = sentDisplayWindowHarness();
  Object.assign(context, {
    historyInitialized: true, historyCursor: "older-cursor", recentHistoryPage: null, sidebar: null,
    thread: { title: "会话", cwd: "/project" }, transcriptEvents: new Map(), relatedSessionView: null,
    relatedReturnTranscript: null, renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    rememberThreadDisplay() {}, threadDeleted: () => false, threadEphemeralState: () => undefined,
    readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }), normalizeRelatedView: () => null,
    rememberReadingPosition() {},
    transcriptCache: { put: (_device, _id, snapshot, view) => { saved.push({ snapshot, view }); return snapshot; } },
    cacheDisplayData: (_kind, _id, value) => persisted.push(value),
  });
  vm.runInContext((sourceSection("function rememberTranscr") + "\n" + sourceSection("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(")), context);
  context.turns = new Map([["turn-x", turn("turn-x", "x", "已接替消息")], ["latest", turn("latest", "latest-client", "最近一轮")]]);
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "x", prompt: "已接替消息" },
    { ok: true, threadId: "main", clientUserMessageId: "x", deliveryState: "accepted", turnId: "turn-x" });
  context.withSentMessageDisplays();
  context.turns.delete("turn-x");
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "p", prompt: "尚未同步的成功消息" },
    { ok: true, threadId: "main", clientUserMessageId: "p", deliveryState: "accepted" });
  assert.deepEqual(texts(), ["已接替消息", "最近一轮", "尚未同步的成功消息"], "当前视图仍保持已显示的消息");
  context.rememberTranscript({ retainView: true });
  const [{ snapshot, view }] = saved;
  assert.deepEqual(Array.from(snapshot.turns, item => item.id), ["latest", "remote-confirmed-turn:p"]);
  assert.deepEqual([...view.turns.keys()], ["latest", "remote-confirmed-turn:p"]);
  assert.deepEqual(Array.from(persisted[0].turns, item => item.id), ["latest", "remote-confirmed-turn:p"]);
});


test("切换会话清空旧轮次后沉淀之前已接替的成功记录", async () => {
  const h = sideCreationNavigationHarness(), calls = [];
  Object.assign(h.context, { threadEphemeralState: () => false, isMissingThreadError: () => false,
    notifiedQueue: null, notifiedQueueEdits: null });
  h.context.turns.set("main-turn", { id: "main-turn", status: "completed", items: [] });
  h.context.settleSentMessageDisplays = id => calls.push({ id, loadedTurns: h.context.turns.size });
  await h.context.selectThread("other");
  assert.equal(h.context.selectedId, "other");
  assert.deepEqual(calls, [{ id: "other", loadedTurns: 0 }]);
});


test("升级后恢复旧缓存时剔除旧版补插的提问轮次，真实轮次和仍未同步的成功投影保留", () => {
  const { context, user, turn, texts } = sentDisplayWindowHarness();
  const legacy = (id, clientId, text) => ({ id, status: "completed",
    items: [user(id, clientId, text, { remoteConfirmedInput: true })] });
  const cached = { transcriptEvents: [], historyCursor: "older-cursor", followMessages: true, turns: [
    { ...turn("latest", "latest-client", "最近一轮"), startedAt: 1, itemsView: "full" },
    legacy("turn-y", "y", "立即发送消息"), legacy("turn-x", "x", "队列消息"),
    { id: "question-only", status: "completed", startedAt: 2, itemsView: "full",
      items: [user("question-only", "q", "只有提问的真实轮次", { remoteConfirmedInput: true })] },
    { id: "remote-confirmed-turn:p", status: "completed", items: [{ id: "remote-confirmed-input:p",
      type: "userMessage", clientId: "p", remotePendingInput: true, remoteConfirmedInput: true,
      content: [{ type: "text", text: "尚未同步的成功消息" }] }] },
  ] };
  Object.assign(context, {
    relatedReturnTranscript: null, relatedSessionView: null, relatedThreadViews: new Map(), readScope: null,
    renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    transcriptCache: { get: () => cached, takeView: () => null, remove() {} },
    normalizeRelatedView: () => null, syncRelatedSessionLayout() {}, replaceTranscriptEvents() {},
    renderMessages() {}, $: () => null,
  });
  vm.runInContext((sourceSection("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(") + "\n" + sourceSection("function restoreTran")), context);
  assert.equal(context.restoreTranscript("main"), cached);
  assert.deepEqual([...context.turns.keys()], ["latest", "question-only", "remote-confirmed-turn:p"]);
  assert.deepEqual(texts(), ["最近一轮", "只有提问的真实轮次", "尚未同步的成功消息"]);
});


test("暂停、结果未知和其他设备抢先执行都不能在成功前产生正文气泡", async () => {
  for (const outcome of ["paused", "unknown", "peer-turn"]) {
    const h = idleSendDisplayHarness(), { context } = h;
    const send = context.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    const action = h.actions[0], queued = h.queued(action);
    if (outcome === "paused") queued.pausedReason = "原生尚未接收";
    if (outcome === "unknown") queued.submission = { status: "outcome-unknown" };
    if (outcome === "peer-turn") context.thread.status = { type: "active" };
    context.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
    assert.equal(displayedUserMessages(context).length, 0);
    h.completeQueued(action, [queued], 1);
    await send;
    assert.equal(displayedUserMessages(context).length, 0);
    assert.equal(h.queue.hidden, false);
  }
});


test("授权清理后迟到发送回执不展示旧正文，也不删除新授权的展示记录", async () => {
  const h = idleSendDisplayHarness(), { context } = h;
  const send = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  const action = h.actions[0];
  context.clearPrivateInputs();
  assert.equal(context.sentMessageDisplays.size, 0);
  context.session = { ...context.session, device: { id: "device-b", createdAtMs: 2 } };
  const record = context.rememberSendDisplay({ threadId: "main", clientUserMessageId: "new-client", prompt: "新输入" });
  action.resolve({ requestId: action.requestId, state: "completed", result: {
    ok: true, threadId: "main", deliveryState: "accepted"
  } });
  await send;
  assert.equal(context.sentMessageDisplays.size, 1);
  assert.equal([...context.sentMessageDisplays.values()][0], record);
  assert.equal(displayedUserMessages(context).length, 0);
});


test("真实渲染入口过滤未确认占位，已确认正文在后续渲染保留", () => {
  const h = idleSendDisplayHarness(), { context } = h;
  context.turns.set("native-pending", { id: "native-pending", items: [{ id: "pending-user", type: "userMessage",
    remotePendingInput: true, clientId: "pending", content: [{ type: "text", text: "尚未成功" }] }] });
  const originalQuery = context.$, messagesRoot = { scrollHeight: 0, scrollTop: 0 };
  Object.assign(context, {
    messageFrame: null, followMessages: true, composerScroll: null,
    visibleTaskTurn,
    cancelAnimationFrame() {}, scheduleMermaidBlocks() {},
    renderTurnPlan() { return null; },
    getMainConversationPane: () => null,
    $: (selector, root) => !root && selector === "#messages" ? messagesRoot : originalQuery(selector, root),
  });
  const pane = {
    mode: "main",
    threadId: "main",
    root: messagesRoot,
    turns: context.turns,
    followMessages: true,
    sessionPlan: null,
    creating: false,
    backend: "codex",
    thread: context.thread,
    capabilities: { allowEdit: true, allowFork: true, allowCreating: true },
    reconcileSentDisplays: () => context.reconcileSentMessageDisplays("main", context.currentThreadDisplay()?.queuedMessages),
    getSortedTurns: () => context.withSentMessageDisplays(),
  };
  vm.runInContext(sourceSection("function renderMessages(", "  loadMessageSkillChoices(sorted.flatMap")
    .replace("function renderMessages(", "function projectDisplayTurns(") + "\nreturn sorted;\n}", context);
  assert.equal(context.projectDisplayTurns(true, pane).flatMap(turn => turn.items).length, 0);
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "success", prompt: "已经成功" },
    { ok: true, threadId: "main", deliveryState: "accepted" });
  assert.equal(context.projectDisplayTurns(true, pane).flatMap(turn => turn.items).length, 1);
  context.clearSentMessageDisplays("main");
  assert.equal(context.projectDisplayTurns(true, pane).flatMap(turn => turn.items).length, 0, "明确回退可清除成功展示缓存");
});


test("发送网络结果未知保留草稿和原回执，核对成功前没有正文也不重发", async () => {
  const h = idleSendDisplayHarness("service"), { context } = h;
  let receiptChecks = 0;
  context.resolvePending = async () => { receiptChecks++; };
  const send = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  const action = h.actions[0], queued = h.queued(action);
  context.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
  action.reject(new TypeError("network unavailable"));
  await send;
  assert.equal(context.pending.id, action.requestId);
  assert.equal(context.pending.payload.clientUserMessageId, action.payload.clientUserMessageId);
  assert.equal(h.prompt.value, h.originalText);
  assert.equal(context.drafts.get("main"), h.originalText);
  assert.equal(displayedUserMessages(context).length, 0);
  assert.equal(h.queue.querySelector(".queued-steer-button").disabled, true);
  assert.equal(receiptChecks, 1);
  assert.equal(h.actions.length, 1);
});


test("成功消息沿用普通用户气泡，正文不附加发送中或等待同步标签", () => {
  const element = (tag, className = "", text = "") => ({
    tag, className, text, children: [], classList: { add() {}, remove() {} },
  });
  const context = vm.createContext({ nativeConnectionVersion: 1,
    element, editingMessage: null, selectedId: "main", $: () => null,
    userDisplayContent: item => ({ text: item.content[0].text }),
    setMarkdown: (node, text) => { node.text = text; }, userMessageSkillOptions: () => ({}),
    reconcileChildren: (node, children) => { node.children = children; },
    bindMessageVideos() {}, prepareRemoteTunnelAccess() {},
  });
  vm.runInContext(sourceSection("function renderItem(", '  if (item.type === "agentMessage"')
    + "\nreturn null;\n}", context);
  for (const confirmed of [false, true]) {
    const node = context.renderItem({ id: "input", type: "userMessage", remoteDirectSend: confirmed,
      content: [{ type: "text", text: "成功输入" }] });
    assert.equal(node.className, "message user-message");
    assert.equal(node.children.length, 1);
    assert.equal(node.children[0].text, "成功输入");
  }
});


test("旧授权普通发送的迟到成功不得清理新授权同键同内容草稿或刷新新授权页面", async () => {
  for (const change of ["device", "created-at", "generation"]) {
    const { context, actions, draftRemovals, reads, originalText, complete } = sendRecoveryHarness();
    const oldSend = context.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(actions.length, 1);
    context.session = { device: { id: change === "device" ? "device-b" : "device-a",
      createdAtMs: change === "created-at" ? 2 : 1 }, capabilities: {} };
    if (change === "generation") ++context.recoveryGeneration;
    context.recoveryScope = context.privateInputScope(context.session);
    context.pending = null; ++context.selectionVersion;
    context.drafts = new Map([["main", originalText]]);
    complete(0);
    await oldSend;
    assert.equal(context.drafts.get("main"), originalText, change);
    assert.deepEqual(draftRemovals, [], change);
    assert.deepEqual(reads, [], change);
  }
});


test("清理旧授权后立即允许新发送，旧发送迟到成功不能释放新发送的busy或清理新稿", async () => {
  const { context, actions, notices, originalText, complete } = sendRecoveryHarness();
  const oldSend = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  await context.clearPrivateInputs();
  assert.equal(context.busy, false);
  assert.equal(context.sending, null);
  context.session = { device: { id: "device-b", createdAtMs: 2 }, capabilities: {} };
  context.recoveryScope = context.privateInputScope(context.session); ++context.selectionVersion;
  context.drafts.set("main", originalText);
  const newSend = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions.length, 2);
  const currentSending = context.sending;
  complete(0);
  await oldSend;
  assert.equal(context.busy, true);
  assert.equal(context.sending, currentSending);
  assert.equal(context.drafts.get("main"), originalText);
  assert.deepEqual(notices, []);
  complete(1);
  await newSend;
  assert.equal(context.busy, false);
  assert.equal(context.sending, null);
  assert.equal(context.drafts.has("main"), false);
});


test("同授权切到另一会话后原发送成功仍清理原稿，不清当前会话新稿", async () => {
  const { context, complete, prompt } = sendRecoveryHarness();
  const send = context.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  context.selectedId = "control"; context.thread = { id: "control" }; ++context.selectionVersion;
  context.drafts.set("control", "另一会话的新稿"); prompt.value = "另一会话的新稿";
  complete(0);
  await send;
  assert.equal(context.drafts.has("main"), false);
  assert.equal(context.drafts.get("control"), "另一会话的新稿");
  assert.equal(prompt.value, "另一会话的新稿");
});


function answeredQuestionReadHarness({ loading = false } = {}) {
  const { context, threadReads } = queueReloadHarness(), frames = [];
  const question = id => ({ id, method: "remote/requestUserInputAsync", params: { questions: [{ id: `${id}-field` }] } });
  const first = question("answered"), remaining = question("remaining");
  const blocking = { id: "blocking", method: "item/tool/requestUserInput", params: {} };
  const key = JSON.stringify(["device-a", "main", first.id]);
  Object.assign(context, {
    session: { device: { id: "device-a", createdAtMs: 1 } },
    thread: loading ? null : { id: "main", requests: [first, remaining, blocking] },
    questionReplyReceipts: new Map([[key, {
      id: "answer-receipt", deviceId: "device-a", threadId: "main", requestId: first.id, state: "unknown",
    }]]),
    questionDrafts: new Map([[key, new Map([["answered-field", "原回答"]])],
      [JSON.stringify(["device-a", "main", remaining.id]), new Map([["remaining-field", "保留未提交回答"]])]]),
    notifiedQuestions: null, sessionStorage: { setItem() {} }, renderSidebar() {}, approvalSignature: null,
    renderApprovals: () => frames.push({ ids: (context.thread?.requests || []).map(request => request.id),
      locked: context.questionReplyReceipts.has(key) }),
  });
  vm.runInContext((sourceSection("function replaceAsyn", "function com") + "\n" + sourceSection("async function applyQues", "async functi")), context);
  const completeRead = (index, requests) => threadReads[index].resolve({
    thread: { id: "main", title: "测试问答", cwd: "", requests },
  });
  return { context, threadReads, frames, key, first, remaining, blocking, completeRead };
}


for (const loading of [false, true]) test(`问答成功后迟到旧读不复活原题且保留其他题${loading ? "，当前详情仍在加载" : ""}`, async () => {
  const { context, threadReads, frames, key, first, remaining, blocking, completeRead } = answeredQuestionReadHarness({ loading });
  const oldRead = context.reloadThread();
  const success = context.applyQuestionReceipt(key, {
    requestId: "answer-receipt", state: "completed",
    result: { ok: true, threadId: "main", requestId: first.id },
  });
  completeRead(0, [first, remaining, blocking]);
  await new Promise(resolve => setImmediate(resolve));
  const beforeFresh = (context.thread?.requests || []).map(request => request.id);
  const readsBeforeFresh = threadReads.length;
  if (threadReads[1]) completeRead(1, [remaining, blocking]);
  await Promise.all([oldRead, success]);
  assert.equal(readsBeforeFresh, 2);
  assert.equal(beforeFresh.includes(first.id), false);
  assert.equal(frames.some(frame => frame.ids.includes(first.id) && !frame.locked), false);
  assert.equal(context.questionReplyReceipts.has(key), false);
  assert.deepEqual(context.thread.requests.map(request => request.id), [remaining.id, blocking.id]);
  assert.equal(context.questionDrafts.get(JSON.stringify(["device-a", "main", remaining.id])).get("remaining-field"),
    "保留未提交回答");
});


test("实际offline再online回调立即退役旧显示读取并启动新读，保留原写和草稿", async () => {
  const { context, refreshes, pendingWrite } = lifecycle(), listeners = new Map();
  Object.assign(context, {
    window: { addEventListener: (name, callback) => listeners.set(name, callback) },
    navigator: { onLine: true }, initialAuthenticationRequired: false, connecting: null, recoveryErrorSilenceDepth: 0,
    stream: null, connected: false,
    stopCatalogRefresh() {}, setConnection: value => { context.connected = value; },
    recoverQuestionReceipts() {}, refreshCachedCatalogs() {}, ensureStream() {},
    connectionRecoveryRequest: null, privateInputScope: value => value?.device?.id,
    startConnectionPoll() {}, cancelConnectionProbe() {}, renderConnectionIndicator() {},
    syncConnectionState: async source => {
      assert.equal(source, context.stream);
      context.connected = true;
      return true;
    },
    showConnectionRecovery() {},
    DOMException,
    selectedId: "thread-a", reloadScheduledMessages: async () => {},
  });
  vm.runInContext([
    sourceSection("async function refreshConnectedSession(", "function setConnection("),
    sourceSection("function withRecoveryErrorSilence(", "async function refreshAll("),
    (sourceSection("function probeCo") + "\n" + sourceSection("function retryCo", "function ins")),
    sourceSection('window.addEventListener("online",', 'document.addEventListener("visibilitychange", () => {\n    if (document.hidden) {\n      stopCatalogRefresh();'),
  ].join("\n"), context);
  const oldRefresh = context.refreshAll();
  listeners.get("offline")(); listeners.get("online")();
  await new Promise(resolve => setImmediate(resolve));
  const readsBeforeOldFinished = refreshes.length, generation = context.foregroundReadGeneration;
  for (const request of refreshes) request.resolve();
  await new Promise(resolve => setImmediate(resolve));
  for (const request of refreshes) request.resolve();
  await oldRefresh;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readsBeforeOldFinished, 2);
  assert.equal(generation, 1);
  assert.equal(pendingWrite.signal.aborted, false);
  assert.equal(context.pending.id, "original-write");
  assert.equal(context.drafts.get("thread-a"), "保留原草稿");
});
