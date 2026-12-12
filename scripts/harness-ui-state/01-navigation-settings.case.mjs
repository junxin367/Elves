import test from "node:test";
import assert from "node:assert/strict";
import { orderedListeners } from "./element.mjs";
import { moduleLoader, mockModules } from "./modules.mjs";
import { delay, cleanupStack, nextTick as flushMicrotasks } from "./fixtures.mjs";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { marked, Renderer } from "../../assets/harness/vendor/marked.esm.js";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import {
  backgroundTaskCount,
  normalizeBackgroundTasks,
  preserveBackgroundTaskSnapshot,
  updateSessionMenuAria,
} from "../../assets/harness/background-tasks.js";
import { createSelectComponent } from "../../assets/harness/ui/select.js";
import { mountInstancePermissions } from "../../assets/harness/permissions.js";

const registerCleanup = cleanupStack();
const loadFixture = moduleLoader(createHarnessModuleLoader, registerCleanup);

function storage() {
  const records = new Map();
  return {
    records,
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: key => records.delete(key),
    clear: () => records.clear(),
  };
}

function createDomEnv({ recordNodes = null } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();

  function addMapListener(map, type, fn) {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  }
  function removeMapListener(map, type, fn) {
    map.get(type)?.delete(fn);
  }

  const document = {
    activeElement: null,
    hidden: false,
    visibilityState: "visible",
    documentElement: { dataset: {} },
    body: null,
    createTextNode(text) {
      const textNode = {
        nodeType: 3,
        textContent: String(text ?? ""),
        parentNode: null,
        parentElement: null,
        remove() {
          if (this.parentNode) {
            this.parentNode.children = this.parentNode.children.filter(child => child !== this);
          }
          this.parentNode = null;
          this.parentElement = null;
        },
      };
      return textNode;
    },
    createElement(tag) {
      return createNode(tag);
    },
    querySelector(selector) {
      return document.body?.querySelector(selector) ?? null;
    },
    querySelectorAll(selector) {
      return document.body?.querySelectorAll(selector) ?? [];
    },
    addEventListener(type, fn) {
      addMapListener(docListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeMapListener(docListeners, type, fn);
    },
    _listeners: docListeners,
  };

  function matchesSimpleSelector(node, rawSelector) {
    if (!node || node.nodeType !== 1) return false;
    return rawSelector.split(",").some(rawPart => {
      const part = rawPart.trim();
      if (!part) return false;
      const idMatch = part.match(/#([a-zA-Z0-9_-]+)/);
      if (idMatch && node.id !== idMatch[1]) return false;
      const tagMatch = part.match(/^([a-z][a-z0-9-]*)/i);
      if (tagMatch && node.tag !== tagMatch[1].toLowerCase()) return false;
      const classMatches = part.match(/\.[a-zA-Z0-9_-]+/g) || [];
      for (const cls of classMatches) {
        if (!node.classList.contains(cls.slice(1))) return false;
      }
      if (part.includes(":not(:disabled)") && node.disabled) return false;
      if (part.includes(":not([hidden])") && node.hidden) return false;
      if (part.includes(":not([inert])") && node.inert) return false;
      const attrMatches = [...part.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)];
      for (const [, name, expected] of attrMatches) {
        if (expected === undefined) {
          if (!node.hasAttribute(name)) return false;
        } else if (node.getAttribute(name) !== expected) {
          return false;
        }
      }
      return true;
    });
  }

  function createNode(tag, className = "", text = "") {
    const classes = new Set(
      String(className || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const attrs = Object.create(null);
    const listeners = new Map();
    const styleProps = Object.create(null);
    const style = new Proxy(styleProps, {
      get(target, prop) {
        if (prop === "setProperty")
          return (k, v) => {
            target[k] = String(v);
          };
        if (prop === "removeProperty")
          return k => {
            delete target[k];
          };
        return target[prop] ?? "";
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    });

    const node = {
      nodeType: 1,
      tag: String(tag).toLowerCase(),
      tagName: String(tag).toUpperCase(),
      id: "",
      textContent: String(text ?? ""),
      value: "",
      title: "",
      type: "",
      placeholder: "",
      min: "",
      max: "",
      step: "",
      tabIndex: 0,
      checked: false,
      indeterminate: false,
      disabled: false,
      readOnly: false,
      hidden: false,
      inert: false,
      isConnected: true,
      scrollTop: 0,
      parentNode: null,
      parentElement: null,
      children: [],
      dataset: {},
      style,
      attributes: attrs,
      attrs,
      get childNodes() {
        return this.children;
      },
      get firstChild() {
        return this.children[0] || null;
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(value) {
        classes.clear();
        for (const item of String(value || "")
          .split(/\s+/)
          .filter(Boolean))
          classes.add(item);
      },
      classList: {
        values: classes,
        add(...names) {
          for (const name of names) {
            for (const part of String(name || "")
              .split(/\s+/)
              .filter(Boolean))
              classes.add(part);
          }
        },
        remove(...names) {
          for (const name of names) classes.delete(name);
        },
        toggle(name, force) {
          const next = force === undefined ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains(name) {
          return classes.has(name);
        },
      },
      setAttribute(key, value) {
        attrs[key] = String(value);
      },
      getAttribute(key) {
        return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
      },
      removeAttribute(key) {
        delete attrs[key];
      },
      hasAttribute(key) {
        return Object.prototype.hasOwnProperty.call(attrs, key);
      },
      ...orderedListeners(listeners),
      dispatchEvent(event) {
        const evt = typeof event === "string" ? { type: event, target: this } : event;
        for (const fn of [...(listeners.get(evt.type) || [])]) fn.call(this, evt);
        this[`on${evt.type}`]?.(evt);
        return true;
      },
      click() {
        if (!this.disabled) this.dispatchEvent(new Event("click"));
      },
      focus() {
        document.activeElement = this;
        this.onfocus?.();
      },
      blur() {
        this.blurred = true;
        if (document.activeElement === this) document.activeElement = null;
        this.onblur?.();
      },
      scrollIntoView() {},
      getBoundingClientRect() {
        return this.rect || { left: 0, top: 0, right: 100, bottom: 36, width: 100, height: 36 };
      },
      append(...items) {
        for (const raw of items) {
          if (raw == null) continue;
          const child = typeof raw === "string" || typeof raw === "number" ? document.createTextNode(raw) : raw;
          child.remove?.();
          if (child.nodeType === 1 || child.nodeType === 3) {
            child.parentNode = this;
            child.parentElement = this;
          }
          this.children.push(child);
        }
      },
      prepend(...items) {
        for (let i = items.length - 1; i >= 0; i--) {
          const raw = items[i];
          if (raw == null) continue;
          const child = typeof raw === "string" || typeof raw === "number" ? document.createTextNode(raw) : raw;
          child.remove?.();
          if (child.nodeType === 1 || child.nodeType === 3) {
            child.parentNode = this;
            child.parentElement = this;
          }
          this.children.unshift(child);
        }
      },
      insertBefore(raw, ref) {
        if (raw == null) return raw;
        const child = typeof raw === "string" || typeof raw === "number" ? document.createTextNode(raw) : raw;
        child.remove?.();
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        if (child.nodeType === 1 || child.nodeType === 3) {
          child.parentNode = this;
          child.parentElement = this;
        }
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
          child.parentElement = null;
        }
        return child;
      },
      replaceChildren(...items) {
        for (const child of [...this.children]) child.remove?.();
        this.children = [];
        this.append(...items);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        }
        this.parentNode = null;
        this.parentElement = null;
      },
      before(value) {
        this.insertedBefore = value;
      },
      contains(target) {
        return target === this || this.children.some(child => child === target || child.contains?.(target));
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (matchesSimpleSelector(cur, selector)) return cur;
          cur = cur.parentElement || cur.parentNode;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const visit = current => {
          for (const child of current.children || []) {
            if (matchesSimpleSelector(child, selector)) out.push(child);
            if (child.children?.length) visit(child);
          }
        };
        visit(this);
        return out;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
    };
    if (recordNodes) recordNodes.push(node);
    return node;
  }

  document.body = createNode("body");

  const windowObj = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener(type, fn) {
      addMapListener(winListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeMapListener(winListeners, type, fn);
    },
    requestAnimationFrame(cb) {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
    _listeners: winListeners,
  };

  const element = (tag, className = "", text = null) => {
    const node = createNode(tag, className, text == null ? "" : text);
    return node;
  };
  const button = (text, label, action, className = "") => {
    const node = element("button", className, text);
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    if (typeof action === "function") node.addEventListener("click", action);
    return node;
  };

  return { document, window: windowObj, element, button, createNode };
}

function collectText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  const parts = [];
  if (node.textContent) parts.push(node.textContent);
  for (const child of node.children || []) {
    const text = collectText(child);
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

function findNode(root, predicate) {
  if (!root) return null;
  if (predicate(root)) return root;
  for (const child of root.children || []) {
    const hit = findNode(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function findAllNodes(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

test("会话命名设置方案 A 仅保留自动更新命名开关与精简说明，校验标题上限且不显示阈值或主题解释块", async () => {
  const nodes = [];
  const saves = [];
  const dom = createDomEnv({ recordNodes: nodes });
  const loader = loadFixture(
    [],
    {
      icons: { icon: () => dom.element("span") },
      select: {
        selectControl: (id, label) => {
          const node = dom.element("button");
          node.id = id;
          node.selectOptions = [];
          node.setAttribute("aria-label", label);
          return node;
        },
        setSelectOptions: (node, options, value) => {
          node.selectOptions = options;
          node.value = value;
        },
      },
      notice: { notice() {} },
      dialog: { openSettingsPrompt() {} },
      capabilities: { privateInputScope: () => "local" },
      instances: {
        availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
        installedSessionInstances: list => list,
      },
      instanceSettingsCache: {
        settingsPageCache: name => ({
          identity: id => `${name}:${id}`,
          peek: () => null,
          read: async () =>
            name === "naming-models"
              ? { data: [{ model: "fixture" }] }
              : { defaults: sharedStateMod.sharedSettingsState.settings.conversationNaming, status: {} },
        }),
      },
      coreActions: {
        saveSharedSettings: async (patch, base) => {
          saves.push(structuredClone({ patch, base }));
          Object.assign(sharedStateMod.sharedSettingsState.settings.conversationNaming, patch.conversationNaming);
          sharedStateMod.sharedSettingsState.revision++;
          return { settings: sharedStateMod.sharedSettingsState.settings };
        },
      },
    },
    { document: dom.document, window: dom.window },
  );

  const coreState = await loader.importModule("core/state.js");
  const sharedStateMod = await loader.importModule("features/settings/shared-state.js");
  const { mountConversationNaming } = await loader.importModule("features/settings/conversation-naming.js");

  coreState.setConnected(true);
  coreState.setSession({ readOnly: false, capabilities: { conversationNamingMessages: true } });
  Object.assign(sharedStateMod.sharedSettingsState, {
    ready: true,
    saving: false,
    revision: 1,
    epoch: "naming-settings",
    settings: defaultSharedSettings(),
  });
  Object.assign(sharedStateMod.sharedSettingsState.settings.conversationNaming, {
    enabled: true,
    model: "fixture",
    systemPrompt: "fixture",
  });

  const page = dom.element("div");
  const mounted = mountConversationNaming(page);
  registerCleanup(() => mounted.dispose());
  await mounted.show();

  const byLabel = label => nodes.find(node => node.getAttribute("aria-label") === label);
  const byId = id => nodes.find(node => node.id === id);
  const saveBtn = byLabel("保存会话命名设置");
  const titleMax = byLabel("标题长度上限");
  const refresh = byLabel("自动更新命名");
  const enabled = byLabel("自动命名");
  const lengthError = byId("conversation-naming-length-error");

  // 1) 卡片结构（方案 A）：「命名更新」卡片仅保留 1 行“自动更新命名”开关，已移除消息数/字数双阈值输入框
  const refreshSection = page.children[1];
  assert.equal(refreshSection.children[0].textContent, "命名更新");
  assert.equal(refreshSection.children[1].children.length, 1, "方案 A 命名更新卡片应仅包含自动更新命名 1 行");
  assert.equal(byLabel("消息数"), undefined);
  assert.equal(byLabel("字数"), undefined);
  assert.equal(
    nodes.find(node => node.classList.contains("conversation-naming-thresholds-row")),
    undefined,
  );
  assert.equal(refresh.disabled, false);

  // 2) 标题长度上限同步零增高校验，拦截空串、0、小数、科学计数法与超上限，并禁用保存按钮
  for (const bad of ["", "0", "9", "-1", "36.5", "1e2", "121"]) {
    titleMax.value = bad;
    titleMax.oninput();
    assert.equal(titleMax.getAttribute("aria-invalid"), "true", `标题长度 ${JSON.stringify(bad)} 应判为无效`);
    assert.equal(lengthError.hidden, false);
    assert.equal(saveBtn.disabled, true);
  }
  titleMax.value = "36";
  titleMax.oninput();
  assert.equal(titleMax.getAttribute("aria-invalid"), "false");
  assert.equal(lengthError.hidden, true);

  // 3) 关闭总开关应禁用子开关且保留原选择，关闭/重开自动更新命名可正常保存
  enabled.checked = false;
  enabled.onchange();
  assert.equal(refresh.disabled, true);
  enabled.checked = true;
  enabled.onchange();
  assert.equal(refresh.disabled, false);
  refresh.checked = false;
  refresh.onchange();
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await delay(0);
  assert.deepEqual(saves[0].patch, { conversationNaming: { refreshEnabled: false } });
  assert.equal(saves[0].base.expectedRevision, 1);

  // 4) 只读与离线态禁用控件并清除错误高亮
  titleMax.value = "9";
  titleMax.oninput();
  assert.equal(titleMax.getAttribute("aria-invalid"), "true");
  coreState.setSession({ readOnly: true, capabilities: { conversationNamingMessages: true } });
  await mounted.show();
  assert.equal(titleMax.disabled, true);
  assert.equal(titleMax.getAttribute("aria-invalid"), "false");
  assert.equal(refresh.disabled, true);
  coreState.setSession({ readOnly: false, capabilities: { conversationNamingMessages: true } });
  coreState.setConnected(false);
  await mounted.show();
  assert.equal(titleMax.disabled, true);
  assert.equal(saveBtn.disabled, true);

  // 5) 文案（含精简后的自动更新命名说明）与 CSS 清理防回归契约
  const allText = nodes.map(node => node.textContent).join(" ");
  assert.match(allText, /命名更新/);
  assert.match(allText, /主任务切换后自动更新，手动命名保持原名/);
  assert.doesNotMatch(
    allText,
    /后续标题更新|自动更新标题|检查条件|触发阈值|满足任一条件时检查|新增用户消息|新增用户文字|主题未变|压缩后|保留原标题/,
  );
  const sheet = loadHarnessCss();
  assert.equal(sheet.findRules(/\.conversation-naming-thresholds-row/).length, 0, "旧触发阈值样式应已清理");
  mounted.dispose();
});

async function navigationFixture(
  native = false,
  transport = native ? "desktop" : "remote",
  { mobile = false, android = false, desktopRemoteAccess = native && transport === "desktop" } = {},
) {
  const document = { activeElement: null, documentElement: { dataset: {} } };
  const node = (tag, className = "") => ({
    tag,
    className,
    children: [],
    attributes: {},
    dataset: {},
    hidden: false,
    isConnected: true,
    classList: {
      values: new Set(),
      add(value) {
        this.values.add(value);
      },
      toggle(value, enabled) {
        enabled ? this.values.add(value) : this.values.delete(value);
      },
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    contains(target) {
      return target === this || this.children.some(child => child === target || child.contains?.(target));
    },
    focus() {
      document.activeElement = this;
    },
    blur() {
      if (document.activeElement === this) document.activeElement = null;
    },
    append(...children) {
      for (const child of children) {
        child.remove?.();
        child.parentNode = this;
        this.children.push(child);
      }
    },
    prepend(child) {
      child.remove?.();
      child.parentNode = this;
      this.children.unshift(child);
    },
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove?.();
      this.append(...children);
    },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
      this.parentNode = null;
    },
    before(value) {
      this.insertedBefore = value;
    },
  });
  const messages = { scrollTop: 320, isConnected: true };
  const workspace = node("div", "workspace");
  const sidebar = node("aside", "sidebar");
  const sidebarContent = node("div", "sidebar-content");
  sidebar.append(sidebarContent);
  workspace.querySelector = selector =>
    selector === "#messages" ? messages : selector === "#session-sidebar" ? sidebar : null;
  const listeners = new Set();
  const media = {
    matches: mobile,
    addEventListener(type, callback) {
      assert.equal(type, "change");
      listeners.add(callback);
    },
    removeEventListener(type, callback) {
      assert.equal(type, "change");
      listeners.delete(callback);
    },
    change(value) {
      this.matches = value;
      for (const callback of listeners) callback();
    },
  };
  workspace.draft = "保留当前输入";
  const opened = [];
  const visibility = [];
  const animation = [];
  const callbacks = { settings: 0, scheduled: 0, remoteAccess: 0, logout: 0, disposed: 0 };
  const openPage = page => opened.push(page);
  openPage.setVisible = value => visibility.push(value);
  openPage.dispose = () => callbacks.disposed++;
  const settingViews = [];
  const remoteAccessViews = [];
  const state = { document, popup: undefined, navigation: null };

  const loader = loadFixture(
    [],
    {
      dom: {
        element: node,
        button: (text, label, action, className) => Object.assign(node("button", className), { label, action }),
      },
      icons: { icon: name => ({ name }) },
      popup: {
        closePopup() {},
        togglePopup: control => {
          state.popup = control;
        },
        openPopup() {},
      },
      diagnostics: { recordDiagnostic() {} },
      lazyPage: { loadDeferredModule: async () => ({ mountDesktopUpdateControl: () => () => {} }) },
      coreState: {
        session: { transport, capabilities: { management: false, desktopRemoteAccess } },
        setActiveRoute() {},
      },
      platform: { isAndroidContainer: () => android },
      approvalDeck: {
        cancelAllQuestionAutoAdvance() {},
        closeAllApprovalDeckOverlays() {},
        restoreAllComposerFocusApprovalDecks() {},
      },
    },
    {
      document,
      matchMedia: () => media,
      requestAnimationFrame: callback => animation.push(callback),
      __ELVES_CLIENT__: native ? { open() {} } : undefined,
    },
  );

  const { mountMainNavigation, disposeMainNavigation } = await loader.importModule("features/main-navigation.js");
  registerCleanup(() => disposeMainNavigation());

  const mounted = mountMainNavigation({
    workspace,
    openPage,
    openSettings: (host, { onBack }) => {
      callbacks.settings++;
      const record = { host, onBack, disposed: false };
      settingViews.push(record);
      return () => {
        record.disposed = true;
      };
    },
    openScheduledTasks: () => {
      callbacks.scheduled++;
      return () => {};
    },
    openRemoteAccess: host => {
      callbacks.remoteAccess++;
      const record = { host, disposed: false };
      remoteAccessViews.push(record);
      return () => {
        record.disposed = true;
      };
    },
    logout: () => callbacks.logout++,
  });
  state.navigation = mounted;
  const [navigation] = mounted.shell.children;
  const footer = sidebar.children.find(child => child.className.includes("mobile-sidebar-footer"));
  return {
    context: state,
    disposeMainNavigation,
    workspace,
    messages,
    callbacks,
    opened,
    visibility,
    animation,
    sidebar,
    sidebarContent,
    footer,
    media,
    listeners,
    navigation,
    settingViews,
    remoteAccessViews,
    settingsPage: mounted.settingsPage,
    remoteAccessPage: mounted.remoteAccessPage,
    settingsArea: navigation.children[1],
    buttons: navigation.children[0].children,
    settings: navigation.children[1].children[0] || footer.children[0].children[0],
    logout: footer?.children[0].children.find(child => child.id === "logout"),
  };
}

test("统一主导航固定排序，切换后保留当前会话草稿、节点与阅读位置", async () => {
  const fixture = await navigationFixture(true);
  assert.deepEqual(
    Array.from(fixture.buttons, button => button.label),
    ["会话", "定时任务", "远程会话"],
  );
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
  fixture.disposeMainNavigation();
  fixture.disposeMainNavigation();
  assert.equal(fixture.callbacks.disposed, 0);
});

test("网页和 Android 不提供管理入口，伪造客户端标记也不能打开远程管理页", async () => {
  for (const native of [false, true]) {
    const fixture = await navigationFixture(native, "remote");
    assert.deepEqual(
      Array.from(fixture.buttons, button => button.label),
      ["会话"],
    );
    for (const page of ["proxy", "sessions", "remoteAccess"]) fixture.context.navigation.choose(page);
    assert.deepEqual(fixture.opened, []);
    assert.equal(fixture.callbacks.remoteAccess, 0);
    assert.equal(fixture.workspace.hidden, false);
  }
  const withoutCapability = await navigationFixture(true, "desktop", { desktopRemoteAccess: false });
  assert.deepEqual(
    Array.from(withoutCapability.buttons, button => button.label),
    ["会话", "定时任务"],
  );
  withoutCapability.context.navigation.choose("remoteAccess");
  assert.equal(withoutCapability.callbacks.remoteAccess, 0);
});

test("导航底部设置按客户端区分：Windows 直接打开，网页仅有设置和退出", async () => {
  const web = await navigationFixture();
  web.settings.action();
  assert.equal(web.context.popup, web.settings);
  assert.deepEqual(
    Array.from(web.settings.menuOptions, entry => entry.label),
    ["设置", "退出"],
  );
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
  const input = {
    blur() {
      blurred = true;
      assert.equal(settingViews[0].disposed, false);
    },
  };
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
    assert.deepEqual(
      fixture.footer.children[0].children.map(child => child.id),
      ["appearance-button", "logout"],
    );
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
  fixture.disposeMainNavigation();
  fixture.disposeMainNavigation();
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
  await withHarnessMocks(
    mockModules(["api", "dialog"], {
      button: { createButton() {}, setButtonLabel() {}, setButtonLoading() {} },
      clipboard: { copyText: async () => true },
      dom: { button() {}, element() {} },
      icons: { icon() {} },
      input: { createActionInput() {}, createTextInput() {} },
      notice: { notice() {} },
      switch: { createSwitch() {}, setSwitchState() {} },
    }),
    async loader => {
      const { normalizeFrpServerAddress, frpPublicOrigin, remoteAccessValidation } =
        await loader.importModule("features/remote-access.js");
      assert.equal(normalizeFrpServerAddress("https://frp.example.com:7443/path"), "frp.example.com");
      assert.equal(
        frpPublicOrigin({ serverAddr: "https://frp.example.com:7000", remotePort: 8443, publicOrigin: "" }),
        "http://frp.example.com:8443",
      );
      assert.equal(
        frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 8443, publicOrigin: "https://chat.example.com" }),
        "https://chat.example.com",
      );
      assert.equal(
        remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 0 }),
        null,
      );
      assert.equal(
        remoteAccessValidation({ enabled: true, bindHost: "0.0.0.0", port: 45222, deviceSessionHours: 0 }),
        "远程会话网页仅允许监听本机回环地址。",
      );
      assert.equal(
        remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 70000, deviceSessionHours: 0 }),
        "端口必须在 1–65535 之间。",
      );
      assert.equal(
        remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45221, deviceSessionHours: 0 }),
        "端口 45221（本地代理）与 45223（Elves 本机入口）为保留端口，请使用其他端口。",
      );
      assert.equal(
        remoteAccessValidation({ enabled: false, bindHost: "127.0.0.1", port: 45223, deviceSessionHours: 0 }),
        "端口 45221（本地代理）与 45223（Elves 本机入口）为保留端口，请使用其他端口。",
      );
      assert.equal(
        remoteAccessValidation({ enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 999 }),
        "设备授权有效期必须在 1–720 小时之间。",
      );
    },
  );
});

test("独立客户端忽略历史远程登录标记，网页和 Android 保留密码登录要求", async () => {
  for (const native of [false, true]) {
    const values = new Map([["elves-auth-required", "1"]]);
    await withHarnessMocks(
      mockModules(["dom", "paneRegistry"], {
        channels: { setRemoteChannelMeasurements() {} },
        diagnostics: { recordDiagnostic() {} },
        coreActions: { loadSidebar() {}, reloadThread() {}, selectThread() {} },
        coreState: { getConnected: () => false, getNativeConnectionVersion: () => 0 },
        capabilities: { privateInputScope: () => null },
        mainNavigation: { isElvesClient: () => native },
      }),
      async loader => {
        const connState = await loader.importModule("features/session/connection-state.js");
        connState.restoreAuthenticationRequirement();
        assert.equal(connState.initialAuthenticationRequired, !native);
        connState.setAuthenticationRequired(true);
        assert.equal(values.has("elves-auth-required"), !native);
      },
      {
        globals: {
          sessionStorage: {
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value),
            removeItem: key => values.delete(key),
          },
        },
      },
    );
  }
});

async function nativeAuthenticationFixture(failure = null) {
  let complete;
  let resolveSettled;
  let recoveries = 0;
  let connections = 0;
  let remembered = 0;
  let readyCalls = 0;
  const settled = new Promise(resolve => {
    resolveSettled = resolve;
  });
  const nativeResult = new Promise((resolve, reject) => {
    complete = () => (failure ? reject(failure) : resolve());
  });
  const tags = [];
  const messages = [];
  const marks = [];
  const dom = createDomEnv();
  const trackElement = (tag, className = "", text = null) => {
    tags.push(tag);
    if (text) messages.push(String(text));
    return dom.element(tag, className, text);
  };
  const origCreateElement = dom.document.createElement.bind(dom.document);
  dom.document.createElement = tag => {
    tags.push(tag);
    return origCreateElement(tag);
  };

  const loader = loadFixture(
    ["dialog", "api", "drafts"],
    {
      attachments: { closeActiveMediaPreviews() {} },
      channels: { clearRemoteChannels() {} },
      platform: { postPlatformMessage() {} },
      dom: {
        element: trackElement,
        button: (text, label, action, className = "") => {
          const node = trackElement("button", className, text);
          node.onclick = action;
          return node;
        },
      },
      icons: {
        icon: () => dom.element("span"),
        productLogo() {
          const mark = {};
          marks.push(mark);
          return mark;
        },
      },
      input: { createActionInput: () => ({ wrap: dom.element("div"), input: dom.element("input") }) },
      notice: { notice() {} },
      popup: { closePopup() {} },
      paneRegistry: { disposeAllConversationPanes() {} },
      lazyPage: { mountLazyPage() {} },
      coreState: { app: { replaceChildren() {} }, setSession() {}, setSidebar() {} },
      mainNavigation: { disposeMainNavigation() {}, isElvesClient: () => true },
      approvalState: { setApprovalSignature() {} },
      creationState: { resetNewChatBranch() {}, setCreationProject() {} },
      draftRestore: {
        clearPrivateInputs() {
          assert.fail("本机恢复不能清理草稿");
        },
      },
      render: { closeQuotePreviewPopover() {} },
      toolbar: { dismissQuoteSelectionOverlays() {} },
      metrics: { closeContextUsageTip() {} },
      optionsState: {
        setModelDefaults() {},
        setModels() {},
        setModelsLoadedAt() {},
        setModelsPromise() {},
        setSelectedEffort() {},
        setSelectedModel() {},
      },
      scheduledState: { setSelectedScheduledAt() {} },
      skillCatalog: {
        setMessageSkillLoadScope() {},
        setSelectedSkills() {},
        setSkillChoices() {},
        setSkillLoadVersion() {},
        setSkillLoading() {},
        setSkillRenderVersion() {},
        setSkillScope() {},
      },
      historyState: { clearAllThreadInlineErrors() {} },
      pendingStore: { savePending() {} },
      selectionState: { setSuppressAutomaticNewChat() {} },
      goalState: { setSelectedGoal() {}, stopGoalLiveTimer() {} },
      messageEdit: { setEditingMessage() {} },
      notifications: { setPendingNotificationOpen() {} },
      queueState: { setEditingQueuedMessage() {} },
      connectionState: {
        cancelConnectionProbe() {},
        connectionErrorMessage: error => String(error?.message || error || ""),
        remoteLoginClientId: () => "",
        setAuthenticationRequired(value) {
          assert.equal(value, false);
        },
        setLoginPageCleanup() {},
      },
      lifecycle: {
        async connect() {
          connections++;
        },
        disconnect() {},
        rememberPageInputs() {
          remembered++;
        },
      },
      nativeProjects: {
        async openPendingNativeProject() {
          resolveSettled();
        },
      },
      related: { resetRelatedSessions() {} },
      shellState: {
        announceAppReady() {
          readyCalls++;
          if (failure && readyCalls >= 2) resolveSettled();
        },
        setCloseMobileSidebar() {},
        setComposerScroll() {},
        setMessagesWidthAnchor() {},
        setSessionMenu() {},
        setSessionTools() {},
        setSidebarLayoutCleanup() {},
        setTaskPlanScroll() {},
        setWorkspaceOpenIn() {},
      },
      sidebarActions: { setSidebarBusy() {}, setSidebarPreferenceScope() {} },
      listState: { cancelSidebarClearableRetry() {}, sidebarPriorityRefreshSuppressions: new Set() },
    },
    {
      document: dom.document,
      window: dom.window,
      __ELVES_CLIENT__: {
        open() {},
        recoverAuthentication() {
          recoveries++;
          return nativeResult;
        },
      },
    },
  );

  const loginMod = await loader.importModule("features/session/login.js");
  return {
    loginMod,
    complete,
    waitForRecovery: async () => {
      await settled;
      await flushMicrotasks();
    },
    tags,
    messages,
    marks,
    counts: () => ({ recoveries, connections, remembered }),
  };
}

test("本机授权恢复合并重复 401 并保留草稿，不显示密码或重发写操作", async () => {
  const fixture = await nativeAuthenticationFixture();
  fixture.loginMod.requireAuthentication();
  fixture.loginMod.requireAuthentication();
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 0, remembered: 1 });
  assert.deepEqual(fixture.marks, [{ width: 40, height: 40 }], "恢复中也不能依赖样式表限制品牌图尺寸");
  fixture.complete();
  await fixture.waitForRecovery();
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 1, remembered: 1 });
  assert.equal(fixture.tags.includes("input"), false);
});

