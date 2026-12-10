import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { isLocalSkillReferenceHref } from "../../assets/harness/skill-path.js";
import { marked, Renderer } from "../../assets/harness/vendor/marked.esm.js";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import { backgroundTaskCount, normalizeBackgroundTasks, preserveBackgroundTaskSnapshot, updateSessionMenuAria } from "../../assets/harness/background-tasks.js";
import { formatDurationMs } from "../../assets/harness/format.js";
import {
  markdownRendererSource,
  markdownSource,
  nodeVm,
  sessionMenuSource,
  sourceSection,
  storage,
} from "./shared-core.mjs";
import {
  localFileBrowserHarness,
  permissionRecord,
  permissionSettingsHarness,
} from "./shared-harnesses.mjs";

test("会话命名设置方案 A 仅保留自动更新命名开关与精简说明，校验标题上限且不显示阈值或主题解释块", async () => {
  const source = await loadHarnessAppSource(), nodes = [], saves = [];
  const element = (tag, className = "", textContent = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = { tag, className, textContent, children: [], attrs: {}, isConnected: true,
      classList: {
        add(...names) { for (const name of names) classes.add(name); node.className = [...classes].join(" "); },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name); else classes.delete(name);
          node.className = [...classes].join(" ");
          return next;
        },
        contains(name) { return classes.has(name); },
      },
      append(...children) { this.children.push(...children); },
      setAttribute(key, value) { this.attrs[key] = value; }, closest() { return null; } };
    nodes.push(node); return node;
  };
  const button = (text, label, onclick, className = "") => {
    const node = element("button", className, text); node.onclick = onclick; node.attrs["aria-label"] = label; return node;
  };
  const state = { ready: true, revision: 1, epoch: "naming-settings", settings: defaultSharedSettings() };
  Object.assign(state.settings.conversationNaming, { enabled: true, model: "fixture", systemPrompt: "fixture" });
  const runtime = { connected: true, readOnly: false };
  const context = rawVm.createContext({
    Set, Map, JSON, String, Number, Object, Array, Promise, Error, structuredClone,
    element, button, icon: () => element("span"),
    get connected() { return runtime.connected; },
    session: { get readOnly() { return runtime.readOnly; }, capabilities: { conversationNamingMessages: true } },
    privateInputScope: () => "local", sharedSettingsState: state,
    sharedSettingsWritable: s => state.ready && !state.saving && s && !s.readOnly,
    subscribeSharedSettings: () => () => {}, notice() {}, confirmAction: async () => true,
    openSettingsPrompt() {}, configureModelMenuWidth() {}, settingsEnvironments: async () => {},
    availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
    selectControl: (id, label) => {
      const node = element("button"); node.id = id; node.selectOptions = []; node.attrs["aria-label"] = label; return node;
    },
    setSelectOptions: (node, options, value) => { node.selectOptions = options; node.value = value; },
    settingsPageCache: name => ({
      identity: id => `${name}:${id}`, peek: () => null,
      read: async () => name === "naming-models" ? { data: [{ model: "fixture" }] }
        : { defaults: state.settings.conversationNaming, status: {} },
    }),
    saveSharedSettings: async (patch, base) => {
      saves.push(structuredClone({ patch, base }));
      Object.assign(state.settings.conversationNaming, patch.conversationNaming); state.revision++;
      return { settings: state.settings };
    },
    mutate: async () => ({ ok: true }),
  });
  rawVm.runInContext(source.moduleText("ui/button.js") + "\n" + source.moduleText("ui/input.js") + "\n" + source.moduleText("ui/switch.js") + "\n" + source.moduleText("features/settings/conversation-naming.js"), context);
  const page = element("div"), mounted = context.mountConversationNaming(page);
  await mounted.show();
  const byLabel = label => nodes.find(node => node.attrs["aria-label"] === label);
  const byId = id => nodes.find(node => node.id === id);
  const saveBtn = byLabel("保存会话命名设置");
  const titleMax = byLabel("标题长度上限");
  const refresh = byLabel("自动更新命名"), enabled = byLabel("自动命名");
  const lengthError = byId("conversation-naming-length-error");
  // 1) 卡片结构（方案 A）：「命名更新」卡片仅保留 1 行“自动更新命名”开关，已移除消息数/字数双阈值输入框
  const refreshSection = page.children[1];
  assert.equal(refreshSection.children[0].textContent, "命名更新");
  assert.equal(refreshSection.children[1].children.length, 1, "方案 A 命名更新卡片应仅包含自动更新命名 1 行");
  assert.equal(byLabel("消息数"), undefined);
  assert.equal(byLabel("字数"), undefined);
  assert.equal(nodes.find(node => node.classList.contains("conversation-naming-thresholds-row")), undefined);
  assert.equal(refresh.disabled, false);
  // 2) 标题长度上限同步零增高校验，拦截空串、0、小数、科学计数法与超上限，并禁用保存按钮
  for (const bad of ["", "0", "9", "-1", "36.5", "1e2", "121"]) {
    titleMax.value = bad; titleMax.oninput();
    assert.equal(titleMax.attrs["aria-invalid"], "true", `标题长度 ${JSON.stringify(bad)} 应判为无效`);
    assert.equal(lengthError.hidden, false);
    assert.equal(saveBtn.disabled, true);
  }
  titleMax.value = "36"; titleMax.oninput();
  assert.equal(titleMax.attrs["aria-invalid"], "false");
  assert.equal(lengthError.hidden, true);
  // 3) 关闭总开关应禁用子开关且保留原选择，关闭/重开自动更新命名可正常保存
  enabled.checked = false; enabled.onchange();
  assert.equal(refresh.disabled, true);
  enabled.checked = true; enabled.onchange();
  assert.equal(refresh.disabled, false);
  refresh.checked = false; refresh.onchange();
  assert.equal(saveBtn.disabled, false);
  await saveBtn.onclick();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(saves[0].patch, { conversationNaming: { refreshEnabled: false } });
  assert.equal(saves[0].base.expectedRevision, 1);
  // 4) 只读与离线态禁用控件并清除错误高亮
  titleMax.value = "9"; titleMax.oninput();
  assert.equal(titleMax.attrs["aria-invalid"], "true");
  runtime.readOnly = true; await mounted.show();
  assert.equal(titleMax.disabled, true);
  assert.equal(titleMax.attrs["aria-invalid"], "false");
  assert.equal(refresh.disabled, true);
  runtime.readOnly = false; runtime.connected = false; await mounted.show();
  assert.equal(titleMax.disabled, true);
  assert.equal(saveBtn.disabled, true);
  // 5) 文案（含精简后的自动更新命名说明）与 CSS 清理防回归契约
  const allText = nodes.map(node => node.textContent).join(" ");
  assert.match(allText, /命名更新/);
  assert.match(allText, /主任务切换后自动更新，手动命名保持原名/);
  assert.doesNotMatch(allText, /后续标题更新|自动更新标题|检查条件|触发阈值|满足任一条件时检查|新增用户消息|新增用户文字|主题未变|压缩后|保留原标题/);
  const sheet = loadHarnessCss();
  assert.equal(sheet.findRules(/\.conversation-naming-thresholds-row/).length, 0, "旧触发阈值样式应已清理");
  mounted.dispose();
});


async function navigationFixture(native = false, transport = native ? "desktop" : "remote",
  { mobile = false, android = false, desktopRemoteAccess = native && transport === "desktop" } = {}) {
  const source = await loadHarnessAppSource();
  const document = { activeElement: null };
  const node = (tag, className = "") => ({
    tag, className, children: [], attributes: {}, dataset: {}, hidden: false, isConnected: true,
    classList: {
      values: new Set(),
      add(value) { this.values.add(value); },
      toggle(value, enabled) { enabled ? this.values.add(value) : this.values.delete(value); },
    },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    contains(target) { return target === this || this.children.some(child => child === target || child.contains?.(target)); },
    focus() { document.activeElement = this; },
    blur() { if (document.activeElement === this) document.activeElement = null; },
    append(...children) {
      for (const child of children) {
        child.remove?.();
        child.parentNode = this;
        this.children.push(child);
      }
    },
    prepend(child) { child.remove?.(); child.parentNode = this; this.children.unshift(child); },
    replaceChildren(...children) { for (const child of [...this.children]) child.remove?.(); this.append(...children); },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
      this.parentNode = null;
    },
    before(value) { this.insertedBefore = value; },
  });
  const messages = { scrollTop: 320, isConnected: true };
  const workspace = node("div", "workspace");
  const sidebar = node("aside", "sidebar"), sidebarContent = node("div", "sidebar-content");
  sidebar.append(sidebarContent);
  workspace.querySelector = selector => selector === "#messages" ? messages
    : selector === "#session-sidebar" ? sidebar : null;
  const listeners = new Set(), media = {
    matches: mobile,
    addEventListener(type, callback) { assert.equal(type, "change"); listeners.add(callback); },
    removeEventListener(type, callback) { assert.equal(type, "change"); listeners.delete(callback); },
    change(value) { this.matches = value; for (const callback of listeners) callback(); },
  };
  workspace.draft = "保留当前输入";
  const opened = [], visibility = [], animation = [], callbacks = { settings: 0, scheduled: 0, remoteAccess: 0, logout: 0, disposed: 0 };
  const openPage = page => opened.push(page);
  openPage.setVisible = value => visibility.push(value);
  openPage.dispose = () => callbacks.disposed++;
  const settingViews = [], remoteAccessViews = [];
  const context = {
    document,
    session: { transport, capabilities: { management: false, desktopRemoteAccess } },
    workspace, openPage, element: node, icon: name => ({ name }),
    button: (text, label, action, className) => Object.assign(node("button", className), { label, action }),
    closePopup() {}, togglePopup: control => { context.popup = control; }, openPopup() {},
    requestAnimationFrame: callback => animation.push(callback),
    openSettings: (host, { onBack }) => {
      callbacks.settings++;
      const record = { host, onBack, disposed: false };
      settingViews.push(record);
      return () => { record.disposed = true; };
    },
    openScheduledTasks: () => {
      callbacks.scheduled++;
      return () => {};
    },
    openRemoteAccess: host => {
      callbacks.remoteAccess++;
      const record = { host, disposed: false };
      remoteAccessViews.push(record);
      return () => { record.disposed = true; };
    },
    logout: () => callbacks.logout++,
    mountDesktopUpdateControl: () => () => {},
    loadDeferredModule: async () => ({ mountDesktopUpdateControl: () => () => {} }),
    recordDiagnostic() {},
    matchMedia: () => media, isAndroidContainer: () => android,
    ...(native ? { __ELVES_CLIENT__: { open() {} } } : {}),
  };
  rawVm.createContext(context);
  rawVm.runInContext(
    source.moduleText("ui/motion.js")
    + "\n"
    + source.moduleText("features/main-navigation.js")
    + "\nglobalThis.navigation = mountMainNavigation({ workspace, openPage, openSettings, openScheduledTasks, openRemoteAccess, logout });", context);
  const [navigation] = context.navigation.shell.children;
  const footer = sidebar.children.find(child => child.className.includes("mobile-sidebar-footer"));
  return { context, workspace, messages, callbacks, opened, visibility, animation, sidebar, sidebarContent, footer, media, listeners,
    navigation, settingViews, remoteAccessViews, settingsPage: context.navigation.settingsPage,
    remoteAccessPage: context.navigation.remoteAccessPage,
    settingsArea: navigation.children[1], buttons: navigation.children[0].children,
    settings: navigation.children[1].children[0] || footer.children[0].children[0],
    logout: footer?.children[0].children.find(child => child.id === "logout") };
}


