import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  collectClassExprStrings,
  collectStaticStrings,
  collectTopLevelConstStrings,
  findCalls as findAstCalls,
  findJsxOpenings as findAstJsxOpenings,
  getExportedNames,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath as getAstMemberPath,
  getObjProp,
  getPropertyKeyName,
  getStaticStringValue,
  hasAstNode,
  jsxNameOf,
  parseTsxFile,
  unwrapParens,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { loadHarnessCss, loadUiStylesheet, parseCss } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { formatExactTokenCount, formatQuotaResetCompact, formatQuotaResetDetailed, formatTokenCount, maskAccountEmail } from "../assets/harness/format.js";

const tsAstParentsCache = new WeakMap();
function parseTsxAst(relPath) {
  const parsed = parseTsxFile(path.join(REPO_ROOT, relPath));
  let parents = tsAstParentsCache.get(parsed.program);
  if (!parents) {
    parents = new WeakMap();
    walkAst(parsed.program, (node, parent) => {
      if (parent) parents.set(node, parent);
    });
    tsAstParentsCache.set(parsed.program, parents);
  }
  return { ...parsed, parents };
}
const astNodeText = (ast, node) =>
  node && typeof node.start === "number" && typeof node.end === "number" ? ast.sourceText.slice(node.start, node.end) : "";
const getMemberPath = node => (node?.type?.startsWith("JSX") ? jsxNameOf(node) || null : getAstMemberPath(node));
function getJsxAttrValueNode(openingEl, attrName) {
  const attr = getJsxAttr(openingEl, attrName);
  if (!attr) return undefined;
  if (!attr.value) return true;
  if (attr.value.type === "JSXExpressionContainer") return unwrapParens(attr.value.expression);
  return attr.value;
}
const getJsxAttrString = (openingEl, attrName) => (getJsxAttr(openingEl, attrName)?.value ? getJsxStaticAttrText(openingEl, attrName) : null);
const collectStringLiterals = (node, constStrings = null, out = []) => collectStaticStrings(node, constStrings, out);
const collectConstStrings = ast => collectTopLevelConstStrings(ast.program);
const findJsxOpenings = (ast, pred) => findAstJsxOpenings(ast?.program ?? ast, pred ? (_name, el) => pred(el) : null);
const findCalls = (ast, pred) => findAstCalls(ast?.program ?? ast, pred ? (_path, node) => pred(node) : null);
function hasAncestor(ast, node, pred) {
  let cur = ast.parents.get(node);
  while (cur) {
    if (pred(cur)) return true;
    cur = ast.parents.get(cur);
  }
  return false;
}
const isInsideJsxTag = (ast, node, tagName) => hasAncestor(ast, node, anc => anc.type === "JSXElement" && jsxNameOf(anc.openingElement?.name) === tagName);
const getJsxClassText = (openingEl, constStrings = null) => [...getJsxClassTokens(openingEl, constStrings)].join(" ");
const hasClassToken = (classText, token) => classText.split(/\s+/).includes(token);
function hasHtmlClass(html, token) {
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) {
    if (m[1].split(/\s+/).includes(token)) return true;
  }
  return false;
}
const hasHoverBgToken = classText => /(?:^|\s)(?:\[[^\]]*\]:)?hover:(?:enabled:)?bg-/.test(classText);
const hasImportName = (ast, sourceValue, importedName) =>
  (ast.program?.body || []).some(
    node =>
      node.type === "ImportDeclaration" &&
      node.source?.value === sourceValue &&
      (node.specifiers || []).some(s => s.type === "ImportSpecifier" && (s.imported?.name ?? s.imported?.value) === importedName),
  );
const hasExportName = (ast, name) => getExportedNames(ast.program).has(name);

const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationModel.ts");
const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const protocolComposerRules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
const protocolMetrics = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
const protocolSendRules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/session-send-rules.ts");
const protocolQueueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
const protocolGoalState = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
const { buildReceiptTargetKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const targetPending = (store, ownerKey, threadId) => store.getState().getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }));

const {
  ACTIVITY_CROSSFADE_MS,
  ACTIVITY_DWELL_EPSILON_MS,
  ACTIVITY_DWELL_MS,
  ACTIVITY_DWELL_TIMER_JITTER_MS,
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
  hasActivityDisplayStateChanged,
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
  resolveActiveDockLayer,
  resolveActivityCrossfadeFallbackMs,
  resolveActivityCrossfadeMs,
  resolveActivityExitStartOpacity,
  resolveActivityExitingTitleWidthPx,
  resolveApprovalDockCollapsedHeightPx,
  resolveCompactionBannerState,
  resolveComposerReasoningEffortOptions,
  resolveIntegrationToolName,
  resolvePaneCapabilities,
  sanitizeQuestionIntro,
  shouldCrossfadeActivityTitle,
  shouldResetActivityDwellTimer,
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

/* ---------- 4. 过程摘要 / 活动分组流式平滑（N1-D 840ms 档：840ms / 320ms / 560ms 退 / 120ms+680ms 入） ---------- */

test("过程摘要流式平滑：840ms 锁定跳过中间态不积压、320ms 空窗思考回退、680ms 扫换与 reducedMotion 归零", () => {
  assert.equal(ACTIVITY_DWELL_MS, 840);
  assert.equal(ACTIVITY_DWELL_EPSILON_MS, 12);
  assert.equal(ACTIVITY_DWELL_TIMER_JITTER_MS, 10);
  assert.equal(THINKING_FALLBACK_DELAY_MS, 320);
  assert.equal(ACTIVITY_CROSSFADE_MS, 680);
  assert.equal(resolveActivityCrossfadeMs(false), 680);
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

  // 100ms 后快速切到 step2，随后 200ms 时又切到 step3 -> 均未满 840ms，尾帧合并仅保留 step3（不排队重播 step2）
  const step2 = summarizeActivitySteps([{ id: "s2", kind: "fileChange", title: "修改模型", status: "running" }], true);
  const t1 = computeActivityDisplayTransition({ current: t0.nextState, target: step2, nowMs: 1100 });
  assert.equal(t1.action, "schedule-wait");
  assert.equal(t1.waitMs, 740);
  assert.equal(t1.nextState.committed?.text, "正在运行命令");
  assert.equal(t1.nextState.pending?.text, "正在修改文件");

  const step3 = summarizeActivitySteps([{ id: "s3", kind: "webSearch", title: "查询规范", status: "running" }], true);
  const t2 = computeActivityDisplayTransition({ current: t1.nextState, target: step3, nowMs: 1200 });
  assert.equal(t2.action, "schedule-wait");
  assert.equal(t2.waitMs, 640);
  assert.equal(t2.nextState.pending?.text, "正在搜索网页", "停留期内尾帧合并，不排队重播 step2");

  // 到期冲刷后以 680ms 入场柔边扫换切换至 step3
  const flushed = flushPendingActivityTransition(t2.nextState, 1840, false);
  assert.equal(flushed.action, "commit-crossfade");
  assert.equal(flushed.crossfadeMs, 680);
  assert.equal(flushed.nextState.committed?.text, "正在搜索网页");

  // 工具完成进入空窗兜底「正在思考」：即便距上次提交已超过 840ms，仍须至少等待 320ms 吸收短间隙
  const idleGap = summarizeActivitySteps([{ id: "s3", kind: "webSearch", title: "查询规范", status: "completed" }], true);
  assert.equal(idleGap.kind, "idle-gap-thinking");
  assert.equal(idleGap.text, "正在思考");
  const tGap1 = computeActivityDisplayTransition({ current: flushed.nextState, target: idleGap, nowMs: 5000, gapKey: "gap-s3" });
  assert.equal(tGap1.action, "schedule-wait");
  assert.equal(tGap1.waitMs, 320);

  // 同空窗期间 120ms 后重复触发重渲染：沿用原 idleGapSinceMs，剩余 200ms 不饿死
  const tGap2 = computeActivityDisplayTransition({ current: tGap1.nextState, target: idleGap, nowMs: 5120, gapKey: "gap-s3" });
  assert.equal(tGap2.action, "schedule-wait");
  assert.equal(tGap2.waitMs, 200);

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

  // 对齐 6072e9be6 activity.js:21,239：剩余停留 <=12ms 直接提交过渡；13ms 仍挂起等待
  const tEpsWait = computeActivityDisplayTransition({ current: t0.nextState, target: step2, nowMs: 1827 });
  assert.equal(tEpsWait.action, "schedule-wait");
  assert.equal(tEpsWait.waitMs, 13);
  const tEpsCommit = computeActivityDisplayTransition({ current: t0.nextState, target: step2, nowMs: 1828 });
  assert.equal(tEpsCommit.action, "commit-crossfade");
  assert.equal(tEpsCommit.waitMs, 0);
  assert.equal(tEpsCommit.crossfadeMs, 680);
  assert.equal(tEpsCommit.nextState.committed?.text, "正在修改文件");

  // 对齐 6072e9be6 activity.js:249：定时器到期差值 <=10ms 复用原定时器，超过 10ms 或无在途定时器时重建
  assert.equal(shouldResetActivityDwellTimer(false, 1420, 1420), true);
  assert.equal(shouldResetActivityDwellTimer(true, 1420, 1430), false);
  assert.equal(shouldResetActivityDwellTimer(true, 1420, 1410), false);
  assert.equal(shouldResetActivityDwellTimer(true, 1420, 1431), true);

  // 对齐 6072e9be6 activity.js:161-163：退场旧标题宽度在容器 >48px 时按 groupWidth - 40 封顶
  assert.equal(resolveActivityExitingTitleWidthPx(0, 200), null);
  assert.equal(resolveActivityExitingTitleWidthPx(120, 300), 120);
  assert.equal(resolveActivityExitingTitleWidthPx(240, 200), 160);
  assert.equal(resolveActivityExitingTitleWidthPx(120, 48), 120);

  // 标题交叉淡换判定：仅文案变化或 reasoning 星号解析态变化时才触发标题淡换，纯图标变化不叠印同文残影
  assert.equal(shouldCrossfadeActivityTitle(null, step1), false);
  assert.equal(shouldCrossfadeActivityTitle(step1, null), false);
  assert.equal(shouldCrossfadeActivityTitle(step1, step2), true);
  assert.equal(
    shouldCrossfadeActivityTitle({ ...step1, icon: "terminal" }, { ...step1, icon: "settings" }),
    false,
    "仅图标变化且文案一致时不得触发标题叠影淡换",
  );
  assert.equal(
    shouldCrossfadeActivityTitle({ ...reasonA, text: "思考", kind: "reasoning" }, { ...summaryDone, text: "思考", kind: "summary" }),
    false,
    "无星号强调且文案完全一致时不得原地闪烁淡换",
  );
  assert.equal(
    shouldCrossfadeActivityTitle({ ...reasonA, text: "**思考**", kind: "reasoning" }, { ...summaryDone, text: "**思考**", kind: "summary" }),
    true,
    "带星号强调且 reasoning/summary 渲染态变化时应触发标题淡换",
  );

  // 过渡打断起始不透明度与兜底超时（N1-D 840ms 档：常规满不透明度 1，兜底覆盖入场延迟 120ms + 入场 680ms + 120ms）
  assert.equal(resolveActivityExitStartOpacity(null), 1);
  assert.equal(resolveActivityExitStartOpacity(1), 1);
  assert.equal(resolveActivityExitStartOpacity(0.42), 0.42);
  assert.equal(resolveActivityExitStartOpacity(0.05), 0, "隐身段（<=0.05）被打断应跳过残影避免闪现未见步骤");
  assert.equal(resolveActivityExitStartOpacity(0), 0);
  assert.equal(resolveActivityExitStartOpacity(-0.3), 0);
  assert.equal(resolveActivityCrossfadeFallbackMs(680), 920);
  assert.equal(resolveActivityCrossfadeFallbackMs(0), 680);

  // 高频流式 noop 状态差异判定：仅可见字段或 pending 真正变化时才触发 React 状态更新
  const noopSame = computeActivityDisplayTransition({ current: t0.nextState, target: { ...step1 }, nowMs: 1050 });
  assert.equal(noopSame.action, "noop");
  assert.equal(hasActivityDisplayStateChanged(t0.nextState, noopSame.nextState), false);
  const noopDescChanged = computeActivityDisplayTransition({
    current: t0.nextState,
    target: { ...step1, description: "2 条命令" },
    nowMs: 1060,
  });
  assert.equal(noopDescChanged.action, "noop");
  assert.equal(hasActivityDisplayStateChanged(t0.nextState, noopDescChanged.nextState), true);
  assert.equal(hasActivityDisplayStateChanged(t0.nextState, t1.nextState), true);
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
  const convRelDir = "apps/elves-workspace/src/workspace/conversation";
  const convDir = path.join(REPO_ROOT, convRelDir);
  const files = readdirSync(convDir).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  for (const requiredFile of ["conversationModel.ts", "ActivityGroup.tsx", "ApprovalDock.tsx", "PromptComposer.tsx", "ConversationPane.tsx", "index.ts"]) {
    assert.ok(files.includes(requiredFile), `缺少必备交付文件：${requiredFile}`);
  }

  // 1-4. 全目录 AST 边界扫描：零 dangerouslySetInnerHTML、零 OPT-016、零 Codex App 桥接、零禁用旧术语
  const forbiddenScope = ["OPT-016", "会话内容搜索", "会话搜索"];
  const forbiddenBridges = new Set(["cdpBridge", "desktopOwner", "followerIpc", "codexAppBridge", "injectRenderer"]);
  const forbiddenTerms = ["推理等级", "思考等级", "思路深度"];
  for (const name of files) {
    const raw = readFileSync(path.join(convDir, name), "utf8");
    assert.equal(raw.includes("dangerouslySetInnerHTML"), false, `${name} 严禁使用 dangerouslySetInnerHTML`);
    for (const term of forbiddenTerms) assert.equal(raw.includes(term), false, `${name} 严禁使用禁用旧术语：${term}`);
    const ast = parseTsxAst(`${convRelDir}/${name}`);
    walkAst(ast.program, node => {
      if (node.type === "Identifier" && forbiddenBridges.has(node.name)) {
        assert.fail(`${name} 严禁包含 Codex App 桥接代码：${node.name}`);
      }
      if (node.type === "MemberExpression" && getMemberPath(node) === "window.codexApp") {
        assert.fail(`${name} 严禁包含 Codex App 桥接代码：window.codexApp`);
      }
      const lit =
        node.type === "Literal" && typeof node.value === "string"
          ? node.value
          : node.type === "TemplateElement"
            ? (node.value?.cooked ?? "")
            : node.type === "JSXText"
              ? node.value
              : null;
      if (lit !== null) {
        for (const f of forbiddenScope) assert.equal(lit.includes(f), false, `${name} 严禁包含范围外功能标识：${f}`);
        for (const b of forbiddenBridges) assert.equal(lit.includes(b), false, `${name} 严禁包含 Codex App 桥接标识：${b}`);
      }
    });
  }

  // 5. 核心组件结构契约（AST + CSS 关键帧校验）
  const paneAst = parseTsxAst(`${convRelDir}/ConversationPane.tsx`);
  const poolAst = parseTsxAst(`${convRelDir}/MainTranscriptKeepAlivePool.tsx`);
  const dockAst = parseTsxAst(`${convRelDir}/ApprovalDock.tsx`);
  const composerAst = parseTsxAst(`${convRelDir}/PromptComposer.tsx`);
  const controlsAst = parseTsxAst(`${convRelDir}/PromptComposerControls.tsx`);
  const activityAst = parseTsxAst(`${convRelDir}/ActivityGroup.tsx`);
  const toolbarAst = parseTsxAst(`${convRelDir}/ComposerToolbarMenus.tsx`);
  const modelListAst = parseTsxAst(`${convRelDir}/ComposerModelOptionsList.tsx`);
  const footerAst = parseTsxAst(`${convRelDir}/ComposerFooterBar.tsx`);
  const bannersAst = parseTsxAst(`${convRelDir}/ComposerBanners.tsx`);
  const autocompleteAst = parseTsxAst(`${convRelDir}/ComposerAutocompleteMenu.tsx`);
  const queueAst = parseTsxAst(`${convRelDir}/QueueSection.tsx`);
  const activitySmoothAst = parseTsxAst(`${convRelDir}/useActivitySmoothedDisplay.ts`);
  const bridgeAst = parseTsxAst(`${convRelDir}/prosemirrorPromptBridge.ts`);
  const indexAst = parseTsxAst(`${convRelDir}/index.ts`);
  const staticQuotesAst = parseTsxAst(`${convRelDir}/StaticUserQuotesBar.tsx`);
  const lifecycleAst = parseTsxAst(`${convRelDir}/usePromptComposerLifecycle.tsx`);

  assert.ok(hasImportName(paneAst, "./MainTranscriptKeepAlivePool", "MainTranscriptKeepAlivePool"), "ConversationPane 必须集成 MainTranscriptKeepAlivePool");
  assert.ok(hasImportName(poolAst, "../../engines/virtual", "VirtualizedTranscript") || findJsxOpenings(poolAst, el => getMemberPath(el.name) === "VirtualizedTranscript").length > 0, "MainTranscriptKeepAlivePool 必须集成 VirtualizedTranscript");
  assert.ok(findJsxOpenings(paneAst, el => getMemberPath(el.name) === "MarkdownView").length > 0, "ConversationPane 必须集成 MarkdownView");
  assert.ok(hasImportName(paneAst, "@elves/ui", "ContextMenuItem") || findJsxOpenings(paneAst, el => getMemberPath(el.name) === "ContextMenu").length > 0, "ConversationPane 必须集成消息右键 ContextMenu");
  assert.ok(
    findJsxOpenings(paneAst, el => getJsxAttrString(el, "data-role") === "composer-dock-stage" || getJsxClassText(el).includes("composer-dock-stage")).length > 0,
    "底部停靠区必须挂载在文档流 .composer-dock-stage 内",
  );
  const paneLabels = new Set();
  walkAst(paneAst.program, node => {
    const s = getStaticStringValue(node);
    if (s !== null) paneLabels.add(s);
  });
  for (const label of ["编辑并从此处重发", "引用所选内容", "复制全文"]) {
    assert.ok(paneLabels.has(label), `消息右键菜单必须包含「${label}」入口`);
  }

  const dockClassTexts = findJsxOpenings(dockAst).map(el => getJsxClassText(el));
  assert.ok(dockClassTexts.some(c => hasClassToken(c, "h-[38px]")), "ApprovalDock 折叠胶囊条必须固定高 38px");
  assert.ok(dockClassTexts.some(c => hasClassToken(c, "h-[34px]")), "ApprovalDock 移动端操作条必须固定高 34px");
  assert.ok(dockClassTexts.some(c => c.includes("approval-mobile-sheet")), "ApprovalDock 移动端必须提供底部审批操作表");
  assert.ok(dockClassTexts.some(c => c.includes("approval-split-button")) || findJsxOpenings(dockAst, el => getJsxAttrString(el, "data-role") === "approval-split-button").length > 0 || dockAst.sourceText.includes("approval-split-button"), "ApprovalDock PC 端必须提供 Split Button 审批");
  for (const el of findJsxOpenings(dockAst)) {
    const cls = getJsxClassText(el);
    if (hasClassToken(cls, "approval-card")) assert.equal(hasClassToken(cls, "absolute"), false, "ApprovalDock 卡片严禁绝对定位遮挡上方正文");
  }

  assert.ok(hasImportName(composerAst, "./PromptComposerControls", "ComposerAddMenuButton") || findJsxOpenings(composerAst, el => getMemberPath(el.name) === "ComposerAddMenuButton").length > 0 || findJsxOpenings(controlsAst, el => getMemberPath(el.name) === "ComposerAddMenuButton").length > 0, "PromptComposer 必须挂载 + 菜单");
  for (const tag of ["ComposerModelEffortMenu", "ContextUsageRingButton", "ComposerFooterBar"]) {
    assert.ok(
      findJsxOpenings(composerAst, el => getMemberPath(el.name) === tag).length > 0 ||
        findJsxOpenings(controlsAst, el => getMemberPath(el.name) === tag).length > 0,
      `PromptComposer 必须挂载 ${tag}`,
    );
  }
  const hasCreatePm = [composerAst, controlsAst].some(a => {
    let hit = false;
    walkAst(a.program, n => {
      if (n.type === "Identifier" && n.name === "createPromptEditor") hit = true;
    });
    return hit;
  });
  assert.ok(hasCreatePm, "PromptComposer 必须提供 ProseMirror 桥接适配器");
  assert.ok(findCalls(composerAst, c => getMemberPath(c.callee) === "syncComposerAutocompleteAria").length > 0 || findCalls(controlsAst, c => getMemberPath(c.callee) === "syncComposerAutocompleteAria").length > 0, "W-30：PromptComposer 必须维护编辑器 aria-activedescendant 与 aria-controls");

  // T-D8 发送/停止按钮中性色与尺寸守卫
  const controlsConsts = collectConstStrings(controlsAst);
  const composerConsts = collectConstStrings(composerAst);
  const isButtonOpening = el => {
    const tag = jsxNameOf(el.name);
    return tag === "button" || tag === "Button";
  };
  const sendStopButtonTokenSets = [
    ...findJsxOpenings(controlsAst, isButtonOpening).map(el => getJsxClassTokens(el, controlsConsts)),
    ...findJsxOpenings(composerAst, isButtonOpening).map(el => getJsxClassTokens(el, composerConsts)),
  ];
  assert.ok(sendStopButtonTokenSets.length >= 1, "T-D8：必须能从 PromptComposer / PromptComposerControls 定位到发送/停止按钮");
  const primarySendBtnTokens = sendStopButtonTokenSets.find(tokens => tokens.has("bg-primary-bg") && tokens.has("text-primary-fg"));
  assert.ok(primarySendBtnTokens, "T-D8：发送/停止按钮必须使用中性主色 bg-primary-bg text-primary-fg");
  assert.ok(
    primarySendBtnTokens.has("h-7") && primarySendBtnTokens.has("w-7") && primarySendBtnTokens.has("rounded-full"),
    "发送/停止按钮必须为固定 28px 圆形",
  );
  assert.equal(primarySendBtnTokens.has("active:enabled:bg-primary-active"), true, "T-D8：发送/停止按钮按下必须使用 --primary-active");
  assert.equal(
    sendStopButtonTokenSets.some(tokens => tokens.has("hover:enabled:bg-primary-hover")),
    false,
    "用户要求（2026-12-21）：发送/停止按钮去除悬停变色，仅保留光标与按下态",
  );
  assert.equal(
    sendStopButtonTokenSets.some(tokens => tokens.has("bg-button-bg")),
    false,
    "T-D8：发送/停止按钮严禁使用受自定义按钮颜色影响的 bg-button-bg",
  );
  assert.equal(
    sendStopButtonTokenSets.some(tokens => tokens.has("bg-danger-solid")),
    false,
    "T-D8：停止按钮须保留中性色，严禁错用 bg-danger-solid",
  );

  // W-17 模型弹层自适应宽度与双行空行占位守卫
  for (const [label, ast] of [["PromptComposer", composerAst], ["ComposerToolbarMenus", toolbarAst]]) {
    assert.equal(
      findJsxOpenings(ast).some(el => {
        const mw = getJsxAttrValueNode(el, "menuWidth");
        return mw && mw.type === "Literal" && mw.value === 320;
      }),
      false,
      `W-17：${label} 严禁写死固定 menuWidth={320}`,
    );
  }
  const hasModelWidthOpt = findCalls(toolbarAst, c => getMemberPath(c.callee) === "resolveMenuPopupWidthStyle").some(
    c => getStaticStringValue(getObjProp(c.arguments[0], "menuWidth")?.value) === "model",
  );
  assert.ok(hasModelWidthOpt, 'W-17：模型弹层必须采用 menuWidth: "model"（250～350px 自适应）');
  assert.ok(
    findCalls(toolbarAst, c => getMemberPath(c.callee) === "shouldShowMenuSearch" && getStaticStringValue(c.arguments[0]) === "auto").length > 0,
    '模型弹层必须开启 searchMode="auto"（>=9 项锁存搜索）',
  );
  assert.ok(
    findCalls(toolbarAst, c => getMemberPath(c.callee) === "filteredModels.some").length > 0 &&
      hasExportName(modelListAst, "ModelOptionsGroupList"),
    "模型菜单须基于当前展示列表动态判定是否存在第二行项",
  );
  const modelSpacerEl = findJsxOpenings(modelListAst, el => getJsxAttrString(el, "data-slot") === "menu-description-spacer")[0];
  assert.ok(
    modelSpacerEl &&
      hasClassToken(getJsxClassText(modelSpacerEl), "h-[1.5em]") &&
      hasAncestor(
        modelListAst,
        modelSpacerEl,
        anc =>
          (anc.type === "ConditionalExpression" &&
            hasAstNode(anc.test, t => getMemberPath(unwrapTsExpr(t)) === "modelsHaveBelowDescription") &&
            hasAstNode(anc.consequent, n => n === modelSpacerEl)) ||
          (anc.type === "LogicalExpression" &&
            anc.operator === "&&" &&
            hasAstNode(anc.left, t => getMemberPath(unwrapTsExpr(t)) === "modelsHaveBelowDescription") &&
            hasAstNode(anc.right, n => n === modelSpacerEl)),
      ),
    "ComposerModelOptionsList 仅在 modelsHaveBelowDescription 为真时渲染 1.5em 空行占位，全单行时保持垂直居中",
  );
  for (const [label, relPath] of [
    ["Select", "packages/elves-ui/src/primitives/Select.tsx"],
    ["PopoverMenu", "packages/elves-ui/src/primitives/PopoverMenu.tsx"],
  ]) {
    const ast = parseTsxAst(relPath);
    const spacerEl = findJsxOpenings(ast, el => getJsxAttrString(el, "data-slot") === "menu-description-spacer")[0];
    assert.ok(spacerEl && hasClassToken(getJsxClassText(spacerEl), "h-[1.5em]"), `${label} 同组存在下方描述时，无第二行项须保留第一行位置并将第二行留空`);
  }
  const pickerAst = parseTsxAst("apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx");
  assert.ok(
    findJsxOpenings(pickerAst, el => getMemberPath(el.name) === "PopoverMenu" && getMemberPath(getJsxAttrValueNode(el, "items")) === "menuItems").length > 0,
    "ModelVisibilityPicker 须复用公共 PopoverMenu 继承双行描述空行占位规范",
  );
  assert.ok(
    findJsxOpenings(toolbarAst, el => {
      const mw = getJsxAttrValueNode(el, "menuWidth");
      return mw && mw.type === "Literal" && mw.value === 300;
    }).length > 0,
    "+ 菜单须保持 300px 宽度规范",
  );
  const unwrapTs = node => {
    let v = unwrapParens(node);
    while (v && (v.type === "TSAsExpression" || v.type === "TSSatisfiesExpression")) v = unwrapParens(v.expression);
    return v;
  };
  let addMenuSpecNode = null;
  walkAst(toolbarAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.name === "ADD_MENU_PRESENTATION_SPEC") addMenuSpecNode = unwrapTs(n.init);
  });
  assert.ok(addMenuSpecNode?.type === "ObjectExpression", "必须定义 ADD_MENU_PRESENTATION_SPEC");
  const addProps = addMenuSpecNode.properties.filter(p => p.type === "Property");
  assert.deepEqual(
    addProps.map(p => getStaticStringValue(getObjProp(p.value, "label")?.value)),
    ["定时发送", "压缩", "目标", "文件和文件夹", "图片"],
    "+ 菜单须保持 5 项固定顺序",
  );
  for (let i = 0; i < 3; i++) {
    assert.equal(getStaticStringValue(unwrapTs(getObjProp(addProps[i].value, "descriptionPlacement")?.value)), "inline", "+ 菜单前三项须使用同行说明");
  }

  // 外置底栏与上下文环守卫
  let ringDelayVal = null;
  walkAst(footerAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.name === "CONTEXT_RING_HOVER_DELAY_MS") ringDelayVal = n.init?.value;
  });
  assert.equal(ringDelayVal, 300, "上下文占用圆环 hover 气泡必须至少延迟 300ms");
  assert.ok(footerAst.sourceText.includes("conic-gradient"), "上下文占用圆环必须使用 conic-gradient 环形进度展示");
  assert.ok(findJsxOpenings(footerAst, el => hasClassToken(getJsxClassText(el), "w-[320px]")).length > 0, "外置 Claude/AGY 额度详情弹层总宽固定 320px");
  assert.ok(findCalls(footerAst, c => getMemberPath(c.callee) === "maskAccountEmail").length > 0, "外置额度条与弹层必须默认脱敏账号邮箱");
  assert.ok(findJsxOpenings(footerAst, el => getMemberPath(el.name) === "PopoverContent").length > 0, "外置底栏必须提供 Token 用量与额度详情 Popover");

  // W-31 新建项目 Select 与外部占用锁标题
  assert.ok(
    findJsxOpenings(bannersAst, el => getJsxAttr(el, "searchLabelOnly") && getJsxAttrString(el, "searchPlaceholder") === "搜索项目名称").length > 0,
    "W-31：新建会话项目选择必须开启 searchLabelOnly 与「搜索项目名称」占位",
  );
  const hasFooterOptionValue = node => {
    const cur = unwrapTsExpr(node);
    if (!cur) return false;
    if (getStaticStringValue(cur) === "footer") return true;
    return cur.type === "ConditionalExpression" && getStaticStringValue(unwrapTsExpr(cur.consequent)) === "footer";
  };
  const hasTrueLiteralValue = node => {
    const cur = unwrapTsExpr(node);
    if (!cur) return false;
    if (cur.type === "Literal" && cur.value === true) return true;
    return cur.type === "ConditionalExpression" && unwrapTsExpr(cur.consequent)?.type === "Literal" && unwrapTsExpr(cur.consequent).value === true;
  };
  assert.ok(
    hasAstNode(bannersAst.program, obj => {
      if (obj.type !== "ObjectExpression") return false;
      const pinnedProp = getObjProp(obj, "pinned");
      const excludeProp = getObjProp(obj, "excludeFromSearchThreshold");
      return Boolean(pinnedProp && excludeProp && hasFooterOptionValue(pinnedProp.value) && hasTrueLiteralValue(excludeProp.value));
    }),
    'W-31：「不在项目中工作」必须传入 pinned: "footer" 且 excludeFromSearchThreshold: true 固定在底部并不计入搜索阈值',
  );
  let hasExternalLockTitle = false;
  walkAst(bannersAst.program, n => {
    if (n.type === "JSXText" && n.value.includes("已在另一个应用中打开")) hasExternalLockTitle = true;
  });
  assert.ok(hasExternalLockTitle, "外部占用锁提示标题须为「已在另一个应用中打开」");

  // W-30 / W-33 补全菜单守卫
  const listboxEl = findJsxOpenings(autocompleteAst, el => getJsxAttrString(el, "role") === "listbox")[0];
  assert.ok(listboxEl, "补全浮层必须具备 role='listbox'");
  const listboxCls = getJsxClassText(listboxEl);
  assert.ok(hasClassToken(listboxCls, "overflow-y-auto"), "W-33：补全浮层外层须支持 overflow-y-auto 极端低视口滚动");
  assert.equal(hasClassToken(listboxCls, "overflow-hidden"), false, "W-33：补全浮层外层禁止 overflow-hidden 阻断滚动");
  assert.ok(findJsxOpenings(autocompleteAst, el => getMemberPath(getJsxAttrValueNode(el, "id")) === "optionId").length > 0, "W-30：补全菜单每个选项须分配稳定 id");

  // 队列视图守卫
  const queueConsts = new Map();
  walkAst(queueAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.init?.type === "Literal") queueConsts.set(n.id.name, n.init.value);
  });
  assert.equal(queueConsts.get("POINTER_DRAG_THRESHOLD_PX"), 4, "队列鼠标拖拽阈值须为 4px");
  assert.equal(queueConsts.get("TOUCH_LONG_PRESS_MS"), 240, "队列触屏手柄长按拖拽须为 240ms");
  const queueStrings = [];
  walkAst(queueAst.program, n => {
    const s = getStaticStringValue(n);
    if (s !== null) queueStrings.push(s);
    if (n.type === "JSXText") queueStrings.push(n.value);
  });
  const pauseIdx = queueStrings.indexOf("暂停消息");
  const deleteIdx = queueStrings.indexOf("删除消息");
  assert.ok(pauseIdx >= 0 && deleteIdx > pauseIdx, "队列更多菜单须包含「暂停消息」与「删除消息」且暂停在删除上方");
  assert.equal(queueStrings.some(s => s.includes("排队消息已在其他操作中完成")), false, "队列区代码严禁残留已废弃的 queue-edit-ended 文案");

  assert.ok(findCalls(activityAst, c => getMemberPath(c.callee) === "useActivitySmoothedDisplay").length > 0, "ActivityGroup 必须调用 useActivitySmoothedDisplay");
  assert.ok(findCalls(activitySmoothAst, c => getMemberPath(c.callee) === "computeActivityDisplayTransition").length > 0, "useActivitySmoothedDisplay 必须接入纯状态机");

  // 6. R1-A ProseMirror 桥接、placeholder 依赖与交叉淡出
  assert.ok(files.includes("prosemirrorPromptBridge.ts"), "必须提供真实 prosemirrorPromptBridge.ts 封装");
  const bridgeStrings = collectStaticStrings(bridgeAst.program);
  assert.ok(
    bridgeStrings.some(s => s.includes("prosemirror-prompt.js")),
    "prosemirrorPromptBridge 必须指向外部 /features/composer/prosemirror-prompt.js",
  );
  assert.equal(
    bridgeAst.program.body.some(n => n.type === "ImportDeclaration" && String(n.source?.value || "").includes("prosemirror-prompt.js")),
    false,
    "R2-A P0-2：严禁静态 import prosemirror-prompt.js 导致双 ProseMirror 实例分裂",
  );
  assert.ok(
    findCalls(bridgeAst, () => true).length >= 0 &&
      (() => {
        let dynImport = false;
        walkAst(bridgeAst.program, n => {
          if (n.type === "ImportExpression" && getMemberPath(n.source) === "runtimeSpecifier") dynImport = true;
        });
        return dynImport;
      })(),
    "必须通过外部动态 ESM 按需加载宿主同一份模块缓存",
  );
  assert.equal(
    bridgeAst.program.body.some(
      n =>
        n.type === "ExportNamedDeclaration" &&
        n.declaration?.type === "VariableDeclaration" &&
        n.declaration.declarations.some(d => d.id?.name === "createProseMirrorPromptEditor" && d.init?.type === "CallExpression" && getMemberPath(d.init.callee) === "createProseMirrorPromptBridge"),
    ),
    false,
    "严禁模块顶层立即执行 createProseMirrorPromptBridge()",
  );
  for (const sym of ["mountProseMirrorPrompt", "buildDocFromParts", "extractStateFromDoc", "insertPmFileMentionAtCaret", "insertPmSkillAtSlash", "insertPmInlineQuoteAtCaret", "removePmInlineQuoteById"]) {
    assert.ok(
      hasAstNode(bridgeAst.program, n => {
        if (n.type !== "CallExpression") return false;
        const callee = unwrapTsExpr(n.callee);
        if (callee?.type === "Identifier" && callee.name === sym) return true;
        if (callee?.type === "MemberExpression") {
          return getPropertyKeyName(callee.property, callee.computed, true) === sym;
        }
        return false;
      }),
      `prosemirrorPromptBridge 必须通过 AST 调用接入 ${sym}`,
    );
  }
  assert.ok(findCalls(bridgeAst, c => getMemberPath(c.callee) === "controller.view.focus").length > 0, "prosemirrorPromptBridge 必须暴露 view.focus()");
  assert.ok(hasExportName(indexAst, "createProseMirrorPromptBridge") && hasExportName(indexAst, "createProseMirrorPromptEditor"), "conversation/index.ts 必须导出桥接工厂");

  const mountEffect = findCalls(lifecycleAst, c => getMemberPath(c.callee) === "useEffect" && c.arguments[1]?.type === "ArrayExpression" && astNodeText(lifecycleAst, c.arguments[0]).includes("createPromptEditor"))[0];
  assert.ok(mountEffect, "应能定位 useProseMirrorLifecycle 编辑器挂载 useEffect");
  assert.equal(
    mountEffect.arguments[1].elements.some(el => el?.type === "Identifier" && el.name === "placeholder"),
    false,
    "PromptComposer 挂载 effect 严禁依赖 placeholder 导致重建编辑器",
  );
  assert.ok(
    (() => {
      let ok = false;
      walkAst(composerAst.program, n => {
        if (n.type === "AssignmentExpression" && getMemberPath(n.left) === "host.dataset.placeholder" && getMemberPath(n.right) === "placeholder") ok = true;
      });
      return ok;
    })(),
    "placeholder 变更必须就地更新 dataset.placeholder",
  );
  assert.ok(hasImportName(composerAst, "./usePromptComposerLifecycle", "serializePromptDocSignature") || hasExportName(composerAst, "serializePromptDocSignature"), "内部回流判重必须比对含芯片的完整文档签名");

  assert.ok(findJsxOpenings(paneAst, el => getMemberPath(el.name) === "StaticUserQuotesBar").length > 0, "ConversationPane 用户消息行必须渲染 StaticUserQuotesBar");
  assert.ok(
    findJsxOpenings(staticQuotesAst, el => getJsxAttrString(el, "containerRole") === "message-quotes-strip" || getJsxAttrString(el, "data-role") === "message-quotes-strip").length > 0,
    "StaticUserQuotesBar 必须渲染 message-quotes-strip",
  );
  const appCss = loadUiStylesheet("app-workspace");
  assert.ok(findJsxOpenings(activityAst, el => getJsxAttr(el, "data-exiting-from") && getJsxClassText(el).includes("command-group-title-unit") && getJsxClassText(el).includes("is-exiting")).length > 0, "ActivityGroup 离场单元必须具备 command-group-title-unit is-exiting 与 data-exiting-from");
  assert.ok(appCss.getKeyframes("command-group-wipe-out").length > 0, "motion-conversation.css 必须定义 N1-D 离场扫换关键帧");
  assert.ok(appCss.getKeyframes("command-group-wipe-in").length > 0, "motion-conversation.css 必须定义 N1-D 入场扫换关键帧");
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

  // 行内编辑初始内容：剥离尾部附加本地文件列表，引用取投影还原的完整原文，正文只剩用户的提问
  const pathBlock = '\n\n附加的本地文件和文件夹：\n"src/app.ts"';
  const [messageWithWrappedQuote, messageWithPathBlock] = viewProjectors.projectTurnsToTranscript([
    {
      id: "turn-edit-1",
      status: "completed",
      items: [
        {
          id: "u-edit-1",
          type: "userMessage",
          content: [{ type: "text", text: `> [AI] 第一行引用\n> 第二行引用\n\n请基于上述引用修改${pathBlock}` }],
          quotePromptText: "请基于上述引用修改",
          quotedReferences: [{ id: "q-top", kind: "message", role: "assistant", preview: "第一行引用 第二行引用", lineRange: [0, 2] }],
        },
        { id: "u-edit-2", type: "userMessage", content: [{ type: "text", text: `只看这个文件${pathBlock}` }] },
      ],
    },
  ]);
  const extracted = extractEditableQuotesFromMessage(messageWithWrappedQuote);
  assert.equal(extracted.topQuotes.length, 1);
  assert.equal(extracted.topQuotes[0].text, "第一行引用\n第二行引用");
  assert.equal(extracted.promptText, "请基于上述引用修改");
  assert.equal(extractEditableQuotesFromMessage(messageWithPathBlock).promptText, "只看这个文件", "应自动剥离尾部附加本地文件块");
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

test("[harness-ui-state 02 回归] 超长粘贴文本 5000 字符自动折叠、统一暂存架构、额外图片格式/ICO 预览与媒体预览点击边界", () => {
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

  // 1) 8 张图片上限与 5,000 字符超长粘贴折叠阈值（参考 Codex App KO = 5e3）
  assert.equal(MAX_COMPOSER_IMAGE_COUNT, 8, "全实例单条固定最多 8 张图片");
  assert.equal(PASTED_TEXT_FOLD_THRESHOLD_CHARS, 5_000, "超长粘贴折叠阈值须为 5,000 字符");
  assert.equal(shouldFoldPastedText("短文本"), false);
  assert.equal(shouldFoldPastedText("a".repeat(4_999)), false, "4,999 字符不得触发折叠");
  assert.equal(shouldFoldPastedText("a".repeat(5_000)), true, "5,000 字符须触发折叠");
  assert.equal(shouldFoldPastedText("a".repeat(5_000), { allowFileInputs: false }), false, "不允许文件输入时不折叠");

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

test("提示词优化实例过滤：Claude 账号登录方式不出现在实例选择中，仅保留 Codex 与 API 接入模式的 Claude", async () => {
  const server = await getComposerSsrServer();
  const { filterPromptOptimizationInstances } = await server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx");
  const filtered = filterPromptOptimizationInstances([
    { id: "codex:local", backend: "codex", label: "Codex", connectionMode: "account" },
    { id: "codex:api", backend: "codex", label: "Codex API", connectionMode: "api" },
    { id: "claude:account", backend: "claude", label: "Claude 账号", connectionMode: "account" },
    { id: "claude:unknown", backend: "claude", label: "Claude 未标模式" },
    { id: "claude:api", backend: "claude", label: "Claude API", connectionMode: "api" },
    { id: "antigravity:local", backend: "antigravity", label: "AGY", connectionMode: "api" },
  ]);
  assert.deepEqual(
    filtered.map(item => item.id),
    ["codex:local", "codex:api", "claude:api"],
    "提示词优化实例过滤必须仅保留 Codex 与 API 接入模式的 Claude，隐藏 Claude 账号登录与 Antigravity",
  );

  const auxBarsAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx");
  const saveBtn = findJsxOpenings(auxBarsAst, el => getJsxAttrString(el, "aria-label") === "保存提示词优化设置")[0];
  assert.ok(saveBtn, "应能定位保存提示词优化设置按钮");
  const disabledExpr = getJsxAttrValueNode(saveBtn, "disabled");
  assert.ok(
    disabledExpr?.type === "UnaryExpression" && disabledExpr.operator === "!" && getMemberPath(disabledExpr.argument) === "selectedInstanceEligible",
    "所选实例非允许项时须禁止保存",
  );

  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  let passesConnectionMode = false;
  walkAst(rootAst.program, node => {
    if (node.type === "Property" && getPropertyKeyName(node.key, node.computed) === "connectionMode" && String(getMemberPath(node.value) || "").endsWith(".connectionMode")) {
      passesConnectionMode = true;
    }
  });
  assert.ok(passesConnectionMode, "WorkspaceRootApp 须向编辑区透传 connectionMode");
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

test("UIP-0110 / UIP-0191：在线新建与空闲态统一基线占位文案，ProseMirror 宿主使用静态类名不覆写 .ProseMirror", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [lifecycleMod, bodyPartsMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerBodyParts.tsx"),
  ]);

  const baseCaps = { readOnly: false };
  for (const [backend, expectedLabel] of [
    ["codex", "Codex"],
    ["claude", "Claude"],
    ["antigravity", "Antigravity"],
  ]) {
    for (const creating of [true, false]) {
      const placeholder = lifecycleMod.resolveComposerPlaceholder({
        backend,
        capabilities: baseCaps,
        creating,
        connected: true,
      });
      assert.equal(placeholder.includes("开始新会话"), false, "在线新建态不得使用非基线占位文案“开始新会话…”（UIP-0110）");
      assert.equal(placeholder, `给 ${expectedLabel} 发送消息，输入 / 选择命令…`, `${backend}(creating=${creating}) 默认占位须统一基线模板`);
    }
  }

  const noopEditor = () => ({ destroy() {} });
  const renderHost = overrides =>
    renderToStaticMarkup(
      React.createElement(bodyPartsMod.ComposerEditorSurface, {
        isMainPane: true,
        createPromptEditor: noopEditor,
        pmHostRef: { current: null },
        placeholder: "给 Codex 发送消息，输入 / 选择命令…",
        suppressPlaceholder: false,
        compactForDock: false,
        text: "",
        isDisabled: false,
        lineCount: 1,
        onTextChange: () => {},
        onCaretPosChange: () => {},
        onTextareaKeyDown: () => {},
        ...overrides,
      }),
    );
  const defaultHtml = renderHost({});
  const compactHtml = renderHost({ compactForDock: true });
  const disabledHtml = renderHost({ isDisabled: true });
  const suppressedHtml = renderHost({ suppressPlaceholder: true });
  const extractHostTag = html => html.match(/<div\b[^>]*data-role="prosemirror-host"[^>]*>/)?.[0] ?? "";
  const extractAttr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;
  const defaultTag = extractHostTag(defaultHtml);
  const compactTag = extractHostTag(compactHtml);
  const disabledTag = extractHostTag(disabledHtml);
  const suppressedTag = extractHostTag(suppressedHtml);
  const baseClass = extractAttr(defaultTag, "class");
  assert.ok(baseClass && baseClass.includes("data-[compact=true]:") && baseClass.includes("data-[compact=false]:") && baseClass.includes("aria-disabled:"), "ProseMirror 宿主须以 data-compact / aria-disabled 变体驱动样式（UIP-0191）");
  assert.equal(extractAttr(compactTag, "class"), baseClass, "紧凑态切换不得变动宿主 className");
  assert.equal(extractAttr(disabledTag, "class"), baseClass, "禁用态切换不得变动宿主 className");
  assert.equal(extractAttr(defaultTag, "data-compact"), "false");
  assert.equal(extractAttr(compactTag, "data-compact"), "true");
  assert.equal(extractAttr(defaultTag, "aria-placeholder"), "给 Codex 发送消息，输入 / 选择命令…");
  assert.equal(extractAttr(suppressedTag, "aria-placeholder"), "", "定时压缩态须抑制 aria-placeholder");
  assert.equal(extractAttr(suppressedTag, "data-placeholder"), "给 Codex 发送消息，输入 / 选择命令…");

  const bodyAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ComposerBodyParts.tsx");
  const hostEl = findJsxOpenings(bodyAst, el => getJsxAttrString(el, "data-role") === "prosemirror-host")[0];
  const hostClassExpr = getJsxAttrValueNode(hostEl, "className");
  assert.equal(hostClassExpr?.type, "Identifier", "div#prompt 必须绑定静态 className 标识符防止 cn(...) 覆写运行时类名（UIP-0191）");

  const lifecycleAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/usePromptComposerLifecycle.tsx");
  assert.ok(
    findCalls(lifecycleAst, c => getMemberPath(c.callee) === "host.setAttribute" && getStaticStringValue(c.arguments[0]) === "aria-placeholder").length > 0,
    "ProseMirror 挂载时须同步 aria-placeholder",
  );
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
  const modelOptionsListSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerModelOptionsList.tsx"), "utf8");
  const modelGroupMatch = modelOptionsListSrc.match(/data-role="model-options-group"[\s\S]*?>/);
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
  assert.equal(plan.primaryAllow?.decision, "allow_once");
  assert.equal(plan.primaryAllow?.optionId, "opt-once");
  assert.equal(plan.primaryDeny?.optionId, "opt-deny");
  assert.equal(plan.secondaryDeny.length, 0, "availableDecisions 不含 cancel 且无 reject_always 时须隐藏左侧拒绝下拉");
  assert.equal(plan.secondaryAllowPersist[0]?.optionId, "opt-always-echo");
  assert.match(plan.secondaryAllowPersist[0]?.label ?? "", /echo \*/);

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
      requestJson: async (reqPath, body, opts) => {
        calls.push({ reqPath, body, idempotencyKey: opts?.idempotencyKey });
        if (reqPath === "/api/action/create" && body?.trustProject !== true) {
          return {
            requestId: opts?.idempotencyKey,
            state: "failed",
            result: {
              ok: false,
              code: 409,
              notSent: true,
              errorCode: "CLAUDE_PROJECT_UNTRUSTED",
              instanceId: "claude:wsl:test",
              instanceLabel: "Claude · wsl-elves-us",
              trustPath: "/mnt/e/code/junes/test",
            },
          };
        }
        return { requestId: opts?.idempotencyKey, state: "completed", result: { ok: true, threadId: "claude-new-1", turnId: "t-1" } };
      },
    },
  });

  // 1) 用户取消信任确认 -> 不发起二次带 trustProject 的确认创建请求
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
  assert.equal(calls.filter(c => c.body?.trustProject === true).length, 0);

  // 2) 用户确认信任 -> 二次 /api/action/create 必须携带 trustProject=true 与 expectedProjectPath
  calls.length = 0;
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
  const createCall = calls.find(c => c.reqPath === "/api/action/create" && c.body?.trustProject === true);
  assert.ok(createCall);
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
  // receiptStore.activities.busy 仅代表前端写操作在途锁，运行态单一真源在 threadLiveStore；
  // 空闲快照须清理 activeTurnId 与 stopping，不得误清仍在途的写操作 busy 锁。
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.activities?.activeTurnId, null);
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.activities?.busy, true);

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

test("2026-12-22 回归：编辑区与会话内容全部引用、行内芯片及附件标签取消 ... 省略改为 12px → 35% 右侧透明度渐隐，短文案保持实色不渐隐", async () => {
  const quoteOverflowMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/quoteOverflowObserver.ts");
  const { syncQuoteLabelOverflow, syncQuoteOverflowInRoot, QUOTE_OVERFLOW_ATTR, QUOTE_FADE_LABEL_SELECTOR } = quoteOverflowMod;

  // 1) 行为验证：仅当 scrollWidth > clientWidth + 1 时置 data-quote-overflow="true"，短文案移除属性保持实色
  const makeLabel = (clientWidth, scrollWidth) => {
    const attrs = new Map();
    return {
      clientWidth,
      scrollWidth,
      getAttribute: k => attrs.get(k) ?? null,
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
      },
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

  // 2) PostCSS 样式核对：全部 9 类引用/芯片/附件标签均用 text-overflow: clip + 仅溢出时 12px → 35% 右侧线性渐隐（无 ellipsis）
  const fadeSelectors = [
    ".inline-skill-name",
    ".inline-file-name",
    ".inline-quote-label",
    ".quote-pill-label",
    ".message-quote-label",
    ".quote-preview-title",
    ".quote-preview-path",
    ".user-file-attachment-label",
    ".composer-attachment-caption",
  ];
  const appSheet = loadUiStylesheet("app-workspace");
  for (const sel of fadeSelectors) {
    assert.ok(QUOTE_FADE_LABEL_SELECTOR.includes(sel), `quoteOverflowObserver 选择器须包含 ${sel}`);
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
      fadeDecls.some(d => d.prop === "mask-image" && d.value.includes("calc(100% - 12px)") && d.value.includes("rgba(0, 0, 0, 0.35) 100%")),
      `${sel}[data-quote-overflow="true"] 必须应用 12px → 35% 右侧线性透明度渐隐`,
    );
  }
  // 标签会隐藏超出部分，行高太小就会切掉 g、p、y 的下半截（/goal 看起来像 /qoal）；常用字体至少需要约 1.33。
  for (const sel of [".inline-quote", ".message-inline-quote"]) {
    const lineHeight = Number(appSheet.getDeclarationEntries(sel).find(d => d.prop === "line-height")?.value);
    assert.ok(lineHeight >= 1.4, `${sel} 行高 ${lineHeight} 会切掉文字下半截`);
  }

  // 3) 组件接入核对：全部涉及组件移除 truncate 且 WorkspaceApp / Portal 预览浮层头部均挂载 observer
  const chipsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"), "utf8");
  const staticQuotesBarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/StaticUserQuotesBar.tsx"), "utf8");
  const toolbarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"), "utf8");
  const userLayerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/UserMessageLayerParts.tsx"), "utf8");
  const attachmentsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAttachmentsBar.tsx"), "utf8");
  const appSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  assert.doesNotMatch(chipsSrc, /quote-pill-label[^"]*truncate/, "顶部引用胶囊 .quote-pill-label 严禁继续挂 truncate");
  assert.doesNotMatch(chipsSrc, /quote-preview-(?:title|path)[^"]*truncate/, "引用预览浮层标题与路径严禁继续挂 truncate");
  assert.doesNotMatch(chipsSrc, /truncate/, "ComposerChipsBar 所有引用与降级芯片严禁继续挂 truncate");
  assert.doesNotMatch(staticQuotesBarSrc, /message-quote-label[^"]*truncate/, "已发送气泡引用条 .message-quote-label 严禁继续挂 truncate");
  assert.match(toolbarSrc, /message-quote-label min-w-0 overflow-hidden whitespace-nowrap/, "MessageQuotesBar 须统一使用 .message-quote-label 透明度渐隐");
  assert.match(userLayerSrc, /user-file-attachment-label min-w-0 overflow-hidden whitespace-nowrap/, "已发送文件胶囊须统一使用尾部渐隐");
  assert.match(attachmentsSrc, /composer-attachment-caption block w-full overflow-hidden whitespace-nowrap/, "待发送附件标题须统一使用尾部渐隐");
  assert.match(chipsSrc, /installQuoteOverflowObserver\(previewHeaderEl\)/, "Portal 引用预览浮层头部须独立挂载 quoteOverflowObserver");
  assert.match(appSrc, /installQuoteOverflowObserver\(root\)/, "WorkspaceApp 必须挂载统一引用溢出检测器");
});

test("2026-12-22 回归：已发送会话消息中的文件、图片、引用、Skill、Mermaid 图表与文件引用链接去除 hover 高亮", () => {
  const convRelDir = "apps/elves-workspace/src/workspace/conversation";
  const checkNoHoverClass = (relPath, predicate, msg) => {
    const ast = parseTsxAst(relPath);
    const topConsts = collectConstStrings(ast);
    const resolveScopedConsts = el => {
      const scoped = new Map(topConsts);
      const frames = [];
      let cur = ast.parents.get(el);
      while (cur) {
        if (cur.type === "BlockStatement") frames.push(cur);
        cur = ast.parents.get(cur);
      }
      // 从外到内叠加词法块局部 const，避免同名变量跨函数串台，同时支持如 `const buttonClass = cn(...)`。
      for (let i = frames.length - 1; i >= 0; i--) {
        for (const stmt of frames[i].body || []) {
          if (stmt?.type !== "VariableDeclaration") continue;
          for (const decl of stmt.declarations || []) {
            if (decl?.type === "VariableDeclarator" && decl.id?.type === "Identifier" && decl.init) {
              const strings = collectClassExprStrings(decl.init, scoped, [], new Set([decl.id.name]));
              if (strings.length > 0) scoped.set(decl.id.name, strings);
            }
          }
        }
      }
      return scoped;
    };
    const matches = findJsxOpenings(ast, el => predicate(el, getJsxClassText(el, resolveScopedConsts(el))));
    assert.ok(matches.length > 0, `应能定位目标元素：${msg}`);
    for (const el of matches) {
      const cls = getJsxClassText(el, resolveScopedConsts(el));
      assert.equal(/(?:^|\s)hover:/.test(cls), false, msg);
    }
  };
  checkNoHoverClass(`${convRelDir}/UserMessageLayerParts.tsx`, el => getJsxAttrString(el, "data-role") === "user-file-capsule", "已发送文件胶囊不得保留 hover 高亮");
  checkNoHoverClass(`${convRelDir}/QuoteSelectionToolbar.tsx`, (_el, cls) => hasClassToken(cls, "message-quote-pill"), "已发送静态引用胶囊不得保留 hover 边框/底色高亮");
  checkNoHoverClass(`${convRelDir}/MediaLightbox.tsx`, (_el, cls) => hasClassToken(cls, "message-image"), "已发送图片缩略图不得保留 hover 透明度变化");
  checkNoHoverClass(`${convRelDir}/MediaLightbox.tsx`, (_el, cls) => hasClassToken(cls, "image-load-retry"), "已发送失败图片重试占位不得保留 hover 高亮");
  checkNoHoverClass(`${convRelDir}/MediaLightbox.tsx`, (_el, cls) => hasClassToken(cls, "message-video-preview"), "已发送视频卡片不得保留 hover 高亮");
  checkNoHoverClass(`${convRelDir}/ConversationPaneHelpers.tsx`, (_el, cls) => hasClassToken(cls, "image-view-entry"), "消息看图缩略图不得保留 hover 透明度变化");
  checkNoHoverClass(`${convRelDir}/ConversationMessageRowParts.tsx`, el => getJsxAttr(el, "data-skill-path") !== null, "已发送 Skill 芯片不得保留 hover 下划线");

  const mdSheet = parseCss(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown/markdown.css"), "utf8"), { source: "markdown.css" });
  const mdSelectors = mdSheet.allSelectors();
  assert.equal(mdSelectors.some(sel => sel.includes(".mermaid-diagram-trigger:hover")), false, "正文 Mermaid 图表卡片不得保留 hover 灰底");
  assert.equal(mdSelectors.some(sel => sel.includes(".message-video-preview:hover")), false, "正文视频卡片不得保留 hover 高亮");
  assert.equal(
    mdSelectors.includes(".markdown a:not(.message-file-reference):not(.local-file-reference):not(.message-file-mention):hover"),
    true,
    "正文文件引用链接不得继承普通外链 hover 变色",
  );
});

test("2026-12-18 回归：上下文已压缩详情气泡与触发按钮字号样式对回 v0.1.3 基线", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [{ TranscriptEventLine }, uiMod, projectorsSsrMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/TranscriptEventLine.tsx"),
    server.ssrLoadModule("/../../packages/elves-ui/src/primitives/Tooltip.tsx"),
    server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts"),
  ]);
  const eventId = "lp-compact-tooltip-event";
  const reuseKey = projectorsSsrMod.resolveTranscriptEventReuseKey(null, eventId);
  assert.equal(uiMod.HOVER_POPUP_DELAY_MS, 300, "事件详情气泡 hover 弹出须遵循 300ms 最小延迟规范");

  projectorsSsrMod.setPinnedEventTooltip(reuseKey, true);
  let html;
  try {
    html = renderToStaticMarkup(
      React.createElement(TranscriptEventLine, {
        id: eventId,
        label: "上下文已压缩",
        description: "压缩前 12,000 tokens",
        enableTooltip: true,
      }),
    );
  } finally {
    projectorsSsrMod.setPinnedEventTooltip(reuseKey, false);
  }
  for (const tok of ["transcript-event", "muted", "relative", "my-5", "text-[0.78571rem]", "leading-[1.5]"]) {
    assert.ok(hasHtmlClass(html, tok), `事件行缺少基线样式类 ${tok}`);
  }
  const btnMatch = html.match(/<button\b[^>]*class="[^"]*\btranscript-event-info\b[^"]*"[^>]*>/);
  assert.ok(btnMatch, "须渲染 transcript-event-info 信息按钮");
  for (const tok of ["h-[var(--control-inline-size,28px)]", "w-[var(--control-inline-size,28px)]", "rounded-full"]) {
    assert.ok(hasHtmlClass(btnMatch[0], tok), `信息按钮缺少基线样式类 ${tok}`);
  }
  assert.doesNotMatch(btnMatch[0], /\btitle="/, "启用自定义气泡时不得挂原生 title 造成双弹窗");

  const tipMatch = html.match(/<div\b[^>]*data-role="transcript-event-tooltip"[^>]*>/);
  assert.ok(tipMatch, "钉住态须渲染 transcript-event-tooltip 气泡");
  for (const tok of ["rounded-[12px]", "px-3", "py-2.5", "text-[length:var(--control-font-size-sm,12px)]", "leading-[1.65]", "tabular-nums"]) {
    assert.ok(hasHtmlClass(tipMatch[0], tok), `详情气泡缺少基线样式类 ${tok}`);
  }

  const disabledHtml = renderToStaticMarkup(
    React.createElement(TranscriptEventLine, {
      id: `${eventId}-off`,
      label: "上下文已压缩",
      description: "降级原生提示",
      enableTooltip: false,
    }),
  );
  assert.match(disabledHtml, /title="降级原生提示"/, "禁用自定义气泡时须回退原生 title");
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
  const activitySrc = `${readFileSync(path.join(convDir, "ActivityGroup.tsx"), "utf8")}\n${readFileSync(path.join(convDir, "ActivityStepItemDetails.tsx"), "utf8")}`;
  const toolOutputsSrc = readFileSync(path.join(convDir, "ToolOutputViews.tsx"), "utf8");
  const itemViewsSrc = readFileSync(path.join(convDir, "MessageItemViews.tsx"), "utf8");
  assert.equal(activitySrc.includes("step.argumentsText"), false, "ActivityGroup 展开通用工具严禁再渲染原始入参 JSON");
  assert.equal(itemViewsSrc.includes("{toolCall.argumentsText ?"), false, "ToolCallDetailCard 展开严禁再渲染原始入参 JSON");
  assert.match(activitySrc, /<GenericToolOutputBody[\s\S]*?parts=\{step\.resultParts\}/, "ActivityGroup 通用工具展开必须走 GenericToolOutputBody");
  assert.match(
    activitySrc,
    /kind === "fileChange"[\s\S]*?<MarkdownView\s+text=\{step\.detail\}[\s\S]*?onMermaidModeToggle=/,
    "ActivityGroup 必须保留 fileChange 新版 MarkdownView diff 效果并透传 onMermaidModeToggle",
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
          quotedReferences: [{ id: "q1", kind: "message", placement: "top", preview: "原文引用", lineRange: [0, 1] }],
        },
      ],
    },
  ]);

  const okMsg = projected.find(it => it.id === "u-paste-ok");
  assert.ok(okMsg);
  assert.equal(okMsg.text, "这个就是", "必须优先展示服务端剥离路径后的 displayText");
  assert.equal(extractEditableQuotesFromMessage(okMsg).promptText, "这个就是", "行内编辑的初始正文不得带出尾部路径块");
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
  assert.equal(quotedMsg.quotes[0].text, "原文引用");
});

test("2026-12-18 回归：目标卡操作、排队行更多菜单与正文工具/看图折叠头悬停保持透明无灰底", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [goalMod, itemViewsMod, helpersMod, queuePartsMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/QueueSectionParts.tsx"),
  ]);

  const goalHtml = renderToStaticMarkup(
    React.createElement(goalMod.GoalBannerCard, {
      paneId: "goal-hover",
      goal: { id: "g-1", status: "running", objective: "测试目标", startedAtMs: 1_000 },
      backend: "codex",
      online: true,
      readOnly: false,
      onEdit: () => {},
      onPause: () => {},
      onCancel: () => {},
    }),
  );
  const goalControlsHtml = goalHtml.slice(goalHtml.indexOf('data-role="goal-controls"'));
  assert.ok(goalControlsHtml.includes("goal-edit-button"), "目标卡须渲染行内操作按钮");
  assert.equal(hasHoverBgToken(goalControlsHtml), false, "目标卡操作按钮不得叠加 hover 灰底");
  const goalAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/GoalBannerCard.tsx");
  const goalBtns = findJsxOpenings(goalAst, el => {
    if (getMemberPath(el.name) !== "Button") return false;
    return hasAncestor(goalAst, el, anc => anc.type === "JSXElement" && getJsxAttrString(anc.openingElement, "data-role") === "goal-controls");
  });
  for (const btn of goalBtns) {
    if (getJsxAttrString(btn, "className")?.includes("goal-action-button") || getJsxClassText(btn).includes("goal-edit-button")) {
      assert.equal(getJsxAttrString(btn, "variant"), "plain", "目标卡操作按钮须统一使用 variant='plain'");
    }
  }

  const queueHtml = renderToStaticMarkup(
    React.createElement(queuePartsMod.QueuedRowControls, {
      backend: "codex",
      accepted: false,
      active: true,
      readOnly: false,
      busy: false,
      compacting: false,
      awaitingReceipt: false,
      manualPaused: false,
      retryable: false,
      compact: false,
      showSteeringPending: false,
      showClaudeSendAll: false,
      showPerRowControls: true,
      primaryLabel: "引导",
      primaryAriaLabel: "引导",
      primaryDisabled: false,
      primaryTitle: "引导",
      menuDisabled: false,
      menuItems: [{ id: "delete", label: "删除消息", onSelect: () => {} }],
      contextMenuItems: [],
      moreMenuOpen: false,
      setMoreMenuOpen: () => {},
      contextPoint: null,
      setContextPoint: () => {},
      hasPrimaryAction: false,
      onPrimaryClick: () => {},
      onClaudeSendAll: () => {},
    }),
  );
  const queueMenuBtn = queueHtml.match(/<button\b[^>]*class="[^"]*\bqueued-menu-button\b[^"]*"[^>]*>/);
  assert.ok(queueMenuBtn, "须渲染待发送队列「…」图标按钮");
  assert.equal(hasHoverBgToken(queueMenuBtn[0]), false, "待发送队列「…」图标按钮悬停不得叠加灰底");

  const toolHtml = renderToStaticMarkup(
    React.createElement(itemViewsMod.ToolCallDetailCard, {
      itemId: "tc-1",
      toolCall: { id: "tc-1", kind: "commandExecution", title: "echo ok", status: "completed" },
    }),
  );
  const toolHeaderBtn = toolHtml.match(/<button\b[^>]*aria-expanded="[^"]*"[^>]*>/);
  assert.ok(toolHeaderBtn, "须渲染正文工具折叠卡头按钮");
  assert.equal(hasHoverBgToken(toolHeaderBtn[0]), false, "正文工具折叠卡头悬停不得叠加灰底");

  const imageViewHtml = renderToStaticMarkup(
    React.createElement(helpersMod.ImageViewGroupBlock, {
      groupId: "img-1",
      steps: [{ id: "s1", type: "imageView", path: "a.png", url: "data:image/png;base64,AA==" }],
      running: false,
    }),
  );
  const imgSummary = imageViewHtml.match(/<summary\b[^>]*>/);
  assert.ok(imgSummary, "须渲染正文看图折叠头 summary");
  assert.equal(hasHoverBgToken(imgSummary[0]), false, "正文看图折叠头悬停不得叠加灰底");
});

/* ---------- 17. LP-0012 / LP-0627 / LP-0629 历史消息行内编辑功能逻辑对齐 ---------- */

test("[LP-0012] 行内编辑引用预览 Popover 复用与未接通空壳钩子清理", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [protocolEditMod, chipsBarMod, editInlineMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerChipsBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx"),
  ]);

  assert.equal("registerMessageEditUiHooks" in protocolEditMod, false, "LP-0012：不得残留未接通空壳 registerMessageEditUiHooks");
  assert.equal("closeQuotePreviewPopoverHook" in protocolEditMod, false, "LP-0012：不得残留空函数 closeQuotePreviewPopoverHook");
  assert.equal(existsSync(path.join(REPO_ROOT, "apps/elves-workspace/src/protocol/index.ts")), false, "LP-0012：废弃出口 protocol/index.ts 不得回流");
  assert.equal(typeof chipsBarMod.ComposerQuotesStrip, "function", "LP-0012：ComposerChipsBar 必须导出 ComposerQuotesStrip");

  const sampleQuotes = [{ id: "q-lp12", kind: "file", title: "demo.ts", sourcePath: "src/demo.ts", text: "const x = 1;" }];
  const stripHtml = renderToStaticMarkup(
    React.createElement(chipsBarMod.ComposerQuotesStrip, { quotes: sampleQuotes, disabled: false, onRemoveQuote: () => {} }),
  );
  assert.ok(hasHtmlClass(stripHtml, "max-[760px]:min-h-[32px]") && hasHtmlClass(stripHtml, "max-[760px]:w-8"), "LP-0012：触屏端 × 按钮热区必须 >=32x32px");
  const chipsAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx");
  assert.ok(findJsxOpenings(chipsAst, el => getJsxAttrString(el, "data-role") === "quote-preview-popover").length > 0, "LP-0012：ComposerQuotesStrip 必须内置引用预览 Popover");

  const editHtml = renderToStaticMarkup(
    React.createElement(editInlineMod.MessageEditInline, {
      item: { id: "m-12", turnId: "t-12", role: "user", text: "修改内容", quotes: sampleQuotes },
      backend: "codex",
      supportsHistoryEdit: true,
      revertsFiles: true,
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.equal(editHtml.includes('data-role="edit-quote-pill"'), false, "LP-0012：不得保留无法预览的静态 edit-quote-pill 实现");
  assert.ok(editHtml.includes('data-role="top-quote-card"'), "LP-0012：MessageEditInline 必须复用 ComposerQuotesStrip");

  const rowAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx");
  const editEl = findJsxOpenings(rowAst, el => getMemberPath(el.name) === "MessageEditInline")[0];
  assert.equal(
    getMemberPath(getJsxAttrValueNode(editEl, "onJumpToQuoteSource")),
    "props.onJumpToQuoteSource",
    "LP-0012：ConversationMessageRow 必须向 MessageEditInline 透传 onJumpToQuoteSource",
  );
});

test("[LP-0627] updateMessageEditor 全分支：模型能力校验、/goal+行内引用动态对齐、按后端区分纯附件重发、锁宽进度与 AGY 引导框（含旧用例 02-attachments-fast-usage:871,1048）", async () => {
  const protocolMessageEdit = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
  assert.equal(typeof protocolMessageEdit.evaluateMessageEditState, "function", "LP-0627：必须导出 evaluateMessageEditState 单源判定函数");
  assert.equal(typeof protocolMessageEdit.hasMessageEditPreservedAttachments, "function", "LP-0627：必须导出 hasMessageEditPreservedAttachments");
  assert.equal(typeof protocolMessageEdit.resolveMessageEditOnboardingView, "function", "LP-0627：必须导出 resolveMessageEditOnboardingView");
  assert.equal(typeof protocolMessageEdit.formatMessageEditProgressText, "function", "LP-0627：必须导出 formatMessageEditProgressText");

  const { evaluateMessageEditState, formatMessageEditProgressText, resolveMessageEditOnboardingView } = protocolMessageEdit;

  // 1) 分支 1（C5-0018）：切换模型/思考深度但未声明 messageEditModelSettings -> 禁用发送并提示
  const unsupportedModel = evaluateMessageEditState({
    text: "修改后的问题",
    originalText: "原问题",
    quotes: [],
    inlineQuotes: [],
    backend: "codex",
    selectedModel: "gpt-5.4",
    threadModel: "gpt-5.3",
    selectedEffort: "high",
    threadReasoningEffort: "high",
    supportsMessageEditModelSettings: false,
  });
  assert.equal(unsupportedModel.unsupportedModelSettings, true);
  assert.equal(unsupportedModel.sendDisabled, true);
  assert.equal(unsupportedModel.statusText, "当前服务版本不支持编辑消息时切换模型或思考深度，请更新程序后再发送。");
  assert.equal(unsupportedModel.isErrorStatus, true);

  const supportedModel = evaluateMessageEditState({
    text: "修改后的问题",
    originalText: "原问题",
    quotes: [],
    inlineQuotes: [],
    backend: "codex",
    selectedModel: "gpt-5.4",
    threadModel: "gpt-5.3",
    selectedEffort: "xhigh",
    threadReasoningEffort: "high",
    supportsMessageEditModelSettings: true,
  });
  assert.equal(supportedModel.unsupportedModelSettings, false);
  assert.equal(supportedModel.sendDisabled, false);
  assert.equal(supportedModel.statusText, "");

  // 2) 分支 2（C3-0177）：/goal + 顶部块级引用 & 动态 reconcileInlineQuotesForPlainEdit 行内短引用互斥与精确旧文案
  const topQuoteConflict = evaluateMessageEditState({
    text: "/goal 重写全部模块",
    originalText: "原始提问",
    quotes: [{ id: "q1", kind: "message", text: "待编辑引用内容" }],
    inlineQuotes: [],
    backend: "antigravity",
  });
  assert.equal(topQuoteConflict.goalQuoteConflict, true);
  assert.equal(topQuoteConflict.sendDisabled, true);
  assert.equal(topQuoteConflict.statusText, "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。");

  const inlineOrig = "请分析「关键报错信息」的原因";
  const inlineQuotes = [{ id: "iq-1", kind: "message", text: "关键报错信息", placement: "inline", promptRange: [3, 11] }];
  const inlineConflict = evaluateMessageEditState({
    text: "/goal 请分析「关键报错信息」的原因",
    originalText: inlineOrig,
    quotes: [],
    inlineQuotes,
    backend: "codex",
  });
  assert.equal(inlineConflict.activeInlineQuotes.length, 1);
  assert.equal(inlineConflict.goalQuoteConflict, true);
  assert.equal(inlineConflict.sendDisabled, true);
  assert.equal(inlineConflict.statusText, "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。");

  // 删掉正文里的行内短引用词后，动态 reconcile 解除拦截
  const inlineRemoved = evaluateMessageEditState({
    text: "/goal 请分析这段逻辑的原因",
    originalText: inlineOrig,
    quotes: [],
    inlineQuotes,
    backend: "codex",
  });
  assert.equal(inlineRemoved.activeInlineQuotes.length, 0);
  assert.equal(inlineRemoved.goalQuoteConflict, false);
  assert.equal(inlineRemoved.sendDisabled, false);

  // 3) 分支 3（C3-0178）：纯图片/媒体/文件附件无文字重发，区分 Claude vs AGY/Codex 且排除引用与正文 @path 的 mention
  const agyImageOnly = evaluateMessageEditState({
    text: "",
    originalText: "",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    media: [{ id: "img-1", kind: "image", url: "data:image/png;base64,AA==" }],
  });
  assert.equal(agyImageOnly.hasPreservedAttachments, true);
  assert.equal(agyImageOnly.sendDisabled, false);

  const claudeImageOnly = evaluateMessageEditState({
    text: "",
    originalText: "",
    quotes: [],
    inlineQuotes: [],
    backend: "claude",
    media: [{ id: "img-1", kind: "image", url: "data:image/png;base64,AA==" }],
  });
  assert.equal(claudeImageOnly.hasPreservedAttachments, false, "Claude 仅凭 fileAttachments 放行，纯图片不得误放行空发送");
  assert.equal(claudeImageOnly.sendDisabled, true);

  const claudeFileOnly = evaluateMessageEditState({
    text: "",
    originalText: "",
    quotes: [],
    inlineQuotes: [],
    backend: "claude",
    attachments: [{ id: "f-1", kind: "file", name: "spec.pdf", path: "docs/spec.pdf" }],
  });
  assert.equal(claudeFileOnly.hasPreservedAttachments, true, "Claude 纯文件附件消息必须允许直接重发");
  assert.equal(claudeFileOnly.sendDisabled, false);

  const deletedInlineMentionOnly = evaluateMessageEditState({
    text: "",
    originalText: "请查看 @src/app.ts",
    quotes: [],
    inlineQuotes: [],
    backend: "codex",
    attachments: [{ id: "m-1", kind: "file", name: "app.ts", path: "src/app.ts" }],
  });
  assert.equal(deletedInlineMentionOnly.hasPreservedAttachments, false, "归属原正文 @path 提及的附件被删正文后不得残留放行空发送");
  assert.equal(deletedInlineMentionOnly.sendDisabled, true);

  const deletedQuoteFileOnly = evaluateMessageEditState({
    text: "",
    originalText: "请看这个文件",
    quotes: [],
    inlineQuotes: [],
    quotedReferences: [{ kind: "workspaceFile", path: "src/main.ts" }],
    backend: "codex",
    attachments: [{ id: "qf-1", kind: "file", name: "main.ts", path: "src/main.ts" }],
  });
  assert.equal(deletedQuoteFileOnly.hasPreservedAttachments, false, "归属原 workspaceFile 引用的附件移除后不得残留放行空发送");
  assert.equal(deletedQuoteFileOnly.sendDisabled, true);

  // 4) 分支 4（C3-0179 + 旧用例 02-attachments-fast-usage:871,1048）：回退提示让位、unavailable 只读、submitting 锁宽 busyLabel 与分阶段进度
  const agyIdle = evaluateMessageEditState({
    text: "最后问题",
    originalText: "最后问题",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    revertsFiles: true,
  });
  assert.equal(agyIdle.showRevertHint, true, "AGY 回退文件提示应在按钮行左侧可见");
  assert.equal(agyIdle.statusText, "");

  const agyError = evaluateMessageEditState({
    text: "最后问题",
    originalText: "最后问题",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    revertsFiles: true,
    error: "回退失败",
  });
  assert.equal(agyError.showRevertHint, false, "出现错误时左侧回退提示必须让位于状态文本");
  assert.equal(agyError.statusText, "回退失败");
  assert.equal(agyError.isErrorStatus, true);

  const codexIdle = evaluateMessageEditState({
    text: "最后问题",
    originalText: "最后问题",
    quotes: [],
    inlineQuotes: [],
    backend: "codex",
    revertsFiles: false,
  });
  assert.equal(codexIdle.showRevertHint, false, "不回退文件的引擎必须隐藏回退提示");

  const staleUnavailable = evaluateMessageEditState({
    text: "修改后的问题",
    originalText: "原问题",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    unavailable: true,
  });
  assert.equal(staleUnavailable.inputReadOnly, true, "unavailable 时输入框必须只读");
  assert.equal(staleUnavailable.sendDisabled, true);
  assert.equal(staleUnavailable.statusText, "会话状态已变化，暂不能重新发送。可取消后重新编辑。");

  const submittingState = evaluateMessageEditState({
    text: "修改后的问题",
    originalText: "旧问题",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    revertsFiles: true,
    submitting: true,
    progressStage: "",
  });
  assert.equal(submittingState.formAriaBusy, true);
  assert.equal(submittingState.inputReadOnly, true);
  assert.equal(submittingState.cancelDisabled, true);
  assert.equal(submittingState.sendDisabled, true);
  assert.equal(submittingState.sendAriaLabel, "正在提交修改后的消息");
  assert.equal(submittingState.statusText, "正在确认送达，请勿重复发送。");
  assert.equal(submittingState.isErrorStatus, false, "进行态提示不应标红为错误");
  assert.equal(submittingState.showRevertHint, false);
  assert.equal(formatMessageEditProgressText("rewinding"), "正在回退本轮，请勿重复发送。");
  assert.equal(formatMessageEditProgressText("reconnecting"), "正在重新连接，请勿重复发送。");
  assert.equal(formatMessageEditProgressText("sending"), "正在发送并确认送达，请勿重复发送。");

  // 5) 分支 5：agyOnboarding 四端分支（Windows 本机桌面 vs 远程桌面/手机/Android）
  const onboardingBase = {
    message: "未完成引导",
    command: "agy",
    instanceLabel: "本机 AGY",
    launching: false,
    launched: false,
    launchError: "",
    revealCommand: false,
  };
  const desktopOnboarding = resolveMessageEditOnboardingView(onboardingBase, {
    isDesktopClient: true,
    supportsAgyOnboardingTerminal: true,
    locked: false,
    unavailable: false,
  });
  assert.equal(desktopOnboarding?.canLaunchTerminal, true);
  assert.equal(desktopOnboarding?.showOpenButton, true);
  assert.equal(desktopOnboarding?.showCopyButton, true);
  assert.equal(desktopOnboarding?.copyVariant, "text");
  assert.equal(desktopOnboarding?.showCommand, false, "本机桌面默认折叠命令块");
  assert.equal(desktopOnboarding?.text, "当前 Antigravity 实例（本机 AGY）尚未完成首次 CLI 引导，无法执行编辑。请先打开终端完成引导并关闭终端后重试。");

  const desktopLaunching = evaluateMessageEditState({
    text: "继续编辑",
    originalText: "原文",
    quotes: [],
    inlineQuotes: [],
    backend: "antigravity",
    revertsFiles: true,
    isDesktopClient: true,
    supportsAgyOnboardingTerminal: true,
    onboarding: { ...onboardingBase, launching: true },
  });
  assert.equal(desktopLaunching.sendDisabled, true, "onboarding.launching 期间必须禁用发送按钮");
  assert.equal(desktopLaunching.showRevertHint, false, "引导区可见时必须隐藏回退文件提示");
  assert.equal(desktopLaunching.onboardingView?.openBusy, true);
  assert.equal(desktopLaunching.onboardingView?.openBusyLabel, "正在打开引导终端");

  const desktopLaunchErr = resolveMessageEditOnboardingView(
    { ...onboardingBase, launchError: "启动终端失败" },
    { isDesktopClient: true, supportsAgyOnboardingTerminal: true, locked: false, unavailable: false },
  );
  assert.equal(desktopLaunchErr?.showCommand, true, "打开终端失败时必须展开命令块");
  assert.equal(desktopLaunchErr?.text, "启动终端失败；也可复制下方命令在终端手动完成引导。");

  const remoteOnboarding = resolveMessageEditOnboardingView(onboardingBase, {
    isDesktopClient: false,
    supportsAgyOnboardingTerminal: false,
    locked: false,
    unavailable: false,
  });
  assert.equal(remoteOnboarding?.canLaunchTerminal, false);
  assert.equal(remoteOnboarding?.showOpenButton, false, "远程桌面/手机/Android 必须屏蔽本机终端按钮");
  assert.equal(remoteOnboarding?.showCopyButton, true);
  assert.equal(remoteOnboarding?.copyVariant, "secondary");
  assert.equal(remoteOnboarding?.showCommand, true, "远程端必须直接展示引导命令");
  assert.equal(
    remoteOnboarding?.text,
    "当前 Antigravity 实例（本机 AGY）尚未完成首次 CLI 引导，无法执行编辑。请在宿主机终端运行以下命令完成引导并退出后重试：",
  );
});

test("[LP-0629] messageEditor 标签文案、Escape 锁定、IME/Android/触屏与 Enter 模式下 Ctrl+Enter 手动插换行", async () => {
  const protocolMessageEdit = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
  assert.equal(typeof protocolMessageEdit.resolveMessageEditKeyAction, "function", "LP-0629：必须导出 resolveMessageEditKeyAction");
  assert.equal(typeof protocolMessageEdit.resolveMessageEditTextareaLabel, "function", "LP-0629：必须导出 resolveMessageEditTextareaLabel");

  const { resolveMessageEditKeyAction, resolveMessageEditTextareaLabel } = protocolMessageEdit;
  const resolveSendShortcut = protocolComposerRules.resolveSendShortcutAction;

  // 1) textarea aria-label 区分历史编辑 vs 最后一条编辑
  assert.equal(resolveMessageEditTextareaLabel(true), "编辑历史消息");
  assert.equal(resolveMessageEditTextareaLabel(false), "编辑最后一条消息");

  // 2) IME（isComposing 或 keyCode === 229）必须跳过
  assert.equal(resolveMessageEditKeyAction({ key: "Enter", isComposing: true }, { sendShortcut: "enter", resolveSendShortcut }), "ime-ignore");
  assert.equal(resolveMessageEditKeyAction({ key: "Enter", keyCode: 229 }, { sendShortcut: "enter", resolveSendShortcut }), "ime-ignore");
  assert.equal(resolveMessageEditKeyAction({ key: "Escape", keyCode: 229 }, { sendShortcut: "enter", resolveSendShortcut }), "ime-ignore");

  // 3) Escape 仅在未锁定时取消编辑，提交中/pending 严禁取消
  assert.equal(resolveMessageEditKeyAction({ key: "Escape" }, { locked: false, resolveSendShortcut }), "cancel");
  assert.equal(resolveMessageEditKeyAction({ key: "Escape" }, { locked: true, resolveSendShortcut }), "none");

  // 4) OPT-010：Enter 模式桌面端 Enter 发送、Shift+Enter 换行、Ctrl/⌘+Enter 手动插换行（只读时拦截）
  assert.equal(resolveMessageEditKeyAction({ key: "Enter" }, { sendShortcut: "enter", touchOnly: false, resolveSendShortcut }), "send");
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", shiftKey: true }, { sendShortcut: "enter", touchOnly: false, resolveSendShortcut }),
    "newline-native",
  );
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", ctrlKey: true }, { sendShortcut: "enter", touchOnly: false, resolveSendShortcut }),
    "newline-manual",
  );
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", metaKey: true }, { sendShortcut: "enter", touchOnly: false, resolveSendShortcut }),
    "newline-manual",
  );
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", ctrlKey: true }, { sendShortcut: "enter", touchOnly: false, inputReadOnly: true, resolveSendShortcut }),
    "newline-blocked",
    "readOnly 态严禁 Ctrl+Enter 改写文本",
  );

  // 5) Android 容器与纯触屏环境下 Enter 始终换行不误发
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter" }, { sendShortcut: "enter", isAndroidContainer: true, resolveSendShortcut }),
    "newline-native",
    "Android 容器下 Enter 必须换行不得误提交",
  );
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter" }, { sendShortcut: "enter", touchOnly: true, resolveSendShortcut }),
    "newline-native",
    "纯触屏环境下 Enter 必须换行不得误提交",
  );

  // 6) Ctrl+Enter 模式：Enter 换行、Ctrl/⌘+Enter 发送
  assert.equal(resolveMessageEditKeyAction({ key: "Enter" }, { sendShortcut: "ctrl_enter", touchOnly: false, resolveSendShortcut }), "newline-native");
  assert.equal(resolveMessageEditKeyAction({ key: "Enter", ctrlKey: true }, { sendShortcut: "ctrl_enter", touchOnly: false, resolveSendShortcut }), "send");
  assert.equal(resolveMessageEditKeyAction({ key: "Enter", metaKey: true }, { sendShortcut: "ctrl_enter", touchOnly: false, resolveSendShortcut }), "send");
  // 7) 历史消息行内编辑禁用 Ctrl/⌘ + Shift + Enter 引导快捷键，避免误触发回退重发
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { sendShortcut: "ctrl_enter", touchOnly: false, resolveSendShortcut }),
    "none",
  );
  assert.equal(
    resolveMessageEditKeyAction({ key: "Enter", metaKey: true, shiftKey: true }, { sendShortcut: "enter", touchOnly: false, resolveSendShortcut }),
    "none",
  );
});

test("Ctrl/⌘ + Shift + Enter 引导快捷键：双发送模式均透传 sendModeOverride，受防重/IME/空稿/停止/锁定态门禁保护", async () => {
  const server = await getComposerSsrServer();
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerKeyHandlers.ts");
  for (const source of ["prosemirror", "textarea"]) {
    for (const sendShortcut of ["ctrl_enter", "enter"]) {
      const submits = [];
      let prevented = false;
      const handled = handlersMod.handleNonMenuComposerKeyDown(
        {
          key: "Enter",
          ctrlKey: true,
          metaKey: false,
          shiftKey: true,
          altKey: false,
          repeat: false,
          preventDefault: () => {
            prevented = true;
          },
        },
        source,
        {
          text: "立刻换方向",
          editingQueued: false,
          queuedEditBaseline: null,
          sendShortcut,
          touchOnly: false,
          isAppleTouch: false,
          hasActivePopup: false,
          onSubmit: opts => submits.push(opts),
        },
      );
      assert.equal(handled, true, `${source}/${sendShortcut} 应拦截 Ctrl+Shift+Enter`);
      assert.equal(prevented, true);
      assert.deepEqual(submits, [{ sendModeOverride: "steer" }]);
    }
  }

  // repeat、IME 组合态、空草稿、停止态与纯锁定态均不得触发引导提交
  let blockedSubmits = 0;
  let repeatPrevented = false;
  assert.equal(
    handlersMod.handleNonMenuComposerKeyDown(
      {
        key: "Enter",
        ctrlKey: true,
        shiftKey: true,
        repeat: true,
        preventDefault: () => {
          repeatPrevented = true;
        },
      },
      "prosemirror",
      { text: "内容", editingQueued: false, queuedEditBaseline: null, sendShortcut: "ctrl_enter", hasActivePopup: false, onSubmit: () => blockedSubmits++ },
    ),
    true,
  );
  assert.equal(repeatPrevented, true);

  assert.equal(
    handlersMod.handleNonMenuComposerKeyDown(
      { key: "Enter", ctrlKey: true, shiftKey: true, isComposing: true, keyCode: 229, preventDefault: () => {} },
      "prosemirror",
      { text: "内容", editingQueued: false, queuedEditBaseline: null, sendShortcut: "enter", hasActivePopup: false, onSubmit: () => blockedSubmits++ },
    ),
    false,
  );

  for (const extra of [
    { text: "", isComposerEmpty: true },
    { text: "内容", primaryButtonAction: "stop" },
    { text: "内容", blockedBy: "offline", sendDisabled: true },
  ]) {
    handlersMod.handleNonMenuComposerKeyDown({ key: "Enter", metaKey: true, shiftKey: true, preventDefault: () => {} }, "prosemirror", {
      editingQueued: false,
      queuedEditBaseline: null,
      sendShortcut: "ctrl_enter",
      hasActivePopup: false,
      onSubmit: () => blockedSubmits++,
      ...extra,
    });
  }
  assert.equal(blockedSubmits, 0);
});

/* ---------- 18. LPK-edit-02（LP-0424 / LP-0001 / LP-0286 / LP-0288 / LP-0289 / LP-0626 / LP-0628 / LP-0847） ---------- */

function createMemoryBacking() {
  const map = new Map();
  return {
    map,
    get: key => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    remove: key => {
      map.delete(key);
    },
  };
}

async function createEditRuntimeFixture(requestImpl, extra = {}) {
  const stores = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const compMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const liveStore = stores.createThreadLiveStore();
  const receiptStore = stores.createReceiptStore({ initialAuthEpoch: 1 });
  const sidebarStore = stores.createSidebarStore();
  const draftBacking = createMemoryBacking();
  const calls = [];
  const transport = {
    requestJson: async (apiPath, body, opts) => {
      calls.push({ path: apiPath, body, opts });
      return requestImpl(apiPath, body, opts);
    },
    randomId: extra.randomId ?? (() => "req-edit-1"),
    getAuthScope: () => "scope-1",
    getAuthEpoch: () => receiptStore.getState().authEpoch,
    isReadOnly: () => extra.readOnly === true,
    isElvesClient: () => extra.isDesktopClient === true,
  };
  const composer = compMod.createComposerController({
    transport,
    threadLiveStore: liveStore,
    receiptStore,
    draftBacking,
    ...(extra.composerOptions ?? {}),
  });
  const conversation = convMod.createConversationController({
    transport,
    threadLiveStore: liveStore,
    receiptStore,
    initialThreadId: extra.initialThreadId ?? null,
    ...(extra.conversationOptions ?? {}),
  });
  const eventsBridge = bridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    getSelectedThreadId: () => extra.getSelectedThreadId?.() ?? conversation.getPaneIdentity().threadId,
    ...(extra.bridgeOptions ?? {}),
  });
  return { stores, convMod, compMod, bridgeMod, liveStore, receiptStore, sidebarStore, draftBacking, calls, composer, conversation, eventsBridge };
}

test("[LP-0424] runtimeTransport 透传 agyOnboardingRequired 的 errorCode/onboardingCommand/instanceLabel/conflictInstanceId 与 details", async () => {
  const rtMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");

  // 1) HTTP 409 响应通过 buildErrorFromResponse 构造 RuntimeApiError，完整保留 4 个业务字段与 details
  const transport = rtMod.createFetchRuntimeTransport({
    baseUrl: "http://127.0.0.1:45223",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: false,
          message: "当前 Antigravity 实例尚未完成首次 CLI 引导",
          errorCode: "agyOnboardingRequired",
          onboardingCommand: "agy",
          instanceLabel: "本机 AGY",
          conflictInstanceId: "agy-conflict-1",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
  });
  await assert.rejects(
    () => transport.request("/api/action/editMessage", { method: "POST", body: { threadId: "agy:1" } }),
    err => {
      assert.equal(err instanceof rtMod.RuntimeApiError, true);
      assert.equal(err.status, 409);
      assert.equal(err.errorCode, "agyOnboardingRequired");
      assert.equal(err.onboardingCommand, "agy");
      assert.equal(err.instanceLabel, "本机 AGY");
      assert.equal(err.conflictInstanceId, "agy-conflict-1");
      assert.equal(err.details?.onboardingCommand, "agy");
      return true;
    },
  );

  // 2) toRuntimeApiError 包裹 hostApi 抛出的普通 Error 对象时，不丢失 onboardingCommand / instanceLabel / conflictInstanceId / details
  const hostErr = Object.assign(new Error("需先引导"), {
    code: 409,
    errorCode: "agyOnboardingRequired",
    onboardingCommand: "wsl -d Ubuntu -- agy",
    instanceLabel: "WSL AGY",
    conflictInstanceId: "agy-conflict-2",
    details: { extra: "kept" },
  });
  const wrapped = rtMod.toRuntimeApiError(hostErr);
  assert.equal(wrapped.errorCode, "agyOnboardingRequired");
  assert.equal(wrapped.onboardingCommand, "wsl -d Ubuntu -- agy");
  assert.equal(wrapped.instanceLabel, "WSL AGY");
  assert.equal(wrapped.conflictInstanceId, "agy-conflict-2");
  assert.deepEqual(wrapped.details, { extra: "kept" });

  // 3) /api/action/* 返回 state=failed 回执信封时，unwrapActionReceipt 同样透传上述字段
  const receiptTransport = rtMod.createFetchRuntimeTransport({
    baseUrl: "http://127.0.0.1:45223",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          requestId: "rid-1",
          state: "failed",
          result: {
            ok: false,
            code: 409,
            message: "尚未完成引导",
            errorCode: "agyOnboardingRequired",
            onboardingCommand: "agy --init",
            instanceLabel: "远程 AGY",
            conflictInstanceId: "agy-conflict-3",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await assert.rejects(
    () => receiptTransport.action("editMessage", { threadId: "agy:1" }, { receiptId: "rid-1" }),
    err => {
      assert.equal(err.errorCode, "agyOnboardingRequired");
      assert.equal(err.onboardingCommand, "agy --init");
      assert.equal(err.instanceLabel, "远程 AGY");
      assert.equal(err.conflictInstanceId, "agy-conflict-3");
      return true;
    },
  );
});

test("[LP-0001] 编辑 agy 消息遇 agyOnboardingRequired 实时/断线重连回执、本机打开终端引导与四端接线（附录 B.2）", async () => {
  const onboardingEvents = [];
  const fx = await createEditRuntimeFixture(
    async (apiPath, body) => {
      if (apiPath === "/api/action/editMessage") {
        if (body.prompt === "触发回退后失败") {
          const err = Object.assign(new Error("历史已回退，修改后的消息未发送"), {
            code: 409,
            errorCode: "agyOnboardingRequired",
            onboardingCommand: "agy",
            instanceLabel: "本机 AGY",
          });
          throw err;
        }
        return {
          requestId: "req-edit-1",
          state: "failed",
          result: {
            ok: false,
            code: 409,
            message: "当前 Antigravity 实例尚未完成首次 CLI 引导",
            errorCode: "agyOnboardingRequired",
            onboardingCommand: "agy",
            instanceLabel: "本机 AGY",
          },
        };
      }
      if (apiPath === "/api/receipts/rid-agy-poll") {
        return {
          requestId: "rid-agy-poll",
          state: "failed",
          result: {
            ok: false,
            code: 409,
            message: "重连确认：未完成首次引导",
            errorCode: "agyOnboardingRequired",
            onboardingCommand: "wsl -d dev -- agy",
            instanceLabel: "WSL AGY",
          },
        };
      }
      if (apiPath === "/api/workspace/open-agy-onboarding") {
        return { ok: true, message: "已在终端启动 Antigravity CLI，请完成首次引导并关闭终端后点击发送重试。" };
      }
      return { ok: true };
    },
    {
      initialThreadId: "agy:thread-1",
      isDesktopClient: true,
      composerOptions: {
        onAgyOnboardingFailure: (threadId, detail) => {
          onboardingEvents.push({ source: "poll", threadId, detail });
          return true;
        },
      },
    },
  );

  // 1) 实时提交 editMessage 遇 agyOnboardingRequired（未回退）：返回结构化引导字段且不写入失败恢复横幅
  const realtimeOut = await fx.conversation.submitMessageEdit({
    threadId: "agy:thread-1",
    turnId: "turn-1",
    messageId: "msg-1",
    prompt: "重新提问",
    clientUserMessageId: "cid-agy-1",
  });
  assert.equal(realtimeOut.status, "failed");
  assert.equal(realtimeOut.errorCode, "agyOnboardingRequired");
  assert.equal(realtimeOut.onboardingCommand, "agy");
  assert.equal(realtimeOut.instanceLabel, "本机 AGY");
  assert.equal(realtimeOut.revertedBeforeFail, false);
  const recoveriesAfterOnboarding = await fx.composer.listFailedRecoveries("agy:thread-1");
  assert.equal(recoveriesAfterOnboarding.length, 0, "未回退的 agyOnboardingRequired 不得写入冗余失败恢复横幅");

  // 2) 若已发生历史回退后失败，revertedBeforeFail 必须为 true，不得留在引导区
  const revertedOut = await fx.conversation.submitMessageEdit({
    threadId: "agy:thread-1",
    turnId: "turn-1",
    messageId: "msg-1",
    prompt: "触发回退后失败",
    clientUserMessageId: "cid-agy-2",
  });
  assert.equal(revertedOut.status, "failed");
  assert.equal(revertedOut.revertedBeforeFail, true);

  // 3) 断线重连后 pollPendingReceipt 收到 editMessage 的 agyOnboardingRequired：清除 pending 并触发 onAgyOnboardingFailure
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "cid-agy-poll",
    receiptId: "rid-agy-poll",
    threadId: "agy:thread-1",
    action: "editMessage",
    state: "unknown",
    draft: {
      text: "重连编辑文本",
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    },
    editPayload: { threadId: "agy:thread-1", turnId: "turn-1", messageId: "msg-1", clientUserMessageId: "cid-agy-poll" },
  });
  const pollOut = await fx.composer.pollPendingReceipt("main", "rid-agy-poll", {
    threadId: "agy:thread-1",
    clientUserMessageId: "cid-agy-poll",
  });
  assert.equal(pollOut.state, "failed");
  assert.equal(pollOut.errorCode, "agyOnboardingRequired");
  assert.equal(pollOut.onboardingCommand, "wsl -d dev -- agy");
  assert.equal(pollOut.instanceLabel, "WSL AGY");
  assert.equal(pollOut.retainedAgyOnboarding, true);
  assert.equal(targetPending(fx.receiptStore, "main", "agy:thread-1"), null, "挂载引导区前必须先清除 pending");
  assert.equal(onboardingEvents.length, 1);
  assert.equal(onboardingEvents[0].detail.onboardingCommand, "wsl -d dev -- agy");

  // 4) 本机桌面端调用 openAgyOnboardingTerminal -> POST /api/workspace/open-agy-onboarding
  assert.equal(typeof fx.conversation.openAgyOnboardingTerminal, "function", "LP-0001：必须提供 openAgyOnboardingTerminal 方法");
  const launchRes = await fx.conversation.openAgyOnboardingTerminal("agy:thread-1");
  assert.equal(launchRes.message, "已在终端启动 Antigravity CLI，请完成首次引导并关闭终端后点击发送重试。");
  assert.ok(
    fx.calls.some(call => call.path === "/api/workspace/open-agy-onboarding" && call.body?.threadId === "agy:thread-1"),
    "LP-0001：必须调用 POST /api/workspace/open-agy-onboarding",
  );

  // 5) 生产接线：useWorkspaceRuntime 登记 registerPendingHostHooks.applyAgyOnboardingFailure，WorkspaceRootApp 接入引导区 props
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(runtimeSrc, /registerPendingHostHooks\([\s\S]*?applyAgyOnboardingFailure\s*:/, "LP-0001：生产启动必须登记真实 applyAgyOnboardingFailure");
  assert.match(rootSrc, /agyOnboardingRequired/, "LP-0001：WorkspaceRootApp 必须识别 agyOnboardingRequired 并挂载引导状态");
  assert.match(rootSrc, /editingOnboarding\s*:/, "LP-0001：WorkspaceRootApp 必须透传 editingOnboarding");
  assert.match(rootSrc, /onLaunchEditingOnboardingTerminal\s*:/, "LP-0001：WorkspaceRootApp 必须透传 onLaunchEditingOnboardingTerminal");
  assert.match(rootSrc, /onCopyEditingOnboardingCommand\s*:/, "LP-0001：WorkspaceRootApp 必须透传 onCopyEditingOnboardingCommand");
  const editInlineSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageEditInline.tsx"), "utf8");
  assert.doesNotMatch(
    editInlineSrc,
    /useEffect\(\(\) => \{\s*setText\(extracted\.promptText\);\s*setQuotes\(extracted\.topQuotes\);\s*setInlineQuotes\(extracted\.inlineQuotes\);\s*setLocalValidationError\(""\);\s*\}, \[extracted\]\)/,
    "LP-0001：MessageEditInline 不得在每次重渲染（extracted 引用变化）时把用户编辑草稿重置回原文，须仅在 item.id 切换时重置",
  );
});

test("[LP-0286] 空闲历史行内编辑在目标消失或外部新轮次/压缩时自动退出并保留未提交修改，提交在途中绝不误退（搬自 cross-device-recovery-audit:627）", async () => {
  const abortedEvents = [];
  const notices = [];
  let activeEdit = null;
  let abortInvokeCount = 0;
  const fx = await createEditRuntimeFixture(
    async apiPath => {
      if (apiPath === "/api/read/thread") {
        return { thread: { id: "t-edit", backend: "codex", status: { type: "idle" } } };
      }
      if (apiPath === "/api/read/history") {
        // 裁剪后只剩 turn-1，turn-2（编辑目标）已消失
        return {
          threadId: "t-edit",
          data: [{ id: "turn-1", status: "completed", items: [{ id: "m-1", type: "userMessage", text: "第一轮" }] }],
        };
      }
      return { ok: true };
    },
    {
      initialThreadId: "t-edit",
      conversationOptions: {
        getActiveMessageEdit: () => activeEdit,
        // 不在测试替身里重复拦截 activeEdit.submitting / pending，确保生产 conversationController 真实守卫失效时测试必红
        onAbortIdleMessageEdit: async (threadId, opts) => {
          abortInvokeCount += 1;
          const snapshot = activeEdit;
          activeEdit = null;
          const saved = snapshot
            ? await fx.composer.saveAbortedMessageEditRecovery({
                threadId,
                text: snapshot.text,
                originalText: snapshot.originalText,
                quotes: snapshot.quotes,
                originalQuotes: snapshot.originalQuotes,
                reason: opts?.reason ?? "",
              })
            : false;
          abortedEvents.push({ threadId, reason: opts?.reason ?? "", saved });
          if (opts?.reason) notices.push(saved ? `${opts.reason}，你未提交的编辑内容已保留。` : `${opts.reason}，已退出历史消息编辑。`);
          return true;
        },
      },
      bridgeOptions: {
        onAbortIdleMessageEdit: (threadId, opts) => {
          abortedEvents.push({ source: "eventsBridge", threadId, reason: opts?.reason ?? "" });
        },
      },
    },
  );

  assert.equal(typeof fx.composer.saveAbortedMessageEditRecovery, "function", "LP-0286：composerController 必须提供 saveAbortedMessageEditRecovery");

  // 1a) 提交在途（submitting: true）由生产 conversationController 守卫拦截，绝不调用 onAbortIdleMessageEdit
  activeEdit = {
    threadId: "t-edit",
    turnId: "turn-2",
    messageId: "m-2",
    text: "修改中",
    originalText: "原文",
    quotes: [],
    originalQuotes: [],
    submitting: true,
  };
  await fx.conversation.reloadThread("t-edit");
  assert.equal(abortInvokeCount, 0, "提交在途（submitting: true）时生产守卫不得调用 onAbortIdleMessageEdit");
  assert.ok(activeEdit, "提交在途的行内编辑不得被历史裁剪自动退出");
  assert.equal(abortedEvents.length, 0);

  // 1b) 存在在途 editMessage pending 回执时，即便 submitting 复位为 false，生产守卫也绝不得误退
  activeEdit = {
    threadId: "t-edit",
    turnId: "turn-2",
    messageId: "m-2",
    text: "提交等待确认中",
    originalText: "原文",
    quotes: [],
    originalQuotes: [],
    submitting: false,
  };
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "cid-edit-inflight-286",
    receiptId: "rid-edit-inflight-286",
    threadId: "t-edit",
    action: "editMessage",
    state: "unknown",
    scope: '["dev-edit",1]',
  });
  await fx.conversation.reloadThread("t-edit");
  assert.equal(abortInvokeCount, 0, "存在在途 editMessage 回执时生产守卫不得调用 onAbortIdleMessageEdit");
  assert.ok(activeEdit, "存在在途 editMessage 回执的行内编辑不得被历史裁剪误退");
  fx.receiptStore.getState().clearPending("main", "cid-edit-inflight-286");

  // 2) 空闲态且无在途回执时目标轮次在历史裁剪中消失 -> 自动退出并保存未提交修改文字与引用（id 前缀 aborted-edit-）
  activeEdit = {
    threadId: "t-edit",
    turnId: "turn-2",
    messageId: "m-2",
    text: "已修改未提交内容",
    originalText: "原文",
    quotes: [{ id: "q1", kind: "message", text: "引用片段" }],
    originalQuotes: [],
    submitting: false,
  };
  await fx.conversation.reloadThread("t-edit");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(abortInvokeCount, 1, "空闲编辑目标消失时生产逻辑必须触发 1 次 onAbortIdleMessageEdit");
  assert.equal(activeEdit, null, "目标轮次被裁剪后空闲编辑态必须自动退出");
  const savedRecoveries = await fx.composer.listFailedRecoveries("t-edit");
  assert.equal(savedRecoveries.length, 1, "未提交的编辑内容必须写入失败输入恢复横幅");
  assert.match(savedRecoveries[0].id, /^aborted-edit-/);
  assert.equal(savedRecoveries[0].action, "editMessage");
  assert.equal(savedRecoveries[0].draft.text, "已修改未提交内容");
  assert.equal(savedRecoveries[0].draft.quotes.length, 1);
  assert.match(notices.at(-1) ?? "", /已保留/);

  // 3) eventsBridge 收到外部 turn/started 与 contextCompaction 均须触发 onAbortIdleMessageEdit
  fx.eventsBridge.receive({
    method: "turn/started",
    params: { threadId: "t-edit", turn: { id: "turn-new", status: "inProgress", items: [] } },
  });
  fx.eventsBridge.receive({
    method: "item/started",
    params: { threadId: "t-edit", turnId: "turn-new", item: { id: "cmp-1", type: "contextCompaction" } },
  });
  const bridgeAborts = abortedEvents.filter(item => item.source === "eventsBridge");
  assert.equal(bridgeAborts.length, 2, "eventsBridge 收到 turn/started 与 contextCompaction 时均须触发 onAbortIdleMessageEdit");
  assert.equal(bridgeAborts[0].threadId, "t-edit");
  assert.equal(bridgeAborts[1].threadId, "t-edit");

  // 4) 生产启动路径登记 registerMessageEditRecovery
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(runtimeSrc, /registerMessageEditRecovery\(/, "LP-0286：useWorkspaceRuntime 必须登记 registerMessageEditRecovery");
});

test("[LP-0288] AGY 点击停止后释放 stopping 恢复消息编辑按钮、按真实回执提示与跨会话隔离（搬自 05-goal-queue-compaction:3452）", async () => {
  const notices = [];
  const renderSnapshots = [];
  let stopResponder = async () => ({ ok: true, threadId: "antigravity-stop-edit-1", stopRequested: true });
  const fx = await createEditRuntimeFixture(async (apiPath, body) => {
    if (apiPath === "/api/action/stop") return stopResponder(body);
    return { ok: true };
  });

  const computeCanEdit = (phase, threadId, threadReady) => {
    const stopping = fx.receiptStore.getState().owners.main?.activities.stopping === true;
    const canEdit = fx.compMod.canEditMessagesForActivity({ readOnly: false, stopping, threadReady });
    const snap = { phase, stopping, canEdit };
    renderSnapshots.push(snap);
    return snap;
  };

  assert.equal(typeof fx.compMod.canEditMessagesForActivity, "function", "LP-0288：必须导出 canEditMessagesForActivity 门控函数");

  // 1) 正常停止：reloadThread 期间 stopping=true 禁编辑，finally 释放 stopping=false 后触发 onAfterStop 恢复可编辑，并按 AGY 真实回执提示
  let currentThreadId = "antigravity-stop-edit-1";
  let currentEpoch = 1;
  await fx.composer.stopGeneration("main", currentThreadId, {
    backend: "antigravity",
    bindingEpoch: currentEpoch,
    getBindingEpoch: () => currentEpoch,
    getCurrentThreadId: () => currentThreadId,
    reloadThread: async () => {
      computeCanEdit("inside-reloadThread", currentThreadId, true);
    },
    onAfterStop: tid => {
      computeCanEdit("after-stop-finally", tid, true);
    },
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });
  assert.equal(fx.receiptStore.getState().owners.main?.activities.stopping, false);
  assert.equal(renderSnapshots.length, 2, "finally 解除 stopping 后必须补调一次 onAfterStop");
  assert.deepEqual(renderSnapshots[0], { phase: "inside-reloadThread", stopping: true, canEdit: false });
  assert.deepEqual(renderSnapshots[1], { phase: "after-stop-finally", stopping: false, canEdit: true });
  assert.deepEqual(notices.at(-1), { msg: "已请求停止", isErr: false });

  // 2) 停止失败分支同样必须在解除 stopping 后补调 onAfterStop 并提示错误
  const failRenders = [];
  stopResponder = async () => {
    throw new Error("停止失败");
  };
  await fx.composer.stopGeneration("main", currentThreadId, {
    backend: "antigravity",
    bindingEpoch: currentEpoch,
    getBindingEpoch: () => currentEpoch,
    getCurrentThreadId: () => currentThreadId,
    reloadThread: async () => {},
    onAfterStop: () => failRenders.push(fx.receiptStore.getState().owners.main?.activities.stopping === true),
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });
  assert.deepEqual(failRenders, [false], "停止失败退出 finally 时同样应在 stopping=false 后重绘消息");
  assert.deepEqual(notices.at(-1), { msg: "停止失败", isErr: true });

  // 3) 停止进行中从会话 A 切换到会话 B 并在 B 上发起独立停止，A 返回时绝不误清 B 的 stopping 或误派发 onAfterStop
  let resolveA;
  let resolveB;
  const switchRenders = [];
  stopResponder = body =>
    new Promise(resolve => {
      if (body.threadId === "antigravity-stop-a") resolveA = resolve;
      else resolveB = resolve;
    });
  const callStop = threadId =>
    fx.composer.stopGeneration("main", threadId, {
      backend: "antigravity",
      bindingEpoch: currentEpoch,
      getBindingEpoch: () => currentEpoch,
      getCurrentThreadId: () => currentThreadId,
      reloadThread: async () => {},
      onAfterStop: tid => switchRenders.push(tid),
      onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    });
  currentThreadId = "antigravity-stop-a";
  currentEpoch = 10;
  const stopA = callStop("antigravity-stop-a");
  assert.equal(fx.receiptStore.getState().owners.main?.activities.stopping, true);

  currentThreadId = "antigravity-stop-b";
  currentEpoch = 11;
  fx.receiptStore.getState().setActivity("main", { stopping: false });
  const stopB = callStop("antigravity-stop-b");
  assert.equal(fx.receiptStore.getState().owners.main?.activities.stopping, true);

  resolveA({ ok: true, threadId: "antigravity-stop-a", stopRequested: true });
  await stopA;
  assert.equal(fx.receiptStore.getState().owners.main?.activities.stopping, true, "旧会话 A 停止收尾不得误清当前会话 B 进行中的 stopping");
  assert.deepEqual(switchRenders, [], "旧会话 A 停止收尾不得向已切换的会话 B 误触发 onAfterStop");

  resolveB({ ok: true, threadId: "antigravity-stop-b", stopped: true });
  await stopB;
  assert.equal(fx.receiptStore.getState().owners.main?.activities.stopping, false);
  assert.deepEqual(switchRenders, ["antigravity-stop-b"]);
  assert.deepEqual(notices.at(-1), { msg: "本轮已结束", isErr: false });

  // 4) WorkspaceRootApp.tsx 必须将 stopping 接入 paneIdentity.capabilities.canEditMessages 门控
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /canEditMessages\s*:/, "LP-0288：WorkspaceRootApp 必须向 paneIdentity 传入受 stopping 门控的 canEditMessages");
});

test("[LP-0289] 历史编辑提交前持久保存修改文字，不能把普通输入框草稿误作编辑内容（搬自 06-sidebar-prompt-queue-receipts:5620）", async () => {
  let resolveEdit;
  const ordinaryDraft = {
    text: "操作期间保留的普通草稿",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };
  let editRequestCount = 0;
  const handleEditRequest = async apiPath => {
    if (apiPath === "/api/action/editMessage") {
      editRequestCount += 1;
      if (editRequestCount === 1) {
        return new Promise(resolve => {
          resolveEdit = resolve;
        });
      }
      return { requestId: "req-edit-2", state: "failed", result: { ok: false, message: "编辑提交被拒绝" } };
    }
    return { ok: true };
  };
  const fx = await createEditRuntimeFixture(handleEditRequest, {
    initialThreadId: "main",
    conversationOptions: {
      draftBacking: undefined,
    },
  });
  // 注入共享 draftBacking，验证持久化记录与失败恢复衔接
  const convWithPersistence = fx.convMod.createConversationController({
    transport: {
      requestJson: handleEditRequest,
      randomId: () => `req-edit-${editRequestCount + 1}`,
      getAuthScope: () => "scope-1",
      getAuthEpoch: () => fx.receiptStore.getState().authEpoch,
    },
    threadLiveStore: fx.liveStore,
    receiptStore: fx.receiptStore,
    initialThreadId: "main",
    draftBacking: fx.draftBacking,
  });

  await fx.composer.saveDraft("main", ordinaryDraft);

  const payload = {
    threadId: "main",
    turnId: "old-turn",
    messageId: "old-message",
    prompt: "修改后的历史问题",
    quotes: [{ id: "q1", kind: "message", text: "引用内容" }],
    historyHead: "native-head",
    clientUserMessageId: "edited-client",
  };
  const submission = convWithPersistence.submitMessageEdit(payload);
  await Promise.resolve();
  await Promise.resolve();

  const pendingEntry = targetPending(fx.receiptStore, "main", payload.threadId);
  assert.ok(pendingEntry, "提交期间必须登记 pending 记录");
  assert.equal(pendingEntry.draft?.text, payload.prompt, "pending 持久化记录必须保存修改后的 payload.prompt");
  assert.equal(pendingEntry.draft?.quotes?.length, 1, "pending 持久化记录必须保存编辑引用");
  assert.equal(pendingEntry.editPayload?.clientUserMessageId, "edited-client");
  assert.equal((await fx.composer.loadDraft("main"))?.text, ordinaryDraft.text, "编辑提交前不能覆盖原有普通草稿");
  const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  assert.equal(
    typeof receiptStoreMod.isOrdinaryInputPendingRecord === "function" && receiptStoreMod.isOrdinaryInputPendingRecord(pendingEntry),
    true,
    "失败后的编辑文字可沿用普通草稿恢复",
  );

  resolveEdit({
    requestId: "req-edit-1",
    state: "completed",
    result: { ok: true, threadId: "main", deliveryState: "accepted", clientUserMessageId: "edited-client", turnId: "new-turn" },
  });
  await submission;
  assert.equal((await fx.composer.loadDraft("main"))?.text, ordinaryDraft.text, "编辑提交成功后原有普通草稿仍完整保留");

  // 失败路径：自动写入失败输入恢复横幅，且仍不覆盖普通草稿
  const failOut = await convWithPersistence.submitMessageEdit({
    ...payload,
    prompt: "失败需要恢复的历史问题",
    clientUserMessageId: "edited-client-fail",
  });
  assert.equal(failOut.status, "failed");
  const recoveries = await fx.composer.listFailedRecoveries("main");
  assert.equal(recoveries.length, 1, "编辑失败后必须写入失败输入恢复记录");
  assert.equal(recoveries[0].action, "editMessage");
  assert.equal(recoveries[0].draft.text, "失败需要恢复的历史问题");
  assert.equal((await fx.composer.loadDraft("main"))?.text, ordinaryDraft.text, "失败恢复不得覆盖原有普通草稿");
});

test("[LP-0626] thread/editProgress 分阶段进度文案与三实例确认送达后原位原子切换（搬自 02-attachments-fast-usage:1048 & C3-0176）", async () => {
  const progressLog = [];
  const protocolMessageEdit = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
  let resolveEdit;
  const fx = await createEditRuntimeFixture(
    async apiPath => {
      if (apiPath === "/api/action/editMessage") {
        return new Promise(resolve => {
          resolveEdit = resolve;
        });
      }
      return { ok: true };
    },
    {
      initialThreadId: "antigravity-progress",
      bridgeOptions: {
        onMessageEditProgress: (threadId, stage) => {
          progressLog.push({ threadId, stage, text: protocolMessageEdit.formatMessageEditProgressText(stage) });
        },
      },
    },
  );

  // 1) 预置 3 轮历史，编辑第 2 轮（turn-2），验证确认送达后 turn-1 原位保留、turn-2/turn-3 旧分支移除、同帧写入新消息且本地回退回声不清屏
  fx.liveStore.getState().ingestTurnsPatch("antigravity-progress", {
    mode: "replace",
    turns: [
      { id: "turn-1", status: "completed", items: [{ id: "u-1", type: "userMessage", text: "第一轮" }] },
      { id: "turn-2", status: "completed", items: [{ id: "u-2", type: "userMessage", text: "第二轮旧问题" }] },
      { id: "turn-3", status: "completed", items: [{ id: "u-3", type: "userMessage", text: "第三轮旧分支" }] },
    ],
  });

  const submitPromise = fx.conversation.submitMessageEdit({
    threadId: "antigravity-progress",
    turnId: "turn-2",
    messageId: "u-2",
    prompt: "第二轮修改后的问题",
    clientUserMessageId: "edit-cid-1",
  });
  await Promise.resolve();

  // 2) 分阶段进度事件：thread/editProgress 转发至 onMessageEditProgress
  fx.eventsBridge.receive({ method: "thread/editProgress", params: { threadId: "antigravity-progress", stage: "rewinding" } });
  fx.eventsBridge.receive({ method: "thread/editProgress", params: { threadId: "antigravity-progress", stage: "reconnecting" } });
  fx.eventsBridge.receive({ method: "thread/editProgress", params: { threadId: "antigravity-progress", stage: "sending" } });
  assert.deepEqual(
    progressLog.map(entry => [entry.threadId, entry.stage, entry.text]),
    [
      ["antigravity-progress", "rewinding", "正在回退本轮，请勿重复发送。"],
      ["antigravity-progress", "reconnecting", "正在重新连接，请勿重复发送。"],
      ["antigravity-progress", "sending", "正在发送并确认送达，请勿重复发送。"],
    ],
  );

  // 3) 本地编辑在途收到本次编辑自己的 remote/threadReverted 回声 -> 吸收回声，不得整页清空 turn-1
  fx.eventsBridge.receive({ method: "remote/threadReverted", params: { threadId: "antigravity-progress" } });
  assert.equal(
    fx.liveStore.getState().byThreadId["antigravity-progress"]?.turns.some(t => t.id === "turn-1"),
    true,
    "本地编辑在途收到自身 remote/threadReverted 回声时必须保留编辑前历史轮次，不得清屏",
  );

  // 4) 编辑确认送达 -> 同帧原子裁剪旧分支（turn-2/turn-3）并切入新轮次（turn-2-new），turn-1 原位保留
  resolveEdit({
    requestId: "req-edit-1",
    state: "completed",
    result: {
      ok: true,
      threadId: "antigravity-progress",
      turnId: "turn-2-new",
      messageId: "u-2-new",
      item: { id: "u-2-new", type: "userMessage", text: "第二轮修改后的问题", clientId: "edit-cid-1" },
    },
  });
  const outcome = await submitPromise;
  assert.equal(outcome.status, "completed");
  const finalTurns = fx.liveStore.getState().byThreadId["antigravity-progress"]?.turns ?? [];
  assert.deepEqual(
    finalTurns.map(t => t.id),
    ["turn-1", "turn-2-new"],
    "确认送达后必须原位保留 turn-1、移除旧分支 turn-2/turn-3 并同帧写入新轮 turn-2-new",
  );
  assert.equal(finalTurns[1].items[0]?.text, "第二轮修改后的问题");

  // 5) 生产启动路径接入 registerConversationEventsHostHooks.applyMessageEditProgress
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(
    runtimeSrc,
    /registerConversationEventsHostHooks\([\s\S]*?applyMessageEditProgress\s*:/,
    "LP-0626：useWorkspaceRuntime 必须登记真实 applyMessageEditProgress",
  );
});

test("[LP-0628] WorkspaceRootApp 透传 updateMessageEditor 全能力、messageEditRevertsFiles 门控与陈旧检测", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  assert.equal(typeof convMod.isMessageEditStale, "function", "LP-0628：必须导出 isMessageEditStale 陈旧判定函数");

  // 1) 历史编辑模式（messageEditHistory=true）：editHistoryHead 变化即判定陈旧（unavailable）
  assert.equal(
    convMod.isMessageEditStale(
      { turnId: "t1", messageId: "m1", historyHead: "head-1" },
      { capabilities: { messageEditHistory: true }, editHistoryHead: "head-2" },
    ),
    true,
  );
  assert.equal(
    convMod.isMessageEditStale(
      { turnId: "t1", messageId: "m1", historyHead: "head-1" },
      { capabilities: { messageEditHistory: true }, editHistoryHead: "head-1" },
    ),
    false,
  );
  // 2) 单条编辑模式（AGY）：editableMessage 变更即判定陈旧
  assert.equal(
    convMod.isMessageEditStale(
      { turnId: "t1", messageId: "m1", historyHead: "head-1" },
      { capabilities: { messageEditHistory: false }, editableMessage: { turnId: "t2", messageId: "m2" }, editHistoryHead: "head-1" },
    ),
    true,
  );

  // 3) WorkspaceRootApp 严格按 thread.capabilities.messageEditRevertsFiles === true 构造 editingCapabilities 并透传全部状态行 props
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /messageEditRevertsFiles\s*:/, "LP-0628：WorkspaceRootApp 必须显式读取 messageEditRevertsFiles 能力");
  assert.match(rootSrc, /messageEditModelSettings\s*:/, "LP-0628：WorkspaceRootApp 必须显式读取 messageEditModelSettings 能力");
  assert.match(rootSrc, /agyOnboardingTerminal\s*:/, "LP-0628：WorkspaceRootApp 必须显式读取 agyOnboardingTerminal 能力");
  assert.match(rootSrc, /editingCapabilities(?:\s*:|\s*,)/, "LP-0628：WorkspaceRootApp 必须透传 editingCapabilities");
  assert.match(rootSrc, /editingProgressStage\s*:/, "LP-0628：WorkspaceRootApp 必须透传 editingProgressStage");
  assert.match(rootSrc, /editingUnavailable(?:\s*:|\s*,)/, "LP-0628：WorkspaceRootApp 必须透传 editingUnavailable");
  assert.match(rootSrc, /editingLocked(?:\s*:|\s*,)/, "LP-0628：WorkspaceRootApp 必须透传 editingLocked");
  assert.match(rootSrc, /editingPending(?:\s*:|\s*,)/, "LP-0628：WorkspaceRootApp 必须透传 editingPending");
  assert.match(rootSrc, /threadModelId\s*:/, "LP-0628：WorkspaceRootApp 必须透传 threadModelId");
  assert.match(rootSrc, /threadReasoningEffort\s*:/, "LP-0628：WorkspaceRootApp 必须透传 threadReasoningEffort");
});

test("[LP-0847] WorkspaceRootApp 向行内编辑框透传 editingError（映射 statusMessage/isErrorStatus）与 onClearEditingError", async () => {
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /editingError\s*:/, "LP-0847：WorkspaceRootApp 必须向 ConversationPane 透传 editingError");
  assert.match(rootSrc, /onClearEditingError\s*:/, "LP-0847：WorkspaceRootApp 必须向 ConversationPane 透传 onClearEditingError");

  // 验证真实编辑失败链路下，普通错误不静默吞掉而是带回 error 供行内编辑状态栏（statusMessage/isErrorStatus）展示
  const fx = await createEditRuntimeFixture(
    async () => ({
      requestId: "req-edit-1",
      state: "failed",
      result: { ok: false, message: "后端拒绝编辑：消息已变更" },
    }),
    { initialThreadId: "codex-err-1" },
  );
  const out = await fx.conversation.submitMessageEdit({
    threadId: "codex-err-1",
    turnId: "t-1",
    messageId: "m-1",
    prompt: "新文本",
    clientUserMessageId: "cid-err-1",
  });
  assert.equal(out.status, "failed");
  assert.equal(out.error, "后端拒绝编辑：消息已变更");
  const protocolMessageEdit = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
  const evaluated = protocolMessageEdit.evaluateMessageEditState({
    text: "新文本",
    originalText: "旧文本",
    revertsFiles: true,
    error: out.error,
  });
  assert.equal(evaluated.statusText, "后端拒绝编辑：消息已变更");
  assert.equal(evaluated.isErrorStatus, true);
  assert.equal(evaluated.showRevertHint, false, "存在状态错误文案时必须替代左侧回退提示");
});

let sharedComposerSsrServer = null;
async function getComposerSsrServer() {
  if (!sharedComposerSsrServer) {
    const { createServer } = await import("vite");
    sharedComposerSsrServer = await createServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return sharedComposerSsrServer;
}

test.after(async () => {
  if (sharedComposerSsrServer) {
    await sharedComposerSsrServer.close();
    sharedComposerSsrServer = null;
  }
});

// LP-0242：旧用例原样搬自 temp/logic-parity/ref/scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3644「跨会话隔离：按目标后端判断审批权限」
test("[LP-0242] 跨会话隔离：按目标后端判断审批权限，并在 WorkspaceRootApp 接入 paneIdentity.capabilities.canApprove", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.resolvePaneApprovalsAllowed, "function", "LP-0242：WorkspaceRootApp 必须导出 resolvePaneApprovalsAllowed");

  const sessionObj = {
    allowApprovals: false,
    claudeAllowApprovals: true,
    antigravityAllowApprovals: true,
    capabilities: { claudeSessions: true, antigravitySessions: true },
  };
  // 原旧用例 4 条断言逐条对应：主面板为禁用审批的 Codex 时，主面板保持 false，传入 AGY/Claude 会话对象或 threadId 分别独立读取对应开关返回 true
  assert.equal(rootMod.resolvePaneApprovalsAllowed({ id: "codex-main", backend: "codex" }, sessionObj, false), false, "主面板 Codex 禁用审批时保持 false");
  assert.equal(
    rootMod.resolvePaneApprovalsAllowed({ id: "antigravity-side-1", backend: "antigravity" }, sessionObj, false),
    true,
    "主面板在 Codex 时，侧边 Antigravity 会话仍应独立读取 antigravityAllowApprovals",
  );
  assert.equal(rootMod.resolvePaneApprovalsAllowed("antigravity-side-1", sessionObj, false), true, "仅传 threadId 时也能识别 Antigravity 审批权限");
  assert.equal(
    rootMod.resolvePaneApprovalsAllowed({ id: "claude-00000000-0000-0000-0000-000000000001", backend: "claude" }, sessionObj, false),
    true,
    "主面板在 Codex 时，侧边 Claude 会话应独立读取 claudeAllowApprovals",
  );
  assert.equal(
    rootMod.resolvePaneApprovalsAllowed({ id: "claude-00000000-0000-0000-0000-000000000001", backend: "claude" }, sessionObj, true),
    false,
    "全局只读时即使后端允许审批也必须返回 false",
  );

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /resolveApprovalsAllowed/, "LP-0242：WorkspaceRootApp 生产代码必须调用 resolveApprovalsAllowed");
  assert.match(rootSrc, /capabilityOverrides\s*:\s*\{[\s\S]*?canApprove\s*:/, "LP-0242：createConversationPaneIdentity 必须传入按所属后端判定的 canApprove");
  // LP-0242：侧边会话视图 SideSessionView 也必须按侧边会话自身后端独立调用 resolveApprovalsAllowed 写入 capabilityOverrides.canApprove
  const sideSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideSrc, /resolveApprovalsAllowed/, "LP-0242：SideSessionView 必须按侧边会话自身后端调用 resolveApprovalsAllowed");
  assert.match(
    sideSrc,
    /capabilityOverrides\s*:\s*\{[\s\S]*?canApprove\s*:/,
    "LP-0242：SideSessionView 必须向 createConversationPaneIdentity 传入独立的 canApprove",
  );
});

// LP-0314：旧用例原样搬自 temp/logic-parity/ref/scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:4703「同授权切到另一会话后原发送成功仍清理原稿，不清当前会话新稿」
test("[LP-0314] 同授权切到另一会话后原发送成功仍清理原稿，不清当前会话新稿", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.isSameComposerSendTarget, "function", "LP-0314：WorkspaceRootApp 必须导出 isSameComposerSendTarget 守卫");

  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const kv = new Map();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-1", selectedThreadId: "main" });

  let resolveSend = null;
  const composer = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    draftBacking: {
      get: k => kv.get(k) ?? null,
      set: (k, v) => {
        kv.set(k, v);
      },
      remove: k => {
        kv.delete(k);
      },
    },
    transport: {
      getAuthScope: () => "scope-1",
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      randomId: () => "id-314",
      requestJson: () =>
        new Promise(resolve => {
          resolveSend = resolve;
        }),
    },
  });

  await composer.saveDraft("main", { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: "主会话原稿" });
  const sentTarget = { creating: false, threadId: "main", authEpoch: 1, authScope: "scope-1" };
  const sendPromise = composer.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "main",
    backend: "codex",
    draft: { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: "主会话原稿" },
  });
  await Promise.resolve();

  // 发送在途切到 control 并键入新草稿
  let currentTarget = { creating: false, threadId: "control", authEpoch: 1, authScope: "scope-1" };
  let editorDraftText = "另一会话的新稿";
  await composer.saveDraft("control", { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: editorDraftText });

  resolveSend({
    requestId: "id-314",
    state: "completed",
    result: { ok: true, threadId: "main", turnId: "turn-main-1", messageId: "msg-main-1" },
  });
  const outcome = await sendPromise;
  assert.equal(outcome.status, "completed");

  if (rootMod.isSameComposerSendTarget(sentTarget, currentTarget)) {
    editorDraftText = "";
  }
  assert.equal(await composer.loadDraft("main"), null, "原会话 main 的持久化草稿必须清理");
  assert.equal((await composer.loadDraft("control"))?.text, "另一会话的新稿", "当前会话 control 持久化草稿必须完整保留");
  assert.equal(editorDraftText, "另一会话的新稿", "当前编辑器输入内容必须完整保留");
  assert.equal(rootMod.isSameComposerSendTarget(sentTarget, { creating: false, threadId: "main", authEpoch: 1, authScope: "scope-1" }), true);
  assert.equal(rootMod.isSameComposerSendTarget(sentTarget, { creating: false, threadId: "main", authEpoch: 2, authScope: "scope-1" }), false);

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /isSameComposerSendTarget\(/, "LP-0314：WorkspaceRootApp handleSubmitPrompt 必须在清空编辑器草稿前校验当前活跃目标");
});

// LP-0328：旧用例对齐 temp/logic-parity/ref/scripts/user-message-nav.test.mjs:992「user-message-nav: 书签持久化、跨会话/跨授权隔离、点击不冒泡不跳转、无稳定键禁用」
test("[LP-0328] user-message-nav 书签跨授权隔离：WorkspaceRootApp 透传 navOwnerScope=authState.authScope", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { NavPreviewBubble } = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavPreview.tsx");
  const navProtocol = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/user-message-nav.ts");
  const kv = new Map();
  const storage = {
    getItem: k => kv.get(k) ?? null,
    setItem: (k, v) => {
      kv.set(k, String(v));
    },
  };
  const store = navProtocol.createBookmarkStore({ storage });
  assert.equal(store.toggle("scope-alpha", "thread-bm-1", "turn-1"), true);
  assert.deepEqual(store.list("scope-alpha", "thread-bm-1"), ["turn-1"]);
  assert.ok(storage.getItem(navProtocol.USER_MSG_NAV_BOOKMARK_STORAGE_KEY)?.includes("turn-1"));

  // 同 threadId 切换不同授权作用域 -> 严格隔离为空
  assert.deepEqual(store.list("scope-beta", "thread-bm-1"), [], "不同授权查看同 ID 会话书签必须隔离为空");

  // 切到另一会话 -> 严格隔离为空
  assert.deepEqual(store.list("scope-alpha", "thread-bm-2"), [], "不同会话书签必须隔离为空");

  // 重新挂载新实例回到原 scope + threadId -> 书签从持久化恢复
  const restored = navProtocol.createBookmarkStore({ storage });
  assert.deepEqual(restored.list("scope-alpha", "thread-bm-1"), ["turn-1"], "重新回到原授权作用域与会话时须从持久化恢复书签");

  // 无稳定键条目 -> 书签按钮禁用（disabled + aria-disabled="true"）
  const disabledPreviewHtml = renderToStaticMarkup(
    React.createElement(NavPreviewBubble, {
      entry: {
        id: "u-no-key",
        ordinal: 4,
        messageId: "u-no-key",
        turnId: null,
        bookmarkKey: "",
        userPreview: "无稳定键消息",
        replyPreview: "",
        loaded: true,
        artifacts: [],
      },
      bookmarked: false,
      topOffsetPx: 100,
      loading: false,
      bookmarkBtnRef: { current: null },
      onToggleBookmark: () => {},
      onJump: () => {},
      onKeyDown: () => {},
      onMouseEnter: () => {},
      onMouseLeave: () => {},
    }),
  );
  assert.match(disabledPreviewHtml, /disabled=""/, "无稳定键条目书签按钮必须禁用");
  assert.match(disabledPreviewHtml, /aria-disabled="true"/, "无稳定键条目书签按钮须带 aria-disabled=true");

  // 生产宿主 WorkspaceRootApp 必须向 ConversationPane 透传 navOwnerScope（含 authState.authScope）
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /navOwnerScope\s*:\s*authState\.authScope/, "LP-0328：WorkspaceRootApp 必须透传 navOwnerScope={authState.authScope}");
});

test("新建非目标会话：携带 clientUserMessageId 并在确认后写入防消失池消除空窗，原生到达 1:1 去重且目标创建严禁混入", async () => {
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore, createThreadLiveStore, reconcileConfirmedMessages, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-create", selectedThreadId: null });

  const calls = [];
  let resolveDirectCreate = null;
  let seq = 0;
  const composer = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    onApplyGoalComposerReceipt: async () => {},
    transport: {
      getAuthScope: () => "scope-create",
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      randomId: () => `cid-create-${++seq}`,
      requestJson: (apiPath, body, opts) => {
        calls.push({ apiPath, body, idempotencyKey: opts?.idempotencyKey });
        if (apiPath === "/api/action/create" && body?.prompt === "新建首条消息") {
          return new Promise(resolve => {
            resolveDirectCreate = resolve;
          });
        }
        if (apiPath === "/api/action/create" && body?.goalMode === true) {
          return Promise.resolve({ requestId: opts?.idempotencyKey || "g-1", state: "completed", result: { ok: true, threadId: "goal-created-1" } });
        }
        if (apiPath === "/api/action/create" && body?.prompt === "慢创建首条消息") {
          return Promise.resolve({ requestId: opts?.idempotencyKey || "slow-1", state: "pending", result: { message: "等待创建" } });
        }
        if (apiPath.startsWith("/api/receipts/")) {
          return Promise.resolve({
            requestId: decodeURIComponent(apiPath.slice("/api/receipts/".length)),
            state: "completed",
            result: { ok: true, threadId: "codex-created-slow", turnId: "turn-slow-1" },
          });
        }
        return Promise.resolve({ ok: true });
      },
    },
  });

  // 1) 普通新建：响应前不提前插正文，确认后录入 confirmedMessages 撑住 turn/started 空 items 窗口，原生到达 1:1 接替
  const directPromise = composer.submitMessage({
    ownerKey: "main",
    creating: true,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    draft: { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: "新建首条消息" },
  });
  await Promise.resolve();
  assert.equal(calls.length, 1);
  const directCid = calls[0].body.clientUserMessageId;
  assert.equal(typeof directCid, "string");
  assert.ok(directCid.length > 0, "非目标 create 请求体必须携带 clientUserMessageId");
  assert.equal(receiptStore.getState().owners.main?.confirmedMessages?.length ?? 0, 0, "服务端确认前严禁提前写入正文");

  resolveDirectCreate({
    requestId: calls[0].idempotencyKey,
    state: "completed",
    result: { ok: true, threadId: "codex-created-1", turnId: "turn-c1", clientUserMessageId: directCid },
  });
  const directOut = await directPromise;
  assert.equal(directOut.status, "completed");

  const confirmedAfterCreate = receiptStore.getState().owners.main?.confirmedMessages ?? [];
  assert.equal(confirmedAfterCreate.length, 1);
  assert.equal(confirmedAfterCreate[0].threadId, "codex-created-1");
  assert.equal(confirmedAfterCreate[0].clientMessageId, directCid);

  const beforeItemStarted = reconcileConfirmedMessages(confirmedAfterCreate, [{ id: "turn-c1", status: "inProgress", items: [] }], {
    threadId: "codex-created-1",
  });
  const earlyUsers = beforeItemStarted.turns.flatMap(turn => (turn.items || []).filter(item => item.type === "userMessage"));
  assert.equal(earlyUsers.length, 1, "turn/started 尚无 items 时由已确认首条消息兜底非空正文");

  const afterItemStarted = reconcileConfirmedMessages(
    confirmedAfterCreate,
    [
      {
        id: "turn-c1",
        status: "inProgress",
        items: [{ id: "u-native-1", type: "userMessage", clientId: directCid, content: [{ type: "text", text: "新建首条消息" }] }],
      },
    ],
    { threadId: "codex-created-1" },
  );
  const dedupedUsers = afterItemStarted.turns.flatMap(turn => (turn.items || []).filter(item => item.type === "userMessage"));
  assert.equal(dedupedUsers.length, 1, "原生 userMessage 到达后按 clientId 1:1 接替不重复");
  assert.equal(dedupedUsers[0].id, "u-native-1");

  // 2) 目标模式新建：遵循服务端 goal 字段白名单，不得携带 clientUserMessageId 也不写入普通 confirmedMessages
  const goalOut = await composer.submitMessage({
    ownerKey: "main",
    creating: true,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    goalSupported: true,
    draft: { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: "目标任务", goalMode: true },
  });
  assert.equal(goalOut.status, "completed");
  const goalCall = calls.find(entry => entry.body?.goalMode === true);
  assert.equal(Object.hasOwn(goalCall.body, "clientUserMessageId"), false, "目标模式 create 不得携带 clientUserMessageId");
  assert.equal(
    (receiptStore.getState().owners.main?.confirmedMessages ?? []).some(rec => rec.threadId === "goal-created-1"),
    false,
    "目标模式 create 不得写入普通首条消息防消失池",
  );

  // 3) 202 pending 慢创建轮询结案后同样录入已确认首条消息
  const slowOut = await composer.submitMessage({
    ownerKey: "main",
    creating: true,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    draft: { ...viewProjectors.EMPTY_COMPOSER_DRAFT, text: "慢创建首条消息" },
  });
  assert.equal(slowOut.status, "pending");
  const polled = await composer.pollPendingReceipt("main", slowOut.receiptId);
  assert.equal(polled.state, "completed");
  assert.equal(
    (receiptStore.getState().owners.main?.confirmedMessages ?? []).some(rec => rec.threadId === "codex-created-slow" && rec.text === "慢创建首条消息"),
    true,
    "202 慢创建轮询完成后须同样写入已确认首条消息",
  );
  composer.dispose();
});

test("[LP-0452] 异步问答宿主接线：ConversationDockStage 透传查回执/解锁/backendOnline，WorkspaceRootApp 绑定 controller", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  const pane = createConversationPaneIdentity({ paneId: "main-pane", paneKind: "main", threadId: "t-async-1", backend: "codex" });

  // 后端离线（connected: false）+ unknown 异步问答 -> 透传 backendOnline=false 禁用查回执并展示离线/确认文案
  const html = renderToStaticMarkup(
    React.createElement(ConversationDockStage, {
      props: {
        pane,
        items: [],
        connected: false,
        onCheckAsyncReceipt: () => {},
        onUnlockAsyncReceipt: () => {},
      },
      currentDockMode: "card",
      updateDockMode: () => {},
      dispatchDockEvent: () => {},
      effectiveApprovals: [],
      effectiveQuestions: [
        {
          id: "q-async-unknown",
          isAsync: true,
          status: "confirming",
          submissionState: "unknown",
          hasLocalReceipt: true,
          receiptSkip: false,
          questions: [{ id: "f1", prompt: "是否继续？" }],
        },
      ],
      effectiveElicitations: [],
      hasActiveDock: true,
      compactComposerForDock: false,
      onSubmitPrompt: () => {},
      onPreviewAttachmentImage: () => {},
    }),
  );
  assert.ok(html.includes("正在确认回答结果。"), "unknown 异步问答须展示确认状态文案");
  assert.ok(html.includes("查回执") && html.includes("已人工确认"), "unknown 异步问答须展示「查回执」与「已人工确认」");
  assert.match(
    html,
    /disabled=""[^>]*aria-label="只查询原问答提交回执，不会重复提交"|aria-label="只查询原问答提交回执，不会重复提交"[^>]*disabled=""/,
    "LP-0452：ConversationDockStage 必须透传 backendOnline={props.connected !== false} 使离线态禁用查回执",
  );

  const typesSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/conversationPaneTypes.ts"), "utf8");
  const stageSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(typesSrc, /onCheckAsyncReceipt\?:/, "conversationPaneTypes 须声明 onCheckAsyncReceipt");
  assert.match(typesSrc, /onUnlockAsyncReceipt\?:/, "conversationPaneTypes 须声明 onUnlockAsyncReceipt");
  assert.match(
    stageSrc,
    /backendOnline=\{props\.connected !== false\}/,
    "ConversationDockStage 须向 ApprovalDock 透传 backendOnline={props.connected !== false}",
  );
  assert.match(stageSrc, /onCheckAsyncReceipt=\{props\.onCheckAsyncReceipt\}/, "ConversationDockStage 须透传 onCheckAsyncReceipt");
  assert.match(stageSrc, /onUnlockAsyncReceipt=\{props\.onUnlockAsyncReceipt\}/, "ConversationDockStage 须透传 onUnlockAsyncReceipt");
  assert.match(
    rootSrc,
    /onCheckAsyncReceipt\s*:[\s\S]*?recoverAsyncQuestionReceipts/,
    "WorkspaceRootApp 须接入 onCheckAsyncReceipt -> recoverAsyncQuestionReceipts",
  );
  assert.match(
    rootSrc,
    /onUnlockAsyncReceipt\s*:[\s\S]*?dismissAsyncQuestionReceipt/,
    "WorkspaceRootApp 须接入 onUnlockAsyncReceipt -> dismissAsyncQuestionReceipt",
  );
});

test("[LP-0455] 只读或无远程审批权限的非子智能体面板仍渲染审批/问答卡片与无权提示（subagent 除外）", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { useConversationDockController } = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");

  const sampleApproval = {
    id: "ap-ro-1",
    kind: "unknown",
    method: "custom/unknownApproval",
    title: "等待你的授权",
    description: "ls -la",
  };
  const sampleQuestion = {
    id: "q-ro-1",
    isAsync: true,
    questions: [{ id: "f1", prompt: "请确认环境" }],
  };

  function HarnessDockProbe({ pane, approvals = [], questions = [] }) {
    const dock = useConversationDockController({
      pane,
      windowMode: "live_tail",
      itemsCount: 1,
      approvals,
      questions,
      elicitations: [],
    });
    return React.createElement(
      "div",
      {
        "data-effective-approvals": String(dock.effectiveApprovals.length),
        "data-effective-questions": String(dock.effectiveQuestions.length),
        "data-has-active-dock": String(dock.hasActiveDock),
      },
      React.createElement(ConversationDockStage, {
        props: { pane, items: [], connected: true },
        currentDockMode: dock.currentDockMode,
        updateDockMode: dock.updateDockMode,
        dispatchDockEvent: dock.dispatchDockEvent,
        effectiveApprovals: dock.effectiveApprovals,
        effectiveQuestions: dock.effectiveQuestions,
        effectiveElicitations: dock.effectiveElicitations,
        hasActiveDock: dock.hasActiveDock,
        compactComposerForDock: dock.compactComposerForDock,
        onSubmitPrompt: () => {},
        onPreviewAttachmentImage: () => {},
      }),
    );
  }

  // 1) 主面板可写但单后端禁用审批（canApprove: false, readOnly: false）-> 仍展示审批内容与「此设备没有远程审批权限。」
  const noApprovePane = createConversationPaneIdentity({
    paneId: "main-pane",
    paneKind: "main",
    threadId: "t-ro-1",
    backend: "codex",
    capabilityOverrides: { readOnly: false, canApprove: false },
  });
  const noApproveHtml = renderToStaticMarkup(React.createElement(HarnessDockProbe, { pane: noApprovePane, approvals: [sampleApproval] }));
  assert.ok(noApproveHtml.includes('data-effective-approvals="1"'), "无审批权限主面板不得清空 effectiveApprovals");
  assert.ok(noApproveHtml.includes('data-has-active-dock="true"'), "无审批权限主面板须保持 hasActiveDock=true");
  assert.ok(noApproveHtml.includes("等待你的授权"), "无审批权限主面板须渲染审批标题");
  assert.ok(noApproveHtml.includes("此设备没有远程审批权限。"), "无审批权限主面板须在底部提示「此设备没有远程审批权限。」");

  // 2) 只读主面板收到问答请求 -> 仍展示问答内容与「此设备没有问答回复权限，请使用有权限的远程设备处理。」
  const readOnlyPane = createConversationPaneIdentity({
    paneId: "main-pane",
    paneKind: "main",
    threadId: "t-ro-2",
    backend: "codex",
    capabilityOverrides: { readOnly: true },
  });
  const readOnlyQHtml = renderToStaticMarkup(React.createElement(HarnessDockProbe, { pane: readOnlyPane, questions: [sampleQuestion] }));
  assert.ok(readOnlyQHtml.includes('data-effective-questions="1"'), "只读主面板不得清空 effectiveQuestions");
  assert.ok(readOnlyQHtml.includes("此设备没有问答回复权限，请使用有权限的远程设备处理。"), "只读主面板问答须展示无权提示");

  // 3) subagent 面板强制不展示任何审批/问答
  const subagentPane = createConversationPaneIdentity({ paneId: "sub-1", paneKind: "subagent", threadId: "t-sub-1", backend: "codex" });
  const subHtml = renderToStaticMarkup(React.createElement(HarnessDockProbe, { pane: subagentPane, approvals: [sampleApproval], questions: [sampleQuestion] }));
  assert.ok(subHtml.includes('data-effective-approvals="0"'), "subagent 面板必须清空 effectiveApprovals");
  assert.ok(subHtml.includes('data-has-active-dock="false"'), "subagent 面板 hasActiveDock 必须为 false");
});

test("[LP-0456] Claude nativeDialog 审批回调完整透传 optionId / optionIndex / feedback 到 approval.submitApproval", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.buildApprovalSubmitOptions, "function", "LP-0456：WorkspaceRootApp 必须导出 buildApprovalSubmitOptions 透传辅助");

  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const posted = [];
  const receiptStore = createReceiptStore();
  const liveStore = createThreadLiveStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-1" });
  const approvalCtrl = createApprovalController({
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
      randomId: () => `req-456-${posted.length + 1}`,
      requestJson: async (apiPath, body) => {
        posted.push({ apiPath, body });
        return { requestId: `req-456-${posted.length}`, state: "completed", result: { ok: true, requests: [] } };
      },
    },
  });

  const planReq = { id: "nd-plan-1", method: "claude/nativeDialog/requestApproval", params: { nativeDialog: { kind: "plan", state: "waiting" } } };
  await approvalCtrl.submitApproval("main", "claude:t-1", planReq, rootMod.buildApprovalSubmitOptions("allow_once", { optionIndex: 2 }));
  await approvalCtrl.submitApproval("main", "claude:t-1", planReq, rootMod.buildApprovalSubmitOptions("deny", { feedback: "补充边界处理" }));

  assert.equal(posted[0].apiPath, "/api/action/approve");
  assert.equal(posted[0].body.decision, "accept");
  assert.equal(posted[0].body.option, 2, "Claude 计划审批批准项必须透传原生 optionIndex -> option");
  assert.equal(posted[1].body.decision, "decline");
  assert.equal(posted[1].body.feedback, "补充边界处理", "Claude 计划修改意见必须透传 feedback");

  const typesSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/conversationPaneTypes.ts"), "utf8");
  assert.match(typesSrc, /onApproveDecision\?[\s\S]*?ApprovalDecisionExtra/, "conversationPaneTypes.onApproveDecision 须使用完整 ApprovalDecisionExtra 类型");
});

test("[LP-0730] 远程退出宿主接线：确认框文案、expectedDeviceId 校验与失败错误提示（WorkspaceRootApp / LoginScreen）", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const expectedDesc = "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。";
  const logoutContent = rootMod.resolveRootConfirmDialogContent({ kind: "logout", expectedDeviceId: "dev-730" });
  assert.equal(logoutContent.description, expectedDesc, "LP-0730：WorkspaceRootApp 退出确认文案必须与 6072e9be6 一致");
  assert.equal(logoutContent.title, "退出");
  assert.equal(logoutContent.confirmLabel, "退出");

  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  assert.ok(
    findCalls(rootAst, c => getMemberPath(c.callee) === "setConfirmDialog").some(c => {
      const payload = getObjProp(c.arguments[0], "payload")?.value;
      return getStaticStringValue(getObjProp(payload, "kind")?.value) === "logout" && getMemberPath(getObjProp(payload, "expectedDeviceId")?.value) === "authState.deviceId";
    }),
    "LP-0730：WorkspaceRootApp 打开退出确认框时须快照 authState.deviceId",
  );
  const rootLogoutCall = findCalls(rootAst, c => getMemberPath(c.callee) === "auth.logout" && getMemberPath(getObjProp(c.arguments[0], "expectedDeviceId")?.value) === "confirmState.expectedDeviceId")[0];
  assert.ok(rootLogoutCall, "LP-0730：WorkspaceRootApp 确认退出须传 expectedDeviceId");
  assert.ok(
    hasAncestor(rootAst, rootLogoutCall, anc => anc.type === "CallExpression" && anc.callee?.type === "MemberExpression" && anc.callee.property?.name === "catch" && findCalls({ program: anc.arguments[0] }, cc => getMemberPath(cc.callee) === "showNotice").length > 0),
    "LP-0730：WorkspaceRootApp 须捕获 logout 失败并调用 showNotice 提示错误",
  );

  const loginAst = parseTsxAst("apps/elves-workspace/src/workspace/LoginScreen.tsx");
  const loginDialog = findJsxOpenings(loginAst, el => getMemberPath(el.name) === "ConfirmDialog")[0];
  assert.ok(loginDialog && collectStringLiterals(getJsxAttrValueNode(loginDialog, "description")).includes(expectedDesc), "LP-0730：LoginScreen 退出确认文案必须与 6072e9be6 一致");
  const loginLogoutCall = findCalls(loginAst, c => getMemberPath(c.callee) === "onLogout" && Boolean(getObjProp(c.arguments[0], "expectedDeviceId")))[0];
  assert.ok(loginLogoutCall, "LP-0730：LoginScreen 须快照并透传 expectedDeviceId 给 onLogout");
  let loginCatchShowsToast = false;
  walkAst(loginAst.program, n => {
    if (n.type === "CallExpression" && n.callee?.type === "MemberExpression" && n.callee.property?.name === "catch") {
      const chainText = astNodeText(loginAst, n.callee.object);
      if (chainText.includes("onLogout(") && findCalls({ program: n.arguments[0] }, cc => getMemberPath(cc.callee) === "showToast").length > 0) loginCatchShowsToast = true;
    }
  });
  assert.ok(loginCatchShowsToast, "LP-0730：LoginScreen 须捕获 onLogout 失败并提示错误");
});

// LP-0004（附录 B.6 / 旧位置 assets/harness/features/messages/edited-files.js:16-37,435,464-490）
test("[LP-0004] 已编辑文件卡点击文件行在卡片内展开修改记录、跨卸载保留展开态并按会话 cwd 显示相对路径", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const itemViews = await server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");
  const { EditedFilesSummaryCard, formatEditedFileRecordsText, setEditedFileRowOpenStateForTest, clearEditedFilesOpenStateForTest } = itemViews;

  assert.equal(typeof formatEditedFileRecordsText, "function", "MessageItemViews 必须导出 formatEditedFileRecordsText");
  assert.equal(typeof setEditedFileRowOpenStateForTest, "function", "MessageItemViews 必须导出展开状态持久化读写辅助");

  // 1) 相对 cwd 显示路径（Windows 与 POSIX 路径）
  const winTurns = [
    {
      id: "turn-win-1",
      status: "completed",
      items: [
        {
          id: "fc-1",
          type: "fileChange",
          status: "completed",
          changes: [
            {
              path: "E:\\code\\proj\\src\\app.ts",
              kind: "move",
              diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
            },
            { path: "E:\\code\\proj\\src\\empty.ts", kind: "add", diff: "" },
          ],
        },
        { id: "a-1", type: "agentMessage", text: "done", status: "completed", phase: "final_answer" },
      ],
    },
  ];
  const projected = viewProjectors.projectTurnsToTranscript(winTurns, { backend: "codex", cwd: "E:\\code\\proj" });
  const cardItem = projected.find(it => it.role === "edited_files");
  assert.ok(cardItem && cardItem.editedFiles?.length === 2, "应投影出包含 2 个文件的 edited_files 汇总卡");
  assert.equal(cardItem.editedFiles[0].displayPath, "src/app.ts", "Windows 路径应相对 cwd 去除工作目录前缀");
  assert.equal(cardItem.editedFiles[1].displayPath, "src/empty.ts", "无 diff 文件也应相对 cwd 显示");

  // 2) 多条修改记录格式（记录 N · 新增/修改/删除/移动 + 去除 diff 文件头 + 空 diff 兜底文案）
  const singleMove = formatEditedFileRecordsText({
    path: "E:\\code\\proj\\src\\app.ts",
    displayPath: "src/app.ts",
    kind: "rename",
    records: [
      { kind: "move", diff: "diff --git a/src/app.ts b/src/app.ts\nindex 111..222 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new" },
    ],
  });
  assert.equal(singleMove, "移动\n@@ -1 +1 @@\n-old\n+new", "单条移动记录应显示「移动」且去除 diff 文件头");

  const multiRecords = formatEditedFileRecordsText({
    path: "/repo/src/multi.ts",
    displayPath: "src/multi.ts",
    kind: "update",
    records: [
      { kind: "create", diff: "+const a = 1;" },
      { kind: "update", diff: "" },
      { kind: "delete", diff: "-const a = 1;" },
      { kind: "rename", diff: "" },
    ],
  });
  assert.equal(
    multiRecords,
    "记录 1 · 新增\n+const a = 1;\n\n记录 2 · 修改\n该次修改未提供差异内容。\n\n记录 3 · 删除\n-const a = 1;\n\n记录 4 · 移动\n该次修改未提供差异内容。",
    "多条记录必须按操作顺序展示「记录 N · 类型」与空 diff 兜底文案",
  );

  // 3) 卡片内文件行必须是 <details class="edited-files-row"> 而非打开未暂存 diff 的 <button>；且跨虚拟列表卸载/重挂保留展开状态
  clearEditedFilesOpenStateForTest();
  const sampleFiles = [
    { path: "E:\\code\\proj\\src\\app.ts", displayPath: "src/app.ts", kind: "rename", records: [{ kind: "move", diff: "+new" }] },
    { path: "E:\\code\\proj\\src\\empty.ts", displayPath: "src/empty.ts", kind: "add", records: [{ kind: "add", diff: "" }] },
    { path: "E:\\code\\proj\\src\\c.ts", displayPath: "src/c.ts", kind: "update", records: [{ kind: "update", diff: "+c" }] },
    { path: "E:\\code\\proj\\src\\d.ts", displayPath: "src/d.ts", kind: "delete", records: [{ kind: "delete", diff: "-d" }] },
  ];
  const closedHtml = renderToStaticMarkup(
    React.createElement(EditedFilesSummaryCard, {
      files: sampleFiles,
      onOpenDiff: () => {
        throw new Error("不得再渲染打开未暂存 diff 的按钮分支");
      },
    }),
  );
  assert.doesNotMatch(closedHtml, /<button[^>]*data-role="edited-file-row"/, "已编辑文件行禁止再渲染打开未暂存 diff 的按钮分支");
  assert.match(closedHtml, /<details[^>]*data-role="edited-file-row"[^>]*class="edited-files-row/, "每个文件行必须渲染为 <details class=edited-files-row>");
  assert.match(closedHtml, /<summary[^>]*title="src\/app\.ts"/, "文件行 summary 必须保留完整相对路径 title 悬停说明");
  assert.match(closedHtml, /再显示 1 个文件/, "超过 3 个文件时必须显示展开按钮");

  // 模拟展开第 2 个无 diff 文件行并跨虚拟列表卸载重挂：必须恢复 open 状态，不渲染已移除的顶部说明标题，且保留兜底文案
  setEditedFileRowOpenStateForTest(sampleFiles, "E:\\code\\proj\\src\\empty.ts", true);
  const reopenedHtml = renderToStaticMarkup(React.createElement(EditedFilesSummaryCard, { files: sampleFiles }));
  assert.match(reopenedHtml, /<details[^>]*data-file-path="E:\\code\\proj\\src\\empty\.ts"[^>]*open=""/, "卸载重挂后已展开的文件行必须保持 open");
  assert.doesNotMatch(reopenedHtml, /此轮文件修改记录（按操作顺序）/, "展开详情不得再展示已移除的「此轮文件修改记录（按操作顺序）」标题");
  assert.match(reopenedHtml, /edited-files-heading flex items-center justify-between/, "标题行须为单行左右排布");
  assert.match(reopenedHtml, /edited-files-icon inline-flex h-7 w-7/, "图标底框须为紧凑 28×28 尺寸");
  assert.match(reopenedHtml, /新增[\s\S]*该次修改未提供差异内容。/, "无 diff 文件展开后必须显示「该次修改未提供差异内容。」");
  clearEditedFilesOpenStateForTest();

  // 4) 生产宿主接线：WorkspaceRootApp 与 SubagentSessionView 必须传 cwd，且 WorkspaceRootApp 必须删除 onOpenDiff
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const subagentSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SubagentSessionView.tsx"), "utf8");
  const itemViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  assert.doesNotMatch(rootSrc, /onOpenDiff\s*:\s*path\s*=>[\s\S]*?openDiffTab/, "WorkspaceRootApp 不得再向已编辑文件卡传入打开未暂存 diff 的 onOpenDiff");
  const cacheSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/transcriptProjectionCache.ts"), "utf8");
  assert.match(
    rootSrc,
    /transcriptProjectionCacheRef\.current!\.project\(\{[\s\S]*?projectOptions:\s*\{[\s\S]*?\bcwd\b/,
    "WorkspaceRootApp 经 transcriptProjectionCache 调用投影必须传入 cwd",
  );
  assert.match(cacheSrc, /projectTurnsToTranscript\(/, "transcriptProjectionCache 必须复用 projectTurnsToTranscript");
  assert.match(subagentSrc, /useTranscriptProjectionCache\(4\)/, "SubagentSessionView 必须接入容量 4 的 transcriptProjectionCache");
  assert.match(
    subagentSrc,
    /projectionCache\.project\(\{[\s\S]*?projectOptions:\s*\{[\s\S]*?\bcwd\b/,
    "SubagentSessionView 经 transcriptProjectionCache 调用投影必须传入 cwd",
  );
  assert.match(itemViewsSrc, /onToggle=\{[\s\S]*?onToggleOpen\?\.\(\)/, "EditedFilesSummaryCard 文件行 <details> onToggle 必须触发 onToggleOpen 锚定");
});

// LP-0583（旧位置 assets/harness/features/composer/session-send-controller.js:2291-2326 & turn-error.js:432-445 & 16-ws-binary-media-collapsed.case.mjs:2015-2017）
test("[LP-0583] Codex 终态限额/过载重试按钮严格按 codexTurnRetry 能力、最新轮次、非只读与空闲态门控", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { TurnErrorNotice } = await server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");

  assert.equal(typeof viewProjectors.canRetryFailedTurn, "function", "workspaceViewProjectors 必须导出 canRetryFailedTurn");

  const turns = [
    {
      id: "t-old",
      status: "failed",
      items: [{ id: "u-1", type: "userMessage", text: "hi" }],
      error: { message: "Rate limit exceeded", statusCode: 429, codexErrorInfo: "usageLimitExceeded" },
    },
    {
      id: "t-last",
      status: "failed",
      items: [{ id: "u-2", type: "userMessage", text: "again" }],
      error: { message: "Server overloaded", statusCode: 529, codexErrorInfo: "serverOverloaded" },
    },
  ];

  // 1) 未声明 codexTurnRetry 能力或未传 retryGate 时：所有轮次 canRetry 必须为 false
  const noCapItems = viewProjectors.projectTurnsToTranscript(turns, { backend: "codex", threadId: "th-1" });
  const noCapErrors = noCapItems.filter(it => it.role === "error");
  assert.equal(noCapErrors.length, 2);
  assert.equal(noCapErrors[0].errorPayload?.canRetry, false, "未声明 codexTurnRetry 时历史轮次不得开放重试");
  assert.equal(noCapErrors[1].errorPayload?.canRetry, false, "未声明 codexTurnRetry 时最新轮次也不得开放重试");

  // 2) 声明 codexTurnRetry=true + Codex + 在线 + 非只读 + 空闲：仅最新轮次 canRetry=true，历史轮次为 false
  const allowedGate = {
    codexTurnRetrySupported: true,
    connected: true,
    instanceReady: true,
    readOnly: false,
    deleting: false,
    sending: false,
    stopping: false,
    fastSaving: false,
    busy: false,
    hasPendingReceipt: false,
    compacting: false,
    hasPendingRequests: false,
  };
  const okItems = viewProjectors.projectTurnsToTranscript(turns, {
    backend: "codex",
    threadId: "th-1",
    threadRunning: false,
    retryGate: allowedGate,
  });
  const okErrors = okItems.filter(it => it.role === "error");
  assert.equal(okErrors[0].errorPayload?.canRetry, false, "非最新轮次绝不渲染重试按钮");
  assert.equal(okErrors[1].errorPayload?.canRetry, true, "满足全部门控的 Codex 最新轮次限额/过载错误应开放重试");

  // 3) 只读、运行中、离线、压缩中、存在审批、Claude/AGY 实例、非限额/过载错误均必须拦截
  const blockedCases = [
    ["只读态", { backend: "codex", threadRunning: false, retryGate: { ...allowedGate, readOnly: true } }],
    ["运行中", { backend: "codex", threadRunning: true, retryGate: allowedGate }],
    ["离线态", { backend: "codex", threadRunning: false, retryGate: { ...allowedGate, connected: false } }],
    ["压缩中", { backend: "codex", threadRunning: false, retryGate: { ...allowedGate, compacting: true } }],
    ["存在待处理审批", { backend: "codex", threadRunning: false, retryGate: { ...allowedGate, hasPendingRequests: true } }],
    ["Claude 实例", { backend: "claude", threadRunning: false, retryGate: allowedGate }],
    ["Antigravity 实例", { backend: "antigravity", threadRunning: false, retryGate: allowedGate }],
  ];
  for (const [label, opts] of blockedCases) {
    const items = viewProjectors.projectTurnsToTranscript(turns, { threadId: "th-1", ...opts });
    const latestErr = items.filter(it => it.role === "error").at(-1);
    assert.equal(latestErr?.errorPayload?.canRetry, false, `${label} 绝不得开放重试按钮`);
  }

  // 4) 正在提交本次重试期间（sending/busy 为 true 且 retryingTurnErrorId 命中本错误项），保留按钮处于加载禁用态避免闪烁
  const retryingItems = viewProjectors.projectTurnsToTranscript(turns, {
    backend: "codex",
    threadId: "th-1",
    threadRunning: false,
    retryGate: { ...allowedGate, sending: true, busy: true, retryingTurnErrorId: "turn-error-t-last" },
  });
  assert.equal(retryingItems.filter(it => it.role === "error").at(-1)?.errorPayload?.canRetry, true, "正在重试本轮期间应保留按钮以免界面闪烁");

  // 5) 渲染断言（搬自旧用例 16-ws-binary-media-collapsed.case.mjs:2015-2017）：无原生 title，保留 aria-label="重试"/"正在重试"
  const retryBtnHtml = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: okErrors[1].errorPayload, backend: "codex", onRetry: () => {} }));
  assert.match(retryBtnHtml, /data-role="turn-error-retry-button"/, "允许重试时应渲染内联重试按钮");
  assert.match(retryBtnHtml, /aria-label="重试"/, "重试按钮必须保留 aria-label=重试");
  assert.doesNotMatch(retryBtnHtml, /data-role="turn-error-retry-button"[^>]*\stitle="/, "带文字的重试按钮不得设置原生 title");

  const blockedBtnHtml = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: okErrors[0].errorPayload, backend: "codex", onRetry: () => {} }));
  assert.doesNotMatch(blockedBtnHtml, /data-role="turn-error-retry-button"/, "canRetry=false 时绝不得渲染重试按钮");

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /authState\.capabilities\.codexTurnRetry\s*===\s*true/, "WorkspaceRootApp 必须读取 authState.capabilities.codexTurnRetry 能力门控");
});

// LP-0535（旧位置 assets/harness/features/composer/session-menu-controller.js:1478-1509）
test("[LP-0535] 输入框 @ 提及搜索按 capabilities.workspaceMentionSearch 分流 mention-search 或降级 /api/workspace/files", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const calls = [];
  const catalog = createComposerCatalogController({
    transport: {
      getScope: () => "scope-1",
      getAuthEpoch: () => 1,
      randomId: () => "r-1",
      requestJson: async (apiPath, body) => {
        calls.push({ apiPath, body });
        if (apiPath === "/api/workspace/mention-search") {
          return { items: [{ path: "src/index.ts", name: "index.ts", kind: "file" }] };
        }
        if (apiPath === "/api/workspace/files") {
          return {
            files: [
              { path: "src/app.ts", name: "app.ts", kind: "file" },
              { path: "README.md", name: "README.md", kind: "file" },
            ],
          };
        }
        return {};
      },
    },
    threadLiveStore: createThreadLiveStore(),
  });

  const supportedList = await catalog.searchFileMentions({ threadId: "t-1" }, "idx", { supportsMentionSearch: true });
  assert.equal(calls[0].apiPath, "/api/workspace/mention-search");
  assert.equal(calls[0].body.limit, 60);
  assert.equal(supportedList.length, 1);
  assert.equal(supportedList[0].path, "src/index.ts");

  const fallbackList = await catalog.searchFileMentions({ threadId: "t-1" }, "app", { supportsMentionSearch: false });
  assert.equal(calls[1].apiPath, "/api/workspace/files", "未声明 workspaceMentionSearch 时必须降级调用 /api/workspace/files");
  assert.deepEqual(
    fallbackList.map(it => it.path),
    ["src/app.ts"],
    "降级 /api/workspace/files 后必须按 query 在前端做子串过滤",
  );

  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  assert.ok(
    findCalls(rootAst, c => {
      const name = getMemberPath(c.callee);
      if (!name || !name.endsWith("searchFileMentions")) return false;
      const optExpr = getObjProp(c.arguments[2], "supportsMentionSearch")?.value;
      return optExpr?.type === "BinaryExpression" && optExpr.operator === "===" && getMemberPath(optExpr.left) === "authState.capabilities.workspaceMentionSearch" && optExpr.right?.value === true;
    }).length > 0,
    "WorkspaceRootApp 必须读取 authState.capabilities.workspaceMentionSearch === true 并传给 composer.searchFileMentions",
  );
  const depNamesOfHooks = relPath =>
    findCalls(parseTsxAst(relPath), c => c.arguments[1]?.type === "ArrayExpression").map(c => c.arguments[1].elements.map(el => getMemberPath(el)));
  assert.equal(
    depNamesOfHooks("apps/elves-workspace/src/workspace/conversation/usePromptComposerKeyHandlers.ts").some(
      deps => deps.length === 3 && deps[0] === "activeAtQuerySegment" && deps[1] === "activeAtQueryValue" && deps[2] === "params.onSearchWorkspaceFiles",
    ),
    false,
  );
  assert.equal(
    depNamesOfHooks("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx").some(
      deps => deps.length === 2 && deps[0] === "controller" && deps[1] === "onAutoFollowChange",
    ),
    false,
  );
  // fix4 G1-A 尾项：filterFileMentionCandidates 默认上限须对齐旧版 60 条（而非 40 条）
  const acModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
  const seventyFiles = Array.from({ length: 70 }, (_, i) => ({ path: `src/needle-${i + 1}.ts`, isDir: false }));
  assert.equal(acModelMod.filterFileMentionCandidates(seventyFiles, "needle").length, 60, "filterFileMentionCandidates 默认上限须为 60 条");
});

// LP-0230：搬自旧用例 temp/logic-parity/ref/scripts/harness-core-primitives.test.mjs:3468
// 「[R1-P1] ARCH-003：fork.js::forkAvailable 真实经由 core/action-guards.js::canForkOrRewind 裁决」
test("[LP-0230] 分支可用性真实经由 core/action-guards.js::canForkOrRewind 裁决（AGY 空闲放行、审批/运行拦截；Codex 运行中放行、离线/只读拦截）", async () => {
  assert.equal(typeof viewProjectors.evaluateThreadForkGuard, "function", "workspaceViewProjectors 必须导出 evaluateThreadForkGuard");

  // 旧断言 1：AGY 空闲且联网可读写且声明 fork 能力 -> 放行（true）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: { id: "t-agy", nativeId: "n-agy", backend: "antigravity", status: { type: "idle" }, requests: [], capabilities: { forkThread: true } },
      connected: true,
      readOnly: false,
    }),
    true,
    "AGY 空闲且联网可读写时应经 canForkOrRewind 放行",
  );

  // 旧断言 2：AGY 存在待处理审批请求 -> 被 canForkOrRewind 拦截（false）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: {
        id: "t-agy",
        nativeId: "n-agy",
        backend: "antigravity",
        status: { type: "idle" },
        requests: [{ id: "req-1" }],
        capabilities: { forkThread: true },
      },
      connected: true,
      readOnly: false,
    }),
    false,
    "Antigravity 存在待处理审批时必须禁用分支",
  );

  // 旧断言 3：AGY 运行中 -> 拦截（false）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: { id: "t-agy", nativeId: "n-agy", backend: "antigravity", status: { type: "running" }, requests: [], capabilities: { forkThread: true } },
      connected: true,
      readOnly: false,
    }),
    false,
    "Antigravity 运行中必须禁用分支",
  );

  // 旧断言 4：Codex 运行中允许从历史终态回复分支（true）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: { id: "t-codex", backend: "codex", status: { type: "running" }, requests: [], capabilities: { forkThread: true } },
      connected: true,
      readOnly: false,
    }),
    true,
    "Codex 运行中允许分支（由消息终态控制）",
  );

  // 旧断言 5：Codex 离线时必须由 canForkOrRewind 拦截（false）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: { id: "t-codex", backend: "codex", status: { type: "running" }, requests: [], capabilities: { forkThread: true } },
      connected: false,
      readOnly: false,
    }),
    false,
    "离线时必须由 canForkOrRewind 拦截分支",
  );

  // 旧断言 6：Codex 只读会话必须由 canForkOrRewind 拦截（false）
  assert.equal(
    viewProjectors.evaluateThreadForkGuard({
      thread: { id: "t-codex", backend: "codex", status: { type: "running" }, requests: [], capabilities: { forkThread: true } },
      connected: true,
      readOnly: true,
    }),
    false,
    "只读会话必须由 canForkOrRewind 拦截分支",
  );

  // 生产 UI ConversationPane 必须接入 canForkOrRewind，且不得硬编码排除 antigravity 或忽略 connected=false
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /canForkOrRewind/, "ConversationPane 必须通过 core/action-guards.js::canForkOrRewind 裁决分支");
  assert.doesNotMatch(paneSrc, /if\s*\(\s*pane\.backend\s*===\s*"antigravity"/, "ConversationPane 不得硬编码禁用 antigravity 分支");
});

// LP-0237：搬自旧用例 temp/logic-parity/ref/scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:2083
// 「AGY 主会话按 ACP session/fork 能力开放分支，受运行/压缩/审批门控并按实例同步能力」
test("[LP-0237] AGY 主会话按 ACP session/fork 与 forkHistory 开放分支，受运行/压缩/审批门控并按实例隔离同步（兼容乱序到达）", async () => {
  assert.equal(
    typeof viewProjectors.computeAntigravityForkCapabilityPatch,
    "function",
    "workspaceViewProjectors 必须导出 computeAntigravityForkCapabilityPatch",
  );

  let thread = {
    id: "antigravity-main-1",
    nativeId: "native-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "main",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null },
  };
  const applySync = (instanceId, supported, forkHistorySupported) => {
    const patch = viewProjectors.computeAntigravityForkCapabilityPatch(thread, instanceId, supported, forkHistorySupported);
    if (!patch) return false;
    thread = { ...thread, ...patch };
    return true;
  };
  let turns = [
    { id: "t0", status: "completed", items: [{ id: "a0", type: "agentMessage", text: "earlier", status: "completed", phase: "final_answer" }] },
    { id: "t1", status: "completed", items: [{ id: "a1", type: "agentMessage", text: "latest", status: "completed", phase: "final_answer" }] },
  ];
  const forkAvailableNow = () => viewProjectors.evaluateThreadForkGuard({ thread, turns, connected: true, readOnly: false });
  const forkAllowed = () => thread.viewKind !== "subagent" && thread.capabilities?.forkThread === true;
  const forkHistoryAllowed = () => thread.capabilities?.forkHistory === true;

  // 1) 未宣告 fork 能力时不开放；跨实例探测不得串改；同实例 1.5.27 仅最新轮次可分支，1.5.28+ 同步开放历史轮次分支
  assert.equal(forkAllowed(), false);
  assert.equal(forkHistoryAllowed(), false);
  assert.equal(applySync("antigravity:wsl:other", true), false, "跨实例探测结果不得串改当前实例");
  assert.equal(forkAllowed(), false);
  assert.equal(applySync("antigravity:local", true), true);
  assert.equal(forkAllowed(), true);
  assert.equal(forkAvailableNow(), true);
  assert.equal(forkHistoryAllowed(), false, "旧版未声明 forkHistory 时禁止较早历史轮次分支");

  const items1527 = viewProjectors.projectTurnsToTranscript(turns, {
    backend: "antigravity",
    threadId: thread.id,
    forkGate: { thread, connected: true, readOnly: false },
  });
  const assistants1527 = items1527.filter(it => it.role === "assistant");
  assert.equal(assistants1527[0].canForkTurn, false, "1.5.27 未声明 forkHistory 时较早历史轮次不得开放分支");
  assert.equal(assistants1527[1].canForkTurn, true, "1.5.27 声明 fork=true 时最新终态轮次应开放分支");

  assert.equal(applySync("antigravity:local", true, true), true);
  assert.equal(forkHistoryAllowed(), true, "1.5.28+ 声明 forkHistory=true 后应同步开放历史轮次分支");
  const items1528 = viewProjectors.projectTurnsToTranscript(turns, {
    backend: "antigravity",
    threadId: thread.id,
    forkGate: { thread, connected: true, readOnly: false },
  });
  const assistants1528 = items1528.filter(it => it.role === "assistant");
  assert.equal(assistants1528[0].canForkTurn, true, "1.5.28+ 声明 forkHistory=true 后较早历史轮次也应开放分支");
  assert.equal(assistants1528[1].canForkTurn, true);

  assert.equal(applySync("antigravity:local", true, false), true);
  assert.equal(forkHistoryAllowed(), false, "降级声明 forkHistory=false 后应收回历史轮次分支");

  // 1b) 分批乱序到达：先收到 forkHistory=true、再收到 fork=true，随后 fork=false 再恢复 fork=true
  thread = {
    ...thread,
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null },
  };
  assert.equal(applySync("antigravity:local", undefined, true), true);
  assert.equal(thread.nativeCapabilities.forkHistory, true);
  assert.equal(forkHistoryAllowed(), false, "fork 尚未就绪前保持关闭");
  assert.equal(applySync("antigravity:local", true), true);
  assert.equal(forkAllowed(), true);
  assert.equal(forkHistoryAllowed(), true, "随后收到 fork=true 后应根据已保存的 nativeCapabilities.forkHistory 开放历史轮次分支");
  assert.equal(applySync("antigravity:local", false), true);
  assert.equal(forkHistoryAllowed(), false, "fork 变为 false 时必须同步收回 forkHistory");
  assert.equal(applySync("antigravity:local", true), true);
  assert.equal(forkHistoryAllowed(), true, "fork 恢复 true 时应继续保持历史轮次分支可用");

  // 2) 运行中、被动唤醒、压缩中、存在审批或进行中轮次时，forkAvailable 必须为 false
  thread = { ...thread, status: { type: "active" } };
  assert.equal(forkAvailableNow(), false);
  thread = { ...thread, status: { type: "idle" }, passiveActiveTurnId: "t2" };
  assert.equal(forkAvailableNow(), false);
  thread = { ...thread, passiveActiveTurnId: null, compaction: { state: "running" } };
  assert.equal(forkAvailableNow(), false);
  thread = { ...thread, compaction: { state: "idle" }, requests: [{ id: "req-1" }] };
  assert.equal(forkAvailableNow(), false);
  thread = { ...thread, requests: [] };
  turns = [{ id: "t1", status: "inProgress", items: [] }];
  assert.equal(forkAvailableNow(), false);
  turns = [{ id: "t1", status: "completed", items: [{ id: "a1", type: "agentMessage", text: "ok", status: "completed", phase: "final_answer" }] }];
  assert.equal(forkAvailableNow(), true);

  // 3) 空 nativeId、缺失 nativeId 或子智能体禁止开放分支
  thread = { ...thread, nativeId: "", capabilities: { forkThread: false, forkHistory: false }, nativeCapabilities: { fork: null } };
  assert.equal(applySync("antigravity:local", true), true);
  assert.equal(thread.capabilities.forkThread, false, "尚无 nativeId 时不得误开 forkThread");

  thread = {
    id: "antigravity-main-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "main",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { fork: null },
  };
  assert.equal(applySync("antigravity:local", true), true);
  assert.equal(thread.capabilities.forkThread, false, "缺失 nativeId（undefined）时不得误开 forkThread");

  thread = { ...thread, nativeId: "native-1", viewKind: "subagent", capabilities: { forkThread: true, forkHistory: false } };
  assert.equal(forkAvailableNow(), false, "子智能体必须禁止开放分支");
});

// LP-0556（旧位置 assets/harness/features/conversation/conversation-pane.js:3170-3173）
test("[LP-0556] UserMessageNavRail 跳转前解除自动贴底跟随（ConversationPane 传入 onBeforeScrollNavigate）", async () => {
  const { createScrollAnchorController } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");
  const server = await getComposerSsrServer();
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  assert.equal(typeof paneMod.detachAutoFollowBeforeScrollNavigate, "function", "ConversationPane 必须导出 detachAutoFollowBeforeScrollNavigate");

  const controller = createScrollAnchorController({ initialAutoFollow: true });
  assert.equal(controller.getState().autoFollow, true);
  const autoFollowChanges = [];
  controller.subscribe(state => autoFollowChanges.push(state.autoFollow));
  const callbackChanges = [];
  paneMod.detachAutoFollowBeforeScrollNavigate(controller, val => callbackChanges.push(val));
  assert.equal(controller.getState().autoFollow, false, "跳转前必须将 scrollAnchorController.autoFollow 置为 false");
  assert.deepEqual(autoFollowChanges, [false], "scrollAnchorController 订阅方必须收到 autoFollow=false");

  // controller 尚未挂载时仍需通过 onAutoFollowChange(false) 同步脱离跟随
  const fallbackChanges = [];
  paneMod.detachAutoFollowBeforeScrollNavigate(null, val => fallbackChanges.push(val));
  assert.deepEqual(fallbackChanges, [false], "无 controller 引用时也必须通知 onAutoFollowChange(false)");

  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /<UserMessageNavRail[\s\S]*?onBeforeScrollNavigate=\{/, "ConversationPane 渲染 UserMessageNavRail 时必须传入 onBeforeScrollNavigate");
});

// LP-0200（搬自旧用例 temp/logic-parity/ref/scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:914-916）
test("[LP-0200] runtimeTransport 对 /api/settings/instance 的 upgrade 与 install 放宽 11 分钟（660000ms）超时", async () => {
  const rtMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  assert.equal(typeof rtMod.resolveDefaultRequestTimeoutMs, "function", "runtimeTransport 必须导出 resolveDefaultRequestTimeoutMs");

  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/settings/instance", { operation: "upgrade" }, 32),
    11 * 60_000,
    "/api/settings/instance upgrade 必须放宽至 11 分钟（660000ms）",
  );
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/settings/instance", { operation: "install" }, 32),
    11 * 60_000,
    "/api/settings/instance install 必须放宽至 11 分钟（660000ms）",
  );
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/settings/instance", { operation: "checkUpdate" }, 32),
    45_000,
    "普通 /api/settings/instance 操作保持 45 秒超时",
  );
  // Fast-Ack 分级超时标定断言：输入与队列小载荷（<=64 KiB）20s，大载荷按 16 KiB/s 追加，非 Fast-Ack 动作保持 90s 基线
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/action/send", { prompt: "提交相关代码推送" }, 128),
    20_000,
    "小载荷 /api/action/send 必须收敛为 20 秒（20000ms）传输超时",
  );
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/action/create", { prompt: "新建会话" }, 64 * 1024),
    20_000,
    "64 KiB 边界内 /api/action/create 保持 20 秒传输超时",
  );
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/action/send", {}, 64 * 1024 + 16_384 * 2),
    22_000,
    "超过 64 KiB 的内联载荷按每 16 KiB 追加 1 秒上传预算",
  );
  assert.equal(
    rtMod.resolveDefaultRequestTimeoutMs("/api/action/optimizePrompt", { prompt: "优化提示词" }, 128),
    91_000,
    "同步等待终态的 /api/action/optimizePrompt 保持 90s+ 基线不变",
  );

  // 端到端验证 createFetchRuntimeTransport 实际调度的 setTimeout 时长
  const scheduledTimeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    scheduledTimeouts.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const transport = rtMod.createFetchRuntimeTransport({
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    await transport.request("/api/settings/instance", { body: { operation: "upgrade", instanceId: "codex:local" } });
    await transport.request("/api/settings/instance", { body: { operation: "install", instanceId: "claude:local" } });
    await transport.request("/api/settings/instance", { body: { operation: "checkUpdate", instanceId: "codex:local" } });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
  assert.deepEqual(scheduledTimeouts, [660_000, 660_000, 45_000], "createFetchRuntimeTransport 必须按 operation 实际调度 11 分钟与 45 秒超时");
});

// LPK-approvals-02 收尾 ①：ConversationPane.tsx:643 放行非 subagent 只读面板挂载审批/问答卡
test("[LPK-approvals-02] ConversationPane 允许非 subagent 只读面板挂载只读审批/问答卡，subagent 仍禁止挂载", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { ConversationPane } = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  const readOnlyMainPane = createConversationPaneIdentity({
    paneId: "main-pane-ro",
    paneKind: "main",
    threadId: "t-ro-1",
    backend: "codex",
    capabilityOverrides: { readOnly: true },
  });
  const pendingApproval = {
    id: "apr-ro-1",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    title: "执行只读查看审批",
    summary: "echo hi",
  };
  const roHtml = renderToStaticMarkup(
    React.createElement(ConversationPane, {
      pane: readOnlyMainPane,
      items: [],
      approvals: [pendingApproval],
    }),
  );
  assert.equal(readOnlyMainPane.capabilities.readOnly, true);
  assert.match(roHtml, /data-role="composer-dock-stage"/, "非 subagent 只读面板存在待处理审批时必须挂载 composer-dock-stage 展示只读审批卡");
  assert.match(roHtml, /执行只读查看审批/, "只读面板应渲染待处理审批卡内容");

  const subagentPane = createConversationPaneIdentity({
    paneId: "subagent-pane-1",
    paneKind: "subagent",
    threadId: "t-sub-1",
    backend: "codex",
    capabilityOverrides: { readOnly: true },
  });
  const subHtml = renderToStaticMarkup(
    React.createElement(ConversationPane, {
      pane: subagentPane,
      items: [],
      approvals: [pendingApproval],
    }),
  );
  assert.doesNotMatch(subHtml, /data-role="composer-dock-stage"/, "subagent 只读面板不得挂载 composer-dock-stage");
});

/* ---------- 17. LPK-attachments-01（LP-0114 / LP-0390 / LP-0391 / LP-0392 / LP-0394 / LP-0524 / LP-0624 / LP-0117） ---------- */

const LP_ATT_PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");

function makeLpLocalInputFixtures() {
  return [
    { kind: "file", name: "需求说明.txt", size: 6, files: [{ path: "需求说明.txt", data: Buffer.from("hello\n").toString("base64") }], directories: [] },
    {
      kind: "folder",
      name: "参考资料",
      size: 3,
      files: [{ path: "子目录/a.txt", data: Buffer.from("abc").toString("base64") }],
      directories: ["子目录", "空子目录"],
    },
    { kind: "folder", name: "空目录", size: 0, files: [], directories: [] },
  ];
}

function makeLpAttachmentBlob(name, content = "x", type = "") {
  return Object.assign(new Blob([content], { type }), { name });
}

function withFakeImageGlobals(overrides, run) {
  const prev = {
    FileReader: globalThis.FileReader,
    createImageBitmap: globalThis.createImageBitmap,
    Image: globalThis.Image,
    document: globalThis.document,
    window: globalThis.window,
  };
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
  return Promise.resolve().then(run).finally(restore);
}

class LpFakeFileReader {
  readAsDataURL(blob) {
    void blob.arrayBuffer().then(bytes => {
      this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
      this.onload?.();
    });
  }
}

test("[LP-0114] 本地附件验证、40MiB流式暂存、切实例自动转内联、7MiB远程暂存、5000字符长文本折叠、原生剪贴板分类与混选防串页（搬自 02-attachments-fast-usage.case.mjs）", async () => {
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const attMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const server = await getComposerSsrServer();
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");
  const { ComposerAttachmentsBar } = await server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) C2-0198: validateLocalInputs 保留文件/嵌套目录/空目录，拒绝越界、同名冲突、错误大小、>16 项、>12 MiB
  assert.equal(typeof bridgeMod.validateLocalInputs, "function", "localInputsBridge 必须导出 validateLocalInputs");
  const fixtures = makeLpLocalInputFixtures();
  const copied = bridgeMod.validateLocalInputs(fixtures);
  assert.deepEqual(copied, fixtures);
  copied[1].directories.push("另一个目录");
  assert.equal(fixtures[1].directories.length, 2);
  for (const mutate of [
    x => {
      x.name = "../escape";
    },
    x => {
      x.files[0].path = "C:/escape";
    },
    x => {
      x.files[0].path = "../escape";
    },
    x => {
      x.files[0].data = "bad";
    },
    x => {
      x.size += 1;
    },
    x => {
      x.directories.push("子目录/A.TXT");
    },
    x => {
      x.files.push({ path: "子目录/a.txt/child", data: "" });
    },
  ]) {
    const candidate = structuredClone(fixtures[1]);
    mutate(candidate);
    assert.throws(() => bridgeMod.validateLocalInputs([candidate]), /无效|大小|越界|冲突/);
  }
  assert.throws(() => bridgeMod.validateLocalInputs(Array.from({ length: 17 }, () => fixtures[0])), /16/);
  const tooLargeFolder = {
    kind: "folder",
    name: "too-large",
    size: 12 * 1024 * 1024 + 1,
    files: [
      { path: "one", data: Buffer.alloc(6 * 1024 * 1024).toString("base64") },
      { path: "two", data: Buffer.alloc(6 * 1024 * 1024 + 1).toString("base64") },
    ],
    directories: [],
  };
  assert.throws(() => bridgeMod.validateLocalInputs([tooLargeFolder]), /12 MiB/);
  // pickDesktopLocalInputs 对越界/损坏载荷也必须走 validateLocalInputs 拦截
  await assert.rejects(
    () =>
      bridgeMod.pickDesktopLocalInputs({
        pickAny: async () => [{ ...structuredClone(fixtures[1]), size: 999 }],
        pick: async () => [],
        paste: async () => [],
      }),
    /大小|无效/,
  );

  // 2) C2-0199: 普通网页无本机附件入口，本机窗口使用注入的原生入口
  assert.equal(bridgeMod.getDesktopLocalInputsBridge({ __TAURI__: { core: { invoke() {} } } }), null);
  const rawBridge = { pick() {}, paste() {} };
  assert.equal(bridgeMod.getDesktopLocalInputsBridge({ __ELVES_LOCAL_INPUTS__: rawBridge }), rawBridge);

  // 3) C2-0202: 本机附件拖入 40 MiB 只流式暂存不读入内存，保留 staged 引用并校验 512 上限，远程仍以 12 MiB 拒绝
  const big40File = makeLpAttachmentBlob("大文件.bin", new Uint8Array(40 * 1024 * 1024 + 17));
  big40File.arrayBuffer = () => assert.fail("本机不能整文件读进 WebView 内存");
  const staged40Ref = {
    kind: "file",
    name: big40File.name,
    size: big40File.size,
    staged: { id: "00000000-0000-4000-8000-000000000001", index: 0, entries: 1 },
  };
  const stageCalls = [];
  const dropStaged = await attMod.readDroppedTransferAttachments(
    { hasFiles: true, entries: [{ file: big40File }], files: [big40File] },
    {
      unifiedStagedInputs: true,
      stageTransferredInputsImpl: async (manifest, blobs, signal, opts) => {
        stageCalls.push({ manifest, blobs, signal, opts });
        return [staged40Ref];
      },
    },
  );
  assert.deepEqual(dropStaged.errors, []);
  assert.equal(stageCalls.length, 1);
  assert.equal(stageCalls[0].blobs[0], big40File);
  assert.deepEqual(stageCalls[0].manifest[0].files, [{ path: big40File.name, size: big40File.size }]);
  assert.deepEqual(dropStaged.attachments[0]?.staged, staged40Ref.staged);
  assert.throws(() => bridgeMod.validateLocalInputs([staged40Ref]), /引用无效/);
  assert.throws(
    () =>
      bridgeMod.validateLocalInputs([staged40Ref, { ...staged40Ref, kind: "folder", staged: { ...staged40Ref.staged, entries: 510 } }], { allowStaged: true }),
    /512/,
  );
  await assert.rejects(
    () => attMod.readDroppedTransferAttachments({ hasFiles: true, entries: [{ file: big40File }], files: [big40File] }, { unifiedStagedInputs: false }),
    /12 MiB/,
  );

  // 4) C2-0204: 本机 Codex 暂存原图切 Claude/AGY 后自动转内联，超限图保留并提示，切走时中断迟到结果
  assert.equal(typeof attMod.canInlineStagedImages, "function", "composerAttachments 必须导出 canInlineStagedImages");
  assert.equal(typeof attMod.inlineStagedImages, "function", "composerAttachments 必须导出 inlineStagedImages");
  await withFakeImageGlobals({ FileReader: LpFakeFileReader, createImageBitmap: async () => ({ width: 1, height: 1, close() {} }) }, async () => {
    const validStaged = {
      id: "staged-1",
      kind: "staged-image",
      name: "截图.png",
      mime: "image/png",
      sizeBytes: LP_ATT_PNG_BYTES.length,
      staged: { id: "00000000-0000-4000-8000-000000000010", index: 0, entries: 1 },
    };
    const oversizedStaged = {
      id: "staged-2",
      kind: "staged-image",
      name: "大图.png",
      mime: "image/png",
      sizeBytes: 6 * 1024 * 1024,
      staged: { id: "00000000-0000-4000-8000-000000000011", index: 0, entries: 1 },
    };
    const fetched = [];
    const mockFetch = async (url, options) => {
      fetched.push({ url, signal: options?.signal });
      return { ok: true, headers: new Headers({ "Content-Type": "image/png" }), blob: async () => new Blob([LP_ATT_PNG_BYTES], { type: "image/png" }) };
    };
    assert.equal(
      attMod.canInlineStagedImages({ attachments: [validStaged], unifiedStagedInputs: false, canStageImages: false, canReadDesktopImages: false }),
      false,
    );
    assert.equal(
      attMod.canInlineStagedImages({ attachments: [validStaged], unifiedStagedInputs: false, canStageImages: false, canReadDesktopImages: true }),
      true,
    );
    const res1 = await attMod.inlineStagedImages([validStaged], { fetchImpl: mockFetch });
    assert.equal(res1.changed, true);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].url, "/api/input-files/00000000-0000-4000-8000-000000000010/0/image");
    assert.equal(res1.note, "");
    assert.equal(res1.nextAttachments[0].kind, "image");
    assert.equal(res1.nextAttachments[0].staged, undefined);
    assert.equal(/^data:image\/png;base64,/.test(res1.nextAttachments[0].dataUrl), true);
    const res2 = await attMod.inlineStagedImages([validStaged, oversizedStaged], { fetchImpl: mockFetch });
    assert.equal(fetched.length, 2, "超过 5 MiB 的暂存图在预检拦截，不下载原图");
    assert.equal(res2.nextAttachments[0].staged, undefined);
    assert.deepEqual(res2.nextAttachments[1].staged, oversizedStaged.staged);
    assert.equal(/大图\.png.*5 MiB/.test(res2.note), true);
    let current = true;
    let resolvePendingFetch;
    const pending = attMod.inlineStagedImages([validStaged], {
      isCurrent: () => current,
      fetchImpl: () =>
        new Promise(resolve => {
          resolvePendingFetch = () =>
            resolve({ ok: true, headers: new Headers({ "Content-Type": "image/png" }), blob: async () => new Blob([LP_ATT_PNG_BYTES], { type: "image/png" }) });
        }),
    });
    current = false;
    resolvePendingFetch();
    const resAbort = await pending;
    assert.equal(resAbort.changed, false);
    assert.equal(resAbort.aborted, true);
  });

  // 5) C2-0205: 统一暂存架构下远程上传 7 MiB 大图经 /api/input-files 暂存并 HEAD 校验，稳定键不变
  assert.equal(typeof attMod.readImageFilesBatch, "function", "composerAttachments 必须导出 readImageFilesBatch");
  const big7Bytes = new Uint8Array(7 * 1024 * 1024);
  big7Bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const big7File = makeLpAttachmentBlob("高分截图.png", big7Bytes, "image/png");
  big7File.arrayBuffer = () => assert.fail("统一暂存大图不能整体转成 Base64");
  const stagedEndpoints = [];
  const headCalls = [];
  const batch7 = await attMod.readImageFilesBatch([big7File], {
    existingAttachments: [],
    unifiedStagedInputs: true,
    stageTransferredInputsImpl: async (_manifest, blobs, _signal, opts) => {
      assert.equal(blobs[0], big7File);
      stagedEndpoints.push(opts?.endpoint);
      return [{ kind: "file", name: "高分截图.png", size: big7Bytes.length, staged: { id: "00000000-0000-4000-8000-000000000099", index: 0, entries: 1 } }];
    },
    fetchImpl: async (url, opts) => {
      headCalls.push({ url, method: opts?.method });
      return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
    },
  });
  assert.deepEqual(batch7.errors, []);
  assert.deepEqual(stagedEndpoints, ["/api/input-files"]);
  assert.deepEqual(headCalls, [{ url: "/api/input-files/00000000-0000-4000-8000-000000000099/0/image", method: "HEAD" }]);
  assert.equal(batch7.attachments[0].kind, "staged-image");
  assert.equal(
    attMod.canInlineStagedImages({ attachments: batch7.attachments, unifiedStagedInputs: true, canStageImages: true, canReadDesktopImages: true }),
    false,
  );

  // 6) C2-0207: 超长粘贴文本异步折叠为递增命名 .txt 附件，含正文或 staged 上传，读取中防重入
  assert.equal(typeof attMod.foldPastedTextAsync, "function", "composerAttachments 必须导出 foldPastedTextAsync");
  const longText = "日志行\n".repeat(5000);
  const foldUploads = [];
  let foldSeq = 0;
  const mockFoldStage = async (manifest, _blobs, _sig, opts) => {
    foldUploads.push({ name: manifest[0].name, size: manifest[0].size, endpoint: opts?.endpoint });
    return [
      {
        kind: "file",
        name: manifest[0].name,
        size: manifest[0].size,
        staged: { id: `00000000-0000-4000-8000-0000000000${String(++foldSeq).padStart(2, "0")}`, index: 0, entries: 1 },
      },
    ];
  };
  const f1 = await attMod.foldPastedTextAsync(longText, {
    allowFileInputs: true,
    unifiedStagedInputs: true,
    existingAttachments: [],
    stageTransferredInputsImpl: mockFoldStage,
  });
  const f2 = await attMod.foldPastedTextAsync(longText, {
    allowFileInputs: true,
    unifiedStagedInputs: true,
    existingAttachments: [f1.attachment],
    stageTransferredInputsImpl: mockFoldStage,
  });
  assert.equal(f1.handled, true);
  assert.equal(f2.handled, true);
  assert.deepEqual(
    foldUploads.map(u => u.name),
    ["pasted-text-1.txt", "pasted-text-2.txt"],
  );
  assert.equal(foldUploads[0].endpoint, "/api/input-files");
  // 内联模式必须保留 base64 文件载荷，不得丢失文本正文
  const fInline = attMod.foldPastedTextToAttachment(longText, { allowFileInputs: true, unifiedStagedInputs: false, existingAttachments: [] });
  assert.equal(fInline.handled, true);
  assert.ok(
    Array.isArray(fInline.attachment?.files) && fInline.attachment.files.length === 1 && fInline.attachment.files[0].data.length > 0,
    "内联长文本折叠必须携带正文 base64 载荷",
  );
  // 读取中再次粘贴长文本
  const fReading = await attMod.foldPastedTextAsync(longText, { allowFileInputs: true, isReading: true, existingAttachments: [] });
  assert.equal(fReading.handled, true);
  assert.equal(fReading.error, "附件正在读取，请稍后再粘贴长文本");

  // 7) C2-0211 & C2-0217: 原生剪贴板混合图片与目录分类，Ctrl+V 去重与仅目录 CF_HDROP 恢复
  assert.equal(typeof attMod.classifyLocalInputsBatch, "function", "composerAttachments 必须导出 classifyLocalInputsBatch");
  await withFakeImageGlobals({ FileReader: LpFakeFileReader, createImageBitmap: async () => ({ width: 1, height: 1, close() {} }) }, async () => {
    const mixedRaw = [
      {
        kind: "file",
        name: "剪贴图.png",
        size: LP_ATT_PNG_BYTES.length,
        files: [{ path: "剪贴图.png", data: LP_ATT_PNG_BYTES.toString("base64") }],
        directories: [],
      },
      ...fixtures,
    ];
    const classified = await attMod.classifyLocalInputsBatch(mixedRaw, {
      classifyImages: true,
      canStageImages: false,
      allowStaged: false,
      existingAttachments: [],
    });
    assert.equal(classified.images.length, 1);
    assert.equal(classified.images[0].name, "剪贴图.png");
    assert.equal(classified.files.length, 3);
    assert.deepEqual(classified.files[1].directories, ["子目录", "空子目录"]);
  });
  assert.equal(typeof handlersMod.createLocalPasteCoordinator, "function", "usePromptComposerHandlers 必须导出 createLocalPasteCoordinator");
  let nativePasteCalls = 0;
  const timers = [];
  const addedBatches = [];
  const coordinator = handlersMod.createLocalPasteCoordinator({
    getBridge: () => ({
      pick: async () => [],
      paste: async () => {
        nativePasteCalls += 1;
        return fixtures;
      },
    }),
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => false,
    isReading: () => false,
    setReading: () => {},
    getVersion: () => 1,
    scheduleTimer: fn => {
      timers.push(fn);
      return timers.length;
    },
    onAddAttachments: next => addedBatches.push(next),
  });
  coordinator.handleShortcut({ key: "v", ctrlKey: true, altKey: false, shiftKey: false, repeat: false });
  assert.equal(coordinator.handlePaste({ clipboardData: { files: [], getData: () => "" }, preventDefault() {} }), true);
  await Promise.resolve();
  for (const fn of timers.splice(0)) fn();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(nativePasteCalls, 1, "Ctrl+V + DOM paste 去重只调用一次原生 paste");
  // 普通文字和纯图片不拦截
  assert.equal(
    coordinator.handlePaste({
      clipboardData: { files: [], getData: t => (t === "text/plain" ? "C:\\普通文字路径.txt" : "") },
      preventDefault() {
        assert.fail("普通文字不应被拦截");
      },
    }),
    false,
  );
  // 直接 DOM paste 边界：4,999 字符不折叠，5,000 字符触发折叠
  const domFoldCalls = [];
  const domPasteCoordinator = handlersMod.createLocalPasteCoordinator({
    getBridge: () => null,
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => false,
    isReading: () => false,
    setReading: () => {},
    getVersion: () => 1,
    allowFileInputs: () => true,
    onAddAttachments: () => {},
    foldPastedTextImpl: async raw => {
      domFoldCalls.push(raw.length);
      return { handled: true, attachment: { id: "dom-fold-1", kind: "file", name: "pasted-text-1.txt", mime: "text/plain" } };
    },
  });
  assert.equal(
    domPasteCoordinator.handlePaste({
      clipboardData: { files: [], types: ["text/plain"], getData: t => (t === "text/plain" ? "a".repeat(4_999) : "") },
      preventDefault() {
        assert.fail("4,999 字符直接粘贴不应触发折叠");
      },
    }),
    false,
  );
  let domPrevented = false;
  assert.equal(
    domPasteCoordinator.handlePaste({
      clipboardData: { files: [], types: ["text/plain"], getData: t => (t === "text/plain" ? "a".repeat(5_000) : "") },
      preventDefault() {
        domPrevented = true;
      },
    }),
    true,
    "5,000 字符直接粘贴必须触发折叠",
  );
  await new Promise(r => setTimeout(r, 0));
  assert.equal(domPrevented, true);
  assert.deepEqual(domFoldCalls, [5_000]);
  // 仅目录剪贴板无 DOM paste 时走延时 CF_HDROP 恢复
  coordinator.handleShortcut({ key: "v", ctrlKey: true, altKey: false, shiftKey: false, repeat: false });
  assert.equal(timers.length, 1);
  timers.shift()();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(nativePasteCalls, 2, "仅目录剪贴板无 DOM paste 时必须从原生 CF_HDROP 恢复");

  // 8) C2-0213: 图片转 PNG 后重检单张 5 MiB 与合计 12 MiB，超限保留原有附件
  let convertedSize = 5 * 1024 * 1024;
  await withFakeImageGlobals(
    {
      FileReader: LpFakeFileReader,
      createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
      document: {
        createElement: tag =>
          tag === "canvas"
            ? {
                getContext: () => ({ drawImage() {} }),
                toBlob: cb => cb(new Blob([LP_ATT_PNG_BYTES, new Uint8Array(convertedSize - LP_ATT_PNG_BYTES.length)], { type: "image/png" })),
              }
            : {},
      },
    },
    async () => {
      const existingInline = [
        {
          id: "keep-1",
          kind: "image",
          name: "保留.png",
          mime: "image/png",
          sizeBytes: LP_ATT_PNG_BYTES.length,
          dataUrl: `data:image/png;base64,${LP_ATT_PNG_BYTES.toString("base64")}`,
        },
      ];
      const bmp = Buffer.alloc(14);
      bmp.write("BM");
      const over12 = await attMod.readImageFilesBatch(
        Array.from({ length: 3 }, (_, i) => makeLpAttachmentBlob(`${i}.bmp`, bmp, "image/bmp")),
        { existingAttachments: existingInline, unifiedStagedInputs: false },
      );
      assert.equal(over12.attachments.length, 0, "转换后超 12 MiB 应整批拒绝并保留原附件");
      assert.equal(/12 MiB/.test(over12.errors.join("；")), true);
      convertedSize = 6 * 1024 * 1024;
      const over5 = await attMod.readImageFilesBatch([makeLpAttachmentBlob("large.bmp", bmp, "image/bmp")], {
        existingAttachments: existingInline,
        unifiedStagedInputs: false,
      });
      assert.equal(over5.attachments.length, 0);
      assert.equal(/5 MiB/.test(over5.errors.join("；")), true);
    },
  );

  // 9) C2-0214 & C2-0215: 文件/文件夹渲染两种图标与下方 figcaption，混选取消与切会话迟到防污染
  const barHtml = renderToStaticMarkup(
    React.createElement(ComposerAttachmentsBar, {
      attachments: [
        { id: "f-1", kind: "file", name: "需求说明.txt", sizeBytes: 6 },
        { id: "d-1", kind: "folder", name: "参考资料", sizeBytes: 3 },
      ],
      onRemoveAttachment: () => {},
    }),
  );
  assert.equal(/<figcaption[^>]*>需求说明\.txt<\/figcaption>/.test(barHtml), true);
  assert.equal(/<figcaption[^>]*>参考资料<\/figcaption>/.test(barHtml), true);
  assert.equal(/data-file-icon="folder"/.test(barHtml), true);
  let resolveSlowPick;
  let currentVer = 1;
  const pickAdded = [];
  const slowPickPromise = handlersMod.runVersionedDesktopAttach({
    bridge: {
      pickAny: () =>
        new Promise(resolve => {
          resolveSlowPick = resolve;
        }),
      pick: async () => [],
      paste: async () => [],
    },
    version: currentVer,
    isCurrent: () => currentVer === 1,
    onAddAttachments: next => pickAdded.push(next),
  });
  currentVer = 2; // 切换会话
  resolveSlowPick(fixtures);
  await slowPickPromise;
  assert.equal(pickAdded.length, 0, "切会话后迟到的混选结果不得写入新会话附件");
});

test("[LP-0390] loadAttachmentThumbnail 旧桌面与统一暂存/GIF缩略图、图片解码尺寸校验与 MediaLightbox allowSvg 传递", async () => {
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const server = await getComposerSsrServer();
  const helpersMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");

  // 1) loadAttachmentThumbnail & resolveAttachmentThumbnailCandidates
  assert.equal(typeof bridgeMod.resolveAttachmentThumbnailCandidates, "function", "localInputsBridge 必须导出 resolveAttachmentThumbnailCandidates");
  assert.equal(typeof bridgeMod.loadAttachmentThumbnail, "function", "localInputsBridge 必须导出 loadAttachmentThumbnail");
  const legacyThumb = bridgeMod.resolveAttachmentThumbnailCandidates(
    "/api/desktop/input-files/00000000-0000-4000-8000-000000000001/0/image",
    "image/png",
    url => [url, `https://tunnel.example${url}`],
  );
  assert.deepEqual(
    legacyThumb.candidates,
    ["/api/desktop/input-files/00000000-0000-4000-8000-000000000001/0/image/thumbnail"],
    "旧版 /api/desktop/input-files/ 仅尝试 /thumbnail 不走远程线路",
  );
  const unifiedThumb = bridgeMod.resolveAttachmentThumbnailCandidates("/api/input-files/00000000-0000-4000-8000-000000000002/0/image", "image/png", url => [
    url,
    `https://tunnel.example${url}`,
  ]);
  assert.deepEqual(unifiedThumb.candidates, [
    "/api/input-files/00000000-0000-4000-8000-000000000002/0/image/thumbnail",
    "https://tunnel.example/api/input-files/00000000-0000-4000-8000-000000000002/0/image/thumbnail",
    "/api/input-files/00000000-0000-4000-8000-000000000002/0/image",
    "https://tunnel.example/api/input-files/00000000-0000-4000-8000-000000000002/0/image",
  ]);
  const gifThumb = bridgeMod.resolveAttachmentThumbnailCandidates("/api/images/abcdefghijklmnopqrst1234", "image/gif", url => [url]);
  assert.equal(gifThumb.candidates[0], "/api/images/abcdefghijklmnopqrst1234", "GIF 跳过 /thumbnail 直接使用原图");

  // 2) dataUrl / decodeInputImage / checkImageDimensions
  assert.equal(typeof bridgeMod.blobToDataUrl, "function", "localInputsBridge 必须导出 blobToDataUrl");
  assert.equal(typeof bridgeMod.decodeInputImage, "function", "localInputsBridge 必须导出 decodeInputImage");
  assert.equal(typeof bridgeMod.checkImageDimensions, "function", "localInputsBridge 必须导出 checkImageDimensions");
  await withFakeImageGlobals(
    {
      FileReader: class {
        readAsDataURL() {
          queueMicrotask(() => this.onerror?.());
        }
      },
    },
    async () => {
      await assert.rejects(() => bridgeMod.blobToDataUrl(new Blob(["x"]), "image/png"), /无法读取图片/);
    },
  );
  await withFakeImageGlobals({ createImageBitmap: undefined, Image: undefined }, async () => {
    await assert.rejects(
      () => bridgeMod.decodeInputImage(new Blob([LP_ATT_PNG_BYTES], { type: "image/png" })),
      /当前客户端无法解码此图片格式，请转换为 PNG 或 JPEG/,
    );
  });
  await withFakeImageGlobals(
    {
      FileReader: LpFakeFileReader,
      createImageBitmap: undefined,
      Image: class {
        set src(_v) {
          queueMicrotask(() => this.onerror?.());
        }
      },
    },
    async () => {
      await assert.rejects(
        () => bridgeMod.decodeInputImage(new Blob([LP_ATT_PNG_BYTES], { type: "image/png" })),
        /图片内容损坏，或当前客户端无法解码此格式，请转换为 PNG 或 JPEG/,
      );
    },
  );
  assert.throws(() => bridgeMod.checkImageDimensions({ width: 16385, height: 100 }), /图片尺寸过大，最大边不能超过 16384 像素/);
  assert.throws(() => bridgeMod.checkImageDimensions({ width: 10001, height: 10001 }), /图片尺寸过大，最大边不能超过 16384 像素/);

  // 3) safeInlineImageSource & lightboxState allowSvg 计算
  assert.equal(typeof bridgeMod.safeInlineImageSource, "function", "localInputsBridge 必须导出 safeInlineImageSource");
  const safeSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>').toString("base64")}`;
  assert.equal(bridgeMod.safeInlineImageSource(safeSvg), null);
  assert.equal(bridgeMod.safeInlineImageSource(safeSvg, { allowSvg: true }), safeSvg);
  assert.equal(typeof helpersMod.shouldAllowSvgInLightbox, "function", "ConversationPaneHelpers 必须导出 shouldAllowSvgInLightbox 计算 allowSvg");
  assert.equal(helpersMod.shouldAllowSvgInLightbox(safeSvg, false), true);
  assert.equal(helpersMod.shouldAllowSvgInLightbox("https://example.com/a.png", false), false);
});

test("[LP-0391] convertInputImage/validateSvgBytes/readImageFile 与队列单行双附件无缩略图降级及多文件完整说明", async () => {
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const server = await getComposerSsrServer();
  const { QueuedInlineAttachments } = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) readImageFile 全部魔数/空文件/超限/扩展格式与 SVG 校验错误文案
  assert.equal(typeof bridgeMod.readImageFile, "function", "localInputsBridge 必须导出 readImageFile");
  await assert.rejects(() => bridgeMod.readImageFile(null), /请选择图片文件/);
  await assert.rejects(() => bridgeMod.readImageFile(makeLpAttachmentBlob("empty.png", "", "image/png")), /图片文件为空/);
  await assert.rejects(
    () => bridgeMod.readImageFile(makeLpAttachmentBlob("big.png", new Uint8Array(5 * 1024 * 1024 + 1), "image/png")),
    /单张图片不能超过 5 MiB/,
  );
  await assert.rejects(
    () => bridgeMod.readImageFile(makeLpAttachmentBlob("note.txt", "plain", "text/plain")),
    /支持 PNG、JPEG、GIF、WebP、BMP、AVIF、SVG、ICO\/CUR/,
  );
  await assert.rejects(
    () => bridgeMod.readImageFile(makeLpAttachmentBlob("fake.png", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "image/png")),
    /图片扩展类型与实际内容不一致/,
  );

  let draws = 0;
  await withFakeImageGlobals(
    {
      FileReader: LpFakeFileReader,
      createImageBitmap: async () => ({ width: 2, height: 2, close() {} }),
      document: {
        createElement: tag =>
          tag === "canvas"
            ? {
                getContext: () => ({
                  drawImage() {
                    draws += 1;
                  },
                }),
                toBlob: cb => cb(new Blob([LP_ATT_PNG_BYTES], { type: "image/png" })),
              }
            : {},
      },
    },
    async () => {
      const bmp = Buffer.alloc(14);
      bmp.write("BM");
      const avif = Buffer.alloc(24);
      avif.writeUInt32BE(24);
      avif.write("ftypavif", 4);
      const ico = Uint8Array.from([0, 0, 1, 0, 1, 0]);
      for (const [name, content, type] of [
        ["a.bmp", bmp, "image/x-ms-bmp"],
        ["a.avif", avif, "image/avif"],
        ["a.ico", ico, "image/vnd.microsoft.icon"],
        ["a.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>', "image/svg+xml"],
      ]) {
        const res = await bridgeMod.readImageFile(makeLpAttachmentBlob(name, content, type));
        assert.equal(res.mime, "image/png");
        assert.equal(res.name, name);
      }
      assert.equal(draws, 4);
      const unnamed = await bridgeMod.readImageFile(new Blob([LP_ATT_PNG_BYTES], { type: "image/png" }));
      assert.equal(unnamed.name, "图片.png");
      await assert.rejects(
        () => bridgeMod.readImageFile(makeLpAttachmentBlob("x.svg", "<svg><script>alert(1)</script></svg>", "image/svg+xml")),
        /SVG 含不支持的脚本、动态内容或外部资源/,
      );
      await assert.rejects(() => bridgeMod.readImageFile(makeLpAttachmentBlob("y.svg", '<svg><image href="file:///secret"/></svg>', "image/svg+xml")), /SVG/);
      assert.equal(draws, 4, "危险 SVG 不得进入 canvas 转换");
    },
  );

  // 2) QueuedInlineAttachments 无缩略图 URL 降级芯片「图片：…」及多文件完整说明「共 N 个文件附件：…」
  const html = renderToStaticMarkup(
    React.createElement(QueuedInlineAttachments, {
      attachments: [
        { id: "i1", kind: "image", name: "截图1.png" },
        { id: "f1", kind: "file", name: "报告.md" },
        { id: "f2", kind: "folder", name: "设计稿" },
      ],
    }),
  );
  assert.equal(html.includes("queued-message-image-fallback"), true, "无缩略图 URL 时应渲染 .queued-message-image-fallback 芯片");
  assert.equal(html.includes("图片：截图1.png"), true, "单张无缩略图图片芯片 title/aria-label 应包含「图片：…」");
  assert.equal(html.includes("共 2 个文件附件：报告.md、设计稿"), true, "多文件芯片 title/aria-label 应包含「共 N 个文件附件：…」");

  // 3) projectQueuedMessages 端到端投影 context.imageAttachments（无效 src 走无缩略图降级）与 context.fileAttachments
  const projMod = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const projected = projMod.projectQueuedMessages([
    {
      id: "q-dual-391",
      status: "queued",
      text: "双附件排队消息",
      prompt: "双附件排队消息",
      context: {
        imageAttachments: [
          { name: "old-pic-1.png", filename: "old-pic-1.png", src: "invalid-no-url-1" },
          { name: "old-pic-2.png", filename: "old-pic-2.png", src: "invalid-no-url-2" },
        ],
        fileAttachments: [
          { kind: "file", name: "a.txt", path: "docs/a.txt", size: 12 },
          { kind: "file", name: "b.txt", path: "docs/b.txt", size: 24 },
        ],
      },
      remoteImages: [],
    },
  ]);
  const projectedHtml = renderToStaticMarkup(React.createElement(QueuedInlineAttachments, { attachments: projected[0]?.attachments }));
  assert.equal(projectedHtml.includes("queued-message-image-fallback"), true, "projectQueuedMessages 须投影 context.imageAttachments 无效 URL 为降级芯片");
  assert.equal(projectedHtml.includes("共 2 个文件附件：a.txt、b.txt"), true, "projectQueuedMessages 须投影 context.fileAttachments 多文件说明");
  assert.equal(projectedHtml.includes("+1"), true, "多图片与多文件须输出 +1 计数");
});

test("[LP-0392] verifyStagedImage HEAD校验与旧桌面回退、12MiB内联总量、待发送附件 aria-label 与编辑锁定态移除控制", async () => {
  const attMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const server = await getComposerSsrServer();
  const { ComposerAttachmentsBar } = await server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) verifyStagedImage
  assert.equal(typeof attMod.verifyStagedImage, "function", "composerAttachments 必须导出 verifyStagedImage");
  await assert.rejects(() => attMod.verifyStagedImage({ name: "a.png", size: 10 }, "image/png"), /暂存图片回执不完整，请重新添加/);
  const calls = [];
  const fallbackEntry = await attMod.verifyStagedImage(
    { name: "a.png", size: 10, staged: { id: "00000000-0000-4000-8000-000000000033", index: 0, entries: 1 } },
    "image/png",
    {
      unifiedStagedInputs: false,
      allowDesktopImages: true,
      fetchImpl: async url => {
        calls.push(url);
        if (calls.length === 1) return { ok: false, status: 404, headers: new Headers() };
        return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
      },
    },
  );
  assert.equal(fallbackEntry.legacyDesktop, true);
  assert.deepEqual(calls, [
    "/api/input-files/00000000-0000-4000-8000-000000000033/0/image",
    "/api/desktop/input-files/00000000-0000-4000-8000-000000000033/0/image",
  ]);
  await assert.rejects(
    () =>
      attMod.verifyStagedImage({ name: "a.png", size: 10, staged: { id: "00000000-0000-4000-8000-000000000034", index: 0, entries: 1 } }, "image/png", {
        fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ "Content-Type": "image/jpeg" }) }),
      }),
    /暂存图片无法读取、格式不一致或尺寸过大/,
  );

  // 2) validateAttachmentBatch 12 MiB 内联总量上限
  assert.equal(typeof attMod.validateAttachmentBatch, "function", "composerAttachments 必须导出 validateAttachmentBatch");
  assert.throws(
    () =>
      attMod.validateAttachmentBatch(
        [{ id: "1", kind: "image", name: "a.png", sizeBytes: 7 * 1024 * 1024 }],
        [],
        [{ id: "2", kind: "image", name: "b.png", sizeBytes: 6 * 1024 * 1024 }],
      ),
    /图片总大小不能超过 12 MiB/,
  );

  // 3) ComposerAttachmentsBar aria-label="待发送附件" 与编辑锁定态/removableRemote 分支
  const lockedHtml = renderToStaticMarkup(
    React.createElement(ComposerAttachmentsBar, {
      attachments: [
        { id: "r1", kind: "image", name: "原图.png", previewUrl: "/api/images/abcdefghijklmnopqrst1234", isRemote: true },
        { id: "f1", kind: "file", name: "说明.txt" },
      ],
      locked: true,
      removableRemote: true,
      onRemoveAttachment: () => {},
    }),
  );
  assert.equal(lockedHtml.includes('aria-label="待发送附件"'), true, '待发送附件容器必须具备 aria-label="待发送附件"');
  assert.equal(/aria-label="移除[^"]*原图\.png"/.test(lockedHtml), true, "排队编辑锁定态开启 removableRemote 时允许移除原 remote 图片");
  assert.equal(/aria-label="移除[^"]*说明\.txt"/.test(lockedHtml), false, "锁定态下非 remote 附件不得渲染移除按钮");
});

test("[LP-0394] inlineStagedImages 全部错误与降级提示，拖入/粘贴/剪贴板异常及读取中长文本防重入", async () => {
  const attMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const server = await getComposerSsrServer();
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");

  assert.equal(typeof attMod.inlineStagedImages, "function", "composerAttachments 必须导出 inlineStagedImages");
  const res = await attMod.inlineStagedImages(
    [
      {
        id: "s1",
        kind: "staged-image",
        name: "超大.png",
        mime: "image/png",
        sizeBytes: 6 * 1024 * 1024,
        staged: { id: "00000000-0000-4000-8000-000000000041", index: 0, entries: 1 },
      },
      { id: "s2", kind: "staged-image", name: "坏引用.png", mime: "image/png", sizeBytes: 100 },
      {
        id: "s3",
        kind: "staged-image",
        name: "已失效.png",
        mime: "image/png",
        sizeBytes: 100,
        staged: { id: "00000000-0000-4000-8000-000000000042", index: 0, entries: 1 },
      },
    ],
    { fetchImpl: async () => ({ ok: false, status: 404, headers: new Headers() }) },
  );
  assert.equal(res.note.includes("超大.png：单张图片不能超过 5 MiB"), true);
  assert.equal(res.note.includes("坏引用.png：本机图片引用无效，请重新添加"), true);
  assert.equal(res.note.includes("已失效.png：本机图片暂存已失效，请重新添加"), true);
  assert.equal(res.note.includes("。当前实例仅支持单张不超过 5 MiB、总计不超过 12 MiB 的内联图片，原图已保留，可移除后发送或切回本机 Codex。"), true);

  // 合计超过 12 MiB
  const resTotal = await attMod.inlineStagedImages(
    [
      { id: "in1", kind: "image", name: "已有.png", mime: "image/png", sizeBytes: 10 * 1024 * 1024 },
      {
        id: "s4",
        kind: "staged-image",
        name: "超总计.png",
        mime: "image/png",
        sizeBytes: 3 * 1024 * 1024,
        staged: { id: "00000000-0000-4000-8000-000000000043", index: 0, entries: 1 },
      },
    ],
    { fetchImpl: async () => assert.fail("超合计上限应在预检拦截") },
  );
  assert.equal(resTotal.note.includes("超总计.png：图片总大小不能超过 12 MiB"), true);

  // 拖入/粘贴/剪贴板异常与读取中长文本防重入
  const notices = [];
  await attMod.dispatchDropAttachments({
    dataTransfer: {
      types: ["Files"],
      get items() {
        throw new Error("");
      },
    },
    isDisabled: false,
    canManageAttachments: true,
    existingCount: 0,
    onAddAttachments: (_n, msg) => notices.push(msg),
  });
  assert.equal(notices.at(-1), "无法读取拖入的附件");

  const pasteNotices = [];
  let readingFlag = true;
  const coordinator = handlersMod.createLocalPasteCoordinator({
    getBridge: () => ({
      pick: async () => [],
      paste: async () => {
        throw new Error("");
      },
    }),
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => false,
    isReading: () => readingFlag,
    setReading: next => {
      readingFlag = next;
    },
    getVersion: () => 1,
    onAddAttachments: (_n, msg) => pasteNotices.push(msg),
  });
  assert.equal(
    coordinator.handlePaste({
      clipboardData: {
        types: ["Files"],
        get items() {
          throw new Error("");
        },
        files: [],
        getData: () => "",
      },
      preventDefault() {},
    }),
    true,
  );
  assert.equal(pasteNotices.at(-1), "无法读取粘贴的附件");
  assert.equal(
    coordinator.handlePaste({
      clipboardData: { files: [], types: ["text/plain"], getData: t => (t === "text/plain" ? "A".repeat(17000) : "") },
      preventDefault() {},
    }),
    true,
  );
  assert.equal(pasteNotices.at(-1), "附件正在读取，请稍后再粘贴长文本");
  readingFlag = false;
  await coordinator.pasteFromClipboardBridge();
  assert.equal(pasteNotices.at(-1), "无法读取剪贴板附件");

  // 3) 真实入口回归（LP-0114 / LP-0394 / LP-0485 / LP-0503）：
  //    (a) 详细降级说明优先于通用兜底文案；(b) 自动转内联控制器在回调引用变动/reading 切换时不自杀 abort，切目标键时立即 abort
  const promptMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof promptMod.resolveEffectiveComposerAttachmentNote, "function", "PromptComposer 须导出 resolveEffectiveComposerAttachmentNote");
  const detailedNote =
    "超大.png：单张图片不能超过 5 MiB。当前实例仅支持单张不超过 5 MiB、总计不超过 12 MiB 的内联图片，原图已保留，可移除后发送或切回本机 Codex。";
  assert.equal(
    promptMod.resolveEffectiveComposerAttachmentNote({
      unsupportedFiles: false,
      adaptingStagedImages: false,
      unsupportedStagedImages: true,
      viewModelAttachmentNote: "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。",
      stagedDowngradeNote: detailedNote,
    }),
    detailedNote,
    "详细暂存图转内联失败说明必须覆盖默认通用文案",
  );
  const attBarMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx");
  assert.equal(typeof attBarMod.createStagedImageAutoInlineRunner, "function", "ComposerAttachmentsBar 须导出 createStagedImageAutoInlineRunner");
  const runnerNotes = [];
  const addedAtts = [];
  const removedIds = [];
  let pendingFetchResolve = null;
  let abortedSignals = 0;
  const runner = attBarMod.createStagedImageAutoInlineRunner({
    onNote: n => runnerNotes.push(n),
    onReadingChange: () => {},
    onRemoveAttachment: id => removedIds.push(id),
    onAddAttachments: list => addedAtts.push(...list),
    fetchImpl: (_url, init) =>
      new Promise(resolve => {
        init?.signal?.addEventListener("abort", () => {
          abortedSignals += 1;
        });
        pendingFetchResolve = resolve;
      }),
  });
  const stagedAtt = {
    id: "st-1",
    kind: "staged-image",
    name: "ok.png",
    mime: "image/png",
    sizeBytes: LP_ATT_PNG_BYTES.length,
    staged: { id: "00000000-0000-4000-8000-000000000391", index: 0, entries: 1 },
  };
  runner.sync({
    targetKey: "main:$new",
    version: 1,
    attachments: [stagedAtt],
    unifiedStagedInputs: false,
    allowDesktopImages: false,
    canReadDesktopImages: true,
    isDisabled: false,
    editingLocked: false,
  });
  // 模拟 setIsReading(true) 引起父组件重渲染，传入新数组引用与同 targetKey —— 严禁中止在途请求
  runner.sync({
    targetKey: "main:$new",
    version: 1,
    attachments: [{ ...stagedAtt }],
    unifiedStagedInputs: false,
    allowDesktopImages: false,
    canReadDesktopImages: true,
    isDisabled: false,
    editingLocked: false,
  });
  assert.equal(abortedSignals, 0, "同目标重渲染不得中止在途暂存图自动内联请求");
  // 模拟切走会话（targetKey 变化）—— 必须立即中止在途请求
  runner.sync({
    targetKey: "main:thread-b",
    version: 2,
    attachments: [],
    unifiedStagedInputs: false,
    allowDesktopImages: true,
    canReadDesktopImages: true,
    isDisabled: false,
    editingLocked: false,
  });
  assert.equal(abortedSignals, 1, "切换会话目标时必须立即中止在途暂存图内联请求");
  pendingFetchResolve?.({ ok: false, status: 404, headers: new Headers() });
  runner.dispose();
});

test("[LP-0524] capabilities.stagedVideoPreview 控制暂存视频封面请求、播放角标、降级文件图标与视频灯箱目标构造", async () => {
  const server = await getComposerSsrServer();
  const { ComposerAttachmentsBar } = await server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx");
  const helpersMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const stagedVideo = {
    id: "v1",
    kind: "file",
    name: "录屏演示.mp4",
    sizeBytes: 2048,
    staged: { id: "00000000-0000-4000-8000-000000000077", index: 0, entries: 1 },
  };
  const enabledHtml = renderToStaticMarkup(
    React.createElement(ComposerAttachmentsBar, {
      attachments: [stagedVideo],
      allowStagedVideoPreview: true,
      onPreviewVideo: () => {},
    }),
  );
  assert.equal(enabledHtml.includes("/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster"), true, "能力开启时应渲染视频 poster 封面");
  assert.equal(enabledHtml.includes("composer-video-play-badge"), true, "能力开启时应叠加播放角标");

  const disabledHtml = renderToStaticMarkup(
    React.createElement(ComposerAttachmentsBar, {
      attachments: [stagedVideo],
      allowStagedVideoPreview: false,
      onPreviewVideo: () => {},
    }),
  );
  assert.equal(disabledHtml.includes("/video/poster"), false, "旧后端未声明 stagedVideoPreview 时不得请求 /video/poster");
  assert.equal(disabledHtml.includes("composer-video-play-badge"), false, "未声明能力时应降级为普通文件图标且无播放角标");

  assert.equal(typeof helpersMod.buildAttachmentVideoPreviewTarget, "function", "ConversationPaneHelpers 必须导出 buildAttachmentVideoPreviewTarget");
  assert.deepEqual(helpersMod.buildAttachmentVideoPreviewTarget(stagedVideo), {
    src: "/api/input-files/00000000-0000-4000-8000-000000000077/0/video",
    poster: "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster",
    title: "录屏演示.mp4",
  });
});

test("[LP-0624] ImageViewGroupBlock 缩略图默认 alt=已检查的图片、保留路径悬停 title 及缺失图渲染图片预览不可用占位", async () => {
  const server = await getComposerSsrServer();
  const { ImageViewGroupBlock } = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const html = renderToStaticMarkup(
    React.createElement(ImageViewGroupBlock, {
      steps: [
        {
          id: "iv-1",
          kind: "imageView",
          status: "completed",
          title: "查看图像",
          imagePaths: ["E:/shots/ok.png", "E:/shots/missing.png"],
          remoteImages: [{ source: "E:/shots/ok.png", url: "/api/images/abcdefghijklmnopqrst1234" }],
        },
      ],
    }),
  );
  assert.equal(html.includes('alt="已检查的图片"'), true, "有图缩略图默认 alt 必须为「已检查的图片」");
  assert.equal(html.includes('title="E:/shots/ok.png"'), true, "有图项必须保留路径悬停 title 说明");
  assert.equal(html.includes('title="E:/shots/missing.png"'), true, "无图项也必须保留路径悬停 title 说明");
  assert.equal(html.includes("图片预览不可用"), true, "同一步骤中无 remoteImages 匹配的路径必须渲染「图片预览不可用」占位而不漏项");
});

test("[LP-0117] ComposerAttachmentsBar 右键复制图片使用原图地址并传入 resolveImageCandidates 多通道回退", async () => {
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const server = await getComposerSsrServer();
  const barMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx");

  assert.equal(typeof bridgeMod.resolveAttachmentOriginalImageSrc, "function", "localInputsBridge 必须导出 resolveAttachmentOriginalImageSrc");
  assert.equal(typeof barMod.copyComposerAttachmentImage, "function", "ComposerAttachmentsBar 必须导出 copyComposerAttachmentImage");
  const att = {
    id: "st-img-1",
    kind: "staged-image",
    name: "原图.png",
    mime: "image/png",
    previewUrl: "/api/input-files/00000000-0000-4000-8000-000000000055/0/image/thumbnail",
    staged: { id: "00000000-0000-4000-8000-000000000055", index: 0, entries: 1 },
  };
  assert.equal(bridgeMod.resolveAttachmentOriginalImageSrc(att), "/api/input-files/00000000-0000-4000-8000-000000000055/0/image");

  const captured = [];
  await barMod.copyComposerAttachmentImage(att, {
    copyImageImpl: async (target, opts) => {
      captured.push({ target, opts });
      return { ok: true, message: "图片已复制" };
    },
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].target.src, "/api/input-files/00000000-0000-4000-8000-000000000055/0/image", "复制图片必须使用原图地址而非 /thumbnail");
  assert.equal(typeof captured[0].opts.resolveImageCandidates, "function", "必须向 copyImage 传入 resolveImageCandidates 多通道回退解析器");
});

/* ---------- 提示词优化逻辑对齐回归（LP-0244 / LP-0245 / LP-0248 / LP-0249 / LP-0507 / LP-0508 / LP-0509 / LP-0511） ---------- */

function createDeferredBox() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSharedSettingsStub(initial = {}) {
  const listeners = new Set();
  const state = {
    scope: initial.scope ?? "dev-scope",
    ready: initial.ready ?? true,
    saving: false,
    notificationsReady: true,
    error: initial.error ?? "",
    revision: initial.revision ?? 3,
    epoch: initial.epoch ?? "epoch-1",
    instanceRevision: 1,
    settings: {
      promptOptimization: {
        instanceId: "codex:local",
        model: "",
        reasoningEffort: "medium",
        style: "concise",
        includeRecentContext: false,
        prompts: { concise: "精简默认", structured: "结构默认", coding: "编程默认" },
      },
      ...(initial.settings || {}),
    },
    stored: {},
  };
  const saves = [];
  let refreshCount = 0;
  let refreshImpl = initial.refreshImpl ?? (async () => state);
  let saveImpl =
    initial.saveImpl ??
    (async (patch, opts) => {
      saves.push({ patch: structuredClone(patch), options: structuredClone(opts) });
      state.revision += 1;
      if (patch?.promptOptimization) {
        state.settings.promptOptimization = {
          ...state.settings.promptOptimization,
          ...patch.promptOptimization,
          ...(patch.promptOptimization.prompts ? { prompts: { ...state.settings.promptOptimization.prompts, ...patch.promptOptimization.prompts } } : {}),
        };
      }
      return structuredClone(state);
    });
  return {
    state,
    listeners,
    saves,
    get refreshCount() {
      return refreshCount;
    },
    setRefreshImpl(fn) {
      refreshImpl = fn;
    },
    setSaveImpl(fn) {
      saveImpl = fn;
    },
    emit(change = { preferences: true }) {
      for (const fn of [...listeners]) fn(change);
    },
    bridge: {
      getSnapshot: () => state,
      subscribe: fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      refreshSharedSettings: async force => {
        refreshCount += 1;
        return refreshImpl(force);
      },
      saveSharedSettings: (patch, opts) => saveImpl(patch, opts),
    },
  };
}

const LP_PROMPT_OPT_DEFAULTS = {
  instanceId: "codex:local",
  model: "",
  reasoningEffort: "medium",
  style: "concise",
  includeRecentContext: false,
  prompts: { concise: "默认简洁模板", structured: "默认结构化模板", coding: "默认编程模板" },
};

const LP_PROMPT_OPT_INSTANCES = [
  { id: "codex:local", backend: "codex", label: "Codex", ready: true, disabled: false },
  { id: "claude:wsl:test", backend: "claude", label: "Claude API", ready: true, disabled: false, connectionMode: "api" },
  { id: "claude:account", backend: "claude", label: "Claude 账号", ready: true, disabled: false, connectionMode: "account" },
  { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, disabled: false },
];

test("[LP-0244] OPT-001：提示词优化设置优先使用已有持久化模型目录，后台核对不覆盖用户已选模型与思考深度（搬自 conversation-pane-dom.test.mjs:4204）", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  assert.equal(typeof auxMod.createPromptOptimizationDialogEngine, "function", "useWorkspaceRootAux 必须导出 createPromptOptimizationDialogEngine");

  const efforts = [
    { reasoningEffort: "medium", label: "Medium" },
    { reasoningEffort: "high", label: "High" },
    { reasoningEffort: "xhigh", label: "Xhigh" },
  ];
  const cachedModels = [
    { id: "kimi-k3.1-pro", model: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", supportedReasoningEfforts: efforts },
    { id: "kimi-k3.1-fast", model: "kimi-k3.1-fast", displayName: "Kimi K3.1 Fast", supportedReasoningEfforts: efforts },
  ];
  const slowNet = createDeferredBox();
  let networkStarted = 0;
  let networkFinished = 0;
  const shared = createSharedSettingsStub();
  const engine = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async instanceId => (instanceId === "codex:local" ? { models: cachedModels, defaultModel: "kimi-k3.1-pro", allowUltra: true } : null),
    fetchModelsFromServer: async () => {
      networkStarted += 1;
      const res = await slowNet.promise;
      networkFinished += 1;
      return res;
    },
    showNotice: () => {},
  });

  const openPromise = engine.open();
  await new Promise(resolve => setImmediate(resolve));
  // 1) 命中缓存后立即可选、不显示“正在读取模型…”、不禁用保存按钮
  const snapCached = engine.getState();
  assert.equal(snapCached.loadingModels, false, "命中已有模型目录缓存后 loadingModels 必须立即为 false");
  assert.equal(snapCached.modelSelection.value, "kimi-k3.1-pro", "命中缓存应立即选中默认模型 kimi-k3.1-pro");
  assert.equal(
    snapCached.modelSelection.options.some(opt => opt.label.includes("正在读取模型")),
    false,
    "命中缓存不得停留在「正在读取模型…」",
  );
  assert.equal(snapCached.canSave, true, "命中缓存期间保存按钮不得因后台核对而禁用");
  assert.equal(networkStarted, 1, "命中缓存后仍须并行向服务端发起后台核对");

  // 2) 后台核对返回前用户改选思考深度为 xhigh，回包后必须保留用户选择
  engine.selectEffort("xhigh");
  slowNet.resolve({
    models: [
      ...cachedModels,
      { id: "kimi-k3.1-refreshed", model: "kimi-k3.1-refreshed", displayName: "Kimi K3.1 Refreshed", supportedReasoningEfforts: efforts },
    ],
    defaultModel: "kimi-k3.1-pro",
    allowUltra: true,
  });
  await openPromise;
  assert.equal(networkFinished, 1, "提示词优化弹窗应在后台完成服务端目录核对");
  const snapRefreshed = engine.getState();
  assert.equal(
    snapRefreshed.modelSelection.options.some(opt => opt.value === "kimi-k3.1-refreshed"),
    true,
    "后台核对回包后应刷新模型选项列表",
  );
  assert.equal(snapRefreshed.effortSelection.value, "xhigh", "后台核对返回后不得覆盖用户刚选的思考深度 xhigh");
  assert.equal(snapRefreshed.modelSelection.value, "kimi-k3.1-pro", "模型选择应保持 kimi-k3.1-pro");

  // 3) 已有缓存时后台刷新失败静默保留目录，不清空不报错
  const failAfterCache = createDeferredBox();
  const engineCacheFail = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => ({ models: cachedModels, defaultModel: "kimi-k3.1-pro", allowUltra: true }),
    fetchModelsFromServer: () => failAfterCache.promise,
    showNotice: () => {},
  });
  const p2 = engineCacheFail.open();
  await new Promise(resolve => setImmediate(resolve));
  failAfterCache.reject(new Error("后台核对超时"));
  await p2;
  assert.equal(engineCacheFail.getState().modelSelection.value, "kimi-k3.1-pro", "已有缓存时后台失败不得清空当前模型");
  assert.equal(engineCacheFail.getState().statusText, "", "已有缓存时后台刷新失败不弹底栏错误");

  // 4) 无缓存时显示「正在读取模型…」并禁用控件和保存按钮；失败时展示错误提示
  const noCacheDeferred = createDeferredBox();
  const engineNoCache = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: () => noCacheDeferred.promise,
    showNotice: () => {},
  });
  const p3 = engineNoCache.open();
  await new Promise(resolve => setImmediate(resolve));
  const loadingSnap = engineNoCache.getState();
  assert.equal(loadingSnap.loadingModels, true, "无缓存时 loadingModels 必须为 true");
  assert.equal(loadingSnap.modelSelection.options[0]?.label, "正在读取模型…", "无缓存加载中须显示「正在读取模型…」");
  assert.equal(loadingSnap.canSave, false, "无缓存加载模型期间保存按钮必须禁用");
  noCacheDeferred.reject(new Error("CLI 不可达"));
  await p3;
  assert.equal(engineNoCache.getState().loadingModels, false);
  assert.equal(engineNoCache.getState().statusIsError, true, "无缓存拉取失败不得静默吞错");
  assert.equal(/CLI 不可达|无法读取所选实例的模型列表/.test(engineNoCache.getState().statusText), true, "无缓存拉取失败须显示错误文案");

  // 5) ComposerCatalogController 必须暴露 readCachedModelsForInstance 供弹窗读取已有目录缓存
  const mockCatalog = catalogMod.createComposerCatalogController({
    transport: {
      request: async () => ({ ok: true, data: cachedModels, defaultModel: "kimi-k3.1-pro", ultraReasoningEnabled: true, catalogComplete: true }),
      requestJson: async () => ({ ok: true, data: cachedModels, defaultModel: "kimi-k3.1-pro", ultraReasoningEnabled: true, catalogComplete: true }),
      nextIdempotencyKey: () => "k-1",
    },
  });
  assert.equal(typeof mockCatalog.readCachedModelsForInstance, "function", "composerCatalogController 必须暴露 readCachedModelsForInstance");
  await mockCatalog.loadModels({ backend: "codex", instanceId: "codex:local", includeAvailable: true });
  const hit = await mockCatalog.readCachedModelsForInstance("codex:local", "codex");
  assert.equal(hit?.models?.[0]?.id, "kimi-k3.1-pro", "loadModels 成功后 readCachedModelsForInstance 应命中该实例缓存");
  mockCatalog.dispose();
  engine.close();
  engineCacheFail.close();
  engineNoCache.close();
});

test('[LP-0245] 模型菜单宽度：提示词优化优化模型 Select 配置 menuWidth="model" 与 #prompt-optimization-model（搬自 04-permissions-composer-theme.case.mjs:4068）', () => {
  const auxBarsAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx");
  const modelSelect = findJsxOpenings(auxBarsAst, el => getMemberPath(el.name) === "Select" && getJsxAttrString(el, "ariaLabel") === "优化模型")[0];
  assert.ok(modelSelect, "应能定位提示词优化弹窗中的优化模型 <Select>");
  assert.equal(getJsxAttrString(modelSelect, "menuWidth"), "model", '优化模型 Select 必须配置统一模型菜单宽度 menuWidth="model"（250px~350px）');
  assert.equal(getJsxAttrString(modelSelect, "id"), "prompt-optimization-model", "优化模型 Select 必须保留稳定标识 #prompt-optimization-model");
});

test("[LP-0248] 提示词优化弹窗：首读骨架、切换实例、expectedRevision 保存、首读失败重试、跨端冲突重读、只读切换与 model_required 自动弹窗（搬自 14-skeleton-scheduled-redesign.case.mjs:1287,2480,2540,2613）", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const auxBarsMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(typeof auxMod.createPromptOptimizationDialogEngine, "function", "必须导出 createPromptOptimizationDialogEngine");
  assert.equal(
    typeof auxBarsMod.PromptOptimizationDialogBody,
    "function",
    "ComposerAuxBars 必须导出可独立验证骨架/错误态/表单渲染的 PromptOptimizationDialogBody",
  );

  // --- 子场景 1 & 2（搬自 1287 & 2480）：首读骨架 + 切实例 + 按打开时 expectedRevision 保存 + 关窗取消订阅 ---
  const firstRead = createDeferredBox();
  const modelCalls = [];
  const shared1 = createSharedSettingsStub({ revision: 3 });
  const notices1 = [];
  const engine1 = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared1.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: () => firstRead.promise,
    readCachedModels: async () => null,
    fetchModelsFromServer: async (instanceId, backend) => {
      modelCalls.push({ instanceId, backend });
      if (backend === "claude") {
        return {
          models: [
            {
              id: "claude-sonnet-4-6",
              model: "claude-sonnet-4-6",
              displayName: "Claude Sonnet 4.6",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }],
            },
          ],
          defaultModel: "claude-sonnet-4-6",
          allowUltra: true,
        };
      }
      return {
        models: [
          {
            id: "gpt-6-luna",
            model: "gpt-6-luna",
            displayName: "GPT-6 Luna",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          },
        ],
        defaultModel: "gpt-6-luna",
        allowUltra: true,
      };
    },
    showNotice: (msg, isErr) => notices1.push({ msg, isErr: Boolean(isErr) }),
  });

  const open1 = engine1.open();
  assert.equal(engine1.getState().phase, "loading", "首读期间必须处于 loading 态");
  assert.equal(engine1.getState().canSave, false, "首读期间保存按钮必须禁用");
  const skelHtml = renderToStaticMarkup(React.createElement(auxBarsMod.PromptOptimizationDialogBody, { dialog: engine1.getState() }));
  assert.equal(skelHtml.includes("prompt-optimization-settings-skeleton"), true, "首读期间须渲染 .prompt-optimization-settings-skeleton");
  assert.equal((skelHtml.match(/ui-skel--ctrl/g) || []).length, 4, "首读骨架须渲染 4 个 Select 控件占位（.ui-skel--ctrl）");
  assert.equal(/ui-skel--ctrl[^>]*style="[^"]*width:\s*100%/.test(skelHtml), false, "骨架 Select 占位不得写行内 width:100%");

  firstRead.resolve({ ok: true, defaults: LP_PROMPT_OPT_DEFAULTS });
  await open1;
  assert.equal(engine1.getState().phase, "ready", "数据到达后应切换为真实表单 ready 态");
  assert.equal(engine1.getState().draft.instanceId, "codex:local", "默认选中本机 Codex 实例");
  assert.deepEqual(
    engine1.getState().instanceOptionSpecs.map(o => o.value),
    ["codex:local", "claude:wsl:test"],
    "实例下拉仅开放 Codex 与 API 接入模式的 Claude，排除 Antigravity 与 Claude 账号登录（W6）",
  );
  assert.equal(engine1.getState().modelSelection.value, "gpt-6-luna", "加载 Codex 目录后应默认预选该实例默认模型");
  const formHtml = renderToStaticMarkup(React.createElement(auxBarsMod.PromptOptimizationDialogBody, { dialog: engine1.getState() }));
  assert.equal(formHtml.includes("prompt-optimization-settings-skeleton"), false, "数据到达后不得再渲染骨架");
  assert.equal(formHtml.includes("prompt-optimization-context-row"), true, "上下文行应使用非交互 div.prompt-optimization-context-row");
  assert.equal(/<label[^>]*prompt-optimization-context/.test(formHtml), false, "不应使用整行 label 包裹开关");

  // 切换到 Claude API 实例：自动联动拉取 Claude 模型目录并支持 Max
  await engine1.selectInstance("claude:wsl:test");
  assert.equal(modelCalls.at(-1)?.instanceId, "claude:wsl:test");
  assert.equal(engine1.getState().modelSelection.value, "claude-sonnet-4-6");
  assert.equal(
    engine1.getState().effortSelection.options.some(o => o.value === "max"),
    true,
    "切到 Claude 模型后思考深度应支持 Max",
  );
  assert.equal(engine1.getState().canSave, true, "选好实例与模型后保存按钮应可用");

  // 点击保存：保存中 saving=true，经 saveSharedSettings 携带打开时 expectedRevision=3 与差异 patch，关窗取消订阅
  const saveDeferred = createDeferredBox();
  let seenSavingTrue = false;
  shared1.setSaveImpl(async (patch, opts) => {
    seenSavingTrue = engine1.getState().saving === true;
    shared1.saves.push({ patch: structuredClone(patch), options: structuredClone(opts) });
    return saveDeferred.promise;
  });
  const saveP = engine1.save();
  assert.equal(engine1.getState().saving, true, "保存进行中 saving 必须为 true");
  assert.equal(engine1.close(), false, "保存期间禁止关闭弹窗");
  saveDeferred.resolve(structuredClone(shared1.state));
  await saveP;
  assert.equal(seenSavingTrue, true);
  assert.equal(shared1.saves.length, 1, "保存应经统一 saveSharedSettings 写入");
  assert.equal(shared1.saves[0].options.expectedRevision, 3, "保存必须携带打开时的 expectedRevision=3");
  assert.equal(shared1.saves[0].patch.promptOptimization.instanceId, "claude:wsl:test");
  assert.equal(shared1.saves[0].patch.promptOptimization.model, "claude-sonnet-4-6");
  assert.equal(engine1.getState().open, false, "保存成功后应关闭弹窗");
  assert.equal(shared1.listeners.size, 0, "关闭弹窗后必须取消共享设置订阅");

  // --- 子场景 3（搬自 2540）：首读失败重试、跨端同步、脏改冲突重读（含确认框）与运行期只读切换 ---
  let readAttempt = 0;
  let readOnlyFlag = false;
  const shared2 = createSharedSettingsStub({ revision: 5 });
  const engine2 = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared2.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => readOnlyFlag,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => {
      readAttempt += 1;
      if (readAttempt === 1) throw new Error("后端超时");
      return { ok: true, defaults: LP_PROMPT_OPT_DEFAULTS };
    },
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({
      models: [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
      defaultModel: "gpt-6-luna",
      allowUltra: true,
    }),
    showNotice: () => {},
  });

  await engine2.open();
  assert.equal(engine2.getState().phase, "error", "首读失败必须进入 error 态");
  const errHtml = renderToStaticMarkup(React.createElement(auxBarsMod.PromptOptimizationDialogBody, { dialog: engine2.getState() }));
  assert.equal(errHtml.includes("无法读取提示词优化设置"), true, "首读失败须渲染紧凑错误状态块");
  assert.equal(errHtml.includes("重试"), true, "错误状态块须提供重试按钮");
  await engine2.retryLoad();
  assert.equal(engine2.getState().phase, "ready", "点击重试成功后应恢复真实表单");

  // 本端未编辑时远端变更：同步自定义模型、风格、模板与标题
  shared2.state.settings.promptOptimization = {
    ...shared2.state.settings.promptOptimization,
    model: "custom-remote-model",
    style: "coding",
    prompts: { concise: "c", structured: "s", coding: "远端编程模板" },
  };
  shared2.state.revision += 1;
  shared2.emit({ preferences: true });
  assert.equal(engine2.getState().draft.style, "coding", "远端切风格必须同步更新 style");
  assert.equal(engine2.getState().promptHeadingText, "编程系统提示词", "远端切风格必须同步更新提示词标题");
  assert.equal(engine2.getState().modelSelection.value, "custom-remote-model", "远端自定义模型必须补入选项并选中");
  assert.equal(engine2.getState().activeSystemPrompt, "远端编程模板");

  // 本端脏改后远端更新：保留草稿，展示重新读取按钮，点击需二次确认，确认后载入最新模板不置空
  engine2.setPromptText("本地未保存草稿");
  shared2.state.settings.promptOptimization = {
    ...shared2.state.settings.promptOptimization,
    prompts: { concise: "c", structured: "s", coding: "另一端最新模板" },
  };
  shared2.state.revision += 1;
  shared2.emit({ preferences: true });
  assert.equal(engine2.getState().needsReload, true, "有未保存草稿时远端更新必须展示「重新读取」按钮");
  assert.equal(engine2.getState().activeSystemPrompt, "本地未保存草稿", "有未保存草稿时不得自动覆盖本地编辑内容");
  await engine2.requestReload();
  assert.equal(engine2.getState().reloadConfirmOpen, true, "存在未保存改动点击重新读取时必须弹出确认对话框");
  await engine2.confirmReload();
  assert.equal(engine2.getState().reloadConfirmOpen, false);
  assert.equal(engine2.getState().activeSystemPrompt, "另一端最新模板", "重新读取后不得因未重置 activeStyle 清空系统提示词");

  // 运行期切换只读/可写
  readOnlyFlag = true;
  engine2.setReadOnly(true);
  assert.equal(engine2.getState().open, true, "运行期切为只读不得关闭销毁弹窗");
  assert.equal(engine2.getState().canSave, false, "运行期切为只读后保存按钮必须禁用");
  assert.equal(engine2.getState().canResetDefault, false, "运行期切为只读后恢复默认按钮必须禁用");
  assert.equal(/只读/.test(engine2.getState().statusText), true, "运行期切为只读必须展示只读错误文案");
  readOnlyFlag = false;
  engine2.setReadOnly(false);
  assert.equal(engine2.getState().canResetDefault, true, "切回可写后恢复默认按钮应恢复可用");
  assert.equal(engine2.getState().statusText, "", "切回可写后必须清除只读错误文案");
  engine2.close();

  // --- 子场景 4（搬自 2613）：缺少模型收到 model_required 后桌面端自动弹窗保留草稿，手机/Android 端弹错误提示 ---
  assert.equal(typeof auxMod.handlePromptOptimizationModelRequired, "function", "必须导出 handlePromptOptimizationModelRequired");
  const openedDesktop = [];
  const desktopNotices = [];
  auxMod.handlePromptOptimizationModelRequired({
    isAndroidContainer: false,
    isMobileViewport: false,
    readOnly: false,
    settingsSupported: true,
    message: "未配置模型",
    onOpenSettings: initialStatus => openedDesktop.push(initialStatus),
    showNotice: (msg, isErr) => desktopNotices.push({ msg, isErr: Boolean(isErr) }),
  });
  assert.equal(openedDesktop.length, 1, "PC/Windows 端收到 model_required 应自动打开提示词优化设置弹窗");
  assert.equal(/请先选择提示词优化的会话实例和模型/.test(openedDesktop[0] || ""), true, "自动弹窗必须展示底栏引导提示");
  assert.equal(desktopNotices.length, 0);

  const openedMobile = [];
  const mobileNotices = [];
  auxMod.handlePromptOptimizationModelRequired({
    isAndroidContainer: true,
    isMobileViewport: true,
    readOnly: false,
    settingsSupported: true,
    message: "",
    onOpenSettings: initialStatus => openedMobile.push(initialStatus),
    showNotice: (msg, isErr) => mobileNotices.push({ msg, isErr: Boolean(isErr) }),
  });
  assert.equal(openedMobile.length, 0, "手机/Android 端收到 model_required 不得打开设置弹窗");
  assert.equal(mobileNotices.length, 1);
  assert.equal(mobileNotices[0].isErr, true);
  assert.equal(/PC 端|选择会话实例和模型/.test(mobileNotices[0].msg || ""), true, "手机/Android 端应提示前往 PC 端选择实例和模型");
});

test("[LP-0249] UI-004：提示词优化限制 Ultra、Codex 目录外回退 4 档并按标准顺序保留手工模型已保存档位（搬自 18-skills-effort-approval-deck.case.mjs:1132）", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  // 1) Codex ultraReasoningEnabled=false 且目录返回 [high, ultra, low]：过滤 ultra 并按标准顺序输出中文
  const gpt5Cap = {
    id: "gpt-5",
    model: "gpt-5",
    displayName: "GPT-5",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, { reasoningEffort: "low" }],
  };
  const codexNoUltra = auxMod.resolvePromptOptimizationEffortSelection({
    effortOptions: resolveComposerReasoningEffortOptions(gpt5Cap, { allowMinimal: true }),
    selectedModelCap: gpt5Cap,
    backend: "codex",
    allowUltra: false,
    savedEffort: "high",
  });
  assert.deepEqual(
    codexNoUltra.options.map(o => ({ value: o.value, label: o.label })),
    [
      { value: "low", label: "轻度" },
      { value: "high", label: "高" },
    ],
    "提示词优化须遵守 ultraReasoningEnabled=false 并按标准顺序输出中文",
  );
  assert.equal(codexNoUltra.value, "high");

  // 2) Codex 目录外手工模型 + 已保存 MAX：回退 [low, medium, high, xhigh] 并保留规范化 max 按标准顺序排列
  const customModelRes = auxMod.resolvePromptOptimizationEffortSelection({
    effortOptions: resolveComposerReasoningEffortOptions(null, { allowMinimal: true }),
    selectedModelCap: null,
    backend: "codex",
    allowUltra: true,
    savedEffort: "MAX",
  });
  assert.deepEqual(
    customModelRes.options.map(o => ({ value: o.value, label: o.label })),
    [
      { value: "low", label: "轻度" },
      { value: "medium", label: "中" },
      { value: "high", label: "高" },
      { value: "xhigh", label: "极高" },
      { value: "max", label: "Max" },
    ],
    "手填目录外 Codex 模型应回退 [low, medium, high, xhigh] 并保留规范化 max 按标准顺序排列",
  );
  assert.equal(customModelRes.value, "max", "手填目录外模型的已保存思考深度应规范化保留为 max");

  // 3) 目录外已保存 minimal 时也必须按标准顺序排在 low 之前，不能直接追加末尾
  const minimalOrderRes = auxMod.resolvePromptOptimizationEffortSelection({
    effortOptions: resolveComposerReasoningEffortOptions(null, { allowMinimal: true }),
    selectedModelCap: null,
    backend: "codex",
    allowUltra: true,
    savedEffort: "minimal",
  });
  assert.deepEqual(
    minimalOrderRes.options.map(o => o.value),
    ["minimal", "low", "medium", "high", "xhigh"],
    "目录外保留已保存档位 minimal 必须按标准顺序排在 low 之前",
  );

  // 4) 手填自定义模型选项校验
  assert.equal(typeof auxMod.buildPromptOptimizationCustomModelOption, "function", "必须导出 buildPromptOptimizationCustomModelOption");
  assert.deepEqual(auxMod.buildPromptOptimizationCustomModelOption("  custom-model-outside-catalog  "), {
    value: "custom-model-outside-catalog",
    label: "custom-model-outside-catalog",
    description: "使用此模型名称",
  });
  assert.equal(auxMod.buildPromptOptimizationCustomModelOption("   "), null);
  assert.equal(auxMod.buildPromptOptimizationCustomModelOption("bad\0model"), null);
  assert.equal(auxMod.buildPromptOptimizationCustomModelOption("a".repeat(257)), null);
});

test("[LP-0507] 提示词优化跨会话运行态注册表：切走后台完成、切回前完成、并发优化、排队编辑、64条上限修剪与删除/换授权清理（搬自 06-sidebar-prompt-queue-receipts.case.mjs:4409）", async () => {
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");

  assert.equal(typeof stateMod.promptOptimizationScopeKey, "function");
  assert.equal(typeof stateMod.promptOptimizationSignature, "function");
  assert.equal(typeof stateMod.clampPromptOptimizationSkills, "function");
  assert.equal(typeof stateMod.clampPromptOptimizationFileMentions, "function");
  assert.equal(typeof stateMod.clampPromptOptimizationInlineQuotes, "function");
  assert.equal(typeof stateMod.prunePromptOptimizations, "function");
  assert.equal(typeof stateMod.registerPromptOptimizationHost, "function");
  assert.equal(typeof stateMod.cancelPromptOptimizationForScope, "function");
  assert.equal(typeof stateMod.cancelPromptOptimizationsForThread, "function");
  assert.equal(typeof stateMod.clearPromptOptimizations, "function");
  assert.equal(typeof auxMod.createPromptOptimizationRunner, "function", "useWorkspaceRootAux 必须导出 createPromptOptimizationRunner");

  stateMod.clearPromptOptimizations({ notifyServer: false });

  // 0) 64 条上限修剪（保留 pending，淘汰最早的 optimized 记录）
  for (let i = 0; i < 66; i += 1) {
    const key = stateMod.promptOptimizationScopeKey("scope-prune", `thread-${i}`, null);
    stateMod.promptOptimizations.set(key, {
      scopeKey: key,
      ownerScope: "scope-prune",
      draftKey: `thread-${i}`,
      queuedEditId: null,
      state: i === 0 ? "pending" : "optimized",
    });
  }
  stateMod.prunePromptOptimizations();
  assert.equal(stateMod.promptOptimizations.size, 64, "prunePromptOptimizations 须将记录修剪至最多 64 条");
  assert.equal(
    stateMod.promptOptimizations.has(stateMod.promptOptimizationScopeKey("scope-prune", "thread-0", null)),
    true,
    "修剪时不得淘汰仍在 pending 中的优化任务",
  );
  stateMod.clearPromptOptimizations({ notifyServer: false });

  // 构建可跨会话/并发/排队编辑复用的轻量运行器夹具
  function makeRunnerHarness() {
    let activeScope = "thread-a";
    let ownerScope = "device-1";
    let queuedEditId = null;
    let rebinding = false;
    const draftMap = new Map();
    const queuedEdits = new Map();
    const queuedPersistCalls = [];
    const cancelServerCalls = [];
    const notices = [];
    let currentDraft = { text: "", skills: [], fileMentions: [], inlineQuotes: [] };
    let respond = async () => ({ status: "completed", requestId: "req-1", text: "优化结果" });

    const runner = auxMod.createPromptOptimizationRunner({
      getOwnerScope: () => ownerScope,
      getActiveDraftKey: () => activeScope,
      getActiveQueuedEditId: () => queuedEditId,
      isRebinding: () => rebinding,
      getActiveDraft: () => currentDraft,
      applyActiveDraft: next => {
        currentDraft = next;
      },
      loadBackgroundDraft: async draftKey => draftMap.get(draftKey) ?? null,
      saveBackgroundDraft: async (draftKey, next) => {
        draftMap.set(draftKey, structuredClone(next));
      },
      loadQueuedEdit: (threadId, editId) => {
        const rec = queuedEdits.get(threadId);
        return rec && rec.editId === editId ? rec : null;
      },
      saveQueuedEdit: async (_threadId, nextEdit) => {
        queuedEdits.set(nextEdit.threadId, nextEdit);
        queuedPersistCalls.push("session", `idb:${nextEdit.editId}`);
      },
      optimizePrompt: params => respond(params),
      cancelPromptOptimization: async reqId => {
        cancelServerCalls.push(reqId);
      },
      onModelRequired: () => {},
      showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    });

    const switchScope = (nextScope, { remember = true, nextQueuedEditId = null } = {}) => {
      if (remember && !queuedEditId) draftMap.set(activeScope, structuredClone(currentDraft));
      activeScope = nextScope;
      queuedEditId = nextQueuedEditId;
      currentDraft = structuredClone(draftMap.get(nextScope) ?? { text: "", skills: [], fileMentions: [], inlineQuotes: [] });
      runner.syncView();
    };

    return {
      runner,
      draftMap,
      queuedEdits,
      queuedPersistCalls,
      cancelServerCalls,
      notices,
      getCurrentDraft: () => currentDraft,
      setCurrentDraft: d => {
        currentDraft = d;
      },
      setRespond: fn => {
        respond = fn;
      },
      setRebinding: v => {
        rebinding = v;
      },
      setQueuedEditId: v => {
        queuedEditId = v;
      },
      setActiveScopeRaw: v => {
        activeScope = v;
      },
      switchScope,
    };
  }

  // 1) 会话 A 优化 -> 切 B -> 后台完成写回 A 草稿与钳位偏移 -> B 不受影响 -> 切回 A 恢复淡绿态 -> 撤销还原原文与原偏移
  {
    const h = makeRunnerHarness();
    h.setCurrentDraft({
      text: "这是一段很长的原始提示词草稿",
      skills: [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 14 }],
      fileMentions: [],
      inlineQuotes: [],
    });
    const respA = createDeferredBox();
    h.setRespond(() => respA.promise);
    const taskA = h.runner.trigger();
    assert.equal(h.runner.getViewState().status, "loading");

    h.switchScope("thread-b");
    h.setCurrentDraft({ text: "会话 B 正在写的消息", skills: [], fileMentions: [], inlineQuotes: [] });
    assert.equal(h.runner.getViewState().status, "idle", "会话 B 按钮应独立为 idle");
    assert.equal(h.cancelServerCalls.length, 0, "切会话绝不能取消原优化");

    respA.resolve({ status: "completed", requestId: "req-a", text: "精简优化稿" });
    await taskA;
    assert.equal(h.getCurrentDraft().text, "会话 B 正在写的消息", "后台完成绝不能覆盖当前会话 B 的输入框");
    assert.equal(h.draftMap.get("thread-a")?.text, "精简优化稿", "后台原会话草稿应已替换为优化结果");
    assert.equal(h.draftMap.get("thread-a")?.skills?.[0]?._offset, 5, "后台写回后 Skill 偏移应钳位到新正文长度");

    h.switchScope("thread-a");
    assert.equal(h.getCurrentDraft().text, "精简优化稿");
    assert.equal(h.runner.getViewState().status, "applied", "切回会话 A 后应保留淡绿色恢复原提示词状态");

    h.runner.undo();
    assert.equal(h.getCurrentDraft().text, "这是一段很长的原始提示词草稿");
    assert.equal(h.getCurrentDraft().skills[0]._offset, 14, "恢复原文时应还原原始 Skill 偏移");
    assert.equal(h.runner.getViewState().status, "idle");
    h.runner.dispose();
  }

  // 2) 会话 A 优化 -> 切 B -> 完成前切回 A（经历 rebind 中间帧不误取消）-> 完成后直接替换前景编辑器
  {
    const h = makeRunnerHarness();
    h.setCurrentDraft({ text: "待优化 A", skills: [], fileMentions: [], inlineQuotes: [] });
    const respA = createDeferredBox();
    h.setRespond(() => respA.promise);
    const taskA = h.runner.trigger();
    h.switchScope("thread-b");
    h.setCurrentDraft({ text: "会话 B 文本", skills: [], fileMentions: [], inlineQuotes: [] });
    // rebind 中间帧：scope 已切回 thread-a 但草稿尚未 restore
    h.setRebinding(true);
    h.setActiveScopeRaw("thread-a");
    h.runner.syncView();
    assert.equal(h.cancelServerCalls.length, 0, "rebind 中间帧不得误判用户改稿取消优化");
    h.setRebinding(false);
    h.setCurrentDraft(structuredClone(h.draftMap.get("thread-a")));
    h.runner.syncView();
    assert.equal(h.runner.getViewState().status, "loading", "切回仍在优化中的会话 A 应继续显示 loading");
    respA.resolve({ status: "completed", requestId: "req-a2", text: "A 前景优化结果" });
    await taskA;
    assert.equal(h.getCurrentDraft().text, "A 前景优化结果", "切回后完成后必须正常替换前景编辑器");
    assert.equal(h.runner.getViewState().status, "applied");
    h.runner.dispose();
  }

  // 3) 会话 A 与会话 B 并发发起优化互不干扰
  {
    const h = makeRunnerHarness();
    const pendingByInput = new Map();
    h.setRespond(params => {
      const d = createDeferredBox();
      pendingByInput.set(params.input, d);
      return d.promise;
    });
    h.setCurrentDraft({ text: "原文 A", skills: [], fileMentions: [], inlineQuotes: [] });
    const taskA = h.runner.trigger();
    h.switchScope("thread-b");
    h.setCurrentDraft({ text: "原文 B", skills: [], fileMentions: [], inlineQuotes: [] });
    const taskB = h.runner.trigger();
    assert.equal(h.runner.getViewState().status, "loading");

    pendingByInput.get("原文 A").resolve({ status: "completed", requestId: "req-ca", text: "优化 A" });
    await taskA;
    assert.equal(h.draftMap.get("thread-a")?.text, "优化 A");
    assert.equal(h.getCurrentDraft().text, "原文 B", "A 完成不得影响正在优化中的 B");
    assert.equal(h.runner.getViewState().status, "loading");

    pendingByInput.get("原文 B").resolve({ status: "completed", requestId: "req-cb", text: "优化 B" });
    await taskB;
    assert.equal(h.getCurrentDraft().text, "优化 B");
    assert.equal(h.runner.getViewState().status, "applied");
    h.runner.dispose();
  }

  // 4) 排队消息编辑中触发优化 -> 切走 -> 后台写回 queuedEdit 并落盘，不覆盖普通草稿
  {
    const h = makeRunnerHarness();
    const edit = {
      threadId: "thread-q",
      editId: "qedit-1",
      state: "editing",
      text: "排队原稿",
      skills: [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 4 }],
      fileMentions: [],
      inlineQuotes: [],
    };
    h.queuedEdits.set("thread-q", edit);
    h.draftMap.set("thread-q", { text: "普通草稿不应被覆盖", skills: [], fileMentions: [], inlineQuotes: [] });
    h.setActiveScopeRaw("thread-q");
    h.setQueuedEditId("qedit-1");
    h.setCurrentDraft({ text: "排队原稿", skills: [...edit.skills], fileMentions: [], inlineQuotes: [] });
    const respQ = createDeferredBox();
    h.setRespond(() => respQ.promise);
    const taskQ = h.runner.trigger();

    h.switchScope("thread-other", { remember: false, nextQueuedEditId: null });
    h.setCurrentDraft({ text: "其他会话草稿", skills: [], fileMentions: [], inlineQuotes: [] });

    respQ.resolve({ status: "completed", requestId: "req-q", text: "优化后的排队消息" });
    await taskQ;
    assert.equal(h.queuedEdits.get("thread-q")?.text, "优化后的排队消息", "排队编辑优化完成后应写回对应 queuedEdit 记录");
    assert.equal(h.draftMap.get("thread-q")?.text, "普通草稿不应被覆盖", "排队编辑优化不得覆盖普通草稿");
    assert.equal(h.getCurrentDraft().text, "其他会话草稿");
    assert.equal(
      h.queuedPersistCalls.includes("session") && h.queuedPersistCalls.includes("idb:qedit-1"),
      true,
      "后台排队编辑更新后应持久化到 sessionStorage 与 IndexedDB",
    );
    h.runner.dispose();
  }

  // 5) 删除后台会话取消在途优化并通知服务端；切换授权仅本地丢弃不发取消请求
  {
    const h = makeRunnerHarness();
    h.setActiveScopeRaw("thread-del");
    h.setCurrentDraft({ text: "待删会话草稿", skills: [], fileMentions: [], inlineQuotes: [] });
    const respDel = createDeferredBox();
    h.setRespond(() => respDel.promise);
    const taskDel = h.runner.trigger();
    h.switchScope("thread-keep");

    const canceled = stateMod.cancelPromptOptimizationsForThread("thread-del", { notifyServer: true });
    assert.equal(canceled, 1);
    assert.equal(h.cancelServerCalls.length, 1, "删除后台会话应主动取消该会话的在途优化并通知服务端");
    respDel.resolve({ status: "completed", requestId: "req-del", text: "不应写回" });
    await taskDel;
    assert.equal(h.draftMap.get("thread-del")?.text, "待删会话草稿", "取消后的迟到结果不得写回");

    h.setActiveScopeRaw("thread-auth");
    h.setCurrentDraft({ text: "旧授权草稿", skills: [], fileMentions: [], inlineQuotes: [] });
    const respAuth = createDeferredBox();
    h.setRespond(() => respAuth.promise);
    const taskAuth = h.runner.trigger();
    const callsBefore = h.cancelServerCalls.length;
    stateMod.clearPromptOptimizations({ notifyServer: false });
    assert.equal(h.cancelServerCalls.length, callsBefore, "切换授权清理不得携带新凭据发送 cancelPromptOptimize");
    respAuth.resolve({ status: "completed", requestId: "req-auth", text: "旧授权结果" });
    await taskAuth;
    assert.equal(h.getCurrentDraft().text, "旧授权草稿");

    // 验证 ComposerController.cancelPromptOptimizationsForThread 同步清理 promptOptimizationState 注册表
    const key = stateMod.promptOptimizationScopeKey("s1", "thread-cc", null);
    stateMod.promptOptimizations.set(key, { scopeKey: key, ownerScope: "s1", draftKey: "thread-cc", queuedEditId: null, state: "optimized" });
    const cc = composerMod.createComposerController({
      transport: { request: async () => ({}), requestJson: async () => ({}), nextIdempotencyKey: () => "k-cc" },
    });
    assert.equal(cc.cancelPromptOptimizationsForThread("thread-cc") >= 1, true, "ComposerController 删会话须联动清理 promptOptimizationState 注册表");
    assert.equal(stateMod.promptOptimizations.has(key), false);
    cc.dispose();
    h.runner.dispose();

    const auxAst = parseTsxAst("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const runnerCall = findCalls(auxAst, c => getMemberPath(c.callee) === "createPromptOptimizationRunner")[0];
    assert.ok(runnerCall?.arguments[0]?.type === "ObjectExpression", "应能定位 createPromptOptimizationRunner 调用参数");
    const applyProp = getObjProp(runnerCall.arguments[0], "applyActiveDraft");
    assert.ok(applyProp, "createPromptOptimizationRunner 须配置 applyActiveDraft");
    let updatesContextRef = false;
    walkAst(applyProp.value, n => {
      if (n.type === "AssignmentExpression" && getMemberPath(n.left) === "promptOptContextRef.current") updatesContextRef = true;
    });
    assert.ok(updatesContextRef, "LP-0507：applyActiveDraft 必须同步刷新 promptOptContextRef.current.draft 以免 notifyHosts 同帧将 optimized 重置为 idle");
    const rebindingProp = getObjProp(runnerCall.arguments[0], "isRebinding");
    assert.ok(
      rebindingProp && astNodeText(auxAst, rebindingProp.value).includes("promptOptContextRef.current.isDraftRebinding"),
      "LP-0507：createPromptOptimizationRunner 须接入 isDraftRebinding 防止切会话异步加载草稿期间用旧稿签名误清目标优化态",
    );
  }
});

test("提示词优化跨会话回归：切到只读会话不中断原优化、斜杠命令落盘去除命令文本、原会话只读/待确认回执/设备只读仍拦截", async () => {
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts");
  const createDeferred = () => {
    let resolve;
    const promise = new Promise(r => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const makeHarness = opts => {
    const bgDrafts = new Map(Object.entries(opts.bgDrafts ?? {}));
    const cancelled = [];
    const notices = [];
    const deferred = createDeferred();
    let activeKey = opts.initialKey;
    let activeDraft = { text: opts.initialText, skills: [], fileMentions: [], inlineQuotes: [] };
    let paneReadOnly = false;
    let deviceReadOnly = false;
    let threadReadOnlyMap = new Set();
    let pendingReceiptSet = new Set();
    const runner = stateMod.createPromptOptimizationRunner({
      getOwnerScope: () => "scope-opt-switch",
      getDeviceId: () => "dev-opt-1",
      getActiveDraftKey: () => activeKey,
      getActiveQueuedEditId: () => null,
      canOptimize: () => !paneReadOnly && !deviceReadOnly,
      canOptimizeBackground: () => !deviceReadOnly,
      isThreadReadOnly: tid => threadReadOnlyMap.has(tid),
      hasPendingReceiptForThread: tid => pendingReceiptSet.has(tid),
      getActiveDraft: () => (opts.getActiveDraftOverride ? opts.getActiveDraftOverride(activeDraft) : activeDraft),
      applyActiveDraft: next => {
        activeDraft = next;
      },
      persistActiveDraft: async snapshot => {
        // 模拟 useWorkspaceRootAux：若实现未传 activeDraft 快照，则会把含 /optimize 的旧草稿落盘导致后台失配
        bgDrafts.set(activeKey, { ...(snapshot ?? activeDraft) });
      },
      loadBackgroundDraft: async key => bgDrafts.get(key) ?? null,
      saveBackgroundDraft: async (key, next) => {
        bgDrafts.set(key, next);
      },
      optimizePrompt: () => deferred.promise,
      cancelPromptOptimization: async reqId => {
        cancelled.push(reqId);
      },
      onModelRequired: () => {},
      showNotice: msg => notices.push(msg),
    });
    return {
      runner,
      bgDrafts,
      cancelled,
      notices,
      deferred,
      switchTo: (key, draft, readOnly = false) => {
        activeKey = key;
        activeDraft = draft;
        paneReadOnly = readOnly;
      },
      setDeviceReadOnly: v => {
        deviceReadOnly = v;
      },
      markThreadReadOnly: tid => threadReadOnlyMap.add(tid),
      markPendingReceipt: tid => pendingReceiptSet.add(tid),
    };
  };

  // 1) 可写会话 A 发起优化 -> 切到只读会话 B（子智能体/外部占用/缺失）-> A 仍完成并写回草稿、保留撤销态
  {
    const h = makeHarness({ initialKey: "t-write", initialText: "原始提示词" });
    const p = h.runner.trigger();
    await Promise.resolve();
    h.switchTo("t-readonly", { text: "", skills: [], fileMentions: [], inlineQuotes: [] }, true);
    h.deferred.resolve({ status: "completed", requestId: "req-ro-b", text: "优化后的提示词" });
    await p;
    assert.equal(h.bgDrafts.get("t-write")?.text, "优化后的提示词", "切到只读会话 B 不得取消可写会话 A 的在途优化");
    assert.deepEqual(h.cancelled, []);
    const keyA = stateMod.promptOptimizationScopeKey("scope-opt-switch", "t-write", null);
    assert.equal(stateMod.promptOptimizations.get(keyA)?.state, "optimized");
    stateMod.promptOptimizations.delete(keyA);
    h.runner.dispose();
  }

  // 2) 设备整体只读时仍取消，原会话自身变只读或有待确认回执时不覆写原草稿
  for (const mode of ["deviceReadOnly", "originReadOnly", "originPending"]) {
    const h = makeHarness({ initialKey: "t-guard", initialText: "保护测试原文" });
    const p = h.runner.trigger();
    await Promise.resolve();
    h.switchTo("t-other", { text: "", skills: [], fileMentions: [], inlineQuotes: [] }, false);
    if (mode === "deviceReadOnly") h.setDeviceReadOnly(true);
    if (mode === "originReadOnly") h.markThreadReadOnly("t-guard");
    if (mode === "originPending") h.markPendingReceipt("t-guard");
    h.deferred.resolve({ status: "completed", requestId: `req-${mode}`, text: "不应写入的结果" });
    await p;
    assert.equal(h.bgDrafts.get("t-guard")?.text, "保护测试原文", `${mode} 下不得覆写原会话草稿`);
    assert.equal(h.cancelled.length, 1, `${mode} 下应取消在途优化`);
    h.runner.dispose();
  }

  // 3) `/` 斜杠命令触发时 persistActiveDraft 须落盘移除命令后的快照，立即切走仍可匹配写回
  {
    let consumed = false;
    let syncedSlashDraft = null;
    const h = makeHarness({
      initialKey: "t-slash",
      initialText: "帮我重构这个函数 /optimize",
      getActiveDraftOverride: fallback => {
        if (!consumed) {
          consumed = true;
          syncedSlashDraft = { text: "帮我重构这个函数 ", skills: [], fileMentions: [], inlineQuotes: [] };
          return syncedSlashDraft;
        }
        return syncedSlashDraft ?? fallback;
      },
    });
    const p = h.runner.trigger();
    await Promise.resolve();
    assert.equal(h.bgDrafts.get("t-slash")?.text, "帮我重构这个函数 ", "触发前落盘草稿须已去除 /optimize 命令文本");
    h.switchTo("t-next", { text: "", skills: [], fileMentions: [], inlineQuotes: [] }, false);
    h.deferred.resolve({ status: "completed", requestId: "req-slash", text: "请重构这个函数并保留行为" });
    await p;
    assert.equal(h.bgDrafts.get("t-slash")?.text, "请重构这个函数并保留行为", "斜杠命令触发后立刻切走仍须成功替换原会话草稿");
    const keySlash = stateMod.promptOptimizationScopeKey("scope-opt-switch", "t-slash", null);
    stateMod.promptOptimizations.delete(keySlash);
    h.runner.dispose();
  }

  // 4) 核对主/侧边接线：区分设备级只读、落盘移除 /query 同步更新 ref、原会话删/只读/待确认回执保护均已接入
  {
    const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
    assert.match(auxSrc, /canOptimizeBackground:\s*\(\)\s*=>/, "useWorkspaceRootAux 须接入 canOptimizeBackground");
    assert.match(
      auxSrc,
      /slashTextOverride !== null[\s\S]{0,160}promptOptContextRef\.current\s*=/,
      "消费 slashTextOverride 时须同步刷新 promptOptContextRef.current",
    );
    assert.match(auxSrc, /persistActiveDraft:\s*async\s+activeDraft\s*=>/, "persistActiveDraft 须使用 activeDraft 快照落盘");
    const sideHooksSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewHooks.tsx"), "utf8");
    assert.match(sideHooksSrc, /deviceReadOnly:\s*authState\.readOnly/, "侧边会话优化上下文须区分 deviceReadOnly");
    assert.match(sideHooksSrc, /hasPendingReceiptForThread:/, "侧边会话优化上下文须接入 hasPendingReceiptForThread");
  }
});

test("[LP-0508] 提示词优化运行期切换只读保持弹窗打开、禁用控件与保存/恢复默认并展示/清除只读状态文案", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");

  assert.equal(auxMod.PROMPT_OPTIMIZATION_READ_ONLY_STATUS, "当前设备为只读模式，无法保存修改。");
  // 源码不变量：ContainerDialog 不能因 state.readOnly !== true 被直接条件卸载
  assert.equal(
    /canOpenSettings\s*=\s*[\s\S]*?state\.readOnly\s*!==\s*true[\s\S]*?\{canOpenSettings\s*\?\s*\(\s*<ContainerDialog/.test(auxBarsSrc),
    false,
    "运行期切换只读时不得通过 canOpenSettings 卸载关闭提示词优化设置弹窗",
  );

  let readOnly = false;
  const shared = createSharedSettingsStub({ revision: 1 });
  const engine = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => readOnly,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({
      models: [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
      defaultModel: "gpt-6-luna",
      allowUltra: true,
    }),
    showNotice: () => {},
  });
  await engine.open();
  readOnly = true;
  engine.setReadOnly(true);
  assert.equal(engine.getState().open, true);
  assert.equal(engine.getState().controlsDisabled, true);
  assert.equal(engine.getState().canSave, false);
  assert.equal(engine.getState().canResetDefault, false);
  assert.equal(engine.getState().statusText, "当前设备为只读模式，无法保存修改。");
  assert.equal(engine.getState().statusIsError, true);

  // 只读状态下调用保存必须阻断且保持只读文案
  await engine.save();
  assert.equal(shared.saves.length, 0);
  assert.equal(engine.getState().statusText, "当前设备为只读模式，无法保存修改。");

  readOnly = false;
  engine.setReadOnly(false);
  assert.equal(engine.getState().controlsDisabled, false);
  assert.equal(engine.getState().canResetDefault, true);
  assert.equal(engine.getState().statusText, "");
  engine.close();

  // LP-0508：ConversationPane 与 ConversationDockStage 对非 subagent 只读面板不得卸载停靠区与提示词优化弹窗
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.doesNotMatch(
    paneSrc,
    /!pane\.capabilities\.readOnly && \(pane\.capabilities\.canApprove \|\| pane\.capabilities\.canSend\)/,
    "LP-0508：非 subagent 只读面板不得卸载 ConversationDockStage，防止运行期切换只读时销毁提示词优化设置弹窗",
  );
});

test("[LP-0509] 提示词优化右键打开门控提示、弹窗防误触关闭与底栏状态区/无障碍标签完整恢复", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");

  // 1) 右键打开时只读与服务端不支持分别给出明确 notice
  const shared = createSharedSettingsStub();
  const noticesRo = [];
  const engineRo = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => true,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({ models: [], defaultModel: "", allowUltra: true }),
    showNotice: (msg, isErr) => noticesRo.push({ msg, isErr: Boolean(isErr) }),
  });
  await engineRo.open();
  assert.equal(engineRo.getState().open, false);
  assert.deepEqual(noticesRo, [{ msg: "当前设备为只读模式", isErr: false }]);

  const noticesUnsupported = [];
  const engineUnsupported = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => false,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({ models: [], defaultModel: "", allowUltra: true }),
    showNotice: (msg, isErr) => noticesUnsupported.push({ msg, isErr: Boolean(isErr) }),
  });
  await engineUnsupported.open();
  assert.equal(engineUnsupported.getState().open, false);
  assert.deepEqual(noticesUnsupported, [{ msg: "当前服务尚不支持提示词优化设置，请更新服务后再试", isErr: true }]);

  // LP-0509：ContainerDialog 支持 closeDisabled 且 ComposerAuxBars 传入 closeDisabled={dialog.saving}，只读时允许右键按钮外层容器弹出只读提示
  const dialogSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Dialog.tsx"), "utf8");
  assert.match(dialogSrc, /closeDisabled\?: boolean/, "LP-0509：ContainerDialog 须支持 closeDisabled 属性禁用关闭按钮");
  assert.match(auxBarsSrc, /closeDisabled=\{dialog\.saving\}/, "LP-0509：保存请求在途时须将关闭按钮置为禁用（closeDisabled={dialog.saving}）");

  // 2) ContainerDialog 必须防误触关闭、配置 closeLabel、包含底栏 status 区与按钮 aria-label
  assert.equal(/closeOnBackdropClick=\{false\}/.test(auxBarsSrc), true, "表单类弹窗必须显式禁用点击遮罩关闭（DESIGN.md 第 87 条）");
  assert.equal(/closeLabel="关闭提示词优化设置"/.test(auxBarsSrc), true, '关闭按钮必须配置 closeLabel="关闭提示词优化设置"');
  assert.equal(/role="status"/.test(auxBarsSrc), true, '底栏左侧必须包含 role="status" 状态区');
  assert.equal(/aria-label="重新读取提示词优化设置"/.test(auxBarsSrc), true, '重新读取按钮必须带 aria-label="重新读取提示词优化设置"');
  assert.equal(/aria-label="取消修改"/.test(auxBarsSrc), true, '取消按钮必须带 aria-label="取消修改"');
  assert.equal(/aria-label="保存提示词优化设置"/.test(auxBarsSrc), true, '保存按钮必须带 aria-label="保存提示词优化设置"');
});

test("[LP-0511] 提示词优化模型不可用/失败反馈、epoch 变化/冲突重读、表单校验、无改动漂移检测与 409 保存失败恢复", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  // 1) 实例不可用：显示「暂无可用模型」、思考深度中等、底栏红字提示
  const unavailableInstances = [{ id: "codex:local", backend: "codex", label: "Codex", ready: false, disabled: true }];
  const shared1 = createSharedSettingsStub({ revision: 2 });
  const engUnavail = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared1.bridge,
    getInstances: () => unavailableInstances,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({ models: [], defaultModel: "", allowUltra: true }),
    showNotice: () => {},
  });
  await engUnavail.open();
  assert.equal(engUnavail.getState().modelSelection.options[0]?.label, "暂无可用模型");
  assert.equal(engUnavail.getState().effortSelection.value, "medium");
  assert.equal(engUnavail.getState().statusText, "所选实例暂不可用，请重新选择 Codex 或 Claude 实例。");
  assert.equal(engUnavail.getState().statusIsError, true);
  engUnavail.close();

  // 2) 无缓存读取模型失败：展示默认兜底文案「无法读取所选实例的模型列表」
  const engModelFail = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared1.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => {
      throw new Error("");
    },
    showNotice: () => {},
  });
  await engModelFail.open();
  assert.equal(engModelFail.getState().statusText, "无法读取所选实例的模型列表");
  assert.equal(engModelFail.getState().modelSelection.options[0]?.label, "选择模型或输入名称");
  engModelFail.close();

  // 3) 表单校验全分支：空模板、空模型、超 20000 字
  assert.equal(typeof auxMod.validatePromptOptimizationDraft, "function");
  assert.deepEqual(
    auxMod.validatePromptOptimizationDraft({
      selectedInstanceReady: false,
      model: "gpt-6-luna",
      reasoningEffort: "medium",
      prompts: LP_PROMPT_OPT_DEFAULTS.prompts,
    }),
    { ok: false, error: "所选实例暂不可用，请重新选择 Codex 或 Claude 实例。" },
  );
  assert.deepEqual(
    auxMod.validatePromptOptimizationDraft({
      selectedInstanceReady: true,
      model: "gpt-6-luna",
      reasoningEffort: "medium",
      prompts: { concise: "   ", structured: "s", coding: "k" },
    }),
    { ok: false, error: "各风格系统提示词不能为空" },
  );
  assert.deepEqual(
    auxMod.validatePromptOptimizationDraft({
      selectedInstanceReady: true,
      model: "   ",
      reasoningEffort: "medium",
      prompts: LP_PROMPT_OPT_DEFAULTS.prompts,
    }),
    { ok: false, error: "请选择模型或输入模型名称" },
  );
  assert.deepEqual(
    auxMod.validatePromptOptimizationDraft({
      selectedInstanceReady: true,
      model: "gpt-6-luna",
      reasoningEffort: "medium",
      prompts: { concise: "字".repeat(20001), structured: "s", coding: "k" },
    }),
    { ok: false, error: "请检查思考深度及模板长度（最多 20000 字）" },
  );

  // 4) 跨端冲突、epoch 变化、重读失败、无改动漂移、保存回执空快照与 409 失败保留修改
  const shared = createSharedSettingsStub({
    revision: 4,
    epoch: "ep-1",
    settings: {
      promptOptimization: {
        instanceId: "codex:local",
        model: "gpt-6-luna",
        reasoningEffort: "medium",
        style: "concise",
        includeRecentContext: false,
        prompts: { ...LP_PROMPT_OPT_DEFAULTS.prompts },
      },
    },
  });
  const notices = [];
  const engine = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: shared.bridge,
    getInstances: () => LP_PROMPT_OPT_INSTANCES,
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({ defaults: LP_PROMPT_OPT_DEFAULTS }),
    readCachedModels: async () => null,
    fetchModelsFromServer: async () => ({
      models: [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
      defaultModel: "gpt-6-luna",
      allowUltra: true,
    }),
    showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });

  await engine.open();
  // 本地脏改后远端修改：提示冲突并点亮重新读取
  engine.setPromptText("草稿改动");
  shared.state.settings.promptOptimization = { ...shared.state.settings.promptOptimization, model: "gpt-6-other" };
  shared.emit({ preferences: true });
  assert.equal(engine.getState().needsReload, true);
  assert.equal(engine.getState().statusText, "其他客户端已修改提示词优化设置，当前未保存内容已保留；保存时将核对冲突，也可点击“重新读取”。");

  // 点击重新读取失败不吞错
  shared.setRefreshImpl(async () => {
    throw new Error("");
  });
  await engine.requestReload();
  await engine.confirmReload();
  assert.equal(engine.getState().needsReload, true);
  assert.equal(engine.getState().statusText, "重新读取共享设置失败，请重试。");

  // 恢复原值无 patch 但远端已漂移：阻断保存并提示
  engine.setPromptText(LP_PROMPT_OPT_DEFAULTS.prompts.concise);
  await engine.save();
  assert.equal(engine.getState().needsReload, true);
  assert.equal(engine.getState().statusText, "设置已在其他客户端更新，请点击“重新读取”核对后再修改。");

  // 服务重连 epoch 变化：提示重新读取
  shared.state.epoch = "ep-2";
  shared.emit({ preferences: true });
  assert.equal(engine.getState().needsReload, true);
  assert.equal(engine.getState().statusText, "服务已重新连接，请点击“重新读取”核对最新设置。");

  // 刷新成功后测试保存 409 失败与保存回执空快照
  shared.setRefreshImpl(async () => shared.state);
  await engine.requestReload();
  await engine.confirmReload();
  engine.setPromptText("409待保留草稿");
  shared.setSaveImpl(async () => {
    const err = Object.assign(new Error(""), { code: 409 });
    throw err;
  });
  await engine.save();
  assert.equal(engine.getState().open, true, "保存失败必须保留弹窗");
  assert.equal(engine.getState().activeSystemPrompt, "409待保留草稿", "保存失败必须保留用户修改内容");
  assert.equal(engine.getState().needsReload, true, "409 冲突必须点亮重新读取");
  assert.equal(engine.getState().statusText, "保存失败，修改内容已保留");

  // 保存返回空快照：提示保存结果未确认
  shared.setSaveImpl(async () => null);
  await engine.save();
  assert.equal(engine.getState().open, true);
  assert.equal(engine.getState().needsReload, true);
  assert.equal(engine.getState().statusText, "服务已重新连接，保存结果未确认，请点击“重新读取”核对最新设置。");

  // 正常保存成功：关闭弹窗并展示「提示词优化设置已保存」
  shared.setSaveImpl(async () => structuredClone(shared.state));
  await engine.save();
  assert.equal(engine.getState().open, false);
  assert.deepEqual(notices.at(-1), { msg: "提示词优化设置已保存", isErr: false });
});

/* ---------- LPK-composer-aux-01 逻辑对齐回归（LP-0099 / LP-0100 / LP-0109 / LP-0500 / LP-0505 / LP-0537 / LP-0538 / LP-0539） ---------- */

function createAbortableCatalogTransport(responder) {
  const requests = [];
  const transport = {
    requestJson: async (path, body, opts = {}) => {
      const box = createDeferredBox();
      const entry = { path, body: { ...(body ?? {}) }, opts, aborted: false, deferred: box };
      opts?.signal?.addEventListener?.("abort", () => {
        entry.aborted = true;
        box.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
      requests.push(entry);
      if (typeof responder === "function") {
        const custom = responder(entry, requests);
        if (custom !== undefined) return await custom;
      }
      return await box.promise;
    },
  };
  return { requests, transport };
}

// 搬自 09-claude-codex-history-models.case.mjs:5108,5182,5226,5261,5385,5494,5527,5543,5727,5751,5763,5807,5828,5846,5860
test("[LP-0099] 模型目录隔离、历史补读合并、防切会话错探、失败留旧目录重试、模型搜索三档策略、Claude 别名与确认态及回执释放", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const uiMod = await server.ssrLoadModule("@elves/ui");

  // 1) C2-0822：新建切换 Codex -> Claude，迟到 Codex 模型不覆盖 Claude，第 2 次读取携带 backend="claude" 与 projectId="shared-project"
  let clock = 1_700_000_000_000;
  const switchMock = createAbortableCatalogTransport();
  const switchCat = createComposerCatalogController({ transport: switchMock.transport, now: () => clock });
  const codexReq = switchCat.loadModels({ backend: "codex", instanceId: "codex:local", projectId: "shared-project", forceReload: true });
  const claudeReq = switchCat.loadModels({ backend: "claude", instanceId: "claude:wsl:test", projectId: "shared-project", forceReload: true });
  assert.equal(switchMock.requests[1].body.backend, "claude");
  assert.equal(switchMock.requests[1].body.projectId, "shared-project");
  switchMock.requests[1].deferred.resolve({ data: [{ model: "haiku" }], defaultModel: "haiku" });
  const claudeSnap = await claudeReq;
  switchMock.requests[0].deferred.resolve({ data: [{ model: "codex-model" }], defaultModel: "codex-model" });
  await codexReq;
  assert.equal(claudeSnap.models[0].model, "haiku");
  assert.equal(claudeSnap.defaultModel, "haiku");
  const claudeCached = await switchCat.loadModels({ backend: "claude", instanceId: "claude:wsl:test", projectId: "shared-project" });
  assert.equal(claudeCached.models[0].model, "haiku");
  assert.equal(claudeCached.defaultModel, "haiku");

  // 2) C2-0823：模型搜索共用三档策略，隐藏模型与思考深度不计数且关闭后重新判断
  const entries10 = Array.from({ length: 10 }, (_, index) => ({
    id: `model-${index}`,
    model: `model-${index}`,
    displayName: `模型 ${index}`,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map(reasoningEffort => ({ reasoningEffort })),
    hidden: index >= 8,
  }));
  const countVisible = list => list.filter(m => m.hidden !== true).length;
  assert.equal(uiMod.shouldShowMenuSearch("auto", countVisible(entries10), false), false, "只计算 8 个可见模型，不加隐藏模型或思考深度");
  entries10[8].hidden = false;
  assert.equal(uiMod.shouldShowMenuSearch("auto", countVisible(entries10), false), true, "9 个可见模型时展示搜索框");
  assert.equal(uiMod.shouldShowMenuSearch("auto", 1, true), true, "过滤后及同次展开缩小目录仍锁存保留搜索框");
  assert.equal(uiMod.shouldShowMenuSearch("auto", 1, false), false, "关闭重开后重新判断并隐藏搜索框");
  assert.equal(uiMod.shouldShowMenuSearch("on", 0, false), true, "强制 on 即使空目录也展示搜索框");
  assert.equal(uiMod.shouldShowMenuSearch("off", 20, true), false, "强制 off 隐藏搜索框");

  // 3) C2-0824/0826/0831/0835/0836/0837/0840/0841：Claude 确认期状态机、别名精确优先、Codex 不扩展别名与回执定向释放
  assert.equal(typeof auxMod.resolveClaudePendingSetting, "function", "LP-0099 必须导出 resolveClaudePendingSetting");
  assert.equal(typeof auxMod.resolveComposerModelSelection, "function", "LP-0099 必须导出 resolveComposerModelSelection");
  assert.equal(typeof auxMod.clearSubmittedModelChoice, "function", "LP-0099 必须导出 clearSubmittedModelChoice");

  const claudeAliasModels = [
    {
      id: "opus",
      model: "opus",
      resolvedModel: "claude-opus-5-5",
      equivalentModels: ["claude-opus-5-5-alias"],
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })),
    },
    {
      id: "sonnet",
      model: "sonnet",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["low", "medium", "high"].map(reasoningEffort => ({ reasoningEffort })),
    },
    { id: "haiku", model: "haiku", supportedReasoningEfforts: [] },
  ];

  // C2-0836：Claude 确认期间展示待切换选择，拒绝后恢复原模型，迟到 applied 不覆盖用户新草稿
  const threadConfirming = {
    id: "claude-t1",
    backend: "claude",
    model: "sonnet",
    nativeSettings: { changes: { model: { id: "switch", requested: "opus", previous: "sonnet", state: "confirmation" } } },
  };
  assert.equal(auxMod.resolveClaudePendingSetting(threadConfirming, "model")?.state, "confirmation");
  assert.equal(
    auxMod.resolveComposerModelSelection({ backend: "claude", creating: false, thread: threadConfirming, models: claudeAliasModels }).modelId,
    "opus",
  );
  threadConfirming.nativeSettings.changes.model.state = "rejected";
  assert.equal(
    auxMod.resolveComposerModelSelection({ backend: "claude", creating: false, thread: threadConfirming, models: claudeAliasModels }).modelId,
    "sonnet",
  );
  threadConfirming.nativeSettings.changes.model.state = "applied";
  threadConfirming.model = "opus";
  assert.equal(
    auxMod.resolveComposerModelSelection({
      backend: "claude",
      creating: false,
      thread: threadConfirming,
      models: claudeAliasModels,
      selectedModel: "legacy-haiku",
    }).modelId,
    "legacy-haiku",
    "迟到的原生结果不能覆盖新草稿选择",
  );

  // C2-0835 / C2-0840 / C2-0841：精确匹配优先于别名、未知不猜测、Codex 不扩展别名、新建记住完整 ID 复用别名目录
  const withExact = [...claudeAliasModels, { id: "claude-opus-5-5", model: "claude-opus-5-5", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }];
  assert.equal(
    auxMod.resolveComposerModelSelection({
      backend: "claude",
      creating: false,
      thread: { id: "t-exact", model: "claude-opus-5-5" },
      models: withExact,
    }).model?.id,
    "claude-opus-5-5",
  );
  assert.equal(
    auxMod.resolveComposerModelSelection({
      backend: "claude",
      creating: false,
      thread: { id: "t-unknown", model: "claude-opus-unreported" },
      models: claudeAliasModels,
    }).model,
    null,
  );
  assert.equal(
    auxMod.resolveComposerModelSelection({
      backend: "codex",
      creating: false,
      thread: { id: "t-codex", model: "claude-opus-5-5" },
      models: claudeAliasModels,
    }).model,
    null,
    "Codex 不扩展 Claude 别名规则",
  );
  const rememberedAlias = auxMod.resolveComposerModelSelection({
    backend: "claude",
    creating: true,
    models: claudeAliasModels,
    modelDefaults: { model: "opus", reasoningEffort: "high" },
    rememberedNewChat: { model: "claude-opus-5-5" },
  });
  assert.equal(rememberedAlias.model?.id, "opus");
  assert.equal(rememberedAlias.effort, "high");

  // C2-0824 / C2-0826：Claude 新建记住 Max、已有会话改低档不覆盖新建偏好、原生目录移除 Max/High 后回退到合法档位和模型
  const solModels = [
    {
      id: "gpt-6.1-sol",
      model: "gpt-6.1-sol",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "max" }],
    },
    { id: "haiku", model: "haiku", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
  ];
  const newSol = auxMod.resolveComposerModelSelection({
    backend: "claude",
    creating: true,
    models: solModels,
    modelDefaults: { model: "gpt-6.1-sol", reasoningEffort: "high" },
    rememberedNewChat: { model: "gpt-6.1-sol", reasoningEffort: "max" },
  });
  assert.equal(newSol.modelId, "gpt-6.1-sol");
  assert.equal(newSol.effort, "max");
  const degradedModels = [
    { id: "gpt-6.1-sol", model: "gpt-6.1-sol", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    solModels[1],
  ];
  assert.equal(
    auxMod.resolveComposerModelSelection({
      backend: "claude",
      creating: true,
      models: degradedModels,
      modelDefaults: { model: "gpt-6.1-sol", reasoningEffort: "high" },
      rememberedNewChat: { model: "gpt-6.1-sol", reasoningEffort: "max" },
    }).effort,
    "low",
    "已失效的 Max 及原生旧默认 High 均不能继续发送",
  );
  const removedSol = auxMod.resolveComposerModelSelection({
    backend: "claude",
    creating: true,
    models: [solModels[1]],
    modelDefaults: { model: "haiku", reasoningEffort: "low" },
    rememberedNewChat: { model: "gpt-6.1-sol", reasoningEffort: "max" },
  });
  assert.equal(removedSol.modelId, "haiku");
  assert.equal(removedSol.effort, "low");

  // C2-0831：Codex 切模型保留仍受支持深度，目标不支持时才用默认值
  const codexModels = [
    {
      id: "gpt-second",
      model: "gpt-second",
      defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
    },
    { id: "gpt-small", model: "gpt-small", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
  ];
  assert.equal(auxMod.pickEffortOnModelSwitch(codexModels[0], "high", true), "high");
  assert.equal(auxMod.pickEffortOnModelSwitch(codexModels[1], "high", true), "low");

  // C2-0837：Claude 发送回执释放已提交模型草稿，迟到回执不清除后来选择
  assert.deepEqual(
    auxMod.clearSubmittedModelChoice({ selectedModel: "opus", selectedEffort: "max", modelChoiceVersion: 3 }, { version: 3, model: "opus", effort: "max" }),
    { selectedModel: "", selectedEffort: "", modelChoiceVersion: 3 },
  );
  assert.deepEqual(
    auxMod.clearSubmittedModelChoice({ selectedModel: "opus", selectedEffort: "high", modelChoiceVersion: 4 }, { version: 3, model: "opus", effort: "max" }),
    { selectedModel: "opus", selectedEffort: "high", modelChoiceVersion: 4 },
    "即使重新选择相同模型，旧回执也不能清掉新等级",
  );

  // 4) C2-0842..0846：历史当前模型不入共用目录、点击补读合并、切会话防错探、失败留旧目录重开可重试
  const fullCatalog = {
    data: [
      { model: "history-haiku", supportedReasoningEfforts: [] },
      { model: "fixture-opus", supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
      { model: "fixture-sonnet", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ],
    defaultModel: "fixture-opus",
    defaultReasoningEffort: "",
  };
  const histMock = createAbortableCatalogTransport();
  const histCat = createComposerCatalogController({ transport: histMock.transport, now: () => clock });
  const histRead = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: false });
  assert.equal(histMock.requests[0].body.includeAvailable, false);
  histMock.requests[0].deferred.resolve({ data: [fullCatalog.data[0]], catalogComplete: false, defaultModel: "history-haiku", defaultReasoningEffort: "high" });
  await histRead;
  assert.equal(await histCat.readCachedModelsForInstance("claude:wsl:history", "claude"), null, "单个历史模型不能污染实例的共用目录缓存");

  // 点击菜单在历史读取在途时补读并合并重复请求（C2-0844）
  const hist2 = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: false });
  const open1 = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: true });
  const open2 = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: true });
  assert.equal(histMock.requests.length, 2, "进行中的历史读取时不应并发重复发第 2 次");
  histMock.requests[1].deferred.resolve({ data: [fullCatalog.data[0]], catalogComplete: false });
  await hist2;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(histMock.requests.length, 3, "历史读取结束后应补发 1 次 includeAvailable:true 并合并两次菜单点击");
  assert.equal(histMock.requests[2].body.includeAvailable, true);
  histMock.requests[2].deferred.resolve(fullCatalog);
  const [snap1, snap2] = await Promise.all([open1, open2]);
  assert.equal(snap1.models.length, 3);
  assert.equal(snap2.models.length, 3);

  // 同实例新建与多个历史会话共用完整目录缓存零额外请求（C2-0843）
  const beforeReuse = histMock.requests.length;
  const reuseHist = await histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t2" });
  const reuseNew = await histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", projectId: "another-project" });
  assert.equal(histMock.requests.length, beforeReuse);
  assert.equal(reuseHist.models.length, 3);
  assert.equal(reuseNew.models.length, 3);
  assert.equal(reuseNew.defaultReasoningEffort, "", "历史会话的等级不能污染新建默认值");

  // C2-0845：历史读取期间切会话（调用方 signal 中止）后，旧菜单不替新实例发起能力探测
  const switchOutMock = createAbortableCatalogTransport();
  const switchOutCat = createComposerCatalogController({ transport: switchOutMock.transport, now: () => clock });
  const pendingHist = switchOutCat.loadModels({ backend: "claude", instanceId: "claude:wsl:a", threadId: "t-a", includeAvailable: false });
  const menuAbort = new AbortController();
  const abandonedMenu = switchOutCat.loadModels({
    backend: "claude",
    instanceId: "claude:wsl:a",
    threadId: "t-a",
    includeAvailable: true,
    signal: menuAbort.signal,
  });
  menuAbort.abort();
  switchOutMock.requests[0].deferred.resolve({ data: [fullCatalog.data[0]], catalogComplete: false });
  await Promise.allSettled([pendingHist, abandonedMenu]);
  assert.equal(switchOutMock.requests.length, 1, "切换会话中止旧菜单后不能补发能力探测");

  // C2-0846：读取失败保留旧目录并记录错误，重开菜单重试成功后清空错误
  clock += 58 * 60 * 1000;
  const failReq = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: true });
  await Promise.resolve();
  histMock.requests.at(-1).deferred.reject(new Error("模拟原生模型目录读取失败"));
  await assert.rejects(failReq, /模拟原生模型目录读取失败/);
  assert.equal(histCat.getModelLoadError("claude:wsl:history"), "模拟原生模型目录读取失败");
  const retained = await histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", allowStaleCache: true });
  assert.equal(retained.models[0].model, "history-haiku", "失败后仍保留旧目录");
  const retryReq = histCat.loadModels({ backend: "claude", instanceId: "claude:wsl:history", threadId: "claude-t1", includeAvailable: true });
  await Promise.resolve();
  histMock.requests.at(-1).deferred.resolve(fullCatalog);
  const retried = await retryReq;
  assert.equal(retried.models.length, 3);
  assert.equal(histCat.getModelLoadError("claude:wsl:history"), "");
});

// 搬自 10-workspace-metrics-prosemirror.case.mjs:1725,1969,2116,2431
test("[LP-0100] 会话底栏统计步数在前、本机接收时刻换算不续期、重复同步单请求与 AGY 全未知隐藏关闭旧明细", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const footerMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");

  // 1) C2-0867：单位一致、步数在前、非法字段归一化为 null、source="estimated" 拒绝
  assert.equal(metricsMod.composerMetricsCompact(1_000_000_000), "1B");
  assert.equal(metricsMod.composerMetricsCompact(1_000_000), "1M");
  assert.equal(metricsMod.composerMetricsCompact(12_400), "12.4k");
  assert.equal(metricsMod.composerMetricsCompact(null), "—");
  const baseRaw = (over = {}) => ({
    source: "codex-rollout",
    turnId: "turn-current",
    inputTokens: 800_000,
    outputTokens: 200_000,
    turnTokens: 1_000_000,
    totalTokens: 5_000_000,
    steps: 20,
    tokensPerSecond: 48,
    timedRequests: 20,
    timedOutputTokens: 200_000,
    requestDurationMs: 4_166_667,
    cacheHitRate: 0.968,
    ...over,
  });
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, "20", true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ steps: invalid })).steps, null);
  }
  assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ steps: 0 })).steps, 0);
  assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ cacheHitRate: 0 })).cacheHitRate, 0);
  assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ source: "codex-side" })).source, "codex-side");
  for (const invalid of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5", true]) {
    assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ cacheHitRate: invalid })).cacheHitRate, null);
  }
  assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ source: "estimated" })), null);

  // 2) C2-0873 + C2-0877：重复 sync 不增加读取、background 优先级、本机接收时刻换算且同观察轮询/重读不续期
  let clock = 1_700_000_100_000;
  const requests = [];
  const snapshots = [];
  const timers = new Map();
  let nextTimerId = 1;
  const ctrl = auxMod.createSessionMetricsController({
    now: () => clock,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => timers.delete(id),
    isDocumentHidden: () => false,
    requestMetrics: (payload, opts) => {
      const box = createDeferredBox();
      requests.push({ payload, opts, box });
      return box.promise;
    },
    onSnapshot: value => snapshots.push(value),
  });
  const baseInput = {
    authenticated: true,
    connected: true,
    metricsActive: true,
    capabilities: { sessionMetrics: true },
    creating: false,
    authScope: "scope-1",
    activeBackend: "codex",
    activeInstanceId: "codex:local",
    selectedThreadId: "t-metrics",
    threadMeta: { id: "t-metrics", backend: "codex", instanceId: "codex:local" },
    threadTurns: [{ id: "turn-current", status: "inProgress" }],
    isRunning: true,
    tokenUsageVersion: 1,
  };
  for (let i = 0; i < 10; i++) ctrl.sync(baseInput);
  assert.equal(requests.length, 1, "重复同步/输入不得增加 sessionMetrics 读取");
  assert.equal(requests[0].opts.resourcePriority, "background");
  requests[0].box.resolve({
    ok: true,
    threadId: "t-metrics",
    backend: "codex",
    metrics: baseRaw({ cacheRemainingMs: 3_300_000, cacheExpiresAtMs: 1, cacheObservedAtMs: 200, cacheExpirySource: "request" }),
  });
  await new Promise(r => setImmediate(r));
  const firstSnap = snapshots.at(-1);
  assert.equal(firstSnap.cacheExpiresAtMs, clock + 3_300_000, "以控制器本机接收时刻换算截止时间");
  assert.equal(Object.hasOwn(firstSnap, "cacheRemainingMs"), false);
  const firstExpiry = firstSnap.cacheExpiresAtMs;
  clock += 2_001;
  ctrl.sync(baseInput);
  requests[1].box.resolve({
    ok: true,
    threadId: "t-metrics",
    backend: "codex",
    metrics: baseRaw({ cacheRemainingMs: 3_300_000, cacheObservedAtMs: 200, cacheExpirySource: "request" }),
  });
  await new Promise(r => setImmediate(r));
  assert.equal(snapshots.at(-1).cacheExpiresAtMs, firstExpiry, "同一观察轮询不得续期");
  clock += 3_000;
  assert.equal(metricsMod.normalizeComposerMetrics(snapshots.at(-1)).cacheExpiresAtMs, firstExpiry, "存档重读不得续期");
  clock += 2_001;
  ctrl.sync(baseInput);
  requests[2].box.resolve({
    ok: true,
    threadId: "t-metrics",
    backend: "codex",
    metrics: baseRaw({ cacheRemainingMs: 3_600_000, cacheObservedAtMs: 300, cacheExpirySource: "response" }),
  });
  await new Promise(r => setImmediate(r));
  assert.ok(snapshots.at(-1).cacheExpiresAtMs > firstExpiry, "新的真实缓存观察允许续期");
  for (const remaining of [-1, 86_400_001, Number.NaN, Number.POSITIVE_INFINITY, "300000"]) {
    assert.equal(metricsMod.normalizeComposerMetrics(baseRaw({ cacheRemainingMs: remaining })).cacheExpiresAtMs, null);
  }
  ctrl.dispose();

  // 3) C2-0884：AGY 不完整统计不把尾部小计当总量，全部未知时隐藏底栏并关闭旧明细
  assert.equal(typeof footerMod.isComposerMetricsDisplayable, "function", "LP-0100 必须导出 isComposerMetricsDisplayable");
  const agyAllUnknown = metricsMod.normalizeComposerMetrics({
    source: "antigravity-acp",
    turnId: "turn-current",
    totalIncomplete: true,
    inputTokens: null,
    outputTokens: null,
    turnTokens: null,
    totalTokens: null,
    steps: null,
    tokensPerSecond: null,
  });
  assert.ok(agyAllUnknown, "AGY 全部未知但含 totalIncomplete 时仍生成撤销快照");
  assert.equal(footerMod.isComposerMetricsDisplayable(agyAllUnknown), false, "AGY 全部未知时必须隐藏底栏并关闭旧明细");
  const agyPartial = metricsMod.normalizeComposerMetrics({
    source: "antigravity-acp",
    turnId: "turn-current",
    totalIncomplete: true,
    inputTokens: 90,
    outputTokens: 10,
    cachedInputTokens: 0,
    turnTokens: 100,
    totalTokens: null,
    steps: 1,
    tokensPerSecond: null,
  });
  assert.equal(footerMod.isComposerMetricsDisplayable(agyPartial), true);
  assert.deepEqual(metricsMod.buildComposerMetricsPresentation(agyPartial)?.barParts, ["本轮 1步 100"]);
});

// 原样搬自 19-scroll-install-focus-catalog.case.mjs:3904
test("[LP-0109] OPT-001 回归：强刷升级不吞 forceReload、超 55 分钟发送不阻塞、后台核对失败不污染错误提示，且新建清除历史退避", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  let clock = 1_700_000_000_000;
  let failNextApi = false;
  const opusResp = () => ({
    data: [{ id: "claude-opus-5-5", model: "claude-opus-5-5", displayName: "Opus 5.5" }],
    defaultModel: "claude-opus-5-5",
  });
  const mock = createAbortableCatalogTransport(entry => {
    if (failNextApi) {
      failNextApi = false;
      throw new Error("后台刷新临时失败");
    }
    return entry.deferred.promise;
  });
  const cat = createComposerCatalogController({ transport: mock.transport, now: () => clock });

  // 1) 同上下文非强刷在途时，forceReload:true 立即中止旧请求并发送 forceReload:true，旧调用方跟随替代请求收到完整目录
  const normal = cat.loadModels({ backend: "claude", instanceId: "claude:local", forceReload: false });
  await Promise.resolve();
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].body.forceReload, false);
  const forced = cat.loadModels({ backend: "claude", instanceId: "claude:local", forceReload: true });
  await Promise.resolve();
  assert.equal(mock.requests[0].aborted, true, "强刷应立即中止同上下文的非强刷在途请求");
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[1].body.forceReload, true, "forceReload:true 不得被旧非强刷请求吞掉");
  mock.requests[1].deferred.resolve(opusResp());
  const [normalSnap, forcedSnap] = await Promise.all([normal, forced]);
  assert.equal(normalSnap.models.length, 1, "被同上下文强刷升级中止的旧调用方应跟随替代请求收到目录");
  assert.equal(forcedSnap.models.length, 1);

  // 2) 超 55 分钟（58 分钟，但在 7 天内）带 allowStaleCache:true 立即返回不阻塞，后台静默核对失败不污染错误提示
  clock += 58 * 60 * 1000;
  failNextApi = true;
  const beforeBg = mock.requests.length;
  const fastSnap = await cat.loadModels({ backend: "claude", instanceId: "claude:local", includeAvailable: true, allowStaleCache: true });
  assert.equal(fastSnap.models.length, 1, "超 55 分钟目录带 allowStaleCache 应立即复用不阻塞发送");
  await new Promise(r => setImmediate(r));
  assert.equal(mock.requests.length, beforeBg + 1, "应已在后台触发静默刷新");
  assert.equal(cat.getModelLoadError("claude:local"), "", "已有可用目录时后台刷新失败不得覆盖 modelLoadError");

  // 3) 历史 Claude 会话返回 catalogComplete:false 写入 60s 退避后，清除退避立即补读完整目录且无 threadId
  cat.clearCaches();
  const histReq = cat.loadModels({ backend: "claude", instanceId: "claude:local", threadId: "claude-history-done", includeAvailable: false });
  await Promise.resolve();
  mock.requests.at(-1).deferred.resolve({ data: opusResp().data, catalogComplete: false });
  await histReq;
  assert.equal(typeof cat.clearModelCatalogBackoff, "function", "LP-0109 必须导出 clearModelCatalogBackoff");
  cat.clearModelCatalogBackoff("claude:local");
  const beforeStartNew = mock.requests.length;
  const newChatReq = cat.loadModels({ backend: "claude", instanceId: "claude:local" });
  await Promise.resolve();
  assert.equal(mock.requests.length, beforeStartNew + 1, "clearModelCatalogBackoff 后必须立即补读目录");
  assert.equal(mock.requests.at(-1).body.threadId, undefined);
  mock.requests.at(-1).deferred.resolve(opusResp());
  const newChatSnap = await newChatReq;
  assert.equal(newChatSnap.models.length, 1);

  // 4) 替代请求抛出真实非 AbortError 异常时必须透传给跟随方
  cat.clearCaches();
  const waitingReq = cat.loadModels({ backend: "claude", instanceId: "claude:local", forceReload: false });
  await Promise.resolve();
  failNextApi = true;
  const forcedFail = cat.loadModels({ backend: "claude", instanceId: "claude:local", forceReload: true });
  await assert.rejects(forcedFail, /后台刷新临时失败/);
  await assert.rejects(waitingReq, /后台刷新临时失败/, "替代请求抛出的非 AbortError 异常必须透传给跟随方");
});

test("[LP-0500] remoteFastKey 按 6 维上下文隔离并拦截切会话/重连过时回包，新建态持久化 Fast 偏好", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.buildRemoteFastKey, "function", "LP-0500 必须导出 buildRemoteFastKey");
  assert.equal(typeof auxMod.createFastModeController, "function", "LP-0500 必须导出 createFastModeController");

  const keyA = auxMod.buildRemoteFastKey({
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    authScope: "scope-1",
    instanceId: "codex:local",
    draftKey: "thread-a",
    modelId: "gpt-6-luna",
    selectionVersion: 1,
    nativeConnectionVersion: 1,
    creating: false,
    selectedThreadId: "thread-a",
  });
  const keyB = auxMod.buildRemoteFastKey({
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    authScope: "scope-1",
    instanceId: "codex:local",
    draftKey: "thread-a",
    modelId: "gpt-6-luna",
    selectionVersion: 1,
    nativeConnectionVersion: 2,
    creating: false,
    selectedThreadId: "thread-a",
  });
  assert.ok(keyA && keyB && keyA !== keyB, "连接版本变化必须生成不同的 remoteFastKey");
  assert.equal(
    auxMod.buildRemoteFastKey({
      capabilities: { fastMode: true, serviceFastMode: false },
      backend: "codex",
      authScope: "scope-1",
      instanceId: "codex:local",
      draftKey: "$new",
      modelId: "gpt-6-luna",
      selectionVersion: 1,
      nativeConnectionVersion: 1,
      creating: true,
      selectedThreadId: null,
    }),
    "",
  );

  // 新建态持久化到草稿；已有会话在途切换连接版本/实例后丢弃过时回包与错误提示
  let ctx = {
    authScope: "scope-1",
    backend: "codex",
    instanceId: "codex:local",
    creating: true,
    threadId: null,
    modelId: "gpt-6-luna",
    nativeConnectionVersion: 1,
  };
  const persistedDraftFast = [];
  const appliedOverrides = [];
  const notices = [];
  const pendingSetFast = [];
  const ctrl = auxMod.createFastModeController({
    getContext: () => ctx,
    setFastMode: (threadId, enabled, extra) => {
      const box = createDeferredBox();
      pendingSetFast.push({ threadId, enabled, extra, box });
      return box.promise;
    },
    onPersistDraftFast: enabled => persistedDraftFast.push(enabled),
    onApplyThreadFast: (threadId, enabled) => appliedOverrides.push({ threadId, enabled }),
    onReloadModels: async () => {},
    onReloadThread: async () => {},
    showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });

  await ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.deepEqual(persistedDraftFast, [true], "新建态切换 Fast 必须持久化到草稿");

  ctx = { ...ctx, creating: false, threadId: "thread-a" };
  const inflight = ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  ctx = { ...ctx, nativeConnectionVersion: 2 };
  pendingSetFast[0].box.reject(new Error("旧连接失败"));
  await inflight;
  assert.equal(notices.length, 0, "连接版本变化后不得弹出旧连接的失败提示");
  assert.equal(appliedOverrides.length, 0, "在途切换上下文后不得污染新会话 Fast 状态");
});

test("[LP-0505] changeComposerPermissions：新建写草稿+共享记忆，已有会话禁乐观改写、写入锁与严格回执校验", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.createPermissionModeController, "function", "LP-0505 必须导出 createPermissionModeController");

  // 1) 回执 instanceId / permissionMode / threadId 任一不匹配必须抛「会话权限保存结果尚未确认，请重新读取会话后核对。」
  const mismatchCat = createComposerCatalogController({
    transport: {
      requestJson: async () => ({
        state: "completed",
        result: { threadId: "t-perm", instanceId: "other:inst", permissionMode: "plan" },
      }),
    },
  });
  await assert.rejects(() => mismatchCat.setThreadPermissionMode("t-perm", "claude:local", "plan"), /会话权限保存结果尚未确认，请重新读取会话后核对。/);

  // 2) 新建态同时写入草稿（含 permissionMode 与 permissionBackend）与共享记忆
  const savedDraftPatches = [];
  const remembered = [];
  const applied = [];
  const notices = [];
  let ctx = { authScope: "scope-1", backend: "claude", instanceId: "claude:local", creating: true, threadId: null };
  const pendingWrites = [];
  const permCtrl = auxMod.createPermissionModeController({
    getContext: () => ctx,
    persistNewChatDraftPermission: patch => savedDraftPatches.push(patch),
    rememberNewChat: patch => remembered.push(patch),
    setThreadPermissionMode: (threadId, instanceId, mode) => {
      const box = createDeferredBox();
      pendingWrites.push({ threadId, instanceId, mode, box });
      return box.promise;
    },
    onConfirmedThreadPermission: (threadId, mode) => applied.push({ threadId, mode }),
    showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });

  await permCtrl.change("plan");
  assert.deepEqual(savedDraftPatches, [{ permissionMode: "plan", permissionBackend: "claude" }]);
  assert.deepEqual(remembered, [{ permissionMode: "plan" }]);

  // 3) 已有会话：请求前不乐观改写、写入期间登记锁、授权域切换丢弃迟到回包、成功后再确认并提示
  ctx = { ...ctx, creating: false, threadId: "t-perm" };
  const writePromise = permCtrl.change("acceptEdits");
  assert.equal(permCtrl.isSaving("t-perm"), true, "保存期间必须锁定该会话权限按钮并阻塞发送");
  assert.equal(applied.length, 0, "请求确认前绝不得预先乐观改写已确认权限");
  pendingWrites[0].box.resolve({ threadId: "t-perm", instanceId: "claude:local", permissionMode: "acceptEdits", appliesTo: "immediate" });
  await writePromise;
  assert.equal(permCtrl.isSaving("t-perm"), false);
  assert.deepEqual(applied, [{ threadId: "t-perm", mode: "acceptEdits" }]);
  assert.deepEqual(notices.at(-1), { msg: "会话权限已生效。", isErr: false });

  // 切换 authScope 后迟到失败静默丢弃
  const staleWrite = permCtrl.change("plan");
  ctx = { ...ctx, authScope: "scope-2" };
  pendingWrites[1].box.reject(new Error("旧授权域错误"));
  await staleWrite;
  assert.equal(notices.length, 1, "切换授权域后不得向新会话弹出旧错误提示");
});

test("[LP-0537] 提示词优化完成前景/后台/排队提示与 Token 数、按钮文案与移动端右键隐藏、不支持能力提示及手动改草稿取消 pending", async () => {
  const { createComposerCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  // 1) optimizePrompt 透传 totalTokens
  const optCat = createComposerCatalogController({
    transport: {
      requestJson: async () => ({
        state: "completed",
        result: { state: "completed", text: "优化后的提示词", totalTokens: 1200 },
      }),
    },
  });
  const outcome = await optCat.optimizePrompt({ input: "原提示词" });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.totalTokens, 1200, "optimizePrompt 必须透传 totalTokens");

  // 2) 前景/后台/排队编辑完成提示文案与 Token 后缀
  assert.equal(typeof auxMod.formatPromptOptimizationAppliedNotice, "function", "LP-0537 必须导出 formatPromptOptimizationAppliedNotice");
  assert.equal(auxMod.formatPromptOptimizationAppliedNotice("foreground", 1200), "提示词已优化，再次点击可恢复原文。当前使用 1.2k Token");
  assert.equal(auxMod.formatPromptOptimizationAppliedNotice("draft-background", 500), "原会话提示词已优化，切回后可查看或恢复原文。当前使用 500 Token");
  assert.equal(auxMod.formatPromptOptimizationAppliedNotice("queued-background", 0), "原会话排队消息提示词已优化，切回后可查看或恢复原文");

  // 3) 按钮元数据：完成态 ariaLabel="恢复原提示词"、不支持能力提示、PC 非窄屏才拼「（右键设置）」
  const doneDesktop = auxMod.resolvePromptOptimizeButtonMeta(
    { status: "applied", canUndo: true, supported: true, settingsSupported: true, isAndroidContainer: false },
    true,
    { isNarrowViewport: false },
  );
  assert.equal(doneDesktop.ariaLabel, "恢复原提示词");
  assert.equal(doneDesktop.title, "恢复原提示词（右键设置）");

  const idleMobile = auxMod.resolvePromptOptimizeButtonMeta(
    { status: "idle", canUndo: false, supported: true, settingsSupported: true, isAndroidContainer: false },
    true,
    { isNarrowViewport: true },
  );
  assert.equal(idleMobile.title, "优化提示词", "手机窄屏不得显示（右键设置）");

  const idleAndroid = auxMod.resolvePromptOptimizeButtonMeta(
    { status: "idle", canUndo: false, supported: true, settingsSupported: true, isAndroidContainer: true },
    true,
    { isNarrowViewport: false },
  );
  assert.equal(idleAndroid.title, "优化提示词", "Android 容器不得显示（右键设置）");

  const unsupported = auxMod.resolvePromptOptimizeButtonMeta(
    { status: "idle", canUndo: false, supported: false, settingsSupported: false, isAndroidContainer: false },
    false,
    { isNarrowViewport: false },
  );
  assert.equal(unsupported.disabled, true);
  assert.equal(unsupported.title, "当前远程服务尚不支持提示词优化");
});

test("[LP-0538] 提示词优化按钮防抢焦 onPointerDown、空输入点击提示及 Fast fastOwner 校验与按会话隔离写入", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");

  // 1) optimizeBtn onPointerDown 防抢编辑器焦点 + 空输入点击不再被 hasPromptText 静默吞掉
  assert.equal(typeof auxMod.shouldPreventOptimizeButtonPointerDown, "function", "LP-0538 必须导出 shouldPreventOptimizeButtonPointerDown");
  const editorNode = { classList: { contains: cls => cls === "prompt-editor" }, closest: () => null };
  assert.equal(auxMod.shouldPreventOptimizeButtonPointerDown({ isPrimary: true, button: 0 }, editorNode), true);
  assert.equal(auxMod.shouldPreventOptimizeButtonPointerDown({ isPrimary: true, button: 2 }, editorNode), false);
  assert.equal(
    auxMod.shouldPreventOptimizeButtonPointerDown({ isPrimary: true, button: 0 }, { classList: { contains: () => false }, closest: () => null }),
    false,
  );
  assert.match(auxBarsSrc, /onPointerDown=/, "ComposerAuxBars 提示词优化按钮必须绑定 onPointerDown 防抢焦");
  assert.doesNotMatch(auxBarsSrc, /else if \(hasPromptText\) onTrigger\?\.\(\)/, "空输入点击优化按钮不得被 hasPromptText 静默吞掉");

  // 2) computeFastState：fastOwner 不匹配时目录未就绪；按会话 prefKey 隔离写入，A 写入不阻塞 B
  const ownerA = JSON.stringify(["scope-1", "codex:local", 1]);
  const ownerB = JSON.stringify(["scope-1", "codex:local", 2]);
  const mismatchedFast = auxMod.resolveComposerFastModeView({
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    creating: false,
    selectedThreadId: "thread-a",
    selectedModelId: "gpt-6-luna",
    modelCatalog: {
      models: [{ id: "gpt-6-luna", model: "gpt-6-luna" }],
      loadedAt: Date.now(),
      ready: true,
      fastModeAvailability: { available: true },
      fastModeOwner: ownerA,
      error: "",
    },
    fastOwner: ownerB,
    preference: false,
    writing: false,
    connected: true,
    readOnly: false,
  });
  assert.equal(mismatchedFast.state?.loading, true, "fastOwner 不匹配时目录视为未就绪");
  assert.equal(mismatchedFast.state?.disabled, true);

  let ctx = {
    authScope: "scope-1",
    backend: "codex",
    instanceId: "codex:local",
    creating: false,
    threadId: "thread-a",
    modelId: "gpt-6-luna",
    nativeConnectionVersion: 1,
  };
  const pendingCalls = [];
  const fastCtrl = auxMod.createFastModeController({
    getContext: () => ctx,
    setFastMode: (threadId, enabled) => {
      const box = createDeferredBox();
      pendingCalls.push({ threadId, enabled, box });
      return box.promise;
    },
    onPersistDraftFast: () => {},
    onApplyThreadFast: () => {},
    onReloadModels: async () => {},
    onReloadThread: async () => {},
    showNotice: () => {},
  });
  const writeA = fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(fastCtrl.isWritingForCurrent(), true, "会话 A 保存中应锁定会话 A");
  ctx = { ...ctx, threadId: "thread-b" };
  assert.equal(fastCtrl.isWritingForCurrent(), false, "会话 A 保存中绝不得阻塞会话 B");
  pendingCalls[0].box.resolve({ threadId: "thread-a", model: "gpt-6-luna", supported: true, enabled: true });
  await writeA;
});

test("[LP-0539] fastBtn.onclick 失败或未确认后回滚并触发 loadModels(true) 与当前会话 reloadThread()", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.createFastModeController, "function", "LP-0539 必须导出 createFastModeController");

  let ctx = {
    authScope: "scope-1",
    backend: "codex",
    instanceId: "codex:local",
    creating: false,
    threadId: "thread-fast-fail",
    modelId: "gpt-6-luna",
    nativeConnectionVersion: 1,
  };
  const notices = [];
  const modelReloads = [];
  const threadReloads = [];
  const ctrl = auxMod.createFastModeController({
    getContext: () => ctx,
    setFastMode: async () => ({ threadId: "thread-fast-fail", model: "gpt-6-luna", supported: false, enabled: false }),
    onPersistDraftFast: () => {},
    onApplyThreadFast: () => {},
    onReloadModels: async force => {
      modelReloads.push(force);
    },
    onReloadThread: async threadId => {
      threadReloads.push(threadId);
    },
    showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });

  await ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(notices.length, 1);
  assert.match(notices[0].msg, /Fast 设置尚未确认/);
  assert.equal(notices[0].isErr, true);
  assert.deepEqual(modelReloads, [true], "Fast 失败或未确认后必须触发 loadModels(true) 强制刷新模型目录");
  assert.deepEqual(threadReloads, ["thread-fast-fail"], "同会话 Fast 失败后必须触发 reloadThread() 同步真实状态");
});

/* ==================== LPK-composer-aux-02：发送/回执/底栏/分支/队列取回逻辑对齐测试 ==================== */

// LP-0041：旧用例搬自 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:359「项目选择只保留已保存项目，真实同名项目显示路径，合成项目不参与重名判断」
test("[LP-0041] 项目选择只保留已保存项目，真实同名项目显示路径，合成项目不参与重名判断", async () => {
  const creationMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/creation-state.ts");
  const server = await getComposerSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
  const projects = [
    { id: "saved-z", name: "同名项目", roots: ["C:\\repo\\one"] },
    { id: "saved-a", name: "同名项目", roots: ["D:\\repo\\two"] },
    { id: "saved-unique", name: "唯一项目", roots: ["E:\\repo\\unique"] },
    { id: "workspace-old", name: "唯一项目", roots: ["C:\\tmp\\unique"], synthetic: true },
  ];

  // 原样断言 1~5：真源 buildWorkspaceProjectOptions
  const options = creationMod.buildWorkspaceProjectOptions(projects);
  assert.deepEqual(
    Array.from(options, option => option.value),
    ["saved-z", "saved-a", "saved-unique", ""],
  );
  assert.deepEqual(
    Array.from(options.slice(0, 3), option => option.description),
    ["C:\\repo\\one", "D:\\repo\\two", ""],
  );
  assert.ok(
    options.slice(0, 3).every(option => option.searchText === undefined && option.searchLabelOnly === true),
    "项目选择选项不得注入路径 searchText，且须仅按项目名搜索",
  );
  assert.equal(options.at(-1).label, "不在项目中工作");
  assert.deepEqual(options, creationMod.buildWorkspaceProjectOptions(projects.filter(project => !project.synthetic)));

  // 同步核对 ComposerBanners.tsx 的 buildNewChatProjectSelectOptions 已复用真源且行为一致
  const uiOptions = bannersMod.buildNewChatProjectSelectOptions(projects);
  assert.deepEqual(
    Array.from(uiOptions, option => option.value),
    ["saved-z", "saved-a", "saved-unique", bannersMod.NO_PROJECT_OPTION_VALUE],
  );
  assert.deepEqual(
    Array.from(uiOptions.slice(0, 3), option => option.description ?? ""),
    ["C:\\repo\\one", "D:\\repo\\two", ""],
  );
  assert.ok(uiOptions.slice(0, 3).every(option => option.searchText === undefined && option.searchLabelOnly === true));
  assert.equal(uiOptions.at(-1).label, "不在项目中工作");
  assert.deepEqual(
    uiOptions.map(o => ({ value: o.value, label: o.label, description: o.description, searchLabelOnly: o.searchLabelOnly })),
    bannersMod.buildNewChatProjectSelectOptions(projects.filter(project => !project.synthetic)).map(o => ({
      value: o.value,
      label: o.label,
      description: o.description,
      searchLabelOnly: o.searchLabelOnly,
    })),
  );
});

// LP-0231：旧用例搬自 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:4251「Codex 四种权限选择后编辑区入口同步图标和短标题，重复选择不重新保存」
test("[LP-0231] Codex 四种权限选择后编辑区入口同步图标和短标题，重复选择不重新保存", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const choices = [
    ["auto", "permissionAsk", "请求批准"],
    ["guardian-approvals", "shield", "帮我批准"],
    ["full-access", "permissionFull", "完全访问"],
    ["configured", "settings", "自定义"],
  ];

  const codexOptions = PERMISSION_MODES_BY_BACKEND.codex;
  for (const [mode, iconName, shortTitle] of choices) {
    const opt = codexOptions.find(item => item.value === mode);
    assert.ok(opt, `Codex 权限目录必须包含 ${mode}`);
    assert.equal(opt.icon, iconName);
    assert.equal(opt.shortLabel ?? opt.label, shortTitle);
  }

  let currentMode = "";
  let creating = true;
  let persistCount = 0;
  let rememberCount = 0;
  const networkWrites = [];
  const ctrl = auxMod.createPermissionModeController({
    getContext: () => ({
      authScope: "device-a",
      backend: "codex",
      instanceId: "codex:local",
      creating,
      threadId: creating ? null : "thread-perm-1",
      currentMode,
    }),
    persistNewChatDraftPermission: patch => {
      persistCount += 1;
      currentMode = patch.permissionMode;
    },
    rememberNewChat: () => {
      rememberCount += 1;
    },
    setThreadPermissionMode: async (threadId, instanceId, mode) => {
      networkWrites.push({ threadId, instanceId, mode });
      return { appliesTo: "next_turn" };
    },
    onConfirmedThreadPermission: (_threadId, mode) => {
      currentMode = mode;
    },
    showNotice: () => {},
  });

  // 1) 新建会话依次切换四种权限，每次变更返回 true，重复选择同一值返回 false 且不触发多余保存或网络写入
  for (const [mode] of choices) {
    const beforePersist = persistCount;
    const beforeRemember = rememberCount;
    assert.equal(await ctrl.change(mode), true, `切换到新权限 ${mode} 应返回 true`);
    assert.equal(persistCount, beforePersist + 1);
    assert.equal(rememberCount, beforeRemember + 1);
    assert.equal(await ctrl.change(mode), false, `重复选择同一权限 ${mode} 应返回 false 且不重新保存`);
    assert.equal(persistCount, beforePersist + 1, "重复选择不得重复写入草稿");
    assert.equal(rememberCount, beforeRemember + 1, "重复选择不得重复写入共享记忆");
  }
  assert.equal(networkWrites.length, 0);

  // 2) 已有会话重复选择当前已生效权限，返回 false 且不发起多余 setThreadPermissionMode 请求
  creating = false;
  currentMode = "auto";
  assert.equal(await ctrl.change("auto"), false, "已有会话重复选择当前权限应返回 false");
  assert.equal(networkWrites.length, 0, "已有会话重复选择同值不得发起多余网络写入");
  assert.equal(await ctrl.change("guardian-approvals"), true, "已有会话切换到新权限应返回 true");
  assert.equal(networkWrites.length, 1);
  assert.equal(await ctrl.change("guardian-approvals"), false, "已确认生效后再次选同值应返回 false");
  assert.equal(networkWrites.length, 1);
});

// LP-0313：旧用例搬自 scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:5733,6140
test("[LP-0313] 已收到原生消息时回执立即确认，慢查询、旧授权和发送占位不能误判", async () => {
  const reads = [];
  const late = createDeferredBox();
  const fx = await createEditRuntimeFixture(async (apiPath, body) => {
    reads.push({ apiPath, body });
    return late.promise;
  });

  fx.liveStore.getState().ingestThreadMeta("thread-a", { id: "thread-a", backend: "codex" });
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "client-a",
    receiptId: "rid-a",
    threadId: "thread-a",
    action: "send",
    state: "unknown",
    authEpoch: 1,
  });

  // 1) 发起慢查询：在等待期间原生真实用户消息落盘到 liveStore
  const waiting = fx.composer.pollPendingReceipt("main", "rid-a", { threadId: "thread-a", clientUserMessageId: "client-a" });
  assert.equal(reads.length, 1);
  fx.liveStore.getState().ingestTurnsPatch("thread-a", {
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [{ id: "server-user", type: "userMessage", clientId: "client-a", text: "你好" }],
      },
    ],
    mode: "replace",
  });

  // 2) 原生消息已到达 -> pollPendingReceipt 立即确认，不再发起第二次查询
  const accepted = await fx.composer.pollPendingReceipt("main", "rid-a", { threadId: "thread-a", clientUserMessageId: "client-a" });
  assert.equal(accepted.state, "completed");
  assert.equal(accepted.confirmed, true);
  assert.equal(accepted.messageId, "server-user");
  assert.equal(reads.length, 1, "无需再查询已确认的原生消息");
  assert.equal(targetPending(fx.receiptStore, "main", "thread-a"), null);

  // 3) 慢查询迟到返回不应覆盖或报错
  late.resolve({ state: "unknown", result: { confirmed: false } });
  const lateResult = await waiting;
  assert.equal(lateResult.state, "unknown");

  // 4) 切错 threadId 或旧授权 epoch 不得误判
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "client-a",
    receiptId: "rid-b",
    threadId: "thread-a",
    action: "send",
    state: "unknown",
    authEpoch: 1,
  });
  const wrongThread = await fx.composer.pollPendingReceipt("main", "rid-b", { threadId: "other-thread", clientUserMessageId: "client-a" });
  assert.equal(wrongThread.state, "unknown");
  fx.receiptStore.getState().resetForAuthChange();
  const staleEpoch = await fx.composer.pollPendingReceipt("main", "rid-b", { threadId: "thread-a", clientUserMessageId: "client-a" });
  assert.equal(staleEpoch.state, "unknown");

  // 5) 4 种占位/未准入轮次不得被原生消息快速路径误判为已确认
  const epoch2 = fx.receiptStore.getState().authEpoch;
  for (const [idx, turnPatch] of [
    { id: "turn-p1", pendingUserMessageAdmission: true, items: [{ id: "server-user", type: "userMessage", clientId: "client-p" }] },
    { id: "", items: [{ id: "server-user", type: "userMessage", clientId: "client-p" }] },
    { id: "turn-p3", items: [{ id: "server-user", type: "userMessage", clientId: "client-p", remotePendingInput: true }] },
    { id: "turn-p4", items: [{ id: "server-user", type: "steeringUserMessage", clientId: "client-p", status: "pending" }] },
  ].entries()) {
    const readsBefore = reads.length;
    const rid = `rid-placeholder-${idx}`;
    const placeholderBox = createDeferredBox();
    const pfx = await createEditRuntimeFixture(async (apiPath, body) => {
      reads.push({ apiPath, body });
      return placeholderBox.promise;
    });
    pfx.liveStore.getState().ingestThreadMeta("thread-p", { id: "thread-p", backend: "codex" });
    pfx.liveStore.getState().ingestTurnsPatch("thread-p", { turns: [turnPatch], mode: "replace" });
    pfx.receiptStore.getState().setPending("main", {
      clientMessageId: "client-p",
      receiptId: rid,
      threadId: "thread-p",
      action: "send",
      state: "unknown",
      authEpoch: 1,
    });
    const pendingCheck = pfx.composer.pollPendingReceipt("main", rid, { threadId: "thread-p", clientUserMessageId: "client-p" });
    assert.equal(reads.length, readsBefore + 1, `占位场景 #${idx} 不得跳过回执查询误判为已确认`);
    placeholderBox.resolve({ state: "unknown", result: {} });
    const res = await pendingCheck;
    assert.equal(res.state, "unknown");
    assert.notEqual(res.confirmed, true);
  }
  assert.ok(epoch2 >= 2);

  // 6) C2-0608：旧授权可靠请求报错前切换新授权并建立 newPending -> 旧请求迟到错误不改 newPending、不额外查回执
  const slowSend = createDeferredBox();
  const sendCalls = [];
  const fx2 = await createEditRuntimeFixture(async (apiPath, body) => {
    sendCalls.push({ apiPath, body });
    return slowSend.promise;
  });
  const op = fx2.composer.submitMessage({
    creating: false,
    threadId: "main",
    backend: "codex",
    draft: { text: "原提交", skills: [] },
    clientUserMessageId: "old-client-1",
  });
  await Promise.resolve();
  assert.equal(sendCalls.length, 1);
  fx2.receiptStore.getState().resetForAuthChange();
  const nextEpoch = fx2.receiptStore.getState().authEpoch;
  fx2.receiptStore.getState().setPending("main", {
    clientMessageId: "new-client-1",
    receiptId: "new-original-receipt",
    threadId: "main",
    action: "send",
    state: "unknown",
    authEpoch: nextEpoch,
  });
  slowSend.reject(Object.assign(new Error("old response failed"), { code: 503 }));
  const out = await op;
  assert.equal(out.status, "cancelled");
  assert.equal(targetPending(fx2.receiptStore, "main", "main")?.receiptId, "new-original-receipt");
  assert.equal(sendCalls.length, 1);
});

// LP-0320：旧用例搬自 scripts/harness-ui-state/12-instances-ui-components.case.mjs:614「Token 弹窗本轮耗时按墙钟刷新，工具等待期间保留后端仍能确认的请求前缀」
test("[LP-0320] Token 弹窗本轮耗时按墙钟刷新，展开启 1s 计时器原地更新且零额外请求，关闭停表，完成后冻结", async () => {
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
  const server = await getComposerSsrServer();
  const footerMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const footerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerFooterBar.tsx"), "utf8");

  assert.equal(typeof metricsMod.createComposerMetricsDurationTimerController, "function", "LP-0320 必须导出 createComposerMetricsDurationTimerController");

  let now = 3_000_000;
  const startMs = now - 2_463_000; // 41m3s
  const inProgressTurn = { id: "turn-current", status: "inProgress", turnStartedAtMs: startMs, items: [] };
  const rawMetrics = metricsMod.normalizeComposerMetrics({
    source: "codex-rollout",
    turnId: "turn-current",
    durationMs: 673_000,
    outputTokens: 99,
    timedOutputTokens: 99,
    timedRequests: 1,
    requestDurationMs: 1000,
    requestTimingSource: "proxy",
    generationDurationMs: 207_000,
    totalTokens: 1000,
  });

  // 1) 运行中轮次经 enrichComposerMetricsWithTurnTimings 绑定 turnDurationContext，按墙钟显示 41m3s 而非后端滞后 11m13s
  const enriched = metricsMod.enrichComposerMetricsWithTurnTimings(rawMetrics, [inProgressTurn], {
    isRunning: true,
    thread: { id: "thread-a" },
  });
  const pres = metricsMod.buildComposerMetricsPresentation(enriched, { now });
  assert.ok(pres, "必须产出底栏统计视图");
  assert.equal(pres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "41m3s", "执行中本轮耗时应与正文已处理墙钟一致，而非停留在 11m13s");
  assert.equal(pres.turnDuration?.live, true, "进行中轮次应标记 turnDuration.live = true");

  // 2) 弹窗未展开不启动 1s 计时器；展开启动 1s 计时器并原地推进至 41m4s（零额外请求）；关闭立即停表
  const timers = new Map();
  let nextTimerId = 1;
  const ticks = [];
  const timerCtrl = metricsMod.createComposerMetricsDurationTimerController({
    setTimer: (cb, delay) => {
      const id = nextTimerId++;
      timers.set(id, { cb, delay });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    onTick: () => ticks.push(now),
  });

  timerCtrl.sync({ open: false, turnDuration: pres.turnDuration });
  assert.equal(timers.size, 0, "弹窗未展开时不启动每秒计时器");

  timerCtrl.sync({ open: true, turnDuration: pres.turnDuration });
  assert.equal(timers.size, 1, "弹窗展开且运行中应启动每秒读秒计时器");
  const [[tickId, task]] = [...timers.entries()];
  timers.delete(tickId);
  now += task.delay;
  task.cb();
  const nextPres = metricsMod.buildComposerMetricsPresentation(enriched, { now });
  assert.equal(nextPres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "41m4s", "每秒推进应原地更新本轮耗时至 41m4s");
  assert.equal(ticks.length, 1);

  timerCtrl.sync({ open: false, turnDuration: nextPres.turnDuration });
  assert.equal(timers.size, 0, "关闭弹窗必须立即停止本地读秒计时器");

  // 3) 多步仅结算已配对前缀：27 步输出 170 中仅 99 已配对、1000ms -> 99tk/s
  const paired = metricsMod.normalizeComposerMetrics({
    source: "codex-rollout",
    turnId: "turn-current",
    steps: 27,
    turnTokens: 3_900_000,
    outputTokens: 170,
    timedRequests: 20,
    timedOutputTokens: 99,
    requestDurationMs: 1000,
    requestTimingSource: "proxy",
    durationMs: 673_000,
  });
  assert.equal(paired.tokensPerSecond, 99, "仅按配对的 99 个输出 token 和 1 秒计算");
  assert.match(metricsMod.buildComposerMetricsPresentation(paired, { now }).barParts[0], /^99tk\/s$/);

  // 4) 轮次完成后冻结为精确终态起止（41m40s）；非被动唤醒转活跃不倒退且不启动读秒
  const completedTurn = { id: "turn-current", status: "completed", turnStartedAtMs: startMs, turnCompletedAtMs: startMs + 2_500_000, items: [] };
  const enrichedDone = metricsMod.enrichComposerMetricsWithTurnTimings(rawMetrics, [completedTurn], { isRunning: false, thread: { id: "thread-a" } });
  const donePres = metricsMod.buildComposerMetricsPresentation(enrichedDone, { now });
  assert.equal(donePres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "41m40s");
  assert.equal(donePres.turnDuration?.live, false);

  const enrichedActiveNotPassive = metricsMod.enrichComposerMetricsWithTurnTimings(rawMetrics, [completedTurn], {
    isRunning: true,
    thread: { id: "thread-a" },
  });
  const activeNotPassivePres = metricsMod.buildComposerMetricsPresentation(enrichedActiveNotPassive, { now });
  assert.equal(activeNotPassivePres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "41m40s");
  assert.equal(activeNotPassivePres.turnDuration?.live, false, "已完成轮次在非被动唤醒时不得启动读秒");

  // 5) AGY 被动唤醒按 passiveStartedAtMs 计时，不沿用旧 turnStartedAtMs
  const enrichedPassive = metricsMod.enrichComposerMetricsWithTurnTimings(rawMetrics, [completedTurn], {
    isRunning: true,
    thread: { id: "thread-a", passiveActiveTurnId: "turn-current", passiveStartedAtMs: now - 12_000 },
  });
  const passivePres = metricsMod.buildComposerMetricsPresentation(enrichedPassive, { now });
  assert.equal(passivePres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "12s");
  assert.equal(passivePres.turnDuration?.live, true);

  // 6) Codex 流式输出 final_answer 期间按 final.startedAtMs 冻结，不回跳到滞后 durationMs
  const finalTurn = {
    id: "turn-current",
    status: "inProgress",
    turnStartedAtMs: startMs,
    items: [{ id: "final-1", type: "agentMessage", phase: "final_answer", text: "最终答复", startedAtMs: startMs + 2_463_000 }],
  };
  const enrichedFinal = metricsMod.enrichComposerMetricsWithTurnTimings(rawMetrics, [finalTurn], { isRunning: true, thread: { id: "thread-a" } });
  const finalPres = metricsMod.buildComposerMetricsPresentation(enrichedFinal, { now });
  assert.equal(finalPres.orderedTimings.find(([label]) => label === "本轮耗时")?.[1], "41m3s");
  assert.equal(finalPres.turnDuration?.live, false);

  // 7) ComposerFooterBar 接入 1s 计时器（在 detailOpen && turnDuration?.live 时刷新 nowMs）
  assert.ok(typeof footerMod.ComposerMetricsStrip === "function");
  assert.match(footerSrc, /turnDuration\?\.live|createComposerMetricsDurationTimerController/, "ComposerMetricsStrip 必须在弹窗展开且本轮运行中启动 1s 计时器");
});

// LP-0498：按 6072e9be6 assets/harness/features/composer/metrics.js:814-821,1082-1122
test("[LP-0498] 底栏缓存项不写 DOM title 仅写入无障碍估算依据 aria-label，上下文环气泡移入保持可见（120ms 宽限）", async () => {
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
  const server = await getComposerSsrServer();
  const footerMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(typeof metricsMod.composerMetricsCacheAccessibleLabel, "function", "LP-0498 必须导出 composerMetricsCacheAccessibleLabel");

  const cases = [
    ["response", "响应缓存明细"],
    ["request", "请求缓存配置"],
    ["model-default", "模型默认规则"],
    [null, "已有缓存证据"],
  ];
  for (const [source, expectedBasis] of cases) {
    const label = metricsMod.composerMetricsCacheAccessibleLabel({ label: "缓存 3分" }, source);
    assert.equal(label, `缓存 3分，按${expectedBasis}估算`);

    const html = renderToStaticMarkup(
      React.createElement(footerMod.ComposerMetricsStrip, {
        metrics: {
          source: "claude-native",
          turnId: "t-cache",
          totalTokens: 1200,
          cacheExpiresAtMs: Date.now() + 185_000,
          cacheExpirySource: source,
        },
      }),
    );
    assert.ok(html.includes(`aria-label="缓存 3分，按${expectedBasis}估算"`), `底栏缓存项必须渲染无障碍 aria-label（${expectedBasis}），实际 HTML：${html}`);
    assert.equal(html.includes('title="缓存'), false, "底栏缓存项不得写入 DOM title 弹窗");
  }

  // 上下文环气泡指针移入保持可见（120ms 关闭宽限）+ 300ms hover 延迟
  const timers = new Map();
  let tid = 1;
  let open = false;
  const ctrl = footerMod.createContextUsageInteractionController({
    getOpen: () => open,
    setOpen: next => {
      open = next;
    },
    getInputModality: () => "pointer",
    isTriggerFocused: () => false,
    isPromptFocused: () => false,
    setTimeout: (cb, ms) => {
      const id = tid++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
  });
  ctrl.onPointerEnter({ pointerType: "mouse" });
  assert.equal(open, false, "hover 必须至少延迟 300ms 再展开");
  const [hoverEntry] = [...timers.entries()];
  assert.equal(hoverEntry[1].ms, 300);
  timers.delete(hoverEntry[0]);
  hoverEntry[1].cb();
  assert.equal(open, true);

  // 鼠标离开触发器 -> 120ms 关闭宽限，期间移入气泡必须取消关闭定时器保持可见
  ctrl.onPointerLeave();
  assert.equal(open, true, "离开触发器应有 120ms 宽限，不得立即关闭");
  const [closeEntry] = [...timers.entries()];
  assert.equal(closeEntry[1].ms, 120);
  ctrl.onTooltipPointerEnter();
  assert.equal(timers.size, 0, "指针移入气泡必须取消 120ms 关闭定时器");
  assert.equal(open, true);

  // 鼠标离开气泡 -> 120ms 后关闭
  ctrl.onTooltipPointerLeave();
  assert.equal(timers.size, 1);
  const [tipClose] = [...timers.entries()];
  assert.equal(tipClose[1].ms, 120);
  timers.delete(tipClose[0]);
  tipClose[1].cb();
  assert.equal(open, false);
});

// LP-0501：旧用例搬自 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:5091-5155
test("[LP-0501] 新建页切换项目或授权不串分支、显示读取分支占位、15 秒缓存、失败显示分支不可用与不在项目中工作清空", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(typeof auxMod.createNewChatBranchController, "function", "LP-0501 必须导出 createNewChatBranchController");

  let now = 1_000_000;
  let state = {
    authenticated: true,
    creating: true,
    projectId: "alpha",
    authScope: "device-a:1",
    nativeConnectionVersion: 1,
    selectionToken: "selection-alpha",
  };
  const reads = [];
  let badge = { label: null, title: null, git: null };

  const ctrl = auxMod.createNewChatBranchController({
    getContext: () => state,
    now: () => now,
    requestWorkspaceContext: (payload, signal) => {
      const box = createDeferredBox();
      reads.push({ path: "/api/workspace/context", payload, signal, response: box });
      return box.promise;
    },
    onChange: next => {
      badge = next;
    },
  });

  // 1) 切项目中止旧请求、显示“读取分支…”，只传 { projectId }
  const first = ctrl.refresh();
  assert.equal(badge.label, "读取分支…");
  state = { ...state, projectId: "beta", selectionToken: "selection-beta" };
  const second = ctrl.refresh();
  assert.equal(reads[0].signal.aborted, true, "切项目必须 AbortController.abort() 中止旧请求");
  reads[0].response.resolve({ ok: true, git: { branch: "old-alpha", detachedHead: null } });
  await first;
  assert.equal(badge.label, "读取分支…", "迟到旧响应不得覆盖新项目加载态");
  reads[1].response.resolve({ ok: true, git: { branch: "feature/界面优化", detachedHead: null } });
  await second;
  assert.equal(badge.label, "feature/界面优化");
  assert.equal(badge.title, "当前分支：feature/界面优化");
  assert.deepEqual(reads[1].payload, { projectId: "beta" });

  // 2) 15 秒后切换授权重新查询，旧授权晚到响应不得串入
  now += 15_000;
  const prevAuth = ctrl.refresh();
  state = { ...state, authScope: "device-a:2" };
  const newAuth = ctrl.refresh();
  reads[2].response.resolve({ ok: true, git: { branch: "old-authorization", detachedHead: null } });
  await prevAuth;
  assert.equal(badge.label, "读取分支…");
  reads[3].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await newAuth;
  assert.equal(badge.label, "main");

  // 3) 并发共享读取、15 秒内缓存复用、超 15 秒刷新、失败显示“分支不可用”、未选项目清空
  now += 15_000;
  const r1 = ctrl.refresh();
  const r2 = ctrl.refresh();
  assert.equal(reads.length, 5, "并发渲染应共享当前读取");
  assert.equal(r1, r2);
  reads[4].response.resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await r1;
  ctrl.refresh();
  assert.equal(reads.length, 5, "15 秒内重复渲染不重复启动 Git");
  now += 15_000;
  const updated = ctrl.refresh();
  reads[5].response.resolve({ ok: true, git: { branch: "release/next", detachedHead: null } });
  await updated;
  assert.equal(badge.label, "release/next");

  state = { ...state, selectionToken: "reopened-new-chat" };
  const reopened = ctrl.refresh();
  reads[6].response.reject(new Error("后台暂不可用"));
  await reopened;
  assert.equal(badge.label, "分支不可用", "查询失败不能继续冒充当前分支");

  state = { ...state, projectId: null };
  ctrl.refresh();
  assert.equal(badge.label, null);
  assert.equal(reads.length, 7);

  // 4) NewChatCreationBar 渲染校验 title 与 aria-label（真实分支名带“当前分支：”，占位/特殊态原样输出）
  const branchHtml = renderToStaticMarkup(
    React.createElement(bannersMod.NewChatCreationBar, {
      projects: [{ id: "beta", name: "Beta" }],
      selectedProjectId: "beta",
      gitBranch: "feature/界面优化",
      instances: [],
      selectedInstanceId: "",
    }),
  );
  assert.ok(branchHtml.includes('title="当前分支：feature/界面优化"'));
  assert.ok(branchHtml.includes('aria-label="当前分支：feature/界面优化"'));

  const loadingHtml = renderToStaticMarkup(
    React.createElement(bannersMod.NewChatCreationBar, {
      projects: [{ id: "beta", name: "Beta" }],
      selectedProjectId: "beta",
      gitBranch: "读取分支…",
      instances: [],
      selectedInstanceId: "",
    }),
  );
  assert.ok(loadingHtml.includes("读取分支…"));
  assert.ok(loadingHtml.includes('aria-label="读取分支…"'));
});

// LP-0650：按 6072e9be6 assets/harness/features/queue/queued-edit.js:1-2,161-231,529-625
test("[LP-0650] 排队消息取回作为普通草稿不做编辑态限制，旧服务连接在删队列前先本地化附件并精确拦截不可取回项", async () => {
  const withdrawMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/queuedWithdrawModel.ts");
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");

  assert.equal(typeof withdrawMod.fallbackOrdinaryDraftFromMessage, "function", "LP-0650 必须导出 fallbackOrdinaryDraftFromMessage");
  assert.equal(typeof withdrawMod.withdrawQueuedMessageToOrdinaryDraft, "function", "LP-0650 必须导出 withdrawQueuedMessageToOrdinaryDraft");

  // 1) 取回排队消息后绝不得调用 setEditingQueued(true) 进入受限编辑态
  assert.doesNotMatch(auxSrc, /setEditingQueued\(true\)/, "LP-0650：排队消息取回后必须直接作为普通草稿，禁止 setEditingQueued(true)");

  // 2) 旧服务（queuedWithdrawDraft=false）不可取回远程文件：先抛 notSubmitted 精确提示，绝不调用后端删除队列
  let removeCalls = 0;
  const notices = [];
  const fileFailRes = await withdrawMod.withdrawQueuedMessageToOrdinaryDraft({
    supportsQueuedWithdrawDraft: false,
    message: {
      id: "q-file",
      prompt: "带文件",
      context: { fileAttachments: [{ kind: "file", name: "doc.pdf", size: 120, source: "remote:file-1" }] },
    },
    withdrawFromServer: async () => {
      removeCalls += 1;
      return { status: "completed" };
    },
    showNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  assert.equal(fileFailRes.ok, false);
  assert.equal(removeCalls, 0, "旧服务附件无法取回时绝不得删除原队列项");
  assert.equal(notices.at(-1)?.msg, "当前运行的服务版本暂不支持将该文件附件取回为普通草稿，请更新服务后重试");

  // 3) 本设备已暂存 remote-file / remote-folder 可成功还原为 staged 附件
  const stagedDraft = await withdrawMod.fallbackOrdinaryDraftFromMessage({
    id: "q-staged",
    prompt: "本地暂存",
    context: {
      fileAttachments: [
        { kind: "file", name: "a.txt", size: 42, source: "remote:s1", staged: { token: "tok-1", kind: "file" } },
        { kind: "folder", name: "dir", size: 0, source: "remote:s2", staged: { token: "tok-2", kind: "folder" } },
      ],
    },
  });
  assert.equal(stagedDraft.attachments.length, 2);
  assert.equal(stagedDraft.attachments[0].kind, "file");
  assert.deepEqual(stagedDraft.attachments[0].staged, { token: "tok-1", kind: "file" });
  assert.equal(stagedDraft.attachments[1].kind, "folder");

  // 4) 远程图片 4 条精确错误分支（缺地址 / 超 5MiB / 不支持 MIME / fetch !ok）
  await assert.rejects(
    () =>
      withdrawMod.fallbackOrdinaryDraftFromMessage({
        id: "q-img-no-url",
        prompt: "缺地址",
        remoteImages: [{ source: "img-1", name: "a.png", url: "" }],
      }),
    err => err.notSubmitted === true && err.message === "原排队图片地址缺失，尚未取回，请刷新后重试",
  );

  const hugeBase64 = "A".repeat(Math.ceil(((5 * 1024 * 1024 + 16) * 4) / 3));
  await assert.rejects(
    () =>
      withdrawMod.fallbackOrdinaryDraftFromMessage({
        id: "q-img-huge",
        prompt: "超大图片",
        remoteImages: [{ source: "img-2", name: "big.png", url: `data:image/png;base64,${hugeBase64}`, mime: "image/png" }],
      }),
    err => err.notSubmitted === true && err.message === "原排队图片体积超过内联限制，请更新服务后重试",
  );

  await assert.rejects(
    () =>
      withdrawMod.fallbackOrdinaryDraftFromMessage({
        id: "q-img-bad-mime",
        prompt: "不支持格式",
        remoteImages: [{ source: "img-3", name: "vec.svg", url: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", mime: "image/svg+xml" }],
      }),
    err => err.notSubmitted === true && err.message === "原排队图片格式不支持本地内联取回，请更新服务后重试",
  );

  await assert.rejects(
    () =>
      withdrawMod.fallbackOrdinaryDraftFromMessage(
        {
          id: "q-img-fetch-fail",
          prompt: "拉取失败",
          remoteImages: [{ source: "img-4", name: "x.png", url: "/api/media/x.png", mime: "image/png" }],
        },
        { fetchImpl: async () => ({ ok: false }) },
      ),
    err => err.notSubmitted === true && err.message === "无法读取原排队图片，尚未取回，请刷新后重试",
  );

  // 5) 有效远程图片经 fetch 转为 base64 dataUrl inline 附件，且保留 skills / fileMentions / inlineQuotes / quotes
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  const okDraft = await withdrawMod.fallbackOrdinaryDraftFromMessage(
    {
      id: "q-img-ok",
      prompt: "帮我看图",
      remoteImages: [{ source: "img-5", name: "shot.png", url: "/api/media/shot.png", mime: "image/png" }],
      context: {
        composerDraft: {
          text: "帮我看图",
          skills: [{ name: "audit", path: "/skills/audit/SKILL.md" }],
          fileMentions: [{ path: "src/app.ts", label: "app.ts" }],
          inlineQuotes: [{ id: "iq-1", kind: "message", text: "短引" }],
          quotes: [{ id: "tq-1", kind: "file", text: "长引", path: "src/app.ts" }],
        },
        skills: [{ name: "audit", path: "/skills/audit/SKILL.md" }],
      },
    },
    {
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => "image/png" },
        arrayBuffer: async () => pngBytes.buffer,
      }),
    },
  );
  assert.equal(okDraft.text, "帮我看图");
  assert.equal(okDraft.skills.length, 1);
  assert.equal(okDraft.fileMentions.length, 1);
  assert.equal(okDraft.inlineQuotes.length, 1);
  assert.equal(okDraft.quotes.length, 1);
  assert.equal(okDraft.attachments.length, 1);
  assert.equal(okDraft.attachments[0].kind, "inline");
  assert.match(okDraft.attachments[0].dataUrl, /^data:image\/png;base64,/);
});

// LP-0790：按 6072e9be6 assets/harness/skill-path.js:222-226 & session-send-controller.js:1944
test("[LP-0790] Codex 发送载荷与草稿归一化复用 isCodexPayloadSkill 过滤空路径、命令型及跨后端 Skill", async () => {
  const sentPayloads = [];
  const fx = await createEditRuntimeFixture(async (apiPath, body) => {
    sentPayloads.push({ apiPath, body });
    return { state: "completed", result: { ok: true, threadId: "t-skill", turnId: "turn-s1", messageId: "m-s1" } };
  });

  const mixedSkills = [
    { name: "valid-codex", path: "/repo/.agents/skills/valid/SKILL.md", backend: "codex" },
    { name: "empty-path", path: "   ", backend: "codex" },
    { name: "claude-cmd", path: "claude-skill:review", backend: "codex" },
    { name: "agy-cmd", path: "antigravity-skill:plan" },
    { name: "claude-backend", path: "/repo/.claude/skills/x/SKILL.md", backend: "claude" },
    { name: "agy-backend", path: "/repo/.gemini/skills/y/SKILL.md", backend: "antigravity" },
  ];

  const ok = await fx.composer.submitMessage({
    creating: false,
    threadId: "t-skill",
    backend: "codex",
    draft: { text: "执行技能", skills: mixedSkills },
  });
  assert.equal(ok.status, "completed");
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(
    sentPayloads[0].body.skills,
    [{ name: "valid-codex", path: "/repo/.agents/skills/valid/SKILL.md" }],
    "Codex 发送载荷必须通过 isCodexPayloadSkill 过滤空路径、命令型路径及 Claude/Antigravity 跨后端 Skill",
  );

  // 全部为失效/命令型/跨后端技能时，发送载荷不得附带 skills 字段；失败恢复记录中的 draft.skills 亦不得保留空路径失效技能
  const failFx = await createEditRuntimeFixture(async (apiPath, body) => {
    sentPayloads.push({ apiPath, body });
    throw Object.assign(new Error("rejected"), { code: 400 });
  });
  const failed = await failFx.composer.submitMessage({
    creating: false,
    threadId: "t-skill-fail",
    backend: "codex",
    draft: {
      text: "失效技能测试",
      skills: [
        { name: "empty-path", path: "" },
        { name: "claude-cmd", path: "claude-skill:review" },
        { name: "agy-backend", path: "/repo/a/SKILL.md", backend: "antigravity" },
      ],
    },
  });
  assert.equal(failed.status, "failed");
  assert.equal(sentPayloads.at(-1).body.skills, undefined, "过滤后无合法 Codex Skill 时载荷不得包含 skills 字段");
  const recoveries = await failFx.composer.listFailedRecoveries("t-skill-fail");
  assert.equal(recoveries.length, 1);
  assert.deepEqual(recoveries[0].draft.skills, [], "normalizeDraft 必须过滤空路径与非 Codex 载荷失效技能项");
});

// LP-0172：旧用例搬自 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:5096,5130
test("[LP-0172] 新建页分支随 15 秒轮询定时刷新，切项目/重开递增 selectionToken 不沿用错误状态且授权隔离", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.createNewChatBranchPoller, "function", "LP-0172 必须导出 createNewChatBranchPoller 负责 15 秒轮询刷新");
  assert.equal(typeof auxMod.shouldBumpNewChatBranchSelectionToken, "function", "LP-0172 必须导出 shouldBumpNewChatBranchSelectionToken");

  // 1) 重开新建页或切项目时均递增 selectionToken，使重新选回曾读取失败的项目时不滞留旧错
  assert.equal(auxMod.shouldBumpNewChatBranchSelectionToken({ prevCreating: false, nextCreating: true, prevProjectId: "p1", nextProjectId: "p1" }), true);
  assert.equal(auxMod.shouldBumpNewChatBranchSelectionToken({ prevCreating: true, nextCreating: true, prevProjectId: "p1", nextProjectId: "p2" }), true);
  assert.equal(auxMod.shouldBumpNewChatBranchSelectionToken({ prevCreating: true, nextCreating: true, prevProjectId: "p2", nextProjectId: "p2" }), false);

  // 2) 15 秒定时轮询：停留在新建页时每隔 15 秒触发一次 refresh()，且切走项目/退出新建/销毁时立即清掉旧定时器
  let nowMs = 1_000_000;
  let badge = { label: null, title: null, git: null };
  let ctx = { authenticated: true, creating: true, projectId: "alpha", authScope: "auth-1", nativeConnectionVersion: 1, selectionToken: 1 };
  const reads = [];
  const ctrl = auxMod.createNewChatBranchController({
    getContext: () => ctx,
    requestWorkspaceContext: (payload, signal) =>
      new Promise((resolve, reject) => {
        reads.push({ payload, signal, resolve, reject });
      }),
    onChange: next => {
      badge = next;
    },
    now: () => nowMs,
  });

  const intervals = new Map();
  let nextIntervalId = 1;
  const poller = auxMod.createNewChatBranchPoller({
    intervalMs: 15_000,
    onTick: () => void ctrl.refresh(),
    setIntervalFn: (fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn: id => {
      intervals.delete(id);
    },
  });

  // 首次读取 + 启动轮询
  const p1 = ctrl.refresh();
  poller.sync(true);
  assert.equal(intervals.size, 1, "处于新建页并选中项目时必须挂载 15 秒分支轮询定时器");
  assert.equal([...intervals.values()][0].ms, 15_000);
  reads[0].resolve({ ok: true, git: { branch: "main", detachedHead: null } });
  await p1;
  assert.equal(badge.label, "main");

  // 15 秒内触发不重复发请求；满 15 秒轮询 tick 刷新为 release/next
  nowMs += 10_000;
  [...intervals.values()][0].fn();
  assert.equal(reads.length, 1, "15 秒内轮询不重复启动 Git");
  nowMs += 5_000;
  [...intervals.values()][0].fn();
  assert.equal(reads.length, 2, "满 15 秒后轮询必须重新拉取当前分支");
  reads[1].resolve({ ok: true, git: { branch: "release/next", detachedHead: null } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(badge.label, "release/next");

  // 读取失败后切换项目再切回（selectionToken 递增），立即重新拉取而非沿用旧错
  ctx = { ...ctx, selectionToken: 2 };
  const pFail = ctrl.refresh();
  reads[2].reject(new Error("后台暂不可用"));
  await pFail;
  assert.equal(badge.label, "分支不可用");
  ctx = { ...ctx, selectionToken: 3 };
  const pRecover = ctrl.refresh();
  assert.equal(reads.length, 4, "重新打开/切回递增 selectionToken 后不得沿用 15 秒错误快照");
  reads[3].resolve({ ok: true, git: { branch: "hotfix/1", detachedHead: null } });
  await pRecover;
  assert.equal(badge.label, "hotfix/1");

  // 退出新建页或未选项目停止轮询并清空标签
  poller.sync(false);
  assert.equal(intervals.size, 0, "未选项目或离开新建页必须立即清理轮询定时器");
  ctx = { ...ctx, projectId: null };
  ctrl.refresh();
  assert.equal(badge.label, null);

  // 确认 useWorkspaceRootAux 源码已接入轮询与切项目 selectionToken 递增
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /createNewChatBranchPoller/, "useWorkspaceRootAux 必须接入 createNewChatBranchPoller 随轮询刷新新建页分支");
  assert.match(auxSrc, /shouldBumpNewChatBranchSelectionToken/, "useWorkspaceRootAux 必须使用 shouldBumpNewChatBranchSelectionToken 隔离切项目与重开");
});

// LP-0137：旧用例搬自 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:4636,4699,4867,5001,5029,5112,5163,5191,5362,5453,5567,6045
test("[LP-0137] Claude 额度刷新在途跨重置时间与 72h 过期立即转入历史态、缺失重置显示时间未知、预估两态与滚动动效", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const rollingMod = await server.ssrLoadModule("/src/workspace/conversation/RollingMetricNumber.tsx");

  let nowMs = Date.parse("2026-12-10T10:00:00Z");
  const timers = new Map();
  let nextTimerId = 1;
  const requests = [];
  const emitted = [];

  const ctrl = auxMod.createInstanceQuotaController({
    now: () => nowMs,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: nowMs + ms, delay: ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    isDocumentHidden: () => false,
    requestQuota: req =>
      new Promise((resolve, reject) => {
        requests.push({ req, resolve, reject });
      }),
    onChange: summary => {
      emitted.push(summary);
    },
  });

  const makeUsage = (used5 = 24, reset5DeltaMs = 90_000, used7 = 52) => ({
    source: "claude-native-usage",
    observedAtMs: nowMs,
    timeZone: "America/Los_Angeles",
    subscriptionType: "max",
    fiveHour: { usedPercentage: used5, resetsAt: new Date(nowMs + reset5DeltaMs).toISOString() },
    sevenDay: { usedPercentage: used7, resetsAt: Math.floor((nowMs + 3 * 86400_000) / 1000) },
  });
  const baseInput = {
    authScope: "auth-1",
    authenticated: true,
    connected: true,
    activeBackend: "claude",
    activeInstanceId: "claude:wsl:a",
    creating: false,
    selectedThreadId: "t-1",
    capabilities: { claudeSubscriptionUsage: true },
  };

  // 1) 首读成功：验证底栏 aria-label 不含「剩余」、按未取整比例保留 usedPercent、双时区与「时间未知」
  ctrl.sync(baseInput);
  assert.equal(requests.length, 1);
  requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "acc-1", usage: makeUsage(12.4, 90_000, 52) });
  await new Promise(r => setTimeout(r, 0));
  const s1 = emitted.at(-1);
  assert.ok(s1 && s1.windows.length === 2);
  assert.equal(s1.windows[0].remainingPercent, 88, "底栏剩余比例取整为 88%");
  assert.equal(s1.windows[0].usedPercent, 12.4, "内部必须保留未取整 usedPercentage 供预测反推");
  const headerMeta1 = auxMod.buildExternalQuotaHeaderMeta(s1, null, s1.windows, "", false);
  assert.match(headerMeta1.compactButtonAria, /5h 88%.*7d 48%/);
  assert.doesNotMatch(headerMeta1.compactButtonAria, /剩余/);
  assert.equal(headerMeta1.subscriptionBadge, "Max");

  // 缺失 resetsAt 且已消耗（>0%）显示「时间未知」并清空 title
  const missingMeta = auxMod.buildExternalQuotaWindowMeta(s1, { ...s1.windows[0], resetAtMs: null, usedPercent: 30 }, "仅此 WSL 本地原生日志", nowMs);
  assert.equal(missingMeta.resetCompact, "时间未知");
  assert.equal(missingMeta.resetTitle, "");

  // 2) C2-0255：61 秒后发起后台刷新（保持在途 pending），随后推进跨过 5h 重置时刻（+35s）
  nowMs += 61_000;
  ctrl.sync(baseInput);
  assert.equal(requests.length, 2, "60 秒后应发起后台刷新且处于在途 pending");
  const beforeResetEmitCount = emitted.length;
  // 找到对应重置时间（nowMs + 29_000）的定时器并推进触发
  const resetTimer = [...timers.values()].find(t => t.at <= Date.parse("2026-12-10T10:02:00Z"));
  assert.ok(resetTimer, "刷新在途时必须为窗口重置时刻安排定时器");
  nowMs = resetTimer.at + 10;
  resetTimer.cb();
  assert.equal(requests.length, 2, "刷新在途跨过重置时间不得并发第二请求");
  assert.ok(emitted.length > beforeResetEmitCount, "刷新在途跨过重置时间必须立即重新 emit 历史态快照");
  const sHist = emitted.at(-1);
  assert.equal(sHist.historical, true, "跨过重置时间必须立即转入 historical=true，不得伪造满额");
  assert.equal(sHist.windows[0].remainingPercent, 88, "转入历史态后保留 5h 原百分比");
  const histHeader = auxMod.buildExternalQuotaHeaderMeta(sHist, null, sHist.windows, "", false);
  assert.match(histHeader.compactButtonAria, /上次记录/, "历史态 aria-label 必须标明「上次记录」");

  // 2.1) 5h/7d 到点后（非 pending）必须立即绕过 60s 冷却强制刷新；若上游仍返回过期快照则按 15s 短重试追刷
  const makeResetUsage = (reset5DeltaMs, reset7DeltaMs, used5 = 100, used7 = 100) => ({
    source: "claude-native-usage",
    observedAtMs: nowMs,
    subscriptionType: "max",
    fiveHour: { usedPercentage: used5, resetsAt: new Date(nowMs + reset5DeltaMs).toISOString() },
    sevenDay: { usedPercentage: used7, resetsAt: new Date(nowMs + reset7DeltaMs).toISOString() },
  });
  requests[1].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    cacheStatus: { retryAfterMs: 55_000 },
    usage: makeResetUsage(10_000, 3 * 86400_000, 100, 20),
  });
  await new Promise(r => setTimeout(r, 0));
  const findTimer = predicate => {
    for (const [id, entry] of timers.entries()) {
      if (predicate(entry)) {
        timers.delete(id);
        return entry;
      }
    }
    return null;
  };
  const fiveHourResetTimer = findTimer(t => t.at === nowMs + 10_005);
  assert.ok(fiveHourResetTimer, "5h 窗口应排定精确重置时刻定时器");
  nowMs = fiveHourResetTimer.at + 5;
  fiveHourResetTimer.cb();
  assert.equal(requests.length, 3, "5h 刚跨过重置时间必须绕过 60s 冷却与旧 retryAfterMs 立即强制刷新");
  // 模拟上游短暂延迟仍返回已过期旧快照 -> 应进入 15s 短重试而非 60s
  requests[2].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: {
      source: "claude-native-usage",
      observedAtMs: nowMs - 15_000,
      historical: true,
      subscriptionType: "max",
      fiveHour: { usedPercentage: 100, resetsAt: new Date(nowMs - 5_000).toISOString() },
      sevenDay: { usedPercentage: 20, resetsAt: new Date(nowMs + 3 * 86400_000).toISOString() },
    },
  });
  await new Promise(r => setTimeout(r, 0));
  const retry15Timer = findTimer(t => t.at > nowMs && t.at <= nowMs + 16_000);
  assert.ok(retry15Timer, "上游仍返回已过期 5h 快照时必须按 15s 短重试排程");
  nowMs = retry15Timer.at + 5;
  retry15Timer.cb();
  assert.equal(requests.length, 4, "持续过期 15s 后必须再次刷新");
  // 模拟 7d 到期场景
  requests[3].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: makeResetUsage(3 * 3600_000, 8_000, 0, 100),
  });
  await new Promise(r => setTimeout(r, 0));
  const sevenDayResetTimer = findTimer(t => t.at === nowMs + 8_005);
  assert.ok(sevenDayResetTimer, "7d 窗口应排定精确重置时刻定时器");
  nowMs = sevenDayResetTimer.at + 5;
  sevenDayResetTimer.cb();
  assert.equal(requests.length, 5, "7d 刚跨过重置时间同样必须绕过 60s 冷却立即强制刷新");
  requests[4].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: makeResetUsage(3 * 3600_000, 7 * 86400_000, 0, 0),
  });
  await new Promise(r => setTimeout(r, 0));

  // 3) C2-0264：滚动数字动效首次无动画、同单位递增向上滚、递减向下滚、dispose 只取消对应节点、reduced-motion 禁用动画
  const makeFakeEl = tag => {
    const el = {
      tag,
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      attributes: new Map(),
      classList: {
        add: c => {
          if (!el.className.split(" ").includes(c)) el.className = `${el.className} ${c}`.trim();
        },
        remove: c => {
          el.className = el.className
            .split(" ")
            .filter(x => x && x !== c)
            .join(" ");
        },
      },
      setAttribute: (k, v) => el.attributes.set(k, String(v)),
      append: (...nodes) => el.children.push(...nodes),
      remove: () => {
        el.removed = true;
      },
      animate: (frames, opts) => {
        const anim = { target: el, frames, opts, cancelled: false, finished: new Promise(() => {}), cancel: () => (anim.cancelled = true) };
        anims.push(anim);
        return anim;
      },
    };
    return el;
  };
  const anims = [];
  const domEnv = { document: { createElement: makeFakeEl }, matchMedia: () => ({ matches: false }) };
  const tipState = {};
  const barState = {};
  rollingMod.syncRollingMetricNumber(tipState, "forecast", 53.5, auxMod.formatQuotaUsd, domEnv);
  rollingMod.syncRollingMetricNumber(barState, "5h", 76, String, domEnv);
  assert.equal(anims.length, 0, "首次展示不触发滚动动画");
  rollingMod.syncRollingMetricNumber(tipState, "forecast", 58.0, auxMod.formatQuotaUsd, domEnv);
  rollingMod.syncRollingMetricNumber(barState, "5h", 70, String, domEnv);
  assert.ok(anims.length > 0, "刷新数值后应触发滚动轨道动画");
  const barAnim = anims.at(-1);
  rollingMod.disposeRollingMetricNumbers(tipState);
  assert.equal(barAnim.cancelled, false, "关闭弹层释放弹层动画不得取消底栏滚动动画");

  const reducedAnims = [];
  const reducedEnv = {
    document: {
      createElement: tag => ({ ...makeFakeEl(tag), animate: () => reducedAnims.push(1) }),
    },
    matchMedia: () => ({ matches: true }),
  };
  const reducedState = {};
  rollingMod.syncRollingMetricNumber(reducedState, "forecast", 53.5, auxMod.formatQuotaUsd, reducedEnv);
  rollingMod.syncRollingMetricNumber(reducedState, "forecast", 58.0, auxMod.formatQuotaUsd, reducedEnv);
  assert.equal(reducedAnims.length, 0, "prefers-reduced-motion 下必须直接更新文本不启动动画");
  ctrl.dispose();
});

// LP-0350：旧用例搬自 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:5292
test("[LP-0350] Claude 等级随实例缓存恢复（60s 新鲜期短路不重发）、跟随新响应更新为 Pro、未返回时不沿用旧等级且按实例隔离", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");

  let nowMs = Date.parse("2026-12-10T10:00:00Z");
  const calls = [];
  const nextResponses = [];
  const controller = catalogMod.createComposerCatalogController({
    transport: {
      requestJson: async (apiPath, body) => {
        calls.push({ apiPath, body });
        return nextResponses.shift();
      },
      callJson: async () => ({}),
    },
    now: () => nowMs,
  });

  const makePayload = (subType, extra = {}) => ({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-tier",
    ...extra,
    usage: {
      source: "claude-native-usage",
      observedAtMs: nowMs,
      subscriptionType: subType,
      fiveHour: { usedPercentage: 24, resetsAt: new Date(nowMs + 2 * 3600_000).toISOString() },
      sevenDay: { usedPercentage: 52, resetsAt: new Date(nowMs + 3 * 86400_000).toISOString() },
    },
  });

  // 1) 首读通过 profile + usage 返回 max；60s 内再次调用 loadQuotaUsage 必须命中新鲜缓存不重发请求
  nextResponses.push(makePayload("max", { profile: { subscriptionType: "max", accountEmail: "u@example.com" } }));
  const snap1 = await controller.loadQuotaUsage({ backend: "claude", instanceId: "claude:wsl:a" });
  const memory = { accountScope: null, accountEmail: null, subscriptionType: null, details: {}, lastForecasts: {} };
  const parsed1 = auxMod.parseQuotaUsageSnapshot(snap1, memory, nowMs);
  assert.equal(auxMod.formatQuotaSubscriptionBadge(parsed1.subscriptionType, "claude"), "Max");
  assert.equal(calls.length, 1);

  nowMs += 30_000;
  const cachedSnap = await controller.loadQuotaUsage({ backend: "claude", instanceId: "claude:wsl:a" });
  assert.equal(calls.length, 1, "60 秒新鲜期内再次读取同实例额度必须复用缓存，不得重复发 /api/read/claudeUsage");
  assert.equal(auxMod.formatQuotaSubscriptionBadge(auxMod.parseQuotaUsageSnapshot(cachedSnap, memory, nowMs).subscriptionType, "claude"), "Max");

  // 2) 超过 60s 刷新：新响应仅在 usage.subscriptionType 返回 "pro"（无 profile 字段），不得被旧 profile.subscriptionType="max" 遮盖
  nowMs += 31_000;
  nextResponses.push(makePayload("pro"));
  const snap2 = await controller.loadQuotaUsage({ backend: "claude", instanceId: "claude:wsl:a" });
  assert.equal(calls.length, 2);
  const parsed2 = auxMod.parseQuotaUsageSnapshot(snap2, memory, nowMs);
  assert.equal(
    auxMod.formatQuotaSubscriptionBadge(parsed2.subscriptionType, "claude"),
    "Pro",
    "新响应 usage.subscriptionType='pro' 必须更新为 Pro，不能被旧 profile 遮盖",
  );
  assert.equal(memory.subscriptionType, "pro");

  // 3) 再次超过 60s 刷新：新响应 subscriptionType 为 null（无等级），必须隐藏且清零 memory.subscriptionType，不得沿用旧 Max/Pro
  nowMs += 61_000;
  nextResponses.push(makePayload(null));
  const snap3 = await controller.loadQuotaUsage({ backend: "claude", instanceId: "claude:wsl:a" });
  const parsed3 = auxMod.parseQuotaUsageSnapshot(snap3, memory, nowMs);
  assert.equal(parsed3.subscriptionType, null, "新响应未返回等级时必须隐藏，不得沿用旧 Max/Pro");
  assert.equal(auxMod.formatQuotaSubscriptionBadge(parsed3.subscriptionType, "claude"), "");
  assert.equal(memory.subscriptionType, null, "等级缺失时 memory.subscriptionType 必须清零");
  assert.equal(parsed3.windows.length, 2, "等级缺失不影响有效额度窗口展示");

  // 4) 另一实例按实例严格隔离，不读取旧实例缓存
  assert.equal(controller.getCachedQuotaUsage("claude", "claude:wsl:another"), null, "另一实例不得显示旧实例的等级与额度缓存");
});

// LP-0510：旧用例搬自 scripts/conversation-pane-dom.test.mjs:4204
test("[LP-0510] 提示词优化 OPT-001 空目录缓存即时生效、后台核对保留当前选择与 ComposerAuxBars 模型 Select 接通自定义手填", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");

  // 1) ComposerAuxBars 中优化模型 Select 必须传入 selectCustomOption 以支持目录外及空目录手填模型名称
  assert.match(
    auxBarsSrc,
    /id="prompt-optimization-model"[\s\S]*?selectCustomOption=\{/,
    "LP-0510：ComposerAuxBars 的 #prompt-optimization-model Select 必须接通 selectCustomOption",
  );

  // 2) 空目录缓存快照（cached.models = []）也应即时进入缓存展示并提示“所选实例未返回可用模型…”，不空等网络
  let resolveNetwork;
  let sawLoadingModels = false;
  let resolveCacheApplied;
  let rejectCacheApplied;
  const cacheAppliedTimer = setTimeout(() => rejectCacheApplied(new Error("等待空目录缓存快照应用超时")), 3000);
  const waitCacheApplied = new Promise((resolve, reject) => {
    resolveCacheApplied = () => {
      clearTimeout(cacheAppliedTimer);
      resolve();
    };
    rejectCacheApplied = reject;
  });
  const engine = auxMod.createPromptOptimizationDialogEngine({
    sharedSettings: {
      getSnapshot: () => ({ ready: true, revision: 1, epoch: "e1", settings: { promptOptimization: { instanceId: "codex:local", model: "" } } }),
      subscribe: () => () => {},
      refreshSharedSettings: async () => ({ ok: true }),
      saveSharedSettings: async () => ({ ok: true }),
    },
    getInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
    getReadOnly: () => false,
    getSettingsSupported: () => true,
    getIsAndroidContainer: () => false,
    fetchDefaults: async () => ({
      defaults: {
        instanceId: "codex:local",
        model: "",
        reasoningEffort: "medium",
        style: "concise",
        includeRecentContext: false,
        prompts: { concise: "c", structured: "s", coding: "d" },
      },
    }),
    readCachedModels: async () => ({ models: [], defaultModel: "" }),
    fetchModelsFromServer: () =>
      new Promise(resolve => {
        resolveNetwork = resolve;
      }),
    showNotice: () => {},
    onChange: state => {
      if (state.loadingModels) {
        sawLoadingModels = true;
      } else if (sawLoadingModels) {
        resolveCacheApplied();
      }
    },
  });

  const openPromise = engine.open();
  try {
    await waitCacheApplied;
    const mid = engine.getState();
    assert.equal(mid.loadingModels, false, "命中空目录缓存快照后必须立即结束 loadingModels，允许用户手填模型名称");
    assert.equal(mid.modelSelection.options[0]?.label, "选择模型或输入名称");
    assert.equal(mid.statusText, "所选实例未返回可用模型，可手动输入模型名称或检查该实例 CLI。");
    resolveNetwork({ models: [{ id: "gpt-6-luna", displayName: "GPT-6 Luna" }], defaultModel: "gpt-6-luna", allowUltra: true });
    await openPromise;
    assert.equal(engine.getState().modelSelection.value, "gpt-6-luna");
  } finally {
    clearTimeout(cacheAppliedTimer);
    engine.dispose();
  }
});

// LP-0512：旧用例搬自 scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:2480
test("[LP-0512] 提示词优化弹窗：手填自定义模型选项校验、恢复默认回焦 textarea 与保留 W5(UIP-0220) 上下文新版文案", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const server = await getComposerSsrServer();
  const selectMod = await server.ssrLoadModule(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"));
  const auxBarsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");

  // 1) Select + buildPromptOptimizationCustomModelOption 联动：手填合法名称生成「使用此模型名称」选项，超 256 字或含 \0 返回 null
  const customOpt = auxMod.buildPromptOptimizationCustomModelOption("  my-custom-model-v1  ");
  assert.deepEqual(customOpt, { value: "my-custom-model-v1", label: "my-custom-model-v1", description: "使用此模型名称" });
  assert.equal(auxMod.buildPromptOptimizationCustomModelOption("a".repeat(257)), null);
  assert.equal(auxMod.buildPromptOptimizationCustomModelOption("bad\0model"), null);
  const filtered = selectMod.resolveSelectFilteredOptions({
    options: [{ value: "gpt-6-luna", label: "GPT-6 Luna" }],
    appliedQuery: "my-custom-model-v1",
    selectCustomOption: auxMod.buildPromptOptimizationCustomModelOption,
  });
  assert.ok(
    filtered.filteredRegularOptions.some(o => o.value === "my-custom-model-v1" && o.description === "使用此模型名称"),
    "Select 必须通过 selectCustomOption 产出目录外手填模型候选项",
  );

  // 2) ComposerAuxBars 恢复默认按钮点击后必须回焦系统提示词 textarea，且保持 W5 UIP-0220 上下文新版文案不动
  assert.match(auxBarsSrc, /结合近期对话上下文/, "W5 (UIP-0220)：必须保留新版上下文开关标题文案");
  assert.match(auxBarsSrc, /携带本会话近期消息辅助补全意图/, "W5 (UIP-0220)：必须保留新版上下文开关副文案");
  assert.match(auxBarsSrc, /ref=\{dialog\.textareaRef\}|textareaRef/, "LP-0512：系统提示词 textarea 必须绑定 ref 以支持恢复默认后回焦");

  // 3) 校验触发恢复默认回调会调用 focusTextarea 钩子（等价 textarea.focus()）
  let focusedCount = 0;
  assert.equal(typeof auxMod.focusPromptOptimizationTextarea, "function", "LP-0512 必须导出 focusPromptOptimizationTextarea 供恢复默认后回焦");
  auxMod.focusPromptOptimizationTextarea({
    focus: () => {
      focusedCount += 1;
    },
  });
  assert.equal(focusedCount, 1, "点击恢复默认后必须触发 textarea.focus()");
});

// LP-0513：旧用例搬自 scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:2540
test("[LP-0513] 提示词优化首读与重试完成后自动聚焦模型（禁用时聚焦实例）控件及错误重试链路", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.focusInitialPromptOptimizationControl, "function", "LP-0513 必须导出 focusInitialPromptOptimizationControl");

  const calls = [];
  const mkBtn = (id, disabled) => ({
    id,
    disabled,
    focus: () => calls.push(id),
  });
  // 模型控件可用时聚焦 #prompt-optimization-model
  const docEnabled = {
    getElementById: id => (id === "prompt-optimization-model" ? mkBtn(id, false) : id === "prompt-optimization-instance" ? mkBtn(id, false) : null),
  };
  assert.equal(auxMod.focusInitialPromptOptimizationControl(docEnabled), "prompt-optimization-model");
  assert.deepEqual(calls, ["prompt-optimization-model"]);

  // 模型控件禁用时回退聚焦 #prompt-optimization-instance
  const calls2 = [];
  const docDisabled = {
    getElementById: id => ({
      id,
      disabled: id === "prompt-optimization-model",
      focus: () => calls2.push(id),
    }),
  };
  assert.equal(auxMod.focusInitialPromptOptimizationControl(docDisabled), "prompt-optimization-instance");
  assert.deepEqual(calls2, ["prompt-optimization-instance"]);

  // 确认 usePromptOptimizationDialogController 在首读/重试完成进入 ready && !loadingModels 时调用 focusInitialPromptOptimizationControl
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /focusInitialPromptOptimizationControl\(/, "usePromptOptimizationDialogController 必须在首读完成后自动聚焦模型或实例控件");
});

// LP-0544：旧用例搬自 scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:2613
test("[LP-0544] 提示词优化触发全分支：空输入/10万字拦截、model_required 分端处理、未确认安抚文案与后台会话失败前缀", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");

  // 1) 回执未确认（receipt.state !== "completed" 且无服务端 message）默认返回“未能确认提示词优化请求，原输入未改动”
  const unconfirmedCtrl = catalogMod.createComposerCatalogController({
    transport: {
      requestJson: async () => ({}),
      callJson: async () => ({ state: "unknown", result: {} }),
    },
  });
  const unconfirmedRes = await unconfirmedCtrl.optimizePrompt({ input: "测试提示词", requestId: "req-unconfirmed" });
  assert.equal(unconfirmedRes.status, "failed");
  assert.equal(unconfirmedRes.message, "未能确认提示词优化请求，原输入未改动", "回执未确认必须携带「原输入未改动」安抚文案");

  // 2) 后台会话失败必须加前缀“原会话提示词优化失败：”，前台失败不加前缀
  assert.equal(typeof auxMod.formatPromptOptimizationFailureNotice, "function", "LP-0544 必须导出 formatPromptOptimizationFailureNotice");
  assert.equal(
    auxMod.formatPromptOptimizationFailureNotice("未能确认提示词优化请求，原输入未改动", { isForeground: true }),
    "未能确认提示词优化请求，原输入未改动",
  );
  assert.equal(
    auxMod.formatPromptOptimizationFailureNotice("未能确认提示词优化请求，原输入未改动", { isForeground: false }),
    "原会话提示词优化失败：未能确认提示词优化请求，原输入未改动",
  );
  assert.equal(auxMod.formatPromptOptimizationFailureNotice("", { isForeground: false }), "原会话提示词优化失败：提示词优化失败，原输入未改动");

  // 3) model_required 四端处理：PC/Windows 自动打开设置弹窗带底栏引导，手机/Android 弹 PC 端设置提示
  const pcOpened = [];
  const pcNotices = [];
  assert.equal(
    auxMod.handlePromptOptimizationModelRequired({
      isAndroidContainer: false,
      isMobileViewport: false,
      readOnly: false,
      settingsSupported: true,
      onOpenSettings: s => pcOpened.push(s),
      showNotice: (m, e) => pcNotices.push({ m, e }),
    }),
    true,
  );
  assert.deepEqual(pcOpened, ["请先选择提示词优化的会话实例和模型，保存后即可使用。"]);
  assert.equal(pcNotices.length, 0);

  const mobileNotices = [];
  assert.equal(
    auxMod.handlePromptOptimizationModelRequired({
      isAndroidContainer: true,
      isMobileViewport: true,
      readOnly: false,
      settingsSupported: true,
      onOpenSettings: () => assert.fail("手机/Android 端不得自动弹出设置弹窗"),
      showNotice: (m, e) => mobileNotices.push({ m, e }),
    }),
    false,
  );
  assert.deepEqual(mobileNotices, [{ m: "请先在 PC 端打开提示词优化设置选择会话实例和模型", e: true }]);

  // 4) 确认 useWorkspaceRootAux 在优化失败提示处接入了 formatPromptOptimizationFailureNotice
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /formatPromptOptimizationFailureNotice\(/, "useWorkspaceRootAux 必须按前后台会话区分提示词优化失败前缀");
});

// LP-0835：旧实现 ref/assets/harness/ui/tooltip.js:5-160 & 旧用例 10-workspace-metrics-prosemirror.case.mjs:1470
test("[LP-0835] 编辑区与底栏提示统一接入主题化 300ms Tooltip 并抑制原生 title，保留需求注释与异步状态更新", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [auxMod, attMod, bannersMod, chipsMod, footerMod, menuMod, toolbarMod, uiMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerChipsBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerAutocompleteMenu.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx"),
    server.ssrLoadModule("/../../packages/elves-ui/src/primitives/Tooltip.tsx"),
  ]);

  assert.equal(uiMod.HOVER_POPUP_DELAY_MS, 300, "输入区 hover 气泡必须至少延迟 300ms 后显示");

  // 1) 原需求注释与 6 份编辑区源码均接入 ComposerHoverTooltip（AST 校验 import 与 JSX 嵌套）
  const convRelDir = "apps/elves-workspace/src/workspace/conversation";
  const targetFiles = [
    "ComposerAuxBars.tsx",
    "ComposerAttachmentsBar.tsx",
    "ComposerBanners.tsx",
    "ComposerChipsBar.tsx",
    "ComposerFooterBar.tsx",
    "ComposerAutocompleteMenu.tsx",
  ];
  const asts = Object.fromEntries(targetFiles.map(file => [file, parseTsxAst(`${convRelDir}/${file}`)]));
  for (const file of targetFiles) {
    assert.ok(hasImportName(asts[file], "./ComposerToolbarMenus", "ComposerHoverTooltip"), `${file} 必须导入 ComposerHoverTooltip`);
    assert.ok(findJsxOpenings(asts[file], el => getMemberPath(el.name) === "ComposerHoverTooltip").length > 0, `${file} 必须使用 ComposerHoverTooltip 包裹提示目标`);
  }
  assert.ok(
    Object.values(asts).some(ast =>
      ast.sourceText.includes("用户要求 hover 信息跟随 Codex 配色；浏览器原生 title 无法应用网页主题，编辑区改用可访问的普通提示层。（LP-0835 按 6072e9be6 恢复）"),
    ),
    "LP-0835 必须恢复 ui/tooltip.js:6 原需求注释",
  );

  // 2) 各文件核心节点包裹校验（AST 祖先链精确核对）
  const assertWrappedInTooltip = (file, pred, msg) => {
    const ast = asts[file];
    const consts = collectConstStrings(ast);
    const hits = findJsxOpenings(ast, el => pred(el, getJsxClassText(el, consts)));
    assert.ok(hits.some(el => isInsideJsxTag(ast, el, "ComposerHoverTooltip")), msg);
  };
  const hasRole = (el, role) => getJsxAttrString(el, "data-role") === role;
  assertWrappedInTooltip("ComposerAuxBars.tsx", el => hasRole(el, "prompt-optimize-btn"), "提示词优化按钮必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAuxBars.tsx", (_el, cls) => hasClassToken(cls, "prompt-optimization-settings-status"), "优化设置状态文案必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAuxBars.tsx", el => hasRole(el, "composer-fast-toggle"), "Fast 开关必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAttachmentsBar.tsx", (_el, cls) => hasClassToken(cls, "composer-video-preview-trigger"), "视频附件预览必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAttachmentsBar.tsx", (_el, cls) => hasClassToken(cls, "composer-local-attachment-icon"), "文件/文件夹附件图标必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAttachmentsBar.tsx", el => el.name?.name === "figcaption", "附件标题 figcaption 必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerAttachmentsBar.tsx", (_el, cls) => hasClassToken(cls, "composer-attachment-remove"), "附件移除按钮必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerBanners.tsx", el => hasRole(el, "clear-new-chat-project"), "清除项目按钮必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerBanners.tsx", el => hasRole(el, "new-chat-git-branch"), "Git 分支徽章必须包裹 ComposerHoverTooltip");
  assert.ok(
    findJsxOpenings(asts["ComposerChipsBar.tsx"], el => getMemberPath(el.name) === "ComposerHoverTooltip" && getMemberPath(getJsxAttrValueNode(el, "disabled")) === "effectiveOpen").length > 0,
    "引用胶囊必须包裹 ComposerHoverTooltip 且预览展开时禁用悬停",
  );
  assertWrappedInTooltip("ComposerChipsBar.tsx", el => getJsxAttr(el, "data-file-mention-path") !== null, "文件引用芯片必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerChipsBar.tsx", el => getJsxAttr(el, "data-skill-name") !== null, "Skill 芯片必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerFooterBar.tsx", el => el.name?.name === "strong" && getMemberPath(getJsxAttrValueNode(el, "title")) === "detailTitle", "Token 统计详情标题必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerFooterBar.tsx", (_el, cls) => hasClassToken(cls, "claude-usage-group-tab"), "额度分组 Tab 必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerFooterBar.tsx", el => hasRole(el, "quota-account-email"), "额度弹层账号邮箱必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerFooterBar.tsx", el => hasRole(el, "quota-email-toggle"), "额度弹层邮箱显隐按钮必须包裹 ComposerHoverTooltip");
  assertWrappedInTooltip("ComposerFooterBar.tsx", (_el, cls) => hasClassToken(cls, "claude-usage-subscription"), "额度弹层订阅徽章必须包裹 ComposerHoverTooltip");

  const footerAst = asts["ComposerFooterBar.tsx"];
  const quotaStatsEl = findJsxOpenings(footerAst, el => hasClassToken(getJsxClassText(el), "claude-usage-stats"))[0];
  assert.ok(quotaStatsEl, "必须存在 .claude-usage-stats 额度统计容器");
  const quotaStatsJsx = footerAst.parents.get(quotaStatsEl);
  assert.equal(findJsxOpenings({ program: quotaStatsJsx }, el => getMemberPath(el.name) === "ComposerHoverTooltip").length, 0, "额度弹窗已消耗与预估总额度不得包裹悬停气泡 Tooltip");
  assert.equal(findJsxOpenings({ program: quotaStatsJsx }, el => getJsxAttr(el, "title") !== null).length, 0, "额度弹窗已消耗与预估总额度不得透传原生 title 提示");
  const quotaKinds = findJsxOpenings({ program: quotaStatsJsx }, el => getMemberPath(el.name) === "QuotaMetricBadge").map(el => getJsxAttrString(el, "kind"));
  assert.ok(quotaKinds.includes("consumed") && quotaKinds.includes("forecast"), "额度已消耗与预测指标必须保留渲染");

  for (const [kind, expectedLabel] of [
    ["consumed", "已消耗"],
    ["forecast", "预估总额度"],
  ]) {
    const html = renderToStaticMarkup(React.createElement(footerMod.QuotaMetricBadge, { kind, cost: 11.98, tokens: 77_222_289 }));
    assert.doesNotMatch(html, /\btitle=/, `${expectedLabel} 未传 title 时不得渲染原生 title 属性`);
    assert.match(html, new RegExp(`aria-label="${expectedLabel}`), `${expectedLabel} 必须保留无障碍 aria-label`);
  }
  const resetSpan = findJsxOpenings(footerAst, el => hasClassToken(getJsxClassText(el), "claude-usage-reset"))[0];
  assert.ok(resetSpan && isInsideJsxTag(footerAst, resetSpan, "ComposerHoverTooltip"), "额度重置时间必须包裹 ComposerHoverTooltip");
  let resetTip = null;
  let curAnc = footerAst.parents.get(resetSpan);
  while (curAnc) {
    if (curAnc.type === "JSXElement" && getMemberPath(curAnc.openingElement?.name) === "ComposerHoverTooltip") {
      resetTip = curAnc.openingElement;
      break;
    }
    curAnc = footerAst.parents.get(curAnc);
  }
  const resetPopupCls = getJsxAttrString(resetTip, "popupClassName") || "";
  for (const tok of ["w-max", "max-w-[min(420px,calc(100vw-16px))]", "whitespace-pre-line", "tabular-nums"]) {
    assert.ok(hasClassToken(resetPopupCls, tok), `额度重置时间 Tooltip 必须包含 ${tok}`);
  }

  const toolbarPartsAst = parseTsxAst(`${convRelDir}/ComposerToolbarMenusParts.tsx`);
  assert.ok(
    findCalls(toolbarPartsAst, c => getMemberPath(c.callee) === "content.includes" && getStaticStringValue(c.arguments[0]) === "\n").length > 0 &&
      toolbarPartsAst.sourceText.includes('"whitespace-pre-line"'),
    "ComposerHoverTooltip 针对含换行符的多行文案必须自动透传 whitespace-pre-line",
  );
  assert.ok(
    findJsxOpenings(toolbarPartsAst, el => getMemberPath(el.name) === "Tooltip" && getJsxAttrString(el, "side") === "top" && getJsxAttr(el, "anchorToTrigger") !== null).length > 0,
    "ComposerHoverTooltip 必须启用 anchorToTrigger 与 side='top'",
  );
  const tooltipPrimAst = parseTsxAst("packages/elves-ui/src/primitives/Tooltip.tsx");
  let hasAnchorGuard = false;
  walkAst(tooltipPrimAst.program, n => {
    if (n.type === "IfStatement" && astNodeText(tooltipPrimAst, n.test).includes("anchorToTrigger") && astNodeText(tooltipPrimAst, n.test).includes("sideHoverPoint") && astNodeText(tooltipPrimAst, n.consequent).includes("return undefined")) {
      hasAnchorGuard = true;
    }
  });
  assert.ok(hasAnchorGuard, "Tooltip 启用 anchorToTrigger 时不得回退使用侧边会话鼠标指针虚拟锚点");

  const rootAuxMod = await server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts");
  const nowRefMs = Date.UTC(2026, 11, 21, 9, 58, 0);
  const resetRefMs = Date.UTC(2026, 11, 22, 1, 0, 0);
  const multiTzHover = rootAuxMod.formatQuotaResetHoverTitle(resetRefMs, "America/Los_Angeles", false, nowRefMs);
  const hoverLines = multiTzHover.split("\n");
  assert.equal(hoverLines[0], "15小时2分钟", "额度重置 hover 首行应为详细中文倒计时");
  assert.match(hoverLines[1] ?? "", /^2026-12-21 17:00 GMT-8（America\/Los_Angeles）$/, "次行应为目标实例重置时间与 IANA 时区单行文案");
  assert.equal(
    rootAuxMod.formatQuotaResetHoverTitle(resetRefMs, "PST8PDT", false, nowRefMs),
    "",
    "非 IANA 时区标识（如 PST8PDT）必须返回空串以触发未知时区兜底",
  );
  assertWrappedInTooltip("ComposerAutocompleteMenu.tsx", (_el, cls) => hasClassToken(cls, "skill-option"), "Slash 技能选项必须包裹 ComposerHoverTooltip");

  // 3) 运行时原生 title 抑制与恢复（对应 10-workspace-metrics-prosemirror.case.mjs:1481-1514）
  const attrs = new Map([["title", "本会话 Fast 已关闭，点击开启"]]);
  const triggerEl = {
    hasAttribute: k => attrs.has(k),
    getAttribute: k => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  };
  const savedFast = toolbarMod.suppressNativeTitleForTooltip(triggerEl);
  assert.equal(savedFast, "本会话 Fast 已关闭，点击开启");
  assert.equal(triggerEl.hasAttribute("title"), false, "悬停/等待期间不得保留原生 title");
  toolbarMod.restoreNativeTitleForTooltip(triggerEl, "本会话 Fast 已开启，点击关闭");
  assert.equal(triggerEl.getAttribute("title"), "本会话 Fast 已开启，点击关闭", "移出后恢复最新状态文案");

  // 4) SSR 渲染健全性：Fast/附件/分支/引用/底栏/Slash 均正常渲染且不泄露非法结构
  const fastOffHtml = renderToStaticMarkup(React.createElement(auxMod.FastModeToggle, { enabled: false, onToggle: () => {} }));
  const fastOnHtml = renderToStaticMarkup(React.createElement(auxMod.FastModeToggle, { enabled: true, onToggle: () => {} }));
  assert.ok(fastOffHtml.includes('title="本会话 Fast 已关闭，点击开启"'));
  assert.ok(fastOnHtml.includes('title="本会话 Fast 已开启，点击关闭"'));
  const attHtml = renderToStaticMarkup(
    React.createElement(attMod.ComposerAttachmentsBar, {
      attachments: [
        { id: "v1", kind: "video", name: "demo.mp4", path: "demo.mp4" },
        { id: "f1", kind: "file", name: "notes.txt", path: "docs/notes.txt" },
      ],
      onRemoveAttachment: () => {},
      onPreviewVideo: () => {},
    }),
  );
  assert.ok(attHtml.includes('title="预览视频 demo.mp4"'));
  assert.ok(attHtml.includes("<figcaption") && attHtml.includes(">notes.txt</figcaption>"));
  assert.ok(attHtml.includes('title="移除视频"'));
  const branchHtml = renderToStaticMarkup(
    React.createElement(bannersMod.NewChatCreationBar, {
      projects: [{ id: "p1", name: "Proj" }],
      selectedProjectId: "p1",
      gitBranch: "main",
      instances: [],
      selectedInstanceId: "",
      onProjectChange: () => {},
    }),
  );
  assert.ok(branchHtml.includes('title="当前分支：main"'));
  assert.ok(branchHtml.includes('title="不在项目中工作"'));
  const chipsHtml = renderToStaticMarkup(
    React.createElement(chipsMod.ComposerChipsBar, {
      fileMentions: [{ path: "src/app.ts", isDir: false }],
      skills: [{ name: "audit", path: "/skills/audit" }],
      inlineQuotes: [],
      quotes: [{ id: "q1", kind: "file", title: "app.ts", sourcePath: "src/app.ts", text: "code" }],
      goalMode: false,
      scheduledAtMs: null,
      disabled: false,
      hasProseMirror: false,
    }),
  );
  assert.ok(chipsHtml.includes('title="src/app.ts"'));
  assert.ok(chipsHtml.includes('title="audit"'));
  const metricsHtml = renderToStaticMarkup(
    React.createElement(footerMod.ComposerMetricsStrip, {
      metrics: { source: "codex-rollout", tokensPerSecond: 12, turnTokens: 500, totalTokens: 1500 },
    }),
  );
  assert.doesNotMatch(metricsHtml, /data-role="composer-metrics-trigger"[^>]*\stitle="/, "底栏 Token 统计入口保持仅点击触发、不写原生 title");
  const slashHtml = renderToStaticMarkup(
    React.createElement(menuMod.ComposerAutocompleteMenu, {
      activeQuery: { trigger: "/", start: 0, end: 1, raw: "/", query: "" },
      slashItems: [{ id: "s1", kind: "skill", name: "review", description: "代码审查技能" }],
      activeIndex: 0,
      onActiveIndexChange: () => {},
      onSelectSlashItem: () => {},
      onSelectFileMention: () => {},
    }),
  );
  assert.doesNotMatch(slashHtml, /skill-option[^>]*\stitle="/, "Slash 技能补全选项不得设置浏览器原生 title");
  const atHtml = renderToStaticMarkup(
    React.createElement(menuMod.ComposerAutocompleteMenu, {
      activeQuery: { trigger: "@", start: 0, end: 1, raw: "@", query: "" },
      workspaceFiles: [{ path: "src/index.ts", isDir: false }],
      activeIndex: 0,
      onActiveIndexChange: () => {},
      onSelectSlashItem: () => {},
      onSelectFileMention: () => {},
    }),
  );
  assert.doesNotMatch(atHtml, /file-mention-option[^>]*\stitle="/, "@ 文件补全选项继续禁止 hover title");
});

// LP-0146：旧用例搬自 scripts/harness-ui-state/12-instances-ui-components.case.mjs:877,899,920,946,1803（来源 C8 fix 6e065cf2f）
test("[LP-0146] 任务清单滚轮/触摸边界交接（小数像素、行列页换算、越界后段交接、换会话停惯性、释放清理）与用量数字同/跨单位滚动", async () => {
  const server = await getComposerSsrServer();
  const scrollMod = await server.ssrLoadModule("/src/workspace/conversation/taskPlanScroll.ts");
  const rollingMod = await server.ssrLoadModule("/src/workspace/conversation/RollingMetricNumber.tsx");

  const runWithTaskPlanHarness = fn => {
    class FakeNode {
      constructor(parent = null) {
        this.parentElement = parent;
        this.isConnected = true;
        this.open = true;
        this.clientHeight = 120;
        this.scrollHeight = 600;
        this.top = 0;
        this.listeners = new Map();
        const classes = new Set();
        this.classList = {
          add: v => classes.add(v),
          remove: v => classes.delete(v),
          contains: v => classes.has(v),
        };
      }
      get scrollTop() {
        return this.top;
      }
      set scrollTop(v) {
        this.top = Math.round(Math.max(0, Math.min(this.scrollHeight - this.clientHeight, v)));
      }
      addEventListener(name, cb) {
        this.listeners.set(name, cb);
      }
      removeEventListener(name, cb) {
        if (this.listeners.get(name) === cb) this.listeners.delete(name);
      }
      contains(node) {
        for (; node; node = node.parentElement) if (node === this) return true;
        return false;
      }
      closest() {
        for (let node = this; node; node = node.parentElement) if (node.plan) return node;
        return null;
      }
      getBoundingClientRect() {
        return this.plan ? { top: 150, bottom: 270 } : { top: 0, bottom: 300 };
      }
    }
    let now = 0;
    let scope = 1;
    let frameId = 0;
    const root = new FakeNode();
    const list = new FakeNode(new FakeNode(root));
    const frames = new Map();
    const deltas = [];
    root.clientHeight = 300;
    root.scrollHeight = 1800;
    root.scrollTop = 500;
    list.plan = true;
    list.scrollTop = 160;
    const windowObj = new FakeNode();
    const documentObj = new FakeNode();
    documentObj.hidden = false;
    windowObj.getSelection = () => ({ isCollapsed: true });

    const orig = {
      perfNow: performance.now,
      Element: globalThis.Element,
      window: globalThis.window,
      document: globalThis.document,
      getComputedStyle: globalThis.getComputedStyle,
      raf: globalThis.requestAnimationFrame,
      caf: globalThis.cancelAnimationFrame,
    };
    performance.now = () => now;
    globalThis.Element = FakeNode;
    globalThis.window = windowObj;
    globalThis.document = documentObj;
    globalThis.getComputedStyle = node => ({ overflowY: node.overflow || "visible", lineHeight: "20px", fontSize: "14px" });
    globalThis.requestAnimationFrame = cb => {
      frames.set(++frameId, cb);
      return frameId;
    };
    globalThis.cancelAnimationFrame = id => frames.delete(id);

    const controller = scrollMod.mountTaskPlanScroll(root, {
      getScope: () => String(scope),
      onConversationScroll: delta => deltas.push(delta),
    });
    const wheel = (deltaY, options = {}) => {
      const event = {
        target: list,
        deltaY,
        deltaX: 0,
        deltaMode: 0,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...options,
      };
      root.listeners.get("wheel")?.(event);
      return event;
    };
    const touch = (type, y, options = {}) => {
      const event = {
        target: list,
        touches: type === "touchend" ? [] : [{ identifier: 1, clientX: 80, clientY: y }],
        defaultPrevented: false,
        ...options,
      };
      root.listeners.get(type)?.(event);
      return event;
    };
    try {
      fn({
        root,
        list,
        window: windowObj,
        document: documentObj,
        frames,
        deltas,
        controller,
        wheel,
        touch,
        advance: ms => (now += ms),
        nextScope: () => ++scope,
        frame() {
          now += 16;
          const pending = [...frames.values()];
          frames.clear();
          pending.forEach(cb => cb(now));
        },
        handled: event => scrollMod.taskPlanScrollHandled(event),
        node: parent => new FakeNode(parent),
      });
    } finally {
      controller.dispose();
      performance.now = orig.perfNow;
      globalThis.Element = orig.Element;
      globalThis.window = orig.window;
      globalThis.document = orig.document;
      globalThis.getComputedStyle = orig.getComputedStyle;
      globalThis.requestAnimationFrame = orig.raf;
      globalThis.cancelAnimationFrame = orig.caf;
    }
  };

  // 1) 原样搬运 12-instances-ui-components.case.mjs:877（9 asserts）
  runWithTaskPlanHarness(h => {
    h.list.scrollTop = 460;
    assert.equal(h.wheel(80).defaultPrevented, true);
    assert.equal(h.list.scrollTop, 480);
    assert.equal(h.root.scrollTop, 560);
    assert.deepEqual(h.deltas, [60]);
    h.wheel(-40);
    assert.equal(h.list.scrollTop, 480);
    assert.equal(h.root.scrollTop, 520);
    h.advance(251);
    h.wheel(-40);
    assert.equal(h.list.scrollTop, 440);
    assert.equal(h.root.scrollTop, 520);
    h.list.scrollTop = 460;
    h.wheel(80);
    h.nextScope();
    h.wheel(-40);
    assert.equal(h.list.scrollTop, 440, "新会话不能继承前次交给外层的状态");
  });

  // 2) 原样搬运 12-instances-ui-components.case.mjs:899（小数累计 + 行/页换算 + 修饰键/横向/不可取消/已阻止/其他可滚子控件放行）
  runWithTaskPlanHarness(h => {
    for (let i = 0; i < 4; i++) h.wheel(0.25);
    assert.equal(h.list.scrollTop, 161, "不能把四次小数位移都舍入丢弃");
    h.wheel(2, { deltaMode: 1 });
    assert.equal(h.list.scrollTop, 201);
    h.wheel(1, { deltaMode: 2 });
    assert.equal(h.list.scrollTop, 321);
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { deltaX: 100 }, { cancelable: false }, { defaultPrevented: true }]) {
      const before = h.list.scrollTop;
      const event = h.wheel(40, options);
      assert.equal(h.list.scrollTop, before);
      assert.equal(h.handled(event), false);
    }
    const code = h.node(h.root);
    code.overflow = "auto";
    assert.equal(h.wheel(50, { target: code }).defaultPrevented, false);
    assert.equal(h.root.scrollTop, 500);
  });

  // 3) 原样搬运 12-instances-ui-components.case.mjs:920（触摸越界仅交接后段 + 换会话中止惯性）
  runWithTaskPlanHarness(h => {
    h.touch("touchstart", 240);
    h.advance(16);
    const first = h.touch("touchmove", 200);
    assert.equal(h.list.scrollTop, 200);
    assert.equal(h.root.scrollTop, 500);
    assert.equal(h.handled(first), true);
    h.advance(16);
    h.touch("touchmove", 100);
    assert.equal(h.list.scrollTop, 250);
    assert.equal(h.root.scrollTop, 550);
    assert.deepEqual(h.deltas, [50]);
    h.advance(16);
    h.touch("touchmove", 120);
    assert.equal(h.list.scrollTop, 250);
    assert.equal(h.root.scrollTop, 530);
    h.touch("touchend");
    assert.equal(h.frames.size, 1);
    h.nextScope();
    h.frame();
    assert.equal(h.frames.size, 0);
    assert.equal(h.root.scrollTop, 530);
  });

  // 4) 原样搬运 12-instances-ui-components.case.mjs:946（正文起始滚动不被清单接管 + dispose 全量撤销监听）
  runWithTaskPlanHarness(h => {
    const event = h.wheel(40, { target: h.root });
    assert.equal(event.defaultPrevented, false);
    h.root.scrollTop += 40;
    h.wheel(80);
    assert.equal(h.list.scrollTop, 160);
    assert.equal(h.root.scrollTop, 620);
    h.controller.dispose();
    assert.equal(h.root.classList.contains("task-plan-scroll-enabled"), false);
    assert.equal(h.root.listeners.size, 0);
    assert.equal(h.window.listeners.size, 0);
    assert.equal(h.document.listeners.size, 0);
  });

  // 5) 原样搬运 12-instances-ui-components.case.mjs:1803（M -> B 跨单位整体过渡与 B 同单位逐位滚动）
  const anims = [];
  const makeSpan = () => {
    const el = {
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      classList: { add: () => {}, remove: () => {} },
      setAttribute: () => {},
      append: (...nodes) => el.children.push(...nodes),
      remove: () => {},
      animate: (frames, opts) => {
        const anim = { target: el, frames, opts, finished: new Promise(() => {}), cancel: () => {} };
        anims.push(anim);
        return anim;
      },
    };
    return el;
  };
  const rollEnv = { document: { createElement: makeSpan }, matchMedia: () => ({ matches: false }) };
  const rollState = {};
  const node = rollingMod.syncRollingMetricNumber(rollState, "total", 999_900_000, protocolMetrics.composerMetricsCompact, rollEnv);
  assert.equal(node.children[0].textContent, "999.9M");
  const beforeCross = anims.length;
  rollingMod.syncRollingMetricNumber(rollState, "total", 1_000_000_000, protocolMetrics.composerMetricsCompact, rollEnv);
  assert.equal(node.children[0].textContent, "1B");
  assert.equal(anims.length, beforeCross + 1, "M -> B 跨单位应触发整体过渡");
  const beforeRoll = anims.length;
  rollingMod.syncRollingMetricNumber(rollState, "total", 1_200_000_000, protocolMetrics.composerMetricsCompact, rollEnv);
  assert.equal(node.children[0].textContent, "1.2B");
  assert.ok(
    anims.slice(beforeRoll).some(a => a.target.className === "composer-metric-track"),
    "B 单位内变化应逐位滚动",
  );
});

// LP-0264：旧用例原样搬自 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:5665
// 「编辑底部额度变化时原地复用逐位数字滚动动效，切换实例/账号/模型分组不误滚且尊重减少动效」（完整 31 条断言，真 React 19 createRoot + ExternalQuotaBar + createInstanceQuotaController）
test("[LP-0264] 编辑底部额度变化时原地复用逐位数字滚动动效，切换实例/账号/模型分组不误滚且尊重减少动效", async () => {
  const React = (await import("react")).default;
  const { flushSync } = await import("react-dom");
  const { createRoot } = await import("react-dom/client");
  const server = await getComposerSsrServer();
  const footerMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const auxMod = await server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts");

  const inSubtree = (node, root) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === root) return true;
    return false;
  };
  const usageBarPercent = (trigger, label) => {
    const row = trigger?.children.find(r => r.children[0]?.textContent === label);
    return row ? row.children[1]?.textContent : "";
  };
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    matchMedia: globalThis.matchMedia,
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
  };

  function createQuotaDomHarness({ reducedMotion = false, backend = "claude", instance = "claude:wsl:a", selectedModel = "" } = {}) {
    class FakeNode {}
    class FakeElement extends FakeNode {}
    class FakeHTMLElement extends FakeElement {}
    class FakeHTMLButtonElement extends FakeHTMLElement {}
    class FakeHTMLIFrameElement extends FakeHTMLElement {}
    const animations = [];
    const doc = {
      nodeType: 9,
      ownerDocument: null,
      addEventListener() {},
      removeEventListener() {},
      documentElement: null,
      body: null,
      activeElement: null,
      createElement(tag) {
        const upper = String(tag).toUpperCase();
        const el = upper === "BUTTON" ? new FakeHTMLButtonElement() : new FakeHTMLElement();
        Object.assign(el, {
          nodeType: 1,
          tagName: upper,
          nodeName: upper,
          ownerDocument: doc,
          parentNode: null,
          childNodes: [],
          style: {},
          dataset: {},
          className: "",
          attributes: new Map(),
        });
        Object.defineProperties(el, {
          children: { get: () => el.childNodes.filter(c => c.nodeType === 1) },
          firstChild: { get: () => el.childNodes[0] ?? null },
          lastChild: { get: () => el.childNodes[el.childNodes.length - 1] ?? null },
          nextSibling: {
            get: () => {
              if (!el.parentNode) return null;
              const idx = el.parentNode.childNodes.indexOf(el);
              return idx >= 0 ? (el.parentNode.childNodes[idx + 1] ?? null) : null;
            },
          },
          textContent: {
            get: () => el.childNodes.map(c => c.textContent).join(""),
            set: v => {
              for (const c of el.childNodes) c.parentNode = null;
              el.childNodes = v === "" || v == null ? [] : [doc.createTextNode(String(v))];
              for (const c of el.childNodes) c.parentNode = el;
            },
          },
        });
        el.classList = {
          add(...cls) {
            const set = new Set(
              String(el.className || "")
                .split(/\s+/)
                .filter(Boolean),
            );
            for (const c of cls) if (c) set.add(c);
            el.className = [...set].join(" ");
          },
          remove(...cls) {
            const drop = new Set(cls);
            el.className = String(el.className || "")
              .split(/\s+/)
              .filter(c => c && !drop.has(c))
              .join(" ");
          },
          contains: c =>
            String(el.className || "")
              .split(/\s+/)
              .includes(c),
        };
        el.setAttribute = (k, v) => {
          el.attributes.set(k, String(v));
          if (k === "class") el.className = String(v);
        };
        el.getAttribute = k => el.attributes.get(k) ?? null;
        el.removeAttribute = k => el.attributes.delete(k);
        el.hasAttribute = k => el.attributes.has(k);
        el.addEventListener = () => {};
        el.removeEventListener = () => {};
        el.appendChild = child => {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = el;
          el.childNodes.push(child);
          return child;
        };
        el.insertBefore = (child, before) => {
          if (!before) return el.appendChild(child);
          if (child.parentNode) child.parentNode.removeChild(child);
          const idx = el.childNodes.indexOf(before);
          child.parentNode = el;
          if (idx < 0) el.childNodes.push(child);
          else el.childNodes.splice(idx, 0, child);
          return child;
        };
        el.removeChild = child => {
          const idx = el.childNodes.indexOf(child);
          if (idx >= 0) el.childNodes.splice(idx, 1);
          child.parentNode = null;
          return child;
        };
        el.append = (...nodes) => {
          for (const n of nodes) el.appendChild(typeof n === "string" ? doc.createTextNode(n) : n);
        };
        el.remove = () => {
          if (el.parentNode) el.parentNode.removeChild(el);
        };
        el.animate = (frames, opts) => {
          const anim = {
            target: el,
            frames,
            opts,
            cancelled: false,
            finished: new Promise(() => {}),
            cancel() {
              this.cancelled = true;
            },
          };
          animations.push(anim);
          return anim;
        };
        return el;
      },
      createTextNode(text) {
        const node = new FakeNode();
        node.nodeType = 3;
        node.nodeName = "#text";
        node.ownerDocument = doc;
        node.parentNode = null;
        node._value = String(text);
        Object.defineProperties(node, {
          nodeValue: {
            get: () => node._value,
            set: v => {
              node._value = String(v);
            },
          },
          textContent: {
            get: () => node._value,
            set: v => {
              node._value = String(v);
            },
          },
        });
        return node;
      },
      createElementNS: (_ns, tag) => doc.createElement(tag),
    };
    doc.documentElement = doc.createElement("html");
    doc.body = doc.createElement("body");
    doc.defaultView = {
      document: doc,
      matchMedia: () => ({ matches: reducedMotion }),
      addEventListener() {},
      removeEventListener() {},
      navigator: { userAgent: "" },
      HTMLElement: FakeHTMLElement,
      HTMLButtonElement: FakeHTMLButtonElement,
      HTMLIFrameElement: FakeHTMLIFrameElement,
      Element: FakeElement,
      Node: FakeNode,
    };
    globalThis.window = doc.defaultView;
    globalThis.document = doc;
    globalThis.matchMedia = doc.defaultView.matchMedia;
    globalThis.HTMLElement = FakeHTMLElement;
    globalThis.HTMLButtonElement = FakeHTMLButtonElement;
    globalThis.HTMLIFrameElement = FakeHTMLIFrameElement;
    globalThis.Element = FakeElement;
    globalThis.Node = FakeNode;

    let nowMs = Date.parse("2026-12-10T10:00:00Z");
    const requests = [];
    const container = doc.createElement("div");
    const root = createRoot(container);
    let latestSummary = null;
    const h = {
      backend,
      instance,
      selectedModel,
      animations,
      requests,
      now: () => nowMs,
      advance: ms => {
        nowMs += ms;
      },
      get trigger() {
        return container.children[0] ?? null;
      },
      render() {
        flushSync(() => {
          root.render(React.createElement(footerMod.ExternalQuotaBar, { quota: latestSummary, selectedModelId: h.selectedModel }));
        });
      },
      usage: (used5, used7 = 52) => ({
        source: "claude-native-usage",
        observedAtMs: nowMs,
        subscriptionType: "max",
        fiveHour: { usedPercentage: used5, resetsAt: new Date(nowMs + 3_600_000).toISOString() },
        sevenDay: { usedPercentage: used7, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
      }),
      syncClaudeUsage() {
        ctrl.sync({
          authScope: "auth-1",
          authenticated: true,
          connected: true,
          activeBackend: h.backend,
          activeInstanceId: h.instance,
          creating: false,
          selectedThreadId: "t-1",
          capabilities: { claudeSubscriptionUsage: true, antigravityUsage: true },
        });
        h.render();
      },
      dispose() {
        ctrl.dispose();
        flushSync(() => root.unmount());
      },
    };
    const ctrl = auxMod.createInstanceQuotaController({
      now: () => nowMs,
      setTimer: () => 1,
      clearTimer: () => {},
      isDocumentHidden: () => false,
      requestQuota: req => new Promise((resolve, reject) => requests.push({ req, resolve, reject })),
      onChange: summary => {
        latestSummary = summary;
        h.render();
      },
    });
    return h;
  }

  try {
    // 1) Claude 底栏：首显无动画 -> 下降原地复用并向下滚 -> 2位升3位向上滚 -> 换号取消旧动画不误滚 -> 换实例不误滚且后续刷新正常滚
    const h = createQuotaDomHarness();
    try {
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(24) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
      assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
      assert.equal(h.animations.length, 0, "首次显示底栏额度不触发滚动动画");
      const row5h = h.trigger.children[0];
      const row7d = h.trigger.children[1];
      const percent5h = row5h.children[1];
      const number5h = percent5h.children[0];

      // 同实例剩余额度下降（76% -> 70%）：原地复用节点并向下滚动，未变化的 7d 不动画
      h.advance(61_000);
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(30) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "70%");
      assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
      assert.equal(h.trigger.children[0], row5h, "常规数值更新必须原地复用窗口节点避免动画轨道闪断");
      assert.equal(h.trigger.children[1], row7d);
      assert.equal(row5h.children[1], percent5h);
      assert.equal(percent5h.children[0], number5h);
      const downTracks = h.animations.filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
      assert.ok(downTracks.length > 0, "剩余比例下降应触发逐位滚动");
      assert.ok(
        downTracks.every(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
        "剩余比例下降时向下滚动",
      );
      assert.equal(h.animations.filter(a => inSubtree(a.target, row7d)).length, 0, "未变化的 7d 不应触发滚动");

      // 窗口重置剩余比例增大（70% -> 100%，2 位升 3 位）：原地向上滚动并取消旧动画
      const beforeUp = h.animations.length;
      h.advance(61_000);
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(0) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "100%");
      assert.equal(h.trigger.children[0], row5h);
      const upTracks = h.animations.slice(beforeUp).filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
      assert.ok(upTracks.length > 0, "剩余比例上升应触发逐位滚动");
      assert.ok(
        upTracks.every(a => a.frames[0].transform === "translateY(0em)"),
        "剩余比例增大时向上滚动",
      );

      // 切换账号时释放旧动画，不从旧账号数值滚到新账号数值
      const activeBeforeSwitch = h.animations.slice(beforeUp);
      const beforeAccountSwitch = h.animations.length;
      h.advance(61_000);
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-2", usage: h.usage(65) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
      assert.ok(
        activeBeforeSwitch.every(a => a.cancelled),
        "切换账号应立即取消旧动画",
      );
      assert.equal(h.animations.length, beforeAccountSwitch, "切换账号首帧直接展示，不跨账号误滚动");

      // 切换实例时即使目标实例缓存与当前签名相同，也须释放旧动画并在切入后继续支持后续滚动
      const beforeInstanceSwitch = h.animations.length;
      h.instance = "claude:wsl:b";
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-b", usage: h.usage(65) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
      assert.equal(h.animations.length, beforeInstanceSwitch, "切换实例首帧不误滚动");
      h.advance(61_000);
      h.syncClaudeUsage();
      h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-b", usage: h.usage(70) });
      await flush();
      assert.equal(usageBarPercent(h.trigger, "5h"), "30%");
      assert.ok(
        h.animations.slice(beforeInstanceSwitch).some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, h.trigger)),
        "切换实例后同实例再次刷新必须正常滚动",
      );
    } finally {
      h.dispose();
    }

    // 2) Antigravity 切换模型分组时不跨分组误滚动，同分组刷新正常滚动
    const agy = createQuotaDomHarness({ backend: "antigravity", instance: "antigravity:local", selectedModel: "gemini-2.5-pro" });
    try {
      const agyUsage = (geminiUsed, thirdPartyUsed) => ({
        source: "antigravity-native-usage",
        observedAtMs: agy.now(),
        subscriptionType: "Google AI Pro",
        groups: [
          {
            id: "gemini",
            label: "Gemini",
            observedAtMs: agy.now(),
            fiveHour: { usedPercentage: geminiUsed, resetsAt: agy.now() + 3_600_000 },
            sevenDay: { usedPercentage: 20, resetsAt: agy.now() + 86_400_000 },
          },
          {
            id: "thirdParty",
            label: "Claude · GPT",
            observedAtMs: agy.now(),
            fiveHour: { usedPercentage: thirdPartyUsed, resetsAt: agy.now() + 3_600_000 },
            sevenDay: { usedPercentage: 40, resetsAt: agy.now() + 86_400_000 },
          },
        ],
      });
      agy.syncClaudeUsage();
      agy.requests.at(-1).resolve({
        ok: true,
        backend: "antigravity",
        instanceId: agy.instance,
        accountScope: "agy-1",
        usage: agyUsage(10, 60),
      });
      await flush();
      assert.equal(usageBarPercent(agy.trigger, "5h"), "90%");
      assert.equal(agy.animations.length, 0);
      agy.selectedModel = "claude-sonnet-4-6";
      agy.syncClaudeUsage();
      assert.equal(usageBarPercent(agy.trigger, "5h"), "40%");
      assert.equal(agy.animations.length, 0, "AGY 切换模型分组不得跨分组误滚动");
      agy.advance(61_000);
      agy.syncClaudeUsage();
      agy.requests.at(-1).resolve({
        ok: true,
        backend: "antigravity",
        instanceId: agy.instance,
        accountScope: "agy-1",
        usage: agyUsage(10, 65),
      });
      await flush();
      assert.equal(usageBarPercent(agy.trigger, "5h"), "35%");
      assert.ok(
        agy.animations.some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, agy.trigger)),
        "AGY 同模型分组内刷新应触发逐位滚动",
      );
    } finally {
      agy.dispose();
    }

    // 3) 减少动态效果时底栏直接更新不触发动画
    const reduced = createQuotaDomHarness({ reducedMotion: true });
    try {
      reduced.syncClaudeUsage();
      reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: reduced.usage(24) });
      await flush();
      reduced.advance(61_000);
      reduced.syncClaudeUsage();
      reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: reduced.usage(30) });
      await flush();
      assert.equal(usageBarPercent(reduced.trigger, "5h"), "70%");
      assert.equal(reduced.animations.length, 0, "减少动态效果时底栏额度不启动动画");
    } finally {
      reduced.dispose();
    }
    await flush();
  } finally {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

/* ---------- 17. LPK-root-approval-p0-01 行为恢复测试（LP-0065 / LP-0078 / LP-0175 / LP-0526 / LP-0528） ---------- */

async function createP0ApprovalFixture({
  threadId = "main",
  backend = "codex",
  deviceId = "device-a",
  active = true,
  online = true,
  readOnly = false,
  queuedMessages = [{ id: "queued-a", text: "原队列正文" }],
  storageMap = new Map(),
  onRequest = null,
} = {}) {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const storage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => storageMap.set(key, String(val)),
    removeItem: key => storageMap.delete(key),
  };
  const receiptStore = createReceiptStore({ storage, scope: `scope:${deviceId}` });
  const liveStore = createThreadLiveStore();
  const sessionStore = useSessionStore;
  sessionStore.setState({
    authenticated: true,
    connected: online,
    readOnly,
    deviceId,
    selectedThreadId: threadId,
  });
  liveStore.getState().ingestThreadMeta(threadId, {
    id: threadId,
    backend,
    status: active ? "running" : "idle",
    queuedMessages,
  });
  liveStore.getState().ingestQueueSnapshot(threadId, { messages: queuedMessages, authoritative: true });
  const calls = [];
  const notices = [];
  const reloads = [];
  const scheduleReloads = [];
  let seq = 0;
  let threadActive = active;
  let currentDeviceId = deviceId;
  let selectedId = threadId;
  let isOnline = online;
  let isReadOnly = readOnly;
  let recoveryGen = 1;
  let confirmImpl = async () => true;
  const retiredIds = new Set();
  const transport = {
    randomId: () => `rec-${++seq}`,
    requestJson: async (reqPath, body, opts = {}) => {
      const entry = { path: reqPath, body, idempotencyKey: opts?.idempotencyKey };
      calls.push(entry);
      if (onRequest) return onRequest(entry, calls.length - 1);
      return { requestId: opts?.idempotencyKey || `rec-${seq}`, state: "completed", result: { ok: true, threadId } };
    },
  };
  const controller = createApprovalController({
    transport,
    receiptStore,
    threadLiveStore: liveStore,
    sessionStore,
    storage,
    queueHooks: {
      onNotice: (msg, err) => notices.push({ message: msg, error: Boolean(err) }),
      onReloadThread: async tid => {
        reloads.push(tid);
      },
      onScheduleReload: tid => {
        scheduleReloads.push(tid);
      },
      isThreadActive: () => threadActive,
      isThreadRetired: tid => retiredIds.has(tid),
      getDeviceId: () => currentDeviceId,
      getRecoveryScope: () => `scope:${currentDeviceId}`,
      getRecoveryGeneration: () => recoveryGen,
      getSelectedThreadId: () => selectedId,
      isBackendOnline: () => isOnline,
      isThreadReadOnly: () => isReadOnly,
      confirmAction: (title, body, label, danger, kind) => confirmImpl(title, body, label, danger, kind),
    },
  });
  return {
    controller,
    receiptStore,
    liveStore,
    sessionStore,
    storage,
    storageMap,
    calls,
    notices,
    reloads,
    scheduleReloads,
    retiredIds,
    setActive: v => {
      threadActive = v;
      liveStore.getState().ingestThreadMeta(threadId, { status: v ? "running" : "idle" });
    },
    setDeviceId: v => {
      currentDeviceId = v;
      sessionStore.setState({ deviceId: v });
    },
    setSelectedId: v => {
      selectedId = v;
      sessionStore.setState({ selectedThreadId: v });
    },
    setOnline: v => {
      isOnline = v;
      sessionStore.setState({ connected: v });
    },
    setReadOnly: v => {
      isReadOnly = v;
      sessionStore.setState({ readOnly: v });
    },
    bumpGeneration: () => {
      recoveryGen += 1;
    },
    setConfirm: fn => {
      confirmImpl = fn;
    },
    setOnRequest: fn => {
      onRequest = fn;
    },
  };
}

test("[LP-0065] 队列回执核对校验 messageId/旧快照/空闲补刷、排队压缩不伪造正文、引导确认防消失与 404/409/持久化恢复（旧用例 06-sidebar:5048-6126）", async () => {
  // 1) C2-0588: 详情错误已进入延迟队列后再删除会话，必须丢弃旧错误不覆盖删除成功提示
  {
    const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
    const store = createReceiptStore();
    store.getState().pushDeferredError("main", { turnId: "err-main", threadId: "main", message: "Codex 操作失败：thread not loaded: main" });
    assert.equal(typeof store.getState().discardDeferredErrorsForThread, "function", "receiptStore 须提供 discardDeferredErrorsForThread");
    assert.equal(typeof store.getState().consumeDeferredErrorsForThread, "function", "receiptStore 须提供 consumeDeferredErrorsForThread");
    const dropped = store.getState().discardDeferredErrorsForThread("main");
    assert.equal(dropped, 1, "删除会话后应丢弃该会话已入队的延迟错误");
    assert.deepEqual(store.getState().consumeDeferredErrorsForThread("main", "main"), []);

    store.getState().pushDeferredError("main", { turnId: "err-live", threadId: "main", message: "Codex 操作失败：thread not loaded: main" });
    const kept = store.getState().consumeDeferredErrorsForThread("main", "main", { isRetired: () => false });
    assert.equal(kept.length, 1);
    assert.equal(kept[0].message, "Codex 操作失败：thread not loaded: main");
  }

  // 2) C2-0589: pauseQueued / resumeQueued 回执核对校验 messageId、兼容旧快照、空闲补刷、404 不误判引导成功、人工解锁代次校验、失败刷新队列跳过 401/notSubmitted
  {
    // 2a) pauseQueued 回执带 messageId 成功核对
    const f1 = await createP0ApprovalFixture({
      onRequest: entry => {
        if (entry.path === "/api/action/pauseQueued") throw Object.assign(new Error("网络中断"), { code: 0 });
        return {
          requestId: entry.path.split("/").pop(),
          state: "completed",
          result: {
            ok: true,
            threadId: "main",
            messageId: "queued-a",
            queueEpoch: "current",
            queueRevision: 2,
            queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复" }],
          },
        };
      },
    });
    await f1.controller.pauseQueuedMessage("main", "main", "queued-a");
    assert.equal(targetPending(f1.receiptStore, "main", "main")?.action, "pauseQueued", "网络中断后 pauseQueued 须保留持久化 pending");
    await f1.controller.recoverPendingActions();
    assert.equal(targetPending(f1.receiptStore, "main", "main"), null, "messageId 匹配的 pauseQueued 回执核对后须清除 pending");
    assert.equal(f1.liveStore.getState().byThreadId.main?.queue.messages[0]?.manualPaused, true);

    // 2b) resumeQueued 兼容无 messageId 但含 queuedMessages 快照的旧回执，且空闲态触发 onScheduleReload
    const f2 = await createP0ApprovalFixture({
      active: false,
      queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: true }],
      onRequest: entry => {
        if (entry.path === "/api/action/resumeQueued") throw Object.assign(new Error("网络中断"), { code: 0 });
        return {
          requestId: entry.path.split("/").pop(),
          state: "completed",
          result: {
            ok: true,
            threadId: "main",
            queueEpoch: "current",
            queueRevision: 3,
            queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: false, pausedReason: null }],
          },
        };
      },
    });
    await f2.controller.resumeQueuedMessage("main", "main", "queued-a");
    await f2.controller.recoverPendingActions();
    assert.equal(targetPending(f2.receiptStore, "main", "main"), null, "兼容无 messageId 但含队列快照的旧版 resumeQueued 回执不得死锁");
    assert.ok(f2.scheduleReloads.includes("main"), "空闲态回执恢复 resumeQueued 应触发 onScheduleReload");

    // 2c) messageId 显式不匹配必须拒绝放行并保留 pending
    const f3 = await createP0ApprovalFixture({
      onRequest: entry => {
        if (entry.path === "/api/action/pauseQueued") throw Object.assign(new Error("网络中断"), { code: 0 });
        return {
          requestId: entry.path.split("/").pop(),
          state: "completed",
          result: { ok: true, threadId: "main", messageId: "other-msg", queueEpoch: "current", queueRevision: 2, queuedMessages: [] },
        };
      },
    });
    await f3.controller.pauseQueuedMessage("main", "main", "queued-a");
    await f3.controller.recoverPendingActions();
    assert.equal(targetPending(f3.receiptStore, "main", "main")?.action, "pauseQueued", "messageId 不匹配必须拒绝放行");

    // 2d) Antigravity / Claude 下 pauseQueued 查回执 404 不得误走 steerQueued 历史确认，置 receiptMissing=true 且开放人工确认（确认期间换代次拒绝误解锁）
    const f4 = await createP0ApprovalFixture({
      threadId: "antigravity-thread-1",
      backend: "antigravity",
      onRequest: entry => {
        if (entry.path === "/api/action/pauseQueued") throw Object.assign(new Error("网络中断"), { code: 0 });
        if (entry.path.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
        return { ok: true, threadId: "antigravity-thread-1", queuedMessages: [] };
      },
    });
    await f4.controller.pauseQueuedMessage("main", "antigravity-thread-1", "queued-a");
    await f4.controller.recoverPendingActions();
    assert.equal(f4.receiptStore.getState().owners.main?.confirmedMessages.length ?? 0, 0, "pauseQueued 遇 404 不得误判为引导成功");
    assert.equal(targetPending(f4.receiptStore, "main", "antigravity-thread-1")?.receiptMissing, true, "pauseQueued 404 须标记 receiptMissing=true");
    assert.equal(f4.calls.length, 2, "非 steerQueued 遇 404 不应再发 /api/read/queue 或 /api/read/history");

    const confirmTitles = [];
    f4.setConfirm(async title => {
      confirmTitles.push(title);
      return true;
    });
    assert.equal(typeof f4.controller.manualUnlockPendingQueueReceipt, "function", "approvalController 须提供 manualUnlockPendingQueueReceipt");
    const unlocked = await f4.controller.manualUnlockPendingQueueReceipt("main", { threadId: "antigravity-thread-1" });
    assert.equal(unlocked, true);
    assert.equal(confirmTitles[0], "解除队列操作锁定");
    assert.equal(targetPending(f4.receiptStore, "main", "antigravity-thread-1"), null);
    assert.ok(
      f4.calls.some(c => c.path === "/api/read/queue"),
      "人工确认解锁队列回执后应刷新队列同步服务端状态",
    );

    // 2e) 确认弹窗期间切换授权代次拒绝误解锁
    const f5 = await createP0ApprovalFixture();
    f5.receiptStore.getState().setPending("main", {
      clientMessageId: "corrupted-rec",
      receiptId: "corrupted-rec",
      action: "resumeQueued",
      threadId: "main",
      messageId: "queued-a",
      deviceId: "device-a",
      invalid: true,
      state: "unknown",
    });
    f5.setConfirm(async () => {
      f5.bumpGeneration();
      return true;
    });
    const blockedUnlock = await f5.controller.manualUnlockPendingQueueReceipt("main", { threadId: "main" });
    assert.equal(blockedUnlock, false, "确认弹窗期间切换授权代次不得误清 pending");
    assert.ok(targetPending(f5.receiptStore, "main", "main"));
    assert.equal(f5.calls.length, 0);

    // 2f) resumeQueued 直接 409 或回执核对 failed 自动刷新队列；401/断连与 notSubmitted 不得误刷队列
    const f6 = await createP0ApprovalFixture({
      onRequest: entry => {
        if (entry.path === "/api/action/resumeQueued") throw Object.assign(new Error("该消息因异常或重启已暂停"), { code: 409 });
        return { ok: true, threadId: "main", queuedMessages: [{ id: "queued-a", text: "原队列正文", paused: true }] };
      },
    });
    await f6.controller.resumeQueuedMessage("main", "main", "queued-a");
    assert.equal(targetPending(f6.receiptStore, "main", "main"), null);
    assert.ok(
      f6.calls.some(c => c.path === "/api/read/queue"),
      "resumeQueued 直接 409 失败后必须刷新队列",
    );

    const f8 = await createP0ApprovalFixture({
      onRequest: () => {
        throw Object.assign(new Error("登录已失效"), { code: 401 });
      },
    });
    await f8.controller.resumeQueuedMessage("main", "main", "queued-a");
    assert.equal(f8.calls.filter(c => c.path === "/api/read/queue").length, 0, "401 不得误触发 reloadQueue");

    const f9 = await createP0ApprovalFixture({
      onRequest: () => {
        throw Object.assign(new Error("会话正在删除"), { code: 409, notSubmitted: true });
      },
    });
    await f9.controller.pauseQueuedMessage("main", "main", "queued-a");
    assert.equal(f9.calls.filter(c => c.path === "/api/read/queue").length, 0, "notSubmitted 本地拦截不得误触发 reloadQueue");
  }

  // 3) C2-0590: 排队压缩仅在空闲时重试，成功回执绝不伪造用户正文
  {
    const fc = await createP0ApprovalFixture({
      active: true,
      queuedMessages: [{ id: "queued-compact", action: "compact", text: "压缩上下文" }],
      onRequest: () => ({
        requestId: "rec-1",
        state: "completed",
        result: { ok: true, threadId: "main", queueEpoch: "current", queueRevision: 2, queuedMessages: [] },
      }),
    });
    await fc.controller.steerQueuedMessage("main", "main", "queued-compact");
    assert.equal(fc.calls.length, 0, "繁忙期间排队压缩不得发出引导请求");
    fc.setActive(false);
    await fc.controller.steerQueuedMessage("main", "main", "queued-compact");
    assert.equal(fc.calls.length, 1, "空闲态排队压缩应正常执行");
    assert.equal(fc.receiptStore.getState().owners.main?.confirmedMessages.length ?? 0, 0, "排队压缩成功回执绝不伪造用户正文");
    assert.equal(fc.liveStore.getState().byThreadId.main?.queue.messages.length, 0);
  }

  // 4) C2-0592/0593/0594/0596: 引导确认前不展示正文、原生按身份接替不凭同文误判、历史空档不移除、跨线程不串显
  {
    const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
    const store = createReceiptStore();
    // 确认前（sending）绝不录入正文
    assert.equal(store.getState().recordConfirmedMessage("main", { clientMessageId: "c-steer", threadId: "main", status: "sending", text: "补充正文" }), false);
    assert.equal(store.getState().reconcileOwnerTurns("main", [], { threadId: "main" }).turns.length, 0);

    // 确认后展示 1 份，且空历史与同文不同 clientId 初始问题不会移除或误匹配
    assert.equal(
      store
        .getState()
        .recordConfirmedMessage("main", { clientMessageId: "restored-client", messageId: "queued-a", threadId: "main", status: "confirmed", text: "补充正文" }),
      true,
    );
    const sameTextInitial = [
      {
        id: "active-turn",
        status: "inProgress",
        items: [{ id: "original", type: "userMessage", clientId: "initial-client", content: [{ type: "text", text: "补充正文" }] }],
      },
    ];
    const rSameText = store.getState().reconcileOwnerTurns("main", sameTextInitial, { threadId: "main" });
    assert.equal(rSameText.turns.flatMap(t => t.items).length, 2, "同文初始问题不能被误判为引导已送达");

    // 携带 restoreMessage.id === queued-a 的原生正文接替，只保留 2 条（初始 + 原生引导）不重复插入
    const withNativeSteer = [
      {
        id: "active-turn",
        status: "inProgress",
        items: [
          ...sameTextInitial[0].items,
          {
            id: "server-steer",
            type: "userMessage",
            clientId: "restored-client",
            restoreMessage: { id: "queued-a" },
            content: [{ type: "text", text: "补充正文" }],
          },
        ],
      },
    ];
    const rNative = store.getState().reconcileOwnerTurns("main", withNativeSteer, { threadId: "main" });
    assert.equal(rNative.turns.flatMap(t => t.items).length, 2, "原生引导正文到达后按身份接替不得重复插入");

    // 历史空档不移除已确认正文；切到其他线程（threadId: "other"）不串显 main 的确认消息
    const rGap = store.getState().reconcileOwnerTurns("main", [], { threadId: "main" });
    assert.equal(rGap.turns.flatMap(t => t.items).length, 1, "历史空档不得移除已确认引导正文");
    const rOtherThread = store.getState().reconcileOwnerTurns("main", [], { threadId: "other" });
    assert.equal(rOtherThread.turns.flatMap(t => t.items).length, 0, "切到其他线程不得串显原线程已确认正文");
  }

  // 5) C2-0599/0600/0601/0604/0605/0606/0607: 队列 unknown 持久化刷新恢复、在途并发 404 不置 receiptMissing、明确 409 立即解锁、Claude 404 核对队列+历史、正常引导非阻塞重读
  {
    const sharedStorage = new Map();
    const fUnknown = await createP0ApprovalFixture({
      storageMap: sharedStorage,
      onRequest: entry => ({ requestId: entry.idempotencyKey, state: "unknown", result: { ok: false, outcomeUnknown: true } }),
    });
    const outUnknown = await fUnknown.controller.removeQueuedMessage("main", "main", "queued-a");
    assert.equal(outUnknown.status, "unknown");
    const savedId = targetPending(fUnknown.receiptStore, "main", "main")?.receiptId;
    assert.ok(savedId, "removeQueued unknown 后须持久化保存原回执 ID");
    // 未知期间再次操作不得发起新写请求
    const dupOut = await fUnknown.controller.removeQueuedMessage("main", "main", "queued-a");
    assert.equal(dupOut.status, "pending");
    assert.equal(fUnknown.calls.length, 1, "unknown 锁定期间不得重复提交队列写请求");

    // 模拟刷新页面后恢复：只查原回执，不发 /api/action/*
    const fReopened = await createP0ApprovalFixture({
      storageMap: sharedStorage,
      onRequest: entry => ({
        requestId: savedId,
        state: "completed",
        result: { ok: true, threadId: "main", messageId: "queued-a", queuedMessages: [] },
      }),
    });
    fReopened.receiptStore.getState().hydratePersistedPending("scope:device-a", { mainThreadId: "main" });
    assert.equal(targetPending(fReopened.receiptStore, "main", "main")?.receiptId, savedId, "刷新后须恢复同一原回执 ID");
    await fReopened.controller.recoverPendingActions();
    assert.equal(targetPending(fReopened.receiptStore, "main", "main"), null);
    assert.equal(fReopened.calls.filter(c => c.path.startsWith("/api/action/")).length, 0, "刷新恢复绝不重发写请求");
    assert.equal(fReopened.calls[0]?.path, `/api/receipts/${savedId}`);

    // 在途并发读取 404 不置 receiptMissing、不弹错
    let resolveInFlight;
    const fInFlight = await createP0ApprovalFixture({
      onRequest: entry => {
        if (entry.path === "/api/action/steerQueued") {
          return new Promise(res => {
            resolveInFlight = res;
          });
        }
        throw Object.assign(new Error("未找到"), { code: 404 });
      },
    });
    const steerPromise = fInFlight.controller.steerQueuedMessage("main", "main", "queued-a");
    await Promise.resolve();
    const inFlightRecId = targetPending(fInFlight.receiptStore, "main", "main")?.receiptId;
    assert.ok(inFlightRecId);
    const inFlightAct = fInFlight.receiptStore.getState().getActivityForTarget("main", JSON.stringify(["thread", "main"]));
    assert.equal(inFlightAct.busy, true, "引导请求在途须保留目标级 busy 忙锁");
    assert.equal(inFlightAct.sending, false, "引导请求在途不得置 sending=true 让编辑器发送按钮误转圈");
    await fInFlight.controller.verifySteerQueuedReceipt("main", "main", "queued-a", inFlightRecId);
    assert.notEqual(targetPending(fInFlight.receiptStore, "main", "main")?.receiptMissing, true, "写请求在途时并发 404 不得标记 receiptMissing");
    assert.equal(fInFlight.notices.length, 0);
    resolveInFlight({ requestId: inFlightRecId, state: "completed", result: { ok: true, threadId: "main", messageId: "queued-a", queuedMessages: [] } });
    await steerPromise;
    assert.equal(fInFlight.receiptStore.getState().getActivityForTarget("main", JSON.stringify(["thread", "main"])).busy, false);
    assert.equal(targetPending(fInFlight.receiptStore, "main", "main"), null);
    assert.equal(fInFlight.calls.filter(c => c.path.startsWith("/api/action/")).length, 1);

    // Claude 404 回执缺失核对 /api/read/queue + /api/read/history（已送达释放 / 未送达置 receiptMissing=true）
    for (const delivered of [true, false]) {
      const claudeId = "claude-12345678-1234-1234-1234-123456789abc";
      const fc404 = await createP0ApprovalFixture({
        threadId: claudeId,
        backend: "claude",
        onRequest: entry => {
          if (entry.path === "/api/action/steerQueued")
            return { requestId: entry.idempotencyKey, state: "unknown", result: { ok: false, outcomeUnknown: true } };
          if (entry.path.startsWith("/api/receipts/")) throw Object.assign(new Error("missing"), { code: 404 });
          if (entry.path === "/api/read/queue") return { ok: true, threadId: claudeId, queuedMessages: [{ id: "other-message" }] };
          if (entry.path === "/api/read/history") {
            return {
              ok: true,
              threadId: claudeId,
              data: [{ id: "t1", items: [{ id: "u1", type: "userMessage", clientId: delivered ? "queued-a" : "unrelated" }] }],
            };
          }
          return { ok: true };
        },
      });
      const out = await fc404.controller.steerQueuedMessage("main", claudeId, "queued-a");
      const verify = await fc404.controller.verifySteerQueuedReceipt("main", claudeId, "queued-a", out.receiptId);
      if (delivered) {
        assert.equal(verify.confirmed, true);
        assert.equal(targetPending(fc404.receiptStore, "main", claudeId), null);
      } else {
        assert.equal(verify.confirmed, false);
        assert.equal(targetPending(fc404.receiptStore, "main", claudeId)?.receiptMissing, true, "未命中原生记录须置 receiptMissing=true 保锁");
      }
      assert.equal(fc404.calls.filter(c => c.path.startsWith("/api/action/")).length, 1);
      assert.equal(fc404.notices.length, 0);
    }

    // 正常可靠引导立即释放 pending 并异步触发 thread 重读，仅 1 次请求
    let resolveReload;
    const fFast = await createP0ApprovalFixture({
      onRequest: entry => ({
        requestId: entry.idempotencyKey,
        state: "completed",
        result: { ok: true, threadId: "main", messageId: "queued-a", queuedMessages: [] },
      }),
    });
    fFast.controller.setQueueRuntimeHooks({
      onReloadThread: tid => {
        fFast.reloads.push(tid);
        return new Promise(res => {
          resolveReload = res;
        });
      },
    });
    const fastOut = await fFast.controller.steerQueuedMessage("main", "main", "queued-a");
    assert.equal(fastOut.status, "completed");
    assert.equal(targetPending(fFast.receiptStore, "main", "main"), null);
    assert.deepEqual(fFast.reloads, ["main"]);
    assert.equal(fFast.calls.length, 1);
    resolveReload?.();
  }
});

test("[LP-0078] 跨会话隔离：新建切换顺序、排队忙态隔离、隐藏/销毁面板禁拖拽、重排预览隔离与后台压缩/队列失败切回补显（旧用例 20-theme:3365-4230）", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");

  // 1) C2-1315: changeCreationProject / setCreationBackend 先 bumpBinding 再 syncReceiptSelection 并清空旧默认
  assert.equal(typeof rootMod.runNewChatTargetSwitch, "function", "WorkspaceRootApp 须导出 runNewChatTargetSwitch");
  const order = [];
  let defaultsCleared = false;
  rootMod.runNewChatTargetSwitch({
    bumpBinding: () => order.push("bumpBinding"),
    syncReceiptSelection: () => order.push("syncReceiptSelection"),
    clearCreationDefaults: () => {
      defaultsCleared = true;
      order.push("clearCreationDefaults");
    },
    applyTarget: () => order.push("applyTarget"),
  });
  assert.deepEqual(order.slice(0, 2), ["bumpBinding", "syncReceiptSelection"], "必须先 bumpBinding 再 syncReceiptSelection");
  assert.equal(defaultsCleared, true, "切换新建目标须清空旧默认设置");

  // 2) C2-1315: hasQueuedActionBusyForThread 按 threadId 隔离；clearPending 立即通知订阅方
  let releaseBusy;
  const fBusy = await createP0ApprovalFixture({
    threadId: "thread-a",
    onRequest: () =>
      new Promise(res => {
        releaseBusy = res;
      }),
  });
  assert.equal(typeof fBusy.controller.hasQueuedActionBusyForThread, "function", "approvalController 须导出 hasQueuedActionBusyForThread");
  const busyTask = fBusy.controller.pauseQueuedMessage("main", "thread-a", "queued-a");
  await Promise.resolve();
  assert.equal(fBusy.controller.hasQueuedActionBusyForThread("thread-a"), true);
  assert.equal(fBusy.controller.hasQueuedActionBusyForThread("thread-b"), false);
  assert.equal(
    fBusy.receiptStore.getState().getActivityForTarget("main", JSON.stringify(["thread", "thread-a"])).busy,
    true,
    "LP-0078：会话 A 队列动作在途时，主面板 thread-a 目标忙态应为 true",
  );
  assert.equal(
    fBusy.receiptStore.getState().getActivityForTarget("main", JSON.stringify(["thread", "thread-b"])).busy,
    false,
    "LP-0078：会话 A 队列动作在途时，切到会话 B 目标忙态必须保持 false 不互锁",
  );
  releaseBusy({ requestId: "rec-1", state: "completed", result: { ok: true, threadId: "thread-a", messageId: "queued-a", queuedMessages: [] } });
  await busyTask;
  assert.equal(fBusy.controller.hasQueuedActionBusyForThread("thread-a"), false);

  let notifyCount = 0;
  const unsub = fBusy.receiptStore.subscribe(() => {
    notifyCount += 1;
  });
  fBusy.receiptStore.getState().setPending("main", { clientMessageId: "rec-clear-1", receiptId: "rec-clear-1", threadId: "thread-a", state: "unknown" });
  const beforeRemove = notifyCount;
  fBusy.receiptStore.getState().clearPending("main", "rec-clear-1");
  assert.ok(notifyCount > beforeRemove, "clearPending 必须同步通知订阅方刷新输入区");
  unsub();

  // 3) C2-1318 & C2-1320: 会话 A/B 重排预览隔离 + 隐藏/销毁面板禁拖拽
  assert.equal(typeof fBusy.controller.setQueueReorderPreview, "function", "approvalController 须导出 setQueueReorderPreview");
  assert.equal(typeof fBusy.controller.getQueueDisplayMessages, "function", "approvalController 须导出 getQueueDisplayMessages");
  fBusy.controller.setQueueReorderPreview("thread-a", { expectedMessageIds: ["a1", "a2"], messageIds: ["a2", "a1"] });
  fBusy.controller.setQueueReorderPreview("thread-b", { expectedMessageIds: ["b1", "b2"], messageIds: ["b2", "b1"] });
  assert.deepEqual(
    fBusy.controller.getQueueDisplayMessages("thread-a", [{ id: "a1" }, { id: "a2" }]).map(m => m.id),
    ["a2", "a1"],
  );
  assert.deepEqual(
    fBusy.controller.getQueueDisplayMessages("thread-b", [{ id: "b1" }, { id: "b2" }]).map(m => m.id),
    ["b2", "b1"],
  );

  assert.equal(typeof queueMod.isQueueSectionReorderAllowed, "function", "QueueSection 须导出 isQueueSectionReorderAllowed");
  const twoItems = [{ id: "m1" }, { id: "m2" }];
  assert.equal(queueMod.isQueueSectionReorderAllowed(twoItems, { hasOnReorder: true, paneVisible: true, paneDisposed: false }), true);
  assert.equal(
    queueMod.isQueueSectionReorderAllowed(twoItems, { hasOnReorder: true, paneVisible: false, paneDisposed: false }),
    false,
    "隐藏侧边面板必须禁用拖拽排序",
  );
  assert.equal(
    queueMod.isQueueSectionReorderAllowed(twoItems, { hasOnReorder: true, paneVisible: true, paneDisposed: true }),
    false,
    "已销毁侧边面板必须禁用拖拽排序",
  );

  // 4) C2-1318 & C2-1320: 后台会话 A 压缩/reloadQueue 失败不串显到主面板 B，切回 A 后补显；AbortError 静默忽略
  assert.equal(typeof rootMod.dispatchThreadScopedNotice, "function", "WorkspaceRootApp 须导出 dispatchThreadScopedNotice");
  const fIso = await createP0ApprovalFixture({
    threadId: "thread-a",
    onRequest: entry => {
      if (entry.path === "/api/read/queue") throw new Error("网络抖动");
      return { ok: true };
    },
  });
  fIso.setSelectedId("thread-b");
  rootMod.dispatchThreadScopedNotice({
    targetThreadId: "thread-a",
    activeThreadId: "thread-b",
    message: "会话 A 压缩超时失败",
    isError: true,
    showNotice: (msg, err) => fIso.notices.push({ message: msg, error: Boolean(err) }),
    pushDeferred: (tid, msg) => fIso.receiptStore.getState().pushDeferredError("main", { turnId: `compaction:${tid}`, threadId: tid, message: msg }),
  });
  assert.equal(fIso.notices.length, 0, "切到会话 B 后不得弹出原会话 A 的压缩失败提示");
  const flushedA = fIso.receiptStore.getState().consumeDeferredErrorsForThread("main", "thread-a");
  assert.equal(flushedA.length, 1, "切回会话 A 后应补显延迟的压缩失败提示");
  assert.equal(flushedA[0].message, "会话 A 压缩超时失败");

  // reloadQueue 失败在后台会话 A 不串显到 B，切回 A 补显；AbortError 静默
  fIso.setSelectedId("thread-b");
  await fIso.controller.reorderQueuedMessages("main", "thread-a", ["queued-a"], ["queued-a"]);
  fIso.controller.setQueueRuntimeHooks({ getSelectedThreadId: () => "thread-b" });
  await fIso.controller.reloadQueue("thread-a").catch(err => {
    rootMod.dispatchThreadScopedNotice({
      targetThreadId: "thread-a",
      activeThreadId: "thread-b",
      message: `队列顺序同步失败：${err.message}`,
      isError: true,
      showNotice: (msg, e) => fIso.notices.push({ message: msg, error: Boolean(e) }),
      pushDeferred: (tid, msg) => fIso.receiptStore.getState().pushDeferredError("main", { turnId: `queue:${tid}`, threadId: tid, message: msg }),
    });
  });
  assert.equal(fIso.notices.length, 0, "隐藏/后台会话 A 的 reloadQueue 失败不得串显到当前会话 B");
  const flushedQueueA = fIso.receiptStore.getState().consumeDeferredErrorsForThread("main", "thread-a");
  assert.equal(flushedQueueA.length, 1);
  assert.match(flushedQueueA[0].message, /队列顺序同步失败：网络抖动/);

  const abortErr = Object.assign(new Error("切换会话"), { name: "AbortError" });
  const abortNotices = [];
  rootMod.dispatchThreadScopedNotice({
    targetThreadId: "thread-a",
    activeThreadId: "thread-a",
    error: abortErr,
    message: abortErr.message,
    isError: true,
    showNotice: msg => abortNotices.push(msg),
    pushDeferred: () => abortNotices.push("deferred"),
  });
  assert.equal(abortNotices.length, 0, "切会话中止产生的 AbortError 不得弹出错误提示");

  // 5) C2-1327: MessageRowContentLayers 四层独立渲染顺序（图片 -> 文件 -> 引用 -> 会话），无图片省略图片层
  const { renderToStaticMarkup } = await import("react-dom/server");
  const React = await import("react");
  const { MessageRowContentLayers } = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const basePane = { paneId: "main-pane", backend: "codex", capabilities: {} };
  const makeLayerHtml = withImage =>
    renderToStaticMarkup(
      React.createElement(MessageRowContentLayers, {
        props: {
          item: {
            id: "u-1",
            role: "user",
            text: "主体提问内容",
            media: withImage ? [{ id: "img-1", kind: "image", name: "shot.png", src: "data:image/png;base64,AA==" }] : [],
          },
          isLastItem: false,
          pane: basePane,
          isRunning: false,
          isDesktopClient: false,
          isAndroidContainer: false,
          isEditing: false,
        },
        isUser: true,
        isPendingSteering: false,
        hasCopyableText: true,
        canEditThisUserMessage: false,
        canForkThisTurn: false,
        userFileCapsules: [{ id: "f-1", name: "report.pdf", path: "/tmp/report.pdf", isDir: false }],
        quotesSlot: React.createElement("div", { className: "message-quotes-bar" }, "被引用片段"),
        textBubbleSlot: React.createElement("div", { className: "user-bubble" }, "主体提问内容"),
        onCopyFullText: () => {},
        onForkAction: () => {},
      }),
    );
  const htmlFull = makeLayerHtml(true);
  const idxImg = htmlFull.indexOf("user-attachments");
  const idxFile = htmlFull.indexOf("user-file-attachments");
  const idxQuote = htmlFull.indexOf("message-quotes-bar");
  const idxBody = htmlFull.indexOf("主体提问内容");
  assert.ok(idxImg >= 0 && idxFile > idxImg && idxQuote > idxFile && idxBody > idxQuote, "用户消息须严格按 图片 -> 文件 -> 引用 -> 会话 四层顺序渲染");
  const htmlNoImg = makeLayerHtml(false);
  assert.equal(htmlNoImg.includes("user-attachments"), false, "无图片时须省略图片层");
});

test("[LP-0175] 目标只读/预算受限/删除确认变更防护、压缩发送锁与问答回执核对（原生断开/只读放行、后台/跨设备拦截）（旧用例 05-goal:1205,3366,3882）", async () => {
  const server = await getComposerSsrServer();
  const goalCardMod = await server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx");
  const { changeGoalState } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/status.ts");

  // 1) C2-0450: 只读、预算受限（budgetLimited）与用量受限（usageLimited）禁用切换并展示提示，删除确认期间目标变化拒绝派发
  assert.equal(typeof goalCardMod.resolveGoalBannerControlState, "function", "GoalBannerCard 须导出 resolveGoalBannerControlState");
  const readOnlyCtrl = goalCardMod.resolveGoalBannerControlState({
    goal: { objective: "目标1", status: "active", createdAt: 100 },
    readOnly: true,
    online: true,
  });
  assert.equal(readOnlyCtrl.toggleDisabled, true);
  assert.equal(readOnlyCtrl.deleteDisabled, true);

  const budgetCtrl = goalCardMod.resolveGoalBannerControlState({
    goal: { objective: "目标1", status: "budgetLimited", createdAt: 100 },
    readOnly: false,
    online: true,
  });
  assert.equal(budgetCtrl.toggleDisabled, true, "budgetLimited 必须禁用暂停/恢复切换按钮");
  assert.equal(budgetCtrl.toggleTitle, "目标预算已用尽");
  assert.equal(budgetCtrl.deleteDisabled, false, "budgetLimited 仍属于可编辑/可删除状态");

  const usageCtrl = goalCardMod.resolveGoalBannerControlState({
    goal: { objective: "目标1", status: "usageLimited", createdAt: 100 },
    readOnly: false,
    online: true,
  });
  assert.equal(usageCtrl.toggleDisabled, true, "usageLimited 必须禁用暂停/恢复切换按钮");
  assert.equal(usageCtrl.toggleTitle, "当前用量受限");

  // approvalController.submitGoalOperation 对 budgetLimited pause/resume 同样拦截 0 请求
  const fGoal = await createP0ApprovalFixture();
  const budgetOutcome = await fGoal.controller.submitGoalOperation("main", {
    threadId: "main",
    operation: "pause",
    objective: "目标1",
    expectedCreatedAt: 100,
    expectedObjective: "目标1",
    expectedStatus: "budgetLimited",
  });
  assert.equal(budgetOutcome.status, "failed");
  assert.equal(fGoal.calls.length, 0, "budgetLimited 切换操作不得派发 updateGoal 请求");

  // 删除确认期间目标替换为另一个目标：零请求且保留最新目标
  const goalThread = { id: "main", goal: { objective: "原目标", status: "active", createdAt: 100 } };
  const goalCalls = [];
  await changeGoalState("delete", "main", goalThread.goal, {
    requestApi: async (...args) => {
      goalCalls.push(args);
      return { state: "completed", result: { threadId: "main", goal: null } };
    },
    getThread: () => goalThread,
    isOnline: () => true,
    isReadOnly: () => false,
    getDeviceId: () => "device-a",
    confirm: async () => {
      goalThread.goal = { objective: "另一个目标", status: "active", createdAt: 200 };
      return true;
    },
    onNotice: () => {},
  });
  assert.equal(goalCalls.length, 0, "删除确认期间目标已变化必须拦截零请求");
  assert.equal(goalThread.goal.objective, "另一个目标");

  // 2) C2-0495: 未确认/未知压缩保留发送锁定，已确认压缩仍受只读与离线限制
  const promptComposerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  const { resolveCompactionBannerState } = model;
  assert.equal(resolveCompactionBannerState({ state: "pending", receiptId: "r-1" }).visible, true);
  assert.equal(resolveCompactionBannerState({ state: "unknown", receiptId: "r-1" }).showCheckReceipt, true);
  assert.equal(
    promptComposerMod.resolvePromptComposerSendControls({
      isDisabled: false,
      isPromptDisabled: false,
      sending: false,
      showStopButton: false,
      hasSubmittableContent: true,
      isSteerAction: false,
      sendDisposition: { mode: "send", reason: "" },
      compacting: true,
      compactionQueueSendSupported: false,
    }).sendDisabled,
    true,
    "未确认或未知压缩态下禁用发送",
  );
  assert.equal(
    promptComposerMod.resolvePromptComposerSendControls({
      isDisabled: true,
      isPromptDisabled: true,
      sending: false,
      showStopButton: true,
      hasSubmittableContent: false,
      isSteerAction: false,
      sendDisposition: { mode: "send", reason: "" },
      compacting: true,
    }).sendDisabled,
    true,
    "已确认压缩在只读或离线条件下同样禁用停止按钮",
  );

  // 3) C2-0506: 问答回执核对（elves-question-receipts）可在原生断开或只读时进行，但后台页（document.hidden）和其他设备记录零请求
  const savedDoc = globalThis.document;
  try {
    for (const situation of ["native-unavailable", "read-only", "hidden", "other-device"]) {
      const storageMap = new Map([
        [
          "elves-question-receipts",
          JSON.stringify([
            {
              id: "receipt-a",
              deviceId: "device-a",
              threadId: "thread-a",
              requestId: "question-a",
              state: "pending",
            },
          ]),
        ],
      ]);
      const fq = await createP0ApprovalFixture({
        threadId: "thread-a",
        deviceId: situation === "other-device" ? "device-b" : "device-a",
        online: false,
        readOnly: situation === "read-only",
        storageMap,
        onRequest: () => ({ requestId: "receipt-a", state: "pending", result: null }),
      });
      globalThis.document = { hidden: situation === "hidden" };
      await fq.controller.recoverAsyncQuestionReceipts();
      assert.equal(fq.calls.length, ["hidden", "other-device"].includes(situation) ? 0 : 1, `问答回执核对场景 ${situation}`);
    }
  } finally {
    if (savedDoc === undefined) delete globalThis.document;
    else globalThis.document = savedDoc;
  }
});

test("[LP-0526] IME 组合预览不改写 Esc/已插入 Slash 抑制与模型菜单按需刷新/聚焦选中项（旧位置 session-menu-controller.js:209-218,531-541,694-753）", async () => {
  const server = await getComposerSsrServer();
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");
  const menusMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  // 1) C3-0109: IME 组合态预览 /fai 实时展示候选，但不改写既有 Esc / committed 抑制；退出组合后仍按原抑制状态判定
  assert.equal(typeof handlersMod.resolveUnsuppressedSlashQuery, "function", "usePromptComposerHandlers 须导出 resolveUnsuppressedSlashQuery");
  const scope = "main:codex";
  const committedSup = handlersMod.recordCommittedSlashSuppression(null, { start: 0, prefix: "/help ", scope });
  // 组合态中用户临时预览 /fai，必须实时返回候选且保留原 committedSup 不被清空
  const previewQuery = { trigger: "/", start: 6, end: 10, query: "fai" };
  const duringIme = handlersMod.resolveUnsuppressedSlashQuery(committedSup, previewQuery, {
    promptText: "/help /fai",
    scope,
    isComposing: true,
  });
  assert.deepEqual(duringIme.query, previewQuery, "IME 组合态输入 /fai 须实时返回候选");
  assert.equal(duringIme.nextSuppressed, committedSup, "IME 临时组合预览不得改写既有 suppressedSlash");

  // 取消 IME 输入回到已插入命令处（光标位于 `/help ` 尾空格及之后，end >= start + prefix.length），原 committed 抑制依然有效
  const backToCommitted = handlersMod.resolveUnsuppressedSlashQuery(
    duringIme.nextSuppressed,
    { trigger: "/", start: 0, end: 6, query: "help " },
    {
      promptText: "/help ",
      scope,
      isComposing: false,
    },
  );
  assert.equal(backToCommitted.query, null, "取消组合回到原已插入命令处仍应保持抑制");

  // Esc 抑制在 IME 临时组合（例如清掉斜杠的临时状态）期间同样不被覆盖
  const escSup = protocolComposerRules.recordSlashSuppression(null, { reason: "escaped", start: 0, queryRaw: "fai", tailLen: 0, scope });
  const imeTempCleared = handlersMod.resolveUnsuppressedSlashQuery(escSup, null, { promptText: "", scope, isComposing: true });
  assert.equal(imeTempCleared.nextSuppressed, escSup, "IME 组合期临时清空文本不得覆盖原 Esc 抑制");
  const afterCancelIme = handlersMod.resolveUnsuppressedSlashQuery(
    imeTempCleared.nextSuppressed,
    { trigger: "/", start: 0, end: 4, query: "fai" },
    {
      promptText: "/fai",
      scope,
      isComposing: false,
    },
  );
  assert.equal(afterCancelIme.query, null, "取消 IME 后原 Esc 抑制仍须生效");

  // 2) C3-0110 & C10-0287: 打开模型菜单按需刷新判定（无缓存 / needsRevalidate / Claude / Antigravity / 缓存超 60 秒）与聚焦已选中项
  assert.equal(typeof menusMod.shouldRefreshModelsOnMenuOpen, "function", "ComposerToolbarMenus 须导出 shouldRefreshModelsOnMenuOpen");
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: false, backend: "codex", loadedAt: 0, now: 10_000 }), true);
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: true, needsRevalidate: true, backend: "codex", loadedAt: 9_000, now: 10_000 }), true);
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: true, backend: "claude", loadedAt: 9_500, now: 10_000 }), true);
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: true, backend: "antigravity", loadedAt: 9_500, now: 10_000 }), true);
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: true, backend: "codex", loadedAt: 10_000, now: 70_001 }), true);
  assert.equal(menusMod.shouldRefreshModelsOnMenuOpen({ cached: true, backend: "codex", loadedAt: 10_000, now: 30_000 }), false);

  assert.equal(typeof menusMod.focusSelectedModelMenuOption, "function", "ComposerToolbarMenus 须导出 focusSelectedModelMenuOption");
  let focusedItem = null;
  const optA = { disabled: false, focus: () => (focusedItem = "optA") };
  const optSelected = { disabled: false, focus: () => (focusedItem = "optSelected") };
  const fakeMenu = {
    contains: () => false,
    querySelector: sel => (sel.includes('aria-checked="true"') ? optSelected : optA),
  };
  const fakeDoc = { hidden: false, activeElement: null, querySelector: () => null };
  assert.equal(menusMod.focusSelectedModelMenuOption(fakeMenu, fakeDoc), true);
  assert.equal(focusedItem, "optSelected", "打开已缓存模型菜单应聚焦当前已选中项");

  // 3) LP-0526：composerCatalogController.loadModels 须兼容 { ok: true, models: [...] } 响应格式，不把已选模型降级为 disabled 隐藏项
  const catalogMod = await server.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");
  const catalogCtrl = catalogMod.createComposerCatalogController({
    transport: {
      requestJson: async () => ({
        ok: true,
        models: [
          { id: "claude-sonnet-4-20250514", displayName: "Claude Sonnet 4", defaultReasoningEffort: "medium" },
          { id: "claude-haiku-3-5", displayName: "Claude Haiku 3.5", defaultReasoningEffort: "low" },
        ],
      }),
      getAuthScope: () => "scope-lp0526",
    },
  });
  const loadedModelsSnap = await catalogCtrl.loadModels({ backend: "claude", instanceId: "claude:lp0526", forceReload: true });
  assert.equal(loadedModelsSnap.models.length, 2, "LP-0526：loadModels 须解析 { models: [...] } 响应");
  assert.equal(loadedModelsSnap.models[0]?.id, "claude-sonnet-4-20250514");
  catalogCtrl.dispose();
});

test("[LP-0528] 模型菜单加载占位「正在读取可用模型…」、失败顶部错误提示与 ArrowDown/ArrowUp/Home/End 键盘导航（旧位置 session-menu-controller.js:732-774）", async () => {
  const server = await getComposerSsrServer();
  const menusMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  // 1) C4-0384 & C4-0385: 加载中占位与失败顶部错误文案推导
  assert.equal(typeof menusMod.resolveModelMenuOpenNotice, "function", "ComposerToolbarMenus 须导出 resolveModelMenuOpenNotice");
  const loadingNotice = menusMod.resolveModelMenuOpenNotice({ cached: false, loading: true, error: "" });
  assert.equal(loadingNotice.loadingText, "正在读取可用模型…", "无缓存打开模型菜单须显示「正在读取可用模型…」");
  assert.equal(loadingNotice.errorText, "");

  const errNoticeDefault = menusMod.resolveModelMenuOpenNotice({ cached: true, loading: false, error: new Error("") });
  assert.equal(errNoticeDefault.errorText, "读取模型失败", "无详细错误信息时默认显示「读取模型失败」");
  const errNoticeCustom = menusMod.resolveModelMenuOpenNotice({ cached: true, loading: false, error: "网关超时" });
  assert.equal(errNoticeCustom.errorText, "网关超时", "有详细错误信息时优先展示原错误文案");

  // 2) C10-0288: modelMenu.onkeydown 忽略 IME、忽略搜索框 Home/End，并在模型与思考深度全部未禁用项间循环移动焦点
  assert.equal(typeof menusMod.handleModelMenuKeyDown, "function", "ComposerToolbarMenus 须导出 handleModelMenuKeyDown");
  const focusLog = [];
  const makeChoice = id => ({
    id,
    disabled: false,
    focus() {
      fakeDoc.activeElement = this;
      focusLog.push(id);
    },
  });
  const m1 = makeChoice("model-1");
  const m2 = makeChoice("model-2");
  const e1 = makeChoice("effort-low");
  const e2 = makeChoice("effort-high");
  const fakeDoc = { activeElement: null };
  const fakeMenu = { querySelectorAll: () => [m1, m2, e1, e2] };

  const fireKey = (key, extra = {}) => {
    let prevented = false;
    const handled = menusMod.handleModelMenuKeyDown(
      { key, isComposing: false, target: null, preventDefault: () => (prevented = true), ...extra },
      fakeMenu,
      fakeDoc,
    );
    return { handled, prevented };
  };

  // IME 组合期间忽略
  assert.equal(fireKey("ArrowDown", { isComposing: true }).handled, false);
  // 搜索框内 Home / End 忽略
  const searchTarget = { classList: { contains: cls => cls === "model-search" || cls === "menu-search" }, tagName: "INPUT" };
  assert.equal(fireKey("Home", { target: searchTarget }).handled, false);
  assert.equal(fireKey("End", { target: searchTarget }).handled, false);

  // 未聚焦时 ArrowDown -> 首项，继续 ArrowDown 跨过模型组进入思考深度组并循环回首项
  assert.deepEqual(fireKey("ArrowDown"), { handled: true, prevented: true });
  assert.equal(fakeDoc.activeElement, m1);
  fireKey("ArrowDown");
  assert.equal(fakeDoc.activeElement, m2);
  fireKey("ArrowDown");
  assert.equal(fakeDoc.activeElement, e1);
  fireKey("End");
  assert.equal(fakeDoc.activeElement, e2);
  fireKey("ArrowDown");
  assert.equal(fakeDoc.activeElement, m1, "尾项按 ArrowDown 须循环回到首项");
  fireKey("ArrowUp");
  assert.equal(fakeDoc.activeElement, e2, "首项按 ArrowUp 须循环回到尾项");
  fireKey("Home");
  assert.equal(fakeDoc.activeElement, m1);

  // 3) LP-0528：ComposerModelEffortMenu 须在弹层挂载及异步加载完成后通过 effect 聚焦已选模型，而非依赖早于 React 提交的 queueMicrotask
  const menusSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx"), "utf8");
  assert.match(
    menusSrc,
    /focusSelectedModelMenuOption\(menuContentRef\.current\)/,
    "LP-0528：ComposerModelEffortMenu 须在 React 提交完整模型列表后的 effect 中调用 focusSelectedModelMenuOption(menuContentRef.current)",
  );
});

/* ---------- LPK-send-aux-p0-01: LP-0519 / LP-0520 / LP-0521 / LP-0543 / LP-0545 / LP-0547 ---------- */

async function createSendAuxTestFixture({ callImpl, now = () => 1_000_000, readOnly = false, scope = "scope-aux" } = {}) {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const historyStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history-state.ts");
  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore({ initialAuthEpoch: 1 });
  const sidebarStore = storesMod.createSidebarStore();
  const sessionStore = storesMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-aux" });
  const calls = [];
  const notices = [];
  const unreadCleared = [];
  const reloadedThreads = [];
  const reloadedQueues = [];
  let seq = 0;
  let currentScope = scope;
  const mem = new Map();
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async (reqPath, payload, opts) => {
        calls.push({ reqPath, payload, opts });
        if (typeof callImpl === "function") return await callImpl(reqPath, payload, opts);
        return { state: "completed", result: { ok: true } };
      },
      getAuthScope: () => currentScope,
      isReadOnly: () => readOnly,
      randomId: () => `aux-id-${++seq}`,
      now,
    },
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore,
    recoveryStore: null,
    draftBacking: {
      get: k => mem.get(k) ?? null,
      set: (k, v) => mem.set(k, v),
      remove: k => mem.delete(k),
    },
    onNotice: (message, isError = false) => notices.push({ message, isError }),
    onClearThreadUnread: (tid, sc) => unreadCleared.push({ tid, sc }),
    onReloadThread: async tid => {
      reloadedThreads.push(tid);
    },
    queueHooks: {
      reloadQueue: async tid => {
        reloadedQueues.push(tid);
      },
    },
  });
  return {
    composerMod,
    storesMod,
    historyStateMod,
    liveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    composer,
    calls,
    notices,
    unreadCleared,
    reloadedThreads,
    reloadedQueues,
    setScope: next => {
      currentScope = next;
    },
  };
}

// 对齐 6072e9be6 assets/harness/features/composer/session-aux-controller.js:471-521（LP-0519）
test("[LP-0519] 待确认回执区：队列编辑专属恢复文案/禁通用按钮、查回执离线禁用与无障碍文案、打开已创建会话及 fullGoalControls 已人工核对", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");

  assert.equal(typeof composerMod.decoratePendingReceiptItems, "function", "composerController 须导出 decoratePendingReceiptItems");
  assert.equal(typeof composerMod.resolvePendingReceiptBannerView, "function", "composerController 须导出 resolvePendingReceiptBannerView");

  // 1) 队列编辑待确认回执：仅展示「正在确认队列编辑结果。」且不渲染通用查回执/已人工确认
  const qEditPending = { clientMessageId: "q-ed-1", receiptId: "r-q-ed", state: "unknown", action: "editQueued", threadId: "t-1", createdAt: 100 };
  const qEditItems = composerMod.decoratePendingReceiptItems(viewProjectors.projectPendingReceipts(qEditPending), qEditPending, {
    allowCreating: true,
    fullGoalControls: true,
    currentThreadId: "t-1",
    connected: true,
  });
  assert.equal(qEditItems[0].bannerText, "正在确认队列编辑结果。");
  assert.equal(qEditItems[0].showCheckButton, false);
  assert.equal(qEditItems[0].showManualConfirmButton, false);

  // 2) 查回执按钮：按操作类型输出无障碍文案，离线时禁用 disabled
  const goalPending = {
    clientMessageId: "g-1",
    receiptId: "r-g-1",
    state: "unknown",
    action: "create",
    goalMode: true,
    createdAt: 100,
    goalSubmission: { action: "create", phase: "goalSet", threadId: "t-created-goal", firstTurnAccepted: true, goalSet: "unknown" },
  };
  const goalItemsOffline = composerMod.decoratePendingReceiptItems(viewProjectors.projectPendingReceipts(goalPending), goalPending, {
    allowCreating: true,
    fullGoalControls: true,
    currentThreadId: "t-other",
    connected: false,
  });
  assert.equal(goalItemsOffline[0].checkDisabled, true, "离线时查回执按钮必须禁用");
  assert.equal(goalItemsOffline[0].createdGoalThreadId, "t-created-goal", "目标已创建不同会话时须暴露打开已创建会话 ID");
  assert.equal(goalItemsOffline[0].useGoalManualResolve, true, "fullGoalControls 主会话目标回执须走 manuallyResolveGoalComposer");
  assert.equal(goalItemsOffline[0].manualConfirmAriaLabel, "在本机核对后解除目标提交锁定");

  const goalHtml = renderToStaticMarkup(
    React.createElement(bannersMod.PendingReceiptsBanner, {
      receipts: goalItemsOffline,
      backend: "codex",
      connected: false,
      onCheckReceipt: () => {},
      onManualConfirm: () => {},
      onOpenCreatedGoalThread: () => {},
    }),
  );
  assert.match(goalHtml, /aria-label="查询原目标提交回执，不会再次提交"/);
  assert.match(goalHtml, /disabled=""[^>]*aria-label="查询原目标提交回执，不会再次提交"|aria-label="查询原目标提交回执，不会再次提交"[^>]*disabled=""/);
  assert.match(goalHtml, /打开已创建会话/);
  assert.match(goalHtml, /aria-label="打开已创建的会话，只读取数据"/);
  assert.match(goalHtml, /已人工核对/);
  assert.match(goalHtml, /aria-label="在本机核对后解除目标提交锁定"/);

  // 3) 已位于目标新会话或侧边面板（allowCreating=false / fullGoalControls=false）时不显示「打开已创建会话」且不走 goalManualResolve
  const sameThreadGoalItems = composerMod.decoratePendingReceiptItems(viewProjectors.projectPendingReceipts(goalPending), goalPending, {
    allowCreating: true,
    fullGoalControls: false,
    currentThreadId: "t-created-goal",
    connected: true,
  });
  assert.equal(sameThreadGoalItems[0].createdGoalThreadId, null, "已在目标创建会话时不显示打开已创建会话");
  assert.equal(sameThreadGoalItems[0].useGoalManualResolve, false, "非 fullGoalControls 不走主会话目标专属核对");
  assert.equal(sameThreadGoalItems[0].manualConfirmAriaLabel, "确认检查会话后解除锁定");

  // 4) WorkspaceRootApp 接线检查：离线禁用、打开已创建会话、manuallyResolveGoalComposer
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /decoratePendingReceiptItems/, "WorkspaceRootApp 必须调用 decoratePendingReceiptItems");
  assert.match(rootSrc, /manuallyResolveGoalComposer/, "WorkspaceRootApp 必须接入 runtime.manuallyResolveGoalComposer");
});

// 对齐 6072e9be6 assets/harness/features/composer/session-aux-controller.js:522-598（LP-0520）
test("[LP-0520] 待确认回执区：非 Claude/AGY 已人工确认二次弹窗与代次校验、重载队列/会话，及 Claude/AGY 3 分钟放弃等待门槛", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");

  // 1) Claude/AGY 放弃等待门槛必须为 180_000ms（3 分钟），非 Claude/AGY 永不展示「放弃等待」
  const codexLong = viewProjectors.projectPendingReceipts({
    clientMessageId: "cx-1",
    receiptId: "r-cx-1",
    state: "unknown",
    action: "send",
    backend: "codex",
    receiptMissing: true,
    createdAt: 10_000,
  });
  const codexHtml = renderToStaticMarkup(
    React.createElement(bannersMod.PendingReceiptsBanner, {
      receipts: codexLong,
      backend: "codex",
      nowMs: 10_000 + 300_000,
      onGiveUpWaiting: () => {},
    }),
  );
  assert.doesNotMatch(codexHtml, /放弃等待/, "Codex 非 Claude/AGY 回执绝不得展示「放弃等待」");

  const claudeItem = viewProjectors.projectPendingReceipts({
    clientMessageId: "cl-1",
    receiptId: "r-cl-1",
    state: "unknown",
    action: "send",
    backend: "claude",
    createdAt: 10_000,
  });
  const claude20sHtml = renderToStaticMarkup(
    React.createElement(bannersMod.PendingReceiptsBanner, {
      receipts: claudeItem,
      backend: "claude",
      nowMs: 10_000 + 20_000,
      onGiveUpWaiting: () => {},
    }),
  );
  assert.doesNotMatch(claude20sHtml, /放弃等待/, "Claude 未满 180 秒（如 20 秒）不得提前展示「放弃等待」");

  const claude180sHtml = renderToStaticMarkup(
    React.createElement(bannersMod.PendingReceiptsBanner, {
      receipts: claudeItem,
      backend: "claude",
      nowMs: 10_000 + 180_000,
      onGiveUpWaiting: () => {},
    }),
  );
  assert.match(claude180sHtml, /放弃等待/, "Claude 满 180 秒须展示「放弃等待」");
  assert.match(claude180sHtml, /aria-label="放弃等待并把输入恢复到输入框，不会重发；若消息其实已送达，再次发送会重复"/);

  // 2) manualConfirmPendingReceipt：队列 / 目标 / 普通发送三种二次确认文案、取消保留、代次变更中止、确认后清回执并重载
  const fx = await createSendAuxTestFixture();
  assert.equal(typeof fx.composer.manualConfirmPendingReceipt, "function", "composerController 须提供 manualConfirmPendingReceipt");
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: "t-m1", connected: true, deviceId: "dev-1" });

  const confirmCalls = [];
  let confirmResult = true;
  const mockConfirm = async (title, body, label, danger) => {
    confirmCalls.push({ title, body, label, danger });
    return confirmResult;
  };

  // 2a) 队列操作回执 -> 解除队列操作锁定 -> reloadQueue
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "q-m1",
    receiptId: "r-q-m1",
    threadId: "t-m1",
    action: "steerQueued",
    state: "unknown",
    receiptMissing: true,
    createdAt: 1000,
  });
  const okQueue = await fx.composer.manualConfirmPendingReceipt("main", { confirm: mockConfirm });
  assert.equal(okQueue, true);
  assert.equal(confirmCalls[0].title, "解除队列操作锁定");
  assert.equal(confirmCalls[0].body, "请先检查本机或网页会话中的队列状态。解除锁定不会重复提交该队列操作；仅在已核对结果后继续。");
  assert.equal(confirmCalls[0].label, "已核对，解除锁定");
  assert.equal(confirmCalls[0].danger, true);
  assert.equal(targetPending(fx.receiptStore, "main", "t-m1"), null);
  assert.deepEqual(fx.reloadedQueues, ["t-m1"]);

  // 2b) 目标提交回执 -> 核对目标提交
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "g-m1",
    receiptId: "r-g-m1",
    threadId: "t-m1",
    action: "setGoal",
    goalMode: true,
    state: "unknown",
    createdAt: 1000,
  });
  confirmResult = false;
  const cancelGoal = await fx.composer.manualConfirmPendingReceipt("main", { threadId: "t-m1", confirm: mockConfirm });
  assert.equal(cancelGoal, false, "取消确认不得解除锁定");
  assert.equal(confirmCalls[1].title, "核对目标提交");
  assert.equal(confirmCalls[1].body, "请先检查本机或网页会话中的目标状态。解除锁定不会重复提交该目标；仅在已核对结果后继续。");
  assert.ok(targetPending(fx.receiptStore, "main", "t-m1"), "取消后原回执仍须保留");

  // 2c) 普通发送回执 -> 弹窗期间代次变化中止，未变化则清除并 reloadThread
  fx.receiptStore.getState().clearPendingForTarget("main", buildReceiptTargetKey({ threadId: "t-m1" }));
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "s-m1",
    receiptId: "r-s-m1",
    threadId: "t-m1",
    action: "send",
    state: "unknown",
    createdAt: 1000,
  });
  let gen = 1;
  const staleConfirm = await fx.composer.manualConfirmPendingReceipt("main", {
    threadId: "t-m1",
    getRecoveryGeneration: () => gen,
    confirm: async (title, body, label, danger) => {
      confirmCalls.push({ title, body, label, danger });
      gen = 2;
      return true;
    },
  });
  assert.equal(staleConfirm, false, "确认期间 recoveryGeneration 变化必须中止解锁");
  assert.equal(confirmCalls[2].title, "解除发送锁定");
  assert.equal(confirmCalls[2].body, "请先检查本机或网页会话。解除锁定不会重发，但再次发送可能重复执行；仅在已核对结果后继续。");
  assert.ok(targetPending(fx.receiptStore, "main", "t-m1"));

  confirmResult = true;
  const okSend = await fx.composer.manualConfirmPendingReceipt("main", { threadId: "t-m1", getRecoveryGeneration: () => gen, confirm: mockConfirm });
  assert.equal(okSend, true);
  assert.equal(targetPending(fx.receiptStore, "main", "t-m1"), null);
  assert.deepEqual(fx.reloadedThreads, ["t-m1"]);

  // 3) WorkspaceRootApp 接线检查：必须传 onManualConfirmPendingReceipt
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onManualConfirmPendingReceipt:/, "WorkspaceRootApp 必须传入 onManualConfirmPendingReceipt");
  fx.composer.dispose();
});

// 对齐 6072e9be6 assets/harness/features/composer/session-aux-controller.js:564-598（LP-0521）
test("[LP-0521] 放弃等待送达结果：二次确认「放弃并恢复输入」、先恢复原输入草稿再清回执、失败保留回执并还原编辑态", async () => {
  let nowMs = 500_000;
  const fx = await createSendAuxTestFixture({ now: () => nowMs });
  assert.equal(typeof fx.composer.giveUpPendingReceipt, "function", "composerController 须提供 giveUpPendingReceipt");

  // 1) 未满 180 秒或非 Claude/AGY 直接拒绝
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "cl-g1",
    receiptId: "r-cl-g1",
    threadId: "claude-1",
    action: "send",
    backend: "claude",
    state: "unknown",
    createdAt: nowMs - 100_000,
    draft: { text: "需要安全恢复的文本" },
  });
  assert.equal(await fx.composer.giveUpPendingReceipt("main", { threadId: "claude-1", confirm: async () => true }), false, "未满 180s 不得触发放弃等待");

  // 2) 满 180 秒：弹窗文案对齐「放弃等待送达结果」/「放弃并恢复输入」，确认后恢复输入再清回执
  nowMs += 90_000;
  const dialogs = [];
  const okGiveUp = await fx.composer.giveUpPendingReceipt("main", {
    threadId: "claude-1",
    confirm: async (title, body, label, danger) => {
      dialogs.push({ title, body, label, danger });
      return true;
    },
  });
  assert.equal(okGiveUp, true);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, "放弃等待送达结果");
  assert.equal(dialogs[0].body, "等待较久仍无法确认这条消息是否送达。放弃后内容会恢复到输入框，不会自动重发；如果它其实已经送达，再次发送会重复。");
  assert.equal(dialogs[0].label, "放弃并恢复输入");
  assert.equal(dialogs[0].danger, true);
  assert.equal(targetPending(fx.receiptStore, "main", "claude-1"), null, "恢复成功后才清除回执");
  const savedDraft = await fx.composer.loadDraft("claude-1");
  assert.equal(savedDraft?.text, "需要安全恢复的文本", "放弃等待在空槽位下须直接落盘保留原输入草稿（对齐 draft-restore.js:474-482）");
  assert.equal((await fx.composer.listFailedRecoveries("claude-1")).length, 0, "直接落盘保留后不得残留冗余失败恢复条");

  // 2b) 第二轮回归（LP-0521）：接入生产 onAutoRestoreDraft 钩子且当前槽位可恢复时，「放弃并恢复输入」必须直接将草稿落回输入框并清掉冗余恢复条
  const autoRestored = [];
  fx.composer.setRuntimeHooks({
    onAutoRestoreDraft: async (tid, nextDraft) => {
      autoRestored.push({ tid, text: nextDraft.text });
      return true;
    },
  });
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "cl-g1-auto",
    receiptId: "r-cl-g1-auto",
    threadId: "claude-auto-521",
    action: "send",
    backend: "claude",
    state: "unknown",
    createdAt: nowMs - 200_000,
    draft: { text: "LPV_RECOVER_521" },
  });
  assert.equal(await fx.composer.giveUpPendingReceipt("main", { threadId: "claude-auto-521", confirm: async () => true }), true);
  assert.deepEqual(autoRestored, [{ tid: "claude-auto-521", text: "LPV_RECOVER_521" }], "放弃等待后必须自动恢复草稿到当前空输入框");
  assert.equal((await fx.composer.listFailedRecoveries("claude-auto-521")).length, 0, "已自动恢复至输入框后不得残留冗余失败恢复条");
  fx.composer.setRuntimeHooks({ onAutoRestoreDraft: undefined });

  // 3) 历史编辑回执：恢复失败时必须还原 editingMessage、保留原回执并提示「输入恢复失败，原请求回执已保留，请勿重新发送。」
  fx.receiptStore.getState().setPending("main", {
    clientMessageId: "agy-e1",
    receiptId: "r-agy-e1",
    threadId: "antigravity-1",
    action: "editMessage",
    backend: "antigravity",
    state: "unknown",
    createdAt: nowMs - 200_000,
    draft: { text: "修改后的历史正文" },
  });
  let editState = { threadId: "antigravity-1", messageId: "m-1" };
  let afterEditClearedCount = 0;
  const failGiveUp = await fx.composer.giveUpPendingReceipt("main", {
    threadId: "antigravity-1",
    allowEdit: true,
    editingThreadId: "antigravity-1",
    confirm: async () => true,
    onClearEditingMessage: () => {
      const prev = editState;
      editState = null;
      return prev;
    },
    onRestoreEditingMessage: prev => {
      editState = prev;
    },
    onAfterEditCleared: () => {
      afterEditClearedCount += 1;
    },
    onRecoverDraft: async () => {
      throw new Error("");
    },
  });
  assert.equal(failGiveUp, false, "恢复失败必须中止结案");
  assert.deepEqual(editState, { threadId: "antigravity-1", messageId: "m-1" }, "恢复失败必须还原 editingMessage");
  assert.equal(afterEditClearedCount, 0);
  assert.ok(targetPending(fx.receiptStore, "main", "antigravity-1"), "恢复失败必须保留原请求回执");
  assert.equal(fx.notices.at(-1)?.message, "输入恢复失败，原请求回执已保留，请勿重新发送。");
  assert.equal(fx.notices.at(-1)?.isError, true);

  // 4) 编辑恢复成功：清 editingMessage、触发 onAfterEditCleared、清除回执
  const okEditGiveUp = await fx.composer.giveUpPendingReceipt("main", {
    threadId: "antigravity-1",
    allowEdit: true,
    editingThreadId: "antigravity-1",
    confirm: async () => true,
    onClearEditingMessage: () => {
      const prev = editState;
      editState = null;
      return prev;
    },
    onAfterEditCleared: () => {
      afterEditClearedCount += 1;
    },
  });
  assert.equal(okEditGiveUp, true);
  assert.equal(editState, null);
  assert.equal(afterEditClearedCount, 1);
  assert.equal(targetPending(fx.receiptStore, "main", "antigravity-1"), null);
  fx.composer.dispose();
});

// 对齐 6072e9be6 assets/harness/features/composer/session-send-controller.js:2328-2381（LP-0543）
test("[LP-0543] retryFailedTurn：前置安全门控、防重入与活动锁、清行内错误、成功后清未读重载、失败捕获提示「重试失败」", async () => {
  let rejectNext = null;
  let holdPromise = null;
  let releaseHold = null;
  const fx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath !== "/api/action/retryTurn") return { ok: true };
      if (holdPromise) await holdPromise;
      if (rejectNext) {
        const err = rejectNext;
        rejectNext = null;
        throw err;
      }
      return { ok: true };
    },
  });
  const tid = "codex-retry-1";
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: tid, connected: true, readOnly: false });
  fx.liveStore.getState().putLiveSnapshot(tid, { thread: { id: tid, backend: "codex", status: { type: "idle" } }, turns: [] });

  // 1) 前置安全门控：离线 / 实例未启用 / 只读 / 删除锁 / 压缩锁 / 活跃轮次 / fastSaving / pending 均阻断
  const blockedCases = [
    ["离线", { online: false }],
    ["实例未启用", { instanceReady: false }],
    ["只读", { readOnly: true }],
    ["删除锁", { deletionLocked: true }],
    ["已删除", { deleted: true }],
    ["快速模式保存中", { fastSaving: true }],
    ["压缩锁", { compactionLocked: true }],
    ["活跃轮次", { activeThread: true }],
  ];
  for (const [label, opts] of blockedCases) {
    const ok = await fx.composer.retryFailedTurn(tid, "turn-1", opts);
    assert.equal(ok, false, `${label} 时必须阻止 retryFailedTurn`);
  }
  assert.equal(fx.calls.length, 0, "门控拦截不得发出 /api/action/retryTurn");

  // 2) 重入锁 + 活动态锁 + 清行内错误 + 成功后清未读并重载会话
  fx.historyStateMod.setThreadInlineError(tid, { message: "旧行内错误" });
  holdPromise = new Promise(resolve => {
    releaseHold = resolve;
  });
  let epoch = 1;
  const p1 = fx.composer.retryFailedTurn(tid, "turn-1", {
    bindingEpoch: 1,
    getBindingEpoch: () => epoch,
    getCurrentThreadId: () => tid,
  });
  assert.equal(fx.historyStateMod.threadInlineError(tid), null, "发起重试须先清除旧行内错误");
  assert.equal(fx.receiptStore.getState().owners.main?.activities.busy, true, "重试进行中须登记 busy 锁");
  const concurrent = await fx.composer.retryFailedTurn(tid, "turn-1");
  assert.equal(concurrent, false, "同会话重试在途必须拦截并发重入");
  releaseHold();
  holdPromise = null;
  assert.equal(await p1, true);
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.receiptStore.getState().owners.main?.activities.busy, false, "完成后须释放 busy 锁");
  assert.equal(fx.unreadCleared.length, 1, "重试成功后须清除未读");
  assert.deepEqual(fx.reloadedThreads, [tid], "同作用域/同代次/同会话下须重载会话");

  // 3) 失败捕获异常并提示 error.message || 「重试失败」，pendingFeedback 不弹冗余提示
  rejectNext = new Error("");
  const failEmpty = await fx.composer.retryFailedTurn(tid, "turn-2");
  assert.equal(failEmpty, false, "重试失败须捕获异常并返回 false，不得抛出未捕获拒绝");
  assert.equal(fx.notices.at(-1)?.message, "重试失败");
  assert.equal(fx.notices.at(-1)?.isError, true);

  rejectNext = Object.assign(new Error("自定义错误"), { pendingFeedback: true });
  const prevNoticeLen = fx.notices.length;
  assert.equal(await fx.composer.retryFailedTurn(tid, "turn-3"), false);
  assert.equal(fx.notices.length, prevNoticeLen, "pendingFeedback 错误不弹冗余重试失败提示");
  fx.composer.dispose();
});

// 对齐 6072e9be6 assets/harness/features/composer/session-send-controller.js:2115-2220（LP-0545）
test("[LP-0545] sendSessionMessage#part4：OPT-017 发送后清手动未读保护与蓝点、424 仅顶部 Toast「账号未登录」、普通阻断失败写正文内联错误条与 pendingFeedback 兜底", async () => {
  let nextAction = async () => ({ state: "completed", result: { ok: true, threadId: "t-545", deliveryState: "accepted" } });
  const fx = await createSendAuxTestFixture({
    callImpl: async (reqPath, payload) => nextAction(reqPath, payload),
  });
  const tid = "t-545";
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: tid, connected: true, deviceId: "dev-545" });

  // 1) OPT-017：已有会话直发/入队成功后解除手动未读保护并清除本地未读蓝点
  fx.sidebarStore.getState().holdManualUnread(tid, "scope-aux");
  fx.sessionStore.setState({
    sidebar: {
      threads: [{ id: tid, title: "未读会话", hasUnreadTurn: true, priority: { attentionState: "unread", active: false } }],
      pinned: [{ id: tid, title: "未读会话", hasUnreadTurn: true }],
      projects: [{ id: "p1", name: "P1", threads: [{ id: tid, title: "未读会话", hasUnreadTurn: true }] }],
    },
  });
  assert.equal(typeof fx.composerMod.clearLocalThreadUnreadAfterSend, "function", "composerController 须导出 clearLocalThreadUnreadAfterSend");
  const okSend = await fx.composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "hello" } });
  assert.equal(okSend.status, "completed");
  assert.equal(fx.unreadCleared.length, 1, "发送受理后须触发 onClearThreadUnread");
  fx.composerMod.clearLocalThreadUnreadAfterSend(tid, {
    scope: "scope-aux",
    sidebarStore: fx.sidebarStore,
    sessionStore: fx.sessionStore,
    liveStore: fx.liveStore,
  });
  assert.equal(fx.sidebarStore.getState().isManualUnreadHeld(tid, "scope-aux"), false, "必须解除手动未读保护");
  assert.equal(fx.sessionStore.getState().sidebar.threads[0].hasUnreadTurn, false, "必须清除最近会话未读蓝点");
  assert.equal(fx.sessionStore.getState().sidebar.pinned[0].hasUnreadTurn, false, "必须清除置顶会话未读蓝点");
  assert.equal(fx.sessionStore.getState().sidebar.projects[0].threads[0].hasUnreadTurn, false, "必须清除项目下会话未读蓝点");

  // 2) 账号未登录（424 / backendAuthRequired）：无论新建还是已有会话，仅顶部 Toast「账号未登录」，绝不写正文内联错误条
  fx.historyStateMod.clearThreadInlineError(tid);
  nextAction = async () => {
    throw Object.assign(new Error("CLI 未登录，请先运行 login"), { code: 424, backendAuthRequired: true });
  };
  const authFailExisting = await fx.composer.submitMessage({ creating: false, threadId: tid, backend: "claude", draft: { text: "hi" } });
  assert.equal(authFailExisting.status, "failed");
  assert.equal(authFailExisting.error, "账号未登录", "424 失败须规范为顶部 Toast 文案「账号未登录」");
  assert.equal(authFailExisting.backendAuthRequired, true);
  assert.equal(authFailExisting.inlineError, false);
  assert.equal(authFailExisting.suppressNotice, false);
  assert.equal(fx.historyStateMod.threadInlineError(tid), null, "账号未登录绝不得写入会话正文内联错误条");

  const authFailNew = await fx.composer.submitMessage({ creating: true, projectId: "p1", backend: "claude", draft: { text: "new" } });
  assert.equal(authFailNew.error, "账号未登录");
  assert.equal(authFailNew.backendAuthRequired, true);
  assert.equal(authFailNew.inlineError, false);

  // 3) 已有会话普通阻断失败（明确失败的 HTTP 502）：写入 threadInlineError 在正文渲染错误条，不重复弹顶部 Toast
  nextAction = async () => {
    throw Object.assign(new Error("上游网关 502 失败"), { code: 502, operationState: "failed" });
  };
  const inlineFail = await fx.composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "boom" } });
  assert.equal(inlineFail.status, "failed");
  assert.equal(inlineFail.inlineError, true, "已有会话 502 失败须走正文内联错误条");
  assert.equal(inlineFail.suppressNotice, true, "正文内联错误条场景不再重复弹顶部 Toast");
  const storedInline = fx.historyStateMod.threadInlineError(tid);
  assert.ok(storedInline, "必须调用 setThreadInlineError 写入会话内联错误");
  assert.equal(storedInline.statusCode, 502);
  assert.equal(storedInline.inlineSendFailure, true);
  assert.equal(storedInline.source, "codex");

  // 4) pendingFeedback 且无具体原因时兜底「操作结果待确认」
  nextAction = async () => ({ state: "pending", result: { ok: false } });
  const pendingOut = await fx.composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "slow" } });
  assert.equal(pendingOut.status, "pending");
  assert.equal(pendingOut.error, "操作结果待确认", "pending/unknown 无原因时须兜底「操作结果待确认」");

  // 5) WorkspaceRootApp 接线检查：读取 threadInlineError 渲染正文内联错误条 & OPT-017 清未读
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /threadInlineError\(/, "WorkspaceRootApp 必须读取 threadInlineError 渲染正文内联错误条");
  assert.match(rootSrc, /clearLocalThreadUnreadAfterSend/, "WorkspaceRootApp 发送受理后须清理手动未读保护与蓝点");
  fx.historyStateMod.clearThreadInlineError(tid);
  fx.composer.dispose();
});

// 搬自旧用例 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:2951-3059（LP-0547）
test("[LP-0547] warmSessionOnInput：90 秒节流续期、10 项前置门控（含非 Claude 与 externalWriter）、失败静默及 WorkspaceRootApp 输入接线", async () => {
  const makeWarmHarness = async (overrides = {}) => {
    let nowMs = 1_000_000;
    const fx = await createSendAuxTestFixture({
      now: () => nowMs,
      readOnly: overrides.readOnly === true,
      callImpl: overrides.callImpl ?? (async () => ({ ok: true })),
    });
    const tid = overrides.selectedId === undefined ? "claude-thread" : overrides.selectedId;
    fx.sessionStore.getState().syncFromCoreState({
      selectedThreadId: tid,
      connected: overrides.connected !== false,
      readOnly: overrides.sessionReadOnly === true,
    });
    if (overrides.busy === true) {
      fx.receiptStore.getState().setActivity("main", { busy: true, sending: true });
    }
    const baseThread = overrides.thread === undefined ? { id: "claude-thread", backend: "claude", status: { type: "idle" } } : overrides.thread;
    const thread = baseThread && overrides.externalWriter === true ? { ...baseThread, externalWriter: true } : baseThread;
    if (tid && thread) {
      fx.liveStore.getState().putLiveSnapshot(tid, {
        thread,
        turns: overrides.active ? [{ id: "turn-active", status: "inProgress", items: [] }] : [],
      });
    }
    const run = () =>
      fx.composer.warmSessionOnInput({
        threadId: tid,
        backend: overrides.backend ?? "claude",
        text: overrides.text === undefined ? "写一半的消息" : overrides.text,
        creating: overrides.creating === true,
        capabilities: overrides.capabilities === undefined ? { warmSession: true } : overrides.capabilities,
      });
    return {
      fx,
      calls: fx.calls,
      advance: ms => {
        nowMs += ms;
      },
      warmSessionOnInput: run,
    };
  };

  // 旧用例 1（11-compaction-fork-scheduled.case.mjs:3006）：同一会话 90 秒最多提交一次，输入持续时在收回前续期
  const h1 = await makeWarmHarness();
  h1.warmSessionOnInput();
  h1.warmSessionOnInput();
  assert.deepEqual(
    h1.calls.map(c => ({ reqPath: c.reqPath, payload: c.payload })),
    [{ reqPath: "/api/action/warmSession", payload: { threadId: "claude-thread" } }],
  );
  // 真实通道 requestRemote（channels.js:301）要求所有 /api/action/* 必须带合法 Idempotency-Key 头，否则直接拒绝且被静默吞错。
  const warmKey = h1.calls[0]?.opts?.idempotencyKey;
  assert.equal(typeof warmKey, "string", "warmSession 必须携带字符串 idempotencyKey，避免被 channels.js:301 拒绝");
  assert.match(warmKey, /^[a-zA-Z0-9-]{1,100}$/, "warmSession idempotencyKey 必须匹配 channels.js:301 格式约束");
  h1.advance(89_000);
  h1.warmSessionOnInput();
  assert.equal(h1.calls.length, 1, "90 秒内不重复提交，不是每个按键一次请求");
  h1.advance(2_000);
  h1.warmSessionOnInput();
  assert.equal(h1.calls.length, 2, "服务端 2 分钟收回未使用的预热 CLI，输入持续时续一次");
  h1.fx.composer.dispose();

  // 旧用例 2（11-compaction-fork-scheduled.case.mjs:3019）：只在可写、空闲、有文字且服务端声明能力时提交（全部 10 种拦截场景）
  const cases = {
    没有声明能力的旧服务端: { capabilities: {} },
    未连接: { connected: false },
    新建会话: { creating: true },
    正在发送: { busy: true },
    "不是 Claude 会话": { backend: "codex" },
    会话详情尚未载入: { thread: { id: "other", backend: "claude" } },
    "只读（设备只读）": { readOnly: true },
    "只读（被别的应用占用）": { externalWriter: true },
    会话正在执行: { active: true },
    编辑框没有文字: { text: "   \n" },
    没有选中会话: { selectedId: null },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const h = await makeWarmHarness(overrides);
    h.warmSessionOnInput();
    assert.equal(h.calls.length, 0, name);
    h.fx.composer.dispose();
  }

  // 旧用例 3（11-compaction-fork-scheduled.case.mjs:3039）：请求失败静默，不提示也不影响输入，失败后仍按 90 秒限频
  let attempts = 0;
  const inFlight = [];
  const flushWarmInFlight = async () => {
    await Promise.allSettled(inFlight.splice(0));
    await Promise.resolve();
    await Promise.resolve();
  };
  const h3 = await makeWarmHarness({
    callImpl: () => {
      attempts += 1;
      const req = (async () => {
        throw new Error("服务端暂时不可用");
      })();
      req.catch(() => {});
      inFlight.push(req);
      return req;
    },
  });
  h3.warmSessionOnInput();
  await flushWarmInFlight();
  assert.equal(attempts, 1);
  assert.equal(h3.fx.notices.length, 0);
  h3.advance(89_000);
  h3.warmSessionOnInput();
  await flushWarmInFlight();
  assert.equal(attempts, 1, "失败后仍按间隔限频，不会被每个按键重试");
  h3.advance(2_000);
  h3.warmSessionOnInput();
  await flushWarmInFlight();
  assert.equal(attempts, 2);
  h3.fx.composer.dispose();

  // 4) WorkspaceRootApp 与 SideSessionViewParts 输入事件均必须调用同一 composer.warmSessionOnInput
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /composer\.warmSessionOnInput\(/, "WorkspaceRootApp 输入事件必须调用 composer.warmSessionOnInput");
  const sidePartsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewParts.tsx"), "utf8");
  assert.match(sidePartsSrc, /composer\.warmSessionOnInput\(/, "SideSessionViewParts 侧边会话输入事件也必须复用 composer.warmSessionOnInput");

  // 5) 跨后端统一预热（warmSessionUnified: true）：覆盖 AGY/Codex 已有会话与已选项目的新建会话，且按目标键独立 90s 节流
  let nowUnified = 2_000_000;
  const fxUnified = await createSendAuxTestFixture({
    now: () => nowUnified,
    callImpl: async () => ({ ok: true }),
  });
  fxUnified.sessionStore.getState().syncFromCoreState({
    selectedThreadId: "antigravity-t1",
    connected: true,
    readOnly: false,
  });
  fxUnified.liveStore.getState().putLiveSnapshot("antigravity-t1", {
    thread: { id: "antigravity-t1", backend: "antigravity", status: { type: "idle" } },
    turns: [],
  });
  fxUnified.liveStore.getState().putLiveSnapshot("codex-t1", {
    thread: { id: "codex-t1", backend: "codex", status: { type: "idle" } },
    turns: [],
  });
  const unifiedCaps = { warmSession: true, warmSessionUnified: true };
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "hello agy",
      capabilities: unifiedCaps,
    }),
    true,
    "统一架构下 AGY 空闲已有会话输入必须触发预热",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "codex-t1",
      backend: "codex",
      text: "hello codex",
      capabilities: unifiedCaps,
    }),
    true,
    "统一架构下 Codex 空闲已有会话输入必须触发预热",
  );
  // 新建会话：缺少 projectId 不预热；带 projectId + instanceId + 合法 permissionMode 触发新建目标预热，且按权限组合独立节流。
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: null,
      text: "no project",
      capabilities: unifiedCaps,
    }),
    false,
    "新建会话未选项目目录时不得预热",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-1",
      permissionMode: "bypassPermissions",
      text: "new agy chat",
      capabilities: unifiedCaps,
    }),
    true,
    "统一架构下已选项目的新建 AGY 会话必须触发目标预热",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-1",
      permissionMode: "bypassPermissions",
      text: "new agy chat 2",
      capabilities: unifiedCaps,
    }),
    false,
    "90 秒内同新建目标不得重复预热",
  );
  assert.deepEqual(
    fxUnified.calls.map(c => ({ reqPath: c.reqPath, payload: c.payload })),
    [
      { reqPath: "/api/action/warmSession", payload: { threadId: "antigravity-t1" } },
      { reqPath: "/api/action/warmSession", payload: { threadId: "codex-t1" } },
      {
        reqPath: "/api/action/warmSession",
        payload: {
          backend: "antigravity",
          instanceId: "antigravity:local",
          projectId: "proj-1",
          permissionMode: "bypassPermissions",
        },
      },
    ],
  );
  nowUnified += 91_000;
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-1",
      permissionMode: "bypassPermissions",
      text: "renew after 91s",
      capabilities: unifiedCaps,
    }),
    true,
    "新建目标超过 90 秒后应允许续期预热",
  );
  // 6) 行内编辑预热使用独立节流键 `edit:<id>` 并透传 intent:"edit"，不被普通预热 90 秒节流吞掉，新建态不允许 intent:"edit"
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "普通输入先预热",
      creating: false,
      capabilities: unifiedCaps,
    }),
    true,
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "紧接着点开编辑框",
      creating: false,
      intent: "edit",
      capabilities: unifiedCaps,
    }),
    true,
    "行内编辑预热必须使用独立节流键，不得被普通输入预热 90 秒节流吞掉",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "90 秒内继续编辑",
      creating: false,
      intent: "edit",
      capabilities: unifiedCaps,
    }),
    false,
    "90 秒内同会话重复编辑预热应节流",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-1",
      text: "新建态禁止 edit 意图",
      intent: "edit",
      capabilities: unifiedCaps,
    }),
    false,
    "新建态不得触发 intent:edit 预热",
  );
  const lastWarmCall = fxUnified.calls[fxUnified.calls.length - 1];
  assert.deepEqual(lastWarmCall?.payload, { threadId: "antigravity-t1", intent: "edit" });
  // 旧服务端（无 warmSessionUnified）下编辑预热对 Claude 降级不发 intent，对 AGY 跳过
  const legacyCallsBefore = fxUnified.calls.length;
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "旧后台不发 AGY",
      creating: false,
      intent: "edit",
      capabilities: { warmSession: true },
    }),
    false,
  );
  assert.equal(fxUnified.calls.length, legacyCallsBefore);
  const editInlineSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageEditInline.tsx"), "utf8");
  assert.match(editInlineSrc, /onWarmInput\?\.\(/, "MessageEditInline 输入变更时应触发编辑预热回调");
  assert.match(rootSrc, /intent:\s*"edit"/, "WorkspaceRootApp 行内编辑打开与输入变更应透传 intent:'edit'");
  assert.match(rootSrc, /composer\.invalidateWarmSession\(/, "WorkspaceRootApp 提交编辑前必须失效旧编辑预热节流缓存");

  // 7) 边界加固：invalidateWarmSession 解除 90s 节流（支持二次编辑即刻预热）、allowEmptyText 仅对 edit 生效、已有会话 pending 回执拦截预热
  fxUnified.composer.invalidateWarmSession("antigravity-t1");
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "",
      creating: false,
      intent: "edit",
      allowEmptyText: true,
      capabilities: unifiedCaps,
    }),
    true,
    "编辑提交失效节流缓存后，二次打开纯图/空正文编辑框应立即再次预热",
  );
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "antigravity-t1",
      backend: "antigravity",
      text: "",
      creating: false,
      allowEmptyText: true,
      capabilities: unifiedCaps,
    }),
    false,
    "普通输入不得借 allowEmptyText 绕过空正文校验",
  );
  fxUnified.composer.invalidateWarmSession("codex-t1");
  fxUnified.receiptStore.getState().setPending("main", {
    clientMessageId: "req-pending-warm-guard",
    receiptId: "req-pending-warm-guard",
    threadId: "codex-t1",
    state: "unknown",
  });
  assert.equal(
    fxUnified.composer.warmSessionOnInput({
      threadId: "codex-t1",
      backend: "codex",
      text: "待确认回执期间不预热",
      creating: false,
      intent: "edit",
      capabilities: unifiedCaps,
    }),
    false,
    "已有会话存在待确认回执期间不得触发预热",
  );
  fxUnified.composer.dispose();
});

// 尾项接线核对（LP-0198 删除确认弹窗文案/按钮/confirming 锁 + 退场期保留载荷不闪变「退出」 + LP-0518 projectPendingReceipts 透传）
test("[LP-0198/LP-0518] WorkspaceRootApp 删除确认弹窗文案与 confirming 锁及 projectPendingReceipts 透传选项", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.resolveRootConfirmDialogContent, "function", "WorkspaceRootApp 须导出 resolveRootConfirmDialogContent");

  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  const hasCallNamed = (ast, method) => findCalls(ast, c => (c.callee?.type === "MemberExpression" && !c.callee.computed && c.callee.property?.name === method) || (c.callee?.type === "Identifier" && c.callee.name === method)).length > 0;
  assert.ok(hasCallNamed(rootAst, "beginDeletionConfirm"), "LP-0198：打开删除确认弹窗前须登记 confirming 锁");
  assert.ok(hasCallNamed(rootAst, "cancelDeletionConfirm"), "LP-0198：取消或退出删除确认弹窗须释放 confirming 锁");
  assert.equal(findCalls(rootAst, c => getMemberPath(c.callee) === "setConfirmState" && c.arguments[0]?.type === "Literal" && c.arguments[0].value === null).length, 0, "关闭确认弹窗时不得清空 payload");
  assert.ok(
    findCalls(rootAst, c => getMemberPath(c.callee) === "setConfirmDialog" && c.arguments[0]?.type === "ArrowFunctionExpression").some(c => {
      const body = unwrapParens(c.arguments[0].body);
      return body?.type === "ObjectExpression" && body.properties.some(p => p.type === "SpreadElement") && getObjProp(body, "open")?.value?.value === false;
    }),
    "关闭确认弹窗时须仅将 open 置为 false",
  );
  const confirmEl = findJsxOpenings(rootAst, el => getMemberPath(el.name) === "ConfirmDialog")[0];
  assert.ok(confirmEl, "应能定位根级 ConfirmDialog");
  const openChangeText = astNodeText(rootAst, getJsxAttrValueNode(confirmEl, "onOpenChange"));
  assert.ok(openChangeText.includes("!open") && openChangeText.includes("confirmDialog.open") && openChangeText.includes("!confirmBusy"), "退场期间重复触发 onOpenChange(false) 不得重复结算取消");
  const confirmBody = getJsxAttrValueNode(confirmEl, "onConfirm")?.body;
  const firstGuard = confirmBody?.body?.[0];
  assert.ok(firstGuard?.type === "IfStatement" && astNodeText(rootAst, firstGuard.test).includes("!confirmDialog.open") && astNodeText(rootAst, firstGuard.test).includes("!confirmState") && astNodeText(rootAst, firstGuard.test).includes("confirmBusy"), "退场期间触发 onConfirm 不得执行副作用");

  const emptyContent = rootMod.resolveRootConfirmDialogContent(null);
  assert.equal(emptyContent.title, "", "无载荷时不得兜底渲染「退出」标题");
  assert.equal(emptyContent.confirmLabel, "", "无载荷时不得兜底渲染「退出」按钮");
  assert.equal(emptyContent.description, null, "无载荷时不得兜底渲染退出说明");
  assert.equal(emptyContent.tone, "info");

  const deleteContent = rootMod.resolveRootConfirmDialogContent({
    kind: "delete",
    thread: { id: "th-1", title: "测试会话" },
  });
  assert.equal(deleteContent.tone, "danger");
  assert.equal(deleteContent.title, "删除会话");
  assert.equal(deleteContent.confirmLabel, "删除会话");
  assert.equal(deleteContent.description, "将永久删除「测试会话」及其原生会话历史与草稿，不可恢复；项目文件不受影响。");

  const untitledDeleteContent = rootMod.resolveRootConfirmDialogContent({
    kind: "delete",
    thread: { id: "th-2", title: "" },
  });
  assert.equal(untitledDeleteContent.description, "将永久删除「未命名会话」及其原生会话历史与草稿，不可恢复；项目文件不受影响。");

  const removeContent = rootMod.resolveRootConfirmDialogContent({
    kind: "remove-project",
    project: { id: "proj-1", name: "示例项目", path: "E:/code/demo" },
  });
  assert.equal(removeContent.tone, "danger");
  assert.equal(removeContent.title, "移除项目");
  assert.equal(removeContent.confirmLabel, "移除");

  const trustContent = rootMod.resolveRootConfirmDialogContent({
    kind: "claude-project-trust",
    instanceLabel: "Claude 本机",
    trustPath: "E:/code/demo",
  });
  assert.equal(trustContent.tone, "warning");
  assert.equal(trustContent.title, "信任 Claude 项目目录");
  assert.equal(trustContent.confirmLabel, "信任并继续");

  const protocolContent = rootMod.resolveRootConfirmDialogContent({
    kind: "protocol",
    title: "解除压缩锁定",
    body: "确认解除？",
    confirmLabel: "解除锁定",
    danger: true,
    className: "compaction-unlock",
  });
  assert.equal(protocolContent.tone, "danger");
  assert.equal(protocolContent.title, "解除压缩锁定");
  assert.equal(protocolContent.confirmLabel, "解除锁定");
  assert.equal(protocolContent.className, "compaction-unlock");

  const logoutContent = rootMod.resolveRootConfirmDialogContent({
    kind: "logout",
    expectedDeviceId: "dev-1",
  });
  assert.equal(logoutContent.tone, "danger");
  assert.equal(logoutContent.title, "退出");
  assert.equal(logoutContent.confirmLabel, "退出");
  assert.equal(logoutContent.description, "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。");

  assert.ok(
    findCalls(rootAst, c => {
      if (getMemberPath(c.callee) !== "projectPendingReceipts" || c.arguments[1]?.type !== "ObjectExpression") return false;
      const opts = c.arguments[1];
      return Boolean(getObjProp(opts, "currentDeviceId") && getObjProp(opts, "backend") && getObjProp(opts, "instanceDisabled"));
    }).length > 0,
    "LP-0518：WorkspaceRootApp 须向 projectPendingReceipts 透传 currentDeviceId、backend 与 instanceDisabled",
  );
});

// ==================== LPK-queue-root-p0-01：LP-0062 / LP-0643 / LP-0644 / LP-0598 / LP-0575 ====================

test("[LP-0062] 队列投影/菜单/压缩提交与 Claude 能力透传（搬运 05-goal-queue-compaction.case.mjs:1324-1872）", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const compactionMod = await server.ssrLoadModule("/src/protocol/conversation/compaction.ts");
  const coreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const { projectQueuedMessages } = viewProjectors;

  assert.equal(typeof queueMod.resolveQueuedRowPresentation, "function", "QueueSection 须导出 resolveQueuedRowPresentation");
  assert.equal(typeof rootMod.resolveCompactionSubmitBlockReason, "function", "WorkspaceRootApp 须导出 resolveCompactionSubmitBlockReason");

  const noop = () => {};
  const rowPres = (item, opts = {}) =>
    queueMod.resolveQueuedRowPresentation({
      item,
      index: opts.index ?? 0,
      backend: opts.backend ?? "codex",
      supportsRemoteQueue: opts.supportsRemoteQueue ?? false,
      supportsQueueSendNow: opts.supportsQueueSendNow ?? false,
      active: opts.active ?? false,
      compacting: opts.compacting ?? false,
      waitingForForm: opts.waitingForForm ?? false,
      readOnly: opts.readOnly ?? false,
      busy: opts.busy ?? false,
      steeringDelayed: opts.steeringDelayed ?? false,
      onEditQueued: noop,
      onPauseQueued: noop,
      onResumeQueued: noop,
      onDeleteQueued: noop,
    });

  // 1) C2-0456：排队压缩按操作展示，可删除和重排，执行中不能引导或编辑
  const compactMsgs = projectQueuedMessages([
    { id: "compact", action: "compact", text: "压缩上下文", submission: { status: "queued" } },
    { id: "ordinary", text: "普通消息", submission: { status: "queued" } },
  ]);
  assert.equal(compactMsgs[0].canSendNow, true, "缺省 canSendNow 必须默认为 true");
  const compactActive = rowPres(compactMsgs[0], { active: true });
  assert.equal(compactActive.primaryDisabled, true);
  assert.deepEqual(
    compactActive.menuItems.map(m => m.id),
    ["pause", "remove"],
  );
  assert.equal(queueMod.isQueueSectionReorderAllowed(compactMsgs, { hasOnReorder: true }), true);
  assert.equal(rowPres(compactMsgs[0], { active: false }).primaryDisabled, false);

  // 2) C2-0457：已接受的本地队列残留不算待执行，不提供引导/编辑/重排，保留明确移除入口
  const mixedAccepted = projectQueuedMessages([
    { id: "consumed", clientUserMessageId: "client-a", text: "已接受的原消息", submission: { status: "queued" }, remoteDeliveryState: "accepted" },
    { id: "waiting", clientUserMessageId: "client-b", text: "尚未执行的消息", submission: { status: "queued" } },
  ]);
  const acceptedHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: mixedAccepted,
      supportsRemoteQueue: false,
      active: false,
      onReorderQueued: noop,
      onSteerQueued: noop,
      onEditQueued: noop,
      onPauseQueued: noop,
      onDeleteQueued: noop,
    }),
  );
  assert.ok(acceptedHtml.includes('aria-label="原生消息队列，1 条待执行，1 条已发送待同步"'));
  assert.equal(queueMod.isQueueSectionReorderAllowed(mixedAccepted, { hasOnReorder: true }), false, "含 accepted 残留项时不得允许重排");
  const acceptedPres = rowPres(mixedAccepted[0]);
  assert.equal(acceptedPres.primaryDisabled, true);
  assert.equal(acceptedPres.primaryAriaLabel, "消息已发送，队列记录待同步");
  assert.equal(acceptedPres.menuDisabled, false);
  assert.equal(acceptedPres.menuItems.find(m => m.id === "edit")?.disabled, true);
  assert.equal(acceptedPres.menuItems.find(m => m.id === "remove")?.label, "移除已发送记录");
  assert.equal(rowPres(mixedAccepted[1]).primaryDisabled, false);

  // 3) C2-0458 & C2-0459：普通队列 & 主/侧边压缩期间仅禁引导，编辑/删除/排序可用
  const normalPair = projectQueuedMessages([
    { id: "a", text: "待执行-a", submission: { status: "queued" } },
    { id: "b", text: "待执行-b", submission: { status: "queued" } },
  ]);
  const normalHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: normalPair,
      supportsRemoteQueue: false,
      onReorderQueued: noop,
      onSteerQueued: noop,
      onEditQueued: noop,
      onPauseQueued: noop,
      onDeleteQueued: noop,
    }),
  );
  assert.ok(normalHtml.includes('aria-label="原生消息队列，2 条待执行"'));
  for (const item of normalPair) {
    const p = rowPres(item);
    assert.equal(p.primaryDisabled, false);
    assert.equal(p.menuItems.find(m => m.id === "edit")?.disabled, false);
    assert.equal(p.menuItems.find(m => m.id === "remove")?.label, "删除消息");
    const c = rowPres(item, { compacting: true });
    assert.equal(c.primaryDisabled, true);
    assert.equal(c.menuDisabled, false);
    assert.equal(c.menuItems.find(m => m.id === "edit")?.disabled, false);
    assert.equal(c.menuItems.find(m => m.id === "remove")?.disabled, false);
  }
  assert.equal(queueMod.isQueueSectionReorderAllowed(normalPair, { hasOnReorder: true }), true);

  // 4) C2-0460：compactionQueueSendReason 已确认压缩放行、未知回执与旧授权拦截，且接入 WorkspaceRootApp 提交路径
  const prevSession = coreStateMod.session;
  try {
    coreStateMod.setSession({ device: { id: "dev-lp62" }, capabilities: { compactionQueueSend: true } });
    compactionMod.compactions.set("side-lp62", { state: "running", nativeConfirmed: true, threadId: "side-lp62" });
    assert.equal(rootMod.resolveCompactionSubmitBlockReason({ creating: false, threadId: "side-lp62", compactionLocked: true }), "");
    compactionMod.compactions.set("side-lp62", { state: "unknown", threadId: "side-lp62" });
    assert.match(rootMod.resolveCompactionSubmitBlockReason({ creating: false, threadId: "side-lp62", compactionLocked: true }), /结果待确认/);
    compactionMod.compactions.set("side-lp62", { state: "running", deviceId: "old-dev", threadId: "side-lp62" });
    assert.match(rootMod.resolveCompactionSubmitBlockReason({ creating: false, threadId: "side-lp62", compactionLocked: true }), /旧设备授权/);
  } finally {
    compactionMod.compactions.delete("side-lp62");
    coreStateMod.setSession(prevSession);
  }

  // 5) C2-0461 & C2-0462：Claude 非 remoteQueue（queueSendNow）与 remoteQueue 双模式
  const claudeNative = projectQueuedMessages([
    { id: "a", text: "待执行-a" },
    { id: "b", text: "待执行-b" },
  ]);
  const claudeSendAllHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: claudeNative,
      backend: "claude",
      supportsRemoteQueue: false,
      supportsQueueSendNow: true,
      active: true,
      onReorderQueued: noop,
      onSteerQueued: noop,
      onEditQueued: noop,
      onPauseQueued: noop,
      onDeleteQueued: noop,
    }),
  );
  assert.equal((claudeSendAllHtml.match(/立即执行全部/g) ?? []).length, 1);
  assert.equal(claudeSendAllHtml.includes('data-role="queued-more-btn"'), false);
  assert.equal(claudeSendAllHtml.includes('data-reorderable="true"'), false);
  const claudeNoSendAllHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: claudeNative,
      backend: "claude",
      supportsRemoteQueue: false,
      supportsQueueSendNow: false,
      active: true,
      onSteerQueued: noop,
    }),
  );
  assert.equal(claudeNoSendAllHtml.includes("立即执行全部"), false);

  const claudeRemote = projectQueuedMessages([
    { id: "B", text: "待发送-B", submission: { status: "queued" } },
    { id: "C", text: "待发送-C", submission: { status: "queued" } },
    { id: "D", text: "待发送-D", submission: { status: "queued" } },
  ]);
  const claudeRemoteHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: claudeRemote,
      backend: "claude",
      supportsRemoteQueue: true,
      supportsQueueSendNow: false,
      active: true,
      onReorderQueued: noop,
      onSteerQueued: noop,
      onEditQueued: noop,
      onPauseQueued: noop,
      onDeleteQueued: noop,
    }),
  );
  assert.ok(claudeRemoteHtml.includes('aria-label="远程待发送队列，3 条待执行"'));
  assert.equal(queueMod.isQueueSectionReorderAllowed(claudeRemote, { hasOnReorder: true, backend: "claude", supportsRemoteQueue: true }), true);
  const claudeAccepted = projectQueuedMessages([
    { id: "B", text: "已接收", remoteDeliveryState: "accepted", submission: { status: "accepted" }, canSendNow: false },
  ]);
  const claudeAcceptedHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: claudeAccepted,
      backend: "claude",
      supportsRemoteQueue: true,
      active: true,
      onSteerQueued: noop,
      onEditQueued: noop,
      onPauseQueued: noop,
      onDeleteQueued: noop,
    }),
  );
  assert.equal(claudeAcceptedHtml.includes('data-role="queued-more-btn"'), false);
  assert.equal(rowPres(claudeAccepted[0], { backend: "claude", supportsRemoteQueue: true, active: true }).primaryDisabled, true);

  // 6) C2-0463 & C2-0464 & C2-0465 & C2-0467：原生暂停、恢复执行、手动暂停、系统暂停与 recovering 过渡态
  for (const submission of [undefined, { status: "queued" }]) {
    const [pausedMsg] = projectQueuedMessages([{ id: "orig", text: "原图文消息", pausedReason: "原生准备失败", ...(submission ? { submission } : {}) }]);
    const idleP = rowPres(pausedMsg, { active: false });
    assert.equal(idleP.primaryLabel, "重试");
    assert.equal(idleP.primaryAriaLabel, "重试此队列消息");
    assert.equal(idleP.primaryTitle, "原生准备失败");
    assert.equal(idleP.primaryDisabled, false);
    const activeP = rowPres(pausedMsg, { active: true });
    assert.equal(activeP.primaryLabel, "引导");
    assert.equal(activeP.primaryAriaLabel, "引导此队列消息");
    assert.equal(activeP.primaryDisabled, false);
  }
  const [normalM, manualM, compactManualM, sysPausedM, recoveringM] = projectQueuedMessages([
    { id: "m1", text: "第一条", submission: { status: "queued" }, canSendNow: true },
    { id: "m2", text: "手动暂停", manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复", submission: { status: "queued" }, canSendNow: true },
    {
      id: "m3",
      action: "compact",
      text: "压缩上下文",
      manualPaused: true,
      pausedReason: "已暂停自动发送，点击重试恢复",
      submission: { status: "queued" },
      canSendNow: true,
    },
    {
      id: "m-sys",
      text: "系统暂停",
      paused: true,
      manualPaused: false,
      pausedReason: "上一轮执行出错，队列已暂停",
      submission: { status: "queued" },
      canSendNow: true,
    },
    {
      id: "m-rec",
      text: "恢复核对中",
      paused: false,
      manualPaused: false,
      pausedReason: "上次任务状态待核对",
      submission: { status: "queued" },
      canSendNow: true,
    },
  ]);
  for (const active of [true, false]) {
    const nm = rowPres(normalM, { active });
    assert.deepEqual(
      nm.menuItems.map(o => o.label),
      ["编辑消息", "暂停消息", "删除消息"],
    );
    assert.equal(nm.menuItems[1].disabled, false);
    const mm = rowPres(manualM, { active });
    assert.equal(mm.primaryLabel, "重试");
    assert.equal(mm.primaryDisabled, false);
    assert.equal(mm.menuItems[1].label, "暂停消息", "手动暂停菜单项必须保持「暂停消息」并禁用，绝不替换为「恢复发送」");
    assert.equal(mm.menuItems[1].disabled, true);
    const cm = rowPres(compactManualM, { active });
    assert.deepEqual(
      cm.menuItems.map(o => o.label),
      ["暂停消息", "删除消息"],
    );
    assert.equal(cm.primaryLabel, "重试");
    assert.equal(cm.primaryDisabled, false);
  }
  assert.equal(rowPres(sysPausedM, { active: true }).menuItems[1].disabled, true, "系统暂停项在执行中必须禁用暂停菜单");
  assert.equal(rowPres(recoveringM, { active: true }).menuItems[1].disabled, false, "显式 paused:false 的 recovering 过渡项允许单条暂停");

  // 7) C2-0469 & C2-0470：receiptStore pending / checking / unknown / outcome-unknown 精确区分
  const [nativeUnknown] = projectQueuedMessages([{ id: "q-unk", text: "原消息", pausedReason: "旧异常", submission: { status: "outcome-unknown" } }]);
  assert.equal(rowPres(nativeUnknown).primaryLabel, "待确认");
  assert.equal(rowPres(nativeUnknown).primaryDisabled, true);

  // 暂停/恢复/排队压缩全程及普通引导未满 1s 不切换过渡文案；仅普通引导超过 1s（steeringDelayed）显示「引导中」
  for (const [raw, activeReceipt, rowOpts, expectedText, expectedAria] of [
    [
      { id: "m1", text: "普通消息", submission: { status: "queued" } },
      { action: "pauseQueued", threadId: "main", messageId: "m1", receiptState: "pending", createdAt: Date.now() - 2000 },
      { active: true, steeringDelayed: true },
      "引导",
      "引导此队列消息",
    ],
    [
      { id: "m-compact-pause", action: "compact", text: "压缩上下文", submission: { status: "queued" } },
      { action: "pauseQueued", threadId: "main", messageId: "m-compact-pause", receiptState: "pending", createdAt: Date.now() - 2000 },
      { active: true, steeringDelayed: true },
      "等待执行",
      "等待当前任务结束后压缩",
    ],
    [
      { id: "m-manual", text: "手动暂停", paused: true, manualPaused: true, submission: { status: "queued" } },
      { action: "resumeQueued", threadId: "main", messageId: "m-manual", receiptState: "pending", createdAt: Date.now() - 2000 },
      { active: true, steeringDelayed: true },
      "重试",
      "重试此队列消息",
    ],
    [
      { id: "m1", text: "原引导", submission: { status: "sending" } },
      { action: "steerQueued", threadId: "main", messageId: "m1", receiptState: "pending" },
      { active: true, steeringDelayed: false },
      "引导",
      "引导此队列消息",
    ],
    [
      { id: "m1-slow", text: "慢引导", submission: { status: "sending" } },
      { action: "steerQueued", threadId: "main", messageId: "m1-slow", receiptState: "pending", createdAt: Date.now() - 1200 },
      { active: true, steeringDelayed: true },
      "引导中",
      "正在引导此队列消息",
    ],
    [
      { id: "m-sys", text: "系统暂停", paused: true, manualPaused: false, pausedReason: "旧异常", submission: { status: "sending" } },
      { action: "steerQueued", threadId: "main", messageId: "m-sys", receiptState: "pending" },
      { active: false, steeringDelayed: false },
      "重试",
      "重试此队列消息",
    ],
    [
      { id: "m-sys-slow", text: "系统暂停慢重试", paused: true, manualPaused: false, pausedReason: "旧异常", submission: { status: "sending" } },
      { action: "steerQueued", threadId: "main", messageId: "m-sys-slow", receiptState: "pending", createdAt: Date.now() - 1200 },
      { active: false, steeringDelayed: true },
      "引导中",
      "正在引导此队列消息",
    ],
    [
      { id: "m-compact-run", action: "compact", text: "压缩上下文", submission: { status: "sending" } },
      { action: "steerQueued", threadId: "main", messageId: "m-compact-run", receiptState: "pending", createdAt: Date.now() - 2000 },
      { active: false, steeringDelayed: true },
      "执行",
      "执行排队压缩",
    ],
  ]) {
    const [inFlight] = projectQueuedMessages([raw], {
      threadId: "main",
      activeReceipt,
    });
    const pIn = rowPres(inFlight, rowOpts);
    assert.equal(pIn.pendingInFlight, true);
    assert.equal(pIn.primaryLabel, expectedText);
    assert.equal(pIn.primaryAriaLabel, expectedAria);
    assert.equal(pIn.primaryDisabled, true);
    assert.ok(
      pIn.menuItems.every(item => item.disabled),
      `在途动作 ${activeReceipt.action} 期间应保持更多菜单项禁用`,
    );
    if (activeReceipt.action === "steerQueued" && typeof activeReceipt.createdAt === "number") {
      assert.equal(inFlight.steeringStartedAtMs, activeReceipt.createdAt, "引导在途应透传回执发起时间戳");
    } else {
      assert.equal(inFlight.steeringStartedAtMs, undefined, "非引导动作不得透传 steeringStartedAtMs");
    }
  }
  for (const state of ["checking", "unknown"]) {
    const [uncertain] = projectQueuedMessages([{ id: "m1", text: "原引导", submission: { status: "sending" } }], {
      threadId: "main",
      activeReceipt: { action: "steerQueued", threadId: "main", messageId: "m1", receiptState: state },
    });
    const pUn = rowPres(uncertain);
    assert.equal(pUn.awaitingReceipt, true);
    assert.equal(pUn.primaryLabel, "待确认");
    assert.equal(pUn.primaryDisabled, true);
  }
  const [nativeOverridesPending] = projectQueuedMessages([{ id: "m1", text: "原引导", submission: { status: "outcome-unknown" } }], {
    threadId: "main",
    activeReceipt: { action: "steerQueued", threadId: "main", messageId: "m1", receiptState: "pending" },
  });
  assert.equal(rowPres(nativeOverridesPending).primaryLabel, "待确认", "原生 outcome-unknown 不能被 pending 遮盖");

  // 8) WorkspaceRootApp 真实接线核对（remoteQueue、queueSendNowSupported、projectQueuedMessages 传 activeReceipt、compaction 拦截与空闲 resume 补刷）
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.doesNotMatch(rootSrc, /supportsRemoteQueue:\s*true\b/, "WorkspaceRootApp 不得硬编码 supportsRemoteQueue: true");
  assert.match(rootSrc, /supportsRemoteQueue:\s*threadCapsRec\?\.remoteQueue === true/, "WorkspaceRootApp 须读取 threadCapsRec?.remoteQueue");
  assert.match(rootSrc, /queueSendNowSupported:\s*threadCapsRec\?\.queueSendNow === true/, "WorkspaceRootApp 须透传 queueSendNowSupported");
  assert.match(
    rootSrc,
    /projectQueuedMessages\(displayFallback\.queuedMessages,\s*\{[\s\S]{0,160}activeReceipt:\s*receiptOwner\?\.pending\s*\?\?\s*null/,
    "WorkspaceRootApp 须向 projectQueuedMessages 传入 activeReceipt",
  );
  assert.match(rootSrc, /resolveCompactionSubmitBlockReason\(/, "WorkspaceRootApp 提交路径须接入 compactionQueueSendReason 校验");
});

test("[LP-0643] 队列写操作确认投影、6 条无障碍描述、手柄防原生拖拽与键盘重排回焦", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
  const { projectQueuedMessages } = viewProjectors;

  assert.equal(typeof queueMod.focusReorderedQueueHandle, "function", "QueueSection 须导出 focusReorderedQueueHandle");

  // 1) 主按钮无障碍 aria-label 与转圈图标：暂停/恢复/引导未满 1s 保持稳态，仅普通引导超过 1s 显示「引导中」与转圈图标
  const now = Date.now();
  const cases = [
    [{ id: "1", text: "a", remoteDeliveryState: "accepted" }, {}, true, "消息已发送，队列记录待同步", "已发送", false],
    [
      { id: "2", text: "a" },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "2", receiptState: "pending", createdAt: now } },
      true,
      "引导此队列消息",
      "引导",
      false,
    ],
    [
      { id: "2b", text: "a" },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "2b", receiptState: "pending", createdAt: now - 1200 } },
      true,
      "正在引导此队列消息",
      "引导中",
      true,
    ],
    [
      { id: "3", text: "a" },
      { activeReceipt: { action: "pauseQueued", threadId: "t1", messageId: "3", receiptState: "pending", createdAt: now - 2000 } },
      true,
      "引导此队列消息",
      "引导",
      false,
    ],
    [
      { id: "4", text: "a", manualPaused: true },
      { activeReceipt: { action: "resumeQueued", threadId: "t1", messageId: "4", receiptState: "pending", createdAt: now - 2000 } },
      true,
      "重试此队列消息",
      "重试",
      false,
    ],
    [
      { id: "4b", text: "a", paused: true, pausedReason: "旧异常", submission: { status: "sending" } },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "4b", receiptState: "pending", createdAt: now } },
      false,
      "重试此队列消息",
      "重试",
      false,
    ],
    [
      { id: "4c", text: "a", paused: true, pausedReason: "旧异常", submission: { status: "sending" } },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "4c", receiptState: "pending", createdAt: now - 1200 } },
      false,
      "正在引导此队列消息",
      "引导中",
      true,
    ],
    [
      { id: "4d", action: "compact", text: "压缩上下文", submission: { status: "sending" } },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "4d", receiptState: "pending", createdAt: now - 2000 } },
      false,
      "执行排队压缩",
      "执行",
      false,
    ],
    [
      { id: "5", text: "a" },
      { activeReceipt: { action: "steerQueued", threadId: "t1", messageId: "5", receiptState: "unknown", createdAt: now - 2000 } },
      true,
      "队列消息结果待确认",
      "待确认",
      false,
    ],
    [{ id: "6", text: "a", manualPaused: true }, {}, true, "重试此队列消息", "重试", false],
  ];
  for (const [raw, projOpts, active, expectedAria, expectedLabel, expectSpinner] of cases) {
    const [item] = projectQueuedMessages([raw], { threadId: "t1", ...projOpts });
    const html = renderToStaticMarkup(
      React.createElement(queueMod.QueueSection, {
        items: [item],
        threadId: "t1",
        active,
        onSteerQueued: () => {},
        onResumeQueued: () => {},
        onPauseQueued: () => {},
        onDeleteQueued: () => {},
      }),
    );
    assert.ok(html.includes(`aria-label="${expectedAria}"`), `缺失主按钮无障碍文案：${expectedAria}`);
    assert.ok(html.includes(`<span>${expectedLabel}</span>`), `缺失主按钮文案：${expectedLabel}`);
    assert.equal(html.includes('data-icon="sessionActive"'), expectSpinner, `队列主按钮转圈图标状态不符合预期：${raw.id}`);
    assert.equal(/暂停中|恢复中|执行中/.test(html), false, `队列主按钮不得展示暂停/恢复/执行过渡文案：${raw.id}`);
    assert.equal(html.includes("引导中"), expectSpinner, `队列主按钮「引导中」状态不符合预期：${raw.id}`);
  }

  // 1b) 阶段 0.6：退回排队区并标 paused 的消息必须清晰渲染“已暂停”可见标签，普通排队行不误显
  const [returnedPausedItem, normalQueuedItem] = projectQueuedMessages([
    { id: "ret-1", text: "【丁】补充", paused: true, pausedReason: "已停止，未生效的引导已退回排队区" },
    { id: "norm-1", text: "普通排队消息" },
  ]);
  const returnedHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: [returnedPausedItem, normalQueuedItem],
      threadId: "t1",
      active: false,
      onSteerQueued: () => {},
      onResumeQueued: () => {},
    }),
  );
  assert.ok(
    returnedHtml.includes('data-role="queued-paused-badge"') && returnedHtml.includes(">已暂停<"),
    "阶段 0.6：退回排队区的 paused 项必须清晰渲染“已暂停”可见标记",
  );
  assert.equal((returnedHtml.match(/data-role="queued-paused-badge"/g) ?? []).length, 1, "仅暂停项显示“已暂停”标记，普通排队项不误显");
  assert.ok(returnedHtml.includes("<span>重试</span>"), "空闲态退回的 paused 项主按钮应保持“重试”");

  // 2) 手柄 aria-label="拖动调整排队顺序" 且整行不开启 HTML5 draggable，手柄阻止 ondragstart
  const two = projectQueuedMessages([
    { id: "m1", text: "第一条" },
    { id: "m2", text: "第二条" },
  ]);
  const listHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      items: two,
      onReorderQueued: () => {},
      onSteerQueued: () => {},
    }),
  );
  assert.ok(listHtml.includes('aria-label="拖动调整排队顺序"'), "拖动手柄 aria-label 须为「拖动调整排队顺序」");
  assert.equal(listHtml.includes('draggable="true"'), false, "队列行不得开启 HTML5 draggable 干扰指针拖拽");
  const queueSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QueueSection.tsx"), "utf8");
  assert.match(queueSrc, /onDragStart=\{[^}]*preventDefault\(\)/, "拖动手柄必须阻止原生 dragstart");

  // 3) 键盘重排后回焦原手柄并按可视边界滚动对齐（queue.js:222-233）
  let focusedOpts = null;
  const fakeHandle = {
    focus(opts) {
      focusedOpts = opts;
    },
  };
  const fakeList = {
    scrollTop: 50,
    getBoundingClientRect: () => ({ top: 100, bottom: 200 }),
    querySelectorAll: () => [
      {
        dataset: { messageId: "m2" },
        querySelector: sel => (sel === ".queued-drag-handle" ? fakeHandle : null),
        getBoundingClientRect: () => ({ top: 180, bottom: 230 }),
      },
    ],
  };
  const focused = queueMod.focusReorderedQueueHandle(fakeList, "m2");
  assert.equal(focused, true);
  assert.deepEqual(focusedOpts, { preventScroll: true });
  assert.equal(fakeList.scrollTop, 80, "行底超出容器底 30px 时应向下滚动 30px");
});

test("[LP-0644] 队列压缩文案、固定「暂停消息」菜单、菜单键盘展开与右键键盘定位", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
  const { projectQueuedMessages } = viewProjectors;

  assert.equal(typeof queueMod.isKeyboardContextMenuTrigger, "function", "QueueSection 须导出 isKeyboardContextMenuTrigger");

  // 1) 压缩项执行中/空闲与普通项 3 条主按钮 aria-label
  const [compactItem, normalItem] = projectQueuedMessages([
    { id: "c1", action: "compact", text: "压缩上下文" },
    { id: "n1", text: "普通排队消息" },
  ]);
  const activeCompactHtml = renderToStaticMarkup(React.createElement(queueMod.QueueSection, { items: [compactItem], active: true, onSteerQueued: () => {} }));
  assert.ok(activeCompactHtml.includes('aria-label="等待当前任务结束后压缩"'));
  const idleCompactHtml = renderToStaticMarkup(React.createElement(queueMod.QueueSection, { items: [compactItem], active: false, onSteerQueued: () => {} }));
  assert.ok(idleCompactHtml.includes('aria-label="执行排队压缩"'));
  const normalHtml = renderToStaticMarkup(React.createElement(queueMod.QueueSection, { items: [normalItem], active: true, onSteerQueued: () => {} }));
  assert.ok(normalHtml.includes('aria-label="引导此队列消息"'));

  // 2) 严禁出现擅自改写的「恢复发送」菜单项；菜单按钮支持 ArrowUp/ArrowDown 展开；键盘 contextmenu 识别准确
  const queueSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QueueSection.tsx"), "utf8");
  assert.equal(queueSrc.includes("恢复发送"), false, "QueueSection 不得把「暂停消息」替换为「恢复发送」");
  assert.match(queueSrc, /ArrowDown[\s\S]{0,80}ArrowUp|ArrowUp[\s\S]{0,80}ArrowDown/, "菜单触发按钮须支持 ArrowUp/ArrowDown 展开");
  assert.equal(queueMod.isKeyboardContextMenuTrigger({ clientX: 0, clientY: 0, button: -1, pointerType: "" }), true);
  assert.equal(queueMod.isKeyboardContextMenuTrigger({ clientX: 120, clientY: 240, button: 2, pointerType: "mouse" }), false);
  assert.equal(queueMod.isKeyboardContextMenuTrigger({ clientX: 100, clientY: 180, button: 0, pointerType: "touch" }), false);

  // 3) 队列拖拽样式对齐基线 conversation.css:1257,1259-1260：禁系统长按菜单/默认拖拽且拖拽期间禁行内按钮指针事件
  assert.ok(normalHtml.includes("[-webkit-touch-callout:none]"), "拖拽手柄须禁用 WebKit 长按菜单");
  assert.ok(normalHtml.includes("[-webkit-user-drag:none]"), "拖拽手柄须禁用默认元素拖拽");
  const appSheet = loadUiStylesheet("app-workspace");
  for (const sel of [".queue-reordering", ".queue-reordering .queued-message", ".queue-reordering .queued-drag-handle"]) {
    assert.ok(
      appSheet.getDeclarationEntries(sel).some(entry => entry.prop === "cursor" && entry.value === "grabbing"),
      `${sel} 须在拖拽期间切换 cursor: grabbing`,
    );
  }
  for (const sel of [".queue-reordering .queued-steer-button", ".queue-reordering .queued-menu-button"]) {
    assert.ok(
      appSheet.getDeclarationEntries(sel).some(entry => entry.prop === "pointer-events" && entry.value === "none"),
      `${sel} 须在拖拽期间禁用 pointer-events`,
    );
  }
  const queuePartsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QueueSectionParts.tsx"), "utf8");
  assert.match(
    queuePartsSrc,
    /<PopoverMenu[\s\S]{0,260}side="bottom"[\s\S]{0,200}data-role="queued-more-btn"/,
    "队列更多菜单须对齐基线优先向下展开（side=bottom）",
  );
});

test("[LP-0598] 目标提交恢复横幅全分支与跨会话隔离核对（搬运 cross-device-recovery-audit.test.mjs:966）", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const auxMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx");

  assert.equal(typeof auxMod.resolveGoalComposerRecoveryModel, "function", "ComposerAuxBars 须导出 resolveGoalComposerRecoveryModel");
  assert.equal(typeof auxMod.GoalComposerRecoveryBanner, "function", "ComposerAuxBars 须导出 GoalComposerRecoveryBanner");

  const now = Date.now();
  const baseUnknown = {
    id: "g-rec-1",
    action: "create",
    deviceId: "dev-1",
    createdAt: now - 60_000,
    recoveryState: "unknown",
    payload: { threadId: "thread-a", projectId: "proj-1", backend: "codex", instanceId: "inst-1", goalMode: true },
    draft: { text: "目标内容", goalMode: true },
  };
  const baseFailed = { ...baseUnknown, id: "g-rec-2", recoveryState: "failed" };

  // 1) 同设备/非活跃 pending/防闪现守卫
  assert.equal(
    auxMod.resolveGoalComposerRecoveryModel({
      recoveries: new Map([["thread-a", baseUnknown]]),
      selectedThreadId: "thread-a",
      creating: false,
      currentDeviceId: "dev-other",
      activePendingId: null,
    }),
    null,
    "异设备恢复记录不得渲染",
  );
  assert.equal(
    auxMod.resolveGoalComposerRecoveryModel({
      recoveries: new Map([["thread-a", baseUnknown]]),
      selectedThreadId: "thread-a",
      creating: false,
      currentDeviceId: "dev-1",
      activePendingId: "g-rec-1",
    }),
    null,
    "与当前活跃 pending 相同 id 时不得重复渲染恢复横幅",
  );

  // 2) 新建页查看已创建会话恢复记录（failed）：仅展示「打开已创建会话」与「不再恢复」
  const creatingModel = auxMod.resolveGoalComposerRecoveryModel({
    recoveries: new Map([["thread-a", baseFailed]]),
    selectedThreadId: null,
    creating: true,
    currentNewDraftKey: "new:proj-1:codex:inst-1",
    currentDeviceId: "dev-1",
    activePendingId: null,
    connected: false,
  });
  assert.ok(creatingModel);
  assert.equal(creatingModel.showOpenCreatedThread, true);
  assert.equal(creatingModel.openCreatedThreadDisabled, true, "离线时「打开已创建会话」禁用");
  assert.equal(creatingModel.showDismiss, true);
  assert.equal(creatingModel.showCheckReceipt, false);
  const creatingHtml = renderToStaticMarkup(React.createElement(auxMod.GoalComposerRecoveryBanner, { model: creatingModel }));
  assert.ok(creatingHtml.includes("打开已创建会话"));
  assert.ok(creatingHtml.includes('aria-label="打开已创建会话中的目标草稿，不会重建或重发首条"'));
  assert.ok(creatingHtml.includes("不再恢复"));
  assert.ok(creatingHtml.includes('aria-label="仅关闭本次本地恢复提示，保留当前草稿和已保存目标"'));

  // 3) 同会话 unknown 态 + 跨会话 pending 隔离（搬运 cross-device-recovery-audit.test.mjs:966）
  const unknownModel = auxMod.resolveGoalComposerRecoveryModel({
    recoveries: new Map([["thread-a", baseUnknown]]),
    selectedThreadId: "thread-a",
    creating: false,
    currentDeviceId: "dev-1",
    activePendingId: null,
    hasUnfinishedGoal: false,
    connected: true,
    busy: false,
    threadPendingReceipt: { id: "other-p", threadId: "thread-b" },
    isFeedbackReady: () => true,
  });
  assert.ok(unknownModel);
  assert.equal(unknownModel.message, "正在确认目标设置结果。");
  assert.equal(unknownModel.showDismiss, false, "unknown 态不提供「不再恢复」");
  assert.equal(unknownModel.showCheckReceipt, true);
  assert.equal(unknownModel.showManualVerify, true);
  assert.equal(unknownModel.manualVerifyDisabled, false, "其他会话 thread-b 的 pending 不得禁用 thread-a 的已人工核对按钮");
  const sameThreadBlocked = auxMod.resolveGoalComposerRecoveryModel({
    recoveries: new Map([["thread-a", baseUnknown]]),
    selectedThreadId: "thread-a",
    creating: false,
    currentDeviceId: "dev-1",
    activePendingId: null,
    connected: true,
    busy: false,
    threadPendingReceipt: { id: "other-p", threadId: "thread-a" },
    isFeedbackReady: () => true,
  });
  assert.equal(sameThreadBlocked.manualVerifyDisabled, true, "同会话其他未结案回执必须禁用已人工核对");

  // 4) unfinishedGoal 优先文案与按钮全量 aria-label
  const unfinishedModel = auxMod.resolveGoalComposerRecoveryModel({
    recoveries: new Map([["thread-a", baseUnknown]]),
    selectedThreadId: "thread-a",
    creating: false,
    currentDeviceId: "dev-1",
    activePendingId: null,
    hasUnfinishedGoal: true,
    connected: true,
    isFeedbackReady: () => true,
  });
  assert.equal(unfinishedModel.message, "此会话已有未完成目标，请从上方目标栏核对或编辑；本次目标草稿仍保留。");
  const fullHtml = renderToStaticMarkup(React.createElement(auxMod.GoalComposerRecoveryBanner, { model: unfinishedModel }));
  for (const text of [
    "此会话已有未完成目标，请从上方目标栏核对或编辑；本次目标草稿仍保留。",
    "查原回执",
    "只查询原目标提交回执，不会重新设置目标",
    "已人工核对",
    "在本机核对后解除目标设置锁定",
    "恢复目标草稿",
    "将本次保留的目标草稿恢复到输入框",
  ]) {
    assert.ok(fullHtml.includes(text), `GoalComposerRecoveryBanner 缺失文案或无障碍标签：${text}`);
  }

  // 5) WorkspaceRootApp & ConversationDockStage 真实接线核对
  const dockSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(dockSrc, /GoalComposerRecoveryBanner/, "ConversationDockStage 须渲染 GoalComposerRecoveryBanner");
  assert.match(rootSrc, /resolveGoalComposerRecoveryModel\(/, "WorkspaceRootApp 须接入 resolveGoalComposerRecoveryModel");
  assert.match(rootSrc, /原目标回执尚未确认：/, "WorkspaceRootApp 查原回执失败须提示「原目标回执尚未确认：」");
  assert.match(rootSrc, /请先核对当前提交回执/, "WorkspaceRootApp 点击已人工核对须实时二检并提示「请先核对当前提交回执」");
});

test("[LP-0575] 切会话光标定位末尾、空编辑区跨端焦点与延迟取消守卫（搬运 10-workspace-metrics-prosemirror.case.mjs:3040-3135）", async () => {
  const server = await getComposerSsrServer();
  const pmBridgeMod = await server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  assert.equal(typeof pmBridgeMod.shouldAutoFocusEmptyPrompt, "function", "prosemirrorPromptBridge 须导出 shouldAutoFocusEmptyPrompt");
  assert.equal(typeof pmBridgeMod.canAutoFocusPrompt, "function", "prosemirrorPromptBridge 须导出 canAutoFocusPrompt");
  assert.equal(typeof pmBridgeMod.focusPromptEditorAtEnd, "function", "prosemirrorPromptBridge 须导出 focusPromptEditorAtEnd");
  assert.equal(typeof pmBridgeMod.createPromptEndFocusController, "function", "prosemirrorPromptBridge 须导出 createPromptEndFocusController");

  // 1) 跨端空编辑区自动聚焦判定（UI-045 单一真源）
  assert.equal(pmBridgeMod.shouldAutoFocusEmptyPrompt({ isAndroidContainer: false, isDesktopClient: false, viewportWidth: 1440 }), true);
  assert.equal(
    pmBridgeMod.shouldAutoFocusEmptyPrompt({ isAndroidContainer: false, isDesktopClient: true, viewportWidth: 1440 }),
    true,
    "Elves 客户端含粗指针仍自动聚焦空编辑区",
  );
  assert.equal(
    pmBridgeMod.shouldAutoFocusEmptyPrompt({ isAndroidContainer: true, isDesktopClient: false, viewportWidth: 1440 }),
    false,
    "Android 容器空编辑区不自动聚焦",
  );
  assert.equal(
    pmBridgeMod.shouldAutoFocusEmptyPrompt({
      isAndroidContainer: false,
      isDesktopClient: false,
      viewportWidth: 390,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile",
    }),
    false,
    "移动网页空编辑区不自动聚焦",
  );

  // 2) 有内容全端定位末尾；空编辑区仅 PC/Elves 聚焦
  assert.equal(pmBridgeMod.canAutoFocusPrompt({ text: "", hasInlineTokens: false }, { allowEmpty: false }), false);
  assert.equal(
    pmBridgeMod.canAutoFocusPrompt({ text: "", hasInlineTokens: true }, { allowEmpty: true, isAndroidContainer: true, isDesktopClient: false }),
    true,
    "Android/纯触屏仅含行内标签时仍自动聚焦末尾",
  );
  assert.equal(
    pmBridgeMod.canAutoFocusPrompt({ text: "保留草稿", hasInlineTokens: false }, { allowEmpty: false, isAndroidContainer: false, isDesktopClient: true }),
    true,
    "Elves 客户端有草稿时仍自动聚焦末尾",
  );

  // 3) 延迟聚焦控制器：立即定位一次并释放监听、disabled 等待解禁后定位、14 种交互/归属/环境取消条件
  const makeFocusHarness = (opts = {}) => {
    const listeners = new Map();
    const doc = {
      hidden: false,
      activeElement: null,
      hasFocus: () => true,
      querySelector: sel => (sel === "dialog[open]" && state.dialog ? {} : null),
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
      },
      removeEventListener(name, fn) {
        listeners.get(name)?.delete(fn);
      },
    };
    const win = {
      addEventListener: (name, fn) => doc.addEventListener(name, fn),
      removeEventListener: (name, fn) => doc.removeEventListener(name, fn),
    };
    const state = {
      text: opts.text ?? "保留的多行草稿\n接着编辑",
      hasInlineTokens: Boolean(opts.hasInlineTokens),
      disabled: Boolean(opts.disabled),
      threadId: "thread-a",
      version: 1,
      scope: "scope-1",
      pageLeaving: false,
      dialog: false,
      inert: false,
      compactApproval: false,
      focusCalls: 0,
      scrollTop: 0,
      focusedOffsets: [],
    };
    const ctrl = pmBridgeMod.createPromptEndFocusController({
      doc,
      win,
      isAndroidContainer: Boolean(opts.android),
      isDesktopClient: Boolean(opts.elvesClient),
      viewportWidth: opts.coarseTouch && !opts.elvesClient ? 390 : 1440,
      ...(opts.coarseTouch && !opts.elvesClient ? { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile" } : {}),
      matchMedia: () => ({ matches: Boolean(opts.coarseTouch) }),
      getContext: () => ({
        isConnected: true,
        disabled: state.disabled,
        threadId: state.threadId,
        selectionVersion: state.version,
        scope: state.scope,
        pageLeaving: state.pageLeaving,
        inCompactApproval: state.compactApproval,
        inHiddenOrInert: state.inert,
        canTakeFocus: true,
        text: state.text,
        hasInlineTokens: state.hasInlineTokens,
      }),
      focusEnd: () => {
        state.focusCalls += 1;
        state.focusedOffsets.push(state.text.length);
        state.scrollTop = 240;
        return true;
      },
    });
    return {
      ctrl,
      state,
      doc,
      listeners,
      emit(name) {
        for (const fn of [...(listeners.get(name) ?? [])]) fn();
      },
    };
  };

  const h = makeFocusHarness();
  h.ctrl.request();
  assert.equal(h.state.focusCalls, 1);
  assert.equal(h.state.focusedOffsets[0], h.state.text.length);
  assert.equal(h.state.scrollTop, 240);
  h.ctrl.sync();
  assert.equal(h.state.focusCalls, 1, "只定位末尾一次");
  assert.equal(
    [...h.listeners.values()].every(s => s.size === 0),
    true,
    "成功定位后释放全部监听",
  );

  // disabled 等待解禁后再定位
  for (const initText of ["保留的多行草稿\n接着编辑", ""]) {
    const delayed = makeFocusHarness({ text: initText, disabled: true });
    delayed.ctrl.request();
    assert.equal(delayed.state.focusCalls, 0);
    delayed.state.disabled = false;
    delayed.ctrl.sync();
    assert.equal(delayed.state.focusCalls, 1);
    assert.equal(delayed.state.focusedOffsets[0], initText.length);
  }

  // Android / 纯触屏空编辑区不聚焦，有行内芯片时聚焦末尾
  for (const env of [{ android: true }, { coarseTouch: true }]) {
    const m = makeFocusHarness({ ...env, text: "" });
    m.ctrl.request();
    assert.equal(m.state.focusCalls, 0);
    m.state.hasInlineTokens = true;
    m.ctrl.request();
    assert.equal(m.state.focusCalls, 1);
    assert.equal(m.state.focusedOffsets[0], 0);
  }

  // 紧凑态聚焦拦截：未授权程序性聚焦被拦，用户主动授权（250ms 内）或键盘导航放行
  assert.equal(typeof pmBridgeMod.isBlockedByCompactApproval, "function", "prosemirrorPromptBridge 须导出 isBlockedByCompactApproval");
  const makeCompactEl = ({ compact, hostAuthAt = 0, innerAuthAt = 0 }) => ({
    _authorizedEditFocusAt: hostAuthAt,
    closest: sel => (compact && sel === ".composer.is-compact-for-approval" ? {} : null),
    querySelector: sel => (sel === '[contenteditable="true"]' ? { _authorizedEditFocusAt: innerAuthAt } : null),
  });
  const docPointer = { documentElement: { dataset: { inputModality: "pointer" } } };
  const docKeyboard = { documentElement: { dataset: { inputModality: "keyboard" } } };
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: true }), { nowMs: 1000, doc: docPointer }), true);
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: true, hostAuthAt: 900 }), { nowMs: 1000, doc: docPointer }), false);
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: true, innerAuthAt: 900 }), { nowMs: 1000, doc: docPointer }), false);
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: true, hostAuthAt: 600 }), { nowMs: 1000, doc: docPointer }), true);
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: true }), { nowMs: 1000, doc: docKeyboard }), false);
  assert.equal(pmBridgeMod.isBlockedByCompactApproval(makeCompactEl({ compact: false }), { nowMs: 1000, doc: docPointer }), false);

  // 14 种等待期取消条件
  const cancels = [
    x => x.emit("pointerdown"),
    x => x.emit("keydown"),
    x => x.emit("beforeinput"),
    x => x.emit("compositionstart"),
    x => x.emit("visibilitychange"),
    x => x.emit("blur"),
    x => x.emit("pagehide"),
    x => {
      x.state.threadId = "thread-c";
    },
    x => {
      x.state.version += 1;
    },
    x => {
      x.state.scope = "scope-2";
    },
    x => {
      x.state.pageLeaving = true;
    },
    x => {
      x.state.dialog = true;
    },
    x => {
      x.state.inert = true;
    },
    x => {
      x.doc.hidden = true;
    },
  ];
  for (const cancel of cancels) {
    const c = makeFocusHarness({ text: "", disabled: true });
    c.ctrl.request();
    cancel(c);
    c.state.disabled = false;
    c.ctrl.sync();
    assert.equal(c.state.focusCalls, 0, "取消条件触发后不得迟到抢回焦点");
    assert.equal(
      [...c.listeners.values()].every(s => s.size === 0),
      true,
    );
  }

  // 4) WorkspaceRootApp、QuestionDeckCard、PC SideSessionViewParts 与手机整页侧边会话聚焦门禁核对
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /createPromptEndFocusController\(/, "WorkspaceRootApp 须接入 createPromptEndFocusController");
  assert.match(rootSrc, /promptEndFocus\.request\(/, "WorkspaceRootApp 切会话草稿恢复后须触发 promptEndFocus.request()");
  assert.match(rootSrc, /openSideFullPageWithFocusPolicy\(/, "WorkspaceRootApp 整页侧边会话入口须经 openSideFullPageWithFocusPolicy 统一协调焦点");
  assert.ok(typeof rootMod.shouldAutoFocusComposerOnSessionSwitch === "function", "保留现有 shouldAutoFocusComposerOnSessionSwitch 导出");
  assert.equal(typeof rootMod.orchestrateSessionSwitchPromptFocusSync, "function", "WorkspaceRootApp 须导出 orchestrateSessionSwitchPromptFocusSync");

  let queuedRestored = 0;
  let endFocusRequested = 0;
  rootMod.orchestrateSessionSwitchPromptFocusSync({
    switchedThread: true,
    isCreating: false,
    focus: false,
    canTakeFocus: () => true,
    restoreQueuedEdit: () => {
      queuedRestored += 1;
    },
    requestPromptEndFocus: () => {
      endFocusRequested += 1;
    },
  });
  assert.equal(queuedRestored, 1, "focus: false 时仍须恢复排队编辑草稿");
  assert.equal(endFocusRequested, 0, "focus: false 时不得发起切会话末尾聚焦请求");
  rootMod.orchestrateSessionSwitchPromptFocusSync({
    switchedThread: true,
    isCreating: false,
    canTakeFocus: () => true,
    requestPromptEndFocus: () => {
      endFocusRequested += 1;
    },
  });
  assert.equal(endFocusRequested, 1, "普通切会话默认允许发起末尾聚焦请求");

  const questionCardSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuestionDeckCard.tsx"), "utf8");
  assert.match(
    questionCardSrc,
    /var\(--approval-available-height,60dvh\)/,
    "QuestionDeckCard 手机端 max-h 须接入 var(--approval-available-height,60dvh) 响应软键盘 adjustResize",
  );
  assert.match(questionCardSrc, /var\(--approval-available-height,56dvh\)/, "QuestionDeckCard PC 端 max-h 须接入 var(--approval-available-height,56dvh)");

  const sidePartsMod = await server.ssrLoadModule("/src/workspace/reader/SideSessionViewParts.tsx");
  assert.equal(typeof sidePartsMod.shouldAutoFocusSidePane, "function", "SideSessionViewParts 须导出 shouldAutoFocusSidePane");
  assert.equal(sidePartsMod.shouldAutoFocusSidePane({ visible: true, isReadOnly: false, hasActiveDock: false }), true);
  assert.equal(
    sidePartsMod.shouldAutoFocusSidePane({ visible: true, isReadOnly: false, hasActiveDock: true }),
    false,
    "PC 右侧侧边面板存在待处理审批/问答时不得抢焦",
  );
  assert.equal(sidePartsMod.shouldAutoFocusSidePane({ visible: true, isReadOnly: true, hasActiveDock: false }), false);

  // 5) 手机版整页打开或新建进入侧边会话：不聚焦编辑区、取消挂起聚焦并清理共用主面板编辑区的残留焦点；Elves 桌面客户端窄窗保留聚焦
  assert.equal(typeof pmBridgeMod.blurPromptEditorIfFocused, "function", "prosemirrorPromptBridge 须导出 blurPromptEditorIfFocused");
  assert.equal(typeof sidePartsMod.openSideFullPageWithFocusPolicy, "function", "SideSessionViewParts 须导出 openSideFullPageWithFocusPolicy");

  let editorFocusCount = 0;
  let editorBlurCount = 0;
  let activeBlurCount = 0;
  let pendingCanceled = 0;
  const switchFocusArgs = [];
  const promptHostEl = { contains: node => node === innerPmEl };
  const innerPmEl = {
    blur() {
      activeBlurCount += 1;
    },
  };
  const externalBtnEl = {
    blur() {
      activeBlurCount += 100;
    },
  };
  const editorHandle = {
    focus() {
      editorFocusCount += 1;
    },
    blur() {
      editorBlurCount += 1;
    },
  };

  assert.equal(
    pmBridgeMod.blurPromptEditorIfFocused(editorHandle, {
      doc: { activeElement: externalBtnEl, querySelector: () => promptHostEl },
    }),
    false,
    "焦点位于外部按钮或菜单时不得误触发编辑区失焦",
  );
  assert.equal(editorBlurCount, 0);
  assert.equal(activeBlurCount, 0);

  let resolveEnterAnim;
  const enterAnimPromise = new Promise(resolve => {
    resolveEnterAnim = resolve;
  });
  await sidePartsMod.openSideFullPageWithFocusPolicy({
    isDesktopClient: false,
    enterPromise: enterAnimPromise,
    editorHandle,
    cancelPendingEndFocus: () => {
      pendingCanceled += 1;
    },
    switchToSideThread: async ({ focus }) => {
      switchFocusArgs.push(focus);
    },
    isStillSelectedTarget: () => true,
    doc: { activeElement: innerPmEl, querySelector: () => promptHostEl },
  });
  resolveEnterAnim();
  await enterAnimPromise;
  assert.deepEqual(switchFocusArgs, [false], "手机版打开整页侧边会话必须以 focus: false 切换会话");
  assert.equal(editorFocusCount, 0, "手机版打开整页侧边会话（含 220ms 滑入动画结束后）绝不聚焦编辑区");
  assert.ok(pendingCanceled >= 2, "手机版打开整页侧边会话须取消挂起的末尾聚焦请求");
  assert.ok(editorBlurCount >= 1 && activeBlurCount >= 1, "手机版切入侧边会话前若共用编辑区已聚焦，须主动移出焦点");

  // 无动画路径（如新建侧边 preparedView 或 prefers-reduced-motion）在手机版同样不聚焦
  await sidePartsMod.openSideFullPageWithFocusPolicy({
    isDesktopClient: false,
    enterPromise: null,
    editorHandle,
    switchToSideThread: async ({ focus }) => {
      switchFocusArgs.push(focus);
    },
    isStillSelectedTarget: () => true,
    doc: { activeElement: externalBtnEl, querySelector: () => promptHostEl },
  });
  assert.deepEqual(switchFocusArgs, [false, false]);
  assert.equal(editorFocusCount, 0, "手机版新建侧边无动画进入整页同样不聚焦编辑区");

  // Elves Windows 桌面客户端窄窗（isDesktopClient: true）保留进入侧边后的聚焦行为
  await sidePartsMod.openSideFullPageWithFocusPolicy({
    isDesktopClient: true,
    enterPromise: null,
    editorHandle,
    switchToSideThread: async ({ focus }) => {
      switchFocusArgs.push(focus);
    },
    isStillSelectedTarget: () => true,
  });
  assert.deepEqual(switchFocusArgs, [false, false, true]);
  assert.equal(editorFocusCount, 1, "Elves 桌面客户端窄窗进入侧边会话保持聚焦");
});

/* ---------- LPK-pane-subagent-p1-01（LP-0565 / LP-0616 / LP-0634 / LP-0639 / LP-0623） ---------- */

// LP-0565：对照旧位置 assets/harness/features/conversation/history-view.js:557-585 与旧用例 15-streaming-scheduler-worker.case.mjs:3068
test("[LP-0565] 单轮较早过程记录补载接线与 AGY 被动唤醒完整守卫（compacting / subagent viewKind / paneMode）", async () => {
  const server = await getComposerSsrServer();
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  const poolSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx"), "utf8");

  // 1) AGY 被动唤醒完整守卫（输入对齐旧用例 15-streaming-scheduler-worker.case.mjs:3092-3107）：
  // 仅末轮、antigravity、非 subagent 视图/面板、passiveActiveTurnId 命中、threadRunning=true、非 inProgress、非压缩锁定才启用
  const agyTurn = {
    id: "agy-turn-passive",
    status: "completed",
    turnStartedAtMs: 1_000,
    turnCompletedAtMs: 13_000,
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "跑一下测试" }] },
      { id: "m1", type: "agentMessage", status: "completed", text: "旧输出" },
      { id: "c1", type: "commandExecution", status: "completed", command: "cargo test" },
    ],
  };
  const now = 7_200_000;
  const passiveActiveItems = viewProjectors.projectTurnsToTranscript([agyTurn], {
    backend: "antigravity",
    threadId: "t-agy-1",
    threadRunning: true,
    passiveActiveTurnId: "agy-turn-passive",
    passiveStartedAtMs: now - 5_000,
    nowMs: now,
  });
  const passiveAct = passiveActiveItems.find(it => it.role === "activity");
  assert.equal(passiveAct?.activityRunning, true, "满足全部守卫条件时必须启用 passiveAgyRunning");
  assert.equal(passiveAct?.activityStartedAtMs, now - 5_000, "被动唤醒须透传 passiveStartedAtMs");

  // 1a) compacting=true / forkGate.compacting=true / retryGate.compacting=true 必须抑制 passiveAgyRunning
  for (const extraOpts of [
    { compacting: true },
    { forkGate: { thread: { id: "t-agy-1", viewKind: "thread" }, compacting: true } },
    { retryGate: { compacting: true } },
  ]) {
    const blocked = viewProjectors.projectTurnsToTranscript([agyTurn], {
      backend: "antigravity",
      threadId: "t-agy-1",
      threadRunning: true,
      passiveActiveTurnId: "agy-turn-passive",
      passiveStartedAtMs: now - 5_000,
      nowMs: now,
      ...extraOpts,
    });
    const act = blocked.find(it => it.role === "activity");
    assert.equal(act?.activityRunning, false, `压缩锁定时必须抑制 passiveAgyRunning (${JSON.stringify(extraOpts)})`);
    assert.equal(act?.activityStartedAtMs, null, "抑制 passiveAgyRunning 时不得透传 passiveStartedAtMs");
  }

  // 1b) viewKind==="subagent"（直接传参或经 forkGate.thread.viewKind）与 paneMode==="subagent" 必须隔离抑制
  for (const extraOpts of [{ viewKind: "subagent" }, { forkGate: { thread: { id: "t-agy-sub", viewKind: "subagent" } } }, { paneMode: "subagent" }]) {
    const blocked = viewProjectors.projectTurnsToTranscript([agyTurn], {
      backend: "antigravity",
      threadId: "t-agy-sub",
      threadRunning: true,
      passiveActiveTurnId: "agy-turn-passive",
      passiveStartedAtMs: now - 5_000,
      nowMs: now,
      ...extraOpts,
    });
    const act = blocked.find(it => it.role === "activity");
    assert.equal(act?.activityRunning, false, `子代理视图/面板必须隔离抑制 passiveAgyRunning (${JSON.stringify(extraOpts)})`);
  }

  // 2) 单轮 itemsNextCursor：投影出 activityHistoryLoad，并经 buildMessageRowProps / ConversationPane 完整接线到 handleLoadTurnOlderItems
  const gapTurn = {
    id: "turn-gap-1",
    status: "completed",
    itemsNextCursor: "cursor-turn-gap-1",
    items: [
      { id: "u-gap", type: "userMessage", content: [{ type: "text", text: "展开更早过程" }] },
      { id: "a-gap", type: "agentMessage", status: "completed", text: "最终答复" },
    ],
  };
  const gapItems = viewProjectors.projectTurnsToTranscript([gapTurn], { backend: "codex", threadId: "t-gap" });
  const gapAct = gapItems.find(it => it.role === "activity");
  assert.deepEqual(gapAct?.activityHistoryLoad, { turnId: "turn-gap-1", cursor: "cursor-turn-gap-1" }, "缺口轮次须生成承载 activityHistoryLoad 的活动占位");

  const loadedCalls = [];
  const rowProps = rowMod.buildMessageRowProps({
    props: {
      pane: createConversationPaneIdentity({ paneId: "pane-gap-main", paneKind: "main", threadId: "t-gap", backend: "codex" }),
      items: gapItems,
    },
    item: gapAct,
    isLastItem: false,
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
    onLoadOlderTurnItems: (tid, cur) => loadedCalls.push([tid, cur]),
  });
  assert.equal(typeof rowProps.onLoadOlderTurnItems, "function", "buildMessageRowProps 须支持传入解析后的 onLoadOlderTurnItems 覆盖回退");
  rowProps.onLoadOlderTurnItems("turn-gap-1", "cursor-turn-gap-1");
  assert.deepEqual(loadedCalls, [["turn-gap-1", "cursor-turn-gap-1"]], "活动组加载更早过程记录回调须透传 turnId 与 cursor");
  assert.match(
    poolSrc,
    /onLoadOlderTurnItems:\s*history\.handleLoadTurnOlderItems/,
    "MainTranscriptKeepAlivePool 须将 handleLoadTurnOlderItems 透传至 MessageRow/ActivityGroup",
  );
  // LP-0565：WorkspaceRootApp 与 SideSessionView 须把 conversation.loadOlderTurnItems 接入 ConversationPane.onLoadOlderTurnItems，避免回退整会话分页丢 turnId/itemCursor
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const sideSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(
    rootSrc,
    /onLoadOlderTurnItems\s*:/,
    "LP-0565：WorkspaceRootApp 必须向 ConversationPane 传入 onLoadOlderTurnItems 调用 conversation.loadOlderTurnItems",
  );
  assert.match(sideSrc, /onLoadOlderTurnItems\s*=/, "LP-0565：SideSessionView 必须向 SideConversationPane 传入 onLoadOlderTurnItems");
});

// LP-0616：对照旧位置 assets/harness/features/messages/activity.js:109-112, 324-345
test("[LP-0616] CommandGroupBlock 无冗余 title、带 aria-busy 与较早过程记录占位行展开按需补载", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { ActivityGroup } = await server.ssrLoadModule("/src/workspace/conversation/ActivityGroup.tsx");
  const activitySrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx"), "utf8");

  // 1) 空步骤 + historyLoad（默认收起）：展示「较早的过程记录」、aria-label、无原生 title、aria-busy="false"、不渲染面板子节点
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(ActivityGroup, {
      groupId: "lp0616-collapsed",
      steps: [],
      running: false,
      collapsible: false,
      showSummary: false,
      defaultOpen: false,
      historyLoad: { turnId: "t-hist-616", cursor: "cur-616" },
      onLoadTurnHistory: () => {},
    }),
  );
  assert.match(collapsedHtml, /class="command-group[^"]*"/, "须渲染 command-group 折叠行");
  assert.match(
    collapsedHtml,
    /<details[^>]*class="command-group[^"]*"[^>]*aria-busy="false"|<details[^>]*aria-busy="false"[^>]*class="command-group[^"]*"/,
    '非运行态 command-group <details> 自身须声明 aria-busy="false"',
  );
  assert.match(collapsedHtml, /aria-label="较早的过程记录，展开后加载较早的过程记录"/, "空步骤 historyLoad 须保留完整 aria-label");
  assert.match(collapsedHtml, />较早的过程记录<\/span>/, "空步骤 historyLoad 摘要须显示「较早的过程记录」");
  assert.doesNotMatch(collapsedHtml, /<summary[^>]*\btitle=/, "过程/思考汇总行严禁设置冗余原生 title");
  assert.doesNotMatch(collapsedHtml, /data-role="activity-group-panel"/, "收起态不得保留面板子节点");

  // 2) 展开态：渲染「加载更早的过程记录」按钮（带 data-turn-id 与 data-history-page="older"）且不显示「暂无详细步骤记录」
  const expandedHtml = renderToStaticMarkup(
    React.createElement(ActivityGroup, {
      groupId: "lp0616-expanded",
      steps: [],
      running: false,
      collapsible: false,
      showSummary: false,
      defaultOpen: true,
      historyLoad: { turnId: "t-hist-616", cursor: "cur-616" },
      onLoadTurnHistory: () => {},
    }),
  );
  assert.match(expandedHtml, /data-role="activity-group-panel"/, "展开态须挂载 command-group-panel");
  assert.match(expandedHtml, /data-history-page="older"[^>]*data-turn-id="t-hist-616"/, "展开态按钮须携带 historyPage 与 turnId");
  assert.match(expandedHtml, />加载更早的过程记录<\/button>/, "展开态须渲染「加载更早的过程记录」按钮");
  assert.doesNotMatch(expandedHtml, /暂无详细步骤记录/, "存在 historyLoad 时不得显示空步骤占位文案");

  // 3) 展开触发补载回调须在事件处理外层执行而非嵌套于 React setOpen updater 内，避免 StrictMode 重复触发
  const activityAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx");
  assert.ok(
    activityAst.comments.some(c =>
      /用户要求减少会话正文鼠标悬停时弹出的冗余浏览器默认 title，过程\/思考汇总行仅保留 aria-label/.test(c.value),
    ),
    "ActivityGroup 须在单条源码注释中保留 LP-0616 原始需求语义（去除冗余 title、仅保留 aria-label）",
  );
  for (const call of findCalls(activityAst, c => getMemberPath(c.callee) === "setOpen")) {
    const updater = call.arguments[0];
    if (updater?.type === "ArrowFunctionExpression" || updater?.type === "FunctionExpression") {
      assert.equal(findCalls({ program: updater }, c => getMemberPath(c.callee) === "onLoadTurnHistory").length, 0, "CommandGroupBlock 不得在 setOpen updater 内部调用 onLoadTurnHistory 副作用");
    }
  }
  const summaryEl = findJsxOpenings(activityAst, el => el.name?.name === "summary")[0];
  assert.ok(
    summaryEl && findCalls({ program: getJsxAttrValueNode(summaryEl, "onClick") }, c => getMemberPath(c.callee) === "onLoadTurnHistory").length > 0,
    "CommandGroupBlock 展开 summary 点击处理外层须调用 onLoadTurnHistory",
  );
});

// LP-0634：对照旧位置 assets/harness/features/messages/subagents.js:189-245
test("[LP-0634] 主会话子智能体卡片按 subagentsEnabled 置灰与 aria-disabled，非主面板与关联整页禁嵌套不误置灰", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const { SubagentCard } = await server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");

  assert.equal(typeof rowMod.resolveSubagentCardState, "function", "ConversationMessageRow 须导出 resolveSubagentCardState");

  // 1) projectTurnsToTranscript 透传 subagentsEnabled=false -> 主面板 subagent.disabled=true；子代理面板不设 disabled
  const subTurn = {
    id: "turn-sub-1",
    status: "completed",
    items: [
      { id: "u-sub", type: "userMessage", content: [{ type: "text", text: "派发子代理" }] },
      {
        id: "sa-1",
        type: "collabAgentToolCall",
        tool: "spawn_agent",
        agentThreadId: "sub-thread-99",
        receiverThreads: [{ threadId: "sub-thread-99", name: "代码审查员" }],
        status: "completed",
      },
      { id: "a-sub", type: "agentMessage", status: "completed", text: "已完成" },
    ],
  };
  const disabledProjected = viewProjectors.projectTurnsToTranscript([subTurn], {
    backend: "claude",
    threadId: "main-thread-1",
    subagentsEnabled: false,
  });
  const actEntryDisabled = disabledProjected.find(it => it.role === "activity")?.activityEntries?.find(e => e.kind === "subagent");
  assert.equal(actEntryDisabled?.subagent?.disabled, true, "主面板 subagentsEnabled=false 时投影出的子智能体须标记 disabled=true");

  const sideProjected = viewProjectors.projectTurnsToTranscript([subTurn], {
    backend: "claude",
    threadId: "sub-thread-self",
    paneMode: "subagent",
    subagentsEnabled: false,
  });
  const actEntrySide = sideProjected.find(it => it.role === "activity")?.activityEntries?.find(e => e.kind === "subagent");
  assert.notEqual(actEntrySide?.subagent?.disabled, true, "非主面板（paneMode=subagent）不得读取主会话能力误置灰");

  // 2) resolveSubagentCardState + SubagentCard DOM 断言
  const baseSubagent = { subagentId: "sub-thread-99", name: "代码审查员", status: "completed", statusLabel: "已完成", running: false };
  const mainPane = createConversationPaneIdentity({ paneId: "pane-main-sub", paneKind: "main", threadId: "main-thread-1", backend: "claude" });
  const sidePane = createConversationPaneIdentity({ paneId: "pane-side-sub", paneKind: "subagent", threadId: "sub-thread-1", backend: "claude" });

  // 2a) 主面板能力不支持（claude threadCapabilities.subagents=false）→ 置灰 + aria-disabled="true" + 不可点击 + 无 title
  const mainDisabledState = rowMod.resolveSubagentCardState({
    subagent: baseSubagent,
    pane: mainPane,
    threadCapabilities: { subagents: false },
    threadRecord: { id: "main-thread-1", viewKind: "thread", capabilities: { subagents: false } },
    sessionCapabilities: { serviceSubagents: false },
  });
  assert.equal(mainDisabledState.canOpenInSidePanel, true);
  assert.equal(mainDisabledState.subagent.disabled, true);
  const disabledHtml = renderToStaticMarkup(
    React.createElement(SubagentCard, {
      subagent: mainDisabledState.subagent,
      canOpenInSidePanel: mainDisabledState.canOpenInSidePanel,
      onOpenSubagent: () => {},
    }),
  );
  assert.match(disabledHtml, /subagent-item-disabled/, "禁用态子智能体卡片须带 subagent-item-disabled 样式类");
  assert.match(disabledHtml, /aria-disabled="true"/, '禁用态子智能体卡片须设 aria-disabled="true"');
  assert.match(disabledHtml, /\bdisabled=""/, "禁用态子智能体卡片按钮须不可点击");
  assert.match(disabledHtml, /aria-label="代码审查员，已完成"/, "禁用态 aria-label 不得带“查看会话”");
  assert.doesNotMatch(disabledHtml, /\btitle=/, "子智能体卡片不得设置原生 title");

  // 2b) 主面板能力支持 → 正常可点击、无置灰、aria-label 含“查看会话”
  const mainEnabledState = rowMod.resolveSubagentCardState({
    subagent: baseSubagent,
    pane: mainPane,
    threadCapabilities: { subagents: true },
    threadRecord: { id: "main-thread-1", viewKind: "thread", capabilities: { subagents: true } },
    sessionCapabilities: { serviceSubagents: true },
  });
  assert.equal(mainEnabledState.canOpenInSidePanel, true);
  assert.notEqual(mainEnabledState.subagent.disabled, true);
  const enabledHtml = renderToStaticMarkup(
    React.createElement(SubagentCard, {
      subagent: mainEnabledState.subagent,
      canOpenInSidePanel: mainEnabledState.canOpenInSidePanel,
      onOpenSubagent: () => {},
    }),
  );
  assert.doesNotMatch(enabledHtml, /subagent-item-disabled/);
  assert.doesNotMatch(enabledHtml, /aria-disabled=/);
  assert.match(enabledHtml, /aria-label="代码审查员，已完成，查看会话"/);

  // 2c) 非主面板与关联整页（viewKind="subagent"）→ 禁嵌套但绝不置灰、不设 aria-disabled
  for (const [label, state] of [
    [
      "侧边子代理面板",
      rowMod.resolveSubagentCardState({
        subagent: { ...baseSubagent, disabled: true },
        pane: sidePane,
        threadCapabilities: { subagents: false },
        threadRecord: { id: "sub-thread-1", viewKind: "subagent" },
        sessionCapabilities: { serviceSubagents: false },
      }),
    ],
    [
      "关联整页主容器",
      rowMod.resolveSubagentCardState({
        subagent: baseSubagent,
        pane: mainPane,
        threadCapabilities: { subagents: false },
        threadRecord: { id: "main-thread-1", viewKind: "subagent" },
        sessionCapabilities: { serviceSubagents: false },
      }),
    ],
  ]) {
    assert.equal(state.canOpenInSidePanel, false, `${label} 必须禁止嵌套打开`);
    const html = renderToStaticMarkup(
      React.createElement(SubagentCard, {
        subagent: state.subagent,
        canOpenInSidePanel: state.canOpenInSidePanel,
        onOpenSubagent: () => {},
      }),
    );
    assert.match(html, /\bdisabled=""/, `${label} 卡片必须不可点击`);
    assert.doesNotMatch(html, /subagent-item-disabled/, `${label} 卡片不得误置灰`);
    assert.doesNotMatch(html, /aria-disabled=/, `${label} 卡片不得设 aria-disabled`);
  }
});

// LP-0639：搬自旧用例 18-skills-effort-approval-deck.case.mjs:565-610 与 20-theme-session-isolation-mobile.case.mjs:685-745
test("[LP-0639] userMessageSkillOptions 三端隔离解析与向 MarkdownView 透传（搬自 18-skills:565 与 20-theme:685）", async () => {
  assert.equal(typeof viewProjectors.resolveUserMessageSkillOptions, "function", "workspaceViewProjectors 须导出 resolveUserMessageSkillOptions");
  assert.equal(typeof viewProjectors.userMessageHasSkills, "function", "workspaceViewProjectors 须导出 userMessageHasSkills");

  // 1) 搬自 18-skills-effort-approval-deck.case.mjs:586-606：原生 skill.path 保留字面 %20，skillLink 解码 %20 并剥离 file://localhost/
  const codexOpts = viewProjectors.resolveUserMessageSkillOptions(
    {
      type: "userMessage",
      content: [
        { type: "text", text: "run $demo" },
        { type: "skill", name: "demo", path: "/workspace/100%20dir/demo/SKILL.md" },
      ],
    },
    "t-uc",
    { backend: "codex" },
    { skillCatalogs: new Map(), skillChoices: [], globalSkillChoices: [], skillScope: "" },
  );
  assert.equal(codexOpts.skills?.[0]?.path, "/workspace/100%20dir/demo/SKILL.md", "原生 skill.path 不得误解码字面 %20");
  assert.equal(
    codexOpts.skillLink("/workspace/100%20dir/demo/SKILL.md", "$demo")?.path,
    "/workspace/100 dir/demo/SKILL.md",
    "Markdown 链接经 skillLink 应以 decodeUri=true 解码 %20",
  );
  assert.equal(
    codexOpts.skillLink("file://localhost/workspace/demo/SKILL.md", "$demo")?.path,
    "/workspace/demo/SKILL.md",
    "skillLink 应经单源 resolveMessageSkillPath 剥离 file://localhost/",
  );

  // 2) 搬自 20-theme-session-isolation-mobile.case.mjs:685-745：Claude/Antigravity 无 threadId 返回 {}，有 threadId 严格隔离不混入 globalSkillChoices
  const claudeScope = "claude:claude:local:thread:t-cl";
  const agyScope = "antigravity:antigravity:local:thread:t-agy";
  const catalogMap = new Map([
    [claudeScope, { data: [{ name: "cl-only", command: "cl-only", backend: "claude", path: "claude-skill:cl-only" }] }],
    [agyScope, { data: [{ name: "agy-only", command: "agy-only", backend: "antigravity", path: "antigravity-skill:agy-only" }] }],
    ["thread:null", { data: [{ name: "bad-null", command: "bad-null", backend: "claude", path: "claude-skill:bad-null" }] }],
  ]);
  const isoDeps = {
    skillCatalogs: catalogMap,
    skillChoices: [],
    skillScope: "",
    globalSkillChoices: [
      { name: "codex-global", command: "codex-global", backend: "codex", path: "E:/codex/SKILL.md" },
      { name: "leak-claude", command: "leak-claude", backend: "claude", path: "claude-skill:leak-claude" },
    ],
    resolveTarget: ({ threadId, backend, instanceId }) => (threadId ? { scope: `${backend}:${instanceId || `${backend}:local`}:thread:${threadId}` } : null),
    skillScopeKey: value => value,
  };
  const claudeMsg = { type: "userMessage", content: [{ type: "text", text: "/cl-only /leak-claude" }] };
  const agyMsg = { type: "userMessage", content: [{ type: "text", text: "/agy-only" }] };

  assert.deepEqual(
    viewProjectors.resolveUserMessageSkillOptions(claudeMsg, "", { backend: "claude", instanceId: "claude:local" }, isoDeps),
    {},
    "Claude 无 threadId 时必须直接返回 {}，不得构造 thread:null 或回退 Codex 全局目录",
  );
  assert.deepEqual(
    viewProjectors.resolveUserMessageSkillOptions(agyMsg, "", { backend: "antigravity", instanceId: "antigravity:local" }, isoDeps),
    {},
    "Antigravity 无 threadId 时必须直接返回 {}",
  );
  const clOpts = viewProjectors.resolveUserMessageSkillOptions(claudeMsg, "t-cl", { backend: "claude", instanceId: "claude:local" }, isoDeps);
  assert.deepEqual(
    (clOpts.slashSkills || []).map(s => s.command),
    ["cl-only"],
    "Claude 历史消息仅从自身隔离作用域读取，绝不混入 globalSkillChoices",
  );
  const agyOpts = viewProjectors.resolveUserMessageSkillOptions(agyMsg, "t-agy", { backend: "antigravity", instanceId: "antigravity:local" }, isoDeps);
  assert.deepEqual(
    (agyOpts.slashSkills || []).map(s => s.command),
    ["agy-only"],
    "Antigravity 历史消息仅从自身隔离作用域读取",
  );

  // 3) projectTurnsToTranscript 从 content 提取原生 skill 项，ConversationPane 向 MarkdownView 透传 skills / slashSkills / skillLink
  const projected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "t-skill-proj",
        status: "completed",
        items: [
          {
            id: "u-skill-1",
            type: "userMessage",
            content: [
              { type: "text", text: "run $demo" },
              { type: "skill", name: "demo", path: "/workspace/100%20dir/demo/SKILL.md" },
            ],
          },
        ],
      },
    ],
    { backend: "codex", threadId: "t-uc" },
  );
  assert.equal(projected[0]?.skills?.[0]?.path, "/workspace/100%20dir/demo/SKILL.md", "projectUserMessageItem 须从 content 提取原生 skill 项并保留字面 %20");
  const paneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /resolveUserMessageSkillOptions/, "ConversationPane 须调用 resolveUserMessageSkillOptions");
  assert.match(paneSrc, /slashSkills=\{/, "ConversationPane 须向 MarkdownView 透传 slashSkills");
  assert.match(paneSrc, /skillLink=\{/, "ConversationPane 须向 MarkdownView 透传 skillLink");
});

// LP-0623：对照旧位置 assets/harness/features/messages/media.js:615-772 与旧用例 16-ws-binary-media-collapsed.case.mjs:2112-2126
test("[LP-0623] MarkdownView 正文文件提及增强与未解析提示、行内短引用守卫交互与 Skill 胶囊替换点击（搬自 16-ws-binary:2112）", async () => {
  const server = await getComposerSsrServer();
  const mdViewMod = await server.ssrLoadModule("/src/engines/markdown/MarkdownView.tsx");
  assert.equal(typeof mdViewMod.bindGuardedClick, "function", "MarkdownView 须导出 bindGuardedClick");
  assert.equal(typeof mdViewMod.enhanceMessageFileMentions, "function", "MarkdownView 须导出 enhanceMessageFileMentions");
  assert.equal(typeof mdViewMod.enhanceMessageInlineQuotes, "function", "MarkdownView 须导出 enhanceMessageInlineQuotes");
  assert.equal(typeof mdViewMod.enhanceMessageSkillReferences, "function", "MarkdownView 须导出 enhanceMessageSkillReferences");

  // 轻 DOM 夹具（复刻旧单测节点接口）
  const createEl = (tag, className = "", text = "") => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      className,
      children: [],
      dataset: {},
      tabIndex: -1,
      contentEditable: "",
      _text: text,
      parentNode: null,
      get textContent() {
        return this.children.length ? this.children.map(c => c.textContent || "").join("") : this._text;
      },
      set textContent(v) {
        this._text = String(v ?? "");
        this.children = [];
      },
      get title() {
        return attrs.get("title") || "";
      },
      set title(v) {
        attrs.set("title", String(v));
      },
      classList: {
        add: (...cls) => {
          const set = new Set((el.className || "").split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          el.className = [...set].join(" ");
        },
        contains: c => (el.className || "").split(/\s+/).includes(c),
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === "class") el.className = String(v);
      },
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: k => attrs.has(k),
      removeAttribute: k => attrs.delete(k),
      append: (...nodes) => {
        for (const n of nodes) {
          if (n && typeof n === "object") n.parentNode = el;
          el.children.push(n);
        }
      },
      prepend: (...nodes) => {
        for (const n of nodes.reverse()) {
          if (n && typeof n === "object") n.parentNode = el;
          el.children.unshift(n);
        }
      },
      replaceWith: next => {
        el._replacedBy = next;
      },
      remove: () => {
        if (el.parentNode) {
          const i = el.parentNode.children.indexOf(el);
          if (i >= 0) el.parentNode.children.splice(i, 1);
        }
      },
      querySelector: sel => el.querySelectorAll(sel)[0] || null,
      querySelectorAll: sel => {
        const cls = sel.startsWith(".") ? sel.slice(1).split("[")[0] : "";
        const out = [];
        const walk = node => {
          for (const ch of node.children || []) {
            if (!ch || typeof ch !== "object") continue;
            if (cls && ch.classList?.contains?.(cls)) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener: (type, fn) => {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (type, event = {}) => {
        const ev = {
          button: 0,
          isPrimary: true,
          clientX: 0,
          clientY: 0,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
          ...event,
        };
        for (const fn of [...(listeners.get(type) || [])]) fn(ev);
        return ev;
      },
    };
    return el;
  };

  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  let selectionCollapsed = true;
  globalThis.document = {
    createElement: tag => createEl(tag),
    createElementNS: (_ns, tag) => createEl(tag),
    createTextNode: text => ({ textContent: String(text) }),
  };
  globalThis.window = {
    getSelection: () => ({ isCollapsed: selectionCollapsed }),
  };

  try {
    // 1) 行内文件提及增强：14px 线性图标 + 重名消歧前缀 + 未解析节点点击温和提示（划词非折叠选区不误触）
    const mentionRoot = createEl("div");
    const mA = createEl("a", "inline-file message-file-mention");
    mA.dataset = { fileMentionPath: "src/a/index.ts", fileMentionDir: "false" };
    const mB = createEl("a", "inline-file message-file-mention");
    mB.dataset = { fileMentionPath: "src/b/index.ts", fileMentionDir: "false" };
    const mMissing = createEl("span", "inline-file message-file-mention");
    mMissing.dataset = { fileMentionPath: "docs/missing", fileMentionDir: "true", fileMentionUnresolved: "true" };
    mentionRoot.append(mA, mB, mMissing);

    const notices = [];
    mdViewMod.enhanceMessageFileMentions(mentionRoot, msg => notices.push(msg));
    assert.equal(mA.querySelector(".inline-file-icon")?.dataset?.fileMentionIcon, "document", "文件提及须前置 document 图标");
    assert.equal(mMissing.querySelector(".inline-file-icon")?.dataset?.fileMentionIcon, "folderClosed", "目录提及须前置 folderClosed 图标");
    assert.match(mA.querySelector(".inline-file-name")?.textContent || "", /a\/index\.ts/, "同消息重名文件须展示消歧前缀");
    assert.match(mB.querySelector(".inline-file-name")?.textContent || "", /b\/index\.ts/, "同消息重名文件须展示消歧前缀");

    selectionCollapsed = false;
    mMissing.dispatch("click", { button: 0 });
    assert.equal(notices.length, 0, "划词非折叠选区点击未解析文件提及不得误触发提示");
    selectionCollapsed = true;
    mMissing.dispatch("click", { button: 0 });
    assert.deepEqual(notices, ["文件当前不存在于工作区：docs/missing/"], "点击未解析目录提及须弹温和提示");

    // 2) 行内短引用芯片增强：图标、aria-label（空 text 兜底“内容”）、6px 位移/选区防误触守卫、Enter/Space 键盘定位
    const quoteRoot = createEl("div");
    const qNode = createEl("span", "inline-quote message-inline-quote");
    qNode.dataset = { inlineQuoteIndex: "0" };
    const qEmpty = createEl("span", "inline-quote message-inline-quote");
    qEmpty.dataset = { inlineQuoteIndex: "1" };
    quoteRoot.append(qNode, qEmpty);

    const located = [];
    const quotes = [
      { id: "q1", kind: "code", role: "assistant", text: "const x = 1;", sourceMessageId: "m-1", sourceThreadId: "t-1", language: "ts" },
      { id: "q2", kind: "message", role: "user", text: "", sourceMessageId: "m-2" },
    ];
    mdViewMod.enhanceMessageInlineQuotes(quoteRoot, quotes, q => located.push(q.id));
    assert.equal(qNode.getAttribute("role"), "button");
    assert.equal(qNode.tabIndex, 0);
    assert.equal(qNode.getAttribute("aria-label"), "定位引用 const x = 1;");
    assert.equal(qEmpty.getAttribute("aria-label"), "定位引用 内容", "空引用文案须兜底为“内容”");
    assert.equal(qNode.querySelector(".inline-quote-icon")?.dataset?.quoteIcon, "code", "代码引用须前置 code 图标");

    // 超过 6px 拖拽阻断
    qNode.dispatch("pointerdown", { clientX: 10, clientY: 10, button: 0, isPrimary: true });
    qNode.dispatch("click", { clientX: 20, clientY: 10, button: 0 });
    assert.deepEqual(located, [], "指针位移 > 6px 不得触发行内短引用定位");
    // 正常点击 <= 6px 触发
    qNode.dispatch("pointerdown", { clientX: 10, clientY: 10, button: 0, isPrimary: true });
    qNode.dispatch("click", { clientX: 12, clientY: 11, button: 0 });
    // 键盘 Enter / Space 触发
    qNode.dispatch("keydown", { key: "Enter" });
    qEmpty.dispatch("keydown", { key: " " });
    assert.deepEqual(located, ["q1", "q1", "q2"], "点击与 Enter/Space 均须定位原引用消息");

    // 3) 正文 Skill 标签替换：搬自 16-ws-binary-media-collapsed.case.mjs:2112-2126 + 有效 SKILL.md 守卫点击打开
    const skillRoot = createEl("div");
    const skillRef = createEl("span", "message-skill-reference", "My Skill");
    skillRef.dataset = { skillName: "my-skill" };
    skillRef.title = "\\\\?\\C:\\100%20skills\\my-skill\\SKILL.md";
    const badSkillRef = createEl("span", "message-skill-reference", "Bad Skill");
    badSkillRef.dataset = { skillName: "bad-skill" };
    badSkillRef.title = "C:\\100%20skills\\bad-skill\\auth.json";
    skillRoot.append(skillRef, badSkillRef);

    const openedSkills = [];
    mdViewMod.enhanceMessageSkillReferences(skillRoot, p => openedSkills.push(p));
    const replaced = skillRef._replacedBy;
    assert.ok(replaced, "正文 .message-skill-reference 必须被替换为 .message-skill 节点");
    assert.equal(replaced.classList.contains("message-skill"), true);
    assert.equal(replaced.dataset.skillPath, "\\\\?\\C:\\100%20skills\\my-skill\\SKILL.md", "正文 Skill 须先读取原 reference.title 路径");
    assert.equal(replaced.hasAttribute("title"), false, "正文 .message-skill 胶囊不得保留原生 title");
    assert.equal(replaced.getAttribute("aria-label"), "Skill：My Skill");
    assert.equal(replaced.dataset.skillOpenable, "true");
    assert.equal(replaced.dataset.skillInteractive, "true");

    // 位移 > 6px 不触发打开
    replaced.dispatch("pointerdown", { clientX: 0, clientY: 0, button: 0, isPrimary: true });
    replaced.dispatch("click", { clientX: 12, clientY: 0, button: 0 });
    assert.deepEqual(openedSkills, [], "划词位移超过 6px 不得误打开 SKILL.md");
    // 正常点击剥离 \\?\ 前缀并保留字面 %20
    replaced.dispatch("pointerdown", { clientX: 0, clientY: 0, button: 0, isPrimary: true });
    replaced.dispatch("click", { clientX: 2, clientY: 1, button: 0 });
    assert.deepEqual(openedSkills, ["C:\\100%20skills\\my-skill\\SKILL.md"], "点击有效 Skill 胶囊须经 normalizeSkillFilePath 打开 SKILL.md");

    // 非 SKILL.md 路径不标 openable 且不可点击
    const replacedBad = badSkillRef._replacedBy;
    assert.ok(replacedBad);
    assert.notEqual(replacedBad.dataset.skillOpenable, "true", "非 SKILL.md 路径不得标记为可打开");
    replacedBad.dispatch("click", { button: 0 });
    assert.equal(openedSkills.length, 1, "点击非 SKILL.md Skill 标签不得触发文件打开");

    // 4) 回归（LP-0622 / LP-0623）：真实挂载并重渲染生产 MarkdownView -> HtmlBlockView，
    //    验证父组件重渲染更新 callbacks（含 mediaReadVersion 穿透 memo 触发 HtmlBlockView 重渲染）时不 teardown 已替换节点监听，
    //    且点击 .message-skill 自动经 latestCallbacks 走最新回调。
    assert.equal(typeof mdViewMod.resolveLatestMarkdownCallbacks, "function", "MarkdownView 须导出 resolveLatestMarkdownCallbacks");
    assert.equal(typeof mdViewMod.MarkdownView, "function", "MarkdownView 须导出 MarkdownView 组件");
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  }

  // 在无 window 的纯 SSR 环境下先通过真实 MarkdownView 产出定态快照并落入 settled 缓存
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const demoSkillPath = "E:\\code\\junes\\test\\skills\\demo\\SKILL.md";
  const demoSkills = [{ name: "demo", displayName: "Demo", path: demoSkillPath }];
  const ssrMarkdownHtml = renderToStaticMarkup(
    React.createElement(mdViewMod.MarkdownView, {
      text: "请执行 $demo",
      userMessage: true,
      skills: demoSkills,
    }),
  );
  assert.match(ssrMarkdownHtml, /class="message-skill-reference"/, "MarkdownView 须真实输出 .message-skill-reference 供 HtmlBlockView 增强");

  // 轻量纯 JS DOM 夹具（支持 dangerouslySetInnerHTML、replaceWith 与事件监听增删计数），驱动真实 React 19 createRoot 挂载/重渲染 HtmlBlockView
  class FakeNode {}
  class FakeElement extends FakeNode {}
  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLButtonElement extends FakeHTMLElement {}
  class FakeHTMLAnchorElement extends FakeHTMLElement {}
  class FakeHTMLImageElement extends FakeHTMLElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}
  class FakeSVGElement extends FakeElement {}

  const decodeHtmlEntities = raw =>
    String(raw ?? "")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");

  const matchSimpleSelector = (node, rawSel) => {
    if (!node || node.nodeType !== 1) return false;
    const parts = String(rawSel)
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    for (const sel of parts) {
      let rest = sel;
      const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
      if (tagMatch) {
        if (node.tagName !== tagMatch[1].toUpperCase()) continue;
        rest = rest.slice(tagMatch[0].length);
      }
      let ok = true;
      const classRe = /\.([a-zA-Z0-9_-]+)/g;
      let cm;
      while ((cm = classRe.exec(rest)) !== null) {
        if (!node.classList.contains(cm[1])) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
      let am;
      while ((am = attrRe.exec(rest)) !== null) {
        const [, attrName, attrVal] = am;
        if (!node.hasAttribute(attrName)) {
          ok = false;
          break;
        }
        if (attrVal !== undefined && node.getAttribute(attrName) !== attrVal) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  };

  const parseHtmlFragmentInto = (doc, parent, html) => {
    for (const c of parent.childNodes) c.parentNode = null;
    parent.childNodes = [];
    const stack = [parent];
    const tokenRe = /<\/?([a-zA-Z0-9_-]+)([^>]*)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(String(html ?? ""))) !== null) {
      const [full, tagName, rawAttrs, textPart] = match;
      const top = stack[stack.length - 1] ?? parent;
      if (textPart !== undefined) {
        if (textPart.length > 0) top.appendChild(doc.createTextNode(decodeHtmlEntities(textPart)));
        continue;
      }
      if (full.startsWith("</")) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === tagName.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = doc.createElement(tagName);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs || "")) !== null) {
        const [, name, val] = am;
        if (name === "/") continue;
        el.setAttribute(name, val === undefined ? "" : decodeHtmlEntities(val));
      }
      top.appendChild(el);
      const selfClosing = full.endsWith("/>") || /^(?:br|hr|img|input|meta|link|source)$/i.test(tagName);
      if (!selfClosing) stack.push(el);
    }
  };

  const makeDomNode = (doc, nodeType, nodeName) => {
    const node =
      nodeType === 1
        ? nodeName === "BUTTON"
          ? new FakeHTMLButtonElement()
          : nodeName === "A"
            ? new FakeHTMLAnchorElement()
            : nodeName === "IMG"
              ? new FakeHTMLImageElement()
              : nodeName === "SVG" || nodeName === "PATH"
                ? new FakeSVGElement()
                : new FakeHTMLElement()
        : new FakeNode();
    const attrs = new Map();
    const listeners = new Map();
    let rawHtml = "";
    Object.assign(node, {
      nodeType,
      nodeName,
      tagName: nodeName,
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      className: "",
      tabIndex: -1,
      contentEditable: "",
      _value: "",
      _addListenerCount: 0,
      _removeListenerCount: 0,
      attributes: attrs,
    });
    const toDatasetKey = attr => attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    node.classList = {
      add: (...cls) => {
        const set = new Set((node.className || "").split(/\s+/).filter(Boolean));
        for (const c of cls) if (c) set.add(c);
        node.className = [...set].join(" ");
        attrs.set("class", node.className);
      },
      remove: (...cls) => {
        const set = new Set((node.className || "").split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        node.className = [...set].join(" ");
        if (node.className) attrs.set("class", node.className);
        else attrs.delete("class");
      },
      contains: c => (node.className || "").split(/\s+/).includes(c),
    };
    Object.defineProperties(node, {
      title: {
        get: () => attrs.get("title") ?? "",
        set: v => attrs.set("title", String(v ?? "")),
      },
      nodeValue: {
        get: () => node._value,
        set: v => {
          node._value = String(v ?? "");
        },
      },
      firstChild: { get: () => node.childNodes[0] ?? null },
      nextSibling: {
        get: () => {
          if (!node.parentNode) return null;
          const idx = node.parentNode.childNodes.indexOf(node);
          return idx >= 0 ? (node.parentNode.childNodes[idx + 1] ?? null) : null;
        },
      },
      children: {
        get: () => node.childNodes.filter(c => c.nodeType === 1),
      },
      textContent: {
        get: () => (nodeType === 1 ? node.childNodes.map(c => c.textContent).join("") : node._value),
        set: v => {
          if (nodeType === 1) {
            for (const c of node.childNodes) c.parentNode = null;
            node.childNodes = v === "" || v == null ? [] : [doc.createTextNode(String(v))];
            for (const c of node.childNodes) c.parentNode = node;
          } else {
            node._value = String(v ?? "");
          }
        },
      },
      innerHTML: {
        get: () => rawHtml,
        set: v => {
          rawHtml = String(v ?? "");
          parseHtmlFragmentInto(doc, node, rawHtml);
        },
      },
    });
    Object.assign(node, {
      setAttribute: (k, v) => {
        const val = String(v);
        attrs.set(k, val);
        if (k === "class") node.className = val;
        if (k.startsWith("data-")) node.dataset[toDatasetKey(k)] = val;
      },
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: k => {
        attrs.delete(k);
        if (k === "class") node.className = "";
        if (k.startsWith("data-")) delete node.dataset[toDatasetKey(k)];
      },
      hasAttribute: k => attrs.has(k),
      matches: sel => matchSimpleSelector(node, sel),
      closest: sel => {
        for (let cur = node; cur; cur = cur.parentNode) {
          if (cur.nodeType === 1 && matchSimpleSelector(cur, sel)) return cur;
        }
        return null;
      },
      appendChild: child => {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      append: (...nodes) => {
        for (const child of nodes) {
          if (typeof child === "string") node.appendChild(doc.createTextNode(child));
          else if (child && typeof child === "object") node.appendChild(child);
        }
      },
      prepend: (...nodes) => {
        for (const child of [...nodes].reverse()) {
          const item = typeof child === "string" ? doc.createTextNode(child) : child;
          if (!item || typeof item !== "object") continue;
          if (item.parentNode) item.parentNode.removeChild(item);
          item.parentNode = node;
          node.childNodes.unshift(item);
        }
      },
      insertBefore: (child, before) => {
        if (!before) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const idx = node.childNodes.indexOf(before);
        if (idx < 0) node.childNodes.push(child);
        else node.childNodes.splice(idx, 0, child);
        return child;
      },
      removeChild: child => {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) node.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      replaceWith: next => {
        const parent = node.parentNode;
        if (!parent) return;
        const idx = parent.childNodes.indexOf(node);
        if (idx < 0) return;
        if (next.parentNode) next.parentNode.removeChild(next);
        next.parentNode = parent;
        parent.childNodes.splice(idx, 1, next);
        node.parentNode = null;
      },
      remove: () => {
        node.parentNode?.removeChild(node);
      },
      contains: target => {
        for (let cur = target; cur; cur = cur.parentNode) if (cur === node) return true;
        return false;
      },
      querySelectorAll: sel => {
        const out = [];
        const walk = cur => {
          for (const ch of cur.childNodes) {
            if (ch.nodeType !== 1) continue;
            if (matchSimpleSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      querySelector: sel => node.querySelectorAll(sel)[0] ?? null,
      addEventListener: (type, fn) => {
        node._addListenerCount += 1;
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener: (type, fn) => {
        node._removeListenerCount += 1;
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (type, event = {}) => {
        const ev = {
          type,
          target: node,
          button: 0,
          isPrimary: true,
          clientX: 0,
          clientY: 0,
          defaultPrevented: false,
          stopped: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
          ...event,
        };
        for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentNode) {
          const list = cur._listeners?.get(type);
          if (list) {
            for (const fn of [...list]) fn(ev);
          }
          if (ev.stopped) break;
        }
        return ev;
      },
      _listeners: listeners,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    });
    return node;
  };

  const fakeDoc = {
    nodeType: 9,
    nodeName: "#document",
    ownerDocument: null,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement: tag => makeDomNode(fakeDoc, 1, String(tag).toUpperCase()),
    createElementNS: (ns, tag) => Object.assign(makeDomNode(fakeDoc, 1, String(tag).toUpperCase()), { namespaceURI: ns }),
    createTextNode: text => Object.assign(makeDomNode(fakeDoc, 3, "#text"), { _value: String(text ?? "") }),
    createComment: text => Object.assign(makeDomNode(fakeDoc, 8, "#comment"), { _value: String(text ?? "") }),
  };
  fakeDoc.documentElement = fakeDoc.createElement("html");
  fakeDoc.body = fakeDoc.createElement("body");
  fakeDoc.documentElement.appendChild(fakeDoc.body);
  const fakeMatchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const fakeWin = {
    document: fakeDoc,
    matchMedia: fakeMatchMedia,
    getSelection: () => ({ isCollapsed: true }),
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    navigator: { userAgent: "" },
    HTMLElement: FakeHTMLElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    HTMLAnchorElement: FakeHTMLAnchorElement,
    HTMLImageElement: FakeHTMLImageElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeSVGElement,
  };
  fakeDoc.defaultView = fakeWin;
  const savedDomGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    HTMLAnchorElement: globalThis.HTMLAnchorElement,
    HTMLImageElement: globalThis.HTMLImageElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    SVGElement: globalThis.SVGElement,
    matchMedia: globalThis.matchMedia,
  };
  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    HTMLAnchorElement: FakeHTMLAnchorElement,
    HTMLImageElement: FakeHTMLImageElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeSVGElement,
    matchMedia: fakeMatchMedia,
  });

  const mountContainer = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(mountContainer);
  const root = createRoot(mountContainer);
  let rootUnmounted = false;
  try {
    const dynamicOpened = [];
    flushSync(() => {
      root.render(
        React.createElement(mdViewMod.MarkdownView, {
          text: "请执行 $demo",
          userMessage: true,
          skills: demoSkills,
          mediaReadVersion: 0,
          onOpenSkillFile: p => dynamicOpened.push(`v1:${p}`),
        }),
      );
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const mdBlockBefore = mountContainer.querySelector(".md-block");
    assert.ok(mdBlockBefore, "MarkdownView 必须挂载真实 HtmlBlockView .md-block 节点");
    assert.equal(mdBlockBefore.querySelectorAll(".message-skill-reference").length, 0, "HtmlBlockView 挂载后必须完成 .message-skill-reference 替换");
    const skillElBefore = mdBlockBefore.querySelector(".message-skill");
    assert.ok(skillElBefore, "HtmlBlockView 挂载后必须产出真实 .message-skill 节点");
    assert.equal(skillElBefore.dataset.skillInteractive, "true");

    skillElBefore.dispatch("pointerdown", { clientX: 4, clientY: 4, button: 0, isPrimary: true });
    skillElBefore.dispatch("click", { clientX: 4, clientY: 4, button: 0 });
    assert.deepEqual(dynamicOpened, [`v1:${demoSkillPath}`], "首次挂载点击 .message-skill 须触发 v1 回调");

    const skillAddBefore = skillElBefore._addListenerCount;
    const skillRemoveBefore = skillElBefore._removeListenerCount;
    const blockRemoveBefore = mdBlockBefore._removeListenerCount;
    assert.ok(skillAddBefore > 0, "已替换 .message-skill 节点必须真实绑定了事件监听");
    assert.equal(skillRemoveBefore, 0);
    assert.equal(blockRemoveBefore, 0);

    // 保持 block.html 不变，更新 onOpenSkillFile 并推进 mediaReadVersion 触发新 callbacks 引用穿透 HtmlBlockView memo 重渲染
    flushSync(() => {
      root.render(
        React.createElement(mdViewMod.MarkdownView, {
          text: "请执行 $demo",
          userMessage: true,
          skills: demoSkills,
          mediaReadVersion: 1,
          onOpenSkillFile: p => dynamicOpened.push(`v2:${p}`),
        }),
      );
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(mountContainer.querySelector(".md-block"), mdBlockBefore, "重渲染更新回调不得重建 .md-block 节点");
    assert.equal(mdBlockBefore.querySelector(".message-skill"), skillElBefore, "重渲染更新回调不得重建已替换 .message-skill 节点");
    assert.equal(skillElBefore._removeListenerCount, skillRemoveBefore, "HtmlBlockView 因 callbacks 变更重渲染时不得 teardown .message-skill 事件监听");
    assert.equal(mdBlockBefore._removeListenerCount, blockRemoveBefore, "HtmlBlockView 因 callbacks 变更重渲染时不得 teardown 容器级事件委托");
    assert.equal(skillElBefore._addListenerCount, skillAddBefore, "HtmlBlockView 重渲染不得重复绑定 .message-skill 监听");

    skillElBefore.dispatch("pointerdown", { clientX: 6, clientY: 6, button: 0, isPrimary: true });
    skillElBefore.dispatch("click", { clientX: 6, clientY: 6, button: 0 });
    assert.deepEqual(dynamicOpened, [`v1:${demoSkillPath}`, `v2:${demoSkillPath}`], "重渲染更新 callbacks 后不拆监听仍须走最新 v2 回调");

    // 卸载对照：真实卸载时必须执行 cleanup 拆卸监听，反证监听拆卸统计有效
    rootUnmounted = true;
    flushSync(() => {
      root.unmount();
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(skillElBefore._removeListenerCount > skillRemoveBefore, "组件卸载时必须真实拆卸 .message-skill 监听");
    assert.ok(mdBlockBefore._removeListenerCount > blockRemoveBefore, "组件卸载时必须真实拆卸 HtmlBlockView 容器监听");
  } finally {
    if (!rootUnmounted) {
      try {
        flushSync(() => {
          root.unmount();
        });
      } catch {}
    }
    Object.assign(globalThis, savedDomGlobals);
  }
});

/* ---------- LPK-pane-edit-p0-01：LP-0287 / LP-0606 / LP-0393 / LP-0533 ---------- */

// 旧用例搬迁：scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:791, 871, 1048
test("[LP-0287] Codex/Claude 历史消息逐条开放编辑、AGY 末条门控与 /goal 预拦截、按钮行回退提示及 pending 锁宽进度态", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [paneMod, editMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx"),
  ]);

  // 1) Codex / Claude：messageEditHistory=true 下较早历史用户消息均开放编辑，messageEditReady=false 或运行/待审批时禁开
  for (const backend of ["claude", "codex"]) {
    const pane = {
      paneId: `main-${backend}`,
      paneKind: "main",
      backend,
      threadId: `${backend}-t1`,
      bindingEpoch: 1,
      capabilities: {
        canSend: true,
        canApprove: true,
        canEditMessages: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: true,
        canUseGoalAndSchedule: true,
        canQuote: true,
        readOnly: false,
      },
    };
    const earlierItem = {
      id: "first-message",
      role: "user",
      turnId: "first-turn",
      text: "较早问题",
      messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: true },
    };
    const caps = { messageEdit: true, messageEditHistory: true };
    const earlierAct = paneMod.resolvePaneMessageActions({
      item: earlierItem,
      pane,
      isLastUserMessage: false,
      threadCapabilities: caps,
      messageEditReady: true,
      hasEditHandler: true,
    });
    assert.equal(earlierAct.canEdit, true, `${backend} 历史编辑必须保留较早原生用户消息的编辑能力`);

    const notReadyAct = paneMod.resolvePaneMessageActions({
      item: earlierItem,
      pane,
      isLastUserMessage: false,
      threadCapabilities: caps,
      messageEditReady: false,
      hasEditHandler: true,
    });
    assert.equal(notReadyAct.canEdit, false, `${backend} messageEditReady=false 时必须禁开编辑`);

    const activeAct = paneMod.resolvePaneMessageActions({
      item: earlierItem,
      pane,
      isLastUserMessage: false,
      isRunning: true,
      threadCapabilities: caps,
      messageEditReady: true,
      hasEditHandler: true,
    });
    assert.equal(activeAct.canEdit, false, `${backend} 会话执行中必须禁开编辑`);

    const reqAct = paneMod.resolvePaneMessageActions({
      item: earlierItem,
      pane,
      isLastUserMessage: false,
      threadCapabilities: caps,
      messageEditReady: true,
      threadRequestsCount: 1,
      hasEditHandler: true,
    });
    assert.equal(reqAct.canEdit, false, `${backend} 存在待处理审批/问答请求时必须禁开编辑`);
  }

  // 2) Antigravity：仅最后一条空闲且无待审批用户消息可编辑；revertsFiles 提示、aria-describedby 与非法 /goal 预拦截
  const agyPane = {
    paneId: "main-agy",
    paneKind: "main",
    backend: "antigravity",
    threadId: "antigravity-t1",
    bindingEpoch: 1,
    capabilities: {
      canSend: true,
      canApprove: true,
      canEditMessages: true,
      canSwitchModel: true,
      canSwitchReasoningEffort: true,
      canSwitchPermissionMode: true,
      canUseGoalAndSchedule: true,
      canQuote: true,
      readOnly: false,
    },
  };
  const agyCaps = { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true };
  const agyEarlier = {
    id: "first-message",
    role: "user",
    turnId: "first-turn",
    text: "旧问题",
    messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: false },
  };
  const agyLatest = {
    id: "last-message",
    role: "user",
    turnId: "last-turn",
    text: "最后问题",
    messageMetadata: { turnId: "last-turn", messageId: "last-message", editable: true },
  };
  const editableTarget = { turnId: "last-turn", messageId: "last-message" };
  assert.equal(
    paneMod.resolvePaneMessageActions({
      item: agyEarlier,
      pane: agyPane,
      isLastUserMessage: false,
      threadCapabilities: agyCaps,
      messageEditReady: true,
      editableMessage: editableTarget,
      hasEditHandler: true,
    }).canEdit,
    false,
    "Antigravity 较早轮次不可进入编辑",
  );
  assert.equal(
    paneMod.resolvePaneMessageActions({
      item: agyLatest,
      pane: agyPane,
      isLastUserMessage: true,
      threadCapabilities: agyCaps,
      messageEditReady: true,
      editableMessage: editableTarget,
      hasEditHandler: true,
    }).canEdit,
    true,
    "Antigravity 仅最后一条空闲用户消息可编辑",
  );
  assert.equal(
    paneMod.resolvePaneMessageActions({
      item: agyLatest,
      pane: agyPane,
      isLastUserMessage: true,
      threadCapabilities: agyCaps,
      messageEditReady: true,
      editableMessage: editableTarget,
      threadRequestsCount: 1,
      hasEditHandler: true,
    }).canEdit,
    false,
    "Antigravity 存在待处理审批/问答请求时禁止编辑",
  );
  assert.equal(
    paneMod.resolvePaneMessageActions({
      item: agyLatest,
      pane: agyPane,
      isLastUserMessage: true,
      threadCapabilities: agyCaps,
      messageEditReady: false,
      editableMessage: editableTarget,
      hasEditHandler: true,
    }).canEdit,
    false,
    "Antigravity messageEditReady=false 时禁止编辑",
  );

  // 非法 /goal 控制子命令前端预拦截
  assert.equal(typeof editMod.resolveMessageEditSubmitValidationError, "function", "MessageEditInline 须导出 resolveMessageEditSubmitValidationError");
  const goalErr = editMod.resolveMessageEditSubmitValidationError({ backend: "antigravity", text: "/goal clear" });
  assert.match(goalErr, /不支持/, "Antigravity 非法 /goal clear 必须在前端预拦截");
  assert.equal(editMod.resolveMessageEditSubmitValidationError({ backend: "antigravity", text: "/goal 实现新功能" }), "");
  assert.equal(editMod.resolveMessageEditSubmitValidationError({ backend: "codex", text: "/goal clear" }), "");

  // 回退提示与 aria-describedby 切换
  const hintHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: agyLatest,
      backend: "antigravity",
      revertsFiles: true,
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(hintHtml, /提交会回退本轮已修改的文件/, "revertsFiles=true 时必须在按钮行左侧展示回退文件提示");
  assert.match(hintHtml, /aria-describedby="message-editor-hint-/, "textarea 与发送按钮须通过 aria-describedby 关联回退提示");

  const errHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: agyLatest,
      backend: "antigravity",
      revertsFiles: true,
      statusMessage: "回退失败",
      isErrorStatus: true,
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(errHtml, /提交会回退本轮已修改的文件/, "存在状态/错误提示时左侧回退提示必须隐藏");
  assert.match(errHtml, /aria-describedby="message-editor-status-/, "存在错误时 aria-describedby 须切换至 status 节点");

  const noRevertHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: agyLatest,
      backend: "codex",
      revertsFiles: false,
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(noRevertHtml, /提交会回退本轮已修改的文件/);
  assert.doesNotMatch(noRevertHtml, /aria-describedby=/);

  // 3) pending/submitting 锁宽按钮加载态（aria-busy + sessionActive）与非红字分阶段进度文案
  const pendingHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: agyLatest,
      backend: "antigravity",
      submitting: false,
      pending: true,
      progressStage: "",
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(pendingHtml, /message-editor-send[^>]*aria-busy="true"|aria-busy="true"[^>]*message-editor-send/, "pending 态发送按钮必须置 aria-busy=true");
  assert.match(pendingHtml, /data-icon="sessionActive"/, "进行态发送按钮须渲染 sessionActive 星轨彗星");
  assert.match(pendingHtml, /正在确认送达，请勿重复发送。/);
  assert.doesNotMatch(pendingHtml, /message-editor-status[^"]*error-text/, "进行态提示不得标红为 error-text");

  for (const [stage, expectedText] of [
    ["rewinding", "正在回退本轮，请勿重复发送。"],
    ["reconnecting", "正在重新连接，请勿重复发送。"],
    ["sending", "正在发送并确认送达，请勿重复发送。"],
  ]) {
    const stageHtml = renderToStaticMarkup(
      React.createElement(editMod.MessageEditInline, {
        item: agyLatest,
        backend: "antigravity",
        submitting: true,
        progressStage: stage,
        onSave: () => {},
        onCancel: () => {},
      }),
    );
    assert.ok(stageHtml.includes(expectedText), `阶段 ${stage} 须展示 ${expectedText}`);
  }

  // 4) 已发送消息编辑 UI（除按钮外）对齐 6072e9be6 基线：全宽槽位、18px 灰底无边框容器、聚焦 1px --line 外描边、透明 54px/180px 输入框与可折行提示
  const rowSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx"), "utf8");
  assert.doesNotMatch(rowSrc, /<div className="w-full max-w-\[85%\]">\s*<MessageEditInline/, "行内编辑槽位须占满 100% 消息宽度");
  assert.match(hintHtml, /rounded-\[18px\] border-0 bg-hover px-\[14px\] py-\[12px\]/, "编辑容器须对齐基线 18px 圆角灰底无边框与 12px 14px 内边距");
  assert.match(hintHtml, /focus-within:outline focus-within:outline-1 focus-within:outline-line/, "编辑容器聚焦须对齐基线 1px --line 外描边");
  assert.match(
    hintHtml,
    /message-editor-input[^"]*max-h-\[var\(--prompt-editor-max-height,180px\)\][^"]*min-h-\[54px\][^"]*border-0 bg-transparent p-0 \[font:inherit\] leading-\[1\.625\]/,
    "编辑文本框须对齐基线透明无边框、54px~180px、继承字体与 1.625 行高",
  );
  assert.match(hintHtml, /message-editor-actions mt-\[10px\] flex flex-nowrap items-center justify-end gap-\[6px\]/, "操作行须对齐基线顶部 10px 与 6px 间距");
  assert.match(hintHtml, /message-editor-revert-hint[^"]*\[overflow-wrap:anywhere\]/, "回退提示须可折行");
  assert.doesNotMatch(hintHtml, /<span class="truncate">提交会回退本轮已修改的文件<\/span>/, "回退提示不得单行截断");
  assert.match(errHtml, /message-editor-status[^"]*\[overflow-wrap:anywhere\]/, "错误/状态文案须可折行");
  assert.doesNotMatch(errHtml, /message-editor-status[^"]*\btruncate\b/, "错误/状态文案不得单行截断");
  const onboardingHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: agyLatest,
      backend: "antigravity",
      onboarding: { command: "agy --login", instanceLabel: "默认" },
      isDesktopClient: false,
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(onboardingHtml, /message-editor-onboarding mt-2/, "引导面板须与文本框保持 8px 顶部间距");
  assert.match(onboardingHtml, /message-editor-onboarding-head[^"]*text-\[var\(--warning-text,var\(--warning\)\)\]/, "引导头部须整体使用 --warning-text");
  assert.match(onboardingHtml, /message-editor-onboarding-cmd[^"]*select-text \[-webkit-user-select:text\]/, "引导命令块须允许正常划选复制");
  assert.match(onboardingHtml, /message-editor-onboarding-actions flex flex-wrap items-center gap-2/, "引导按钮区须使用 8px 间距");
});

// 旧位置：assets/harness/features/goal/status.js:883-962（UI-040 更新：移除双层 .goal-dock-slot 与解锁/核对回执，对齐单层融合条与 5 态靶心图标）
test("[LP-0606] 主会话目标卡单层融合进 .composer-context、5 态靶心图标与标题、Claude reason / AGY 说明、5 项指标与能力开关按钮", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [goalCardMod, dockPartsMod, convIndexMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/GoalBannerCard.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationDockStageParts.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/index.ts"),
  ]);
  const { GoalBannerCard, resolveGoalBannerControlState } = goalCardMod;

  // 1) UI-040：主会话无活跃目标但存在待确认回执时展示 .goal-recovery-row 提示与重新读取，不再渲染核对回执或解锁确认按钮
  const emptyRecoveryHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0606-recovery",
      goal: null,
      backend: "codex",
      pendingRecord: { id: "g-rec-1", deviceId: "d1", payload: { threadId: "t1", objective: "目标" }, state: "pending" },
      onReload: () => {},
    }),
  );
  assert.match(emptyRecoveryHtml, /goal-recovery-row/, "无目标存在待确认回执时保留 .goal-recovery-row 状态提示");
  assert.ok(emptyRecoveryHtml.includes("正在确认目标操作结果。"));
  assert.doesNotMatch(emptyRecoveryHtml, /已人工确认|解除锁定|核对目标操作回执/, "UI-040：主目标卡恢复行不得残留核对回执或解锁确认按钮");

  // 2) 主会话 Claude 目标：target 靶心图标、statusInfo.title（进行中的目标）、summary title="查看目标详情"、goal.reason 与 5 项指标，隐藏暂停/开始
  const claudeHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0606-claude",
      backend: "claude",
      online: true,
      goal: {
        objective: "完成回归检查",
        status: "active",
        source: "claude",
        reason: "正在评估第 2 轮进度",
        tokensUsed: 1200,
        tokenBudget: 5000,
        timeUsedSeconds: 45,
        iterations: 2,
      },
      threadCapabilities: { goalEdit: true, goalPause: true, goalResume: true, goalClear: true },
      onEdit: () => {},
      onPause: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(claudeHtml, /<summary[^>]*title="查看目标详情"/, "主会话目标卡 summary 必须带 title='查看目标详情'");
  assert.match(claudeHtml, />进行中的目标</, "UI-040：主目标卡标题必须使用 statusInfo.title");
  assert.match(claudeHtml, /grid-cols-\[minmax\(0,1fr\)_34px\]/, "UI-040：主目标卡右侧操作列必须为 34px 轨道");
  assert.match(claudeHtml, /goal-active/, "UI-040：details.goal-card 必须携带状态类名 goal-active");
  assert.match(claudeHtml, /text-green/, "UI-040：active 靶心图标必须着绿色");
  assert.ok(claudeHtml.includes("正在评估第 2 轮进度"), "主会话 Claude 目标展开体必须展示 goal.reason");
  for (const metricLabel of ["已用 Token", "Token 预算", "剩余 Token", "运行时间", "执行轮次"]) {
    assert.ok(claudeHtml.includes(metricLabel), `目标详情须包含指标「${metricLabel}」`);
  }
  assert.doesNotMatch(claudeHtml, /aria-label="暂停目标"|aria-label="开始目标"/, "Claude 目标不得渲染暂停/开始按钮");

  // 2b) blocked 状态靶心图标使用危险红 --danger 与「已阻塞的目标」标题；paused 使用 #b7791f 与「已暂停的目标」
  const blockedHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-ui040-blocked",
      backend: "codex",
      online: true,
      goal: { objective: "阻塞目标", status: "blocked", source: "codex" },
      onEdit: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(blockedHtml, />已阻塞的目标</);
  assert.match(blockedHtml, /text-danger/);
  const pausedHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-ui040-paused",
      backend: "codex",
      online: true,
      goal: { objective: "暂停目标", status: "paused", source: "codex" },
      onEdit: () => {},
      onResume: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(pausedHtml, />已暂停的目标</);
  assert.match(pausedHtml, /#b7791f/);

  // 3) 主会话 Antigravity 目标：展示原生 /goal 提示说明并隐藏全部控制按钮
  const agyHtml = renderToStaticMarkup(
    React.createElement(GoalBannerCard, {
      paneId: "main-lp0606-agy",
      backend: "antigravity",
      online: true,
      goal: { objective: "AGY 原生目标", status: "active", source: "antigravity" },
      onEdit: () => {},
      onPause: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(
    agyHtml.includes("当前轮次由 Antigravity 原生 /goal 执行。如需停止，请先点击停止中断本轮，再发消息告知停止追求该目标。"),
    "Antigravity 主目标卡展开体必须展示原生 /goal 停止说明",
  );
  assert.doesNotMatch(agyHtml, /data-role="goal-controls"/, "Antigravity 目标必须隐藏全部控制按钮");

  // 4) 能力开关 goalEdit/goalPause/goalResume 与待确认锁定态
  const noCaps = resolveGoalBannerControlState({
    goal: { status: "active", source: "codex" },
    threadCapabilities: { goalEdit: false, goalPause: false, goalResume: false, goalClear: false },
  });
  assert.equal(noCaps.showControls, false);
  const editingCtrl = resolveGoalBannerControlState({ goal: { status: "active", source: "codex" }, editing: true });
  assert.equal(editingCtrl.editLabel, "继续编辑目标");
  const pendingCtrl = resolveGoalBannerControlState({
    goal: { status: "active", source: "codex" },
    pendingRecord: { id: "p1", deviceId: "d1", payload: { threadId: "t1" }, state: "pending" },
  });
  assert.equal(pendingCtrl.editDisabled, true);
  assert.equal(pendingCtrl.editTitle, "正在确认目标操作结果");

  // 5) UI-040：移除 .goal-dock-slot 重复渲染与旧 GoalStatusBar，主会话目标卡融合进单层 .composer-context（-mb-[1px] 贴合 .composer）
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const dockCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8"));
  const bannerCode = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/GoalBannerCard.tsx"), "utf8"));
  assert.doesNotMatch(dockCode, /goal-dock-slot/, "UI-040：ConversationDockStage 必须移除 .goal-dock-slot 重复渲染");
  assert.match(dockCode, /goalBannerSlot/, "UI-040：ConversationDockStage 须将 goalBannerSlot 透传入单层 .composer-context");
  assert.doesNotMatch(bannerCode, /name="sparkles"/, "UI-040：GoalBannerCard 必须换为 target 靶心图标而非 sparkles");
  assert.equal("GoalStatusBar" in convIndexMod, false, "UI-040：workspace/conversation/index.ts 必须移除旧 GoalStatusBar 导出");

  const contextHtml = renderToStaticMarkup(
    React.createElement(dockPartsMod.DockComposerContextBar, {
      props: {
        pane: { paneId: "main", paneKind: "main", threadId: "t1", backend: "codex", capabilities: { readOnly: false, canSend: true } },
        activeGoal: { id: "g1", status: "active", objective: "单层融合目标", source: "codex" },
      },
      queuedItems: [],
      scheduledItems: [],
      hasQueueRegion: false,
      waitingForForm: false,
      composerDisabled: false,
      goalBannerSlot: React.createElement(GoalBannerCard, {
        paneId: "main",
        goal: { id: "g1", status: "active", objective: "单层融合目标", source: "codex" },
        backend: "codex",
        onEdit: () => {},
      }),
    }),
  );
  assert.match(contextHtml, /composer-context[^"]*-mb-\[1px\]/, "UI-040：主会话目标卡必须融合在 -mb-[1px] 单层 .composer-context 内");
  assert.match(contextHtml, /data-role="goal-banner-card"/, "UI-040：.composer-context 内必须渲染 GoalBannerCard");
  assert.doesNotMatch(contextHtml, /data-role="goal-status-bar"/, "UI-040：不得同时渲染旧 GoalStatusBar 造成双层目标条");
});

// 旧位置：assets/harness/attachments.js:1717, 1749, 1837-2095
test("[LP-0393] 编辑区图片/视频缩略图预览、禁用/锁定态原因提示、批量图片部分失败汇总与长文本超限/失败回退", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [barMod, attMod, handlersMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/composerAttachments.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
  ]);

  // 1) 编辑区 dataUrl 图片与已暂存视频缩略图均可点击预览
  const barHtml = renderToStaticMarkup(
    React.createElement(barMod.ComposerAttachmentsBar, {
      attachments: [
        { id: "img-data", kind: "image", name: "clip.png", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "vid-staged", kind: "file", name: "demo.mp4", staged: { id: "00000000-0000-4000-8000-000000000393", index: 0, entries: 1 } },
      ],
      allowStagedVideoPreview: true,
      onPreviewImage: () => {},
      onPreviewVideo: () => {},
    }),
  );
  assert.match(barHtml, /aria-label="预览图片 clip\.png"/);
  assert.match(barHtml, /aria-label="预览视频 demo\.mp4"/);
  assert.doesNotMatch(barHtml, /disabled=""[^>]*aria-label="预览图片 clip\.png"/);
  assert.doesNotMatch(barHtml, /disabled=""[^>]*aria-label="预览视频 demo\.mp4"/);

  // 2) 禁用/锁定/读取态拖放、本机选文件与编辑排队粘贴图片须给明确提示，不得静默忽略
  const dropBlockedNotices = [];
  await attMod.dispatchDropAttachments({
    dataTransfer: { types: ["Files"], files: [{ name: "a.txt" }] },
    isDisabled: false,
    isLocked: true,
    canManageAttachments: true,
    existingCount: 0,
    onAddAttachments: (_next, msg) => dropBlockedNotices.push(msg),
  });
  assert.equal(dropBlockedNotices.at(-1), "当前不能添加附件，请先完成读取或退出编辑", "锁定态拖放文件不得静默忽略");

  const dropReadErrNotices = [];
  await attMod.dispatchDropAttachments({
    dataTransfer: null,
    captured: { hasFiles: true, entries: [{ entry: { isFile: true, file: (_ok, err) => err(new Error("")) } }], files: [] },
    isDisabled: false,
    canManageAttachments: true,
    existingCount: 0,
    onAddAttachments: (_next, msg) => dropReadErrNotices.push(msg),
  });
  assert.equal(dropReadErrNotices.at(-1), "无法读取附件，请重新拖入或粘贴", "拖放读取无消息异常须回退旧版提示");

  const localBlockedNotices = [];
  await handlersMod.runVersionedDesktopAttach({
    bridge: { pick: async () => [], paste: async () => [] },
    version: 1,
    isCurrent: () => true,
    isLocked: true,
    onAddAttachments: (_next, msg) => localBlockedNotices.push(msg),
  });
  assert.equal(localBlockedNotices.at(-1), "当前不能添加文件和文件夹", "锁定态触发本机选择须明确提示");

  const queuedPasteNotices = [];
  let resolveQueuedPasteNotice;
  let rejectQueuedPasteNotice;
  const queuedPasteNoticeTimer = setTimeout(() => rejectQueuedPasteNotice(new Error("等待编辑排队消息粘贴图片通知超时")), 3000);
  const waitQueuedPasteNotice = new Promise((resolve, reject) => {
    resolveQueuedPasteNotice = () => {
      clearTimeout(queuedPasteNoticeTimer);
      resolve();
    };
    rejectQueuedPasteNotice = reject;
  });
  const coordinator = handlersMod.createLocalPasteCoordinator({
    getBridge: () => null,
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => true,
    isReading: () => false,
    setReading: () => {},
    getVersion: () => 1,
    getEditingQueued: () => true,
    onAddAttachments: (_next, msg) => {
      queuedPasteNotices.push(msg);
      resolveQueuedPasteNotice();
    },
  });
  const fakePng = Object.assign(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" }), {
    name: "p.png",
  });
  let prevented = false;
  coordinator.handlePaste({
    clipboardData: { types: ["Files"], files: [fakePng], items: [], getData: () => "" },
    preventDefault: () => {
      prevented = true;
    },
  });
  try {
    await waitQueuedPasteNotice;
  } finally {
    clearTimeout(queuedPasteNoticeTimer);
  }
  assert.equal(prevented, true);
  assert.equal(queuedPasteNotices.at(-1), "编辑排队消息时只能删除原图片，不能添加图片", "编辑排队消息粘贴图片须提示只能删除原图片");

  const lockedMsgBatch = await attMod.readImageFilesBatch([fakePng], { isLocked: true, removableRemote: false });
  assert.equal(lockedMsgBatch.errors[0], "编辑时保留原附件，不能增删图片");
  const disabledBatch = await attMod.readImageFilesBatch([fakePng], { isDisabled: true });
  assert.equal(disabledBatch.errors[0], "当前不能添加图片");

  // 3) 批量添加多张图片部分成功、部分失败汇总提示
  const goodFile = Object.assign(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" }), {
    name: "ok.png",
  });
  const badFile = Object.assign(new Blob([], { type: "image/png" }), { name: "empty.png" });
  const partialRes = await attMod.readImageFilesBatch([goodFile, badFile], {
    unifiedStagedInputs: true,
    stageTransferredInputsImpl: async () => [
      { kind: "file", name: "ok.png", size: 8, staged: { id: "00000000-0000-4000-8000-000000000393", index: 0, entries: 1 } },
    ],
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => "image/png" } }),
  });
  assert.equal(partialRes.attachments.length, 1);
  assert.match(partialRes.errors[0] || "", /^已添加 1 张图片；empty\.png：/, "部分失败须汇总提示「已添加 N 张图片；…」");

  // 4) 超长文本折叠：超 12 MiB 内联上限与暂存上传失败回退文案
  const over12MiB = "a".repeat(12 * 1024 * 1024 + 16);
  const overRes = await attMod.foldPastedTextAsync(over12MiB, {
    allowFileInputs: true,
    unifiedStagedInputs: false,
    desktopStagedSupported: false,
  });
  assert.equal(overRes.handled, true);
  assert.equal(overRes.error, "粘贴文本超过 12 MiB 内联附件上限，未能折叠为附件");

  const failFoldRes = await attMod.foldPastedTextAsync("x".repeat(5_000 + 32), {
    allowFileInputs: true,
    unifiedStagedInputs: true,
    stageTransferredInputsImpl: async () => {
      throw new Error("");
    },
  });
  assert.equal(failFoldRes.handled, true);
  assert.equal(failFoldRes.error, "无法折叠长文本为文件附件，请重试");
});

// 旧位置：assets/harness/features/composer/session-menu-controller.js:1024-1076
test("[LP-0533] 斜杠菜单 promptOptimize 仅移除 /query 保留其余内容，三端 Skill 严格校验后端/命令名与 16 项上限", async () => {
  const server = await getComposerSsrServer();
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");

  // 1) promptOptimize：仅移除 /query，保留前后正文与已选 Skill/附件，再触发独立优化流程
  let textAfterOptimize = "先查日志 /opt 再修 bug";
  let executedCmd = null;
  const optRes = handlersMod.executeSlashCommandItem(
    { id: "promptOptimize", kind: "command", name: "promptOptimize", label: "优化提示词" },
    { trigger: "/", query: "opt", raw: "/opt", start: 5, end: 9 },
    {
      text: textAfterOptimize,
      onTextChange: next => {
        textAfterOptimize = next;
      },
      onExecuteSlashCommand: item => {
        executedCmd = item;
      },
    },
  );
  assert.equal(optRes.executed, true);
  assert.equal(textAfterOptimize, "先查日志  再修 bug", "仅移除 /query 触发文本并保留其余提示词");
  assert.equal(executedCmd?.id, "promptOptimize");

  // 2) Claude / Antigravity 严格校验 skill.backend === backend（缺失 backend 或跨端 Skill 必须拦截）
  const missingBackendClaude = handlersMod.selectSlashSkillItem(
    { id: "s-no-backend", kind: "skill", name: "review", path: "claude-skill:review" },
    { trigger: "/", query: "rev", raw: "rev", start: 0, end: 4 },
    {
      backend: "claude",
      text: "/rev",
      slashScope: "main:claude",
      existingSkills: [],
      onTextChange: () => {},
      onCaretChange: () => {},
    },
  );
  assert.equal(missingBackendClaude.blocked, true, "Claude 选中缺失 backend 标识的 Skill 必须拦截");

  const crossBackendAgy = handlersMod.selectSlashSkillItem(
    { id: "s-cross", kind: "skill", name: "review", backend: "claude", path: "claude-skill:review" },
    { trigger: "/", query: "rev", raw: "rev", start: 0, end: 4 },
    {
      backend: "antigravity",
      text: "/rev",
      slashScope: "main:antigravity",
      existingSkills: [],
      onTextChange: () => {},
      onCaretChange: () => {},
    },
  );
  assert.equal(crossBackendAgy.blocked, true, "Antigravity 选中其他后端 Skill 必须拦截");

  // 3) Claude 无 ProseMirror 回退时仅插 `/command ` 并记录 committed 抑制，不把命令误塞入 Codex skills 列表
  let claudeText = "请执行 /rev";
  let committedEntry = null;
  const claudeSelectedSkills = [];
  const claudeOk = handlersMod.selectSlashSkillItem(
    { id: "c-ok", kind: "skill", name: "review", backend: "claude", path: "claude-skill:review" },
    { trigger: "/", query: "rev", raw: "rev", start: 4, end: 8 },
    {
      backend: "claude",
      text: claudeText,
      slashScope: "main:claude",
      existingSkills: [],
      onTextChange: next => {
        claudeText = next;
      },
      onCaretChange: () => {},
      onRecordCommittedSlash: entry => {
        committedEntry = entry;
      },
      onSelectSkillItem: skill => {
        claudeSelectedSkills.push(skill);
      },
    },
  );
  assert.equal(claudeOk.blocked, false);
  assert.equal(claudeText, "请执行 /review ");
  assert.equal(committedEntry?.prefix, "/review ");
  assert.equal(claudeSelectedSkills.length, 0, "Claude 无 PM 回退不得调用 Codex onSelectSkillItem");

  // 4) Codex 超过 16 项 Skill 上限拦截提示
  const notices = [];
  const overLimit = handlersMod.selectSlashSkillItem(
    { id: "c-17", kind: "skill", name: "extra", backend: "codex", path: "/skills/extra/SKILL.md" },
    { trigger: "/", query: "ex", raw: "ex", start: 0, end: 3 },
    {
      backend: "codex",
      text: "/ex",
      slashScope: "main:codex",
      existingSkills: Array.from({ length: 16 }, (_, i) => ({ name: `s-${i}`, path: `/s/${i}/SKILL.md` })),
      onTextChange: () => {},
      onCaretChange: () => {},
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    },
  );
  assert.equal(overLimit.blocked, true);
  assert.deepEqual(notices.at(-1), { msg: "最多选择 16 项 Skill", isError: true });
});

// LP-0097：搬自旧用例 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:3029-3211,3531-3741
// 覆盖 C2-0780(第5-6段)/C2-0781/C2-0782/C2-0783（AGY 错误去重、历史过程错误、尾部报错独占行、过程错误展开去重）及 C2-0789~0793 轮末压缩/任务清单顺序核验
test("[LP-0097] AGY 原生正文与 turn.error 去重、历史过程错误保序及尾部报错独占主会话流渲染", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { TurnErrorNotice, ActivityErrorRow } = await server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");

  // 1) 旧用例 :3043-3068 — AGY 尾部重复错误 agentMessage 被跳过时，前序真实回复与 edited-files-card 仍须正常保留
  const dupText = "RESOURCE_EXHAUSTED: Weekly quota exhausted.";
  const partialTurn = {
    id: "agy-partial-then-error",
    status: "failed",
    items: [
      { id: "fc-1", type: "fileChange", status: "completed", changes: [{ path: "src/app.ts", kind: "update", diff: "+ok" }] },
      { id: "real-reply", type: "agentMessage", text: "前半段真实回复", phase: "final_answer" },
      { id: "dup-err", type: "agentMessage", text: dupText },
    ],
    error: { source: "antigravity", nativeMessage: dupText },
  };
  const partialProjected = viewProjectors.projectTurnsToTranscript([partialTurn], { backend: "antigravity", threadId: "antigravity-t1" });
  const partialAssistants = partialProjected.filter(item => item.role === "assistant").map(item => item.id);
  assert.deepEqual(partialAssistants, ["real-reply"], "跳过尾部重复 AGY 错误后仍须保留前序真实回复");
  assert.equal(partialProjected.filter(item => item.role === "edited_files").length, 1, "前序真实 finalIndex 不应丢失，edited-files-card 正常渲染");
  assert.equal(partialProjected.filter(item => item.role === "error").length, 1, "尾部仅保留 1 份 turn.error");

  // 2) 旧用例 :3070-3099 — AGY 原生正文已包含相同提示时不再作为普通助手回复重复渲染，统一以轮次无边框错误展示
  const original = "Quota exhausted · resets 2:40pm (America/Los_Angeles)";
  const dupReplyTurn = {
    id: "agy-turn-fixture",
    status: "failed",
    items: [{ id: "native-reply", type: "agentMessage", text: original, phase: "final_answer" }],
    error: { source: "antigravity", nativeMessage: original },
  };
  const proj1 = viewProjectors.projectTurnsToTranscript([dupReplyTurn], { backend: "antigravity", threadId: "antigravity-t2" });
  assert.deepEqual(
    proj1.filter(item => item.role === "assistant").map(item => item.id),
    [],
    "与 AGY turn.error 相同的 agentMessage 不再按普通回复渲染",
  );
  const noticeItems1 = proj1.filter(item => item.role === "error");
  assert.equal(noticeItems1.length, 1, "统一在轮次尾部渲染一份无边框错误");
  assert.equal(noticeItems1[0].errorPayload?.nativeMessage, original);

  dupReplyTurn.error.nativeDetails = ["  Additional native details\r\n"];
  const proj2 = viewProjectors.projectTurnsToTranscript([dupReplyTurn], { backend: "antigravity", threadId: "antigravity-t2" });
  const noticeItem2 = proj2.find(item => item.role === "error");
  assert.deepEqual(noticeItem2?.errorPayload?.nativeDetails, ["  Additional native details\r\n"], "合并去重后的扩展详情原样透传");
  const noticeHtml2 = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: noticeItem2.errorPayload, backend: "antigravity" }));
  assert.match(noticeHtml2, /turn-error-notice/, "轮次错误必须使用 turn-error-notice");
  assert.match(noticeHtml2, /turn-error-subdetail/, "扩展详情必须渲染在 turn-error-subdetail 中");
  assert.ok(noticeHtml2.includes("  Additional native details"), "逐字保留扩展详情内容与空白");

  dupReplyTurn.items[0].text = "本轮已执行的部分输出";
  const proj3 = viewProjectors.projectTurnsToTranscript([dupReplyTurn], { backend: "antigravity", threadId: "antigravity-t2" });
  assert.deepEqual(
    proj3.filter(item => item.role === "assistant").map(item => item.id),
    ["native-reply"],
    "不同的正常部分输出必须保留",
  );
  assert.deepEqual(proj3.find(item => item.role === "error")?.errorPayload?.nativeDetails, ["  Additional native details\r\n"]);

  // 3) 旧用例 :3101-3143 — AGY 历史错误按紧凑无边框过程记录展示，不改变整轮终态且保留先后顺序
  const rawWarn = " \tQuota exceeded\r\n(America/Los_Angeles)  ";
  for (const afterReply of [false, true]) {
    const record = {
      id: "native-error",
      type: "error",
      source: "antigravity",
      message: rawWarn,
      nativeMessage: rawWarn,
      recordedAtMs: 2000,
    };
    const reply = { id: "reply", type: "agentMessage", text: "随后恢复的回复" };
    const histTurn = {
      id: "agy-local-turn",
      status: "completed",
      turnCompletedAtMs: 9000,
      items: afterReply ? [reply, record] : [record, reply],
    };
    const histProjected = viewProjectors.projectTurnsToTranscript([histTurn], { backend: "antigravity", threadId: "antigravity-t3" });
    assert.equal(histTurn.error, undefined);
    assert.equal(histTurn.status, "completed", "展示历史过程记录不得更改整轮结果");
    if (afterReply) {
      const replyIdx = histProjected.findIndex(item => item.id === "reply");
      const errIdx = histProjected.findIndex(item => item.id === "native-error");
      assert.ok(replyIdx >= 0 && errIdx > replyIdx, "回复后过程错误必须保留在回复之后");
      const errItem = histProjected[errIdx];
      assert.equal(errItem.errorPayload?.source, "antigravity", "行内错误必须保留 source=antigravity");
      assert.equal(errItem.errorPayload?.nativeMessage, rawWarn, "行内错误必须逐字保留 nativeMessage");
      const html = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: errItem.errorPayload, backend: "antigravity" }));
      assert.match(html, /activity-error-row/, "行内过程错误必须渲染为 activity-error-row");
      assert.match(html, /tone-warning/, "限额历史错误必须为 tone-warning");
      assert.ok(html.includes(" \tQuota exceeded"), "必须逐字保留原始前导空白与换行文本");
    } else {
      const actIdx = histProjected.findIndex(item => item.role === "activity");
      const replyIdx = histProjected.findIndex(item => item.id === "reply");
      assert.ok(actIdx >= 0 && replyIdx > actIdx, "回复前过程错误必须位于回复之前的活动组中");
      const errEntry = histProjected[actIdx].activityEntries?.find(entry => entry.kind === "error");
      assert.ok(errEntry, "活动组中必须包含过程错误条目");
      assert.equal(errEntry.errorPayload?.source, "antigravity", "活动组内错误必须保留 source=antigravity");
      assert.equal(errEntry.errorPayload?.nativeMessage, rawWarn, "活动组内错误必须逐字保留 nativeMessage");
      assert.equal(typeof ActivityErrorRow, "function", "MessageItemViews 必须导出 ActivityErrorRow");
      const html = renderToStaticMarkup(React.createElement(ActivityErrorRow, { error: errEntry.errorPayload, itemId: errEntry.id }));
      assert.match(html, /activity-error-row/, "活动组内无额外详情错误必须渲染为 activity-error-row");
      assert.match(html, /tone-warning/, "限额历史错误必须为 tone-warning");
      assert.ok(html.includes(" \tQuota exceeded"), "必须逐字保留原始前导空白与换行文本");
    }
  }

  // 4) 旧用例 :3029-3041 — 过程错误去重 additionalDetails 与 nativeDetails，普通过程错误归 tone-danger
  assert.equal(typeof ActivityErrorRow, "function");
  const detailsHtml = renderToStaticMarkup(
    React.createElement(ActivityErrorRow, {
      error: { source: "antigravity", nativeMessage: "Boom", nativeDetails: ["Detail A"], additionalDetails: "Detail A" },
      itemId: "act-dedup",
    }),
  );
  assert.match(
    detailsHtml,
    /<details[^>]*class="[^"]*activity-error-details[^"]*tone-danger/,
    "带扩展详情的普通过程错误须渲染可展开 activity-error-details tone-danger",
  );
  assert.equal((detailsHtml.match(/activity-error-detail-line/g) ?? []).length, 1, "重复扩展详情应去重为 1 行");

  // 5) 旧用例 :3145-3211 — 最终助手回复后的尾部报错独占主会话流一行以红字呈现，不降级前序回复、不并入折叠活动且与 turn.error 去重
  const errMsg = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
  const replyText = "第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。";
  const trailingTurn = {
    id: "agy-turn-trailing-error",
    status: "completed",
    turnStartedAtMs: 1_000,
    turnCompletedAtMs: 460_000,
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "启动多轮subagent" }] },
      { id: "t1", type: "reasoning", status: "completed", content: ["分析中"] },
      { id: "m1", type: "agentMessage", status: "completed", text: replyText },
      { id: "agy-error-4", type: "error", source: "antigravity", message: errMsg, nativeMessage: errMsg },
    ],
  };
  const trailingProjected = viewProjectors.projectTurnsToTranscript([trailingTurn], { backend: "antigravity", threadId: "antigravity-t4" });
  const trailingActivities = trailingProjected.filter(item => item.role === "activity");
  assert.equal(trailingActivities.length, 1);
  assert.equal(trailingActivities[0].activityCollapsible, true, "前序思考/工具仍须保持可折叠活动摘要");
  assert.deepEqual(
    trailingActivities[0].activityEntries?.map(entry => (entry.kind === "step" ? entry.step.id : entry.id)),
    ["t1"],
    "尾部 error 不得并入前置折叠活动抽屉",
  );
  assert.deepEqual(
    trailingProjected.filter(item => item.role !== "activity").map(item => item.id),
    ["u1", "m1", "agy-error-4"],
    "尾部报错必须紧随最终回复在主会话流独占一行渲染",
  );
  const trailingErrItem = trailingProjected.find(item => item.id === "agy-error-4");
  const trailingErrHtml = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: trailingErrItem.errorPayload, backend: "antigravity" }));
  assert.match(trailingErrHtml, /activity-error-row/, "尾部报错行须具备 activity-error-row 语义类名");
  assert.match(trailingErrHtml, /tone-danger/, "400 地区限制错误必须归 danger 红色报错行");
  assert.match(trailingErrHtml, /text-danger-text/, "danger 报错行必须使用 text-danger-text 语义色");
  assert.ok(
    trailingProjected.findIndex(item => item.id === "agy-error-4") > trailingProjected.findIndex(item => item.id === "m1"),
    "报错必须出现在助手回复之后",
  );

  // 同轮同时存在原文一致的 Antigravity turn.error 时自动跳过重复 agy-error-*，保留 u1、折叠活动与 m1 并仅展示 1 份 turn-error-notice
  trailingTurn.error = { source: "antigravity", nativeMessage: errMsg };
  const dedupProjected = viewProjectors.projectTurnsToTranscript([trailingTurn], { backend: "antigravity", threadId: "antigravity-t4" });
  assert.deepEqual(
    dedupProjected.map(item => (item.role === "activity" ? "activity" : item.id)),
    ["u1", "activity", "m1", "turn-error-agy-turn-trailing-error"],
    "与 turn.error 原文一致的 agy-error-* 必须自动去重，保留 u1、折叠活动与 m1 并在尾部仅展示一份 turn-error-notice",
  );
  const dedupNoticeHtml = renderToStaticMarkup(React.createElement(TurnErrorNotice, { error: dedupProjected.at(-1).errorPayload, backend: "antigravity" }));
  assert.match(dedupNoticeHtml, /turn-error-notice/, "去重后尾部唯一错误使用 turn-error-notice");

  // 6) 旧用例 :3531-3741 升级为三实例统一规则核验 — Codex / Claude / Antigravity 轮末压缩 5 状态全程位于 edited_files < turn_plan < compact（起止同位零跳动）
  for (const backend of ["claude", "codex", "antigravity"]) {
    let baselineCompactIndex = -1;
    for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
      const tailTurn = {
        id: `render-tail-${backend}`,
        ...(backend === "claude" ? { _nativeUserId: "native-render-tail" } : {}),
        status: "failed",
        plan: [{ step: "保留任务清单", status: "completed" }],
        items: [
          { id: "input", type: "userMessage", text: "hi" },
          { id: "fc", type: "fileChange", status: "completed", changes: [{ path: "a.ts", kind: "update", diff: "+1" }] },
          { id: "reply", type: "agentMessage", text: "You've hit your 5-hour limit", phase: "final_answer" },
          {
            id: "compact",
            type: "contextCompaction",
            backend,
            source: "manual",
            status,
            ...(backend === "claude" ? { compactionAnchor: { afterItemId: "reply", afterTurn: true } } : {}),
            completed: ["completed", "failed", "interrupted"].includes(status),
            remoteInlineEvent: true,
            remoteCompactionLifecycle: true,
          },
        ],
      };
      const res = viewProjectors.projectTurnsToTranscript([tailTurn], { backend, threadId: `${backend}-t1` });
      const efIdx = res.findIndex(item => item.role === "edited_files");
      const planIdx = res.findIndex(item => item.role === "turn_plan");
      const cmpIdx = res.findIndex(item => item.id === "compact");
      assert.ok(efIdx >= 0 && planIdx > efIdx && cmpIdx > planIdx, `[${backend}] ${status} 状态均须满足 edited_files < turn_plan < compact`);
      if (baselineCompactIndex < 0) baselineCompactIndex = cmpIdx;
      else assert.equal(cmpIdx, baselineCompactIndex, `[${backend}] ${status} 状态压缩行纵向位置须与开始态完全一致（零跳动）`);
    }
  }
});

// LP-0236：搬自旧用例 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:4687-4746（C2-0812）
// 生产实时事件桥 eventsBridge.ts 接收 Antigravity ask_question item/completed 与 turn/completed 按题干双向精准去重
test("[LP-0236] eventsBridge 实时事件流 Antigravity 问答按题干双向精准去重：不误删不同单题、原位替换保序且防反序双气泡", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const threadLiveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  const initialTurn = {
    id: "t1",
    status: "inProgress",
    items: [
      {
        id: "agy-question-reply-1",
        type: "dynamicToolCall",
        source: "antigravity",
        tool: "ask_question",
        status: "completed",
        questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
      },
      { id: "agy-msg-1", type: "agentMessage", text: "收到方案 A" },
      {
        id: "agy-question-reply-2",
        type: "dynamicToolCall",
        source: "antigravity",
        tool: "ask_question",
        status: "completed",
        questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
      },
    ],
  };
  threadLiveStore.getState().ingestTurnsPatch("main", {
    mode: "replace",
    turns: [initialTurn],
    thread: { id: "main", backend: "antigravity", status: { type: "active" } },
  });
  const bridge = createWorkspaceEventsBridge({
    sessionStore: useSessionStore,
    threadLiveStore,
    receiptStore,
    sidebarStore,
  });
  const receiveAskQuestion = (id, question, answer) =>
    bridge.receive({
      method: "item/completed",
      params: {
        threadId: "main",
        turnId: "t1",
        item: {
          id,
          type: "dynamicToolCall",
          source: "antigravity",
          tool: "ask_question",
          status: "completed",
          questionAnswers: [{ question, answer }],
        },
      },
    });
  const itemIds = () => (threadLiveStore.getState().byThreadId.main?.turns.find(t => t.id === "t1")?.items ?? []).map(i => i.id);

  // 1) 第二题原生完成到达：仅原位替换 reply-2，绝不误删同样为 1 题的 reply-1，且保持 reply-1 -> msg-1 -> tc-2 顺序。
  receiveAskQuestion("agy-tool-tc-2", "确认发布？", "立即发布");
  assert.deepEqual(itemIds(), ["agy-question-reply-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 2) 第一题原生完成乱序后到：跨过 msg-1 与 tc-2 原位替换 reply-1，维持气泡在模型回复之前不跳动。
  receiveAskQuestion("agy-tool-tc-1", "选择方案？", "方案 A");
  assert.deepEqual(itemIds(), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 3) 反序竞态：原生 tc-2 已在列表中，迟到的 agy-question-reply-late 被直接忽略不产生双气泡。
  receiveAskQuestion("agy-question-reply-late", "确认发布？", "立即发布");
  assert.deepEqual(itemIds(), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 4) turn/completed 快照同时含同题 fallback 与原生项时，清理同题 fallback 且不误删不同题 fallback。
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId: "main",
      turnId: "t1",
      turn: {
        id: "t1",
        status: "completed",
        items: [
          {
            id: "agy-question-reply-dup",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
          },
          {
            id: "agy-tool-tc-1",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
          },
          {
            id: "agy-question-reply-other",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            questionAnswers: [{ question: "其他题目？", answer: "保留" }],
          },
        ],
      },
    },
  });
  assert.deepEqual(itemIds(), ["agy-tool-tc-1", "agy-question-reply-other"], "turn/completed 须清理同题 fallback 且不误删不同题目");
});

/* ---------- LPK-p0-composer-root-01: LP-0061 / LP-0087 / LP-0405 ---------- */

test("[LP-0061] Claude 队列图片能力按会话判定不借用 Codex，新会话权限保留在本实例草稿，Claude 命令目录与未知压缩不强制排队", async () => {
  // 旧用例映射：
  // 1) scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:2417（C2-0360，6 条断言）
  // 2) scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:4160（C2-0400，6 条断言）
  // 3) scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:7068（C2-0448，7 条断言）
  const server = await getComposerSsrServer();
  const vmMod = await server.ssrLoadModule("/src/workspace/conversation/composerViewModel.ts");
  const auxMod = await server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts");
  const composerRulesMod = await server.ssrLoadModule("/src/protocol/composer/composer-rules.ts");
  const capsMod = await server.ssrLoadModule("/src/protocol/session/capabilities.ts");
  const actionCapsMod = await server.ssrLoadModule("/src/protocol/session/action-capabilities.ts");
  const compactionMod = await server.ssrLoadModule("/src/protocol/conversation/compaction.ts");
  const optStateMod = await server.ssrLoadModule("/src/protocol/composer/options-state.ts");
  const paneRegMod = await server.ssrLoadModule("/src/protocol/core/pane-registry.ts");
  const coreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const promptComposerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  const prevSession = coreStateMod.session;
  const prevMainPane = paneRegMod.getMainConversationPane();
  const prevModelsScope = optStateMod.modelsScope;
  const prevModelDefaults = optStateMod.modelDefaults;

  try {
    // 1) C2-0360：Claude 队列编辑使用会话图片能力，桌面离线不禁用保存且不借用其他会话能力
    const claudeId = "claude-01234567-89ab-4cde-8fab-0123456789ab";
    const claudeThread = { id: claudeId, backend: "claude", capabilities: { queuedImageEditing: true, queueEditRecovery: true } };
    paneRegMod.registerMainConversationPane({
      id: "main-lp0061-c2-0360",
      mode: "main",
      primaryMain: true,
      visible: true,
      disposed: false,
      get threadId() {
        return claudeId;
      },
      state: { selectedId: claudeId, threadId: claudeId, thread: claudeThread, creating: false, turns: new Map() },
    });
    coreStateMod.setSession({ device: { id: "dev-lp0061" }, capabilities: { queuedImageEditing: false, queueEditRecovery: false } });

    const baseCaps = {
      readOnly: false,
      canSend: true,
      canApprove: true,
      canEditMessages: true,
      canManageAttachments: true,
      canSwitchModel: true,
      canSwitchReasoningEffort: true,
      canSwitchPermissionMode: true,
      canUseGoalAndSchedule: true,
      canQuote: true,
    };
    const supportedView = vmMod.buildPromptComposerRuntimeView(
      {
        backend: "claude",
        capabilities: baseCaps,
        text: "编辑队列图片",
        onTextChange: () => {},
        creating: false,
        editingQueued: true,
        editingQueuedRecord: { state: "editing", imageEditing: true },
        attachments: [{ id: "att-1", kind: "image", name: "new.png" }],
      },
      {
        selectedThreadId: claudeId,
        sessionCapabilities: { queuedImageEditing: false, queueEditRecovery: false },
        threadMeta: claudeThread,
        hasSubmittableContent: true,
      },
    );
    assert.notEqual(supportedView.viewModel.blockedBy, "images-unsupported");
    assert.equal(supportedView.viewModel.attachmentNoteHidden, true);
    assert.equal(capsMod.queueCapability("queueEditRecovery"), true);
    assert.equal(capsMod.queueCapability("queueEditRecovery", "claude-11111111-1111-4111-8111-111111111111"), false);

    claudeThread.capabilities.queuedImageEditing = false;
    coreStateMod.setSession({ device: { id: "dev-lp0061" }, capabilities: { queuedImageEditing: true, queueEditRecovery: false } });
    const blockedView = vmMod.buildPromptComposerRuntimeView(
      {
        backend: "claude",
        capabilities: baseCaps,
        text: "编辑队列图片",
        onTextChange: () => {},
        creating: false,
        editingQueued: true,
        editingQueuedRecord: { state: "editing", imageEditing: true },
        attachments: [{ id: "att-1", kind: "image", name: "new.png" }],
      },
      {
        selectedThreadId: claudeId,
        sessionCapabilities: { queuedImageEditing: true, queueEditRecovery: false },
        threadMeta: claudeThread,
        hasSubmittableContent: true,
      },
    );
    assert.equal(blockedView.viewModel.blockedBy, "images-unsupported", "Codex 的能力不能冒充 Claude 支持");
    assert.match(blockedView.viewModel.attachmentNoteText, /尚不支持编辑队列图片/);
    const blockedSendControls = promptComposerMod.resolvePromptComposerSendControls({
      isDisabled: false,
      isPromptDisabled: false,
      sending: false,
      showStopButton: false,
      hasSubmittableContent: true,
      editingQueued: true,
      blockedBy: blockedView.viewModel.blockedBy,
      unsupportedImages: blockedView.viewModel.unsupportedImages,
    });
    assert.equal(blockedSendControls.sendDisabled, true, "不支持编辑队列图片时必须禁用发送保存按钮");
    assert.equal(blockedSendControls.blockedBy, "images-unsupported");

    // 2) C2-0400：新会话权限保留在本实例草稿中，执行与已有队列均允许保存后续权限
    const draftPermissionChoices = new Map();
    const permissionRequests = [];
    assert.equal(typeof auxMod.resolveDraftPermissionChoiceKey, "function", "useWorkspaceRootAux 须导出按实例隔离的权限草稿键函数");
    const newInstKey = auxMod.resolveDraftPermissionChoiceKey({ scope: "dev-lp0061", backend: "codex", instanceId: "fixture" });
    const otherInstKey = auxMod.resolveDraftPermissionChoiceKey({ scope: "dev-lp0061", backend: "codex", instanceId: "other" });
    assert.notEqual(newInstKey, otherInstKey, "不同实例的新建权限草稿必须独立存储不互相覆盖");
    const initialMode = auxMod.resolveNewChatPermissionMode("codex", false, null, undefined, null, [], "");
    assert.equal(initialMode, "configured");
    const permCtrl = auxMod.createPermissionModeController({
      getContext: () => ({
        authScope: "dev-lp0061",
        backend: "codex",
        instanceId: "fixture",
        creating: true,
        threadId: null,
        currentMode: initialMode,
      }),
      persistNewChatDraftPermission: patch => {
        draftPermissionChoices.set(newInstKey, patch.permissionMode);
      },
      rememberNewChat: () => {},
      setThreadPermissionMode: async (...args) => {
        permissionRequests.push(args);
        return { appliesTo: "next_turn" };
      },
      onConfirmedThreadPermission: () => {},
      showNotice: () => {},
    });
    await permCtrl.change("guardian-approvals");
    assert.equal(draftPermissionChoices.get(newInstKey), "guardian-approvals");
    assert.equal(permissionRequests.length, 0, "新建草稿选择不能提前写入全局配置或原生会话");

    const activePermProps = promptComposerMod.resolvePromptComposerPermissionSelectProps(
      {
        backend: "codex",
        capabilities: baseCaps,
        creating: false,
        confirmedRunning: true,
        connected: true,
        pendingReceipts: [{ id: "rec-failed", kind: "failed_recovery", text: "失败恢复横幅", status: "failed" }],
        text: "",
        onTextChange: () => {},
      },
      {
        selectedThreadId: "thread-perm-1",
        threadMeta: { id: "thread-perm-1", queuedMessages: [] },
        isDisabled: false,
        sending: false,
        permissionsSaving: false,
      },
    );
    assert.equal(
      composerRulesMod.resolveComposerPermissionControlState({ backend: "codex", ...activePermProps, buttonLabel: "权限", supportedCount: 4 }).disabled,
      false,
      "已有会话执行中且仅存在 failed_recovery 横幅时仍允许操作权限",
    );
    const queuedPermProps = promptComposerMod.resolvePromptComposerPermissionSelectProps(
      {
        backend: "codex",
        capabilities: baseCaps,
        creating: false,
        confirmedRunning: false,
        connected: true,
        pendingReceipts: [],
        text: "",
        onTextChange: () => {},
      },
      {
        selectedThreadId: "thread-perm-1",
        threadMeta: { id: "thread-perm-1", queuedMessages: [{ id: "awaiting" }] },
        isDisabled: false,
        sending: false,
        permissionsSaving: false,
      },
    );
    assert.equal(
      composerRulesMod.resolveComposerPermissionControlState({ backend: "codex", ...queuedPermProps, buttonLabel: "权限", supportedCount: 4 }).disabled,
      false,
      "已有会话存在队列消息时仍允许操作权限",
    );
    const pendingPermProps = promptComposerMod.resolvePromptComposerPermissionSelectProps(
      {
        backend: "codex",
        capabilities: baseCaps,
        creating: false,
        confirmedRunning: false,
        connected: true,
        pendingReceipts: [{ id: "rcpt-1", kind: "pending_send", text: "待核对", status: "unknown" }],
        text: "",
        onTextChange: () => {},
      },
      {
        selectedThreadId: "thread-perm-1",
        threadMeta: { id: "thread-perm-1", queuedMessages: [] },
        isDisabled: false,
        sending: false,
        permissionsSaving: false,
      },
    );
    assert.equal(
      composerRulesMod.resolveComposerPermissionControlState({ backend: "codex", ...pendingPermProps, buttonLabel: "权限", supportedCount: 4 }).disabled,
      true,
      "存在待确认回执（unknown）时必须禁用权限选择",
    );

    // 3) C2-0448：Claude 原生命令能力按实例目录读取，压缩回执未知也不强制排队普通消息
    const claudeCmdThread = {
      id: "claude-fixture",
      backend: "claude",
      instanceId: "claude:wsl:test",
      capabilities: { goalComposer: true, compact: true, queue: true },
      compaction: { state: "unknown" },
    };
    paneRegMod.registerMainConversationPane({
      id: "main-claude-cmd-lp0061",
      mode: "main",
      primaryMain: true,
      visible: true,
      disposed: false,
      get threadId() {
        return "claude-fixture";
      },
      state: { selectedId: "claude-fixture", threadId: "claude-fixture", thread: claudeCmdThread, creating: false, turns: new Map() },
    });
    optStateMod.setModelsScope("claude:wsl:test");
    optStateMod.setModelDefaults({ nativeCapabilities: { goal: true, compact: false } });

    assert.equal(actionCapsMod.claudeCommandSupported("goal"), true);
    assert.equal(actionCapsMod.claudeCommandSupported("compact"), false, "新目录明确不支持时不借用历史能力");
    // 生产链路：WorkspaceRootApp.resolveThreadCompactionControlState 对 Claude 须遵循实例目录判定 canCompact，且压缩回执 unknown 不判为 compacting=true
    const unknownClaudeCompaction = rootMod.resolveThreadCompactionControlState({
      capabilities: { compact: true },
      thread: claudeCmdThread,
      compaction: { state: "unknown", receiptId: "r-unk" },
      activeBackend: "claude",
      instanceId: "claude:wsl:test",
      creating: false,
      selectedThreadId: "claude-fixture",
      readOnly: false,
      activeConnected: true,
      isRunning: false,
      sendingOrBusy: false,
      hasPendingReceipts: false,
      editingMessage: false,
      editingQueued: false,
    });
    assert.equal(unknownClaudeCompaction.canCompact, false, "WorkspaceRootApp 须按当前 Claude 实例目录禁用/隐藏不支持的 compact 入口");
    assert.equal(unknownClaudeCompaction.compacting, false, "压缩回执 unknown 不得误判为 compacting=true 进行中");
    assert.equal(unknownClaudeCompaction.compactionState?.state, "unknown", "unknown 恢复横幅状态须继续保留");
    assert.equal(unknownClaudeCompaction.compactionDisabled, true, "unknown 压缩锁定态仍禁止重复触发 /compact");
    const rootSrc0061 = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.doesNotMatch(
      rootSrc0061,
      /compacting:\s*compactionLocked,\s*\n\s*compactionState,/,
      "LP-0061：WorkspaceRootApp 传给 ConversationPane 的 compacting 必须使用 compactionInProgress 而非 compactionLocked，避免 unknown 态误报压缩中",
    );

    const ackPendingClaudeCompaction = rootMod.resolveThreadCompactionControlState({
      capabilities: { compact: true },
      thread: claudeCmdThread,
      compaction: { state: "pending", acknowledged: true },
      activeBackend: "claude",
      instanceId: "claude:wsl:test",
      creating: false,
      selectedThreadId: "claude-fixture",
      readOnly: false,
      activeConnected: true,
      isRunning: false,
      sendingOrBusy: false,
      hasPendingReceipts: false,
      editingMessage: false,
      editingQueued: false,
    });
    assert.equal(ackPendingClaudeCompaction.compacting, false, "Claude pending+acknowledged 不算压缩进行中");

    const runningClaudeCompaction = rootMod.resolveThreadCompactionControlState({
      capabilities: { compact: true },
      thread: claudeCmdThread,
      compaction: { state: "running" },
      activeBackend: "claude",
      instanceId: "claude:wsl:test",
      creating: false,
      selectedThreadId: "claude-fixture",
      readOnly: false,
      activeConnected: true,
      isRunning: false,
      sendingOrBusy: false,
      hasPendingReceipts: false,
      editingMessage: false,
      editingQueued: false,
    });
    assert.equal(runningClaudeCompaction.compacting, true, "Claude state=running 必须识别为压缩进行中");

    optStateMod.setModelsScope("codex");
    assert.equal(actionCapsMod.claudeCommandSupported("compact"), true, "其他实例目录不能覆盖此会话");
    assert.equal(compactionMod.compactionQueueSendReason(), "");
    assert.equal(compactionMod.compactionInProgress({ state: "pending", acknowledged: true }), false);
    assert.equal(compactionMod.compactionInProgress({ state: "running" }), true);
    claudeCmdThread.capabilities.queue = false;
    assert.equal(actionCapsMod.claudeCommandSupported("goal"), false, "旧 print 会话不能借用目录能力开放控制入口");

    const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(
      rootSrc,
      /claudeCommandSupported\("goal",\s*\{[^}]*creating[^}]*instanceId/,
      "WorkspaceRootApp 调用 claudeCommandSupported('goal') 时必须透传 creating 与 instanceId",
    );
  } finally {
    coreStateMod.setSession(prevSession);
    paneRegMod.registerMainConversationPane(prevMainPane);
    optStateMod.setModelsScope(prevModelsScope);
    optStateMod.setModelDefaults(prevModelDefaults);
  }
});

test("[LP-0087] 发送失败恢复草稿不插正文、IME 保留、活跃空输入停止、/goal 禁目标原发与已有目标阻断、切走不污染草稿", async () => {
  // 旧用例映射（scripts/conversation-pane-parity-composer.test.mjs）：
  // C2-0038 Suite6-failure (:139) / C2-0039 Suite6-ime (:151) / C2-0040 Suite6-stop (:164)
  // C2-0043 Suite6-no-goal (:246) / C2-0044 Suite6-active-goal (:276) / C2-0045 Suite6-switch (:324)
  const server = await getComposerSsrServer();
  const vmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts");
  const promptComposerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const handlersMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts");

  const baseCaps = {
    readOnly: false,
    canSend: true,
    canApprove: true,
    canEditMessages: true,
    canManageAttachments: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canUseGoalAndSchedule: true,
    canQuote: true,
  };

  // 1) Suite6-failure：发送被服务端 400 拒绝后退出发送中，恢复草稿且不插正文
  const failFx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/send") {
        throw Object.assign(new Error("模拟上游发送失败"), { status: 400, code: 400 });
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  failFx.liveStore.getState().putLiveSnapshot("codex-s6", {
    turns: [],
    thread: { id: "codex-s6", backend: "codex", capabilities: { goalComposer: true, queue: true } },
  });
  const failOutcome = await failFx.composer.submitMessage({
    creating: false,
    threadId: "codex-s6",
    backend: "codex",
    draft: { text: "失败待恢复草稿文本" },
  });
  assert.equal(failOutcome.status, "failed");
  assert.equal(failFx.receiptStore.getState().owners.main?.activities.sending, false, "发送被拒后必须退出发送中状态");
  assert.equal(failFx.receiptStore.getState().owners.main?.activities.busy, false, "发送被拒后 busy 必须归零");
  assert.deepEqual(failFx.receiptStore.getState().owners.main?.confirmedMessages ?? [], [], "发送失败绝不得把消息写入正文");
  assert.equal(typeof rootMod.reconcileSubmitOutcomeDraftUpdate, "function", "WorkspaceRootApp 须导出提交后草稿收敛纯函数");
  const sentTarget = { creating: false, threadId: "codex-s6", authEpoch: 1, authScope: "s1", projectId: null, backend: "codex", instanceId: "codex:local" };
  const afterFailDraft = rootMod.reconcileSubmitOutcomeDraftUpdate({
    sentTarget,
    currentTarget: sentTarget,
    outcome: failOutcome,
    currentDraft: { text: "", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
    submittedDraft: {
      text: "失败待恢复草稿文本",
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    },
  });
  assert.equal(afterFailDraft.action, "restore");
  assert.equal(afterFailDraft.draft.text, "失败待恢复草稿文本", "[R2-BUG04/11] 同线程失败后必须恢复原草稿文本");

  // 2) Suite6-ime：IME 组词期间 Enter 不提交且不拦截输入法，组词结束保留完整文本 `"初始词中文"`
  let imeSubmitCount = 0;
  let imePrevented = false;
  const composingHandled = handlersMod.handleNonMenuComposerKeyDown(
    {
      key: "Enter",
      isComposing: true,
      keyCode: 229,
      preventDefault: () => {
        imePrevented = true;
      },
    },
    "textarea",
    {
      text: "初始词中文",
      editingQueued: false,
      queuedEditBaseline: null,
      sendShortcut: "enter",
      touchOnly: false,
      isAppleTouch: false,
      hasActivePopup: false,
      onSubmit: () => {
        imeSubmitCount += 1;
      },
    },
  );
  assert.equal(composingHandled, false, "[R3-BUG5] IME 组词中 Enter 必须放行给输入法不拦截");
  assert.equal(imePrevented, false);
  assert.equal(imeSubmitCount, 0, "[R3-BUG5] IME 组词中 Enter 不得误提交");
  let committedText = "";
  const afterImeHandled = handlersMod.handleNonMenuComposerKeyDown(
    {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {},
    },
    "textarea",
    {
      text: "初始词中文",
      editingQueued: false,
      queuedEditBaseline: null,
      sendShortcut: "enter",
      touchOnly: false,
      isAppleTouch: false,
      hasActivePopup: false,
      onSubmit: () => {
        committedText = "初始词中文";
      },
    },
  );
  assert.equal(afterImeHandled, true);
  assert.equal(committedText, "初始词中文", "[R3-BUG5] IME 结束必须完整保留规范文本");

  // 3) Suite6-stop：活跃态空输入切换为停止按钮且点击触发 /api/action/stop
  const stopView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: () => {},
      creating: false,
      confirmedRunning: true,
    },
    {
      selectedThreadId: "codex-s6",
      sessionCapabilities: { sessionSendMode: true },
      threadMeta: { id: "codex-s6", backend: "codex" },
      hasSubmittableContent: false,
    },
  );
  assert.equal(stopView.primaryAction, "stop");
  assert.match(stopView.viewModel.sendAriaLabel, /停止/);
  const stopControls = promptComposerMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: stopView.showStopButton,
    hasSubmittableContent: false,
    blockedBy: stopView.viewModel.blockedBy,
  });
  assert.equal(stopControls.sendDisabled, false, "[R3-BUG1] 活跃态空输入停止按钮必须可点击");
  let stopCalls = 0;
  const stopFx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/stop" || reqPath === "/api/action/interrupt") {
        stopCalls += 1;
        return { state: "completed", result: { ok: true } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  const stopped = await stopFx.composer.stopGeneration("main", "codex-s6", { backend: "codex" });
  assert.equal(stopped, true);
  assert.equal(stopCalls, 1, "[R3-BUG1] 活跃态空输入点击停止必须触发中断接口");

  // 4) Suite6-no-goal：不支持目标的线程将 /goal 按原文发送（不剥离前缀，不调 /api/action/setGoal）
  const noGoalFx = await createSendAuxTestFixture({
    callImpl: async () => ({ state: "completed", result: { ok: true, threadId: "nogoal-s6", deliveryState: "accepted" } }),
  });
  noGoalFx.liveStore.getState().putLiveSnapshot("nogoal-s6", {
    turns: [],
    thread: { id: "nogoal-s6", backend: "codex", capabilities: { goalComposer: false, queue: true } },
  });
  const noGoalOutcome = await noGoalFx.composer.submitMessage({
    creating: false,
    threadId: "nogoal-s6",
    backend: "codex",
    capabilities: { goalComposer: true },
    draft: { text: "/goal 目标校验", goalMode: false },
  });
  assert.equal(noGoalOutcome.status, "completed");
  const noGoalSendCalls = noGoalFx.calls.filter(c => c.reqPath === "/api/action/send");
  const noGoalSetGoalCalls = noGoalFx.calls.filter(c => c.reqPath === "/api/action/setGoal");
  assert.equal(noGoalSendCalls.length, 1, "[R3-BUG7] 禁目标线程应按普通消息完整发送");
  assert.equal(noGoalSendCalls[0].payload.prompt, "/goal 目标校验", "[R3-BUG7] 禁目标线程不得静默剥离 /goal 前缀");
  assert.deepEqual(noGoalSetGoalCalls, [], "[R3-BUG7] 禁目标线程不得调用 /api/action/setGoal");

  // 5) Suite6-active-goal：已有目标时保留 /goal 输入并阻止重复提交，清除目标后恢复 /goal 提交
  const activeGoalThread = {
    id: "goal-s6",
    backend: "codex",
    capabilities: { goalComposer: true, queue: true },
    goal: { objective: "进行中目标", status: "active" },
  };
  const blockedGoalView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "/goal 目标校验",
      onTextChange: () => {},
      creating: false,
      goalMode: false,
      goalDisabledReason: "当前会话已有未完成的目标，请先完成或取消当前目标。",
    },
    {
      selectedThreadId: "goal-s6",
      sessionCapabilities: { goalComposer: true },
      threadMeta: activeGoalThread,
      hasSubmittableContent: true,
    },
  );
  assert.equal(blockedGoalView.viewModel.goalMode, true, "[R3-BUG7] 已有目标时输入 /goal 仍须识别为目标模式以便阻断，不得误当普通消息");
  assert.equal(blockedGoalView.viewModel.blockedBy, "goal", "[R3-BUG7] 已有目标时 /goal 输入必须进入 goal 阻断态");

  const activeGoalFx = await createSendAuxTestFixture({
    callImpl: async () => ({ state: "completed", result: { ok: true, threadId: "goal-s6" } }),
  });
  activeGoalFx.liveStore.getState().putLiveSnapshot("goal-s6", { turns: [], thread: activeGoalThread });
  const blockedDraft = { text: "/goal 目标校验", goalMode: false };
  const blockedGoalOutcome = await activeGoalFx.composer.submitMessage({
    creating: false,
    threadId: "goal-s6",
    backend: "codex",
    capabilities: { goalComposer: true },
    draft: blockedDraft,
  });
  assert.equal(blockedGoalOutcome.status, "cancelled", "[R3-BUG7] 已有未完成目标时必须阻止 /goal 重复提交");
  assert.match(blockedGoalOutcome.error || activeGoalFx.notices.at(-1)?.message || "", /目标/);
  assert.equal(blockedDraft.text, "/goal 目标校验", "[R3-BUG7] /goal 被阻断时不得静默剥离 /goal 前缀");
  assert.equal(activeGoalFx.calls.filter(c => c.reqPath === "/api/action/send").length, 0, "[R3-BUG7] /goal 被阻断时不得调用 /api/action/send");
  assert.deepEqual(
    activeGoalFx.calls.filter(c => c.reqPath === "/api/action/send" || c.reqPath === "/api/action/setGoal"),
    [],
    "[R3-BUG7] /goal 被阻断时不得产生 /api/action/send 或 /api/action/setGoal 请求",
  );

  // 目标清除（thread/goal/cleared）后，手打 /goal 前缀应剥离前缀并走 /api/action/setGoal
  activeGoalFx.liveStore.getState().putLiveSnapshot("goal-s6", {
    turns: [],
    thread: { ...activeGoalThread, goal: null },
  });
  const allowedGoalOutcome = await activeGoalFx.composer.submitMessage({
    creating: false,
    threadId: "goal-s6",
    backend: "codex",
    capabilities: { goalComposer: true },
    draft: { text: "/goal 目标校验", goalMode: false },
  });
  assert.equal(allowedGoalOutcome.status, "completed");
  const setGoalCalls = activeGoalFx.calls.filter(c => c.reqPath === "/api/action/setGoal");
  assert.equal(setGoalCalls.length, 1, "目标清除后手打 /goal 应调用 /api/action/setGoal");
  assert.equal(setGoalCalls[0].payload.prompt, "目标校验", "正常提交目标时须剥离 /goal 前缀");

  // 6) Suite6-switch：切走后旧请求失败或成功绝不覆写/清空当前线程草稿
  const gate = createDeferredBox();
  const started = createDeferredBox();
  const switchFx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/send") {
        started.resolve();
        await gate.promise;
        throw Object.assign(new Error("切走后失败"), { status: 400, code: 400 });
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  switchFx.liveStore.getState().putLiveSnapshot("codex-s6", {
    turns: [],
    thread: { id: "codex-s6", backend: "codex" },
  });
  const pendingSend = switchFx.composer.submitMessage({
    creating: false,
    threadId: "codex-s6",
    backend: "codex",
    draft: { text: "旧线程失败草稿" },
  });
  await started.promise;
  // 切到父会话并在父会话输入框写入内容
  const parentTarget = { ...sentTarget, threadId: "parent-s6" };
  const parentDraft = {
    text: "父会话当前输入",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };
  gate.resolve();
  const switchOutcome = await pendingSend;
  assert.equal(switchOutcome.status, "failed");
  assert.equal(switchFx.receiptStore.getState().owners.main?.activities.busy, false);
  assert.equal(switchFx.receiptStore.getState().owners.main?.activities.sending, false);
  const afterSwitchFail = rootMod.reconcileSubmitOutcomeDraftUpdate({
    sentTarget,
    currentTarget: parentTarget,
    outcome: switchOutcome,
    currentDraft: parentDraft,
    submittedDraft: { ...parentDraft, text: "旧线程失败草稿" },
  });
  assert.equal(afterSwitchFail.action, "keep", "[R3-BUG8] 旧线程失败恢复绝不得污染当前线程输入框");
  assert.equal(afterSwitchFail.draft.text, "父会话当前输入");
  const afterSwitchComplete = rootMod.reconcileSubmitOutcomeDraftUpdate({
    sentTarget,
    currentTarget: parentTarget,
    outcome: { status: "completed" },
    currentDraft: parentDraft,
    submittedDraft: { ...parentDraft, text: "旧线程成功草稿" },
  });
  assert.equal(afterSwitchComplete.action, "keep", "旧线程成功返回绝不得清空切换后新线程草稿");
  assert.equal(afterSwitchComplete.draft.text, "父会话当前输入");
});

test("[LP-0405] 主/侧边输入区与消息操作统一经 core/action-guards.js 集中门禁判定（排除 W1 定时发送）", async () => {
  // 旧位置：assets/harness/core/action-guards.js:935-1010 (C8-0013，C8-0014 属 W1 不恢复)
  const server = await getComposerSsrServer();
  const vmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts");
  const promptComposerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  const dockStageMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");

  const baseCaps = {
    readOnly: false,
    canSend: true,
    canApprove: true,
    canEditMessages: true,
    canManageAttachments: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canUseGoalAndSchedule: true,
    canQuote: true,
  };

  // 1) evaluateComposerThreadActionGuards 必须完整透出 core/action-guards.js::evaluateComposerGuards 的 7 项核心门禁（含 stop 与 startGoal）
  const guardsEval = vmMod.evaluateComposerThreadActionGuards({
    connected: true,
    creating: false,
    hasThread: true,
    backend: "codex",
    hasDraft: true,
    running: true,
    quotaLimited: true,
    hasQueuedMessages: true,
    hasUnfinishedGoal: true,
    supportsGoal: true,
    supportsEdit: true,
    supportsFork: true,
    isLastUserMessageEditable: true,
    hasForkTarget: true,
  });
  assert.equal(guardsEval.send.allowed, false, "额度受限+排队消息复合边界必须经 canSendMessage 拒绝即时发送");
  assert.equal(guardsEval.send.code, "quota_limited");
  assert.equal(guardsEval.queue.allowed, true, "额度受限且支持队列时经 canQueueMessage 仍允许入队等待恢复");
  assert.equal(guardsEval.stop?.allowed, true, "额度受限运行中仍必须经 canStopTurn 允许停止");
  assert.equal(guardsEval.startGoal?.allowed, false, "存在未完成目标时必须经 canStartGoal 拦截目标");
  assert.equal(guardsEval.editLastMessage.allowed, false, "运行中必须经 canEditLastMessage 拦截编辑末条消息");
  assert.equal(guardsEval.forkOrRewind.allowed, false, "运行中必须经 canForkOrRewind 拦截分支/回溯");

  // 2) deriveComposerSnapshot / buildPromptComposerRuntimeView 经 resolveComposerBlockedState 裁决复合边界（不再手写漏判）
  const editConflictView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "发送文本",
      onTextChange: () => {},
      creating: false,
      editingMessage: true,
    },
    { selectedThreadId: "t-guard-1", sessionCapabilities: {}, threadMeta: { id: "t-guard-1" }, hasSubmittableContent: true },
  );
  assert.equal(editConflictView.viewModel.blockedBy, "message-edit", "消息编辑态冲突必须由 resolveComposerBlockedState 裁决为 message-edit");

  const permSavingView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "发送文本",
      onTextChange: () => {},
      creating: false,
      permissionsSaving: true,
    },
    { selectedThreadId: "t-guard-1", sessionCapabilities: {}, threadMeta: { id: "t-guard-1" }, hasSubmittableContent: true },
  );
  assert.equal(permSavingView.viewModel.blockedBy, "permissions-saving", "permissionsSaving 必须由 resolveComposerBlockedState 裁决为 permissions-saving");

  const fastSavingView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "发送文本",
      onTextChange: () => {},
      creating: false,
      fastSaving: true,
    },
    { selectedThreadId: "t-guard-1", sessionCapabilities: {}, threadMeta: { id: "t-guard-1" }, hasSubmittableContent: true },
  );
  assert.equal(fastSavingView.viewModel.blockedBy, "fast-saving", "fastSaving 必须由 resolveComposerBlockedState 裁决为 fast-saving");

  const filesUnsupportedView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: baseCaps,
      text: "带文件",
      onTextChange: () => {},
      creating: false,
      attachments: [{ id: "f-1", kind: "file", name: "a.txt" }],
    },
    { selectedThreadId: "t-guard-1", sessionCapabilities: { localFileInput: false }, threadMeta: { id: "t-guard-1" }, hasSubmittableContent: true },
  );
  assert.equal(filesUnsupportedView.viewModel.blockedBy, "files-unsupported");

  // 3) PromptComposer.resolvePromptComposerSendControls 与 evaluatePromptComposerPreSubmitGuard 接入集中门禁
  const editMsgControls = promptComposerMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: false,
    hasSubmittableContent: true,
    editingMessage: true,
  });
  assert.equal(editMsgControls.sendDisabled, true, "editingMessage=true 必须禁用发送按钮");
  assert.equal(editMsgControls.blockedBy, "message-edit");

  const editMsgPreGuard = promptComposerMod.evaluatePromptComposerPreSubmitGuard({
    backend: "codex",
    text: "hello",
    editingMessage: true,
    hasSubmittableContent: true,
  });
  assert.equal(editMsgPreGuard.allowed, false, "前置提交门禁必须经集中门禁拦截 editingMessage");

  // 4) ConversationDockStage 导出集中门禁辅助且向 PromptComposer 透传权限保存/编辑态/额度受限状态
  assert.equal(typeof dockStageMod.resolveDockStageActionGuards, "function", "ConversationDockStage 须导出集中式 action-guards 裁决辅助");
  const dockGuards = dockStageMod.resolveDockStageActionGuards({
    pane: { paneId: "main-pane", paneKind: "main", threadId: "t-dock-1", backend: "codex", capabilities: baseCaps },
    connected: true,
    deleting: false,
    creating: false,
    confirmedRunning: true,
    compacting: false,
    sending: false,
    editingMessage: false,
    editingQueued: false,
    permissionsSaving: true,
    fastSaving: false,
    quotaLimited: true,
  });
  assert.equal(dockGuards.send.allowed, false);
  assert.equal(dockGuards.stop.allowed, true);

  // 5) composerController.stopGeneration 经 canStopTurn 集中拦截只读/删除锁/离线/编辑态冲突，WorkspaceRootApp 透传 permissionsSaving
  const stopFx = await createSendAuxTestFixture({
    callImpl: async () => ({ state: "completed", result: { ok: true } }),
  });
  assert.equal(
    await stopFx.composer.stopGeneration("main", "t-stop-1", { backend: "codex", deleting: true }),
    false,
    "deleting=true 必须经 canStopTurn 拦截停止",
  );
  assert.equal(
    await stopFx.composer.stopGeneration("main", "t-stop-1", { backend: "codex", editingMessage: true }),
    false,
    "editingMessage=true 必须经 canStopTurn 拦截停止",
  );
  assert.equal(stopFx.calls.length, 0);

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /permissionsSaving:\s*aux\.permissionSaving/, "WorkspaceRootApp 必须透传 aux.permissionSaving 至发前门禁与输入区");
});

/* ---------- LPK-p0-root-queue-perm-01: LP-0070 / LP-0177 / LP-0253 ---------- */

// 对齐旧用例 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:3510（C2-0896）
test("[LP-0070] 会话切换在最终草稿恢复后请求末尾定位，同一会话刷新不新增请求（含新建焦点策略）", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.orchestrateSessionSwitchPromptFocus, "function", "WorkspaceRootApp 必须导出 orchestrateSessionSwitchPromptFocus");

  const requests = [];
  let promptValue = "";
  await rootMod.orchestrateSessionSwitchPromptFocus({
    switchedThread: true,
    force: false,
    isCreating: false,
    restoreDraft: () => {
      promptValue = "C 的原有草稿";
    },
    restoreQueuedEdit: () => {
      promptValue = "排队编辑的最新内容";
    },
    requestPromptEndFocus: () => {
      requests.push(promptValue);
    },
  });
  assert.deepEqual(requests, ["排队编辑的最新内容"], "必须在普通草稿被排队编辑接替后取最终内容");

  await rootMod.orchestrateSessionSwitchPromptFocus({
    switchedThread: false,
    force: true,
    isCreating: false,
    restoreDraft: () => {
      promptValue = "同会话强制补读不应触发新定位";
    },
    restoreQueuedEdit: () => {},
    requestPromptEndFocus: () => {
      requests.push(promptValue);
    },
  });
  assert.equal(requests.length, 1, "强制补读当前会话也不能重置光标");

  for (const scenario of [
    { focus: true, allowFocus: true, expectedCalls: 1 },
    { focus: true, allowFocus: false, expectedCalls: 0 },
    { focus: false, allowFocus: true, expectedCalls: 0 },
  ]) {
    const focusCalls = [];
    await rootMod.orchestrateSessionSwitchPromptFocus({
      switchedThread: true,
      force: false,
      isCreating: true,
      focus: scenario.focus,
      canTakeFocus: () => scenario.allowFocus,
      focusNewChatEnd: opts => focusCalls.push(opts),
    });
    assert.equal(
      focusCalls.length,
      scenario.expectedCalls,
      `startNewChat({ focus: ${scenario.focus}, allowFocus: ${scenario.allowFocus} }) 焦点调用次数应准确匹配`,
    );
    if (scenario.expectedCalls === 1) {
      assert.deepEqual(focusCalls[0], { allowEmpty: true });
    }
  }

  const lifecycleSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/usePromptComposerLifecycle.tsx"), "utf8");
  assert.match(lifecycleSrc, /notifyPromptEndFocusSync/, "usePromptComposerLifecycle 在 setDoc 同步最终草稿后须通知末尾定位同步");

  // fix4 G1-B：loadDraft() 返回的持久化元数据 key/scope/updatedAtMs 必须剥离，绝不得经 ...draft 泄漏为 ConversationPane 的 React key 导致整页卸载丢焦点
  const composerModelMod = await server.ssrLoadModule("/src/workspace/conversation/composerModel.ts");
  assert.equal(typeof composerModelMod.stripPersistedDraftMeta, "function", "composerModel 必须导出 stripPersistedDraftMeta");
  const cleanDraft = composerModelMod.stripPersistedDraftMeta({
    key: "lpv-t70-a",
    scope: "scope-1",
    updatedAtMs: 12345,
    text: "LPV70_DRAFT_A",
    skills: [],
    fileMentions: [],
    attachments: [],
    quotes: [],
    inlineQuotes: [],
    goalMode: false,
  });
  assert.equal("key" in cleanDraft, false, "剥离后的草稿不得包含持久化元数据 key");
  assert.equal("scope" in cleanDraft, false, "剥离后的草稿不得包含持久化元数据 scope");
  assert.equal("updatedAtMs" in cleanDraft, false, "剥离后的草稿不得包含持久化元数据 updatedAtMs");
  assert.equal(cleanDraft.text, "LPV70_DRAFT_A");
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.doesNotMatch(
    rootSrc,
    /\n\s*\.\.\.draft,\s*\n\s*goalMode:/,
    "WorkspaceRootApp 禁止将 ...draft 裸展开进 conversation props（防止 draft.key 覆盖 React key）",
  );
});

// 对齐旧用例 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:4821（C2-0912）
test("[LP-0070] Claude 压缩已受理后不按等待时长提示，真实未知仍可重新读取", async () => {
  const transcriptMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/transcriptFeaturesModel.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  let now = 1_000_000;
  let reloads = 0;
  const notices = [];
  const compaction = { state: "pending", receiptId: "receipt", acknowledged: true, time: now };
  const thread = {
    id: "claude-fixture",
    backend: "claude",
    status: { type: "idle" },
    requests: [],
    nativeCommands: [{ name: "compact", state: "pending" }],
  };
  const evalBanner = ({ isClaude = true, nativeCommands = thread.nativeCommands } = {}) =>
    transcriptMod.resolveCompactionBannerState(compaction, {
      showInProgressBanner: false,
      enforcePendingFeedbackReady: true,
      isClaude,
      nativeCommands,
      pendingFeedbackReady: state => now - Number(state?.time || 0) >= 15_000,
    });

  assert.equal(evalBanner().visible, false, "刚受理时静默");
  now += 300_000;
  // 反证对照：非 Claude 未确认 pending 超过 15s 必须立即弹出恢复横幅，证明 pendingFeedbackReady 真实生效
  const nonClaudePending = evalBanner({ isClaude: false, nativeCommands: [] });
  assert.equal(nonClaudePending.visible, false, "已 acknowledged 的普通 pending 不因超时误弹");
  compaction.acknowledged = false;
  assert.equal(evalBanner({ isClaude: false, nativeCommands: [] }).visible, true, "未确认且超时 300s 的非 Claude pending 必须提示");
  // Claude 有 pending compact 原生命令时，即使等待 300s 仍保持静默
  assert.equal(evalBanner({ isClaude: true }).visible, false, "Claude 空闲五分钟仍未开始也不表示结果未知");
  compaction.acknowledged = true;
  thread.status = { type: "active" };
  assert.equal(evalBanner().visible, false, "执行中排队不提示");
  thread.status = { type: "idle" };
  thread.requests = [{ method: "remote/nativeDialog" }];
  assert.equal(evalBanner().visible, false, "原生弹窗请求中仍保持静默");

  compaction.state = "unknown";
  const banner = evalBanner();
  assert.equal(banner.visible, true, "真实未知时显示恢复横幅");
  assert.equal(banner.showReload, true, "真实未知时提供重新读取按钮");

  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore({ initialAuthEpoch: 1 });
  const sidebarStore = storesMod.createSidebarStore();
  const sessionStore = storesMod.useSessionStore;
  sessionStore
    .getState()
    .syncFromCoreState({ selectedThreadId: "claude-fixture", connected: true, transportConnected: true, readOnly: false, deviceId: "device" });
  const conv = convMod.createConversationController({
    transport: {
      requestJson: async () => ({ ok: true }),
      getAuthScope: () => "scope-claude",
      now: () => now,
      randomId: () => "rid-1",
    },
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    onNotice: (message, isError = false) => notices.push({ message, isError }),
  });
  const hostHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  hostHooksMod.registerProtocolUiHooks({
    notice: (message, isError = false, canShow) => {
      if (typeof canShow === "function" && !canShow()) return;
      notices.push({ message, isError });
    },
  });
  try {
    assert.equal(typeof conv.recoverCompaction, "function", "conversationController 必须提供 recoverCompaction 恢复入口");
    await conv.recoverCompaction("claude-fixture", {
      reloadThread: async () => {
        reloads += 1;
      },
    });
    assert.equal(reloads, 1, "真实未知点击重新读取必须触发 1 次重新读取");
    assert.equal(notices.at(-1)?.message, "已确认压缩结束，可以继续发送消息。");
  } finally {
    hostHooksMod.registerProtocolUiHooks({ notice: undefined });
  }

  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootSrc,
    /onReloadCompaction:\s*withThread\(tid\s*=>[\s\S]*?conversation\.recoverCompaction\(tid\)/,
    "WorkspaceRootApp 的 onReloadCompaction 必须接入 conversation.recoverCompaction",
  );
});

// 对齐旧用例 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:3389（C2-0655）
test("[LP-0177] 新建发送保留显式和旧草稿权限，Claude 展示实例默认时仍传配置继承", async () => {
  for (const [backend, draftMode, displayMode, expected] of [
    ["claude", null, "plan", "configured"],
    ["claude", null, "bypassPermissions", "configured"],
    ["claude", "bypassPermissions", "bypassPermissions", "bypassPermissions"],
    ["claude", "dontAsk", "", "dontAsk"],
    ["claude", "configured", "", "configured"],
    ["codex", "read-only", "auto", "read-only"],
  ]) {
    const fx = await createSendAuxTestFixture({
      callImpl: async () => ({ state: "completed", result: { ok: true, threadId: `new-${backend}` } }),
    });
    const out = await fx.composer.submitMessage({
      ownerKey: "main",
      creating: true,
      threadId: null,
      projectId: "project",
      backend,
      instanceId: backend === "claude" ? "claude:wsl:fixture" : "codex:local",
      capabilities: { sessionPermissions: true },
      connected: true,
      draft: {
        text: "hello",
        ...(draftMode ? { explicitPermissionMode: draftMode } : {}),
        ...(displayMode ? { permissionMode: displayMode } : {}),
      },
    });
    assert.equal(out.status, "completed");
    assert.equal(fx.calls.length, 1, "发送不得额外改写实例全局权限");
    assert.equal(fx.calls[0].reqPath, "/api/action/create");
    assert.equal(fx.calls[0].payload.permissionMode, expected, `${backend}/${draftMode}/${displayMode} 应传递 ${expected}`);
  }
});

// 对齐旧用例 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:3424（C2-0656）
test("[LP-0177] Claude 新建发送等待完整目录与同一权限读取，恢复 Max 和权限且不误用展示默认值", async () => {
  for (const scenario of ["remembered", "unsupported-permission", "explicit-draft", "changed-project", "catalog-failure"]) {
    const catalog = createDeferredBox();
    const permissionRead = createDeferredBox();
    const instanceId = "claude:wsl:wsl-elves-us";
    const permissionRequests = [];
    const createCalls = [];
    let projectId = "project";

    const fx = await createSendAuxTestFixture({
      callImpl: async (reqPath, payload) => {
        if (reqPath === "/api/settings/permissions") {
          permissionRequests.push({ reqPath, payload });
          return await permissionRead.promise;
        }
        if (reqPath === "/api/action/create") {
          createCalls.push({ reqPath, payload });
          return { state: "completed", result: { ok: true, threadId: "claude-created-1" } };
        }
        return { state: "completed", result: { ok: true } };
      },
    });

    const readingPermissions = fx.composer.loadPermissions(instanceId);
    const sending = fx.composer.submitMessage({
      ownerKey: "main",
      creating: true,
      threadId: null,
      projectId,
      backend: "claude",
      instanceId,
      capabilities: { sessionPermissions: true },
      connected: true,
      rememberedNewChat: {
        model: "gpt-6.1-sol",
        reasoningEffort: "max",
        permissionMode: scenario === "unsupported-permission" ? "bypassPermissions" : "plan",
      },
      isCreationContextCurrent: () => projectId === "project",
      loadModelsForCreate: async options => {
        assert.equal(options.includeAvailable, true, "Claude 新建预读必须携带 includeAvailable: true");
        await catalog.promise;
        return {
          models: [
            {
              model: "gpt-6.1-sol",
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }],
            },
          ],
          loadedAt: Date.now(),
        };
      },
      draft: {
        text: "claude hello",
        permissionMode: "acceptEdits",
        ...(scenario === "explicit-draft" ? { explicitPermissionMode: "acceptEdits" } : {}),
      },
    });

    assert.equal(permissionRequests.length, 1, "发送复用已经开始的权限读取");
    if (scenario === "changed-project") {
      projectId = "other-project";
    }
    if (scenario !== "catalog-failure") catalog.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(createCalls.length, 0, "权限目录未返回时不能提前发送");

    permissionRead.resolve({
      backend: "claude",
      instanceId,
      settings: { permissionMode: "acceptEdits" },
      supportedModes: ["default", "acceptEdits", "plan"],
    });
    await readingPermissions;
    if (scenario === "catalog-failure") catalog.reject(new Error("隔离模型目录读取失败"));
    const outcome = await sending;

    if (scenario === "changed-project" || scenario === "catalog-failure") {
      assert.equal(createCalls.length, 0, `${scenario} 不得发送 create`);
      if (scenario === "catalog-failure") {
        assert.match(outcome.error || fx.notices.at(-1)?.message || "", /模型目录读取失败/);
      }
      continue;
    }
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].payload.instanceId, instanceId);
    assert.equal(createCalls[0].payload.model, "gpt-6.1-sol");
    assert.equal(createCalls[0].payload.reasoningEffort, "max");
    assert.equal(
      createCalls[0].payload.permissionMode,
      scenario === "explicit-draft" ? "acceptEdits" : scenario === "unsupported-permission" ? "configured" : "plan",
    );
    assert.deepEqual({ ...permissionRequests[0].payload }, { instanceId });
    assert.equal(outcome.status, "completed");
  }
});

// 对齐旧用例 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:3523（C2-0657）
test("[LP-0177] 继承权限的回执匹配原始草稿，不清除后来显式修改的权限或文字", async () => {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof composerMod.matchingDraft, "function", "composerController 必须导出 matchingDraft");
  assert.ok(composerMod.submittedDrafts instanceof WeakMap, "composerController 必须导出 submittedDrafts WeakMap");

  for (const backend of ["codex", "claude"]) {
    const draft = {
      text: "原始消息正文",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    };
    const payload = { backend, projectId: "project", prompt: draft.text, permissionMode: "plan" };
    composerMod.submittedDrafts.set(payload, draft);
    assert.equal(composerMod.matchingDraft(draft, payload), true);
    assert.equal(composerMod.matchingDraft({ ...draft, permissionMode: "plan" }, payload), false, "后来显式选择即使与发送时的默认权限相同，也属于新草稿");
    assert.equal(composerMod.matchingDraft({ ...draft, text: "后来编辑的文字" }, payload), false);
    composerMod.submittedDrafts.delete(payload);
    assert.equal(composerMod.matchingDraft(draft, payload), false, "没有原始提交快照时保留原权限匹配约束");

    const target = { creating: true, threadId: null, authEpoch: 1, authScope: "s1", projectId: "project", backend, instanceId: `${backend}:local` };
    const editedPermResult = rootMod.reconcileSubmitOutcomeDraftUpdate({
      sentTarget: target,
      currentTarget: target,
      outcome: { status: "completed", submittedPayload: payload },
      currentDraft: { ...draft, permissionMode: "plan" },
      submittedDraft: draft,
    });
    assert.equal(editedPermResult.action, "keep", "发送后用户显式修改权限时回执不得清空新草稿");
  }
});

// 对齐旧用例 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:3571（C2-0659）
test("[LP-0177] Codex 新建将已解析的模型、思考深度和权限一并送达，读取期间换项目则取消发送", async () => {
  for (const changeProject of [false, true]) {
    const defaults = createDeferredBox();
    const createCalls = [];
    let selectionVersion = 1;
    const fx = await createSendAuxTestFixture({
      callImpl: async (reqPath, payload) => {
        if (reqPath === "/api/action/create") {
          createCalls.push({ reqPath, payload });
          return { state: "completed", result: { ok: true, threadId: "codex-created-1" } };
        }
        return { state: "completed", result: { ok: true } };
      },
    });
    const startVersion = selectionVersion;
    const sending = fx.composer.submitMessage({
      ownerKey: "main",
      creating: true,
      threadId: null,
      projectId: "project",
      backend: "codex",
      instanceId: "codex:local",
      capabilities: { codexSessionDefaults: true, sessionPermissions: true },
      connected: true,
      loadCodexCreationDefaults: () => defaults.promise,
      loadModelsForCreate: async () => [],
      isCreationContextCurrent: () => selectionVersion === startVersion,
      draft: { text: "codex create" },
    });
    assert.equal(createCalls.length, 0);
    if (changeProject) ++selectionVersion;
    defaults.resolve({ model: "gpt-default", reasoningEffort: "medium", permissionMode: "full-access" });
    const outcome = await sending;
    if (changeProject) {
      assert.equal(outcome.status, "cancelled");
      assert.equal(createCalls.length, 0);
    } else {
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].payload.model, "gpt-default");
      assert.equal(createCalls[0].payload.reasoningEffort, "medium");
      assert.equal(createCalls[0].payload.permissionMode, "full-access");
    }
  }
});

// 对齐旧用例 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:2288（C2-0631）
test("[LP-0177] 过期侧边阅读后提交已读，清除父会话蓝点并保留其它侧边未读", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore({ initialAuthEpoch: 1 });
  const sidebarStore = storesMod.createSidebarStore();
  const sessionStore = storesMod.useSessionStore;

  const parent = { id: "parent", title: "父会话", hasUnreadTurn: false, sideThreadAttention: { unread: true } };
  const otherParent = { id: "other-parent", title: "其它父会话", sideThreadAttention: { unread: true } };
  sessionStore.getState().syncFromCoreState({
    selectedThreadId: "side",
    connected: true,
    transportConnected: true,
    readOnly: false,
    deviceId: "dev-1",
    sidebar: {
      threads: [parent, otherParent],
      pinned: [],
      projects: [],
      unreadSideThreads: [
        { id: "side", parentThreadId: "parent" },
        { id: "other-side", parentThreadId: "other-parent" },
      ],
    },
  });
  liveStore.getState().ingestThreadMeta("side", {
    id: "side",
    viewKind: "side",
    readOnly: true,
    sideThreadExpired: true,
    hasUnreadTurn: true,
  });

  const markReadCalls = [];
  const conv = convMod.createConversationController({
    transport: {
      requestJson: async (reqPath, payload) => {
        markReadCalls.push({ reqPath, payload });
        return { state: "completed", result: { ok: true } };
      },
      getAuthScope: () => "scope-side-read",
      now: () => 1_000_000,
      randomId: () => "mr-1",
    },
    paneKind: "side",
    paneIdentity: {
      paneId: "side:side",
      paneKind: "side",
      threadId: "side",
      backend: "codex",
      capabilities: { readOnly: true, canSend: false, canStop: false, canEditMessages: false, canUseSkills: false, canAttachFiles: false, canQuote: false },
    },
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
  });

  const res = await conv.reportThreadRead("side", { pageHidden: false });
  assert.equal(res.reported, true, "侧边只读不应禁止已读回执");
  assert.equal(markReadCalls.length, 1);
  assert.equal(markReadCalls[0].reqPath, "/api/action/markRead");
  assert.equal(markReadCalls[0].payload.threadId, "side");
  assert.equal(liveStore.getState().byThreadId.side?.thread?.hasUnreadTurn, false);
  const sidebarAfter = sessionStore.getState().sidebar;
  const parentAfter = sidebarAfter.threads.find(t => t.id === "parent");
  const otherParentAfter = sidebarAfter.threads.find(t => t.id === "other-parent");
  assert.equal(parentAfter?.sideThreadAttention?.unread, false, "读完唯一未读侧边后必须清除父会话蓝点");
  assert.equal(otherParentAfter?.sideThreadAttention?.unread, true, "不能误清其他父会话蓝点");
  assert.deepEqual(
    (sidebarAfter.unreadSideThreads || []).map(item => item.id),
    ["other-side"],
  );

  // 同父会话仍有其他未读侧边时保留蓝点，全部读完后清除
  sessionStore.getState().syncFromCoreState({
    sidebar: {
      threads: [{ ...parent, sideThreadAttention: { unread: true } }, otherParent],
      pinned: [],
      projects: [],
      unreadSideThreads: [
        { id: "side", parentThreadId: "parent" },
        { id: "same-parent-side", parentThreadId: "parent" },
        { id: "other-side", parentThreadId: "other-parent" },
      ],
    },
  });
  liveStore.getState().ingestThreadMeta("side", { id: "side", viewKind: "side", readOnly: true, sideThreadExpired: true, hasUnreadTurn: true });
  liveStore
    .getState()
    .ingestThreadMeta("same-parent-side", { id: "same-parent-side", viewKind: "side", readOnly: true, sideThreadExpired: true, hasUnreadTurn: true });
  await conv.reportThreadRead("side", { pageHidden: false });
  assert.equal(sessionStore.getState().sidebar.threads.find(t => t.id === "parent")?.sideThreadAttention?.unread, true, "同父会话仍有未读侧边时保留蓝点");
  await conv.reportThreadRead("same-parent-side", { pageHidden: false });
  assert.equal(sessionStore.getState().sidebar.threads.find(t => t.id === "parent")?.sideThreadAttention?.unread, false, "同父会话全部侧边读完后清除蓝点");

  // 设备只读授权禁止提交已读
  sessionStore.getState().syncFromCoreState({ readOnly: true });
  liveStore.getState().ingestThreadMeta("side", { id: "side", viewKind: "side", readOnly: true, sideThreadExpired: true, hasUnreadTurn: true });
  const beforeCount = markReadCalls.length;
  const roRes = await conv.reportThreadRead("side", { pageHidden: false });
  assert.equal(roRes.suppressed, true, "设备只读授权仍不允许提交已读");
  assert.equal(markReadCalls.length, beforeCount);

  // 子代理禁止提交已读
  sessionStore.getState().syncFromCoreState({ readOnly: false });
  liveStore.getState().ingestThreadMeta("side", { id: "side", viewKind: "subagent", readOnly: true, hasUnreadTurn: true });
  const subRes = await conv.reportThreadRead("side", { pageHidden: false });
  assert.equal(subRes.suppressed, true, "子代理仍不允许提交已读");
  assert.equal(markReadCalls.length, beforeCount);
});

// 对齐旧用例 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5070 & 5122（C2-0731 / C2-0733）
test("[LP-0253] 通知切换在侧边创建回执未到时立即解除面板并保留两端草稿和原事务，迟到回执只登记原父关系不覆盖草稿", async () => {
  const readerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const relatedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related-state.ts");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const draftStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/composerDraftStore.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  assert.equal(typeof readerMod.createSideCreationTransactionController, "function", "readerController 必须导出 createSideCreationTransactionController");

  const storageMap = new Map();
  const fakeSessionStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };
  const creationKey = relatedStateMod.sideCreationHistoryKey;
  const posKey = relatedStateMod.conversationHistoryKey;
  const historyEntries = [
    { state: { keep: { source: "unrelated" }, [posKey]: 3 }, url: "#thread=prev" },
    { state: { keep: { source: "unrelated" }, [posKey]: 4 }, url: "#thread=main" },
  ];
  let historyIdx = 1;
  let backCalls = 0;
  const fakeHistory = {
    get state() {
      return historyEntries[historyIdx]?.state ?? null;
    },
    pushState(state, _title, url) {
      historyEntries.splice(historyIdx + 1, historyEntries.length, { state, url });
      historyIdx = historyEntries.length - 1;
    },
    replaceState(state, _title, url) {
      historyEntries[historyIdx] = { state, url };
    },
    back() {
      backCalls += 1;
      if (historyIdx > 0) historyIdx -= 1;
    },
  };

  // 真实内存持久化 recoveryStore，承载 composerController.saveDraft / loadDraft 的实际读写
  const persistedBuckets = new Map();
  const bucketKey = (scope, kind) => `${scope}::${kind}`;
  const getBucket = (scope, kind) => {
    const k = bucketKey(scope, kind);
    if (!persistedBuckets.has(k)) persistedBuckets.set(k, new Map());
    return persistedBuckets.get(k);
  };
  const recoveryStore = {
    put: async (scope, entries) => {
      for (const entry of entries) {
        getBucket(scope, entry.kind).set(entry.id, structuredClone(entry.value));
      }
    },
    get: async (scope, kind, id) => {
      const val = getBucket(scope, kind).get(id);
      return val ? structuredClone(val) : null;
    },
    list: async (scope, kind) => [...getBucket(scope, kind).entries()].map(([id, value]) => ({ id, value: structuredClone(value) })),
    remove: async (scope, kind, id) => {
      getBucket(scope, kind).delete(id);
    },
  };

  const sessionStore = storesMod.useSessionStore;
  const prevSelectedThreadId = sessionStore.getState().selectedThreadId;
  const sidebarStore = storesMod.createSidebarStore();
  const threadLiveStore = storesMod.createThreadLiveStore();
  const receiptStore = receiptMod.createReceiptStore({ initialAuthEpoch: 1, scope: "scope-1" });
  const draftStore = draftStoreMod.createComposerDraftStore();
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "main", connected: true, readOnly: false, deviceId: "dev-253" });

  const transport = {
    requestJson: async (apiPath, body) => {
      const tid = body?.threadId ?? "main";
      if (apiPath === "/api/read/thread") return { thread: { id: tid, backend: "codex", status: { type: "idle" } } };
      if (apiPath === "/api/read/history") return { threadId: tid, data: [] };
      return { ok: true };
    },
    getAuthScope: () => "scope-1",
    getDeviceId: () => "dev-253",
    now: () => 1_000_000,
    randomId: () => "id-253",
  };
  const composerCtrl = composerMod.createComposerController({
    transport,
    threadLiveStore,
    receiptStore,
    sessionStore,
    recoveryStore,
  });
  const convCtrl = convMod.createConversationController({
    paneId: "main-lp253",
    paneKind: "main",
    initialThreadId: "main",
    transport,
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });

  const makeDraft = (text, skills = [], attachments = []) => ({
    text,
    skills,
    fileMentions: [],
    inlineQuotes: [],
    quotes: [],
    attachments,
    goalMode: false,
    scheduledAtMs: null,
  });

  let selectionToken = "tok-main";
  let workspaceInert = false;
  let mobileOverlayOpen = false;
  const menuChanges = [];
  const autoOpenedSides = [];
  const pendingSideSwitches = [];

  const switchToThread = async (targetThreadId, opts = {}) => {
    const prevId = sessionStore.getState().selectedThreadId;
    if (prevId && prevId !== targetThreadId) {
      await composerCtrl.saveDraft(prevId, draftStore.getState().draft, { force: true });
    }
    if (opts.fromAutoOpen !== true) {
      txCtrl.dismissForNavigation(targetThreadId);
    }
    selectionToken = `tok-${targetThreadId}`;
    await convCtrl.selectAndLoadThread(targetThreadId, { backend: "codex" });
    const loaded = await composerCtrl.loadDraft(targetThreadId);
    draftStore.getState().setDraft(loaded ?? makeDraft(""));
  };

  const txCtrl = readerMod.createSideCreationTransactionController({
    storage: fakeSessionStorage,
    history: fakeHistory,
    getLocationHref: () => `#thread=${sessionStore.getState().selectedThreadId ?? ""}`,
    getScope: () => "scope-1",
    getSelectedThreadId: () => sessionStore.getState().selectedThreadId,
    getSelectionToken: () => selectionToken,
    onOverlayChange: open => {
      mobileOverlayOpen = open;
      workspaceInert = open;
    },
    onUpdateParentSideMenu: (parentId, item) => menuChanges.push({ parent: parentId, item }),
    onOpenCreatedSide: created => {
      autoOpenedSides.push(created);
      pendingSideSwitches.push(switchToThread(created.threadId, { fromAutoOpen: true }));
    },
  });

  try {
    relatedStateMod.relatedThreadOperations.clear();
    relatedStateMod.relatedThreadViews.clear();
    relatedStateMod.setSideCreationView(null);

    // 预置 main 与 other 的持久化草稿并载入 main 到实时 composerDraftStore
    await composerCtrl.saveDraft("main", makeDraft("M 的未发送草稿", [{ name: "M-skill" }], [{ name: "main.png" }]), { force: true });
    await composerCtrl.saveDraft("other", makeDraft("C 的原有草稿", [{ name: "C-skill" }], [{ name: "other.png" }]), { force: true });
    await convCtrl.selectAndLoadThread("main", { backend: "codex" });
    draftStore.getState().setDraft(await composerCtrl.loadDraft("main"));
    assert.equal(sessionStore.getState().selectedThreadId, "main");
    assert.equal(draftStore.getState().draft.text, "M 的未发送草稿");

    // 1) 启动整页侧边创建：锁定 workspace.inert，登记持久化事务并推入 sideCreationHistoryKey
    const record = txCtrl.beginMobileSideCreation({ requestId: "req-side-1", parentThreadId: "main" });
    assert.equal(workspaceInert, true);
    assert.equal(mobileOverlayOpen, true);
    assert.equal(relatedStateMod.relatedThreadOperations.size, 1);
    assert.equal(historyEntries.length, 3);
    assert.equal(historyEntries[2].state[creationKey]?.requestId, "req-side-1");

    // 2) 回执未到期间通过系统通知切换至 other：经真实控制器落盘 main、解除面板与 inert、切 sessionStore 并从持久化加载 other 草稿
    await switchToThread("other");

    assert.equal(sessionStore.getState().selectedThreadId, "other");
    assert.equal(draftStore.getState().draft.text, "C 的原有草稿");
    assert.equal(workspaceInert, false, "创建回执未到时 C 就必须解除 inert，不能等收尾才关面板");
    assert.equal(relatedStateMod.sideCreationView, null);
    assert.equal(record.autoOpen, false);
    assert.equal(relatedStateMod.relatedThreadOperations.size, 1, "关闭面板不能取消或丢弃原创建事务");
    const persisted = JSON.parse(fakeSessionStorage.getItem(relatedStateMod.relatedOperationStorageKey));
    assert.equal(persisted[0].autoOpen, false);
    const savedMainAfterSwitch = await composerCtrl.loadDraft("main");
    assert.equal(savedMainAfterSwitch?.text, "M 的未发送草稿");
    assert.equal(savedMainAfterSwitch?.skills[0].name, "M-skill");
    assert.equal(savedMainAfterSwitch?.attachments[0].name, "main.png");
    assert.equal(draftStore.getState().draft.skills[0].name, "C-skill");
    assert.equal(draftStore.getState().draft.attachments[0].name, "other.png");
    for (const entry of historyEntries) {
      assert.equal(entry.state[creationKey], undefined, "不能把创建标记留在原条目或复制到 C");
      assert.deepEqual(entry.state.keep, { source: "unrelated" });
    }
    assert.equal(backCalls, 0);

    // 3) C 继续编辑草稿并持久化后，侧边创建迟到回执完成：仅登记原父子关系并更新菜单，绝不触发 onOpenCreatedSide 切离或覆盖草稿
    const editedOtherDraft = makeDraft("C 在等待期间继续编辑", [{ name: "C-skill" }], [{ name: "C-new.png" }]);
    draftStore.getState().setDraft(editedOtherDraft);
    await composerCtrl.saveDraft("other", editedOtherDraft, { force: true });
    const lateOutcome = await txCtrl.completeSideCreation(record, { threadId: "created-side", parentThreadId: "main", title: "侧边", ephemeral: true });
    await Promise.all(pendingSideSwitches);

    assert.equal(lateOutcome.autoOpened, false);
    assert.equal(backCalls, 0, "迟到成功不能借用创建页返回动作回退当前历史");
    assert.equal(sessionStore.getState().selectedThreadId, "other");
    assert.equal(draftStore.getState().draft.text, "C 在等待期间继续编辑");
    assert.equal(draftStore.getState().draft.attachments[0].name, "C-new.png");
    const persistedMainFinal = await composerCtrl.loadDraft("main");
    const persistedOtherFinal = await composerCtrl.loadDraft("other");
    assert.equal(persistedMainFinal?.text, "M 的未发送草稿");
    assert.equal(persistedOtherFinal?.text, "C 在等待期间继续编辑");
    assert.equal(persistedOtherFinal?.attachments[0].name, "C-new.png");
    assert.equal(relatedStateMod.sideCreationView, null);
    assert.equal(relatedStateMod.relatedThreadOperations.size, 0);
    assert.equal(relatedStateMod.relatedThreadViews.get("created-side")?.parentThreadId, "main");
    assert.equal(relatedStateMod.relatedThreadViews.get("created-side")?.kind, "side");
    assert.deepEqual(
      menuChanges.map(c => [c.parent, c.item.threadId]),
      [["main", "created-side"]],
    );
    assert.equal(autoOpenedSides.length, 0, "通知切走后迟到回执不得自动切入新侧边");

    // 4) 正对照：停留在 main 且未通知切走时，completeSideCreation 必须真实经 onOpenCreatedSide 切入新侧边并保留 main 持久化草稿
    await switchToThread("main");
    const recordAuto = txCtrl.beginMobileSideCreation({ requestId: "req-side-2", parentThreadId: "main" });
    const autoOutcome = await txCtrl.completeSideCreation(recordAuto, { threadId: "created-side-auto", parentThreadId: "main", title: "自动切入侧边", ephemeral: true });
    await Promise.all(pendingSideSwitches);
    assert.equal(autoOutcome.autoOpened, true);
    assert.equal(autoOpenedSides.length, 1);
    assert.equal(sessionStore.getState().selectedThreadId, "created-side-auto", "未切走时回执完成必须驱动真实选中态切入新侧边");
    assert.equal(draftStore.getState().draft.text, "", "切入新侧边后活跃草稿应切换至新侧边空草稿");
    assert.equal((await composerCtrl.loadDraft("main"))?.text, "M 的未发送草稿", "自动切入新侧边后原 main 草稿仍须保存在持久化层");
  } finally {
    relatedStateMod.relatedThreadOperations.clear();
    relatedStateMod.relatedThreadViews.clear();
    relatedStateMod.setSideCreationView(null);
    composerCtrl.dispose();
    convCtrl.dispose();
    sidebarStore.getState().dispose();
    sessionStore.getState().syncFromCoreState({ selectedThreadId: prevSelectedThreadId });
  }
});

// 对齐旧用例 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5637（C2-0752）
test("[LP-0253] 快速操作完成不出现额外回执提示，也不留下延时刷新", async () => {
  const timers = new Map();
  let timerSeq = 0;
  let now = 1_000_000;
  const fx = await createSendAuxTestFixture({
    now: () => now,
    callImpl: async () => {
      now += 100;
      return { state: "completed", result: { ok: true, threadId: "main" } };
    },
  });
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const composer = composerMod.createComposerController({
    transport: {
      requestJson: async () => {
        now += 100;
        return { state: "completed", result: { ok: true, threadId: "main" } };
      },
      getAuthScope: () => "scope-fast",
      now: () => now,
      randomId: () => "fast-1",
    },
    threadLiveStore: fx.liveStore,
    receiptStore: fx.receiptStore,
    sessionStore: fx.sessionStore,
    recoveryStore: null,
    onNotice: (message, isError = false) => fx.notices.push({ message, isError }),
    setTimer: (cb, ms) => {
      const id = ++timerSeq;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
  });
  const fastDraft = { text: "保留草稿", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] };
  const out = await composer.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "main",
    backend: "codex",
    connected: true,
    draft: fastDraft,
  });
  assert.equal(out.status, "completed");
  assert.equal(timers.size, 0, "快速操作完成不得遗留延时刷新定时器");
  assert.equal(targetPending(fx.receiptStore, "main", "main"), null, "快速完成后不留待确认横幅记录");
  assert.equal(fastDraft.text, "保留草稿");
  assert.deepEqual(fx.notices, [], "快速操作完成不弹出多余回执通知");
});

// 对齐旧用例 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5729（C2-0756）
test("[LP-0253] 明确失败在五秒内立即提示，已确认压缩不继续显示未确认横幅", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const transcriptMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/transcriptFeaturesModel.ts");
  const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const timers = new Map();
  let timerSeq = 0;
  let now = 1_000_000;
  const notices = [];
  let reloads = 0;
  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore({ initialAuthEpoch: 1 });
  const sidebarStore = storesMod.createSidebarStore();
  const sessionStore = storesMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "main", connected: true, transportConnected: true, readOnly: false, deviceId: "dev-1" });

  let nextCompactResponse = { state: "failed", result: { message: "压缩请求明确失败" } };
  const conv = convMod.createConversationController({
    transport: {
      requestJson: async reqPath => {
        if (reqPath === "/api/action/compact") return nextCompactResponse;
        return { state: "completed", result: { ok: true } };
      },
      getAuthScope: () => "scope-compact-fail",
      now: () => now,
      randomId: () => "compact-receipt",
    },
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    onNotice: (message, isError = false) => notices.push({ message, isError }),
    setTimer: (cb, ms) => {
      const id = ++timerSeq;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
  });

  await conv.triggerCompaction("main", {
    reloadThread: async () => {
      reloads += 1;
    },
  });
  assert.deepEqual(notices, [{ message: "压缩请求明确失败", isError: true }]);
  assert.equal(timers.size, 0, "明确失败后不得残留定时器");
  assert.equal(conv.getCompactionRecord("main").state, "idle", "明确失败立即清除压缩锁定");
  assert.equal(reloads, 1, "明确失败后触发 1 次回读核对");

  // 无 message 字段时回退默认失败文案
  nextCompactResponse = { state: "failed", result: {} };
  await conv.triggerCompaction("main");
  assert.equal(notices.at(-1)?.message, "原生压缩请求未完成");
  assert.equal(notices.at(-1)?.isError, true);

  // 已确认压缩（acknowledged: true）5000ms 后仍不显示未确认横幅
  now += 5000;
  const ackBanner = transcriptMod.resolveCompactionBannerState(
    { state: "pending", receiptId: "other", time: now - 5000, acknowledged: true },
    { showInProgressBanner: false },
  );
  assert.equal(ackBanner.visible, false, "已确认压缩不继续显示未确认横幅");
});

// 搬自旧用例 scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:2798-3009,3360-3488（C2-1314）
test("[LP-0258] 跨会话发送按目标隔离、切回恢复保护不互清，以及慢创建回执切走切回归属切入", async () => {
  const [receiptMod, composerMod, storesMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
  ]);

  assert.equal(typeof receiptMod.buildReceiptTargetKey, "function", "receiptStore 必须导出 buildReceiptTargetKey");

  const makeDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const apiCalls = [];
  const selectedCreated = [];
  let currentView = { creating: false, threadId: "thread-a", projectId: "", backend: "codex", instanceId: "codex:local" };
  let seq = 0;

  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = receiptMod.createReceiptStore({ initialAuthEpoch: 1, scope: "scope-258" });
  const sessionStore = storesMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-a", connected: true, readOnly: false, deviceId: "dev-258" });
  for (const tid of ["thread-a", "thread-b"]) {
    liveStore.getState().putLiveSnapshot(tid, {
      thread: { id: tid, backend: "codex", instanceId: "codex:local", status: { type: "idle" } },
      turns: [],
    });
  }

  const ctrl = composerMod.createComposerController({
    transport: {
      requestJson: (reqPath, payload) => {
        const d = makeDeferred();
        apiCalls.push({ reqPath, payload, deferred: d });
        return d.promise;
      },
      getAuthScope: () => "scope-258",
      randomId: () => `iso-id-${++seq}`,
      now: () => 2_000_000,
    },
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore,
    recoveryStore: null,
    onSelectCreatedThread: async nextId => {
      selectedCreated.push(nextId);
    },
    isCreationTargetInView: target =>
      currentView.creating === true &&
      (target.projectId ?? "") === (currentView.projectId ?? "") &&
      (target.backend ?? "codex") === (currentView.backend ?? "codex") &&
      (target.instanceId ?? "") === (currentView.instanceId ?? ""),
  });

  const targetKeyA = receiptMod.buildReceiptTargetKey({ threadId: "thread-a" });
  const targetKeyB = receiptMod.buildReceiptTargetKey({ threadId: "thread-b" });
  const targetKeyNew1 = receiptMod.buildReceiptTargetKey({ creating: true, backend: "codex", instanceId: "codex:local", projectId: "proj-1" });
  const targetKeyNew2 = receiptMod.buildReceiptTargetKey({ creating: true, backend: "codex", instanceId: "codex:local", projectId: "proj-2" });

  // 1) 会话 A 发起发送并保持在途
  const sendAPromise = ctrl.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "thread-a",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    draft: { text: "会话 A 的消息" },
  });
  await Promise.resolve();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].reqPath, "/api/action/send");
  assert.equal(apiCalls[0].payload.threadId, "thread-a");
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyA).sending, true, "会话 A 自身应处于发送中");

  // 2) A 发送中切到 B：B 不串显发送中，且能并发独立发起发送
  currentView = { creating: false, threadId: "thread-b", projectId: "", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-b", connected: true, readOnly: false, deviceId: "dev-258" });
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyB).sending, false, "已有会话 B 不得误显示发送中");
  assert.equal(receiptStore.getState().getPendingForTarget("main", targetKeyB), null, "已有会话 B 不得串读会话 A 的 pending");

  const sendBPromise = ctrl.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "thread-b",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    draft: { text: "会话 B 的独立消息" },
  });
  await Promise.resolve();
  assert.equal(apiCalls.length, 2, "已有会话 B 必须能并发发起独立发送");
  assert.equal(apiCalls[1].payload.threadId, "thread-b");
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyB).sending, true);

  // 3) A、B 均在途切到新建会话 proj-1：不串显发送中且可并发发起 create
  currentView = { creating: true, threadId: null, projectId: "proj-1", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-258" });
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew1).sending, false, "新建会话 proj-1 不得误显示发送中");
  const sendNew1Promise = ctrl.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    draft: { text: "新建会话 proj-1 首条消息" },
  });
  await Promise.resolve();
  assert.equal(apiCalls.length, 3, "新建会话 proj-1 必须能独立发起创建请求");
  assert.equal(apiCalls[2].reqPath, "/api/action/create");
  assert.equal(apiCalls[2].payload.projectId, "proj-1");
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew1).sending, true);

  // 4) proj-1 在途切到 proj-2：proj-2 不串显发送中
  currentView = { creating: true, threadId: null, projectId: "proj-2", backend: "codex", instanceId: "codex:local" };
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew2).sending, false, "切到其他项目新建会话不得串显示发送中");

  // 5) 切回仍在途的 proj-1：恢复发送中并拦截重复提交
  currentView = { creating: true, threadId: null, projectId: "proj-1", backend: "codex", instanceId: "codex:local" };
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew1).sending, true, "切回仍在途的新建会话 proj-1 应恢复发送中");
  const dupNew1 = await ctrl.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    draft: { text: "重复点击测试" },
  });
  assert.equal(dupNew1.status, "cancelled");
  assert.equal(apiCalls.length, 3, "切回仍在发送中的同一新建会话不得重复发送");

  // 6) 切回仍在途的会话 A：恢复发送中并拦截重复提交
  currentView = { creating: false, threadId: "thread-a", projectId: "", backend: "codex", instanceId: "codex:local" };
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyA).sending, true, "切回仍在途的会话 A 应恢复发送中");
  const dupA = await ctrl.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "thread-a",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    draft: { text: "A 重复提交测试" },
  });
  assert.equal(dupA.status, "cancelled");
  assert.equal(apiCalls.length, 3, "切回仍在发送中的会话 A 不得重复提交");

  // 7) 仅结束 A：A 立即恢复可用，B 与 proj-1 仍保持发送中，直到各自结束才释放
  apiCalls[0].deferred.resolve({ state: "completed", result: { ok: true, threadId: "thread-a", deliveryState: "accepted" } });
  await sendAPromise;
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyA).sending, false, "会话 A 完成后应立即解除发送中");
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyB).sending, true, "会话 A 完成不得误清仍在发送中的会话 B");
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew1).sending, true, "会话 A 完成不得误清仍在发送中的新建会话 proj-1");

  apiCalls[1].deferred.resolve({ state: "completed", result: { ok: true, threadId: "thread-b", deliveryState: "accepted" } });
  apiCalls[2].deferred.resolve({ state: "completed", result: { ok: true, threadId: "thread-new-1", deliveryState: "accepted" } });
  await Promise.all([sendBPromise, sendNew1Promise]);
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyB).sending, false);
  assert.equal(receiptStore.getState().getActivityForTarget("main", targetKeyNew1).sending, false);

  // 8) 新建会话慢回执（pending / agySending）切走切回不丢失发送中，且不命中其他项目
  receiptStore.getState().setPending("main", {
    clientMessageId: "cm-slow-create",
    receiptId: "rcpt-slow-create",
    action: "create",
    state: "sending",
    agySending: true,
    deviceId: "dev-258",
    selectionToken: "tok-old-stale",
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    scope: "scope-258",
  });
  const slowPending1 = receiptStore.getState().getPendingForTarget("main", targetKeyNew1);
  assert.equal(
    receiptMod.isReceiptSending(slowPending1, {
      scope: "scope-258",
      creating: true,
      projectId: "proj-1",
      instanceId: "codex:local",
      active: false,
    }),
    true,
    "切回同一新建页后慢回执应仍由归属键识别为发送中",
  );
  assert.equal(receiptStore.getState().getPendingForTarget("main", targetKeyNew2), null, "其他项目新建页不得命中 proj-1 的慢回执");

  // 9) 慢创建回执 pollPendingReceipt：切走再切回原新建页自动 selectCreatedThread；停在其他项目或会话则不误切
  // 9a) completed 且切走（真实异步轮询在切走中间态完成 pending 结算）再切回 proj-1
  currentView = { creating: true, threadId: null, projectId: "proj-1", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-258" });
  const poll1Away = ctrl.pollPendingReceipt("main", "rcpt-slow-create");
  const pollIdx1Away = apiCalls.length - 1;
  assert.equal(apiCalls[pollIdx1Away].reqPath, "/api/receipts/rcpt-slow-create");
  currentView = { creating: false, threadId: "thread-b", projectId: "", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-b", connected: true, readOnly: false, deviceId: "dev-258" });
  await Promise.resolve();
  apiCalls[pollIdx1Away].deferred.resolve({
    requestId: "rcpt-slow-create",
    state: "pending",
  });
  const awayOutcome1 = await poll1Away;
  assert.equal(awayOutcome1.state, "pending", "切走至 thread-b 期间首轮 pending 轮询须真实按切走态结算并保持待核对");
  assert.deepEqual(selectedCreated, [], "切走期间 pending 轮询不得误触发切入");
  assert.equal(receiptStore.getState().getPendingForTarget("main", targetKeyNew1)?.receiptId, "rcpt-slow-create", "切走期间原新建页回执不得丢失");
  assert.equal(receiptStore.getState().getPendingForTarget("main", targetKeyB), null, "切走期间不得串入 thread-b");

  // 仍在切走态发起下一轮 poll，挂起后再切回原新建页 proj-1 并放行 completed
  const poll1 = ctrl.pollPendingReceipt("main", "rcpt-slow-create");
  const pollIdx1 = apiCalls.length - 1;
  assert.equal(apiCalls[pollIdx1].reqPath, "/api/receipts/rcpt-slow-create");
  await Promise.resolve();
  currentView = { creating: true, threadId: null, projectId: "proj-1", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-258" });
  await Promise.resolve();
  apiCalls[pollIdx1].deferred.resolve({
    requestId: "rcpt-slow-create",
    state: "completed",
    result: { threadId: "created-thread-1", turnId: "turn-1" },
  });
  await poll1;
  assert.deepEqual(selectedCreated, ["created-thread-1"], "慢创建回执在途切走再切回原新建页时，仍应自动切入新建会话");

  // 9b) failed 但已建出 threadId，先在切走至 thread-b 态异步结算一次 pending，再切回原新建页 proj-1 放行 failed -> 仍切入
  receiptStore.getState().setPending("main", {
    clientMessageId: "cm-slow-fail-1",
    receiptId: "rcpt-slow-fail-1",
    action: "create",
    state: "unknown",
    deviceId: "dev-258",
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    scope: "scope-258",
  });
  const poll2Away = ctrl.pollPendingReceipt("main", "rcpt-slow-fail-1");
  const pollIdx2Away = apiCalls.length - 1;
  currentView = { creating: false, threadId: "thread-b", projectId: "", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-b", connected: true, readOnly: false, deviceId: "dev-258" });
  await Promise.resolve();
  apiCalls[pollIdx2Away].deferred.resolve({
    requestId: "rcpt-slow-fail-1",
    state: "pending",
  });
  const awayOutcome2 = await poll2Away;
  assert.equal(awayOutcome2.state, "pending");
  assert.deepEqual(selectedCreated, ["created-thread-1"]);

  const poll2 = ctrl.pollPendingReceipt("main", "rcpt-slow-fail-1");
  const pollIdx2 = apiCalls.length - 1;
  await Promise.resolve();
  currentView = { creating: true, threadId: null, projectId: "proj-1", backend: "codex", instanceId: "codex:local" };
  sessionStore.getState().syncFromCoreState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-258" });
  await Promise.resolve();
  apiCalls[pollIdx2].deferred.resolve({
    requestId: "rcpt-slow-fail-1",
    state: "failed",
    result: { threadId: "created-on-fail-1", message: "首轮失败" },
  });
  await poll2;
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"], "失败但已建出 threadId 且切回原新建页时仍应切入");

  // 9c) failed/completed 但已切去其他项目 proj-2 -> 绝不得误强切入原项目新建的会话
  receiptStore.getState().setPending("main", {
    clientMessageId: "cm-slow-fail-2",
    receiptId: "rcpt-slow-fail-2",
    action: "create",
    state: "unknown",
    deviceId: "dev-258",
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    scope: "scope-258",
  });
  const poll3 = ctrl.pollPendingReceipt("main", "rcpt-slow-fail-2");
  const pollIdx3 = apiCalls.length - 1;
  currentView = { creating: true, threadId: null, projectId: "proj-2", backend: "codex", instanceId: "codex:local" };
  await Promise.resolve();
  apiCalls[pollIdx3].deferred.resolve({
    requestId: "rcpt-slow-fail-2",
    state: "failed",
    result: { threadId: "created-on-fail-2", message: "首轮失败2" },
  });
  await poll3;
  assert.deepEqual(selectedCreated, ["created-thread-1", "created-on-fail-1"], "切去其他项目的新建页时不得误强切入原项目新建的会话");

  // 10) WorkspaceRootApp 顶层接线校验：主面板按当前目标隔离 sending/pending 并接入 isCreationTargetInView
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /buildReceiptTargetKey\(/, "WorkspaceRootApp 必须使用 buildReceiptTargetKey 隔离主面板发送与回执状态");
  assert.match(rootSrc, /getActivityForTarget\(/, "WorkspaceRootApp 必须经 getActivityForTarget 读取当前目标发送活动态");
  assert.match(rootSrc, /isCreationTargetInView/, "WorkspaceRootApp 必须注册 isCreationTargetInView 校验慢创建回执切入归属");
  ctrl.dispose();
});

// 搬自旧用例 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:3006-3059（C2-0951）
test("[LP-0145] 输入时提前启动 Claude CLI：90s 节流续期，且其他会话发送在途时不误拦当前空闲 Claude 会话预热", async () => {
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  let nowMs = 1_000_000;
  let resolveSendA;
  const sendAPromiseGate = new Promise(res => {
    resolveSendA = res;
  });
  const fx = await createSendAuxTestFixture({
    now: () => nowMs,
    callImpl: async reqPath => {
      if (reqPath === "/api/action/send") return await sendAPromiseGate;
      return { ok: true };
    },
  });
  fx.liveStore.getState().putLiveSnapshot("thread-a", {
    thread: { id: "thread-a", backend: "codex", status: { type: "idle" } },
    turns: [],
  });
  fx.liveStore.getState().putLiveSnapshot("claude-thread", {
    thread: { id: "claude-thread", backend: "claude", status: { type: "idle" } },
    turns: [],
  });
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-a", connected: true, readOnly: false, deviceId: "dev-145" });

  // 会话 A 正在发送中，切到空闲 Claude 会话键入文字：不应被 A 的发送态误挡住 warmSession
  const sendingA = fx.composer.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "thread-a",
    backend: "codex",
    connected: true,
    draft: { text: "A 正在发送" },
  });
  await Promise.resolve();
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: "claude-thread", connected: true, readOnly: false, deviceId: "dev-145" });

  const warmCalls = () => fx.calls.filter(c => c.reqPath === "/api/action/warmSession").map(c => ({ action: "warmSession", payload: c.payload }));
  fx.composer.warmSessionOnInput({ threadId: "claude-thread", backend: "claude", text: "写一半", capabilities: { warmSession: true } });
  fx.composer.warmSessionOnInput({ threadId: "claude-thread", backend: "claude", text: "写一半2", capabilities: { warmSession: true } });
  assert.deepEqual(
    warmCalls(),
    [{ action: "warmSession", payload: { threadId: "claude-thread" } }],
    "另一会话发送在途时，空闲 Claude 会话输入仍应触发 1 次 warmSession",
  );

  nowMs += 89_000;
  fx.composer.warmSessionOnInput({ threadId: "claude-thread", backend: "claude", text: "继续写", capabilities: { warmSession: true } });
  assert.equal(warmCalls().length, 1, "90 秒内不重复提交，不是每个按键一次请求");

  nowMs += 2_000;
  fx.composer.warmSessionOnInput({ threadId: "claude-thread", backend: "claude", text: "持续输入续期", capabilities: { warmSession: true } });
  assert.equal(warmCalls().length, 2, "服务端 2 分钟收回未使用的预热 CLI，输入持续时续一次");

  // 若 claude-thread 自身存在在途发送活动，则正确拦截预热
  const releaseSelf = fx.receiptStore.getState().beginTargetActivity?.("main", receiptMod.buildReceiptTargetKey({ threadId: "claude-thread" }), "send");
  nowMs += 95_000;
  assert.equal(
    fx.composer.warmSessionOnInput({ threadId: "claude-thread", backend: "claude", text: "自身发送中", capabilities: { warmSession: true } }),
    false,
    "当前 Claude 会话自身发送中不得触发 warmSession",
  );
  assert.equal(warmCalls().length, 2);
  releaseSelf?.();

  resolveSendA({ state: "completed", result: { ok: true, threadId: "thread-a", deliveryState: "accepted" } });
  await sendingA;
  fx.composer.dispose();
});

// 搬自旧实现/修复提交 20db3e3e7 & 89a3acffe（assets/harness/features/composer/composer.js:86-165）
test("[LP-0488] 主会话输入区 deleting 与 instanceEnabled 同源门禁，以及新建态非 Codex 实例启用态解析", async () => {
  const server = await getComposerSsrServer();
  const [rootMod, dockStageMod, toolbarMod, guardsMod, composerMod, storesMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx"),
    import("../assets/harness/core/action-guards.js"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
  ]);
  const { ACTION_GUARD_CODES } = guardsMod;

  assert.equal(typeof rootMod.resolveMainComposerInstanceState, "function", "WorkspaceRootApp 必须导出 resolveMainComposerInstanceState");
  assert.equal(typeof rootMod.evaluateMainComposerGuards, "function", "WorkspaceRootApp 必须导出 evaluateMainComposerGuards");

  const instancesWithCodexDisabled = [
    { id: "codex:local", backend: "codex", enabled: false, connected: true, label: "Codex" },
    { id: "claude:local", backend: "claude", enabled: true, connected: true, label: "Claude" },
    { id: "antigravity:local", backend: "antigravity", enabled: true, connected: true, label: "Antigravity" },
  ];

  // 1) 新建态选中 Claude / Antigravity（89a3acffe / P1-2）：codex:local 已停用不得误判新建非 Codex 实例禁用
  for (const target of [
    { id: "claude:local", backend: "claude" },
    { id: "antigravity:local", backend: "antigravity" },
  ]) {
    const resolved = rootMod.resolveMainComposerInstanceState({
      creating: true,
      selectedThreadId: null,
      thread: null,
      selectedInstanceId: target.id,
      instances: instancesWithCodexDisabled,
    });
    assert.equal(resolved.backend, target.backend, `新建态 ${target.id} backend 应保持 ${target.backend}`);
    assert.equal(resolved.instanceId, target.id, `新建态应优先使用目标实例 ${target.id}`);
    assert.equal(resolved.instanceEnabled, true, `codex:local 停用时新建 ${target.id} 不得误判为实例禁用`);
    assert.equal(resolved.instanceDisabled, false);

    const guards = rootMod.evaluateMainComposerGuards({
      creating: true,
      connected: true,
      backend: resolved.backend,
      instanceEnabled: resolved.instanceEnabled,
      deleting: false,
      hasDraft: true,
      supportsGoal: true,
      claudeModelsReady: true,
    });
    assert.equal(guards.snapshot.instanceEnabled, true);
    assert.equal(guards.send.allowed, true, `新建 ${target.id} 发送门禁应放行`);
    assert.equal(guards.startGoal.allowed, true, `新建 ${target.id} 目标门禁应放行`);
    const addItems = toolbarMod.buildComposerAddMenuItems({
      capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
      creating: true,
      goalSupported: true,
      localFilesSupported: true,
      guards,
      onToggleGoalMode: () => {},
      onPickFilesAndFolders: () => {},
      onPickImages: () => {},
    });
    assert.equal(addItems.find(i => i.id === "goal")?.disabled, false, `新建 ${target.id} + 菜单目标项应可用`);
    assert.equal(addItems.find(i => i.id === "files")?.disabled, false, `新建 ${target.id} + 菜单文件项应可用`);
    assert.equal(addItems.find(i => i.id === "images")?.disabled, false, `新建 ${target.id} + 菜单图片项应可用`);
  }

  // 2) 所选实例已禁用（20db3e3e7 / UI-010）：已有会话或新建态选到禁用实例时，发送、+ 菜单、目标与提交流程同步禁用
  const composerGuardsMod = await server.ssrLoadModule("/src/workspace/conversation/promptComposerGuards.ts");
  const disabledSendControls = composerGuardsMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: false,
    hasSubmittableContent: true,
    isSteerAction: false,
    sendDisposition: "send",
    instanceDisabled: true,
    connected: true,
    readOnly: false,
    deleting: false,
  });
  assert.equal(disabledSendControls.sendDisabled, true, "LP-0488：instanceDisabled=true 时 resolvePromptComposerSendControls 必须禁用发送按钮");
  const rootAst0488 = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  assert.ok(
    findCalls(rootAst0488, c => getMemberPath(c.callee) === "claudeCommandSupported" && getStaticStringValue(c.arguments[0]) === "goal" && Boolean(getObjProp(c.arguments[1], "nativeCapabilities"))).length > 0,
    'LP-0488：WorkspaceRootApp 须将当前实例已加载的 nativeCapabilities 透传给 claudeCommandSupported("goal", ...)',
  );

  const disabledExisting = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "thread-disabled-codex",
    thread: { id: "thread-disabled-codex", backend: "codex", instanceId: "codex:local" },
    selectedInstanceId: "",
    instances: instancesWithCodexDisabled,
  });
  assert.equal(disabledExisting.instanceEnabled, false);
  assert.equal(disabledExisting.instanceDisabled, true);

  const disabledNewAllOff = rootMod.resolveMainComposerInstanceState({
    creating: true,
    selectedThreadId: null,
    thread: null,
    selectedInstanceId: "codex:local",
    instances: [{ id: "codex:local", backend: "codex", enabled: false, connected: true, label: "Codex" }],
  });
  assert.equal(disabledNewAllOff.instanceEnabled, false, "全部实例停用时新建页不得因空 instanceId 误判为启用");
  assert.equal(disabledNewAllOff.instanceDisabled, true);

  // 场景 D：新建态 selectedInstanceId="codex:local" 但 codex:local 停用时，须自动回退至已启用且就绪的 Claude 或 Antigravity 实例
  for (const fallbackTarget of [
    { id: "claude:local", backend: "claude", label: "Claude" },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity" },
  ]) {
    const fallbackResolved = rootMod.resolveMainComposerInstanceState({
      creating: true,
      selectedThreadId: null,
      thread: null,
      selectedInstanceId: "codex:local",
      instances: [
        { id: "codex:local", backend: "codex", enabled: false, ready: false, connected: false, label: "Codex" },
        { id: fallbackTarget.id, backend: fallbackTarget.backend, enabled: true, ready: true, connected: true, label: fallbackTarget.label },
      ],
    });
    assert.equal(fallbackResolved.instanceId, fallbackTarget.id);
    assert.equal(fallbackResolved.backend, fallbackTarget.backend);
    assert.equal(fallbackResolved.instanceEnabled, true);
    assert.equal(fallbackResolved.instanceDisabled, false);
    assert.equal(fallbackResolved.creationInstanceReady, true);
  }

  // 回归（手机冷启动误报“此会话实例尚未启用”）：实例目录尚未加载（instancesLoaded=false 且 instances=[]）时，
  // 必须回退 /api/session 已带回的 sharedSettings 判定启用态，绝不将已启用 Antigravity 历史会话误判为实例禁用；
  // 一旦实例目录加载完成（instancesLoaded=true），仍严格以权威目录为准。
  const coldEnabledFromShared = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "antigravity-42517bc4",
    thread: { id: "antigravity-42517bc4", backend: "antigravity", instanceId: "antigravity:local" },
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: false,
    currentScope: "device-1",
    sharedSettings: {
      ready: true,
      scope: "device-1",
      settings: { sessionInstances: { "codex:local": true, "antigravity:local": true } },
    },
  });
  assert.equal(coldEnabledFromShared.instanceId, "antigravity:local");
  assert.equal(coldEnabledFromShared.instanceEnabled, true, "目录未加载且共享设置已启用时不得误报实例未启用");
  assert.equal(coldEnabledFromShared.instanceDisabled, false);

  const coldDisabledFromShared = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "antigravity-42517bc4",
    thread: { id: "antigravity-42517bc4", backend: "antigravity", instanceId: "antigravity:local" },
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: false,
    currentScope: "device-1",
    sharedSettings: {
      ready: true,
      scope: "device-1",
      settings: { sessionInstances: { "codex:local": true, "antigravity:local": false } },
    },
  });
  assert.equal(coldDisabledFromShared.instanceEnabled, false, "目录未加载且共享设置明确禁用时应保持禁用态");
  assert.equal(coldDisabledFromShared.instanceDisabled, true);

  const coldLegacyTypesEnabled = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "antigravity-42517bc4",
    thread: { id: "antigravity-42517bc4", backend: "antigravity", instanceId: "antigravity:local" },
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: false,
    currentScope: "device-1",
    sharedSettings: {
      ready: true,
      scope: "device-1",
      settings: { sessionInstances: null, sessionTypes: { codex: true, antigravity: true } },
    },
  });
  assert.equal(coldLegacyTypesEnabled.instanceEnabled, true, "旧版 sessionTypes 启用 antigravity 且目录未加载时不得误报停用");
  assert.equal(coldLegacyTypesEnabled.instanceDisabled, false);

  const coldSharedPending = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "antigravity-42517bc4",
    thread: { id: "antigravity-42517bc4", backend: "antigravity", instanceId: "antigravity:local" },
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: false,
    currentScope: "device-1",
    sharedSettings: { ready: false, scope: "device-1", settings: {} },
  });
  assert.equal(coldSharedPending.instanceEnabled, true, "目录与共享设置均未就绪前不得提前弹出实例未启用误报");
  assert.equal(coldSharedPending.instanceDisabled, false);

  const loadedEmptyCatalog = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "antigravity-42517bc4",
    thread: { id: "antigravity-42517bc4", backend: "antigravity", instanceId: "antigravity:local" },
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: true,
    currentScope: "device-1",
    sharedSettings: {
      ready: true,
      scope: "device-1",
      settings: { sessionInstances: { "antigravity:local": true } },
    },
  });
  assert.equal(loadedEmptyCatalog.instanceEnabled, false, "目录已加载完成且目标实例不在目录内时必须按目录权威判为停用");
  assert.equal(loadedEmptyCatalog.instanceDisabled, true);

  const disabledGuards = rootMod.evaluateMainComposerGuards({
    creating: false,
    hasThread: true,
    threadId: "thread-disabled-codex",
    connected: true,
    backend: "codex",
    instanceEnabled: false,
    deleting: false,
    hasDraft: true,
    supportsGoal: true,
  });
  assert.equal(disabledGuards.send.allowed, false);
  assert.equal(disabledGuards.send.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
  assert.equal(disabledGuards.startGoal.allowed, false);
  assert.equal(disabledGuards.startGoal.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);

  const disabledMenu = toolbarMod.buildComposerAddMenuItems({
    capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
    creating: false,
    goalSupported: true,
    localFilesSupported: true,
    guards: disabledGuards,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  for (const id of ["compact", "goal", "files", "images"]) {
    assert.equal(disabledMenu.find(i => i.id === id)?.disabled, true, `实例停用时 + 菜单项 ${id} 必须同步禁用`);
  }

  // 3) 删除中（deleting / deleted）：同源门禁同步禁用发送、目标、+ 菜单与提交流程
  const deletingGuards = dockStageMod.resolveDockStageActionGuards({
    pane: {
      paneId: "main-pane",
      paneKind: "main",
      threadId: "thread-del",
      backend: "codex",
      capabilities: { readOnly: false, canSend: true, canUseGoalAndSchedule: true },
    },
    connected: true,
    deleting: true,
    creating: false,
    hasDraft: true,
  });
  assert.equal(deletingGuards.snapshot.deleting, true);
  assert.equal(deletingGuards.send.allowed, false);
  assert.equal(deletingGuards.send.code, ACTION_GUARD_CODES.DELETING);
  assert.equal(deletingGuards.startGoal.allowed, false);
  assert.equal(deletingGuards.startGoal.code, ACTION_GUARD_CODES.DELETING);
  const deletingMenu = toolbarMod.buildComposerAddMenuItems({
    capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
    creating: false,
    goalSupported: true,
    localFilesSupported: true,
    guards: deletingGuards,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  for (const id of ["compact", "goal", "files", "images"]) {
    assert.equal(deletingMenu.find(i => i.id === id)?.disabled, true, `删除中 + 菜单项 ${id} 必须同步禁用`);
  }

  // 4) buildMainSubmitMessageInput 透传 instanceEnabled 与 deleting，submitMessage 拦截不发请求
  let submitCalls = 0;
  const liveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore({ initialAuthEpoch: 1 });
  const sessionStore = storesMod.useSessionStore;
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-disabled-codex", connected: true, readOnly: false, deviceId: "dev-488" });
  const ctrl = composerMod.createComposerController({
    transport: {
      requestJson: async () => {
        submitCalls += 1;
        return { state: "completed", result: { ok: true } };
      },
      getAuthScope: () => "scope-488",
      randomId: () => "req-488",
      now: () => 1_000_000,
    },
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore,
    recoveryStore: null,
  });
  const disabledSubmitInput = rootMod.buildMainSubmitMessageInput({
    ownerKey: "main",
    creating: false,
    threadId: "thread-disabled-codex",
    backend: "codex",
    instanceId: "codex:local",
    instanceEnabled: false,
    capabilities: {},
    draft: { text: "被禁用实例拦截" },
    connected: true,
    deleting: false,
    editingMessage: false,
    editingQueued: false,
    fastSaving: false,
    hasPendingReceipt: false,
    attachmentsLoading: false,
    quotaLimited: false,
  });
  assert.equal(disabledSubmitInput.instanceEnabled, false, "buildMainSubmitMessageInput 必须透传 instanceEnabled");
  const disabledOutcome = await ctrl.submitMessage(disabledSubmitInput);
  assert.equal(disabledOutcome.status, "cancelled", "实例停用时提交流程必须取消");
  assert.equal(submitCalls, 0);

  const deletingSubmitInput = rootMod.buildMainSubmitMessageInput({
    ownerKey: "main",
    creating: false,
    threadId: "thread-del",
    backend: "codex",
    instanceId: "claude:local",
    instanceEnabled: true,
    capabilities: {},
    draft: { text: "删除中拦截" },
    connected: true,
    deleting: true,
    editingMessage: false,
    editingQueued: false,
    fastSaving: false,
    hasPendingReceipt: false,
    attachmentsLoading: false,
    quotaLimited: false,
  });
  const deletingOutcome = await ctrl.submitMessage(deletingSubmitInput);
  assert.equal(deletingOutcome.status, "cancelled", "会话删除中提交流程必须取消");
  assert.equal(submitCalls, 0);
  ctrl.dispose();

  // 5) 顶层装配接线校验（AST 精确核对透传属性与逻辑或表达式）
  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  const dockAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx");
  assert.ok(
    findJsxOpenings(rootAst).some(el => getMemberPath(getObjProp(getJsxAttrValueNode(el, "conversation"), "deleting")?.value) === "selectedThreadDeleting"),
    "WorkspaceRootApp 必须向 conversation 透传 deleting",
  );
  assert.ok(
    findCalls(rootAst, c => getMemberPath(c.callee) === "buildMainSubmitMessageInput").some(c => {
      const expr = getObjProp(c.arguments[0], "instanceEnabled")?.value;
      return expr?.type === "UnaryExpression" && expr.operator === "!" && getMemberPath(expr.argument) === "activeInstanceDisabled";
    }),
    "WorkspaceRootApp 提交必须透传 instanceEnabled",
  );
  let dockChecksBoth = false;
  walkAst(dockAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.name === "composerDisabled") {
      const txt = astNodeText(dockAst, n.init);
      if (txt.includes("props.deleting") && txt.includes("props.instanceDisabled")) dockChecksBoth = true;
    }
  });
  assert.ok(dockChecksBoth, "ConversationDockStage composerDisabled 必须包含 props.deleting 与 props.instanceDisabled");
});

/* ---------- LPK-p0-consistent-tests-02：LP-0323 / LP-0195 ---------- */

test("LP-0323：ProseMirror 多段落文档坐标 docTokenPlacements、readPmSlashSnapshot 与斜杠芯片边界抑制完整行为（搬自 17-history-edit-handoff.case.mjs:3539,4071）", async () => {
  const [pmPrompt, pmVendor] = await Promise.all([
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    import("../assets/harness/vendor/prosemirror.esm.js"),
  ]);
  const rules = protocolComposerRules;
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // 1) C2-1187：ProseMirror 多段落文档下 docTokenPlacements 与 docToPlainText 坐标系一致，\uFFFC 投影精准截断在芯片与文末内联标签之后
  const multiDoc = pmPrompt.buildDocFromParts("a\nb\n/op", [{ name: "k1", path: "/skills/k1/SKILL.md", _offset: 6 }]);
  const placements = pmPrompt.docTokenPlacements(multiDoc);
  assert.equal(pmPrompt.docToPlainText(multiDoc), "a\nb\n/op");
  assert.equal(placements.length, 1);
  assert.equal(placements[0].offset, 6, "docTokenPlacements 必须计入多段落换行，与 docToPlainText 严格同坐标系");

  const multiState = pmVendor.EditorState.create({ doc: multiDoc, selection: pmVendor.TextSelection.atEnd(multiDoc) });
  const multiSnap = pmPrompt.readPmSlashSnapshot(multiState);
  assert.equal(multiSnap.minStart, 6, "readPmSlashSnapshot 应通过 \\uFFFC 投影精准截断在芯片之后(6)，防止跨芯片匹配 /o");

  const tailDoc = pmPrompt.buildDocFromParts("/old ", [{ name: "k1", path: "/skills/k1/SKILL.md", _offset: 5 }]);
  const tailState = pmVendor.EditorState.create({ doc: tailDoc, selection: pmVendor.TextSelection.atEnd(tailDoc) });
  const tailSnapshot = pmPrompt.readPmSlashSnapshot(tailState);
  assert.equal(tailSnapshot.minStart, 5, "文末内联标签仍须被 \\uFFFC 投影截断，不得跨芯片匹配前面的 /old");

  // 2) C2-1191 P1-1：非空白正文紧接内联标签后起 `/` 在快照与抑制状态机中识别为合法起界，插字破坏起界后解除抑制
  const chipDoc = pmPrompt.buildDocFromParts("请用/open", [{ name: "k-chip", path: "/skills/k-chip/SKILL.md", _offset: 2 }]);
  const chipState = pmVendor.EditorState.create({ doc: chipDoc, selection: pmVendor.TextSelection.atEnd(chipDoc) });
  const chipSnap = pmPrompt.readPmSlashSnapshot(chipState);
  assert.equal(chipSnap.value, "请用/open");
  assert.equal(chipSnap.minStart, 2);
  assert.equal(chipSnap.tokenOffsets?.has(2), true, "readPmSlashSnapshot 必须暴露内联标签偏移集合 tokenOffsets");

  const chipEsc = { reason: "escaped", start: 2, queryRaw: "open", tailLen: 0, scope: "s1" };
  let r = rules.evaluateSlashSuppression(chipEsc, rules.readSlashQuery(promptOf("请用/open item"), { minStart: 2 }), {
    promptText: "请用/open item",
    boundaryOffsets: chipSnap.tokenOffsets,
    scope: "s1",
  });
  assert.equal(r.blocked, true, "非空白正文紧接芯片后起 /open 按 Esc 追加文本必须保持抑制");
  assert.ok(r.nextSuppressed, "芯片边界下的 Esc 抑制不得在追加字符时被错误清零");
  r = rules.evaluateSlashSuppression(chipEsc, null, {
    promptText: "请用x/open",
    boundaryOffsets: chipSnap.tokenOffsets,
    scope: "s1",
  });
  assert.equal(r.nextSuppressed, null, "芯片后插入非空白字符破坏原起界时必须解除旧 Esc 抑制");

  // 3) C2-1191 P1-2：多条同名 committed 命令批量粘贴与删除按 1-to-1 保序重定位不碰撞
  let dupSup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  dupSup = rules.recordSlashSuppression(dupSup, { reason: "committed", start: 11, prefix: "/open-item ", scope: "s1" });
  const pastedText = "prefix1 /open-item /open-item ";
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(pastedText, 19)), { promptText: pastedText, scope: "s1" });
  assert.equal(r.blocked, true, "批量粘贴 8 字符后第一条同名命令仍须保持抑制");
  assert.deepEqual(
    r.nextSuppressed.committed.map(item => item.start),
    [8, 19],
    "两条同名命令必须精确 1-to-1 重定位为 [8, 19] 而非双双碰撞合并到 8",
  );
  dupSup = r.nextSuppressed;
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(pastedText, pastedText.length)), {
    promptText: pastedText,
    scope: "s1",
  });
  assert.equal(r.blocked, true, "批量粘贴后第二条同名命令同样必须保持抑制");

  const shrunkText = "/open-item /open-item ";
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(shrunkText, shrunkText.length)), {
    promptText: shrunkText,
    scope: "s1",
  });
  assert.equal(r.blocked, true, "批量删除前文后第二条同名命令仍须保持抑制");
  assert.deepEqual(
    r.nextSuppressed.committed.map(item => item.start),
    [0, 11],
    "批量删除前文后两条同名命令必须精确还原为 [0, 11] 而非碰撞丢失",
  );
  dupSup = r.nextSuppressed;
  assert.equal(
    rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(shrunkText, 11)), { promptText: shrunkText, scope: "s1" }).blocked,
    true,
    "批量删除前文后第一条同名命令仍须保持抑制",
  );
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf("/open-item ", 11)), { promptText: "/open-item ", scope: "s1" });
  assert.equal(r.nextSuppressed.committed.length, 1);
  assert.equal(r.nextSuppressed.committed[0].start, 0);

  // 4) C2-1191 P1-3：Esc 抑制尾部锚定 tailLen 防 /open /open 漂移，同时支持空 `/` 前文插字重定位
  const dupEsc = { reason: "escaped", start: 0, queryRaw: "open", tailLen: 6, scope: "s1" };
  r = rules.evaluateSlashSuppression(dupEsc, rules.readSlashQuery(promptOf("/ope /open", 4)), { promptText: "/ope /open", scope: "s1" });
  assert.equal(r.blocked, false, "/open /open 退格第一条为 /ope 后必须解除第一条抑制");
  assert.equal(r.nextSuppressed, null, "第一条被删改后 Esc 抑制必须清空，绝不能漂移到第二条 /open");

  const emptySlashEsc = { reason: "escaped", start: 6, queryRaw: "", tailLen: 0, scope: "s1" };
  r = rules.evaluateSlashSuppression(emptySlashEsc, rules.readSlashQuery(promptOf("hello! /")), { promptText: "hello! /", scope: "s1" });
  assert.equal(r.blocked, true, "空 `/` 在前文插字变成 `hello! /` 后应按 tailLen 重定位保持抑制");
  assert.equal(r.nextSuppressed.start, 7);
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("hello! /open")), {
    promptText: "hello! /open",
    scope: "s1",
  });
  assert.equal(r.blocked, true, "空 `/` 重定位后继续追加字母仍保持抑制");

  const appendEsc = { reason: "escaped", start: 0, queryRaw: "open", tailLen: 0, scope: "s1" };
  r = rules.evaluateSlashSuppression(appendEsc, rules.readSlashQuery(promptOf("/open item")), { promptText: "/open item", scope: "s1" });
  assert.equal(r.blocked, true);
  assert.equal(r.nextSuppressed.tailLen, 5, "同起点追加输入必须刷新 tailLen");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("hi /open item")), {
    promptText: "hi /open item",
    scope: "s1",
  });
  assert.equal(r.blocked, true, "刷新 tailLen 后再在前文插字仍精确保持 Esc 抑制");
  assert.equal(r.nextSuppressed.start, 3);

  // 5) C2-1191 P1-5 & P2-2：前导/尾部符号走字面匹配、NFD/土耳其 İ 规范化、2000 词迭代 DP 防栈溢出
  for (const [field, query, msg] of [
    ["create-readme", "c++", "/c++ 不得退化为 /c 误命中 create-readme"],
    ["create-readme", "c+", "/c+ 不得退化为 /c 误命中 create-readme"],
    ["open-item", "-o", "/-o 不得退化为 /o 误命中 open-item"],
    ["open-item", "+open", "/+open 不得退化为 /open 误命中 open-item"],
    ["open-item", "o---", "/o--- 不得退化为 /o 误命中 open-item"],
    ["open-item", "open...", "/open... 不得退化为 /open 误命中 open-item"],
    ["environment", ".env", "/.env 不得退化为 /env 误命中 environment"],
  ]) {
    assert.equal(rules.scoreSlashField(field, query), 0, msg);
  }
  assert.ok(rules.scoreSlashField("c++-guide", "c++") >= 44000, "/c++ 必须精确前缀命中 c++-guide");
  assert.ok(rules.scoreSlashField("learn-c++", "c++") >= 30000, "/c++ 必须命中词首 learn-c++");
  assert.ok(rules.scoreSlashField(".env-helper", ".env") >= 44000, "/.env 必须精确前缀命中 .env-helper");
  assert.ok(rules.scoreSlashField("open-item", "open-") >= 42000, "输入中途的单个尾连字符 /open- 仍须匹配 open-item");

  assert.deepEqual(rules.tokenizeSlashText("cafe\u0301Test"), ["café", "test"], "NFD 组合音标规范化后须保持在所属词内并正确按驼峰分词");
  assert.ok(rules.scoreSlashField("cafe\u0301-helper", "café") >= 44000, "NFD 目标名与 NFC 查询须等价前缀命中");
  assert.ok(rules.scoreSlashField("İfoo-bar", "bar") > 35000, "toLowerCase() 引起长度变化时不得错位丢失后方词首分");
  const hugeTarget = `${"a-".repeat(2000)}z`;
  const hugeT0 = performance.now();
  assert.ok(rules.scoreSlashField(hugeTarget, "a a") >= 2000, "2000 词目标运行迭代多词 DP 不得栈溢出");
  assert.ok(rules.scoreSlashField(hugeTarget, "aa") >= 2000, "2000 词目标运行迭代缩写 DP 不得栈溢出");
  assert.ok(performance.now() - hugeT0 < 200, "2000 词目标迭代 DP 必须快速完成");
});

test("参考 Codex App（TYyY）：原子芯片边界 minStart 透传、非折叠选区抑制与精确 pmFrom/pmTo 不误删紧邻芯片", async () => {
  const server = await getComposerSsrServer();
  const [pmPrompt, pmVendor, bridgeMod, handlersMod] = await Promise.all([
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    import("../assets/harness/vendor/prosemirror.esm.js"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
  ]);

  // 1) 前文[Browser]/ 第8种…（光标在 / 后）：readPmSlashSnapshot 投影 \uFFFC 截断在芯片后，触发空查询 /
  const chipBeforeSlashDoc = pmPrompt.buildDocFromParts("前文/ 第8种要加上试试", [{ name: "Browser", path: "/skills/browser/SKILL.md", _offset: 2 }]);
  const chipBeforeSlashState = pmVendor.EditorState.create({
    doc: chipBeforeSlashDoc,
    selection: pmVendor.TextSelection.create(chipBeforeSlashDoc, 5),
  });
  const snap1 = bridgeMod.computePromptSelectionSnapshotFromPmState(pmPrompt, chipBeforeSlashState, null, 0);
  assert.equal(snap1.caretOffset, 3);
  assert.equal(snap1.minStart, 2);
  assert.equal(snap1.empty, true);
  assert.equal(snap1.tokenOffsets?.has(2), true);
  const res1 = handlersMod.resolveComposerTriggerSnapshot({
    text: pmPrompt.docToPlainText(chipBeforeSlashDoc),
    selection: {
      caretOffset: snap1.caretOffset,
      selectionEnd: snap1.selectionEnd,
      empty: snap1.empty,
      minStart: snap1.minStart ?? null,
      tokenOffsets: snap1.tokenOffsets ?? null,
    },
    slashBlockedByQueued: false,
    hasSlashItems: true,
    hasWorkspaceFileLookup: false,
  });
  assert.deepEqual(res1.rawSlashQuery, { trigger: "/", query: "", raw: "", hasTrailingSpace: false, start: 2, end: 3 });

  // 2) [Browser] / 第8种…（截图场景）：芯片在开头、空格后输 /，后方含正文仍正常触发
  const leadingChipDoc = pmPrompt.buildDocFromParts(" / 第8种要加上试试", [{ name: "Browser", path: "/skills/browser/SKILL.md", _offset: 0 }]);
  const leadingChipState = pmVendor.EditorState.create({
    doc: leadingChipDoc,
    selection: pmVendor.TextSelection.create(leadingChipDoc, 4),
  });
  const snap2 = bridgeMod.computePromptSelectionSnapshotFromPmState(pmPrompt, leadingChipState, null, 0);
  const res2 = handlersMod.resolveComposerTriggerSnapshot({
    text: pmPrompt.docToPlainText(leadingChipDoc),
    selection: {
      caretOffset: snap2.caretOffset,
      selectionEnd: snap2.selectionEnd,
      empty: snap2.empty,
      minStart: snap2.minStart ?? null,
      tokenOffsets: snap2.tokenOffsets ?? null,
    },
    slashBlockedByQueued: false,
    hasSlashItems: true,
    hasWorkspaceFileLookup: false,
  });
  assert.deepEqual(res2.rawSlashQuery, { trigger: "/", query: "", raw: "", hasTrailingSpace: false, start: 1, end: 2 });

  // 3) 前文[Browser]@src：minStart 同步透传给 @ 查询，不因芯片塌缩成邮箱/单词内 @
  const atAfterChipDoc = pmPrompt.buildDocFromParts("前文@src", [{ name: "Browser", path: "/skills/browser/SKILL.md", _offset: 2 }]);
  const atAfterChipState = pmVendor.EditorState.create({
    doc: atAfterChipDoc,
    selection: pmVendor.TextSelection.atEnd(atAfterChipDoc),
  });
  const snap3 = bridgeMod.computePromptSelectionSnapshotFromPmState(pmPrompt, atAfterChipState, null, 0);
  const res3 = handlersMod.resolveComposerTriggerSnapshot({
    text: pmPrompt.docToPlainText(atAfterChipDoc),
    selection: {
      caretOffset: snap3.caretOffset,
      selectionEnd: snap3.selectionEnd,
      empty: snap3.empty,
      minStart: snap3.minStart ?? null,
      tokenOffsets: snap3.tokenOffsets ?? null,
    },
    slashBlockedByQueued: false,
    hasSlashItems: false,
    hasWorkspaceFileLookup: true,
  });
  assert.deepEqual(res3.rawAtQuery, { trigger: "@", query: "src", raw: "src", quoted: false, start: 2, end: 6 });

  // 4) 非折叠选区不触发 / 与 @；无原子节点时 tokenOffsets 返回空 Set 而非 null
  const rangeState = pmVendor.EditorState.create({
    doc: chipBeforeSlashDoc,
    selection: pmVendor.TextSelection.create(chipBeforeSlashDoc, 4, 6),
  });
  const snapRange = bridgeMod.computePromptSelectionSnapshotFromPmState(pmPrompt, rangeState, null, 0);
  assert.equal(snapRange.empty, false);
  const resRange = handlersMod.resolveComposerTriggerSnapshot({
    text: pmPrompt.docToPlainText(chipBeforeSlashDoc),
    selection: {
      caretOffset: snapRange.caretOffset,
      selectionEnd: snapRange.selectionEnd,
      empty: snapRange.empty,
      minStart: snapRange.minStart ?? null,
      tokenOffsets: snapRange.tokenOffsets ?? null,
    },
    slashBlockedByQueued: false,
    hasSlashItems: true,
    hasWorkspaceFileLookup: true,
  });
  assert.equal(resRange.rawSlashQuery, null);
  assert.equal(resRange.rawAtQuery, null);

  const plainDoc = pmPrompt.buildDocFromParts("/第8种", []);
  const plainState = pmVendor.EditorState.create({ doc: plainDoc, selection: pmVendor.TextSelection.create(plainDoc, 2) });
  const plainSnap = bridgeMod.computePromptSelectionSnapshotFromPmState(pmPrompt, plainState, null, 0);
  assert.ok(plainSnap.tokenOffsets instanceof Set && plainSnap.tokenOffsets.size === 0, "无原子节点时须返回空 Set 覆盖旧 React 偏移");

  // 5) 回退边界 resolveFallbackSlashMinStart 仅取严格小于光标的偏移，保障 /|[Browser] 正常触发
  assert.equal(handlersMod.resolveFallbackSlashMinStart(new Set([1]), 1), 0);
  assert.equal(handlersMod.resolveFallbackSlashMinStart(new Set([2]), 3), 2);
  const beforeChipRes = handlersMod.resolveComposerTriggerSnapshot({
    text: "/",
    selection: { caretOffset: 1, selectionEnd: 1, empty: true, minStart: null, tokenOffsets: null },
    slashBlockedByQueued: false,
    hasSlashItems: true,
    hasWorkspaceFileLookup: false,
    fallbackBoundaryOffsets: new Set([1]),
  });
  assert.deepEqual(beforeChipRes.rawSlashQuery, { trigger: "/", query: "", raw: "", hasTrailingSpace: false, start: 0, end: 1 });

  // 6) resolveExactLivePmQueryRange 在 前文[Browser]/|[Other] 与 /|[Other] 下精准限定 [pmFrom, pmTo]，不误删右侧芯片
  const betweenChipsDoc = pmPrompt.buildDocFromParts("前文/", [
    { name: "Browser", path: "/skills/browser/SKILL.md", _offset: 2 },
    { name: "Other", path: "/skills/other/SKILL.md", _offset: 3 },
  ]);
  const betweenChipsState = pmVendor.EditorState.create({
    doc: betweenChipsDoc,
    selection: pmVendor.TextSelection.create(betweenChipsDoc, 5),
  });
  assert.deepEqual(bridgeMod.resolveExactLivePmQueryRange(betweenChipsState, { queryStart: 2, queryEnd: 3 }), {
    queryStart: 2,
    queryEnd: 3,
    pmFrom: 4,
    pmTo: 5,
  });
  const slashBeforeChipDoc = pmPrompt.buildDocFromParts("/", [{ name: "Other", path: "/skills/other/SKILL.md", _offset: 1 }]);
  const slashBeforeChipState = pmVendor.EditorState.create({
    doc: slashBeforeChipDoc,
    selection: pmVendor.TextSelection.create(slashBeforeChipDoc, 2),
  });
  assert.deepEqual(bridgeMod.resolveExactLivePmQueryRange(slashBeforeChipState, { queryStart: 0, queryEnd: 1 }), {
    queryStart: 0,
    queryEnd: 1,
    pmFrom: 1,
    pmTo: 2,
  });
  // 非折叠选区不改写 range，且无 readPmSlashSnapshot 时安全回退（同时验证 atom leafText 不会被误计入偏移：截图 [Browser] /| 第8种…）
  const nonCollapsedRange = { queryStart: 2, queryEnd: 3 };
  assert.equal(bridgeMod.resolveExactLivePmQueryRange(rangeState, nonCollapsedRange), nonCollapsedRange);
  const leadingChipRange = bridgeMod.computePlainSelectionRangeFromPmState(leadingChipState, 0);
  assert.deepEqual(
    leadingChipRange,
    { start: 2, end: 2, empty: true },
    "[Browser] /| 第8种… 的纯文本光标偏移必须为 2（忽略 skillMention.spec.leafText 'Browser'），不能误算为 9",
  );
  const fallbackSnap = bridgeMod.computePromptSelectionSnapshotFromPmState(null, chipBeforeSlashState, null, 0);
  assert.equal(fallbackSnap.caretOffset, 3);
  assert.equal(fallbackSnap.minStart, undefined);
  assert.equal(fallbackSnap.tokenOffsets, undefined);
});

test("LP-0195：全局滚动条浅/深色配色、prefers-contrast: more 高对比度回退与侧栏右侧边距槽保护（搬自 conversation-pane-dom.test.mjs:5018-5253）", async () => {
  const tokensCss = loadHarnessCss();
  const workspaceCss = loadUiStylesheet("ui-workspace");
  const themeMod = await import("../assets/harness/features/appearance/theme.js");

  const declOf = (rule, prop) => rule?.declarations.findLast(d => d.prop === prop)?.value;
  const hasDecl = (rule, prop) => Boolean(rule?.declarations.some(d => d.prop === prop));

  // 1) tokens.css 顶层 @property --line-heavy 与浅/深色级联回退（OS 深色+手动浅色 / OS 浅色+手动深色）
  const lineHeavyProp = tokensCss.getProperties("--line-heavy")[0];
  assert.ok(lineHeavyProp, "tokens.css 必须顶层注册 @property --line-heavy");
  assert.equal(lineHeavyProp.declarations.get("syntax"), '"<color>"');
  assert.equal(lineHeavyProp.declarations.get("inherits"), "true");
  assert.equal(lineHeavyProp.declarations.get("initial-value"), "rgba(31, 31, 31, 0.117)");

  const lightRootRule = tokensCss.findRules(":root", { media: null }).find(r => hasDecl(r, "--line-heavy"));
  assert.ok(lightRootRule, "tokens.css :root 必须声明默认浅色滚动条配色令牌");
  assert.equal(declOf(lightRootRule, "--line-heavy"), "rgba(31, 31, 31, 0.117)");
  assert.equal(declOf(lightRootRule, "--scrollbar-thumb"), "var(--line)");
  assert.equal(declOf(lightRootRule, "--scrollbar-thumb-hover"), "var(--line-heavy)");

  const bareDarkMediaRoot = tokensCss.findRules(":root", { media: /prefers-color-scheme:\s*dark/ }).find(r => hasDecl(r, "--line-heavy"));
  assert.equal(bareDarkMediaRoot, undefined, "prefers-color-scheme:dark 下的裸 :root 不得写 --line-heavy，避免覆盖手动 data-theme=light");

  const darkOsAutoRule = tokensCss
    .findRules(':root:not([data-theme="light"])', { media: /prefers-color-scheme:\s*dark/ })
    .find(r => hasDecl(r, "--line-heavy"));
  assert.ok(darkOsAutoRule, 'prefers-color-scheme:dark 必须仅在 :root:not([data-theme="light"]) 下覆写深色 --line-heavy');
  assert.equal(declOf(darkOsAutoRule, "--line-heavy"), "rgba(237, 237, 237, 0.156)");

  const manualDarkRule = tokensCss.findRules(':root[data-theme="dark"]', { media: null }).find(r => hasDecl(r, "--line-heavy"));
  assert.ok(manualDarkRule, 'OS 浅色 + 手动 data-theme=dark 必须通过 :root[data-theme="dark"] 回落深色 --line-heavy');
  assert.equal(declOf(manualDarkRule, "--line-heavy"), "rgba(237, 237, 237, 0.156)");

  // 2) workspace.css 全局 0 特指度默认/悬停独立配色与 prefers-contrast: more 系统高对比度回退
  const defaultScrollRule = workspaceCss.findRules(":where(*)", { media: null }).at(-1);
  const hoverScrollRule = workspaceCss.findRules(":where(*:hover, *:active)", { media: null }).at(-1);
  assert.ok(defaultScrollRule, "workspace.css 必须声明 0 特指度 :where(*) 默认滚动条配色");
  assert.equal(declOf(defaultScrollRule, "scrollbar-color"), "var(--scrollbar-thumb, var(--line)) transparent");
  assert.ok(hoverScrollRule && hoverScrollRule.order > defaultScrollRule.order, "悬停/激活规则必须位于默认规则之后且不污染未悬停兄弟容器");
  assert.equal(declOf(hoverScrollRule, "scrollbar-color"), "var(--scrollbar-thumb-hover, var(--line-heavy, var(--line))) transparent");

  const highContrastDefault = workspaceCss.findRules(":where(*)", { media: /prefers-contrast:\s*more/ }).at(-1);
  const highContrastHover = workspaceCss.findRules(":where(*:hover, *:active)", { media: /prefers-contrast:\s*more/ }).at(-1);
  assert.ok(highContrastDefault && highContrastHover, "workspace.css 必须在 @media (prefers-contrast: more) 下声明高对比度滚动条规则");
  assert.ok(highContrastDefault.order > hoverScrollRule.order, "prefers-contrast: more 必须位于普通配色之后以覆盖透明轨道");
  assert.equal(declOf(highContrastDefault, "scrollbar-color"), "CanvasText Canvas");
  assert.equal(declOf(highContrastHover, "scrollbar-color"), "CanvasText Canvas");

  const webkitTrackRule = workspaceCss.findRules("::-webkit-scrollbar-track", { media: null }).at(-1);
  assert.equal(declOf(webkitTrackRule, "background"), "transparent", "滚动条轨道必须保持透明");

  // 3) theme.js 运行时计算浅/深色 --line 与 --line-heavy（对齐 Codex App 悬停加重）
  const darkPalette = themeMod.appearanceThemeColors("dark", { background: "#171717", foreground: "#ededed", accent: "#ededed", contrast: 60 });
  const lightPalette = themeMod.appearanceThemeColors("light", { background: "#ffffff", foreground: "#1f1f1f", accent: "#171717", contrast: 60 });
  assert.ok(darkPalette.line && darkPalette["line-heavy"] && darkPalette["line-heavy"] !== darkPalette.line);
  assert.ok(lightPalette.line && lightPalette["line-heavy"] && lightPalette["line-heavy"] !== lightPalette.line);

  // 4) 侧栏滚动条落入右侧 12px 边距槽、零横向跳动与桌面折叠态 offsetWidth<=0 保护
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  const recentSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/SidebarRecentView.tsx"), "utf8");
  assert.match(sidebarSrc, /-mr-\[12px\]/, "会话栏滚动容器必须通过 -mr-[12px] 贴合侧栏右内边界");
  assert.match(sidebarSrc, /\[scrollbar-gutter:stable\]\s+pr-\[max\(0px,calc\(12px-var\(--sidebar-scrollbar-width,0px\)\)\)\]/);
  assert.match(recentSrc, /\[scrollbar-gutter:stable\]\s+pr-\[max\(0px,calc\(12px-var\(--sidebar-scrollbar-width,0px\)\)\)\]/);
  assert.match(
    sidebarSrc,
    /if\s*\(panel\.offsetWidth\s*<=\s*0\)\s*return;/,
    "桌面折叠态外层 offsetWidth<=0 必须跳过测量，不得误覆写 --sidebar-scrollbar-width",
  );
});

test("[LP-0155] creationLocationText 实例目录为空数组时回退 session.claudeWslDistribution 显示「在 WSL（<distro>）创建会话」", async () => {
  const stateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const instMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/instances.ts");
  const prevSession = stateMod.session;
  try {
    stateMod.setSession({ ...(prevSession || {}), claudeWslDistribution: "Ubuntu-24.04", claudeInstanceId: "claude:wsl:default" });
    assert.equal(instMod.creationLocationText("claude:wsl:default", []), "在 WSL（Ubuntu-24.04）创建会话");
  } finally {
    stateMod.setSession(prevSession);
  }
});

test("[LP-0534] buildComposerFormSurfaceProps 须向 autocomplete 透传 selectedSkills 以排除已选 Skill", async () => {
  const server = await getComposerSsrServer();
  const { buildComposerFormSurfaceProps } = await server.ssrLoadModule("/src/workspace/conversation/PromptComposerControls.tsx");
  const skills = [{ name: "audit", path: "/skills/audit/SKILL.md" }];
  const surface = buildComposerFormSurfaceProps({
    props: { paneId: "p-534", text: "", onTextChange: () => {}, skills, slashItems: [] },
    handlers: {
      autocompleteMenuId: "ac-534",
      activeTriggerQuery: null,
      autocompleteIndex: 0,
      setAutocompleteIndex: () => {},
      handleSelectSlashItem: () => {},
      handleSelectFileMention: () => {},
    },
    isDisabled: false,
    isPromptDisabled: false,
    isAttachmentLocked: false,
    allowStagedVideoPreview: false,
    projectNameById: new Map(),
    pmHostRef: { current: null },
    placeholder: "",
    compactForDock: false,
    lineCount: 1,
  });
  assert.equal(surface.autocomplete.selectedSkills, skills, "LP-0534：buildComposerFormSurfaceProps 必须向 autocomplete 透传 selectedSkills");
});

test("[LP-0141] sessionStorage['elves-input-owner'] 不匹配时 saveDraft 与 deleteDraft 均拦截禁止覆盖或删除他页草稿", async () => {
  const { createDraftPersistenceAdapter } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const store = new Map();
  const backing = {
    get: async k => store.get(k) ?? null,
    set: async (k, v) => {
      store.set(k, v);
    },
    remove: async k => {
      store.delete(k);
    },
  };
  let owner = "scope-a";
  const adapter = createDraftPersistenceAdapter(backing, "elves:drafts:v2", {
    sessionStorage: { getItem: k => (k === "elves-input-owner" ? owner : null) },
  });
  await adapter.saveDraft("scope-a", "t-141", { text: "KEEP_ME" });
  owner = "lpv-foreign-owner";
  await adapter.saveDraft("scope-a", "t-141", { text: "SHOULD_NOT_OVERWRITE" });
  await adapter.deleteDraft("scope-a", "t-141");
  const saved = JSON.parse(store.get("elves:drafts:v2:draft:scope-a:t-141") || "{}");
  assert.equal(saved.text, "KEEP_ME", "LP-0141：owner 不匹配时 saveDraft 与 deleteDraft 均不得覆写或删除原草稿");
});

test("[LP-0257] 冷切实例无内存缓存时 modelsLoading 判定为 true 避免首帧闪现「模型信息暂不可用」，热缓存命中直接返回 false", async () => {
  const helperMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModelHelpers.ts");
  assert.equal(typeof helperMod.resolvePromptComposerModelsLoading, "function", "LP-0257：须导出 resolvePromptComposerModelsLoading");
  assert.equal(
    helperMod.resolvePromptComposerModelsLoading({ modelsCount: 0, paneCatalog: null, modelLoadError: "", hasTarget: true }),
    true,
    "无内存缓存且无错误首帧须判定加载中，避免闪现模型信息暂不可用",
  );
  assert.equal(
    helperMod.resolvePromptComposerModelsLoading({ modelsCount: 2, paneCatalog: null, modelLoadError: "", hasTarget: true }),
    false,
    "已有内存热缓存目录时 0ms 展示模型名且不闪加载态",
  );
  // UI-012：已有可用模型目录期间触发后台静默刷新（paneCatalog.promise 非空）不得将底部模型区重新打回加载态
  assert.equal(
    helperMod.resolvePromptComposerModelsLoading({
      modelsCount: 2,
      paneCatalog: { promise: Promise.resolve(), loadedAt: 1000 },
      modelLoadError: "",
      hasTarget: true,
    }),
    false,
    "UI-012：已有可用模型目录时后台静默刷新 promise 在途不得触发 modelsLoading",
  );
  // 冷实例或硬驱逐清空目录（modelsCount=0）且请求在途时仍须显示加载态
  assert.equal(
    helperMod.resolvePromptComposerModelsLoading({
      modelsCount: 0,
      paneCatalog: { promise: Promise.resolve(), loadedAt: 0 },
      modelLoadError: "",
      hasTarget: true,
    }),
    true,
    "UI-012：冷实例或硬驱逐无目录且请求在途时仍须判定加载中",
  );
  assert.equal(
    helperMod.resolvePromptComposerModelsLoading({
      modelsCount: 0,
      paneCatalog: { promise: null, loadedAt: 1000 },
      modelLoadError: "",
      hasTarget: true,
    }),
    false,
    "已完成读取且确为空目录时不再停留加载态",
  );
});

test("[UI-012] 新建会话发送成功切入正式会话瞬间在 thread 回包前保留原非默认实例，切走或回包后绝不串用", async () => {
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const multiInstances = [
    { id: "claude:local", backend: "claude", enabled: true, connected: true, label: "Claude 本机" },
    { id: "claude:wsl:us", backend: "claude", enabled: true, connected: true, label: "Claude WSL" },
  ];
  const handover = { threadId: "claude-new-1", backend: "claude", instanceId: "claude:wsl:us" };

  // 1) 新建提交成功后 thread 详情尚未回包：严格命中 threadId 时保留非默认实例 claude:wsl:us，不回退到首个实例 claude:local
  const duringHandover = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "claude-new-1",
    thread: null,
    selectedInstanceId: "claude:wsl:us",
    pendingCreatedThread: handover,
    instances: multiInstances,
  });
  assert.equal(duringHandover.backend, "claude");
  assert.equal(duringHandover.instanceId, "claude:wsl:us", "新建切入对应 thread 详情回包前须保留原非默认实例");
  assert.equal(duringHandover.instanceEnabled, true);

  // 2) 切换到其他未加载会话时绝不串用上一个新建会话的 pendingCreatedThread
  const switchedOther = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "claude-other-2",
    thread: null,
    selectedInstanceId: "claude:wsl:us",
    pendingCreatedThread: handover,
    instances: multiInstances,
  });
  assert.equal(switchedOther.instanceId, "claude:local", "切到其他未加载会话不得串用旧新建交接实例");

  // 3) 真实 thread 详情回包后优先以服务端真值为准
  const afterThreadLoaded = rootMod.resolveMainComposerInstanceState({
    creating: false,
    selectedThreadId: "claude-new-1",
    thread: { id: "claude-new-1", backend: "claude", instanceId: "claude:local" },
    selectedInstanceId: "claude:wsl:us",
    pendingCreatedThread: handover,
    instances: multiInstances,
  });
  assert.equal(afterThreadLoaded.instanceId, "claude:local", "服务端真实 thread.instanceId 到达后须优先使用真值");
});

test("[attachments-submit] 粘贴/添加的图片与文件草稿须序列化为服务端严格白名单载荷并在回执后匹配清空", async () => {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const attHelpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachmentsHelpers.ts");
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  const stagedSlot = { id: "43d8fd3e-4ca4-48d1-bf12-6677d5dee751", index: 0, entries: 1 };
  const stagedImg = {
    id: `staged-image:${stagedSlot.id}:0:unified`,
    kind: "staged-image",
    name: "image.png",
    mime: "image/png",
    sizeBytes: 72347,
    previewUrl: `/api/input-files/${stagedSlot.id}/0/image`,
    staged: { ...stagedSlot, extraFieldMustStrip: true },
    legacyDesktop: false,
  };
  const inlineImg = {
    id: "inline-img-1",
    kind: "image",
    name: "clip.png",
    mime: "image/png",
    sizeBytes: 68,
    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    width: 1,
    height: 1,
  };
  const stagedFile = {
    id: "staged-file:batch-1:0",
    kind: "file",
    name: "notes.txt",
    mime: "text/plain",
    sizeBytes: 256,
    staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 },
  };
  const inlineTextFile = {
    id: "pasted-txt-1",
    kind: "file",
    name: "pasted-text-1.txt",
    mime: "text/plain",
    sizeBytes: 5,
    files: [{ path: "pasted-text-1.txt", data: Buffer.from("hello").toString("base64"), extra: "strip" }],
    directories: [],
  };
  const stagedVideo = {
    id: "staged-video:batch-2:0",
    kind: "video",
    name: "demo.mp4",
    mime: "video/mp4",
    sizeBytes: 4096,
    previewUrl: "/api/input-files/22222222-2222-4222-8222-222222222222/0/video",
    posterUrl: "/api/input-files/22222222-2222-4222-8222-222222222222/0/video/poster",
    staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 },
  };
  const remoteImg = {
    id: "remote-1",
    kind: "image",
    name: "old.png",
    mime: "image/png",
    isRemote: true,
    remoteKind: "remote",
    source: "inline:old",
  };

  // 1) 单源序列化严格遵守 Rust #[serde(deny_unknown_fields)] 字段白名单，剥离 UI 字段并归并 video -> file、跳过 remote 占位项
  const serializedImages = attHelpersMod.serializeComposerImagesPayload([stagedImg, inlineImg, remoteImg]);
  assert.deepEqual(serializedImages, [
    { name: "image.png", mime: "image/png", size: 72347, staged: stagedSlot },
    { name: "clip.png", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=", size: 68 },
  ]);
  const serializedFiles = attHelpersMod.serializeComposerFilesPayload([stagedFile, inlineTextFile, stagedVideo]);
  assert.deepEqual(serializedFiles, [
    { kind: "file", name: "notes.txt", size: 256, staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 } },
    {
      kind: "file",
      name: "pasted-text-1.txt",
      size: 5,
      files: [{ path: "pasted-text-1.txt", data: Buffer.from("hello").toString("base64") }],
      directories: [],
    },
    { kind: "file", name: "demo.mp4", size: 4096, staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 } },
  ]);

  // 2) 主面板完整提交流程：PromptSubmitPayload 仅带 attachments -> buildMainSubmitDraftPayload -> submitMessage
  //    分别覆盖已有会话 send 与新建会话 create，验证发出请求体包含精确 images/files 且回执后 matchingDraft 匹配清空
  const sentRequests = [];
  const fx = await createSendAuxTestFixture({
    callImpl: async (reqPath, payload) => {
      sentRequests.push({ reqPath, payload });
      if (reqPath === "/api/action/create") {
        return { state: "completed", result: { ok: true, threadId: "antigravity-created-img" } };
      }
      return { state: "completed", result: { ok: true, threadId: "antigravity-thread-img", turnId: "turn-img-1" } };
    },
  });
  const fullCaps = {
    unifiedStagedInputs: true,
    localFileInput: true,
    imageInput: true,
    antigravityImageInput: true,
    sessionSendMode: true,
  };
  const sendDraftPayload = rootMod.buildMainSubmitDraftPayload({
    payload: {
      text: "增加轻微透明",
      disposition: "direct",
      modelId: "gemini-4-neon-high",
      reasoningEffort: "high",
      permissionMode: "default",
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [stagedImg, stagedFile],
      goalMode: false,
      scheduledAtMs: null,
    },
    creating: false,
    activeBackend: "antigravity",
    capabilities: fullCaps,
    fastModeEnabled: false,
    compacting: false,
  });
  const sendOutcome = await fx.composer.submitMessage(
    rootMod.buildMainSubmitMessageInput({
      ownerKey: "main",
      creating: false,
      threadId: "antigravity-thread-img",
      backend: "antigravity",
      instanceId: "antigravity:local",
      instanceEnabled: true,
      capabilities: fullCaps,
      draft: sendDraftPayload,
      connected: true,
      deleting: false,
      editingMessage: false,
      editingQueued: false,
      fastSaving: false,
      hasPendingReceipt: false,
      attachmentsLoading: false,
      quotaLimited: false,
    }),
  );
  assert.equal(sendOutcome.status, "completed");
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0].reqPath, "/api/action/send");
  assert.deepEqual(sentRequests[0].payload.images, [{ name: "image.png", mime: "image/png", size: 72347, staged: stagedSlot }]);
  assert.deepEqual(sentRequests[0].payload.files, [
    { kind: "file", name: "notes.txt", size: 256, staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 } },
  ]);

  // 回执结案：未改草稿时 matchingDraft 为 true 并清空；发后增删附件时返回 false 保护新草稿
  const originalDraft = {
    text: "增加轻微透明",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [stagedImg, stagedFile],
    goalMode: false,
    scheduledAtMs: null,
  };
  assert.equal(composerMod.matchingDraft(originalDraft, sendOutcome.submittedPayload, originalDraft), true, "含暂存图与文件的原草稿发送成功后必须匹配清空");
  assert.equal(
    composerMod.matchingDraft({ ...originalDraft, attachments: [stagedImg, inlineImg, stagedFile] }, sendOutcome.submittedPayload, originalDraft),
    false,
    "发送期间新增内联图后不得误清草稿",
  );
  const target = {
    creating: false,
    threadId: "antigravity-thread-img",
    authEpoch: 1,
    authScope: "scope-aux",
    projectId: null,
    backend: "antigravity",
    instanceId: "antigravity:local",
  };
  assert.equal(
    rootMod.reconcileSubmitOutcomeDraftUpdate({
      sentTarget: target,
      currentTarget: target,
      outcome: sendOutcome,
      currentDraft: originalDraft,
      submittedDraft: originalDraft,
    }).action,
    "clear",
  );

  // 3) 侧边会话与新建会话：纯粘贴内联图片无文本也能正常携带 images 发出，且无文件时不带空 files 字段
  const sideOutcome = await fx.composer.submitMessage({
    ownerKey: "side:antigravity-thread-img",
    isSidePanel: true,
    creating: false,
    threadId: "antigravity-thread-img",
    backend: "antigravity",
    instanceId: "antigravity:local",
    capabilities: fullCaps,
    connected: true,
    draft: {
      text: "",
      attachments: [inlineImg],
      model: "gemini-4-neon-high",
    },
  });
  assert.equal(sideOutcome.status, "completed");
  assert.equal(sentRequests.length, 2);
  assert.deepEqual(sentRequests[1].payload.images, [{ name: "clip.png", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=", size: 68 }]);
  assert.equal("files" in sentRequests[1].payload, false, "无文件附件时不得发送空 files 字段");

  const createOutcome = await fx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    capabilities: fullCaps,
    connected: true,
    draft: {
      text: "首条带图新建",
      attachments: [stagedImg],
    },
  });
  assert.equal(createOutcome.status, "completed");
  assert.equal(sentRequests.length, 3);
  assert.equal(sentRequests[2].reqPath, "/api/action/create");
  assert.deepEqual(sentRequests[2].payload.images, [{ name: "image.png", mime: "image/png", size: 72347, staged: stagedSlot }]);

  // 4) 慢回执（pending -> completed）经 pollPendingReceipt 结案时通知宿主清理仍匹配的实时草稿，改稿后不误清
  const clearHookCalls = [];
  const slowFx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/create") {
        return { state: "pending", result: { ok: true } };
      }
      if (reqPath.startsWith("/api/receipts/")) {
        return { state: "completed", result: { ok: true, threadId: "antigravity-slow-1" } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  slowFx.composer.setRuntimeHooks({
    onClearSubmittedDraft: params => clearHookCalls.push(params),
  });
  const pendingOutcome = await slowFx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    capabilities: fullCaps,
    connected: true,
    draft: {
      text: "慢创建带图",
      attachments: [stagedImg, stagedVideo],
    },
  });
  assert.equal(pendingOutcome.status, "pending");
  const polled = await slowFx.composer.pollPendingReceipt("main", pendingOutcome.receiptId);
  assert.equal(polled.state, "completed");
  assert.equal(clearHookCalls.length, 1);
  assert.equal(clearHookCalls[0].creating, true);
  assert.equal(clearHookCalls[0].threadId, "antigravity-slow-1");
  const liveDraft = {
    text: "慢创建带图",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [stagedImg, stagedVideo],
    goalMode: false,
    scheduledAtMs: null,
  };
  assert.equal(composerMod.isMatchingSubmittedPendingDraft(liveDraft, clearHookCalls[0].submittedDraft), true);
  assert.equal(composerMod.isMatchingSubmittedPendingDraft({ ...liveDraft, text: "已修改新文字" }, clearHookCalls[0].submittedDraft), false);
});

test("[UI-023] 会话渲染已编辑文件时机、引用图标统一、暂停队列配色、状态版本号、慢回执静默与新建预检回归", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const projectorsMod = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const userLayerPartsMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageLayerParts.tsx");
  const staticQuotesMod = await server.ssrLoadModule("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
  const instanceSelectMod = await server.ssrLoadModule("/src/pages/settings/shared/InstanceSelectField.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const liveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");

  // 1) EditedFilesSummaryCard：流式思考/工具调用中途（无最终回复或未进入 final_answer）不提前渲染，进入 final_answer 或轮次结束后渲染
  const midTurnItems = [
    { id: "u-1", type: "userMessage", content: [{ type: "text", text: "重构文件" }] },
    { id: "fc-1", type: "fileChange", status: "completed", changes: [{ path: "src/a.ts", kind: "update", status: "completed", diff: "@@ -1 +1 @@\n-a\n+b" }] },
    { id: "r-1", type: "reasoning", summary: ["思考中"], status: "inProgress" },
  ];
  const midTurnProjected = projectorsMod.projectTurnsToTranscript([{ id: "turn-mid", status: "inProgress", items: midTurnItems }], { threadId: "t-ui023" });
  assert.equal(
    midTurnProjected.some(it => it.kind === "editedFilesSummary"),
    false,
    "执行中途尚未产生最终回复时不得提前显示已编辑文件汇总卡",
  );

  const streamingCommentaryProjected = projectorsMod.projectTurnsToTranscript(
    [
      {
        id: "turn-mid",
        status: "inProgress",
        items: [...midTurnItems, { id: "a-mid", type: "agentMessage", phase: "commentary", text: "正在继续检查", status: "inProgress" }],
      },
    ],
    { threadId: "t-ui023" },
  );
  assert.equal(
    streamingCommentaryProjected.some(it => it.kind === "editedFilesSummary"),
    false,
    "执行中途 commentary 中间播报阶段不得提前显示已编辑文件汇总卡",
  );

  const finalAnswerStreamingProjected = projectorsMod.projectTurnsToTranscript(
    [
      {
        id: "turn-mid",
        status: "inProgress",
        items: [...midTurnItems, { id: "a-final", type: "agentMessage", phase: "final_answer", text: "已完成修改", status: "inProgress" }],
      },
    ],
    { threadId: "t-ui023" },
  );
  assert.equal(
    finalAnswerStreamingProjected.some(it => it.kind === "editedFilesSummary"),
    true,
    "进入 final_answer 最终回复阶段时应显示已编辑文件汇总卡",
  );

  // 2) 引用图标单一真源：resolveQuoteIconMeta 与行内短引用 enhanceInlineQuoteElements 统一图标规格
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q1", kind: "file", sourcePath: "docs/spec.md" }), {
    name: "code",
    colorClass: "text-accent-text",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q1b", kind: "workspaceFile", sourcePath: "docs/spec.md" }), {
    name: "file",
    colorClass: "text-accent-text",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q1c", kind: "workspaceFile", sourcePath: "docs", fileKind: "folder" }), {
    name: "folder",
    colorClass: "text-accent-text",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q1d", kind: "doc", sourcePath: "docs/spec.md" }), {
    name: "file",
    colorClass: "text-muted",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q2", kind: "diff", sourcePath: "src/app.ts" }), {
    name: "fileChange",
    colorClass: "text-warning-text",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q3", kind: "code", text: "const x = 1;" }), {
    name: "code",
    colorClass: "text-accent-text",
  });
  assert.deepEqual(userLayerPartsMod.resolveQuoteIconMeta({ id: "q4", kind: "message", role: "error", text: "报错" }), {
    name: "quote",
    colorClass: "text-danger-text",
  });
  assert.equal(typeof staticQuotesMod.enhanceInlineQuoteElements, "function");

  // 3) 消息队列暂停后：排队行无琥珀告警底色/降透，行内「重试」按钮保持基线 text-muted
  const pausedQueueHtml = renderToStaticMarkup(
    React.createElement(queueMod.QueueSection, {
      backend: "antigravity",
      items: [{ id: "qm-1", text: "排队待发消息", paused: true, manualPaused: true }],
      queuePaused: true,
      active: false,
      readOnly: false,
      busy: false,
      connected: true,
    }),
  );
  assert.equal(pausedQueueHtml.includes("var(--warning)_6%"), false, "暂停后排队项不得叠加暖琥珀底色");
  assert.equal(pausedQueueHtml.includes("text-warning-text"), false, "暂停后排队项重试按钮不得使用亮橙告警文字色");

  // 4) setTranscriptChecking 仅推进 turnsRev，严禁推进 statusRev 干扰 reloadThread 的 runtimeChanged 判定
  const liveStore = liveStoreMod.createThreadLiveStore();
  liveStore.getState().ingestStatus("t-rev", { status: "active", updatedAt: 100 });
  const statusRevBefore = liveStore.getState().byThreadId["t-rev"].statusRev;
  const turnsRevBefore = liveStore.getState().byThreadId["t-rev"].turnsRev;
  liveStore.getState().setTranscriptChecking("t-rev", true);
  assert.equal(liveStore.getState().byThreadId["t-rev"].statusRev, statusRevBefore, "setTranscriptChecking 严禁递增 statusRev");
  assert.equal(liveStore.getState().byThreadId["t-rev"].turnsRev, turnsRevBefore + 1, "setTranscriptChecking 应递增 turnsRev");

  // 5) 202 pending 慢回执返回 suppressNotice=true（防误弹红色「操作结果待确认」Toast），且隐藏防闪现期 isPendingReceiptVisibleInBanner=false
  const pendingFx = await createSendAuxTestFixture({
    callImpl: async () => ({ state: "pending", result: { ok: true } }),
  });
  const slowOut = await pendingFx.composer.submitMessage({
    ownerKey: "main",
    creating: false,
    threadId: "antigravity-slow-msg",
    backend: "antigravity",
    instanceId: "antigravity:local",
    connected: true,
    draft: { text: "测试慢回执静默" },
  });
  assert.equal(slowOut.status, "pending");
  assert.equal(slowOut.error, "操作结果待确认");
  assert.equal(slowOut.suppressNotice, true, "202 pending 正常在途回执必须静默不弹错误 Toast");
  assert.equal(pendingFx.notices.length, 0, "202 pending 正常在途回执不得经 onNotice 弹出错误提示");
  const hiddenSendingEntry = {
    receiptId: "r-hidden",
    clientMessageId: "c-hidden",
    action: "send",
    state: "sending",
    startedAtMs: Date.now(),
    feedbackReady: false,
  };
  assert.equal(
    rootMod.isPendingReceiptVisibleInBanner(hiddenSendingEntry, { currentDeviceId: "dev-1", backend: "antigravity" }),
    false,
    "尚未到达可见门槛的隐藏 sending 回执不得直接触发无横幅门禁死锁",
  );
  assert.equal(
    rootMod.isPendingReceiptVisibleInBanner({ ...hiddenSendingEntry, state: "unknown" }, { currentDeviceId: "dev-1", backend: "antigravity" }),
    true,
    "已进入 unknown 可见横幅态的回执必须正常激活待确认门禁",
  );

  // 6) 新建 AGY/Claude 会话发前预检权限返回 { error } 对象时必须弹出明确错误提示，不得无提示静默取消
  const permErrFx = await createSendAuxTestFixture({
    callImpl: async () => ({ state: "completed", result: { ok: true, threadId: "never-called" } }),
  });
  const permErrOut = await permErrFx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    backend: "antigravity",
    instanceId: "antigravity:wsl:wsl-cc-us",
    connected: true,
    capabilities: { sessionPermissions: true },
    rememberedNewChat: { model: "gemini-4-helium", reasoningEffort: "high", permissionMode: "autoEdit" },
    loadModelsForCreate: async () => ({ models: [{ id: "gemini-4-helium" }], loadedAt: 1000 }),
    loadPermissionsForCreate: async () => ({ error: "会话实例暂不可用，请重新检测" }),
    draft: { text: "新建发送预检失败显式报错" },
  });
  assert.equal(permErrOut.status, "cancelled");
  assert.equal(permErrOut.suppressNotice, true, "cancelPreSend 已主动调用 onNotice 提示，返回值 suppressNotice=true 防调用方重复弹窗");
  assert.equal(permErrFx.notices.length, 1, "预读实例权限命中错误缓存时必须经 onNotice 显式弹出错误提示");
  assert.equal(permErrFx.notices[0].isError, true);
  assert.match(String(permErrFx.notices[0].message || ""), /无法确认 Antigravity 新会话设置：会话实例暂不可用，请重新检测/);
  assert.match(String(permErrOut.error || ""), /无法确认 Antigravity 新会话设置：会话实例暂不可用，请重新检测/);

  // 7) 设置页实例选择器冷启动未加载完目录时，fallback 选项应展示人类可读品牌名而非裸 ID
  const fallbackSelectHtml = renderToStaticMarkup(
    React.createElement(instanceSelectMod.InstanceSelectField, {
      instances: [],
      value: "antigravity:local",
      onValueChange: () => {},
    }),
  );
  assert.equal(fallbackSelectHtml.includes("Antigravity"), true, "冷启动兜底选项应格式化为可读品牌名 Antigravity");

  // 8) 同轮两条同名无本地路径外部多模态附件须保留为双只读胶囊，不得因空 path 去重吞掉第二张
  const dupExternalCapsules = userLayerPartsMod.collectUserFileCapsules({
    id: "u-dup-ext-media",
    role: "user",
    attachments: [
      { kind: "file", name: "image-1.png", path: "" },
      { kind: "file", name: "image-1.png", path: "" },
    ],
  });
  assert.equal(dupExternalCapsules.length, 2, "两条同名无路径附件必须全部保留");
  assert.notEqual(dupExternalCapsules[0].key, dupExternalCapsules[1].key, "无路径外部附件 key 必须带下标唯一区分");
  const dupStripHtml = renderToStaticMarkup(
    React.createElement(userLayerPartsMod.UserFileAttachmentsStrip, {
      files: dupExternalCapsules,
      onOpenFileLink: () => {},
    }),
  );
  assert.equal((dupStripHtml.match(/<span[^>]*data-role="user-file-capsule"/g) ?? []).length, 2, "同名无路径附件应渲染两个只读 span 胶囊");
  assert.equal(dupStripHtml.includes("<button"), false, "无路径附件胶囊即使传入 onOpenFileLink 也绝不能渲染为按钮");
});

test("侧边会话显示文档流 Token 统计栏时收敛 .composer-area 20px 底边距并移除多余 pt-0.5", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  const { ComposerFooterBar } = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");

  const sampleMetrics = {
    source: "antigravity",
    turnId: "turn-1",
    tokensPerSecond: 134,
    steps: 1,
    turnTokens: 371000,
    totalTokens: 371000,
  };
  const sidePane = createConversationPaneIdentity({ paneId: "side-pane-1", paneKind: "side", threadId: "side-1", backend: "antigravity" });
  const mainPane = createConversationPaneIdentity({ paneId: "main-pane-1", paneKind: "main", threadId: "main-1", backend: "antigravity" });

  const renderDock = propsOverride =>
    renderToStaticMarkup(
      React.createElement(ConversationDockStage, {
        props: {
          pane: sidePane,
          items: [],
          connected: true,
          ...propsOverride,
        },
        currentDockMode: "card",
        updateDockMode: () => {},
        dispatchDockEvent: () => {},
        effectiveApprovals: [],
        effectiveQuestions: [],
        effectiveElicitations: [],
        hasActiveDock: false,
        compactComposerForDock: false,
        onSubmitPrompt: () => {},
        onPreviewAttachmentImage: () => {},
      }),
    );

  // 1) 侧边有统计且可编辑 -> 收敛 bottom padding 为 safe-area-bottom，避免叠加顶高编辑框
  const sideWithMetricsHtml = renderDock({ composerMetrics: sampleMetrics });
  assert.match(sideWithMetricsHtml, /data-side-footer-in-flow="true"/, "侧边有可展示统计时须标记 data-side-footer-in-flow");
  assert.match(sideWithMetricsHtml, /pb-\[var\(--safe-area-bottom,0px\)\]/, "侧边有统计时须将 .composer-area 底边距收敛为 safe-area-bottom");
  assert.doesNotMatch(
    sideWithMetricsHtml,
    /data-role="composer-area"[^>]*pb-\[calc\(20px\+var\(--safe-area-bottom,0px\)\)\]/,
    "侧边有统计时不得同时保留 20px 底边距",
  );

  // 2) 侧边无统计 / 过期 / 外部占用 -> 保持原 20px 底边距
  for (const [label, extra] of [
    ["无统计", { composerMetrics: null }],
    ["过期只读", { composerMetrics: sampleMetrics, sideExpiredMode: "expired" }],
    ["外部占用", { composerMetrics: sampleMetrics, externalWriter: true }],
  ]) {
    const html = renderDock(extra);
    assert.doesNotMatch(html, /data-side-footer-in-flow="true"/, `侧边${label}态不得撤掉底边距`);
    assert.match(html, /data-role="composer-area"[^>]*pb-\[calc\(20px\+var\(--safe-area-bottom,0px\)\)\]/, `侧边${label}态须保留 20px 底边距`);
  }

  // 3) 主会话有统计 -> 保持原 20px 底边距 + 绝对定位底栏
  const mainWithMetricsHtml = renderDock({ pane: mainPane, composerMetrics: sampleMetrics });
  assert.doesNotMatch(mainWithMetricsHtml, /data-side-footer-in-flow="true"/, "主会话底栏绝对定位，不得撤掉 20px 底边距");
  assert.match(
    mainWithMetricsHtml,
    /data-role="composer-area"[^>]*pb-\[calc\(20px\+var\(--safe-area-bottom,0px\)\)\]/,
    "主会话须保留 20px 底边距供绝对定位底栏复用",
  );

  // 4) ComposerFooterBar 侧边单行无 pt-0.5（严格 20px 与主会话齐平），主会话保持 absolute top-full h-[20px]
  const sampleQuota = {
    backend: "claude",
    windows: [
      { key: "five_hour", short: "5h", label: "5小时", remainingPercent: 60 },
      { key: "seven_day", short: "7d", label: "7天", remainingPercent: 48 },
    ],
  };
  const sideFooterHtml = renderToStaticMarkup(React.createElement(ComposerFooterBar, { metrics: sampleMetrics, quota: sampleQuota, isSidePane: true }));
  assert.match(sideFooterHtml, /\bstatic\b[\s\S]*?\bmin-h-\[20px\]/, "侧边底栏须保持 static + min-h-[20px]");
  assert.doesNotMatch(sideFooterHtml, /data-role="composer-footer-bar"[^>]*\bpt-0\.5\b/, "侧边底栏不得包含多余 pt-0.5（2px）");
  assert.doesNotMatch(sideFooterHtml, /data-role="claude-usage-trigger"/, "侧边会话即使传入额度也不得在底栏展示额度按钮");

  const sideOnlyQuotaDockHtml = renderDock({ composerMetrics: null, quotaSummary: sampleQuota });
  assert.doesNotMatch(sideOnlyQuotaDockHtml, /data-side-footer-in-flow="true"/, "侧边无统计仅有额度时不得撤掉 20px 底边距");
  assert.doesNotMatch(sideOnlyQuotaDockHtml, /data-role="claude-usage-trigger"/, "侧边输入区容器即使传入额度也不得渲染额度按钮");

  const mainFooterHtml = renderToStaticMarkup(React.createElement(ComposerFooterBar, { metrics: sampleMetrics, quota: sampleQuota, isSidePane: false }));
  assert.match(mainFooterHtml, /\babsolute inset-x-0 top-full h-\[20px\]/, "主会话底栏须保持 absolute inset-x-0 top-full h-[20px]");
  assert.match(mainFooterHtml, /data-role="claude-usage-trigger"/, "主会话传入有效额度时仍须正常展示底栏额度按钮");
});

test("[UI-026] 令牌表为空且上一会话遗留面板忙态/停止在途切走时，不误拦新建会话发送、不置灰另一旧会话压缩，且同目标真实并发阻塞显式提示", async () => {
  const server = await getComposerSsrServer();
  const [rootMod, sidebarMod, receiptMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx"),
    server.ssrLoadModule("/src/workspace/shell/WorkspaceSidebar.tsx"),
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
  ]);

  let stopGate = createDeferredBox();
  const createCalls = [];
  const fx = await createSendAuxTestFixture({
    callImpl: async (reqPath, payload) => {
      if (reqPath === "/api/action/stop" || reqPath === "/api/action/interrupt") {
        return await stopGate.promise;
      }
      if (reqPath === "/api/action/create") {
        createCalls.push(payload);
        return { state: "completed", result: { ok: true, threadId: "antigravity-created-ui026" } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });

  const prevThreadId = "01a29874-d10a-74e1-9978-52c57230f89e";
  const otherOldThreadId = "antigravity-878faa73-1300-4c0f-840e-6df8d4cec3c0";
  const prevTargetKey = receiptMod.buildReceiptTargetKey({ threadId: prevThreadId });
  const otherOldTargetKey = receiptMod.buildReceiptTargetKey({ threadId: otherOldThreadId });
  const agyNewTargetKey = receiptMod.buildReceiptTargetKey({
    creating: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    projectId: "proj-ui026",
  });

  // 1) 上一会话 A 通过事件桥/直接 setActivity 绑定 prevTargetKey 写入 busy=true，且 targetActivities 为空
  fx.receiptStore.getState().setActivity("main", { busy: true }, fx.receiptStore.getState().authEpoch, prevTargetKey);
  assert.equal(Object.keys(fx.receiptStore.getState().targetActivities).length, 0, "此时无在途写令牌");
  assert.equal(fx.receiptStore.getState().getActivityForTarget("main", prevTargetKey).busy, true, "原会话 A 自身仍能读取到 busy=true");
  assert.equal(
    fx.receiptStore.getState().getActivityForTarget("main", otherOldTargetKey).busy,
    false,
    "另一旧会话 B 不得因 targetActivities 为空而回退串读会话 A 的面板级 busy",
  );
  assert.equal(
    fx.receiptStore.getState().getActivityForTarget("main", agyNewTargetKey).busy,
    false,
    "新建会话目标不得因 targetActivities 为空而回退串读会话 A 的面板级 busy",
  );

  // 2) 切换到另一已有空闲会话 B：/ 菜单「压缩」控制态不得被误置灰（compactionDisabled === false）
  const oldThreadB = {
    id: otherOldThreadId,
    backend: "antigravity",
    instanceId: "antigravity:local",
    capabilities: { compact: true },
    status: { type: "idle" },
  };
  const bActivity = fx.receiptStore.getState().getActivityForTarget("main", otherOldTargetKey);
  const bCompactionCtrl = rootMod.resolveThreadCompactionControlState({
    capabilities: { compact: true },
    thread: oldThreadB,
    compaction: null,
    activeBackend: "antigravity",
    instanceId: "antigravity:local",
    creating: false,
    selectedThreadId: otherOldThreadId,
    readOnly: false,
    activeConnected: true,
    isRunning: false,
    sendingOrBusy: Boolean(bActivity.sending || bActivity.busy),
    hasPendingReceipts: false,
    editingMessage: false,
    editingQueued: false,
  });
  assert.equal(bCompactionCtrl.canCompact, true);
  assert.equal(bCompactionCtrl.compactionDisabled, false, "UI-026：上一会话遗留忙态不得将另一空闲旧会话的 / 菜单「压缩」误置灰");

  // 3) 会话 A 点击停止后，在 /api/action/stop 返回前立即切走（isSameBinding 变 false）：finally 必须无条件释放 stopping=false 且保留原生 busy
  let sameBinding = true;
  const stoppingPromise = fx.composer.stopGeneration("main", prevThreadId, {
    backend: "codex",
    isSameBinding: () => sameBinding,
  });
  assert.equal(fx.receiptStore.getState().getActivityForTarget("main", prevTargetKey).stopping, true);
  assert.equal(fx.receiptStore.getState().getActivityForTarget("main", agyNewTargetKey).stopping, false, "切走目标不得串读 A 的 stopping");
  sameBinding = false;
  stopGate.resolve({ state: "completed", result: { ok: true } });
  await stoppingPromise;
  assert.equal(
    fx.receiptStore.getState().getActivityForTarget("main", prevTargetKey).stopping,
    false,
    "UI-026：停止请求在途切会话后 finally 仍须无条件释放 stopping=false",
  );
  assert.equal(fx.receiptStore.getState().getActivityForTarget("main", prevTargetKey).busy, true, "发送停止请求本身不提前改写原会话原生 busy");

  // 4) 会话切换/进入新建页触发 resetOwnerRequests('main')：自动剥离无在途令牌支撑的陈旧面板级 busy，新建 AGY 预读后顺利发送
  fx.receiptStore.getState().resetOwnerRequests("main");
  assert.equal(fx.receiptStore.getState().owners.main?.activities.busy, false, "切会话 resetOwnerRequests 须清理无令牌支撑的遗留面板级 busy");
  assert.equal(fx.receiptStore.getState().owners.main?.activityTargetKey ?? null, null);

  const createOut = await fx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-ui026",
    backend: "antigravity",
    instanceId: "antigravity:local",
    connected: true,
    capabilities: { sessionPermissions: true },
    rememberedNewChat: { model: "gemini-4-neon-high", reasoningEffort: "high", permissionMode: "autoEdit" },
    loadModelsForCreate: async () => ({ models: [{ id: "gemini-4-neon-high" }], loadedAt: 1000 }),
    loadPermissionsForCreate: async () => ({ supportedModes: ["default", "autoEdit"], settings: { permissionMode: "default" } }),
    draft: { text: "新建 AGY 首条发送不再被 post_preload_activity_busy 静默拦截" },
  });
  assert.equal(createOut.status, "completed", "新建 AGY 会话预读后二次复核必须放行并成功创建");
  assert.equal(createCalls.length, 1);
  assert.equal(fx.notices.length, 0);

  // 5) 侧栏删除冲突隔离：会话 A 存在后台在途写令牌时，选中空闲会话 B 的右键删除不得被误禁，而会话 A 自身仍受保护
  const releaseSendA = fx.receiptStore.getState().beginTargetActivity("main", prevTargetKey, "send");
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict(otherOldThreadId, {
      sidebarBusy: false,
      selectedThreadId: otherOldThreadId,
      threadLiveById: {},
      receiptOwners: fx.receiptStore.getState().owners,
      receiptTargetActivities: fx.receiptStore.getState().targetActivities,
    }),
    false,
    "另一会话后台在途令牌不得误禁当前选中的空闲会话删除项",
  );
  assert.equal(
    sidebarMod.hasLiveThreadDeletionConflict(prevThreadId, {
      sidebarBusy: false,
      selectedThreadId: otherOldThreadId,
      threadLiveById: {},
      receiptOwners: fx.receiptStore.getState().owners,
      receiptTargetActivities: fx.receiptStore.getState().targetActivities,
    }),
    true,
    "持有后台在途发送令牌的原会话 A 即使未选中也必须禁止删除",
  );
  releaseSendA();

  // 6) 同目标在新建预读期间真实发生并发写活动阻塞时，必须显式弹出中文提示（silent=false），绝不无反馈吞没点击
  const preloadGate = createDeferredBox();
  let releaseSameNewWrite = null;
  const blockedPromise = fx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-ui026",
    backend: "antigravity",
    instanceId: "antigravity:local",
    connected: true,
    capabilities: { sessionPermissions: true },
    rememberedNewChat: { model: "gemini-4-neon-high", reasoningEffort: "high", permissionMode: "autoEdit" },
    loadModelsForCreate: async () => {
      await preloadGate.promise;
      return { models: [{ id: "gemini-4-neon-high" }], loadedAt: 2000 };
    },
    loadPermissionsForCreate: async () => ({ supportedModes: ["default", "autoEdit"], settings: { permissionMode: "default" } }),
    draft: { text: "同目标并发阻塞须显式提示" },
  });
  releaseSameNewWrite = fx.receiptStore.getState().beginTargetActivity("main", agyNewTargetKey, "write");
  preloadGate.resolve();
  const blockedOut = await blockedPromise;
  releaseSameNewWrite();

  assert.equal(blockedOut.status, "cancelled");
  assert.equal(createCalls.length, 1, "真实同目标忙态阻塞不得发出重复 create 请求");
  assert.equal(fx.notices.length, 1, "用户仍停留在当前新建页时命中 post_preload_activity_busy 必须弹出明确提示");
  assert.equal(fx.notices[0].isError, true);
  assert.equal(fx.notices[0].message, "当前会话有操作正在处理，请稍候再试");
  fx.composer.dispose();
});

test("新用户首次新建会话发送后切权限、切实例、/goal 前缀与 202 慢创建结案均彻底清理 $new 草稿，新开会话绝不残留已发文案", async () => {
  const [composerMod, helpersMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModelHelpers.ts"),
  ]);

  // 1) 新用户在 $new 先输入文本落盘，再切换权限模式（如无限制 turbo）并发送：$new 持久化与 peekDraftSync 必须彻底清空
  const fxPerm = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/create") {
        return { state: "completed", result: { ok: true, threadId: "agy-new-user-1" } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  const baseDraft = {
    text: "在会话实例里点击登录后，为什么没有显示对应的订阅标识？",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };
  await fxPerm.composer.saveDraft(null, baseDraft);
  const permUpdatedDraft = { ...baseDraft, permissionMode: "turbo", permissionBackend: "antigravity" };
  assert.equal(helpersMod.areDraftContentsEqual(baseDraft, permUpdatedDraft), false, "切换草稿权限模式必须触发 areDraftContentsEqual 变更");
  assert.notEqual(
    helpersMod.buildDraftContentFingerprint(baseDraft),
    helpersMod.buildDraftContentFingerprint(permUpdatedDraft),
    "切换草稿权限模式必须更新持久化指纹并覆盖落盘",
  );
  await fxPerm.composer.saveDraft(null, permUpdatedDraft);
  const permOut = await fxPerm.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    connected: true,
    capabilities: { sessionPermissions: true },
    draft: { ...permUpdatedDraft, explicitPermissionMode: "turbo" },
  });
  assert.equal(permOut.status, "completed");
  assert.equal(await fxPerm.composer.loadDraft(null), null, "先打字再切无限制权限发送后 $new 必须被彻底删除");
  assert.equal(fxPerm.composer.peekDraftSync(null).record, null, "新开会话同步快读 peekDraftSync(null) 不得残留上个会话已发文案");
  fxPerm.composer.dispose();

  // 2) 新用户在 $new 切换实例（如 codex -> antigravity）时清理原实例专属权限与 Fast 字段，发送后 $new 清空
  const switchedPatch = helpersMod.buildNewChatInstanceSwitchDraftPatch(
    { skills: [{ name: "s1", path: "/s1" }], goalMode: true, scheduledAtMs: 12345 },
    { previousBackend: "codex", nextBackend: "antigravity" },
  );
  assert.equal(switchedPatch.permissionMode, undefined);
  assert.equal(switchedPatch.permissionBackend, undefined);
  assert.equal(switchedPatch.draftFastMode, undefined);
  assert.deepEqual(switchedPatch.skills, []);

  // 3) $new 手打 /goal 前缀或含未解析 Skill 芯片提交后，matchingDraft 与 purgeSubmittedDraftPersistence 必须正常清理 $new
  const fxGoal = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/create") {
        return { state: "completed", result: { ok: true, threadId: "codex-goal-1" } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  const rawGoalDraft = {
    ...baseDraft,
    text: "/goal 完成首次初始化排查",
    skills: [{ name: "ghost", path: "", unresolved: true, _offset: 0 }],
  };
  await fxGoal.composer.saveDraft(null, rawGoalDraft);
  const goalOut = await fxGoal.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    connected: true,
    goalSupported: true,
    capabilities: { goalComposer: true },
    draft: { ...rawGoalDraft, skills: [] },
  });
  assert.equal(goalOut.status, "completed");
  assert.equal(await fxGoal.composer.loadDraft(null), null, "/goal 前缀与未解析 Skill 过滤场景发送后必须清理 $new");
  fxGoal.composer.dispose();

  // 4) 新用户 CLI 冷启动触发 202 pending 慢创建回执：结案时先删已提交 $new 再走 onSelectCreatedThread，绝不把已发文案拷入新会话
  const migratedToThread = [];
  const slowCreateFx = await createSendAuxTestFixture({
    callImpl: async reqPath => {
      if (reqPath === "/api/action/create") {
        return { state: "pending", result: { ok: true } };
      }
      if (reqPath.startsWith("/api/receipts/")) {
        return { state: "completed", result: { ok: true, threadId: "cold-created-1" } };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  slowCreateFx.composer.setRuntimeHooks({
    isCreationTargetInView: () => true,
    onSelectCreatedThread: async createdId => {
      const leftoverNew = await slowCreateFx.composer.loadDraft("$new");
      if (leftoverNew) {
        migratedToThread.push({ createdId, text: leftoverNew.text });
        await slowCreateFx.composer.saveDraft(createdId, leftoverNew);
      }
      await slowCreateFx.composer.deleteDraft("$new");
    },
  });
  await slowCreateFx.composer.saveDraft(null, baseDraft);
  const slowOut = await slowCreateFx.composer.submitMessage({
    ownerKey: "main",
    creating: true,
    threadId: null,
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    connected: true,
    draft: baseDraft,
  });
  assert.equal(slowOut.status, "pending");
  const settledSlow = await slowCreateFx.composer.pollPendingReceipt("main", slowOut.receiptId);
  assert.equal(settledSlow.state, "completed");
  assert.deepEqual(migratedToThread, [], "202 慢创建结案不得把已提交的 $new 草稿反向迁移到新建会话");
  assert.equal(await slowCreateFx.composer.loadDraft("cold-created-1"), null, "新建转正会话自身草稿槽必须保持为空");
  assert.equal(await slowCreateFx.composer.loadDraft(null), null, "202 慢创建结案后 $new 草稿槽必须为空");
  assert.equal(typeof composerMod.matchingDraft, "function");
  slowCreateFx.composer.dispose();
});

test("新用户零 CLI 冷启动引导门禁、首次安装 runtimeChanged 跨端刷新、首次登录失效模型目录与 sessionInstances 默认槽位不锁死", async () => {
  const server = await getComposerSsrServer();
  const [rootMod, projectorsMod, dockMod, runtimeMod, identityMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx"),
    server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx"),
    server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts"),
    server.ssrLoadModule("/src/pages/settings/instances/InstanceIdentityRow.tsx"),
  ]);

  // 1) 冷启动 environments 尚未返回（instancesLoaded: false, instances: []）：保持乐观启用不闪错误横幅
  const pendingState = rootMod.resolveMainComposerInstanceState({
    creating: true,
    selectedThreadId: null,
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: false,
  });
  assert.equal(pendingState.instanceEnabled, true, "冷启动探测未完成前保持乐观启用，防首帧闪横幅");
  assert.equal(pendingState.instanceDisabled, false);
  assert.equal(pendingState.noInstalledInstances, undefined);

  // 2) 全新机器 0 个已安装 CLI（instancesLoaded: true, instances: []）：精确判定未安装禁用态，展示安装引导横幅并锁死发送门禁
  const emptyInstalledState = rootMod.resolveMainComposerInstanceState({
    creating: true,
    selectedThreadId: null,
    selectedInstanceId: "",
    instances: [],
    instancesLoaded: true,
  });
  assert.equal(emptyInstalledState.instanceEnabled, false, "0 个已安装 CLI 加载完成后绝不得误判为已启用");
  assert.equal(emptyInstalledState.instanceDisabled, true);
  assert.equal(emptyInstalledState.noInstalledInstances, true);

  const noInstalledReceipts = projectorsMod.projectPendingReceipts(null, {
    backend: "codex",
    instanceDisabled: emptyInstalledState.instanceDisabled,
    noInstalledInstances: emptyInstalledState.noInstalledInstances,
  });
  assert.equal(noInstalledReceipts.length, 1);
  assert.equal(noInstalledReceipts[0].kind, "instance_disabled");
  assert.match(noInstalledReceipts[0].bannerText, /尚未检测到已安装的会话实例/, "0 个已安装 CLI 须展示一键安装引导横幅而非仅提示开启开关");

  const mainPane = createConversationPaneIdentity({ paneId: "main-pane-empty-cli", paneKind: "main", threadId: null, backend: "codex" });
  const emptyCliGuards = dockMod.resolveDockStageActionGuards({
    pane: mainPane,
    connected: true,
    creating: true,
    instanceDisabled: true,
    pendingReceipts: noInstalledReceipts,
    hasDraft: true,
  });
  assert.equal(emptyCliGuards.send.allowed, false, "0 个已安装 CLI 时发送按钮必须被门禁禁用，杜绝点击静默丢弃");
  assert.equal(emptyCliGuards.send.reason, "尚未安装可用的会话实例，请前往「设置 → 会话实例」安装");

  // 对比：已有已安装但未启用的实例（如仅安装了 Claude/AGY 默认关闭）继续展示「尚未启用」文案
  const disabledInstalledReceipts = projectorsMod.projectPendingReceipts(null, {
    backend: "antigravity",
    instanceDisabled: true,
    noInstalledInstances: false,
  });
  assert.equal(disabledInstalledReceipts[0].bannerText, "此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。");
  assert.equal(disabledInstalledReceipts[0].guardReason, undefined);

  // 3) createInstanceCatalog 订阅 runtimeChanged=true（首次安装/升级 codex:local 或 antigravity:local）时强制重拉 environments
  const envCalls = [];
  let settingsListener = null;
  let remoteInstalled = false;
  const syncedSnapshots = [];
  let resolveSecondSync = null;
  const fakeSettings = {
    getSnapshot: () => ({ ready: true, scope: "local", revision: 1, epoch: "ep-1", instanceRevision: 1, settings: { sessionInstances: null }, stored: {} }),
    subscribe: fn => {
      settingsListener = fn;
      return () => {
        settingsListener = null;
      };
    },
  };
  const catalogCtrl = runtimeMod.createInstanceCatalog(
    {
      getAuthEpoch: () => 1,
      request: async (_path, opts) => {
        envCalls.push(Boolean(opts?.body?.force));
        return {
          instances: [
            {
              id: "codex:local",
              backend: "codex",
              label: "Codex",
              installed: remoteInstalled,
              ready: remoteInstalled,
              legacyDefault: true,
            },
          ],
          environments: [],
        };
      },
    },
    fakeSettings,
    { loadSidebar: async () => {} },
    {
      onInstancesSynced: (list, isLoaded) => {
        syncedSnapshots.push({ list, isLoaded });
        if (envCalls.length >= 2 && resolveSecondSync) {
          const done = resolveSecondSync;
          resolveSecondSync = null;
          done();
        }
      },
    },
  );
  const unsubCat = catalogCtrl.subscribe();
  await catalogCtrl.refresh(false);
  assert.deepEqual(envCalls, [false]);
  assert.equal(syncedSnapshots.at(-1)?.list.length, 0, "初始未安装 Codex 时实例目录为空");

  remoteInstalled = true;
  let secondSyncTimer;
  const waitSecondSync = new Promise((resolve, reject) => {
    secondSyncTimer = setTimeout(() => reject(new Error("等待 runtimeChanged=true 强制重新探测并同步实例目录超时")), 3000);
    resolveSecondSync = () => {
      clearTimeout(secondSyncTimer);
      resolve();
    };
  });
  settingsListener?.({ instance: true, instanceId: "codex:local", runtimeChanged: true, modelCatalogChanged: true });
  try {
    await waitSecondSync;
  } finally {
    clearTimeout(secondSyncTimer);
    resolveSecondSync = null;
  }
  assert.deepEqual(envCalls, [false, true], "收到 codex:local runtimeChanged=true 事件后必须以 force=true 重新探测运行环境");
  assert.equal(syncedSnapshots.at(-1)?.list.length, 1);
  assert.equal(syncedSnapshots.at(-1)?.list[0]?.id, "codex:local");
  assert.equal(syncedSnapshots.at(-1)?.list[0]?.enabled, true, "首次安装 codex:local 后应按 legacyDefault 自动启用");
  unsubCat();

  // 4) 源码契约：首次终端登录跃迁、首次 CLI 安装均调用硬失效 invalidateModelCatalog，且首次开启开关不把未安装槽位锁死为 false
  assert.equal(typeof identityMod.computeReconciledLoginOp, "function");
  const identityAst = parseTsxAst("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx");
  let loginHardInvalidates = false;
  walkAst(identityAst.program, n => {
    if (n.type === "IfStatement" && n.test.type === "LogicalExpression" && n.test.operator === "&&" && getMemberPath(n.test.left) === "wasWaitingOrUnconfigured" && getMemberPath(n.test.right) === "nextConfigured") {
      loginHardInvalidates = findCalls({ program: n.consequent }, c => getMemberPath(c.callee) === "runtimeBridge.hostActions.invalidateModelCatalog" && getStaticStringValue(getObjProp(c.arguments[1], "mode")?.value) === "hard").length > 0;
    }
  });
  assert.ok(loginHardInvalidates, "终端登录从未配置跃迁为已认证时必须硬失效该实例模型目录缓存");

  const runtimeCardAst = parseTsxAst("apps/elves-workspace/src/pages/settings/instances/InstanceRuntimeCard.tsx");
  let installHandlerNode = null;
  walkAst(runtimeCardAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.name === "handleInstallResult") installHandlerNode = n.init;
  });
  assert.ok(
    installHandlerNode &&
      findCalls({ program: installHandlerNode }, c => String(getMemberPath(c.callee) || "").endsWith("invalidateModelCatalog") && getStaticStringValue(getObjProp(c.arguments[1], "mode")?.value) === "hard" && getMemberPath(getObjProp(c.arguments[1], "instanceId")?.value) === "id").length > 0,
    "首次一键安装 CLI 完成后必须硬失效该实例安装前残留的模型目录错误缓存",
  );

  const sectionAst = parseTsxAst("apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx");
  assert.ok(
    findCalls(sectionAst, c => getMemberPath(c.callee) === "refs.instancesRef.current.filter" && c.arguments[0]?.type === "ArrowFunctionExpression").some(c => {
      const expr = unwrapParens(c.arguments[0].body);
      return expr?.type === "LogicalExpression" && expr.operator === "||" && getMemberPath(expr.left) === "item.installed" && expr.right?.type === "BinaryExpression" && expr.right.operator === "===" && getMemberPath(expr.right.left) === "item.id" && getMemberPath(expr.right.right) === "id";
    }),
    "首次初始化 sessionInstances 映射时不得将尚未安装的默认槽位提前固化为 false",
  );
});

test("2026-12-23 会话内容渲染统一修复：Skill 卡片图标与展开态思考按需缓释（行内芯片与媒体原位对账见 conversation-pane-dom.test.mjs）", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [rowPartsMod, streamPacerStoreMod, protocolPacerMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRowParts.tsx"),
    server.ssrLoadModule("/src/stores/streamPacerStore.ts"),
    server.ssrLoadModule("/src/protocol/conversation/stream-pacer.ts"),
  ]);

  // 3) UserInlineSkillsStrip 顶部行内 Skill 胶囊：渲染双层技能卡图标 .inline-skill-icon + .inline-skill-name，未解析态标记 data-skill-unresolved
  const stripHtml = renderToStaticMarkup(
    React.createElement(rowPartsMod.UserInlineSkillsStrip, {
      item: {
        id: "u-skills",
        role: "user",
        text: "测试",
        skills: [
          { name: "valid-skill", displayName: "valid-skill", path: "/skills/valid/SKILL.md" },
          { name: "ghost-skill", displayName: "ghost-skill", path: "" },
        ],
      },
      onOpenFileLink: () => {},
    }),
  );
  assert.match(stripHtml, /class="inline-skill-icon"/, "顶部行内 Skill 必须包含双层技能卡图标槽位");
  assert.match(stripHtml, /skill-card-star/, "顶部行内 Skill 必须渲染方案 J 双层技能卡 SVG");
  assert.match(stripHtml, /data-skill-unresolved="true"/, "无路径未解析 Skill 必须输出 data-skill-unresolved=true");

  // 4) 展开态思考按需缓释：首次展开 seedIfNew 立即对齐已有全文，后续大块增量按帧平滑推进，收起清理游标
  const isolatedStore = streamPacerStoreMod.createStreamPacerExternalStore();
  const unbindPacer = streamPacerStoreMod.bindProtocolStreamPacer({ listenerId: "test-reasoning-pacer", store: isolatedStore });
  const rKey = "reasoning:test-group:step-1";
  try {
    const seeded = protocolPacerMod.syncStreamText(rKey, "已累计的三百字思考前缀。".repeat(10), { running: true, seedIfNew: true });
    isolatedStore.publishDisplayedLength(rKey, seeded.text.length, Boolean(seeded.active));
    assert.equal(seeded.active, false, "首次展开思考明细时必须立即展示已累计全文，不重播历史打字机");
    assert.equal(isolatedStore.getDisplayedLengthSnapshot(rKey).displayedLength, 120);

    const grownText = `${"已累计的三百字思考前缀。".repeat(10)}${"后续突发的思考大块增量内容。".repeat(20)}`;
    assert.equal(
      streamPacerStoreMod.resolveStreamPacedText(grownText, isolatedStore.getDisplayedLengthSnapshot(rKey), true).length,
      120,
      "新大块思考增量到达的首帧渲染期必须锁定在上一已展示游标 120，禁止先全量闪现再回缩",
    );
    const nextPaced = protocolPacerMod.syncStreamText(rKey, grownText, { running: true, seedIfNew: false });
    assert.equal(nextPaced.active, true, "展开期间到达的新思考增量必须进入平滑缓释队列");
    protocolPacerMod.stepStreamPacerForTest(16.67);
    const midLen = isolatedStore.getDisplayedLengthSnapshot(rKey).displayedLength;
    assert.ok(midLen > 120 && midLen < grownText.length, `帧步进后思考游标应平滑推进（当前 ${midLen}）`);
  } finally {
    protocolPacerMod.dropStreamPacerKey(rKey);
    unbindPacer();
  }
});

test("OPT-020：双轨拆分菜单、无扩展隐藏箭头、无单次允许自动升格主按钮与三实例统一卡片渲染", async () => {
  const { resolveApprovalDecisionPlan } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalDecisionPlan.ts");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests, createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");

  // 1) AGY MCP 仅含 allow_once + reject_once + cancel：右侧允许无扩展项（自动隐藏箭头），取消本轮归入左侧拒绝轨道
  const agyMcpClassified = classifyProtocolRequests(
    [
      {
        id: "req-agy-mcp",
        method: "item/commandExecution/requestApproval",
        params: {
          approvalCategory: "mcp",
          approvalTitle: "允许调用 magpie-image / generate_image？",
          approvalOptions: [
            { optionId: "allow", track: "allow", scope: "once", primary: true, label: "允许一次", description: "仅本次生效" },
            { optionId: "deny", track: "deny", scope: "once", primary: true, label: "拒绝", description: "仅拒绝本次，继续当前轮次" },
            { optionId: "__cancel__", track: "deny", scope: "cancel", danger: true, label: "取消本轮", description: "中止当前轮次" },
          ],
        },
      },
    ],
    "t-opt020",
  );
  const agyMcpItem = projectDockEntries(agyMcpClassified.approvals, []).approvals[0];
  assert.equal(agyMcpItem.kind, "mcp");
  assert.equal(agyMcpItem.title, "允许调用 magpie-image / generate_image？");
  assert.equal(agyMcpItem.command, undefined, "MCP 审批不得把标题塞入命令框");
  const agyMcpPlan = resolveApprovalDecisionPlan(agyMcpItem);
  assert.equal(agyMcpPlan.primaryAllow?.label, "允许一次");
  assert.equal(agyMcpPlan.secondaryAllowSession.length, 0);
  assert.equal(agyMcpPlan.secondaryAllowPersist.length, 0);
  assert.equal(agyMcpPlan.primaryDeny?.label, "拒绝");
  assert.equal(agyMcpPlan.secondaryDeny.map(o => o.label).join(","), "取消本轮");

  // 2) 边界态：无单次允许（仅有本会话允许与始终允许），自动升格最安全正向项为主按钮，不塌陷
  const noOncePlan = resolveApprovalDecisionPlan({
    id: "req-no-once",
    kind: "mcp",
    title: "允许调用 mcp-server-tapd / get_bug？",
    approvalOptions: [
      { optionId: "allow_session", track: "allow", scope: "session", label: "本会话允许" },
      { optionId: "allow_always", track: "allow", scope: "persist", label: "始终允许 mcp-server-tapd / get_bug" },
      { optionId: "deny", track: "deny", scope: "once", primary: true, label: "拒绝" },
      { optionId: "cancel", track: "deny", scope: "cancel", danger: true, label: "取消本轮" },
    ],
  });
  assert.equal(noOncePlan.primaryAllow?.label, "本会话允许");
  assert.equal(noOncePlan.secondaryAllowPersist[0]?.optionId, "allow_always");
  assert.equal(noOncePlan.secondaryDeny[0]?.decision, "cancel_turn");

  // 3) AGY reject_always 显式持久拒绝经 approvalController 传 decision="declineAlways" + optionId，绝不与普通 decline 混用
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
  const agyAlwaysEntry = {
    id: "req-agy-reject-always",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    threadId: "t-opt020",
    isElicitation: false,
    status: "pending",
    params: {
      approvalCategory: "command",
      approvalTitle: "允许运行此命令？",
      approvalOptions: [
        { optionId: "allow-once", track: "allow", scope: "once", primary: true, label: "允许一次" },
        { optionId: "reject-once", track: "deny", scope: "once", primary: true, label: "拒绝" },
        { optionId: "reject-always", track: "deny", scope: "persist", danger: true, label: "始终拒绝脚本" },
      ],
    },
  };
  const agyAlwaysPlan = resolveApprovalDecisionPlan(projectDockEntries([agyAlwaysEntry], []).approvals[0]);
  assert.equal(agyAlwaysPlan.secondaryDeny[0]?.decision, "deny_always");
  await approval.submitApproval("main", "t-opt020", agyAlwaysEntry, {
    decision: agyAlwaysPlan.secondaryDeny[0].decision,
    optionId: agyAlwaysPlan.secondaryDeny[0].optionId,
  });
  assert.equal(calls[0].body.decision, "declineAlways");
  assert.equal(calls[0].body.optionId, "reject-always");

  // 4) 边界回归：Codex 权限请求（approvalCategory: "permission"）保持 kind="permission"，且超长选项 title 完整透传、短选项不带冗余 title
  const permClassified = classifyProtocolRequests(
    [
      {
        id: "req-codex-perm",
        method: "item/permissions/requestApproval",
        params: {
          approvalCategory: "permission",
          approvalTitle: "允许授予请求的权限？",
          approvalOptions: [
            { optionId: "grant_turn", track: "allow", scope: "once", primary: true, label: "允许一次" },
            {
              optionId: "execpolicy_0",
              track: "allow",
              scope: "persist",
              label: "始终允许 npm --prefix apps/elves-management run build:manager…",
              title: "始终允许 npm --prefix apps/elves-management run build:manager -- --mode production",
            },
            { optionId: "decline", track: "deny", scope: "once", primary: true, label: "拒绝" },
          ],
        },
      },
    ],
    "t-opt020",
  );
  const permItem = projectDockEntries(permClassified.approvals, []).approvals[0];
  assert.equal(permItem.kind, "permission", "Codex 权限审批必须归类为 permission 而非 mcp");
  const permPlan = resolveApprovalDecisionPlan(permItem);
  assert.equal(permPlan.primaryAllow?.title, undefined);
  assert.equal(permPlan.secondaryAllowPersist[0]?.title, "始终允许 npm --prefix apps/elves-management run build:manager -- --mode production");
});

test("2026-12-24 新建会话项目与实例选择栏：顶部悬浮脱离文档流、inlineNewChatTop 回退与仅发送交接折叠退场", async () => {
  const React = (await import("react")).default;
  const { flushSync } = await import("react-dom");
  const { createRoot } = await import("react-dom/client");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [bodyPartsMod, dockStageMod, themeStoreMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ComposerBodyParts.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx"),
    server.ssrLoadModule("/src/stores/themeStore.ts"),
  ]);
  const { ComposerTopBanners } = bodyPartsMod;
  const { ConversationDockStage } = dockStageMod;
  const { useThemeStore } = themeStoreMod;

  const baseComposerProps = {
    backend: "codex",
    capabilities: {
      canSend: true,
      canApprove: true,
      canEditMessages: true,
      canSwitchModel: true,
      canSwitchPermissionMode: false,
      canUseGoalAndSchedule: true,
      canUseSkills: true,
      canManageAttachments: true,
      canQuote: true,
      readOnly: false,
    },
    text: "",
    onTextChange: () => {},
    projects: [{ id: "proj-1", name: "Elves", cwd: "E:/code/elves" }],
    selectedProjectId: "proj-1",
    gitBranch: "main",
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
    selectedInstanceId: "codex:local",
    suppressTopContextBars: true,
  };

  // a) 默认悬浮包裹 composer-new-top-float（absolute + bottom-full），inlineNewChatTop: true 时回退文档流
  const floatHtml = renderToStaticMarkup(React.createElement(ComposerTopBanners, { props: { ...baseComposerProps, creating: true }, isDisabled: false }));
  assert.match(floatHtml, /data-role="composer-new-top-float"/, "新建态默认须包裹 composer-new-top-float 悬浮容器");
  assert.match(floatHtml, /composer-new-top-float[^>]*\babsolute\b/, "悬浮容器须包含 absolute 类名");
  assert.match(floatHtml, /composer-new-top-float[^>]*\bbottom-full\b/, "悬浮容器须包含 bottom-full 类名以锚定 .composer 顶边外侧");
  assert.match(floatHtml, /data-role="new-chat-creation-collapse"/, "新建态须渲染 new-chat-creation-collapse 壳层");

  const inlineHtml = renderToStaticMarkup(
    React.createElement(ComposerTopBanners, { props: { ...baseComposerProps, creating: true, inlineNewChatTop: true }, isDisabled: false }),
  );
  assert.doesNotMatch(inlineHtml, /data-role="composer-new-top-float"/, "inlineNewChatTop: true 时不得包裹 composer-new-top-float");
  assert.match(inlineHtml, /data-role="new-chat-creation-collapse"/, "inlineNewChatTop: true 时仍须在文档流渲染新建栏");

  // 同步校验 ConversationDockStage 在新建态存在外置上方状态横幅时自动回退文档流
  const mainPane = createConversationPaneIdentity({ paneId: "main-new-chat-float", paneKind: "main", threadId: null, backend: "codex" });
  const renderDockCreating = extraProps =>
    renderToStaticMarkup(
      React.createElement(ConversationDockStage, {
        props: {
          pane: mainPane,
          items: [],
          connected: true,
          creating: true,
          projects: baseComposerProps.projects,
          selectedProjectId: "proj-1",
          gitBranch: "main",
          instances: baseComposerProps.instances,
          selectedInstanceId: "codex:local",
          ...extraProps,
        },
        currentDockMode: "card",
        updateDockMode: () => {},
        dispatchDockEvent: () => {},
        effectiveApprovals: [],
        effectiveQuestions: [],
        effectiveElicitations: [],
        hasActiveDock: false,
        compactComposerForDock: false,
        onSubmitPrompt: () => {},
        onPreviewAttachmentImage: () => {},
      }),
    );
  assert.match(renderDockCreating({}), /data-role="composer-new-top-float"/, "ConversationDockStage 无外置上方横幅时默认悬浮");
  assert.doesNotMatch(
    renderDockCreating({ claudeGoalNotice: { key: "gn-1", summary: "目标已暂停", text: "说明" } }),
    /data-role="composer-new-top-float"/,
    "存在 claudeGoalNotice 时须透传 inlineNewChatTop: true 回退文档流",
  );
  assert.doesNotMatch(
    renderDockCreating({
      relatedOperationBanners: [
        {
          key: "rel-1",
          text: "侧边操作待核对",
          record: { id: "rel-1" },
          checkButton: { label: "查回执", ariaLabel: "查回执", disabled: false },
          clearButton: null,
        },
      ],
    }),
    /data-role="composer-new-top-float"/,
    "存在 relatedOperationBanners 时须透传 inlineNewChatTop: true 回退文档流",
  );

  // b) & c) 状态机切换回归（轻量纯 JS DOM 桩驱动真 React 19 createRoot，零 jsdom 外部依赖）
  class FakeNode {}
  class FakeElement extends FakeNode {}
  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLButtonElement extends FakeHTMLElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}
  class FakeSVGElement extends FakeElement {}
  const makeNode = (doc, nodeType, nodeName) => {
    const node =
      nodeType === 1
        ? nodeName === "BUTTON"
          ? new FakeHTMLButtonElement()
          : nodeName.includes(":")
            ? new FakeSVGElement()
            : new FakeHTMLElement()
        : new FakeNode();
    const attrs = new Map();
    Object.assign(node, {
      nodeType,
      nodeName,
      tagName: nodeName,
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      className: "",
      _value: "",
      attributes: attrs,
    });
    Object.defineProperties(node, {
      nodeValue: {
        get: () => node._value,
        set: v => {
          node._value = String(v ?? "");
        },
      },
      firstChild: { get: () => node.childNodes[0] ?? null },
      nextSibling: {
        get: () => {
          if (!node.parentNode) return null;
          const idx = node.parentNode.childNodes.indexOf(node);
          return idx >= 0 ? (node.parentNode.childNodes[idx + 1] ?? null) : null;
        },
      },
      textContent: {
        get: () => (nodeType === 1 ? node.childNodes.map(c => c.textContent).join("") : node._value),
        set: v => {
          if (nodeType === 1) {
            for (const c of node.childNodes) c.parentNode = null;
            node.childNodes = v === "" || v == null ? [] : [doc.createTextNode(String(v))];
            for (const c of node.childNodes) c.parentNode = node;
          } else {
            node._value = String(v ?? "");
          }
        },
      },
    });
    const findByDataRole = (root, role) => {
      for (const child of root.childNodes) {
        if (child.nodeType !== 1) continue;
        if (child.attributes.get("data-role") === role) return child;
        const found = findByDataRole(child, role);
        if (found) return found;
      }
      return null;
    };
    Object.assign(node, {
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === "class") node.className = String(v);
        if (k.startsWith("data-")) {
          node.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v);
        }
      },
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => {
        attrs.delete(k);
        if (k === "class") node.className = "";
        if (k.startsWith("data-")) {
          delete node.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())];
        }
      },
      hasAttribute: k => attrs.has(k),
      addEventListener() {},
      removeEventListener() {},
      appendChild: child => {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      insertBefore: (child, before) => {
        if (!before) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const idx = node.childNodes.indexOf(before);
        if (idx < 0) node.childNodes.push(child);
        else node.childNodes.splice(idx, 0, child);
        return child;
      },
      removeChild: child => {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) node.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      querySelector: sel => {
        const m = /^\[data-role="([^"]+)"\]$/.exec(sel);
        return m ? findByDataRole(node, m[1]) : null;
      },
      querySelectorAll: () => [],
      contains: target => {
        for (let cur = target; cur; cur = cur.parentNode) if (cur === node) return true;
        return false;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    });
    return node;
  };
  const fakeDoc = {
    nodeType: 9,
    nodeName: "#document",
    ownerDocument: null,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement: tag => makeNode(fakeDoc, 1, String(tag).toUpperCase()),
    createElementNS: (ns, tag) => Object.assign(makeNode(fakeDoc, 1, String(tag)), { namespaceURI: ns }),
    createTextNode: text => Object.assign(makeNode(fakeDoc, 3, "#text"), { _value: String(text ?? "") }),
    createComment: text => Object.assign(makeNode(fakeDoc, 8, "#comment"), { _value: String(text ?? "") }),
  };
  fakeDoc.documentElement = fakeDoc.createElement("html");
  fakeDoc.body = fakeDoc.createElement("body");
  fakeDoc.documentElement.appendChild(fakeDoc.body);
  const fakeMatchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const fakeWin = {
    document: fakeDoc,
    matchMedia: fakeMatchMedia,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    navigator: { userAgent: "" },
    HTMLElement: FakeHTMLElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeSVGElement,
  };
  fakeDoc.defaultView = fakeWin;
  const savedGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    SVGElement: globalThis.SVGElement,
    matchMedia: globalThis.matchMedia,
  };
  const prevReducedMotion = useThemeStore.getState().reducedMotion;

  globalThis.window = fakeWin;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.HTMLButtonElement = FakeHTMLButtonElement;
  globalThis.HTMLIFrameElement = FakeHTMLIFrameElement;
  globalThis.Element = FakeElement;
  globalThis.Node = FakeNode;
  globalThis.SVGElement = FakeSVGElement;
  globalThis.matchMedia = fakeMatchMedia;
  useThemeStore.setState({ reducedMotion: false });

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);
  const renderBanner = propsOverride => {
    flushSync(() => {
      root.render(React.createElement(ComposerTopBanners, { props: { ...baseComposerProps, ...propsOverride }, isDisabled: false }));
    });
  };

  try {
    // b) creating: true, sending: false -> creating: false, sending: false, confirmedRunning: false（切已有空闲会话）必须 0ms 卸载
    renderBanner({ creating: true, sending: false, confirmedRunning: false });
    assert.ok(container.querySelector('[data-role="new-chat-creation-collapse"]'), "进入新建态须挂载新建栏");
    assert.equal(container.querySelector('[data-role="new-chat-creation-collapse"]')?.getAttribute("data-exiting"), null);

    renderBanner({ creating: false, sending: false, confirmedRunning: false });
    assert.equal(container.querySelector('[data-role="new-chat-creation-collapse"]'), null, "从新建态直接切换至已有空闲会话须 0ms 同步卸载，不得残留退场节点");
    assert.equal(container.querySelector('[data-role="composer-new-top-float"]'), null, "卸载后不得残留 composer-new-top-float");

    // 补充边界：从新建未发送态直接切到已有运行中会话同样不得触发折叠退场
    renderBanner({ creating: true, sending: false, confirmedRunning: false });
    renderBanner({ creating: false, sending: false, confirmedRunning: true });
    assert.equal(container.querySelector('[data-role="new-chat-creation-collapse"]'), null, "未发起发送直接切往运行中已有会话也不得残留退场节点");

    // c) creating: true, sending: true -> creating: false, confirmedRunning: true（新建发送受理交接）必须进入 data-exiting="true"
    renderBanner({ creating: true, sending: true, confirmedRunning: false });
    assert.ok(container.querySelector('[data-role="new-chat-creation-collapse"]'), "新建发送中须保持挂载");

    renderBanner({ creating: false, sending: false, confirmedRunning: true });
    const exitingEl = container.querySelector('[data-role="new-chat-creation-collapse"]');
    assert.ok(exitingEl, "新建发送受理交接时须保留折叠退场壳层");
    assert.equal(exitingEl.getAttribute("data-exiting"), "true", "新建发送受理交接时须标记 data-exiting=true");
    assert.ok(container.querySelector('[data-role="composer-new-top-float"]'), "折叠退场期间仍须保持在 composer-new-top-float 内不挤压消息区");

    // reducedMotion 开启时立即结束退场
    flushSync(() => {
      useThemeStore.setState({ reducedMotion: true });
    });
    assert.equal(container.querySelector('[data-role="new-chat-creation-collapse"]'), null, "开启减少动效时须立即结束退场卸载");
  } finally {
    flushSync(() => {
      root.unmount();
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    useThemeStore.setState({ reducedMotion: prevReducedMotion });
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) {
        delete globalThis[key];
      } else {
        globalThis[key] = value;
      }
    }
  }
});

test("已发送消息行内编辑富标签反解析、跨项目绝对路径受控放行与三后端无损往返序列化回归", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { pathToFileURL } = await import("node:url");
  const server = await getComposerSsrServer();
  const [draftMod, editMod, pmMod, lifecycleHelpersMod, userLayerMod, composerCtrlMod, storesMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/messageEditDraftModel.ts"),
    server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx"),
    import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/composer/prosemirror-prompt.js")).href),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycleHelpers.ts"),
    server.ssrLoadModule("/src/workspace/conversation/UserMessageLayerParts.tsx"),
    server.ssrLoadModule("/src/workspace/runtime/composerController.ts"),
    server.ssrLoadModule("/src/stores/index.ts"),
  ]);

  // 1) Codex 综合消息：行内短引用（普通 + 代码）+ 相对/含空格/跨项目绝对路径 @file + $skill + Markdown 链接 skill + 声明式无正文 skill + 代码块防误触
  const codexText =
    '请用 $root-cause-analysis 和 [deploy](C:/skills/deploy/SKILL.md) 排查 @src/app.ts @"docs/my doc.md" @E:/projA/README.md 中的 「核心报错」 和 `errCode=500`\n```ts\nconst x = "$root-cause-analysis @src/fake.ts";\n```\n行内 `@src/not-mention.ts` 与重复 $root-cause-analysis 保留原文';
  const quote1Start = [...codexText.slice(0, codexText.indexOf("「核心报错」"))].length;
  const quote1End = quote1Start + [..."「核心报错」"].length;
  const quote2Start = [...codexText.slice(0, codexText.indexOf("`errCode=500`"))].length;
  const quote2End = quote2Start + [..."`errCode=500`"].length;
  const codexItem = {
    id: "m-rich-codex",
    turnId: "t-rich-codex",
    role: "user",
    text: codexText,
    quotes: [{ id: "top-q1", kind: "file", sourcePath: "src/main.ts", text: "top quote body" }],
    inlineQuotes: [
      { id: "iq-1", kind: "message", placement: "inline", text: "核心报错", promptRange: [quote1Start, quote1End], sourceMessageId: "m-prev" },
      { id: "iq-2", kind: "code", placement: "inline", text: "errCode=500", promptRange: [quote2Start, quote2End], sourceMessageId: "m-prev" },
    ],
    fileMentions: [{ path: "src/app.ts" }, { path: "docs/my doc.md" }],
    skills: [
      { name: "root-cause-analysis", path: "C:/skills/root-cause-analysis/SKILL.md", displayName: "根因分析" },
      { name: "deploy", path: "C:/skills/deploy/SKILL.md" },
      { name: "extra-declared", path: "C:/skills/extra/SKILL.md", displayName: "额外声明技能" },
    ],
  };

  const codexExtracted = draftMod.extractEditableMessageDraft(codexItem, { backend: "codex", threadId: "t-codex" });
  assert.equal(codexExtracted.topQuotes.length, 1, "顶部引用须保留在 topQuotes");
  assert.equal(codexExtracted.inlineQuotes.length, 2, "2 枚行内短引用须完整反解析为原子节点");
  assert.deepEqual(
    codexExtracted.fileMentions.map(m => ({ path: m.path, isAbsolute: Boolean(m.isAbsolute) })),
    [
      { path: "src/app.ts", isAbsolute: false },
      { path: "docs/my doc.md", isAbsolute: false },
      { path: "E:/projA/README.md", isAbsolute: true },
    ],
    "须反解析工作区相对路径、含空格路径与跨项目绝对路径，同时跳过围栏代码块与行内反引号中的 @ 伪提及",
  );
  assert.deepEqual(
    codexExtracted.skills.map(s => s.name),
    ["extra-declared", "root-cause-analysis", "deploy"],
    "未写在正文的声明式 skill 须置顶补齐且正文中重复 $skill 不产生重复芯片",
  );
  assert.ok(codexExtracted.docText.includes('const x = "$root-cause-analysis @src/fake.ts";'), "围栏代码块内容必须原样保留");
  assert.ok(codexExtracted.docText.includes("`@src/not-mention.ts`"), "行内反引号内容必须原样保留");
  assert.ok(codexExtracted.docText.includes("重复 $root-cause-analysis 保留原文"), "去重跳过的重复 $skill 不得吞字");

  const codexSerialized = draftMod.serializeEditableMessageDraft({
    docText: codexExtracted.docText,
    skills: codexExtracted.skills,
    fileMentions: codexExtracted.fileMentions,
    inlineQuotes: codexExtracted.inlineQuotes,
    backend: "codex",
  });
  assert.ok(codexSerialized.prompt.includes("$extra-declared"), "声明式技能须随序列化保留");
  assert.ok(codexSerialized.prompt.includes("$root-cause-analysis"), "正文 $skill 须无损序列化");
  assert.ok(codexSerialized.prompt.includes("@src/app.ts"), "相对路径 @file 须无损序列化");
  assert.ok(codexSerialized.prompt.includes('@"docs/my doc.md"'), "含空格路径须以引号形式无损序列化");
  assert.ok(codexSerialized.prompt.includes("@E:/projA/README.md"), "跨项目绝对路径须无损往返序列化");
  assert.equal(codexSerialized.inlineQuotes.length, 2, "行内短引用须产出实时精确 promptRange");
  for (const iq of codexSerialized.inlineQuotes) {
    assert.ok(Array.isArray(iq.promptRange) && iq.promptRange[1] > iq.promptRange[0], "每条行内引用须携带有效 Unicode 码点 promptRange");
    const chars = [...codexSerialized.prompt];
    const sliced = chars.slice(iq.promptRange[0], iq.promptRange[1]).join("");
    assert.ok(sliced.includes(iq.text), `promptRange 切片应精准包含引用正文，实际得到 ${sliced}`);
  }
  assert.deepEqual(
    codexSerialized.codexSkills,
    [
      { name: "extra-declared", path: "C:/skills/extra/SKILL.md" },
      { name: "root-cause-analysis", path: "C:/skills/root-cause-analysis/SKILL.md" },
      { name: "deploy", path: "C:/skills/deploy/SKILL.md" },
    ],
    "Codex 须输出去重后的有效文件型 codexSkills 载荷",
  );

  // 删除全部 Codex Skill 芯片后，codexSkills 须显式输出空数组 [] 供服务端清除旧 skill
  const codexNoSkills = draftMod.serializeEditableMessageDraft({
    docText: "仅保留普通正文",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    backend: "codex",
  });
  assert.deepEqual(codexNoSkills.codexSkills, [], "删光 Codex Skill 后须显式输出空数组 []");

  // 2) Claude / Antigravity 命令型 Skill（/command）+ 文件提及 + 行内短引用无损往返
  const claudeText = "先跑 /fai-ops 检查 @crates/elves-harness/src/http_api.rs 和 「超时日志」";
  const claudeQuoteStart = [...claudeText.slice(0, claudeText.indexOf("「超时日志」"))].length;
  const claudeQuoteEnd = claudeQuoteStart + [..."「超时日志」"].length;
  const claudeExtracted = draftMod.extractEditableMessageDraft(
    {
      id: "m-rich-claude",
      turnId: "t-rich-claude",
      role: "user",
      text: claudeText,
      inlineQuotes: [{ id: "iq-c1", kind: "message", placement: "inline", text: "超时日志", promptRange: [claudeQuoteStart, claudeQuoteEnd] }],
    },
    {
      backend: "claude",
      threadId: "claude:inst-1:sess-1",
      skillOptions: {
        slashSkills: [{ name: "fai-ops", command: "fai-ops", backend: "claude", path: "claude-skill:fai-ops", displayName: "fai-ops" }],
      },
    },
  );
  assert.deepEqual(
    claudeExtracted.skills.map(s => ({ name: s.name, path: s.path, backend: s.backend })),
    [{ name: "fai-ops", path: "claude-skill:fai-ops", backend: "claude" }],
    "Claude /command 须反解析为命令型 skillMention",
  );
  assert.deepEqual(
    claudeExtracted.fileMentions.map(m => m.path),
    ["crates/elves-harness/src/http_api.rs"],
  );
  assert.equal(claudeExtracted.inlineQuotes.length, 1);
  const claudeSerialized = draftMod.serializeEditableMessageDraft({
    docText: claudeExtracted.docText,
    skills: claudeExtracted.skills,
    fileMentions: claudeExtracted.fileMentions,
    inlineQuotes: claudeExtracted.inlineQuotes,
    backend: "claude",
  });
  assert.equal(claudeSerialized.prompt, claudeText, "Claude 编辑草稿往返序列化须 100% 字节级一致");
  assert.equal(claudeSerialized.codexSkills, undefined, "非 Codex 后端不发送 codexSkills 数组");

  // 3) ProseMirror 跨项目绝对路径受控隔离：默认主输入区拦截，仅历史编辑 allowAbsoluteFileMentions: true 放行
  const mainDoc = pmMod.buildDocFromParts("看 ", [], false, null, [{ path: "E:/projA/README.md", _offset: 2 }], [], false);
  const mainExtracted = pmMod.extractStateFromDoc(mainDoc);
  assert.equal(mainExtracted.fileMentions.length, 0, "默认主输入区 buildDocFromParts 必须继续拦截绝对路径");

  const editDoc = pmMod.buildDocFromParts("看 ", [], false, null, [{ path: "E:/projA/README.md", _offset: 2 }], [], false, { allowAbsoluteFileMentions: true });
  const editExtracted = pmMod.extractStateFromDoc(editDoc, { allowAbsoluteFileMentions: true });
  assert.equal(editExtracted.fileMentions.length, 1, "历史编辑态 allowAbsoluteFileMentions=true 须保留跨项目绝对路径芯片");
  assert.equal(editExtracted.fileMentions[0].path, "E:/projA/README.md");
  assert.equal(editExtracted.fileMentions[0].isAbsolute, true);

  // 4) MessageEditInline SSR（传入 createPromptEditor）与生产透传接线校验
  const richSsrHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: codexItem,
      backend: "codex",
      supportsHistoryEdit: true,
      revertsFiles: true,
      createPromptEditor: () => ({ destroy: () => {} }),
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(richSsrHtml, /data-role="prosemirror-host"/, "传入 createPromptEditor 时须挂载 ProseMirror 富文本编辑宿主");
  assert.match(richSsrHtml, /role="textbox"[^>]*aria-multiline="true"/, "ProseMirror 行内编辑宿主须具备 textbox 无障碍语义");
  assert.match(richSsrHtml, /aria-label="编辑历史消息"/, "ProseMirror 行内编辑宿主须保持准确 aria-label");
  assert.match(richSsrHtml, /aria-describedby="message-editor-hint-/, "ProseMirror 行内编辑宿主须保持 aria-describedby 关联");

  const rowAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx");
  const editEl = findJsxOpenings(rowAst, el => getMemberPath(el.name) === "MessageEditInline")[0];
  assert.equal(getMemberPath(getJsxAttrValueNode(editEl, "createPromptEditor")), "props.createPromptEditor", "ConversationMessageRow 须透传 createPromptEditor 至 MessageEditInline");
  assert.equal(getMemberPath(getJsxAttrValueNode(editEl, "onOpenFileLink")), "props.onOpenFileLink", "ConversationMessageRow 须透传 onOpenFileLink 供编辑态点击打开文件与 Skill");
  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  let hasEditDraftChange = false;
  walkAst(rootAst.program, n => {
    if (n.type === "Property" && getPropertyKeyName(n.key, n.computed) === "onMessageEditDraftChange") hasEditDraftChange = true;
  });
  assert.ok(hasEditDraftChange, "WorkspaceRootApp 须通过 onMessageEditDraftChange 同步富文本草稿给空闲中止恢复");

  // 5) 边界场景回归：含空格/<...> Skill 路径、多枚声明式 leadingSkills 空格隔离、threadCwd 继承 isDir、顶部浮层下翻、右键放行与粘贴、空闲中止保留富标签
  const spaceSkillExtracted = draftMod.extractEditableMessageDraft(
    {
      id: "m-edge-space-skill",
      turnId: "t-edge-1",
      role: "user",
      text: "请用 [space-skill](C:/my skills/space/SKILL.md) 与 [angle-skill](<C:/my skills/angle/SKILL.md>) 处理",
      skills: [
        { name: "space-skill", path: "C:/my skills/space/SKILL.md" },
        { name: "angle-skill", path: "C:/my skills/angle/SKILL.md" },
      ],
    },
    { backend: "codex", threadId: "t-codex" },
  );
  assert.deepEqual(
    spaceSkillExtracted.skills.map(s => ({ name: s.name, path: s.path })),
    [
      { name: "space-skill", path: "C:/my skills/space/SKILL.md" },
      { name: "angle-skill", path: "C:/my skills/angle/SKILL.md" },
    ],
    "含空格或 <...> 包裹路径的 Codex Markdown Skill 链接必须准确反解析",
  );

  const leadingSkillsExtracted = draftMod.extractEditableMessageDraft(
    {
      id: "m-edge-leading",
      turnId: "t-edge-2",
      role: "user",
      text: "@src/index.ts 详情",
      fileMentions: [{ path: "src/index.ts" }],
      skills: [
        { name: "skill-a", path: "C:/skills/a/SKILL.md" },
        { name: "skill-b", path: "C:/skills/b/SKILL.md" },
      ],
    },
    { backend: "codex", threadId: "t-codex" },
  );
  const leadingSkillsSerialized = draftMod.serializeEditableMessageDraft({
    docText: leadingSkillsExtracted.docText,
    skills: leadingSkillsExtracted.skills,
    fileMentions: leadingSkillsExtracted.fileMentions,
    inlineQuotes: leadingSkillsExtracted.inlineQuotes,
    backend: "codex",
  });
  assert.equal(
    leadingSkillsSerialized.prompt,
    "$skill-a $skill-b @src/index.ts 详情",
    "多枚未写在正文的声明式 Skill 之间及与开头芯片之间必须留 1 个空格防止粘连",
  );

  const dirMatchExtracted = draftMod.extractEditableMessageDraft(
    {
      id: "m-edge-dir",
      turnId: "t-edge-3",
      role: "user",
      text: "检查 @src/utils 目录",
      fileMentions: [{ path: "E:/proj/src/utils", isDir: true, projectId: "proj-1" }],
    },
    { backend: "codex", threadId: "t-codex", threadCwd: "E:/proj" },
  );
  assert.equal(dirMatchExtracted.fileMentions.length, 1);
  assert.equal(dirMatchExtracted.fileMentions[0].path, "src/utils");
  assert.equal(dirMatchExtracted.fileMentions[0].isDir, true, "传 threadCwd 时须用 Codex 绝对路径 item.fileMentions 匹配正文相对路径并继承 isDir");
  assert.equal(dirMatchExtracted.fileMentions[0].projectId, "proj-1");

  const flippedPos = lifecycleHelpersMod.computeQuotePreviewPosition({ left: 100, top: 40, bottom: 64 }, { width: 1200, height: 800 });
  assert.equal(flippedPos.placement, "bottom", "触发芯片靠近视口顶部（top < 200）且下方空间充裕时必须自动翻转至下方");
  assert.equal(flippedPos.top, 72);
  const normalPos = lifecycleHelpersMod.computeQuotePreviewPosition({ left: 100, top: 500, bottom: 524 }, { width: 1200, height: 800 });
  assert.equal(normalPos.placement, "top", "正常视口中下部仍保持顶部弹出");

  assert.match(userLayerMod.NON_MESSAGE_MENU_TARGET_SELECTOR, /\.message-editor/, "外层消息右键选择器须放行 .message-editor");
  assert.match(userLayerMod.NON_MESSAGE_MENU_TARGET_SELECTOR, /\[contenteditable="true"\]/, "外层消息右键选择器须放行 contenteditable 编辑区");
  const prevDomParser = globalThis.DOMParser;
  globalThis.DOMParser = class MockDomParser {
    parseFromString(rawHtml) {
      const pathMatch = String(rawHtml).match(/data-file-mention-path="([^"]+)"/);
      const child = pathMatch
        ? {
            nodeType: 1,
            tagName: "SPAN",
            classList: { contains: cls => cls === "inline-file" },
            getAttribute: name => (name === "data-file-mention-path" ? pathMatch[1] : name === "data-elves-file-mention" ? "1" : null),
            querySelector: () => null,
            textContent: pathMatch[1].split("/").at(-1) || pathMatch[1],
            childNodes: [],
          }
        : null;
      return { body: { childNodes: child ? [child] : [] } };
    }
  };
  try {
    let capturedAllowed = null;
    let capturedBlocked = null;
    const pasteHtml = '<span class="inline-file" data-elves-file-mention="1" data-file-mention-path="E:/other/app.ts">app.ts</span>';
    const ctxPasteAllowed = lifecycleHelpersMod.createPromptContextMenuPasteHandler({
      isDisposed: () => false,
      isConnectedElement: () => true,
      isPromptDisabled: () => false,
      isPaneConnected: () => true,
      getVersion: () => 1,
      getBackend: () => "codex",
      allowAbsoluteFileMentions: true,
      readClipboardPayload: async () => ({ handled: true, text: "@E:/other/app.ts", html: pasteHtml }),
      onApplyPastedInlineMentions: parsed => {
        capturedAllowed = parsed;
        return { handled: true };
      },
    });
    const ctxPasteBlocked = lifecycleHelpersMod.createPromptContextMenuPasteHandler({
      isDisposed: () => false,
      isConnectedElement: () => true,
      isPromptDisabled: () => false,
      isPaneConnected: () => true,
      getVersion: () => 1,
      getBackend: () => "codex",
      readClipboardPayload: async () => ({ handled: true, text: "@E:/other/app.ts", html: pasteHtml }),
      onApplyPastedInlineMentions: parsed => {
        capturedBlocked = parsed;
        return { handled: true };
      },
    });
    assert.equal((await ctxPasteAllowed()).handled, true);
    assert.equal(capturedAllowed?.fileMentions?.[0]?.path, "E:/other/app.ts", "历史编辑右键粘贴开启 allowAbsoluteFileMentions 后须还原跨项目绝对路径芯片");
    assert.equal(capturedAllowed?.fileMentions?.[0]?.isAbsolute, true);
    await ctxPasteBlocked();
    assert.equal(capturedBlocked, null, "主输入区默认右键粘贴必须继续拦截跨项目绝对路径芯片");
  } finally {
    if (prevDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDomParser;
  }

  const memMap = new Map();
  const memStorage = {
    getItem: k => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: k => memMap.delete(k),
  };
  const recoveryCtrl = composerCtrlMod.createComposerController({
    sessionStore: storesMod.useSessionStore,
    threadLiveStore: storesMod.createThreadLiveStore(),
    receiptStore: storesMod.createReceiptStore(),
    sessionStorage: memStorage,
    transport: { requestJson: async () => ({}), isNativeClient: () => false },
  });
  try {
    const richRec = await recoveryCtrl.saveAbortedMessageEditRecovery({
      threadId: "t-abort-rich",
      text: "请用 $root-cause-analysis 看 @src/app.ts 的 「核心报错」",
      originalText: "原消息",
      draftText: "请用  看  的 ",
      skills: [{ name: "root-cause-analysis", path: "C:/skills/root-cause-analysis/SKILL.md", _offset: 3, _order: 0 }],
      fileMentions: [{ path: "src/app.ts", _offset: 6, _order: 1 }],
      inlineQuotes: [{ id: "iq-a", kind: "message", text: "核心报错", _offset: 9, _order: 2 }],
      reason: "编辑已中止",
    });
    assert.equal(richRec?.draft.text, "请用  看  的 ", "无跨项目绝对路径的空闲中止恢复须保留 ProseMirror 富草稿文本");
    assert.equal(richRec?.draft.skills?.length, 1);
    assert.equal(richRec?.draft.fileMentions?.length, 1);
    assert.equal(richRec?.draft.inlineQuotes?.length, 1);

    const absRec = await recoveryCtrl.saveAbortedMessageEditRecovery({
      threadId: "t-abort-abs",
      text: "看 @E:/other/app.ts 详情",
      originalText: "原消息",
      draftText: "看  详情",
      skills: [],
      fileMentions: [{ path: "E:/other/app.ts", isAbsolute: true, _offset: 2, _order: 0 }],
      inlineQuotes: [],
      reason: "编辑已中止",
    });
    assert.equal(absRec?.draft.text, "看 @E:/other/app.ts 详情", "含跨项目绝对路径的空闲中止恢复须安全回退为序列化纯文本以防主输入框丢失");
    assert.deepEqual(absRec?.draft.fileMentions, []);
  } finally {
    recoveryCtrl.dispose();
  }
});

test("Antigravity P0-1/P0-2/P0-3：新建权限回退实例默认、首次点默认同值落盘、已有会话发送不传 permissionMode 与创建交接保真", async () => {
  const [composerMod, auxMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"),
  ]);

  // 1) P0-1：resolveCreationPermissionModePayload 对 Antigravity 采纳合法实例默认展示值，目录未就绪或非法值返回 undefined（绝不硬编码 "default"）
  assert.equal(
    composerMod.resolveCreationPermissionModePayload({
      backend: "antigravity",
      capabilities: { sessionPermissions: true },
      explicitDraftPermission: null,
      resolvedRememberedPermission: null,
      displayPermissionMode: "bypassPermissions",
    }),
    "bypassPermissions",
    "无显式/记忆选择时应采纳当前已加载的合法实例默认展示值 bypassPermissions",
  );
  assert.equal(
    composerMod.resolveCreationPermissionModePayload({
      backend: "antigravity",
      capabilities: { sessionPermissions: true },
      explicitDraftPermission: null,
      resolvedRememberedPermission: null,
      displayPermissionMode: "",
    }),
    undefined,
    "权限目录尚未加载完时应返回 undefined 交由后端读取实例默认，绝不塞入 default",
  );
  assert.equal(
    composerMod.resolveCreationPermissionModePayload({
      backend: "antigravity",
      capabilities: { sessionPermissions: true },
      explicitDraftPermission: null,
      resolvedRememberedPermission: null,
      displayPermissionMode: "invalid-mode",
    }),
    undefined,
    "非法展示值不得被降级成 default",
  );
  assert.equal(
    composerMod.resolveCreationPermissionModePayload({
      backend: "antigravity",
      capabilities: { sessionPermissions: true },
      explicitDraftPermission: "auto",
      resolvedRememberedPermission: "accept-edits",
      displayPermissionMode: "bypassPermissions",
    }),
    "auto",
    "显式草稿选择优先级最高",
  );
  assert.equal(
    composerMod.resolveCreationPermissionModePayload({
      backend: "antigravity",
      capabilities: { sessionPermissions: true },
      explicitDraftPermission: null,
      resolvedRememberedPermission: "accept-edits",
      displayPermissionMode: "bypassPermissions",
    }),
    "accept-edits",
    "共享记忆选择优先于实例默认展示值",
  );

  // 2) P0-1：新建页仅展示实例默认值（hasExplicitNewChatChoice=false）时，首次手点当前同值必须成功落盘草稿与共享记忆，二次点击仍幂等返回 false
  let hasExplicitChoice = false;
  let currentMode = "bypassPermissions";
  const persisted = [];
  const remembered = [];
  const ctrl = auxMod.createPermissionModeController({
    getContext: () => ({
      authScope: "scope-agy-p0",
      backend: "antigravity",
      instanceId: "antigravity:local",
      creating: true,
      threadId: null,
      currentMode,
      hasExplicitNewChatChoice: hasExplicitChoice,
    }),
    persistNewChatDraftPermission: patch => {
      persisted.push(patch);
      currentMode = patch.permissionMode;
      hasExplicitChoice = true;
    },
    rememberNewChat: patch => {
      remembered.push(patch);
    },
    setThreadPermissionMode: async () => ({ appliesTo: "immediate" }),
    onConfirmedThreadPermission: () => {},
    showNotice: () => {},
  });
  assert.equal(await ctrl.change("bypassPermissions"), true, "未显式落盘的新建默认展示同值首次点击必须落盘");
  assert.deepEqual(persisted, [{ permissionMode: "bypassPermissions", permissionBackend: "antigravity" }]);
  assert.deepEqual(remembered, [{ permissionMode: "bypassPermissions" }]);
  assert.equal(await ctrl.change("bypassPermissions"), false, "落盘后再次选择同一权限必须幂等返回 false");
  assert.equal(persisted.length, 1);
  assert.equal(remembered.length, 1);

  // 2b) P0-2 & P1-1 边界：新建页权限目录尚未加载完时 resolveNewChatPermissionMode 返回 ""（不误传 "default" 覆盖实例默认无限制）；
  //     重置新建草稿（resetNewChatChoice）且外部记忆未落盘时，再次点击默认同值可重新落盘
  assert.equal(auxMod.resolveNewChatPermissionMode("antigravity", false, null, undefined, null, [], ""), "", "权限目录未就绪时必须返回空串而非硬编码 default");
  assert.equal(
    auxMod.resolveNewChatPermissionMode("antigravity", false, null, undefined, null, ["default", "bypassPermissions"], "bypassPermissions"),
    "bypassPermissions",
    "权限目录就绪后返回实例默认 bypassPermissions",
  );
  hasExplicitChoice = false;
  ctrl.resetNewChatChoice();
  assert.equal(await ctrl.change("bypassPermissions"), true, "resetNewChatChoice 重置后应允许再次点击默认同值落盘");
  assert.equal(persisted.length, 2);

  // 3) P0-2：已有会话（creating=false）无论是普通直发、运行中引导还是入队，请求载荷绝不得携带 UI 派生的 permissionMode
  for (const sendCase of [
    { label: "直发", running: false, draftExtra: {} },
    { label: "运行中引导", running: true, draftExtra: { sendMode: "steer" } },
    { label: "运行中入队", running: true, draftExtra: { queueOnly: true } },
  ]) {
    const fx = await createSendAuxTestFixture({
      callImpl: async () => ({ state: "completed", result: { ok: true, threadId: "t-agy-existing" } }),
    });
    if (sendCase.running) {
      fx.liveStore.getState().ingestStatus("t-agy-existing", { status: { type: "active" } });
    }
    const out = await fx.composer.submitMessage({
      ownerKey: "main",
      creating: false,
      threadId: "t-agy-existing",
      backend: "antigravity",
      instanceId: "antigravity:local",
      capabilities: { sessionPermissions: true, sessionSendMode: true },
      connected: true,
      draft: {
        text: `测试${sendCase.label}`,
        permissionMode: "default",
        ...sendCase.draftExtra,
      },
    });
    assert.equal(out.status === "completed" || out.status === "queued", true, `${sendCase.label} 应发送成功`);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].reqPath, "/api/action/send");
    assert.equal(Object.hasOwn(fx.calls[0].payload, "permissionMode"), false, `${sendCase.label} 发送载荷绝不得携带 permissionMode`);
    fx.composer.dispose();
  }

  // 4) P0-3：buildPendingCreatedThreadHandover 保留新建 permissionMode，防首个 /api/read/thread 回包前权限按钮闪回默认
  const server = await getComposerSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.buildPendingCreatedThreadHandover, "function");
  const handover = rootMod.buildPendingCreatedThreadHandover({
    threadId: "t-agy-handover-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    projectId: "proj-1",
    permissionMode: "bypassPermissions",
    submittedDraft: { text: "新会话首句", attachments: [], quotes: [], inlineQuotes: [], fileMentions: [], skills: [] },
    projects: [{ id: "proj-1", name: "Elves", cwd: "E:/code" }],
    instances: [{ id: "antigravity:local" }],
  });
  assert.equal(handover.permissionMode, "bypassPermissions", "创建交接快照必须保留本次新建权限模式");
});

test("Antigravity P1：setThreadPermissionMode 透传 nativeSettings/pendingReason 且 createPermissionModeController 输出方案 A 定稿 Toast", async () => {
  const [{ createComposerCatalogController }, auxMod, storesMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
  ]);

  const liveStore = storesMod.createThreadLiveStore();
  const pendingNativeSettings = {
    permissionMode: "default",
    changes: {
      permissionMode: {
        requested: "bypassPermissions",
        state: "pending",
        reason: "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
      },
    },
  };
  const cat = createComposerCatalogController({
    threadLiveStore: liveStore,
    transport: {
      requestJson: async () => ({
        state: "completed",
        result: {
          threadId: "t-agy-p1",
          instanceId: "antigravity:local",
          permissionMode: "bypassPermissions",
          permissionRevision: 2,
          appliesTo: "nextTurn",
          permissionPending: true,
          pendingReason: "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
          nativeSettings: pendingNativeSettings,
        },
      }),
    },
  });

  const savedResult = await cat.setThreadPermissionMode("t-agy-p1", "antigravity:local", "bypassPermissions");
  assert.equal(savedResult.permissionPending, true);
  assert.equal(savedResult.pendingReason, "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。");
  assert.deepEqual(savedResult.nativeSettings, pendingNativeSettings);
  assert.deepEqual(
    liveStore.getState().byThreadId["t-agy-p1"]?.thread?.nativeSettings,
    pendingNativeSettings,
    "setThreadPermissionMode 须将 nativeSettings 同步入 liveStore",
  );

  const notices = [];
  let currentMode = "default";
  let nextMockResult = {
    appliesTo: "nextTurn",
    permissionPending: true,
    pendingReason: "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
  };
  const ctrl = auxMod.createPermissionModeController({
    getContext: () => ({
      authScope: "scope-agy-p1",
      backend: "antigravity",
      instanceId: "antigravity:local",
      creating: false,
      threadId: "t-agy-p1",
      currentMode,
    }),
    persistNewChatDraftPermission: () => {},
    rememberNewChat: () => {},
    setThreadPermissionMode: async () => nextMockResult,
    onConfirmedThreadPermission: (_id, mode) => {
      currentMode = mode;
    },
    showNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
  });

  // 1) 带后端 pendingReason
  await ctrl.change("bypassPermissions");
  assert.deepEqual(notices.at(-1), {
    msg: "已保存为“无限制”；当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
    isErr: false,
  });

  // 2) 未带 pendingReason 时兜底「本轮结束后自动生效。」
  nextMockResult = { appliesTo: "nextTurn", permissionPending: true };
  await ctrl.change("default");
  assert.deepEqual(notices.at(-1), {
    msg: "已保存为“询问确认”；本轮结束后自动生效。",
    isErr: false,
  });

  // 3) 空闲切换立即生效
  nextMockResult = { appliesTo: "immediate", permissionPending: false };
  await ctrl.change("bypassPermissions");
  assert.deepEqual(notices.at(-1), { msg: "会话权限已生效。", isErr: false });
});

test("Antigravity P2：approvalHeaderHint 映射零增高不污染正文副标题，审批卡顶栏左侧同行内联单行省略且右侧控件 shrink-0", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const server = await getComposerSsrServer();
  const [actionPartsMod, uiMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/ApprovalActionParts.tsx"),
    server.ssrLoadModule("@elves/ui"),
  ]);

  // 1) 携带 approvalHeaderHint 且无显式 approvalDescription 时：仅写入 headerHint，不得把兜底 reason 塞入 description/reason
  const hintEntry = {
    id: "req-agy-hint-1",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    threadId: "t-agy-p2",
    isElicitation: false,
    status: "pending",
    params: {
      approvalCategory: "command",
      approvalTitle: "允许运行此命令？",
      approvalHeaderHint: "由本地 PreToolUse 钩子要求确认",
      reason: "由本地 PreToolUse 钩子要求确认",
      command: "rm -rf ./dist",
    },
  };
  const projectedHint = projectDockEntries([hintEntry], []).approvals[0];
  assert.equal(projectedHint.headerHint, "由本地 PreToolUse 钩子要求确认");
  assert.equal(projectedHint.description, undefined, "有 approvalHeaderHint 且无显式 approvalDescription 时不得回退 p.reason 到 description");
  assert.equal(projectedHint.reason, undefined, "有 approvalHeaderHint 时不得保留重复 reason 触发正文副标题");

  // 2) 未携带 approvalHeaderHint 的 Codex/Claude 命令审批：原有 reason -> description 推导零回归
  const legacyEntry = {
    id: "req-codex-legacy-1",
    method: "item/commandExecution/requestApproval",
    kind: "command",
    threadId: "t-codex-p2",
    isElicitation: false,
    status: "pending",
    params: {
      approvalCategory: "command",
      approvalTitle: "允许运行此命令？",
      reason: "需要修改工作区外文件",
      command: "cat /etc/hosts",
    },
  };
  const projectedLegacy = projectDockEntries([legacyEntry], []).approvals[0];
  assert.equal(projectedLegacy.headerHint, undefined);
  assert.equal(projectedLegacy.description, "需要修改工作区外文件");
  assert.equal(projectedLegacy.reason, "需要修改工作区外文件");

  // 3) SSR 验证 ApprovalCardHeaderRow + ApprovalCardBodyDetails：
  //    原因提示内联在顶部 .approval-identity（不含「无限制模式：」前缀），正文标题下无 .approval-reason，右侧 .approval-deck-controls 保持 shrink-0
  const identity = actionPartsMod.resolveApprovalIdentity(projectedHint.kind);
  const renderedHtml = renderToStaticMarkup(
    React.createElement(
      uiMod.TooltipProvider,
      { delay: 300 },
      React.createElement(
        React.Fragment,
        null,
        React.createElement(actionPartsMod.ApprovalCardHeaderRow, {
          approval: projectedHint,
          identity,
          deckEntries: [
            { id: projectedHint.id, kind: "approval" },
            { id: "req-agy-hint-2", kind: "approval" },
          ],
          safeDeckIdx: 0,
          totalApprovalCount: 2,
          onSelectDeckRequest: () => {},
          onCollapse: () => {},
        }),
        React.createElement(actionPartsMod.ApprovalCardBodyDetails, {
          approval: projectedHint,
        }),
      ),
    ),
  );
  assert.match(renderedHtml, /approval-identity flex min-w-0 flex-1/);
  assert.match(renderedHtml, /approval-kind-label shrink-0">终端<\/span>/);
  assert.match(renderedHtml, /data-role="approval-header-hint"/);
  assert.match(renderedHtml, /approval-inline-hint-text min-w-0 truncate text-muted">由本地 PreToolUse 钩子要求确认<\/span>/);
  assert.doesNotMatch(renderedHtml, /无限制模式：/, "顶栏内联提示严禁拼接权限模式前缀");
  assert.doesNotMatch(renderedHtml, /class="approval-reason/, "headerHint 承载原因时标题下不得再多渲染一行 .approval-reason");
  assert.match(renderedHtml, /approval-deck-controls ml-auto flex shrink-0/);
});

test("Antigravity TC-01 回归：create 回包 permissionMode 透传交接快照，且早期无 permissionMode 局部 threadSlice.thread 到达时不闪回询问确认", async () => {
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const server = await getComposerSsrServer();
  const { buildPendingCreatedThreadHandover, resolveCurrentCreatedHandover } = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  // 1) 冷刷新极速发送（前端未显式传 permissionMode）时，create 回包的 permissionMode="bypassPermissions" 必须透传给 onAccepted 与 outcome
  let acceptedSnapshot = null;
  const ctrl = createComposerController({
    transport: {
      requestJson: async reqPath => {
        assert.equal(reqPath, "/api/action/create");
        return {
          state: "completed",
          result: {
            ok: true,
            threadId: "antigravity-tc01-created",
            turnId: "turn-1",
            deliveryState: "accepted",
            permissionMode: "bypassPermissions",
          },
        };
      },
      getAuthScope: () => '["dev-tc01",1]',
      randomId: () => `rcpt-tc01-${Math.random().toString(16).slice(2, 8)}`,
    },
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    sessionStore: useSessionStore,
    recoveryStore: null,
  });

  try {
    const outcome = await ctrl.submitMessage({
      creating: true,
      threadId: null,
      backend: "antigravity",
      instanceId: "antigravity:wsl:test",
      capabilities: { antigravitySessions: true, sessionPermissions: true },
      draft: { text: "冷刷新极速发送" },
      onAccepted: info => {
        acceptedSnapshot = info;
      },
    });
    assert.equal(outcome.status, "completed");
    assert.equal(acceptedSnapshot?.threadId, "antigravity-tc01-created");
    assert.equal(acceptedSnapshot?.permissionMode, "bypassPermissions", "onAccepted 必须携带服务端 create 回包解析出的 permissionMode");
    assert.equal(outcome.permissionMode, "bypassPermissions", "SubmitMessageOutcome 必须同步携带服务端 create 回包的 permissionMode");

    // 2) 早期实时事件先于 /api/read/thread 创建了不含 permissionMode 的局部 threadSlice.thread 时，
    //    经真实生产 useWorkspaceRootAux（threadMeta.permissionMode ?? handoverPermissionMode + resolveExistingThreadPermissionMode）校验：
    //    handoverPermissionMode 持续生效避免闪回 default，直至权威 threadMeta.permissionMode 到达才让权
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { useWorkspaceRootAux } = await server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts");
    const probeAuxPermissionMode = ({ threadMeta, handoverPermissionMode }) => {
      let observedMode = null;
      const Probe = () => {
        const aux = useWorkspaceRootAux({
          ownerKey: "main",
          authenticated: false,
          connected: true,
          readOnly: false,
          creating: false,
          selectedThreadId: "antigravity-tc01-created",
          selectedProjectId: null,
          activeBackend: "antigravity",
          activeInstanceId: "antigravity:wsl:test",
          capabilities: { antigravitySessions: true, sessionPermissions: true },
          draft: { text: "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
          updateDraft: () => {},
          composer: ctrl,
          approval: {
            withdrawQueuedMessageToDraft: async () => ({ status: "completed", withdrawnDraft: null, queueInsertBeforeIds: [] }),
            reloadQueue: async () => [],
          },
          transport: { requestJson: async () => ({}), getAuthScope: () => '["dev-tc01",1]' },
          showNotice: () => {},
          authScope: '["dev-tc01",1]',
          isRunning: true,
          handoverPermissionMode,
          threadMeta,
          threadTurns: [],
        });
        observedMode = aux.permissionMode;
        return null;
      };
      renderToStaticMarkup(React.createElement(Probe));
      return observedMode;
    };

    const handover = buildPendingCreatedThreadHandover({
      threadId: "antigravity-tc01-created",
      authEpoch: 1,
      backend: "antigravity",
      instanceId: "antigravity:wsl:test",
      permissionMode: acceptedSnapshot?.permissionMode ?? undefined,
      submittedDraft: { text: "冷刷新极速发送", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] },
      projects: [],
      instances: [],
    });
    const activeDuringPartialLiveEvent = resolveCurrentCreatedHandover({
      creating: false,
      selectedThreadId: "antigravity-tc01-created",
      pendingCreatedThread: handover,
      authEpoch: 1,
    });
    const partialThreadMeta = { id: "antigravity-tc01-created", status: "running" };
    const effectiveDuringPartial = probeAuxPermissionMode({
      threadMeta: partialThreadMeta,
      handoverPermissionMode: activeDuringPartialLiveEvent?.permissionMode,
    });
    assert.equal(effectiveDuringPartial, "bypassPermissions", "早期局部 threadSlice.thread 缺少 permissionMode 时生产权限合并逻辑绝不得闪回 default");

    const authoritativeThreadMeta = { id: "antigravity-tc01-created", status: "running", permissionMode: "auto" };
    const effectiveAfterRead = probeAuxPermissionMode({
      threadMeta: authoritativeThreadMeta,
      handoverPermissionMode: activeDuringPartialLiveEvent?.permissionMode,
    });
    assert.equal(effectiveAfterRead, "auto", "权威 /api/read/thread 返回 permissionMode 后生产权限合并逻辑须立即让权给服务端真值");

    // 对照：无交接快照且局部 threadMeta 无 permissionMode 时，生产逻辑回退 default
    const effectiveWithoutHandover = probeAuxPermissionMode({
      threadMeta: partialThreadMeta,
      handoverPermissionMode: undefined,
    });
    assert.equal(effectiveWithoutHandover, "default", "无 handoverPermissionMode 且局部 threadMeta 缺失时应按 Antigravity 默认回退 default");

    // 3) Claude 新建切入交接保真：create 回包直返具体生效权限（如 bypassPermissions）时直接采用；
    //    若回包为 configured 或缺失，优先采用新建页当前已加载的具体展示模式（如实例默认 bypassPermissions），不退化为空或 configured
    const { resolveHandoverInitialPermissionMode } = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    assert.equal(
      resolveHandoverInitialPermissionMode({
        backend: "claude",
        acceptedPermissionMode: "bypassPermissions",
        capabilities: { claudeSessions: true, sessionPermissions: true },
        displayPermissionMode: "default",
      }),
      "bypassPermissions",
      "Claude create 回包返回真实生效 bypassPermissions 时 handover 必须直接采用",
    );
    assert.equal(
      resolveHandoverInitialPermissionMode({
        backend: "claude",
        acceptedPermissionMode: "configured",
        capabilities: { claudeSessions: true, sessionPermissions: true },
        displayPermissionMode: "bypassPermissions",
      }),
      "bypassPermissions",
      "Claude 配置继承载荷为 configured 时 handover 必须回退新建页具体展示的实例默认 bypassPermissions",
    );

    // 4) createPermissionCatalogController.remember：设置页保存实例默认权限后实时刷新 60s 内权限目录缓存，无需刷新整页
    const { createPermissionCatalogController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    let latestSnapshots = {};
    const catCtrl = createPermissionCatalogController({
      getScope: () => '["dev-tc01",1]',
      loadPermissions: async () => ({
        ok: true,
        instanceId: "antigravity:wsl:test",
        backend: "antigravity",
        supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"],
        settings: { permissionMode: "default" },
      }),
      onChange: next => {
        latestSnapshots = next;
      },
    });
    try {
      const firstLoaded = await catCtrl.load("antigravity:wsl:test");
      assert.equal(firstLoaded?.defaultMode, "default");
      const remembered = catCtrl.remember("antigravity:wsl:test", {
        ok: true,
        instanceId: "antigravity:wsl:test",
        backend: "antigravity",
        supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"],
        settings: { permissionMode: "bypassPermissions" },
      });
      assert.equal(remembered?.defaultMode, "bypassPermissions");
      assert.equal(latestSnapshots["antigravity:wsl:test"]?.defaultMode, "bypassPermissions");
      const cachedWithinTtl = await catCtrl.load("antigravity:wsl:test");
      assert.equal(cachedWithinTtl?.defaultMode, "bypassPermissions", "remember 更新后 60s TTL 内读取必须返回最新保存的默认权限");
    } finally {
      catCtrl.dispose();
    }
  } finally {
    ctrl.dispose();
  }
});

test("阶段 1 返工 F8：quoteOverflowObserver 宽度为 0 时不清除溢出标记，会话从 display: none 重新显示时重新量一次", async () => {
  const quoteOverflowMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/quoteOverflowObserver.ts");
  const { syncQuoteLabelOverflow, syncQuoteOverflowInRoot, installQuoteOverflowObserver, QUOTE_OVERFLOW_ATTR } = quoteOverflowMod;

  const makeEl = ({ clientWidth = 0, scrollWidth = 0, matches = false, attrs = {}, descendants = [] } = {}) => {
    const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
    return {
      nodeType: 1,
      isConnected: true,
      clientWidth,
      scrollWidth,
      matches: () => matches,
      closest: () => (matches ? null : null),
      querySelectorAll: () => descendants,
      getAttribute: k => attrMap.get(k) ?? null,
      hasAttribute: k => attrMap.has(k),
      setAttribute: (k, v) => {
        attrMap.set(k, String(v));
      },
      removeAttribute: k => {
        attrMap.delete(k);
      },
    };
  };

  // 1) 宽度为 0（后台 display: none）时绝不清除已有 data-quote-overflow="true"，也不给未溢出隐藏节点误打标
  const keptOverflowEl = makeEl({ clientWidth: 120, scrollWidth: 260, matches: true });
  const freshHiddenEl = makeEl({ clientWidth: 0, scrollWidth: 260, matches: true });
  assert.equal(syncQuoteLabelOverflow(keptOverflowEl), true);
  assert.equal(keptOverflowEl.getAttribute(QUOTE_OVERFLOW_ATTR), "true");

  keptOverflowEl.clientWidth = 0;
  keptOverflowEl.scrollWidth = 0;
  assert.equal(syncQuoteLabelOverflow(keptOverflowEl), true, "单节点宽度为 0 时应保持原有溢出标记不被清除");
  assert.equal(keptOverflowEl.getAttribute(QUOTE_OVERFLOW_ATTR), "true");
  syncQuoteOverflowInRoot({ querySelectorAll: () => [keptOverflowEl, freshHiddenEl] });
  assert.equal(keptOverflowEl.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "批量重测遇 0 宽度不得清除已有溢出标记");
  assert.equal(freshHiddenEl.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "原本未标溢出的 0 宽度节点不得误打标");

  // 2) installQuoteOverflowObserver：后台缩放窗口时保留标记；从 display: none（移除 hidden / 置 data-keepalive-active=true）重新显示时重新量一次
  const origMO = globalThis.MutationObserver;
  const origRO = globalThis.ResizeObserver;
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;

  let moCallback = null;
  let moOptions = null;
  let roCallback = null;
  const rafQueue = [];

  class FakeMutationObserver {
    constructor(cb) {
      moCallback = cb;
    }
    observe(_target, opts) {
      moOptions = opts;
    }
    disconnect() {}
  }
  class FakeResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    disconnect() {}
  }

  try {
    globalThis.MutationObserver = FakeMutationObserver;
    globalThis.ResizeObserver = FakeResizeObserver;
    globalThis.requestAnimationFrame = cb => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globalThis.cancelAnimationFrame = () => {};

    const labelStaysOverflow = makeEl({ clientWidth: 120, scrollWidth: 260, matches: true });
    const labelBecomesOverflow = makeEl({ clientWidth: 200, scrollWidth: 180, matches: true });
    const labelBecomesFit = makeEl({ clientWidth: 120, scrollWidth: 180, matches: true });
    const slot = makeEl({
      attrs: { "data-main-keepalive-slot": "main:t1", "data-keepalive-active": "true" },
      descendants: [labelStaysOverflow, labelBecomesOverflow, labelBecomesFit],
    });
    const root = makeEl({ descendants: [labelStaysOverflow, labelBecomesOverflow, labelBecomesFit] });

    const dispose = installQuoteOverflowObserver(root);
    try {
      assert.equal(labelStaysOverflow.getAttribute(QUOTE_OVERFLOW_ATTR), "true");
      assert.equal(labelBecomesOverflow.hasAttribute(QUOTE_OVERFLOW_ATTR), false);
      assert.equal(labelBecomesFit.getAttribute(QUOTE_OVERFLOW_ATTR), "true");

      // 切到后台（display: none）并缩放窗口：所有标签宽度变 0，ResizeObserver 触发全量重测
      slot.setAttribute("hidden", "");
      slot.setAttribute("data-keepalive-active", "false");
      labelStaysOverflow.clientWidth = 0;
      labelStaysOverflow.scrollWidth = 0;
      labelBecomesOverflow.clientWidth = 0;
      labelBecomesOverflow.scrollWidth = 0;
      labelBecomesFit.clientWidth = 0;
      labelBecomesFit.scrollWidth = 0;

      roCallback?.();
      while (rafQueue.length > 0) rafQueue.shift()();
      assert.equal(labelStaysOverflow.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "后台缩放窗口不得清除既有溢出标记");
      assert.equal(labelBecomesFit.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "后台宽度为 0 时暂不误删既有标记");

      // 核对 MutationObserver 监听属性过滤：必须监听可见性属性，禁止监听高频 style/class
      assert.equal(moOptions?.attributes, true, "MutationObserver 必须监听可见性恢复属性");
      assert.ok(Array.isArray(moOptions?.attributeFilter) && moOptions.attributeFilter.includes("hidden"), "attributeFilter 必须包含 hidden");
      assert.equal(moOptions.attributeFilter.includes("style"), false, "attributeFilter 禁止包含高频 style");
      assert.equal(moOptions.attributeFilter.includes("class"), false, "attributeFilter 禁止包含高频 class");

      // 从 display: none 重新显示（移除 hidden、恢复 data-keepalive-active="true"），并在新窗口尺寸下重测
      slot.removeAttribute("hidden");
      slot.setAttribute("data-keepalive-active", "true");
      labelStaysOverflow.clientWidth = 100;
      labelStaysOverflow.scrollWidth = 260;
      labelBecomesOverflow.clientWidth = 100; // 缩窄后由不溢出变为溢出
      labelBecomesOverflow.scrollWidth = 180;
      labelBecomesFit.clientWidth = 240; // 拉宽后由溢出变为不溢出
      labelBecomesFit.scrollWidth = 180;

      moCallback?.([
        { type: "attributes", attributeName: "hidden", target: slot },
        { type: "attributes", attributeName: "data-keepalive-active", target: slot },
      ]);
      while (rafQueue.length > 0) rafQueue.shift()();

      assert.equal(labelStaysOverflow.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "切回后仍溢出的长引用保持渐隐");
      assert.equal(labelBecomesOverflow.getAttribute(QUOTE_OVERFLOW_ATTR), "true", "后台缩窄窗口导致新溢出的引用切回后必须补上渐隐");
      assert.equal(labelBecomesFit.hasAttribute(QUOTE_OVERFLOW_ATTR), false, "后台拉宽窗口后不再溢出的引用切回后必须清除渐隐");
    } finally {
      dispose();
    }
  } finally {
    globalThis.MutationObserver = origMO;
    globalThis.ResizeObserver = origRO;
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
  }
});

test("阶段 2-2：主会话草稿移出根组件、新建页刷新恢复 $new 草稿与输入区按键局部重算接线回归", () => {
  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  const auxAst = parseTsxAst("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const composerAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx");
  const partsAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/PromptComposerParts.tsx");

  let hasRootDraftState = false;
  let hasComposerTextProp = false;
  let hasNewChatLoadDraft = false;
  walkAst(rootAst.program, n => {
    if (n.type === "VariableDeclarator" && n.id?.type === "ArrayPattern" && n.id.elements[0]?.name === "draft" && n.id.elements[1]?.name === "setDraft" && n.init?.type === "CallExpression" && getMemberPath(n.init.callee) === "useState") {
      hasRootDraftState = true;
    }
    if (n.type === "Property" && getPropertyKeyName(n.key, n.computed) === "composerText" && getMemberPath(n.value) === "draft.text") hasComposerTextProp = true;
    if (n.type === "ConditionalExpression" && getMemberPath(n.test) === "isNewChatTarget" && getMemberPath(n.consequent?.callee) === "composer.loadDraft" && n.consequent.arguments[0]?.value === null && getMemberPath(n.alternate?.callee) === "composer.loadDraft" && getMemberPath(n.alternate.arguments[0]) === "selectedThreadId") {
      hasNewChatLoadDraft = true;
    }
  });
  assert.equal(hasRootDraftState, false, "WorkspaceRootApp 不得再以根组件 useState 持有高频变更的 draft");
  assert.equal(hasComposerTextProp, false, "WorkspaceRootApp 不得通过根组件 props 向下传递高频变更的 composerText");
  assert.ok(findCalls(rootAst, c => getMemberPath(c.callee) === "useMainComposerDraftHandleRef").length > 0, "WorkspaceRootApp 须经 useMainComposerDraftHandleRef 绑定主面板草稿 Store");
  assert.ok(hasNewChatLoadDraft, "冷加载与刷新恢复草稿副作用必须同时覆盖已有会话与新建会话页（$new）");
  assert.ok(findCalls(auxAst, c => getMemberPath(c.callee) === "useComposerDraftStore.subscribe").length > 0, "useWorkspaceRootAux 须以命令式订阅同步提示词优化草稿视图，不随按键重算根组件");
  assert.ok(findCalls(composerAst, c => getMemberPath(c.callee) === "isMainComposerDraftHandleRef" && getMemberPath(c.arguments[0]) === "outerProps.editorHandleRef").length > 0, "PromptComposer 须按主面板 handleRef 直接订阅草稿 Store");
  assert.ok(findJsxOpenings(composerAst, el => getMemberPath(el.name) === "MemoComposerToolbarRow").length > 0, "PromptComposer 须缓存工具栏，避免普通打字触发整个工具栏子树重算");
  assert.ok(findCalls(partsAst, c => getMemberPath(c.callee) === "useCallback" && hasAncestor(partsAst, c, a => a.type === "VariableDeclarator" && a.id?.name === "handleDeduplicatedSelectionChanged")).length > 0, "PromptComposerParts 须对同值选区回调去重，消除单次按键双提交");
});

test("回归（TOKEN-004）：normalizeComposerMetrics 同源同轮缺配对计时连续 N=3 步才隐藏实时输出速度，重获归零且换轮/回退/不完整立即置 null", async () => {
  const { normalizeComposerMetrics, COMPOSER_METRICS_SPEED_MISS_LIMIT } = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
  assert.equal(COMPOSER_METRICS_SPEED_MISS_LIMIT, 3, "TOKEN-004：连续缺配对计时阈值 N 必须为 3");

  const base = normalizeComposerMetrics({
    source: "antigravity-acp",
    turnId: "turn-token-004",
    steps: 2,
    turnTokens: 5_000,
    totalTokens: 50_000,
    requestDurationMs: 2_000,
    timedRequests: 2,
    timedOutputTokens: 200,
    avgTokensPerSecond: 63,
    avgSpeedTurns: 3,
    avgFirstTokenMs: 320,
  });
  assert.equal(base?.tokensPerSecond, 100);
  assert.equal(base?.speedMissCount, 0);

  // 第 1 次非 requestTimingUnavailable 缺配对计时：沿用原值，speedMissCount = 1
  const miss1 = normalizeComposerMetrics(
    {
      source: "antigravity-acp",
      turnId: "turn-token-004",
      steps: 3,
      turnTokens: 6_200,
      totalTokens: 51_200,
      avgTokensPerSecond: 63,
      avgSpeedTurns: 3,
    },
    base,
  );
  assert.equal(miss1?.tokensPerSecond, 100, "第 1 次缺配对计时须沿用原实时速度防闪隐");
  assert.equal(miss1?.speedMissCount, 1);
  assert.equal(miss1?.requestDurationMs, 2_000);
  assert.equal(miss1?.timedRequests, 2);

  // 第 2 次连续缺配对计时：仍沿用原值，speedMissCount = 2
  const miss2 = normalizeComposerMetrics(
    {
      source: "antigravity-acp",
      turnId: "turn-token-004",
      steps: 3,
      turnTokens: 7_000,
      totalTokens: 52_000,
      avgTokensPerSecond: 63,
      avgSpeedTurns: 3,
    },
    miss1,
  );
  assert.equal(miss2?.tokensPerSecond, 100, "第 2 次缺配对计时（< 3）仍须沿用原速度");
  assert.equal(miss2?.speedMissCount, 2);

  // 中途重获有效配对速度：立即更新并归零 speedMissCount
  const recovered = normalizeComposerMetrics(
    {
      source: "antigravity-acp",
      turnId: "turn-token-004",
      steps: 4,
      turnTokens: 8_000,
      totalTokens: 53_000,
      requestDurationMs: 2_500,
      timedRequests: 3,
      timedOutputTokens: 300,
      avgTokensPerSecond: 65,
      avgSpeedTurns: 3,
    },
    miss2,
  );
  assert.equal(recovered?.tokensPerSecond, 120, "重获有效配对速度须立即更新");
  assert.equal(recovered?.speedMissCount, 0, "重获有效速度后 speedMissCount 必须归零");

  // 重新连续缺失 3 次：前 2 次沿用 120，第 3 次（满 N=3）置 null 隐藏
  const afterRec1 = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-004", steps: 4, turnTokens: 8_100, totalTokens: 53_100 }, recovered);
  const afterRec2 = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-004", steps: 4, turnTokens: 8_200, totalTokens: 53_200 }, afterRec1);
  const afterRec3 = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-004", steps: 4, turnTokens: 8_300, totalTokens: 53_300 }, afterRec2);
  assert.equal(afterRec1?.tokensPerSecond, 120);
  assert.equal(afterRec2?.tokensPerSecond, 120);
  assert.equal(afterRec3?.tokensPerSecond, null, "连续满 3 次缺配对计时必须置 null 隐藏实时速度");
  assert.equal(afterRec3?.requestDurationMs, null);

  // 换轮、累计 Token 回退、totalIncomplete 均立即置 null，不沿用旧速度
  const nextTurn = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-005", steps: 1, turnTokens: 300, totalTokens: 53_600 }, recovered);
  assert.equal(nextTurn?.tokensPerSecond, null, "换轮不得沿用上一轮实时速度");

  const rewound = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-004", steps: 4, turnTokens: 8_000, totalTokens: 40_000 }, recovered);
  assert.equal(rewound?.tokensPerSecond, null, "累计 Token 回退必须立即置 null");

  const incomplete = normalizeComposerMetrics(
    { source: "antigravity-acp", turnId: "turn-token-004", steps: null, turnTokens: null, totalTokens: null, totalIncomplete: true },
    recovered,
  );
  assert.equal(incomplete?.tokensPerSecond, null, "totalIncomplete 必须立即清空旧实时速度");

  // 空壳快照仅带 turnId 无任何实测指标时仍返回 null，不得因沿用旧速度而伪造有效快照
  const emptyShell = normalizeComposerMetrics({ source: "antigravity-acp", turnId: "turn-token-004" }, recovered);
  assert.equal(emptyShell, null, "仅含 turnId 的空快照不得沿用旧速度伪造底栏数据");
});

test("回归（UI-039）：stopGeneration 收到 stopped=true 或空闲终态时同步收敛本地 slice.turns 残留 inProgress 并标 stale", async () => {
  const [{ createComposerController }, { createThreadLiveStore, isThreadSliceActive }, { createReceiptStore }, { useSessionStore }] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts"),
  ]);

  const makeFixture = stopResponse => {
    const threadLiveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const notices = [];
    const threadId = "antigravity-ui039-1";
    threadLiveStore.getState().ingestThreadMeta(threadId, {
      id: threadId,
      backend: "antigravity",
      status: { type: "active" },
      passiveActiveTurnId: "turn-stuck-1",
      passiveStartedAtMs: 1_000,
    });
    threadLiveStore.getState().ingestStatus(threadId, { status: { type: "active" } });
    threadLiveStore.getState().ingestTurnsPatch(threadId, {
      turns: [
        {
          id: "turn-stuck-1",
          status: "inProgress",
          items: [{ id: "item-stuck-1", type: "agentMessage", status: "inProgress", text: "已经结束的正文" }],
        },
      ],
    });
    const composer = createComposerController({
      transport: {
        requestJson: async () => stopResponse,
        request: async () => stopResponse,
        isReadOnly: () => false,
      },
      threadLiveStore,
      receiptStore,
      sessionStore: useSessionStore,
      now: () => 2_000,
    });
    return { liveStore: threadLiveStore, receiptStore, composer, notices, threadId };
  };

  // 1) stopped: true 时即使 reloadThread 失败，也必须立即收敛残留 inProgress turn 并标 stale，isThreadSliceActive 立刻变 false
  const fx1 = makeFixture({ ok: true, stopped: true });
  assert.equal(isThreadSliceActive(fx1.liveStore.getState().byThreadId[fx1.threadId]), true);
  await fx1.composer.stopGeneration("main", fx1.threadId, {
    backend: "antigravity",
    onNotice: msg => fx1.notices.push(msg),
    reloadThread: async () => {
      throw new Error("模拟重读失败");
    },
  });
  const sliceAfterStopped = fx1.liveStore.getState().byThreadId[fx1.threadId];
  assert.equal(fx1.notices[0], "本轮已结束");
  assert.equal(isThreadSliceActive(sliceAfterStopped), false, "UI-039：stopped=true 后 isThreadSliceActive 必须立即收敛为 false");
  assert.notEqual(sliceAfterStopped.turns[0]?.status, "inProgress", "UI-039：stopped=true 后本地残留 inProgress turn 必须收敛为终态");
  assert.notEqual(sliceAfterStopped.turns[0]?.items?.[0]?.status, "inProgress", "UI-039：残留 inProgress item 须同步收敛");
  assert.equal(sliceAfterStopped.syncState, "stale", "UI-039：收敛后须标 syncState='stale' 待后续权威补读校准");

  // 2) 空闲终态 status={ type: "idle" } 回执同样收敛本地残留 inProgress
  const fx2 = makeFixture({ ok: true, status: { type: "idle" } });
  await fx2.composer.stopGeneration("main", fx2.threadId, {
    backend: "antigravity",
    onNotice: msg => fx2.notices.push(msg),
  });
  const sliceAfterIdle = fx2.liveStore.getState().byThreadId[fx2.threadId];
  assert.equal(isThreadSliceActive(sliceAfterIdle), false, "UI-039：空闲终态回执后 isThreadSliceActive 必须收敛为 false");
  assert.equal(sliceAfterIdle.syncState, "stale");

  // 3) 反向保护：仅返回 { ok: true }（未确认已停止/空闲）时，绝不提前改写本地活跃状态或 turns
  const fx3 = makeFixture({ ok: true });
  await fx3.composer.stopGeneration("main", fx3.threadId, {
    backend: "antigravity",
    onNotice: msg => fx3.notices.push(msg),
  });
  const sliceAfterPendingStop = fx3.liveStore.getState().byThreadId[fx3.threadId];
  assert.equal(isThreadSliceActive(sliceAfterPendingStop), true, "普通停止请求未确认结束前不得提前清空活跃态");
  assert.equal(sliceAfterPendingStop.turns[0]?.status, "inProgress");
});

test("回归（UI-017 主会话）：resolveComposerFastModeView 禁用/加载态给出准确业务原因，FastModeToggle 点击禁用态提供反馈且不触发 onToggle", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [auxMod, auxBarsMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/useWorkspaceRootAux.ts"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx"),
  ]);

  const baseInput = {
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    creating: false,
    selectedThreadId: "t-fast-ui017",
    selectedModelId: "gpt-5.4",
    modelCatalog: {
      models: [{ id: "gpt-5.4" }],
      loadedAt: Date.now(),
      ready: true,
      fastModeAvailability: { available: true },
      fastModeOwner: "owner-ui017",
    },
    fastOwner: "owner-ui017",
    preference: false,
    writing: false,
    connected: true,
    readOnly: false,
  };

  // 1) DESIGN.md 46.1：断连/只读/发送中/待确认/加载中禁用时，reason 必须说明真实阻断原因，绝不误报“点击开启”
  const offlineView = auxMod.resolveComposerFastModeView({ ...baseInput, connected: false });
  assert.equal(offlineView.state?.disabled, true);
  assert.match(offlineView.state?.reason || "", /连接中断|离线/, "离线禁用 Fast 必须说明连接中断原因");
  assert.doesNotMatch(offlineView.state?.reason || "", /点击开启/, "禁用态不得误导为可点击开启");

  const readOnlyView = auxMod.resolveComposerFastModeView({ ...baseInput, readOnly: true });
  assert.equal(readOnlyView.state?.disabled, true);
  assert.match(readOnlyView.state?.reason || "", /只读/, "只读禁用 Fast 必须说明只读原因");

  const sendingView = auxMod.resolveComposerFastModeView({ ...baseInput, busySending: true });
  assert.equal(sendingView.state?.disabled, true);
  assert.match(sendingView.state?.reason || "", /发送中/, "发送中禁用 Fast 必须说明原因");

  const pendingView = auxMod.resolveComposerFastModeView({ ...baseInput, hasPendingReceipt: true });
  assert.equal(pendingView.state?.disabled, true);
  assert.match(pendingView.state?.reason || "", /待确认|回执/, "回执待确认禁用 Fast 必须说明原因");

  const loadingView = auxMod.resolveComposerFastModeView({
    ...baseInput,
    modelCatalog: { ...baseInput.modelCatalog, ready: false },
  });
  assert.equal(loadingView.state?.disabled, true);
  assert.equal(loadingView.state?.loading, true);
  assert.match(loadingView.state?.reason || "", /读取|加载/, "目录加载中禁用 Fast 必须说明正在读取原因");

  // 2) FastModeToggle 禁用/加载态使用 aria-disabled 保留禁用样式并支持点击反馈原因而不调用 onToggle
  assert.equal(typeof auxBarsMod.resolveFastToggleBlockedReason, "function", "ComposerAuxBars 须导出 resolveFastToggleBlockedReason");
  assert.equal(
    auxBarsMod.resolveFastToggleBlockedReason({ disabled: true, loading: false, reason: "当前账号暂不支持 Fast" }),
    "当前账号暂不支持 Fast",
  );
  assert.match(auxBarsMod.resolveFastToggleBlockedReason({ disabled: true, loading: true, reason: "" }), /读取|稍候/);

  const disabledHtml = renderToStaticMarkup(
    React.createElement(auxBarsMod.FastModeToggle, {
      enabled: false,
      disabled: true,
      reason: "当前账号暂不支持 Fast",
      onToggle: () => {},
    }),
  );
  assert.match(disabledHtml, /aria-disabled="true"/, "UI-017：禁用态 Fast 按钮须用 aria-disabled 以承接点击原因反馈");
  assert.doesNotMatch(disabledHtml, /<button[^>]*\sdisabled(?:=|[\s>])/, "UI-017：不得用原生 disabled 静默吞掉禁用原因提示点击");
  assert.match(disabledHtml, /title="当前账号暂不支持 Fast"/);
});

test("回归（UI-040 侧边空壳防回归 C-P1）：侧边会话 activeGoal 在顶部渲染且 goalBannerSlot=null 时，底部不挂载空壳 .composer-context 也不误置 isQaOverlap", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const server = await getComposerSsrServer();
  const [dockLayoutMod, dockStageMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/paneDockLayout.ts"),
    server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx"),
  ]);

  const sideProps = {
    pane: {
      paneKind: "side",
      backend: "codex",
      instanceId: "codex:local",
      threadId: "side-goal-1",
      capabilities: { readOnly: false, canApprove: true, canSend: true, canEditMessages: true, canDelete: true },
    },
    activeGoal: {
      goalId: "goal-side-1",
      text: "侧边会话测试目标",
      status: "active",
      paused: false,
    },
    queuedMessages: [],
    queuedEditRecovery: null,
    compactionState: null,
    connected: true,
    deleting: false,
    creating: false,
    confirmedRunning: false,
    compacting: false,
    sending: false,
  };

  // 1) resolvePaneDockContentFlags：侧边面板 hasGoalBannerSlot=false 且无排队/定时消息时，hasComposerContextContent 必须为 false
  const sideFlags = dockLayoutMod.resolvePaneDockContentFlags({
    props: sideProps,
    scheduledCount: 0,
    hasGoalBannerSlot: false,
  });
  assert.equal(sideFlags.hasComposerContextContent, false, "C-P1：侧边会话无队列/定时且顶部独立渲染目标条时，hasComposerContextContent 必须为 false");
  assert.equal(sideFlags.hasAuxBars, true, "OPT-042 A9/A13：侧边会话含 activeGoal 时 hasAuxBars 保持为 true，使 pc/side 切回上下排列");

  // 主会话 hasGoalBannerSlot=true 时仍保持为 true（单层 .composer-context 融合目标卡）
  const mainFlags = dockLayoutMod.resolvePaneDockContentFlags({
    props: { ...sideProps, pane: { ...sideProps.pane, paneKind: "main" } },
    scheduledCount: 0,
    hasGoalBannerSlot: true,
  });
  assert.equal(mainFlags.hasComposerContextContent, true, "主会话融合目标卡时 hasComposerContextContent 必须为 true");

  // 2) ConversationDockStage 回退分支（未传 resolvedHasComposerContextContent）同样不挂载空壳 .composer-context
  const stageHtml = renderToStaticMarkup(
    React.createElement(dockStageMod.ConversationDockStage, {
      props: {
        ...sideProps,
        composerDraft: { text: "", attachments: [], quotes: [], inlineQuotes: [], fileMentions: [], skills: [], goalMode: false, scheduledAtMs: null },
        onComposerDraftChange: () => {},
        onCancelEdit: () => {},
        onStopTurn: () => {},
      },
      resolvedScheduledMessages: [],
      currentDockMode: "card",
      updateDockMode: () => {},
      dispatchDockEvent: () => {},
      effectiveApprovals: [],
      effectiveQuestions: [{ id: "q-side-1", method: "item/tool/requestUserInput", prompt: "请选择", questions: [] }],
      effectiveElicitations: [],
      hasActiveDock: false,
      compactComposerForDock: false,
      onSubmitPrompt: () => {},
      goalBannerSlot: null,
    }),
  );
  assert.doesNotMatch(stageHtml, /data-role="composer-context"/, "C-P1：侧边会话 goalBannerSlot=null 且无排队/定时时，严禁渲染空壳 .composer-context");
  assert.doesNotMatch(stageHtml, /is-qa-overlap/, "C-P1：无底部附属内容时问答层不得误加 is-qa-overlap");
});

test("OPT-054 契约防退化：composerFileMentions 不再重导出 isCodexPayloadSkill，entry.ts 移除静态编辑器导入且 WorkspaceRootApp 内置默认回退", async () => {
  const mentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const mentionsAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const editDraftAst = parseTsxAst("apps/elves-workspace/src/workspace/conversation/messageEditDraftModel.ts");
  const entryAst = parseTsxAst("apps/elves-workspace/src/islands/entry.ts");
  const rootAst = parseTsxAst("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");

  assert.equal("isCodexPayloadSkill" in mentionsMod, false, "composerFileMentions.ts 严禁重导出 isCodexPayloadSkill");
  assert.equal(hasExportName(mentionsAst, "isCodexPayloadSkill"), false, "AST 确认 composerFileMentions.ts 不导出 isCodexPayloadSkill");
  assert.equal(
    hasImportName(editDraftAst, "../../../../../assets/harness/skill-path.js", "isCodexPayloadSkill"),
    true,
    "messageEditDraftModel.ts 必须直接从唯一真源 assets/harness/skill-path.js 导入 isCodexPayloadSkill",
  );
  assert.equal(
    hasExportName(entryAst, "createProseMirrorPromptEditor"),
    false,
    "islands/entry.ts 不得顶层静态导出 createProseMirrorPromptEditor",
  );
  assert.equal(
    hasImportName(rootAst, "./conversation/prosemirrorPromptBridge", "createProseMirrorPromptEditor"),
    true,
    "WorkspaceRootApp.tsx 必须导入 createProseMirrorPromptEditor 作为默认回退",
  );
  assert.ok(
    hasAstNode(
      rootAst.program,
      n =>
        n.type === "LogicalExpression" &&
        n.operator === "??" &&
        getMemberPath(n.left) === "hostDeps.createPromptEditor" &&
        n.right?.type === "Identifier" &&
        n.right.name === "createProseMirrorPromptEditor",
    ),
    "WorkspaceRootApp.tsx 必须通过 hostDeps.createPromptEditor ?? createProseMirrorPromptEditor 兼容宿主调用与单测注入",
  );
});
