import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import {
  appearanceContrastRatio,
  appearanceSurfaceColors,
  appearanceThemeColors,
  mixColor,
} from "../../assets/harness/features/appearance/theme.js";
import * as pmVendor from "../../assets/harness/vendor/prosemirror.esm.js";

const noop = () => {};
const asyncNoop = async () => {};
const RealDate = Date;
const realSetImmediate = setImmediate;

const activeCleanups = [];
afterEach(() => {
  while (activeCleanups.length) {
    const cleanup = activeCleanups.pop();
    try { cleanup(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 6) {
  return (async () => {
    for (let i = 0; i < turns; i++) await new Promise(resolve => realSetImmediate(resolve));
  })();
}

const popupStub = {
  activePopup: null,
  cancelPendingPopup: noop,
  closeAppMenus: noop,
  closePopup: noop,
  contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
  fitPopup: noop,
  hasPendingPopup: () => false,
  isKeyboardContextMenuEvent: () => false,
  openDeferredPopup: noop,
  openPopup: noop,
  pendingPopup: null,
  registerAppMenuCloser: noop,
  registerSelectCommitter: noop,
  renderPopup: noop,
  resolveContextMenuPopupOptions: () => ({}),
  setActivePopup: noop,
  togglePopup: noop,
};

function createPaneRegistryMock(pane = null, readMainSessionState = () => ({}), overrides = {}) {
  return {
    abortAllPaneReads: noop,
    canMainPaneTakeFocus: () => true,
    canPaneTakeFocus: () => true,
    cancelPaneOptimizationsForThread: noop,
    clearAllPaneAttachments: noop,
    clearPaneDispatchErrors: noop,
    closeAllPaneMenus: noop,
    closeAllSidePaneMenus: noop,
    conversationPaneFromNode: () => pane,
    dispatchToSubscribedPanes: noop,
    disposeAllConversationPanes: noop,
    getAllRegisteredConversationPanes: () => (pane ? [pane] : []),
    getConversationPanesForThread: () => (pane ? [pane] : []),
    getFocusedConversationPane: () => pane,
    getLastActiveWritablePane: () => pane,
    getMainConversationPane: () => pane,
    getMainPaneAttachments: () => ({ clear: noop, restore: noop, snapshot: () => [], hasAttachments: () => false }),
    getMainPaneComposer: () => pane?.composer || null,
    getMainPaneRef: ref => pane?.refs?.[ref] || null,
    getPaneDispatchErrors: () => [],
    getProtectedLiveThreadIds: () => new Set(),
    getSideConversationPanes: () => [],
    getSubscribedConversationPanes: () => (pane ? [pane] : []),
    isProtectedLiveThread: () => false,
    isWorkspaceVisible: () => true,
    notifyAllPanesModelsUpdated: noop,
    notifyAllPanesSkillsUpdated: noop,
    notifyAllPanesWorkspaceVisibility: noop,
    notifySidePanesApprovalChanged: noop,
    notifySidePanesCompactionChanged: noop,
    notifySidePanesConnectionChanged: noop,
    notifySidePanesMarkdownRefresh: noop,
    notifySidePanesModelsUpdated: noop,
    notifySidePanesReceiptChanged: noop,
    notifySidePanesSkillsUpdated: noop,
    notifySidePanesThemeOrLayoutChanged: noop,
    notifySidePanesVisibilityChanged: noop,
    readMainComposerState: () => pane?.composer?.state || {},
    readMainSessionState,
    refitAllPaneMenus: noop,
    refitAllSidePaneMenus: noop,
    registerConversationPane: noop,
    registerMainConversationPane: noop,
    reportPaneHandlerError: noop,
    setFocusedConversationPane: noop,
    syncAllSidePanePresences: noop,
    unregisterConversationPane: noop,
    unregisterMainConversationPane: noop,
    ...overrides,
  };
}

function flushTimers(ms = 15) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 通用轻量伪 DOM 元素：供 session-tools / appearance dialog / session-menu-controller / session-composer 真实挂载复用。
function createFakeElement(tag = "div", className = "", text = "") {
  let ownText = String(text ?? "");
  const attrs = new Map();
  const listeners = new Map();
  const styleProps = new Map();
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    id: "",
    type: "",
    name: "",
    value: "",
    title: "",
    placeholder: "",
    innerHTML: "",
    tabIndex: -1,
    hidden: false,
    disabled: false,
    inert: false,
    checked: false,
    open: false,
    isConnected: true,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
    clientWidth: 0,
    clientHeight: 0,
    offsetWidth: 0,
    selectionStart: 0,
    selectionEnd: 0,
    dataset: {},
    children: [],
    parentNode: null,
    style: {
      setProperty(k, v) { styleProps.set(k, String(v)); this[k] = String(v); },
      getPropertyValue(k) { return styleProps.get(k) ?? ""; },
      removeProperty(k) { styleProps.delete(k); delete this[k]; },
    },
    className: String(className || ""),
    classList: {
      add(...names) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        el.className = [...set].join(" ");
      },
      remove(...names) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        el.className = [...set].join(" ");
      },
      toggle(name, force) {
        const set = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name); else set.delete(name);
        el.className = [...set].join(" ");
        return next;
      },
      contains(name) {
        return String(el.className || "").split(/\s+/).includes(name);
      },
    },
    get childNodes() { return this.children; },
    get firstChild() { return this.children[0] || null; },
    get firstElementChild() { return this.children[0] || null; },
    get lastElementChild() { return this.children.at(-1) || null; },
    get textContent() {
      return this.children.length ? this.children.map(c => c.textContent ?? "").join("") : ownText;
    },
    set textContent(v) {
      ownText = String(v ?? "");
      this.children = [];
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "id") this.id = String(v);
      if (k === "title") this.title = String(v);
      if (k === "tabindex") this.tabIndex = Number(v);
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue;
        const child = typeof item === "string" || typeof item === "number"
          ? { tagName: "#TEXT", textContent: String(item), children: [], parentNode: this }
          : item;
        if (child.parentNode && child.parentNode !== this && typeof child.remove === "function") child.remove();
        child.parentNode = this;
        this.children.push(child);
      }
    },
    prepend(...items) {
      for (const item of [...items].reverse()) {
        if (item == null || item === false) continue;
        const child = typeof item === "string" || typeof item === "number"
          ? { tagName: "#TEXT", textContent: String(item), children: [], parentNode: this }
          : item;
        child.parentNode = this;
        this.children.unshift(child);
      }
    },
    replaceChildren(...items) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      ownText = "";
      this.append(...items);
    },
    insertBefore(node, ref) {
      if (!node) return node;
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    },
    before(...items) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      for (let i = 0; i < items.length; i++) {
        items[i].parentNode = this.parentNode;
        this.parentNode.children.splice(idx + i, 0, items[i]);
      }
    },
    after(...items) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      for (let i = 0; i < items.length; i++) {
        items[i].parentNode = this.parentNode;
        this.parentNode.children.splice(idx + 1 + i, 0, items[i]);
      }
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some(child => typeof child.contains === "function" && child.contains(target));
    },
    matches(selector) {
      const parts = String(selector || "").split(",").map(s => s.trim()).filter(Boolean);
      return parts.some(part => {
        if (part.startsWith("#")) return this.id === part.slice(1);
        if (part.startsWith(".")) {
          const tokens = part.split(".").filter(Boolean);
          return tokens.every(tok => this.classList.contains(tok));
        }
        if (part.startsWith("[") && part.endsWith("]")) {
          const inner = part.slice(1, -1);
          const eq = inner.indexOf("=");
          if (eq >= 0) {
            const k = inner.slice(0, eq).trim();
            const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
            return this.getAttribute(k) === v;
          }
          return this.hasAttribute(inner) || Boolean(this[inner]);
        }
        return this.tagName === part.toUpperCase();
      });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(selector) {
      for (const child of this.children) {
        if (typeof child.matches === "function" && child.matches(selector)) return child;
        if (typeof child.querySelector === "function") {
          const hit = child.querySelector(selector);
          if (hit) return hit;
        }
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (typeof child.matches === "function" && child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event) {
      const type = event?.type || event;
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    click() {
      this.onclick?.({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
      this.dispatchEvent({ type: "click", target: this, preventDefault: noop, stopPropagation: noop });
    },
    focus() {},
    blur() {},
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 120, bottom: 28, width: 120, height: 28 }),
    animate: () => ({ finished: Promise.resolve(), cancel: noop }),
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    _attrs: attrs,
    _listeners: listeners,
  };
  return el;
}

// 真实加载 session-tools.js（移动端模式直接走 mountSessionToolPages）以端到端验证多仓库变更契约与旧后台回退。
async function createWorkspaceChangesHarness({ request, cache = null, context = {} } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const workspace = createFakeElement("div", "workspace");
  const trigger = createFakeElement("button", "session-tools-trigger");
  workspace.append(trigger);
  const body = createFakeElement("body");
  body.append(workspace);

  const documentMock = {
    body,
    documentElement: createFakeElement("html"),
    hidden: false,
    activeElement: null,
    createElement: tag => {
      const el = createFakeElement(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    createDocumentFragment: () => createFakeElement("#fragment"),
    getSelection: () => ({ isCollapsed: true, rangeCount: 0 }),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  const windowMock = {
    innerWidth: 400,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame: noop,
  };
  const historyState = { state: null };
  const historyMock = {
    get state() { return historyState.state; },
    pushState(state) { historyState.state = state; },
    replaceState(state) { historyState.state = state; },
    back: noop,
  };

  const ctxState = {
    deviceId: "dev-1",
    cacheScope: "scope-1",
    threadId: "thread-1",
    projectId: "",
    creating: false,
    connected: true,
    ...context,
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "channels.js": {
        measurementsExcludingOrigin: () => [],
        remoteMediaCandidates: () => [],
        remoteMediaUrl: v => v,
        requestReadOverWs: async () => null,
        requestRemote: async () => ({ ok: true }),
      },
      "session-files.js": {
        createWorkspaceBranch: git => createFakeElement("span", "workspace-branch", git?.branch || git?.detachedHead || ""),
        createWorkspaceLocation: title => {
          const element = createFakeElement("div", "workspace-location");
          const branch = createFakeElement("span", "workspace-branch");
          const text = createFakeElement("span", "workspace-location-text", title || "");
          element.append(text, branch);
          return {
            element,
            branch,
            set(value, git = null) {
              text.textContent = value || "";
              branch.textContent = git?.branch || "";
            },
          };
        },
        displayWorkspaceName: v => String(v || ""),
        displayWorkspacePath: v => String(v || ""),
        mountPreviewControlsScroll: () => ({ sync: noop, reset: noop, dispose: noop }),
        mountSessionFiles: () => ({
          open: noop, openFile: noop, close: noop, hide: noop, updateContext: noop,
          isOpen: () => false, setVisible: noop, setOnline: noop, dispose: noop,
        }),
        setWorkspaceBranch: (node, git) => {
          if (node) node.textContent = git?.branch || git?.detachedHead || "";
        },
      },
      "attachments.js": { safeInlineImageSource: v => v },
      "platform.js": { getAndroidAppInfo: () => null, isAndroidContainer: () => false },
      "ui/button.js": {
        applyButton: node => node,
        createButton: ({ label = "", ariaLabel = "", className = "", onClick } = {}) => {
          const b = createFakeElement("button", className, label);
          if (ariaLabel) b.setAttribute("aria-label", ariaLabel);
          b.onclick = onClick || null;
          return b;
        },
        setButtonLabel: (node, label) => { if (node) node.textContent = label; },
        setButtonLoading: noop,
      },
      "ui/icons.js": { icon: name => createFakeElement("span", `ui-icon icon-${name}`) },
      "ui/input.js": {
        createSearchInput: ({ ariaLabel = "" } = {}) => {
          const root = createFakeElement("div", "search-box");
          const input = createFakeElement("input", "search-input");
          if (ariaLabel) input.setAttribute("aria-label", ariaLabel);
          root.append(input);
          return { root, wrap: root, input, sync: noop, dispose: noop };
        },
      },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/datetime.js": { activeDateTimePicker: null },
      "ui/popup.js": {
        activePopup: null, pendingPopup: null, cancelPendingPopup: noop,
        closePopup: noop, openPopup: noop,
      },
      "ui/motion.js": {
        MOTION_ENTER_FALLBACK_MS: 220,
        MOTION_EXIT_FALLBACK_MS: 165,
        MOTION_ENTER_MS: 220,
        MOTION_EXIT_MS: 165,
        prefersReducedMotion: () => true,
        canAnimateMotion: () => false,
        waitForMotionEnd: (_n, _opts, cb) => cb?.(),
      },
      "ui/mobile-screen.js": {
        MOBILE_SCREEN_ENTER_FALLBACK_MS: 220,
        MOBILE_SCREEN_EXIT_FALLBACK_MS: 165,
        MOBILE_SCREEN_FALLBACK_MS: 165,
        acquireWorkspaceInertLock: noop,
        cancelMobileScreenExit: noop,
        clearMobileScreenRoutes: state => ({ ...(state || {}) }),
        enterMobileScreen: node => { if (node) node.hidden = false; },
        exitMobileScreen: (node, _opts, done) => { if (node) node.hidden = true; done?.(); return { cancel: noop }; },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop,
        restoreMobileScreenFocus: noop,
        stripRelatedReturnToParent: noop,
        trapMobileScreenTabFocus: noop,
      },
      "session-status.js": {
        normalizeSessionStatus: v => v,
        sessionStatusPresentation: () => ({}),
      },
    },
    globals: {
      document: documentMock,
      window: windowMock,
      history: historyMock,
      location: { href: "http://127.0.0.1:45223/#thread=thread-1", origin: "http://127.0.0.1:45223", pathname: "/", hash: "#thread=thread-1" },
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      ResizeObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
    },
  });

  const transport = async (path, init, handleResponse) => {
    const payload = JSON.parse(init?.body || "{}");
    try {
      const data = await request(path, payload);
      return await handleResponse({ ok: true, status: 200, json: async () => data });
    } catch (error) {
      if (error && Number.isInteger(error.code)) {
        return await handleResponse({
          ok: false,
          status: error.code,
          json: async () => ({ ok: false, message: error.message }),
        });
      }
      throw error;
    }
  };

  const mod = await loader.importModule("session-tools.js");
  const tools = mod.mountSessionTools({
    workspace,
    trigger,
    getContext: () => ({ ...ctxState }),
    beforeOpen: noop,
    cache,
    request: transport,
  });

  activeCleanups.push(() => {
    tools.dispose();
    loader.dispose();
  });

  return { tools, workspace, body, ctxState };
}

test("项目选择只保留已保存项目，真实同名项目显示路径，合成项目不参与重名判断", async () => {
  await withHarnessMocks(
    {
      "core/pane-registry.js": { getMainPaneRef: () => null },
      "core/state.js": { session: null, getSidebar: () => null },
    },
    async loader => {
      const { newChatProjectOptions } = await loader.importModule("features/composer/creation-state.js");
      const projects = [
        { id: "saved-z", name: "同名项目", roots: ["C:\\repo\\one"] },
        { id: "saved-a", name: "同名项目", roots: ["D:\\repo\\two"] },
        { id: "saved-unique", name: "唯一项目", roots: ["E:\\repo\\unique"] },
        { id: "workspace-old", name: "唯一项目", roots: ["C:\\tmp\\unique"], synthetic: true },
      ];
      const options = newChatProjectOptions(projects);
      assert.deepEqual(Array.from(options, option => option.value), ["saved-z", "saved-a", "saved-unique", ""]);
      assert.deepEqual(
        Array.from(options.slice(0, 3), option => option.description),
        ["C:\\repo\\one", "D:\\repo\\two", ""]
      );
      assert.ok(
        options.slice(0, 3).every(option => option.searchText === undefined && option.searchLabelOnly === true),
        "项目选择选项不得注入路径 searchText，且须仅按项目名搜索"
      );
      assert.equal(options.at(-1).label, "不在项目中工作");
      assert.deepEqual(options, newChatProjectOptions(projects.filter(project => !project.synthetic)));
    }
  );
});


test("多仓库变更按仓库隔离同名路径，保留分组信息和各仓库折叠状态", async () => {
  const alpha = { repository: "web/alpha", path: "src/app.ts", section: "unstaged", status: "M" };
  const beta = { ...alpha, repository: "web/beta" };
  const alphaGroup = JSON.stringify(["web/alpha", "unstaged"]);
  const betaGroup = JSON.stringify(["web/beta", "unstaged"]);
  const listPayload = {
    ok: true,
    root: "D:/workspace",
    revision: "a".repeat(64),
    truncated: false,
    git: { branch: "main", detachedHead: null },
    repositories: ["web/alpha", "web/beta"].map(path => ({
      path,
      root: `D:/workspace/${path}`,
      fileCount: 1,
      truncated: false,
      error: null,
      git: { branch: path === "web/alpha" ? "feature/alpha" : "release/beta", detachedHead: null },
    })),
    files: [alpha, beta],
  };

  const detailRequests = [];
  const savedUiPuts = [];
  const cache = {
    async get(_scope, kind, id) {
      if (kind === "workspace-list") {
        return {
          schema: 1,
          responseVersion: 3,
          kind: "workspace-list",
          target: id,
          root: listPayload.root,
          response: listPayload,
          ui: { collapsed: { [alphaGroup]: true, [betaGroup]: false }, scrollTop: 0, wrap: false },
        };
      }
      return null;
    },
    async put(_scope, kind, id, value) {
      if (kind === "workspace-list") savedUiPuts.push({ id, value });
    },
    async remove() {},
  };

  const { tools, workspace } = await createWorkspaceChangesHarness({
    cache,
    request: async (path, payload) => {
      if (path === "/api/workspace/changes") return listPayload;
      if (path === "/api/workspace/change") {
        detailRequests.push(payload);
        return {
          ok: true,
          root: listPayload.root,
          revision: listPayload.revision,
          repository: payload.repository,
          path: payload.path,
          section: payload.section,
          status: "M",
          kind: "text",
          truncated: false,
          diff: `+from-${payload.repository}`,
        };
      }
      throw new Error(`unexpected request: ${path}`);
    },
  });

  tools.open("changes");
  await flushTimers();

  // 验证多仓库分区渲染出两个独立仓库节与各自分支标签，以及根分支 main
  const repoSections = workspace.querySelectorAll(".session-tools-repository");
  assert.equal(repoSections.length, 2, "两个仓库应分别渲染为独立分组节");
  const allBranches = workspace.querySelectorAll(".workspace-branch").map(n => n.textContent).filter(Boolean);
  assert.ok(allBranches.includes("main"), "根工作区应显示主分支 main");
  assert.ok(allBranches.includes("feature/alpha"), "alpha 仓库应保留自身分支 feature/alpha");
  assert.ok(allBranches.includes("release/beta"), "beta 仓库应保留自身分支 release/beta");

  // 验证同名路径按仓库隔离为两个独立按钮，且 aria-label 使用 displayedPath (web/beta/src/app.ts)
  const fileButtons = workspace.querySelectorAll(".session-tools-file");
  assert.equal(fileButtons.length, 2, "不同仓库下同名 src/app.ts 必须按 detailKey 隔离，不得互相覆盖");
  const labels = fileButtons.map(btn => btn.getAttribute("aria-label"));
  assert.ok(labels.some(l => l.includes("web/alpha/src/app.ts")));
  assert.ok(labels.some(l => l.includes("web/beta/src/app.ts")));

  // 验证通过真实 uiState 恢复各仓库折叠状态：alpha 组为折叠，beta 组保持展开
  const groupToggles = workspace.querySelectorAll(".session-tools-group-toggle");
  assert.equal(groupToggles.length, 2);
  assert.equal(groupToggles[0].getAttribute("aria-expanded"), "false", "web/alpha 未暂存分组应保持折叠");
  assert.equal(groupToggles[1].getAttribute("aria-expanded"), "true", "web/beta 未暂存分组应保持展开");

  // 分别点击两个同名文件按钮，验证详情请求准确携带各自 repository
  fileButtons[0].click();
  await flushTimers();
  fileButtons[1].click();
  await flushTimers();
  assert.deepEqual(detailRequests.map(r => [r.repository, r.path]), [
    ["web/alpha", "src/app.ts"],
    ["web/beta", "src/app.ts"],
  ]);
});


test("多仓库变更拒绝越界、重复仓库和错误仓库的详情，同时兼容单仓库旧响应", async () => {
  const file = { repository: "alpha", path: "same.txt", section: "untracked", status: "A" };
  const repository = { path: "alpha", root: "D:/workspace/alpha", fileCount: 1, truncated: false, error: null };
  const baseResponse = {
    ok: true,
    root: "D:/workspace",
    revision: "b".repeat(64),
    truncated: false,
    repositories: [repository],
    files: [file],
  };

  // 1) 越界仓库路径与重复仓库均须被真实 listResponse 拒绝
  for (const badPayload of [
    ...["../outside", "/outside", "C:/outside", "alpha/.git/objects"].map(badPath => ({
      ...baseResponse,
      files: [{ ...file, repository: badPath }],
    })),
    { ...baseResponse, repositories: [repository, repository] },
  ]) {
    const { tools, workspace } = await createWorkspaceChangesHarness({
      request: async path => {
        if (path === "/api/workspace/changes") return badPayload;
        throw new Error(`unexpected ${path}`);
      },
    });
    tools.open("changes");
    await flushTimers();
    assert.equal(workspace.querySelectorAll(".session-tools-file").length, 0, "非法多仓库响应不得渲染任何变更项");
    const statusText = workspace.querySelector(".session-tools-status.error-text")?.textContent || "";
    assert.match(statusText, /变更列表响应无效/, "非法多仓库响应须报列表响应无效");
    tools.dispose();
  }

  // 2) 合法详情应正常渲染，返回错误仓库（beta != alpha）的详情必须被真实 detailResponse 拒绝
  const validDetail = {
    ok: true,
    ...file,
    root: baseResponse.root,
    revision: baseResponse.revision,
    kind: "text",
    truncated: false,
    diff: "+alpha",
  };
  let detailMode = "valid";
  const detailHarness = await createWorkspaceChangesHarness({
    request: async path => {
      if (path === "/api/workspace/changes") return baseResponse;
      if (path === "/api/workspace/change") {
        return detailMode === "valid" ? validDetail : { ...validDetail, repository: "beta" };
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  detailHarness.tools.open("changes");
  await flushTimers();
  const [alphaBtn] = detailHarness.workspace.querySelectorAll(".session-tools-file");
  assert.ok(alphaBtn, "合法多仓库响应应渲染 alpha/same.txt");
  alphaBtn.click();
  await flushTimers();
  assert.match(detailHarness.workspace.querySelector(".session-tools-detail-content")?.textContent || "", /\+alpha/);

  // 另建干净实例测试错误仓库详情被拒绝
  detailMode = "wrong-repo";
  const wrongDetailHarness = await createWorkspaceChangesHarness({
    request: async path => {
      if (path === "/api/workspace/changes") return baseResponse;
      if (path === "/api/workspace/change") return { ...validDetail, repository: "beta" };
      throw new Error(`unexpected ${path}`);
    },
  });
  wrongDetailHarness.tools.open("changes");
  await flushTimers();
  wrongDetailHarness.workspace.querySelectorAll(".session-tools-file")[0].click();
  await flushTimers();
  assert.equal(wrongDetailHarness.workspace.querySelector(".session-tools-detail-content"), null, "错误仓库的详情响应必须被拒绝");
  assert.match(
    wrongDetailHarness.workspace.querySelector(".session-tools-cache-note")?.textContent || "",
    /文件差异响应无效/
  );

  // 3) 兼容单仓库旧响应（无 repositories 字段、file 无 repository 字段）
  const { repository: _repo, ...legacyFile } = file;
  const legacyHarness = await createWorkspaceChangesHarness({
    request: async path => {
      if (path === "/api/workspace/changes") {
        return {
          ok: true,
          root: baseResponse.root,
          revision: baseResponse.revision,
          truncated: false,
          files: [legacyFile],
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  legacyHarness.tools.open("changes");
  await flushTimers();
  assert.equal(legacyHarness.workspace.querySelectorAll(".session-tools-repository").length, 0, "单仓库旧响应不构造多仓库分区");
  const legacyButtons = legacyHarness.workspace.querySelectorAll(".session-tools-file");
  assert.equal(legacyButtons.length, 1);
  assert.equal(legacyButtons[0].getAttribute("aria-label"), "未跟踪：same.txt");
});


test("新版多仓库页面连接旧后台时仅对旧白名单拒绝回退，并暂时记住旧能力", async () => {
  const calls = [];
  const legacyList = {
    ok: true,
    root: "D:/workspace",
    revision: "c".repeat(64),
    truncated: false,
    files: [{ path: "legacy.txt", section: "unstaged", status: "M" }],
  };
  const h = await createWorkspaceChangesHarness({
    request: async (path, payload) => {
      calls.push({ path, payload: structuredClone(payload) });
      if (payload.allRepositories) {
        throw Object.assign(new Error("只能通过会话或项目标识读取变更"), { code: 400 });
      }
      return legacyList;
    },
  });

  h.tools.open("changes");
  await flushTimers();
  assert.equal(calls.length, 2, "首次遭遇旧版白名单 400 后应自动回退不带 allRepositories 的请求");
  assert.equal(calls[0].payload.allRepositories, true);
  assert.equal(calls[1].payload.allRepositories, undefined);
  assert.equal(h.workspace.querySelectorAll(".session-tools-file").length, 1);

  // 手动点击刷新，仍在 30s 记忆期内，应直接跳过 allRepositories 试探
  const refreshBtn = h.workspace.querySelector(".session-tools-refresh");
  assert.ok(refreshBtn);
  refreshBtn.click();
  await flushTimers();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.allRepositories, undefined, "30s 内应记住旧后台能力，不再携带 allRepositories");

  // 403 访问撤销等真实错误绝不回退，仅请求 1 次并直接展示错误
  const revokedCalls = [];
  const revokedHarness = await createWorkspaceChangesHarness({
    request: async (path, payload) => {
      revokedCalls.push({ path, payload: structuredClone(payload) });
      throw Object.assign(new Error("访问已撤销"), { code: 403 });
    },
  });
  revokedHarness.tools.open("changes");
  await flushTimers();
  assert.equal(revokedCalls.length, 1, "403 错误不得回退重试");
  assert.match(revokedHarness.workspace.querySelector(".session-tools-status.error-text")?.textContent || "", /访问已撤销/);
});


test("主会话保留背景透明度与铺法，无底图时隐藏且同文档侧边面板天然共用顶层底图", async () => {
  const attributes = new Map();
  const image = {
    hidden: true,
    style: {},
    getAttribute: name => attributes.get(name) ?? null,
    removeAttribute: name => attributes.delete(name),
    set src(value) { attributes.set("src", value); },
  };
  const remoteBackground = { dataUrl: "data:image/png;base64,cHJldmlldw==" };
  const appearance = { backgroundOpacity: 30, backgroundFit: "cover" };

  await withHarnessMocks(
    {
      "platform.js": {
        getAndroidAppInfo: () => null,
        isAndroidContainer: () => false,
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => image, element: createFakeElement },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/composer/composer-menus.js": { refitComposerMenus: noop },
      "features/composer/prompt-editor.js": { invalidateEditorHeightCache: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/messages/media-state.js": { scheduleMermaidBlocks: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "core/pane-registry.js": { notifySidePanesThemeOrLayoutChanged: noop },
    },
    async loader => {
      const themeMod = await loader.importModule("features/appearance/theme.js");
      const { syncRemoteBackground } = await loader.importModule("features/appearance/apply.js");
      Object.assign(themeMod.remoteBackground, remoteBackground);
      Object.assign(themeMod.appearance, appearance);
      syncRemoteBackground();
      assert.equal(image.hidden, false);
      assert.equal(image.style.opacity, "0.3");
      assert.equal(image.style.objectFit, "cover");
      assert.equal(image.getAttribute("src"), remoteBackground.dataUrl);
      themeMod.appearance.backgroundOpacity = 3;
      themeMod.appearance.backgroundFit = "contain";
      syncRemoteBackground();
      assert.equal(image.style.opacity, "0.03");
      assert.equal(image.style.objectFit, "contain");
      themeMod.remoteBackground.dataUrl = "";
      syncRemoteBackground();
      assert.equal(image.hidden, true);
      assert.equal(image.getAttribute("src"), null);
    },
    {
      globals: {
        matchMedia: () => ({ matches: false }),
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      },
    }
  );
});


test("会话状态语义色覆盖浅深与自定义主题，保持至少三比一且不改异常色", () => {
  const names = ["occupied", "reply", "active", "scheduled", "background"];
  const palettes = [
    ["light", "#ffffff", "#3b3b3b", 45],
    ["dark", "#1e1e1e", "#cccccc", 60],
    ["light", "#e7dfca", "#353027", 0],
    ["dark", "#3f293a", "#f8e8f2", 100],
    ["light", "#222222", "#eeeeee", 100],
    ["dark", "#fafafa", "#292929", 45],
  ];
  for (const [theme, background, foreground, contrast] of palettes) {
    const palette = { background, foreground, contrast, accent: "#16a34a" };
    const colors = appearanceThemeColors(theme, palette);
    const alphaMatch = String(colors["sidebar-row-highlight"]).match(/,\s*([0-9.]+)\)$/);
    assert.ok(alphaMatch, "appearanceThemeColors 必须返回合法的 sidebar-row-highlight rgba 透明度");
    const alpha = Number(alphaMatch[1]);
    const selected = mixColor(colors.side, foreground, alpha);
    for (const name of names) {
      const color = colors[`session-status-${name}`];
      for (const surface of [colors.side, colors.bg, colors["control-bg"], selected]) {
        assert.ok(
          appearanceContrastRatio(color, surface) >= 3,
          `${theme} ${background} ${name} 对 ${surface} 可辨认`
        );
      }
    }
    assert.equal(colors.danger, theme === "dark" ? "#ff9c97" : "#b42318");
  }
  const light = appearanceThemeColors("light", { background: "#ffffff", foreground: "#3b3b3b", contrast: 45 });
  const dark = appearanceThemeColors("dark", { background: "#1e1e1e", foreground: "#cccccc", contrast: 60 });
  assert.equal(light["session-status-reply"], "#626b77");
  assert.equal(dark["session-status-reply"], "#e6e8ed");
});


test("普通主按钮采用极性固定与明暗视觉适应，不回写配置且与语义按钮隔离", () => {
  const palette = { background: "#1e1e1e", foreground: "#cccccc", accent: "#16a34a", button: "#16a34a", contrast: 60 };
  const saved = { ...palette };
  const colors = appearanceThemeColors("dark", palette);
  assert.equal(colors["button-bg"], "#16a34a"); assert.equal(colors["button-text"], "#eff6f4");
  assert.equal(colors["button-side-bg"], "#16a34a"); assert.equal(colors["button-side-text"], "#eff6f4");
  assert.equal(colors["appearance-card-bg"], "#2d2d2d");
  assert.equal(colors["button-card-bg"], "#16a34a"); assert.equal(colors["button-card-text"], "#eff6f4");
  assert.equal(colors["button-composer-bg"], "#16a34a");
  assert.equal(colors["button-composer-text"], "#eff6f4");
  assert.equal(colors["button-control-bg"], "#16a34a");
  assert.equal(colors["button-control-text"], "#eff6f4");
  assert.deepEqual(palette, saved);
  const light = appearanceThemeColors("light", { ...palette, background: "#ffffff", foreground: "#3b3b3b", contrast: 45 });
  assert.equal(light["button-bg"], "#16a34a"); assert.equal(light["button-text"], "#ffffff", "浅色背景保持脆亮纯白且极性不翻转");
  const inverseMode = appearanceThemeColors("light", palette);
  assert.equal(inverseMode["button-bg"], "#16a34a"); assert.equal(inverseMode["button-text"], "#eff6f4", "按真实背景亮度而非模式字符串判定暗适应");
  const customDark = appearanceThemeColors("dark", { ...palette, background: "#2c2a2a", accent: "#0078d4" });
  assert.equal(customDark["button-bg"], "#16a34a");
  assert.equal(customDark["button-text"], "#eff6f4", "深背景使用温和柔白去眩光");
  const withoutButton = appearanceThemeColors("dark", { ...palette, button: undefined });
  for (const key of ["primary-bg", "primary-text", "primary-hover", "primary-active", "accent-solid", "danger", "user-message-bg"]) {
    assert.equal(colors[key], withoutButton[key], `独立按钮配色不得影响 ${key}`);
  }
  for (const part of ["bg", "text", "hover", "active"]) {
    assert.equal(withoutButton[`button-${part}`], withoutButton[`primary-${part}`], "未配置颜色保留中性配色");
  }
});


test("普通主按钮在多背景多色相下极性零翻转、护栏防闷脏、保饱和压暗与高对比度升格均成立", () => {
  const prefixes = ["button", "button-side", "button-card", "button-composer", "button-control"];
  const isLightHex = hex => appearanceContrastRatio(hex, "#000000") > appearanceContrastRatio(hex, "#ffffff");
  const backgrounds = ["#000000", "#1e1e1e", "#2d2d2d", "#555555", "#776633", "#f5f2eb", "#ffffff"];
  const buttons = ["#000000", "#171717", "#16a34a", "#22c55e", "#4ade80", "#0ea5e9", "#38bdf8", "#f97316", "#d97706", "#facc15", "#767676", "#ffffff"];

  for (const button of buttons) {
    const refLightInk = isLightHex(appearanceThemeColors("dark", { background: "#222222", foreground: "#cccccc", button, contrast: 60 })["button-text"]);
    for (const theme of ["light", "dark"]) {
      for (const background of backgrounds) {
        const baseAt0 = appearanceThemeColors(theme, { background, foreground: "#cccccc", button, contrast: 0 });
        for (const contrast of [0, 45, 60, 100]) {
          const colors = appearanceThemeColors(theme, { background, foreground: "#cccccc", button, contrast });
          for (const part of ["bg", "text", "hover", "active"]) {
            assert.equal(colors[`button-${part}`], baseAt0[`button-${part}`], `对比度滑块不应改变主按钮 ${button}`);
          }
          const lightInk = isLightHex(colors["button-text"]);
          assert.equal(lightInk, refLightInk, `${button} 在 ${background} 上极性不得翻转`);
          const isDarkBg = appearanceContrastRatio(background, "#000000") <= 4.6;
          const minCr = lightInk ? (isDarkBg ? 3 : 2.75) : 4.5;
          for (const prefix of prefixes) {
            for (const state of ["bg", "hover", "active"]) {
              const fill = colors[`${prefix}-${state}`];
              const label = `${theme} ${background} ${button} ${contrast} ${prefix} ${state}`;
              assert.match(fill, /^#[0-9a-f]{6}$/, `合法色值 ${label}`);
              assert.ok(appearanceContrastRatio(fill, colors[`${prefix}-text`]) >= minCr - 0.01, `文字可读性 ${label}`);
            }
          }
          if (lightInk && button !== "#000000" && button !== "#171717") {
            const cr0 = appearanceContrastRatio(colors["button-bg"], colors["button-text"]);
            const crH = appearanceContrastRatio(colors["button-hover"], colors["button-text"]);
            const crA = appearanceContrastRatio(colors["button-active"], colors["button-text"]);
            assert.ok(crH >= cr0 && crA >= crH, `浅字非极黑按钮压暗应使对比度递增 ${button} ${background}`);
          }
        }
      }
    }
  }

  // 重点场景精确验证（深色暗适应去眩光/去荧光 vs 浅色明适应贴合 Apple HIG 鲜明脆亮）
  const darkVibrantGreen = appearanceThemeColors("dark", { background: "#222222", foreground: "#d4d4d4", button: "#22c55e", contrast: 60 });
  assert.equal(darkVibrantGreen["button-bg"], "#1da54f");
  assert.equal(darkVibrantGreen["button-text"], "#f4f9f7");
  const lightVibrantGreen = appearanceThemeColors("light", { background: "#ffffff", foreground: "#1a1c1f", button: "#22c55e", contrast: 45 });
  assert.equal(lightVibrantGreen["button-bg"], "#1fb255");
  assert.equal(lightVibrantGreen["button-text"], "#ffffff");

  const darkMint = appearanceThemeColors("dark", { background: "#222222", foreground: "#d4d4d4", button: "#4ade80", contrast: 60 });
  assert.equal(darkMint["button-bg"], "#65d98f");
  assert.equal(darkMint["button-text"], "#0d2a17");
  const lightMint = appearanceThemeColors("light", { background: "#ffffff", foreground: "#1a1c1f", button: "#4ade80", contrast: 45 });
  assert.equal(lightMint["button-bg"], "#4ade80");
  assert.equal(lightMint["button-text"], "#040f08");

  for (const hex of ["#0ea5e9", "#f97316", "#d97706"]) {
    const lt = appearanceThemeColors("light", { background: "#ffffff", foreground: "#1a1c1f", button: hex, contrast: 45 });
    assert.equal(lt["button-bg"], hex, `浅色背景保留 ${hex} 鲜明原色`);
    assert.equal(lt["button-text"], "#ffffff", `浅色背景 ${hex} 配脆亮纯白`);
    const dk = appearanceThemeColors("dark", { background: "#222222", foreground: "#d4d4d4", button: hex, contrast: 60 });
    assert.ok(isLightHex(dk["button-text"]) && dk["button-text"] !== "#ffffff", `深色背景 ${hex} 配温和柔白`);
    assert.ok(appearanceContrastRatio(dk["button-bg"], dk["button-text"]) >= 3, `深色背景 ${hex} 满足 >=3:1`);
  }

  // 极黑底向白提亮，产生可见 Hover/Active 区分
  const blackBtn = appearanceThemeColors("dark", { background: "#222222", foreground: "#d4d4d4", button: "#000000", contrast: 60 });
  assert.notEqual(blackBtn["button-hover"], "#000000");
  assert.notEqual(blackBtn["button-active"], blackBtn["button-hover"]);

  // 高对比度模式（prefers-contrast: more）：全色库三态 >= 4.5:1 且浅字回归纯白
  for (const button of buttons) {
    for (const background of ["#222222", "#ffffff"]) {
      const hc = appearanceThemeColors(background === "#ffffff" ? "light" : "dark", { background, foreground: "#cccccc", button, contrast: 60 }, { highContrast: true });
      if (isLightHex(hc["button-text"])) assert.equal(hc["button-text"], "#ffffff");
      for (const state of ["bg", "hover", "active"]) {
        assert.ok(appearanceContrastRatio(hc[`button-${state}`], hc["button-text"]) >= 4.5, `高对比度 ${button} ${background} ${state} >= 4.5:1`);
      }
    }
  }
});


test("外观表面与原生 Codex 默认调色一致，并区分输入框、控件及浅色普通提示", () => {
  const dark = appearanceSurfaceColors("dark", { background: "#181818", foreground: "#ffffff" });
  assert.equal(dark["composer-bg"], "#363636");
  assert.equal(dark["control-bg"], "#2d2d2d");
  assert.equal(dark["control-hover"], "#3d3d3d");
  assert.equal(dark["tooltip-bg"], dark["control-bg"]);
  assert.equal(dark["tooltip-text"], "#ffffff");
  const light = appearanceSurfaceColors("light", { background: "#ffffff", foreground: "#1a1c1f" });
  assert.equal(light["composer-bg"], "#ffffff");
  assert.equal(light["control-bg"], "#ffffff");
  assert.equal(light["tooltip-bg"], "#1a1c1f");
  assert.equal(light["tooltip-text"], "#ffffff");
});


test("自定义背景和前景分别参与明暗调色，不复用默认主题色或透明表面", () => {
  const dark = appearanceSurfaceColors("dark", { background: "#102030", foreground: "#f0e0d0" });
  assert.equal(dark["control-bg"], "#24313e");
  assert.equal(dark["composer-bg"], "#2d3944");
  assert.equal(dark["control-hover"], "#343f49");
  const light = appearanceSurfaceColors("light", { background: "#f0e0d0", foreground: "#182838" });
  assert.equal(light["control-bg"], "#f2e3d5");
  assert.equal(light["composer-bg"], "#f3e7da");
  assert.equal(light["tooltip-bg"], "#182838");
  assert.equal(light["tooltip-text"], "#f0e0d0");
  for (const value of [...Object.values(dark), ...Object.values(light)]) assert.match(value, /^#[0-9a-f]{6}$/);
});


test("模型按钮 hover 在输入框上合成，深色分组线增强，浅色仍沿用原线色", () => {
  const dark = appearanceSurfaceColors("dark", { background: "#1e1e1e", foreground: "#d4d4d4" });
  assert.equal(dark["composer-bg"], "#353535");
  assert.equal(dark["composer-hover"], "#414141", "模型按钮应高亮，不能变成更暗的页面 hover");
  assert.equal(dark["control-bg"], "#2e2e2e");
  assert.equal(dark["menu-divider"], "#484848");
  assert.notEqual(dark["composer-hover"], dark["control-hover"], "按钮和弹出菜单有不同的底色");
  const light = appearanceSurfaceColors("light", { background: "#ffffff", foreground: "#1f1f1f" });
  assert.equal(light["composer-hover"], "#f3f3f3");
  assert.equal(light["menu-divider"], "#e0e0e0", "浅色不附带加深分组线");
  const custom = appearanceSurfaceColors("dark", { background: "#102030", foreground: "#f0e0d0" });
  assert.notEqual(custom["composer-hover"], dark["composer-hover"]);
  assert.notEqual(custom["menu-divider"], dark["menu-divider"]);
});


// 真实挂载 features/appearance/dialog.js 的 mountSettingsPage，以端到端验证 HEX、字号与背景透明度输入绑定逻辑。
async function createSettingsDialogHarness({ appearanceOverrides = {}, remoteBackgroundInit = { dataUrl: "data:image/png;base64,AA==", name: "bg.png" } } = {}) {
  const nodes = new Map();
  const documentMock = {
    activeElement: null,
    documentElement: createFakeElement("html"),
    body: createFakeElement("body"),
    createElement: tag => {
      const el = createFakeElement(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const windowMock = {
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  function ensureSelectorNode(selector) {
    if (nodes.has(selector)) return nodes.get(selector);
    const id = selector.startsWith("#") ? selector.slice(1) : "";
    const tag = selector.includes("input") || selector.includes("font") || selector.includes("opacity") || selector.includes("limit") || selector.includes("contrast")
      ? "input" : "div";
    const el = createFakeElement(tag);
    if (id) el.id = id;
    if (selector.endsWith("-entry")) {
      el.append(createFakeElement("span", "appearance-nav-icon"));
    }
    // 为带 .appearance-field 祖先的数值/字号输入框自动构造字段容器与描述子节点
    if (["#appearance-font", "#appearance-code-font-size", "#appearance-file-reading-font",
      "#appearance-background-opacity", "#appearance-live-thread-limit", "#appearance-conversation-width"].includes(selector)) {
      const field = createFakeElement("div", "appearance-field");
      const copy = createFakeElement("span", "appearance-field-copy");
      field.append(copy, el);
      el.blur = () => {
        if (documentMock.activeElement === el) documentMock.activeElement = null;
        el.onblur?.();
      };
    }
    nodes.set(selector, el);
    return el;
  }

  const appearance = {
    theme: "dark",
    themeMode: "dark",
    themePreset: "default",
    fontSize: 14,
    codeFontSize: 14,
    fileReadingFontSize: 12,
    backgroundOpacity: 35,
    backgroundFit: "cover",
    conversationWidth: 760,
    projectThreadLimit: 10,
    liveThreadCacheLimit: 8,
    uiFont: "",
    codeFont: "",
    uiFontWeight: "400",
    codeFontWeight: "400",
    sendShortcut: "enter",
    sessionSendMode: "queue",
    colors: {
      dark: { accent: "#16a34a", background: "#1e1e1e", foreground: "#cccccc", button: "#16a34a", contrast: 60 },
      light: { accent: "#16a34a", background: "#ffffff", foreground: "#3b3b3b", button: "#16a34a", contrast: 45 },
    },
    palettes: {
      default: {
        dark: { accent: "#16a34a", background: "#1e1e1e", foreground: "#cccccc", button: "#16a34a", contrast: 60 },
        light: { accent: "#16a34a", background: "#ffffff", foreground: "#3b3b3b", button: "#16a34a", contrast: 45 },
      },
    },
    ...appearanceOverrides,
  };
  const remoteBackground = { ...remoteBackgroundInit };
  let syncThemeControlsCb = null;
  let applySaves = 0;

  const loader = createHarnessModuleLoader({
    mocks: {
      "diagnostics.js": { exportAndroidDiagnostics: asyncNoop, sendAndroidDiagnostics: asyncNoop },
      "permissions.js": { mountInstancePermissions: () => ({ show: noop, hide: noop, refreshInstance: noop, dispose: noop }) },
      "platform.js": {
        getAndroidAppInfo: () => null,
        getAndroidNotificationSettings: async () => null,
        isAndroidContainer: () => false,
        openAndroidNotificationSystemSettings: noop,
        requestAndroidNotificationPermission: asyncNoop,
        subscribeAndroidNotificationSettings: () => noop,
      },
      "pwa.js": { getPwaCacheState: () => ({ status: "idle" }), retryPwaCache: asyncNoop },
      "ui/button.js": {
        createButton: ({ label = "", onClick, className = "" } = {}) => {
          const b = createFakeElement("button", className, label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/dialog.js": { confirmAction: async () => false },
      "ui/dom.js": {
        $: (selector, root) => {
          const hit = root?.querySelector?.(selector);
          if (hit) return hit;
          return ensureSelectorNode(selector);
        },
        button: (text = "", label = "", onClick = null, className = "") => {
          const b = createFakeElement("button", className, text);
          if (label) b.setAttribute("aria-label", label);
          b.onclick = onClick;
          return b;
        },
        element: (tag, cls, text) => {
          const el = createFakeElement(tag, cls, text);
          return el;
        },
      },
      "ui/icons.js": { icon: name => createFakeElement("span", `ui-icon icon-${name}`) },
      "ui/input.js": {
        applyUnitInput: noop,
        createTextInput: ({ id = "", className = "" } = {}) => {
          const input = createFakeElement("input", className);
          if (id) {
            input.id = id;
            nodes.set(`#${id}`, input);
          }
          input.blur = () => {
            if (documentMock.activeElement === input) documentMock.activeElement = null;
            input.onblur?.();
          };
          return input;
        },
      },
      "ui/motion.js": { MOTION_EXIT_FALLBACK_MS: 165, prefersReducedMotion: () => true, waitForMotionEnd: (_n, _m, cb) => cb?.() },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, setActivePopup: noop },
      "ui/select.js": {
        selectControl: id => {
          const el = ensureSelectorNode(`#${id}`);
          return el;
        },
        setSelectOptions: noop,
        setSelectValue: (el, v) => { if (el) el.value = v; },
      },
      "ui/segmented.js": { createSegmented: () => ({ root: createFakeElement("div"), items: [], setValue: noop, setDisabled: noop }) },
      "ui/switch.js": { createSwitch: () => ({ root: createFakeElement("div"), input: createFakeElement("input") }), setSwitchState: noop },
      "ui/tooltip.js": { dismissPinnedRichTooltip: noop },
      "core/actions.js": { closeComposerMenus: noop, loadSidebar: asyncNoop, renderSidebar: noop, saveSharedSettings: asyncNoop, updateComposer: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: null }) },
      "core/state.js": { getConnected: () => true, session: { device: { id: "dev-1" } } },
      "features/api.js": { api: async () => ({}) },
      "features/appearance/apply.js": {
        applyAppearance: save => { if (save) applySaves++; },
        mountAutomaticThemeLightSetting: () => noop,
        setAppearanceThemeMode: noop,
        syncRemoteBackground: noop,
      },
      "features/appearance/theme.js": {
        appearance,
        appearanceButtonColor: p => p?.button ?? null,
        appearanceContrastMax: 100,
        appearanceContrastMin: 0,
        appearanceThemeColors,
        backgroundOpacityMax: 100,
        backgroundOpacityMin: 1,
        clearPendingThemeOverrides: noop,
        conversationWidthMax: 1200,
        conversationWidthMin: 560,
        currentFileReadingFontSize: () => appearance.fileReadingFontSize,
        defaultAppearance: () => structuredClone(appearance),
        deleteRemoteBackground: asyncNoop,
        fileReadingFontDefault: 12,
        fileReadingFontMax: 32,
        fileReadingFontMin: 6,
        fontSizeMax: 32,
        listAppearanceThemes: () => [{ id: "default", label: "默认" }],
        liveThreadCacheDefault: 8,
        liveThreadCacheMax: 20,
        liveThreadCacheMin: 1,
        projectThreadLimits: [5, 10, 20],
        readRemoteBackgroundFile: asyncNoop,
        recordAppearanceColorOverride: noop,
        remoteBackground,
        remoteBackgroundBusy: false,
        remoteBackgroundError: "",
        remoteBackgroundOperation: 0,
        selectAppearanceThemePreset: noop,
        setAppearance: noop,
        setRemoteBackground: noop,
        setRemoteBackgroundBusy: noop,
        setRemoteBackgroundError: noop,
        setRemoteBackgroundOperation: v => v,
        setSyncAppearanceThemeControls: cb => { syncThemeControlsCb = cb; },
        syncAppearanceThemeControls: () => syncThemeControlsCb?.(),
        validFontFamily: () => true,
        writeRemoteBackground: asyncNoop,
      },
      "features/conversation/live-store.js": { pruneLiveThreadStores: noop },
      "features/composer/composer-rules.js": {
        formatSendShortcutLabels: () => ({ enter: "Enter", modEnter: "Ctrl+Enter" }),
        isMacShortcutPlatform: () => false,
        normalizeSendShortcut: v => v || "enter",
        normalizeSessionSendMode: v => v || "queue",
      },
      "features/composer/options-state.js": { rememberInstancePermissionCatalog: noop },
      "features/session/capabilities.js": { privateInputScope: () => "dev-1" },
      "features/session/instance-catalog.js": { renderSessionInstances: noop },
      "features/session/instances.js": { availableSessionInstances: () => [], installedSessionInstances: () => [] },
      "features/settings/remote-settings.js": { mountRemoteSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/conversation-naming.js": { mountConversationNaming: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/mcp-settings.js": { mountMcpSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/skills-settings.js": { mountSkillsSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/instance-settings-cache.js": {
        settingsEnvironments: async () => [],
        settingsPageCache: () => ({ read: () => null, write: noop, clear: noop }),
      },
      "features/settings/instance-settings.js": {
        instanceSettingPages: [{ id: "types", label: "会话实例", description: "" }],
        mountInstanceSettingsPage: () => ({ show: noop, hide: noop, dispose: noop }),
        mountShortcuts: () => ({ show: noop, hide: noop, dispose: noop }),
        readRememberedSettingsInstance: () => "",
        settingsNavigation: [],
      },
      "features/shell-state.js": { sessionMenu: null },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map() },
      "features/settings/shared-state.js": {
        sharedSettingsState: { sendShortcut: "enter", sessionSendMode: "queue" },
        sharedSettingsWritable: () => true,
        subscribeSharedSettings: () => noop,
      },
    },
    globals: {
      document: documentMock,
      window: windowMock,
      matchMedia: windowMock.matchMedia,
      MutationObserver: class { observe() {} disconnect() {} },
    },
  });

  const dialogMod = await loader.importModule("features/appearance/dialog.js");
  const screen = createFakeElement("section", "settings-screen");
  const mounted = dialogMod.mountSettingsPage(screen, { onBack: noop, onBeforeBack: noop });
  activeCleanups.push(() => {
    mounted?.dispose?.();
    loader.dispose();
  });

  return {
    document: documentMock,
    appearance,
    remoteBackground,
    getInput: sel => ensureSelectorNode(sel),
    sync: () => syncThemeControlsCb?.(),
    getApplySaves: () => applySaves,
    resetApplySaves: () => { applySaves = 0; },
  };
}

test("设置 HEX 可独立编辑，非法草稿不保存，失焦或 Escape 恢复实际颜色", async () => {
  const h = await createSettingsDialogHarness();
  const input = h.getInput("#appearance-accent-hex");
  assert.equal(input.value, "#16A34A");
  h.resetApplySaves();

  h.document.activeElement = input;
  input.value = "#12";
  input.oninput();
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.equal(h.appearance.colors.dark.accent, "#16a34a");
  assert.equal(h.getApplySaves(), 0);

  h.sync();
  assert.equal(input.value, "#12", "同步其它设置不能覆盖正在编辑的颜色草稿");

  input.onblur();
  assert.equal(input.value, "#16A34A");

  input.value = "#ABCDEF";
  input.oninput();
  assert.equal(h.appearance.colors.dark.accent, "#abcdef");
  assert.equal(h.getApplySaves(), 1);

  input.value = "#bad";
  const event = { key: "Escape", preventDefault() { this.prevented = true; }, stopPropagation() {} };
  input.onkeydown(event);
  assert.equal(event.prevented, true);
  assert.equal(input.value, "#ABCDEF");
  assert.equal(h.getApplySaves(), 1);

  h.appearance.colors.dark.accent = "#2563eb";
  h.document.activeElement = null;
  h.sync();
  assert.equal(input.value, "#2563EB", "换主题或通过取色器选择后显示当前真实色值");
});


test("字号和背景透明度在确认后保存整数，非法或禁用输入恢复，重复失焦不重复保存", async () => {
  // 对应 dialog.js 现行契约：三个字号框统一上限 32px 且超限输入按最大值填入（clampToMax = true），
  // 低于最小值、空值、小数仍标非法并恢复当前设置；背景透明度（1~100%）超限仍视为非法并恢复。
  const cases = [
    ["#appearance-font", "fontSize", 10, 32, 14, "px"],
    ["#appearance-code-font-size", "codeFontSize", 8, 32, 14, "px"],
    ["#appearance-file-reading-font", "fileReadingFontSize", 6, 32, 12, "px"],
    ["#appearance-background-opacity", "backgroundOpacity", 1, 100, 35, "%"],
  ];

  for (const [selector, key, min, max, initial, unit] of cases) {
    const h = await createSettingsDialogHarness({ appearanceOverrides: { [key]: initial } });
    const input = h.getInput(selector);
    h.resetApplySaves();

    const invalidInputs = unit === "%"
      ? ["", "not-a-number", "12.5", String(min - 1), String(max + 1)]
      : ["", "not-a-number", "12.5", String(min - 1)];

    for (const invalid of invalidInputs) {
      input.value = invalid;
      input.oninput();
      assert.equal(input.getAttribute("aria-invalid"), "true", `${selector} 输入 ${invalid} 应标非法`);
      assert.equal(h.appearance[key], initial);
      input.onblur();
      assert.equal(input.value, String(initial));
      assert.equal(h.getApplySaves(), 0);
    }

    if (unit === "px") {
      // 字号输入超过最大值时按最大值（32px）钳位保存，不标非法。
      input.value = String(max + 1);
      input.oninput();
      assert.equal(input.getAttribute("aria-invalid"), "false");
      assert.equal(h.appearance[key], initial, "输入过程中不应用半成品数字");
      input.onchange();
      input.onblur();
      assert.equal(h.appearance[key], max);
      assert.equal(input.value, String(max));
      assert.equal(h.getApplySaves(), 1, "重复失焦不得重复保存");
    } else {
      input.value = String(max);
      input.oninput();
      assert.equal(h.appearance[key], initial, "输入过程中不应用半成品数字");
      input.onchange();
      input.onblur();
      assert.equal(h.appearance[key], max);
      assert.equal(h.getApplySaves(), 1, "重复失焦不得重复保存");
    }

    input.value = String(min);
    input.onkeydown({ key: "Enter", preventDefault: noop, stopPropagation: noop });
    assert.equal(h.appearance[key], min);
    assert.equal(h.getApplySaves(), 2);

    input.value = String(max);
    input.onkeydown({ key: "Escape", preventDefault: noop, stopPropagation: noop });
    assert.equal(input.value, String(min));
    assert.equal(h.appearance[key], min);
    assert.equal(h.getApplySaves(), 2);

    if (unit === "%") {
      h.document.activeElement = input;
      input.value = "70";
      input.oninput();
      h.sync();
      assert.equal(input.value, "70", "同步设置时保留正在编辑的透明度");
      input.disabled = true;
      input.onchange();
      h.sync();
      assert.equal(input.value, String(min), "背景不可用时不提交旧草稿");
      assert.equal(h.appearance[key], min);
      assert.equal(h.getApplySaves(), 2);
    }
  }
});


test("外观切换会重新写入全部表面变量，保存时不修改用户选定的颜色", async () => {
  const styles = new Map();
  const saved = [];
  const appearance = {
    theme: "dark",
    colors: {
      dark: { background: "#102030", foreground: "#f0e0d0", accent: "#339cff" },
      light: { background: "#f0e0d0", foreground: "#182838", accent: "#0078d4" },
    },
  };
  const initial = JSON.stringify(appearance.colors);

  await withHarnessMocks(
    {
      "platform.js": {
        getAndroidAppInfo: () => null,
        isAndroidContainer: () => false,
        subscribeAndroidAmbientLight: noop,
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => null, element: createFakeElement },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/composer/composer-menus.js": { refitComposerMenus: noop },
      "features/composer/prompt-editor.js": { invalidateEditorHeightCache: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/messages/media-state.js": { scheduleMermaidBlocks: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "core/pane-registry.js": { notifySidePanesThemeOrLayoutChanged: noop },
    },
    async loader => {
      const themeFilesMod = await loader.importModule("features/appearance/theme-files.js");
      themeFilesMod.registerAppearanceThemes([{
        schemaVersion: 1,
        id: "default",
        label: "默认",
        colors: {
          dark: { background: "#1e1e1e", foreground: "#cccccc", accent: "#339cff", contrast: 60 },
          light: { background: "#ffffff", foreground: "#1f1f1f", accent: "#0078d4", contrast: 45 },
        },
      }], { defaultTheme: "default", source: "builtin" });
      const themeMod = await loader.importModule("features/appearance/theme.js");
      const { applyAppearance } = await loader.importModule("features/appearance/apply.js");
      themeMod.appearance.theme = appearance.theme;
      themeMod.appearance.colors = appearance.colors;
      applyAppearance(true);
      assert.equal(styles.get("--control-bg"), "#24313e");
      themeMod.appearance.theme = "light";
      applyAppearance(true);
      assert.equal(styles.get("--control-bg"), "#f2e3d5");
      assert.equal(styles.get("--tooltip-bg"), "#182838");
      assert.equal(styles.get("--tooltip-text"), "#f0e0d0");
      assert.equal(JSON.stringify(themeMod.appearance.colors), initial);
      assert.equal(saved.length, 2);
      assert.deepEqual(saved[1].colors, themeMod.appearance.colors);
    },
    {
      globals: {
        matchMedia: () => ({ matches: false }),
        document: {
          documentElement: {
            dataset: {},
            style: { setProperty: (name, value) => styles.set(name, value) },
            classList: { add: noop, remove: noop },
          },
        },
        localStorage: { getItem: () => null, setItem: (_key, value) => saved.push(JSON.parse(value)), removeItem: noop },
        setTimeout: () => 1,
        clearTimeout: noop,
      },
    }
  );
});


test("编辑区主题提示接管并恢复 title，保留无障碍说明，触屏不弹出，隐藏目标后清理", async () => {
  const listeners = new Map(), winListeners = new Map(), vvListeners = new Map(), timers = new Map(), nodes = [], observers = [];
  let timerId = 0;
  function element(_tag, className = "", textContent = "") {
    const attrs = new Map();
    const el = {
      id: "", className, textContent, style: {}, dataset: {}, isConnected: true, inScope: true, hidden: false,
      classList: { contains: name => String(el.className || "").split(/\s+/).includes(name) },
      setAttribute: (name, value) => attrs.set(name, value),
      getAttribute: name => attrs.get(name) ?? null,
      hasAttribute: name => attrs.has(name),
      removeAttribute: name => attrs.delete(name),
      querySelector() { return null; },
      contains(other) { return other === this; },
      closest(selector) {
        return selector === "[title]" ? (attrs.has("title") ? this : null)
          : selector === "[hidden],[inert]" ? (this.hidden ? this : null)
            : selector === ".context-compaction" ? (this.isCompaction ? this : null)
              : selector === ".transcript-event" ? (this.isCompaction || this.isTranscriptEvent ? this : null)
                : selector === "#messages,.messages" ? null
                  : selector.includes("#session-metrics") || selector.includes(".composer-metrics")
                    ? (this.id === "session-metrics" || this.className.includes("composer-metrics") ? this : null)
                    : this.inScope ? this : null;
      },
      getBoundingClientRect: () => ({ left: 100, top: 200, bottom: 228, width: 120, height: 28 }),
      showPopover() {},
      remove() { const index = nodes.indexOf(this); if (index >= 0) nodes.splice(index, 1); },
    };
    return el;
  }
  const documentMock = {
    documentElement: { dataset: { inputModality: "pointer" } },
    body: { append: node => nodes.push(node) },
    addEventListener: (name, handler, capture) => listeners.set(capture ? `${name}:capture` : name, handler),
  };
  const visualViewport = {
    offsetLeft: 0, offsetTop: 0, width: 800, height: 600,
    addEventListener: (name, handler) => vvListeners.set(name, handler),
  };

  await withHarnessMocks(
    {
      "ui/dom.js": { element },
    },
    async loader => {
      const { installComposerTooltips } = await loader.importModule("ui/tooltip.js");
      const tooltip = installComposerTooltips();
      const trigger = element("button");
      trigger.setAttribute("title", "选择模型");
      trigger.setAttribute("aria-describedby", "existing-help");
      listeners.get("pointerover")({ target: trigger, pointerType: "touch" });
      assert.equal(timers.size, 0);
      listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
      assert.equal(nodes.length, 0, "鼠标悬停不得在 300ms 前立即弹出气泡");
      assert.equal(timers.size, 1);
      assert.equal([...timers.values()][0].delay, 300, "输入区 hover 气泡必须至少延迟 300ms 后显示");
      assert.equal(trigger.hasAttribute("title"), false, "等待期间也不出现浏览器原生提示");
      listeners.get("pointerout")({ target: trigger, relatedTarget: null });
      assert.equal(timers.size, 0, "300ms 等待期间移出鼠标必须取消挂起计时");
      assert.equal(nodes.length, 0);
      assert.equal(trigger.getAttribute("title"), "选择模型");
      listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
      assert.equal([...timers.values()][0].delay, 300);
      const flush = () => { const entries = [...timers.values()]; timers.clear(); for (const entry of entries) entry.fn(); };
      flush();
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].textContent, "选择模型");
      assert.equal(trigger.getAttribute("aria-describedby"), "existing-help composer-hover-tooltip");
      listeners.get("pointerout")({ target: trigger, relatedTarget: null });
      assert.equal(nodes.length, 0);
      assert.equal(trigger.getAttribute("title"), "选择模型");
      assert.equal(trigger.getAttribute("aria-describedby"), "existing-help");
      documentMock.documentElement.dataset.inputModality = "keyboard";
      listeners.get("focusin")({ target: trigger });
      assert.equal(timers.size, 0, "键盘聚焦按规范及时显示，不等待鼠标 300ms 悬停延迟");
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].style.left, "100px", "键盘聚焦仍以控件为锚点");
      trigger.hidden = true; observers.at(-1).callback();
      assert.equal(nodes.length, 0);
      assert.equal(trigger.getAttribute("title"), "选择模型");
      trigger.hidden = false;
      trigger.setAttribute("title", "正在读取 Fast 能力");
      listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
      tooltip.update(trigger, "本会话 Fast 已关闭，点击开启");
      flush();
      assert.equal(nodes[0].textContent, "本会话 Fast 已关闭，点击开启", "300ms 等待期间也采用最新状态");
      tooltip.update(trigger, "本会话 Fast 已开启，点击关闭");
      assert.equal(nodes[0].textContent, "本会话 Fast 已开启，点击关闭", "保持悬停时及时接替旧提示");
      listeners.get("pointerout")({ target: trigger, relatedTarget: null });
      assert.equal(trigger.getAttribute("title"), "本会话 Fast 已开启，点击关闭");

      const metrics = element("span", "composer-metrics");
      metrics.id = "session-metrics";
      metrics.setAttribute("title", "首 Token 时间 1.24 秒 · 缓存命中率 96.8%");
      metrics.querySelector = selector => selector === ".composer-metric-group"
        ? { getBoundingClientRect: () => ({ left: 114 }) } : null;
      tooltip.update(metrics, "首 Token 时间 1.24 秒 · 缓存命中率 96.8%");
      assert.equal(metrics.hasAttribute("title"), false, "Token 统计由弹层托管后立即移除 DOM 原生 title，避免悬停触发浏览器原生提示");
      listeners.get("pointerover")({ target: metrics, pointerType: "mouse" });
      assert.equal(timers.size, 0, "鼠标悬停 Token 统计不启动 hover 计时");
      flush();
      assert.equal(nodes.length, 0, "鼠标悬停 Token 统计不弹出弹窗");
      documentMock.documentElement.dataset.inputModality = "keyboard";
      listeners.get("focusin")({ target: metrics });
      assert.equal(nodes.length, 0, "键盘 Tab 聚焦 Token 统计不自动弹出弹窗，须显式点击或按键");
      const enterKey = { target: metrics, key: "Enter", preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      listeners.get("keydown:capture")(enterKey);
      assert.equal(nodes.length, 1, "键盘 Enter 显式打开 Token 统计弹窗");
      assert.equal(enterKey.prevented, true);
      assert.equal(metrics.getAttribute("aria-expanded"), "true");
      listeners.get("keydown:capture")({ ...enterKey, key: " " });
      assert.equal(nodes.length, 0, "键盘 Space 可收起已打开的 Token 统计弹窗");
      assert.equal(metrics.getAttribute("aria-expanded"), "false");
      assert.equal(metrics.hasAttribute("title"), false, "关闭 Token 统计弹窗后不回写 DOM 原生 title");
      documentMock.documentElement.dataset.inputModality = "pointer";
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 1, "点击 Token 统计立即显示弹窗");
      assert.equal(nodes[0].className, "composer-tooltip composer-metrics-tooltip");
      assert.equal(nodes[0].style.left, "114px", "卡片左侧边框与统计文字对齐，包含控件内边距");
      assert.equal(nodes[0].style.maxWidth, "678px", "最大宽度从统计文字左侧算到视口右侧 8px");
      assert.equal(metrics.getAttribute("aria-expanded"), "true");
      listeners.get("pointerout")({ target: metrics, relatedTarget: null });
      assert.equal(nodes.length, 1, "点击展开的 Token 统计弹窗移开鼠标不自动关闭");
      listeners.get("focusout")({ target: metrics, relatedTarget: null });
      assert.equal(nodes.length, 1, "点击弹窗内选中文字导致入口失焦时不关闭弹窗");
      const messagesScroller = element("div", "messages");
      const toolBodyScroller = element("div", "tool-body");
      const sidebarScroller = element("div", "sidebar-content");
      listeners.get("scroll:capture")({ target: messagesScroller });
      assert.equal(nodes.length, 1, "会话生成导致消息区自动滚动时不得自动关闭 Token 统计弹窗");
      listeners.get("scroll:capture")({ target: toolBodyScroller });
      assert.equal(nodes.length, 1, "工具输出区滚动时不得自动关闭 Token 统计弹窗");
      listeners.get("scroll:capture")({ target: sidebarScroller });
      assert.equal(nodes.length, 1, "侧栏等页面其他滚动区域滚动时不得自动关闭 Token 统计弹窗");
      winListeners.get("blur")();
      assert.equal(nodes.length, 1, "切到其他窗口触发 window blur 时不得自动关闭 Token 统计弹窗");
      const metricsCardBeforeResize = nodes[0];
      const savedMetricsRect = metrics.getBoundingClientRect;
      metrics.getBoundingClientRect = () => ({ left: 100, top: 260, bottom: 288, width: 120, height: 28 });
      winListeners.get("resize")();
      assert.deepEqual(nodes, [metricsCardBeforeResize], "窗口缩放时保留同一 Token 统计弹窗");
      assert.equal(nodes[0].style.top, "226px", "窗口缩放时跟随底部入口原位重定位");
      metrics.getBoundingClientRect = () => ({ left: 100, top: 280, bottom: 308, width: 120, height: 28 });
      vvListeners.get("resize")();
      assert.equal(nodes[0].style.top, "246px", "visualViewport 缩放时保留并重定位 Token 统计弹窗");
      metrics.getBoundingClientRect = () => ({ left: 100, top: 290, bottom: 318, width: 120, height: 28 });
      vvListeners.get("scroll")();
      assert.equal(nodes[0].style.top, "256px", "visualViewport 滚动时保留并重定位 Token 统计弹窗");
      metrics.getBoundingClientRect = () => ({ left: 100, top: 300, bottom: 328, width: 120, height: 28 });
      listeners.get("scroll:capture")({ target: documentMock });
      assert.equal(nodes[0].style.top, "266px", "文档级滚动时保留并重定位 Token 统计弹窗");
      metrics.getBoundingClientRect = () => ({ left: 100, top: 310, bottom: 338, width: 120, height: 28 });
      assert.equal(tooltip.reposition(metrics), true, "面板缩放触发 reposition 时应原位重定位 Token 统计弹窗");
      assert.equal(nodes[0].style.top, "276px");
      metrics.getBoundingClientRect = () => ({ left: 100, top: 700, bottom: 728, width: 120, height: 28 });
      winListeners.get("resize")();
      assert.equal(nodes.length, 0, "仅当底部入口自身移出可见区域时才收起 Token 统计弹窗");
      metrics.getBoundingClientRect = savedMetricsRect;
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 1);
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 0, "再次点击收起弹窗");
      assert.equal(metrics.getAttribute("aria-expanded"), "false");

      let sideHidden = false;
      const origClosest = metrics.closest.bind(metrics);
      metrics.closest = selector => {
        if (selector === "[hidden],[inert]") return sideHidden ? {} : null;
        if (selector.includes(".conversation-pane--side")) return {};
        return origClosest(selector);
      };
      listeners.get("pointerover")({ target: metrics, pointerType: "mouse", clientX: 114, clientY: 203 });
      listeners.get("pointermove")({ target: metrics, pointerType: "mouse", clientX: 204, clientY: 226 });
      assert.equal(timers.size, 0, "侧边会话鼠标悬停 Token 统计同样不触发 hover 弹窗");
      flush();
      assert.equal(nodes.length, 0);
      listeners.get("pointerdown:capture")({ target: metrics });
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 1, "侧边 Token 统计点击后立即展开");
      assert.equal(nodes[0].style.left, "114px", "侧边统计沿文字左边缘向右展开，不跟随鼠标点");
      assert.equal(nodes[0].style.top, "166px", "侧边统计使用底部入口上边缘和 6px 间距");
      listeners.get("pointerdown:capture")({ target: metrics });
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 0, "侧边 Token 提示点击后可再次收起");
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 1);
      sideHidden = true; observers.at(-1).callback();
      assert.equal(nodes.length, 0, "隐藏同文档侧边标签时收起原气泡");
      sideHidden = false;
      Object.assign(visualViewport, { offsetLeft: 50, offsetTop: 30, width: 320, height: 260 });
      listeners.get("click")({ target: metrics });
      assert.equal(nodes[0].style.left, "114px", "窄视口仍左对齐，不按卡片宽度向左挪动");
      assert.equal(nodes[0].style.maxWidth, "248px", "右边界使用 visualViewport 偏移及 8px 留白");
      assert.equal(nodes[0].style.maxHeight, "244px");
      listeners.get("click")({ target: metrics });
      const originalMetricsRect = metrics.getBoundingClientRect;
      metrics.getBoundingClientRect = () => ({ left: 100, top: 40, bottom: 68, width: 120, height: 28 });
      listeners.get("click")({ target: metrics });
      assert.equal(nodes[0].style.top, "74px", "上方不足时继续在入口下方留 6px");
      listeners.get("click")({ target: metrics });
      metrics.querySelector = () => null;
      metrics.getBoundingClientRect = () => ({ left: 20, top: 200, bottom: 228, width: 120, height: 28 });
      listeners.get("click")({ target: metrics });
      assert.equal(nodes[0].style.left, "58px", "文字结构缺失时回退入口，并保留可视区域左边 8px");
      tooltip.clearContent(metrics);
      assert.equal(nodes.length, 0, "clearContent 清理 Token 统计缓存并收起弹窗");
      listeners.get("click")({ target: metrics });
      assert.equal(nodes.length, 0, "清理后点击不弹出空弹窗");
      metrics.getBoundingClientRect = originalMetricsRect;
      Object.assign(visualViewport, { offsetLeft: 0, offsetTop: 0, width: 800, height: 600 });
      listeners.get("pointerover")({ target: trigger, pointerType: "mouse", clientX: 114, clientY: 203 });
      listeners.get("pointermove")({ target: trigger, pointerType: "mouse", clientX: 204, clientY: 226 });
      flush();
      assert.equal(nodes[0].style.left, "144px", "非统计类侧边 hover 保留按鼠标点居中");
      assert.equal(nodes[0].style.top, "192px", "非统计类侧边 hover 保留鼠标上方 6px");
      winListeners.get("blur")();
      assert.equal(nodes.length, 0, "普通悬停气泡在窗口失焦时仍自动关闭");

      const compaction = element("button");
      const details = "压缩模型：actual-model\n压缩前：1,000 Token";
      compaction.isCompaction = true;
      compaction.setAttribute("title", details);
      compaction.setAttribute("aria-expanded", "false");
      listeners.get("pointerover")({ target: compaction, pointerType: "mouse" });
      flush();
      assert.equal(nodes[0].className, "composer-tooltip compaction-tooltip");
      assert.equal(nodes[0].textContent, details);
      const hover = nodes[0];
      const press = target => listeners.get("pointerdown:capture")({ target });
      const leave = target => listeners.get("pointerout")({ target, relatedTarget: null });
      press(compaction); tooltip.toggleCompaction(compaction);
      leave(compaction);
      assert.deepEqual(nodes, [hover], "点击悬停中的图标固定同一提示，移出后保留");
      assert.equal(compaction.getAttribute("aria-expanded"), "true");
      listeners.get("focusout")({ target: compaction, relatedTarget: null });
      assert.deepEqual(nodes, [hover], "布局调整造成的无目标失焦不能关闭固定压缩详情");
      tooltip.update(compaction, `${details}\n压缩后：100 Token`);
      assert.equal(hover.textContent, `${details}\n压缩后：100 Token`);
      const fixedTop = hover.style.top;
      const originalCompactionRect = compaction.getBoundingClientRect;
      compaction.getBoundingClientRect = () => ({ left: 100, top: 240, bottom: 268, width: 120, height: 28 });
      listeners.get("scroll:capture")({ target: documentMock });
      assert.deepEqual(nodes, [hover], "自动跟随滚动时复用气泡");
      assert.notEqual(hover.style.top, fixedTop, "固定气泡跟随仍可见的原事件重新定位");
      observers.at(-1).callback();
      assert.deepEqual(nodes, [hover], "正文内容刷新不关闭仍可见的固定气泡");
      compaction.getBoundingClientRect = originalCompactionRect;
      tooltip.update(compaction, details);
      listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
      flush();
      assert.deepEqual(nodes, [hover], "展开详情后经过其他提示不抢占");
      press(compaction); tooltip.toggleCompaction(compaction);
      assert.equal(nodes.length, 0);
      assert.equal(compaction.getAttribute("aria-expanded"), "false");
      assert.equal(compaction.getAttribute("title"), details);

      listeners.get("pointerover")({ target: compaction, pointerType: "touch" });
      assert.equal(timers.size, 0);
      press(compaction); tooltip.toggleCompaction(compaction);
      assert.equal(nodes[0].textContent, details, "触屏点击不等待 300ms");
      press(trigger);
      assert.equal(nodes.length, 0);

      listeners.get("pointerover")({ target: compaction, pointerType: "mouse" });
      assert.equal(timers.size, 1);
      press(compaction); tooltip.toggleCompaction(compaction);
      assert.equal(timers.size, 0, "点击取消尚未执行的悬停计时");
      const escape = { key: "Escape", preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      listeners.get("keydown:capture")(escape);
      assert.equal(escape.prevented, true);
      assert.equal(escape.stopped, true);
      assert.equal(nodes.length, 0);
      tooltip.toggleCompaction(compaction);
      compaction.getBoundingClientRect = () => ({ left: 100, top: 700, bottom: 728, width: 120, height: 28 });
      listeners.get("scroll:capture")({ target: documentMock });
      assert.equal(nodes.length, 0, "原压缩事件滚出可见区域后关闭，而非把旧详情钳回屏幕");
      compaction.getBoundingClientRect = originalCompactionRect;
      tooltip.toggleCompaction(compaction);
      compaction.isConnected = false; observers.at(-1).callback();
      assert.equal(nodes.length, 0);
      assert.equal(compaction.getAttribute("aria-expanded"), "false");
    },
    {
      globals: {
        document: documentMock,
        window: {
          innerWidth: 800,
          innerHeight: 600,
          visualViewport,
          addEventListener: (name, handler) => winListeners.set(name, handler),
        },
        setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
        clearTimeout: id => timers.delete(id),
        MutationObserver: class {
          constructor(callback) { this.callback = callback; observers.push(this); }
          observe() {}
          disconnect() {}
        },
      },
    }
  );
});


// 原生 ESM 夹具：真实加载 features/composer/metrics.js 与 features/composer/composer.js，仅 Mock 边界状态与网络，彻底替代 VM。
async function composerMetricsHarness({ animate = false, reducedMotion = false } = {}) {
  const requests = [], timers = new Map(), properties = new Map(), remembered = [], animations = [];
  let now = 100000, timerSeq = 0;

  const element = (tag, className = "", text = "") => {
    let ownText = String(text ?? "");
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const item = {
      tag,
      tagName: String(tag).toUpperCase(),
      className,
      dataset: {},
      children: [],
      attributes: {},
      parentNode: null,
      hidden: false,
      style: { setProperty: (name, value) => properties.set(name, value) },
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) {
          if (child == null) continue;
          const next = typeof child === "string" ? { tag: "#text", textContent: child, children: [] } : child;
          next.parentNode = this;
          this.children.push(next);
        }
      },
      replaceChildren(...children) {
        this.children = [];
        ownText = "";
        this.append(...children);
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      },
      get textContent() {
        return ownText + this.children.map(child => child.textContent).join("");
      },
      set textContent(value) { ownText = String(value ?? ""); this.children = []; },
    };
    if (animate) {
      item.animate = (frames, options) => {
        let done, fail;
        const finished = new Promise((resolve, reject) => { done = resolve; fail = reject; });
        const animation = {
          target: item,
          frames,
          options,
          finished,
          cancelled: false,
          finish() { done(); },
          cancel() { this.cancelled = true; fail(new Error("动画取消")); },
        };
        animations.push(animation);
        return animation;
      };
    }
    return item;
  };

  const node = Object.assign(element("span", "composer-metrics"), {
    id: "session-metrics",
    hidden: true,
    isConnected: true,
    clientWidth: 260,
    scrollWidth: 160,
    closest: () => null,
  });
  const quota = { hidden: false, getBoundingClientRect: () => ({ width: 118 }) };
  let lastTooltip = "";
  let cachedDisplay = null;

  const state = {
    selectedId: "thread-a",
    creating: false,
    selectionVersion: 1,
    messageVersion: 1,
    tokenUsageVersion: 0,
    thread: { id: "thread-a", viewKind: "main" },
    turns: new Map([["turn-current", { id: "turn-current", status: "completed" }]]),
    backend: "codex",
    instance: "codex:local",
    active: true,
    connected: true,
    pageLeaving: false,
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { sessionMetrics: true } },
    document: { hidden: false },
    composerTooltips: {
      update: (_target, title) => { lastTooltip = title || ""; },
      clearContent: () => { lastTooltip = ""; },
      reposition: noop,
    },
  };
  const composerTooltipsProxy = {
    update: (...args) => state.composerTooltips?.update?.(...args),
    clearContent: (...args) => state.composerTooltips?.clearContent?.(...args),
    reposition: (...args) => state.composerTooltips?.reposition?.(...args),
    isOpen: (...args) => state.composerTooltips?.isOpen?.(...args) ?? false,
  };

  const FakeDate = class extends RealDate {
    static now() { return now; }
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: selector => (selector === "#session-metrics" ? node : selector === "#claude-usage-button" ? quota : null),
        element,
      },
      "ui/tooltip.js": {
        HOVER_POPUP_DELAY_MS: 300,
        composerTooltips: composerTooltipsProxy,
        sideTooltipPoint: () => ({ left: 0, top: 0 }),
      },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup: noop,
        closeAppMenus: noop,
        closePopup: noop,
        contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
        fitPopup: noop,
        hasPendingPopup: () => false,
        isKeyboardContextMenuEvent: () => false,
        openDeferredPopup: noop,
        openPopup: noop,
        pendingPopup: null,
        registerAppMenuCloser: noop,
        registerSelectCommitter: noop,
        renderPopup: noop,
        resolveContextMenuPopupOptions: () => ({}),
        setActivePopup: noop,
        togglePopup: noop,
      },
      "ui/scroll-follow.js": { nestedVerticalScrollCanConsume: () => false },
      "core/actions.js": { closeComposerMenus: noop },
      "core/action-guards.js": {
        canScheduleMessage: () => false,
        canSendMessage: () => false,
        canStartGoal: () => false,
        evaluateComposerGuards: () => ({}),
      },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: ref => (ref === "metricsNode" ? node : ref === "claudeUsageBtn" ? quota : null),
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          selectionVersion: state.selectionVersion,
          messageVersion: state.messageVersion,
          tokenUsageVersion: state.tokenUsageVersion,
          thread: state.thread,
          turns: state.turns,
        }),
      },
      "features/api.js": {
        api: (path, payload, _rid, signal, options) => {
          const d = deferred();
          const req = { ...d, path, payload, signal, options };
          requests.push(req);
          return d.promise;
        },
      },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null, receiptInView: () => false },
      "features/conversation/task-plan-scroll.js": { taskPlanScrollHandled: () => false },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/capabilities.js": {
        activeBackend: () => state.backend,
        antigravityThreadId: () => false,
        claudeThreadId: () => false,
        conversationBackend: () => state.backend,
        isActiveThread: () => state.active,
        privateInputScope: s => JSON.stringify(s?.device || null),
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => state.instance,
        conversationInstanceId: () => state.instance,
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => cachedDisplay || state.thread,
      },
      "features/session/thread-display.js": {
        rememberThreadDisplay: (value, options) => {
          remembered.push({ value, options });
          if (value?.id === state.selectedId) {
            cachedDisplay = { ...(cachedDisplay || state.thread), ...value };
          }
        },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/composer-rules.js": { isThreadOwnedElsewhere: () => false },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop, resizeComposerInput: noop },
      "features/composer/send-state.js": {
        claudeGiveUpDelayMs: 60000,
        clearPendingFeedbackTimer: noop,
        pendingFeedbackReady: () => false,
        setPendingFeedbackTimer: noop,
      },
    },
    globals: {
      Date: FakeDate,
      document: state.document,
      window: { matchMedia: () => ({ matches: reducedMotion }) },
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout: (callback, delay) => {
        const id = ++timerSeq;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  });

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(state.connected);
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  const metricsMod = await loader.importModule("features/composer/metrics.js");
  const composerMod = await loader.importModule("features/composer/composer.js");

  activeCleanups.push(() => {
    try { metricsMod.resetComposerMetrics(); } catch {}
    loader.dispose();
  });

  const value = (overrides = {}) => {
    const metrics = {
      source: "codex-rollout",
      turnId: "turn-current",
      inputTokens: 999_952,
      outputTokens: 48,
      cachedInputTokens: 968_000,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      steps: 20,
      durationMs: 18_620,
      tokensPerSecond: 48,
      firstTokenMs: 1_240,
      cacheHitRate: 0.968,
      ...overrides,
    };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };

  const context = {
    Date: FakeDate,
    get document() { return state.document; },
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get creating() { return state.creating; },
    set creating(v) { state.creating = v; },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get messageVersion() { return state.messageVersion; },
    set messageVersion(v) { state.messageVersion = v; },
    get tokenUsageVersion() { return state.tokenUsageVersion; },
    set tokenUsageVersion(v) { state.tokenUsageVersion = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; cachedDisplay = null; },
    get turns() { return state.turns; },
    set turns(v) { state.turns = v; },
    get backend() { return state.backend; },
    set backend(v) { state.backend = v; },
    get instance() { return state.instance; },
    set instance(v) { state.instance = v; },
    get active() { return state.active; },
    set active(v) { state.active = v; },
    get connected() { return state.connected; },
    set connected(v) { state.connected = v; coreStateMod.setConnected(v); },
    get pageLeaving() { return state.pageLeaving; },
    set pageLeaving(v) { state.pageLeaving = v; coreStateMod.setPageLeaving(v); },
    get session() { return state.session; },
    set session(v) { state.session = v; coreStateMod.setSession(v); },
    get composerTooltips() { return state.composerTooltips; },
    set composerTooltips(v) { state.composerTooltips = v; },
    get composerMetricsState() { return metricsMod.composerMetricsState; },
    set composerMetricsState(v) { metricsMod.setComposerMetricsState(v); },
    composerMetricsCompact: metricsMod.composerMetricsCompact,
    normalizeComposerMetrics: metricsMod.normalizeComposerMetrics,
    composerRequestDuration: metricsMod.composerRequestDuration,
    composerRequestDurationDetail: metricsMod.composerRequestDurationDetail,
    composerMetricsCacheCountdown: metricsMod.composerMetricsCacheCountdown,
    composerMetricNumber: metricsMod.composerMetricNumber,
    fitComposerMetrics: metricsMod.fitComposerMetrics,
    resetComposerMetrics: metricsMod.resetComposerMetrics,
    renderComposerMetrics: metricsMod.renderComposerMetrics,
    syncComposerMetrics: composerMod.syncComposerMetrics,
  };

  return {
    context,
    node,
    quota,
    requests,
    timers,
    properties,
    remembered,
    animations,
    value,
    text: () => node.children.map(c => c.textContent).join("  "),
    tooltip: () => lastTooltip,
    advance: ms => { now += ms; },
    complete(index = 0, overrides = {}) {
      const req = requests[index];
      const metrics = value(overrides);
      req.resolve({ ok: true, threadId: req.payload.threadId, backend: req.payload.backend, metrics });
    },
    flush: () => flushMicrotasks(4),
  };
}

test("会话底栏统计按步数在前展示，百万与千单位一致，未知和非法字段不伪装为零", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  assert.equal(c.composerMetricsCompact(1000000000), "1B");
  assert.equal(c.composerMetricsCompact(1000000), "1M");
  assert.equal(c.composerMetricsCompact(12400), "12.4k");
  assert.equal(c.composerMetricsCompact(null), "—");
  c.syncComposerMetrics();
  assert.equal(h.node.hidden, true, "尚无实测数据时不显示统计底栏");
  assert.equal(h.text(), "");
  h.complete(); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(h.node.hidden, false);
  for (const invalid of [-1, NaN, Infinity, "20", true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(c.normalizeComposerMetrics(h.value({ steps: invalid })).steps, null);
  }
  assert.equal(c.normalizeComposerMetrics(h.value({ steps: 0 })).steps, 0);
  assert.equal(c.normalizeComposerMetrics(h.value({ cacheHitRate: 0 })).cacheHitRate, 0);
  assert.equal(c.normalizeComposerMetrics(h.value({ source: "codex-side" })).source, "codex-side");
  for (const invalid of [-0.1, 1.1, NaN, Infinity, "0.5", true]) {
    assert.equal(c.normalizeComposerMetrics(h.value({ cacheHitRate: invalid })).cacheHitRate, null);
  }
  assert.equal(c.normalizeComposerMetrics(h.value({ source: "estimated" })), null);
});

test("累计金额暂时算不出时沿用上次金额，回退或本次已有金额时不沿用", async () => {
  // 用户要求（2026-12-09）：累计金额不因当前数据暂未落地而置空，沿用同会话上一次已算出的金额直到后端重新算出。
  const h = await composerMetricsHarness(), c = h.context;
  const fee = (sessionTotalCostUsd, totalTokens = 5_000_000) => h.value({
    totalTokens,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd },
  });
  const previous = c.normalizeComposerMetrics(fee(9.89));
  assert.equal(previous.billing.sessionTotalCostUsd, 9.89);
  assert.equal(c.normalizeComposerMetrics(fee(null, 5_500_000), previous).billing.sessionTotalCostUsd, 9.89, "后端暂时算不出时沿用上次金额");
  assert.equal(c.normalizeComposerMetrics(fee(12.5, 5_500_000), previous).billing.sessionTotalCostUsd, 12.5, "后端重新算出后以新值为准");
  assert.equal(c.normalizeComposerMetrics(fee(null, 4_000_000), previous).billing.sessionTotalCostUsd, null, "累计 Token 下降说明发生回退，不沿用旧金额");
  assert.equal(c.normalizeComposerMetrics(fee(null)).billing.sessionTotalCostUsd, null, "没有上一次金额时仍显示 —");
  assert.equal(
    c.normalizeComposerMetrics(h.value({
      totalTokens: 5_500_000,
      totalIncomplete: true,
      billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: null },
    }), previous).billing.sessionTotalCostUsd,
    null,
    "整会话总量不完整时不沿用"
  );
});