test("统一主导航固定排序，切换后保留当前会话草稿、节点与阅读位置", async () => {
  const fixture = await navigationFixture(true);
  assert.deepEqual(Array.from(fixture.buttons, button => button.label), ["会话", "定时任务", "远程会话"]);
  fixture.buttons[1].action();
  assert.equal(fixture.workspace.hidden, true);
  assert.equal(fixture.workspace.inert, true);
  assert.equal(fixture.callbacks.scheduled, 1);
  fixture.buttons[2].action();
  assert.equal(fixture.remoteAccessPage.hidden, false);
  assert.equal(fixture.callbacks.remoteAccess, 1);
  assert.equal(fixture.remoteAccessViews[0].host, fixture.remoteAccessPage);
  fixture.messages.scrollTop = 0;
  fixture.buttons[0].action();
  fixture.animation.forEach(callback => callback());
  assert.equal(fixture.remoteAccessViews[0].disposed, true);
  assert.equal(fixture.remoteAccessPage.hidden, true);
  assert.equal(fixture.workspace.hidden, false);
  assert.equal(fixture.workspace.inert, false);
  assert.equal(fixture.workspace.draft, "保留当前输入");
  assert.equal(fixture.messages.scrollTop, 320);
  assert.equal(fixture.context.navigation.shell.children[1], fixture.workspace);
  assert.deepEqual(fixture.visibility, []);
  rawVm.runInContext("disposeMainNavigation(); disposeMainNavigation();", fixture.context);
  assert.equal(fixture.callbacks.disposed, 0);
});


test("网页和 Android 不提供管理入口，伪造客户端标记也不能打开远程管理页", async () => {
  for (const native of [false, true]) {
    const fixture = await navigationFixture(native, "remote");
    assert.deepEqual(Array.from(fixture.buttons, button => button.label), ["会话"]);
    for (const page of ["proxy", "sessions", "remoteAccess"]) fixture.context.navigation.choose(page);
    assert.deepEqual(fixture.opened, []);
    assert.equal(fixture.callbacks.remoteAccess, 0);
    assert.equal(fixture.workspace.hidden, false);
  }
  const withoutCapability = await navigationFixture(true, "desktop", { desktopRemoteAccess: false });
  assert.deepEqual(Array.from(withoutCapability.buttons, button => button.label), ["会话", "定时任务"]);
  withoutCapability.context.navigation.choose("remoteAccess");
  assert.equal(withoutCapability.callbacks.remoteAccess, 0);
});


test("导航底部设置按客户端区分：Windows 直接打开，网页仅有设置和退出", async () => {
  const web = await navigationFixture();
  web.settings.action();
  assert.equal(web.context.popup, web.settings);
  assert.deepEqual(Array.from(web.settings.menuOptions, entry => entry.label), ["设置", "退出"]);
  web.settings.menuOptions[0].action();
  assert.equal(web.settings.attributes["aria-current"], "page");
  assert.equal(web.settingsPage.hidden, false);
  web.settings.menuOptions[1].action();
  assert.deepEqual(web.callbacks, { settings: 1, scheduled: 0, remoteAccess: 0, logout: 1, disposed: 0 });
  const native = await navigationFixture(true);
  native.settings.action();
  assert.equal(native.callbacks.settings, 1);
  assert.equal(native.settings.attributes["aria-current"], "page");
  assert.equal(native.settings.menuOptions, undefined);
  assert.equal(native.context.popup, undefined);
});


test("设置作为主导航页面切换，保留会话节点，返回前提交输入框失焦", async () => {
  const fixture = await navigationFixture(true);
  const { buttons, settings, settingsPage, settingViews, workspace, messages, context } = fixture;
  settings.action();
  assert.equal(settingViews[0].host, settingsPage);
  assert.equal(context.navigation.shell.children.at(-1), settingsPage);
  assert.equal(workspace.hidden && workspace.inert, true);
  assert.equal(settings.attributes["aria-current"], "page");
  let blurred = false;
  const input = { blur() { blurred = true; assert.equal(settingViews[0].disposed, false); } };
  settingsPage.append(input);
  context.document.activeElement = input;
  settingViews[0].onBack();
  assert.equal(blurred, true);
  assert.equal(settingViews[0].disposed, true);
  assert.equal(settingsPage.hidden, true);
  settings.action();
  messages.scrollTop = 0;
  buttons[0].action();
  assert.equal(settingViews[1].disposed, true);
  assert.equal(settings.attributes["aria-current"], undefined);
  assert.equal(messages.scrollTop, 320);
  assert.equal(workspace.draft, "保留当前输入");
  assert.equal(context.navigation.shell.children[1], workspace);
});


test("手机网页与 Android 恢复列表底部独立设置和退出按钮，设置不再弹菜单", async () => {
  for (const options of [{ mobile: true }, { mobile: true, android: true }, { android: true }]) {
    const fixture = await navigationFixture(false, "remote", options);
    assert.equal(fixture.context.navigation.shell.dataset.mobileNavigation, "true");
    assert.equal(fixture.footer.hidden, false);
    assert.equal(fixture.sidebar.children.at(-1), fixture.footer);
    assert.equal(fixture.sidebarContent.children.length, 0, "底部按钮不属于列表滚动内容");
    assert.equal(fixture.settingsArea.children.length, 0);
    assert.deepEqual(fixture.footer.children[0].children.map(child => child.id), ["appearance-button", "logout"]);
    assert.equal(fixture.settings.className, "footer-button");
    assert.equal(fixture.settings.attributes["aria-haspopup"], undefined);
    fixture.settings.action();
    assert.equal(fixture.callbacks.settings, 1);
    assert.equal(fixture.context.popup, undefined);
    assert.equal(fixture.settingsPage.dataset.settingsMobile, "true");
    fixture.settingViews[0].onBack();
    assert.equal(fixture.workspace.hidden, false);
    assert.equal(fixture.context.document.activeElement, fixture.settings);
    fixture.logout.action();
    assert.equal(fixture.callbacks.logout, 1, "退出沿用传入的原有确认回调");
  }
});


test("手机与 PC 网页切换复用设置按钮并清理监听，不改变会话、草稿和阅读位置", async () => {
  const fixture = await navigationFixture(false, "remote", { mobile: true });
  const settings = fixture.settings;
  fixture.media.change(false);
  assert.equal(fixture.context.navigation.shell.dataset.mobileNavigation, "false");
  assert.equal(fixture.footer.hidden, true);
  assert.equal(fixture.settingsArea.children[0], settings);
  assert.equal(settings.className, "main-navigation-button");
  settings.action();
  assert.equal(fixture.context.popup, settings);
  fixture.media.change(true);
  assert.equal(fixture.footer.children[0].children[0], settings);
  assert.equal(fixture.settingsArea.children.length, 0);
  assert.equal(fixture.workspace.draft, "保留当前输入");
  assert.equal(fixture.messages.scrollTop, 320);
  assert.deepEqual(fixture.opened, []);
  rawVm.runInContext("disposeMainNavigation(); disposeMainNavigation();", fixture.context);
  assert.equal(fixture.listeners.size, 0);
  assert.equal(fixture.sidebar.children.includes(fixture.footer), false);
  assert.equal(fixture.callbacks.disposed, 0);
});


test("Windows 窄窗口仍保留 PC 主导航与直接设置入口，不出现退出按钮", async () => {
  const fixture = await navigationFixture(true, "desktop", { mobile: true });
  assert.equal(fixture.context.navigation.shell.dataset.mobileNavigation, "false");
  assert.equal(fixture.footer, undefined);
  assert.equal(fixture.buttons.length, 3);
  fixture.settings.action();
  assert.equal(fixture.callbacks.settings, 1);
  assert.equal(fixture.settingsPage.dataset.settingsMobile, "false");
  assert.equal(fixture.context.popup, undefined);
});


test("远程会话原生页面校验回环地址、端口、授权有效期与 FRP 地址归一化", async () => {
  const source = await loadHarnessAppSource();
  const context = rawVm.createContext({ URL });
  rawVm.runInContext(
    source.section("const defaultFrpConfig = Object.freeze", "function downloadSize"),
    context
  );
  assert.equal(rawVm.runInContext('normalizeFrpServerAddress("https://frp.example.com:7443/path")', context), "frp.example.com");
  assert.equal(rawVm.runInContext('frpPublicOrigin({ serverAddr: "https://frp.example.com:7000", remotePort: 8443, publicOrigin: "" })', context), "http://frp.example.com:8443");
  assert.equal(rawVm.runInContext('frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 8443, publicOrigin: "https://chat.example.com" })', context), "https://chat.example.com");
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 0 })', context), null);
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: true, bindHost: "0.0.0.0", port: 45222, deviceSessionHours: 0 })', context), "远程会话网页仅允许监听本机回环地址。");
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 70000, deviceSessionHours: 0 })', context), "端口必须在 1–65535 之间。");
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45221, deviceSessionHours: 0 })', context), "端口 45221（本地代理）与 45223（Elves 本机入口）为保留端口，请使用其他端口。");
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: false, bindHost: "127.0.0.1", port: 45223, deviceSessionHours: 0 })', context), "端口 45221（本地代理）与 45223（Elves 本机入口）为保留端口，请使用其他端口。");
  assert.equal(rawVm.runInContext('remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 999 })', context), "设备授权有效期必须在 1–720 小时之间。");
});


test("独立客户端忽略历史远程登录标记，网页和 Android 保留密码登录要求", async () => {
  const source = await loadHarnessAppSource();
  for (const native of [false, true]) {
    const values = new Map([["elves-auth-required", "1"]]);
    const context = rawVm.createContext({
      isElvesClient: () => native,
      sessionStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    });
    rawVm.runInContext(source.section("let initialAuthenticationRequired", 'let loginClientId = ""'), context);
    rawVm.runInContext("restoreAuthenticationRequirement()", context);
    assert.equal(rawVm.runInContext("initialAuthenticationRequired", context), !native);
    rawVm.runInContext("setAuthenticationRequired(true)", context);
    assert.equal(values.has("elves-auth-required"), !native);
  }
});


async function nativeAuthenticationFixture(failure = null) {
  const source = await loadHarnessAppSource();
  let complete, recoveries = 0, connections = 0, remembered = 0;
  const nativeResult = new Promise((resolve, reject) => { complete = () => failure ? reject(failure) : resolve(); });
  const tags = [], messages = [], marks = [];
  const context = rawVm.createContext({
    __ELVES_CLIENT__: { recoverAuthentication() { recoveries++; return nativeResult; } },
    isElvesClient: () => true, connecting: null,
    element(tag, className, text) { tags.push(tag); if (text) messages.push(text); return { append() {}, setAttribute() {} }; },
    button() { return {}; }, productLogo() { const mark = {}; marks.push(mark); return mark; },
    app: { replaceChildren() {} }, announceAppReady() {}, disposeMainNavigation() {},
    loginPageCleanup: null, closePopup() {}, disconnect() {}, cancelConnectionProbe() {},
    rememberPageInputs() { remembered++; },
    setAuthenticationRequired(value) { assert.equal(value, false); },
    async connect() { connections++; }, async openPendingNativeProject() {},
    clearPrivateInputs() { assert.fail("本机恢复不能清理草稿"); },
    showLogin() { assert.fail("本机恢复不能显示远程密码页"); },
  });
  rawVm.runInContext(source.moduleText("ui/button.js") + "\n" + source.section("function createPairHeading(", "function showLogin(")
    + source.section("let nativeAuthenticationRecovery = null;", "function showConnectionRecovery("), context);
  return { context, complete, tags, messages, marks, counts: () => ({ recoveries, connections, remembered }) };
}


