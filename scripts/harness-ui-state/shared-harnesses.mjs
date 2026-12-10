import assert from "node:assert/strict";
import rawVm from "node:vm";
import { createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { createSelectComponent } from "../../assets/harness/ui/select.js";
import { configurePermissionPopup, mountInstancePermissions, permissionLabel, permissionModeKnown, permissionOptions } from "../../assets/harness/permissions.js";
import { menuHorizontalLeft } from "../../assets/harness/ui/position.js";
import {
  channels,
  deferred,
  diagnostics,
  nodeVm,
  remoteSource,
  sessionFiles,
  sessionMenuSource,
  sessionTools,
  sourceSection,
  storage,
  vm,
} from "./shared-core.mjs";

export function localFileBrowserHarness({ android = false, desktop = true, nativeClient = false } = {}) {
  const opened = [], requests = [], notices = [];
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    URL, location: new URL("http://127.0.0.1:45222/#thread=thread-1"),
    selectedId: "thread-1", relatedSessionView: null, creating: false, workspaceSidePanel: false,
    isAndroidContainer: () => android, matchMedia: () => ({ matches: desktop }),
    window: { ...(nativeClient ? { __TAURI__: { core: { invoke() {} } } } : {}),
      open: (...args) => { opened.push(["web", ...args]); return {}; } },
    openAndroidBrowser: async url => { opened.push(["android", url]); },
    api: async (path, payload) => { requests.push([path, JSON.parse(JSON.stringify(payload))]); return { ok: true }; },
    notice: (...args) => notices.push(args),
  });
  nodeVm.runInContext(sourceSection("function currentFileBrowserThreadId(", "function installLocalFileOpenListener("), context);
  return { context, opened, requests, notices };
}


export function localInputFixtures() {
  return [
    { kind: "file", name: "需求说明.txt", size: 3, files: [{ path: "需求说明.txt", data: "YWJj" }], directories: [] },
    { kind: "folder", name: "素材", size: 2, files: [{ path: "子目录/a.txt", data: "aGk=" }],
      directories: ["子目录", "空目录"] },
    { kind: "folder", name: "空文件夹", size: 0, files: [], directories: [] }
  ];
}


// 底栏按窗口名称核对数值，避免布局调整后把 7d 的比例误当成 5h。
export function usageBarPercent(trigger, windowName) {
  const row = Array.from(trigger.children).find(node =>
    node.className.split(/\s+/).includes("claude-usage-window")
    && Array.from(node.children).some(child => child.textContent === windowName));
  assert.ok(row, `额度底栏缺少 ${windowName} 窗口`);
  const percent = Array.from(row.children).find(node =>
    node.className.split(/\s+/).includes("claude-usage-percent"));
  assert.ok(percent, `${windowName} 窗口缺少比例`);
  return percent.textContent;
}


export function sessionFilterPopupHarness({ enabled = ["codex:local", "claude:wsl:a", "claude:wsl:b"], filter = "all" } = {}) {
  const listeners = new Map(), saved = [], nodes = new Map();
  let document;
  class PopupNode {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.textContent = text; this.children = [];
      this.dataset = {}; this.attributes = new Map(); this.listeners = new Map();
      this.style = {}; this.disabled = false; this.isConnected = true;
      this.classList = { toggle() {}, add() {}, remove() {} };
    }
    addEventListener(name, callback) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(callback);
    }
    removeEventListener(name, callback) {
      const list = this.listeners.get(name);
      if (!list) return;
      this.listeners.set(name, list.filter(fn => fn !== callback));
    }
    dispatchEvent(event) {
      const evt = typeof event === "string" ? { type: event, target: this } : { target: this, ...event };
      for (const fn of [...(this.listeners.get(evt.type) || [])]) fn.call(this, evt);
      return true;
    }
    append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
    prepend(...children) { for (const child of children) child.parentElement = this; this.children.unshift(...children); }
    insertBefore(child, before) {
      const index = this.children.indexOf(before);
      assert.ok(index >= 0, "搜索框插入点必须仍属于当前菜单");
      child.parentElement = this; this.children.splice(index, 0, child);
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null;
      this.children = []; this.append(...children);
    }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    hasAttribute(name) { return this.attributes.has(name); }
    closest() { return null; }
    focus() { document.activeElement = this; this.onfocus?.(); }
    click() { if (!this.disabled) this.onclick?.(); }
    scrollIntoView() {}
    getBoundingClientRect() { return this.rect || { left: 100, top: 100, right: 324, bottom: 420, width: 224, height: 320 }; }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.parentElement = null; this.isConnected = false;
    }
    querySelectorAll(selector) {
      const descendants = [];
      const visit = node => { for (const child of node.children) { descendants.push(child); visit(child); } };
      visit(this);
      return descendants.filter(node => selector.split(",").some(rawPart => {
        const part = rawPart.trim();
        const tagMatch = part.match(/^([a-z][a-z0-9-]*)/i);
        if (tagMatch && node.tag !== tagMatch[1].toLowerCase()) return false;
        const classMatches = part.match(/\.[a-z0-9_-]+/gi) || [];
        const nodeClasses = String(node.className || "").split(/\s+/);
        for (const cls of classMatches) {
          if (!nodeClasses.includes(cls.slice(1))) return false;
        }
        if (part.includes(":not(:disabled)") && node.disabled) return false;
        const checked = part.match(/\[(aria-selected|aria-checked)="true"\]/);
        return !checked || node.getAttribute(checked[1]) === "true";
      }));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const element = (tag, className, text) => new PopupNode(tag, className, text);
  document = { activeElement: null, body: element("body"), documentElement: { dataset: {} },
    addEventListener: (name, callback) => listeners.set(name, callback) };
  const trigger = element("button"); nodes.set("#sidebar-type-filter", trigger);
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · A", ready: true, legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · B", ready: true },
    { id: "claude:wsl:off", backend: "claude", label: "Claude · 未开启", ready: true },
  ];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    AbortController, setTimeout, clearTimeout, window: { innerWidth: 1200, innerHeight: 800 },
    document, element, icon: name => element("span", "ui-icon", name),
    $: selector => nodes.get(selector) || null,
    button(text, label, callback, className) {
      const node = element("button", className, text); node.title = label; node.onclick = callback; return node;
    },
    sessionInstances: instances, appearance: { sessionFilter: filter,
      sessionInstances: Object.fromEntries(instances.map(instance => [instance.id, enabled.includes(instance.id)])) },
    activePopup: null, contextUsageTip: null, recentLimit: 100, projectVisibleThreadCounts: new Map(),
    fitPopup() {}, closeComposerMenus() {}, closeContextUsageTip() {}, closeModelMenu() {},
    applyAppearance(save) { assert.equal(save, true); saved.push(JSON.parse(JSON.stringify(context.appearance))); },
    saveSharedSettings(patch) {
      Object.assign(context.appearance, patch);
      saved.push(JSON.parse(JSON.stringify(patch))); context.renderSidebar();
      return Promise.resolve();
    },
    renderSidebar: () => context.renderSessionFilter(), updateComposer() {}, notice() {}, loadSidebar: async () => {},
  });
  vm.runInContext(sourceSection("function closePopup(", "function fitPopup("), context);
  vm.runInContext(sourceSection("function closePopupSubmenu("), context);
  vm.runInContext(sourceSection('  const typeFilter = $("#sidebar-type-filter");', "  const setSidebarSearchOpen =")
    + sourceSection("function installGlobalInputHandlers() {", 'document.addEventListener("focusout"')
      .replace("function installGlobalInputHandlers() {", ""), context);
  const options = () => context.activePopup?.list.querySelectorAll("button") || [];
  const find = value => options().find(node => node.dataset.value === value);
  return { context, trigger, instances, saved, nodes, element, options, find,
    open: () => trigger.onclick(),
    click(value) { const node = find(value); assert.ok(node, `菜单缺少 ${value}`); node.focus(); node.click(); },
    checked: () => options().filter(node => node.getAttribute("aria-checked") === "true").map(node => node.dataset.value),
    outside: () => listeners.get("pointerdown")({ target: element("button") }),
    focusOutside: () => listeners.get("focusin")({ target: element("input") }),
  };
}


export function sessionMenuPositionHarness({ width = 1200, height = 800, related = false } = {}) {
  let anchor = { left: width - 62, top: 20, width: 32, height: 32 }, frameId = 0;
  let conversation = { left: width > 760 && !related ? 280 : 0, top: 0, height };
  conversation.width = width - conversation.left;
  let header = { ...conversation, height: 64 };
  const frames = new Map(), listeners = new Map(), writes = [], attributes = new Map();
  const rectangle = box => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });
  const menu = { scrollTop: 0, style: new Proxy({}, { set(target, name, value) {
    writes.push([name, value]); target[name] = value; return true;
  } }) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    opened: true, suspended: false, covered: false, renderPending: false, disposed: false, ticker: null, cached: null,
    owner: "parent", entries: new Map([["parent", { scrollTop: 0 }]]),
    positionFrame: null, positionSignature: "", contextSource: null, contextItem: null, contextPosition: null,
    menu, menuHorizontalLeft, context: {}, owns: () => true, canMutate: () => true, closeSideThread() {},
    pinned: () => true, desktop: () => width > 760,
    clearInterval() {}, cancelPress() {}, focusEdge() {}, syncContext() {}, render() {},
    document: { hidden: false, body: { append() {} } },
    window: { innerWidth: width, innerHeight: height,
      requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
      cancelAnimationFrame(id) { frames.delete(id); } },
    trigger: { isConnected: true, disabled: false, hidden: false,
      getBoundingClientRect: () => rectangle(anchor),
      closest: selector => selector === ".conversation" ? { getBoundingClientRect: () => rectangle(conversation) }
        : selector === ".conversation-header" ? { getBoundingClientRect: () => rectangle(header) }
        : related && selector === ".related-session-view" ? {} : null,
      setAttribute: (name, value) => attributes.set(name, value), focus() {} },
    layer: { hidden: false, contains: () => false, hasAttribute: () => false, classList: { add() {}, remove() {} } },
    actionMenu: { hidden: true, style: {}, getBoundingClientRect: () => ({ width: 180, height: 40 }) },
    renameAction: { hidden: true, disabled: true, focus() {} }, renameSideThread: undefined,
    closeAction: { disabled: false, focus() {} },
    listen(_target, name, handler) { listeners.set(name, handler); },
  });
  const visibilityStart = sessionMenuSource.indexOf('  listen(document, "visibilitychange"');
  nodeVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function hideContext("),
    sessionMenuSource.indexOf("  function updatePermissions("))
    + sessionMenuSource.slice(sessionMenuSource.indexOf("  function stopPositionTracking("),
      sessionMenuSource.indexOf("  function bindSideThread("))
    + sessionMenuSource.slice(visibilityStart, sessionMenuSource.indexOf("  syncContext();", visibilityStart)), context);
  return { context, frames, writes, attributes,
    move(box) { anchor = { ...anchor, ...box }; },
    moveConversation(box) { conversation = { ...conversation, ...box }; },
    moveHeader(box) { header = { ...header, ...box }; },
    frame() { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(); },
    visibility(hidden) { context.document.hidden = hidden; listeners.get("visibilitychange")(); },
  };
}


export function selectComponentHarness() {
  const opened = [], refreshed = [];
  let activePopup = null;
  function element(tag, _class = "", text = "") {
    const attributes = new Map(), listeners = new Map();
    return { tag, textContent: text, value: "", disabled: false, children: [], events: [], dataset: {},
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      addEventListener(name, listener) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(listener);
      },
      dispatchEvent(event) {
        this.events.push(event);
        for (const listener of listeners.get(event.type) || []) listener.call(this, event);
        this["on" + event.type]?.({ target: this, type: event.type });
        return true;
      },
      click() { if (!this.disabled) this.dispatchEvent(new Event("click")); },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; } };
  }
  // 使用实际 button 工厂，保留 addEventListener 与 onclick 同时生效的浏览器行为。
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, element });
  nodeVm.runInContext(sourceSection("function button("), context);
  const togglePopup = node => {
    opened.push({ node });
    activePopup = activePopup?.trigger === node ? null : { trigger: node };
  };
  const component = createSelectComponent({
    element, icon: name => element("span", "ui-icon", name),
    button: context.button,
    togglePopup,
    openPopup(node, options) {
      opened.push({ node, ...options });
      activePopup = { trigger: node };
    },
    refreshPopup: node => refreshed.push(node),
  });
  return { element, ...component, togglePopup, opened, refreshed, activePopup: () => activePopup };
}


export function permissionSettingsHarness(api) {
  const select = selectComponentHarness();
  const element = (tag, className = "", text = "") => ({ ...select.element(tag, className, text), className });
  const page = element("section");
  page.isConnected = true;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude:wsl:fixture", backend: "claude", label: "Claude · fixture" }
  ];
  let scope = "device-a", readOnly = false;
  const settings = mountInstancePermissions({
    page, element, selectControl: select.selectControl, setSelectOptions: select.setSelectOptions,
    setSelectValue: select.setSelectValue, api, getInstances: () => instances,
    readOnly: () => readOnly, authorizationScope: () => scope
  });
  const find = predicate => {
    const visit = node => predicate(node) ? node : node.children?.map(visit).find(Boolean);
    return visit(page);
  };
  return { settings, page, instances,
    get: id => find(node => node.id === id),
    save: () => find(node => node.textContent === "保存" || node.textContent === "正在保存…" || node.textContent === "保存中…"),
    status: () => find(node => node.className === "appearance-hint permission-settings-status"),
    choose(id) { select.commitSelectValue(this.get("permission-instance"), id); },
    edit(name, value) { select.commitSelectValue(this.get(`permission-global-${name}`), value); },
    revoke() { scope = "device-b"; },
    setReadOnly() { readOnly = true; }
  };
}

export function permissionRecord(id, settings, revision = "r1") {
  return { instanceId: id, backend: id.startsWith("claude:") ? "claude" : "codex",
    path: "/isolated/config", revision, settings, supportedModes: ["manual", "acceptEdits", "plan"] };
}