test("后端瞬态读库失败标记 requestTimingUnavailable 时保留同轮速度与平均速度，新轮/回退/确认空计时不沿用", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const base = c.normalizeComposerMetrics(h.value({
    source: "antigravity-acp",
    turnId: "agy-t1",
    steps: 4,
    turnTokens: 200_000,
    totalTokens: 5_000_000,
    timedRequests: 4,
    timedOutputTokens: 1_200,
    requestDurationMs: 20_000,
    avgFirstTokenMs: 1_500,
    avgTokensPerSecond: 87.4,
    avgSpeedTurns: 12,
  }));
  assert.equal(base.tokensPerSecond, 60);
  assert.equal(base.avgTokensPerSecond, 87.4);

  const unavailableRaw = h.value({
    source: "antigravity-acp",
    turnId: "agy-t1",
    steps: 4,
    turnTokens: 200_000,
    totalTokens: 5_000_000,
    timedRequests: null,
    timedOutputTokens: null,
    requestDurationMs: null,
    tokensPerSecond: null,
    avgFirstTokenMs: null,
    avgTokensPerSecond: null,
    avgSpeedTurns: null,
    requestTimingUnavailable: true,
  });
  const kept = c.normalizeComposerMetrics(unavailableRaw, base);
  assert.equal(kept.tokensPerSecond, 60, "同轮瞬态不可用保留上次确认速度");
  assert.equal(kept.requestDurationMs, 20_000);
  assert.equal(kept.avgFirstTokenMs, 1_500);
  assert.equal(kept.avgTokensPerSecond, 87.4, "同轮完整快照保留平均速度");
  assert.equal(kept.avgSpeedTurns, 12);
  assert.equal("requestTimingUnavailable" in kept, false, "瞬态标记不写入持久化快照");

  const nextTurn = c.normalizeComposerMetrics({ ...unavailableRaw, turnId: "agy-t2", totalTokens: 5_200_000 }, base);
  assert.equal(nextTurn.tokensPerSecond, null, "新轮次绝不借用上一轮速度");
  assert.equal(nextTurn.avgTokensPerSecond, null, "跨轮瞬态不可用不借用上一轮快照");

  const rewound = c.normalizeComposerMetrics({ ...unavailableRaw, steps: 3 }, base);
  assert.equal(rewound.tokensPerSecond, null, "步数下降说明发生回退，不沿用旧速度");
  assert.equal(rewound.avgTokensPerSecond, null);

  const incomplete = c.normalizeComposerMetrics({ ...unavailableRaw, totalIncomplete: true, totalTokens: null }, base);
  assert.equal(incomplete.tokensPerSecond, 60, "本轮步数未退仍可保留当前轮速度");
  assert.equal(incomplete.avgTokensPerSecond, null, "整会话不完整时不沿用平均速度");

  const confirmedEmpty = c.normalizeComposerMetrics({ ...unavailableRaw, requestTimingUnavailable: false }, base);
  assert.equal(confirmedEmpty.tokensPerSecond, null, "无瞬态标记说明已确认空计时，必须清空速度");
  assert.equal(confirmedEmpty.avgTokensPerSecond, null);
});


