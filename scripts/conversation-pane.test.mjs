// 会话正文（Conversation 域）纯逻辑、协议联调与视觉规范契约回归测试：
// 对照基线 6072e9be6 补齐 conversation-pane / windowed-transcript / user-message-nav /
// goal-completed-event / antigravity-pending-steering / harness-ui-state 相关断言，
// 验证新 React 会话正文模型、engines/virtual/ 虚拟滚底锚点与 protocol/conversation/ 协同行为。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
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
const navStatusProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav-status.ts");
const goalState = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
const windowedProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/windowed-transcript.ts");
const sessionModelProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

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

test("AGENTS.md 远程会话发送与显示硬约束：路由判定、正文准入、原生接替去重与空快照保底", () => {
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

  // 3) 对账器：已确认消息不被空快照/迟到快照抹除；原生到达按稳定身份接替去重并保留附件；unknown 进 preservedReceipts 且禁自动重发
  const confirmedLocal = {
    id: "local-1",
    role: "user",
    text: "已确认直发正文",
    clientReceiptId: "rcpt-1",
    sendStatus: "confirmed",
    media: [{ id: "img-1", kind: "image", url: "/img/1.png", alt: "图1" }],
  };
  const unknownReceipt = {
    id: "local-unknown",
    role: "user",
    text: "结果未知草稿",
    clientReceiptId: "rcpt-unknown",
    sendStatus: "unknown",
    outcomeUnknown: true,
  };
  const stepEmpty = coreModel.reconcileTranscriptItems([confirmedLocal, unknownReceipt], []);
  assert.equal(stepEmpty.items.length, 1);
  assert.equal(stepEmpty.items[0].id, "local-1");
  assert.equal(stepEmpty.preservedReceipts.length, 1);
  assert.equal(stepEmpty.preservedReceipts[0].autoRetryAllowed, false);

  // 原生到达接替去重，保留附件不闪烁
  const nativeMsg = {
    id: "native-1",
    nativeId: "srv-msg-1",
    clientReceiptId: "rcpt-1",
    role: "user",
    text: "已确认直发正文",
    sendStatus: "native_received",
  };
  const stepNative = coreModel.reconcileTranscriptItems(stepEmpty.items, [nativeMsg]);
  assert.equal(stepNative.items.length, 1);
  assert.equal(stepNative.items[0].nativeId, "srv-msg-1");
  assert.equal(stepNative.items[0].media?.length, 1);
  assert.deepEqual(stepNative.replacedByNativeIds, ["local-1"]);

  // 仅 explicitRemovalIds 可移除已确认条目
  const stepRemoved = coreModel.reconcileTranscriptItems(stepNative.items, stepNative.items, { explicitRemovalIds: ["srv-msg-1"] });
  assert.equal(stepRemoved.items.length, 0);
  assert.equal(stepRemoved.removedIds.length, 1);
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

test("活动分组 420ms 最小停留、320ms 思考空窗防闪与 format.js 中文耗时唯一真源", () => {
  assert.equal(activityModel.ACTIVITY_DWELL_MS, 420);
  assert.equal(activityModel.THINKING_FALLBACK_DELAY_MS, 320);
  assert.equal(activityModel.ACTIVITY_CROSSFADE_MS, 180);
  assert.equal(activityModel.ACTIVITY_EXIT_MS, 140);
  assert.equal(activityModel.resolveActivityCrossfadeMs(true), 0);
  assert.equal(activityModel.resolveActivityCrossfadeMs(false), 180);

  // format.js 中文耗时验证（activity-state.js:116）
  assert.equal(formatMod.formatDurationMs(200, { precision: "seconds", minSeconds: 1, locale: "zh" }), "1秒");
  assert.equal(formatMod.formatDurationMs(215_000, { precision: "seconds", minSeconds: 1, locale: "zh" }), "3分35秒");
  assert.equal(formatMod.formatDurationMs(5_000, { precision: "seconds", minSeconds: 1 }), "5s");

  // 420ms 最小停留期内合并尾帧不跳闪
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
  assert.ok(r2.waitMs > 0);
  const flushed = activityModel.flushPendingActivityTransition(r2.nextState, 1500, false);
  assert.equal(flushed.action, "commit-crossfade");
  assert.equal(flushed.nextState.committed?.text, p2.text);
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

  // ARCH-R02 / ARCH-R22 错误转译：绝不暴露 not_found_or_unavailable，网络异常转中文，带数字 code 服务端中文原样保留
  const notFoundMsg = navStatusProto.formatNavJumpFailureMessage({ ok: false, reason: "not_found_or_unavailable" });
  assert.equal(notFoundMsg.includes("not_found_or_unavailable"), false);
  const netMsg = navStatusProto.formatNavJumpFailureMessage(new TypeError("Failed to fetch"));
  assert.equal(netMsg, "无法连接电脑端服务，请重试。");
  const syncingMsg = navStatusProto.formatNavJumpFailureMessage({ code: 503, errorCode: "sessionStoreSyncing", message: "会话存储正在同步，请稍后重试" });
  assert.equal(syncingMsg, "会话存储正在同步，请稍后重试");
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

  // 3) W-28：ElicitationFormCard 零原生 date / datetime-local，强制使用 DateTimePicker（去除注释后检验实际代码）
  const elicitationSrc = readSource(CONV_DIR, "ElicitationFormCard.tsx");
  const elicitationCode = elicitationSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(elicitationCode, /DateTimePicker/);
  assert.equal(/["']datetime-local["']/.test(elicitationCode), false, "严禁使用原生 datetime-local");
  assert.equal(/type=["']date["']/.test(elicitationCode), false, "严禁使用原生 input type=date");
  assert.equal(elicitationCode.includes("dangerouslySetInnerHTML"), false);

  // 4) OPT-023：QuestionDeckCard 与 QuestionDeckParts 均不得存在独立「取消自动推进」暂停按钮（去除注释后检验实际代码）
  for (const name of ["QuestionDeckCard.tsx", "QuestionDeckParts.tsx"]) {
    const src = readSource(CONV_DIR, name);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.equal(code.includes("cancel-auto-advance"), false, `${name} 禁止独立的取消自动推进暂停按钮`);
    assert.equal(code.includes("取消自动推进"), false, `${name} 禁止独立的取消自动推进暂停文案`);
  }

  // 5) ActivityGroup 与 TranscriptEventLine 直接复用 assets/harness/format.js，无手写格式化副本
  const activitySrc = readSource(CONV_DIR, "ActivityGroup.tsx");
  assert.match(activitySrc, /assets\/harness\/format\.js/);
  assert.match(activitySrc, /formatDurationMs/);
  const eventLineSrc = readSource(CONV_DIR, "TranscriptEventLine.tsx");
  assert.match(eventLineSrc, /assets\/harness\/format\.js/);

  // 6) ConversationPane 明确排除 Antigravity Fork，且全部会话正文组件零 dangerouslySetInnerHTML、零手写重复工具
  const convPaneSrc = readSource(CONV_DIR, "ConversationPane.tsx");
  assert.match(convPaneSrc, /pane\.backend === "codex"/);
  assert.match(convPaneSrc, /pane\.backend === "antigravity"/);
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
    const src = readSource(CONV_DIR, name);
    assert.equal(src.includes("dangerouslySetInnerHTML"), false, `${name} 不得包含 dangerouslySetInnerHTML`);
    assert.equal(
      /function formatDuration|function localFileReference|function formatByteSize/.test(src),
      false,
      `${name} 不得重复实现 format.js/file-reference.js`,
    );
  }

  // 7) 核对 engines/virtual 无重复 format.js / file-reference.js 实现，且无 dangerouslySetInnerHTML
  for (const name of ["VirtualizedTranscript.tsx", "scrollAnchor.ts", "VirtualizedSidebarList.tsx", "sidebarTree.ts"]) {
    const src = readSource(VIRTUAL_DIR, name);
    assert.equal(src.includes("dangerouslySetInnerHTML"), false, `${name} 不得包含 dangerouslySetInnerHTML`);
    assert.equal(
      /function formatDuration|function localFileReference|function formatByteSize/.test(src),
      false,
      `${name} 不得重复实现 format.js/file-reference.js`,
    );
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

test("UIP-0149 / UIP-0153~0156 / UIP-0294：菜单分支图标 13px、用户媒体条单行横向滚动与灯箱兜底对齐 v0.1.3 基线（含手机分支与 UIP-0157 保留）", () => {
  // UIP-0149：助手回复 ⋯ 更多菜单「分支到新聊天」图标 13px×13px
  const userLayersSrc = readSource(CONV_DIR, "UserMessageLayers.tsx");
  const forkEntryMatch = userLayersSrc.match(/id:\s*"fork-turn"[\s\S]*?onSelect:/);
  assert.ok(forkEntryMatch, "应能定位 UserMessageLayers.tsx 中的 fork-turn 菜单项");
  assert.match(forkEntryMatch[0], /<Icon\s+name="gitBranch"\s+size="13px"\s*\/>/, "分支图标须对齐基线 13px×13px（UIP-0149）");

  // UIP-0153 / UIP-0154 / UIP-0155：.user-attachments 单行横向滚动、主轴 flow-start 与横向裁剪
  const mediaLightboxSrc = readSource(CONV_DIR, "MediaLightbox.tsx");
  const stripTagMatch = mediaLightboxSrc.match(/<div[\s\S]*?data-role="message-media-strip"[\s\S]*?>/);
  assert.ok(stripTagMatch, "应能定位 .user-attachments 容器节点");
  assert.match(stripTagMatch[0], /\bflex-nowrap\b/, ".user-attachments 须恢复 flex-nowrap（UIP-0153）");
  assert.doesNotMatch(stripTagMatch[0], /\bflex-wrap\b/, ".user-attachments 不得使用 flex-wrap（UIP-0153）");
  assert.match(stripTagMatch[0], /\bjustify-start\b/, ".user-attachments 须恢复 justify-start（UIP-0154）");
  assert.doesNotMatch(stripTagMatch[0], /\bjustify-end\b/, ".user-attachments 不得使用 justify-end（UIP-0154）");
  assert.match(stripTagMatch[0], /\boverflow-x-auto\b/, ".user-attachments 须恢复 overflow-x-auto（UIP-0155）");
  assert.match(stripTagMatch[0], /\boverflow-y-hidden\b/, ".user-attachments 须恢复 overflow-y-hidden（UIP-0155）");
  assert.match(stripTagMatch[0], /\boverscroll-x-contain\b/, ".user-attachments 须保留 overscroll-x-contain");
  assert.match(mediaLightboxSrc, /transition-opacity hover:opacity-90/, "UIP-0157 保留项：缩略图悬停透明度过渡不得被回退");
  assert.match(mediaLightboxSrc, /message-video-name[\s\S]*?max-\[760px\]:px-1\.5/, "手机端 <=760px 视频卡片文件名左右内边距须收紧为 6px（style.css:2418）");

  // UIP-0154：ConversationMessageRow 不得向 MessageMediaStrip 传入 justify-end 覆盖主轴对齐
  const rowSrc = readSource(CONV_DIR, "ConversationMessageRow.tsx");
  const mediaStripCall = rowSrc.match(/<MessageMediaStrip[\s\S]*?\/>/);
  assert.ok(mediaStripCall, "应能定位 ConversationMessageRow.tsx 中的 MessageMediaStrip 调用");
  assert.doesNotMatch(mediaStripCall[0], /justify-end/, "ConversationMessageRow 不得传 justify-end 覆盖 .user-attachments 的 flow-start（UIP-0154）");

  // UIP-0156 / UIP-0294：SharedImageLightbox 保留三处基线兜底，不提前以「图片预览」覆盖无 alt 时的「图片」与「附件」
  const sharedLightboxSrc = readSource(MEDIA_DIR, "SharedImageLightbox.tsx");
  assert.doesNotMatch(sharedLightboxSrc, /alt\s*=\s*"图片预览"/, "SharedImageLightbox 参数不得把 alt 默认写死为「图片预览」");
  assert.match(sharedLightboxSrc, /aria-label=\{normalizedAlt \|\| "图片预览"\}/);
  assert.match(sharedLightboxSrc, /const displayAlt = normalizedAlt \|\| "图片";/);
  assert.match(sharedLightboxSrc, /\$\{captionPrefix\}：\$\{normalizedAlt \|\| "附件"\}/);
});
