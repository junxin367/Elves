import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import {
  currentModelCatalogCacheVersion,
  deferred,
  eventsClient,
  platform,
  remoteSource,
  sourceSection,
  vm,
} from "./shared-core.mjs";
import {
  connectionDiagnosticsHarness,
} from "./shared-harnesses.mjs";

test("架构重构验收（A1-A4）：统一目录资源内核、单一真相源、权威上下文解析与显式斜杠菜单状态机", async () => {
  const {
    awaitCatalogReplacement, createCatalogBackoff, createSingleFlightTracker, createTimestampedMemoryCache
  } = await import("../../assets/harness/features/composer/catalog-resource.js");
  const {
    deriveSlashMenuViewState, resolveSessionSkillList
  } = await import("../../assets/harness/features/composer/composer-rules.js");

  // 1) A3: createTimestampedMemoryCache 单调防回滚、驱逐代数与 LRU 淘汰
  const store = new Map();
  const evicted = [];
  const cache = createTimestampedMemoryCache({ store, maxEntries: 2 });
  cache.put("k1", { loadedAt: 200, val: "fresh" });
  const kept = cache.put("k1", { loadedAt: 100, val: "stale" });
  assert.equal(kept.val, "fresh", "非强写时旧 loadedAt 绝不得覆盖更新鲜的内存条目");
  assert.equal(cache.peek("k1").val, "fresh");
  let releaseSlow;
  const slowRead = cache.readThroughDisk("k2", () => new Promise(r => { releaseSlow = r; }), {
    validator: v => Boolean(v?.loadedAt)
  });
  cache.evict("k2");
  releaseSlow({ loadedAt: 500, val: "ghost-after-evict" });
  assert.equal(await slowRead, null, "读盘在途期间触发 evict 后，迟到磁盘数据不得写回内存");
  cache.put("k2", { loadedAt: 300, val: "v2" }, { onEvict: k => evicted.push(k) });
  cache.put("k3", { loadedAt: 400, val: "v3" }, { onEvict: k => evicted.push(k) });
  assert.deepEqual(evicted, ["k1"], "超出 maxEntries 时按 LRU 淘汰最旧条目并回调 onEvict");

  // 2) A3: createCatalogBackoff 多键同步指数退避与清零
  const backoff = createCatalogBackoff({ baseMs: 1000, maxMs: 5000 });
  const r1 = backoff.recordFailure(["context:t1", "cwd:/repo"], 10_000);
  assert.equal(r1.failures, 1);
  assert.equal(r1.retryAt, 11_000);
  assert.equal(backoff.canAutoRetry("cwd:/repo", 10_500), false);
  const r2 = backoff.recordFailure("cwd:/repo", 11_000);
  assert.equal(r2.failures, 2);
  assert.equal(r2.retryAt, 13_000);
  backoff.clear(["context:t1", "cwd:/repo"]);
  assert.equal(backoff.canAutoRetry("cwd:/repo", 11_000), true);

  // 3) A3: createSingleFlightTracker 查盘期间 P3→P2 提权、多消费者保护与替换链跟随
  const promoted = [];
  const flight = createSingleFlightTracker({
    promotePriority: (req, prio) => { req.resourcePriority = prio; promoted.push(prio); }
  });
  const releaseHydrate = flight.beginHydrating("k-hyd");
  assert.equal(flight.isPending("k-hyd"), true);
  assert.equal(flight.promote("k-hyd", "foreground"), true, "查盘期间提权须记录 pendingPromotion");
  releaseHydrate();
  assert.equal(flight.resolveEffectiveBackground("k-hyd", { background: true }), false,
    "查盘期间已提权的请求转入网络阶段时必须以 foreground 发起");

  const c1 = new AbortController();
  const d1 = deferred();
  const req1 = d1.promise;
  flight.register("k-chain", req1, { controller: c1, background: true, paneScope: false });
  flight.attachConsumer(req1, { paneScope: true, foreground: true });
  assert.deepEqual(promoted, ["foreground"]);
  assert.equal(req1.paneScope, true);
  flight.abortStaleMainRequests(["k-other"]);
  assert.equal(c1.signal.aborted, false, "已挂载侧边消费者的请求受 paneScope 保护不被主面板切换误杀");

  const c2 = new AbortController();
  const d2 = deferred();
  const req2 = d2.promise;
  c1.abort();
  flight.settle("k-chain", req1);
  flight.register("k-chain", req2, { controller: c2, force: true, background: true, replacedRequest: req1 });
  assert.equal(req2.paneScope, true, "替换请求须自动继承旧请求的 paneScope");
  assert.equal(req2.resourcePriority, "foreground", "替换请求须自动继承旧请求的前台优先级");
  d1.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  d2.resolve({ ok: true, tag: "v2" });
  const followed = await awaitCatalogReplacement(req1);
  assert.deepEqual(followed, { ok: true, tag: "v2" });

  // 4) A1: resolveSessionSkillList 以 skillCatalogs 为单一真相源（即使旧 skillChoices 镜像陈旧也不得遮挡最新目录）
  const catalogs = new Map();
  catalogs.set("cwd:/repo", {
    backend: "codex", globalPaths: ["C:/g/keep.md"],
    data: [{ name: "latest-repo-skill", path: "/repo/latest.md" }]
  });
  const resolved = resolveSessionSkillList("thread:t1", {
    skillScope: "thread:t1",
    skillChoices: [{ name: "stale-mirror-skill", path: "/stale.md" }],
    skillCatalogs: catalogs,
    globalSkillChoices: [{ name: "keep-global", path: "C:/g/keep.md" }, { name: "drop-global", path: "C:/g/drop.md" }],
    skillScopeKey: () => "cwd:/repo"
  });
  assert.deepEqual(resolved.map(s => s.name), ["keep-global", "latest-repo-skill"],
    "共享 skillCatalogs 存在记录时须直接作为单一真相源，不被陈旧 skillChoices 镜像遮挡");

  // 5) A2: deriveSlashMenuViewState 显式状态机跃迁验证
  const sErr = deriveSlashMenuViewState({ phase: "idle", queryKey: "", errorMessage: "" }, {
    queryKey: "0:rev", hasEntries: false, hasSkills: false, catalogUsable: false, catalogPending: false,
    explicitError: "网络异常", reason: "interactive"
  });
  assert.deepEqual(sErr, { phase: "error", queryKey: "0:rev", errorMessage: "网络异常" });
  const sPassiveKeep = deriveSlashMenuViewState(sErr, {
    queryKey: "0:rev", hasEntries: true, hasSkills: false, catalogUsable: false, catalogPending: false,
    explicitError: "", reason: "passive"
  });
  assert.deepEqual(sPassiveKeep, sErr, "同 queryKey 被动重绘且无新目录时保持错误态");
  const sRecovered = deriveSlashMenuViewState(sErr, {
    queryKey: "0:rev", hasEntries: true, hasSkills: true, catalogUsable: true, catalogPending: false,
    explicitError: "", reason: "passive"
  });
  assert.equal(sRecovered.phase, "ready", "目录恢复可用后被动通知自动退出错误态进入 ready");
  const sChangedQuery = deriveSlashMenuViewState(sErr, {
    queryKey: "0:revi", hasEntries: false, hasSkills: false, catalogUsable: false, catalogPending: true,
    explicitError: "", reason: "interactive"
  });
  assert.equal(sChangedQuery.phase, "loading", "查询变化且冷加载在途时进入 loading 阶段");
  const sSilentRefresh = deriveSlashMenuViewState({ phase: "idle", queryKey: "", errorMessage: "" }, {
    queryKey: "0:rev", hasEntries: true, hasSkills: false, catalogUsable: true, catalogPending: true,
    explicitError: "", reason: "interactive"
  });
  assert.equal(sSilentRefresh.phase, "ready", "有可用缓存且后台静默刷新时绝不进入 loading 阶段");

  // 6) R1 审查 P2-1/P2-2/P2-3 回归验证：
  // 6a) pendingPromotions 多键消费不短路、换授权清空、动态键漂移不漏提权
  const promoSet = new Set();
  const driftFlight = createSingleFlightTracker({ pendingPromotionsSet: promoSet });
  const relDrift = driftFlight.beginHydrating("context:thread:drift-1");
  assert.equal(driftFlight.isPending(["cwd:/repo", "context:thread:drift-1"]), true);
  assert.equal(driftFlight.promote(["cwd:/repo", "context:thread:drift-1"], "foreground"), true);
  assert.equal(promoSet.has("context:thread:drift-1"), true);
  promoSet.add("cwd:/repo");
  assert.equal(driftFlight.consumePromotedForeground(["context:thread:drift-1", "cwd:/repo"]), true);
  assert.equal(promoSet.size, 0, "多键消费必须清空全部等价键，不得因逻辑或短路留下残留");
  relDrift();

  // 6b) 冷启动/并发读盘命中缺 fork 的旧 AGY 磁盘缓存仍补发一次 fork 探测
  const agyDiskStore = new Map();
  const agyCalls = [];
  let releaseDiskAgy;
  const agySession = { device: { id: "dev-agy-disk", createdAtMs: 1700000000000 }, readOnly: false };
  const agyScope = "antigravity:antigravity:local:project:proj-agy-disk";
  const agyDiskKey = '["antigravity","antigravity:local","cwd:e:/agy-disk"]';
  agyDiskStore.set(`skills:${agyDiskKey}`, {
    cwd: "E:/agy-disk", loadedAt: Date.now(), epoch: "", backend: "antigravity", instanceId: "antigravity:local",
    globalPaths: [], nativeCapabilities: { goal: true },
    data: [{ name: "disk-cmd", command: "disk-cmd", path: "antigravity-skill:disk-cmd", backend: "antigravity", scope: "native" }],
  });
  const agyCtx = rawVm.createContext({
    Date, Map, Set, Object, Array, JSON, Promise, Math, Number, String, Boolean, RegExp, Error, Symbol, AbortController,
    setTimeout: () => 1, clearTimeout() {}, queueMicrotask,
    document: { hidden: false }, navigator: { onLine: true }, pageLeaving: false,
    connected: true, session: agySession,
    sidebar: { recent: [], pinnedThreads: [], projects: [{ id: "proj-agy-disk", roots: ["E:/agy-disk"], threads: [] }] },
    selectedId: null, creating: true, creationProject: "proj-agy-disk",
    creationBackend: "antigravity", creationInstanceId: "antigravity:local",
    activeBackend: () => "antigravity", activeInstanceId: () => "antigravity:local",
    isClaude: () => false, isAntigravity: () => true,
    backendCapability: () => true, sessionInstanceEnabled: () => true, threadInstanceConfirmed: () => true, threadReadOnly: () => false,
    privateInputScope: s => s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null,
    readMainSessionState: () => ({ selectedId: null, thread: null, creating: true, selectionVersion: 1 }),
    getMainConversationPane: () => ({ state: { threadMissing: false, threadMissingChecking: false } }),
    getMainPaneRef: name => name === "projectSelect" ? { value: "proj-agy-disk" } : null,
    getMainPaneComposer: () => ({ state: { selectedSkills: [] } }),
    getConversationPanesForThread: () => [],
    notifyAllPanesSkillsUpdated() {}, notifySidePanesSkillsUpdated() {},
    loadModels: async () => [], scheduleMessages() {}, updateComposer() {},
    syncAntigravityForkCapability: () => false, promoteReadPriority() {},
    randomId: () => "ep-agy",
    element: () => ({ classList: { add() {} }, setAttribute() {}, innerHTML: "" }),
    icon: () => ({ classList: { add() {} } }), promptOptimizationIcon: () => ({ classList: { add() {} } }),
    SLASH_COMMAND_ALIASES: { compact: ["compact"], promptOptimize: ["optimize"] }, scoreSlashCandidate: () => 1,
    modelContextKey: () => "antigravity:local", modelDefaults: { model: "", reasoningEffort: "" },
    modelsLoadedAt: 0, modelsPromise: null, modelsRetryAt: 0, modelsScope: "", setModelDefaults(v) { return v; },
    readScope: JSON.stringify([agySession.device.id, agySession.device.createdAtMs]),
    readCache: {
      async get(_o, kind, id) {
        if (kind === "skills" && id === agyDiskKey) {
          return await new Promise(r => { releaseDiskAgy = () => r(agyDiskStore.get(`${kind}:${id}`)); });
        }
        return null;
      },
      async put(_o, kind, id, val) { agyDiskStore.set(`${kind}:${id}`, val); return true; },
    },
    optionalCachedRead: p => p,
    cacheDisplayData: (kind, id, val) => { agyDiskStore.set(`${kind}:${id}`, val); },
    api: async (_p, payload, _id, _sig, opts) => {
      agyCalls.push({ payload: { ...payload }, opts: opts || null });
      return {
        ok: true, backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/agy-disk",
        data: [{ name: "disk-cmd", command: "disk-cmd", path: "antigravity-skill:disk-cmd", backend: "antigravity", scope: "native" }],
        nativeCapabilities: { goal: true, fork: true },
      };
    },
  });
  rawVm.runInContext(remoteSource.section("function resolveSessionSkillContext(", "function resolveSessionSkillList("), agyCtx);
  for (const mod of [
    "features/composer/catalog-resource.js", "features/composer/skill-catalog.js",
    "features/composer/skill-context.js", "features/composer/skills.js"
  ]) {
    rawVm.runInContext(remoteSource.moduleText(mod), agyCtx, { filename: mod });
  }
  // 模拟 syncBackendSkills 先发起读盘，期间 ensureAntigravityCommandCatalog 并发到来
  agyCtx.syncBackendSkills({ syncFromComposer: true });
  await new Promise(setImmediate);
  agyCtx.ensureAntigravityCommandCatalog({ interactive: true });
  releaseDiskAgy();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(agyCalls.length, 1, "并发读盘命中缺 fork 的旧磁盘缓存后必须自动补发一次 fork 探测");
  assert.equal(agyCalls[0].payload.forceReload, true);
  assert.equal(agyCalls[0].opts, null, "interactive:true 合并到读盘在途后补探须以前台优先级发出");

  // 6c) userMessageSkillOptions 对 Claude/Antigravity 历史消息及无 threadId 空态隔离：
  // 仅从各自隔离作用域读取（globalSkillChoices: []），无 threadId 直接返回 {}，绝不构造 thread:null 回退读 Codex 全局目录
  const ucSrc = remoteSource.moduleText("features/messages/user-content.js");
  assert.match(ucSrc, /if \(backend === "claude" \|\| backend === "antigravity"\) \{\s*if \(!threadId\) return \{\};/);
  assert.match(ucSrc, /globalSkillChoices:\s*\[\]/);
  assert.match(ucSrc, /const scope = threadId \? `thread:\$\{threadId\}` : "";/);

  // 7) R2 审查 P1-1/P1-2 回归验证：
  // 7a) 活跃实例被禁用时，scheduleCatalogRefresh 不得调度 0ms 定时器造成无限死循环
  let scheduledTimers = 0;
  let disabledInst = true;
  const loopCtx = rawVm.createContext({
    Date, Map, Set, Object, Array, JSON, Promise, Math, Number, String, Boolean, RegExp, Error, Symbol, AbortController,
    setTimeout: () => { scheduledTimers += 1; return 1; }, clearTimeout() {}, queueMicrotask,
    document: { hidden: false }, navigator: { onLine: true }, pageLeaving: false,
    connected: true, session: agySession,
    sidebar: { recent: [{ id: "codex-dis-1", backend: "codex", cwd: "E:/repo-dis" }], pinnedThreads: [], projects: [] },
    selectedId: "codex-dis-1", creating: false, creationProject: "",
    activeBackend: () => "codex", activeInstanceId: () => "codex:local",
    isClaude: () => false, isAntigravity: () => false,
    backendCapability: () => true, sessionInstanceEnabled: () => !disabledInst, threadInstanceConfirmed: () => true, threadReadOnly: () => false,
    privateInputScope: s => s ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null,
    readMainSessionState: () => ({ selectedId: "codex-dis-1", thread: { id: "codex-dis-1", cwd: "E:/repo-dis" }, creating: false, selectionVersion: 1 }),
    getMainConversationPane: () => ({ state: { threadMissing: false, threadMissingChecking: false } }),
    getMainPaneRef: () => null, getMainPaneComposer: () => ({ state: { selectedSkills: [] } }),
    getConversationPanesForThread: () => [],
    notifyAllPanesSkillsUpdated() {}, notifySidePanesSkillsUpdated() {},
    loadModels: async () => [], scheduleMessages() {}, updateComposer() {},
    syncAntigravityForkCapability: () => false, promoteReadPriority() {},
    randomId: () => "ep-loop",
    element: () => ({ classList: { add() {} }, setAttribute() {}, innerHTML: "" }),
    icon: () => ({ classList: { add() {} } }), promptOptimizationIcon: () => ({ classList: { add() {} } }),
    SLASH_COMMAND_ALIASES: { compact: ["compact"], promptOptimize: ["optimize"] }, scoreSlashCandidate: () => 1,
    modelContextKey: () => "codex", modelDefaults: { model: "", reasoningEffort: "", fastModeAvailability: { available: null } },
    modelsLoadedAt: Date.now() - 120 * 60 * 1000, modelsPromise: null, modelsRetryAt: 0, modelsScope: "codex", setModelDefaults(v) { return v; },
    readScope: JSON.stringify([agySession.device.id, agySession.device.createdAtMs]),
    readCache: { async get() { return null; }, async put() { return true; }, async remove() {}, async clear() {} },
    optionalCachedRead: p => p, cacheDisplayData() {}, api: async () => ({ ok: true, data: [] }),
    $: () => null, normalizeRelatedView: () => null, relatedSessionView: null,
    relatedThreadViews: new Map(), threadSubagentCapabilities: new Map(), recentHistoryPage: null, visibleMessageAnchor: () => null,
    modelCatalogCacheVersion: currentModelCatalogCacheVersion,
    setModels() {}, setModelsLoadedAt() {}, setModelsPromise() {}, setModelsRetryAt() {}, setModelLoadError() {}, setModelsScope() {},
  });
  rawVm.runInContext(remoteSource.section("function resolveSessionSkillContext(", "function resolveSessionSkillList("), loopCtx);
  for (const mod of [
    "features/composer/catalog-resource.js", "features/composer/skill-catalog.js",
    "features/composer/skill-context.js", "features/composer/skills.js", "features/session/thread-cache.js"
  ]) {
    rawVm.runInContext(remoteSource.moduleText(mod), loopCtx, { filename: mod });
  }
  rawVm.runInContext(`setGlobalSkillsLoadedAt(${Date.now() - 120 * 60 * 1000});`, loopCtx);
  loopCtx.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "活跃实例已禁用时，scheduleCatalogRefresh 不得调度 0ms 定时刷新避免死循环");
  disabledInst = false;
  loopCtx.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 1, "活跃实例启用时应正常调度目录刷新");

  // 7b) clearReadViews() 换授权时必须同步重置 skillChoices / skillScope / skillLoading / messageSkillLoadScope 与 pendingPromotions
  rawVm.runInContext(`
    setSkillChoices([{ name: "auth-a-skill", path: "/a/SKILL.md" }]);
    setSkillScope("thread:codex-dis-1");
    setSkillLoading({ scope: "thread:codex-dis-1", promise: Promise.resolve(null) });
    setMessageSkillLoadScope("thread:codex-dis-1");
    skillCatalogPendingPromotions.add("cwd:e:/repo-dis");
  `, loopCtx);
  await loopCtx.clearReadViews();
  assert.deepEqual(Array.from(rawVm.runInContext("skillChoices", loopCtx)), [], "clearReadViews 后必须清空主面板 skillChoices 镜像防跨授权串味");
  assert.equal(rawVm.runInContext("skillScope", loopCtx), "", "clearReadViews 后必须清空 skillScope");
  assert.equal(rawVm.runInContext("skillLoading", loopCtx), null, "clearReadViews 后必须清空 skillLoading 防旧 Promise 复用");
  assert.equal(rawVm.runInContext("messageSkillLoadScope", loopCtx), "", "clearReadViews 后必须清空 messageSkillLoadScope");
  assert.equal(rawVm.runInContext("skillCatalogPendingPromotions.size", loopCtx), 0, "clearReadViews 后必须清空 skillCatalogPendingPromotions");

  // 8) R3 审查 P1/P2 回归验证：
  // 8a) activeInstanceId() 为空串且 sessionInstanceEnabled("") 返回 false 时，scheduleCatalogRefresh 不得放行导致 0ms 死循环
  scheduledTimers = 0;
  loopCtx.activeInstanceId = () => "";
  loopCtx.sessionInstanceEnabled = id => Boolean(id);
  loopCtx.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "activeInstanceId() 为空串时必须被实例启用守卫拦截，不得调度 0ms 死循环");
  // 断连态（connected === false）即使模型过期也不得调度刷新
  loopCtx.activeInstanceId = () => "codex:local";
  loopCtx.connected = false;
  loopCtx.scheduleCatalogRefresh();
  assert.equal(scheduledTimers, 0, "connected === false 时不得调度过期模型或 Skill 刷新");

  // 8b) 跨项目侧边面板异步加载目录必须递增 skillRenderVersion，且 conversation-pane.js 按 skillScopeKey 等价匹配触发重绘
  loopCtx.connected = true;
  loopCtx.sidebar = {
    recent: [
      { id: "codex-main-a", backend: "codex", cwd: "E:/repo-a" },
      { id: "codex-side-b", backend: "codex", cwd: "E:/repo-b" },
    ],
    pinnedThreads: [],
    projects: [],
  };
  loopCtx.selectedId = "codex-main-a";
  loopCtx.readMainSessionState = () => ({ selectedId: "codex-main-a", thread: { id: "codex-main-a", cwd: "E:/repo-a" }, creating: false, selectionVersion: 1 });
  loopCtx.api = async () => ({
    ok: true, cwd: "E:/repo-b",
    data: [{ name: "side-skill", path: "E:/repo-b/.codex/skills/side-skill/SKILL.md", scope: "repo" }]
  });
  const verBeforeSide = rawVm.runInContext("skillRenderVersion", loopCtx);
  await loopCtx.loadPaneSkillChoices("thread:codex-side-b", { threadId: "codex-side-b" });
  const verAfterSide = rawVm.runInContext("skillRenderVersion", loopCtx);
  assert.ok(verAfterSide > verBeforeSide, "跨项目侧边面板加载目录后必须递增 skillRenderVersion 驱动历史消息重绘");
  assert.match(
    remoteSource.moduleText("features/conversation/conversation-pane.js"),
    /skillScopeKey\(scope\) === skillScopeKey\(`thread:\$\{id\}`\)/
  );
});