test("Token hover 按当前轮次单行展示实测字段，未返回字段整项隐藏", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%");
  assert.equal(h.node.title, undefined, "不得向 DOM 写入原生 title 触发浏览器 hover 提示");
  assert.doesNotMatch(h.tooltip(), /输入：|输出：|模型调用|会话累计/);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { firstTokenMs: 1, durationMs: null, cacheHitRate: null }); await h.flush();
  assert.equal(h.tooltip(), "平均首字 1ms");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { firstTokenMs: null, durationMs: null, cacheHitRate: null }); await h.flush();
  assert.equal(h.tooltip(), "");
});


test("Token hover 只展示本轮工具实测区间并集和去重后的上下文压缩耗时", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const turn = c.turns.get("turn-current");
  const tool = (id, fields) => ({ id, type: "commandExecution", status: "completed", ...fields });
  const compact = (id, fields) => ({ id, type: "contextCompaction", status: "completed", ...fields });
  Object.assign(turn, {
    turnStartedAtMs: 1000,
    turnCompletedAtMs: 30000,
    itemsComplete: true,
    items: [
      tool("parallel-a", { startedAtMs: 2000, completedAtMs: 6000 }),
      tool("parallel-b", { startedAtMs: 4000, completedAtMs: 8000 }),
      tool("event-pair", { startedAtMs: 9500, hoverObservedStartedAtMs: 10000, hoverObservedCompletedAtMs: 12000 }),
      tool("different-clocks", { startedAtMs: 14000, hoverObservedCompletedAtMs: 16000 }),
      tool("outside-turn", { startedAtMs: 200, completedAtMs: 1500 }),
      tool("unsettled", { startedAtMs: 18000, completedAtMs: 22000, status: "inProgress" }),
      tool("question", { type: "dynamicToolCall", tool: "request_user_input", startedAtMs: 18000, completedAtMs: 22000 }),
      compact("compact-a", { nativeId: "native-a", durationMs: 1500, completedAtMs: 13500 }),
      compact("duplicate-a", { nativeId: "native-a", startedAtMs: 11000, completedAtMs: 13500 }),
      compact("compact-b", { hoverObservedStartedAtMs: 14000, hoverObservedCompletedAtMs: 15500 }),
      compact("finish-only", { hoverObservedCompletedAtMs: 16000 }),
      compact("noop", { outcome: "noop", durationMs: 5800 }),
      compact("manual", { source: "manual", durationMs: 1000 }),
    ],
  });
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.match(h.tooltip(), /工具耗时 8s（按事件计时） · 上下文压缩耗时 3s（按事件计时）$/u);
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新增数据不进入底栏");
  assert.equal(h.requests.length, 1, "新增数据不发起额外读取");
  turn.itemsComplete = false; c.messageVersion++; c.renderComposerMetrics();
  assert.doesNotMatch(h.tooltip(), /工具耗时|压缩耗时/u);
  turn.itemsComplete = true; turn.items = [tool("zero", { startedAtMs: 2000, completedAtMs: 2000 })];
  c.messageVersion++; c.renderComposerMetrics();
  assert.match(h.tooltip(), /工具耗时 0ms$/u, "同一个轮次对象发生实时变化后仍重新计算");
  c.turns.set("next-turn", { id: "next-turn", itemsComplete: true, items: [tool("next-only", { startedAtMs: 2000, completedAtMs: 12000 })] });
  c.renderComposerMetrics();
  assert.match(h.tooltip(), /工具耗时 0ms$/u, "等新轮统计时弹窗继续保留上一轮已有工具耗时，不混入新轮工具项");

  const claude = await composerMetricsHarness(), ctx = claude.context;
  ctx.backend = "claude";
  ctx.turns.get("turn-current").items = [
    tool("native", { toolCallAtMs: 1000, toolResultAtMs: 1250 }),
    tool("other-clock", { toolCallAtMs: 2100, completedAtMs: 5300 }),
    compact("legacy-mixed-clocks", { backend: "claude", startedAtMs: 2000, completedAtMs: 3100 }),
  ];
  ctx.syncComposerMetrics(); claude.complete(0, { source: "claude-native" }); await claude.flush();
  assert.match(claude.tooltip(), /工具耗时 250ms（调用至结果）$/u);
  assert.doesNotMatch(claude.tooltip(), /上下文压缩耗时/u);
});


