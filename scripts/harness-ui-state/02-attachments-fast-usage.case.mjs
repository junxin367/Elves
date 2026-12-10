import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { copyLocalInput, desktopImagePattern, imageAttachmentPayload, isLocalInput, localInputBridge, stagedImageUrl, stagedVideoPosterUrl, stagedVideoUrl, validateLocalInputs } from "../../assets/harness/local-inputs.js";
import { captureTransferInputs, hasTransferFiles, readTransferInputs, stageTransferredInputs } from "../../assets/harness/transfer-inputs.js";
import {
  deferred,
  devServerSource,
  mountSingleSourceMainPane,
  nodeVm,
  sourceSection,
  vm,
  wiredVm,
} from "./shared-core.mjs";
import {
  localFileBrowserHarness,
  localInputFixtures,
  threadDisplayCacheHarness,
  usageBarPercent,
} from "./shared-harnesses.mjs";

test("正文浏览器菜单沿用平台入口和所属会话，切换授权后旧菜单不能再打开", async () => {
  for (const android of [true, false]) {
    const h = localFileBrowserHarness({ android, desktop: false });
    Object.assign(h.context, { pageLeaving: false,
      session: { device: { id: "menu-device" } }, thread: { id: "thread-1", cwd: "E:/repo" },
      privateInputScope: value => value?.device.id, localFileReference, copyText() {},
      fileOpenInMenu: () => ({ disabled: false, submenu: [], openTarget() {} }),
    });
    nodeVm.runInContext(sourceSection("function localFileMenuOwner("), h.context);
    const actions = h.context.localFileReferenceActions();
    // UI-005：Markdown/代码不展示浏览器入口；HTML 展示浏览器入口且不依赖正文预览回调。
    assert.equal(actions.getMenuOptions("./README.md", null).find(o => o.value === "openBrowser"), undefined);
    const options = actions.getMenuOptions("./index.html", null);
    const browserOption = options.find(o => o.value === "openBrowser");
    assert.ok(browserOption);
    assert.equal(browserOption.disabled, false, "浏览器入口不依赖正文预览回调");
    browserOption.action();
    await new Promise(resolve => setImmediate(resolve));
    if (android) {
      assert.equal(h.opened[0][0], "android");
      assert.equal(new URL(h.opened[0][1]).pathname, "/api/workspace/view/thread-1/E%3A/repo/index.html");
      assert.deepEqual(h.requests, []);
    } else {
      assert.deepEqual(h.requests[0], ["/api/workspace/open-browser", { threadId: "thread-1", path: "E:/repo/index.html" }]);
      assert.deepEqual(h.opened, []);
    }
    h.context.session = { device: { id: "other-device" } };
    browserOption.action();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(android ? h.opened.length : h.requests.length, 1);
    assert.deepEqual(h.notices, []);
  }
});


test("Android 浏览器文件地址保留绝对路径及编码，拒绝父级路径且失败不转系统浏览器", async () => {
  const h = localFileBrowserHarness({ android: true });
  await h.context.openLocalFileInBrowser("/home/junes/文档/文件 #1.html");
  const url = new URL(h.opened[0][1]);
  assert.equal(url.pathname, "/api/workspace/view/thread-1/%2Fhome/junes/%E6%96%87%E6%A1%A3/%E6%96%87%E4%BB%B6%20%231.html");
  assert.equal(url.hash, "");
  await h.context.openLocalFileInBrowser("../private.html");
  assert.equal(h.opened.length, 1);
  assert.equal(h.notices.at(-1)[0], "文件路径无效");
  h.context.openAndroidBrowser = async () => { throw new Error("当前 App 不支持浏览器"); };
  await h.context.openLocalFileInBrowser("./README.md");
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.notices.at(-1), ["当前 App 不支持浏览器", true]);
});


test("PC 原生文件打开失败只提示实际错误，不回退到 HTTP 预览或自动重复打开", async () => {
  const h = localFileBrowserHarness();
  h.context.api = async () => { throw new Error("文件不存在或已被删除"); };
  await h.context.openLocalFileInBrowser("removed.md");
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.notices, [["文件不存在或已被删除", true]]);
  h.context.selectedId = null;
  await h.context.openLocalFileInBrowser("AGENTS.md");
  assert.equal(h.notices.at(-1)[0], "当前会话没有可用的工作区文件");
});


function clientUnreadBadgeHarness() {
  const counts = [], requests = [], intervals = [];
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    AbortController, workspaceSidePanel: false, pageLeaving: false, initialAuthenticationRequired: false,
    document: { hidden: true }, navigator: { onLine: true },
    window: { __ELVES_UNREAD_BADGE__: { setCount: count => counts.push(count) } },
    session: { device: { id: "device-a" } }, sidebar: null,
    privateInputScope: value => value?.device?.id,
    enabledInstanceIds: () => ["codex:local", "claude:wsl:test"],
    filterDeletedSidebar() {}, filterSideThreadSidebar() {}, mergeIncompleteSidebar: (_, value) => value,
    setInterval: (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; },
    clearInterval() {},
    api: async (path, payload, _, signal, options) => {
      assert.equal(path, "/api/read/sidebar");
      assert.equal(options.resourcePriority, "background");
      const request = { ...deferred(), payload, signal };
      requests.push(request);
      return request.promise;
    },
  });
  nodeVm.runInContext((sourceSection("let clientUn", "function set") + "\n" + sourceSection("function clientUnreadBad", "async function l")
    + "\n" + sourceSection("function sidebarThreadActive(", "function sidebarTimestamp(")
    + "\n" + sourceSection("function sidebarAttentionState(")), context);
  return { context, counts, requests, intervals };
}


test("独立客户端角标按未读主会话去重，最近/项目/置顶重复与子会话不增加数字", () => {
  const { context } = clientUnreadBadgeHarness();
  const main = { id: "codex-a", hasUnreadTurn: true };
  const value = {
    recent: [main, { id: "claude-b", hasUnreadTurn: true },
      { id: "side", hasUnreadTurn: true }, { id: "agent", threadSource: "subagent", hasUnreadTurn: true },
      { id: "child", parentThreadId: "codex-a", hasUnreadTurn: true },
      { id: "archived", archived: true, hasUnreadTurn: true },
      { id: "read", hasUnreadTurn: false, priority: { attentionState: "unread" } }],
    pinnedThreads: [main],
    projects: [{ threads: [main, { id: "only-project", hasUnreadTurn: true }] }],
    sideThreadIds: ["side"],
  };
  assert.equal(context.clientUnreadThreadCount(value), 3);
  value.recent[1].hasUnreadTurn = false;
  assert.equal(context.clientUnreadThreadCount(value), 2);
  assert.equal(context.clientUnreadThreadCount(null), 0);
});


test("任务栏角标按会话栏未读状态计数并排除执行中会话", () => {
  const { context } = clientUnreadBadgeHarness();
  const value = { pinnedThreads: [], projects: [], recent: [
    { id: "idle-unread", hasUnreadTurn: true },
    { id: "priority-running", hasUnreadTurn: true, priority: { attentionState: "unread", active: true } },
    { id: "status-running", hasUnreadTurn: true, status: { type: "inProgress" } },
    { id: "waiting-reply", hasUnreadTurn: true, status: { type: "waiting" } },
    { id: "side-running", hasUnreadTurn: true, sideThreadAttention: { active: true } },
    { id: "explicit-idle", hasUnreadTurn: true, status: { type: "active" },
      priority: { attentionState: "unread", active: false } },
  ] };
  assert.equal(context.clientUnreadThreadCount(value), 2, "执行中会话不计入，明确的 idle 优先于旧 status");
  value.recent[0].priority = { attentionState: "unread", active: true };
  assert.equal(context.clientUnreadThreadCount(value), 1, "未读会话开始执行后立即减少角标");
  value.recent[0].priority.active = false;
  assert.equal(context.clientUnreadThreadCount(value), 2, "执行结束后仍按原未读标记恢复计数");
});


test("后台角标读取共享请求并合并后续刷新，携带轻量标记且不更新聊天正文或侧栏对象", async () => {
  const { context, counts, requests } = clientUnreadBadgeHarness();
  const original = { recent: [], projects: [], pinnedThreads: [] };
  context.sidebar = original;
  const first = context.refreshClientUnreadBadge(), second = context.refreshClientUnreadBadge();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.lightweight, true);
  requests[0].resolve({ recent: [{ id: "a", hasUnreadTurn: true }], pinnedThreads: [], projects: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  requests[1].resolve({ recent: [], pinnedThreads: [], projects: [] });
  await Promise.all([first, second]);
  assert.deepEqual(counts, [1, 0]);
  assert.equal(context.sidebar, original);
});


test("角标授权切换和回到前台拒绝旧结果，网络错误不伪造清零", async () => {
  for (const reason of ["authorization", "visible", "network"]) {
    const { context, counts, requests } = clientUnreadBadgeHarness();
    const operation = context.refreshClientUnreadBadge();
    if (reason === "authorization") context.session = { device: { id: "device-b" } };
    if (reason === "visible") context.document.hidden = false;
    if (reason === "network") requests[0].reject(new Error("暂时离线"));
    else requests[0].resolve({ recent: [{ id: "stale", hasUnreadTurn: true }] });
    await operation;
    assert.deepEqual(counts, [], reason);
  }
});


test("仅独立客户端后台保留六十秒轻量角标轮询，停止后清零且迟到读取不能恢复旧数字", async () => {
  const { context, counts, requests, intervals } = clientUnreadBadgeHarness();
  context.startClientUnreadBadgePolling();
  assert.equal(intervals[0].delay, 60000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.lightweight, true);
  context.stopClientUnreadBadgePolling(true);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ recent: [{ id: "late", hasUnreadTurn: true }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(counts, [0]);
  delete context.window.__ELVES_UNREAD_BADGE__;
  await context.refreshClientUnreadBadge();
  context.startClientUnreadBadgePolling();
  assert.equal(requests.length, 1, "普通网页没有新增后台查询");
  assert.equal(intervals.length, 1);
});


function claudeHistoryEditHarness(backend = "claude") {
  const id = backend === "claude" ? "claude-11111111-2222-4333-8444-555555555555"
    : "11111111-2222-4333-8444-555555555555";
  const first = { id: "first-message", type: "userMessage", text: "较早的问题",
    messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: true } };
  const second = { id: "second-message", type: "userMessage",
    messageMetadata: { turnId: "second-turn", messageId: "second-message", editable: true } };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    selectedId: id, thread: { id, editableMessage: null, editHistoryHead: "native-head", messageEditReady: true,
      capabilities: { messageEdit: true, messageEditHistory: true } },
    turns: new Map([["first-turn", { id: "first-turn", items: [first] }],
      ["second-turn", { id: "second-turn", items: [second] }]]),
    claudeThreadId: value => backend === "claude" && value === id, threadReadOnly: () => false, relatedViewForThread: () => null,
    connected: true, busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    compactionLocked: () => false, isActiveThread: () => false, rememberDraft() {},
    messageCopyText: item => item.text, randomId: () => "edit-client", closeComposerMenus() {},
    updateComposer() {}, renderMessages() {},
  });
  nodeVm.runInContext(sourceSection("function threadS")
    + sourceSection("function beginMessageEdit(", "function updateMessageEditor(")
    + sourceSection("function syncEdi", "let queueDrag ="), context);
  return { context, id, first };
}


for (const backend of ["claude", "codex"]) {
test(`${backend} 历史编辑保留每条原生消息的编辑能力，并能选择较早问题`, () => {
  const { context, id, first } = claudeHistoryEditHarness(backend);
  context.syncEditableMessageMetadata();
  assert.equal(first.messageMetadata.editable, true);
  context.beginMessageEdit(id, first);
  assert.equal(context.editingMessage.turnId, "first-turn");
  assert.equal(context.editingMessage.historyHead, "native-head");
  assert.equal(context.editingMessage.clientUserMessageId, "edit-client");
  context.thread.messageEditReady = false;
  assert.equal(context.threadSentMessageEditAllowed(id), false, "未知/执行中状态不能开放编辑");
  context.thread.messageEditReady = true;
  context.editingMessage = null; context.isActiveThread = () => true;
  context.beginMessageEdit(id, first);
  assert.equal(context.editingMessage, null);
});

test(`${backend} 历史编辑核对原生历史头与具体节点，旧引擎保留最后一条校验`, () => {
  const { context, first } = claudeHistoryEditHarness(backend);
  const edit = { turnId: "first-turn", messageId: "first-message", historyHead: "native-head" };
  assert.equal(context.messageEditStale(edit), false);
  context.thread.editHistoryHead = "new-native-head";
  assert.equal(context.messageEditStale(edit), true);
  context.thread.editHistoryHead = edit.historyHead;
  first.messageMetadata.editable = false;
  assert.equal(context.messageEditStale(edit), true);
  context.thread.capabilities = {};
  context.thread.editableMessage = { turnId: "second-turn", messageId: "second-message" };
  assert.equal(context.messageEditStale(edit), true);
  assert.equal(context.messageEditStale(context.thread.editableMessage), false);
});

test(`${backend} 历史编辑的未知回执只核对同一新消息，排队证据不能确认编辑成功`, async () => {
  const { id } = claudeHistoryEditHarness(backend), calls = [];
  let state = "queued";
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    selectedId: id, session: { device: { id: "device" }, capabilities: { queueSendRecovery: true } },
    turns: new Map(), pendingSendRequest: null,
    acceptedSendItem: () => null,
    api: async (path, payload) => {
      calls.push(path);
      assert.equal(path, "/api/read/sendState");
      return { confirmed: true, threadId: id, clientUserMessageId: payload.clientUserMessageId, deliveryState: state };
    },
  });
  nodeVm.runInContext(sourceSection("async function confi"), context);
  const current = { action: "editMessage", deviceId: "device",
    payload: { threadId: id, clientUserMessageId: "edit-client" } };
  assert.equal(await context.confirmPendingSend(current), null);
  state = "accepted";
  assert.equal((await context.confirmPendingSend(current)).deliveryState, "accepted");
  assert.equal(calls.length, 2);
});
}


test("Antigravity 会话仅开放最后一条消息编辑，且在编辑框按钮行左侧提示会回退文件", async () => {
  const id = "antigravity-11111111-2222-4333-8444-555555555555";
  const earlier = { id: "first-message", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: false } };
  const latest = { id: "last-message", type: "userMessage", text: "最后问题",
    messageMetadata: { turnId: "last-turn", messageId: "last-message", editable: true } };
  const fakeEl = (tag, className = "", text = "") => {
    const node = {
      tagName: tag.toUpperCase(), className, textContent: text, value: "", rows: 0, id: "",
      hidden: false, disabled: false, readOnly: false, children: [], attrs: {},
      style: { height: "" },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      append(...items) { this.children.push(...items); },
      focus() {},
    };
    return node;
  };
  let seq = 0;
  const mutated = [];
  const context = nodeVm.createContext({
    nativeConnectionVersion: 1,
    selectionVersion: 1,
    selectedId: id,
    thread: {
      id,
      editableMessage: { turnId: "last-turn", messageId: "last-message", editable: true },
      editHistoryHead: "agy-head-2",
      messageEditReady: true,
      requests: [],
      capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
    },
    turns: new Map([
      ["first-turn", { id: "first-turn", items: [earlier] }],
      ["last-turn", { id: "last-turn", items: [latest] }],
    ]),
    claudeThreadId: () => false, antigravityThreadId: value => value === id, threadReadOnly: () => false, relatedViewForThread: () => null,
    antigravityUnsupportedGoalControl: prompt => prompt === "/goal clear" ? "Antigravity 不支持 /goal clear" : "",
    connected: true, busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    compactionLocked: () => false, isActiveThread: () => false, rememberDraft() {},
    messageCopyText: item => item.text, randomId: () => `edit-client-${++seq}`, closeComposerMenus() {},
    updateComposer() {}, renderMessages() {}, scheduleMessages() {}, resizeEditorInput() {},
    currentModelId: () => "", captureReceiptOwner: payload => ({ payload }), beginReceiptActivity: () => () => {},
    clearSentMessageDisplays() {}, selectThread: async () => {}, loadSidebar: async () => {}, notice() {},
    reportMutationError() {},
    mutate: async (action, payload, opts) => { mutated.push({ action, payload, opts }); return { ok: true, edited: true }; },
    selectedModel: "", selectedEffort: "", session: { capabilities: { queueSendRecovery: true } },
    element: fakeEl,
    icon: name => fakeEl("span", `ui-icon ui-icon-${name}`),
    createButton: ({ label, className }) => fakeEl("button", className, label),
    $: () => ({ focus() {} }),
  });
  nodeVm.runInContext(
    sourceSection("function threadSentMessageEditAllowed(")
    + sourceSection("function beginMessageEdit(", "function queuedEditSubmittingAction(")
    + sourceSection("async function submitMessageEdit("),
    context,
  );
  // 1. 仅最后一条可编辑，较早消息不能进入编辑；未就绪或存在阻塞问答请求时拦截。
  assert.equal(context.threadSentMessageEditAllowed(id), true);
  context.beginMessageEdit(id, earlier);
  assert.equal(context.editingMessage, null, "较早轮次不可进入编辑");
  context.thread.requests = [{ id: "req-1" }];
  assert.equal(context.threadSentMessageEditAllowed(id), false, "存在待处理审批/问答请求时禁止编辑");
  context.thread.requests = [];
  context.thread.messageEditReady = false;
  assert.equal(context.threadSentMessageEditAllowed(id), false, "非空闲/未就绪状态禁止编辑");
  context.thread.messageEditReady = true;

  // 2. 进入最后一条消息编辑，按钮行左侧展示“提交会回退本轮已修改的文件”警告提示并建立 aria-describedby 关联。
  context.beginMessageEdit(id, latest);
  assert.equal(context.editingMessage?.turnId, "last-turn");
  assert.equal(context.editingMessage?.historyHead, "agy-head-2");
  assert.ok(context.editingMessage?.clientUserMessageId, "必须独立生成 clientUserMessageId");
  const form = context.messageEditor();
  const actions = form.children[1];
  assert.equal(actions.className, "message-editor-actions");
  assert.equal(actions.children[0].className, "message-editor-hint");
  assert.equal(actions.children[0].hidden, false, "AGY 回退文件提示应在按钮行左侧可见");
  assert.equal(actions.children[0].children[1].textContent, "提交会回退本轮已修改的文件");
  assert.equal(context.editingMessage.input.attrs["aria-describedby"], context.editingMessage.hint.id);
  assert.equal(context.editingMessage.send.attrs["aria-describedby"], context.editingMessage.hint.id);
  assert.equal(actions.children[2].className, "message-editor-cancel");
  assert.equal(actions.children[3].className, "message-editor-send");

  // 3. 出现错误或状态提示时，左侧让位于 status 文本并切换 aria-describedby。
  context.editingMessage.error = "回退失败";
  context.updateMessageEditor();
  assert.equal(context.editingMessage.status.hidden, false);
  assert.equal(context.editingMessage.hint.hidden, true);
  assert.equal(context.editingMessage.input.attrs["aria-describedby"], context.editingMessage.status.id);
  context.editingMessage.error = "";
  context.updateMessageEditor();
  assert.equal(context.editingMessage.hint.hidden, false);
  assert.equal(context.editingMessage.input.attrs["aria-describedby"], context.editingMessage.hint.id);

  // 4. 非法 /goal 控制子命令在前端预拦截，不发往后端。
  context.editingMessage.text = "/goal clear";
  await context.submitMessageEdit();
  assert.equal(mutated.length, 0);
  assert.match(context.editingMessage.error, /不支持 \/goal clear/);
  context.editingMessage.error = "";

  // 5. editHistoryHead 变化时提前判陈旧拦截，防止提交过期目标。
  context.thread.editHistoryHead = "agy-head-3";
  context.updateMessageEditor();
  assert.equal(context.editingMessage.send.disabled, true, "editHistoryHead 变化后应判陈旧禁用发送");
  context.thread.editHistoryHead = "agy-head-2";
  context.editingMessage.text = "修改后的问题";
  context.updateMessageEditor();
  assert.equal(context.editingMessage.send.disabled, false);

  // 6. 正常提交携带 historyHead 与 clientUserMessageId；无 editHistoryHead 时仍独立携带 clientUserMessageId。
  await context.submitMessageEdit();
  assert.equal(mutated.length, 1);
  assert.equal(mutated[0].action, "editMessage");
  assert.equal(mutated[0].payload.historyHead, "agy-head-2");
  assert.ok(mutated[0].payload.clientUserMessageId);

  // 7. 不回退文件的引擎（如 Codex/Claude）隐藏该提示且移除 aria-describedby。
  context.thread.editHistoryHead = null;
  context.beginMessageEdit(id, latest);
  assert.ok(context.editingMessage.clientUserMessageId, "即使 editHistoryHead 为空也必须生成 clientUserMessageId");
  context.messageEditor();
  context.thread.capabilities.messageEditRevertsFiles = false;
  context.updateMessageEditor();
  assert.equal(context.editingMessage.hint.hidden, true);
  assert.equal(context.editingMessage.input.attrs["aria-describedby"], undefined);

  // 8. 视觉与排版契约：始终单行不折行、--warning-text 满足 4.5:1、图标首行等高槽位与 status/hint 字号行高统一。
  assert.equal(actions.children[0].children[0].className, "message-editor-hint-icon");
  const sheet = loadHarnessCss();
  assert.ok(sheet.findRules(".message-editor-actions").length > 0);
  assert.equal(
    sheet.hasAnyDeclaration(".message-editor-actions", "flex-wrap", /^wrap\b/),
    false,
    "用户要求编辑框按钮行始终保持单行不折行",
  );
  assert.ok(
    sheet.hasDeclaration(".message-editor-status", "font-size", /^var\(--control-font-size-sm,\s*(?:0)?\.85714rem\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-status", "line-height", "1.45", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".message-editor-hint", "align-items", "flex-start", { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "color", /^var\(--warning-text,\s*var\(--warning\)\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "font-size", /^var\(--control-font-size-sm,\s*(?:0)?\.85714rem\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "line-height", "1.45", { media: null }),
  );
  assert.ok(sheet.hasDeclaration(".message-editor-hint-icon", "height", "1.45em", { media: null }));
  const themeCtx = nodeVm.createContext({
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem() {} },
    recordDiagnostic() {},
    isAndroidContainer: () => false,
  });
  const loadedThemeSource = await loadHarnessAppSource();
  const themeApi = nodeVm.runInContext(
    `(() => {\n${loadedThemeSource.themeFilesBootstrapCode()}\n${loadedThemeSource.moduleText("features/appearance/theme.js")}\nreturn { appearanceThemes, appearanceThemeColors, appearanceContrast, appearanceContrastRatio, mixColor };\n})()`,
    themeCtx,
  );
  for (const [mode, palette, label] of [
    ["light", themeApi.appearanceThemes.elver.colors.light, "Elver 浅色"],
    ["light", themeApi.appearanceThemes.chatgpt.colors.light, "ChatGPT 浅色"],
    ["light", themeApi.appearanceThemes["vscode-plus"].colors.light, "VS Code Plus 浅色"],
    ["light", { ...themeApi.appearanceThemes.elver.colors.light, contrast: 100 }, "Elver 浅色 100%"],
    ["light", { background: "#e5e7eb", foreground: "#1f2328", accent: "#16a34a", contrast: 45 }, "自定义浅灰"],
    ["dark", themeApi.appearanceThemes.elver.colors.dark, "Elver 深色"],
  ]) {
    const colors = themeApi.appearanceThemeColors(mode, palette);
    const dark = mode === "dark";
    const c = themeApi.appearanceContrast(mode, palette.contrast);
    const alpha = Number(Math.min(1, Math.max(0, dark ? .06 + .03 * c : .04 + .03 * c)).toFixed(3));
    const hoverSolid = themeApi.mixColor(palette.background, palette.foreground, alpha);
    const ratio = themeApi.appearanceContrastRatio(colors["warning-text"], hoverSolid);
    assert.ok(ratio >= 4.5, `${label} 下 --warning-text (${colors["warning-text"]}) 在编辑框底色 ${hoverSolid} 对比度应 >= 4.5:1，实测 ${ratio.toFixed(2)}`);
  }
});