test("新建会话顶部创建说明按所选实例的本机/WSL 环境动态切换", async () => {
  const selector = { value: "codex:local" };
  const titleNode = { textContent: "" };
  const pathNode = { textContent: "" };
  const context = vm.createContext({
    nativeConnectionVersion: 1,
    creating: true,
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    creationProject: "",
    selectionVersion: 1,
    session: { readOnly: false, device: { id: "dev-1" } },
    connected: true,
    relatedSessionView: null,
    sessionInstances: [
      { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", ready: true, legacyDefault: true },
      { id: "claude:local", backend: "claude", label: "Claude", environmentId: "local", distribution: "", ready: true, legacyDefault: false },
      { id: "claude:wsl:ubuntu", backend: "claude", label: "Claude · Ubuntu", environmentId: "wsl:Ubuntu", distribution: "Ubuntu", ready: true, legacyDefault: true },
      { id: "antigravity:wsl:debian", backend: "antigravity", label: "Antigravity · Debian", environmentId: "wsl:Debian", distribution: "Debian", ready: true, legacyDefault: false },
    ],
    appearance: {
      sessionInstances: {
        "codex:local": true,
        "claude:local": true,
        "claude:wsl:ubuntu": true,
        "antigravity:wsl:debian": true,
      },
    },
    $: id => id === "#new-chat-backend" ? selector : id === "#thread-title" ? titleNode : id === "#thread-path" ? pathNode : null,
    readMainSessionState: () => ({ selectedId: context.selectedId, creating: context.creating, selectionVersion: context.selectionVersion }),
    getMainConversationPane: () => ({
      rebind({ threadId, creating }) { context.selectedId = threadId; context.creating = creating === true; },
      bumpBinding() { context.selectionVersion += 1; },
    }),
    getMainPaneRef: key => key === "backendSelect" ? selector : null,
    setCreationInstanceId(v) { context.creationInstanceId = v; },
    assignCreationBackend(v) { context.creationBackend = v; },
    snapshotDraft: () => ({ text: "", attachments: [], skills: [], goalMode: null }),
    rememberDraft() {}, storeDraft() {}, restoreDraft() {},
    resetComposerOptions() {}, closePopup() {}, closeComposerMenus() {},
    renderMessages() {}, updateComposer() {}, renderApprovals() {},
    setSelectOptions: (node, options, value) => { node.value = value; node.selectOptions = options; },
    setSelectValue: (node, value) => { node.value = value; },
    randomId: () => "sel-wsl-path",
    setSuppressAutomaticNewChat() {}, cancelMessageEdit() {}, closeMobileSidebar() {},
    selectedThreadProjectId: () => "", rememberTranscript() {}, clearThreadInlineError() {},
    resetMessages() {}, setEditingQueuedMessage() {},
    setRelatedSessionView() {}, setRelatedReturnTranscript() {}, sessionMenu: null, syncRelatedSessionLayout() {},
    setCreationProject() {}, syncReceiptSelection() {}, syncConnectionForActiveBackend() {},
    syncNewChatHash() {}, sessionTools: null, draftKey: () => "$new",
    renderSidebar() {}, rememberReadingPosition() {},
    modelsLoadedAt: 1, modelsPromise: null, setModelLoadError() {}, setModelsPromise() {}, setModelsRetryAt() {},
    canMainPaneTakeFocus: () => false, focusPromptEnd() {},
  });
  vm.runInContext(sourceSection("function changeCreationB", "function res"), context);
  vm.runInContext(sourceSection("async function startNewChat(", "function canSelectRelatedView("), context);

  // 1) creationLocationText 区分本机与各 WSL 发行版
  assert.equal(context.creationLocationText("codex:local"), "在本机创建会话");
  assert.equal(context.creationLocationText("claude:local"), "在本机创建会话");
  assert.equal(context.creationLocationText("claude:wsl:ubuntu"), "在 WSL（Ubuntu）创建会话");
  assert.equal(context.creationLocationText("antigravity:wsl:debian"), "在 WSL（Debian）创建会话");

  // 2) startNewChat 按当前实例初始化顶部副标题，setCreationBackend 切换时即时同步
  await context.startNewChat("", { focus: false });
  assert.equal(titleNode.textContent, "新建会话");
  assert.equal(pathNode.textContent, "在本机创建会话");

  context.setCreationBackend("claude:wsl:ubuntu");
  assert.equal(pathNode.textContent, "在 WSL（Ubuntu）创建会话");

  context.setCreationBackend("antigravity:wsl:debian");
  assert.equal(pathNode.textContent, "在 WSL（Debian）创建会话");

  context.setCreationBackend("claude:local");
  assert.equal(pathNode.textContent, "在本机创建会话");

  // 3) 若进入新建会话时已选 WSL 实例，startNewChat 直接显示对应 WSL 文案
  context.creationInstanceId = "claude:wsl:ubuntu";
  await context.startNewChat("", { focus: false });
  assert.equal(pathNode.textContent, "在 WSL（Ubuntu）创建会话");

  // 4) 冷启动尚未加载 /api/settings/environments 时：有 session.claudeWslDistribution 显示发行版，未知发行版回退“在 WSL 创建会话”
  const fallbackCtx = vm.createContext({
    nativeConnectionVersion: 1,
    sessionInstances: [],
    session: { claudeInstanceId: "claude:wsl:default", claudeWslDistribution: "Ubuntu-24.04" },
    appearance: {
      sessionInstances: {
        "codex:local": true,
        "claude:wsl:default": true,
        "antigravity:wsl:unknown": true,
        "antigravity:local": true,
      },
    },
  });
  assert.equal(fallbackCtx.creationLocationText("codex:local"), "在本机创建会话");
  assert.equal(fallbackCtx.creationLocationText("antigravity:local"), "在本机创建会话");
  assert.equal(fallbackCtx.creationLocationText("claude:wsl:default"), "在 WSL（Ubuntu-24.04）创建会话");
  assert.equal(fallbackCtx.creationLocationText("antigravity:wsl:unknown"), "在 WSL 创建会话");

  // 5) shell.js onBeforeComposerUpdate 在新建会话态持续同步 #thread-path（覆盖异步加载实例目录补齐发行版名）
  const shellSource = remoteSource.moduleText("features/shell.js");
  assert.match(shellSource, /if\s*\(mainPane\?\.creating\)\s*\{[\s\S]*?creationLocationText\(creationInstanceId\)/);
});


test("browserAppearance 传入 Android 内置浏览器时按背景色预乘合成 rgba 主题色", () => {
  const vars = {
    "--bg": "#222222",
    "--text": "#d4d4d4",
    "--muted": "rgba(212, 212, 212, 0.675)",
    "--line": "rgba(212, 212, 212, 0.084)",
    "--side": "#1d1d1d",
    "--accent": "#0078d4",
  };
  const context = vm.createContext({
    document: { body: {} },
    getComputedStyle: () => ({
      fontSize: "14px",
      getPropertyValue: name => vars[name] || "",
    }),
    window: {},
    navigator: {},
    location: { origin: "https://example.test", href: "https://example.test/" },
  });
  vm.runInContext(platform.replace(/^export /gm, ""), context);
  const dark = context.browserAppearance();
  assert.equal(dark.colors.background, "#222222");
  assert.equal(dark.colors.foreground, "#d4d4d4");
  assert.equal(dark.colors.muted, "#9a9a9a");
  assert.equal(dark.colors.line, "#313131");
  assert.equal(dark.colors.surface, "#1d1d1d");
  assert.equal(dark.colors.accent, "#0078d4");
  assert.equal(dark.fontSize, 14);
  Object.assign(vars, {
    "--bg": "#ffffff",
    "--text": "#1a1c1f",
    "--muted": "rgba(26, 28, 31, 0.621)",
    "--line": "rgba(26, 28, 31, 0.078)",
    "--side": "#f6f6f6",
  });
  const light = context.browserAppearance();
  assert.equal(light.colors.muted, "#717274");
  assert.equal(light.colors.line, "#ededee");

  // 扩展色值格式（#rgba / #rrggbbaa / transparent / 百分比 RGB / 科学计数法）与畸形色值降级
  assert.equal(context.browserHexColor("#fff8", "#202020"), "#979797");
  assert.equal(context.browserHexColor("#ffffff80", "#202020"), "#909090");
  assert.equal(context.browserHexColor("transparent", "#222222"), "#222222");
  assert.equal(context.browserHexColor("rgb(100% 0% 0% / 50%)", "#202020"), "#901010");
  assert.equal(context.browserHexColor("rgba(255, 255, 255, 5e-1)", "#202020"), "#909090");
  assert.equal(context.browserHexColor("rgba(., 0, 0, 0.5)", "#202020"), "");
  assert.equal(context.browserHexColor("rgba(255, 255, 255, 0.5)", ""), "");

  // 深色底色下 CSS 变量缺失或为不支持色域时，降级采用深色默认色而非浅色黑字
  Object.assign(vars, {
    "--bg": "#1e1e1e",
    "--text": "oklch(0.9 0 0)",
    "--muted": "rgba(., 0, 0, 0.5)",
    "--line": "",
    "--side": "",
    "--accent": "",
  });
  const darkFallback = context.browserAppearance();
  assert.equal(darkFallback.colors.background, "#1e1e1e");
  assert.equal(darkFallback.colors.foreground, "#e5e5e5");
  assert.equal(darkFallback.colors.muted, "#9a9a9a");
  assert.equal(darkFallback.colors.line, "#333333");
  assert.equal(darkFallback.colors.surface, "#242424");
  assert.equal(darkFallback.colors.accent, "#4da3ff");
});


test("定时任务项目菜单与新建会话项目菜单对齐：顶部固定“不在项目中工作”、不计入搜索门槛、搜索回车选中首个命中项且单行省略不换行", async () => {
  const scheduledSrc = remoteSource.moduleText("features/scheduled-tasks.js");

  // 1) scheduledProjectOptions 与触发器契约
  const projects = [
    { id: "p-dup-1", name: "同名项目", roots: ["E:/repo/one"] },
    { id: "p-dup-2", name: "同名项目", roots: ["E:/repo/two"] },
    { id: "p-long", name: "超长项目名称用于验证菜单单行超出隐藏不要换行展示效果", roots: ["E:/repo/long"] },
    { id: "p-syn", name: "合成目录", roots: ["E:/tmp"], synthetic: true },
  ];
  const optCtx = vm.createContext({ sidebar: { projects } });
  vm.runInContext(
    sourceSection("function scheduledWorkspaceProjects(", "function scheduledParseWeekdayList("),
    optCtx
  );
  const options = optCtx.scheduledProjectOptions("p-missing");
  assert.equal(options[0].value, "");
  assert.equal(options[0].label, "不在项目中工作");
  assert.equal(options[0].icon, "close");
  assert.equal(options[0].header, true, "定时任务项目菜单须将“不在项目中工作”固定在顶部");
  assert.deepEqual(
    Array.from(options.slice(1), o => o.value),
    ["p-dup-1", "p-dup-2", "p-long", "p-missing"],
    "合成项目应过滤，已保存缺失项目仍保留兜底项"
  );
  assert.equal(options[1].description, "E:/repo/one");
  assert.equal(options[3].description, "");
  assert.equal(options[3].title, "超长项目名称用于验证菜单单行超出隐藏不要换行展示效果");
  assert.ok(options.slice(1).every(o => o.searchText === undefined && o.searchLabelOnly === true),
    "定时任务项目选项不得注入路径 searchText，且须仅按项目名搜索");

  assert.match(scheduledSrc, /projectSelect\.popupClassName\s*=\s*"project-picker-popup"/);
  assert.match(scheduledSrc, /projectSelect\.popupWidth\s*=\s*400/);
  assert.match(scheduledSrc, /projectSelect\.popupMaxHeight\s*=\s*400/);
  assert.match(scheduledSrc, /projectSelect\.selectFocusSearch\s*=/);
  assert.doesNotMatch(scheduledSrc, /独立工作区（不绑定项目）/);
  assert.doesNotMatch(scheduledSrc, /projectSelect\.selectSearchPlaceholder\s*=\s*"搜索项目"/);

  // 2) ui/popup.js 运行时：header: true 固定在 .popup-options 之前、不计入 9 项搜索门槛、搜索后回车提交首个命中项目
  class MiniNode {
    constructor(tag, className = "", text = "") {
      this.tag = tag;
      this.tagName = tag.toUpperCase();
      this.className = className;
      this.textContent = text;
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.disabled = false;
      this.hidden = false;
      this.value = "";
      this.title = "";
      this.scrollTop = 0;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.add(n));
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach(n => set.delete(n));
          this.className = [...set].join(" ");
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: name => this.className.split(/\s+/).includes(name),
      };
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentElement = this;
        n.isConnected = true;
        this.children.push(n);
      }
    }
    insertBefore(child, ref) {
      if (!child) return;
      child.parentElement = this;
      child.isConnected = true;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
    }
    replaceChildren(...nodes) {
      this.children.forEach(c => { c.parentElement = null; });
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
    contains(target) {
      if (target === this) return true;
      return this.children.some(c => c.contains?.(target));
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    closest() { return null; }
    focus() { doc.activeElement = this; this.onfocus?.(); }
    setSelectionRange() {}
    click() { if (!this.disabled) this.onclick?.({}); }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 100, top: 100, right: 300, bottom: 136, width: 200, height: 36 }; }
    querySelectorAll(selector) {
      const result = [];
      const visit = node => {
        for (const child of node.children) {
          if (matches(child, selector)) result.push(child);
          visit(child);
        }
      };
      const matchesSimple = (node, part) => {
        let rest = part.trim();
        if (rest.startsWith("button")) {
          if (node.tag !== "button") return false;
          rest = rest.slice("button".length);
        }
        if (rest.includes(":not(:disabled)")) {
          if (node.disabled) return false;
          rest = rest.replace(":not(:disabled)", "");
        }
        const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
        for (const m of clsMatches) {
          if (!node.classList.contains(m[1])) return false;
        }
        const attrMatch = rest.match(/\[(aria-selected|aria-checked)="true"\]/);
        if (attrMatch && node.getAttribute(attrMatch[1]) !== "true") return false;
        return true;
      };
      const matches = (node, sel) => sel.split(",").some(group => {
        const parts = group.trim().split(/\s+/);
        if (parts.length === 1) return matchesSimple(node, parts[0]);
        if (!matchesSimple(node, parts[parts.length - 1])) return false;
        let p = node.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
          while (p && !matchesSimple(p, parts[i])) p = p.parentElement;
          if (!p) return false;
          p = p.parentElement;
        }
        return true;
      });
      visit(this);
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const el = (tag, className, text) => new MiniNode(tag, className, text);
  const btn = (text, label, action, className) => {
    const node = el("button", className, text);
    node.setAttribute("aria-label", label);
    node.onclick = action;
    return node;
  };
  const doc = { activeElement: null, body: el("body"), documentElement: { dataset: {} }, querySelector: () => null };
  const committed = [];
  const popupCtx = vm.createContext({
    AbortController, setTimeout, clearTimeout,
    window: { innerWidth: 1280, innerHeight: 800 },
    document: doc,
    element: el,
    button: btn,
    icon: name => el("span", "ui-icon", name),
    menuHorizontalLeft: () => 100,
  });
  vm.runInContext(
    remoteSource.moduleText("ui/menu-parts.js").replace(/^import .*$/gm, "").replace(/^export /gm, "")
    + "\n"
    + remoteSource.moduleText("ui/popup.js").replace(/^import .*$/gm, "").replace(/^export /gm, "")
    + "\nglobalThis.getActivePopup = () => activePopup;",
    popupCtx
  );
  popupCtx.registerSelectCommitter((_trigger, value) => {
    committed.push(value);
    _trigger.value = value;
    return true;
  });

  // 8 个项目 + 1 个顶部固定项：业务候选为 8，不显示搜索框
  const trigger8 = el("button", "scheduled-select");
  trigger8.searchMode = "auto";
  trigger8.popupClassName = "project-picker-popup";
  trigger8.value = "";
  trigger8.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    ...Array.from({ length: 8 }, (_, i) => ({ value: `p-${i}`, label: `Project-${i}`, title: `Project-${i}`, icon: "folder" })),
  ];
  popupCtx.openPopup(trigger8);
  const popup8 = popupCtx.getActivePopup();
  assert.equal(popup8.input, null, "顶部固定项不得计入自动搜索 9 项门槛");
  assert.equal(popup8.list.classList.contains("has-header"), true);
  assert.equal(popup8.list.children[0].classList.contains("popup-option-header"), true, "顶部固定项须位于滚动容器之前");
  assert.equal(popup8.list.children[1].classList.contains("popup-options"), true);
  assert.equal(popup8.list.children[0].dataset.value, "");
  assert.equal(popup8.list.children[0].getAttribute("aria-selected"), "true");
  popupCtx.closePopup(false, { immediate: true });

  // 9 个项目 + 1 个顶部固定项：显示搜索框，搜索后顶部固定项仍保留，按 Enter 优先选中首个命中项目
  const trigger9 = el("button", "scheduled-select");
  trigger9.searchMode = "auto";
  trigger9.selectFocusSearch = () => true;
  trigger9.popupClassName = "project-picker-popup";
  trigger9.value = "p-0";
  trigger9.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    ...Array.from({ length: 9 }, (_, i) => ({ value: `p-${i}`, label: `Project-${i}`, title: `Project-${i}`, icon: "folder" })),
  ];
  popupCtx.openPopup(trigger9);
  const popup9 = popupCtx.getActivePopup();
  const searchInput = popup9.input;
  assert.ok(searchInput, "9 个项目应自动显示搜索框");
  assert.equal(searchInput.placeholder, "搜索项目名称");
  assert.equal(doc.activeElement, searchInput, "PC 应自动聚焦搜索框");

  searchInput.value = "Project-7";
  searchInput.oninput({ isComposing: false });
  assert.equal(popup9.list.children[0].classList.contains("popup-option-header"), true, "搜索后“不在项目中工作”仍固定在顶部");
  assert.equal(popup9.list.children[1].querySelectorAll("button").length, 1);
  assert.equal(popup9.list.children[1].querySelector("button").dataset.value, "p-7");
  assert.equal(popup9.list.children[1].querySelector(".menu-item-name").title, "Project-7");

  popup9.node.onkeydown({
    target: searchInput,
    key: "Enter",
    isComposing: false,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(committed, ["p-7"], "搜索后在输入框直接回车应提交首个命中的项目而非顶部固定项");

  // 2.1) 仅按项目名搜索：不匹配 roots/cwd 及同名项目用于展示区分的路径 description
  popupCtx.closePopup(false, { immediate: true });
  const triggerNameOnly = el("button", "scheduled-select");
  triggerNameOnly.searchMode = "on";
  triggerNameOnly.popupClassName = "project-picker-popup";
  triggerNameOnly.value = "";
  triggerNameOnly.selectOptions = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    { value: "p-zero", label: "ZeroOne", title: "ZeroOne", description: "", searchLabelOnly: true, icon: "folder" },
    { value: "p-dup-git", label: "sc_code", title: "sc_code", description: "E:\\code\\junes\\github\\sc_code", searchLabelOnly: true, icon: "folder" },
    { value: "p-dup-d", label: "sc_code", title: "sc_code", description: "D:\\code\\sc\\sc_code", searchLabelOnly: true, icon: "folder" },
    { value: "p-gitnest", label: "GitNest", title: "GitNest", description: "", searchLabelOnly: true, icon: "folder" },
  ];
  popupCtx.openPopup(triggerNameOnly);
  const nameOnlyPopup = popupCtx.getActivePopup();
  nameOnlyPopup.input.value = "git";
  nameOnlyPopup.input.oninput({ isComposing: false });
  assert.deepEqual(
    Array.from(nameOnlyPopup.list.children[1].querySelectorAll("button"), node => node.dataset.value),
    ["p-gitnest"],
    "搜索 git 时不得命中路径或同名项目 description 中含 github 的其他项目"
  );

  // 3) 样式契约：顶部固定分隔线 + 单行超出隐藏不换行
  const sheet = loadHarnessCss();
  for (const sel of [".ui-popup .popup-list.has-header", ".ui-popup .popup-list.has-footer"]) {
    assert.equal(sheet.hasDeclaration(sel, "display", "flex"), true);
    assert.equal(sheet.hasDeclaration(sel, "flex-direction", "column"), true);
    assert.equal(sheet.hasDeclaration(sel, "overflow", "hidden"), true);
  }
  assert.equal(sheet.hasDeclaration(".ui-popup .popup-option-header", "flex-shrink", "0"), true);
  assert.equal(sheet.hasDeclaration(".ui-popup .popup-option-footer", "flex-shrink", "0"), true);
  assert.equal(sheet.hasDeclaration(".project-picker-popup .popup-option-header", "margin-bottom", "4px"), true);
  assert.equal(sheet.hasDeclaration(".project-picker-popup .popup-option-header", "border-bottom", "1px solid var(--line)"), true);
  for (const sel of [
    ".project-picker-popup .popup-option-label > .menu-item-name",
    ".project-picker-popup .popup-option-label > .menu-description",
  ]) {
    assert.equal(sheet.hasDeclaration(sel, "display", "block"), true);
    assert.equal(sheet.hasDeclaration(sel, "min-width", "0"), true);
    assert.equal(sheet.hasDeclaration(sel, "overflow", "hidden"), true);
    assert.equal(sheet.hasDeclaration(sel, "text-overflow", "ellipsis"), true);
    assert.equal(sheet.hasDeclaration(sel, "white-space", "nowrap"), true);
  }
});


