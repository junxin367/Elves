import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { createReadCache, createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import { normalizeBackgroundTasks } from "../../assets/harness/background-tasks.js";
import {
  currentModelCatalogCacheVersion,
  deferred,
  sessionFiles,
  sessionMenuSource,
  sessionTools,
  sourceSection,
  storage,
  vm,
  wiredVm,
} from "./shared-core.mjs";
import {
  goalControlHarness,
  loadSidebarStateSources,
  recentSidebarHarness,
  sendRecoveryHarness,
  sessionFilterPopupHarness,
  sideCreationNavigationHarness,
  sidebarPreferenceSource,
} from "./shared-harnesses.mjs";

test("主会话宽度锚定接线契约：shell.js 与 session-tools.js 覆盖标签开关、分隔线拖拽、侧栏切换与窗口缩放", async () => {
  const shellSource = await readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8");
  const paneSource = await readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8");
  const toolsSource = await readFile(new URL("../../assets/harness/session-tools.js", import.meta.url), "utf8");
  const markdownSource = await readFile(new URL("../../assets/harness/markdown.js", import.meta.url), "utf8");
  assert.match(markdownSource, /export function captureReadingAnchor\(/);
  assert.match(markdownSource, /export function restoreReadingAnchor\(/);
  assert.match(markdownSource, /export function createWidthScrollAnchor\(/);
  assert.match(shellSource, /createSessionPanel\(\{[\s\S]*mode:\s*"main"[\s\S]*messages:\s*\$\("#messages"\)/);
  assert.match(shellSource, /const widthAnchor = mainPane\.widthAnchor;/);
  assert.match(paneSource, /createWidthScrollAnchor\(\{[\s\S]*getRoot:\s*\(\)\s*=>\s*messagesEl/);
  assert.match(paneSource, /consumeProgrammaticScroll:\s*node\s*=>\s*widthAnchor\.consumeProgrammaticScroll\(node\)/);
  assert.match(paneSource, /widthAnchor\.handleResize\(\)/);
  assert.match(shellSource, /preserveHostWidth:\s*change\s*=>\s*widthAnchor\.preserve\(change\)/);
  assert.match(shellSource, /beginHostWidthDrag:\s*\(\)\s*=>\s*widthAnchor\.beginDrag\(\)/);
  assert.match(shellSource, /endHostWidthDrag:\s*\(\)\s*=>\s*widthAnchor\.endDrag\(\)/);
  assert.match(toolsSource, /function resize\([^)]*\)\s*\{\s*\/\/[^\n]*\n\s*return preserveHostWidth\(\(\)\s*=>\s*\{/);
  assert.match(toolsSource, /function syncLayout\(\)\s*\{[\s\S]*?preserveHostWidth\(\(\)\s*=>\s*\{/);
  assert.match(toolsSource, /beginHostWidthDrag\(\);/);
  assert.match(toolsSource, /endHostWidthDrag\(\);/);
});


test("切会话冗余侧栏重绘收敛：审批、定时摘要、已读与侧边过滤无实质变化时不触发 renderSidebar，真实变化仍触发", async () => {
  const sidebarCalls = [];
  const makeNode = (tag = "div") => {
    const node = {
      tag, children: [], hidden: false, style: {}, dataset: {}, attributes: new Map(),
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      removeAttribute(k) { this.attributes.delete(k); },
      get childElementCount() { return this.children.length; },
      get offsetHeight() { return 0; }
    };
    return node;
  };
  const approvalsRoot = makeNode("div");
  const controls = new Map([["#approval-area", approvalsRoot]]);
  let scheduledReply = { ok: true, revision: 0, summary: { count: 0, nextSendAtMs: null }, messages: [] };
  const threadA = { id: "thread-a", requests: [], hasUnreadTurn: false, scheduledMessageSummary: null, scheduledMessageRevision: -1 };
  const threadB = { id: "thread-b", requests: [], hasUnreadTurn: false, scheduledMessageSummary: null, scheduledMessageRevision: -1 };
  const context = rawVm.createContext({
    Set, Map, JSON, Array, Object, Number, String, Promise, Date, AbortController,
    nativeConnectionVersion: 1, selectionVersion: 1, messageVersion: 1,
    $: sel => controls.get(sel),
    element: makeNode,
    button: (text, _label, onclick) => Object.assign(makeNode("button"), { textContent: text, onclick }),
    document: { hidden: false, documentElement: { dataset: {} }, body: { style: { setProperty() {} } }, activeElement: null },
    session: { device: { id: "dev-1", createdAtMs: 1 }, readOnly: false, capabilities: { scheduledMessages: true } },
    connected: true, creating: false, pageLeaving: false, selectedId: "thread-a", thread: threadA,
    historyInitialized: true, historyError: null, transcriptChecking: false, followMessages: true,
    sidebar: {
      recent: [{ id: "thread-a", hasUnreadTurn: false }, { id: "thread-b", hasUnreadTurn: false }],
      pinnedThreads: [], projects: [], recentPriorityIds: []
    },
    hiddenSideThreadIds: new Set(["side-only"]),
    relatedViews: new Map(),
    relatedSessionView: null,
    relatedThreadViews: new Map(),
    normalizeRelatedView: view => view,
    rememberRelatedView: (id, kind, parentThreadId, name, extra) => context.relatedThreadViews.set(id, {
      threadId: id, kind, parentThreadId, name, ...(extra || {})
    }),
    sessionTools: null,
    approvalSignature: null,
    approvalResizeObserver: null,
    approvalReplies: new Map(),
    questionReplyReceipts: new Map(),
    approvalsAllowed: () => true,
    blockingRequestState: () => ({ epoch: 0, sourceVersion: 0 }),
    pendingFeedbackReady: () => false,
    scheduledRequest: null, scheduledReadScope: null, scheduledMessages: [],
    scheduledLoadedThread: null, scheduledLoadedScope: null,
    readMarkRequests: new Map(), sidebarReadRefreshSuppressions: new Set(),
    setTimeout: () => 1,
    setApprovalSignature(v, root = null) {
      if (root) root._paneApprovalSignature = v;
      context.approvalSignature = v;
    },
    privateInputScope: s => s?.device?.id || null,
    syncWorkspaceSidePanelState() {},
    syncSideThreadUnread() {},
    sessionMenu: { markSideThreadRead() {} },
    isActiveThread: () => true,
    threadActionReadOnly: () => false,
    threadDeletionLocked: () => false,
    threadDeleted: () => false,
    mutate: async () => ({ ok: true }),
    api: async path => path === "/api/read/scheduledMessages" ? structuredClone(scheduledReply) : { ok: true },
    renderScheduledMessages() {},
    updateComposer() {},
    isRelatedView: () => false,
    isCurrentView: () => true,
    relatedMenuTarget: () => null,
    activeWorkspaceSidePanel: () => false,
    updateSidebarThread(id, cb) {
      for (const item of context.sidebar.recent) if (item.id === id) cb(item);
    },
    renderSidebar: () => sidebarCalls.push(context.selectedId),
    renderAsyncQuestion() {},
    isVisible: () => true,
    notice() {},
    threadReadOnly: () => false,
    approvalBusy: new Set(),
    observeApprovalCommands() {},
    retireNativeSideThreads() {},
    syncSessionMenu() {},
    workspaceTools: null,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  wiredVm.runInContext([
    sourceSection("function markSidebarThreadReadLocally(", "function sidebarAttentionState("),
    sourceSection("function filterSideThreadSidebar(", "function restoreSidebarPreferences("),
    sourceSection("function renderApprovals() {", "  disconnectApprovalResizeObserver(root);") + "\n}",
    sourceSection("function scheduledScope() {", "function editingSupported()"),
    sourceSection("function scheduledMessagesSupported() {", "function inputValueMs("),
    sourceSection("function retireScheduledMessageRead(", "function renderScheduledMessages("),
    sourceSection("async function markVisibleThreadRead("),
    sourceSection("function adoptRelatedMenu(", "async function retireNativeSideThreads("),
  ].join("\n"), context);

  // 1) renderApprovals：首次无签名初始化触发一次；切到另一个无待审会话时不触发冗余侧栏刷新；有审批请求变化时立即触发。
  context.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "首次 renderApprovals 应同步一次侧栏");
  sidebarCalls.length = 0;
  context.selectedId = "thread-b"; context.thread = threadB;
  context.renderApprovals();
  assert.equal(sidebarCalls.length, 0, "在两个无审批会话间切换不得冗余触发 renderSidebar");
  threadB.requests = [{ id: "req-1", method: "item/commandExecution/requestApproval", params: { command: "ls" } }];
  context.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "出现待处理审批请求时应触发 renderSidebar");
  threadB.requests = [];
  sidebarCalls.length = 0;
  context.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "审批请求清空时应触发 renderSidebar");

  // 2) reloadScheduledMessages：空摘要与本地 null 等价时不触发 renderSidebar；摘要实际变化时触发，再次同值不触发。
  sidebarCalls.length = 0;
  await context.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 0, "空定时摘要 revision 0→0 不得触发冗余 renderSidebar");
  scheduledReply = { ok: true, revision: 1, summary: { count: 1, nextSendAtMs: Date.now() + 60_000 }, items: [{ id: "sm-1" }] };
  await context.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 1, "定时摘要变为 count=1 时应触发 renderSidebar");
  sidebarCalls.length = 0;
  await context.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 0, "相同定时摘要重复读取不得触发 renderSidebar");

  // 3) markVisibleThreadRead：已读会话不触发 renderSidebar，真正存在未读标记时才触发。
  sidebarCalls.length = 0;
  await context.markVisibleThreadRead("thread-b");
  assert.equal(sidebarCalls.length, 0, "切入已读会话不得触发冗余 renderSidebar");
  context.sidebar.recent[1].hasUnreadTurn = true;
  await context.markVisibleThreadRead("thread-b");
  assert.equal(sidebarCalls.length, 1, "切入未读会话应立即触发 renderSidebar 清除蓝点");

  // 4) adoptRelatedMenu：侧栏中无侧边会话需过滤时不触发 renderSidebar，发现侧边残留时触发。
  sidebarCalls.length = 0;
  context.adoptRelatedMenu({ threadId: "thread-b", subagents: [], completedSubagents: [], sideThreads: [{ id: "side-1", title: "侧边" }] });
  assert.equal(sidebarCalls.length, 0, "侧栏无待过滤侧边行时不得触发冗余 renderSidebar");
  context.sidebar.recent.push({ id: "side-1", title: "侧边" });
  context.adoptRelatedMenu({ threadId: "thread-b", subagents: [], completedSubagents: [], sideThreads: [{ id: "side-1", title: "侧边" }] });
  assert.equal(sidebarCalls.length, 1, "侧栏存在应隐藏的侧边行时应触发 renderSidebar");
});


test("侧栏原位节点复用：切换选中会话与后台刷新不重建 .thread-row 与 .row-menu-button，不重复绑定菜单事件", () => {
  const disk = storage();
  let document, context;
  let bindCalls = 0;
  class StrictNode {
    constructor(tag, className = "", text = "") {
      Object.assign(this, {
        tag, tagName: tag.toUpperCase(), className, ownText: text ?? "", children: [],
        attributes: new Map(), dataset: {}, style: {}, disabled: false, hidden: false,
        isConnected: true, scrollTop: 0, parentElement: null, parentNode: null,
        replaceCount: 0, detachCount: 0
      });
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(n => n && !names.includes(n)).join(" "); },
        toggle: (name, on) => (on ?? !this.classList.contains(name)) ? this.classList.add(name) : this.classList.remove(name),
      };
    }
    get textContent() { return this.ownText + this.children.map(c => c.textContent).join(""); }
    set textContent(v) { this.ownText = v ?? ""; this.children = []; }
    append(...items) {
      for (const child of items) {
        if (child.parentElement && child.parentElement !== this) child.parentElement.removeChild(child);
        child.parentElement = child.parentNode = this;
        this.children.push(child);
      }
    }
    insertBefore(child, ref) {
      if (child.parentElement) {
        const oldIdx = child.parentElement.children.indexOf(child);
        if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
      }
      child.parentElement = child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = child.parentNode = null;
        child.detachCount += 1;
      }
      return child;
    }
    remove() { this.parentElement?.removeChild(this); }
    replaceChildren(...items) {
      this.replaceCount += 1;
      for (const c of [...this.children]) this.removeChild(c);
      this.ownText = "";
      this.append(...items);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return this === node || this.children.some(c => c.contains(node)); }
    matches(selector) {
      if (selector === "*") return true;
      if (selector.startsWith(".")) return selector.slice(1).split(".").every(n => this.classList.contains(n));
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      return this.tag === selector;
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      const out = [];
      for (const c of this.children) {
        if (selector.split(",").some(p => c.matches(p.trim()))) out.push(c);
        out.push(...c.querySelectorAll(selector));
      }
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return { left: 200, top: 60, right: 228, bottom: 88, width: 28, height: 28 }; }
  }
  const element = (tag, className, text) => new StrictNode(tag, className, text);
  const root = element("div", "sidebar-content"); root.id = "sidebar-content";
  const controls = new Map([
    ["#sidebar-content", root],
    ["#sidebar-view-toggle", element("button")],
    ["#project-select", element("select")],
  ]);
  document = {
    body: element("body"),
    getElementById: id => [document.body, ...document.body.querySelectorAll("*")].find(n => n.id === id) || null
  };
  document.body.append(root); document.activeElement = document.body;
  const now = Date.now();
  const t1 = { id: "t1", title: "会话一", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 5000, updatedAt: now - 1000 };
  const t2 = { id: "t2", title: "会话二", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 4000, updatedAt: now - 2000 };
  const p1 = { id: "p1", name: "项目一", cwd: "E:/repo", pinned: false, threads: [t1, t2] };
  context = vm.createContext({
    document, element, Date, Set, Map, JSON, selectedId: "t1", thread: { id: "t1" }, sidebarBusy: false,
    session: { device: { id: "device-a", createdAtMs: 1 }, readOnly: false },
    sidebar: {
      recent: [t1, t2], pinnedThreads: [], projects: [p1],
      recentPriorityIds: [], recentPriorityClearableIds: [],
      preferences: { mode: "project", chats: "updated_at", pinned: "manual", projects: "manual" }
    },
    sidebarFilters: { mode: null, chats: null, pinned: null, projects: null, showPinned: false },
    sidebarPreferenceScope: '["device-a",1]',
    sidebarPreferenceStore: createSidebarPreferenceStore({ storage: disk }), connected: true,
    privateInputScope: value => value?.device ? JSON.stringify([value.device.id, value.device.createdAtMs]) : null,
    $: selector => controls.get(selector),
    icon: name => { const n = element("span", "ui-icon"); n.dataset.icon = name; return n; },
    button: (text, label, action, className) => {
      const n = element("button", className, text);
      n.title = label; n.setAttribute("aria-label", label); n.onclick = action; return n;
    },
    renderSessionFilter() {}, syncSideThreadUnread() {}, syncClientUnreadBadge() {}, filterDeletedSidebar() {},
    filterSideThreadSidebar() {}, setSelectOptions() {}, changeCreationProject() {}, newChatProjectOptions: () => [],
    restoreSidebarPreferences() {}, appearance: { projectThreadLimit: 10 }, search: "",
    sessionTypeVisible: () => true, projectTypeVisible: () => true, collapsed: new Set(),
    collapsedSidebarSections: new Set(), projectVisibleThreadCounts: new Map(), recentLimit: 40,
    threadDeletions: new Map(), threadDeletionKey: id => `dev:${id}`, threadDeletionChecks: new Set(),
    threadDeletionConflict: () => false, independentThreadWindowAvailable: () => false, threadOpenInMenu: () => [],
    threadMenuOptions: () => [{ value: "rename", label: "重命名" }],
    projectMenuOptions: () => [{ value: "newChat", label: "在此项目新建会话" }],
    bindSidebarRowMenu: () => { bindCalls += 1; },
    rowMenu: (id, label, options) => Object.assign(element("button", "row-menu-button"), { id, title: label, menuOptions: options }),
    priorityClearRequest: null, enabledInstanceIds: () => ["codex:local"], loadSidebar: async () => {},
    activePopup: null, fitPopup() {}, renderPopup() {}, closePopup() {}, togglePopup() {}, openPopup() {},
    claudeThreadId: () => false, antigravityThreadId: () => false, threadReadOnly: () => false,
    selectThread: async () => {}, startNewChat() {}, changeSidebar() {}, notice() {},
    markVisibleThreadRead() {}, syncWorkspaceSidePanelState() {},
  });
  vm.runInContext([
    sidebarPreferenceSource,
    sourceSection("function sidebarThreadActive(", "function clientUnreadThreadCount("),
    sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("),
    sourceSection("function scheduledTimeLabel("),
    sourceSection("function sidebarAttentionState("),
    sourceSection("function captureSidebarPopup(", "function renderSidebar("),
    sourceSection("function renderSidebar("),
  ].join("\n"), context);

  context.renderSidebar();
  const row1 = root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t1");
  const row2 = root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2");
  const menu1 = row1.querySelector(".row-menu-button");
  const menu2 = row2.querySelector(".row-menu-button");
  const projectHeader = root.querySelector(".project-header");
  const initialBinds = bindCalls;
  assert.equal(root.replaceCount, 0, "完整 DOM diff 下侧栏根容器不得调用 replaceChildren");
  assert.equal(row1.classList.contains("selected"), true);
  assert.equal(row2.classList.contains("selected"), false);

  // 连续切换选中会话并更新标题/未读态：所有行与“…”更多按钮必须保持原 DOM 节点且从未卸载。
  for (const nextId of ["t2", "t1", "t2"]) {
    context.selectedId = nextId;
    context.thread = { id: nextId };
    t1.title = nextId === "t2" ? "会话一（已改名）" : "会话一";
    t1.hasUnreadTurn = nextId === "t2";
    context.renderSidebar();
  }
  assert.equal(root.replaceCount, 0, "切会话与更新期间不得调用 root.replaceChildren");
  assert.equal(root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t1"), row1);
  assert.equal(root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2"), row2);
  assert.equal(row1.querySelector(".row-menu-button"), menu1, "t1 的“…”按钮须保持同一 DOM 节点");
  assert.equal(row2.querySelector(".row-menu-button"), menu2, "t2 的“…”按钮须保持同一 DOM 节点");
  assert.equal(root.querySelector(".project-header"), projectHeader, "项目头须保持同一 DOM 节点");
  assert.equal(row1.detachCount, 0); assert.equal(row2.detachCount, 0);
  assert.equal(menu1.detachCount, 0); assert.equal(menu2.detachCount, 0);
  assert.equal(bindCalls, initialBinds, "原位复用行和项目头时不得重复绑定右键/长按事件");
  assert.equal(row1.classList.contains("selected"), false);
  assert.equal(row2.classList.contains("selected"), true);
  assert.equal(row1.querySelector(".thread-label").textContent, "会话一（已改名）");
  assert.equal(row1.querySelector(".thread-state").classList.contains("unread"), true);
});


test("通用弹层 skipUnchanged 与模型按钮签名守卫：无变化刷新原位保留按钮节点并更新回调与 tooltip", async () => {
  const h = sessionFilterPopupHarness();
  const invoked = [];
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "未设置", action: () => invoked.push("v1") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v1") },
  ];
  h.context.openPopup(h.trigger);
  const popup = h.context.activePopup;
  const firstBtn = popup.list.querySelectorAll("button")[0];
  let listReplaces = 0;
  const origReplace = popup.list.replaceChildren.bind(popup.list);
  popup.list.replaceChildren = (...args) => { listReplaces += 1; return origReplace(...args); };

  // 仅更新动作闭包、文案/状态不变时，skipUnchanged 跳过整表重建并保留按钮节点，点击执行新版回调。
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "未设置", action: () => invoked.push("v2") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v2") },
  ];
  h.context.renderPopup({ skipUnchanged: true });
  assert.equal(listReplaces, 0, "选项内容签名未变时 skipUnchanged 不得重建弹层按钮");
  assert.equal(popup.list.querySelectorAll("button")[0], firstBtn, "按钮须保持同一 DOM 节点");
  firstBtn.click();
  assert.deepEqual(invoked, ["v2"], "复用按钮后应执行最新 action 回调而非旧闭包");

  // 重新打开并真正变更说明文字时，skipUnchanged 必须重建反映最新文案。
  h.context.openPopup(h.trigger);
  const popup2 = h.context.activePopup;
  let listReplaces2 = 0;
  const origReplace2 = popup2.list.replaceChildren.bind(popup2.list);
  popup2.list.replaceChildren = (...args) => { listReplaces2 += 1; return origReplace2(...args); };
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "今天 18:00", action: () => invoked.push("v3") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v3") },
  ];
  h.context.renderPopup({ skipUnchanged: true });
  assert.equal(listReplaces2, 1, "文案变化后应重建弹层列表");
  const deepText = node => [node.textContent || "", ...(node.children || []).map(deepText)].join(" ");
  assert.match(deepText(popup2.list.querySelectorAll("button")[0]), /今天 18:00/);

  // 核对 session-menu-controller.js / session-composer.js 中“＋”弹层后台刷新与 modelBtn 签名守卫及 tooltip 同步契约。
  const menuControllerSource = await readFile(new URL("../../assets/harness/features/composer/session-menu-controller.js", import.meta.url), "utf8");
  const sessionComposerSource = await readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8");
  assert.match(menuControllerSource, /renderPopup\(\{\s*skipUnchanged:\s*true\s*\}\)/);
  assert.match(sessionComposerSource, /modelBtn\.dataset\?\.modelViewSig\s*!==\s*modelViewSig/);
  assert.match(sessionComposerSource, /composerTooltips\?\.update\?\.\(modelBtn,\s*modelTitle\)/);
});


test("会话菜单原位 DOM diff：支持完整节点操作时跨断点、子智能体变化与后台任务增删不卸载固定工具与未变任务按钮", async () => {
  function makeStrictNode(tag = "div", className = "", text = "") {
    const attrs = new Map(), classes = new Set(String(className).split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(), className, textContent: text, children: [], hidden: false, disabled: false,
      dataset: {}, style: {}, scrollTop: 0, isConnected: true, tabIndex: 0,
      parentElement: null, parentNode: null, replaceCount: 0, detachCount: 0,
      classList: {
        add: (...v) => v.forEach(x => classes.add(x)),
        remove: (...v) => v.forEach(x => classes.delete(x)),
        toggle: (x, on) => (on ?? !classes.has(x)) ? classes.add(x) : classes.delete(x),
        contains: x => classes.has(x)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      hasAttribute: k => attrs.has(k),
      removeAttribute: k => attrs.delete(k),
      addEventListener: (k, fn) => { if (!listeners.has(k)) listeners.set(k, []); listeners.get(k).push(fn); },
      removeEventListener() {},
      dispatchClick() { for (const fn of listeners.get("click") || []) fn({ preventDefault() {}, stopPropagation() {} }); },
      append(...xs) {
        for (const x of xs.filter(Boolean)) {
          if (x.parentElement && x.parentElement !== this) x.parentElement.removeChild(x);
          x.parentElement = x.parentNode = this;
          this.children.push(x);
        }
      },
      insertBefore(x, ref) {
        if (x.parentElement) {
          const old = x.parentElement.children.indexOf(x);
          if (old >= 0) x.parentElement.children.splice(old, 1);
        }
        x.parentElement = x.parentNode = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, x);
        else this.children.push(x);
        return x;
      },
      removeChild(x) {
        const i = this.children.indexOf(x);
        if (i >= 0) {
          this.children.splice(i, 1);
          x.parentElement = x.parentNode = null;
          x.detachCount += 1;
        }
        return x;
      },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...xs) {
        this.replaceCount += 1;
        for (const c of [...this.children]) this.removeChild(c);
        this.append(...xs);
      },
      contains(target) { return this === target || this.children.some(c => c.contains?.(target)); },
      closest: () => null, focus() {},
      getBoundingClientRect: () => ({ left: 800, top: 10, right: 836, bottom: 46, width: 36, height: 36 }),
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        const walk = n => {
          for (const c of n.children || []) {
            if (cls && (c.classList?.contains(cls) || String(c.className || "").split(/\s+/).includes(cls))) return c;
            const found = walk(c); if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      querySelectorAll() { return []; },
      get childElementCount() { return this.children.length; }
    };
    return node;
  }
  const windowListeners = new Map(), openedTasks = [];
  let mobile = false, tickNow = 1_000_000;
  let loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  let bgItems = [{ id: "task-a", name: "构建 A", icon: "terminal", elapsedMs: 1000 }];
  const body = makeStrictNode("body"), trigger = makeStrictNode("button");
  const context = rawVm.createContext({
    Date: class extends Date { static now() { return tickNow; } },
    document: { createElement: makeStrictNode, body, hidden: false, activeElement: null, addEventListener() {}, removeEventListener() {} },
    window: {
      innerWidth: 1280, innerHeight: 800,
      addEventListener: (k, fn) => { if (!windowListeners.has(k)) windowListeners.set(k, []); windowListeners.get(k).push(fn); },
      removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {}
    },
    navigator: { platform: "Win32" },
    matchMedia: () => ({ matches: mobile }),
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    menuHorizontalLeft: () => 0, icon: name => Object.assign(makeStrictNode("span"), { iconName: name }),
    formatDurationMs: () => "1s",
    normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }),
    backgroundTaskCount: items => items.length || null,
    normalizeBackgroundTasks: items => items || [],
    updateSessionMenuAria() {}
  });
  rawVm.runInContext(sessionMenuSource.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""), context);
  const api = context.mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "thread-1", connected: true,
      subagentsEnabled: true, sideThreadsEnabled: false, relatedScope: "dev:1"
    }),
    getBackgroundTasks: () => ({ scope: "dev:thread-1", connected: true, items: bgItems, summary: "" }),
    load: async () => structuredClone(loadReply),
    openChanges() {}, openFiles() {}, openBrowser() {},
    openTask: item => openedTasks.push(item),
  });
  await api.open();
  const menuNode = body.children[0].children[0];
  const toolsGroup = menuNode.children[0];
  const changesBtn = toolsGroup.children[0];
  const filesBtn = toolsGroup.children[1];
  const taskABtn = menuNode.querySelector(".session-related-menu-background-list").children[0];
  const replacesAfterOpen = menuNode.replaceCount;

  // 1) 跨断点切到手机端再切回 PC：browser 按钮动态增删，但 changes/files 与 toolsGroup 不卸载。
  mobile = true;
  for (const fn of windowListeners.get("resize") || []) fn();
  assert.equal(toolsGroup.children.length, 3);
  mobile = false;
  for (const fn of windowListeners.get("resize") || []) fn();
  assert.equal(toolsGroup.children.length, 2);

  // 2) 子智能体变化触发菜单重绘，且后台任务新增 task-b 并改名 task-a 再移除 task-b。
  loadReply = {
    ok: true, threadId: "thread-1", subagentsComplete: true,
    subagents: [{ id: "sub-1", name: "研究助手", status: "active", elapsedMs: 2000 }],
    completedSubagentCount: 0, sideThreads: []
  };
  tickNow += 3000;
  await api.refresh({ background: true });
  bgItems = [
    { id: "task-a", name: "构建 A（阶段 2）", icon: "terminal", elapsedMs: 4000 },
    { id: "task-b", name: "测试 B", icon: "terminal", elapsedMs: 500 },
  ];
  api.updateContext();
  bgItems = [{ id: "task-a", name: "构建 A（阶段 3）", icon: "terminal", elapsedMs: 6000 }];
  api.updateContext();

  assert.equal(menuNode.replaceCount, replacesAfterOpen, "所有局部更新均不应触发 menuNode.replaceChildren");
  assert.equal(menuNode.children[0], toolsGroup);
  assert.equal(toolsGroup.children[0], changesBtn);
  assert.equal(toolsGroup.children[1], filesBtn);
  assert.equal(toolsGroup.detachCount, 0);
  assert.equal(changesBtn.detachCount, 0);
  assert.equal(filesBtn.detachCount, 0);
  const bgList = menuNode.querySelector(".session-related-menu-background-list");
  assert.equal(bgList.children.length, 1);
  assert.equal(bgList.children[0], taskABtn, "未结束的后台任务按钮须原位复用");
  assert.equal(taskABtn.detachCount, 0);
  taskABtn.dispatchClick();
  assert.deepEqual(JSON.parse(JSON.stringify(openedTasks)), [{ id: "task-a", name: "构建 A（阶段 3）" }], "复用后台任务按钮应读取最新任务数据");
  api.dispose();
});


