// SessionModel 正交生命周期状态机、持久/临时侧边分流、多面板租约与共享历史页合并单元测试。
import test from "node:test";
import assert from "node:assert/strict";

if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "http://127.0.0.1:45223/", origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  globalThis.location = globalThis.window.location;
  globalThis.matchMedia = globalThis.window.matchMedia;
  globalThis.localStorage = globalThis.window.localStorage;
  globalThis.sessionStorage = globalThis.window.sessionStorage;
}
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    hidden: false,
    documentElement: { dataset: {} },
    head: { append() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
}

import {
  acquireSessionLease, applySideIdleReleasedToThread, canSessionAcceptEvents,
  canSessionReadHistory, createSessionLifecycleState, getSessionLeaseCount, getSessionLeaseOwners,
  isSessionEnded, isSessionExpired, isSessionHardEnded, isSessionMissing, isSessionMissingChecking,
  isSessionReadOnlyByLifecycle, mergeThreadMetaEvent, publishSessionStoreUpdate, reconcileThreadReadSnapshot,
  reduceSessionLifecycle, releaseSessionLease, resolveSessionBodyPlaceholder,
  resolveSessionComposerMode, subscribeSessionStore
} from "../assets/harness/features/conversation/session-model.js";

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
  assert.deepEqual(latest.backgroundTaskItems, [{ id: "bg-1", status: "running" }],
    "详情响应省略 backgroundTaskItems 时必须保留同会话运行态快照");

  const updated = mergeThreadMetaEvent(latest, "thread/settings/updated", {
    fastMode: false,
    nativeCapabilities: { goal: true, compact: false }
  });
  assert.equal(updated.fastMode, false);
  assert.equal(updated.capabilities.goalComposer, true);
  assert.equal(updated.capabilities.compact, false);

  const mainNotified = [], sideNotified = [];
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
} = await import("../assets/harness/features/composer/composer-rules.js");

test("参数化读契约（main / side / subagent）：三种模式共享正交状态机，subagent 恒为只读", () => {
  for (const mode of ["main", "side", "subagent"]) {
    let lc = createSessionLifecycleState({ ephemeral: false });
    assert.equal(resolveSessionBodyPlaceholder(lc, false), "skeleton", `${mode}: 首载必须展示纯骨架`);
    assert.equal(canSessionAcceptEvents(lc), true);
    assert.equal(canSessionReadHistory(lc), true);

    lc = reduceSessionLifecycle(lc, {
      type: "THREAD_LOADED",
      thread: { id: `t-${mode}`, ephemeral: false, status: { type: "idle" } },
      requestId: 1
    }).state;
    lc = reduceSessionLifecycle(lc, { type: "HISTORY_LOADED" }).state;
    assert.equal(resolveSessionBodyPlaceholder(lc, true), "none");
    assert.equal(isSessionReadOnlyByLifecycle(lc, mode), mode === "subagent",
      `${mode}: subagent 必须恒定只读，main/side 正常可写`);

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
    serviceFastMode: true
  });
  assert.equal(disabledPolicy.supported, false);
  assert.equal(disabledPolicy.canDisable, true, "已保存 Fast 在管理员禁用后仍允许关闭");

  // 目标模式边界：持久侧边允许、临时侧边禁止
  assert.equal(supportsSessionGoalComposer({ ephemeral: false, capabilities: { goalComposer: true } }), true);
  assert.equal(supportsSessionGoalComposer({ ephemeral: true, capabilities: { goalComposer: true } }), false);
  assert.deepEqual(parseGoalPrefix("/goal   修完再提交"), { end: 8 });
  assert.equal(parseGoalPrefix("普通消息"), null);

  // 外部占用进程文案
  assert.match(externalHolderLabelFor({ kind: "interactive", entrypoint: "cli", pid: 4321 }), /终端里打开的 claude.*PID 4321/);
  assert.match(externalHolderLabelFor({ kind: "bg", pid: 99 }), /后台任务.*PID 99/);

  // 04b 内联发送失败分类：本地权限策略 403 不内联，服务端 502 / 401 鉴权失败内联
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 403, message: "当前会话只读，无权发送" }).inline, false);
  assert.equal(classifyInlineSendFailure("send", "t1", { code: 502, message: "Bad Gateway" }).inline, true);
  assert.equal(classifyInlineSendFailure("setGoal", "t1", { code: 502, message: "Bad Gateway" }).inline, false);

  // Skill 上下文按后端隔离
  assert.deepEqual(resolveSessionSkillContext("t1", "codex", "codex:local"), {
    scope: "thread:t1",
    payload: { threadId: "t1" }
  });
  assert.deepEqual(resolveSessionSkillContext("t1", "claude", "claude:wsl"), {
    scope: "claude:claude:wsl:thread:t1",
    payload: { threadId: "t1", backend: "claude", instanceId: "claude:wsl" }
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
  assert.deepEqual(addItems.map(i => i.value), ["schedule", "compact", "goal", "files", "images"]);
  assert.equal(addItems.find(i => i.value === "compact").icon, "compactContext");
});