test("SharedWorker 启动无响应时不受 15s 轮询 resume-open 影响，10s 内自动降级到直连通道", async () => {
  const h = await connectionDiagnosticsHarness();
  let fallbacks = 0;
  h.context.SharedWorker = class {
    constructor() {
      this.port = { postMessage() {}, start() {}, close() {} };
    }
  };
  h.context.observeChannelConfiguration = () => () => {};
  h.context.createChannelEventStream = () => {
    fallbacks++;
    return { readyState: 1, close() {} };
  };
  h.load(eventsClient);
  const stream = h.context.createRemoteEventStream();
  h.advance(5000);
  stream.noteNetworkChange({ reason: "resume-open", online: true });
  let watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
  assert.ok(watcher);
  h.timers.delete(watcher[0]); watcher[1].callback();
  assert.equal(stream.transport, "shared-worker", "5s 时尚未达到 10s 启动超时");

  h.advance(5000);
  stream.noteNetworkChange({ reason: "resume-open", online: true });
  watcher = [...h.timers.entries()].find(([, timer]) => timer.delay === 5000);
  assert.ok(watcher);
  h.timers.delete(watcher[0]); watcher[1].callback();
  assert.equal(fallbacks, 1, "达到 10s 启动超时后必须降级到直连 WebSocket");
  assert.equal(stream.transport, "fallback");
  assert.ok(h.logs.some(event => event.name === "worker.timeout" && event.fields.reason === "worker-timeout"));
  stream.close();
});


test("工作区与独立文件预览页统一禁用普通 F5 及其他 F5 组合，仅放行纯 Ctrl+F5", async () => {
  const globalInputSrc = await readFile(new URL("../../assets/harness/features/global-input.js", import.meta.url), "utf8");
  const workspacePreviewSrc = await readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8");
  const desktopRsSrc = await readFile(new URL("../../apps/elves/src-tauri/src/desktop.rs", import.meta.url), "utf8");

  // 1) 工作区 global-input.js：在 window 捕获阶段测试各种 F5 组合
  const winCaptureListeners = new Map();
  const docListeners = new Map();
  const context = vm.createContext({
    document: {
      documentElement: { dataset: { inputModality: "pointer" } },
      querySelector: () => null,
      addEventListener(type, fn, opts) {
        const key = `${type}:${opts === true || opts?.capture ? "capture" : "bubble"}`;
        if (!docListeners.has(key)) docListeners.set(key, []);
        docListeners.get(key).push(fn);
      },
    },
    window: {
      addEventListener(type, fn, opts) {
        const key = `${type}:${opts === true || opts?.capture ? "capture" : "bubble"}`;
        if (!winCaptureListeners.has(key)) winCaptureListeners.set(key, []);
        winCaptureListeners.get(key).push(fn);
      },
    },
    queueMicrotask,
    checkModelMenuFocus() {},
    $: () => null,
    dismissOverlaysOutside() {},
    dismissUnfocusedOverlays() {},
    eventPathNodes: () => [],
    handleOverlayEscape: () => false,
    pathMatchesSelector: () => false,
    resolvePaneFromEvent: () => null,
    handleSideThreadShortcut: () => false,
    isComputerUseActive: () => false,
    queueDrag: null,
    relatedSessionView: null,
    sideCreationView: null,
  });
  const bodyStart = globalInputSrc.indexOf("export function installGlobalInputHandlers()");
  const bodyEnd = globalInputSrc.indexOf("function checkModelMenuFocus()");
  vm.runInContext(globalInputSrc.slice(bodyStart, bodyEnd).replace(/^export /, ""), context);
  context.installGlobalInputHandlers();

  const dispatchKey = (props) => {
    let prevented = 0;
    let stopped = 0;
    const ev = {
      key: "F5",
      code: "F5",
      keyCode: 116,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      preventDefault() { prevented++; },
      stopImmediatePropagation() { stopped++; },
      ...props,
    };
    for (const fn of winCaptureListeners.get("keydown:capture") || []) fn(ev);
    return { prevented, stopped };
  };

  assert.equal(dispatchKey({}).prevented, 1, "裸 F5 必须被阻止");
  assert.equal(dispatchKey({ shiftKey: true }).prevented, 1, "Shift+F5 必须被阻止");
  assert.equal(dispatchKey({ altKey: true }).prevented, 1, "Alt+F5 必须被阻止");
  assert.equal(dispatchKey({ metaKey: true }).prevented, 1, "Meta+F5 必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true, shiftKey: true }).prevented, 1, "Ctrl+Shift+F5 必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true, altKey: true }).prevented, 1, "Ctrl+Alt+F5 必须被阻止");
  assert.equal(dispatchKey({ isComposing: true }).prevented, 1, "输入法组合态按裸 F5 也必须被阻止");
  assert.equal(dispatchKey({ ctrlKey: true }).prevented, 0, "纯 Ctrl+F5 必须放行");
  assert.equal(dispatchKey({ key: "r", code: "KeyR", keyCode: 82, ctrlKey: true }).prevented, 0, "其他快捷键不受影响");

  // 2) 独立文件预览页与桌面端 WebView2 加速键同步覆盖同一规则
  assert.match(workspacePreviewSrc, /const blockF5Shortcut = event =>[\s\S]*event\.ctrlKey && !event\.shiftKey && !event\.altKey && !event\.metaKey/);
  assert.match(desktopRsSrc, /fn should_block_f5_accelerator\([\s\S]*VK_F5 as u32[\s\S]*!\(ctrl && !shift && !alt && !meta\)/);
  assert.match(desktopRsSrc, /add_AcceleratorKeyPressed/);
});


test("会话实例页已有目录时进入页面后台静默强扫、15 秒内防抖，点击重新读取立即强扫并更新 WSL 列表", async () => {
  const [badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode, cacheCode, pageCode] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/badge.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/button.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/switch.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/state-block.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/position.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/ui/select.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings-cache.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8"),
  ]);
  const stripModule = source => source
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");

  const element = (tag, className = "", textContent = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = {
      tag: String(tag).toLowerCase(), tagName: String(tag).toUpperCase(),
      className: [...classes].join(" "), textContent, children: [], attrs: {}, dataset: {},
      style: {}, hidden: false, disabled: false, checked: false, value: "", isConnected: true,
      parentElement: null,
      classList: {
        add(...names) { for (const n of names) classes.add(n); node.className = [...classes].join(" "); },
        remove(...names) { for (const n of names) classes.delete(n); node.className = [...classes].join(" "); },
        toggle(n, force) { const next = force === undefined ? !classes.has(n) : Boolean(force); next ? classes.add(n) : classes.delete(n); node.className = [...classes].join(" "); return next; },
        contains(n) { return classes.has(n); },
      },
      append(...items) { for (const c of items) if (c != null) { if (typeof c === "object") c.parentElement = this; this.children.push(c); } },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      removeAttribute(k) { delete this.attrs[k]; },
      hasAttribute(k) { return Object.hasOwn(this.attrs, k); },
      addEventListener() {}, removeEventListener() {}, focus() {}, blur() {},
      remove() { this.isConnected = false; },
      closest() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 }; },
    };
    return node;
  };
  const button = (text, label, onclick, className = "") => {
    const node = element("button", className, text);
    node.onclick = onclick;
    node.setAttribute("aria-label", label);
    return node;
  };

  let instances = [
    { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "codex.exe", installed: true, ready: true },
    { id: "claude:wsl:old", backend: "claude", label: "Claude · claude-us", environmentId: "wsl:claude-us", distribution: "claude-us", user: "junes", home: "/home/junes", executable: "/home/junes/.local/bin/claude", installed: true, ready: true },
  ];
  const loadCalls = [];
  const nextCatalogs = [
    [
      { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "codex.exe", installed: true, ready: true },
      { id: "claude:wsl:new1", backend: "claude", label: "Claude · wsl-cc-us", environmentId: "wsl:wsl-cc-us", distribution: "wsl-cc-us", user: "junes", home: "/home/junes", executable: "/home/junes/.local/bin/claude", installed: true, ready: true },
    ],
    [
      { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "codex.exe", installed: true, ready: true },
      { id: "claude:wsl:new1", backend: "claude", label: "Claude · wsl-cc-us", environmentId: "wsl:wsl-cc-us", distribution: "wsl-cc-us", user: "junes", home: "/home/junes", executable: "/home/junes/.local/bin/claude", installed: true, ready: true },
      { id: "antigravity:wsl:new2", backend: "antigravity", label: "Antigravity · wsl-elves-us", environmentId: "wsl:wsl-elves-us", distribution: "wsl-elves-us", user: "elves-test", home: "/home/elves-test", executable: "/home/elves-test/.local/bin/agy", installed: true, ready: true },
    ],
  ];
  const makeRecord = id => {
    const inst = instances.find(item => item.id === id) || instances[0];
    return {
      ok: true, instanceId: id, backend: inst.backend, revision: "r1", preferenceRevision: "p1", readOnly: false,
      settings: { hiddenModelIds: [] },
      availableModels: [],
      runtime: { installed: true, updating: false },
    };
  };
  const storage = new Map();
  const body = element("body");
  const context = rawVm.createContext({
    Set, Map, JSON, String, Number, Object, Array, Promise, Error, DOMException, Boolean, Math, Date,
    AbortController, setTimeout, clearTimeout,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: { body, documentElement: { dataset: {} }, activeElement: null, createTextNode: text => ({ textContent: String(text) }), querySelector: () => null },
    element, button, icon: name => element("span", `ui-icon ${name}`),
    confirmAction: async () => true, openSettingsPrompt() {}, createModalDialog() {}, copyText: async () => true,
    session: { scope: "local", transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: {} },
    connected: true, nativeConnectionVersion: 1, readCache: null,
    loadModels: async () => [], refreshSkillCatalog: async () => {}, updateComposer() {},
    privateInputScope: s => s?.scope || "", activeInstanceId: () => "codex:local",
    availableSessionInstances: () => instances,
    get sessionInstances() { return instances; },
    sessionInstanceEnabled: () => true,
    loadSessionInstances: async force => {
      loadCalls.push(force);
      if (nextCatalogs.length) instances = nextCatalogs.shift();
      return { instances };
    },
    setInstanceDisplay: async () => {}, invalidateModelSettings() {},
    readMainComposerState: () => ({ selectedEffort: "" }), setSelectedEffort() {},
    effortLabels: { low: "低", medium: "中", high: "高", xhigh: "极高", ultra: "Ultra" },
    sharedSettingsWritable: () => true,
    sharedSettingsState: { epoch: "e1", instanceRevision: 1, settings: {} },
    subscribeSharedSettings: () => () => {},
    notice() {},
    api: async (path, payload) => {
      if (path === "/api/settings/instance") return makeRecord(payload.instanceId);
      throw new Error(`unexpected api ${path}`);
    },
  });
  rawVm.runInContext(
    [badgeCode, buttonCode, switchCode, stateBlockCode, menuPartsCode, positionCode, popupCode, selectCode, cacheCode, pageCode].map(stripModule).join("\n"),
    context
  );
  const page = element("div", "appearance-settings-page");
  body.append(page);
  const mounted = context.mountInstanceSettingsPage({ page, section: "general" });
  const findById = id => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const c of node.children || []) if (c && typeof c === "object") stack.push(c);
    }
    return null;
  };
  const findReloadButton = () => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.tag === "button" && node.getAttribute("aria-label") === "重新读取当前实例设置") return node;
      for (const c of node.children || []) if (c && typeof c === "object") stack.push(c);
    }
    return null;
  };

  // 1) 已有 sessionInstances 时进入「会话实例」页，后台静默强扫并自动同步新 WSL、移除旧 WSL
  await mounted.show(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadCalls, [true], "已有目录进入会话实例页须后台触发一次 force=true 强扫");
  const selectNode = findById("settings-general-instance");
  assert.deepEqual(selectNode.selectOptions.map(o => o.value), ["codex:local", "claude:wsl:new1"]);

  // 2) 15 秒内再次切回会话实例页命中静默防抖，不重复拉起 wsl.exe
  await mounted.show(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadCalls, [true], "15 秒冷却内重复进入会话实例页不应重复强扫");

  // 3) 点击底部「重新读取」绕过冷却立即强扫目录并同步最新新增 WSL
  const reloadBtn = findReloadButton();
  assert.ok(reloadBtn);
  reloadBtn.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadCalls, [true, true], "点击重新读取必须立即触发 force=true 目录重扫");
  assert.deepEqual(selectNode.selectOptions.map(o => o.value), ["codex:local", "claude:wsl:new1", "antigravity:wsl:new2"]);
  mounted.dispose();
});


