import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadHarnessCss, loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { formatExactTokenCount, formatQuotaResetCompact, formatQuotaResetDetailed, formatTokenCount, maskAccountEmail } from "../assets/harness/format.js";

const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationModel.ts");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const protocolComposerRules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
const protocolMetrics = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
const protocolSendRules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/session-send-rules.ts");
const protocolQueueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
const protocolGoalState = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");

const {
  ACTIVITY_CROSSFADE_MS,
  ACTIVITY_DWELL_MS,
  APPROVAL_DOCK_COLLAPSED_HEIGHT_PX,
  APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX,
  COMPOSER_SEND_BUTTON_SIZE_PX,
  MODEL_SELECT_MENU_WIDTH_PX,
  NEW_CHAT_DRAFT_KEY,
  PERMISSION_MODES_BY_BACKEND,
  QUESTION_AUTO_ADVANCE_MS,
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_LABELS,
  THINKING_FALLBACK_DELAY_MS,
  USER_MSG_NAV_FLASH_MS,
  USER_MSG_NAV_GROUP_SIZE,
  USER_MSG_NAV_HOVER_DELAY_MS,
  USER_MSG_NAV_MIN_COUNT,
  USER_MSG_NAV_MIN_GUTTER_PX,
  adaptDraftForInstanceSwitch,
  adaptDraftForProjectSwitch,
  applyInlineTriggerReplacement,
  buildEscapedMenuSuppressionEntry,
  buildInitialElicitationDraft,
  buildWithdrawnQueuedDraft,
  canReorderQueuedMessages,
  canStartQuestionAutoAdvance,
  cancelQuestionAutoAdvance,
  collapseTranscriptRetryErrorItems,
  computeActivityDisplayTransition,
  computeQuestionAutoAdvanceProgress,
  computeRetryChainState,
  createConversationPaneIdentity,
  createDraftPersistenceAdapter,
  createInitialActivityDisplayState,
  createNewChatDraftSlot,
  createQuestionStepState,
  decideSendDisposition,
  detectSkillReadInfo,
  evaluateEscapedMenuSuppression,
  extractCommandText,
  extractEditableQuotesFromMessage,
  extractToolResultParts,
  extractUserMessageNavEntries,
  filterFileMentionCandidates,
  filterSlashAutocompleteItems,
  findFirstUnansweredRequiredIndex,
  flushPendingActivityTransition,
  formatBackgroundCommandLabel,
  formatReasoningEffortLabel,
  formatTokenUsageSummary,
  genericToolPresentation,
  getDesktopLocalInputsBridge,
  groupUserMessageNavEntries,
  isApprovalDockComposerCompact,
  isBuiltinToolStep,
  isGenericToolFailed,
  isPaneEventStale,
  isRetryableTurnError,
  moveQueuedMessageByDelta,
  moveQueuedMessageByIndex,
  pairElicitationFields,
  parseElicitationSchemaFields,
  parseTurnError,
  pickDesktopLocalInputs,
  readAtQuery,
  readSlashQuery,
  rebindConversationPane,
  reconcileTranscriptItems,
  resolveActiveDockLayer,
  resolveActivityCrossfadeMs,
  resolveApprovalDockCollapsedHeightPx,
  resolveCompactionBannerState,
  resolveComposerReasoningEffortOptions,
  resolveIntegrationToolName,
  resolvePaneCapabilities,
  sanitizeQuestionIntro,
  shouldShowOptimisticMessageInTranscript,
  shouldShowUserMessageNavRail,
  shouldSuppressReadReport,
  splitErrorLinkedSegments,
  stepQuestionIndex,
  summarizeActivitySteps,
  transitionApprovalDockMode,
  validateElicitationDraft,
  validatePastedImages,
} = model;

/* ---------- 1. 多实例会话内核与 bindingEpoch 隔离 ---------- */

test("多实例会话内核：main / side / subagent 能力边界、subagent 强制只读与 bindingEpoch 防串台", () => {
  const mainPane = createConversationPaneIdentity({
    paneId: "main-1",
    paneKind: "main",
    threadId: "thread-a",
    backend: "codex",
  });
  assert.equal(mainPane.bindingEpoch, 1);
  assert.equal(mainPane.capabilities.canSend, true);
  assert.equal(mainPane.capabilities.canApprove, true);
  assert.equal(mainPane.capabilities.canEditMessages, true);
  // 对齐 6072e9be6 permissions.js:182：缺省未声明 sessionPermissions 时不误显权限按钮，显式声明时主面板开放、侧边/subagent 强锁隐藏
  assert.equal(mainPane.capabilities.canSwitchPermissionMode, false);
  const mainPaneWithPerms = createConversationPaneIdentity({
    paneId: "main-2",
    paneKind: "main",
    threadId: "thread-a",
    backend: "codex",
    capabilityOverrides: { canSwitchPermissionMode: true },
  });
  assert.equal(mainPaneWithPerms.capabilities.canSwitchPermissionMode, true);
  assert.equal(mainPane.capabilities.readOnly, false);

  const sidePane = createConversationPaneIdentity({
    paneId: "side-1",
    paneKind: "side",
    threadId: "thread-side-1",
    backend: "claude",
  });
  assert.equal(sidePane.capabilities.canSend, true);
  assert.equal(sidePane.capabilities.canApprove, true);
  // 侧边会话按规范隐藏权限选择且禁用目标/定时
  assert.equal(sidePane.capabilities.canSwitchPermissionMode, false);
  assert.equal(sidePane.capabilities.canUseGoalAndSchedule, false);

  // subagent 即使被外部尝试覆写放开写权限，也必须强制锁定为只读
  const subagentCaps = resolvePaneCapabilities("subagent", {
    canSend: true,
    canApprove: true,
    canEditMessages: true,
    canSwitchModel: true,
    canSwitchPermissionMode: true,
    readOnly: false,
  });
  assert.equal(subagentCaps.readOnly, true);
  assert.equal(subagentCaps.canSend, false);
  assert.equal(subagentCaps.canApprove, false);
  assert.equal(subagentCaps.canEditMessages, false);
  assert.equal(subagentCaps.canSwitchModel, false);
  assert.equal(subagentCaps.canSwitchPermissionMode, false);
  assert.equal(subagentCaps.canQuote, true);

  // main 动态重绑新线程后递增 bindingEpoch，旧代次或旧线程事件必须被判定为过期
  const reboundMain = rebindConversationPane(mainPane, "thread-b");
  assert.equal(reboundMain.threadId, "thread-b");
  assert.equal(reboundMain.bindingEpoch, 2);
  assert.equal(isPaneEventStale(reboundMain, 1), true, "旧 bindingEpoch 回调必须判定为过期");
  assert.equal(isPaneEventStale(reboundMain, 2, "thread-a"), true, "同 epoch 但旧 threadId 必须判定为过期");
  assert.equal(isPaneEventStale(reboundMain, 2, "thread-b"), false);
  assert.equal(isPaneEventStale(reboundMain, Number.NaN), true);

  // side 与 subagent 硬绑定初始线程，禁止跨线程重绑串台
  assert.throws(() => rebindConversationPane(sidePane, "thread-other"), /硬绑定线程/);
  const refreshedSide = rebindConversationPane(sidePane, "thread-side-1", { forceBumpEpoch: true });
  assert.equal(refreshedSide.bindingEpoch, 2);
  assert.equal(isPaneEventStale(refreshedSide, 1, "thread-side-1"), true);
});

/* ---------- 2. 远程会话发送直发 vs 入队约束（AGENTS.md） ---------- */

test("decideSendDisposition：仅确认运行中且非本次启动占位时入队，空闲/未知/旧队列残留一律直发", () => {
  // 1) 明确确认会话正在执行且无自身启动占位 -> 入队
  assert.equal(
    decideSendDisposition({
      confirmedRunning: true,
      pendingLaunchToken: null,
      hasStaleQueueOnly: false,
    }),
    "enqueue",
  );

  // 2) 异步准备后核对状态：若观测到的运行态就是本次发送自身的启动占位 -> 直发，绝不误入队
  assert.equal(
    decideSendDisposition({
      confirmedRunning: true,
      pendingLaunchToken: "launch-self-001",
      hasStaleQueueOnly: false,
    }),
    "direct",
  );
  assert.equal(
    decideSendDisposition({
      confirmedRunning: true,
      pendingLaunchToken: "launch-self-001",
      activeLaunchToken: "launch-self-001",
      hasStaleQueueOnly: true,
    }),
    "direct",
  );

  // 3) 存在另一条不同的真实活跃任务令牌 -> 入队
  assert.equal(
    decideSendDisposition({
      confirmedRunning: true,
      pendingLaunchToken: "launch-self-002",
      activeLaunchToken: "launch-other-001",
      hasStaleQueueOnly: false,
    }),
    "enqueue",
  );

  // 4) 空闲、未知状态或仅有旧队列残留 -> 一律直发
  assert.equal(decideSendDisposition({ confirmedRunning: false, pendingLaunchToken: null, hasStaleQueueOnly: true }), "direct");
  assert.equal(decideSendDisposition({ confirmedRunning: "unknown", pendingLaunchToken: null, hasStaleQueueOnly: true }), "direct");
  assert.equal(decideSendDisposition({ confirmedRunning: null, pendingLaunchToken: null, hasStaleQueueOnly: true }), "direct");
  assert.equal(decideSendDisposition({ confirmedRunning: undefined, pendingLaunchToken: null, hasStaleQueueOnly: true }), "direct");
});

/* ---------- 3. 严禁提前插入正文约束（AGENTS.md） ---------- */

test("shouldShowOptimisticMessageInTranscript：sending / guiding / queued / unknown / failed 严禁提前入正文", () => {
  for (const blockedStatus of ["idle", "sending", "guiding", "queued", "unknown", "failed", "", null, undefined]) {
    assert.equal(shouldShowOptimisticMessageInTranscript(blockedStatus), false, `${String(blockedStatus)} 不得提前插入正文`);
  }
  assert.equal(shouldShowOptimisticMessageInTranscript("confirmed"), true);
  assert.equal(shouldShowOptimisticMessageInTranscript("native_received"), true);
});

/* ---------- 4. 已确认消息防消失、原生接替去重与未知回执保留 ---------- */

test("reconcileTranscriptItems：已确认消息不因空快照/迟到快照消失，原生到达稳定接替去重，未知回执不冒充成功也不自动重发", () => {
  const confirmedLocal = {
    id: "remote-confirmed:c-101",
    role: "user",
    text: "帮我检查构建脚本",
    clientReceiptId: "c-101",
    sendStatus: "confirmed",
    attachments: [{ id: "att-1", kind: "image", name: "screen.png" }],
    fileMentions: [{ path: "scripts/build.ps1" }],
  };
  const prevReply = {
    id: "native-a-100",
    nativeId: "native-a-100",
    role: "assistant",
    text: "上一轮回复",
    sendStatus: "native_received",
  };
  const unknownReceipt = {
    id: "remote-pending:c-unknown",
    role: "user",
    text: "断网时发送的未知消息",
    clientReceiptId: "c-unknown",
    sendStatus: "unknown",
    outcomeUnknown: true,
    autoRetryAllowed: true, // 对账器必须强制归零为 false
  };

  // 场景 A：迟到空快照（或空队列）到达 -> 已确认消息与原消息不得消失，未知回执留在 preservedReceipts 且严禁自动重发
  const afterEmptySnapshot = reconcileTranscriptItems([prevReply, confirmedLocal, unknownReceipt], []);
  assert.deepEqual(
    afterEmptySnapshot.items.map(i => i.id),
    ["native-a-100", "remote-confirmed:c-101"],
  );
  assert.equal(afterEmptySnapshot.preservedReceipts.length, 1);
  assert.equal(afterEmptySnapshot.preservedReceipts[0].clientReceiptId, "c-unknown");
  assert.equal(afterEmptySnapshot.preservedReceipts[0].outcomeUnknown, true);
  assert.equal(afterEmptySnapshot.preservedReceipts[0].autoRetryAllowed, false, "结果未知回执严禁自动重发");

  // 场景 B：快照里混入 sending / guiding / queued 乐观项 -> 严禁进入正文
  const afterOptimisticSnapshot = reconcileTranscriptItems(
    [prevReply, confirmedLocal],
    [
      prevReply,
      { id: "opt-sending", role: "user", text: "发送中", sendStatus: "sending" },
      { id: "opt-guiding", role: "user", text: "引导中", sendStatus: "guiding" },
      { id: "opt-queued", role: "user", text: "排队中", sendStatus: "queued" },
    ],
  );
  assert.deepEqual(
    afterOptimisticSnapshot.items.map(i => i.id),
    ["native-a-100", "remote-confirmed:c-101"],
  );

  // 场景 C：原生消息到达并携带相同 clientReceiptId -> 接替临时 confirmed 投影并去重，同时保留原有附件与 @file
  const nativeArrival = {
    id: "native-u-101",
    nativeId: "native-u-101",
    clientReceiptId: "c-101",
    role: "user",
    text: "帮我检查构建脚本",
    sendStatus: "native_received",
  };
  const afterNative = reconcileTranscriptItems([prevReply, confirmedLocal], [prevReply, nativeArrival]);
  assert.equal(afterNative.items.length, 2, "原生消息接替后必须去重，不能出现重复气泡");
  assert.equal(afterNative.items[1].id, "native-u-101");
  assert.equal(afterNative.items[1].sendStatus, "native_received");
  assert.equal(afterNative.items[1].attachments?.length, 1, "接替时保留原已确认附件防闪烁");
  assert.equal(afterNative.items[1].fileMentions?.[0]?.path, "scripts/build.ps1");
  assert.deepEqual(afterNative.replacedByNativeIds, ["remote-confirmed:c-101"]);

  // 场景 D：只有 explicitRemovalIds（编辑回退 / 删除）可以移除已确认条目
  const afterExplicitRemove = reconcileTranscriptItems(afterNative.items, afterNative.items, {
    explicitRemovalIds: ["native-u-101"],
  });
  assert.deepEqual(
    afterExplicitRemove.items.map(i => i.id),
    ["native-a-100"],
  );
  assert.deepEqual(afterExplicitRemove.removedIds, ["native-u-101"]);
});

/* ---------- 5. 过程摘要 / 活动分组流式平滑（420ms / 320ms / 180ms） ---------- */

test("过程摘要流式平滑：420ms dwell 尾帧合并、320ms 空窗思考回退、180ms 淡换与 reducedMotion 归零", () => {
  assert.equal(ACTIVITY_DWELL_MS, 420);
  assert.equal(THINKING_FALLBACK_DELAY_MS, 320);
  assert.equal(ACTIVITY_CROSSFADE_MS, 180);
  assert.equal(resolveActivityCrossfadeMs(false), 180);
  assert.equal(resolveActivityCrossfadeMs(true), 0);

  // 首帧零延迟落定（对齐基线 v0.1.3 activity-state.js:204-206：command/fileChange/webSearch 运行态固定展示动作语义文案）
  const step1 = summarizeActivitySteps([{ id: "s1", kind: "command", title: "运行测试", status: "running" }], true);
  const t0 = computeActivityDisplayTransition({
    current: createInitialActivityDisplayState(),
    target: step1,
    nowMs: 1000,
  });
  assert.equal(t0.action, "commit-immediate");
  assert.equal(t0.waitMs, 0);
  assert.equal(t0.nextState.committed?.text, "正在运行命令");

  // 100ms 后快速切到 step2，随后 200ms 时又切到 step3 -> 均未满 420ms，尾帧合并仅保留 step3
  const step2 = summarizeActivitySteps([{ id: "s2", kind: "fileChange", title: "修改模型", status: "running" }], true);
  const t1 = computeActivityDisplayTransition({ current: t0.nextState, target: step2, nowMs: 1100 });
  assert.equal(t1.action, "schedule-wait");
  assert.equal(t1.waitMs, 320);
  assert.equal(t1.nextState.committed?.text, "正在运行命令");
  assert.equal(t1.nextState.pending?.text, "正在修改文件");

  const step3 = summarizeActivitySteps([{ id: "s3", kind: "webSearch", title: "查询规范", status: "running" }], true);
  const t2 = computeActivityDisplayTransition({ current: t1.nextState, target: step3, nowMs: 1200 });
  assert.equal(t2.action, "schedule-wait");
  assert.equal(t2.waitMs, 220);
  assert.equal(t2.nextState.pending?.text, "正在搜索网页", "停留期内尾帧合并，不排队重播 step2");

  // 到期冲刷后以 180ms crossfade 切换至 step3
  const flushed = flushPendingActivityTransition(t2.nextState, 1420, false);
  assert.equal(flushed.action, "commit-crossfade");
  assert.equal(flushed.crossfadeMs, 180);
  assert.equal(flushed.nextState.committed?.text, "正在搜索网页");

  // 工具完成进入空窗兜底「正在思考」：即便距上次提交已超过 420ms，仍须至少等待 320ms 吸收短间隙
  const idleGap = summarizeActivitySteps([{ id: "s3", kind: "webSearch", title: "查询规范", status: "completed" }], true);
  assert.equal(idleGap.kind, "idle-gap-thinking");
  assert.equal(idleGap.text, "正在思考");
  const tGap1 = computeActivityDisplayTransition({ current: flushed.nextState, target: idleGap, nowMs: 2000, gapKey: "gap-s3" });
  assert.equal(tGap1.action, "schedule-wait");
  assert.equal(tGap1.waitMs, 320);

  // 同空窗期间 150ms 后重复触发重渲染：沿用原 idleGapSinceMs，剩余 170ms 不饿死
  const tGap2 = computeActivityDisplayTransition({ current: tGap1.nextState, target: idleGap, nowMs: 2150, gapKey: "gap-s3" });
  assert.equal(tGap2.action, "schedule-wait");
  assert.equal(tGap2.waitMs, 170);

  // 同条思考项流式追加：直通原地更新且不重置 committedAtMs
  const reasonA = summarizeActivitySteps([{ id: "r1", kind: "reasoning", title: "分析第一部分", status: "running" }], true);
  const tReason1 = computeActivityDisplayTransition({ current: createInitialActivityDisplayState(), target: reasonA, nowMs: 3000 });
  const reasonB = summarizeActivitySteps([{ id: "r1", kind: "reasoning", title: "分析第一部分并校验边界", status: "running" }], true);
  const tReason2 = computeActivityDisplayTransition({ current: tReason1.nextState, target: reasonB, nowMs: 3080 });
  assert.equal(tReason2.action, "commit-inline");
  assert.equal(tReason2.crossfadeMs, 0);
  assert.equal(tReason2.nextState.committedAtMs, 3000, "同条思考追加必须保留起始停留时间戳");

  // reducedMotion / 终态 / 审批暂停 / 切后台均零延迟收敛
  const summaryDone = summarizeActivitySteps([{ id: "r1", kind: "reasoning", title: "分析完成", status: "completed" }], false);
  const tReduced = computeActivityDisplayTransition({ current: tReason2.nextState, target: step2, nowMs: 3100, reducedMotion: true });
  assert.equal(tReduced.action, "commit-immediate");
  assert.equal(tReduced.waitMs, 0);
  assert.equal(tReduced.crossfadeMs, 0);

  const tFinished = computeActivityDisplayTransition({ current: tReason2.nextState, target: summaryDone, nowMs: 3100 });
  assert.equal(tFinished.waitMs, 0);
  assert.equal(tFinished.nextState.committed?.active, false);

  const tApprovalPaused = computeActivityDisplayTransition({ current: tReason2.nextState, target: step2, nowMs: 3100, pausedForApproval: true });
  assert.equal(tApprovalPaused.waitMs, 0);
  assert.equal(tApprovalPaused.crossfadeMs, 0);
});