test("本机授权恢复合并重复 401 并保留草稿，不显示密码或重发写操作", async () => {
  const fixture = await nativeAuthenticationFixture();
  rawVm.runInContext("requireAuthentication(); requireAuthentication();", fixture.context);
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 0, remembered: 1 });
  assert.deepEqual(fixture.marks, [{ width: 40, height: 40 }], "恢复中也不能依赖样式表限制品牌图尺寸");
  fixture.complete();
  await rawVm.runInContext("nativeAuthenticationRecovery", fixture.context);
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 1, remembered: 1 });
  assert.equal(fixture.tags.includes("input"), false);
});


test("本机恢复失败显示真实错误和重试，不自动循环或退回远程密码登录", async () => {
  const fixture = await nativeAuthenticationFixture(new Error("Harness 本机端口不可用"));
  rawVm.runInContext("requireAuthentication()", fixture.context);
  fixture.complete();
  await rawVm.runInContext("nativeAuthenticationRecovery", fixture.context);
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 0, remembered: 1 });
  assert.ok(fixture.messages.includes("Harness 本机端口不可用"));
  assert.deepEqual(fixture.marks, [{ width: 40, height: 40 }, { width: 40, height: 40 }]);
  assert.equal(fixture.tags.includes("input"), false);
});


test("PWA 不从旧缓存恢复本机管理资源或独立文件预览", async () => {
  const source = await readFile(new URL("../../assets/harness/sw.js", import.meta.url), "utf8");
  const handlers = new Map();
  const context = rawVm.createContext({
    self: { location: { origin: "https://elves.example" }, addEventListener: (type, handler) => handlers.set(type, handler) },
    URL, Response, Promise,
    cachedResource() { assert.fail("本机资源不能访问远程旧缓存"); },
    noteForegroundDemand() { assert.fail("本机资源不能触发远程资源下载"); },
  });
  rawVm.runInContext(source.slice(source.indexOf('self.addEventListener("fetch",')), context);
  for (const path of ["/management", "/management/index.html", "/management/assets/old.js", "/file-preview.html"]) {
    let pending;
    handlers.get("fetch")({ request: { url: `https://elves.example${path}`, method: "GET" },
      respondWith(response) { pending = response; }, waitUntil() {} });
    const response = await pending;
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});


async function instanceOptionUiFixture(settings, extraSettings, backend = "codex", capabilityError = "") {
  const module = await readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8");
  const rowStart = module.indexOf("  function appendExtraOptionRow(");
  const rowEnd = module.indexOf("  function renderCodexConnectionAndReasoning()", rowStart);
  const start = module.indexOf("  function renderExtraSettings(");
  const end = module.indexOf("  function render()", start);
  assert.ok(rowStart >= 0 && rowEnd > rowStart && start >= 0 && end > start);
  const element = (tag, className = "", text = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = {
      tag, className, textContent: String(text), children: [], attributes: {}, isConnected: true,
      classList: {
        add(...items) {
          for (const item of items) classes.add(item);
          node.className = [...classes].join(" ");
        },
        contains: item => classes.has(item),
      },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = [...children]; },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; },
      removeAttribute(key) { delete this.attributes[key]; },
      blur() { this.blurred = true; },
    };
    return node;
  };
  const button = (label, className = "", onClick = null) => {
    const node = element("button", className, label);
    node.type = "button";
    node.onclick = onClick;
    return node;
  };
  const icon = name => element("svg", `icon-${name}`);
  const selections = [], saved = [], openedPopups = [], switches = [];
  const { configureModelMenuWidth } = await import(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url));
  const context = {
    record: { backend, settings, extraSettings, capabilityError }, name: "general", selected: "codex:local",
    element, button, icon, configureModelMenuWidth, content: element("div"), controls: new Set(), message: "",
    inherit: { value: "", label: "使用原生默认" },
    booleanOptions: [{ value: "", label: "使用原生默认" }, { value: "true", label: "开启" }, { value: "false", label: "关闭" }],
    boolValue: value => value == null ? "" : String(value),
    fieldCopy: (label, description) => ({ label, description }),
    writable: () => true,
    openPopup: (trigger, opts) => openedPopups.push({ trigger, opts }),
    section(parent, label) { const card = element("section"); card.label = label; parent.append(card); return card; },
    settingSelect(key, label, options, value, transform = v => v, unsupported = false) {
      const control = element("select", "select-trigger");
      control.id = `settings-general-${key}`;
      control.options = options;
      control.value = value;
      control.settingsUnsupported = unsupported;
      control.onchange = () => {
        saved.push(JSON.parse(JSON.stringify({ [key]: transform(control.value) })));
      };
      context.controls.add(control);
      return control;
    },
    switchControl(label, value) {
      const control = element("input", "appearance-notification-switch");
      control.type = "checkbox";
      control.setAttribute("role", value == null ? "checkbox" : "switch");
      control.setAttribute("aria-label", label);
      control.checked = value === true;
      return control;
    },
    addSwitch(card, key, label, description, value, unsupported = false) {
      switches.push({ card, key, label, description, value, unsupported });
    },
    addSelect(card, key, label, description, options, value, transform) {
      selections.push({ card, key, label, description, options, value, transform });
    },
    save: value => saved.push(JSON.parse(JSON.stringify(value))), sync() {},
  };
  const inputSource = (await loadHarnessAppSource()).moduleText("ui/input.js");
  rawVm.createContext(context);
  rawVm.runInContext(`${inputSource}\n${module.slice(rowStart, rowEnd)}\n${module.slice(start, end)}`, context);
  context.renderExtraSettings();
  return { context, selections, switches, saved, module };
}


test("Codex 高级选项统一包含任务清单、目标模式、持久侧边（缺字段禁用）与本地聊天压缩", async () => {
  const module = await readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8");
  const subStart = module.indexOf("  function renderSubagentsAndGeneral()");
  const subEnd = module.indexOf("  function renderCodexMemory()", subStart);
  const advStart = module.indexOf("  function renderAdvancedOptions()");
  const advEnd = module.indexOf("  function currentHiddenModelIds()", advStart);
  assert.ok(subStart >= 0 && subEnd > subStart && advStart >= 0 && advEnd > advStart);
  for (const value of [undefined, false, true]) {
    const switches = [], cards = [], extraRendered = [];
    const context = {
      record: { backend: "codex", settings: { persistentSideThreads: value }, extraSettings: [
        { id: "threadStoreCompression", group: "高级选项", kind: "boolean", label: "压缩本地聊天历史", description: "", readOnly: false }
      ] },
      content: { append() {} }, element: () => ({}),
      section(_content, label) { cards.push(label); return { label }; },
      addSwitch(card, key, label, description, checked, unsupported = false) {
        switches.push({ card, key, label, description, checked, unsupported });
      },
      appendExtraOptionRow(card, option, opts) { extraRendered.push({ card, option, opts }); },
    };
    rawVm.createContext(context); rawVm.runInContext(module.slice(advStart, advEnd), context);
    context.renderAdvancedOptions();
    const side = switches.find(control => control.key === "persistentSideThreads");
    assert.equal(side.card.label, "高级选项");
    assert.equal(side.checked, value === true);
    assert.equal(side.unsupported, value === undefined);
    assert.match(side.description, /仅影响新建侧边/);
    assert.match(side.description, /保留历史/);
    assert.deepEqual(switches.map(control => control.key), ["todo", "goals", "persistentSideThreads"]);
    assert.equal(extraRendered.length, 1);
    assert.equal(extraRendered[0].option.id, "threadStoreCompression");
    assert.equal(extraRendered[0].opts.booleanAsSwitch, true);
  }
  // Antigravity 不渲染常规与高级选项卡片，仅保留目录异常提示。
  const agyCards = [], agyAppended = [];
  const agyContext = {
    record: { backend: "antigravity", settings: {}, capabilityError: "cli offline", extraSettings: [] },
    content: { append(...nodes) { agyAppended.push(...nodes); } },
    element: (tag, cls, text) => ({ tag, cls, text }),
    section(_content, label) { agyCards.push(label); return { label }; },
    addSwitch() {}, appendExtraOptionRow() {},
  };
  rawVm.createContext(agyContext);
  rawVm.runInContext(`${module.slice(subStart, subEnd)}\n${module.slice(advStart, advEnd)}`, agyContext);
  agyContext.renderSubagentsAndGeneral();
  agyContext.renderAdvancedOptions();
  assert.deepEqual(agyCards, []);
  assert.equal(agyAppended.length, 1);
  assert.match(agyAppended[0].text, /cli offline/);
});


test("实例额外设置使用原生默认选项，只读诊断不创建可写控件", async () => {
  const options = [
    { id: "generateMemories", kind: "boolean", group: "记忆", label: "生成记忆", description: "测试", readOnly: false },
    { id: "reasoningSummary", kind: "enum", group: "输出", label: "思考摘要", description: "测试",
      readOnly: false, options: [{ value: "detailed", label: "详细" }] },
    { id: "legacyJsRepl", kind: "boolean", group: "诊断", label: "旧开关", description: "", readOnly: true,
      readOnlyReason: "原生已移除", options: [] },
    { id: "invalidValue", kind: "enum", group: "诊断", label: "无效配置", description: "", readOnly: true,
      valueInvalid: true, readOnlyReason: "配置值无效", options: [] },
  ];
  const fixture = await instanceOptionUiFixture(
    { generateMemories: null, reasoningSummary: "detailed", legacyJsRepl: true, invalidValue: null },
    options, "claude", "配置字段校验超时");
  assert.ok(fixture.context.content.children.some(node => node.textContent.includes("配置字段校验超时")),
    "即使旧功能能力可用，Claude 额外字段校验失败的实际原因仍须显示");
  assert.equal(fixture.selections.length, 2);
  assert.equal(fixture.selections[0].value, "");
  assert.equal(fixture.selections[0].options[0].label, "使用原生默认");
  assert.equal(fixture.selections[1].transform(""), null);
  assert.equal(fixture.selections[1].transform("detailed"), "detailed");
  const diagnostic = fixture.context.content.children.find(row => row.label === "诊断");
  assert.equal(diagnostic.children[0].children[1].textContent, "配置值：true");
  assert.equal(diagnostic.children[0].children[0].description, "原生已移除");
  assert.equal(diagnostic.children[1].children[1].textContent, "配置值无效");
  assert.equal(fixture.context.controls.size, 0);
});


test("实例额外数值设置拒绝非法输入和浏览器 badInput，留空才恢复原生默认", async () => {
  const fixture = await instanceOptionUiFixture({ maxConcurrentThreads: 12 }, [
    { id: "maxConcurrentThreads", kind: "integer", group: "并发", label: "子智能体并发上限", description: "测试",
      readOnly: false, min: 1, max: 2147483647 },
  ]);
  const input = [...fixture.context.controls][0];
  assert.equal(input.value, "12");
  for (const value of ["0", "1.5", "2147483648"]) {
    input.value = value; input.onchange();
    assert.equal(input.value, "12");
  }
  input.validity = { badInput: true }; input.value = ""; input.onchange();
  assert.equal(fixture.saved.length, 0, "浏览器将非法数字显示为空时不能删除已有配置");
  assert.equal(input.attributes["aria-invalid"], "true");
  input.oninput(); assert.equal(input.attributes["aria-invalid"], undefined);
  input.validity.badInput = false; input.value = "24"; input.onchange();
  assert.deepEqual(fixture.saved, [{ maxConcurrentThreads: 24 }]);
  input.value = ""; input.onchange();
  assert.deepEqual(fixture.saved[1], { maxConcurrentThreads: null });
  fixture.context.selected = "codex:other"; input.value = "48"; input.onchange();
  assert.equal(fixture.saved.length, 2, "旧控件的迟到失焦不能保存到新实例");
  fixture.context.selected = "codex:local"; fixture.context.record = { ...fixture.context.record };
  input.value = "48"; input.onchange();
  assert.equal(fixture.saved.length, 2, "重新读取后不能借用新记录的版本保存旧控件");
  assert.equal(fixture.context.content.children[0].children[0].children[1].className, "appearance-number");
});