test("独立桌面客户端自动主题优先跟随 Windows 原生系统主题且不污染共享 Profile，与 Android 光感/时间逻辑彻底隔离", async () => {
  const [desktopRs, bridgeJs, themeJs, applyJs] = await Promise.all([
    readFile(new URL("../../apps/elves/src-tauri/src/desktop.rs", import.meta.url), "utf8"),
    readFile(new URL("../../apps/elves/web/theme-bridge.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/appearance/theme.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/appearance/apply.js", import.meta.url), "utf8"),
  ]);

  // 1) 桌面壳不再通过 window.set_theme 污染共享 WebView2 Profile，并在 ThemeChanged 后主线程恢复 AUTO + 推送系统主题
  const desktopCodeLines = desktopRs.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(desktopCodeLines, /window\.set_theme\(/, "桌面壳不得调用 window.set_theme 防止污染共享 WebView2 Profile");
  assert.match(desktopRs, /fn apply_native_titlebar_dark_mode\([\s\S]*DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(desktopRs, /WindowEvent::ThemeChanged\(theme\)[\s\S]*run_on_main_thread[\s\S]*ensure_webview_auto_color_scheme[\s\S]*__ELVES_SET_SYSTEM_THEME__/);
  assert.match(bridgeJs, /getSystemTheme:\s*\(\)\s*=>\s*nativeSystemTheme/);
  assert.match(bridgeJs, /elves-system-theme-change/);

  // 2) 验证三端行为隔离：独立桌面端 / 普通网页 / Android App
  const listeners = new Map();
  let isAndroid = false, mediaDark = false;
  const root = { dataset: {}, style: { setProperty() {} }, classList: { add() {}, remove() {} }, addEventListener() {} };
  const win = {
    top: null,
    __ELVES_NATIVE_SYSTEM_THEME__: "dark",
    __TAURI__: { core: { invoke: async () => {} } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
    },
    matchMedia: () => ({ matches: mediaDark, addEventListener() {} }),
    requestAnimationFrame: () => {},
    getComputedStyle: () => ({ colorScheme: "", getPropertyValue: () => "", backgroundColor: "", color: "" }),
  };
  win.top = win;
  const bridgeCtx = rawVm.createContext({
    window: win,
    document: { readyState: "complete", visibilityState: "visible", documentElement: root, addEventListener() {} },
    MutationObserver: class { observe() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    matchMedia: win.matchMedia,
    requestAnimationFrame: win.requestAnimationFrame,
    getComputedStyle: win.getComputedStyle,
    Object, Set, JSON, String, Number, Math, Array,
  });
  rawVm.runInContext(bridgeJs, bridgeCtx);
  assert.equal(win.__ELVES_CLIENT__.getSystemTheme(), "dark", "桌面桥应暴露初始 Windows 深色系统主题");

  // 用最小上下文运行 theme.js 的 systemAppearanceTheme 与 automaticAppearanceTheme
  const sysFn = themeJs.slice(
    themeJs.indexOf("export function systemAppearanceTheme("),
    themeJs.indexOf("export function defaultAppearance(")
  ).replace(/^export /, "");
  const autoFn = themeJs.slice(
    themeJs.indexOf("export function automaticAppearanceTheme("),
    themeJs.indexOf("export function mixColor(")
  ).replace(/^export /, "");
  const themeCtx = rawVm.createContext({
    globalThis: win,
    matchMedia: () => ({ matches: mediaDark }),
    isAndroidContainer: () => isAndroid,
    appearance: { theme: "light" },
    automaticThemeAtNight: date => date.getHours() < 8 || date.getHours() >= 21,
    ambientLightStatus: { supported: false, lux: null },
    automaticThemeThresholds: () => ({ lightLux: 20, darkLux: 10 }),
    automaticThemeLuxShift: 0,
    automaticThemeLightDrop: 0,
  });
  rawVm.runInContext(`${sysFn}\n${autoFn}`, themeCtx);

  // 独立桌面客户端：即便 matchMedia 被旧缓存污染返回 false，仍必须严格跟随 Windows 原生深色
  mediaDark = false;
  assert.equal(themeCtx.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")), "dark",
    "独立桌面端自动主题在白天且 matchMedia=false 时仍须按原生 Windows 深色返回 dark");

  // Windows 系统实时切回浅色时，桥更新并派发 elves-system-theme-change
  let eventCount = 0;
  win.addEventListener("elves-system-theme-change", () => { eventCount++; });
  win.__ELVES_SET_SYSTEM_THEME__("light");
  assert.equal(eventCount, 1);
  assert.equal(themeCtx.automaticAppearanceTheme(new Date("2026-12-08T23:00:00")), "light",
    "独立桌面端在夜间若 Windows 系统为浅色，仍须跟随系统返回 light");

  // Android App：彻底隔离，白天返回 light、夜间无光感返回 dark，不受桌面桥干扰
  isAndroid = true;
  win.__ELVES_SET_SYSTEM_THEME__("dark");
  assert.equal(themeCtx.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")), "light",
    "Android App 白天必须保持原有时间逻辑返回 light，不受桌面桥影响");
  win.__ELVES_SET_SYSTEM_THEME__("light");
  assert.equal(themeCtx.automaticAppearanceTheme(new Date("2026-12-08T22:00:00")), "dark",
    "Android App 21:00 后必须保持原有夜间逻辑返回 dark，不受桌面桥影响");

  // 普通网页 / PWA（无 __ELVES_CLIENT__）：回退浏览器 matchMedia
  isAndroid = false;
  const webCtx = rawVm.createContext({
    globalThis: {},
    matchMedia: () => ({ matches: true }),
    isAndroidContainer: () => false,
    appearance: { theme: "light" },
  });
  rawVm.runInContext(`${sysFn}\n${autoFn}`, webCtx);
  assert.equal(webCtx.automaticAppearanceTheme(new Date("2026-12-08T12:00:00")), "dark",
    "普通网页无桌面桥时继续按浏览器 matchMedia 跟随系统");
  assert.match(applyJs, /addEventListener\("elves-system-theme-change"/);
});


test("Android 主程序系统栏 v2 协议支持背景图与透明度顶底亮度采样、旧 APK 降级及安全区 CSS 契约", async () => {
  // 1. platform.js：旧版 APK（无 __ELVES_ANDROID_SYSTEM_BARS_V2__）仍仅发送 2 字段，确保旧版 validSystemBars 不拒收
  const legacyPosted = [];
  const legacyCtx = vm.createContext({
    ElvesAndroid: { postMessage: message => { legacyPosted.push(JSON.parse(message)); } }
  });
  legacyCtx.globalThis = legacyCtx;
  vm.runInContext(platform.replace(/^export /gm, ""), legacyCtx);
  assert.equal(legacyCtx.syncAndroidSystemBars("#171717", { statusBarLight: true, navigationBarLight: false }), true);
  assert.deepEqual(legacyPosted, [{ type: "system-bars", background: "#171717" }],
    "旧版 APK 不应附带 statusBarLight/navigationBarLight 避免被旧版长度校验拦截");

  // 2. platform.js：新版 APK（__ELVES_ANDROID_SYSTEM_BARS_V2__ = true）发送顶/底独立明暗并按完整签名去重
  const v2Posted = [];
  const v2Ctx = vm.createContext({
    __ELVES_ANDROID_SYSTEM_BARS_V2__: true,
    ElvesAndroid: { postMessage: message => { v2Posted.push(JSON.parse(message)); } }
  });
  v2Ctx.globalThis = v2Ctx;
  vm.runInContext(platform.replace(/^export /gm, ""), v2Ctx);
  assert.equal(v2Ctx.syncAndroidSystemBars("#171717", { statusBarLight: false, navigationBarLight: false }), true);
  assert.equal(v2Ctx.syncAndroidSystemBars("#171717", { statusBarLight: false, navigationBarLight: false }), true);
  assert.equal(v2Ctx.syncAndroidSystemBars("#171717", { statusBarLight: true, navigationBarLight: false }), true,
    "底色不变但背景图/透明度使顶部变亮时必须重新发送 system-bars");
  assert.deepEqual(v2Posted, [
    { type: "system-bars", background: "#171717", statusBarLight: false, navigationBarLight: false },
    { type: "system-bars", background: "#171717", statusBarLight: true, navigationBarLight: false },
  ]);

  // 3. apply.js：computeAndroidSystemBarLights 按底色、背景图、铺法与透明度计算顶/底明暗
  const applyJs = await readFile(new URL("../../assets/harness/features/appearance/apply.js", import.meta.url), "utf8");
  const start = applyJs.indexOf("function isLightHexColor(");
  const end = applyJs.indexOf("function syncCurrentAndroidSystemBars(");
  const sampleCode = applyJs.slice(start, end).replace(/^export /gm, "");

  // 构造最小离屏画布模拟：支持 fillRect + alpha 混合 drawImage + getImageData
  const makeMockCanvasDoc = pixelAt => ({
    documentElement: { style: { getPropertyValue: () => "" } },
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = { width: 0, height: 0 };
      let buf = null;
      let fillRgb = [0, 0, 0];
      let alpha = 1;
      const parseHex = hex => [
        parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)
      ];
      canvas.getContext = () => ({
        set fillStyle(v) { fillRgb = parseHex(v); },
        set globalAlpha(v) { alpha = v; },
        save() {},
        restore() { alpha = 1; },
        fillRect(x, y, w, h) {
          buf = new Uint8ClampedArray(canvas.width * canvas.height * 4);
          for (let i = 0; i < canvas.width * canvas.height; i++) {
            buf[i * 4] = fillRgb[0]; buf[i * 4 + 1] = fillRgb[1]; buf[i * 4 + 2] = fillRgb[2]; buf[i * 4 + 3] = 255;
          }
        },
        drawImage(img, dx, dy, dw, dh) {
          for (let py = 0; py < canvas.height; py++) {
            for (let px = 0; px < canvas.width; px++) {
              if (px < dx || px >= dx + dw || py < dy || py >= dy + dh) continue;
              const u = (px - dx) / dw;
              const v = (py - dy) / dh;
              const [sr, sg, sb] = pixelAt(u, v);
              const off = (py * canvas.width + px) * 4;
              buf[off] = Math.round(sr * alpha + buf[off] * (1 - alpha));
              buf[off + 1] = Math.round(sg * alpha + buf[off + 1] * (1 - alpha));
              buf[off + 2] = Math.round(sb * alpha + buf[off + 2] * (1 - alpha));
            }
          }
        },
        getImageData(sx, sy, sw, sh) {
          const out = new Uint8ClampedArray(sw * sh * 4);
          for (let row = 0; row < sh; row++) {
            for (let col = 0; col < sw; col++) {
              const srcOff = ((sy + row) * canvas.width + (sx + col)) * 4;
              const dstOff = (row * sw + col) * 4;
              out[dstOff] = buf[srcOff];
              out[dstOff + 1] = buf[srcOff + 1];
              out[dstOff + 2] = buf[srcOff + 2];
              out[dstOff + 3] = buf[srcOff + 3];
            }
          }
          return { data: out };
        }
      });
      return canvas;
    }
  });

  // 上半纯白、下半纯黑的背景图
  const splitImage = { complete: true, naturalWidth: 400, naturalHeight: 800 };
  const sampleCtx = vm.createContext({
    document: makeMockCanvasDoc((_u, v) => (v < 0.5 ? [255, 255, 255] : [0, 0, 0])),
    remoteBackground: { dataUrl: "data:image/png;base64,AA==" },
    appearance: { backgroundOpacity: 5, backgroundFit: "cover" },
    $: () => splitImage,
    innerWidth: 400,
    innerHeight: 800,
  });
  sampleCtx.globalThis = sampleCtx;
  vm.runInContext(sampleCode, sampleCtx);

  assert.deepEqual({ ...sampleCtx.computeAndroidSystemBarLights("#171717", splitImage) },
    { statusBarLight: false, navigationBarLight: false },
    "深色主题叠加 5% 透明度白顶图时仍偏暗，顶/底均保持浅色系统图标");

  sampleCtx.appearance.backgroundOpacity = 80;
  assert.deepEqual({ ...sampleCtx.computeAndroidSystemBarLights("#171717", splitImage) },
    { statusBarLight: true, navigationBarLight: false },
    "深色主题叠加 80% 透明度上白下黑图时，顶部切深色图标、底部保持浅色图标");

  // 横图在 contain 模式下上下留黑边（纯主题底色），即使 100% 透明度也不应误判上下为白
  const wideImage = { complete: true, naturalWidth: 1600, naturalHeight: 400 };
  sampleCtx.appearance.backgroundOpacity = 100;
  sampleCtx.appearance.backgroundFit = "contain";
  assert.deepEqual({ ...sampleCtx.computeAndroidSystemBarLights("#171717", wideImage) },
    { statusBarLight: false, navigationBarLight: false },
    "contain 模式上下留边区显示深色底色时，顶/底必须按真实底色保持浅色图标");

  // 4. CSS 与 MainActivity 原生静态契约：主程序全屏透明沉浸，内置浏览器保持原有实色
  const sheet = loadHarnessCss();
  const mainActivity = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/MainActivity.java", import.meta.url),
    "utf8"
  );
  const browserActivity = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url),
    "utf8"
  );
  assert.equal(
    sheet.hasDeclaration(":root", "--safe-area-top", /^var\(--android-safe-top,\s*env\(safe-area-inset-top,\s*0px\)\)$/),
    true
  );
  assert.ok(sheet.getDeclarationEntries(".conversation-header").some(d => d.value.includes("var(--safe-area-top)")));
  assert.ok(sheet.getDeclarationEntries(".sidebar").some(d => d.value.includes("var(--safe-area-top)")));
  // 防级联覆盖回归：后续所有会重写 .conversation-header / .sidebar 顶部内边距或最小高度的规则均必须保留 --safe-area-top，
  // 且顶部栏须配置半透明背景色与背景模糊。
  const isTopPaddingProp = prop => prop === "padding" || prop === "padding-top" || prop === "padding-block" || prop === "padding-block-start";
  const headerRules = sheet.findRules(".conversation-header");
  assert.ok(headerRules.length >= 2);
  const lastHeaderPaddingRule = headerRules.filter(r => r.declarations.some(d => isTopPaddingProp(d.prop))).at(-1);
  const lastHeaderMinHeightRule = headerRules.filter(r => r.declarations.some(d => d.prop === "min-height")).at(-1);
  assert.ok(
    lastHeaderPaddingRule?.declarations.filter(d => isTopPaddingProp(d.prop)).at(-1)?.value.includes("var(--safe-area-top)"),
    "最终生效的 .conversation-header 顶部内边距必须保留 var(--safe-area-top)，不得被后续 padding-block 覆盖"
  );
  assert.ok(
    lastHeaderMinHeightRule?.declarations.filter(d => d.prop === "min-height").at(-1)?.value.includes("var(--safe-area-top)"),
    "最终生效的 .conversation-header min-height 必须保留 var(--safe-area-top)"
  );
  const sharedHeaderPaddingBlock = sheet.findRules(".conversation-header").some(
    rule => rule.normalizedSelectors.includes(".session-tools-heading")
      && rule.declarations.some(d => d.prop === "padding-block")
  );
  assert.equal(
    sharedHeaderPaddingBlock,
    false,
    ".conversation-header 不得与 .session-tools-heading 共享不含 --safe-area-top 的 padding-block 规则"
  );
  assert.equal(
    sheet.hasDeclaration(".conversation-header", "background", /^color-mix\(in srgb,\s*var\(--bg\) 72%,\s*transparent\)$/),
    true,
    "顶部栏背景色须增加透明度"
  );
  const sidebarPaddingRules = sheet.findRules(".sidebar")
    .filter(r => r.declarations.some(d => isTopPaddingProp(d.prop)));
  assert.ok(
    sidebarPaddingRules.at(-1)?.declarations.filter(d => isTopPaddingProp(d.prop)).at(-1)?.value.includes("var(--safe-area-top)"),
    "最终生效的 .sidebar 顶部内边距必须保留 var(--safe-area-top)"
  );
  assert.equal(sheet.hasDeclaration(".composer-area", "padding-top", "4px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-area", "padding-bottom", "calc(20px + var(--safe-area-bottom))", { media: null }), true);
  assert.match(mainActivity, /setDecorFitsSystemWindows\(false\)/);
  assert.match(mainActivity, /edgeToEdge \? Color\.TRANSPARENT : background/);
  assert.match(mainActivity, /"systemBarsVersion", 2/);
  assert.match(mainActivity, /__ELVES_ANDROID_SYSTEM_BARS_V2__/);
  assert.match(browserActivity, /private void applySystemBars\(int navColor\)\s*\{\s*applySystemBars\(background,\s*navColor\);\s*\}/,
    "内置浏览器单参 applySystemBars 默认沿用实色 background 作为状态栏底色");
  assert.match(browserActivity, /private void applySystemBars\(int statusColor,\s*int navColor\)[\s\S]*?getWindow\(\)\.setStatusBarColor\(statusColor\);/,
    "内置浏览器双参 applySystemBars 须按显式实色设置状态栏颜色");
  assert.doesNotMatch(browserActivity, /setDecorFitsSystemWindows\(false\)/,
    "内置浏览器不得接入全屏透明背景图 edge-to-edge 逻辑");
});


test("Android 内置浏览器手势返回与系统返回键统一走分层策略 handleSystemBack，且提供一键退出会话入口", async () => {
  const browserActivity = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/BrowserActivity.java", import.meta.url),
    "utf8"
  );
  assert.match(browserActivity, /backCallback = this::handleSystemBack;/,
    "API 33+ 手势返回回调须统一调用 handleSystemBack 执行分层返回策略");
  assert.match(browserActivity, /private void exitToMainSession\(\)\s*\{\s*hideKeyboard\(\);\s*finish\(\);\s*\}/,
    "exitToMainSession 须收起键盘并 finish()，直接返回主会话");
  assert.match(browserActivity, /public void onBackPressed\(\)\s*\{\s*handleSystemBack\(\);\s*\}/,
    "API < 33 系统返回键须调用 handleSystemBack() 与 API 33+ 保持一致");
  assert.match(browserActivity, /BrowserUiState\.BackDecision decision = uiState\.handleSystemBack\(sessionReady,\s*sessionHome,\s*canGoBack\);[\s\S]*?case EXIT_SESSION -> finish\(\);/,
    "handleSystemBack 须委托 uiState 分层决策并在 EXIT_SESSION 时 finish()");
  assert.doesNotMatch(browserActivity, /dispatchKeyEvent\(KeyEvent event\)/,
    "不得在 dispatchKeyEvent 中吞掉 KEYCODE_BACK 导致旧版系统无法执行返回策略");
});


test("Harness 品牌 Logo 固定使用深色主版 elves-logo.svg，不随主题切换", async () => {
  const { productLogoSrc } = await import("../../assets/harness/ui/icons.js");
  assert.equal(productLogoSrc("light"), "/icons/elves-logo.svg");
  assert.equal(productLogoSrc("dark"), "/icons/elves-logo.svg");
  assert.equal(productLogoSrc(), "/icons/elves-logo.svg");
});