/* ---------- 6. 审批 / 提问三态停靠与叠层零增高 ---------- */

test("ApprovalDock：三态流转、38px 胶囊高度、提问覆盖审批零增高与 3 秒自动推进倒计时", () => {
  assert.equal(APPROVAL_DOCK_COLLAPSED_HEIGHT_PX, 38);
  assert.equal(APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX, 34);
  assert.equal(QUESTION_AUTO_ADVANCE_MS, 3000);

  // 三态切换与 manual-collapse 锁保护
  assert.equal(transitionApprovalDockMode("card", "composer-focus"), "composer-focus");
  assert.equal(resolveApprovalDockCollapsedHeightPx("composer-focus"), 38);
  assert.equal(isApprovalDockComposerCompact("card", true), true);
  assert.equal(isApprovalDockComposerCompact("composer-focus", true), false);
  assert.equal(transitionApprovalDockMode("composer-focus", "composer-blur-outside"), "card");
  assert.equal(transitionApprovalDockMode("composer-focus", "escape"), "card");
  assert.equal(transitionApprovalDockMode("composer-focus", "composer-submitted"), "card");

  // 手动折叠锁定后，聚焦输入、点击外部、按 Esc 与提交均不误弹回，仅 expand 恢复
  assert.equal(transitionApprovalDockMode("card", "manual-collapse"), "manual-collapse");
  assert.equal(resolveApprovalDockCollapsedHeightPx("manual-collapse"), 38);
  assert.equal(transitionApprovalDockMode("manual-collapse", "composer-focus"), "manual-collapse");
  assert.equal(transitionApprovalDockMode("manual-collapse", "composer-blur-outside"), "manual-collapse");
  assert.equal(transitionApprovalDockMode("manual-collapse", "escape"), "manual-collapse");
  assert.equal(transitionApprovalDockMode("manual-collapse", "composer-submitted"), "manual-collapse");
  assert.equal(transitionApprovalDockMode("manual-collapse", "expand"), "card");

  // 同时存在审批队列与提问卡片时，提问卡片覆盖展示且不叠加额外高度
  const approvals = [{ id: "ap-1", kind: "command", title: "运行构建命令", command: "npm run build" }];
  const questions = [
    {
      id: "q-1",
      intro: "The agent has a question.",
      questions: [
        { id: "f1", prompt: "选择目标环境", required: true, options: [{ id: "dev", label: "开发环境" }] },
        { id: "f2", prompt: "确认执行方式", required: true, options: [{ id: "auto", label: "自动执行" }] },
      ],
    },
  ];
  const resolved = resolveActiveDockLayer(approvals, questions);
  assert.equal(resolved.layer, "question");
  assert.equal(resolved.activeQuestion?.id, "q-1");
  assert.equal(resolved.activeApproval, null);
  assert.equal(resolved.backgroundApprovalCount, 1);
  assert.equal(resolved.overlaysWithoutExtraHeight, true);
  assert.equal(sanitizeQuestionIntro("The agent has a question."), "", "必须过滤 AGY 通用英文占位导语");
  assert.equal(sanitizeQuestionIntro("请确认以下两项配置"), "请确认以下两项配置");

  // 多问题 3 秒自动推进与取消
  let qState = createQuestionStepState(2);
  assert.equal(canStartQuestionAutoAdvance(qState, true), true);
  assert.equal(canStartQuestionAutoAdvance(qState, false), false);
  qState = { ...qState, answers: { f1: ["dev"] }, autoAdvanceStartedAtMs: 5000 };

  const mid = computeQuestionAutoAdvanceProgress(qState, 6200);
  assert.equal(mid.active, true);
  assert.equal(mid.remainingMs, 1800);
  assert.equal(mid.remainingSeconds, 2);
  assert.equal(mid.shouldAdvance, false);

  const due = computeQuestionAutoAdvanceProgress(qState, 8000);
  assert.equal(due.shouldAdvance, true);
  assert.equal(due.nextIndex, 1);

  const cancelled = cancelQuestionAutoAdvance(qState);
  assert.equal(computeQuestionAutoAdvanceProgress(cancelled, 8500).active, false);

  // 末题禁止自动推进，且能定位未答必填题索引
  const lastStep = stepQuestionIndex(qState, 1);
  assert.equal(canStartQuestionAutoAdvance(lastStep, true), false);
  assert.equal(findFirstUnansweredRequiredIndex(questions[0].questions, { f1: ["dev"] }, {}), 1);
  assert.equal(findFirstUnansweredRequiredIndex(questions[0].questions, { f1: ["dev"], f2: ["auto"] }, {}), -1);
});

/* ---------- 7. $new 单草稿槽跨项目/跨实例切换与模型/思考深度裁剪 ---------- */