test("实例额外设置拒绝无法确认的返回类型，并兼容未提供额外字段的旧服务", async () => {
  const fixture = await instanceOptionUiFixture({}, []);
  const start = fixture.module.indexOf("  function checkedResult(");
  const end = fixture.module.indexOf("  async function read()", start);
  const context = {
    name: "general",
    currentInstance: () => ({ backend: "claude" }),
    availableSessionInstances: () => [{ id: "claude-fixture", backend: "claude" }],
  };
  rawVm.createContext(context);
  rawVm.runInContext(fixture.module.slice(start, end), context);
  const result = {
    ok: true, instanceId: "claude-fixture", backend: "claude", revision: "r", preferenceRevision: "p",
    readOnly: false, settings: { awaySummaryEnabled: null, promptSuggestionEnabled: null,
      autoCompactPercent: 85, syncClaudeAiSkills: true },
  };
  assert.equal(context.checkedResult(result, "claude-fixture"), result);
  result.extraSettings = [
    { id: "autoCompactPercent", kind: "integer", label: "自动压缩阈值", description: "测试",
      group: "缓存与压缩", readOnly: false, min: 50, max: 98, unit: "%",
      cliPreview: "85%", defaultLabel: "95%", options: [] },
    { id: "syncClaudeAiSkills", kind: "boolean", label: "同步 Skills",
      description: "测试", group: "同步", readOnly: false, options: [] },
  ];
  assert.equal(context.checkedResult(result, "claude-fixture"), result);
  result.settings.syncClaudeAiSkills = "true";
  assert.throws(() => context.checkedResult(result, "claude-fixture"), /额外设置字段无法确认/);
  result.settings.syncClaudeAiSkills = true;
  result.extraSettings[1].readOnly = true;
  assert.throws(() => context.checkedResult(result, "claude-fixture"), /额外设置字段无法确认/);
});


test("自动压缩阈值三端统一按百分比输入（50～98%），不展示左侧预览并支持清空恢复默认", async () => {
  const fixture = await instanceOptionUiFixture({ autoCompactPercent: 85 }, [
    {
      id: "autoCompactPercent", kind: "integer", group: "缓存与压缩", label: "自动压缩阈值",
      description: "50～98%", readOnly: false, min: 50, max: 98,
      unit: "%", cliPreview: "", defaultLabel: "95%", options: [],
    },
  ]);
  const row = fixture.context.content.children[0].children[0];
  assert.equal(row.className, "appearance-field instance-setting-number-row");
  const controlBox = row.children[1];
  assert.equal(controlBox.className, "appearance-number instance-setting-number-control");
  assert.equal(controlBox.children.length, 1, "自动压缩阈值输入框左侧不展示预览文本");
  const unitWrap = controlBox.children[0];
  assert.match(unitWrap.className, /\bui-input-unit\b/);
  assert.match(unitWrap.className, /\binstance-setting-unit-input\b/);
  assert.equal(unitWrap.children[1].textContent, "%");
  const input = [...fixture.context.controls][0];
  assert.equal(input.value, "85");
  assert.equal(input.placeholder, "95%");
  for (const invalid of ["49", "99", "85.5"]) {
    input.value = invalid; input.onchange();
    assert.equal(input.value, "85");
    assert.equal(fixture.saved.length, 0);
  }
  input.value = "50"; input.onchange();
  assert.deepEqual(fixture.saved[0], { autoCompactPercent: 50 });
  input.value = "98"; input.onchange();
  assert.deepEqual(fixture.saved[1], { autoCompactPercent: 98 });
  input.value = ""; input.onchange();
  assert.deepEqual(fixture.saved[2], { autoCompactPercent: null });

  const readonlyFixture = await instanceOptionUiFixture({
    autoCompactPercent: null, compactionModel: "session", compactionPrompt: null,
  }, [
    {
      id: "autoCompactPercent", kind: "integer", group: "缓存与压缩", label: "自动压缩阈值",
      description: "测试", readOnly: true, readOnlyReason: "需要 agy 1.5.15 及以上",
      cliPreview: "原生默认（随模型）", options: [],
    },
    {
      id: "compactionModel", kind: "enum", group: "缓存与压缩", label: "压缩模型",
      description: "", readOnly: true, readOnlyReason: "暂跟随会话模型",
      options: [{ value: "session", label: "跟随会话模型" }],
    },
    {
      id: "compactionPrompt", kind: "text", group: "缓存与压缩", label: "压缩提示词",
      description: "", readOnly: true, readOnlyReason: "",
      cliPreview: "不支持", options: [],
    },
  ], "antigravity");
  const roRows = readonlyFixture.context.content.children[0].children;
  assert.equal(roRows[0].children[1].textContent, "原生默认（随模型）");
  assert.equal(roRows[1].children[1].textContent, "跟随会话模型");
  assert.equal(roRows[2].children[1].textContent, "不支持");
  assert.equal(roRows[2].children[0].description, "");
  assert.equal(readonlyFixture.context.controls.size, 0);

  // 手动压缩模型：默认关闭开关并禁用右侧 [模型 Select] [策略菜单按钮]；开启后可编辑，未设置时默认跟随会话模型 + 默认使用。
  const disabledModelFixture = await instanceOptionUiFixture({
    compactionModelEnabled: false,
    compactionModel: "session",
    compactionModelMode: "always",
  }, [
    {
      id: "compactionModel", kind: "enum", group: "缓存与压缩", label: "手动压缩模型",
      description: "仅用于手动压缩，完成后自动切回原模型。",
      readOnly: false,
      enabledKey: "compactionModelEnabled",
      enabledValue: false,
      modeKey: "compactionModelMode",
      modeValue: "always",
      modeOptions: [
        { value: "always", label: "默认使用", description: "手动压缩时始终切换" },
        { value: "cache_expired", label: "缓存失效使用", description: "无有效缓存时切换" },
      ],
      options: [
        { value: "session", label: "跟随会话模型" },
        { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      ],
    },
  ], "antigravity");
  const offRow = disabledModelFixture.context.content.children[0].children[0];
  assert.equal(offRow.className, "appearance-field instance-setting-compaction-model-row");
  assert.equal(offRow.children[1].children[0].settingsUnsupported, true);
  assert.equal(offRow.children[1].children[1].settingsUnsupported, true);
  const offSwitch = offRow.children[2];
  assert.equal(offSwitch.checked, false);
  assert.notEqual(offSwitch.settingsUnsupported, true);
  offSwitch.checked = true;
  offSwitch.onchange();
  assert.deepEqual(disabledModelFixture.saved[0], { compactionModelEnabled: true });

  const modelFixture = await instanceOptionUiFixture({
    compactionModelEnabled: true,
    compactionModel: "session",
    compactionModelMode: "always",
  }, [
    {
      id: "compactionModel", kind: "enum", group: "缓存与压缩", label: "手动压缩模型",
      description: "仅用于手动压缩，完成后自动切回原模型。",
      readOnly: false,
      enabledKey: "compactionModelEnabled",
      enabledValue: true,
      modeKey: "compactionModelMode",
      modeValue: "always",
      modeOptions: [
        { value: "always", label: "默认使用", description: "手动压缩时始终切换" },
        { value: "cache_expired", label: "缓存失效使用", description: "无有效缓存时切换" },
      ],
      options: [
        { value: "session", label: "跟随会话模型" },
        { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      ],
    },
  ], "antigravity");
  const modelRow = modelFixture.context.content.children[0].children[0];
  assert.equal(modelRow.className, "appearance-field instance-setting-compaction-model-row");
  const pairBox = modelRow.children[1];
  assert.equal(pairBox.className, "instance-setting-compaction-model-control");
  const modelSelect = pairBox.children[0];
  const modeBtn = pairBox.children[1];
  const modelSwitch = modelRow.children[2];
  assert.equal(modelSwitch.checked, true);
  assert.equal(modelSelect.tag, "select");
  assert.equal(modelSelect.settingsUnsupported, false);
  assert.equal(modeBtn.settingsUnsupported, false);
  assert.equal(modeBtn.getAttribute("aria-haspopup"), "menu");
  assert.equal(modeBtn.children[0].textContent, "默认使用");
  assert.equal(modeBtn.menuOptions.length, 2);
  assert.equal(modeBtn.menuOptions[0].selected, true);
  assert.equal(modeBtn.menuOptions[1].selected, false);
  modeBtn.menuOptions[1].action();
  assert.deepEqual(modelFixture.saved[0], { compactionModelMode: "cache_expired" });
  modelSelect.value = "gemini-3.8-flash";
  modelSelect.onchange();
  assert.deepEqual(modelFixture.saved[1], { compactionModel: "gemini-3.8-flash" });
  modelSelect.value = "session";
  modelSelect.onchange();
  assert.deepEqual(modelFixture.saved[2], { compactionModel: "session" });

  // 上下文大小与缓存时间：支持端提供输入/选择，不支持端展示只读「不支持」。
  const ctxAndTtlFixture = await instanceOptionUiFixture({
    contextWindow: 600000,
    promptCacheTtl: "1h",
  }, [
    {
      id: "contextWindow", kind: "integer", group: "缓存与压缩", label: "上下文大小",
      description: "最低 100,000。", readOnly: false, min: 100000, max: 10000000, unit: "TK",
      cliPreview: "600,000", defaultLabel: "原生默认", options: [],
    },
    {
      id: "promptCacheTtl", kind: "enum", group: "缓存与压缩", label: "缓存时间",
      description: "", readOnly: false,
      options: [{ value: "5m", label: "5 分钟" }, { value: "1h", label: "1 小时" }],
    },
  ], "claude");
  const ctxRow = ctxAndTtlFixture.context.content.children[0].children[0];
  assert.match(ctxRow.children[1].children[1].className, /\bui-input-unit\b/);
  assert.match(ctxRow.children[1].children[1].className, /\binstance-setting-unit-input\b/);
  assert.match(ctxRow.children[1].children[1].className, /\bis-wide\b/);
  assert.equal(ctxRow.children[1].children[1].children[1].textContent, "TK");
  const ctxInput = [...ctxAndTtlFixture.context.controls][0];
  assert.equal(ctxInput.value, "600000");
  ctxInput.value = "99999"; ctxInput.onchange();
  assert.equal(ctxAndTtlFixture.saved.length, 0);
  ctxInput.value = "500000"; ctxInput.onchange();
  assert.deepEqual(ctxAndTtlFixture.saved[0], { contextWindow: 500000 });
  ctxInput.value = ""; ctxInput.onchange();
  assert.deepEqual(ctxAndTtlFixture.saved[1], { contextWindow: null });
  assert.equal(ctxAndTtlFixture.selections[0].key, "promptCacheTtl");
  assert.equal(ctxAndTtlFixture.selections[0].value, "1h");
  assert.equal(ctxAndTtlFixture.selections[0].options[0].label, "使用原生默认");
  assert.equal(ctxAndTtlFixture.selections[0].transform(""), null);
  assert.equal(ctxAndTtlFixture.selections[0].transform("5m"), "5m");

  const agyUnsupportedFixture = await instanceOptionUiFixture({
    contextWindow: null,
    promptCacheTtl: null,
  }, [
    {
      id: "contextWindow", kind: "integer", group: "缓存与压缩", label: "上下文大小",
      description: "", readOnly: true, readOnlyReason: "建议调小下方“自动压缩阈值”。",
      cliPreview: "不支持", options: [],
    },
    {
      id: "promptCacheTtl", kind: "enum", group: "缓存与压缩", label: "缓存时间",
      description: "", readOnly: true, readOnlyReason: "",
      cliPreview: "不支持", options: [],
    },
  ], "antigravity");
  const agyRoRows = agyUnsupportedFixture.context.content.children[0].children;
  assert.equal(agyRoRows[0].children[1].textContent, "不支持");
  assert.match(agyRoRows[0].children[1].className, /\binstance-setting-readonly-value\b/);
  assert.equal(agyRoRows[0].children[0].description, "建议调小下方“自动压缩阈值”。");
  assert.equal(agyRoRows[1].children[1].textContent, "不支持");
  assert.match(agyRoRows[1].children[1].className, /\binstance-setting-readonly-value\b/);
  assert.equal(agyRoRows[1].children[0].description, "");
  assert.equal(agyUnsupportedFixture.context.controls.size, 0);

  // 设置卡片单行基线与只读值样式：与 36px Select/Button 严格等高（含底边 61px / 无底边 60px），切换实例不跳动。
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(
      ".appearance-card .appearance-field",
      "min-height",
      /^calc\(var\(--settings-control-height,\s*36px\)\s*\+\s*25px\)$/,
      { media: null },
    ),
    "设置卡片普通行最小高度应与 36px 控件高度及 1px 底边联动（61px）",
  );
  for (const selector of [
    ".appearance-card > .appearance-field:last-child",
    ".appearance-card #appearance-auto-light-setting .appearance-field",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "border-bottom", "0", { media: null })
        && sheet.hasDeclaration(
          selector,
          "min-height",
          /^calc\(var\(--settings-control-height,\s*36px\)\s*\+\s*24px\)$/,
          { media: null },
        ),
      "设置卡片无底边末行最小高度应减去 1px 底边（60px），与带 36px 控件末行完全等高",
    );
  }
  assert.ok(
    sheet.hasDeclaration(
      ".instance-setting-readonly-value",
      "min-height",
      /^var\(--settings-control-height,\s*36px\)$/,
      { media: null },
    )
      && sheet.hasDeclaration(
        ".instance-setting-readonly-value",
        "font-size",
        "var(--control-font-size-md)",
        { media: null },
      ),
    "只读描述项右侧文本应对齐 36px 控件高度与标准控件字号",
  );

  // 三端（Codex / Claude / Antigravity）未设置上下文大小时，输入框一律保持留空并显示「原生默认」占位符，左侧显示「原生默认（随模型）」。
  for (const backend of ["codex", "claude", "antigravity"]) {
    const defaultCtxFixture = await instanceOptionUiFixture({
      contextWindow: null,
    }, [
      {
        id: "contextWindow", kind: "integer", group: "缓存与压缩", label: "上下文大小",
        description: backend === "codex" ? "覆盖所有模型。" : "最低 100,000。",
        readOnly: false, min: backend === "codex" ? 32000 : 100000, max: 10000000, unit: "TK",
        cliPreview: "原生默认（随模型）", defaultLabel: "原生默认", options: [],
      },
    ], backend);
    const input = [...defaultCtxFixture.context.controls][0];
    assert.equal(input.value, "", `${backend} 未配置时输入框应保持留空`);
    assert.equal(input.placeholder, "原生默认");
    input.value = "600000"; input.onchange();
    assert.deepEqual(defaultCtxFixture.saved[0], { contextWindow: 600000 });
  }
});