test("文件树、变更列表与远程设备列表原位复用防闪烁：目录同内容不重绘、后台轮询不禁用刷新按钮且撤销按钮保持原位", async () => {
  function makeStrictNode(tag = "div", className = "", text = "") {
    const attrs = new Map(), listeners = new Map();
    const classes = new Set(String(className).split(/\s+/).filter(Boolean));
    return {
      tag, tagName: tag.toUpperCase(), className, textContent: text, children: [],
      dataset: {}, style: { setProperty() {} }, hidden: false, disabled: false, inert: false,
      value: "", scrollTop: 0, isConnected: true, parentElement: null, parentNode: null,
      replaceCount: 0, detachCount: 0,
      classList: {
        add: (...v) => v.forEach(x => classes.add(x)),
        remove: (...v) => v.forEach(x => classes.delete(x)),
        toggle: (x, on) => (on ?? !classes.has(x)) ? classes.add(x) : classes.delete(x),
        contains: x => classes.has(x)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      removeAttribute: k => attrs.delete(k),
      addEventListener: (k, fn) => { if (!listeners.has(k)) listeners.set(k, []); listeners.get(k).push(fn); },
      removeEventListener() {},
      append(...xs) {
        for (const x of xs.filter(Boolean)) {
          if (x.parentElement && x.parentElement !== this) x.parentElement.removeChild(x);
          x.parentElement = x.parentNode = this;
          this.children.push(x);
        }
      },
      insertBefore(x, ref) {
        if (x.parentElement) {
          const old = x.parentElement.children.indexOf(x);
          if (old >= 0) x.parentElement.children.splice(old, 1);
        }
        x.parentElement = x.parentNode = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, x);
        else this.children.push(x);
        return x;
      },
      removeChild(x) {
        const i = this.children.indexOf(x);
        if (i >= 0) {
          this.children.splice(i, 1);
          x.parentElement = x.parentNode = null;
          x.detachCount += 1;
        }
        return x;
      },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...xs) {
        this.replaceCount += 1;
        for (const c of [...this.children]) this.removeChild(c);
        this.append(...xs);
      },
      querySelectorAll(sel) {
        const out = [];
        for (const c of this.children) {
          if (sel === ".session-tools-file[aria-expanded='true']"
              && c.classList.contains("session-tools-file") && c.getAttribute("aria-expanded") === "true") out.push(c);
          out.push(...c.querySelectorAll(sel));
        }
        return out;
      },
      querySelector() { return null; },
      getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 100 }),
      focus() {},
    };
  }

  // 1) session-files.js：同内容全新 JSON 跳过重建；展开目录原位复用根项兄弟节点。
  const list = makeStrictNode("div", "session-tools-file-list");
  const search = makeStrictNode("input");
  const rootFiles = [
    { name: "src", path: "src", kind: "directory" },
    { name: "README.md", path: "README.md", kind: "file", size: 512 },
  ];
  const srcChildren = [{ name: "main.js", path: "src/main.js", kind: "file", size: 256 }];
  const filesCtx = rawVm.createContext({
    Set, Map, JSON, String, Number, Array, Object,
    node: makeStrictNode, list, search, expanded: new Set(), renderedFile: "",
    listResponse: { root: "E:/repo", files: rootFiles },
    searchMatches: null,
    responses: new Map([["files:src:", { root: "E:/repo", files: srcChildren }]]),
    pendingDirectories: new Map(),
    control: (_label, action, className) => Object.assign(makeStrictNode("button", className), { click: action }),
    sortedFiles: items => items || [],
    fileTwisty: () => makeStrictNode("span"), fileIcon: () => makeStrictNode("span"),
    createWorkspaceRepository: () => null, bytesLabel: size => `${size} B`,
    toggleDirectory() {}, openFile() {}, loadDirectoryChildren() {}, getContext: () => ({ threadId: "t1" }),
    onFileContextMenu: null, embedded: null,
  });
  rawVm.runInContext(
    sessionFiles.slice(sessionFiles.indexOf("export function displayWorkspacePath("),
      sessionFiles.indexOf("export function workspaceBranchLabel(")).replace(/^export /gm, "")
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("const parentPath ="), sessionFiles.indexOf("const revisionValid ="))
    + "\n" + sessionFiles.slice(sessionFiles.indexOf("  let listDataSignature ="), sessionFiles.indexOf("  function toggleDirectory(")),
    filesCtx
  );
  filesCtx.renderDirectory();
  const dirBtn = list.children[0], readmeBtn = list.children[1];
  assert.equal(list.replaceCount, 0);
  // 再次渲染同内容列表：按钮完全复用且不卸载。
  filesCtx.listResponse = structuredClone(filesCtx.listResponse);
  filesCtx.renderDirectory();
  assert.equal(list.children[0], dirBtn);
  assert.equal(list.children[1], readmeBtn);
  assert.equal(dirBtn.detachCount, 0);
  assert.equal(readmeBtn.detachCount, 0);
  // 展开 src 目录：仅在 src 下方插入 src/main.js，README.md 保持原 DOM 节点不卸载。
  filesCtx.expanded.add("src");
  filesCtx.renderDirectory();
  assert.equal(list.children.length, 3);
  assert.equal(list.children[0], dirBtn);
  assert.equal(list.children[2], readmeBtn, "展开其他目录时兄弟文件按钮须保持原节点");
  assert.equal(readmeBtn.detachCount, 0);
  assert.match(sessionFiles, /nextSignature\s*!==\s*listDataSignature/, "openDirectory 按内容签名判变");

  // 2) session-tools.js：后台轮询 refreshLive 不禁用刷新按钮，手动刷新才禁用；renderFiles 原位复用未变文件按钮。
  const refreshListButton = makeStrictNode("button");
  const refreshDetailButton = makeStrictNode("button");
  const busyStates = [];
  let pendingResolve = null;
  const toolsLiveCtx = rawVm.createContext({
    Set, Map, JSON, Promise, setTimeout: fn => { pendingResolve = fn; return 1; }, clearTimeout() {},
    liveTimer: null, liveRunning: false, livePending: false, liveFresh: false, liveManual: false, liveVersion: 1,
    liveInterval: 5000, project: { id: "p1", list: { files: [] } }, detailVisible: false, selectedFile: null,
    refreshListButton, refreshDetailButton,
    liveActive: () => true, readingSelection: () => false,
    refreshChanges: async () => {
      busyStates.push({ listDisabled: refreshListButton.disabled, detailDisabled: refreshDetailButton.disabled });
      return true;
    },
    setDetailNotice() {}, changesStatus: { textContent: "" },
  });
  rawVm.runInContext(
    sessionTools.slice(sessionTools.indexOf("  function scheduleLive("), sessionTools.indexOf("  function resumeLive(")),
    toolsLiveCtx
  );
  // 后台自动轮询：请求期间两个刷新按钮均不得被禁用。
  toolsLiveCtx.scheduleLive(0, false);
  await toolsLiveCtx.refreshLive();
  assert.deepEqual(busyStates[0], { listDisabled: false, detailDisabled: false }, "后台轮询不得禁用刷新按钮");
  // 用户手动点击刷新：请求期间禁用，结束后恢复。
  toolsLiveCtx.scheduleLive(0, true, true);
  await toolsLiveCtx.refreshLive();
  assert.deepEqual(busyStates[1], { listDisabled: true, detailDisabled: true }, "手动刷新期间应禁用刷新按钮");
  assert.equal(refreshListButton.disabled, false);
  assert.equal(refreshDetailButton.disabled, false);

  // renderFiles 原位复用未变文件按钮，同时更新 _changeFile 引用。
  const clickedChanges = [];
  const fileList = makeStrictNode("div");
  const p = {
    number: 1, rendered: "", listView: makeStrictNode("div"), buttons: new Map(), groups: new Map(),
    ui: { query: "", scrollTop: 0, collapsed: {} }, searchCollapsed: new Set(),
    list: {
      revision: "rev-1", root: "E:/repo",
      files: [{ path: "src/a.js", status: "M", section: "unstaged", repository: "" }]
    }
  };
  const toolsRenderCtx = rawVm.createContext({
    Set, Map, JSON, String, Array, Object,
    node: makeStrictNode, fileList, project: p, displayedProject: p, disposed: false,
    document: { activeElement: null }, navigationOwner: "nav-1",
    sections: [["unstaged", "未暂存"], ["staged", "已暂存"]],
    groupKey: (repo, sec) => `${repo}:${sec}`,
    detailKey: f => JSON.stringify([f.repository || "", f.section || "", f.path]),
    displayedPath: f => f.path,
    displayWorkspacePath: s => s || "", displayWorkspaceName: s => s || "",
    createWorkspaceBranch: () => makeStrictNode("span"),
    statusLabel: s => s,
    control: (_text, label, action, className) => {
      const b = makeStrictNode("button", className); b.title = label; b.setAttribute("aria-label", label); b.click = action; return b;
    },
    embedded: { onOpenChange: file => clickedChanges.push(file) },
    onFileContextMenu: null, ownsProject: () => true, getContext: () => ({}),
    attachList() {}, markViewChanged() {},
  });
  rawVm.runInContext(
    sessionTools.slice(sessionTools.indexOf("  function applyFold("), sessionTools.indexOf("  function setDetailNotice(")),
    toolsRenderCtx
  );
  toolsRenderCtx.renderFiles(p);
  const keyA = JSON.stringify(["", "unstaged", "src/a.js"]);
  const btnA = p.buttons.get(keyA);
  assert.ok(btnA);
  // revision 变为 rev-2，新增 src/b.js 且为 src/a.js 换上新对象引用：src/a.js 按钮保持原 DOM 节点且点击拿到新对象。
  const updatedFileA = { path: "src/a.js", status: "M", section: "unstaged", repository: "", tag: "v2" };
  p.list = {
    revision: "rev-2", root: "E:/repo",
    files: [updatedFileA, { path: "src/b.js", status: "A", section: "unstaged", repository: "" }]
  };
  toolsRenderCtx.renderFiles(p);
  assert.equal(p.buttons.get(keyA), btnA, "未变化文件的按钮在 revision 更新后须原位复用");
  assert.equal(btnA.detachCount, 0);
  btnA.click();
  assert.equal(clickedChanges[0].tag, "v2", "复用按钮点击应读取最新 _changeFile 数据");

  // 3) remote-access.js：设备列表多次轮询原位复用设备行与撤销按钮并同步最新设备对象。
  const remoteSource = await readFile(new URL("../../assets/harness/features/remote-access.js", import.meta.url), "utf8");
  const startIdx = remoteSource.indexOf("    // 设备列表：");
  const endIdx = remoteSource.indexOf("    updatePolling();");
  assert.ok(startIdx > 0 && endIdx > startIdx, "定位 remote-access.js 设备列表渲染块");
  const devicesList = makeStrictNode("div", "remote-access-devices");
  const revoked = [];
  const remoteCtx = rawVm.createContext({
    Set, Map, Array, Date, devicesList, busy: false,
    element: makeStrictNode, icon: () => makeStrictNode("span"),
    formatDateTime: ms => `T${ms}`,
    createButton: ({ label, accessibleLabel, className, disabled, onClick }) => {
      const b = makeStrictNode("button", className, label);
      b.setAttribute("aria-label", accessibleLabel); b.disabled = disabled; b.click = onClick; return b;
    },
    revokeDevice: dev => revoked.push(dev),
    status: { devices: [
      { id: "d1", name: "手机 A", expiresAtMs: 1000, lastSeenAtMs: 100 },
      { id: "d2", name: "平板 B", expiresAtMs: 1000, lastSeenAtMs: 200 },
    ] },
  });
  const renderDevicesFn = rawVm.runInContext(`(function renderDevices() {\n${remoteSource.slice(startIdx, endIdx)}\n})`, remoteCtx);
  renderDevicesFn();
  const rowD1 = devicesList.children[0];
  const revokeD1 = rowD1.children[2];
  assert.equal(devicesList.replaceCount, 0);
  // 轮询更新 d1 名称/时间并移除 d2：d1 行与撤销按钮保持同一 DOM 节点、不卸载，点击撤销传最新设备对象。
  remoteCtx.status = { devices: [{ id: "d1", name: "手机 A（新）", expiresAtMs: 1000, lastSeenAtMs: 999 }] };
  renderDevicesFn();
  assert.equal(devicesList.replaceCount, 0);
  assert.equal(devicesList.children.length, 1);
  assert.equal(devicesList.children[0], rowD1);
  assert.equal(rowD1.children[2], revokeD1, "已授权设备的撤销按钮在轮询期间须原位复用");
  assert.equal(rowD1.detachCount, 0);
  assert.equal(revokeD1.detachCount, 0);
  assert.equal(revokeD1.getAttribute("aria-label"), "撤销 手机 A（新） 授权");
  revokeD1.click();
  assert.equal(revoked[0].lastSeenAtMs, 999);
});


test("只读会话侧栏“…”禁用态对齐与二级子菜单原位同步：仅设备只读或离线禁用，单会话局部只读不连坐全侧栏", () => {
  // 1) 侧栏 .row-menu-button 的禁用态须与 shell.js 一致：单会话局部只读（如子智能体/缺失/外部占用）保留侧栏行菜单可用，
  // 仅设备级 session.readOnly === true 或离线时禁用，避免与 updateComposer 交替翻转闪烁。
  const h = recentSidebarHarness();
  h.context.connected = true;
  h.context.sidebarBusy = false;
  h.context.session.readOnly = false;
  h.context.renderSidebar();
  const rowMenuBtn = h.root.querySelector(".row-menu-button");
  assert.ok(rowMenuBtn, "存在侧栏行菜单按钮");
  assert.equal(rowMenuBtn.disabled, false, "设备可写且在线时，即便主面板处于局部只读会话也不应连坐禁用全侧栏行菜单");
  h.context.session.readOnly = true;
  h.context.renderSidebar();
  assert.equal(h.root.querySelector(".row-menu-button"), null, "设备级只读时隐藏侧栏行菜单");
  h.context.session.readOnly = false;
  h.context.connected = false;
  h.context.renderSidebar();
  assert.equal(h.root.querySelector(".row-menu-button")?.disabled, true, "全局离线时直接禁用侧栏行菜单");

  // 2) 通用弹层 skipUnchanged：父项未变时保持父按钮与子按钮原位并更新子按钮回调；静态子菜单内容变化时自动刷新子菜单。
  const ph = sessionFilterPopupHarness();
  const calls = [];
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => calls.push("sub-v1") }]
  }];
  ph.context.openPopup(ph.trigger);
  const popup = ph.context.activePopup;
  const parentBtn = popup.list.querySelector("button");
  popup.node.onkeydown({ target: parentBtn, key: "ArrowRight", preventDefault() {}, stopPropagation() {} });
  const submenu = popup.submenu;
  const subBtn = submenu.list.querySelector("button");
  let parentReplaces = 0, subReplaces = 0;
  const origParentReplace = popup.list.replaceChildren.bind(popup.list);
  const origSubReplace = submenu.list.replaceChildren.bind(submenu.list);
  popup.list.replaceChildren = (...a) => { parentReplaces += 1; return origParentReplace(...a); };
  submenu.list.replaceChildren = (...a) => { subReplaces += 1; return origSubReplace(...a); };

  // 同文案、换新回调闭包：父子按钮均原位保留不重建，点击子按钮执行新版回调。
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => calls.push("sub-v2") }]
  }];
  ph.context.renderPopup({ skipUnchanged: true });
  assert.equal(parentReplaces, 0, "父项未变时不重建父菜单");
  assert.equal(subReplaces, 0, "静态子菜单内容未变时不重建子菜单");
  assert.equal(popup.list.querySelector("button"), parentBtn);
  assert.equal(submenu.list.querySelector("button"), subBtn);
  // 子菜单文案实际变化时：父菜单仍不重建，但已展开的二级子菜单必须刷新反映最新项。
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [
      { value: "id", label: "复制会话 ID（新版）", action: () => calls.push("sub-v3") },
      { value: "cwd", label: "复制工作目录", action: () => calls.push("cwd") }
    ]
  }];
  ph.context.renderPopup({ skipUnchanged: true });
  assert.equal(parentReplaces, 0, "子菜单变化时父项本身仍保持原位不闪烁");
  assert.equal(subReplaces, 1, "静态子菜单内容变化时必须刷新已展开子菜单");
  assert.equal(submenu.list.querySelectorAll("button").length, 2);
  submenu.list.querySelectorAll("button")[0].click();
  assert.deepEqual(calls, ["sub-v3"]);
});


test("流式与后台重读边界防闪烁：定时消息保菜单原位更新、任务清单/子智能体/模型标签无变化不重建、定时任务后台静默原位刷新", async () => {
  function makeStrictNode(tag = "div", className = "", text = "") {
    const attrs = new Map(), classes = new Set(String(className).split(/\s+/).filter(Boolean));
    return {
      tag, tagName: tag.toUpperCase(), className, ownText: text ?? "", children: [],
      dataset: {}, style: {}, hidden: false, disabled: false, open: false, isConnected: true,
      parentElement: null, parentNode: null, replaceCount: 0, detachCount: 0,
      get textContent() { return this.ownText + this.children.map(c => c.textContent).join(""); },
      set textContent(v) { this.ownText = v ?? ""; this.children = []; },
      classList: {
        add: (...v) => v.forEach(x => classes.add(x)),
        remove: (...v) => v.forEach(x => classes.delete(x)),
        toggle: (x, on) => (on ?? !classes.has(x)) ? classes.add(x) : classes.delete(x),
        contains: x => classes.has(x),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      removeAttribute: k => attrs.delete(k),
      addEventListener() {}, removeEventListener() {},
      append(...xs) {
        for (const x of xs.filter(Boolean)) {
          if (x.parentElement && x.parentElement !== this) x.parentElement.removeChild(x);
          x.parentElement = x.parentNode = this;
          this.children.push(x);
        }
      },
      insertBefore(x, ref) {
        if (x.parentElement) {
          const old = x.parentElement.children.indexOf(x);
          if (old >= 0) x.parentElement.children.splice(old, 1);
        }
        x.parentElement = x.parentNode = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, x);
        else this.children.push(x);
        return x;
      },
      removeChild(x) {
        const i = this.children.indexOf(x);
        if (i >= 0) {
          this.children.splice(i, 1);
          x.parentElement = x.parentNode = null;
          x.detachCount += 1;
        }
        return x;
      },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...xs) {
        this.replaceCount += 1;
        for (const c of [...this.children]) this.removeChild(c);
        this.ownText = "";
        this.append(...xs);
      },
      contains(target) { return this === target || this.children.some(c => c.contains?.(target)); },
    };
  }

  // 1) renderScheduledMessages：后台重读返回同内容新数组不关菜单也不重建行/按钮，状态更新时原位复用按钮。
  const scheduledRoot = makeStrictNode("div");
  let popupClosed = 0, popupRenders = 0;
  const edited = [];
  const schedCtx = rawVm.createContext({
    Set, Map, WeakMap, JSON, Array, Object, String, Number, Date,
    $: sel => sel === "#scheduled-area" ? scheduledRoot : null,
    element: makeStrictNode,
    button: (text, label, onclick, className) => Object.assign(makeStrictNode("button", className, text), { title: label, onclick }),
    icon: () => makeStrictNode("span", "ui-icon"),
    scheduledDialog: null, dialogScope: "", selectedId: "t1", connected: true,
    busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    composerAttachmentsLoading: () => false, threadReadOnly: () => false,
    scheduledScope: () => "dev:t1", scheduledLoadedThread: "t1", scheduledLoadedScope: "dev:t1",
    scheduledMessages: [{ id: "m1", status: "scheduled", sendAtMs: 1700000000000, prompt: "早安", canCancel: true }],
    noScheduledMessages: [], renderedByRoot: new WeakMap(),
    statusLabels: { scheduled: "", running: "执行中", failed: "失败" },
    scheduledTimeLabel: ms => `T${ms}`, editBlock: () => "",
    activePopup: null,
    closePopup: () => { popupClosed += 1; schedCtx.activePopup = null; },
    renderPopup: () => { popupRenders += 1; },
    togglePopup() {}, openPopup() {},
    openScheduledMessageEditor: m => edited.push(m),
    cancelScheduledMessage() {},
  });
  wiredVm.runInContext(sourceSection("function renderScheduledMessages("), schedCtx);
  schedCtx.renderScheduledMessages();
  const row1 = scheduledRoot.children[0], menuBtn1 = row1.children[2];
  schedCtx.activePopup = { trigger: menuBtn1 };
  // 后台重读返回全新数组但内容等价：不得关闭菜单或销毁节点，且点击编辑读到最新对象。
  schedCtx.scheduledMessages = [{ id: "m1", status: "scheduled", sendAtMs: 1700000000000, prompt: "早安", canCancel: true, rev: 2 }];
  schedCtx.renderScheduledMessages();
  assert.equal(popupClosed, 0, "后台重读相同定时消息列表不得关闭已打开的操作菜单");
  assert.equal(scheduledRoot.children[0], row1);
  assert.equal(row1.children[2], menuBtn1);
  assert.equal(row1.detachCount, 0);
  menuBtn1.menuOptions[0].action();
  assert.equal(edited[0].rev, 2, "同内容跳过重建后仍须同步最新消息对象");
  // 文案变化但仍为同一条消息：原位更新行与按钮，不卸载且不关闭菜单。
  schedCtx.scheduledMessages = [{ id: "m1", status: "running", sendAtMs: 1700000000000, prompt: "早安（已更新）", canCancel: false }];
  schedCtx.renderScheduledMessages();
  assert.equal(popupClosed, 0);
  assert.equal(scheduledRoot.children[0], row1);
  assert.equal(row1.children[2], menuBtn1);
  assert.equal(menuBtn1.detachCount, 0);
  assert.ok(popupRenders >= 2);

  // 2) renderTurnPlan：相同 plan 重复调用（流式输出重渲染）不重复触发 list.replaceChildren()。
  const planCtx = rawVm.createContext({
    Map, JSON, Array, Object, selectedId: "t1",
    element: makeStrictNode, icon: () => makeStrictNode("span", "ui-icon"),
    turnPlanExpansion: new Map(), turnPlanNodes: new Map(),
  });
  wiredVm.runInContext(sourceSection("function renderTurnPlanTitle(", "function legacySentDisplayTurn("), planCtx);
  const samplePlan = [{ step: "步骤一", status: "inProgress" }, { step: "步骤二", status: "pending" }];
  const planBlock = planCtx.renderTurnPlan(samplePlan, "turn-1", "turn-1");
  const planList = planBlock.children[1];
  assert.equal(planList.replaceCount, 1);
  planCtx.renderTurnPlan(structuredClone(samplePlan), "turn-1", "turn-1");
  planCtx.renderTurnPlan(structuredClone(samplePlan), "turn-1", "turn-1");
  assert.equal(planList.replaceCount, 1, "计划内容未变化时不得重复重建任务列表节点");
  planCtx.renderTurnPlan([{ step: "步骤一", status: "completed" }, { step: "步骤二", status: "inProgress" }], "turn-1", "turn-1");
  assert.equal(planList.replaceCount, 2, "计划内容实际更新时应正常刷新");

  // 3) renderSubagentItem 与 syncRelatedModelDisplay：无变化重复调用不触发 replaceChildren()。
  const subCtx = rawVm.createContext({
    JSON, Array, String, Object, selectedId: "parent-1", relatedSessionView: null,
    element: makeStrictNode, subagentsEnabled: () => true, validRelatedThreadId: () => true,
    subagentName: item => item.name, subagentPresentation: () => ({ state: "running", label: "运行中", active: true, failed: false }),
    subagentThreadIds: item => [item.id], openRelatedThread: async () => {}, notice() {},
  });
  wiredVm.runInContext(
    sourceSection("function subagentIcon(", "function renderSubagentItem(") + "\n" + sourceSection("function renderSubagentItem("),
    subCtx
  );
  const card = subCtx.renderSubagentItem({ id: "sub-1", name: "分析员" }, null, true);
  assert.equal(card.replaceCount, 1);
  subCtx.renderSubagentItem({ id: "sub-1", name: "分析员" }, card, true);
  assert.equal(card.replaceCount, 1, "子智能体名称与状态未变时不重建卡片子节点");

  const modelBadge = makeStrictNode("div");
  const tdCtx = rawVm.createContext({
    JSON, String, $: sel => sel === "#related-session-model" ? modelBadge : null,
    element: makeStrictNode, selectedId: "sub-1", relatedSessionView: { kind: "subagent", threadId: "sub-1" },
    normalizeRelatedView: v => v, transcriptModelName: m => m, effortLabels: { high: "高" },
    currentThreadDisplay: () => ({ viewKind: "subagent", model: "gpt-5.4", reasoningEffort: "high" }),
  });
  wiredVm.runInContext(sourceSection("function syncRelatedModelDisplay(", "function rememberThreadDisplay("), tdCtx);
  tdCtx.syncRelatedModelDisplay();
  assert.equal(modelBadge.replaceCount, 1);
  tdCtx.syncRelatedModelDisplay();
  assert.equal(modelBadge.replaceCount, 1, "顶栏关联模型未变化时不重建子节点");

  // 4) 核对 scheduled-tasks.js 后台静默原位复用、session-aux-controller.js pendingArea 签名守卫与 session-tools.js 仓库缓存清理契约。
  const [scheduledTasksSrc, auxControllerSrc, toolsSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-aux-controller.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-tools.js", import.meta.url), "utf8"),
  ]);
  assert.match(scheduledTasksSrc, /async function refreshTasks\(\{\s*background\s*=\s*false\s*\}\s*=\s*\{\}\)/);
  assert.match(scheduledTasksSrc, /const refreshOnEvent\s*=\s*\(\)\s*=>\s*void refreshTasks\(\{\s*background:\s*true\s*\}\)/);
  assert.match(scheduledTasksSrc, /const taskNodes\s*=\s*new Map\(\)/);
  assert.match(auxControllerSrc, /pendingArea\.dataset\.pendingSignature\s*=\s*sig/);
  assert.match(toolsSrc, /renderedSymbolMarkup\s*!==\s*nextSymbolMarkup/);
  assert.match(toolsSrc, /p\.repos\?\.clear\(\)/);
});