test("$new 单草稿槽：跨项目与跨实例保留正文、芯片与目标/定时标记，并按实例能力自动裁剪模型与思考深度", () => {
  assert.equal(NEW_CHAT_DRAFT_KEY, "$new");
  assert.equal(REASONING_EFFORT_FIELD_LABEL, "思考深度");
  assert.equal(formatReasoningEffortLabel("low"), REASONING_EFFORT_LABELS.low);
  assert.equal(formatReasoningEffortLabel("medium"), "中");
  assert.equal(formatReasoningEffortLabel("high"), "高");
  assert.equal(formatReasoningEffortLabel("xhigh"), REASONING_EFFORT_LABELS.xhigh);

  const initialDraft = createNewChatDraftSlot({
    projectId: "proj-alpha",
    instanceId: "agy:local",
    backend: "antigravity",
    text: "请结合引用分析这段构建逻辑",
    fileMentions: [{ path: "src/index.ts", projectId: "proj-alpha", projectName: "Alpha" }],
    skills: [
      { name: "shared-skill", path: "/skills/shared/SKILL.md", backend: "antigravity" },
      { name: "alpha-only", path: "/proj-alpha/.skills/alpha/SKILL.md", backend: "antigravity" },
    ],
    inlineQuotes: [{ id: "iq-1", kind: "code", text: "const x = 1;" }],
    goalMode: true,
    scheduledAtMs: 1_800_000_000_000,
    modelId: "gemini-4-neon",
    reasoningEffort: "xhigh",
    permissionMode: "auto",
  });

  // 跨项目切换：保持单一 $new 槽位，保留正文/@file/行内引用/目标/定时，不在新项目的 skill 灰态降级不删除
  const afterProjectSwitch = adaptDraftForProjectSwitch(initialDraft, "proj-beta", {
    availableSkillPaths: ["/skills/shared/SKILL.md"],
    availableSkillNames: ["shared-skill"],
  });
  assert.equal(afterProjectSwitch.slotKey, "$new");
  assert.equal(afterProjectSwitch.projectId, "proj-beta");
  assert.equal(afterProjectSwitch.text, initialDraft.text);
  assert.equal(afterProjectSwitch.fileMentions[0]?.projectId, "proj-alpha");
  assert.equal(afterProjectSwitch.inlineQuotes[0]?.id, "iq-1");
  assert.equal(afterProjectSwitch.goalMode, true);
  assert.equal(afterProjectSwitch.scheduledAtMs, 1_800_000_000_000);
  assert.equal(afterProjectSwitch.skills[0]?.unresolved, false);
  assert.equal(afterProjectSwitch.skills[1]?.unresolved, true);
  assert.equal(afterProjectSwitch.skills[1]?.path, "");

  // 跨实例切换：切至仅支持 Gemini 4 Carbon（最高 high、无 minimal）的实例 -> 自动裁剪模型与思考深度
  const afterInstanceSwitch = adaptDraftForInstanceSwitch(afterProjectSwitch, {
    instanceId: "agy:carbon-wsl",
    backend: "antigravity",
    models: [{ id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh"] }],
    defaultModelId: "gemini-4-carbon",
    supportedPermissionModes: ["default", "accept-edits"],
    defaultPermissionMode: "default",
  });
  assert.equal(afterInstanceSwitch.slotKey, "$new");
  assert.equal(afterInstanceSwitch.text, initialDraft.text);
  assert.equal(afterInstanceSwitch.fileMentions.length, 1);
  assert.equal(afterInstanceSwitch.inlineQuotes.length, 1);
  assert.equal(afterInstanceSwitch.skills.length, 2);
  assert.equal(afterInstanceSwitch.goalMode, true);
  assert.equal(afterInstanceSwitch.scheduledAtMs, 1_800_000_000_000);
  assert.equal(afterInstanceSwitch.modelId, "gemini-4-carbon");
  assert.equal(afterInstanceSwitch.reasoningEffort, "high", "Gemini 4 Carbon 必须将 xhigh 自动裁剪为 high");
  assert.equal(afterInstanceSwitch.permissionMode, "default");

  // Gemini 4 Carbon 输入区思考深度选项严禁暴露 minimal 或 xhigh
  const carbonEfforts = resolveComposerReasoningEffortOptions({
    id: "gemini-4-carbon",
    supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh"],
  });
  assert.deepEqual(
    carbonEfforts.map(item => item.value),
    ["low", "medium", "high"],
  );

  // Gemini 4 Neon 保留 xhigh 且不暴露 minimal
  const neonEfforts = resolveComposerReasoningEffortOptions({
    id: "gemini-4-neon",
    supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh"],
  });
  assert.deepEqual(
    neonEfforts.map(item => item.value),
    ["low", "medium", "high", "xhigh"],
  );

  // Token 用量与墙钟速度格式化
  const usage = formatTokenUsageSummary({
    contextUsedTokens: 64_000,
    contextWindowTokens: 200_000,
    outputTokens: 600,
    wallClockDurationMs: 10_000,
  });
  assert.equal(usage.percentUsed, 32);
  assert.equal(usage.compactLabel, "32%");
  assert.equal(usage.speedLabel, "60.0 tok/s");

  // 输入区尺寸常量核对
  assert.equal(COMPOSER_SEND_BUTTON_SIZE_PX, 28);
  assert.equal(MODEL_SELECT_MENU_WIDTH_PX, 320);
  assert.ok(
    PERMISSION_MODES_BY_BACKEND.antigravity.every(item => item.value !== "plan"),
    "Antigravity 已移除 plan 模式",
  );
});

/* ---------- 8. 源码合规守卫（禁 OPT-016 / OPT-020 / Codex App 桥接 / 禁用术语 / dangerouslySetInnerHTML） ---------- */

test("源码合规守卫：核心对话目录满足全部规范与零违规边界", () => {
  const convDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation");
  const files = readdirSync(convDir).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));

  for (const requiredFile of ["conversationModel.ts", "ActivityGroup.tsx", "ApprovalDock.tsx", "PromptComposer.tsx", "ConversationPane.tsx", "index.ts"]) {
    assert.ok(files.includes(requiredFile), `缺少必备交付文件：${requiredFile}`);
  }

  const combinedSource = files.map(name => readFileSync(path.join(convDir, name), "utf8")).join("\n");
  const codeOnly = combinedSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  // 1. 严禁出现 dangerouslySetInnerHTML
  assert.equal(combinedSource.includes("dangerouslySetInnerHTML"), false, "严禁使用 dangerouslySetInnerHTML");

  // 2. 严禁出现 OPT-016（会话内容搜索）与 OPT-020（权限弹窗 UI）
  for (const forbidden of ["OPT-016", "OPT-020", "会话内容搜索", "会话搜索", "权限弹窗"]) {
    assert.equal(codeOnly.includes(forbidden), false, `严禁包含范围外功能标识：${forbidden}`);
  }

  // 3. 严禁任何 Codex App 桥接逻辑
  for (const forbiddenBridge of ["cdpBridge", "desktopOwner", "followerIpc", "codexAppBridge", "injectRenderer", "window.codexApp"]) {
    assert.equal(codeOnly.includes(forbiddenBridge), false, `严禁包含 Codex App 桥接代码：${forbiddenBridge}`);
  }

  // 4. 严禁使用禁用旧术语，统一使用「思考深度」
  for (const forbiddenTerm of ["推理等级", "思考等级", "思路深度"]) {
    assert.equal(combinedSource.includes(forbiddenTerm), false, `严禁使用禁用旧术语：${forbiddenTerm}`);
  }

  // 5. 核对核心组件与规范结构契约
  const paneSource = readFileSync(path.join(convDir, "ConversationPane.tsx"), "utf8");
  const dockSource = readFileSync(path.join(convDir, "ApprovalDock.tsx"), "utf8");
  const composerSource = readFileSync(path.join(convDir, "PromptComposer.tsx"), "utf8");
  const activitySource = readFileSync(path.join(convDir, "ActivityGroup.tsx"), "utf8");

  assert.match(paneSource, /VirtualizedTranscript/, "ConversationPane 必须集成 VirtualizedTranscript");
  assert.match(paneSource, /MarkdownView/, "ConversationPane 必须集成 MarkdownView");
  assert.match(paneSource, /ContextMenu/, "ConversationPane 必须集成消息右键 ContextMenu");
  assert.match(paneSource, /composer-dock-stage/, "底部停靠区必须挂载在文档流 .composer-dock-stage 内");
  assert.match(paneSource, /编辑并从此处重发/, "消息右键菜单必须包含用户消息编辑重发入口");
  assert.match(paneSource, /引用所选内容/, "消息右键菜单必须包含引用所选内容入口");
  assert.match(paneSource, /复制全文/, "消息右键菜单必须包含复制全文入口");

  assert.match(dockSource, /h-\[38px\]/, "ApprovalDock 折叠胶囊条必须固定高 38px");
  assert.match(dockSource, /h-\[34px\]/, "ApprovalDock 移动端操作条必须固定高 34px");
  assert.match(dockSource, /MobileScreen/, "ApprovalDock 移动端必须集成 @elves/ui MobileScreen 底部操作板");
  assert.match(dockSource, /approval-split-button/, "ApprovalDock PC 端必须提供 Split Button 审批");
  assert.equal(/className=[^\n]*\babsolute\b[^\n]*approval-card/.test(dockSource), false, "ApprovalDock 卡片严禁绝对定位遮挡上方正文");

  assert.match(composerSource, /createPromptEditor/, "PromptComposer 必须提供 ProseMirror 桥接适配器");
  assert.match(composerSource, /h-7 w-7[\s\S]*rounded-full|w-7 h-7[\s\S]*rounded-full/, "发送/停止按钮必须为固定 28px 圆形");
  // T-D8 真 Bug 守卫：发送/停止按钮必须保持原中性色（bg-primary-bg text-primary-fg），绝不受自定义按钮颜色 bg-button-bg 影响
  assert.match(composerSource, /bg-primary-bg text-primary-fg/, "T-D8：发送/停止按钮必须使用中性主色 bg-primary-bg text-primary-fg");
  assert.match(composerSource, /hover:enabled:bg-primary-hover/, "T-D8：发送/停止按钮悬停必须使用 --primary-hover");
  assert.match(composerSource, /active:enabled:bg-primary-active/, "T-D8：发送/停止按钮按下必须使用 --primary-active");
  assert.equal(composerSource.includes("bg-button-bg"), false, "T-D8：发送/停止按钮严禁使用受自定义按钮颜色影响的 bg-button-bg");
  assert.equal(composerSource.includes("bg-danger-solid"), false, "T-D8：停止按钮须保留中性色，严禁错用 bg-danger-solid");
  assert.match(composerSource, /syncComposerAutocompleteAria/, "W-30：PromptComposer 必须维护编辑器 aria-activedescendant 与 aria-controls");
  assert.match(composerSource, /<ComposerAddMenuButton/, "PromptComposer 必须挂载恢复后的 + 菜单");
  assert.match(composerSource, /<ComposerModelEffortMenu/, "PromptComposer 必须挂载合并后的模型+思考深度弹层");
  assert.match(composerSource, /<ContextUsageRingButton/, "PromptComposer 必须挂载上下文占用圆环");
  assert.match(composerSource, /<ComposerFooterBar/, "PromptComposer 必须挂载外置底栏（Token 统计 + 320px 额度条）");

  const toolbarMenusSource = readFileSync(path.join(convDir, "ComposerToolbarMenus.tsx"), "utf8");
  const footerBarSource = readFileSync(path.join(convDir, "ComposerFooterBar.tsx"), "utf8");
  const bannersSource = readFileSync(path.join(convDir, "ComposerBanners.tsx"), "utf8");
  const autocompleteSource = readFileSync(path.join(convDir, "ComposerAutocompleteMenu.tsx"), "utf8");
  const queueSource = readFileSync(path.join(convDir, "QueueSection.tsx"), "utf8");

  // W-17 守卫：模型+思考深度合并弹层采用 menuWidth: "model"（250～350px 自适应），严禁写死 menuWidth={320}
  assert.equal(composerSource.includes("menuWidth={320}"), false, "W-17：PromptComposer 严禁写死固定 menuWidth={320}");
  assert.equal(toolbarMenusSource.includes("menuWidth={320}"), false, "W-17：ComposerToolbarMenus 严禁写死固定 menuWidth={320}");
  assert.match(toolbarMenusSource, /menuWidth:\s*"model"/, 'W-17：模型弹层必须采用 menuWidth: "model"（250～350px 自适应）');
  assert.match(toolbarMenusSource, /shouldShowMenuSearch\("auto"/, '模型弹层必须开启 searchMode="auto"（>=9 项锁存搜索）');
  assert.match(
    toolbarMenusSource,
    /modelsHaveBelowDescription[\s\S]*filteredModels\.some[\s\S]*data-slot="menu-description-spacer"[\s\S]*h-\[1\.5em\]/,
    "模型菜单仅在当前展示列表存在第二行项时启用 1.5em 空行占位，全单行时保持垂直居中",
  );
  for (const [label, relPath] of [
    ["Select", "packages/elves-ui/src/primitives/Select.tsx"],
    ["PopoverMenu", "packages/elves-ui/src/primitives/PopoverMenu.tsx"],
    ["ModelVisibilityPicker", "apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx"],
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(src, /data-slot="menu-description-spacer"[\s\S]*h-\[1\.5em\]/, `${label} 同组存在下方描述时，无第二行项须保留第一行位置并将第二行留空`);
  }
  assert.match(toolbarMenusSource, /menuWidth=\{300\}/, "+ 菜单须保持 300px 宽度规范");
  assert.match(
    toolbarMenusSource,
    /label:\s*"定时发送"[\s\S]*label:\s*"压缩"[\s\S]*label:\s*"目标"[\s\S]*label:\s*"文件和文件夹"[\s\S]*label:\s*"图片"/,
    "+ 菜单须保持 5 项固定顺序",
  );
  assert.match(toolbarMenusSource, /descriptionPlacement:\s*"inline"/, "+ 菜单前三项须使用同行说明");

  // 外置底栏与上下文环守卫
  assert.match(footerBarSource, /CONTEXT_RING_HOVER_DELAY_MS\s*=\s*300/, "上下文占用圆环 hover 气泡必须至少延迟 300ms");
  assert.match(footerBarSource, /conic-gradient/, "上下文占用圆环必须使用 conic-gradient 环形进度展示");
  assert.match(footerBarSource, /w-\[320px\]/, "外置 Claude/AGY 额度详情弹层总宽固定 320px");
  assert.match(footerBarSource, /maskAccountEmail/, "外置额度条与弹层必须默认脱敏账号邮箱");
  assert.match(footerBarSource, /PopoverContent/, "外置底栏必须提供 Token 用量与额度详情 Popover");

  // W-31 守卫：新建项目 Select 传 searchLabelOnly + 置顶「不在项目中工作」+ 外部占用标题「已在另一个应用中打开」
  assert.match(bannersSource, /searchLabelOnly/, "W-31：新建会话项目选择必须开启 searchLabelOnly");
  assert.match(bannersSource, /pinned:\s*"footer"/, 'W-31：「不在项目中工作」必须传入 pinned: "footer" 固定在菜单底部带分割线');
  assert.match(bannersSource, /excludeFromSearchThreshold:\s*true/, "W-31：「不在项目中工作」不得计入 9 项自动搜索阈值");
  assert.match(bannersSource, /searchPlaceholder="搜索项目名称"/, "W-31：项目搜索占位文案须对齐「搜索项目名称」");
  assert.match(bannersSource, /已在另一个应用中打开/, "外部占用锁提示标题须为「已在另一个应用中打开」");

  // W-30 / W-33 守卫：补全菜单外层兜底滚动 + 稳定选项 id
  assert.match(autocompleteSource, /overflow-y-auto/, "W-33：补全浮层外层须支持 overflow-y-auto 极端低视口滚动");
  assert.equal(/role="listbox"[\s\S]{0,360}overflow-hidden/.test(autocompleteSource), false, "W-33：补全浮层外层禁止 overflow-hidden 阻断滚动");
  assert.match(autocompleteSource, /id=\{optionId\}/, "W-30：补全菜单每个选项须分配稳定 id");

  // 队列视图守卫：双附件同行 + 指针拖拽 + 手动暂停重试 + 更多菜单 + 移除 queue-edit-ended
  assert.match(queueSource, /POINTER_DRAG_THRESHOLD_PX\s*=\s*4/, "队列鼠标拖拽阈值须为 4px");
  assert.match(queueSource, /TOUCH_LONG_PRESS_MS\s*=\s*240/, "队列触屏手柄长按拖拽须为 240ms");
  assert.match(queueSource, /label:\s*"暂停消息"[\s\S]*label:[^\n]*"删除消息"/, "队列更多菜单须包含「暂停消息」与「删除消息」且暂停在删除上方");
  const queueCodeOnly = queueSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.equal(queueCodeOnly.includes("排队消息已在其他操作中完成"), false, "队列区代码严禁残留已废弃的 queue-edit-ended 文案");

  assert.match(activitySource, /computeActivityDisplayTransition/, "ActivityGroup 必须接入 420ms/320ms/180ms 纯状态机");

  // 6. R1-A 回归核对：真实 ProseMirror 桥接模块、placeholder 移出挂载依赖、完整文档签名判重、用户引用条与幽灵交叉淡出
  assert.ok(files.includes("prosemirrorPromptBridge.ts"), "必须提供真实 prosemirrorPromptBridge.ts 封装");
  const bridgeSource = readFileSync(path.join(convDir, "prosemirrorPromptBridge.ts"), "utf8");
  const bridgeCodeOnly = bridgeSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(bridgeSource, /prosemirror-prompt\.js/, "prosemirrorPromptBridge 必须指向外部 /features/composer/prosemirror-prompt.js");
  assert.doesNotMatch(
    bridgeCodeOnly,
    /^\s*import\s+[^;]*?prosemirror-prompt\.js/m,
    "R2-A P0-2：严禁静态 import prosemirror-prompt.js 导致重复打包与双 ProseMirror 实例分裂",
  );
  assert.match(bridgeSource, /import\(\s*\/\*\s*@vite-ignore\s*\*\/\s*runtimeSpecifier\s*\)/, "必须通过外部动态 ESM 按需加载宿主同一份模块缓存");
  assert.doesNotMatch(
    bridgeCodeOnly,
    /^export\s+const\s+createProseMirrorPromptEditor\b[^\n]*=\s*createProseMirrorPromptBridge\(/m,
    "严禁模块顶层立即执行 createProseMirrorPromptBridge()",
  );
  assert.match(bridgeSource, /mountProseMirrorPrompt/, "prosemirrorPromptBridge 必须调用 mountProseMirrorPrompt");
  assert.match(bridgeSource, /buildDocFromParts/, "prosemirrorPromptBridge 必须调用 buildDocFromParts");
  assert.match(bridgeSource, /extractStateFromDoc/, "prosemirrorPromptBridge 必须调用 extractStateFromDoc");
  assert.match(bridgeSource, /insertPmFileMentionAtCaret/, "prosemirrorPromptBridge 必须接入 insertPmFileMentionAtCaret");
  assert.match(bridgeSource, /insertPmSkillAtSlash/, "prosemirrorPromptBridge 必须接入 insertPmSkillAtSlash");
  assert.match(bridgeSource, /insertPmInlineQuoteAtCaret/, "prosemirrorPromptBridge 必须接入 insertPmInlineQuoteAtCaret");
  assert.match(bridgeSource, /removePmInlineQuoteById/, "prosemirrorPromptBridge 必须接入 removePmInlineQuoteById");
  assert.match(bridgeSource, /controller\.view\.focus\(\)/, "prosemirrorPromptBridge 必须暴露 view.focus()");

  const indexSource = readFileSync(path.join(convDir, "index.ts"), "utf8");
  assert.match(indexSource, /createProseMirrorPromptBridge/, "conversation/index.ts 必须导出 createProseMirrorPromptBridge");
  assert.match(indexSource, /createProseMirrorPromptEditor/, "conversation/index.ts 必须导出 createProseMirrorPromptEditor");

  assert.doesNotMatch(
    composerSource,
    /\[createPromptEditor,\s*backend,\s*capabilities\.readOnly,\s*capabilities\.canUseSkills,\s*placeholder\]/,
    "PromptComposer 挂载 effect 严禁依赖 placeholder 导致重建编辑器",
  );
  assert.match(composerSource, /host\.dataset\.placeholder\s*=\s*placeholder/, "placeholder 变更必须就地更新 dataset.placeholder");
  assert.match(composerSource, /serializePromptDocSignature/, "内部回流判重必须比对含芯片的完整文档签名");

  const staticQuotesSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/StaticUserQuotesBar.tsx"), "utf8");
  assert.match(paneSource, /<StaticUserQuotesBar/, "ConversationPane 用户消息行必须渲染 StaticUserQuotesBar 静态引用条");
  assert.match(staticQuotesSrc, /data-role="message-quotes-strip"/, "StaticUserQuotesBar 必须渲染 item.quotes 静态引用条");
  assert.match(activitySource, /fading:\s*false/, "ActivityGroup 离场幽灵首帧必须以 opacity-100（fading: false）挂载");
  assert.match(activitySource, /fading:\s*true/, "ActivityGroup 离场幽灵须在下一 rAF 切至 opacity-0（fading: true）");
});

test("R1-A 回归：prosemirrorPromptBridge 真实构建与提取 ProseMirror 文档及芯片签名判重", async () => {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  const prevLocalStorage = globalThis.localStorage;
  const prevMatchMedia = globalThis.matchMedia;
  const noopStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  if (typeof globalThis.document === "undefined") {
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => null,
        append() {},
        addEventListener() {},
        removeEventListener() {},
      }),
      documentElement: { dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} } },
      body: { classList: { toggle() {}, add() {}, remove() {} } },
    };
  }
  if (typeof globalThis.localStorage === "undefined") {
    globalThis.localStorage = noopStorage;
  }
  if (typeof globalThis.matchMedia === "undefined") {
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  }
  if (typeof globalThis.window === "undefined") {
    globalThis.window = {
      location: { origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
      localStorage: noopStorage,
      matchMedia: globalThis.matchMedia,
      addEventListener() {},
      removeEventListener() {},
      navigator: { userAgent: "" },
    };
  }

  try {
    const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts");
    const { buildProseMirrorDoc, normalizeExtractedSnapshot, createProseMirrorPromptBridge, createProseMirrorPromptEditor } = bridgeMod;
    const pmPromptMod = await import(new URL("../assets/harness/features/composer/prosemirror-prompt.js", import.meta.url).href);

    assert.equal(typeof createProseMirrorPromptBridge, "function");
    assert.equal(typeof createProseMirrorPromptEditor, "function");

    const doc = buildProseMirrorDoc(
      {
        text: "帮我检查这段实现",
        skills: [{ name: "review", path: "/skills/review/SKILL.md", displayName: "代码审查" }],
        fileMentions: [{ path: "src/app.ts", projectId: "proj-1" }],
        inlineQuotes: [{ id: "iq-1", kind: "code", text: "const x = 1;" }],
        hasGoal: true,
        scheduledAtMs: null,
      },
      pmPromptMod,
    );
    const extracted = normalizeExtractedSnapshot(pmPromptMod.extractStateFromDoc(doc));
    assert.equal(extracted.text, "帮我检查这段实现");
    assert.equal(extracted.hasGoal, true);
    assert.equal(extracted.skills.length, 1);
    assert.equal(extracted.skills[0]?.name, "review");
    assert.equal(extracted.fileMentions.length, 1);
    assert.equal(extracted.fileMentions[0]?.path, "src/app.ts");
    assert.equal(extracted.inlineQuotes.length, 1);
    assert.equal(extracted.inlineQuotes[0]?.text, "const x = 1;");

    // R2-A P0-2：验证异步加载期间 destroy() 防竞态，绝不向已销毁节点挂载孤儿 EditorView
    let resolveDelayedMod;
    let mountCalls = 0;
    const fakeModule = {
      mountProseMirrorPrompt: () => {
        mountCalls += 1;
        return {
          view: { state: { doc: {}, selection: { from: 0, to: 0, empty: true } }, isDestroyed: false, focus() {}, destroy() {} },
          getDisabled: () => false,
          setDisabled() {},
          syncEditable() {},
          resetState() {},
          undo: () => false,
          redo: () => false,
          closeHistoryGroup() {},
          destroy() {},
        };
      },
      buildDocFromParts: () => ({}),
      extractStateFromDoc: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null }),
      insertPmSkillAtSlash: () => null,
      insertPmFileMentionAtCaret: () => null,
      insertPmInlineQuoteAtCaret: () => null,
      removePmInlineQuoteById: () => false,
    };
    const delayedBridge = createProseMirrorPromptBridge(
      () =>
        new Promise(resolve => {
          resolveDelayedMod = resolve;
        }),
    );
    const fakeEl = { dataset: {}, addEventListener() {}, removeEventListener() {}, blur() {} };
    const handle = delayedBridge.createPromptEditor({
      element: fakeEl,
      placeholder: "输入测试",
      readOnly: false,
      disabled: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      initialSnapshot: { text: "初始草稿", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      onDocChanged() {},
    });
    assert.equal(handle.getSnapshot?.().text, "初始草稿");
    handle.destroy();
    resolveDelayedMod(fakeModule);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(mountCalls, 0, "异步加载完成前若已 destroy()，绝不可挂载孤儿 ProseMirror 实例");

    // 验证同步注入模块立即可用且共享同一模块对象
    const syncBridge = createProseMirrorPromptBridge(fakeModule);
    const syncHandle = syncBridge.createPromptEditor({
      element: fakeEl,
      placeholder: "同步测试",
      readOnly: false,
      disabled: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      onDocChanged() {},
    });
    assert.equal(mountCalls, 1);
    syncHandle.destroy();

    // 验证构建产物 conversation-*.js 体积受控（已完整纳入 35 个 React 对话与输入区模块，< 300 KiB）且彻底脱离 ProseMirror 内联
    const chunksDir = path.join(REPO_ROOT, "assets/harness/app/chunks");
    if (existsSync(chunksDir)) {
      const convChunk = readdirSync(chunksDir).find(name => /^conversation-[^.]+\.js$/.test(name));
      assert.ok(convChunk, "应存在构建产物 conversation-*.js 分包");
      const convBytes = statSync(path.join(chunksDir, convChunk)).size;
      assert.ok(convBytes < 300 * 1024, `conversation 分包体积应受控且脱离 ProseMirror 内联（预期 < 300 KiB），实测 ${(convBytes / 1024).toFixed(1)} KiB`);
      const convCode = readFileSync(path.join(chunksDir, convChunk), "utf8");
      assert.equal(convCode.includes("prosemirror-history"), false, "conversation 分包不得静态内联 prosemirror-history");
      assert.equal(convCode.includes("EditorView"), false, "conversation 分包不得静态内联 ProseMirror EditorView");
      assert.equal(convCode.includes("promptSchema"), false, "conversation 分包不得静态内联 ProseMirror promptSchema");
    }
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevMatchMedia === undefined) delete globalThis.matchMedia;
    else globalThis.matchMedia = prevMatchMedia;
  }
});

/* ---------- 9. Wave 4 补齐：排队排序/引导/撤回恢复、行内编辑引用脱壳与 DETACHED 抑制已读 ---------- */

test("Wave 4 排队消息区：拖拽与 Alt+↑/↓ 排序、引导态禁排、撤回草稿锚点保留", () => {
  const queued = [
    { id: "q-1", prompt: "第一条", status: "queued" },
    { id: "q-2", prompt: "第二条", status: "queued", quotes: [{ id: "qt-1", kind: "message", text: "引用内容" }] },
    { id: "q-3", prompt: "第三条", status: "queued" },
  ];

  assert.equal(canReorderQueuedMessages(queued, { backend: "codex" }), true);
  assert.equal(canReorderQueuedMessages(queued, { backend: "claude", supportsRemoteQueue: false }), false);
  assert.equal(canReorderQueuedMessages([queued[0]], { backend: "codex" }), false);
  assert.equal(
    canReorderQueuedMessages([queued[0], { ...queued[1], status: "steering" }], { backend: "codex" }),
    false,
    "存在 steering 引导中消息时应禁止排序",
  );

  // 拖拽索引重排
  const dragged = moveQueuedMessageByIndex(queued, 2, 0);
  assert.deepEqual(
    dragged.map(item => item.id),
    ["q-3", "q-1", "q-2"],
  );

  // Alt+↑ / Alt+↓ 键盘重排
  const movedUp = moveQueuedMessageByDelta(queued, "q-2", -1);
  assert.equal(movedUp.changed, true);
  assert.equal(movedUp.nextIndex, 0);
  assert.deepEqual(
    movedUp.items.map(item => item.id),
    ["q-2", "q-1", "q-3"],
  );
  const stuckTop = moveQueuedMessageByDelta(queued, "q-1", -1);
  assert.equal(stuckTop.changed, false);

  // 撤回编辑草稿保留后续 queueInsertBeforeIds 锚点，便于重发插回原位
  const withdrawn = buildWithdrawnQueuedDraft(queued[1], queued);
  assert.equal(withdrawn.text, "第二条");
  assert.deepEqual(withdrawn.queueInsertBeforeIds, ["q-3"]);
  assert.equal(withdrawn.quotes.length, 1);
});

test("Wave 4 行内编辑引用脱壳与 DETACHED 窗口抑制自动已读", () => {
  // DETACHED 定位中间历史或只读面板必须显式抑制自动已读上报
  assert.equal(shouldSuppressReadReport({ windowMode: "live_tail", isReadOnly: false }), false);
  assert.equal(shouldSuppressReadReport({ windowMode: "detached", isReadOnly: false }), true);
  assert.equal(shouldSuppressReadReport({ windowMode: "live_tail", isReadOnly: true }), true);

  // 行内编辑脱壳：剥离尾部附加本地文件列表、脱壳 blockquote 引用块与行内引用，还原纯净待编辑正文
  const messageWithWrappedQuote = {
    id: "u-edit-1",
    role: "user",
    text: '> [AI] 第一行引用\n> 第二行引用\n\n请基于上述引用修改\n\n附加的本地文件和文件夹：\n"src/app.ts"',
    quotes: [{ id: "q-top", kind: "message", role: "assistant", text: "", rawLineRange: [0, 2] }],
  };
  const extracted = extractEditableQuotesFromMessage(messageWithWrappedQuote);
  assert.equal(extracted.topQuotes.length, 1);
  assert.equal(extracted.topQuotes[0].text, "第一行引用\n第二行引用");
  assert.equal(extracted.promptText.includes("附加的本地文件和文件夹"), false, "应自动剥离尾部附加本地文件块");
  assert.equal(extracted.promptText, "请基于上述引用修改");
});

/* ---------- 10. Wave 4 补齐：统一无边框双级语义错误、重试链收敛与上下文压缩状态机 ---------- */

