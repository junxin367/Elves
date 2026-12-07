import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import nodeVm from "node:vm";

import { createSidebarPreferenceStore } from "../assets/harness/recovery-store.js";
import { loadHarnessAppSource } from "./harness-source.mjs";

const { section: sourceSection, moduleText, wireVm } = await loadHarnessAppSource();
const vm = wireVm(nodeVm);

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
    clear: () => data.clear(),
  };
}

function makeMiniDom() {
  class Node {
    constructor(tag, className = "", text = "") {
      Object.assign(this, {
        tag,
        className,
        ownText: text ?? "",
        children: [],
        attributes: new Map(),
        dataset: {},
        style: {},
        disabled: false,
        hidden: false,
        isConnected: true,
        nodeType: 1,
        listeners: new Map(),
        scrollTop: 0,
        tabIndex: 0,
        onclick: null,
        onkeydown: null,
        onfocus: null,
        onpointerenter: null,
        onpointerleave: null,
        onpointerdown: null,
        onmousedown: null,
      });
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => {
          this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" ");
        },
        remove: (...names) => {
          const drop = new Set(names);
          this.className = this.className.split(/\s+/).filter(n => n && !drop.has(n)).join(" ");
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : !!force;
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
      };
    }
    get textContent() { return this.ownText + this.children.map(c => c.textContent).join(""); }
    set textContent(value) { this.ownText = value ?? ""; this.children = []; }
    append(...children) {
      for (const child of children) {
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        this.children.push(child);
      }
    }
    insertBefore(node, ref) {
      if (node.parentElement) node.parentElement.removeChild(node);
      node.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) { this.children.splice(idx, 1); node.parentElement = null; }
      return node;
    }
    remove() { this.parentElement?.removeChild(this); }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.ownText = "";
      this.append(...children);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return this === node || this.children.some(c => c.contains(node)); }
    matches(selector) {
      const selectors = selector.split(",").map(s => s.trim()).filter(Boolean);
      return selectors.some(part => {
        if (part === "*") return true;
        const negated = part.match(/^([a-z0-9_-]*):not\(:disabled\)$/i);
        if (negated) {
          return (!negated[1] || this.tag === negated[1]) && !this.disabled;
        }
        const attrMatch = part.match(/^([a-z0-9_-]*)\[([a-z-]+)="([^"]+)"\](?::not\(:disabled\))?$/i);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          const notDisabled = part.includes(":not(:disabled)");
          return (!tag || this.tag === tag) && this.getAttribute(attr) === val && (!notDisabled || !this.disabled);
        }
        if (part.startsWith(".")) return part.slice(1).split(".").every(n => this.classList.contains(n));
        if (part.startsWith("#")) return this.id === part.slice(1);
        return this.tag === part;
      });
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      const result = [];
      for (const child of this.children) {
        if (child.matches(selector)) result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    click() { if (!this.disabled) this.onclick?.({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(type, event = {}) {
      const payload = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of this.listeners.get(type) || []) fn(payload);
    }
    focus() { document.activeElement = this; this.onfocus?.(); }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 240, top: 80, right: 268, bottom: 108, width: 28, height: 28 }; }
  }
  const element = (tag, className, text) => new Node(tag, className, text);
  const button = (text, label, action, className) => {
    const node = element("button", className, text);
    node.title = label;
    node.setAttribute("aria-label", label);
    node.onclick = action;
    return node;
  };
  const icon = name => { const node = element("span", "ui-icon"); node.dataset.icon = name; return node; };
  const document = {
    body: element("body"),
    activeElement: null,
    getElementById(id) {
      return [this.body, ...this.body.querySelectorAll("*")].find(n => n.id === id) || null;
    },
  };
  document.activeElement = document.body;
  return { Node, element, button, icon, document };
}

function createPopupHarness() {
  const { element, button, icon, document } = makeMiniDom();
  const trigger = button("", "优先事项更多功能", () => {}, "icon-button priority-options-button");
  trigger.id = "recent-priority-options";
  trigger.popupWidth = 176;
  trigger.popupAutoWidth = true;
  trigger.popupClassName = "priority-options-popup";
  document.body.append(trigger);
  const context = vm.createContext({
    document,
    window: { innerWidth: 1280, innerHeight: 800, visualViewport: null },
    element,
    button,
    icon,
    setTimeout,
    clearTimeout,
    menuHorizontalLeft: (box, w, vp, pad) => Math.max(vp.left + pad, Math.min(box.left, vp.left + vp.width - w - pad)),
  });
  vm.runInContext([
    moduleText("ui/menu-parts.js"),
    moduleText("ui/popup.js"),
    sourceSection("function recentPriorityMenuOptions(", "function renderSidebar("),
    "function readActivePopup() { return activePopup; }",
  ].join("\n"), context);
  return { context, trigger, document };
}