test("设置页操作栏统一置于卡片外部底部，左状态右按钮同行且按钮变体与保存文案一致", async () => {
  // 1) 权限页：操作栏与状态移出 .instance-permissions-card，置于卡片外部下方 .settings-page-footer，文案统一为「保存」。
  const perm = permissionSettingsHarness(async () => permissionRecord("codex:local", { approvalPolicy: "on-request" }));
  assert.equal(perm.page.children.length, 3);
  const permCard = perm.page.children[1];
  const permFooter = perm.page.children[2];
  assert.match(permCard.className, /\binstance-permissions-card\b/);
  assert.equal(permCard.children.length, 2, "权限卡片内只保留实例选择与字段列表，不含状态与按钮");
  assert.match(permFooter.className, /\bsettings-page-footer\b/);
  assert.equal(permFooter.children[0].className, "appearance-hint permission-settings-status");
  assert.equal(permFooter.children[1].children[0].textContent, "重新读取");
  assert.match(permFooter.children[1].children[0].className, /\bui-button--secondary\b/);
  assert.equal(permFooter.children[1].children[1].textContent, "保存");
  assert.match(permFooter.children[1].children[1].className, /\bui-button--primary\b/);

  // 2) 自定义指令、会话命名、会话实例与样式契约：全部采用卡片外 .settings-page-footer，重读统一 secondary，API 底栏间距 12px。
  const [dialogJs, namingJs, instanceJs] = await Promise.all([
    readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/conversation-naming.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
  ]);
  const sheet = loadHarnessCss();
  assert.match(
    dialogJs,
    /<\/textarea>\s*<\/div>[\s\S]*?<div class="settings-page-footer instruction-footer">[\s\S]*?id="instruction-reload" class="ui-button ui-button--secondary ui-button--md"[^>]*>重新读取<\/button><button id="instruction-save"[^>]*>保存<\/button>/,
    "自定义指令操作栏应位于 .appearance-instructions-card 外部下方，且保存文案统一为「保存」"
  );
  assert.match(
    namingJs,
    /const reload = createButton\(\{[^}]*label: "重新读取"[^}]*variant: "secondary"[\s\S]*?const footer = element\("div", "settings-page-footer conversation-naming-footer"\);/,
    "会话命名重读按钮应统一为 secondary 并置于卡片外 .settings-page-footer"
  );
  assert.match(
    instanceJs,
    /const reload = createButton\(\{[^}]*label: "重新读取"[^}]*variant: "secondary"[\s\S]*?const footer = element\("div", "settings-page-footer instance-settings-footer"\);/,
    "会话实例/扩展页重读按钮应统一为 secondary 并置于卡片外 .settings-page-footer"
  );
  // 通过结构化 rule.order 校验级联顺序，免疫多文件拆分与 @layer 包裹。
  const textareaHoverRules = sheet.findRules(".ui-textarea:hover:not(:disabled,:focus)");
  const instructionHoverBgRule = sheet
    .findRules("#appearance-instructions-page .instruction-content:hover:not(:disabled,:focus)")
    .find(rule =>
      rule.declarations.some(decl => decl.prop === "background" && /^var\(--composer-bg,\s*var\(--bg\)\)$/.test(decl.value)),
    );
  assert.ok(instructionHoverBgRule, "自定义指令编辑区 hover 时应保持原背景色不高亮");
  assert.ok(
    textareaHoverRules.length > 0 && instructionHoverBgRule.order > textareaHoverRules.at(-1).order,
    "自定义指令编辑区去 hover 规则须位于 .ui-textarea:hover 之后并以 ID 特指度稳定覆盖",
  );
  assert.equal(
    sheet.findRules(/\.settings-prompt-dialog\s+\.instruction-content:hover/).length,
    0,
    "自定义指令去 hover 规则不得误伤独立提示词弹窗编辑器",
  );
  assert.ok(
    sheet.hasDeclaration(".settings-page-footer", "display", "flex", { media: null })
      && sheet.hasDeclaration(".settings-page-footer", "align-items", "flex-start", { media: null })
      && sheet.hasDeclaration(".settings-page-footer", "justify-content", "space-between", { media: null })
      && sheet.hasDeclaration(".settings-page-footer", "gap", "12px", { media: null }),
    "统一底栏应采用左状态右按钮同行顶对齐排布与 12px 间距，多行报错不漂移右侧按钮",
  );
  assert.ok(
    sheet.hasDeclaration(".instance-api-footer-actions", "display", "flex", { media: null })
      && sheet.hasDeclaration(".instance-api-footer-actions", "align-items", "center", { media: null })
      && sheet.hasDeclaration(".instance-api-footer-actions", "gap", "12px", { media: null })
      && sheet.hasDeclaration(".instance-api-footer-actions", "margin-left", "auto", { media: null }),
    "API 设置底栏按钮间距应与全站操作栏统一为 12px",
  );

  // 3) DESIGN.md 31.1 防挤压/0增高契约与会话命名设置页移除上次命名失败提示条。
  const apiJs = await readFile(new URL("../../assets/harness/features/settings/instance-api-settings.js", import.meta.url), "utf8");
  assert.doesNotMatch(namingJs, /conversation-naming-failure/, "会话命名设置页不再展示上次自动命名失败提示条");
  assert.equal(sheet.findRules(/\.conversation-naming-failure\b/).length, 0, "样式表同步移除废弃的命名失败条样式");
  assert.match(dialogJs, /appearance-field-copy--compact/, "外观页无副标题数值与颜色行应接入 36px 紧凑错误容器");
  assert.match(dialogJs, /<\/div>\s*<!--[^>]*离线缓存[^>]*-->\s*<div id="appearance-cache-state" class="appearance-cache-banner"/, "离线缓存提示应位于常规页卡片外页末");
  assert.match(dialogJs, /<\/div>\s*<!--[^>]*背景状态[^>]*-->\s*<p id="appearance-background-status" class="appearance-background-status is-reserved"/, "背景状态提示应位于卡片外并使用固定预留槽");
  assert.match(dialogJs, /appearance-reading-font-field[\s\S]*?appearance-reading-font-control/, "文件阅读字号说明应并入行内且恢复默认按钮与输入框等高同行");
  assert.match(apiJs, /instance-api-field-error is-reserved/, "API 设置字段校验错误应使用固定预留槽");
  assert.ok(sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "display", "block", { media: null, important: true }));
  assert.ok(sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "visibility", "hidden", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".instruction-selector-field", "display", "flex", { media: null })
      && sheet.hasDeclaration(".instruction-selector-field", "flex", "0 0 200px", { media: null })
      && sheet.hasDeclaration(".instruction-selector-field", "max-width", "100%", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".permission-instance-field > span:first-child", "flex-shrink", "0", { media: null })
      && sheet.hasDeclaration(".permission-instance-field > span:first-child", "white-space", "nowrap", { media: null }),
  );
});


test("侧栏选择在重建客户端后恢复，并按设备授权隔离", () => {
  const disk = storage(), first = createSidebarPreferenceStore({ storage: disk });
  first.write('["device-a",1]', { mode: "project", chats: "manual" });
  first.write('["device-b",1]', { mode: "list" });
  const reopened = createSidebarPreferenceStore({ storage: disk });
  assert.deepEqual(reopened.read('["device-a",1]'), { mode: "project", chats: "manual" });
  assert.deepEqual(reopened.read('["device-b",1]'), { mode: "list" });
  assert.deepEqual(reopened.read('["device-a",2]'), {});
});


test("两个独立客户端的选择不会通过共享桌面配置互相覆盖", () => {
  const a = createSidebarPreferenceStore({ storage: storage() });
  const b = createSidebarPreferenceStore({ storage: storage() });
  a.write("same-desktop", { mode: "project", pinned: "manual" });
  b.write("same-desktop", { mode: "list", pinned: "updated_at" });
  assert.deepEqual(a.read("same-desktop"), { mode: "project", pinned: "manual" });
  assert.deepEqual(b.read("same-desktop"), { mode: "list", pinned: "updated_at" });
});