test("本机恢复失败显示真实错误和重试，不自动循环或退回远程密码登录", async () => {
  const fixture = await nativeAuthenticationFixture(new Error("Harness 本机端口不可用"));
  fixture.loginMod.requireAuthentication();
  fixture.complete();
  await fixture.waitForRecovery();
  assert.deepEqual(fixture.counts(), { recoveries: 1, connections: 0, remembered: 1 });
  assert.ok(fixture.messages.includes("Harness 本机端口不可用"));
  assert.deepEqual(fixture.marks, [
    { width: 40, height: 40 },
    { width: 40, height: 40 },
  ]);
  assert.equal(fixture.tags.includes("input"), false);
});

test("PWA 不从旧缓存恢复本机管理资源或独立文件预览", async () => {
  const handlers = new Map();
  await withHarnessMocks(
    {},
    async loader => {
      await loader.importModule("sw.js");
      for (const path of ["/management", "/management/index.html", "/management/assets/old.js", "/file-preview.html"]) {
        let pending;
        handlers.get("fetch")({
          request: { url: `https://elves.example${path}`, method: "GET" },
          respondWith(response) {
            pending = response;
          },
          waitUntil() {},
        });
        const response = await pending;
        assert.equal(response.status, 403);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
    },
    {
      globals: {
        self: {
          location: {
            href: `https://elves.example/sw.js?resources=${"a".repeat(64)}`,
            origin: "https://elves.example",
          },
          addEventListener: (type, handler) => handlers.set(type, handler),
        },
        caches: {
          open() {
            assert.fail("本机资源不能访问远程旧缓存");
          },
          keys() {
            assert.fail("本机资源不能访问远程旧缓存");
          },
        },
        fetch() {
          assert.fail("本机资源不能触发远程资源下载");
        },
      },
    },
  );
});

function defaultGeneralSettingsFor(backend, overrides = {}) {
  if (backend === "codex") {
    return { todo: false, memories: false, multiAgent: false, goals: false, ...overrides };
  }
  if (backend === "claude") {
    return { awaySummaryEnabled: null, promptSuggestionEnabled: null, ...overrides };
  }
  return { ...overrides };
}

function normalizeExtraOptionForRecord(option) {
  return { options: [], ...option };
}

async function mountInstanceSettingsFixture({
  backend = "codex",
  instanceId = `${backend}:local`,
  instances = null,
  settings = {},
  extraSettings = [],
  capabilityError = "",
  rawRecord = null,
  onRead = null,
} = {}) {
  const dom = createDomEnv();
  const saved = [];
  const openedPopups = [];
  const instanceList = instances || [
    { id: instanceId, backend, label: backend.toUpperCase(), ready: true, installed: true },
  ];
  const recordById = new Map();
  let revisionSeq = 1;

  const makeRecord = (id, b, s, extra, capErr) => ({
    ok: true,
    instanceId: id,
    backend: b,
    revision: `r${revisionSeq}`,
    preferenceRevision: `p${revisionSeq}`,
    readOnly: false,
    settings: defaultGeneralSettingsFor(b, s),
    extraSettings: (extra || []).map(normalizeExtraOptionForRecord),
    ...(capErr ? { capabilityError: capErr } : {}),
  });

  if (rawRecord) {
    recordById.set(instanceId, structuredClone(rawRecord));
  } else {
    for (const inst of instanceList) {
      recordById.set(
        inst.id,
        makeRecord(
          inst.id,
          inst.backend,
          inst.id === instanceId ? settings : {},
          inst.id === instanceId ? extraSettings : [],
          inst.id === instanceId ? capabilityError : "",
        ),
      );
    }
  }

  let selectedId = instanceId;
  const cachedById = new Map();

  const loader = loadFixture(
    ["paneRegistry", "instanceCatalog"],
    {
      icons: { icon: name => dom.element("svg", `icon-${name}`) },
      clipboard: { copyText: async () => true },
      dialog: {
        createModalDialog: () => ({ dialog: dom.element("dialog"), close() {} }),
        openSettingsPrompt: () => ({ sync() {}, close() {} }),
      },
      notice: { notice() {} },
      popup: {
        closePopup() {},
        openPopup: (trigger, opts) => openedPopups.push({ trigger, opts }),
        renderPopup() {},
        togglePopup: trigger => openedPopups.push({ trigger, opts: {} }),
        registerSelectCommitter() {},
      },
      stores: { readCache: null },
      coreActions: { loadModels: async () => {}, updateComposer() {} },
      api: {
        api: async (path, payload) => {
          if (path === "/api/settings/instance" && payload?.operation === "save") {
            saved.push(JSON.parse(JSON.stringify(payload.settings)));
            const current = recordById.get(payload.instanceId);
            revisionSeq++;
            const next = {
              ...structuredClone(current),
              revision: `r${revisionSeq}`,
              settings: { ...current.settings, ...payload.settings },
            };
            recordById.set(payload.instanceId, next);
            return structuredClone(next);
          }
          return { ok: true };
        },
      },
      capabilities: { privateInputScope: () => "scope-local" },
      instances: {
        activeInstanceId: () => instanceId,
        availableSessionInstances: () => instanceList,
        sessionInstances: instanceList,
      },
      threadCache: { invalidateModelCatalog() {} },
      optionsState: { setSelectedEffort() {} },
      instanceSettingsCache: {
        abortInstanceSettingsRead() {},
        cachedInstanceSettings: (id, sec) => cachedById.get(`${id}:${sec}`) || null,
        hydratePersistedInstanceSettings: async () => null,
        instanceSettingsIdentity: (id, sec) => `${id}:${sec}`,
        invalidateInstanceSettings: id => {
          for (const key of [...cachedById.keys()]) {
            if (key.startsWith(`${id}:`)) cachedById.delete(key);
          }
        },
        purgeInstanceSettings() {
          cachedById.clear();
        },
        readInstanceSettings: async (id, sec) => {
          if (onRead) return onRead(id, sec);
          return structuredClone(recordById.get(id));
        },
        storeInstanceSettings: (id, sec, value) => {
          cachedById.set(`${id}:${sec}`, { value, fresh: true, blocked: false });
          return value;
        },
        syncInstanceCatalogAndStore: async (_id, _sec, rec) => ({ synced: true, record: rec }),
      },
      instanceApiSettings: {
        mountInstanceApiSettings: () => ({ requestClose: async () => true, handleEscape: () => false, dispose() {} }),
      },
    },
    { document: dom.document, window: dom.window, localStorage: storage() },
  );

  const coreState = await loader.importModule("core/state.js");
  const sharedStateMod = await loader.importModule("features/settings/shared-state.js");
  const selectMod = await loader.importModule("ui/select.js");
  const { mountInstanceSettingsPage } = await loader.importModule("features/settings/instance-settings.js");

  coreState.setConnected(true);
  coreState.setSession({ readOnly: false, capabilities: {} });
  Object.assign(sharedStateMod.sharedSettingsState, {
    ready: true,
    saving: false,
    revision: 1,
    epoch: "inst-epoch",
    settings: defaultSharedSettings(),
  });

  const page = dom.element("div");
  dom.document.body.append(page);
  const mounted = mountInstanceSettingsPage({
    page,
    section: "general",
    getSelectedInstance: () => selectedId,
    setSelectedInstance: next => {
      selectedId = next;
    },
  });
  registerCleanup(() => mounted.dispose());

  await mounted.show();
  await flushMicrotasks();

  const content = page.querySelector(".instance-settings-content");
  const status = page.querySelector(".instance-settings-status");
  const sectionCard = label => {
    const sections = findAllNodes(content, n => n.tag === "section");
    const match = sections.find(sec => collectText(sec.children[0]).trim() === label);
    return match ? match.children[1] : null;
  };
  const byId = id => findNode(page, n => n.id === id);

  return {
    dom,
    page,
    content,
    status,
    mounted,
    saved,
    openedPopups,
    selectMod,
    sectionCard,
    byId,
    recordById,
    setRawRecord(id, next) {
      recordById.set(id, structuredClone(next));
      cachedById.clear();
    },
  };
}

test("Codex 高级选项统一包含任务清单、目标模式、持久侧边（缺字段禁用）与本地聊天压缩", async () => {
  for (const value of [undefined, false, true]) {
    const settings =
      value === undefined
        ? { threadStoreCompression: null }
        : { persistentSideThreads: value, threadStoreCompression: null };
    const fixture = await mountInstanceSettingsFixture({
      backend: "codex",
      settings,
      extraSettings: [
        {
          id: "threadStoreCompression",
          group: "高级选项",
          kind: "boolean",
          label: "压缩本地聊天历史",
          description: "",
          readOnly: false,
          options: [],
        },
      ],
    });
    // 缺字段时给 record.settings 补齐 threadStoreCompression 初始值以通过严格契约校验
    const advCard = fixture.sectionCard("高级选项");
    assert.ok(advCard, "Codex 应渲染高级选项卡片");
    const rows = advCard.children;
    const switches = rows.map(row => row.children[1]);
    assert.deepEqual(
      switches.map(ctrl => ctrl.id.replace("settings-general-", "")),
      ["todo", "goals", "persistentSideThreads", "threadStoreCompression"],
    );
    const sideRow = rows[2];
    const sideSwitch = sideRow.children[1];
    assert.equal(sideSwitch.checked, value === true);
    assert.equal(sideSwitch.settingsUnsupported, value === undefined);
    assert.equal(sideSwitch.disabled, value === undefined);
    const sideCopy = collectText(sideRow.children[0]);
    assert.match(sideCopy, /仅影响新建侧边/);
    assert.match(sideCopy, /保留历史/);
    const compressControl = rows[3].children[1];
    assert.equal(compressControl.tag, "input");
    assert.equal(compressControl.type, "checkbox");
    assert.equal(compressControl.getAttribute("role"), "checkbox");
  }

  // Antigravity 不渲染常规与高级选项卡片，仅保留目录异常提示。
  const agyFixture = await mountInstanceSettingsFixture({
    backend: "antigravity",
    settings: {},
    extraSettings: [],
    capabilityError: "cli offline",
  });
  const agySections = findAllNodes(agyFixture.content, n => n.tag === "section");
  assert.deepEqual(agySections, []);
  const errorHints = findAllNodes(agyFixture.content, n => n.classList.contains("error-text"));
  assert.equal(errorHints.length, 1);
  assert.match(collectText(errorHints[0]), /cli offline/);
});

test("实例额外设置使用原生默认选项，只读诊断不创建可写控件", async () => {
  const options = [
    {
      id: "generateMemories",
      kind: "boolean",
      group: "记忆",
      label: "生成记忆",
      description: "测试",
      readOnly: false,
      options: [],
    },
    {
      id: "reasoningSummary",
      kind: "enum",
      group: "输出",
      label: "思考摘要",
      description: "测试",
      readOnly: false,
      options: [{ value: "detailed", label: "详细" }],
    },
    {
      id: "legacyJsRepl",
      kind: "boolean",
      group: "诊断",
      label: "旧开关",
      description: "",
      readOnly: true,
      readOnlyReason: "原生已移除",
      options: [],
    },
    {
      id: "invalidValue",
      kind: "enum",
      group: "诊断",
      label: "无效配置",
      description: "",
      readOnly: true,
      valueInvalid: true,
      readOnlyReason: "配置值无效",
      options: [],
    },
  ];
  const fixture = await mountInstanceSettingsFixture({
    backend: "claude",
    settings: { generateMemories: null, reasoningSummary: "detailed", legacyJsRepl: true, invalidValue: null },
    extraSettings: options,
    capabilityError: "配置字段校验超时",
  });
  assert.ok(
    fixture.content.children.some(node => collectText(node).includes("配置字段校验超时")),
    "即使旧功能能力可用，Claude 额外字段校验失败的实际原因仍须显示",
  );
  const memSelect = fixture.byId("settings-general-generateMemories");
  const reasoningSelect = fixture.byId("settings-general-reasoningSummary");
  assert.ok(memSelect && reasoningSelect);
  assert.equal(memSelect.value, "");
  assert.equal(memSelect.selectOptions[0].label, "使用原生默认");
  assert.equal(reasoningSelect.value, "detailed");
  assert.equal(reasoningSelect.selectOptions[0].label, "使用原生默认");

  // 验证 Select 真实提交时 "" 归一为 null、枚举值保留原值
  assert.equal(fixture.selectMod.commitSelectValue(reasoningSelect, ""), true);
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[0], { reasoningSummary: null });
  const reasoningSelectAfter = fixture.byId("settings-general-reasoningSummary");
  assert.equal(fixture.selectMod.commitSelectValue(reasoningSelectAfter, "detailed"), true);
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[1], { reasoningSummary: "detailed" });

  const diagnostic = fixture.sectionCard("诊断");
  assert.ok(diagnostic);
  assert.equal(diagnostic.children[0].children[1].textContent, "配置值：true");
  assert.equal(diagnostic.children[0].children[0].children[1].textContent, "原生已移除");
  assert.equal(diagnostic.children[1].children[1].textContent, "配置值无效");
  const diagnosticInputs = findAllNodes(diagnostic, n => n.tag === "input" || n.tag === "button" || n.tag === "select");
  assert.equal(diagnosticInputs.length, 0);
});