export function composerPermissionHarness({ creating = false, backend = "codex" } = {}) {
  const attributes = new Map(), requests = [], notices = [];
  const button = { dataset: {}, value: "", disabled: false,
    setAttribute: (name, value) => attributes.set(name, String(value)) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    creating, selectedId: "thread-a", thread: { id: "thread-a" }, relatedSessionView: null,
    session: { device: { id: "device-a" }, capabilities: { sessionPermissions: true } },
    draftPermissionChoices: new Map(), permissionSelections: new Map(), permissionWrites: new Map(),
    instancePermissionCatalogs: new Map(backend === "claude" ? [["claude:wsl:fixture", {
      scope: "device-a", defaultMode: "default",
      modes: ["default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions"]
    }]] : []), instancePermissionReads: new Map(),
    configurePermissionPopup, permissionLabel, permissionModeKnown, permissionOptions, privateInputScope: value => value.device.id,
    api: async (_, body) => ({ instanceId: body.instanceId, backend: "claude",
      supportedModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
      settings: { permissionMode: "default" } }),
    currentThreadDisplay: () => context.thread, activeBackend: () => backend, isClaude: () => backend === "claude",
    claudeThreadId: () => backend === "claude",
    activeInstanceId: () => backend === "claude" ? "claude:wsl:fixture" : "codex:local",
    draftKey: () => "$new:fixture", snapshotDraft: () => ({ text: "草稿" }),
    storeDraft: (key, value) => context.draftPermissionChoices.set(key, value.permissionMode),
    rememberNewChatSettings() {}, newClaudePermissionMode: () => "",
    $: () => button, sessionInstanceEnabled: () => true, threadReadOnly: () => false,
    connected: true, busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    isActiveThread: () => false, threadDeletionLocked: () => false,
    setSelectOptions: (node, options, mode) => { node.options = options; node.value = mode; },
    notice: (...args) => notices.push(args),
    mutate: async (action, payload, options) => {
      assert.equal(options.reliable, true);
      requests.push([action, payload]);
      return { ...payload, permissionRevision: 2 };
    },
    updateComposer: () => context.updateComposerPermissions()
  });
  nodeVm.runInContext((sourceSection("function rememberPer", "let modelsRetryAt =") + "\n" + sourceSection("async function loadI")), context);
  return { context, button, requests, notices, attributes };
}


export function instructionSettingsHarness(api) {
  const select = selectComponentHarness(), { element } = select;
  const context = vm.createContext({ nativeConnectionVersion: 1, api, element, setSelectOptions: select.setSelectOptions,
    connected: true, session: { device: { id: "instruction-device" } },
    privateInputScope: () => "instruction-device", confirmAction: async () => true,
    $: (id, dialog) => dialog.nodes.get(id), sidebar: { projects: [] } });
  vm.runInContext((sourceSection("const normalizeInstructionText =") + sourceSection("const appearanceFontFamilies =", "function mountSettingsPage(")), context);
  function mount({ withDetectionControls = false } = {}) {
    const nodes = new Map();
    for (const name of ["content", "status", "save", "reload", "path"])
      nodes.set("#instruction-" + name, element("input"));
    nodes.get("#instruction-status").textContent = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
    nodes.set("#instruction-instance", select.selectControl("instruction-instance", "会话实例", [], ""));
    if (withDetectionControls) for (const name of ["detect-environments", "environments-status", "environments"])
      nodes.set("#appearance-" + name, element("div"));
    const dialog = { isConnected: true, nodes };
    const settings = context.mountRemoteSettings(dialog);
    return { dialog, settings, get: id => nodes.get("#" + id),
      async chooseInstance(id) {
        select.commitSelectValue(nodes.get("#instruction-instance"), id);
        await new Promise(resolve => setImmediate(resolve));
      },
      edit(text) { const input = nodes.get("#instruction-content"); input.value = text; input.oninput(); } };
  }
  return { context, mount };
}


export async function connectionDiagnosticsHarness({ android = true } = {}) {
  const logs = [], documentListeners = new Map(), windowListeners = new Map(), timers = new Map();
  const bridgeMessages = [], bridgeListeners = new Map();
  let now = 1000, nextTimer = 0;
  const context = {
    URL, Headers, Response, AbortController, DOMException, TextEncoder, queueMicrotask,
    Date: class extends Date { static now() { return now; } },
    performance: { now: () => now },
    location: new URL("https://diagnostics.example/"),
    navigator: { onLine: true },
    document: {
      hidden: false, cookie: "",
      addEventListener: (type, callback) => documentListeners.set(type, callback),
      removeEventListener: type => documentListeners.delete(type)
    },
    addEventListener: (type, callback) => windowListeners.set(type, callback),
    removeEventListener: type => windowListeners.delete(type),
    setTimeout: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay, interval: false }); return nextTimer;
    },
    setInterval: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay, interval: true }); return nextTimer;
    },
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    isAndroidContainer: () => android,
    getAndroidAppInfo: async () => ({ diagnosticsVersion: 1, requestRoutingVersion: 2 }),
    ElvesAndroid: {
      addEventListener: (type, callback) => bridgeListeners.set(type, callback),
      postMessage: text => {
        const message = JSON.parse(text);
        if (message.type === "diagnostics-log") logs.push(message.event);
        else bridgeMessages.push(message);
      }
    }
  };
  context.window = context;
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  const load = source => vm.runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
  load(diagnostics);
  await Promise.resolve();
  return { context, logs, timers, documentListeners, windowListeners, bridgeMessages, bridgeListeners, load,
    advance: milliseconds => { now += milliseconds; } };
}