test("同一客户端的多页局部修改保留其它已保存选项", () => {
  const disk = storage();
  const a = createSidebarPreferenceStore({ storage: disk });
  const b = createSidebarPreferenceStore({ storage: disk });
  a.write("device", { mode: "project" });
  b.write("device", { chats: "manual" });
  a.write("device", { pinned: "updated_at" });
  assert.deepEqual(b.read("device"), { mode: "project", chats: "manual", pinned: "updated_at" });
});


test("损坏或未来版本偏好不会当成有效数据，未知字段不进入保存结果", () => {
  const disk = storage(), store = createSidebarPreferenceStore({ storage: disk });
  store.write("device", { mode: "list", unknown: "not-a-preference", projects: "invalid" });
  assert.deepEqual(store.read("device"), { mode: "list" });
  const key = [...disk.records.keys()][0];
  disk.records.set(key, "{broken");
  assert.deepEqual(store.read("device"), {});
  disk.records.set(key, JSON.stringify({ version: 999, preferences: { mode: "project" } }));
  assert.deepEqual(store.read("device"), {});
  assert.throws(() => store.write("", { mode: "project" }), /授权范围/);
});


test("存储事件只匹配当前授权范围", () => {
  const disk = storage(), store = createSidebarPreferenceStore({ storage: disk });
  store.write("device-a", { mode: "project" });
  const key = [...disk.records.keys()][0];
  assert.equal(store.ownsStorageEvent("device-a", { key }), true);
  assert.equal(store.ownsStorageEvent("device-b", { key }), false);
  assert.equal(store.ownsStorageEvent(null, { key }), false);
});


test("最近置顶分组显隐保存布尔值，与排序和设备授权分别隔离", () => {
  const disk = storage(), store = createSidebarPreferenceStore({ storage: disk });
  store.write("device-a", { showPinned: true, pinned: "manual" });
  store.write("device-a", { mode: "list" });
  assert.deepEqual(store.read("device-a"), { mode: "list", pinned: "manual", showPinned: true });
  assert.deepEqual(store.read("device-b"), {});
  store.write("device-a", { showPinned: false });
  assert.deepEqual(createSidebarPreferenceStore({ storage: disk }).read("device-a"),
    { mode: "list", pinned: "manual", showPinned: false });
  store.write("device-a", { showPinned: "true" });
  assert.equal(store.read("device-a").showPinned, false, "字符串不能被误当作已勾选");
});


test("后台任务明确不支持后清除旧终端并停止轮询，切换连接重新核对", async () => {
  const source = await readFile(new URL("../../assets/harness/background-tasks.js", import.meta.url), "utf8");
  const timers = new Map(), listeners = new Map();
  let nextTimer = 0, calls = 0, changes = 0;
  let scope = { id: "a", connected: true, poll: true, scope: "a:1" };
  let reply = { ok: true, threadId: "a", supported: false, reason: "无法区分后台任务与普通命令",
    items: [{ id: "legacy", kind: "shell", status: "running" }] };
  const context = rawVm.createContext({
    AbortController,
    document: { hidden: false, addEventListener: (name, action) => listeners.set(name, action),
      removeEventListener: name => listeners.delete(name) },
    setTimeout: action => { const id = ++nextTimer; timers.set(id, action); return id; },
    clearTimeout: id => timers.delete(id)
  });
  rawVm.runInContext(source.replace(/^export /gm, ""), context);
  const watcher = context.watchTaskList(() => scope, async () => { ++calls; return reply; }, () => ++changes);
  watcher.value();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); assert.equal(changes, 1);
  assert.equal(watcher.value().supported, false);
  assert.equal(watcher.value().items.length, 0, "服务明确不支持时不能展示附带的旧终端条目");
  assert.equal(timers.size, 0, "能力缺失不应每几秒重新查询");
  assert.match(watcher.value().reason, /普通命令/);
  scope = { ...scope, scope: "a:2" };
  reply = { ok: true, threadId: "a", items: [{ id: "native", kind: "shell", status: "running" }] };
  watcher.value();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(watcher.value().items[0].id, "native", "换连接后不能沿用旧能力结果");
  assert.equal(timers.size, 1, "未声明不支持的既有实例继续按原协议读取");
  watcher.dispose();
  assert.equal(timers.size, 0); assert.equal(listeners.size, 0);
});


test("Codex 短后台任务在两个慢轮询之间核实，结束及切换时丢弃在途快照", async () => {
  const source = await readFile(new URL("../../assets/harness/background-tasks.js", import.meta.url), "utf8");
  let time = 0, seq = 0, scope = { id: "a", scope: "dev:a", connected: true, poll: true };
  const pending = [], timers = new Map(), doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const vm = rawVm.createContext({ AbortController, document: doc, Date: { now: () => time },
    clearTimeout: id => timers.delete(id),
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: time + ms }); return id; } });
  rawVm.runInContext(source.replace(/^export /gm, ""), vm);
  const watcher = vm.watchTaskList(() => scope, (id, signal) => new Promise(resolve => pending.push({ id, signal, resolve })), () => {});
  const answer = async (index, items) => {
    pending[index].resolve({ ok: true, threadId: pending[index].id, items });
    await new Promise(resolve => setImmediate(resolve));
  };
  const advance = async until => {
    for (;;) {
      const next = [...timers].sort((a,b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      time = next[1].at; timers.delete(next[0]); next[1].fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    time = until;
  };
  const cmd = { type: "commandExecution", id: "call" }, task = { id: "call", status: "running" };
  watcher.value(); await answer(0, []);
  watcher.observe("other", "item/started", cmd);
  await advance(1500); assert.equal(pending.length, 1);
  watcher.observe("a", "item/started", cmd);
  await advance(2500); assert.equal(pending.length, 2);
  assert.equal(watcher.value().items.length, 0, "开始事件不能点亮普通命令");
  await answer(1, []); // 前台等待尚未转后台。
  watcher.observe("a", "turn/completed"); await advance(2600); await answer(2, [task]);
  assert.equal(watcher.value().items[0].id, "call", "不等原先的 7 秒空列表轮询");
  await advance(3600);
  watcher.observe("a", "item/completed", cmd);
  watcher.observe("a", "turn/completed");
  assert.equal(pending.length, 4, "多个事件共享同一在途请求");
  await answer(3, [task]); await advance(3700); await answer(4, []);
  assert.equal(watcher.value().items.length, 0);
  watcher.observe("a", "turn/completed"); await advance(3800);
  scope = { ...scope, id: "b", scope: "dev:b" }; watcher.value();
  assert.ok(pending[5].signal.aborted); await answer(6, []); await answer(5, [task]);
  assert.equal(watcher.value().items.length, 0, "旧会话迟到的快照不能点亮新会话");
  watcher.dispose(); assert.equal(timers.size, 0);
});

test("后台任务只接受当前运行记录，明确空列表优先于旧摘要，不编造时长", () => {
  const items = normalizeBackgroundTasks([
    { id: "a", kind: "local_bash", name: "<原生命令>", status: "running", elapsedMs: 0 },
    { id: "a", name: "重复" }, { id: "done", status: "completed" },
    { id: "ambient", ambient: true }, { id: "" },
    { id: "b", kind: "monitor", name: "", elapsedMs: -1 }
  ]);
  assert.deepEqual(items, [
    { id: "a", kind: "shell", name: "<原生命令>", icon: "terminal", count: 1, elapsedMs: 0 },
    { id: "b", kind: "monitor", name: "监控", icon: "eye", count: 1, elapsedMs: null }
  ]);
  assert.equal(backgroundTaskCount(items), 2);
  assert.deepEqual(normalizeBackgroundTasks([], "2 shells"), []);
  assert.equal(backgroundTaskCount(normalizeBackgroundTasks(null, "2 shells, 1 monitor")), 3);
  assert.equal(backgroundTaskCount(normalizeBackgroundTasks(null, "background")), null);
  assert.deepEqual(normalizeBackgroundTasks(null, "0 shells"), []);
});


test("后台任务的菜单提示与侧边未读独立组合，归零恢复原说明", () => {
  const classes = new Set(), attrs = new Map();
  const trigger = { classList: { contains: name => classes.has(name) },
    getAttribute: name => attrs.get(name), setAttribute: (name, value) => attrs.set(name, value) };
  classes.add("has-unread-side-thread");
  updateSessionMenuAria(trigger);
  assert.equal(trigger.title, "会话菜单，有未读的侧边会话");
  classes.add("has-background-tasks"); attrs.set("data-background-task-count", "2");
  updateSessionMenuAria(trigger);
  assert.equal(trigger.title, "会话菜单，2 个后台任务正在执行，有未读的侧边会话");
  classes.delete("has-background-tasks");
  updateSessionMenuAria(trigger);
  assert.equal(attrs.get("aria-label"), "会话菜单，有未读的侧边会话");
});


test("后台任务结束的实时快照优先于迟到读取，不能跨会话覆盖", () => {
  const stale = { id: "a", backgroundTasks: "1 shell", backgroundTaskItems: [{ id: "old" }] };
  preserveBackgroundTaskSnapshot(stale, { id: "a", backgroundTasks: null, backgroundTaskItems: [] });
  assert.deepEqual(stale.backgroundTaskItems, []);
  assert.equal(stale.backgroundTasks, null);
  const other = { id: "b", backgroundTaskItems: [{ id: "own" }] };
  preserveBackgroundTaskSnapshot(other, stale);
  assert.deepEqual(other.backgroundTaskItems, [{ id: "own" }]);
});


test("后台任务稍后补齐时间时原位更新文字与说明，零用时有效", () => {
  const node = { textContent: "", title: "" };
  const context = rawVm.createContext({
    backgroundItems: [{ id: "a", elapsedMs: null }], backgroundTimes: [{ node, id: "a" }],
    backgroundSampledAtMs: 0, backgroundClock: () => 0, formatDurationMs,
    finiteTime: value => Number.isFinite(value) && value >= 0
  });
  rawVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("function duration("),
    sessionMenuSource.indexOf("function menuResponse(")) + sessionMenuSource.slice(
      sessionMenuSource.indexOf("  function updateBackgroundTimes("),
      sessionMenuSource.indexOf("  function syncBackgroundTasks(")), context);
  context.updateBackgroundTimes();
  assert.equal(node.textContent, "—");
  assert.equal(node.title, "未获取到任务开始时间");
  context.backgroundItems = [{ id: "a", elapsedMs: 0 }];
  context.updateBackgroundTimes();
  assert.equal(node.textContent, "0s");
  assert.equal(node.title, "执行时间");
});