const {
  applyHistoryPageToState,
  pruneCachedHistory,
} = await import("../assets/harness/features/conversation/history.js");
const {
  claudeHistoryCursor,
  orderClaudeHistoryTurns,
} = await import("../assets/harness/features/conversation/history-state.js");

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
    historyCursor: null,
    historyInitialized: true,
    messageVersion: 1,
    sideHistoryVersion: null,
  };
}

test("[A1] applyHistoryPageToState：最新页无交集时保留进行中尾轮在末尾而非倒排到更早历史前", () => {
  const liveTurn = {
    id: "turn-live",
    status: "inProgress",
    items: [{ id: "m-live", type: "agentMessage", status: "inProgress", text: "生成中..." }]
  };
  const olderInitial = {
    id: "turn-old",
    status: "completed",
    items: [{ id: "m-old", type: "agentMessage", status: "completed", text: "旧轮" }]
  };
  const state = makePanelHistoryState("codex-thread-1", [olderInitial, liveTurn]);
  const initialIds = new Set(state.turns.keys());

  // 服务端最新页返回两个全新已完成轮（与本地无交集，最新在前降序）
  applyHistoryPageToState({
    data: [
      { id: "turn-p2", status: "completed", items: [{ id: "m-p2", type: "agentMessage", status: "completed", text: "页2" }] },
      { id: "turn-p1", status: "completed", items: [{ id: "m-p1", type: "agentMessage", status: "completed", text: "页1" }] },
    ],
    nextCursor: "cursor-2",
  }, {
    threadId: "codex-thread-1",
    latestPage: true,
    readVersion: 1,
    initialIds,
    state,
  });

  // 预期顺序：olderInitial（更早历史）→ turn-p1 → turn-p2 → turn-live（进行中尾轮保留在最后！）
  assert.deepEqual([...state.turns.keys()], ["turn-old", "turn-p1", "turn-p2", "turn-live"]);

  // 当仅剩进行中尾轮且无 earlier 时，nextCursor 必须同步刷新
  const tailOnlyState = makePanelHistoryState("codex-thread-1", [liveTurn]);
  applyHistoryPageToState({
    data: [{ id: "turn-p3", status: "completed", items: [{ id: "m-p3", type: "agentMessage", status: "completed", text: "页3" }] }],
    nextCursor: "cursor-tail",
  }, {
    threadId: "codex-thread-1",
    latestPage: true,
    readVersion: 1,
    initialIds: new Set(["turn-live"]),
    state: tailOnlyState,
  });
  assert.deepEqual([...tailOnlyState.turns.keys()], ["turn-p3", "turn-live"]);
  assert.equal(tailOnlyState.historyCursor, "cursor-tail");
});