function createPrioritySidebarHarness({
  prioritySort = "default",
  showPinned = false,
  readOnly = false,
  connected = true,
  sharedReady = true,
  localStorage = memoryStorage(),
  localStorageGetter = null,
  threads = null,
  sidebar = null,
  recentPriorityIds = null,
  recentPriorityClearableIds = [],
} = {}) {
  const { element, button, icon, document } = makeMiniDom();
  const root = element("div", "sidebar-content");
  root.id = "sidebar-content";
  const controls = new Map([
    ["#sidebar-content", root],
    ["#sidebar-view-toggle", element("button")],
    ["#project-select", element("select")],
  ]);
  document.body.append(root);
  const now = Date.now();
  const defaultThreads = threads || [
    { id: "t1", title: "已读空闲会话1", backend: "codex", instanceId: "codex:local", cwd: "/work/a",
      createdAt: now - 60_000, updatedAt: now - 6_000, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false } },
    { id: "t2", title: "未读会话2", backend: "claude", instanceId: "claude:local", cwd: "/work/a",
      createdAt: now - 50_000, updatedAt: now - 5_000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t3", title: "未读会话3", backend: "codex", instanceId: "codex:local", cwd: "/work/b",
      createdAt: now - 40_000, updatedAt: now - 4_000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t4", title: "未读会话4", backend: "antigravity", instanceId: "antigravity:local", cwd: "/work/a",
      createdAt: now - 30_000, updatedAt: now - 3_000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t5", title: "已读空闲会话5", backend: "claude", instanceId: "claude:local", cwd: "/work/c",
      createdAt: now - 20_000, updatedAt: now - 2_000, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false } },
    { id: "t6", title: "等待审批会话6", backend: "codex", instanceId: "codex:local", cwd: "/work/a",
      createdAt: now - 10_000, updatedAt: now - 1_000, hasUnreadTurn: false,
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      priority: { attentionState: "waiting", active: true } },
  ];
  const savedPatches = [];
  const selectedCalls = [];
  const notices = [];
  const scopeFor = sess => (sess?.device ? JSON.stringify([sess.device.id, sess.device.createdAtMs]) : null);
  const initialSession = { device: { id: "device-a", createdAtMs: 1 }, readOnly };
  const sharedSettingsState = {
    scope: scopeFor(initialSession),
    ready: sharedReady,
    settings: {
      sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned, prioritySort },
    },
  };
  const windowListeners = new Map();
  const context = vm.createContext({
    document,
    localStorage,
    element,
    button,
    icon,
    Date,
    Set,
    Map,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    Promise,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      visualViewport: null,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
    },
    selectedId: "t1",
    thread: { id: "t1", requests: [] },
    session: initialSession,
    connected,
    sidebar: sidebar || {
      recent: defaultThreads,
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: recentPriorityIds ?? defaultThreads.map(t => t.id),
      recentPriorityClearableIds,
      preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
    },
    sharedSettingsState,
    sidebarFilters: { mode: null, chats: null, projects: null, pinned: null, showPinned, prioritySort },
    sidebarPreferenceScope: scopeFor(initialSession),
    privateInputScope: scopeFor,
    $: selector => controls.get(selector),
    saveSharedSettings: async patch => {
      if (context.session.readOnly || !context.connected) {
        throw new Error("只读或离线不可修改共享设置");
      }
      savedPatches.push(structuredClone(patch));
      Object.assign(context.sharedSettingsState.settings.sidebar, patch.sidebar || {});
      context.sidebarPreferenceScope = null;
      context.restoreSidebarPreferences();
      context.renderSidebar();
    },
    renderSessionFilter() {},
    syncSideThreadUnread() {},
    syncClientUnreadBadge() {},
    filterDeletedSidebar() {},
    filterSideThreadSidebar() {},
    setSelectOptions() {},
    changeCreationProject() {},
    newChatProjectOptions: () => [],
    appearance: { projectThreadLimit: 5 },
    search: "",
    enabled: null,
    sessionTypeVisible: item => !context.enabled || context.enabled.has(item.instanceId),
    projectTypeVisible: () => true,
    collapsed: new Set(),
    collapsedSidebarSections: new Set(),
    projectVisibleThreadCounts: new Map(),
    recentLimit: 40,
    threadDeletions: new Map(),
    threadDeletionKey: id => JSON.stringify(["device-a", id]),
    threadDeletionChecks: new Set(),
    threadDeletionConflict: () => false,
    independentThreadWindowAvailable: () => false,
    threadOpenInMenu: () => [],
    threadMenuOptions: () => [],
    bindSidebarRowMenu() {},
    rowMenu: (id, label, options) => Object.assign(element("button", "row-menu-button"), { id, menuOptions: options }),
    priorityClearRequest: null,
    enabledInstanceIds: () => ["codex:local", "claude:local", "antigravity:local"],
    loadSidebar: async () => {},
    activePopup: null,
    fitPopup() {},
    renderPopup() {},
    closePopup: () => { context.activePopup = null; },
    togglePopup: trigger => { context.activePopup = { trigger, node: { id: "active-popup" } }; },
    openPopup: trigger => { context.activePopup = { trigger, node: { id: "active-popup" } }; },
    claudeThreadId: id => id.startsWith("claude-"),
    antigravityThreadId: id => id.startsWith("agy-"),
    threadReadOnly: () => false,
    threadOwnedElsewhere: () => false,
    sidebarBusy: false,
    selectThread: async id => { selectedCalls.push(id); context.selectedId = id; context.thread = { id, requests: [] }; },
    notice: (msg, err) => notices.push({ msg, err }),
    markVisibleThreadRead() {},
    normalizeBackgroundTasks: (items, summary) => Array.isArray(items) ? items : (summary ? [{ id: "bg" }] : []),
    backgroundTaskCount: list => list.length,
    formatScheduledTime: () => "今天 15:00",
  });
  if (typeof localStorageGetter === "function") {
    Object.defineProperty(context, "localStorage", { get: localStorageGetter, configurable: true });
  }
  vm.runInContext([
    sourceSection("function restoreSidebarPreferences()", "async function changeSidebar(payload)"),
    sourceSection("function sidebarThreadActive(", "function clientUnreadThreadCount("),
    sourceSection("function sidebarTimestamp(", "function markSidebarThreadReadLocally("),
    sourceSection("function sidebarAttentionState("),
    sourceSection("function captureSidebarPopup(", "function renderSidebar("),
    sourceSection("function renderSidebar("),
  ].join("\n"), context);
  const priorityIdsRendered = () => {
    const body = document.getElementById("sidebar-section-list%3Apriority");
    return body ? body.querySelectorAll(".thread-row").map(n => n.dataset.threadId) : [];
  };
  const threadById = id => context.sidebar.recent.find(t => t.id === id);
  const emitWindowEvent = (type, event) => {
    for (const fn of windowListeners.get(type) || []) fn(event);
  };
  context.renderSidebar();
  return { context, root, document, localStorage, savedPatches, selectedCalls, notices, priorityIdsRendered, threadById, emitWindowEvent };
}

