import "./harness-test-safety.mjs";
import assert from "node:assert/strict";

export async function flushMicrotasks(rounds = 20) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export const LOCAL_3 = [
  { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true },
  { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true },
  { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true },
];

export const VALID_TEST_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const MULTI_5 = [
  ...LOCAL_3,
  { id: "claude:wsl:u", backend: "claude", name: "Claude", distribution: "Ubuntu", isWsl: true, available: true },
  { id: "antigravity:wsl:d", backend: "antigravity", name: "Antigravity", distribution: "Debian", isWsl: true, available: false },
];

export function makeSettingsSnapshot({ listKey, items = [], instances = LOCAL_3, snapshotSeq = 1, withRevisions = false, revisionSuffix = "", ...extra }) {
  return {
    ok: true,
    snapshotSeq,
    registryRevision: `reg-${snapshotSeq}`,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: withRevisions ? instances.map(i => ({ ...i, revision: `rev-${i.id}${revisionSuffix}` })) : instances,
    [listKey]: structuredClone(items),
    discovered: [],
    ...extra,
  };
}

export function assertMulti5EnvGroups(groups) {
  assert.deepEqual(
    groups.map(g => ({ isWsl: g.isWsl, distro: g.distro, count: g.items.length })),
    [
      { isWsl: false, distro: "", count: 3 },
      { isWsl: true, distro: "Ubuntu", count: 1 },
      { isWsl: true, distro: "Debian", count: 1 },
    ],
  );
}

/** 轻量虚拟 DOM，仅用于不依赖 React 渲染器的单文件模块测试（如 ui/icons.js 与 prosemirror-prompt.js）。 */
export function createModalTestDom({ defaultRect = null, windowWidth = 1200, windowHeight = 800 } = {}) {
  const addEntry = (map, type, fn) => {
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  };
  const removeEntry = (map, type, fn) => {
    const list = map.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  const emitEntry = (map, type, event) => {
    for (const fn of [...(map.get(type) ?? [])]) fn(event);
  };
  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this._className = "";
      this.textContent = "";
      this.innerHTML = "";
      this.value = "";
      this.hidden = false;
      this.disabled = false;
      this.id = "";
      this.classList = {
        add: (...tokens) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          for (const token of tokens) if (token) set.add(token);
          this._className = [...set].join(" ");
        },
        remove: (...tokens) => {
          const drop = new Set(tokens);
          this._className = this._className
            .split(/\s+/)
            .filter(t => t && !drop.has(t))
            .join(" ");
        },
        contains: token => this._className.split(/\s+/).includes(token),
        toggle: (token, force) => {
          const next = force === undefined ? !this.classList.contains(token) : Boolean(force);
          if (next) this.classList.add(token);
          else this.classList.remove(token);
          return next;
        },
      };
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v ?? "");
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        if (node.parentElement) node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    setAttribute(name, value) {
      const text = String(value);
      this.attributes.set(name, text);
      if (name === "class") this.className = text;
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    addEventListener(type, fn) {
      addEntry(this.listeners, type, fn);
    }
    removeEventListener(type, fn) {
      removeEntry(this.listeners, type, fn);
    }
    dispatch(type, extra = {}) {
      emitEntry(this.listeners, type, { target: this, preventDefault() {}, ...extra });
    }
    focus() {
      doc.activeElement = this;
    }
  }
  if (defaultRect) {
    MiniElement.prototype.getBoundingClientRect = () => ({ ...defaultRect });
  }
  const body = new MiniElement("body");
  const doc = {
    body,
    documentElement: new MiniElement("html"),
    activeElement: body,
    createElement: tag => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const winListeners = new Map();
  const win = {
    innerWidth: windowWidth,
    innerHeight: windowHeight,
    addEventListener: (type, fn) => addEntry(winListeners, type, fn),
    removeEventListener: (type, fn) => removeEntry(winListeners, type, fn),
    dispatchEvent: event => emitEntry(winListeners, event.type, event),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = win;
  const restore = () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  };
  restore.doc = doc;
  restore.win = win;
  return restore;
}