test("PC 右侧只读子代理标签页显示 36px 极简单行元信息条（AGY/Codex/Claude 统一）且不影响侧边会话与手机整页", async () => {
  const makeNode = (tag = "div") => {
    const classes = new Set();
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(), hidden: false, disabled: false, textContent: "", title: "", dataset: {}, children: [],
      classList: {
        toggle(name, force) { if (force === undefined) classes.has(name) ? classes.delete(name) : classes.add(name); else if (force) classes.add(name); else classes.delete(name); },
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, has(name) { return classes.has(name); },
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      removeAttribute(name) { attrs.delete(name); },
      replaceChildren(...items) { this.children = items; },
      append(...items) { this.children.push(...items); },
      querySelector() { return null; },
    };
    return node;
  };
  const element = (tag, className = "", text = "") => {
    const n = makeNode(tag);
    if (className) n.className = className;
    if (text) n.textContent = text;
    return n;
  };
  const nodes = new Map([
    [".workspace", makeNode("div")], ["#open-sidebar", makeNode("button")], ["#connection-state", makeNode("button")],
    ["#open-session-tools", makeNode("button")], ["#related-session-back", makeNode("button")],
    ["#related-session-model", makeNode("span")], ["#related-session-readonly-badge", makeNode("span")],
    ["#composer", makeNode("form")], ["#thread-ownership", makeNode("div")],
    ["#side-thread-expired", makeNode("div")], ["#pending-area", makeNode("div")],
  ]);
  let display = null;
  const ctx = rawVm.createContext({
    JSON, String, Map, Set,
    $: sel => nodes.get(sel) || null,
    element,
    session: { device: { id: "dev-1", createdAtMs: 1 }, readOnly: false },
    selectedId: "", thread: null, relatedSessionView: null, relatedThreadViews: new Map(),
    relatedBackPending: false, relatedExitTransition: null, workspaceSidePanel: true,
    normalizeRelatedView: v => v, validRelatedThreadId: () => true,
    rememberRelatedView: (id, kind, parent, name) => ({ threadId: id, kind, parentThreadId: parent, name }),
    setRelatedSessionView(v) { this.relatedSessionView = v; },
    syncSideThreadPresence() {}, sideThreadExpired: () => false, threadOwnedElsewhere: () => false,
    syncSideThreadUnread() {}, sessionMenu: null, syncRelatedSidebarLayout: null, scheduleRelatedSessionCheck() {},
    currentThreadDisplay: () => display,
    transcriptModelName: id => id,
    effortLabels: { high: "高", xhigh: "极高", max: "Max" },
  });
  vm.runInContext([
    sourceSection("function syncRelatedModelDisplay(", "function rememberThreadDisplay("),
    sourceSection("function syncRelatedSessionLayout()", "function finishRelatedSessionExit("),
  ].join("\n"), ctx);

  // 1) PC 右侧同文档只读子代理面板（AGY / Codex / Claude 统一）：检查 conversation-pane.js 与 style.css 方案 B 结构与样式契约
  const paneSrc = await readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8");
  const styleSheet = loadHarnessCss();
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(paneSrc, /related-session-readonly-badge[^"]*",\s*"只读子智能体"/);
  assert.match(paneSrc, /conversation-pane-meta/);
  assert.doesNotMatch(stripComments(paneSrc), /thread-state-header|outcomeSlot/, "只读子智能体顶部元信息条按 UI-001 不渲染状态图标");
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "display", "flex"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "align-items", "center"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "gap", "8px"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "min-height", "36px"));
  assert.equal(styleSheet.findRules(/\.thread-state-header\b/).length, 0, "标题区与元信息条状态图标样式已按 UI-001 移除");
  assert.doesNotMatch(styleSheet.strippedCss, /\.thread-state-header\b/, "标题区与元信息条状态图标样式已按 UI-001 移除");
  assert.equal(styleSheet.findRules(/html\[data-workspace-side-panel=true\]/).length, 0, "旧 iframe data-workspace-side-panel 样式已彻底移除");
  assert.doesNotMatch(styleSheet.strippedCss, /html\[data-workspace-side-panel=true\]/, "旧 iframe data-workspace-side-panel 样式已彻底移除");

  // 2) 主页面/手机整页侧边会话：不加 related-session-readonly，不显示只读标识与顶栏模型
  ctx.selectedId = "side-1";
  ctx.thread = { id: "side-1", viewKind: "side", readOnly: false, parentThreadId: "parent-1", model: "gpt-5.4", reasoningEffort: "high" };
  ctx.relatedSessionView = { threadId: "side-1", kind: "side", parentThreadId: "parent-1" };
  display = ctx.thread;
  ctx.syncRelatedSessionLayout();
  assert.equal(nodes.get(".workspace").classList.has("related-session-readonly"), false);
  assert.equal(nodes.get("#related-session-readonly-badge").hidden, true);
  assert.equal(nodes.get("#related-session-model").hidden, true);

  // 3) 手机/Android 整页关联子代理：保留返回按钮与模型，不显示 PC 专用只读标识
  for (const sample of [
    { id: "antigravity-agent-p__c", model: "gemini-4-neon", effort: "xhigh", label: "极高" },
    { id: "codex-sub-1", model: "gpt-5.4", effort: "high", label: "高" },
    { id: "claude-agent-p-1", model: "claude-opus-4-6", effort: "max", label: "Max" },
  ]) {
    ctx.selectedId = sample.id;
    ctx.thread = { id: sample.id, viewKind: "subagent", readOnly: true, parentThreadId: "parent-1", model: sample.model, reasoningEffort: sample.effort };
    ctx.relatedSessionView = { threadId: sample.id, kind: "subagent", parentThreadId: "parent-1" };
    display = ctx.thread;
    ctx.syncRelatedSessionLayout();
    assert.equal(nodes.get(".workspace").classList.has("related-session-readonly"), true, sample.id);
    assert.equal(nodes.get("#related-session-readonly-badge").hidden, true);
    assert.equal(nodes.get("#related-session-back").hidden, false);
    assert.equal(nodes.get("#related-session-model").hidden, false);
    assert.equal(nodes.get("#related-session-model").children[0].textContent, sample.model);
    assert.equal(nodes.get("#related-session-model").children[1].textContent, sample.label);
  }
});


test("图片放大预览右键菜单宿主与交互隔离：模态 dialog 内弹层不挂到外部避免 inert，菜单展开时点空白先关菜单且弹窗关闭同步清理弹层", async () => {
  // 1) popup.js 架构防线：触发器位于已打开的模态 dialog 内时，即使外部误传 document.body 作为 host，弹层仍挂载在 dialog 内部。
  const h = sessionFilterPopupHarness();
  const dialog = h.element("dialog");
  dialog.open = true;
  const img = h.element("img");
  img.menuOptions = [{ value: "copyImage", label: "复制图片", icon: "copy", action() {} }];
  dialog.append(img);
  img.closest = selector => selector.includes("dialog") ? dialog : null;
  h.context.document.body.append(dialog);
  h.context.openPopup(img, { position: { x: 100, y: 100 }, focus: false, host: h.context.document.body });
  const popup = h.context.activePopup;
  assert.ok(popup, "弹层应正常打开");
  assert.equal(dialog.contains(popup.node), true, "模态 dialog 内触发的弹层必须挂载在 dialog 子树内，防止被浏览器置为 inert");
  h.context.closePopup();

  // 2) attachments.js bindMediaPreviewDismiss：右键菜单展开期间点击菜单外空白不得误关预览，菜单关闭后再点空白才关闭。
  const attachmentsSrc = await readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8");
  let closed = 0, popupVisible = true;
  const listeners = new Map();
  const dialogNode = {
    addEventListener: (k, fn) => listeners.set(k, fn),
    removeEventListener() {},
    close() { closed += 1; },
    querySelector: sel => popupVisible && sel.includes("ui-popup") ? { id: "active-popup" } : null,
  };
  const mediaNode = {
    naturalWidth: 100, naturalHeight: 100,
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 100, height: 100, right: 200, bottom: 200 })
  };
  const dismissCtx = rawVm.createContext({
    Set, Math, Object,
    document: { getElementById: id => popupVisible && id === "active-popup" ? { id } : null },
    getComputedStyle: () => ({ objectFit: "contain" }),
  });
  rawVm.runInContext(
    attachmentsSrc.slice(attachmentsSrc.indexOf("export function mediaPreviewContainsPoint("),
      attachmentsSrc.indexOf("export function openVideoPreview(")).replace(/^export /gm, ""),
    dismissCtx
  );
  const dispose = dismissCtx.bindMediaPreviewDismiss(dialogNode, mediaNode, mediaNode);
  const clickOutside = () => {
    const ev = { pointerId: 1, isPrimary: true, button: 0, clientX: 10, clientY: 10,
      target: { closest: () => null }, preventDefault() {}, stopPropagation() {} };
    listeners.get("pointerdown")(ev);
    listeners.get("pointerup")(ev);
    listeners.get("click")(ev);
  };
  clickOutside();
  assert.equal(closed, 0, "右键菜单展开时点击背景空白只能关闭菜单，不得连带关闭图片预览");
  popupVisible = false;
  // 点在 .ui-popup 容器边距上同样不得关闭预览
  const evPopup = { pointerId: 2, isPrimary: true, button: 0, clientX: 10, clientY: 10,
    target: { closest: sel => sel.includes(".ui-popup") ? {} : null }, preventDefault() {}, stopPropagation() {} };
  listeners.get("pointerdown")(evPopup);
  listeners.get("pointerup")(evPopup);
  listeners.get("click")(evPopup);
  assert.equal(closed, 0, "点击右键菜单容器本身不得关闭图片预览");
  clickOutside();
  assert.equal(closed, 1, "右键菜单关闭后再次点击背景空白应正常关闭图片预览");
  dispose();

  // 3) 关键入口与顶层提示契约核对
  const [mediaStateSrc, mediaSrc, previewSrc, noticeSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/messages/media-state.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/media.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/notice.js", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(mediaStateSrc, /bindImageContextMenu\(preview,\s*preview,\s*\{\s*host:\s*document\.body\s*\}\)/,
    "图片预览 dialog 内禁止将右键菜单挂到 document.body");
  assert.match(mediaStateSrc, /bindImageContextMenu\(preview,\s*preview\)/);
  assert.match(mediaStateSrc, /if\s*\(activePopup\s*&&\s*\(activePopup\.trigger\s*===\s*preview\s*\|\|\s*dialog\.contains\(activePopup\.node\)\)\)\s*closePopup\(\)/);
  assert.match(mediaSrc, /if\s*\(desktopUrl\)\s*\{[\s\S]*?bindImageContextMenu\(link,\s*image\)/);
  assert.match(previewSrc, /bindImageContextMenu\(picture,\s*picture\)/);
  assert.match(previewSrc, /event\.key\s*===\s*"Escape"\s*&&\s*activePopup/);
  assert.match(noticeSrc, /document\.querySelector\?\.\("dialog\[open\]"\)[\s\S]*?node\.hidePopover\(\);[\s\S]*?node\.showPopover\(\);/);
});


test("图片复制剪贴板：内联 data: PNG/SVG 绕过 fetch 避免 CSP 阻断并转为 PNG，同源图片走同步 Promise 写入与降级重试", async () => {
  const clipboardSrc = await readFile(new URL("../../assets/harness/ui/clipboard.js", import.meta.url), "utf8");
  const notices = [], fetches = [], writes = [], loadedImgSrcs = [];
  let createBitmapCalls = 0, failPromiseItem = false;
  class FakeClipboardItem {
    constructor(data) { this.data = data; }
  }
  class FakeImage {
    set src(value) {
      loadedImgSrcs.push(value);
      this.naturalWidth = 24; this.naturalHeight = 24;
      queueMicrotask(() => this.onload?.());
    }
  }
  const fakeCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb, type) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type }))
  });
  const ctx = rawVm.createContext({
    Blob, Uint8Array, Promise, Error, String, Object, Array, atob, btoa, decodeURIComponent,
    Image: FakeImage,
    ClipboardItem: FakeClipboardItem,
    document: { createElement: tag => tag === "canvas" ? fakeCanvas() : {} },
    navigator: {
      clipboard: {
        write: async items => {
          const raw = items[0].data["image/png"];
          if (failPromiseItem && typeof raw?.then === "function") throw new TypeError("Promise unsupported");
          const resolved = await raw;
          writes.push({ wasPromise: typeof raw?.then === "function", type: resolved.type, size: resolved.size });
        }
      }
    },
    fetch: async url => {
      fetches.push(url);
      if (url.startsWith("data:")) throw new TypeError("Refused by CSP connect-src");
      return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array([255, 216, 255])], { type: "image/jpeg" }) };
    },
    createImageBitmap: async () => {
      createBitmapCalls += 1;
      return { width: 32, height: 32, close() {} };
    },
    remoteMediaCandidates: url => [url],
    notice: (msg, err) => notices.push({ msg, err: !!err }),
  });
  rawVm.runInContext(clipboardSrc.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""), ctx);

  // 1) 内联 data:image/png：直接内存解码，零 fetch 调用，同步传入 Promise 保活用户手势。
  const pngData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  assert.equal(await ctx.copyImage({ originalImageSource: pngData }), true);
  assert.equal(fetches.length, 0, "data: PNG 不得走 fetch 避免被 CSP connect-src 拦截");
  assert.equal(writes[0].wasPromise, true);
  assert.equal(writes[0].type, "image/png");
  assert.equal(notices.at(-1).msg, "图片已复制");

  // 2) 内联 data:image/svg+xml（含非 base64 URL 编码形式）：零 fetch，跳过 createImageBitmap，走 data: Image + canvas 转 PNG。
  const svgEncoded = "data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20width%3D'16'%20height%3D'16'%2F%3E";
  assert.equal(await ctx.copyImage({ originalImageSource: svgEncoded }), true);
  assert.equal(fetches.length, 0, "data: SVG 不得走 fetch");
  assert.equal(createBitmapCalls, 0, "SVG 不得调用会抛解码错的 createImageBitmap");
  assert.equal(loadedImgSrcs[0], svgEncoded, "SVG 须直接以 data: URL 载入 Image 以满足 img-src CSP");
  assert.equal(writes[1].type, "image/png");

  // 3) 同源 /api/images/... JPEG + 老环境不支持 ClipboardItem Promise：降级为 resolved Blob 写入并成功转 PNG。
  failPromiseItem = true;
  assert.equal(await ctx.copyImage({ originalImageSource: "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa" }), true);
  assert.deepEqual(fetches, ["/api/images/aaaaaaaaaaaaaaaaaaaaaaaa"]);
  assert.equal(createBitmapCalls, 1);
  assert.equal(writes[2].wasPromise, false, "不支持 Promise 形式的 ClipboardItem 时应回退为 Blob 写入");
  assert.equal(writes[2].type, "image/png");
  assert.equal(notices.at(-1).msg, "图片已复制");
});


test("文件图片内容区仅静态完整展示且不可滚动，点击后调用现有图片预览弹窗并按标签生命周期收口", async () => {
  const styleCss = loadHarnessCss();
  const [filePreviewSrc, sessionFilesSrc, mediaStateSrc, workspacePreviewSrc, imageZoomSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/file-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-files.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/media-state.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/image-zoom.js", import.meta.url), "utf8"),
  ]);

  // 1) file-preview.js mountPicture：不绑定页内缩放，未加载完成前点击不弹窗，加载后写入尺寸变量、支持右键复制与点击弹窗，支持仅关弹窗与彻底释放。
  const contextMenus = [], opened = [];
  let previewCloseCount = 0;
  const makeNode = tagName => {
    const attrs = new Map(), props = new Map(), listeners = new Map();
    return {
      tagName: tagName.toUpperCase(),
      children: [],
      hidden: false,
      className: "",
      textContent: "",
      style: {
        setProperty(k, v) { props.set(k, v); },
        getPropertyValue(k) { return props.get(k) || ""; },
        removeProperty(k) { props.delete(k); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); if (k === "src") delete this.src; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = { preventDefault() {}, stopPropagation() {} }) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      append(...items) { this.children.push(...items); },
      listeners,
    };
  };
  const body = makeNode("div");
  const ctx = rawVm.createContext({
    AbortController,
    document: { createElement: makeNode, createTextNode: text => ({ text }) },
    createButton: ({ label, onClick }) => Object.assign(makeNode("button"), { textContent: label, onClick }),
    bindImageContextMenu: (trigger, image) => contextMenus.push({ trigger, image }),
    fetch: async () => ({ status: 200 }),
  });
  rawVm.runInContext(
    filePreviewSrc.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""),
    ctx
  );
  const resource = `/api/workspace/media/${"b".repeat(64)}`;
  const dispose = ctx.mountPicture(
    { kind: "picture", path: "docs/demo/wide.png", resource },
    body,
    () => {},
    (trigger, image) => {
      opened.push({ trigger, image });
      return { close() { previewCloseCount += 1; } };
    }
  );
  const stage = body.children[0];
  const viewport = stage.children[0];
  const trigger = viewport.children[0];
  const img = trigger.children[0];
  assert.equal(stage.className, "file-preview-stage");
  assert.equal(viewport.className, "file-image-viewport", "文件图片容器不得再挂 .image-preview-viewport 页内缩放壳");
  assert.equal(viewport.listeners.has("wheel"), false, "文件图片容器不得绑定滚轮缩放监听");
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.className, "file-image-trigger");
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
  assert.equal(img.className, "file-image-preview");
  assert.equal(img.originalImageSource, resource);
  assert.equal(viewport.hidden, true, "加载完成前隐藏图片容器");
  assert.equal(contextMenus.length, 1);
  assert.equal(contextMenus[0].trigger, trigger);
  assert.equal(contextMenus[0].image, img);

  // 未加载完成时点击不得打开弹窗
  trigger.dispatch("click");
  assert.equal(opened.length, 0);

  // 图片加载完成后展示并写入尺寸变量，点击打开现有图片预览弹窗
  img.naturalWidth = 2400;
  img.naturalHeight = 1200;
  img.onload();
  assert.equal(viewport.hidden, false);
  assert.equal(img.style.getPropertyValue("--file-image-width"), "2400px");
  assert.equal(img.style.getPropertyValue("--file-image-ratio"), "2");
  trigger.dispatch("click");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].trigger, trigger);
  assert.equal(opened[0].image.originalImageSource, resource);
  assert.equal(opened[0].image.alt, "docs/demo/wide.png");

  // 标签隐藏时仅关闭弹窗，保留已加载图片；彻底释放时再次清理并移除 src
  dispose.closePreview();
  assert.equal(previewCloseCount, 1);
  assert.equal(img.src, resource, "隐藏标签关闭弹窗时不得卸载原文件图片");
  trigger.dispatch("click");
  assert.equal(opened.length, 2);
  dispose();
  assert.equal(previewCloseCount, 2);
  assert.equal(img.src, undefined);

  // 2) ui/image-zoom.js：无显式宽高的 SVG 在绝对定位下 offsetWidth > naturalWidth 时，须按实际布局尺寸缩放以完整显示在视口内。
  const zoomViewport = {
    clientWidth: 1106, clientHeight: 479,
    classList: { toggle() {} },
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1106, height: 479 }),
  };
  const svgImage = { naturalWidth: 150, naturalHeight: 150, offsetWidth: 553, offsetHeight: 553, style: {} };
  const zoomCtx = rawVm.createContext({
    Map, Math,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  rawVm.runInContext(imageZoomSrc.replace(/^export /gm, ""), zoomCtx);
  const disposeZoom = zoomCtx.enableImagePreviewZoom(zoomViewport, svgImage);
  const match = svgImage.style.transform.match(/scale\(([^)]+)\)/);
  assert.ok(match, "弹窗缩放应写入 scale 变换");
  assert.ok(Math.abs(Number(match[1]) - (479 / 553)) < 1e-4, "无显式宽高的 SVG 必须按 offsetHeight 完整缩放到视口高度内");
  disposeZoom();

  // 3) 跨文件接线与样式契约核对
  assert.doesNotMatch(filePreviewSrc, /enableImagePreviewZoom/, "file-preview.js 不再启用页内缩放");
  assert.match(sessionFilesSrc, /mountPicture\(value,\s*body,\s*invalidatePreview,\s*openImagePreview\)/);
  assert.match(sessionFilesSrc, /mountPicture\(\{\s*\.\.\.value,\s*resource:\s*source\s*\},\s*body,\s*invalidatePreview,\s*openImagePreview\)/);
  assert.match(sessionFilesSrc, /setVisible\(value\)\s*\{\s*if\s*\(!value\)\s*\{[\s\S]*?releasePreview\?\.closePreview\?\.\(\);[\s\S]*?\}\s*\}/);
  assert.match(mediaStateSrc, /workspaceSource\s*=\s*\/\^\\\/api\\\/workspace\\\/media\\\/\[a-f0-9\]\{64\}\$\/u\.test\(source\)/);
  assert.match(mediaStateSrc, /preview\.src\s*=\s*desktopSource\s*\|\|\s*workspaceSource\s*\?\s*source/);
  assert.match(workspacePreviewSrc, /workspaceSource\s*=\s*\/\^\\\/api\\\/workspace\\\/media\\\/\[a-f0-9\]\{64\}\$\/u\.test\(raw\)/);
  assert.match(workspacePreviewSrc, /enableImagePreviewZoom\(viewport,\s*picture,\s*mediaPreviewContainsPoint\)/);
  assert.ok(styleCss.hasDeclaration(".session-files-content.session-files-media-content", "display", "flex"));
  assert.ok(styleCss.hasDeclaration(".session-files-content.session-files-media-content", "overflow", "hidden"));
  assert.ok(styleCss.hasDeclaration(".file-image-viewport", "overflow", "hidden"));
  assert.ok(styleCss.hasDeclaration(".file-image-viewport", "container-type", "size"));
  assert.ok(
    styleCss.hasAnyDeclaration(".file-image-preview", "max-width", "100cqw")
      && styleCss.hasAnyDeclaration(".file-image-preview", "max-height", "100cqh")
      && styleCss.hasDeclaration(".file-image-preview", "width", /100cqw[\s\S]*100cqh/),
  );
  assert.ok(styleCss.hasDeclaration("#image-preview-dialog", "position", "fixed"));
  assert.ok(styleCss.hasDeclaration("#image-preview-dialog", "inset", "0"));
  assert.ok(styleCss.hasDeclaration("#video-preview-dialog", "position", "fixed"));
  assert.ok(styleCss.hasDeclaration("#video-preview-dialog", "inset", "0"));
});