test("历史消息编辑提交启用锁宽按钮加载态、实时响应分阶段进度且侧栏刷新不阻塞解锁", async () => {
  const id = "antigravity-progress";
  const latest = {
    id: "user-last", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "last-turn", messageId: "user-last", editable: true },
  };
  let resolveMutate;
  let resolveSidebar;
  let sidebarCalls = 0;
  let finished = 0;
  const scheduledAfterBusy = [];
  const loadingHistory = [];
  const fakeEl = (tag, className = "", text = "") => {
    const el = {
      tagName: tag.toUpperCase(), className, textContent: text, hidden: false, disabled: false, readOnly: false,
      value: "", rows: 0, children: [], attrs: {},
      classList: {
        tokens: new Set(String(className || "").split(/\s+/).filter(Boolean)),
        toggle(name, force) {
          if (force === undefined) {
            if (this.tokens.has(name)) { this.tokens.delete(name); return false; }
            this.tokens.add(name); return true;
          }
          if (force) this.tokens.add(name); else this.tokens.delete(name);
          return Boolean(force);
        },
      },
      append(...nodes) { this.children.push(...nodes); },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      removeAttribute(name) { delete this.attrs[name]; },
      focus() {},
    };
    return el;
  };
  const context = nodeVm.createContext({
    selectedId: id, selectionVersion: 1,
    thread: {
      id, status: "idle", messageEditReady: true, editHistoryHead: "h-1",
      editableMessage: { turnId: "last-turn", messageId: "user-last" },
      capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
      requests: [],
    },
    turns: new Map([["last-turn", { id: "last-turn", items: [latest] }]]),
    claudeThreadId: () => false, antigravityThreadId: value => value === id, threadReadOnly: () => false,
    relatedViewForThread: () => null, antigravityUnsupportedGoalControl: () => "",
    connected: true, busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    compactionLocked: () => false, isActiveThread: () => false, rememberDraft() {},
    messageCopyText: item => item.text, randomId: () => "edit-cid", closeComposerMenus() {},
    updateComposer() {}, renderMessages() {}, scheduleMessages() { scheduledAfterBusy.push(context.busy); }, resizeEditorInput() {},
    currentModelId: () => "", captureReceiptOwner: payload => ({ payload }),
    beginReceiptActivity: () => { context.busy = true; return () => { context.busy = false; finished += 1; }; },
    clearSentMessageDisplays() {}, selectThread: async () => {},
    loadSidebar: () => { sidebarCalls += 1; return new Promise(resolve => { resolveSidebar = resolve; }); },
    notice() {}, reportMutationError() {},
    mutate: () => new Promise(resolve => { resolveMutate = resolve; }),
    selectedModel: "", selectedEffort: "", session: { capabilities: { queueSendRecovery: true } },
    element: fakeEl, icon: name => fakeEl("span", `ui-icon-${name}`),
    createButton: ({ label, className }) => fakeEl("button", className, label),
    setButtonLoading: (node, loading, opts = {}) => {
      node.disabled = Boolean(loading || opts.disabled);
      node.attrs["aria-busy"] = String(Boolean(loading));
      loadingHistory.push(Boolean(loading));
    },
    $: () => ({ focus() {} }),
  });
  nodeVm.runInContext(
    sourceSection("function threadSentMessageEditAllowed(")
    + sourceSection("function beginMessageEdit(", "function queuedEditSubmittingAction(")
    + sourceSection("async function submitMessageEdit("),
    context,
  );
  context.beginMessageEdit(id, latest);
  context.messageEditor();
  context.editingMessage.text = "修改后的问题";

  const submitPromise = context.submitMessageEdit();
  assert.equal(context.editingMessage.send.attrs["aria-busy"], "true", "提交开始后发送按钮应立即进入加载态");
  assert.equal(context.editingMessage.status.textContent, "正在确认送达，请勿重复发送。");
  assert.equal(context.editingMessage.status.classList.tokens.has("error-text"), false, "进行态提示不应标红为错误");

  // 忽略无关会话的进度事件，仅更新当前编辑会话。
  context.applyMessageEditProgress("other-thread", "rewinding");
  assert.equal(context.editingMessage.status.textContent, "正在确认送达，请勿重复发送。");
  context.applyMessageEditProgress(id, "rewinding");
  assert.equal(context.editingMessage.status.textContent, "正在回退本轮，请勿重复发送。");
  context.applyMessageEditProgress(id, "reconnecting");
  assert.equal(context.editingMessage.status.textContent, "正在重新连接，请勿重复发送。");
  context.applyMessageEditProgress(id, "sending");
  assert.equal(context.editingMessage.status.textContent, "正在发送并确认送达，请勿重复发送。");

  // editMessage 返回后，即使 loadSidebar 尚未完成，submitMessageEdit 也必须立即收尾解锁。
  resolveMutate({ ok: true, edited: true });
  await submitPromise;
  assert.equal(sidebarCalls, 1, "应后台触发一次侧栏刷新");
  assert.equal(finished, 1, "不得被未完成的 loadSidebar 阻塞解锁");
  assert.equal(context.busy, false);
  assert.deepEqual(scheduledAfterBusy, [true, false], "submitMessageEdit 在 busy 期间触发过渲染，finally 解除 busy 后必须补调一次 scheduleMessages(busy=false)");
  assert.equal(context.editingMessage, null, "提交成功后应立即退出编辑态");
  resolveSidebar?.();
});


test("历史已回退但后续发送失败时自动退出幽灵编辑态，并向 #prompt 节点安全回填正文", async () => {
  const id = "claude-reverted-fail";
  const latest = {
    id: "user-last", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "last-turn", messageId: "user-last", editable: true },
  };
  const promptNode = {
    tagName: "DIV", textContent: "", value: "",
    inlineToken: false,
    querySelector(selector) { return this.inlineToken && selector.includes(".inline-skill") ? {} : null; },
    focus() {},
  };
  const writes = [];
  const notices = [];
  const selected = [];
  let remembered = 0;
  const fakeEl = (tag, className = "", text = "") => ({
    tagName: tag.toUpperCase(), className, textContent: text, hidden: false, disabled: false, readOnly: false,
    value: "", rows: 0, children: [], attrs: {},
    classList: { toggle() {} },
    append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    focus() {},
  });
  const context = nodeVm.createContext({
    selectedId: id, selectionVersion: 1,
    thread: {
      id, status: "idle", messageEditReady: true, editHistoryHead: "h-1",
      editableMessage: { turnId: "last-turn", messageId: "user-last" },
      capabilities: { messageEdit: true, messageEditHistory: true, messageEditModelSettings: true },
      requests: [],
    },
    turns: new Map([["last-turn", { id: "last-turn", items: [latest] }]]),
    claudeThreadId: () => true, antigravityThreadId: () => false, threadReadOnly: () => false,
    relatedViewForThread: () => null, antigravityUnsupportedGoalControl: () => "",
    connected: true, busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    compactionLocked: () => false, isActiveThread: () => false,
    rememberDraft() { remembered += 1; },
    messageCopyText: item => item.text, randomId: () => "edit-cid", closeComposerMenus() {},
    updateComposer() {}, renderMessages() {}, scheduleMessages() {}, resizeEditorInput() {},
    promptPlainText: el => el.textContent || "",
    writePromptContent: (el, text, skills, goalMode, scheduledAt) => {
      assert.strictEqual(el, promptNode, "writePromptContent 第 1 参数必须是 #prompt DOM 节点");
      writes.push({ text, skills, goalMode, scheduledAt });
      el.textContent = text;
    },
    currentModelId: () => "", captureReceiptOwner: payload => ({ payload }),
    beginReceiptActivity: () => () => {},
    clearSentMessageDisplays() {},
    selectThread: async (tid, opts) => { selected.push({ tid, opts }); },
    loadSidebar: async () => {},
    notice: (msg, isError) => { notices.push({ msg, isError }); },
    reportMutationError() {},
    mutate: async () => { throw new Error("历史已回退，但原生会话未能重新启动；修改后的消息未发送，可直接重新发送"); },
    selectedModel: "", selectedEffort: "", session: { capabilities: { queueSendRecovery: true } },
    element: fakeEl, icon: name => fakeEl("span", `ui-icon-${name}`),
    createButton: ({ label, className }) => fakeEl("button", className, label),
    setButtonLoading: (node, loading, opts = {}) => { node.disabled = Boolean(loading || opts.disabled); },
    $: sel => (sel === "#prompt" ? promptNode : null),
  });
  nodeVm.runInContext(
    sourceSection("function threadSentMessageEditAllowed(")
    + sourceSection("function beginMessageEdit(", "function queuedEditSubmittingAction(")
    + sourceSection("async function submitMessageEdit("),
    context,
  );
  context.beginMessageEdit(id, latest);
  context.messageEditor();
  context.editingMessage.text = "修改后待重发内容";
  await context.submitMessageEdit();
  assert.equal(context.editingMessage, null, "历史已回退失败后必须退出幽灵编辑态");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].text, "修改后待重发内容");
  assert.equal(writes[0].skills.length, 0);
  assert.equal(writes[0].goalMode, false);
  assert.equal(writes[0].scheduledAt, null);
  assert.equal(remembered, 2, "进入编辑与回填主输入框均应保存草稿");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].isError, true);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].opts.force, true);

  // 主输入框已有内容或内联胶囊时不得覆盖用户既有草稿。
  promptNode.textContent = "";
  promptNode.inlineToken = true;
  context.beginMessageEdit(id, latest);
  context.messageEditor();
  context.editingMessage.text = "不应覆盖内联标记";
  await context.submitMessageEdit();
  assert.equal(writes.length, 1, "存在内联胶囊时不得覆盖主输入框");
  assert.equal(context.editingMessage, null);
});


test("设置 Select 的调试代理只放行固定设置接口，不扩大到任意路径", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(devServerSource.slice(devServerSource.indexOf("function allowedApi("),
    devServerSource.indexOf("function mappedCookie(")), context);
  for (const path of ["/api/settings/environments", "/api/settings/instructions"])
    assert.equal(context.allowedApi("POST", path), true);
  assert.equal(context.allowedApi("GET", "/api/settings/prompt-optimization"), true);
  assert.equal(context.allowedApi("POST", "/api/settings/prompt-optimization"), false);
  for (const [method, path] of [["GET", "/api/settings/instructions"], ["POST", "/api/settings/other"],
    ["POST", "/api/settings/instructions/extra"], ["DELETE", "/api/settings/instructions"], ["POST", "/settings/instructions"]])
    assert.equal(context.allowedApi(method, path), false);
});



test("服务模式秒级会话时间按毫秒进入今天分组，并与 Claude 毫秒时间正确排序", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,});
  vm.runInContext(sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("), context);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const now = Date.now();
  // 旧后台或旧缓存仍可能给出 app-server 的 Unix 秒，不能因此全部落入“历史”。
  assert.ok(context.sidebarUpdatedAt({ updatedAt: Math.floor(now / 1000) }) >= today.getTime());
  assert.equal(context.sidebarUpdatedAt({ updatedAt: 1792320819000 }), 1792320819000, "毫秒保持不变");
  assert.equal(context.sidebarUpdatedAt({ updatedAt: null, recencyAt: 1792320819 }), 1792320819000);
  assert.equal(context.sidebarUpdatedAt({}), 0);
  const codex = { updatedAt: Math.floor(now / 1000) }, claude = { updatedAt: now - 60_000 };
  assert.ok(context.sidebarUpdatedAt(codex) > context.sidebarUpdatedAt(claude), "较新的 Codex 会话排在较早的 Claude 会话前");
});


test("最近会话按原生活动时间排序，桌面仅打开和已读更新不改变顺序或日期分组", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1 });
  vm.runInContext(sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("), context);
  const now = new Date(2026, 10, 15, 20, 45).getTime();
  const yesterday = new Date(2026, 10, 14, 18).getTime();
  const oldActivity = new Date(2026, 9, 22, 18).getTime();
  const current = { id: "current", recencyAt: now - 60_000, updatedAt: now - 60_000 };
  const recent = { id: "recent", recencyAt: yesterday, updatedAt: yesterday };
  const old = { id: "old", recencyAt: oldActivity, updatedAt: oldActivity };
  const rows = [old, recent, current];
  const order = () => [...rows].sort((left, right) =>
    context.sidebarUpdatedAt(right) - context.sidebarUpdatedAt(left)).map(item => item.id);
  assert.deepEqual(order(), ["current", "recent", "old"]);
  for (const row of [recent, old]) {
    // Codex App 打开旧会话会更新元数据；相同活动时间下的只读变化不能把它推到最近。
    row.updatedAt = now + 1_000;
    row.hasUnreadTurn = false;
    row.status = { type: "idle" };
  }
  assert.deepEqual(order(), ["current", "recent", "old"]);
  const groups = context.sidebarRecentDateGroups(rows, now);
  assert.deepEqual(Array.from(groups.find(group => group.key === "today").items, item => item.id), ["current"]);
  assert.deepEqual(Array.from(groups.find(group => group.key === "yesterday").items, item => item.id), ["recent"]);
  assert.deepEqual(Array.from(groups.find(group => group.key === "history").items, item => item.id), ["old"]);
});


test("最近会话在桌面真实执行和新建后更新，并兼容缺少活动时间的旧数据及 Claude", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1 });
  vm.runInContext(sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("), context);
  const now = new Date(2026, 10, 15, 20, 45).getTime();
  const current = { id: "current", recencyAt: now - 60_000, updatedAt: now - 60_000 };
  const old = { id: "old", recencyAt: now - 86_400_000, updatedAt: now };
  assert.ok(context.sidebarUpdatedAt(old) < context.sidebarUpdatedAt(current));
  old.recencyAt = now;
  assert.ok(context.sidebarUpdatedAt(old) > context.sidebarUpdatedAt(current), "真实执行推进原生活动时间后必须重排");
  assert.equal(context.sidebarUpdatedAt({ createdAt: now }), now, "新建会话仍可按创建时间进入最近列表");
  for (const recencyAt of [undefined, null, 0, -1, NaN, "unknown"]) {
    assert.equal(context.sidebarUpdatedAt({ recencyAt, updatedAt: now }), now, "旧数据缺少有效活动时间时回退到更新时间");
  }
  assert.equal(context.sidebarUpdatedAt({ recencyAt: Math.floor(now / 1000), updatedAt: now + 60_000 }), now,
    "旧缓存秒级活动时间仍应优先于毫秒元数据时间");
  assert.equal(context.sidebarUpdatedAt({ backend: "claude", recencyAt: now, updatedAt: now }), now);
});


test("最近会话按今天、昨天、前天、近四个星期日历日和历史分组", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1 });
  vm.runInContext(sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("), context);
  const now = new Date(2026, 10, 15, 12, 0, 0);
  const items = Array.from({ length: 8 }, (_, offset) => {
    const date = new Date(now);
    date.setDate(date.getDate() - offset);
    return { id: `day-${offset}`, updatedAt: date.getTime() };
  });
  const old = new Date(now);
  old.setDate(old.getDate() - 10);
  items.push({ id: "history", updatedAt: old.getTime() });
  const groups = context.sidebarRecentDateGroups(items, now.getTime());
  assert.deepEqual(Array.from(groups, group => group.label),
    ["今天", "昨天", "前天", "星期四", "星期三", "星期二", "星期一", "历史"]);
  assert.deepEqual(Array.from(groups, group => Array.from(group.items, item => item.id)),
    [["day-0"], ["day-1"], ["day-2"], ["day-3"], ["day-4"], ["day-5"], ["day-6"], ["day-7", "history"]]);
});


test("单会话重同步只补对应正文与列表，不重复刷新整个连接", () => {
  let reloads = 0, sidebars = 0, connections = 0;
  const workspaceUpdates = [];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    sessionTools: { workspaceChanged: id => workspaceUpdates.push(id) },
    selectedId: "selected", handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {},
    sidebarReadRefreshSuppressions: new Set(),
    scheduleReload: () => reloads++, scheduleSidebarRefresh: () => sidebars++,
    withRecoveryErrorSilence: async run => run(), refreshConnectedSession: async () => connections++,
  });
  vm.runInContext(`${sourceSection("function receive(event) {", "  const params = { ...event.params || {} };")}\n}`, context);
  context.receive({ method: "remote/resync", params: { threadId: "background" } });
  assert.equal(reloads, 0); assert.equal(sidebars, 1); assert.equal(connections, 0);
  context.receive({ method: "remote/resync", params: { threadId: "selected" } });
  assert.equal(reloads, 1); assert.equal(sidebars, 2); assert.equal(connections, 0);
  context.receive({ method: "remote/resync", params: {} });
  assert.equal(connections, 1);
  assert.deepEqual(workspaceUpdates, [undefined]);
  context.receive({ method: "workspace/changed", params: { watchId: "workspace-a" } });
  assert.deepEqual(workspaceUpdates, [undefined, "workspace-a"]);
  assert.equal(connections, 1, "工作区变化不刷新会话连接");
  context.receive({ method: "workspace/changed", params: {} });
  assert.equal(workspaceUpdates.length, 2, "无监听身份的通知不能触发全部页面读取");
});


test("本地附件验证保留文件、嵌套目录和空目录，拒绝越界、同名冲突及错误大小", () => {
  const inputs = localInputFixtures(), copied = validateLocalInputs(inputs);
  assert.deepEqual(copied, inputs);
  copied[1].directories.push("另一个目录");
  assert.equal(inputs[1].directories.length, 2);
  for (const change of [
    input => { input.name = "../escape"; },
    input => { input.files[0].path = "C:/escape"; },
    input => { input.files[0].path = "../escape"; },
    input => { input.files[0].data = "bad"; },
    input => { input.size += 1; },
    input => { input.directories.push("子目录/A.TXT"); },
    input => { input.files.push({ path: "子目录/a.txt/child", data: "" }); },
  ]) {
    const candidate = structuredClone(inputs[1]); change(candidate);
    assert.throws(() => validateLocalInputs([candidate]), /无效|大小|越界|冲突/);
  }
  assert.throws(() => validateLocalInputs(Array.from({ length: 17 }, () => inputs[0])), /16/);
  const large = { kind: "folder", name: "too-large", size: 12 * 1024 * 1024 + 1,
    files: [{ path: "one", data: Buffer.alloc(6 * 1024 * 1024).toString("base64") },
      { path: "two", data: Buffer.alloc(6 * 1024 * 1024 + 1).toString("base64") }], directories: [] };
  assert.throws(() => validateLocalInputs([large]), /12 MiB/);
});