test("实例额外数值设置拒绝非法输入和浏览器 badInput，留空才恢复原生默认", async () => {
  const fixture = await mountInstanceSettingsFixture({
    backend: "codex",
    instanceId: "codex:local",
    instances: [
      { id: "codex:local", backend: "codex", label: "Codex Local", ready: true, installed: true },
      { id: "codex:other", backend: "codex", label: "Codex Other", ready: true, installed: true },
    ],
    settings: { maxConcurrentThreads: 12 },
    extraSettings: [
      {
        id: "maxConcurrentThreads",
        kind: "integer",
        group: "并发",
        label: "子智能体并发上限",
        description: "测试",
        readOnly: false,
        min: 1,
        max: 2147483647,
        options: [],
      },
    ],
  });
  let input = fixture.byId("settings-general-maxConcurrentThreads");
  assert.equal(input.value, "12");
  for (const value of ["0", "1.5", "2147483648"]) {
    input.value = value;
    input.onchange();
    assert.equal(input.value, "12");
  }
  input.validity = { badInput: true };
  input.value = "";
  input.onchange();
  assert.equal(fixture.saved.length, 0, "浏览器将非法数字显示为空时不能删除已有配置");
  assert.equal(input.getAttribute("aria-invalid"), "true");
  input.oninput();
  assert.equal(input.getAttribute("aria-invalid"), null);

  input.validity.badInput = false;
  input.value = "24";
  input.onchange();
  await flushMicrotasks();
  assert.deepEqual(fixture.saved, [{ maxConcurrentThreads: 24 }]);

  input = fixture.byId("settings-general-maxConcurrentThreads");
  input.value = "";
  input.onchange();
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[1], { maxConcurrentThreads: null });

  // 验证普通数字控件（无 unit / 无 cliPreview）使用标准 .appearance-number 容器
  const concurrentCard = fixture.sectionCard("并发");
  assert.equal(concurrentCard.children[0].children[1].className, "appearance-number");

  // 切换实例后，旧控件迟到失焦不能保存到新实例
  const staleBeforeSwitch = fixture.byId("settings-general-maxConcurrentThreads");
  const instanceSelect = fixture.byId("settings-general-instance");
  assert.equal(fixture.selectMod.commitSelectValue(instanceSelect, "codex:other"), true);
  await flushMicrotasks();
  staleBeforeSwitch.isConnected = true;
  staleBeforeSwitch.value = "48";
  staleBeforeSwitch.onchange();
  await flushMicrotasks();
  assert.equal(fixture.saved.length, 2, "旧控件的迟到失焦不能保存到新实例");

  // 切回原实例并重新读取后，旧控件不能借用新记录版本保存
  assert.equal(fixture.selectMod.commitSelectValue(instanceSelect, "codex:local"), true);
  await flushMicrotasks();
  const staleBeforeReload = fixture.byId("settings-general-maxConcurrentThreads");
  await fixture.mounted.show(true);
  await flushMicrotasks();
  staleBeforeReload.isConnected = true;
  staleBeforeReload.value = "48";
  staleBeforeReload.onchange();
  await flushMicrotasks();
  assert.equal(fixture.saved.length, 2, "重新读取后不能借用新记录的版本保存旧控件");
});