test("A 会话发送中时切换到其他已有会话或新建会话不串显示发送中且可正常使用，切回原会话恢复发送中保护", async () => {
  const source = await loadHarnessAppSource();
  const makeNode = (tag = "div") => {
    const classes = new Set();
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: "",
      textContent: "",
      title: "",
      placeholder: "",
      dataset: {},
      style: {},
      children: [],
      isConnected: true,
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? (classes.delete(n), false) : (classes.add(n), true)) : (force ? (classes.add(n), true) : (classes.delete(n), false))),
        contains: n => classes.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: k => attrs.delete(k),
      replaceChildren(...nodes) { this.children = nodes; },
      append(...nodes) { this.children.push(...nodes); },
      closest: () => null,
      contains: () => false,
      querySelector: () => null,
    };
  };

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  const sessionObj = {
    device: { id: "dev-1", createdAtMs: 1 },
    readOnly: false,
    capabilities: {
      queueSendRecovery: true,
      promptOptimization: true,
      projectlessCreation: true,
      sessionPermissions: false,
      fastMode: false,
      serviceFastMode: false,
      quotedReferences: true,
    },
  };

  const form = makeNode("form");
  const prompt = makeNode("div");
  const sendBtn = makeNode("button");
  const sendStatus = makeNode("span");
  const optimizeBtn = makeNode("button");
  const fastBtn = makeNode("button");
  const modelBtn = makeNode("button");
  const addBtn = makeNode("button");
  const contextInfoBtn = makeNode("button");
  const ownershipBanner = makeNode("div");
  const ownershipRetryBtn = makeNode("button");
  const ownershipReleaseBtn = makeNode("button");
  const expiredBanner = makeNode("div");
  const expiredTitle = makeNode("strong");
  const expiredDesc = makeNode("span");
  const pendingArea = makeNode("div");
  const approvalArea = makeNode("div");
  const attachmentNote = makeNode("small");
  const quotesBar = makeNode("div");
  const skillMenu = makeNode("div");
  skillMenu.hidden = true;
  const projectSelect = makeNode("button");
  const backendSelect = makeNode("button");

  const draftsMap = new Map();
  const submittedDrafts = new WeakMap();
  const mutatedCalls = [];
  const notices = [];
  let seq = 0;

  const composerState = {
    selectedSkills: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    blockedBy: "empty",
    quoteConflictReason: "",
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };

  const paneState = {
    threadId: "thread-a",
    bindingEpoch: 1,
    bindingToken: "tok-1",
    creating: false,
    thread: { id: "thread-a", backend: "codex", instanceId: "codex:local", status: { type: "idle" } },
    turns: new Map(),
    lifecycle: { availability: "ready" },
    goalVersion: 0,
    queueVersion: 0,
    relatedView: null,
  };

  const pane = {
    id: "main-test",
    mode: "main",
    primaryMain: true,
    visible: true,
    capabilities: { allowCreating: true, fixedThread: false, writable: true, allowEdit: false, queuedEdit: false },
    state: paneState,
    callbacks: {},
    get threadId() { return paneState.threadId; },
    get bindingEpoch() { return paneState.bindingEpoch; },
    get bindingToken() { return paneState.bindingToken; },
    get creating() { return paneState.creating; },
    isActiveThread: () => false,
    reloadThread: async () => {},
    scheduleMessages: () => {},
    syncTabState: () => {},
    updateScrollControl: () => {},
  };

  const attachmentsDisabledLog = [];
  let attachmentsDisabled = false;
  const attachments = {
    snapshot: () => [],
    clear: () => {},
    setAttachments: () => {},
    isLoading: () => false,
    hasAttachments: () => false,
    localInputsPayload: () => [],
    imagesPayload: () => [],
    isConvertingStagedImages: () => false,
    stagedImageConversionNote: () => "",
    canInlineStagedImages: () => false,
    inlineStagedImages: async () => {},
    setDisabled: value => { attachmentsDisabled = Boolean(value); attachmentsDisabledLog.push(attachmentsDisabled); },
  };

  const ctx = rawVm.createContext({
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Array,
    Object,
    Boolean,
    Number,
    String,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false }),
    document: {
      hidden: false,
      activeElement: null,
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    },
    session: sessionObj,
    connected: true,
    busy: false,
    stopping: false,
    pageLeaving: false,
    nativeConnectionVersion: 1,
    pending: null,
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    creationProject: "proj-1",
    setBusy: v => (ctx.busy = v),
    setStopping: v => (ctx.stopping = v),
    setPending: v => (ctx.pending = v),
    privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : ""),
    readMainSessionState: () => ({
      selectedId: paneState.threadId || null,
      creating: paneState.creating,
      selectionToken: paneState.bindingToken,
      selectionVersion: paneState.bindingEpoch,
      thread: paneState.thread,
      turns: paneState.turns,
    }),
    getConversationPanesForThread: () => [],
    getMainConversationPane: () => pane,
    notifySidePanesReceiptChanged: () => {},
    notice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
    syncNoticeOwner: () => {},
    randomId: () => `id-${++seq}`,
    isAndroidContainer: () => false,
    isTouchOnlyShortcutEnvironment: () => false,
    isAppleTouchShortcutPlatform: () => false,
    icon: name => makeNode(`icon-${name}`),
    element: (tag, cls, text) => { const n = makeNode(tag); if (cls) n.classList.add(cls); if (text) n.textContent = text; return n; },
    composerTooltips: { update: () => {} },
    confirmAction: async () => true,
    api: async () => ({}),
    validateRemoteReceipt: r => r,
    isCommandSkillPath: () => false,
    recordDiagnostic: () => {},
    permissionModeKnown: () => false,
    applyQueuedSendResult: () => false,
    loadModels: async () => [],
    loadSidebar: async () => {},
    mutate: (action, payload) => {
      const d = deferred();
      mutatedCalls.push({ action, payload, deferred: d });
      return d.promise;
    },
    resolvePending: async () => {},
    selectThread: async () => {},
    selectCreatedThread: async () => {},
    recoveryStore: { remove: async () => {} },
    compactContextForThread: async () => {},
    compactionInProgress: () => false,
    compactionLocked: () => false,
    compactionModelChoice: () => null,
    compactionQueueSendReason: () => "",
    currentCompaction: () => null,
    clearThreadInlineError: () => {},
    setThreadInlineError: () => {},
    receiptById: () => null,
    receiptForPayload: () => null,
    retryReceipt: () => {},
    isVersionedQueueSnapshot: () => false,
    flushStreamPacer: () => {},
    isRetryableTurnError: () => false,
    antigravityUnsupportedGoalControl: () => "",
    mainGoalComposerReason: () => "",
    applyGoalComposerReceipt: async () => "completed",
    goalComposerRecoveries: new Map(),
    editingMessage: null,
    messageCopyText: () => "",
    isQueuedSendResult: () => false,
    submitQueuedMessageEdit: async () => false,
    confirmSendDisplay: () => {},
    finishSendDisplay: () => {},
    rememberSendDisplay: () => null,
    editingQueuedMessage: null,
    getPaneEditingQueuedMessage: () => null,
    queuedEdits: new Map(),
    queuedEditSubmittingAction: () => "",
    isGoalSlashPrompt: () => false,
    normalizeQuoteInput: v => v,
    sameQuotesList: () => true,
    antigravityCommandSupported: () => false,
    claudeCommandSupported: () => false,
    backendCapability: () => true,
    claudeNativeQueue: () => false,
    threadReadOnly: () => false,
    threadReadOnlyMessage: () => "",
    conversationInstanceId: () => "codex:local",
    sessionInstanceEnabled: () => true,
    currentThreadDisplay: () => null,
    rememberThreadDisplay: () => {},
    sharedSettingsState: { settings: { sendShortcut: "enter", sessionSendMode: "queue" } },
    threadDeleted: () => false,
    threadDeletionLocked: () => false,
    classifyInlineSendFailure: () => ({ inline: false, message: "发送失败" }),
    evaluateFastModePolicy: () => ({ modelSupported: false, supported: false, canDisable: false, enabled: false, reason: "" }),
    externalHolderLabelFor: () => "",
    isFastModelSupported: () => false,
    isThreadOwnedElsewhere: () => false,
    isThreadReleasableElsewhere: () => false,
    maxScheduledAtMs: () => Date.now() + 86_400_000,
    resolveTypedGoalPrefix: () => null,
    sessionHasUnfinishedGoal: () => false,
    shouldResetComposerModelChoice: () => false,
    supportsSessionGoalComposer: () => false,
    formatSendShortcutLabels: () => ({ sendKey: "Enter", sidePlaceholder: "", touchSidePlaceholder: "" }),
    normalizeSendShortcut: v => v || "enter",
    resolveEffectiveSessionSendMode: () => ({ preferred: "queue", effective: "idle", restricted: false, restrictedReason: "" }),
    isSideThreadExpired: () => false,
    codexCreationDefaultsState: null,
    deleteDraft: key => draftsMap.delete(key),
    failedInputRecoveries: new Map(),
    inputDraftEmpty: d => !d?.text,
    matchingDraft: (a, b) => (a?.text || "") === (b?.prompt || ""),
    newDraftKey: (proj, backend, inst) => `$new:${backend}:${inst}:${proj || ""}`,
    persistQueuedEditDraft: async () => {},
    persistQueuedEdits: () => {},
    persistSmallInputRecoveries: () => {},
    recoveryGeneration: 1,
    rememberQueuedMessageEdit: () => {},
    scheduledMessageDrafts: new Map(),
    storeDraft: (key, draft) => draftsMap.set(key, draft),
    storedDraft: key => draftsMap.get(key) || { text: "", skills: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
    submittedDrafts,
    composerInputContent: draft => ({ prompt: (draft.text || "").trim(), images: [], files: [], quotes: [], composerDraft: {} }),
    tokenCount: n => String(n),
    modelContext: () => ({ backend: "codex", instanceId: "codex:local" }),
    modelForId: () => ({ model: "gpt-5", displayName: "GPT-5" }),
    rememberRemoteFastPreference: () => {},
    codexCreationDefaultsKey: () => "codex:local",
    loadCodexCreationDefaults: async () => ({}),
    newAntigravityPermissionMode: () => "default",
    newChatPreferenceScope: () => "scope",
    newClaudePermissionMode: () => "configured",
    newCodexPermissionMode: () => "configured",
    rememberedNewChatModel: () => null,
    rememberedNewChatSettings: () => null,
    draftPermissionChoices: new Map(),
    instancePermissionCatalogs: new Map(),
    modelDefaults: {},
    modelLoadError: "",
    modelSettingsVersion: 1,
    models: [],
    modelsLoadedAt: Date.now(),
    modelsPromise: null,
    remoteFastWrites: new Map(),
    remoteFastWriting: null,
    selectedDraftFast: false,
    setRemoteFastState: () => {},
    setRemoteFastWriting: () => {},
    setSelectedDraftFast: () => {},
    catalogUsable: () => true,
    loadInstancePermissionCatalog: async () => {},
    composerPrompt: text => String(text || "").trim(),
    focusPromptEditor: () => true,
    promptPlainText: el => String(el?.value || ""),
    resizeEditorInput: () => {},
    sameSkills: () => true,
    syncSelectedSkillsFromPrompt: () => {},
    writePromptContent: (el, text) => { el.value = String(text || ""); },
    openPromptOptimizationSettings: async () => {},
    cancelPromptOptimizationForScope: () => {},
    clampPromptOptimizationSkills: (_t, s) => s || [],
    normalizePromptOptimizationText: t => t,
    promptOptimizationHosts: new Set(),
    promptOptimizationScopeKey: (scope, key) => `${scope}:${key}`,
    promptOptimizationSignature: text => String(text || ""),
    promptOptimizations: new Map(),
    prunePromptOptimizations: () => {},
    registerPromptOptimizationHost: host => { ctx.promptOptimizationHosts.add(host); return () => ctx.promptOptimizationHosts.delete(host); },
    reloadScheduledMessages: async () => {},
    submitScheduledMessage: async () => ({}),
    scheduledTimeLabel: () => "",
    beginSendTiming: () => null,
    relatedSessionView: null,
    sideThreadExpired: () => false,
    resolveSessionComposerMode: () => "form",
    hasActiveApprovalRequests: () => false,
    formatReasoningEffortLabel: v => v || "",
    claudePendingSetting: () => null,
    updateContextUsageFor: () => {},
    getPromptPmView: () => null,
    goalComposerPlaceholder: "目标…",
    queueCapability: () => false,
  });
  ctx.globalThis = ctx;

  // 载入真实 receipt-context.js、send-state.js、session-send-controller.js 及 session-composer.js 的核心渲染段
  rawVm.runInContext(source.moduleText("features/composer/send-state.js"), ctx);
  rawVm.runInContext(source.moduleText("features/conversation/receipt-context.js"), ctx);
  rawVm.runInContext(source.moduleText("features/composer/session-send-controller.js"), ctx);

  const composerPassCode = source.section("  function runUpdateSessionComposerPassBody({ followEnd = false } = {}) {", "  function handleSessionPromptInput(event) {");
  rawVm.runInContext(`
    const pane = _pane;
    const capabilities = pane.capabilities;
    const state = _state;
    const attachments = _attachments;
    const fixedThread = false;
    const disposed = false;
    const form = _dom.form;
    const refs = _dom;
    const prompt = _dom.prompt;
    const sendBtn = _dom.sendBtn;
    const sendStatus = _dom.sendStatus;
    const optimizeBtn = _dom.optimizeBtn;
    const fastBtn = _dom.fastBtn;
    const modelBtn = _dom.modelBtn;
    const addBtn = _dom.addBtn;
    const contextInfoBtn = _dom.contextInfoBtn;
    const ownershipBanner = _dom.ownershipBanner;
    const ownershipRetryBtn = _dom.ownershipRetryBtn;
    const ownershipReleaseBtn = _dom.ownershipReleaseBtn;
    const expiredBanner = _dom.expiredBanner;
    const expiredTitle = _dom.expiredTitle;
    const expiredDesc = _dom.expiredDesc;
    const pendingArea = _dom.pendingArea;
    const approvalArea = _dom.approvalArea;
    const attachmentNote = _dom.attachmentNote;
    const quotesBar = _dom.quotesBar;
    const skillMenu = _dom.skillMenu;
    const projectSelect = _dom.projectSelect;
    const backendSelect = _dom.backendSelect;
    const permissionsBtn = null;
    const getThreadId = () => pane.threadId || "";
    const isCreating = () => capabilities.allowCreating === true && pane.creating === true;
    const getOwnerScope = () => privateInputScope(session);
    const getDraftKey = () => isCreating() ? newDraftKey(creationProject, activePaneBackend(), activePaneInstanceId()) : (getThreadId() || "");
    const isDisposed = () => false;
    const isScopeValid = () => true;
    const isMissing = () => false;
    const isPromptReadOnly = () => false;
    const isReadOnly = () => !connected || isPromptReadOnly();
    const activeThread = () => (getThreadId() && pane.state.thread?.id === getThreadId() ? pane.state.thread : null);
    const activePaneBackend = () => (isCreating() ? creationBackend : (activeThread()?.backend || "codex"));
    const activePaneInstanceId = () => (isCreating() ? creationInstanceId : (activeThread()?.instanceId || "codex:local"));
    const effectiveModelId = () => "gpt-5";
    const effectiveEffort = () => "medium";
    const canTakeFocus = () => false;
    const hasBackgroundTasksNow = () => false;
    const withBackgroundTaskPlaceholder = text => text;
    const activeEditingQueued = () => null;
    const currentSendShortcutMode = () => "enter";
    const currentSessionSendMode = () => "queue";
    const syncQuotesBar = () => {};
    const syncApprovalDockState = () => {};
    const tryTransferFocus = () => {};
    const menuController = {
      syncAddMenuOptions: () => {},
      renderSkillMenu: () => {},
      closeOwnedOverlays: () => {},
      refitMenus: () => {},
    };
    const auxController = {
      renderGoalStatus: () => {},
      renderQueueArea: () => {},
      renderScheduledArea: () => {},
      renderPendingArea: () => {},
      renderApprovals: () => {},
      syncMetricsPolling: () => {},
    };
    let sendController = null;
    function updateComposer() { runUpdateSessionComposerPassBody(); }
    sendController = createSessionSendController({
      pane,
      capabilities,
      getThreadId,
      isCreating,
      getOwnerScope,
      getDraftKey,
      dom: { prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn, permissionsBtn, projectSelect },
      state,
      attachments,
      isDisposed,
      isScopeValid,
      isReadOnly,
      activeThread,
      activePaneBackend,
      activePaneInstanceId,
      effectiveModelId,
      effectiveEffort,
      canTakeFocus,
      updateComposer,
      renderPendingArea: () => {},
      loadScheduledMessages: () => {},
    });
    ${composerPassCode}
    globalThis.__harness = { sendController, updateComposer };
  `, Object.assign(ctx, {
    _pane: pane,
    _state: composerState,
    _attachments: attachments,
    _dom: {
      form, prompt, sendBtn, sendStatus, optimizeBtn, fastBtn, modelBtn, addBtn, contextInfoBtn,
      ownershipBanner, ownershipRetryBtn, ownershipReleaseBtn, expiredBanner, expiredTitle, expiredDesc,
      pendingArea, approvalArea, attachmentNote, quotesBar, skillMenu, projectSelect, backendSelect,
    },
  }));

  const { sendController, updateComposer } = ctx.__harness;
  const switchToThread = threadId => {
    paneState.threadId = threadId;
    paneState.creating = false;
    paneState.bindingEpoch += 1;
    paneState.bindingToken = `tok-${paneState.bindingEpoch}`;
    paneState.thread = { id: threadId, backend: "codex", instanceId: "codex:local", status: { type: "idle" } };
    sendController.onRebind({ expectDraftRestore: true });
    ctx.syncReceiptActivity();
    updateComposer();
  };
  const switchToNewChat = (projectId, { instanceId = "codex:local", backend = "codex" } = {}) => {
    paneState.threadId = "";
    paneState.creating = true;
    paneState.bindingEpoch += 1;
    paneState.bindingToken = `tok-${paneState.bindingEpoch}`;
    paneState.thread = null;
    ctx.creationProject = projectId;
    ctx.creationInstanceId = instanceId;
    ctx.creationBackend = backend;
    projectSelect.value = projectId;
    sendController.onRebind({ expectDraftRestore: true });
    ctx.syncReceiptActivity();
    updateComposer();
  };

  // 1) 会话 A 发起发送，请求保持在途
  prompt.value = "会话 A 的消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false);
  const sendAPromise = sendController.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mutatedCalls.length, 1);
  assert.equal(mutatedCalls[0].action, "send");
  assert.equal(mutatedCalls[0].payload.threadId, "thread-a");
  assert.equal(sendStatus.textContent, "发送中…");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");

  // 2) A 发送中时切换到已有会话 B：B 不显示发送中且可正常输入并独立发送
  switchToThread("thread-b");
  assert.equal(composerState.sending, false, "切换会话后主面板残留 state.sending 必须立即清除");
  assert.equal(sendStatus.textContent, "", "已有会话 B 不得误显示“发送中…”");
  assert.equal(sendBtn.dataset.action, "send", "已有会话 B 按钮不得停留在发送中加载态");
  assert.equal(attachmentsDisabled, false, "已有会话 B 附件区不得被会话 A 的发送态锁死");
  prompt.value = "会话 B 的独立消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false, "已有会话 B 有输入时发送按钮必须可用");
  assert.equal(composerState.blockedBy, "ready");
  const sendBPromise = sendController.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mutatedCalls.length, 2, "已有会话 B 必须能并发发起独立发送");
  assert.equal(mutatedCalls[1].payload.threadId, "thread-b");
  assert.equal(sendStatus.textContent, "发送中…");

  // 3) A、B 均发送中时进入新建会话（proj-1）：新建会话不显示发送中且可正常切换实例和发送
  switchToNewChat("proj-1");
  assert.equal(composerState.sending, false);
  assert.equal(sendStatus.textContent, "", "新建会话不得误显示“发送中…”");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(backendSelect.disabled, false, "新建会话的实例选择不得被其他会话的发送态禁用");
  prompt.value = "新建会话 proj-1 首条消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false, "新建会话必须可正常发送");
  assert.equal(composerState.blockedBy, "ready");
  const sendNew1Promise = sendController.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mutatedCalls.length, 3, "新建会话 proj-1 必须能独立发起创建请求");
  assert.equal(mutatedCalls[2].action, "create");
  assert.equal(mutatedCalls[2].payload.projectId, "proj-1");
  assert.equal(sendStatus.textContent, "发送中…");

  // 4) 新建会话 proj-1 发送中时切到 proj-2 新建会话：proj-2 不显示发送中且可正常使用
  switchToNewChat("proj-2");
  assert.equal(sendStatus.textContent, "", "切换到其他项目新建会话不得串显示发送中");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(backendSelect.disabled, false);
  prompt.value = "新建会话 proj-2 首条消息";
  updateComposer();
  assert.equal(sendBtn.disabled, false);
  assert.equal(composerState.blockedBy, "ready");

  // 5) 切回仍在发送中的新建会话 proj-1：由归属活动恢复“发送中…”且拦截重复提交
  switchToNewChat("proj-1");
  assert.equal(sendStatus.textContent, "发送中…", "切回仍在发送中的同一新建会话应恢复“发送中…”");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");
  prompt.value = "重复点击测试";
  await sendController.sendMessage();
  assert.equal(mutatedCalls.length, 3, "切回仍在发送中的同一新建会话不得重复发送");

  // 6) 切回仍在发送中的已有会话 A：由 receiptActivityForThread 恢复“发送中…”且拦截重复提交
  switchToThread("thread-a");
  assert.equal(sendStatus.textContent, "发送中…", "切回仍在发送中的已有会话 A 应恢复“发送中…”");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  assert.equal(composerState.blockedBy, "busy");
  prompt.value = "A 重复提交测试";
  await sendController.sendMessage();
  assert.equal(mutatedCalls.length, 3, "切回仍在发送中的会话 A 不得重复提交");

  // 7) 仅结束会话 A：A 立即恢复可用，切到会话 B 仍正确显示“发送中…”，直到 B 结束才释放
  mutatedCalls[0].deferred.resolve({ ok: true, threadId: "thread-a", deliveryState: "accepted" });
  await sendAPromise;
  prompt.value = "A 发送完成后的下一条";
  updateComposer();
  assert.equal(sendStatus.textContent, "", "会话 A 完成后应立即解除“发送中…”");
  assert.equal(sendBtn.dataset.action, "send");
  assert.equal(sendBtn.disabled, false);

  switchToThread("thread-b");
  assert.equal(sendStatus.textContent, "发送中…", "会话 A 完成不得误清仍在发送中的会话 B");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);

  mutatedCalls[1].deferred.resolve({ ok: true, threadId: "thread-b", deliveryState: "accepted" });
  mutatedCalls[2].deferred.resolve({ ok: true, threadId: "thread-new-1", deliveryState: "accepted" });
  await Promise.all([sendBPromise, sendNew1Promise]);
  prompt.value = "B 发送完成后的下一条";
  updateComposer();
  assert.equal(sendStatus.textContent, "");
  assert.equal(sendBtn.disabled, false);

  // 8) 新建会话慢回执（pending / agySending）切走再切回：不因 bindingToken 变化丢失“发送中…”与加载图标
  const slowCreateReceipt = {
    id: "rcpt-slow-create",
    action: "create",
    receiptState: "pending",
    agySending: true,
    deviceId: "dev-1",
    operationScope: "scope:dev-1",
    selectionToken: "tok-old-stale",
    payload: { backend: "codex", instanceId: "codex:local", projectId: "proj-1", prompt: "慢创建" },
  };
  ctx.receiptForPayload = query => (
    ctx.receiptOwnerKey(query) === ctx.receiptOwnerKey(slowCreateReceipt.payload) ? slowCreateReceipt : null
  );
  switchToNewChat("proj-1");
  assert.equal(sendController.isReceiptSending(false), true, "切回同一新建页后慢回执应仍由归属键识别为发送中");
  assert.equal(sendStatus.textContent, "发送中…");
  assert.equal(sendBtn.dataset.action, "sending");
  assert.equal(sendBtn.disabled, true);
  switchToNewChat("proj-2");
  assert.equal(sendController.isReceiptSending(false), false, "其他项目新建页不得命中 proj-1 的慢回执");
  assert.equal(sendStatus.textContent, "");
  assert.equal(sendBtn.dataset.action, "send");
  ctx.receiptForPayload = () => null;

  // 9) 切走后再切回同一新建页 P1 等待完成，创建成功后仍自动调用 selectCreatedThread 跳入新线程；停在别处则不强切
  const selectedCreated = [];
  ctx.selectCreatedThread = async nextId => { selectedCreated.push(nextId); };
  switchToNewChat("proj-1");
  prompt.value = "切走切回后等待跳转";
  updateComposer();
  const returnCreatePromise = sendController.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  const createCallIdx = mutatedCalls.length - 1;
  switchToThread("thread-b");
  switchToNewChat("proj-1");
  mutatedCalls[createCallIdx].deferred.resolve({ ok: true, threadId: "thread-created-after-return", deliveryState: "accepted" });
  await returnCreatePromise;
  assert.deepEqual(selectedCreated, ["thread-created-after-return"], "切回同一新建目标等待完成时应自动跳入新创建会话");

  // 10) 同线程活动变化通知主面板 handleReceiptChanged，且 sendSyncSatisfied 在 onBeforeComposerUpdate 前释放
  let mainReceiptNotifyCount = 0;
  pane.handleReceiptChanged = () => { mainReceiptNotifyCount += 1; };
  switchToThread("thread-a");
  const prevNotify = mainReceiptNotifyCount;
  const finishSideActivity = ctx.beginReceiptActivity({ threadId: "thread-a" }, "send", {
    payload: { threadId: "thread-a" },
    phase: "syncing",
    threadId: "thread-a",
    turnId: "t-sync",
    release: () => finishSideActivity(),
  });
  assert.ok(mainReceiptNotifyCount > prevNotify, "共享线程新增活动时应通知主面板刷新输入区");
  let busySeenInBeforeHook = null;
  pane.callbacks.onBeforeComposerUpdate = () => { busySeenInBeforeHook = ctx.busy; };
  paneState.turns.set("t-sync", { id: "t-sync", status: "inProgress", items: [{ id: "r1", type: "reasoning", summary: ["思考"] }] });
  updateComposer();
  assert.equal(busySeenInBeforeHook, false, "sendSyncSatisfied 应在 onBeforeComposerUpdate 前先释放活动锁，保证当帧全部控件解锁一致");
  pane.callbacks.onBeforeComposerUpdate = null;

  // 11) 静态与模块契约：new-chat 切目标同步回执、hasQueuedActionBusyForThread 按线程隔离、releaseSending 先清局部态再注销活动、removeReceipt 清除时通知主面板
  const newChatText = source.moduleText("features/composer/new-chat.js");
  assert.match(newChatText, /changeCreationProject[\s\S]*?bumpBinding\?\.\(\);[\s\S]*?syncReceiptSelection\(\);/);
  assert.match(newChatText, /setCreationBackend[\s\S]*?bumpBinding\?\.\(\);[\s\S]*?syncReceiptSelection\(\);/);
  const queueBusyCtx = rawVm.createContext({ Set });
  const { queuedActionBusy, hasQueuedActionBusyForThread } = rawVm.runInContext(
    `(() => {\n${source.section("const queuedActionBusy = new Set();", "const sameQueueOrder =")}\nreturn { queuedActionBusy, hasQueuedActionBusyForThread };\n})()`,
    queueBusyCtx
  );
  queuedActionBusy.add("thread-a:msg-1");
  assert.equal(hasQueuedActionBusyForThread("thread-a"), true);
  assert.equal(hasQueuedActionBusyForThread("thread-b"), false);
  queuedActionBusy.clear();
  assert.equal(hasQueuedActionBusyForThread("thread-a"), false);

  // 12) releaseSending 先清 state.sending 再 finishActivity：主面板在 handleReceiptChanged 同步回调中不再看到半更新态
  switchToThread("thread-a");
  let sendingInsideNotify = null;
  pane.handleReceiptChanged = () => {
    sendingInsideNotify = composerState.sending;
    updateComposer();
  };
  prompt.value = "检验释放顺序";
  updateComposer();
  const orderCheckPromise = sendController.sendMessage();
  await new Promise(resolve => setImmediate(resolve));
  const orderIdx = mutatedCalls.length - 1;
  assert.equal(sendingInsideNotify, true, "发起发送通知主面板时 state.sending 应已同步为 true");
  mutatedCalls[orderIdx].deferred.resolve({ ok: true, threadId: "thread-a", deliveryState: "accepted" });
  await orderCheckPromise;
  assert.equal(sendingInsideNotify, false, "释放发送通知主面板时 state.sending 必须已先清为 false");
  assert.equal(sendStatus.textContent, "");

  // 13) removeReceipt 清除待确认回执时同步通知主面板 handleReceiptChanged（避免双开时主面板卡在 pending-receipt）
  let removeNotifyCount = 0;
  const regCtx = rawVm.createContext({
    Map, Set, JSON, setTimeout, clearTimeout,
    session: sessionObj,
    pending: null,
    setPending: v => { regCtx.pending = v; },
    privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : ""),
    receiptInView: r => r?.payload?.threadId === "thread-a",
    receiptOwnerKey: p => (p?.threadId ? `t:${p.threadId}` : null),
    syncReceiptActivity: () => {},
    getMainConversationPane: () => ({
      threadId: "thread-a",
      state: { historyInitialized: true, creating: false },
      scheduleMessages: () => {},
      handleReceiptChanged: () => { removeNotifyCount += 1; },
    }),
    notifySidePanesReceiptChanged: () => {},
  });
  const reg = rawVm.runInContext(
    `(() => {\n${source.moduleText("features/conversation/receipt-registry.js")}\nreturn { installReceipt, removeReceipt };\n})()`,
    regCtx
  );
  const mockRec = { id: "rec-clear-1", deviceId: "dev-1", operationScope: "scope:dev-1", payload: { threadId: "thread-a" } };
  reg.installReceipt(mockRec);
  const notifyBeforeRemove = removeNotifyCount;
  reg.removeReceipt(mockRec);
  assert.equal(removeNotifyCount, notifyBeforeRemove + 1, "removeReceipt 清空 pending 后必须通知主面板刷新输入区");

  // 14) 方案 B：goalEditPendings / goalEditDrafts 按 threadId Map 隔离，A 保留目标编辑草稿且 B 存在在途目标回执时双方完全独立无死按钮
  const goalStorage = new Map();
  const goalSessionStorage = {
    getItem: key => (goalStorage.has(key) ? goalStorage.get(key) : null),
    setItem: (key, val) => goalStorage.set(key, String(val)),
    removeItem: key => goalStorage.delete(key),
  };
  const goalThreads = {
    "thread-a": { id: "thread-a", goal: { objective: "目标 A 原文", status: "active", createdAt: 100 } },
    "thread-b": { id: "thread-b", goal: { objective: "目标 B 原文", status: "active", createdAt: 200 } },
  };
  let activeGoalThreadId = "thread-a";
  const goalApiCalls = [];
  const goalNotices = [];
  const goalCtx = rawVm.createContext({
    Map, Set, Array, Object, Boolean, Number, String, JSON, Date, Math, RegExp, Error, Promise, TextEncoder,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    window: { innerWidth: 1280, innerHeight: 800 },
    document: { hidden: false },
    sessionStorage: goalSessionStorage,
    session: sessionObj,
    connected: true,
    pageLeaving: false,
    $: () => null,
    notice: (msg, err) => goalNotices.push({ msg, err: Boolean(err) }),
    receiptNotice: (_rec, msg, err) => goalNotices.push({ msg, err: Boolean(err) }),
    confirmAction: async () => true,
    reloadThread: async () => {},
    canMainPaneTakeFocus: () => false,
    getMainPaneRef: () => null,
    getConversationPanesForThread: () => [],
    readMainSessionState: () => ({ selectedId: activeGoalThreadId, thread: goalThreads[activeGoalThreadId] || null }),
    currentThreadDisplay: () => goalThreads[activeGoalThreadId] || null,
    isAntigravity: () => false,
    isClaude: () => false,
    threadReadOnly: () => false,
    randomId: () => `goal-req-${goalApiCalls.length + 1}`,
    pendingFeedbackReady: rec => rec?.state === "unknown",
    operationErrorState: () => "unknown",
    receiptResultState: r => r?.state || "unknown",
    formatDuration: () => "1s",
    formatExactTokenCount: () => "0",
    formatTokenCount: () => "0",
    SLASH_COMMAND_ALIASES: {},
    scoreSlashCandidate: () => 0,
    createButton: () => makeNode("button"),
    createModalDialog: () => ({ dialog: makeNode("dialog"), title: makeNode("h2"), body: makeNode("div"), foot: makeNode("div"), open: () => {} }),
    createTextarea: () => makeNode("textarea"),
    button: () => makeNode("button"),
    element: (tag, cls, text) => { const n = makeNode(tag); if (cls) n.classList.add(cls); if (text) n.textContent = text; return n; },
    icon: name => makeNode(`icon-${name}`),
    api: (path, payload, id) => {
      const d = deferred();
      goalApiCalls.push({ path, payload, id, deferred: d });
      return d.promise;
    },
  });
  rawVm.runInContext(source.moduleText("features/goal/state.js"), goalCtx);
  rawVm.runInContext(source.moduleText("features/goal/status.js"), goalCtx);

  // 会话 A 打开编辑保留草稿 -> 切到会话 B 发起暂停（在途 pending）-> 切回会话 A 独立提交编辑并互不覆盖
  goalCtx.setGoalEditDraftFor("thread-a", {
    threadId: "thread-a",
    baseline: { objective: "目标 A 原文", status: "active", createdAt: 100 },
    objective: "目标 A 修改后",
  });
  activeGoalThreadId = "thread-b";
  const pauseBPromise = goalCtx.changeGoalState("pause", goalThreads["thread-b"].goal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(goalApiCalls.length, 1, "会话 A 保留未提交草稿不得阻塞会话 B 发起暂停目标");
  assert.equal(goalApiCalls[0].payload.threadId, "thread-b");
  assert.ok(goalCtx.goalEditPendingFor("thread-b"), "会话 B 应拥有独立 goalEditPending");
  assert.equal(goalCtx.goalEditPendingFor("thread-a"), null, "会话 B 的目标操作不得污染会话 A");

  activeGoalThreadId = "thread-a";
  const saveAPromise = goalCtx.submitGoalEdit();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(goalApiCalls.length, 2, "会话 B 存在在途 goalEditPending 时，会话 A 仍应独立提交目标编辑而非静默失效");
  assert.equal(goalApiCalls[1].payload.threadId, "thread-a");
  assert.equal(goalApiCalls[1].payload.objective, "目标 A 修改后");
  assert.ok(goalCtx.goalEditPendingFor("thread-a") && goalCtx.goalEditPendingFor("thread-b"),
    "两个会话的待确认目标回执应同时持久化共存，互不覆盖");
  const persistedGoalPendings = JSON.parse(goalStorage.get("elves-goal-edit-pending") || "[]");
  assert.equal(persistedGoalPendings.length, 2, "sessionStorage 应持久化两条按线程隔离的目标回执");

  // 会话 A 完成不影响会话 B 的待确认回执
  goalApiCalls[1].deferred.resolve({
    requestId: goalApiCalls[1].id,
    state: "completed",
    result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "active", createdAt: 100 } },
  });
  await saveAPromise;
  assert.equal(goalCtx.goalEditPendingFor("thread-a"), null);
  assert.equal(goalCtx.goalEditDraftFor("thread-a"), null);
  assert.ok(goalCtx.goalEditPendingFor("thread-b"), "会话 A 结案不得误清会话 B 的在途目标回执");

  // 会话 B 结案
  goalApiCalls[0].deferred.resolve({
    requestId: goalApiCalls[0].id,
    state: "completed",
    result: { threadId: "thread-b", goal: { objective: "目标 B 原文", status: "paused", createdAt: 200 } },
  });
  await pauseBPromise;
  assert.equal(goalCtx.goalEditPendingFor("thread-b"), null);
  assert.equal(goalStorage.has("elves-goal-edit-pending"), false);

  // 15) 查回执在途 -> 解锁 -> 立即新提交进入 pending：新回执查询不得被旧在途查回执短路劫持
  const rec1 = {
    id: "goal-old-1",
    deviceId: sessionObj.device.id,
    state: "unknown",
    payload: {
      threadId: "thread-a",
      operation: "pause",
      objective: "目标 A 修改后",
      expectedCreatedAt: 100,
      expectedObjective: "目标 A 修改后",
      expectedStatus: "active",
    },
  };
  goalCtx.setGoalEditPendingFor("thread-a", rec1);
  const oldPollPromise = goalCtx.resolveGoalEditReceipt("thread-a");
  const oldPollIdx = goalApiCalls.length - 1;
  assert.equal(goalApiCalls[oldPollIdx].path, "/api/receipts/goal-old-1");
  // 在旧查回执尚在途时解锁并立即写入新 pending 记录
  goalCtx.setGoalEditPendingFor("thread-a", null);
  assert.equal(goalCtx.goalEditReceiptRequestFor("thread-a"), null, "清空 pending 时须同步清理作废的在途查回执请求");
  const rec2 = { ...rec1, id: "goal-new-2", state: "pending" };
  goalCtx.setGoalEditPendingFor("thread-a", rec2);
  const newPollPromise = goalCtx.resolveGoalEditReceipt("thread-a");
  const newPollIdx = goalApiCalls.length - 1;
  assert.equal(goalApiCalls[newPollIdx].path, "/api/receipts/goal-new-2", "新回执必须发出自身查询而非复用已作废的旧查回执 Promise");
  goalApiCalls[oldPollIdx].deferred.resolve({ requestId: "goal-old-1", state: "completed", result: {} });
  goalApiCalls[newPollIdx].deferred.resolve({
    requestId: "goal-new-2",
    state: "completed",
    result: { threadId: "thread-a", goal: { objective: "目标 A 修改后", status: "paused", createdAt: 100 } },
  });
  await Promise.all([oldPollPromise, newPollPromise]);
  assert.equal(goalCtx.goalEditPendingFor("thread-a"), null);
});