test("普通浏览器没有本机文件入口，同源客户端侧边页可复用原生入口", () => {
  const previous = globalThis.window;
  try {
    globalThis.window = { __TAURI__: { core: { invoke() {} } } };
    assert.equal(localInputBridge(), null);
    const bridge = { pick() {}, paste() {} };
    globalThis.window = { parent: { __ELVES_LOCAL_INPUTS__: bridge } };
    assert.equal(localInputBridge(), bridge);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});


async function localAttachmentHarness(overrides = {}) {
  const source = await readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8");
  const h = { notices: [], changes: 0, pasted: 0, picked: [], mixedPicks: 0, next: localInputFixtures(), timers: [] };
  h.bridge = {
    pickAny: async () => { ++h.mixedPicks; return h.next; },
    pick: async folders => { h.picked.push(folders); return h.next; },
    paste: async () => { ++h.pasted; return h.next; },
  };
  const context = vm.createContext({
    nativeConnectionVersion: 1, Blob, Uint8Array, TextEncoder, TextDecoder, atob,
    isLocalInput, copyLocalInput, validateLocalInputs, desktopImagePattern, imageAttachmentPayload, stagedImageUrl, stagedVideoUrl, stagedVideoPosterUrl,
    AbortController, captureTransferInputs, hasTransferFiles, readTransferInputs, stageTransferredInputs,
    FileReader: class {
      readAsDataURL(blob) {
        void blob.arrayBuffer().then(bytes => {
          this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
          this.onload();
        });
      }
    },
    createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
    setTimeout: callback => h.timers.push(callback), icon: () => ({}),
    localInputBridge: () => h.bridge,
    desktopImageInputAvailable: () => false,
    desktopStagedImageReadAvailable: () => false,
    unifiedStagedInputsAvailable: () => false,
    stagedVideoPreviewAvailable: () => false,
    fileInputsAvailable: () => true,
    ...overrides,
  });
  vm.runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
  const form = { classList: { add() {}, remove() {} }, addEventListener() {}, removeEventListener() {}, append() {} };
  const prompt = { before(node) { h.root = node; context.root = node; } };
  const controller = context.createComposerAttachmentsController({
    form,
    prompt,
    onChange: () => { ++h.changes; },
    notice: message => h.notices.push(message),
    allowDesktopImages: () => context.desktopImageInputAvailable(),
    canReadDesktopImages: () => context.desktopStagedImageReadAvailable(),
    allowUnifiedStagedInputs: () => context.unifiedStagedInputsAvailable(),
    allowStagedVideoPreview: () => context.stagedVideoPreviewAvailable(),
    allowFileInputs: () => context.fileInputsAvailable(),
  });
  h.controller = controller;
  h.root = controller.root;
  context.root = controller.root;
  Object.assign(context, {
    addFiles: files => controller.addImageFiles(files),
    addTransferredInputs: items => controller.addTransferredInputs(items),
    setComposerAttachments: (value, options) => controller.setAttachments(value, options),
    setComposerAttachmentsDisabled: value => controller.setDisabled(value),
    clearComposerAttachments: options => controller.clear(options),
    composerAttachmentSnapshot: () => controller.snapshot(),
    composerAttachmentsPayload: () => controller.imagesPayload(),
    composerLocalInputsPayload: () => controller.localInputsPayload(),
    composerRemoteAttachmentSources: () => controller.remoteAttachmentSources(),
    composerRemoteFileSources: () => controller.remoteFileSources(),
    composerHasAttachments: () => controller.hasAttachments(),
    composerAttachmentsLoading: () => controller.isLoading(),
    composerCanInlineStagedImages: () => controller.canInlineStagedImages(),
    inlineStagedComposerImages: options => controller.inlineStagedImages(options),
    composerConvertingStagedImages: () => controller.isConvertingStagedImages(),
    composerStagedImageConversionNote: () => controller.stagedImageConversionNote(),
    chooseComposerLocalInputs: () => controller.chooseLocalInputs(),
    handleComposerImagePaste: event => controller.handleImagePaste(event),
    handleComposerLocalPaste: event => controller.handleLocalPaste(event),
    handleComposerLocalPasteShortcut: event => controller.handleLocalPasteShortcut(event),
    pasteComposerFromContextMenu: () => controller.pasteFromContextMenu(),
    shouldFoldPastedText: text => controller.shouldFoldPastedText(text),
    foldPastedTextToAttachment: text => controller.foldPastedTextToAttachment(text),
  });
  h.context = context;
  return h;
}


const attachmentTestFile = (name, content = "x", type = "") => Object.assign(new Blob([content], { type }), { name });

const attachmentTestEntry = file => ({ name: file.name, isFile: true, isDirectory: false,
  file(resolve) { queueMicrotask(() => resolve(file)); } });

const attachmentTestDirectory = (name, pages = []) => ({ name, isFile: false, isDirectory: true,
  createReader() { let index = 0; return { readEntries(resolve) { queueMicrotask(() => resolve(pages[index++] || [])); } }; } });


test("拖放入口在事件内捕获，文件夹读取全部分页并保留空目录和图片分类", async () => {
  const files = Array.from({ length: 123 }, (_, index) => attachmentTestEntry(attachmentTestFile(`${index}.txt`)));
  const nested = attachmentTestDirectory("子目录", [[attachmentTestEntry(attachmentTestFile("说明.txt", "hi"))]]);
  const directory = attachmentTestDirectory("素材", [files.slice(0, 100), [...files.slice(100), nested,
    attachmentTestDirectory("空目录")]]);
  const image = attachmentTestFile("截图.png", "fixture-image", "image/png");
  let active = true;
  const captured = captureTransferInputs({ items: [
    { kind: "file", getAsFile: () => null, webkitGetAsEntry() { assert.equal(active, true); return directory; } },
    { kind: "file", getAsFile: () => image },
    { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => attachmentTestDirectory("空文件夹") },
  ] });
  active = false;
  const result = await readTransferInputs(captured, { isImageFile: file => file.type === "image/png" });
  assert.equal(result.images[0], image);
  assert.equal(result.inputs.length, 2);
  assert.equal(result.inputs[0].files.length, 124);
  assert.equal(result.inputs[0].size, 125);
  assert.deepEqual(result.inputs[0].directories, ["子目录", "空目录"]);
  assert.equal(result.inputs[0].files.at(-1).path, "子目录/说明.txt");
  assert.equal(result.inputs[1].kind, "folder");
  assert.deepEqual(result.inputs[1].files, []);
  assert.deepEqual(result.inputs[1].directories, []);
  assert.equal(hasTransferFiles({ types: ["Files"] }), true);
  assert.equal(hasTransferFiles({ types: ["text/plain"], files: [], items: [{ kind: "string" }] }), false);
});


test("浏览器目录和文件读取拒绝超限、越界和迟到结果，不静默截断", async () => {
  await assert.rejects(() => readTransferInputs(Array.from({ length: 17 }, () => ({
    file: attachmentTestFile("a.txt"),
  }))), /16/);
  await assert.rejects(() => readTransferInputs(Array.from({ length: 9 }, () => ({
    file: attachmentTestFile("a.png", "x", "image/png"),
  })), { isImageFile: () => true }), /8/);
  const many = attachmentTestDirectory("many", [Array.from({ length: 512 }, (_, i) =>
    attachmentTestEntry(attachmentTestFile(`${i}.txt`)))]);
  await assert.rejects(() => readTransferInputs([{ entry: many }]), /512/);
  await assert.rejects(() => readTransferInputs([{ file: attachmentTestFile("../escape", "x") }]), /无效/);
  await assert.rejects(() => readTransferInputs([{ file: attachmentTestFile("big.bin", new Uint8Array(12 * 1024 * 1024 + 1)) }]), /12 MiB/);
  let deep = attachmentTestEntry(attachmentTestFile("a.txt"));
  for (let index = 0; index < 33; index++) deep = attachmentTestDirectory(`d${index}`, [[deep]]);
  await assert.rejects(() => readTransferInputs([{ entry: deep }]), /32/);
  let current = true, finish, second = false;
  const pending = readTransferInputs([
    { entry: { name: "a.txt", isFile: true, file(resolve) { finish = resolve; } } },
    { entry: { name: "b.txt", isFile: true, file() { second = true; } } },
  ], { isCurrent: () => current });
  current = false; finish(attachmentTestFile("a.txt"));
  await assert.rejects(() => pending, { name: "AbortError" });
  assert.equal(second, false);
});


test("本机附件拖入 40 MiB 只暂存文件流，草稿及发送保留引用，远程仍拒绝", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const file = attachmentTestFile("大文件.bin", new Uint8Array(40 * 1024 * 1024 + 17));
  file.arrayBuffer = () => assert.fail("本机不能整文件读进 WebView 内存");
  const entry = { kind: "file", name: file.name, size: file.size,
    staged: { id: "00000000-0000-4000-8000-000000000001", index: 0, entries: 1 } };
  h.bridge.pickStaged = async () => [entry];
  const calls = [];
  c.stageTransferredInputs = async (manifest, blobs, signal) => {
    calls.push({ manifest, blobs, signal });
    return [entry];
  };
  await c.addTransferredInputs([{ file }]);
  assert.deepEqual(h.notices, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].blobs[0], file);
  assert.deepEqual(calls[0].manifest[0].files, [{ path: file.name, size: file.size }]);
  const draft = c.composerAttachmentSnapshot();
  c.clearComposerAttachments();
  c.setComposerAttachments(draft);
  assert.deepEqual(JSON.parse(JSON.stringify(c.composerLocalInputsPayload())), [entry]);
  assert.throws(() => validateLocalInputs([entry]), /引用无效/);
  assert.throws(() => validateLocalInputs([entry, { ...entry, kind: "folder",
    staged: { ...entry.staged, entries: 510 } }], { allowStaged: true }), /512/);
  await assert.rejects(() => readTransferInputs([{ file }]), /12 MiB/);
});


test("本机 Codex 选择、拖放和截图粘贴保留大图字节与引用；其他端仍按原额度拒绝", async () => {
  for (const source of ["picker", "drop", "paste", "side-panel-drop"]) {
    const h = await localAttachmentHarness(), c = h.context;
    const bytes = new Uint8Array(13 * 1024 * 1024);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const file = attachmentTestFile("截图.png", bytes, "image/png");
    file.arrayBuffer = () => assert.fail("本机大图不能整体转成 Base64");
    const entry = { kind: "file", name: file.name, size: file.size,
      staged: { id: "00000000-0000-4000-8000-000000000002", index: 0, entries: 1 } };
    const calls = [];
    if (source === "side-panel-drop") c.localInputBridge = () => null;
    else h.bridge.pickStaged = () => [];
    vm.runInContext("desktopImageInputAvailable = () => true", c);
    c.stageTransferredInputs = async (manifest, blobs) => {
      assert.equal(blobs[0], file);
      assert.equal(manifest[0].size, file.size);
      calls.push("stage");
      return [entry];
    };
    c.fetch = async (url, options) => {
      assert.equal(url, stagedImageUrl(entry));
      assert.equal(options.method, "HEAD");
      calls.push("verify");
      return { ok: true, headers: new Headers({ "Content-Type": "image/png" }) };
    };
    if (source.endsWith("drop")) await c.addTransferredInputs([{ file }]);
    else if (source === "paste") {
      assert.equal(c.handleComposerImagePaste({ clipboardData: { files: [file] }, preventDefault() {} }), true);
      while (c.composerAttachmentsLoading()) await new Promise(resolve => setImmediate(resolve));
    } else await c.addFiles([file]);
    assert.deepEqual(calls, ["stage", "verify"]);
    assert.deepEqual(h.notices, []);
    const draft = c.composerAttachmentSnapshot();
    c.clearComposerAttachments();
    c.setComposerAttachments(draft);
    assert.deepEqual(JSON.parse(JSON.stringify(c.composerAttachmentsPayload())),
      [{ name: entry.name, mime: "image/png", size: file.size, staged: entry.staged }]);
    const thumbnail = {};
    c.loadAttachmentThumbnail(thumbnail, stagedImageUrl(entry), "image/png");
    assert.equal(thumbnail.src, `${stagedImageUrl(entry)}/thumbnail`);
    assert.equal(thumbnail.originalImageSource, stagedImageUrl(entry));
    c.clearComposerAttachments();
    vm.runInContext("desktopImageInputAvailable = () => false", c);
    await c.addFiles([file]);
    assert.match(h.notices.at(-1), /12 MiB/);
    assert.deepEqual(calls, ["stage", "verify"]);
  }
});


test("本机 Codex 暂存原图切到 Claude/Antigravity 后自动转内联，超限图保留并提示且切换时中断迟到结果", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  const validStaged = {
    kind: "staged-image", name: "截图.png", mime: "image/png", size: pngBytes.length,
    staged: { id: "00000000-0000-4000-8000-000000000010", index: 0, entries: 1 }
  };
  const oversizedStaged = {
    kind: "staged-image", name: "大图.png", mime: "image/png", size: 6 * 1024 * 1024,
    staged: { id: "00000000-0000-4000-8000-000000000011", index: 0, entries: 1 }
  };
  const fetched = [];
  c.fetch = async (url, options) => {
    fetched.push({ url, signal: options.signal });
    return {
      ok: true,
      headers: new Headers({ "Content-Type": "image/png" }),
      blob: async () => new Blob([pngBytes], { type: "image/png" }),
    };
  };
  // 1) 远程无本机读能力时不触发转换
  c.setComposerAttachments([validStaged]);
  vm.runInContext("desktopImageInputAvailable = () => false; desktopStagedImageReadAvailable = () => false;", c);
  assert.equal(c.composerCanInlineStagedImages(), false);
  // 2) 本机切到 Claude/Antigravity 时自动将 5 MiB 内暂存原图转为 inline
  vm.runInContext("desktopStagedImageReadAvailable = () => true;", c);
  assert.equal(c.composerCanInlineStagedImages(), true);
  assert.equal(await c.inlineStagedComposerImages(), true);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, stagedImageUrl(validStaged));
  assert.equal(c.composerStagedImageConversionNote(), "");
  assert.equal(c.composerCanInlineStagedImages(), false);
  const convertedPayload = JSON.parse(JSON.stringify(c.composerAttachmentsPayload()));
  assert.equal(convertedPayload.length, 1);
  assert.equal(convertedPayload[0].staged, undefined);
  assert.equal(convertedPayload[0].name, "截图.png");
  assert.equal(convertedPayload[0].mime, "image/png");
  assert.match(convertedPayload[0].dataUrl, /^data:image\/png;base64,/);
  // 3) 混合批次：合法图转换成功，超 5 MiB 原图不发请求、保持保留并说明原因，且不重复重试
  c.setComposerAttachments([validStaged, oversizedStaged]);
  assert.equal(await c.inlineStagedComposerImages(), true);
  assert.equal(fetched.length, 2, "超过 5 MiB 的暂存图在预检拦截，不下载原图");
  const mixedPayload = JSON.parse(JSON.stringify(c.composerAttachmentsPayload()));
  assert.equal(mixedPayload[0].staged, undefined);
  assert.deepEqual(mixedPayload[1].staged, oversizedStaged.staged);
  assert.match(c.composerStagedImageConversionNote(), /大图\.png.*5 MiB/);
  assert.equal(c.composerCanInlineStagedImages(), false, "失败后同版本草稿不得循环重试");
  // 4) 转换期间切回其他会话/重置附件时中止并丢弃迟到结果
  let resolveFetch;
  c.fetch = (url, options) => new Promise(resolve => { resolveFetch = () => resolve({
    ok: true, headers: new Headers({ "Content-Type": "image/png" }),
    blob: async () => new Blob([pngBytes], { type: "image/png" }),
    aborted: options.signal.aborted,
  }); });
  c.setComposerAttachments([validStaged]);
  const pending = c.inlineStagedComposerImages({ silentStart: true });
  assert.equal(c.composerConvertingStagedImages(), true);
  assert.equal(c.composerAttachmentsLoading(), true);
  c.setComposerAttachments([{ kind: "inline", name: "新图.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,AAAA" }]);
  resolveFetch();
  assert.equal(await pending, false);
  assert.equal(c.composerConvertingStagedImages(), false);
  assert.equal(c.composerAttachmentsPayload()[0].name, "新图.png");
});


test("统一暂存架构下原位复用 DOM 与禁用态短路，切实例零重载、零提示跳动且支持远程大图", async () => {
  let imgSrcWrites = 0;
  let replaceChildrenCalls = 0;
  let rootNode = null;
  const create = tag => {
    const node = {
      tag, children: [], attributes: {}, classes: new Set(), _src: "",
      append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } },
      insertBefore(child, before) {
        const oldIdx = this.children.indexOf(child);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        const idx = before ? this.children.indexOf(before) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      remove() {
        const idx = this.parentNode?.children?.indexOf(this) ?? -1;
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...children) {
        if (this === rootNode) ++replaceChildrenCalls;
        this.children = [];
        this.append(...children);
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return name === "src" ? this._src : this.attributes[name] ?? null; },
    };
    if (tag === "img") {
      Object.defineProperty(node, "src", {
        get() { return this._src; },
        set(v) { ++imgSrcWrites; this._src = v; this.currentSrc = v; }
      });
    }
    node.classList = {
      add: (...names) => names.forEach(name => node.classes.add(name)),
      toggle: (name, value) => value ? node.classes.add(name) : node.classes.delete(name),
      contains: name => node.classes.has(name),
    };
    return node;
  };
  const h = await localAttachmentHarness({
    document: { createElement: create },
    bindImageContextMenu: () => {},
    remoteMediaCandidates: url => [url],
  }), c = h.context;
  rootNode = c.root;
  c.localInputBridge = () => null; // 模拟普通浏览器/远程客户端（无 Tauri 原生桥）
  const stagedEndpoints = [];
  const bigBytes = new Uint8Array(7 * 1024 * 1024);
  bigBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bigFile = attachmentTestFile("高分截图.png", bigBytes, "image/png");
  const stagedRef = {
    kind: "file", name: "高分截图.png", size: bigBytes.length,
    staged: { id: "00000000-0000-4000-8000-000000000099", index: 0, entries: 1 }
  };
  c.stageTransferredInputs = async (manifest, blobs, signal, options) => {
    stagedEndpoints.push(options?.endpoint);
    return [stagedRef];
  };
  c.fetch = async (url, options) => {
    assert.equal(url, "/api/input-files/00000000-0000-4000-8000-000000000099/0/image");
    assert.equal(options.method, "HEAD");
    return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
  };
  vm.runInContext("unifiedStagedInputsAvailable = () => true; desktopImageInputAvailable = () => false;", c);
  await c.addFiles([bigFile]);
  assert.deepEqual(h.notices, [], "统一暂存架构下远程上传 7 MiB 大图不应报 5 MiB 错误");
  assert.deepEqual(stagedEndpoints, ["/api/input-files"]);
  assert.equal(c.composerCanInlineStagedImages(), false, "统一架构下切到 Claude/AGY 不得触发前端内联转换");
  assert.equal(c.root.children.length, 1);
  const firstFigure = c.root.children[0];
  const firstImage = firstFigure.children[0].children[0];
  assert.equal(firstImage.src, "/api/input-files/00000000-0000-4000-8000-000000000099/0/image/thumbnail");
  assert.equal(imgSrcWrites, 1);
  assert.equal(replaceChildrenCalls, 0);

  // 多次重复设置未变化的 disabled(false) 与重渲染必须原位复用节点且 0 次重载 img.src
  for (let i = 0; i < 6; i++) {
    c.setComposerAttachmentsDisabled(false);
    c.setComposerAttachments(c.composerAttachmentSnapshot());
  }
  assert.equal(c.root.children[0], firstFigure, "已有 <figure> 必须原位复用");
  assert.equal(c.root.children[0].children[0].children[0], firstImage, "已有 <img> 必须原位复用");
  assert.equal(imgSrcWrites, 1, "重复渲染不得重新赋值 img.src 导致闪缩");

  // 切换 disabled true <-> false 仅切换移除按钮状态，同样不销毁 DOM
  c.setComposerAttachmentsDisabled(true);
  assert.equal(firstFigure._removeButton.disabled, true);
  c.setComposerAttachmentsDisabled(false);
  assert.equal(firstFigure._removeButton.disabled, false);
  assert.equal(c.root.children[0], firstFigure);
  assert.equal(imgSrcWrites, 1);

  // 前方追加新项再删除前项时，保留项依然原位复用且移除按钮闭包仍能准确删掉自身
  const second = {
    kind: "staged-image", name: "第二张.png", mime: "image/png", size: 1024,
    staged: { id: "00000000-0000-4000-8000-000000000098", index: 0, entries: 1 }
  };
  c.setComposerAttachments([second, ...c.composerAttachmentSnapshot()]);
  assert.equal(c.root.children.length, 2);
  assert.equal(c.root.children[1], firstFigure, "插入前序项后既有图节点仍须原位复用");
  assert.equal(imgSrcWrites, 2, "仅新增图片加载一次缩略图");
  // 移除第 0 项后，原第 1 项成为唯一项，再次点其移除按钮应正确清空列表
  c.root.children[0]._removeButton.onclick();
  assert.equal(c.root.children.length, 1);
  assert.equal(c.root.children[0], firstFigure);
  firstFigure._removeButton.onclick();
  assert.equal(c.root.children.length, 0);
});


test("编辑区暂存视频渲染封面缩略图与播放角标，点击复用统一视频预览弹窗", async () => {
  const opened = [];
  const create = tag => {
    const node = {
      tag, children: [], attributes: {}, classes: new Set(),
      append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } },
      insertBefore(child, before) {
        const idx = before ? this.children.indexOf(before) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      remove() {
        const idx = this.parentNode?.children?.indexOf(this) ?? -1;
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return this.attributes[name] ?? null; },
    };
    node.classList = {
      add: (...names) => names.forEach(name => node.classes.add(name)),
      toggle: (name, value) => value ? node.classes.add(name) : node.classes.delete(name),
      contains: name => node.classes.has(name),
    };
    return node;
  };
  const h = await localAttachmentHarness({
    document: { createElement: create },
    location: { href: "http://127.0.0.1:45223/" },
    remoteMediaCandidates: url => [url],
  }), c = h.context;
  c.openVideoPreview = (trigger, source, poster, name) => opened.push({ trigger, source, poster, name });
  const videoEntry = {
    kind: "file", name: "录屏演示.mp4", size: 2048,
    staged: { id: "00000000-0000-4000-8000-000000000077", index: 0, entries: 1 }
  };
  vm.runInContext("unifiedStagedInputsAvailable = () => true; stagedVideoPreviewAvailable = () => true;", c);
  c.setComposerAttachments([videoEntry]);
  assert.equal(c.root.children.length, 1);
  const card = c.root.children[0];
  assert.equal(card.classes.has("composer-video-attachment"), true);
  const trigger = card.children[0];
  assert.equal(trigger.tag, "button");
  const poster = trigger.children[0];
  assert.equal(poster.src, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster");
  assert.equal(trigger.children[1].className, "composer-video-play-badge");
  trigger.onclick();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].source, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video");
  assert.equal(opened[0].poster, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster");
  assert.equal(opened[0].name, "录屏演示.mp4");
});


test("超长粘贴文本自动折叠为递增命名的 .txt 文件附件，短文本或超上限安全回退", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const uploads = [];
  let seq = 0;
  c.stageTransferredInputs = async (manifest, blobs, signal, options) => {
    uploads.push({ name: manifest[0].name, size: manifest[0].size, endpoint: options?.endpoint });
    return [{
      kind: "file", name: manifest[0].name, size: manifest[0].size,
      staged: { id: `00000000-0000-4000-8000-0000000000${String(++seq).padStart(2, "0")}`, index: 0, entries: 1 }
    }];
  };
  vm.runInContext("unifiedStagedInputsAvailable = () => true; fileInputsAvailable = () => true;", c);
  assert.equal(c.shouldFoldPastedText("短文本"), false);
  const longText = "日志行\n".repeat(5000); // > 16 KiB
  assert.equal(c.shouldFoldPastedText(longText), true);
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.deepEqual(uploads.map(u => u.name), ["pasted-text-1.txt", "pasted-text-2.txt"]);
  assert.equal(uploads[0].endpoint, "/api/input-files");
  assert.equal(c.composerLocalInputsPayload().length, 2);

  // 文件输入关闭时自动返回 false，保证调用方回退普通文本粘贴而不吞字
  vm.runInContext("fileInputsAvailable = () => false;", c);
  assert.equal(c.shouldFoldPastedText(longText), false);
  assert.equal(await c.foldPastedTextToAttachment(longText), false);

  // 排队编辑已含 16 个 remote-file 时应纳入上限计数，阻止超限折叠与新增拖入
  vm.runInContext("fileInputsAvailable = () => true;", c);
  const queuedSixteen = Array.from({ length: 16 }, (_, i) => ({
    kind: "remote-file", name: `q${i}.txt`, size: 10, source: String(i).padStart(64, "a")
  }));
  c.setComposerAttachments(queuedSixteen);
  assert.equal(c.shouldFoldPastedText(longText), false, "排队已含 16 个 remote-file 时不得再折叠长文本");

  // 异步折叠上传期间切换会话中止：catch 分支必须返回 true，防止右键粘贴串页把长文本插入新会话
  c.setComposerAttachments([]);
  let rejectUpload;
  c.stageTransferredInputs = () => new Promise((_, reject) => { rejectUpload = reject; });
  const pendingFold = c.foldPastedTextToAttachment(longText);
  c.setComposerAttachments([]);
  rejectUpload(Object.assign(new Error("aborted"), { name: "AbortError" }));
  assert.equal(await pendingFold, true, "会话切换中止折叠上传时必须返回 true 阻止回退插字");

  // 服务端拒绝超限（如 413）时提示原因并返回 true，避免将巨型文本塞回 contenteditable
  c.stageTransferredInputs = async () => { throw new Error("远程上传单个文件不能超过 100 MiB"); };
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.match(h.notices.at(-1), /100 MiB/);

  // 已含 511 项目录（加上自身共 512 项）时预检直接跳过折叠，不发无效上传
  let unexpectedUpload = 0;
  c.stageTransferredInputs = async () => { ++unexpectedUpload; return []; };
  c.setComposerAttachments([{
    kind: "folder", name: "满额目录", size: 511,
    staged: { id: "00000000-0000-4000-8000-000000000066", index: 0, entries: 511 }
  }]);
  assert.equal(c.shouldFoldPastedText(longText), false);
  assert.equal(await c.foldPastedTextToAttachment(longText), false);
  assert.equal(unexpectedUpload, 0);

  // 附件正在读取期间右键粘贴超长文本须拦截提示，不返回 text 穿透塞进编辑框
  c.setComposerAttachments([]);
  c.readClipboardContent = async () => ({ ok: true, text: longText, images: [] });
  let finishPick;
  h.bridge.pickAny = () => new Promise(resolve => { finishPick = resolve; });
  const pendingPick = c.chooseComposerLocalInputs();
  assert.equal(c.composerAttachmentsLoading(), true);
  const pastedWhileReading = await c.pasteComposerFromContextMenu();
  assert.equal(pastedWhileReading.handled, true);
  assert.equal(pastedWhileReading.text, undefined);
  assert.match(h.notices.at(-1), /稍后再粘贴长文本/);
  finishPick([]);
  await pendingPick;
});


test("统一暂存能力下新建跨实例（AGY/Codex/Claude）发送与渲染不再触发旧暂存图限制提示", async () => {
  const sessionComposerSource = await readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8");
  const sendControllerSource = await readFile(new URL("../../assets/harness/features/composer/session-send-controller.js", import.meta.url), "utf8");
  assert.match(sessionComposerSource, /const unifiedStaged = session\?\.capabilities\?\.unifiedStagedInputs === true;/);
  assert.match(sendControllerSource, /session\?\.capabilities\?\.unifiedStagedInputs !== true/);
  // 用户要求（2026-12-09）：排队消息取回后直接作为普通草稿走统一发送链路（session-send-controller.js），不再保留独立 commitQueuedEdit 路径。
  const queuedEdit = await readFile(new URL("../../assets/harness/features/queue/queued-edit.js", import.meta.url), "utf8");
  assert.match(queuedEdit, /returnDraft:\s*true/);
});