export async function themeDiagnosticsHarness({ android = true, systemDark = false } = {}) {
  const h = await connectionDiagnosticsHarness({ android });
  let hour = 21, ambient, darkScheme = systemDark;
  const mediaListeners = new Set();
  const Clock = h.context.Date;
  h.context.Date = class extends Clock {
    getHours() { return hour; }
    getTimezoneOffset() { return -480; }
  };
  Object.assign(h.context, {
    appearance: { theme: "light", themeMode: "auto" },
    ambientLightStatus: { supported: false, lux: null },
    syncAppearanceThemeControls: null, applyAppearance() {},
    matchMedia: query => ({
      matches: /\(prefers-color-scheme:\s*dark\)/.test(query) ? darkScheme : false,
      addEventListener: (type, callback) => { if (type === "change") mediaListeners.add(callback); },
      removeEventListener: (type, callback) => { if (type === "change") mediaListeners.delete(callback); },
    }),
    subscribeAndroidAmbientLight: callback => { ambient = callback; }
  });
  h.load((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")));
  h.load((sourceSection("const automaticThemeStab", "function set") + "\n" + sourceSection("let automaticThemeLu", "function set") + "\n" + sourceSection("let automaticThemeLi", "function set") + "\n" + sourceSection("let automaticThemeSh", "function set") + "\n" + sourceSection("function aut", "function mix") + "\n" + sourceSection("function applyAu", "function app")));
  h.load(sourceSection("setInterval(() => {\n    applyAutomaticAppearance(true);", "\n}\n"));
  return {
    ...h, appearance: h.context.appearance, hour: value => { hour = value; },
    setSystemDark: value => {
      darkScheme = Boolean(value);
      for (const listener of mediaListeners) listener({ matches: darkScheme });
    },
    sensor: (lux, sampleAgeMs = 0) => ambient({ supported: lux !== null, lux, sampleAgeMs }),
    runAfter: delay => {
      const timer = [...h.timers.entries()].find(([, value]) => !value.interval && value.delay === delay);
      assert.ok(timer, `缺少 ${delay}ms 诊断回调`);
      h.timers.delete(timer[0]); timer[1].callback();
    }
  };
}


export function goalControlHarness({ status = "active", readOnly = false } = {}) {
  const disk = storage(), calls = [], notices = [];
  disk.removeItem = key => disk.records.delete(key);
  const goal = { objective: "手机目标操作回归", status, createdAt: 100, updatedAt: 110,
    tokenBudget: 8000, tokensUsed: 1200, timeUsedSeconds: 60 };
  const context = {
    sessionStorage: disk, session: { device: { id: "device-a" } },
    thread: { id: "main", goal, messages: ["保留原会话消息"] }, selectedId: "main",
    goalVersion: 0, connected: true, TextEncoder, queueMicrotask,
    threadReadOnly: () => readOnly, renderGoalStatus() {}, reloadThread: async () => {},
    setTimeout: () => 1, clearTimeout() {}, randomId: () => `goal-${calls.length}`,
    notice: text => notices.push(text), confirmAction: async () => true,
    api: async (path, payload, receiptId) => {
      calls.push({ path, payload, receiptId });
      return context.respond(path, payload, receiptId);
    },
    respond: (_path, payload, receiptId) => ({ requestId: receiptId, state: "completed", result: {
      threadId: "main", goal: payload.operation === "delete" ? null
        : { ...goal, objective: payload.objective,
          status: payload.operation === "pause" ? "paused"
            : payload.operation === "resume" ? "active" : payload.expectedStatus },
    } }),
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext((sourceSection("const goalEd", "function set") + "\n" + sourceSection("function setGoalEditDraf", "function upd") + "\n" + sourceSection("function scheduleGoa", "function ren")), context);
  return { context, calls, notices, disk,
    pending: () => vm.runInContext("goalEditPending", context) };
}


export function queueDeliveryHarness(messages) {
  const element = (tag, className = "", text = "") => ({
    tag, className, text, dataset: {}, attributes: {}, children: [],
    setAttribute(name, value) { this.attributes[name] = value; },
    append(...children) { this.children.push(...children); },
  });
  const notices = [];
  const context = {
    element, icon: name => element("svg", name),
    button: (label, aria, action, className) => {
      const node = element("button", className, label);
      node.setAttribute("aria-label", aria);
      node.action = action;
      return node;
    },
    selectedId: "main", thread: { id: "main", queuedMessages: messages },
    queueVersion: 1, connected: true, busy: false, stopping: false, pending: null,
    queuedActionBusy: new Set(), editingQueuedMessage: null, editingMessage: null,
    threadReadOnly: () => false, compactionLocked: () => false,
    confirmedSendDisplayFor: () => null, reconcileSentMessageDisplays: () => false,
    queueDisplayMessages: value => value, queueMessageText: value => value.text,
    applyQueueSnapshot: () => true, queueSnapshotIsVersioned: () => true,
    notice: value => notices.push(value),
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  for (const [start, end] of [
    ["function queueRe", "function que"],
    ["function applyQueued", "function con"],
    ["function renderQueuedMessages(", "function renderQueueArea("],
    ["function isActiveThread()", null],
    ["let expandedClaudeGoalNotice", null],
  ]) {
    vm.runInContext(sourceSection(start, end), context);
  }
  return { context, notices };
}


export function draftOwnerHarness() {
  const empty = () => ({ text: "", skills: [], attachments: [], goalMode: null });
  const stored = new Map([
    ["$new:", { text: "尚未发送的新会话草稿\n保留第二行", skills: [{ name: "只读检查", path: "/test/skill" }],
      attachments: [{ kind: "inline", name: "test.png", dataUrl: "data:image/png;base64,dGVzdA==" }], goalMode: null }],
    ["owned-thread", { ...empty(), text: "会话自身草稿" }],
  ]);
  const writes = [], queued = [];
  const context = {
    selectedId: null, creating: false, creationProject: "",
    editingQueuedMessage: null, selectedGoal: null, currentDraft: empty(),
    draftKey: () => context.selectedId || `$new:${context.creationProject}`,
    snapshotDraft: () => structuredClone(context.currentDraft),
    storedDraft: key => structuredClone(stored.get(key) || empty()),
    storeDraft: (key, value) => {
      writes.push({ key, value: structuredClone(value) });
      stored.set(key, structuredClone(value));
    },
    rememberQueuedMessageEdit: () => queued.push(context.editingQueuedMessage.editId),
    sameSkills: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    randomId: () => "new-goal-draft",
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function rememberDra", "function per"), context);
  return { context, stored, writes, queued };
}


export function queuedEditPersistenceHarness({ storageFails = false } = {}) {
  const { context, writes: draftWrites } = draftOwnerHarness();
  const persisted = [], notices = [], submissions = [];
  const prompt = { value: "修改后的队列消息 ", querySelector: () => null, focus() {} };
  const attachments = [{ name: "保留的图片.png", kind: "inline" }];
  const edit = {
    threadId: "owned-thread", editId: "owned-edit", state: "editing",
    message: { id: "queued-a" }, text: "原始消息", attachments: [],
  };
  Object.assign(context, {
    selectedId: edit.threadId, thread: { id: edit.threadId }, editingQueuedMessage: edit,
    queuedEdits: new Map([[edit.threadId, edit]]), queueVersion: 1, queuedActionBusy: new Set(),
    recoveryScope: null, recoveryGeneration: 0, draftWrites: new Map(),
    threadEphemeralState: () => false,
    session: { capabilities: {} }, connected: true, busy: false, stopping: false, pending: null,
    selectedSkills: [],
    $: () => prompt, composerAttachmentSnapshot: () => structuredClone(attachments),
    composerAttachmentsPayload: () => [],
    snapshotDraft: () => ({ text: prompt.value, skills: context.selectedSkills,
      attachments: structuredClone(attachments), goalMode: null }),
    composerAttachmentsLoading: () => false, composerHasAttachments: () => false,
    threadReadOnly: () => false, compactionLocked: () => false,
    forgetPromptCanonicalText() {}, restorePromptCanonicalContent() {},
    syncSelectedSkillsFromPrompt() {}, syncPromptTrailingBreak() {},
    updateComposer() {}, closeSkillMenu() {}, updateSkillMenu() {}, skillIndex: 0,
    completeQueuedEditAction() {},
    notice: message => notices.push(message),
    sessionStorage: {
      setItem(key, value) {
        persisted.push({ key, value });
        if (storageFails) throw new Error("quota");
      },
      removeItem() { assert.fail("仍有队列编辑时不能删除其存储"); },
    },
    persistInputDraft: async () => {},
    mutate: async (action, payload) => { submissions.push({ action, payload }); return {}; },
  });
  vm.runInContext([
    sourceSection("function persistQueuedEditDraft(", "function persistQueuedEdits("),
    sourceSection("function persistQueuedEdits(", "function mat"),
    `function handlePromptInput(event, options) {
      const prompt = $("#prompt");
      const sendController = { rememberDraft: () => rememberDraft() };
      const updateSessionComposer = opts => updateComposer(opts);
      const menuController = { closeSkillMenu: () => closeSkillMenu(), updateSkillMenu: () => updateSkillMenu(), closeFileMentionMenu: () => {}, updateFileMentionMenu: () => {} };
      const document = typeof globalThis.document !== "undefined" ? globalThis.document : { activeElement: null };
      ${sourceSection("  function handleSessionPromptInput(", "  form.onsubmit = async event => {")}
      return handleSessionPromptInput(event, options);
    }`,
    sourceSection("async function submitQue"),
  ].join("\n"), context);
  return { context, prompt, edit, attachments, persisted, notices, submissions, draftWrites };
}


export function unfinishedQueueEditHarness() {
  const disk = storage(), notices = [], writes = [];
  disk.removeItem = key => disk.records.delete(key);
  const prompt = { value: "", focus() { assert.fail("自动恢复不能弹出手机键盘"); } };
  const summary = { editId: "unfinished-edit", messageId: "queued-original", state: "editing", originalText: "取回时原文" };
  const context = nodeVm.createContext({
    session: { device: { id: "device-a" } }, selectedId: "main",
    thread: { id: "main", queuedEdits: [summary] },
    busy: false, stopping: false, pending: null, editingMessage: null, editingQueuedMessage: null,
    connected: true, readonly: false, compacting: false, queuedEdits: new Map(),
    recoveryScope: null, recoveryGeneration: 0, draftWrites: new Map(),
    threadEphemeralState: () => false,
    threadReadOnly: () => context.readonly, compactionLocked: () => context.compacting,
    selectedModel: "selected-model", selectedEffort: "high", modelChoiceVersion: 1,
    selectedSkills: [], selectedGoal: null, attachments: [],
    $: () => prompt, sessionStorage: disk,
    persistInputDraft: async id => writes.push(id),
    snapshotDraft: () => ({ text: prompt.value, skills: context.selectedSkills,
      attachments: context.attachments, goalMode: context.selectedGoal }),
    rememberDraft() {}, renderSelectedSkills() {},
    setComposerAttachments: (images, options) => { context.attachments = images; context.attachmentOptions = options; },
    notice: (text, error) => notices.push({ text, error }),
    mutate() { assert.fail("自动恢复只能恢复输入，不能写服务端队列或发送"); },
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("function persistQueuedEditDraft(", "function persistQueuedEdits("),
    (sourceSection("function persistQueuedEdits(", "function mat") + "\n" + sourceSection("function restoreQueuedMe", "function cle")),
    sourceSection("function restoreUnfinishedQueuedMessageEdit(", "async function beginQueuedMessageEdit("),
  ].join("\n"), context);
  return { context, prompt, summary, disk, notices, writes };
}


export function queuedEditFeedbackHarness() {
  const h = queuedEditPersistenceHarness(), { context } = h, response = deferred();
  const element = (tag, className = "", text = "") => {
    const node = {
      tag, className, text, dataset: {}, attributes: {}, children: [], disabled: false,
      get textContent() { return this.text + this.children.map(child => child.textContent).join(""); },
      set textContent(value) { this.text = value; this.children = []; },
      setAttribute(key, value) { this.attributes[key] = value; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.text = ""; this.children = children; },
      querySelector(selector) {
        for (const child of this.children) {
          if (selector.startsWith(".") ? child.className.split(" ").includes(selector.slice(1)) : child.tag === selector)
            return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      },
    };
    node.classList = {
      add(...names) {
        const set = new Set(node.className.split(" ").filter(Boolean));
        for (const name of names) if (name) set.add(name);
        node.className = [...set].join(" ");
      },
      remove(...names) {
        const drop = new Set(names);
        node.className = node.className.split(" ").filter(name => name && !drop.has(name)).join(" ");
      },
      contains(name) { return node.className.split(" ").includes(name); },
    };
    return node;
  };
  const send = element("button"), status = element("span");
  Object.assign(context, {
    element, icon: name => element("svg", name), send,
    button: (label, aria, action, className) => {
      const node = element("button", className, label); node.setAttribute("aria-label", aria); node.action = action;
      return node;
    },
    document: { createTextNode: text => element("#text", "", text) },
    $: (selector, root) => root ? root.querySelector(selector)
      : selector === "#send-status" ? status : h.prompt,
    session: { device: { id: "device-a" }, capabilities: {} },
    sending: null, compacting: false, goalMode: false, editing: true, editingMessage: null, active: false, hasAttachments: false,
    unsupportedImages: false, unsupportedStagedImages: false, unsupportedProjectless: false, goalReason: "", queueOnly: false,
    sessionTypeEnabled: true,
    compactionSendReason: "", compaction: { state: "idle" }, deleting: false, prompt: h.prompt.value, scheduling: false,
    pageLeaving: false, stream: null, composerDiagnosticState: "", creating: false,
    privateInputScope: () => "device-a", recordRuntimeDiagnostic() {},
    isClaude: () => false, serviceSideThread: () => true, temporarySideThread: () => true,
    mutate: async (action, payload) => {
      h.submissions.push({ action, payload });
      context.pending = { id: "edit-receipt", action, payload, deviceId: "device-a", time: Date.now() };
      try {
        const result = await response.promise;
        if (result.outcomeUnknown) {
          context.pending.receiptState = "unknown";
          throw Object.assign(new Error("操作结果未确认"), { pendingFeedback: true });
        }
        context.pending = null;
        return result;
      } catch (error) {
        if (!error.pendingFeedback) context.pending = null;
        throw error;
      }
    },
  });
  h.edit.deviceId = "device-a";
  vm.runInContext([
    sourceSection("function queuedEditSubmittingAction(", "async function submitMessageEdit("),
    sourceSection("function reportMutationError(", "function acceptedSendItem("),
    sourceSection("function pendingFeedbackReady(", "function clearPendingFeedbackTimer("),
    `function renderSendFeedback(){
      const sendBtn = send, sendStatus = $("#send-status"), approvalArea = $("#approval-area"), id = selectedId, t = thread;
      const backend = isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex");
      const capabilities = { queuedEdit: true, recordDiagnostics: true };
      const state = { sending: Boolean(sending), sendingSubmission: null, selectedScheduledAt: typeof selectedScheduledAt !== "undefined" ? selectedScheduledAt : null };
      const editingMsg = editingMessage, editingQueued = editingQueuedMessage;
      const busySending = busy, busyStopping = stopping, readOnly = threadReadOnly(), closed = false;
      const effectivePrompt = prompt, permissionsBtn = null;
      const sendController = {
        isReceiptSending: () => false,
        isFastWriting: () => Boolean(typeof remoteFastWriting !== "undefined" && remoteFastWriting && typeof remoteFastKey === "function" && remoteFastWriting.key === remoteFastKey()),
      };
      const attachments = { isLoading: composerAttachmentsLoading, snapshot: composerAttachmentSnapshot };
      const hasPendingReceipt = Boolean(pending), getOwnerScope = privateInputScope;
      const convertingStagedImages = false, stagedConversionNote = "", unsupportedFiles = false;
      const fixedThread = false, modelsLoadedAt = 1, currentThreadDisplay = () => thread;
      const receiptSending = sendController.isReceiptSending(active);
      ${sourceSection("    const queuedEditAction = capabilities?.queuedEdit === true", "    prompt.disabled =")}
    }`,
    `function renderComposerPlaceholder(){
      const prompt = $("#prompt"), bgTasks = false;
      const backend = isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex");
      const t = thread ? { ...thread, serviceSide: serviceSideThread() } : { serviceSide: serviceSideThread() };
      const readOnly = threadReadOnly(), claudeNativeQ = backend === "claude" && typeof claudeNativeQueue === "function" && claudeNativeQueue();
      const capabilities = { promptPlaceholder: "给 Codex 发送消息，输入 / 选择命令或 Skill…" };
      const withBackgroundTaskPlaceholder = text => text;
      ${sourceSection("    prompt.placeholder = withBackgroundTaskPlaceholder(", "    const modelId = effectiveModelId();")}
    }`,
  ].join("\n"), context);
  context.updateComposer = () => { context.renderSendFeedback(); context.renderComposerPlaceholder(); };
  context.updateComposer();
  return { ...h, response, send, status };
}


export function compactionRenderer(composerTooltips = null) {
  function element(tag, className = "", text = "") {
    return { tagName: tag, className, ownText: text, children: [], attributes: {},
      classList: { add() {} }, append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute(name, value) { this.attributes[name] = value; },
      get textContent() { return this.ownText + this.children.map(node => node.textContent || "").join(""); },
      set textContent(value) { this.ownText = String(value); this.children = []; },
    };
  }
  const context = { element, icon: () => element("svg"),
    composerTooltips: composerTooltips ? { update() {}, ...composerTooltips } : null,
    button: (text, label, action, className) => {
      const control = element("button", className, text);
      control.setAttribute("title", label);
      control.click = action;
      return control;
    },
    compactionQueueSendReason: () => "", models: [],
    effortLabels: { high: "高", xhigh: "极高", max: "Max" } };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function transcriptModelName(", "function readableToolName("), context);
  return context.renderTranscriptEvent;
}


export function transportClient(fetchResponse) {
  const calls = [];
  const context = {
    URL, Headers, Response, AbortController, DOMException, TextEncoder, performance,
    setTimeout, clearTimeout, setInterval, clearInterval,
    location: new URL("http://127.0.0.1:54321/"),
    document: { hidden: false }, navigator: { onLine: true },
    getAndroidAppInfo: async () => ({}), isAndroidContainer: () => false,
    diagnosticLocation: value => ({ origin: value }), recordDiagnostic: () => {},
    traceDiagnosticRequest: () => ({ response() {}, finish() {} }),
    session: null, pageLeaving: false,
    threadReadOnly: () => false, threadDeletionLocked: () => false, threadDeleted: () => false,
    beginPwaForegroundWork: () => () => {}, currentChannelMeasurements: () => [],
    markMessageChannelUnavailable: () => {}, requireAuthentication: () => {},
    fetch: async (url, options) => {
      const call = { path: new URL(url).pathname, options };
      calls.push(call);
      return fetchResponse(call, calls.length);
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  // 运行完整传输实现及实际 api 消费器；只替换浏览器/网络外部依赖。
  vm.runInContext(channels.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
  vm.runInContext(sourceSection("function threadActionReadOnly(", "function threadReadOnlyMessage(")
    + sourceSection("async function api(", "function promoteReadPriority("), context);
  return { context, calls };
}


export const sidebarPreferenceSource = sourceSection("function restoreSidebarPreferences()", "async function changeSidebar(payload)");


export function recentSidebarHarness({ disk = storage(), showPinned = false } = {}) {
  let document, context;
  class Node {
    constructor(tag, className = "", text = "") {
      Object.assign(this, { tag, className, ownText: text ?? "", children: [], attributes: new Map(),
        dataset: {}, style: {}, disabled: false, hidden: false, isConnected: true, scrollTop: 0 });
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      };
    }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(""); }
    set textContent(value) { this.ownText = value ?? ""; this.children = []; }
    append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
    prepend(...children) { for (const child of children) child.parentElement = this; this.children.unshift(...children); }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null;
      this.children = []; this.ownText = ""; this.append(...children);
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    matches(selector) {
      if (selector === "*") return true;
      if (selector.startsWith(".")) return selector.slice(1).split(".").every(name => this.classList.contains(name));
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      return this.tag === selector;
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      const result = [];
      for (const child of this.children) {
        if (selector.split(",").some(part => child.matches(part.trim()))) result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return { left: 240, top: 80, right: 268, bottom: 108, width: 28, height: 28 }; }
  }
  const element = (tag, className, text) => new Node(tag, className, text);
  const root = element("div", "sidebar-content"); root.id = "sidebar-content";
  const controls = new Map([["#sidebar-content", root], ["#sidebar-view-toggle", element("button")],
    ["#project-select", element("select")]]);
  document = { body: element("body"), getElementById: id =>
    [document.body, ...document.body.querySelectorAll("*")].find(node => node.id === id) || null };
  document.body.append(root); document.activeElement = document.body;
  const now = Date.now();
  const item = (id, title, extra = {}) => ({
    id, title, backend: "codex", instanceId: "codex:local", cwd: "/work/project",
    createdAt: now - 60_000, updatedAt: now - 1_000, ...extra
  });
  const running = item("running", "执行中的会话", { priority: { attentionState: "active", active: true } });
  const pinned = item("pinned", "置顶文件任务", { pinned: true });
  const unread = item("pinned-unread", "置顶未读会话", {
    pinned: true, hasUnreadTurn: true, priority: { attentionState: "unread", active: false } });
  const regular = item("regular", "普通会话");
  const selected = [], renders = [];
  context = vm.createContext({
    document, element, Date, Set, Map, selectedId: "running", thread: { id: "running" },
    session: { device: { id: "device-a", createdAtMs: 1 }, readOnly: false },
    sidebar: { recent: [running, pinned, unread, regular], pinnedThreads: [pinned, unread], projects: [],
      recentPriorityIds: [running.id, unread.id], recentPriorityClearableIds: [],
      preferences: { mode: "list", chats: "updated_at", pinned: "manual", projects: "manual" } },
    sidebarFilters: { mode: null, chats: null, pinned: null, projects: null, showPinned },
    sidebarPreferenceScope: '["device-a",1]',
    sidebarPreferenceStore: createSidebarPreferenceStore({ storage: disk }), connected: true,
    privateInputScope: value => value?.device ? JSON.stringify([value.device.id, value.device.createdAtMs]) : null,
    $: selector => controls.get(selector),
    icon: name => { const node = element("span", "ui-icon"); node.dataset.icon = name; return node; },
    button: (text, label, action, className) => {
      const node = element("button", className, text);
      node.title = label; node.setAttribute("aria-label", label); node.onclick = action; return node;
    },
    renderSessionFilter() {}, syncSideThreadUnread() {}, syncClientUnreadBadge() {}, filterDeletedSidebar() {},
    filterSideThreadSidebar() {}, setSelectOptions() {}, changeCreationProject() {}, newChatProjectOptions: () => [],
    restoreSidebarPreferences() {}, appearance: { projectThreadLimit: 5 }, search: "", enabled: null,
    sessionTypeVisible: item => !context.enabled || context.enabled.has(item.instanceId),
    projectTypeVisible: () => true, collapsed: new Set(), collapsedSidebarSections: new Set(),
    projectVisibleThreadCounts: new Map(), recentLimit: 40,
    threadDeletions: new Map(),
    threadDeletionKey: id => JSON.stringify(["device-a", id]),
    threadDeletionChecks: new Set(), threadDeletionConflict: () => false,
    independentThreadWindowAvailable: () => false, threadOpenInMenu: () => [],
    threadMenuOptions: () => [], bindSidebarRowMenu() {},
    rowMenu: (id, label, options) => Object.assign(element("button", "row-menu-button"), { id, menuOptions: options }),
    priorityClearRequest: null, enabledInstanceIds: () => ["codex:local"],
    loadSidebar: async () => {},
    activePopup: null, fitPopup() {}, renderPopup: () => renders.push(context.activePopup),
    closePopup: () => { context.activePopup = null; },
    togglePopup: trigger => { context.activePopup = { trigger, node: { id: "active-popup" } }; },
    openPopup: trigger => { context.activePopup = { trigger, node: { id: "active-popup" } }; },
    claudeThreadId: id => id.startsWith("claude-"), threadReadOnly: () => true,
    selectThread: async id => { selected.push(id); context.selectedId = id; context.thread = { id }; },
    notice() {}, markVisibleThreadRead() {}, syncWorkspaceSidePanelState() {},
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
  const sections = () => root.children.filter(node => node.classList.contains("section-label"))
    .map(heading => ({ heading, label: heading.querySelector(".section-label-text").textContent,
      body: document.getElementById(heading.querySelector(".section-toggle").getAttribute("aria-controls")) }));
  const section = label => sections().find(section => section.label === label);
  const ids = section => section?.body.querySelectorAll(".thread-row").map(node => node.dataset.threadId) || [];
  const node = id => document.getElementById(id);
  context.renderSidebar();
  return { context, root, sections, section, ids, node, selected, renders, running, pinned, unread, regular, disk };
}

export function loadSidebarStateSources(h) {
  vm.runInContext([
    sourceSection("function forEachSidebarThread(", "function applySidebarThreadTitle("),
    sourceSection("function markSidebarThreadReadLocally(", "function sidebarAttentionState("),
  ].join("\n"), h.context);
}


export function messageImageRefreshHarness() {
  const oldUrl = `/api/images/${"a".repeat(64)}`, newUrl = `/api/images/${"b".repeat(64)}`;
  const source = "C:/workspace/images/default.png", otherSource = "C:/workspace/images/details.png";
  const item = { id: "old-answer", type: "agentMessage", text: "已确认的完整正文",
    remoteItemCompleted: true, remoteImages: [{ source, url: oldUrl }, { source: otherSource, url: oldUrl }] };
  const turn = { id: "old-turn", status: "completed", items: [item], itemsNextCursor: "retained-cursor" };
  const calls = [], h = { oldUrl, newUrl, source, otherSource, item, turn, calls, renders: 0, remembered: 0 };
  const context = vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "image-device", createdAtMs: 1 } }, selectedId: "thread-images",
    selectionVersion: 3, pageLeaving: false, AbortController,
    turns: new Map([[turn.id, turn]]), renderedItems: new Map(),
    itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(), partialItems: new Set(),
    enrichTurnTranscriptEvents: value => value,
    renderMessages: () => ++h.renders, rememberTranscript: () => ++h.remembered,
    api: async (path, payload, id, signal) => {
      calls.push({ path, payload, signal });
      return await h.respond(payload);
    },
  });
  vm.runInContext([
    sourceSection("function privateInputScope(", "function validRelatedThreadId("),
    (sourceSection("function completedIt") + "\n" + sourceSection("function mergeRe", "function mer")),
    (sourceSection("function messageImageOwn", "function sch") + "\n" + sourceSection("async function refreshMe", "function bin")),
  ].join("\n"), context);
  h.context = context;
  h.owner = (imageSource = source) => ({ threadId: context.selectedId, turnId: turn.id, itemId: item.id,
    source: imageSource, scope: context.privateInputScope(context.session), selection: context.selectionVersion });
  h.page = (images = [{ source, url: newUrl }, { source: otherSource, url: newUrl }]) => ({
    ok: true, scope: "items", threadId: "thread-images", turnId: turn.id,
    data: [{ id: item.id, type: item.type, text: "分页中的旧正文不得改写现有内容", remoteImages: images }],
    itemsNextCursor: null
  });
  h.respond = async () => h.page();
  return h;
}


export function independentPromptOptimizationHarness(backend = "claude") {
  const control = { hidden: true, dataset: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; } };
  const prompt = { value: "请整理这段需求", disabled: false, focus() {} }, add = {};
  const calls = [], notices = [], attachments = [{ id: "fixture-image", src: "data:image/png;base64,AQID" }];
  const draftMap = new Map();
  const queuedEditPersistCalls = [];
  const h = { control, prompt, add, calls, notices, attachments, draftMap, queuedEditPersistCalls,
    respond: async () => ({ state: "completed", result: { state: "completed", text: "优化后的需求", totalTokens: 12 } }) };
  let sequence = 0;
  const cloneDraft = value => value ? ({
    text: value.text || "",
    skills: Array.isArray(value.skills) ? value.skills.map(skill => ({ ...skill })) : [],
    attachments: Array.isArray(value.attachments) ? value.attachments.map(item => ({ ...item })) : [],
    quotes: Array.isArray(value.quotes) ? value.quotes.map(item => ({ ...item })) : [],
    goalMode: value.goalMode || null,
    scheduledAtMs: value.scheduledAtMs || null
  }) : { text: "", skills: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null };
  const context = {
    backend, scope: `new:project:${backend}:fixture-a`, readOnly: false,
    session: { device: { id: "device-a" }, serviceConnected: false,
      capabilities: { promptOptimization: true } },
    connected: false, busy: false, stopping: false, pending: null, selectionVersion: 1,
    editingQueuedMessage: null, queuedEdits: new Map(),
    selectedSkills: [{ name: "fixture-skill", path: "/fixtures/skill" }],
    turns: new Map([["turn", { items: [
      { type: "userMessage", text: "先前需求" }, { type: "agentMessage", text: "已有解释" },
    ] }]]),
    $: selector => selector === "#prompt" ? prompt : selector === "#composer-add" ? add : control,
    draftKey: () => context.scope, threadReadOnly: () => context.readOnly,
    privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : ""),
    isClaude: () => context.backend === "claude",
    currentThreadDisplay: () => ({ tokenUsage: null }), contextUsage: () => null,
    compactUsageDescription: () => "", compactCommandAvailable: () => false, compactContext() {},
    claudeCommandSupported: () => false,
    serviceSideThread: () => false, temporarySideThread: () => false,
    goalComposerReason: () => "当前原生会话不提供目标", selectGoalCommand() {},
    deleting: false, composerCanAddImages: () => true, chooseComposerImages() {},
    activePopup: null, renderPopup() {}, closePopup() {}, closeComposerMenus() {},
    currentModelId: () => context.backend === "claude" ? "claude-opus-5-5" : "gpt-fixture",
    randomId: () => `optimize-${++sequence}`, messageCopyText: item => item.text,
    writePromptContent: (node, text) => { node.value = text; }, setPromptSelection() {},
    storedDraft: key => cloneDraft(draftMap.get(key)),
    storeDraft: (key, draft) => { draftMap.set(key, cloneDraft(draft)); },
    rememberDraft: () => {
      if (context.editingQueuedMessage?.state === "editing") {
        context.editingQueuedMessage.text = prompt.value;
        context.editingQueuedMessage.skills = context.selectedSkills.map(skill => ({ ...skill }));
        return;
      }
      if (!context.scope) return;
      draftMap.set(context.scope, cloneDraft({
        text: prompt.value,
        skills: context.selectedSkills,
        attachments: h.attachments
      }));
    },
    persistQueuedEdits: () => { queuedEditPersistCalls.push("session"); },
    persistQueuedEditDraft: async edit => { queuedEditPersistCalls.push(`idb:${edit?.editId || ""}`); },
    notice: (message, error = false) => notices.push({ message, error }), tokenCount: String,
    api: async (path, payload, id) => {
      calls.push({ path, payload: JSON.parse(JSON.stringify(payload)), id });
      if (path === "/api/action/cancelPromptOptimize") return { state: "completed", result: { state: "cancelled" } };
      assert.equal(path, "/api/action/optimizePrompt", "独立优化不能请求会话、模型目录或原生 CLI");
      return h.respond(payload, id);
    },
  };
  nodeVm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  const optStateSrc = remoteSource.moduleText("features/composer/prompt-optimization-state.js")
    .replace(/^\s*export\s+/gm, "");
  nodeVm.runInContext(`(() => {
    ${optStateSrc}
    let awaitingDraftRestore = false;
    let lastBoundDraftKey = draftKey() || "";
    const prompt = $("#prompt"), optimizeBtn = $("#prompt-optimize"), addBtn = $("#composer-add");
    const capabilities = { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true };
    const pane = {
      visible: true,
      get bindingEpoch() { return selectionVersion; },
      get state() { return { turns }; },
      isActiveThread: () => false,
    };
    const state = {
      get selectedSkills() { return selectedSkills; },
      set selectedSkills(v) { selectedSkills = v; },
      get selectedGoal() { return typeof selectedGoal !== "undefined" ? selectedGoal : null; },
      set selectedGoal(v) { selectedGoal = v; },
      get selectedScheduledAt() { return typeof selectedScheduledAt !== "undefined" ? selectedScheduledAt : null; },
      set selectedScheduledAt(v) { selectedScheduledAt = v; },
      get sending() { return busy === true; },
      get stopping() { return stopping === true; },
      compactingSubmit: false,
    };
    const currentThreadId = () => (typeof selectedId !== "undefined" ? selectedId : null);
    const creatingNow = () => (typeof creating !== "undefined" ? creating === true : false);
    const activeThread = () => (typeof thread !== "undefined" ? thread : null);
    const activePaneBackend = () => (typeof backend === "string" && backend ? backend : isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex"));
    const activePaneInstanceId = () => "";
    const currentKey = () => draftKey(), isReadOnly = () => threadReadOnly(), isScopeValid = () => true, isDisposed = () => false;
    const hasPendingReceipt = () => Boolean(pending), promptPlainText = node => node?.value || "";
    const rememberSessionDraft = () => rememberDraft(), focusPromptEndIfAllowed = () => { if (typeof testFocusHook === "function") testFocusHook(); return true; };
    const isAndroidContainer = () => false, matchMedia = () => ({ matches: false });
    const sessionInstanceEnabled = () => true, threadDeletionLocked = () => Boolean(deleting);
    const editingMessage = null, goalComposerIcon = () => ({}), triggerCompaction = () => compactContext();
    const openSchedulePicker = () => (typeof openScheduledMessagePicker === "function" ? openScheduledMessagePicker() : undefined);
    const attachments = {
      canAddLocalInputs: () => typeof composerCanAddLocalInputs === "function" && composerCanAddLocalInputs(),
      chooseLocalInputs: () => (typeof chooseComposerLocalInputs === "function" ? chooseComposerLocalInputs() : undefined),
      canAddImages: () => typeof composerCanAddImages === "function" && composerCanAddImages(),
      chooseImages: () => (typeof chooseComposerImages === "function" ? chooseComposerImages() : undefined),
    };
    const projectSelect = null;
    const compactEntryAvailable = () => compactCommandAvailable();
    ${sourceSection("function canOpenPromptOptimizationSettingsNow() {", "function createSessionSendController(")}
    ${sourceSection("  // ---- 提示词优化 ----", "  optimizeBtn.onclick =")}
    ${sourceSection("  function commandCapabilityContext() {", "  function compactEntryAvailable() {")}
    ${sourceSection("  function compactEntryVisible() {", "  function collectSlashEntriesForQuery(")}
    ${sourceSection("  function syncAddMenuOptions() {", "  addBtn.popupDirection =")}
    globalThis.promptOptimizations = promptOptimizations;
    globalThis.promptOptimizationHosts = promptOptimizationHosts;
    globalThis.testPane = pane;
    globalThis.cancelPromptOptimizationsForThread = cancelPromptOptimizationsForThread;
    globalThis.clearPromptOptimizations = clearPromptOptimizations;
    globalThis.updatePromptOptimization = updateOptimizationButton;
    globalThis.activatePromptOptimization = activateOptimization;
    globalThis.simulateRebind = ({ expectDraftRestore = true } = {}) => {
      const nextKey = currentKey() || "";
      if (expectDraftRestore || nextKey !== lastBoundDraftKey) awaitingDraftRestore = true;
    };
    globalThis.simulateRestoreDraft = (overrideKey = null) => {
      const key = overrideKey || currentKey() || "";
      awaitingDraftRestore = false;
      lastBoundDraftKey = key;
      const saved = storedDraft(key);
      prompt.value = saved.text || "";
      selectedSkills = (saved.skills || []).map(skill => ({ ...skill }));
    };
    globalThis.renderComposerTools = () => {
      const prevCap = session?.capabilities?.scheduledMessages;
      if (typeof scheduledMessagesSupported === "function" && scheduledMessagesSupported() && session?.capabilities) {
        session.capabilities.scheduledMessages = true;
      }
      try { syncAddMenuOptions(); } finally {
        if (session?.capabilities && prevCap === undefined) delete session.capabilities.scheduledMessages;
      }
    };
  })();`, context);
  context.updateComposer = () => { context.renderComposerTools(); context.updatePromptOptimization(); };
  context.updateComposer();
  h.context = context;
  return h;
}

export function installSentMessageDisplayHarness(context) {
  context.restoreUnfinishedQueuedMessageEdit ??= () => false;
  context.sentMessageDisplays ??= new Map();
  context.retiredSendPayloads ??= new WeakSet();
  context.turns ??= new Map();
  vm.runInContext([
    sourceSection("function rememberSendDisplay("),
    (sourceSection("function queueMe", "function queueMe") + "\n" + sourceSection("function reconcileQu", "function app")),
  ].join("\n"), context);
}

export function queueReloadHarness() {
  const timers = new Map(), threadReads = [], historyReads = [], notices = [];
  let timerId = 0;
  const nodes = new Map([
    ["#model-settings", { hidden: true }], ["#thread-title", {}], ["#thread-path", {}],
  ]);
  const context = {
    AbortController, performance, pageLeaving: false, document: { hidden: false },
    selectedId: "main", selectionVersion: 1, foregroundReadGeneration: 0,
    thread: { id: "main", queuedMessages: [{ id: "queued-a", text: "引导消息" }] },
    threadRequest: null, threadReadVersion: 0, threadReadFailed: false,
    tokenUsageVersion: 0, questionVersion: 0, statusVersion: 0, goalVersion: 0, compactionVersion: 0, messageVersion: 0,
    queueVersion: 0, queueSnapshotVersion: null, retiredQueueEpochs: new Set(),
    notifiedQueue: null, notifiedQueueEdits: null, pendingSteer: null,
    connected: true, queuedActionBusy: new Set(), pending: null, busy: false, stopping: false,
    session: { device: { id: "device-a", createdAtMs: 1 } }, recoveryGeneration: 0,
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
    threadDeleted: () => false, threadReadOnly: () => false, compactionLocked: () => false,
    isMissingThreadError: () => false,
    blockingRequestState: () => ({ generation: 0 }),
    queueMessageText: message => message?.text || "", $: selector => nodes.get(selector),
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, refreshTimer: null,
    notice: message => notices.push(message),
    recordDiagnostic() {}, renderMessages() {}, renderQueueArea() {},
    confirmedSendDisplayFor: () => null, reconcileSentMessageDisplays: () => false,
    rememberThreadDisplay() {}, applyRelatedThreadMetadata() {}, mergeBlockingRequestsRead() {},
    replaceTranscriptEvents() {}, refreshTranscriptEvents() {}, syncEditableMessageMetadata() {},
    reconcileCompaction() {}, syncThreadHash() {}, updateComposer() {}, renderApprovals() {},
    loadHistory: async () => { historyReads.push(context.selectedId); },
    api: async (path, _payload, _requestId, signal) => {
      assert.equal(path, "/api/read/thread");
      const read = { ...deferred(), signal }; threadReads.push(read); return read.promise;
    },
    mutate: async (action, payload, options) => {
      assert.equal(action, "steerQueued");
      assert.equal(payload.threadId, "main");
      assert.equal(payload.messageId, "queued-a");
      assert.equal(options.reliable, true);
      return { threadId: "main", turnId: "active-turn", queuedMessages: [] };
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  installSentMessageDisplayHarness(context);
  vm.runInContext([
    (sourceSection("function queueSn", "function queueMessageTex") + "\n" + sourceSection("function reconcileQu", "async functi")),
    sourceSection("async function steerQueuedMessage("),
    sourceSection("async function reloadThr", "function ret"),
    sourceSection("let emptyTurnReload =", "function scheduleSidebarRefresh("),
  ].join("\n"), context);
  const runTimers = () => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id);
      timer.callback();
    }
  };
  const completeRead = index => threadReads[index].resolve({
    thread: { id: "main", title: "会话", cwd: "", queuedMessages: context.thread.queuedMessages },
  });
  return { context, timers, threadReads, historyReads, notices, runTimers, completeRead };
}


export function queuedReceiptHarness({ disk = storage(), refresh = async () => {}, side = null } = {}) {
  disk.removeItem = key => disk.records.delete(key);
  const requests = [], notices = [], refreshes = [], timers = new Map(), clearedDrafts = [];
  const draft = { text: "操作期间保留的普通草稿", skills: [{ name: "skill-a", path: "/skill-a" }],
    attachments: [{ kind: "inline", dataUrl: "data:image/png;base64,AQID" }] };
  const area = { children: [], append(node) { this.children.push(node); } };
  let sequence = 0;
  const context = {
    performance, sessionStorage: disk, session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: {} },
    selectedId: side || "main", thread: { id: side || "main", queuedMessages: [{ id: "queued-a", text: "原队列正文" }] },
    location: { pathname: side ? "/side-thread" : "/", hash: side ? `#thread=${side}` : "" }, URLSearchParams,
    selectionVersion: 1, selectionToken: "selected-a", recoveryGeneration: 0, recoveryScope: null,
    connected: true, busy: false, stopping: false, pending: null, pendingTimer: null, sending: null,
    claudeThreadId: id => typeof id === "string" && id.startsWith("claude-"),
    antigravityThreadId: id => typeof id === "string" && id.startsWith("agy-"),
    queuedActionBusy: new Set(), queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit"]),
    pendingSteer: null, turns: new Map(), queueVersion: 0, goalVersion: 0, submittedDrafts: new Map(),
    goalComposerRecoveries: new Map(), editingMessage: null,
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
    goalComposerAction: () => false, goalComposerStorageRecord: value => value,
    hydrateGoalComposerRecord: value => value, validSkillSelection: () => true,
    threadReadOnly: () => false, compactionLocked: () => false, isActiveThread: () => true,
    randomId: () => `queue-receipt-${++sequence}`, snapshotDraft: () => draft,
    recoveryStorageMessage: error => error.message,
    recoveryStore: { activate: async () => {}, put: async () => {}, remove: async () => {} },
    clearSubmittedDraft: (...args) => { clearedDrafts.push(args); draft.text = ""; },
    setTimeout(callback, delay) { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    api: (path, payload, requestId) => {
      const response = deferred(); requests.push({ path, payload, requestId, ...response }); return response.promise;
    },
    queueMessageText: message => message?.text || "",
    queueSnapshotIsVersioned: value => Number.isInteger(value?.queueRevision),
    applyQueueSnapshot: (id, messages) => {
      if (id !== context.selectedId) return false;
      context.thread.queuedMessages = messages; ++context.queueVersion; return true;
    },
    reloadThread: () => { refreshes.push("thread"); return refresh(); },
    reloadQueue: () => { refreshes.push("queue"); return refresh(); },
    scheduleReload: () => { refreshes.push("scheduleReload"); },
    notice: (message, error) => notices.push({ message, error }),
    updateComposer() {}, renderMessages() {}, renderQueueArea() {}, recordDiagnostic() {},
    $: () => area,
    element: (_tag, _className, text) => ({ text, children: [], append(node) { this.children.push(node); } }),
    button: (label, aria, action) => ({ label, aria, action }),
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  installSentMessageDisplayHarness(context);
  vm.runInContext([
    sourceSection("function threadActionReadOnly(", "function threadReadOnlyMessage("),
    sourceSection("function pendingFeedbackReady(", "function clearPendingFeedbackTimer("),
    sourceSection("function savePen"),
    (sourceSection("function ordinar", "function rem") + "\n" + sourceSection("async function recoverFa", "function res")),
    (sourceSection("async function mutat", "async functi") + "\n" + sourceSection("function reportM", "function acc")),
    sourceSection("async function resolvePending("),
    sourceSection("function confirmQueuedSteerDisplay(", "function renderQueuedMessages("),
    sourceSection("async function removeQueuedMessage("),
    `function stopGeneration() {
      const pane = {
        bindingEpoch: selectionVersion,
        streamKeyPrefix: "",
        isActiveThread: () => isActiveThread(),
        reloadThread: () => reloadThread(),
      };
      const state = {
        get sending() { return Boolean(sending); },
        get stopping() { return stopping; },
        set stopping(v) { stopping = v; },
      };
      const currentThreadId = () => selectedId, activeThread = () => thread, isReadOnly = () => threadReadOnly();
      const threadDeletionLocked = () => false;
      const activePaneBackend = () => (claudeThreadId(selectedId) ? "claude" : antigravityThreadId(selectedId) ? "antigravity" : "codex");
      const isScopeValid = () => true, isDisposed = () => false;
      ${sourceSection("  async function stopSessionGeneration() {", "  function canRetryFailedTurn(")}
      return stopSessionGeneration();
    }`,
    `function renderPending() {
      const stage = $("#pending-area");
      const id = selectedId, backend = claudeThreadId(id) ? "claude" : antigravityThreadId(id) ? "antigravity" : "codex";
      const activePaneBackend = () => backend;
      const scope = privateInputScope(session);
      const capabilities = { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true };
      const state = { sending: Boolean(sending), sendingPayload: sending?.payload || null };
      const getPendingReceipt = () => pending;
      const createButton = ({ label, accessibleLabel, onClick }) => button(label, accessibleLabel, onClick);
      const isDisposed = () => false, currentThreadId = () => selectedId;
      const pane = { reloadThread: () => reloadThread(), reloadQueue: () => reloadQueue(), scheduleMessages() {} };
      const claudeGiveUpDelayMs = 60_000;
      ${sourceSection("    const receipt = typeof getPendingReceipt === \"function\"", "    // 失败输入恢复横幅")}
    }`,
  ].join("\n"), context);
  vm.runInContext(`${sourceSection("function restoreStor", "function sav")}\nrestoreStoredPending();`, context);
  const receipt = (index, state, result = {}) => requests[index].resolve({
    requestId: requests[index].requestId || context.pending?.id, state, result,
  });
  const completed = index => receipt(index, "completed", {
    ok: true, threadId: "main", messageId: "queued-a", turnId: "active-turn",
    queueEpoch: "current", queueRevision: 2, queuedMessages: [],
  });
  const invoke = action => action === "steerQueued"
    ? context.steerQueuedMessage("main", "queued-a")
    : action === "pauseQueued"
      ? context.pauseQueuedMessage("main", "queued-a")
      : action === "resumeQueued"
        ? context.resumeQueuedMessage("main", "queued-a")
        : context.removeQueuedMessage("main", "queued-a");
  return { context, requests, notices, refreshes, timers, draft, area, disk, clearedDrafts, receipt, completed, invoke };
}


export function lifecycle() {
  const reads = [], refreshes = [];
  const pendingWrite = new AbortController();
  const context = {
    AbortController, DOMException, clearTimeout,
    clearPendingFeedbackTimer() {},
    session: { device: { id: "device-a" } },
    selectedId: "thread-a", selectionVersion: 1, threadReadVersion: 0,
    foregroundReadGeneration: 0, pageLeaving: false, document: { hidden: false },
    historyRequest: null, threadRequest: null, refreshRequest: null, sidebarRequest: null,
    selectionController: null, historyController: null,
    historyLoading: false, historyLoadingTurnId: null, historyLoadingOlder: false,
    refreshTimer: null, sidebarTimer: null, transcriptChecking: false,
    threadDeleted: () => false, syncHistoryButtons: () => {},
    pending: { id: "original-write", state: "unknown", controller: pendingWrite },
    drafts: new Map([["thread-a", "保留原草稿"]]),
    turns: new Map([["turn-a", { id: "turn-a", text: "保留已显示内容" }]]),
    readHistoryPage: async (_older, _version, _items, generation) => {
      const job = { ...deferred(), generation, controller: new AbortController() };
      reads.push(job); context.historyController = job.controller;
      await job.promise;
    },
    loadSidebar: async () => {},
    reloadThread: async () => {
      const job = deferred(); refreshes.push(job); await job.promise;
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    sourceSection("async function refreshAl", "function rec"),
    sourceSection("function retireForegroundReads(", "function suspendPage("),
  ].join("\n"), context);
  return { context, reads, refreshes, pendingWrite };
}


export function sendRecoveryHarness() {
  const actions = [], draftRemovals = [], notices = [], reads = [];
  const prompt = { value: "专用测试草稿" }, originalText = prompt.value;
  let nextId = 0;
  const context = {
    TextEncoder, clearTimeout, session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: {} },
    selectedId: "main", thread: { id: "main" }, selectionVersion: 1, selectionToken: "selection-a",
    recoveryScope: '["device-a",1]', recoveryGeneration: 0, connected: true, creating: false,
    busy: false, stopping: false, pending: null, sending: null, pendingSendRequest: null,
    editingQueuedMessage: null, editingMessage: null, goalEditPending: null, pendingTimer: null,
    selectedSkills: [], selectedGoal: null, selectedModel: "", selectedEffort: "", goalVersion: 0, queueVersion: 0,
    snapshotDraft: () => ({ text: prompt.value, skills: [], attachments: [], goalMode: null }),
    storedDraft: key => ({ text: context.drafts.get(key) || "", skills: [], attachments: [], goalMode: null }),
    threadDeletionLocked: () => false, threadDeleted: () => false, threadReadOnly: () => false,
    composerAttachmentsLoading: () => false, composerAttachmentsPayload: () => [], goalPrefix: () => null,
    composerPrompt: text => text, compactionLocked: () => false, rememberedNewChatModel: () => null,
    codexCreationDefaultsState: null, loadModels: async () => [],
    isActiveThread: () => false,
    randomId: () => `send-${++nextId}`, goalComposerAction: () => false, updateComposer() {},
    recoveryStore: { activate: async () => {}, put: async () => {}, remove: async () => {}, clear: async () => {} },
    savePending: value => { context.pending = value; }, clearPendingFeedbackTimer() {},
    api: async (path, payload, requestId) => {
      const result = deferred(); actions.push({ path, payload, requestId, ...result }); return result.promise;
    },
    applyQueuedSendResult: () => false, sameSkills: () => true, persistSmallInputRecoveries() {},
    rememberSendDisplay: () => null, finishSendDisplay() {},
    persistInputDraft: (key, remove) => {
      draftRemovals.push({ key, remove, scope: context.recoveryScope }); return Promise.resolve();
    },
    notice: message => notices.push(message), loadSidebar: async () => { reads.push("sidebar"); },
    reloadThread: async () => { reads.push("thread"); }, resetRelatedSessions() {}, clearReadViews: async () => {},
    transcriptCache: { clear() {} }, threadDeletionStorageKey: "deletions",
    sessionStorage: { getItem: () => null, removeItem() {} },
    clearComposerAttachments() {}, renderSelectedSkills() {}, $: () => prompt,
  };
  for (const name of ["drafts", "skillDrafts", "attachmentDrafts", "goalDrafts", "draftWrites",
    "failedInputRecoveries", "goalComposerRecoveries", "submittedDrafts", "queuedEdits", "questionDrafts",
    "questionReplyReceipts", "questionReceiptChecks", "compactions", "blockingRequestStates", "approvalReplies",
    "approvalDrafts", "threadDeletions", "sentMessageDisplays"]) context[name] = new Map();
  context.drafts.set("main", originalText);
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    sourceSection("function threadActionReadOnly(", "function threadReadOnlyMessage("),
    sourceSection("function privateInputScope(", "function validRelatedThreadId("),
    sourceSection("function clearPrivateInputs(", "async function restorePrivateInputs("),
    sourceSection("function deleteDraft(", "function inputDraftEmpty("),
    (sourceSection("function mat") + "\n" + sourceSection("function clearSu")),
    (sourceSection("async function mutat", "async functi") + "\n" + sourceSection("function reportM", "function acc")),
    `async function sendMessage() {
      const prompt = $("#prompt");
      const _proj = $("#project-select");
      const projectSelect = _proj && _proj !== prompt ? _proj : null;
      const _perm = $("#permission-button");
      const permissionsBtn = _perm && _perm !== prompt ? _perm : null;
      const capabilities = { allowCreating: true, fixedThread: false, queuedEdit: true, allowEdit: true, fullGoalControls: true, recordDiagnostics: true };
      const state = {
        get selectedSkills() { return selectedSkills; },
        set selectedSkills(v) { selectedSkills = v; },
        get selectedGoal() { return selectedGoal; },
        set selectedGoal(v) { selectedGoal = v; },
        get selectedScheduledAt() { return typeof selectedScheduledAt !== "undefined" ? selectedScheduledAt : null; },
        set selectedScheduledAt(v) { if (typeof setSelectedScheduledAt === "function") setSelectedScheduledAt(v); else selectedScheduledAt = v; },
        get selectedModel() { return selectedModel; },
        set selectedModel(v) { selectedModel = v; },
        get selectedEffort() { return selectedEffort; },
        set selectedEffort(v) { selectedEffort = v; },
        get modelChoiceVersion() { return typeof modelChoiceVersion !== "undefined" ? modelChoiceVersion : 0; },
        set modelChoiceVersion(v) { modelChoiceVersion = v; },
        get sending() { return busy === true; },
        set sending(v) { if (typeof setBusy === "function") setBusy(v); else busy = v; },
        get stopping() { return stopping === true; },
        set stopping(v) { if (typeof setStopping === "function") setStopping(v); else stopping = v; },
        get sendingSubmission() { return sending; },
        set sendingSubmission(v) { if (typeof setSending === "function") setSending(v); else sending = v; },
        sendingPayload: null,
      };
      const pane = {
        get bindingEpoch() { return selectionVersion; },
        get bindingToken() { return selectionToken; },
        get state() {
          return {
            get thread() { return thread; },
            set thread(v) { thread = v; },
            get turns() { return typeof turns !== "undefined" ? turns : new Map(); },
            get goalVersion() { return goalVersion; },
            get queueVersion() { return queueVersion; },
            set queueVersion(v) { queueVersion = v; },
            set notifiedQueue(v) { notifiedQueue = v; },
            set notifiedQueueEdits(v) { notifiedQueueEdits = v; },
            set notifiedQueueRevision(v) { notifiedQueueRevision = v; },
          };
        },
        isActiveThread: () => isActiveThread(),
        reloadThread: () => reloadThread(),
        scheduleMessages: () => { if (typeof renderMessages === "function") renderMessages(); },
        syncLiveStore() {},
        renderQueueArea() {},
      };
      const attachments = {
        snapshot: () => snapshotDraft().attachments || [],
        imagesPayload: () => composerAttachmentsPayload(),
        localInputsPayload: () => (typeof composerLocalInputsPayload === "function" ? composerLocalInputsPayload() : []),
        isLoading: () => composerAttachmentsLoading(),
        stagedImageConversionNote: () => (typeof composerStagedImageConversionNote === "function" ? composerStagedImageConversionNote() : ""),
      };
      const currentThreadId = () => selectedId;
      const creatingNow = () => creating === true;
      const activeThread = () => thread;
      const activePaneBackend = () => (typeof activeBackend === "function" ? activeBackend() : (typeof isClaude === "function" && isClaude() ? "claude" : "codex"));
      const activePaneInstanceId = () => (typeof activeInstanceId === "function" ? activeInstanceId() : "");
      const isReadOnly = () => threadReadOnly(), isScopeValid = () => true, isDisposed = () => false;
      const isFastWritingNow = () => Boolean(typeof remoteFastWriting !== "undefined" && remoteFastWriting && typeof remoteFastKey === "function" && remoteFastWriting.key === remoteFastKey());
      const computeFastState = () => ({ supported: remoteFastState?.supported === true });
      const hasPendingReceipt = () => Boolean(pending);
      const effectiveModelId = () => (typeof currentModelId === "function" ? currentModelId() : selectedModel || "");
      const effectiveEffort = () => (typeof currentEffort === "function" ? currentEffort() : selectedEffort || "");
      const draftSnapshot = () => snapshotDraft();
      const syncSelectedSkillsFromPrompt = () => {};
      let optimizing = null;
      const clearSessionSubmittedInput = (payload, options) => clearSubmittedDraft(payload, options);
      const renderPendingArea = () => {};
      const clearThreadInlineError = () => {};
      const setThreadInlineError = () => {};
      const compactionQueueSendReason = () => "";
      const resolveGoalComposerBlockReason = () => (typeof goalComposerReason === "function" ? goalComposerReason() : "");
      const antigravityUnsupportedGoalControl = () => false;
      const prepareClaudeProjectCreation = typeof globalThis.prepareClaudeProjectCreation === "function"
        ? globalThis.prepareClaudeProjectCreation
        : async () => true;
      const beginSendTiming = typeof globalThis.beginSendTiming === "function"
        ? globalThis.beginSendTiming
        : () => ({ now: () => 0, setContext() {}, markStage() {}, markAccepted() {}, markVisible() {}, flush() {} });
      const selectedDraftFast = typeof globalThis.selectedDraftFast === "boolean" ? globalThis.selectedDraftFast : false;
      const remoteFastState = typeof globalThis.remoteFastState !== "undefined" ? globalThis.remoteFastState : null;
      const newAntigravityPermissionMode = typeof globalThis.newAntigravityPermissionMode === "function" ? globalThis.newAntigravityPermissionMode : () => "";
      const newClaudePermissionMode = typeof globalThis.newClaudePermissionMode === "function" ? globalThis.newClaudePermissionMode : () => "";
      const newCodexPermissionMode = typeof globalThis.newCodexPermissionMode === "function" ? globalThis.newCodexPermissionMode : () => "";
      const instancePermissionCatalogs = typeof globalThis.instancePermissionCatalogs !== "undefined" ? globalThis.instancePermissionCatalogs : new Map();
      const loadInstancePermissionCatalog = typeof globalThis.loadInstancePermissionCatalog === "function" ? globalThis.loadInstancePermissionCatalog : async () => {};
      const codexCreationDefaultsKey = typeof globalThis.codexCreationDefaultsKey === "function" ? globalThis.codexCreationDefaultsKey : () => "";
      const loadCodexCreationDefaults = typeof globalThis.loadCodexCreationDefaults === "function" ? globalThis.loadCodexCreationDefaults : async () => {};
      const rememberedNewChatSettings = typeof globalThis.rememberedNewChatSettings === "function" ? globalThis.rememberedNewChatSettings : () => ({});
      const newChatPreferenceScope = typeof globalThis.newChatPreferenceScope === "function" ? globalThis.newChatPreferenceScope : () => "";
      const sessionInstanceEnabled = typeof globalThis.sessionInstanceEnabled === "function" ? globalThis.sessionInstanceEnabled : () => true;
      const isQueuedSendResult = typeof globalThis.isQueuedSendResult === "function"
        ? globalThis.isQueuedSendResult
        : result => result?.queued === true || result?.deliveryState === "queued" || result?.queueSyncPending === true;
      const confirmSendDisplay = typeof globalThis.confirmSendDisplay === "function" ? globalThis.confirmSendDisplay : () => {};
      const currentScope = () => privateInputScope(session);
      const loadScheduledMessages = async () => {};
      const submitScheduledMessage = typeof globalThis.submitScheduledMessage === "function" ? globalThis.submitScheduledMessage : async () => {};
      ${sourceSection("  async function sendSessionMessage() {", "  async function stopSessionGeneration() {")}
      return await sendSessionMessage();
    }`,
  ].join("\n"), context);
  const complete = index => actions[index].resolve({
    requestId: actions[index].requestId, state: "completed", result: { ok: true, threadId: "main" },
  });
  return { context, actions, draftRemovals, notices, reads, prompt, originalText, complete };
}


// 用户反馈：切换会话后，旧消息只剩提问、被补到正文末尾或执行中轮次之前。
export function sentDisplayWindowHarness() {
  const context = vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "main", privateInputScope: () => "scope",
  });
  installSentMessageDisplayHarness(context);
  vm.runInContext(sourceSection("function queueMessageTex"), context);
  const user = (id, clientId, text, extra = {}) => ({ id: `${id}-user`, type: "userMessage", clientId,
    content: [{ type: "text", text }], ...extra });
  const turn = (id, clientId, text, status = "completed") => ({ id, status, items: [
    user(id, clientId, text), { id: `${id}-reply`, type: "agentMessage", text: `${text}的回复` }] });
  const texts = () => Array.from(context.withSentMessageDisplays().flatMap(item => item.items)
    .filter(item => item.type === "userMessage"), item => item.content[0].text);
  return { context, user, turn, texts };
}


export function sideCreationNavigationHarness() {
  const creationReply = deferred(), writes = [], menuChanges = [], preparedStates = [], notices = [];
  const disk = storage(), listeners = [], location = new URL("https://remote.test/#thread=main");
  disk.removeItem = key => disk.records.delete(key);
  const node = (tag, className = "", text = "") => ({
    tag, className, textContent: text, children: [], inert: false,
    classList: { add() {}, remove() {} }, setAttribute() {}, focus() {}, getBoundingClientRect: () => ({}),
    append(...children) {
      for (const child of children) { this.children.push(child); child.parent = this; }
    },
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); },
    replaceChildren(...children) { this.children = children; },
  });
  const body = node("body"), workspace = node("main"), prompt = { value: "M 的未发送草稿", disabled: false, focus() {} };
  const nodes = new Map([
    [".workspace", workspace], ["#prompt", prompt], ["#messages", node("section")],
    ["#project-select", { value: "" }],
    ["#project-select-slot", {}], ["#thread-title", {}], ["#thread-path", {}], ["#model-settings", { hidden: true }],
  ]);
  const historyEntries = [{ state: { keep: { source: "unrelated" }, position: 4 }, url: location.href }];
  let position = 0, backCalls = 0, sequence = 0, attachments = [{ name: "main.png" }], sidebarOpen = false;
  const history = {
    get state() { return historyEntries[position].state; },
    pushState(state, _title, url) {
      location.href = new URL(url, location.href).href;
      historyEntries.splice(++position, Infinity, { state: structuredClone(state), url: location.href });
    },
    replaceState(state, _title, url) {
      location.href = new URL(url, location.href).href;
      historyEntries[position] = { state: structuredClone(state), url: location.href };
    },
    back() {
      backCalls++;
      if (!position) return;
      location.href = historyEntries[--position].url;
      for (const listener of listeners) listener({ state: history.state });
    },
  };
  const context = {
    URLSearchParams, AbortController, clearTimeout, setTimeout, location, history, sessionStorage: disk,
    session: { device: { id: "creation-device", createdAtMs: 1 },
      capabilities: { serviceSideThreads: true, serviceSubagents: true } },
    selectedId: "main", selectionVersion: 1, selectionToken: "main-selection",
    relatedSelectionVersion: 0, relatedNavigationOwner: "current-page", relatedSessionView: null,
    relatedThreadViews: new Map(), relatedThreadOperations: new Map(), sideCreationView: null,
    sideCreationHistoryKey: "creation", relatedHistoryKey: "related", conversationHistoryKey: "position",
    relatedOperationStorageKey: "operations", relatedReturnTranscript: null, relatedExitTransition: null,
    relatedBackPending: false, relatedMenuTimer: null, relatedOperationTimer: null,
    thread: { id: "main", title: "M" }, creating: false, connected: true, pageLeaving: false,
    permissionWrites: new Map(), currentModelId: () => context.thread?.model || "",
    currentEffort: () => context.thread?.reasoningEffort || "",
    historyInitialized: true, historyLoading: false, selectionController: null, historyCursor: null,
    threadRequest: null, historyRequest: null, threadReadFailed: false, latestHistoryReadFailed: false,
    transcriptChecking: false, historyError: "", sideThreadExpired: () => false,
    turns: new Map(), transcriptEvents: new Map(), threadReadVersion: 0,
    tokenUsageVersion: 0, statusVersion: 0, questionVersion: 0, goalVersion: 0, compactionVersion: 0, queueVersion: 0, messageVersion: 0,
    drafts: new Map([["other", "C 的原有草稿"]]),
    skillDrafts: new Map([["other", [{ name: "C-skill", path: "/C/SKILL.md" }]]]),
    attachmentDrafts: new Map([["other", [{ name: "other.png" }]]]), goalDrafts: new Map(),
    selectedSkills: [{ name: "M-skill", path: "/M/SKILL.md" }], selectedGoal: null,
    editingQueuedMessage: null, editingMessage: null, pendingSteer: null,
    readScope: null, sidebar: null, sessionTools: null, recoveryErrorSilenceDepth: 0,
    initialAuthenticationRequired: false, pendingNotificationOpen: null, showConversationPage() {},
    document: { body, hidden: false, querySelectorAll: () => [] },
    window: { addEventListener: (_name, listener) => listeners.push(listener) },
    matchMedia: () => ({ matches: true }), $: selector => nodes.get(selector),
    element: node, button: (_text, _label, action) => Object.assign(node("button"), { action }),
    randomId: () => `operation-${++sequence}`,
    composerAttachmentSnapshot: () => structuredClone(attachments),
    setComposerAttachments: value => { attachments = structuredClone(value); },
    syncSelectedSkillsFromPrompt() {}, renderSelectedSkills() {}, persistInputDraft: async () => {},
    sameSkills: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    threadDeleted: () => false, finishRelatedSessionExit() {}, stopGoalLiveTimer() {}, cancelMessageEdit() {},
    closePopup() {}, closeComposerMenus() {}, closeMobileSidebar() { sidebarOpen = false; }, rememberTranscript() {},
    settleSentMessageDisplays() {},
    setSelectValue: (control, value) => { control.value = value; },
    draftKey: () => context.selectedId || "$new:",
    resetMessages() {}, resetComposerOptions() {}, restoreQueuedMessageEdit() {}, renderApprovals() {},
    restoreTranscript: () => null, historyPlaceholder: () => node("p"), currentThreadDisplay: () => context.thread,
    rememberReadingPosition() {}, renderSidebar() {}, rememberThreadDisplay() {},
    mergeBlockingRequestsRead() {}, applyQueueRead() {}, reconcileCompaction() {}, renderMessages() {},
    blockingRequestState: () => ({ generation: 0 }), loadHistory: async () => {},
    applyRelatedThreadMetadata() {}, replaceTranscriptEvents() {}, refreshTranscriptEvents() {},
    currentCompaction: () => null, syncEditableMessageMetadata() {}, scheduleMessages() {},
    isActiveThread: () => false, markVisibleThreadRead: async () => {},
    requestSideComposerFocus() {}, syncRequestedSideInput: () => prompt.focus(),
    sessionMenuIsOpen: () => false, notice: message => notices.push(message),
    sessionMenu: {
      isOpen: () => false, isSuspended: () => false, close() {}, resume() {},
      updateSideThread: (parent, item) => menuChanges.push({ parent, item }),
    },
    syncRelatedSessionLayout() {
      if (context.relatedSessionView?.threadId === "created-side")
        preparedStates.push({ view: context.sideCreationView, inert: workspace.inert });
    },
    updateComposer() { prompt.disabled = context.threadReadOnly(); },
    mutate: async (action, payload, options) => {
      writes.push({ action, payload, options });
      return await creationReply.promise;
    },
    api: async (path, payload) => {
      assert.equal(path, "/api/read/thread");
      return { thread: { id: payload.threadId, title: payload.threadId, requests: [], transcriptEvents: [] } };
    },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    sourceSection("function snapshotDraft()", "function inputDraftEmpty("),
    sourceSection("function pri", "function isA"),
    sourceSection("function rememberRelatedView(", "function syncRelatedSessionLayout("),
    sourceSection("function conversationHis", "function sto"),
    sourceSection("async function openRelatedThread(", "function updateSideCreationStatus("),
    (sourceSection("function updateSideC", "function ren") + "\n" + sourceSection("function persistRela")),
    (sourceSection("function rememberDra", "function persistQueuedEdits(") + "\n" + sourceSection("function restoreDraf", "function res")),
    sourceSection("function filterSideThreadSidebar", "function res"),
    (sourceSection("async function selec", "function sho") + "\n" + sourceSection("function syncThr", "function syn")),
    sourceSection("function syncNewChatHash()", "function welcomeNode()"),
    sourceSection("function showWel", "function sel"),
    ((sourceSection("function selectedThreadP", "function syn") + "\n" + sourceSection("async function startNewChat", "async functi")) + (sourceSection("function mergeIn", "function set") + "\n" + sourceSection("function clientUnreadBad", "async function l") + "\n" + sourceSection("function clientUnreadThr", "function sid"))),
    sourceSection("function selectedThreadR"),
    sourceSection("function closeDialogsForNotification()", "function drainPendingNotificationOpen("),
    sourceSection('window.addEventListener("popstate", event => {\n    const target =', "\n}\n"),
    sourceSection('window.addEventListener("popstate", event => {\n    if (!session) return;', "\n}\n"),
  ].join("\n"), context);
  const result = { ok: true, parentThreadId: "main", threadId: "created-side",
    thread: { id: "created-side", title: "S", viewKind: "side", sideHistoryVersion: 1, parentThreadId: "main" } };
  const start = () => {
    const promise = context.runRelatedOperation("createSideThread");
    const record = [...context.relatedThreadOperations.values()][0], view = context.sideCreationView;
    return { promise, record, view };
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { context, workspace, prompt, body, historyEntries, writes, menuChanges, preparedStates, notices,
    disk, start, settle, get backCalls() { return backCalls; },
    openSidebar: () => { sidebarOpen = true; }, isSidebarOpen: () => sidebarOpen,
    async complete(operation) { creationReply.resolve(result); await operation.promise; await settle(); } };
}