test("跨会话慢回执切回自动进入新建会话、队列重排/拖拽面板隔离与压缩失败提示归属隔离", async () => {
  const source = await loadHarnessAppSource();
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const sessionObj = { device: { id: "dev-r1" }, capabilities: {} };

  // 1) 新建会话慢回执查回执期间切走再切回原新建页（selectionVersion 自增）仍自动切入新会话
  const selectedCreated = [];
  const pendingApiCalls = [];
  let mainState = {
    selectedId: null,
    creating: true,
    selectionToken: "tok-1",
    selectionVersion: 1,
    goalVersion: 1,
  };
  let curProject = "proj-1";
  let curBackend = "codex";
  let curInstanceId = "codex:local";
  const pendingCtx = rawVm.createContext({
    Map, Set, WeakMap, WeakSet, Array, Object, JSON, Promise, Error, Date, Number, RegExp, Math,
    console, setTimeout, clearTimeout, queueMicrotask,
    session: sessionObj,
    connected: true,
    recoveryGeneration: 1,
    get creationProject() { return curProject; },
    get creationBackend() { return curBackend; },
    get creationInstanceId() { return curInstanceId; },
    readMainSessionState: () => mainState,
    privateInputScope: () => "scope-r1",
    receiptSurface: "main",
    receiptSurfaceForLocation: () => "main",
    receiptBelongsHere: () => true,
    receiptOwnerKey: payload => {
      if (payload?.threadId) return JSON.stringify(["thread", payload.threadId]);
      if (!payload || !("projectId" in payload || "backend" in payload)) return null;
      return JSON.stringify(["new", payload.backend || "codex", payload.instanceId || "codex:local", payload.projectId || ""]);
    },
    receiptInView: rec => {
      const target = mainState.selectedId
        ? { threadId: mainState.selectedId }
        : (mainState.creating ? { backend: curBackend, instanceId: curInstanceId, projectId: curProject } : null);
      return pendingCtx.receiptOwnerKey(rec?.payload) === pendingCtx.receiptOwnerKey(target);
    },
    captureReceiptOwner: payload => ({ payload, deviceId: sessionObj.device.id, operationScope: "scope-r1", receiptSurface: "main" }),
    receiptNotice: () => {},
    beginReceiptActivity: () => { const f = () => {}; f.rebind = () => {}; return f; },
    threadActionReadOnly: () => false,
    goalComposerAction: () => false,
    queuedEditActions: new Set(),
    antigravityThreadId: () => false,
    claudeThreadId: () => false,
    randomId: () => "req-create-1",
    receiptResultState: r => r?.state || "unknown",
    operationErrorState: () => "failed",
    reserveReceipt: () => () => {},
    receiptById: id => (activePendingRec?.id === id ? activePendingRec : null),
    savePending: (rec) => { activePendingRec = rec || null; },
    retryReceipt: () => {},
    submittedDrafts: new WeakMap(),
    snapshotDraft: () => ({ text: "hello", skills: [], attachments: [], quotes: [], goalMode: null }),
    clearSubmittedDraft: () => {},
    recoverFailedInput: async () => {},
    restorePrivateInputs: async () => {},
    recoveryStorageMessage: e => e?.message || "err",
    smallInputStorageRecord: () => true,
    recoveryStore: { activate: async () => {}, put: async () => {} },
    setRecoveryScope: () => {},
    confirmPendingSend: async () => null,
    selectCreatedThread: async id => { selectedCreated.push(id); },
    updateComposer: () => {},
    scheduleMessages: () => {},
    reloadThread: async () => {},
    applyQueuedSendResult: () => {},
    selectThread: async () => {},
    getSubscribedConversationPanes: () => [],
    dispatchToSubscribedPanes: () => {},
    api: (path, payload, id) => {
      const d = deferred();
      pendingApiCalls.push({ path, payload, id, deferred: d });
      return d.promise;
    },
  });
  let activePendingRec = null;
  rawVm.runInContext(source.moduleText("features/conversation/pending.js"), pendingCtx);

  const createRec = {
    id: "slow-create-1",
    action: "create",
    deviceId: sessionObj.device.id,
    operationScope: "scope-r1",
    receiptSurface: "main",
    selectionToken: "tok-1",
    payload: { projectId: "proj-1", backend: "codex", instanceId: "codex:local", prompt: "hi" },
  };
  activePendingRec = createRec;
  const pollPromise = pendingCtx.resolvePending(createRec);
  assert.equal(pendingApiCalls.length, 1);
  // 查回执在途时切到会话 B 再切回原新建页：selectionToken 与 selectionVersion 均改变
  mainState = { ...mainState, selectedId: "thread-b", creating: false, selectionToken: "tok-2", selectionVersion: 2 };
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-3", selectionVersion: 3 };
  pendingApiCalls[0].deferred.resolve({
    requestId: "slow-create-1",
    state: "completed",
    result: { threadId: "created-thread-1", turnId: "turn-1" },
  });
  await pollPromise;
  assert.deepEqual(selectedCreated, ["created-thread-1"],
    "慢回执查回执在途期间切走再切回原新建页时，仍应自动切入新建会话而非滞留空白新建页");

  // 兄弟路径：mutate("create") 失败但已建出 threadId，在途切走再切回原新建页仍切入；停留在其他项目则不误切
  const mutatePromise1 = pendingCtx.mutate("create", { projectId: "proj-1", backend: "codex", instanceId: "codex:local", prompt: "hi" });
  mainState = { ...mainState, selectedId: "thread-b", creating: false, selectionToken: "tok-4", selectionVersion: 4 };
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-5", selectionVersion: 5 };
  pendingApiCalls[1].deferred.resolve({
    requestId: pendingApiCalls[1].id,
    state: "failed",
    result: { threadId: "created-on-fail-1", message: "首轮失败" },
  });
  await assert.rejects(mutatePromise1, /首轮失败/);
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"],
    "mutate(create) 在途切走再切回原新建页时，失败但已建出 threadId 仍应切入");

  const mutatePromise2 = pendingCtx.mutate("create", { projectId: "proj-1", backend: "codex", instanceId: "codex:local", prompt: "hi" });
  curProject = "proj-2";
  mainState = { ...mainState, selectedId: null, creating: true, selectionToken: "tok-6", selectionVersion: 6 };
  pendingApiCalls[2].deferred.resolve({
    requestId: pendingApiCalls[2].id,
    state: "failed",
    result: { threadId: "created-on-fail-2", message: "首轮失败2" },
  });
  await assert.rejects(mutatePromise2, /首轮失败2/);
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"],
    "切去其他项目的新建页时不得误强切入原项目新建的会话");

  // 2) 队列重排预览按 threadId 隔离 + 3) 主面板重绘不打断侧边面板队列拖拽
  const makeEl = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    hasPointerCapture: () => false,
    releasePointerCapture() {},
  });
  const mainQueuedArea = makeEl("div");
  const sideQueuedArea = makeEl("div");
  const mainPaneObj = { id: "main", primaryMain: true, threadId: "thread-a", state: { thread: { id: "thread-a", queuedMessages: [{ id: "a1" }, { id: "a2" }] } } };
  const sidePaneObj = {
    id: "side-b",
    primaryMain: false,
    threadId: "thread-b",
    disposed: false,
    state: { thread: { id: "thread-b", queuedMessages: [{ id: "b1" }, { id: "b2" }] } },
    composer: { refs: { queuedArea: sideQueuedArea }, state: {}, updateComposer() {} },
    isActiveThread: () => true,
  };
  let dragFinishedCount = 0;
  const queueCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Date, Number, Math,
    document: { removeEventListener() {} },
    clearTimeout, cancelAnimationFrame: () => {},
    session: sessionObj,
    connected: true,
    busy: false,
    stopping: false,
    pending: null,
    editingMessage: null,
    readMainSessionState: () => ({ selectedId: "thread-a", thread: mainPaneObj.state.thread, queueVersion: 1 }),
    getMainPaneRef: name => (name === "queuedArea" ? mainQueuedArea : null),
    currentThreadDisplay: () => mainPaneObj.state.thread,
    isActiveThread: () => true,
    threadReadOnly: () => false,
    compactionLocked: () => false,
    receiptForPayload: () => null,
    receiptActivityForThread: () => ({ busy: false, stopping: false, sending: null }),
    confirmedSendDisplayFor: () => false,
    hiddenQueuedEditingIds: () => null,
    element: (tag) => makeEl(tag),
    button: () => makeEl("button"),
    icon: () => makeEl("svg"),
    notice: () => {},
    renderQueuedMessageAttachments: () => null,
    renderQueuedEditRecoveryControls: () => {},
    observeSendTimingQueue: () => {},
  });
  rawVm.runInContext(source.moduleText("features/queue/state.js"), queueCtx);
  rawVm.runInContext(source.moduleText("features/queue/queue.js"), queueCtx);

  // 并发设置会话 A 与会话 B 的重排预览：互不覆盖
  queueCtx.setQueueReorderFor("thread-a", {
    threadId: "thread-a",
    deviceId: sessionObj.device.id,
    expectedMessageIds: ["a1", "a2"],
    messageIds: ["a2", "a1"],
  });
  queueCtx.setQueueReorderFor("thread-b", {
    threadId: "thread-b",
    deviceId: sessionObj.device.id,
    expectedMessageIds: ["b1", "b2"],
    messageIds: ["b2", "b1"],
  });
  assert.deepEqual(
    queueCtx.queueDisplayMessages([{ id: "a1" }, { id: "a2" }], mainPaneObj).map(m => m.id),
    ["a2", "a1"],
    "侧边会话 B 写入重排预览后，主面板会话 A 的重排预览顺序不得回弹"
  );
  assert.deepEqual(
    queueCtx.queueDisplayMessages([{ id: "b1" }, { id: "b2" }], sidePaneObj).map(m => m.id),
    ["b2", "b1"],
    "侧边会话 B 的重排预览顺序应独立生效"
  );

  // 侧边面板会话 B 正在拖拽队列，主面板会话 A 重绘队列区不得中断 B 的拖拽
  const sideDrag = {
    pane: sidePaneObj,
    threadId: "thread-b",
    ids: ["b1", "b2"],
    order: ["b2", "b1"],
    active: true,
    row: makeEl("div"),
    queue: makeEl("div"),
    pointerId: 1,
    timer: null,
    frame: null,
    move() {},
    up() {},
    cancel() {},
  };
  queueCtx.setQueueDrag(sideDrag);
  queueCtx.renderQueueArea(mainQueuedArea, mainPaneObj);
  assert.equal(rawVm.runInContext("queueDrag", queueCtx), sideDrag, "主面板重绘会话 A 队列区不得强行中断侧边面板会话 B 的队列拖拽");
  // 侧边面板 B 自身重绘才会正常终止拖拽
  queueCtx.renderQueueArea(sideQueuedArea, sidePaneObj);
  assert.equal(rawVm.runInContext("queueDrag", queueCtx), null, "拖拽所属侧边面板 B 自身队列重绘时应正常取消拖拽");
  assert.equal(dragFinishedCount, 0);

  // 4) 会话 A 压缩失败期间切到会话 B：错误提示不串显到 B，切回 A 后由 receiptNotice 补显
  const shownNotices = [];
  let activeCompactionThread = "thread-a";
  const compStorage = new Map();
  let compBusy = false, compStopping = false, compSending = null;
  const compApiCalls = [];
  const compCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Error, Date, Number, RegExp, Math,
    setTimeout, clearTimeout,
    document: { hidden: false, querySelector: () => ({ hidden: false }) },
    sessionStorage: {
      getItem: k => (compStorage.has(k) ? compStorage.get(k) : null),
      setItem: (k, v) => compStorage.set(k, String(v)),
      removeItem: k => compStorage.delete(k),
      get length() { return compStorage.size; },
      key: i => [...compStorage.keys()][i] ?? null,
    },
    session: sessionObj,
    connected: true,
    get busy() { return compBusy; },
    setBusy: v => { compBusy = v; },
    get stopping() { return compStopping; },
    setStopping: v => { compStopping = v; },
    get sending() { return compSending; },
    setSending: v => { compSending = v; },
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    creationProject: "",
    readMainSessionState: () => ({ selectedId: activeCompactionThread, creating: false, selectionVersion: 1 }),
    readMainComposerState: () => ({}),
    getMainConversationPane: () => null,
    getConversationPanesForThread: () => [],
    notifySidePanesReceiptChanged: () => {},
    notifySidePanesCompactionChanged: () => {},
    privateInputScope: () => "scope-r1",
    threadReadOnly: () => false,
    isClaude: () => false,
    isAntigravity: () => false,
    claudeNativeQueue: () => false,
    claudeThreadId: () => false,
    currentThreadDisplay: () => null,
    modelIdentityMatches: () => true,
    pendingFeedbackReady: () => false,
    randomId: () => "compact-r1",
    receiptResultState: r => r?.state || "unknown",
    operationErrorState: () => "failed",
    updateComposer: () => {},
    reloadThread: async () => {},
    scheduleMessages: () => {},
    applyQueuedSendResult: () => {},
    syncNoticeOwner: () => {},
    notice: (msg, err, ownerFn) => { shownNotices.push({ msg, err, ownerFn, atThread: activeCompactionThread }); },
    api: (path, payload, id) => {
      const d = deferred();
      compApiCalls.push({ path, payload, id, deferred: d });
      return d.promise;
    },
  });
  rawVm.runInContext(source.moduleText("features/conversation/receipt-context.js"), compCtx);
  rawVm.runInContext(source.moduleText("features/conversation/compaction.js"), compCtx);

  const compPromise = compCtx.compactContextForThread("thread-a", { id: "thread-a", compaction: null });
  // 压缩请求在途时切到会话 B
  activeCompactionThread = "thread-b";
  compApiCalls[0].deferred.reject(new Error("会话 A 压缩超时失败"));
  await compPromise;
  assert.equal(shownNotices.length, 0, "切到会话 B 后不得弹出原会话 A 的压缩失败提示");
  // 切回会话 A 后由 syncReceiptNotices 补显
  activeCompactionThread = "thread-a";
  compCtx.syncReceiptNotices();
  assert.equal(shownNotices.length, 1, "切回会话 A 后应补显延迟的压缩失败提示");
  assert.equal(shownNotices[0].msg, "会话 A 压缩超时失败");
  assert.equal(shownNotices[0].atThread, "thread-a");
});