test("现代目录 handle 同样保留目录，捕获拒绝不会降级为空文件", async () => {
  const child = { kind: "file", name: "a.txt", getFile: async () => attachmentTestFile("a.txt", "hi") };
  const empty = { kind: "directory", name: "空目录", async *values() {} };
  const root = { kind: "directory", name: "handle目录", async *values() { yield child; yield empty; } };
  const captured = captureTransferInputs({ items: [{ kind: "file", getAsFile: () => null,
    getAsFileSystemHandle: () => Promise.resolve(root) }] });
  const result = await readTransferInputs(captured);
  assert.equal(result.inputs[0].size, 2);
  assert.deepEqual(result.inputs[0].directories, ["空目录"]);
  const denied = captureTransferInputs({ items: [{ kind: "file", getAsFile: () => null,
    getAsFileSystemHandle: () => Promise.reject(new Error("denied")) }] });
  await assert.rejects(() => readTransferInputs(denied), /未允许读取/);
  await assert.rejects(() => readTransferInputs([]), /未提供/);
});


test("普通浏览器混合粘贴图片、文件和目录，不调用原生路径读取且纯文字不被拦截", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  c.localInputBridge = () => null;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  const image = attachmentTestFile("截图.png", png, "image/png"), file = attachmentTestFile("说明.txt", "abc");
  const directory = attachmentTestDirectory("空文件夹");
  let prevented = 0;
  c.paste = { clipboardData: { files: [image, file], items: [
    { kind: "file", getAsFile: () => image }, { kind: "file", getAsFile: () => file },
    { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => directory },
  ], getData: () => "" }, preventDefault() { ++prevented; } };
  assert.equal(c.handleComposerLocalPaste(c.paste), true);
  while (c.composerAttachmentsLoading()) await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, 1);
  assert.equal(c.composerAttachmentsPayload().length, 1);
  assert.equal(c.composerLocalInputsPayload().length, 2);
  assert.equal(h.pasted, 0);
  assert.deepEqual(h.notices, []);
  assert.equal(c.handleComposerLocalPaste({ clipboardData: { files: [], getData: () => "C:\\文字路径.txt" },
    preventDefault() { assert.fail("文字路径不能被当作文件读取"); } }), false);
  c.setComposerAttachmentsDisabled(true);
  c.paste.clipboardData.files = [file]; c.paste.clipboardData.items = [{ kind: "file", getAsFile: () => file }];
  c.handleComposerLocalPaste(c.paste);
  assert.equal(c.composerLocalInputsPayload().length, 2);
  assert.match(h.notices.at(-1), /不能添加/);
});


test("原生剪贴板混合图片和目录时图片进入图像通道，目录内容和空目录保留", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  h.next = [{ kind: "file", name: "剪贴图.png", size: png.length,
    files: [{ path: "剪贴图.png", data: png.toString("base64") }], directories: [] }, ...localInputFixtures()];
  assert.equal(c.handleComposerLocalPaste({ clipboardData: { files: [], getData: () => "" },
    preventDefault() {} }), true);
  while (c.composerAttachmentsLoading()) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.pasted, 1);
  assert.equal(c.composerAttachmentsPayload().length, 1);
  assert.equal(c.composerAttachmentsPayload()[0].name, "剪贴图.png");
  assert.deepEqual(JSON.parse(JSON.stringify(c.composerLocalInputsPayload())), localInputFixtures());
  assert.deepEqual(h.notices, []);
});


test("额外图片格式解码后转为 PNG，常见 JPEG 别名保留，危险 SVG 在解码前拒绝", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  let draws = 0;
  c.document = { createElement: tag => {
    assert.equal(tag, "canvas");
    return { getContext: () => ({ drawImage() { ++draws; } }),
      toBlob: callback => callback(new Blob([png], { type: "image/png" })) };
  } };
  const bmp = Buffer.alloc(14); bmp.write("BM");
  const avif = Buffer.alloc(24); avif.writeUInt32BE(24); avif.write("ftypavif", 4);
  const icon = Uint8Array.from([0, 0, 1, 0, 1, 0]);
  const cursor = Uint8Array.from([0, 0, 2, 0, 1, 0]);
  for (const [name, content, type] of [
    ["one.bmp", bmp, "image/x-ms-bmp"], ["one.avif", avif, "image/avif"],
    ["one.ico", icon, "image/vnd.microsoft.icon"], ["one.cur", cursor, ""],
    ["one.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>', "image/svg+xml"],
  ]) {
    const result = await c.readImageFile(attachmentTestFile(name, content, type));
    assert.equal(result.mime, "image/png");
    assert.equal(result.size, png.length);
    assert.equal(result.name, name);
    assert.match(result.dataUrl, /^data:image\/png;base64,/);
  }
  assert.equal(draws, 5);
  const jpeg = await c.readImageFile(attachmentTestFile("one.jfif", Uint8Array.from([255, 216, 255, 0]), "image/pjpeg"));
  assert.equal(jpeg.mime, "image/jpeg");
  for (const body of ['<svg><script>alert(1)</script></svg>', '<svg><image href="file:///secret"/></svg>',
    '<svg><image href="/api/secret"/></svg>', '<svg><style>rect{fill:url(other.svg)}</style></svg>']) {
    await assert.rejects(() => c.readImageFile(attachmentTestFile("blocked.svg", body, "image/svg+xml")), /SVG/);
  }
  assert.equal(draws, 5, "脚本或外部引用不能进入图片解码和转换");
});


test("图片转换后重新校验单张及合计大小，超限时保留已有附件", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  c.setComposerAttachments([{ kind: "inline", name: "保留.png", mime: "image/png",
    dataUrl: `data:image/png;base64,${png.toString("base64")}`, size: png.length, width: 1, height: 1 }]);
  const before = JSON.stringify(c.composerAttachmentSnapshot());
  let convertedSize = 5 * 1024 * 1024;
  c.document = { createElement: () => ({
    getContext: () => ({ drawImage() {} }),
    toBlob: callback => callback(new Blob([png, new Uint8Array(convertedSize - png.length)], { type: "image/png" })),
  }) };
  const bmp = Buffer.alloc(14); bmp.write("BM");
  await c.addFiles(Array.from({ length: 3 }, (_, i) => attachmentTestFile(`${i}.bmp`, bmp, "image/bmp")));
  assert.match(h.notices.at(-1), /12 MiB/);
  assert.equal(JSON.stringify(c.composerAttachmentSnapshot()), before);
  convertedSize = 6 * 1024 * 1024;
  await c.addFiles([attachmentTestFile("large.bmp", bmp, "image/bmp")]);
  assert.match(h.notices.at(-1), /5 MiB/);
  assert.equal(JSON.stringify(c.composerAttachmentSnapshot()), before);
});


test("本机文件及文件夹预览显示两种图标和下方名称，移除后同步草稿", async () => {
  const create = tag => {
    const node = { tag, children: [], attributes: {}, classes: new Set(),
      append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } },
      insertBefore(child, before) {
        const oldIdx = this.children.indexOf(child);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        const idx = before ? this.children.indexOf(before) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      remove() {
        const idx = this.parentNode?.children?.indexOf(this) ?? -1;
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      setAttribute(name, value) { this.attributes[name] = value; } };
    node.classList = { add: name => node.classes.add(name), toggle: (name, value) =>
      value ? node.classes.add(name) : node.classes.delete(name) };
    return node;
  };
  const h = await localAttachmentHarness({
    document: { createElement: create },
    icon: name => ({ icon: name }),
  }), c = h.context;
  c.entries = localInputFixtures();
  c.setComposerAttachments(c.entries);
  assert.equal(c.root.children.length, 3);
  const [file, folder] = c.root.children;
  assert.equal(file.children[0].children[0].icon, "document");
  assert.equal(folder.children[0].children[0].icon, "folderClosed");
  assert.equal(file.children[1].tag, "figcaption");
  assert.equal(file.children[1].textContent, "需求说明.txt");
  assert.equal(file.children[1].title, "需求说明.txt");
  const changes = h.changes;
  file.children[2].onclick();
  assert.equal(c.root.children.length, 2);
  assert.equal(h.changes, changes + 1);
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(".composer-attachments", "--composer-attachment-size", "80px", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".composer-attachments", "--composer-attachment-size", "40px", {
      media: "(max-width: 760px), (hover: none) and (pointer: coarse)",
    }),
  );
  assert.ok(
    sheet.hasDeclaration(
      ".remote-shell[data-mobile-navigation=false] .composer-attachments",
      "--composer-attachment-size",
      "80px",
      { media: null },
    ),
  );
  assert.ok(
    sheet.hasDeclaration(
      ".remote-shell[data-mobile-navigation=true] .composer-attachments",
      "--composer-attachment-size",
      "40px",
      { media: null },
    ),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment", "flex", "0 0 var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment-preview", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment-preview", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment-image", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment-image", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment.composer-local-attachment", "height", "auto", { media: null })
      && sheet.hasDeclaration(
        ".composer-attachment.composer-local-attachment",
        "min-height",
        "calc(var(--composer-attachment-size) + 20px)",
        { media: null },
      ),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-local-attachment > figcaption", "display", "block", { media: null })
      && sheet.hasDeclaration(".composer-local-attachment > figcaption", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-local-attachment > figcaption", "text-overflow", "ellipsis", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "width", "100%", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "height", "100%", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "border", "0", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "border-radius", "inherit", { media: null }),
  );
});


test("本机文件和文件夹直开混选，取消或迟到结果不改变其他会话的附件", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  await c.chooseComposerLocalInputs();
  assert.equal(h.mixedPicks, 1);
  assert.deepEqual(h.picked, []);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext("composerLocalInputsPayload()", c))), h.next);
  h.next = [];
  await c.chooseComposerLocalInputs();
  assert.deepEqual(JSON.parse(JSON.stringify(c.composerLocalInputsPayload())), localInputFixtures(), "取消保留已有附件");
  vm.runInContext("setComposerAttachments(composerAttachmentSnapshot())", c);
  assert.equal(vm.runInContext("composerHasAttachments()", c), true);
  assert.equal(vm.runInContext("composerAttachmentsPayload().length", c), 0);
  let finish;
  h.bridge.pickAny = () => new Promise(resolve => { finish = resolve; });
  const reading = c.chooseComposerLocalInputs();
  assert.equal(vm.runInContext("composerAttachmentsLoading()", c), true);
  vm.runInContext("setComposerAttachments([])", c);
  finish(localInputFixtures()); await reading;
  assert.equal(vm.runInContext("composerHasAttachments()", c), false);
  assert.deepEqual(h.notices, []);
});


test("新版网页配合旧本机选择器直接选文件，提示文件夹替代方式且不覆盖读取错误", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  delete h.bridge.pickAny;
  h.next = [localInputFixtures()[0]];
  await c.chooseComposerLocalInputs();
  assert.deepEqual(h.picked, [false]);
  assert.equal(c.composerLocalInputsPayload().length, 1);
  assert.match(h.notices.at(-1), /拖放或粘贴文件夹/);
  h.bridge.pick = async () => { throw new Error("读取附件失败"); };
  await c.chooseComposerLocalInputs();
  assert.equal(h.notices.at(-1), "读取附件失败");
  assert.equal(c.composerLocalInputsPayload().length, 1);
});


test("Ctrl+V 粘贴本机文件及目录只添加一次，纯文字和图片继续走原有粘贴", async () => {
  const h = await localAttachmentHarness(), c = h.context;
  c.event = { key: "v", ctrlKey: true };
  vm.runInContext("handleComposerLocalPasteShortcut(event)", c);
  c.paste = { clipboardData: { files: [], getData: () => "" }, preventDefault() {} };
  assert.equal(vm.runInContext("handleComposerLocalPaste(paste)", c), true);
  await new Promise(resolve => setImmediate(resolve));
  h.timers.forEach(callback => callback());
  assert.equal(h.pasted, 1);
  assert.equal(vm.runInContext("composerLocalInputsPayload().length", c), 3);
  for (const clipboardData of [
    { files: [], getData: () => "C:\\普通文字路径.txt" },
    { files: [{ type: "image/png" }], getData: () => "" },
  ]) {
    c.paste = { clipboardData, preventDefault() { assert.fail("普通文字和原有图片不由本机文件粘贴拦截"); } };
    assert.equal(vm.runInContext("handleComposerLocalPaste(paste)", c), false);
  }
  vm.runInContext("setComposerAttachments([]); handleComposerLocalPasteShortcut(event)", c);
  h.timers.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.pasted, 2, "仅目录剪贴板没有 DOM paste 时仍应从原生 CF_HDROP 恢复");
});


test("Codex/Claude 图片添加和草稿/队列恢复完整保留八张，第九张拒绝且不丢原图", async () => {
  const source = await readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8");
  const h = await localAttachmentHarness({ sha256Hex: async () => "test-hash" }), context = h.context;
  const notices = h.notices;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  for (const backend of ["codex", "claude"]) {
    context.backend = backend;
    context.files = Array.from({ length: 8 }, (_, i) => Object.assign(new Blob([png], { type: "image/png" }), { name: `${i}.png` }));
    context.clearComposerAttachments();
    await context.addFiles(context.files);
    const payload = context.composerAttachmentsPayload();
    assert.equal(payload.length, 8, `${backend} 发送不能截为四张`);
    context.setComposerAttachments(context.composerAttachmentSnapshot());
    assert.equal(context.composerAttachmentsPayload().length, 8);
    await context.addFiles([context.files[0]]);
    assert.match(notices.at(-1), /最多添加 8 张图片/);
    assert.deepEqual(context.composerAttachmentsPayload(), payload);
    context.queued = { context: { imageAttachments: payload.map(image => ({ src: image.dataUrl, filename: image.name })) } };
    const images = await context.attachmentsFromQueuedMessage(context.queued);
    context.setComposerAttachments(images, { readOnly: true, removableRemote: true });
    assert.equal(context.composerAttachmentSnapshot().length, 8);
    assert.equal(context.composerRemoteAttachmentSources().length, 8);
    context.queued.context.fileAttachments = [
      { kind: "file", name: "资料.txt", size: 3, source: "a".repeat(64) },
      { kind: "folder", name: "素材", size: 4, source: "b".repeat(64) }
    ];
    const items = await context.attachmentsFromQueuedMessage(context.queued);
    context.setComposerAttachments(items);
    assert.equal(context.composerAttachmentSnapshot().length, 10, "文件不占用八张图片名额");
    assert.equal(context.composerRemoteAttachmentSources().length, 8);
    assert.deepEqual(Array.from(context.composerRemoteFileSources()), ["a".repeat(64), "b".repeat(64)]);
    context.setComposerAttachments(context.composerAttachmentSnapshot().filter(item => item.kind !== "remote-file"));
    assert.deepEqual(Array.from(context.composerRemoteFileSources()), ["b".repeat(64)], "移除文件只改变文件保留集合");
    assert.equal(context.composerRemoteAttachmentSources().length, 8);
  }
  assert.match(source, /input\.onchange[^\n]*addImageFiles/);
  assert.match(source, /onDrop[\s\S]*?addTransferred/);
  assert.match(source, /handleImagePaste[\s\S]*?addImageFiles\(files\)/);
});


async function mediaPreviewDismissHarness(width, height) {
  const source = await readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8");
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const listeners = new Map(), events = [];
  let closes = 0, picture = rect((width - 200) / 2, (height - 100) / 2, 200, 100);
  const viewport = { getBoundingClientRect: () => rect(0, 0, width, height), closest: () => null };
  const media = { naturalWidth: 200, naturalHeight: 100, getBoundingClientRect: () => picture };
  const dialog = { addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name), close: () => closes++ };
  const context = vm.createContext({ nativeConnectionVersion: 1, getComputedStyle: () => ({ objectFit: "contain" }) });
  vm.runInContext(source.slice(source.indexOf("export function mediaPreviewContainsPoint("),
    source.indexOf("export function openVideoPreview(")).replace(/^export /gm, ""), context);
  const dispose = context.bindMediaPreviewDismiss(dialog, media, viewport);
  const fire = (type, x, y, options = {}) => {
    const event = { target: viewport, pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y,
      preventDefault: () => events.push("preventDefault"), stopPropagation: () => events.push("stopPropagation"), ...options };
    listeners.get(type)?.(event);
  };
  const tap = (x, y, options) => { fire("pointerdown", x, y, options); fire("pointerup", x, y, options); fire("click", x, y, options); };
  return { fire, tap, dispose, listeners, events, closes: () => closes,
    picture: box => { picture = rect(...box); } };
}


test("PC/手机图片预览仅点击实际内容周围空白关闭，放大覆盖区域及按钮不误关", async () => {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const h = await mediaPreviewDismissHarness(width, height);
    h.tap(width / 2, height / 2);
    assert.equal(h.closes(), 0, "点击原始图片不关闭");
    h.tap(16, 16, { target: { closest: () => ({ tagName: "BUTTON" }) } });
    assert.equal(h.closes(), 0, "关闭以外的操作控件由自身处理");
    h.tap(16, 16);
    assert.equal(h.closes(), 1, "透明内容容器中的空白与遮罩均可关闭");
    assert.deepEqual(h.events, ["preventDefault", "stopPropagation"], "关闭时消费完整单击，避免穿透");
    const scaledWidth = Math.max(width, height) * 4;
    h.picture([-scaledWidth / 4, -scaledWidth / 8, scaledWidth, scaledWidth / 2]);
    h.tap(16, 16);
    assert.equal(h.closes(), 1, "图片放大覆盖了原空白区域，即使事件被视口捕获也不能关闭");
    h.dispose();
    assert.equal(h.listeners.size, 0);
  }
});


test("PC/手机图片拖动、双指缩放和取消手势结束时不会关闭预览", async () => {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const h = await mediaPreviewDismissHarness(width, height);
    h.fire("pointerdown", width / 2, height / 2);
    h.fire("pointermove", 16, 16);
    h.fire("pointerup", 16, 16);
    h.fire("click", 16, 16);
    assert.equal(h.closes(), 0, "从图片拖动到空白不能关闭");
    h.fire("pointerdown", 16, 16);
    h.fire("pointermove", 30, 16);
    h.fire("pointermove", 16, 16);
    h.fire("pointerup", 16, 16);
    h.fire("click", 16, 16);
    assert.equal(h.closes(), 0, "拖动回到原处也不能视为单击");
    h.fire("pointerdown", 16, 16);
    h.fire("pointerdown", 30, 30, { pointerId: 2, isPrimary: false });
    h.fire("pointerup", 30, 30, { pointerId: 2, isPrimary: false });
    h.fire("pointerup", 16, 16);
    h.fire("click", 16, 16);
    assert.equal(h.closes(), 0, "双指手势不能被最后一个 click 关闭");
    h.fire("pointerdown", 16, 16);
    h.fire("pointercancel", 16, 16);
    h.fire("click", 16, 16);
    h.tap(16, 16, { button: 2 });
    assert.equal(h.closes(), 0, "取消及右键不能关闭");
    h.tap(16, 16);
    assert.equal(h.closes(), 1, "手势结束后下一次普通点击仍可关闭");
  }
});


test("媒体 contain 留白按实际图像尺寸判断，按下或抬起落入图像均不关闭", async () => {
  const h = await mediaPreviewDismissHarness(400, 800);
  h.picture([0, 0, 400, 800]);
  h.tap(200, 400);
  assert.equal(h.closes(), 0);
  h.fire("pointerdown", 200, 16);
  h.picture([0, -400, 1600, 1600]);
  h.fire("pointerup", 200, 16);
  h.fire("click", 200, 16);
  assert.equal(h.closes(), 0, "按下后图片覆盖了空白也不能关闭");
  h.picture([0, 0, 400, 800]);
  h.tap(200, 16);
  assert.equal(h.closes(), 1, "contain 产生的上下留白可关闭");
});


function remoteFastHarness() {
  const attributes = new Map(), reads = [], writes = [], notices = [], refreshes = [];
  const control = { disabled: true, hidden: true, setAttribute: (key, value) => attributes.set(key, value) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "fast-device" }, capabilities: { fastMode: true, serviceFastMode: true }, runtime: { revision: 1 } },
    selectedId: "thread-fast-a", creating: false, selectionVersion: 1, connected: true,
    busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    selectedDraftFast: false, remoteFastState: null, remoteFastWriting: null, fastModeVersion: 0,
    remoteFastWrites: new Map(), composerTooltips: null, threadDisplays: new Map(), thread: null,
    modelsScope: "codex", modelsLoadedAt: 1000, modelLoadError: "",
    models: [
      { model: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }] },
      { model: "gpt-6.1-other", serviceTiers: [{ id: "fast" }] },
      { model: "gpt-6.1-unsupported", serviceTiers: [] },
      { model: "gpt-6.1-denied", serviceTiers: [{ id: "priority" }], fastModeSupported: false },
      { model: "claude-opus", serviceTiers: [{ id: "priority" }] },
      { model: "sol-alias", serviceTiers: [{ id: "priority" }], fastModeSupported: true },
    ],
    modelDefaults: { fastModeAvailability: { available: true },
      fastModeOwner: JSON.stringify(["fast-device", "codex:local", 1]) },
    now: 1000, Date: { now: () => context.now },
    model: "gpt-6.1-sol", instanceId: "codex:local", claude: false, readOnly: false,
    $: selector => selector === "#fast-button" ? control : null,
    privateInputScope: value => value.device.id,
    activeInstanceId: () => context.instanceId,
    modelContextKey: () => context.instanceId === "codex:local" ? "codex" : context.instanceId,
    currentModelId: () => context.model,
    currentModel: () => context.models.find(model => model.model === context.model) || null,
    catalogUsable: ({ loadedAt }) => context.now - loadedAt < 604800000,
    draftKey: () => context.selectedId || "$new:project",
    modelContext: () => ({ ...(context.selectedId ? { threadId: context.selectedId } : { projectId: "project" }) }),
    isClaude: () => context.claude,
    validRelatedThreadId: id => typeof id === "string" && id.startsWith("thread-fast-"),
    threadDeleted: () => false, claudeThreadId: () => false, threadEphemeralState: () => false,
    contextUsage: () => null, normalizeComposerMetrics: () => null, cacheDisplayData() {},
    threadReadOnly: () => context.readOnly, threadDeletionLocked: () => false, sessionInstanceEnabled: () => true,
    api: (path, payload) => { const result = deferred(); reads.push({ path, payload, ...result }); return result.promise; },
    mutate: (action, payload) => { const result = deferred(); writes.push({ action, payload, ...result }); return result.promise; },
    loadModels: async () => refreshes.push("models"), reloadThread: async () => refreshes.push("thread"),
    notice: message => notices.push(message),
  });
  nodeVm.runInContext((sourceSection("function threadDispl", "function own") + "\n" + sourceSection("function syncRelatedMode", "function rememberBac")), context);
  nodeVm.runInContext(sourceSection("function rememberRem"), context);
  Object.assign(context, {
    capabilities: { allowCreating: true, fixedThread: false },
    pane: {
      get state() {
        return {
          get thread() { return context.thread; },
          set thread(v) { context.thread = v; },
          get fastModeVersion() { return context.fastModeVersion; },
          set fastModeVersion(v) { context.fastModeVersion = v; },
          set notifiedFastMode(v) { context.notifiedFastMode = v; },
        };
      },
      reloadThread: () => context.reloadThread(),
      syncLiveStore() {},
    },
    fastBtn: control,
    state: {
      get sending() { return context.busy === true; },
      get stopping() { return context.stopping === true; },
    },
    creatingNow: () => context.creating === true,
    currentThreadId: () => context.selectedId,
    activeThread: () => context.thread,
    activePaneBackend: () => (context.claude ? "claude" : "codex"),
    activePaneInstanceId: () => context.instanceId,
    effectiveModelId: () => context.model,
    currentScope: () => context.privateInputScope(context.session),
    isReadOnly: () => context.threadReadOnly(),
    isScopeValid: () => true,
    isDisposed: () => false,
    hasPendingReceipt: () => Boolean(context.pending),
    modelForId: id => context.models.find(model => model.model === id) || null,
    updateComposer: () => context.updateRemoteFast(),
  });
  nodeVm.runInContext(
    sourceSection("  function computeFastState() {", "  fastBtn.onclick = () => void toggleFast();")
    + "\nglobalThis.updateRemoteFast = updateFastButton;\nglobalThis.toggleRemoteFast = toggleFast;",
    context
  );
  for (const id of ["thread-fast-a", "thread-fast-b"])
    context.rememberThreadDisplay({ id, model: "gpt-6.1-sol", fastMode: false });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { context, control, attributes, reads, writes, notices, refreshes, flush };
}