test("方案 B 优先事项更多功能菜单结构：分组显示(置顶) + 分隔线 + 排序规则(加入顺序/状态优先互斥单选)", async () => {
  const h = createPopupHarness();
  let showPinned = false;
  let sortMode = "default";
  const sortChanges = [];
  const sync = () => {
    h.trigger.menuOptions = h.context.recentPriorityMenuOptions(
      showPinned,
      () => { showPinned = !showPinned; sync(); h.context.renderPopup(); },
      sortMode,
      next => { sortChanges.push(next); sortMode = next; sync(); h.context.renderPopup(); }
    );
  };
  sync();
  h.context.openPopup(h.trigger);
  const popup = h.context.readActivePopup();

  // 验证分组标签与分隔线顺序（方案 B 紧凑单行，无下方说明文字）
  const children = popup.list.children;
  assert.deepEqual(
    children.map(n => [n.className, n.textContent]),
    [
      ["menu-group-label popup-group-label", "分组显示"],
      ["menu-item popup-option", "置顶"],
      ["menu-separator popup-separator", ""],
      ["menu-group-label popup-group-label", "排序规则"],
      ["menu-item popup-option", "加入顺序✓"],
      ["menu-item popup-option", "状态优先"],
    ]
  );
  assert.equal(popup.list.querySelectorAll(".menu-description").length, 0, "方案 B 为紧凑单行，不得包含副标题说明");

  const buttons = popup.list.querySelectorAll("button");
  assert.deepEqual(buttons.map(b => b.dataset.value), ["pinned", "prioritySort:default", "prioritySort:status"]);
  assert.deepEqual(buttons.map(b => b.getAttribute("role")), ["menuitemcheckbox", "menuitemradio", "menuitemradio"]);
  assert.deepEqual(buttons.map(b => b.getAttribute("aria-checked")), ["false", "true", "false"]);

  // 互斥验证：重复点击当前已选的「加入顺序」不触发回调
  buttons[1].click();
  assert.deepEqual(sortChanges, []);
  assert.equal(h.context.readActivePopup(), popup, "点击菜单项后菜单保持展开");

  // 切换到「状态优先」：旧项取消勾选、新项勾选
  buttons[2].click();
  assert.deepEqual(sortChanges, ["status"]);
  const afterStatus = popup.list.querySelectorAll("button");
  assert.deepEqual(afterStatus.map(b => b.getAttribute("aria-checked")), ["false", "false", "true"]);
  assert.equal(afterStatus[1].querySelector(".choice-check").textContent, "");
  assert.equal(afterStatus[2].querySelector(".choice-check").textContent, "✓");

  // 独立开关「置顶」与排序规则互不干扰，且统一使用公共菜单勾号 ✓
  afterStatus[0].click();
  const afterPin = popup.list.querySelectorAll("button");
  assert.deepEqual(afterPin.map(b => b.getAttribute("aria-checked")), ["true", "false", "true"]);
  assert.equal(afterPin[0].querySelector(".choice-check").textContent, "✓");

  // 确认图标均已在 ui/icons.js 注册，且 style.css 配置了分组标签与 priority-options-popup
  const iconsSource = await readFile(new URL("../assets/harness/ui/icons.js", import.meta.url), "utf8");
  assert.match(iconsSource, /sortOrder:\s*'/);
  assert.match(iconsSource, /sortStatus:\s*'/);
  const cssSource = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
  assert.match(cssSource, /\.menu-group-label\{/);
  assert.match(cssSource, /\.priority-options-popup \.popup-option>\.ui-icon\{color:var\(--muted\)\}/);
});

test("需求原例与核心防挤压规则：第 3 项未读变执行中不挤压前置未读，前置消除后才前移补位", async () => {
  const h = createPrioritySidebarHarness({ prioritySort: "default" });
  // 默认「加入顺序」保持原始 recentPriorityIds 顺序
  assert.deepEqual(h.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);

  // 切换至「状态优先」：待处理层 [t2(未读), t3(未读), t4(未读), t6(审批)] 在前，已消除层 [t1(空闲), t5(空闲)] 在后
  const opts = h.document.getElementById("recent-priority-options");
  assert.equal(opts.popupWidth, 176);
  assert.equal(opts.popupAutoWidth, true);
  assert.equal(opts.popupClassName, "priority-options-popup");
  await opts.menuOptions.find(o => o.value === "prioritySort:status").action();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  assert.deepEqual(h.selectedCalls, [], "切换排序规则不得切换当前会话");

  // 场景 A（需求原例）：分组第 3 个会话 t4 原为未读，变为执行中 -> 必须继续排在未读的 t2、t3 之后，绝不挤压！
  const t4 = h.threadById("t4");
  t4.hasUnreadTurn = false;
  t4.status = { type: "active" };
  t4.priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"],
    "第 3 项未读变为执行中不得挤压前置未读会话");

  // 再次在待处理层内互转：t4 执行中 -> 等待审批 / 执行异常 -> 仍保持第 3 位
  t4.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  t4.priority = { attentionState: "waiting", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  t4.status = { type: "failed" };
  t4.lastTurnOutcome = { status: "failed", kind: "failed" };
  t4.priority = { attentionState: "error", active: false };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // 场景 B：第 1 个未读会话 t2 阅读后状态消除（变已读空闲）-> 沉入已消除层顶部，后方 t3、t4、t6 顺次前移
  const t2 = h.threadById("t2");
  t2.hasUnreadTurn = false;
  t2.priority = { attentionState: "idle", active: false };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 场景 C：已消除层的 t5 重新变为执行中 -> 升入待处理层末尾（t6 之后、t2 之前），不挤压未消除的 t3、t4、t6
  const t5 = h.threadById("t5");
  t5.status = { type: "active" };
  t5.priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  // 场景 D：新会话 t7（执行中）由服务端 promote 插入 recentPriorityIds 头部 -> 状态优先下排入待处理层末尾，不顶走 t3~t5
  const t7 = {
    id: "t7", title: "新入组执行会话", backend: "codex", instanceId: "codex:local", cwd: "/work/a",
    createdAt: Date.now(), updatedAt: Date.now(), hasUnreadTurn: false,
    status: { type: "active" }, priority: { attentionState: "active", active: true },
  };
  h.context.sidebar.recent.unshift(t7);
  h.context.sidebar.recentPriorityIds = ["t7", ...h.context.sidebar.recentPriorityIds];
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t7", "t2", "t1"]);

  // 切回「加入顺序」：无损恢复服务端 recentPriorityIds 顺序（新入组 t7 位于第 1 位）
  await h.document.getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:default").action();
  assert.deepEqual(h.priorityIdsRendered(), ["t7", "t1", "t2", "t3", "t4", "t5", "t6"]);
});

test("九态分层边界：后台任务/待定时发送属已消除层，外部占用穿透底层状态，当前会话实时请求即时触发待处理层", () => {
  const now = Date.now();
  const threads = [
    { id: "bg", title: "仅后台任务", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false }, backgroundTaskItems: [{ id: "task-1" }] },
    { id: "sched", title: "仅待定时发送", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false },
      scheduledMessageSummary: { count: 1, nextSendAtMs: now + 60_000 } },
    { id: "occ-idle", title: "占用但底层空闲已读", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, externalWriter: true, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false } },
    { id: "occ-unread", title: "占用且底层未读", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, externalWriter: true, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "side-err", title: "侧边异常会话", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false }, sideThreadAttention: { error: true } },
    { id: "current", title: "当前选中会话", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now, updatedAt: now, hasUnreadTurn: false, status: { type: "idle" },
      priority: { attentionState: "idle", active: false } },
  ];
  const h = createPrioritySidebarHarness({ prioritySort: "status", threads });
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "bg", "sched", "occ-idle", "current"]);

  // 当前选中会话收到实时审批请求 -> 升入待处理层末尾（排在 occ-unread、side-err 之后），不挤压它们
  h.context.selectedId = "current";
  h.context.thread = { id: "current", requests: [{ method: "item/commandExecution/requestApproval" }] };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "current", "bg", "sched", "occ-idle"]);

  // 审批处理完成 -> 沉入已消除层顶部；再激活 bg 时 bg 须排在 current 之前，证明 current 已真正下沉到已消除层
  h.context.thread = { id: "current", requests: [] };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "current", "bg", "sched", "occ-idle"]);
  const bg = h.threadById("bg");
  bg.hasUnreadTurn = true;
  bg.priority = { attentionState: "unread", active: false };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["occ-unread", "side-err", "bg", "current", "sched", "occ-idle"],
    "current 消除请求后须位于已消除层，新激活的 bg 应排在 current 之前且不挤压前置待处理项");
});