test("后台任务同步不因菜单轮询重置计时，断线和会话切换清除运行提示", () => {
  let clock = 1000, renders = 0, timeUpdates = 0;
  let snapshot = { scope: "device:a", connected: true,
    items: [{ id: "task", kind: "local_bash", name: "任务", elapsedMs: 5000 }] };
  const classes = new Set(), attrs = new Map();
  const trigger = { classList: {
    contains: name => classes.has(name),
    toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); }
  }, getAttribute: name => attrs.get(name), setAttribute: (name, value) => attrs.set(name, value),
  removeAttribute: name => attrs.delete(name) };
  const context = rawVm.createContext({
    backgroundSource: null, backgroundScope: "", backgroundSummary: "", backgroundConnected: false,
    backgroundItems: [], backgroundSampledAtMs: 0, backgroundSignature: "", opened: true,
    retiredBackgroundSources: new WeakSet(),
    trigger, getBackgroundTasks: () => snapshot, backgroundClock: () => clock,
    normalizeBackgroundTasks, backgroundTaskCount, updateSessionMenuAria,
    renderBackgroundTasks: () => ++renders, updateBackgroundTimes: () => ++timeUpdates
  });
  rawVm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function syncBackgroundTasks("),
    sessionMenuSource.indexOf("  function renderBackgroundTasks(")), context);
  context.syncBackgroundTasks();
  assert.equal(context.backgroundSampledAtMs, 1000);
  assert.equal(renders, 1);
  clock = 3000; context.syncBackgroundTasks();
  assert.equal(context.backgroundSampledAtMs, 1000, "相同快照只续计，不重置基准");
  snapshot = { ...snapshot, items: [{ ...snapshot.items[0], elapsedMs: 7000 }] };
  context.syncBackgroundTasks();
  assert.equal(renders, 1, "仅执行时间变化不重建菜单");
  assert.equal(timeUpdates, 1);
  snapshot = { ...snapshot, connected: false };
  context.syncBackgroundTasks();
  assert.equal(classes.has("has-background-tasks"), false);
  assert.equal(context.backgroundItems.length, 0);
  snapshot = { ...snapshot, connected: true };
  context.syncBackgroundTasks();
  assert.equal(context.backgroundItems.length, 0, "连接恢复不能让断线前的同一份任务快照复活");
  snapshot = { ...snapshot, items: [{ ...snapshot.items[0], elapsedMs: 9000 }] };
  context.syncBackgroundTasks();
  assert.equal(context.backgroundItems.length, 1, "重新读取到任务后再恢复运行提示");
  snapshot = { scope: "device:b", connected: true, items: [] };
  context.syncBackgroundTasks();
  assert.equal(context.backgroundItems.length, 0);
  assert.equal(trigger.title, "会话菜单");
});


test("正文文件引用接受相对和绝对路径，纯文件名及文件名行号保持普通内容", () => {
  for (const value of ["README.md", "app.ts", "app.ts:12", "README.md#L10", "LICENSE", "README%2Emd"])
    assert.equal(localFileReference(value, true), null, value);
  for (const [value, path, line] of [
    ["src/app.ts", "src/app.ts", null], ["./README.md", "./README.md", null],
    ["src\\app.ts:12:3", "src/app.ts", 12], [".\\README.md", "./README.md", null],
    ["E:\\repo\\app.ts#L9", "E:/repo/app.ts", 9], ["/home/junes/repo/app.ts", "/home/junes/repo/app.ts", null],
    ["file:///E:/repo/app.ts", "E:/repo/app.ts", null], ["src%2Fapp.ts", "src/app.ts", null]
  ]) assert.deepEqual(localFileReference(value), { path, name: path.split("/").at(-1), line });
  for (const value of ["https://example.com/app.ts", "javascript:alert(1)", "file://other-host/app.ts"])
    assert.equal(localFileReference(value, true), null, value);
});


test("正文 Markdown 只给有路径的文字、代码和链接添加文件操作，纯文件名无文件菜单元数据", () => {
  const context = rawVm.createContext({ URL, localFileReference, isLocalSkillReferenceHref, videoPreviewMarkup: () => "",
    dependencies: { marked, Renderer, createDOMPurify: () => ({ addHook() {}, sanitize: html => html }) } });
  rawVm.runInContext(markdownRendererSource.replace(/^import .*;$/gm, "").replace(/^export /gm, "")
    + "\nglobalThis.fixture = createMarkdownRenderer(dependencies);", context);
  const plain = context.fixture.markdown("README.md `app.ts:12` [README.md](README.md)");
  assert.doesNotMatch(plain, /data-local-file-path|local-file-reference/);
  assert.match(plain, /README\.md/); assert.match(plain, /<code>app\.ts:12<\/code>/);
  const files = context.fixture.markdown("src/app.ts `./README.md` [app.ts](src/app.ts#L12)");
  assert.equal((files.match(/data-local-file-path=/g) || []).length, 3);
  assert.match(files, /data-local-file-path="src\/app\.ts" data-local-file-line="12"/);
  const artifacts = context.fixture.markdown(
    "[安装包（19.2 MiB）](E:/repo/out/setup.exe) · [便携版](E:/repo/out/portable.exe) · [ ](src/app.ts)");
  for (const [path, label] of [["E:/repo/out/setup.exe", "安装包（19.2 MiB）"],
    ["E:/repo/out/portable.exe", "便携版"], ["src/app.ts", "app.ts"]]) {
    assert.ok(artifacts.includes(`data-local-file-path="${path}" title="${path}"><span class="message-file-label">${label}</span>`));
  }
  assert.match(context.fixture.markdown("[**说明** &amp; 示例](./README.md:9)"),
    /data-local-file-line="9"[^>]*><span class="message-file-label"><strong>说明<\/strong> &amp; 示例<\/span>/);
  const imageLabel = context.fixture.markdown("[![封面](image)](./README.md)", [{ source: "image", url: "/api/images/00000000000000000000" }]);
  assert.equal((imageLabel.match(/<a\b/g) || []).length, 1, "文件标签里的图像不生成第二个交互目标");
  assert.doesNotMatch(imageLabel, /<(?:img|button)\b/);
  assert.match(imageLabel, /class="message-file-label">封面<\/span>/);
  const webLink = context.fixture.markdown("[网页](https://example.com/report)");
  assert.match(webLink, /target="_blank"[^>]*>网页<\/a>/);
  assert.doesNotMatch(webLink, /message-file-reference/);
  const documentLink = context.fixture.markdown("[文档说明](README.md)", [], { fileDocument: true });
  assert.match(documentLink, /data-local-file-path="README\.md"[^>]*>README\.md<\/a>/,
    "文件预览文档仍保留原有相对链接和展示");
  assert.doesNotMatch(documentLink, /message-file-reference/);
});


test("文件引用绑定忽略旧缓存中的纯文件名，只给真实路径绑定右键和长按", () => {
  const link = (path, messageFile = false) => ({ dataset: { localFilePath: path }, events: new Map(), icons: [],
    classList: { contains: className => messageFile && className === "message-file-reference" },
    prepend(icon) { this.icons.unshift(icon); },
    addEventListener(name, action) { this.events.set(name, action); } });
  const links = [link("README.md", true), link("app.ts:12"), link("src/app.ts", true), link("./README.md")];
  const context = rawVm.createContext({ localFileReference, icon: name => name });
  rawVm.runInContext(markdownSource.slice(markdownSource.indexOf("export function bindLocalFileReferences("),
    markdownSource.indexOf('\ndocument.addEventListener("click"')).replace(/^export /, ""), context);
  context.bindLocalFileReferences({ querySelectorAll: () => links });
  context.bindLocalFileReferences({ querySelectorAll: () => links });
  assert.equal(links[0].events.size, 0); assert.equal(links[1].events.size, 0);
  assert.deepEqual(links.map(value => value.icons), [[], [], ["document"], []]);
  for (const value of links.slice(2)) {
    assert.ok(value.events.has("contextmenu")); assert.ok(value.events.has("pointerdown"));
  }
});


function fileReferenceClickHarness({ path = "src/VolcengineTtsHttpClient.java#L12", legacy = false, allowFilename = false } = {}) {
  const opened = [], menus = [], closed = [], queries = [], timers = new Map(), state = { disabled: false };
  let timer = 0;
  const link = { dataset: { localFilePath: path }, textContent: "VolcengineTtsHttpClient.java", isConnected: true,
    classList: { contains: () => false }, events: new Map(), getBoundingClientRect: () => ({ left: 10, bottom: 30 }),
    addEventListener(name, callback) {
      this.events.set(name, [...(this.events.get(name) || []), callback]);
    } };
  const context = rawVm.createContext({ localFileReference,
    setTimeout: callback => { timers.set(++timer, callback); return timer; },
    clearTimeout: id => timers.delete(id),
    showLocalFileMenu: (...args) => menus.push(args), closeLocalFileMenu: () => closed.push(true),
  });
  rawVm.runInContext(markdownSource.slice(markdownSource.indexOf("export function bindLocalFileReferences("),
    markdownSource.indexOf('\ndocument.addEventListener("click"')).replace(/^export /, ""), context);
  const options = { allowFilename, openFile: (...args) => opened.push(["fallback", ...args]),
    ...(!legacy ? { getMenuOptions: (path, line) => {
      queries.push([path, line]);
      return [{ value: "openFile", disabled: state.disabled, action: () => opened.push(["menu", path, line]) }];
    } } : {}) };
  const bind = () => context.bindLocalFileReferences({ querySelectorAll: () => [link] }, options);
  bind();
  const fire = (name, data = {}) => {
    const event = { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 20,
      preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.immediate = true; }, ...data };
    for (const action of link.events.get(name) || []) { action(event); if (event.immediate) break; }
    return event;
  };
  return { opened, menus, closed, queries, timers, state, link, bind, fire };
}


test("正文文件引用左键执行右键菜单的打开文件动作，保留路径行号和禁用校验", () => {
  const h = fileReferenceClickHarness();
  h.bind();
  h.fire("click", { button: 2 });
  assert.equal(h.opened.length, 0);
  let otherClicks = 0;
  h.link.addEventListener("click", () => ++otherClicks);
  const click = h.fire("click");
  assert.equal(click.prevented, true);
  assert.equal(click.immediate, true);
  assert.equal(otherClicks, 0, "文件默认动作不再同时触发同一链接上的其他预览或跳转");
  assert.deepEqual(h.opened, [["menu", "src/VolcengineTtsHttpClient.java", 12]]);
  assert.equal(h.menus.length, 0, "普通左键不打开右键菜单");
  assert.equal(h.closed.length, 1);
  h.link.dataset.localFileLine = "31";
  h.fire("click");
  assert.deepEqual(h.opened.at(-1), ["menu", "src/VolcengineTtsHttpClient.java", 31]);
  h.state.disabled = true;
  h.fire("click");
  assert.equal(h.opened.length, 2, "菜单禁用时不能回退到独立 openFile 回调绕过限制");
  h.fire("contextmenu");
  h.fire("keydown", { key: "F10", shiftKey: true });
  assert.equal(h.menus.length, 2);
  assert.equal(h.opened.length, 2);
});


test("正文文件长按和拖动不误打开，下一次主动左键立即生效", () => {
  const h = fileReferenceClickHarness();
  h.fire("pointerdown");
  [...h.timers.values()].at(-1)();
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.menus.length, 1);
  assert.equal(h.opened.length, 0, "长按后的合成 click 不能打开文件");
  h.fire("pointerdown");
  [...h.timers.values()].at(-1)();
  h.fire("pointerup");
  h.fire("pointerdown");
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 1, "新的主动点击不等待上次长按抑制超时");
  h.fire("pointerdown");
  h.fire("pointermove", { clientX: 40 });
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 1, "拖动不打开文件");
  h.fire("pointerdown");
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 2);
});


test("文件阅读链接保留原打开回调，正文纯文件名不新增点击行为", () => {
  const document = fileReferenceClickHarness({ legacy: true, allowFilename: true, path: "README.md#L8" });
  document.fire("click");
  assert.deepEqual(document.opened, [["fallback", "README.md", 8]]);
  const plain = fileReferenceClickHarness({ path: "README.md" });
  plain.fire("click");
  assert.equal(plain.link.events.size, 0);
  assert.equal(plain.opened.length, 0);
});