export function sharedOrdinaryDraftHarness(initial = null) {
  const empty = () => ({ text: "", skills: [], attachments: [], goalMode: null });
  const disk = new Map(initial ? [["main", structuredClone(initial)]] : []), writes = [];
  const scope = '["shared-device",1]';
  const page = (name, loadedDraft = null) => {
    const loaded = structuredClone(loadedDraft || empty()), prompt = { value: loaded.text, querySelector: () => null };
    const context = {
      selectedId: "main", creating: false, creationProject: "", session: { device: { id: "shared-device", createdAtMs: 1 } },
      recoveryScope: scope, recoveryGeneration: 0, draftStorageError: "", draftWrites: new Map(),
      drafts: new Map(), skillDrafts: new Map(), attachmentDrafts: new Map(), goalDrafts: new Map(),
      selectedSkills: loaded.skills, selectedGoal: loaded.goalMode, currentAttachments: loaded.attachments,
      editingQueuedMessage: null, pageLeaving: false, stream: null, streamRetry: null, sessionMenu: null,
      queuedEdits: new Map(), threadEphemeralState: () => false,
      $: () => prompt, clearTimeout, randomId: () => `${name}-changed-goal`,
      composerAttachmentSnapshot: () => context.currentAttachments.map(image => ({ ...image })),
      syncSelectedSkillsFromPrompt() {}, forgetPromptCanonicalText() {}, syncPromptTrailingBreak() {},
      updateComposer() {}, closeSkillMenu() {}, updateSkillMenu: async () => {}, skillIndex: 0,
      stopActivityTimer() {}, stopGoalLiveTimer() {}, finishQueueDrag() {}, stopRelatedSessionTimers() {},
      rememberTranscript() {}, rememberReadingPosition() {}, closeContextUsageTip() {}, retireForegroundReads() {},
      stopCatalogRefresh() {}, stopConnectionPoll() {}, cancelConnectionProbe() {},
      stopClientUnreadBadgePolling() {},
      notice() { assert.fail("内存恢复存储不应报错"); },
      recoveryStorageMessage: error => error.message,
      recoveryStore: {
        async put(owner, records) {
          assert.equal(owner, scope);
          for (const record of records) {
            assert.ok(["draft", "queue-edit"].includes(record.kind));
            const value = structuredClone(record.value);
            disk.set(record.kind === "queue-edit" ? `$queue-edit:${record.id}` : record.id, value);
            writes.push({ page: name, kind: record.kind, value });
          }
        },
        async remove(owner, kind, key) {
          assert.equal(owner, scope); assert.ok(["draft", "queue-edit"].includes(kind));
          disk.delete(kind === "queue-edit" ? `$queue-edit:${key}` : key);
          writes.push({ page: name, kind: kind === "draft" ? "remove" : "remove-queue-edit" });
        },
      },
    };
    if (loadedDraft) {
      context.drafts.set("main", loaded.text); context.skillDrafts.set("main", loaded.skills);
      context.attachmentDrafts.set("main", loaded.attachments);
      if (loaded.goalMode) context.goalDrafts.set("main", loaded.goalMode);
    }
    vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
    vm.runInContext([
      sourceSection("const skillIdentity =", "const skillNodeKey ="),
      sourceSection("function sna", "function res"),
      sourceSection("function rememberDra", "function per"),
      `function handlePromptInput(event, options) {
        const prompt = $("#prompt");
        const sendController = { rememberDraft: () => rememberDraft() };
        const updateSessionComposer = opts => updateComposer(opts);
        const menuController = { closeSkillMenu: () => closeSkillMenu(), updateSkillMenu: () => updateSkillMenu(), closeFileMentionMenu: () => {}, updateFileMentionMenu: () => {} };
        const document = typeof globalThis.document !== "undefined" ? globalThis.document : { activeElement: null };
        ${sourceSection("  function handleSessionPromptInput(", "  form.onsubmit = async event => {")}
        return handleSessionPromptInput(event, options);
      }`,
      (sourceSection("function suspendPage", "async functi") + "\n" + sourceSection("function recordR")),
    ].join("\n"), context);
    const settled = () => Promise.all([...context.draftWrites.values()].map(write => write.promise));
    const input = async value => {
      prompt.value = value;
      context.handlePromptInput({ inputType: "insertText" });
      await settled();
    };
    return { context, prompt, input, settled };
  };
  return { disk, writes, page, empty };
}