test("第 2 轮跨会话隔离回归：销毁面板禁拖拽提交、recoverCompaction/reloadQueue 防串显与 approvalsAllowed 跨后端隔离", async () => {
  const source = await loadHarnessAppSource();
  const sessionObj = {
    device: { id: "dev-r2" },
    allowApprovals: false,
    claudeAllowApprovals: true,
    antigravityAllowApprovals: true,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };

  // 1) approvalsAllowed(target) 按目标会话后端独立判定，不随主面板 Codex 状态误禁侧边 AGY/Claude 审批
  const capCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, RegExp,
    session: sessionObj,
    creationBackend: "codex",
    readMainSessionState: () => ({ creating: false, selectedId: "codex-main", thread: { id: "codex-main", backend: "codex" } }),
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    relatedNavigationOwner: null,
    relatedSessionView: null,
    relatedThreadViews: new Map(),
    syncRelatedMenuCapabilities: () => {},
    threadSideCapabilities: new Map(),
    threadSubagentCapabilities: new Map(),
  });
  rawVm.runInContext(source.moduleText("features/session/capabilities.js"), capCtx);
  assert.equal(capCtx.approvalsAllowed(), false, "无参调用保持主面板 Codex 判定结果");
  assert.equal(capCtx.approvalsAllowed({ id: "antigravity-side-1", backend: "antigravity" }), true,
    "主面板在 Codex 时，侧边 Antigravity 会话仍应独立读取 antigravityAllowApprovals");
  assert.equal(capCtx.approvalsAllowed("antigravity-side-1"), true, "仅传 threadId 时也能识别 Antigravity 审批权限");
  assert.equal(capCtx.approvalsAllowed({ id: "claude-00000000-0000-0000-0000-000000000001", backend: "claude" }), true,
    "主面板在 Codex 时，侧边 Claude 会话应独立读取 claudeAllowApprovals");

  // 2) queueReorderAvailable 与 finishQueueDrag 拒绝已销毁/隐藏面板，且 reloadQueue 失败按归属隔离并忽略 AbortError
  const makeEl = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    hasPointerCapture: () => false,
    releasePointerCapture() {},
  });
  const queueNotices = [];
  const queueMutates = [];
  let mainThreadSelected = "thread-b";
  let qBusy = false, qStopping = false, qSending = null;
  const disposedSidePane = {
    id: "side-a",
    primaryMain: false,
    threadId: "thread-a",
    disposed: true,
    visible: false,
    state: { thread: { id: "thread-a", queuedMessages: [{ id: "m1" }, { id: "m2" }] }, queueVersion: 1 },
    reloadQueue: () => Promise.reject(Object.assign(new Error("切换会话"), { name: "AbortError" })),
  };
  const liveHiddenSidePane = {
    id: "side-hidden-a",
    primaryMain: false,
    threadId: "thread-a",
    disposed: false,
    visible: false,
    state: { threadId: "thread-a", thread: { id: "thread-a", queuedMessages: [{ id: "m1" }, { id: "m2" }] }, queueVersion: 2 },
    isVisible: () => false,
    reloadQueue: () => Promise.reject(new Error("网络抖动")),
    applyQueueSnapshot: () => ({ needsReload: true }),
  };
  const qCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Error, Date, Number, Math,
    document: { hidden: false, querySelector: () => ({ hidden: false }), removeEventListener() {} },
    clearTimeout, cancelAnimationFrame: () => {},
    session: sessionObj,
    connected: true,
    get busy() { return qBusy; },
    setBusy: v => { qBusy = v; },
    get stopping() { return qStopping; },
    setStopping: v => { qStopping = v; },
    get sending() { return qSending; },
    setSending: v => { qSending = v; },
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    creationProject: "",
    pending: null,
    editingMessage: null,
    readMainSessionState: () => ({ selectedId: mainThreadSelected, creating: false, thread: { id: mainThreadSelected, queuedMessages: [] }, queueVersion: 1 }),
    getMainConversationPane: () => null,
    getMainPaneRef: () => null,
    getConversationPanesForThread: id => (id === "thread-a" ? [liveHiddenSidePane] : []),
    notifySidePanesReceiptChanged: () => {},
    privateInputScope: () => "scope-r2",
    threadReadOnly: () => false,
    compactionLocked: () => false,
    receiptForPayload: () => null,
    confirmedSendDisplayFor: () => false,
    hiddenQueuedEditingIds: () => null,
    applySidebarThreadQueue: () => false,
    syncNoticeOwner: () => {},
    notice: (msg, err) => { queueNotices.push({ msg, err, at: mainThreadSelected }); },
    mutate: (...args) => { queueMutates.push(args); return Promise.resolve({}); },
  });
  rawVm.runInContext(source.moduleText("features/conversation/receipt-context.js"), qCtx);
  rawVm.runInContext(source.moduleText("features/queue/state.js"), qCtx);
  rawVm.runInContext(source.moduleText("features/queue/queue.js"), qCtx);

  assert.equal(qCtx.queueReorderAvailable(disposedSidePane), false, "已销毁侧边面板必须禁用队列排序");
  assert.equal(qCtx.queueReorderAvailable(liveHiddenSidePane), false, "隐藏态侧边面板必须禁用队列排序");
  qCtx.setQueueDrag({
    pane: disposedSidePane,
    threadId: "thread-a",
    ids: ["m1", "m2"],
    order: ["m2", "m1"],
    active: true,
    row: makeEl("div"),
    queue: makeEl("div"),
    pointerId: 1,
    timer: null,
    frame: null,
    move() {},
    up() {},
    cancel() {},
  });
  qCtx.finishQueueDrag({ commit: true, render: true });
  assert.equal(queueMutates.length, 0, "已销毁面板结束拖拽时不得提交 reorderQueued 写请求");
  assert.equal(rawVm.runInContext("queueDrag", qCtx), null, "finishQueueDrag 应清理全局 queueDrag");

  // 隐藏侧边面板 A 回退 reloadQueue 失败时不得在主面板 B 弹出红字，切回 A 后补显
  qCtx.applyQueueReorderResult("thread-a", { queuedMessages: [{ id: "m1" }, { id: "m2" }] }, -1, liveHiddenSidePane);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queueNotices.length, 0, "隐藏侧边面板 A 的 reloadQueue 失败不得串显到当前会话 B");
  mainThreadSelected = "thread-a";
  qCtx.syncReceiptNotices();
  assert.equal(queueNotices.length, 1, "切回会话 A 后应补显延迟的队列同步失败提示");
  assert.match(queueNotices[0].msg, /队列顺序同步失败：网络抖动/);

  // AbortError 中止错误静默忽略不弹提示
  queueNotices.length = 0;
  const abortPane = { ...liveHiddenSidePane, reloadQueue: () => Promise.reject(Object.assign(new Error("切换会话"), { name: "AbortError" })) };
  qCtx.applyQueueRead("thread-a", { queuedMessages: [{ id: "m1" }] }, 999, abortPane);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queueNotices.length, 0, "切会话中止 reloadQueue 产生的 AbortError 不得弹出错误提示");

  // 3) recoverCompaction 在 reloadThread 期间切会话后不得把原会话状态提示串显到新会话
  const compNotices = [];
  let compSelected = "thread-a";
  let resolveReload;
  const compCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Error, Date, Number, Math,
    document: { hidden: false, querySelector: () => ({ hidden: false }) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null },
    session: sessionObj,
    connected: true,
    busy: false, stopping: false, sending: null,
    setBusy() {}, setStopping() {}, setSending() {},
    creationBackend: "codex", creationInstanceId: "codex:local", creationProject: "",
    readMainSessionState: () => ({ selectedId: compSelected, creating: false, selectionVersion: 1 }),
    readMainComposerState: () => ({}),
    getMainConversationPane: () => null,
    getConversationPanesForThread: () => [],
    notifySidePanesReceiptChanged: () => {},
    notifySidePanesCompactionChanged: () => {},
    privateInputScope: () => "scope-r2",
    threadReadOnly: () => false,
    isClaude: () => false, isAntigravity: () => false, claudeNativeQueue: () => false, claudeThreadId: () => false,
    currentThreadDisplay: () => null, modelIdentityMatches: () => true, pendingFeedbackReady: () => false,
    randomId: () => "c-r2", receiptResultState: r => r?.state || "unknown", operationErrorState: () => "failed",
    updateComposer: () => {}, scheduleMessages: () => {}, applyQueuedSendResult: () => {}, syncNoticeOwner: () => {},
    reloadThread: () => new Promise(res => { resolveReload = res; }),
    notice: (msg, err) => { compNotices.push({ msg, err, at: compSelected }); },
    api: async () => ({}),
  });
  rawVm.runInContext(source.moduleText("features/conversation/receipt-context.js"), compCtx);
  rawVm.runInContext(source.moduleText("features/conversation/compaction.js"), compCtx);
  const recoverPromise = compCtx.recoverCompaction("thread-a");
  compSelected = "thread-b";
  resolveReload();
  await recoverPromise;
  assert.equal(compNotices.length, 0, "recoverCompaction 等待 reloadThread 期间切去会话 B，不得在 B 弹出 A 的压缩状态提示");
});


test("架构清零回归：transportConnected 按后端解耦在线态、按实例隔离模型目录注册表与 Fast 归属", async () => {
  const source = await loadHarnessAppSource();

  // 1) 传输在线但 Codex 离线、AGY/Claude 在线：主面板切去 Codex 时 connected=false，但 AGY/Claude 侧边面板与全局新建保持在线；反向亦然
  const sess = {
    device: { id: "dev-arch" },
    serviceConnected: false,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };
  let mainBackend = "codex";
  let curConnected = false;
  let curTransport = true;
  const capCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, RegExp,
    get session() { return sess; },
    get connected() { return curConnected; },
    get transportConnected() { return curTransport; },
    get creationBackend() { return mainBackend; },
    readMainSessionState: () => ({ creating: true, selectedId: null, thread: null }),
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    relatedNavigationOwner: null,
    relatedSessionView: null,
    relatedThreadViews: new Map(),
    syncRelatedMenuCapabilities: () => {},
    threadSideCapabilities: new Map(),
    threadSubagentCapabilities: new Map(),
  });
  rawVm.runInContext(source.moduleText("features/session/capabilities.js"), capCtx);
  assert.equal(capCtx.backendConnected("codex"), false, "Codex 离线时 codex 面板应为离线");
  assert.equal(capCtx.backendConnected({ id: "antigravity-side-1", backend: "antigravity" }), true,
    "主面板切去离线 Codex 时，在线 Antigravity 侧边面板不得被全局 connected=false 锁死");
  assert.equal(capCtx.backendConnected("claude-00000000-0000-0000-0000-000000000001"), true,
    "主面板切去离线 Codex 时，在线 Claude 侧边面板不得被锁死");
  assert.equal(capCtx.anyBackendConnected(), true, "任一后端在线时全局新建与侧栏仍保持可用");

  // 反向：主面板切到在线 Antigravity（connected=true），离线 Codex 侧边面板仍严格保持离线
  mainBackend = "antigravity";
  curConnected = true;
  assert.equal(capCtx.backendConnected({ id: "codex-side-1", backend: "codex" }), false,
    "主面板切回在线 Antigravity 时，离线 Codex 侧边面板不得错误解锁");

  // 传输层断开时全部后端一律离线
  curTransport = false;
  assert.equal(capCtx.backendConnected("antigravity"), false, "传输层断线时所有后端必须离线");
  assert.equal(capCtx.anyBackendConnected(), false, "传输层断线时全局在线态必须为 false");

  // 2) 按实例隔离模型目录：主面板切到 Claude 加载 Claude 模型，侧边 Codex 面板独立加载 Codex 模型互不覆写，且 modelForId 按列表精准匹配
  const apiModelCalls = [];
  let mainInst = "claude:wsl-us";
  let mainBack = "claude";
  const modelCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Date, Number, RegExp, Error,
    session: { device: { id: "dev-arch", createdAtMs: 1 }, capabilities: { fastMode: true, serviceFastMode: true } },
    nativeConnectionVersion: 7,
    creationProject: "",
    readMainSessionState: () => ({ selectedId: "claude-main", creating: false }),
    readMainComposerState: () => ({ selectedEffort: "" }),
    getMainPaneComposer: () => null,
    getConversationPanesForThread: () => [],
    getAllRegisteredConversationPanes: () => [],
    notifyAllPanesModelsUpdated: () => {},
    notifySidePanesModelsUpdated: () => {},
    updateComposer: () => {},
    scheduleMessages: () => {},
    scheduleCatalogRefresh: () => {},
    privateInputScope: () => "scope-arch",
    activeBackend: () => mainBack,
    activeInstanceId: () => mainInst,
    isClaude: () => mainBack === "claude",
    sessionInstanceEnabled: () => true,
    validRelatedThreadId: () => true,
    claudeThreadId: id => String(id || "").startsWith("claude-"),
    antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
    permissionModeKnown: () => true,
    catalogFallbackMs: 600_000,
    catalogRetryMs: 10_000,
    catalogUsable: v => Boolean(v?.loadedAt > 0),
    catalogNeedsRefresh: () => false,
    cacheDisplayData: () => {},
    threadDisplayKey: id => id,
    threadDisplays: new Map(),
    rememberThreadDisplay: () => {},
    currentThreadDisplay: () => null,
    threadDeleted: () => false,
    awaitCatalogReplacement: async p => p,
    api: async (path, payload) => {
      apiModelCalls.push({ path, payload });
      if (payload.backend === "codex") {
        return {
          data: [{ model: "gpt-5.4", displayName: "GPT 5.4", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
          defaultModel: "gpt-5.4",
          defaultReasoningEffort: "high",
          fastModeAvailability: { available: true },
          fastModelAliases: ["gpt-5.4"],
        };
      }
      return {
        data: [{ model: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6-2026", displayName: "Sonnet 4.6", supportedReasoningEfforts: [{ reasoningEffort: "max" }] }],
        defaultModel: "claude-sonnet-4-6",
        defaultReasoningEffort: "max",
      };
    },
  });
  rawVm.runInContext(source.moduleText("features/composer/options-state.js"), modelCtx);
  rawVm.runInContext(source.moduleText("features/composer/model-identity.js"), modelCtx);
  rawVm.runInContext(source.moduleText("features/composer/model-catalog.js"), modelCtx);
  rawVm.runInContext(source.moduleText("features/composer/models.js"), modelCtx);

  modelCtx.setModelsScope("claude:wsl-us");
  await modelCtx.loadModels(true);
  // 主面板在 Claude，侧边 Codex 面板独立加载 codex:local
  await modelCtx.loadModels(true, { context: { backend: "codex", instanceId: "codex:local", threadId: "codex-side-1" } });

  const mainCatalog = modelCtx.readModelCatalogForInstance("claude:wsl-us");
  const sideCodexCatalog = modelCtx.readModelCatalogForInstance("codex:local");
  assert.equal(mainCatalog.models[0]?.model, "claude-sonnet-4-6", "侧边 Codex 加载不得覆写主面板 Claude 模型目录");
  assert.equal(sideCodexCatalog.models[0]?.model, "gpt-5.4", "侧边 Codex 面板应拥有独立的 Codex 模型目录");
  assert.equal(sideCodexCatalog.defaults.fastModeOwner, JSON.stringify(["scope-arch", "codex:local", 7]),
    "侧边 Codex 面板应写入归属自身实例的 fastModeOwner，不再被主面板 Claude 实例导致 Fast 永久 loading");
  assert.equal(
    modelCtx.modelForId("gpt-5.4", { backend: "codex", modelsList: sideCodexCatalog.models })?.displayName,
    "GPT 5.4",
    "modelForId 显式传入 backend 与 modelsList 后不串用主面板全局 models"
  );
  assert.equal(
    modelCtx.modelForId("claude-sonnet-4-6-2026", { backend: "claude", modelsList: mainCatalog.models })?.model,
    "claude-sonnet-4-6",
    "Claude 别名解析在显式传入 backend='claude' 与 modelsList 时正常工作"
  );

  // 3) 回归 P0 #1 与 P1 #8：主面板加载 Claude 后切去 Codex，再由侧边面板对 Claude 发起 includeAvailable:true（即使目录需要刷新），
  //    syncMainModelCatalogMirror 不得把旧 modelsPromise 写入 entry.promise 引发死循环；切回 Claude 时 syncBackendModels 从注册表即时恢复不清空。
  let needsRefresh = true;
  modelCtx.catalogNeedsRefresh = () => needsRefresh;
  const claudeEntryBefore = rawVm.runInContext('modelCatalogByKey.get("claude:wsl-us")', modelCtx);
  assert.equal(claudeEntryBefore.promise, null, "syncMainModelCatalogMirror 绝不能把主面板 modelsPromise 写入 entry.promise");
  mainBack = "codex";
  mainInst = "codex:local";
  modelCtx.syncBackendModels();
  assert.equal(modelCtx.readModelCatalogForInstance("codex:local").models[0]?.model, "gpt-5.4",
    "主面板切入 codex:local 时应直接从 modelCatalogByKey 恢复已有目录而非清空");
  const callsBeforeSideInclude = apiModelCalls.length;
  const sideClaudeRefresh = await modelCtx.loadModels(false, {
    includeAvailable: true,
    context: { backend: "claude", instanceId: "claude:wsl-us", threadId: "claude-side-2" }
  });
  assert.equal(sideClaudeRefresh[0]?.model, "claude-sonnet-4-6",
    "主面板切走后，侧边面板带 includeAvailable:true 刷新原主面板实例必须正常返回而非死循环");
  assert.equal(apiModelCalls.length, callsBeforeSideInclude + 1, "应只发出一次 /api/read/models 请求");
  assert.equal(rawVm.runInContext('modelCatalogByKey.get("claude:wsl-us").promise', modelCtx), null, "侧边请求结束后 entry.promise 必须清零");
  needsRefresh = false;

  // 4) 回归 P0 #3：主面板 Codex 离线（connected=false, transportConnected=true）时，在线 AGY 侧边面板租约不得被提前释放
  const presenceCalls = [];
  let presenceConnected = false;
  let presenceTransport = true;
  const presenceSession = {
    device: { id: "dev-presence" },
    serviceConnected: false,
    capabilities: { sideIdleRelease: true, antigravitySessions: true, claudeSessions: false }
  };
  const spCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Date, Math, setTimeout, clearTimeout,
    document: { hidden: false },
    get connected() { return presenceConnected; },
    get transportConnected() { return presenceTransport; },
    pageLeaving: false,
    get session() { return presenceSession; },
    creationBackend: "codex",
    readMainSessionState: () => ({ selectedId: "codex-main", creating: false, thread: { id: "codex-main", backend: "codex" } }),
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    relatedNavigationOwner: null, relatedSessionView: null, relatedThreadViews: new Map(),
    syncRelatedMenuCapabilities: () => {}, threadSideCapabilities: new Map(), threadSubagentCapabilities: new Map(),
    canMainPaneTakeFocus: () => false, getMainPaneRef: () => null, syncAllSidePanePresences: () => {},
    randomId: () => "view-1", desktopWindowBridge: () => null,
    focusPromptEditor: () => {}, focusPromptEnd: () => false,
    api: async (path, body) => { presenceCalls.push({ path, body }); return {}; },
  });
  rawVm.runInContext(source.moduleText("features/session/capabilities.js"), spCtx);
  rawVm.runInContext(source.moduleText("features/session/side-panel.js"), spCtx);
  const agySideThread = { id: "antigravity-side-9", backend: "antigravity", serviceSide: true };
  spCtx.syncPaneSidePresence("pane-agy-1", { threadId: "antigravity-side-9", thread: agySideThread, visible: true });
  assert.equal(presenceCalls.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，AGY 侧边面板必须正常续租");
  assert.equal(presenceCalls[0].body.visible, true);
  presenceTransport = false;
  spCtx.syncPaneSidePresence("pane-agy-1", { threadId: "antigravity-side-9", thread: agySideThread, visible: true });
  assert.equal(presenceCalls.length, 2, "传输层真正断线时，AGY 侧边面板应立即释放租约");
  assert.equal(presenceCalls[1].body.visible, false);

  // 5) 回归 P1 #9 & #10：transportConnected=false 时即使 stream.readyState===OPEN，#new-chat 也保持禁用；
  //    主面板 Codex 离线但 AGY 在线时，侧栏 pin/rename/delete/receipt 核对仍正常放行。
  const sideActionMutates = [];
  let actConnected = false;
  let actTransport = true;
  const actSession = {
    device: { id: "dev-act" },
    readOnly: false,
    serviceConnected: false,
    capabilities: { antigravitySessions: true, nativePermanentDeletion: true }
  };
  const actCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, RegExp, Date, Error,
    document: { activeElement: null, body: {}, getElementById: () => null },
    $: () => ({ contains: () => false, querySelectorAll: () => [] }),
    button: () => ({}), element: () => ({}), icon: () => ({}),
    createButton: () => ({}), createModalDialog: () => ({}), createTextInput: () => ({}),
    copyText: () => {}, notice: () => {}, closePopup: () => {}, openPopup: () => {}, togglePopup: () => {},
    desktopWindowBridge: () => null, isAndroidContainer: () => false,
    normalizeWorkspacePreview: () => null, openWorkspacePreviewWindow: () => {},
    closeComposerMenus: () => {}, loadSidebar: async () => {}, reloadThread: async () => {},
    renderSidebar: () => {}, saveSharedSettings: async () => {},
    mutate: async (action, payload) => { sideActionMutates.push({ action, payload }); return { ok: true }; },
    readMainSessionState: () => ({ selectedId: "codex-main", creating: false, thread: { id: "codex-main", backend: "codex" } }),
    getConversationPanesForThread: () => [], getSubscribedConversationPanes: () => [],
    relatedNavigationOwner: null, relatedSessionView: null, relatedThreadViews: new Map(),
    syncRelatedMenuCapabilities: () => {}, threadSideCapabilities: new Map(), threadSubagentCapabilities: new Map(),
    buildFileContextMenuOptions: () => [], openLocalFileInBrowser: () => {}, openPopupWithFileCapabilities: () => {},
    resolveFileCopyPaths: () => [], recoveryGeneration: 1, fileOpenInMenu: () => [],
    resolveTargetWritablePane: () => null, threadDeleted: () => false, threadDeletionLocked: () => false,
    sharedSettingsState: { settings: {} }, subscribeSharedSettings: () => {},
    creationBackend: "codex",
    get connected() { return actConnected; },
    get transportConnected() { return actTransport; },
    get session() { return actSession; },
    sidebar: {},
  });
  rawVm.runInContext(source.moduleText("features/session/capabilities.js"), actCtx);
  rawVm.runInContext(source.moduleText("features/sidebar/actions.js"), actCtx);
  await actCtx.changeSidebar({ threadId: "antigravity-side-9", pinned: true });
  assert.equal(sideActionMutates.length, 1, "主面板 Codex 离线但 AGY 在线时，侧栏置顶操作必须正常执行");
  assert.equal(sideActionMutates[0].action, "pinThread");
  actTransport = false;
  await actCtx.changeSidebar({ threadId: "antigravity-side-9", pinned: false });
  assert.equal(sideActionMutates.length, 1, "传输层离线时侧栏置顶操作必须被拦截");

  // 契约核对：shell.js 不得绕过 anyBackendConnected()/isTransportConnected() 用裸 stream.readyState===OPEN 放行 #new-chat
  const shellSrc = await readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8");
  assert.match(shellSrc, /const newChatOnline = typeof anyBackendConnected === "function"\s*\?\s*globalOnline/);

  // 6) 回归新增 P1/P2：主面板 Codex 离线但传输与 AGY 在线时，侧边 AGY 面板已读上报与 Skill 预热不被主面板 connected=false 拦截
  const readMutates = [];
  const ucCtx = rawVm.createContext({
    Map, Set, Array, Object, JSON, Promise, RegExp, Date, Error, setTimeout,
    document: { hidden: false },
    session: actSession,
    connected: false,
    transportConnected: true,
    creationBackend: "codex",
    readMainSessionState: () => ({ selectedId: "codex-main", creating: false, thread: { id: "codex-main", backend: "codex" } }),
    getMainConversationPane: () => null,
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    relatedNavigationOwner: null, relatedSessionView: null, relatedThreadViews: new Map(),
    syncRelatedMenuCapabilities: () => {}, threadSideCapabilities: new Map(), threadSubagentCapabilities: new Map(),
    COMMAND_SKILL_NAME_RE: /[a-z]/, canonicalSkillPathKey: s => s, resolveMessageSkillPath: () => null,
    loadPaneSkillChoices: async () => {}, loadSkillChoices: async () => {},
    renderSidebar: () => {}, resolveSessionSkillList: () => [], skillVisibleName: s => s,
    globalSkillChoices: [], messageSkillLoadScope: "", setMessageSkillLoadScope: () => {},
    skillCatalogUsable: () => false, skillCatalogs: new Map(), skillChoices: [], skillScope: "", skillScopeKey: s => s,
    resolveSkillTargetContext: () => null, extractEditableQuotesFromItem: () => [], formatQuotesForCopy: () => "",
    syncSideThreadUnread: () => {}, sessionMenu: { markSideThreadRead() {} },
    threadDeleted: () => false, threadDeletionLocked: () => false,
    markSidebarThreadReadLocally: () => true, sidebarReadRefreshSuppressions: new Set(),
    mutate: async (action, payload) => { readMutates.push({ action, payload }); return { ok: true }; },
  });
  rawVm.runInContext(source.moduleText("features/session/capabilities.js"), ucCtx);
  rawVm.runInContext(source.moduleText("features/messages/user-content.js"), ucCtx);
  const agyPane = {
    primaryMain: false, disposed: false, visible: true, threadId: "antigravity-side-9",
    state: { thread: { id: "antigravity-side-9", backend: "antigravity" }, historyInitialized: true, historyError: false, transcriptChecking: false, followMessages: true, messageVersion: 1 },
    markThreadReadLocally: () => true,
    callbacks: {},
  };
  await ucCtx.markVisibleThreadRead("antigravity-side-9", { opened: true, pane: agyPane });
  assert.equal(readMutates.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，侧边 AGY 面板应正常上报 markRead 消除未读蓝点");
  assert.equal(readMutates[0].action, "markRead");
  assert.equal(readMutates[0].payload.threadId, "antigravity-side-9");
});