test("Wave 4 错误语义与重试链：双级无灰错误、3 层解包、AGY/424 过滤与 Codex 重试链收敛", () => {
  // 429 限流 -> warning 语义且可重试；末尾独立 URL 标记为 tail-link 独占换行
  const rateLimit = parseTurnError({
    message: '{"error":{"message":"Rate limit exceeded. See https://status.example.com/limits","status":429}}',
    httpStatusCode: 429,
  });
  assert.equal(rateLimit.tone, "warning");
  assert.equal(rateLimit.displayCode, "429");
  assert.equal(isRetryableTurnError({ httpStatusCode: 429 }, rateLimit), true);
  const segs = splitErrorLinkedSegments(rateLimit.message);
  assert.equal(segs.at(-1)?.type, "tail-link");
  assert.equal(segs.at(-1)?.href, "https://status.example.com/limits");

  // 常规失败 -> danger 语义（零中性灰），424/localFallback/AGY 负码不作为上游 HTTP 状态码展示
  const agyError = parseTurnError({ message: "上游返回异常", code: -32001 });
  assert.equal(agyError.tone, "danger");
  assert.equal(agyError.displayCode, "");
  const fallback424 = parseTurnError({ message: "本地降级失败", httpStatusCode: 424, localFallback: true });
  assert.equal(fallback424.tone, "danger");
  assert.equal(fallback424.displayCode, "");

  // Codex 重试链收敛：隐藏前置可重试失败空续轮错误，汇总折叠计数到末轮错误
  const retryTurns = [
    { id: "turn-1", status: "failed", error: { message: "429 Too Many Requests", httpStatusCode: 429 }, items: [{ role: "user" }, { role: "error" }] },
    { id: "turn-2", status: "failed", error: { message: "429 Too Many Requests", httpStatusCode: 429 }, items: [{ role: "error" }] },
    { id: "turn-3", status: "failed", error: { message: "503 Service Unavailable", httpStatusCode: 503 }, items: [{ role: "error" }] },
  ];
  const chain = computeRetryChainState(retryTurns, "codex");
  assert.equal(chain.suppressedErrorTurnIds.has("turn-1"), true);
  assert.equal(chain.suppressedErrorTurnIds.has("turn-2"), true);
  assert.equal(chain.hiddenTurnIds.has("turn-2"), true);
  assert.equal(chain.suppressedErrorTurnIds.has("turn-3"), false);

  const collapsed = collapseTranscriptRetryErrorItems(
    [
      { id: "u-1", role: "user", turnId: "turn-1", text: "hi" },
      { id: "e-1", role: "error", turnId: "turn-1", errorPayload: { message: "429 Too Many Requests", httpStatusCode: 429 } },
      { id: "e-2", role: "error", turnId: "turn-2", errorPayload: { message: "503 Overloaded", httpStatusCode: 503 } },
    ],
    "codex",
  );
  assert.equal(collapsed.suppressedErrorItemIds.has("e-1"), true);
  assert.equal(collapsed.latestErrorItemId, "e-2");
  assert.equal(collapsed.collapsedCount, 1);

  // 上下文压缩状态机：running / unknown / deviceMismatch
  const runningBanner = resolveCompactionBannerState({ state: "running" });
  assert.equal(runningBanner.visible, true);
  assert.equal(runningBanner.tone, "info");
  assert.equal(runningBanner.showManualUnlock, false);
  const unknownBanner = resolveCompactionBannerState({ state: "unknown", receiptId: "rcpt-c1" });
  assert.equal(unknownBanner.visible, true);
  assert.equal(unknownBanner.tone, "warning");
  assert.equal(unknownBanner.showCheckReceipt, true);
  assert.equal(unknownBanner.showManualUnlock, true);
});

/* ---------- 11. Wave 4 补齐：MCP Elicitation JSON Schema 动态表单校验与顶层优先级 ---------- */

test("Wave 4 MCP Elicitation：JSON Schema 声明式解析、默认值保留 false/0、字段校验与覆盖审批层", () => {
  const schema = {
    type: "object",
    required: ["env", "retries", "email"],
    properties: {
      env: { type: "string", title: "目标环境", enum: ["staging", "prod"], enumNames: ["预发", "生产"] },
      env_other: { type: "string", title: "Other" },
      retries: { type: "integer", title: "重试次数", minimum: 0, maximum: 5, default: 0 },
      dryRun: { type: "boolean", title: "仅演练", default: false },
      email: { type: "string", title: "通知邮箱", format: "email" },
      tags: { type: "array", title: "标签", items: { type: "string", enum: ["api", "ui", "db"] }, minItems: 1, maxItems: 2 },
    },
  };

  const fields = parseElicitationSchemaFields(schema);
  assert.equal(fields.length, 6);
  const paired = pairElicitationFields(fields);
  const envPair = paired.find(entry => entry.question.id === "env");
  assert.equal(envPair?.otherQuestion?.id, "env_other", "应自动配对 AGY 紧邻 *_other 字段");

  // 默认值严格保留 0 与 false（绝不自动选中无默认值字段）
  const initialDraft = buildInitialElicitationDraft(fields);
  assert.equal(initialDraft.get("retries"), 0);
  assert.equal(initialDraft.get("dryRun"), false);
  assert.equal(initialDraft.has("env"), false);

  // 非法输入触发校验错误
  const badResult = validateElicitationDraft(fields, { env: "staging", retries: "3.5", email: "not-an-email", tags: ["api", "ui", "db"] });
  assert.equal(badResult.ok, false);
  assert.ok(badResult.errors.retries, "integer 拒绝小数");
  assert.ok(badResult.errors.email, "email format 拒绝非法邮箱");
  assert.ok(badResult.errors.tags, "multiSelect 超过 maxItems 应报错");

  // 合法输入输出纯字典（防 __proto__ 污染）且将数字转为 number
  const okResult = validateElicitationDraft(fields, { env: "prod", retries: "2", dryRun: false, email: "ops@example.com", tags: ["api"] });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.content.retries, 2);
  assert.equal(okResult.content.dryRun, false);
  assert.deepEqual(okResult.content.tags, ["api"]);

  // 停靠层优先级：Question > Elicitation > Approval，Elicitation 同样覆盖审批不增高
  const dockWithElicitation = resolveActiveDockLayer(
    [{ id: "appr-1", kind: "command", title: "执行命令" }],
    [],
    null,
    null,
    [{ id: "elic-1", title: "MCP 参数确认", requestedSchema: schema }],
    null,
  );
  assert.equal(dockWithElicitation.layer, "elicitation");
  assert.equal(dockWithElicitation.activeElicitation?.id, "elic-1");
  assert.equal(dockWithElicitation.backgroundApprovalCount, 1);
  assert.equal(dockWithElicitation.overlaysWithoutExtraHeight, true);
});

/* ---------- 12. Wave 4 补齐：OPT-012 左侧用户消息导览分组阈值 ---------- */

test("Wave 4 OPT-012 左侧导览刻度栏：>=4 条且留白 >=48px 显隐阈值、排除未确认项与 64 项分组", () => {
  assert.equal(USER_MSG_NAV_MIN_COUNT, 4);
  assert.equal(USER_MSG_NAV_MIN_GUTTER_PX, 48);
  assert.equal(USER_MSG_NAV_GROUP_SIZE, 64);
  assert.equal(USER_MSG_NAV_HOVER_DELAY_MS, 300);
  assert.equal(USER_MSG_NAV_FLASH_MS, 1400);

  assert.equal(shouldShowUserMessageNavRail(3, 80, { isDesktopMain: true }), false);
  assert.equal(shouldShowUserMessageNavRail(4, 47, { isDesktopMain: true }), false);
  assert.equal(shouldShowUserMessageNavRail(4, 48, { isDesktopMain: true }), true);
  assert.equal(shouldShowUserMessageNavRail(10, 120, { isDesktopMain: false }), false);

  // 构造 70 条已确认用户消息 + 2 条未确认消息，验证过滤与 64 项分组
  const items = [];
  for (let i = 1; i <= 70; i += 1) {
    items.push({ id: `u-${i}`, turnId: `t-${i}`, role: "user", text: `第 ${i} 条用户提问`, sendStatus: "confirmed" });
    items.push({ id: `a-${i}`, turnId: `t-${i}`, role: "assistant", text: `第 ${i} 条回答` });
  }
  items.push({ id: "u-sending", role: "user", text: "发送中", sendStatus: "sending" });
  items.push({ id: "u-unknown", role: "user", text: "未知", outcomeUnknown: true });

  const entries = extractUserMessageNavEntries(items);
  assert.equal(entries.length, 70, "必须排除 sending 与 outcomeUnknown 未确认项");
  assert.equal(entries[0].ordinal, 1);
  assert.equal(entries[0].replyPreview, "第 1 条回答");

  const groups = groupUserMessageNavEntries(entries);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, "1–64");
  assert.equal(groups[0].entries.length, 64);
  assert.equal(groups[1].label, "65–70");
  assert.equal(groups[1].entries.length, 6);
});

/* ---------- 13. Wave 4 补齐：桌面 __ELVES_LOCAL_INPUTS__ 桥接降级与粘贴图片校验 ---------- */

test("Wave 4 本地输入桥接：严格按 pickStaged -> pickAny -> pick(false) 降级并校验剪贴板图片", async () => {
  // 1. 优先 pickStaged()
  const stagedBridge = {
    pickStaged: async () => [{ kind: "staged-image", name: "shot.png", mime: "image/png", size: 1024, staged: { stagedId: "st-1", stagingToken: "tk-1" } }],
    pickAny: async () => [],
    pick: async () => [],
    paste: async () => [],
  };
  const r1 = await pickDesktopLocalInputs(stagedBridge);
  assert.equal(r1.ok, true);
  assert.equal(r1.methodUsed, "pickStaged");
  assert.equal(r1.attachments[0].kind, "staged-image");
  assert.equal(r1.notice, undefined);

  // 2. 次选 pickAny()
  const anyBridge = {
    pickAny: async () => [{ kind: "folder", name: "docs", path: "E:/repo/docs" }],
    pick: async () => [],
    paste: async () => [],
  };
  const r2 = await pickDesktopLocalInputs(anyBridge);
  assert.equal(r2.methodUsed, "pickAny");
  assert.equal(r2.attachments[0].kind, "folder");

  // 3. 兜底 pick(false) 附带旧客户端降级提示
  const legacyBridge = {
    pick: async () => [{ kind: "file", name: "notes.txt", path: "E:/repo/notes.txt" }],
    paste: async () => [],
  };
  const r3 = await pickDesktopLocalInputs(legacyBridge);
  assert.equal(r3.methodUsed, "pick(false)");
  assert.ok(r3.notice && r3.notice.includes("更新 Elves"), "回退 pick(false) 时应提供旧版降级提示");

  // 校验 window.__ELVES_LOCAL_INPUTS__ 探测
  assert.equal(getDesktopLocalInputsBridge({ __ELVES_LOCAL_INPUTS__: legacyBridge }), legacyBridge);
  assert.equal(getDesktopLocalInputsBridge({}), null);

  // 粘贴图片校验：接受白名单 PNG，拒绝超限 6 MiB 与非图片 MIME
  const pasteCheck = validatePastedImages(
    [
      { name: "ok.png", type: "image/png", size: 2048 },
      { name: "huge.png", type: "image/png", size: 6 * 1024 * 1024 },
      { name: "bad.svg", type: "image/svg+xml", size: 1024 },
    ],
    0,
  );
  assert.deepEqual(pasteCheck.acceptedIndices, [0]);
  assert.equal(pasteCheck.rejectedReasons.length, 2);
});

/* ---------- 14. Wave 4 补齐：/ 与 @ 补全、Esc 防复弹抑制与草稿持久化 ---------- */

test("Wave 4 补全菜单与草稿持久化：句中 / 触发、邮箱防误触、Esc 抑制与 $new 单槽持久化", async () => {
  // 已有文字后仍可原位触发 /
  const midSlash = readSlashQuery("帮我排查 /root", "帮我排查 /root".length);
  assert.ok(midSlash);
  assert.equal(midSlash.trigger, "/");
  assert.equal(midSlash.query, "root");
  assert.equal(midSlash.start, 5);

  // @ 邮箱不误触，空格后 @ 触发
  assert.equal(readAtQuery("contact user@example.com", "contact user@example.com".length), null);
  const atQuery = readAtQuery("查看 @src/app", "查看 @src/app".length);
  assert.ok(atQuery);
  assert.equal(atQuery.query, "src/app");

  // Esc 抑制：同前缀保持抑制，退格破坏前缀或切换作用域后解除
  const escaped = buildEscapedMenuSuppressionEntry(midSlash, "帮我排查 /root", "codex");
  assert.equal(evaluateEscapedMenuSuppression(escaped, "/", midSlash, "帮我排查 /root", "codex").blocked, true);
  const shorter = readSlashQuery("帮我排查 /roo", "帮我排查 /roo".length);
  assert.equal(evaluateEscapedMenuSuppression(escaped, "/", shorter, "帮我排查 /roo", "codex").blocked, false);
  assert.equal(evaluateEscapedMenuSuppression(escaped, "/", midSlash, "帮我排查 /root", "claude").blocked, false);

  // 过滤与原位替换
  const filteredSlash = filterSlashAutocompleteItems(
    [
      { id: "s1", kind: "skill", name: "root-cause", displayName: "根因分析", description: "排查定位根因" },
      { id: "c1", kind: "command", name: "compact", description: "压缩上下文" },
    ],
    "root",
  );
  assert.equal(filteredSlash.skills.length, 1);
  assert.equal(filteredSlash.commands.length, 0);

  const filteredFiles = filterFileMentionCandidates([{ path: "src/app.ts" }, { path: "docs/readme.md" }], "app");
  assert.equal(filteredFiles.length, 1);

  const replaced = applyInlineTriggerReplacement("帮我排查 /root 异常", midSlash, "");
  assert.equal(replaced.nextText, "帮我排查  异常");

  // 草稿持久化适配器：$new:proj-a 与 $new:proj-b 强制归并至单一 $new 槽，并支持失败输入恢复 CRUD
  const memStore = new Map();
  const adapter = createDraftPersistenceAdapter({
    get: k => memStore.get(k) ?? null,
    set: (k, v) => {
      memStore.set(k, v);
    },
    remove: k => {
      memStore.delete(k);
    },
  });
  assert.equal(adapter.resolveDraftKey(null), NEW_CHAT_DRAFT_KEY);
  assert.equal(adapter.resolveDraftKey("$new:proj-a"), NEW_CHAT_DRAFT_KEY);

  await adapter.saveDraft("scope-1", "$new:proj-a", {
    text: "跨项目保留的新建草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  const loadedAcrossProject = await adapter.loadDraft("scope-1", "$new:proj-b");
  assert.equal(loadedAcrossProject?.text, "跨项目保留的新建草稿");

  await adapter.saveFailedRecovery({
    id: "rec-1",
    scope: "scope-1",
    key: "thread-9",
    reason: "网络超时",
    text: "失败后保留的输入",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
  });
  assert.equal((await adapter.listFailedRecoveries("scope-1", "thread-9")).length, 1);
  await adapter.removeFailedRecovery("scope-1", "rec-1");
  assert.equal((await adapter.listFailedRecoveries("scope-1", "thread-9")).length, 0);
});

/* ---------- 15. Wave 4 源码级 Tailwind v4 / 零静态 ProseMirror / 规模门禁守卫 ---------- */

test("Wave 4 源码守卫：workspace/conversation 全目录零 text-[var(--、零静态 ProseMirror 与单文件 <=750 行", () => {
  const convDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation");
  const files = readdirSync(convDir).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));

  for (const required of [
    "MessageItemViews.tsx",
    "MediaLightbox.tsx",
    "MessageEditInline.tsx",
    "QueueSection.tsx",
    "ElicitationFormCard.tsx",
    "UserMessageNavRail.tsx",
    "QuoteSelectionToolbar.tsx",
    "ComposerAttachmentsBar.tsx",
    "ComposerAutocompleteMenu.tsx",
    "ComposerAuxBars.tsx",
    "ComposerBanners.tsx",
    "localInputsBridge.ts",
  ]) {
    assert.ok(files.includes(required), `缺少 Wave 4 子模块：${required}`);
  }

  for (const name of files) {
    const src = readFileSync(path.join(convDir, name), "utf8");
    const lines = src.split("\n");
    assert.ok(lines.length <= 750, `${name} 行数 ${lines.length} 超过 750 行上限`);
    assert.equal(src.includes("text-[var(--"), false, `${name} 禁止使用 Tailwind v4 歧义写法 text-[var(--...)]，请改用 text-[length:var(...)]`);
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /^\s*import\s+[^;]*?prosemirror-prompt\.js/m, `${name} 严禁静态 import prosemirror-prompt.js`);
  }
});

/* ---------- 16. 回归补齐（harness-ui-state 02/04/05/06/08/09/10/18 与 cross-device-recovery-audit 输入区/队列/草稿/附件/额度/统计） ---------- */

