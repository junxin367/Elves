// SessionModel 正交生命周期状态机、持久/临时侧边分流、多面板租约与共享历史页合并单元测试。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import "./harness-test-safety.mjs";
import { findCalls, getObjProp, hasAstNode, parseTsxFile } from "./harness-ast.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
ensureWorkspaceTsHooks();
const noop = () => {};
function createMemoryStorage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() {
      return records.size;
    },
    key(index) {
      return [...records.keys()][index] ?? null;
    },
    getItem(key) {
      return records.has(String(key)) ? records.get(String(key)) : null;
    },
    setItem(key, value) {
      records.set(String(key), String(value));
    },
    removeItem(key) {
      records.delete(String(key));
    },
    clear() {
      records.clear();
    },
  };
}
async function flushMicrotasks(rounds = 20) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}
function localPage(windowOverrides = {}) {
  const document = {
    documentElement: { dataset: {}, style: {} },
    head: { append: noop },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const win = {
    location: new URL("http://127.0.0.1:45222/"),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    ...windowOverrides,
  };
  return { document, window: win };
}

const defaultBrowser = localPage({
  innerWidth: 1280,
  innerHeight: 800,
  dispatchEvent: () => true,
  localStorage: createMemoryStorage(),
  sessionStorage: createMemoryStorage(),
});
if (typeof globalThis.window === "undefined") {
  globalThis.window = defaultBrowser.window;
  globalThis.location = defaultBrowser.window.location;
  globalThis.matchMedia = defaultBrowser.window.matchMedia;
  globalThis.localStorage = defaultBrowser.window.localStorage;
  globalThis.sessionStorage = defaultBrowser.window.sessionStorage;
}
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    ...defaultBrowser.document,
    hidden: false,
    createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {} }),
    dispatchEvent: () => true,
  };
}

const {
  acquireSessionLease,
  applySideIdleReleasedToThread,
  canSessionAcceptEvents,
  canSessionReadHistory,
  createSessionLifecycleState,
  getSessionLeaseCount,
  getSessionLeaseOwners,
  isMissingThreadErrorForSession,
  isSessionEnded,
  isSessionExpired,
  isSessionHardEnded,
  isSessionMissing,
  isSessionMissingChecking,
  isSessionReadOnlyByLifecycle,
  mergeThreadMetaEvent,
  publishSessionStoreUpdate,
  reconcileThreadReadSnapshot,
  reduceSessionLifecycle,
  releaseSessionLease,
  resolveSessionBodyPlaceholder,
  resolveSessionComposerMode,
  subscribeSessionStore,
} = await import("../apps/elves-workspace/src/protocol/conversation/session-model.ts");

test("正交生命周期：缺失态重查期间 availability 保持 missing，500/410/200 分支零分裂", () => {
  let lc = createSessionLifecycleState({ ephemeral: true });
  assert.equal(resolveSessionBodyPlaceholder(lc, false), "skeleton");
  assert.equal(canSessionReadHistory(lc), true);

  // 404 → missing
  let r = reduceSessionLifecycle(lc, { type: "THREAD_MISSING", message: "未找到" });
  lc = r.state;
  assert.equal(isSessionMissing(lc), true);
  assert.equal(isSessionMissingChecking(lc), false);
  assert.equal(isSessionEnded(lc), true);
  assert.equal(isSessionHardEnded(lc), false);
  assert.equal(canSessionReadHistory(lc), false);
  assert.equal(canSessionAcceptEvents(lc), false);
  assert.equal(resolveSessionBodyPlaceholder(lc, false), "missing_error");
  assert.equal(isSessionReadOnlyByLifecycle(lc, "side"), true);

  // 点击重新检查：threadFetch 进入 loading，availability 仍为 missing
  lc = reduceSessionLifecycle(lc, { type: "THREAD_FETCH_START", requestId: 1 }).state;
  assert.equal(isSessionMissing(lc), true);
  assert.equal(isSessionMissingChecking(lc), true);
  assert.equal(canSessionReadHistory(lc), false, "重查期间禁止并行历史读回写");
  assert.equal(resolveSessionBodyPlaceholder(lc, false), "skeleton");

  // 并行历史读若意外到达，绝不能越权清除 missing
  const ignoredHistory = reduceSessionLifecycle(lc, { type: "HISTORY_LOADED", latestPage: true }).state;
  assert.equal(isSessionMissing(ignoredHistory), true);
  assert.equal(ignoredHistory.historyFetch.initialized, false);

  // 重查返回 500：退回 missing_error，不丢失缺失保护
  lc = reduceSessionLifecycle(lc, { type: "THREAD_FETCH_FAILED", requestId: 1, message: "网关 500" }).state;
  assert.equal(isSessionMissing(lc), true);
  assert.equal(isSessionMissingChecking(lc), false);
  assert.equal(lc.missingReason, "网关 500");
  assert.equal(resolveSessionBodyPlaceholder(lc, false), "missing_error");

  // 再次重查命中 410（临时侧边过期）：原子清除 missing 并转 expired
  lc = reduceSessionLifecycle(lc, { type: "THREAD_FETCH_START", requestId: 2 }).state;
  lc = reduceSessionLifecycle(lc, { type: "SIDE_EXPIRED", mode: "side", threadEphemeral: true }).state;
  assert.equal(isSessionMissing(lc), false);
  assert.equal(isSessionMissingChecking(lc), false);
  assert.equal(isSessionExpired(lc), true);
  assert.equal(isSessionHardEnded(lc), true);
  assert.equal(resolveSessionComposerMode(lc, { id: "t1", ephemeral: true, sideThreadExpired: true }), "expired_banner");
  assert.equal(resolveSessionBodyPlaceholder(lc, false), "empty");

  // 持久侧边遇到 410 不得转 expired，必须走 missing
  let persistent = createSessionLifecycleState({ ephemeral: false });
  persistent = reduceSessionLifecycle(persistent, { type: "SIDE_EXPIRED", mode: "side", threadEphemeral: false, message: "410" }).state;
  assert.equal(isSessionMissing(persistent), true);
  assert.equal(isSessionExpired(persistent), false);

  // missing 重查成功恢复 active → 触发 fetchHistory
  let recovered = reduceSessionLifecycle(persistent, { type: "THREAD_FETCH_START", requestId: 3 }).state;
  r = reduceSessionLifecycle(recovered, { type: "THREAD_LOADED", thread: { id: "t2", ephemeral: false }, requestId: 3 });
  recovered = r.state;
  assert.equal(recovered.availability, "active");
  assert.equal(isSessionMissing(recovered), false);
  assert.ok(r.effects.includes("fetchHistory"));
  assert.equal(canSessionReadHistory(recovered), true);
});

test("[R19 P1] remote/sideIdleReleased 严格区分持久侧边与临时侧边", () => {
  // 持久侧边（ephemeral: false）：保持 active + 可写，仅标 notLoaded + stale
  const persistentThread = { id: "p1", ephemeral: false, status: { type: "idle" } };
  const pOutcome = applySideIdleReleasedToThread(persistentThread, { threadId: "p1", ephemeral: false }, false);
  assert.equal(pOutcome.ephemeral, false);
  assert.equal(pOutcome.expired, false);
  assert.deepEqual(pOutcome.nextThread.status, { type: "notLoaded" });
  assert.equal(pOutcome.nextThread.sideIdleReleased, undefined);
  assert.equal(pOutcome.nextThread.sideThreadExpired, undefined);

  let pLc = createSessionLifecycleState({ ephemeral: false });
  pLc = reduceSessionLifecycle(pLc, { type: "THREAD_LOADED", thread: persistentThread }).state;
  const pRes = reduceSessionLifecycle(pLc, { type: "SIDE_IDLE_RELEASED", mode: "side", threadEphemeral: false, paramEphemeral: false });
  assert.equal(pRes.state.availability, "active");
  assert.equal(pRes.state.freshness, "stale");
  assert.equal(isSessionEnded(pRes.state), false);
  assert.equal(isSessionReadOnlyByLifecycle(pRes.state, "side"), false);
  assert.equal(resolveSessionComposerMode(pRes.state, pOutcome.nextThread), "form");

  // 临时侧边（ephemeral: true）：进入 idle_released 只读终态并展示退订横幅
  const ephemeralThread = { id: "e1", ephemeral: true, status: { type: "idle" } };
  const eOutcome = applySideIdleReleasedToThread(ephemeralThread, { threadId: "e1", ephemeral: true }, true);
  assert.equal(eOutcome.ephemeral, true);
  assert.equal(eOutcome.expired, true);
  assert.equal(eOutcome.nextThread.sideIdleReleased, true);
  assert.equal(eOutcome.nextThread.sideThreadExpired, true);

  let eLc = createSessionLifecycleState({ ephemeral: true });
  eLc = reduceSessionLifecycle(eLc, { type: "THREAD_LOADED", thread: ephemeralThread }).state;
  const eRes = reduceSessionLifecycle(eLc, { type: "SIDE_IDLE_RELEASED", mode: "side", threadEphemeral: true, paramEphemeral: true });
  assert.equal(eRes.state.availability, "idle_released");
  assert.equal(isSessionEnded(eRes.state), true);
  assert.equal(isSessionHardEnded(eRes.state), true);
  assert.equal(isSessionReadOnlyByLifecycle(eRes.state, "side"), true);
  assert.equal(resolveSessionComposerMode(eRes.state, eOutcome.nextThread), "idle_released_banner");
});

test("多面板共享资源租约：同一会话双面板共存，关闭其一不影响另一面板租约", () => {
  const scope = "test-lease-scope";
  const threadId = "shared-thread-1";
  assert.equal(acquireSessionLease(scope, threadId, "main"), 1);
  assert.equal(acquireSessionLease(scope, threadId, "side-1"), 2);
  assert.deepEqual(getSessionLeaseOwners(scope, threadId).sort(), ["main", "side-1"]);

  assert.equal(releaseSessionLease(scope, threadId, "side-1"), 1);
  assert.equal(getSessionLeaseCount(scope, threadId), 1);
  assert.deepEqual(getSessionLeaseOwners(scope, threadId), ["main"]);

  assert.equal(releaseSessionLease(scope, threadId, "main"), 0);
  assert.equal(getSessionLeaseCount(scope, threadId), 0);
});

test("单源快照合并与多面板同会话订阅广播：主/侧共享权威写入，不漏保 backgroundTaskItems 且跳过发布源自身", () => {
  const latest = { id: "t-sync", status: { type: "idle" }, tokenUsage: { total: 10 }, fastMode: false };
  const prev = { id: "t-sync", backgroundTaskItems: [{ id: "bg-1", status: "running" }] };
  reconcileThreadReadSnapshot(latest, prev, {
    usageChanged: true,
    notifiedTokenUsage: { total: 99 },
    fastChanged: true,
    notifiedFastMode: true,
  });
  assert.deepEqual(latest.tokenUsage, { total: 99 });
  assert.equal(latest.fastMode, true);
  assert.deepEqual(latest.backgroundTaskItems, [{ id: "bg-1", status: "running" }], "详情响应省略 backgroundTaskItems 时必须保留同会话运行态快照");

  const updated = mergeThreadMetaEvent(latest, "thread/settings/updated", {
    fastMode: false,
    nativeCapabilities: { goal: true, compact: false },
  });
  assert.equal(updated.fastMode, false);
  assert.equal(updated.capabilities.goalComposer, true);
  assert.equal(updated.capabilities.compact, false);

  const mainNotified = [],
    sideNotified = [];
  const unsubMain = subscribeSessionStore("s1", "t-sync", "main", ev => mainNotified.push(ev.reason));
  const unsubSide = subscribeSessionStore("s1", "t-sync", "side-1", ev => sideNotified.push(ev.reason));
  try {
    publishSessionStoreUpdate("s1", "t-sync", "main", "reload");
    assert.deepEqual(mainNotified, [], "不得回环通知发布源自身");
    assert.deepEqual(sideNotified, ["reload"], "同会话侧边面板必须收到权威快照广播");
    publishSessionStoreUpdate("s1", "t-sync", "side-1", "fresh");
    assert.deepEqual(mainNotified, ["fresh"], "同会话主面板必须收到侧边发布的新鲜快照广播");
  } finally {
    unsubMain();
    unsubSide();
  }
});

const {
  buildComposerAddMenuOptions,
  classifyInlineSendFailure,
  evaluateFastModePolicy,
  externalHolderLabelFor,
  isFastModelSupported,
  parseGoalPrefix,
  resolveSessionSkillContext,
  supportsSessionGoalComposer,
} = await import("../apps/elves-workspace/src/protocol/composer/composer-rules.ts");

test("参数化读契约（main / side / subagent）：三种模式共享正交状态机，subagent 恒为只读", () => {
  for (const mode of ["main", "side", "subagent"]) {
    let lc = createSessionLifecycleState({ ephemeral: false });
    assert.equal(resolveSessionBodyPlaceholder(lc, false), "skeleton", `${mode}: 首载必须展示纯骨架`);
    assert.equal(canSessionAcceptEvents(lc), true);
    assert.equal(canSessionReadHistory(lc), true);

    lc = reduceSessionLifecycle(lc, {
      type: "THREAD_LOADED",
      thread: { id: `t-${mode}`, ephemeral: false, status: { type: "idle" } },
      requestId: 1,
    }).state;
    lc = reduceSessionLifecycle(lc, { type: "HISTORY_LOADED" }).state;
    assert.equal(resolveSessionBodyPlaceholder(lc, true), "none");
    assert.equal(isSessionReadOnlyByLifecycle(lc, mode), mode === "subagent", `${mode}: subagent 必须恒定只读，main/side 正常可写`);

    lc = reduceSessionLifecycle(lc, { type: "THREAD_MISSING", reason: "unknown thread" }).state;
    assert.equal(isSessionReadOnlyByLifecycle(lc, mode), true, `${mode}: missing 必须锁定只读`);
    assert.equal(resolveSessionBodyPlaceholder(lc, false), "missing_error");
    assert.equal(canSessionAcceptEvents(lc), false);
    assert.equal(canSessionReadHistory(lc), false);
  }
});