test("服务模式 Fast 明确声明独立能力后可在执行中直接提交开关，不中断任务", async () => {
  const { context, control, attributes, writes } = remoteFastHarness();
  delete context.session.capabilities.serviceFastMode;

  context.thread = { id: context.selectedId, model: context.model, status: { type: "active" } };
  context.updateRemoteFast();
  assert.equal(control.hidden, true, "未声明独立 Fast 能力的服务保持隐藏");
  context.session.capabilities.serviceFastMode = true;
  context.updateRemoteFast();
  assert.equal(control.hidden, false);
  assert.equal(control.disabled, false, "执行中不锁定未来轮次的 Fast 偏好");
  const operation = context.toggleRemoteFast();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, "setFast");
  writes[0].resolve({ threadId: context.selectedId, model: context.model,
    supported: true, enabled: true, effectiveFrom: "nextTurn" });
  await operation;
  assert.equal(attributes.get("aria-pressed"), "true");
  assert.match(control.title, /本会话 Fast 已开启/);
  assert.equal(context.thread.status.type, "active");
});


test("消息编辑和队列草稿都可直接切换 Fast，实际提交和回执待确认仍锁定", async () => {
  for (const kind of ["message", "queue"]) {
    const { context, control, writes } = remoteFastHarness();

    context.session.capabilities.serviceFastMode = true;
    context.thread = { id: context.selectedId, model: context.model, status: { type: "active" } };
    context[kind === "queue" ? "editingQueuedMessage" : "editingMessage"] = { state: "editing" };
    context.updateRemoteFast();
    assert.equal(control.disabled, false, `${kind} 编辑标记不能禁用 Fast`);
    const saved = context.toggleRemoteFast();
    assert.equal(writes.length, 1);
    writes[0].resolve({ threadId: context.selectedId, model: context.model, supported: true, enabled: true });
    await saved;
    for (const state of [{ busy: true }, { pending: { action: "editQueued" } }, { connected: false }]) {
      Object.assign(context, { busy: false, pending: null, connected: true }, state);
      context.updateRemoteFast();
      assert.equal(control.disabled, true);
    }
  }
});


test("模型按钮允许编辑消息及队列草稿时选择，仅在编辑提交或回执待确认时锁定", () => {
  const control = {};
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, modelBtn: control, sessionTypeEnabled: true,
    readOnly: false, closed: false, deleting: false, serviceSideThread: () => false, temporarySideThread: () => false, active: true,
    editingMessage: null, editingQueuedMessage: null, busy: false, stopping: false, pending: null, connected: true });
  const gate = `(() => {
    const editing = !!editingMessage || !!editingQueuedMessage;
    const busySending = busy, busyStopping = stopping, hasPendingReceipt = !!pending;
    ${sourceSection("    modelBtn.disabled =", "    if (backendSelect)")}
  })()`;
  for (const kind of ["none", "message", "queue", "side", "side-queue"]) {
    context.serviceSideThread = () => kind.startsWith("side");
    context.temporarySideThread = context.serviceSideThread;
    context.editingMessage = kind === "message" ? {} : null;
    context.editingQueuedMessage = ["queue", "side-queue"].includes(kind) ? { state: "editing" } : null;
    nodeVm.runInContext(gate, context);
    assert.equal(control.disabled, false, `${kind} 状态仍可选择后续模型`);
    if (["message", "queue", "side-queue"].includes(kind)) {
      context.busy = true;
      nodeVm.runInContext(gate, context);
      assert.equal(control.disabled, true);
      context.busy = false;
    }
  }
});


test("API 服务模式按实际 GPT 模型开放 Fast，缺失档位或旧否定标记不拦截，别名不向非 GPT 泄漏", () => {
  const { context, control, attributes } = remoteFastHarness();

  context.session.capabilities.serviceFastMode = true;
  const allowed = [
    { model: "gpt-6.1-sol" },
    { model: "gpt-6.1-without-tiers", serviceTiers: [] },
    { model: "gpt-6.1-old-denial", serviceTiers: [], fastModeSupported: false },
    { model: "sol-alias", requestModel: "openai/GPT-6.1-sol", serviceTiers: [] },
    { model: "sol-visible-name", id: "gpt-6.1-catalog-id", requestModel: "gpt-6.1-sol" },
  ];
  const denied = [
    { model: "gpt-6.1-claude-alias", requestModel: "claude-opus", fastModeSupported: true },
    { model: "unknown-alias", fastModeSupported: true, serviceTiers: [{ id: "priority" }] },
    { model: "claude-opus", serviceTiers: [{ id: "priority" }] },
  ];
  context.models = [...allowed, ...denied];
  context.modelDefaults.fastModelAliases = {
    "API别名": "gpt-6.1-sol", "gpt-6.1-missing-alias": "claude-opus",
  };
  for (const model of allowed) {
    context.model = model.model;
    context.updateRemoteFast();
    assert.equal(control.hidden, false);
    assert.equal(control.disabled, false, model.model);
    assert.equal(attributes.get("aria-pressed"), "false");
  }
  for (const name of ["gpt-6.1-catalog-id", "gpt-6.1-unlisted", "API别名"]) {
    context.model = name;
    context.updateRemoteFast();
    assert.equal(control.disabled, false, "目录 ID、实际 GPT 名称和显式 GPT 别名均可使用");
  }
  context.rememberRemoteFastPreference(context.selectedId, true);
  for (const name of [...denied.map(model => model.model), "gpt-6.1-missing-alias"]) {
    context.model = name;
    context.updateRemoteFast();
    assert.equal(context.remoteFastState.supported, false, name);
    assert.equal(control.hidden, true, "实际请求模型不支持时，即使保存过 Fast 偏好也隐藏按钮");
    assert.equal(attributes.get("aria-pressed"), "false");
    assert.match(control.title, /不是 GPT/);
  }
  context.model = allowed[0].model;
  context.modelDefaults.fastModeAvailability = { available: false, reason: "管理员关闭 Fast" };
  context.rememberRemoteFastPreference(context.selectedId, false);
  context.updateRemoteFast();
  assert.equal(control.disabled, true);
  assert.match(control.title, /管理员/);
});



test("服务模式 Fast 被管理员禁用后仍可关闭旧偏好，不能再次开启", async () => {
  const { context, control, writes } = remoteFastHarness();

  context.session.capabilities.serviceFastMode = true;
  context.rememberRemoteFastPreference(context.selectedId, true);
  context.modelDefaults.fastModeAvailability = { available: false, reason: "管理员关闭 Fast" };
  context.updateRemoteFast();
  assert.equal(context.remoteFastState.supported, false);
  assert.equal(control.disabled, false);
  assert.match(control.title, /点击关闭本会话 Fast/);
  const operation = context.toggleRemoteFast();
  assert.equal(writes[0].payload.enabled, false, "只允许清除已保存偏好");
  writes[0].resolve({ threadId: context.selectedId, model: context.model, supported: true, enabled: false });
  await operation;
  assert.equal(control.disabled, true);
  await context.toggleRemoteFast();
  assert.equal(writes.length, 1);
});


test("远程 Fast 只在保存确认后点亮，防止连点且迟到写入不改变新会话", async () => {
  const h = remoteFastHarness(), { context, attributes, control, reads, writes } = h;
  context.updateRemoteFast();
  const first = context.toggleRemoteFast();
  await context.toggleRemoteFast();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, "setFast");
  assert.equal(writes[0].payload.threadId, "thread-fast-a");
  assert.equal(writes[0].payload.enabled, true);
  assert.equal(attributes.get("aria-pressed"), "false", "请求开始不能冒充保存成功");
  assert.equal(control.disabled, true);
  context.selectedId = "thread-fast-b"; ++context.selectionVersion; context.updateRemoteFast();
  writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
  await first;
  assert.equal(attributes.get("aria-pressed"), "false");
  assert.equal(control.disabled, false);
  const second = context.toggleRemoteFast();
  writes[1].resolve({ threadId: "thread-fast-b", model: "gpt-6.1-sol", supported: true, enabled: true });
  await second;
  assert.equal(attributes.get("aria-pressed"), "true");
  context.readOnly = true; context.updateRemoteFast();
  assert.equal(control.disabled, true);
  assert.equal(reads.length, 0);
});


test("远程新会话 Fast 默认关闭，草稿开关不修改其他原生会话或提前提交", async () => {
  const h = remoteFastHarness(), { context, attributes, reads, writes } = h;
  context.rememberRemoteFastPreference("thread-fast-a", true);
  context.selectedId = null; context.creating = true; context.updateRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "false", "旧会话状态不能开启新草稿");
  await context.toggleRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "true");
  assert.equal(context.selectedDraftFast, true);
  assert.equal(writes.length, 0);
  await context.toggleRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "false");
  assert.equal(reads.length, 0);
});


test("Fast 随原有会话展示复用，A→B→A 和新草稿均不重复读取模型能力", () => {
  const h = remoteFastHarness(), { context, reads, attributes } = h;
  context.rememberRemoteFastPreference("thread-fast-a", true);
  context.updateRemoteFast();
  context.selectedId = "thread-fast-b"; ++context.selectionVersion; context.updateRemoteFast();
  context.selectedId = "thread-fast-a"; ++context.selectionVersion;
  context.remoteFastState = null; context.updateRemoteFast();
  assert.equal(reads.length, 0);
  assert.equal(attributes.get("aria-pressed"), "true");
  context.selectedId = null; context.creating = true; ++context.selectionVersion; context.updateRemoteFast();
  assert.equal(reads.length, 0);
  assert.equal(attributes.get("aria-pressed"), "false");
});


test("Fast 换模型只读取同一目录，非支持模型不能改写真实会话开关", async () => {
  const h = remoteFastHarness(), { context, reads, writes, attributes } = h;
  context.rememberRemoteFastPreference("thread-fast-a", true);
  context.updateRemoteFast();
  // 当前服务按真实 GPT 身份开放 Fast；不支持场景使用非 GPT，不能再用“缺少档位的 GPT”代替。
  context.model = "claude-opus"; context.updateRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "false");
  context.model = "gpt-6.1-sol"; context.updateRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "true");
  context.model = "gpt-6.1-other"; context.updateRemoteFast();
  const save = context.toggleRemoteFast();
  writes[0].resolve({ threadId: context.selectedId, model: "gpt-6.1-other", supported: true, enabled: false });
  await save;
  context.model = "gpt-6.1-sol"; context.updateRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "false", "同一会话切回旧模型也使用最新关闭状态");
  assert.equal(reads.length, 0);
});


test("Fast 不支持模型隐藏按钮且不能触发隐藏操作，切回后恢复会话及草稿偏好", async () => {
  {
    const { context, control, attributes, writes, reads } = remoteFastHarness();
    context.rememberRemoteFastPreference(context.selectedId, true);
    context.updateRemoteFast();
    assert.equal(control.hidden, false);
    assert.equal(attributes.get("aria-pressed"), "true");
    context.model = "claude-opus"; context.updateRemoteFast();
    assert.equal(control.hidden, true);
    await context.toggleRemoteFast();
    assert.equal(writes.length, 0, "隐藏按钮不能借用清除旧偏好的能力提交操作");
    context.model = "gpt-6.1-sol"; context.updateRemoteFast();
    assert.equal(control.hidden, false);
    assert.equal(attributes.get("aria-pressed"), "true", "隐藏不改写当前会话保存的 Fast 偏好");
    context.creating = true; context.selectedId = null; context.selectedDraftFast = true;
    context.model = "claude-opus"; context.updateRemoteFast();
    assert.equal(control.hidden, true);
    await context.toggleRemoteFast();
    assert.equal(context.selectedDraftFast, true);
    context.model = "gpt-6.1-sol"; context.updateRemoteFast();
    assert.equal(control.hidden, false);
    assert.equal(attributes.get("aria-pressed"), "true", "草稿切回支持模型后恢复原选择");
    assert.equal(reads.length, 0);
    assert.equal(writes.length, 0);
  }
});


test("Fast 复用目录的有效期，不另设更短的 TTL；会话详情未到时不猜测开关", () => {
  const h = remoteFastHarness(), { context, reads, control, attributes } = h;
  context.rememberRemoteFastPreference("thread-fast-a", true);
  context.updateRemoteFast();
  context.now += 300001; context.updateRemoteFast();
  assert.equal(reads.length, 0);
  assert.equal(control.disabled, false);
  assert.equal(attributes.get("aria-pressed"), "true");
  assert.equal(attributes.get("aria-busy"), "false");
  assert.doesNotMatch(control.title, /正在读取/);
  context.selectedId = "thread-fast-new"; context.updateRemoteFast();
  assert.equal(control.disabled, true); assert.match(control.title, /正在读取会话设置/);
  context.rememberThreadDisplay({ id: context.selectedId, fastMode: false });
  context.updateRemoteFast();
  assert.equal(control.disabled, false);
  assert.equal(reads.length, 0);
});


test("Fast 保存中切走再切回仍等待同一写入，成功后更新会话详情", async () => {
  const h = remoteFastHarness(), { context, reads, writes, control, attributes } = h;
  context.updateRemoteFast();
  const operation = context.toggleRemoteFast();
  context.selectedId = "thread-fast-b"; ++context.selectionVersion; context.updateRemoteFast();
  assert.equal(control.disabled, false);
  context.selectedId = "thread-fast-a"; ++context.selectionVersion; context.remoteFastState = null;
  context.updateRemoteFast();
  assert.equal(control.disabled, true);
  assert.match(control.title, /正在保存/);
  assert.equal(reads.length, 0);
  writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
  await operation;
  assert.equal(control.disabled, false);
  assert.equal(attributes.get("aria-pressed"), "true");
  assert.equal(reads.length, 0);
  assert.equal(context.currentThreadDisplay().fastMode, true);
});


test("Fast 目录不跨授权、实例或运行模式，迟到保存也不能串用", async () => {
  for (const change of ["device", "runtime", "instance"]) {
    const h = remoteFastHarness(), { context, reads, control } = h;
    context.updateRemoteFast();
    const operation = context.toggleRemoteFast();
    if (change === "device") context.session.device.id = "other-device";
    else if (change === "runtime") ++context.nativeConnectionVersion;
    else context.instanceId = "codex:wsl:test";
    context.updateRemoteFast();
    assert.equal(control.disabled, true);
    h.writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
    await operation;
    assert.equal(control.disabled, true);
    assert.equal(reads.length, 0);
  }
  const h = remoteFastHarness(), { context, writes, attributes } = h;
  context.updateRemoteFast();
  const readVersion = context.fastModeVersion;
  const operation = context.toggleRemoteFast();
  writes[0].resolve({ threadId: context.selectedId, model: "gpt-6.1-sol", supported: true, enabled: true });
  await operation;
  const delayed = context.reconcileRemoteFastPreference({ id: context.selectedId, fastMode: false }, readVersion);
  context.rememberThreadDisplay(delayed); context.updateRemoteFast();
  assert.equal(attributes.get("aria-pressed"), "true");
  context.updateRemoteFast();
  assert.equal(h.control.hidden, false, "同一实例支持的模型继续显示已确认 Fast 的关闭入口");
});


test("Fast 保存失败保留已确认开关，通过原模型目录和会话详情核对", async () => {
  const h = remoteFastHarness(), { context, writes, attributes } = h;
  context.updateRemoteFast();
  const operation = context.toggleRemoteFast();
  writes[0].reject(new Error("管理员已关闭 Fast"));
  await operation; await h.flush();
  assert.equal(attributes.get("aria-pressed"), "false");
  assert.deepEqual(h.refreshes, ["models", "thread"]);
  assert.deepEqual(h.notices, ["管理员已关闭 Fast"]);
  assert.equal(h.reads.length, 0);
});

test("Claude 完整历史同步移除旧摘要轮次，迟到的历史响应不能复活摘要", async () => {
  const id = "claude-00000000-0000-4000-8000-000000000001", summary = { id: "compact", _nativeUserId: "summary-native", items: [{ id: "summary-item" }] };
  const turns = new Map([[summary.id, summary], ["real", { id: "real", _nativeUserId: "native-real", items: [] }], ["pending", { id: "pending", items: [] }]]);
  let respond;
  const context = wiredVm.createContext({ nativeConnectionVersion: 1, selectedId: id, turns, thread: { id }, messageVersion: 0, statusVersion: 0, queueVersion: 0,
    notifiedStatus: null, notifiedQueue: null, notifiedQueueEdits: [],
    turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
    normalizeDisplayedTurnItems: value => value, enrichTurnTranscriptEvents: value => value,
    reconcileSentMessageDisplays() {}, rememberThreadDisplay() {}, rememberTranscript() {}, updateComposer() {},
    scheduleMessages() {}, scheduleSidebarRefresh() {}, markVisibleThreadRead: async () => {},
    document: { hidden: false }, performance, AbortController,
    pageLeaving: false, foregroundReadGeneration: 0, selectionVersion: 1, historyCursor: null,
    threadDeleted: () => false, transcriptChecking: false, historyInitialized: true,
    syncHistoryButtons() {}, recordDiagnostic() {}, mergeTranscriptEvents() {},
    syncEditableMessageMetadata() {}, renderMessages() {}, sideThreadExpired: () => false,
    mergeHistoryTurn: value => turns.get(value.id) || value,
    threadEphemeralState: () => false, isMissingThreadError: () => false, recoveryErrorSilenceDepth: 0,
    api: () => new Promise(resolve => { respond = resolve; }), notice: message => assert.fail(message) });
  const { pane } = mountSingleSourceMainPane(context);
  const oldRead = pane.loadHistory(false);
  await Promise.resolve();
  context.params = { threadId: id, thread: { id, queuedMessages: [] }, turnIds: ["real"],
    sessionPlan: [],
    turns: [{ id: "real", _nativeUserId: "native-real", _nativeDone: true, items: [{ id: "reply", type: "agentMessage", text: "完成" }] }] };
  context.receiveClaudeHistory(context.params);
  assert.equal(turns.has("compact"), false);
  assert.equal(turns.has("pending"), true);
  assert.equal(turns.get("real")._nativeDone, true);
  assert.ok((context.turnVersions.get("compact") ?? 0) >= 1, "删除版本保留，防止较早的历史请求复活摘要");
  respond({ data: [summary, { id: "real", items: [] }], nextCursor: null,
    sessionPlan: [{ step: "回退前的旧任务", status: "pending" }] });
  await oldRead;
  assert.equal(context.turns.has("compact"), false, "已删除摘要不能被通知之前发起的旧读取复活");
  assert.equal(context.recentHistoryPage.turns.some(turn => turn.id === "compact"), false);
  assert.deepEqual(Array.from(context.sessionPlan), [], "迟到历史不能复活正式快照已经清空的任务");
});


function claudeUsageHarness({ animate = false, reducedMotion = false } = {}) {
  const requests = [], timers = new Map(), nodes = [], visibility = [], notices = [], animations = [];
  let tick = Date.parse("2026-11-12T08:00:00Z"), timerId = 0;
  const makeElement = (tag, className = "", text = "") => {
    let ownText = String(text);
    const classes = new Set(String(className).split(/\s+/).filter(Boolean));
    const item = {
      tag, className, dataset: {}, style: {}, attributes: {}, children: [], hidden: false, isConnected: true, parentNode: null,
      get textContent() { return ownText + this.children.map(child => child.textContent).join(""); },
      set textContent(value) { ownText = String(value); this.children = []; },
      append(...values) {
        for (const value of values) {
          if (!value) continue;
          if (value.parentNode) value.parentNode.children = value.parentNode.children.filter(c => c !== value);
          value.parentNode = this;
          this.children.push(value);
        }
      },
      replaceChildren(...values) {
        for (const old of this.children) old.parentNode = null;
        this.children = [];
        this.append(...values);
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
      remove() {
        this.isConnected = false;
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        this.parentNode = null;
      },
      classList: {
        add: value => classes.add(value),
        remove: value => classes.delete(value),
        contains: value => classes.has(value),
      },
    };
    if (animate) item.animate = (frames, options) => {
      let finish, fail;
      const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      const animation = { target: item, frames, options, finished, cancelled: false, finish,
        cancel() { this.cancelled = true; fail(new Error("动画取消")); } };
      animations.push(animation);
      return animation;
    };
    return item;
  };
  const trigger = makeElement("button");
  let triggerHidden = trigger.hidden;
  Object.defineProperty(trigger, "hidden", { get: () => triggerHidden,
    set: value => { triggerHidden = value; visibility.push(value); } });
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    claudeUsageState: null, connected: true, creating: false, selectedId: "claude-session",
    thread: { id: "claude-session" }, session: { device: { id: "device-a", createdAtMs: 1 },
      capabilities: { claudeSubscriptionUsage: true } },
    instance: "claude:wsl:a", backend: "claude", enabled: true, pageLeaving: false, sidebar: null, displays: new Map(),
    reducedMotion, matchMedia: () => ({ matches: context.reducedMotion }),
    document: { hidden: false, activeElement: null, documentElement: { dataset: { inputModality: "pointer" } },
      body: { append: node => nodes.push(node) } },
    Date: class extends Date { static now() { return tick; } }, AbortController,
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
    activeInstanceId: () => context.instance, isClaude: () => context.backend === "claude",
    currentThreadDisplay: () => context.displays.get(context.selectedId) || null,
    sessionInstanceEnabled: () => context.enabled,
    $: selector => selector === "#claude-usage" ? trigger : null, element: makeElement,
    icon: name => makeElement("span", `ui-icon ${name}`),
    closePopup() {}, closeComposerMenus() {},
    notice: (message, error, owner) => notices.push({ message, error, owner }),
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    api(path, payload, id, signal, options) {
      let resolve, reject;
      const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
      requests.push({ path, payload, signal, options, resolve, reject });
      return promise;
    },
  });
  nodeVm.runInContext((sourceSection("function claudeUsageContext(") + (sourceSection("function composerMet", "function tok") + "\n" + sourceSection("function syncCom"))), context);
  context.fitClaudeUsageTip = () => {};
  const usage = (percent = 24) => ({ source: "claude-native-usage", observedAtMs: tick, subscriptionType: "max",
    fiveHour: { usedPercentage: percent, resetsAt: new Date(tick + 2 * 3600000 + 18 * 60000).toISOString() },
    sevenDay: { usedPercentage: 52, resetsAt: (tick + 3 * 86400000 + 6 * 3600000) / 1000 } });
  return { context, trigger, timers, requests, nodes, visibility, notices, animations, usage, advance: milliseconds => { tick += milliseconds; } };
}