test("[harness-ui-state 02 回归] 超长粘贴文本 16KiB 自动折叠、统一暂存架构、额外图片格式/ICO 预览与媒体预览点击边界", () => {
  const {
    MAX_COMPOSER_IMAGE_COUNT,
    PASTED_TEXT_FOLD_THRESHOLD_CHARS,
    captureDropAttachmentsSync,
    foldPastedTextToAttachment,
    isAcceptedImageMime,
    isClickOutsideTransformedMedia,
    nextPastedTextFileName,
    resolveAttachmentTileSpec,
    shouldFoldPastedText,
    supportsUnifiedStagedImageInput,
  } = model;

  // 1) 8 张图片上限与 16 KiB 超长粘贴折叠阈值
  assert.equal(MAX_COMPOSER_IMAGE_COUNT, 8, "全实例单条固定最多 8 张图片");
  assert.equal(PASTED_TEXT_FOLD_THRESHOLD_CHARS, 16 * 1024, "超长粘贴折叠阈值须为 16 KiB（16384 字符）");
  assert.equal(shouldFoldPastedText("短文本"), false);
  assert.equal(shouldFoldPastedText("a".repeat(16 * 1024)), true);
  assert.equal(shouldFoldPastedText("a".repeat(16 * 1024), { allowFileInputs: false }), false, "不允许文件输入时不折叠");

  // 2) 递增命名 pasted-text-N.txt、切换会话中止返回 handled=true 防串页污染、超附件数与超内联上限保护
  const shortRes = foldPastedTextToAttachment("hello");
  assert.equal(shortRes.handled, false, "未触发折叠返回 handled=false 交由调用方回退普通粘贴");

  const folded1 = foldPastedTextToAttachment("L".repeat(17_000), { existingAttachments: [], unifiedStagedInputs: true });
  assert.equal(folded1.handled, true);
  assert.equal(folded1.attachment?.name, "pasted-text-1.txt");
  assert.equal(folded1.attachment?.mime, "text/plain");
  assert.equal(nextPastedTextFileName([folded1.attachment]), "pasted-text-2.txt");

  const aborted = foldPastedTextToAttachment("L".repeat(17_000), { isStillCurrent: () => false });
  assert.equal(aborted.handled, true, "切换会话中止须返回 handled=true 防止串页写入或塞爆编辑框");
  assert.equal(aborted.aborted, true);

  const overCount = foldPastedTextToAttachment("L".repeat(17_000), {
    existingAttachments: Array.from({ length: 16 }, (_, idx) => ({ id: `f-${idx}`, kind: "file", name: `f-${idx}.txt` })),
  });
  assert.equal(overCount.handled, true);
  assert.match(overCount.error, /最多添加 16 个附件/);

  const overInline = foldPastedTextToAttachment("X".repeat(12 * 1024 * 1024 + 64), { unifiedStagedInputs: false });
  assert.equal(overInline.handled, true);
  assert.match(overInline.error, /12 MiB/);

  // 3) 额外图片格式与仅预览 ICO 白名单
  assert.equal(isAcceptedImageMime("image/png"), true);
  assert.equal(isAcceptedImageMime("image/avif", { allowExtraDecodable: true }), true);
  assert.equal(isAcceptedImageMime("image/avif", { allowExtraDecodable: false }), false);
  assert.equal(isAcceptedImageMime("image/x-icon", { allowIco: false }), false, "聊天附件不放行 ICO");
  assert.equal(isAcceptedImageMime("image/x-icon", { allowIco: true }), true, "文件/变更预览 allowIco 放行 ICO");

  // 4) 全端统一暂存架构 vs 旧版 desktopCodexImageInput 回退
  assert.equal(supportsUnifiedStagedImageInput({ unifiedStagedInputs: true }, "claude"), true);
  assert.equal(supportsUnifiedStagedImageInput({ unifiedStagedInputs: true }, "antigravity"), true);
  assert.equal(supportsUnifiedStagedImageInput({ desktopCodexImageInput: true }, "codex"), true);
  assert.equal(supportsUnifiedStagedImageInput({ desktopCodexImageInput: true }, "claude"), false);

  // 5) 附件框尺寸（PC 80px / 移动端 40px）、稳定复用键与正文隐藏默认 hover title
  const pcVideo = resolveAttachmentTileSpec({ id: "v1", kind: "video", name: "demo.mp4", sizeBytes: 1024 }, false);
  const mobileFile = resolveAttachmentTileSpec({ id: "f1", kind: "file", name: "a.ts", sizeBytes: 512 }, true);
  assert.equal(pcVideo.tileSizePx, 80);
  assert.equal(pcVideo.iconKind, "video");
  assert.equal(pcVideo.showCaptionBelow, true);
  assert.equal(pcVideo.showHoverTitleInTranscript, false);
  assert.equal(mobileFile.tileSizePx, 40);

  // 6) 媒体预览放大后点击图像内部不关闭、点击外部空白关闭（按与视口交集计算）
  const zoomedRect = { left: -200, right: 1400, top: -100, bottom: 900 };
  assert.equal(isClickOutsideTransformedMedia(500, 400, zoomedRect, { width: 1200, height: 800 }), false, "放大覆盖视口时点击图像不得关闭");
  const centeredRect = { left: 200, right: 800, top: 100, bottom: 600 };
  assert.equal(isClickOutsideTransformedMedia(50, 50, centeredRect, { width: 1200, height: 800 }), true, "点击图像外空白应关闭预览");
  assert.equal(isClickOutsideTransformedMedia(500, 300, centeredRect, { width: 1200, height: 800 }), false, "点击图像内不关闭预览");

  // 7) 同步捕获 DataTransfer 入口
  const emptyDrop = captureDropAttachmentsSync(null);
  assert.equal(emptyDrop.hasFiles, false);
});

test("[harness-ui-state 02/09 回归] 上下文占用圆环、Token 统计底栏/弹窗、缓存倒计时与 Claude/AGY 额度条格式化", () => {
  const {
    compactUsageDescription,
    composerMetricsCacheCountdown,
    composerMetricsTimingSummary,
    composerMetricsTurnDuration,
    composerMetricsTurnTimings,
    composerRequestDuration,
    composerRequestDurationDetail,
    contextUsage,
    normalizeComposerMetrics,
  } = protocolMetrics;

  // 1) 上下文占用圆环：模型容量优先，缺失回退配置压缩窗口，不按提前压缩比例折算，未知返回 null
  assert.deepEqual(contextUsage({ modelContextWindow: 200_000, last: { totalTokens: 50_000 } }), {
    used: 50_000,
    total: 200_000,
    percent: 25,
  });
  assert.deepEqual(contextUsage({ compaction: { windowTokens: 128_000 }, last: { totalTokens: 64_000 } }), {
    used: 64_000,
    total: 128_000,
    percent: 50,
  });
  assert.equal(contextUsage({ last: { totalTokens: 12_000 } }), null, "容量未知时返回 null 保持环形指示 —");
  assert.equal(compactUsageDescription({ percent: 25, total: 200_000 }), "（已使用25%/200k）");
  assert.equal(compactUsageDescription(null), "");

  // 2) normalizeComposerMetrics：无有效底栏字段返回 null、v3 计时对账、瞬态读库失败沿用上次速度、整会话累计金额不置空、总不完整禁留孤立费用
  assert.equal(normalizeComposerMetrics({ source: "codex-rollout", turnId: "t-1" }), null, "仅有 turnId 无实数时隐藏统计底栏");
  const prevSnap = normalizeComposerMetrics({
    source: "codex-rollout",
    turnId: "t-1",
    inputTokens: 1000,
    outputTokens: 500,
    turnTokens: 1500,
    totalTokens: 5000,
    steps: 2,
    requestDurationMs: 5000,
    timedRequests: 2,
    timedOutputTokens: 500,
    requestTimingSource: "client",
    requestTimingVersion: 3,
    avgTokensPerSecond: 95,
    avgSpeedTurns: 2,
    avgFirstTokenMs: 420,
    cacheHitRate: 0.75,
    billing: {
      models: ["gpt-5"],
      rows: [
        { kind: "input", tokens: 1000, costUsd: 0.01 },
        { kind: "output", tokens: 500, costUsd: 0.02 },
      ],
      totalTokens: 1500,
      totalCostUsd: 0.03,
      sessionTotalCostUsd: 0.12,
    },
  });
  assert.equal(prevSnap?.tokensPerSecond, 100);
  assert.equal(prevSnap?.billing?.sessionTotalCostUsd, 0.12);
  assert.equal(composerRequestDuration(prevSnap), "5s", "模型耗时卡片仅显示纯耗时数值");
  assert.match(composerRequestDurationDetail(prevSnap), /模型耗时 5s/, "无障碍说明保留计时来源");

  // 瞬态失败同轮未回退沿用上次速度与整会话累计金额
  const transientSnap = normalizeComposerMetrics(
    {
      source: "codex-rollout",
      turnId: "t-1",
      steps: 2,
      turnTokens: 1500,
      totalTokens: 5000,
      requestTimingUnavailable: true,
      billing: { models: ["gpt-5"], rows: [], totalTokens: 1500, sessionTotalCostUsd: null },
    },
    prevSnap,
  );
  assert.equal(transientSnap?.tokensPerSecond, 100, "瞬态读库失败同轮未回退须沿用上次速度");
  assert.equal(transientSnap?.billing?.sessionTotalCostUsd, 0.12, "后端暂缺整会话金额时沿用上次已算出的累计金额");

  // 总量不完整时禁留孤立累计费用
  const incompleteSnap = normalizeComposerMetrics(
    {
      source: "codex-rollout",
      turnId: "t-2",
      totalIncomplete: true,
      billing: { models: ["gpt-5"], rows: [], totalTokens: 0, sessionTotalCostUsd: 0.99 },
    },
    prevSnap,
  );
  assert.equal(incompleteSnap?.billing?.sessionTotalCostUsd, null, "整会话累计 Token 不完整时禁留孤立累计费用");

  // 3) 缓存倒计时：>=60s 只显示分，<60s 显示秒，到期返回 null
  const now = 1_700_000_000_000;
  assert.equal(composerMetricsCacheCountdown({ cacheExpiresAtMs: now + 125_000 }, now)?.label, "缓存 2分");
  assert.equal(composerMetricsCacheCountdown({ cacheExpiresAtMs: now + 45_000 }, now)?.label, "缓存 45秒");
  assert.equal(composerMetricsCacheCountdown({ cacheExpiresAtMs: now - 1000 }, now), null);

  // 4) 并行工具耗时区间并集 + 过滤手动/noop 压缩 + 8 项详情顺序
  const turnTimings = composerMetricsTurnTimings(
    {
      turnStartedAtMs: 1000,
      turnCompletedAtMs: 9000,
      items: [
        { id: "c1", type: "commandExecution", status: "completed", startedAtMs: 2000, completedAtMs: 5000 },
        { id: "c2", type: "fileChange", status: "completed", startedAtMs: 3000, completedAtMs: 6000 },
        { id: "cmp-manual", type: "contextCompaction", source: "manual", completed: true, durationMs: 2000, completedAtMs: 7000 },
        { id: "cmp-auto", type: "contextCompaction", source: "auto", completed: true, durationMs: 1500, startedAtMs: 6500, completedAtMs: 8000 },
      ],
    },
    "codex-rollout",
  );
  assert.equal(turnTimings.tool, 4000, "并行工具 [2000,5000] ∪ [3000,6000] 墙钟并集应为 4000ms");
  assert.equal(turnTimings.compaction, 1500, "手动压缩不计入，仅计入本轮自动压缩 1500ms");

  const turnDur = composerMetricsTurnDuration({ status: "inProgress", turnStartedAtMs: 1000 }, null, { running: true, now: 6500 });
  assert.deepEqual(turnDur, { durationMs: 5500, live: true });
  const summary = composerMetricsTimingSummary(prevSnap, { showSnapshot: true, turnDuration: turnDur, timings: turnTimings });
  assert.deepEqual(
    summary.timingData.map(([k]) => k),
    ["平均首字", "本轮耗时", "缓存命中", "输出速度", "平均速度", "模型耗时", "工具耗时", "压缩耗时"],
    "弹窗下半区须严格按 8 项统一顺序排布",
  );

  // 5) 账号脱敏、Token 简写、AGY 分组排序与 5h/7d 重置倒计时
  assert.equal(maskAccountEmail("alice.smith@example.com"), "ali***@example.com");
  assert.equal(formatTokenCount(1_250_000), "1.3M");
  assert.equal(formatExactTokenCount(12345), "12,345");
  assert.equal(formatQuotaResetCompact(now + 3 * 3600_000 + 25 * 60_000, now), "3h 25m");
  assert.equal(formatQuotaResetCompact(null, now), "时间未知");
  assert.equal(formatQuotaResetCompact(now - 1000, now, { fullWindow: "5h" }), "5h");
  assert.ok(formatQuotaResetDetailed(now + 2 * 3600_000 + 10 * 60_000, now).includes("2小时"));
  const sortedAgy = model.sortAntigravityQuotaGroups([
    { id: "thirdParty", label: "Claude · GPT", windows: [] },
    { id: "gemini", label: "Gemini", windows: [] },
  ]);
  assert.deepEqual(
    sortedAgy.map(g => g.id),
    ["gemini", "thirdParty"],
    "AGY 额度分组固定左 Gemini、右 Claude · GPT",
  );
});

test("[harness-ui-state 04/05/06 回归] 队列排序、连续编辑栈防环、发送路由策略与暂停/恢复边界", () => {
  const { moveQueueItem, queueSnapshotRemovedMessage, queuedEditChain, sameQueueOrder, sanitizeQueuedEdit } = protocolQueueState;
  const { evaluateSendSubmissionPolicy } = protocolSendRules;

  // 1) moveQueueItem / sameQueueOrder / queueSnapshotRemovedMessage
  assert.deepEqual(moveQueueItem(["a", "b", "c"], "c", 0), ["c", "a", "b"]);
  assert.equal(sameQueueOrder(["a", "b"], ["a", "b"]), true);
  assert.equal(sameQueueOrder(["a", "b"], ["b", "a"]), false);
  assert.equal(queueSnapshotRemovedMessage([{ id: "m1" }, { id: "m2" }], [{ id: "m2" }]), true);
  assert.equal(queueSnapshotRemovedMessage([{ id: "m1" }], [{ id: "m1" }]), false);

  // 2) queuedEditChain 连续编辑栈与防环保护
  const e1 = { editId: "e1", state: "editing", message: { id: "m1" } };
  const e2 = { editId: "e2", state: "editing", message: { id: "m2" }, previousEdit: e1, hydrating: true };
  assert.deepEqual(
    queuedEditChain(e2).map(n => n.editId),
    ["e2", "e1"],
  );
  const sanitized = sanitizeQueuedEdit(e2);
  assert.equal("hydrating" in sanitized, false, "sanitizeQueuedEdit 须剥离瞬态 hydrating 标记");
  assert.equal(sanitized.previousEdit?.editId, "e1");

  // 3) canReorderQueuedMessages 边界（只读/busy/单条/accepted/steering/无远程队列 Claude 禁止）
  assert.equal(
    canReorderQueuedMessages(
      [
        { id: "a", prompt: "1" },
        { id: "b", prompt: "2" },
      ],
      { readOnly: false, busy: false },
    ),
    true,
  );
  assert.equal(
    canReorderQueuedMessages(
      [
        { id: "a", prompt: "1" },
        { id: "b", prompt: "2" },
      ],
      { readOnly: true },
    ),
    false,
  );
  assert.equal(
    canReorderQueuedMessages(
      [
        { id: "a", prompt: "1" },
        { id: "b", prompt: "2" },
      ],
      { backend: "claude", supportsRemoteQueue: false },
    ),
    false,
  );
  assert.equal(
    canReorderQueuedMessages([
      { id: "a", prompt: "1", status: "accepted" },
      { id: "b", prompt: "2" },
    ]),
    false,
  );
  assert.equal(
    canReorderQueuedMessages([
      { id: "a", prompt: "1", status: "steering" },
      { id: "b", prompt: "2" },
    ]),
    false,
  );

  // 4) evaluateSendSubmissionPolicy：空闲直发、运行中按 queue/steer 路由、压缩中入队、新建/目标/定时强制直发
  assert.equal(
    evaluateSendSubmissionPolicy({ wasCreating: false, goalMode: false, scheduledAt: null, backend: "codex", compacting: false, wasActiveOnSend: false })
      .willQueueSubmission,
    false,
  );
  assert.equal(
    evaluateSendSubmissionPolicy({
      wasCreating: false,
      goalMode: false,
      scheduledAt: null,
      backend: "codex",
      compacting: false,
      wasActiveOnSend: true,
      configuredSendMode: "queue",
    }).willQueueSubmission,
    true,
  );
  assert.equal(
    evaluateSendSubmissionPolicy({
      wasCreating: false,
      goalMode: false,
      scheduledAt: null,
      backend: "codex",
      compacting: true,
      wasActiveOnSend: false,
    }).willQueueSubmission,
    true,
  );
  assert.equal(
    evaluateSendSubmissionPolicy({
      wasCreating: true,
      goalMode: false,
      scheduledAt: null,
      backend: "codex",
      compacting: false,
      wasActiveOnSend: true,
    }).willQueueSubmission,
    false,
  );
});