test("主侧共享输入区业务规则契约（composer-rules.js）：Fast、目标模式、+ 菜单、占用文案与 04b 内联失败单源一致", () => {
  // Fast 别名与 GPT 家族判定（主侧共用）
  assert.equal(isFastModelSupported("gpt-5.4"), true);
  assert.equal(isFastModelSupported("claude-sonnet-4"), false);
  assert.equal(isFastModelSupported("alias-gpt", { fastModelAliases: { "alias-gpt": "openai/gpt-5.4" } }), true);
  assert.equal(isFastModelSupported("gpt-fake", { fastModelAliases: { "gpt-fake": "anthropic/claude-opus-4" } }), false);

  const disabledPolicy = evaluateFastModePolicy({
    modelSupported: true,
    directoryReady: true,
    availability: { available: false, reason: "管理员已禁用" },
    preference: true,
    serviceFastMode: true,
  });
  assert.equal(disabledPolicy.supported, false);
  assert.equal(disabledPolicy.canDisable, true, "已保存 Fast 在管理员禁用后仍允许关闭");

  // 目标模式边界：持久侧边允许、临时侧边禁止；AGY 仅允许精确 /goal（可带前导空白），Codex 允许 /go+al
  assert.equal(supportsSessionGoalComposer({ ephemeral: false, capabilities: { goalComposer: true } }), true);
  assert.equal(supportsSessionGoalComposer({ ephemeral: true, capabilities: { goalComposer: true } }), false);
  assert.deepEqual(parseGoalPrefix("/goal   修完再提交"), { start: 0, end: 8, tokenEnd: 5 });
  assert.deepEqual(parseGoalPrefix("/gooal 修完再提交", "codex"), { start: 0, end: 7, tokenEnd: 6 });
  assert.deepEqual(parseGoalPrefix("  /goal  修完再提交", "antigravity"), { start: 0, end: 9, tokenEnd: 7 });
  assert.equal(parseGoalPrefix("/gooal 修完再提交", "antigravity"), null);
  assert.equal(parseGoalPrefix("普通消息"), null);

  // 外部占用进程文案
  assert.match(externalHolderLabelFor({ kind: "interactive", entrypoint: "cli", pid: 4321 }), /终端里打开的 claude.*PID 4321/);
  assert.match(externalHolderLabelFor({ kind: "bg", pid: 99 }), /后台任务.*PID 99/);

  // 04b 内联发送失败分类：本地权限策略 403 与下游 CLI 未登录 424（仅顶部提醒“账号未登录”，不写入会话正文）均不内联，服务端 502 内联
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 403, message: "当前会话只读，无权发送" }).inline, false);
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 502, message: "Bad Gateway" }).inline, true);
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 424, backendAuthRequired: true, message: "Please sign in" }).inline, false);
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 424, message: "" }).backendAuthRequired, true);
  assert.equal(classifyInlineSendFailure("setGoal", "t1", { code: 502, message: "Bad Gateway" }).inline, false);

  // Skill 上下文按后端隔离
  assert.deepEqual(resolveSessionSkillContext("t1", "codex", "codex:local"), {
    scope: "thread:t1",
    payload: { threadId: "t1" },
  });
  assert.deepEqual(resolveSessionSkillContext("t1", "claude", "claude:wsl"), {
    scope: "claude:claude:wsl:thread:t1",
    payload: { threadId: "t1", backend: "claude", instanceId: "claude:wsl" },
  });
  assert.equal(resolveSessionSkillContext("t1", "claude", ""), null);

  // + 菜单项构造契约：压缩上下文图标必须固定为 compactContext
  const addItems = buildComposerAddMenuOptions({
    scheduledSupported: true,
    compactSupported: true,
    compactUsageText: "（40%）",
    goalSupported: true,
    localFilesSupported: true,
  });
  assert.deepEqual(
    addItems.map(i => i.value),
    ["schedule", "compact", "goal", "files", "images"],
  );
  assert.equal(addItems.find(i => i.value === "compact").icon, "compactContext");
});

const { applyHistoryPageToState, pruneCachedHistory } = await import("../apps/elves-workspace/src/protocol/conversation/history.ts");
const { claudeHistoryCursor, orderClaudeHistoryTurns } = await import("../apps/elves-workspace/src/protocol/conversation/history-state.ts");
const { createWindowedTranscriptController } = await import("../apps/elves-workspace/src/protocol/conversation/windowed-transcript.ts");

function makePanelHistoryState(threadId, initialTurns = []) {
  return {
    threadId,
    thread: { id: threadId },
    turns: new Map(initialTurns.map(turn => [turn.id, turn])),
    transcriptEvents: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    claudeOrder: null,
    claudeOrderVersion: 0,
    historyInitialized: true,
    messageVersion: 1,
    sideHistoryVersion: null,
  };
}

test("[A1] applyHistoryPageToState：最新页无交集时保留进行中尾轮在末尾而非倒排到更早历史前", () => {
  const liveTurn = {
    id: "turn-live",
    status: "inProgress",
    items: [{ id: "m-live", type: "agentMessage", status: "inProgress", text: "生成中..." }],
  };
  const olderInitial = {
    id: "turn-old",
    status: "completed",
    items: [{ id: "m-old", type: "agentMessage", status: "completed", text: "旧轮" }],
  };
  const state = makePanelHistoryState("codex-thread-1", [olderInitial, liveTurn]);
  const initialIds = new Set(state.turns.keys());

  // 服务端最新页返回两个全新已完成轮（与本地无交集，最新在前降序）
  applyHistoryPageToState(
    {
      data: [
        { id: "turn-p2", status: "completed", items: [{ id: "m-p2", type: "agentMessage", status: "completed", text: "页2" }] },
        { id: "turn-p1", status: "completed", items: [{ id: "m-p1", type: "agentMessage", status: "completed", text: "页1" }] },
      ],
      nextCursor: "cursor-2",
    },
    {
      threadId: "codex-thread-1",
      latestPage: true,
      readVersion: 1,
      initialIds,
      state,
    },
  );

  // 预期顺序：olderInitial（更早历史）→ turn-p1 → turn-p2 → turn-live（进行中尾轮保留在最后！）
  assert.deepEqual([...state.turns.keys()], ["turn-old", "turn-p1", "turn-p2", "turn-live"]);

  // 当仅剩进行中尾轮且无 earlier 时，nextCursor 必须同步刷新
  const tailOnlyState = makePanelHistoryState("codex-thread-1", [liveTurn]);
  const tailOnlyWindow = createWindowedTranscriptController();
  applyHistoryPageToState(
    {
      data: [{ id: "turn-p3", status: "completed", items: [{ id: "m-p3", type: "agentMessage", status: "completed", text: "页3" }] }],
      nextCursor: "cursor-tail",
    },
    {
      threadId: "codex-thread-1",
      latestPage: true,
      readVersion: 1,
      initialIds: new Set(["turn-live"]),
      state: tailOnlyState,
      windowController: tailOnlyWindow,
    },
  );
  assert.deepEqual([...tailOnlyState.turns.keys()], ["turn-p3", "turn-live"]);
  assert.equal(tailOnlyWindow.olderCursor, "cursor-tail");
});

test("[A1] applyHistoryPageToState：Claude 退役旧原生轮，保留新版本与非原生预览轮，并校准游标", () => {
  const claudeId = "claude-11111111-1111-1111-1111-111111111111";
  const staleNative = {
    id: "claude-stale",
    _nativeUserId: "u-stale",
    status: "completed",
    items: [{ id: "i-stale", type: "agentMessage", text: "旧" }],
  };
  const newerNative = {
    id: "claude-newer",
    _nativeUserId: "u-newer",
    status: "completed",
    items: [{ id: "i-newer", type: "agentMessage", text: "新" }],
  };
  const pendingPreview = { id: "local-preview", status: "inProgress", items: [{ id: "i-pre", type: "userMessage", text: "待发" }] };
  const state = makePanelHistoryState(claudeId, [staleNative, newerNative, pendingPreview]);
  const winCtrl = createWindowedTranscriptController();
  state.turnVersions.set("claude-newer", 5); // 晚于 readVersion=2 的实时新轮不得退役
  state.transcriptEvents.set("claude-stale:ev1", { turnId: "claude-stale", item: { id: "ev1", type: "contextCompaction" } });

  const { order } = applyHistoryPageToState(
    {
      data: [{ id: "claude-real-2", _nativeUserId: "u-2", status: "completed", items: [{ id: "i-2", type: "agentMessage", text: "正式" }] }],
      turnIds: ["claude-real-1", "claude-real-2"],
    },
    {
      threadId: claudeId,
      latestPage: true,
      readVersion: 2,
      initialIds: new Set(state.turns.keys()),
      state,
      windowController: winCtrl,
    },
  );

  assert.equal(state.turns.has("claude-stale"), false, "不在 turnIds 且未更新的旧原生轮必须退役");
  assert.equal(state.transcriptEvents.has("claude-stale:ev1"), false, "退役轮次关联的正文事件须同步移除");
  assert.equal(state.turns.has("claude-newer"), true, "晚于 readVersion 的原生轮不得被旧读退役");
  assert.equal(state.turns.has("local-preview"), true, "非原生待发送预览轮不得被退役");
  assert.equal(state.turns.has("claude-real-2"), true);
  assert.deepEqual(order, ["claude-real-1", "claude-real-2"]);
  assert.equal(winCtrl.olderCursor, "1", "claudeHistoryCursor 必须指向未加载的 claude-real-1");
  assert.equal(claudeHistoryCursor(order, state), "1");
});

test("[A1] applyHistoryPageToState：AGY nativeCheckpointTimeline 仅退役全部条目已恢复的本地压缩轮", () => {
  const fullyRestoredCompact = {
    id: "agy-local-compact-turn-1",
    status: "completed",
    items: [
      { id: "item-a", type: "agentMessage", text: "A" },
      { id: "item-b", type: "agentMessage", text: "B" },
    ],
  };
  const partialCompact = {
    id: "agy-local-compact-turn-2",
    status: "completed",
    items: [
      { id: "item-a", type: "agentMessage", text: "A" },
      { id: "item-missing", type: "agentMessage", text: "未随本页返回" },
    ],
  };
  const state = makePanelHistoryState("antigravity-local-1", [fullyRestoredCompact, partialCompact]);

  applyHistoryPageToState(
    {
      backend: "antigravity",
      nativeCheckpointTimeline: true,
      data: [
        {
          id: "agy-real-1",
          status: "completed",
          items: [
            { id: "item-a", type: "agentMessage", text: "A" },
            { id: "item-b", type: "agentMessage", text: "B" },
          ],
        },
      ],
      turnIds: ["agy-real-1"],
    },
    {
      threadId: "antigravity-local-1",
      latestPage: true,
      readVersion: 1,
      initialIds: new Set(state.turns.keys()),
      state,
    },
  );

  assert.equal(state.turns.has("agy-local-compact-turn-1"), false, "全部条目已随原生页返回的本地压缩轮必须退役");
  assert.equal(state.turns.has("agy-local-compact-turn-2"), true, "含未恢复条目的本地压缩轮在翻页前必须保留");
  assert.equal(state.turns.has("agy-real-1"), true);
});

test("[A1] 参数化 pruneCachedHistory 与 orderClaudeHistoryTurns：支持 protectedIds 编辑保护且共用单源实现", () => {
  const state = makePanelHistoryState("codex-edit-1", [
    { id: "t1", status: "completed", items: [] },
    { id: "t2", status: "completed", items: [] },
    { id: "t3", status: "completed", items: [] },
  ]);
  // 仅 t1 在最新快照中，t2/t3 受 protectedIds 保护时不得被裁剪
  pruneCachedHistory([{ id: "t1", status: "completed", items: [] }], 1, new Set(["t2", "t3"]), { state });
  assert.deepEqual([...state.turns.keys()], ["t1", "t2", "t3"]);

  // 不在 protectedIds 中且非 live 的旧尾部轮次会被裁剪
  pruneCachedHistory([{ id: "t1", status: "completed", items: [] }], 1, null, { state });
  assert.deepEqual([...state.turns.keys()], ["t1"]);

  // ARCH-R11：连续尾窗口收敛与游标对齐统一由 WindowedTranscript LIVE_TAIL 负责
  state.turns.set("t-hole", { id: "t-hole", status: "completed", items: [] });
  state.turns.set("t-last", { id: "t-last", status: "completed", items: [] });
  const winCtrl = createWindowedTranscriptController();
  const order = orderClaudeHistoryTurns(["t-hole", "t-missing", "t-last"], 2, { state });
  const reconciled = winCtrl.reconcileLiveTail(order, state.turns, { enforceContiguousTail: true });
  assert.equal(state.turns.has("t-hole"), false, "空洞前的孤立历史轮次必须由 LIVE_TAIL 连续尾窗口收敛移除");
  assert.equal(state.turns.has("t-last"), true);
  assert.equal(reconciled.olderCursor, "2");
  assert.equal(winCtrl.olderCursor, "2");
  assert.equal(winCtrl.hasOlder, true);
});