test("搜索与实例筛选只过滤视图不破坏完整防挤压序，且刷新冷启动保留已持久化的状态优先序", () => {
  const storage = memoryStorage();
  const h1 = createPrioritySidebarHarness({ prioritySort: "status", localStorage: storage });
  assert.deepEqual(h1.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);

  // t2 消除，t5 重新激活 -> [t3, t4, t6, t5, t2, t1]
  h1.threadById("t2").hasUnreadTurn = false;
  h1.threadById("t2").priority = { attentionState: "idle", active: false };
  h1.threadById("t5").status = { type: "active" };
  h1.threadById("t5").priority = { attentionState: "active", active: true };
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  // 搜索仅命中 t3 和 t1，随后清空搜索 -> 完整顺序丝毫不乱
  h1.context.search = "会话3";
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t3"]);
  h1.context.search = "";
  h1.context.renderSidebar();
  assert.deepEqual(h1.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  // 模拟页面刷新冷启动：第 1 帧共享设置尚未就绪（默认回落 default），不得擦除 localStorage 中的状态优先序！
  const clonedThreads = structuredClone(h1.context.sidebar.recent);
  const h2 = createPrioritySidebarHarness({
    prioritySort: "default",
    sharedReady: false,
    localStorage: storage,
    threads: clonedThreads,
  });
  assert.deepEqual(h2.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);

  // 第 2 帧共享设置就绪且为 status -> 精准恢复刷新前的防挤压顺序 [t3, t4, t6, t5, t2, t1]（t5 不会跳到 t6 前面）
  h2.context.sharedSettingsState.ready = true;
  h2.context.sharedSettingsState.settings.sidebar.prioritySort = "status";
  h2.context.sidebarPreferenceScope = null;
  h2.context.restoreSidebarPreferences();
  h2.context.renderSidebar();
  assert.deepEqual(h2.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);
});

test("只读与离线禁用排序菜单项并拒绝改写，recovery-store 正确规范化 prioritySort", async () => {
  // 1) recovery-store 规范化校验
  const disk = memoryStorage();
  const store = createSidebarPreferenceStore({ storage: disk });
  store.write("dev-1", { prioritySort: "status", showPinned: true });
  assert.deepEqual(store.read("dev-1"), { showPinned: true, prioritySort: "status" });
  store.write("dev-1", { prioritySort: "invalid-value" });
  assert.equal(store.read("dev-1").prioritySort, "status", "非法值不得覆盖已保存的有效排序偏好");

  // 2) 只读态菜单项置灰并带明确说明
  const ro = createPrioritySidebarHarness({ prioritySort: "default", readOnly: true });
  const roOpts = ro.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(roOpts.every(o => o.disabled === true), true);
  assert.match(roOpts[2].accessibleLabel, /只读模式下不可修改/);
  await ro.context.setRecentPrioritySort("status");
  assert.equal(ro.savedPatches.length, 0);
  assert.equal(ro.context.sidebarFilters.prioritySort, "default");

  // 3) 离线态菜单项置灰并带明确说明
  const off = createPrioritySidebarHarness({ prioritySort: "default", connected: false });
  const offOpts = off.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(offOpts.every(o => o.disabled === true), true);
  assert.match(offOpts[2].accessibleLabel, /当前离线，暂不可修改/);
  await off.context.setRecentPrioritySort("status");
  assert.equal(off.savedPatches.length, 0);

  // 4) 共享设置尚未就绪或旧服务不支持时禁用菜单项并说明原因
  const unready = createPrioritySidebarHarness({ prioritySort: "default", sharedReady: false });
  unready.context.sharedSettingsState.error = "当前服务不支持共享设置，请更新服务后修改。";
  unready.context.renderSidebar();
  const unreadyOpts = unready.document.getElementById("recent-priority-options").menuOptions;
  assert.equal(unreadyOpts.every(o => o.disabled === true), true);
  assert.match(unreadyOpts[2].accessibleLabel, /当前服务不支持共享设置/);
});

test("第 1 轮审查回归（P0）：冷启动 sidebarSnapshot 剥离状态后首读前到达实时事件/请求不得覆写 localStorage 或挤压前置未消除会话", () => {
  const storage = memoryStorage();
  const now = Date.now();
  const fullThreads = [
    { id: "t1", title: "未读1", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 3000, updatedAt: now - 3000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t2", title: "未读2", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 2000, updatedAt: now - 2000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t3", title: "未读3", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 1000, updatedAt: now - 1000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
  ];
  // 刷新前已处于状态优先并落盘 ["t1","t2","t3"] 且均为 pending
  const before = createPrioritySidebarHarness({ prioritySort: "status", localStorage: storage, threads: structuredClone(fullThreads) });
  assert.deepEqual(before.priorityIdsRendered(), ["t1", "t2", "t3"]);
  const persistedBefore = [...storage.data.values()][0];
  assert.ok(persistedBefore);

  // 通过真实 sidebarSnapshot 生成冷启动剥离缓存（statusAuthoritative: false, statusUnverified: true）
  const snapCtx = vm.createContext({});
  vm.runInContext(sourceSection("function sidebarSnapshot(", "function clearReadViews("), snapCtx);
  const coldSnapshot = snapCtx.sidebarSnapshot({
    nativeBridge: "harness",
    recent: structuredClone(fullThreads),
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  });
  assert.equal(coldSnapshot.statusAuthoritative, false);
  assert.equal(coldSnapshot.recent[0].statusUnverified, true);

  // 冷启动：sharedSettings 已就绪为 status，先渲染 coldSnapshot，随后在 loadSidebar 返回前 t3 收到 SSE 执行中
  const cold = createPrioritySidebarHarness({
    prioritySort: "status",
    sharedReady: true,
    localStorage: storage,
    sidebar: structuredClone(coldSnapshot),
  });
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  assert.equal([...storage.data.values()][0], persistedBefore, "冷启动剥离缓存不得覆写 localStorage");

  const coldT3 = cold.threadById("t3");
  coldT3.status = { type: "active" };
  coldT3.priority = { attentionState: "active", active: true };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"], "首读前单条 SSE 不得把 t3 顶到未读 t1/t2 之前");
  assert.equal([...storage.data.values()][0], persistedBefore, "statusAuthoritative=false 期间不得改写 localStorage");

  // 首读返回部分快照（complete=false），mergeIncompleteSidebar 仅刷新了 t3，t1/t2 仍带 statusUnverified
  vm.runInContext(sourceSection("function mergeIncompleteSidebar(", "function forEachSidebarThread("), cold.context);
  const partialFresh = {
    nativeBridge: "harness",
    complete: false,
    pinnedThreadsComplete: false,
    recent: [{ ...structuredClone(fullThreads[2]), hasUnreadTurn: false, status: { type: "active" },
      priority: { attentionState: "active", active: true } }],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  };
  cold.context.sidebar = cold.context.mergeIncompleteSidebar(cold.context.sidebar, partialFresh);
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"],
    "mergeIncompleteSidebar 保留的未核验旧条目不得被判为已消除从而让 t3 插队");

  // 完整首读到达（t1 未读、t2 未读、t3 执行中）-> 依然严格保持 ["t1", "t2", "t3"]
  cold.context.sidebar = {
    ...partialFresh,
    complete: true,
    recent: [
      structuredClone(fullThreads[0]),
      structuredClone(fullThreads[1]),
      { ...structuredClone(fullThreads[2]), hasUnreadTurn: false, status: { type: "active" },
        priority: { attentionState: "active", active: true } },
    ],
  };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
});

test("第 1 轮审查回归（P1）：共享设置瞬时失联不擦除持久化顺序、多标签页 storage 同步、以及在途快速连点/反向切换不丢序", async () => {
  // 1) 共享设置瞬时 ready=false（非权威回落 default）不得清空 localStorage 中已有防挤压顺序
  const storage = memoryStorage();
  const h = createPrioritySidebarHarness({ prioritySort: "status", localStorage: storage });
  h.threadById("t2").hasUnreadTurn = false;
  h.threadById("t2").priority = { attentionState: "idle", active: false };
  h.threadById("t5").status = { type: "active" };
  h.threadById("t5").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  h.context.sharedSettingsState.ready = false;
  h.context.sidebarPreferenceScope = null;
  h.context.restoreSidebarPreferences();
  h.context.renderSidebar();
  assert.equal(storage.data.size, 1, "共享设置瞬时未就绪不得擦除 localStorage 持久化排序");

  // 恢复 ready=true 后精准回到原防挤压序
  h.context.sharedSettingsState.ready = true;
  h.context.sidebarPreferenceScope = null;
  h.context.restoreSidebarPreferences();
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  // 2) 多标签页同步：外部标签页改写或清空 localStorage 后，本页再次渲染能感知新序而不覆写旧内存态
  const tabB = createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: storage,
    threads: structuredClone(h.context.sidebar.recent),
  });
  assert.deepEqual(tabB.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);
  // 标签页 A 发生 t1 重激活 -> [t3, t4, t6, t5, t1, t2] 并写入 storage
  h.threadById("t1").status = { type: "active" };
  h.threadById("t1").priority = { attentionState: "active", active: true };
  h.context.renderSidebar();
  assert.deepEqual(h.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t1", "t2"]);
  // 标签页 B 收到新快照渲染，须先采用 storage 中标签页 A 的最新序，不能用旧内存态覆写
  tabB.threadById("t1").status = { type: "active" };
  tabB.threadById("t1").priority = { attentionState: "active", active: true };
  tabB.context.renderSidebar();
  assert.deepEqual(tabB.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t1", "t2"]);

  // 3) 在途快速连点与反向切换竞态：双击同项去重，反向切换不丢单，置顶连点连续反转
  const pendingWrites = [];
  const race = createPrioritySidebarHarness({ prioritySort: "default" });
  race.context.saveSharedSettings = patch => new Promise(resolve => {
    pendingWrites.push({ patch: structuredClone(patch), resolve });
  });
  const opts = race.document.getElementById("recent-priority-options").menuOptions;
  const optPin = opts.find(o => o.value === "pinned");
  const optDefault = opts.find(o => o.value === "prioritySort:default");
  const optStatus = opts.find(o => o.value === "prioritySort:status");

  // 连续双击「状态优先」：只入队 1 次
  optStatus.action();
  optStatus.action();
  assert.equal(pendingWrites.length, 1);
  assert.deepEqual(pendingWrites[0].patch, { sidebar: { prioritySort: "status" } });

  // 第 1 次尚未返回时立刻反向点回「加入顺序」：不得被陈旧闭包吞掉，须排队第 2 次写入
  optDefault.action();
  assert.equal(pendingWrites.length, 2);
  assert.deepEqual(pendingWrites[1].patch, { sidebar: { prioritySort: "default" } });

  // 连续点击两次「置顶」：须依次提交 true 与 false，而非双发 true
  optPin.action();
  optPin.action();
  assert.equal(pendingWrites.length, 4);
  assert.deepEqual(pendingWrites[2].patch, { sidebar: { showPinned: true } });
  assert.deepEqual(pendingWrites[3].patch, { sidebar: { showPinned: false } });

  for (const write of pendingWrites) write.resolve();
  await new Promise(resolve => setImmediate(resolve));
});

test("第 2 轮审查回归（P0）：多标签页双向 storage 事件严格只读投影，杜绝前景/后台/异选中/删键无限乒乓循环", async () => {
  // 带真实跨页 storage 事件广播的共享存储
  const data = new Map();
  const tabs = [];
  let storageWriteCount = 0;
  function createBroadcastingStorage(ownerIndex) {
    const broadcast = (key, oldValue, newValue) => {
      tabs.forEach((tab, idx) => {
        if (idx !== ownerIndex) tab.emitWindowEvent("storage", { key, oldValue, newValue });
      });
    };
    return {
      data,
      getItem: key => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => {
        storageWriteCount++;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 无限乒乓写循环");
        const str = String(value);
        const oldValue = data.has(key) ? data.get(key) : null;
        data.set(key, str);
        if (oldValue !== str) broadcast(key, oldValue, str);
      },
      removeItem: key => {
        storageWriteCount++;
        assert.ok(storageWriteCount < 30, "检测到跨标签页 storage 删写无限循环");
        const oldValue = data.has(key) ? data.get(key) : null;
        data.delete(key);
        if (oldValue !== null) broadcast(key, oldValue, null);
      },
    };
  }

  const tabA = createPrioritySidebarHarness({ prioritySort: "status", localStorage: createBroadcastingStorage(0) });
  const tabB = createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: createBroadcastingStorage(1),
    threads: structuredClone(tabA.context.sidebar.recent),
  });
  tabs.push(tabA, tabB);
  tabA.context.installSidebarPrioritySortSync();
  tabB.context.installSidebarPrioritySortSync();

  // 场景 1：tabB 在后台（hidden=true）且状态陈旧（t2 仍为 idle），tabA 中 t2 未读并激活 t5
  tabB.document.hidden = true;
  tabB.threadById("t2").hasUnreadTurn = false;
  tabB.threadById("t2").priority = { attentionState: "idle", active: false };
  const writesBefore1 = storageWriteCount;
  tabA.threadById("t5").status = { type: "active" };
  tabA.threadById("t5").priority = { attentionState: "active", active: true };
  tabA.context.renderSidebar();
  assert.equal(storageWriteCount, writesBefore1 + 1, "后台陈旧 tabB 收到 storage 事件不得回写 localStorage");
  assert.deepEqual(tabA.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t5", "t1"]);

  // 场景 2：tabB 回到前台但选中会话不同且持有实时 requests，tabA 更新后 tabB 仅做只读投影，绝不回写触发乒乓
  tabB.document.hidden = false;
  tabB.context.selectedId = "t1";
  tabB.context.thread = { id: "t1", requests: [{ method: "item/commandExecution/requestApproval" }] };
  const writesBefore2 = storageWriteCount;
  tabA.threadById("t2").hasUnreadTurn = false;
  tabA.threadById("t2").priority = { attentionState: "idle", active: false };
  tabA.context.renderSidebar();
  assert.equal(storageWriteCount, writesBefore2 + 1, "前景 tabB 收到 storage 事件只能只读投影，不得回写");
  assert.deepEqual(tabA.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);
  assert.deepEqual(tabB.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);

  // 场景 3：tabA 切回「加入顺序」清空 localStorage 键，tabB 尚未收到共享设置事件（仍为 status）时不得复活该键
  const writesBefore3 = storageWriteCount;
  await tabA.document.getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:default").action();
  assert.equal(storageWriteCount, writesBefore3 + 1, "tabA 清键时 tabB 不得复活该键触发删写循环");
  assert.equal(data.size, 0, "tabA 切回默认后持久化键必须保持已清空状态");
});