export function threadDisplayCacheHarness(existing = null) {
  const persisted = [];
  const context = existing || vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "display-device", createdAtMs: 1 } },
    selectedId: "main", thread: null, relatedSessionView: null, recentHistoryPage: null,
    relatedThreadViews: new Map(), normalizeRelatedView: () => null,
    privateInputScope: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    validRelatedThreadId: value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value),
    threadDeleted: () => false,
  });
  Object.assign(context, {
    sentMessageDisplays: new Map(), reconcileSentMessageDisplays: () => false,
    threadDisplays: new Map(), contextUsage: () => null, syncRelatedModelDisplay() {},
    readCache: { put: async (scope, kind, id, value) => {
      persisted.push({ scope, kind, id, value: structuredClone(value) });
    } },
  });
  context.recentHistoryPage ??= null;
  context.notifiedQueue ??= null;
  context.notifiedQueueEdits ??= null;
  context.discardPersistentThreadDisplay ||= () => {};
  if (!Object.hasOwn(context, "readScope")) context.readScope = context.privateInputScope(context.session);
  vm.runInContext([
    sourceSection("function threadEphemeralState(", "function discardPersistentThreadDisplay("),
    sourceSection("function persistentT", "function own"),
    sourceSection("function rememberThr", "async functi"),
    sourceSection("function queueSnapshotIsVersioned(", "function queueMessageIdentity("),
  ].join("\n"), context);
  return { context, persisted };
}