test("[A1] applyHistoryPageToState：Claude 退役旧原生轮，保留新版本与非原生预览轮，并校准游标", () => {
  const claudeId = "claude-11111111-1111-1111-1111-111111111111";
  const staleNative = { id: "claude-stale", _nativeUserId: "u-stale", status: "completed", items: [{ id: "i-stale", type: "agentMessage", text: "旧" }] };
  const newerNative = { id: "claude-newer", _nativeUserId: "u-newer", status: "completed", items: [{ id: "i-newer", type: "agentMessage", text: "新" }] };
  const pendingPreview = { id: "local-preview", status: "inProgress", items: [{ id: "i-pre", type: "userMessage", text: "待发" }] };
  const state = makePanelHistoryState(claudeId, [staleNative, newerNative, pendingPreview]);
  state.turnVersions.set("claude-newer", 5); // 晚于 readVersion=2 的实时新轮不得退役
  state.transcriptEvents.set("claude-stale:ev1", { turnId: "claude-stale", item: { id: "ev1", type: "contextCompaction" } });

  const { order } = applyHistoryPageToState({
    data: [{ id: "claude-real-2", _nativeUserId: "u-2", status: "completed", items: [{ id: "i-2", type: "agentMessage", text: "正式" }] }],
    turnIds: ["claude-real-1", "claude-real-2"],
  }, {
    threadId: claudeId,
    latestPage: true,
    readVersion: 2,
    initialIds: new Set(state.turns.keys()),
    state,
  });

  assert.equal(state.turns.has("claude-stale"), false, "不在 turnIds 且未更新的旧原生轮必须退役");
  assert.equal(state.transcriptEvents.has("claude-stale:ev1"), false, "退役轮次关联的正文事件须同步移除");
  assert.equal(state.turns.has("claude-newer"), true, "晚于 readVersion 的原生轮不得被旧读退役");
  assert.equal(state.turns.has("local-preview"), true, "非原生待发送预览轮不得被退役");
  assert.equal(state.turns.has("claude-real-2"), true);
  assert.deepEqual(order, ["claude-real-1", "claude-real-2"]);
  assert.equal(state.historyCursor, "1", "claudeHistoryCursor 必须指向未加载的 claude-real-1");
  assert.equal(claudeHistoryCursor(order, state), "1");
});

test("[A1] applyHistoryPageToState：AGY nativeCheckpointTimeline 仅退役全部条目已恢复的本地压缩轮", () => {
  const fullyRestoredCompact = {
    id: "agy-local-compact-turn-1",
    status: "completed",
    items: [{ id: "item-a", type: "agentMessage", text: "A" }, { id: "item-b", type: "agentMessage", text: "B" }]
  };
  const partialCompact = {
    id: "agy-local-compact-turn-2",
    status: "completed",
    items: [{ id: "item-a", type: "agentMessage", text: "A" }, { id: "item-missing", type: "agentMessage", text: "未随本页返回" }]
  };
  const state = makePanelHistoryState("antigravity-local-1", [fullyRestoredCompact, partialCompact]);

  applyHistoryPageToState({
    backend: "antigravity",
    nativeCheckpointTimeline: true,
    data: [{
      id: "agy-real-1",
      status: "completed",
      items: [{ id: "item-a", type: "agentMessage", text: "A" }, { id: "item-b", type: "agentMessage", text: "B" }]
    }],
    turnIds: ["agy-real-1"],
  }, {
    threadId: "antigravity-local-1",
    latestPage: true,
    readVersion: 1,
    initialIds: new Set(state.turns.keys()),
    state,
  });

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

  // orderClaudeHistoryTurns 参数化调用支持连续后缀裁剪
  state.turns.set("t-hole", { id: "t-hole", status: "completed", items: [] });
  state.turns.set("t-last", { id: "t-last", status: "completed", items: [] });
  orderClaudeHistoryTurns(["t-hole", "t-missing", "t-last"], 2, { pruneNonContiguous: true, state });
  assert.equal(state.turns.has("t-hole"), false, "空洞前的孤立历史轮次必须被连续后缀不变量裁剪");
  assert.equal(state.turns.has("t-last"), true);
});