test("缓存倒计时在总 Token 后显示，满一分钟用分钟，到期隐藏", async () => {
  const h = await composerMetricsHarness(), c = h.context, now = c.Date.now();
  for (const [remaining, label] of [
    [55 * 60_000, "缓存 55分"],
    [12 * 3_600_000, "缓存 720分"],
    [119_000, "缓存 1分"],
    [60_000, "缓存 1分"],
    [59_999, "缓存 60秒"],
    [59_000, "缓存 59秒"],
    [1, "缓存 1秒"],
  ]) {
    assert.equal(c.composerMetricsCacheCountdown({ cacheExpiresAtMs: now + remaining }).label, label);
  }
  for (const expiry of [now, now - 1, null, NaN, "120000"]) {
    assert.equal(c.composerMetricsCacheCountdown({ cacheExpiresAtMs: expiry }), null);
  }
  c.syncComposerMetrics();
  h.complete(0, { cacheRemainingMs: 59_000, cacheObservedAtMs: 12, cacheExpirySource: "response" });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M  缓存 59秒");
  assert.equal(h.node.children.at(-1).title, undefined, "底栏缓存项不写入 title，不弹出悬停气泡");
  assert.match(h.node.children.at(-1).attributes["aria-label"], /响应缓存明细估算/);
  const tick = () => {
    const id = c.composerMetricsState.cacheTimer, task = h.timers.get(id);
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };
  tick();
  assert.match(h.text(), /缓存 58秒$/);
  assert.equal(h.requests.length, 1, "本地倒计时不触发统计请求");
  h.advance(58_000); tick();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(c.composerMetricsState.cacheTimer, null);
});


test("缓存截止时间以本机接收时刻换算，同一观察轮询及存档重读不会续期", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  h.complete(0, { cacheRemainingMs: 3_300_000, cacheExpiresAtMs: 1, cacheObservedAtMs: 200, cacheExpirySource: "request" });
  await h.flush();
  const expiry = c.composerMetricsState.value.cacheExpiresAtMs;
  assert.equal(expiry, c.Date.now() + 3_300_000, "忽略服务端与客户端的绝对时钟差异");
  assert.equal(Object.hasOwn(c.composerMetricsState.value, "cacheRemainingMs"), false);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { cacheRemainingMs: 3_300_000, cacheObservedAtMs: 200, cacheExpirySource: "request" });
  await h.flush();
  assert.equal(c.composerMetricsState.value.cacheExpiresAtMs, expiry);
  h.advance(3000);
  assert.equal(c.normalizeComposerMetrics(c.composerMetricsState.value).cacheExpiresAtMs, expiry);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { cacheRemainingMs: 3_600_000, cacheObservedAtMs: 300, cacheExpirySource: "response" });
  await h.flush();
  assert.ok(c.composerMetricsState.value.cacheExpiresAtMs > expiry, "新的真实缓存观察允许续期");
  for (const remaining of [-1, 86_400_001, NaN, Infinity, "300000"]) {
    assert.equal(c.normalizeComposerMetrics(h.value({ cacheRemainingMs: remaining })).cacheExpiresAtMs, null);
  }
});


test("缓存倒计时无总用量时隐藏，切换会话、隐藏页面及离线均清理旧计时器", async () => {
  for (const stop of [
    c => { c.document.hidden = true; },
    c => { c.connected = false; },
    c => { c.pageLeaving = true; },
    c => { c.selectedId = "other"; c.thread = { id: "other" }; ++c.selectionVersion; },
  ]) {
    const h = await composerMetricsHarness(), c = h.context;
    c.syncComposerMetrics(); h.complete(0, { cacheRemainingMs: 59_000, cacheObservedAtMs: 12 }); await h.flush();
    const timer = c.composerMetricsState.cacheTimer;
    assert.ok(h.timers.has(timer));
    stop(c); c.syncComposerMetrics();
    assert.equal(h.timers.has(timer), false);
  }
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(0, { totalTokens: null, cacheRemainingMs: 59_000 }); await h.flush();
  assert.doesNotMatch(h.text(), /缓存/);
  assert.equal(c.composerMetricsState.cacheTimer, null);
});


test("Token hover 本轮耗时沿用目标的天时分秒格式", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const cases = [
    [5876390, "1h37m56s"],
    [0, "0s"], [999, "0s"], [1000, "1s"], [18620, "18s"],
    [59999, "59s"], [60000, "1m"], [61000, "1m1s"],
    [3599999, "59m59s"], [3600000, "1h0m"],
    [86400000, "1d0h0m"], [90061000, "1d1h1m1s"],
  ];
  for (const [index, [durationMs, expected]] of cases.entries()) {
    h.advance(2001); c.syncComposerMetrics();
    h.complete(index, { durationMs }); await h.flush();
    assert.equal(h.tooltip(), `平均首字 1.24s · 本轮耗时 ${expected} · 缓存命中率 96.8%`);
  }
});


test("侧边会话按自身身份读取 Token 统计，主会话迟到回执不能覆盖", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.selectedId = "side-session"; c.thread = { id: "side-session", viewKind: "side", sessionMetrics: h.value() };
  c.turns = new Map([["side-turn", { id: "side-turn", status: "completed" }]]); ++c.selectionVersion;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].payload.threadId, "side-session");
  h.complete(0); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  h.complete(1); await h.flush();
  assert.equal(c.composerMetricsState.value, null, "即使请求 ID 匹配，也不采信主会话统计源");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, {
    source: "codex-side", turnId: "side-turn", steps: 2, turnTokens: 400, totalTokens: 400,
    requestDurationMs: 1920, firstTokenMs: 1000, durationMs: 4000, cacheHitRate: 0.4,
  });
  await h.flush();
  assert.equal(h.text(), "25tk/s  本轮 2步 400  总 400");
  assert.equal(h.tooltip(), "平均首字 1s · 本轮耗时 4s · 缓存命中率 40%");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, {
    source: "codex-side", turnId: "side-turn", steps: null, turnTokens: null,
    totalTokens: null, tokensPerSecond: null, totalIncomplete: true,
  });
  await h.flush();
  assert.equal(h.node.hidden, true, "有缺口时隐藏底栏，不显示 —tk/s 或沿用先前总量");
  h.advance(2001); c.syncComposerMetrics();
  c.document.hidden = true;
  c.syncComposerMetrics();
  assert.equal(h.requests[4].signal.aborted, true, "页面隐藏立即停止统计读取");
  assert.equal(h.timers.size, 0);
});


test("会话底栏统计重复输入不增加读取，后台优先级且与发送状态无依赖", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  for (let index = 0; index < 10; ++index) c.syncComposerMetrics();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, "/api/read/sessionMetrics");
  assert.equal(h.requests[0].options.resourcePriority, "background");
  h.complete(); await h.flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.properties.get("--composer-quota-width"), "120px");
  assert.equal(h.node.dataset.overflow, undefined, "未溢出时不得开启尾部渐隐");
  h.node.clientWidth = 180; h.node.scrollWidth = 210;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, "true", "单行真实溢出时应标记 data-overflow 开启透明渐隐");
  h.node.closest = selector => selector.includes("conversation-pane--side") ? {} : null;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "侧边折行会话不应对 Token 统计追加单行渐隐");
  h.node.closest = () => null;
  h.node.scrollWidth = 180;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "视口拉宽恢复完整显示后应清除渐隐标记");
  h.node.scrollWidth = 210;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, "true");
  h.quota.hidden = true; c.fitComposerMetrics();
  assert.equal(h.properties.get("--composer-quota-width"), "0px");
  const styleCss = loadHarnessCss();
  assert.ok(
    styleCss.hasDeclaration(".composer-anchor > .composer-metrics", "padding", "0 0 0 2px", { media: null }),
    "方案 1 仅保留左侧 2px 内边距以多释放右侧空间",
  );
  assert.ok(
    styleCss.hasDeclaration(
      ".composer-anchor > .composer-metrics[data-overflow=true]",
      "mask-image",
      /^linear-gradient\(to right,\s*#000 calc\(100% - 10px\),\s*transparent\)$/,
      { media: null },
    ),
    "仅溢出时启用 10px 透明 mask-image 渐隐以兼容背景图",
  );
  assert.equal(h.timers.size, 1);
  h.advance(2001); c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  c.resetComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "重置底栏统计时必须清除残留的渐隐标记");
});


test("会话底栏统计切换实例和授权后中止旧请求，迟到结果不能覆盖新会话", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.selectedId = "claude-thread-b"; c.thread = { id: c.selectedId };
  c.instance = "claude:wsl:test"; c.backend = "claude"; ++c.selectionVersion;
  c.session.device.id = "new-device";
  c.syncComposerMetrics();
  assert.equal(h.requests[0].signal.aborted, true);
  h.complete(0); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  h.complete(1, { source: "claude-native" }); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(h.remembered.length, 1);
  assert.equal(h.remembered[0].value.id, "claude-thread-b");
});


test("新轮未出数前保留上一轮完整底栏，拒绝错会话响应，第一笔请求结算后一并替换", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const legacy = h.value({ tokensPerSecond: 96 });
  delete legacy.requestDurationMs; delete legacy.timedRequests; delete legacy.timedOutputTokens;
  assert.equal(c.normalizeComposerMetrics(legacy).tokensPerSecond, null, "旧缓存不能恢复可见分片推算的速度");
  const partial = c.normalizeComposerMetrics(h.value({ steps: 100, timedRequests: 1, timedOutputTokens: 473, requestDurationMs: 11524, requestTimingSource: "client" }));
  assert.equal(Math.round(partial.tokensPerSecond), 41);
  assert.equal(c.composerRequestDuration(partial), "11.52s", "卡片模型耗时只显示纯耗时数值，不附带括号说明");
  assert.match(c.composerRequestDurationDetail(partial), /1\/100步，473 输出/);
  assert.match(c.composerRequestDurationDetail(partial), /客户端计时/);
  const corrected = c.normalizeComposerMetrics(h.value({ steps: 8, outputTokens: 900, tokensPerSecond: null }), partial);
  assert.equal(corrected.tokensPerSecond, null, "完整同轮快照不复用无法核对身份的旧请求");
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "unknown" })).tokensPerSecond, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "mixed", requestTimingVersion: 2 })).tokensPerSecond, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "proxy", requestTimingVersion: null })).tokensPerSecond, 48);
  assert.equal(c.composerRequestDuration({ ...partial, steps: null }), "11.52s");
  assert.match(c.composerRequestDurationDetail({ ...partial, steps: null }), /已计 1 笔，总步数未知/);
  c.syncComposerMetrics(); h.complete(); await h.flush();
  c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新轮首个有效数据生成前应继续完整显示上一轮数据，绝不显示 —tk/s");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%", "新轮次尚未返回时弹窗继续保留上一轮已有数据，确保点击可正常打开");
  h.requests[1].resolve({ ok: true, backend: "codex", threadId: "other-thread", metrics: h.value({ turnId: "next" }) });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, {
    turnId: "next", inputTokens: null, outputTokens: null, turnTokens: null, steps: null,
    durationMs: 500, tokensPerSecond: null,
  });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-current", "仅有累计值不能覆盖上一轮统计");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, {
    turnId: "next", inputTokens: 1200, outputTokens: 100, turnTokens: 1300,
    steps: 1, totalTokens: 5001300, requestDurationMs: 1000,
  });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "next");
  assert.equal(h.text(), "100tk/s  本轮 1步 1.3k  总 5M");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%");
});


test("会话底栏统计空数据保持隐藏，部分数据仅展示已知项且保留真实零值", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const empty = {
    inputTokens: null, outputTokens: null, turnTokens: null, steps: null,
    totalTokens: null, durationMs: 200, firstTokenMs: 8560, tokensPerSecond: null,
  };
  c.syncComposerMetrics(); h.complete(0, empty); await h.flush();
  assert.equal(h.node.hidden, true, "仅有 turnId/首 Token 而无实测底栏数据时必须保持隐藏");
  assert.equal(h.text(), "");
  assert.equal(c.composerMetricsState.value, null);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { ...empty, turnTokens: 1234 }); await h.flush();
  assert.equal(h.node.hidden, false);
  assert.equal(h.text(), "本轮 1.2k", "无速度时不显示 —tk/s 占位");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { inputTokens: 0, outputTokens: 0, turnTokens: 0, steps: 0, totalTokens: 0, tokensPerSecond: 0 });
  await h.flush();
  assert.equal(h.text(), "本轮 0步 0  总 0");
});


test("Codex、Claude 和 AGY 新轮次的空响应及失败都保留上一轮统计，不写入空快照", async () => {
  for (const [backend, source] of [["codex", "codex-rollout"], ["claude", "claude-native"], ["antigravity", "antigravity-acp"]]) {
    const h = await composerMetricsHarness(), c = h.context;
    c.backend = backend; c.instance = `${backend}:fixture`;
    c.syncComposerMetrics(); h.complete(0, { source }); await h.flush();
    c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
    c.syncComposerMetrics();
    h.requests[1].resolve({ ok: true, threadId: c.selectedId, backend, metrics: null }); await h.flush();
    assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
    assert.equal(h.remembered.length, 1);
    h.advance(2001); c.syncComposerMetrics();
    h.requests[2].reject(new Error("新轮次统计暂不可用")); await h.flush();
    assert.equal(h.node.hidden, false);
    assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
    assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  }
});

test("有速度后回放同轮空占位、读取失败、有效计时清空与恢复，原生用量不被误清", async () => {
  for (const [backend, source] of [["codex", "codex-rollout"], ["antigravity", "antigravity-acp"]]) {
    const h = await composerMetricsHarness(), c = h.context;
    c.backend = backend; c.instance = `${backend}:fixture`;
    c.syncComposerMetrics(); h.complete(0, { source }); await h.flush();
    const confirmed = h.text(), initial = c.composerMetricsState.value;
    h.advance(2001); c.syncComposerMetrics();
    h.requests[1].resolve({ ok: true, threadId: c.selectedId, backend, metrics: { source, turnId: initial.turnId } }); await h.flush();
    assert.equal(h.text(), confirmed);
    assert.equal(h.remembered.length, 1, "只有身份的占位不能写回空快照");
    h.advance(2001); c.syncComposerMetrics();
    h.requests[2].reject(new Error("暂不可读")); await h.flush();
    assert.equal(c.composerMetricsState.value, initial);
    h.advance(15001); c.syncComposerMetrics();
    h.complete(3, { source, tokensPerSecond: null }); await h.flush();
    assert.equal(h.text(), "本轮 20步 1M  总 5M", "同轮有效计时缺失时隐藏速度项，绝不显示 —tk/s，并保留原生用量");
    h.advance(2001); c.syncComposerMetrics(); h.complete(4, { source }); await h.flush();
    assert.equal(h.text(), confirmed);
  }
});


test("AGY Token 逐步更新复用数字动画与 hover，结束后降频，重新打开先恢复缓存", async () => {
  const h = await composerMetricsHarness({ animate: true }), c = h.context, details = [];
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.composerTooltips = { update: (_node, _title, content) => details.push(content), clearContent: noop, reposition: noop };
  const first = {
    source: "antigravity-acp", inputTokens: 120, outputTokens: 10, cachedInputTokens: 20,
    turnTokens: 130, totalTokens: 130, steps: 1, requestDurationMs: 2000, durationMs: 2000, cacheHitRate: 1 / 6,
  };
  const second = {
    ...first, inputTokens: 255, outputTokens: 25, cachedInputTokens: 45,
    turnTokens: 280, totalTokens: 280, steps: 2, requestDurationMs: 4000, durationMs: 4000, cacheHitRate: 45 / 255,
  };
  c.syncComposerMetrics(); h.complete(0, first); await h.flush();
  assert.equal(h.text(), "5tk/s  本轮 1步 130  总 130");
  assert.equal(h.animations.length, 0, "首次实际值不从虚构的零滚动");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 2000));
  const number = c.composerMetricsState.metricNumbers.get("turnTokens").node;
  const oldDetails = details.at(-1).key;
  h.advance(2000); c.syncComposerMetrics(); h.complete(1, second); await h.flush();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280");
  assert.equal(c.composerMetricsState.metricNumbers.get("turnTokens").node, number);
  assert.ok(h.animations.length > 0, "实际新用量驱动共用数字动画");
  assert.notEqual(details.at(-1).key, oldDetails, "已打开的明细跟随用量更新");
  c.active = false; c.syncComposerMetrics(); h.complete(2, second); await h.flush();
  assert.ok([...h.timers.values()].some(timer => timer.delay === 15000));
  c.resetComposerMetrics(); c.syncComposerMetrics();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280", "重新打开先复用同会话缓存");
  c.turns.clear(); ++c.messageVersion; c.renderComposerMetrics();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280", "turns 尚未就绪时继续完整展示已恢复缓存，不显示 —tk/s");
  c.turns.set("turn-current", { id: "turn-current", status: "completed" }); ++c.messageVersion;
  const beforeRefresh = h.animations.length;
  h.complete(3, { ...second, outputTokens: 26, turnTokens: 281, totalTokens: 281 });
  await h.flush();
  assert.ok(h.animations.length > beforeRefresh, "缓存恢复后收到新值仍使用数字动画");
  c.resetComposerMetrics();
});


test("AGY 不完整统计不显示尾部小计为总量，全部未知时关闭旧明细", async () => {
  const h = await composerMetricsHarness(), c = h.context, cleared = [];
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.composerTooltips = { update: noop, clearContent: node => cleared.push(node), reposition: noop };
  c.syncComposerMetrics(); h.complete(0, { source: "antigravity-acp" }); await h.flush();
  h.advance(2000); c.syncComposerMetrics();
  h.complete(1, {
    source: "antigravity-acp", totalIncomplete: true,
    inputTokens: null, outputTokens: null, turnTokens: null, totalTokens: null, steps: null, tokensPerSecond: null,
  });
  await h.flush();
  assert.equal(h.node.hidden, true, "全部未知时隐藏底栏，不显示 —tk/s");
  assert.equal(cleared.at(-1), h.node, "全部未知时关闭旧明细");
  h.advance(2000); c.syncComposerMetrics();
  h.complete(2, {
    source: "antigravity-acp", totalIncomplete: true,
    inputTokens: 90, outputTokens: 10, cachedInputTokens: 0, turnTokens: 100, totalTokens: null, steps: 1, tokensPerSecond: null,
  });
  await h.flush();
  assert.equal(h.text(), "本轮 1步 100");
});


test("AGY 编辑重发新轮次过渡期收到 totalIncomplete 与仅累计快照时保留上一轮完整底栏", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.syncComposerMetrics();
  h.complete(0, { source: "antigravity-acp", turnId: "turn-current" });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");

  c.turns.set("turn-edited", { id: "turn-edited", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  h.complete(1, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: null, outputTokens: null, turnTokens: null,
    totalTokens: null, steps: null, tokensPerSecond: null,
    totalIncomplete: true,
  });
  await h.flush();
  assert.equal(h.node.hidden, false, "新轮次暂态 totalIncomplete 不得隐藏上一轮底栏");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "过渡期保留上一轮完整底栏含速度，不显示 —tk/s");
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%", "新轮次尚无实测值时弹窗保留上一轮完整详情，不展示残缺数据");

  h.advance(2000); c.syncComposerMetrics();
  h.complete(2, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: null, outputTokens: null, turnTokens: null,
    totalTokens: 9_439_371, steps: null, tokensPerSecond: null,
    durationMs: 13_000,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: 3.29 },
  });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新轮未生成完整数据前继续保留上一轮完整底栏，待新数据一并替换");
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");

  h.advance(2000); c.syncComposerMetrics();
  h.complete(3, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: 250_000, outputTokens: 256, turnTokens: 250_256,
    totalTokens: 9_689_627, steps: 1, requestDurationMs: 1384,
  });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-edited");
  assert.equal(h.text(), "185tk/s  本轮 1步 250.3k  总 9.7M");
});