test("方案 B 统一右键与复制菜单：快捷键提示、正文选区/输入框接管、二级自适应子菜单与全站收口契约", async () => {
  const styleCss = loadHarnessCss();
  const [
    menuPartsSrc, popupSrc, textMenuSrc, mediaMenuSrc, actionsSrc,
    sessionToolsSrc, markdownSrc, listSrc, queueSrc, scheduledSrc,
    sessionMenuSrc, appSrc, previewSrc, desktopRs
  ] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/text-context-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/media-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/sidebar/actions.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-tools.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/markdown.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/sidebar/list.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/queue/queue.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/scheduled-message.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/app.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves/src-tauri/src/desktop.rs", import.meta.url), "utf8"),
  ]);

  // 1) createMenuItem 支持方案 B 右侧快捷键提示与 COMPACT_CONTEXT_MENU_MIN_WIDTH = 112
  const makeNode = (tag, className = "", text = "") => {
    const attrs = new Map();
    const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
    const node = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      className,
      textContent: text,
      children: [],
      style: {},
      dataset: {},
      disabled: false,
      classList: {
        add(...names) { for (const n of names) classes.add(n); node.className = [...classes].join(" "); },
        contains(n) { return classes.has(n); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) { this.children.push(...items); },
      closest: () => null,
    };
    return node;
  };
  const partsCtx = rawVm.createContext({
    element: (tag, cls, text) => makeNode(tag, cls, text),
    button: (text, label, onClick, cls) => {
      const b = makeNode("button", cls, text);
      b.setAttribute("aria-label", label);
      b.onclick = onClick;
      return b;
    },
    icon: name => makeNode("span", `ui-icon icon-${name}`),
  });
  rawVm.runInContext(menuPartsSrc.replace(/^import .*$/gm, "").replace(/^export /gm, ""), partsCtx);
  assert.equal(rawVm.runInContext("COMPACT_CONTEXT_MENU_MIN_WIDTH", partsCtx), 112);
  const copyItem = partsCtx.createMenuItem({
    label: "复制", icon: "copy", shortcut: "Ctrl+C", ariaKeyShortcuts: "Control+C",
    className: "popup-option", labelClassName: "popup-option-label"
  });
  assert.equal(copyItem.getAttribute("aria-keyshortcuts"), "Control+C");
  const shortcutNode = copyItem.children.find(child => child.classList.contains("menu-shortcut"));
  assert.ok(shortcutNode, "方案 B 菜单项须渲染右侧 .menu-shortcut 提示");
  assert.equal(shortcutNode.textContent, "Ctrl+C");
  assert.equal(shortcutNode.getAttribute("aria-hidden"), "true");

  // 2) ui/text-context-menu.js：正文选区、空白处、业务优先、触屏保留、普通输入与 #prompt 富文本行为
  let openedPopup = null, activePopupState = null, closeCount = 0;
  const copiedTexts = [], notices = [];
  let clipboardCopyResult = true;
  let clipboardReadResult = { ok: true, text: "line1\r\nline2" };
  let androidFlag = false;
  let desktopFlag = true;
  let selectionState = null;
  let platformName = "Win32";
  const listeners = new Map();
  const fakeRoot = {
    addEventListener(name, handler) { listeners.set(name, handler); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const textCtx = rawVm.createContext({
    Set, Math, Object, String, Array, Promise,
    isAndroidContainer: () => androidFlag,
    COMPACT_CONTEXT_MENU_MIN_WIDTH: 112,
    copyText: async (text, opts) => {
      copiedTexts.push({ text, silent: !!opts?.silent });
      return clipboardCopyResult;
    },
    readClipboardText: async () => clipboardReadResult,
    notice: (msg, err) => notices.push({ msg, err: !!err }),
    get activePopup() { return activePopupState; },
    closePopup: () => { closeCount++; activePopupState = null; },
    openPopup: (anchor, opts) => { openedPopup = { anchor, opts }; activePopupState = { trigger: anchor, node: {} }; },
    document: {
      body: { isConnected: true, closest: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }) },
      createRange: () => ({
        selected: null,
        selectNodeContents(node) { this.selected = node; },
      }),
    },
    Event: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    InputEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
  });
  textCtx.globalThis = textCtx;
  textCtx.navigator = { get platform() { return platformName; } };
  textCtx.window = { getSelection: () => selectionState };
  textCtx.matchMedia = () => ({ matches: false });
  rawVm.runInContext(textMenuSrc.replace(/^import .*$/gm, "").replace(/^export /gm, ""), textCtx);
  const disposeTextMenu = textCtx.installTextContextMenu({ root: fakeRoot, isDesktopClient: () => desktopFlag });
  const dispatchContext = event => {
    const ev = { defaultPrevented: false, clientX: 120, clientY: 80, pointerType: "mouse",
      preventDefault() { this.defaultPrevented = true; }, ...event };
    listeners.get("contextmenu")(ev);
    return ev;
  };

  // 2a) 正文选区命中坐标弹出方案 B 单项「复制 Ctrl+C」，未命中选区的空白处关闭旧弹层且不弹新菜单
  const paragraph = {
    nodeType: 1, tagName: "P", isConnected: true, hidden: false,
    closest: () => null, getBoundingClientRect: () => ({ left: 100, top: 60, right: 400, bottom: 100, width: 300, height: 40 }),
  };
  selectionState = {
    isCollapsed: false, rangeCount: 1,
    toString: () => "Elves 选中正文",
    getRangeAt: () => ({
      getClientRects: () => [{ left: 100, top: 70, right: 220, bottom: 92, width: 120, height: 22 }],
    }),
  };
  const evSelected = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
  assert.equal(evSelected.defaultPrevented, true);
  assert.ok(openedPopup, "选区内右键应弹出 HTML 复制菜单");
  assert.equal(openedPopup.anchor.popupClassName, "text-context-popup thread-row-popup");
  assert.equal(openedPopup.anchor.popupWidth, 112);
  assert.equal(openedPopup.anchor.popupAutoWidth, true);
  assert.equal(openedPopup.opts.managesAria, false);
  assert.equal(openedPopup.opts.preserveSelection, true);
  assert.equal(openedPopup.anchor.contains(), false, "右键菜单锚点不吞掉外部点击检测");
  assert.deepEqual(
    JSON.parse(JSON.stringify(openedPopup.anchor.menuOptions.map(o => [o.label, o.icon, o.shortcut]))),
    [["复制", "copy", "Ctrl+C"]]
  );
  await openedPopup.anchor.menuOptions[0].action();
  assert.equal(copiedTexts.at(-1).text, "Elves 选中正文");

  // 未命中选区空白处：不弹菜单、关闭已有弹层、桌面端屏蔽原生菜单
  openedPopup = null;
  const evBlank = dispatchContext({ target: paragraph, clientX: 500, clientY: 300 });
  assert.equal(openedPopup, null, "选区外空白处右键不应弹出复制菜单");
  assert.equal(closeCount, 1, "点空白处右键应关闭先前打开的弹层");
  assert.equal(evBlank.defaultPrevented, true, "桌面端空白处右键须屏蔽原生菜单");

  // 2b) 业务已消费的 contextmenu、已打开弹层内部、以及触屏/Android 均不被接管
  openedPopup = null;
  dispatchContext({ target: paragraph, clientX: 150, clientY: 82, defaultPrevented: true });
  assert.equal(openedPopup, null, "已有业务自定义右键（defaultPrevented=true）不得被全局文本菜单覆盖");
  const insidePopupNode = { nodeType: 1, tagName: "BUTTON", closest: sel => sel.includes(".ui-popup") ? {} : null };
  dispatchContext({ target: insidePopupNode, clientX: 150, clientY: 82 });
  assert.equal(openedPopup, null, "已打开菜单内部右键不得嵌套弹出新菜单");
  androidFlag = true;
  const evAndroid = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
  assert.equal(openedPopup, null);
  assert.equal(evAndroid.defaultPrevented, false, "Android 容器保留系统原生选字菜单");
  androidFlag = false;
  const evTouch = dispatchContext({ target: paragraph, clientX: 150, clientY: 82, pointerType: "touch" });
  assert.equal(openedPopup, null);
  assert.equal(evTouch.defaultPrevented, false, "触屏长按保留系统原生选字菜单");

  // 2c) 普通 <input> 右键：剪切/复制/粘贴/全选、单行去换行、剪切复制失败不删词、密码框禁切/复、macOS 显示 ⌘
  const inputEvents = [];
  const textInput = {
    nodeType: 1, tagName: "INPUT", type: "text", value: "hello world",
    selectionStart: 0, selectionEnd: 5, readOnly: false, disabled: false, isConnected: true, hidden: false,
    closest(sel) { return sel.includes("input") ? this : null; },
    getBoundingClientRect: () => ({ left: 20, top: 20, right: 220, bottom: 56, width: 200, height: 36 }),
    focus() {},
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    setRangeText(rep, s, e, mode) {
      this.value = this.value.slice(0, s) + rep + this.value.slice(e);
      const pos = mode === "start" ? s : s + rep.length;
      this.selectionStart = this.selectionEnd = pos;
    },
    select() { this.selectionStart = 0; this.selectionEnd = this.value.length; },
    dispatchEvent(ev) { inputEvents.push(ev); },
  };
  platformName = "MacIntel";
  dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
  assert.deepEqual(
    JSON.parse(JSON.stringify(openedPopup.anchor.menuOptions.map(o => [o.label, o.icon, o.shortcut, !!o.disabled, !!o.separatorBefore]))),
    [
      ["剪切", "eraser", "⌘X", false, false],
      ["复制", "copy", "⌘C", false, false],
      ["粘贴", "document", "⌘V", false, false],
      ["全选", "allSessions", "⌘A", false, true],
    ]
  );
  // 复制失败时剪切不得清空用户输入
  clipboardCopyResult = false;
  await openedPopup.anchor.menuOptions[0].action();
  assert.equal(textInput.value, "hello world", "剪贴板写入失败时剪切必须保留原文本");
  // 复制成功时剪切删除选区并派发 input 事件
  clipboardCopyResult = true;
  await openedPopup.anchor.menuOptions[0].action();
  assert.equal(textInput.value, " world");
  assert.equal(inputEvents.at(-1).inputType, "deleteByCut");
  // 单行输入框粘贴自动移除换行符
  dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
  await openedPopup.anchor.menuOptions[2].action();
  assert.equal(textInput.value, "line1line2 world", "单行 input 粘贴应去除换行符");
  assert.equal(inputEvents.at(-1).inputType, "insertFromPaste");
  // 全选
  openedPopup.anchor.menuOptions[3].action();
  assert.equal(textInput.selectionStart, 0);
  assert.equal(textInput.selectionEnd, textInput.value.length);
  // 密码输入框禁止剪切和复制
  textInput.type = "password";
  platformName = "Win32";
  dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
  assert.equal(openedPopup.anchor.menuOptions[0].disabled, true, "密码框禁止剪切");
  assert.equal(openedPopup.anchor.menuOptions[1].disabled, true, "密码框禁止复制");
  assert.equal(openedPopup.anchor.menuOptions[2].disabled, false, "密码框允许粘贴");
  // 剪贴板读取被浏览器拒绝时给出明确快捷键提示
  clipboardReadResult = { ok: false, text: "" };
  await openedPopup.anchor.menuOptions[2].action();
  assert.match(notices.at(-1).msg, /Ctrl\+V/);

  // 2d) 聊天富文本输入框 #prompt：点击内联 Skill 仍命中编辑框、支持自定义粘贴钩子、不污染 aria-controls="skill-menu"
  const promptAttrs = new Map([["contenteditable", "true"], ["aria-controls", "skill-menu"], ["aria-expanded", "false"]]);
  const promptEvents = [];
  const promptNode = {
    nodeType: 1, tagName: "DIV", isConnected: true, hidden: false, disabled: false,
    value: "abc", selectionStart: 1, selectionEnd: 2,
    getAttribute: k => promptAttrs.get(k) ?? null,
    setAttribute: (k, v) => promptAttrs.set(k, String(v)),
    removeAttribute: k => promptAttrs.delete(k),
    contains: () => true,
    closest(sel) { return sel.includes("contenteditable") ? this : null; },
    getBoundingClientRect: () => ({ left: 20, top: 500, right: 620, bottom: 580, width: 600, height: 80 }),
    focus() {},
    setRangeText(rep, s, e) { this.value = this.value.slice(0, s) + rep + this.value.slice(e); },
    dispatchEvent(ev) { promptEvents.push(ev); },
    handleContextMenuPaste: async () => ({ handled: true, text: "X\r\nY" }),
  };
  const inlineSkill = { nodeType: 1, tagName: "SPAN", closest: sel => sel.includes("contenteditable") ? promptNode : null };
  selectionState = { isCollapsed: true, rangeCount: 0, removeAllRanges() {}, addRange() {} };
  dispatchContext({ target: inlineSkill, clientX: 80, clientY: 520 });
  await openedPopup.anchor.menuOptions[2].action();
  assert.equal(promptNode.value, "aX\nYc", "#prompt 自定义粘贴钩子应按多行规范化换行并替换原选区");
  assert.equal(promptEvents.at(-1).inputType, "insertFromPaste");
  assert.equal(promptEvents.at(-1)._elvesCanonicalUpdated, true, "#prompt 经 setRangeText 替换后应显式标记规范文本已更新");
  // #prompt 右键剪切：走 setRangeText 同步更新规范文本，并附带 _elvesCanonicalUpdated 标记
  promptNode.selectionStart = 1;
  promptNode.selectionEnd = 4;
  clipboardCopyResult = true;
  dispatchContext({ target: inlineSkill, clientX: 80, clientY: 520 });
  await openedPopup.anchor.menuOptions[0].action();
  assert.equal(promptNode.value, "ac", "#prompt 右键剪切应删除选中文本");
  assert.equal(promptEvents.at(-1).inputType, "deleteByCut");
  assert.equal(promptEvents.at(-1)._elvesCanonicalUpdated, true, "#prompt 右键剪切经 setRangeText 替换后应标记规范文本已更新");
  assert.equal(promptAttrs.get("aria-controls"), "skill-menu", "右键菜单不得覆盖 #prompt 原有 aria-controls");
  disposeTextMenu();

  // 3) 自适应二级子菜单（fitPopupSubmenu submenuAutoWidth）与全站右键收口契约核对
  const subNode = { style: {}, dataset: {}, getBoundingClientRect: () => ({ width: 144, height: 72 }) };
  const subCtx = rawVm.createContext({
    activePopup: {
      node: { getBoundingClientRect: () => ({ left: 100, right: 324, top: 100, bottom: 420 }) },
      submenu: {
        node: subNode, back: { hidden: false },
        source: { isConnected: true, disabled: false, getBoundingClientRect: () => ({ top: 200, bottom: 232 }) },
        option: { submenuWidth: 112, submenuAutoWidth: true },
      },
    },
    closePopupSubmenu() {},
    window: { innerWidth: 1280, innerHeight: 800, visualViewport: null },
  });
  rawVm.runInContext(sourceSection("function fitPopupSubmenu("), subCtx);
  subCtx.fitPopupSubmenu();
  assert.equal(subNode.style.width, "max-content");
  assert.equal(subNode.style.minWidth, "112px");
  assert.equal(subNode.style.left, "327px", "自适应复制子菜单优先向右贴父菜单 3px 展开");

  assert.match(mediaMenuSrc, /popupWidth\s*=\s*COMPACT_CONTEXT_MENU_MIN_WIDTH/, "图片右键收口至 112px 紧凑下限");
  assert.match(actionsSrc, /trigger\.popupWidth\s*=\s*112/, "文件树右键收口至 112px 紧凑下限");
  assert.match(sessionToolsSrc, /tab\.popupWidth\s*=\s*112/, "标签页右键收口至 112px 紧凑下限");
  assert.match(markdownSrc, /link\.popupWidth\s*=\s*112/, "正文文件引用右键收口至 112px 紧凑下限");
  assert.match(listSrc, /submenuWidth:\s*112,\s*submenuAutoWidth:\s*true/, "侧栏复制二级子菜单开启 112px 自适应");
  assert.match(listSrc, /projectMenu\.popupWidth\s*=\s*112/, "侧栏项目菜单补齐 112px 下限");
  assert.match(queueSrc, /menu\.popupClassName\s*=\s*"queued-message-popup thread-row-popup"/, "排队消息菜单补齐 .thread-row-popup");
  assert.match(queueSrc, /value:\s*"remove",\s*icon:\s*"trash",\s*danger:\s*true/, "排队消息删除项补齐危险语义");
  assert.match(scheduledSrc, /menu\.popupClassName\s*=\s*"queued-message-popup thread-row-popup"/, "定时消息菜单补齐 .thread-row-popup");
  assert.match(scheduledSrc, /value:\s*"remove",\s*icon:\s*"trash",\s*danger:\s*true/, "定时消息删除项补齐危险语义");
  assert.match(sessionMenuSrc, /ui-menu session-related-menu session-related-menu-context thread-row-popup/, "侧边会话右键并入公共 .ui-menu.thread-row-popup 视觉");
  assert.match(sessionMenuSrc, /actionMenu\.style\.width\s*=\s*"max-content"/, "侧边会话右键改为紧凑自适应宽度");
  assert.match(appSrc, /installTextContextMenu\(\{\s*getQuoteAction:\s*resolveContextMenuQuoteAction\s*\}\)/, "主工作区与侧边 iframe 挂载统一文本右键菜单并注入引用动作解析");
  assert.match(previewSrc, /installTextContextMenu\(\)/, "独立文件预览窗挂载统一文本右键菜单");
  assert.doesNotMatch(desktopRs, /retain_context_menu_copy/, "桌面端 WebView2 彻底屏蔽原生系统右键菜单，不再放行原生 copy");
  assert.match(desktopRs, /COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ[\s\S]*?allows_service_url/, "桌面端仅对受信任本机来源用户主动操作放行剪贴板读取");
  assert.ok(
    styleCss.hasDeclaration(".menu-shortcut", "font-size", "var(--menu-description-font-size)"),
    "公共样式包含方案 B 快捷键提示规则",
  );
  assert.match(popupSrc, /option\.shortcut \|\| ""/, "弹层签名包含快捷键字段防止原位复用漏更新");
});


test("6 项新增公共组件（Switch/Checkbox/Textarea/Modal/Badge/Segmented/StateBlock）行为契约", async () => {
  const source = await loadHarnessAppSource();
  const makeNode = (tag, cls = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: cls,
      textContent: text == null ? "" : String(text),
      value: "",
      type: "",
      checked: false,
      indeterminate: false,
      disabled: false,
      hidden: false,
      open: false,
      returnValue: "",
      tabIndex: 0,
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; } },
      children: [],
      parentNode: null,
      isConnected: true,
      classList: {
        add(...names) { node.className = [...new Set([...node.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove(...names) { node.className = node.className.split(/\s+/).filter(c => c && !names.includes(c)).join(" "); },
        toggle(name, force) {
          const has = node.className.split(/\s+/).includes(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.add(name); else this.remove(name);
          return next;
        },
        contains(name) { return node.className.split(/\s+/).includes(name); },
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          const child = typeof item === "string" ? makeNode("#text", "", item) : item;
          child.parentNode = node;
          node.children.push(child);
        }
      },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      remove() { node.isConnected = false; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter(f => f !== fn));
      },
      dispatch(type, event = {}) {
        const payload = { target: node, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
        for (const fn of [...(listeners.get(type) || [])]) fn(payload);
        if (type === "close") node.onclose?.(payload);
        if (type === "cancel") node.oncancel?.(payload);
        return payload;
      },
      focus() { doc.activeElement = node; },
      showModal() { node.open = true; },
      close(rv = "") { node.open = false; node.returnValue = rv; node.dispatch("close"); },
      getBoundingClientRect: () => ({ left: 100, right: 500, top: 100, bottom: 400 }),
    };
    return node;
  };
  const body = makeNode("body");
  const doc = {
    body,
    activeElement: body,
    createElement: tag => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const winListeners = new Map();
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!winListeners.has(type)) return;
      winListeners.set(type, winListeners.get(type).filter(f => f !== fn));
    },
  };
  const ctx = rawVm.createContext({
    Set, Map, WeakMap, Object, Array, String, Number, Boolean, RegExp, Error, Promise,
    document: doc,
    window: win,
    $: () => null,
    element: makeNode,
    button: (text, label, onclick, cls = "") => {
      const node = makeNode("button", cls, text);
      node.onclick = onclick;
      if (label) node.setAttribute("aria-label", label);
      return node;
    },
    icon: name => makeNode("span", `ui-icon ${name}`),
    activePopup: null,
    closePopup() {},
    closeAppMenus() {},
  });
  rawVm.runInContext([
    source.moduleText("ui/motion.js"),
    source.moduleText("ui/mobile-screen.js"),
    source.moduleText("ui/button.js"),
    source.moduleText("ui/input.js"),
    source.moduleText("ui/switch.js"),
    source.moduleText("ui/checkbox.js"),
    source.moduleText("ui/dialog.js"),
    source.moduleText("ui/badge.js"),
    source.moduleText("ui/segmented.js"),
    source.moduleText("ui/state-block.js"),
  ].join("\n"), ctx);

  // 1. Switch（纯控件、三态原生默认、加载态）与 Checkbox（纯控件、半选）
  const sw = ctx.createSwitch({ indeterminate: true, ariaLabel: "允许工具，使用原生默认" });
  assert.equal(sw.className, "ui-switch");
  assert.equal(sw.getAttribute("role"), "checkbox");
  assert.equal(sw.getAttribute("aria-checked"), "mixed");
  ctx.setSwitchState(sw, { checked: true, busy: true });
  assert.equal(sw.getAttribute("role"), "switch");
  assert.equal(sw.getAttribute("aria-checked"), "true");
  assert.equal(sw.getAttribute("aria-busy"), "true");

  const cb = ctx.createCheckbox({ indeterminate: true, ariaLabel: "全选成员" });
  assert.equal(cb.className, "ui-checkbox");
  assert.equal(cb.indeterminate, true);
  assert.equal(cb.checked, false);

  // 2. Textarea（默认/等宽变体、空字符串显式赋值与错误态）
  const ta = ctx.createTextarea({ mono: true, value: "", ariaInvalid: true, placeholder: "输入提示词" });
  assert.ok(ta.className.includes("ui-textarea") && ta.className.includes("ui-textarea--mono"));
  assert.equal(ta.value, "");
  assert.equal(ta.getAttribute("aria-invalid"), "true");

  // 3. Container Modal + 完整遮罩指针序列防拖选误关
  let modalClosed = 0;
  const triggerBtn = makeNode("button", "trigger");
  doc.activeElement = triggerBtn;
  const modal = ctx.createModalDialog({
    id: "test-modal",
    title: "测试弹窗",
    closeOnBackdrop: true,
    onClose: () => { modalClosed += 1; },
  });
  modal.open();
  assert.equal(modal.dialog.open, true);
  assert.equal(body.classList.contains("modal-open"), true);
  // 内容区按下拖到遮罩松手不得误关
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 200, clientY: 200 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 20, clientY: 20 });
  assert.equal(modal.dialog.open, true, "弹窗内拖选文本滑出边界松手不得误关");
  // 遮罩按下但滑入内容再滑出松手也不得误关
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 20, clientY: 20 });
  modal.dialog.dispatch("pointermove", { target: modal.dialog, clientX: 200, clientY: 200 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 20, clientY: 20 });
  assert.equal(modal.dialog.open, true, "遮罩按压中途滑入弹窗内容区不得关闭");
  // 完整按压并抬起都在遮罩上才关闭并恢复焦点
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 20, clientY: 20 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 25, clientY: 25 });
  assert.equal(modal.dialog.open, false);
  assert.equal(modalClosed, 1);
  assert.equal(doc.activeElement, triggerBtn, "关闭后应自动回焦触发按钮");

  // 4. Badge 与 Segmented（含方向键 / End / Home 键盘切换）
  const badge = ctx.createBadge({ label: "当前生效", variant: "primary", size: "sm", dot: true });
  assert.ok(badge.className.includes("ui-badge--primary") && badge.className.includes("ui-badge--sm"));
  assert.equal(badge.children[0].className, "ui-badge-dot");

  const segChanges = [];
  const seg = ctx.createSegmented({
    value: "a",
    size: "sm",
    ariaLabel: "模式切换",
    options: [{ value: "a", label: "A" }, { value: "b", label: "B" }, { value: "c", label: "C" }],
    onChange: v => segChanges.push(v),
  });
  assert.equal(seg.root.getAttribute("role"), "tablist");
  assert.equal(seg.items[0].getAttribute("aria-selected"), "true");
  seg.root.dispatch("keydown", { key: "ArrowRight", target: seg.items[0] });
  assert.deepEqual(segChanges, ["b"]);
  assert.equal(seg.items[1].getAttribute("aria-selected"), "true");
  seg.root.dispatch("keydown", { key: "End", target: seg.items[1] });
  assert.deepEqual(segChanges, ["b", "c"]);
  seg.root.dispatch("keydown", { key: "Home", target: seg.items[2] });
  assert.deepEqual(segChanges, ["b", "c", "a"]);

  // 5. State Block（D+E 融合双密度：default / compact / error / loading）
  const errBlock = ctx.createStateBlock({
    kind: "error",
    density: "compact",
    title: "无法读取设置",
    description: "连接已中断",
    actions: [{ label: "重试", variant: "primary", onClick() {} }],
  });
  assert.ok(errBlock.root.className.includes("ui-state-block--error") && errBlock.root.className.includes("ui-state-block--compact"));
  assert.equal(errBlock.root.getAttribute("role"), "alert");
  assert.equal(errBlock.descNode.textContent, "连接已中断");
  ctx.updateStateBlock(errBlock, { kind: "loading", density: "default", description: "正在读取…" });
  assert.ok(errBlock.root.className.includes("ui-state-block--loading") && !errBlock.root.className.includes("ui-state-block--compact"));
  assert.equal(errBlock.iconWrap.children[0].className, "ui-spinner");
});