/**
 * 在真实无头 Chromium（workspace-ts-test-loader.mjs）中挂载生产构建的 settings-page Island，
 * 并注入可编程的 window.__SETTINGS_TEST__ 宿主桥接控制器。
 */
export async function mountSettingsIslandInBrowser(
  browser,
  {
    initialPage = "general",
    fromLogin = false,
    desktop = true,
    mobile = false,
    android = false,
    readOnly = false,
    connected = true,
    wslIcon = null,
    capabilities = {},
    sharedSettings = {},
    apiHandlerSource = "async () => ({ ok: true })",
  } = {},
) {
  await browser.reset();
  const configJson = JSON.stringify({
    initialPage,
    fromLogin,
    desktop,
    mobile,
    android,
    readOnly,
    connected,
    wslIcon,
    capabilities: {
      unifiedMcp: true,
      desktopMcpManagement: desktop,
      unifiedSkills: true,
      desktopSkillsManagement: desktop,
      desktopInstanceApiSettings: desktop,
      instanceSettings: true,
      instancePermissions: true,
      conversationNaming: true,
      instructions: true,
      claudeRecap: true,
      ...capabilities,
    },
    sharedSettings,
  });

  await browser.cdp.eval(`(async () => {
    const cfg = ${configJson};
    const apiHandler = (${apiHandlerSource});
    const requests = [];
    const sharedSubscribers = new Set();
    const hostCalls = [];
    const sharedState = {
      scope: "dev-test-scope",
      ready: true,
      saving: false,
      notificationsReady: false,
      error: "",
      revision: 1,
      epoch: "test-epoch",
      instanceRevision: 1,
      settings: {
        conversationWidth: 950,
        projectThreadLimit: 10,
        sendShortcut: "enter",
        sessionSendMode: "queue",
        sessionInstances: null,
        sessionTypes: { codex: true, claude: true, antigravity: true },
        conversationNaming: null,
        ...cfg.sharedSettings,
      },
      stored: {},
    };
    const defaultPalettes = {
      elver: {
        light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
        dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
      },
      chatgpt: {
        light: { background: "#ffffff", foreground: "#0d0d0d", accent: "#0169cc", button: "#0d0d0d", contrast: 45 },
        dark: { background: "#171717", foreground: "#ededed", accent: "#60a5fa", button: "#ededed", contrast: 60 },
      },
      "vscode-plus": {
        light: { background: "#ffffff", foreground: "#1f1f1f", accent: "#005fb8", button: "#005fb8", contrast: 45 },
        dark: { background: "#1f1f1f", foreground: "#cccccc", accent: "#0078d4", button: "#0078d4", contrast: 60 },
      },
    };
    const appearanceState = {
      theme: "light",
      themeMode: "manual",
      automaticThemeLightLux: 20,
      fontSize: 14,
      codeFontSize: 12,
      fileReadingFontSize: 13,
      uiFont: "",
      codeFont: "",
      uiFontWeight: 400,
      codeFontWeight: 400,
      themePreset: "elver",
      palettes: structuredClone(defaultPalettes),
      colors: structuredClone(defaultPalettes.elver),
      conversationWidth: 950,
      projectThreadLimit: 10,
      liveThreadCacheLimit: 4,
      backgroundPreset: "parity-mist",
      backgroundPresetCustomized: false,
      backgroundOpacity: 30,
      backgroundFit: "cover",
      remoteBackground: { dataUrl: "", name: "" },
    };
    const bridge = {
      async request(path, body = null, methodOrNull = null, signal = undefined, options = {}) {
        const entry = { path, body: body ? structuredClone(body) : null, method: methodOrNull || (body ? "POST" : "GET") };
        requests.push(entry);
        const fn = window.__SETTINGS_TEST__?.apiHandler || apiHandler;
        return fn(path, body, { method: entry.method, signal, ...options });
      },
      appearance: {
        getState: () => structuredClone(appearanceState),
        updateState(patch) {
          if (patch && typeof patch === "object") Object.assign(appearanceState, patch);
          return structuredClone(appearanceState);
        },
        applyAppearance(save = true) {
          hostCalls.push({ kind: "applyAppearance", save });
        },
        listAppearanceThemes: () => [
          { id: "elver", label: "Elver", colors: structuredClone(defaultPalettes.elver) },
          { id: "chatgpt", label: "ChatGPT", colors: structuredClone(defaultPalettes.chatgpt) },
          { id: "vscode-plus", label: "VS Code Plus", colors: structuredClone(defaultPalettes["vscode-plus"]) },
        ],
        resolveThemePalette: id => structuredClone(defaultPalettes[id] || defaultPalettes.elver),
        appearanceThemeColors: () => ({}),
        appearanceButtonColor: palette => palette?.button || null,
        readRemoteBackground: async () => (appearanceState.remoteBackground.dataUrl ? structuredClone(appearanceState.remoteBackground) : null),
        saveRemoteBackground: async rec => {
          appearanceState.backgroundPreset = "custom";
          appearanceState.backgroundPresetCustomized = true;
          appearanceState.remoteBackground = { dataUrl: String(rec?.dataUrl || ""), name: String(rec?.name || "") };
        },
        clearRemoteBackground: async () => {
          appearanceState.remoteBackground = { dataUrl: "", name: "" };
          if (appearanceState.backgroundPreset === "custom") {
            appearanceState.backgroundPreset = "none";
            appearanceState.backgroundPresetCustomized = true;
          }
        },
        setAppearanceThemeMode(mode, opts = {}) {
          appearanceState.themeMode = mode;
          if (opts?.theme) appearanceState.theme = opts.theme;
          if (!appearanceState.backgroundPresetCustomized) {
            appearanceState.backgroundPreset = appearanceState.theme === "light" ? "parity-mist" : "misty-peaks";
          }
        },
        resetAppearanceToDefaults: async () => {
          appearanceState.backgroundPreset = appearanceState.theme === "light" ? "parity-mist" : "misty-peaks";
          appearanceState.backgroundPresetCustomized = false;
          appearanceState.backgroundOpacity = 30;
          appearanceState.remoteBackground = { dataUrl: "", name: "" };
        },
        subscribeAndroidAmbientLight: () => () => {},
        currentAutomaticThemeLightLux: () => appearanceState.automaticThemeLightLux,
        setAutomaticThemeLightLux(v) {
          appearanceState.automaticThemeLightLux = v;
          return true;
        },
        selectAppearanceThemePreset(id) {
          appearanceState.themePreset = id;
          return true;
        },
        recordAppearanceColorOverride() {},
      },
      sharedSettings: {
        getSnapshot: () => structuredClone(sharedState),
        subscribe(listener) {
          sharedSubscribers.add(listener);
          return () => sharedSubscribers.delete(listener);
        },
        async saveSharedSettings(patch) {
          hostCalls.push({ kind: "saveSharedSettings", patch: structuredClone(patch) });
          if (window.__SETTINGS_TEST__?.failNextSharedSave) {
            window.__SETTINGS_TEST__.failNextSharedSave = false;
            throw new Error("模拟保存失败");
          }
          Object.assign(sharedState.settings, patch);
          sharedState.revision += 1;
          const snap = structuredClone(sharedState);
          for (const listener of [...sharedSubscribers]) listener(snap);
          return snap;
        },
        async refreshSharedSettings() {
          return structuredClone(sharedState);
        },
        sharedSettingsWritable: () => !cfg.readOnly && cfg.connected,
      },
      platform: {
        isDesktopClient: Boolean(cfg.desktop),
        isAndroidContainer: Boolean(cfg.android),
        isMobileViewport: () => Boolean(cfg.mobile),
        isConnected: () => Boolean(cfg.connected),
        readOnly: () => Boolean(cfg.readOnly),
        authorizationScope: () => "dev-test-scope",
        nativeConnectionVersion: () => 1,
        capabilities: cfg.capabilities,
        wslIcon: cfg.wslIcon,
        pwaState: () => ({ status: "ready", message: "", retryable: false }),
        subscribePwaState: () => () => {},
        retryPwaCache: async () => {},
        androidNotifications: {
          read: async () => ({
            supported: false,
            permission: "prompt",
            delivery: "unsupported",
            settings: { enabled: false, waitingApproval: true, replyCompleted: true, replyFailed: true },
          }),
          requestPermission: async () => ({
            supported: false,
            permission: "prompt",
            delivery: "unsupported",
            settings: { enabled: false, waitingApproval: true, replyCompleted: true, replyFailed: true },
          }),
          openSystemSettings: async () => ({
            supported: false,
            permission: "prompt",
            delivery: "unsupported",
            settings: { enabled: false, waitingApproval: true, replyCompleted: true, replyFailed: true },
          }),
          subscribe: () => () => {},
        },
        androidDiagnostics: {
          diagnosticsVersion: async () => null,
          exportDiagnostics: async () => {},
          sendDiagnostics: async () => {},
        },
      },
      hostActions: {
        updateComposer: () => hostCalls.push({ kind: "updateComposer" }),
        loadModels: async (...args) => {
          hostCalls.push({ kind: "loadModels", args });
        },
        refreshSkillCatalog: async opts => {
          hostCalls.push({ kind: "refreshSkillCatalog", opts });
        },
        pruneLiveThreadStores: (...args) => hostCalls.push({ kind: "pruneLiveThreadStores", args }),
        rememberInstancePermissionCatalog: (id, result) => hostCalls.push({ kind: "rememberInstancePermissionCatalog", id, result }),
        invalidateModelCatalog: async (scope, opts) => {
          hostCalls.push({ kind: "invalidateModelCatalog", scope, opts });
        },
        syncInstanceCatalog: async force => {
          hostCalls.push({ kind: "syncInstanceCatalog", force });
          return [];
        },
        renderSidebar: () => hostCalls.push({ kind: "renderSidebar" }),
        copyText: async text => {
          hostCalls.push({ kind: "copyText", text });
          return true;
        },
        openExternalHelp: url => hostCalls.push({ kind: "openExternalHelp", url }),
        setInstanceDisplay: async (id, displayed) => {
          hostCalls.push({ kind: "setInstanceDisplay", id, displayed });
        },
        getActiveInstanceId: () => "codex:local",
        clearUltraEffortInPanes: () => hostCalls.push({ kind: "clearUltraEffortInPanes" }),
        onBeforeBack: () => hostCalls.push({ kind: "onBeforeBack" }),
        onBack: () => hostCalls.push({ kind: "onBack" }),
      },
    };
    const recordedToasts = [];
    let lastRecordedToastKey = "";
    const captureVisibleToasts = () => {
      for (const el of document.querySelectorAll("[data-toast-id]")) {
        const entry = {
          id: el.getAttribute("data-toast-id"),
          variant: el.getAttribute("data-variant"),
          text: (el.textContent || "").trim(),
        };
        if (!entry.text) continue;
        const key = entry.id + "|" + entry.variant + "|" + entry.text;
        if (key !== lastRecordedToastKey) {
          lastRecordedToastKey = key;
          recordedToasts.push(entry);
        }
      }
    };
    const toastObserver = new MutationObserver(() => {
      captureVisibleToasts();
    });
    toastObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-toast-id", "data-variant", "data-state"],
    });
    window.__SETTINGS_TEST__ = {
      requests,
      hostCalls,
      sharedState,
      appearanceState,
      apiHandler,
      pendingResolvers: {},
      emitSharedChange(change) {
        for (const fn of [...sharedSubscribers]) fn(change);
      },
      getToasts() {
        captureVisibleToasts();
        return recordedToasts.slice();
      },
      clearToasts() {
        recordedToasts.length = 0;
        lastRecordedToastKey = "";
        const root = document.getElementById("elves-workspace-toast-root");
        if (root) {
          for (const btn of root.querySelectorAll("button")) btn.click();
        }
      },
    };
    await window.__ISLAND__.mount(
      "settings-page",
      {
        initialPage: cfg.initialPage,
        fromLogin: cfg.fromLogin,
        runtimeBridge: bridge,
        onBeforeBack: () => hostCalls.push({ kind: "onBeforeBack" }),
        onBack: () => hostCalls.push({ kind: "onBack" }),
      },
      "appearance-screen",
    );
  })()`);
  await browser.waitFor("Boolean(document.querySelector('[data-testid=\"settings-page\"]'))");
}