test("额度查询失败收敛为静默保留原记录，不弹全局通知、不在弹窗显示报错并尊重服务端退避时长", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  h.context.mountClaudeUsage();
  h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: h.usage() });
  await flush();
  h.trigger.onclick();
  const state = h.context.claudeUsageState;
  const result = { cacheStatus: { error: { kind: "query_failed", message: "目标 CLI 查询超时" }, retryAfterMs: 15000 } };
  h.context.receiveUsageStatus(state, result);
  h.context.renderClaudeUsage();
  assert.equal(h.notices.length, 0, "额度异常不得弹出全局错误通知");
  assert.equal(state.value.fiveHour.usedPercentage, 24);
  assert.equal(state.value.observedAtMs, h.usage().observedAtMs);
  assert.equal(state.retryAfterMs, 15000, "应解析服务端回传的剩余退避时长");
  assert.equal(h.context.claudeUsageRefreshDelay(state), 15000);
  const tipTexts = h.nodes.at(-1).children.map(node => node.textContent || "").join("\n");
  assert.doesNotMatch(tipTexts, /额度信息异常/, "额度弹窗内不得渲染异常提示文案");
  h.context.receiveUsageStatus(state, { cacheStatus: { error: null } });
  assert.equal(state.failure, null);
  assert.equal(state.retryAfterMs, null);
  assert.equal(h.context.claudeUsageRefreshDelay(state), 60000);
});


test("AGY 额度后台异步刷新按 5 秒复查、失败退避期点击不顺延重试且在途点击补读本地明细", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.instance = "antigravity:local";
  c.isClaude = () => false;
  c.isAntigravity = () => true;
  c.session.capabilities.antigravityUsage = true;
  c.thread = { id: "antigravity-session", backend: "antigravity", instanceId: "antigravity:local", model: "gemini-4-neon" };
  c.selectedId = "antigravity-session";
  c.selectedModel = "gemini-4-neon";
  const makeAgyUsage = (used5h, historical = false) => ({
    source: "antigravity-native-usage",
    observedAtMs: c.Date.now(),
    hostLocal: true,
    historical,
    accountEmail: "agy.user@example.com",
    subscriptionType: "Google AI Ultra",
    groups: [
      {
        id: "gemini",
        label: "Gemini",
        observedAtMs: c.Date.now(),
        historical,
        fiveHour: { usedPercentage: used5h, resetsAt: new Date(c.Date.now() + 7200000).toISOString() },
        sevenDay: { usedPercentage: 23, resetsAt: new Date(c.Date.now() + 500000000).toISOString() },
      },
    ],
    fiveHour: { usedPercentage: used5h, resetsAt: new Date(c.Date.now() + 7200000).toISOString() },
    sevenDay: { usedPercentage: 23, resetsAt: new Date(c.Date.now() + 500000000).toISOString() },
  });
  c.mountClaudeUsage();
  c.syncClaudeUsage();
  const initialUsage = makeAgyUsage(87, false);
  h.requests[0].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: false, cacheStatus: { state: "fresh", error: null, retryAfterMs: 60000 },
  });
  await flush();

  // 1) 到期后台轮询在途时点开弹窗：先不重复发并发请求；待在途普通轮询返回 refreshing=true 后立即补发一次 includeLocal 读取。
  h.advance(60005);
  c.syncClaudeUsage();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].payload.includeLocal, undefined);
  h.trigger.onclick();
  assert.equal(h.requests.length, 2, "在途期间不重复发起并发请求");
  h.requests[1].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal(h.requests.length, 3, "弹窗保持打开时应立即补发一次 includeLocal 刷新本地消耗");
  assert.equal(h.requests[2].payload.includeLocal, true);
  assert.equal(h.requests[2].payload.manualRefresh, undefined, "健康态点开不带 manualRefresh");

  // 2) 服务端返回后台超时失败（retryAfterMs=15000）：静默保留原记录、无 Toast、无弹窗报错文案，按 15 秒调度重试。
  h.requests[2].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: { ...initialUsage, historical: true, groups: initialUsage.groups.map(g => ({ ...g, historical: true })) },
    refreshing: false,
    cacheStatus: {
      state: "historical",
      refreshing: false,
      retryAfterMs: 15000,
      error: { kind: "query_failed", message: "AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执" },
    },
  });
  await flush();
  assert.equal(h.notices.length, 0, "AGY 超时不弹出全局报错通知");
  assert.doesNotMatch(h.nodes.at(-1).children.map(n => n.textContent || "").join("\n"), /额度信息异常/);
  assert.equal([...h.timers.values()].at(-1).delay, 15005, "瞬时失败按服务端 15 秒退避调度");

  // 3) 失败后第 3 秒用户重新点开弹窗：携带 manualRefresh，服务端仍命中退避并回传 retryAfterMs=12000，前端不顺延到 60 秒。
  h.advance(3000);
  h.trigger.onclick(); // 关闭
  h.trigger.onclick(); // 重新打开
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].payload.manualRefresh, true, "失败后手动点开应携带 manualRefresh 以便服务端在最小防抖后重试");
  h.requests[3].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: { ...initialUsage, historical: true, groups: initialUsage.groups.map(g => ({ ...g, historical: true })) },
    refreshing: false,
    cacheStatus: {
      state: "historical",
      refreshing: false,
      retryAfterMs: 12000,
      error: { kind: "query_failed", message: "AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执" },
    },
  });
  await flush();
  assert.equal(h.notices.length, 0);
  assert.equal([...h.timers.values()].at(-1).delay, 12005, "退避期内手动点击必须按服务端剩余 12 秒调度，不能顺延回 60 秒");

  // 4) 12 秒后自动重试：弹层打开且尚无任何预测时，服务端返回 refreshing=true -> 前端按 1.5 秒快速复查并拿到最新数据；
  //    已有预测或关闭弹层后，refreshing=true 仍按 5 秒常规复查。
  h.advance(12005);
  c.syncClaudeUsage();
  assert.equal(h.requests.length, 5);
  h.requests[4].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal([...h.timers.values()].at(-1).delay, 1505, "弹层打开且无预测时，后台刷新中应按 1.5 秒快速复查");
  h.advance(1505);
  c.syncClaudeUsage();
  assert.equal(h.requests.length, 6);
  const freshUsage = makeAgyUsage(100, false);
  const forecastNow = c.Date.now();
  freshUsage.groups[0].fiveHour.lastForecast = {
    source: "antigravity-local-journal",
    tokens: 50_000_000,
    costUsd: 120,
    observedAtMs: forecastNow,
  };
  h.requests[5].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: freshUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal([...h.timers.values()].at(-1).delay, 5005, "弹层已有预测展示后，后台刷新中恢复 5 秒常规复查");
  h.advance(5005);
  c.syncClaudeUsage();
  assert.equal(h.requests.length, 7);
  h.requests[6].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: freshUsage, refreshing: false, cacheStatus: { state: "fresh", refreshing: false, error: null, retryAfterMs: 58000 },
  });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "0%", "后台刷新完成后应及时更新到最新百分比");
  assert.equal(c.claudeUsageState.failure, null);
  // 关闭弹层且无预测时，refreshing=true 仍保持 5 秒常规复查。
  c.closeClaudeUsageTip();
  c.claudeUsageState.lastForecasts = null;
  c.claudeUsageState.details = null;
  c.claudeUsageState.refreshing = true;
  assert.equal(c.claudeUsageRefreshDelay(c.claudeUsageState), 5000, "弹层关闭时 refreshing 保持 5 秒常规复查");
});


test("Claude 额度区分缺失、真实 0%、非法和过期窗口，秒数与 ISO 重置时间一致", () => {
  const { context, usage, advance } = claudeUsageHarness();
  assert.equal(context.claudeUsageWindows(null).length, 0);
  let windows = context.claudeUsageWindows(usage(0));
  assert.equal(windows.length, 2);
  assert.equal(windows[0].used, 0);
  assert.equal(windows[0].remaining, 100);
  assert.equal(context.claudeUsageResetText(windows[0].resetAt), "2h 18m");
  assert.equal(context.claudeUsageResetText(windows[1].resetAt), "3d 6h");
  assert.equal(context.claudeUsageResetText(context.Date.now() + (24 + 2) * 3600000), "1d 2h");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 24 * 3600000), "1d");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 3 * 3600000 + 5 * 60000), "3h 5m");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 3 * 3600000), "3h");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 25 * 60000), "25m");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 1000), "1m");
  for (const invalid of [-1, 101, NaN, Infinity, true, "24", null]) {
    const value = usage();
    value.fiveHour.usedPercentage = invalid;
    assert.equal(context.claudeUsageWindows(value).length, 0);
  }
  for (const invalid of ["not-a-date", true, 1]) {
    const value = usage(); value.fiveHour.resetsAt = invalid;
    assert.equal(context.claudeUsageWindows(value).length, 0);
  }
  const value = usage(); value.fiveHour.resetsAt = null;
  assert.equal(context.claudeUsageWindows(value).length, 2);
  assert.equal(context.claudeUsageResetText(null), "时间未知");
  const stale = usage();
  advance(72 * 60 * 60 * 1000 + 1);
  assert.equal(context.claudeUsageWindows(stale).length, 2);
  assert.ok(context.claudeUsageWindows(stale).every(w => w.historical), "超过 72 小时的完整记录只作为历史展示");
  const expired = usage();
  expired.fiveHour.resetsAt = "2026-11-12T08:00:00Z";
  assert.equal(context.claudeUsageWindows(expired).length, 0, "在采集前便已重置的半份快照不能发布");
});


test("Claude 首次无额度时隐藏并主动查询，完整返回才同时显示 5h 和 7d", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true);
  assert.equal(h.trigger.children.length, 0);
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: h.usage() });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /当前按满额显示/);
});


test("额度刷新只回 7d 时冻结双窗口；拿到新一对后原子替换，预测缺金额不渲染占位", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage();c.syncClaudeUsage();
  const initial = h.usage(40), reply = (index,usage) => h.requests[index].resolve({
    ok:true, backend:"claude", instanceId:c.instance, accountScope:"same-account", usage });
  reply(0, initial);await flush();
  const at = initial.observedAtMs;
  h.advance(2.5 * 3600000); c.syncClaudeUsage();
  const partial = h.usage(70);delete partial.fiveHour;partial.sevenDay.usedPercentage=80;
  reply(1,partial);await flush();
  assert.deepEqual(["5h","7d"].map(k=>usageBarPercent(h.trigger,k)),["60%","48%"]);
  assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"],
    "历史记录态底栏 5h 前不得出现“上次记录”或任何描述词");
  assert.equal(c.claudeUsageState.value.observedAtMs,at);
  assert.match(h.trigger.attributes["aria-label"],/上次记录/);
  h.advance(61000); c.syncClaudeUsage();
  const full=h.usage(50);full.sevenDay.usedPercentage=80;
  const end=Date.parse(full.fiveHour.resetsAt);
  full.fiveHour.metrics={source:"claude-wsl-local-journal",observedAtMs:full.observedAtMs,windowStartMs:end-18000000,
    windowEndMs:end,usedTokens:100,usedCostUsd:null};
  reply(2,full);await flush();
  assert.deepEqual(["5h","7d"].map(k=>usageBarPercent(h.trigger,k)),["50%","20%"]);
  assert.doesNotMatch(h.trigger.attributes["aria-label"],/上次记录/);
  h.trigger.onclick();
  const stats=h.nodes.at(-1).children.find(n=>n.tag==="section").children[2].children[0];
  assert.deepEqual(stats.children.map(x=>x.children.at(-1).textContent),["100 Token","200 Token"]);
  assert.ok(stats.children.every(x=>x.children.length===2),"只有图标和数值，无金额占位、空斜杠");
});


test("Claude 打开会话先显示电脑端保留额度，后台刷新时 5 秒复查，新数据到达后恢复一分钟周期", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  const retained = h.usage(40);
  h.advance(2 * 3600000);
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: retained, refreshing: true });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "60%", "打开会话立即显示保留结果，不等待 CLI");
  assert.equal(h.context.claudeUsageState.value.observedAtMs, retained.observedAtMs, "保留结果沿用原采集时间");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 5005), "电脑端后台刷新期间 5 秒后复查");
  h.advance(4000); h.context.syncClaudeUsage();
  assert.equal(h.requests.length, 1, "复查间隔内不重复读取");
  h.advance(1000); h.context.syncClaudeUsage();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: h.usage(30) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "70%", "复查拿到新数据后立即替换");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 60005), "新数据到达后恢复一分钟刷新周期");
  h.advance(5000); h.context.syncClaudeUsage();
  assert.equal(h.requests.length, 2, "未标记刷新时不提前读取");
  h.advance(55000); h.context.syncClaudeUsage();
  h.requests[2].reject(new Error("临时网络失败")); await flush();
  assert.equal(h.context.claudeUsageState.refreshing, false, "请求失败不按刷新在途提前复查");
});


test("Claude 额度按授权和实例隔离，切换后拒绝迟到响应，停用或后台页面不读取", async () => {
  const { context, trigger, requests, timers, usage } = claudeUsageHarness();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  context.syncClaudeUsage();
  for (let index = 0; index < 5; index++) context.syncClaudeUsage();
  assert.equal(requests.length, 1, "输入框反复更新不重复读取");
  assert.equal(requests[0].path, "/api/read/claudeUsage");
  assert.equal(requests[0].payload.instanceId, "claude:wsl:a");
  assert.equal(requests[0].options.resourcePriority, "background");
  context.instance = "claude:wsl:b";
  context.syncClaudeUsage();
  assert.equal(requests[0].signal.aborted, true);
  requests[1].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:b", usage: usage(52) });
  await flush();
  requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", usage: usage(99) });
  await flush();
  assert.equal(context.claudeUsageState.value.fiveHour.usedPercentage, 52);
  assert.equal(trigger.hidden, false);
  assert.equal(timers.size, 1);
  context.session.device.createdAtMs = 2;
  context.syncClaudeUsage();
  assert.equal(trigger.hidden, true, "重新授权不展示上一个账号或占位");
  assert.equal(requests.length, 3);
  context.document.hidden = true;
  context.syncClaudeUsage();
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(timers.size, 0);
  assert.equal(context.claudeUsageState, null);
  context.document.hidden = false;
  context.backend = "codex";
  context.syncClaudeUsage();
  assert.equal(requests.length, 3);
  context.backend = "claude"; context.enabled = false;
  context.syncClaudeUsage();
  assert.equal(requests.length, 3);
});


test("Claude 额度详情仅点击开关，悬停和聚焦不展开，跨重置完整记录留在浮层", async () => {
  const { context, trigger, requests, nodes, usage, advance } = claudeUsageHarness();
  context.mountClaudeUsage();
  context.syncClaudeUsage();
  requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", usage: usage() });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(trigger.attributes["aria-label"], /5h 76%.*7d 48%/);
  assert.doesNotMatch(trigger.attributes["aria-label"], /剩余/);
  assert.equal(trigger.children.length, 2);
  assert.equal(trigger.children[0].children[0].textContent, "5h");
  assert.equal(usageBarPercent(trigger, "5h"), "76%");
  assert.equal(trigger.children[1].children[0].textContent, "7d");
  assert.equal(usageBarPercent(trigger, "7d"), "48%");
  trigger.onpointerenter?.({ pointerType: "touch" });
  assert.equal(nodes.length, 0);
  trigger.onpointerenter?.({ pointerType: "mouse" });
  context.document.documentElement.dataset.inputModality = "keyboard";
  trigger.onfocus?.();
  assert.equal(nodes.length, 0, "悬停和键盘聚焦均不展开额度详情");
  assert.equal(requests.length, 1, "未点击前不读取本地统计");
  trigger.onclick();
  assert.equal(nodes.length, 1);
  assert.equal(trigger.attributes["aria-expanded"], "true");
  assert.equal(nodes[0].children[0].children[0].textContent, "账号信息");
  assert.equal(nodes[0].children[0].children[1].textContent, "Max");
  const first = nodes[0].children[1];
  assert.equal(first.children[0].children[1].textContent, "剩余 76%");
  assert.equal(first.children[1].children[0].style.width, "76%");
  assert.equal(first.children[2].children.length, 1,"没有预测时只保留重置倒计时");
  assert.equal(first.children[2].children.at(-1).textContent, "2h 18m");
  assert.equal(nodes[0].children[2].children[2].children.at(-1).textContent, "3d 6h");
  assert.equal(requests[1].payload.includeLocal, true, "仅打开弹窗时加载本地统计");
  trigger.onpointerleave?.();
  nodes[0].onpointerleave?.();
  trigger.onblur?.();
  assert.equal(context.claudeUsageState.tip.node, nodes[0], "鼠标离开和失焦不关闭已点击展开的弹层");
  trigger.onclick();
  assert.equal(trigger.attributes["aria-expanded"], "false");
  assert.equal(requests[1].signal.aborted, true, "关闭弹窗取消客户端读取");
  assert.equal(nodes[0].isConnected, false);
  trigger.onclick();
  advance(72 * 60 * 60 * 1000 + 1);
  context.renderClaudeUsage();
  assert.equal(trigger.hidden, false);
  assert.equal(context.claudeUsageState.tip.node.children[1].tag, "section", "历史态弹窗不再插入“上次记录”内容行");
  assert.doesNotMatch(context.claudeUsageState.tip.node.textContent, /上次记录/);
});


test("Claude 额度弹层同时显示目标 WSL 与 Harness 当前环境时区", async () => {
  const h = claudeUsageHarness(), value = h.usage();
  value.timeZone = "America/Los_Angeles";
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: value });
  await new Promise(resolve => setImmediate(resolve));
  h.trigger.onclick();
  for (const section of h.nodes[0].children.slice(1, 3)) {
    const reset = section.children[2].children.at(-1);
    assert.match(reset.title, /^(?:\d+天)?(?:\d+小时)?\d+分钟\n/);
    assert.match(reset.title, /America\/Los_Angeles/);
    assert.match(reset.title, /\n/);
    assert.doesNotMatch(reset.title, /(?:WSL|当前环境)：/);
    assert.match(reset.title, /\d{4}-\d{2}-\d{2}/, "hover 必须显示完整年月日");
    assert.match(reset.title, /\d{2}:\d{2}/, "5 小时和 7 天窗口都必须显示具体时分");
    assert.match(reset.attributes["aria-label"], /重置时间：/);
  }
  assert.match(h.nodes[0].children[1].children[2].children.at(-1).title, /^2小时18分钟\n/);

  const invalidHarness = claudeUsageHarness(), invalid = invalidHarness.usage();
  invalid.timeZone = "PST8PDT";
  invalidHarness.context.mountClaudeUsage(); invalidHarness.context.syncClaudeUsage();
  invalidHarness.requests[0].resolve({
    ok: true, backend: "claude", instanceId: invalidHarness.context.instance, usage: invalid
  });
  await new Promise(resolve => setImmediate(resolve));
  invalidHarness.trigger.onclick();
  assert.equal(invalidHarness.nodes[0].children[1].children[2].children.at(-1).title, "目标 WSL 时区未知");

  // WSL 与当前本机环境同区时，hover 自动去重，只显示一行绝对时间
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (localTz && (localTz === "UTC" || localTz.includes("/"))) {
    const sameTzHarness = claudeUsageHarness(), sameTz = sameTzHarness.usage();
    sameTz.timeZone = localTz;
    sameTzHarness.context.mountClaudeUsage(); sameTzHarness.context.syncClaudeUsage();
    sameTzHarness.requests[0].resolve({
      ok: true, backend: "claude", instanceId: sameTzHarness.context.instance, usage: sameTz
    });
    await new Promise(resolve => setImmediate(resolve));
    sameTzHarness.trigger.onclick();
    const lines = sameTzHarness.nodes[0].children[1].children[2].children.at(-1).title.split("\n");
    assert.equal(lines.length, 2, "同区时 hover 不应重复显示两行相同绝对时间");
    assert.match(lines[1], new RegExp(localTz.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  // Claude 满额未开始（0% 且 resetsAt 为 null）与已到重置时间（resetAt <= now）：
  // 去掉“未开始”和“已到重置时间”，行内固定显示 5h / 7d，hover 直接显示 5小时 / 7天，不附解释或过期时间
  const unstartedHarness = claudeUsageHarness(), unstarted = unstartedHarness.usage(0);
  unstarted.fiveHour.resetsAt = null;
  unstarted.sevenDay = { usedPercentage: 0, resetsAt: null };
  unstartedHarness.context.mountClaudeUsage(); unstartedHarness.context.syncClaudeUsage();
  unstartedHarness.requests[0].resolve({
    ok: true, backend: "claude", instanceId: unstartedHarness.context.instance, usage: unstarted
  });
  await new Promise(resolve => setImmediate(resolve));
  unstartedHarness.trigger.onclick();
  const unstarted5h = unstartedHarness.nodes[0].children[1].children[2].children.at(-1);
  const unstarted7d = unstartedHarness.nodes[0].children[2].children[2].children.at(-1);
  assert.equal(unstarted5h.textContent, "5h");
  assert.equal(unstarted5h.title, "5小时");
  assert.equal(unstarted5h.attributes["aria-label"], "重置时间：5小时");
  assert.equal(unstarted7d.textContent, "7d");
  assert.equal(unstarted7d.title, "7天");
  assert.equal(unstarted7d.attributes["aria-label"], "重置时间：7天");

  // 窗口到期重置后同样回显完整窗口时长（5h / 7d，hover 为 5小时 / 7天），不展示“已到重置时间”或过期时间
  h.advance(3 * 3600000);
  h.context.renderClaudeUsage();
  const expired5h = h.nodes[0].children[1].children[2].children.at(-1);
  assert.equal(expired5h.textContent, "5h");
  assert.equal(expired5h.title, "5小时");
  assert.equal(expired5h.attributes["aria-label"], "重置时间：5小时");
  h.advance(4 * 86400000);
  h.context.renderClaudeUsage();
  const expired7d = h.nodes[0].children[2].children[2].children.at(-1);
  assert.equal(expired7d.textContent, "7d");
  assert.equal(expired7d.title, "7天");
  assert.equal(expired7d.attributes["aria-label"], "重置时间：7天");

  // 异常场景（已消耗但上游缺失 resetsAt）：兜底“时间未知”，hover 留空
  const missingHarness = claudeUsageHarness(), missing = missingHarness.usage(30);
  missing.fiveHour.resetsAt = null;
  missingHarness.context.mountClaudeUsage(); missingHarness.context.syncClaudeUsage();
  missingHarness.requests[0].resolve({
    ok: true, backend: "claude", instanceId: missingHarness.context.instance, usage: missing
  });
  await new Promise(resolve => setImmediate(resolve));
  missingHarness.trigger.onclick();
  const missing5h = missingHarness.nodes[0].children[1].children[2].children.at(-1);
  assert.equal(missing5h.textContent, "时间未知");
  assert.equal(missing5h.title, "");
  assert.equal(missing5h.attributes["aria-label"], undefined);
});


test("Claude 本地详情独立加载，不替换原生百分比，并按窗口校验金额和预估总额度", async () => {
  const { context, trigger, requests, nodes, usage, advance } = claudeUsageHarness();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  context.mountClaudeUsage(); context.syncClaudeUsage();
  requests[0].resolve({ ok: true, backend: "claude", instanceId: context.instance, usage: usage() });
  await flush();
  assert.equal(requests.length, 1, "默认入口不扫描日志");
  trigger.onclick();
  const response = usage(99), reset = Date.parse(response.fiveHour.resetsAt);
  response.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: context.Date.now(),
    windowStartMs: reset - 18000000, windowEndMs: reset,
    // 兼容旧后台仍返回时间预测的情况：页面必须忽略它，按原生 24% 反推总额度。
    usedCostUsd: 12.84, usedTokens: 684200, forecastCostUsd: 18.60, forecastTokens: 991100 };
  requests[1].resolve({ ok: true, backend: "claude", instanceId: context.instance, usage: response });
  await flush();
  assert.equal(context.claudeUsageState.value.fiveHour.usedPercentage, 24);
  const metric = nodes[0].children[1].children[2].children[0].children;
  assert.equal(metric[0].children[1].textContent, "$12.84");
  assert.equal(metric[0].children[3].textContent, "684.2k");
  assert.equal(metric[1].children[1].textContent, "$53.50");
  assert.equal(metric[1].children[3].textContent, "2.9M");
  assert.match(metric[1].title, /预估总额度/);
  assert.match(metric[1].attributes["aria-label"], /预估总额度/);
  const windows = context.claudeUsageWindows(context.claudeUsageState.value);
  assert.equal(context.claudeUsageMetrics(windows[0]).usedTokens, 684200);
  context.claudeUsageState.details.value.fiveHour.windowEndMs++;
  assert.equal(context.claudeUsageMetrics(windows[0]), null, "不能复用上一额度窗口的数字");
  context.claudeUsageState.details.value.fiveHour.windowEndMs--;
  advance(72 * 60 * 60 * 1000 + 1);
  assert.equal(context.claudeUsageMetrics(windows[0]).usedTokens,684200,"同一历史窗口恢复原始统计");
  for (const invalid of [null, undefined, NaN, Infinity, -1, true, "100", 1e20])
    assert.equal(context.claudeUsageCompact(invalid), "—");
  assert.equal(context.claudeUsageCompact(0, true), "$0.00");
  assert.equal(context.claudeUsageCompact(7900000), "7.9M");
  assert.equal(context.claudeUsageCompact(1240000000), "1.2B");
  assert.equal(context.claudeUsageResetText(context.Date.now() + 25 * 60000), "25m");
});


