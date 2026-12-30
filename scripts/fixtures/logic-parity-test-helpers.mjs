// 逻辑对齐回归测试共享夹具与准备辅助函数：
// 统一收敛 html-preview / workspace-tabs / phase3-settings 之间的重复虚拟构建、SSR 服务器与测试桩构造，
// 仅承载准备代码，不含任何测试断言。
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, createServer as createViteServer } from "vite";
import { DEFAULT_HARNESS_MIME_TYPES } from "../harness-browser-static-server.mjs";
import { withHarnessMocks } from "../harness-esm-loader.mjs";

export async function buildVirtualWorkspaceFixtureRoutes({
  repoRoot,
  pluginName,
  virtualEntryId,
  virtualEntryCode,
  logLevel = "error",
  entryFileName = "fixture.js",
  cssFileName = "fixture.css",
  htmlRoute = "/",
  includeStyleCss = false,
  bodyStyle = "",
  stageId = "root",
}) {
  const uiSrcRoot = path.join(repoRoot, "packages", "elves-ui", "src");
  const workspaceSrcRoot = path.join(repoRoot, "apps", "elves-workspace", "src");
  const result = await build({
    root: repoRoot,
    configFile: false,
    logLevel,
    plugins: [
      {
        name: pluginName,
        resolveId(id) {
          if (id === virtualEntryId) return virtualEntryId;
          return null;
        },
        load(id) {
          if (id === virtualEntryId) return virtualEntryCode;
          return null;
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: workspaceSrcRoot },
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(uiSrcRoot, "styles")}/$1` },
        { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.join(uiSrcRoot, "lib")}/$1` },
        { find: "@elves/ui", replacement: path.join(uiSrcRoot, "index.ts") },
      ],
    },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      rolldownOptions: {
        input: virtualEntryId,
        output: {
          format: "es",
          entryFileNames: entryFileName,
          assetFileNames: assetInfo => (assetInfo.names?.some(n => n.endsWith(".css")) ? cssFileName : "assets/[name]-[hash][extname]"),
        },
      },
    },
  });
  const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
  const routes = Object.create(null);
  let hasCss = false;
  for (const file of outputs) {
    if (file.fileName === cssFileName) hasCss = true;
    const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
    routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
  }
  const styleLink = includeStyleCss ? '<link rel="stylesheet" href="/style.css">' : "";
  const cssLink = hasCss ? `<link rel="stylesheet" href="/${cssFileName}">` : "";
  const bodyAttr = bodyStyle ? ` style="${bodyStyle}"` : "";
  routes[htmlRoute] = {
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styleLink}${cssLink}</head><body${bodyAttr}><div id="${stageId}"></div><script type="module" src="/${entryFileName}"></script></body></html>`,
  };
  return routes;
}

export function respondVirtualFixtureRoute(res, routes, pathname) {
  const hit = routes[pathname];
  if (!hit) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": hit.contentType, "Cache-Control": "no-store" });
  res.end(hit.body);
}

export function createWorkspaceSsrLoader(repoRoot) {
  let ssrServer = null;
  const getSsr = async () => {
    if (!ssrServer) {
      ssrServer = await createViteServer({
        configFile: path.join(repoRoot, "apps/elves-workspace/vite.config.ts"),
        root: path.join(repoRoot, "apps/elves-workspace"),
        server: { middlewareMode: true, ws: false, watch: null },
        appType: "custom",
        logLevel: "error",
        optimizeDeps: { noDiscovery: true },
      });
    }
    return ssrServer;
  };
  const closeSsr = async () => {
    if (ssrServer) {
      await ssrServer.close();
      ssrServer = null;
    }
  };
  return { getSsr, closeSsr };
}

export function createSideSessionDispatchOptions({ isMobileLayout, parentThreadId, opened, selected, onSelectMobile, onMarkRead, onViewReady }) {
  const options = {
    isMobileLayout,
    parentThreadId,
    openPanelTab: item => {
      opened.push(item);
      return true;
    },
    openMobilePage: async item => {
      selected.push(item.threadId);
      onSelectMobile?.(item.threadId);
    },
    markRead: async () => {
      onMarkRead?.();
    },
  };
  if (onViewReady) options.onViewReady = onViewReady;
  return options;
}

export function createSideConversationControllerStub(convMod, { calls, liveStore, receiptStore, sidebarStore, paneKind, initialThreadId }) {
  return convMod.createConversationController({
    transport: {
      requestJson: async (reqPath, body) => {
        calls.push({ reqPath, body });
        return { ok: true };
      },
    },
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    paneKind,
    initialThreadId,
  });
}

export function createSidePresenceManagerStub(presenceMod, { timers, calls, prefix = "view-", ...rest }) {
  let seqTimer = 0;
  let viewSeq = 0;
  return presenceMod.createSidePresenceManager({
    randomId: () => `${prefix}${++viewSeq}`,
    setTimer: (cb, ms) => {
      const id = ++seqTimer;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => timers.delete(id),
    requestSidePresence: async payload => {
      calls.push(payload);
      return { ok: true };
    },
    ...rest,
  });
}

export function createMemoryEventTarget(extra = {}) {
  const map = new Map();
  return Object.assign(extra, {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const event = typeof evt === "string" ? { type: evt } : evt;
      for (const fn of [...(map.get(event.type) ?? [])]) fn(event);
      return true;
    },
  });
}

export function createRunningTaskDetailFixture(overrides = {}) {
  return {
    ok: true,
    threadId: "thread-a",
    taskId: "task-1",
    task: { id: "task-1", name: "node worker.mjs", status: "running", canStop: true, token: "tok-a", outputKind: "live", output: "tick" },
    ...overrides,
  };
}

export function createCodexPermissionModeControllerStub(auxMod, setThreadPermissionMode, overrides = {}) {
  return auxMod.createPermissionModeController({
    getContext: () => ({
      authScope: "scope-a",
      backend: "codex",
      instanceId: "codex:local",
      creating: false,
      threadId: "main",
      currentMode: "default",
    }),
    persistNewChatDraftPermission: () => {},
    rememberNewChat: () => {},
    setThreadPermissionMode,
    onConfirmedThreadPermission: () => {},
    showNotice: () => {},
    ...overrides,
  });
}

export function createRelatedOperationControllerStub(relOpMod, overrides = {}) {
  return relOpMod.createRelatedOperationController({
    isEnabled: () => true,
    isConnected: () => true,
    isReadOnly: () => false,
    getScope: () => "dev-1",
    getMainSession: () => ({ selectedId: "main", threadId: "main", selectionToken: 1 }),
    getRelatedSessionView: () => null,
    getRelatedView: () => null,
    confirmAction: async () => true,
    fetchReceipt: async () => ({ state: "pending" }),
    ...overrides,
  });
}

export async function transformTsxFileClassic(repoRoot, relPath) {
  const { transformWithOxc } = await import("vite");
  const fullPath = path.join(repoRoot, relPath);
  const src = readFileSync(fullPath, "utf8");
  return transformWithOxc(src, fullPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
}

export function createMinimalReactHookRunner(errorMessage = "渲染阶段状态更新未收敛") {
  const states = [];
  const memos = [];
  const refs = [];
  let stateIdx = 0;
  let memoIdx = 0;
  let refIdx = 0;
  let dirtyState = false;
  const hooks = {
    useState(initial) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      const setState = next => {
        const resolved = typeof next === "function" ? next(states[i]) : next;
        if (!Object.is(states[i], resolved)) {
          states[i] = resolved;
          dirtyState = true;
        }
      };
      return [states[i], setState];
    },
    useMemo(factory, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        memos[i] = { deps: deps ? [...deps] : [], value: factory() };
      }
      return memos[i].value;
    },
    useRef(initial) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
  };
  const renderComponent = (Component, props) => {
    let tree = null;
    for (let pass = 0; pass < 10; pass += 1) {
      stateIdx = 0;
      memoIdx = 0;
      refIdx = 0;
      dirtyState = false;
      tree = Component(props);
      if (!dirtyState) return tree;
    }
    throw new Error(errorMessage);
  };
  const findNode = (node, predicate) => {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list.flat(Infinity)) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
    return null;
  };
  return { hooks, renderComponent, findNode };
}

export function createSharedSettingsSnapshotFixture({ revision, conversationWidth, systemPrompt, epoch = "ep-1" }) {
  return {
    ok: true,
    snapshot: {
      epoch,
      revision,
      settings: {
        conversationWidth,
        projectThreadLimit: 20,
        sendShortcut: "enter",
        sessionSendMode: "steer",
        conversationNaming: {
          enabled: true,
          instanceId: "codex:local",
          model: "gpt-5.4",
          systemPrompt,
          maxTitleChars: 42,
          refreshEnabled: true,
        },
      },
    },
  };
}

export function addSharedEventSyncAndHistoryMocks(
  addDualMock,
  mocks,
  { noop, asyncNoop, scheduleSidebarRefresh = noop, readScope = () => "scope", threadDisplayKey = () => "" },
) {
  addDualMock(mocks, "conversation/event-sync", { scheduleSidebarRefresh });
  addDualMock(mocks, "conversation/history-state", {
    clearThreadInlineError: noop,
    normalizeDisplayedTurnItems: x => x,
    normalizeDisplayedUserMessage: x => x,
    setRecentHistoryPage: noop,
  });
  addDualMock(mocks, "conversation/live-ingest", {
    applyAnchoredCompactionsToLiveStore: noop,
    ingestBackgroundThreadEvent: noop,
    pruneLiveStoreBranch: noop,
  });
  addDualMock(mocks, "conversation/live-store", { markLiveThreadStale: noop, removeLiveThreadStore: noop });
  addDualMock(mocks, "conversation/stream-pacer", { flushStreamPacer: noop });
  addDualMock(mocks, "conversation/pending-state", { acceptedSendItem: () => null });
  addDualMock(mocks, "conversation/receipt-context", { receiptActivityForThread: () => null });
  addDualMock(mocks, "conversation/receipt-registry", { receiptForPayload: () => null });
  addDualMock(mocks, "messages/message-edit", {
    abortIdleMessageEdit: noop,
    cancelPendingTranscriptPersist: noop,
    clearCompletedLocalEditReverts: noop,
    consumeLocalEditRevertEcho: () => null,
    editingMessage: null,
    isLocalMessageEditInFlight: () => false,
    markMessageEditApplied: noop,
    noteLocalEditReverted: noop,
    setEditingMessage: noop,
    settleLocalEditRevertAfterApply: noop,
  });
  addDualMock(mocks, "messages/subagents", { isSubagentItem: () => false });
  addDualMock(mocks, "queue/sent-display", { clearSentMessageDisplays: noop, retiredSendPayloads: new Set() });
  addDualMock(mocks, "session/connection-state", { stream: { readyState: 1 }, withRecoveryErrorSilence: fn => fn() });
  addDualMock(mocks, "session/related", { retireNativeSideThreads: asyncNoop });
  addDualMock(mocks, "session/thread-cache", { readScope, threadDisplayKey, threadDisplays: new Map() });
  addDualMock(mocks, "session/thread-display", { rememberBackgroundThreadDisplay: noop });
  addDualMock(mocks, "session/shell-hooks", { sessionMenu: { markSideThreadRead: noop, invalidate: () => false }, sessionTools: null });
  addDualMock(mocks, "sidebar/deletion-state", { threadDeleted: () => false });
  addDualMock(mocks, "sidebar/thread-deletion", { applyThreadDeletion: noop });
}

export function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    get now() {
      return now;
    },
    setTimer(callback, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let ready = null;
        for (const [id, task] of tasks) {
          if (task.at <= now && (!ready || task.at < ready.task.at)) {
            ready = { id, task };
          }
        }
        if (!ready) break;
        tasks.delete(ready.id);
        ready.task.callback();
      }
    },
  };
}

export function ensureTsExtResolveHook() {
  const hookSym = Symbol.for("elves.test.tsFileExtResolveHook");
  if (globalThis[hookSym]) return;
  globalThis[hookSym] = registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith("file:") && !/\.(?:m?js|cjs|ts|tsx|json)(?:[?#]|$)/.test(specifier)) {
          const parsed = new URL(specifier);
          const fsPath = fileURLToPath(parsed);
          for (const candidate of [`${fsPath}.ts`, `${fsPath}/index.ts`]) {
            if (existsSync(candidate)) {
              const nextUrl = pathToFileURL(candidate);
              nextUrl.search = parsed.search;
              nextUrl.hash = parsed.hash;
              return nextResolve(nextUrl.href, context);
            }
          }
        }
        throw error;
      }
    },
  });
}

export function createCodexPermissionRecordFixture(overrides = {}) {
  return {
    instanceId: "codex:local",
    backend: "codex",
    readOnly: false,
    revision: "r1",
    path: "C:\\Users\\demo\\.codex\\config.toml",
    settings: { approvalPolicy: "on-request", sandboxMode: "workspace-write" },
    raw: {},
    ...overrides,
  };
}

export function createSettingsPageHarnessGlobals(navMod, overrides = {}) {
  return {
    __exports: ["SettingsPage"],
    TooltipProvider: Symbol.for("elves.test.TooltipProvider"),
    useOverlayStore: { getState: () => ({ hasOpenOverlay: () => false }) },
    useSessionStore: { getState: () => ({ instances: [] }) },
    ConversationNamingSection: Symbol.for("elves.test.ConversationNamingSection"),
    InstructionsSection: Symbol.for("elves.test.InstructionsSection"),
    PermissionsSection: Symbol.for("elves.test.PermissionsSection"),
    AndroidDiagnosticsSection: Symbol.for("elves.test.AndroidDiagnosticsSection"),
    AndroidNotificationsSection: Symbol.for("elves.test.AndroidNotificationsSection"),
    getAndroidNotificationOpsCount: () => 0,
    subscribeAndroidNotificationBusy: () => () => {},
    AppearanceSection: Symbol.for("elves.test.AppearanceSection"),
    HooksSection: Symbol.for("elves.test.HooksSection"),
    McpSection: Symbol.for("elves.test.McpSection"),
    SkillsSection: Symbol.for("elves.test.SkillsSection"),
    GeneralSection: Symbol.for("elves.test.GeneralSection"),
    ShortcutsSection: Symbol.for("elves.test.ShortcutsSection"),
    InstancesSection: Symbol.for("elves.test.InstancesSection"),
    SettingsNavSidebar: Symbol.for("elves.test.SettingsNavSidebar"),
    readRememberedSettingsInstance: () => "codex:local",
    getSettingsPageAvailability: navMod.getSettingsPageAvailability,
    getSettingsPageNavItem: navMod.getSettingsPageNavItem,
    getVisibleSettingsNavGroups: navMod.getVisibleSettingsNavGroups,
    normalizeSettingsPageId: navMod.normalizeSettingsPageId,
    resolveInitialSettingsPage: navMod.resolveInitialSettingsPage,
    createNoopSettingsRuntimeBridge: () => {
      throw new Error("should use provided bridge");
    },
    createWorkspaceSettingsAdapters: () => {
      throw new Error("should use provided adapters");
    },
    ...overrides,
  };
}

export function createIdleModelVisibilityQueueStub() {
  return {
    pendingHidden: null,
    savingHiddenRef: { current: false },
    submitHiddenIds: () => {},
    consumeQueued: () => null,
    resetQueue: () => {},
  };
}

export function createInstancesSectionHarnessGlobals(httpClientMod, instAdapterMod, overrides = {}) {
  return {
    __exports: ["InstancesSection"],
    RevalidatingContainer: Symbol.for("elves.test.RevalidatingContainer"),
    isAbortError: httpClientMod.isAbortError,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    computeInstanceDisplayed: instAdapterMod.computeInstanceDisplayed,
    extractInstanceDisplayPreferences: instAdapterMod.extractInstanceDisplayPreferences,
    ExtraSettingsCards: Symbol.for("elves.test.ExtraSettingsCards"),
    InstanceSettingsSkeleton: Symbol.for("elves.test.InstanceSettingsSkeleton"),
    InstanceApiSubpage: Symbol.for("elves.test.InstanceApiSubpage"),
    DEFAULT_LOGIN_OP: { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false },
    InstanceAuthDialogs: Symbol.for("elves.test.InstanceAuthDialogs"),
    InstanceHeaderCard: Symbol.for("elves.test.InstanceHeaderCard"),
    isLoginOpBusyPhase: () => false,
    needsLoginWatch: () => false,
    useInstanceAuthController: () => ({
      loginOps: {},
      loginOpsRef: { current: {} },
      currentLoginOp: { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false },
      reconcileFor: () => {},
      flushPendingFocusRefresh: () => {},
      startLogin: () => {},
      requestLogout: () => {},
      dialogProps: {},
    }),
    InstanceRuntimeCard: Symbol.for("elves.test.InstanceRuntimeCard"),
    fetchSortedEnvironments: async () => [],
    readRememberedSettingsInstance: () => "codex:local",
    rememberSettingsInstance: () => {},
    useInstanceRuntimeController: () => ({
      currentOp: { phase: "idle" },
      runtimeOpsRef: { current: {} },
      setRuntimeOpFor: () => {},
      localBusy: false,
      remoteUpdating: false,
      runAction: async () => {},
    }),
    ModelVisibilityPicker: Symbol.for("elves.test.ModelVisibilityPicker"),
    notifyModelCatalogHardReset: () => {},
    useModelVisibilityQueue: createIdleModelVisibilityQueueStub,
    ...overrides,
  };
}

export function createPermissionsSectionHarnessGlobals(httpClientMod, permModelMod, instModelMod) {
  return {
    __exports: ["PermissionsSection"],
    isAbortError: httpClientMod.isAbortError,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    CODEX_APPROVAL_POLICY_OPTIONS: permModelMod.CODEX_APPROVAL_POLICY_OPTIONS,
    CODEX_SANDBOX_MODE_OPTIONS: permModelMod.CODEX_SANDBOX_MODE_OPTIONS,
    getPermissionModeOptions: permModelMod.getPermissionModeOptions,
    resolveFallbackPermissionMode: permModelMod.resolveFallbackPermissionMode,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
  };
}

export function createCodexPermissionsSectionProps({ scopeFn, epochFn, subscribeFn, hostActions, configAdapter }) {
  return {
    runtimeBridge: {
      platform: { isConnected: () => true, readOnly: () => false, authorizationScope: scopeFn, nativeConnectionVersion: () => 1 },
      sharedSettings: { getSnapshot: () => ({ epoch: epochFn(), settings: {} }), subscribe: subscribeFn ?? (() => () => {}) },
      hostActions,
    },
    adapters: {
      instance: {
        readEnvironments: async () => ({
          environments: [{ id: "local" }],
          types: [],
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex", name: "Codex", environmentId: "local", installed: true, ready: true, displayed: true },
          ],
        }),
      },
      config: configAdapter,
    },
  };
}

export function createInstructionsDeferredRequest({ initialContent, onSetRelease }) {
  return async (apiPath, body) => {
    if (apiPath === "/api/settings/environments") {
      return {
        environments: [{ id: "local", label: "本机" }],
        instances: [{ id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", installed: true }],
      };
    }
    if (body && Object.hasOwn(body, "content")) {
      return new Promise(resolve => {
        onSetRelease(() => resolve({ instanceId: "codex:local", content: body.content, revision: "r2", exists: true, path: "/codex/AGENTS.md" }));
      });
    }
    return { instanceId: "codex:local", content: initialContent, revision: "r1", exists: true, path: "/codex/AGENTS.md" };
  };
}

export function createModelVisibilityPickerGlobals(instModelMod, exportName, overrides = {}) {
  return {
    __exports: [exportName],
    Checkbox: Symbol.for("elves.test.Checkbox"),
    PopoverMenu: props => ({
      type: Symbol.for("elves.test.PopoverMenu"),
      props: { ...(props || {}), children: [props?.trigger, props?.footer] },
    }),
    PopoverRoot: Symbol.for("elves.test.PopoverRoot"),
    PopoverTrigger: Symbol.for("elves.test.PopoverTrigger"),
    PopoverContent: Symbol.for("elves.test.PopoverContent"),
    SearchInput: Symbol.for("elves.test.SearchInput"),
    Spinner: Symbol.for("elves.test.Spinner"),
    MODEL_MENU_MAX_WIDTH: 360,
    MODEL_MENU_MIN_WIDTH: 240,
    shouldShowMenuSearch: () => false,
    useOverlayRegistration: () => {},
    getClaudeRoleLabel: instModelMod.getClaudeRoleLabel,
    createPortal: node => node,
    ...overrides,
  };
}

export function createDeferredEnvReadPromise(envOrder, body, onSetRelease) {
  return new Promise(resolve => {
    onSetRelease(() => {
      envOrder.push({ force: Boolean(body?.force), phase: "end" });
      resolve({ environments: [{ id: "local" }], instances: [{ id: "codex:local", backend: "codex", installed: true }] });
    });
  });
}

export function createMemoryStorageStub(storageMap) {
  return {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };
}

export async function triggerOnboardingDialog(drv, authHarness, findTreeNodes) {
  const initialTree = drv.render();
  findTreeNodes(initialTree, n => n.type === authHarness.env.Button && n.props.id === "settings-general-login-entry")[0].props.onClick();
  await new Promise(r => setImmediate(r));
  return drv.render();
}

let protocolTsHookReady = false;
export function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const parentPath = fileURLToPath(context.parentURL);
          const cleanPath = path.resolve(path.dirname(parentPath), specifier);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js")) {
            if (existsSync(cleanPath + ".ts")) {
              return nextResolve(pathToFileURL(cleanPath + ".ts").href, context);
            }
            const indexTs = path.join(cleanPath, "index.ts");
            if (existsSync(indexTs)) {
              return nextResolve(pathToFileURL(indexTs).href, context);
            }
          }
        }
        throw err;
      }
    },
  });
}

export function addDualMock(mocks, relNoExt, value) {
  mocks[relNoExt] = value;
  mocks[relNoExt + ".ts"] = value;
}

// apps/elves/web/*.js 是无 import/export 的浏览器传统脚本；按 harnessLoader 查询串强制以 ESM 格式加载，
// 使每次测试实例按 URL 隔离执行而不落入 CJS require.cache，零 vm / 源码切片依赖。
export async function withWebScript(webRoot, relPath, globals, fn) {
  const hook = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:") && url.includes("harnessLoader=")) {
        const clean = new URL(url);
        clean.search = "";
        const filePath = path.resolve(fileURLToPath(clean));
        const normalizedRoot = process.platform === "win32" ? webRoot.toLowerCase() : webRoot;
        const normalizedFile = process.platform === "win32" ? filePath.toLowerCase() : filePath;
        if (normalizedFile.startsWith(normalizedRoot)) {
          return { format: "module", source: readFileSync(filePath, "utf8"), shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
  try {
    return await withHarnessMocks(
      {},
      async loader => {
        await loader.importModule(relPath);
        return fn(loader);
      },
      { assetRoot: webRoot, globals },
    );
  } finally {
    hook.deregister();
  }
}

export function evaluateVirtualModuleCode(fullPath, scope, bodyCode, returnExpr) {
  const keys = Object.keys(scope);
  // 注入标准 file:// sourceURL 尾标，保证 Node V8 Profiler 逐用例 Dynamic Contexts 能够归因回真实生产文件，避免沦为匿名 eval 盲区。
  const sourceUrl = `${pathToFileURL(path.resolve(fullPath)).href}?elvesVirtualTsx=1`;
  const factory = new Function(...keys, `${bodyCode}\nreturn ${returnExpr};\n//# sourceURL=${sourceUrl}`);
  return factory(...keys.map(k => scope[k]));
}