export async function browserOpenRowMoreMenu(browser, rowLabel) {
  await browser.cdp.eval(`(() => {
    const btn = document.querySelector(${JSON.stringify(`button[aria-label="${rowLabel} 更多操作"]`)});
    if (!btn) throw new Error("未找到更多操作按钮: " + ${JSON.stringify(rowLabel)});
    btn.click();
  })()`);
  await browser.waitFor(`Boolean(document.querySelector(${JSON.stringify(`[role="menu"][aria-label="${rowLabel} 操作菜单"]`)}))`);
  return browser.cdp.eval(`(() => {
    const menu = document.querySelector(${JSON.stringify(`[role="menu"][aria-label="${rowLabel} 操作菜单"]`)});
    return [...menu.querySelectorAll('[role="menuitem"]')].map(item => ({
      label: (item.textContent || "").trim(),
      disabled: item.hasAttribute("disabled") || item.getAttribute("aria-disabled") === "true",
    }));
  })()`);
}

export async function browserClickRowMenuAction(browser, rowLabel, actionLabel) {
  await browserOpenRowMoreMenu(browser, rowLabel);
  await browser.cdp.eval(`(() => {
    const menu = document.querySelector(${JSON.stringify(`[role="menu"][aria-label="${rowLabel} 操作菜单"]`)});
    const item = [...menu.querySelectorAll('[role="menuitem"]')].find(el => (el.textContent || "").trim() === ${JSON.stringify(actionLabel)});
    if (!item) throw new Error("未找到菜单项: " + ${JSON.stringify(actionLabel)});
    item.click();
  })()`);
}

