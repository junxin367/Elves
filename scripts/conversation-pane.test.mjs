// 会话正文（Conversation 域）纯逻辑、协议联调与视觉规范契约回归测试：
// 对照基线 6072e9be6 补齐 conversation-pane / windowed-transcript / user-message-nav /
// goal-completed-event / antigravity-pending-steering / harness-ui-state 相关断言，
// 验证新 React 会话正文模型、engines/virtual/ 虚拟滚底锚点与 protocol/conversation/ 协同行为。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  findAstNodes,
  findCalls,
  findJsxOpenings,
  getImportSources,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  jsxNameOf,
  parseTsxFile,
  stripCommentsWithOxc,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { importWorkspaceModule, REPO_ROOT } from "./workspace-ts-test-loader.mjs";

const formatMod = await import(new URL("../assets/harness/format.js", import.meta.url).href);
const fileRefMod = await import(new URL("../assets/harness/file-reference.js", import.meta.url).href);
const quotesModelMod = await import(new URL("../assets/harness/features/quotes/model.js", import.meta.url).href);
const fileMentionsMod = await import(new URL("../assets/harness/features/composer/file-mentions.js", import.meta.url).href);
const objectCapsMod = await import(new URL("../assets/harness/core/object-capabilities.js", import.meta.url).href);
const actionGuardsMod = await import(new URL("../assets/harness/core/action-guards.js", import.meta.url).href);

const coreModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");
const approvalModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
const activityModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/activityStreamModel.ts");
const titleEmphasis = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/activityTitleEmphasis.ts");
const transcriptFeatures = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/transcriptFeaturesModel.ts");
const composerModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
const turnErrorModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/turnErrorModel.ts");
const scrollAnchor = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");

const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
const liveStore = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-store.ts");
const streamPacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
const activityState = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/activity-state.ts");
const sentDisplay = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
const navProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav.ts");
const goalState = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
const windowedProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/windowed-transcript.ts");
const sessionModelProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const waveLifecycle = await importWorkspaceModule("apps/elves-workspace/src/workspace/waveLifecycleModel.ts");

const CONV_DIR = path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "conversation");
const MEDIA_DIR = path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "media");
const VIRTUAL_DIR = path.join(REPO_ROOT, "apps", "elves-workspace", "src", "engines", "virtual");

function readSource(dir, name) {
  return readFileSync(path.join(dir, name), "utf8");
}

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

/* ==================== 1. 多实例面板权威身份、能力集与防串台 ==================== */

test("多实例会话面板能力集（main / side / subagent）与 bindingEpoch 重绑防串台", () => {
  const mainPane = coreModel.createConversationPaneIdentity({
    paneId: "main-1",
    paneKind: "main",
    threadId: "t-a",
    backend: "codex",
    instanceId: "codex:local",
  });
  assert.equal(mainPane.bindingEpoch, 1);
  assert.equal(mainPane.capabilities.canSend, true);
  assert.equal(mainPane.capabilities.canApprove, true);
  assert.equal(mainPane.capabilities.canSwitchPermissionMode, false);
  const mainWithPerms = coreModel.createConversationPaneIdentity({
    paneId: "main-perms",
    paneKind: "main",
    threadId: "t-a",
    backend: "codex",
    instanceId: "codex:local",
    capabilityOverrides: { canSwitchPermissionMode: true },
  });
  assert.equal(mainWithPerms.capabilities.canSwitchPermissionMode, true);
  assert.equal(mainPane.capabilities.canUseGoalAndSchedule, true);

  const reboundMain = coreModel.rebindConversationPane(mainPane, "t-b", { backend: "claude" });
  assert.equal(reboundMain.bindingEpoch, 2);
  assert.equal(reboundMain.threadId, "t-b");
  assert.equal(reboundMain.backend, "claude");
  assert.equal(coreModel.isPaneEventStale(reboundMain, 1, "t-a"), true);
  assert.equal(coreModel.isPaneEventStale(reboundMain, 2, "t-a"), true);
  assert.equal(coreModel.isPaneEventStale(reboundMain, 2, "t-b"), false);

  const sidePane = coreModel.createConversationPaneIdentity({
    paneId: "side-1",
    paneKind: "side",
    threadId: "t-side",
    backend: "codex",
  });
  assert.equal(sidePane.capabilities.canSend, true);
  assert.equal(sidePane.capabilities.canApprove, true);
  assert.equal(sidePane.capabilities.canSwitchPermissionMode, false);
  assert.equal(sidePane.capabilities.canUseGoalAndSchedule, false);
  assert.throws(() => coreModel.rebindConversationPane(sidePane, "t-other"), /禁止跨线程重绑/);

  const subagentPane = coreModel.createConversationPaneIdentity({
    paneId: "sub-1",
    paneKind: "subagent",
    threadId: "t-sub",
    backend: "antigravity",
    capabilityOverrides: { canSend: true, canApprove: true, canEditMessages: true, readOnly: false },
  });
  assert.equal(subagentPane.capabilities.readOnly, true);
  assert.equal(subagentPane.capabilities.canSend, false);
  assert.equal(subagentPane.capabilities.canApprove, false);
  assert.equal(subagentPane.capabilities.canEditMessages, false);
  assert.equal(subagentPane.capabilities.canQuote, true);
  assert.throws(() => coreModel.rebindConversationPane(subagentPane, "t-sub-2"), /禁止跨线程重绑/);
});

function makeTestBaseRowProps(overrides = {}) {
  return {
    pausedForApproval: false,
    isDesktopClient: false,
    isAndroidContainer: false,
    isHighlighted: false,
    isEditing: false,
    editingSubmitting: false,
    sendShortcut: "ctrl_enter",
    retryingTurnError: false,
    collapsedRetryCount: 0,
    onToggleActivity: () => {},
    onOpenMediaImage: () => {},
    onOpenMediaVideo: () => {},
    onPreviewMarkdownMedia: () => {},
    onPreviewVideo: () => {},
    ...overrides,
  };
}

/* ==================== 2. pane-registry / live-store / stream-pacer / activity-state 联调 ==================== */

test("pane-registry、live-store 与 stream-pacer 多面板隔离、LRU 保护及按前缀独立冲刷", () => {
  const registeredSide = {
    paneId: "side-iso-1",
    mode: "side",
    threadId: "thread-side-protected",
    isVisible: () => true,
    isDisposed: () => false,
    onThreadEvent() {},
  };
  const registeredSub = {
    paneId: "sub-iso-1",
    mode: "subagent",
    threadId: "thread-sub-protected",
    isVisible: () => true,
    isDisposed: () => false,
    onThreadEvent() {},
  };

  paneRegistry.registerConversationPane(registeredSide);
  paneRegistry.registerConversationPane(registeredSub);
  try {
    const protectedIds = paneRegistry.getProtectedLiveThreadIds();
    assert.equal(protectedIds.has("thread-side-protected"), true);
    assert.equal(protectedIds.has("thread-sub-protected"), true);
    assert.equal(paneRegistry.isProtectedLiveThread("thread-side-protected"), true);

    // 验证多面板订阅派发隔离：异常处理器不阻断健康面板且写入 paneDispatchErrors 诊断
    paneRegistry.clearPaneDispatchErrors();
    const healthyReceived = [];
    const faultyPane = {
      paneId: "side-faulty",
      mode: "side",
      threadId: "thread-shared",
      isVisible: () => true,
      isDisposed: () => false,
    };
    const healthyPane = {
      paneId: "side-healthy",
      mode: "side",
      threadId: "thread-shared",
      isVisible: () => true,
      isDisposed: () => false,
    };
    paneRegistry.registerConversationPane(faultyPane);
    paneRegistry.registerConversationPane(healthyPane);
    try {
      const dispatched = new Set();
      const first = paneRegistry.dispatchToSubscribedPanes(
        "thread-shared",
        pane => {
          if (pane.paneId === "side-faulty") throw new TypeError("injected fault");
          healthyReceived.push(pane.paneId);
        },
        { eventName: "test.event", dispatched },
      );
      // 二次派发传入同一 dispatched 集合防重复分发
      paneRegistry.dispatchToSubscribedPanes(
        "thread-shared",
        pane => {
          healthyReceived.push(`dup:${pane.paneId}`);
        },
        { eventName: "test.event", dispatched },
      );
      assert.deepEqual(healthyReceived, ["side-healthy"]);
      assert.equal(first.errors.length, 1);
      assert.ok(paneRegistry.getPaneDispatchErrors().length >= 1, "订阅者异常必须写入诊断记录");
    } finally {
      paneRegistry.unregisterConversationPane("side-faulty");
      paneRegistry.unregisterConversationPane("side-healthy");
      paneRegistry.clearPaneDispatchErrors();
    }

    // 验证 live-store LRU 保护已挂载面板线程不被淘汰
    liveStore.clearLiveThreadStores();
    liveStore.putLiveThreadStore("default", "thread-side-protected", { thread: { id: "thread-side-protected" }, turns: new Map() });
    liveStore.putLiveThreadStore("default", "thread-sub-protected", { thread: { id: "thread-sub-protected" }, turns: new Map() });
    for (let i = 0; i < 40; i++) {
      liveStore.putLiveThreadStore("default", `bg-lru-${i}`, { thread: { id: `bg-lru-${i}` }, turns: new Map() });
    }
    assert.ok(liveStore.getLiveThreadStore("default", "thread-side-protected"), "已挂载侧边面板线程不得被 LRU 淘汰");
    assert.ok(liveStore.getLiveThreadStore("default", "thread-sub-protected"), "已挂载子智能体线程不得被 LRU 淘汰");

    // stream-pacer：主面板键与侧边 pane: 前缀彻底隔离，flushMainStreamPacer 不打断侧边
    streamPacer.clearStreamPacer();
    const sideReceived = [];
    const mainReceived = [];
    streamPacer.setStreamPacerTickHandler(keys => mainReceived.push(Array.isArray(keys) ? [...keys] : [keys]));
    streamPacer.registerStreamPacerListener("side-iso-1", keys => sideReceived.push(Array.isArray(keys) ? [...keys] : [keys]));
    try {
      streamPacer.syncStreamText("t1:m1", "主面板流式正文第一段", { running: true });
      streamPacer.syncStreamText("pane:side-iso-1:t2:m2", "侧边面板流式正文第一段", { running: true });
      streamPacer.feedStreamText("t1:m1", "主面板流式正文第一段，补充增量文本");
      streamPacer.feedStreamText("pane:side-iso-1:t2:m2", "侧边面板流式正文第一段，补充侧边增量");
      streamPacer.flushMainStreamPacer();
      assert.equal(
        sideReceived.some(batch => batch.includes("t1:m1")),
        false,
        "侧边监听器不应收到主面板键",
      );
      streamPacer.flushStreamPacer();
      assert.ok(
        sideReceived.some(batch => batch.some(k => String(k).startsWith("pane:side-iso-1:"))),
        "无参 flushStreamPacer 应向侧边监听器传递侧边键组",
      );
    } finally {
      streamPacer.unregisterStreamPacerListener("side-iso-1");
      streamPacer.setStreamPacerTickHandler(null);
      streamPacer.clearStreamPacer();
    }

    // activity-state 动态注册/注销侧边活动映射表，null 入参安全不抛错
    const sideActivityMap = new Map();
    activityState.registerActivityMap(sideActivityMap);
    activityState.unregisterActivityMap(sideActivityMap);
    assert.doesNotThrow(() => {
      activityState.registerActivityMap(null);
      activityState.unregisterActivityMap(null);
    });
  } finally {
    paneRegistry.unregisterConversationPane("side-iso-1");
    paneRegistry.unregisterConversationPane("sub-iso-1");
    liveStore.clearLiveThreadStores();
  }
});

/* ==================== 3. AGENTS.md 远程会话发送与显示硬约束 + AGY-010 ==================== */

test("AGENTS.md 远程会话发送与显示硬约束：路由判定与正文准入", () => {
  // 1) 路由判定：仅确认运行且非自身占位才入队
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: false }), "direct");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: "unknown" }), "direct");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: false, hasStaleQueueOnly: true }), "direct");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: true, pendingLaunchToken: "tok-1", activeLaunchToken: "tok-1" }), "direct");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: true, isOwnPendingLaunch: true }), "direct");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: true, pendingLaunchToken: "tok-new", activeLaunchToken: "tok-running" }), "enqueue");
  assert.equal(coreModel.decideSendDisposition({ confirmedRunning: true }), "enqueue");

  // 2) 正文准入：sending / guiding / queued / unknown / failed 一律拒插正文
  for (const blocked of ["idle", "sending", "guiding", "queued", "unknown", "failed"]) {
    assert.equal(coreModel.shouldShowOptimisticMessageInTranscript(blocked), false, `${blocked} 不得提前插入正文`);
  }
  assert.equal(coreModel.shouldShowOptimisticMessageInTranscript("confirmed"), true);
  assert.equal(coreModel.shouldShowOptimisticMessageInTranscript("native_received"), true);
});

test("AGY-010：原生轮次退出历史窗口后，已被原生接替的发送副本不得单独补回孤立旧提问", () => {
  const threadId = "agy-window-evict-thread";
  const record = {
    id: "sent-agy-1",
    clientId: "cid-agy-1",
    threadId,
    text: "第一轮旧提问",
    confirmed: true,
    matchedTurnId: "t-old-1",
    matchedNativeId: "u-old-1",
  };
  // 场景 A：knownTurnIds（权威顺序）包含 t-old-1，但当前窗口 turns 仅剩新轮次 t-new-2 -> 不得单独补回旧提问
  const windowTurns = [{ id: "t-new-2", items: [{ id: "u-new-2", type: "userMessage", text: "最新提问" }] }];
  const withAuthOrder = sentDisplay.withSentMessageDisplays(windowTurns, threadId, {
    knownTurnIds: ["t-old-1", "t-new-2"],
    entries: [record],
  });
  const textsWithAuth = withAuthOrder.flatMap(t => (t.items || []).map(i => i.text || "")).join("\n");
  assert.equal(textsWithAuth.includes("第一轮旧提问"), false, "已退出历史窗口的旧轮次不得被发送副本孤立补回");
  assert.equal(textsWithAuth.includes("最新提问"), true);
});

/* ==================== 4. 窗口化历史双模式、MEM-001 滚动锚点与 250ms 滚轮连续性 ==================== */

test("窗口化历史双模式（DETACHED 抑制已读）、MEM-001 滚底锚点、ResponseSpacer 与 250ms 滚轮连续性", () => {
  // 1) 自动已读抑制
  assert.equal(coreModel.shouldSuppressReadReport("detached"), true);
  assert.equal(coreModel.shouldSuppressReadReport("live_tail"), false);
  assert.equal(coreModel.shouldSuppressReadReport({ windowMode: "live_tail", isReadOnly: true }), true);
  assert.equal(coreModel.shouldSuppressReadReport({ windowMode: "live_tail", pageHidden: true }), true);
  assert.equal(coreModel.shouldSuppressReadReport({ windowMode: "live_tail", manuallyMarkedUnread: true }), true);
  assert.equal(coreModel.shouldSuppressReadReport({ windowMode: "live_tail" }), false);

  // 2) ScrollAnchorController：上滑瞬解跟底、>100px 与 autoFollow 解耦、<=24px 主动下滑恢复
  let now = 1000;
  const ctrl = scrollAnchor.createScrollAnchorController({ initialAutoFollow: true, now: () => now });
  assert.equal(ctrl.getState().autoFollow, true);
  assert.equal(ctrl.getState().showJumpToBottom, false);

  // ResponseSpacer 吸收收缩（上限 min(floor(600*0.35), 160) = 160）
  assert.equal(scrollAnchor.computeShrinkBufferCapPx(600), 160);
  assert.equal(scrollAnchor.computeShrinkBufferCapPx(300), 105);
  const shrinkRes = ctrl.onContentResize({ beforeContentHeight: 1200, afterContentHeight: 1120, clientHeight: 600, allowAbsorb: true });
  assert.equal(shrinkRes.shrinkBufferPx, 80);
  assert.equal(shrinkRes.bufferChanged, true);

  // 后续增长单向消费缓冲
  const growRes = ctrl.onContentResize({ beforeContentHeight: 1120, afterContentHeight: 1150, clientHeight: 600, allowAbsorb: true });
  assert.equal(growRes.shrinkBufferPx, 50);

  // 禁止吸收场景（折叠活动/调宽/切会话）立即清零
  const clearRes = ctrl.onContentResize({ beforeContentHeight: 1150, afterContentHeight: 1100, clientHeight: 600, allowAbsorb: false });
  assert.equal(clearRes.shrinkBufferPx, 0);

  // 同行吐字位移 < 1px 抑制写 scrollTop
  assert.equal(scrollAnchor.shouldWriteScrollTop(400, 400.4), false);
  assert.equal(scrollAnchor.shouldWriteScrollTop(400, 401.2), true);

  // 用户上滑意图瞬间解除 autoFollow；微幅上滚（距底 60px <= 100px）不显示按钮（解耦）
  ctrl.onUserScrollIntent("up");
  assert.equal(ctrl.getState().autoFollow, false);
  ctrl.syncScrollTop(500);
  const s1 = ctrl.onScroll({ scrollTop: 440, scrollHeight: 1100, clientHeight: 600, nowMs: 1200 });
  assert.equal(s1.state.autoFollow, false);
  assert.equal(s1.state.showJumpToBottom, false);

  // 继续上滚至距底 160px > 100px 显现按钮
  const s2 = ctrl.onScroll({ scrollTop: 340, scrollHeight: 1100, clientHeight: 600, nowMs: 1300 });
  assert.equal(s2.state.showJumpToBottom, true);

  // 主动向下滚至距底 30px（> 24px）不提前恢复跟底
  const s3 = ctrl.onScroll({ scrollTop: 470, scrollHeight: 1100, clientHeight: 600, nowMs: 1400 });
  assert.equal(s3.state.autoFollow, false);
  assert.equal(s3.state.showJumpToBottom, false);

  // 继续主动向下滚至距底 10px（<= 24px）恢复跟底
  const s4 = ctrl.onScroll({ scrollTop: 490, scrollHeight: 1100, clientHeight: 600, nowMs: 1500 });
  assert.equal(s4.state.autoFollow, true);

  // 3) 250ms 滚轮连续性分层追踪（task-plan-scroll.js:10）
  assert.equal(scrollAnchor.WHEEL_CONTINUITY_WINDOW_MS, 250);
  const tracker = scrollAnchor.createWheelScrollLayerTracker(250);
  assert.equal(tracker.resolveLayer(false, 1000), "outer");
  // 120ms 内鼠标掠过可滚任务清单仍保持 outer 不中途换层
  assert.equal(tracker.resolveLayer(true, 1120), "outer");
  // 超过 250ms 后视为新一轮，可切入 nested
  assert.equal(tracker.resolveLayer(true, 1500), "nested");
  assert.equal(tracker.resolveLayer(false, 1650), "nested");
  tracker.reset();
  assert.equal(tracker.resolveLayer(false, 1700), "outer");

  // 4) 内部嵌套可滚容器判定（<pre> / .tool-body / .turn-plan）
  const rootEl = { tagName: "DIV", scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 };
  const nestedPre = { tagName: "PRE", scrollHeight: 400, clientHeight: 120, scrollTop: 40, parentElement: rootEl };
  assert.equal(scrollAnchor.canNestedVerticalScrollConsume(nestedPre, rootEl, -20), true);
  const nestedAtTop = { tagName: "PRE", scrollHeight: 400, clientHeight: 120, scrollTop: 0, parentElement: rootEl };
  assert.equal(scrollAnchor.canNestedVerticalScrollConsume(nestedAtTop, rootEl, -20), false);
});

/* ==================== 5. 审批 / OPT-023 问答 / W-28 Elicitation 校验模型 ==================== */

test("OPT-023 问答自动推进状态机、三态停靠优先级与 Elicitation 日期时间/Schema 校验", () => {
  // 1) 三态停靠层级：question > elicitation > approval，问答浮于审批之上零增高
  const resolvedQ = approvalModel.resolveActiveDockLayer(
    [{ id: "a1", kind: "command", title: "运行命令" }],
    [{ id: "q1", questions: [{ id: "f1", prompt: "选方案" }] }],
    null,
    null,
    [{ id: "e1", title: "MCP 表单" }],
    null,
  );
  assert.equal(resolvedQ.layer, "question");
  assert.equal(resolvedQ.overlaysWithoutExtraHeight, true);
  assert.equal(resolvedQ.backgroundApprovalCount, 1);

  const resolvedE = approvalModel.resolveActiveDockLayer(
    [{ id: "a1", kind: "command", title: "运行命令" }],
    [],
    null,
    null,
    [{ id: "e1", title: "MCP 表单" }],
    null,
  );
  assert.equal(resolvedE.layer, "elicitation");
  assert.equal(resolvedE.overlaysWithoutExtraHeight, true);

  // 2) sanitizeQuestionIntro 过滤 AGY 通用英文占位，并保留自然语言说明
  assert.equal(approvalModel.sanitizeQuestionIntro("The agent has 2 questions."), "");
  assert.equal(approvalModel.sanitizeQuestionIntro("The agent has a question."), "");
  assert.equal(approvalModel.sanitizeQuestionIntro("请确认部署环境"), "请确认部署环境");

  // 3) 3 秒自动推进状态机
  let step = approvalModel.createQuestionStepState(3);
  assert.equal(approvalModel.canStartQuestionAutoAdvance(step, true), true);
  assert.equal(approvalModel.canStartQuestionAutoAdvance(step, false), false);
  step = { ...step, autoAdvanceStartedAtMs: 1000, autoAdvanceCancelled: false };
  const mid = approvalModel.computeQuestionAutoAdvanceProgress(step, 2500, 3000);
  assert.equal(mid.active, true);
  assert.equal(mid.shouldAdvance, false);
  assert.equal(mid.remainingSeconds, 2);
  const done = approvalModel.computeQuestionAutoAdvanceProgress(step, 4050, 3000);
  assert.equal(done.shouldAdvance, true);
  const lastStep = approvalModel.stepQuestionIndex(step, 2);
  assert.equal(approvalModel.canStartQuestionAutoAdvance(lastStep, true), false, "末题不得自动推进");

  // 4) Elicitation Schema 校验：含 date (YYYY-MM-DD) 与 date-time (ISO) 与 __proto__ 防原型污染
  const fields = approvalModel.resolveElicitationFields({
    id: "el-1",
    requestedSchema: {
      type: "object",
      required: ["dueDate", "scheduledAt", "count"],
      properties: {
        dueDate: { type: "string", format: "date", title: "截止日期" },
        scheduledAt: { type: "string", format: "date-time", title: "执行时间" },
        count: { type: "integer", minimum: 1, maximum: 10, title: "重试次数" },
        email: { type: "string", format: "email", title: "邮箱" },
      },
    },
  });
  const bad = approvalModel.validateElicitationDraft(fields, { dueDate: "2026/12/16", scheduledAt: "not-a-date", count: "2.5", email: "bad" });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.dueDate);
  assert.ok(bad.errors.scheduledAt);
  assert.ok(bad.errors.count);
  assert.ok(bad.errors.email);

  const good = approvalModel.validateElicitationDraft(fields, {
    dueDate: "2026-12-16",
    scheduledAt: "2026-12-16T08:30:00.000Z",
    count: "3",
    email: "dev@example.com",
  });
  assert.equal(good.ok, true);
  assert.equal(good.content.dueDate, "2026-12-16");
  assert.equal(good.content.scheduledAt, "2026-12-16T08:30:00.000Z");
  assert.equal(good.content.count, 3);
});

/* ==================== 6. ActivityGroup 节流平滑 + format.js 耗时真源 ==================== */

test("活动分组 840ms 最小停留、320ms 思考空窗防闪与 format.js 中文耗时唯一真源", () => {
  assert.equal(activityModel.ACTIVITY_DWELL_MS, 840);
  assert.equal(activityModel.THINKING_FALLBACK_DELAY_MS, 320);
  assert.equal(activityModel.ACTIVITY_ENTER_DELAY_MS, 120);
  assert.equal(activityModel.ACTIVITY_CROSSFADE_MS, 680);
  assert.equal(activityModel.ACTIVITY_EXIT_MS, 560);
  assert.equal(activityModel.resolveActivityCrossfadeMs(true), 0);
  assert.equal(activityModel.resolveActivityCrossfadeMs(false), 680);

  // format.js 中文耗时验证（activity-state.js:116）
  assert.equal(formatMod.formatDurationMs(200, { precision: "seconds", minSeconds: 1, locale: "zh" }), "1秒");
  assert.equal(formatMod.formatDurationMs(215_000, { precision: "seconds", minSeconds: 1, locale: "zh" }), "3分35秒");
  assert.equal(formatMod.formatDurationMs(5_000, { precision: "seconds", minSeconds: 1 }), "5s");

  // 840ms 最小停留期内仅保留最后一次状态，不积压不排队
  let state = activityModel.createInitialActivityDisplayState();
  const p1 = activityModel.summarizeActivitySteps([{ id: "s1", kind: "command", title: "运行构建", status: "running" }], true);
  const r1 = activityModel.computeActivityDisplayTransition({ current: state, target: p1, nowMs: 1000, reducedMotion: false });
  state = r1.nextState;
  assert.equal(state.committed?.text, p1.text);

  const p2 = activityModel.summarizeActivitySteps(
    [
      { id: "s1", kind: "command", title: "运行构建", status: "completed" },
      { id: "s2", kind: "file", title: "读取配置", status: "running" },
    ],
    true,
  );
  const r2 = activityModel.computeActivityDisplayTransition({ current: state, target: p2, nowMs: 1100, reducedMotion: false });
  assert.equal(r2.action, "schedule-wait");
  assert.equal(r2.waitMs, 740);
  const flushed = activityModel.flushPendingActivityTransition(r2.nextState, 1840, false);
  assert.equal(flushed.action, "commit-crossfade");
  assert.equal(flushed.nextState.committed?.text, p2.text);

  // 全链路去除外层「活动」兜底：运行态与完成态首帧统一从 1秒 起步
  assert.equal(activityModel.summarizeOuterActivityLabel({ running: true, durationText: "" }), "已处理 1秒");
  assert.equal(activityModel.summarizeOuterActivityLabel({ running: true }), "已处理 1秒");
  assert.equal(activityModel.summarizeOuterActivityLabel({ running: false, durationText: "" }), "用时 1秒");
});

test("新建/跟进受理首帧直出两层恒高思考组、已发图片本地预览直显桥接与 P7 实时完成文件卡标记", async () => {
  const mediaPreviewCache = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/sentMediaPreviewCache.ts");
  mediaPreviewCache.clearSentMediaPreviewCacheForTest();
  viewProjectors.clearObservedLiveTurnsForTest();

  // 1) 已发图片本地预览桥接：按 (threadId, clientMessageId, index) 精确命中，绑定正式 threadId 后无缝续接
  const samplePngDataUri = "data:image/png;base64,iVBORw0KGgo=";
  const sampleJpegDataUri = "data:image/jpeg;base64,/9j/4AAQ";
  mediaPreviewCache.registerSubmittedMediaPreviews({
    clientMessageIds: ["cid-media-1"],
    previewUrls: [samplePngDataUri, sampleJpegDataUri],
  });
  mediaPreviewCache.bindSubmittedMediaPreviewThread(["cid-media-1"], "thread-media-1");
  assert.equal(mediaPreviewCache.lookupSentMediaPreview({ threadId: "thread-media-1", clientMessageId: "cid-media-1", imageIndex: 0 }), samplePngDataUri);
  assert.equal(mediaPreviewCache.lookupSentMediaPreview({ threadId: "thread-media-1", clientMessageId: "cid-media-1", imageIndex: 1 }), sampleJpegDataUri);

  // 2) S2 新建会话交接种子轮次：首帧同时产出用户气泡（含本地图片缩略图与 freshAcceptedEnter）和两层 running 思考活动组
  const s2Projected = viewProjectors.projectTurnsToTranscript([], {
    threadId: "thread-new-s2",
    backend: "antigravity",
    threadRunning: true,
    awaitingAcceptedTurnStart: true,
    awaitingAcceptedTurnStartedAtMs: 10_000,
    nowMs: 10_400,
    createdHandoverTurn: {
      id: "seed-created-turn:thread-new-s2",
      status: "inProgress",
      turnStartedAtMs: 10_000,
      createdHandoverSeed: true,
      items: [
        {
          id: "seed-user:thread-new-s2",
          type: "userMessage",
          remoteConfirmedInput: true,
          content: [
            { type: "text", text: "检查这张截图" },
            { type: "image", url: samplePngDataUri, name: "screen.png" },
          ],
        },
      ],
    },
  });
  assert.equal(s2Projected.length, 2, "S2 首帧必须直接投影用户消息与两层思考活动组，跳过空列表加载占位");
  assert.equal(s2Projected[0].role, "user");
  assert.equal(s2Projected[0].freshAcceptedEnter, true);
  assert.equal(s2Projected[0].media?.length, 1, "S2 首帧虚拟用户消息必须保留可直显图片缩略图防 S3 撑高");
  assert.equal(s2Projected[1].role, "activity");
  assert.equal(s2Projected[1].activityRunning, true);
  assert.equal(s2Projected[1].activityShowSummary, true);
  assert.equal(s2Projected[1].activityStartedAtMs, 10_000);

  // 3) P7 已编辑文件汇总卡：冷加载历史完成轮次不标记 editedFilesLiveEnter，仅曾观测到实时运行的轮次完成后标记单次淡入
  const coldSettledTurn = {
    id: "turn-cold-1",
    status: "completed",
    items: [
      { id: "u-cold", type: "userMessage", content: [{ type: "text", text: "修改文件" }] },
      { id: "fc-cold", type: "fileChange", status: "completed", changes: [{ path: "src/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }] },
      { id: "a-cold", type: "agentMessage", status: "completed", text: "已修改。" },
    ],
  };
  const coldItems = viewProjectors.projectTurnsToTranscript([coldSettledTurn], {
    threadId: "thread-hist-1",
    backend: "codex",
    threadRunning: false,
  });
  const coldEditedCard = coldItems.find(it => it.role === "edited_files");
  assert.ok(coldEditedCard);
  assert.equal(coldEditedCard.editedFilesLiveEnter, undefined, "历史完成会话打开时不得触发实时终态文件卡淡入动画");

  viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "turn-live-1",
        status: "inProgress",
        items: [
          { id: "u-live", type: "userMessage", content: [{ type: "text", text: "修改文件" }] },
          { id: "fc-live", type: "fileChange", status: "completed", changes: [{ path: "src/b.ts", kind: "update", diff: "@@ -1 +1 @@\n-x\n+y" }] },
        ],
      },
    ],
    { threadId: "thread-live-1", backend: "codex", threadRunning: true },
  );
  const liveSettledItems = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "turn-live-1",
        status: "completed",
        items: [
          { id: "u-live", type: "userMessage", content: [{ type: "text", text: "修改文件" }] },
          { id: "fc-live", type: "fileChange", status: "completed", changes: [{ path: "src/b.ts", kind: "update", diff: "@@ -1 +1 @@\n-x\n+y" }] },
          { id: "a-live", type: "agentMessage", status: "completed", text: "已完成修改。" },
        ],
      },
    ],
    { threadId: "thread-live-1", backend: "codex", threadRunning: false },
  );
  const liveEditedCard = liveSettledItems.find(it => it.role === "edited_files");
  assert.ok(liveEditedCard);
  assert.equal(liveEditedCard.editedFilesLiveEnter, true, "实时运行完成收敛时应标记单次纯透明度淡入");
});

/* ==================== 7. 双级语义错误、压缩恢复横幅与 UI-004 中文思考深度 ==================== */

test("统一双级语义错误（屏蔽伪造码/末尾 URL 换行/重试链收敛）、压缩横幅策略与 UI-004 思考深度映射", () => {
  // 限流 429 -> warning；404/500 -> danger；屏蔽 AGY 负 JSON-RPC 码与 localFallback 码
  const rateLimit = turnErrorModel.parseTurnError({ statusCode: 429, message: "Too many requests https://status.example.com/429." });
  assert.equal(rateLimit.tone, "warning");
  assert.equal(rateLimit.displayCode, "429");
  const segs = turnErrorModel.splitErrorLinkedSegments(rateLimit.message);
  assert.ok(segs.some(s => s.type === "tail-link" && s.href === "https://status.example.com/429" && s.trailing === "."));

  const agyLocalErr = turnErrorModel.parseTurnError({ source: "antigravity", statusCode: 500, code: -32603, message: "Internal error" });
  assert.equal(agyLocalErr.tone, "danger");
  assert.equal(agyLocalErr.displayCode, "", "AGY 负 JSON-RPC 码映射出的 statusCode 不得当作真实上游 HTTP 错误码");

  const localFallbackErr = turnErrorModel.parseTurnError({ statusCode: 503, statusCodeSource: "localFallback", message: "本地拒收" });
  assert.equal(localFallbackErr.displayCode, "", "localFallback 严禁伪造上游码");

  // 压缩横幅（compaction.js:180,187）：未知与旧设备授权必须显示恢复横幅（正常压缩由 CompactionStatusBanner 组件默认屏蔽）
  const unknownCompacting = transcriptFeatures.resolveCompactionBannerState({ state: "unknown", canManualUnlock: true }, { showInProgressBanner: false });
  assert.equal(unknownCompacting.visible, true);
  assert.equal(unknownCompacting.showManualUnlock, true);
  const mismatchCompacting = transcriptFeatures.resolveCompactionBannerState({ state: "pending", deviceMismatch: true }, { showInProgressBanner: false });
  assert.equal(mismatchCompacting.visible, true);
  assert.equal(mismatchCompacting.showReload, true);
  assert.equal(mismatchCompacting.showManualUnlock, true);

  // UI-004 思考深度中文与 Max/Ultra 映射
  assert.equal(composerModel.formatReasoningEffortLabel("low"), "轻度");
  assert.equal(composerModel.formatReasoningEffortLabel("medium"), "中");
  assert.equal(composerModel.formatReasoningEffortLabel("high"), "高");
  assert.equal(composerModel.formatReasoningEffortLabel("xhigh"), "极高");
  assert.equal(composerModel.formatReasoningEffortLabel("max"), "Max");
  assert.equal(composerModel.formatReasoningEffortLabel("ultra"), "Ultra");
});

/* ==================== 8. OPT-012 导览协议、书签存储容量与 503 错误中文转译 ==================== */

test("OPT-012 导览门槛/64 项分组/波浪梯度、书签存储容量上限容错与 ARCH-R22 错误转译", () => {
  // 显示门槛：0/1/3 隐藏、4 条且 47px 隐藏、48px 显示、非桌面主会话隐藏
  assert.equal(transcriptFeatures.shouldShowUserMessageNavRail(3, 80, { isDesktopMain: true, enabled: true }), false);
  assert.equal(transcriptFeatures.shouldShowUserMessageNavRail(4, 47, { isDesktopMain: true, enabled: true }), false);
  assert.equal(transcriptFeatures.shouldShowUserMessageNavRail(4, 48, { isDesktopMain: true, enabled: true }), true);
  assert.equal(transcriptFeatures.shouldShowUserMessageNavRail(10, 120, { isDesktopMain: false, enabled: true }), false);

  // 64 / 65 / 1000 / 10000 稳定分组
  const makeEntries = n =>
    Array.from({ length: n }, (_, i) => ({
      id: `u-${i}`,
      ordinal: i + 1,
      messageId: `u-${i}`,
      turnId: `t-${i}`,
      userPreview: `消息 ${i + 1}`,
      replyPreview: "",
    }));
  assert.equal(transcriptFeatures.groupUserMessageNavEntries(makeEntries(64), 64).length, 1);
  assert.equal(transcriptFeatures.groupUserMessageNavEntries(makeEntries(65), 64).length, 2);
  assert.equal(transcriptFeatures.groupUserMessageNavEntries(makeEntries(1000), 64).length, 16);
  assert.equal(transcriptFeatures.groupUserMessageNavEntries(makeEntries(10000), 64).length, 157);

  // 波浪邻近梯度 0 / 1 / 2 / 3（computeProximityLevels 返回 Map）
  const levels = navProto.computeProximityLevels(5, 10);
  assert.equal(levels.get(5), 0);
  assert.equal(levels.get(4), 1);
  assert.equal(levels.get(6), 1);
  assert.equal(levels.get(3), 2);
  assert.equal(levels.get(2), 3);

  // 书签存储：损坏 JSON 容错、maxPerThread 与 maxBuckets LRU 淘汰、跨 scope/thread 隔离
  const storage = createMemoryStorage();
  storage.setItem(navProto.USER_MSG_NAV_BOOKMARK_STORAGE_KEY, "{broken json");
  const store = navProto.createBookmarkStore({ storage, maxPerThread: 2, maxBuckets: 2 });
  assert.deepEqual(store.list("scope-a", "t-1"), []);
  store.toggle("scope-a", "t-1", "k1");
  store.toggle("scope-a", "t-1", "k2");
  store.toggle("scope-a", "t-1", "k3");
  assert.equal(store.list("scope-a", "t-1").length, 2, "超出 maxPerThread 应裁剪旧书签");
  assert.deepEqual(store.list("scope-b", "t-1"), [], "不同授权 scope 必须严格隔离");
  store.toggle("scope-a", "t-2", "m1");
  store.toggle("scope-a", "t-3", "n1");
  const reloaded = navProto.createBookmarkStore({ storage, maxPerThread: 2, maxBuckets: 2 });
  assert.equal(reloaded.list("scope-a", "t-1").length, 0, "超出 maxBuckets 应淘汰最久未用会话桶");
  assert.equal(reloaded.list("scope-a", "t-3").length, 1);
});

/* ==================== 9. 目标协议计时与 AGY/Codex/Claude 差异 ==================== */

test("目标动态计时协议：AGY startedAtMs 精确计时、Claude 不自造秒表与 format.js 共享", () => {
  const baseMs = 1_760_000_000_000;
  const agyGoal = { source: "antigravity", status: "active", startedAtMs: baseMs, objective: "完成回归验证" };
  assert.equal(goalState.goalSupportsLiveTimer(agyGoal), true);
  assert.equal(goalState.formatGoalDuration(goalState.goalDurationSeconds(agyGoal, baseMs + 300)), "0s");
  assert.equal(goalState.formatGoalDuration(goalState.goalDurationSeconds(agyGoal, baseMs + 65_200)), "1m5s");

  const claudeGoal = { source: "claude", status: "active", timeUsedSeconds: 12, updatedAt: baseMs, objective: "Claude 目标" };
  assert.equal(goalState.goalSupportsLiveTimer(claudeGoal), false);
  assert.equal(goalState.goalDurationSeconds(claudeGoal, baseMs + 100_000), 12);
});

/* ==================== 10. 工具函数去重 & 核心视觉/安全静态契约守卫 ==================== */

test("唯一真源复用（format.js / file-reference.js / quotes/model.js / file-mentions.js）与源码静态守卫", () => {
  // 1) 验证 file-reference.js 相对/绝对路径识别与纯文件名拒绝
  assert.ok(fileRefMod.localFileReference("src/app.ts:42"));
  assert.equal(fileRefMod.localFileReference("README.md"), null);
  assert.equal(fileRefMod.localFileReference("github.com/org/repo/README.md"), null);

  // 2) 验证 quotes/model.js 与 file-mentions.js 去重唯一真源
  assert.equal(quotesModelMod.isMentionOwnedByWorkspaceQuotes("src/app.ts", [{ kind: "workspaceFile", path: "src/app.ts" }], ""), true);
  assert.equal(fileMentionsMod.isMentionOwnedByInlineFileMentions("src/app.ts", "请看 @src/app.ts 这行", ""), true);

  const DUPLICATE_HELPER_NAME_RE = /^(?:formatDuration|localFileReference|formatByteSize)/;
  const hasDuplicateHelperDef = program =>
    findAstNodes(program, node => {
      if (node.type === "FunctionDeclaration" && node.id?.name) return DUPLICATE_HELPER_NAME_RE.test(node.id.name);
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        DUPLICATE_HELPER_NAME_RE.test(node.id.name) &&
        (node.init?.type === "ArrowFunctionExpression" || node.init?.type === "FunctionExpression")
      ) {
        return true;
      }
      return false;
    }).length > 0;
  const hasDangerousInnerHtmlAttr = program =>
    findAstNodes(program, node => node.type === "JSXAttribute" && jsxNameOf(node.name) === "dangerouslySetInnerHTML").length > 0;

  // 3) W-28：ElicitationFormCard 零原生 date / datetime-local，强制使用 DateTimePicker（AST 检验实际代码）
  const elicitationAst = parseTsxFile(path.join(CONV_DIR, "ElicitationFormCard.tsx"));
  assert.ok(findJsxOpenings(elicitationAst.program, "DateTimePicker").length > 0, "ElicitationFormCard 必须复用 DateTimePicker");
  const nativeDateInputs = findJsxOpenings(elicitationAst.program, "input").filter(opening => {
    const typeText = getJsxStaticAttrText(opening, "type");
    return typeText === "date" || typeText === "datetime-local";
  });
  assert.equal(nativeDateInputs.length, 0, "严禁使用原生 input type=date 或 datetime-local");
  const hasNativeDateString = findAstNodes(elicitationAst.program, n => n.type === "Literal" && n.value === "datetime-local").length > 0;
  assert.equal(hasNativeDateString, false, "严禁使用原生 datetime-local");
  assert.equal(hasDangerousInnerHtmlAttr(elicitationAst.program), false);

  // 4) OPT-023：QuestionDeckCard 与 QuestionDeckParts 均不得存在独立「取消自动推进」暂停按钮（oxc 去注释后检验实际代码）
  for (const name of ["QuestionDeckCard.tsx", "QuestionDeckParts.tsx"]) {
    const code = stripCommentsWithOxc(readSource(CONV_DIR, name), name);
    assert.equal(code.includes("cancel-auto-advance"), false, `${name} 禁止独立的取消自动推进暂停按钮`);
    assert.equal(code.includes("取消自动推进"), false, `${name} 禁止独立的取消自动推进暂停文案`);
  }

  // 5) ActivityGroup 与 TranscriptEventLine 直接复用 assets/harness/format.js，无手写格式化副本
  const activityAst = parseTsxFile(path.join(CONV_DIR, "ActivityGroup.tsx"));
  assert.ok(
    getImportSources(activityAst.program).some(src => src.endsWith("assets/harness/format.js")),
    "ActivityGroup 必须直接导入 assets/harness/format.js",
  );
  assert.ok(findCalls(activityAst.program, "formatDurationMs").length > 0, "ActivityGroup 必须复用 formatDurationMs");
  const eventLineAst = parseTsxFile(path.join(CONV_DIR, "TranscriptEventLine.tsx"));
  const eventLineImportsOrReexportsFormat =
    getImportSources(eventLineAst.program).some(src => src.endsWith("assets/harness/format.js")) ||
    eventLineAst.program.body.some(st => st.type === "ExportNamedDeclaration" && String(st.source?.value || "").endsWith("assets/harness/format.js"));
  assert.equal(eventLineImportsOrReexportsFormat, true, "TranscriptEventLine 必须直接复用 assets/harness/format.js");

  // 6) ConversationPane 明确默认排除 Antigravity Fork（仅 item.canForkTurn === true 时允许），且全部会话正文组件零 dangerouslySetInnerHTML、零手写重复工具
  const convPaneAst = parseTsxFile(path.join(CONV_DIR, "ConversationPane.tsx"));
  const forkSupportedDecl = findAstNodes(
    convPaneAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "forkSupported",
  )[0];
  assert.ok(forkSupportedDecl, "ConversationPane 必须声明 forkSupported 门控");
  const forkCond = findAstNodes(forkSupportedDecl.init, n => n.type === "ConditionalExpression")[0];
  assert.ok(forkCond, "forkSupported 须按 pane.backend 分支门控 Fork 能力");
  assert.equal(forkCond.test?.type, "BinaryExpression");
  assert.equal(getMemberPath(forkCond.test.left), "pane.backend");
  assert.equal(unwrapTsExpr(forkCond.test.right)?.value, "codex");
  assert.equal(forkCond.alternate?.type, "LogicalExpression", "非 codex 分支须显式收紧 Antigravity Fork 条件");
  assert.equal(forkCond.alternate.operator, "&&");
  assert.equal(unwrapTsExpr(forkCond.alternate.left?.right)?.value, "antigravity");
  assert.equal(forkCond.alternate.right?.type, "BinaryExpression");
  assert.equal(forkCond.alternate.right.operator, "===");
  assert.equal(getMemberPath(forkCond.alternate.right.left), "item.canForkTurn");
  assert.equal(unwrapTsExpr(forkCond.alternate.right.right)?.value, true, "Antigravity 默认排除 Fork（仅 canForkTurn === true 放行）");

  for (const name of [
    "ConversationPane.tsx",
    "ConversationMessageRow.tsx",
    "UserMessageLayers.tsx",
    "GoalBannerCard.tsx",
    "TranscriptEventLine.tsx",
    "QuestionDeckCard.tsx",
    "QuestionDeckParts.tsx",
    "UserMessageNavRail.tsx",
    "UserMessageNavPreview.tsx",
    "ApprovalDock.tsx",
    "MediaLightbox.tsx",
    "MessageEditInline.tsx",
    "MessageItemViews.tsx",
    "ActivityGroup.tsx",
  ]) {
    const ast = parseTsxFile(path.join(CONV_DIR, name));
    assert.equal(hasDangerousInnerHtmlAttr(ast.program), false, `${name} 不得包含 dangerouslySetInnerHTML`);
    assert.equal(hasDuplicateHelperDef(ast.program), false, `${name} 不得重复实现 format.js/file-reference.js（含函数声明与箭头函数）`);
  }

  // 7) 核对 engines/virtual 无重复 format.js / file-reference.js 实现，且无 dangerouslySetInnerHTML
  for (const name of ["VirtualizedTranscript.tsx", "scrollAnchor.ts", "VirtualizedSidebarList.tsx", "sidebarTree.ts"]) {
    const ast = parseTsxFile(path.join(VIRTUAL_DIR, name));
    assert.equal(hasDangerousInnerHtmlAttr(ast.program), false, `${name} 不得包含 dangerouslySetInnerHTML`);
    assert.equal(hasDuplicateHelperDef(ast.program), false, `${name} 不得重复实现 format.js/file-reference.js（含函数声明与箭头函数）`);
  }

  // 8) 核对 core/object-capabilities 与 action-guards 导出完好（ARCH-003 / ARCH-005 单源门禁保底）
  assert.equal(typeof objectCapsMod.describeMessageObject, "function");
  assert.equal(typeof actionGuardsMod.canForkOrRewind, "function");
  const agyBlockedGuard = actionGuardsMod.canForkOrRewind({
    thread: { id: "t-agy", backend: "antigravity" },
    threadId: "t-agy",
    connected: true,
    readOnly: false,
    hasThread: true,
    supportsFork: true,
    hasForkTarget: true,
    running: true,
  });
  assert.equal(agyBlockedGuard.allowed, false, "运行中的 Antigravity 会话必须禁止 Fork");
});

/* ==================== 11. WindowedTranscript 窗口切片、LRU 与增量分组契约 ==================== */

test("WindowedTranscript 窗口控制器：短会话零 spacer、200/2000 轮高度守恒、Pin 保护、DETACHED 与增量分组", () => {
  const wc = windowedProto.createWindowedTranscriptController({ maxHeightCacheSize: 3 });

  // 1) 短会话 <= 18 轮不虚拟化、零 spacer
  const shortTurns = Array.from({ length: 18 }, (_, i) => ({ id: `t-${i}` }));
  const shortSlice = wc.computeVisibleWindow({ turns: shortTurns, viewportTop: 0, viewportHeight: 600 });
  assert.equal(shortSlice.virtualized, false);
  assert.equal(shortSlice.topGapPx, 0);
  assert.equal(shortSlice.bottomGapPx, 0);

  // 2) 长会话 200 轮与 2000 轮：高度守恒且连续窗口轮次不超 maxRenderTurns
  const long200 = Array.from({ length: 200 }, (_, i) => ({ id: `t-${i}` }));
  const slice200 = wc.computeVisibleWindow({ turns: long200, viewportTop: 12000, viewportHeight: 800, maxRenderTurns: 30 });
  assert.equal(slice200.virtualized, true);
  assert.ok(slice200.windowTurnIds.length <= 30, "受 maxRenderTurns=30 软上限约束");
  assert.equal(slice200.topGapPx + slice200.renderedHeightPx + slice200.bottomGapPx, slice200.totalHeightPx);

  const long2000 = Array.from({ length: 2000 }, (_, i) => ({ id: `t-${i}` }));
  const slice2000 = wc.computeVisibleWindow({ turns: long2000, viewportTop: 240000, viewportHeight: 900, maxRenderTurns: 40 });
  assert.equal(slice2000.virtualized, true);
  assert.ok(slice2000.windowTurnIds.length <= 40, "2000 轮会话窗口也必须受 maxRenderTurns 约束");
  assert.equal(slice2000.topGapPx + slice2000.renderedHeightPx + slice2000.bottomGapPx, slice2000.totalHeightPx);

  // 3) 离屏 Pin 保护绝不卸载且高度守恒
  wc.pinTurn("t-5");
  wc.pinTurn("t-195");
  const pinnedSlice = wc.computeVisibleWindow({ turns: long200, viewportTop: 15000, viewportHeight: 600 });
  assert.equal(pinnedSlice.visibleTurnIds.includes("t-5"), true);
  assert.equal(pinnedSlice.visibleTurnIds.includes("t-195"), true);
  assert.equal(pinnedSlice.topGapPx + pinnedSlice.renderedHeightPx + pinnedSlice.bottomGapPx, pinnedSlice.totalHeightPx);
  wc.unpinTurn("t-5");
  wc.unpinTurn("t-195");

  // 4) LIVE_TAIL <-> DETACHED 双模式边界
  wc.enterDetachedWindow({ anchorTurnId: "t-50", anchorTurnSeq: 50, hasOlder: true, hasNewer: true, totalTurns: 200 });
  assert.equal(wc.getSnapshot().mode, windowedProto.WINDOW_MODES.DETACHED);
  assert.equal(wc.getSnapshot().anchorTurnId, "t-50");
  assert.equal(wc.getSnapshot().hasNewer, true);
  wc.returnToLiveTail({ olderCursor: "cur-tail", hasOlder: true });
  assert.equal(wc.getSnapshot().mode, windowedProto.WINDOW_MODES.LIVE_TAIL);
  assert.equal(wc.getSnapshot().anchorTurnId, null);
  assert.equal(wc.getSnapshot().hasNewer, false);

  // 5) heightByTurnId LRU 容量上限回收与非法高度防御
  wc.setMeasuredHeight("h-bad", 0);
  wc.setMeasuredHeight("h-neg", -20);
  wc.setMeasuredHeight("h-nan", Number.NaN);
  assert.equal(wc.getTurnHeight("h-bad"), windowedProto.DEFAULT_ESTIMATED_TURN_HEIGHT);
  wc.setMeasuredHeight("h-1", 100);
  wc.setMeasuredHeight("h-2", 200);
  wc.setMeasuredHeight("h-3", 300);
  wc.setMeasuredHeight("h-1", 105); // 重新写入刷新 h-1 活跃度至队尾
  wc.setMeasuredHeight("h-4", 400); // 超出 maxHeightCacheSize=3，淘汰最旧的 h-2
  assert.equal(wc.getTurnHeight("h-1"), 105);
  assert.equal(wc.getTurnHeight("h-2"), windowedProto.DEFAULT_ESTIMATED_TURN_HEIGHT);
  assert.equal(wc.getTurnHeight("h-4"), 400);

  // 6) distanceFromBottomPx 往返与安全钳位
  const dist = windowedProto.computeDistanceFromBottomPx(3000, 2100, 600);
  assert.equal(dist, 300);
  assert.equal(windowedProto.restoreScrollTopFromBottom(3200, 600, dist), 2300);
  assert.equal(windowedProto.restoreScrollTopFromBottom(500, 600, 300), 0);

  // 7) groupNavigationEntries 增量引用复用，且 loaded/itemId/userPreview 变更时失效生成新分组
  const entries = Array.from({ length: 65 }, (_, i) => ({
    key: `k-${i}`,
    ordinal: i + 1,
    turnId: `t-${i}`,
    itemId: `m-${i}`,
    userPreview: `问题 ${i}`,
    loaded: i > 0,
  }));
  const g1 = windowedProto.groupNavigationEntries(entries, { groupSize: 64 });
  const g2 = windowedProto.groupNavigationEntries(
    [...entries, { key: "k-65", ordinal: 66, turnId: "t-65", itemId: "m-65", userPreview: "问题 65", loaded: true }],
    { groupSize: 64, prevGroups: g1 },
  );
  assert.equal(g2[0], g1[0], "未变化分组必须原位复用对象引用");
  const updatedFirst = entries.map((e, i) => (i === 0 ? { ...e, loaded: true } : e));
  const g3 = windowedProto.groupNavigationEntries(updatedFirst, { groupSize: 64, prevGroups: g1 });
  assert.notEqual(g3[0], g1[0], "条目 loaded 状态变更后不得误复用旧分组");

  // 8) collectSelectionPinnedTurnIds 跨轮正向/反向选区全覆盖 + 折叠光标返回空
  const container = {
    children: [],
    contains(n) {
      let cur = n;
      while (cur) {
        if (cur === container) return true;
        cur = cur.parentElement;
      }
      return false;
    },
  };
  const makeTurnEl = id => {
    const turnEl = { dataset: { turnId: id }, parentElement: container };
    const textNode = { nodeType: 3, parentElement: turnEl };
    turnEl.textNode = textNode;
    container.children.push(turnEl);
    return turnEl;
  };
  const el0 = makeTurnEl("t-0");
  const el1 = makeTurnEl("t-1");
  const el2 = makeTurnEl("t-2");
  const forwardSel = windowedProto.collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: el0.textNode, focusNode: el2.textNode }, container);
  assert.deepEqual([...forwardSel], ["t-0", "t-1", "t-2"]);
  const reverseSel = windowedProto.collectSelectionPinnedTurnIds({ isCollapsed: false, anchorNode: el2.textNode, focusNode: el0.textNode }, container);
  assert.deepEqual([...reverseSel], ["t-0", "t-1", "t-2"]);
  const collapsedSel = windowedProto.collectSelectionPinnedTurnIds({ isCollapsed: true, anchorNode: el1.textNode, focusNode: el1.textNode }, container);
  assert.equal(collapsedSel.size, 0);
});

/* ==================== 12. SessionModel 生命周期、租约引用计数、队列快照仲裁与订阅异常隔离 ==================== */

test("SessionModel 生命周期（持久 vs 临时侧边过期）、租约计数、队列版本门控与订阅异常隔离", () => {
  // 1) 持久侧边收到 sideIdleReleased 不误判过期；临时侧边进入只读过期态但保留历史可读
  const persistentLc = sessionModelProto.createSessionLifecycleState({ ephemeral: false });
  const persistentAfterIdle = sessionModelProto.reduceSessionLifecycle(persistentLc, {
    type: "SIDE_IDLE_RELEASED",
    ephemeral: false,
  });
  assert.equal(sessionModelProto.isSessionExpired(persistentAfterIdle.state), false);

  const ephemeralLc = sessionModelProto.createSessionLifecycleState({ ephemeral: true });
  const ephemeralAfterIdle = sessionModelProto.reduceSessionLifecycle(ephemeralLc, {
    type: "SIDE_IDLE_RELEASED",
    ephemeral: true,
  });
  assert.equal(sessionModelProto.isSessionExpired(ephemeralAfterIdle.state), true);
  assert.equal(sessionModelProto.canSessionReadHistory(ephemeralAfterIdle.state), true);
  assert.equal(sessionModelProto.canSessionAcceptEvents(ephemeralAfterIdle.state), false);

  // 2) 租约引用计数：多面板共享同一线程，单面板卸载不误释另一面板租约
  sessionModelProto.acquireSessionLease("scope-1", "t-shared", "pane-A");
  sessionModelProto.acquireSessionLease("scope-1", "t-shared", "pane-B");
  assert.equal(sessionModelProto.getSessionLeaseCount("scope-1", "t-shared"), 2);
  sessionModelProto.releaseSessionLease("scope-1", "t-shared", "pane-B");
  assert.equal(sessionModelProto.getSessionLeaseCount("scope-1", "t-shared"), 1);
  sessionModelProto.releaseSessionLease("scope-1", "t-shared", "pane-A");
  assert.equal(sessionModelProto.getSessionLeaseCount("scope-1", "t-shared"), 0);

  // 3) subscribeSessionStore 异常隔离并写入诊断错误
  sessionModelProto.clearSessionSubscriberErrors();
  const received = [];
  const unsubBad = sessionModelProto.subscribeSessionStore("scope-1", "t-pub", "owner-bad", () => {
    throw new TypeError("subscriber boom");
  });
  const unsubGood = sessionModelProto.subscribeSessionStore("scope-1", "t-pub", "owner-good", info => {
    received.push(info.reason);
  });
  try {
    sessionModelProto.publishSessionStoreUpdate("scope-1", "t-pub", "owner-src", "sync-meta");
    assert.deepEqual(received, ["sync-meta"]);
    assert.ok(sessionModelProto.getSessionSubscriberErrors().length >= 1);
  } finally {
    unsubBad();
    unsubGood();
    sessionModelProto.clearSessionSubscriberErrors();
  }

  // 4) applyPaneQueueSnapshotOrReload 权威与非权威版本门控
  let applied = 0;
  let reloaded = 0;
  const mockTarget = {
    state: { queueVersion: 5 },
    applyQueueSnapshot: () => {
      applied += 1;
      return { applied: true, needsReload: false };
    },
    reloadQueue: async () => {
      reloaded += 1;
    },
  };
  const needsReloadUnversioned = sessionModelProto.applyPaneQueueSnapshotOrReload(
    mockTarget,
    "t-q",
    { queuedMessages: [{ id: "q1" }] },
    { authoritative: false, readVersion: 2 },
  );
  assert.equal(applied, 0, "非权威无版本失配快照不得覆写高版本队列");
  assert.equal(needsReloadUnversioned, true);
  assert.equal(reloaded, 1);

  const needsReloadAuth = sessionModelProto.applyPaneQueueSnapshotOrReload(
    mockTarget,
    "t-q",
    { queuedMessages: [{ id: "q-auth" }], queueEpoch: "ep-1", queueRevision: 6 },
    { authoritative: true, readVersion: 5 },
  );
  assert.equal(applied, 1, "权威高版本快照应立即覆盖生效");
  assert.equal(needsReloadAuth, false);

  // 跨 epoch 迟到非权威快照必须拒收并要求权威重读；权威新 epoch 切盘并作废旧 epoch；作废 epoch 后续快照忽略
  const staleCrossEpoch = sessionModelProto.evaluateQueueSnapshot({
    currentVersion: { queueEpoch: "ep-live", queueRevision: 5 },
    snapshot: { queueEpoch: "ep-old", queueRevision: 9 },
    authoritative: false,
  });
  assert.equal(staleCrossEpoch.decision, "needsReload");

  const authCrossEpoch = sessionModelProto.evaluateQueueSnapshot({
    currentVersion: { queueEpoch: "ep-live", queueRevision: 5 },
    snapshot: { queueEpoch: "ep-next", queueRevision: 1 },
    authoritative: true,
    readVersion: 5,
    currentQueueVersion: 5,
  });
  assert.equal(authCrossEpoch.decision, "apply");
  assert.equal(authCrossEpoch.retireEpoch, "ep-live");

  const retiredEpochLate = sessionModelProto.evaluateQueueSnapshot({
    currentVersion: { queueEpoch: "ep-next", queueRevision: 1 },
    retiredEpochs: new Set(["ep-live"]),
    snapshot: { queueEpoch: "ep-live", queueRevision: 99 },
    authoritative: false,
  });
  assert.equal(retiredEpochLate.decision, "ignore");
});

/* ==================== 13. UIP-0149 / UIP-0153~0156 / UIP-0294：菜单图标尺寸、媒体条单行横向滚动与灯箱文件名还原 ==================== */

test("UIP-0156 / UIP-0294：projectTurnsToTranscript 与 deriveMediaFileName 从非内联源路径提取文件名，内联资源回退「图片附件」", () => {
  assert.equal(viewProjectors.deriveMediaFileName("C:\\Users\\junes\\.elves\\desktop-input-files\\abc\\image.png"), "image.png");
  assert.equal(viewProjectors.deriveMediaFileName("/api/desktop/input-files/abc/0/photo.webp?v=1#hash"), "photo.webp");
  assert.equal(viewProjectors.deriveMediaFileName("inline:a05ef84877b54810"), undefined);
  assert.equal(viewProjectors.deriveMediaFileName("data:image/png;base64,iVBORw0KGgo="), undefined);

  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "turn-media-1",
      items: [
        {
          id: "u-media-1",
          type: "userMessage",
          text: "看看这几张图",
          remoteImages: [
            {
              source: "C:\\Users\\junes\\.elves\\desktop-input-files\\req-1\\0\\image.png",
              url: "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa",
              mime: "image/png",
            },
            {
              source: "inline:f32e10b87e82489b",
              url: "/api/images/bbbbbbbbbbbbbbbbbbbbbbbb",
              mime: "image/png",
            },
            {
              source: "/tmp/ignored.png",
              name: "custom-label.jpg",
              url: "/api/images/cccccccccccccccccccccccc",
              mime: "image/jpeg",
            },
          ],
          remoteVideos: [
            {
              source: "E:\\clips\\demo.mp4",
              url: "/api/videos/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              poster: "/api/videos/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/poster",
              mime: "video/mp4",
            },
          ],
        },
      ],
    },
  ]);

  assert.equal(projected.length, 1);
  const media = projected[0].media ?? [];
  assert.equal(media.length, 4);
  assert.equal(media[0].alt, "image.png", "本地路径图片缺少 name/alt 时须按基线提取末尾文件名 image.png（UIP-0156、UIP-0294）");
  assert.equal(media[0].name, "image.png");
  assert.equal(media[1].alt, "图片附件", "inline: 内联资源 ID 不得作为面向用户的文件名");
  assert.equal(media[1].name, undefined);
  assert.equal(media[2].alt, "custom-label.jpg", "显式 name 应优先于 source 提取值");
  assert.equal(media[3].alt, "demo.mp4", "远程视频缺少 name 时也应从 source 提取文件名");
});

test("UIP-0149 / UIP-0153~0156 / UIP-0294：菜单分支图标 13px、用户媒体条单行横向滚动与灯箱兜底对齐 v0.1.3 基线（含手机分支与 2026-12-22 去悬停高亮）", () => {
  // UIP-0149：助手回复 ⋯ 更多菜单「分支到新聊天」图标 13px×13px；菜单宽度按用户要求调整为 180px（2026-12-23）
  const userLayersAst = parseTsxFile(path.join(CONV_DIR, "UserMessageLayers.tsx"));
  const forkEntryObj = findAstNodes(userLayersAst.program, node => {
    if (node.type !== "ObjectExpression") return false;
    const idProp = getObjProp(node, "id");
    return unwrapTsExpr(idProp?.value)?.value === "fork-turn";
  })[0];
  assert.ok(forkEntryObj, "应能定位 UserMessageLayers.tsx 中的 fork-turn 菜单项");
  const forkIconProp = getObjProp(forkEntryObj, "icon");
  const forkIconOpen = findJsxOpenings(forkIconProp?.value, "Icon")[0];
  assert.ok(forkIconOpen, "fork-turn 菜单项必须渲染 Icon");
  assert.equal(getJsxStaticAttrText(forkIconOpen, "name"), "gitBranch", "分支图标须为 gitBranch");
  assert.equal(getJsxStaticAttrText(forkIconOpen, "size"), "13px", "分支图标须对齐基线 13px×13px（UIP-0149）");
  const forkPopoverOpen = findJsxOpenings(userLayersAst.program, "PopoverMenu")[0];
  assert.ok(forkPopoverOpen, "应能定位助手回复 ⋯ PopoverMenu");
  assert.equal(unwrapTsExpr(getJsxAttr(forkPopoverOpen, "menuWidth")?.value?.expression)?.value, 180, "助手回复 ⋯「分支到新聊天」菜单宽度须为 180px");

  // UIP-0153 / UIP-0154 / UIP-0155：.user-attachments 单行横向滚动、主轴 flow-start 与横向裁剪
  const mediaLightboxAst = parseTsxFile(path.join(CONV_DIR, "MediaLightbox.tsx"));
  const stripOpen = findJsxOpenings(mediaLightboxAst.program, (_, op) => getJsxStaticAttrText(op, "data-role") === "message-media-strip")[0];
  assert.ok(stripOpen, "应能定位 .user-attachments 容器节点");
  const stripClasses = getJsxClassTokens(stripOpen);
  assert.equal(stripClasses.has("flex-nowrap"), true, ".user-attachments 须恢复 flex-nowrap（UIP-0153）");
  assert.equal(stripClasses.has("flex-wrap"), false, ".user-attachments 不得使用 flex-wrap（UIP-0153）");
  assert.equal(stripClasses.has("justify-start"), true, ".user-attachments 须恢复 justify-start（UIP-0154）");
  assert.equal(stripClasses.has("justify-end"), false, ".user-attachments 不得使用 justify-end（UIP-0154）");
  assert.equal(stripClasses.has("overflow-x-auto"), true, ".user-attachments 须恢复 overflow-x-auto（UIP-0155）");
  assert.equal(stripClasses.has("overflow-y-hidden"), true, ".user-attachments 须恢复 overflow-y-hidden（UIP-0155）");
  assert.equal(stripClasses.has("overscroll-x-contain"), true, ".user-attachments 须保留 overscroll-x-contain");
  // 用户要求（2026-12-22，commit 2b5449877）：已发送图片缩略图已去除 hover 透明度变化，仅保留手型光标与键盘焦点环
  const hasImageHoverOpacity = findJsxOpenings(mediaLightboxAst.program).some(op => {
    const tokens = getJsxClassTokens(op);
    return tokens.has("transition-opacity") && tokens.has("hover:opacity-90");
  });
  assert.equal(hasImageHoverOpacity, false, "用户要求（2026-12-22，commit 2b5449877）：已发送图片缩略图已去除 hover 透明度变化，仅保留手型光标与键盘焦点环");
  const videoNameOpen = findJsxOpenings(mediaLightboxAst.program, (_, op) => getJsxClassTokens(op).has("message-video-name"))[0];
  assert.ok(videoNameOpen, "应能定位 .message-video-name 节点");
  assert.equal(getJsxClassTokens(videoNameOpen).has("max-[760px]:px-1.5"), true, "手机端 <=760px 视频卡片文件名左右内边距须收紧为 6px（style.css:2418）");

  // UIP-0154：ConversationMessageRow 不得向 MessageMediaStrip 传入 justify-end 覆盖主轴对齐
  const rowAst = parseTsxFile(path.join(CONV_DIR, "ConversationMessageRow.tsx"));
  const mediaStripOpen = findJsxOpenings(rowAst.program, "MessageMediaStrip")[0];
  assert.ok(mediaStripOpen, "应能定位 ConversationMessageRow.tsx 中的 MessageMediaStrip 调用");
  assert.equal(
    getJsxClassTokens(mediaStripOpen).has("justify-end"),
    false,
    "ConversationMessageRow 不得传 justify-end 覆盖 .user-attachments 的 flow-start（UIP-0154）",
  );

  // UIP-0156 / UIP-0294：SharedImageLightbox 保留三处基线兜底，不提前以「图片预览」覆盖无 alt 时的「图片」与「附件」
  const sharedLightboxAst = parseTsxFile(path.join(MEDIA_DIR, "SharedImageLightbox.tsx"));
  const hardCodedDefaultAlt = findAstNodes(
    sharedLightboxAst.program,
    n => n.type === "AssignmentPattern" && n.left?.type === "Identifier" && n.left.name === "alt" && unwrapTsExpr(n.right)?.value === "图片预览",
  );
  assert.equal(hardCodedDefaultAlt.length, 0, "SharedImageLightbox 参数不得把 alt 默认写死为「图片预览」");
  const dialogOpen = findJsxOpenings(sharedLightboxAst.program, "dialog")[0];
  const ariaLabelExpr = unwrapTsExpr(getJsxAttr(dialogOpen, "aria-label")?.value?.expression);
  assert.equal(ariaLabelExpr?.type, "LogicalExpression");
  assert.equal(ariaLabelExpr.operator, "||");
  assert.equal(getMemberPath(ariaLabelExpr.left), "normalizedAlt");
  assert.equal(unwrapTsExpr(ariaLabelExpr.right)?.value, "图片预览");
  const displayAltDecl = findAstNodes(
    sharedLightboxAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "displayAlt",
  )[0];
  const displayAltInit = unwrapTsExpr(displayAltDecl?.init);
  assert.equal(displayAltInit?.type, "LogicalExpression");
  assert.equal(getMemberPath(displayAltInit.left), "normalizedAlt");
  assert.equal(unwrapTsExpr(displayAltInit.right)?.value, "图片");
  const captionTextDecl = findAstNodes(
    sharedLightboxAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "captionText",
  )[0];
  const captionHasAttachmentFallback =
    findAstNodes(
      captionTextDecl?.init,
      n => n.type === "LogicalExpression" && n.operator === "||" && getMemberPath(n.left) === "normalizedAlt" && unwrapTsExpr(n.right)?.value === "附件",
    ).length > 0;
  assert.equal(captionHasAttachmentFallback, true, "SharedImageLightbox captionText 在无 alt 时须兜底为「附件」");
});

/* ==================== LPK-recovery-01（LP-0289 / LP-0522 / LP-0261 / LP-0019 / LP-0140 / LP-0844 / LP-0845 / LP-0613） ==================== */

const WORKSPACE_DIR = path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace");
const RUNTIME_DIR = path.join(WORKSPACE_DIR, "runtime");

function createTestSessionStore(initial = {}) {
  let state = {
    connected: true,
    transportConnected: true,
    readOnly: false,
    deviceId: "",
    authScope: "",
    selectedThreadId: null,
    sidebar: null,
    instances: [],
    ...initial,
  };
  const listeners = new Set();
  const setState = patch => {
    const next = typeof patch === "function" ? patch(state) : patch;
    state = { ...state, ...next };
    for (const fn of listeners) fn(state);
  };
  state.syncFromCoreState = patch => setState(patch);
  return {
    getState: () => state,
    setState,
    subscribe: fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

test("[LP-0289] 历史编辑提交前跨刷新持久化待确认回执与修改文字，刷新后自动恢复轮询且不覆盖普通草稿（搬自 06-sidebar-prompt-queue-receipts:5620）", async () => {
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  assert.equal(typeof receiptMod.PENDING_RECEIPTS_STORAGE_KEY_PREFIX, "string", "receiptStore 须导出跨刷新持久化键前缀 PENDING_RECEIPTS_STORAGE_KEY_PREFIX");

  const persistStorage = createMemoryStorage();
  const draftMem = new Map();
  const draftBacking = {
    get: k => (draftMem.has(k) ? draftMem.get(k) : null),
    set: (k, v) => void draftMem.set(k, v),
    remove: k => void draftMem.delete(k),
  };

  const receiptStore1 = receiptMod.createReceiptStore({ storage: persistStorage });
  const liveStore1 = liveMod.createThreadLiveStore();
  const sessionStore1 = createTestSessionStore({ deviceId: "dev-289", authScope: "scope-289", selectedThreadId: "main" });

  let resolveEditPost = null;
  const transport1 = {
    requestJson: async reqPath => {
      if (reqPath === "/api/action/editMessage") {
        return new Promise(resolve => {
          resolveEditPost = resolve;
        });
      }
      return { ok: true };
    },
    getAuthScope: () => "scope-289",
    randomId: () => "rec-edit-289",
  };

  const composer1 = composerMod.createComposerController({
    transport: transport1,
    receiptStore: receiptStore1,
    liveStore: liveStore1,
    sessionStore: sessionStore1,
    draftBacking,
  });
  await composer1.saveDraft("main", {
    text: "普通输入框原有草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });

  const conv1 = convMod.createConversationController({
    transport: transport1,
    receiptStore: receiptStore1,
    liveStore: liveStore1,
    sessionStore: sessionStore1,
    paneKind: "main",
    initialThreadId: "main",
  });

  const editSubmission = conv1.submitMessageEdit({
    threadId: "main",
    turnId: "old-turn",
    messageId: "old-message",
    prompt: "修改后的历史问题",
    historyHead: "native-head",
    clientUserMessageId: "edited-client",
  });
  await new Promise(r => setTimeout(r, 0));

  // 旧用例 5637-5641 逐条对应：持久化记录保存修改文字与 clientUserMessageId、不覆盖普通草稿、可沿用草稿恢复
  const pendingBeforeRefresh = receiptStore1.getState().getPendingForTarget("main", receiptMod.buildReceiptTargetKey({ threadId: "main" }));
  assert.equal(pendingBeforeRefresh?.draft?.text, "修改后的历史问题");
  assert.equal(pendingBeforeRefresh?.editPayload?.clientUserMessageId, "edited-client");
  assert.equal(receiptMod.isOrdinaryInputPendingRecord(pendingBeforeRefresh), true, "失败后的编辑文字可沿用草稿恢复");
  const ordinaryDraft = await composer1.loadDraft("main");
  assert.equal(ordinaryDraft?.text, "普通输入框原有草稿", "编辑不能覆盖原有普通草稿");

  const storedKeys = [];
  for (let i = 0; i < persistStorage.length; i += 1) {
    const k = persistStorage.key(i);
    if (k?.startsWith(receiptMod.PENDING_RECEIPTS_STORAGE_KEY_PREFIX)) storedKeys.push(k);
  }
  assert.ok(storedKeys.length >= 1, "setPending 必须将待确认编辑回执跨刷新持久化到存储");

  // 模拟页面刷新：新建独立 Store 实例，恢复持久化 pending 并发起 /api/receipts/:id 核对
  const receiptStore2 = receiptMod.createReceiptStore({ storage: persistStorage });
  assert.equal(typeof receiptStore2.getState().hydratePersistedPending, "function", "receiptStore 须暴露 hydratePersistedPending");
  const hydratedCount = receiptStore2.getState().hydratePersistedPending("scope-289");
  assert.equal(hydratedCount, 1, "刷新后须从存储恢复 1 条未结案待确认回执");
  const hydratedPending = receiptStore2.getState().getPendingForTarget("main", receiptMod.buildReceiptTargetKey({ threadId: "main" }));
  assert.equal(hydratedPending?.state, "unknown", "刷新后在途 sending 须转为 unknown 以便立即核对回执");
  assert.equal(hydratedPending?.draft?.text, "修改后的历史问题");
  assert.equal(hydratedPending?.editPayload?.clientUserMessageId, "edited-client");

  const polledUrls = [];
  const transport2 = {
    requestJson: async reqPath => {
      polledUrls.push(reqPath);
      return { state: "failed", result: { ok: false, message: "历史已回退，编辑未送达" } };
    },
    getAuthScope: () => "scope-289",
    randomId: () => "rec-2",
  };
  const composer2 = composerMod.createComposerController({
    transport: transport2,
    receiptStore: receiptStore2,
    liveStore: liveMod.createThreadLiveStore(),
    sessionStore: sessionStore1,
    draftBacking,
  });
  let recoveryEvents = 0;
  assert.equal(typeof composer2.subscribeFailedRecoveries, "function", "composerController 须暴露 subscribeFailedRecoveries 实时驱动恢复横幅");
  const unsub = composer2.subscribeFailedRecoveries(() => {
    recoveryEvents += 1;
  });
  await composer2.recoverPendingSends(async () => {});
  unsub();

  assert.equal(polledUrls.length, 1, "刷新重连后必须自动轮询原回执");
  assert.match(polledUrls[0], /\/api\/receipts\//);
  assert.ok(recoveryEvents >= 1, "写入失败恢复记录后必须通知 UI 订阅者");
  const recoveries = await composer2.listFailedRecoveries("main");
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].action, "editMessage");
  assert.equal(recoveries[0].draft.text, "修改后的历史问题");
  assert.equal((await composer2.loadDraft("main"))?.text, "普通输入框原有草稿", "核对失败后仍不得覆盖普通草稿");

  const rootSrc = readSource(WORKSPACE_DIR, "WorkspaceRootApp.tsx");
  const runtimeSrc = readSource(RUNTIME_DIR, "useWorkspaceRuntime.ts");
  assert.match(rootSrc, /listFailedRecoveries/, "WorkspaceRootApp 必须调用 listFailedRecoveries 加载失败恢复记录");
  assert.match(runtimeSrc, /hydratePersistedPending/, "useWorkspaceRuntime 必须在连接/恢复路径调用 hydratePersistedPending");

  resolveEditPost?.({ state: "completed", result: { ok: true, threadId: "main", deliveryState: "accepted" } });
  await editSubmission;
});

test("[LP-0522] 失败输入恢复横幅文案、恢复输入/覆盖确认/忽略与 queue-edit-ended 过滤", async () => {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const uiHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");

  assert.equal(typeof composerMod.describeFailedRecoveryBanner, "function", "须导出 describeFailedRecoveryBanner");
  assert.equal(typeof composerMod.canRestoreFailedRecovery, "function", "须导出 canRestoreFailedRecovery");

  // 1) 四种非 W1 文案精确还原 + queue-edit-ended 过滤
  assert.equal(composerMod.describeFailedRecoveryBanner({ action: "editMessage" }, true), "上次历史编辑未完成，修改文字已保留；恢复后请核对当前历史和原附件。");
  assert.equal(
    composerMod.describeFailedRecoveryBanner({ action: "editMessage" }, false),
    "上次历史编辑未完成，修改文字已保留；清空当前输入后可恢复，当前草稿不会被覆盖。",
  );
  assert.equal(composerMod.describeFailedRecoveryBanner({ action: "sendMessage" }, true), "上次发送失败，原文字、Skill 和图片已保留，可恢复到输入框。");
  assert.equal(
    composerMod.describeFailedRecoveryBanner({ action: "sendMessage" }, false),
    "上次发送失败，原输入已保留；清空当前输入后可恢复，当前内容不会被覆盖。",
  );
  assert.equal(composerMod.describeFailedRecoveryBanner({ action: "sendMessage", recoveryReason: "queue-edit-ended" }, true), null);

  // 2) ComposerBanners.tsx 经 AST 校验真实接入失败恢复横幅（「恢复输入」「忽略」及无障碍文案）
  const bannersAst = parseTsxFile(path.join(CONV_DIR, "ComposerBanners.tsx"));
  assert.ok(findCalls(bannersAst.program, "describeFailedRecoveryBanner").length > 0, "ComposerBanners 须调用 describeFailedRecoveryBanner 渲染恢复文案");
  const bannerAriaLabels = new Set(
    findJsxOpenings(bannersAst.program)
      .map(op => getJsxStaticAttrText(op, "aria-label"))
      .filter(Boolean),
  );
  assert.equal(bannerAriaLabels.has("恢复保留的输入，不会自动发送"), true, "恢复输入按钮须带无障碍文案");
  assert.equal(bannerAriaLabels.has("丢弃保留的恢复草稿"), true, "忽略按钮须带无障碍文案");

  // 3) 恢复输入流程：主会话非空禁覆盖、侧边会话非空弹「覆盖当前草稿」确认、sessionRecovery 保留至发送成功
  const confirmCalls = [];
  uiHooks.registerProtocolUiHooks({
    confirmAction: async (title, body, confirmLabel, danger) => {
      confirmCalls.push({ title, body, confirmLabel, danger });
      return confirmCalls.length === 1 ? false : true;
    },
  });

  const mem = new Map();
  const ss = createMemoryStorage();
  const sessionStore = createTestSessionStore({ deviceId: "dev-522", authScope: "scope-522" });
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async () => ({ state: "completed", result: { ok: true, threadId: "t-522", deliveryState: "accepted" } }),
      getAuthScope: () => "scope-522",
      randomId: () => "id-522",
    },
    receiptStore: receiptMod.createReceiptStore(),
    liveStore: liveMod.createThreadLiveStore(),
    sessionStore,
    draftBacking: {
      get: k => (mem.has(k) ? mem.get(k) : null),
      set: (k, v) => void mem.set(k, v),
      remove: k => void mem.delete(k),
    },
    sessionStorage: ss,
  });
  assert.equal(typeof composer.restoreFailedRecoveryToDraft, "function", "composerController 须暴露 restoreFailedRecoveryToDraft");

  const rec = {
    id: "fail-522",
    key: "t-522",
    scope: "scope-522",
    action: "sendMessage",
    createdAtMs: Date.now(),
    draft: { text: "失败旧草稿", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
  };
  const currentDraft = {
    text: "当前新草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };

  // 主会话非空草稿时不可覆盖
  const mainBlocked = await composer.restoreFailedRecoveryToDraft({
    record: rec,
    currentDraft,
    allowCreating: true,
    onApplyDraft: () => {},
  });
  assert.equal(mainBlocked.status, "blocked_non_empty");
  assert.equal(confirmCalls.length, 0);

  // 侧边会话非空草稿：首次取消不覆盖，二次确认后覆盖并删除恢复记录
  const sideCancelled = await composer.restoreFailedRecoveryToDraft({
    record: rec,
    currentDraft,
    allowCreating: false,
    onApplyDraft: () => {},
  });
  assert.equal(sideCancelled.status, "cancelled");
  assert.equal(confirmCalls[0].title, "覆盖当前草稿");
  assert.equal(confirmCalls[0].body, "恢复上次失败的输入将替换当前输入框内容，是否继续？");
  assert.equal(confirmCalls[0].confirmLabel, "恢复输入");
  assert.equal(confirmCalls[0].danger, true);

  let appliedText = "";
  const sideRestored = await composer.restoreFailedRecoveryToDraft({
    record: rec,
    currentDraft,
    allowCreating: false,
    onApplyDraft: d => {
      appliedText = d.text;
    },
  });
  assert.equal(sideRestored.status, "restored");
  assert.equal(appliedText, "失败旧草稿");

  // sessionRecovery 恢复后继续保留直至发送成功
  const sessionRec = { ...rec, id: "sess-rec-522", sessionRecovery: true };
  ss.setItem(
    "elves-failed-inputs",
    JSON.stringify([
      {
        id: "sess-rec-522",
        key: "t-522",
        action: "send",
        deviceId: "dev-522",
        recoveryScope: "scope-522",
        sessionRecovery: true,
        draft: sessionRec.draft,
      },
    ]),
  );
  await composer.restoreFailedRecoveryToDraft({
    record: sessionRec,
    currentDraft: { ...currentDraft, text: "" },
    allowCreating: true,
    onApplyDraft: () => {},
  });
  assert.equal(
    (await composer.listFailedRecoveries("t-522")).some(item => item.id === "sess-rec-522"),
    true,
    "sessionRecovery 恢复到输入框后须继续保留直至成功发送",
  );

  // 4) 侧边会话模块经 AST 校验接入失败输入恢复横幅（listFailedRecoveries + restoreFailedRecoveryToDraft + failed_recovery）
  const sideAsts = ["SideSessionView.tsx", "SideSessionViewParts.tsx", "SideSessionViewHooks.tsx"].map(name =>
    parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader", name)),
  );
  assert.equal(
    sideAsts.some(ast => findCalls(ast.program, p => Boolean(p?.endsWith("listFailedRecoveries"))).length > 0),
    true,
    "侧边会话必须订阅并加载 composer.listFailedRecoveries 渲染失败恢复横幅",
  );
  assert.equal(
    sideAsts.some(ast => findCalls(ast.program, p => Boolean(p?.endsWith("restoreFailedRecoveryToDraft"))).length > 0),
    true,
    "侧边会话恢复输入必须走 composer.restoreFailedRecoveryToDraft（含覆盖当前草稿确认）",
  );
  assert.equal(
    sideAsts.some(ast => findAstNodes(ast.program, n => n.type === "Literal" && n.value === "failed_recovery").length > 0),
    true,
    "侧边会话必须将失败输入恢复条目拼入 pendingReceipts 渲染 [data-role=failed-recovery-row]",
  );
});

test("[LP-0561] remote/resync 携带 recoveryCurrent 遇 503 sessionStoreSyncing 必须写入 historyError 与 historyErrorCode 而非早退吞错", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const live = liveMod.createThreadLiveStore();
  const receipt = receiptMod.createReceiptStore();
  const sessionStore = createTestSessionStore({ deviceId: "dev-561", authScope: "scope-561" });
  const tid = "lpv-561-unit";
  live.getState().ingestTurnsPatch(tid, {
    mode: "replace",
    turns: [{ id: "t-1", status: "completed", items: [{ id: "u-1", type: "userMessage", text: "hi" }] }],
  });
  const conv = convMod.createConversationController({
    transport: {
      requestJson: async reqPath => {
        if (reqPath === "/api/read/thread") {
          return { ok: true, thread: { id: tid, backend: "codex", status: { type: "idle" }, turns: [] } };
        }
        if (reqPath === "/api/read/history") {
          throw Object.assign(new Error("会话索引同步中"), { code: 503, errorCode: "sessionStoreSyncing", notSubmitted: true });
        }
        return { ok: true };
      },
      getAuthScope: () => "scope-561",
    },
    threadLiveStore: live,
    receiptStore: receipt,
    sessionStore,
    paneKind: "main",
    paneId: "main-561",
    initialThreadId: tid,
  });
  try {
    const out = await conv.reloadThread(tid, { recoveryCurrent: () => true });
    assert.equal(out.reason, "session_store_syncing", "recoveryCurrent 分支遇 503 sessionStoreSyncing 不得被 !Array.isArray(data) 早退吞掉");
    const slice = live.getState().byThreadId[tid];
    assert.equal(slice?.historyErrorCode, "sessionStoreSyncing");
    assert.equal(slice?.historyError, "会话索引同步中");
  } finally {
    conv.dispose();
  }
});

test("[LP-0261] P2-8 主会话（allowCreating: true）非空草稿时失败输入恢复横幅同样开放忽略入口且不清空草稿（搬自 cross-device-recovery-audit:450）", async () => {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  assert.equal(typeof composerMod.canRestoreFailedRecovery, "function", "须导出 canRestoreFailedRecovery");

  const mem = new Map();
  const removedRecoveryIds = [];
  const draftBacking = {
    get: k => (mem.has(k) ? mem.get(k) : null),
    set: (k, v) => void mem.set(k, v),
    remove: k => void mem.delete(k),
  };
  const sessionStore = createTestSessionStore({ deviceId: "dev-1", authScope: "scope-1" });
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async () => ({ state: "failed", result: { ok: false, message: "发送失败" } }),
      getAuthScope: () => "scope-1",
      randomId: () => "fail-1",
    },
    receiptStore: receiptMod.createReceiptStore(),
    liveStore: liveMod.createThreadLiveStore(),
    sessionStore,
    draftBacking,
  });

  await composer.saveDraft("t-1", {
    text: "用户已开始写新草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  const failed = await composer.submitMessage({
    creating: false,
    threadId: "t-1",
    backend: "codex",
    draft: { text: "失败旧稿" },
  });
  assert.equal(failed.status, "failed");
  const listBefore = await composer.listFailedRecoveries("t-1");
  assert.equal(listBefore.length, 1);

  const rec = listBefore[0];
  const canRestore = composerMod.canRestoreFailedRecovery({
    allowCreating: true,
    isComposerEmpty: false,
    readOnly: false,
    sending: false,
    stopping: false,
    busy: false,
    hasPending: false,
    editing: false,
    restoring: false,
  });
  assert.equal(canRestore, false, "主会话存在新草稿时「恢复输入」必须禁用");

  // 忽略操作无需清空新草稿即可丢弃恢复记录并通知订阅刷新
  let notified = 0;
  const unsub = composer.subscribeFailedRecoveries(() => {
    notified += 1;
  });
  removedRecoveryIds.push(rec.id);
  await composer.removeFailedRecovery(rec.id);
  unsub();

  assert.deepEqual(removedRecoveryIds, [rec.id]);
  assert.ok(notified >= 1, "点击忽略后须即时通知重绘移除恢复横幅");
  assert.equal((await composer.listFailedRecoveries("t-1")).length, 0);
  assert.equal((await composer.loadDraft("t-1"))?.text, "用户已开始写新草稿", "点击忽略不得清空当前新草稿");

  const bannersSrc = readSource(CONV_DIR, "ComposerBanners.tsx");
  assert.match(bannersSrc, /data-role="failed-recovery-row"/, "ComposerBanners 必须渲染失败恢复横幅行");
  assert.match(bannersSrc, />\s*恢复输入\s*</, "恢复横幅必须渲染「恢复输入」按钮");
  assert.match(bannersSrc, />\s*忽略\s*</, "主会话恢复横幅必须同样渲染「忽略」按钮");
});

test("[LP-0019] host-hooks 生产总装登记全部 3 个宿主回调（notice、syncNoticeOwner、confirmAction）且切会话自动收起失效通知", async () => {
  const uiHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  const runtimeSrc = readSource(RUNTIME_DIR, "useWorkspaceRuntime.ts");
  const rootSrc = readSource(WORKSPACE_DIR, "WorkspaceRootApp.tsx");

  // 1) 长期契约：生产唯一总装位置 useWorkspaceRuntime.ts 必须登记全部 3 个 ProtocolUiHooks 且无空函数
  assert.match(runtimeSrc, /registerProtocolUiHooks\s*\(/, "useWorkspaceRuntime.ts 必须调用 registerProtocolUiHooks");
  for (const hookName of ["notice", "syncNoticeOwner", "confirmAction"]) {
    assert.match(
      runtimeSrc,
      new RegExp(`registerProtocolUiHooks\\([\\s\\S]*?\\b${hookName}\\b`),
      `useWorkspaceRuntime.ts 登记 registerProtocolUiHooks 必须包含 ${hookName}`,
    );
  }
  assert.equal(typeof uiHooks.createWorkspaceProtocolUiHostHooks, "function", "host-hooks.ts 须导出 createWorkspaceProtocolUiHostHooks 供生产总装复用");
  assert.equal(typeof uiHooks.getRegisteredProtocolUiHookNames, "function", "host-hooks.ts 须导出 getRegisteredProtocolUiHookNames 长期守卫");
  assert.match(rootSrc, /syncNoticeOwner\s*\(/, "WorkspaceRootApp 切会话时须触发 syncNoticeOwner 收起失效通知");

  // 2) 真实行为验证：notice 归属校验 + syncNoticeOwner 淡出收起 + confirmAction 桥接与防重入
  const shown = [];
  const dismissed = [];
  const closedOverlays = [];
  let seq = 0;
  let confirmResolver = null;
  const hostHooks = uiHooks.createWorkspaceProtocolUiHostHooks({
    showNotice: (msg, isError) => {
      const id = `toast-${++seq}`;
      shown.push({ id, msg, isError });
      return id;
    },
    dismissNotice: id => dismissed.push(id),
    closeOverlays: reason => closedOverlays.push(reason),
    confirmAction: (title, body, confirmLabel, danger, kind) =>
      new Promise(resolve => {
        confirmResolver = { title, body, confirmLabel, danger, kind, resolve };
      }),
  });
  uiHooks.registerProtocolUiHooks(hostHooks);
  assert.deepEqual([...uiHooks.getRegisteredProtocolUiHookNames()].sort(), ["confirmAction", "notice", "syncNoticeOwner"]);

  let ownerAlive = false;
  uiHooks.notice("归属已失效的通知", false, () => ownerAlive);
  assert.equal(shown.length, 0, "canShow 返回 false 时不得展示通知");

  ownerAlive = true;
  uiHooks.notice("会话 A 提示", true, () => ownerAlive);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].isError, true);

  ownerAlive = false;
  uiHooks.syncNoticeOwner();
  assert.deepEqual(dismissed, ["toast-1"], "syncNoticeOwner 校验归属失效时必须调用 dismissNotice 收起通知");

  const p1 = uiHooks.confirmAction("解除压缩锁定", "请先检查本机原生会话。", "已核对，解除锁定", true, "compaction-unlock");
  assert.equal(closedOverlays.length, 1, "打开确认弹窗前须关闭现有 popup/浮层");
  assert.equal(confirmResolver?.danger, true);
  assert.equal(confirmResolver?.confirmLabel, "已核对，解除锁定");
  // 重入并发保护（对齐 ui/dialog.js:368）
  assert.equal(await uiHooks.confirmAction("二次弹窗", "重入", "确认", false), false, "已有未决确认弹窗时二次重入须返回 false");
  confirmResolver.resolve(true);
  assert.equal(await p1, true, "确认后须返回 true");
});

test("[LP-0140] 07-ownership-deletion-send-recovery 6 项回归：confirmAction 方案 A、Claude 目录信任、永久删除与分页接替/沉淀/未确认过滤", async () => {
  const uiHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");

  // 1) C2-0634：confirmAction 方案 A（danger/info 语义槽、右上角关闭、默认聚焦取消）
  const rootSrc = readSource(WORKSPACE_DIR, "WorkspaceRootApp.tsx");
  assert.match(rootSrc, /kind:\s*"protocol"/, "WorkspaceRootApp 必须接入通用 protocol ConfirmDialog 承载 confirmAction");
  assert.equal(typeof uiHooks.resolveConfirmDialogTone, "function", "host-hooks 须导出 resolveConfirmDialogTone 映射 danger/info 语义槽");
  assert.equal(uiHooks.resolveConfirmDialogTone(true), "danger");
  assert.equal(uiHooks.resolveConfirmDialogTone(false), "info");

  // 2) C2-0635：Claude 和 Antigravity 删除须由新服务声明 nativePermanentDeletion 能力且提交 permanent: true
  for (const target of [
    { id: "claude-0192b123-4567-7890-abcd-ef0123456789", title: "Claude 删除目标" },
    { id: "antigravity-delete-target", title: "AGY 删除目标" },
  ]) {
    const reqs = [];
    const notices = [];
    const oldSvcSidebar = sidebarMod.createSidebarController({
      transport: {
        request: async (p, init) => {
          reqs.push({ p, body: init?.body });
          return { ok: true };
        },
        getDeviceId: () => "dev-old",
      },
      getCapabilities: () => ({ nativePermanentDeletion: false }),
      onNotice: (message, isError) => notices.push({ message, isError }),
    });
    await assert.rejects(() => oldSvcSidebar.deleteThread(target), /更新 Elves/);
    assert.equal(reqs.length, 0);

    const newReqs = [];
    const newSvcSidebar = sidebarMod.createSidebarController({
      transport: {
        request: async (p, init) => ({ ok: true, p, body: init?.body }),
        action: async (name, body) => {
          newReqs.push({ name, body });
          return { ok: true, deleted: true, permanent: true, threadId: body.threadId, message: "会话已永久删除" };
        },
        getDeviceId: () => "dev-new",
      },
      getCapabilities: () => ({ nativePermanentDeletion: true }),
      onNotice: (message, isError) => notices.push({ message, isError }),
    });
    const newRes = await newSvcSidebar.deleteThread(target, { requireStorage: false });
    assert.equal(newRes?.nextState, "deleted");
    assert.equal(newReqs[0].name, "deleteThread");
    assert.equal(newReqs[0].body.permanent, true);
    assert.match(notices.at(-1).message, /会话已永久删除/);
  }

  // 3) C2-0661：Claude 目录信任单点准入（乐观直发 create：已信任单次完成；未信任返 409 CLAUDE_PROJECT_UNTRUSTED 弹窗确认轮换幂等键重发；取消不二次派发）
  for (const trustState of ["trusted", "confirm", "cancel"]) {
    const calls = [];
    uiHooks.registerProtocolUiHooks({
      confirmAction: async (title, message, action, danger, kind) => {
        calls.push({ title, message, action, danger, kind });
        return trustState === "confirm";
      },
    });
    const sessionStore = createTestSessionStore({ deviceId: "dev-trust", authScope: "scope-trust" });
    const composer = composerMod.createComposerController({
      transport: {
        requestJson: async (p, body, opts) => {
          calls.push({ path: p, payload: body, idempotencyKey: opts?.idempotencyKey });
          if (p === "/api/action/create" && trustState !== "trusted" && body?.trustProject !== true) {
            return {
              requestId: opts?.idempotencyKey ?? "trust-id",
              state: "failed",
              result: {
                ok: false,
                code: 409,
                notSent: true,
                errorCode: "CLAUDE_PROJECT_UNTRUSTED",
                instanceId: "claude:fixture",
                instanceLabel: "Claude · 测试",
                trustPath: "/project",
              },
            };
          }
          return {
            requestId: opts?.idempotencyKey ?? "trust-id",
            state: "completed",
            result: { ok: true, threadId: "claude-new-1", deliveryState: "accepted" },
          };
        },
        getAuthScope: () => "scope-trust",
        randomId: () => "trust-id",
      },
      receiptStore: receiptMod.createReceiptStore(),
      liveStore: liveMod.createThreadLiveStore(),
      sessionStore,
    });
    const out = await composer.submitMessage({
      creating: true,
      backend: "claude",
      instanceId: "claude:fixture",
      projectId: "project",
      requireClaudeProjectTrust: true,
      draft: { text: "原消息" },
    });
    assert.equal(calls[0].path, "/api/action/create", "新建发送必须乐观直发 /api/action/create，不发前置 /api/read/projectTrust");
    assert.equal(calls[0].payload.trustProject, undefined);
    assert.equal(calls[0].payload.expectedProjectPath, undefined);
    assert.equal(calls[0].payload.prompt, "原消息");
    if (trustState === "trusted") {
      assert.equal(out.status, "completed");
      assert.equal(calls.length, 1, "已信任目录仅需 1 次请求直达");
    } else if (trustState === "confirm") {
      assert.equal(out.status, "completed");
      assert.match(calls[1].message, /Claude · 测试/);
      assert.match(calls[1].message, /\/project/);
      assert.equal(calls[1].action, "信任并继续");
      assert.equal(calls[2].path, "/api/action/create");
      assert.equal(calls[2].payload.trustProject, true);
      assert.equal(calls[2].payload.expectedProjectPath, "/project");
      assert.equal(calls[2].payload.prompt, "原消息");
      assert.equal(calls[2].payload.clientUserMessageId, calls[0].payload.clientUserMessageId, "重试必须保持同一 clientUserMessageId");
      assert.notEqual(calls[2].idempotencyKey, calls[0].idempotencyKey, "载荷摘要变化后重试必须轮换新的幂等 receiptId");
    } else {
      assert.equal(out.status, "cancelled");
      assert.equal(calls.length, 2, "取消信任时不得发送带 trustProject 的创建重试请求");
    }
  }

  // 4) C2-0674：分页补回输入只按稳定身份接替，不合并同文新消息或确认未送达输入
  const prevSession = stateMod.session;
  stateMod.setSession({ device: { id: "dev-140" } });
  try {
    for (const confirmed of [false, true]) {
      sentDisplay.sentMessageDisplays.clear();
      const payload = { threadId: "main", clientUserMessageId: "new-client", prompt: "继续" };
      const oldTurns = [
        {
          id: "old-turn",
          status: "completed",
          items: [
            { id: "old", type: "userMessage", clientId: "old-client", remoteHistoryContext: true, content: [{ type: "text", text: payload.prompt }] },
            { id: "old-final", type: "agentMessage", text: "上一轮已完成" },
          ],
        },
      ];
      sentDisplay.rememberSendDisplay(payload);
      if (confirmed) sentDisplay.confirmSendDisplay(payload, { ok: true, threadId: "main", deliveryState: "accepted" });
      const displayed = sentDisplay.withSentMessageDisplays(oldTurns, "main");
      const userMsgs = displayed.flatMap(t => t.items.filter(it => it.type === "userMessage"));
      assert.deepEqual(
        Array.from(userMsgs, item => item.clientId),
        confirmed ? ["old-client", "new-client"] : ["old-client"],
      );
      assert.equal([...sentDisplay.sentMessageDisplays.values()][0].confirmed, confirmed);
    }

    // 5) C2-0678：切换会话清空旧轮次后沉淀之前已接替的成功记录
    sentDisplay.sentMessageDisplays.clear();
    sentDisplay.confirmSendDisplay(
      { threadId: "main", clientUserMessageId: "settled-c1", prompt: "已接替旧消息" },
      { ok: true, threadId: "main", clientUserMessageId: "settled-c1", deliveryState: "accepted", turnId: "t-old" },
    );
    sentDisplay.withSentMessageDisplays(
      [
        {
          id: "t-old",
          status: "completed",
          items: [{ id: "u-old", type: "userMessage", clientId: "settled-c1", content: [{ type: "text", text: "已接替旧消息" }] }],
        },
      ],
      "main",
    );
    sentDisplay.confirmSendDisplay(
      { threadId: "main", clientUserMessageId: "pending-c2", prompt: "尚未同步成功消息" },
      { ok: true, threadId: "main", deliveryState: "accepted" },
    );
    sentDisplay.settleSentMessageDisplays("main");
    const afterSwitch = sentDisplay.withSentMessageDisplays(
      [
        {
          id: "t-latest",
          status: "completed",
          items: [{ id: "u-latest", type: "userMessage", clientId: "latest-c", content: [{ type: "text", text: "最近一轮" }] }],
        },
      ],
      "main",
    );
    const idsAfterSwitch = afterSwitch.flatMap(t => t.items.filter(it => it.type === "userMessage").map(it => it.clientId));
    assert.deepEqual(idsAfterSwitch, ["latest-c", "pending-c2"], "切换清空后已接替旧消息必须沉淀，未见原生正文的仍保留");

    // 6) C2-0682：真实渲染入口过滤未确认占位，已确认正文在后续渲染保留，显式回退后清除（0 -> 1 -> 0）
    const store = receiptMod.createReceiptStore();
    const unconfirmedRec = store.getState().recordConfirmedMessage("main", {
      clientMessageId: "pending-only",
      threadId: "main",
      status: "sending",
      text: "尚未成功",
    });
    assert.equal(unconfirmedRec, false);
    const r0 = store.getState().reconcileOwnerTurns("main", []);
    assert.equal(r0.turns.flatMap(t => t.items).length, 0);

    store.getState().recordConfirmedMessage("main", {
      clientMessageId: "confirmed-1",
      threadId: "main",
      status: "confirmed",
      text: "已确认消息",
    });
    const r1 = store.getState().reconcileOwnerTurns("main", []);
    assert.equal(r1.turns.flatMap(t => t.items).length, 1);

    const r2 = store.getState().reconcileOwnerTurns("main", [], { explicitRemovalIds: ["confirmed-1"] });
    assert.equal(r2.turns.flatMap(t => t.items).length, 0);
  } finally {
    sentDisplay.sentMessageDisplays.clear();
    stateMod.setSession(prevSession);
  }
});

test("[LP-0613] 主导航路由初始化与切换同步更新 protocol/core/state::setActiveRoute 且订阅异常隔离", async () => {
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const rootSrc = readSource(WORKSPACE_DIR, "WorkspaceRootApp.tsx");
  const appSrc = readSource(WORKSPACE_DIR, "WorkspaceApp.tsx");

  assert.match(
    rootSrc,
    /setActiveRoute\s+as\s+setCoreActiveRoute|from\s+"\.\.\/protocol\/core\/state"/,
    "WorkspaceRootApp 须导入 protocol/core/state::setActiveRoute",
  );
  assert.match(rootSrc, /setCoreActiveRoute\(/, "WorkspaceRootApp 路由初始化与切换必须同步调用 coreState.setActiveRoute");
  assert.match(appSrc, /setCoreActiveRoute\(/, "WorkspaceApp 安全路由收敛后也必须同步调用 coreState.setActiveRoute");

  // 验证 coreStateStore 单个订阅回调抛异常时隔离不中断其余订阅者（commit 19f0b7025 fix）
  const observed = [];
  const unsub1 = stateMod.coreStateStore.subscribe(() => {
    throw new Error("boom-subscriber");
  });
  const unsub2 = stateMod.coreStateStore.subscribe(next => {
    observed.push(next.activeRoute);
  });
  try {
    assert.throws(() => stateMod.setActiveRoute("settings", "test-lp-0613"), /boom-subscriber/);
    assert.throws(() => stateMod.setActiveRoute("remote-access", "test-lp-0613"), /boom-subscriber/);
    assert.throws(() => stateMod.setActiveRoute("sessions", "test-lp-0613"), /boom-subscriber/);
    assert.deepEqual(observed.slice(-3), ["settings", "remote-access", "sessions"]);
    assert.equal(stateMod.coreStateStore.getState().activeRoute, "sessions");
  } finally {
    unsub1();
    unsub2();
  }
});

test("[LP-0844] eventsBridge 生产总装传入 isFollowingMessages 与 onConversationNaming，滚离底部标未读且命名完成重载当前会话", async () => {
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const pacerMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");

  // 1) 生产总装守卫：useWorkspaceRuntime.ts 创建 eventsBridge 时必须传入 isFollowingMessages 与 onConversationNaming；WorkspaceRootApp 须接入 scrollAnchorRef 与 isFollowingMessages
  const runtimeSrc = readSource(RUNTIME_DIR, "useWorkspaceRuntime.ts");
  const rootSrc = readSource(WORKSPACE_DIR, "WorkspaceRootApp.tsx");
  assert.match(
    runtimeSrc,
    /createWorkspaceEventsBridge\(\{[\s\S]*?\bisFollowingMessages\s*:/,
    "useWorkspaceRuntime 必须在 createWorkspaceEventsBridge 中传入 isFollowingMessages",
  );
  assert.match(
    runtimeSrc,
    /createWorkspaceEventsBridge\(\{[\s\S]*?\bonConversationNaming\s*:/,
    "useWorkspaceRuntime 必须在 createWorkspaceEventsBridge 中传入 onConversationNaming",
  );
  assert.match(rootSrc, /isFollowingMessages\s*:/, "WorkspaceRootApp 必须向 runtimeUiBridge 注册 isFollowingMessages");
  assert.match(rootSrc, /scrollAnchorRef\s*:/, "WorkspaceRootApp 必须向 conversation 传入 scrollAnchorRef 读取 autoFollow");

  // 2) 真实行为验证：滚离底部标未读 + 自动命名完成触发目标会话重载
  const sessionStore = createTestSessionStore({
    selectedThreadId: "t-844",
    sidebar: { threads: [{ id: "t-844", title: "旧标题", hasUnreadTurn: false, unread: false }], pinned: [], projects: [] },
  });
  const threadLiveStore = liveMod.createThreadLiveStore();
  const receiptStore = receiptMod.createReceiptStore();
  threadLiveStore.getState().ingestThreadMeta("t-844", { id: "t-844", title: "旧标题", hasUnreadTurn: false });

  let following = false;
  const namingReloads = [];
  const sidebarRefreshes = [];
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore,
    receiptStore,
    streamPacerStore: pacerMod.createStreamPacerExternalStore(),
    isFollowingMessages: tid => (tid === "t-844" ? following : true),
    onScheduleSidebarRefresh: reason => sidebarRefreshes.push(reason),
    onConversationNaming: params => {
      if (params.state === "completed" && typeof params.threadId === "string") namingReloads.push(params.threadId);
    },
  });

  const readSummaryUnread = () => sessionStore.getState().sidebar.threads[0];
  const resetSummaryUnread = () =>
    sessionStore.setState({
      sidebar: { threads: [{ id: "t-844", title: "旧标题", hasUnreadTurn: false, unread: false }], pinned: [], projects: [] },
    });

  bridge.receive({ method: "turn/completed", params: { threadId: "t-844", turn: { id: "turn-1", status: "completed", items: [] } } });
  assert.equal(readSummaryUnread()?.hasUnreadTurn, true, "未跟随底部时 turn/completed 必须标未读");
  assert.equal(readSummaryUnread()?.unread, true);

  resetSummaryUnread();
  bridge.receive({ method: "thread/status/changed", params: { threadId: "t-844", status: { type: "idle" }, passiveSettled: true } });
  assert.equal(readSummaryUnread()?.hasUnreadTurn, true, "未跟随底部时 passiveSettled 必须标未读");
  assert.equal(readSummaryUnread()?.unread, true);

  following = true;
  resetSummaryUnread();
  bridge.receive({ method: "turn/completed", params: { threadId: "t-844", turn: { id: "turn-2", status: "completed", items: [] } } });
  assert.equal(readSummaryUnread()?.hasUnreadTurn, false, "跟随底部且可见时不标未读");

  bridge.receive({ method: "remote/conversationNaming", params: { threadId: "t-844", state: "completed", title: "自动生成的新标题" } });
  assert.deepEqual(namingReloads, ["t-844"], "自动命名完成必须触发目标会话重载");
  assert.equal(sidebarRefreshes.includes("remote/conversationNaming"), true);
});

test("[LP-0845] WorkspaceRootApp 透传 globalInputHooks 与 relatedHeader：全量快捷键/返回键仲裁及手机关联会话顶栏附加项", async () => {
  const globalInputMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellGlobalInputModel.ts");
  const rootAst = parseTsxFile(path.join(WORKSPACE_DIR, "WorkspaceRootApp.tsx"));
  const appOpening = findJsxOpenings(rootAst.program, "WorkspaceApp")[0];
  assert.ok(appOpening, "WorkspaceRootApp 必须渲染 WorkspaceApp");
  assert.ok(getJsxAttr(appOpening, "globalInputHooks")?.value, "WorkspaceRootApp 必须向 WorkspaceApp 传入 globalInputHooks");
  assert.ok(getJsxAttr(appOpening, "relatedHeader")?.value, "WorkspaceRootApp 必须向 WorkspaceApp 传入 relatedHeader");

  const { createServer } = await import("vite");
  const server = await createServer({
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    resolve: { alias: { "@elves/ui": path.join(REPO_ROOT, "packages/elves-ui/src/index.ts") } },
  });
  let createWorkspaceGlobalInputHooks;
  let resolveRelatedSessionHeaderState;
  try {
    const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    createWorkspaceGlobalInputHooks = rootMod.createWorkspaceGlobalInputHooks;
    resolveRelatedSessionHeaderState = rootMod.resolveRelatedSessionHeaderState;
  } finally {
    await server.close();
  }
  assert.equal(typeof createWorkspaceGlobalInputHooks, "function", "WorkspaceRootApp 必须导出 createWorkspaceGlobalInputHooks");
  assert.equal(typeof resolveRelatedSessionHeaderState, "function", "WorkspaceRootApp 必须导出 resolveRelatedSessionHeaderState");

  // 1) globalInputHooks 全量 8 组钩子接线验证
  const calls = [];
  const hooks = createWorkspaceGlobalInputHooks({
    creating: false,
    selectedThreadId: "t-main",
    readOnly: false,
    connected: true,
    createSidePending: false,
    onCreateSideThread: () => calls.push("create-side"),
    turns: [
      {
        id: "turn-cu",
        status: "inProgress",
        items: [{ id: "cu-1", type: "mcpToolCall", tool: "computer_use", status: "inProgress" }],
      },
    ],
    stopComputerUse: () => calls.push("stop-cu"),
    isQueueDragging: () => true,
    finishQueueDrag: () => calls.push("finish-drag"),
    isRelatedSessionOpen: () => true,
    returnToParentSession: () => calls.push("return-parent"),
    isSideCreationOpen: () => true,
    requestSideCreationBack: () => calls.push("side-creation-back"),
    dismissQuoteSelectionToolbar: () => {
      calls.push("dismiss-quote");
      return true;
    },
    onSyncMobileSubagentPopstate: state => calls.push(["popstate", state]),
    onPassiveRestoreFocus: () => calls.push("passive-focus"),
    closeTopReactOverlay: () => false,
    onError: msg => calls.push(["error", msg]),
  });

  // Ctrl+Alt+S 新建侧边
  let prevented = false;
  const handledSide = globalInputMod.dispatchShellCaptureKeydown(
    {
      code: "KeyS",
      key: "s",
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      getModifierState: () => false,
      preventDefault: () => {
        prevented = true;
      },
    },
    {
      ...hooks,
      isSessionsRoute: true,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
    },
  );
  assert.equal(handledSide, true);
  assert.equal(prevented, true);
  assert.ok(calls.includes("create-side"));

  // computer-use 活跃态判断与 Esc 仲裁
  assert.equal(hooks.isComputerUseRunning(), true, "活跃 computer_use 工具项必须识别为运行中");
  hooks.stopComputerUse();
  assert.ok(calls.includes("stop-cu"));

  // Android 返回键优先关闭选区引用浮层
  let backPrevented = false;
  const backRes = globalInputMod.dispatchShellNativeBack(
    {
      defaultPrevented: false,
      preventDefault: () => {
        backPrevented = true;
      },
    },
    {
      ...hooks,
      isSessionsRoute: true,
      mobileSidebarOpen: false,
      closeMobileSidebar: () => {},
    },
  );
  assert.equal(backRes.handled, true);
  assert.equal(backRes.reason, "quote-selection-toolbar");
  assert.equal(backPrevented, true);
  assert.ok(calls.includes("dismiss-quote"));

  hooks.onSyncMobileSubagentPopstate({ elvesSubagent: true });
  hooks.onPassiveRestoreFocus();
  assert.ok(calls.includes("passive-focus"));

  // 2) relatedHeader：侧边会话与只读子智能体整页顶栏附加项（UI-004 思考深度 / 只读徽章 / 返回）
  const normalHeader = resolveRelatedSessionHeaderState({
    creating: false,
    selectedThreadId: "t-main",
    thread: { id: "t-main", title: "普通主会话" },
    models: [],
    onBack: () => {},
  });
  assert.equal(normalHeader, null, "普通主会话不得渲染 relatedHeader");

  const subagentHeader = resolveRelatedSessionHeaderState({
    creating: false,
    selectedThreadId: "sub-1",
    thread: { id: "sub-1", viewKind: "subagent", parentThreadId: "t-main", model: "gpt-5.4", reasoningEffort: "high", readOnly: true },
    models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
    onBack: () => calls.push("header-back"),
  });
  assert.ok(subagentHeader);
  assert.equal(subagentHeader.kind, "subagent");
  assert.equal(subagentHeader.modelLabel, "GPT-5.4");
  assert.equal(subagentHeader.effortLabel, "高");
  assert.equal(subagentHeader.readOnly, true);

  const sideHeader = resolveRelatedSessionHeaderState({
    creating: false,
    selectedThreadId: "side-1",
    thread: { id: "side-1", viewKind: "side", parentThreadId: "t-main", model: "gpt-5.4", reasoningEffort: "medium", readOnly: false },
    models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
    onBack: () => calls.push("side-back"),
  });
  assert.ok(sideHeader);
  assert.equal(sideHeader.kind, "side");
  assert.equal(sideHeader.modelLabel, undefined, "侧边会话顶栏不得展示模型标签（对齐原基线 thread-display.js:49-53）");
  assert.equal(sideHeader.effortLabel, undefined, "侧边会话顶栏不得展示思考深度标签（对齐原基线 thread-display.js:49-53）");
  assert.equal(sideHeader.readOnly, false);
});

/* ==================== 10. LPK-live-store-01：LP-0091 & LP-0112 ==================== */

test("[LP-0091] 非主面板仅对明确终态/空闲状态触发轻量重读、指纹一致跳过 /api/read/history，且 503 sessionStoreSyncing 与 activity-state 注册/注销对齐基线（搬自 conversation-pane.test.mjs:488,2302,2466）", async () => {
  // 1) activity-state：支持动态注册与注销侧边面板活动映射表（搬自 conversation-pane.test.mjs:488）
  const sideActMap = new Map();
  assert.doesNotThrow(() => activityState.unregisterActivityMap(sideActMap));
  activityState.registerActivityMap(sideActMap);
  assert.doesNotThrow(() => activityState.registerActivityMap(sideActMap));
  assert.doesNotThrow(() => activityState.unregisterActivityMap(sideActMap));

  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  // 2) [P2-3] 非主面板仅对明确终态/空闲状态触发轻量重读，且历史指纹一致时跳过 /api/read/history（搬自 conversation-pane.test.mjs:2302）
  {
    const threadId = "side-p2-3-fp";
    const apiCalls = [];
    let serverFingerprint = {
      latestTurnId: "t1",
      turnCount: 1,
      latestTurnStatus: "completed",
      latestItemCount: 1,
      incompleteItemCount: 0,
      latestItemId: "a1",
    };
    let serverTurns = [
      {
        id: "t1",
        status: "completed",
        items: [{ id: "a1", type: "agentMessage", status: "completed", text: "首轮回复" }],
      },
    ];
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore({ localStorage: createMemoryStorage() });
    live.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", viewKind: "side", ephemeral: false, status: { type: "idle" } });
    live.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: [structuredClone(serverTurns[0])], totalTurns: 1, syncState: "live" });

    const ctrl = createConversationController({
      paneId: "side-p2-3",
      paneKind: "side",
      initialThreadId: threadId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "p2-3-dev",
        requestJson: async pathName => {
          apiCalls.push(pathName);
          if (pathName === "/api/read/thread") {
            return {
              thread: {
                id: threadId,
                backend: "codex",
                viewKind: "side",
                ephemeral: false,
                status: { type: "idle" },
                historyFingerprint: serverFingerprint,
              },
            };
          }
          if (pathName === "/api/read/history") {
            return { data: [...serverTurns].reverse(), nextCursor: null };
          }
          return { ok: true };
        },
      },
    });

    assert.equal(typeof ctrl.handlePaneEvent, "function", "ConversationController 必须提供 handlePaneEvent 处理非主面板终态轻量重读");
    // 2a) waiting / notLoaded / active / 缺失 status 不得触发任何重读
    for (const evt of [
      { method: "thread/status/changed", params: { threadId, status: { type: "waiting" } } },
      { method: "thread/status/changed", params: { threadId, status: { type: "notLoaded" } } },
      { method: "thread/status/changed", params: { threadId, status: { type: "active" } } },
      { method: "thread/status/changed", params: { threadId } },
    ]) {
      const pending = ctrl.handlePaneEvent(evt);
      assert.equal(pending, null, `非终态事件 ${JSON.stringify(evt.params.status)} 不得触发重读`);
    }
    assert.deepEqual(apiCalls, []);

    // 2b) idle 与 turn/completed 在 historyFingerprint 一致时只发 /api/read/thread，跳过 /api/read/history
    await ctrl.handlePaneEvent({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
    assert.deepEqual(apiCalls, ["/api/read/thread"], "指纹新鲜时应只查 /api/read/thread 而跳过 /api/read/history");

    apiCalls.length = 0;
    await ctrl.handlePaneEvent({ method: "turn/completed", params: { threadId, turn: { id: "t1", status: "completed" } } });
    assert.deepEqual(apiCalls, ["/api/read/thread"], "turn/completed 指纹新鲜时应跳过 /api/read/history");

    // 2c) historyFingerprint 变化时先查 /api/read/thread 再补读 /api/read/history 并合入 t2
    apiCalls.length = 0;
    serverTurns = [serverTurns[0], { id: "t2", status: "completed", items: [{ id: "a2", type: "agentMessage", status: "completed", text: "补拉回复" }] }];
    serverFingerprint = {
      latestTurnId: "t2",
      turnCount: 2,
      latestTurnStatus: "completed",
      latestItemCount: 1,
      incompleteItemCount: 0,
      latestItemId: "a2",
    };
    await ctrl.handlePaneEvent({ method: "thread/status/changed", params: { threadId, status: { type: "completed" } } });
    assert.deepEqual(apiCalls, ["/api/read/thread", "/api/read/history"], "指纹失配时必须补读 /api/read/history");
    assert.ok(
      live.getState().byThreadId[threadId]?.turns.some(t => t.id === "t2"),
      "补读后应合并新轮次 t2",
    );
    ctrl.dispose();
  }

  // 3) ARCH-R02: /api/read/history、/api/read/turnsAround、/api/read/hydrateOutput 返回 503 sessionStoreSyncing（搬自 conversation-pane.test.mjs:2466）
  {
    const threadId = "claude-r02-sync-test";
    const serverMsg = "会话记录正在同步中，请稍后重试";
    const makeSyncErr = () => Object.assign(new Error(serverMsg), { status: 503, errorCode: "sessionStoreSyncing", code: "sessionStoreSyncing" });
    let historyFail = 1;
    let aroundFail = 1;
    let hydrateFail = 1;
    let historyCalls = 0;
    let aroundCalls = 0;
    let hydrateCalls = 0;

    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore({ localStorage: createMemoryStorage() });
    const ctrl = createConversationController({
      paneId: "main-r02-sync",
      paneKind: "main",
      initialThreadId: threadId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async pathName => {
          if (pathName === "/api/read/thread") {
            return { thread: { id: threadId, backend: "claude", status: { type: "idle" } } };
          }
          if (pathName === "/api/read/history") {
            historyCalls += 1;
            if (historyFail > 0) {
              historyFail -= 1;
              throw makeSyncErr();
            }
            return {
              data: [
                {
                  id: "t-hist-1",
                  status: "completed",
                  items: [
                    { id: "a-1", type: "agentMessage", status: "completed", text: "同步后恢复的正文" },
                    {
                      id: "cmd-sync-1",
                      type: "commandExecution",
                      status: "completed",
                      command: "cargo test",
                      aggregatedOutput: { deferred: true, blobId: "blob-sync-1", byteLen: 128000, preview: "预览片段..." },
                    },
                  ],
                },
              ],
              nextCursor: null,
            };
          }
          if (pathName === "/api/read/turnsAround") {
            aroundCalls += 1;
            if (aroundFail > 0) {
              aroundFail -= 1;
              throw makeSyncErr();
            }
            return {
              ok: true,
              threadId,
              anchorTurnSeq: 2,
              totalTurns: 5,
              hasOlder: true,
              hasNewer: true,
              turns: [
                {
                  id: "t-around-2",
                  turnSeq: 2,
                  status: "completed",
                  items: [{ id: "u-2", type: "userMessage", content: [{ type: "text", text: "锚点消息" }] }],
                },
              ],
            };
          }
          if (pathName === "/api/read/hydrateOutput") {
            hydrateCalls += 1;
            if (hydrateFail > 0) {
              hydrateFail -= 1;
              throw makeSyncErr();
            }
            return { ok: true, threadId, blobId: "blob-sync-1", content: "完整工具输出正文（重试补水成功）" };
          }
          return { ok: true };
        },
      },
    });

    // 3a) /api/read/history 503 sessionStoreSyncing → 保留服务端中文消息与 errorCode，重试后恢复并清空错误
    const histFail = await ctrl.reloadThread(threadId);
    assert.equal(historyCalls, 1);
    assert.equal(histFail.ok, false);
    assert.equal(histFail.reason, "session_store_syncing");
    assert.equal(histFail.errorCode, "sessionStoreSyncing");
    assert.equal(histFail.message, serverMsg);
    assert.equal(histFail.retryable, true);
    assert.equal(live.getState().byThreadId[threadId]?.historyError, serverMsg);
    assert.equal(live.getState().byThreadId[threadId]?.historyErrorCode, "sessionStoreSyncing");

    const histOk = await ctrl.reloadThread(threadId);
    assert.equal(historyCalls, 2);
    assert.equal(histOk.ok, true);
    assert.equal(live.getState().byThreadId[threadId]?.historyError, "");
    assert.equal(live.getState().byThreadId[threadId]?.historyErrorCode, "");
    assert.ok(live.getState().byThreadId[threadId]?.turns.some(t => t.id === "t-hist-1"));

    // 3a-2) LP-0566：/api/read/history 普通 500 失败即使调用方吞错（如冷启动 swallow），也须写入 liveStore.historyError 与 transcriptChecking=false
    const err500Msg = "模拟首屏历史失败566";
    const err500Ctrl = createConversationController({
      paneId: "main-566",
      paneKind: "main",
      initialThreadId: "t-566-500",
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") return { thread: { id: "t-566-500", title: "首屏失败" } };
          if (reqPath === "/api/read/history") throw Object.assign(new Error(err500Msg), { status: 500, code: 500 });
          return { ok: true };
        },
      },
    });
    await err500Ctrl.reloadThread("t-566-500").catch(() => {});
    assert.equal(
      live.getState().byThreadId["t-566-500"]?.historyError,
      err500Msg,
      "reloadThread 遇 /api/read/history 500 失败须写入 liveStore.historyError，避免冷启动 swallow 后退回「此会话暂无消息。」",
    );
    assert.equal(
      live.getState().byThreadId["t-566-500"]?.thread?.title,
      "首屏失败",
      "reloadThread 遇 /api/read/history 500 时仍须保留已成功返回的 /api/read/thread 元数据",
    );
    assert.equal(live.getState().byThreadId["t-566-500"]?.transcriptChecking, false, "历史 500 失败后须清除 transcriptChecking");
    err500Ctrl.dispose();

    // 3a-3) 解耦 /api/read/thread 与 /api/read/history：详情 503 失败而并行历史成功时，须提交历史且不误写 historyError；
    //       skipHistory: true 时详情 503 失败同样不得给已有消息会话误写 historyError。
    const threadFailId = "t-decoupled-thread-503";
    let threadFailCalls = 0;
    const decoupledCtrl = createConversationController({
      paneId: "main-decoupled-503",
      paneKind: "main",
      initialThreadId: threadFailId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") {
            threadFailCalls += 1;
            throw Object.assign(new Error("详情接口临时 503"), { status: 503, code: 503 });
          }
          if (reqPath === "/api/read/history") {
            return {
              threadId: threadFailId,
              data: [{ id: "turn-decoupled-1", status: "completed", items: [{ id: "u-dec-1", type: "userMessage", text: "hi" }] }],
              nextCursor: null,
            };
          }
          return { ok: true };
        },
      },
    });
    await assert.rejects(() => decoupledCtrl.reloadThread(threadFailId), /详情接口临时 503/);
    assert.equal(threadFailCalls, 1);
    assert.equal(live.getState().byThreadId[threadFailId]?.historyError, "", "并行 /api/read/history 成功时，/api/read/thread 失败不得误写 historyError");
    assert.equal(live.getState().byThreadId[threadFailId]?.transcriptChecking, false);
    assert.ok(live.getState().byThreadId[threadFailId]?.turns.some(t => t.id === "turn-decoupled-1"));

    await assert.rejects(() => decoupledCtrl.reloadThread(threadFailId, { skipHistory: true }), /详情接口临时 503/);
    assert.equal(live.getState().byThreadId[threadFailId]?.historyError, "", "skipHistory: true 时 /api/read/thread 失败不得误写 historyError");
    decoupledCtrl.dispose();

    // 3a-4) 边界审核：
    //   - 侧边会话 /api/read/thread 404 unknown thread 进 THREAD_MISSING 后，不得继续提交并行 /api/read/history 200；
    //   - 侧边会话 /api/read/thread 200 但 /api/read/history 404 unknown thread 进 THREAD_MISSING 后，不得覆写已缺失会话的 thread 元数据；
    //   - 空正文主会话 /api/read/thread 返回异常载荷（thread 缺失）时，仍须写入 historyError 避免静默退回空态。
    const missingSideThread404 = "side-missing-thread-404";
    const side404Ctrl = createConversationController({
      paneId: "side-missing-404-a",
      paneKind: "side",
      initialThreadId: missingSideThread404,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") {
            throw Object.assign(new Error(`unknown thread: ${missingSideThread404}`), { status: 404, code: 404 });
          }
          if (reqPath === "/api/read/history") {
            return {
              threadId: missingSideThread404,
              data: [{ id: "turn-should-not-commit", status: "completed", items: [{ id: "u-no", type: "userMessage", text: "stale" }] }],
              nextCursor: null,
            };
          }
          return { ok: true };
        },
      },
    });
    await assert.rejects(() => side404Ctrl.reloadThread(missingSideThread404), /unknown thread/);
    assert.equal(side404Ctrl.getLifecycleState().availability, "missing");
    assert.equal(
      live.getState().byThreadId[missingSideThread404]?.turns?.length ?? 0,
      0,
      "/api/read/thread 404 触发 THREAD_MISSING 后不得再提交并行 /api/read/history 轮次",
    );
    side404Ctrl.dispose();

    const missingSideHist404 = "side-missing-hist-404";
    const sideHist404Ctrl = createConversationController({
      paneId: "side-missing-404-b",
      paneKind: "side",
      initialThreadId: missingSideHist404,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") return { thread: { id: missingSideHist404, title: "不应写入的标题" } };
          if (reqPath === "/api/read/history") {
            throw Object.assign(new Error(`unknown thread: ${missingSideHist404}`), { status: 404, code: 404 });
          }
          return { ok: true };
        },
      },
    });
    await assert.rejects(() => sideHist404Ctrl.reloadThread(missingSideHist404), /unknown thread/);
    assert.equal(sideHist404Ctrl.getLifecycleState().availability, "missing");
    assert.equal(
      live.getState().byThreadId[missingSideHist404]?.thread ?? null,
      null,
      "/api/read/history 404 触发 THREAD_MISSING 后不得再以 thread 响应覆写已缺失会话",
    );
    sideHist404Ctrl.dispose();

    const malformedId = "t-malformed-thread-empty";
    const malformedCtrl = createConversationController({
      paneId: "main-malformed",
      paneKind: "main",
      initialThreadId: malformedId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "r02-sync-dev",
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") return { thread: { id: "wrong-id" } };
          return { threadId: malformedId, data: [], nextCursor: null };
        },
      },
    });
    await assert.rejects(() => malformedCtrl.reloadThread(malformedId), /会话返回内容与当前会话不一致/);
    assert.equal(
      live.getState().byThreadId[malformedId]?.historyError,
      "会话返回内容与当前会话不一致",
      "空正文会话遇 /api/read/thread 身份异常时须保留 historyError 供重试",
    );
    assert.equal(live.getState().byThreadId[malformedId]?.transcriptChecking, false);
    malformedCtrl.dispose();

    // 3b) /api/read/turnsAround 503 sessionStoreSyncing → 结构化同步中结果，重试后成功
    const jumpFail = await ctrl.jumpToTurn(threadId, { turnSeq: 2 });
    assert.equal(aroundCalls, 1);
    assert.equal(jumpFail.ok, false);
    assert.equal(jumpFail.reason, "session_store_syncing");
    assert.equal(jumpFail.errorCode, "sessionStoreSyncing");
    assert.equal(jumpFail.message, serverMsg);
    assert.equal(jumpFail.retryable, true);

    const jumpOk = await ctrl.jumpToTurn(threadId, { turnSeq: 2 });
    assert.equal(aroundCalls, 2);
    assert.equal(jumpOk.ok, true);
    assert.equal(jumpOk.anchorTurnId, "t-around-2");

    // 3c) /api/read/hydrateOutput 503 sessionStoreSyncing → 保留服务端中文消息与错误码，重试后成功写回
    await ctrl.returnToLiveTail(threadId);
    await assert.rejects(
      () => ctrl.hydrateToolOutput(threadId, { blobId: "blob-sync-1", turnId: "t-hist-1", itemId: "cmd-sync-1" }),
      err => err?.message === serverMsg && err?.errorCode === "sessionStoreSyncing",
    );
    assert.equal(hydrateCalls, 1);
    const hydrateOk = await ctrl.hydrateToolOutput(threadId, { blobId: "blob-sync-1", turnId: "t-hist-1", itemId: "cmd-sync-1" });
    assert.equal(hydrateCalls, 2);
    assert.equal(hydrateOk.hydrated, true);
    assert.equal(hydrateOk.content, "完整工具输出正文（重试补水成功）");
    ctrl.dispose();
  }
});

test("[LP-0112] deferOutput 单/多字段不可变写回闭环与 DETACHED 无条件拦截已读/窗外流式事件（搬自 windowed-transcript.test.mjs:1587,2427）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  // 1) deferOutput onHydrate 生产写回闭环：单字段 commandExecution.aggregatedOutput + 多字段 fileChange + 切会话竞态丢弃 + 失败重试（搬自 windowed-transcript.test.mjs:1587）
  {
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore({ localStorage: createMemoryStorage() });
    const blobContent = "FULL_STDOUT_LINE_1\nFULL_STDOUT_LINE_2\n完成";
    const diffA = "@@ -1 +1 @@\n-oldA\n+newA";
    const patchB = "@@ -10 +10 @@\n-oldB\n+newB";
    let failRetryOnce = true;
    let releaseRace = null;
    const hydrateCalls = [];

    const ctrl = createConversationController({
      paneId: "main-hydrate",
      paneKind: "main",
      initialThreadId: "thread-a",
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "scope:dev-hydrate",
        requestJson: async (pathName, body) => {
          if (pathName === "/api/read/hydrateOutput") {
            hydrateCalls.push({ threadId: body.threadId, blobId: body.blobId });
            if (body.blobId === "blob-cmd-1") return { ok: true, blobId: body.blobId, content: blobContent };
            if (body.blobId === "blob-diff-0") return { ok: true, blobId: body.blobId, content: diffA };
            if (body.blobId === "blob-patch-1") return { ok: true, blobId: body.blobId, content: patchB };
            if (body.blobId === "blob-race") {
              return new Promise(resolve => {
                releaseRace = () => resolve({ ok: true, blobId: body.blobId, content: "STALE_SESSION_A_CONTENT" });
              });
            }
            if (body.blobId === "blob-retry") {
              if (failRetryOnce) {
                failRetryOnce = false;
                throw new Error("延迟输出文件暂时不可读");
              }
              return { ok: true, blobId: body.blobId, content: "RETRY_SUCCEEDED_CONTENT" };
            }
          }
          if (pathName === "/api/read/thread") return { thread: { id: body.threadId, title: "会话 B" } };
          if (pathName === "/api/read/history") return { data: [], nextCursor: null };
          return { ok: true };
        },
      },
    });

    // 1a) 单字段 commandExecution.aggregatedOutput（未显式传 field 时自动识别 deferred 存根属性并不可变写回）
    const originalCmdItem = {
      id: "cmd-1",
      type: "commandExecution",
      status: "completed",
      command: "npm test",
      aggregatedOutput: { deferred: true, blobId: "blob-cmd-1", byteLen: 128000, preview: "preview head..." },
    };
    const originalCmdTurn = { id: "turn:colon:1", status: "completed", items: [originalCmdItem] };
    live.getState().ingestTurnsPatch("thread-a", { mode: "replace", turns: [originalCmdTurn] });

    const cmdRes = await ctrl.hydrateToolOutput("thread-a", { blobId: "blob-cmd-1", turnId: "turn:colon:1", itemId: "cmd-1" });
    assert.equal(cmdRes.hydrated, true);
    assert.equal(typeof originalCmdItem.aggregatedOutput, "object", "不可变写回不得原地篡改原对象");
    const updatedCmdTurn = live.getState().byThreadId["thread-a"].turns.find(t => t.id === "turn:colon:1");
    assert.notStrictEqual(updatedCmdTurn, originalCmdTurn);
    assert.equal(updatedCmdTurn.items[0].aggregatedOutput, blobContent, "单字段 commandExecution.aggregatedOutput 必须被完整内容替换");

    // 1b) 多字段 fileChange.changes[i].diff / patch 不可变并发写回
    const originalChange0 = { path: "src/a.js", diff: { deferred: true, blobId: "blob-diff-0", byteLen: 64000, preview: "diff-a" } };
    const originalChange1 = { path: "src/b.js", patch: { deferred: true, blobId: "blob-patch-1", byteLen: 48000, preview: "patch-b" } };
    const originalFcTurn = {
      id: "turn-fc",
      status: "completed",
      items: [{ id: "fc-1", type: "fileChange", status: "completed", changes: [originalChange0, originalChange1] }],
    };
    live.getState().ingestTurnsPatch("thread-a", { mode: "upsert", turns: [originalFcTurn] });
    await Promise.all([
      ctrl.hydrateToolOutput("thread-a", { blobId: "blob-diff-0", turnId: "turn-fc", itemId: "fc-1" }),
      ctrl.hydrateToolOutput("thread-a", { blobId: "blob-patch-1", turnId: "turn-fc", itemId: "fc-1" }),
    ]);
    assert.equal(typeof originalChange0.diff, "object");
    assert.equal(typeof originalChange1.patch, "object");
    const updatedFcItem = live.getState().byThreadId["thread-a"].turns.find(t => t.id === "turn-fc").items[0];
    assert.equal(updatedFcItem.changes[0].diff, diffA);
    assert.equal(updatedFcItem.changes[1].patch, patchB);

    // 1c) 失败解锁重试
    const retryTurn = {
      id: "turn-retry",
      status: "completed",
      items: [{ id: "cmd-retry", type: "commandExecution", status: "completed", aggregatedOutput: { deferred: true, blobId: "blob-retry", byteLen: 50000 } }],
    };
    live.getState().ingestTurnsPatch("thread-a", { mode: "upsert", turns: [retryTurn] });
    await assert.rejects(
      () => ctrl.hydrateToolOutput("thread-a", { blobId: "blob-retry", turnId: "turn-retry", itemId: "cmd-retry" }),
      /延迟输出文件暂时不可读/,
    );
    const retryOk = await ctrl.hydrateToolOutput("thread-a", { blobId: "blob-retry", turnId: "turn-retry", itemId: "cmd-retry" });
    assert.equal(retryOk.hydrated, true);
    assert.equal(live.getState().byThreadId["thread-a"].turns.find(t => t.id === "turn-retry").items[0].aggregatedOutput, "RETRY_SUCCEEDED_CONTENT");

    // 1d) 切会话竞态丢弃（bindingEpoch + threadId 变化后迟到补水绝不污染新会话）
    const raceTurnA = {
      id: "turn-race",
      status: "completed",
      items: [{ id: "cmd-race", type: "commandExecution", status: "completed", output: { deferred: true, blobId: "blob-race", byteLen: 32000 } }],
    };
    live.getState().ingestTurnsPatch("thread-a", { mode: "upsert", turns: [raceTurnA] });
    const racePromise = ctrl.hydrateToolOutput("thread-a", { blobId: "blob-race", turnId: "turn-race", itemId: "cmd-race" });
    await ctrl.selectAndLoadThread("thread-b");
    const itemB = { id: "cmd-race", type: "commandExecution", status: "completed", output: { deferred: true, blobId: "blob-b", byteLen: 16000 } };
    live.getState().ingestTurnsPatch("thread-b", { mode: "replace", turns: [{ id: "turn-race", status: "completed", items: [itemB] }] });
    const revBefore = live.getState().byThreadId["thread-b"].turnsRev;
    releaseRace();
    const raceRes = await racePromise;
    assert.equal(raceRes.hydrated, false);
    assert.equal(raceRes.stale, true);
    assert.strictEqual(live.getState().byThreadId["thread-b"].turns[0].items[0], itemB, "会话 A 过期回包绝不能污染会话 B");
    assert.equal(live.getState().byThreadId["thread-b"].turnsRev, revBefore);
    ctrl.dispose();
  }

  // 2) 回归 [P1-1]：DETACHED 拦截所有已读上报（含 opened: true 与 force: true）+ metadataOnly 不误置 hasNewer + 窗外流式事件置 hasNewer 且不改窗口 turns、不发已读（搬自 windowed-transcript.test.mjs:2427）
  {
    const threadId = "claude:thread-p11";
    const markReadCalls = [];
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore({ localStorage: createMemoryStorage() });

    const ctrl = createConversationController({
      paneId: "main-p11",
      paneKind: "main",
      initialThreadId: threadId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "dev-p11",
        requestJson: async (pathName, body) => {
          if (pathName === "/api/action/markRead") {
            markReadCalls.push(body);
            return { ok: true };
          }
          if (pathName === "/api/read/turnsAround") {
            return {
              ok: true,
              threadId,
              anchorTurnId: "t-50",
              anchorTurnSeq: 50,
              totalTurns: 200,
              hasOlder: true,
              hasNewer: true,
              turns: [
                { id: "t-50", turnSeq: 50, status: "completed", items: [{ id: "u-50", type: "userMessage", content: [{ type: "text", text: "锚点" }] }] },
              ],
            };
          }
          if (pathName === "/api/read/history") {
            return { data: [{ id: "t-200", status: "completed", items: [] }], nextCursor: "c-199", totalTurns: 200 };
          }
          return { ok: true };
        },
      },
    });
    const bridge = createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => threadId,
      isFollowingMessages: () => true,
      isDocumentHidden: () => false,
      onMarkVisibleThreadRead: id => {
        void ctrl.reportThreadRead(id);
      },
    });

    live.getState().ingestThreadMeta(threadId, { id: threadId, title: "P1-1", hasUnreadTurn: true, status: { type: "idle" } });
    const jumpRes = await ctrl.jumpToTurn(threadId, { turnId: "t-50" });
    assert.equal(jumpRes.ok, true);
    assert.equal(live.getState().byThreadId[threadId].windowMode, "detached");
    assert.equal(live.getState().byThreadId[threadId].hasNewer, true);

    // 2a) DETACHED 无条件拦截 opened: true / force: true / 默认上报
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true }), { reported: false, suppressed: true });
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true }), { reported: false, suppressed: true });
    assert.deepEqual(await ctrl.reportThreadRead(threadId), { reported: false, suppressed: true });
    assert.equal(markReadCalls.length, 0, "DETACHED 模式下绝不得发 /api/action/markRead");
    assert.equal(live.getState().byThreadId[threadId].thread.hasUnreadTurn, true, "DETACHED 下不得误消未读红点");

    // 2b) metadataOnly: true 绝不得误置 hasNewer
    live.getState().setWindowMode(threadId, { windowMode: "detached", hasNewer: false });
    const frozenTurnsRef = live.getState().byThreadId[threadId].turns;
    bridge.receive({ method: "claude/history/updated", params: { threadId, thread: { id: threadId }, turns: [], metadataOnly: true } });
    assert.equal(live.getState().byThreadId[threadId].hasNewer, false, "claude/history/updated metadataOnly: true 绝不得误置 hasNewer");
    assert.strictEqual(live.getState().byThreadId[threadId].turns, frozenTurnsRef);

    // 2c) claude/history/updated 正式历史推送必须置位 hasNewer 且不改窗口 turns
    bridge.receive({
      method: "claude/history/updated",
      params: { threadId, thread: { id: threadId }, turns: [{ id: "t-199", status: "inProgress", items: [] }] },
    });
    assert.equal(live.getState().byThreadId[threadId].hasNewer, true, "DETACHED 下 claude/history/updated 必须置位 hasNewer");
    assert.strictEqual(live.getState().byThreadId[threadId].turns, frozenTurnsRef);

    // 2d) 窗外 delta / item / turn 事件均置 hasNewer、冻结 turns 不变，且 turn/completed 不触发已读上报
    for (const evt of [
      { method: "item/agentMessage/delta", params: { threadId, turnId: "t-199", itemId: "a-199", delta: "chunk-1" } },
      { method: "item/commandExecution/outputDelta", params: { threadId, turnId: "t-199", itemId: "cmd-199", delta: "out" } },
      { method: "item/fileChange/patchUpdated", params: { threadId, turnId: "t-199", itemId: "fc-199", changes: [] } },
      { method: "item/started", params: { threadId, turnId: "t-199", item: { id: "a-199", type: "agentMessage" } } },
      { method: "item/updated", params: { threadId, turnId: "t-199", item: { id: "a-199", type: "agentMessage", text: "chunk-1", status: "inProgress" } } },
      { method: "item/completed", params: { threadId, turnId: "t-199", item: { id: "a-199", type: "agentMessage" } } },
      { method: "turn/started", params: { threadId, turnId: "t-199" } },
      { method: "turn/completed", params: { threadId, turnId: "t-199" } },
    ]) {
      live.getState().setWindowMode(threadId, { windowMode: "detached", hasNewer: false });
      bridge.receive(evt);
      assert.equal(live.getState().byThreadId[threadId].hasNewer, true, `${evt.method} 在 DETACHED 下必须置位 hasNewer`);
      assert.strictEqual(live.getState().byThreadId[threadId].turns, frozenTurnsRef, `${evt.method} 不得污染 DETACHED 窗口 turns`);
    }
    assert.equal(markReadCalls.length, 0, "DETACHED 下窗外完成事件绝不得触发已读上报");
    assert.equal(live.getState().byThreadId[threadId].thread.hasUnreadTurn, true, "DETACHED 下 turn/completed 必须保持未读态");

    // 2e) 切回 live_tail 后，reportThreadRead({ opened: true }) 正常恢复提交
    await ctrl.returnToLiveTail(threadId);
    live.getState().ingestThreadMeta(threadId, { hasUnreadTurn: true, status: { type: "idle" } });
    const afterTail = await ctrl.reportThreadRead(threadId, { opened: true });
    assert.equal(afterTail.reported, true);
    assert.equal(markReadCalls.length >= 1, true);
    ctrl.dispose();
  }
});

/* ==================== 11. LPK-msg-actions-01：LP-0216 / LP-0412 / LP-0625 / LP-0413 / LP-0157 / LP-0621 ==================== */

let sharedSsrRuntimePromise = null;
async function loadWorkspaceSsrRuntime() {
  if (!sharedSsrRuntimePromise) {
    sharedSsrRuntimePromise = (async () => {
      const [{ createServer }, React, { renderToStaticMarkup }] = await Promise.all([import("vite"), import("react"), import("react-dom/server")]);
      const server = await createServer({
        configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
        root: path.join(REPO_ROOT, "apps/elves-workspace"),
        server: { middlewareMode: true, ws: false },
        appType: "custom",
        logLevel: "error",
        optimizeDeps: { noDiscovery: true },
      });
      const [layersMod, rowMod, itemViewsMod, editInlineMod, readerExtMod, activityGroupMod, toolOutputViewsMod, dockStageMod] = await Promise.all([
        server.ssrLoadModule("/src/workspace/conversation/UserMessageLayers.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx"),
        server.ssrLoadModule("/src/workspace/reader/ReaderExtensionViews.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/ActivityGroup.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/ToolOutputViews.tsx"),
        server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx"),
      ]);
      return {
        server,
        React,
        renderToStaticMarkup,
        layersMod,
        rowMod,
        itemViewsMod,
        editInlineMod,
        readerExtMod,
        activityGroupMod,
        toolOutputViewsMod,
        dockStageMod,
      };
    })();
  }
  return sharedSsrRuntimePromise;
}

test.after(async () => {
  if (sharedSsrRuntimePromise) {
    const rt = await sharedSsrRuntimePromise;
    await rt.server.close();
  }
});

function makeMainPaneFixture(backend = "codex", extraCaps = {}) {
  return coreModel.createConversationPaneIdentity({
    paneId: `pane-${backend}`,
    paneKind: "main",
    threadId: `thread-${backend}-1`,
    backend,
    capabilityOverrides: { canEditMessages: true, canQuote: true, ...extraCaps },
  });
}

function assertMatches(actual, re, msg) {
  assert.equal(typeof actual, "string", `${msg || "expected string"}`);
  assert.equal(re.test(actual), true, `${msg || "pattern mismatch"}: ${re} did not match ${actual.slice(0, 240)}`);
}

function assertNotMatches(actual, re, msg) {
  assert.equal(typeof actual, "string", `${msg || "expected string"}`);
  assert.equal(re.test(actual), false, `${msg || "unexpected pattern match"}: ${re} matched ${actual.slice(0, 240)}`);
}

test("[LP-0216] 正文悬停无障碍说明与原生 title 边界（搬自 16-ws-binary-media-collapsed.case.mjs:1920,2099,2135）", async () => {
  const { React, renderToStaticMarkup, layersMod, rowMod, itemViewsMod, editInlineMod } = await loadWorkspaceSsrRuntime();

  // 1) 正文行内 Skill 胶囊（C2-1150 / 16-ws-binary-media-collapsed:2123-2125）：保留 data-skill-path 与 aria-label，不设重复原生 title
  const skillHtml = renderToStaticMarkup(
    React.createElement(rowMod.UserInlineSkillsStrip, {
      item: {
        id: "u-skill-1",
        role: "user",
        text: "调用技能",
        skills: [{ name: "my-skill", displayName: "my-skill", path: "/home/user/.skills/my-skill" }],
      },
      onOpenFileLink: () => {},
    }),
  );
  assertMatches(skillHtml, /data-skill-path="\/home\/user\/\.skills\/my-skill"/, "Skill 胶囊必须写入 data-skill-path");
  assertMatches(skillHtml, /aria-label="Skill：my-skill"/, "Skill 胶囊必须提供 aria-label=Skill：<name>");
  assertNotMatches(skillHtml, /\stitle="/, "Skill 胶囊不得设置重复原生 title");

  // 2) 消息底栏纯图标操作按钮与时间戳（16-ws-binary-media-collapsed:2152-2153 / message-actions.js:109）：纯图标按钮与相对时间须保留 title 与 aria-label
  const sentAtMs = new Date(2026, 2, 5, 14, 30, 0).getTime();
  const actionHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item: { id: "a-hover-1", role: "assistant", text: "ok", createdAtMs: sentAtMs, turnId: "t-1" },
      isUser: false,
      canCopy: true,
      canEdit: false,
      canFork: true,
      onCopy: () => {},
      onFork: () => {},
    }),
  );
  assertMatches(actionHtml, /data-action="copy"[^>]*title="复制回复"/, "消息底部纯图标复制按钮须保留 title");
  assertMatches(actionHtml, /data-action="copy"[^>]*aria-label="复制回复"/);
  assertMatches(actionHtml, /data-action="more"[^>]*title="更多操作"/, "消息底部纯图标更多按钮须保留 title");
  assertMatches(actionHtml, /<time[^>]*title="[^"]+"[^>]*class="message-time[^"]*"/, "消息相对时间戳须保留完整时间 title");

  // 3) 通用工具卡、编辑文件卡展开按钮、终态报错重试、行内编辑器取消/发送、文件附件胶囊均不设重复原生 title 且保留 aria-label（C2-1147）
  const toolHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.ToolCallDetailCard, {
      itemId: "tool-h1",
      toolCall: { toolName: "read_file", title: "读取文件", status: "completed" },
    }),
  );
  assertNotMatches(toolHtml, /\stitle="/, "通用工具折叠行不得设置原生 title");
  assertMatches(toolHtml, /aria-label="读取文件"/);

  const editedHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.EditedFilesSummaryCard, {
      files: ["a", "b", "c", "d"].map(n => ({ path: `/repo/src/${n}.js`, displayPath: `src/${n}.js`, kind: "update", additions: 1, deletions: 0 })),
    }),
  );
  assertMatches(editedHtml, /<summary[^>]*title="src\/a\.js"/, "已编辑文件行须保留路径悬停提示");
  const moreBtnMatch = editedHtml.match(/<button[^>]*data-role="edited-files-toggle-more"[^>]*>/);
  assert.ok(moreBtnMatch, "超过 3 个文件应渲染“再显示 N 个文件”按钮");
  assertNotMatches(moreBtnMatch[0], /\stitle="/, "已编辑文件“再显示 N 个文件”按钮不得设置原生 title");
  assertMatches(moreBtnMatch[0], /aria-label="再显示 1 个文件"/);

  const retryHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.TurnErrorNotice, {
      error: { code: "rate_limit", message: "请求过于频繁", canRetry: true },
      backend: "codex",
      canRetry: true,
      onRetry: () => {},
    }),
  );
  const retryBtnMatch = retryHtml.match(/<button[^>]*data-role="turn-error-retry-button"[^>]*>/);
  assert.ok(retryBtnMatch);
  assertNotMatches(retryBtnMatch[0], /\stitle="/, "终态报错带文字重试按钮不得设置原生 title");
  assertMatches(retryBtnMatch[0], /aria-label="重试"/);

  const editorHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, {
      item: { id: "u-ed-1", role: "user", text: "旧内容" },
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assertNotMatches(editorHtml, /class="[^"]*message-editor-cancel[^"]*"[^>]*title="/, "行内编辑器取消按钮不得设置原生 title");
  assertNotMatches(editorHtml, /class="[^"]*message-editor-send[^"]*"[^>]*title="/, "行内编辑器发送按钮不得设置原生 title");

  const extMediaCapsules = layersMod.collectUserFileCapsules({
    id: "u-ext-media-1",
    role: "user",
    attachments: [{ kind: "file", name: "voice.wav", path: "" }],
  });
  assert.deepEqual(
    extMediaCapsules,
    [{ key: "external:0\u0000voice.wav", path: "", name: "voice.wav", isDir: false }],
    "无本地路径外部媒体附件须保留空 path 与唯一索引键",
  );
  const fileStripHtml = renderToStaticMarkup(
    React.createElement(layersMod.UserFileAttachmentsStrip, {
      files: [{ key: "f1", path: "README.md", name: "README.md", isDir: false }, { key: "d1", path: "docs", name: "docs", isDir: true }, ...extMediaCapsules],
      onOpenFileLink: () => {},
    }),
  );
  assertNotMatches(fileStripHtml, /\stitle="/, "正文文件/文件夹胶囊不得设置重复原生 title");
  assertMatches(fileStripHtml, /<button[^>]*data-file-path="README\.md"[^>]*aria-label="文件：README\.md"/);
  assertMatches(fileStripHtml, /<span[^>]*data-role="user-file-capsule"[^>]*aria-label="文件夹：docs"/);
  const extMediaMatch = fileStripHtml.match(/<span[^>]*data-role="user-file-capsule"[^>]*aria-label="文件：voice\.wav"[^>]*>[\s\S]*?<\/span>/);
  assert.ok(extMediaMatch, "无路径外部媒体胶囊即使传入 onOpenFileLink 也必须渲染为只读 span 而非 button");
  assertNotMatches(extMediaMatch[0], /data-file-path=/, "无路径外部媒体胶囊不得伪造 data-file-path");
  assertMatches(extMediaMatch[0], /data-file-icon="audio"/, "无路径外部媒体胶囊须按文件名扩展名保留 audio 图标");
});

test("[LP-0412] 消息操作栏统一走 describeMessageObject / messageActionState（空文本/流式/系统角色禁复制 + AGY 分支禁用原因 + 消除手写双份实现）", async () => {
  const { React, renderToStaticMarkup, layersMod, rowMod } = await loadWorkspaceSsrRuntime();
  const codexPane = makeMainPaneFixture("codex");
  const agyPane = makeMainPaneFixture("antigravity");

  // 1) 空文本消息禁用复制并给出 copyDisabledReason（commit 19f0b7025）
  const emptyUserCaps = layersMod.resolveConversationMessageActions({
    item: { id: "u-empty", role: "user", text: "" },
    pane: codexPane,
  });
  assert.equal(emptyUserCaps.canCopy, false);
  assertMatches(emptyUserCaps.copyDisabledReason, /没有可复制的内容/);

  // 2) 助手回复仍在流式生成中禁用复制并给出禁用原因
  const streamingAgentCaps = layersMod.resolveConversationMessageActions({
    item: { id: "a-stream", role: "assistant", text: "正在输出...", streaming: true, turnId: "t-1" },
    pane: codexPane,
  });
  assert.equal(streamingAgentCaps.canCopy, false);
  assertMatches(streamingAgentCaps.copyDisabledReason, /生成中/);

  // 3) 系统角色消息默认不可复制
  const systemCaps = layersMod.resolveConversationMessageActions({
    item: { id: "sys-1", role: "system", text: "系统通知" },
    pane: codexPane,
  });
  assert.equal(systemCaps.canCopy, false);
  assertMatches(systemCaps.copyDisabledReason, /系统/);

  // 4) Antigravity 运行中 / 压缩中 / 待审批：forkVisible=true、forkDisabled=true 并附中文禁用原因
  const agyAgentItem = { id: "a-agy-1", role: "assistant", text: "已完成回复", streaming: false, turnId: "t-agy-1", canForkTurn: true };
  for (const [label, extra, reasonRe] of [
    ["运行中", { isRunning: true }, /执行|操作|完成/],
    ["压缩中", { compacting: true }, /执行|操作|完成/],
    ["待审批", { hasPendingRequests: true }, /审批|提问/],
  ]) {
    const caps = layersMod.resolveConversationMessageActions({
      item: agyAgentItem,
      pane: agyPane,
      hasForkHandler: true,
      ...extra,
    });
    assert.equal(caps.forkVisible, true, `${label} 须保留 ⋯ 分支菜单项`);
    assert.equal(caps.forkDisabled, true, `${label} 须禁用分支`);
    assert.equal(caps.canFork, false);
    assertMatches(caps.forkDisabledReason, reasonRe);
  }

  // 5) ConversationMessageRow 不得再手写 `hasCopyableText && (isUser || !item.streaming)` 双份判定，且无外层 Context 时仍走 describeMessageObject
  const rowSrc = readSource(CONV_DIR, "ConversationMessageRow.tsx");
  assert.equal(
    rowSrc.includes("hasCopyableText && (isUser || !item.streaming)"),
    false,
    "ConversationMessageRow 不得手写双份 canCopy 判定，须统一由 describeMessageObject 裁决",
  );
  const standaloneStreamingHtml = renderToStaticMarkup(
    React.createElement(rowMod.MessageRowContentLayers, {
      props: makeTestBaseRowProps({
        item: { id: "a-s2", role: "assistant", text: "半截流式", streaming: true, turnId: "t-2" },
        isLastItem: true,
        pane: codexPane,
        isRunning: true,
      }),
      isUser: false,
      isPendingSteering: false,
      hasCopyableText: true,
      canEditThisUserMessage: false,
      canForkThisTurn: false,
      userFileCapsules: [],
      quotesSlot: null,
      textBubbleSlot: React.createElement("div", null, "半截流式"),
      onCopyFullText: () => {},
      onForkAction: () => {},
    }),
  );
  assertNotMatches(standaloneStreamingHtml, /data-action="copy"/, "独立渲染流式助手消息不得显示复制按钮");

  // 6) 回归（LP-0412 / LP-0625）：AGY 运行中且支持 forkHistory 时，已完成历史轮次的 canForkTurn 仍须为 true，
  //    由操作栏裁决为 forkVisible=true && forkDisabled=true 保留 ⋯ 按钮并附中文禁用原因。
  const agyRunningProjected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-agy-done",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", text: "历史问题" },
          { id: "a-1", type: "agentMessage", text: "已完成回复" },
        ],
      },
      {
        id: "t-agy-live",
        status: "inProgress",
        items: [{ id: "u-2", type: "userMessage", text: "执行中" }],
      },
    ],
    {
      backend: "antigravity",
      threadId: "agy-t-1",
      threadRunning: true,
      forkGate: {
        thread: {
          id: "agy-t-1",
          backend: "antigravity",
          nativeId: "nat-1",
          status: { type: "active" },
          capabilities: { forkThread: true, forkHistory: true },
        },
        connected: true,
      },
    },
  );
  const doneReply = agyRunningProjected.find(it => it.id === "a-1");
  assert.equal(doneReply?.canForkTurn, true, "AGY 运行中且支持 forkHistory 时，已完成历史回复须保持 canForkTurn=true 以保留 ⋯ 禁用入口");
});

test("[LP-0625] MessageActionBar 统一委托 messageActionState：forkDisabled 菜单禁用态、侧边隐藏与相对时间戳跨日刷新", async () => {
  const { React, renderToStaticMarkup, layersMod } = await loadWorkspaceSsrRuntime();
  const sentAtMs = new Date(2026, 2, 5, 23, 50, 0).getTime();
  const sameDayNow = new Date(2026, 2, 5, 23, 55, 0).getTime();
  const nextDayNow = new Date(2026, 2, 6, 0, 5, 0).getTime();
  const nextWeekMondayNow = new Date(2026, 2, 9, 0, 5, 0).getTime();
  const afterSevenDaysNow = new Date(2026, 2, 20, 12, 0, 0).getTime();

  const item = { id: "a-time-1", role: "assistant", text: "测试时间刷新", createdAtMs: sentAtMs, turnId: "t-time-1" };
  const sameDayHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item,
      isUser: false,
      canCopy: true,
      canEdit: false,
      canFork: true,
      forkDisabled: true,
      forkDisabledReason: "存在待处理的审批或提问，请先处理后再分支",
      nowMs: sameDayNow,
      onCopy: () => {},
      onFork: () => {},
    }),
  );
  const nextDayHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item,
      isUser: false,
      canCopy: true,
      canEdit: false,
      canFork: true,
      forkDisabled: true,
      forkDisabledReason: "存在待处理的审批或提问，请先处理后再分支",
      nowMs: nextDayNow,
      onCopy: () => {},
      onFork: () => {},
    }),
  );
  const nextWeekMondayHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item,
      isUser: false,
      canCopy: true,
      canEdit: false,
      canFork: true,
      nowMs: nextWeekMondayNow,
      onCopy: () => {},
      onFork: () => {},
    }),
  );
  const afterWeekHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item,
      isUser: false,
      canCopy: true,
      canEdit: false,
      canFork: true,
      nowMs: afterSevenDaysNow,
      onCopy: () => {},
      onFork: () => {},
    }),
  );

  const expectedSameDay = formatMod.formatMessageTimestamp(sentAtMs, sameDayNow).text;
  const expectedNextDay = formatMod.formatMessageTimestamp(sentAtMs, nextDayNow).text;
  const expectedNextWeekMonday = formatMod.formatMessageTimestamp(sentAtMs, nextWeekMondayNow).text;
  const expectedAfterWeek = formatMod.formatMessageTimestamp(sentAtMs, afterSevenDaysNow).text;
  assert.notEqual(expectedSameDay, expectedNextDay);
  assert.equal(expectedNextDay, "星期四23:50");
  assert.equal(expectedNextWeekMonday, "3月5日 23:50");
  assert.equal(sameDayHtml.includes(`>${expectedSameDay}</time>`), true, "同日相对时间戳应随 nowMs 渲染");
  assert.equal(nextDayHtml.includes(`>${expectedNextDay}</time>`), true, "跨本地 0 点重绘必须刷新相对时间戳");
  assert.equal(nextWeekMondayHtml.includes(`>${expectedNextWeekMonday}</time>`), true, "跨入新一周周一重绘必须切换为月日文案");
  assert.equal(afterWeekHtml.includes(`>${expectedAfterWeek}</time>`), true, "跨周重绘必须切换为日期文案");
  assertMatches(sameDayHtml, /data-fork-disabled="true"/, "forkDisabled=true 必须透传至 ⋯ 按钮状态");

  // 超大异常时间戳不渲染 <time> 空壳
  const badStampHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item: { id: "a-bad-ts", role: "assistant", text: "", createdAtMs: 1e20 },
      isUser: false,
      canCopy: false,
      canEdit: false,
      canFork: false,
      nowMs: sameDayNow,
      onCopy: () => {},
    }),
  );
  assert.equal(badStampHtml, "", "无可用按钮且异常时间戳不得渲染空壳");

  // 侧边会话与子智能体不创建 ⋯ 分支按钮
  const sidePane = coreModel.createConversationPaneIdentity({ paneId: "side-1", paneKind: "side", threadId: "t-side", backend: "codex" });
  const sideCaps = layersMod.resolveConversationMessageActions({
    item: { id: "a-side", role: "assistant", text: "侧边回复", streaming: false, turnId: "t-side-1" },
    pane: sidePane,
    hasForkHandler: true,
  });
  assert.equal(sideCaps.forkVisible, false);
  assert.equal(sideCaps.canFork, false);
});

test("[LP-0413] buildMessageMenuDescriptors / buildTaskActionDescriptors / describeToolOutputPipeline 全部接入 React 视图层", async () => {
  const { React, renderToStaticMarkup, layersMod, itemViewsMod, readerExtMod } = await loadWorkspaceSsrRuntime();

  // 1) buildMessageMenuDescriptors 接入 UserMessageLayers（复制、引用消息、编辑、分支、回溯到此消息）
  assert.equal(typeof layersMod.buildConversationMessageMenuDescriptors, "function", "UserMessageLayers 必须导出 buildConversationMessageMenuDescriptors");
  const agyPane = makeMainPaneFixture("antigravity");
  const userMenu = layersMod.buildConversationMessageMenuDescriptors({
    item: { id: "u-m1", role: "user", text: "可回溯提问", turnId: "t-u1" },
    pane: agyPane,
    isLastUserMessage: true,
    handlers: {
      onCopy: () => {},
      onQuote: () => {},
      onEdit: () => {},
      onRewind: () => {},
    },
  });
  assert.deepEqual(
    userMenu.map(entry => [entry.value, entry.label]),
    [
      ["copy", "复制用户消息"],
      ["quote", "引用消息"],
      ["edit", "编辑并再次发送"],
      ["rewind", "回溯到此消息"],
    ],
  );
  const overflowFork = layersMod.buildConversationMessageMenuDescriptors({
    item: { id: "a-m1", role: "assistant", text: "回答", streaming: false, turnId: "t-a1", canForkTurn: true },
    pane: makeMainPaneFixture("codex"),
    hasPendingRequests: true,
    handlers: { placement: "overflow", onFork: () => {} },
  });
  assert.equal(overflowFork.length, 1);
  assert.equal(overflowFork[0].value, "fork");
  assert.equal(overflowFork[0].label, "分支到新聊天");
  assert.equal(overflowFork[0].disabled, true);
  assertMatches(overflowFork[0].disabledReason || "", /审批|提问/);

  // 2) buildTaskActionDescriptors 接入 workspaceViewProjectors & ReaderExtensionViews（含查看详情、停止任务、重试任务、复制输出）
  assert.equal(typeof viewProjectors.resolveReaderTaskViewActions, "function", "workspaceViewProjectors 必须导出 resolveReaderTaskViewActions");
  const failedRetryableTask = {
    id: "task-retry-1",
    name: "运行集成测试",
    command: "npm test",
    status: "failed",
    retryable: true,
    output: "FAIL line 42",
  };
  let retriedId = "";
  const resolvedFailed = viewProjectors.resolveReaderTaskViewActions(
    failedRetryableTask,
    { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true, supportsRetry: true, supportsOpenDetail: true, supportsCopyOutput: true },
    {
      onOpenDetail: () => {},
      onStop: () => {},
      onRetry: t => {
        retriedId = t.id;
      },
      onCopyOutput: () => {},
    },
  );
  assert.deepEqual(
    resolvedFailed.actions.map(a => [a.value, a.label, a.disabled]),
    [
      ["openDetail", "查看详情", false],
      ["retry", "重试任务", false],
      ["copyOutput", "复制输出", false],
    ],
  );
  resolvedFailed.actions.find(a => a.value === "retry").action();
  assert.equal(retriedId, "task-retry-1");

  const detailRetryHtml = renderToStaticMarkup(
    React.createElement(readerExtMod.TaskDetailView, {
      tab: { id: "tab-task-1", kind: "task", title: "任务", dedupeKey: "k-1", loadState: "ready", taskDetailData: failedRetryableTask },
      connected: true,
      readOnly: false,
      onRetryTask: () => {},
    }),
  );
  assertMatches(detailRetryHtml, /重试任务/, "TaskDetailView 在失败可重试且提供 onRetryTask 时须渲染「重试任务」动作");

  // 3) describeToolOutputPipeline 接入 MessageItemViews（含单/多段 deferredBlobs 与截断/常规管线）
  assert.equal(typeof itemViewsMod.resolveToolCallOutputPipeline, "function", "MessageItemViews 必须导出 resolveToolCallOutputPipeline");
  const multiBlobPipeline = itemViewsMod.resolveToolCallOutputPipeline(
    {
      toolName: "fileChange",
      status: "completed",
      rawItem: {
        id: "fc-multi",
        type: "fileChange",
        changes: [
          { path: "a.rs", diff: { deferred: true, blobId: "blob-a", byteLen: 40_960, preview: "-a\n+b" } },
          { path: "b.rs", patch: { deferred: true, blobId: "blob-b", byteLen: 24_576, preview: "-c\n+d" } },
        ],
      },
    },
    { canHydrate: true },
  );
  assert.equal(multiBlobPipeline.mode, "deferred");
  assert.equal(multiBlobPipeline.needsHydration, true);
  assert.equal(multiBlobPipeline.deferredBlobs.length, 2);
  assert.equal(multiBlobPipeline.formattedSize, "64.0 KB");
  assert.equal(multiBlobPipeline.hydrationActionLabel, "加载完整输出");
});

test("[LP-0157] ARCH-005 生产接入联动：describeToolOutputPipeline 与 describeTaskObject / buildTaskActionDescriptors（搬自 object-capabilities.test.mjs:980,1240,1732,1874）", async () => {
  const { React, renderToStaticMarkup, layersMod, itemViewsMod, readerExtMod } = await loadWorkspaceSsrRuntime();

  // 1) C2-1352 & C2-1354：ToolCallDetailCard 真实经 describeToolOutputPipeline 渲染延迟存根（有/无 onHydrate）与常规输出
  const deferredToolCall = {
    toolName: "commandExecution",
    title: "cargo test --lib",
    command: "cargo test --lib",
    status: "completed",
    outputDeferred: true,
    deferredBlobId: "blob-xyz-789",
    deferredByteLen: 524_288,
    outputPreview: "running 120 tests\ntest ok",
  };
  const withHydratePipe = itemViewsMod.resolveToolCallOutputPipeline(deferredToolCall, { canHydrate: true });
  assert.equal(withHydratePipe.mode, "deferred");
  assert.equal(withHydratePipe.blobId, "blob-xyz-789");
  assert.equal(withHydratePipe.formattedSize, "512.0 KB");
  assert.equal(withHydratePipe.hydrationActionLabel, "加载完整输出");
  assertMatches(withHydratePipe.summaryText, /512\.0 KB/);
  assertMatches(withHydratePipe.summaryText, /点击加载完整内容/);

  const deferredOpenHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.ToolCallDetailCard, {
      itemId: "cmd-deferred-1",
      toolCall: deferredToolCall,
      defaultOpen: true,
      onHydrateToolOutput: () => {},
    }),
  );
  assertMatches(deferredOpenHtml, /data-output-mode="deferred"/, "延迟输出容器须标记 data-output-mode=deferred");
  assertMatches(deferredOpenHtml, /data-blob-id="blob-xyz-789"/, "延迟输出容器须标记 data-blob-id");
  assertMatches(deferredOpenHtml, /512\.0 KB/);
  assertMatches(deferredOpenHtml, /加载完整输出/);

  // 无 onHydrate 场景（C2-1354）：空 hydrationActionLabel、不渲染补水按钮、摘要不含“点击加载”
  const noHydratePipe = itemViewsMod.resolveToolCallOutputPipeline(
    { ...deferredToolCall, deferredBlobId: "blob-no-hydrate-1", deferredByteLen: 131_072 },
    { canHydrate: false },
  );
  assert.equal(noHydratePipe.hydrationActionLabel, "");
  assert.equal(noHydratePipe.summaryText, "完整输出已延迟存储（128.0 KB）");
  assertNotMatches(noHydratePipe.summaryText, /点击加载/);
  const noHydrateHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.ToolCallDetailCard, {
      itemId: "cmd-no-hydrate-1",
      toolCall: { ...deferredToolCall, deferredBlobId: "blob-no-hydrate-1", deferredByteLen: 131_072 },
      defaultOpen: true,
    }),
  );
  assertMatches(noHydrateHtml, /data-output-mode="deferred"/);
  assertNotMatches(noHydrateHtml, /加载完整输出/, "无 onHydrate 时不得渲染补水按钮");
  assertNotMatches(noHydrateHtml, /点击加载/, "无 onHydrate 时摘要不得误导点击加载");

  // 2) C2-1357：backgroundOutput="" 不误屏蔽 aggregatedOutput 延迟存根 + 非空 backgroundOutput 优先内联 + hasPendingRequests 禁分支
  const projectedTurns = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-bg-1",
      status: "completed",
      items: [
        {
          id: "cmd-empty-bg",
          type: "commandExecution",
          status: "completed",
          command: "npm test",
          backgroundOutput: "",
          aggregatedOutput: { deferred: true, blobId: "b-agg-after-empty-bg", byteLen: 32768, preview: "running suite..." },
        },
        {
          id: "cmd-nonempty-bg",
          type: "commandExecution",
          status: "completed",
          command: "npm test",
          backgroundOutput: "all 42 tests passed",
          aggregatedOutput: { deferred: true, blobId: "b-agg-stale", byteLen: 16384, preview: "running..." },
        },
      ],
    },
  ]);
  const actSteps = projectedTurns.find(it => it.role === "activity")?.activitySteps ?? [];
  const stepEmptyBg = actSteps.find(s => s.id === "cmd-empty-bg");
  const stepNonEmptyBg = actSteps.find(s => s.id === "cmd-nonempty-bg");
  assert.equal(stepEmptyBg?.outputDeferred, true, "backgroundOutput 空串不得屏蔽 aggregatedOutput 延迟存根");
  assert.equal(stepEmptyBg?.deferredBlobId, "b-agg-after-empty-bg");
  assert.equal(stepNonEmptyBg?.outputDeferred, false, "非空有效 backgroundOutput 应优先内联展示");
  assert.equal(stepNonEmptyBg?.output, "all 42 tests passed");

  // 回归（LP-0157）：backgroundOutput 为空串 "" 且 aggregatedOutput 已补水为字符串时，不得返回空串屏蔽补水结果
  const hydratedAfterEmptyBg = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-hydrated-empty-bg",
      status: "completed",
      items: [
        {
          id: "cmd-hydrated-1",
          type: "commandExecution",
          command: "echo stub-0157",
          status: "completed",
          backgroundOutput: "",
          aggregatedOutput: "HYDRATED_FULL_OUTPUT_0157",
        },
      ],
    },
  ]);
  const hydratedStep = hydratedAfterEmptyBg.find(it => it.role === "activity")?.activitySteps?.find(s => s.id === "cmd-hydrated-1");
  assert.equal(hydratedStep?.output, "HYDRATED_FULL_OUTPUT_0157", "backgroundOutput 空串不得覆盖补水后的 aggregatedOutput");

  const pendingForkCaps = layersMod.resolveConversationMessageActions({
    item: { id: "a-req", role: "assistant", text: "阶段结论", streaming: false, turnId: "t-req-1", canForkTurn: true },
    pane: makeMainPaneFixture("codex"),
    hasPendingRequests: true,
    hasForkHandler: true,
  });
  assert.equal(pendingForkCaps.forkVisible, true);
  assert.equal(pendingForkCaps.forkDisabled, true);
  assert.equal(pendingForkCaps.canFork, false);
  assertMatches(pendingForkCaps.forkDisabledReason, /审批|提问/);

  // 3) C2-1357 & C2-1358：TaskDetailView / readerModels 完整接入 describeTaskObject / buildTaskActionDescriptors（全部 6 态 + 注入透传）
  let describeCalls = 0;
  let buildCalls = 0;
  const taskCases = [
    {
      name: "运行中可停止",
      task: { id: "task-1", status: "running", canStop: true, token: "tok-1", command: "npm test" },
      env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: true, disabled: false, loading: false, label: "停止任务" },
    },
    {
      name: "只读态隐藏停止",
      task: { id: "task-2", status: "running", canStop: true, token: "tok-2", command: "npm test" },
      env: { connected: true, readOnly: true, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: false },
    },
    {
      name: "缺少 token 隐藏停止",
      task: { id: "task-3", status: "running", canStop: true, token: "", command: "npm test" },
      env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: false },
    },
    {
      name: "正在请求停止保留 loading",
      task: { id: "task-4", status: "running", canStop: true, token: "tok-4", stopState: "requesting" },
      env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: true, disabled: true, loading: true, label: "正在请求停止" },
    },
    {
      name: "结果待确认保留禁用态",
      task: { id: "task-5", status: "running", canStop: true, token: "tok-5", stopState: "unknown" },
      env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: true, disabled: true, loading: false, label: "结果待确认" },
    },
    {
      name: "自然完成隐藏停止",
      task: { id: "task-6", status: "completed", canStop: false, token: "tok-6", stopRequested: true },
      env: { connected: true, readOnly: false, sessionAvailable: true, supportsStop: true },
      expectedStop: { present: false },
    },
  ];
  for (const c of taskCases) {
    const resolved = viewProjectors.resolveReaderTaskViewActions(
      c.task,
      c.env,
      { onStop: () => {}, onOpenDetail: () => {} },
      {
        describeTask: (t, e) => {
          describeCalls += 1;
          return objectCapsMod.describeTaskObject(t, e);
        },
        buildTaskActions: (t, e, h) => {
          buildCalls += 1;
          return objectCapsMod.buildTaskActionDescriptors(t, e, h);
        },
      },
    );
    const stopAct = resolved.actions.find(a => a.value === "stop") || null;
    assert.equal(Boolean(stopAct), c.expectedStop.present, `${c.name}: 停止入口存在性`);
    if (c.expectedStop.present) {
      assert.equal(stopAct.disabled, c.expectedStop.disabled, `${c.name}: disabled`);
      assert.equal(stopAct.loading, c.expectedStop.loading, `${c.name}: loading`);
      assert.equal(stopAct.label, c.expectedStop.label, `${c.name}: label`);
    }
  }
  assert.equal(describeCalls, taskCases.length);
  assert.equal(buildCalls, taskCases.length);

  // TaskDetailView 缺少 token 时同样经 describeTaskObject 隐藏停止按钮
  const noTokenDetailHtml = renderToStaticMarkup(
    React.createElement(readerExtMod.TaskDetailView, {
      tab: {
        id: "tab-no-tok",
        kind: "task",
        title: "无令牌任务",
        dedupeKey: "k-nt",
        loadState: "ready",
        taskDetailData: { id: "task-3", status: "running", canStop: true, token: "", command: "npm test" },
      },
      connected: true,
      readOnly: false,
      onStopTask: () => {},
    }),
  );
  assertNotMatches(noTokenDetailHtml, /停止任务/, "缺少原生停止令牌 token 时 TaskDetailView 不得显示停止按钮");
});

test("[LP-0621] 已发送用户消息四层结构 threadCwd 去重、缺失本地图片占位与 Reconnecting X/Y 中文化重连状态条（对齐 items.js:54-217）", async () => {
  const { React, renderToStaticMarkup, layersMod, rowMod } = await loadWorkspaceSsrRuntime();

  // 1) 分支 1：projectTurnsToTranscript 透传 cwd 至用户消息，collectUserFileCapsules 按 threadCwd 去重相对/绝对路径工作区引用与行内 @path
  const projectedDedup = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-cwd-1",
        status: "completed",
        items: [
          {
            id: "u-cwd-1",
            type: "userMessage",
            content: [
              { type: "text", text: "请检查 @src/helper.ts 并核对引用" },
              { type: "mention", path: "/repo/src/quoted.ts" },
              { type: "mention", path: "/repo/src/helper.ts" },
              { type: "mention", path: "/repo/src/keep.ts" },
            ],
            quotedReferences: [{ id: "q-1", kind: "workspaceFile", path: "src/quoted.ts", text: "" }],
          },
        ],
      },
    ],
    { cwd: "/repo" },
  );
  const userDedupItem = projectedDedup.find(it => it.id === "u-cwd-1");
  assert.ok(userDedupItem);
  assert.equal(userDedupItem.threadCwd, "/repo", "projectTurnsToTranscript 必须将当前会话 cwd 透传到用户消息条目");
  const capsules = layersMod.collectUserFileCapsules(userDedupItem);
  assert.deepEqual(
    capsules.map(c => c.path),
    ["/repo/src/keep.ts"],
    "collectUserFileCapsules 必须传入 threadCwd 兼容相对/绝对路径去重，仅保留未被引用或行内 @path 覆盖的文件",
  );

  // 2) 分支 2：userMessage content 含 image/localImage 但 remoteImages 无匹配项 -> 渲染占位「图片附件 · 请在 Codex 查看」
  const projectedMedia = viewProjectors.projectTurnsToTranscript([
    {
      id: "t-img-1",
      status: "completed",
      items: [
        {
          id: "u-img-1",
          type: "userMessage",
          content: [
            { type: "localImage", path: "/local/missing-preview.png" },
            { type: "image", path: "/local/has-remote.png" },
            { type: "text", text: "看这两张图" },
          ],
          remoteImages: [{ source: "/local/has-remote.png", url: "/api/images/1234567890abcdef", name: "has-remote.png" }],
        },
      ],
    },
  ]);
  const userImgItem = projectedMedia.find(it => it.id === "u-img-1");
  assert.equal(userImgItem?.media?.length, 1);
  assert.equal(userImgItem?.missingImagePlaceholders?.length, 1, "缺失 remoteImages 的本地图片必须投影为占位条目");
  assert.equal(userImgItem?.missingImagePlaceholders?.[0]?.label, "图片附件 · 请在 Codex 查看");

  const imgRowHtml = renderToStaticMarkup(
    React.createElement(rowMod.MessageRowContentLayers, {
      props: makeTestBaseRowProps({
        item: userImgItem,
        isLastItem: true,
        pane: makeMainPaneFixture("codex"),
        isRunning: false,
      }),
      isUser: true,
      isPendingSteering: false,
      hasCopyableText: true,
      canEditThisUserMessage: false,
      canForkThisTurn: false,
      userFileCapsules: [],
      quotesSlot: null,
      textBubbleSlot: React.createElement("div", null, "看这两张图"),
      onCopyFullText: () => {},
      onForkAction: () => {},
    }),
  );
  assertMatches(imgRowHtml, /class="attachment-placeholder[^"]*"[^>]*>图片附件 · 请在 Codex 查看<\/span>/);

  // 场景 F：多后端缺失图片与工具结果占位文案须按后端准确输出（Claude / Antigravity / 默认 Codex）
  const toolPresMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/toolPresentationModel.ts");
  for (const [backend, expectedClause] of [
    ["claude", "请在 Claude 查看"],
    ["antigravity", "请在 Antigravity 查看"],
    ["codex", "请在 Codex 查看"],
    [undefined, "请在 Codex 查看"],
  ]) {
    const turnsProjected = viewProjectors.projectTurnsToTranscript(
      [
        {
          id: `t-img-${backend ?? "default"}`,
          status: "completed",
          items: [
            {
              id: `u-img-${backend ?? "default"}`,
              type: "userMessage",
              content: [{ type: "localImage", path: "/local/missing.png" }],
              remoteImages: [],
            },
            {
              id: `tool-img-${backend ?? "default"}`,
              type: "mcpToolCall",
              tool: "demo_tool",
              status: "completed",
              result: {
                content: [{ type: "image" }, { type: "audio", data: "AAAA" }],
              },
            },
          ],
        },
      ],
      backend ? { backend } : undefined,
    );
    const userItem = turnsProjected.find(it => it.id === `u-img-${backend ?? "default"}`);
    assert.equal(userItem?.missingImagePlaceholders?.[0]?.label, `图片附件 · ${expectedClause}`);

    const directParts = toolPresMod.extractToolResultParts(
      {
        result: {
          content: [{ type: "image" }, { type: "audio", data: "AAAA" }],
        },
      },
      backend,
    );
    assert.deepEqual(directParts, [
      { type: "image", source: "", placeholderText: `工具返回的图片暂不可用，${expectedClause}。` },
      { type: "text", text: `此类型工具结果${expectedClause}。` },
    ]);

    const activity = turnsProjected.find(it => it.role === "activity");
    const stepParts = activity?.activitySteps?.[0]?.resultParts;
    assert.deepEqual(stepParts, directParts, `backend=${backend ?? "default"} 经 projectTurnsToTranscript 投影的工具结果占位应一致`);
  }

  // 3) 分支 3：type === "error" 匹配 Reconnecting X/Y -> 轮次运行中归入同一 ActivityGroup（不拆分独立 item 亦不追加空 pending-thinking）；
  //    尚未产出任何真实步骤/正文时隐藏「已处理 X秒」摘要头与「正在思考」，无 additionalDetails 渲染纯 div.reconnecting-status.is-plain，有详情渲染 <details class="reconnecting-status muted">；
  //    若重连前已有已完成工具步骤，保持单一活动组展示「已处理 X秒」、收敛前置步骤为静止汇总，并在同组末尾显示「正在重新连接 X/Y」且不重复出现「正在思考」。
  const projectedReconnect = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-reconn-1",
        status: "inProgress",
        turnStartedAtMs: 1_000,
        items: [
          { id: "u-r1", type: "userMessage", content: [{ type: "text", text: "1" }] },
          { id: "err-r1", type: "error", message: "Reconnecting... 2/5" },
          { id: "err-r2", type: "error", message: "Reconnecting 1 / 3", additionalDetails: "连接重置 https://status.example.com/health" },
        ],
      },
    ],
    { nowMs: 15_000, threadRunning: true },
  );
  assert.deepEqual(
    projectedReconnect.map(it => it.role),
    ["user", "activity"],
    "纯重连运行中轮次不得在重连条下方再追加第二个 pending-thinking 活动组",
  );
  const reconnectActivity = projectedReconnect[1];
  assert.equal(reconnectActivity.activityShowSummary, false, "尚未建立连接产出步骤前不得同时显示「已处理 X秒」");
  assert.equal(reconnectActivity.activityStartedAtMs, null, "纯重连阶段不启动活动耗时滴答计时器");
  const plainEntry = reconnectActivity.activityEntries?.find(e => e.kind === "error" && e.id === "err-r1");
  const detailEntry = reconnectActivity.activityEntries?.find(e => e.kind === "error" && e.id === "err-r2");
  assert.equal(plainEntry?.reconnectingStatus?.label, "正在重新连接 2/5");
  assert.equal(plainEntry?.reconnectingStatus?.detail, "");
  assert.equal(detailEntry?.reconnectingStatus?.label, "正在重新连接 1/3");
  assert.equal(detailEntry?.reconnectingStatus?.detail, "连接重置 https://status.example.com/health");

  const baseRowProps = makeTestBaseRowProps({
    isLastItem: true,
    pane: makeMainPaneFixture("claude"),
    isRunning: true,
  });
  const pureReconnectHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, item: reconnectActivity }));
  assertMatches(pureReconnectHtml, /<div[^>]*class="reconnecting-status muted is-plain[^"]*"[^>]*>正在重新连接 2\/5<\/div>/);
  assertMatches(pureReconnectHtml, /<details[^>]*class="reconnecting-status muted[^"]*"/);
  assertMatches(pureReconnectHtml, /<summary[^>]*data-reconnect-label="正在重新连接 1\/3"/);
  assertMatches(pureReconnectHtml, /data-reconnect-detail="连接重置 https:\/\/status\.example\.com\/health"[^>]*class="reconnecting-error[^"]*"/);
  assertMatches(pureReconnectHtml, /href="https:\/\/status\.example\.com\/health"/, "重连错误详情中的 URL 必须链接化");
  assertNotMatches(pureReconnectHtml, /正在思考/, "重连等待期间绝不能同时渲染「正在思考」");
  assertNotMatches(pureReconnectHtml, /已处理/, "纯重连尚未产出任何活动时不得渲染可见「已处理」状态头");
  assertNotMatches(pureReconnectHtml, /data-trailing-work-slot="true"/, "重连收尾时不得预留空白工作槽位");

  // 3b) 中途重连（前序已有已完成命令步骤）-> 保持单个 ActivityGroup（显示「已处理 14秒」+ 静止「运行了命令」+「正在重新连接 3/10」），不劈裂、不闪「正在思考」
  const baseNowMs = Date.now();
  const midTurnReconnect = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-reconn-mid",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 14_000,
        items: [
          { id: "u-mid", type: "userMessage", content: [{ type: "text", text: "运行检查" }] },
          { id: "cmd-mid", type: "commandExecution", command: "cargo check", status: "completed", exitCode: 0 },
          { id: "native-retry-t-reconn-mid", type: "error", message: "Reconnecting 3/10", additionalDetails: "2.1s 后重试" },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "claude" },
  );
  assert.deepEqual(
    midTurnReconnect.map(it => it.role),
    ["user", "activity"],
    "中途重连必须保持在单个连续活动组内，不得劈成上下两段",
  );
  const midAct = midTurnReconnect[1];
  assert.equal(midAct.activityShowSummary, true, "已有真实步骤执行后应保留本轮耗时头");
  assert.equal(midAct.activityDurationMs, 14_000);
  const midHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, item: midAct }));
  assertMatches(midHtml, /已处理 1[45]秒/);
  assertMatches(midHtml, /运行了命令/);
  assertMatches(midHtml, /正在重新连接 3\/10/);
  assertNotMatches(midHtml, /正在思考/, "中途重连时前序已完成工具组与组尾均不得显示「正在思考」");
});

test("[activity-owns-live-tail] 同轮经自动压缩或模型切换拆段后前置已完成活动组不得误显示「正在思考」（保留顶部实时计时与并行运行态）", async () => {
  const { renderToStaticMarkup, rowMod } = await loadWorkspaceSsrRuntime();
  const baseNowMs = Date.now();
  const baseRowProps = makeTestBaseRowProps({
    isLastItem: false,
    pane: makeMainPaneFixture("antigravity"),
    isRunning: true,
  });

  // 1) 复现截图场景：压缩前 6 条已完成步骤 → 已完成 contextCompaction → 末尾空等待占位
  const compactedTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-compact-split",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 280_000,
        items: [
          { id: "u-cs-1", type: "userMessage", content: [{ type: "text", text: "检查活动状态" }] },
          { id: "r-cs-1", type: "reasoning", status: "completed", summary: ["排查活动摘要"] },
          { id: "c-cs-1", type: "commandExecution", command: "grep -rn activity-summary src/", status: "completed", exitCode: 0 },
          { id: "t-cs-1", type: "dynamicToolCall", tool: "read_file", source: "antigravity", arguments: { path: "workflow.rs" }, status: "completed" },
          { id: "c-cs-2", type: "commandExecution", command: "grep -n roots WorkspaceRootApp.tsx", status: "completed", exitCode: 0 },
          { id: "r-cs-2", type: "reasoning", status: "completed", summary: ["核对状态边界"] },
          { id: "c-cs-3", type: "commandExecution", command: "grep -n btn-mode temp/demo.html", status: "completed", exitCode: 0 },
          { id: "cmp-cs-1", type: "contextCompaction", source: "automatic", status: "completed", completed: true, startedAtMs: baseNowMs - 10_000 },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "antigravity" },
  );
  assert.deepEqual(
    compactedTurn.map(it => it.role),
    ["user", "activity", "compaction", "activity"],
    "自动压缩完成应将同一轮拆为前置活动段、压缩分隔线与末尾续接活动段",
  );
  const preCompactAct = compactedTurn[1];
  const postCompactAct = compactedTurn[3];
  assert.equal(preCompactAct.activityShowSummary, true, "顶部「已处理」摘要头应保留在前置活动段");
  assert.equal(preCompactAct.activityRunning, true, "前置活动段仍须继承整轮 running 以保持顶部「已处理」实时跳秒");
  assert.equal(preCompactAct.activityOwnsLiveTail, false, "被压缩分隔线切断的前置活动段不得持有 liveTail");
  assert.equal(postCompactAct.activityShowSummary, false, "压缩后的续接段不应重复展示「已处理」摘要头");
  assert.equal(postCompactAct.activityOwnsLiveTail, true, "压缩后的末尾段应持有 liveTail");

  const preCompactHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, item: preCompactAct }));
  assertMatches(preCompactHtml, /已处理 4分4[01]秒/, "前置段顶部应继续展示「已处理」实时计时");
  assertMatches(preCompactHtml, /浏览了文件运行了命令/, "前置已完成活动组应收敛为静态汇总文案");
  assertMatches(preCompactHtml, /<details[^>]*data-running="false"[^>]*class="command-group /, '前置已完成命令组不得标为 data-running="true"');
  assertNotMatches(preCompactHtml, /正在思考/, "压缩线之前的前置已完成活动组绝不得显示「正在思考」");

  const postCompactHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, isLastItem: true, item: postCompactAct }));
  assertMatches(postCompactHtml, /正在思考/, "压缩线之后的末尾空等待段应显示全屏唯一「正在思考」");

  // 2) 其他分隔事件（modelChanged）同样收敛前置段；且若前置段仍含并行运行中命令，须保留运行态不误熄灭
  const modelChangedTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-model-split",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 12_000,
        items: [
          { id: "u-ms-1", type: "userMessage", content: [{ type: "text", text: "继续" }] },
          { id: "c-ms-1", type: "commandExecution", command: "ls", status: "completed", exitCode: 0 },
          { id: "mc-1", type: "modelChanged", fromModel: "model-a", toModel: "model-b", remoteInlineEvent: true },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "codex" },
  );
  assert.deepEqual(
    modelChangedTurn.map(it => it.role),
    ["user", "activity", "system", "activity"],
    "轮内内联 modelChanged 应将同一轮拆为前置活动段、模型变更行与末尾续接段",
  );
  const preModelAct = modelChangedTurn[1];
  assert.equal(preModelAct.activityOwnsLiveTail, false);
  const preModelHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, item: preModelAct }));
  assertMatches(preModelHtml, /运行了命令/);
  assertMatches(preModelHtml, /<details[^>]*data-running="false"[^>]*class="command-group /);
  assertNotMatches(preModelHtml, /正在思考/);

  const parallelTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-parallel-split",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 12_000,
        items: [
          { id: "u-ps-1", type: "userMessage", content: [{ type: "text", text: "并行执行" }] },
          { id: "c-ps-1", type: "commandExecution", command: "cargo check", status: "inProgress" },
          { id: "cmp-ps-1", type: "contextCompaction", source: "automatic", status: "completed", completed: true },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "codex" },
  );
  const preParallelAct = parallelTurn[1];
  assert.equal(preParallelAct.activityOwnsLiveTail, false);
  const preParallelHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, item: preParallelAct }));
  assertMatches(preParallelHtml, /<details[^>]*data-running="true"[^>]*class="command-group /, "前置段内真实运行中的并行命令不得被误熄灭");
  assertMatches(preParallelHtml, /正在运行命令/);

  // 3) 单段运行中且末项为已完成命令（无分隔事件）：仍持有 liveTail 并保持 running（供 640ms 空窗兜底「正在思考」）
  const singleTailTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-single-tail",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 5_000,
        items: [
          { id: "u-st-1", type: "userMessage", content: [{ type: "text", text: "单段执行" }] },
          { id: "c-st-1", type: "commandExecution", command: "echo ok", status: "completed", exitCode: 0 },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "codex" },
  );
  const singleAct = singleTailTurn[1];
  assert.equal(singleAct.activityOwnsLiveTail, true);
  const singleHtml = renderToStaticMarkup(rowMod.renderSpecialRoleRow({ ...baseRowProps, isLastItem: true, item: singleAct }));
  assertMatches(singleHtml, /<details[^>]*data-running="true"[^>]*class="command-group /);

  // 4) 同轮前置段后紧跟已完成的压缩行且审批等待抑制空占位（suppressWorkingPlaceholder）：前置段仍不得持有 liveTail
  const suppressedTailTurn = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-suppressed-tail",
        status: "inProgress",
        turnStartedAtMs: baseNowMs - 8_000,
        items: [
          { id: "u-su-1", type: "userMessage", content: [{ type: "text", text: "待确认" }] },
          { id: "c-su-1", type: "commandExecution", command: "echo ok", status: "completed", exitCode: 0 },
          { id: "cmp-su-1", type: "contextCompaction", source: "automatic", status: "completed", completed: true },
        ],
      },
    ],
    { nowMs: baseNowMs, threadRunning: true, backend: "codex", pendingRequests: [{ id: "req-1", kind: "approval" }] },
  );
  const suppressedPreAct = suppressedTailTurn.find(it => it.role === "activity");
  assert.equal(suppressedPreAct?.activityOwnsLiveTail, false, "后有压缩分隔行且未补空占位时，前置段同样不得持有 liveTail");
});

/* ==================== 12. LPK-projector-dock-01：LP-0105 / LP-0240 / LP-0640 / LP-0116 ==================== */

function makeComposerRuntimeFixture({ capabilities = {}, onCallJson = null } = {}) {
  return (async () => {
    const [composerMod, receiptMod, liveMod, coreStateMod] = await Promise.all([
      importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
      importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
      importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
      importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts"),
    ]);
    const prevSession = coreStateMod.session;
    coreStateMod.setSession({
      device: { id: "dev-lpk-01" },
      readOnly: false,
      capabilities: { ...capabilities },
    });
    const sessionStore = createTestSessionStore({ deviceId: "dev-lpk-01", authScope: "scope-lpk-01" });
    const receiptStore = receiptMod.createReceiptStore();
    const liveStore = liveMod.createThreadLiveStore();
    const calls = [];
    let seq = 0;
    const composer = composerMod.createComposerController({
      transport: {
        requestJson: async (url, body, opts) => {
          calls.push({ url, body, opts });
          if (typeof onCallJson === "function") return onCallJson(url, body, opts);
          return {
            requestId: opts?.idempotencyKey ?? `req-${++seq}`,
            state: "completed",
            result: { ok: true, threadId: body?.threadId ?? "main", clientUserMessageId: body?.clientUserMessageId, deliveryState: "accepted" },
          };
        },
        randomId: () => `key-${++seq}`,
        getAuthScope: () => "scope-lpk-01",
      },
      sessionStore,
      receiptStore,
      liveStore,
      sessionStorage: createMemoryStorage(),
    });
    return {
      composer,
      composerMod,
      receiptStore,
      liveStore,
      calls,
      restoreSession: () => coreStateMod.setSession(prevSession),
    };
  })();
}

test("[LP-0105] 折叠过程行无 ID 流式思考就地追加、收起外层冲刷挂起更新、空窗防抖与正文悬停无障碍边界（搬自 16-ws-binary-media-collapsed.case.mjs:1975,2391,2670,2689,2837,2854）", async () => {
  const { React, renderToStaticMarkup, activityGroupMod, toolOutputViewsMod, itemViewsMod, editInlineMod, layersMod } = await loadWorkspaceSsrRuntime();

  // 1) 无 ID 的流式思考就地追加（C2-1162 / 16-ws-binary-media-collapsed:2837）
  const idlessProjected1 = viewProjectors.projectTurnsToTranscript(
    [{ id: "turn-idless", status: "inProgress", items: [{ type: "reasoning", summary: ["无 ID 思考首段"], status: "running" }] }],
    { threadRunning: true },
  );
  const idlessStep1 = idlessProjected1[0]?.activitySteps?.[0];
  assert.ok(idlessStep1?.id, "无 ID 的流式思考投影必须分配稳定非空 id 以便原地直通");
  assert.equal(idlessStep1.title, "无 ID 思考首段", "运行中思考摘要必须保留首段预览文案");
  const pres1 = activityModel.summarizeActivitySteps([idlessStep1], true);
  const t1 = activityModel.computeActivityDisplayTransition({
    current: activityModel.createInitialActivityDisplayState(),
    target: pres1,
    nowMs: 1000,
  });
  assert.equal(t1.nextState.committed?.text, "无 ID 思考首段");

  const idlessProjected2 = viewProjectors.projectTurnsToTranscript(
    [{ id: "turn-idless", status: "inProgress", items: [{ type: "reasoning", summary: ["无 ID 思考首段继续追加"], status: "running" }] }],
    { threadRunning: true },
  );
  const idlessStep2 = idlessProjected2[0]?.activitySteps?.[0];
  assert.equal(idlessStep2?.id, idlessStep1.id, "无 ID 同项思考流式追加必须复用稳定 id");
  const pres2 = activityModel.summarizeActivitySteps([idlessStep2], true);
  const t2 = activityModel.computeActivityDisplayTransition({ current: t1.nextState, target: pres2, nowMs: 1100 });
  assert.equal(t2.action, "commit-inline", "无 id 的同项思考流式追加也须原地直通复用节点");
  assert.equal(t2.crossfadeMs, 0, "原地直通不得触发退场层动画");
  assert.equal(t2.nextState.committed?.text, "无 ID 思考首段继续追加");
  assert.equal(t2.nextState.committedAtMs, 1000, "同项思考追加须沿用起始停留时间");

  // 2) 高频刷新不推迟 320ms 空窗提示 & 同步骤恢复取消空窗计时（C2-1156, C2-1157 / :2670,2689）
  const gapRun = activityModel.summarizeActivitySteps(
    [{ id: "g1", kind: "dynamicToolCall", tool: "read_file", arguments: { path: "gap.js" }, title: "读取文件 · gap.js", status: "running", source: "claude" }],
    true,
  );
  let gapState = activityModel.computeActivityDisplayTransition({
    current: activityModel.createInitialActivityDisplayState(),
    target: gapRun,
    nowMs: 1000,
  }).nextState;
  const gapDone = activityModel.summarizeActivitySteps(
    [
      {
        id: "g1",
        kind: "dynamicToolCall",
        tool: "read_file",
        arguments: { path: "gap.js" },
        title: "读取文件 · gap.js",
        status: "completed",
        source: "claude",
      },
    ],
    true,
  );
  assert.equal(gapDone.kind, "idle-gap-thinking");
  let gapRes = activityModel.computeActivityDisplayTransition({ current: gapState, target: gapDone, nowMs: 1500, gapKey: gapDone.itemId });
  assert.equal(gapRes.action, "schedule-wait");
  assert.equal(gapRes.waitMs, 320);
  gapState = gapRes.nextState;
  let nowCursor = 1500;
  for (const stepMs of [100, 100, 80]) {
    nowCursor += stepMs;
    gapRes = activityModel.computeActivityDisplayTransition({ current: gapState, target: gapDone, nowMs: nowCursor, gapKey: gapDone.itemId });
    gapState = gapRes.nextState;
    assert.equal(gapState.committed?.text, gapRun.text, "320ms 宽限期满前不得提前切到正在思考");
  }
  assert.equal(gapRes.waitMs, 40, "重复重渲染下剩余时间必须精确倒数至首次进入空窗满 320ms");
  const gapFinal = activityModel.flushPendingActivityTransition(gapState, nowCursor + 40, false);
  assert.equal(gapFinal.nextState.committed?.text, "正在思考");

  const cmdRun1 = activityModel.summarizeActivitySteps([{ id: "c1", kind: "command", command: "ls", title: "ls", status: "running" }], true);
  let sameState = activityModel.computeActivityDisplayTransition({
    current: activityModel.createInitialActivityDisplayState(),
    target: cmdRun1,
    nowMs: 2000,
  }).nextState;
  const cmdGap = activityModel.summarizeActivitySteps([{ id: "c1", kind: "command", command: "ls", title: "ls", status: "completed" }], true);
  sameState = activityModel.computeActivityDisplayTransition({ current: sameState, target: cmdGap, nowMs: 2500, gapKey: cmdGap.itemId }).nextState;
  assert.ok(sameState.pending != null, "进入空窗后应挂起思考过渡");
  const cmdRun2 = activityModel.summarizeActivitySteps(
    [
      { id: "c1", kind: "command", command: "ls", title: "ls", status: "completed" },
      { id: "c2", kind: "command", command: "pwd", title: "pwd", status: "running" },
    ],
    true,
  );
  const recovered = activityModel.computeActivityDisplayTransition({ current: sameState, target: cmdRun2, nowMs: 2600 });
  assert.equal(recovered.nextState.pending, null, "同视觉步骤恢复后须清除挂起的空窗思考定时器");
  assert.equal(recovered.nextState.committed?.text, "正在运行命令");

  // 3) 收起外层时冲刷等待中的更新（C2-1163 / 16-ws-binary-media-collapsed:2854）
  activityGroupMod.clearActivityGroupUiStateForTest();
  assert.equal(typeof activityGroupMod.flushActivityGroupPendingTransitions, "function", "ActivityGroup 须导出外层收起冲刷函数");
  const foldGroupId = "turn-fold-activity-1";
  const foldBlockId = "cmd-group-1";
  const f1Pres = activityModel.summarizeActivitySteps([{ id: "f1", kind: "command", command: "ls", title: "ls", status: "running" }], true);
  const f2Pres = activityModel.summarizeActivitySteps(
    [
      { id: "f1", kind: "command", command: "ls", title: "ls", status: "completed" },
      { id: "f2", kind: "fileChange", title: "修改 f2-next.js", paths: ["f2-next.js"], status: "running" },
    ],
    true,
  );
  const foldT0 = activityModel.computeActivityDisplayTransition({
    current: activityModel.createInitialActivityDisplayState(),
    target: f1Pres,
    nowMs: 3000,
  });
  const foldT1 = activityModel.computeActivityDisplayTransition({ current: foldT0.nextState, target: f2Pres, nowMs: 3050 });
  assert.ok(foldT1.nextState.pending != null, "420ms 停留期内应存在挂起更新");
  const foldCache = activityGroupMod.readActivityGroupUiCache(foldGroupId, true);
  assert.ok(foldCache?.commandGroupStates instanceof Map, "ActivityGroupUiCache 须持稳中层 commandGroupStates 映射");
  foldCache.commandGroupStates.set(foldBlockId, foldT1.nextState);
  const flushedCount = activityGroupMod.flushActivityGroupPendingTransitions(foldGroupId, 3050, false);
  assert.equal(flushedCount, 1, "外层收起时须立即冲刷挂起过渡");
  const afterFoldState = foldCache.commandGroupStates.get(foldBlockId);
  assert.equal(afterFoldState?.pending, null, "外层收起时须立即清理挂起更新，不得在隐藏容器内滞留");
  assert.equal(afterFoldState?.committed?.text, "正在修改文件", "外层收起冲刷后须落盘最新标题文案");
  activityGroupMod.clearActivityGroupUiStateForTest();

  // 4) 正文悬停 4 类“显示更多输出”按钮 + 命令复制纯图标按钮 + 编辑器/终态报错/已编辑文件（C2-1148 / :1975 & :2152）
  const longText = "a".repeat(21_000);
  const cmdHtml = renderToStaticMarkup(
    React.createElement(toolOutputViewsMod.CommandShellBlock, { commandText: "cat big.log", outputText: longText, resetKey: "t3" }),
  );
  assertMatches(cmdHtml, /title="复制完整命令输出"/, "命令纯图标复制按钮须保留 title");
  const cmdMoreBtn = cmdHtml.match(/<button[^>]*>(?:<[^>]+>)*显示更多输出(?:<\/[^>]+>)*<\/button>/);
  assert.ok(cmdMoreBtn, "commandExecution 超长输出应渲染“显示更多输出”按钮");
  assertNotMatches(cmdMoreBtn[0], /\stitle="/, "commandExecution “显示更多输出”按钮不得设置原生 title");
  assertMatches(cmdMoreBtn[0], /aria-label="显示更多输出"/);

  for (const [label, el] of [
    ["genericTool", React.createElement(toolOutputViewsMod.GenericToolOutputBody, { output: longText, resetKey: "t1" })],
    ["reasoning", React.createElement(toolOutputViewsMod.ReasoningOutputBody, { text: longText, resetKey: "t2" })],
    ["fileChange", React.createElement(toolOutputViewsMod.PaginatedMarkdownOutputBody, { text: longText, resetKey: "t4" })],
  ]) {
    const html = renderToStaticMarkup(el);
    const btn = html.match(/<button[^>]*>(?:<[^>]+>)*显示更多输出(?:<\/[^>]+>)*<\/button>/);
    assert.ok(btn, `${label} 超长输出应渲染“显示更多输出”按钮`);
    assertNotMatches(btn[0], /\stitle="/, `${label} “显示更多输出”按钮不得设置原生 title`);
    assertMatches(btn[0], /aria-label="显示更多输出"/);
  }

  const editorHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, { item: { id: "m1", role: "user", text: "旧内容" }, onSave: () => {}, onCancel: () => {} }),
  );
  const cancelBtn = editorHtml.match(/<button[^>]*aria-label="取消编辑消息"[^>]*>/);
  assert.ok(cancelBtn, "行内编辑器须渲染带 aria-label=取消编辑消息 的取消按钮");
  assertNotMatches(cancelBtn[0], /\stitle="/, "行内编辑器“取消”按钮不得设置原生 title");

  const retryHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.TurnErrorNotice, {
      error: { code: "rate_limit", message: "请求过于频繁", canRetry: true },
      canRetry: true,
      onRetry: () => {},
    }),
  );
  const retryBtn = retryHtml.match(/<button[^>]*data-role="turn-error-retry-button"[^>]*>/);
  assert.ok(retryBtn);
  assertNotMatches(retryBtn[0], /\stitle="/, "终态报错带文字“重试”按钮不得设置原生 title");
  assertMatches(retryBtn[0], /aria-label="重试"/);

  const editedHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.EditedFilesSummaryCard, {
      files: ["a", "b", "c", "d"].map(n => ({ path: `/repo/src/${n}.js`, displayPath: `src/${n}.js`, kind: "update", additions: 1, deletions: 0 })),
    }),
  );
  assertMatches(editedHtml, /<summary[^>]*title="src\/a\.js"/, "已编辑文件行须保留路径悬停提示");
  const editedMore = editedHtml.match(/<button[^>]*data-role="edited-files-toggle-more"[^>]*>/);
  assert.ok(editedMore);
  assertNotMatches(editedMore[0], /\stitle="/, "已编辑文件“再显示 N 个文件”按钮不得设置原生 title");
  assertMatches(editedMore[0], /aria-label="再显示 1 个文件"/);

  // 消息底部纯图标操作按钮按 16-ws-binary-media-collapsed.case.mjs:2152 须保留 title（不破坏 LP-0216）
  const userActionHtml = renderToStaticMarkup(
    React.createElement(layersMod.MessageActionBar, {
      item: { id: "u-act-1", role: "user", text: "hi", turnId: "t1" },
      isUser: true,
      canCopy: true,
      canEdit: true,
      canFork: false,
      onCopy: () => {},
      onEdit: () => {},
    }),
  );
  assertMatches(userActionHtml, /data-action="copy"[^>]*title="复制用户消息"/);
  assertMatches(userActionHtml, /data-action="edit"[^>]*title="编辑并再次发送"/);
});

test("[LP-0240] Markdown <br> 安全渲染、压缩/审批锁定收敛运行分组与三实例问答已回答气泡方案 A（搬自 16-ws-binary-media-collapsed.case.mjs:1377,2707,3016）", async () => {
  const [{ Marked, Renderer, marked }, mdMod, { React, renderToStaticMarkup, activityGroupMod, rowMod, dockStageMod }] = await Promise.all([
    import("marked"),
    importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdownRenderer.ts"),
    loadWorkspaceSsrRuntime(),
  ]);

  // 1) C2-1145：Markdown <br>/<br/> 全部 22 条旧断言（16-ws-binary-media-collapsed:1377-1441）
  const renderer = mdMod.createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html }),
  });
  const tableMd = [
    "| 入口 | Codex | Antigravity |",
    "| --- | --- | --- |",
    "| 压缩 | 新建：**显示但禁用**<br>已有：显示并可用 | 新建：**显示但禁用**（刚修复）<br/>已有：主会话显示并可用<br />支持 `<br>` 字面<BR>换行 |",
  ].join("\n");
  const tableHtml = renderer.markdown(tableMd);
  assertMatches(tableHtml, /<strong>显示但禁用<\/strong><br>已有：显示并可用/, "表格单元格内 <br> 必须渲染为换行标签");
  assertMatches(tableHtml, /（刚修复）<br>已有：主会话显示并可用<br>支持 <code>&lt;br&gt;<\/code> 字面<br>换行/);
  assertNotMatches(tableHtml, /&lt;br&gt;已有：/);
  const blockHtml = renderer
    .markdownBlocks(tableMd)
    .blocks.map(b => b.renderHtml())
    .join("");
  assertMatches(blockHtml, /<strong>显示但禁用<\/strong><br>已有：显示并可用/);

  const bodyHtml = renderer.markdown("段落第一行<br>段落第二行\n\n- 列表一<br/>列表二\n\n<br>\n<br>\n\n尾段");
  assertMatches(bodyHtml, /<p>段落第一行<br>段落第二行<\/p>/);
  assertMatches(bodyHtml, /<li>列表一<br>列表二<\/li>/);
  assertMatches(bodyHtml, /<br><br>/);
  assertNotMatches(bodyHtml, /&lt;br/);

  const unsafeMd = '| 列 |\n| --- |\n| <br onclick="alert(1)"> <br/onclick=alert(1)> <br / onclick=1> <br//> <img src=x onerror=alert(1)> <div><br></div> |';
  const unsafeHtml = renderer.markdown(unsafeMd);
  const unsafeCell = unsafeHtml.match(/<td>([\s\S]*?)<\/td>/)?.[1] || "";
  assertMatches(unsafeCell, /&lt;br onclick=&quot;alert\(1\)&quot;&gt;/);
  assertMatches(unsafeCell, /&lt;br\/onclick=alert\(1\)&gt;/);
  assertMatches(unsafeCell, /&lt;br \/ onclick=1&gt;/);
  assertMatches(unsafeCell, /&lt;br\/\/&gt;/);
  assertMatches(unsafeCell, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assertMatches(unsafeCell, /&lt;div&gt;<br>&lt;\/div&gt;/);
  assertNotMatches(unsafeCell, /<(?:img|div|script)\b|<br\s+[^>]*>/i);

  assertMatches(renderer.markdown("[说明<br>文字](src/app.js)"), /说明&lt;br&gt;文字/);
  assertMatches(renderer.markdown("标题a<br>b", [], { inline: true }), /标题a&lt;br&gt;b/);
  const fileDocHtml = renderer.markdown("文档段落<br>换行\n\n| 列 |\n| --- |\n| 项1<br/>项2 |", [], { fileDocument: true });
  assertMatches(fileDocHtml, /文档段落<br>换行/);
  assertMatches(fileDocHtml, /项1<br>项2/);

  assertMatches(renderer.markdown("会话内容里的表格内容有<br> 我怀疑是ai生成错误的", [], { userMessage: true }), /&lt;br&gt;/);
  const userTableThenParaHtml = renderer.markdown("| A |\n| --- |\n| 行1<br>行2 |\n\n后续普通段落有<br>字面", [], { userMessage: true });
  assertMatches(userTableThenParaHtml, /<td>行1<br>行2<\/td>/);
  assertMatches(userTableThenParaHtml, /<p>后续普通段落有&lt;br&gt;字面<\/p>/);

  // 2) C2-1158：压缩和审批锁定时即使外层 details.open=false 也须立即收敛运行分组并清理挂起过渡（:2707-2729）
  activityGroupMod.clearActivityGroupUiStateForTest();
  assert.equal(typeof activityGroupMod.convergeActivityGroupOnLock, "function", "ActivityGroup 须导出压缩/审批锁定收敛函数");
  const lockGroupId = "turn-lock-activity-1";
  const lockBlockId = "cmd-group-1";
  const lockSteps = [
    { id: "l1", kind: "command", command: "cat a.js", title: "cat a.js", status: "completed" },
    { id: "l2", kind: "fileChange", title: "修改 b2.js", paths: ["b2.js"], status: "running" },
  ];
  const lockT0 = activityModel.computeActivityDisplayTransition({
    current: activityModel.createInitialActivityDisplayState(),
    target: activityModel.summarizeActivitySteps([{ id: "l1", kind: "command", command: "cat a.js", title: "cat a.js", status: "running" }], true),
    nowMs: 4000,
  });
  const lockT1 = activityModel.computeActivityDisplayTransition({
    current: lockT0.nextState,
    target: activityModel.summarizeActivitySteps(lockSteps, true),
    nowMs: 4050,
  });
  assert.equal(lockT1.nextState.committed?.active, true);
  assert.ok(lockT1.nextState.pending != null);
  const lockCache = activityGroupMod.readActivityGroupUiCache(lockGroupId, true);
  lockCache.commandGroupStates.set(lockBlockId, lockT1.nextState);
  const convergedCount = activityGroupMod.convergeActivityGroupOnLock(lockGroupId, [{ id: lockBlockId, steps: lockSteps }], 4050);
  assert.equal(convergedCount, 1, "压缩/审批锁生效时即使外层折叠也须收敛运行态");
  const afterLock = lockCache.commandGroupStates.get(lockBlockId);
  assert.equal(afterLock?.committed?.active, false, "锁定后运行态必须收敛为 false");
  assert.equal(afterLock?.pending, null, "锁定收敛后须清理挂起更新");
  const compactLockedHtml = renderToStaticMarkup(
    React.createElement(activityGroupMod.ActivityGroup, {
      groupId: lockGroupId,
      steps: lockSteps,
      running: true,
      compacting: true,
      collapsible: false,
      defaultOpen: true,
    }),
  );
  assertMatches(compactLockedHtml, /class="command-group[^"]*"[^>]*data-running="false"|data-running="false"[^>]*class="command-group/);
  assertNotMatches(compactLockedHtml, /class="command-group[^"]*\brunning\b/, "压缩锁生效时命令分组不得保留 .running 类");
  // LP-0240：外层 details.activity-group 在压缩锁/审批锁生效时也必须收敛 data-running="false" 且不含 aria-busy="true"
  assertMatches(
    compactLockedHtml,
    /data-activity-group-id="[^"]*"[^>]*data-running="false"/,
    'LP-0240：压缩锁生效时外层 details.activity-group 必须收敛为 data-running="false"',
  );
  const approvalLockedHtml = renderToStaticMarkup(
    React.createElement(activityGroupMod.ActivityGroup, {
      groupId: `${lockGroupId}-appr`,
      steps: lockSteps,
      running: true,
      pausedForApproval: true,
      collapsible: false,
      defaultOpen: true,
    }),
  );
  assertMatches(
    approvalLockedHtml,
    /data-activity-group-id="[^"]*"[^>]*data-running="false"/,
    'LP-0240：审批锁生效时外层 details.activity-group 必须收敛为 data-running="false"',
  );
  activityGroupMod.clearActivityGroupUiStateForTest();

  // 3) C2-1164：三实例问答卡片与已回答气泡方案 A（:3016-3214）
  assert.deepEqual(dockStageMod.splitQuestionOptionDisplay("仅提交源码 (Recommended) — 不推送不打包"), {
    label: "仅提交源码",
    description: "不推送不打包",
    recommended: true,
    recommendedPosition: "suffix",
  });
  assert.deepEqual(dockStageMod.splitQuestionOptionDisplay("普通方案 — 仅在无法使用（推荐）方案时选择"), {
    label: "普通方案",
    description: "仅在无法使用（推荐）方案时选择",
    recommended: false,
    recommendedPosition: null,
  });
  assert.deepEqual(dockStageMod.splitQuestionOptionDisplay("原生脚本（推荐） — 零依赖"), {
    label: "原生脚本",
    description: "零依赖",
    recommended: true,
    recommendedPosition: "suffix",
  });
  assert.deepEqual(dockStageMod.splitQuestionOptionDisplay("  (Recommended) 快速编译  "), {
    label: "快速编译",
    description: "",
    recommended: true,
    recommendedPosition: "prefix",
  });
  assert.deepEqual(dockStageMod.splitQuestionOptionDisplay("（推荐）"), {
    label: "（推荐）",
    description: "",
    recommended: false,
    recommendedPosition: null,
  });

  const manyOptions = Array.from({ length: 35 }, (_, idx) => `选项${idx + 1}`);
  const fixtures = {
    agyItem: {
      id: "agy-q1",
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: JSON.stringify([
          { question: "1. 技术栈基线？", options: ["(Recommended) 原生 ES Module", "React"] },
          {
            question: "2. 校验范围？",
            is_multi_select: true,
            options: ["(Recommended) 保留原 DOM 复用, 避免打断 hover", "启用 320ms 空窗宽限"],
          },
          { question: "3. 额外说明？", options: [] },
        ]),
      },
      questionAnswers: [
        { question: "1. 技术栈基线？", answer: "(Recommended) 原生 ES Module" },
        { question: "2. 校验范围？", answer: "(Recommended) 保留原 DOM 复用, 避免打断 hover, 启用 320ms 空窗宽限, 补测窄屏" },
        { question: "3. 额外说明？", answer: null },
      ],
    },
    claudeItem: {
      id: "claude-q1",
      type: "dynamicToolCall",
      source: "claude",
      tool: "AskUserQuestion",
      status: "completed",
      arguments: {
        questions: [{ header: "交互策略", question: "空窗如何处理？", options: [{ label: "延迟 320ms (Recommended)" }] }],
      },
      questionAnswers: [{ question: "空窗如何处理？", answer: "延迟 320ms (Recommended)", images: [{ url: "inline:pic1" }] }],
      remoteImages: [{ source: "inline:pic1", url: "/api/images/pic1" }],
    },
    dupQItem: {
      id: "dup-q1",
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: [
          { header: "前端", question: "确认范围？", options: [{ title: "React" }, { text: "Vue" }] },
          { header: "确认范围？", question: "确认范围？", is_multi_select: true, options: ["单测", "集成"] },
        ],
      },
      questionAnswers: [
        { question: "确认范围？", answer: "React, 仅改样式" },
        { question: "确认范围？", answer: "单测, 集成, " },
      ],
    },
    freeProseItem: {
      id: "free-q1",
      type: "dynamicToolCall",
      source: "antigravity",
      tool: "ask_question",
      status: "completed",
      arguments: {
        questions: [
          { question: "方案选择？", options: ["方案 A", "方案 B"] },
          { question: "自由说明？", options: [] },
        ],
      },
      questionAnswers: [
        { question: "方案选择？", answer: "自定义路线 — 优先兼容旧版（推荐）" },
        { question: "自由说明？", answer: "先做检查 — 再跑回归" },
      ],
    },
    manyItem: {
      id: "many-q1",
      type: "dynamicToolCall",
      source: "claude",
      tool: "AskUserQuestion",
      status: "completed",
      arguments: { questions: [{ question: "全选？", multiSelect: true, options: ["选项1", ...manyOptions] }] },
      questionAnswers: [{ question: "全选？", answer: `${manyOptions.slice(0, 34).join(", ")}, , ${manyOptions[34]}, ` }],
    },
  };

  assert.equal(typeof viewProjectors.extractClaudeQuestionReplies, "function", "workspaceViewProjectors 须导出 extractClaudeQuestionReplies");
  assert.equal(typeof rowMod.parseQuestionReplyEntries, "function", "ConversationMessageRow 须导出 parseQuestionReplyEntries");

  // 4a) Antigravity 问答投影为独立用户气泡（不进 activity）+ 前置推荐 + 内部逗号防误拆 + 补充标签 + 未回答
  const agyTurnItems = viewProjectors.projectTurnsToTranscript([{ id: "t-agy-q", status: "completed", items: [fixtures.agyItem] }], { backend: "antigravity" });
  assert.equal(agyTurnItems.length, 1);
  assert.equal(agyTurnItems[0].role, "user", "已完成带 questionAnswers 的 AGY 提问必须投影为独立用户气泡，不进工具折叠组");
  assert.equal(agyTurnItems[0].questionReplies?.[1]?.multi, true);
  assert.equal(agyTurnItems[0].questionReplies?.[1]?.options?.length, 2);
  const agyHtml = renderToStaticMarkup(React.createElement(rowMod.QuestionRepliesContent, { questionReplies: agyTurnItems[0].questionReplies }));
  assert.equal((agyHtml.match(/class="user-question-reply/g) || []).length, 3);
  assertMatches(agyHtml, /question-rec-badge--prefix[^>]*>推荐<\/span><span class="question-option-label-text[^"]*">原生 ES Module<\/span>/);
  assertMatches(
    agyHtml,
    /user-reply-multi-dot[^"]*"[^>]*><\/span><span[^>]*question-rec-badge--prefix[^>]*>推荐<\/span><span class="question-option-label-text[^"]*">保留原 DOM 复用, 避免打断 hover<\/span>/,
  );
  assertMatches(agyHtml, /启用 320ms 空窗宽限/);
  assertMatches(agyHtml, /user-reply-note-tag[^"]*">补充<\/span><span class="question-option-label-text[^"]*">补测窄屏<\/span>/);
  assertMatches(agyHtml, /user-reply-answer unanswered[^"]*">未回答<\/div>/);

  // 4b) Claude：header 轻标签 + 后缀推荐 + 回答附图透传 media
  const claudeTurnItems = viewProjectors.projectTurnsToTranscript([{ id: "t-cl-q", status: "completed", items: [fixtures.claudeItem] }], { backend: "claude" });
  assert.equal(claudeTurnItems.length, 1);
  assert.equal(claudeTurnItems[0].role, "user");
  assert.equal(claudeTurnItems[0].media?.[0]?.url, "/api/images/pic1", "Claude 回答附图须透传至用户消息 media 层");
  const claudeHtml = renderToStaticMarkup(React.createElement(rowMod.QuestionRepliesContent, { questionReplies: claudeTurnItems[0].questionReplies }));
  assertMatches(claudeHtml, /user-reply-header-tag[^"]*">交互策略<\/span>/);
  assertMatches(claudeHtml, /user-reply-question-text[^"]*">空窗如何处理？<\/span>/);
  assertNotMatches(claudeHtml, /<strong[^>]*class="user-reply-question[^"]*"[^>]*title="/, "题干不得设置原生 title");
  assertMatches(
    claudeHtml,
    /question-option-label-text[^"]*">延迟 320ms<\/span><span[^>]*class="question-rec-badge(?!\s*question-rec-badge--prefix)[^"]*"[^>]*>推荐<\/span>/,
  );

  // 4c) Codex：方案 A 说明拆层与后缀推荐 + 多行自由输入不误拆
  const codexHtml = renderToStaticMarkup(
    React.createElement(rowMod.QuestionRepliesContent, {
      questionReplies: [{ question: "构建产物范围？", answer: "仅提交源码 — 不执行推送与安装包构建 (Recommended)" }],
    }),
  );
  assertMatches(codexHtml, /question-option-label-text[^"]*">仅提交源码<\/span><span[^>]*class="question-rec-badge/);
  assertMatches(codexHtml, /user-reply-desc[^"]*">不执行推送与安装包构建<\/span>/);
  assertNotMatches(codexHtml, /<strong[^>]*class="user-reply-question[^"]*"[^>]*title="/);

  const codexMultiLineHtml = renderToStaticMarkup(
    React.createElement(rowMod.QuestionRepliesContent, {
      questionReplies: [{ question: "补充要求？", answer: "第一行：保持默认\n第二行：不要改动 — 保留原有配置" }],
    }),
  );
  assertNotMatches(codexMultiLineHtml, /user-reply-desc/, "多行自由输入不得按“ — ”误拆为说明");
  assertMatches(codexMultiLineHtml, /第一行：保持默认\n第二行：不要改动 — 保留原有配置/);

  // 5) 重复题干按槽位匹配 + 自由输入不误拆 + 35 项多选与冗余逗号
  const dupReplies = viewProjectors.extractClaudeQuestionReplies(fixtures.dupQItem);
  assert.equal(dupReplies[0].header, "前端");
  assert.equal(dupReplies[0].multi, false);
  assert.deepEqual([...dupReplies[0].options], ["React", "Vue"]);
  assert.equal(dupReplies[1].multi, true);
  const dupHtml = renderToStaticMarkup(React.createElement(rowMod.QuestionRepliesContent, { questionReplies: dupReplies }));
  assert.equal((dupHtml.match(/user-reply-header-tag/g) || []).length, 1, "header 与题干相同时不得重复渲染 header-tag");
  assertMatches(dupHtml, /user-reply-note-tag[^"]*">补充<\/span><span class="question-option-label-text[^"]*">仅改样式<\/span>/);

  const freeReplies = viewProjectors.extractClaudeQuestionReplies(fixtures.freeProseItem);
  const freeHtml = renderToStaticMarkup(React.createElement(rowMod.QuestionRepliesContent, { questionReplies: freeReplies }));
  assertNotMatches(freeHtml, /user-reply-desc/, "未命中已知选项的自由输入不得误拆为 .user-reply-desc");
  assertNotMatches(freeHtml, /question-rec-badge/, "未命中已知选项的自由输入不得误提取推荐徽标");
  assertMatches(freeHtml, /自定义路线 — 优先兼容旧版（推荐）/);
  assertMatches(freeHtml, /先做检查 — 再跑回归/);

  const manyReplies = viewProjectors.extractClaudeQuestionReplies(fixtures.manyItem);
  const manyHtml = renderToStaticMarkup(React.createElement(rowMod.QuestionRepliesContent, { questionReplies: manyReplies }));
  assert.equal((manyHtml.match(/class="user-reply-entry/g) || []).length, 35, "超过 32 项多选与冗余逗号应完整解析且不漏入补充");

  // 6) 对齐基线 6072e9be6：提问卡片与已回答气泡共用绿色 4px 圆角行内推荐徽标，且选项标签保持普通行内流（禁用 flex-wrap 以免长文本挤成单独一行）
  const prefixOptionHtml = renderToStaticMarkup(
    React.createElement(dockStageMod.QuestionOptionLabelContent, {
      label: "(Recommended) 保留现有架构并补充长文案边界用例以确保推荐标签与正文首行同行展示",
    }),
  );
  assertMatches(prefixOptionHtml, /class="question-option-copy[^"]*whitespace-normal[^"]*\[overflow-wrap:anywhere\]"/);
  assertMatches(prefixOptionHtml, /class="question-option-label block\b[^"]*"/);
  assertNotMatches(
    prefixOptionHtml,
    /class="question-option-label[^"]*\b(?:inline-flex|flex-wrap)\b/,
    "选项标签不得使用 inline-flex/flex-wrap 导致推荐徽标单独一行",
  );
  assertMatches(
    prefixOptionHtml,
    /class="question-rec-badge inline-block rounded-\[4px\] bg-\[color-mix\(in_srgb,var\(--green\)_14%,transparent\)\] px-\[5px\] py-0 align-\[1px\] text-\[0\.71429rem\] font-semibold leading-\[1\.45\] whitespace-nowrap text-\[color:color-mix\(in_srgb,var\(--green\)_72%,currentColor\)\] question-rec-badge--prefix ml-0 mr-\[5px\]"[^>]*>推荐<\/span><span class="question-option-label-text">/,
  );
  const suffixOptionHtml = renderToStaticMarkup(
    React.createElement(dockStageMod.QuestionOptionLabelContent, {
      label: "延迟 320ms 再切换到下一状态（推荐）",
    }),
  );
  assertMatches(
    suffixOptionHtml,
    /<span class="question-option-label-text">延迟 320ms 再切换到下一状态<\/span><span data-role="question-rec-badge" data-rec-position="suffix" class="question-rec-badge inline-block rounded-\[4px\] bg-\[color-mix\(in_srgb,var\(--green\)_14%,transparent\)\] px-\[5px\] py-0 align-\[1px\] text-\[0\.71429rem\] font-semibold leading-\[1\.45\] whitespace-nowrap text-\[color:color-mix\(in_srgb,var\(--green\)_72%,currentColor\)\] ml-\[5px\]">推荐<\/span>/,
  );
  assertMatches(
    agyHtml,
    /class="question-rec-badge inline-block rounded-\[4px\] bg-\[color-mix\(in_srgb,var\(--green\)_14%,transparent\)\][^"]*question-rec-badge--prefix ml-0 mr-\[5px\]"/,
    "已回答气泡须与问答卡片复用同一绿色 4px 圆角行内推荐徽标",
  );
});

test("[LP-0640] userDisplayContent 保留 displayText 原文并解析 Codex 异步问答回复与原生浏览器上下文包装（旧位置 user-content.js:66-177）", () => {
  // 0) projectTurnsToTranscript 必须把 Codex 异步问答回复投影到 questionReplies 且 text 为空（不显示裸 XML+JSON）
  const codexReplyRaw = `<send_user_message_question_reply>${JSON.stringify([
    { questionItemId: "q-1", question: "构建产物范围？", answer: "仅提交源码 — 不执行推送与安装包构建 (Recommended)" },
  ])}</send_user_message_question_reply>`;
  const projectedCodex = viewProjectors.projectTurnsToTranscript([
    { id: "t-codex-reply", status: "completed", items: [{ id: "u-codex-1", type: "userMessage", content: [{ type: "text", text: codexReplyRaw }] }] },
  ]);
  assert.equal(projectedCodex[0]?.role, "user");
  assert.equal(projectedCodex[0]?.text, "", "Codex 异步问答回复不得在正文显示裸 XML+JSON 原文");
  assert.equal(projectedCodex[0]?.questionReplies?.length, 1);
  assert.equal(projectedCodex[0]?.questionReplies?.[0]?.question, "构建产物范围？");

  assert.equal(typeof viewProjectors.resolveUserDisplayContent, "function", "workspaceViewProjectors 须导出 resolveUserDisplayContent");
  assert.equal(typeof viewProjectors.resolveMessageCopyText, "function", "workspaceViewProjectors 须导出 resolveMessageCopyText");

  // 1) quotedReferences + quotePromptText 优先保留纯提问正文
  const quotedDisplay = viewProjectors.resolveUserDisplayContent({
    type: "userMessage",
    quotedReferences: [{ kind: "message", text: "引文" }],
    quotePromptText: "请核对这段\n## My request:\n原文不截断",
    content: [{ type: "text", text: "引用包装" }],
  });
  assert.equal(quotedDisplay.text, "请核对这段\n## My request:\n原文不截断");
  assert.equal(quotedDisplay.questionReplies, null);

  // 2) 显式 displayText（含 null）保留原文，绝不二次裁剪（C3-0191）
  const explicitRaw = '<send_user_message_question_reply>[{"questionItemId":"q1","question":"示例","answer":"原文"}]</send_user_message_question_reply>';
  const explicitItem = { type: "userMessage", displayText: explicitRaw, content: [{ type: "text", text: `${explicitRaw}\n\n附加的本地文件和文件夹：\n"/a"` }] };
  assert.equal(viewProjectors.resolveUserDisplayContent(explicitItem).text, explicitRaw);
  assert.equal(viewProjectors.resolveUserDisplayContent(explicitItem).questionReplies, null);
  const nullDisplay = viewProjectors.resolveUserDisplayContent({ ...explicitItem, displayText: null });
  assert.equal(nullDisplay.text, explicitItem.content[0].text);
  assert.equal(nullDisplay.questionReplies, null);

  // 3) 无 displayText 时解析 Codex 异步问答回复 <send_user_message_question_reply> 为 questionReplies 用户气泡
  const parsedCodex = viewProjectors.resolveUserDisplayContent({ type: "userMessage", content: [{ type: "text", text: codexReplyRaw }] });
  assert.equal(parsedCodex.text, "");
  assert.equal(parsedCodex.questionReplies?.length, 1);
  assert.equal(parsedCodex.questionReplies?.[0]?.question, "构建产物范围？");
  assert.equal(parsedCodex.questionReplies?.[0]?.answer, "仅提交源码 — 不执行推送与安装包构建 (Recommended)");
  assert.equal(
    viewProjectors.resolveMessageCopyText({ type: "userMessage", content: [{ type: "text", text: codexReplyRaw }] }),
    "构建产物范围？\n仅提交源码 — 不执行推送与安装包构建 (Recommended)",
  );

  // 畸形 <send_user_message_question_reply> 原样保留文本
  const malformedRaw = "<send_user_message_question_reply>{bad json</send_user_message_question_reply>";
  const malformed = viewProjectors.resolveUserDisplayContent({ type: "userMessage", content: [{ type: "text", text: malformedRaw }] });
  assert.equal(malformed.text, malformedRaw);
  assert.equal(malformed.questionReplies, null);

  // 4) 含图片时剥离 nativeImageDescriptions，提取 nativeUserRequest 与 nativeBrowserComments
  const browserText = [
    "The next image shows the browser page at the time of Comment 1. The element the user selected is outlined in blue and marked by comment marker 1.",
    "# Browser comments:",
    "## Comment 1",
    "Target: button",
    "Comment:",
    "按钮太靠左了",
    "## My request for Codex:",
    "把按钮向右对齐",
  ].join("\n");
  const browserDisplay = viewProjectors.resolveUserDisplayContent({
    type: "userMessage",
    content: [
      { type: "image", url: "data:image/png;base64,AA==" },
      { type: "text", text: browserText },
    ],
  });
  assert.equal(browserDisplay.text, "按钮太靠左了\n\n把按钮向右对齐");

  const pageCtxText = "<page-comment-context>\nmeta\n</page-comment-context>\n## My request:\n修复页眉高度";
  assert.equal(viewProjectors.resolveUserDisplayContent({ type: "userMessage", content: [{ type: "text", text: pageCtxText }] }).text, "修复页眉高度");
});

test("[LP-0116] 纯文件/文件夹可靠发送、旧服务能力拦截、跨轮接替与附件展示元数据边界（搬自 07-ownership-deletion-send-recovery.case.mjs:3754,3876,3906,3956,3991,4016,4060）", async () => {
  const [transcriptEventsMod, historyMod, coreStateMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/transcript-events.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts"),
  ]);

  const localFiles = [
    { kind: "file", name: "需求说明.txt", size: 6, files: [{ path: "需求说明.txt", data: Buffer.from("hello\n").toString("base64") }], directories: [] },
    { kind: "folder", name: "素材", size: 3, files: [{ path: "素材/a.txt", data: Buffer.from("abc").toString("base64") }], directories: [] },
    { kind: "folder", name: "空文件夹", size: 0, files: [], directories: [] },
  ];

  // 1) C2-0664：支持 localFileInput 时纯文件/文件夹走可靠发送，确认前不显示正文，确认后渲染 mention 胶囊；旧服务不支持时拦截并提示「附件已保留」
  let resolveSend = null;
  const requestStarted = Promise.withResolvers();
  const okFx = await makeComposerRuntimeFixture({
    capabilities: { localFileInput: true },
    onCallJson: (_url, body, opts) =>
      new Promise(resolve => {
        resolveSend = () =>
          resolve({
            requestId: opts?.idempotencyKey ?? "req-files-1",
            state: "completed",
            result: { ok: true, threadId: "main", clientUserMessageId: body.clientUserMessageId, deliveryState: "accepted" },
          });
        requestStarted.resolve();
      }),
  });
  try {
    sentDisplay.clearSentMessageDisplays("main");
    const sendPromise = okFx.composer.submitMessage({
      creating: false,
      threadId: "main",
      backend: "codex",
      draft: { text: "", files: localFiles },
    });
    await requestStarted.promise;
    await Promise.resolve();
    assert.equal(okFx.calls.length, 1);
    assert.equal(okFx.calls[0].body.prompt, "");
    assert.deepEqual(okFx.calls[0].body.files, localFiles);
    assert.equal(okFx.receiptStore.getState().owners.main?.confirmedMessages.length ?? 0, 0, "回执确认前不得写入已确认正文");
    resolveSend();
    const outcome = await sendPromise;
    assert.equal(outcome.status, "completed");
    sentDisplay.confirmSendDisplay(
      { threadId: "main", clientUserMessageId: outcome.clientMessageId, prompt: "", files: localFiles },
      { ok: true, threadId: "main", clientUserMessageId: outcome.clientMessageId, deliveryState: "accepted" },
    );
    const confirmedItems = sentDisplay
      .withSentMessageDisplays([], "main")
      .flatMap(t => t.items || [])
      .filter(i => i.type === "userMessage");
    assert.equal(confirmedItems.length, 1);
    assert.deepEqual(
      confirmedItems[0].content.map(p => p.type),
      ["mention", "mention", "mention"],
    );
    assert.deepEqual(
      confirmedItems[0].content.map(p => p.name),
      ["需求说明.txt", "素材", "空文件夹"],
    );
    assert.equal(
      confirmedItems[0].content.some(p => p.type === "text"),
      false,
    );
  } finally {
    sentDisplay.clearSentMessageDisplays("main");
    okFx.restoreSession();
  }

  const oldFx = await makeComposerRuntimeFixture({ capabilities: {} });
  try {
    const blocked = await oldFx.composer.submitMessage({
      creating: false,
      threadId: "main",
      backend: "codex",
      draft: { text: "", files: localFiles },
    });
    assert.equal(oldFx.calls.length, 0, "旧服务不支持 localFileInput 时不得发起发送请求");
    assert.equal(blocked.status, "failed");
    assertMatches(blocked.error, /附件已保留/, "旧服务拦截文件发送必须提示「附件已保留」");
  } finally {
    oldFx.restoreSession();
  }

  // 2) C2-0667：重进成功消息缓存后原生跨轮接替，短暂空历史不删已显示消息（:3876）
  const prevDisplaySession = coreStateMod.session;
  coreStateMod.setSession({ device: { id: "dev-lpk-01" }, readOnly: false, capabilities: { localFileInput: true } });
  try {
    for (const remoteHistoryContext of [false, true]) {
      sentDisplay.clearSentMessageDisplays("main");
      const cached = {
        id: "cached-input",
        type: "userMessage",
        clientId: "cache-client",
        remotePendingInput: true,
        remoteConfirmedInput: true,
        remoteDirectSend: true,
        content: [
          { type: "text", text: "已成功消息" },
          { type: "image", url: "data:image/png;base64,AA==" },
        ],
      };
      const turns = [
        { id: "cached-turn", status: "completed", items: [cached] },
        {
          id: "native-turn",
          status: "completed",
          items: [{ id: "native-input", type: "userMessage", clientId: "cache-client", remoteHistoryContext, content: [] }],
        },
      ];
      const messages = sentDisplay
        .withSentMessageDisplays(turns, "main")
        .flatMap(t => t.items || [])
        .filter(i => i.type === "userMessage");
      assert.equal(messages.length, 1, "分页补回的原生输入也应接替缓存中的成功副本");
      assert.equal(messages[0].id, "native-input");
      assert.equal(messages[0].content.length, 2);
      const afterEmpty = sentDisplay
        .withSentMessageDisplays([], "main")
        .flatMap(t => t.items || [])
        .filter(i => i.type === "userMessage");
      assert.equal(afterEmpty.length, 1, "原生接替后短暂空历史也不能删除已显示消息");
    }
    sentDisplay.clearSentMessageDisplays("main");

    // 3) C2-0668：Claude 和 AGY 文件展示原文随原生接替与历史重读保留，普通路径引用不被隐藏（:3906）
    for (const backend of ["claude", "antigravity"]) {
      for (const prompt of ["查看第一行", ""]) {
        sentDisplay.clearSentMessageDisplays("main");
        const files = [
          { kind: "file", name: "SKILL (1).md", path: "/fixture/SKILL (1).md" },
          { kind: "folder", name: "中文目录", path: "/fixture/中文目录" },
        ];
        const transport = `${prompt}\n\n附加的本地文件和文件夹：\n"/fixture/SKILL (1).md"\n"/fixture/中文目录"`;
        const payload = { threadId: "main", clientUserMessageId: `${backend}-files`, prompt, files };
        sentDisplay.confirmSendDisplay(payload, { ok: true, threadId: "main", turnId: "native-turn", deliveryState: "accepted" });
        const beforeNative = sentDisplay
          .withSentMessageDisplays([], "main")
          .flatMap(t => t.items || [])
          .filter(i => i.type === "userMessage");
        assert.equal(beforeNative[0].content.filter(p => p.type === "mention").length, 2);
        const native = {
          id: "native-user",
          type: "userMessage",
          clientId: payload.clientUserMessageId,
          content: [{ type: "text", text: transport }],
          displayText: prompt,
          fileAttachments: files,
        };
        const adopted = sentDisplay
          .withSentMessageDisplays([{ id: "native-turn", items: [native] }], "main")
          .flatMap(t => t.items || [])
          .filter(i => i.type === "userMessage");
        assert.equal(adopted.length, 1);
        assert.equal(adopted[0].fileAttachments.length, 2);
        assert.equal(viewProjectors.resolveUserDisplayContent(adopted[0]).text, prompt);
        assert.equal(viewProjectors.resolveMessageCopyText(adopted[0]), prompt);
        assert.equal(adopted[0].content[0].text, transport, "展示不能改写原生输入");
        sentDisplay.clearSentMessageDisplays("main");
        const reloaded = sentDisplay
          .withSentMessageDisplays([{ id: "native-turn", items: [JSON.parse(JSON.stringify(native))] }], "main")
          .flatMap(t => t.items || [])
          .filter(i => i.type === "userMessage");
        assert.equal(reloaded[0].fileAttachments.length, 2, "重开不能依赖发送窗口缓存");
        assert.equal(viewProjectors.resolveUserDisplayContent(reloaded[0]).text, prompt);
        const quote = { type: "userMessage", content: [{ type: "text", text: transport }] };
        assert.equal(viewProjectors.resolveUserDisplayContent(quote).text, transport, "没有后端核对信息时保留原文");
      }
    }
    sentDisplay.clearSentMessageDisplays("main");

    // 4) C2-0669 & C2-0671：附件展示元数据仅随相同正文合并；不同消息与明确失效不复用旧元数据（:3956,4016）
    const prevItem = {
      id: "user",
      type: "userMessage",
      content: [{ type: "text", text: "原生路径块" }],
      displayText: "原问题",
      fileAttachments: [{ kind: "folder", name: "目录", path: "/fixture/目录" }],
    };
    const unchanged = transcriptEventsMod.mergeItemProjection(prevItem, { id: "user", type: "userMessage", content: structuredClone(prevItem.content) });
    assert.equal(unchanged.displayText, "原问题");
    assert.equal(unchanged.fileAttachments.length, 1);
    const changed = transcriptEventsMod.mergeItemProjection(prevItem, { id: "user", type: "userMessage", content: [{ type: "text", text: "新问题" }] });
    assert.equal(changed.displayText, undefined);
    assert.equal(changed.fileAttachments, undefined);
    const enriched = transcriptEventsMod.mergeItemProjection(prevItem, {
      id: "user",
      type: "userMessage",
      content: [{ type: "text", text: "新原生路径块" }],
      displayText: "",
      fileAttachments: [{ kind: "file", name: "新附件", path: "/fixture/new" }],
    });
    assert.equal(enriched.displayText, "");
    assert.equal(enriched.fileAttachments[0].name, "新附件");

    const prevOne = {
      id: "one",
      type: "userMessage",
      displayText: "原问题",
      content: [{ type: "text", text: "同一文字" }],
      fileAttachments: [{ name: "file", path: "/fixture/file" }],
    };
    const foreign = transcriptEventsMod.mergeItemProjection(prevOne, { id: "two", type: "userMessage", content: prevOne.content });
    assert.equal(foreign.displayText, undefined);
    assert.equal(foreign.fileAttachments, undefined, "文字相同不足以借用另一条消息的附件");
    const invalidated = transcriptEventsMod.mergeItemProjection(prevOne, {
      id: "one",
      type: "userMessage",
      content: prevOne.content,
      displayText: null,
      fileAttachments: [],
    });
    assert.equal(invalidated.displayText, null);
    assert.equal(invalidated.fileAttachments.length, 0);

    // 5b) sent-display 接替边界：服务端显式返回 fileAttachments: []（如 Codex Desktop 图片双写去重清空或附件失效撤回）时，
    // 不得回填旧副本的 fileAttachments；仅当新条目完全省略 fileAttachments 字段时才保留旧附件。
    {
      const threadKey = "sent-display-empty-files-boundary";
      sentDisplay.clearSentMessageDisplays(threadKey);
      const staleFiles = [{ kind: "file", name: "codex-clipboard-dup.png", path: "C:/tmp/codex-clipboard-dup.png" }];
      const msgPayload = {
        threadId: threadKey,
        clientUserMessageId: "client-empty-files",
        prompt: "看图",
        fileAttachments: staleFiles,
      };
      sentDisplay.rememberSendDisplay(msgPayload);
      sentDisplay.confirmSendDisplay(msgPayload, {
        ok: true,
        threadId: threadKey,
        turnId: "t-boundary",
        clientUserMessageId: msgPayload.clientUserMessageId,
        deliveryState: "accepted",
      });
      const clearedResult = sentDisplay.withSentMessageDisplays(
        [
          {
            id: "t-boundary",
            status: "completed",
            items: [
              {
                id: "u-boundary",
                type: "userMessage",
                clientId: msgPayload.clientUserMessageId,
                content: [{ type: "text", text: "看图" }],
                fileAttachments: [],
              },
            ],
          },
        ],
        threadKey,
      );
      assert.deepEqual(clearedResult[0].items[0].fileAttachments, [], "显式 fileAttachments: [] 不得被 sent-display 旧副本覆盖复活");
      // 重新构造带旧附件的发送副本，核验省略 fileAttachments 字段时仍会继承旧副本附件
      sentDisplay.clearSentMessageDisplays(threadKey);
      sentDisplay.rememberSendDisplay(msgPayload);
      sentDisplay.confirmSendDisplay(msgPayload, {
        ok: true,
        threadId: threadKey,
        turnId: "t-boundary",
        clientUserMessageId: msgPayload.clientUserMessageId,
        deliveryState: "accepted",
      });
      const omittedResult = sentDisplay.withSentMessageDisplays(
        [
          {
            id: "t-boundary",
            status: "completed",
            items: [
              {
                id: "u-boundary",
                type: "userMessage",
                clientId: msgPayload.clientUserMessageId,
                content: [{ type: "text", text: "看图" }],
              },
            ],
          },
        ],
        threadKey,
      );
      assert.deepEqual(omittedResult[0].items[0].fileAttachments, staleFiles, "省略 fileAttachments 字段时仍须保留旧附件");
      sentDisplay.clearSentMessageDisplays(threadKey);
    }

    // 5) C2-0670：已核对原文不再解释为 Codex 包装，复制和编辑保留用户完整内容（:3991）
    for (const text of [
      "这是文档示例\n## My request:\n保留标题之前的内容",
      "# Browser comments:\n## Comment 1\nComment:\n这也是原文\n## My request:\n末尾",
      '<send_user_message_question_reply>[{"questionItemId":"q","question":"示例","answer":"原文"}]</send_user_message_question_reply>',
    ]) {
      const item = {
        type: "userMessage",
        displayText: text,
        content: [{ type: "text", text: `${text}\n\n附加的本地文件和文件夹：\n"/fixture/file"` }],
      };
      assert.equal(viewProjectors.resolveUserDisplayContent(item).text, text);
      assert.equal(viewProjectors.resolveMessageCopyText(item), text);
      const unavailable = { ...item, displayText: null, fileAttachments: [] };
      assert.equal(viewProjectors.resolveUserDisplayContent(unavailable).text, item.content[0].text, "暂存核对失败时应完整展示原生文本，不能再次剥离用户标题");
    }

    // 6) C2-0673：主会话和侧边会话长轮次分页输入接替发送副本，附件、回复顺序与分页锚点保持一致（:4060）
    for (const kind of ["main", "side"]) {
      for (const withImage of [false, true]) {
        for (const receiptFirst of [false, true]) {
          sentDisplay.clearSentMessageDisplays(kind);
          const image = { url: "data:image/png;base64,AA==" };
          const payload = { threadId: kind, clientUserMessageId: "page-client", prompt: "生成效果图", images: withImage ? [image] : [] };
          const receipt = { ok: true, threadId: kind, turnId: "long-turn", clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" };
          const input = {
            id: "native-input",
            type: "userMessage",
            clientId: payload.clientUserMessageId,
            content: [{ type: "text", text: payload.prompt }, ...(withImage ? [{ type: "image", url: image.url }] : [])],
          };
          const items = [
            input,
            ...Array.from({ length: 82 }, (_, index) => ({ id: `tool-${index}`, type: "commandExecution", status: "completed", command: "echo check" })),
            { id: "final", type: "agentMessage", text: "效果图已生成", phase: "final_answer" },
          ];
          const stateTurns = new Map();
          const paneState = {
            selectedId: kind,
            thread: null,
            turns: stateTurns,
            turnVersions: new Map(),
            itemVersions: new Map(),
            turnFieldVersions: new Map(),
            partialItems: new Map(),
            transcriptEvents: new Map(),
          };
          sentDisplay.rememberSendDisplay(payload);
          if (receiptFirst) sentDisplay.confirmSendDisplay(payload, receipt);
          let turn = historyMod.mergeHistoryTurn(
            {
              id: "long-turn",
              status: "completed",
              items: [{ ...input, remoteHistoryContext: true }, ...items.slice(-40)],
              itemsPageComplete: true,
              itemsComplete: false,
              itemsNextCursor: "older-page",
            },
            0,
            { state: paneState },
          );
          stateTurns.set(turn.id, turn);
          if (!receiptFirst) {
            sentDisplay.withSentMessageDisplays([turn], kind);
            sentDisplay.confirmSendDisplay(payload, receipt);
          }
          const checkDisplay = () => {
            const displayed = sentDisplay.withSentMessageDisplays([turn], kind)[0].items;
            const messages = displayed.filter(item => item.type === "userMessage");
            assert.equal(messages.length, 1, `${kind} 的分页输入不能在回复后再显示一份`);
            assert.equal(messages[0].id, input.id);
            assert.equal(messages[0].remotePendingInput, undefined);
            assert.equal(messages[0].content.filter(part => part.type === "image").length, withImage ? 1 : 0);
            assert.equal(displayed[0].id, input.id);
            assert.equal(displayed.at(-1).id, "final");
          };
          checkDisplay();
          assert.equal(turn.items.length, 41, "发送副本接替不修改历史源数组");
          assert.equal(turn.items[0].remoteHistoryContext, true, "保留分页标记，不能把补回输入当作游标");
          assert.equal(turn.itemsCursorAnchor, items.at(-40).id);
          for (const [page, next] of [
            [items.slice(4, 44), "first-page"],
            [items.slice(0, 4), null],
          ]) {
            turn = historyMod.mergeHistoryTurn({ id: turn.id, items: page, itemsPageComplete: true, itemsComplete: next === null, itemsNextCursor: next }, 0, {
              older: true,
              beforeId: turn.itemsCursorAnchor,
              state: paneState,
            });
            stateTurns.set(turn.id, turn);
            checkDisplay();
          }
          assert.deepEqual(
            turn.items.map(item => item.id),
            items.map(item => item.id),
          );
          assert.equal(turn.itemsComplete, true);
          assert.equal(turn.itemsNextCursor, null);
          sentDisplay.clearSentMessageDisplays(kind);
        }
      }
    }
  } finally {
    sentDisplay.clearSentMessageDisplays("main");
    sentDisplay.clearSentMessageDisplays("side");
    coreStateMod.setSession(prevDisplaySession);
  }
});

test("[LP-0459] 阻塞问答漏答跳题、权限请求仅本轮授予与 MCP 工具审批 unsupported/persist:always（旧位置 approvals.js:661-740）", async () => {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  // 1) 阻塞问答：allOptionsOnly 左侧「取消」aria「取消此次提问」，主按钮「提交回答」漏答自动跳回并提示「请回答所有问题」
  const qCardSrc = readSource(CONV_DIR, "QuestionDeckCard.tsx");
  const qPartsSrc = readSource(CONV_DIR, "QuestionDeckParts.tsx");
  assert.match(qPartsSrc, /allOptionsOnly \? "取消此次提问" : "跳过此次问答"/);
  assert.match(qPartsSrc, /"提交所有问题的回答"/);
  assert.match(qCardSrc, /showToast\("请回答所有问题"/);
  const projectedQ = viewProjectors.projectDockEntries(
    [],
    [
      {
        id: "q-agy-1",
        method: "item/tool/requestUserInput",
        kind: "question",
        status: "pending",
        params: {
          questions: [
            { id: "step-1", question: "选择环境", optionsOnly: true, options: [{ value: "dev", label: "开发" }] },
            { id: "step-2", question: "选择区域", optionsOnly: true, options: [{ value: "cn", label: "国内" }] },
          ],
        },
      },
    ],
  );
  assert.equal(projectedQ.questions[0].allOptionsOnly, true);
  assert.equal(projectedQ.questions[0].allowSkip, true);
  assert.equal(approvalModel.findFirstUnansweredRequiredIndex(projectedQ.questions[0].questions, { "step-2": ["cn"] }, {}), 0);

  // 2) OPT-020：Codex 权限请求 item/permissions/requestApproval 开放本轮与本会话授予；MCP 工具审批不展示工具参数区并统一接入双轨拆分底栏
  const permRaw = {
    id: "perm-1",
    method: "item/permissions/requestApproval",
    kind: "permission",
    status: "pending",
    params: {
      permissions: { network: ["example.com"] },
      availableDecisions: ["accept", "acceptForSession", "decline"],
      allowAlways: true,
    },
  };
  const mcpUnsupportedRaw = {
    id: "mcp-unsupported",
    method: "mcpServer/elicitation/request",
    kind: "mcp",
    status: "pending",
    params: {
      mode: "form",
      serverName: "codex_apps",
      message: "执行受限工具",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        connector_id: "connector_20205bf7d4e99a89d7154bb849718324",
        tool_params: { action: "run" },
        persist: ["session"],
      },
    },
  };
  const mcpSupportedRaw = {
    id: "mcp-supported",
    method: "mcpServer/elicitation/request",
    kind: "mcp",
    status: "pending",
    params: {
      mode: "form",
      serverName: "github",
      message: "允许写入仓库标签？",
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        connector_id: "conn-gh",
        tool_params: { repo: "Elves" },
        tool_params_display: [{ name: "repo", display_name: "仓库", value: "Elves" }],
        persist: ["session", "always"],
        riskLevel: "high",
        subtitle: "将修改远端标签",
      },
    },
  };
  const projected = viewProjectors.projectDockEntries([permRaw, mcpUnsupportedRaw, mcpSupportedRaw], []);
  const permItem = projected.approvals[0];
  assert.deepEqual(permItem.availableDecisions, ["accept", "acceptForSession", "decline"], "OPT-020：权限请求开放本会话授予");
  assert.equal(permItem.allowAlways, true);

  const mcpUnsupItem = projected.approvals[1];
  assert.equal(mcpUnsupItem.mcpToolApproval?.unsupported, true);

  const mcpSupItem = projected.approvals[2];
  assert.equal(mcpSupItem.mcpToolApproval?.unsupported, false);
  assert.deepEqual(mcpSupItem.mcpToolApproval?.persist, ["session", "always"]);
  assert.equal(mcpSupItem.title, "允许写入仓库标签？");
  assert.equal(mcpSupItem.riskLevel, "high");
  assert.equal(mcpSupItem.parameters, undefined, "OPT-020：审批卡不再展示工具参数折叠区");

  // 3) approvalController：权限请求支持 turn / session；MCP 工具审批区分 persist: "session" 与 "always"
  const calls = [];
  const approval = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    transport: {
      requestJson: async (reqPath, body) => {
        calls.push({ path: reqPath, body });
        return { state: "completed", result: { ok: true, requests: [] } };
      },
    },
  });
  await approval.submitApproval("main", "t-lp0459", permRaw, { decision: "allow_once" });
  await approval.submitApproval("main", "t-lp0459", permRaw, { decision: "deny" });
  await approval.submitApproval("main", "t-lp0459", permRaw, { decision: "allow_always" });
  assert.deepEqual(calls[0].body.response, { grant: true, scope: "turn" });
  assert.deepEqual(calls[1].body.response, { grant: false, scope: "turn" });
  assert.deepEqual(calls[2].body.response, { grant: true, scope: "session" }, "OPT-020：权限请求本会话授予提交 scope: session");

  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, { decision: "allow_always", optionId: "session" });
  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, { decision: "allow_always", optionId: "always" });
  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, { decision: "deny" });
  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, { decision: "allow_once" });
  assert.deepEqual(calls[3].body.response, { action: "accept", content: {}, _meta: { persist: "session" } });
  assert.deepEqual(calls[4].body.response, { action: "accept", content: {}, _meta: { persist: "always" } });
  assert.deepEqual(calls[5].body.response, { action: "decline", content: null, _meta: null });
  assert.deepEqual(calls[6].body.response, { action: "accept", content: {}, _meta: null });

  // 4) ApprovalActionParts.tsx + approvalDecisionPlan.ts：unsupported MCP 不渲染按钮；supported MCP 与权限请求统一交由双轨拆分计划
  const rt = await loadWorkspaceSsrRuntime();
  const actionPartsMod = await rt.server.ssrLoadModule("/src/workspace/conversation/ApprovalActionParts.tsx");
  const decisionPlanMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalDecisionPlan.ts");
  const baseFooterParams = {
    locked: false,
    readOnly: false,
    backendOnline: true,
    planFeedbackValue: "",
    onPlanFeedbackChange: () => {},
    onRequestConfirm: () => {},
  };

  const unsupTree = actionPartsMod.renderSpecialApprovalFooter({ ...baseFooterParams, approval: mcpUnsupItem });
  assert.match(rt.renderToStaticMarkup(unsupTree), /此工具授权需要在对应原生客户端核对并处理。/);

  assert.equal(
    actionPartsMod.renderSpecialApprovalFooter({ ...baseFooterParams, approval: mcpSupItem }),
    undefined,
    "OPT-020：支持的 MCP 工具审批交由统一双轨底栏处理",
  );
  const mcpPlan = decisionPlanMod.resolveApprovalDecisionPlan(mcpSupItem);
  assert.equal(mcpPlan.primaryAllow?.label, "允许一次");
  assert.equal(mcpPlan.secondaryAllowSession[0]?.optionId, "session");
  assert.equal(mcpPlan.secondaryAllowPersist[0]?.optionId, "always");
  assert.equal(mcpPlan.primaryDeny?.label, "拒绝");
  assert.equal(mcpPlan.secondaryDeny[0]?.decision, "cancel_turn");

  const beforeUiCalls = calls.length;
  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, {
    decision: mcpPlan.secondaryAllowSession[0].decision,
    optionId: mcpPlan.secondaryAllowSession[0].optionId,
  });
  await approval.submitApproval("main", "t-lp0459", mcpSupportedRaw, {
    decision: mcpPlan.secondaryAllowPersist[0].decision,
    optionId: mcpPlan.secondaryAllowPersist[0].optionId,
  });
  assert.deepEqual(calls[beforeUiCalls].body.response._meta, { persist: "session" });
  assert.deepEqual(calls[beforeUiCalls + 1].body.response._meta, { persist: "always" });

  assert.equal(actionPartsMod.renderSpecialApprovalFooter({ ...baseFooterParams, approval: permItem }), undefined, "OPT-020：权限请求交由统一双轨底栏处理");
  const permPlan = decisionPlanMod.resolveApprovalDecisionPlan(permItem);
  assert.equal(permPlan.primaryAllow?.label, "允许一次");
  assert.equal(permPlan.secondaryAllowSession[0]?.label, "本会话授予");
  assert.equal(permPlan.primaryDeny?.label, "拒绝");
});

test("[LP-0138] 压缩提示行多态展示、展开态同次持久化复用、AGY 摘要用量、锚点定位与 Claude 目标原文折叠（搬自 05-goal-queue-compaction.case.mjs:3945-4386）", async () => {
  const transcriptEventsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/transcript-events.ts");
  const historyStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history-state.ts");
  const renderEvent = item => {
    const p = viewProjectors.buildTranscriptEventPresentation(item);
    return { ...p, ariaLabel: p.description ? `${p.label}。${p.description}` : p.label };
  };

  // 1) C2-0508（:3945）：Claude 压缩各阶段文案不写死执行器且保留原生统计
  const base = { id: "operation", type: "contextCompaction", remoteCompactionLifecycle: true, status: "inProgress", startedAtMs: 1000 };
  const live = renderEvent(base);
  assert.match(live.label, /正在压缩上下文/);
  assert.doesNotMatch(live.ariaLabel, /Codex|Claude|Antigravity/);
  assert.doesNotMatch(live.description, /正在缩短较早/);
  // 三类实例同一压缩状态下的标题与状态说明必须完全一致，不按实例区分文案
  const statusMatrix = [
    { status: "inProgress", completed: false },
    { status: "inProgress", completed: false, phase: "stopping" },
    { status: "unknown" },
    { status: "completed", completed: true },
    { status: "completed", completed: true, source: "automatic" },
    { status: "failed", completed: true },
    { status: "interrupted", completed: true },
    { status: "completed", completed: true, outcome: "noop" },
  ];
  for (const statePatch of statusMatrix) {
    const byBackend = ["codex", "claude", "antigravity"].map(backend => {
      const p = renderEvent({ ...base, backend, compactionQueueSendReason: "", ...statePatch });
      return { label: p.label, lead: p.description.split("\n")[0] };
    });
    assert.deepEqual(byBackend[1], byBackend[0], `Claude 与 Codex 在 ${JSON.stringify(statePatch)} 下压缩文案必须一致`);
    assert.deepEqual(byBackend[2], byBackend[0], `Antigravity 与 Codex 在 ${JSON.stringify(statePatch)} 下压缩文案必须一致`);
    assert.doesNotMatch(byBackend[0].lead, /Codex|Claude|Antigravity/);
  }
  assert.match(renderEvent({ ...base, phase: "stopping" }).label, /正在停止压缩/);
  const unk = renderEvent({ ...base, status: "unknown" });
  assert.match(unk.label, /压缩结果待确认/);
  assert.equal(unk.role, "note");
  const doneAuto = renderEvent({ ...base, status: "completed", completed: true, source: "automatic", preTokens: 21279, postTokens: 5086, durationMs: 105521 });
  assert.match(doneAuto.label, /上下文已自动压缩/);
  assert.match(doneAuto.ariaLabel, /压缩前：21\.3k\n压缩后：5\.1k[\s\S]*压缩耗时：1m45s/);
  assert.match(renderEvent({ ...base, status: "interrupted", completed: true }).label, /已中断/);
  assert.match(renderEvent({ ...base, status: "failed", completed: true }).label, /失败/);
  assert.match(renderEvent({ ...base, status: "completed", completed: true, outcome: "noop" }).label, /无需压缩/);

  // 2) C2-0509（:3984）：同次压缩刷新/卸载重挂复用展开态，不同压缩事件换身份并重置展开态
  assert.equal(typeof viewProjectors.resolveTranscriptEventReuseKey, "function", "必须提供事件行 reuseKey 生成器");
  assert.equal(typeof viewProjectors.setPinnedEventTooltip, "function", "必须提供事件详情固定展开态持久化");
  viewProjectors.clearPinnedEventTooltipsForTest();
  const compactKey = viewProjectors.resolveTranscriptEventReuseKey({ id: "compact-live", type: "contextCompaction" });
  const otherKey = viewProjectors.resolveTranscriptEventReuseKey({ id: "another-compaction", type: "contextCompaction" });
  assert.notEqual(compactKey, otherKey);
  viewProjectors.setPinnedEventTooltip(compactKey, true);
  assert.equal(viewProjectors.isPinnedEventTooltip(compactKey), true, "同次压缩刷新/重挂保持展开状态");
  assert.equal(viewProjectors.isPinnedEventTooltip(otherKey), false, "不同压缩事件不能沿用旧气泡展开态");
  const refreshed = renderEvent({
    id: "compact-live",
    type: "contextCompaction",
    status: "inProgress",
    completed: false,
    compactionModel: "compression-model",
    preTokens: 20000,
  });
  assert.match(refreshed.description, /compression-model[\s\S]*压缩前：20k(?:\n|$)/);
  const finished = renderEvent({ id: "compact-live", type: "contextCompaction", status: "completed", completed: true, preTokens: 20000, postTokens: 1000 });
  assert.match(finished.description, /已缩短[\s\S]*压缩后：1k(?:\n|$)/);
  assert.equal(viewProjectors.isPinnedEventTooltip(compactKey), true, "压缩完成只更新详情，不等同用户关闭");
  viewProjectors.clearPinnedEventTooltipsForTest();
  const eventLineSrc = readSource(CONV_DIR, "TranscriptEventLine.tsx");
  assert.match(eventLineSrc, /resolveTranscriptEventReuseKey/, "TranscriptEventLine 须按 reuseKey 持久化展开态");
  assert.match(eventLineSrc, /key=\{reuseKey \|\| undefined\}/, "不同压缩事件须替换信息按钮节点身份");

  // 3) C2-0510（:4005）：压缩提示分行保留同次实际模型和统计，缺失/非法字段不借用当前模型
  const full = renderEvent({
    id: "compact",
    type: "contextCompaction",
    completed: true,
    compactionModel: "actual-compression-model",
    preTokens: 283393,
    postTokens: 9878,
    durationMs: 198244,
  });
  assert.match(full.ariaLabel, /\n压缩模型：actual-compression-model\n/);
  assert.match(full.ariaLabel, /\n压缩前：283\.4k\n压缩后：9\.9k\n缩减：96\.5%\n压缩耗时：3m18s/);
  assert.equal(full.enableTooltip, true);
  assert.equal(renderEvent({ type: "modelChanged", fromModel: "a", toModel: "b" }).enableTooltip, false, "普通模型变更事件不展开压缩详情");
  const missing = renderEvent({ id: "missing", type: "contextCompaction", completed: true, postTokens: 0, durationMs: 0 });
  assert.match(missing.ariaLabel, /压缩模型：未记录/);
  assert.match(missing.ariaLabel, /压缩后：0\n/);
  assert.match(missing.ariaLabel, /压缩耗时：0ms/);
  assert.doesNotMatch(missing.ariaLabel, /压缩前：|缩减：/);
  const invalid = renderEvent({
    id: "invalid",
    type: "contextCompaction",
    completed: true,
    compactionModel: "invalid\nmodel",
    preTokens: 10,
    postTokens: 20,
    durationMs: -1,
  });
  assert.match(invalid.ariaLabel, /压缩模型：未记录/);
  assert.doesNotMatch(invalid.ariaLabel, /缩减：|压缩耗时：/);

  // 4) C2-0511（:4053）：同次证据升级，AGY 两种来源都展示摘要用量而非压缩比例
  for (const source of ["automatic", "manual"]) {
    const cp = {
      id: "cut",
      type: "contextCompaction",
      backend: "antigravity",
      source,
      completed: true,
      ...(source === "automatic" ? { nativeCheckpointStep: 4 } : {}),
      recordedAtMs: 1700000000000,
      summaryInputTokens: 120,
      summaryOutputTokens: 0,
      preTokens: 100,
      postTokens: 1,
    };
    const inferred = { ...cp, compactionModel: "a", compactionModelSource: "inferred" };
    const native = { ...cp, compactionModel: "b", compactionModelSource: "native", durationMs: 1234, compactionDurationSource: "observed" };
    const chosen = { ...cp, compactionModel: "c", compactionModelSource: "specified" };
    const late = transcriptEventsMod.mergeItemProjection(transcriptEventsMod.mergeItemProjection(inferred, native), chosen);
    assert.deepEqual([late.compactionModel, late.compactionModelSource, late.durationMs], ["b", "native", 1234]);
    assert.match(renderEvent(inferred).ariaLabel, /压缩模型：a\n记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.doesNotMatch(renderEvent(inferred).ariaLabel, /（推定）/);
    assert.match(renderEvent(chosen).ariaLabel, /压缩模型：c（指定）/);
    const text = renderEvent(late).ariaLabel;
    assert.match(text, /摘要输入：120\n摘要输出：0\n压缩耗时：1\.23s（实测）/);
    assert.doesNotMatch(text, /压缩前|压缩后|缩减/);
    assert.doesNotMatch(renderEvent(cp).ariaLabel, /压缩耗时/);
    const calculated = { ...cp, durationMs: 49000, compactionDurationSource: "calculated" };
    const calcText = renderEvent(calculated).ariaLabel;
    assert.match(calcText, /摘要输入：120\n摘要输出：0\n压缩耗时：49s$/);
    assert.doesNotMatch(calcText, /实测|计算|估算|推定/);
    const keptCalc = transcriptEventsMod.mergeItemProjection(calculated, cp);
    assert.deepEqual([keptCalc.durationMs, keptCalc.compactionDurationSource], [49000, "calculated"]);
    const upgradedCalc = transcriptEventsMod.mergeItemProjection(calculated, native);
    assert.deepEqual([upgradedCalc.durationMs, upgradedCalc.compactionDurationSource], [1234, "observed"]);
  }
  for (const status of ["failed", "interrupted", "unknown"]) {
    const label = renderEvent({ id: "bad", type: "contextCompaction", status, completed: true, preTokens: 100, postTokens: 1 }).ariaLabel;
    assert.doesNotMatch(label, /压缩后|缩减/);
  }

  // 5) C2-0513（:4150）：Claude 目标原文折叠展示并保留展开状态
  assert.equal(typeof viewProjectors.projectClaudeGoalNoticeBanner, "function", "必须提供 Claude 目标原文折叠投影");
  viewProjectors.clearClaudeGoalNoticeStateForTest();
  const goalText = "Goal still active · the goal check could not complete";
  const noticeProjection = viewProjectors.projectClaudeGoalNoticeBanner({
    backend: "claude",
    scope: "auth",
    threadId: "claude-fixture",
    goalNotice: goalText,
  });
  assert.ok(noticeProjection);
  assert.match(noticeProjection.summary, /^目标评估暂未完成/);
  assert.equal(noticeProjection.text, goalText);
  assert.equal(viewProjectors.isClaudeGoalNoticeExpanded(noticeProjection.key), false);
  viewProjectors.setClaudeGoalNoticeExpanded(noticeProjection.key, true);
  assert.equal(viewProjectors.isClaudeGoalNoticeExpanded(noticeProjection.key), true, "重绘后必须保留目标原文 <details> 展开态");
  assert.equal(viewProjectors.projectClaudeGoalNoticeBanner({ backend: "codex", scope: "auth", threadId: "t1", goalNotice: goalText }), null);
  viewProjectors.clearClaudeGoalNoticeStateForTest();
  const bannersSrc = readSource(CONV_DIR, "ComposerBanners.tsx");
  assert.match(bannersSrc, /ClaudeGoalNoticeBanner/, "ComposerBanners 须导出 ClaudeGoalNoticeBanner");

  // 6) C2-0516（:4273）：projectTurnsToTranscript 按 Claude 原生锚点定位压缩事件
  const input = { id: "input", type: "userMessage", content: [{ type: "text", text: "hi" }] };
  const reply = { id: "reply", type: "agentMessage", text: "已完成回复" };
  const manual = {
    id: "manual",
    type: "contextCompaction",
    backend: "claude",
    source: "manual",
    status: "completed",
    completed: true,
    remoteCompactionLifecycle: true,
  };
  assert.equal(historyStateMod.completedItem(manual), true);
  const anchored = { ...manual, compactionAnchor: { afterItemId: "reply", afterTurn: true } };
  const movedProjected = viewProjectors.projectTurnsToTranscript([{ id: "after-reply", status: "completed", items: [input, anchored, reply] }], {
    backend: "claude",
  });
  assert.deepEqual(
    movedProjected.map(i => i.id),
    ["input", "reply", "manual"],
  );
  const beforeProjected = viewProjectors.projectTurnsToTranscript([{ id: "before-reply", status: "completed", items: [input, manual, reply] }], {
    backend: "claude",
  });
  assert.deepEqual(
    beforeProjected.map(i => i.id),
    ["input", "manual", "reply"],
  );
  for (const status of ["inProgress", "completed"]) {
    const codexProjected = viewProjectors.projectTurnsToTranscript(
      [
        {
          id: "codex",
          status: "completed",
          items: [input, { ...manual, backend: "codex", status, completed: status === "completed" }, reply],
        },
      ],
      {
        backend: "codex",
      },
    );
    assert.deepEqual(
      codexProjected.map(i => i.id),
      ["input", "reply", "manual"],
      `Codex 手动轮末压缩在 ${status} 状态均须位于回复之后（起止同位）`,
    );
  }

  // 7) C2-0517（:4331）& C2-0519（:4376）：仅有时间字段 & 失败/中断/未知状态
  const tsOnly = { type: "contextCompaction", id: "compact", startedAtMs: 1794147063807 };
  assert.match(renderEvent(tsOnly).label, /正在压缩上下文/);
  assert.match(renderEvent({ ...tsOnly, completedAtMs: 1794147151527 }).label, /上下文已压缩/);
  assert.doesNotMatch(renderEvent({ ...tsOnly, completedAtMs: 1794147151527 }).label, /正在压缩|状态已更新/);
  assert.match(renderEvent({ type: "contextCompaction", id: "compact", status: "failed", completedAtMs: 100 }).label, /失败/);
  for (const status of ["interrupted", "cancelled", "canceled"]) {
    assert.match(renderEvent({ type: "contextCompaction", id: "compact", status, completedAtMs: 100 }).label, /中断/);
  }
  assert.match(renderEvent({ type: "contextCompaction", id: "compact" }).label, /状态已更新/);

  // 8) C2-0518（:4340）：AGY 自动压缩在 projectTurnsToTranscript 按原生锚点渲染一次
  const agyEvent = {
    type: "contextCompaction",
    backend: "antigravity",
    source: "automatic",
    status: "completed",
    completed: true,
    id: "agy-local-compact-7",
    nativeCheckpointStep: 7,
    beforeItemId: "reply",
    recordedAtMs: 1795662785000,
    summaryInputTokens: 515517,
    summaryOutputTokens: 6665,
  };
  const agyEventsMap = new Map();
  transcriptEventsMod.mergeTranscriptEvents(
    [
      { turnId: "t-agy", item: agyEvent },
      { turnId: "t-agy", item: { id: agyEvent.id, type: "contextCompaction", source: "manual", completed: true, postTokens: 6665 } },
    ],
    agyEventsMap,
  );
  const agyProjected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-agy",
        status: "completed",
        items: [input, reply, { id: agyEvent.id, type: "contextCompaction", source: "manual", completed: true, postTokens: 6665 }],
      },
    ],
    { backend: "antigravity", transcriptEvents: agyEventsMap },
  );
  assert.deepEqual(
    agyProjected.map(i => i.id),
    ["input", agyEvent.id, "reply"],
  );
  const agyPres = renderEvent(agyProjected[1].eventPayload);
  assert.equal(agyPres.label, "上下文已自动压缩");
  assert.match(agyPres.ariaLabel, /记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n摘要输入：515\.5k\n摘要输出：6\.7k/);
  assert.doesNotMatch(agyPres.ariaLabel, /压缩后：|缩减：|用时：/);

  // 9) C2-0520（:4386）：终态中断轮次里未完成的压缩通过 projectTurnsToTranscript 结算为「已中断」，已完成的不变
  const interruptedTurnProjected = viewProjectors.projectTurnsToTranscript(
    [{ id: "stopped", status: "interrupted", items: [{ type: "contextCompaction", id: "unfinished", startedAtMs: 1000 }] }],
    { backend: "codex" },
  );
  assert.match(renderEvent(interruptedTurnProjected[0].eventPayload).label, /已中断/);
  const finishedBeforeIntProjected = viewProjectors.projectTurnsToTranscript(
    [{ id: "stopped", status: "interrupted", items: [{ type: "contextCompaction", id: "finished", startedAtMs: 1000, completedAtMs: 2000 }] }],
    { backend: "codex" },
  );
  assert.match(renderEvent(finishedBeforeIntProjected[0].eventPayload).label, /上下文已压缩/);
});

test("[LP-0139] Claude 自动续跑提示、后台任务摘要、本地命令与系统提示格式（搬自 05-goal-queue-compaction.case.mjs:4627）", async () => {
  const bgMod = await import(new URL("../assets/harness/background-tasks.js", import.meta.url).href);
  const notice = item => viewProjectors.resolveVisibleTaskNotice({ type: "claudeTaskNotification", source: "claude", taskId: "id", ...item });
  assert.equal(notice({ kind: "command", status: "failed" }), null);
  assert.equal(notice({ kind: "command", status: "completed" }), null);
  assert.deepEqual(notice({ kind: "monitor", summary: 'Monitor event: "等待"', event: "EXIT=0" }), {
    label: "监控收到事件",
    description: 'Monitor event: "等待"\nEXIT=0',
  });
  assert.equal(notice({ kind: "monitor", status: "completed", summary: "Monitor stream ended" }), null);
  // W1 定时任务整体删除：resolveVisibleTaskNotice 显式过滤 kind === "schedule"
  assert.equal(notice({ kind: "schedule", summary: "只回复“定时触发成功”。", event: "Running scheduled task (Nov 14 12:27am)" }), null);
  assert.equal(notice({ type: "backgroundTaskContinuation", kind: "agent", status: "completed" })?.label, "后台子代理已完成 · Claude 自动继续");
  assert.equal(notice({ kind: "task", status: "killed" }), null);
  assert.equal(notice({}), null);

  const backgroundLabel = value =>
    bgMod
      .normalizeBackgroundTasks(null, value)
      .map(item => item.name)
      .join("、");
  assert.equal(backgroundLabel("1 shell"), "1 个后台命令");
  assert.equal(backgroundLabel("2 shells, 1 monitor"), "2 个后台命令、1 个监控");
  assert.equal(backgroundLabel("1 local agent"), "1 个后台子代理");
  assert.equal(backgroundLabel("background"), "后台任务");
  assert.equal(backgroundLabel("3 bashes running"), "3 bashes running");

  const event = item => {
    const p = viewProjectors.buildTranscriptEventPresentation(item);
    return { label: p.label, description: p.description };
  };
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/resume", args: "", output: "已在后台运行" }), {
    label: "终端执行了 /resume",
    description: "已在后台运行",
  });
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/context", args: "", via: "sdk", output: "## Context Usage" }), {
    label: "执行了 /context",
    description: "## Context Usage",
  });
  assert.equal(event({ type: "claudeLocalCommand", name: "/usage", args: "", via: "sdk", output: null }).label, "执行了 /usage");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: null }).description, "尚未收到命令输出。");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: "" }).description, "命令没有输出。");
  assert.equal(event({ type: "claudeNotice", kind: "awaySummary", text: "已问候" }).label, "※ recap: 已问候");
  assert.deepEqual(event({ type: "claudeNotice", kind: "stopHook", prevented: true, reason: "测试未通过", errors: ["exit 2"] }), {
    label: "Stop Hook 阻止了继续执行",
    description: "测试未通过\nexit 2",
  });
  assert.equal(event({ type: "claudeNotice", kind: "informational", text: "x".repeat(130) }).label, `Claude 提示：${"x".repeat(120)}…`);
});

test("[LP-0265] Claude 模型/等级变更行与首次生效插在问题前、中途变更保原位且重绘不重复（搬自 05-goal-queue-compaction.case.mjs:4212,4253）", () => {
  // 1) C2-0514（:4212）：纯思考深度变更不显假模型切换，Codex 切换保留压缩提示，enableTooltip=false 保留原生 title 悬停（docs/product-standards/core/settings.md#设置文案与状态口径）
  const effort = viewProjectors.buildTranscriptEventPresentation({
    id: "effort",
    type: "modelChanged",
    source: "claude",
    fromModel: "claude-opus-5-5",
    toModel: "claude-opus-5-5",
    fromEffort: "max",
    toEffort: "xhigh",
  });
  assert.equal(effort.variantClass, "model-change");
  assert.match(effort.label, /思考深度已从 Max 更改为 极高/);
  assert.doesNotMatch(effort.label, /模型已从|command-name|local-command-stdout/);
  assert.match(effort.description, /原生实际请求确认/);
  assert.equal(effort.enableTooltip, false);

  const partial = viewProjectors.buildTranscriptEventPresentation({
    id: "partial",
    type: "modelChanged",
    source: "claude",
    fromModel: undefined,
    toModel: "model-b",
    fromEffort: "high",
    toEffort: "max",
  });
  assert.match(partial.label, /思考深度已从 高 更改为 Max/);
  assert.doesNotMatch(partial.label, /模型已从|未知模型/, "缺失旧型号不能猜造型号切换");

  const both = viewProjectors.buildTranscriptEventPresentation({
    id: "both",
    type: "modelChanged",
    source: "claude",
    fromModel: "model-a",
    toModel: "model-b",
    fromEffort: "high",
    toEffort: "max",
  });
  assert.match(both.label, /模型已从 model-a 更改为 model-b，思考深度从 高 更改为 Max/);

  const codex = viewProjectors.buildTranscriptEventPresentation({ id: "codex", type: "modelChanged", fromModel: "model-a", toModel: "model-b" });
  assert.equal(codex.label, "模型已从 model-a 更改为 model-b");
  assert.match(codex.description, /模型切换可能触发上下文压缩/);

  // 2) C2-0515（:4253）：projectTurnsToTranscript 投影前须调用 enrichTurnTranscriptEvents，确保首次模型变更位于对应问题前、中途变更保原位且重绘不重复
  const input = { id: "input", type: "userMessage", content: [{ type: "text", text: "你好" }] };
  const first = { id: "first", type: "agentMessage", text: "第一段", phase: "commentary" };
  const second = { id: "second", type: "agentMessage", text: "第二段", phase: "final_answer" };
  const initial = { id: "initial-change", type: "modelChanged", source: "claude", fromModel: "a", toModel: "b", beforeItemId: "input" };
  const inline = { id: "inline-change", type: "modelChanged", source: "claude", fromModel: "b", toModel: "c", remoteInlineEvent: true, beforeItemId: "second" };
  const rawTurn = { id: "turn", status: "completed", items: [input, initial, first, inline, second] };
  for (let i = 0; i < 3; i += 1) {
    const projected = viewProjectors.projectTurnsToTranscript([rawTurn], { backend: "claude" });
    const ids = projected.map(item => item.id);
    assert.equal(ids.indexOf("initial-change") < ids.indexOf("input"), true, `首次生效模型变更必须位于问题前，实际顺序：${JSON.stringify(ids)}`);
    assert.equal(ids.indexOf("inline-change") > ids.indexOf("input"), true, `中途变更必须位于问题后，实际顺序：${JSON.stringify(ids)}`);
    assert.equal(ids.indexOf("inline-change") < ids.indexOf("second"), true, `中途变更必须保持在 second 之前，实际顺序：${JSON.stringify(ids)}`);
    assert.equal(projected.filter(item => item.eventPayload?.type === "modelChanged").length, 2);
  }
});

test("[LP-0310] 独立客户端与网页 elves-auth-required 恢复、侧栏本地偏好隔离同步及缓存正文文件菜单归属校验（搬自 01-navigation-settings.case.mjs:675,2019,2049,2062,2072,2896）", async t => {
  const { createAuthController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createSidebarStore } = sidebarStoreMod;
  const { createReaderStore } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");

  await t.test("C2-0135：独立客户端忽略并清除历史 elves-auth-required，网页和 Android 保留密码登录要求", async () => {
    for (const native of [false, true]) {
      const sessStorage = createMemoryStorage();
      sessStorage.setItem("elves-auth-required", "1");
      const requestedPaths = [];
      const auth = createAuthController({
        sessionStorage: sessStorage,
        clientIdStorage: createMemoryStorage(),
        receiptStore: createReceiptStore(),
        readerStore: createReaderStore(),
        threadLiveStore: createThreadLiveStore(),
        sidebarStore: createSidebarStore({ localStorage: createMemoryStorage(), sessionStorage: sessStorage }),
        sessionStore: useSessionStore,
        transport: {
          isElvesClient: () => native,
          requestJson: async reqPath => {
            requestedPaths.push(reqPath);
            if (reqPath === "/api/login-status") return { loginLocked: false };
            if (reqPath === "/api/session") return { device: { id: "dev-native", createdAtMs: 1 }, readOnly: false };
            return { ok: true };
          },
        },
      });
      const state = await auth.bootstrap();
      assert.equal(state.initialAuthenticationRequired, !native, `native=${native} 启动恢复 initialAuthenticationRequired 必须为 ${!native}`);
      if (native) {
        assert.equal(sessStorage.getItem("elves-auth-required"), null, "独立客户端启动须清除历史 elves-auth-required");
        assert.equal(state.phase, "connected");
        assert.equal(requestedPaths.includes("/api/session"), true);
      } else {
        assert.equal(state.phase, "unauthenticated", "网页/Android 存在 elves-auth-required 时须直接要求密码登录");
        assert.equal(requestedPaths.includes("/api/session"), false, "网页/Android 存在 elves-auth-required 时不得先请求 /api/session");
        assert.equal(requestedPaths.includes("/api/login-status"), true);
        assert.equal(sessStorage.getItem("elves-auth-required"), "1");
      }
      auth.setAuthenticationRequired(true);
      assert.equal(sessStorage.getItem("elves-auth-required") === "1", !native, "独立客户端设置认证标记不得写入 elves-auth-required");
      auth.dispose();
    }
  });

  await t.test("C2-0152/0155/0156/0157：侧栏偏好本地持久化隔离、损坏/未来版本过滤、空 scope 抛错、storage 同步与 showPinned 严格布尔校验", () => {
    const disk = createMemoryStorage();
    const firstSb = createSidebarStore({ localStorage: disk });
    assert.equal(typeof firstSb.getState().persistLocalPreferences, "function", "sidebarStore 须提供 persistLocalPreferences");
    assert.equal(typeof firstSb.getState().restoreLocalPreferences, "function", "sidebarStore 须提供 restoreLocalPreferences");
    assert.equal(typeof firstSb.getState().ownsPreferenceStorageEvent, "function", "sidebarStore 须提供 ownsPreferenceStorageEvent");
    assert.equal(typeof firstSb.getState().handleSidebarPreferenceStorageEvent, "function", "sidebarStore 须提供 handleSidebarPreferenceStorageEvent");
    assert.equal(typeof sidebarStoreMod.installSidebarPreferenceStorageSync, "function", "sidebarStore 模块须导出 installSidebarPreferenceStorageSync");

    firstSb.getState().persistLocalPreferences({ mode: "project", chats: "manual" }, '["device-a",1]');
    firstSb.getState().persistLocalPreferences({ mode: "list" }, '["device-b",1]');
    const reopenedSb = createSidebarStore({ localStorage: disk });
    assert.deepEqual(reopenedSb.getState().restoreLocalPreferences('["device-a",1]'), { mode: "project", chats: "manual" });
    assert.equal(reopenedSb.getState().viewMode, "projects");
    assert.equal(reopenedSb.getState().chatsSort, "manual");
    assert.deepEqual(reopenedSb.getState().restoreLocalPreferences('["device-b",1]'), { mode: "list" });
    assert.equal(reopenedSb.getState().viewMode, "recent");
    assert.deepEqual(reopenedSb.getState().restoreLocalPreferences('["device-a",2]'), {});

    // 同一客户端多页局部修改保留其它已保存选项
    const sharedDisk = createMemoryStorage();
    const tabA = createSidebarStore({ localStorage: sharedDisk });
    const tabB = createSidebarStore({ localStorage: sharedDisk });
    tabA.getState().persistLocalPreferences({ mode: "project" }, "device");
    tabB.getState().persistLocalPreferences({ chats: "manual" }, "device");
    tabA.getState().persistLocalPreferences({ pinned: "updated_at" }, "device");
    assert.deepEqual(tabB.getState().restoreLocalPreferences("device"), { mode: "project", chats: "manual", pinned: "updated_at" });

    // 损坏 JSON / 未来版本 / 未知字段过滤 / 空 scope 写盘抛错
    const filterDisk = createMemoryStorage();
    const filterSb = createSidebarStore({ localStorage: filterDisk });
    filterSb.getState().persistLocalPreferences({ mode: "list", unknown: "not-a-preference", projects: "invalid" }, "device");
    assert.deepEqual(filterSb.getState().restoreLocalPreferences("device"), { mode: "list" });
    const savedKey = filterDisk.key(0);
    filterDisk.setItem(savedKey, "{broken");
    assert.deepEqual(filterSb.getState().restoreLocalPreferences("device"), {});
    filterDisk.setItem(savedKey, JSON.stringify({ version: 999, preferences: { mode: "project" } }));
    assert.deepEqual(filterSb.getState().restoreLocalPreferences("device"), {});
    assert.throws(() => filterSb.getState().persistLocalPreferences({ mode: "project" }, ""), /授权范围/);

    // storage 事件只匹配当前授权范围，跨标签页只读同步且绝不回写 localStorage
    const evtDisk = createMemoryStorage();
    let evtWrites = 0;
    const countedDisk = {
      get length() {
        return evtDisk.length;
      },
      key: i => evtDisk.key(i),
      getItem: k => evtDisk.getItem(k),
      setItem: (k, v) => {
        evtWrites += 1;
        evtDisk.setItem(k, v);
      },
      removeItem: k => evtDisk.removeItem(k),
    };
    const syncSb = createSidebarStore({ localStorage: countedDisk });
    syncSb.getState().setScope("device-a");
    syncSb.getState().persistLocalPreferences({ mode: "project", showPinned: false }, "device-a");
    const prefKey = evtDisk.key(0);
    assert.equal(syncSb.getState().ownsPreferenceStorageEvent({ key: prefKey }, "device-a"), true);
    assert.equal(syncSb.getState().ownsPreferenceStorageEvent({ key: prefKey }, "device-b"), false);
    assert.equal(syncSb.getState().ownsPreferenceStorageEvent({ key: prefKey }, null), false);

    const listeners = new Set();
    const fakeWin = {
      addEventListener: (type, fn) => {
        if (type === "storage") listeners.add(fn);
      },
      removeEventListener: (type, fn) => {
        if (type === "storage") listeners.delete(fn);
      },
    };
    const disposeSync = sidebarStoreMod.installSidebarPreferenceStorageSync({ win: fakeWin, sidebarStore: syncSb });
    evtDisk.setItem(prefKey, JSON.stringify({ version: 1, preferences: { mode: "list", showPinned: true, chats: "manual" } }));
    const writesBeforeEvent = evtWrites;
    for (const fn of listeners) fn({ key: "elves-sidebar-preferences-v1:device-b" });
    assert.equal(syncSb.getState().viewMode, "projects", "其他授权范围的 storage 事件不得影响当前侧栏");
    for (const fn of listeners) fn({ key: prefKey });
    assert.equal(syncSb.getState().viewMode, "recent");
    assert.equal(syncSb.getState().showPinned, true);
    assert.equal(syncSb.getState().chatsSort, "manual");
    assert.equal(evtWrites, writesBeforeEvent, "storage 跨标签页同步回调严禁回写 localStorage");
    disposeSync();

    // showPinned 严格布尔保存与设备隔离，字符串 "true" 不得被误判为 true
    const pinDisk = createMemoryStorage();
    const pinSb = createSidebarStore({ localStorage: pinDisk });
    pinSb.getState().persistLocalPreferences({ showPinned: true, pinned: "manual" }, "device-a");
    pinSb.getState().persistLocalPreferences({ mode: "list" }, "device-a");
    assert.deepEqual(pinSb.getState().restoreLocalPreferences("device-a"), { mode: "list", pinned: "manual", showPinned: true });
    assert.deepEqual(pinSb.getState().restoreLocalPreferences("device-b"), {});
    pinSb.getState().persistLocalPreferences({ showPinned: false }, "device-a");
    assert.deepEqual(createSidebarStore({ localStorage: pinDisk }).getState().restoreLocalPreferences("device-a"), {
      mode: "list",
      pinned: "manual",
      showPinned: false,
    });
    pinSb.getState().persistLocalPreferences({ showPinned: "true" }, "device-a");
    assert.equal(pinSb.getState().restoreLocalPreferences("device-a").showPinned, false, "字符串不能被误当作已勾选");
  });

  await t.test("C2-0172：缓存正文先绑定本地文件菜单，补齐详情后恢复可用，切目录或更换授权后旧菜单与子菜单动作全部失效", async () => {
    const rt = await loadWorkspaceSsrRuntime();
    const localMenuMod = await rt.server.ssrLoadModule("/src/workspace/localFileMenuController.tsx");
    let scope = JSON.stringify(["device", 1]);
    let mainThread = null;
    const opened = [];
    const nativeOpened = [];
    const copied = [];
    const actions = localMenuMod.createLocalFileReferenceActions({
      getScope: () => scope,
      getMainState: () => ({ creating: false, selectedId: "main", thread: mainThread }),
      openFile: (...value) => opened.push(value),
      onCopyText: value => copied.push(value),
      createOpening: (filePath, { getItem }) => ({
        disabled: !getItem(),
        submenu: [],
        openTarget: target => {
          if (getItem()) nativeOpened.push([getItem().id, filePath, target.target]);
        },
      }),
    });
    const disabledOpts = actions.getMenuOptions("src/app.ts", 12);
    assert.ok(disabledOpts.length > 0 && disabledOpts.every(option => option.disabled), "缺详情时菜单须全部禁用");
    mainThread = { id: "main", cwd: "E:/repo/packages/client", instanceId: "codex:local" };
    const options = actions.getMenuOptions("src/app.ts", 12);
    assert.ok(options.length > 0 && options.every(option => !option.disabled), "无需重建正文或重新绑定即可恢复菜单");
    const byValue = value => options.find(option => option.value === value);
    byValue("openFile").action();
    byValue("revealFile").action();
    byValue("copyPath").action();
    byValue("copyRelativePath").action();
    assert.deepEqual(opened, [["E:/repo/packages/client/src/app.ts", 12]]);
    assert.deepEqual(nativeOpened, [["main", "src/app.ts", "fileManager"]]);
    assert.deepEqual(copied, ["E:/repo/packages/client/src/app.ts", "src/app.ts"]);

    mainThread = { ...mainThread, cwd: "E:/other" };
    byValue("openFile").action();
    byValue("revealFile").action();
    byValue("copyPath").action();
    byValue("copyRelativePath").action();
    assert.equal(opened.length, 1);
    assert.equal(nativeOpened.length, 1);
    assert.equal(copied.length, 2);

    actions
      .getMenuOptions("src/app.ts", 12)
      .find(o => o.value === "openFile")
      .action();
    assert.deepEqual(opened.at(-1), ["E:/other/src/app.ts", 12]);

    scope = JSON.stringify(["device", 2]);
    assert.ok(actions.getMenuOptions("src/app.ts", 12).every(option => option.disabled));
    actions.openFile("src/app.ts", 12);
    assert.equal(opened.length, 2, "同设备重新授权也不能复用旧正文的操作绑定");

    // 同步验证生产路径 useLocalFileContextMenu 使用的 resolveLocalFileMenuOwnerKey 与 mapDescriptorsToLocalFileMenuOptions 子菜单身份守卫
    assert.equal(typeof localMenuMod.resolveLocalFileMenuOwnerKey, "function", "必须导出 resolveLocalFileMenuOwnerKey");
    assert.equal(
      localMenuMod.resolveLocalFileMenuOwnerKey({
        scopeKey: "dev-1",
        authEpoch: 1,
        creating: false,
        selectedThreadId: "main",
        effectiveThreadId: "main",
        selectedProjectId: null,
        workspaceCwd: "",
      }),
      null,
      "缓存正文未补齐 workspaceCwd 时 ownerKey 必须为空（禁用菜单）",
    );
    const ownerBefore = localMenuMod.resolveLocalFileMenuOwnerKey({
      scopeKey: "dev-1",
      authEpoch: 1,
      creating: false,
      selectedThreadId: "main",
      effectiveThreadId: "main",
      selectedProjectId: null,
      workspaceCwd: "E:/repo/packages/client",
    });
    const ownerAfterCwd = localMenuMod.resolveLocalFileMenuOwnerKey({
      scopeKey: "dev-1",
      authEpoch: 1,
      creating: false,
      selectedThreadId: "main",
      effectiveThreadId: "main",
      selectedProjectId: null,
      workspaceCwd: "E:/other",
    });
    const ownerAfterAuth = localMenuMod.resolveLocalFileMenuOwnerKey({
      scopeKey: "dev-1",
      authEpoch: 2,
      creating: false,
      selectedThreadId: "main",
      effectiveThreadId: "main",
      selectedProjectId: null,
      workspaceCwd: "E:/repo/packages/client",
    });
    assert.ok(ownerBefore);
    assert.notEqual(ownerBefore, ownerAfterCwd);
    assert.notEqual(ownerBefore, ownerAfterAuth);

    let latestOwnerKey = ownerBefore;
    let loadOpenInCalls = 0;
    const fakeReader = {
      peekOpenInTargets: () => ({ targets: [{ target: "vscode", label: "VS Code" }] }),
      loadOpenInTargets: async () => {
        loadOpenInCalls += 1;
        return { targets: [{ target: "vscode", label: "VS Code" }] };
      },
      openInApplication: async () => {},
    };
    const openInOpts = localMenuMod.mapDescriptorsToLocalFileMenuOptions({
      descriptors: [{ value: "openIn", label: "打开方式", disabled: false }],
      scopeKey: "dev-1",
      path: "src/app.ts",
      explorerIconFallback: null,
      openInCache: new Map(),
      reader: fakeReader,
      readerIdentity: { kind: "thread", threadId: "main" },
      isOwned: () => Boolean(ownerBefore) && latestOwnerKey === ownerBefore,
      mapOpenInTargetsToSubmenu: (_p, targets) => targets.map(t => ({ value: t.target, label: t.label })),
    });
    assert.equal(openInOpts[0].peekSubmenu()?.length, 1);
    latestOwnerKey = ownerAfterCwd;
    assert.equal(openInOpts[0].peekSubmenu(), null, "切目录后旧打开方式子菜单 peekSubmenu 必须失效返回 null");
    const staleTargets = await openInOpts[0].loadSubmenu({ signal: new AbortController().signal });
    assert.deepEqual(staleTargets, [], "切目录后旧打开方式子菜单 loadSubmenu 不得加载新目标");
    assert.equal(loadOpenInCalls, 0, "切目录后旧菜单 loadSubmenu 不得触发 reader.loadOpenInTargets");
  });
});

/* ==================== LPK-composer-ctrl-p0-01：LP-0053 & LP-0055 ==================== */

test("LP-0053：[Suite6-direct/queue/compact] 主/侧同帧连点只直发一次、活跃入队清空、不支持压缩排队禁止提交并提示（搬自 conversation-pane-parity-composer.test.mjs:59,185,228）", async () => {
  const [composerCtrlMod, storesMod, coreStateMod, ssr] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts"),
    loadWorkspaceSsrRuntime(),
  ]);
  const lifecycleMod = await ssr.server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx");
  const ssrCoreStateMod = await ssr.server.ssrLoadModule("/src/protocol/core/state.ts");
  const prevSession = coreStateMod.session;
  const prevSsrSession = ssrCoreStateMod.session;

  try {
    // 1) Suite6-direct：主面板与侧边面板在途同帧连点只发 1 次 /api/action/send，未确认不插正文，回执后清草稿，原生接替去重仅显示 1 次
    for (const mode of ["main", "side"]) {
      const threadId = mode === "side" ? "codex-s6-side" : "codex-s6-main";
      const ownerKey = mode === "side" ? `side:${threadId}` : "main";
      const live = storesMod.createThreadLiveStore();
      const receipt = storesMod.createReceiptStore();
      const sb = storesMod.createSidebarStore();
      const sessionStore = storesMod.useSessionStore;
      sessionStore.getState().reset();
      sessionStore.setState({ authenticated: true, connected: true, readOnly: false, deviceId: "dev-s6", selectedThreadId: threadId });
      live.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", status: { type: "idle" } });

      const disk = new Map();
      const pendingSend = Promise.withResolvers();
      const sendStarted = Promise.withResolvers();
      const pendingPersist = Promise.withResolvers();
      let sendCalls = 0;
      let lastSendBody = null;
      let idSeq = 0;
      const composer = composerCtrlMod.createComposerController({
        transport: {
          requestJson: async (reqPath, body, opts) => {
            if (reqPath === "/api/action/send") {
              sendCalls += 1;
              lastSendBody = body;
              sendStarted.resolve();
              await pendingSend.promise;
              return {
                requestId: opts?.idempotencyKey,
                state: "completed",
                result: {
                  ok: true,
                  threadId,
                  deliveryState: "accepted",
                  queuedMessages: [],
                  turnId: "turn-s6-direct-1",
                  clientUserMessageId: body.clientUserMessageId,
                },
              };
            }
            return { ok: true };
          },
          getAuthScope: () => "scope-s6",
          getAuthEpoch: () => receipt.getState().authEpoch,
          randomId: () => `s6-${++idSeq}`,
          isReadOnly: () => false,
        },
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
        draftBacking: {
          get: k => disk.get(k) ?? null,
          set: (k, v) => void disk.set(k, v),
          remove: k => void disk.delete(k),
        },
        recoveryStore: {
          activate: async () => {
            await pendingPersist.promise;
          },
          put: async () => {},
          remove: async () => {},
        },
      });
      await composer.saveDraft(threadId, {
        text: "对等直发测试消息",
        fileMentions: [],
        skills: [],
        inlineQuotes: [],
        quotes: [],
        attachments: [],
        goalMode: false,
        scheduledAtMs: null,
      });

      const first = composer.submitMessage({
        ownerKey,
        creating: false,
        threadId,
        backend: "codex",
        isSidePanel: mode === "side",
        draft: { text: "对等直发测试消息" },
      });
      const second = composer.submitMessage({
        ownerKey,
        creating: false,
        threadId,
        backend: "codex",
        isSidePanel: mode === "side",
        draft: { text: "对等直发测试消息" },
      });
      pendingPersist.resolve();
      await sendStarted.promise;
      await Promise.resolve();
      try {
        const whileInFlightTurns = receipt.getState().reconcileOwnerTurns(ownerKey, live.getState().byThreadId[threadId]?.turns ?? [], { threadId }).turns;
        const whileInFlightText = whileInFlightTurns.flatMap(t => t.items.map(it => it.text ?? "")).join("\n");
        assert.ok(!whileInFlightText.includes("对等直发测试消息"), `[${mode}][AGENTS.md] 发送中未确认前不得提前插入正文`);
        assert.equal(sendCalls, 1, `[${mode}][R3-BUG6] 在途期间连点发送按钮只能发起 1 次请求`);
      } finally {
        pendingSend.resolve();
      }
      const [firstOut, secondOut] = await Promise.all([first, second]);
      assert.equal(secondOut.status, "cancelled", `[${mode}][R3-BUG6] 在途同帧第二次连点必须被同步防重入锁拦截`);
      assert.equal(firstOut.status, "completed", `[${mode}][R2-BUG04] accepted+queuedMessages:[] 必须按直发而非排队处理`);
      assert.equal(live.getState().byThreadId[threadId]?.queue.messages.length ?? 0, 0, `[${mode}][R2-BUG04] 直发不得写入排队区`);
      assert.equal(await composer.loadDraft(threadId), null, `[${mode}][R3-BUG9] 成功发送后草稿必须清空`);

      // 原生同 clientUserMessageId 到达接替去重仅出现 1 次
      live.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: [
          {
            id: "turn-s6-direct-1",
            status: "completed",
            items: [
              {
                id: "native-u-s6-1",
                type: "userMessage",
                clientId: lastSendBody.clientUserMessageId,
                clientUserMessageId: lastSendBody.clientUserMessageId,
                text: "对等直发测试消息",
              },
            ],
          },
        ],
      });
      const reconciled = receipt.getState().reconcileOwnerTurns(ownerKey, live.getState().byThreadId[threadId]?.turns ?? [], { threadId }).turns;
      const bodyText = reconciled.flatMap(t => t.items.map(it => it.text ?? "")).join("\n");
      const dupCount = (bodyText.match(/对等直发测试消息/g) || []).length;
      assert.equal(dupCount, 1, `[${mode}][R2-BUG04] 原生消息接替后必须精确显示 1 次`);
      composer.dispose();
    }

    // 1b) usePromptComposerSubmission 同帧连点只触发 1 次 onSubmit
    {
      let uiSubmits = 0;
      let capturedSub = null;
      function ProbeSub({ props }) {
        capturedSub = lifecycleMod.usePromptComposerSubmission(props);
        return null;
      }
      ssr.renderToStaticMarkup(
        ssr.React.createElement(ProbeSub, {
          props: {
            backend: "codex",
            capabilities: { readOnly: false, canSend: true, canUseSkills: true },
            text: "同帧连点验证",
            onTextChange: () => {},
            connected: true,
            sending: false,
            onSubmit: () => {
              uiSubmits += 1;
            },
          },
        }),
      );
      capturedSub.submitCurrentPrompt();
      capturedSub.submitCurrentPrompt();
      assert.equal(uiSubmits, 1, "[R3-BUG6] usePromptComposerSubmission 同帧连点只能触发 1 次 onSubmit");
    }

    // 2) Suite6-queue：活跃态有输入主/侧均入队而不插正文，收到空队列事件后清空
    for (const mode of ["main", "side"]) {
      const threadId = mode === "side" ? "codex-s6-q-side" : "codex-s6-q-main";
      const ownerKey = mode === "side" ? `side:${threadId}` : "main";
      const live = storesMod.createThreadLiveStore();
      const receipt = storesMod.createReceiptStore();
      const sb = storesMod.createSidebarStore();
      const sessionStore = storesMod.useSessionStore;
      sessionStore.getState().reset();
      sessionStore.setState({ authenticated: true, connected: true, readOnly: false, deviceId: "dev-s6q", selectedThreadId: threadId });
      live.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", status: { type: "active" } });

      let capturedSendBody = null;
      const composer = composerCtrlMod.createComposerController({
        transport: {
          requestJson: async (reqPath, body, opts) => {
            if (reqPath === "/api/action/send") {
              capturedSendBody = body;
              return {
                requestId: opts?.idempotencyKey,
                state: "completed",
                result: {
                  ok: true,
                  threadId,
                  deliveryState: "queued",
                  queueEpoch: "ep-s6",
                  queueRevision: 2,
                  queuedMessages: [{ id: "q-s6-1", prompt: body.prompt }],
                },
              };
            }
            return { ok: true };
          },
          getAuthScope: () => "scope-s6q",
          getAuthEpoch: () => receipt.getState().authEpoch,
          randomId: () => "s6q-1",
          isReadOnly: () => false,
        },
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
      });

      const out = await composer.submitMessage({
        ownerKey,
        creating: false,
        threadId,
        backend: "codex",
        isSidePanel: mode === "side",
        draft: { text: "活跃入队消息A" },
      });
      assert.equal(capturedSendBody?.sendMode, "queue", `[${mode}][R2-BUG06] 活跃态发送须携带 sendMode=queue`);
      assert.equal(out.status, "queued");
      assert.equal(receipt.getState().owners[ownerKey]?.confirmedMessages.length ?? 0, 0, `[${mode}][R2-BUG06] 入队绝不得插入正文`);
      assert.equal(live.getState().byThreadId[threadId]?.queue.messages[0]?.id, "q-s6-1");
      live.getState().ingestQueueSnapshot(threadId, { queueEpoch: "ep-s6", queueRevision: 3, queuedMessages: [], authoritative: true });
      assert.equal(live.getState().byThreadId[threadId]?.queue.messages.length, 0, `[${mode}][R2-BUG06] 收到空队列事件后须清空排队区`);
      composer.dispose();
    }

    // 3) Suite6-compact：不支持压缩排队时主/侧均禁止提交，0 次 /api/action/send 且提示包含「压缩」
    for (const mode of ["main", "side"]) {
      const threadId = mode === "side" ? "codex-s6-cmp-side" : "codex-s6-cmp-main";
      const ownerKey = mode === "side" ? `side:${threadId}` : "main";
      const live = storesMod.createThreadLiveStore();
      const receipt = storesMod.createReceiptStore();
      const sb = storesMod.createSidebarStore();
      const sessionStore = storesMod.useSessionStore;
      sessionStore.getState().reset();
      sessionStore.setState({ authenticated: true, connected: true, readOnly: false, deviceId: "dev-s6c", selectedThreadId: threadId });
      live.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", status: { type: "idle" } });
      live.getState().ingestStatus(threadId, { status: { type: "idle" }, compaction: { active: true, completed: false } });
      coreStateMod.setSession({ device: { id: "dev-s6c" }, capabilities: { compactionQueueSend: false } });

      let compactSendCount = 0;
      const notices = [];
      const composer = composerCtrlMod.createComposerController({
        transport: {
          requestJson: async reqPath => {
            if (reqPath === "/api/action/send") compactSendCount += 1;
            return { state: "completed", result: { ok: true } };
          },
          getAuthScope: () => "scope-s6c",
          getAuthEpoch: () => receipt.getState().authEpoch,
          randomId: () => "s6c-1",
          isReadOnly: () => false,
        },
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
        onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      });

      const out = await composer.submitMessage({
        ownerKey,
        creating: false,
        threadId,
        backend: "codex",
        isSidePanel: mode === "side",
        capabilities: { compactionQueueSend: false },
        draft: { text: "压缩期间尝试发送" },
      });
      assert.equal(compactSendCount, 0, `[${mode}][R3-BUG2] 压缩锁期间不得放行未经许可的 /api/action/send`);
      assert.equal(out.status, "cancelled");
      assert.ok(
        notices.some(n => n.isErr && n.msg.includes("压缩")),
        `[${mode}][R3-BUG2] 不支持压缩排队时必须提示包含「压缩」的原因`,
      );
      composer.dispose();
    }

    // 3b) usePromptComposerSubmission 在不支持压缩排队时同样阻断提交
    {
      ssrCoreStateMod.setSession({ device: { id: "dev-s6c" }, capabilities: { compactionQueueSend: false } });
      let compactUiSubmits = 0;
      let capturedSub = null;
      function ProbeCompactSub({ props }) {
        capturedSub = lifecycleMod.usePromptComposerSubmission(props);
        return null;
      }
      ssr.renderToStaticMarkup(
        ssr.React.createElement(ProbeCompactSub, {
          props: {
            backend: "codex",
            capabilities: { readOnly: false, canSend: true, canUseSkills: true },
            text: "压缩期间 UI 尝试发送",
            onTextChange: () => {},
            connected: true,
            compacting: true,
            onSubmit: () => {
              compactUiSubmits += 1;
            },
          },
        }),
      );
      capturedSub.submitCurrentPrompt();
      assert.equal(compactUiSubmits, 0, "[R3-BUG2] usePromptComposerSubmission 在不支持压缩排队时不得放行 onSubmit");
    }
  } finally {
    coreStateMod.setSession(prevSession);
    ssrCoreStateMod.setSession(prevSsrSession);
  }
});

test("LP-0055：[M4-10C] 4 类回执主侧严格一致：queue_completed / queue_failed / send_settled / steer_404_confirmed（搬自 conversation-pane-parity-receipts.test.mjs:520,534,548,559）", async () => {
  const [composerCtrlMod, approvalCtrlMod, storesMod, pendingMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts"),
  ]);

  async function runFourReceiptsForOwner(mode) {
    const outcome = {};
    const codexId = "codex-m4-10c";
    const claudeId = "claude-00000000-0000-4000-8000-000000000055";
    const makeOwner = tid => (mode === "side" ? `side:${tid}` : "main");
    const setupReceiptCase = ({ threadId, backend, statusType, selectedThreadId = threadId, randomId, requestJson }) => {
      const ownerKey = makeOwner(threadId);
      const live = storesMod.createThreadLiveStore();
      const receipt = storesMod.createReceiptStore();
      const sb = storesMod.createSidebarStore();
      const sessionStore = storesMod.useSessionStore;
      sessionStore.getState().reset();
      sessionStore.setState({ authenticated: true, connected: true, readOnly: false, deviceId: "dev-55", selectedThreadId });
      live.getState().ingestThreadMeta(threadId, { id: threadId, backend, status: { type: statusType } });
      const transport = {
        requestJson,
        getAuthScope: () => "scope-55",
        getAuthEpoch: () => receipt.getState().authEpoch,
        randomId: () => randomId,
        isReadOnly: () => false,
      };
      return { ownerKey, live, receipt, sb, sessionStore, transport };
    };

    // 1) queue_completed (pauseQueued -> 触发 /api/read/queue 权威重读，清 pending，paused===true & queueRev===2)
    {
      const updatedQueue = [{ id: "q-rcpt-1", text: "待暂停排队项", paused: true, manualPaused: true }];
      let readQueueCalls = 0;
      const { ownerKey, live, receipt, sb, sessionStore, transport } = setupReceiptCase({
        threadId: codexId,
        backend: "codex",
        statusType: "active",
        randomId: "id-55-1",
        requestJson: async reqPath => {
          if (reqPath === "/api/receipts/r-q-ok") {
            return {
              requestId: "r-q-ok",
              state: "completed",
              result: { ok: true, threadId: codexId, messageId: "q-rcpt-1", queueEpoch: "ep-r1", queueRevision: 2, queuedMessages: updatedQueue },
            };
          }
          if (reqPath === "/api/read/queue") {
            readQueueCalls += 1;
            return { threadId: codexId, queueEpoch: "ep-r1", queueRevision: 2, queuedMessages: updatedQueue };
          }
          return { ok: true };
        },
      });
      live.getState().ingestQueueSnapshot(codexId, {
        queueEpoch: "ep-r1",
        queueRevision: 1,
        queuedMessages: [{ id: "q-rcpt-1", text: "待暂停排队项", paused: false, manualPaused: false }],
        authoritative: true,
      });
      const createQueueCtrls = () => {
        const approval = approvalCtrlMod.createApprovalController({ transport, threadLiveStore: live, receiptStore: receipt, sidebarStore: sb, sessionStore });
        const composer = composerCtrlMod.createComposerController({
          transport,
          threadLiveStore: live,
          receiptStore: receipt,
          sidebarStore: sb,
          sessionStore,
          queueHooks: { reloadQueue: tid => approval.reloadQueue(tid) },
        });
        return { approval, composer };
      };
      const { approval, composer } = createQueueCtrls();
      const setPausePending = () =>
        receipt.getState().setPending(ownerKey, {
          clientMessageId: "q-rcpt-1",
          messageId: "q-rcpt-1",
          receiptId: "r-q-ok",
          threadId: codexId,
          action: "pauseQueued",
          state: "unknown",
        });
      setPausePending();
      await composer.pollPendingReceipt(ownerKey, "r-q-ok");
      const snapA = live.getState().byThreadId[codexId]?.queue;
      const pendingClearedA = receipt.getState().getPendingForTarget(ownerKey, storesMod.buildReceiptTargetKey({ threadId: codexId })) === null;
      const reloadedA = readQueueCalls >= 1;

      // 同样核对 approval.recoverPendingActions 路径
      readQueueCalls = 0;
      setPausePending();
      await approval.recoverPendingActions();
      const snapB = live.getState().byThreadId[codexId]?.queue;
      outcome.queue_completed = {
        pendingCleared: pendingClearedA && receipt.getState().getPendingForTarget(ownerKey, storesMod.buildReceiptTargetKey({ threadId: codexId })) === null,
        paused: snapA?.messages?.[0]?.paused === true && snapB?.messages?.[0]?.paused === true,
        queueRev: snapB?.version?.queueRevision ?? null,
        reloadedQueue: reloadedA && readQueueCalls >= 1,
      };
      composer.dispose();
      approval.dispose();
    }

    // 2) queue_failed (pauseQueued 409 失败 -> 清回执并刷新权威空队列)
    {
      let readQueueCalls = 0;
      const { ownerKey, live, receipt, sb, sessionStore, transport } = setupReceiptCase({
        threadId: codexId,
        backend: "codex",
        statusType: "active",
        randomId: "id-55-2",
        requestJson: async reqPath => {
          if (reqPath === "/api/receipts/r-q-fail") {
            return { requestId: "r-q-fail", state: "failed", result: { ok: false, code: 409, message: "队列项状态冲突" } };
          }
          if (reqPath === "/api/read/queue") {
            readQueueCalls += 1;
            return { threadId: codexId, queueEpoch: "ep-r2", queueRevision: 2, queuedMessages: [] };
          }
          return { ok: true };
        },
      });
      const seedFailedQueue = () =>
        live.getState().ingestQueueSnapshot(codexId, {
          queueEpoch: "ep-r2",
          queueRevision: 1,
          queuedMessages: [{ id: "q-rcpt-fail", text: "即将失败清空项", paused: false }],
          authoritative: true,
        });
      const setFailPending = () =>
        receipt.getState().setPending(ownerKey, {
          clientMessageId: "q-rcpt-fail",
          messageId: "q-rcpt-fail",
          receiptId: "r-q-fail",
          threadId: codexId,
          action: "pauseQueued",
          state: "unknown",
        });
      seedFailedQueue();
      const approval = approvalCtrlMod.createApprovalController({ transport, threadLiveStore: live, receiptStore: receipt, sidebarStore: sb, sessionStore });
      const composer = composerCtrlMod.createComposerController({
        transport,
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
        queueHooks: { reloadQueue: tid => approval.reloadQueue(tid) },
      });
      setFailPending();
      await composer.pollPendingReceipt(ownerKey, "r-q-fail");
      const composerReloaded = readQueueCalls >= 1;
      const composerCount = live.getState().byThreadId[codexId]?.queue.messages.length ?? -1;

      // 同样核对 approval.recoverPendingActions failed 路径
      seedFailedQueue();
      readQueueCalls = 0;
      setFailPending();
      await approval.recoverPendingActions();
      const snap = live.getState().byThreadId[codexId]?.queue;
      outcome.queue_failed = {
        pendingCleared: receipt.getState().getPendingForTarget(ownerKey, storesMod.buildReceiptTargetKey({ threadId: codexId })) === null,
        queueCount: composerCount === 0 && (snap?.messages.length ?? -1) === 0 ? 0 : -1,
        queueRev: snap?.version?.queueRevision ?? null,
        reloadedQueue: composerReloaded && readQueueCalls >= 1,
      };
      composer.dispose();
      approval.dispose();
    }

    // 3) send_settled (send 成功回执 -> 清回执 + 触发 /api/read/thread 补读 + 正文去重精确 1 次)
    {
      let readThreadCalls = 0;
      const { ownerKey, live, receipt, sb, sessionStore, transport } = setupReceiptCase({
        threadId: codexId,
        backend: "codex",
        statusType: "idle",
        randomId: "id-55-3",
        requestJson: async reqPath => {
          if (reqPath === "/api/receipts/r-send-ok") {
            return {
              requestId: "r-send-ok",
              state: "completed",
              result: { ok: true, threadId: codexId, turnId: "turn-m4-settled", clientUserMessageId: "cid-m4-settled", deliveryState: "accepted" },
            };
          }
          return { ok: true };
        },
      });
      const composer = composerCtrlMod.createComposerController({
        transport,
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
        onReloadThread: async tid => {
          if (tid === codexId) {
            readThreadCalls += 1;
            live.getState().ingestTurnsPatch(codexId, {
              mode: "replace",
              turns: [
                {
                  id: "turn-m4-settled",
                  status: "completed",
                  items: [
                    {
                      id: "u-m4-settled",
                      type: "userMessage",
                      clientId: "cid-m4-settled",
                      clientUserMessageId: "cid-m4-settled",
                      text: "回执确认发送正文",
                    },
                  ],
                },
              ],
            });
          }
        },
      });
      receipt.getState().setPending(ownerKey, {
        clientMessageId: "cid-m4-settled",
        receiptId: "r-send-ok",
        threadId: codexId,
        action: "send",
        draft: { text: "回执确认发送正文" },
        state: "unknown",
      });
      await composer.pollPendingReceipt(ownerKey, "r-send-ok");
      const reconciled = receipt.getState().reconcileOwnerTurns(ownerKey, live.getState().byThreadId[codexId]?.turns ?? [], { threadId: codexId }).turns;
      const bodyText = reconciled.flatMap(t => t.items.map(it => it.text ?? "")).join("\n");
      outcome.send_settled = {
        pendingCleared: receipt.getState().getPendingForTarget(ownerKey, storesMod.buildReceiptTargetKey({ threadId: codexId })) === null,
        occurrences: bodyText.split("回执确认发送正文").length - 1,
        reloadedThread: readThreadCalls >= 1,
      };
      composer.dispose();
    }

    // 4) steer_404_confirmed (Claude steerQueued 404 -> 核对 queue + history，清 pending，同步剩余队列，落入正文并重载线程)
    {
      let checkedQueue = false;
      let checkedHistory = false;
      let reloadedThread = false;
      const { ownerKey, live, receipt, sb, sessionStore, transport } = setupReceiptCase({
        threadId: claudeId,
        backend: "claude",
        statusType: "active",
        selectedThreadId: mode === "main" ? claudeId : "other-main",
        randomId: "id-55-4",
        requestJson: async reqPath => {
          if (reqPath === "/api/receipts/r-steer-404") {
            throw Object.assign(new Error("receipt not found"), { code: 404 });
          }
          if (reqPath === "/api/read/queue") {
            checkedQueue = true;
            return { threadId: claudeId, queueEpoch: "ep-cl-404", queueRevision: 2, queuedMessages: [{ id: "q-cl-rest", text: "剩余Claude排队" }] };
          }
          if (reqPath === "/api/read/history") {
            checkedHistory = true;
            return {
              threadId: claudeId,
              data: [
                {
                  id: "cl-turn-steered",
                  status: "completed",
                  items: [
                    {
                      id: "cl-u-steered",
                      type: "userMessage",
                      clientId: "q-cl-steer",
                      content: [{ type: "text", text: "待引导的Claude消息" }],
                    },
                  ],
                },
              ],
            };
          }
          return { ok: true };
        },
      });
      live.getState().ingestQueueSnapshot(claudeId, {
        queueEpoch: "ep-cl-404",
        queueRevision: 1,
        queuedMessages: [
          { id: "q-cl-steer", text: "待引导的Claude消息" },
          { id: "q-cl-rest", text: "剩余Claude排队" },
        ],
        authoritative: true,
      });
      const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
        auth: {
          getState: () => ({ authEpoch: receipt.getState().authEpoch, deviceId: "dev-55", authScope: "scope-55", authenticated: true, readOnly: false }),
        },
        conversation: {
          selectAndLoadThread: async () => {},
          reloadThread: async () => {},
        },
        composer: {
          saveDraft: async () => {},
          loadDraft: async () => null,
          deleteDraft: async () => {},
          saveAbortedMessageEditRecovery: async () => null,
          cancelPromptOptimizationsForThread: () => 0,
        },
        approval: { reloadQueue: async () => [] },
        sidebar: { loadSidebar: async () => {} },
        transport: { request: async () => ({}) },
        messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
        stores: {
          threadLive: live,
          receipt,
          streamPacer: { clearThreadPacerEntries: () => 0, clearAllPacerEntries: () => {} },
        },
        getSelectedThreadId: () => sessionStore.getState().selectedThreadId,
        showNotice: () => {},
      });
      let confirmedTextOnSteer = "";
      const composer = composerCtrlMod.createComposerController({
        transport,
        threadLiveStore: live,
        receiptStore: receipt,
        sidebarStore: sb,
        sessionStore,
        onReloadThread: async tid => {
          if (tid === claudeId) {
            reloadedThread = true;
            const confirmed = receipt.getState().owners[ownerKey]?.confirmedMessages ?? [];
            confirmedTextOnSteer = confirmed.map(item => item.text ?? "").join("\n");
            live.getState().ingestTurnsPatch(claudeId, {
              mode: "replace",
              turns: [
                {
                  id: "cl-turn-steered",
                  status: "completed",
                  items: [
                    {
                      id: "cl-u-steered",
                      type: "userMessage",
                      clientId: "q-cl-steer",
                      content: [{ type: "text", text: "待引导的Claude消息" }],
                    },
                  ],
                },
              ],
            });
          }
        },
        queueHooks: {
          confirmQueuedSteerDisplay: (tid, mid, res, explicitOwner) => pendingHooks.confirmQueuedSteerDisplay(tid, mid, res, explicitOwner),
        },
      });
      receipt.getState().setPending(ownerKey, {
        clientMessageId: "q-cl-steer",
        messageId: "q-cl-steer",
        receiptId: "r-steer-404",
        threadId: claudeId,
        action: "steerQueued",
        state: "unknown",
      });
      await composer.pollPendingReceipt(ownerKey, "r-steer-404");
      const queueSlice = live.getState().byThreadId[claudeId]?.queue;
      const reconciled = receipt.getState().reconcileOwnerTurns(ownerKey, live.getState().byThreadId[claudeId]?.turns ?? [], { threadId: claudeId }).turns;
      const bodyText = reconciled.flatMap(t => t.items.map(it => it.text ?? "")).join("\n");
      outcome.steer_404_confirmed = {
        pendingCleared: receipt.getState().getPendingForTarget(ownerKey, storesMod.buildReceiptTargetKey({ threadId: claudeId })) === null,
        queueIds: (queueSlice?.messages ?? []).map(m => m.id),
        queueRev: queueSlice?.version?.queueRevision ?? null,
        hasSteeredMessageInBody: confirmedTextOnSteer.includes("待引导的Claude消息") || bodyText.includes("待引导的Claude消息"),
        checkedQueue,
        checkedHistory,
        reloadedThread,
      };
      assert.ok(confirmedTextOnSteer.includes("待引导的Claude消息"), `LP-0055(${mode})：steer_404 须从 nativeItem.content 提取文本，避免生成空气泡`);
      composer.dispose();

      // 4b) approvalController.checkPendingSteerReceipt 404 路径（刷新后队列已清空待引导项，须从 nativeItem.content 提取正文而非空气泡）
      const liveB = storesMod.createThreadLiveStore();
      const receiptB = storesMod.createReceiptStore();
      const sbB = storesMod.createSidebarStore();
      liveB.getState().ingestThreadMeta(claudeId, { id: claudeId, backend: "claude", status: { type: "active" } });
      liveB.getState().ingestQueueSnapshot(claudeId, {
        queueEpoch: "ep-cl-404",
        queueRevision: 2,
        queuedMessages: [{ id: "q-cl-rest", text: "剩余Claude排队" }],
        authoritative: true,
      });
      const approvalB = approvalCtrlMod.createApprovalController({
        transport,
        threadLiveStore: liveB,
        receiptStore: receiptB,
        sidebarStore: sbB,
        sessionStore,
      });
      receiptB.getState().setPending(ownerKey, {
        clientMessageId: "q-cl-steer",
        messageId: "q-cl-steer",
        receiptId: "r-steer-404",
        threadId: claudeId,
        action: "steerQueued",
        state: "unknown",
      });
      await approvalB.recoverPendingActions();
      const confirmedB = receiptB.getState().owners[ownerKey]?.confirmedMessages ?? [];
      assert.ok(
        confirmedB.some(item => (item.text ?? "").includes("待引导的Claude消息")),
        `LP-0055(${mode})：approvalController steer_404 确认后须从 nativeItem.content 提取正文而非产生空气泡`,
      );
      approvalB.dispose();
    }

    return outcome;
  }

  const mainOutcome = await runFourReceiptsForOwner("main");
  const sideOutcome = await runFourReceiptsForOwner("side");

  assert.deepEqual(
    mainOutcome.queue_completed,
    { pendingCleared: true, paused: true, queueRev: 2, reloadedQueue: true },
    "[M4-10C] 主面板 queue_completed 结果不符",
  );
  assert.deepEqual(sideOutcome.queue_completed, mainOutcome.queue_completed, "[M4-10C] queue_completed 主侧结果必须完全一致");

  assert.deepEqual(
    mainOutcome.queue_failed,
    { pendingCleared: true, queueCount: 0, queueRev: 2, reloadedQueue: true },
    "[M4-10C] 主面板 queue_failed 结果不符",
  );
  assert.deepEqual(sideOutcome.queue_failed, mainOutcome.queue_failed, "[M4-10C] queue_failed 主侧结果必须完全一致");

  assert.deepEqual(mainOutcome.send_settled, { pendingCleared: true, occurrences: 1, reloadedThread: true }, "[M4-10C] 主面板 send_settled 结果不符");
  assert.deepEqual(sideOutcome.send_settled, mainOutcome.send_settled, "[M4-10C] send_settled 主侧结果必须完全一致");

  assert.deepEqual(
    mainOutcome.steer_404_confirmed,
    {
      pendingCleared: true,
      queueIds: ["q-cl-rest"],
      queueRev: 2,
      hasSteeredMessageInBody: true,
      checkedQueue: true,
      checkedHistory: true,
      reloadedThread: true,
    },
    "[M4-10C] 主面板 steer_404_confirmed 结果不符",
  );
  assert.deepEqual(sideOutcome.steer_404_confirmed, mainOutcome.steer_404_confirmed, "[M4-10C] steer_404_confirmed 主侧结果必须完全一致");
});

/* ---------- LPK-p0-pane-runtime-01 行为恢复测试（LP-0554） ---------- */

test("[LP-0554] handleReverted 中止在途读请求清缓存延迟重载、流式滚底联动移动端输入区及回底按钮 DETACHED/已读上报", async () => {
  const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const streamPacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const runtimeAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime", "useWorkspaceRuntime.ts"));
  const virtualSrc = readSource(VIRTUAL_DIR, "VirtualizedTranscript.tsx");
  const virtualAst = parseTsxFile(path.join(VIRTUAL_DIR, "VirtualizedTranscript.tsx"));
  const paneAst = parseTsxFile(path.join(CONV_DIR, "ConversationPane.tsx"));
  const poolAst = parseTsxFile(path.join(CONV_DIR, "MainTranscriptKeepAlivePool.tsx"));
  const helpersAst = parseTsxFile(path.join(CONV_DIR, "ConversationPaneHelpers.tsx"));

  // 1) handleReverted 前台/后台分支：中止在途读("会话已回退")、重置窗口与清旧轮次/流式节拍器、标 stale 并前台 50ms 延迟重载、后台仅标 pendingRenderDirty
  const threadId = "t-lp0554-revert";
  let now = 1000;
  let timerSeq = 1;
  const timers = new Map();
  const scheduledDelays = [];
  const abortedReasons = [];
  let reloadCalls = 0;
  const pendingReadResolvers = [];

  const live = threadLiveMod.createThreadLiveStore({ now: () => now });
  const receipt = receiptMod.createReceiptStore({ now: () => now });
  const sidebar = sidebarMod.createSidebarStore();
  const sessionStore = sessionMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ deviceId: "dev-554", selectedThreadId: threadId });
  live.getState().ingestThreadMeta(threadId, { id: threadId, status: { type: "idle" }, updatedAt: now });
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [{ id: "turn-old", status: "completed", items: [{ id: "item-old", type: "userMessage", text: "已回退旧消息" }] }],
    transcriptEvents: [{ id: "ev-old", kind: "info" }],
    olderCursor: "cursor-old",
    hasOlder: true,
    hasNewer: true,
    totalTurns: 9,
    historyError: "旧历史报错",
    syncState: "live",
  });
  live
    .getState()
    .setWindowMode(threadId, { windowMode: "detached", anchorTurnId: "turn-old", olderCursor: "cursor-old", hasOlder: true, hasNewer: true, totalTurns: 9 });
  streamPacer.registerStreamPacerEntry?.(`${threadId}:item-old`, { text: "旧流式文本" });
  streamPacerStoreMod.publishDisplayedLength(`${threadId}:item-old`, 5, true);

  let visible = true;
  const controller = convCtrlMod.createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    sessionStore,
    now: () => now,
    isPaneVisible: () => visible,
    setTimer: (cb, ms) => {
      const id = timerSeq++;
      scheduledDelays.push(ms);
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    transport: {
      requestJson: (apiPath, _body, opts) => {
        if (apiPath === "/api/read/thread") reloadCalls += 1;
        if (opts?.signal) {
          opts.signal.addEventListener("abort", () => {
            abortedReasons.push(opts.signal.reason?.message ?? String(opts.signal.reason ?? ""));
          });
        }
        return new Promise((resolve, reject) => {
          if (opts?.signal?.aborted) {
            reject(opts.signal.reason);
            return;
          }
          opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
          pendingReadResolvers.push(() => {
            if (apiPath === "/api/read/thread") resolve({ thread: { id: threadId, status: { type: "idle" } } });
            else
              resolve({
                data: [{ id: "turn-fresh", status: "completed", items: [{ id: "item-fresh", type: "userMessage", text: "回退后新历史" }] }],
                hasMore: false,
                nextCursor: null,
                totalTurns: 1,
              });
          });
        });
      },
      randomId: () => "id-554",
      isReadOnly: () => false,
    },
  });

  assert.equal(typeof controller.handleThreadReverted, "function", "ConversationController 须提供 handleThreadReverted 方法");
  const inFlightOld = controller.reloadThread(threadId);
  assert.equal(controller.hasInFlightRead(threadId), true, "在途读取期间 hasInFlightRead 应为 true");

  const fgRes = controller.handleThreadReverted(threadId);
  await inFlightOld.catch(() => {});
  assert.equal(fgRes.handled, true, "前台回退应被处理");
  assert.ok(abortedReasons.includes("会话已回退"), `在途读请求须以「会话已回退」中止，实际: ${JSON.stringify(abortedReasons)}`);
  const sliceAfterRevert = live.getState().byThreadId[threadId];
  assert.equal(sliceAfterRevert?.windowMode, "live_tail", "回退后须重置窗口模式为 live_tail");
  assert.deepEqual(sliceAfterRevert?.turns ?? [], [], "回退后须清空旧轮次防反污染 liveStore");
  assert.deepEqual(sliceAfterRevert?.transcriptEvents ?? [], [], "回退后须清空 transcriptEvents");
  assert.equal(sliceAfterRevert?.totalTurns, null, "回退后须清空 knownTurnCount/totalTurns");
  assert.equal(sliceAfterRevert?.historyError, "", "回退后须清空 historyError");
  assert.equal(sliceAfterRevert?.syncState, "stale", "回退后须标记 stale");
  assert.deepEqual(
    streamPacerStoreMod.getDisplayedLengthSnapshot(`${threadId}:item-old`),
    { displayedLength: -1, isStreaming: false },
    "回退后须清空对应会话流式节拍器缓存",
  );
  assert.equal(fgRes.scheduledReload, true, "前台可见面板回退应调度延迟重载");
  assert.equal(fgRes.pendingRenderDirty, false, "前台可见面板不应置 pendingRenderDirty");
  assert.ok(scheduledDelays.includes(50), `前台回退须延迟 50ms 重载，实际: ${JSON.stringify(scheduledDelays)}`);

  const reloadBeforeTimer = reloadCalls;
  const queuedTimers = [...timers.values()];
  timers.clear();
  for (const t of queuedTimers) t.cb();
  assert.equal(reloadCalls, reloadBeforeTimer + 1, "50ms 定时器到期后应发起回退重载");
  while (pendingReadResolvers.length > 0) pendingReadResolvers.shift()();
  await Promise.resolve();

  // 后台隐藏面板回退：仅清缓存并标 pendingRenderDirty，不立即调度 50ms 重载
  visible = false;
  const delaysBeforeBg = scheduledDelays.length;
  const bgRes = controller.handleThreadReverted(threadId);
  assert.equal(bgRes.scheduledReload, false, "后台隐藏面板回退不得调度前台重载");
  assert.equal(bgRes.pendingRenderDirty, true, "后台隐藏面板回退须标记 pendingRenderDirty");
  assert.equal(controller.isPendingRenderDirty(threadId), true, "isPendingRenderDirty 须返回 true");
  assert.equal(scheduledDelays.length, delaysBeforeBg, "后台回退不得新增重载定时器");
  controller.dispose();

  // 生产总装接线核验（AST）
  const onRevertedProp = findAstNodes(runtimeAst.program, n => n.type === "Property" && !n.computed && n.key?.name === "onThreadReverted")[0];
  assert.ok(
    onRevertedProp && findCalls(onRevertedProp.value, p => Boolean(p?.endsWith("handleThreadReverted"))).length > 0,
    "useWorkspaceRuntime.ts onThreadReverted 必须接入 handleThreadReverted",
  );

  // 2) 流式滚底与移动端输入区联动 + C3-0137 需求注释 + 同步折叠态判定
  assert.ok(
    virtualSrc.includes("用户要求流式输出期间手动滚动（尤其鼠标滚轮上滚）立即接管阅读位置，不再被自动拉回最新内容"),
    "VirtualizedTranscript.tsx 须保留 C3-0137 用户需求注释",
  );
  assert.ok(
    findCalls(paneAst.program, p => Boolean(p?.endsWith("isCollapsed"))).length > 0,
    "ConversationPane isBlockedFromReengage 须读取同步 composerScrollController.isCollapsed() 防触底展开后 React 状态滞后",
  );

  // 3) 回底按钮 DETACHED 回归、移动端同步展开重吸附与 LIVE_TAIL 到达底部已读上报（capabilities.readReceipts && !DETACHED && !isActiveThread）
  const { createServer } = await import("vite");
  const server = await createServer({
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    resolve: { alias: { "@elves/ui": path.join(REPO_ROOT, "packages/elves-ui/src/index.ts") } },
  });
  try {
    const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
    const paneHelpers = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
    const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
    const writerMod = await server.ssrLoadModule("/src/engines/virtual/transcriptScrollWriter.ts");
    assert.equal(typeof paneHelpers.canTriggerPaneReachedBottomRead, "function", "ConversationPaneHelpers 须导出 canTriggerPaneReachedBottomRead");
    assert.equal(typeof vtMod.shouldShowJumpToBottomButton, "function", "VirtualizedTranscript 须导出 shouldShowJumpToBottomButton");
    assert.equal(typeof writerMod.measureUserScrollDelta, "function", "OPT-042 5.3：transcriptScrollWriter 须导出 measureUserScrollDelta");
    assert.match(virtualSrc, /\bmeasureUserScrollDelta\s*\(/, "OPT-042 5.3：VirtualizedTranscript 必须统一经 measureUserScrollDelta 从滚动事件计算用户位移");

    // OPT-042 5.3：移动端收放改为由滚动事件里的 measureUserScrollDelta 驱动（在 anchor.onScroll 更新 lastScrollTop 之前计算）；
    // 程序改写 scrollTop 算 0 不误折叠，用户真实上滚折叠，下滑触底后同步展开并恢复 autoFollow（无额外容差窗口）。
    const mobileComposer = paneMod.createComposerScrollController({
      enabled: true,
      isNarrowViewport: () => true,
      canCollapseNow: () => true,
    });
    let reengagedCount = 0;
    const anchor = scrollAnchor.createScrollAnchorController({
      initialAutoFollow: true,
      isBlockedFromReengage: () => mobileComposer.isCollapsed(),
      onBottomScrollWhileBlocked: () => mobileComposer.expand({ recheckFollow: false }),
      onReengage: () => {
        reengagedCount += 1;
      },
    });
    const scrollEl = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 };
    anchor.syncScrollTop(600);

    // 列表程序改写不触发折叠
    writerMod.writeTranscriptScrollTop(scrollEl, 520, { controller: anchor, source: "virtualizer" });
    const rewriteDelta = writerMod.measureUserScrollDelta(scrollEl, {
      scrollTop: scrollEl.scrollTop,
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
      lastScrollTop: anchor.getLastScrollTop(),
      programmaticNavActive: anchor.isProgrammaticNavigationActive(),
    });
    assert.equal(rewriteDelta, 0, "程序写入不得产生收放位移");
    mobileComposer.scrollConversation(rewriteDelta, scrollEl);
    assert.equal(mobileComposer.isCollapsed(), false, "列表程序改写后移动端输入区不得误折叠");

    // 用户真实上滚 -160px：必须在 anchor.onScroll 之前调用 measureUserScrollDelta
    anchor.onUserScrollIntent("up");
    scrollEl.scrollTop = 360;
    const userUpDelta = writerMod.measureUserScrollDelta(scrollEl, {
      scrollTop: scrollEl.scrollTop,
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
      lastScrollTop: anchor.getLastScrollTop(),
      programmaticNavActive: anchor.isProgrammaticNavigationActive(),
    });
    assert.equal(userUpDelta, -160, "用户真实上滚应精确测得 -160px 位移");
    mobileComposer.scrollConversation(userUpDelta, scrollEl);
    anchor.onScroll({ scrollTop: 360, scrollHeight: 1000, clientHeight: 400, nowMs: 100 });
    assert.equal(mobileComposer.isCollapsed(), true, "用户上滚后移动端输入区应进入折叠态");

    scrollEl.scrollTop = 585;
    anchor.onScroll({ scrollTop: 585, scrollHeight: 1000, clientHeight: 400, nowMs: 200 });
    assert.equal(mobileComposer.isCollapsed(), false, "下滑触底后输入区须同步展开");
    assert.equal(anchor.getState().autoFollow, true, "同步展开后 isBlockedFromReengage()=false 须立即恢复贴底跟随");
    assert.equal(reengagedCount, 1, "触底展开应触发一次 onReengage");

    const mainPane = coreModel.createConversationPaneIdentity({ paneId: "main-1", paneKind: "main", threadId: "t-1" });
    const sidePane = coreModel.createConversationPaneIdentity({ paneId: "side-1", paneKind: "side", threadId: "t-side" });
    const subPane = coreModel.createConversationPaneIdentity({ paneId: "sub-1", paneKind: "subagent", threadId: "t-sub" });

    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({ pane: mainPane, windowMode: "live_tail", isRunning: false }),
      true,
      "主面板空闲 live_tail 应允许到达底部已读上报",
    );
    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({ pane: sidePane, windowMode: "live_tail", isRunning: false }),
      true,
      "侧边面板空闲 live_tail 应允许到达底部已读上报",
    );
    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({ pane: subPane, windowMode: "live_tail", isRunning: false }),
      false,
      "子智能体 readReceipts=false 禁止上报已读",
    );
    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({
        pane: { ...mainPane, capabilities: { ...mainPane.capabilities, readReceipts: false } },
        windowMode: "live_tail",
        isRunning: false,
      }),
      false,
      "显式 capabilities.readReceipts=false 时禁止上报已读",
    );
    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({ pane: mainPane, windowMode: "live_tail", isRunning: true }),
      false,
      "活跃执行中会话禁止到达底部自动上报已读",
    );
    assert.equal(
      paneHelpers.canTriggerPaneReachedBottomRead({ pane: mainPane, windowMode: "detached", isRunning: false }),
      false,
      "DETACHED 历史窗口禁止上报已读",
    );

    assert.equal(
      vtMod.shouldShowJumpToBottomButton({ isDetached: true, showJumpToBottom: false, itemsLength: 3 }),
      true,
      "DETACHED 模式下即使位于切片底端，悬浮回底按钮也须保持可达",
    );
    assert.equal(vtMod.shouldShowJumpToBottomButton({ isDetached: false, showJumpToBottom: false, itemsLength: 3 }), false);
    assert.equal(vtMod.shouldShowJumpToBottomButton({ isDetached: true, showJumpToBottom: true, itemsLength: 0 }), false);
    const detachedReturnBranch = findAstNodes(
      virtualAst.program,
      n =>
        n.type === "IfStatement" &&
        findAstNodes(n.test, t => getMemberPath(t) === "isDetachedRef.current").length > 0 &&
        findCalls(n.consequent, p => Boolean(p?.endsWith("onReturnToLatestRef.current"))).length > 0,
    );
    assert.ok(detachedReturnBranch.length > 0, "VirtualizedTranscript 点击回底按钮在 DETACHED 模式下须直接调用 onReturnToLatest");
    assert.ok(
      findCalls(virtualAst.program, p => Boolean(p?.endsWith("onReachedBottomReadRef.current"))).length > 0,
      "VirtualizedTranscript LIVE_TAIL 点击回底按钮后须触发 onReachedBottomRead",
    );
    const poolVtOpen = findJsxOpenings(poolAst.program, "VirtualizedTranscript")[0];
    assert.ok(poolVtOpen, "MainTranscriptKeepAlivePool 必须渲染 VirtualizedTranscript");
    assert.ok(getJsxAttr(poolVtOpen, "onReachedBottomRead")?.value, "MainTranscriptKeepAlivePool 须向 VirtualizedTranscript 透传 onReachedBottomRead");
    const poolDetachedExpr = unwrapTsExpr(getJsxAttr(poolVtOpen, "isDetached")?.value?.expression);
    assert.equal(poolDetachedExpr?.type, "BinaryExpression");
    assert.equal(poolDetachedExpr.operator, "===");
    assert.equal(getMemberPath(poolDetachedExpr.left), "windowMode");
    assert.equal(unwrapTsExpr(poolDetachedExpr.right)?.value, "detached", "MainTranscriptKeepAlivePool 须向 VirtualizedTranscript 透传 isDetached");
    assert.ok(
      findCalls(helpersAst.program, "canTriggerPaneReachedBottomRead").length > 0,
      "ConversationPaneHelpers 须使用 canTriggerPaneReachedBottomRead 守护已读上报",
    );
  } finally {
    await server.close();
  }
});

/* ---------- LPK-p0-pane-events-01 行为恢复测试（LP-0555） ---------- */

test("[LP-0555] 多面板捕获阶段焦点登记、resetTranscriptState 统一重置、模型菜单 backend 透传及 relatedThreadsChanged 侧边闭环", async () => {
  const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sessionMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const streamPacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const composerAsts = [parseTsxFile(path.join(CONV_DIR, "PromptComposer.tsx")), parseTsxFile(path.join(CONV_DIR, "PromptComposerControls.tsx"))];
  const paneAst = parseTsxFile(path.join(CONV_DIR, "ConversationPane.tsx"));
  const runtimeAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime", "useWorkspaceRuntime.ts"));

  // 1) resetTranscriptState：中止在途读请求（"重置正文视图"）、清流式节拍器、重置窗口/轮次/sessionPlan/版本追踪并复位 lifecycleState
  const threadId = "t-lp0555-reset";
  let now = 2000;
  const abortedReasons = [];
  const live = threadLiveMod.createThreadLiveStore({ now: () => now });
  const receipt = receiptMod.createReceiptStore({ now: () => now });
  const sidebar = sidebarMod.createSidebarStore();
  const sessionStore = sessionMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ deviceId: "dev-555", selectedThreadId: threadId });
  live.getState().ingestThreadMeta(threadId, { id: threadId, status: { type: "idle" }, updatedAt: now });
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [{ id: "turn-1", status: "completed", items: [{ id: "item-1", type: "userMessage", text: "重置前正文" }] }],
    transcriptEvents: [{ id: "ev-1", kind: "info" }],
    sessionPlan: [{ step: "旧任务计划", status: "in_progress" }],
    olderCursor: "cur-1",
    hasOlder: true,
    hasNewer: true,
    totalTurns: 5,
    historyError: "历史读取失败",
    historyErrorCode: "err",
    transcriptChecking: true,
    touchTurns: ["turn-1"],
    touchItems: ["turn-1:item-1"],
    syncState: "live",
  });
  live
    .getState()
    .setWindowMode(threadId, { windowMode: "detached", anchorTurnId: "turn-1", olderCursor: "cur-1", hasOlder: true, hasNewer: true, totalTurns: 5 });
  streamPacer.registerStreamPacerEntry?.(`${threadId}:item-1`, { text: "流式正文" });
  streamPacerStoreMod.publishDisplayedLength(`${threadId}:item-1`, 4, true);

  const controller = convCtrlMod.createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    sessionStore,
    now: () => now,
    transport: {
      requestJson: (_apiPath, _body, opts) =>
        new Promise((_resolve, reject) => {
          if (opts?.signal?.aborted) {
            abortedReasons.push(opts.signal.reason?.message ?? String(opts.signal.reason ?? ""));
            reject(opts.signal.reason);
            return;
          }
          opts?.signal?.addEventListener(
            "abort",
            () => {
              abortedReasons.push(opts.signal.reason?.message ?? String(opts.signal.reason ?? ""));
              reject(opts.signal.reason);
            },
            { once: true },
          );
        }),
      randomId: () => "id-555",
      isReadOnly: () => false,
    },
  });

  assert.equal(typeof controller.resetTranscriptState, "function", "ConversationController 须提供 resetTranscriptState 统一重置入口");
  controller.dispatchLifecycle({ type: "MARK_STALE" }, { threadId });
  controller.dispatchLifecycle({ type: "HISTORY_FAILED", message: "旧历史报错" }, { threadId });
  const inFlight = controller.reloadThread(threadId);
  const resetRes = controller.resetTranscriptState(threadId);
  await inFlight.catch(() => {});

  assert.equal(resetRes.handled, true, "存活控制器调用 resetTranscriptState 应返回 handled=true");
  assert.ok(abortedReasons.includes("重置正文视图"), `resetTranscriptState 须以「重置正文视图」中止在途读请求，实际: ${JSON.stringify(abortedReasons)}`);
  const sliceAfterReset = live.getState().byThreadId[threadId];
  assert.equal(sliceAfterReset?.windowMode, "live_tail", "resetTranscriptState 须将窗口模式重置为 live_tail");
  assert.deepEqual(sliceAfterReset?.turns ?? [], [], "resetTranscriptState 须清空 turns");
  assert.deepEqual(sliceAfterReset?.transcriptEvents ?? [], [], "resetTranscriptState 须清空 transcriptEvents");
  assert.equal(sliceAfterReset?.sessionPlan, null, "resetTranscriptState 须清空 sessionPlan");
  assert.equal(sliceAfterReset?.historyError, "", "resetTranscriptState 须清空 historyError");
  assert.equal(sliceAfterReset?.transcriptChecking, false, "resetTranscriptState 须清零 transcriptChecking");
  assert.equal(sliceAfterReset?.touchedTurns?.size ?? 0, 0, "resetTranscriptState 须清空 touchedTurns 版本映射");
  assert.equal(sliceAfterReset?.touchedItems?.size ?? 0, 0, "resetTranscriptState 须清空 touchedItems 版本映射");
  assert.deepEqual(
    streamPacerStoreMod.getDisplayedLengthSnapshot(`${threadId}:item-1`),
    { displayedLength: -1, isStreaming: false },
    "resetTranscriptState 须同步清空流式节拍器缓存",
  );
  assert.equal(resetRes.lifecycleState.historyFetch.status, "idle", "resetTranscriptState 须复位 historyFetch.status 为 idle");
  assert.equal(resetRes.lifecycleState.historyFetch.error, "", "resetTranscriptState 须清空 historyFetch.error");
  assert.equal(resetRes.lifecycleState.freshness, "unknown", "resetTranscriptState 须将 stale freshness 复位为 unknown");

  // 非 stale 的 freshness（如 fresh）在 resetTranscriptState 后保持原值
  controller.dispatchLifecycle({ type: "HISTORY_LOADED", latestPage: true }, { threadId });
  const resetFreshRes = controller.resetTranscriptState(threadId);
  assert.equal(resetFreshRes.lifecycleState.freshness, "fresh", "非 stale freshness 在 resetTranscriptState 后应保持原值");

  // 已释放控制器调用 resetTranscriptState 直接早退
  controller.dispose();
  const disposedRes = controller.resetTranscriptState(threadId);
  assert.equal(disposedRes.handled, false, "已释放控制器调用 resetTranscriptState 须早退返回 handled=false");

  // 2) eventsBridge：remote/relatedThreadsChanged 支持 params.parentThreadId 回退并透传 closedThreadIds
  const receivedRelatedEvents = [];
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    sessionStore,
    onRelatedThreadsChanged: (parentThreadId, closedIds, params) => {
      receivedRelatedEvents.push({ parentThreadId, closedIds, params });
    },
  });
  bridge.receive({
    method: "remote/relatedThreadsChanged",
    params: { parentThreadId: "parent-555", closedThreadIds: ["side-closed-1"], reason: "closed" },
  });
  assert.deepEqual(
    receivedRelatedEvents,
    [
      {
        parentThreadId: "parent-555",
        closedIds: ["side-closed-1"],
        params: { parentThreadId: "parent-555", closedThreadIds: ["side-closed-1"], reason: "closed" },
      },
    ],
    "eventsBridge 须将 remote/relatedThreadsChanged 的 parentThreadId 与 closedThreadIds 完整转发给 onRelatedThreadsChanged",
  );

  // 3) C1b-0058：AST 校验 PromptComposerControls 向 ComposerModelEffortMenu 透传 backend
  const modelMenuOpen = composerAsts.flatMap(ast => findJsxOpenings(ast.program, "ComposerModelEffortMenu"))[0];
  assert.ok(modelMenuOpen, "PromptComposer 必须渲染 ComposerModelEffortMenu");
  assert.ok(getJsxAttr(modelMenuOpen, "backend")?.value?.type === "JSXExpressionContainer", "PromptComposer 渲染 ComposerModelEffortMenu 时必须透传 backend");

  // 4) ConversationPane 多面板 capture pointerdown / focusin 焦点追踪 + useWorkspaceRuntime relatedThreadsChanged 侧边重载闭环 + ComposerModelEffortMenu 后端分支
  const { createServer } = await import("vite");
  const server = await createServer({
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    resolve: { alias: { "@elves/ui": path.join(REPO_ROOT, "packages/elves-ui/src/index.ts") } },
  });
  try {
    const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
    const ssrPaneRegistry = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");
    const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
    const menusMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");

    assert.equal(typeof paneMod.bindConversationPaneFocusTracking, "function", "ConversationPane 须导出 bindConversationPaneFocusTracking");
    assert.ok(findCalls(paneAst.program, "bindConversationPaneFocusTracking").length > 0, "ConversationPane 须在根节点挂载 bindConversationPaneFocusTracking");

    const createFakeRoot = () => {
      const listeners = [];
      const root = {
        hidden: false,
        closest: () => null,
        contains: node => node === root,
        addEventListener(type, fn, opts) {
          const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
          const signal = typeof opts === "object" && opts ? opts.signal : undefined;
          const entry = { type, fn, capture };
          listeners.push(entry);
          signal?.addEventListener(
            "abort",
            () => {
              const idx = listeners.indexOf(entry);
              if (idx >= 0) listeners.splice(idx, 1);
            },
            { once: true },
          );
        },
        removeEventListener(type, fn) {
          const idx = listeners.findIndex(item => item.type === type && item.fn === fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
        fire(type) {
          for (const entry of [...listeners]) {
            if (entry.type === type) entry.fn({ type, target: root });
          }
        },
        listeners,
      };
      return root;
    };

    const prevMain = ssrPaneRegistry.getMainConversationPane();
    const prevFocused = ssrPaneRegistry.getFocusedConversationPane();
    const fakeMainAdapter = { id: "main-pane", primaryMain: true, disposed: false, threadId: "t-main" };
    ssrPaneRegistry.registerMainConversationPane(fakeMainAdapter);
    const mainRoot = createFakeRoot();
    const sideRoot = createFakeRoot();
    const subRoot = createFakeRoot();

    const mainBinding = paneMod.bindConversationPaneFocusTracking(mainRoot, {
      getPane: () => coreModel.createConversationPaneIdentity({ paneId: "main-pane", paneKind: "main", threadId: "t-main" }),
    });
    const sideBinding = paneMod.bindConversationPaneFocusTracking(sideRoot, {
      getPane: () => coreModel.createConversationPaneIdentity({ paneId: "side-pane-1", paneKind: "side", threadId: "t-side-1" }),
    });
    const subBinding = paneMod.bindConversationPaneFocusTracking(subRoot, {
      getPane: () => coreModel.createConversationPaneIdentity({ paneId: "sub-pane-1", paneKind: "subagent", threadId: "t-sub-1" }),
    });

    try {
      assert.ok(
        mainRoot.listeners.some(item => item.type === "pointerdown" && item.capture === true),
        "ConversationPane 根节点须以 capture: true 监听 pointerdown",
      );
      assert.ok(
        mainRoot.listeners.some(item => item.type === "focusin" && item.capture === true),
        "ConversationPane 根节点须以 capture: true 监听 focusin",
      );

      // 主面板 pointerdown：命中已注册 mainPane 且补齐 mode="main" 与 root
      mainRoot.fire("pointerdown");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane(), fakeMainAdapter, "点击主面板须将焦点登记为当前主面板句柄");
      assert.equal(fakeMainAdapter.mode, "main", "主面板句柄须具备 mode='main' 避免 Esc 仲裁误判为侧边面板");
      assert.equal(fakeMainAdapter.root, mainRoot, "主面板句柄须同步当前根节点引用");
      assert.equal(ssrPaneRegistry.getLastActiveWritablePane(), fakeMainAdapter, "可写主面板聚焦须更新 lastActiveWritablePane");

      // 侧边面板 focusin：切换焦点到侧边可写面板并更新 lastActiveWritablePane
      sideRoot.fire("focusin");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane()?.id, "side-pane-1", "聚焦侧边面板须将焦点切换为侧边面板");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane()?.mode, "side", "侧边面板焦点句柄 mode 须为 side");
      assert.equal(ssrPaneRegistry.getLastActiveWritablePane()?.id, "side-pane-1", "可写侧边面板聚焦须更新 lastActiveWritablePane");

      // 只读子智能体 pointerdown：更新 focusedPane 但不覆写 lastActiveWritablePane
      subRoot.fire("pointerdown");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane()?.id, "sub-pane-1", "点击子智能体面板须更新 focusedConversationPane");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane()?.mode, "subagent", "子智能体焦点句柄 mode 须为 subagent");
      assert.equal(ssrPaneRegistry.getLastActiveWritablePane()?.id, "side-pane-1", "只读子智能体聚焦不得覆写 lastActiveWritablePane");

      // dispose 后卸载监听器、清除焦点且不再响应迟到事件
      subBinding.dispose();
      assert.equal(subBinding.paneHandle.disposed, true, "dispose 后 paneHandle.disposed 须为 true");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane(), null, "当前焦点面板 dispose 后须清空 focusedConversationPane");
      assert.equal(subRoot.listeners.length, 0, "dispose 后须移除根节点 pointerdown/focusin 监听");
      subRoot.fire("pointerdown");
      assert.equal(ssrPaneRegistry.getFocusedConversationPane(), null, "dispose 后不再响应焦点事件");
    } finally {
      mainBinding.dispose();
      sideBinding.dispose();
      subBinding.dispose();
      ssrPaneRegistry.unregisterMainConversationPane(fakeMainAdapter);
      if (prevMain) ssrPaneRegistry.registerMainConversationPane(prevMain);
      ssrPaneRegistry.setFocusedConversationPane(prevFocused);
    }

    // useWorkspaceRuntime：dispatchRelatedThreadsChangedInRuntime 覆盖关闭侧边、桌面存活侧边重载与手机整页侧边重载
    assert.equal(typeof runtimeMod.dispatchRelatedThreadsChangedInRuntime, "function", "useWorkspaceRuntime 须导出 dispatchRelatedThreadsChangedInRuntime");
    const relatedProp = findAstNodes(runtimeAst.program, n => n.type === "Property" && !n.computed && n.key?.name === "onRelatedThreadsChanged")[0];
    assert.ok(
      relatedProp && findCalls(relatedProp.value, "dispatchRelatedThreadsChangedInRuntime").length > 0,
      "useWorkspaceRuntime onRelatedThreadsChanged 须调用 dispatchRelatedThreadsChangedInRuntime",
    );

    const retiredBatches = [];
    const invalidatedMenus = [];
    const reloadedMainSides = [];
    const invalidatedSideTabs = [];

    runtimeMod.dispatchRelatedThreadsChangedInRuntime({
      parentThreadId: "parent-1",
      closedIds: ["side-closed"],
      params: { reason: "closed" },
      selectedThreadId: "parent-1",
      relatedView: null,
      readerSessions: {
        "thread:parent-1": {
          tabs: [
            { id: "tab-1", kind: "side", threadId: "side-closed" },
            { id: "tab-2", kind: "side", threadId: "side-alive" },
            { id: "tab-3", kind: "file", threadId: "parent-1" },
          ],
        },
        "thread:parent-other": {
          tabs: [{ id: "tab-4", kind: "side", threadId: "side-other-parent" }],
        },
      },
      retireClosedSideThreads: (ids, opts) => {
        retiredBatches.push({ ids, opts });
      },
      invalidateRelatedMenu: parentId => {
        invalidatedMenus.push(parentId);
      },
      reloadMainSideThread: id => {
        reloadedMainSides.push(id);
      },
      invalidateSideTabThread: id => {
        invalidatedSideTabs.push(id);
      },
    });
    assert.deepEqual(retiredBatches, [{ ids: ["side-closed"], opts: { notify: true, reason: "closed" } }], "closedIds 须交由 retireClosedSideThreads 退场");
    assert.deepEqual(invalidatedMenus, ["parent-1"], "应同步刷新父会话关联菜单");
    assert.deepEqual(invalidatedSideTabs, ["side-alive"], "仅同父会话且未在 closedIds 的桌面侧边标签应触发重载");
    assert.deepEqual(reloadedMainSides, [], "当前主会话不是侧边整页时不触发主侧边重载");

    // 手机/Android 整页侧边会话（父会话匹配且未被关闭）须触发 reloadMainSideThread
    reloadedMainSides.length = 0;
    invalidatedSideTabs.length = 0;
    runtimeMod.dispatchRelatedThreadsChangedInRuntime({
      parentThreadId: "parent-1",
      closedIds: [],
      params: {},
      selectedThreadId: "side-mobile-alive",
      relatedView: { kind: "side", threadId: "side-mobile-alive", parentThreadId: "parent-1" },
      readerSessions: {},
      retireClosedSideThreads: () => {},
      invalidateRelatedMenu: () => {},
      reloadMainSideThread: id => {
        reloadedMainSides.push(id);
      },
      invalidateSideTabThread: id => {
        invalidatedSideTabs.push(id);
      },
    });
    assert.deepEqual(reloadedMainSides, ["side-mobile-alive"], "手机/Android 整页侧边在父会话变更且自身未关闭时须触发重载");

    // 手机/Android 整页侧边本身位于 closedIds 时仅退场、不重复重载
    reloadedMainSides.length = 0;
    retiredBatches.length = 0;
    runtimeMod.dispatchRelatedThreadsChangedInRuntime({
      parentThreadId: "parent-1",
      closedIds: ["side-mobile-alive"],
      params: { reason: "expired" },
      selectedThreadId: "side-mobile-alive",
      relatedView: { kind: "side", threadId: "side-mobile-alive", parentThreadId: "parent-1" },
      readerSessions: {},
      retireClosedSideThreads: (ids, opts) => {
        retiredBatches.push({ ids, opts });
      },
      invalidateRelatedMenu: () => {},
      reloadMainSideThread: id => {
        reloadedMainSides.push(id);
      },
      invalidateSideTabThread: () => {},
    });
    assert.deepEqual(retiredBatches, [{ ids: ["side-mobile-alive"], opts: { notify: true, reason: "expired" } }]);
    assert.deepEqual(reloadedMainSides, [], "已关闭的手机整页侧边不得再触发重载");

    // ComposerModelEffortMenu 接收 backend="claude" 时按 Claude 别名（resolvedModel）匹配友好名称
    const claudeHtml = renderToStaticMarkup(
      React.createElement(menusMod.ComposerModelEffortMenu, {
        backend: "claude",
        models: [
          {
            id: "sonnet",
            model: "sonnet",
            displayName: "Claude Sonnet 4.6",
            resolvedModel: "claude-sonnet-4-6",
            equivalentModels: ["claude-sonnet-4-6-20260501"],
          },
        ],
        selectedModelId: "claude-sonnet-4-6",
        reasoningEffort: "",
        canSwitchEffort: false,
      }),
    );
    assert.match(claudeHtml, /Claude Sonnet 4\.6/, "ComposerModelEffortMenu 接收 backend='claude' 时须按别名匹配展示友好模型名");
  } finally {
    await server.close();
  }
});

test("[LP-0113][Suite 7][R3-BUG4] 双面板同屏双向异步提示词优化零抢焦/选区保护与侧边会话优化接入（旧用例 scripts/conversation-pane-parity-lifecycle.test.mjs:195-332）", async () => {
  const optHelpers = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationHelpers.ts");
  const optState = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts");
  const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "reader", "SideSessionView.tsx"), "utf8");
  const sidePartsSrc = `${readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "reader", "SideSessionViewParts.tsx"), "utf8")}\n${readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "reader", "SideSessionViewHooks.tsx"), "utf8")}`;

  assert.equal(typeof optHelpers.canPromptOptimizationHostTakeFocus, "function", "promptOptimizationHelpers 须导出 canPromptOptimizationHostTakeFocus");
  assert.equal(typeof optState.createPanePromptOptimizationRunner, "function", "promptOptimizationState 须导出 createPanePromptOptimizationRunner");
  assert.match(sidePartsSrc, /export function useSidePromptOptimization\b/, "SideSessionViewParts 须导出 useSidePromptOptimization");
  assert.match(sideViewSrc, /useSidePromptOptimization\s*\(/, "SideSessionView 须接入 useSidePromptOptimization");
  assert.match(sideViewSrc, /promptOptimization=\{[\s\S]{0,80}promptOptimization\}/, "SideSessionView 须向 SideConversationPane 透传 promptOptimization");
  assert.match(sideViewSrc, /onTriggerPromptOptimization=/, "SideSessionView 须向 SideConversationPane 透传 onTriggerPromptOptimization");
  assert.match(sideViewSrc, /onCancelPromptOptimization=/, "SideSessionView 须向 SideConversationPane 透传 onCancelPromptOptimization");
  assert.match(sideViewSrc, /onUndoPromptOptimization=/, "SideSessionView 须向 SideConversationPane 透传 onUndoPromptOptimization");

  const prevDoc = globalThis.document;
  const prevMain = paneRegistry.getMainConversationPane();
  const prevFocused = paneRegistry.getFocusedConversationPane();

  const bodyEl = { nodeType: 1, tagName: "BODY" };
  const docEl = { nodeType: 1, tagName: "HTML" };
  const fakeDoc = {
    hidden: false,
    body: bodyEl,
    documentElement: docEl,
    activeElement: bodyEl,
    openDialog: null,
    querySelector(selector) {
      if (selector === "dialog[open]") return this.openDialog;
      return null;
    },
  };
  globalThis.document = fakeDoc;

  const makeMockPaneDom = (paneId, paneKind, threadId) => {
    let promptRef = null;
    const root = {
      nodeType: 1,
      tagName: "SECTION",
      hidden: false,
      getAttribute: name => (name === "data-pane-id" ? paneId : name === "data-pane-kind" ? paneKind : null),
      contains: node => node === root || node === promptRef,
      closest: () => null,
      querySelector: () => promptRef,
    };
    const prompt = {
      nodeType: 1,
      tagName: "TEXTAREA",
      isConnected: true,
      disabled: false,
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
      focusCalls: 0,
      parentElement: root,
      contains: node => node === prompt,
      closest: sel => {
        if (sel === "[hidden],[inert]") return null;
        if (sel === "[data-pane-id]" || sel === "[data-pane-kind]") return root;
        return null;
      },
      getAttribute: () => null,
      focus() {
        this.focusCalls += 1;
        fakeDoc.activeElement = prompt;
        paneRegistry.setFocusedConversationPane(paneHandle);
      },
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    };
    promptRef = prompt;
    const paneHandle = {
      id: paneId,
      paneId,
      mode: paneKind,
      primaryMain: paneKind === "main",
      threadId,
      visible: true,
      disposed: false,
      root,
      refs: { prompt },
      composer: { paneId },
    };
    return { root, prompt, paneHandle };
  };

  const mainDom = makeMockPaneDom("main-pane", "main", "thread-parent");
  const sideDom = makeMockPaneDom("side-pane-codex-parity", "side", "thread-side-codex");
  paneRegistry.registerMainConversationPane(mainDom.paneHandle);
  paneRegistry.registerConversationPane(sideDom.paneHandle);

  const notices = [];
  const bgDrafts = new Map();
  let mainDraft = { text: "主待优化", skills: [], fileMentions: [], inlineQuotes: [] };
  let sideDraft = { text: "侧待优化", skills: [], fileMentions: [], inlineQuotes: [] };
  mainDom.prompt.value = mainDraft.text;
  sideDom.prompt.value = sideDraft.text;

  let releaseMainOpt = null;
  let releaseSideOpt = null;
  let resolveMainStarted = null;
  let resolveSideStarted = null;
  const mainOptStarted = new Promise(resolve => {
    resolveMainStarted = resolve;
  });
  const sideOptStarted = new Promise(resolve => {
    resolveSideStarted = resolve;
  });
  const mainFocusEvents = [];
  const sideFocusEvents = [];

  // 主面板未显式传入 canTakeFocus，依赖默认合理焦点判定（结合 canPaneTakeFocus / document.activeElement）
  const mainRunner = optState.createPromptOptimizationRunner({
    getOwnerScope: () => "scope-dual-opt",
    getDeviceId: () => "dev-1",
    getActiveDraftKey: () => "thread-parent",
    getActiveQueuedEditId: () => null,
    canOptimize: () => true,
    isPaneVisible: () => true,
    isSurfaceVisible: () => true,
    getActiveDraft: () => mainDraft,
    applyActiveDraft: next => {
      mainDraft = { ...mainDraft, ...next };
      mainDom.prompt.value = mainDraft.text;
    },
    persistActiveDraft: async () => {
      bgDrafts.set("thread-parent", structuredClone(mainDraft));
    },
    loadBackgroundDraft: async key => bgDrafts.get(key) ?? null,
    saveBackgroundDraft: async (key, next) => {
      bgDrafts.set(key, structuredClone(next));
    },
    optimizePrompt: ({ input, requestId }) =>
      new Promise(resolve => {
        releaseMainOpt = () => resolve({ status: "completed", requestId, text: `主面板已优化：${input}`, totalTokens: 20 });
        resolveMainStarted();
      }),
    cancelPromptOptimization: async () => {},
    onModelRequired: () => {},
    showNotice: (msg, isErr) => notices.push({ pane: "main", msg, isErr: Boolean(isErr) }),
    onApplied: info => notices.push({ pane: "main", mode: info.mode, focus: info.focus, msg: `提示词已优化（${info.totalTokens ?? 0}）` }),
    onAfterApplied: ({ focus }) => {
      mainFocusEvents.push(focus);
      if (focus) {
        mainDom.prompt.focus();
        mainDom.prompt.setSelectionRange(mainDom.prompt.value.length, mainDom.prompt.value.length);
      }
    },
  });

  // 侧边面板经 createPanePromptOptimizationRunner 接入（与 SideSessionView 保持一致）
  const sideRunner = optState.createPanePromptOptimizationRunner(() => ({
    paneKind: "side",
    paneId: "side-pane-codex-parity",
    ownerScope: "scope-dual-opt",
    deviceId: "dev-1",
    draftKey: "thread-side-codex",
    supported: true,
    settingsSupported: true,
    readOnly: false,
    visible: true,
    draft: sideDraft,
    applyDraft: next => {
      sideDraft = { ...sideDraft, ...next };
      sideDom.prompt.value = sideDraft.text;
    },
    loadDraft: async tid => bgDrafts.get(tid ?? "") ?? null,
    saveDraft: async (tid, next) => {
      bgDrafts.set(tid ?? "", structuredClone(next));
    },
    optimizePrompt: ({ input, requestId }) =>
      new Promise(resolve => {
        releaseSideOpt = () => resolve({ status: "completed", requestId, text: `侧边已优化：${input}`, totalTokens: 20 });
        resolveSideStarted();
      }),
    cancelPromptOptimization: async () => {},
    showNotice: (msg, isErr) => notices.push({ pane: "side", msg, isErr: Boolean(isErr) }),
    onAppliedNotice: (mode, totalTokens) => notices.push({ pane: "side", mode, msg: `提示词已优化（${totalTokens ?? 0}）` }),
    onAfterApplied: ({ focus }) => {
      sideFocusEvents.push(focus);
      if (focus) {
        sideDom.prompt.focus();
        sideDom.prompt.setSelectionRange(sideDom.prompt.value.length, sideDom.prompt.value.length);
      }
    },
  }));

  try {
    // [R3-BUG4 方向 1] 主面板发起异步优化 → 聚焦侧边输入框并设置非折叠选区 [1, 4] → 主面板完成不得抢走侧边焦点与选区
    mainDom.prompt.focus();
    const mainTask = mainRunner.trigger();
    await mainOptStarted;
    assert.equal(typeof releaseMainOpt, "function", "主面板 optimizePrompt 必须已触发");

    sideDom.prompt.focus();
    sideDom.prompt.value = "侧边输入不变";
    sideDraft = { ...sideDraft, text: "侧边输入不变" };
    sideDom.prompt.setSelectionRange(1, 4);
    assert.deepEqual(
      { start: sideDom.prompt.selectionStart, end: sideDom.prompt.selectionEnd },
      { start: 1, end: 4 },
      "侧边输入框前置选区必须成功定位在 [1, 4]",
    );

    releaseMainOpt();
    await mainTask;
    assert.equal(mainDom.prompt.value, "主面板已优化：主待优化", "主面板异步优化结果须写回主面板输入框");
    assert.equal(fakeDoc.activeElement === sideDom.prompt, true, "[PC][R3-BUG4] 主面板异步优化完成后绝不得从侧边输入框抢走焦点");
    assert.equal(sideDom.prompt.value, "侧边输入不变", "[PC][R3-BUG4] 主面板异步优化不得改写侧边输入框文本");
    assert.deepEqual([sideDom.prompt.selectionStart, sideDom.prompt.selectionEnd], [1, 4], "[PC][R3-BUG4] 主面板异步优化不得破坏侧边非折叠选区 [1, 4]");
    assert.deepEqual(mainFocusEvents, [false], "主面板失焦完成时 onAfterApplied 必须收到 focus: false");

    // [R3-BUG4 方向 2] 侧边面板发起异步优化 → 聚焦主面板输入框并设置非折叠选区 [1, 4] → 侧边完成不得抢走主面板焦点与选区
    sideDom.prompt.focus();
    sideDom.prompt.value = "侧待优化";
    sideDraft = { ...sideDraft, text: "侧待优化" };
    sideRunner.syncView();
    const sideTask = sideRunner.triggerWithValidation();
    await sideOptStarted;
    assert.equal(typeof releaseSideOpt, "function", "侧边面板 optimizePrompt 必须已触发");

    mainDom.prompt.focus();
    mainDom.prompt.value = "主区输入不变";
    mainDraft = { ...mainDraft, text: "主区输入不变" };
    mainDom.prompt.setSelectionRange(1, 4);
    assert.deepEqual(
      { start: mainDom.prompt.selectionStart, end: mainDom.prompt.selectionEnd },
      { start: 1, end: 4 },
      "主面板输入框前置选区必须成功定位在 [1, 4]",
    );

    releaseSideOpt();
    await sideTask;
    assert.equal(sideDom.prompt.value, "侧边已优化：侧待优化", "侧边面板异步优化结果须写回侧边输入框");
    assert.equal(fakeDoc.activeElement === mainDom.prompt, true, "[PC][R3-BUG4] 侧边面板异步优化完成后绝不得从主面板输入框抢走焦点");
    assert.equal(mainDom.prompt.value, "主区输入不变", "[PC][R3-BUG4] 侧边面板异步优化不得改写主面板输入框文本");
    assert.deepEqual([mainDom.prompt.selectionStart, mainDom.prompt.selectionEnd], [1, 4], "[PC][R3-BUG4] 侧边面板异步优化不得破坏主面板非折叠选区 [1, 4]");
    assert.deepEqual(sideFocusEvents, [false], "侧边面板失焦完成时 onAfterApplied 必须收到 focus: false");

    // 焦点回到侧边自身：撤销应恢复原文且允许本面板回焦，不改主面板文本
    sideDom.prompt.focus();
    sideRunner.syncView();
    assert.equal(sideRunner.getViewState().status, "applied", "侧边优化完成后应进入淡绿可撤销态");
    sideRunner.undo();
    assert.equal(sideDom.prompt.value, "侧待优化", "侧边点击撤销须恢复原提示词");
    assert.equal(mainDom.prompt.value, "主区输入不变", "侧边撤销绝不得影响主面板文本");
    assert.equal(sideFocusEvents.at(-1), true, "侧边面板自身聚焦状态下撤销应允许回焦");

    // 边界：页面隐藏 / 打开弹窗 / 外部输入框聚焦时，canPromptOptimizationHostTakeFocus 均返回 false
    fakeDoc.hidden = true;
    assert.equal(
      optHelpers.canPromptOptimizationHostTakeFocus({
        paneKind: "side",
        paneId: "side-pane-codex-parity",
        isPaneVisible: true,
        isSurfaceVisible: true,
        doc: fakeDoc,
      }),
      false,
      "页面隐藏时禁止提示词优化抢焦",
    );
    fakeDoc.hidden = false;
    fakeDoc.openDialog = { open: true };
    assert.equal(
      optHelpers.canPromptOptimizationHostTakeFocus({
        paneKind: "side",
        paneId: "side-pane-codex-parity",
        isPaneVisible: true,
        isSurfaceVisible: true,
        doc: fakeDoc,
      }),
      false,
      "存在打开弹窗 dialog[open] 时禁止提示词优化抢焦",
    );
    fakeDoc.openDialog = null;
    fakeDoc.activeElement = {
      nodeType: 1,
      tagName: "INPUT",
      closest: () => null,
      getAttribute: () => null,
    };
    assert.equal(
      optHelpers.canPromptOptimizationHostTakeFocus({
        paneKind: "main",
        isPaneVisible: true,
        isSurfaceVisible: true,
        doc: fakeDoc,
      }),
      false,
      "焦点在面板外输入框时禁止提示词优化抢焦",
    );
  } finally {
    mainRunner.dispose();
    sideRunner.dispose();
    optState.clearPromptOptimizations({ notifyServer: false });
    paneRegistry.unregisterConversationPane(sideDom.paneHandle);
    paneRegistry.unregisterMainConversationPane(mainDom.paneHandle);
    if (prevMain) paneRegistry.registerMainConversationPane(prevMain);
    paneRegistry.setFocusedConversationPane(prevFocused);
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

/* ==================== LPK-p1-final-conv-01：LP-0486 / LP-0622 / LP-0638 ==================== */

// 搬自 6072e9be6：scripts/harness-ui-state/12-instances-ui-components.case.mjs:2326（会话存在后台任务时点亮对应编辑框强调色发光描边，并为编辑区全部提示文字添加统一前缀）与 composer-view-model.js:117-128,185-191
test("[LP-0486] 后台任务编辑框发光描边面板能力门控、断线/新建熄灭与 AGY sendSyncSatisfied 提前释放", async () => {
  const rt = await loadWorkspaceSsrRuntime();
  const dockStageMod = rt.dockStageMod;
  const sendStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/send-state.ts");
  const lifecycleMod = await rt.server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx");

  assert.equal(
    typeof dockStageMod.resolveDockHasBackgroundTasks,
    "function",
    "ConversationDockStage 必须导出 resolveDockHasBackgroundTasks 门控面板后台任务指示",
  );

  const mainPane = coreModel.createConversationPaneIdentity({ paneId: "main-bg", paneKind: "main", threadId: "t-bg-1", backend: "codex" });
  const sidePane = coreModel.createConversationPaneIdentity({ paneId: "side-bg", paneKind: "side", threadId: "t-side-1", backend: "codex" });
  const subagentPane = coreModel.createConversationPaneIdentity({ paneId: "sub-bg", paneKind: "subagent", threadId: "t-sub-1", backend: "codex" });

  // 1) 主会话在线且存在后台任务时点亮；侧边/子代理、能力关闭、断线、新建、无会话、任务归零立即熄灭
  assert.equal(dockStageMod.resolveDockHasBackgroundTasks({ pane: mainPane, hasBackgroundTasks: true, creating: false, connected: true }), true);
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: sidePane, hasBackgroundTasks: true, creating: false, connected: true }),
    false,
    "侧边面板 backgroundTasksIndicator=false 不得点亮后台任务发光描边与前缀",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: subagentPane, hasBackgroundTasks: true, creating: false, connected: true }),
    false,
    "子代理面板不得点亮后台任务发光描边",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({
      pane: { ...mainPane, capabilities: { ...mainPane.capabilities, backgroundTasksIndicator: false } },
      hasBackgroundTasks: true,
      creating: false,
      connected: true,
    }),
    false,
    "显式禁用 backgroundTasksIndicator 时不得点亮",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: mainPane, hasBackgroundTasks: true, creating: false, connected: false }),
    false,
    "断线时必须立即熄灭后台任务发光描边",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: mainPane, hasBackgroundTasks: true, creating: true, connected: true }),
    false,
    "新建会话时必须立即熄灭后台任务发光描边",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: { ...mainPane, threadId: null }, hasBackgroundTasks: true, creating: false, connected: true }),
    false,
    "未绑定会话时不得点亮后台任务发光描边",
  );
  assert.equal(
    dockStageMod.resolveDockHasBackgroundTasks({ pane: mainPane, hasBackgroundTasks: false, creating: false, connected: true }),
    false,
    "后台任务归零后必须立即熄灭",
  );

  // 2) 编辑区全部提示文字在主会话有后台任务时统一加“后台任务执行中，”前缀且防重复，断线/新建恢复原提示
  const mainCaps = mainPane.capabilities;
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      backend: "codex",
      capabilities: mainCaps,
      text: "",
      onTextChange: () => {},
      hasBackgroundTasks: true,
      connected: true,
    }),
    "后台任务执行中，给 Codex 发送消息，输入 / 选择命令…",
  );
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      backend: "codex",
      capabilities: mainCaps,
      text: "",
      onTextChange: () => {},
      hasBackgroundTasks: true,
      connected: true,
      placeholder: "后台任务执行中，已是前缀",
    }),
    "后台任务执行中，已是前缀",
  );
  assert.equal(
    lifecycleMod.resolveComposerPlaceholder({
      backend: "codex",
      capabilities: mainCaps,
      text: "",
      onTextChange: () => {},
      hasBackgroundTasks: true,
      connected: false,
    }),
    "连接已中断，可继续编辑草稿，恢复连接后发送…",
  );

  // 3) AGY sendSyncSatisfied：兼容数组 turns 与 Map turns，收到本轮回复/思考立即释放同步中
  const agyTurnsArray = [
    { id: "turn-old", status: "completed", items: [{ id: "u-0", type: "userMessage" }] },
    { id: "turn-agy-2", status: "inProgress", items: [{ id: "r-1", type: "reasoning", text: "思考中" }] },
  ];
  assert.equal(
    sendStateMod.sendSyncSatisfied(
      { threadId: "t-agy", turnId: "turn-agy-2", clientUserMessageId: "c-2" },
      { creating: false, selectedId: "t-agy", thread: { id: "t-agy" }, turns: agyTurnsArray, active: false },
    ),
    true,
    "turns 为数组且带 turnId 时，本轮思考/回复到达必须立即满足 sendSyncSatisfied",
  );
  assert.equal(
    sendStateMod.sendSyncSatisfied(
      { threadId: "t-agy", turnId: "turn-agy-2", clientUserMessageId: "c-2" },
      { creating: false, selectedId: "t-agy", thread: null, turns: agyTurnsArray, active: true },
    ),
    true,
    "turns 为数组且 active=true 时，即使 thread 详情尚未到达也应立即释放同步中以展示停止按钮",
  );
  assert.equal(
    sendStateMod.sendSyncSatisfied(
      { threadId: "t-agy", turnId: "turn-agy-2", clientUserMessageId: "c-2" },
      { creating: false, selectedId: "t-agy", thread: null, turns: agyTurnsArray, active: false },
    ),
    false,
    "新建会话 thread 尚未加载且非执行态时不得提前释放同步中",
  );
  assert.equal(
    sendStateMod.sendSyncSatisfied(
      { threadId: "t-agy", turnId: "turn-agy-2", clientUserMessageId: "c-2" },
      { creating: true, selectedId: "t-agy", thread: { id: "t-agy" }, turns: agyTurnsArray, active: true },
    ),
    false,
    "仍在新建态时不得释放同步中",
  );

  // 4) WorkspaceRootApp 必须在渲染准备/状态变更时调用 composer.tryReleaseSendSync 并门控关联视图不亮发光描边
  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootAppSrc, /composer\.tryReleaseSendSync\(/, "WorkspaceRootApp 必须接入 composer.tryReleaseSendSync 及时释放 AGY 同步中状态");
  const dockSrc = readSource(CONV_DIR, "ConversationDockStage.tsx");
  assert.match(
    dockSrc,
    /hasBackgroundTasks=\{resolveDockHasBackgroundTasks\(props\)\}/,
    "ConversationDockStage 必须经 resolveDockHasBackgroundTasks 门控透传 hasBackgroundTasks",
  );
});

// 搬自 6072e9be6：assets/harness/features/messages/media.js:54-143,232-237 & 16-ws-binary-media-collapsed.case.mjs:2099
test("[LP-0622] 图片重试 mediaReadVersion 全链路接线（conversationController / WorkspaceRootApp / ConversationPane / ConversationMessageRow）", async () => {
  const rt = await loadWorkspaceSsrRuntime();
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const rowMod = rt.rowMod;

  const threadId = "t-media-ver";
  const liveStore = createThreadLiveStore();
  const prevSession = useSessionStore.getState();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore({ localStorage: createMemoryStorage() });
  useSessionStore.getState().syncFromCoreState({ selectedThreadId: threadId, deviceId: "dev-media" });

  let historyPageMode = "initial";
  let mismatchNext = false;
  const ctrl = createConversationController({
    paneId: "main-media",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore: useSessionStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "dev-media",
      isReadOnly: () => false,
      requestJson: async (endpoint, body) => {
        if (endpoint === "/api/read/thread") {
          return { thread: { id: threadId, title: "图片测试", backend: "codex", status: { type: "idle" } } };
        }
        if (endpoint === "/api/read/history") {
          if (body?.turnId) {
            if (mismatchNext) {
              mismatchNext = false;
              return { scope: "turns", threadId: "other-thread", turnId: body.turnId, data: [] };
            }
            if (!body.itemCursor) {
              return {
                scope: "items",
                threadId,
                turnId: body.turnId,
                data: [{ id: "other-item", type: "agentMessage", text: "page1" }],
                itemsNextCursor: "cur-2",
              };
            }
            return {
              scope: "items",
              threadId,
              turnId: body.turnId,
              data: [
                {
                  id: "m-img-1",
                  type: "userMessage",
                  remoteImages: [{ source: "/api/desktop/input-files/a.png", url: "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa", mime: "image/png" }],
                },
              ],
              itemsNextCursor: null,
            };
          }
          if (body?.cursor) {
            return {
              threadId,
              data: [{ id: "turn-0", status: "completed", items: [{ id: "m-0", type: "userMessage", text: "older" }] }],
              nextCursor: null,
            };
          }
          return {
            threadId,
            data: [
              {
                id: "turn-1",
                status: "completed",
                items: [
                  {
                    id: "m-img-1",
                    type: "userMessage",
                    remoteImages: [{ source: "/api/desktop/input-files/a.png", url: "/api/images/oldaaaaaaaaaaaaaaaaaaaaa", mime: "image/png" }],
                  },
                ],
              },
            ],
            nextCursor: historyPageMode === "initial" ? "older-1" : null,
          };
        }
        return { ok: true };
      },
    },
  });

  try {
    assert.equal(typeof ctrl.getMediaReadVersion, "function", "conversationController 必须暴露 getMediaReadVersion");
    assert.equal(typeof ctrl.subscribeMediaReadVersion, "function", "conversationController 必须暴露 subscribeMediaReadVersion");
    assert.equal(ctrl.getMediaReadVersion(threadId), 0);

    let notifications = 0;
    const unsub = ctrl.subscribeMediaReadVersion(() => {
      notifications += 1;
    });

    // 1) 主历史读取落位推进 mediaReadVersion
    await ctrl.reloadThread(threadId);
    const v1 = ctrl.getMediaReadVersion(threadId);
    assert.ok(v1 > 0, "历史读取落位后必须推进 mediaReadVersion");
    assert.ok(notifications >= 1, "推进 mediaReadVersion 时必须通知订阅者");

    // 2) 上翻旧历史推进 mediaReadVersion
    await ctrl.loadOlderHistory(threadId);
    const v2 = ctrl.getMediaReadVersion(threadId);
    assert.ok(v2 > v1, "上翻旧历史成功后必须继续推进 mediaReadVersion");

    // 3) 单轮图片重试返回校验失配抛中文错且不推进版本
    mismatchNext = true;
    await assert.rejects(
      () =>
        ctrl.refreshTurnMediaAsset({
          threadId,
          turnId: "turn-1",
          itemId: "m-img-1",
          source: "/api/desktop/input-files/a.png",
        }),
      /图片历史返回内容与当前轮次不一致/,
    );
    assert.equal(ctrl.getMediaReadVersion(threadId), v2, "单轮刷新校验失败时不得推进 mediaReadVersion");

    // 4) 单轮图片重试跨页命中并推进 mediaReadVersion 且返回值带 mediaReadVersion
    const refreshed = await ctrl.refreshTurnMediaAsset({
      threadId,
      turnId: "turn-1",
      itemId: "m-img-1",
      source: "/api/desktop/input-files/a.png",
    });
    assert.equal(refreshed?.url, "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa");
    assert.ok(refreshed?.mediaReadVersion > v2, "单轮图片重试成功后返回值须携带递增后的 mediaReadVersion");
    assert.equal(ctrl.getMediaReadVersion(threadId), refreshed?.mediaReadVersion);
    unsub();

    // 5) buildMessageRowProps 与四个视图文件完整透传 mediaReadVersion 与 onRetryMedia
    const pane = coreModel.createConversationPaneIdentity({ paneId: "main-media", paneKind: "main", threadId, backend: "codex" });
    const rowProps = rowMod.buildMessageRowProps({
      props: {
        pane,
        items: [],
        retryOwnerKey: "owner-1",
        mediaReadVersion: v2 + 1,
        onRetryMedia: async () => refreshed,
      },
      item: { id: "m-img-1", role: "user", text: "img", turnId: "turn-1" },
      isLastItem: true,
      isRunning: false,
      hasActiveDock: false,
      collapsedRetryCount: 0,
      interactions: {
        highlightedMessageId: null,
        handleJumpToQuoteSource: () => {},
        handleOpenMediaImage: () => {},
        handleOpenMediaVideo: () => {},
        handlePreviewMarkdownMedia: () => {},
        handlePreviewVideo: () => {},
      },
      onToggleActivity: () => {},
    });
    assert.equal(rowProps.mediaReadVersion, v2 + 1, "buildMessageRowProps 必须透传 mediaReadVersion");
    assert.equal(rowProps.retryOwnerKey, "owner-1");
    assert.equal(typeof rowProps.onRetryMedia, "function");

    const paneSrc = readSource(CONV_DIR, "ConversationPane.tsx");
    const rowSrc = readSource(CONV_DIR, "ConversationMessageRow.tsx");
    const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
    assert.match(paneSrc, /mediaReadVersion=\{rowProps\.mediaReadVersion\}/, "ConversationPane 正文 MarkdownView 必须透传 mediaReadVersion");
    assert.match(paneSrc, /onRetryMedia=\{handleRetryMarkdownMedia\}/, "ConversationPane 正文 MarkdownView 必须透传 onRetryMedia");
    assert.match(
      rowSrc,
      /mediaReadVersion=\{props\.mediaReadVersion\}/,
      "ConversationMessageRow MessageMediaStrip 与活动 MarkdownView 必须透传 mediaReadVersion",
    );
    assert.match(rootAppSrc, /subscribeMediaReadVersion/, "WorkspaceRootApp 必须订阅 conversation.subscribeMediaReadVersion");
    assert.match(rootAppSrc, /mediaReadVersion:/, "WorkspaceRootApp 必须向 ConversationPane 透传 mediaReadVersion");
  } finally {
    ctrl.dispose();
    useSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSession.selectedThreadId, deviceId: prevSession.deviceId });
  }
});

// 搬自 6072e9be6：scripts/manual-unread.test.mjs:294,408 & assets/harness/features/messages/user-content.js:339-415
test("[LP-0638] markVisibleThreadRead 强守卫不可被 force/opened 绕过、滚离底部拦截、5 秒防重复刷新与侧栏同步", async () => {
  const rt = await loadWorkspaceSsrRuntime();
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const listStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");
  const paneHelpersMod = await rt.server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");

  const threadId = "t-read-guard";
  const liveStore = createThreadLiveStore();
  const prevSession = useSessionStore.getState();
  const sessionStore = useSessionStore;
  const receiptStore = createReceiptStore();
  const timers = [];
  const sidebarStore = createSidebarStore({
    localStorage: createMemoryStorage(),
    setTimer: (cb, delay) => {
      const handle = { cb, delay, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: handle => {
      if (handle) handle.cleared = true;
    },
  });

  const markReadCalls = [];
  let failNextMarkRead = false;
  let transportReadOnly = false;
  let deferredReloadCount = 0;
  const markedReadCallbacks = [];
  const scopeKey = "dev-lp0638";

  const seedSidebar = () => {
    const row = {
      id: threadId,
      title: "优先事项主会话",
      backend: "codex",
      instanceId: "codex:local",
      hasUnreadTurn: true,
      unread: true,
      priority: { active: false, attentionState: "unread" },
    };
    sessionStore.getState().syncFromCoreState({
      selectedThreadId: threadId,
      deviceId: scopeKey,
      readOnly: false,
      sidebar: {
        threads: [{ ...row }],
        pinned: [{ ...row }],
        projects: [{ id: "p1", name: "repo", threads: [{ ...row }] }],
        unreadSideThreads: [],
      },
    });
    sidebarStore.getState().syncPrioritySnapshot(
      {
        recentPriorityIds: [threadId],
        recentPriorityClearableIds: [],
      },
      null,
    );
  };

  seedSidebar();
  liveStore.getState().ingestThreadMeta(threadId, {
    id: threadId,
    title: "优先事项主会话",
    hasUnreadTurn: true,
    status: { type: "idle" },
    priority: { active: false, attentionState: "unread" },
  });

  const ctrl = createConversationController({
    paneId: "main-read",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore,
    receiptStore,
    sidebarStore,
    onThreadRead: id => markedReadCallbacks.push(id),
    onDeferredSidebarReload: () => {
      deferredReloadCount += 1;
    },
    transport: {
      getAuthScope: () => scopeKey,
      isReadOnly: () => transportReadOnly,
      requestJson: async (endpoint, body) => {
        if (endpoint === "/api/action/markRead") {
          markReadCalls.push(body?.threadId);
          if (failNextMarkRead) {
            failNextMarkRead = false;
            throw new Error("markRead failed");
          }
          return { ok: true };
        }
        return { ok: true };
      },
    },
  });

  try {
    // 1) 强守卫绝不可被 opened: true 或 force: true（兼容 history.ts:244）绕过
    // 1a) 页面隐藏
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: true }), {
      reported: false,
      suppressed: true,
    });
    // 1b) 设备只读
    sessionStore.getState().syncFromCoreState({ readOnly: true });
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false }), {
      reported: false,
      suppressed: true,
    });
    sessionStore.getState().syncFromCoreState({ readOnly: false });
    // 1c) 传输只读
    transportReadOnly = true;
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false }), {
      reported: false,
      suppressed: true,
    });
    transportReadOnly = false;
    // 1d) 离线
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false, backendOnline: false }), {
      reported: false,
      suppressed: true,
    });
    // 1e) 手动未读保护（OPT-017）：即使传 force: true，无 clearManualUnreadHold 也不得反冲
    sidebarStore.getState().holdManualUnread(threadId, scopeKey);
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false }), {
      reported: false,
      suppressed: true,
    });
    // 显式解除但请求失败时必须保留 hold
    failNextMarkRead = true;
    const failedClear = await ctrl.reportThreadRead(threadId, { opened: true, clearManualUnreadHold: true, pageHidden: false });
    assert.equal(failedClear.reported, false);
    assert.equal(sidebarStore.getState().isManualUnreadHeld(threadId, scopeKey), true, "markRead 失败时不得提前解除手动未读保护");
    assert.equal(sidebarStore.getState().isReadRefreshSuppressed(threadId), false, "markRead 失败时必须取消 5 秒防重复刷新抑制");
    sidebarStore.getState().clearManualUnreadHold(threadId, scopeKey);
    markReadCalls.length = 0;

    // 1f) 删除中/已删除会话（user-content.js:371-372）一律拦截
    sidebarStore.getState().beginDeletionConfirm(threadId, "优先事项主会话", "rcpt-del-1", scopeKey);
    sidebarStore.getState().markDeletionSubmitting(threadId, scopeKey);
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false }), {
      reported: false,
      suppressed: true,
    });
    sidebarStore.getState().clearDeletionRecord(threadId, scopeKey);
    // 1f-2) 主面板隐藏（paneVisible: false）同样不得被 opened/force 绕过
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { opened: true, force: true, pageHidden: false, paneVisible: false }), {
      reported: false,
      suppressed: true,
    });
    assert.equal(markReadCalls.length, 0, "强守卫拦截分支绝不得发出 markRead 请求");

    // 1g) 外部占用主会话（manual-unread.test.mjs P0-1）放行 markRead（设备非只读且非子代理）
    transportReadOnly = true;
    liveStore.getState().ingestThreadMeta(threadId, { externalWriter: true, readOnly: true });
    const extRes = await ctrl.reportThreadRead(threadId, { opened: true, pageHidden: false });
    assert.equal(extRes.reported, true, "外部占用主会话在设备非只读时必须放行 markRead");
    transportReadOnly = false;
    liveStore.getState().ingestThreadMeta(threadId, { externalWriter: false, readOnly: false, hasUnreadTurn: true });
    seedSidebar();
    markReadCalls.length = 0;
    markedReadCallbacks.length = 0;
    sidebarStore.getState().cancelReadRefreshSuppression(threadId);
    listStateMod.cancelSidebarReadSuppression(threadId);

    // 1h) liveStore.hasUnreadTurn 滞后为 false 但侧栏仍标未读时，取并集不得漏发 markRead
    liveStore.getState().ingestThreadMeta(threadId, { hasUnreadTurn: false });
    seedSidebar();
    const unionRes = await ctrl.reportThreadRead(threadId, { pageHidden: false, followMessages: true });
    assert.deepEqual(unionRes, { reported: true, suppressed: false }, "侧栏仍为未读时即使 liveStore 为 false 也必须上报 markRead");
    assert.deepEqual(markReadCalls, [threadId]);
    liveStore.getState().ingestThreadMeta(threadId, { hasUnreadTurn: true });
    seedSidebar();
    markReadCalls.length = 0;
    markedReadCallbacks.length = 0;
    sidebarStore.getState().cancelReadRefreshSuppression(threadId);
    listStateMod.cancelSidebarReadSuppression(threadId);

    // 2) 滚离底部（followMessages=false）守卫：ConversationPaneHelpers 与 controller 双向拦截被动已读，显式 opened: true 放行
    const mainPane = coreModel.createConversationPaneIdentity({ paneId: "main-read", paneKind: "main", threadId, backend: "codex" });
    assert.equal(
      paneHelpersMod.canTriggerPaneReachedBottomRead({ pane: mainPane, windowMode: "live_tail", isActiveThread: false, autoFollow: false }),
      false,
      "滚离底部（autoFollow=false）时 canTriggerPaneReachedBottomRead 必须拦截被动已读",
    );
    assert.equal(paneHelpersMod.canTriggerPaneReachedBottomRead({ pane: mainPane, windowMode: "live_tail", isActiveThread: false, autoFollow: true }), true);
    assert.equal(typeof ctrl.setFollowMessages, "function", "conversationController 必须暴露 setFollowMessages 以感知滚离底部状态");
    ctrl.setFollowMessages(false);
    assert.deepEqual(await ctrl.reportThreadRead(threadId, { pageHidden: false }), {
      reported: false,
      suppressed: true,
    });
    assert.equal(markReadCalls.length, 0, "滚离底部时被动 reportThreadRead 不得误消蓝点");

    // 3) 显式打开（opened: true）绕过 followMessages 并执行 5 秒防重复刷新、延迟补拉登记与本地侧栏/回调同步
    const openRes = await ctrl.reportThreadRead(threadId, { opened: true, pageHidden: false });
    assert.deepEqual(openRes, { reported: true, suppressed: false });
    assert.deepEqual(markReadCalls, [threadId]);
    assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, false);
    assert.equal(sessionStore.getState().sidebar?.threads?.[0]?.hasUnreadTurn, false);
    assert.equal(sessionStore.getState().sidebar?.pinned?.[0]?.hasUnreadTurn, false);
    assert.equal(sessionStore.getState().sidebar?.projects?.[0]?.threads?.[0]?.hasUnreadTurn, false);
    assert.deepEqual(markedReadCallbacks, [threadId]);
    assert.equal(sidebarStore.getState().isReadRefreshSuppressed(threadId), true, "markRead 成功后必须登记 5 秒 sidebarStore 防重复刷新窗口");
    assert.equal(listStateMod.sidebarReadRefreshSuppressions.has(threadId), true, "markRead 成功后必须同步登记协议层 5 秒防重复刷新窗口");
    assert.equal(sidebarStore.getState().deferredReadRefreshIds.includes(threadId), true, "优先事项主会话本地清未读且缺 clearable 资格时必须登记延迟补拉");

    // 5 秒到期触发一次静默后台补拉
    const activeTimer = timers.findLast(t => !t.cleared);
    assert.ok(activeTimer, "必须挂接 5 秒防重复刷新定时器");
    assert.equal(activeTimer.delay, 5000);
    activeTimer.cb();
    assert.equal(deferredReloadCount, 1, "5 秒到期且仍缺 recentPriorityClearableIds 时必须触发一次后台侧栏补拉");
    assert.equal(sidebarStore.getState().isReadRefreshSuppressed(threadId), false);
  } finally {
    ctrl.dispose();
    listStateMod.cancelSidebarReadSuppression(threadId);
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: prevSession.selectedThreadId,
      deviceId: prevSession.deviceId,
      readOnly: prevSession.readOnly,
      sidebar: prevSession.sidebar,
    });
  }
});

// 搬自 6072e9be6：scripts/conversation-pane-parity-lifecycle.test.mjs:195-480
// 收口 LP-0113 分支 1/3/4 并补全主面板 canTakeFocus/paneKind 透传：
// - 主面板 promptOptimization 显式透传 paneKind/canTakeFocus 防双面板抢焦；
// - visibilitychange(hidden) 中止主/侧全部在途历史读取并联动 abortAllPaneReads / notifySidePanesVisibilityChanged(false)；
// - remote/unauthorized 与主动登出接入 onClearPrivateInputs，清租约、清双面板附件、清 live-store、清持久化草稿与优化任务；
// - WorkspaceRootApp 在 authenticated=false 或 authEpoch 变更时彻底清零主面板 draft（含 draft.attachments）。
test("[LP-0113][Suite 7][R1-BUG3][R2-BUG05/08][R3-BUG3/4] 双面板租约、切后台中止双面板读、未授权/登出清双附件与主面板 canTakeFocus 透传（PC + 手机）", async () => {
  const rt = await loadWorkspaceSsrRuntime();
  const runtimeMod = await rt.server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  const convMod = await rt.server.ssrLoadModule("/src/workspace/runtime/conversationController.ts");
  const composerMod = await rt.server.ssrLoadModule("/src/workspace/runtime/composerController.ts");
  const authMod = await rt.server.ssrLoadModule("/src/workspace/runtime/authController.ts");
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "useWorkspaceRootAux.ts"), "utf8");
  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps", "elves-workspace", "src", "workspace", "runtime", "useWorkspaceRuntime.ts"), "utf8");
  const optState = await rt.server.ssrLoadModule("/src/workspace/conversation/promptOptimizationState.ts");
  const { createThreadLiveStore } = await rt.server.ssrLoadModule("/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await rt.server.ssrLoadModule("/src/stores/receiptStore.ts");
  const { createSidebarStore } = await rt.server.ssrLoadModule("/src/stores/sidebarStore.ts");
  const { useSessionStore } = await rt.server.ssrLoadModule("/src/stores/sessionStore.ts");
  const { createReaderStore } = await rt.server.ssrLoadModule("/src/workspace/reader/readerStore.ts");
  const { createStreamPacerExternalStore } = await rt.server.ssrLoadModule("/src/stores/streamPacerStore.ts");
  const ssrPaneRegistry = await rt.server.ssrLoadModule("/src/protocol/core/pane-registry.ts");
  const ssrLiveStore = await rt.server.ssrLoadModule("/src/protocol/conversation/live-store.ts");
  const ssrSessionModel = await rt.server.ssrLoadModule("/src/protocol/conversation/session-model.ts");
  const rootAppMod = await rt.server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const auxMod = await rt.server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts");

  // 1) 主面板 promptOptimization 显式透传 paneKind/canTakeFocus 与 WorkspaceRootApp 登出清主草稿契约
  assert.equal(typeof auxMod.canMainPromptOptimizationTakeFocus, "function", "useWorkspaceRootAux 须导出 canMainPromptOptimizationTakeFocus");
  assert.match(auxSrc, /paneKind:\s*"main"/, "useWorkspaceRootAux 为主面板 promptOptimization 须显式透传 paneKind: 'main'");
  assert.match(
    auxSrc,
    /canTakeFocus:\s*\(\)\s*=>\s*canMainPromptOptimizationTakeFocus/,
    "useWorkspaceRootAux 为主面板 promptOptimization 须显式透传 canTakeFocus",
  );
  assert.equal(typeof rootAppMod.shouldResetMainDraftForAuthChange, "function", "WorkspaceRootApp 须导出 shouldResetMainDraftForAuthChange");
  assert.equal(rootAppMod.shouldResetMainDraftForAuthChange({ authenticated: true, authEpoch: 1 }, { authenticated: false, authEpoch: 2 }), true);
  assert.equal(rootAppMod.shouldResetMainDraftForAuthChange({ authenticated: true, authEpoch: 1 }, { authenticated: true, authEpoch: 2 }), true);
  assert.equal(rootAppMod.shouldResetMainDraftForAuthChange({ authenticated: false, authEpoch: 1 }, { authenticated: true, authEpoch: 1 }), false);
  assert.equal(rootAppMod.shouldResetMainDraftForAuthChange({ authenticated: true, authEpoch: 2 }, { authenticated: true, authEpoch: 2 }), false);
  assert.match(rootAppSrc, /shouldResetMainDraftForAuthChange/, "WorkspaceRootApp 须在 authenticated/authEpoch 变更副作用中清零主面板 draft");
  assert.match(rootAppSrc, /hasInFlightRead:\s*\(\)\s*=>\s*conversation\.hasInFlightRead\(\)/, "WorkspaceRootApp 注册主面板适配器须透传 hasInFlightRead");
  assert.match(runtimeSrc, /onClearPrivateInputs:/, "useWorkspaceRuntime 生产组装须向 authController 传入 onClearPrivateInputs");
  assert.match(runtimeSrc, /handleWorkspaceVisibilityChange\(/, "useWorkspaceRuntime 的 onVisibilityChange 须统一走 handleWorkspaceVisibilityChange");
  assert.equal(typeof runtimeMod.handleWorkspaceVisibilityChange, "function", "useWorkspaceRuntime 须导出 handleWorkspaceVisibilityChange");
  assert.equal(typeof runtimeMod.createWorkspaceClearPrivateInputsHandler, "function", "useWorkspaceRuntime 须导出 createWorkspaceClearPrivateInputsHandler");
  assert.equal(typeof convMod.abortAllConversationControllerReads, "function", "conversationController 须导出 abortAllConversationControllerReads");
  assert.equal(typeof convMod.releaseAllConversationControllerLeases, "function", "conversationController 须导出 releaseAllConversationControllerLeases");

  // 验证 canMainPromptOptimizationTakeFocus 双面板同屏保护
  const prevDoc = globalThis.document;
  const prevMain = ssrPaneRegistry.getMainConversationPane();
  const prevFocused = ssrPaneRegistry.getFocusedConversationPane();
  const bodyEl = { nodeType: 1, tagName: "BODY" };
  const docEl = { nodeType: 1, tagName: "HTML" };
  const fakeDoc = {
    hidden: false,
    body: bodyEl,
    documentElement: docEl,
    activeElement: bodyEl,
    querySelector: () => null,
  };
  globalThis.document = fakeDoc;

  const makeFocusPane = (paneId, mode, threadId) => {
    let promptRef = null;
    const root = {
      nodeType: 1,
      tagName: "SECTION",
      hidden: false,
      getAttribute: name => (name === "data-pane-id" ? paneId : name === "data-pane-kind" ? mode : null),
      contains: node => node === root || node === promptRef,
      closest: () => null,
      querySelector: () => promptRef,
    };
    const prompt = {
      nodeType: 1,
      tagName: "TEXTAREA",
      isConnected: true,
      disabled: false,
      parentElement: root,
      contains: node => node === prompt,
      closest: sel => (sel === "[hidden],[inert]" ? null : sel === "[data-pane-id]" || sel === "[data-pane-kind]" ? root : null),
      getAttribute: () => null,
    };
    promptRef = prompt;
    return {
      id: paneId,
      paneId,
      mode,
      primaryMain: mode === "main",
      threadId,
      visible: true,
      disposed: false,
      root,
      refs: { prompt },
      composer: { paneId },
    };
  };

  const PARENT_ID = "thread-lp0113-parent";
  const SIDE_ID = "thread-lp0113-side";
  const SCOPE_PC = JSON.stringify(["dev-lp0113-pc", 1700000001000]);
  const SCOPE_MOBILE = JSON.stringify(["dev-lp0113-mobile", 1700000002000]);

  const mainPaneFocus = makeFocusPane("main-pane", "main", PARENT_ID);
  const sidePaneFocus = makeFocusPane("side-pane-lp0113", "side", SIDE_ID);
  let mainPaneAbortReason = null;
  let sidePaneAbortReason = null;
  const sideVisEvents = [];
  const paneDispatchEvents = [];
  const mainAttachments = [{ id: "att-m1", name: "main-pic.png" }];
  const sideAttachments = [{ id: "att-s1", name: "side-pic.png" }];
  let mainAttachmentsClearCalls = 0;
  let sideAttachmentsClearCalls = 0;
  // 分别挂载 clearAttachments（主面板）与 attachments.clear（侧面板），同时覆盖 pane-registry.ts::clearAllPaneAttachments 两条真实分发分支
  mainPaneFocus.clearAttachments = () => {
    mainAttachmentsClearCalls += 1;
    mainAttachments.length = 0;
  };
  mainPaneFocus.abortReads = reason => {
    mainPaneAbortReason = reason;
  };
  mainPaneFocus.handleModelsUpdated = () => {
    paneDispatchEvents.push("main:models");
  };
  mainPaneFocus.handleSkillsUpdated = scope => {
    paneDispatchEvents.push(`main:skills:${scope}`);
  };
  mainPaneFocus.setWorkspaceVisible = visible => {
    paneDispatchEvents.push(`main:visible:${visible}`);
  };
  sidePaneFocus.attachments = {
    clear: () => {
      sideAttachmentsClearCalls += 1;
      sideAttachments.length = 0;
    },
  };
  sidePaneFocus.abortReads = reason => {
    sidePaneAbortReason = reason;
  };
  sidePaneFocus.handlePageVisibilityChange = visible => {
    sideVisEvents.push(visible);
  };
  sidePaneFocus.handleModelsUpdated = () => {
    paneDispatchEvents.push("side:models");
  };
  sidePaneFocus.handleSkillsUpdated = scope => {
    paneDispatchEvents.push(`side:skills:${scope}`);
  };
  sidePaneFocus.setWorkspaceVisible = visible => {
    paneDispatchEvents.push(`side:visible:${visible}`);
  };

  ssrPaneRegistry.registerMainConversationPane(mainPaneFocus);
  ssrPaneRegistry.registerConversationPane(sidePaneFocus);
  ssrPaneRegistry.clearPaneDispatchErrors();

  const liveStoreInst = createThreadLiveStore();
  const receiptStoreInst = createReceiptStore();
  const sidebarStoreInst = createSidebarStore({ localStorage: createMemoryStorage() });
  const readerStoreInst = createReaderStore();
  const streamPacerInst = createStreamPacerExternalStore();
  const prevSession = useSessionStore.getState();

  const draftMem = new Map();
  const draftBacking = {
    get: k => draftMem.get(k) ?? null,
    set: (k, v) => {
      draftMem.set(k, v);
    },
    remove: k => {
      draftMem.delete(k);
    },
  };
  const sessionStorageMem = createMemoryStorage();
  let currentScope = SCOPE_PC;
  let releaseHistoryGate = null;
  const holdHistoryGate = new Promise(resolve => {
    releaseHistoryGate = resolve;
  });
  const historyAbortSignals = [];
  const cancelOptServerCalls = [];
  let optAbortSignal = null;

  const makeHistoryTransport = () => ({
    getAuthScope: () => currentScope,
    getAuthEpoch: () => receiptStoreInst.getState().authEpoch,
    isReadOnly: () => false,
    requestJson: async (endpoint, _body, opts) => {
      if (endpoint === "/api/read/history") {
        if (opts?.signal) historyAbortSignals.push(opts.signal);
        await new Promise((resolve, reject) => {
          if (opts?.signal?.aborted) {
            reject(opts.signal.reason || new DOMException("aborted", "AbortError"));
            return;
          }
          const onAbort = () => reject(opts.signal.reason || new DOMException("aborted", "AbortError"));
          opts?.signal?.addEventListener?.("abort", onAbort, { once: true });
          void holdHistoryGate.then(() => {
            opts?.signal?.removeEventListener?.("abort", onAbort);
            resolve(undefined);
          });
        });
        return { threadId: PARENT_ID, data: [], nextCursor: null };
      }
      if (endpoint === "/api/read/thread") {
        return { thread: { id: PARENT_ID, title: "父会话", backend: "codex", status: { type: "idle" } } };
      }
      return { ok: true };
    },
  });

  const mainCtrl = convMod.createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: PARENT_ID,
    threadLiveStore: liveStoreInst,
    receiptStore: receiptStoreInst,
    sidebarStore: sidebarStoreInst,
    sessionStore: useSessionStore,
    transport: makeHistoryTransport(),
  });
  const sideCtrl = convMod.createConversationController({
    paneId: "side-pane-lp0113",
    paneKind: "side",
    initialThreadId: SIDE_ID,
    threadLiveStore: liveStoreInst,
    receiptStore: receiptStoreInst,
    sidebarStore: sidebarStoreInst,
    sessionStore: useSessionStore,
    transport: makeHistoryTransport(),
  });

  const composerCtrl = composerMod.createComposerController({
    threadLiveStore: liveStoreInst,
    receiptStore: receiptStoreInst,
    sidebarStore: sidebarStoreInst,
    sessionStore: useSessionStore,
    draftBacking,
    sessionStorage: sessionStorageMem,
    transport: {
      getAuthScope: () => currentScope,
      getAuthEpoch: () => receiptStoreInst.getState().authEpoch,
      isReadOnly: () => false,
      requestJson: async (endpoint, body, opts) => {
        if (endpoint === "/api/action/optimizePrompt") {
          optAbortSignal = opts?.signal ?? null;
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener?.("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        if (endpoint === "/api/action/cancelPromptOptimization") {
          cancelOptServerCalls.push(body);
          return { ok: true };
        }
        return { ok: true };
      },
    },
  });

  let clearPersistedRecoveryScopes = [];
  const fakeRecoveryStore = {
    clear: async scope => {
      clearPersistedRecoveryScopes.push(scope ?? null);
    },
  };
  let sidebarRetireReason = null;
  let badgePollingStarted = 0;
  let badgePollingStopped = 0;
  let badgeSynced = 0;
  let recoveryFlushed = 0;

  const authCtrl = authMod.createAuthController({
    threadLiveStore: liveStoreInst,
    receiptStore: receiptStoreInst,
    sidebarStore: sidebarStoreInst,
    sessionStore: useSessionStore,
    readerStore: readerStoreInst,
    streamPacer: streamPacerInst,
    sessionStorage: sessionStorageMem,
    clientIdStorage: createMemoryStorage(),
    transport: {
      isElvesClient: () => false,
      requestJson: async endpoint => {
        if (endpoint === "/api/session") {
          const parsed = JSON.parse(currentScope);
          return { device: { id: parsed[0], createdAtMs: parsed[1] }, readOnly: false, capabilities: {} };
        }
        if (endpoint === "/api/login-status") return { loginLocked: false };
        if (endpoint === "/api/logout") return { ok: true };
        return { ok: true };
      },
    },
    onClearPrivateInputs: runtimeMod.createWorkspaceClearPrivateInputsHandler({
      composer: composerCtrl,
      sidebar: {
        retireForegroundReads: reason => {
          sidebarRetireReason = reason;
        },
      },
      recoveryStore: fakeRecoveryStore,
      clearRecoveryScope: () => {},
    }),
  });

  try {
    // 1a) 验证主面板 canMainPromptOptimizationTakeFocus 双面板聚焦守卫
    fakeDoc.activeElement = sidePaneFocus.refs.prompt;
    ssrPaneRegistry.setFocusedConversationPane(sidePaneFocus);
    assert.equal(
      auxMod.canMainPromptOptimizationTakeFocus({ authenticated: true, promptElement: mainPaneFocus.refs.prompt }),
      false,
      "[PC][R3-BUG4] 侧边输入框聚焦时主面板 canMainPromptOptimizationTakeFocus 必须返回 false",
    );
    fakeDoc.activeElement = mainPaneFocus.refs.prompt;
    ssrPaneRegistry.setFocusedConversationPane(mainPaneFocus);
    assert.equal(
      auxMod.canMainPromptOptimizationTakeFocus({ authenticated: true, promptElement: mainPaneFocus.refs.prompt }),
      true,
      "[PC][R3-BUG4] 主面板自身聚焦时 canMainPromptOptimizationTakeFocus 必须返回 true",
    );
    assert.equal(
      auxMod.canMainPromptOptimizationTakeFocus({ authenticated: false, promptElement: mainPaneFocus.refs.prompt }),
      false,
      "未授权时主面板提示词优化禁止抢焦",
    );

    // 2) [R2-BUG05 / R1-BUG3] 登出前真实触发双面板事件分发与错误隔离，并确认双面板独立租约
    await authCtrl.connectSession();
    ssrLiveStore.clearLiveThreadStores();
    ssrLiveStore.putLiveThreadStore(SCOPE_PC, PARENT_ID, { thread: { id: PARENT_ID }, turns: new Map() });
    ssrLiveStore.putLiveThreadStore(SCOPE_PC, SIDE_ID, { thread: { id: SIDE_ID }, turns: new Map() });
    ssrPaneRegistry.notifyAllPanesModelsUpdated();
    ssrPaneRegistry.notifyAllPanesSkillsUpdated("codex");
    ssrPaneRegistry.notifyAllPanesWorkspaceVisibility(false);
    ssrPaneRegistry.notifyAllPanesWorkspaceVisibility(true);
    assert.deepEqual(
      paneDispatchEvents,
      [
        "main:models",
        "side:models",
        "main:skills:codex",
        "side:skills:codex",
        "main:visible:false",
        "side:visible:false",
        "main:visible:true",
        "side:visible:true",
      ],
      "[PC][R2-BUG05] 双面板必须真实收到 models/skills/workspaceVisibility 广播分发",
    );
    assert.equal(ssrPaneRegistry.getPaneDispatchErrors().length, 0, "[PC][R2-BUG05] 正常双面板事件分发不得产生异常");
    // 反证隔离守卫：单面板回调抛错时，必须记录到 getPaneDispatchErrors 且不阻断另一面板分发
    const origSideModelsHandler = sidePaneFocus.handleModelsUpdated;
    paneDispatchEvents.length = 0;
    sidePaneFocus.handleModelsUpdated = () => {
      throw new Error("simulated-side-dispatch-failure");
    };
    try {
      ssrPaneRegistry.notifyAllPanesModelsUpdated();
      assert.deepEqual(paneDispatchEvents, ["main:models"], "[PC][R2-BUG05] 侧面板抛错不得阻断主面板继续接收事件分发");
      const dispatchErrors = ssrPaneRegistry.getPaneDispatchErrors();
      assert.equal(dispatchErrors.length, 1, "[PC][R2-BUG05] getPaneDispatchErrors 必须真实捕获面板分发异常");
      assert.equal(dispatchErrors[0].event, "models.updated");
      assert.equal(dispatchErrors[0].paneId, "side-pane-lp0113");
    } finally {
      sidePaneFocus.handleModelsUpdated = origSideModelsHandler;
      ssrPaneRegistry.clearPaneDispatchErrors();
    }
    assert.ok(
      ssrSessionModel.getSessionLeaseCount(SCOPE_PC, PARENT_ID) >= 1 && ssrSessionModel.getSessionLeaseCount(SCOPE_PC, SIDE_ID) >= 1,
      "[PC][R1-BUG3] 登出前主/侧面板均应在 session-model 持有租约",
    );

    // 3) [R2-BUG08] visibilitychange(hidden) 中止全部主/侧面板在途历史读取并联动 abortAllPaneReads / notifySidePanesVisibilityChanged(false)
    const pendingReads = [mainCtrl.loadHistory(PARENT_ID), sideCtrl.loadHistory(SIDE_ID)];
    assert.equal(mainCtrl.hasInFlightRead(), true, "[PC][R2-BUG08] 切后台前主面板必须确有在途读取");
    assert.equal(sideCtrl.hasInFlightRead(), true, "[PC][R2-BUG08] 切后台前侧边面板必须确有在途读取");

    const makeVisibilityDeps = ({ recordRetire = false, recordStart = false } = {}) => ({
      conversation: mainCtrl,
      sidebar: {
        retireForegroundReads: reason => {
          if (recordRetire) sidebarRetireReason = reason;
        },
        startUnreadBadgePolling: () => {
          if (recordStart) badgePollingStarted += 1;
        },
        stopUnreadBadgePolling: () => {
          badgePollingStopped += 1;
        },
        syncUnreadBadge: () => {
          badgeSynced += 1;
        },
      },
      recovery: {
        flush: () => {
          recoveryFlushed += 1;
        },
      },
    });
    runtimeMod.handleWorkspaceVisibilityChange(true, makeVisibilityDeps({ recordRetire: true, recordStart: true }));

    assert.equal(mainCtrl.hasInFlightRead(), false, "[PC][R2-BUG08] 页面进入后台时必须中止主面板全部在途读取");
    assert.equal(sideCtrl.hasInFlightRead(), false, "[PC][R2-BUG08] 页面进入后台时必须中止侧边面板全部在途读取");
    assert.equal(
      historyAbortSignals.length >= 2 && historyAbortSignals.every(sig => sig.aborted === true),
      true,
      "[PC][R2-BUG08] 主/侧在途历史请求 AbortSignal 必须全部处于 aborted 状态",
    );
    assert.equal(mainPaneAbortReason, "页面已进入后台", "[PC][R2-BUG08] 必须联动 abortAllPaneReads 通知主面板");
    assert.equal(sidePaneAbortReason, "页面已进入后台", "[PC][R2-BUG08] 必须联动 abortAllPaneReads 通知侧边面板");
    assert.deepEqual(sideVisEvents, [false], "[PC][R2-BUG08] 切后台必须联动 notifySidePanesVisibilityChanged(false)");
    assert.equal(sidebarRetireReason, "页面已进入后台");
    assert.equal(badgePollingStarted, 1);

    // 回前台联动恢复
    runtimeMod.handleWorkspaceVisibilityChange(false, makeVisibilityDeps());
    assert.deepEqual(sideVisEvents, [false, true], "回前台必须联动 notifySidePanesVisibilityChanged(true)");
    assert.equal(badgePollingStopped, 1);
    assert.equal(badgeSynced, 1);
    assert.equal(recoveryFlushed, 1);
    releaseHistoryGate?.();
    await Promise.allSettled(pendingReads);

    // 4A) [R1-BUG3 / R3-BUG3 / M2] PC 双面板各自带附件 + 持久化草稿 + 提示词优化 → 收到 remote/unauthorized 经 clearAllPaneAttachments 彻底清空
    const makeDraftWithAtt = (text, name) => ({
      text,
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [{ id: `att-${name}`, name, mime: "image/png", size: 64 }],
      goalMode: false,
      scheduledAtMs: null,
    });
    await composerCtrl.saveDraft(PARENT_ID, makeDraftWithAtt("主草稿", "main-pic.png"));
    await composerCtrl.saveDraft(SIDE_ID, makeDraftWithAtt("侧草稿", "side-pic.png"));
    await composerCtrl.saveDraft(null, makeDraftWithAtt("新建草稿", "new-pic.png"));
    const pendingOpt = composerCtrl.optimizePrompt({ input: "待优化内容", threadId: PARENT_ID, requestId: "req-opt-lp0113" }).catch(() => null);
    optState.promptOptimizations.set("scope-stale", {
      scopeKey: "scope-stale",
      ownerScope: SCOPE_PC,
      draftKey: PARENT_ID,
      queuedEditId: null,
      state: "optimized",
      originalText: "a",
      optimizedText: "b",
    });
    readerStoreInst.getState().setActiveSessionScope(`thread:${PARENT_ID}`);
    readerStoreInst.getState().openTab({ kind: "side", threadId: SIDE_ID, title: "对等侧边" });
    assert.ok(Object.keys(readerStoreInst.getState().sessions).length >= 1, "登出前侧边标签面板应处于打开状态");

    mainAttachmentsClearCalls = 0;
    sideAttachmentsClearCalls = 0;
    await authCtrl.handleUnauthorized(Object.assign(new Error("Unauthorized"), { code: 401 }));
    await pendingOpt;

    assert.equal(ssrSessionModel.getSessionLeaseCount(SCOPE_PC, PARENT_ID), 0, "[PC][R1-BUG3] 未授权后主面板租约必须清零");
    assert.equal(ssrSessionModel.getSessionLeaseCount(SCOPE_PC, SIDE_ID), 0, "[PC][R1-BUG3] 未授权后侧边面板租约必须清零");
    // 精确计数 2 次：分别源于 authController.ts:598（resetSession 内直接清理）与 useWorkspaceRuntime.ts:344（onClearPrivateInputs 回调），防止后续退化为 3 次重复调用
    assert.equal(mainAttachmentsClearCalls, 2, "[PC][M2][R3-BUG3] 未授权必须经 clearAllPaneAttachments 精确触发 2 次主面板 clearAttachments");
    assert.equal(sideAttachmentsClearCalls, 2, "[PC][M2][R3-BUG3] 未授权必须经 clearAllPaneAttachments 精确触发 2 次侧边面板 attachments.clear");
    assert.equal(mainAttachments.length, 0, "[PC][M2][R3-BUG3] 未授权后主面板附件清单必须清零");
    assert.equal(sideAttachments.length, 0, "[PC][M2][R3-BUG3] 未授权后侧边面板附件清单必须清零");
    assert.equal(Object.keys(readerStoreInst.getState().sessions).length, 0, "[PC][R2-BUG08] 未授权后必须释放侧边标签面板");
    assert.equal(ssrLiveStore.liveThreadStoreCount(SCOPE_PC), 0, "[PC][4A-P1-4] 未授权后 liveStore 必须清零且绝不复活");
    assert.equal(await composerCtrl.loadDraft(PARENT_ID), null, "[PC][R3-BUG3] 未授权后主面板持久化草稿必须清空");
    assert.equal(await composerCtrl.loadDraft(SIDE_ID), null, "[PC][R3-BUG3] 未授权后侧边面板持久化草稿必须清空");
    assert.equal(await composerCtrl.loadDraft(null), null, "[PC][R3-BUG3] 未授权后新建会话持久化草稿必须清空");
    assert.equal(optAbortSignal?.aborted, true, "[PC] 未授权后在途提示词优化任务必须本地中止");
    assert.equal(optState.promptOptimizations.size, 0, "[PC] 未授权后提示词优化注册表必须清空");
    assert.equal(cancelOptServerCalls.length, 0, "[PC] 授权失效清理优化任务不得携失效凭据发服务端取消请求");
    assert.ok(clearPersistedRecoveryScopes.includes(SCOPE_PC), "[PC] 未授权后须清理 recoveryStore 持久化数据");

    // 4B) [Mobile][R3-BUG3] 手机单面板主动登出：清空租约、单面板附件、live-store 与持久化草稿
    currentScope = SCOPE_MOBILE;
    ssrPaneRegistry.unregisterConversationPane(sidePaneFocus);
    await authCtrl.connectSession();
    const mobileCtrl = convMod.createConversationController({
      paneId: "mobile-main-pane",
      paneKind: "main",
      initialThreadId: PARENT_ID,
      threadLiveStore: liveStoreInst,
      receiptStore: receiptStoreInst,
      sidebarStore: sidebarStoreInst,
      sessionStore: useSessionStore,
      transport: makeHistoryTransport(),
    });
    try {
      ssrLiveStore.putLiveThreadStore(SCOPE_MOBILE, PARENT_ID, { thread: { id: PARENT_ID }, turns: new Map() });
      mainAttachments.push({ id: "att-mob-1", name: "mobile-pic.png" });
      await composerCtrl.saveDraft(PARENT_ID, makeDraftWithAtt("手机草稿", "mobile-pic.png"));
      assert.ok(ssrSessionModel.getSessionLeaseCount(SCOPE_MOBILE, PARENT_ID) >= 1, "[Mobile] 登出前应持有主会话租约");

      mainAttachmentsClearCalls = 0;
      await authCtrl.logout();

      assert.equal(ssrSessionModel.getSessionLeaseCount(SCOPE_MOBILE, PARENT_ID), 0, "[Mobile][R1-BUG3] 手机端主动登出后主会话租约必须清零");
      // 精确计数 2 次：源于 authController.ts:598 + useWorkspaceRuntime.ts:344 两处受控清理，防止后续退化为 3 次重复调用
      assert.equal(mainAttachmentsClearCalls, 2, "[Mobile][R3-BUG3] 手机端主动登出后必须经 clearAllPaneAttachments 精确触发 2 次清空主面板附件");
      assert.equal(mainAttachments.length, 0, "[Mobile][R3-BUG3] 手机端主动登出后主面板附件必须清零");
      assert.equal(ssrLiveStore.liveThreadStoreCount(SCOPE_MOBILE), 0, "[Mobile][4A-P1-4] 手机端主动登出后 liveStore 必须清零");
      assert.equal(await composerCtrl.loadDraft(PARENT_ID), null, "[Mobile][R3-BUG3] 手机端主动登出后持久化草稿必须清空");
    } finally {
      mobileCtrl.dispose();
    }
  } finally {
    releaseHistoryGate?.();
    mainCtrl.dispose();
    sideCtrl.dispose();
    composerCtrl.dispose();
    authCtrl.dispose();
    ssrLiveStore.clearLiveThreadStores();
    optState.clearPromptOptimizations({ notifyServer: false });
    ssrPaneRegistry.clearPaneDispatchErrors();
    ssrPaneRegistry.unregisterConversationPane(sidePaneFocus);
    ssrPaneRegistry.unregisterMainConversationPane(mainPaneFocus);
    if (prevMain) ssrPaneRegistry.registerMainConversationPane(prevMain);
    ssrPaneRegistry.setFocusedConversationPane(prevFocused);
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: prevSession.selectedThreadId,
      deviceId: prevSession.deviceId,
      readOnly: prevSession.readOnly,
      sidebar: prevSession.sidebar,
    });
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

/* ==================== 15. LPK-p0-consistent-tests-02：LP-0163 / LP-0164 ==================== */

test("LP-0163：子智能体卡片 Space/Enter 键盘触发打开、防误触与手机窄屏进入/返回/再进入回归（搬自 conversation-pane-parity-subagents.test.mjs:217-360）", async () => {
  const rt = await loadWorkspaceSsrRuntime();
  const [avatarMod, readerStoreMod, readerCtrlMod, mobileOverlayMod, paneMod] = await Promise.all([
    rt.server.ssrLoadModule("/src/workspace/conversation/SubagentAvatarIcon.tsx"),
    rt.server.ssrLoadModule("/src/workspace/reader/readerStore.ts"),
    rt.server.ssrLoadModule("/src/workspace/runtime/readerController.ts"),
    rt.server.ssrLoadModule("/src/workspace/reader/MobileReaderOverlay.tsx"),
    rt.server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx"),
  ]);
  const { SubagentCard } = rt.itemViewsMod;
  const { resolveSubagentCardState } = rt.rowMod;
  const { SUBAGENT_VARIANT_COLORS, hashSubagentVariant } = avatarMod;
  const { createReaderStore } = readerStoreMod;
  const { openDesktopSubagentTab } = readerCtrlMod;
  const { MobileReaderOverlay } = mobileOverlayMod;
  const { ConversationPane } = paneMod;

  const AGY_PARENT_ID = "antigravity-64e5eafd-8976-43c6-99b8-a91a9642b832";
  const AGY_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__17146761-fde2-453f-8ad3-88890abe718d";
  const AGY_ACTIVE_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__33333333-4444-5555-6666-777777777777";
  const AGY_GRANDCHILD_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__22222222-3333-4444-5555-666666666666";
  const SCOPE_PARENT = `thread:${AGY_PARENT_ID}`;
  const SCOPE_OTHER = "thread:codex-other-thread";

  // 1) 20 套独立彩色几何图形与稳定 FNV-1a 哈希
  assert.equal(SUBAGENT_VARIANT_COLORS.length, 20, "子智能体卡片必须保留 20 套彩色图形调色板");
  const seenVariants = new Set(Array.from({ length: 80 }, (_, i) => hashSubagentVariant(`AGY-agent-${i}`)));
  assert.ok(seenVariants.size >= 16 && [...seenVariants].every(v => v >= 0 && v < 20));

  // 2) PC 宽屏主会话：原生 button 承载 Space / Enter / 鼠标点击，打开并复用只读右侧标签，主会话不切换
  const pcStore = createReaderStore({ storage: null });
  pcStore.getState().setActiveSessionScope(SCOPE_PARENT);
  let mainThreadId = AGY_PARENT_ID;
  const openedDesktopIds = [];
  const handleDesktopOpen = targetId => {
    const ok = openDesktopSubagentTab({
      store: pcStore,
      scopeKey: SCOPE_PARENT,
      parentThreadId: mainThreadId,
      item: {
        id: targetId,
        name: targetId === AGY_ACTIVE_SUBAGENT_ID ? "AGY 实时巡检子智能体" : "AGY 排查子智能体",
        status: targetId === AGY_ACTIVE_SUBAGENT_ID ? "active" : "completed",
      },
      isMobileLayout: false,
      isAndroidContainer: false,
    });
    if (ok) openedDesktopIds.push(targetId);
  };

  const mainAgyPane = coreModel.createConversationPaneIdentity({
    paneId: "main-agy-lp0163",
    paneKind: "main",
    threadId: AGY_PARENT_ID,
    backend: "antigravity",
  });
  const sideAgyPane = coreModel.createConversationPaneIdentity({
    paneId: "side-agy-lp0163",
    paneKind: "side",
    threadId: "codex-side-lp0163",
    backend: "codex",
  });
  const subPaneIdentity = coreModel.createConversationPaneIdentity({
    paneId: "sub-agy-lp0163",
    paneKind: "subagent",
    threadId: AGY_SUBAGENT_ID,
    backend: "antigravity",
  });

  const activeInfo = { subagentId: AGY_ACTIVE_SUBAGENT_ID, name: "AGY 实时巡检子智能体", status: "active", running: true };
  const completedInfo = { subagentId: AGY_SUBAGENT_ID, name: "AGY 排查子智能体", status: "completed", running: false };
  const activeState = resolveSubagentCardState({
    subagent: activeInfo,
    pane: mainAgyPane,
    threadCapabilities: { subagents: true },
  });
  const activeEl = SubagentCard({ subagent: activeState.subagent, canOpenInSidePanel: activeState.canOpenInSidePanel, onOpenSubagent: handleDesktopOpen });
  assert.equal(activeEl.type, "button", "主会话子智能体卡片必须渲染为原生 button 以天然响应 Space/Enter/鼠标点击");
  assert.equal(activeEl.props.type, "button");
  assert.equal(activeEl.props.disabled, false);
  assert.equal(activeEl.props["data-running"], "true");
  assert.match(activeEl.props["aria-label"], /查看会话/);
  assert.match(activeEl.props.className, /cursor-pointer/);

  // 模拟键盘 Space 激活活跃子智能体卡片
  activeEl.props.onClick({ key: " ", type: "click" });
  assert.equal(mainThreadId, AGY_PARENT_ID, "打开右侧子智能体标签不得切换主会话");
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].open, true);
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.length, 1);
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs[0].kind, "subagent");
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs[0].threadId, AGY_ACTIVE_SUBAGENT_ID);

  // 模拟鼠标点击已完成子智能体卡片打开第二个标签
  const completedState = resolveSubagentCardState({
    subagent: completedInfo,
    pane: mainAgyPane,
    threadCapabilities: { subagents: true },
  });
  const completedEl = SubagentCard({
    subagent: completedState.subagent,
    canOpenInSidePanel: completedState.canOpenInSidePanel,
    onOpenSubagent: handleDesktopOpen,
  });
  assert.equal(completedEl.props["data-running"], "false");
  assert.match(completedEl.props["aria-label"], /查看会话/);
  completedEl.props.onClick({ type: "click" });
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.length, 2);
  const secondTabId = pcStore.getState().sessions[SCOPE_PARENT].activeTabId;
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.find(t => t.id === secondTabId)?.threadId, AGY_SUBAGENT_ID);

  // 模拟键盘 Enter 再次激活同一已完成卡片 -> 复用既有标签不新增第三标签
  completedEl.props.onClick({ key: "Enter", type: "click" });
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.length, 2, "Enter 再次激活同一子智能体必须复用既有右侧标签");
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].activeTabId, secondTabId);

  // 只读子智能体面板形态：保留 .conversation-pane-meta 且无输入表单
  const subPaneHtml = rt.renderToStaticMarkup(
    rt.React.createElement(ConversationPane, {
      pane: subPaneIdentity,
      items: [{ id: "m-sub-1", turnId: "t-sub-1", role: "assistant", text: "AGY 子智能体真实排查正文" }],
      subagentMeta: { name: "AGY 排查子智能体", status: "completed" },
    }),
  );
  assert.match(subPaneHtml, /conversation-pane-meta/, "只读子智能体标签页必须保留元信息条");
  assert.doesNotMatch(subPaneHtml, /<form\b/, "只读子智能体标签页不得渲染输入表单");

  // 3) 防误触与防嵌套（自套/非法 ID、serviceSubagents 关闭、侧边与子智能体面板禁嵌套且不误置灰）
  assert.equal(
    openDesktopSubagentTab({
      store: pcStore,
      scopeKey: SCOPE_PARENT,
      parentThreadId: AGY_PARENT_ID,
      item: { id: AGY_PARENT_ID, name: "自套目标" },
      isMobileLayout: false,
    }),
    false,
    "禁止将当前主会话自身作为子智能体标签打开",
  );
  assert.equal(
    openDesktopSubagentTab({
      store: pcStore,
      scopeKey: SCOPE_PARENT,
      parentThreadId: AGY_PARENT_ID,
      item: { id: "../bad/id", name: "非法目标" },
      isMobileLayout: false,
    }),
    false,
    "非法 threadId 不得打开子智能体标签",
  );

  let blockedOpens = 0;
  const disabledMainState = resolveSubagentCardState({
    subagent: completedInfo,
    pane: mainAgyPane,
    threadCapabilities: { subagents: false },
  });
  const disabledMainEl = SubagentCard({
    subagent: disabledMainState.subagent,
    canOpenInSidePanel: disabledMainState.canOpenInSidePanel,
    onOpenSubagent: () => {
      blockedOpens += 1;
    },
  });
  assert.equal(disabledMainEl.props.disabled, true);
  assert.equal(disabledMainEl.props["aria-disabled"], "true");
  assert.match(disabledMainEl.props.className, /subagent-item-disabled/);
  disabledMainEl.props.onClick({ type: "click" });
  assert.equal(blockedOpens, 0, "禁用态子智能体卡片点击不得触发打开回调");

  for (const nestedPane of [subPaneIdentity, sideAgyPane]) {
    const nestedState = resolveSubagentCardState({
      subagent: { subagentId: AGY_GRANDCHILD_ID, name: "孙级嵌套子智能体", status: "completed", running: false, disabled: true },
      pane: nestedPane,
      threadCapabilities: { subagents: false },
    });
    assert.equal(nestedState.canOpenInSidePanel, false, `${nestedPane.paneKind} 面板内子智能体卡片必须禁止嵌套打开`);
    assert.equal(Boolean(nestedState.subagent.disabled), false, `${nestedPane.paneKind} 面板内子智能体卡片不得因非主面板误置灰`);
    const nestedEl = SubagentCard({
      subagent: nestedState.subagent,
      canOpenInSidePanel: nestedState.canOpenInSidePanel,
      onOpenSubagent: () => {
        blockedOpens += 1;
      },
    });
    assert.equal(nestedEl.props.disabled, true);
    assert.equal(nestedEl.props["aria-disabled"], undefined, "防嵌套卡片不设 aria-disabled 误置灰");
    assert.doesNotMatch(nestedEl.props.className, /subagent-item-disabled/);
    assert.doesNotMatch(nestedEl.props["aria-label"], /查看会话/);
    nestedEl.props.onClick({ type: "click" });
  }
  assert.equal(blockedOpens, 0, "侧边与子智能体面板内嵌套卡片点击均不得触发打开");
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.length, 2);

  // 切到其他主会话再切回 AGY 主会话，既有标签保活且恢复卡片无误置灰残留
  pcStore.getState().setActiveSessionScope(SCOPE_OTHER);
  pcStore.getState().setActiveSessionScope(SCOPE_PARENT);
  assert.equal(pcStore.getState().sessions[SCOPE_PARENT].tabs.length, 2, "切回 AGY 主会话后同文档只读子智能体标签必须保活");
  const restoredNested = resolveSubagentCardState({
    subagent: { subagentId: AGY_GRANDCHILD_ID, name: "孙级嵌套子智能体", status: "completed" },
    pane: subPaneIdentity,
    threadCapabilities: { subagents: true },
  });
  assert.equal(Boolean(restoredNested.subagent.disabled), false);

  // 4) 手机 / Android 窄屏：进入只读子智能体整页 -> 内部卡片防嵌套 -> 点击返回回主会话 -> 二次点击再进入
  assert.equal(
    openDesktopSubagentTab({
      store: pcStore,
      scopeKey: SCOPE_PARENT,
      parentThreadId: AGY_PARENT_ID,
      item: { id: AGY_SUBAGENT_ID, name: "AGY 排查子智能体" },
      isMobileLayout: true,
    }),
    false,
    "手机窄屏不走桌面右侧标签分支",
  );
  const mobileStore = createReaderStore({ storage: null });
  mobileStore.getState().setActiveSessionScope(SCOPE_PARENT);
  const openMobileSubagent = targetId => {
    const st = mobileStore.getState();
    const opened = st.openTab(
      {
        kind: "subagent",
        threadId: targetId,
        title: "AGY 排查子智能体",
        subagentData: { threadId: targetId, name: "AGY 排查子智能体", status: "completed" },
      },
      SCOPE_PARENT,
    );
    if (opened) st.setPanelOpen(true, SCOPE_PARENT);
  };

  // 首次点击主会话卡片进入手机只读子智能体整页
  const mobileMainCard = SubagentCard({
    subagent: completedState.subagent,
    canOpenInSidePanel: true,
    onOpenSubagent: openMobileSubagent,
  });
  mobileMainCard.props.onClick({ type: "click" });
  const mobileSessionFirst = mobileStore.getState().sessions[SCOPE_PARENT];
  assert.equal(mobileSessionFirst.open, true, "手机窄屏首次点击必须打开整页子智能体视图");
  assert.equal(mobileSessionFirst.tabs.length, 1);
  assert.equal(mobileSessionFirst.tabs[0].threadId, AGY_SUBAGENT_ID);
  const mobileOverlayHtml = rt.renderToStaticMarkup(
    rt.React.createElement(MobileReaderOverlay, {
      open: mobileSessionFirst.open,
      activeTab: mobileSessionFirst.tabs[0],
      projectTitle: "AGY 主会话",
      onBack: () => mobileStore.getState().setPanelOpen(false, SCOPE_PARENT),
      renderSubagentPane: () =>
        rt.React.createElement(ConversationPane, {
          pane: subPaneIdentity,
          items: [{ id: "m-sub-mob", turnId: "t-sub-1", role: "assistant", text: "AGY 子智能体真实排查正文" }],
          subagentMeta: { name: "AGY 排查子智能体", status: "completed" },
        }),
    }),
  );
  assert.match(mobileOverlayHtml, /AGY 排查子智能体/);
  assert.match(mobileOverlayHtml, /AGY 子智能体真实排查正文/);
  assert.match(mobileOverlayHtml, /返回/);
  assert.doesNotMatch(mobileOverlayHtml, /<form\b/, "手机只读子智能体整页不得渲染输入区");

  // 点击返回回到主会话
  mobileStore.getState().setPanelOpen(false, SCOPE_PARENT);
  assert.equal(mobileStore.getState().sessions[SCOPE_PARENT].open, false, "手机端点击返回后必须关闭子智能体整页回到主会话");

  // 返回主会话后再次点击卡片 -> 二次整页进入并复用原标签
  mobileMainCard.props.onClick({ type: "click" });
  const mobileSessionSecond = mobileStore.getState().sessions[SCOPE_PARENT];
  assert.equal(mobileSessionSecond.open, true, "手机端返回主会话后二次点击必须能再次进入子智能体整页");
  assert.equal(mobileSessionSecond.tabs.length, 1, "二次进入同一子智能体必须复用标签不重复叠加");
  assert.equal(mobileSessionSecond.tabs[0].threadId, AGY_SUBAGENT_ID);
});

test("LP-0164：isPersistentSideThread 完整分支判定、多面板独立 ID 无冲突与只读子代理面板钩子（搬自 conversation-pane.test.mjs:496-610）", async () => {
  const [composerRules, rt] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts"),
    loadWorkspaceSsrRuntime(),
  ]);
  const [promptComposerMod, paneMod] = await Promise.all([
    rt.server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx"),
    rt.server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx"),
  ]);
  const { isPersistentSideThread, supportsSessionGoalComposer } = composerRules;
  const { PromptComposer } = promptComposerMod;
  const { ConversationPane } = paneMod;

  // 1) isPersistentSideThread 完整分支判定（旧用例 conversation-pane.test.mjs:557-560）
  assert.equal(typeof isPersistentSideThread, "function");
  assert.equal(isPersistentSideThread({ id: "t-p", side: { persistent: true }, ephemeral: false }), true);
  assert.equal(isPersistentSideThread({ id: "t-p-min", ephemeral: false }), true);
  assert.equal(isPersistentSideThread({ id: "t-e", ephemeral: true }), false);
  assert.equal(isPersistentSideThread({ id: "t-undef" }), false);
  assert.equal(isPersistentSideThread({ id: "t-null", ephemeral: null }), false);
  assert.equal(isPersistentSideThread({ id: "t-str", ephemeral: "false" }), false, "仅严格布尔 ephemeral === false 才判为持久侧边");
  assert.equal(isPersistentSideThread(null), false);
  assert.equal(isPersistentSideThread(undefined), false);

  // 联动 supportsSessionGoalComposer：临时侧边禁用目标模式，持久侧边需能力显式开启
  assert.equal(supportsSessionGoalComposer(null, { creating: true }), true);
  assert.equal(supportsSessionGoalComposer(null, { creating: false, fixedThread: false }), true);
  assert.equal(supportsSessionGoalComposer(null, { creating: false, fixedThread: true }), false);
  assert.equal(supportsSessionGoalComposer({ id: "t-p", ephemeral: false, capabilities: { goalComposer: true } }, { fixedThread: true }), true);
  assert.equal(supportsSessionGoalComposer({ id: "t-p", ephemeral: false, capabilities: { goalComposer: false } }, { fixedThread: true }), false);
  assert.equal(supportsSessionGoalComposer({ id: "t-e", ephemeral: true, capabilities: { goalComposer: true } }, { fixedThread: true }), false);
  assert.equal(supportsSessionGoalComposer({ id: "t-main" }, { fixedThread: false }), true);

  // 2) 多面板同屏渲染零全局语义 #id 冲突（旧用例 conversation-pane.test.mjs:510-556）
  const forbiddenGlobalSemanticIds = [
    "prompt",
    "composer",
    "model-button",
    "model-settings",
    "skill-menu",
    "send",
    "session-metrics",
    "context-info",
    "approval-area",
    "queued-area",
    "scheduled-area",
    "goal-area",
    "pending-area",
  ];
  const extractHtmlIds = html => [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  const makeComposerProps = (paneId, paneKind) => {
    const identity = coreModel.createConversationPaneIdentity({
      paneId,
      paneKind,
      threadId: `thread-${paneId}`,
      backend: "codex",
    });
    return {
      backend: "codex",
      capabilities: identity.capabilities,
      text: "",
      onTextChange: () => {},
      onSubmit: () => {},
      placeholder: `输入-${paneId}`,
      models: [{ id: "gpt-5", label: "GPT-5" }],
      selectedModel: "gpt-5",
      onSelectModel: () => {},
    };
  };
  // 在同一 React 树内同时挂载主面板与双侧边面板，验证整棵多面板 DOM 树零全局语义 ID 且零重复 ID 冲突
  const multiPaneHtml = rt.renderToStaticMarkup(
    rt.React.createElement(
      "div",
      null,
      rt.React.createElement("section", { "data-test-pane": "main" }, rt.React.createElement(PromptComposer, makeComposerProps("main-dom-1", "main"))),
      rt.React.createElement("section", { "data-test-pane": "side-1" }, rt.React.createElement(PromptComposer, makeComposerProps("side-dom-1", "side"))),
      rt.React.createElement("section", { "data-test-pane": "side-2" }, rt.React.createElement(PromptComposer, makeComposerProps("side-dom-2", "side"))),
    ),
  );
  const allIds = extractHtmlIds(multiPaneHtml);
  for (const forbiddenId of forbiddenGlobalSemanticIds) {
    assert.equal(allIds.includes(forbiddenId), false, `多面板 PromptComposer 不得分配全局语义 #${forbiddenId}`);
  }
  const uniqueIds = new Set(allIds);
  assert.equal(uniqueIds.size, allIds.length, `主面板与多侧边面板同屏渲染时所有 DOM id 必须全局唯一无冲突（共 ${allIds.length} 个）`);

  // 3) 只读子代理面板能力契约、36px 元信息条与 pane-registry 广播钩子（旧用例 conversation-pane.test.mjs:562-605）
  const subIdentity = coreModel.createConversationPaneIdentity({
    paneId: "sub-lp0164",
    paneKind: "subagent",
    threadId: "t-sub-invariant",
    backend: "codex",
  });
  assert.equal(subIdentity.threadId, "t-sub-invariant");
  assert.equal(subIdentity.capabilities.readOnly, true);
  assert.equal(subIdentity.capabilities.canSend, false);
  assert.equal(subIdentity.capabilities.canApprove, false);
  assert.equal(subIdentity.capabilities.canEditMessages, false);
  assert.equal(subIdentity.capabilities.canSwitchPermissionMode, false);
  assert.equal(subIdentity.capabilities.canUseGoalAndSchedule, false);

  const subHtml = rt.renderToStaticMarkup(
    rt.React.createElement(ConversationPane, {
      pane: subIdentity,
      items: [],
      subagentMeta: { name: "子代理只读测试", status: "completed" },
    }),
  );
  assert.match(subHtml, /conversation-pane-meta/, "只读子代理面板必须保留 36px 单行元信息条");
  assert.doesNotMatch(subHtml, /<form\b/, "只读子代理面板不得渲染输入表单");

  const hookCalls = [];
  const requiredRegistryHooks = [
    "closeMenus",
    "refitMenus",
    "handleMarkdownRefresh",
    "handleModelsUpdated",
    "handleSkillsUpdated",
    "handleReceiptChanged",
    "handleApprovalChanged",
    "handleCompactionChanged",
    "handleLayoutChanged",
    "syncPresence",
    "handleConnectionChange",
    "handlePageVisibilityChange",
  ];
  const subRegistryPane = { id: "sub-registry-lp0164", paneKind: "subagent", threadId: "t-sub-invariant", isVisible: () => true };
  for (const hook of requiredRegistryHooks) {
    subRegistryPane[hook] = () => hookCalls.push(hook);
  }
  paneRegistry.registerConversationPane(subRegistryPane);
  try {
    paneRegistry.closeAllPaneMenus();
    paneRegistry.refitAllPaneMenus();
    paneRegistry.notifySidePanesMarkdownRefresh();
    paneRegistry.notifyAllPanesModelsUpdated();
    paneRegistry.notifyAllPanesSkillsUpdated("thread:t-sub-invariant");
    paneRegistry.notifySidePanesReceiptChanged("t-sub-invariant");
    paneRegistry.notifySidePanesApprovalChanged("t-sub-invariant");
    paneRegistry.notifySidePanesCompactionChanged("t-sub-invariant");
    paneRegistry.notifySidePanesThemeOrLayoutChanged();
    paneRegistry.syncAllSidePanePresences(false);
    paneRegistry.notifySidePanesConnectionChanged(true);
    paneRegistry.notifySidePanesVisibilityChanged(true);
    for (const hook of requiredRegistryHooks) {
      assert.ok(hookCalls.includes(hook), `pane-registry 广播必须触达已注册子代理面板的 ${hook}()`);
    }
  } finally {
    paneRegistry.unregisterConversationPane(subRegistryPane);
  }
});

test("[LP-0170] 手机整页查看侧边会话时主面板透传 sessionPermissionsSupported 须排除 isViewingSideThread", () => {
  const rootAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const dockAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"));
  const isNotViewingSide = expr => {
    const cur = unwrapTsExpr(expr);
    return (
      cur?.type === "LogicalExpression" &&
      cur.operator === "&&" &&
      cur.right?.type === "UnaryExpression" &&
      cur.right.operator === "!" &&
      getMemberPath(cur.right.argument) === "isViewingSideThread"
    );
  };
  const findProp = (ast, name) => findAstNodes(ast.program, n => n.type === "Property" && !n.computed && n.key?.name === name);

  assert.equal(
    findProp(rootAst, "sessionPermissionsSupported").some(p => isNotViewingSide(p.value)),
    true,
    "LP-0170：手机端整页侧边会话必须对主面板隐藏权限触发器",
  );
  assert.equal(
    findProp(rootAst, "canSwitchPermissionMode").some(p => isNotViewingSide(p.value)),
    true,
    "LP-0170：手机端整页侧边会话能力投影必须同步关闭 canSwitchPermissionMode",
  );
  assert.equal(
    findProp(rootAst, "hideQuotaSummary").some(p => getMemberPath(p.value) === "isViewingSideThread"),
    true,
    "手机端整页查看侧边会话时必须向主面板停靠区透传 hideQuotaSummary: isViewingSideThread",
  );
  assert.equal(
    findProp(rootAst, "onQuotaRefresh").some(p => {
      const cond = unwrapTsExpr(p.value);
      return cond?.type === "ConditionalExpression" && getMemberPath(cond.test) === "isViewingSideThread" && getMemberPath(cond.consequent) === "undefined";
    }),
    true,
    "手机端整页查看侧边会话时必须屏蔽主面板 onQuotaRefresh，返回主会话自动恢复",
  );
  const quotaSummaryProp = findProp(dockAst, "quotaSummary").find(p => unwrapTsExpr(p.value)?.type === "ConditionalExpression");
  assert.ok(quotaSummaryProp, "ConversationDockStage 必须按 mainAux 与 hideQuotaSummary 条件透传 quotaSummary");
  const qsCond = unwrapTsExpr(quotaSummaryProp.value);
  const qsInner = unwrapTsExpr(qsCond.consequent);
  assert.equal(qsInner?.type, "ConditionalExpression");
  assert.ok(
    getMemberPath(qsInner.test)?.endsWith(".hideQuotaSummary") && qsInner.consequent?.type === "Literal" && qsInner.consequent.value === null,
    "手机端整页查看侧边会话时主面板停靠区必须屏蔽 quotaSummary，返回主会话自动恢复",
  );
});

test("[LP-0639] composerCatalogController 加载 Claude Skills 同步写入 protocolSkillCatalogs 并驱动用户气泡解析 /cl-only 且不串味 Codex", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const skillCatalogMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/skill-catalog.ts");
  const projMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const cat = createComposerCatalogController({
    threadLiveStore: createThreadLiveStore(),
    transport: {
      getScope: () => "scope-639",
      getAuthEpoch: () => 1,
      randomId: () => "r-639",
      requestJson: async () => ({
        ok: true,
        backend: "claude",
        instanceId: "claude:wsl-elves-us",
        data: [{ name: "cl-only", command: "cl-only", displayName: "cl-only", backend: "claude", path: "claude-skill:cl-only" }],
      }),
    },
  });
  await cat.loadSkills({ backend: "claude", instanceId: "claude:wsl-elves-us", threadId: "claude-t-639", cwd: "E:\\code\\junes\\test" });
  const resolved = projMod.resolveUserMessageSkillOptions({ role: "user", text: "执行 /cl-only 不要串味 /codex-global" }, "claude-t-639", {
    backend: "claude",
    instanceId: "claude:wsl-elves-us",
    thread: { id: "claude-t-639", backend: "claude", instanceId: "claude:wsl-elves-us", cwd: "E:\\code\\junes\\test" },
  });
  assert.equal(
    resolved.slashSkills?.some(s => s.command === "cl-only"),
    true,
    "LP-0639：Claude 用户消息必须解析出 /cl-only 行内 Skill",
  );
  assert.equal(
    resolved.slashSkills?.some(s => s.command === "codex-global"),
    false,
    "LP-0639：不得串味 Codex 全局 Skill",
  );
  assert.ok(skillCatalogMod.skillCatalogs.size > 0);
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(
    paneSrc,
    /catalogRevision:\s*skillCatalogRev/,
    "LP-0639：ConversationPane 须将 skillCatalogRev 显式传入 resolveUserMessageSkillOptions 防止 React Compiler 裁剪依赖",
  );
  cat.dispose();
});

test("已读对齐基线 6072e9be6 回归：主会话 turn/completed 透传 force、缺失 firstUnread 不误标未读、抑制期补登延迟补拉、在途新轮次防误清与 reloadThread 非贴底拦截", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createStreamPacerExternalStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const listStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");

  // 1) 源码契约：useWorkspaceRuntime 在 turn/completed 贴底触发主会话自动已读时与侧边面板一致透传 force: true，
  //    避免被 eventsBridge 刚写入的 hasUnreadTurn: false 短路吞掉。
  const runtimeSrc = readSource(RUNTIME_DIR, "useWorkspaceRuntime.ts");
  assert.match(
    runtimeSrc,
    /if \(getSession\(\)\.selectedThreadId === threadId\) \{\s*\/\/[^\n]*\s*swallow\(bundle\.conversation\.reportThreadRead\(threadId,\s*\{\s*force:\s*true\s*\}\)\);/,
    "turn/completed 主会话贴底自动已读必须传 force: true",
  );

  // 2) eventsBridge：readState 缺少 firstUnread 属性时不误标未读；抑制期内收到远端已读事件立即补登 deferredReadRefreshIds
  const threadId = "t-read-parity";
  const sessionStore = createTestSessionStore({
    selectedThreadId: threadId,
    readOnly: false,
    deviceId: "dev-read-parity",
    sidebar: {
      threads: [{ id: threadId, title: "已读基线核对", hasUnreadTurn: false, unread: false }],
      pinned: [],
      projects: [],
    },
  });
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const timers = [];
  const sidebarStore = createSidebarStore({
    localStorage: createMemoryStorage(),
    setTimer: (cb, delay) => {
      const handle = { cb, delay, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: handle => {
      if (handle) handle.cleared = true;
    },
  });
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, title: "已读基线核对", hasUnreadTurn: false, status: { type: "idle" } });
  sidebarStore.getState().syncPrioritySnapshot({ recentPriorityIds: [threadId], recentPriorityClearableIds: [] }, null);
  const sidebarRefreshes = [];
  const bridge = createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    streamPacerStore: createStreamPacerExternalStore(),
    onScheduleSidebarRefresh: method => sidebarRefreshes.push(method),
  });

  bridge.receive({ method: "thread/readState/changed", params: { threadId, readState: { revision: "r-missing" } } });
  assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, false, "缺失 firstUnread 属性不得把已读误标为未读");
  assert.equal(sessionStore.getState().sidebar.threads[0].hasUnreadTurn, false);

  bridge.receive({ method: "thread/readState/changed", params: { threadId, readState: { firstUnread: "turn-2" } } });
  assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, true, "firstUnread 非空应标为未读");
  bridge.receive({ method: "thread/readState/changed", params: { threadId, readState: { firstUnread: null } } });
  assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, false, "firstUnread 为 null 应标为已读");

  // 抑制期内收到 remote/sidebarChanged(reason: "read")，即使侧栏本已已读未变，也必须补登 deferredReadRefreshIds
  sidebarStore.getState().beginReadRefreshSuppression(threadId, { isCurrentScope: () => true });
  sidebarRefreshes.length = 0;
  bridge.receive({ method: "remote/sidebarChanged", params: { threadId, reason: "read" } });
  assert.equal(sidebarRefreshes.length, 0, "抑制窗口内必须抑制 reason=read 触发的立即刷新");
  assert.equal(sidebarStore.getState().deferredReadRefreshIds.includes(threadId), true, "被抑制的已读事件必须补登 deferredReadRefreshIds");
  sidebarStore.getState().cancelReadRefreshSuppression(threadId);

  // 3) 在途 markRead 返回期间若有新轮次到达并标为未读：放弃迟到清除并撤回抑制
  let releaseMarkRead;
  const markReadCalls = [];
  liveStore.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: [{ id: "turn-1", items: [] }], updatedAt: 1 });
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, hasUnreadTurn: true, status: { type: "idle" }, updatedAt: 2 });
  const ctrl = createConversationController({
    paneId: "main-read-parity",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "scope-read-parity",
      isReadOnly: () => false,
      requestJson: async (endpoint, body) => {
        if (endpoint === "/api/action/markRead") {
          markReadCalls.push(body?.threadId);
          await new Promise(resolve => {
            releaseMarkRead = resolve;
          });
          return { ok: true };
        }
        if (endpoint === "/api/read/thread") {
          return { thread: { id: threadId, hasUnreadTurn: true, status: { type: "idle" }, requests: [] } };
        }
        if (endpoint === "/api/read/history") {
          return {
            data: [
              { id: "turn-1", items: [] },
              { id: "turn-2", items: [] },
            ],
            order: [],
          };
        }
        return { ok: true };
      },
    },
  });
  try {
    const inflight = ctrl.reportThreadRead(threadId, { pageHidden: false, followMessages: true });
    assert.deepEqual(markReadCalls, [threadId]);
    // 在途期间新轮次 turn-2 完成并标未读
    liveStore.getState().ingestTurnsPatch(threadId, {
      mode: "upsert",
      turns: [{ id: "turn-2", status: "completed", items: [] }],
      updatedAt: 3,
    });
    liveStore.getState().ingestThreadMeta(threadId, { hasUnreadTurn: true, status: { type: "idle" }, updatedAt: 4 });
    releaseMarkRead();
    const raceRes = await inflight;
    assert.deepEqual(raceRes, { reported: false, suppressed: true }, "在途期间新轮次未读到达后不得抹掉新蓝点");
    assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn, true);
    assert.equal(sidebarStore.getState().isReadRefreshSuppressed(threadId), false, "放弃迟到回执时应取消本次抑制窗口");

    // 4) reloadThread 收尾在滚离底部（followMessages=false）时不得误发被动已读
    markReadCalls.length = 0;
    ctrl.setFollowMessages(false);
    await ctrl.reloadThread(threadId);
    assert.equal(markReadCalls.length, 0, "reloadThread 滚离底部时不得自动触发 markRead");
  } finally {
    ctrl.dispose();
    listStateMod.cancelSidebarReadSuppression(threadId);
  }
});

test("2026-12-21 回归（安卓远程会话回复后上滑跳变）：commitLiveTailHistory / reloadThread 短页重读保留连续已加载历史与 olderCursor，杜绝上方内容截断跳变", async () => {
  const { createConversationController, resolvePreservedEarlierLiveTurns } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/runtime/conversationController.ts",
  );
  const { createReceiptStore, createSidebarStore, createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const mkTurn = id => ({ id, status: "completed", items: [{ id: `u-${id}`, type: "userMessage", text: id }] });
  const fullOrder = Array.from({ length: 10 }, (_, idx) => `t${idx + 1}`);

  // 1) 纯函数验证：全量已加载（t1..t9）下收到 limit:4 最新页（t7..t10），完整保留 t1..t6 且 olderCursor=null
  const fullLoaded = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: null,
    baseExistingTurns: [...fullOrder.slice(0, 9).map(mkTurn), { id: "remote-confirmed-turn:tmp", status: "completed", items: [] }],
    mergedPageTurns: fullOrder.slice(6).map(mkTurn),
    appendedLiveTailTurns: [],
    effectiveOrder: fullOrder,
    authoritativeOrder: fullOrder,
    respNextCursor: "6",
  });
  assert.deepEqual(
    fullLoaded.preservedEarlierTurns.map(t => t.id),
    ["t1", "t2", "t3", "t4", "t5", "t6"],
    "全量已加载时短页重读必须完整保留 t1..t6 并剔除虚拟确认轮",
  );
  assert.equal(fullLoaded.olderCursor, null, "连续覆盖至首轮时 olderCursor 必须保持 null，禁止误重置为 6 触发顶部重复分页");

  // 2) 部分分页已加载（t4..t9, olderCursor="3"）时保留 t4..t6 且 olderCursor="3"；若出现断层（仅 t1..t4 与最新 t7..t10，缺 t5..t6）则不拼接空洞并指向 "6"
  const partialLoaded = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: "3",
    baseExistingTurns: fullOrder.slice(3, 9).map(mkTurn),
    mergedPageTurns: fullOrder.slice(6).map(mkTurn),
    appendedLiveTailTurns: [],
    effectiveOrder: fullOrder,
    authoritativeOrder: fullOrder,
    respNextCursor: "6",
  });
  assert.deepEqual(
    partialLoaded.preservedEarlierTurns.map(t => t.id),
    ["t4", "t5", "t6"],
  );
  assert.equal(partialLoaded.olderCursor, "3");

  const gapped = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: null,
    baseExistingTurns: fullOrder.slice(0, 4).map(mkTurn),
    mergedPageTurns: fullOrder.slice(6).map(mkTurn),
    appendedLiveTailTurns: [],
    effectiveOrder: fullOrder,
    authoritativeOrder: fullOrder,
    respNextCursor: "6",
  });
  assert.deepEqual(gapped.preservedEarlierTurns, [], "存在未加载断层 t5..t6 时严禁跨空洞硬拼旧历史");
  assert.equal(gapped.olderCursor, "6");

  // 3) Codex 游标分页（无 effectiveOrder 数组）同样保留首交集之前的已加载历史与既有 olderCursor
  const codexPreserved = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: "cursor-before-t2",
    baseExistingTurns: fullOrder.slice(1, 9).map(mkTurn),
    mergedPageTurns: fullOrder.slice(5).map(mkTurn),
    appendedLiveTailTurns: [],
    respNextCursor: "cursor-before-t6",
  });
  assert.deepEqual(
    codexPreserved.preservedEarlierTurns.map(t => t.id),
    ["t2", "t3", "t4", "t5"],
  );
  assert.equal(codexPreserved.olderCursor, "cursor-before-t2");

  // 4) 控制器级联调验证：Antigravity 远程会话已加载 t1..t10 后触发 reloadThread（返回倒序最新 4 轮 t10..t7 与 nextCursor="6"），liveStore 轮次与游标零丢失
  const threadId = "agy:remote-scroll-preserve";
  const liveStore = createThreadLiveStore();
  const sessionStore = createTestSessionStore({ selectedThreadId: threadId, readOnly: false, deviceId: "dev-agy-scroll" });
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore({ localStorage: createMemoryStorage() });
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, backend: "antigravity", status: { type: "idle" } });
  liveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: fullOrder.map(mkTurn),
    order: fullOrder,
    olderCursor: null,
    hasOlder: false,
    totalTurns: 10,
    updatedAt: 10,
  });

  const ctrl = createConversationController({
    paneId: "main-agy-scroll",
    paneKind: "main",
    backend: "antigravity",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "scope-agy-scroll",
      isReadOnly: () => false,
      requestJson: async endpoint => {
        if (endpoint === "/api/read/thread") {
          return { thread: { id: threadId, backend: "antigravity", status: { type: "idle" }, requests: [] } };
        }
        if (endpoint === "/api/read/history") {
          return {
            data: [...fullOrder.slice(6).map(mkTurn)].reverse(),
            turnIds: fullOrder,
            nextCursor: "6",
            totalTurns: 10,
          };
        }
        return { ok: true };
      },
    },
  });
  try {
    ctrl.setFollowMessages(false);
    await ctrl.reloadThread(threadId);
    const slice = liveStore.getState().byThreadId[threadId];
    assert.deepEqual(
      slice?.turns.map(t => t.id),
      fullOrder,
      "回复完成后触发 limit:4 reloadThread 不得截断上方已加载的 t1..t6 轮次",
    );
    assert.equal(slice?.olderCursor, null);
    assert.equal(slice?.hasOlder, false);
  } finally {
    ctrl.dispose();
  }
});

test("2026-12-21 边界加固回归：局部窗口实时 claudeOrder 更新不误清 olderCursor、未水合总轮次游标兜底与 loadOlderHistory 跨 DETACHED 切窗竞态隔离", async () => {
  const { createConversationController, resolvePreservedEarlierLiveTurns } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/runtime/conversationController.ts",
  );
  const { createReceiptStore, createSidebarStore, createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const mkTurn = id => ({ id, status: "completed", items: [{ id: `u-${id}`, type: "userMessage", text: id }] });

  // 1) 读取期间发生实时 $session:claudeOrder 推进时，effectiveOrder 仅为当前已加载局部窗口（t13..t21），authoritativeOrder=undefined：
  //    严禁误把局部窗口首项当成会话第 0 轮清空 olderCursor="12"
  const partialLiveOrder = Array.from({ length: 9 }, (_, i) => `t${i + 13}`);
  const liveOrderPreserved = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: "12",
    baseExistingTurns: partialLiveOrder.map(mkTurn),
    mergedPageTurns: partialLiveOrder.slice(5).map(mkTurn),
    appendedLiveTailTurns: [],
    effectiveOrder: partialLiveOrder,
    authoritativeOrder: undefined,
    respNextCursor: "16",
    respTotalTurns: 21,
  });
  assert.deepEqual(
    liveOrderPreserved.preservedEarlierTurns.map(t => t.id),
    ["t13", "t14", "t15", "t16", "t17"],
  );
  assert.equal(liveOrderPreserved.olderCursor, "12", "局部窗口实时顺序更新时必须保留真实 olderCursor=12，禁止误置 null");

  // 2) 仅收到 SSE 实时尾轮但尚未拉过首屏分页（currentOlderCursor=null, respTotalTurns=20 > 已加载 5 轮）时，回退采用服务端 nextCursor 保持可上翻
  const unhydratedSse = resolvePreservedEarlierLiveTurns({
    switchToLiveTail: false,
    windowMode: "live_tail",
    hasExistingSlice: true,
    currentOlderCursor: null,
    baseExistingTurns: ["t16", "t17", "t18", "t19", "t20"].map(mkTurn),
    mergedPageTurns: ["t17", "t18", "t19", "t20"].map(mkTurn),
    appendedLiveTailTurns: [],
    respNextCursor: "cursor-before-t17",
    respTotalTurns: 20,
  });
  assert.equal(unhydratedSse.olderCursor, "cursor-before-t17", "未水合全量历史时不得把 olderCursor 卡死在 null");

  // 3) 在途 loadOlderHistory 等待期间若用户经 jumpToTurn 切入 DETACHED 模式，旧分页请求必须被中止/隔离，绝不覆盖 DETACHED 窗口
  const threadId = "agy:older-vs-detached-race";
  const liveStore = createThreadLiveStore();
  const sessionStore = createTestSessionStore({ selectedThreadId: threadId, readOnly: false, deviceId: "dev-race" });
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore({ localStorage: createMemoryStorage() });
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, backend: "antigravity", status: { type: "idle" } });
  liveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: ["t17", "t18", "t19", "t20"].map(mkTurn),
    olderCursor: "16",
    hasOlder: true,
    totalTurns: 20,
    updatedAt: 1,
  });

  let releaseOlderRead;
  let olderSignalAborted = false;
  const ctrl = createConversationController({
    paneId: "main-race-guard",
    paneKind: "main",
    backend: "antigravity",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "scope-race",
      isReadOnly: () => false,
      requestJson: async (endpoint, _body, options) => {
        if (endpoint === "/api/read/history") {
          options?.signal?.addEventListener("abort", () => {
            olderSignalAborted = true;
          });
          await new Promise(resolve => {
            releaseOlderRead = resolve;
          });
          return { data: [mkTurn("t16"), mkTurn("t15")], nextCursor: "14", totalTurns: 20 };
        }
        if (endpoint === "/api/read/turnsAround") {
          return {
            turns: [mkTurn("t4"), mkTurn("t5"), mkTurn("t6")],
            anchorTurnId: "t5",
            anchorTurnSeq: 4,
            hasOlder: true,
            hasNewer: true,
            totalTurns: 20,
          };
        }
        return { ok: true };
      },
    },
  });
  try {
    const olderPromise = ctrl.loadOlderHistory(threadId);
    const jumpRes = await ctrl.jumpToTurn(threadId, { turnId: "t5", turnSeq: 4 });
    assert.equal(jumpRes.ok, true);
    assert.equal(olderSignalAborted, true, "发起远端 jumpToTurn 时应立即 abort 在途 history-older 请求");
    releaseOlderRead();
    const olderRes = await olderPromise;
    assert.equal(olderRes.ok, false, "切入 DETACHED 后迟到的 loadOlderHistory 必须放弃提交");
    assert.equal(liveStore.getState().byThreadId[threadId]?.windowMode, "detached");
    assert.deepEqual(
      liveStore.getState().byThreadId[threadId]?.turns.map(t => t.id),
      ["t4", "t5", "t6"],
      "DETACHED 窗口轮次绝不能被迟到的旧 LIVE_TAIL 顶部补载污染",
    );
  } finally {
    ctrl.dispose();
  }
});

test("折叠思考摘要轻量星号强调解析：渲染成对 */**/***，aria-label 去标记，非配对与非思考标题保持原文", async () => {
  assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis("**Building baseline diff**"), [{ kind: "strong", text: "Building baseline diff" }]);
  assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis("正在 **分析** *A* 与 ***B***"), [
    { kind: "text", text: "正在 " },
    { kind: "strong", text: "分析" },
    { kind: "text", text: " " },
    { kind: "em", text: "A" },
    { kind: "text", text: " 与 " },
    { kind: "strong-em", text: "B" },
  ]);
  assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis("正在**「分析」**"), [
    { kind: "text", text: "正在" },
    { kind: "strong", text: "「分析」" },
  ]);
  assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis("*x*"), [{ kind: "em", text: "x" }]);
  assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis("*unclosed **bold**"), [
    { kind: "text", text: "*unclosed " },
    { kind: "strong", text: "bold" },
  ]);
  for (const literal of ["**未闭合", "2 * 3 * 4", "src/**/*.ts", "****", "** **", "**a **", "**a***", "*a**", "**"]) {
    assert.deepEqual(titleEmphasis.parseActivityTitleEmphasis(literal), [{ kind: "text", text: literal }], `不应误解析：${literal}`);
    assert.equal(titleEmphasis.stripActivityTitleEmphasis(literal), literal);
  }
  assert.equal(titleEmphasis.stripActivityTitleEmphasis("**Building baseline diff**"), "Building baseline diff");

  const reasoningPres = activityModel.summarizeActivitySteps([{ id: "r-em", kind: "reasoning", title: "**Building baseline diff**", status: "running" }], true);
  assert.equal(reasoningPres.text, "**Building baseline diff**", "summarizeActivitySteps 保持原 text 契约");
  assert.equal(activityModel.resolveCommandGroupHistoryPresentation(reasoningPres, 1, false).ariaLabel, "Building baseline diff，1 条思考记录");

  const toolPres = activityModel.summarizeActivitySteps(
    [{ id: "t-em", kind: "dynamicToolCall", tool: "read_file", arguments: { title: "读取 src/*foo*.ts" }, title: "读取 src/*foo*.ts", status: "running" }],
    true,
  );
  assert.equal(activityModel.resolveCommandGroupHistoryPresentation(toolPres, 1, false).ariaLabel, "读取 src/*foo*.ts，1 次工具调用");

  const { React, renderToStaticMarkup, activityGroupMod } = await loadWorkspaceSsrRuntime();
  activityGroupMod.clearActivityGroupUiStateForTest();
  try {
    const boldHtml = renderToStaticMarkup(
      React.createElement(activityGroupMod.ActivityGroup, {
        groupId: "act-reasoning-bold",
        steps: [{ id: "r-bold", kind: "reasoning", title: "**Building baseline diff**", status: "running" }],
        running: true,
        collapsible: false,
        defaultOpen: false,
      }),
    );
    assert.match(boldHtml, /aria-label="Building baseline diff，1 条思考记录"/);
    assert.match(boldHtml, /<strong class="font-semibold">Building baseline diff<\/strong>/);
    assert.equal(boldHtml.includes("**Building baseline diff**"), false);

    const mixedHtml = renderToStaticMarkup(
      React.createElement(activityGroupMod.ActivityGroup, {
        groupId: "act-reasoning-mixed",
        steps: [{ id: "r-mixed", kind: "reasoning", title: "*重点* 和 ***核心***", status: "running" }],
        running: true,
        collapsible: false,
        defaultOpen: false,
      }),
    );
    assert.match(mixedHtml, /<em class="italic">重点<\/em> 和 <strong class="font-semibold"><em class="italic">核心<\/em><\/strong>/);

    const toolHtml = renderToStaticMarkup(
      React.createElement(activityGroupMod.ActivityGroup, {
        groupId: "act-tool-glob",
        steps: [
          {
            id: "t-glob",
            kind: "dynamicToolCall",
            tool: "read_file",
            arguments: { title: "读取 src/*foo*.ts" },
            title: "读取 src/*foo*.ts",
            status: "running",
          },
        ],
        running: true,
        collapsible: false,
        defaultOpen: false,
      }),
    );
    assert.match(toolHtml, /读取 src\/\*foo\*\.ts/);
    assert.equal(/<(?:strong|em)\b/.test(toolHtml), false);
  } finally {
    activityGroupMod.clearActivityGroupUiStateForTest();
  }
});

test("侧边会话状态单一真源与 turn/completed 并发已读单调保护：不出现执行中与未读蓝点并存，旧详情快照不回退已读", async () => {
  const [{ createConversationController }, liveMod, receiptMod, sidebarMod, eventsBridgeMod, pacerMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts"),
  ]);
  const threadId = "antigravity:side-race-1";
  const sessionStore = createTestSessionStore({
    selectedThreadId: "antigravity:main-1",
    sidebar: { threads: [], pinned: [], projects: [] },
  });
  const liveStore = liveMod.createThreadLiveStore();
  const receiptStore = receiptMod.createReceiptStore();
  const sidebarStore = sidebarMod.createSidebarStore();

  liveStore.getState().putLiveSnapshot(threadId, {
    thread: {
      id: threadId,
      backend: "antigravity",
      viewKind: "side",
      serviceSide: true,
      ephemeral: false,
      title: "生成引用文件消息UI效果预览",
      status: { type: "active" },
      hasUnreadTurn: false,
      priority: { status: { type: "active" }, active: true, attentionState: "active" },
    },
    turns: [
      {
        id: "agy-turn-1",
        status: "inProgress",
        items: [
          { id: "u-1", type: "userMessage", text: "问题" },
          { id: "a-1", type: "agentMessage", status: "inProgress", text: "回答" },
        ],
      },
    ],
    status: { type: "active" },
    updatedAt: 10,
  });

  let releaseThreadRead;
  let releaseMarkRead;
  const markReadStarted = Promise.withResolvers();
  const threadReadStarted = Promise.withResolvers();
  let markReadTask = null;
  let paneEventTask = null;
  const sideEvents = [];
  const ctrl = createConversationController({
    paneId: "side-pane-race-1",
    paneKind: "side",
    backend: "antigravity",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    sessionStore,
    receiptStore,
    sidebarStore,
    isPaneVisible: () => true,
    transport: {
      getAuthScope: () => "scope-side-race",
      isReadOnly: () => false,
      requestJson: async endpoint => {
        if (endpoint === "/api/action/markRead") {
          await new Promise(resolve => {
            releaseMarkRead = resolve;
            markReadStarted.resolve();
          });
          return { ok: true };
        }
        if (endpoint === "/api/read/thread") {
          await new Promise(resolve => {
            releaseThreadRead = resolve;
            threadReadStarted.resolve();
          });
          // 模拟后端免锁快照在 markRead 获取写锁前被读出（hasUnreadTurn: true + priority.attentionState: "unread"）
          return {
            ok: true,
            thread: {
              id: threadId,
              backend: "antigravity",
              viewKind: "side",
              serviceSide: true,
              ephemeral: false,
              title: "生成引用文件消息UI效果预览",
              status: { type: "idle" },
              hasUnreadTurn: true,
              priority: { status: { type: "idle" }, active: false, attentionState: "unread" },
              historyFingerprint: null,
            },
          };
        }
        if (endpoint === "/api/read/history") {
          return {
            threadId,
            data: [
              {
                id: "agy-turn-1",
                status: "completed",
                items: [
                  { id: "u-1", type: "userMessage", text: "问题" },
                  { id: "a-1", type: "agentMessage", status: "completed", text: "回答" },
                ],
              },
            ],
            nextCursor: null,
            totalTurns: 1,
          };
        }
        return { ok: true };
      },
    },
  });

  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    streamPacerStore: pacerMod.createStreamPacerExternalStore(),
    isThreadVisible: tid => tid === threadId,
    isFollowingMessages: () => true,
    onMarkVisibleThreadRead: tid => {
      if (tid === threadId) markReadTask = ctrl.reportThreadRead(tid, { force: true });
    },
    onSidePaneEvent: (tid, ev) => {
      if (tid === threadId) paneEventTask = ctrl.handlePaneEvent(ev);
    },
    onSideThreadUnreadChanged: (tid, unread, reason, extra) => {
      sideEvents.push({ tid, unread, reason, running: extra?.running });
    },
  });

  try {
    // 1) 可见贴底侧边会话收到 turn/completed：并发触发 markRead 与 reloadThread
    bridge.receive({
      method: "turn/completed",
      params: {
        threadId,
        turnId: "agy-turn-1",
        completedAtMs: 25,
        turn: {
          id: "agy-turn-1",
          status: "completed",
          items: [
            { id: "u-1", type: "userMessage", text: "问题" },
            { id: "a-1", type: "agentMessage", status: "completed", text: "回答" },
          ],
        },
      },
    });

    let waitTimer = null;
    try {
      await Promise.race([
        Promise.all([markReadStarted.promise, threadReadStarted.promise]),
        new Promise((_res, rej) => {
          waitTimer = setTimeout(() => rej(new Error("等待 markRead 与 /api/read/thread 并发发起 超时 (2000ms)")), 2_000);
          waitTimer.unref?.();
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
    assert.equal(typeof releaseMarkRead, "function", "可见贴底 turn/completed 必须派发 /api/action/markRead");
    assert.equal(typeof releaseThreadRead, "function", "turn/completed 必须触发终态轻量 reloadThread");
    assert.ok(markReadTask, "应捕获 reportThreadRead 异步任务句柄");
    assert.ok(paneEventTask, "应捕获 handlePaneEvent(turn/completed) 异步任务句柄");

    // markRead 先返回成功（推进 readMarkVersion），随后迟到的 /api/read/thread 返回旧未读快照
    releaseMarkRead();
    await markReadTask;
    releaseThreadRead();
    await paneEventTask;

    const afterCompletedSlice = liveStore.getState().byThreadId[threadId];
    assert.equal(afterCompletedSlice?.thread?.hasUnreadTurn, false, "已读提交后迟到的旧 /api/read/thread 快照绝不能将 hasUnreadTurn 回退为 true");
    assert.notEqual(afterCompletedSlice?.thread?.priority?.attentionState, "unread", "旧详情快照的 unread 优先级标记必须被同步清除");

    // 2) 进入 Antigravity 被动唤醒 thread/status/changed(active)：slice.status、slice.thread 与侧边正文投影必须同源进入活跃态
    bridge.receive({
      method: "thread/status/changed",
      params: {
        threadId,
        status: { type: "active" },
        passiveActiveTurnId: "agy-turn-1",
        passiveStartedAtMs: 40,
      },
    });
    const passiveSlice = liveStore.getState().byThreadId[threadId];
    assert.equal(passiveSlice?.thread?.status?.type, "active", "thread/status/changed 必须同步更新 slice.thread.status");
    assert.equal(passiveSlice?.thread?.priority?.active, true, "thread/status/changed 必须同步更新 slice.thread.priority.active");
    assert.equal(sideEvents.at(-1)?.running, true, "进入被动活跃态必须通知侧边标签 running=true");
    assert.equal(sideEvents.at(-1)?.unread, false);

    const projCacheMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/transcriptProjectionCache.ts");
    const sideProjCache = projCacheMod.createTranscriptProjectionCache(4, { subscribeEviction: null });
    const sideProjected = projCacheMod.projectSideTranscriptWithCache(sideProjCache, passiveSlice, undefined, {
      authEpoch: 1,
      backend: "antigravity",
      threadId,
      threadRunning: true,
      nowMs: 100,
    });
    const passiveActivity = sideProjected.find(it => it.role === "activity" && it.turnId === "agy-turn-1");
    assert.equal(passiveActivity?.activityRunning, true, "侧边会话被动唤醒期间末轮正文投影必须同步启用被动续跑运行态");
    assert.equal(passiveActivity?.activityStartedAtMs, 40, "侧边会话被动唤醒活动组必须透传 passiveStartedAtMs");
    assert.equal(passiveActivity?.activityDurationMs, 60, "侧边会话被动唤醒耗时须按 nowMs - passiveStartedAtMs 实时推进");
    const passiveReply = sideProjected.find(it => it.id === "a-1");
    assert.equal(passiveReply?.streaming, false, "已完成回复本身不伪造 streaming，而通过活动组与 thinkingLine 承接被动续跑态");
    assert.equal(passiveReply?.thinkingLine, "after-summary", "被动续跑态末轮回复须挂载 after-summary 思考承接标记");

    const withoutPassiveProjected = projCacheMod.projectSideTranscriptWithCache(
      sideProjCache,
      { ...passiveSlice, thread: { ...passiveSlice.thread, passiveActiveTurnId: null, passiveStartedAtMs: null } },
      undefined,
      { authEpoch: 1, backend: "antigravity", threadId, threadRunning: true, nowMs: 100 },
    );
    assert.equal(
      withoutPassiveProjected.some(it => it.role === "activity" && it.activityRunning === true),
      false,
      "对照：未携带 passiveActiveTurnId 时侧边已完成末轮不得误入被动续跑运行态",
    );
  } finally {
    ctrl.dispose();
  }
});

test("轮内多响应波次分段投影：Antigravity 被动唤醒双波次、Codex turn/steer/async、Claude stopHook 续跑", () => {
  // 1) Antigravity 被动唤醒双波次（次波运行中与已收尾）
  const agyBaseItems = [
    { id: "agy-u1", type: "userMessage", content: [{ type: "text", text: "跑全量校验" }] },
    { id: "agy-c1", type: "commandExecution", command: "cargo test", status: "completed", startedAtMs: 1000, completedAtMs: 330000 },
    { id: "agy-f1", type: "fileChange", changes: [{ path: "/repo/a.rs", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }] },
    {
      id: "agy-m1",
      type: "agentMessage",
      status: "completed",
      phase: "final_answer",
      waveCompleted: true,
      waveDurationMs: 337000,
      text: "首波阶段报告",
    },
    { id: "agy-bg", type: "backgroundTaskContinuation", status: "completed" },
  ];
  const agyStreamingTurn = {
    id: "agy-t1",
    status: "completed",
    items: [...agyBaseItems, { id: "agy-c2", type: "commandExecution", command: "node --test", status: "inProgress", startedAtMs: 400000 }],
  };
  const agyMid = viewProjectors.projectTurnsToTranscript([agyStreamingTurn], {
    backend: "antigravity",
    threadId: "agy-thread",
    threadRunning: true,
    passiveActiveTurnId: "agy-t1",
    passiveStartedAtMs: 400000,
    nowMs: 412000,
    cwd: "/repo",
  });
  const agyMidW1Act = agyMid.find(it => it.role === "activity" && it.activitySteps.some(s => s.id === "agy-c1"));
  assert.equal(agyMidW1Act?.activityCollapsible, true, "次波执行期间首波活动组必须保持折叠");
  assert.equal(agyMidW1Act?.activityDurationMs, 337000, "首波折叠组应保留后端 waveDurationMs");
  assert.equal(agyMidW1Act?.activityRunning, false);
  assert.ok(
    agyMid.some(it => it.id === "agy-m1" && it.role === "assistant"),
    "首波主回复在次波流式执行期间必须独立于折叠组外",
  );
  assert.equal(
    agyMid.some(it => it.role === "edited_files"),
    false,
    "UI-023：次波仍在执行且尚无终态回复时不得提前显示已编辑文件汇总卡",
  );

  const agyDoneTurn = {
    id: "agy-t1",
    status: "completed",
    items: [
      ...agyBaseItems,
      { id: "agy-c2", type: "commandExecution", command: "node --test", status: "completed", startedAtMs: 400000, completedAtMs: 415000 },
      { id: "agy-f2", type: "fileChange", changes: [{ path: "/repo/b.rs", kind: "update", diff: "@@ -1 +1 @@\n-x\n+y" }] },
      { id: "agy-m2", type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, waveDurationMs: 18000, text: "次波总结报告" },
    ],
  };
  const agyDone = viewProjectors.projectTurnsToTranscript([agyDoneTurn], {
    backend: "antigravity",
    threadId: "agy-thread",
    threadRunning: false,
    cwd: "/repo",
    forkGate: {
      thread: { id: "agy-thread", backend: "antigravity", capabilities: { forkThread: true, forkHistory: true } },
      creating: false,
      compacting: false,
    },
  });
  const agyReplies = agyDone.filter(it => it.role === "assistant");
  assert.deepEqual(
    agyReplies.map(it => it.id),
    ["agy-m1", "agy-m2"],
  );
  assert.equal(agyReplies[0].canForkTurn, undefined, "仅末波主回复允许携带 canForkTurn");
  assert.equal(agyReplies[1].canForkTurn, true);
  assert.equal(agyDone.filter(it => it.role === "edited_files").length, 1, "整轮底部应仅渲染一张 EditedFilesSummaryCard");

  // 2) Codex 同轮 turn/steer 引导（验证 UI-020 运行态计时恢复跳秒）与尾随 delivery: "async"
  const steerTurn = {
    id: "cdx-t1",
    status: "inProgress",
    turnStartedAtMs: 1000,
    items: [
      { id: "cdx-u1", type: "userMessage", content: [{ type: "text", text: "先改后端" }] },
      { id: "cdx-c1", type: "commandExecution", command: "cargo check", status: "completed", startedAtMs: 1200, completedAtMs: 4000 },
      { id: "cdx-m1", type: "agentMessage", status: "completed", phase: "final_answer", sentAtMs: 5000, text: "后端已就绪" },
      { id: "cdx-u2", type: "userMessage", sentAtMs: 8000, content: [{ type: "text", text: "顺便跑前端单测" }] },
      { id: "cdx-c2", type: "commandExecution", command: "node --test", status: "inProgress", startedAtMs: 8200 },
    ],
  };
  const steerProjected = viewProjectors.projectTurnsToTranscript([steerTurn], {
    backend: "codex",
    threadId: "cdx-thread",
    threadRunning: true,
    nowMs: 14000,
  });
  const steerW1Act = steerProjected.find(it => it.role === "activity" && it.activitySteps.some(s => s.id === "cdx-c1"));
  const steerW2Act = steerProjected.find(it => it.role === "activity" && it.activitySteps.some(s => s.id === "cdx-c2"));
  assert.equal(steerW1Act?.activityCollapsible, true);
  assert.ok(steerProjected.indexOf(steerProjected.find(it => it.id === "cdx-m1")) < steerProjected.indexOf(steerProjected.find(it => it.id === "cdx-u2")));
  assert.equal(steerW2Act?.activityRunning, true, "UI-020：引导后次波仍在执行时活动组必须保持实时计时");
  assert.equal(steerW2Act?.activityDurationMs, 6000);
  assert.equal(steerW2Act?.activityStartedAtMs, 8000);

  const asyncTurn = {
    id: "cdx-t2",
    status: "completed",
    items: [
      { id: "as-u1", type: "userMessage", content: [{ type: "text", text: "检查状态" }] },
      { id: "as-c1", type: "commandExecution", command: "git status", status: "completed" },
      { id: "as-m1", type: "agentMessage", status: "completed", phase: "final_answer", text: "主答复" },
      { id: "as-a1", type: "agentMessage", status: "completed", delivery: "async", text: "后台任务已完成通知" },
    ],
  };
  const asyncProjected = viewProjectors.projectTurnsToTranscript([asyncTurn], { backend: "codex", threadId: "cdx-thread", threadRunning: false });
  const asyncOrder = asyncProjected.map(it => (it.role === "activity" ? "activity" : it.id));
  assert.deepEqual(asyncOrder, ["as-u1", "activity", "as-m1", "as-a1"]);

  // 3) Claude 同轮 end_turn + Stop Hook 续跑
  const claudeTurn = {
    id: "cl-t1",
    status: "completed",
    items: [
      { id: "cl-u1", type: "userMessage", content: [{ type: "text", text: "修完并提交" }] },
      { id: "cl-c1", type: "commandExecution", command: "npm test", status: "completed" },
      { id: "cl-m1", type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, text: "首波修复完成" },
      { id: "cl-hook", type: "claudeNotice", kind: "stopHook", prevented: true, reason: "门禁未通过" },
      { id: "cl-c2", type: "commandExecution", command: "npm run lint", status: "completed" },
      { id: "cl-m2", type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, text: "次波补齐完成" },
    ],
  };
  const claudeProjected = viewProjectors.projectTurnsToTranscript([claudeTurn], { backend: "claude", threadId: "cl-thread", threadRunning: false });
  assert.deepEqual(
    claudeProjected.map(it => (it.role === "activity" ? `act:${it.activitySteps[0]?.id}` : it.id)),
    ["cl-u1", "act:cl-c1", "cl-m1", "cl-hook", "act:cl-c2", "cl-m2"],
  );
  const clHookAct = claudeProjected.find(it => it.role === "activity" && it.activitySteps[0]?.id === "cl-c1");
  assert.equal(clHookAct?.activityCollapsible, true);
});

test("Antigravity 等待进度折叠：流式未标 phase/waveCompleted、inProgress 进度、run_workflow、被动唤醒内进度与边界保护", () => {
  // 1) 复现 codex 01a2c075（b400d8a2 第 10 轮）真实流式到达序列：
  // 后台命令 + 多子代理运行期间，未带 phase/waveCompleted 的多条进度消息及后续尚未落定为 commentary 的 inProgress 文本
  // 均不得触发错误分波或写入 waveLifecycleModel 封口水位。
  waveLifecycle.clearAllWaveWatermarksForTest();
  viewProjectors.clearObservedLiveTurnsForTest();
  const threadId = "agy-progress-live-replay";
  const turnId = "agy-live-turn-1";
  const liveItems = [
    { id: "u1", type: "userMessage", sentAtMs: 1_000_000, content: [{ type: "text", text: "处理后就可以合并到主仓库提交了" }] },
    { id: "cmd-1", type: "commandExecution", command: "node scripts/check-arch-ratchets.mjs", status: "inProgress", startedAtMs: 1_100_000 },
    { id: "sub-1", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", startedAtMs: 1_110_000 },
    { id: "sub-2", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", startedAtMs: 1_110_200 },
  ];
  const projectLive = (items, nowMs) =>
    viewProjectors.projectTurnsToTranscript([{ id: turnId, status: "inProgress", turnStartedAtMs: 1_000_000, items }], {
      backend: "antigravity",
      threadId,
      threadRunning: true,
      nowMs,
    });
  const countCompletedSummaries = out => out.filter(it => it.role === "activity" && it.activityShowSummary && !it.activityRunning).length;

  // Frame 1: 第 1 条等待进度正在流式输出（inProgress、无 phase/waveCompleted）
  liveItems.push({ id: "m1", type: "agentMessage", status: "inProgress", startedAtMs: 1_252_000, text: "命令与 4 路子智能体仍在运行中，继续等待。" });
  let projected = projectLive(structuredClone(liveItems), 1_252_500);
  assert.equal(countCompletedSummaries(projected), 0, "Frame 1: 等待进度流式输出中不得产生已完成用时分组");
  assert.equal(projected.filter(it => it.role === "assistant").length, 0, "Frame 1: 任务未结束时流式等待进度应保留在活动组内，不得弹出为主回复");

  // Frame 2: 命令结束关闭 m1 为 completed（仍无 phase/waveCompleted），随后新思考 + m2 刚开始流式输出（尚未收到新工具转为 commentary）
  liveItems[1] = { ...liveItems[1], status: "completed", completedAtMs: 1_260_000 };
  liveItems[4] = { ...liveItems[4], status: "completed", sentAtMs: 1_252_000 };
  liveItems.push({ id: "r2", type: "reasoning", status: "completed", startedAtMs: 1_268_000, content: ["查看结果"] });
  liveItems.push({ id: "m2", type: "agentMessage", status: "inProgress", startedAtMs: 1_274_000, text: "命令已完成，核查违规详情" });
  projected = projectLive(structuredClone(liveItems), 1_274_500);
  assert.equal(countCompletedSummaries(projected), 0, "Frame 2: m2 刚起字时不得把 m1 误判分波并永久锁入水位");
  assert.equal(waveLifecycle.readTurnWaveWatermarks(threadId, turnId)?.size ?? 0, 0, "Frame 2: 水位表不得锁存等待进度 m1");

  // Frame 3: 新工具到达把 m2 标为 commentary，随后 m3/m4/m5 依次回报子代理进度（均无 phase/waveCompleted）
  liveItems[6] = { ...liveItems[6], status: "completed", phase: "commentary", sentAtMs: 1_274_000 };
  liveItems.push({ id: "t2", type: "dynamicToolCall", tool: "read_file", status: "completed", startedAtMs: 1_278_000, completedAtMs: 1_278_500 });
  liveItems.push({ id: "m3", type: "agentMessage", status: "completed", startedAtMs: 1_284_000, sentAtMs: 1_284_000, text: "静待 4 路子智能体回报。" });
  liveItems.push({ id: "r4", type: "reasoning", status: "completed", startedAtMs: 1_786_000, content: ["汇总 B"] });
  liveItems.push({ id: "m4", type: "agentMessage", status: "completed", startedAtMs: 1_788_000, sentAtMs: 1_788_000, text: "收到 Reviewer B 报告。" });
  liveItems.push({ id: "r5", type: "reasoning", status: "completed", startedAtMs: 1_806_000, content: ["汇总 A3"] });
  liveItems.push({ id: "m5", type: "agentMessage", status: "completed", startedAtMs: 1_810_000, sentAtMs: 1_810_000, text: "收到 Reviewer A3 报告。" });
  projected = projectLive(structuredClone(liveItems), 1_815_000);
  assert.equal(countCompletedSummaries(projected), 0, "Frame 3: 连续多条子代理等待进度全程不得拆分多余用时");
  assert.equal(projected.filter(it => it.role === "assistant").length, 0, "Frame 3: 子代理未全部完成前不得出现独立主回复与复制栏");
  assert.equal(projected.filter(it => it.role === "activity" && it.activityShowSummary && it.activityRunning).length, 1);

  // Frame 4: 子代理全部完成、产出最终回复并收尾（实时终态与冷重载完全同构）
  liveItems[2] = { ...liveItems[2], status: "completed", completedAtMs: 2_300_000 };
  liveItems[3] = { ...liveItems[3], status: "completed", completedAtMs: 2_330_000 };
  liveItems.push({
    id: "m6",
    type: "agentMessage",
    status: "completed",
    phase: "final_answer",
    waveCompleted: true,
    waveDurationMs: 1_370_000,
    startedAtMs: 2_360_000,
    sentAtMs: 2_360_000,
    text: "全部验收修复已完成。",
  });
  const finalTurn = { id: turnId, status: "completed", turnStartedAtMs: 1_000_000, turnCompletedAtMs: 2_370_000, items: structuredClone(liveItems) };
  const liveFinal = viewProjectors.projectTurnsToTranscript([finalTurn], {
    backend: "antigravity",
    threadId,
    threadRunning: false,
    nowMs: 2_371_000,
  });
  waveLifecycle.clearAllWaveWatermarksForTest();
  viewProjectors.clearObservedLiveTurnsForTest();
  const coldFinal = viewProjectors.projectTurnsToTranscript([finalTurn], {
    backend: "antigravity",
    threadId,
    threadRunning: false,
    nowMs: 2_371_000,
  });
  for (const [label, out] of [
    ["实时收尾", liveFinal],
    ["冷重载", coldFinal],
  ]) {
    const acts = out.filter(it => it.role === "activity" && it.activityShowSummary);
    const replies = out.filter(it => it.role === "assistant");
    assert.equal(acts.length, 1, `${label}: 应仅有 1 个用时过程组`);
    assert.equal(acts[0].activityCollapsible, true, `${label}: 唯一过程组应可折叠`);
    assert.deepEqual(
      replies.map(r => r.id),
      ["m6"],
      `${label}: 仅最终回复 m6 应保留在过程组外`,
    );
  }

  // 2) run_workflow 后台工作流期间的等待进度同样折叠，但 schedule 定时巡检与 isDaemon 守护命令不折叠
  waveLifecycle.clearAllWaveWatermarksForTest();
  const workflowTurn = {
    id: "agy-wf-turn",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 200_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "跑工作流" }] },
      { id: "wf-1", type: "dynamicToolCall", tool: "run_workflow", status: "completed", startedAtMs: 15_000, completedAtMs: 150_000 },
      {
        id: "wf-prog",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        startedAtMs: 30_000,
        sentAtMs: 30_000,
        text: "已启动工作流分片。",
      },
      {
        id: "wf-final",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        startedAtMs: 180_000,
        sentAtMs: 180_000,
        text: "工作流全部完成。",
      },
    ],
  };
  const wfOut = viewProjectors.projectTurnsToTranscript([workflowTurn], { backend: "antigravity", threadId: "agy-wf-thread", threadRunning: false });
  assert.equal(wfOut.filter(it => it.role === "activity" && it.activityShowSummary).length, 1, "run_workflow 等待进度应折入单一用时组");
  assert.deepEqual(
    wfOut.filter(it => it.role === "assistant").map(it => it.id),
    ["wf-final"],
  );

  // schedule 定时巡检报告与 isDaemon 守护进程期间的答复必须保留独立展示
  waveLifecycle.clearAllWaveWatermarksForTest();
  const scheduleTurn = {
    id: "agy-sched-turn",
    status: "inProgress",
    turnStartedAtMs: 10_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "每 3 分钟巡检一次" }] },
      { id: "sch-1", type: "dynamicToolCall", tool: "schedule", status: "inProgress", startedAtMs: 12_000 },
      { id: "dm-1", type: "commandExecution", command: "npm run dev", isDaemon: true, status: "inProgress", startedAtMs: 12_500 },
      { id: "sch-msg", type: "agentMessage", status: "completed", startedAtMs: 15_000, sentAtMs: 15_000, text: "已启动巡检，当前正常。" },
    ],
  };
  const schedOut = viewProjectors.projectTurnsToTranscript([scheduleTurn], {
    backend: "antigravity",
    threadId: "agy-sched-thread",
    threadRunning: true,
    nowMs: 16_000,
  });
  assert.deepEqual(
    schedOut.filter(it => it.role === "assistant").map(it => it.id),
    ["sch-msg"],
    "schedule 与 isDaemon 期间的正式状态回报不得被误折入过程组",
  );

  // 3) 被动唤醒波次（turnCompletedAtMs 之后）内部等待进度应折叠，且绝不跨边界折叠原轮最终答复
  waveLifecycle.clearAllWaveWatermarksForTest();
  const passiveTurn = {
    id: "agy-passive-prog-turn",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 100_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "启动后台验证" }] },
      { id: "c0", type: "commandExecution", command: "step0", status: "completed", startedAtMs: 20_000, completedAtMs: 90_000 },
      {
        id: "w0-final",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        waveDurationMs: 90_000,
        sentAtMs: 95_000,
        text: "首波已就绪。",
      },
      { id: "c1", type: "commandExecution", command: "step1", status: "completed", startedAtMs: 120_000, completedAtMs: 200_000 },
      {
        id: "w1-prog",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        waveDurationMs: 20_000,
        sentAtMs: 140_000,
        text: "次波命令仍在执行。",
      },
      {
        id: "w1-final",
        type: "agentMessage",
        status: "completed",
        phase: "final_answer",
        waveCompleted: true,
        waveDurationMs: 110_000,
        sentAtMs: 210_000,
        text: "次波最终结论。",
      },
    ],
  };
  const passiveOut = viewProjectors.projectTurnsToTranscript([passiveTurn], {
    backend: "antigravity",
    threadId: "agy-passive-prog-thread",
    threadRunning: false,
  });
  assert.equal(passiveOut.filter(it => it.role === "activity" && it.activityShowSummary).length, 2, "原轮与被动唤醒应各自保留 1 个用时组");
  assert.deepEqual(
    passiveOut.filter(it => it.role === "assistant").map(it => it.id),
    ["w0-final", "w1-final"],
    "原轮末答不得被跨边界折叠，被动唤醒波次内的等待进度 w1-prog 应折叠",
  );

  // 4) 已结束轮次的末条答复（即使时间重叠）仍保留可复制；无重叠任务时，运行中未定 inProgress 后继消息不得经 closedByDirectReply 锁死前一条消息
  waveLifecycle.clearAllWaveWatermarksForTest();
  const endedTailTurn = {
    id: "agy-ended-tail",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 60_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "跑一下" }] },
      { id: "c1", type: "commandExecution", command: "run", status: "completed", startedAtMs: 15_000, completedAtMs: 55_000 },
      { id: "only-msg", type: "agentMessage", status: "completed", sentAtMs: 30_000, text: "唯一回复" },
    ],
  };
  const endedTailOut = viewProjectors.projectTurnsToTranscript([endedTailTurn], {
    backend: "antigravity",
    threadId: "agy-ended-tail-thread",
    threadRunning: false,
  });
  assert.deepEqual(
    endedTailOut.filter(it => it.role === "assistant").map(it => it.id),
    ["only-msg"],
    "已结束轮次的最后答复必须保留在过程组外",
  );

  waveLifecycle.clearAllWaveWatermarksForTest();
  const directReplyThread = "agy-direct-reply-guard";
  const directItems = [
    { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "检查" }] },
    { id: "m-prev", type: "agentMessage", status: "completed", startedAtMs: 20_000, sentAtMs: 20_000, text: "先记录阶段结果" },
    { id: "r-next", type: "reasoning", status: "completed", startedAtMs: 25_000, content: ["准备调工具"] },
    { id: "m-next", type: "agentMessage", status: "inProgress", startedAtMs: 26_000, text: "马上读取文件" },
  ];
  const beforeTool = viewProjectors.projectTurnsToTranscript(
    [{ id: "t-dr", status: "inProgress", turnStartedAtMs: 10_000, items: structuredClone(directItems) }],
    {
      backend: "antigravity",
      threadId: directReplyThread,
      threadRunning: true,
      nowMs: 27_000,
    },
  );
  assert.equal(
    beforeTool.filter(it => it.role === "activity" && it.activityShowSummary && !it.activityRunning).length,
    0,
    "后继 m-next 仍处于无 phase 的 inProgress 流式阶段时不得提前切分并封口 m-prev",
  );
  assert.equal(waveLifecycle.readTurnWaveWatermarks(directReplyThread, "t-dr")?.size ?? 0, 0);

  // 4b) 后继 m-next 未调用工具直接落定 completed 后，应正常切分为双波次
  const afterDirectSettle = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-dr",
        status: "inProgress",
        turnStartedAtMs: 10_000,
        items: [
          ...directItems.slice(0, 3),
          { id: "m-next", type: "agentMessage", status: "completed", startedAtMs: 26_000, sentAtMs: 26_000, text: "第二段独立答复" },
        ],
      },
    ],
    {
      backend: "antigravity",
      threadId: directReplyThread,
      threadRunning: true,
      nowMs: 28_000,
    },
  );
  assert.deepEqual(
    afterDirectSettle.filter(it => it.role === "assistant").map(it => it.id),
    ["m-prev", "m-next"],
    "后继 m-next 无工具直接落定 completed 后应恢复双波次展示",
  );

  // 5) 实时被动唤醒（passiveAgyRunning=true）+ 跨 turnCompletedAtMs 仍存活的原轮并发子代理，
  //    以及链式多波次被动唤醒（Wave 0 -> Wave 1 settled -> Wave 2 wake）严守 G(settled -> G settled)
  waveLifecycle.clearAllWaveWatermarksForTest();
  viewProjectors.clearObservedLiveTurnsForTest();
  const passiveLiveThread = "agy-passive-live-cross-boundary";
  const passiveLiveBase = [
    { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "派发双子代理" }] },
    { id: "sub-a", type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", startedAtMs: 15_000, completedAtMs: 28_000 },
    { id: "sub-b", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", startedAtMs: 15_200 },
    {
      id: "w0-final",
      type: "agentMessage",
      status: "completed",
      phase: "final_answer",
      waveCompleted: true,
      waveDurationMs: 20_000,
      sentAtMs: 29_000,
      text: "首波已派发。",
    },
  ];
  // Wave 0 落定封口
  viewProjectors.projectTurnsToTranscript(
    [{ id: "t-pl", status: "completed", turnStartedAtMs: 10_000, turnCompletedAtMs: 30_000, items: structuredClone(passiveLiveBase) }],
    { backend: "antigravity", threadId: passiveLiveThread, threadRunning: false, nowMs: 31_000 },
  );
  // Wave 1 实时被动唤醒：原轮启动的 sub-b 仍在运行，Wave 1 内输出的进度 w1-prog 应实时折叠进 Wave 1 过程组，且不回弹 Wave 0
  const passiveLiveWave1 = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-pl",
        status: "completed",
        turnStartedAtMs: 10_000,
        turnCompletedAtMs: 30_000,
        items: [
          ...structuredClone(passiveLiveBase),
          { id: "w1-prog", type: "agentMessage", status: "inProgress", startedAtMs: 65_000, text: "收到 A 报告，继续等 B…" },
        ],
      },
    ],
    {
      backend: "antigravity",
      threadId: passiveLiveThread,
      threadRunning: true,
      passiveActiveTurnId: "t-pl",
      passiveStartedAtMs: 60_000,
      nowMs: 66_000,
    },
  );
  assert.deepEqual(
    passiveLiveWave1.filter(it => it.role === "assistant").map(it => it.id),
    ["w0-final"],
    "实时被动唤醒等待跨边界原轮任务 sub-b 时，w1-prog 应折叠在次波活动组内，仅 w0-final 保留在组外",
  );
  // 冷重载同轮（sub-b 于 120_000 完成，w1-final 于 125_000 落定）：w1-prog 同样折叠，仅保留 w0-final 与 w1-final
  waveLifecycle.clearAllWaveWatermarksForTest();
  const passiveColdCross = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-pl",
        status: "completed",
        turnStartedAtMs: 10_000,
        turnCompletedAtMs: 30_000,
        items: [
          passiveLiveBase[0],
          passiveLiveBase[1],
          { ...passiveLiveBase[2], status: "completed", completedAtMs: 120_000 },
          passiveLiveBase[3],
          {
            id: "w1-prog",
            type: "agentMessage",
            status: "completed",
            phase: "final_answer",
            waveCompleted: true,
            sentAtMs: 65_000,
            text: "收到 A 报告，继续等 B…",
          },
          { id: "w1-final", type: "agentMessage", status: "completed", phase: "final_answer", waveCompleted: true, sentAtMs: 125_000, text: "AB 均已完成。" },
        ],
      },
    ],
    { backend: "antigravity", threadId: passiveLiveThread, threadRunning: false },
  );
  assert.deepEqual(
    passiveColdCross.filter(it => it.role === "assistant").map(it => it.id),
    ["w0-final", "w1-final"],
    "冷重载时跨边界存活任务 sub-b 亦应折掉 Wave 1 等待进度 w1-prog",
  );

  // 6) 已结束轮次在 turnCompletedAtMs 前落定的无标记终答后紧跟晚于 turnCompletedAtMs 的尾随命令（复现 b8a496f9）不得丢失唯一主回复
  waveLifecycle.clearAllWaveWatermarksForTest();
  const postTurnToolTurn = {
    id: "agy-post-turn-tool",
    status: "completed",
    turnStartedAtMs: 100_000,
    turnCompletedAtMs: 220_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 100_000, content: [{ type: "text", text: "拆分提交" }] },
      { id: "c1", type: "commandExecution", command: "git commit", status: "completed", startedAtMs: 150_000, completedAtMs: 205_000 },
      { id: "m-prog", type: "agentMessage", status: "completed", sentAtMs: 180_000, text: "正在核对格式化" },
      {
        id: "m-final",
        type: "agentMessage",
        status: "completed",
        startedAtMs: 215_000,
        sentAtMs: 215_000,
        completedAtMs: 220_000,
        text: "已完成 5 个独立提交。",
      },
      { id: "c-late", type: "commandExecution", command: "Start-Process", status: "completed", startedAtMs: 222_900, completedAtMs: 222_900 },
    ],
  };
  const postTurnToolOut = viewProjectors.projectTurnsToTranscript([postTurnToolTurn], {
    backend: "antigravity",
    threadId: "agy-post-turn-tool-thread",
    threadRunning: false,
  });
  assert.deepEqual(
    postTurnToolOut.filter(it => it.role === "assistant").map(it => it.id),
    ["m-final"],
    "已结束轮次尾随晚于 turnCompletedAtMs 的命令不得吞没原轮终答 m-final",
  );

  // 7) 同轮前序局部 interrupted 等待进度在后续恢复产出正式答复时应折叠，不经 closedByDirectReply 误裂波
  waveLifecycle.clearAllWaveWatermarksForTest();
  const interruptedProgTurn = {
    id: "agy-interrupted-mid-prog",
    status: "completed",
    turnStartedAtMs: 10_000,
    turnCompletedAtMs: 90_000,
    items: [
      { id: "u1", type: "userMessage", sentAtMs: 10_000, content: [{ type: "text", text: "运行校验" }] },
      { id: "c1", type: "commandExecution", command: "npm test", status: "completed", startedAtMs: 15_000, completedAtMs: 60_000 },
      { id: "m-int", type: "agentMessage", status: "interrupted", startedAtMs: 30_000, sentAtMs: 30_000, text: "测试仍在跑…" },
      { id: "m-ok", type: "agentMessage", status: "completed", startedAtMs: 70_000, sentAtMs: 70_000, text: "测试全部通过。" },
    ],
  };
  const interruptedProgOut = viewProjectors.projectTurnsToTranscript([interruptedProgTurn], {
    backend: "antigravity",
    threadId: "agy-interrupted-mid-thread",
    threadRunning: false,
  });
  assert.equal(interruptedProgOut.filter(it => it.role === "activity" && it.activityShowSummary).length, 1);
  assert.deepEqual(
    interruptedProgOut.filter(it => it.role === "assistant").map(it => it.id),
    ["m-ok"],
    "同轮前序局部 interrupted 等待进度应折入单一过程组，仅保留最终答复 m-ok",
  );
});