export async function loadWorkspaceTsxInNode(relPath, scope, exportNames, repoRoot = path.resolve(import.meta.dirname, "../..")) {
  const { readFile } = await import("node:fs/promises");
  const { transformWithOxc } = await import("vite");
  const fullPath = path.resolve(repoRoot, relPath);
  const src = await readFile(fullPath, "utf8");
  const transformed = await transformWithOxc(src, fullPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
  const bodyCode = transformed.code
    .replace(/^\s*import\s+[\s\S]*?;\s*$/gm, "")
    .replace(/^\s*export\s*\{[\s\S]*?\};\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)\b/g, "");
  const returnExpr = `{ ${exportNames.map(name => `${name}: typeof ${name} !== "undefined" ? ${name} : undefined`).join(", ")} }`;
  return { src, exports: evaluateVirtualModuleCode(fullPath, scope, bodyCode, returnExpr) };
}

export function buildSampleSkillQueuedMessages() {
  return {
    codexQueued: {
      id: "q-codex",
      text: "> [AI] 日志\n\n$fai-ops 排查报错",
      context: {
        quotes: [{ id: "q1", kind: "message", text: "日志" }],
        composerDraft: {
          text: "排查报错",
          skills: [{ name: "fai-ops", path: "/home/u/.codex/skills/fai-ops/SKILL.md", _offset: 0 }],
        },
      },
    },
    claudeQueued: {
      id: "q-claude",
      text: "/fai-ops 排查报错\n\n> [AI] 日志",
      context: {
        quotes: [{ id: "q1", kind: "message", text: "日志" }],
        composerDraft: {
          text: "排查报错",
          skills: [{ name: "fai-ops", command: "fai-ops", backend: "claude", path: "claude-skill:fai-ops", _offset: 0 }],
        },
      },
    },
    agyQueued: {
      id: "q-agy",
      text: "/root-cause-analysis 定位超时\n\n> [AI] 超时栈",
      context: {
        quotes: [{ id: "q1", kind: "message", text: "超时栈" }],
        composerDraft: {
          text: "定位超时",
          skills: [
            {
              name: "root-cause-analysis",
              command: "root-cause-analysis",
              backend: "antigravity",
              path: "antigravity-skill:root-cause-analysis",
              _offset: 0,
            },
          ],
        },
      },
    },
  };
}