test("会话底栏统计读取失败保留最后实测值，离页停止轮询且旧服务不请求新接口", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  h.advance(2001); c.syncComposerMetrics();
  h.requests[1].reject(new Error("暂时不可用")); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  c.document.hidden = true; c.syncComposerMetrics();
  assert.equal(h.node.hidden, true);
  assert.equal(h.timers.size, 0);
  c.document.hidden = false; c.session.capabilities.sessionMetrics = false; c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
});


test("会话底栏统计离线中止读取，旧回执不回写且重新连接立即补读", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.connected = false; c.syncComposerMetrics();
  assert.equal(h.requests[0].signal.aborted, true);
  h.complete(); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  assert.equal(h.requests.length, 1);
  c.connected = true; c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  h.complete(1); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
});


test("会话底栏统计收到 tokenUsageVersion 事件后防抖 120ms 提前拉取，不清空旧快照也不混入占用数据", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  c.backend = "antigravity"; c.instance = "antigravity:local";
  const step1 = {
    source: "antigravity-acp", turnId: "turn-current", steps: 1, turnTokens: 400_000,
    totalTokens: 2_000_000, requestDurationMs: 40_000, inputTokens: 398_000, outputTokens: 2_000,
  };
  const step2 = {
    ...step1, steps: 2, turnTokens: 820_000, totalTokens: 2_420_000, outputTokens: 4_060, requestDurationMs: 70_000,
  };
  const fireMetricsTimer = () => {
    const id = c.composerMetricsState.timer, task = h.timers.get(id);
    assert.ok(task, "应存在待触发的统计定时器");
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };
  c.syncComposerMetrics(); h.complete(0, step1); await h.flush();
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 2000);

  h.advance(300);
  c.thread.tokenUsage = { last: { totalTokens: 422_933 }, modelContextWindow: 1_048_576 };
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 1, "防抖窗口内不立刻发请求，等待转录落盘");
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M", "事件本身不改写或清空底栏");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 120);

  h.advance(50);
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 120);

  fireMetricsTimer();
  assert.equal(h.requests.length, 2, "120ms 到期后提前拉取，不必空等剩余 2 秒轮询");
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  h.advance(20);
  h.complete(1, step2); await h.flush();
  assert.equal(h.text(), "58tk/s  本轮 2步 820k  总 2.4M");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 100, "在途期间的新事件按剩余防抖时间补拉");

  fireMetricsTimer();
  assert.equal(h.requests.length, 3);
  h.complete(2, step2); await h.flush();
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 2000, "无新事件后恢复 2 秒正常执行轮询");
});


test("轮次结束首读未落盘或缺少步数时仅短补刷 2 次后回归 15 秒空闲轮询，不清空上一轮快照", async () => {
  const fireMetricsTimer = (h, c) => {
    const id = c.composerMetricsState.timer, task = h.timers.get(id);
    assert.ok(task, "应存在待触发的统计定时器");
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };

  const h1 = await composerMetricsHarness(), c1 = h1.context;
  c1.backend = "antigravity"; c1.instance = "antigravity:local";
  const prev = {
    source: "antigravity-acp", turnId: "turn-current", steps: 4, turnTokens: 1_600_000,
    totalTokens: 24_000_000, requestDurationMs: 800,
  };
  c1.syncComposerMetrics(); h1.complete(0, prev); await h1.flush();
  c1.turns.set("turn-next", { id: "turn-next", status: "inProgress" }); ++c1.messageVersion;
  c1.syncComposerMetrics();
  h1.requests[1].resolve({ ok: true, threadId: c1.selectedId, backend: "antigravity", metrics: null });
  await h1.flush();
  assert.equal(h1.text(), "60tk/s  本轮 4步 1.6M  总 24M", "补刷时保留上一轮完整数据，不显示 —tk/s");

  c1.turns.get("turn-next").status = "completed"; c1.active = false; ++c1.messageVersion;
  c1.syncComposerMetrics();
  assert.equal(h1.requests.length, 3);
  h1.complete(2, {
    source: "antigravity-acp", turnId: "turn-next", steps: null, turnTokens: 422_933,
    totalTokens: 24_422_933, requestDurationMs: 738,
  });
  await h1.flush();
  assert.equal(h1.timers.get(c1.composerMetricsState.timer).delay, 300, "缺少 steps 时安排 300ms 短补刷");

  fireMetricsTimer(h1, c1);
  assert.equal(h1.requests.length, 4);
  h1.complete(3, {
    source: "antigravity-acp", turnId: "turn-next", steps: 1, turnTokens: 422_933,
    totalTokens: 24_422_933, requestDurationMs: 738,
  });
  await h1.flush();
  assert.equal(h1.text(), "65tk/s  本轮 1步 422.9k  总 24.4M");
  assert.equal(h1.timers.get(c1.composerMetricsState.timer).delay, 15000, "补齐后立刻回到 15 秒空闲周期");

  const h2 = await composerMetricsHarness(), c2 = h2.context;
  c2.syncComposerMetrics(); h2.complete(0); await h2.flush();
  c2.turns.set("turn-empty", { id: "turn-empty", status: "completed" }); c2.active = false; ++c2.messageVersion;
  c2.syncComposerMetrics();
  h2.requests[1].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.text(), "48tk/s  本轮 20步 1M  总 5M", "补刷扑空仍保留上一轮完整数据，不显示 —tk/s");
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 300);
  fireMetricsTimer(h2, c2);
  h2.requests[2].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 1000);
  fireMetricsTimer(h2, c2);
  h2.requests[3].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 15000, "2 次短补刷后收敛回 15 秒");

  const h3 = await composerMetricsHarness(), c3 = h3.context;
  c3.backend = "antigravity"; c3.instance = "antigravity:local";
  const s1 = {
    source: "antigravity-acp", turnId: "turn-current", steps: 1, turnTokens: 400_000,
    totalTokens: 1_400_000, requestDurationMs: 960,
  };
  const s2 = {
    ...s1, steps: 2, turnTokens: 820_000, totalTokens: 1_820_000, outputTokens: 120, requestDurationMs: 2000,
  };
  c3.syncComposerMetrics(); h3.complete(0, s1); await h3.flush();
  h3.advance(500);
  c3.tokenUsageVersion += 1; c3.syncComposerMetrics();
  h3.advance(5);
  c3.active = false; c3.syncComposerMetrics();
  assert.equal(h3.requests.length, 2, "turn/completed 立即触发首读");
  h3.complete(1, s1); await h3.flush();
  assert.equal(h3.timers.get(c3.composerMetricsState.timer).delay, 300, "刚有新用量通知但步数未前进时补刷一次");
  fireMetricsTimer(h3, c3);
  h3.complete(2, s2); await h3.flush();
  assert.equal(h3.text(), "60tk/s  本轮 2步 820k  总 1.8M");
  assert.equal(h3.timers.get(c3.composerMetricsState.timer).delay, 15000);

  const late = await composerMetricsHarness(), lc = late.context;
  lc.syncComposerMetrics(); late.complete(0); await late.flush();
  lc.active = false; ++lc.messageVersion; lc.syncComposerMetrics();
  late.complete(1, { steps: 2, timedRequests: 1, timedOutputTokens: 48, requestDurationMs: 1000 }); await late.flush();
  assert.equal(late.timers.get(lc.composerMetricsState.timer).delay, 300, "最终步数已到但时长尚缺也要补读");
});


test("Token 数字从个位开始向上滚动到 11，下降时反向经过数字且首次显示不补零", async () => {
  const h = await composerMetricsHarness({ animate: true }), state = {}, c = h.context;
  const node = c.composerMetricNumber(state, "tokens", 0);
  assert.equal(node.textContent, "0");
  assert.equal(h.animations.length, 0, "首次真实值不从虚构的零滚入");
  c.composerMetricNumber(state, "tokens", 11);
  assert.equal(node.textContent, "11", "动画轨道不污染真实文本、复制或读屏内容");
  const tracks = h.animations.filter(animation => animation.target.className === "composer-metric-track");
  const ones = tracks.find(animation => animation.options.delay === 0);
  assert.equal(ones.target.dataset.digits, "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n0\n1");
  assert.equal(ones.frames[0].transform, "translateY(0em)");
  assert.equal(ones.frames[1].transform, "translateY(-11em)");
  assert.ok(tracks.some(animation => animation.options.delay > 0), "个位先动，高位随后启动");
  for (const animation of h.animations) animation.finish();
  await h.flush();
  assert.equal(node.classList.contains("composer-metric-animating"), false);
  const before = h.animations.length;
  c.composerMetricNumber(state, "tokens", 9);
  const down = h.animations.slice(before).find(animation => animation.target.className === "composer-metric-track");
  assert.equal(down.target.dataset.digits, "9\n0\n1");
  assert.equal(down.frames[0].transform, "translateY(-2em)");
  assert.equal(down.frames[1].transform, "translateY(0em)");
  assert.equal(node.textContent, "9");
});


test("Token 大跳变滚动圈数和时长有上限，单位切换过渡且数值格式不回退", async () => {
  const h = await composerMetricsHarness({ animate: true }), c = h.context, state = {};
  c.composerMetricNumber(state, "tokens", 0);
  c.composerMetricNumber(state, "tokens", Number.MAX_SAFE_INTEGER);
  for (const animation of h.animations) {
    assert.ok(animation.options.delay + animation.options.duration <= 700);
    if (animation.target.className === "composer-metric-track") {
      assert.ok(animation.target.dataset.digits.split("\n").length <= 20);
    }
  }
  const compact = {}, start = h.animations.length;
  const node = c.composerMetricNumber(compact, "total", 999, c.composerMetricsCompact);
  c.composerMetricNumber(compact, "total", 1000, c.composerMetricsCompact);
  assert.equal(node.textContent, "1k");
  assert.equal(h.animations.length, start + 1);
  assert.equal(h.animations.at(-1).target, node, "跨单位时整体过渡，不显示混用单位的中间数");
  c.composerMetricNumber(compact, "total", 1001, c.composerMetricsCompact);
  assert.equal(h.animations.length, start + 1, "格式化结果未变化不重复启动动画");
  c.composerMetricNumber(compact, "total", 980, c.composerMetricsCompact);
  assert.equal(h.animations.at(-1).frames[0].transform, "translateY(-.4em)");
});


test("Token 新数值取消旧动画，迟到完成不清理新动画，切换会话会释放全部轨道", async () => {
  const h = await composerMetricsHarness({ animate: true }), c = h.context, state = {};
  c.composerMetricNumber(state, "tokens", 0);
  const node = c.composerMetricNumber(state, "tokens", 11), old = [...h.animations];
  c.composerMetricNumber(state, "tokens", 12);
  assert.ok(old.every(animation => animation.cancelled));
  await h.flush();
  assert.equal(node.textContent, "12");
  assert.equal(node.classList.contains("composer-metric-animating"), true, "旧 Promise 不能清理最新动画");
  c.composerMetricsState = state;
  c.resetComposerMetrics();
  await h.flush();
  assert.ok(h.animations.every(animation => animation.cancelled));
  assert.equal(node.classList.contains("composer-metric-animating"), false);
  assert.equal(node.children.length, 1, "释放动画层，只留下真实数值");
  assert.equal(h.node.hidden, true);
});


test("Token 减少动态效果时直接更新，等待新轮次数据也不会重复触发滚动", async () => {
  const reduced = await composerMetricsHarness({ animate: true, reducedMotion: true }), state = {};
  reduced.context.composerMetricNumber(state, "tokens", 0);
  reduced.context.composerMetricNumber(state, "tokens", 11);
  assert.equal(reduced.animations.length, 0);
  assert.equal(state.metricNumbers.get("tokens").node.textContent, "11");
  const h = await composerMetricsHarness({ animate: true }), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.equal(h.animations.length, 0);
  c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  assert.equal(h.animations.length, 0, "保留上一轮时不重播旧数字");
  h.complete(1, { turnId: "next", steps: 21, turnTokens: 1100000 }); await h.flush();
  assert.ok(h.animations.length > 0);
  assert.equal(h.text(), "48tk/s  本轮 21步 1.1M  总 5M");
});


async function promptEndFocusHarness({ android = false, elvesClient = false, coarseTouch = false } = {}) {
  const listeners = new Map(), restores = [];
  const state = {
    selectedId: "thread-b",
    selectionVersion: 2,
    session: { device: { id: "device", createdAtMs: 1 } },
    pageLeaving: false,
    dialog: false,
    inert: false,
    tokenOnly: false,
  };
  const events = {
    addEventListener(name, action) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(action);
    },
    removeEventListener(name, action) { listeners.get(name)?.delete(action); },
  };
  const documentMock = {
    ...events,
    activeElement: null,
    hidden: false,
    documentElement: { dataset: {}, style: {} },
    hasFocus: () => true,
    querySelector: () => (state.dialog ? {} : null),
  };
  const prompt = {
    value: "保留的多行草稿\n接着编辑",
    isConnected: true,
    disabled: false,
    focusCalls: 0,
    selectionStart: 0,
    selectionEnd: 0,
    scrollHeight: 240,
    scrollTop: 0,
    style: {},
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      restores.push([this, start, end]);
    },
    querySelector: () => (state.tokenOnly ? {} : null),
    closest: sel => (sel === "[hidden],[inert]" && state.inert ? {} : null),
    focus(options) {
      ++this.focusCalls;
      this.focusOptions = options;
      documentMock.activeElement = this;
    },
  };

  // 先通过独立 loader 导入真实 prosemirror-prompt.js，保留全部真实文档坐标转换与钳位函数，
  // 再仅覆写 getPromptPmView 以捕获真实 setPromptSelection 分发到 ProseMirror EditorState 的选区位置。
  const pmRealLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null, element: createFakeElement },
      "ui/icons.js": { icon: () => createFakeElement("span") },
      "features/composer/skill-catalog.js": { goalComposerIcon: () => createFakeElement("span"), setSelectedSkills: noop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
    },
    globals: { document: documentMock },
  });
  const pmReal = await pmRealLoader.importModule("features/composer/prosemirror-prompt.js");
  activeCleanups.push(() => pmRealLoader.dispose());

  let pmState = pmVendor.EditorState.create({ doc: pmReal.buildDocFromParts(prompt.value) });
  const fakePmCtrl = {
    isComposing: () => false,
    view: {
      isDestroyed: false,
      composing: false,
      get state() {
        const expected = pmReal.docToPlainText(pmState.doc);
        if (expected !== prompt.value) {
          pmState = pmVendor.EditorState.create({ doc: pmReal.buildDocFromParts(prompt.value) });
        }
        return pmState;
      },
      dispatch(tr) {
        pmState = pmState.apply(tr);
        const startOffset = pmReal.pmPosToPlainOffset(pmState.doc, pmState.selection.from);
        const endOffset = pmReal.pmPosToPlainOffset(pmState.doc, pmState.selection.to);
        prompt.selectionStart = startOffset;
        prompt.selectionEnd = endOffset;
        restores.push([prompt, startOffset, endOffset]);
      },
      hasFocus: () => documentMock.activeElement === prompt,
      focus: noop,
    },
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => android },
      "ui/clipboard.js": { serializeRichSkillSelection: noop },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: ref => (ref === "prompt" ? prompt : null),
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({ selectedId: state.selectedId, selectionVersion: state.selectionVersion }),
      },
      "ui/dom.js": { $: () => null, element: createFakeElement },
      "ui/icons.js": { icon: () => createFakeElement("span") },
      "features/main-navigation.js": { isElvesClient: () => elvesClient },
      "features/approval-deck.js": { expandComposerForApprovalEditing: noop },
      "features/composer/skill-catalog.js": { goalComposerIcon: () => createFakeElement("span"), setSelectedSkills: noop },
      "features/goal/state.js": { setSelectedGoal: noop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
      "features/session/capabilities.js": { privateInputScope: value => JSON.stringify(value?.device || null) },
      "features/composer/prosemirror-prompt.js": {
        ...pmReal,
        getPromptPmView: el => (el === prompt ? fakePmCtrl : null),
      },
    },
    globals: {
      document: documentMock,
      window: events,
      matchMedia: query => ({ matches: /\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)/.test(query) ? coarseTouch : false }),
      getComputedStyle: () => ({ minHeight: "80", maxHeight: "180" }),
    },
  });

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  const editorMod = await loader.importModule("features/composer/prompt-editor.js");
  activeCleanups.push(() => loader.dispose());

  const context = {
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get session() { return state.session; },
    get pageLeaving() { return state.pageLeaving; },
    set pageLeaving(v) { state.pageLeaving = v; coreStateMod.setPageLeaving(v); },
    get dialog() { return state.dialog; },
    set dialog(v) { state.dialog = v; },
    get inert() { return state.inert; },
    set inert(v) { state.inert = v; },
    get tokenOnly() { return state.tokenOnly; },
    set tokenOnly(v) { state.tokenOnly = v; },
    focusPromptEnd: editorMod.focusPromptEnd,
    requestPromptEndFocus: editorMod.requestPromptEndFocus,
    syncRequestedPromptEndFocus: editorMod.syncRequestedPromptEndFocus,
  };

  return {
    context,
    prompt,
    document: documentMock,
    restores,
    listeners,
    emit(name) { for (const action of [...(listeners.get(name) || [])]) action(); },
  };
}


test("切换到有草稿的会话后只定位末尾一次，空编辑框在 PC 端自动聚焦且触屏与 Android 不误弹软键盘", async () => {
  const h = await promptEndFocusHarness();
  h.context.requestPromptEndFocus();
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.prompt.focusOptions.preventScroll, true);
  assert.equal(h.restores[0][1], h.prompt.value.length);
  assert.equal(h.prompt.scrollTop, 240, "定位末尾时应通过 resizeEditorInput({ followEnd: true }) 滚动到底部");
  assert.equal(h.prompt.value, "保留的多行草稿\n接着编辑");
  h.context.syncRequestedPromptEndFocus();
  assert.equal(h.restores.length, 1);
  assert.ok([...h.listeners.values()].every(items => items.size === 0), "成功定位后释放监听");

  // PC 网页与 Elves 客户端：无内容会话切换后自动将光标放入编辑区。
  for (const options of [{}, { elvesClient: true, coarseTouch: true }]) {
    const empty = await promptEndFocusHarness(options);
    empty.prompt.value = "";
    assert.equal(empty.context.focusPromptEnd(empty.prompt), false, "未传 allowEmpty 时保持原有有内容才聚焦契约");
    empty.context.requestPromptEndFocus();
    assert.equal(empty.prompt.focusCalls, 1, "PC 端空编辑框切换会话后应自动获得焦点");
    assert.equal(empty.prompt.focusOptions.preventScroll, true);
    assert.equal(empty.restores[0][1], 0);
    assert.ok([...empty.listeners.values()].every(items => items.size === 0), "空编辑框聚焦成功后同样释放监听");
  }

  // Android 容器与纯触屏移动网页：空编辑框不自动聚焦以免弹出软键盘；有行内标签或正文时仍按原规则定位末尾。
  for (const options of [{ android: true }, { coarseTouch: true }]) {
    const mobileEmpty = await promptEndFocusHarness(options);
    mobileEmpty.prompt.value = "";
    mobileEmpty.context.requestPromptEndFocus();
    assert.equal(mobileEmpty.prompt.focusCalls, 0, "Android 与纯触屏空编辑框不自动聚焦");
    mobileEmpty.context.tokenOnly = true;
    mobileEmpty.context.requestPromptEndFocus();
    assert.equal(mobileEmpty.prompt.focusCalls, 1);
    assert.equal(mobileEmpty.restores[0][1], 0, "仅标签也按正文末尾定位，由选区函数越过不可编辑标记");
  }
});


test("会话输入框延迟启用后才定位，等待期间的新操作和归属变化取消旧请求", async () => {
  for (const initialValue of ["保留的多行草稿\n接着编辑", ""]) {
    const delayed = await promptEndFocusHarness();
    delayed.prompt.value = initialValue;
    delayed.prompt.disabled = true;
    delayed.context.requestPromptEndFocus();
    assert.equal(delayed.restores.length, 0);
    delayed.prompt.disabled = false;
    delayed.context.syncRequestedPromptEndFocus();
    assert.equal(delayed.restores.length, 1);
    assert.equal(delayed.restores[0][1], initialValue.length);
  }
  for (const cancel of [
    h => h.emit("pointerdown"), h => h.emit("keydown"), h => h.emit("beforeinput"),
    h => h.emit("compositionstart"), h => h.emit("visibilitychange"), h => h.emit("blur"), h => h.emit("pagehide"),
    h => { h.context.selectedId = "thread-c"; }, h => { h.context.selectionVersion++; },
    h => { h.context.session.device.createdAtMs++; }, h => { h.context.pageLeaving = true; },
    h => { h.context.dialog = true; }, h => { h.context.inert = true; }, h => { h.document.hidden = true; },
  ]) {
    const h = await promptEndFocusHarness();
    h.prompt.value = "";
    h.prompt.disabled = true;
    h.context.requestPromptEndFocus();
    cancel(h);
    h.prompt.disabled = false;
    h.context.syncRequestedPromptEndFocus();
    assert.equal(h.restores.length, 0);
    assert.ok([...h.listeners.values()].every(items => items.size === 0), "取消后释放全部旧监听");
  }
});