test("实例额外设置拒绝无法确认的返回类型，并兼容未提供额外字段的旧服务", async () => {
  const baseResult = () => ({
    ok: true,
    instanceId: "claude-fixture",
    backend: "claude",
    revision: "r",
    preferenceRevision: "p",
    readOnly: false,
    settings: {
      awaySummaryEnabled: null,
      promptSuggestionEnabled: null,
      autoCompactPercent: 85,
      syncClaudeAiSkills: true,
    },
  });

  // 1) 兼容未提供 extraSettings 字段的旧服务
  const legacyFixture = await mountInstanceSettingsFixture({
    backend: "claude",
    instanceId: "claude-fixture",
    rawRecord: baseResult(),
  });
  assert.equal(legacyFixture.status.textContent, "");
  assert.ok(legacyFixture.byId("settings-general-awaySummaryEnabled"));

  // 2) 合法 extraSettings 正常校验通过并渲染
  const validPayload = {
    ...baseResult(),
    extraSettings: [
      {
        id: "autoCompactPercent",
        kind: "integer",
        label: "自动压缩阈值",
        description: "测试",
        group: "缓存与压缩",
        readOnly: false,
        min: 50,
        max: 98,
        unit: "%",
        cliPreview: "85%",
        defaultLabel: "95%",
        options: [],
      },
      {
        id: "syncClaudeAiSkills",
        kind: "boolean",
        label: "同步 Skills",
        description: "测试",
        group: "同步",
        readOnly: false,
        options: [],
      },
    ],
  };
  const validFixture = await mountInstanceSettingsFixture({
    backend: "claude",
    instanceId: "claude-fixture",
    rawRecord: validPayload,
  });
  assert.equal(validFixture.status.textContent, "");
  assert.ok(validFixture.byId("settings-general-autoCompactPercent"));
  assert.ok(validFixture.byId("settings-general-syncClaudeAiSkills"));

  // 3) 非法值类型（boolean 字段返回字符串 "true"）被 checkedResult 拒绝
  const invalidTypePayload = structuredClone(validPayload);
  invalidTypePayload.settings.syncClaudeAiSkills = "true";
  const invalidTypeFixture = await mountInstanceSettingsFixture({
    backend: "claude",
    instanceId: "claude-fixture",
    rawRecord: invalidTypePayload,
  });
  assert.match(invalidTypeFixture.status.textContent, /额外设置字段无法确认/);
  assert.equal(invalidTypeFixture.byId("settings-general-syncClaudeAiSkills"), null);

  // 4) readOnly: true 但缺少字符串 readOnlyReason 被 checkedResult 拒绝
  const invalidReadonlyPayload = structuredClone(validPayload);
  invalidReadonlyPayload.extraSettings[1].readOnly = true;
  const invalidReadonlyFixture = await mountInstanceSettingsFixture({
    backend: "claude",
    instanceId: "claude-fixture",
    rawRecord: invalidReadonlyPayload,
  });
  assert.match(invalidReadonlyFixture.status.textContent, /额外设置字段无法确认/);
  assert.equal(invalidReadonlyFixture.byId("settings-general-syncClaudeAiSkills"), null);
});

test("自动压缩阈值三端统一按百分比输入（50～98%），不展示左侧预览并支持清空恢复默认", async () => {
  const fixture = await mountInstanceSettingsFixture({
    backend: "codex",
    settings: { autoCompactPercent: 85 },
    extraSettings: [
      {
        id: "autoCompactPercent",
        kind: "integer",
        group: "缓存与压缩",
        label: "自动压缩阈值",
        description: "50～98%",
        readOnly: false,
        min: 50,
        max: 98,
        unit: "%",
        cliPreview: "",
        defaultLabel: "95%",
        options: [],
      },
    ],
  });
  const cacheCard = fixture.sectionCard("缓存与压缩");
  const row = cacheCard.children[0];
  assert.equal(row.className, "appearance-field instance-setting-number-row");
  const controlBox = row.children[1];
  assert.equal(controlBox.className, "appearance-number instance-setting-number-control");
  assert.equal(controlBox.children.length, 1, "自动压缩阈值输入框左侧不展示预览文本");
  const unitWrap = controlBox.children[0];
  assert.match(unitWrap.className, /\bui-input-unit\b/);
  assert.match(unitWrap.className, /\binstance-setting-unit-input\b/);
  assert.equal(unitWrap.children[1].textContent, "%");
  let input = fixture.byId("settings-general-autoCompactPercent");
  assert.equal(input.value, "85");
  assert.equal(input.placeholder, "95%");
  for (const invalid of ["49", "99", "85.5"]) {
    input.value = invalid;
    input.onchange();
    assert.equal(input.value, "85");
    assert.equal(fixture.saved.length, 0);
  }
  input.value = "50";
  input.onchange();
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[0], { autoCompactPercent: 50 });
  input = fixture.byId("settings-general-autoCompactPercent");
  input.value = "98";
  input.onchange();
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[1], { autoCompactPercent: 98 });
  input = fixture.byId("settings-general-autoCompactPercent");
  input.value = "";
  input.onchange();
  await flushMicrotasks();
  assert.deepEqual(fixture.saved[2], { autoCompactPercent: null });

  const readonlyFixture = await mountInstanceSettingsFixture({
    backend: "antigravity",
    settings: { autoCompactPercent: null, compactionModel: "session", compactionPrompt: null },
    extraSettings: [
      {
        id: "autoCompactPercent",
        kind: "integer",
        group: "缓存与压缩",
        label: "自动压缩阈值",
        description: "测试",
        readOnly: true,
        readOnlyReason: "需要 agy 1.5.15 及以上",
        cliPreview: "原生默认（随模型）",
        options: [],
      },
      {
        id: "compactionModel",
        kind: "enum",
        group: "缓存与压缩",
        label: "压缩模型",
        description: "",
        readOnly: true,
        readOnlyReason: "暂跟随会话模型",
        options: [{ value: "session", label: "跟随会话模型" }],
      },
      {
        id: "compactionPrompt",
        kind: "text",
        group: "缓存与压缩",
        label: "压缩提示词",
        description: "",
        readOnly: true,
        readOnlyReason: "",
        cliPreview: "不支持",
        options: [],
      },
    ],
  });
  const roCard = readonlyFixture.sectionCard("缓存与压缩");
  const roRows = roCard.children;
  assert.equal(roRows[0].children[1].textContent, "原生默认（随模型）");
  assert.equal(roRows[1].children[1].textContent, "跟随会话模型");
  assert.equal(roRows[2].children[1].textContent, "不支持");
  assert.equal(roRows[2].children[0].children.length, 1);
  assert.equal(findAllNodes(roCard, n => n.tag === "input" || n.tag === "button" || n.tag === "select").length, 0);

  // 手动压缩模型：默认关闭开关并禁用右侧 [模型 Select] [策略菜单按钮]；开启后可编辑，未设置时默认跟随会话模型 + 默认使用。
  const disabledModelFixture = await mountInstanceSettingsFixture({
    backend: "antigravity",
    settings: { compactionModelEnabled: false, compactionModel: "session", compactionModelMode: "always" },
    extraSettings: [
      {
        id: "compactionModel",
        kind: "enum",
        group: "缓存与压缩",
        label: "手动压缩模型",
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
    ],
  });
  const offRow = disabledModelFixture.sectionCard("缓存与压缩").children[0];
  assert.equal(offRow.className, "appearance-field instance-setting-compaction-model-row");
  assert.equal(offRow.children[1].children[0].settingsUnsupported, true);
  assert.equal(offRow.children[1].children[0].disabled, true);
  assert.equal(offRow.children[1].children[1].settingsUnsupported, true);
  assert.equal(offRow.children[1].children[1].disabled, true);
  const offSwitch = offRow.children[2];
  assert.equal(offSwitch.checked, false);
  assert.notEqual(offSwitch.settingsUnsupported, true);
  assert.equal(offSwitch.disabled, false);
  offSwitch.checked = true;
  offSwitch.onchange();
  await flushMicrotasks();
  assert.deepEqual(disabledModelFixture.saved[0], { compactionModelEnabled: true });

  const modelFixture = await mountInstanceSettingsFixture({
    backend: "antigravity",
    settings: { compactionModelEnabled: true, compactionModel: "session", compactionModelMode: "always" },
    extraSettings: [
      {
        id: "compactionModel",
        kind: "enum",
        group: "缓存与压缩",
        label: "手动压缩模型",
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
    ],
  });
  const modelRow = modelFixture.sectionCard("缓存与压缩").children[0];
  assert.equal(modelRow.className, "appearance-field instance-setting-compaction-model-row");
  const pairBox = modelRow.children[1];
  assert.equal(pairBox.className, "instance-setting-compaction-model-control");
  let modelSelect = pairBox.children[0];
  const modeBtn = pairBox.children[1];
  const modelSwitch = modelRow.children[2];
  assert.equal(modelSwitch.checked, true);
  assert.equal(modelSelect.getAttribute("aria-haspopup"), "listbox");
  assert.equal(modelSelect.classList.contains("select-trigger"), true);
  assert.equal(modelSelect.settingsUnsupported, false);
  assert.equal(modeBtn.settingsUnsupported, false);
  assert.equal(modeBtn.getAttribute("aria-haspopup"), "menu");
  assert.equal(modeBtn.children[0].textContent, "默认使用");
  assert.equal(modeBtn.menuOptions.length, 2);
  assert.equal(modeBtn.menuOptions[0].selected, true);
  assert.equal(modeBtn.menuOptions[1].selected, false);
  modeBtn.menuOptions[1].action();
  await flushMicrotasks();
  assert.deepEqual(modelFixture.saved[0], { compactionModelMode: "cache_expired" });

  modelSelect = modelFixture.byId("settings-general-compactionModel");
  assert.equal(modelFixture.selectMod.commitSelectValue(modelSelect, "gemini-3.8-flash"), true);
  await flushMicrotasks();
  assert.deepEqual(modelFixture.saved[1], { compactionModel: "gemini-3.8-flash" });

  modelSelect = modelFixture.byId("settings-general-compactionModel");
  assert.equal(modelFixture.selectMod.commitSelectValue(modelSelect, "session"), true);
  await flushMicrotasks();
  assert.deepEqual(modelFixture.saved[2], { compactionModel: "session" });

  // 上下文大小与缓存时间：支持端提供输入/选择，不支持端展示只读「不支持」。
  const ctxAndTtlFixture = await mountInstanceSettingsFixture({
    backend: "claude",
    settings: { contextWindow: 600000, promptCacheTtl: "1h" },
    extraSettings: [
      {
        id: "contextWindow",
        kind: "integer",
        group: "缓存与压缩",
        label: "上下文大小",
        description: "最低 100,000。",
        readOnly: false,
        min: 100000,
        max: 10000000,
        unit: "TK",
        cliPreview: "600,000",
        defaultLabel: "原生默认",
        options: [],
      },
      {
        id: "promptCacheTtl",
        kind: "enum",
        group: "缓存与压缩",
        label: "缓存时间",
        description: "",
        readOnly: false,
        options: [
          { value: "5m", label: "5 分钟" },
          { value: "1h", label: "1 小时" },
        ],
      },
    ],
  });
  const ctxRow = ctxAndTtlFixture.sectionCard("缓存与压缩").children[0];
  assert.match(ctxRow.children[1].children[1].className, /\bui-input-unit\b/);
  assert.match(ctxRow.children[1].children[1].className, /\binstance-setting-unit-input\b/);
  assert.match(ctxRow.children[1].children[1].className, /\bis-wide\b/);
  assert.equal(ctxRow.children[1].children[1].children[1].textContent, "TK");
  let ctxInput = ctxAndTtlFixture.byId("settings-general-contextWindow");
  assert.equal(ctxInput.value, "600000");
  ctxInput.value = "99999";
  ctxInput.onchange();
  assert.equal(ctxAndTtlFixture.saved.length, 0);
  ctxInput.value = "500000";
  ctxInput.onchange();
  await flushMicrotasks();
  assert.deepEqual(ctxAndTtlFixture.saved[0], { contextWindow: 500000 });
  ctxInput = ctxAndTtlFixture.byId("settings-general-contextWindow");
  ctxInput.value = "";
  ctxInput.onchange();
  await flushMicrotasks();
  assert.deepEqual(ctxAndTtlFixture.saved[1], { contextWindow: null });

  let ttlSelect = ctxAndTtlFixture.byId("settings-general-promptCacheTtl");
  assert.equal(ttlSelect.value, "1h");
  assert.equal(ttlSelect.selectOptions[0].label, "使用原生默认");
  assert.equal(ctxAndTtlFixture.selectMod.commitSelectValue(ttlSelect, ""), true);
  await flushMicrotasks();
  assert.deepEqual(ctxAndTtlFixture.saved[2], { promptCacheTtl: null });
  ttlSelect = ctxAndTtlFixture.byId("settings-general-promptCacheTtl");
  assert.equal(ctxAndTtlFixture.selectMod.commitSelectValue(ttlSelect, "5m"), true);
  await flushMicrotasks();
  assert.deepEqual(ctxAndTtlFixture.saved[3], { promptCacheTtl: "5m" });

  const agyUnsupportedFixture = await mountInstanceSettingsFixture({
    backend: "antigravity",
    settings: { contextWindow: null, promptCacheTtl: null },
    extraSettings: [
      {
        id: "contextWindow",
        kind: "integer",
        group: "缓存与压缩",
        label: "上下文大小",
        description: "",
        readOnly: true,
        readOnlyReason: "建议调小下方“自动压缩阈值”。",
        cliPreview: "不支持",
        options: [],
      },
      {
        id: "promptCacheTtl",
        kind: "enum",
        group: "缓存与压缩",
        label: "缓存时间",
        description: "",
        readOnly: true,
        readOnlyReason: "",
        cliPreview: "不支持",
        options: [],
      },
    ],
  });
  const agyRoCard = agyUnsupportedFixture.sectionCard("缓存与压缩");
  const agyRoRows = agyRoCard.children;
  assert.equal(agyRoRows[0].children[1].textContent, "不支持");
  assert.match(agyRoRows[0].children[1].className, /\binstance-setting-readonly-value\b/);
  assert.equal(agyRoRows[0].children[0].children[1].textContent, "建议调小下方“自动压缩阈值”。");
  assert.equal(agyRoRows[1].children[1].textContent, "不支持");
  assert.match(agyRoRows[1].children[1].className, /\binstance-setting-readonly-value\b/);
  assert.equal(agyRoRows[1].children[0].children.length, 1);
  assert.equal(findAllNodes(agyRoCard, n => n.tag === "input" || n.tag === "button" || n.tag === "select").length, 0);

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
      sheet.hasDeclaration(selector, "border-bottom", "0", { media: null }) &&
        sheet.hasDeclaration(selector, "min-height", /^calc\(var\(--settings-control-height,\s*36px\)\s*\+\s*24px\)$/, {
          media: null,
        }),
      "设置卡片无底边末行最小高度应减去 1px 底边（60px），与带 36px 控件末行完全等高",
    );
  }
  assert.ok(
    sheet.hasDeclaration(
      ".instance-setting-readonly-value",
      "min-height",
      /^var\(--settings-control-height,\s*36px\)$/,
      { media: null },
    ) &&
      sheet.hasDeclaration(".instance-setting-readonly-value", "font-size", "var(--control-font-size-md)", {
        media: null,
      }),
    "只读描述项右侧文本应对齐 36px 控件高度与标准控件字号",
  );

  // 三端（Codex / Claude / Antigravity）未设置上下文大小时，输入框一律保持留空并显示「原生默认」占位符，左侧显示「原生默认（随模型）」。
  for (const backend of ["codex", "claude", "antigravity"]) {
    const defaultCtxFixture = await mountInstanceSettingsFixture({
      backend,
      settings: { contextWindow: null },
      extraSettings: [
        {
          id: "contextWindow",
          kind: "integer",
          group: "缓存与压缩",
          label: "上下文大小",
          description: backend === "codex" ? "覆盖所有模型。" : "最低 100,000。",
          readOnly: false,
          min: backend === "codex" ? 32000 : 100000,
          max: 10000000,
          unit: "TK",
          cliPreview: "原生默认（随模型）",
          defaultLabel: "原生默认",
          options: [],
        },
      ],
    });
    const ctxDefaultInput = defaultCtxFixture.byId("settings-general-contextWindow");
    assert.equal(ctxDefaultInput.value, "", `${backend} 未配置时输入框应保持留空`);
    assert.equal(ctxDefaultInput.placeholder, "原生默认");
    ctxDefaultInput.value = "600000";
    ctxDefaultInput.onchange();
    await flushMicrotasks();
    assert.deepEqual(defaultCtxFixture.saved[0], { contextWindow: 600000 });
  }
});