test("第 2 轮审查回归（P1/P2）：跨 epoch token 不碰撞、空缓存冷启动部分快照不误落盘、新增图标几何不重叠", async () => {
  // 1) pendingSidebarTargets 跨 epoch 迟到请求不得误清当前周期在途目标
  const writes = [];
  const h = createPrioritySidebarHarness({ prioritySort: "default" });
  h.context.sharedSettingsState.epoch = "epoch-1";
  h.context.saveSharedSettings = patch => new Promise(resolve => {
    writes.push({ patch: structuredClone(patch), resolve });
  });
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 1);
  assert.equal(h.context.hasPendingRecentPrioritySort(), true);

  // 服务重启切换至 epoch-2，新周期也发起 1 次 status 写入
  h.context.sharedSettingsState.epoch = "epoch-2";
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 2);
  assert.equal(h.context.hasPendingRecentPrioritySort(), true);

  // 旧周期 epoch-1 的请求迟到结算 -> 不得清掉 epoch-2 的在途目标！
  writes[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.hasPendingRecentPrioritySort(), true, "旧 epoch 迟到请求不得误清当前 epoch 的在途目标");
  // 在 epoch-2 仍可立即反向切回 default（且不会被误吞），且重复点 status 仍被去重
  h.context.setRecentPrioritySort("status");
  assert.equal(writes.length, 2, "epoch-2 在途目标保持有效，重复点击 status 须继续去重");
  h.context.setRecentPrioritySort("default");
  assert.equal(writes.length, 3, "epoch-2 反向切回 default 不得被吞掉");
  writes[1].resolve();
  writes[2].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.context.hasPendingRecentPrioritySort(), false);

  // 2) 空 localStorage 冷启动 + complete:false 部分快照（含 statusUnverified）不得把未核验条目误落盘为已消除
  const emptyStorage = memoryStorage();
  const now = Date.now();
  const full = [
    { id: "t1", title: "未读1", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 3000, updatedAt: now - 3000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t2", title: "未读2", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 2000, updatedAt: now - 2000, hasUnreadTurn: true, status: { type: "idle" },
      priority: { attentionState: "unread", active: false } },
    { id: "t3", title: "执行中3", backend: "codex", instanceId: "codex:local", cwd: "/w",
      createdAt: now - 1000, updatedAt: now - 1000, hasUnreadTurn: false, status: { type: "active" },
      priority: { attentionState: "active", active: true } },
  ];
  const snapCtx = vm.createContext({});
  vm.runInContext(sourceSection("function sidebarSnapshot(", "function clearReadViews("), snapCtx);
  const coldSnap = snapCtx.sidebarSnapshot({
    nativeBridge: "harness",
    recent: structuredClone(full),
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  });
  const cold = createPrioritySidebarHarness({
    prioritySort: "status",
    sharedReady: true,
    localStorage: emptyStorage,
    sidebar: structuredClone(coldSnap),
  });
  vm.runInContext(sourceSection("function mergeIncompleteSidebar(", "function forEachSidebarThread("), cold.context);
  assert.equal(emptyStorage.data.size, 0, "冷启动剥离缓存期间不得写入空本地缓存");
  // 部分首读仅核验了 t3，t1/t2 仍带 statusUnverified
  const partial = {
    nativeBridge: "harness",
    complete: false,
    pinnedThreadsComplete: false,
    recent: [structuredClone(full[2])],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: ["t1", "t2", "t3"],
    recentPriorityClearableIds: [],
    preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
  };
  cold.context.sidebar = cold.context.mergeIncompleteSidebar(cold.context.sidebar, partial);
  cold.context.renderSidebar();
  assert.equal(emptyStorage.data.size, 0, "存在 statusUnverified 优先事项条目时不得落盘把未读误记为已消除");
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  // 完整首读到达后，t1/t2/t3 均已核验，严格保持 ["t1", "t2", "t3"] 且 t3 未挤压 t1/t2
  cold.context.sidebar = { ...partial, complete: true, recent: structuredClone(full) };
  cold.context.renderSidebar();
  assert.deepEqual(cold.priorityIdsRendered(), ["t1", "t2", "t3"]);
  assert.equal(emptyStorage.data.size, 1);

  // 3) 图标几何检查：sortStatus 两圆半径与圆心距满足无描边重叠（1.6px 线宽 -> 半径+0.8 须小于圆心半距）
  const iconsSource = await readFile(new URL("../assets/harness/ui/icons.js", import.meta.url), "utf8");
  const statusSvg = iconsSource.match(/sortStatus:\s*'([^']+)'/)?.[1] || "";
  const circles = [...statusSvg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)]
    .map(m => ({ cx: Number(m[1]), cy: Number(m[2]), r: Number(m[3]) }));
  assert.equal(circles.length, 2);
  const gap = Math.abs(circles[1].cy - circles[0].cy) - (circles[0].r + circles[1].r + 1.6);
  assert.ok(gap > 0.5, `sortStatus 两圆描边间必须存在正间距，实际为 ${gap}`);
});