test("Claude 预估总额度按未取整的原生已用比例反推，零值和缺失比例保持未知", () => {
  const { context, usage } = claudeUsageHarness();
  const estimate = context.claudeUsageEstimatedTotal, format = context.claudeUsageCompact;
  assert.equal(format(estimate(28.34, 12), true), "$236.17");
  assert.equal(format(estimate(42530000, 12)), "354.4M");
  const [window] = context.claudeUsageWindows(usage(12.4));
  assert.equal(window.used, 12);
  assert.equal(window.usedPercentage, 12.4);
  assert.equal(format(estimate(28.34, window.usedPercentage), true), "$228.55");
  assert.equal(format(estimate(42530000, window.usedPercentage)), "343M");
  assert.equal(estimate(28.34, 100), 28.34);
  assert.equal(estimate(0, 12), 0);
  for (const percent of [0, null, undefined, -1, 101, NaN, Infinity, true, "12"])
    assert.equal(estimate(28.34, percent), null);
  for (const used of [null, undefined, -1, NaN, Infinity, true, "28.34"])
    assert.equal(estimate(used, 12), null);
  assert.equal(estimate(Number.MAX_SAFE_INTEGER, .01), null);
});


test("Claude 详情关闭、实例和授权切换时忽略迟到结果，失败只影响本地数字", async () => {
  const { context, trigger, requests, usage } = claudeUsageHarness();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  context.mountClaudeUsage(); context.syncClaudeUsage();
  requests[0].resolve({ ok: true, backend: "claude", instanceId: context.instance, usage: usage() });
  await flush();
  trigger.onclick(); trigger.onclick();
  requests[1].resolve({ ok: true, backend: "claude", instanceId: context.instance, usage: usage() });
  await flush();
  assert.equal(context.claudeUsageState.details, null, "已关闭的弹窗不接受迟到数字");
  assert.equal(trigger.hidden, false);
  trigger.onclick();
  requests[2].resolve({ ok: false });
  await flush();
  assert.equal(context.claudeUsageState.value.fiveHour.usedPercentage, 24);
  assert.equal(context.claudeUsageState.details, null);
  trigger.onclick(); trigger.onclick();
  assert.equal(requests.length, 3, "详情失败同样缓存一分钟，反复点击不重复扫描");
  context.instance = "claude:wsl:other";
  context.syncClaudeUsage();
  assert.equal(context.claudeUsageState.details, null);
  assert.equal(trigger.hidden, true, "新实例没有完整记录时先隐藏");
  assert.equal(context.claudeUsageState.value, null);
});


function claudeUsageWithMetrics(h, value = h.usage(), tokens = 684200) {
  return { ...value, ...Object.fromEntries(["fiveHour", "sevenDay"].map(key => {
    const window = value[key], end = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt)
      : window.resetsAt * (window.resetsAt < 1e12 ? 1000 : 1);
    return [key, { ...window, metrics: { source: "claude-wsl-local-journal", observedAtMs: h.context.Date.now(),
      windowStartMs: end - (key === "fiveHour" ? 18000000 : 604800000), windowEndMs: end,
      usedCostUsd: 12.84, usedTokens: tokens } }];
  })) };
}


test("Claude 额度弹窗首帧显示普通读取携带的缓存详情，新鲜数据不额外扫描", async () => {
  const h = claudeUsageHarness();
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: claudeUsageWithMetrics(h) });
  await new Promise(resolve => setImmediate(resolve));
  h.trigger.onclick();
  const metric = h.nodes[0].children[1].children[2].children[0].children[0].children;
  assert.equal(metric[1].textContent, "$12.84", "打开时即显示缓存金额，无需等待详情响应");
  assert.equal(metric[3].textContent, "684.2k");
  const forecast = h.nodes[0].children[1].children[2].children[0].children[1].children;
  assert.equal(forecast[1].textContent, "$53.50", "预测也直接使用缓存数字与原生比例计算");
  assert.equal(forecast[3].textContent, "2.9M");
  assert.equal(h.requests.length, 1, "普通读取已携带新鲜详情时不再发起本地扫描");
});


test("Claude 底部按原生剩余比例取整，零和满额仍显示真实值，预测继续采用原生已用比例", async () => {
  for (const [used, remaining] of [[0, 100], [100, 0], [24.5, 76], [99.9, 0], [12.4, 88]]) {
    const h = claudeUsageHarness();
    h.context.syncClaudeUsage();
    h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: h.usage(used) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.trigger.hidden, false);
    // 现行底栏只保留 5h / 7d，不恢复“剩余”前缀或分隔符。
    assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"]);
    assert.equal(usageBarPercent(h.trigger, "5h"), `${remaining}%`);
    assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
    assert.equal(h.context.claudeUsageWindows(h.context.claudeUsageState.value)[0].usedPercentage, used);
  }
});


test("Claude 切换实例会话在详情未到时直接渲染各自缓存，不经过隐藏和占位也不提前扫描", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage(); c.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  c.selectedId = "claude-b"; c.thread = { id: c.selectedId }; c.instance = "claude:wsl:b";
  c.syncClaudeUsage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: c.instance,
    usage: claudeUsageWithMetrics(h, h.usage(52), 900000) });
  await flush();
  for (const [id, instanceId, remaining, tokens] of [
    ["claude-a", "claude:wsl:a", "76%", "684.2k"], ["claude-b", "claude:wsl:b", "48%", "900k"],
  ]) {
    c.selectedId = id; c.thread = null;
    c.displays.set(id, { id, backend: "claude", instanceId });
    h.visibility.length = 0;
    c.syncClaudeUsage();
    assert.equal(h.trigger.hidden, false);
    assert.equal(h.visibility.includes(true), false, "目标有缓存时不能先隐藏控件");
    assert.equal(usageBarPercent(h.trigger, "5h"), remaining);
    h.trigger.onclick();
    const content = h.nodes.at(-1);
    assert.equal(content.children[0].children[0].textContent, "账号信息");
    assert.equal(content.children[1].children[2].children[0].children[0].children[3].textContent, tokens);
    assert.doesNotMatch(content.children[1].children[2].children[0].children[1].attributes["aria-label"], /—/);
    assert.equal(h.requests.length, 2, "会话详情未就绪时只展示目标缓存，不启动额度或日志读取");
    h.trigger.onclick();
  }
  c.displays.clear();
  c.sidebar = { projects: [{ threads: [{ id: "claude-a", backend: "claude", instanceId: "claude:wsl:a" }] }] };
  c.selectedId = "claude-a"; c.backend = "codex"; c.instance = "codex:local";
  h.visibility.length = 0; c.syncClaudeUsage();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%", "侧栏已确认的目标身份也可恢复缓存");
  assert.equal(h.visibility.includes(true), false);
  c.selectedId = "claude-no-identity"; c.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "没有明确实例身份时不能借用上一会话或默认实例缓存");
});


test("Claude 缓存展示在连接暂停时保留，旧请求取消后迟到不能覆盖重连结果", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.syncClaudeUsage();
  const cached = claudeUsageWithMetrics(h);
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: cached }); await flush();
  h.advance(61000); c.syncClaudeUsage();
  c.connected = false; h.visibility.length = 0; c.syncClaudeUsage();
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.visibility.includes(true), false);
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  c.connected = true; c.syncClaudeUsage();
  assert.equal(h.requests.length, 3, "恢复连接后只补一次后台读取");
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: h.usage(99) }); await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%", "已取消的旧请求不能改写缓存");
  h.requests[2].resolve({ ok: true, backend: "claude", instanceId: c.instance,
    usage: { ...cached, observedAtMs: c.Date.now(), fiveHour: { ...cached.fiveHour, usedPercentage: 30 } } }); await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "70%");
});


test("Claude 空额度响应保留历史数据和原采集时间，重置后不冒充当前余额", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage(); c.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: claudeUsageWithMetrics(h) }); await flush();
  const observed = c.claudeUsageState.value.observedAtMs;
  h.advance(61000); c.syncClaudeUsage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: null }); await flush();
  assert.equal(h.trigger.hidden, false);
  assert.equal(c.claudeUsageState.value.observedAtMs, observed);
  h.trigger.onclick();
  assert.equal(h.nodes.at(-1).children.find(n=>n.tag==="section").children[2].children[0].children[0].children[3].textContent, "684.2k");
  h.advance(72 * 60 * 60 * 1000 + 1); c.renderClaudeUsage();
  assert.equal(h.trigger.hidden,false);
  assert.equal(c.claudeUsageState.tip.node.children[1].tag, "section", "历史态弹窗不渲染“上次记录”文案行");
  assert.doesNotMatch(c.claudeUsageState.tip.node.textContent, /上次记录/);
});


test("Claude 使用和预测单项先保留缓存，部分新数据不抹除金额", async () => {
  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  const initial = claudeUsageWithMetrics(h), oldAt = c.Date.now();
  c.mountClaudeUsage(); c.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: initial }); await flush();
  h.advance(61000); c.syncClaudeUsage();
  const partial = claudeUsageWithMetrics(h, { ...initial, observedAtMs: c.Date.now() }, 700000);
  partial.fiveHour.metrics.usedCostUsd = null;
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: partial }); await flush();
  h.trigger.onclick();
  const stats = h.nodes.at(-1).children[1].children[2].children[0].children;
  assert.equal(stats[0].children[1].textContent, "$12.84");
  assert.equal(stats[0].children[3].textContent, "700k");
  assert.equal(stats[1].children[1].textContent, "$53.50");
  assert.equal(stats[1].children[3].textContent, "2.9M");
  assert.equal(c.claudeUsageState.details.value.fiveHour.costObservedAtMs, oldAt);
  assert.equal(c.claudeUsageState.details.value.fiveHour.tokensObservedAtMs, c.Date.now());
  h.advance(120001);
  const window = c.claudeUsageWindows(c.claudeUsageState.value)[0], metrics = c.claudeUsageMetrics(window);
  assert.equal(metrics.usedCostUsd, 12.84, "72 小时缓存内保留旧金额");
  assert.equal(metrics.usedTokens, 700000);
});


test("Claude 刷新在途时跨过重置时间保留完整历史，不恢复假满额", async () => {
  const h = claudeUsageHarness(), c = h.context;
  c.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: c.instance, usage: claudeUsageWithMetrics(h) });
  await new Promise(resolve => setImmediate(resolve));
  h.advance(150000); c.syncClaudeUsage();
  assert.equal(c.claudeUsageState.pending, true);
  const resetDelay = 2 * 60 * 60 * 1000 + 18 * 60 * 1000 - 150000 + 5;
  assert.ok([...h.timers.values()].some(timer => timer.delay === resetDelay),
    "后台刷新期间仍须保留窗口重置计时");
  h.advance(72 * 60 * 60 * 1000 - 150000 + 1);
  c.renderClaudeUsage();
  assert.equal(h.trigger.hidden, false);
  assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"],
    "跨重置进入历史态后底栏仍只显示 5h 和 7d，不添加前缀描述词");
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.match(h.trigger.attributes["aria-label"], /上次记录/);
  assert.equal(h.requests.length, 2, "失效检查不能在旧请求等待时另起并发查询");
});


test("Claude 订阅等级按效果图紧随标题，缺失和非法值不渲染任何占位或额外说明", async () => {
  for (const [type, label] of [["max", "Max"], ["pro", "Pro"], ["team", "Team"], ["enterprise", "Enterprise"],
    ["max_5x", "Max_5x"], [null, null], [undefined, null], ["", null], ["<b>max</b>", null], ["x".repeat(65), null]]) {
    const h = claudeUsageHarness(), value = h.usage();
    if (type === undefined) delete value.subscriptionType;
    else value.subscriptionType = type;
    h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
    h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: value });
    await new Promise(resolve => setImmediate(resolve));
    h.trigger.onclick();
    const header = h.nodes[0].children[0];
    assert.equal(header.children[0].textContent, "账号信息");
    assert.equal(header.children.length, label ? 2 : 1);
    if (label) {
      assert.ok(header.children[1].className.includes("claude-usage-subscription"));
      assert.ok(header.children[1].className.includes("ui-badge"));
      assert.equal(header.children[1].textContent, label);
      assert.equal(header.children[1].attributes["aria-label"], `订阅等级：${label}`);
    }
    assert.equal(h.nodes[0].children.length, 3, "只保留标题及两个额度窗口，缺少等级时不添加提示块");
    assert.equal(h.nodes[0].children[1].children[0].children[1].textContent, "剩余 76%");
  }
});


test("Claude 额度弹窗顶部显示当前实例的登录邮箱", async () => {
  const h = claudeUsageHarness(), value = h.usage();
  value.accountEmail = "sarahconnor@meiguoup.com";
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: value });
  await new Promise(resolve => setImmediate(resolve));
  h.trigger.onclick();
  const header = h.nodes[0].children[0];
  assert.equal(header.children[0].className, "claude-usage-title-text");
  assert.equal(header.children[1].className, "claude-usage-account-toggle");
  assert.ok(header.children[2].className.includes("claude-usage-subscription"));
  assert.ok(header.children[2].className.includes("ui-badge"));
  assert.equal(header.children[0].textContent, "sar***@meiguoup.com");
  assert.equal(header.children[0].title, "sar***@meiguoup.com");
  assert.match(h.trigger.attributes["aria-label"], /登录账号 sar\*\*\*@meiguoup\.com/);
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /sarahconnor/);
  assert.equal(h.context.claudeUsageMaskAccount("ab@example.com"), "ab***@example.com");
  const reveal = header.children[1];
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(".claude-usage-title-text", "flex", "0 1 auto", { media: null }));
  assert.ok(sheet.hasDeclaration(".claude-usage-subscription", "margin-left", "auto", { media: null }));
  assert.equal(reveal.className, "claude-usage-account-toggle");
  assert.equal(reveal.children[0].className, "ui-icon eye");
  assert.equal(reveal.attributes["aria-label"], "显示完整邮箱");
  assert.equal(reveal.attributes["aria-pressed"], "false");
  reveal.onclick();
  assert.equal(header.children[0].textContent, "sarahconnor@meiguoup.com");
  assert.equal(header.children[0].title, "sarahconnor@meiguoup.com");
  assert.equal(reveal.children[0].className, "ui-icon eyeOff");
  assert.equal(reveal.attributes["aria-label"], "隐藏完整邮箱");
  assert.equal(reveal.attributes["aria-pressed"], "true");
  reveal.onclick();
  assert.equal(header.children[0].textContent, "sar***@meiguoup.com");
  h.trigger.onclick(); h.trigger.onclick();
  assert.equal(h.nodes.at(-1).children[0].children[0].textContent, "sar***@meiguoup.com",
    "关闭再打开必须恢复默认脱敏");

  const invalidHarness = claudeUsageHarness(), invalid = invalidHarness.usage();
  invalid.accountEmail = "<b>invalid</b>";
  invalidHarness.context.mountClaudeUsage(); invalidHarness.context.syncClaudeUsage();
  invalidHarness.requests[0].resolve({ ok: true, backend: "claude", instanceId: invalidHarness.context.instance, usage: invalid });
  await new Promise(resolve => setImmediate(resolve));
  invalidHarness.trigger.onclick();
  assert.equal(invalidHarness.nodes.at(-1).children[0].children[0].textContent, "账号信息",
    "异常邮箱不能直接进入标题");
  assert.equal(invalidHarness.nodes.at(-1).children[0].children.some(child => child.className === "claude-usage-account-toggle"), false);
});


test("Claude 等级随实例缓存恢复并跟随新响应更新，未返回时不沿用旧等级", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  const respond = (index, type) => h.requests[index].resolve({ ok: true, backend: "claude", instanceId: h.context.instance,
    usage: { ...claudeUsageWithMetrics(h), subscriptionType: type } });
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage(); respond(0, "max"); await flush();
  h.context.resetClaudeUsage(); h.context.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.nodes.at(-1).children[0].children[1].textContent, "Max");
  assert.equal(h.requests.length, 1, "等级随真实额度快照缓存，不另启查询");
  h.advance(61000); h.context.syncClaudeUsage(); respond(1, "pro"); await flush();
  assert.equal(h.nodes.at(-1).children[0].children[1].textContent, "Pro");
  h.advance(61000); h.context.syncClaudeUsage(); respond(2, null); await flush();
  assert.equal(h.nodes.at(-1).children[0].children.length, 1, "新结果没有等级就隐藏，不能继续显示旧 Max/Pro");
  assert.equal(h.trigger.hidden, false, "等级缺失不影响有效额度");
  h.context.instance = "claude:wsl:another"; h.context.syncClaudeUsage();
  assert.equal(h.context.claudeUsageState.value, null, "另一实例不能显示旧等级缓存");
});


test("Claude 额度缓存跨同实例会话、前后台和实例往返复用，重新授权立即隔离", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.context.resetClaudeUsage();
  h.context.selectedId = "another-claude-session"; h.context.thread.id = h.context.selectedId;
  h.context.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.context.claudeUsageState.value.fiveHour.usedPercentage, 24);
  assert.equal(h.requests.length, 1, "切换同实例会话不丢失账号缓存");
  h.context.document.hidden = true; h.context.syncClaudeUsage();
  assert.equal(h.context.claudeUsageState, null);
  h.context.document.hidden = false; h.context.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.context.claudeUsageMetrics(h.context.claudeUsageWindows(h.context.claudeUsageState.value)[0]).usedTokens, 684200);
  assert.equal(h.requests.length, 1, "回到前台先使用缓存，不重复请求");
  h.context.instance = "claude:wsl:b"; h.context.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "另一实例无历史记录时没有额度占位");
  h.context.instance = "claude:wsl:a"; h.context.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.context.claudeUsageState.details.value.fiveHour.usedTokens, 684200);
  assert.equal(h.requests.length, 2, "切回实例立即恢复已缓存详情");
  h.context.session.device.createdAtMs = 2; h.context.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "重新授权不能恢复旧账号缓存");
  assert.equal(h.context.claudeUsageState.details, null, "重新授权不能恢复上一授权的数字");
});


test("Claude 额度刷新期间与失败后保留有效缓存，并按原采集时间失效和退避", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.advance(61000); h.trigger.onclick();
  assert.equal(h.requests.length, 2, "缓存到期后后台刷新原生额度");
  assert.equal(h.nodes[0].children[1].children[2].children[0].children[0].children[3].textContent, "684.2k");
  h.requests[1].reject(new Error("临时网络失败")); await flush();
  assert.equal(h.trigger.hidden, false, "网络失败不能清空仍有效的百分比");
  assert.equal(h.context.claudeUsageState.details.value.fiveHour.usedTokens, 684200);
  assert.equal(h.requests.length, 3, "未过重置时间的活跃窗口允许继续刷新本地消耗统计");
  assert.equal(h.requests[2].payload.includeLocal, true);
  h.requests[2].reject(new Error("本地统计临时失败")); await flush();
  assert.equal(h.context.claudeUsageState.details.value.fiveHour.usedTokens, 684200, "详情失败不覆盖有效数字");
  h.trigger.onclick(); h.trigger.onclick();
  assert.equal(h.requests.length, 4, "失败后手动展开允许透传 manualRefresh 触发服务端 5 秒防抖重试");
  assert.equal(h.requests[3].payload.manualRefresh, true);
  h.requests[3].reject(new Error("仍处于退避")); await flush();
  h.advance(89000);
  h.context.claudeUsageState.checkedAt = h.context.Date.now();
  h.context.scheduleClaudeUsageUpdate();
  assert.ok([...h.timers.values()].some(timer => timer.delay === 60005),
    "失败后仍按一分钟刷新周期重试");
  h.advance(72 * 60 * 60 * 1000 - 150000 + 1);
  h.context.renderClaudeUsage();
  assert.equal(h.trigger.hidden, false);
  assert.match(h.trigger.attributes["aria-label"],/上次记录/);
  h.context.resetClaudeUsage(); h.context.syncClaudeUsage();
  assert.ok(h.context.claudeUsageDisplayWindows(h.context.claudeUsageState).every(w=>w.historical), "重入仍是历史值");
});


test("Claude 额度窗口重置、权限拒绝和清理授权均不会复用旧详情", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.advance(61000); h.context.syncClaudeUsage();
  const next = h.usage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: next }); await flush();
  assert.equal(h.context.claudeUsageState.details, null, "新窗口不能显示旧窗口金额或 Token");
  h.trigger.onclick();
  h.requests[2].reject(Object.assign(new Error("已无读取权限"), { code: 403 })); await flush();
  assert.equal(h.trigger.hidden, true, "权限失效不能继续展示缓存");
  h.context.resetClaudeUsage({ clearCache: true }); h.context.syncClaudeUsage();
  assert.equal(h.context.claudeUsageState.value, null);
});


test("Claude 额度迟到的较旧详情不回退新数字，部分缓存不阻止补齐缺失窗口", async () => {
  const h = claudeUsageHarness(), flush = () => new Promise(resolve => setImmediate(resolve));
  const cached = claudeUsageWithMetrics(h), earlier = cached.fiveHour.metrics.observedAtMs;
  delete cached.sevenDay.metrics;
  h.context.mountClaudeUsage(); h.context.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: cached }); await flush();
  h.trigger.onclick();
  assert.equal(h.nodes[0].children[1].children[2].children[0].children[0].children[3].textContent, "684.2k");
  assert.equal(h.requests.length, 2, "部分缓存先展示，未缓存窗口仍可补读");
  h.advance(1000);
  const newer = claudeUsageWithMetrics(h, cached, 700000);
  h.context.rememberClaudeUsageDetails(h.context.claudeUsageState, newer, h.context.claudeUsageWindows(h.context.claudeUsageState.value));
  const delayed = claudeUsageWithMetrics(h, cached, 600000);
  delayed.fiveHour.metrics.observedAtMs = earlier;
  delayed.sevenDay.metrics.observedAtMs = earlier;
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.context.instance, usage: delayed }); await flush();
  assert.equal(h.context.claudeUsageState.details.value.fiveHour.usedTokens, 700000);
});