function createPermissionRecord(id, settings, revision = "r1") {
  return {
    instanceId: id,
    backend: id.startsWith("claude:") ? "claude" : "codex",
    path: "/isolated/config",
    revision,
    settings,
    supportedModes: ["manual", "acceptEdits", "plan"],
  };
}

function createPermissionSettingsHarness(api) {
  const dom = createDomEnv();
  const select = createSelectComponent({
    element: dom.element,
    icon: name => dom.element("span", "icon", name),
    button: dom.button,
    togglePopup() {},
    openPopup() {},
    refreshPopup() {},
  });
  const page = dom.element("section");
  page.isConnected = true;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude:wsl:fixture", backend: "claude", label: "Claude · fixture" },
  ];
  const scope = "device-a";
  const settings = mountInstancePermissions({
    page,
    element: dom.element,
    selectControl: select.selectControl,
    setSelectOptions: select.setSelectOptions,
    setSelectValue: select.setSelectValue,
    api,
    getInstances: () => instances,
    readOnly: () => false,
    authorizationScope: () => scope,
  });
  registerCleanup(() => settings.dispose());
  return { settings, page, instances };
}

test("设置页操作栏统一置于卡片外部底部，左状态右按钮同行且按钮变体与保存文案一致", async () => {
  // 1) 权限页：操作栏与状态移出 .instance-permissions-card，置于卡片外部下方 .settings-page-footer，文案统一为「保存」。
  const perm = createPermissionSettingsHarness(async () =>
    createPermissionRecord("codex:local", { approvalPolicy: "on-request" }),
  );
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

  // 2) 真实挂载自定义指令/设置页（dialog.js）、会话命名（conversation-naming.js）、会话实例（instance-settings.js）与 API 设置（instance-api-settings.js），校验卡片外 .settings-page-footer、按钮变体与固定预留槽。
  const dom = createDomEnv();
  const textOf = node => {
    if (!node) return "";
    if (typeof node === "string") return node;
    return `${node.textContent || ""}${(node.children || []).map(textOf).join("")}`;
  };
  const findAll = (rootNode, predicate) => {
    const out = [];
    const walk = node => {
      if (!node || typeof node !== "object") return;
      if (predicate(node)) out.push(node);
      for (const ch of node.children || []) walk(ch);
    };
    walk(rootNode);
    return out;
  };

  // 2a) 会话命名页：重读按钮为 secondary 并位于卡片外 .settings-page-footer.conversation-naming-footer，且无 .conversation-naming-failure
  {
    const namingDom = createDomEnv();
    const namingPage = namingDom.element("div");
    const namingLoader = createHarnessModuleLoader({
      globals: {
        document: namingDom.document,
        window: {
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        },
        localStorage: storage(),
      },
      mocks: {
        "ui/dom.js": { $: () => null, element: namingDom.element, button: namingDom.button },
        "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
        "ui/popup.js": {
          ...(await import("../../assets/harness/ui/popup.js")),
          activePopup: null,
          closePopup() {},
          openPopup() {},
          refreshPopup() {},
          togglePopup() {},
        },
        "ui/icons.js": {
          icon: name => namingDom.element("span", "ui-icon", name),
          productLogo: () => namingDom.element("img"),
          productLogoSrc: () => "",
          promptOptimizationIcon: () => namingDom.element("span"),
          syncProductLogos() {},
          syncSessionActiveAnimations() {},
          installSessionActiveAnimationSync() {},
        },
        "features/api.js": {
          api: async () => ({ ok: true, defaults: defaultSharedSettings().conversationNaming, status: {} }),
          operationErrorState: () => null,
          receiptResultState: () => null,
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
        "features/settings/instance-settings-cache.js": {
          settingsEnvironments: () => [],
          settingsPageCache: name => ({
            identity: () => "id1",
            peek: () => null,
            invalidate() {},
            read: async () =>
              name === "naming-models"
                ? { data: [{ model: "fixture" }] }
                : { defaults: defaultSharedSettings().conversationNaming, status: {} },
          }),
        },
        "core/actions.js": { saveSharedSettings: async () => ({ settings: defaultSharedSettings() }) },
      },
    });
    registerCleanup(() => namingLoader.dispose());
    const coreState = await namingLoader.importModule("core/state.js");
    const sharedStateMod = await namingLoader.importModule("features/settings/shared-state.js");
    coreState.setConnected(true);
    coreState.setSession({
      readOnly: false,
      device: { id: "d1", createdAtMs: 1 },
      capabilities: { conversationNamingMessages: true },
    });
    Object.assign(sharedStateMod.sharedSettingsState, {
      ready: true,
      saving: false,
      revision: 1,
      epoch: "e1",
      settings: defaultSharedSettings(),
    });
    const { mountConversationNaming } = await namingLoader.importModule("features/settings/conversation-naming.js");
    const mountedNaming = mountConversationNaming(namingPage);
    registerCleanup(() => mountedNaming.dispose());
    await mountedNaming.show();
    const namingFooter = findAll(
      namingPage,
      n => n.classList.contains("settings-page-footer") && n.classList.contains("conversation-naming-footer"),
    )[0];
    assert.ok(namingFooter, "会话命名页须在卡片外渲染 .settings-page-footer.conversation-naming-footer");
    const namingReload = findAll(namingFooter, n => n.tagName === "BUTTON" && textOf(n).includes("重新读取"))[0];
    assert.ok(
      namingReload && namingReload.classList.contains("ui-button--secondary"),
      "会话命名重读按钮应统一为 secondary",
    );
    assert.equal(
      findAll(namingPage, n => n.classList.contains("conversation-naming-failure")).length,
      0,
      "会话命名设置页不再展示上次自动命名失败提示条",
    );
  }

  // 2b) 会话实例页：复用 mountInstanceSettingsFixture，校验卡片外 .settings-page-footer.instance-settings-footer 与 secondary 重读按钮
  {
    const instFixture = await mountInstanceSettingsFixture({});
    const instFooter = findAll(
      instFixture.page,
      n => n.classList?.contains("settings-page-footer") && n.classList?.contains("instance-settings-footer"),
    )[0];
    assert.ok(instFooter, "会话实例页须渲染 .settings-page-footer.instance-settings-footer");
    const instReload = findAll(instFooter, n => n.tagName === "BUTTON" && textOf(n).includes("重新读取"))[0];
    assert.ok(
      instReload && instReload.classList?.contains("ui-button--secondary"),
      "会话实例/扩展页重读按钮应统一为 secondary 并置于卡片外 .settings-page-footer",
    );
  }

  // 2c) 设置页总控（dialog.js）：真实调用 mountSettingsPage 渲染设置页模板并验证自定义指令底栏、紧凑错误槽与离线/背景预留槽结构
  {
    const dialogDom = createDomEnv();
    const screen = dialogDom.element("section");
    screen.isConnected = true;
    const stubNodes = new Map();
    const getStub = sel => {
      if (!stubNodes.has(sel)) {
        const el = dialogDom.element("div");
        el.value = "";
        el.checked = false;
        el.focus = () => {};
        el.querySelector = s => getStub(`${sel} ${s}`);
        el.querySelectorAll = () => [];
        el.closest = s => getStub(`closest:${s}`);
        el.firstElementChild = dialogDom.element("span");
        el.parentElement = dialogDom.element("div");
        el.selectOptions = [];
        stubNodes.set(sel, el);
      }
      return stubNodes.get(sel);
    };
    const dialogLoader = createHarnessModuleLoader({
      globals: {
        document: {
          ...dialogDom.document,
          createElement: tag =>
            Object.assign(dialogDom.element(tag), { getContext: () => ({ measureText: () => ({ width: 40 }) }) }),
          documentElement: dialogDom.element("html"),
          body: dialogDom.element("body"),
          head: dialogDom.element("head"),
          getElementById: id => getStub(`#${id}`),
          querySelector: sel => getStub(sel),
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: {
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        getComputedStyle: () => ({ getPropertyValue: () => "", font: "14px sans-serif" }),
        localStorage: storage(),
        sessionStorage: storage(),
        location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
        navigator: { onLine: true, userAgent: "" },
      },
      mocks: {
        "ui/dom.js": { $: sel => getStub(sel), element: dialogDom.element, button: dialogDom.button },
        "ui/popup.js": {
          ...(await import("../../assets/harness/ui/popup.js")),
          activePopup: null,
          closePopup() {},
          openPopup() {},
          refreshPopup() {},
          togglePopup() {},
        },
        "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
        "ui/icons.js": {
          icon: name => dialogDom.element("span", "ui-icon", name),
          productLogo: () => dialogDom.element("img"),
          productLogoSrc: () => "",
          promptOptimizationIcon: () => dialogDom.element("span"),
          syncProductLogos() {},
          syncSessionActiveAnimations() {},
          installSessionActiveAnimationSync() {},
        },
        "features/settings/conversation-naming.js": {
          mountConversationNaming: () => ({ show() {}, hide() {}, dispose() {} }),
          receiveConversationNaming() {},
        },
        "features/settings/instance-settings.js": {
          settingsNavigation: [
            { id: "general-group", label: "常规", items: [{ id: "general", label: "常规", icon: "settings" }] },
          ],
          instanceSettingPages: [
            { id: "types", label: "会话实例", description: "" },
            { id: "models", label: "模型与深度", description: "" },
          ],
          mountInstanceSettingsPage: () => ({ show() {}, hide() {}, dispose() {} }),
          mountShortcuts: () => ({ show() {}, hide() {}, dispose() {} }),
          readRememberedSettingsInstance: () => "",
          rememberSettingsInstance() {},
        },
        "features/settings/mcp-settings.js": {
          mountMcpSettings: () => ({ show() {}, hide() {}, preload() {}, dispose() {} }),
        },
        "features/settings/skills-settings.js": {
          mountSkillsSettings: () => ({ show() {}, hide() {}, preload() {}, dispose() {} }),
        },
        "features/settings/permissions.js": {
          mountInstancePermissions: () => ({ show() {}, hide() {}, dispose() {} }),
        },
        "features/api.js": {
          api: async () => ({ ok: true }),
          operationErrorState: () => null,
          receiptResultState: () => null,
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
      },
    });
    registerCleanup(() => dialogLoader.dispose());
    const actionsMod = await dialogLoader.importModule("core/actions.js");
    actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
    const coreState = await dialogLoader.importModule("core/state.js");
    coreState.setConnected(true);
    coreState.setSession({ readOnly: false, device: { id: "d1", createdAtMs: 1 }, capabilities: {} });
    const { mountSettingsPage } = await dialogLoader.importModule("features/appearance/dialog.js");
    const mountedDialog = mountSettingsPage(screen, { onBack() {} });
    registerCleanup(() => mountedDialog?.dispose?.());
    const html = String(screen.innerHTML || "");
    assert.match(
      html,
      /<\/textarea><\/div>\s*<\/div>[\s\S]*?<div class="settings-page-footer instruction-footer">[\s\S]*?id="instruction-reload" class="ui-button ui-button--secondary ui-button--md"[^>]*>重新读取<\/button><button id="instruction-save"[^>]*>保存<\/button>/,
      "自定义指令操作栏应位于 .appearance-instructions-card 外部下方，且保存文案统一为「保存」",
    );
    assert.match(html, /appearance-field-copy--compact/, "外观页无副标题数值与颜色行应接入 36px 紧凑错误容器");
    assert.match(
      html,
      /<\/div>\s*<!--[^>]*离线缓存[^>]*-->\s*<div id="appearance-cache-state" class="appearance-cache-banner"/,
      "离线缓存提示应位于常规页卡片外页末",
    );
    assert.match(
      html,
      /<\/div>\s*<!--[^>]*背景状态[^>]*-->\s*<p id="appearance-background-status" class="appearance-background-status is-reserved"/,
      "背景状态提示应位于卡片外并使用固定预留槽",
    );
    assert.match(
      html,
      /appearance-reading-font-field[\s\S]*?appearance-reading-font-control/,
      "文件阅读字号说明应并入行内且恢复默认按钮与输入框等高同行",
    );
  }

  // 2d) API 设置页（instance-api-settings.js）：真实挂载 mountInstanceApiSettings 校验字段错误槽采用 .instance-api-field-error.is-reserved
  {
    const apiDom = createDomEnv();
    const apiContainer = apiDom.element("div");
    const apiLoader = createHarnessModuleLoader({
      globals: {
        document: { ...apiDom.document, createTextNode: text => ({ textContent: String(text ?? "") }) },
        window: { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true },
        localStorage: storage(),
      },
      mocks: {
        "ui/dom.js": { $: () => null, element: apiDom.element, button: apiDom.button },
        "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
        "ui/popup.js": {
          ...(await import("../../assets/harness/ui/popup.js")),
          activePopup: null,
          closePopup() {},
          openPopup() {},
          refreshPopup() {},
          togglePopup() {},
        },
        "ui/icons.js": {
          icon: name => apiDom.element("span", "ui-icon", name),
          productLogo: () => apiDom.element("img"),
          productLogoSrc: () => "",
          promptOptimizationIcon: () => apiDom.element("span"),
          syncProductLogos() {},
          syncSessionActiveAnimations() {},
          installSessionActiveAnimationSync() {},
        },
        "features/api.js": {
          api: async () => ({ ok: true, config: {}, models: [] }),
          operationErrorState: () => null,
          receiptResultState: () => null,
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
      },
    });
    registerCleanup(() => apiLoader.dispose());
    const coreState = await apiLoader.importModule("core/state.js");
    coreState.setConnected(true);
    coreState.setSession({ readOnly: false, device: { id: "d1", createdAtMs: 1 }, capabilities: {} });
    const { mountInstanceApiSettings } = await apiLoader.importModule("features/settings/instance-api-settings.js");
    const mountedApi = mountInstanceApiSettings({
      container: apiContainer,
      instanceId: "codex:local",
      instanceLabel: "Codex",
      backend: "codex",
    });
    registerCleanup(() => mountedApi?.dispose?.());
    const reservedErrors = findAll(
      apiContainer,
      n => n.classList?.contains("instance-api-field-error") && n.classList?.contains("is-reserved"),
    );
    assert.ok(
      reservedErrors.length >= 1,
      "API 设置字段校验错误应使用 .instance-api-field-error.is-reserved 固定预留槽",
    );
  }

  const sheet = loadHarnessCss();
  // 通过结构化 rule.order 校验级联顺序，免疫多文件拆分与 @layer 包裹。
  const textareaHoverRules = sheet.findRules(".ui-textarea:hover:not(:disabled,:focus)");
  const instructionHoverBgRule = sheet
    .findRules("#appearance-instructions-page .instruction-content:hover:not(:disabled,:focus)")
    .find(rule =>
      rule.declarations.some(
        decl => decl.prop === "background" && /^var\(--composer-bg,\s*var\(--bg\)\)$/.test(decl.value),
      ),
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
    sheet.hasDeclaration(".settings-page-footer", "display", "flex", { media: null }) &&
      sheet.hasDeclaration(".settings-page-footer", "align-items", "flex-start", { media: null }) &&
      sheet.hasDeclaration(".settings-page-footer", "justify-content", "space-between", { media: null }) &&
      sheet.hasDeclaration(".settings-page-footer", "gap", "12px", { media: null }),
    "统一底栏应采用左状态右按钮同行顶对齐排布与 12px 间距，多行报错不漂移右侧按钮",
  );
  assert.ok(
    sheet.hasDeclaration(".instance-api-footer-actions", "display", "flex", { media: null }) &&
      sheet.hasDeclaration(".instance-api-footer-actions", "align-items", "center", { media: null }) &&
      sheet.hasDeclaration(".instance-api-footer-actions", "gap", "12px", { media: null }) &&
      sheet.hasDeclaration(".instance-api-footer-actions", "margin-left", "auto", { media: null }),
    "API 设置底栏按钮间距应与全站操作栏统一为 12px",
  );

  // 3) DESIGN.md 31.1 防挤压/0增高样式契约。
  assert.equal(sheet.findRules(/\.conversation-naming-failure\b/).length, 0, "样式表同步移除废弃的命名失败条样式");
  assert.ok(
    sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "display", "block", {
      media: null,
      important: true,
    }),
  );
  assert.ok(
    sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "visibility", "hidden", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".instruction-selector-field", "display", "flex", { media: null }) &&
      sheet.hasDeclaration(".instruction-selector-field", "flex", "0 0 200px", { media: null }) &&
      sheet.hasDeclaration(".instruction-selector-field", "max-width", "100%", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".permission-instance-field > span:first-child", "flex-shrink", "0", { media: null }) &&
      sheet.hasDeclaration(".permission-instance-field > span:first-child", "white-space", "nowrap", { media: null }),
  );
});

test("侧栏选择在重建客户端后恢复，并按设备授权隔离", () => {
  const disk = storage();
  const first = createSidebarPreferenceStore({ storage: disk });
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
  const disk = storage();
  const store = createSidebarPreferenceStore({ storage: disk });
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
  const disk = storage();
  const store = createSidebarPreferenceStore({ storage: disk });
  store.write("device-a", { mode: "project" });
  const key = [...disk.records.keys()][0];
  assert.equal(store.ownsStorageEvent("device-a", { key }), true);
  assert.equal(store.ownsStorageEvent("device-b", { key }), false);
  assert.equal(store.ownsStorageEvent(null, { key }), false);
});

test("最近置顶分组显隐保存布尔值，与排序和设备授权分别隔离", () => {
  const disk = storage();
  const store = createSidebarPreferenceStore({ storage: disk });
  store.write("device-a", { showPinned: true, pinned: "manual" });
  store.write("device-a", { mode: "list" });
  assert.deepEqual(store.read("device-a"), { mode: "list", pinned: "manual", showPinned: true });
  assert.deepEqual(store.read("device-b"), {});
  store.write("device-a", { showPinned: false });
  assert.deepEqual(createSidebarPreferenceStore({ storage: disk }).read("device-a"), {
    mode: "list",
    pinned: "manual",
    showPinned: false,
  });
  store.write("device-a", { showPinned: "true" });
  assert.equal(store.read("device-a").showPinned, false, "字符串不能被误当作已勾选");
});

test("后台任务明确不支持后清除旧终端并停止轮询，切换连接重新核对", async () => {
  const timers = new Map();
  const listeners = new Map();
  let nextTimer = 0;
  let calls = 0;
  let changes = 0;
  let scope = { id: "a", connected: true, poll: true, scope: "a:1" };
  let reply = {
    ok: true,
    threadId: "a",
    supported: false,
    reason: "无法区分后台任务与普通命令",
    items: [{ id: "legacy", kind: "shell", status: "running" }],
  };
  await withHarnessMocks(
    {},
    async loader => {
      const { watchTaskList } = await loader.importModule("background-tasks.js");
      const watcher = watchTaskList(
        () => scope,
        async () => {
          ++calls;
          return reply;
        },
        () => ++changes,
      );
      try {
        watcher.value();
        await flushMicrotasks();
        assert.equal(calls, 1);
        assert.equal(changes, 1);
        assert.equal(watcher.value().supported, false);
        assert.equal(watcher.value().items.length, 0, "服务明确不支持时不能展示附带的旧终端条目");
        assert.equal(timers.size, 0, "能力缺失不应每几秒重新查询");
        assert.match(watcher.value().reason, /普通命令/);
        scope = { ...scope, scope: "a:2" };
        reply = { ok: true, threadId: "a", items: [{ id: "native", kind: "shell", status: "running" }] };
        watcher.value();
        await flushMicrotasks();
        assert.equal(calls, 2);
        assert.equal(watcher.value().items[0].id, "native", "换连接后不能沿用旧能力结果");
        assert.equal(timers.size, 1, "未声明不支持的既有实例继续按原协议读取");
      } finally {
        watcher.dispose();
      }
      assert.equal(timers.size, 0);
      assert.equal(listeners.size, 0);
    },
    {
      globals: {
        document: {
          hidden: false,
          addEventListener: (name, action) => listeners.set(name, action),
          removeEventListener: name => listeners.delete(name),
        },
        setTimeout: action => {
          const id = ++nextTimer;
          timers.set(id, action);
          return id;
        },
        clearTimeout: id => timers.delete(id),
      },
    },
  );
});

test("Codex 短后台任务在两个慢轮询之间核实，结束及切换时丢弃在途快照", async () => {
  let time = 0;
  let seq = 0;
  let scope = { id: "a", scope: "dev:a", connected: true, poll: true };
  const pending = [];
  const timers = new Map();
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const RealDate = Date;
  class VirtualDate extends RealDate {
    static now() {
      return time;
    }
  }
  await withHarnessMocks(
    {},
    async loader => {
      const { watchTaskList } = await loader.importModule("background-tasks.js");
      const watcher = watchTaskList(
        () => scope,
        (id, signal) => new Promise(resolve => pending.push({ id, signal, resolve })),
        () => {},
      );
      const answer = async (index, items) => {
        pending[index].resolve({ ok: true, threadId: pending[index].id, items });
        await flushMicrotasks();
      };
      const advance = async until => {
        for (;;) {
          const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > until) break;
          time = next[1].at;
          timers.delete(next[0]);
          next[1].fn();
          await flushMicrotasks();
        }
        time = until;
      };
      try {
        const cmd = { type: "commandExecution", id: "call" };
        const task = { id: "call", status: "running" };
        watcher.value();
        await answer(0, []);
        watcher.observe("other", "item/started", cmd);
        await advance(1500);
        assert.equal(pending.length, 1);
        watcher.observe("a", "item/started", cmd);
        await advance(2500);
        assert.equal(pending.length, 2);
        assert.equal(watcher.value().items.length, 0, "开始事件不能点亮普通命令");
        await answer(1, []); // 前台等待尚未转后台。
        watcher.observe("a", "turn/completed");
        await advance(2600);
        await answer(2, [task]);
        assert.equal(watcher.value().items[0].id, "call", "不等原先的 7 秒空列表轮询");
        await advance(3600);
        watcher.observe("a", "item/completed", cmd);
        watcher.observe("a", "turn/completed");
        assert.equal(pending.length, 4, "多个事件共享同一在途请求");
        await answer(3, [task]);
        await advance(3700);
        await answer(4, []);
        assert.equal(watcher.value().items.length, 0);
        watcher.observe("a", "turn/completed");
        await advance(3800);
        scope = { ...scope, id: "b", scope: "dev:b" };
        watcher.value();
        assert.ok(pending[5].signal.aborted);
        await answer(6, []);
        await answer(5, [task]);
        assert.equal(watcher.value().items.length, 0, "旧会话迟到的快照不能点亮新会话");
      } finally {
        watcher.dispose();
      }
      assert.equal(timers.size, 0);
    },
    {
      globals: {
        document: doc,
        Date: VirtualDate,
        clearTimeout: id => timers.delete(id),
        setTimeout: (fn, ms) => {
          const id = ++seq;
          timers.set(id, { fn, at: time + ms });
          return id;
        },
      },
    },
  );
});

test("后台任务只接受当前运行记录，明确空列表优先于旧摘要，不编造时长", () => {
  const items = normalizeBackgroundTasks([
    { id: "a", kind: "local_bash", name: "<原生命令>", status: "running", elapsedMs: 0 },
    { id: "a", name: "重复" },
    { id: "done", status: "completed" },
    { id: "ambient", ambient: true },
    { id: "" },
    { id: "b", kind: "monitor", name: "", elapsedMs: -1 },
  ]);
  assert.deepEqual(items, [
    { id: "a", kind: "shell", name: "<原生命令>", icon: "terminal", count: 1, elapsedMs: 0 },
    { id: "b", kind: "monitor", name: "监控", icon: "eye", count: 1, elapsedMs: null },
  ]);
  assert.equal(backgroundTaskCount(items), 2);
  assert.deepEqual(normalizeBackgroundTasks([], "2 shells"), []);
  assert.equal(backgroundTaskCount(normalizeBackgroundTasks(null, "2 shells, 1 monitor")), 3);
  assert.equal(backgroundTaskCount(normalizeBackgroundTasks(null, "background")), null);
  assert.deepEqual(normalizeBackgroundTasks(null, "0 shells"), []);
});

test("后台任务的菜单提示与侧边未读独立组合，归零恢复原说明", () => {
  const classes = new Set();
  const attrs = new Map();
  const trigger = {
    classList: { contains: name => classes.has(name) },
    getAttribute: name => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, value),
  };
  classes.add("has-unread-side-thread");
  updateSessionMenuAria(trigger);
  assert.equal(trigger.title, "会话菜单，有未读的侧边会话");
  classes.add("has-background-tasks");
  attrs.set("data-background-task-count", "2");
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

async function mountSessionMenuBackgroundFixture({ initialClock = 0, initialSnapshot }) {
  let clock = initialClock;
  let snapshot = initialSnapshot;
  let intervalId = 0;
  const intervals = new Map();
  const dom = createDomEnv();
  const trigger = dom.element("button", "icon-button");
  trigger.rect = { left: 1000, top: 20, right: 1032, bottom: 52, width: 32, height: 32 };
  dom.document.body.append(trigger);

  const loader = loadFixture(
    ["platform"],
    { icons: { icon: name => dom.element("span", `icon-${name}`) } },
    {
      document: dom.document,
      window: { ...dom.window, requestAnimationFrame: () => 1, cancelAnimationFrame() {} },
      matchMedia: () => ({ matches: false }),
      performance: { now: () => clock },
      setInterval: fn => {
        const id = ++intervalId;
        intervals.set(id, fn);
        return id;
      },
      clearInterval: id => intervals.delete(id),
    },
  );

  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const menu = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "device",
      cacheScope: "scope",
      threadId: "thread-a",
      connected: true,
      relatedEnabled: false,
    }),
    getBackgroundTasks: () => snapshot,
  });
  registerCleanup(() => menu.dispose());
  await menu.open({ focus: false });

  return {
    dom,
    trigger,
    menu,
    setClock(next) {
      clock = next;
    },
    setSnapshot(next) {
      snapshot = next;
    },
    tick() {
      for (const fn of [...intervals.values()]) fn();
    },
    intervalCount: () => intervals.size,
  };
}