export function cachedControlsHarness(existing = null) {
  const { context, persisted } = threadDisplayCacheHarness(existing);
  const element = (tag, className = "", text = "") => ({
    tag, className, text, dataset: {}, attributes: {}, children: [], hidden: false,
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this.attributes[key] = value; },
    get firstElementChild() { return this.children[0] || null; },
    querySelectorAll(selector) {
      const className = selector.slice(1);
      return this.children.flatMap(child => [
        ...(child.className?.split(" ").includes(className) ? [child] : []),
        ...(child.querySelectorAll?.(selector) || []),
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  });
  const goal = element("section"), queue = element("section");
  Object.assign(context, {
    element, icon: name => element("svg", name),
    button: (text, label, action, className) => Object.assign(element("button", className, text), { action }),
    $: (selector, root) => root ? root.querySelector(selector)
      : selector === "#goal-area" ? goal : selector === "#queued-area" ? queue : null,
    threadReadOnly: () => false, connected: true, busy: false, stopping: false, pending: null,
    queuedActionBusy: new Set(), editingQueuedMessage: null, editingMessage: null, queueReorder: null,
    queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]),
    queueDrag: null, queuedEditCheckVersion: 0, compactionLocked: () => false,
    goalEditPending: null, goalEditDraft: null, renderGoalEditor() {}, updateGoalLiveView() {}, stopGoalLiveTimer() {},
    syncPendingFeedbackTimer() {}, pendingFeedbackReady: () => true,
    editableGoalStatuses: ["active", "paused", "blocked", "budgetLimited", "usageLimited"],
    queueMessageText: message => message.text || message.context?.prompt || "",
  });
  vm.runInContext([
    (sourceSection("function queueMe", "function queueMe") + "\n" + sourceSection("function reconcileQu", "function app")),
    ((sourceSection("function queueRe", "function app") + "\n" + sourceSection("function moveQue", "function mov")) + sourceSection("function rememberSendDisplay(")),
    sourceSection("function renderQueuedMessages(", "async function removeQueuedMessage("),
    (sourceSection("function isActiveThread()") + sourceSection("let expandedClaudeGoalNotice")),
    sourceSection("const goalStatusLabels =", "function formatGoalTokens("),
    sourceSection("function renderFullGoalStatus("),
  ].join("\n"), context);
  const display = { id: "main", model: "test-model", ephemeral: false,
    goal: { objective: "已有目标立即显示", status: "active", createdAt: 1 },
    queuedMessages: [{ id: "queued-a", text: "已有排队消息", clientUserMessageId: "client-a", createdAt: 1 }] };
  const render = () => { context.renderFullGoalStatus(goal); context.renderQueueArea(); };
  return { context, persisted, goal, queue, display, render };
}