test("会话切换在最终草稿恢复后请求末尾定位，同一会话刷新不新增请求", async () => {
  const requests = [];
  const prompt = createFakeElement("textarea");
  prompt.value = "M 的未发送草稿";
  const mainState = {
    selectedId: "main",
    creating: false,
    selectionVersion: 1,
    selectionToken: "main-selection",
    thread: { id: "main", title: "M" },
    turns: new Map(),
    transcriptEvents: new Map(),
    historyInitialized: true,
    historyLoading: false,
    olderCursor: null,
    threadReadFailed: false,
    latestHistoryReadFailed: false,
    transcriptChecking: false,
    historyError: "",
    threadReadVersion: 0,
    tokenUsageVersion: 0,
    statusVersion: 0,
    questionVersion: 0,
    goalVersion: 0,
    compactionVersion: 0,
    queueVersion: 0,
    messageVersion: 0,
    sidebar: null,
  };
  const pane = {
    id: "main",
    primaryMain: true,
    state: mainState,
    composer: {
      state: { selectedSkills: [], selectedGoal: null, selectedScheduledAt: null },
      rememberDraft: noop,
      restoreDraft: () => { prompt.value = "C 的原有草稿"; },
      resetDraft: noop,
      updateComposer: noop,
      closeMenus: noop,
      resetMetrics: noop,
      syncMetrics: noop,
    },
    refs: {
      prompt,
      messages: createFakeElement("section"),
      projectSelect: createFakeElement("select"),
      projectSelectSlot: createFakeElement("div"),
      threadTitle: createFakeElement("h1"),
      threadPath: createFakeElement("div"),
      modelSettings: createFakeElement("div"),
    },
    rebind: ({ threadId, creating = false, initialThread = null } = {}) => {
      mainState.selectedId = threadId;
      mainState.creating = creating;
      mainState.thread = initialThread;
      mainState.selectionVersion += 1;
      pane.bindingEpoch = mainState.selectionVersion;
      return { bindingEpoch: mainState.selectionVersion, bindingToken: "", threadId };
    },
    reloadThread: asyncNoop,
    abortReads: noop,
    resetNotifiedSnapshots: noop,
    onThreadSelected: noop,
    onThreadSwitched: noop,
    bindThread: id => { mainState.selectedId = id; mainState.thread = { id, title: id }; },
    syncSelectionToken: tok => { mainState.selectionToken = tok; },
  };
  const headerEls = new Map([
    ["#messages", createFakeElement("div")],
    ["#thread-title", createFakeElement("h2")],
    ["#thread-path", createFakeElement("div")],
  ]);
  let readVersion = 0;

  await withHarnessMocks(
    {
      "markdown.js": { warmMarkdownRenderer: noop },
      "ui/dom.js": {
        $: sel => headerEls.get(sel) || null,
        element: createFakeElement,
        button: (t, _l, fn, c) => { const b = createFakeElement("button", c, t); b.onclick = fn || null; return b; },
      },
      "ui/notice.js": {
        clearNotice: noop,
        clearPendingNotice: noop,
        dismissNotice: noop,
        notice: noop,
        syncNoticeOwner: noop,
      },
      "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
      "ui/popup.js": popupStub,
      "ui/select.js": { setSelectValue: noop },
      "core/pane-registry.js": createPaneRegistryMock(pane, () => mainState),
      "core/stores.js": { readCache: null, transcriptCache: null, recoveryStore: null },
      "features/composer/draft-restore.js": {
        restoreDraft: () => { prompt.value = "C 的原有草稿"; },
        restoreQueuedMessageEdit: () => { prompt.value = "排队编辑的最新内容"; },
      },
      "features/composer/drafts.js": {
        drafts: new Map(),
        skillDrafts: new Map(),
        fileMentionDrafts: new Map(),
        inlineQuoteDrafts: new Map(),
        attachmentDrafts: new Map(),
        quoteDrafts: new Map(),
        goalDrafts: new Map(),
        scheduledAtDrafts: new Map(),
        scheduledMessageDrafts: new Map(),
        queueAnchorDrafts: new Map(),
        draftWrites: new Map(),
        failedInputRecoveries: new Map(),
        submittedDrafts: new WeakMap(),
        NEW_DRAFT_KEY: "$new",
        recoveryScope: null,
        recoveryGeneration: 0,
        draftStorageError: "",
        setRecoveryGeneration: v => v,
        setRecoveryScope: v => v,
        isNewDraftKey: k => k === "$new",
        newDraftKey: () => "$new",
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        sameQueueInsertBeforeIds: () => true,
        validFileMentionSelection: () => [],
        validInlineQuoteSelection: () => [],
        snapshotDraft: () => ({ text: "" }),
        draftKey: id => id,
        storedDraft: () => null,
        draftKeyBackend: () => "codex",
        storeDraft: noop,
        deleteDraft: noop,
        inputDraftEmpty: () => true,
        threadHasUnsentDraft: () => false,
        persistInputDraft: noop,
        restoreSmallInputRecoveries: noop,
        smallInputStorageRecord: () => null,
        persistSmallInputRecoveries: noop,
        ordinaryInputRecord: () => null,
        rememberDraft: noop,
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        rememberQueuedMessageEdit: noop,
        matchingDraft: () => false,
      },
      "features/composer/model-catalog.js": { modelContextKey: () => "", reconcileRemoteFastPreference: noop },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        requestPromptEndFocus: () => requests.push(prompt.value),
        syncRequestedPromptEndFocus: noop,
      },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionQueueSendReason: () => "",
        currentCompaction: () => ({ state: "idle" }),
        reconcileCompaction: noop,
      },
      "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
      "features/conversation/history-state.js": { clearThreadInlineError: noop, setRecentHistoryPage: noop },
      "features/conversation/history-view.js": { restoreTranscript: asyncNoop, syncMessagesEmptyState: noop },
      "features/conversation/history.js": { historyPlaceholder: () => createFakeElement("div") },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        relatedSelectionVersion: 0,
        selectedThreadProjectId: () => "",
        selectionController: null,
        setRelatedReturnTranscript: noop,
        setRelatedSelectionVersion: noop,
        setSuppressAutomaticNewChat: noop,
        syncNewChatHash: noop,
        syncThreadHash: noop,
        welcomeNode: null,
        setSelectionController: noop,
        nextReadVersion: () => ++readVersion,
      },
      "features/conversation/transcript.js": { rememberTranscript: noop, resetMessages: noop },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => false,
        goalStatusView: () => ({}),
        formatGoalDuration: () => "",
        goalDurationSeconds: () => 0,
        goalSupportsLiveTimer: () => false,
        stopGoalLiveTimer: noop,
        stopGoalLiveTimerFor: noop,
        registerGoalLiveTimer: noop,
        unregisterGoalLiveTimer: noop,
        syncGoalLiveTimer: noop,
        editableGoalStatuses: [],
        validGoalEditPayload: () => false,
        goalEditPendings: new Map(),
        goalEditDrafts: new Map(),
        goalEditReceiptRequests: new Map(),
        goalEditPollTimers: new Map(),
        goalEditPending: null,
        goalEditReceiptRequest: null,
        goalEditPollTimer: null,
        goalEditDraft: null,
        goalEditPendingFor: () => null,
        goalEditDraftFor: () => null,
        goalEditReceiptRequestFor: () => null,
        clearAllGoalEditState: noop,
        assignGoalEditPending: noop,
        setGoalEditDraftFor: noop,
        setGoalEditDraft: noop,
        setGoalEditReceiptRequestFor: noop,
        setGoalEditReceiptRequest: noop,
        setGoalEditPollTimerFor: noop,
        setGoalEditPollTimer: noop,
        setGoalEditPendingFor: noop,
        setGoalEditPending: noop,
        goalEditBaseline: () => null,
        sameGoalEditBaseline: () => true,
        fitGoalEditor: noop,
        updateGoalDurationView: noop,
        updateGoalLiveView: noop,
        setSelectedGoal: noop,
        goalComposerAction: () => "",
        goalSubmissionState: () => null,
        hydrateGoalComposerRecord: v => v,
        goalComposerRecoveries: new Map(),
        goalComposerPlaceholder: "",
        unfinishedGoal: () => null,
        goalCommandMatches: () => false,
        goalRecordThreadId: () => "",
        goalReceiptOutcome: () => null,
        goalComposerReceiptMessage: () => "",
      },
      "features/messages/message-edit.js": { cancelMessageEdit: noop, editingMessage: null },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/queue/queue.js": { applyQueueRead: noop },
      "features/queue/sent-display.js": { reconcileSentMessageDisplays: noop, settleSentMessageDisplays: noop },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        setEditingQueuedMessage: noop,
        getPaneEditingQueuedMessage: () => null,
        setPaneEditingQueuedMessage: noop,
        clearPaneEditingQueuedMessages: noop,
        editingQueuedPanesForEdit: () => [],
        queuedEdits: new Map(),
        queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]),
        queuedEditChecks: new Map(),
        queuedEditCheckVersion: 0,
        setQueuedEditCheckVersion: v => v,
        validQueuedMessageEdit: () => false,
        restoreQueuedEdits: noop,
        queuedEditFingerprint: async () => "",
        syncEditableMessageMetadata: noop,
        queueDrag: null,
        queueReorder: null,
        queueReorders: new Map(),
        setQueueDrag: noop,
        getQueueReorderFor: () => null,
        setQueueReorderFor: noop,
        clearQueueReorders: noop,
        setQueueReorder: noop,
        pendingSteer: null,
        setPendingSteer: noop,
        queuedActionBusy: new Set(),
        hasQueuedActionBusyForThread: () => false,
        sameQueueOrder: () => true,
        moveQueueItem: v => v,
        moveQueueDrag: noop,
        scrollQueueDrag: noop,
        queueSnapshotIsVersioned: () => false,
        queueMessageIdentity: () => "",
        queueSnapshotRemovedMessage: () => false,
        queueMessageText: () => "",
        queueMessageQuotes: () => [],
        queueMessageDisplayPrompt: () => "",
        queuedEditChain: () => [],
        queuedEditById: () => null,
        queuedEditContainsMessage: () => false,
        sanitizeQueuedEdit: v => v,
        queuedEditAttachmentKeys: () => [],
      },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        antigravityThreadId: () => false,
        anyBackendConnected: () => true,
        approvalsAllowed: () => true,
        backendAvailable: () => true,
        backendAvailableFor: () => true,
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => false,
        claudeThreadId: () => false,
        conversationBackend: () => "codex",
        isActiveThread: () => false,
        isAntigravity: () => false,
        isClaude: () => false,
        isComputerUseActive: () => false,
        isTransportConnected: () => true,
        normalizeRelatedView: () => null,
        panePollingEnabled: () => false,
        privateInputScope: () => "creation-device",
        queueCapability: () => true,
        serviceSideThread: () => false,
        sideThreadsEnabled: () => true,
        subagentsEnabled: () => true,
        syncAntigravityForkCapability: noop,
        syncAntigravityGoalCapability: noop,
        syncAntigravitySideCapability: noop,
        temporarySideThread: () => false,
        threadActionReadOnly: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
        threadOwnedElsewhere: () => false,
        threadReadOnly: () => false,
        threadReadOnlyApartFromOwnership: () => false,
        threadReadOnlyMessage: () => "",
        validRelatedThreadId: id => Boolean(id),
      },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop,
        stream: null,
        streamBackoff: 0,
        streamRetry: null,
      },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        availableSessionInstances: () => [],
        conversationInstanceId: () => "codex:local",
        creationLocationText: () => "",
        enabledInstanceIds: () => [],
        installedSessionInstances: () => [],
        migrateSessionInstances: noop,
        newChatBackendOptions: () => [],
        reportClaudeRecapDefaults: noop,
        sessionInstanceEnabled: () => true,
        sessionInstanceRequest: null,
        sessionInstances: [],
        sessionTypes: [],
        setSessionInstanceRequest: noop,
        setSessionInstances: noop,
        setSessionTypes: noop,
        threadInstanceConfirmed: () => true,
        threadLocation: () => "",
      },
      "features/session/related.js": {
        adoptRelatedMenu: noop,
        animateRelatedSessionExit: noop,
        applyRelatedSessionView: noop,
        applyRelatedThreadMetadata: noop,
        clearMissingThreadSelection: asyncNoop,
        closeRelatedSessionView: noop,
        createDesktopSideThread: noop,
        dismissSideCreation: noop,
        finishRelatedSessionExit: noop,
        handleSideThreadShortcut: noop,
        handleTransientHistoryPop: noop,
        isMissingThreadError: () => false,
        loadRelatedThreads: asyncNoop,
        normalizeRelatedSessionView: () => null,
        openRelatedSessionView: noop,
        openRelatedThread: asyncNoop,
        ownsRelatedOperation: () => false,
        prepareRelatedSessionExit: noop,
        relatedViewForThread: () => null,
        rememberTransientHistory: noop,
        renderRelatedOperationStatus: noop,
        requestSideCreationBack: noop,
        resetRelatedSessions: noop,
        restoreRelatedNavigation: noop,
        restoreRelatedOperations: noop,
        retireNativeSideThreads: asyncNoop,
        returnToParentSession: asyncNoop,
        runRelatedOperation: asyncNoop,
        scheduleRelatedOperationCheck: noop,
        scheduleRelatedSessionCheck: noop,
        showSideCreation: noop,
        sideThreadExpired: () => false,
        syncRelatedSessionLayout: noop,
        updateSideCreationStatus: noop,
      },
      "features/session/thread-cache.js": {
        applyCachedModelCatalog: noop,
        cacheDisplayData: asyncNoop,
        cachedModelCatalogs: new Map(),
        cachedReadingPosition: () => null,
        cachedThreadDisplay: () => null,
        captureModelCatalogRestoreState: () => ({}),
        clearCachedModelCatalogs: noop,
        clearReadViews: noop,
        currentThreadDisplay: () => mainState.thread,
        discardPersistentThreadDisplay: noop,
        hasPersistentModelCatalogReader: () => false,
        invalidateModelCatalog: noop,
        markCachedModelCatalogStale: noop,
        modelCatalogCacheKey: k => k,
        normalizeCachedModelCatalog: v => v,
        optionalCachedRead: async () => null,
        peekCachedModelCatalog: () => null,
        persistentThreadDisplayAllowed: () => false,
        readCachedInstanceModels: () => null,
        readCachedModelCatalog: async () => null,
        readGeneration: 0,
        readScope: null,
        readingPosition: () => null,
        readingPositionTimer: null,
        relatedMenuCache: { get: () => null, set: noop, delete: noop, clear: noop },
        rememberCachedModelCatalog: noop,
        rememberReadingPosition: noop,
        removeCachedModelCatalog: noop,
        restoreCachedModelCatalogEntry: noop,
        scheduleReadingPosition: noop,
        setReadGeneration: noop,
        setReadScope: noop,
        sidebarSnapshot: v => v,
        threadDisplayKey: id => id,
        threadDisplayReady: () => true,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
        validModelCatalogSnapshot: () => false,
        warmCachedModelCatalogs: noop,
        workspaceViewCache: { get: () => null, set: noop, delete: noop, clear: noop },
      },
      "features/session/side-panel.js": {
        requestSideComposerFocus: noop,
        syncRequestedSideInput: noop,
      },
      "features/session/thread-display.js": {
        rememberThreadDisplay: noop,
      },
      "features/shell-state.js": {
        closeMobileSidebar: noop,
        messagesWidthAnchor: null,
        sessionMenu: null,
        sessionTools: null,
        setMobileSidebarOpen: noop,
        showConversationPage: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop },
      "features/approval-state.js": { blockingRequestState: () => ({ generation: 0 }) },
      "features/sidebar/list-state.js": {
        clearSidebarHighlight: noop,
        expandSidebarProjectForThread: noop,
        setSidebarPendingSelect: noop,
      },
    },
    async loader => {
      const actionsMod = await loader.importModule("core/actions.js");
      actionsMod.registerActions({
        closeComposerMenus: noop,
        loadModels: asyncNoop,
        loadSidebar: asyncNoop,
        reloadThread: asyncNoop,
        renderApprovals: noop,
        renderMessages: noop,
        renderSidebar: noop,
        requireAuthentication: noop,
        scheduleMessages: noop,
        updateComposer: noop,
      });
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setPageLeaving(false);
      coreStateMod.setSession({ device: { id: "creation-device", createdAtMs: 1 }, capabilities: {} });
      coreStateMod.setSidebar({ threads: [], projects: [] });
      const { selectThread } = await loader.importModule("features/conversation/selection.js");
      await selectThread("other");
      assert.deepEqual(requests, ["排队编辑的最新内容"], "必须在普通草稿被排队编辑接替后取最终内容");
      await selectThread("other", { force: true });
      assert.equal(requests.length, 1, "强制补读当前会话也不能重置光标");
    },
    {
      globals: {
        document: { body: createFakeElement("body"), hidden: false, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop },
        location: new URL("https://remote.test/#thread=main"),
        history: { state: null, pushState: noop, replaceState: noop },
      },
    }
  );

  // 用户要求（2026-12-09）：不再跨端自动拉回服务端未提交排队编辑事务，也不抢占输入框焦点。
  for (const activeIsPrompt of [true, false]) {
    let refocusCount = 0;
    const fakePrompt = { value: "", focus() { assert.fail("自动恢复不能弹出手机键盘"); } };
    await withHarnessMocks(
      {
        "attachments.js": { attachmentsFromQueuedMessage: () => [] },
        "local-inputs.js": { isLocalInput: () => false },
        "ui/notice.js": { notice: noop },
        "ui/popup.js": { closePopup: noop },
        "core/actions.js": {
          closeComposerMenus: noop,
          mutate: () => { assert.fail("自动恢复只能恢复输入，不能写服务端队列或发送"); },
          updateComposer: noop,
        },
        "core/pane-registry.js": {
          getConversationPanesForThread: () => [],
          getMainConversationPane: () => null,
          getMainPaneAttachments: () => null,
          getMainPaneRef: () => fakePrompt,
          readMainComposerState: () => ({}),
          readMainSessionState: () => ({
            selectedId: "main",
            thread: { id: "main", queuedEdits: [{ editId: "unfinished-edit", messageId: "queued-original", state: "editing", originalText: "取回时原文" }] },
          }),
        },
        "core/state.js": { getBusy: () => false, getConnected: () => true, session: { device: { id: "device-a" } }, getStopping: () => false },
        "features/conversation/receipt-context.js": {
          beginReceiptActivity: noop,
          captureReceiptOwner: () => ({}),
          receiptActivityForThread: () => null,
        },
        "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
        "features/composer/draft-restore.js": { restoreDraft: noop },
        "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 16 },
        "features/composer/input-content.js": { queuedMessageInputDraft: () => ({}) },
        "features/composer/drafts.js": {
          inputDraftEmpty: () => true,
          normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
          persistQueuedEditDraft: noop,
          persistQueuedEdits: noop,
          recoveryGeneration: 0,
          snapshotDraft: () => ({ text: "", skills: [], attachments: [], goalMode: null }),
          storeDraft: noop,
          storedDraft: () => null,
        },
        "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
        "features/composer/prompt-optimization-state.js": {
          cancelPromptOptimizationForScope: noop,
          promptOptimizationScopeKey: () => "",
        },
        "features/composer/prompt-editor.js": {
          focusPromptEditor: noop,
          resizeComposerInput: noop,
          resizeEditorInput: noop,
        },
        "features/conversation/pending-state.js": { pending: null, reportMutationError: noop },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/quotes/model.js": { MAX_INLINE_QUOTES: 16, MAX_QUOTES: 16 },
        "features/queue/sent-display.js": { confirmedSendDisplayFor: () => null },
        "features/queue/state.js": {
          editingQueuedMessage: null,
          editingQueuedPanesForEdit: () => [],
          getPaneEditingQueuedMessage: () => null,
          hasQueuedActionBusyForThread: () => false,
          queuedActionBusy: new Set(),
          queuedEditById: () => null,
          queuedEdits: new Map(),
          setEditingQueuedMessage: noop,
          setPaneEditingQueuedMessage: noop,
          validQueuedMessageEdit: () => false,
        },
        "features/session/capabilities.js": {
          backendConnected: () => true,
          privateInputScope: () => "device-a",
          threadReadOnly: () => false,
        },
        "features/session/instances.js": {
          activeInstanceId: () => "codex:local",
          conversationInstanceId: () => "codex:local",
          sessionInstanceEnabled: () => true,
        },
        "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      },
      async loader => {
        const { restoreUnfinishedQueuedMessageEdit } = await loader.importModule("features/queue/queued-edit.js");
        assert.equal(restoreUnfinishedQueuedMessageEdit(), false);
        assert.equal(
          refocusCount,
          0,
          activeIsPrompt ? "不再跨端拉回排队编辑或触发额外焦点请求" : "焦点不在编辑区时同样不拉回排队编辑或抢焦点"
        );
      },
      {
        globals: {
          document: { activeElement: activeIsPrompt ? fakePrompt : {} },
          sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        },
      }
    );
  }

  // 真实执行 selection.js 的 startNewChat：统一走 canMainPaneTakeFocus + focusPromptEnd(..., { allowEmpty: true })，与切会话共用跨端焦点策略。
  for (const { focus, allowFocus, expectedCalls } of [
    { focus: true, allowFocus: true, expectedCalls: 1 },
    { focus: true, allowFocus: false, expectedCalls: 0 },
    { focus: false, allowFocus: true, expectedCalls: 0 },
  ]) {
    const focusCalls = [];
    const mainPromptNode = { id: "main-prompt", isConnected: true };
    const titleEl = { textContent: "" };
    const pathEl = { textContent: "" };
    const selectEls = {
      projectSelect: { value: "proj-1" },
      backendSelect: { value: "codex:local" },
      projectSelectSlot: { hidden: true },
      prompt: mainPromptNode,
    };
    await withHarnessMocks(
      {
        "ui/dom.js": {
          $: sel => (sel === "#thread-title" ? titleEl : sel === "#thread-path" ? pathEl : null),
          element: () => ({}),
          button: () => ({}),
        },
        "ui/popup.js": { ...popupStub, closePopup: noop },
        "ui/select.js": { ...(await import("../../assets/harness/ui/select.js")), setSelectValue: (el, v) => { if (el) el.value = v ?? ""; } },
        "core/pane-registry.js": {
          ...(await import("../../assets/harness/core/pane-registry.js")),
          canMainPaneTakeFocus: el => el === mainPromptNode && allowFocus,
          getMainPaneRef: name => selectEls[name] || null,
          getMainConversationPane: () => new Proxy({ rebind: noop }, { get: (t, p) => (p in t ? t[p] : noop) }),
          readMainSessionState: () => ({ selectedId: null, creating: false, selectionVersion: 1, thread: null }),
        },
        "features/composer/prompt-editor.js": {
          composerPrompt: () => mainPromptNode,
          focusPromptEditor: () => true,
          focusPromptEnd: (el, opts) => focusCalls.push({ el, opts }),
          promptPlainText: () => "",
          promptSelection: () => ({ start: 0, end: 0 }),
          setPromptSelection: noop,
          writePromptContent: noop,
          syncSelectedSkillsFromPrompt: noop,
          sameSkills: () => true,
          skillIdentity: s => String(s?.name || ""),
          skillNodeKey: s => String(s?.name || ""),
          skillVisibleName: s => String(s?.name || ""),
          resizeEditorInput: noop,
          serializeComposerPromptParts: () => ({ text: "" }),
          requestPromptEndFocus: noop,
          syncRequestedPromptEndFocus: noop,
          effortLabels: {},
          clampInlinePos: (_d, p) => p,
          createFileMentionChipElement: () => ({}),
          createInlineQuoteChipElement: () => ({}),
          createSkillChipElement: () => ({}),
          destroyProseMirrorPrompt: noop,
          getPromptPmView: () => null,
          insertPmFileMentionAtCaret: () => null,
          insertPmFileMentionAtRange: () => null,
          insertPmGoalAtSlash: () => false,
          insertPmInlineQuoteAtCaret: () => null,
          insertPmInlineQuoteAtRange: () => null,
          insertPmSkillAtSlash: () => null,
          mountProseMirrorPrompt: () => null,
          pastePmCodexSkills: () => false,
          pastePmInlineMentions: () => false,
          pmFileMentionNodeKey: () => "",
          pmInlineQuoteNodeKey: () => "",
          removePmInlineQuoteById: () => false,
          resolvePmDocRange: () => null,
          syncPmSkillMentions: noop,
          promptDomText: () => "",
          promptHasContent: () => false,
          promptSlashSnapshot: () => null,
          syncPromptEmptyClasses: noop,
          skillToken: () => "",
          promptTokenPlacements: () => [],
          promptSkillPlacements: () => [],
          promptFileMentionPlacements: () => [],
          promptSlashSegmentStart: () => 0,
          ensureScheduledPromptSpacing: noop,
          replacePromptRange: noop,
          invalidateEditorHeightCache: noop,
          resizeComposerInput: noop,
          serializePromptSelectionForClipboard: () => "",
          blurPromptForApproval: noop,
          syncPromptTrailingBreak: noop,
          promptBoundaryOffset: () => 0,
          resolvePromptSelectionRange: () => null,
          promptTokensBeforeBoundary: () => new Set(),
          forgetPromptCanonicalText: noop,
          restorePromptCanonicalContent: noop,
        },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setConnected(true);
        stateMod.setSession({ readOnly: false, device: { id: "d1", createdAtMs: 1 }, capabilities: {} });
        stateMod.setSidebar({ projects: [{ id: "proj-1", roots: ["E:/p1"] }] });
        const selectionMod = await loader.importModule("features/conversation/selection.js");
        await selectionMod.startNewChat("proj-1", { focus, closeSidebar: false });
      },
      {
        globals: {
          document: {
            querySelector: () => null,
            querySelectorAll: () => [],
            getElementById: () => null,
            head: { append: noop },
            createElement: () => ({ style: {}, setAttribute: noop }),
            addEventListener: noop,
            removeEventListener: noop,
            documentElement: { style: {} },
            hidden: false,
            activeElement: null,
          },
          window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true },
          requestAnimationFrame: () => 1,
          cancelAnimationFrame: noop,
          location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
          history: { state: {}, pushState: noop, replaceState: noop },
          EventSource: { OPEN: 1 },
          localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
          sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        },
      }
    );
    assert.equal(focusCalls.length, expectedCalls, `startNewChat({ focus: ${focus}, allowFocus: ${allowFocus} }) 焦点调用次数应准确匹配`);
    if (expectedCalls === 1) {
      assert.equal(focusCalls[0].el, mainPromptNode);
      assert.deepEqual(focusCalls[0].opts, { allowEmpty: true });
    }
  }
});


// 原生 ESM 夹具：真实加载 features/session/page-lifecycle.js 并调用 installPageLifecycle()，
// 通过分发真实 window blur/focus 与 document focusout/focusin/pointerdown 验证前后台焦点恢复。
async function composerFocusHarness({ initialSelection = { start: 4, end: 9 } } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const restores = [];
  const body = {}, root = {};
  const state = {
    selectedId: "main",
    selectionToken: "main-selection",
    session: { device: { id: "device", createdAtMs: 1 } },
    focusEffective: true,
    dialog: false,
    inert: false,
    promptOverride: null,
  };
  const documentMock = {
    activeElement: null,
    body,
    documentElement: { ...root, dataset: {} },
    hidden: false,
    focused: true,
    hasFocus() { return this.focused; },
    querySelector: () => (state.dialog ? {} : null),
    addEventListener: (type, action) => docListeners.set(type, action),
    removeEventListener: noop,
  };
  const windowMock = {
    addEventListener: (type, action) => winListeners.set(type, action),
    removeEventListener: noop,
  };
  const prompt = {
    isConnected: true,
    disabled: false,
    focusCalls: 0,
    contains: target => target === prompt,
    closest: sel => (sel === "[inert]" && state.inert ? {} : null),
    focus(options) {
      this.focusCalls++;
      this.focusOptions = options;
      if (state.focusEffective) documentMock.activeElement = this;
    },
  };
  documentMock.activeElement = prompt;

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/icons.js": { syncSessionActiveAnimations: noop },
      "ui/notice.js": { notice: noop },
      "core/actions.js": { selectThread: asyncNoop, showWelcome: noop },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        getMainPaneRef: ref => (ref === "prompt" ? (state.promptOverride || prompt) : null),
        notifySidePanesVisibilityChanged: noop,
        readMainSessionState: () => ({ selectedId: state.selectedId, selectionToken: state.selectionToken }),
      },
      "core/state.js": {
        getConnected: () => true,
        getPageLeaving: () => false,
        get session() { return state.session; },
        setPageLeaving: noop,
      },
      "features/approval-deck.js": { cancelAllQuestionAutoAdvance: noop },
      "features/approval-requests.js": { recoverQuestionReceipts: noop },
      "features/composer/claude-usage.js": { resetClaudeUsage: noop, syncClaudeUsage: noop },
      "features/composer/composer.js": { syncComposerMetrics: noop },
      "features/composer/metrics.js": { closeContextUsageTip: noop, resetComposerMetrics: noop },
      "features/composer/prompt-editor.js": {
        promptSelection: () => initialSelection,
        focusPromptEditor: (el, options = {}) => {
          el.focus({ preventScroll: true });
          if (options.requireActiveAfterFocus && documentMock.activeElement !== el) return false;
          if (options.selection) restores.push([el, options.selection.start, options.selection.end, options.selection]);
          return true;
        },
      },
      "features/composer/skill-catalog.js": { stopCatalogRefresh: noop },
      "features/composer/skills.js": { refreshCachedCatalogs: noop },
      "features/conversation/transcript.js": { flushPendingTranscriptPersists: noop, rememberTranscript: noop },
      "features/goal/state.js": { stopGoalLiveTimer: noop, syncGoalLiveTimer: noop },
      "features/goal/status.js": { resumePendingGoalEditReceipts: noop },
      "features/messages/activity-state.js": { stopActivityTimer: noop, syncActivityTimer: noop },
      "features/notifications.js": { drainPendingNotificationOpen: noop },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/session/capabilities.js": {
        isTransportConnected: () => true,
        normalizeRelatedView: () => null,
        privateInputScope: s => JSON.stringify(s?.device || null),
      },
      "features/session/connection-state.js": {
        cancelConnectionProbe: noop,
        cancelPendingNetworkProbeTimer: noop,
        connecting: false,
        connectionOfflinePending: false,
        connectionReconnecting: false,
        connectionWasReconnectingBeforeHide: false,
        initialAuthenticationRequired: false,
        isNativeAuthorityProtected: () => false,
        isNetworkOnline: () => true,
        networkAuthority: null,
        recordRuntimeDiagnostic: noop,
        setConnectionOfflinePending: noop,
        setConnectionWasReconnectingBeforeHide: noop,
        setNetworkAuthority: noop,
        setPendingNetworkProbeCancel: noop,
        setStreamRetry: noop,
        stream: null,
        streamRetry: null,
        syncNativeHoldOverride: noop,
        withRecoveryErrorSilence: fn => fn(),
      },
      "features/session/connection.js": {
        beginConnectionGrace: noop,
        clearConnectionGrace: noop,
        CONNECTION_FLUCTUATION_GRACE_MS: 6000,
        CONNECTION_OFFLINE_GRACE_MS: 4500,
        refreshConnectedSession: asyncNoop,
        setConnection: noop,
      },
      "features/session/lifecycle.js": {
        connect: asyncNoop,
        ensureStream: noop,
        probeConnectionRecovery: asyncNoop,
        rememberPageInputs: noop,
        retireForegroundReads: noop,
        scheduleFastRecoveryProbe: noop,
        startConnectionPoll: noop,
        stopConnectionPoll: noop,
        suspendPage: noop,
      },
      "features/session/login.js": { handleInitialConnectionError: noop, showConnectionRecovery: noop },
      "features/session/related-state.js": { relatedExitTransition: null, relatedHistoryKey: "related", relatedSessionView: null },
      "features/session/related.js": { scheduleRelatedOperationCheck: noop, scheduleRelatedSessionCheck: noop },
      "features/session/thread-cache.js": { rememberReadingPosition: noop },
      "features/shell-state.js": { sessionTools: null },
      "features/sidebar/list.js": {
        flushDeferredSidebarRender: noop,
        startClientUnreadBadgePolling: noop,
        stopClientUnreadBadgePolling: noop,
        syncClientUnreadBadge: noop,
      },
    },
    globals: {
      document: documentMock,
      window: windowMock,
      navigator: { onLine: true },
    },
  });

  const lifecycleMod = await loader.importModule("features/session/page-lifecycle.js");
  lifecycleMod.installPageLifecycle();
  activeCleanups.push(() => loader.dispose());

  const losePromptFirst = () => {
    documentMock.activeElement = body;
    docListeners.get("focusout")({ target: prompt, relatedTarget: null });
    winListeners.get("blur")();
  };

  return {
    state,
    document: documentMock,
    prompt,
    listeners: docListeners,
    winListeners,
    restores,
    rememberPromptFocus: () => winListeners.get("blur")(),
    restorePromptFocus: () => winListeners.get("focus")(),
    losePromptFirst,
  };
}


test("独立客户端切回前台时恢复编辑框焦点和光标，其他控件不抢焦点", async () => {
  const h = await composerFocusHarness({
    initialSelection: { start: 4, end: 4, startTokens: new Set(), endTokens: new Set() },
  });
  h.rememberPromptFocus();
  h.document.activeElement = null;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.prompt.focusOptions.preventScroll, true);
  assert.equal(h.restores.length, 1);
  assert.equal(h.restores[0][0], h.prompt);
  assert.equal(h.restores[0][1], 4);
  assert.equal(h.restores[0][2], 4);
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1, "focus 与 visible 连续触发不能重复恢复");
  h.document.activeElement = {};
  h.rememberPromptFocus();
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1, "后台前使用其他控件时不能抢走焦点");
  h.document.activeElement = h.prompt;
  h.rememberPromptFocus();
  h.document.focused = false;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1, "窗口尚未取得前台焦点时保留快照等待");
  h.document.focused = true;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 2);
  assert.equal(typeof h.winListeners.get("focus"), "function", "installPageLifecycle 须在 window 上注册 focus 事件以恢复编辑框焦点");
});


test("编辑框先于窗口失焦时仍保存原选区，切回后可以继续编辑和粘贴", async () => {
  const h = await composerFocusHarness();
  h.losePromptFirst();
  h.restorePromptFocus();
  assert.equal(h.document.activeElement, h.prompt);
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.restores[0][1], 4);
  assert.equal(h.restores[0][2], 9);
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1, "多个前台事件不能重复改写选区");
});


test("WebView 尚未拿到焦点或 focus 未生效时保留选区，实际成功后才结束恢复", async () => {
  const h = await composerFocusHarness();
  h.losePromptFirst();
  h.document.focused = false;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 0);
  h.document.focused = true;
  h.state.focusEffective = false;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.restores.length, 0);
  h.state.focusEffective = true;
  h.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 2);
  assert.equal(h.restores.length, 1);
});


test("切换会话、授权、弹窗、禁用及主动改变焦点后，旧编辑框快照不得抢焦点", async () => {
  for (const change of [
    h => { h.state.selectedId = "other"; },
    h => { h.state.selectionToken = "new-selection"; },
    h => { h.state.session.device.createdAtMs++; },
    h => { h.state.promptOverride = { ...h.prompt }; },
    h => { h.state.dialog = true; },
    h => { h.state.inert = true; },
    h => { h.prompt.disabled = true; },
    h => { h.document.activeElement = {}; },
    h => { h.listeners.get("focusin")({ target: {} }); },
    h => { h.listeners.get("pointerdown")({ target: {} }); },
    h => { h.listeners.get("focusout")({ target: h.prompt, relatedTarget: {} }); },
  ]) {
    const h = await composerFocusHarness();
    h.losePromptFirst();
    change(h);
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 0);
    assert.equal(h.restores.length, 0);
  }
});