test("后台任务稍后补齐时间时原位更新文字与说明，零用时有效", async () => {
  const fixture = await mountSessionMenuBackgroundFixture({
    initialClock: 0,
    initialSnapshot: {
      scope: "device:a",
      connected: true,
      items: [{ id: "a", kind: "local_bash", name: "任务", status: "running", elapsedMs: null }],
    },
  });
  const node = fixture.dom.document.body.querySelector(".session-related-menu-time");
  assert.ok(node);
  assert.equal(node.textContent, "—");
  assert.equal(node.title, "未获取到任务开始时间");
  fixture.setSnapshot({
    scope: "device:a",
    connected: true,
    items: [{ id: "a", kind: "local_bash", name: "任务", status: "running", elapsedMs: 0 }],
  });
  fixture.menu.updateContext();
  assert.equal(
    fixture.dom.document.body.querySelector(".session-related-menu-time"),
    node,
    "补齐时间应原位更新同一节点",
  );
  assert.equal(node.textContent, "0s");
  assert.equal(node.title, "执行时间");
  fixture.menu.dispose();
  assert.equal(fixture.intervalCount(), 0);
});

test("后台任务同步不因菜单轮询重置计时，断线和会话切换清除运行提示", async () => {
  let snapshot = {
    scope: "device:a",
    connected: true,
    items: [{ id: "task", kind: "local_bash", name: "任务", status: "running", elapsedMs: 5000 }],
  };
  const fixture = await mountSessionMenuBackgroundFixture({ initialClock: 1000, initialSnapshot: snapshot });
  const rowBefore = fixture.dom.document.body.querySelector(".session-related-menu-background-task");
  const timeNode = fixture.dom.document.body.querySelector(".session-related-menu-time");
  assert.ok(rowBefore && timeNode);
  assert.equal(timeNode.textContent, "5s");
  assert.equal(fixture.trigger.classList.contains("has-background-tasks"), true);

  fixture.setClock(3000);
  fixture.tick();
  assert.equal(timeNode.textContent, "7s", "相同快照只续计，不重置基准");

  snapshot = { ...snapshot, items: [{ ...snapshot.items[0], elapsedMs: 7000 }] };
  fixture.setSnapshot(snapshot);
  fixture.menu.updateContext();
  assert.equal(
    fixture.dom.document.body.querySelector(".session-related-menu-background-task"),
    rowBefore,
    "仅执行时间变化不重建菜单",
  );
  assert.equal(timeNode.textContent, "7s");
  fixture.setClock(4000);
  fixture.tick();
  assert.equal(timeNode.textContent, "8s");

  snapshot = { ...snapshot, connected: false };
  fixture.setSnapshot(snapshot);
  fixture.menu.updateContext();
  assert.equal(fixture.trigger.classList.contains("has-background-tasks"), false);
  assert.equal(fixture.menu.hasBackgroundTasks(), false);

  snapshot = { ...snapshot, connected: true };
  fixture.setSnapshot(snapshot);
  fixture.menu.updateContext();
  assert.equal(fixture.menu.hasBackgroundTasks(), false, "连接恢复不能让断线前的同一份任务快照复活");

  snapshot = { ...snapshot, items: [{ ...snapshot.items[0], elapsedMs: 9000 }] };
  fixture.setSnapshot(snapshot);
  fixture.menu.updateContext();
  assert.equal(fixture.menu.hasBackgroundTasks(), true, "重新读取到任务后再恢复运行提示");

  snapshot = { scope: "device:b", connected: true, items: [] };
  fixture.setSnapshot(snapshot);
  fixture.menu.updateContext();
  assert.equal(fixture.menu.hasBackgroundTasks(), false);
  assert.equal(fixture.trigger.title, "会话菜单");
  fixture.menu.dispose();
  assert.equal(fixture.intervalCount(), 0);
});