test("[harness-ui-state 08/10/18 回归] Slash 多词/连写/CamelHumps 评分、Esc/提交抑制、跨实例草稿裁剪与 UI-004 思考深度", () => {
  const {
    evaluateAtSuppression,
    evaluateSlashSuppression,
    parsePastedSkillsFromHtml,
    readSlashQuery: protoReadSlash,
    recordAtSuppression,
    recordSlashSuppression,
    scoreSlashCandidate,
    supportedModelEffortsFor,
  } = protocolComposerRules;

  // 1) Slash 评分：前缀 > 多词空格 > 连写 > CamelHumps
  const exactScore = scoreSlashCandidate("rca", { names: ["rca", "root-cause-analysis"], description: "根因分析" });
  const camelScore = scoreSlashCandidate("rca", { names: ["root-cause-analysis"], description: "根因分析" });
  const missScore = scoreSlashCandidate("zzzzz", { names: ["root-cause-analysis"], description: "根因分析" });
  assert.ok(exactScore > 0 && camelScore > 0, "精确前缀与首字母缩写（CamelHumps）均须命中");
  assert.ok(exactScore >= camelScore, "精确前缀分不应低于缩写分");
  assert.equal(missScore, 0);

  // 2) Esc 抑制与已插入命令抑制（同作用域阻断、退格/改前缀/换作用域解除）
  const q1 = protoReadSlash({ value: "排查 /root", selectionStart: 8, selectionEnd: 8 });
  assert.equal(q1?.query, "root");
  const suppSlash = recordSlashSuppression(null, {
    reason: "escaped",
    start: q1.start,
    queryRaw: q1.raw,
    tailLen: 0,
    scope: "t-1",
  });
  assert.equal(evaluateSlashSuppression(suppSlash, q1, { promptText: "排查 /root", scope: "t-1" }).blocked, true);
  assert.equal(evaluateSlashSuppression(suppSlash, q1, { promptText: "排查 /root", scope: "t-2" }).blocked, false, "切换作用域解除抑制");
  const q1Backspaced = protoReadSlash({ value: "排查 /roo", selectionStart: 7, selectionEnd: 7 });
  assert.equal(evaluateSlashSuppression(suppSlash, q1Backspaced, { promptText: "排查 /roo", scope: "t-1" }).blocked, false, "退格破坏原前缀解除抑制");

  const atSupp = recordAtSuppression(null, { reason: "escaped", start: 0, queryRaw: "src", tailLen: 0, scope: "t-1" });
  assert.equal(evaluateAtSuppression(atSupp, { start: 0, end: 4, query: "src", raw: "src" }, { promptText: "@src", scope: "t-1" }).blocked, true);
  assert.equal(
    evaluateAtSuppression(atSupp, { start: 0, end: 3, query: "sr", raw: "sr" }, { promptText: "@sr", scope: "t-1" }).blocked,
    false,
    "退格修改 @ 前缀解除抑制",
  );
  assert.equal(parsePastedSkillsFromHtml("<span>hello</span>", "codex"), null, "无 DOMParser 安全返回 null");

  // 3) UI-004 思考深度标签与 Ultra 开关过滤
  assert.equal(REASONING_EFFORT_FIELD_LABEL, "思考深度");
  const modelWithUltra = { id: "gpt-5.4", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra"] };
  assert.deepEqual(
    resolveComposerReasoningEffortOptions(modelWithUltra, { allowUltra: false }).map(o => o.value),
    ["low", "medium", "high", "xhigh"],
    "关闭 Ultra 开关时须过滤 ultra 档位",
  );
  assert.equal(supportedModelEffortsFor({ supportedReasoningEfforts: [{ reasoningEffort: "high" }] }).length, 1);

  // 4) 跨后端切换实例清理原 Skill，同后端不同实例保留 Skill 交由新目录重同步
  const codexDraft = createNewChatDraftSlot({
    backend: "codex",
    instanceId: "codex:local",
    text: "继续处理",
    skills: [{ name: "deploy", path: "/skills/deploy/SKILL.md" }],
    fileMentions: [{ path: "src/app.ts", projectId: "p-1" }],
    goalMode: true,
    scheduledAtMs: Date.now() + 300_000,
  });
  const toClaude = adaptDraftForInstanceSwitch(codexDraft, {
    instanceId: "claude:wsl-elves-us",
    backend: "claude",
    models: [{ id: "claude-sonnet-4-5" }],
    supportsGoalMode: false,
    supportsScheduledSend: false,
    supportsSkills: true,
    availableSkillNames: ["deploy"],
  });
  assert.equal(toClaude.text, "继续处理", "跨实例保留正文");
  assert.equal(toClaude.fileMentions.length, 1, "跨实例保留 @file");
  assert.equal(toClaude.goalMode, false, "目标能力不支持时自动清理 goalMode");
  assert.equal(toClaude.scheduledAtMs, null, "定时能力不支持时自动清理 scheduledAtMs");
});

test("[cross-device-recovery-audit 回归] 清空草稿自动清除定时残余、恢复记录跨会话隔离与目标回执 404/unknown 结案", async () => {
  const { editableGoalStatuses, goalComposerReceiptMessage, goalReceiptOutcome, goalRecordThreadId, sameGoalEditBaseline, validGoalEditPayload } =
    protocolGoalState;
  const { buildSchedulePresets, maxScheduledAtMs, minScheduledAtMs, validateScheduledAtMs } = model;

  // 1) 定时发送 24 小时范围校验与预设列表
  const now = 1_700_000_000_000;
  assert.ok(minScheduledAtMs(now) >= now + 60_000);
  assert.ok(maxScheduledAtMs(now) > minScheduledAtMs(now));
  assert.ok(buildSchedulePresets(now).length >= 3);
  assert.equal(validateScheduledAtMs(now - 5_000, now).valid, false, "过去时间必须拒绝");
  assert.equal(validateScheduledAtMs(now + 25 * 3600_000, now).valid, false, "超过 24 小时必须拒绝");
  assert.equal(validateScheduledAtMs(now + 10 * 60_000, now).valid, true);

  // 2) 清空全部可见草稿自动删除存储键（不残留 scheduledAtMs / 孤儿草稿），失败恢复按 scope+threadId 严格隔离
  const mem = new Map();
  const store = createDraftPersistenceAdapter({
    get: k => mem.get(k) ?? null,
    set: (k, v) => {
      mem.set(k, v);
    },
    remove: k => {
      mem.delete(k);
    },
  });
  await store.saveDraft("scope-a", "thread-1", {
    text: "定时草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: now + 600_000,
  });
  assert.ok(await store.loadDraft("scope-a", "thread-1"));
  await store.saveDraft("scope-a", "thread-1", {
    text: "",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  assert.equal(await store.loadDraft("scope-a", "thread-1"), null, "清空全部可见内容后自动清除草稿与定时残余");

  await store.saveFailedRecovery({
    id: "r-t1",
    scope: "scope-a",
    key: "thread-1",
    action: "scheduleMessage",
    draft: { text: "t1草稿", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
  });
  await store.saveFailedRecovery({
    id: "r-t2",
    scope: "scope-a",
    key: "thread-2",
    action: "sendMessage",
    draft: { text: "t2草稿", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
  });
  assert.equal((await store.listFailedRecoveries("scope-a", "thread-1")).length, 1);
  assert.equal((await store.listFailedRecoveries("scope-a", "thread-2")).length, 1);
  await store.removeFailedRecovery("scope-a", "r-t1");
  assert.equal((await store.listFailedRecoveries("scope-a", "thread-1")).length, 0);
  assert.equal((await store.listFailedRecoveries("scope-a", "thread-2")).length, 1, "移除本会话恢复记录不得误清其他会话");

  // 3) 目标编辑基线比对、可编辑状态集与回执 outcome（404/unknown/succeeded）
  assert.equal(editableGoalStatuses.includes("active"), true);
  assert.equal(editableGoalStatuses.includes("paused"), true);
  assert.equal(
    validGoalEditPayload({
      threadId: "t-1",
      objective: "完成新单测",
      expectedCreatedAt: 100,
      expectedObjective: "完成单测",
      expectedStatus: "active",
      operation: "edit",
    }),
    true,
  );
  assert.equal(
    validGoalEditPayload({
      threadId: "t-1",
      objective: "完成单测",
      expectedCreatedAt: 100,
      expectedObjective: "完成单测",
      expectedStatus: "paused",
      operation: "pause",
    }),
    false,
    "非 active 状态不得提交 pause",
  );
  assert.equal(validGoalEditPayload({ threadId: "", objective: "" }), false);
  const baseline = { objective: "完成单测", status: "active", createdAt: 100 };
  assert.equal(sameGoalEditBaseline({ objective: "完成单测", status: "active", createdAt: 100 }, baseline), true);
  assert.equal(sameGoalEditBaseline({ objective: "完成单测", status: "paused", createdAt: 100 }, baseline), false);
  assert.equal(goalRecordThreadId({ payload: { threadId: "t-goal" } }), "t-goal");
  assert.equal(
    goalReceiptOutcome(
      {
        state: "completed",
        result: {
          ok: true,
          goalSubmission: { action: "setGoal", phase: "complete", threadId: "t-1", firstTurnAccepted: true, goalSet: "succeeded" },
        },
      },
      "setGoal",
    ),
    "succeeded",
  );
  assert.equal(goalReceiptOutcome({ state: "failed" }, "setGoal"), "failed");
  assert.equal(goalReceiptOutcome({ state: "unknown" }, "setGoal"), "unknown");
  assert.ok(goalComposerReceiptMessage({ action: "setGoal" }, "unknown").length > 0);
  assert.ok(goalComposerReceiptMessage({ action: "create" }, "unknown").length > 0);
});

test("提示词优化实例过滤：Claude 账号登录方式不出现在实例选择中，仅保留 Codex 与 API 接入模式的 Claude", () => {
  const auxBarsSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");
  assert.match(
    auxBarsSource,
    /export function filterPromptOptimizationInstances[\s\S]*?item\.backend === "codex" \|\| \(item\.backend === "claude" && item\.connectionMode === "api"\)/,
    "提示词优化实例过滤必须仅允许 Codex 与 API 接入模式的 Claude，隐藏 Claude 账号登录方式",
  );
  assert.match(auxBarsSource, /disabled=\{!selectedInstanceEligible\}/, "所选实例非允许项时须禁止保存");

  const rootAppSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootAppSource, /connectionMode:\s*i\.connectionMode/, "WorkspaceRootApp 须向编辑区透传 connectionMode");
});

test("权限菜单警示色对齐明暗主题，提示词优化与上下文圆圈悬停无 hover 背景", () => {
  const sheet = loadHarnessCss();
  const elevatedDecls = sheet.allRules.flatMap(rule =>
    rule.declarations.filter(d => d.prop === "--permission-elevated-color").map(d => ({ selector: rule.selectorText, value: d.value })),
  );
  assert.equal(
    elevatedDecls.some(entry => entry.value === "#9d690a"),
    true,
    "浅色主题必须定义 --permission-elevated-color: #9d690a",
  );
  assert.equal(
    elevatedDecls.some(entry => entry.value === "#e3b35e"),
    true,
    "深色主题必须定义 --permission-elevated-color: #e3b35e",
  );
  assert.equal(
    elevatedDecls.some(entry => entry.value.includes("lightningcss")),
    false,
    "禁止 light-dark() 经 LightningCSS 降级生成缺失变量的无效颜色拼接",
  );

  const toolbarMenusSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx"), "utf8");
  assert.match(
    toolbarMenusSource,
    /aria-\[expanded=true\]:text-\[color:var\(--permission-elevated-color\)\]/,
    "提权权限按钮在菜单展开态必须保持警示色，不被 toolbar-ghost 刷白",
  );

  const auxBarsSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");
  const optBtnMatch = auxBarsSource.match(/data-role="prompt-optimize-btn"[\s\S]*?<\/button>/);
  assert.ok(optBtnMatch, "应能定位提示词优化按钮源码");
  assert.doesNotMatch(optBtnMatch[0], /hover:enabled:bg-hover|hover:bg-hover/, "提示词优化按钮悬停不得附加 hover 背景");

  const footerBarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerFooterBar.tsx"), "utf8");
  const contextBtnMatch = footerBarSource.match(/data-role="context-usage-ring"[\s\S]*?<\/button>/);
  assert.ok(contextBtnMatch, "应能定位上下文进度圆圈按钮源码");
  assert.doesNotMatch(contextBtnMatch[0], /hover:bg-hover/, "上下文进度圆圈悬停不得附加 hover 背景");
});

test("UIP-0110 / UIP-0191：在线新建与空闲态统一基线占位文案，ProseMirror 宿主使用静态类名不覆写 .ProseMirror", () => {
  const lifecycleSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/usePromptComposerLifecycle.tsx"), "utf8");
  const placeholderBlock = lifecycleSrc.match(/function resolveComposerPlaceholder\([\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(placeholderBlock.length > 0, "应能定位 resolveComposerPlaceholder");
  assert.doesNotMatch(placeholderBlock, /"[^"\n]*开始新会话[^"\n]*"/, "在线新建态不得使用非基线占位文案“开始新会话…”（UIP-0110）");
  assert.match(placeholderBlock, /"给 Codex 发送消息，输入 \/ 选择命令或 Skill…"/, "Codex 默认占位须还原 v0.1.3 基线文案（含 Unicode 省略号 …）");
  assert.match(placeholderBlock, /"给 Claude 发送消息…"/, "Claude 占位须还原 v0.1.3 基线文案");
  assert.match(placeholderBlock, /"给 Antigravity 发送消息，输入 \/ 选择命令…"/, "Antigravity 占位须还原 v0.1.3 基线文案");
  assert.match(lifecycleSrc, /host\.setAttribute\("aria-placeholder",\s*mountMeta\.placeholder\)/, "ProseMirror 挂载时须同步 aria-placeholder");

  const bodyPartsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerBodyParts.tsx"), "utf8");
  assert.match(
    bodyPartsSrc,
    /const PROMPT_EDITOR_PM_HOST_CLASS\s*=\s*"[^"]*data-\[compact=true\]:[^"]*data-\[compact=false\]:[^"]*aria-disabled:/,
    "ProseMirror 宿主类名须提取为模块级静态常量并以 data-compact / aria-disabled 变体驱动样式（UIP-0191）",
  );
  const hostTag = bodyPartsSrc.match(/data-role="prosemirror-host"[\s\S]*?\/>/)?.[0] ?? "";
  assert.ok(hostTag.length > 0, "应能定位 div#prompt 宿主节点");
  assert.match(hostTag, /className=\{PROMPT_EDITOR_PM_HOST_CLASS\}/, "div#prompt 必须绑定静态 className 防止 React 重渲染抹掉 .ProseMirror（UIP-0191）");
  assert.doesNotMatch(hostTag, /className=\{cn\(/, "div#prompt 禁止使用动态 cn(...) 覆写运行时类名");
  assert.match(hostTag, /data-compact=\{compactForDock \? "true" : "false"\}/, "紧凑态须通过 data-compact 属性表达");
  assert.match(hostTag, /aria-placeholder=\{placeholder\}/, "宿主须同步透传 aria-placeholder");
});

test("UIP-0205：Codex 会话输入区默认过滤 minimal 仅列 5 档、提示词优化保留目录档位且 1px 分隔线归属 .model-options 底部", () => {
  const codexAstra = {
    id: "gpt-6.3-astra",
    supportedReasoningEfforts: [
      { reasoningEffort: "minimal" },
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
      { reasoningEffort: "xhigh" },
      { reasoningEffort: "max" },
    ],
    defaultReasoningEffort: "minimal",
  };
  const composerEfforts = resolveComposerReasoningEffortOptions(codexAstra, { allowUltra: false });
  assert.deepEqual(
    composerEfforts.map(o => o.value),
    ["low", "medium", "high", "xhigh", "max"],
    "Codex 会话输入区须按 v0.1.3 基线过滤 minimal，仅展示 5 档（UIP-0205）",
  );
  assert.deepEqual(
    composerEfforts.map(o => o.label),
    ["轻度", "中", "高", "极高", "Max"],
  );

  // 未传显式目录时按家族推导的 GPT 模型同样过滤 minimal
  assert.deepEqual(
    resolveComposerReasoningEffortOptions({ id: "gpt-6.3-astra" }, { allowUltra: false }).map(o => o.value),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(
    resolveComposerReasoningEffortOptions(
      { id: "gpt-6.2-sol", supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
      { allowUltra: false },
    ).map(o => o.value),
    ["low", "medium", "high", "xhigh", "max"],
    "同时关闭 Ultra 时须同时过滤 minimal 与 ultra",
  );

  // 提示词优化入口显式 allowMinimal: true 沿用目录档位，不丢失 minimal
  assert.deepEqual(
    resolveComposerReasoningEffortOptions(codexAstra, { allowMinimal: true }).map(o => o.value),
    ["minimal", "low", "medium", "high", "xhigh", "max"],
    "显式 allowMinimal: true 时应保留目录中的 minimal 供提示词优化沿用",
  );

  // 跨实例切换至 Codex 模型时，草稿/默认 minimal 不得残留，自动钳位至可用首档 low
  const switched = adaptDraftForInstanceSwitch(createNewChatDraftSlot({ backend: "codex", reasoningEffort: "minimal" }), {
    instanceId: "codex:local",
    backend: "codex",
    models: [codexAstra],
    defaultModelId: "gpt-6.3-astra",
    defaultReasoningEffort: "minimal",
    allowUltraEffort: false,
  });
  assert.equal(switched.reasoningEffort, "low", "切实例后不得保留已过滤的 minimal 档位");

  // 源码不变量：提示词优化显式传 allowMinimal: true；模型菜单 1px 分隔线归属 .model-options 底部使 .effort-options 保持 164px
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");
  assert.match(
    auxBarsSrc,
    /resolveComposerReasoningEffortOptions\(selectedModelCap,\s*\{\s*allowMinimal:\s*true\s*\}\)/,
    "ComposerAuxBars 提示词优化须显式传 allowMinimal: true 沿用目录档位",
  );

  const toolbarMenusSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx"), "utf8");
  const modelGroupMatch = toolbarMenusSrc.match(/data-role="model-options-group"[\s\S]*?>/);
  assert.ok(modelGroupMatch, "应能定位 model-options-group 容器");
  assert.match(
    modelGroupMatch[0],
    /border-b border-menu-divider pb-\[var\(--menu-padding,4px\)\]/,
    ".model-options 底部须承载 1px 分隔线与底内边距（基线 197px）",
  );

  const effortGroupMatch = toolbarMenusSrc.match(/data-role="effort-options-group"[\s\S]*?>/);
  assert.ok(effortGroupMatch, "应能定位 effort-options-group 容器");
  assert.match(effortGroupMatch[0], /pt-\[var\(--menu-padding,4px\)\]/, ".effort-options 顶部须保留 4px 内边距");
  assert.doesNotMatch(effortGroupMatch[0], /border-t/, ".effort-options 不得额外叠 border-t 导致高度变为 165px（基线 164px，UIP-0205）");
});

test("补充 Bug 1 长期回归：冷启动重连实时同步 capabilities.fastMode，模型目录完整透传 fastModelAliases", async () => {
  const { setSession, subscribeSessionSnapshot } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const { createAuthController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { resolveComposerFastModeView } = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  const initialSession = {
    device: { id: "dev-fast-1", createdAtMs: 1700000000000 },
    readOnly: false,
    capabilities: { fastMode: false, serviceFastMode: false },
  };
  const auth = createAuthController({
    transport: {
      requestJson: async path => {
        if (path === "/api/session") return initialSession;
        return {};
      },
      isNativeClient: () => true,
    },
  });
  await auth.connectSession();
  assert.equal(auth.getState().capabilities.fastMode, false);

  const unsub = subscribeSessionSnapshot(latest => auth.syncSessionSnapshot(latest));
  try {
    setSession({
      device: { id: "dev-fast-1", createdAtMs: 1700000000000 },
      readOnly: false,
      capabilities: { fastMode: true, serviceFastMode: true },
    });
    assert.equal(auth.getState().capabilities.fastMode, true, "同身份 /api/session 刷新后 authState.capabilities.fastMode 必须实时更新");
    assert.equal(auth.getState().capabilities.serviceFastMode, true);
  } finally {
    unsub();
    setSession(null);
    auth.dispose();
  }

  const catalog = createComposerCatalogController({
    transport: {
      requestJson: async path => {
        if (path === "/api/read/models") {
          return {
            data: [{ id: "custom-fast-alias", displayName: "Custom Alias" }],
            defaultModel: "custom-fast-alias",
            fastModeAvailability: { available: true },
            fastModelAliases: { "custom-fast-alias": "gpt-6-luna" },
          };
        }
        return {};
      },
    },
  });
  const snap = await catalog.loadModels({ backend: "codex", instanceId: "codex:local" });
  assert.deepEqual(snap.fastModelAliases, { "custom-fast-alias": "gpt-6-luna" }, "loadModels 必须保留 fastModelAliases");
  const fastView = resolveComposerFastModeView({
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    creating: true,
    selectedThreadId: null,
    selectedModelId: "custom-fast-alias",
    modelCatalog: {
      models: snap.models,
      loadedAt: snap.loadedAt,
      ready: true,
      fastModeAvailability: snap.fastModeAvailability,
      fastModelAliases: snap.fastModelAliases,
      error: "",
    },
    preference: false,
    writing: false,
    connected: true,
    readOnly: false,
  });
  assert.equal(fastView.state?.visible, true, "命中 fastModelAliases 的 Codex 新建会话必须展示 Fast 按钮");
  assert.equal(fastView.state?.disabled, false);
});

test("补充 Bug 2 长期回归：行内短引用序列化携带精确 promptRange，用户气泡投影保留 placement/promptRange 且根壳接入 onEditorSnapshotSync", async () => {
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const sentBodies = [];
  const threadLiveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const composer = createComposerController({
    sessionStore: useSessionStore,
    threadLiveStore,
    receiptStore,
    transport: {
      requestJson: async (path, body) => {
        if (path === "/api/action/send") {
          sentBodies.push(body);
          return { state: "completed", result: { ok: true, threadId: "t-quote", turnId: "turn-1" } };
        }
        return {};
      },
    },
  });

  const outcome = await composer.submitMessage({
    creating: false,
    threadId: "t-quote",
    backend: "codex",
    instanceId: "codex:local",
    draft: {
      text: "请说明含义",
      inlineQuotes: [{ id: "iq-1", kind: "message", role: "assistant", text: "本次压缩由用户主动触发", _offset: 3, _order: 0 }],
      quotes: [{ id: "tq-1", kind: "file", text: "const x = 1;", sourcePath: "src/app.ts", lineStart: 1, lineEnd: 1 }],
    },
  });
  assert.equal(outcome.status, "completed");
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].prompt, "请说明「本次压缩由用户主动触发」含义", "行内引用必须按 _offset 原位序列化为直角引号 token");
  const inlinePayload = sentBodies[0].quotes.find(q => q.placement === "inline");
  assert.ok(inlinePayload, "发送载荷 quotes 必须包含 placement='inline' 的行内引用");
  assert.deepEqual(inlinePayload.promptRange, [3, 16], "行内引用必须携带精确 Unicode 码点 promptRange");
  const topPayload = sentBodies[0].quotes.find(q => q.placement !== "inline");
  assert.equal(topPayload?.path, "src/app.ts", "顶部文件引用必须将 sourcePath 映射为后端协议字段 path");

  const projected = projectTurnsToTranscript([
    {
      id: "turn-1",
      items: [
        {
          id: "u-1",
          type: "userMessage",
          text: "请说明「本次压缩由用户主动触发」含义",
          quotedReferences: [
            { id: "iq-1", kind: "message", placement: "inline", text: "本次压缩由用户主动触发", preview: "本次压缩由用户主动触发", promptRange: [3, 16] },
          ],
        },
      ],
    },
  ]);
  assert.equal(projected[0]?.inlineQuotes?.[0]?.placement, "inline", "用户气泡投影必须保留 placement='inline'");
  assert.deepEqual(projected[0]?.inlineQuotes?.[0]?.promptRange, [3, 16], "用户气泡投影必须保留 promptRange 供 MarkdownView 渲染胶囊");
  assert.equal(projected[0]?.inlineQuotes?.[0]?.preview, "本次压缩由用户主动触发");

  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootAppSrc, /onEditorSnapshotSync:\s*snapshot\s*=>/, "WorkspaceRootApp 必须透传 onEditorSnapshotSync 防退格删除后旧引用复活");
  assert.match(rootAppSrc, /composerEditorHandleRef/, "WorkspaceRootApp 必须连接 composerEditorHandleRef 支持光标原位单事务插入");
});

test("问答与权限请求协议长期回归：nativeForm 原生表单、Codex 权限请求 /api/action/answer、nativeOptions/availableDecisions 与自由输入问答", async () => {
  const { classifyProtocolRequests, createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const { buildQuestionAnswerMap, projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { resolveApprovalDecisionPlan } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalDecisionPlan.ts");
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");

  // 1) AGY nativeForm: true 路由为 elicitation 且保留原方法 item/tool/requestUserInput 与字段定义
  const classified = classifyProtocolRequests(
    [
      {
        id: "req-agy-form",
        method: "item/tool/requestUserInput",
        params: {
          nativeForm: true,
          message: "请选择运行环境",
          questions: [
            {
              id: "env",
              question: "目标环境",
              kind: "singleSelect",
              required: true,
              options: [{ value: "dev", label: "开发环境" }],
            },
          ],
        },
      },
      {
        id: "req-codex-perm",
        method: "item/permissions/requestApproval",
        params: { reason: "申请写入权限", permissions: { fileSystem: { write: ["E:/code/junes/test"] } } },
      },
      {
        id: "req-agy-cmd",
        method: "item/commandExecution/requestApproval",
        params: {
          command: ["echo", "hello"],
          availableDecisions: ["accept", "acceptForSession", "decline"],
          nativeOptions: [
            { optionId: "opt-once", kind: "allow_once", decision: "accept", name: "Allow once" },
            { optionId: "opt-always-echo", kind: "allow_always", decision: "acceptForSession", name: "echo *" },
            { optionId: "opt-deny", kind: "reject_once", decision: "decline", name: "Reject" },
          ],
        },
      },
    ],
    "t-test",
  );
  assert.equal(classified.questions.length, 1);
  assert.equal(classified.questions[0].isElicitation, true);
  assert.equal(classified.questions[0].method, "item/tool/requestUserInput");
  assert.equal(classified.approvals.length, 2);

  const projected = projectDockEntries(classified.approvals, classified.questions);
  assert.equal(projected.elicitations.length, 1);
  assert.equal(projected.elicitations[0].method, "item/tool/requestUserInput");
  assert.equal(projected.elicitations[0].fields?.[0]?.id, "env");
  assert.equal(projected.elicitations[0].fields?.[0]?.kind, "singleSelect");

  const agyCmdApproval = projected.approvals.find(a => a.id === "req-agy-cmd");
  assert.equal(agyCmdApproval?.command, "echo hello");
  const plan = resolveApprovalDecisionPlan(agyCmdApproval);
  assert.equal(plan.allowOnce, true);
  assert.equal(plan.allowOnceOptionId, "opt-once");
  assert.equal(plan.denyOptionId, "opt-deny");
  assert.equal(plan.allowCancel, false, "availableDecisions 不含 cancel 时须隐藏取消本轮");
  assert.equal(plan.alwaysItems[0]?.optionId, "opt-always-echo");
  assert.match(plan.alwaysItems[0]?.label ?? "", /echo \*/);

  // 2) buildQuestionAnswerMap 覆盖仅自定义自由输入题目与多选拼接（单元素数组匹配三后端协议）
  const qMap = buildQuestionAnswerMap({ q1: ["选项 A", "选项 B"] }, { q2: "自由输入答案" }, ["q1", "q2"]);
  assert.deepEqual(qMap, {
    q1: { answers: ["选项 A, 选项 B"] },
    q2: { answers: ["自由输入答案"] },
  });

  // 3) approvalController：item/permissions/requestApproval 走 /api/action/answer，AGY nativeForm 保留原 method
  const calls = [];
  const approval = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    transport: {
      requestJson: async (path, body) => {
        calls.push({ path, body });
        return { state: "completed", result: { ok: true, requests: [] } };
      },
    },
  });
  await approval.submitApproval("main", "t-test", classified.approvals[0], { decision: "allow_once" });
  assert.equal(calls[0].path, "/api/action/answer");
  assert.equal(calls[0].body.method, "item/permissions/requestApproval");
  assert.deepEqual(calls[0].body.response, { grant: true, scope: "turn" });

  await approval.submitElicitationForm("main", "t-test", projected.elicitations[0], { env: "dev" });
  assert.equal(calls[1].path, "/api/action/answer");
  assert.equal(calls[1].body.method, "item/tool/requestUserInput");
  assert.deepEqual(calls[1].body.response, { action: "accept", content: { env: "dev" } });
});

test("外部占用横幅右侧按钮按实例区分且释放后清理持有者缓存（2026-12-18 补充 Bug 5）", async () => {
  const { isThreadReleasableElsewhere } = protocolComposerRules;
  const { buildExternalReleaseConfirmDescription } = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const writableSession = { capabilities: { releaseExternalHolders: true }, readOnly: false };
  const readOnlySession = { capabilities: { releaseExternalHolders: true }, readOnly: true };

  // 1) Codex / Antigravity 无 externalHolders -> 不可关闭其他占用（右侧仅「重试」）
  const codexHeld = { id: "codex-1", externalWriter: true, readOnly: true, readOnlyReason: "请先在那边关闭会话，才能在这里继续。" };
  assert.equal(isThreadReleasableElsewhere(codexHeld, writableSession), false);

  // 2) Claude 携带 externalHolders -> 可关闭其他占用（右侧「重试」+「关闭其他占用」），只读授权隐藏释放按钮
  const claudeHolders = [
    { pid: 4321, kind: "interactive", entrypoint: "cli" },
    { pid: 9999, kind: "bg", entrypoint: "" },
  ];
  const claudeHeld = {
    id: "claude-1",
    externalWriter: true,
    readOnly: true,
    readOnlyReason: "请先在那边关闭会话，才能在这里继续。",
    externalHolders: claudeHolders,
  };
  assert.equal(isThreadReleasableElsewhere(claudeHeld, writableSession), true);
  assert.equal(isThreadReleasableElsewhere(claudeHeld, readOnlySession), false);

  const confirmText = buildExternalReleaseConfirmDescription(claudeHolders);
  assert.match(confirmText, /2 个进程：终端里打开的 claude（PID 4321）、后台任务（旧版 Elves 或 claude --bg 启动，PID 9999）/);
  assert.match(confirmText, /Elves 自己的会话进程不受影响/);

  // 3) threadLiveStore：外部占用释放后清除残留的 externalHolders 与 readOnlyReason
  const liveStore = createThreadLiveStore();
  liveStore.getState().ingestThreadMeta("claude-1", claudeHeld);
  assert.equal(liveStore.getState().byThreadId["claude-1"]?.thread?.externalHolders?.length, 2);
  liveStore.getState().ingestThreadMeta("claude-1", { id: "claude-1", externalWriter: false, readOnly: false });
  assert.equal(liveStore.getState().byThreadId["claude-1"]?.externalWriter, false);
  assert.equal(liveStore.getState().byThreadId["claude-1"]?.thread?.externalHolders, undefined);
  assert.equal(liveStore.getState().byThreadId["claude-1"]?.thread?.readOnlyReason, undefined);

  // 4) ExternalOwnershipBanner 语义 ID、按实例按钮条件与 WorkspaceRootApp 完整接线守卫
  const bannerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerBanners.tsx"), "utf8");
  assert.match(bannerSrc, /id=\{semanticIds \? "thread-ownership-retry" : undefined\}/);
  assert.match(bannerSrc, /id=\{semanticIds \? "thread-ownership-release" : undefined\}/);
  assert.match(bannerSrc, /aria-label="重试检查会话占用状态"/);
  assert.match(bannerSrc, /aria-label="关闭其他应用对该会话的占用"/);
  assert.match(bannerSrc, /const showRelease = Boolean\(canRelease && onRelease\)/);

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /useExternalOwnershipActions/);
  assert.match(rootSrc, /canReleaseExternalWriter:\s*externalOwnership\.canRelease/);
  assert.match(rootSrc, /onRetryExternalWriter:\s*externalOwnership\.onRetry/);
  assert.match(rootSrc, /onReleaseExternalWriter:\s*externalOwnership\.onRelease/);
});

test("Claude 未信任项目新建会话必须触发信任确认弹窗并附带 trustProject 与 expectedProjectPath", async () => {
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const calls = [];
  const controller = createComposerController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    transport: {
      requestJson: async (reqPath, body) => {
        calls.push({ reqPath, body });
        if (reqPath === "/api/read/projectTrust") {
          return {
            instanceId: "claude:wsl:test",
            instanceLabel: "Claude · wsl-elves-us",
            trustPath: "/mnt/e/code/junes/test",
            trusted: false,
          };
        }
        return { state: "completed", result: { threadId: "claude-new-1", turnId: "t-1" } };
      },
    },
  });

  // 1) 用户取消信任确认 -> 绝不发起 /api/action/create
  let promptArgs = null;
  const cancelled = await controller.submitMessage({
    creating: true,
    backend: "claude",
    instanceId: "claude:wsl:test",
    projectId: "proj-test",
    requireClaudeProjectTrust: true,
    confirmClaudeProjectTrust: async info => {
      promptArgs = info;
      return false;
    },
    draft: { text: "hello", model: "gpt-6.1-sol" },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(promptArgs?.trustPath, "/mnt/e/code/junes/test");
  assert.equal(calls.filter(c => c.reqPath === "/api/action/create").length, 0);

  // 2) 用户确认信任 -> /api/action/create 必须携带 trustProject=true 与 expectedProjectPath
  const ok = await controller.submitMessage({
    creating: true,
    backend: "claude",
    instanceId: "claude:wsl:test",
    projectId: "proj-test",
    requireClaudeProjectTrust: true,
    confirmClaudeProjectTrust: async () => true,
    draft: { text: "hello", model: "gpt-6.1-sol" },
  });
  assert.equal(ok.status, "completed");
  const createCall = calls.find(c => c.reqPath === "/api/action/create");
  assert.equal(createCall?.body?.trustProject, true);
  assert.equal(createCall?.body?.expectedProjectPath, "/mnt/e/code/junes/test");
});

test("WSL 实例项目路径显示发行版前缀与 Claude 历史终态同步长期回归（2026-12-18 补充 Bug 6）", async () => {
  const { threadLocation } = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/instances.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { MAIN_RECEIPT_OWNER_KEY, createReceiptStore, createSidebarStore, createThreadLiveStore, isThreadSliceActive, useSessionStore } =
    await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const instances = [
    { id: "codex:local", backend: "codex", distribution: "" },
    { id: "claude:wsl:elves-us", backend: "claude", wslDistribution: "wsl-elves-us" },
  ];
  assert.equal(
    threadLocation({ id: "t1", instanceId: "claude:wsl:elves-us", wslDistribution: "wsl-elves-us", cwd: "E:\\code\\junes\\test" }, instances),
    "wsl-elves-us · E:\\code\\junes\\test",
  );
  assert.equal(
    threadLocation({ id: "t2", instanceId: "claude:wsl:elves-us", cwd: "E:\\code\\junes\\test" }, instances),
    "wsl-elves-us · E:\\code\\junes\\test",
    "线程快照缺失 wslDistribution 时应经 instanceId 回查实例目录补齐 WSL 发行版前缀",
  );
  assert.equal(
    threadLocation({ id: "t3", instanceId: "codex:local", cwd: "E:\\code\\junes\\test" }, instances),
    "E:\\code\\junes\\test",
    "本机实例不拼接任何前缀标签",
  );

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /threadLocation\(mergedMeta,\s*sessionState\.instances\)/);

  // Claude claude/history/updated 携带 status: { type: "idle" } 时须同步解除运行态与停止按钮，thread/name/updated 支持 title 字段
  const threadLiveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  threadLiveStore.getState().ingestStatus("claude-t1", { status: { type: "active" } });
  receiptStore.getState().setActivity(MAIN_RECEIPT_OWNER_KEY, { busy: true, activeTurnId: "turn-1" });
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.activities?.busy, true);
  const bridge = createWorkspaceEventsBridge({
    sessionStore: useSessionStore,
    threadLiveStore,
    receiptStore,
    sidebarStore,
    resolveOwnerKeysForThread: () => [MAIN_RECEIPT_OWNER_KEY],
  });
  bridge.receive({
    method: "claude/history/updated",
    params: {
      threadId: "claude-t1",
      thread: { id: "claude-t1", status: { type: "idle" }, title: "询问颜色与输出格式偏好" },
      turns: [{ id: "turn-1", status: "completed", items: [] }],
    },
  });
  assert.equal(isThreadSliceActive(threadLiveStore.getState().byThreadId["claude-t1"]), false);
  assert.equal(Boolean(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.activities?.busy), false);

  bridge.receive({ method: "thread/name/updated", params: { threadId: "claude-t1", title: "自动命名新标题" } });
  assert.equal(threadLiveStore.getState().byThreadId["claude-t1"]?.thread?.title, "自动命名新标题");

  // 跨后端切换会话（Claude -> Codex -> Claude）必须重置主面板 requestsEpoch 门控，避免永久退役原后端全局 epoch 导致切回后问答/审批不再弹出
  const reqReceiptStore = createReceiptStore();
  reqReceiptStore.getState().ingestProtocolRequests(MAIN_RECEIPT_OWNER_KEY, [], {
    partition: "all",
    threadId: "claude-1",
    requestsEpoch: "claude-epoch-1",
    requestsRevision: 8,
  });
  reqReceiptStore.getState().resetOwnerRequests(MAIN_RECEIPT_OWNER_KEY);
  reqReceiptStore.getState().ingestProtocolRequests(MAIN_RECEIPT_OWNER_KEY, [], {
    partition: "all",
    threadId: "codex-1",
    requestsEpoch: "codex-epoch-1",
    requestsRevision: 2,
  });
  reqReceiptStore.getState().resetOwnerRequests(MAIN_RECEIPT_OWNER_KEY);
  const acceptedBack = reqReceiptStore
    .getState()
    .ingestProtocolRequests(
      MAIN_RECEIPT_OWNER_KEY,
      [{ id: "q-back", method: "item/tool/requestUserInput", params: { questions: [{ id: "q1", question: "偏好？" }] } }],
      {
        partition: "all",
        threadId: "claude-2",
        requestsEpoch: "claude-epoch-1",
        requestsRevision: 10,
      },
    );
  assert.equal(acceptedBack, true, "切回 Claude 后不得被旧 retiredRequestEpochs 静默拒收问答请求");
  assert.equal(reqReceiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.questions.length, 1);
});

test("2026-12-18 回归：全部 4 类引用标签取消 ... 省略改为 20px 右侧透明度渐隐，短文案保持实色不渐隐", async () => {
  const quoteOverflowMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/quoteOverflowObserver.ts");
  const { syncQuoteLabelOverflow, syncQuoteOverflowInRoot, QUOTE_OVERFLOW_ATTR } = quoteOverflowMod;

  // 1) 行为验证：仅当 scrollWidth > clientWidth + 1 时置 data-quote-overflow="true"，短文案移除属性保持实色
  const makeLabel = (clientWidth, scrollWidth) => {
    const attrs = new Map();
    return {
      clientWidth,
      scrollWidth,
      getAttribute: k => attrs.get(k) ?? null,
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: k => attrs.delete(k),
    };
  };
  const longEl = makeLabel(172, 290);
  const shortEl = makeLabel(80, 80);
  const boundaryEl = makeLabel(120, 121);
  const hiddenEl = makeLabel(0, 220);

  const count = syncQuoteOverflowInRoot({ querySelectorAll: () => [longEl, shortEl, boundaryEl, hiddenEl] });
  assert.equal(count, 1, "仅实际溢出且可见的长引用标签应计为溢出");
  assert.equal(longEl.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "长引用溢出时必须打上 data-quote-overflow=true");
  assert.equal(shortEl.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "未溢出的短引用不得触发渐隐遮罩");
  assert.equal(boundaryEl.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "1px 亚像素抖动容差内不得误判溢出");
  assert.equal(hiddenEl.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "隐藏态 0px 容器不得误标溢出");

  // 文本变短或容器变宽后自动撤销溢出标记
  longEl.scrollWidth = 150;
  assert.equal(syncQuoteLabelOverflow(longEl), false);
  assert.equal(longEl.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "恢复未溢出状态时必须移除 data-quote-overflow");

  // 2) PostCSS 样式核对：4 类引用标签均用 text-overflow: clip + 仅溢出时 20px 紧凑线性渐隐（无 ellipsis）
  const appSheet = loadUiStylesheet("app-workspace");
  for (const sel of [".inline-quote-label", ".quote-pill-label", ".message-quote-label"]) {
    const baseDecls = appSheet.getDeclarationEntries(sel);
    assert.ok(
      baseDecls.some(d => d.prop === "text-overflow" && d.value === "clip"),
      `${sel} 必须使用 text-overflow: clip 取消 "..." 省略号`,
    );
    assert.equal(
      baseDecls.some(d => d.prop === "text-overflow" && d.value === "ellipsis"),
      false,
      `${sel} 严禁保留 text-overflow: ellipsis`,
    );
    const fadeDecls = appSheet.getDeclarationEntries(`${sel}[data-quote-overflow="true"]`);
    assert.ok(
      fadeDecls.some(d => d.prop === "mask-image" && d.value.includes("calc(100% - 20px)") && d.value.includes("transparent 100%")),
      `${sel}[data-quote-overflow="true"] 必须应用方案 A 20px 右侧线性透明度渐隐`,
    );
  }

  // 3) 组件接入核对：ComposerChipsBar / ConversationPane / QuoteSelectionToolbar 移除 truncate 且 WorkspaceApp 挂载 observer
  const chipsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"), "utf8");
  const staticQuotesBarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/StaticUserQuotesBar.tsx"), "utf8");
  const toolbarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"), "utf8");
  const appSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  assert.doesNotMatch(chipsSrc, /quote-pill-label[^"]*truncate/, "顶部引用胶囊 .quote-pill-label 严禁继续挂 truncate");
  assert.doesNotMatch(staticQuotesBarSrc, /message-quote-label[^"]*truncate/, "已发送气泡引用条 .message-quote-label 严禁继续挂 truncate");
  assert.match(toolbarSrc, /message-quote-label min-w-0 overflow-hidden whitespace-nowrap/, "MessageQuotesBar 须统一使用 .message-quote-label 透明度渐隐");
  assert.match(appSrc, /installQuoteOverflowObserver\(root\)/, "WorkspaceApp 必须挂载统一引用溢出检测器");
});

test("2026-12-18 回归：上下文已压缩详情气泡与触发按钮字号样式对回 v0.1.3 基线", () => {
  const eventLineSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/TranscriptEventLine.tsx"), "utf8");
  assert.match(
    eventLineSrc,
    /transcript-event muted relative my-5[\s\S]*?text-\[0\.78571rem\] leading-\[1\.5\]/,
    "事件行须对回基线 style.css:2024 的 0.78571rem 字号、1.5 行高与 20px 上下外边距",
  );
  assert.match(
    eventLineSrc,
    /transcript-event-info[\s\S]*?h-\[var\(--control-inline-size,28px\)\] w-\[var\(--control-inline-size,28px\)\][\s\S]*?rounded-full/,
    "信息图标按钮须对回基线 28px 圆形样式，不显示圆角灰方块底",
  );
  assert.match(
    eventLineSrc,
    /data-role="transcript-event-tooltip"[\s\S]*?rounded-\[12px\][\s\S]*?px-3 py-2\.5[\s\S]*?text-\[length:var\(--control-font-size-sm,12px\)\] leading-\[1\.65\][\s\S]*?tabular-nums/,
    "压缩/事件详情气泡须对回基线 --control-font-size-sm(12px)、1.65 行高、10px 12px 内边距、12px 圆角与 tabular-nums",
  );
  assert.match(eventLineSrc, /HOVER_POPUP_DELAY_MS/, "事件详情气泡 hover 弹出须遵循 300ms 最小延迟规范");
  assert.match(eventLineSrc, /title=\{pinnableTooltip \? undefined : resolvedDescription\}/, "启用自定义气泡时不得挂原生 title 造成双弹窗");
});

test("2026-12-18 回归：会话工具调用展示对回 v0.1.3 基线且保留新版代码高亮与 diff 块效果", () => {
  // 1) Antigravity 内置工具图标与中文标题映射（对回基线 item-presentation.js:305-352）
  const agyRead = genericToolPresentation({
    kind: "dynamicToolCall",
    source: "antigravity",
    tool: "read_file",
    arguments: { Path: "E:\\code\\temp\\screenshot.png" },
  });
  assert.deepEqual(agyRead, { icon: "eye", description: "读取文件 · screenshot.png", explore: true });

  const agyEdit = genericToolPresentation({
    kind: "dynamicToolCall",
    source: "antigravity",
    tool: "edit_file",
    arguments: { Path: "E:/code/user-overrides.json" },
  });
  assert.deepEqual(agyEdit, { icon: "edit", description: "修改文件 · user-overrides.json" });

  const agyGrep = genericToolPresentation({
    kind: "dynamicToolCall",
    source: "antigravity",
    tool: "grep_search",
    arguments: { Query: "fastsh", SearchPath: "E:/code/src" },
  });
  assert.deepEqual(agyGrep, { icon: "search", description: "搜索 · “fastsh” · src", explore: true });

  const agyList = genericToolPresentation({
    kind: "dynamicToolCall",
    source: "antigravity",
    tool: "list_dir",
    arguments: { DirectoryPath: "E:/code/docs" },
  });
  assert.deepEqual(agyList, { icon: "folderClosed", description: "列出目录 · docs", explore: true });

  const agyTimer = genericToolPresentation({
    kind: "dynamicToolCall",
    source: "antigravity",
    tool: "schedule",
    backgroundKind: "timer",
    backgroundStatus: "completed",
  });
  assert.deepEqual(agyTimer, { icon: "recent", description: "定时器已触发" });

  // 2) Claude 内置工具图标与中文标题映射（对回基线 item-presentation.js:255-304）
  assert.deepEqual(
    genericToolPresentation({
      kind: "dynamicToolCall",
      source: "claude",
      tool: "Read",
      arguments: { file_path: "/home/u/README.md" },
    }),
    { icon: "eye", description: "读取文件 · README.md", explore: true },
  );
  assert.deepEqual(
    genericToolPresentation({
      kind: "dynamicToolCall",
      source: "claude",
      tool: "Skill",
      arguments: { skill: "fastsh" },
    }),
    { icon: "sparkles", description: "使用技能 · fastsh" },
  );
  assert.deepEqual(
    genericToolPresentation({
      kind: "dynamicToolCall",
      source: "claude",
      tool: "TaskCreate",
      arguments: { subject: "验证工具对齐" },
    }),
    { icon: "queue", description: "创建任务 · 验证工具对齐" },
  );

  // 3) MCP 外部工具 arguments.title 优先（如 Run mcp_fastsh_run），缺失时回退可读中点名
  assert.deepEqual(
    genericToolPresentation({
      kind: "tool",
      server: "fastsh",
      tool: "run",
      arguments: { title: "Run mcp_fastsh_run", cmd: "echo hi" },
    }),
    { icon: "settings", description: "Run mcp_fastsh_run" },
  );
  assert.deepEqual(
    genericToolPresentation({
      kind: "tool",
      server: "fastsh",
      tool: "run",
      arguments: { cmd: "echo hi" },
    }),
    { icon: "settings", description: "fastsh · run" },
  );

  // 4) 折叠摘要行区分内置工具与外部集成（绝不把 read_file 拼成“fastsh和read_file 集成”）
  const builtinStep = {
    id: "st-read",
    kind: "dynamicToolCall",
    title: "读取文件 · screenshot.png",
    status: "completed",
    source: "antigravity",
    tool: "read_file",
    arguments: { Path: "E:\\screenshot.png" },
  };
  const mcpStep = {
    id: "st-mcp",
    kind: "tool",
    title: "Run mcp_fastsh_run",
    status: "completed",
    server: "fastsh",
    tool: "run",
    arguments: { title: "Run mcp_fastsh_run" },
  };
  const fileStep = {
    id: "st-file",
    kind: "fileChange",
    title: "文件变更 · user-overrides.json",
    status: "completed",
    paths: ["E:\\user-overrides.json"],
  };
  assert.equal(isBuiltinToolStep(builtinStep), true);
  assert.equal(isBuiltinToolStep(mcpStep), false);
  assert.equal(resolveIntegrationToolName(mcpStep), "fastsh");
  const summary = summarizeActivitySteps([mcpStep, builtinStep, fileStep], false);
  assert.equal(summary.text, "已使用 fastsh 集成浏览了文件编辑了多个文件");
  assert.equal(summary.icon, "settings");

  // 5) extractToolResultParts：嵌套 JSON 解包、structuredContent、图片与错误提取
  const nestedJson = JSON.stringify({
    content: [{ type: "text", text: JSON.stringify({ content: [{ type: "text", text: "Showing binary file of type image/png" }] }) }],
  });
  const parts = extractToolResultParts({
    result: {
      content: [
        { type: "text", text: nestedJson },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    },
  });
  assert.deepEqual(parts, [
    { type: "text", text: "Showing binary file of type image/png" },
    { type: "image", source: "data:image/png;base64,AAAA" },
  ]);
  assert.deepEqual(extractToolResultParts({ error: { message: "工具超时" } }), [{ type: "text", text: "工具超时" }]);

  // 6) 命令工具辅助函数：Skill 识别（Get-Content -LiteralPath 与原生 surface）、commandActions 去壳、后台状态文案与失败判定
  assert.deepEqual(
    detectSkillReadInfo({
      type: "commandExecution",
      command: "Get-Content -Raw -LiteralPath 'C:\\Users\\u\\.agents\\skills\\fastsh\\SKILL.md'",
    }),
    { name: "fastsh", path: "C:\\Users\\u\\.agents\\skills\\fastsh\\SKILL.md" },
  );
  assert.deepEqual(
    detectSkillReadInfo({
      type: "commandExecution",
      toolSurface: { kind: "skillRead", skillName: "fastsh" },
    }),
    { name: "fastsh", path: "" },
  );
  assert.equal(
    extractCommandText({
      command: "powershell.exe -Command ls -la",
      commandActions: [{ type: "unknown", command: "ls -la" }],
    }),
    "ls -la",
  );
  assert.equal(formatBackgroundCommandLabel("running"), "已转入后台");
  assert.equal(formatBackgroundCommandLabel("completed"), "后台已完成");
  assert.equal(isGenericToolFailed({ status: "completed", result: { isError: true } }), true);
  assert.equal(isGenericToolFailed({ status: "completed", success: false }), true);

  // 7) projectTurnsToTranscript 端到端投影：通用工具保留 resultParts 且 fileChange 保留新版 diff 代码块
  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "turn-tools-parity",
      status: "completed",
      items: [
        {
          id: "mcp-1",
          type: "mcpToolCall",
          status: "completed",
          server: "fastsh",
          tool: "run",
          arguments: { title: "Run mcp_fastsh_run", cmd: "echo ok" },
          result: { content: [{ type: "text", text: "exportedAt: 2026-12-18" }] },
        },
        {
          id: "agy-read-1",
          type: "dynamicToolCall",
          status: "completed",
          source: "antigravity",
          tool: "read_file",
          arguments: { Path: "E:\\code\\screenshot.png" },
          contentItems: [{ type: "inputText", text: "Showing binary file of type image/png" }],
        },
        {
          id: "fc-1",
          type: "fileChange",
          status: "completed",
          changes: [{ path: "E:\\code\\user-overrides.json", diff: "@@ -1,1 +1,1 @@\n-a\n+b" }],
        },
      ],
    },
  ]);
  const activityRow = projected.find(it => it.role === "activity");
  assert.ok(activityRow, "工具调用必须投影为活动组");
  const steps = activityRow.activitySteps ?? [];
  assert.equal(steps.length, 3);
  assert.equal(steps[0].title, "Run mcp_fastsh_run");
  assert.deepEqual(steps[0].resultParts, [{ type: "text", text: "exportedAt: 2026-12-18" }]);
  assert.equal(steps[1].title, "读取文件 · screenshot.png");
  assert.deepEqual(steps[1].resultParts, [{ type: "text", text: "Showing binary file of type image/png" }]);
  assert.match(steps[2].detail ?? "", /^```diff\n--- E:\\code\\user-overrides\.json\n/, "fileChange 必须继续保留新版 diff 代码块渲染输入");

  // 8) 视图层源码契约：通用工具展开不渲染入参 JSON、含「纯文本」与「显示更多输出」，同时保留 fileChange 新版 MarkdownView diff 渲染
  const convDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation");
  const activitySrc = readFileSync(path.join(convDir, "ActivityGroup.tsx"), "utf8");
  const toolOutputsSrc = readFileSync(path.join(convDir, "ToolOutputViews.tsx"), "utf8");
  const itemViewsSrc = readFileSync(path.join(convDir, "MessageItemViews.tsx"), "utf8");
  assert.equal(activitySrc.includes("step.argumentsText"), false, "ActivityGroup 展开通用工具严禁再渲染原始入参 JSON");
  assert.equal(itemViewsSrc.includes("{toolCall.argumentsText ?"), false, "ToolCallDetailCard 展开严禁再渲染原始入参 JSON");
  assert.match(activitySrc, /<GenericToolOutputBody[\s\S]*?parts=\{step\.resultParts\}/, "ActivityGroup 通用工具展开必须走 GenericToolOutputBody");
  assert.match(
    activitySrc,
    /kind === "fileChange"[\s\S]*?<MarkdownView text=\{step\.detail\}/,
    "ActivityGroup 必须保留 fileChange 新版 MarkdownView diff 效果",
  );
  assert.match(toolOutputsSrc, /tool-result-label[\s\S]*?纯文本/, "GenericToolOutputBody 必须渲染基线「纯文本」顶栏");
  assert.match(toolOutputsSrc, /显示更多输出/, "CommandShellBlock 与 GenericToolOutputBody 必须支持 20,000 字分页按钮");
  // 9) 用户确认缩进规则（2026-12-18）：.command-group-panel 左缩进 22px（无竖线），第 3 层 .tool-body 二级缩进统一 0px
  assert.match(activitySrc, /command-group-panel[^"]*pl-\[22px\]/, "工具展开子项列表 .command-group-panel 必须使用 22px 左缩进（对齐 16px 图标 + 6px 间距）");
  assert.doesNotMatch(activitySrc, /command-group-panel[^"]*border-l/, "用户确认工具展开列表不显示左侧参考竖线");
  assert.doesNotMatch(activitySrc, /tool-body[^"]*pl-5/, "第 3 层 .tool-body 二级缩进必须保持 0px，不得叠加 pl-5");
});

test("2026-12-18 回归：projectTurnsToTranscript 优先消费服务端 displayText / quotePromptText 并透传粘贴文件胶囊", () => {
  const pastedPath = "C:\\Users\\junes\\.elves\\desktop-input-files\\ca49a7756\\1b72bec6\\0\\pasted-text-1.txt";
  const rawWithPath = `这个就是\n\n附加的本地文件和文件夹：\n"${pastedPath.replace(/\\/g, "\\\\")}"`;

  const projected = viewProjectors.projectTurnsToTranscript([
    {
      id: "turn-paste-1",
      status: "completed",
      items: [
        {
          id: "u-paste-ok",
          type: "userMessage",
          content: [{ type: "text", text: rawWithPath }],
          displayText: "这个就是",
          fileAttachments: [{ kind: "file", name: "pasted-text-1.txt", path: pastedPath, size: 1073225 }],
        },
        {
          id: "u-file-only",
          type: "userMessage",
          content: [{ type: "text", text: `\n\n附加的本地文件和文件夹：\n"${pastedPath.replace(/\\/g, "\\\\")}"` }],
          displayText: "",
          fileAttachments: [{ kind: "file", name: "pasted-text-1.txt", path: pastedPath, size: 1073225 }],
        },
        {
          id: "u-invalidated",
          type: "userMessage",
          content: [{ type: "text", text: rawWithPath }],
          displayText: null,
          fileAttachments: [],
        },
        {
          id: "u-quoted",
          type: "userMessage",
          content: [{ type: "text", text: "> 原文引用\n\n只看这里" }],
          displayText: "> 原文引用\n\n只看这里",
          quotePromptText: "只看这里",
          quotedReferences: [{ id: "q1", kind: "message", placement: "top", preview: "原文引用" }],
        },
      ],
    },
  ]);

  const okMsg = projected.find(it => it.id === "u-paste-ok");
  assert.ok(okMsg);
  assert.equal(okMsg.text, "这个就是", "必须优先展示服务端剥离路径后的 displayText");
  assert.equal(okMsg.rawTextForQuoteUnwrap, rawWithPath, "必须保留原生完整正文供行内编辑脱壳");
  assert.equal(okMsg.attachments?.length, 1);
  assert.equal(okMsg.attachments?.[0]?.name, "pasted-text-1.txt");

  const fileOnlyMsg = projected.find(it => it.id === "u-file-only");
  assert.ok(fileOnlyMsg);
  assert.equal(fileOnlyMsg.text, "", "纯粘贴文件发送时 displayText 为空串，不得回退渲染尾部路径块");
  assert.equal(fileOnlyMsg.attachments?.length, 1);

  const invalidatedMsg = projected.find(it => it.id === "u-invalidated");
  assert.ok(invalidatedMsg);
  assert.equal(invalidatedMsg.text, rawWithPath, "服务端显式置 displayText: null 撤回失效附件时必须保留完整原文");
  assert.equal(invalidatedMsg.attachments, undefined);

  const quotedMsg = projected.find(it => it.id === "u-quoted");
  assert.ok(quotedMsg);
  assert.equal(quotedMsg.text, "只看这里", "带 quotedReferences 且有 quotePromptText 时必须优先展示纯提问正文");
  assert.equal(quotedMsg.rawTextForQuoteUnwrap, "> 原文引用\n\n只看这里");
});

test("2026-12-18 回归：目标卡操作、排队行更多菜单与正文工具/看图折叠头悬停保持透明无灰底", () => {
  const convDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation");
  const goalSrc = readFileSync(path.join(convDir, "GoalBannerCard.tsx"), "utf8");
  const queueSrc = readFileSync(path.join(convDir, "QueueSection.tsx"), "utf8");
  const itemViewsSrc = readFileSync(path.join(convDir, "MessageItemViews.tsx"), "utf8");
  const helpersSrc = readFileSync(path.join(convDir, "ConversationPaneHelpers.tsx"), "utf8");

  const goalControlsSlice = goalSrc.slice(goalSrc.indexOf('data-role="goal-controls"'), goalSrc.indexOf('data-role="goal-recovery-row"'));
  assert.doesNotMatch(goalControlsSlice, /variant="ghost"/, "目标卡操作按钮不得再使用带 hover 灰底的 variant='ghost'");
  assert.match(goalControlsSlice, /variant="plain"[\s\S]*?aria-label="停止目标"/, "目标卡操作按钮须统一使用 variant='plain'");
  assert.doesNotMatch(queueSrc, /queued-menu-button[^"]*hover:(?:enabled:)?bg-hover/, "待发送队列「…」图标按钮悬停不得叠加灰底");
  assert.doesNotMatch(itemViewsSrc, /tool-item[\s\S]{0,600}hover:bg-hover/, "正文工具折叠卡头悬停不得叠加灰底");
  assert.doesNotMatch(helpersSrc, /image-view-item[\s\S]{0,420}hover:bg-hover/, "正文看图折叠头悬停不得叠加灰底");
});