test("本机正文文件菜单按格式动态裁剪（含独立窗口打开与复制相对路径），相对路径预览基于会话 cwd，旧会话不能借用当前身份", () => {
  const opened = [], copied = [], native = [], browsers = [], previews = [];
  const context = nodeVm.createContext({ creating: false, pageLeaving: false, selectedId: "main",
    localFileReference,
    session: { transport: "desktop", device: { id: "device" } },
    thread: { id: "main", cwd: "E:\\repo\\packages\\client", instanceId: "codex:local" },
    privateInputScope: value => value?.device.id,
    desktopWindowBridge: method => method === "openPreview" ? { openPreview() {} } : null,
    matchMedia: () => ({ matches: true }),
    openWorkspacePreviewWindow: (payload, currentSession) => previews.push({ payload, transport: currentSession?.transport }),
    currentFileBrowserThreadId: () => context.selectedId, copyText: value => copied.push(value),
    openLocalFileInBrowser: path => browsers.push(path),
    fileOpenInMenu: (path, { getItem }) => ({ disabled: !getItem(), submenu: [],
      revealFile: () => { if (getItem()) native.push([path, "fileManager"]); },
      openTarget: target => { if (getItem()) native.push([path, target.target]); } }) });
  nodeVm.runInContext(sourceSection("function localFileMenuOwner("), context);
  const actions = context.localFileReferenceActions({ openFile: (...value) => opened.push(value) });
  // 代码文件按 UI-005 隐藏「浏览器打开」，保留其余六项。
  const options = actions.getMenuOptions("src/app.ts", 12);
  assert.deepEqual(Array.from(options, option => option.label), [
    "打开文件", "独立窗口打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
  ]);
  assert.equal(options[1].icon, "window");
  assert.equal(options[4].separatorBefore, true);
  assert.equal(options[5].separatorBefore, undefined);
  options[0].action(); options[1].action(); options[2].action(); options[4].action(); options[5].action();
  assert.deepEqual(browsers, []);
  assert.deepEqual(opened, [["E:/repo/packages/client/src/app.ts", 12]]);
  assert.deepEqual(JSON.parse(JSON.stringify(previews)), [{
    payload: { kind: "file", path: "E:/repo/packages/client/src/app.ts", threadId: "main", line: 12 },
    transport: "desktop"
  }]);
  assert.deepEqual(native, [["src/app.ts", "fileManager"]]);
  assert.deepEqual(copied, ["E:\\repo\\packages\\client\\src\\app.ts", "src/app.ts"]);
  // HTML 文件显示全部七项（含「浏览器打开」）。
  const htmlOptions = actions.getMenuOptions("docs/preview.html", 8);
  assert.deepEqual(Array.from(htmlOptions, option => option.label), [
    "打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
  ]);
  assert.equal(htmlOptions[2].icon, "globe");
  assert.equal(htmlOptions[5].separatorBefore, true);
  htmlOptions[2].action();
  assert.deepEqual(browsers, ["E:/repo/packages/client/docs/preview.html"]);
  // 绝对路径命中会话 cwd 时正确剥离出相对路径；工作区外绝对路径按 UI-005 直接隐藏“复制相对路径”。
  const absInside = actions.getMenuOptions("E:/repo/packages/client/src/inside.ts", null);
  absInside.find(o => o.value === "copyPath").action();
  absInside.find(o => o.value === "copyRelativePath").action();
  assert.deepEqual(copied.slice(-2), ["E:/repo/packages/client/src/inside.ts", "src/inside.ts"]);
  const absOutside = actions.getMenuOptions("C:/Users/demo/.codex/config.toml", null);
  assert.equal(absOutside.find(o => o.value === "copyPath").disabled, false);
  assert.equal(absOutside.find(o => o.value === "copyRelativePath"), undefined, "工作区外绝对路径隐藏复制相对路径");
  // 嵌套子仓库下混合斜杠 repositoryRoot（Windows 与 WSL UNC）均归一为统一反斜杠，不输出混合斜杠。
  const winNested = context.resolveFileCopyPaths("src/main.rs", {
    baseDirs: ["E:\\repo"], workspaceRelative: true, repository: "packages/app",
    repositoryRoot: "\\\\?\\E:\\repo\\packages/app",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(winNested)), {
    fullPath: "E:\\repo\\packages\\app\\src\\main.rs",
    relativePath: "packages/app/src/main.rs",
  });
  const wslNested = context.resolveFileCopyPaths("src/main.rs", {
    baseDirs: ["\\\\wsl.localhost\\Ubuntu\\home\\u\\repo"], workspaceRelative: true, repository: "packages/app",
    repositoryRoot: "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\repo\\packages/app",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(wslNested)), {
    fullPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\repo\\packages\\app\\src\\main.rs",
    relativePath: "packages/app/src/main.rs",
  });
  // 根目录工作区（盘符根目录 E:\ 与 Linux 根目录 /）也能正确提取绝对引用的相对路径。
  assert.deepEqual(JSON.parse(JSON.stringify(context.resolveFileCopyPaths("E:\\src\\main.rs", { baseDirs: ["E:\\"] }))), {
    fullPath: "E:\\src\\main.rs",
    relativePath: "src/main.rs",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(context.resolveFileCopyPaths("/etc/hosts", { baseDirs: ["/"] }))), {
    fullPath: "/etc/hosts",
    relativePath: "etc/hosts",
  });
  actions.openFile("./README.md", null);
  assert.deepEqual(opened.at(-1), ["E:/repo/packages/client/README.md", null]);
  actions.openFile("E:\\repo\\packages\\client\\src\\absolute.ts", 4);
  assert.deepEqual(opened.at(-1), ["E:/repo/packages/client/src/absolute.ts", 4]);
  context.selectedId = "other";
  options[0].action(); options[1].action(); options[2].action(); options[4].action(); options[5].action();
  htmlOptions[2].action();
  assert.equal(opened.length, 3); assert.equal(previews.length, 1); assert.equal(native.length, 1); assert.equal(copied.length, 4);
  assert.equal(browsers.length, 1, "旧菜单不能用新会话身份打开浏览器");
});


test("缓存正文先绑定文件菜单，详情和实例信息补齐后同一绑定恢复可用，旧菜单不能跨目录或授权操作", () => {
  const opened = [], copied = [], native = [];
  const context = nodeVm.createContext({ creating: false, pageLeaving: false, selectedId: "main", thread: null,
    localFileReference, session: { device: { id: "device", createdAtMs: 1 } },
    privateInputScope: value => JSON.stringify([value?.device.id, value?.device.createdAtMs]),
    currentFileBrowserThreadId: () => context.selectedId, copyText: value => copied.push(value),
    fileOpenInMenu: (path, { getItem }) => ({ disabled: !getItem(), submenu: [],
      openTarget: target => { if (getItem()) native.push([getItem().id, path, target.target]); } }) });
  nodeVm.runInContext(sourceSection("function localFileMenuOwner("), context);
  const actions = context.localFileReferenceActions({ openFile: (...value) => opened.push(value) });
  assert.ok(actions.getMenuOptions("src/app.ts", 12).every(option => option.disabled));
  context.thread = { id: "main", cwd: "E:/repo/packages/client" };
  context.thread = { ...context.thread, instanceId: "codex:local" };
  const options = actions.getMenuOptions("src/app.ts", 12);
  assert.ok(options.every(option => !option.disabled), "无需重建正文或重新绑定即可恢复菜单");
  const byValue = value => options.find(option => option.value === value);
  byValue("openFile").action(); byValue("revealFile").action(); byValue("copyPath").action(); byValue("copyRelativePath").action();
  assert.deepEqual(opened, [["E:/repo/packages/client/src/app.ts", 12]]);
  assert.deepEqual(native, [["main", "src/app.ts", "fileManager"]]);
  assert.deepEqual(copied, ["E:/repo/packages/client/src/app.ts", "src/app.ts"]);
  context.thread = { ...context.thread, cwd: "E:/other" };
  byValue("openFile").action(); byValue("revealFile").action(); byValue("copyPath").action(); byValue("copyRelativePath").action();
  assert.equal(opened.length, 1); assert.equal(native.length, 1); assert.equal(copied.length, 2);
  actions.getMenuOptions("src/app.ts", 12).find(o => o.value === "openFile").action();
  assert.deepEqual(opened.at(-1), ["E:/other/src/app.ts", 12]);
  context.session = { device: { id: "device", createdAtMs: 2 } };
  assert.ok(actions.getMenuOptions("src/app.ts", 12).every(option => option.disabled));
  actions.openFile("src/app.ts", 12);
  assert.equal(opened.length, 2, "同设备重新授权也不能复用旧正文的操作绑定");
});


test("侧边缓存文件菜单补齐父会话后使用原所属身份，切回父会话不能借用旧侧边绑定", () => {
  const native = [];
  const context = nodeVm.createContext({ creating: false, pageLeaving: false, selectedId: "side", thread: null,
    localFileReference, session: { device: { id: "device" } }, parent: null,
    privateInputScope: value => value?.device.id,
    currentFileBrowserThreadId: () => context.parent || context.selectedId, copyText() {},
    fileOpenInMenu: (path, { getItem }) => ({ disabled: !getItem(), submenu: [],
      openTarget: target => { if (getItem()) native.push([getItem().id, path, target.target]); } }) });
  nodeVm.runInContext(sourceSection("function localFileMenuOwner("), context);
  const actions = context.localFileReferenceActions({ openFile() {} });
  context.parent = "main";
  context.thread = { id: "side", cwd: "E:/repo", instanceId: "codex:local" };
  const options = actions.getMenuOptions("./README.md", null);
  assert.ok(options.every(option => !option.disabled));
  const reveal = options.find(option => option.value === "revealFile");
  reveal.action();
  assert.deepEqual(native, [["main", "./README.md", "fileManager"]]);
  context.selectedId = "main"; context.thread = { ...context.thread, id: "main" };
  reveal.action();
  assert.equal(native.length, 1);
  assert.ok(actions.getMenuOptions("./README.md", null).every(option => option.disabled));
});


test("PC 文件浏览器菜单调用本机默认浏览器接口，不构造 HTTP 预览地址或打开内置窗口", async () => {
  const h = localFileBrowserHarness();
  await h.context.openLocalFileInBrowser("docs/文件 #1.html");
  assert.deepEqual(h.requests, [["/api/workspace/open-browser", {
    threadId: "thread-1", path: "docs/文件 #1.html"
  }]]);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.notices, []);
});


test("窄版 Windows 客户端和 PC 侧边会话仍调用系统默认浏览器，侧边使用原项目身份", async () => {
  const h = localFileBrowserHarness({ desktop: false, nativeClient: true });
  await h.context.openLocalFileInBrowser("AGENTS.md");
  assert.equal(h.requests.length, 1);
  const side = localFileBrowserHarness({ desktop: false });
  side.context.workspaceSidePanel = true;
  side.context.relatedSessionView = { kind: "side", openedFromThreadId: "parent-thread" };
  await side.context.openLocalFileInBrowser("README.md");
  assert.equal(side.requests[0][1].threadId, "parent-thread");
  assert.deepEqual(side.opened, []);
});


test("Android 浏览器打开始终使用内置浏览器，不受窗口宽度影响或请求系统浏览器", async () => {
  for (const desktop of [true, false]) {
    const h = localFileBrowserHarness({ android: true, desktop });
    await h.context.openLocalFileInBrowser("docs/index.html");
    assert.deepEqual(h.requests, []);
    assert.equal(h.opened[0][0], "android");
    assert.equal(new URL(h.opened[0][1]).pathname, "/api/workspace/view/thread-1/docs/index.html");
    assert.deepEqual(h.notices, []);
  }
});


test("非 Android 窄屏网页也使用系统默认浏览器，不改成网页弹窗", async () => {
  const h = localFileBrowserHarness({ desktop: false });
  await h.context.openLocalFileInBrowser("docs/index.html");
  assert.deepEqual(h.requests, [["/api/workspace/open-browser", {
    threadId: "thread-1", path: "docs/index.html"
  }]]);
  assert.deepEqual(h.opened, []);
});