test("正文文件引用接受相对和绝对路径，纯文件名及文件名行号保持普通内容", () => {
  for (const value of ["README.md", "app.ts", "app.ts:12", "README.md#L10", "LICENSE", "README%2Emd"])
    assert.equal(localFileReference(value, true), null, value);
  for (const [value, path, line] of [
    ["src/app.ts", "src/app.ts", null],
    ["./README.md", "./README.md", null],
    ["src\\app.ts:12:3", "src/app.ts", 12],
    [".\\README.md", "./README.md", null],
    ["E:\\repo\\app.ts#L9", "E:/repo/app.ts", 9],
    ["/home/junes/repo/app.ts", "/home/junes/repo/app.ts", null],
    ["file:///E:/repo/app.ts", "E:/repo/app.ts", null],
    ["src%2Fapp.ts", "src/app.ts", null],
  ])
    assert.deepEqual(localFileReference(value), { path, name: path.split("/").at(-1), line });
  for (const value of ["https://example.com/app.ts", "javascript:alert(1)", "file://other-host/app.ts"])
    assert.equal(localFileReference(value, true), null, value);
});

test("正文 Markdown 只给有路径的文字、代码和链接添加文件操作，纯文件名无文件菜单元数据", async () => {
  await withHarnessMocks(mockModules(["attachments"], { mediaMenu: { bindImageContextMenu() {} } }), async loader => {
    const { createMarkdownRenderer } = await loader.importModule("markdown-renderer.js");
    const fixture = createMarkdownRenderer({
      marked,
      Renderer,
      createDOMPurify: () => ({ addHook() {}, sanitize: html => html }),
    });
    const plain = fixture.markdown("README.md `app.ts:12` [README.md](README.md)");
    assert.doesNotMatch(plain, /data-local-file-path|local-file-reference/);
    assert.match(plain, /README\.md/);
    assert.match(plain, /<code>app\.ts:12<\/code>/);
    const files = fixture.markdown("src/app.ts `./README.md` [app.ts](src/app.ts#L12)");
    assert.equal((files.match(/data-local-file-path=/g) || []).length, 3);
    assert.match(files, /data-local-file-path="src\/app\.ts" data-local-file-line="12"/);
    const artifacts = fixture.markdown(
      "[安装包（19.2 MiB）](E:/repo/out/setup.exe) · [便携版](E:/repo/out/portable.exe) · [ ](src/app.ts)",
    );
    for (const [path, label] of [
      ["E:/repo/out/setup.exe", "安装包（19.2 MiB）"],
      ["E:/repo/out/portable.exe", "便携版"],
      ["src/app.ts", "app.ts"],
    ])
      assert.ok(
        artifacts.includes(
          `data-local-file-path="${path}" title="${path}"><span class="message-file-label">${label}</span>`,
        ),
      );
    assert.match(
      fixture.markdown("[**说明** &amp; 示例](./README.md:9)"),
      /data-local-file-line="9"[^>]*><span class="message-file-label"><strong>说明<\/strong> &amp; 示例<\/span>/,
    );
    const imageLabel = fixture.markdown("[![封面](image)](./README.md)", [
      { source: "image", url: "/api/images/00000000000000000000" },
    ]);
    assert.equal((imageLabel.match(/<a\b/g) || []).length, 1, "文件标签里的图像不生成第二个交互目标");
    assert.doesNotMatch(imageLabel, /<(?:img|button)\b/);
    assert.match(imageLabel, /class="message-file-label">封面<\/span>/);
    const webLink = fixture.markdown("[网页](https://example.com/report)");
    assert.match(webLink, /target="_blank"[^>]*>网页<\/a>/);
    assert.doesNotMatch(webLink, /message-file-reference/);
    const documentLink = fixture.markdown("[文档说明](README.md)", [], { fileDocument: true });
    assert.match(
      documentLink,
      /data-local-file-path="README\.md"[^>]*>README\.md<\/a>/,
      "文件预览文档仍保留原有相对链接和展示",
    );
    assert.doesNotMatch(documentLink, /message-file-reference/);
  });
});

test("文件引用绑定忽略旧缓存中的纯文件名，只给真实路径绑定右键和长按", async () => {
  const link = (path, messageFile = false) => ({
    dataset: { localFilePath: path },
    events: new Map(),
    icons: [],
    classList: { contains: className => messageFile && className === "message-file-reference" },
    prepend(icon) {
      this.icons.unshift(icon);
    },
    addEventListener(name, action) {
      this.events.set(name, action);
    },
  });
  const links = [link("README.md", true), link("app.ts:12"), link("src/app.ts", true), link("./README.md")];
  await withHarnessMocks(
    mockModules([], { icons: { icon: name => name }, popup: { closePopup() {}, openPopup() {} } }),
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      bindLocalFileReferences({ querySelectorAll: () => links });
      bindLocalFileReferences({ querySelectorAll: () => links });
      assert.equal(links[0].events.size, 0);
      assert.equal(links[1].events.size, 0);
      assert.deepEqual(
        links.map(value => value.icons),
        [[], [], ["document"], []],
      );
      for (const value of links.slice(2)) {
        assert.ok(value.events.has("contextmenu"));
        assert.ok(value.events.has("pointerdown"));
      }
    },
    {
      globals: {
        document: { addEventListener() {}, removeEventListener() {} },
        window: { addEventListener() {}, removeEventListener() {} },
      },
    },
  );
});

async function fileReferenceClickHarness({
  path = "src/VolcengineTtsHttpClient.java#L12",
  legacy = false,
  allowFilename = false,
} = {}) {
  const opened = [];
  const menus = [];
  const closed = [];
  const queries = [];
  const timers = new Map();
  const state = { disabled: false };
  let timer = 0;
  const activePopup = { trigger: null, node: { contains: () => false } };
  const link = {
    dataset: { localFilePath: path },
    textContent: "VolcengineTtsHttpClient.java",
    isConnected: true,
    attributes: {},
    classList: { contains: () => false },
    events: new Map(),
    getBoundingClientRect: () => ({ left: 10, bottom: 30 }),
    querySelector: () => null,
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    addEventListener(name, callback) {
      this.events.set(name, [...(this.events.get(name) || []), callback]);
    },
  };
  const loader = loadFixture(
    [],
    {
      icons: { icon: name => name },
      popup: {
        activePopup,
        openPopup(trigger, opts) {
          activePopup.trigger = trigger;
          menus.push([trigger, opts]);
        },
        closePopup() {
          activePopup.trigger = null;
          closed.push(true);
        },
      },
    },
    {
      document: { addEventListener() {}, removeEventListener() {} },
      window: { addEventListener() {}, removeEventListener() {} },
      setTimeout: callback => {
        timers.set(++timer, callback);
        return timer;
      },
      clearTimeout: id => timers.delete(id),
    },
  );

  const { bindLocalFileReferences } = await loader.importModule("markdown.js");
  const options = {
    allowFilename,
    openFile: (...args) => opened.push(["fallback", ...args]),
    ...(!legacy
      ? {
          getMenuOptions: (p, line) => {
            queries.push([p, line]);
            return [{ value: "openFile", disabled: state.disabled, action: () => opened.push(["menu", p, line]) }];
          },
        }
      : {}),
  };
  const bind = () => bindLocalFileReferences({ querySelectorAll: () => [link] }, options);
  bind();
  const fire = (name, data = {}) => {
    const event = {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 10,
      clientY: 20,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      stopImmediatePropagation() {
        this.immediate = true;
      },
      ...data,
    };
    for (const action of link.events.get(name) || []) {
      action(event);
      if (event.immediate) break;
    }
    return event;
  };
  return { opened, menus, closed, queries, timers, state, link, bind, fire };
}

test("正文文件引用左键执行右键菜单的打开文件动作，保留路径行号和禁用校验", async () => {
  const h = await fileReferenceClickHarness();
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
  // 左键点击时自动关闭已打开的文件右键菜单
  const closedBefore = h.closed.length;
  h.fire("click");
  assert.equal(h.closed.length, closedBefore + 1);
  assert.equal(h.opened.length, 2);
});