test("第 3 轮审查回归（P1/P2）：隐私模式 localStorage getter 抛错不崩、配额满不回滚内存序、缺项不伪造已消除、按压期延迟 storage 保持只读投影", async () => {
  // 1) 严格隐私模式：访问 globalThis.localStorage getter 本身抛 SecurityError，在 default 与 status 模式下均不得崩溃
  const secErr = () => {
    const err = new Error("SecurityError: localStorage is denied");
    err.name = "SecurityError";
    throw err;
  };
  const privDefault = createPrioritySidebarHarness({ prioritySort: "default", localStorageGetter: secErr });
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t1", "t2", "t3", "t4", "t5", "t6"]);
  await privDefault.document.getElementById("recent-priority-options")
    .menuOptions.find(o => o.value === "prioritySort:status").action();
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  // 内存态仍维持非挤压演进：t4 未读变执行中保持原位，t2 消除后后方顺次前移
  privDefault.threadById("t4").hasUnreadTurn = false;
  privDefault.threadById("t4").status = { type: "active" };
  privDefault.threadById("t4").priority = { attentionState: "active", active: true };
  privDefault.context.renderSidebar();
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  privDefault.threadById("t2").hasUnreadTurn = false;
  privDefault.threadById("t2").priority = { attentionState: "idle", active: false };
  privDefault.context.renderSidebar();
  assert.deepEqual(privDefault.priorityIdsRendered(), ["t3", "t4", "t6", "t2", "t1", "t5"]);

  // 2) QuotaExceededError：落盘失败时内存序不得在下一帧回滚到陈旧磁盘快照，同时外部标签页真改写仍可被感知
  const quotaData = new Map();
  let failWrites = false;
  const quotaStorage = {
    data: quotaData,
    getItem: key => (quotaData.has(key) ? quotaData.get(key) : null),
    setItem: (key, value) => {
      if (failWrites) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      quotaData.set(key, String(value));
    },
    removeItem: key => quotaData.delete(key),
  };
  const qh = createPrioritySidebarHarness({ prioritySort: "status", localStorage: quotaStorage });
  assert.deepEqual(qh.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"]);
  const staleDiskValue = [...quotaData.values()][0];
  assert.ok(staleDiskValue);
  // 开始模拟配额满
  failWrites = true;
  // 第 1 帧演进：t2 消除、t5 重激活 -> 内存序为 [t3, t4, t6, t5, t2, t1]，磁盘仍停留在 staleDiskValue
  qh.threadById("t2").hasUnreadTurn = false;
  qh.threadById("t2").priority = { attentionState: "idle", active: false };
  qh.threadById("t5").status = { type: "active" };
  qh.threadById("t5").priority = { attentionState: "active", active: true };
  qh.context.renderSidebar();
  assert.deepEqual(qh.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t2", "t1"]);
  assert.equal([...quotaData.values()][0], staleDiskValue, "配额满时磁盘仍保留旧快照");
  // 第 2 帧重绘（如 t1 也激活）：绝不能因为 observedRaw 与磁盘不匹配而回滚到 staleDiskValue 导致 t5 跳回或顺序错乱
  qh.threadById("t1").status = { type: "active" };
  qh.threadById("t1").priority = { attentionState: "active", active: true };
  qh.context.renderSidebar();
  assert.deepEqual(qh.priorityIdsRendered(), ["t3", "t4", "t6", "t5", "t1", "t2"],
    "配额满后连续渲染必须基于内存最新序继续演进，不得回滚到陈旧磁盘快照");
  // 若外部标签页确实把磁盘改写成新值，本页仍能感知变化
  const storageKey = [...quotaData.keys()][0];
  quotaData.set(storageKey, JSON.stringify({
    version: 1,
    order: ["t6", "t4", "t3", "t5", "t1", "t2"],
    pending: ["t6", "t4", "t3", "t5", "t1"],
  }));
  qh.context.renderSidebar();
  assert.deepEqual(qh.priorityIdsRendered(), ["t6", "t4", "t3", "t5", "t1", "t2"],
    "外部标签页更新磁盘快照后仍应被正确感知");

  // 3) complete:false 缺失目录条目保持只读投影；complete:true 中未加载/禁用实例 ID 不伪造为已消除落盘
  const partialStorage = memoryStorage();
  const now = Date.now();
  const tLoaded = {
    id: "t-loaded", title: "已加载执行中", backend: "codex", instanceId: "codex:local", cwd: "/w",
    createdAt: now - 1000, updatedAt: now - 1000, hasUnreadTurn: false, status: { type: "active" },
    priority: { attentionState: "active", active: true },
  };
  const tHiddenUnread = {
    id: "t-hidden", title: "尚未加载的未读会话", backend: "claude", instanceId: "claude:local", cwd: "/w",
    createdAt: now - 2000, updatedAt: now - 2000, hasUnreadTurn: true, status: { type: "idle" },
    priority: { attentionState: "unread", active: false },
  };
  const ph = createPrioritySidebarHarness({
    prioritySort: "status",
    localStorage: partialStorage,
    sidebar: {
      complete: false,
      recent: [structuredClone(tLoaded)],
      pinnedThreads: [],
      projects: [],
      recentPriorityIds: ["t-hidden", "t-loaded"],
      recentPriorityClearableIds: [],
      preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" },
    },
  });
  assert.equal(partialStorage.data.size, 0, "complete:false 且存在缺失优先事项条目时必须保持只读投影，零落盘");
  assert.deepEqual(ph.priorityIdsRendered(), ["t-loaded"]);

  // complete:true 但 t-hidden 因分页或禁用实例暂不在目录中 -> 不得把 t-hidden 伪造为已消除写入磁盘
  ph.context.sidebar = {
    ...ph.context.sidebar,
    complete: true,
    recent: [structuredClone(tLoaded)],
    recentPriorityIds: ["t-hidden", "t-loaded"],
  };
  ph.context.renderSidebar();
  assert.equal(partialStorage.data.size, 1);
  const persistedAfterComplete = JSON.parse([...partialStorage.data.values()][0]);
  assert.deepEqual(persistedAfterComplete.order, ["t-loaded"], "未加载 ID 不得伪造为已消除落盘");
  assert.deepEqual(persistedAfterComplete.pending, ["t-loaded"]);

  // 随后 t-hidden 加载进来且为未读 -> 进入待处理层末尾（排在 t-loaded 之后，不挤压前置已追踪待处理项）
  ph.context.sidebar = {
    ...ph.context.sidebar,
    complete: true,
    recent: [structuredClone(tHiddenUnread), structuredClone(tLoaded)],
    recentPriorityIds: ["t-hidden", "t-loaded"],
  };
  ph.context.renderSidebar();
  assert.deepEqual(ph.priorityIdsRendered(), ["t-loaded", "t-hidden"]);

  // 4) pressGuard 激活期间收到跨页 storage 事件：松手补绘须保持只读投影、零回写；若夹杂权威刷新则恢复正常演进
  const pgData = new Map();
  let pgWrites = 0;
  const pgStorage = {
    data: pgData,
    getItem: key => (pgData.has(key) ? pgData.get(key) : null),
    setItem: (key, value) => { pgWrites++; pgData.set(key, String(value)); },
    removeItem: key => { pgWrites++; pgData.delete(key); },
  };
  const pg = createPrioritySidebarHarness({ prioritySort: "status", localStorage: pgStorage });
  pg.context.installSidebarPrioritySortSync();
  // 本地构造与磁盘不同的选中实时请求（如果误走权威写路径会立刻产生写盘）
  pg.context.selectedId = "t1";
  pg.context.thread = { id: "t1", requests: [{ method: "item/commandExecution/requestApproval" }] };
  const pgKey = [...pgData.keys()][0];
  const externalValue = JSON.stringify({
    version: 1,
    order: ["t6", "t4", "t3", "t2", "t5", "t1"],
    pending: ["t6", "t4", "t3", "t2"],
  });
  const writesBeforePress = pgWrites;
  const firstRow = pg.root.querySelector(".thread-row");
  assert.ok(firstRow);
  // 模拟 pointerdown 激活 pressGuard
  pg.root.dispatchEvent("pointerdown", { target: firstRow, isPrimary: true, button: 0, pointerId: 1 });
  // 按压期间外部页改写磁盘并触发 storage 事件（被 pressGuard 延后）
  pgData.set(pgKey, externalValue);
  pg.emitWindowEvent("storage", { key: pgKey, oldValue: null, newValue: externalValue });
  assert.deepEqual(pg.priorityIdsRendered(), ["t2", "t3", "t4", "t6", "t1", "t5"], "按压期间 DOM 应冻结不重排");
  // pointercancel 拖出取消，触发下一宏任务 flushDeferred()
  pg.emitWindowEvent("pointercancel", { target: firstRow, pointerId: 1 });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(pg.priorityIdsRendered(), ["t6", "t4", "t3", "t2", "t5", "t1"], "松手补绘应投影跨页最新序");
  assert.equal(pgWrites, writesBeforePress, "按压期延后的纯 storage 补绘必须严格只读投影，零回写");

  // 若按压期间同时收到 storage 事件与本页权威 renderSidebar，松手补绘须降为权威模式执行本地演进
  const writesBeforeMixed = pgWrites;
  const row2 = pg.root.querySelector(".thread-row");
  pg.root.dispatchEvent("pointerdown", { target: row2, isPrimary: true, button: 0, pointerId: 2 });
  pg.emitWindowEvent("storage", { key: pgKey, oldValue: null, newValue: externalValue });
  pg.context.renderSidebar(); // 本页权威刷新（此时 t1 持有实时审批请求）
  pg.emitWindowEvent("pointercancel", { target: row2, pointerId: 2 });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(pg.priorityIdsRendered(), ["t6", "t4", "t3", "t2", "t1", "t5"],
    "混合了本页权威刷新后，松手补绘应正常把 t1 升入待处理层末尾");
  assert.equal(pgWrites, writesBeforeMixed + 1, "混合本页权威刷新后松手应落盘最新权威状态");
});