test("Antigravity 原生目标按 ACP 探测开放、拦截非法控制子命令且目标条严格只读", async () => {
  // 1. 动态能力探测（antigravityCommandSupported：严格按当前会话/项目工作区隔离，不读写同实例跨项目共享的 modelDefaults）
  const catalogs = new Map([
    ["context:antigravity:antigravity:local:thread:antigravity-1", { backend: "antigravity", nativeCapabilities: { goal: true } }],
    ["context:antigravity:antigravity:local:project:proj-a", { backend: "antigravity", nativeCapabilities: { goal: true } }],
    ["context:antigravity:antigravity:local:project:proj-b", { backend: "antigravity", nativeCapabilities: { goal: false } }],
  ]);
  const capCtx = vm.createContext({
    $: () => null,
    creating: false,
    creationBackend: "antigravity",
    creationInstanceId: "antigravity:local",
    selectedId: "antigravity-1",
    creationProject: "",
    sessionInstances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity · 本机", ready: true, legacyDefault: true }],
    thread: { id: "antigravity-1", backend: "antigravity", instanceId: "antigravity:local", capabilities: { goalComposer: false } },
    modelsScope: "antigravity:local",
    modelDefaults: { nativeCapabilities: { goal: true } },
    backendCapability: () => false,
    skillCatalogs: catalogs,
    skillScopeKey: scope => `context:${scope}`,
  });
  vm.runInContext(sourceSection("function antigravitySkillCatalogRecord(", "function threadSentMessageEditAllowed("), capCtx);
  assert.equal(capCtx.antigravityCommandSupported("goal"), true, "会话未明确探测时沿用当前会话作用域 skillCatalogs 能力");
  capCtx.thread.nativeCapabilities = { goal: false };
  assert.equal(capCtx.antigravityCommandSupported("goal"), false, "当前会话工作区已确认不支持时，不得被目录能力覆盖");
  capCtx.thread.nativeCapabilities = { goal: null };
  assert.equal(capCtx.antigravityCommandSupported("goal"), true, "当前会话能力为 null（尚未探测）时允许回退当前会话工作区目录");
  catalogs.set("context:antigravity:antigravity:local:thread:antigravity-1", { backend: "antigravity", nativeCapabilities: { goal: false } });
  assert.equal(capCtx.antigravityCommandSupported("goal"), false, "工作区目录明确不支持时不得借共享 modelDefaults 或旧能力开放");
  catalogs.delete("context:antigravity:antigravity:local:thread:antigravity-1");
  capCtx.thread.capabilities.goalComposer = true;
  assert.equal(capCtx.antigravityCommandSupported("goal"), true, "无工作区目录记录时可回退当前会话 capabilities");
  // 新建会话按项目工作区隔离：项目 A 开启，切到项目 B（或未探测项目 C）绝不从 modelDefaults 泄漏
  capCtx.creating = true;
  capCtx.selectedId = "";
  capCtx.creationProject = "proj-a";
  assert.equal(capCtx.antigravityCommandSupported("goal"), true, "新建会话命中项目 A 的工作区目录时开放");
  capCtx.creationProject = "proj-b";
  assert.equal(capCtx.antigravityCommandSupported("goal"), false, "切到项目 B 不得被项目 A 或共享 modelDefaults 污染");
  capCtx.creationProject = "proj-unprobed";
  assert.equal(capCtx.antigravityCommandSupported("goal"), false, "未探测项目即使 modelDefaults.nativeCapabilities.goal=true 也必须保持关闭");
  assert.ok(currentModelCatalogCacheVersion >= 8, "AGY 动态能力变更后须递增 modelCatalogCacheVersion 清理旧硬编码缓存");

  // 2. 非法 /goal 控制子命令防呆与 goalPrefix / goalComposerReason 护栏
  const composerCtx = vm.createContext({
    isAntigravity: () => true,
    isClaude: () => false,
    claudeCommandSupported: () => false,
    antigravityCommandSupported: () => true,
    antigravitySupported: true,
    session: { capabilities: { goalComposer: true } },
    creating: false,
    selectedId: "antigravity-1",
    thread: { id: "antigravity-1", backend: "antigravity", instanceId: "antigravity:local", status: { type: "idle" }, goal: null, capabilities: { goalComposer: true } },
    modelsScope: "antigravity:local",
    modelDefaults: { nativeCapabilities: { goal: true } },
    threadReadOnly: () => false,
    threadReadOnlyMessage: () => "",
    temporarySideThread: () => false,
    editingMessage: null,
    editingQueuedMessage: null,
    threadDeletionLocked: () => false,
    threadDeleted: () => false,
    compactionLocked: () => false,
    isActiveThread: () => false,
    unfinishedGoal: () => false,
    connected: true,
    busy: false,
    stopping: false,
    pending: null,
    goalComposerRecoveries: new Map(),
    selectedSkills: [],
  });
  vm.runInContext(
    sourceSection("const antigravityGoalControlHint =", "let goalEditorBaseViewport =")
    + "\n"
    + sourceSection("function parseGoalPrefix(", "function resolveSessionSkillContext(")
    + "\n"
    + sourceSection("function goalComposerReason(", "function persistGoalComposerRecoveries("),
    composerCtx,
  );
  const typedGoalPrefix = (text, skills = composerCtx.selectedSkills) => {
    const backend = composerCtx.isClaude() ? "claude" : composerCtx.isAntigravity() ? "antigravity" : "codex";
    const backendGoalReady = backend === "claude" ? composerCtx.claudeCommandSupported("goal")
      : backend === "antigravity" ? composerCtx.antigravityCommandSupported("goal") : true;
    return composerCtx.resolveTypedGoalPrefix(text, {
      backend,
      backendGoalReady,
      selectedSkills: skills,
      unsupportedGoalControl: composerCtx.antigravityUnsupportedGoalControl
    });
  };
  for (const blocked of ["/goal", "/goal clear", "/goal PAUSE", "/goal resume", "/goal edit"]) {
    assert.ok(composerCtx.antigravityUnsupportedGoalControl(blocked), `应拦截 ${blocked}`);
    assert.equal(typedGoalPrefix(blocked), null, `${blocked} 不应被当作有效目标前缀`);
  }
  for (const blockedArg of ["clear", "pause", "resume", "edit", "/goal", "/goal clear", "/goal pause"]) {
    assert.ok(composerCtx.antigravityUnsupportedGoalControl(blockedArg, { goalMode: true }), `目标模式下应拦截 ${blockedArg}`);
  }
  assert.equal(composerCtx.antigravityUnsupportedGoalControl("/goal 修好所有单测"), "");
  assert.deepEqual({ start: typedGoalPrefix("/goal 修好所有单测").start, end: typedGoalPrefix("/goal 修好所有单测").end }, { start: 0, end: 6 });
  assert.deepEqual({ start: typedGoalPrefix("  /goal 修好所有单测").start, end: typedGoalPrefix("  /goal 修好所有单测").end }, { start: 0, end: 8 }, "前导空白 /goal 与后端解析保持一致");
  assert.equal(composerCtx.antigravityUnsupportedGoalControl("/goals 列出目标"), "", "不得误伤 /goals 技能");
  assert.equal(composerCtx.antigravityUnsupportedGoalControl("/gooal 测试"), "", "仅匹配精确 /goal，不误把 /gooal 当控制命令");
  assert.equal(typedGoalPrefix("/gooal 测试"), null, "Antigravity 不把 /gooal 识别为目标前缀，与后端保持一致");
  assert.ok(composerCtx.antigravityUnsupportedGoalControl("/goal clear", { hasAttachments: true }), "带附件同样拦截 /goal clear，避免文本块穿透到 agy");
  assert.equal(composerCtx.antigravityUnsupportedGoalControl("/goal 按图修好样式", { hasAttachments: true }), "", "带附件发送合法目标正文应正常放行");

  composerCtx.isActiveThread = () => true;
  assert.match(composerCtx.goalComposerReason(), /等待 Antigravity 结束当前执行/);
  composerCtx.isActiveThread = () => false;
  composerCtx.unfinishedGoal = () => true;
  assert.match(composerCtx.goalComposerReason(), /当前轮次正在执行原生目标/);

  // 3. AGY 单轮运行态目标条严格只读（隐藏编辑/暂停/删除按钮，不启动编辑或状态更新）
  const agyGoal = { objective: "修好所有单测", status: "active", createdAt: 100, updatedAt: 100, source: "antigravity" };
  const h = goalControlHarness();
  h.context.thread = {
    id: "antigravity-1",
    backend: "antigravity",
    goal: agyGoal,
    capabilities: { goalComposer: true, goalPause: false, goalResume: false, goalClear: false, goalEdit: false },
  };
  h.context.selectedId = "antigravity-1";
  await h.context.changeGoalState("delete", agyGoal);
  await h.context.changeGoalState("pause", agyGoal);
  assert.equal(h.calls.length, 0, "AGY 只读目标不得派发 updateGoal");

  const statusSource = await readFile(new URL("../../assets/harness/features/goal/status.js", import.meta.url), "utf8");
  assert.match(statusSource, /const agyReadOnly = goal\?\.source === "antigravity"/);
  assert.match(statusSource, /controls\.hidden = threadReadOnly\(\) \|\| !canEdit && !canToggle && !canDelete/);
  assert.match(statusSource, /当前轮次由 Antigravity 原生 \/goal 执行/);

  // 用户要求（2026-12-09）：排队消息取回后直接转为普通草稿，发送时统一经 session-send-controller.js 校验 Antigravity 非法 /goal 子命令。
  const sendCtrlSource = await readFile(new URL("../../assets/harness/features/composer/session-send-controller.js", import.meta.url), "utf8");
  assert.match(sendCtrlSource, /antigravityUnsupportedGoalControl\(/, "普通发送与取回排队草稿发送均须校验 Antigravity 非法 /goal 子命令");

  const liveIngestSource = await readFile(new URL("../../assets/harness/features/conversation/live-ingest.js", import.meta.url), "utf8");
  const readerSource = await readFile(new URL("../../assets/harness/features/conversation/session-reader.js", import.meta.url), "utf8");
  assert.match(liveIngestSource, /method === "thread\/settings\/updated"[\s\S]*?params\.nativeCapabilities/, "前端须经 live-ingest 响应服务端实时推送的 nativeCapabilities 能力变更");
  assert.match(readerSource, /method === "thread\/settings\/updated"/, "SessionReader 须在 thread/settings/updated 后刷新面板输入区能力");
});


test("侧栏后台任务实时同步与三实例持久化异常/等待状态映射一致", async () => {
  const { sessionStatusPresentation } = await import("../../assets/harness/session-status.js");
  const h = recentSidebarHarness();
  h.context.normalizeBackgroundTasks = normalizeBackgroundTasks;
  loadSidebarStateSources(h);
  vm.runInContext(
    sourceSection("function applySidebarThreadBackgroundTasks(", "let clientUnreadBadgeTimer ="),
    h.context,
  );

  // 1) 独立克隆对象跨最近/项目列表同步；undefined -> [] 不触发多余重绘，elapsedMs 推进不重绘，1->2/撤旧摘要准确重绘。
  const mkRow = extra => ({
    id: "codex-bg-1",
    title: "后台命令",
    cwd: "C:/repo",
    status: { type: "idle" },
    hasUnreadTurn: false,
    updatedAt: Date.now(),
    ...extra,
  });
  h.context.sidebar.recent = [mkRow()];
  h.context.sidebar.pinnedThreads = [];
  h.context.sidebar.projects = [{ id: "p1", name: "repo", cwd: "C:/repo", threads: [mkRow()] }];
  h.context.renderSidebar();
  assert.equal(h.root.querySelector(".thread-state"), null);
  assert.equal(
    h.context.applySidebarThreadBackgroundTasks("codex-bg-1", []),
    false,
    "未预热会话首次 undefined -> [] 不得触发多余全侧栏重绘",
  );
  assert.equal(
    h.context.applySidebarThreadBackgroundTasks("codex-bg-1", [{ id: "B", status: "running", elapsedMs: 1000 }]),
    true,
  );
  h.context.renderSidebar();
  let bgIcon = h.root.querySelector(".thread-state");
  assert.equal(bgIcon?.dataset.icon, "terminal");
  assert.match(bgIcon?.title || "", /后台任务运行中 · 1 项/);
  assert.equal(
    h.context.applySidebarThreadBackgroundTasks("codex-bg-1", [{ id: "B", status: "running", elapsedMs: 4000 }]),
    false,
    "仅 elapsedMs 变化不应触发侧栏重绘",
  );
  assert.equal(
    h.context.applySidebarThreadBackgroundTasks("codex-bg-1", [
      { id: "B", status: "running", elapsedMs: 4000 },
      { id: "C", status: "running", elapsedMs: 500 },
    ]),
    true,
    "后台任务从 1 项增至 2 项须触发侧栏刷新",
  );
  h.context.renderSidebar();
  bgIcon = h.root.querySelector(".thread-state");
  assert.match(bgIcon?.title || "", /后台任务运行中 · 2 项/);
  assert.equal(h.context.applySidebarThreadBackgroundTasks("codex-bg-1", []), true);
  h.context.renderSidebar();
  assert.equal(h.root.querySelector(".thread-state"), null);

  // 旧字符串摘要被空明细撤下须返回 true。
  h.context.sidebar.recent = [mkRow({ backgroundTasks: "1 shell" })];
  h.context.sidebar.projects[0].threads = [mkRow({ backgroundTasks: "1 shell" })];
  assert.equal(h.context.applySidebarThreadBackgroundTasks("codex-bg-1", []), true);

  // 2) PC 侧栏 error 行悬停 title.title 同步展示“触发流量限制”/“执行失败”，已读后仍保留红三角。
  h.context.sessionTypeVisible = () => true;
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
  h.context.sidebar.recent = [failedRow];
  h.context.sidebar.projects[0].threads = [{ ...failedRow }];
  h.context.renderSidebar();
  const errLink = h.root.querySelector(".thread-link");
  const errState = h.root.querySelector(".thread-state");
  assert.equal(errState?.dataset.icon, "warning");
  assert.match(errLink?.title || "", /触发流量限制/, "PC 鼠标悬停红三角行须能看见限流/失败文案");

  // 3) normalizeTurnOutcome 与后端 service_history::latest_turn_outcome 口径一致。
  assert.equal(
    h.context.normalizeTurnOutcome({ id: "t1", status: "failed", error: { upstreamStatusCode: "429" } }).kind,
    "rateLimit",
  );
  assert.equal(
    h.context.normalizeTurnOutcome({ id: "t2", status: "failed", error: { nativeMessage: "RESOURCE_EXHAUSTED" } }).kind,
    "rateLimit",
  );
  assert.equal(
    h.context.normalizeTurnOutcome({ id: "t3", status: "failed", error: { statusCode: 429, message: "insufficient_quota" } }).kind,
    "failed",
    "计费余额不足不误判为流量限制",
  );
  assert.equal(
    h.context.normalizeTurnOutcome({ id: "t4", status: "failed", error: { statusCode: 429, statusCodeSource: "localFallback", message: "boom" } }).kind,
    "failed",
  );
  const interrupted = h.context.normalizeTurnOutcome({
    id: "t5",
    status: "interrupted",
    error: { message: "服务曾重启，请核对上下文后继续；未自动重发消息" },
  });
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.kind, "interrupted");

  // 4) Antigravity 仅凭 status.activeFlags 时准确区分问答回复与未知等待，不再硬编码猜成审批。
  const agyReply = sessionStatusPresentation({
    id: "antigravity-2",
    status: { type: "waiting", activeFlags: ["waitingOnUserInput"] },
    requests: [],
    priority: { attentionState: "waiting" },
  });
  assert.equal(agyReply.state, "reply");
  assert.equal(agyReply.icon, "chatMore");
  const agyUnknown = sessionStatusPresentation({
    id: "antigravity-3",
    status: { type: "waiting", activeFlags: [] },
    requests: [],
    priority: { attentionState: "waiting" },
  });
  assert.equal(agyUnknown.state, "waiting");
  assert.equal(agyUnknown.icon, "chatMore");

  // 5) 源码契约核对（UI-001）：会话标题区与只读子智能体顶部元信息条已彻底去除状态图标，
  //    同时 live-ingest / history / session-model 仍保留 lastTurnOutcome 同步（供侧栏与侧边标签展示红三角）与 backgroundTaskItems 快照保护。
  const shellSource = await readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8");
  const threadDisplaySource = await readFile(new URL("../../assets/harness/features/session/thread-display.js", import.meta.url), "utf8");
  const paneSource = await readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8");
  const selectionSource = await readFile(new URL("../../assets/harness/features/conversation/selection.js", import.meta.url), "utf8");
  const liveIngestSource = await readFile(new URL("../../assets/harness/features/conversation/live-ingest.js", import.meta.url), "utf8");
  const historySource = await readFile(new URL("../../assets/harness/features/conversation/history.js", import.meta.url), "utf8");
  const modelSource = await readFile(new URL("../../assets/harness/features/conversation/session-model.js", import.meta.url), "utf8");
  assert.doesNotMatch(shellSource, /id="thread-state"|thread-state-header/);
  assert.doesNotMatch(threadDisplaySource, /renderOutcomeMarker/);
  assert.doesNotMatch(paneSource, /thread-state-header|outcomeSlot/);
  assert.doesNotMatch(selectionSource, /renderOutcomeMarker/);
  assert.doesNotMatch(historySource, /renderOutcomeMarker/);
  assert.match(liveIngestSource, /lastTurnOutcome:\s*null/);
  assert.match(modelSource, /!Object\.hasOwn\(latest, "backgroundTaskItems"\)/);
});


test("三端排队判定口径统一：Claude 共享直发附带 queuedMessages 不误判排队，真正入队仍返回 true", async () => {
  const source = await loadHarnessAppSource();
  let rendered = 0, scheduled = 0, appliedSnapshots = 0, reloadedQueue = 0;
  const ctx = rawVm.createContext({
    selectedId: "claude-1",
    queueVersion: 1,
    confirmSendDisplay: (_payload, result) => result?.deliveryState === "accepted",
    renderMessages: () => { rendered += 1; },
    scheduleReload: () => { scheduled += 1; },
    reconcileSentMessageDisplays: () => {},
    queueSnapshotIsVersioned: result => typeof result?.queueEpoch === "string",
    applyQueueSnapshot: () => { appliedSnapshots += 1; return true; },
    reloadQueue: async () => { reloadedQueue += 1; },
    recordDiagnostic: () => {},
  });
  wiredVm.runInContext(sourceSection("function applyQueued", "function con"), ctx);
  const claudeDirect = ctx.applyQueuedSendResult("claude-1", {
    ok: true, threadId: "claude-1", deliveryState: "accepted",
    queuedMessages: [], queueEpoch: "ep-1", queueRevision: 3, clientUserMessageId: "c-1",
  }, 1, { threadId: "claude-1", clientUserMessageId: "c-1", prompt: "hi" });
  assert.equal(claudeDirect, false, "Claude 共享直发附带空队列快照不得误判为排队");
  assert.equal(rendered, 1);
  assert.equal(scheduled, 0, "直发分支不应额外埋设 450ms scheduleReload 撞车");
  assert.equal(appliedSnapshots, 1, "直发回包中的最新队列快照仍须同步");
  assert.equal(reloadedQueue, 0);

  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "claude-1", deliveryState: "queued", queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "codex-1", deliveryState: "accepted", turnId: "t1" }), false);
  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "codex-1", deliveryState: "queued", queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "antigravity-1", deliveryState: "accepted", turnId: "agy-t1" }), false);
  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "antigravity-1", queued: true, queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(ctx.isQueuedSendResult({ ok: true, threadId: "main", deliveryState: "accepted", queueSyncPending: true, queuedMessages: [] }), true);
  assert.ok(source.moduleText("features/queue/queue.js").includes("function isQueuedSendResult"));
});


test("同步中判定与提前释放：AGY/三端已有思考或回复、或直发已可见时立即释放同步中，不压住停止入口", async () => {
  const source = await loadHarnessAppSource();
  const ctx = rawVm.createContext({ confirmAction: async () => false, api: async () => ({}) });
  rawVm.runInContext(source.moduleText("features/composer/send-state.js"), ctx);

  // 1) 新建会话尚未切入或目标会话未加载且尚无回复：继续显示“同步中…”
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1" }, {
    creating: true, selectedId: null, thread: null, turns: new Map(), active: false,
  }), false);
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: new Map(), active: false,
  }), false);

  // 2) AGY 已有“思考中”（reasoning）或回复（agentMessage）到达：即便 thread 尚未读完，也立即满足同步
  const thinkingTurns = new Map([["agy-t1", {
    id: "agy-t1", status: "inProgress",
    items: [{ id: "u1", type: "userMessage", clientId: "c1" }, { id: "r1", type: "reasoning", summary: ["思考中"] }],
  }]]);
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: thinkingTurns, active: true,
  }), true, "AGY 已进入思考中且已处于执行态（可显示停止按钮）时不得继续停留同步中");
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: thinkingTurns, active: false,
  }), false, "新建会话 thread 尚未加载且非执行态时不得提前释放为无响应的假发送按钮");

  // 2b) 指定明确 turnId 尚未到达时，不能误匹配尚未收敛的旧 inProgress 轮次
  const staleRunningTurns = new Map([["agy-prev-running", {
    id: "agy-prev-running", status: "inProgress",
    items: [{ id: "u-prev", type: "userMessage", clientId: "old" }, { id: "r-prev", type: "reasoning", summary: ["旧轮次思考"] }],
  }]]);
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-new-turn", clientUserMessageId: "new-c" }, {
    creating: false, selectedId: "antigravity-1", thread: { id: "antigravity-1" }, turns: staleRunningTurns, active: false,
  }), false, "明确指定 turnId 时不得误匹配其他旧 inProgress 轮次");

  // 3) 旧的已完成历史轮次不能误判为本次发送已同步
  const oldTurns = new Map([["agy-t0", {
    id: "agy-t0", status: "completed",
    items: [{ id: "u0", type: "userMessage", clientId: "old" }, { id: "a0", type: "agentMessage", text: "旧回复" }],
  }]]);
  assert.equal(ctx.sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: { id: "antigravity-1" }, turns: oldTurns, active: false,
  }), false);

  // 4) 目标会话已加载且处于执行中（需立即开放停止入口）或本次直发已确认入正文：立即满足同步
  assert.equal(ctx.sendSyncSatisfied({ threadId: "codex-1", turnId: "t2" }, {
    creating: false, selectedId: "codex-1", thread: { id: "codex-1" }, turns: new Map(), active: true,
  }), true);
  assert.equal(ctx.sendSyncSatisfied({ threadId: "claude-1", sendDisplay: { confirmed: true } }, {
    creating: false, selectedId: "claude-1", thread: { id: "claude-1" }, turns: new Map(), active: false,
  }), true);
});