export async function browserCloseOpenMenu(browser) {
  await browser.cdp.eval(`(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  })()`);
  await browser.waitFor("!document.querySelector('[role=\"menu\"]')");
}

export async function browserAssertBulkMoreMenuStates(browser, { partialLabel, allOnLabel, allOffLabel }) {
  const partialItems = await browserOpenRowMoreMenu(browser, partialLabel);
  const enableIdx = partialItems.findIndex(item => item.label === "在全部实例开启");
  const disableIdx = partialItems.findIndex(item => item.label === "从全部实例关闭");
  assert.ok(enableIdx >= 0 && disableIdx >= 0, "更多菜单必须同时提供全开与全关选项");
  assert.ok(enableIdx < disableIdx, "「在全部实例开启」应排在「从全部实例关闭」上方");
  assert.equal(partialItems[enableIdx].disabled, false);
  assert.equal(partialItems[disableIdx].disabled, false);
  await browserCloseOpenMenu(browser);

  const allOnItems = await browserOpenRowMoreMenu(browser, allOnLabel);
  assert.equal(allOnItems.find(i => i.label === "在全部实例开启")?.disabled, true);
  assert.equal(allOnItems.find(i => i.label === "从全部实例关闭")?.disabled, false);
  await browserCloseOpenMenu(browser);

  const allOffItems = await browserOpenRowMoreMenu(browser, allOffLabel);
  assert.equal(allOffItems.find(i => i.label === "在全部实例开启")?.disabled, false);
  assert.equal(allOffItems.find(i => i.label === "从全部实例关闭")?.disabled, true);
  await browserCloseOpenMenu(browser);
  return { partialItems, enableIdx, disableIdx };
}

export async function browserClickMatrixCheckbox(browser, matchTerms) {
  const terms = Array.isArray(matchTerms) ? matchTerms : [matchTerms];
  await browser.cdp.eval(`(() => {
    const terms = ${JSON.stringify(terms)};
    const list = [...document.querySelectorAll('[role="checkbox"]')];
    const target = list.find(el => {
      const label = el.getAttribute("aria-label") || "";
      return terms.every(t => label.includes(t));
    });
    if (!target) throw new Error("未找到复选框: " + terms.join(" & "));
    target.click();
  })()`);
}