test("额度弹层重置时间常驻右对齐，预测严格只有空态和完整两态，重置后先沿用上一周期预估", async () => {
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".claude-usage-metrics", "display", "flex", { media: null })
      && sheet.hasDeclaration(".claude-usage-metrics", "justify-content", "space-between", { media: null }),
    "底部行使用 flex 两端布局，避免单元素时被网格放到第一列",
  );
  assert.ok(
    sheet.hasDeclaration(".claude-usage-reset", "margin", "0 0 0 auto", { media: null }),
    "重置时间始终通过自动左边距固定在右侧，无预测数据时也不左移",
  );

  const h = claudeUsageHarness(), c = h.context, flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage(); c.syncClaudeUsage();
  // 1) 首次 0% 且本地扫描返回 0/0：无历史预估时保持纯空态，不出现仅已消耗无预测的中间态。
  const zeroInitial = h.usage(0);
  const zeroEnd5 = Date.parse(zeroInitial.fiveHour.resetsAt);
  const zeroEnd7 = zeroInitial.sevenDay.resetsAt * 1000;
  zeroInitial.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: c.Date.now(),
    windowStartMs: zeroEnd5 - 18000000, windowEndMs: zeroEnd5, usedCostUsd: 0, usedTokens: 0 };
  zeroInitial.sevenDay.metrics = { source: "claude-wsl-local-journal", observedAtMs: c.Date.now(),
    windowStartMs: zeroEnd7 - 604800000, windowEndMs: zeroEnd7, usedCostUsd: 0, usedTokens: 0 };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: zeroInitial });
  await flush();
  h.trigger.onclick();
  assert.equal(h.nodes[0].children[1].children[2].children.length, 1,
    "无历史预估且当前 0% 时不渲染半截已消耗，只保留右侧重置时间");
  assert.equal(h.nodes[0].children[1].children[2].children[0].className, "claude-usage-reset");

  // 2) 首次产生真实正消耗与比例：进入完整有数据态（已消耗 + 预估总额度成对展示）。
  h.advance(61000); c.syncClaudeUsage();
  const cycle1 = claudeUsageWithMetrics(h, h.usage(24), 684200);
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: cycle1 });
  await flush();
  const section5h = h.nodes[0].children[1];
  const stats = section5h.children[2].children[0];
  assert.equal(stats.children.length, 2);
  assert.equal(stats.children[0].children[1].textContent, "$12.84");
  assert.equal(stats.children[0].children[3].textContent, "684.2k");
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");

  // 3) 窗口重置时间刷新到新周期（0%、尚无新周期本地明细）：不清空为空态，先按 $0.00/0 + 上一周期预估总额度展示。
  h.advance(3 * 3600000); c.syncClaudeUsage();
  const cycle2 = h.usage(0);
  const cycle2Req = h.requests.at(-1);
  cycle2Req.resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: cycle2 });
  await flush();
  assert.equal(c.claudeUsageState.details, null, "新窗口的实耗明细保持独立清空");
  assert.equal(section5h.children[2].children.length, 2, "重置后保留完整统计与右侧重置时间");
  assert.equal(stats.children[0].children[1].textContent, "$0.00");
  assert.equal(stats.children[0].children[3].textContent, "0");
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");
  assert.match(stats.children[1].title, /沿用上一周期预估/);

  // 4) 新周期本地扫描返回 0 消耗，不得覆盖上一周期预估。
  const cycle2End = Date.parse(cycle2.fiveHour.resetsAt);
  const cycle2Zero = { ...cycle2, fiveHour: { ...cycle2.fiveHour, metrics: {
    source: "claude-wsl-local-journal", observedAtMs: c.Date.now(),
    windowStartMs: cycle2End - 18000000, windowEndMs: cycle2End, usedCostUsd: 0, usedTokens: 0
  } } };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: cycle2Zero });
  await flush();
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");

  // 5) 新周期出现有效比例与真实消耗后，自动重新计算并更新为新周期预估。
  h.advance(61000); c.syncClaudeUsage();
  const cycle2Active = claudeUsageWithMetrics(h, { ...cycle2, observedAtMs: c.Date.now(),
    fiveHour: { usedPercentage: 10, resetsAt: cycle2.fiveHour.resetsAt } }, 310000);
  cycle2Active.fiveHour.metrics.usedCostUsd = 5.8;
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: cycle2Active });
  await flush();
  assert.equal(stats.children[0].children[1].textContent, "$5.80");
  assert.equal(stats.children[0].children[3].textContent, "310k");
  assert.equal(stats.children[1].children[1].textContent, "$58.00");
  assert.equal(stats.children[1].children[3].textContent, "3.1M");

  // 6) 订阅等级变化（max -> pro）时清除旧等级预估，不能把 Max 额度沿用到 Pro。
  h.advance(61000); c.syncClaudeUsage();
  const downgraded = { ...h.usage(0), subscriptionType: "pro" };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: downgraded });
  await flush();
  assert.equal(c.claudeUsageState.lastForecasts, null);
  assert.equal(h.nodes[0].children[1].children[2].children.length, 1, "换等级且新周期无数据时回到空态");
});


test("额度预测数值更新时原地复用编辑器底部滚动动效，关闭与减少动态效果正确处理", async () => {
  const inSubtree = (node, root) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === root) return true;
    return false;
  };
  const h = claudeUsageHarness({ animate: true }), c = h.context;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage(); c.syncClaudeUsage();
  const initial = claudeUsageWithMetrics(h, h.usage(24), 684200);
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-roll", usage: initial });
  await flush();
  h.trigger.onclick();
  assert.equal(h.animations.length, 0, "首次打开展示缓存数字不触发滚动动画");
  const tipNode = h.nodes[0];
  const section5h = tipNode.children[1];
  const consumedCostNode = section5h.children[2].children[0].children[0].children[1];
  const forecastCostNode = section5h.children[2].children[0].children[1].children[1];
  const forecastTokenNode = section5h.children[2].children[0].children[1].children[3];
  assert.equal(forecastCostNode.textContent, "$53.50");
  assert.equal(forecastTokenNode.textContent, "2.9M");

  // 同周期数值增加：弹层原地更新节点并向上逐位滚动；底栏 5h 剩余由 76% 降至 70% 同步向下滚动。
  h.advance(61000); c.syncClaudeUsage();
  const grew = claudeUsageWithMetrics(h, { ...initial, observedAtMs: c.Date.now(),
    fiveHour: { ...initial.fiveHour, usedPercentage: 30 } }, 930000);
  grew.fiveHour.metrics.usedCostUsd = 17.4;
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-roll", usage: grew });
  await flush();
  assert.equal(tipNode.children[1], section5h, "常规数值刷新必须原地复用 section 节点，不卸载重建");
  assert.equal(section5h.children[2].children[0].children[0].children[1], consumedCostNode);
  assert.equal(section5h.children[2].children[0].children[1].children[1], forecastCostNode);
  assert.equal(section5h.children[2].children[0].children[1].children[3], forecastTokenNode);
  assert.equal(consumedCostNode.textContent, "$17.40");
  assert.equal(forecastCostNode.textContent, "$58.00");
  assert.equal(forecastTokenNode.textContent, "3.1M");
  const upTracks = h.animations.filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, tipNode));
  assert.ok(upTracks.length > 0, "金额和 Token 同单位增长应触发逐位滚动轨道动画");
  assert.ok(upTracks.every(a => a.frames[0].transform === "translateY(0em)"), "增大时向上滚动");

  // 预测数值下降：触发反向向下滚动。
  const beforeDown = h.animations.length;
  h.advance(61000); c.syncClaudeUsage();
  const shrank = claudeUsageWithMetrics(h, { ...initial, observedAtMs: c.Date.now(),
    fiveHour: { ...initial.fiveHour, usedPercentage: 35 } }, 980000);
  shrank.fiveHour.metrics.usedCostUsd = 18.2;
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-roll", usage: shrank });
  await flush();
  assert.equal(forecastCostNode.textContent, "$52.00");
  assert.equal(forecastTokenNode.textContent, "2.8M");
  const downTracks = h.animations.slice(beforeDown).filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, tipNode));
  assert.ok(downTracks.some(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
    "预测下降时应向下反向滚动");

  // 关闭弹层时仅取消并释放弹层内进行中的滚动动画，不误中断底栏额度动画。
  const tipAnims = h.animations.filter(a => inSubtree(a.target, tipNode));
  const barAnims = h.animations.slice(beforeDown).filter(a => inSubtree(a.target, h.trigger));
  assert.ok(barAnims.length > 0, "底栏剩余百分比下降也应启动滚动动画");
  h.trigger.onclick();
  assert.ok(tipAnims.every(a => a.cancelled), "关闭弹层应释放弹层内所有未完成的数字动画");
  assert.ok(barAnims.every(a => !a.cancelled), "关闭弹层不应取消仍在显示的底栏额度滚动动画");

  // 减少动态效果时直接更新文本，不启动动画。
  const reduced = claudeUsageHarness({ animate: true, reducedMotion: true });
  reduced.context.mountClaudeUsage(); reduced.context.syncClaudeUsage();
  const rInit = claudeUsageWithMetrics(reduced, reduced.usage(24), 684200);
  reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.context.instance, usage: rInit });
  await flush();
  reduced.trigger.onclick();
  reduced.advance(61000); reduced.context.syncClaudeUsage();
  const rNext = claudeUsageWithMetrics(reduced, { ...rInit, observedAtMs: reduced.context.Date.now(),
    fiveHour: { ...rInit.fiveHour, usedPercentage: 30 } }, 900000);
  rNext.fiveHour.metrics.usedCostUsd = 18;
  reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.context.instance, usage: rNext });
  await flush();
  assert.equal(reduced.animations.length, 0);
  assert.equal(reduced.nodes[0].children[1].children[2].children[0].children[1].children[1].textContent, "$60.00");
});


test("编辑底部额度变化时原地复用逐位数字滚动动效，切换实例/账号/模型分组不误滚且尊重减少动效", async () => {
  const inSubtree = (node, root) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === root) return true;
    return false;
  };
  const h = claudeUsageHarness({ animate: true }), c = h.context;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  c.mountClaudeUsage(); c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: h.usage(24) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.equal(h.animations.length, 0, "首次显示底栏额度不触发滚动动画");
  const row5h = h.trigger.children[0], row7d = h.trigger.children[1];
  const percent5h = row5h.children[1], number5h = percent5h.children[0];

  // 同实例剩余额度下降（76% -> 70%）：原地复用节点并向下滚动，未变化的 7d 不动画。
  h.advance(61000); c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: h.usage(30) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "70%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.equal(h.trigger.children[0], row5h, "常规数值更新必须原地复用窗口节点避免动画轨道闪断");
  assert.equal(h.trigger.children[1], row7d);
  assert.equal(row5h.children[1], percent5h);
  assert.equal(percent5h.children[0], number5h);
  const downTracks = h.animations.filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
  assert.ok(downTracks.length > 0, "剩余比例下降应触发逐位滚动");
  assert.ok(downTracks.every(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
    "剩余比例下降时向下滚动");
  assert.equal(h.animations.filter(a => inSubtree(a.target, row7d)).length, 0, "未变化的 7d 不应触发滚动");

  // 窗口重置剩余比例增大（70% -> 100%，2 位升 3 位）：原地向上滚动并取消旧动画。
  const beforeUp = h.animations.length;
  h.advance(61000); c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-1", usage: h.usage(0) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "100%");
  assert.equal(h.trigger.children[0], row5h);
  const upTracks = h.animations.slice(beforeUp).filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
  assert.ok(upTracks.length > 0, "剩余比例上升应触发逐位滚动");
  assert.ok(upTracks.every(a => a.frames[0].transform === "translateY(0em)"), "剩余比例增大时向上滚动");

  // 切换账号时释放旧动画，不从旧账号数值滚到新账号数值。
  const activeBeforeSwitch = h.animations.slice(beforeUp);
  const beforeAccountSwitch = h.animations.length;
  h.advance(61000); c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-2", usage: h.usage(65) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
  assert.ok(activeBeforeSwitch.every(a => a.cancelled), "切换账号应立即取消旧动画");
  assert.equal(h.animations.length, beforeAccountSwitch, "切换账号首帧直接展示，不跨账号误滚动");

  // 切换实例时即使目标实例缓存与当前签名相同，也须释放旧动画并在切入后继续支持后续滚动。
  const beforeInstanceSwitch = h.animations.length;
  c.instance = "claude:wsl:b";
  c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-b", usage: h.usage(65) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
  assert.equal(h.animations.length, beforeInstanceSwitch, "切换实例首帧不误滚动");
  h.advance(61000); c.syncClaudeUsage();
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: c.instance, accountScope: "acc-b", usage: h.usage(70) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "30%");
  assert.ok(h.animations.slice(beforeInstanceSwitch).some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, h.trigger)),
    "切换实例后同实例再次刷新必须正常滚动");

  // Antigravity 切换模型分组时不跨分组误滚动，同分组刷新正常滚动。
  const agy = claudeUsageHarness({ animate: true }), ac = agy.context;
  ac.backend = "antigravity"; ac.instance = "antigravity:local"; ac.isAntigravity = () => true;
  ac.session.capabilities.antigravityUsage = true;
  ac.selectedModel = "gemini-2.5-pro";
  const agyUsage = (geminiUsed, thirdPartyUsed) => ({
    source: "antigravity-native-usage", observedAtMs: ac.Date.now(), subscriptionType: "Google AI Pro",
    groups: [
      { id: "gemini", label: "Gemini", observedAtMs: ac.Date.now(),
        fiveHour: { usedPercentage: geminiUsed, resetsAt: ac.Date.now() + 3600000 },
        sevenDay: { usedPercentage: 20, resetsAt: ac.Date.now() + 86400000 } },
      { id: "thirdParty", label: "Claude · GPT", observedAtMs: ac.Date.now(),
        fiveHour: { usedPercentage: thirdPartyUsed, resetsAt: ac.Date.now() + 3600000 },
        sevenDay: { usedPercentage: 40, resetsAt: ac.Date.now() + 86400000 } }
    ]
  });
  ac.mountClaudeUsage(); ac.syncClaudeUsage();
  agy.requests.at(-1).resolve({ ok: true, backend: "antigravity", instanceId: ac.instance, accountScope: "agy-1", usage: agyUsage(10, 60) });
  await flush();
  assert.equal(usageBarPercent(agy.trigger, "5h"), "90%");
  assert.equal(agy.animations.length, 0);
  // 切换模型到 Claude，底栏切到 thirdParty 分组（40%），不得从 Gemini 的 90% 滚到 40%。
  ac.selectedModel = "claude-sonnet-4-6";
  ac.syncClaudeUsage();
  assert.equal(usageBarPercent(agy.trigger, "5h"), "40%");
  assert.equal(agy.animations.length, 0, "AGY 切换模型分组不得跨分组误滚动");
  // 同分组刷新（40% -> 35%）正常滚动。
  agy.advance(61000); ac.syncClaudeUsage();
  agy.requests.at(-1).resolve({ ok: true, backend: "antigravity", instanceId: ac.instance, accountScope: "agy-1", usage: agyUsage(10, 65) });
  await flush();
  assert.equal(usageBarPercent(agy.trigger, "5h"), "35%");
  assert.ok(agy.animations.some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, agy.trigger)),
    "AGY 同模型分组内刷新应触发逐位滚动");

  // 减少动态效果时底栏直接更新不触发动画。
  const reduced = claudeUsageHarness({ animate: true, reducedMotion: true });
  reduced.context.mountClaudeUsage(); reduced.context.syncClaudeUsage();
  reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.context.instance, usage: reduced.usage(24) });
  await flush();
  reduced.advance(61000); reduced.context.syncClaudeUsage();
  reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.context.instance, usage: reduced.usage(30) });
  await flush();
  assert.equal(usageBarPercent(reduced.trigger, "5h"), "70%");
  assert.equal(reduced.animations.length, 0, "减少动态效果时底栏额度不启动动画");
});


test("上下文容量缺失时显示真实最后请求用量，不伪造百分比", () => {
  let info = { modelContextWindow: null, last: { totalTokens: 1300 } };
  const context = vm.createContext({ nativeConnectionVersion: 1, currentThreadDisplay: () => ({ tokenUsage: info }) });
  vm.runInContext(sourceSection("function tokenCount(", "function closeContextUsageTip("), context);
  let text = vm.runInContext("contextUsageText()", context);
  assert.match(text.value, /1\.3k Token，容量尚未提供/);
  assert.doesNotMatch(text.value, /%/);
  info = { modelContextWindow: 10000, last: { totalTokens: 1300 } };
  assert.match(vm.runInContext("contextUsageText().value", context), /13%/);
  info = null;
  assert.match(vm.runInContext("contextUsageText().value", context), /上下文信息尚未提供/);
  const cache = threadDisplayCacheHarness();
  cache.context.rememberThreadDisplay({ id: "main", tokenUsage: { modelContextWindow: null, last: { totalTokens: 1300 } } });
  assert.equal(cache.persisted.at(-1).value.tokenUsage.last.totalTokens, 1300);
  assert.equal(cache.context.currentThreadDisplay().tokenUsage.modelContextWindow, null);
});


test("模型容量优先于配置窗口，百分比和重连缓存沿用 Codex 原有规则", () => {
  const { context, persisted } = threadDisplayCacheHarness();
  vm.runInContext(sourceSection("function tokenCount(", "function closeContextUsageTip("), context);
  const usage = { modelContextWindow: 1000000, usedPercentage: 21.6, model: "claude-opus-5-5",
    modelContextWindowSource: { kind: "native", key: "context_window.context_window_size", model: "claude-opus-5-5" },
    compaction: { windowTokens: 600000, triggerPercent: 90 }, last: { totalTokens: 215496 } };
  context.rememberThreadDisplay({ id: "main", model: "gpt-6.1-sol", tokenUsage: usage });
  const text = context.contextUsageText();
  assert.equal(text.value, "215.5k / 22%，1M");
  assert.doesNotMatch(text.value, /600k|36%|配置容量/);
  assert.doesNotMatch(text.description, /原生报告|配置压缩|提前压缩/);
  assert.equal(Object.hasOwn(text, "compaction"), false);
  assert.deepEqual(persisted.at(-1).value.tokenUsage.modelContextWindowSource, usage.modelContextWindowSource);
  assert.equal(persisted.at(-1).value.tokenUsage.model, usage.model);
  assert.equal(Object.hasOwn(persisted.at(-1).value.tokenUsage, "usedPercentage"), false);
  assert.deepEqual(persisted.at(-1).value.tokenUsage.compaction, usage.compaction);
  context.rememberThreadDisplay({ id: "main", model: "other-model", tokenUsage: { modelContextWindow: null, model: "other-model", last: { totalTokens: 500 } } });
  assert.match(context.contextUsageText().value, /容量尚未提供/);
  assert.equal(context.currentThreadDisplay().tokenUsage.modelContextWindowSource, undefined, "新模型的明确未知值不能复用旧容量来源");
});


test("配置窗口补齐缺失容量，Codex原生475k保持优先，提前压缩比例不改变分母", () => {
  let info = { modelContextWindow: 600000, modelContextWindowSource: { kind: "configuration" },
    last: { totalTokens: 215496 }, compaction: { windowTokens: 600000, triggerPercent: 90 } };
  const context = vm.createContext({ nativeConnectionVersion: 1, currentThreadDisplay: () => ({ tokenUsage: info }) });
  vm.runInContext(sourceSection("function tokenCount(", "function closeContextUsageTip("), context);
  assert.equal(context.contextUsageText().value, "215.5k / 36%，600k");
  assert.equal(Object.hasOwn(context.contextUsageText(), "compaction"), false);
  for (const modelWindow of [null, undefined, 0, -1, NaN, Infinity, "1000000"]) {
    info.modelContextWindow = modelWindow;
    info.usedPercentage = 95;
    for (const triggerPercent of [1, 50, 95, 100]) {
      info.compaction.triggerPercent = triggerPercent;
      assert.equal(context.contextUsageText().value, "215.5k / 36%，600k");
    }
  }
  for (const invalidWindow of [undefined, 0, -1, NaN, Infinity, "600000"]) {
    info.compaction.windowTokens = invalidWindow;
    assert.match(context.contextUsageText().value, /容量尚未提供/);
  }
  info = { modelContextWindow: 475000, last: { totalTokens: 194100 }, compaction: { windowTokens: 900000 } };
  assert.equal(context.contextUsageText().value, "194.1k / 41%，475k");
  for (const reported of [NaN, Infinity, -1, 101, "50", 50, 21.6, 95]) {
    info.usedPercentage = reported;
    assert.equal(context.contextUsageText().value, "194.1k / 41%，475k");
  }
  const cache = threadDisplayCacheHarness();
  vm.runInContext(sourceSection("function tokenCount(", "function closeContextUsageTip("), cache.context);
  cache.context.rememberThreadDisplay({ id: "main", tokenUsage: {
    modelContextWindow: null, usedPercentage: 95, model: "claude-opus-5-5",
    compaction: { windowTokens: 600000, triggerPercent: 95 }, last: { totalTokens: 215496 },
  } });
  const stored = cache.persisted.at(-1).value.tokenUsage;
  assert.equal(stored.modelContextWindow, 600000);
  assert.equal(Object.hasOwn(stored, "usedPercentage"), false);
  cache.context.rememberThreadDisplay({ id: "main", tokenUsage: stored });
  assert.equal(cache.context.contextUsageText().value, "215.5k / 36%，600k", "重连后不能恢复旧百分比");
});


test("Claude 与 Codex 共用单行容量弹层，不显示配置、比例或来源说明", () => {
  let info = { modelContextWindow: null, last: { totalTokens: 215496 },
    compaction: { windowTokens: 600000, triggerPercent: 95 } };
  const attributes = {}, nodes = [];
  const ring = { textContent: "", style: { setProperty(name, data) { this[name] = data; } } };
  const trigger = { isConnected: true, setAttribute(name, data) { attributes[name] = data; } };
  const element = (tag, className = "", textContent = "") => ({
    tag, className, textContent, children: [], attributes: {},
    get firstElementChild() { return this.children[0]; },
    append(...children) { this.children.push(...children); },
    setAttribute(name, data) { this.attributes[name] = data; },
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
  });
  const context = vm.createContext({ nativeConnectionVersion: 1, currentThreadDisplay: () => ({ tokenUsage: info }),
    $: selector => selector === "#context-info" ? trigger : ring,
    contextUsageTip: null, fitContextUsageTip() {}, element,
    closePopup() {}, closeComposerMenus() {}, closeContextUsageTip() {}, clearTimeout() {},
    scheduleContextUsageTipClose() {}, document: { body: { append: node => nodes.push(node) } } });
  vm.runInContext(sourceSection("function tokenCount(", "function closeContextUsageTip(")
    + sourceSection("function updateContextUsage()", "function scheduleContextUsageTipClose("), context);
  context.showContextUsageTip(true);
  const node = nodes[0];
  assert.equal(node.children.length, 1, "实际弹层只创建一行");
  assert.equal(node.firstElementChild.className, "context-usage-value", "用量使用正文色，不能再次套用 muted");
  assert.equal(node.firstElementChild.textContent, "215.5k / 36%，600k");
  assert.equal(ring.textContent, "36%");
  assert.doesNotMatch(attributes["aria-label"], /配置压缩|提前压缩|原生报告|实际触发/);
  info = { modelContextWindow: 475000, last: { totalTokens: 395300 } };
  context.updateContextUsage();
  assert.equal(node.firstElementChild.textContent, "395.3k / 83%，475k");
  assert.equal(ring.textContent, "83%");
  info = { modelContextWindow: 1000000, usedPercentage: 21.6, last: { totalTokens: 215496 } };
  context.updateContextUsage();
  assert.equal(ring.textContent, "22%");
  assert.equal(node.children.length, 1);
  assert.equal(node.firstElementChild.textContent, "215.5k / 22%，1M");
  info = { modelContextWindow: null, last: { totalTokens: 215496 } };
  context.updateContextUsage();
  assert.equal(ring.textContent, "—");
  assert.match(node.firstElementChild.textContent, /容量尚未提供/);
  assert.equal(node.children.length, 1);
});