test("新建会话迁移活动归属、已有会话直发立即释放且同步失败不污染成功埋点", async () => {
  const source = await loadHarnessAppSource();
  const buildHarness = (overrides = {}) => {
    const h = sendRecoveryHarness(), c = h.context;
    const timingEvents = [];
    const diagnostics = [];
    const reloadDeferred = deferred();
    const createSelectDeferred = deferred();
    let activeNow = false;
    Object.assign(c, {
      turns: new Map(),
      creationBackend: "antigravity",
      creationInstanceId: "antigravity:local",
      creationProject: "proj-1",
      activeBackend: () => c.creating ? c.creationBackend : (c.selectedId?.startsWith("claude") ? "claude" : "antigravity"),
      activeInstanceId: () => c.creating ? c.creationInstanceId : `${c.activeBackend()}:local`,
      isClaude: () => c.activeBackend() === "claude",
      isAntigravity: () => c.activeBackend() === "antigravity",
      sessionInstanceEnabled: () => true,
      backendCapability: () => true,
      isActiveThread: () => activeNow,
      setActiveNow: v => { activeNow = v; },
      setBusy: v => { c.busy = v; },
      setStopping: v => { c.stopping = v; },
      setSending: v => { c.sending = v; },
      syncNoticeOwner: () => {},
      recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
      beginSendTiming: () => ({
        now: () => 10,
        setContext: patch => timingEvents.push({ type: "context", ...patch }),
        markStage: (name, ms) => timingEvents.push({ type: "stage", name, ms }),
        markAccepted: () => timingEvents.push({ type: "accepted" }),
        markVisible: () => timingEvents.push({ type: "visible" }),
        flush: () => timingEvents.push({ type: "flush" }),
      }),
      reloadThread: () => { h.reads.push("thread"); return reloadDeferred.promise; },
      selectCreatedThread: async newId => {
        c.selectedId = newId;
        c.creating = false;
        c.thread = null;
        c.syncReceiptActivity();
        c.updateComposer();
        await createSelectDeferred.promise;
      },
      ...overrides,
    });
    const origQuery = c.$;
    c.$ = (selector, root) => selector === "#project-select" ? { value: "proj-1" } : origQuery(selector, root);
    rawVm.runInContext(source.moduleText("features/conversation/receipt-context.js"), c);
    rawVm.runInContext(source.moduleText("features/composer/send-state.js"), c);
    wiredVm.runInContext(sourceSection("function applyQueued", "function con"), c);
    rawVm.runInContext("function currentSending() { return sending; }", c);
    Object.assign(c, {
      setSending: v => { c._sending = v; rawVm.runInContext("sending = _sending;", c); },
      confirmSendDisplay: (payload, result) => {
        if (!c._sendRecord || result?.deliveryState !== "accepted") return false;
        c._sendRecord.confirmed = true;
        return true;
      },
      rememberSendDisplay: payload => {
        c._sendRecord = { payload, confirmed: false };
        return c._sendRecord;
      },
      renderMessages: () => {},
      scheduleReload: () => {},
      reconcileSentMessageDisplays: () => {},
      queueSnapshotIsVersioned: r => typeof r?.queueEpoch === "string",
      applyQueueSnapshot: () => true,
      reloadQueue: async () => {},
    });
    return { h, c, timingEvents, diagnostics, reloadDeferred, createSelectDeferred };
  };

  // A) 新建 AGY 会话：迁移归属到新 threadId，新会话显示同步中，切回空白新建页不串状态，思考到达立即释放
  {
    const { h, c, createSelectDeferred } = buildHarness();
    c.creating = true; c.selectedId = null; c.thread = null;
    const sendPromise = c.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.actions.length, 1, `应发起 create 请求，实际 notices=${JSON.stringify(h.notices)}`);
    assert.equal(c.currentSending()?.phase, "sending");
    h.actions[0].resolve({
      requestId: h.actions[0].requestId, state: "completed",
      result: { ok: true, threadId: "antigravity-new", turnId: "agy-t1", deliveryState: "accepted" },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.selectedId, "antigravity-new");
    assert.equal(c.currentSending()?.phase, "syncing", "新建切入目标会话后应保持同步中而非瞬间失效");
    assert.equal(c.busy, true);

    // 切回同一项目空白新建页：旧活动已迁移到 antigravity-new，不得串回新建页
    c.creating = true; c.selectedId = null;
    c.syncReceiptActivity();
    assert.equal(c.currentSending(), null, "同步活动已迁移，空白新建页不应误显示同步中");

    // 切回目标会话并收到思考中条目：立即释放同步中，不等慢 history
    c.creating = false; c.selectedId = "antigravity-new";
    c.syncReceiptActivity();
    assert.equal(c.currentSending()?.phase, "syncing");
    c.turns.set("agy-t1", { id: "agy-t1", status: "inProgress", items: [{ id: "r1", type: "reasoning", summary: ["思考中"] }] });
    if (c.sendSyncSatisfied(c.currentSending(), { creating: c.creating, selectedId: c.selectedId, thread: c.thread, turns: c.turns, active: true })) {
      c.currentSending().release();
    }
    assert.equal(c.currentSending(), null, "收到思考中条目后应立即释放同步中");
    assert.equal(c.busy, false);
    createSelectDeferred.resolve();
    await sendPromise;
  }

  // B) AGY 已有会话直发 & Claude 共享会话直发：不锁死等待慢 reloadThread，且 outcome 均为 completed
  for (const [threadId, extra] of [
    ["antigravity-old", { turnId: "agy-t2", deliveryState: "accepted" }],
    ["claude-old", { deliveryState: "accepted", queuedMessages: [], queueEpoch: "ep", queueRevision: 2 }],
  ]) {
    const { h, c, timingEvents, reloadDeferred } = buildHarness();
    c.creating = false; c.selectedId = threadId; c.thread = { id: threadId };
    c.session.capabilities.queueSendRecovery = true;
    const sendPromise = c.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    h.actions[0].resolve({
      requestId: h.actions[0].requestId, state: "completed",
      result: { ok: true, threadId, clientUserMessageId: h.actions[0].payload.clientUserMessageId, ...extra },
    });
    await sendPromise;
    assert.equal(c.currentSending(), null, `${threadId} 直发已确认可见时应立即释放按钮，不等慢 reloadThread`);
    assert.equal(c.busy, false);
    assert.ok(h.reads.includes("thread"), `${threadId} 仍须触发后台 reloadThread 补齐状态`);
    const outcomes = timingEvents.filter(e => e.type === "context" && e.outcome).map(e => e.outcome);
    assert.deepEqual(outcomes, ["completed"], `${threadId} 直发埋点结果必须为 completed`);
    reloadDeferred.resolve();
  }

  // C) 同步阶段 reloadThread 失败时，不得把已成功的 outcome 覆写为 failed
  {
    const { h, c, timingEvents, diagnostics, reloadDeferred } = buildHarness();
    c.creating = false; c.selectedId = "antigravity-legacy"; c.thread = { id: "antigravity-legacy" };
    c.session.capabilities.queueSendRecovery = false;
    c.rememberSendDisplay = () => null;
    const sendPromise = c.sendMessage();
    await new Promise(resolve => setImmediate(resolve));
    h.actions[0].resolve({
      requestId: h.actions[0].requestId, state: "completed",
      result: { ok: true, threadId: "antigravity-legacy" },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.currentSending()?.phase, "syncing");
    reloadDeferred.reject(new Error("后台重读超时"));
    await sendPromise;
    assert.equal(c.currentSending(), null);
    const outcomes = timingEvents.filter(e => e.type === "context" && e.outcome).map(e => e.outcome);
    assert.deepEqual(outcomes, ["completed"], "同步刷新失败不得覆写发送成功 outcome");
    assert.ok(diagnostics.some(entry => entry.name === "remote.send.reload" && entry.fields?.phase === "failure"));
  }

  // D) 源码契约：主会话面板事件回调（history.js:createMainSessionPanelCallbacks）收到流式回复/思考条目在 syncing 阶段立即刷新输入区
  const historySource = await readFile(new URL("../../assets/harness/features/conversation/history.js", import.meta.url), "utf8");
  assert.match(historySource, /if \(sending\?\.phase === "syncing"\) updateComposer\(\);/);
});


test("侧栏点击防丢与去重：复用按钮真实 DOM 事件仅触发一次、按压期延后后台重绘并释放补绘、整行消除右侧死区", async () => {
  const { button: realDomButton } = await import("../../assets/harness/ui/dom.js");
  const disk = storage();
  class EventNode {
    constructor(tag, className = "", text = "") {
      Object.assign(this, {
        tag, tagName: tag.toUpperCase(), nodeType: 1, className, ownText: text ?? "", children: [],
        attributes: new Map(), dataset: {}, style: {}, disabled: false, hidden: false,
        isConnected: true, scrollTop: 0, parentElement: null, parentNode: null,
        _listeners: [], _onclick: null
      });
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(n => n && !names.includes(n)).join(" "); },
        toggle: (name, on) => (on ?? !this.classList.contains(name)) ? this.classList.add(name) : this.classList.remove(name),
      };
    }
    get textContent() { return this.ownText + this.children.map(c => c.textContent).join(""); }
    set textContent(v) { this.ownText = v ?? ""; this.children = []; }
    set onclick(fn) { this._onclick = fn; }
    get onclick() { return this._onclick; }
    addEventListener(type, fn, opts) {
      if (typeof fn !== "function") return;
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      const signal = typeof opts === "object" ? opts?.signal : null;
      if (signal?.aborted) return;
      const entry = { type, fn, capture };
      this._listeners.push(entry);
      signal?.addEventListener("abort", () => {
        const idx = this._listeners.indexOf(entry);
        if (idx >= 0) this._listeners.splice(idx, 1);
      }, { once: true });
    }
    dispatch(type, init = {}) {
      const event = { type, target: this, isPrimary: true, button: 0, pointerId: 1, ...init };
      const path = [];
      for (let cur = this; cur; cur = cur.parentElement) path.push(cur);
      for (let i = path.length - 1; i >= 0; i--) {
        for (const entry of [...path[i]._listeners]) {
          if (entry.type === type && entry.capture) entry.fn.call(path[i], event);
        }
      }
      for (let i = 0; i < path.length; i++) {
        for (const entry of [...path[i]._listeners]) {
          if (entry.type === type && !entry.capture) entry.fn.call(path[i], event);
        }
        if (type === "click" && typeof path[i]._onclick === "function") path[i]._onclick.call(path[i], event);
      }
    }
    click() { this.dispatch("click"); }
    append(...items) {
      for (const child of items) {
        if (child.parentElement && child.parentElement !== this) child.parentElement.removeChild(child);
        child.parentElement = child.parentNode = this;
        this.children.push(child);
      }
    }
    insertBefore(child, ref) {
      if (child.parentElement) {
        const oldIdx = child.parentElement.children.indexOf(child);
        if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
      }
      child.parentElement = child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = child.parentNode = null;
      }
      return child;
    }
    remove() { this.parentElement?.removeChild(this); }
    replaceChildren(...items) {
      for (const c of [...this.children]) this.removeChild(c);
      this.ownText = "";
      this.append(...items);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return this === node || this.children.some(c => c.contains(node)); }
    matches(selector) {
      return selector.split(",").some(part => {
        const s = part.trim();
        if (s === "*") return true;
        if (s.startsWith(".")) return s.slice(1).split(".").every(n => this.classList.contains(n));
        if (s.startsWith("#")) return this.id === s.slice(1);
        return this.tag === s;
      });
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      const out = [];
      for (const c of this.children) {
        if (c.matches(selector)) out.push(c);
        out.push(...c.querySelectorAll(selector));
      }
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 48, width: 200, height: 48 }; }
  }

  const element = (tag, className, text) => new EventNode(tag, className, text);
  const root = element("div", "sidebar-content"); root.id = "sidebar-content";
  const controls = new Map([
    ["#sidebar-content", root],
    ["#sidebar-view-toggle", element("button")],
    ["#project-select", element("select")],
  ]);
  const document = {
    body: element("body"),
    createElement: tag => new EventNode(tag),
    getElementById: id => [document.body, ...document.body.querySelectorAll("*")].find(n => n.id === id) || null
  };
  document.body.append(root); document.activeElement = document.body;
  const win = new EventNode("window");
  const prevDoc = globalThis.document;
  globalThis.document = document;
  try {
    const now = Date.now();
    const t1 = { id: "t1", title: "会话一", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 5000, updatedAt: now - 1000 };
    const t2 = { id: "t2", title: "会话二", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 4000, updatedAt: now - 2000 };
    const t3 = { id: "t3", title: "会话三", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 3000, updatedAt: now - 3000 };
    const p1 = { id: "p1", name: "项目一", cwd: "E:/repo", pinned: false, threads: [t1, t2, t3] };
    const selectedCalls = [];
    const loadCalls = [];
    const timers = new Map();
    let nextTimerId = 1;
    const context = vm.createContext({
      document, window: win, AbortController, element, Date, Set, Map, JSON,
      setTimeout: (fn, delay) => { const id = nextTimerId++; timers.set(id, { fn, delay }); return id; },
      clearTimeout: id => { timers.delete(id); },
      selectedId: "t1", thread: { id: "t1" }, sidebarBusy: false,
      session: { device: { id: "device-a", createdAtMs: 1 }, readOnly: false },
      sidebar: {
        recent: [t1, t2, t3], pinnedThreads: [], projects: [p1], nextCursor: "cursor-2",
        recentPriorityIds: [], recentPriorityClearableIds: [],
        preferences: { mode: "project", chats: "updated_at", pinned: "manual", projects: "manual" }
      },
      sidebarFilters: { mode: null, chats: null, pinned: null, projects: null, showPinned: false },
      sidebarPreferenceScope: '["device-a",1]',
      sidebarPreferenceStore: createSidebarPreferenceStore({ storage: disk }), connected: true,
      privateInputScope: value => value?.device ? JSON.stringify([value.device.id, value.device.createdAtMs]) : null,
      $: selector => controls.get(selector),
      icon: name => { const n = element("span", "ui-icon"); n.dataset.icon = name; return n; },
      // 直接使用生产 ui/dom.js 的 button()（内部调用 addEventListener("click", action)），确保真实事件双触发语义被校验。
      button: realDomButton,
      renderSessionFilter() {}, syncSideThreadUnread() {}, syncClientUnreadBadge() {}, filterDeletedSidebar() {},
      filterSideThreadSidebar() {}, setSelectOptions() {}, changeCreationProject() {}, newChatProjectOptions: () => [],
      restoreSidebarPreferences() {}, appearance: { projectThreadLimit: 5 }, search: "",
      sessionTypeVisible: () => true, projectTypeVisible: () => true, collapsed: new Set(),
      collapsedSidebarSections: new Set(), projectVisibleThreadCounts: new Map(), recentLimit: 40,
      threadDeletions: new Map(), threadDeletionKey: id => `dev:${id}`, threadDeletionChecks: new Set(),
      threadDeletionConflict: () => false, independentThreadWindowAvailable: () => false, threadOpenInMenu: () => [],
      threadMenuOptions: () => [{ value: "rename", label: "重命名" }],
      projectMenuOptions: () => [{ value: "newChat", label: "在此项目新建会话" }],
      bindSidebarRowMenu() {},
      rowMenu: (id, label, options) => Object.assign(element("button", "row-menu-button"), { id, title: label, menuOptions: options }),
      priorityClearRequest: null, enabledInstanceIds: () => ["codex:local"],
      loadSidebar: async cursor => { loadCalls.push(cursor); },
      activePopup: null, fitPopup() {}, renderPopup() {}, closePopup() {}, togglePopup() {}, openPopup() {},
      claudeThreadId: () => false, antigravityThreadId: () => false, threadReadOnly: () => false,
      selectThread: async id => { selectedCalls.push(id); context.selectedId = id; context.thread = { id }; context.renderSidebar(); },
      startNewChat() {}, changeSidebar() {}, notice() {}, markVisibleThreadRead() {}, syncWorkspaceSidePanelState() {},
    });
    vm.runInContext([
      sidebarPreferenceSource,
      sourceSection("function sidebarThreadActive(", "function clientUnreadThreadCount("),
      sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("),
      sourceSection("function scheduledTimeLabel("),
      sourceSection("function sidebarAttentionState("),
      sourceSection("function captureSidebarPopup(", "function renderSidebar("),
      sourceSection("function renderSidebar("),
    ].join("\n"), context);

    // 1) 经过多次重绘（触发节点复用）后，真实 EventTarget 语义下每个复用按钮点击均只执行一次。
    context.renderSidebar();
    context.renderSidebar();
    const t2Link = root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2").querySelector(".thread-link");
    t2Link.click();
    assert.deepEqual(selectedCalls, ["t2"], "复用后的会话行点击必须仅触发一次 selectThread");

    const sectionToggle = root.querySelector(".section-toggle");
    assert.equal(sectionToggle.getAttribute("aria-expanded"), "true");
    sectionToggle.click();
    assert.equal(sectionToggle.getAttribute("aria-expanded"), "false", "复用后的分组折叠按钮单击必须成功收起而非双触发抵消");
    sectionToggle.click();
    assert.equal(sectionToggle.getAttribute("aria-expanded"), "true", "再次单击必须展开分组");

    const projectToggle = root.querySelector(".project-title");
    assert.equal(projectToggle.getAttribute("aria-expanded"), "true");
    projectToggle.click();
    assert.equal(projectToggle.getAttribute("aria-expanded"), "false", "复用后的项目折叠按钮单击必须成功收起而非双触发抵消");
    projectToggle.click();
    assert.equal(projectToggle.getAttribute("aria-expanded"), "true");

    const loadMore = root.querySelector(".load-more");
    loadMore.click();
    assert.deepEqual(loadCalls, ["cursor-2"], "复用后的加载更多按钮单击必须仅触发一次 loadSidebar");

    // 2) 指针按压行期间后台 renderSidebar() 不得改写 DOM 顺序；click 命中后立即解锁并完成切换。
    selectedCalls.length = 0;
    const t3Link = root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t3").querySelector(".thread-link");
    t3Link.dispatch("pointerdown", { pointerId: 7, button: 0 });
    // 模拟按压瞬间后台刷新把 t3 标题改名并把 t3 挪到最前
    t3.title = "会话三（后台更新）";
    p1.threads = [t3, t1, t2];
    context.renderSidebar();
    assert.deepEqual(
      root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
      ["t1", "t2", "t3"],
      "按压期间后台 renderSidebar() 必须延后，不得在 mouseup 前移动行导致浏览器吞掉 click",
    );
    win.dispatch("pointerup", { pointerId: 7 });
    // pointerup 当帧尚未进入下一次宏任务，DOM 仍稳定以保护同步 click 派发
    assert.deepEqual(root.querySelectorAll(".thread-row").map(n => n.dataset.threadId), ["t1", "t2", "t3"]);
    t3Link.click();
    assert.deepEqual(selectedCalls, ["t3"], "click 须稳定命中原节点并切换会话");
    assert.deepEqual(
      root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
      ["t3", "t1", "t2"],
      "click 解锁后触发的 renderSidebar 须同步呈现最新后台顺序",
    );
    assert.equal(t3Link.querySelector(".thread-label").textContent, "会话三（后台更新）");

    // 3) 按压后拖出释放（未产生 click）时，下一宏任务补绘须自动落盘后台更新。
    t1.title = "会话一（拖出释放后补绘）";
    p1.threads = [t1, t3, t2];
    t3Link.dispatch("pointerdown", { pointerId: 8, button: 0 });
    context.renderSidebar();
    assert.deepEqual(root.querySelectorAll(".thread-row").map(n => n.dataset.threadId), ["t3", "t1", "t2"]);
    win.dispatch("pointerup", { pointerId: 8 });
    for (const [id, entry] of [...timers]) {
      if (entry.delay === 0) { timers.delete(id); entry.fn(); }
    }
    assert.deepEqual(
      root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
      ["t1", "t3", "t2"],
      "无 click 的 pointerup 释放后须在下一宏任务补绘延后的后台侧栏更新",
    );

    // 4) 右键（button === 2）按压不得阻塞侧栏重绘。
    t2.title = "会话二（右键不阻塞）";
    t3Link.dispatch("pointerdown", { pointerId: 9, button: 2 });
    context.renderSidebar();
    assert.equal(
      root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2").querySelector(".thread-label").textContent,
      "会话二（右键不阻塞）",
    );

    // 5) CSS 契约：.thread-link 横跨整行两列并按右侧列宽预留内边距，消除右侧 34px/42px 点击死区。
    const css = loadHarnessCss();
    assert.ok(css.hasDeclaration(".thread-row", "--thread-row-action-width", "34px", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row", "display", "grid", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row", "grid-template-columns", /^minmax\(0,\s*1fr\) var\(--thread-row-action-width\)$/, { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-link", "grid-area", /^1\s*\/\s*1\s*\/\s*2\s*\/\s*-1$/, { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-link", "align-self", "stretch", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-link", "position", "relative", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-link", "z-index", "0", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-state", "z-index", "1", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .thread-state", "pointer-events", "none", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row > .row-menu-button", "z-index", "2", { media: null }));
    assert.ok(css.hasDeclaration(".thread-link", "min-height", "32px", { media: null }));
    assert.ok(css.hasDeclaration(".thread-link", "padding", /^4px calc\(var\(--thread-row-action-width,\s*34px\) \+ 8px\) 4px 8px$/, { media: null }));
    assert.ok(css.hasDeclaration(".thread-row-recent > .thread-link", "min-height", "48px", { media: null }));
    assert.ok(css.hasDeclaration(".thread-row-recent > .thread-link", "padding", /^6px calc\(var\(--thread-row-action-width,\s*34px\) \+ 8px\) 6px 8px$/, { media: null }));
    assert.ok(css.hasDeclaration(
      ".thread-row",
      "--thread-row-action-width",
      "42px",
      { media: "(hover: none), (pointer: coarse), (max-width: 760px)" },
    ));
  } finally {
    globalThis.document = prevDoc;
  }
});


test("常规设置「会话缓存数」：默认 4 个、1～20 钳位、仅本端持久化且恢复默认外观不重置", async () => {
  const loaded = await loadHarnessAppSource();
  const disk = storage();
  const themeCtx = rawVm.createContext({
    localStorage: disk,
    matchMedia: () => ({ matches: false }),
    defaultSharedSettings,
    sharedSettingsState: { messageMaxWidth: 950, projectThreadLimit: 8 },
  });
  const themeApi = rawVm.runInContext(
    `(() => {\n${loaded.themeFilesBootstrapCode()}\n${loaded.moduleText("features/appearance/theme.js")}\nreturn { liveThreadCacheDefault, liveThreadCacheMin, liveThreadCacheMax, defaultAppearance, readAppearance, localAppearance, appearance };\n})()`,
    themeCtx
  );
  assert.equal(themeApi.liveThreadCacheDefault, 4);
  assert.equal(themeApi.liveThreadCacheMin, 1);
  assert.equal(themeApi.liveThreadCacheMax, 20);
  assert.equal(themeApi.defaultAppearance().liveThreadCacheLimit, 4);
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 4, "无本地记录时默认保留 4 个会话");

  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 0 }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 1, "下限钳位到 1");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 99 }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 20, "上限钳位到 20");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: "abc" }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 4, "非法值回退默认 4");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 8 }));
  const parsed = themeApi.readAppearance();
  assert.equal(parsed.liveThreadCacheLimit, 8);
  assert.equal(themeApi.localAppearance(parsed).liveThreadCacheLimit, 8, "应写入本端持久化外观对象");

  // 校验常规设置 DOM 与事件契约：位于常规页“会话显示”分组、带单位“个”、恢复默认外观不重置且调整立即修剪状态池
  const dialogJs = await readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8");
  assert.match(dialogJs, /id="appearance-live-thread-limit"/);
  assert.match(dialogJs, /<span>会话缓存数<\/span>/);
  assert.match(dialogJs, /aria-label="会话缓存数"/);
  assert.match(dialogJs, /内存中保留最近打开的空闲会话，切回直接显示并后台同步；执行中始终保留。/);
  assert.match(dialogJs, /pruneLiveThreadStores\(privateInputScope\(session\), readMainSessionState\(\)\.selectedId\)/);
  assert.match(dialogJs, /["']liveThreadCacheLimit["']/, "恢复默认外观保留列表应包含常规设置中的会话缓存数");
});