test("编辑器被动刷新保留手动滚动位置，仅实际末尾输入时跟随底部", async () => {
  const input = {
    isConnected: true,
    style: {},
    value: "line\n",
    selectionStart: 5,
    selectionEnd: 5,
    scrollHeight: 240,
    scrollTop: 0,
  };
  let height = "";
  Object.defineProperty(input.style, "height", {
    get: () => height,
    set(value) { height = value; if (value === "auto") input.scrollTop = 0; },
  });
  const documentMock = { activeElement: input, documentElement: { style: {} } };

  await withHarnessMocks(
    {
      "platform.js": { getAndroidAppInfo: () => null, isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: noop },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => input,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getPageLeaving: () => false, session: null },
      "ui/dom.js": { $: () => null, element: createFakeElement },
      "ui/icons.js": { icon: () => createFakeElement("span") },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing: noop },
      "features/composer/skill-catalog.js": { goalComposerIcon: () => createFakeElement("span"), setSelectedSkills: noop },
      "features/goal/state.js": { setSelectedGoal: noop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
      "features/session/capabilities.js": { privateInputScope: () => "" },
    },
    async loader => {
      const { resizeEditorInput } = await loader.importModule("features/composer/prompt-editor.js");
      resizeEditorInput(input);
      assert.equal(input.style.height, "180px");
      assert.equal(input.style.overflowY, "auto");
      assert.equal(input.scrollTop, 0, "光标仍在末尾，手动滚到顶部后普通刷新不能拉回底部");
      input.scrollTop = 72; resizeEditorInput(input);
      assert.equal(input.scrollTop, 72, "重算高度可能临时重置滚动位置，普通刷新须恢复原位置");
      resizeEditorInput(input, { followEnd: true });
      assert.equal(input.scrollTop, 240, "末尾回车后跟随到最新内容底部");
      input.selectionStart = input.selectionEnd = 1; input.scrollTop = 72;
      resizeEditorInput(input, { followEnd: true });
      assert.equal(input.scrollTop, 72, "编辑中间内容不能强制跳到底部");
      input.selectionEnd = 5; resizeEditorInput(input, { followEnd: true });
      assert.equal(input.scrollTop, 72, "存在选区时不强制跳到底部");
      input.selectionStart = 5; documentMock.activeElement = null;
      resizeEditorInput(input, { followEnd: true });
      assert.equal(input.scrollTop, 72, "非当前编辑框不能因迟到输入回调跳到底部");
      input.selectionStart = input.selectionEnd = 5; input.scrollHeight = 80; resizeEditorInput(input);
      assert.equal(input.scrollTop, 0, "内容无需滚动时沿用原顶部位置");
    },
    {
      globals: {
        document: documentMock,
        getComputedStyle: () => ({ minHeight: "80", maxHeight: "180" }),
      },
    }
  );
});


// 轻量挂载真实 createSessionComposer，供测试 51（handleSessionPromptInput followEnd）与测试 53（optimizeBtn 彩色图标）复用。
async function mountLightweightSessionComposer() {
  const resizeCalls = [];
  let capturedOnInput = null;
  const host = createFakeElement("div", "composer-host");
  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    root: host,
    capabilities: { allowCreating: false, writable: true, queuedEdit: false, claudeUsage: false },
    state: {
      selectedId: "owned-thread",
      creating: false,
      thread: { id: "owned-thread", backend: "codex", status: { type: "idle" } },
      turns: new Map(),
      selectionVersion: 1,
    },
    refs: { composerHost: host, messages: createFakeElement("div", "messages") },
    isActiveThread: () => false,
    syncTabState: noop,
    sendMessage: asyncNoop,
    stopGeneration: asyncNoop,
  };
  const fakeWindow = {
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  const fakeDocument = {
    activeElement: null,
    body: createFakeElement("body"),
    documentElement: createFakeElement("html"),
    createElement: tag => {
      const el = createFakeElement(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 10000,
        createComposerAttachmentsController: () => new Proxy({
          snapshot: () => [],
          payload: () => [],
          imagesPayload: () => [],
          localInputsPayload: () => [],
          hasAttachments: () => false,
          isLoading: () => false,
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          count: () => 0,
          render: noop,
          clear: noop,
          restore: noop,
          addFiles: asyncNoop,
          addPasteItems: asyncNoop,
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "background-tasks.js": { normalizeBackgroundTasks: () => [] },
      "channels.js": {
        WORKSPACE_READ_ENDPOINT_BY_PATH: {},
        activateRemoteChannels: noop,
        prepareRemoteTunnelAccess: asyncNoop,
        raceRemoteRead: asyncNoop,
        requestReadOverWs: asyncNoop,
        requestRemote: asyncNoop,
        validateRemoteReceipt: v => v,
      },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "permissions.js": { permissionOptions: () => [] },
      "platform.js": { getAndroidAppInfo: () => null, isAndroidContainer: () => false },
      "session-files.js": { createWorkspaceBranch: () => createFakeElement("span") },
      "core/actions.js": { loadModels: asyncNoop, requireAuthentication: noop },
      "features/api.js": { api: asyncNoop, promoteReadPriority: noop },
      "core/pane-registry.js": createPaneRegistryMock(pane, () => pane.state),
      "core/state.js": {
        getConnected: () => true,
        getPageLeaving: () => false,
        session: { device: { id: "dev-1" }, capabilities: {} },
        getSidebar: () => ({ threads: [], projects: [] }),
      },
      "core/util.js": { randomId: () => "rid-1" },
      "ui/button.js": {
        createButton: ({ label = "", className = "", onClick } = {}) => {
          const b = createFakeElement("button", className, label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/clipboard.js": { copyRichContent: asyncNoop, copyText: asyncNoop },
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls, text) => createFakeElement(tag, cls, text),
        button: (text, label, onClick, cls) => {
          const b = createFakeElement("button", cls, text);
          if (label) b.setAttribute("aria-label", label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup: noop,
        closeAppMenus: noop,
        closePopup: noop,
        contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
        fitPopup: noop,
        hasPendingPopup: () => false,
        isKeyboardContextMenuEvent: () => false,
        openDeferredPopup: noop,
        openPopup: noop,
        pendingPopup: null,
        registerAppMenuCloser: noop,
        registerSelectCommitter: noop,
        renderPopup: noop,
        resolveContextMenuPopupOptions: () => ({}),
        setActivePopup: noop,
        togglePopup: noop,
      },
      "ui/select.js": { selectControl: () => createFakeElement("div"), setSelectOptions: noop, setSelectValue: noop },
      "ui/tooltip.js": {
        composerTooltips: { update: noop, clearContent: noop, reposition: noop },
        installComposerTooltips: () => ({ update: noop, clearContent: noop, reposition: noop }),
        setComposerTooltips: noop,
      },
      "features/approval-deck.js": {
        cancelQuestionAutoAdvance: noop,
        closeApprovalDeckOverlays: noop,
        expandComposerForApprovalEditing: noop,
        getApprovalPanelMode: () => "card",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: noop,
        setApprovalPanelMode: noop,
      },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionQueueSendReason: () => "",
        currentCompaction: () => ({ state: "idle" }),
      },
      "features/conversation/receipt-context.js": {
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
      },
      "features/conversation/session-model.js": {
        isSessionMissing: () => false,
        resolveSessionComposerMode: () => "idle",
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => false,
        goalComposerPlaceholder: () => "",
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/media-state.js": { openImagePreview: noop },
      "features/messages/message-edit.js": { editingMessage: null, queuedEditSubmittingAction: () => null },
      "features/queue/queued-edit.js": {
        maybeEditLastQueuedMessageFromKeydown: () => false,
        undoQueuedMessageEdit: asyncNoop,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        setPaneEditingQueuedMessage: noop,
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCommandSupported: () => false,
      },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => false,
        conversationBackend: () => "codex",
        privateInputScope: () => "dev-1",
        queueCapability: () => true,
        threadReadOnly: () => false,
        threadReadOnlyMessage: () => "",
      },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop,
        recordRuntimeDiagnostic: noop,
        stream: null,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/related.js": { sideThreadExpired: () => false },
      "features/session/thread-cache.js": { currentThreadDisplay: () => pane.state.thread },
      "features/shell-state.js": {
        composerScroll: null,
        sessionMenu: null,
        sessionTools: null,
        setComposerScroll: noop,
        setSessionMenu: noop,
        setSessionTools: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ sync: noop, dispose: noop }) },
      "features/composer/composer.js": {
        mountComposerScroll: () => ({ expand: noop, collapse: noop, dispose: noop }),
        syncComposerMetrics: noop,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { sendShortcut: "enter", sessionSendMode: "queue" },
        subscribeSharedSettings: () => noop,
      },
      "features/composer/creation-state.js": { creationInstanceId: "", creationProject: "" },
      "features/composer/drafts.js": { newDraftKey: () => "new" },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 16,
        normalizeFileMentionPath: v => v,
        parseFileMentionPath: v => ({ path: v }),
      },
      "features/composer/metrics.js": {
        mountContextUsageFor: () => noop,
        resetComposerMetrics: noop,
        updateContextUsageFor: noop,
      },
      "features/composer/model-catalog.js": {
        claudePendingSetting: () => null,
        modelForId: () => null,
        readModelCatalogForInstance: () => null,
      },
      "features/composer/model-choice.js": { currentEffort: () => "", currentModelId: () => "" },
      "features/composer/new-chat.js": { changeCreationBackend: asyncNoop, changeCreationProject: asyncNoop },
      "features/composer/options-state.js": {
        defaultModelEffort: () => "",
        modelDefaults: {},
        modelLoadError: "",
        models: [],
        modelsLoadedAt: 0,
        modelsPromise: null,
        modelChoiceVersion: 0,
        modelsScope: "",
      },
      "features/composer/permissions.js": {
        applyPermissionMode: asyncNoop,
        changeComposerPermissions: asyncNoop,
        currentPermissionMode: () => "default",
        isPermissionWritePending: () => false,
        loadInstancePermissionCatalog: asyncNoop,
        permissionModeLabel: () => "",
      },
      "features/composer/prompt-edit-history.js": {
        configurePromptEditor: (_prompt, opts) => { capturedOnInput = opts?.onInput || null; },
      },
      "features/composer/prompt-editor.js": {
        blurPromptForApproval: noop,
        clampInlinePos: v => v,
        composerPrompt: () => null,
        destroyProseMirrorPrompt: noop,
        focusPromptEditor: () => true,
        focusPromptEnd: () => true,
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: noop,
        insertPmInlineQuoteAtCaret: noop,
        pastePmCodexSkills: noop,
        pastePmInlineMentions: noop,
        promptHasContent: () => false,
        promptPlainText: () => "",
        promptSelection: () => ({ start: 0, end: 0 }),
        removePmInlineQuoteById: noop,
        resizeEditorInput: (_el, opts) => resizeCalls.push(opts),
        resolvePromptSelectionRange: () => ({ start: 0, end: 0 }),
        serializePromptSelectionForClipboard: () => "",
        setPromptSelection: noop,
        skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
        syncPromptEmptyClasses: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/prompt-optimization-state.js": {
        currentOptimizationForScope: () => null,
        optimizationReadOnly: () => false,
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => new Proxy({
          getScheduleDialog: () => null,
          loadScheduledMessages: asyncNoop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => new Proxy({
          finishComposedSlashSelection: () => false,
          finishComposedAtSelection: () => false,
          handleSlashKeydown: () => false,
          handleAtKeydown: () => false,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => new Proxy({
          rememberDraft: noop,
          restoreDraft: noop,
          draftSnapshot: () => ({ text: "", skills: [], attachments: [], goalMode: null }),
          currentPendingReceipt: () => null,
          hasPendingReceipt: () => false,
          goalComposerReason: () => "",
          triggerCompaction: asyncNoop,
          activateOptimization: asyncNoop,
          evaluateActionGuards: () => ({}),
          sendMessage: asyncNoop,
          stopGeneration: asyncNoop,
          dispose: noop,
        }, { get: (target, prop) => (prop in target ? target[prop] : noop) }),
      },
      "features/composer/skill-catalog.js": {
        catalogNeedsRefresh: () => false,
        globalSkillChoices: [],
        skillCatalogs: new Map(),
        skillChoices: [],
        skillScopeKey: v => String(v || ""),
      },
      "features/composer/warm.js": { warmSessionOnInput: noop },
      "features/quotes/render.js": {
        closeQuotePreviewPopover: noop,
        locateQuoteTarget: asyncNoop,
        openQuotePreviewPopover: noop,
        renderComposerQuotesBar: noop,
        renderMessageQuotesBar: noop,
      },
    },
    globals: {
      document: fakeDocument,
      window: fakeWindow,
      navigator: { platform: "Win32", userAgent: "Mozilla/5.0" },
    },
  });

  const composerMod = await loader.importModule("features/composer/session-composer.js");
  const instance = composerMod.createSessionComposer(pane, pane.capabilities);
  activeCleanups.push(() => {
    instance?.dispose?.();
    loader.dispose();
  });

  return { instance, host, resizeCalls, getOnInput: () => capturedOnInput };
}


test("普通输入、换行、粘贴和输入法允许跟随末尾，撤销重做保留恢复的阅读位置", async () => {
  const { resizeCalls, getOnInput } = await mountLightweightSessionComposer();
  const handlePromptInput = getOnInput();
  assert.equal(typeof handlePromptInput, "function", "createSessionComposer 必须向 prompt-editor 注册真实的 handleSessionPromptInput");

  for (const event of [
    { inputType: "insertText" },
    { inputType: "insertParagraph" },
    { key: "Enter" },
    { type: "paste" },
    { inputType: "insertCompositionText", isComposing: true },
    { type: "compositionend" },
    { inputType: "historyUndo" },
    { inputType: "historyRedo" },
  ]) {
    resizeCalls.length = 0;
    handlePromptInput(event);
    assert.equal(
      resizeCalls.at(-1)?.followEnd,
      !["historyUndo", "historyRedo"].includes(event.inputType),
      `跟随请求须区分实际编辑与恢复历史：${JSON.stringify(event)}`
    );
  }
});


test("会话编辑区 ProseMirror 单源文档模型：剪切、清空、跨原子删标签不复活、多行尾换行与历史撤销均由规范文档驱动", async () => {
  await withHarnessMocks(
    {
      "ui/dom.js": { element: createFakeElement },
      "ui/icons.js": { icon: () => createFakeElement("span") },
      "features/composer/skill-catalog.js": { goalComposerIcon: () => createFakeElement("span") },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "10:00" },
    },
    async loader => {
      const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");

      const makeState = (text, skills = [], goalMode = false, scheduledAt = null) => {
        const doc = pmMod.buildDocFromParts(text, skills, goalMode, scheduledAt);
        return pmVendor.EditorState.create({
          doc,
          plugins: [pmVendor.history({ depth: 100, newGroupDelay: 0 })],
        });
      };

      // 1) 删除部分内容保留剩余正文，且单步 prosemirror-history 可精准撤销/重做。
      let st = makeState("Hello world");
      st = st.apply(st.tr.delete(7, 12).setMeta("inputType", "deleteByCut"));
      assert.equal(pmMod.docToPlainText(st.doc), "Hello ", "剪切后文档纯文本应为剩余内容");
      let nextState = st;
      assert.equal(pmVendor.undo(st, tr => { nextState = st.apply(tr); }), true, "剪切后必须支持撤销");
      assert.equal(pmMod.docToPlainText(nextState.doc), "Hello world", "撤销后应完整恢复原文本");

      // 2) 全选删除多行内容后文档彻底清空。
      st = makeState("第一行\n第二行");
      st = st.apply(st.tr.delete(1, st.doc.content.size - 1));
      assert.equal(pmMod.docToPlainText(st.doc), "", "全选删除后编辑区纯文本应为空");

      // 3) 跨目标/定时/Skill 原子节点剪切后，extractStateFromDoc 不得复活已删标签。
      const skill = { name: "demo-skill", path: "/skills/demo/SKILL.md", _offset: 0 };
      st = makeState("alpha beta", [skill], true, null);
      const beforeCut = pmMod.extractStateFromDoc(st.doc);
      assert.equal(beforeCut.hasGoal, true);
      assert.equal(beforeCut.skills.length, 1);
      // 删掉 goalBadge(1..2) + skillMention(2..3) + "alpha "(3..9)，仅留 "beta"
      st = st.apply(st.tr.delete(1, 9));
      const afterGoalCut = pmMod.extractStateFromDoc(st.doc);
      assert.equal(afterGoalCut.text, "beta", "跨目标与 Skill 剪切后应保留剩余文本");
      assert.equal(afterGoalCut.hasGoal, false, "被剪掉的目标标签不得复活");
      assert.deepEqual([...afterGoalCut.skills], [], "被剪掉的内联 Skill 不得复活");

      st = makeState(" scheduled text", [], false, RealDate.now() + 60_000);
      // 删掉 scheduledBadge(1..2) + " scheduled "(2..13)，仅留 "text"
      st = st.apply(st.tr.delete(1, 13));
      const afterScheduledCut = pmMod.extractStateFromDoc(st.doc);
      assert.equal(afterScheduledCut.text, "text");
      assert.equal(afterScheduledCut.scheduledAtMs, null, "被剪掉的定时标签不得复活");

      // 4) 仅剩目标标签而正文被删空时应标记 goal-only；删除次行留下末尾换行时以两段落自然表达，无需 <br data-prompt-tail>。
      const classState = new Set();
      const fakePrompt = {
        classList: {
          toggle(name, force) {
            if (force) classState.add(name); else classState.delete(name);
            return Boolean(force);
          },
          contains: name => classState.has(name),
        },
      };
      st = makeState("body", [], true, null);
      st = st.apply(st.tr.delete(2, 6));
      pmMod.syncPromptEmptyClasses(fakePrompt, st.doc);
      assert.equal(fakePrompt.classList.contains("goal-only"), true, "剪空正文仅剩目标标签时应进入 goal-only 状态");
      assert.equal(fakePrompt.classList.contains("is-empty"), false);

      st = makeState("line1\nline2");
      st = st.apply(st.tr.delete(8, 13));
      assert.equal(pmMod.docToPlainText(st.doc), "line1\n", "删去次行内容后两段落文档应自然表达末尾换行");
      assert.equal(st.doc.childCount, 2);

      // 5) 多行纯文本切片替换直接更新单源文档，不依赖旁路规范文本缓存。
      st = makeState("old");
      st = st.apply(st.tr.replaceRange(4, 4, pmMod.buildPlainTextSlice("+pasted\nnext")));
      assert.equal(pmMod.docToPlainText(st.doc), "old+pasted\nnext");
    }
  );

  // 6) 真实调用 prompt-editor.js：切换 ProseMirror 后写入/读取/替换均不建立旁路 _elvesCanonicalText 缓存
  await withHarnessMocks(
    {},
    async loader => {
      const promptEditorMod = await loader.importModule("features/composer/prompt-editor.js");
      const mockPrompt = {
        value: "",
        textContent: "",
        innerHTML: "",
        childNodes: [],
        dataset: {},
        style: {},
        classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
        replaceChildren: noop,
      };
      promptEditorMod.writePromptContent(mockPrompt, "line1\nline2", [], null, null);
      assert.equal(Object.prototype.hasOwnProperty.call(mockPrompt, "_elvesCanonicalText"), false, "writePromptContent 不得写入旁路 _elvesCanonicalText 缓存");
      assert.equal("forgetPromptCanonicalText" in promptEditorMod, false, "历史空壳函数 forgetPromptCanonicalText 须已删除");
      assert.equal("restorePromptCanonicalContent" in promptEditorMod, false, "历史空壳函数 restorePromptCanonicalContent 须已删除");
      assert.equal(mockPrompt._elvesCanonicalText, undefined, "切换 ProseMirror 后不得保留旁路 _elvesCanonicalText 缓存");
    },
    {
      globals: {
        document: { documentElement: { style: {} }, createElement: () => ({ style: {} }), querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true },
      },
    }
  );
});


test("编辑区加号保持正常前景色和交互背景，提示词优化始终使用同一个彩色图标", async () => {
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".composer-add-button", "color", "var(--text)", { media: null }));
  assert.ok(css.hasDeclaration(".prompt-optimize-button", "color", "var(--text)", { media: null }));
  assert.ok(
    css.hasDeclaration(".slash-command-option .slash-command-icon", "color", "var(--text)", { media: null }),
    "未选中的 / 命令图标应使用正文前景色",
  );
  assert.ok(css.hasDeclaration(
    ".composer-toolbar .composer-add-button:is(:focus-visible, :active, [aria-expanded=true])",
    "background",
    /^var\(--composer-hover,\s*var\(--hover\)\)$/,
  ));
  assert.ok(css.hasDeclaration(
    ".composer-toolbar .composer-add-button:hover:not(:disabled)",
    "background",
    /^var\(--composer-hover,\s*var\(--hover\)\)$/,
  ));
  assert.ok(css.hasDeclaration(".composer-add-button:active:not(:disabled)", "opacity", "1"));

  const { host } = await mountLightweightSessionComposer();
  const optimizeBtn = host.querySelector(".prompt-optimize-button");
  assert.ok(optimizeBtn, "session-composer 必须渲染提示词优化按钮");
  assert.equal(optimizeBtn.children.length, 1, "工具栏只创建彩色图标，不保留完成态单色替代图标");
  assert.equal(optimizeBtn.children[0].className, "prompt-optimize-emoji");
  assert.equal(optimizeBtn.children[0].textContent, "\u2728\uFE0F");

  assert.equal(
    css.findRules(/\.prompt-optimize-button\[data-state=optimized\]/)
      .some(rule => rule.declarations.some(d => d.prop === "display" && d.value === "none")),
    false,
  );
  assert.ok(css.hasDeclaration(
    ".prompt-optimize-emoji",
    "font-family",
    /"Segoe UI Emoji",\s*"Apple Color Emoji",\s*"Noto Color Emoji"/,
  ));
});


// 原生 ESM 夹具：真实加载 features/composer/session-menu-controller.js + skills.js + skill-catalog.js + skill-context.js，
// 完整测试 Claude 斜杠菜单渲染、搜索、键盘导航、提示词优化命令、滚动位置保留及 Skill 目录缓存与指数退避。
async function claudeSlashMenuHarness() {
  const calls = [], writes = [];
  let activatedCount = 0, rememberDraftCount = 0;

  const prompt = createFakeElement("textarea");
  prompt.value = "/";
  prompt.selectionStart = 1;
  prompt.selectionEnd = 1;
  prompt.setRangeText = (replacement, start = prompt.selectionStart, end = prompt.selectionEnd, selectionMode = "preserve") => {
    const value = String(prompt.value ?? "");
    const first = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), value.length);
    const last = Math.min(Math.max(first, Number.isFinite(end) ? end : first), value.length);
    const text = String(replacement ?? "");
    prompt.value = `${value.slice(0, first)}${text}${value.slice(last)}`;
    if (selectionMode === "end") {
      const caret = first + text.length;
      prompt.selectionStart = caret;
      prompt.selectionEnd = caret;
    } else if (selectionMode === "start") {
      prompt.selectionStart = first;
      prompt.selectionEnd = first;
    } else if (selectionMode === "select") {
      prompt.selectionStart = first;
      prompt.selectionEnd = first + text.length;
    }
  };
  const menu = createFakeElement("div", "skill-menu");
  menu.id = "skill-menu";
  menu.hidden = true;
  const modelMenu = createFakeElement("div", "model-menu");
  modelMenu.hidden = true;
  const fileMentionMenu = createFakeElement("div", "file-mention-menu");
  fileMentionMenu.hidden = true;
  const optimize = createFakeElement("button", "prompt-optimize-button");
  optimize.id = "prompt-optimize";
  optimize.disabled = false;
  const addBtn = createFakeElement("button", "composer-add-button");
  const modelBtn = createFakeElement("button", "model-btn");
  const contextInfoBtn = createFakeElement("button");
  const project = createFakeElement("select");
  project.value = "project-a";

  const state = {
    selectedId: null,
    creating: true,
    selectionVersion: 1,
    thread: null,
    creationBackend: "claude",
    creationInstanceId: "claude:wsl:test",
    modelsScope: "claude:wsl:test",
    modelDefaults: { nativeCapabilities: { compact: true, goal: true } },
    session: {
      device: { id: "device-a", createdAtMs: 1 },
      capabilities: { compact: true },
    },
    connected: true,
    pageLeaving: false,
    sidebar: {
      projects: [{ id: "project-a", name: "项目 A", roots: ["/workspace/project-a"] }],
      threads: [],
    },
    composerState: {
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      selectedGoal: null,
      selectedScheduledAt: null,
    },
  };

  const documentMock = {
    activeElement: prompt,
    hidden: false,
    body: createFakeElement("body"),
    documentElement: createFakeElement("html"),
    createElement: tag => {
      const el = createFakeElement(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    addEventListener: noop,
    removeEventListener: noop,
  };
  const windowMock = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  const readCache = {
    get: async () => null,
    put: async (scope, kind, key, value) => { writes.push([kind, key, value, scope]); },
    remove: asyncNoop,
  };

  let skillsMod = null;
  let skillCatalogMod = null;
  let skillContextMod = null;
  let menuController = null;

  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    state: {
      get selectedId() { return state.selectedId; },
      get creating() { return state.creating; },
      get thread() { return state.thread; },
      get selectionVersion() { return state.selectionVersion; },
    },
    composer: { state: state.composerState },
    isActiveThread: () => false,
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 16 * 1024,
        attachmentsFromQueuedMessage: async () => [],
        attachmentsFromRemoteImages: () => [],
        bindMediaPreviewDismiss: noop,
        bindMessageVideos: noop,
        closeActiveMediaPreviews: noop,
        composerLocalInputsSupported: () => true,
        createComposerAttachmentsController: () => ({}),
        fitMediaPreview: noop,
        loadAttachmentThumbnail: noop,
        mediaPreviewContainsPoint: () => false,
        openVideoPreview: noop,
        renderMessageFileAttachment: noop,
        renderQueuedMessageAttachments: noop,
        retryOriginalImage: noop,
        safeInlineImageSource: v => v,
        setVideoPreviewObserver: noop,
        videoPreviewMarkup: () => "",
      },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "core/overlay-coordinator.js": {
        closeOverlaysForOwner: noop,
        pathContainsNode: () => false,
        registerOverlay: () => noop,
      },
      "core/pane-registry.js": createPaneRegistryMock(
        pane,
        () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          selectionVersion: state.selectionVersion,
          thread: state.thread,
        }),
        {
          getMainPaneRef: ref => (ref === "projectSelect" ? project : ref === "prompt" ? prompt : null),
          notifyAllPanesSkillsUpdated: () => menuController?.onSkillsUpdated?.(),
          readMainComposerState: () => state.composerState,
        }
      ),
      "core/stores.js": {
        readCache,
        recoveryStore: { observe: async () => ({ owner: null, generation: null }), activate: asyncNoop, put: asyncNoop, remove: asyncNoop, list: async () => [], listMany: async () => [], clear: asyncNoop },
        transcriptCache: { put: noop, get: () => null, takeView: () => null, remove: noop, clear: noop },
      },
      "core/util.js": { randomId: () => "rid-1" },
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker: noop },
      "ui/dom.js": {
        $: sel => (sel === "#project-select" ? project : sel === "#prompt" ? prompt : null),
        element: (tag, cls, text) => createFakeElement(tag, cls, text),
        button: (t, _l, fn, c) => { const b = createFakeElement("button", c, t); b.onclick = fn || null; return b; },
      },
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/menu-parts.js": {
        MODEL_MENU_MIN_WIDTH: 250,
        MODEL_MENU_MAX_WIDTH: 350,
        COMPACT_CONTEXT_MENU_MIN_WIDTH: 112,
        MENU_EXIT_DURATION_MS: 120,
        flushClosingMenus: noop,
        dismissMenuNode: (_n, opts) => opts?.onFinish?.(),
        configureModelMenuWidth: noop,
        createMenuSurface: (cls = "") => createFakeElement("div", cls),
        createMenuDescription: (text, cls = "") => createFakeElement("small", cls, text),
        createMenuTitle: (text, cls = "") => createFakeElement("div", cls, text),
        createMenuGroupLabel: (text, cls = "") => createFakeElement("div", cls, text),
        createMenuSeparator: (cls = "") => createFakeElement("hr", cls),
        shouldShowMenuSearch: () => false,
        createMenuSearch: () => ({ root: createFakeElement("div"), input: createFakeElement("input"), dispose: noop }),
        createMenuButton: ({ label, action, className = "" }) => {
          const b = createFakeElement("button", className, label);
          b.onclick = action || null;
          return b;
        },
        createMenuHelp: ({ label, className = "" }) => createFakeElement("a", className, label),
        createMenuEmpty: (text, cls) => createFakeElement("div", cls, text),
        createMenuGroup: (title, cls) => {
          const g = createFakeElement("div", cls);
          if (title) g.dataset.title = title;
          return g;
        },
        createMenuItem: ({ label, description, renderIcon, className, action, disabled = false }) => {
          const item = createFakeElement("button", className);
          item.disabled = disabled;
          if (typeof renderIcon === "function") item.append(renderIcon());
          const body = createFakeElement("span", "menu-body");
          body.append(createFakeElement("strong", "menu-label", label));
          if (description) body.append(createFakeElement("span", "menu-description", description));
          item.append(body);
          item.onclick = () => { if (!item.disabled) action?.(); };
          return item;
        },
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": popupStub,
      "features/api.js": {
        api: (path, payload) => {
          const req = { ...deferred(), path, payload };
          calls.push(req);
          return req.promise;
        },
        promoteReadPriority: noop,
      },
      "features/composer/claude-usage.js": { closeClaudeUsageTip: noop, claudeUsageState: { tip: null } },
      "features/composer/composer-menus.js": { fitComposerMenu: noop },
      "features/composer/metrics.js": {
        closeContextUsageTip: noop,
        compactUsageDescription: () => "",
        composerMetricNumber: noop,
        composerMetricsCacheCountdown: () => null,
        composerMetricsCompact: () => "",
        composerMetricsContext: () => null,
        composerMetricsDetail: () => null,
        composerMetricsDuration: () => "",
        composerMetricsHasTurn: () => false,
        composerMetricsLatestTurn: () => null,
        composerMetricsNumber: () => false,
        composerMetricsState: null,
        composerMetricsTimingSummary: () => ({ timingData: [], details: [], modelDurationDetail: null }),
        composerMetricsTurnDuration: () => null,
        composerMetricsTurnTimings: () => ({ tool: null, compaction: null }),
        composerRequestDuration: () => null,
        composerRequestDurationDetail: () => null,
        contextUsage: () => null,
        contextUsageTip: null,
        fitComposerMetrics: noop,
        fitContextUsageTip: noop,
        mountContextUsage: noop,
        mountContextUsageFor: () => noop,
        normalizeComposerMetrics: () => null,
        renderComposerMetrics: noop,
        resetComposerMetrics: noop,
        setComposerMetricsState: noop,
        tokenCount: () => "",
        updateContextUsage: noop,
        updateContextUsageFor: noop,
      },
      "features/composer/model-catalog.js": {
        claudePendingSetting: () => null,
        modelContext: () => ({ scope: state.modelsScope }),
        modelContextKey: () => state.modelsScope,
        modelForId: () => null,
        modelIdentityMatches: () => false,
        readModelCatalogForInstance: () => ({ defaults: state.modelDefaults }),
        reconcileRemoteFastPreference: noop,
        rememberRemoteFastPreference: noop,
        syncBackendModels: noop,
      },
      "features/composer/model-choice.js": {
        applyModelChoice: noop,
        effortLabel: v => String(v || ""),
        modelOptionsFor: () => [],
      },
      "features/composer/prompt-editor.js": {
        applyPromptContent: noop,
        blurPromptForApproval: noop,
        clampInlinePos: v => v,
        composerPrompt: () => prompt,
        createFileMentionChipElement: noop,
        createInlineQuoteChipElement: noop,
        createSkillChipElement: noop,
        destroyProseMirrorPrompt: noop,
        effortLabels: {},
        ensureScheduledPromptSpacing: noop,
        focusPromptEditor: () => true,
        focusPromptEnd: () => true,
        getPromptPmView: () => null,
        insertPmFileMentionAtCaret: noop,
        insertPmFileMentionAtRange: () => null,
        insertPmGoalAtSlash: () => false,
        insertPmInlineQuoteAtCaret: noop,
        insertPmInlineQuoteAtRange: noop,
        insertPmSkillAtSlash: () => false,
        invalidateEditorHeightCache: noop,
        pastePmCodexSkills: noop,
        pastePmInlineMentions: noop,
        promptBoundaryOffset: () => 0,
        promptDomText: el => el?.value || "",
        promptFileMentionPlacements: () => [],
        promptHasContent: el => Boolean(el?.value),
        promptPlainText: el => el.value,
        promptSelection: el => ({ start: el.selectionStart, end: el.selectionEnd }),
        promptSkillPlacements: () => [],
        promptSlashSegmentStart: () => 0,
        promptSlashSnapshot: el => (!el ? null : {
          value: String(el.value ?? ""),
          selectionStart: el.selectionStart,
          selectionEnd: el.selectionEnd,
          collapsed: el.selectionStart === el.selectionEnd,
          minStart: 0,
          tokenOffsets: null,
          selection: null,
        }),
        promptTokenPlacements: () => [],
        promptTokensBeforeBoundary: () => 0,
        removePmInlineQuoteById: noop,
        replacePromptRange: (el, replacement, start, end, selectionMode = "end") => {
          el?.setRangeText?.(replacement, start, end, selectionMode);
        },
        requestPromptEndFocus: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
        resolvePromptSelectionRange: () => ({ start: 0, end: 0 }),
        sameSkills: (left, right) => JSON.stringify((left || []).map(s => `${s?.name}\0${s?.path}`)) === JSON.stringify((right || []).map(s => `${s?.name}\0${s?.path}`)),
        serializeComposerPromptParts: () => "",
        serializePromptSelectionForClipboard: () => "",
        setPromptSelection: (el, start, end) => { el.selectionStart = start; el.selectionEnd = end; },
        skillIdentity: s => `${s.name}\0${s.path}`,
        skillNodeKey: s => `${s.name}\0${s.path}`,
        skillToken: noop,
        skillVisibleName: s => s.displayName || s.name,
        syncPmSkillMentions: () => false,
        syncPromptEmptyClasses: noop,
        syncPromptTrailingBreak: noop,
        syncRequestedPromptEndFocus: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (el, text) => { el.value = text; },
      },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: noop,
        captureReceiptOwner: () => ({}),
        clearReceiptActivity: noop,
        clearStoredReceipts: noop,
        goalReceiptStorageKey: "elves-goal-composer-recoveries",
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptBelongsHere: () => true,
        receiptInView: () => true,
        receiptNotice: noop,
        receiptOwnerKey: () => "",
        receiptStorageKey: "elves-pending",
        receiptSurface: "main",
        receiptSurfaceForLocation: () => "main",
        syncReceiptActivity: noop,
        syncReceiptNotices: noop,
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => false,
        goalCommandMatches: () => false,
        goalComposerAction: () => false,
        goalComposerPlaceholder: "",
        goalComposerRecoveries: new Map(),
        setSelectedGoal: noop,
        unfinishedGoal: () => null,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCompactMenuVisible: () => state.modelDefaults?.nativeCapabilities?.compact !== false,
        claudeCommandSupported: name => state.modelDefaults?.nativeCapabilities?.[name] !== false,
      },
      "features/session/capabilities.js": {
        activeBackend: () => state.creationBackend,
        antigravityThreadId: () => false,
        backendCapability: () => true,
        backendConnected: () => state.connected,
        claudeNativeQueue: () => true,
        claudeThreadId: () => false,
        conversationBackend: () => state.creationBackend,
        isActiveThread: () => false,
        isAntigravity: () => state.creationBackend === "antigravity",
        isClaude: () => state.creationBackend === "claude",
        privateInputScope: s => JSON.stringify(s?.device || null),
        queueCapability: () => true,
        syncAntigravityForkCapability: noop,
        syncAntigravityGoalCapability: noop,
        syncAntigravitySideCapability: noop,
        temporarySideThread: () => false,
        threadActionReadOnly: () => false,
        threadReadOnly: () => false,
        threadReadOnlyApartFromOwnership: () => false,
        threadReadOnlyMessage: () => "",
      },
      "features/session/instances.js": {
        activeInstanceId: () => state.creationInstanceId,
        conversationInstanceId: () => state.creationInstanceId,
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/thread-cache.js": {
        applyCachedModelCatalog: noop,
        cacheDisplayData: async (kind, key, value, scope) => { writes.push([kind, key, value, scope]); },
        cachedModelCatalogs: new Map(),
        cachedReadingPosition: () => null,
        cachedThreadDisplay: () => null,
        captureModelCatalogRestoreState: () => ({}),
        clearCachedModelCatalogs: noop,
        clearReadViews: noop,
        currentThreadDisplay: () => null,
        discardPersistentThreadDisplay: noop,
        hasPersistentModelCatalogReader: () => false,
        invalidateModelCatalog: noop,
        markCachedModelCatalogStale: noop,
        modelCatalogCacheKey: k => k,
        normalizeCachedModelCatalog: v => v,
        optionalCachedRead: async () => null,
        peekCachedModelCatalog: () => null,
        persistentThreadDisplayAllowed: () => false,
        readCachedInstanceModels: () => null,
        readCachedModelCatalog: async () => null,
        readGeneration: 0,
        readScope: "scope-1",
        readingPosition: () => null,
        readingPositionTimer: null,
        relatedMenuCache: { get: () => null, set: noop, delete: noop, clear: noop },
        rememberCachedModelCatalog: noop,
        rememberReadingPosition: noop,
        removeCachedModelCatalog: noop,
        restoreCachedModelCatalogEntry: noop,
        scheduleReadingPosition: noop,
        setReadGeneration: noop,
        setReadScope: noop,
        sidebarSnapshot: v => v,
        threadDisplayKey: id => id,
        threadDisplayReady: () => true,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
        validModelCatalogSnapshot: () => false,
        warmCachedModelCatalogs: noop,
        workspaceViewCache: { get: () => null, set: noop, delete: noop, clear: noop },
      },
    },
    globals: {
      document: documentMock,
      window: windowMock,
    },
  });

  const actionsMod = await loader.importModule("core/actions.js");
  actionsMod.registerActions({
    closeComposerMenus: () => { menu.hidden = true; },
    loadModels: asyncNoop,
    loadPaneSkillChoices: (...args) => skillsMod.loadPaneSkillChoices(...args),
    loadSkillChoices: (...args) => skillsMod.loadSkillChoices(...args),
    scheduleMessages: noop,
    updateComposer: noop,
  });
  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(state.connected);
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  coreStateMod.setSidebar(state.sidebar);
  const creationStateMod = await loader.importModule("features/composer/creation-state.js");
  creationStateMod.assignCreationBackend(state.creationBackend);
  creationStateMod.setCreationInstanceId(state.creationInstanceId);
  creationStateMod.setCreationProject(project.value);
  const optionsStateMod = await loader.importModule("features/composer/options-state.js");
  optionsStateMod.setModelDefaults(state.modelDefaults);
  optionsStateMod.setModelsScope(state.modelsScope);
  optionsStateMod.setModelsLoadedAt(RealDate.now());
  skillCatalogMod = await loader.importModule("features/composer/skill-catalog.js");
  skillContextMod = await loader.importModule("features/composer/skill-context.js");
  skillsMod = await loader.importModule("features/composer/skills.js");
  const menuMod = await loader.importModule("features/composer/session-menu-controller.js");

  // 预置 Codex 全局 Skill，验证 Claude 目录与 Codex 全局目录隔离
  skillCatalogMod.setGlobalSkillChoices([{ name: "codex-only", path: "/codex/SKILL.md", description: "Codex" }]);

  menuController = menuMod.createSessionMenuController({
    pane,
    capabilities: { allowCreating: true, writable: true, fullGoalControls: true, claudeUsage: false },
    getThreadId: () => state.selectedId,
    isCreating: () => state.creating,
    getDraftKey: () => "new",
    dom: {
      form: createFakeElement("form"),
      prompt,
      skillMenu: menu,
      modelMenu,
      fileMentionMenu,
      optimizeBtn: optimize,
      addBtn,
      modelBtn,
      contextInfoBtn,
      projectSelect: project,
    },
    state: state.composerState,
    attachments: {
      hasAttachments: () => false,
      canAddLocalInputs: () => false,
      chooseLocalInputs: asyncNoop,
      canAddImages: () => false,
      chooseImages: noop,
    },
    lifecycleAbort: new AbortController(),
    isDisposed: () => false,
    isReadOnly: () => false,
    isPromptReadOnly: () => false,
    activeThread: () => state.thread,
    activePaneBackend: () => state.creationBackend,
    activePaneInstanceId: () => state.creationInstanceId,
    goalComposerReason: () => "",
    hasPendingReceipt: () => false,
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    rememberDraft: () => { rememberDraftCount++; },
    updateComposer: noop,
    triggerCompaction: asyncNoop,
    activateOptimization: () => { activatedCount++; },
    openSchedulePicker: noop,
    getScheduleDialog: () => null,
    fitApprovalArea: noop,
    getOpenFilePaths: () => [],
    getCachedChanges: () => [],
    evaluateActionGuards: () => ({}),
  });

  activeCleanups.push(() => {
    skillCatalogMod?.stopCatalogRefresh?.();
    menuController?.dispose?.();
    loader.dispose();
  });

  const skill = name => ({
    name,
    backend: "claude",
    command: name,
    path: `claude-skill:${name}`,
    description: `${name} 说明`,
  });
  const response = (name, instanceId = state.creationInstanceId) => ({
    ok: true,
    backend: "claude",
    instanceId,
    cwd: project.value ? `/workspace/${project.value}` : "",
    data: [skill(name)],
  });

  return {
    state,
    prompt,
    menu,
    optimize,
    project,
    calls,
    writes,
    skill,
    response,
    menuController,
    creationStateMod,
    optionsStateMod,
    skillsMod,
    skillCatalogMod,
    skillContextMod,
    document: documentMock,
    getActivatedCount: () => activatedCount,
    getRememberDraftCount: () => rememberDraftCount,
  };
}