test("已发送用户消息按「图片 → 文件 → 引用 → 会话」四层独立渲染，文件胶囊不被图片撑高", async () => {
  const source = await loadHarnessAppSource();
  const makeNode = (tag, className = "", text = null) => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      textContent: text ?? "",
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c); },
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
      },
      replaceChildren(...items) { this.children = items; },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        for (const child of this.children) {
          if (cls && child.classList?.contains(cls)) return child;
          const nested = child.querySelector?.(sel);
          if (nested) return nested;
        }
        return null;
      },
      contains(target) { return target === this || this.children.some(c => c.contains?.(target)); },
    };
    return node;
  };
  const ctx = rawVm.createContext({
    Set, Map, JSON, String, Number, Object, Array, Boolean,
    element: (tag, className = "", text = null) => makeNode(tag, className, text),
    $: (sel, root) => root?.querySelector?.(sel) || null,
    icon: name => makeNode("span", `ui-icon icon-${name}`),
    readMainSessionState: () => ({ selectedId: "t-4layer", thread: { cwd: "" } }),
    editingMessage: null,
    reconcileChildren(parent, children) { parent.replaceChildren(...children); },
    messageImage: (asset, alt, src) => makeNode("button", "message-image-link", `${alt}:${src}`),
    renderMessageFileAttachment: content => makeNode("span", "message-file-attachment", content.name || content.path || ""),
    renderMessageQuotesBar: () => makeNode("div", "message-quotes-bar"),
    setMarkdown(node, text) { node.textContent = text; },
    syncStreamText: (_k, t) => ({ text: t, streaming: false }),
    appendLinkedText() {}, bindMessageVideos() {}, videoPreviewMarkup: () => "",
    prepareRemoteTunnelAccess() {}, messageEditor: () => null,
    transcriptEventTypes: new Set(), renderTranscriptEvent: () => makeNode("div"),
    renderActivityErrorItem: () => makeNode("div"), renderImageViewItem: () => makeNode("div"),
    renderSkillReadItem: () => makeNode("div"), skillReadInfo: () => null,
    isSubagentItem: () => false, renderSubagentItem: () => makeNode("div"),
    genericToolPresentation: () => ({ icon: "tools", description: "工具" }),
    commandText: () => "", renderToolOutput() {}, textContent: item => item?.text || "",
    userMessageSkillOptions: () => ({}),
    userDisplayContent: item => ({ text: item.displayText ?? "", questionReplies: null }),
    claudeQuestionReplies: () => null, renderClaudeQuestionReply: () => makeNode("div"),
    renderQuestionReplyPairs() {},
    isMentionOwnedByWorkspaceQuotes: () => false,
    isMentionOwnedByInlineFileMentions: () => false,
  });
  rawVm.runInContext(source.moduleText("features/messages/items.js"), ctx);

  // 1) 四层齐全：图片 → 文件 → 引用 → 会话
  const fullNode = ctx.renderItem({
    id: "u-1",
    type: "userMessage",
    displayText: "核对四层结构",
    content: [
      { type: "localImage", path: "C:/tmp/photo.jpg" },
      { type: "localImage", path: "C:/tmp/screen.png" },
    ],
    remoteImages: [
      { source: "C:/tmp/photo.jpg", url: "/api/images/aaaaaaaaaaaaaaaaaaaa" },
      { source: "C:/tmp/screen.png", url: "/api/images/bbbbbbbbbbbbbbbbbbbb" },
    ],
    fileAttachments: [
      { kind: "file", name: "下载.mp4", path: "C:/tmp/下载.mp4" },
      { kind: "file", name: "月度汇报.xlsx", path: "C:/tmp/月度汇报.xlsx" },
    ],
    quotedReferences: [{ id: "q-1", kind: "message", preview: "摘录片段" }],
  });
  assert.deepEqual(
    fullNode.children.map(c => c.className),
    ["user-attachments", "user-file-attachments", "message-quotes-bar", "user-bubble markdown"],
    "已发送用户消息必须严格按 图片 → 文件 → 引用 → 会话 四层排布"
  );
  assert.equal(fullNode.children[0].children.length, 2, "图片层仅包含图片/视频缩略图");
  assert.ok(fullNode.children[0].children.every(c => c.className === "message-image-link"));
  assert.equal(fullNode.children[1].children.length, 2, "文件层仅包含文件/文件夹胶囊");
  assert.ok(fullNode.children[1].children.every(c => c.className === "message-file-attachment"));

  // 2) 空层省略：仅文件 + 会话时不渲染空的 .user-attachments
  const fileOnlyNode = ctx.renderItem({
    id: "u-2",
    type: "userMessage",
    displayText: "仅文件消息",
    content: [],
    fileAttachments: [{ kind: "file", name: "report.xlsx", path: "C:/tmp/report.xlsx" }],
  });
  assert.deepEqual(
    fileOnlyNode.children.map(c => c.className),
    ["user-file-attachments", "user-bubble markdown"],
    "无图片时应省略图片层，仅保留文件层与会话气泡"
  );

  // 3) CSS 契约：.user-file-attachments 独立单行横向滚动，.message-file-attachment 桌面 200px / 手机 168px 允许窄屏省略收缩，且不覆写彩色格式图标
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".user-attachments", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".user-attachments", "justify-content", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-attachments", "align-items", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "justify-content", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "flex-wrap", "nowrap"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "gap", "6px"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "max-width", "100%"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "min-width", "0"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "overflow-x", "auto"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments", "overflow-y", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".user-file-attachments > .message-file-attachment", "flex", "0 0 auto"), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "display", "inline-flex", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "align-items", "center", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "gap", "6px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "min-width", "0", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "max-width", /^min\(100%,\s*200px\)$/, { media: null }), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment > .ui-icon:not(.workspace-file-icon)", "color", "var(--muted)"), true);
  assert.equal(sheet.hasDeclaration(".message-file-attachment", "max-width", /^min\(100%,\s*168px\)$/, { media: "max-width: 760px" }), true);

  // 4) 文件与文件夹附件图标按格式对齐 ui/file-icons.js（.mp4 / .wav / .xlsx / 文件夹）
  const attachmentsMod = await import("../../assets/harness/attachments.js");
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => {
      const attrs = new Map();
      const props = new Map();
      const el = makeNode(tag, "");
      el.setAttribute = (k, v) => attrs.set(k, String(v));
      el.getAttribute = k => attrs.get(k) ?? null;
      el.style = { setProperty: (k, v) => props.set(k, String(v)), getPropertyValue: k => props.get(k) ?? "" };
      el.append = (...xs) => { el.children.push(...xs); };
      return el;
    },
  };
  try {
    const mp4Chip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "下载.mp4" });
    const wavChip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "audio.wav" });
    const xlsxChip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "file", name: "月度汇报.xlsx" });
    const folderChip = attachmentsMod.renderMessageFileAttachment({ type: "mention", kind: "folder", name: "logs-archive" });
    assert.equal(mp4Chip.children[0].getAttribute("data-file-icon"), "video");
    assert.equal(wavChip.children[0].getAttribute("data-file-icon"), "audio");
    assert.equal(xlsxChip.children[0].getAttribute("data-file-icon"), "spreadsheet");
    assert.equal(folderChip.children[0].getAttribute("data-file-icon"), "folder");
    assert.ok(xlsxChip.children[0].classList.contains("workspace-file-icon"));
    const queued = attachmentsMod.renderQueuedMessageAttachments({
      context: { fileAttachments: [{ kind: "file", name: "月度汇报.xlsx" }] },
    });
    assert.equal(queued.children[0].children[0].getAttribute("data-file-icon"), "spreadsheet");
  } finally {
    globalThis.document = origDoc;
  }
});


test("手机端进入设置页与返回过渡期间底层原页面保持可见、叠层顺序正确且背景图不透字", async () => {
  const sheet = loadHarnessCss();
  const [applySrc, dialogSrc, loginSrc, source] = await Promise.all([
    readFile(new URL("../../assets/harness/features/appearance/apply.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/appearance/dialog.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/session/login.js", import.meta.url), "utf8"),
    loadHarnessAppSource(),
  ]);

  // 1) CSS 网格叠放、层级高于侧栏且低于浮层菜单、背景图不透明阻隔与镜像层契约
  assert.equal(sheet.hasDeclaration(".remote-shell[data-mobile-navigation=true] > .workspace", "grid-column", "1"), true);
  assert.equal(sheet.hasDeclaration(".remote-shell[data-mobile-navigation=true] > .workspace", "grid-row", "1"), true);
  const mobileWorkspaceSel = ".remote-shell[data-mobile-navigation=true] > :is(.scheduled-workspace, .remote-access-workspace, .appearance-screen)";
  assert.equal(sheet.hasDeclaration(mobileWorkspaceSel, "grid-column", "1"), true);
  assert.equal(sheet.hasDeclaration(mobileWorkspaceSel, "grid-row", "1"), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "position", "relative"), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "z-index", /^calc\(var\(--layer-sidebar,\s*20\) \+ 10\)$/), true);
  assert.equal(sheet.hasDeclaration(".appearance-screen[data-settings-mobile=true]", "isolation", "isolate"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "position", "fixed"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "inset", "0"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "width", "100%"), true);
  assert.equal(sheet.hasDeclaration(".appearance-login-screen[data-settings-mobile=true]", "height", "100dvh"), true);
  assert.equal(sheet.hasDeclaration(":root[data-has-background=true] .appearance-screen[data-settings-mobile=true]", "background", "var(--bg)"), true);
  assert.equal(sheet.hasDeclaration(":root[data-has-background=true] .appearance-screen[data-settings-mobile=true] > .remote-background-layer", "display", "block"), true);
  assert.match(applySrc, /\.appearance-screen/);
  assert.match(dialogSrc, /onBeforeBack\?\.\(\);[\s\S]*?screen\.dataset\.settingsLeaving = "true";/);
  assert.match(dialogSrc, /renderPwaCacheState\(\);\s*\n\s*\/\/[^\n]*\n\s*syncRemoteBackground\(\);/);
  assert.match(loginSrc, /onBeforeBack:\s*\(\)\s*=>\s*\{[\s\S]*?page\.hidden = false;/);

  // 2) 运行时状态机：手机端进设置页滑入期间 workspace 保持可见（inert），animationend 后再隐藏；
  //    返回开始（onBeforeBack）立即复显 workspace 并广播一次 onConversationVisibility(true)，onBack 结束后解锁且不重复广播。
  const makeEl = (tag, className = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className,
      children: [],
      dataset: {},
      hidden: false,
      inert: false,
      parentNode: null,
      classList: {
        toggle(name, force) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          const next = force === undefined ? !set.has(name) : Boolean(force);
          if (next) set.add(name); else set.delete(name);
          el.className = [...set].join(" ");
        },
        add(name) { el.classList.toggle(name, true); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k); },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parentNode) n.parentNode.children = n.parentNode.children.filter(c => c !== n);
          n.parentNode = el;
          el.children.push(n);
        }
      },
      prepend(...nodes) {
        for (const n of nodes.reverse()) {
          if (!n) continue;
          if (n.parentNode) n.parentNode.children = n.parentNode.children.filter(c => c !== n);
          n.parentNode = el;
          el.children.unshift(n);
        }
      },
      replaceChildren(...nodes) {
        for (const c of el.children) c.parentNode = null;
        el.children = [];
        el.append(...nodes);
      },
      before() {},
      remove() {
        if (el.parentNode) {
          el.parentNode.children = el.parentNode.children.filter(c => c !== el);
          el.parentNode = null;
        }
      },
      contains(target) { return target === el || el.children.some(c => c.contains?.(target)); },
      querySelector(sel) { return sel === "#session-sidebar" ? sidebar : null; },
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatch(type, event) {
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
    };
    return el;
  };

  const sidebar = makeEl("aside", "sidebar");
  sidebar.id = "session-sidebar";
  const workspace = makeEl("div", "workspace");
  workspace.append(sidebar);
  const visibilityEvents = [];
  const openedSettings = [];
  const timers = new Map();
  let nextTimerId = 1;
  const ctx = rawVm.createContext({
    document: { activeElement: null },
    session: { transport: "remote", capabilities: {} },
    isAndroidContainer: () => false,
    matchMedia: query => ({
      matches: !query.includes("prefers-reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }),
    element: (tag, cls = "", text = "") => { const n = makeEl(tag, cls); n.textContent = text; return n; },
    button: (text, title, action, cls = "") => { const n = makeEl("button", cls); n.textContent = text; n.title = title; n.action = action; return n; },
    icon: name => makeEl("span", `ui-icon icon-${name}`),
    closePopup() {}, openPopup() {}, togglePopup() {},
    cancelAllQuestionAutoAdvance() {}, closeAllApprovalDeckOverlays() {}, restoreAllComposerFocusApprovalDecks() {},
    mountDesktopUpdateControl: () => () => {},
    requestAnimationFrame: fn => fn(),
    setTimeout: fn => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearTimeout: id => { timers.delete(id); },
    workspace,
    onConversationVisibility: visible => visibilityEvents.push(visible),
    openSettings: (host, hooks) => {
      const rec = { host, ...hooks, disposed: false };
      openedSettings.push(rec);
      return () => { rec.disposed = true; };
    },
    openScheduledTasks: () => () => {},
    openRemoteAccess: () => () => {},
    logout: () => {},
  });
  rawVm.runInContext(
    source.moduleText("ui/motion.js")
      + "\n"
      + source.moduleText("features/main-navigation.js")
      + "\nglobalThis.nav = mountMainNavigation({ workspace, openSettings, openScheduledTasks, openRemoteAccess, logout, onConversationVisibility });",
    ctx
  );

  // 进入设置页：滑入动画期间 workspace 仍保持可见（hidden=false, inert=true）
  ctx.nav.choose("settings");
  assert.equal(ctx.nav.settingsPage.hidden, false);
  assert.equal(workspace.hidden, false, "手机端滑入设置页期间原页面须保持可见，不得露出空白");
  assert.equal(workspace.inert, true, "滑入期间底层原页面须置 inert 防误触");
  assert.deepEqual(visibilityEvents, [false]);

  // 滑入动画结束：才隐藏底层 workspace
  ctx.nav.settingsPage.dispatch("animationend", { target: ctx.nav.settingsPage, animationName: "related-session-enter" });
  assert.equal(workspace.hidden, true);

  // 触发退出动画前回调（onBeforeBack）：底层 workspace 立刻恢复可见并广播一次复显
  openedSettings[0].onBeforeBack();
  assert.equal(workspace.hidden, false, "手机端滑出设置页开始时底层原页面须立刻可见，不得露出空白");
  assert.equal(workspace.inert, true, "滑出动画未结束前底层保持 inert 防误触");
  assert.deepEqual(visibilityEvents, [false, true]);

  // 退出动画完成（onBack）：卸载设置页、隐藏 settingsPage、解锁 workspace 且不重复广播复显
  openedSettings[0].onBack();
  assert.equal(openedSettings[0].disposed, true);
  assert.equal(ctx.nav.settingsPage.hidden, true);
  assert.equal(workspace.hidden, false);
  assert.equal(workspace.inert, false);
  assert.deepEqual(visibilityEvents, [false, true]);

  // 边界场景：入场动画未结束即立即返回，迟到的入场 animationend 不得错误隐藏已复显的 workspace
  ctx.nav.choose("settings");
  assert.equal(workspace.hidden, false);
  openedSettings[1].onBeforeBack();
  ctx.nav.settingsPage.dispatch("animationend", { target: ctx.nav.settingsPage, animationName: "related-session-enter" });
  assert.equal(workspace.hidden, false);
  openedSettings[1].onBack();
  assert.equal(workspace.hidden, false);
  assert.equal(workspace.inert, false);
});