test("多会话实时状态池（live-store + live-ingest）：后台三端事件纯数据同步、执行中永不淘汰、精确空闲 LRU、事件隔离与抗盲区指纹", async () => {
  const loaded = await loadHarnessAppSource();
  const seenEnrichMaps = [];
  const ctx = rawVm.createContext({
    appearance: { liveThreadCacheLimit: 4 },
    liveThreadCacheDefault: 4,
    liveThreadCacheMin: 1,
    liveThreadCacheMax: 20,
    completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
    normalizeDisplayedTurnItems: items => Array.isArray(items) ? items : [],
    normalizeDisplayedUserMessage: item => item,
    enrichTurnTranscriptEvents: (turn, eventsMap) => { seenEnrichMaps.push(eventsMap); return turn; },
    mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
    mergeTranscriptEventEntry: (targetMap, entry) => {
      if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
      if (!["contextCompaction", "modelChanged"].includes(entry.item.type)) return false;
      targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
      return true;
    },
  });
  const live = rawVm.runInContext(
    `(() => {\n${sourceSection("function isVersionedQueueSnapshot(", "function reconcileThreadReadSnapshot(")}\n${loaded.moduleText("features/conversation/live-store.js")}\n${loaded.moduleText("features/conversation/live-ingest.js")}\nreturn { currentLiveThreadLimit, isLiveStoreActive, pruneLiveThreadStores, getLiveThreadStore, putLiveThreadStore, takeLiveThreadView, markLiveThreadStale, removeLiveThreadStore, clearLiveThreadStores, liveThreadStoreCount, liveThreadMatchesFingerprint, preserveUnchangedHistoryItems, ingestBackgroundThreadEvent };\n})()`,
    ctx
  );

  const scope = "device-1:100";
  let disposed = [];
  const makeView = id => ({
    items: new Map([[`${id}:item`, { node: { messageActionBinding: { dispose() { disposed.push(id); } } } }]]),
    groups: new Map(),
    activities: new Map(),
  });

  // 1) 存入 4 个空闲 + 2 个执行中（总计 6 个）：执行中会话永不淘汰，空闲会话刚好达到上限 4
  for (const id of ["idle-1", "idle-2", "idle-3", "idle-4"]) {
    live.putLiveThreadStore(scope, id, {
      thread: { id, title: id, status: { type: "idle" } },
      turns: [{ id: `t-${id}`, status: "completed", items: [{ id: `m-${id}`, type: "agentMessage", status: "completed", text: "ok" }] }],
      view: makeView(id),
      active: false,
      knownTurnCount: 1,
    }, { protectedThreadId: id });
  }
  for (const id of ["agy-run-1", "codex-run-2"]) {
    live.putLiveThreadStore(scope, id, {
      thread: { id, title: id, status: { type: "active" } },
      turns: [{ id: `t-${id}`, status: "inProgress", items: [{ id: `u-${id}`, type: "userMessage", status: "completed", content: [{ type: "text", text: "run" }] }] }],
      view: makeView(id),
      active: true,
      knownTurnCount: 1,
    }, { protectedThreadId: id });
  }
  assert.equal(live.liveThreadStoreCount(scope), 6, "4 空闲 + 2 执行中应全部保留");
  assert.deepEqual(disposed, []);

  // 2) 再存入第 5 个空闲会话（且 protectedThreadId = idle-5 在池中）：必须精确保留 4 个空闲（而非 5 个），淘汰最旧的 idle-1
  live.putLiveThreadStore(scope, "idle-5", {
    thread: { id: "idle-5", title: "idle-5", status: { type: "idle" } },
    turns: [{ id: "t-idle-5", status: "completed", items: [] }],
    view: makeView("idle-5"),
    active: false,
    knownTurnCount: 1,
  }, { protectedThreadId: "idle-5" });
  assert.equal(live.getLiveThreadStore(scope, "idle-1"), null, "最旧空闲会话应被精确 LRU 淘汰");
  assert.deepEqual(disposed, ["idle-1"], "淘汰时必须释放旧视图的 messageActionBinding");
  assert.ok(live.getLiveThreadStore(scope, "agy-run-1"), "后台执行中的 AGY 会话绝不能被淘汰");
  assert.ok(live.getLiveThreadStore(scope, "codex-run-2"), "后台执行中的 Codex 会话绝不能被淘汰");

  // 3) 调低常规设置上限为 2 并以池内 idle-5 作为 protectedThreadId 修剪：空闲总数精确缩至 2（idle-4, idle-5）
  ctx.appearance.liveThreadCacheLimit = 2;
  live.pruneLiveThreadStores(scope, "idle-5");
  assert.equal(live.getLiveThreadStore(scope, "idle-2"), null);
  assert.equal(live.getLiveThreadStore(scope, "idle-3"), null);
  assert.ok(live.getLiveThreadStore(scope, "idle-4"));
  assert.ok(live.getLiveThreadStore(scope, "idle-5"));
  assert.ok(live.getLiveThreadStore(scope, "agy-run-1"));
  assert.ok(live.getLiveThreadStore(scope, "codex-run-2"));

  // 4) 后台 AGY 会话接收事件必须使用自身 store.transcriptEvents（绝不读前台全局），先 item/started 后 delta 保持 live
  seenEnrichMaps.length = 0;
  assert.equal(Boolean(live.ingestBackgroundThreadEvent(scope, { method: "item/started" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    item: { id: "r-1", type: "reasoning", status: "inProgress", summary: [] }
  }, { selectedId: "idle-5" })), true);
  live.ingestBackgroundThreadEvent(scope, { method: "item/reasoning/summaryTextDelta" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1", itemId: "r-1", summaryIndex: 0, delta: "正在深度分析..."
  }, { selectedId: "idle-5" });
  live.ingestBackgroundThreadEvent(scope, { method: "item/started" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    item: { id: "a-1", type: "agentMessage", status: "inProgress", text: "" }
  }, { selectedId: "idle-5" });
  live.ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1", itemId: "a-1", delta: "最新回复内容"
  }, { selectedId: "idle-5" });
  const runningStore = live.getLiveThreadStore(scope, "agy-run-1");
  assert.equal(seenEnrichMaps.at(-1), runningStore.transcriptEvents, "后台事件投影必须传入该会话独立的 store.transcriptEvents");
  assert.equal(runningStore.syncState, "live");
  assert.equal(runningStore.touchedItems.has("t-agy-run-1:a-1"), true, "后台修改的条目应记录到 touchedItems 供恢复版本保护");

  // 5) 抗盲区指纹核对：流式 UTF-16 长度增长、并发非末条完成、自动压缩、子代理终态变化、Codex 分页 truncatable
  assert.equal(live.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: false
    }
  }), true, "完全一致时指纹应命中");
  assert.equal(live.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容（还有更多）".length, checkpointCount: 0, truncatable: false
    }
  }), false, "同条 inProgress 流式文本更长时必须判失配触发静默补拉");
  assert.equal(live.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 1, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: false
    }
  }), false, "非末条并发条目已完成（incompleteItemCount 减少）时必须判失配");
  assert.equal(live.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 1, truncatable: false
    }
  }), false, "服务端出现新增自动压缩检查点时必须判失配");
  assert.equal(live.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: null, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 80, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: true
    }
  }), true, "Codex 超 40 项分页轮次（truncatable=true）不得因总数差误判假阴性");

  // 6) 漏收 item/started 直接收到 delta 必须标 stale；turn/completed 完成后标 stale 并自动 touch 居最新位
  live.ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
    threadId: "codex-run-2", turnId: "t-codex-run-2", itemId: "missing-start-item", delta: "后半段"
  }, { selectedId: "idle-5" });
  assert.equal(live.getLiveThreadStore(scope, "codex-run-2").syncState, "stale", "后台漏收 item/started 的残缺 delta 必须标记 stale");

  live.ingestBackgroundThreadEvent(scope, { method: "turn/completed" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    turn: { id: "t-agy-run-1", status: "completed", items: [{ id: "a-1", type: "agentMessage", status: "completed", text: "最新回复内容" }] }
  }, { selectedId: "idle-5" });
  const agyDone = live.getLiveThreadStore(scope, "agy-run-1");
  assert.ok(agyDone, "刚在后台完成任务的会话应置为最新 LRU 位而不被立刻淘汰");
  assert.equal(agyDone.syncState, "live", "正常收到完整事件的后台 turn/completed 保持 live，由切回指纹决定是否需补拉");
  assert.equal(live.getLiveThreadStore(scope, "idle-4"), null, "旧空闲会话应让位给刚完成任务的后台会话");

  // 7) 后台事件缺口验证：asyncQuestions 与 blocking requests 互不抹除，Claude preview 单调防倒退，plan 防乱序
  live.ingestBackgroundThreadEvent(scope, { method: "remote/asyncQuestionsChanged" }, {
    threadId: "codex-run-2", requests: [{ id: "aq-1", method: "remote/requestUserInputAsync" }]
  }, { selectedId: "idle-5" });
  live.ingestBackgroundThreadEvent(scope, { method: "remote/requestsChanged" }, {
    threadId: "codex-run-2", requests: [{ id: "bk-1", method: "item/fileChange/requestApproval" }], requestsEpoch: "e1", requestsRevision: 2
  }, { selectedId: "idle-5" });
  assert.deepEqual(
    Array.from(live.getLiveThreadStore(scope, "codex-run-2").thread.requests, r => r.id),
    ["bk-1", "aq-1"],
    "remote/requestsChanged 不得抹掉共存的异步提问"
  );

  const claudeId = "claude-00000000-0000-4000-8000-000000000009";
  live.putLiveThreadStore(scope, claudeId, {
    thread: { id: claudeId, title: "Claude", status: { type: "active" } },
    turns: [{ id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64), items: [] }],
    active: true,
    knownTurnCount: 1,
  }, { protectedThreadId: "idle-5" });
  live.ingestBackgroundThreadEvent(scope, { method: "claude/history/updated" }, {
    threadId: claudeId, preview: true,
    thread: { id: claudeId, status: { type: "active" } },
    turns: [{ id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64),
      items: [{ id: "native-live-u1", type: "agentMessage", _nativePreview: true, text: "Claude 流式预览更长内容" }] }]
  }, { selectedId: "idle-5" });
  live.ingestBackgroundThreadEvent(scope, { method: "claude/history/updated" }, {
    threadId: claudeId, preview: true,
    thread: { id: claudeId, status: { type: "active" } },
    turns: [{ id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64),
      items: [{ id: "native-live-u1", type: "agentMessage", _nativePreview: true, text: "Claude 流式" }] }]
  }, { selectedId: "idle-5" });
  assert.equal(live.getLiveThreadStore(scope, claudeId).turns.get("ct-1").items[0].text, "Claude 流式预览更长内容", "乱序短预览不得覆盖较长实时预览");

  // 8) 定稿条目对象引用复用
  const oldDone = { id: "m1", type: "agentMessage", status: "completed", text: "unchanged" };
  const oldLive = { id: "m2", type: "agentMessage", status: "inProgress", text: "streaming" };
  const prevMap = new Map([["m1", oldDone], ["m2", oldLive]]);
  const incomingDone = { id: "m1", type: "agentMessage", status: "completed", text: "unchanged" };
  const incomingLive = { id: "m2", type: "agentMessage", status: "inProgress", text: "streaming" };
  const preserved = live.preserveUnchangedHistoryItems(prevMap, [incomingDone, incomingLive]);
  assert.equal(preserved[0], oldDone, "内容未变的定稿条目应复用原对象引用，避免重建旧 DOM/Markdown");
  assert.equal(preserved[1], incomingLive, "进行中的流式条目不强制复旧引用");
});


test("切会话零加载与首读防三段闪烁：冷启动 SSE 握手中不闪旧快照、真实指纹联调与失配补拉开启 transcriptChecking", async () => {
  const loaded = await loadHarnessAppSource();
  const h = sideCreationNavigationHarness(), { context } = h;
  const liveCtx = rawVm.createContext({
    appearance: { liveThreadCacheLimit: 4 },
    liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
    completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
  });
  const realLive = rawVm.runInContext(
    `(() => {\n${sourceSection("function isVersionedQueueSnapshot(", "function reconcileThreadReadSnapshot(")}\n${loaded.moduleText("features/conversation/live-store.js")}\nreturn { getLiveThreadStore, putLiveThreadStore, takeLiveThreadView, markLiveThreadStale, removeLiveThreadStore, liveThreadMatchesFingerprint };\n})()`,
    liveCtx
  );

  const scopeOf = s => context.privateInputScope(s);
  const cacheCalls = [], historyCalls = [], threadCalls = [], checkingAtHistoryLoad = [];
  let placeholderCount = 0;
  let nextThreadResponse = null;

  Object.assign(context, {
    EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
    stream: { readyState: 1 },
    readScope: scopeOf(context.session),
    threadEphemeralState: () => false,
    persistentThreadDisplayAllowed: () => true,
    optionalCachedRead: task => task,
    notifiedQueue: null, notifiedQueueEdits: null, isMissingThreadError: () => false,
    historyPlaceholder: () => { placeholderCount++; return { tag: "div", className: "empty-conversation" }; },
    loadHistory: async (_older, _version) => {
      historyCalls.push(context.selectedId);
      checkingAtHistoryLoad.push(context.transcriptChecking);
    },
    api: async (path, payload) => {
      if (path === "/api/read/thread") {
        threadCalls.push(payload.threadId);
        return typeof nextThreadResponse === "function" ? nextThreadResponse(payload.threadId) : { thread: { id: payload.threadId, title: payload.threadId } };
      }
      return {};
    },
    readCache: {
      get: async (_owner, kind, id) => {
        cacheCalls.push([kind, id]);
        if (kind === "transcript") {
          return { turns: [{ id: "old-idb-turn", status: "completed", items: [{ id: "old-item", type: "agentMessage", status: "completed", text: "旧两轮内容" }] }], transcriptEvents: [], historyCursor: null, followMessages: true };
        }
        return null;
      },
      remove: async () => {},
    },
    transcriptCache: {
      _map: new Map(),
      put(_dev, id, snap) { this._map.set(id, snap); },
      get(_dev, id) { return this._map.get(id) || null; },
      takeView() { return null; },
      remove(_dev, id) { this._map.delete(id); },
    },
    getLiveThreadStore: realLive.getLiveThreadStore,
    takeLiveThreadView: realLive.takeLiveThreadView,
    removeLiveThreadStore: realLive.removeLiveThreadStore,
    liveThreadMatchesFingerprint: realLive.liveThreadMatchesFingerprint,
    setTurns: next => { context.turns = next; },
    setThread: next => { context.thread = next; },
    setSessionPlan() {}, setHistoryCursor() {}, setHistoryInitialized: v => { context.historyInitialized = v; },
    setRecentHistoryPage() {}, setFollowMessages() {}, setTranscriptChecking: v => { context.transcriptChecking = v; },
    setHistoryScrollTop() {}, claudeThreadId: id => id.startsWith("claude-"),
    renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    turnFieldVersions: new Map(), turnVersions: new Map(), itemVersions: new Map(),
    setMessageVersion: v => { context.messageVersion = v; return v; },
    replaceTranscriptEvents() {}, renderMessages() {},
  });
  wiredVm.runInContext(
    loaded.section("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(") + "\n" + loaded.section("function restoreTranscriptViewport("),
    context
  );

  // 场景 1：冷启动在线（刚 openStream，SSE 处于 CONNECTING 态、connected 仍为 false）——必须跳过 IndexedDB transcript，绝不闪旧两轮
  context.connected = false;
  context.stream = { readyState: 0 };
  nextThreadResponse = id => ({ thread: { id, title: "冷启动首读会话" } });
  await context.selectThread("cold-start-online");
  assert.equal(placeholderCount, 1, "冷启动首次在线阅读应直接显示加载占位");
  assert.equal(cacheCalls.some(([kind]) => kind === "transcript"), false, "冷启动 SSE CONNECTING 在线态不得从 IndexedDB 读取旧正文");
  assert.deepEqual(historyCalls, ["cold-start-online"]);
  assert.deepEqual(threadCalls, ["cold-start-online"]);

  // 场景 1b：校验 restoreReadViews 源码不再预灌 transcript 到 transcriptCache
  const threadDisplayJs = await readFile(new URL("../../assets/harness/features/session/thread-display.js", import.meta.url), "utf8");
  assert.doesNotMatch(threadDisplayJs, /readCache\.get\(scope,\s*"transcript"/, "restoreReadViews 不得在线预读 transcript 造成重启首读闪烁");

  // 场景 2：真正离线（connected=false 且 stream 已 CLOSED/null）——保留 IndexedDB 正文回退
  cacheCalls.length = 0; historyCalls.length = 0; threadCalls.length = 0; placeholderCount = 0;
  context.connected = false;
  context.stream = { readyState: 2 };
  await context.selectThread("first-offline");
  assert.equal(cacheCalls.some(([kind, id]) => kind === "transcript" && id === "first-offline"), true, "离线首读应保留 IndexedDB 正文回退");

  // 场景 3：命中 live 状态池且真实指纹完全一致——零占位、零 /api/read/history、仅静默 /api/read/thread
  cacheCalls.length = 0; historyCalls.length = 0; threadCalls.length = 0; checkingAtHistoryLoad.length = 0; placeholderCount = 0;
  context.connected = true;
  context.stream = { readyState: 1 };
  const scope = scopeOf(context.session);
  const liveTurn = { id: "turn-latest", status: "inProgress", items: [{ id: "item-thinking", type: "reasoning", status: "inProgress", summary: ["思考中"] }] };
  realLive.putLiveThreadStore(scope, "agy-live", {
    thread: { id: "agy-live", title: "AGY 执行中", status: { type: "active" } },
    turns: [liveTurn],
    active: true,
    knownTurnCount: 1,
    syncState: "live",
  });
  nextThreadResponse = id => ({
    thread: {
      id, title: "AGY 执行中", status: { type: "active" },
      historyFingerprint: {
        turnCount: 1, latestTurnId: "turn-latest", latestTurnStatus: "inProgress",
        latestItemCount: 1, latestItemId: "item-thinking", latestItemStatus: "inProgress",
        incompleteItemCount: 1, latestItemContentLen: "思考中".length, checkpointCount: 0, truncatable: false
      }
    }
  });
  await context.selectThread("agy-live");
  assert.equal(placeholderCount, 0, "命中 live 状态池切会话不得闪烁加载中占位");
  assert.deepEqual(threadCalls, ["agy-live"], "仍应静默发起 /api/read/thread 核对状态与指纹");
  assert.deepEqual(historyCalls, [], "真实指纹一致时应彻底免发 /api/read/history");
  assert.deepEqual(JSON.parse(JSON.stringify(context.turns.get("turn-latest"))), liveTurn);
  assert.notEqual(context.turns.get("turn-latest"), liveTurn, "M1 单源隔离：主面板与 liveStore 绝不共享 turn 引用");
  assert.notEqual(context.turns.get("turn-latest").items, liveTurn.items, "M1 单源隔离：主面板与 liveStore 绝不共享 turn.items 引用");
  assert.equal(context.transcriptChecking, false, "live 会话切回后不锁分页状态");

  // 场景 4：命中 live 状态池但真实指纹失配——不闪加载中、触发静默补拉且补拉前已置 transcriptChecking = true 防止跨页历史断层
  historyCalls.length = 0; threadCalls.length = 0; checkingAtHistoryLoad.length = 0; placeholderCount = 0;
  nextThreadResponse = id => ({
    thread: {
      id, title: "AGY 执行中", status: { type: "idle" },
      historyFingerprint: {
        turnCount: 8, latestTurnId: "turn-8", latestTurnStatus: "completed",
        latestItemCount: 2, latestItemId: "item-new-reply", latestItemStatus: "completed",
        incompleteItemCount: 0, latestItemContentLen: 10, checkpointCount: 0, truncatable: false
      }
    }
  });
  context.selectedId = "other";
  await context.selectThread("agy-live");
  assert.equal(placeholderCount, 0, "指纹失配仍保持当前内容不闪加载中");
  assert.deepEqual(historyCalls, ["agy-live"], "指纹失配时自动静默补拉历史");
  assert.deepEqual(checkingAtHistoryLoad, [true], "指纹失配发起补拉前必须置 transcriptChecking = true 以防跨页断层与游标冻结");

  // 场景 5：stale 状态池（断线重连后）——保持现有内容不回退加载中，同时并发补拉历史
  historyCalls.length = 0; threadCalls.length = 0; checkingAtHistoryLoad.length = 0; placeholderCount = 0;
  realLive.markLiveThreadStale(scope, "agy-live");
  context.selectedId = "other";
  await context.selectThread("agy-live");
  assert.equal(placeholderCount, 0, "stale 会话切回仍先展示原画面不清空回加载中");
  assert.deepEqual(historyCalls, ["agy-live"], "stale 会话切回立即触发后台补拉历史");
  assert.deepEqual(checkingAtHistoryLoad, [true]);
});


test("readCache.get 走 readonly 事务不阻塞于不相关慢 put()，且严格保障 Read-Your-Own-Writes 与条件过期清理", async () => {
  // 1) 验证 createReadCache.get 走 readonly 事务 + 删后不复活 + 写后立即可读 + 过期清理不误删新写入
  const stores = { records: new Map(), meta: new Map() };
  const modes = [];
  let holdPutFinish = null;
  let fakeNow = 1_000_000;
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction(_names, mode) {
      modes.push(mode);
      let pendingReqs = 0, settled = false;
      const gate = mode === "readwrite" && holdPutFinish ? (() => { const g = holdPutFinish; holdPutFinish = null; return g; })() : null;
      const tryComplete = () => {
        if (settled || pendingReqs > 0) return;
        const finish = () => {
          if (settled || pendingReqs > 0) return;
          settled = true;
          tx.oncomplete?.();
        };
        if (gate) gate.then(() => queueMicrotask(finish));
        else queueMicrotask(finish);
      };
      const tx = {
        oncomplete: null, onerror: null, onabort: null,
        abort() { if (settled) return; settled = true; queueMicrotask(() => tx.onabort?.()); },
        objectStore(name) {
          const map = stores[name];
          return {
            get(key) {
              const req = { result: map.get(key), onsuccess: null };
              pendingReqs++;
              queueMicrotask(() => {
                req.onsuccess?.();
                pendingReqs--;
                tryComplete();
              });
              return req;
            },
            put(value, key) {
              map.set(key, value);
              return {};
            },
            delete(key) { map.delete(key); return {}; },
            clear() { map.clear(); return {}; },
          };
        }
      };
      queueMicrotask(tryComplete);
      return tx;
    }
  };
  const fakeIdb = {
    open() {
      const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    }
  };
  const cache = createReadCache({ indexedDB: fakeIdb, now: () => fakeNow });
  await cache.activate("scope-a");
  await cache.put("scope-a", "thread", "t-1", { id: "t-1", title: "缓存标题" });

  // 挂起不相关 key 的 put()，验证并发 get("t-1") 走 readonly 事务立即可读
  const putGate = deferred();
  holdPutFinish = putGate.promise;
  const slowPut = cache.put("scope-a", "transcript", "t-big", { turns: [{ id: "1" }] });
  const got = await cache.get("scope-a", "thread", "t-1");
  assert.deepEqual(got, { id: "t-1", title: "缓存标题" }, "get() 必须在慢 put() 尚未提交时立即完成读取");
  assert.equal(modes.at(-1), "readonly", "get() 必须使用 readonly 事务");
  // 同 key 挂起中的 put() 应立即可读（Read-Your-Own-Writes）
  assert.deepEqual(await cache.get("scope-a", "transcript", "t-big"), { turns: [{ id: "1" }] }, "在途 put() 的同 key 读取必须立即返回最新写入");
  // 删后立刻读不得复活旧缓存（例如 remote/threadReverted 紧跟 selectThread）
  const pendingDelete = cache.remove("scope-a", "thread", "t-1");
  assert.equal(await cache.get("scope-a", "thread", "t-1"), null, "在途 remove() 期间同 key 读取必须返回 null，禁止复活旧缓存");
  putGate.resolve();
  await slowPut;
  await pendingDelete;

  // 过期记录触发的后台清理不得误删并发新写入的新鲜数据
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 1 }, { maxAge: 100 });
  fakeNow += 200;
  const expiredRead = await cache.get("scope-a", "thread", "t-exp");
  assert.equal(expiredRead, null);
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 2 }, { maxAge: 10_000 });
  assert.deepEqual(await cache.get("scope-a", "thread", "t-exp"), { id: "t-exp", v: 2 }, "条件清理不得误删并发新写入的新鲜数据");

  // 2) 校验 session-reader.js（单源读取管线）中 AGY/Claude 首屏最新页默认携带 limit: 4
  const readerJs = await readFile(new URL("../../assets/harness/features/conversation/session-reader.js", import.meta.url), "utf8");
  assert.match(readerJs, /antigravityThreadId\(threadId\)[\s\S]*?claudeThreadId\(threadId\)[\s\S]*?limit:\s*4/);
});