test("Claude 斜杠菜单复用 Skill 列表与压缩目标底栏，支持搜索、键盘和原生命令插入", async () => {
  const h = await claudeSlashMenuHarness();
  const activeCtx = h.skillContextMod.resolveSkillTargetContext();
  const scopeKey = h.skillCatalogMod.skillScopeKey(activeCtx.scope);
  h.skillCatalogMod.setSkillScope(activeCtx.scope);
  const twoSkills = [h.skill("review"), h.skill("plugin:check")];
  h.skillCatalogMod.setSkillChoices(twoSkills);
  h.skillCatalogMod.skillCatalogs.set(scopeKey, { skills: twoSkills, loadedAt: RealDate.now() });

  h.menuController.renderSkillMenu();
  assert.equal(h.menu.hidden, false);
  assert.equal(h.menu.children[0].children.length, 2);
  assert.ok(h.menu.children[1].className.split(" ").includes("skill-menu-footer"));
  assert.equal(h.menu.children[1].children.length, 3);
  const collectRenderedLabels = () => [
    ...h.menu.children[0].querySelectorAll(".menu-label").map(n => n.textContent),
    ...h.menu.children[1].querySelectorAll(".menu-label").map(n => n.textContent),
  ];
  assert.deepEqual(collectRenderedLabels(), ["review", "plugin:check", "压缩", "目标", "提示词优化"]);

  // 键盘 ArrowDown 切换高亮到第 2 项（plugin:check）
  const downEv = { key: "ArrowDown", preventDefault: noop, stopPropagation: noop };
  assert.equal(h.menuController.handleSlashKeydown(downEv), true);
  assert.ok(h.menu.children[0].children[1].classList.contains("active"), "ArrowDown 后第 2 项 Skill 应激活");

  // 搜索 /rev 只匹配 review，点击插入 /review 并保持 selectedSkills 为空
  h.prompt.value = "/rev";
  h.prompt.selectionStart = h.prompt.selectionEnd = 4;
  h.menuController.renderSkillMenu();
  assert.deepEqual(h.menu.children[0].querySelectorAll(".menu-label").map(n => n.textContent), ["review"]);
  h.menu.children[0].children[0].click();
  assert.equal(h.prompt.value, "/review ");
  assert.equal(h.state.composerState.selectedSkills.length, 0, "Claude 不发送 Codex 的 Skill 路径");
  assert.equal(h.menu.hidden, true);

  // 用户要求在已有文字或文件内容后面输入 / 时同样显示并可原位插入 Skill（Claude 与 Antigravity 共用规则）。
  h.prompt.value = "解释 /";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.menuController.renderSkillMenu();
  assert.deepEqual(collectRenderedLabels(), ["review", "plugin:check", "压缩", "目标", "提示词优化"], "已有内容后输入 / 必须同样展示可用 Skill");
  h.menu.children[0].children[0].click();
  assert.equal(h.prompt.value, "解释 /review ", "选中 Skill 应原位替换 / 查询并保留前文");

  h.prompt.value = "文件路径 README.md /plug";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.menuController.renderSkillMenu();
  assert.deepEqual(h.menu.children[0].querySelectorAll(".menu-label").map(n => n.textContent), ["plugin:check"]);
  h.menu.children[0].children[0].click();
  assert.equal(h.prompt.value, "文件路径 README.md /plugin:check ");

  // 禁用原生压缩与目标能力后，独立提示词优化仍可见
  h.prompt.value = "解释 /";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.skillCatalogMod.setSkillChoices([]);
  h.skillCatalogMod.skillCatalogs.set(scopeKey, { skills: [], loadedAt: RealDate.now() });
  h.state.modelDefaults.nativeCapabilities = { compact: false, goal: false };
  h.menuController.renderSkillMenu();
  assert.deepEqual(collectRenderedLabels(), ["提示词优化"], "原生压缩和目标能力不影响独立提示词优化");

  // Skill 读取失败时不能隐藏压缩、目标和提示词优化
  h.state.modelDefaults.nativeCapabilities = { compact: true, goal: true };
  h.prompt.value = "/";
  h.prompt.selectionStart = h.prompt.selectionEnd = 1;
  h.menuController.renderSkillMenu("Skill 暂不可用");
  assert.equal(h.menu.children[1].children.length, 3, "Skill 读取失败不能隐藏压缩、目标和提示词优化");

  // 校验 / 菜单样式：底部功能区不压缩、不出独立滚动条，Skill 描述最多单行省略，空 Skill 区不留顶部分隔线。
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".skill-menu-footer", "flex", "0 0 auto"));
  assert.ok(css.hasDeclaration(".skill-menu-footer", "overflow", "visible"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "overflow", "hidden"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "text-overflow", "ellipsis"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "white-space", "nowrap"));
  assert.ok(css.hasDeclaration(".skill-options:empty + .skill-menu-footer", "border-top", "0"));
});


test("Slash 后台重绘分别保留 Skill 和底部命令的滚动位置", async () => {
  const h = await claudeSlashMenuHarness();
  const activeCtx = h.skillContextMod.resolveSkillTargetContext();
  const scopeKey = h.skillCatalogMod.skillScopeKey(activeCtx.scope);
  h.skillCatalogMod.setSkillScope(activeCtx.scope);
  const oneSkill = [h.skill("review")];
  h.skillCatalogMod.setSkillChoices(oneSkill);
  h.skillCatalogMod.skillCatalogs.set(scopeKey, { skills: oneSkill, loadedAt: RealDate.now() });

  h.menuController.renderSkillMenu();
  h.menu.children[0].scrollTop = 80;
  h.menu.children[1].scrollTop = 120;
  const focused = h.document.activeElement;
  h.menuController.renderSkillMenu();
  assert.equal(h.menu.children[0].scrollTop, 80);
  assert.equal(h.menu.children[1].scrollTop, 120);
  assert.equal(h.document.activeElement, focused, "重绘不能抢编辑器焦点");

  h.prompt.value = "/goal";
  h.prompt.selectionStart = h.prompt.selectionEnd = 5;
  h.menuController.renderSkillMenu();
  assert.equal(h.menu.children[0].scrollTop, 0);
  assert.equal(h.menu.children[1].scrollTop, 0, "更改查询后从新结果顶部开始");
});


test("斜杠菜单提供提示词优化，支持搜索并保留命令外输入", async () => {
  const h = await claudeSlashMenuHarness();
  for (const query of ["提示", "optimize", "prompt"]) {
    h.prompt.value = `/${query}`;
    h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
    h.menuController.renderSkillMenu();
    assert.deepEqual(h.menu.children[1].querySelectorAll(".menu-label").map(n => n.textContent), ["提示词优化"]);
  }

  h.prompt.value = "请整理需求 /prompt";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.menuController.renderSkillMenu();
  const option = h.menu.children[1].children[0];
  assert.match(option.children[0].className, /\bprompt-optimize-emoji\b/);
  assert.equal(option.children[0].textContent, "\u2728\uFE0F", "斜杠菜单与工具栏使用同一个彩色图标");
  assert.equal(option.children[0].getAttribute("aria-hidden"), "true");
  assert.equal(option.children[1].children[0].textContent, "提示词优化");
  option.click();
  assert.equal(h.prompt.value, "请整理需求 ");
  assert.equal(h.getActivatedCount(), 1);
  assert.equal(h.getRememberDraftCount(), 1);

  h.prompt.value = "/optimize";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.optimize.disabled = true;
  h.menuController.renderSkillMenu();
  const disabledOpt = h.menu.children[1].children[0];
  assert.equal(disabledOpt.disabled, true);
  disabledOpt.click();
  assert.equal(h.getActivatedCount(), 1, "工具栏优化不可用时不从斜杠菜单绕过限制");

  // 键盘 Enter 路径同样经由 promptOptimize 分支调用 activateOptimization()
  h.optimize.disabled = false;
  h.prompt.value = "整理需求 /optimize";
  h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.menuController.updateSkillMenu();
  const enterHandled = h.menuController.handleSlashKeydown({ key: "Enter", preventDefault: noop, stopPropagation: noop });
  assert.equal(enterHandled, true);
  assert.equal(h.getActivatedCount(), 2, "键盘确认 promptOptimize 斜杠命令应同样触发 activateOptimization()");
});


test("Claude Skill 目录与 Codex 全局目录隔离，同一实例项目复用缓存", async () => {
  const h = await claudeSlashMenuHarness();
  const active = h.skillContextMod.resolveSkillTargetContext();
  const loading = h.skillsMod.loadSkillChoices(active.scope, active.payload);
  await new Promise(realSetImmediate);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.backend, "claude");
  assert.equal(h.calls[0].payload.instanceId, "claude:wsl:test");
  h.calls[0].resolve(h.response("review"));
  await loading;
  assert.deepEqual(Array.from(h.skillCatalogMod.skillChoices, skill => skill.name), ["review"]);
  assert.equal(h.skillCatalogMod.globalSkillChoices[0].name, "codex-only");
  assert.ok(h.writes.every(([, key]) => key !== "global"));
  await h.skillsMod.loadSkillChoices(active.scope, active.payload);
  assert.equal(h.calls.length, 1);
  h.state.creationBackend = "codex";
  h.state.creationInstanceId = "codex:local";
  h.creationStateMod.assignCreationBackend("codex");
  h.creationStateMod.setCreationInstanceId("codex:local");
  const codex = h.skillContextMod.resolveSkillTargetContext();
  assert.notEqual(h.skillCatalogMod.skillScopeKey(active.scope), h.skillCatalogMod.skillScopeKey(codex.scope));
});


test("Claude Skill 读取迟到时不覆盖另一实例，授权切换后不写入旧目录", async () => {
  const h = await claudeSlashMenuHarness();
  const first = h.skillContextMod.resolveSkillTargetContext();
  const a = h.skillsMod.loadSkillChoices(first.scope, first.payload);
  await new Promise(realSetImmediate);
  h.state.creationInstanceId = "claude:wsl:other";
  h.creationStateMod.setCreationInstanceId("claude:wsl:other");
  h.state.modelsScope = "claude:wsl:other";
  h.optionsStateMod.setModelsScope("claude:wsl:other");
  h.state.selectionVersion++;
  const second = h.skillContextMod.resolveSkillTargetContext();
  const b = h.skillsMod.loadSkillChoices(second.scope, second.payload);
  await new Promise(realSetImmediate);
  h.calls[0].resolve(h.response("old-instance"));
  await a;
  assert.equal(h.skillCatalogMod.skillChoices.length, 0);
  h.calls[1].resolve(h.response("new-instance", "claude:wsl:other"));
  await b;
  assert.equal(h.skillCatalogMod.skillChoices[0].name, "new-instance");
  const pending = h.skillsMod.loadSkillChoices(second.scope, second.payload, { force: true });
  await new Promise(realSetImmediate);
  const writes = h.writes.length;
  h.state.session.device.id = "new-device";
  h.calls[2].resolve(h.response("wrong-owner", "claude:wsl:other"));
  await pending;
  assert.equal(h.writes.length, writes);
  assert.equal(h.skillCatalogMod.skillChoices[0].name, "new-instance");
});


test("Claude 无项目 Skill 目录刷新保持同一缓存键", async () => {
  const h = await claudeSlashMenuHarness();
  h.project.value = "";
  h.creationStateMod.setCreationProject("");
  const active = h.skillContextMod.resolveSkillTargetContext();
  const first = h.skillsMod.loadSkillChoices(active.scope, active.payload);
  await new Promise(realSetImmediate);
  h.calls[0].resolve({ ...h.response("review"), cwd: "" });
  await first;
  const key = h.skillCatalogMod.skillScopeKey(active.scope);
  const refreshed = h.skillsMod.loadSkillChoices(active.scope, active.payload, { force: true });
  await new Promise(realSetImmediate);
  h.calls[1].resolve({ ...h.response("simplify"), cwd: "" });
  await refreshed;
  assert.equal(h.skillCatalogMod.skillScopeKey(active.scope), key);
  assert.equal(h.skillCatalogMod.skillCatalogs.size, 1);
  assert.equal(h.skillCatalogMod.skillChoices[0].name, "simplify");
});


test("Skill 目录读取连续失败时按次数退避重试，成功后归零，用户显式读取不受退避限制", async () => {
  // 用户要求减少日志里的重复异常：真实 skill-catalog.js 的 catalogRetryMs = 60_000ms，逐次翻倍、1800s（30 分钟）封顶。
  const h = await claudeSlashMenuHarness();
  const active = h.skillContextMod.resolveSkillTargetContext();
  const settle = () => new Promise(realSetImmediate);
  const initial = h.skillsMod.loadSkillChoices(active.scope, active.payload);
  await settle();
  h.calls[0].resolve(h.response("review"));
  await initial;
  const key = h.skillCatalogMod.skillScopeKey(active.scope);
  async function failRead() {
    const started = RealDate.now();
    const read = h.skillsMod.loadSkillChoices(active.scope, active.payload, { force: true });
    await settle();
    h.calls.at(-1).reject(new Error("thread/read failed"));
    await assert.rejects(read, /thread\/read failed/);
    return Math.round((h.skillCatalogMod.skillCatalogRetryAt.get(key) - started) / 1000);
  }
  const delays = [];
  for (let attempt = 0; attempt < 6; attempt++) delays.push(await failRead());
  assert.deepEqual(delays, [60, 120, 240, 480, 960, 1800]);
  assert.equal(await failRead(), 1800, "封顶后不再增长");
  const before = h.calls.length;
  const explicit = h.skillsMod.loadSkillChoices(active.scope, active.payload, { force: true });
  await settle();
  assert.equal(h.calls.length, before + 1, "显式读取不看退避时间");
  h.calls.at(-1).resolve(h.response("review"));
  await explicit;
  assert.equal(h.skillCatalogMod.skillCatalogRetryAt.has(key), false);
  assert.equal(h.skillCatalogMod.skillCatalogFailures.has(key), false);
  assert.equal(await failRead(), 60, "成功后重新从第一档开始");
});


test("Claude 压缩已受理后不按等待时长提示，真实未知仍可重新读取", async () => {
  const element = (tag, className = "", text = "") => ({
    tag,
    className,
    text,
    children: [],
    append(...children) { this.children.push(...children); },
  });
  let now = 1_000_000, reloads = 0;
  const compaction = { state: "pending", receiptId: "receipt", acknowledged: true, time: now };
  const thread = {
    id: "claude-fixture",
    backend: "claude",
    status: { type: "idle" },
    requests: [],
    nativeCommands: [{ name: "compact", state: "pending" }],
  };
  const FakeDate = class extends RealDate {
    static now() { return now; }
  };

  await withHarnessMocks(
    {
      "ui/button.js": { createButton: ({ label, onClick }) => ({ tag: "button", text: label, click: onClick }) },
      "ui/dialog.js": { confirmAction: async () => false },
      "ui/dom.js": { element },
      "ui/notice.js": { notice: noop },
      "core/actions.js": {
        applyQueuedSendResult: noop,
        reloadThread: () => { reloads += 1; return Promise.resolve(); },
        scheduleMessages: noop,
        updateComposer: noop,
      },
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        notifySidePanesCompactionChanged: noop,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({ selectedId: "claude-fixture", thread }),
      },
      "core/state.js": { getConnected: () => true, session: { device: { id: "device" } } },
      "core/util.js": { randomId: () => "rid-1" },
      "features/api.js": { api: async () => ({}), operationErrorState: () => null, receiptResultState: () => null },
      "features/composer/model-identity.js": { modelIdentityMatches: () => true },
      "features/composer/send-state.js": { pendingFeedbackReady: () => true },
      "features/conversation/receipt-context.js": { captureReceiptOwner: () => ({}), receiptNotice: noop },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        claudeThreadId: () => true,
        isAntigravity: () => false,
        isClaude: () => true,
        privateInputScope: () => "device",
        threadReadOnly: () => false,
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => thread },
    },
    async loader => {
      const mod = await loader.importModule("features/conversation/compaction.js");
      mod.compactions.set("claude-fixture", compaction);
      const render = () => {
        const root = element("div");
        mod.renderCompactionBanner(root, "claude-fixture", compaction, {
          recoverCompaction: () => { reloads += 1; },
        });
        return root.children;
      };
      assert.equal(render().length, 0, "刚受理时静默");
      now += 300000;
      assert.equal(render().length, 0, "空闲五分钟仍未开始也不表示结果未知");
      thread.status = { type: "active" };
      assert.equal(render().length, 0, "执行中排队不提示");
      thread.status = { type: "idle" };
      thread.requests = [{ method: "remote/nativeDialog" }];
      assert.equal(render().length, 0);
      compaction.state = "unknown";
      const [banner] = render();
      banner.children.find(child => child.text === "重新读取").click();
      assert.equal(reloads, 1);
    },
    {
      globals: {
        Date: FakeDate,
      },
    }
  );
});