test("正文文件长按和拖动不误打开，下一次主动左键立即生效", async () => {
  const h = await fileReferenceClickHarness();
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

test("文件阅读链接保留原打开回调，正文纯文件名不新增点击行为", async () => {
  const document = await fileReferenceClickHarness({ legacy: true, allowFilename: true, path: "README.md#L8" });
  document.fire("click");
  assert.deepEqual(document.opened, [["fallback", "README.md", 8]]);
  const plain = await fileReferenceClickHarness({ path: "README.md" });
  plain.fire("click");
  assert.equal(plain.link.events.size, 0);
  assert.equal(plain.opened.length, 0);
});

async function localFilesActionHarness({
  session,
  selectedId = "main",
  thread = null,
  creating = false,
  desktopPreview = false,
  matchDesktop = true,
  android = false,
  fileOpenInMenuImpl = null,
} = {}) {
  const opened = [];
  const copied = [];
  const native = [];
  const browsers = [];
  const previews = [];
  const notices = [];
  const mainState = {
    creating,
    selectedId,
    get threadId() {
      return this.selectedId;
    },
    set threadId(value) {
      this.selectedId = value;
    },
    thread,
  };
  const dom = createDomEnv();

  const loader = loadFixture(
    ["quotesSelection", "shellState"],
    {
      platform: {
        desktopWindowBridge: method => (desktopPreview && method === "openPreview" ? { openPreview() {} } : null),
        isAndroidContainer: () => android,
        openAndroidBrowser: async url => {
          browsers.push(["android", url]);
        },
        getAndroidAppInfo: async () => null,
      },
      workspacePreview: {
        openWorkspacePreviewWindow: (payload, currentSession) => {
          previews.push({ payload, transport: currentSession?.transport });
        },
      },
      notice: { notice: (...args) => notices.push(args) },
      clipboard: { copyText: value => copied.push(value) },
      popup: { cancelPendingPopup() {}, openDeferredPopup() {}, openPopup() {} },
      api: {
        api: async (endpoint, body) => {
          if (endpoint === "/api/workspace/open-browser") browsers.push(body.path);
          return { ok: true };
        },
      },
      openIn: {
        applicationIcon: () => "app",
        fileOpenInMenu:
          fileOpenInMenuImpl ||
          ((path, { getItem }) => ({
            disabled: !getItem(),
            submenu: [],
            revealFile: () => {
              if (getItem()) native.push([path, "fileManager"]);
            },
            openTarget: target => {
              if (getItem()) native.push([getItem().id, path, target.target]);
            },
          })),
      },
    },
    {
      document: dom.document,
      window: dom.window,
      location: new URL("http://127.0.0.1:45222/#thread=thread-1"),
      matchMedia: () => ({ matches: matchDesktop }),
    },
  );

  const paneRegistry = await loader.importModule("core/pane-registry.js");
  paneRegistry.registerMainConversationPane({ state: mainState });
  const coreState = await loader.importModule("core/state.js");
  const relatedState = await loader.importModule("features/session/related-state.js");
  const localFiles = await loader.importModule("features/local-files.js");
  coreState.setSession(session);
  coreState.setPageLeaving(false);
  relatedState.setRelatedSessionView(null);

  return { mainState, coreState, relatedState, localFiles, opened, copied, native, browsers, previews, notices };
}

test("本机正文文件菜单按格式动态裁剪（含独立窗口打开与复制相对路径），相对路径预览基于会话 cwd，旧会话不能借用当前身份", async () => {
  const h = await localFilesActionHarness({
    session: { transport: "desktop", device: { id: "device" } },
    selectedId: "main",
    thread: { id: "main", cwd: "E:\\repo\\packages\\client", instanceId: "codex:local" },
    desktopPreview: true,
    matchDesktop: true,
    fileOpenInMenuImpl: (path, { getItem }) => ({
      disabled: !getItem(),
      submenu: [],
      revealFile: () => {
        if (getItem()) h.native.push([path, "fileManager"]);
      },
      openTarget: target => {
        if (getItem()) h.native.push([path, target.target]);
      },
    }),
  });
  const actions = h.localFiles.localFileReferenceActions({ openFile: (...value) => h.opened.push(value) });
  // 代码文件按 UI-005 隐藏「浏览器打开」，保留其余六项。
  const options = actions.getMenuOptions("src/app.ts", 12);
  assert.deepEqual(
    Array.from(options, option => option.label),
    ["打开文件", "独立窗口打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"],
  );
  assert.equal(options[1].icon, "window");
  assert.equal(options[4].separatorBefore, true);
  assert.equal(options[5].separatorBefore, undefined);
  options[0].action();
  options[1].action();
  options[2].action();
  options[4].action();
  options[5].action();
  assert.deepEqual(h.browsers, []);
  assert.deepEqual(h.opened, [["E:/repo/packages/client/src/app.ts", 12]]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.previews)), [
    {
      payload: { kind: "file", path: "E:/repo/packages/client/src/app.ts", threadId: "main", line: 12 },
      transport: "desktop",
    },
  ]);
  assert.deepEqual(h.native, [["src/app.ts", "fileManager"]]);
  assert.deepEqual(h.copied, ["E:\\repo\\packages\\client\\src\\app.ts", "src/app.ts"]);
  // HTML 文件显示全部七项（含「浏览器打开」）。
  const htmlOptions = actions.getMenuOptions("docs/preview.html", 8);
  assert.deepEqual(
    Array.from(htmlOptions, option => option.label),
    ["打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"],
  );
  assert.equal(htmlOptions[2].icon, "globe");
  assert.equal(htmlOptions[5].separatorBefore, true);
  htmlOptions[2].action();
  await flushMicrotasks();
  assert.deepEqual(h.browsers, ["E:/repo/packages/client/docs/preview.html"]);
  // 绝对路径命中会话 cwd 时正确剥离出相对路径；工作区外绝对路径按 UI-005 直接隐藏“复制相对路径”。
  const absInside = actions.getMenuOptions("E:/repo/packages/client/src/inside.ts", null);
  absInside.find(o => o.value === "copyPath").action();
  absInside.find(o => o.value === "copyRelativePath").action();
  assert.deepEqual(h.copied.slice(-2), ["E:/repo/packages/client/src/inside.ts", "src/inside.ts"]);
  const absOutside = actions.getMenuOptions("C:/Users/demo/.codex/config.toml", null);
  assert.equal(absOutside.find(o => o.value === "copyPath").disabled, false);
  assert.equal(
    absOutside.find(o => o.value === "copyRelativePath"),
    undefined,
    "工作区外绝对路径隐藏复制相对路径",
  );
  // 嵌套子仓库下混合斜杠 repositoryRoot（Windows 与 WSL UNC）均归一为统一反斜杠，不输出混合斜杠。
  const winNested = h.localFiles.resolveFileCopyPaths("src/main.rs", {
    baseDirs: ["E:\\repo"],
    workspaceRelative: true,
    repository: "packages/app",
    repositoryRoot: "\\\\?\\E:\\repo\\packages/app",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(winNested)), {
    fullPath: "E:\\repo\\packages\\app\\src\\main.rs",
    relativePath: "packages/app/src/main.rs",
  });
  const wslNested = h.localFiles.resolveFileCopyPaths("src/main.rs", {
    baseDirs: ["\\\\wsl.localhost\\Ubuntu\\home\\u\\repo"],
    workspaceRelative: true,
    repository: "packages/app",
    repositoryRoot: "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\repo\\packages/app",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(wslNested)), {
    fullPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\repo\\packages\\app\\src\\main.rs",
    relativePath: "packages/app/src/main.rs",
  });
  // 根目录工作区（盘符根目录 E:\ 与 Linux 根目录 /）也能正确提取绝对引用的相对路径。
  assert.deepEqual(
    JSON.parse(JSON.stringify(h.localFiles.resolveFileCopyPaths("E:\\src\\main.rs", { baseDirs: ["E:\\"] }))),
    { fullPath: "E:\\src\\main.rs", relativePath: "src/main.rs" },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(h.localFiles.resolveFileCopyPaths("/etc/hosts", { baseDirs: ["/"] }))), {
    fullPath: "/etc/hosts",
    relativePath: "etc/hosts",
  });
  actions.openFile("./README.md", null);
  assert.deepEqual(h.opened.at(-1), ["E:/repo/packages/client/README.md", null]);
  actions.openFile("E:\\repo\\packages\\client\\src\\absolute.ts", 4);
  assert.deepEqual(h.opened.at(-1), ["E:/repo/packages/client/src/absolute.ts", 4]);
  h.mainState.selectedId = "other";
  options[0].action();
  options[1].action();
  options[2].action();
  options[4].action();
  options[5].action();
  htmlOptions[2].action();
  await flushMicrotasks();
  assert.equal(h.opened.length, 3);
  assert.equal(h.previews.length, 1);
  assert.equal(h.native.length, 1);
  assert.equal(h.copied.length, 4);
  assert.equal(h.browsers.length, 1, "旧菜单不能用新会话身份打开浏览器");
});

test("缓存正文先绑定文件菜单，详情和实例信息补齐后同一绑定恢复可用，旧菜单不能跨目录或授权操作", async () => {
  const h = await localFilesActionHarness({
    session: { device: { id: "device", createdAtMs: 1 } },
    selectedId: "main",
    thread: null,
    fileOpenInMenuImpl: (path, { getItem }) => ({
      disabled: !getItem(),
      submenu: [],
      openTarget: target => {
        if (getItem()) h.native.push([getItem().id, path, target.target]);
      },
    }),
  });
  const actions = h.localFiles.localFileReferenceActions({ openFile: (...value) => h.opened.push(value) });
  assert.ok(actions.getMenuOptions("src/app.ts", 12).every(option => option.disabled));
  h.mainState.thread = { id: "main", cwd: "E:/repo/packages/client" };
  h.mainState.thread = { ...h.mainState.thread, instanceId: "codex:local" };
  const options = actions.getMenuOptions("src/app.ts", 12);
  assert.ok(
    options.every(option => !option.disabled),
    "无需重建正文或重新绑定即可恢复菜单",
  );
  const byValue = value => options.find(option => option.value === value);
  byValue("openFile").action();
  byValue("revealFile").action();
  byValue("copyPath").action();
  byValue("copyRelativePath").action();
  assert.deepEqual(h.opened, [["E:/repo/packages/client/src/app.ts", 12]]);
  assert.deepEqual(h.native, [["main", "src/app.ts", "fileManager"]]);
  assert.deepEqual(h.copied, ["E:/repo/packages/client/src/app.ts", "src/app.ts"]);
  h.mainState.thread = { ...h.mainState.thread, cwd: "E:/other" };
  byValue("openFile").action();
  byValue("revealFile").action();
  byValue("copyPath").action();
  byValue("copyRelativePath").action();
  assert.equal(h.opened.length, 1);
  assert.equal(h.native.length, 1);
  assert.equal(h.copied.length, 2);
  actions
    .getMenuOptions("src/app.ts", 12)
    .find(o => o.value === "openFile")
    .action();
  assert.deepEqual(h.opened.at(-1), ["E:/other/src/app.ts", 12]);
  h.coreState.setSession({ device: { id: "device", createdAtMs: 2 } });
  assert.ok(actions.getMenuOptions("src/app.ts", 12).every(option => option.disabled));
  actions.openFile("src/app.ts", 12);
  assert.equal(h.opened.length, 2, "同设备重新授权也不能复用旧正文的操作绑定");
});

test("侧边缓存文件菜单补齐父会话后使用原所属身份，切回父会话不能借用旧侧边绑定", async () => {
  const h = await localFilesActionHarness({
    session: { device: { id: "device" } },
    selectedId: "side",
    thread: null,
    fileOpenInMenuImpl: (path, { getItem }) => ({
      disabled: !getItem(),
      submenu: [],
      openTarget: target => {
        if (getItem()) h.native.push([getItem().id, path, target.target]);
      },
    }),
  });
  const actions = h.localFiles.localFileReferenceActions({ openFile() {} });
  h.relatedState.setRelatedSessionView({ kind: "side", openedFromThreadId: "main" });
  h.mainState.thread = { id: "side", cwd: "E:/repo", instanceId: "codex:local" };
  const options = actions.getMenuOptions("./README.md", null);
  assert.ok(options.every(option => !option.disabled));
  const reveal = options.find(option => option.value === "revealFile");
  reveal.action();
  assert.deepEqual(h.native, [["main", "./README.md", "fileManager"]]);
  h.mainState.selectedId = "main";
  h.mainState.thread = { ...h.mainState.thread, id: "main" };
  reveal.action();
  assert.equal(h.native.length, 1);
  assert.ok(actions.getMenuOptions("./README.md", null).every(option => option.disabled));
});

async function localFileBrowserHarness({ android = false, desktop = true, nativeClient = false } = {}) {
  const opened = [];
  const requests = [];
  const notices = [];
  const mainState = { creating: false, threadId: "thread-1", thread: null };
  const dom = createDomEnv();
  const loader = loadFixture(
    ["quotesSelection", "shellState"],
    {
      platform: {
        isAndroidContainer: () => android,
        openAndroidBrowser: async url => {
          opened.push(["android", url]);
        },
        getAndroidAppInfo: async () => null,
      },
      workspacePreview: { openWorkspacePreviewWindow() {} },
      notice: { notice: (...args) => notices.push(args) },
      clipboard: { copyText: async () => true },
      popup: { cancelPendingPopup() {}, openDeferredPopup() {}, openPopup() {} },
      api: {
        api: async (path, payload) => {
          requests.push([path, JSON.parse(JSON.stringify(payload))]);
          return { ok: true };
        },
      },
      openIn: { applicationIcon: () => "app", fileOpenInMenu: () => ({ disabled: true, submenu: [] }) },
    },
    {
      document: dom.document,
      location: new URL("http://127.0.0.1:45222/#thread=thread-1"),
      matchMedia: () => ({ matches: desktop }),
      window: {
        ...dom.window,
        ...(nativeClient ? { __TAURI__: { core: { invoke() {} } } } : {}),
        open: (...args) => {
          opened.push(["web", ...args]);
          return {};
        },
      },
    },
  );

  const paneRegistry = await loader.importModule("core/pane-registry.js");
  paneRegistry.registerMainConversationPane({ state: mainState });
  const relatedState = await loader.importModule("features/session/related-state.js");
  const localFiles = await loader.importModule("features/local-files.js");
  relatedState.setRelatedSessionView(null);
  return { localFiles, relatedState, opened, requests, notices };
}

test("PC 文件浏览器菜单调用本机默认浏览器接口，不构造 HTTP 预览地址或打开内置窗口", async () => {
  const h = await localFileBrowserHarness();
  await h.localFiles.openLocalFileInBrowser("docs/文件 #1.html");
  assert.deepEqual(h.requests, [["/api/workspace/open-browser", { threadId: "thread-1", path: "docs/文件 #1.html" }]]);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.notices, []);
});

test("窄版 Windows 客户端和 PC 侧边会话仍调用系统默认浏览器，侧边使用原项目身份", async () => {
  const h = await localFileBrowserHarness({ desktop: false, nativeClient: true });
  await h.localFiles.openLocalFileInBrowser("AGENTS.md");
  assert.equal(h.requests.length, 1);
  const side = await localFileBrowserHarness({ desktop: false });
  side.relatedState.setRelatedSessionView({ kind: "side", openedFromThreadId: "parent-thread" });
  await side.localFiles.openLocalFileInBrowser("README.md");
  assert.equal(side.requests[0][1].threadId, "parent-thread");
  assert.deepEqual(side.opened, []);
});

test("Android 浏览器打开始终使用内置浏览器，不受窗口宽度影响或请求系统浏览器", async () => {
  for (const desktop of [true, false]) {
    const h = await localFileBrowserHarness({ android: true, desktop });
    await h.localFiles.openLocalFileInBrowser("docs/index.html");
    assert.deepEqual(h.requests, []);
    assert.equal(h.opened[0][0], "android");
    assert.equal(new URL(h.opened[0][1]).pathname, "/api/workspace/view/thread-1/docs/index.html");
    assert.deepEqual(h.notices, []);
  }
});

test("非 Android 窄屏网页也使用系统默认浏览器，不改成网页弹窗", async () => {
  const h = await localFileBrowserHarness({ desktop: false });
  await h.localFiles.openLocalFileInBrowser("docs/index.html");
  assert.deepEqual(h.requests, [["/api/workspace/open-browser", { threadId: "thread-1", path: "docs/index.html" }]]);
  assert.deepEqual(h.opened, []);
});