test("第二轮全量审计回归：Claude sessionPlan 与版本保护、跨授权 readCache 隔离、状态池裁剪与切会话边界", async () => {
  const loaded = await loadHarnessAppSource();

  // 1) P0-2 + P2-3：readCache 跨授权写入/删除/失效立即拒绝且绝不污染新授权；过期 pendingWrites 判 null；孤儿索引自动清理
  {
    const stores = { records: new Map(), meta: new Map() };
    let fakeNow = 10_000;
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      transaction(_names, _mode) {
        let pendingReqs = 0, settled = false;
        const tryComplete = () => {
          if (settled || pendingReqs > 0) return;
          settled = true;
          queueMicrotask(() => tx.oncomplete?.());
        };
        const tx = {
          oncomplete: null, onerror: null, onabort: null,
          abort() { if (settled) return; settled = true; queueMicrotask(() => tx.onabort?.()); },
          objectStore(name) {
            const map = stores[name];
            return {
              get(key) {
                const req = { result: map.get(key), onsuccess: null };
                pendingReqs++;
                queueMicrotask(() => { req.onsuccess?.(); pendingReqs--; tryComplete(); });
                return req;
              },
              put(value, key) { map.set(key, value); return {}; },
              delete(key) { map.delete(key); return {}; },
              clear() { map.clear(); return {}; },
            };
          },
        };
        queueMicrotask(tryComplete);
        return tx;
      },
    };
    const fakeIdb = {
      open() {
        const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const cache = createReadCache({ indexedDB: fakeIdb, now: () => fakeNow });
    await cache.activate("scope-a");
    await cache.activate("scope-b");
    await cache.put("scope-b", "thread", "t-1", { id: "t-1", owner: "b" });
    // 旧授权 scope-a 的迟到 put / remove / invalidate 必须立即拒绝且绝不能污染或抹掉 scope-b
    await assert.rejects(() => cache.put("scope-a", "thread", "t-1", { id: "t-1", owner: "a" }));
    await assert.rejects(() => cache.remove("scope-a", "thread", "t-1"));
    await assert.rejects(() => cache.invalidate("scope-a", "thread"));
    assert.deepEqual(await cache.get("scope-b", "thread", "t-1"), { id: "t-1", owner: "b" }, "旧授权写入/删除/失效绝不能影响新授权读取");

    // 过期 pendingWrites 命中时返回 null，且落盘后绝不得按新时钟续命复活
    const pendingPut = cache.put("scope-b", "thread", "t-short", { id: "t-short" }, { maxAge: 50 });
    fakeNow += 100;
    assert.equal(await cache.get("scope-b", "thread", "t-short"), null, "在途 pendingWrites 过期后必须返回 null");
    assert.equal(await pendingPut, false, "排队期间已过期的 put 事务不得写入复活");
    assert.equal(await cache.get("scope-b", "thread", "t-short"), null, "过期 put 事务提交后再次读取仍必须为 null");

    // 孤儿索引条目（meta.index 存在但 records 缺失非字符串）应返回 null 并清理孤儿索引
    await cache.put("scope-b", "thread", "t-orphan", { id: "t-orphan" }, { maxAge: 60_000 });
    const orphanKey = JSON.stringify(["thread", "t-orphan"]);
    stores.records.delete(orphanKey);
    assert.equal(await cache.get("scope-b", "thread", "t-orphan"), null);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(
      (stores.meta.get("index") || []).some(e => e.key === orphanKey),
      false,
      "孤儿索引条目必须在读取发现非字符串后异步清理出 meta.index"
    );
  }

  // 2) P0-5 + P1-5 + P1-6：live-store 完成态同构、字节序子代理映射、localTruncated 保护、长会话保留新轮、live-ingest 空 turn/started 保持 live + 迟到防重激活 + compaction 先置 completed + partialItems
  {
    const ctx = rawVm.createContext({
      appearance: { liveThreadCacheLimit: 4 },
      liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
      completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
      isActiveAgySubagentCard: item => item?.type === "collabAgentToolCall" && item?.source === "antigravity" && item?.displayStatus === "active",
      normalizeDisplayedTurnItems: items => Array.isArray(items) ? items : [],
      normalizeDisplayedUserMessage: item => item,
      enrichTurnTranscriptEvents: turn => turn,
      mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
      mergeTranscriptEventEntry: (targetMap, entry) => {
        if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
        if (!["contextCompaction", "modelChanged", "modelRerouted"].includes(entry.item.type)) return false;
        targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
        return true;
      },
    });
    const live = rawVm.runInContext(
      `(() => {\n${sourceSection("function isVersionedQueueSnapshot(", "function reconcileThreadReadSnapshot(")}\n${loaded.moduleText("features/conversation/live-store.js")}\n${loaded.moduleText("features/conversation/live-ingest.js")}\nreturn { isFingerprintItemCompleted, putLiveThreadStore, getLiveThreadStore, liveThreadMatchesFingerprint, ingestBackgroundThreadEvent };\n})()`,
      ctx
    );

    // P0-5: isFingerprintItemCompleted 与后端完全同构
    assert.equal(live.isFingerprintItemCompleted({ type: "collabAgentToolCall", status: "inProgress", completedAtMs: 1234 }, true), false, "AGY 进行中子代理卡片即使含 completedAtMs 也必须判未完成");
    assert.equal(live.isFingerprintItemCompleted({ type: "claudeLocalCommand", completedAtMs: 2000 }, false), true, "Claude 已带 completedAtMs 的本地命令判已完成");
    assert.equal(live.isFingerprintItemCompleted({ type: "userMessage" }, true), true, "终态轮次缺失 status 的 userMessage 判已完成");
    assert.equal(live.isFingerprintItemCompleted({ type: "userMessage" }, false), false, "进行中轮次缺失 status 的 userMessage 判未完成");

    // P0-5: subagentStates 码点序（'B' < 'a'）、modelChanged 过滤与 localTruncated 保护
    const fpStore = {
      hydrated: true, syncState: "live", knownTurnCount: 1,
      turns: new Map([["t1", {
        id: "t1", status: "completed",
        items: [
          { id: "u1", type: "userMessage" },
          { id: "mc1", type: "modelChanged", model: "gpt-5" },
          { id: "sub1", type: "subAgentActivity", status: "completed", agents_states: { "a-id": "active", "B-id": { status: "completed" } } },
          { id: "a1", type: "agentMessage", text: "ok" }
        ]
      }]])
    };
    assert.equal(live.liveThreadMatchesFingerprint(fpStore, {
      historyFingerprint: {
        turnCount: 1, latestTurnId: "t1", latestTurnStatus: "completed",
        latestItemCount: 3, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
        latestItemId: "a1", latestItemStatus: null, latestItemContentLen: 2,
        subagentStates: [{ id: "sub1", status: "completed", agents: [["B-id", "completed"], ["a-id", "active"]] }]
      }
    }), true, "modelChanged 过滤 + 码点排序 + 终态缺失 status 条目应与后端指纹完全一致");
    assert.equal(live.liveThreadMatchesFingerprint(fpStore, {
      historyFingerprint: {
        turnCount: 1, latestTurnId: "t1", latestTurnStatus: "completed",
        latestItemCount: 50, incompleteItemCount: 0, checkpointCount: 3, truncatable: true,
        latestItemId: "a1", latestItemStatus: null, latestItemContentLen: 2,
        subagentStates: [{ id: "older-sub-outside-window", status: "completed", agents: [] }]
      }
    }), true, "truncatable=true 时被截断的更早 checkpointCount 与窗外子代理卡片不得误报失配");

    // P1-5: 超过 MAX_PARKED_TURNS(24) 时裁剪旧页但完整保留 recentWindowTurns 之后的新增实时轮次 T26/T27
    const turns27 = Array.from({ length: 27 }, (_, i) => ({ id: `turn-${i + 1}`, status: "completed", items: [] }));
    const windowStartTurns = turns27.slice(20, 25); // turn-21..turn-25
    const parked = live.putLiveThreadStore("s1", "long-thread", {
      thread: { id: "long-thread", status: { type: "idle" } },
      turns: turns27,
      recentWindowTurns: windowStartTurns,
      recentWindowCursor: "cursor-20",
      knownTurnCount: 27,
    });
    assert.deepEqual(
      Array.from(parked.turns.keys()),
      ["turn-21", "turn-22", "turn-23", "turn-24", "turn-25", "turn-26", "turn-27"],
      "离开超长会话裁剪旧页时必须完整保留 recentWindowTurns 之后的新增实时轮次 turn-26/turn-27"
    );

    // P1-6: 空 turn/started 保持 live；迟到 turn/started 不重激活终态轮；contextCompaction 先设 completed 再入 transcriptEvents；missing-start 记 partialItems；支持 nativeError 兜底
    const bgStore = live.putLiveThreadStore("s1", "codex-bg", {
      thread: { id: "codex-bg", status: { type: "idle" } },
      turns: [{ id: "t-done", status: "completed", items: [] }],
      active: false, knownTurnCount: 1, syncState: "live",
    });
    live.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "codex-bg", turn: { id: "t-done", items: [] }
    }, { selectedId: "other" });
    assert.equal(bgStore.turns.get("t-done").status, "completed", "迟到 turn/started 不得把已终态轮次重激活为 inProgress");
    live.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "codex-bg", turn: { id: "t-2", items: [] }
    }, { selectedId: "other" });
    assert.equal(bgStore.syncState, "live", "Codex 空 items 的 turn/started 不得无条件标 stale");
    live.ingestBackgroundThreadEvent("s1", { method: "item/completed" }, {
      threadId: "codex-bg", turnId: "t-2", item: { id: "cmp-2", type: "contextCompaction" }
    }, { selectedId: "other" });
    assert.equal(bgStore.transcriptEvents.get("t-2:cmp-2")?.item?.completed, true, "contextCompaction 写入 store.transcriptEvents 前必须已标记 completed=true");
    live.ingestBackgroundThreadEvent("s1", { method: "item/agentMessage/delta" }, {
      threadId: "codex-bg", turnId: "t-2", itemId: "orphan-delta", delta: "半截"
    }, { selectedId: "other" });
    assert.equal(bgStore.partialItems.has("t-2:orphan-delta"), true, "漏收 item/started 必须记录到 store.partialItems");
    live.ingestBackgroundThreadEvent("s1", { method: "error" }, {}, {
      selectedId: "other",
      nativeError: { threadId: "codex-bg", turnId: "t-2", terminal: true, turnError: { message: "boom" } }
    });
    assert.equal(bgStore.turns.get("t-2").status, "failed", "nativeError 兜底 threadId/turnId 必须生效");

    // 第三轮 P2-A：未入 turns 但已记录在 lastTurnOutcome 的终态轮收到迟到 turn/started，不得递增 knownTurnCount 或写幽灵 inProgress 空轮
    const ghostStore = live.putLiveThreadStore("s1", "ghost-guard", {
      thread: { id: "ghost-guard", status: { type: "idle" }, lastTurnOutcome: { turnId: "t-old-done", status: "completed" } },
      turns: [{ id: "t-current", status: "completed", items: [] }],
      active: false, knownTurnCount: 2, syncState: "live",
    });
    live.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "ghost-guard", turn: { id: "t-old-done", items: [] }
    }, { selectedId: "other" });
    assert.equal(ghostStore.turns.has("t-old-done"), false, "已由 lastTurnOutcome 终结的迟到 turn/started 不得写入幽灵 inProgress 轮");
    assert.equal(ghostStore.knownTurnCount, 2, "已忽略的迟到 turn/started 不得递增 knownTurnCount");

    // 第三轮 P1-B：Codex（messageEditHistory: true）后台 turn/completed 且 userMessage 缺 messageMetadata 时按需标 stale；AGY 保持 live
    const codexEditStore = live.putLiveThreadStore("s1", "codex-edit-meta", {
      thread: { id: "codex-edit-meta", status: { type: "active" }, capabilities: { messageEditHistory: true } },
      turns: [{ id: "t-c1", status: "inProgress", items: [{ id: "u-c1", type: "userMessage", status: "completed" }] }],
      active: true, knownTurnCount: 1, syncState: "live",
    });
    live.ingestBackgroundThreadEvent("s1", { method: "turn/completed" }, {
      threadId: "codex-edit-meta", turnId: "t-c1",
      turn: { id: "t-c1", status: "completed", items: [{ id: "a-c1", type: "agentMessage", status: "completed", text: "ok" }] }
    }, { selectedId: "other" });
    assert.equal(codexEditStore.syncState, "stale", "Codex 后台完成且缺 messageMetadata 时须按需标 stale 静默补齐编辑元数据");
  }

  // 3) P0-1：restoreTranscript 先恢复 Claude sessionPlan 再写 turnFieldVersions；mergeHistoryTurn 保护 liveTouched 定稿/流式条目与终态轮次
  {
    const h = sideCreationNavigationHarness(), { context } = h;
    let restoredPlan = "UNSET";
    const liveCtx = rawVm.createContext({
      appearance: { liveThreadCacheLimit: 4 },
      liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
      completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
    });
    const realLive = rawVm.runInContext(
      `(() => {\n${sourceSection("function isVersionedQueueSnapshot(", "function reconcileThreadReadSnapshot(")}\n${loaded.moduleText("features/conversation/live-store.js")}\nreturn { getLiveThreadStore, putLiveThreadStore, takeLiveThreadView, removeLiveThreadStore, liveThreadMatchesFingerprint, preserveUnchangedHistoryItems };\n})()`,
      liveCtx
    );
    const scope = context.privateInputScope(context.session);
    const claudeId = "claude-00000000-0000-4000-8000-000000000055";
    const entry = realLive.putLiveThreadStore(scope, claudeId, {
      thread: { id: claudeId, title: "Claude Plan", status: { type: "idle" } },
      turns: [{ id: "t-plan", status: "completed", items: [{ id: "m-1", type: "agentMessage", status: "completed", text: "最终答复" }] }],
      sessionPlan: [{ step: "步骤一", status: "completed" }],
      partialItems: ["t-plan:m-partial"],
      active: false, knownTurnCount: 1, syncState: "stale",
    });
    entry.touchedFields.add("$session:plan");
    entry.touchedTurns.add("t-plan");
    entry.touchedItems.add("t-plan:m-1");

    Object.assign(context, {
      getLiveThreadStore: realLive.getLiveThreadStore,
      takeLiveThreadView: realLive.takeLiveThreadView,
      removeLiveThreadStore: realLive.removeLiveThreadStore,
      preserveUnchangedHistoryItems: realLive.preserveUnchangedHistoryItems,
      setTurns: next => { context.turns = next; },
      setThread: next => { context.thread = next; },
      setSessionPlan: next => { restoredPlan = next; context.sessionPlan = next; },
      setHistoryCursor() {}, setHistoryInitialized: v => { context.historyInitialized = v; },
      setRecentHistoryPage() {}, setFollowMessages() {}, setTranscriptChecking: v => { context.transcriptChecking = v; },
      setHistoryScrollTop() {}, claudeThreadId: id => id.startsWith("claude-"),
      renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
      turnFieldVersions: new Map(), turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
      messageVersion: 5, setMessageVersion: v => { context.messageVersion = v; return v; },
      replaceTranscriptEvents() {}, renderMessages() {},
      normalizeDisplayedTurnItems: items => items,
      completedItem: item => !!item && (["completed", "failed", "interrupted"].includes(item.status) || item.remoteItemCompleted === true),
      mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
      mergeLiveText: (snap, liveText) => (liveText || "").length >= (snap || "").length ? liveText : snap,
      mergeRemoteImageProjection: (_p, _s, item) => item,
      enrichTurnTranscriptEvents: t => t,
      reconcileConfirmedInputOrder() {},
    });
    wiredVm.runInContext(
      loaded.section("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(")
      + "\n" + loaded.section("function restoreTranscriptViewport(")
      + "\n" + loaded.section("function mergeHistoryTurn(", "async function reloadThread("),
      context
    );

    context.restoreTranscript(claudeId);
    assert.deepEqual(Array.from(restoredPlan || []), [{ step: "步骤一", status: "completed" }], "Claude sessionPlan 必须在 touchedFields 登记前恢复，绝不能被清空");
    assert.equal(context.partialItems.has("t-plan:m-partial"), true, "liveStore.partialItems 必须同步恢复到前台 partialItems");
    // 紧接着发起静默校准 readVersion === messageVersion，滞后的服务端 inProgress 快照不得降级已定稿的 liveTouched 条目与轮次
    const merged = context.mergeHistoryTurn({
      id: "t-plan", status: "inProgress",
      items: [{ id: "m-1", type: "agentMessage", status: "inProgress", text: "半截" }]
    }, context.messageVersion, { cached: true });
    assert.equal(merged.status, "completed", "滞后 inProgress 快照不得降级已终态的 liveTouched 轮次");
    assert.equal(merged.items[0].status, "completed", "cached 校验下滞后 inProgress 快照不得回滚 liveTouched 已定稿条目");
    assert.equal(merged.items[0].text, "最终答复");
  }

  // 4) P1-3 + P1-4 + P1-7 + P2-1 + P2-2 + P2-4：错误退避允许离线回退+合并阅读位置；上翻不污染 addedTurns；失配中止旧翻页；undefined transcriptEvents 不清空；stale 不洗白；resetMessages 清 refreshTimer；conversationId/queued:false 对齐
  {
    const h = sideCreationNavigationHarness(), { context } = h;
    const liveCtx = rawVm.createContext({
      appearance: { liveThreadCacheLimit: 4 },
      liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
      completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
    });
    const realLive = rawVm.runInContext(
      `(() => {\n${sourceSection("function isVersionedQueueSnapshot(", "function reconcileThreadReadSnapshot(")}\n${loaded.moduleText("features/conversation/live-store.js")}\nreturn { getLiveThreadStore, putLiveThreadStore, takeLiveThreadView, markLiveThreadStale, removeLiveThreadStore, liveThreadMatchesFingerprint };\n})()`,
      liveCtx
    );
    const scope = context.privateInputScope(context.session);
    const cacheReads = [], replacedEventsCalls = [];
    let olderAborted = false, historyCalls = 0, nextResp = null;
    Object.assign(context, {
      EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
      stream: { readyState: 0 },
      streamRetry: 123,
      streamBackoff: 2000,
      connected: false,
      readScope: scope,
      threadEphemeralState: () => false,
      persistentThreadDisplayAllowed: () => true,
      optionalCachedRead: task => task,
      cachedReadingPosition: (_snap, view) => ({ followMessages: false, scrollTop: view.scrollTop, anchor: null }),
      notifiedQueue: null, notifiedQueueEdits: null, isMissingThreadError: () => false,
      historyPlaceholder: () => ({ tag: "div" }),
      historyLoadingOlder: false,
      historyController: null,
      loadHistory: async () => { historyCalls++; },
      api: async (path, payload) => path === "/api/read/thread"
        ? (typeof nextResp === "function" ? nextResp(payload.threadId) : { thread: { id: payload.threadId, title: payload.threadId } })
        : {},
      readCache: {
        get: async (_owner, kind, id) => {
          cacheReads.push([kind, id]);
          if (kind === "transcript") return { turns: [{ id: "t-off", status: "completed", items: [] }], transcriptEvents: [], historyCursor: null, followMessages: true, scrollTop: 0 };
          if (kind === "view") return { threadId: "backoff-offline", followMessages: false, scrollTop: 420, anchor: null };
          return null;
        },
        remove: async () => {},
      },
      transcriptCache: {
        _map: new Map(),
        put(_dev, id, snap) { this._map.set(id, snap); },
        get(_dev, id) { return this._map.get(id) || null; },
        takeView() { return null; },
        remove(_dev, id) { this._map.delete(id); },
      },
      getLiveThreadStore: realLive.getLiveThreadStore,
      putLiveThreadStore: realLive.putLiveThreadStore,
      takeLiveThreadView: realLive.takeLiveThreadView,
      removeLiveThreadStore: realLive.removeLiveThreadStore,
      liveThreadMatchesFingerprint: realLive.liveThreadMatchesFingerprint,
      setTurns: next => { context.turns = next; },
      setThread: next => { context.thread = next; },
      setSessionPlan() {}, setHistoryCursor() {}, setHistoryInitialized: v => { context.historyInitialized = v; },
      setRecentHistoryPage() {}, setFollowMessages: v => { context.followMessages = v; },
      setTranscriptChecking: v => { context.transcriptChecking = v; },
      setHistoryScrollTop() {}, claudeThreadId: id => id.startsWith("claude-"),
      renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
      turnFieldVersions: new Map(), turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
      setMessageVersion: v => { context.messageVersion = v; return v; },
      replaceTranscriptEvents: evs => { replacedEventsCalls.push(evs); },
      renderMessages() {},
    });
    wiredVm.runInContext(
      loaded.section("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(")
      + "\n" + loaded.section("function restoreTranscriptViewport("),
      context
    );

    // P1-3: 错误重连退避期（stream.readyState === CONNECTING 但 streamRetry != null）允许读取 IndexedDB 并合并 view:last 滚动位置
    await context.selectThread("backoff-offline");
    assert.equal(cacheReads.some(([k, id]) => k === "transcript" && id === "backoff-offline"), true, "错误退避期必须允许离线回退读取 transcript");
    assert.equal(cacheReads.some(([k, id]) => k === "view" && id === "last"), true, "离线回退必须同时读取 view:last 合并阅读位置");
    assert.equal(context.transcriptCache.get(context.session.device.id, "backoff-offline").scrollTop, 420);

    // P1-7 + P2-1: 上翻加载更早轮次不污染 addedTurns，且 thread.transcriptEvents === undefined 不覆盖清空已恢复事件
    context.connected = true; context.stream = { readyState: 1 }; context.streamRetry = null; context.streamBackoff = 1000;
    historyCalls = 0; replacedEventsCalls.length = 0;
    realLive.putLiveThreadStore(scope, "agy-scroll-test", {
      thread: { id: "agy-scroll-test", title: "AGY", status: { type: "idle" } },
      turns: [{ id: "t-2", status: "completed", items: [{ id: "m-2", type: "agentMessage", status: "completed", text: "hi" }] }],
      transcriptEvents: [{ turnId: "t-2", item: { id: "ev-1", type: "contextCompaction", completed: true } }],
      historyCursor: "1", knownTurnCount: 2, active: false, syncState: "live",
    });
    nextResp = id => {
      // 模拟用户在 /api/read/thread 返回前已上翻加载了更早一轮 t-1 到 turns 前端
      context.turns = new Map([["t-1", { id: "t-1", status: "completed", items: [] }], ...context.turns.entries()]);
      return {
        thread: {
          id, title: "AGY", status: { type: "idle" },
          historyFingerprint: {
            turnCount: 2, latestTurnId: "t-2", latestTurnStatus: "completed",
            latestItemCount: 1, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
            latestItemId: "m-2", latestItemStatus: "completed", latestItemContentLen: 2
          }
        }
      };
    };
    await context.selectThread("agy-scroll-test");
    assert.equal(historyCalls, 0, "上翻插入前置旧轮次不得被误计入 addedTurns 引发指纹假失配");
    assert.equal(replacedEventsCalls.length, 1, "thread.transcriptEvents 为 undefined 时仅 restoreTranscript 调用一次，不得再调用 replaceTranscriptEvents(undefined) 清空");

    // P1-7: 指纹失配且 historyLoadingOlder 在途时必须先 abort 旧翻页控制器
    historyCalls = 0; olderAborted = false;
    context.selectedId = "other";
    nextResp = id => {
      context.historyLoadingOlder = true;
      context.historyController = { abort() { olderAborted = true; } };
      return {
        thread: {
          id, title: "AGY", status: { type: "idle" },
          historyFingerprint: {
            turnCount: 3, latestTurnId: "t-3", latestTurnStatus: "completed",
            latestItemCount: 1, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
            latestItemId: "m-3", latestItemStatus: "completed", latestItemContentLen: 2
          }
        }
      };
    };
    await context.selectThread("agy-scroll-test");
    assert.equal(olderAborted, true, "指纹失配时必须先中止在途 historyLoadingOlder 请求");
    assert.equal(historyCalls, 1);

    // P1-4 + P2-2: 运行时实测 transcript.js 的 resetMessages 清理 refreshTimer，且 rememberTranscript 不洗白 stale，仅 markFresh 恢复 live
    let clearedTimerToken = null;
    const trCtx = rawVm.createContext({
      clearTimeout: t => { clearedTimerToken = t; },
      cancelAnimationFrame() {},
      connected: true,
      selectedId: "t-stale-check",
      session: { device: { id: "dev-1" }, scope: "s-tr" },
      sidebar: null,
      thread: { id: "t-stale-check", title: "T", status: { type: "idle" } },
      turns: new Map([["t1", { id: "t1", status: "completed", items: [] }]]),
      transcriptCache: { put: () => null },
      selectedEffort: "", selectedModel: "",
      clearPendingFeedbackTimer() {}, composerScroll: { expand() {} }, stopActivityTimer() {},
      finishQueueDrag() {}, messageImageRefreshes: new Map(),
      historyController: null, setHistoryController() {}, historyRequest: null, setHistoryRequest() {},
      selectionController: null, setSelectionController() {}, threadRequest: null, setThreadRequest() {},
      setHistoryLoading() {}, setHistoryLoadingVersion() {}, setHistoryLoadingTurnId() {}, setHistoryLoadingOlder() {}, setHistoryError() {},
      setThreadReadFailed() {}, setLatestHistoryReadFailed() {}, historyLoadFrame: null, setHistoryLoadFrame() {}, setHistoryAutoFailed() {},
      setHistoryScrollTop() {}, setHistoryLoadVisibleItems() {}, messageFrame: null, setMessageFrame() {},
      renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
      itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(), partialItems: new Set(),
      sessionPlan: null, setSessionPlan() {}, setFollowMessages() {}, setTranscriptChecking() {},
      recentHistoryPage: null, setRecentHistoryPage() {}, setNotifiedStatus() {},
      setNotifiedQueue() {}, setNotifiedQueueEdits() {}, setQueueSnapshotVersion() {}, retiredQueueEpochs: new Set(),
      queueVersion: 0, setQueueVersion() {},
      historyInitialized: true, historyCursor: null, transcriptChecking: false, latestHistoryReadFailed: false,
      currentClaudeHistoryOrder: () => null,
      getLiveThreadStore: realLive.getLiveThreadStore,
      putLiveThreadStore: realLive.putLiveThreadStore,
      setRelatedReturnTranscript() {}, transcriptEvents: new Map(),
      withSentMessageDisplays: () => [...trCtx.turns.values()],
      isActiveThread: () => false, normalizeRelatedView: () => null, privateInputScope: s => s.scope,
      refreshTimer: 98765,
      setRefreshTimer: v => { trCtx.refreshTimer = v; },
      relatedSessionView: null, cacheDisplayData() {}, readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
      rememberReadingPosition() {}, threadEphemeralState: () => false, rememberThreadDisplay() {},
      threadDeleted: () => false,
    });
    const trApi = wiredVm.runInContext(
      `(() => {\n${loaded.moduleText("features/conversation/transcript.js")}\nreturn { resetMessages, rememberTranscript };\n})()`,
      trCtx
    );
    trApi.resetMessages();
    assert.equal(clearedTimerToken, 98765, "resetMessages 必须清理遗留 refreshTimer");
    assert.equal(trCtx.refreshTimer, null);

    // 标脏后不带 markFresh 调用 rememberTranscript 必须保留 stale，不得洗白为 live
    realLive.putLiveThreadStore("s-tr", "t-stale-check", {
      thread: trCtx.thread, turns: [...trCtx.turns.values()], syncState: "stale", hydrated: true
    });
    trApi.rememberTranscript({ retainView: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "离开会话未经过 markFresh 认证时绝不能洗白 stale");
    // 明确 markFresh: true 且无其他挂起条件时恢复为 live
    trApi.rememberTranscript({ markFresh: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live", "最新页历史加载完成传 markFresh: true 后应恢复 live");
    // 第三轮 P1-A：健康 live 会话上翻旧页（markFresh: false, finishingHistoryRead: true）收尾时 historyRequest 仍未清零，绝不得误标 stale
    trCtx.historyRequest = { latestPending: false };
    trApi.rememberTranscript({ markFresh: false, finishingHistoryRead: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live", "上翻旧页正常收尾不得把健康 live 会话误毒化为 stale");
    // 若原先已是 stale，仅上翻旧页收尾仍须保持 stale
    realLive.markLiveThreadStale("s-tr", "t-stale-check");
    trApi.rememberTranscript({ markFresh: false, finishingHistoryRead: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "已有 stale 态在上翻旧页收尾后仍须保留 stale");
    trCtx.historyRequest = null;
    trApi.rememberTranscript({ markFresh: true, finishingHistoryRead: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live");
    // 断线或有在途 threadRequest 时离开必须标 stale
    trCtx.threadRequest = { controller: { abort() {} } };
    trApi.rememberTranscript({ retainView: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "在途 threadRequest 期间离开必须标 stale");
    trCtx.threadRequest = null;
    trApi.rememberTranscript({ markFresh: true });
    trCtx.connected = false;
    trApi.rememberTranscript({ retainView: true });
    assert.equal(realLive.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "断线期间离开必须标 stale");

    // P2-4: confirmSendDisplay 兼容 conversationId 与 { ok: true, queued: false, queuedMessages: [] }
    const sentCtx = rawVm.createContext({
      selectedId: "t-conv", session: { device: { id: "d1" }, scope: "s1" }, turns: new Map(),
      privateInputScope: s => s.scope, renderMessages() {}, renderQueueArea() {},
      stagedImageUrl: img => img.url, queueMessageIdentity: m => m.id, queueMessageText: m => m.text || "",
    });
    const sentApi = wiredVm.runInContext(
      `(() => {\n${loaded.moduleText("features/queue/sent-display.js")}\nreturn { confirmSendDisplay };\n})()`,
      sentCtx
    );
    assert.equal(
      sentApi.confirmSendDisplay(
        { threadId: "t-conv", clientUserMessageId: "c-1", prompt: "hello" },
        { ok: true, conversationId: "t-conv", queued: false, queuedMessages: [] }
      ),
      true,
      "confirmSendDisplay 必须兼容 conversationId 与 queued:false 的直发回执"
    );
    assert.equal(
      sentApi.confirmSendDisplay(
        { threadId: "t-conv", clientUserMessageId: "c-2", prompt: "mismatch" },
        { ok: true, conversationId: "t-other", queued: false, queuedMessages: [] }
      ),
      false,
      "conversationId 不匹配时必须拒绝确认"
    );
  }
});