export function elicitationFormHarness(questions) {
  const nodes = [], answers = [], notices = [], draft = new Map();
  const element = (tag, className = "", textContent = "") => {
    const node = { tag, className, textContent, children: [], attributes: {}, dataset: {}, disabled: false,
      append(...items) { this.children.push(...items); },
      setAttribute(key, value) { this.attributes[key] = value; } };
    nodes.push(node); return node;
  };
  const context = rawVm.createContext({
    element, button: (text, label, action, className) => Object.assign(element("button", className, text), { action, title: label }),
    notice: text => notices.push(text), blockingApprovalDraft: () => draft,
    requestThreadId: "antigravity-form", request: { params: { nativeForm: true, questions } },
    reply: (action, value) => answers.push({ action, value }),
  });
  rawVm.runInContext(
    remoteSource.moduleText("ui/button.js") + "\n"
    + remoteSource.moduleText("ui/input.js") + "\n"
    + remoteSource.moduleText("features/elicitation-form.js"),
    context
  );
  const render = () => {
    context.card = element("section"); context.actions = element("div");
    const source = sourceSection('    } else if (request.method === "item/tool/requestUserInput" && request.params?.nativeForm === true) {',
      '    } else if (request.method === "item/tool/requestUserInput") {');
    rawVm.runInContext(`{${source.slice(source.indexOf("{") + 1)}}`, context);
    const submit = context.actions.children.find(node => node.textContent === "提交回答");
    const decline = context.actions.children.find(node => node.textContent === "拒绝回答");
    const cancel = context.actions.children.find(node => node.textContent === "取消问答");
    return { card: context.card, actions: context.actions, submit, decline, cancel };
  };
  return { context, nodes, answers, notices, draft, render };
}


export function installUnifiedModelMenuHarness(targetContext, runner = vm) {
  runner.runInContext([
    sourceSection("function rememberedNewChatModel("),
    sourceSection("function defaultModelEffort("),
    sourceSection("function currentModelId(", "function remoteFastKey("),
    remoteSource.moduleText("features/composer/model-identity.js"),
    sourceSection("function claudePendingSetting(", "function rememberRemoteFastPreference("),
    `(() => {
      const state = {
        get selectedModel() { return selectedModel; },
        set selectedModel(v) { selectedModel = v; },
        get selectedEffort() { return selectedEffort; },
        set selectedEffort(v) { selectedEffort = v; },
        get modelChoiceVersion() { return typeof modelChoiceVersion !== "undefined" ? modelChoiceVersion : 0; },
        set modelChoiceVersion(v) { modelChoiceVersion = v; },
      };
      const getModelMenu = () => $("#model-settings");
      const getModelBtn = () => $("#model-button");
      const getPrompt = () => $("#prompt");
      const creatingNow = () => creating === true;
      const getDraftKey = () => (typeof draftKey === "function" ? draftKey() : selectedId || "$new:");
      const effectiveModelId = () => currentModelId();
      const effectiveEffort = () => currentEffort();
      const canTakeFocus = () => true;
      const fitSessionModelMenu = () => { if (typeof fitComposerMenu === "function") fitComposerMenu(); };
      const scheduledMessageDrafts = typeof globalThis.scheduledMessageDrafts !== "undefined" ? globalThis.scheduledMessageDrafts : new Map();
      const modelsPromise = typeof globalThis.modelsPromise !== "undefined" ? globalThis.modelsPromise : null;
      const modelLoadError = typeof globalThis.modelLoadError !== "undefined" ? globalThis.modelLoadError : "";
      function closeSessionModelMenu() {
        const modelMenu = getModelMenu(), modelBtn = getModelBtn();
        if (!modelMenu) return;
        modelMenu.hidden = true;
        modelMenu.menuSearchVisible = false;
        modelBtn?.setAttribute?.("aria-expanded", "false");
        modelQuery = "";
      }
      function renderSessionModelMenu() {
        const modelMenu = getModelMenu(), modelBtn = getModelBtn(), prompt = getPrompt();
        if (!modelMenu || modelMenu.hidden) return;
        const prevSearch = modelMenu.querySelector(".model-search");
        const prevSearchWrap = modelMenu.querySelector(".menu-search-wrap");
        const searchFocused = !!prevSearch && (document.activeElement === prevSearch || !!prevSearchWrap?.contains?.(document.activeElement));
        const searchSelection = searchFocused && document.activeElement === prevSearch ? [prevSearch.selectionStart, prevSearch.selectionEnd] : null;
        const focusIndex = [...modelMenu.querySelectorAll("button.menu-item")].indexOf(document.activeElement);
        const focusKey = modelMenu.contains(document.activeElement) ? document.activeElement?.dataset?.choiceKey : null;
        const modelScroll = modelMenu.querySelector(".model-options")?.scrollTop || 0;
        const effortScroll = modelMenu.querySelector(".effort-options")?.scrollTop || 0;
        const currentId = effectiveModelId();
        const currentModel = modelForId(currentId);
        const currentEff = effectiveEffort();
        ${sourceSection("    const visibleModels = models.filter(", "  function focusSessionModelMenuOption() {")}
      globalThis.closeModelMenu = closeSessionModelMenu;
      globalThis.renderModelMenu = renderSessionModelMenu;
    })();`,
  ].join("\n"), targetContext);
}


export function workspaceChangeContract() {
  const context = vm.createContext({ nativeConnectionVersion: 1,});
  vm.runInContext(sessionFiles.slice(sessionFiles.indexOf("export function displayWorkspacePath("),
    sessionFiles.indexOf("export function workspaceBranchLabel(")).replace(/^export /gm, "")
    + "\n" + sessionTools.slice(sessionTools.indexOf("const sections ="), sessionTools.indexOf("export function mountSessionTools"))
    + "\nglobalThis.contract = { detailKey, displayedPath, listResponse, detailResponse, uiState };", context);
  return context.contract;
}