const stateMod = await import("../apps/elves-workspace/src/protocol/core/state.ts");
const connStateMod = await import("../apps/elves-workspace/src/protocol/session/connection-state.ts");
const deletionStateMod = await import("../apps/elves-workspace/src/protocol/sidebar/deletion-state.ts");
const liveStoreMod = await import("../apps/elves-workspace/src/protocol/conversation/live-store.ts");
const { privateInputScope } = await import("../apps/elves-workspace/src/protocol/session/capabilities.ts");

function makeJsonReply(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("[M1] 单源侧边过期与缺失错误归属矩阵：中文404/503 119 进过期并保留历史续读、空正文标失败、持久侧边与 503/403/错ID/旧授权绝不误判", async () => {
  const id = "side-expiry-m1-id";
  const scopeA = JSON.stringify(["dev-a", 1]);
  const scopeB = JSON.stringify(["dev-a", 2]);

  // 1) isMissingThreadErrorForSession 归属与负样本矩阵
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("会话已关闭或不存在"), { code: 404, readThreadId: id, readThreadScope: scopeA }),
      id,
      "side",
      { id, ephemeral: true },
      scopeA,
    ),
    true,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error(`thread not loaded: ${id}`), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      id,
      "side",
      { id, ephemeral: true },
      scopeA,
    ),
    true,
  );
  // Antigravity -32002 -> 404 会话不存在识别（校验归属与 ID，防止串会话和裸 404 误判）
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("session not found"), { code: 404, readThreadId: "antigravity-native-1", readThreadScope: scopeA }),
      "antigravity-native-1",
      "main",
      { id: "antigravity-native-1" },
      scopeA,
    ),
    true,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error('conversation "native-1" not found'), {
        code: 404,
        readThreadId: "antigravity-native-1",
        readThreadScope: scopeA,
      }),
      "antigravity-native-1",
      "main",
      { id: "antigravity-native-1" },
      scopeA,
    ),
    true,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("session not found: other-native"), {
        code: 404,
        readThreadId: "antigravity-native-1",
        readThreadScope: scopeA,
      }),
      "antigravity-native-1",
      "main",
      { id: "antigravity-native-1" },
      scopeA,
    ),
    false,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("session not found"), { code: 503, readThreadId: "antigravity-native-1", readThreadScope: scopeA }),
      "antigravity-native-1",
      "main",
      { id: "antigravity-native-1" },
      scopeA,
    ),
    false,
  );
  // 边界回归：带点号的他人 ID 不得落入空 mentioned 误判；畸形 antigravity-agent-* 不得错切；rebind 后的 thread.nativeId 必须命中
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error('conversation "other.id" not found'), {
        code: 404,
        readThreadId: "antigravity-native-1",
        readThreadScope: scopeA,
      }),
      "antigravity-native-1",
      "main",
      { id: "antigravity-native-1" },
      scopeA,
    ),
    false,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("session not found: ntigravity-agent-nounderscore"), {
        code: 404,
        readThreadId: "antigravity-agent-nounderscore",
        readThreadScope: scopeA,
      }),
      "antigravity-agent-nounderscore",
      "side",
      { id: "antigravity-agent-nounderscore", ephemeral: true },
      scopeA,
    ),
    false,
  );
  assert.equal(
    isMissingThreadErrorForSession(
      Object.assign(new Error("session not found: rebound-native-2."), {
        code: 404,
        readThreadId: "antigravity-old-1",
        readThreadScope: scopeA,
      }),
      "antigravity-old-1",
      "main",
      { id: "antigravity-old-1", nativeId: "rebound-native-2" },
      scopeA,
    ),
    true,
  );
  for (const [label, err, mode, thread, expectedScope] of [
    [
      "503 中文",
      Object.assign(new Error("会话已关闭或不存在"), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    [
      "503 他人ID",
      Object.assign(new Error("thread not loaded: other-side"), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    [
      "403 权限",
      Object.assign(new Error(`thread not loaded: ${id}`), { code: 403, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    [
      "404 他人ID正文",
      Object.assign(new Error("thread not loaded: other-side"), { code: 404, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    [
      "404 错 readThreadId",
      Object.assign(new Error("会话已关闭或不存在"), { code: 404, readThreadId: "other-side", readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    ["裸 HTTP 404", Object.assign(new Error("HTTP 404"), { code: 404, readThreadId: id, readThreadScope: scopeA }), "side", { id, ephemeral: true }, scopeA],
    [
      "空正文 404 不得误判缺失",
      Object.assign(new Error(""), { code: 404, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeA,
    ],
    ["无归属 404", Object.assign(new Error("会话已关闭或不存在"), { code: 404 }), "side", { id, ephemeral: true }, scopeA],
    ["缺少归属 scope 的裸 404", Object.assign(new Error("HTTP 404"), { code: 404, readThreadId: id }), "side", { id, ephemeral: true }, scopeA],
    [
      "旧授权 scope",
      Object.assign(new Error("会话已关闭或不存在"), { code: 404, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: true },
      scopeB,
    ],
    [
      "持久侧边 503 notLoaded",
      Object.assign(new Error(`thread not loaded: ${id}`), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      "side",
      { id, ephemeral: false },
      scopeA,
    ],
    [
      "主会话 503 notLoaded",
      Object.assign(new Error(`thread not loaded: ${id}`), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      "main",
      { id, ephemeral: true },
      scopeA,
    ],
    [
      "主会话无父归属 404 不推断过期侧边",
      Object.assign(new Error("HTTP 404"), { code: 404, readThreadId: id, readThreadScope: scopeA }),
      "main",
      { id },
      scopeA,
    ],
    [
      "子智能体 503 notLoaded 不误判临时侧边",
      Object.assign(new Error(`thread not loaded: ${id}`), { code: 503, readThreadId: id, readThreadScope: scopeA }),
      "subagent",
      { id, ephemeral: true },
      scopeA,
    ],
  ]) {
    assert.equal(isMissingThreadErrorForSession(err, id, mode, thread, expectedScope), false, `不应判为缺失/过期: ${label}`);
  }
});

test("[M1 审查回归] 4A/4B/4C P0-P1 防线：只读空容器防污染、liveStore 触达保留与水位同步、未 hydrate 防白屏、单源版本同步与侧边轮询隔离", async () => {
  const paneReg = await import("../apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const apiMod = await import("../apps/elves-workspace/src/protocol/api.ts");
  const goalState = await import("../apps/elves-workspace/src/protocol/goal/state.ts");
  const approvalState = await import("../apps/elves-workspace/src/protocol/approval-state.ts");
  const queueState = await import("../apps/elves-workspace/src/protocol/queue/state.ts");
  const optionsState = await import("../apps/elves-workspace/src/protocol/composer/options-state.ts");
  const modelCatalog = await import("../apps/elves-workspace/src/protocol/composer/model-catalog.ts");
  const liveIngest = await import("../apps/elves-workspace/src/protocol/conversation/live-ingest.ts");
  const sessionModel = await import("../apps/elves-workspace/src/protocol/conversation/session-model.ts");
  const { registerMainConversationPane, unregisterMainConversationPane, readMainSessionState } = paneReg;

  // 1) [4A-P1-1] 无主面板时 EMPTY_READONLY_MAP / EMPTY_READONLY_SET 拒绝任何写入污染
  const prevMain = paneReg.getMainConversationPane();
  if (prevMain) unregisterMainConversationPane(prevMain);
  const emptyView = readMainSessionState();
  emptyView.turns.set("poison", { id: "poison" });
  emptyView.transcriptEvents.set("ev", { turnId: "poison" });
  emptyView.partialItems.add("poison:item");
  assert.equal(emptyView.turns.size, 0, "空兜底 turns 必须冻结防写污染");
  assert.equal(emptyView.transcriptEvents.size, 0, "空兜底 transcriptEvents 必须冻结防写污染");
  assert.equal(emptyView.partialItems.size, 0, "空兜底 partialItems 必须冻结防写污染");

  // 2) [4B-P0-2] putLiveThreadStore 更新既有 entry 必须保留单调 touchRevision 与未消费 touched*，并浅拷贝 thread 防别名
  const scope = JSON.stringify(["dev-r4", 1]);
  const tid = "r4-touch-preserve";
  liveStoreMod.clearLiveThreadStores(scope);
  const origThread = { id: tid, status: { type: "idle" } };
  const putR4Store = () =>
    liveStoreMod.putLiveThreadStore(scope, tid, {
      thread: origThread,
      turns: new Map([["t1", { id: "t1", status: "completed", items: [] }]]),
      hydrated: true,
      syncState: "live",
    });
  const s1 = putR4Store();
  assert.notStrictEqual(s1.thread, origThread, "[4B-P1-7] liveStore.thread 必须浅拷贝隔离引用别名");
  s1.touchedTurns.add("t-deleted");
  s1.touchedFields.add("$session:claudeOrder");
  const revBefore = s1.touchRevision;
  assert.ok(revBefore >= 2);
  const s2 = putR4Store();
  assert.equal(s2.touchedTurns.has("t-deleted"), true, "[4B-P0-2] 兄弟面板同步写 liveStore 不得抹掉已删除轮次的触达标记");
  assert.equal(s2.touchedFields.has("$session:claudeOrder"), true, "[4B-P0-2] 不得抹掉 $session:claudeOrder 触达标记");
  assert.equal(s2.touchRevision, revBefore, "touchRevision 必须保持单调不归零");

  // 4) [M4 单源面板动作与唯一排队过期判断] 无模块状态副本，所有写入经面板动作同步 liveStore，跨 epoch 与退役 epoch 语义完整保留
  {
    const qScope = JSON.stringify(["dev-r4", 1]);
    liveStoreMod.clearLiveThreadStores(qScope);
    const fakeMain = {
      id: "r4-version-sync",
      primaryMain: true,
      disposed: false,
      get threadId() {
        return this.state.threadId;
      },
      state: {
        threadId: "t-ver",
        thread: { id: "t-ver", fastMode: false, queuedMessages: [], requests: [] },
        turns: new Map(),
        goalVersion: 10,
        notifiedGoal: null,
        questionVersion: 20,
        notifiedQuestions: null,
        queueVersion: 30,
        notifiedQueue: null,
        notifiedQueueEdits: null,
        notifiedQueueRevision: null,
        queueSnapshotVersion: null,
        retiredQueueEpochs: new Set(),
        fastModeVersion: 40,
        notifiedFastMode: false,
        tokenUsageVersion: 50,
        notifiedTokenUsage: { total: 99 },
      },
      applyFastMode(enabled, { threadId = null, bumpVersion = true } = {}) {
        const targetId = threadId || this.state.threadId;
        if (bumpVersion && targetId === this.state.threadId) {
          this.state.fastModeVersion += 1;
          if (typeof enabled === "boolean") this.state.notifiedFastMode = enabled;
        }
        if (typeof enabled === "boolean" && this.state.thread?.id === targetId) {
          this.state.thread = { ...this.state.thread, fastMode: enabled };
          return true;
        }
        return false;
      },
    };
    registerMainConversationPane(fakeMain);
    const prevSess = stateMod.session;
    stateMod.setSession({ device: { id: "dev-r4", createdAtMs: 1 } });
    try {
      // 确认旧模块镜像 setter 与模块级状态副本已彻底删除
      assert.equal(typeof goalState.setGoalVersion, "undefined", "goal/state.js 不得再导出 setGoalVersion");
      assert.equal(typeof goalState.setNotifiedGoal, "undefined", "goal/state.js 不得再导出 setNotifiedGoal");
      assert.equal(typeof approvalState.setQuestionVersion, "undefined", "approval-state.js 不得再导出 setQuestionVersion");
      assert.equal(typeof approvalState.setNotifiedQuestions, "undefined", "approval-state.js 不得再导出 setNotifiedQuestions");
      assert.equal(typeof queueState.setQueueVersion, "undefined", "queue/state.js 不得再导出 setQueueVersion");
      assert.equal(typeof queueState.setNotifiedQueue, "undefined", "queue/state.js 不得再导出 setNotifiedQueue");
      assert.equal(typeof queueState.setNotifiedQueueEdits, "undefined", "queue/state.js 不得再导出 setNotifiedQueueEdits");
      assert.equal(typeof queueState.queueSnapshotVersion, "undefined", "queue/state.js 不得再导出模块级 queueSnapshotVersion");
      assert.equal(typeof queueState.retiredQueueEpochs, "undefined", "queue/state.js 不得再导出模块级 retiredQueueEpochs");
      assert.equal(typeof optionsState.setFastModeVersion, "undefined", "options-state.js 不得再导出 setFastModeVersion");

      // SSE bumpVersion: false 不双重递增 fastModeVersion；本地保存（默认 bumpVersion: true）递增一次且与 reconcile 同一坐标系
      modelCatalog.rememberRemoteFastPreference("t-ver", true, { bumpVersion: false });
      assert.equal(fakeMain.state.fastModeVersion, 40, "[4B-P1-3] SSE bumpVersion:false 不得递增 fastModeVersion");
      assert.equal(fakeMain.state.thread.fastMode, true, "面板动作必须更新 thread.fastMode");
      modelCatalog.rememberRemoteFastPreference("t-ver", true);
      assert.equal(fakeMain.state.fastModeVersion, 41, "本地保存必须精确递增一次 fastModeVersion");
      assert.equal(modelCatalog.reconcileRemoteFastPreference({ id: "t-ver", fastMode: false }, 41).fastMode, false, "[4C-P1-4] 同版本号快照直接采信服务端");
      assert.equal(
        modelCatalog.reconcileRemoteFastPreference({ id: "t-ver", fastMode: false }, 40).fastMode,
        true,
        "[4C-P1-4] 过期版本号快照保留最新已确认 Fast",
      );
      assert.equal(readMainSessionState().tokenUsageVersion, 50);

      // 唯一纯函数 evaluateQueueSnapshot 全语义验证（同 epoch 旧/重复、非权威跨 epoch、权威跨 epoch 退役、已作废 epoch、无版本拒收）
      const retired = new Set();
      const first = sessionModel.evaluateQueueSnapshot({
        currentVersion: null,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-1", queueRevision: 5 },
        authoritative: false,
      });
      assert.deepEqual(first, { decision: "apply", nextVersion: { queueEpoch: "ep-1", queueRevision: 5 }, retireEpoch: null });

      const sameOld = sessionModel.evaluateQueueSnapshot({
        currentVersion: first.nextVersion,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-1", queueRevision: 5 },
        authoritative: false,
      });
      assert.equal(sameOld.decision, "ignore", "同 epoch 重复或更旧 revision 必须静默忽略");

      const unversionedAfterVersioned = sessionModel.evaluateQueueSnapshot({
        currentVersion: first.nextVersion,
        retiredEpochs: retired,
        snapshot: { queuedMessages: [] },
        authoritative: false,
      });
      assert.equal(unversionedAfterVersioned.decision, "needsReload", "已有版本后收到无版本快照必须拒收并要求权威重读");

      const crossNonAuth = sessionModel.evaluateQueueSnapshot({
        currentVersion: first.nextVersion,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-2", queueRevision: 1 },
        authoritative: false,
      });
      assert.equal(crossNonAuth.decision, "needsReload", "非权威跨 epoch 快照必须拒收并要求权威重读");

      const crossAuthStale = sessionModel.evaluateQueueSnapshot({
        currentVersion: first.nextVersion,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-2", queueRevision: 1 },
        authoritative: true,
        readVersion: 1,
        currentQueueVersion: 2,
      });
      assert.equal(crossAuthStale.decision, "needsReload", "权威重读期间队列版本已变化时跨 epoch 必须要求再次重读");

      const crossAuth = sessionModel.evaluateQueueSnapshot({
        currentVersion: first.nextVersion,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-2", queueRevision: 1 },
        authoritative: true,
        readVersion: 2,
        currentQueueVersion: 2,
      });
      assert.deepEqual(crossAuth, { decision: "apply", nextVersion: { queueEpoch: "ep-2", queueRevision: 1 }, retireEpoch: "ep-1" });
      retired.add(crossAuth.retireEpoch);

      const retiredLate = sessionModel.evaluateQueueSnapshot({
        currentVersion: crossAuth.nextVersion,
        retiredEpochs: retired,
        snapshot: { queueEpoch: "ep-1", queueRevision: 99 },
        authoritative: false,
      });
      assert.equal(retiredLate.decision, "ignore", "已作废 epoch 的迟到快照必须静默忽略");

      // live-ingest 乱序 queueRevision、非权威跨 epoch 与已作废 epoch 拦截（走同一纯函数 evaluateQueueSnapshot）
      liveStoreMod.putLiveThreadStore(
        qScope,
        "t-ver",
        {
          thread: { id: "t-ver", queueEpoch: "ep-1", queueRevision: 5, queuedMessages: [{ id: "new" }], requests: [] },
          turns: new Map(),
          hydrated: true,
        },
        { resetTouches: true },
      );
      const ignoredQueue = liveIngest.ingestBackgroundThreadEvent(
        qScope,
        { method: "thread/queue/changed" },
        {
          threadId: "t-ver",
          queueEpoch: "ep-1",
          queueRevision: 3,
          queuedMessages: [{ id: "stale" }],
        },
        { allowSelected: true },
      );
      assert.equal(ignoredQueue, false, "[4B-P1-2] 乱序旧 queueRevision 不得覆写 liveStore");
      assert.equal(liveStoreMod.getLiveThreadStore(qScope, "t-ver").thread.queuedMessages[0].id, "new");

      const crossEpochIngest = liveIngest.ingestBackgroundThreadEvent(
        qScope,
        { method: "thread/queue/changed" },
        {
          threadId: "t-ver",
          queueEpoch: "ep-other",
          queueRevision: 9,
          queuedMessages: [{ id: "wrong-epoch" }],
        },
        { allowSelected: true },
      );
      assert.equal(crossEpochIngest, false, "[M4] live-ingest 遇到非权威跨 epoch 快照必须拒收并标 stale，不得覆盖排队区");
      assert.equal(liveStoreMod.getLiveThreadStore(qScope, "t-ver").thread.queuedMessages[0].id, "new");
      assert.equal(liveStoreMod.getLiveThreadStore(qScope, "t-ver").syncState, "stale");

      approvalState.blockingRequestState("t-ver").retiredEpochs.add("retired-ep");
      const ignoredReq = liveIngest.ingestBackgroundThreadEvent(
        qScope,
        { method: "remote/requestsChanged" },
        {
          threadId: "t-ver",
          requestsEpoch: "retired-ep",
          requestsRevision: 9,
          requests: [{ id: "ghost-req" }],
        },
        { allowSelected: true },
      );
      assert.equal(ignoredReq, false, "[4B-P1-8] 已退役 requestsEpoch 不得写入 liveStore");
      assert.equal(liveStoreMod.getLiveThreadStore(qScope, "t-ver").thread.requests.length, 0);

      // 真实 api.js 自动附加 readThreadId / readThreadScope 错误归属字段
      const origFetch = globalThis.fetch;
      globalThis.fetch = async () => makeJsonReply({ ok: false, message: "会话已关闭或不存在" }, 404);
      try {
        const apiErr = await apiMod.api("/api/read/thread", { threadId: "t-ver" }).catch(e => e);
        assert.equal(apiErr.code, 404);
        assert.equal(apiErr.readThreadId, "t-ver", "[4C-P2-2] api.js 必须附加 readThreadId");
        assert.equal(apiErr.readThreadScope, JSON.stringify(["dev-r4", 1]), "[4C-P2-2] api.js 必须附加 readThreadScope");
      } finally {
        globalThis.fetch = origFetch;
        approvalState.blockingRequestStates.clear();
      }
    } finally {
      stateMod.setSession(prevSess);
      unregisterMainConversationPane(fakeMain);
      if (prevMain) registerMainConversationPane(prevMain);
    }
  }
});

test("[M4 审查回归] liveStore 单调保护、claude/history/updated 队列过滤、reconcileThreadReadSnapshot 保护、定时补读与无父关系隔离", async t => {
  const sessionModel = await import("../apps/elves-workspace/src/protocol/conversation/session-model.ts");
  const liveStoreMod = await import("../apps/elves-workspace/src/protocol/conversation/live-store.ts");
  const liveIngest = await import("../apps/elves-workspace/src/protocol/conversation/live-ingest.ts");
  const capMod = await import("../apps/elves-workspace/src/protocol/session/capabilities.ts");
  const stateMod = await import("../apps/elves-workspace/src/protocol/core/state.ts");

  const scope = JSON.stringify(["dev-m4-rev", 1]);
  liveStoreMod.clearLiveThreadStores(scope);
  const prevSess = stateMod.session;
  stateMod.setSession({ device: { id: "dev-m4-rev", createdAtMs: 1 }, capabilities: { serviceSideThreads: true } });

  try {
    // 1) [4A P1-4] putLiveThreadStore 不得用空壳/滞后面板抹掉已有 queueSnapshotVersion 与 retiredQueueEpochs 并集
    liveStoreMod.putLiveThreadStore(scope, "t-mono", {
      thread: {
        id: "t-mono",
        queueEpoch: "ep-2",
        queueRevision: 3,
        queuedMessages: [{ id: "q-v3" }],
        permissionMode: "full-access",
        permissionRevision: 5,
        scheduledMessageRevision: 4,
        scheduledMessageSummary: { count: 2 },
        sessionMetrics: { totalTokens: 777 },
      },
      turns: new Map(),
      queueSnapshotVersion: { queueEpoch: "ep-2", queueRevision: 3 },
      retiredQueueEpochs: new Set(["ep-1"]),
      hydrated: true,
    });
    // 模拟另一个同线程刚打开的空壳面板（queueSnapshotVersion=null、retiredQueueEpochs=空、低 revision）回写
    liveStoreMod.putLiveThreadStore(scope, "t-mono", {
      thread: {
        id: "t-mono",
        title: "更新标题",
        permissionMode: "auto",
        permissionRevision: 1,
        scheduledMessageRevision: 1,
        scheduledMessageSummary: null,
      },
      turns: new Map(),
      queueSnapshotVersion: null,
      retiredQueueEpochs: new Set(),
      hydrated: true,
    });
    const monoStore = liveStoreMod.getLiveThreadStore(scope, "t-mono");
    assert.deepEqual(monoStore.queueSnapshotVersion, { queueEpoch: "ep-2", queueRevision: 3 }, "[4A-P1-4] 空壳回写不得清空 liveStore.queueSnapshotVersion");
    assert.equal(monoStore.retiredQueueEpochs.has("ep-1"), true, "[4A-P1-4] 空壳回写不得清空 liveStore.retiredQueueEpochs");
    assert.deepEqual(
      monoStore.thread.queuedMessages.map(m => m.id),
      ["q-v3"],
      "[4A-P1-4] 空壳回写不得抹掉已有队列",
    );
    assert.equal(monoStore.thread.permissionMode, "full-access", "[4B-P0-3] 旧 permissionRevision 不得覆盖 liveStore");
    assert.equal(monoStore.thread.scheduledMessageRevision, 4, "[4B-P0-3] 旧 scheduledMessageRevision 不得覆盖 liveStore");
    assert.deepEqual(monoStore.thread.sessionMetrics, { totalTokens: 777 }, "[4B-P0-3] 缺省 sessionMetrics 不得被清空");

    // 2) [4A P1-2] claude/history/updated 携带旧 revision / 已作废 epoch / 非权威跨 epoch 队列时不得倒退 liveStore 队列
    const cid = "claude-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    liveStoreMod.putLiveThreadStore(scope, cid, {
      thread: { id: cid, queueEpoch: "ep-c2", queueRevision: 6, queuedMessages: [{ id: "q-c6" }] },
      turns: new Map(),
      queueSnapshotVersion: { queueEpoch: "ep-c2", queueRevision: 6 },
      retiredQueueEpochs: new Set(["ep-c1"]),
      hydrated: true,
    });
    liveIngest.ingestBackgroundThreadEvent(
      scope,
      { method: "claude/history/updated" },
      {
        threadId: cid,
        thread: { id: cid, title: "新名称", queueEpoch: "ep-c2", queueRevision: 5, queuedMessages: [{ id: "q-c5-stale" }] },
        turns: [],
      },
      { allowSelected: true },
    );
    assert.equal(liveStoreMod.getLiveThreadStore(scope, cid).thread.title, "新名称", "非队列字段仍正常更新");
    assert.deepEqual(
      liveStoreMod.getLiveThreadStore(scope, cid).thread.queuedMessages.map(m => m.id),
      ["q-c6"],
      "[4A-P1-2] claude/history/updated 低 revision 不得倒退队列",
    );
    liveIngest.ingestBackgroundThreadEvent(
      scope,
      { method: "claude/history/updated" },
      {
        threadId: cid,
        thread: { id: cid, queueEpoch: "ep-c1", queueRevision: 99, queuedMessages: [{ id: "q-retired" }] },
        turns: [],
      },
      { allowSelected: true },
    );
    assert.deepEqual(
      liveStoreMod.getLiveThreadStore(scope, cid).thread.queuedMessages.map(m => m.id),
      ["q-c6"],
      "[4A-P1-2] claude/history/updated 已作废 epoch 不得复活",
    );
    liveIngest.ingestBackgroundThreadEvent(
      scope,
      { method: "claude/history/updated" },
      {
        threadId: cid,
        thread: { id: cid, queueEpoch: "ep-c3", queueRevision: 1, queuedMessages: [{ id: "q-cross" }] },
        turns: [],
      },
      { allowSelected: true },
    );
    assert.deepEqual(
      liveStoreMod.getLiveThreadStore(scope, cid).thread.queuedMessages.map(m => m.id),
      ["q-c6"],
      "[4A-P1-2] claude/history/updated 非权威跨 epoch 不得直接覆盖队列",
    );
    assert.equal(liveStoreMod.getLiveThreadStore(scope, cid).syncState, "stale", "[4A-P1-2] claude/history/updated 跨 epoch 应标 stale");

    // 3) [4B P0-3] reconcileThreadReadSnapshot 保护 permissionRevision / scheduledMessageRevision / sessionMetrics / readMarkChanged
    const reconciled = sessionModel.reconcileThreadReadSnapshot(
      {
        id: "t-rec",
        permissionMode: "auto",
        permissionRevision: 1,
        scheduledMessageSummary: null,
        scheduledMessageRevision: 2,
        hasUnreadTurn: true,
      },
      {
        id: "t-rec",
        permissionMode: "full-access",
        permissionRevision: 4,
        scheduledMessageSummary: { count: 1 },
        scheduledMessageRevision: 5,
        sessionMetrics: { totalTokens: 888 },
        hasUnreadTurn: false,
      },
      { readMarkChanged: true },
    );
    assert.equal(reconciled.permissionMode, "full-access");
    assert.equal(reconciled.permissionRevision, 4);
    assert.equal(reconciled.scheduledMessageRevision, 5);
    assert.deepEqual(reconciled.scheduledMessageSummary, { count: 1 });
    assert.deepEqual(reconciled.sessionMetrics, { totalTokens: 888 });
    assert.equal(reconciled.hasUnreadTurn, false);

    // 4) [4C P1-5 漏迁补回 1] 无父关系（parentThreadId=null 且 openedFromThreadId=null）或旧授权 scope 不得被归一化为关联视图，主会话暂时 not loaded 不误判过期
    assert.equal(
      capMod.normalizeRelatedView({ scope, threadId: "t-bare", kind: "side", parentThreadId: null }, "t-bare"),
      null,
      "[4C-P1-5] 无父关系的关联视图必须被拒",
    );
    assert.equal(
      capMod.normalizeRelatedView({ scope: JSON.stringify(["old-dev", 1]), threadId: "t-old", kind: "side", parentThreadId: "t-parent" }, "t-old"),
      null,
      "[4C-P1-5] 旧授权 scope 的关联视图必须被拒",
    );
    assert.equal(
      sessionModel.isMissingThreadErrorForSession(
        { code: 503, message: "thread not loaded: t-main", readThreadId: "t-main", readThreadScope: scope },
        "t-main",
        "main",
        { id: "t-main" },
        scope,
      ),
      false,
      "[4C-P1-5] 主会话暂时 thread not loaded 不得误判缺失",
    );
  } finally {
    stateMod.setSession(prevSess);
    liveStoreMod.clearLiveThreadStores(scope);
  }
});

test("[AGY-003 审查回归] busy/stopping、pending 与 editingQueuedMessage 解除阻塞时自动调度主面板重绘，切会话未初始化/空正文时不误触发", async () => {
  const { registerMainConversationPane, unregisterMainConversationPane } = await import("../apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const { beginReceiptActivity, clearReceiptActivity } = await import("../apps/elves-workspace/src/protocol/conversation/receipt-context.ts");
  const { clearReceiptRegistry, installReceipt, removeReceipt } = await import("../apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const { setEditingQueuedMessage } = await import("../apps/elves-workspace/src/protocol/queue/state.ts");

  const prevSession = stateMod.session;
  const threadId = "antigravity-unlock-repaint-1";
  stateMod.setSession({
    device: { id: "dev-unlock-repaint", createdAtMs: 1 },
    readOnly: false,
    serviceConnected: true,
    capabilities: { antigravitySessions: true },
  });

  let scheduled = 0;
  const state = {
    threadId,
    creating: false,
    historyInitialized: true,
    turns: new Map([["t1", { id: "t1", items: [] }]]),
  };
  const pane = {
    id: "main-unlock-repaint",
    mode: "main",
    get threadId() {
      return state.threadId;
    },
    state,
    disposed: false,
    scheduleMessages() {
      scheduled += 1;
    },
  };
  registerMainConversationPane(pane);

  try {
    // 1) busy / stopping 解除时必须触发重绘
    const finishBusy = beginReceiptActivity({ threadId }, "write");
    assert.equal(stateMod.getBusy(), true);
    assert.equal(scheduled, 0);
    finishBusy();
    assert.equal(stateMod.getBusy(), false);
    assert.equal(scheduled, 1, "busy 从 true 降为 false 时必须调度主面板重绘");

    const finishStop = beginReceiptActivity({ threadId }, "stop");
    assert.equal(stateMod.getStopping(), true);
    finishStop();
    assert.equal(stateMod.getStopping(), false);
    assert.equal(scheduled, 2, "stopping 从 true 降为 false 时必须调度主面板重绘");

    // 2) pending 回执清除时必须触发重绘
    const receipt = { id: "req-unlock-1", action: "send", payload: { threadId }, deviceId: "dev-unlock-repaint" };
    installReceipt(receipt);
    assert.equal(scheduled, 2);
    removeReceipt(receipt);
    assert.equal(scheduled, 3, "pending 从非空清为 null 时必须调度主面板重绘");

    // 3) editingQueuedMessage 退出时必须触发重绘；切会话 resetMessages 后 turns 为空不误触发
    setEditingQueuedMessage({ threadId, editId: "ed-1" });
    assert.equal(scheduled, 3);
    setEditingQueuedMessage(null);
    assert.equal(scheduled, 4, "退出排队编辑时必须调度主面板重绘");

    setEditingQueuedMessage({ threadId, editId: "ed-2" });
    state.turns.clear();
    setEditingQueuedMessage(null);
    assert.equal(scheduled, 4, "resetMessages 清空 turns 后清理 editingQueuedMessage 不得误触发重绘");

    // 4) 未初始化（如 selectThread rebind 中间态）时不误触发重绘
    state.historyInitialized = false;
    const finishUninit = beginReceiptActivity({ threadId }, "write");
    finishUninit();
    const receipt2 = { id: "req-unlock-2", action: "send", payload: { threadId }, deviceId: "dev-unlock-repaint" };
    installReceipt(receipt2);
    removeReceipt(receipt2);
    assert.equal(scheduled, 4, "未初始化主面板解除 busy/pending 时不得误触发重绘");
  } finally {
    setEditingQueuedMessage(null);
    clearReceiptActivity();
    clearReceiptRegistry();
    unregisterMainConversationPane(pane);
    stateMod.setSession(prevSession);
  }
});

test("[AGY 分支到新聊天] thread/settings/updated 携带 nativeCapabilities.fork 时，session-model 与 live-ingest 同步更新 capabilities.forkThread", async () => {
  const { ingestBackgroundThreadEvent } = await import("../apps/elves-workspace/src/protocol/conversation/live-ingest.ts");
  const baseThread = {
    id: "antigravity-fork-meta-1",
    nativeId: "native-fork-1",
    backend: "antigravity",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null },
  };

  // 1) session-model mergeThreadMetaEvent
  const updated = mergeThreadMetaEvent(baseThread, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: true },
  });
  assert.equal(updated.nativeCapabilities.fork, true);
  assert.equal(updated.capabilities.forkThread, true);
  assert.equal(updated.capabilities.forkHistory, false);

  const withoutNativeId = mergeThreadMetaEvent({ ...baseThread, nativeId: "" }, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: true },
  });
  assert.equal(withoutNativeId.capabilities.forkThread, false, "尚无 nativeId 时不得误开 forkThread");

  // 2) live-ingest ingestBackgroundThreadEvent
  const scope = JSON.stringify(["dev-fork-meta", 1]);
  try {
    liveStoreMod.putLiveThreadStore(scope, baseThread.id, {
      thread: { ...baseThread },
      turns: new Map(),
      hydrated: true,
    });
    const store = liveStoreMod.getLiveThreadStore(scope, baseThread.id);
    ingestBackgroundThreadEvent(
      scope,
      { method: "thread/settings/updated" },
      {
        threadId: baseThread.id,
        nativeCapabilities: { fork: true },
      },
      { selectedId: baseThread.id, allowSelected: true },
    );
    assert.equal(store.thread.nativeCapabilities.fork, true);
    assert.equal(store.thread.capabilities.forkThread, true);

    ingestBackgroundThreadEvent(
      scope,
      { method: "thread/settings/updated" },
      {
        threadId: baseThread.id,
        nativeCapabilities: { fork: false },
      },
      { selectedId: baseThread.id, allowSelected: true },
    );
    assert.equal(store.thread.nativeCapabilities.fork, false);
    assert.equal(store.thread.capabilities.forkThread, false);
  } finally {
    liveStoreMod.clearLiveThreadStores(scope);
  }
});

test("[AGY 分支 R1/R2 审查回归] syncAntigravityForkCapability 经 patchThread 同步 liveStore 防 SSE 覆写，且 skills/models 缓存短路后均补同步", async () => {
  const { registerMainConversationPane, unregisterMainConversationPane } = await import("../apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const { syncAntigravityForkCapability, threadForkAllowed } = await import("../apps/elves-workspace/src/protocol/session/capabilities.ts");
  const { ingestBackgroundThreadEvent } = await import("../apps/elves-workspace/src/protocol/conversation/live-ingest.ts");
  const { ensureAntigravityCommandCatalog } = await import("../apps/elves-workspace/src/protocol/composer/skills.ts");
  const { appearance } = await import("../assets/harness/features/appearance/theme.js");
  const { sessionInstances, setSessionInstances } = await import("../apps/elves-workspace/src/protocol/session/instances.ts");
  const optionsState = await import("../apps/elves-workspace/src/protocol/composer/options-state.ts");
  const { skillCatalogs, skillScopeKey, setSkillScope, setAppliedSkillCatalog, stopCatalogRefresh } = await import(
    "../apps/elves-workspace/src/protocol/composer/skill-catalog.ts"
  );
  const { registerActions } = await import("../apps/elves-workspace/src/protocol/core/actions.ts");

  const prevSession = stateMod.session;
  const prevConnected = stateMod.getConnected();
  const prevSessionInstancesPref = appearance.sessionInstances;
  const prevInstancesList = sessionInstances;
  const prevModels = optionsState.models;
  const prevModelsLoadedAt = optionsState.modelsLoadedAt;
  const prevModelsNeedsRevalidate = optionsState.modelsNeedsRevalidate;
  const prevModelsRetryAt = optionsState.modelsRetryAt;
  const prevModelsScope = optionsState.modelsScope;
  const prevModelDefaults = optionsState.modelDefaults;
  const prevFetch = globalThis.fetch;
  const threadId = "antigravity-r1-sync-1";
  appearance.sessionInstances = { ...(prevSessionInstancesPref || {}), "antigravity:local": true };
  setSessionInstances([{ id: "antigravity:local", backend: "antigravity", installed: true }]);
  stateMod.setSession({
    device: { id: "dev-agy-fork-r1", createdAtMs: 1 },
    readOnly: false,
    serviceConnected: true,
    capabilities: { antigravitySessions: true },
  });
  stateMod.setConnected(true);
  const scope = privateInputScope(stateMod.session);

  let composerUpdates = 0;
  let messageSchedules = 0;
  registerActions({
    updateComposer() {
      composerUpdates += 1;
    },
    scheduleMessages() {
      messageSchedules += 1;
    },
    loadModels: async () => [],
  });

  const initialThread = {
    id: threadId,
    nativeId: "native-r1-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "main",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null },
  };
  const state = {
    threadId,
    creating: false,
    historyInitialized: true,
    thread: { ...initialThread },
    turns: new Map(),
  };
  liveStoreMod.putLiveThreadStore(scope, threadId, {
    thread: { ...initialThread },
    turns: new Map(),
    hydrated: true,
  });
  const pane = {
    id: "main-agy-fork-r1",
    mode: "main",
    get threadId() {
      return state.threadId;
    },
    state,
    disposed: false,
    patchThread(patch) {
      state.thread = { ...state.thread, ...patch };
      const liveStore = liveStoreMod.getLiveThreadStore(scope, threadId);
      if (liveStore?.thread) liveStore.thread = { ...liveStore.thread, ...patch };
      return true;
    },
    scheduleMessages() {
      messageSchedules += 1;
    },
  };
  registerMainConversationPane(pane);

  try {
    // 1) syncAntigravityForkCapability 经 patchThread 同时更新 state.thread 与 liveStore.thread
    assert.equal(threadForkAllowed(threadId), false);
    assert.equal(syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(state.thread.capabilities.forkThread, true);
    assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId).thread.capabilities.forkThread, true);

    // 后续 SSE（如 thread/tokenUsage/updated）从 liveStore 回拉不得冲掉 forkThread=true
    ingestBackgroundThreadEvent(
      scope,
      { method: "thread/tokenUsage/updated" },
      {
        threadId,
        tokenUsage: { total: { totalTokens: 1234 } },
      },
      { selectedId: threadId, allowSelected: true },
    );
    assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId).thread.capabilities.forkThread, true);
    assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId).thread.nativeCapabilities.fork, true);

    // 2) 模拟切会话 rebind 期间 syncBackendSkills 先占用了 (scope, record) 去重键，
    //    随后详情提交并调用 ensureAntigravityCommandCatalog 仍必须补做 syncAntigravityForkCapability 并触发重绘。
    const resetAgyForkThread = () => {
      state.thread = {
        ...initialThread,
        capabilities: { forkThread: false, forkHistory: false },
        nativeCapabilities: { goal: false, compact: true, fork: null },
      };
      liveStoreMod.getLiveThreadStore(scope, threadId).thread = { ...state.thread };
    };
    resetAgyForkThread();
    const catalogScope = `antigravity:antigravity:local:thread:${threadId}`;
    const catalogKey = skillScopeKey(catalogScope);
    const record = {
      backend: "antigravity",
      instanceId: "antigravity:local",
      data: [],
      globalPaths: [],
      loadedAt: Date.now(),
      nativeCapabilities: { goal: false, compact: true, fork: true },
    };
    skillCatalogs.set(catalogKey, record);
    setSkillScope(catalogScope);
    setAppliedSkillCatalog(record);
    const beforeUpdates = composerUpdates;
    const beforeSchedules = messageSchedules;
    ensureAntigravityCommandCatalog();
    assert.equal(state.thread.capabilities.forkThread, true, "命中同 scope/record 去重键时仍须补同步 AGY fork 能力");
    assert.equal(liveStoreMod.getLiveThreadStore(scope, threadId).thread.capabilities.forkThread, true);
    assert.ok(composerUpdates > beforeUpdates, "补同步后必须刷新 composer");
    assert.ok(messageSchedules > beforeSchedules, "补同步后必须调度正文重绘");

    // 3) nativeId 缺失（undefined）时，session-model 与 live-ingest 均不得误开 forkThread
    const undefThread = mergeThreadMetaEvent({ id: threadId, backend: "antigravity", capabilities: { forkThread: false } }, "thread/settings/updated", {
      threadId,
      nativeCapabilities: { fork: true },
    });
    assert.equal(undefThread.capabilities.forkThread, false);
  } finally {
    stopCatalogRefresh();
    globalThis.fetch = prevFetch;
    optionsState.removeModelCatalogEntry("antigravity:local");
    optionsState.setModelsScope(prevModelsScope);
    optionsState.setModels(prevModels);
    optionsState.setModelsLoadedAt(prevModelsLoadedAt);
    optionsState.setModelsNeedsRevalidate(prevModelsNeedsRevalidate);
    optionsState.setModelsRetryAt(prevModelsRetryAt);
    optionsState.setModelDefaults(prevModelDefaults);
    appearance.sessionInstances = prevSessionInstancesPref;
    setSessionInstances(prevInstancesList);
    skillCatalogs.delete(skillScopeKey(`antigravity:antigravity:local:thread:${threadId}`));
    setSkillScope("");
    setAppliedSkillCatalog(null);
    liveStoreMod.clearLiveThreadStores(scope);
    unregisterMainConversationPane(pane);
    stateMod.setSession(prevSession);
    stateMod.setConnected(prevConnected);
  }
});

test("[AGY 侧边 R1 审查回归] 404 缺失识别、闲置退订收敛、持久侧边动态同步 /goal 与临时侧边 goal 隔离", async () => {
  const { registerMainConversationPane, unregisterMainConversationPane, registerConversationPane, unregisterConversationPane } = await import(
    "../apps/elves-workspace/src/protocol/core/pane-registry.ts"
  );
  const stateMod = await import("../apps/elves-workspace/src/protocol/core/state.ts");
  const liveStoreMod = await import("../apps/elves-workspace/src/protocol/conversation/live-store.ts");
  const { ingestBackgroundThreadEvent } = await import("../apps/elves-workspace/src/protocol/conversation/live-ingest.ts");
  const { syncAntigravityGoalCapability } = await import("../apps/elves-workspace/src/protocol/session/capabilities.ts");
  const { antigravityCommandSupported } = await import("../apps/elves-workspace/src/protocol/session/action-capabilities.ts");
  const { skillCatalogs, skillScopeKey, skillCwdKey } = await import("../apps/elves-workspace/src/protocol/composer/skill-catalog.ts");

  const prevSession = stateMod.session;
  const prevConnected = stateMod.getConnected();
  const scope = "http://127.0.0.1:45223::dev-agy-side-r1";
  const parentId = "antigravity-11111111-1111-4000-8000-000000000001";
  const tempSideId = "antigravity-22222222-2222-4000-8000-000000000002";
  const persistSideId = "antigravity-33333333-3333-4000-8000-000000000003";

  // 1) FE-P1-1 + FE-R2-3：中文 404 缺失文案（会话不存在或已删除 / 会话已永久删除）必须同时识别临时侧边与持久侧边缺失收敛
  // （持久侧边命中后经 handleMissingOrExpired 走 THREAD_MISSING 展示重新检查，绝不误判为临时过期 SIDE_EXPIRED）。
  for (const msg of ["Antigravity 会话不存在或已删除", "Antigravity 会话已永久删除"]) {
    assert.equal(
      isMissingThreadErrorForSession({ code: 404, message: msg, readThreadId: tempSideId }, tempSideId, "side", {
        id: tempSideId,
        ephemeral: true,
      }),
      true,
      `临时侧边应识别 404: ${msg}`,
    );
    assert.equal(
      isMissingThreadErrorForSession({ code: 404, message: msg, readThreadId: persistSideId }, persistSideId, "side", {
        id: persistSideId,
        ephemeral: false,
      }),
      true,
      `持久侧边中文永久删除/不存在 404 应识别缺失避免无限轮询: ${msg}`,
    );
  }
  assert.equal(
    isMissingThreadErrorForSession({ code: 404, message: "session not found", readThreadId: persistSideId }, persistSideId, "side", {
      id: persistSideId,
      ephemeral: false,
    }),
    false,
    "持久侧边普通英文 404 不应直接判缺失",
  );

  // 2) FE-P1-2：THREAD_LOADED 收到闲置退订临时侧边时自动派发 stopPolling + releasePresence + syncTabState。
  const loadedIdle = reduceSessionLifecycle(createSessionLifecycleState({ ephemeral: true }), {
    type: "THREAD_LOADED",
    thread: { id: tempSideId, ephemeral: true, sideIdleReleased: true, sideThreadExpired: false },
  });
  assert.equal(loadedIdle.state.availability, "idle_released");
  assert.ok(loadedIdle.effects.includes("stopPolling"));
  assert.ok(loadedIdle.effects.includes("releasePresence"));
  assert.ok(loadedIdle.effects.includes("syncTabState"));

  // 3) FE-P1-4：thread/settings/updated 与 live-ingest 绝不得将临时侧边 goal / goalComposer 覆写为 true。
  const tempThread = {
    id: tempSideId,
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "side",
    serviceSide: true,
    ephemeral: true,
    cwd: "E:/repo/demo",
    nativeCapabilities: { goal: false, compact: true },
    capabilities: { goalComposer: false, sideThreads: false },
  };
  const mergedTemp = mergeThreadMetaEvent(tempThread, "thread/settings/updated", {
    threadId: tempSideId,
    nativeCapabilities: { goal: true, compact: true },
  });
  assert.equal(mergedTemp.nativeCapabilities.goal, false);
  assert.equal(mergedTemp.capabilities.goalComposer, false);
  liveStoreMod.putLiveThreadStore(scope, tempSideId, {
    thread: { ...tempThread },
    turns: new Map(),
    hydrated: true,
  });
  ingestBackgroundThreadEvent(
    scope,
    { method: "thread/settings/updated" },
    {
      threadId: tempSideId,
      nativeCapabilities: { goal: true, compact: true },
    },
    { selectedId: tempSideId, allowSelected: true },
  );
  const tempStore = liveStoreMod.getLiveThreadStore(scope, tempSideId);
  assert.equal(tempStore.thread.nativeCapabilities.goal, false);
  assert.equal(tempStore.thread.capabilities.goalComposer, false);

  // 工作区 skillCatalogs 即使缓存了 goal: true，antigravityCommandSupported 对临时侧边仍必须返回 false。
  const workScope = `antigravity:antigravity:local:cwd:${skillCwdKey("E:/repo/demo")}`;
  const workKey = skillScopeKey(workScope);
  skillCatalogs.set(workKey, {
    backend: "antigravity",
    instanceId: "antigravity:local",
    cwd: "E:/repo/demo",
    loadedAt: Date.now(),
    data: [],
    globalPaths: [],
    nativeCapabilities: { goal: true, compact: true },
  });
  assert.equal(
    antigravityCommandSupported("goal", { creating: false, threadId: tempSideId, thread: tempThread, scope: workScope }),
    false,
    "临时侧边即使命中工作区 goal=true 缓存也必须禁用 /goal",
  );

  // 4) FE-P1-3：syncAntigravityGoalCapability 同步更新同工作区的主面板与持久侧边面板，绝不触碰临时侧边面板。
  stateMod.setSession({ device: { id: "dev-agy-side-r1" } });
  stateMod.setConnected(true);
  const makePane = (id, mode, thread) => {
    let composerCalls = 0;
    liveStoreMod.putLiveThreadStore(scope, thread.id, {
      thread: { ...thread },
      turns: new Map(),
      hydrated: true,
    });
    const st = { thread: { ...thread }, creating: false, selectedId: thread.id };
    return {
      id,
      mode,
      threadId: thread.id,
      disposed: false,
      state: st,
      composer: {
        updateComposer: () => {
          composerCalls += 1;
        },
      },
      get composerCalls() {
        return composerCalls;
      },
      patchThread(patch) {
        st.thread = { ...st.thread, ...patch };
        const live = liveStoreMod.getLiveThreadStore(scope, thread.id);
        if (live) live.thread = { ...st.thread };
      },
    };
  };
  const mainPane = makePane("main-r1", "main", {
    id: parentId,
    backend: "antigravity",
    instanceId: "antigravity:local",
    cwd: "E:/repo/demo",
    ephemeral: false,
    nativeCapabilities: { goal: null },
    capabilities: { goalComposer: false },
  });
  const persistSidePane = makePane("side-persist-r1", "side", {
    id: persistSideId,
    backend: "antigravity",
    instanceId: "antigravity:local",
    cwd: "E:/repo/demo",
    viewKind: "side",
    serviceSide: true,
    ephemeral: false,
    nativeCapabilities: { goal: null },
    capabilities: { goalComposer: false },
  });
  const tempSidePane = makePane("side-temp-r1", "side", { ...tempThread });
  registerMainConversationPane(mainPane);
  registerConversationPane(persistSidePane);
  registerConversationPane(tempSidePane);
  try {
    const changed = syncAntigravityGoalCapability("antigravity:local", true, {
      cwdKey: skillCwdKey("E:/repo/demo"),
      matchCwdKey: skillCwdKey,
    });
    assert.equal(changed, true);
    assert.equal(mainPane.state.thread.capabilities.goalComposer, true);
    assert.equal(persistSidePane.state.thread.capabilities.goalComposer, true, "持久侧边必须同步开启 goalComposer");
    assert.equal(persistSidePane.composerCalls, 1, "持久侧边同步后必须刷新 composer");
    assert.equal(tempSidePane.state.thread.capabilities.goalComposer, false, "临时侧边不得被同步开启 goalComposer");

    // 5) FE-R2-1 + FE-R2-8：无项目空 cwd 探测绝不得污染有项目面板；syncFromComposer=true 时不触发二次 updateComposer。
    const projectlessResult = syncAntigravityGoalCapability("antigravity:local", false, {
      cwdKey: skillCwdKey("") || "",
      matchCwdKey: skillCwdKey,
    });
    assert.equal(projectlessResult, false, "空 cwd 探测绝不得覆盖有项目会话与持久侧边的 goalComposer");
    assert.equal(mainPane.state.thread.capabilities.goalComposer, true);
    assert.equal(persistSidePane.state.thread.capabilities.goalComposer, true);
    const beforeCalls = persistSidePane.composerCalls;
    persistSidePane.state.thread.capabilities.goalComposer = false;
    persistSidePane.state.thread.nativeCapabilities.goal = null;
    assert.equal(
      syncAntigravityGoalCapability("antigravity:local", true, {
        cwdKey: skillCwdKey("E:/repo/demo"),
        matchCwdKey: skillCwdKey,
        syncFromComposer: true,
      }),
      true,
    );
    assert.equal(persistSidePane.state.thread.capabilities.goalComposer, true);
    assert.equal(persistSidePane.composerCalls, beforeCalls, "syncFromComposer=true 时不得重入触发二次 updateComposer");
  } finally {
    unregisterMainConversationPane(mainPane);
    unregisterConversationPane(persistSidePane);
    unregisterConversationPane(tempSidePane);
    skillCatalogs.delete(workKey);
    liveStoreMod.clearLiveThreadStores(scope);
    stateMod.setSession(prevSession);
    stateMod.setConnected(prevConnected);
  }
});

/* ---------- LPK-conv-goal-ctrl-p0-01 行为恢复测试（LP-0088 / LP-0141 / LP-0675） ---------- */

// LP-0088：旧用例搬自 temp/logic-parity/ref/scripts/conversation-pane-parity-lifecycle.test.mjs:484
test("[LP-0088] 临时侧边 404/410 过期保留正文并可续读历史，持久侧边 503 notLoaded 不误判过期（PC 侧边面板与手机整页）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const relatedMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related.ts");
  const relatedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related-state.ts");
  const capabilitiesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/capabilities.ts");
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const actionsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
  const paneRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");

  const prevSession = stateMod.session;
  const prevRelatedView = relatedStateMod.relatedSessionView;
  const prevMainPane = paneRegMod.getMainConversationPane();
  const prevHooks = relatedMod.getRelatedSessionHooks();
  const scope = "dev-lp0088";
  stateMod.setSession({ device: { id: scope }, serviceConnected: true });
  const expectedScope = capabilitiesMod.privateInputScope(stateMod.session);
  let renderMessagesCount = 0;
  let renderSidebarCount = 0;
  actionsMod.registerActions({
    renderMessages: () => {
      renderMessagesCount += 1;
    },
    renderSidebar: () => {
      renderSidebarCount += 1;
    },
  });

  try {
    // --- 8A. PC 侧边面板：临时侧边 404 过期保留正文与草稿并可续读新历史 ---
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const sidebarStore = createSidebarStore();
    const sideId = "codex-ephem-side-lp0088";
    const releasedPresence = [];
    liveStore.getState().ingestThreadMeta(sideId, {
      id: sideId,
      title: "临时侧边",
      viewKind: "side",
      parentThreadId: "main-parent",
      ephemeral: true,
      hasUnreadTurn: true,
    });
    liveStore.getState().ingestTurnsPatch(sideId, {
      mode: "replace",
      turns: [{ id: "turn-base", status: "completed", items: [{ id: "msg-base", type: "agentMessage", text: "保留基底消息" }] }],
      updatedAt: 1,
    });

    let readThreadHandler = async () => {
      throw Object.assign(new Error("会话已关闭或不存在"), { code: 404, status: 404 });
    };
    let readHistoryHandler = async () => ({
      threadId: sideId,
      data: [
        { id: "turn-base", status: "completed", items: [{ id: "msg-base", type: "agentMessage", text: "保留基底消息" }] },
        { id: "ephem-late-turn", status: "completed", items: [{ id: "ephem-late-msg", type: "agentMessage", text: "过期后补读到的最终回复" }] },
      ],
      nextCursor: null,
      totalTurns: 2,
    });

    const sideCtrl = createConversationController({
      paneId: "side-pane-lp0088",
      paneKind: "side",
      initialThreadId: sideId,
      transport: {
        getAuthScope: () => scope,
        requestJson: async (reqPath, body) => {
          if (reqPath === "/api/read/thread") return readThreadHandler(body);
          if (reqPath === "/api/read/history") return readHistoryHandler(body);
          return {};
        },
      },
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore: useSessionStore,
      sidebarStore,
      lifecycleHooks: {
        onReleasePresence: id => releasedPresence.push(id),
      },
    });

    const expireRes = await sideCtrl.reloadThread(sideId);
    assert.equal(expireRes.ok, false);
    assert.equal(expireRes.expired, true, "[PC][M1] 临时侧边 404 应进入过期态而非抛 missing 覆盖正文");
    const afterExpireSlice = liveStore.getState().byThreadId[sideId];
    assert.equal(afterExpireSlice.thread.sideThreadExpired, true, "[PC][M1] 临时侧边 404 必须置 sideThreadExpired=true");
    assert.equal(afterExpireSlice.thread.readOnly, true, "[PC][M1] 临时侧边 404 必须置 readOnly=true");
    assert.equal(afterExpireSlice.thread.hasUnreadTurn, false);
    assert.ok(
      afterExpireSlice.turns.some(t => t.items.some(i => i.text === "保留基底消息")),
      "[PC][M1] 临时侧边 404 过期不得清除已保留正文",
    );
    assert.deepEqual(releasedPresence, [sideId], "[PC][M1] 临时侧边 404 过期须释放在线租约");

    // 过期后仍可经 loadHistory 续读服务保留的新历史
    assert.equal(typeof sideCtrl.loadHistory, "function", "ConversationController 须提供 loadHistory 续读入口");
    const continued = await sideCtrl.loadHistory(sideId);
    assert.equal(continued.ok, true, "[PC][M1] 临时侧边过期后仍须允许续读已落盘历史");
    const afterContinueSlice = liveStore.getState().byThreadId[sideId];
    assert.equal(afterContinueSlice.thread.sideThreadExpired, true, "[PC][M1] 续读历史后必须保持只读过期态");
    assert.ok(
      afterContinueSlice.turns.some(t => t.items.some(i => i.text === "过期后补读到的最终回复")),
      "[PC][M1] 续读历史必须合并新回复正文",
    );

    // PC 侧边面板不在主面板 relatedSessionView 中时，related.isMissingThreadError 也须正确识别临时/持久侧边
    const relatedHooksPc = relatedMod.createWorkspaceRelatedSessionHostHooks({
      getThread: id => liveStore.getState().byThreadId[id]?.thread ?? null,
    });
    relatedMod.registerRelatedSessionHooks(relatedHooksPc);
    assert.equal(
      relatedMod.isMissingThreadError({ code: 404, message: "会话已关闭或不存在", readThreadId: sideId, readThreadScope: expectedScope }, sideId),
      true,
      "[PC][M1] PC 临时侧边中文 404 须命中 isMissingThreadError",
    );

    // --- 8B. PC 侧边面板：持久侧边 503 thread not loaded 绝不误判过期 ---
    const persistId = "codex-persist-side-lp0088";
    liveStore.getState().ingestThreadMeta(persistId, {
      id: persistId,
      title: "持久侧边",
      viewKind: "side",
      parentThreadId: "main-parent",
      ephemeral: false,
    });
    liveStore.getState().ingestTurnsPatch(persistId, {
      mode: "replace",
      turns: [{ id: "turn-p1", status: "completed", items: [{ id: "msg-p1", type: "agentMessage", text: "保留基底消息" }] }],
      updatedAt: 2,
    });
    readHistoryHandler = async () => {
      throw Object.assign(new Error(`thread not loaded: ${persistId}`), { code: 503, status: 503 });
    };
    const persistSideCtrl = createConversationController({
      paneId: "side-pane-persist-lp0088",
      paneKind: "side",
      initialThreadId: persistId,
      transport: {
        getAuthScope: () => scope,
        requestJson: async (reqPath, body) => {
          if (reqPath === "/api/read/thread") return readThreadHandler(body);
          if (reqPath === "/api/read/history") return readHistoryHandler(body);
          return {};
        },
      },
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore: useSessionStore,
      sidebarStore,
    });
    const persistRes = await persistSideCtrl.loadHistory(persistId);
    assert.equal(persistRes.ok, false);
    assert.equal(persistRes.notLoaded, true, "[PC][M1] 持久侧边 503 notLoaded 须识别为可恢复 notLoaded 态");
    const persistSlice = liveStore.getState().byThreadId[persistId];
    assert.notEqual(persistSlice.thread.sideThreadExpired, true, "[PC][M1] 持久侧边 503 notLoaded 绝不得误判过期");
    assert.equal(persistSlice.status?.type, "notLoaded", "[PC][M1] 持久侧边 503 须写入 notLoaded 状态");
    assert.ok(
      persistSlice.turns.some(t => t.items.some(i => i.text === "保留基底消息")),
      "[PC][M1] 持久侧边 503 notLoaded 必须保留正文",
    );
    assert.equal(
      relatedMod.isMissingThreadError(
        { code: 503, message: `thread not loaded: ${persistId}`, readThreadId: persistId, readThreadScope: expectedScope },
        persistId,
      ),
      false,
      "[PC][M1] 持久侧边 503 notLoaded 不得命中 isMissingThreadError",
    );

    // --- 8C. 手机整页：临时侧边 404 过期同步写入 liveStore、隐藏表单并显示过期横幅且保留正文 ---
    const mobSideId = "codex-mob-side-lp0088";
    liveStore.getState().ingestThreadMeta(mobSideId, {
      id: mobSideId,
      title: "手机临时侧边",
      viewKind: "side",
      parentThreadId: "main-parent",
      ephemeral: true,
    });
    liveStore.getState().ingestTurnsPatch(mobSideId, {
      mode: "replace",
      turns: [{ id: "turn-m1", status: "completed", items: [{ id: "msg-m1", type: "agentMessage", text: "保留基底消息" }] }],
      updatedAt: 3,
    });
    const fakeForm = { hidden: false };
    const fakeBannerLabel = { textContent: "" };
    const fakeBannerDesc = { textContent: "" };
    const fakeExpiredBanner = {
      hidden: true,
      querySelector: sel => (sel === "strong" ? fakeBannerLabel : sel === "span" ? fakeBannerDesc : null),
    };
    const fakeMainPane = {
      id: "main-lp0088",
      mode: "main",
      primaryMain: true,
      visible: true,
      disposed: false,
      get threadId() {
        return mobSideId;
      },
      refs: { form: fakeForm, expiredBanner: fakeExpiredBanner, ownershipBanner: { hidden: true }, pendingArea: { hidden: false } },
      state: {
        selectedId: mobSideId,
        threadId: mobSideId,
        thread: { id: mobSideId, viewKind: "side", parentThreadId: "main-parent", ephemeral: true },
        turns: new Map([["turn-m1", { id: "turn-m1" }]]),
        creating: false,
      },
      setThread(next) {
        this.state.thread = next;
      },
      setHistoryState() {},
    };
    paneRegMod.registerMainConversationPane(fakeMainPane);
    relatedStateMod.setRelatedSessionView({
      scope: expectedScope,
      threadId: mobSideId,
      parentThreadId: "main-parent",
      openedFromThreadId: "main-parent",
      kind: "side",
      name: "手机临时侧边",
      ephemeral: true,
    });
    const mobHooks = relatedMod.createWorkspaceRelatedSessionHostHooks({
      getSelectedThreadId: () => mobSideId,
      getThread: id => liveStore.getState().byThreadId[id]?.thread ?? null,
      onRetireExpiredSideThread: (id, meta) => {
        liveStore.getState().ingestThreadMeta(id, { ...meta, updatedAt: Date.now() });
      },
    });
    relatedMod.registerRelatedSessionHooks(mobHooks);

    const mainCtrl = createConversationController({
      paneId: "main-pane-lp0088",
      paneKind: "main",
      initialThreadId: mobSideId,
      transport: {
        getAuthScope: () => scope,
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") {
            throw Object.assign(new Error("会话已关闭或不存在"), { code: 404, status: 404 });
          }
          return { threadId: mobSideId, data: [], nextCursor: null };
        },
      },
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore: useSessionStore,
      sidebarStore,
    });
    await assert.rejects(() => mainCtrl.reloadThread(mobSideId), /会话已关闭或不存在/);
    const mobSlice = liveStore.getState().byThreadId[mobSideId];
    assert.equal(mobSlice.thread.sideThreadExpired, true, "[Mobile][M1] 手机整页临时侧边 404 须同步写入 liveStore.sideThreadExpired=true");
    assert.equal(fakeForm.hidden, true, "[Mobile][M1] 手机整页临时侧边 404 过期后表单必须隐藏");
    assert.equal(fakeExpiredBanner.hidden, false, "[Mobile][M1] 手机整页临时侧边 404 过期后必须显示过期横幅");
    assert.equal(fakeBannerLabel.textContent, "侧边会话已过期");
    assert.ok(renderMessagesCount >= 1 && renderSidebarCount >= 1, "[Mobile][M1] 过期收敛须刷新正文与侧栏");
    assert.ok(
      mobSlice.turns.some(t => t.items.some(i => i.text === "保留基底消息")),
      "[Mobile][M1] 手机整页临时侧边 404 过期不得清除已保留正文",
    );

    sideCtrl.dispose();
    persistSideCtrl.dispose();
    mainCtrl.dispose();
  } finally {
    relatedMod.registerRelatedSessionHooks(prevHooks);
    relatedStateMod.setRelatedSessionView(prevRelatedView);
    if (prevMainPane) paneRegMod.registerMainConversationPane(prevMainPane);
    stateMod.setSession(prevSession);
  }
});

// LP-0141：旧用例搬自 temp/logic-parity/ref/scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5294,5299,5194,4664,5944
test("[LP-0141] 同 scope 多标签空稿/未编辑旧稿卸载不删不覆他页新稿、离开创建父会话仅清本页本记录历史键、租约全同步与返回父会话缓存隔离", async () => {
  const { createDraftPersistenceAdapter } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const relatedMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related.ts");
  const relatedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related-state.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  const makeDraft = text => ({
    text,
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });

  // 1) C2-0742：同 scope 旧空稿页面 B 卸载/切换不删除另一页 A 已持久化的新稿
  {
    const disk = new Map();
    const writes = [];
    const makeBacking = page => ({
      get: key => (disk.has(key) ? disk.get(key) : null),
      set: (key, val) => {
        writes.push({ page, kind: "set", key });
        disk.set(key, val);
      },
      remove: key => {
        writes.push({ page, kind: "remove", key });
        disk.delete(key);
      },
    });
    const pageA = createDraftPersistenceAdapter(makeBacking("A"), "elves:drafts:test");
    const pageB = createDraftPersistenceAdapter(makeBacking("B"), "elves:drafts:test");
    await pageA.saveDraft("scope-1", "main", makeDraft("QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留"));
    // 页面 B 从未编辑且保持空稿，直接卸载/切换调用 saveDraft(empty)
    await pageB.saveDraft("scope-1", "main", makeDraft(""));
    const stored = JSON.parse(disk.get("elves:drafts:test:draft:scope-1:main") || "null");
    assert.equal(stored?.text, "QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留", "旧空稿页面卸载/切换绝不得删除另一页刚持久化的新稿");
    assert.equal(
      writes.some(w => w.page === "B"),
      false,
      "未编辑空稿页面 B 必须零写入零删除",
    );
  }

  // 2) C2-0743：同 scope 旧非空稿页面 B 未编辑时卸载/切换不覆盖另一页 A 的新稿，且主动清空自己仍删除；跨 owner scope 拒绝覆写
  {
    const disk = new Map();
    const writes = [];
    const makeBacking = page => ({
      get: key => (disk.has(key) ? disk.get(key) : null),
      set: (key, val) => {
        writes.push({ page, kind: "set", key });
        disk.set(key, val);
      },
      remove: key => {
        writes.push({ page, kind: "remove", key });
        disk.delete(key);
      },
    });
    const seed = createDraftPersistenceAdapter(makeBacking("seed"), "elves:drafts:test2");
    await seed.saveDraft("scope-1", "main", makeDraft("两页最初共同恢复的原稿"));
    writes.length = 0;

    const pageA = createDraftPersistenceAdapter(makeBacking("A"), "elves:drafts:test2");
    const pageB = createDraftPersistenceAdapter(makeBacking("B"), "elves:drafts:test2");
    const loadedA = await pageA.loadDraft("scope-1", "main");
    const loadedB = await pageB.loadDraft("scope-1", "main");
    assert.equal(loadedA?.text, "两页最初共同恢复的原稿");
    assert.equal(loadedB?.text, "两页最初共同恢复的原稿");

    await pageA.saveDraft("scope-1", "main", makeDraft("A后来编辑的新稿"));
    // 页面 B 未编辑，卸载/切换保存原稿 -> 零写入，不覆写 A 的新稿
    await pageB.saveDraft("scope-1", "main", makeDraft("两页最初共同恢复的原稿"));
    assert.equal(JSON.parse(disk.get("elves:drafts:test2:draft:scope-1:main")).text, "A后来编辑的新稿");
    assert.equal(
      writes.some(w => w.page === "B"),
      false,
      "未编辑旧非空稿页面 B 卸载/切换不得覆写另一页新稿",
    );

    // 另一页 elves-input-owner 已切到其他授权时，旧授权 scope 写草稿必须拦截
    const tabStorage = createMemoryStorage({ "elves-input-owner": "scope-other" });
    const guarded = createDraftPersistenceAdapter(makeBacking("G"), "elves:drafts:test2", { sessionStorage: tabStorage });
    await guarded.saveDraft("scope-1", "main", makeDraft("旧授权迟到写回"));
    assert.equal(JSON.parse(disk.get("elves:drafts:test2:draft:scope-1:main")).text, "A后来编辑的新稿", "elves-input-owner 不匹配时不得覆写草稿");
    assert.equal(
      writes.some(w => w.page === "G"),
      false,
    );
  }

  // 3) C2-0736：离开创建父会话仅清理本页本记录的 history.state[sideCreationHistoryKey]
  assert.equal(typeof relatedMod.clearOwnedSideCreationHistory, "function", "related.ts 须导出 clearOwnedSideCreationHistory");
  const creationKey = relatedStateMod.sideCreationHistoryKey;
  const owner = relatedStateMod.relatedNavigationOwner;
  for (const mismatch of [{ owner: "other-page" }, { requestId: "other-operation" }]) {
    const foreign = { owner, requestId: "op-1", ...mismatch };
    let state = { keep: { source: "unrelated" }, [creationKey]: foreign };
    let replaced = 0;
    const fakeWin = {
      location: { href: "http://127.0.0.1/#thread=main" },
      history: {
        get state() {
          return state;
        },
        replaceState(next) {
          replaced += 1;
          state = next;
        },
      },
    };
    const clearedForeign = relatedMod.clearOwnedSideCreationHistory({ record: { id: "op-1" } }, fakeWin);
    assert.equal(clearedForeign, false, "非本页或非本记录的 sideCreationHistoryKey 绝不得被清理");
    assert.equal(replaced, 0);
    assert.deepEqual(state[creationKey], foreign);
    assert.deepEqual(state.keep, { source: "unrelated" });
  }
  {
    let state = { keep: { source: "unrelated" }, [creationKey]: { owner, requestId: "op-1" } };
    let replaced = 0;
    const fakeWin = {
      location: { href: "http://127.0.0.1/#thread=main" },
      history: {
        get state() {
          return state;
        },
        replaceState(next) {
          replaced += 1;
          state = next;
        },
      },
    };
    const clearedOwn = relatedMod.clearOwnedSideCreationHistory({ record: { id: "op-1" } }, fakeWin);
    assert.equal(clearedOwn, true, "匹配本页本记录的 sideCreationHistoryKey 必须清理");
    assert.equal(replaced, 1);
    assert.equal(creationKey in state, false);
    assert.deepEqual(state.keep, { source: "unrelated" });
  }

  // 4) C2-0723 + C2-0762：AST 核验 syncMainSidePresenceFromHooks 函数体内调用 syncAllSidePresences；从侧边返回父会话时迟到侧边详情不覆盖父缓存
  const runtimeAst = parseTsxFile(path.join(import.meta.dirname, "../apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
  let syncHookInit = null;
  hasAstNode(runtimeAst.program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "syncMainSidePresenceFromHooks") {
      syncHookInit = node.init;
      return true;
    }
    return false;
  });
  assert.ok(syncHookInit, "useWorkspaceRuntime.ts 必须定义 syncMainSidePresenceFromHooks");
  const callsSyncAll = findCalls(syncHookInit, calleePath => Boolean(calleePath && calleePath.endsWith("syncAllSidePresences"))).length > 0;
  assert.equal(callsSyncAll, true, "useWorkspaceRuntime.ts 的 syncMainSidePresenceFromHooks 必须同步所有同文档侧边面板租约");

  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  liveStore.getState().ingestThreadMeta("main", {
    id: "main",
    title: "M",
    goal: { objective: "主目标", status: "paused" },
    queuedMessages: [{ id: "main-q", text: "主会话排队" }],
  });
  const pendingReads = [];
  const mainCtrl = createConversationController({
    paneId: "main-lp0141",
    paneKind: "main",
    transport: {
      getAuthScope: () => "scope-1",
      requestJson: (reqPath, body) => {
        if (reqPath === "/api/read/history") return Promise.resolve({ threadId: body?.threadId, data: [], nextCursor: null });
        let resolve;
        const promise = new Promise(r => {
          resolve = r;
        });
        pendingReads.push({ path: reqPath, body, resolve });
        return promise;
      },
    },
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    sidebarStore,
  });
  const openSide = mainCtrl.selectAndLoadThread("side");
  const returnMain = mainCtrl.selectAndLoadThread("main", { replaceHistory: true });
  await flushMicrotasks();
  assert.equal(useSessionStore.getState().selectedThreadId, "main", "返回父会话立即切换选中态，不等待网络响应");
  assert.equal(liveStore.getState().byThreadId.main.thread.goal.objective, "主目标");
  assert.equal(liveStore.getState().byThreadId.main.thread.queuedMessages[0].text, "主会话排队");
  assert.deepEqual(
    pendingReads.map(r => r.body.threadId),
    ["side", "main"],
  );
  pendingReads[1].resolve({ thread: { id: "main", title: "M", goal: null, queuedMessages: [] } });
  await returnMain;
  pendingReads[0].resolve({
    thread: { id: "side", title: "迟到侧边", goal: { objective: "不能覆盖", status: "active" }, queuedMessages: [{ id: "side-q", text: "不能覆盖" }] },
  });
  await openSide;
  assert.equal(useSessionStore.getState().selectedThreadId, "main");
  assert.equal(liveStore.getState().byThreadId.main.thread.goal, null);
  assert.equal(liveStore.getState().byThreadId.main.thread.queuedMessages.length, 0);
  mainCtrl.dispose();
});

// LP-0675：源自 temp/logic-parity/ref/assets/harness/features/session/native-projects.js:10-56
test("[LP-0675] 原生添加文件夹统一校验非法 projectId/requestId、侧栏缺失提示、授权失效静默与双入口透传 showConversationPage", async () => {
  const { createServer } = await import("vite");
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const ssrServer = await createServer({
    configFile: path.join(repoRoot, "apps/elves-workspace/vite.config.ts"),
    root: path.join(repoRoot, "apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  const prevClient = globalThis.__ELVES_CLIENT__;

  try {
    const runtimeMod = await ssrServer.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    assert.equal(typeof runtimeMod.runWorkspaceNativeProjectBridge, "function", "useWorkspaceRuntime 须导出 runWorkspaceNativeProjectBridge");

    const validProjectId = `elves-project-${"a".repeat(64)}`;
    const validProjectId2 = `elves-project-${"b".repeat(64)}`;
    // 1) 非法 projectId / requestId 抛错并提示「原生项目选择无效，请重新添加文件夹。」，且不退役 requestId
    for (const badPayload of [
      { projectId: "bad-id", requestId: "req-1" },
      { projectId: validProjectId, requestId: "" },
      { projectId: validProjectId, requestId: "r".repeat(101) },
    ]) {
      const acks = [];
      const notices = [];
      globalThis.__ELVES_CLIENT__ = {
        projectNavigation: async ack => {
          if (ack) {
            acks.push(ack);
            return null;
          }
          return badPayload;
        },
      };
      await runtimeMod.runWorkspaceNativeProjectBridge({
        auth: { getState: () => ({ authenticated: true, readOnly: false, authScope: "s1", authEpoch: 1 }) },
        sidebar: { loadSidebar: async () => ({ projects: [] }) },
        isSessionWindow: false,
        onReady: () => {},
        showNotice: (msg, isError) => notices.push({ msg, isError }),
      });
      assert.deepEqual(acks, [], "非法载荷绝不得退役 requestId");
      assert.deepEqual(notices, [{ msg: "原生项目选择无效，请重新添加文件夹。", isError: true }]);
    }

    // 2) 刷新侧栏后列表不含所选 projectId -> 提示「所选文件夹尚未出现在项目列表，请刷新后重试。」且不退役以便重试
    {
      const acks = [];
      const notices = [];
      globalThis.__ELVES_CLIENT__ = {
        projectNavigation: async ack => {
          if (ack) {
            acks.push(ack);
            return null;
          }
          return { projectId: validProjectId, requestId: "req-missing" };
        },
      };
      await runtimeMod.runWorkspaceNativeProjectBridge({
        auth: { getState: () => ({ authenticated: true, readOnly: false, authScope: "s1", authEpoch: 1 }) },
        sidebar: { loadSidebar: async () => ({ projects: [{ id: validProjectId2 }] }) },
        isSessionWindow: false,
        onReady: () => {},
        showNotice: (msg, isError) => notices.push({ msg, isError }),
      });
      assert.deepEqual(acks, [], "项目尚未出现在列表时不得退役 requestId");
      assert.deepEqual(notices, [{ msg: "所选文件夹尚未出现在项目列表，请刷新后重试。", isError: true }]);
    }

    // 3) 授权在异步读取期间变更 -> 迟到错误静默，不弹旧授权错误提示
    {
      let authState = { authenticated: true, readOnly: false, authScope: "s1", authEpoch: 1 };
      const notices = [];
      globalThis.__ELVES_CLIENT__ = {
        projectNavigation: async () => ({ projectId: validProjectId, requestId: "req-auth-changed" }),
      };
      await runtimeMod.runWorkspaceNativeProjectBridge({
        auth: { getState: () => authState },
        sidebar: {
          loadSidebar: async () => {
            authState = { authenticated: true, readOnly: false, authScope: "s2", authEpoch: 2 };
            throw new Error("旧授权拉取失败");
          },
        },
        isSessionWindow: false,
        onReady: () => {},
        showNotice: (msg, isError) => notices.push({ msg, isError }),
      });
      assert.deepEqual(notices, [], "授权变更后迟到失败不得弹错误通知");
    }

    // 4) showConversationPage 返回 false 中止且不退役；正常多条队列 while 循环全部消费并逐条退役
    {
      const acks = [];
      const opened = [];
      let pageChecks = 0;
      globalThis.__ELVES_CLIENT__ = {
        projectNavigation: async ack => {
          if (ack) {
            acks.push(ack);
            return null;
          }
          return { projectId: validProjectId, requestId: "req-blocked-page" };
        },
      };
      await runtimeMod.runWorkspaceNativeProjectBridge({
        auth: { getState: () => ({ authenticated: true, readOnly: false, authScope: "s1", authEpoch: 1 }) },
        sidebar: { loadSidebar: async () => ({ projects: [{ id: validProjectId }] }) },
        isSessionWindow: false,
        onReady: pid => opened.push(pid),
        showConversationPage: () => {
          pageChecks += 1;
          return false;
        },
        showNotice: () => {},
      });
      assert.equal(pageChecks, 1);
      assert.deepEqual(opened, []);
      assert.deepEqual(acks, [], "showConversationPage 返回 false 时不得打开也不得退役");
    }

    {
      const queue = [
        { projectId: validProjectId, requestId: "req-q1" },
        { projectId: validProjectId2, requestId: "req-q2" },
      ];
      const acks = [];
      const opened = [];
      globalThis.__ELVES_CLIENT__ = {
        projectNavigation: async ack => {
          if (ack) acks.push(ack);
          return queue.shift() ?? null;
        },
      };
      await runtimeMod.runWorkspaceNativeProjectBridge({
        auth: { getState: () => ({ authenticated: true, readOnly: false, authScope: "s1", authEpoch: 1 }) },
        sidebar: { loadSidebar: async () => ({ projects: [{ id: validProjectId }, { id: validProjectId2 }] }) },
        isSessionWindow: false,
        onReady: pid => opened.push(pid),
        showConversationPage: () => true,
        showNotice: () => {},
      });
      assert.deepEqual(opened, [validProjectId, validProjectId2]);
      assert.deepEqual(acks, ["req-q1", "req-q2"]);
    }

    // 5) AST 源码门禁：useWorkspaceRuntime.ts 中 onAuthReady 与 elves:project-added/focus 两处入口均实际调用 runWorkspaceNativeProjectBridge 且传入 showConversationPage
    const runtimeAst = parseTsxFile(path.join(import.meta.dirname, "../apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
    const bridgeCalls = findCalls(runtimeAst.program, calleePath => calleePath === "runWorkspaceNativeProjectBridge");
    assert.ok(
      bridgeCalls.length >= 2,
      `useWorkspaceRuntime.ts 的授权就绪与原生事件两处入口均须调用 runWorkspaceNativeProjectBridge（实际 ${bridgeCalls.length}）`,
    );
    for (const call of bridgeCalls) {
      assert.ok(getObjProp(call.arguments?.[0], "showConversationPage"), "每处 runWorkspaceNativeProjectBridge 调用都必须显式透传 showConversationPage");
    }
  } finally {
    if (prevClient === undefined) delete globalThis.__ELVES_CLIENT__;
    else globalThis.__ELVES_CLIENT__ = prevClient;
    await ssrServer.close();
  }
});