export const appearanceColorModelSource = sourceSection("const appearanceContrastMin =", "const DEFAULT_LIGHT_CONTRAST =")
  + sourceSection("function mix");


export function composerMetricsHarness({ animate = false, reducedMotion = false } = {}) {
  const requests = [], timers = new Map(), properties = new Map(), remembered = [], animations = [];
  let now = 100000, timer = 0;
  const element = (tag, className = "", text = "") => {
    let ownText = text;
    const classes = new Set(className.split(" ").filter(Boolean));
    const item = { tag, className, dataset: {}, children: [], attributes: {}, parentNode: null,
      get textContent() { return ownText + this.children.map(child => child.textContent).join(""); },
      set textContent(value) { ownText = value; this.children = []; },
      append(...children) {
        for (const child of children) {
          child.remove(); child.parentNode = this; this.children.push(child);
        }
      },
      remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      },
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(type, handler) { this[`on${type}`] = handler; },
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) }
    };
    if (animate) item.animate = (frames, options) => {
      let finish, fail;
      const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      const animation = { target: item, frames, options, finished, cancelled: false, finish,
        cancel() { this.cancelled = true; fail(new Error("动画取消")); } };
      animations.push(animation); return animation;
    };
    return item;
  };
  const node = { hidden: true, isConnected: true, dataset: {}, attributes: {}, children: [],
    style: { setProperty: (key, value) => properties.set(key, value) },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this.attributes[key] = value; } };
  let tooltipText = "";
  const quota = { hidden: false, getBoundingClientRect: () => ({ width: 118 }) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    composerTooltips: {
      update(target, text) { if (target === node) tooltipText = text || ""; },
    },
    composerMetricsState: null, session: { device: { id: "metrics-device", createdAtMs: 1 },
      capabilities: { sessionMetrics: true }, runtime: { revision: 1 } },
    thread: { id: "thread-a" }, selectedId: "thread-a", selectionVersion: 1, messageVersion: 0, tokenUsageVersion: 0,
    instance: "codex:local", backend: "codex", active: true, creating: false,
    connected: true, pageLeaving: false, document: { hidden: false }, AbortController,
    reducedMotion, matchMedia: () => ({ matches: context.reducedMotion }),
    turns: new Map([["turn-current", { id: "turn-current", status: "inProgress" }]]),
    privateInputScope: value => JSON.stringify(value.device),
    activeInstanceId: () => context.instance, activeBackend: () => context.backend,
    currentThreadDisplay: () => context.thread, isActiveThread: () => context.active,
    rememberThreadDisplay: (value, options) => remembered.push({ value, options }),
    element,
    $: selector => selector === "#session-metrics" ? node : selector === "#claude-usage" ? quota : null,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const id = ++timer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    api(path, payload, id, signal, options) {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      requests.push({ path, payload, signal, options, resolve, reject }); return promise;
    },
  });
  nodeVm.runInContext((sourceSection("function composerMet", "function tok") + "\n" + sourceSection("function syncCom")), context);
  const value = overrides => {
    const metrics = { source: "codex-rollout", turnId: "turn-current",
    inputTokens: 999952, outputTokens: 48, turnTokens: 1000000, steps: 20, totalTokens: 5000000,
    durationMs: 18620, tokensPerSecond: 48, firstTokenMs: 1240, cacheHitRate: 0.968, ...overrides };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };
  return { context, requests, timers, node, quota, properties, remembered, value, animations,
    text: () => node.children.map(child => child.textContent).join("  "),
    tooltip: () => tooltipText,
    advance: amount => { now += amount; },
    complete(index = 0, overrides = {}) {
      requests[index].resolve({ ok: true, threadId: requests[index].payload.threadId,
        backend: requests[index].payload.backend, metrics: value(overrides) });
    },
    flush: () => new Promise(resolve => setImmediate(resolve)) };
}


export function claudeSlashMenuHarness() {
  const calls = [], writes = [];
  function element(tag, className = "", text = "") {
    return { tagName: tag, className, textContent: text, children: [], dataset: {}, attributes: {}, hidden: false,
      style: { setProperty() {} }, scrollTop: 0,
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      removeAttribute(key) { delete this.attributes[key]; },
      querySelector(selector) {
        for (const child of this.children) {
          if (selector.startsWith(".") ? String(child.className || "").split(" ").includes(selector.slice(1)) : child.id === selector.slice(1)) return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      },
      scrollIntoView() {}, focus() {}, classList: { add() {} } };
  }
  const prompt = Object.assign(element("div"), { value: "/", selectionStart: 1, selectionEnd: 1,
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    } });
  const menu = element("div"), project = { value: "project-a" };
  const optimize = Object.assign(element("button"), { disabled: false });
  const roots = { "#prompt": prompt, "#skill-menu": menu, "#project-select": project, "#prompt-optimize": optimize,
    "#model-settings": element("div"), "#model-button": element("button") };
  const flatten = node => [node, ...(node.children || []).flatMap(flatten)];
  const $ = (selector, root) => roots[selector] || flatten(root || menu).find(node => selector.startsWith(".")
    ? String(node.className || "").split(" ").includes(selector.slice(1)) : node.id === selector.slice(1)) || null;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    $, element, button: (text, title, click, className) => Object.assign(element("button", className, text), { title, onclick: click }),
    creating: true, creationBackend: "claude", creationInstanceId: "claude:wsl:test", selectedId: null,
    session: { device: { id: "device" }, capabilities: { claudeSessions: true, projectlessCreation: true } },
    sidebar: { projects: [{ id: "project-a", roots: ["E:/project-a"] }] },
    modelsScope: "claude:wsl:test", modelsLoadedAt: 0, modelsPromise: null, modelsRetryAt: 0,
    modelDefaults: { nativeCapabilities: { goal: true, compact: true } },
    document: { activeElement: prompt, hidden: false }, navigator: { onLine: true }, pageLeaving: false,
    selectedSkills: [], selectedGoal: null, skillChoices: [], skillIndex: 0, skillScope: "", skillLoadVersion: 0,
    skillRenderVersion: 0, skillLoading: null, appliedSkillCatalog: null, appliedGlobalSkills: null,
    skillCatalogs: new Map(), skillScopeAliases: new Map(), skillCatalogRequests: new Map(), skillCatalogRetryAt: new Map(),
    skillCatalogFailures: new Map(),
    globalSkillChoices: [{ name: "codex-only", path: "C:/codex/SKILL.md", scope: "user" }],
    globalSkillsLoadedAt: Date.now(), globalSkillsInvalidated: false, globalSkillEpoch: "epoch", skillCatalogRevision: 0,
    catalogCacheMs: 3600000, catalogFallbackMs: 604800000, catalogRefreshAheadMs: 60000, catalogRetryMs: 15000,
    catalogRefreshTimer: null, readScope: "device", readCache: { get: async () => null },
    privateInputScope: value => value?.device.id, optionalCachedRead: promise => promise,
    cacheDisplayData: (...values) => writes.push(values), setTimeout: () => 1, clearTimeout() {},
    editingMessage: null, editingQueuedMessage: null, threadReadOnly: () => false,
    queueCapability: () => true,
    compactCommandAvailable: () => true, goalComposerReason: () => "",
    threadForkAllowed: () => false, forkAvailable: () => false, serviceSideThread: () => false, temporarySideThread: () => false,
    skillIdentity: skill => `${skill.name}\0${skill.path}`,
    currentThreadDisplay: () => null, contextUsage: () => null, compactUsageDescription: () => "",
    compactCommandIcon: () => element("span"), goalComposerIcon: () => element("span"),
    activatePromptOptimization() {},
    selectCompactCommand() {}, selectGoalCommand() {},
    closePopup() {}, closeContextUsageTip() {}, closeClaudeUsageTip() {}, claudeUsageState: { tip: null },
    fitComposerMenu() {},
    closeSkillMenu: () => { menu.hidden = true; },
    closeComposerMenus: () => { menu.hidden = true; },
    updateComposer() {}, scheduleMessages() {}, rememberDraft() {}, notice() {},
    api: (path, payload) => {
      const request = { ...deferred(), path, payload };
      calls.push(request); return request.promise;
    },
  });
  vm.runInContext([
    sourceSection("function skillVisibleName(skill) {", "const goalPromptTokenKey"),
    sourceSection("function compactCommandMatches(", "function compactCommandIcon("),
    sourceSection("function goalCommandMatches(", "function goalRecordThreadId("),
    sourceSection("function promptOptimizationIcon(", "function icon("),
    sourceSection("function promptOptimizationCommandIcon(", "function goalComposerIcon("),
    sourceSection("\nfunction moveSlashIndex(entries, offset) {", "function cat"),
    sourceSection("function cat"),
    remoteSource.moduleText("features/composer/skills.js"),
    `(() => {
      const prompt = $("#prompt"), skillMenu = $("#skill-menu"), optimizeBtn = $("#prompt-optimize");
      const skillMenuId = "skill-menu", contextInfoBtn = null, contextUsageTip = null;
      const pane = { id: "main", visible: true, bindingEpoch: 1 };
      const capabilities = { allowCreating: true, allowFork: true, fullGoalControls: true, allowEdit: true, queuedEdit: true };
      const state = {
        get selectedSkills() { return selectedSkills; },
        set selectedSkills(v) { selectedSkills = v; },
        get selectedGoal() { return selectedGoal; },
        set selectedGoal(v) { selectedGoal = v; },
        get selectedScheduledAt() { return globalThis.selectedScheduledAt ?? null; },
        set selectedScheduledAt(v) { globalThis.selectedScheduledAt = v; },
      };
      let suppressedSlash = null;
      let fileMentionIndex = 0, suppressedAt = null, pendingComposedAt = null, fileMentionItems = [];
      let fileMentionPhase = "idle", fileMentionError = "", fileMentionQueryKey = "", lastFailedFileMentionKey = "";
      let fileMentionRequestSeq = 0, fileMentionDebounceTimer = null, fileMentionAbort = null;
      const fileMentionMenu = null, fileMentionCache = new Map();
      const isDisposed = () => false;
      const getDraftKey = () => globalThis.draftKeyOverride ?? (creating ? "new" : (selectedId || ""));
      const currentThreadId = () => selectedId;
      const creatingNow = () => creating === true;
      const activeThread = () => (typeof thread !== "undefined" ? thread : null);
      const activePaneBackend = () => (creating ? creationBackend : activeBackend());
      const activePaneInstanceId = () => (creating ? creationInstanceId : activeInstanceId());
      const isReadOnly = () => threadReadOnly(), canTakeFocus = () => true;
      const promptPlainText = node => node?.value || "";
      const promptSelection = node => ({ start: node?.selectionStart ?? 0, end: node?.selectionEnd ?? 0, startTokens: new Set(), endTokens: new Set() });
      const promptSkillPlacements = () => [];
      const promptSlashSnapshot = node => node ? {
        value: String(node.value ?? ""),
        selectionStart: node.selectionStart,
        selectionEnd: node.selectionEnd,
        minStart: Number.isFinite(node._minStart) ? node._minStart : 0
      } : null;
      const skillNodeKey = skill => skillIdentity(skill);
      const writePromptContent = (node, text) => { node.value = text; };
      const insertPmGoalAtSlash = () => false;
      const syncSelectedSkillsFromPrompt = () => {};
      const setPromptSelection = (node, start, end = start) => {
        if (node) { node.selectionStart = start; node.selectionEnd = end; }
      };
      const randomId = () => "goal-id";
      const resolveSkillCatalogTarget = () => activeSkillCatalogContext();
      const projectSelect = $("#project-select");
      const compactEntryAvailable = () => compactCommandAvailable();
      const closeSessionModelMenu = () => { $("#model-settings").hidden = true; $("#model-button").setAttribute("aria-expanded", "false"); };
      const fitSessionSkillMenu = () => fitComposerMenu();
      const triggerCompaction = () => selectCompactCommand();
      const activateOptimization = () => activatePromptOptimization();
      const loadPaneSkillChoices = (...args) => loadSkillChoices(...args);
      ${sourceSection("  const currentSlashSuppressionScope = () =>", "  function closeSessionModelMenu() {")}
      ${sourceSection("  function closeSessionSkillMenu() {", "  // 普通 closeMenus")}
      ${sourceSection("  function commandCapabilityContext() {", "  function compactEntryAvailable() {")}
      ${sourceSection("  function compactEntryVisible() {", "  const handleDocumentSelectionChange =")}
      const collectSlashEntries = () => {
        const active = readActiveSlashState();
        return collectSlashEntriesForQuery(active.query, active.promptText);
      };
      globalThis.pane = pane;
      globalThis.slashMenuEntries = collectSlashEntries;
      globalThis.moveSlashIndex = moveSlashIndex;
      globalThis.renderSkillMenu = renderSessionSkillMenu;
      globalThis.updateSkillMenu = updateSessionSkillMenu;
      globalThis.closeSessionSkillMenu = closeSessionSkillMenu;
      globalThis.handleSlashKeydown = handleSlashKeydown;
      globalThis.recordEscapedSlash = () => recordEscapedSlash(readLiveSlashContext().rawQuery);
      globalThis.resetSlashSuppression = resetSlashSuppression;
      globalThis.getSuppressedSlash = () => suppressedSlash;
      globalThis.triggerSkillsUpdated = (scope = "") => {
        if (isDisposed() || !pane.visible) return;
        if (scope) {
          const targetScope = resolveSkillCatalogTarget()?.scope || "";
          if (!targetScope || skillScopeKey(targetScope) !== skillScopeKey(scope)) return;
        }
        if (isSlashContextBlocked() || document.activeElement !== prompt) {
          if (!skillMenu.hidden) closeSessionSkillMenu();
          return;
        }
        const activeQuery = readActiveSlashState().query;
        if (!skillMenu.hidden || activeQuery) {
          renderSessionSkillMenu("", { query: activeQuery });
        }
      };
      globalThis.selectSkill = skill => applySessionSlashEntry({ type: "skill", enabled: true, skill });
      globalThis.selectPromptOptimizationCommand = () => {
        const entry = collectSlashEntries().find(item => item.type === "promptOptimize");
        if (entry) applySessionSlashEntry(entry);
      };
    })();`,
  ].join("\n"), context);
  const skill = name => ({ name, command: name, path: `claude-skill:${name}`, backend: "claude",
    scope: "native", description: `说明 ${name}`, argumentHint: "[参数]" });
  const response = (name, instanceId = "claude:wsl:test") => ({ ok: true, backend: "claude", instanceId,
    cwd: "E:/project-a", data: [skill(name)], nativeCapabilities: { compact: true, goal: true } });
  return { context, prompt, menu, project, optimize, calls, writes, skill, response };
}
