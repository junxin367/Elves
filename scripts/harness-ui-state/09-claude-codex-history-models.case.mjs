import test from "node:test";
import assert from "node:assert/strict";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { taskNoticeText, visibleTaskTurn } from "../../assets/harness/background-tasks.js";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";
import { appendLinkedText, computeRetryChainState, isRetryableTurnError, nativeTurnErrorTexts, parseTurnError, renderActivityErrorItem, renderTurnErrorNotice } from "../../assets/harness/features/conversation/turn-error.js";
import {
  collectText,
  deferred,
  elementMock,
  findNodes,
  mountSingleSourceMainPane,
  nodeVm,
  sourceSection,
  storage,
  vm,
  withMockDom,
} from "./shared-core.mjs";
import {
  composerPermissionHarness,
  elicitationFormHarness,
  installSentMessageDisplayHarness,
  installUnifiedModelMenuHarness,
  messageImageRefreshHarness,
  queueDeliveryHarness,
  queuedEditFeedbackHarness,
  sentDisplayWindowHarness,
} from "./shared-harnesses.mjs";

function claudeExecutionFeedbackHarness(turn) {
  const initialTurns = Array.isArray(turn) ? turn : [turn];
  const makeNode = (textContent = "") => ({ dataset: {}, children: [], textContent,
    scrollTop: 0, scrollHeight: 0, querySelector: () => null, append(...children) { this.children.push(...children); } });
  const root = makeNode(), activities = [], taskPlans = [];
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    selectedId: "claude-fixture", thread: { id: "claude-fixture", status: { type: "idle" } },
    turns: new Map(initialTurns.map(value => [value.id, value])), renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    messageFrame: null, followMessages: true, composerScroll: null, relatedSessionView: null, sessionPlan: null,
    editingMessage: null, editingQueuedMessage: null, pending: null, busy: false, stopping: false, connected: true,
    historyError: "", historyCursor: null, historyInitialized: true, historyScrollTop: 0, markdownRenderVersion: 0,
    itemMediaReadVersion: () => 0,
    textContent: item => item.text || "", $: selector => selector === "#messages" ? root : null,
    renderTurnPlan: (plan, turnId, expansionId) => {
      if (!Array.isArray(plan) || !plan.length) return null;
      const node = makeNode();
      node.dataset.planScope = "turn";
      node.dataset.turnId = turnId;
      node.plan = plan;
      taskPlans.push({ plan, turnId, expansionId, node });
      return node;
    },
    element: (_tag, _className, text = "") => makeNode(text), icon: () => makeNode(),
    cancelAnimationFrame() {}, scheduleMermaidBlocks() {}, reconcileSentMessageDisplays: () => false,
    currentThreadDisplay: () => context.thread, withSentMessageDisplays: () => [...context.turns.values()], visibleTaskTurn,
    loadMessageSkillChoices() {}, visibleMessageAnchor: () => null,
    historyGapIndex: () => 0, userMessageHasSkills: () => false, subagentsEnabled: () => false,
    isSubagentItem: () => false, transcriptEventTypes: new Set(), reasoningPreviewText: () => "",
    isActiveThread: () => context.thread.status.type === "active",
    completedItem: item => item?.remoteItemCompleted === true || Number.isFinite(item?.completedAtMs)
      || item?.type === "contextCompaction" && item.completed === true
      || ["completed", "failed", "interrupted"].includes(item?.status),
    threadReadOnly: () => false, threadSentMessageEditAllowed: () => false, compactionLocked: () => false,
    threadForkAllowed: () => false, forkAvailable: () => false,
    renderItem: item => makeNode(item.text || item.type), renderMessageActions() {}, renderEditedFiles: () => null,
    nativeTurnErrorTexts, computeRetryChainState, isRetryableTurnError,
    activeBackend: () => "codex",
    renderTurnErrorNotice: (error, options = {}) => makeNode(options?.nativeTexts?.[0] || error?.message || ""),
    claudeQuestionReplies: () => null, renderClaudeQuestionReply: () => makeNode(),
    renderActivity: (value, work, running) => {
      const presentation = context.activityPresentation(value, running);
      activities.push({ ...presentation, running, work: Array.from(work, item => item.id) });
      const node = makeNode(presentation.text); node.dataset.activityKey = `${value.id}:activity`;
      return node;
    },
    reconcileChildren: (node, children) => { node.children = children; },
    resizeEditorInput() {}, syncActivityTimer() {}, syncHistoryButtons() {}, updateScrollControl() {}, scheduleHistoryLoad() {},
  });
  nodeVm.runInContext(sourceSection("function compactionAfterTurn(", "function enrichTurnTranscriptEvents(")
    + sourceSection("function finalMessageIndex(", "function updateActivitySummary(")
    + sourceSection("function renderMessa", "function res"), context);
  const pane = {
    mode: "main",
    get threadId() { return context.selectedId; },
    get thread() { return context.thread; },
    get turns() { return context.turns; },
    root,
    get followMessages() { return context.followMessages; },
    get sessionPlan() { return context.sessionPlan; },
    get creating() { return context.creating === true; },
    get backend() { return context.activeBackend(); },
    renderedItems: context.renderedItems,
    renderedTurns: context.renderedTurns,
    renderedActivities: context.renderedActivities,
    get historyCursor() { return context.historyCursor; },
    get historyError() { return context.historyError; },
    get historyInitialized() { return context.historyInitialized; },
    capabilities: { allowEdit: true, allowFork: true, allowCreating: true },
    reconcileSentDisplays: () => context.reconcileSentMessageDisplays?.(),
    getSortedTurns: () => context.withSentMessageDisplays(),
    isActiveThread: () => context.isActiveThread(),
    compactionLocked: () => context.compactionLocked(),
    isReadOnly: () => context.threadReadOnly(),
    renderPlaceholder: () => makeNode(),
    loadHistory: () => {},
    syncHistoryButtons: () => context.syncHistoryButtons?.(),
    updateScrollControl: () => context.updateScrollControl?.(),
    scheduleHistoryLoad: () => context.scheduleHistoryLoad?.(),
    setHistoryScrollTop: top => { context.historyScrollTop = top; },
  };
  return { context, activities, taskPlans, root, render() {
    activities.length = 0; taskPlans.length = 0; context.renderMessages(true, pane); return activities;
  } };
}


test("后台任务只渲染原生续跑，失败与旧缓存均不切断原回复", () => {
  for (const [kind, status, label] of [["progress","notified","后台命令仍在运行"],["timer","triggered","定时器已触发"],
    ["agentReply","received","子代理已回信"]]) {
    const item = { type:"backgroundTaskContinuation", source:"antigravity", taskId:"native", kind, status };
    assert.equal(taskNoticeText(item).label, `${label} · AGY 自动继续`);
    assert.equal(taskNoticeText({...item, status:"completed"}), null);
    assert.equal(taskNoticeText({...item, source:"codex"}), null);
  }
  for (const [source, name] of [["claude", "Claude"], ["antigravity", "AGY"], ["codex", "Codex"]]) {
    const confirmed = { id: "notice", taskId: "task", source, type: "backgroundTaskContinuation",
      status: "completed", kind: "command", summary: " \t原生摘要\r\n" };
    assert.deepEqual(taskNoticeText(confirmed), {
      label: `后台命令已完成 · ${name} 自动继续`, description: " \t原生摘要\r\n"
    });
    for (const status of ["running", "failed", "stopped", "killed", "canceled", "cancelled", undefined])
      assert.equal(taskNoticeText({ ...confirmed, status }), null);
    assert.equal(taskNoticeText({ ...confirmed, source: "unknown" }), null);
    assert.equal(taskNoticeText({ ...confirmed, taskId: "" }), null);
    const last = { id: "reply", type: "agentMessage", text: "  真实回复  " };
    const error = { id: "err", type: "error", message: "  原生错误\r\n" };
    const hidden = { ...confirmed, type: "claudeTaskNotification" };
    const turn = { id: "t", status: "completed", items: [confirmed, error, last, hidden] };
    const visible = visibleTaskTurn(turn);
    assert.deepEqual(visible.items, [confirmed, error, last]);
    assert.equal(turn.items.length, 4, "不能改写原轮次或原回复");
    assert.equal(visibleTaskTurn(visible), visible);
    const h = claudeExecutionFeedbackHarness(turn);
    h.context.transcriptEventTypes.add("backgroundTaskContinuation");
    h.render();
    assert.ok(h.root.children[0].children.some(node => node.textContent === last.text));
    assert.equal(h.root.children[0].children.filter(node => node.textContent === confirmed.type).length, 1);
    assert.ok(!h.activities.some(activity => activity.work.includes("notice")));
  }
  const silent = claudeExecutionFeedbackHarness({ id: "silent", _claudeAutoTurn: true,
    status: "completed", items: [{ type: "claudeTaskNotification", status: "failed", source: "claude" }] });
  silent.render();
  assert.equal(silent.root.children.length, 0, "不留下空轮次或完成分隔线");
});


test("迟到的工具完成回执不能撤回已核实的后台终态或跨任务覆盖", () => {
  const { context } = messageImageRefreshHarness();
  vm.runInContext(sourceSection("function mergeItemProjection("), context);
  const known = { type: "commandExecution", id: "tool", backgroundTaskId: "task", status: "failed",
    backgroundStatus: "failed", backgroundSummary: "  原生错误\r\n", exitCode: 2 };
  const late = { type: "commandExecution", id: "tool", status: "completed", aggregatedOutput: "原工具输出" };
  const merged = context.mergeItemProjection(known, late);
  assert.equal(merged.backgroundStatus, "failed");
  assert.equal(merged.status, "failed");
  assert.equal(merged.backgroundSummary, known.backgroundSummary);
  assert.equal(merged.aggregatedOutput, late.aggregatedOutput);
  assert.equal(merged.exitCode, 2);
  assert.equal(context.mergeItemProjection(known, { ...late, backgroundTaskId: "other" }).backgroundStatus, undefined);
  assert.equal(context.mergeItemProjection(known, { ...late, status: "interrupted" }).status, "interrupted");
});


test("Codex 引导按有序原生快照纠正位置，无原生锚点时保持现状", () => {
  const { context } = sentDisplayWindowHarness();
  const turn = { id: "turn", status: "inProgress", items: [] };
  context.turns.set(turn.id, turn);
  for (const clientUserMessageId of ["first", "second"]) {
    context.confirmSendDisplay({ threadId: "main", clientUserMessageId, prompt: `引导-${clientUserMessageId}` },
      { ok: true, threadId: "main", turnId: turn.id }, { steering: true });
  }
  const records = [...context.sentMessageDisplays.values()];
  const process = { id: "process", type: "commandExecution", status: "completed" };
  const commentary = { id: "commentary", type: "agentMessage", text: "过程回复", phase: "commentary" };
  const final = { id: "final", type: "agentMessage", text: "最终回复", phase: "final_answer" };
  const native = records.map((record, index) => ({ id: `native-${index + 1}`, type: "userMessage",
    clientId: record.clientId, content: record.item.content }));
  // 用户要求参考 Codex App 的原生位置接替：同时覆盖多条引导、工具过程、commentary 和最终回复。
  turn.items = [process, commentary, final, records[0].item, native[0], records[1].item, native[1]];
  const ordered = [native[0], process, native[1], commentary, final];
  assert.equal(context.reconcileConfirmedInputOrder(turn, ordered), true);
  assert.deepEqual(Array.from(context.withSentMessageDisplays()[0].items, item => item.id),
    ["native-1", "process", "native-2", "commentary", "final"]);
  for (const items of [[commentary, native[0], native[1]], [commentary, native[1], native[0]]]) {
    turn.items = [...items];
    context.reconcileConfirmedInputOrder(turn, [native[0], native[1], commentary]);
    assert.deepEqual(turn.items.map(item => item.id), ["native-1", "native-2", "commentary"],
      "连续及逆序引导必须从后向前归位");
  }
  const before = turn.items.map(item => item.id);
  assert.equal(context.reconcileConfirmedInputOrder(turn, []), false);
  assert.deepEqual(turn.items.map(item => item.id), before, "没有有序原生快照时不得按成功标记猜位置");
});


test("Codex 历史合并实际执行确认输入的原生顺序纠正", () => {
  const { context } = sentDisplayWindowHarness();
  Object.assign(context, { transcriptEvents: new Map(), itemVersions: new Map(), turnVersions: new Map(),
    turnFieldVersions: new Map(), partialItems: new Set(), enrichTurnTranscriptEvents: value => value });
  vm.runInContext((sourceSection("function normalizeDi") + "\n" + sourceSection("function mergeRe")
    + "\n" + sourceSection("function mergeHi", "async functi")), context);
  const turn = { id: "turn", status: "completed", items: [] };
  context.turns.set(turn.id, turn);
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "guide", prompt: "引导" },
    { ok: true, threadId: "main", turnId: turn.id }, { steering: true });
  const preview = [...context.sentMessageDisplays.values()][0].item;
  const native = { id: "native", type: "userMessage", clientId: "guide", content: preview.content };
  const reply = { id: "reply", type: "agentMessage", text: "回复", phase: "final_answer" };
  turn.items = [reply, preview, native];
  const reconcile = context.reconcileConfirmedInputOrder;
  let calls = 0;
  context.reconcileConfirmedInputOrder = (...args) => { calls++; return reconcile(...args); };
  const merged = context.mergeHistoryTurn({ id: turn.id, status: "completed",
    items: [native, reply], itemsPageComplete: true, itemsComplete: true }, 0);
  assert.equal(calls, 1, "历史合并必须调用原生顺序纠正，而不是只定义孤立函数");
  assert.deepEqual(Array.from(merged.items, item => item.id), ["native", "reply"]);
});


test("三实例会话内错误统一无边框展示：拆壳、真实上游错误码去重、AGY 禁显本地 503 与末尾独立链接换行", () => {
  withMockDom(() => {
    // 1) AGY 终态限额错误：逐字保留原文、换行、时区和去重扩展详情，不展示本地兜底 503，不出现重试按钮。
    const original = " \tRESOURCE_EXHAUSTED: Weekly quota exhausted.\r\nResets 2:40pm (America/Los_Angeles)\n<limit>& details  \n";
    const detail = "  Resets 2:40pm\r\n(America/Los_Angeles)\t";
    const agyNode = renderTurnErrorNotice({
      source: "antigravity",
      nativeMessage: original,
      nativeDetails: [detail, detail],
      message: "不能代替原文的模板",
      code: -32603,
      statusCode: 503,
      statusCodeSource: "localFallback",
    }, { canRetry: false });
    assert.equal(agyNode.className, "turn-error-notice tone-warning");
    assert.equal(agyNode.attributes.role, "alert");
    assert.equal(findNodes(agyNode, n => n.className === "turn-error-code").length, 0, "AGY 本地兜底 503 不得显示为上游错误码");
    assert.equal(findNodes(agyNode, n => n.tagName === "BUTTON").length, 0, "AGY 不得渲染重试按钮");
    const agyPrimary = findNodes(agyNode, n => n.className?.includes("turn-error-text"))[0];
    assert.equal(collectText(agyPrimary), original, "原文按纯文本写入，不丢失空白、换行与时区");
    const agySubs = findNodes(agyNode, n => n.className?.includes("turn-error-subdetail"));
    assert.equal(agySubs.length, 1, "重复的扩展详情应去重");
    assert.equal(collectText(agySubs[0]), detail);

    // 2) Codex 429 嵌套 JSON 壳 + 末尾链接独立换行 + 内联重试按钮
    let retried = 0;
    const codex429 = renderTurnErrorNotice({
      statusCode: 429,
      codexErrorInfo: "usageLimitExceeded",
      message: JSON.stringify({
        error: { message: "You've hit your usage limit. Upgrade at https://chatgpt.com/codex/settings/usage" }
      })
    }, { canRetry: true, onRetry: () => { retried++; } });
    assert.equal(codex429.className, "turn-error-notice tone-warning");
    const codeSpan = findNodes(codex429, n => n.className === "turn-error-code")[0];
    assert.equal(codeSpan.textContent, "429");
    const tailLinks = findNodes(codex429, n => n.className?.includes("turn-error-tail-link"));
    assert.equal(tailLinks.length, 1, "位于文案末尾的 URL 应独立换行渲染");
    assert.equal(tailLinks[0].href, "https://chatgpt.com/codex/settings/usage");
    const retryBtn = findNodes(codex429, n => n.className?.includes("turn-error-retry-inline"))[0];
    assert.ok(retryBtn, "Codex 429 终态应显示内联重试按钮");
    retryBtn.onclick();
    assert.equal(retried, 1);

    // 3) 头部已带同错误码时自动去重，不出现 "429 429"
    const deduped = parseTurnError({ statusCode: 429, message: "429 Too Many Requests" });
    assert.equal(deduped.displayCode, "", "正文已以 429 开头时不得重复前缀");

    // 4) Claude API Error: 529 JSON 拆壳 -> warning 语义 + 529 前缀，且不支持重试
    const claude529 = renderTurnErrorNotice({
      source: "claude",
      message: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
    }, { canRetry: false });
    assert.equal(claude529.className, "turn-error-notice tone-warning");
    assert.equal(findNodes(claude529, n => n.className === "turn-error-code")[0].textContent, "529");
    assert.ok(collectText(claude529).includes("Overloaded"));
    assert.equal(findNodes(claude529, n => n.tagName === "BUTTON").length, 0, "Claude 不支持重试按钮");

    // 5) 双级语义直染（取消 neutral）：地区限制/鉴权/404/400/网络/通用失败 -> danger 且不可重试；限流/额度/过载 -> warning
    const regionErr = { statusCode: 403, message: "Country, region, or territory not supported (unsupported_country_region_territory)" };
    assert.equal(parseTurnError(regionErr).tone, "danger");
    assert.equal(isRetryableTurnError(regionErr), false);
    const networkErr = { message: "stream disconnected before completion: connection reset by peer" };
    assert.equal(parseTurnError(networkErr).tone, "danger");
    assert.equal(isRetryableTurnError(networkErr), false);
    const model404 = { statusCode: 404, message: "model: claude-sonnet-4-99" };
    assert.equal(parseTurnError(model404).tone, "danger");
    assert.equal(isRetryableTurnError(model404), false);
    const context400 = { statusCode: 400, codexErrorInfo: "contextWindowExceeded", message: "Your input exceeds the context window limit." };
    assert.equal(parseTurnError(context400).tone, "danger");
    assert.equal(isRetryableTurnError(context400), false);
    const claudeLimit = { source: "claude", message: "You've hit your limit · resets 11pm (Asia/Shanghai)" };
    assert.equal(parseTurnError(claudeLimit).tone, "warning");
    assert.equal(isRetryableTurnError(claudeLimit), false, "非 Codex 可重试白名单文案不开放 Codex 原位重试");
    const nestedBilling429 = { statusCode: 429, message: JSON.stringify({ error: { type: "insufficient_quota", message: "You exceeded your current quota." } }) };
    assert.equal(parseTurnError(nestedBilling429).tone, "danger");
    assert.equal(isRetryableTurnError(nestedBilling429), false, "JSON 壳内 insufficient_quota 即使带 429 也不允许原位重试");
    // 本地隔离码 424（下游 CLI 未登录）不得作为上游 HTTP 错误码前缀展示，但仍须归 danger 且不可重试
    const backendAuth424 = { code: 424, statusCode: 424, backendAuthRequired: true, message: "No browser is available here" };
    const parsed424 = parseTurnError(backendAuth424);
    assert.equal(parsed424.httpCode, null, "本地隔离码 424 绝不能当作真实上游 HTTP 前缀展示");
    assert.equal(parsed424.tone, "danger");
    assert.equal(isRetryableTurnError(backendAuth424), false);
    const backendAuthWithRateWord = { statusCode: 424, backendAuthRequired: true, statusCodeSource: "localFallback", message: "Please sign in (quota limit)" };
    assert.equal(parseTurnError(backendAuthWithRateWord).tone, "danger", "backendAuthRequired 即使含限流词也必须归 danger");
    assert.equal(isRetryableTurnError(backendAuthWithRateWord), false);
    // XSS 防护：javascript: 协议与 HTML 标签不得被解析为链接或标签
    const xssNode = elementMock();
    appendLinkedText(xssNode, "<img src=x onerror=1> javascript:alert(1) https://example.com/a");
    const links = findNodes(xssNode, n => n.tagName === "A");
    assert.equal(links.length, 1);
    assert.equal(links[0].href, "https://example.com/a");
  });
});


test("Codex 重试链收敛：续跑中/成功隐藏前置错误，连续失败折叠为最新 1 条，Claude/AGY 不参与折叠", () => {
  const err429 = { statusCode: 429, codexErrorInfo: "usageLimitExceeded", message: "usage limit" };
  // 场景 A：第 1 轮 429 失败 -> 第 2 轮空输入续跑运行中 -> 隐藏第 1 轮错误，第 2 轮标记为 continuation
  const runningChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "inProgress", items: [] },
  ], "codex");
  assert.equal(runningChain.suppressedErrorTurnIds.has("t1"), true);
  assert.equal(runningChain.continuationTurnIds.has("t2"), true);
  assert.equal(runningChain.hiddenTurnIds.size, 0, "原始包含用户消息的 t1 轮次不能整体隐藏");

  // 场景 B：连续 2 次空输入重试失败 -> 只展示最新 t3 的 1 条错误，t1 隐藏错误，纯空壳 t2 整体折叠
  const repeatFailChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "failed", error: err429, items: [] },
    { id: "t3", status: "failed", error: err429, items: [] },
  ], "codex");
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t1"), true);
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t2"), true);
  assert.equal(repeatFailChain.hiddenTurnIds.has("t2"), true, "连续失败的中间空输入轮次应整体折叠");
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t3"), false, "最新失败轮次必须展示");

  // 非 Codex 不触发重试链折叠
  const claudeChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", items: [] },
  ], "claude");
  assert.equal(claudeChain.suppressedErrorTurnIds.size, 0);

  // 审查回归 1：续跑刚启动就被中断且无正文/新错误，不得隐藏前置 429 错误
  const interruptedRetry = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "interrupted", items: [] },
  ], "codex");
  assert.equal(interruptedRetry.suppressedErrorTurnIds.size, 0);

  // 审查回归 2：独立压缩轮次或未完整加载的摘要轮次（itemsComplete: false）不得误触发重试链收敛
  const compactionAfterFail = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", items: [{ id: "c1", type: "contextCompaction" }] },
  ], "codex");
  assert.equal(compactionAfterFail.suppressedErrorTurnIds.size, 0);
  const incompleteNext = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", itemsComplete: false, items: [] },
  ], "codex");
  assert.equal(incompleteNext.suppressedErrorTurnIds.size, 0);

  // 审查回归 3：用户刚发送新消息（存在 remoteSentDisplayOnly 占位）时，先到达的空 turn/started 不应误隐藏前置 429
  const newSendRace = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "inProgress", items: [] },
    { id: "pending-send", remoteSentDisplayOnly: true, items: [{ id: "u2", type: "userMessage" }] },
  ], "codex");
  assert.equal(newSendRace.suppressedErrorTurnIds.size, 0);
});


test("代码审查回归：URL 尾标点与平衡括号、多层嵌套 JSON、色调优先级、AGY 负码与重复消息过滤", () => {
  withMockDom(() => {
    // 1) 末尾独立 URL 不丢弃尾随句号，Wikipedia 平衡括号链接完整保留，括号包裹 URL 保持行内，裸 https:// 不建链
    const tailDot = elementMock();
    appendLinkedText(tailDot, "See https://en.wikipedia.org/wiki/Foo_(bar).");
    const tailDotLinks = findNodes(tailDot, n => n.tagName === "A");
    assert.equal(tailDotLinks.length, 1);
    assert.equal(tailDotLinks[0].href, "https://en.wikipedia.org/wiki/Foo_(bar)");
    assert.equal(collectText(tailDot), "Seehttps://en.wikipedia.org/wiki/Foo_(bar).", "末尾句号必须完整保留");
    assert.equal(findNodes(tailDot, n => n.className?.includes("turn-error-tail-link-wrap")).length, 1);

    const parenWrapped = elementMock();
    appendLinkedText(parenWrapped, "Details (https://example.com/docs).");
    const parenLinks = findNodes(parenWrapped, n => n.tagName === "A");
    assert.equal(parenLinks.length, 1);
    assert.equal(parenLinks[0].href, "https://example.com/docs");
    assert.equal(findNodes(parenWrapped, n => n.className?.includes("turn-error-tail-link")).length, 0, "括号包裹链接应保持行内");
    assert.equal(collectText(parenWrapped), "Details (https://example.com/docs).");

    const bareScheme = elementMock();
    appendLinkedText(bareScheme, "Invalid https:// only");
    assert.equal(findNodes(bareScheme, n => n.tagName === "A").length, 0, "裸 https:// 不得生成链接");

    // 2) 多层嵌套 JSON + 空字符串 error.message 回退 + 可选冒号 API Error: 429: {...}
    const nested = parseTurnError({
      message: `API Error: 429: ${JSON.stringify({
        error: { message: "", type: "rate_limit_error" },
        message: JSON.stringify({ error: { message: "Nested limit reached" } })
      })}`
    });
    assert.equal(nested.httpCode, 429);
    assert.equal(nested.message, "Nested limit reached");

    // 3) 色调优先级与 429+insufficient_quota：403 优先 danger，余额不足 429 归 danger 且不可重试
    const forbiddenOverloaded = { statusCode: 403, message: "Forbidden: server temporarily overloaded for this region" };
    assert.equal(parseTurnError(forbiddenOverloaded).tone, "danger");
    assert.equal(isRetryableTurnError(forbiddenOverloaded), false);
    const billing429 = { statusCode: 429, message: "You exceeded your current quota (insufficient_quota)" };
    assert.equal(parseTurnError(billing429).tone, "danger");
    assert.equal(isRetryableTurnError(billing429), false);

    // 4) AGY 任意负 JSON-RPC 码（如 -32000）与场景 04b localFallback 不得伪造上游错误码前缀
    const agyAuth = parseTurnError({ source: "antigravity", code: -32000, statusCode: 401, nativeMessage: "Authentication required" });
    assert.equal(agyAuth.displayCode, "", "AGY 负 JSON-RPC 码本地映射的 401 不得伪造上游前缀");
    assert.equal(agyAuth.tone, "danger");
    const inline04b = parseTurnError({ source: "codex", statusCode: 503, statusCodeSource: "localFallback", message: "进程已退出" });
    assert.equal(inline04b.displayCode, "", "场景 04b 本地兜底 503 不得伪造上游前缀");
    assert.equal(inline04b.tone, "danger");

    // 5) 过程错误去重 additionalDetails 并在同签名下复用原 DOM 节点；普通过程错误归 tone-danger
    const act1 = renderActivityErrorItem({ message: "Boom", additionalDetails: "Detail A" });
    assert.equal(act1.className, "activity-error-details tone-danger");
    const act2 = renderActivityErrorItem({ message: "Boom", additionalDetails: "Detail A" }, act1);
    assert.equal(act2, act1, "同签名过程错误应复用原 DOM 节点");
    const dedupAct = renderActivityErrorItem({ source: "antigravity", nativeMessage: "Boom", nativeDetails: ["Detail A"], additionalDetails: "Detail A" });
    assert.equal(findNodes(dedupAct, n => n.className === "activity-error-detail-line").length, 1, "重复扩展详情应去重");
  });

  // 6) AGY 尾部重复错误 agentMessage 被跳过时，前序真实回复与 edited-files-card 仍须正常保留
  const dupText = "RESOURCE_EXHAUSTED: Weekly quota exhausted.";
  const turn = {
    id: "agy-partial-then-error",
    status: "failed",
    items: [
      { id: "real-reply", type: "agentMessage", text: "前半段真实回复", phase: "final_answer" },
      { id: "dup-err", type: "agentMessage", text: dupText }
    ],
    error: { source: "antigravity", nativeMessage: dupText }
  };
  const h = claudeExecutionFeedbackHarness(turn);
  const renderedAgents = [];
  let editedRendered = 0;
  h.context.renderItem = item => { if (item.type === "agentMessage") renderedAgents.push(item.id); return { dataset: {}, textContent: item.text || "" }; };
  h.context.renderEditedFiles = () => { editedRendered++; return { dataset: {}, textContent: "edited" }; };
  h.render();
  assert.deepEqual(renderedAgents, ["real-reply"], "跳过尾部重复 AGY 错误后仍须保留前序真实回复");
  assert.equal(editedRendered, 1, "前序真实 finalIndex 不应丢失，edited-files-card 正常渲染");
});


test("AGY 原生正文已包含相同提示时不再作为普通助手回复重复渲染，统一以轮次无边框错误展示", () => {
  const original = "Quota exhausted · resets 2:40pm (America/Los_Angeles)";
  const turn = { id: "agy-turn-fixture", status: "failed", items: [
    { id: "native-reply", type: "agentMessage", text: original, phase: "final_answer" }
  ], error: { source: "antigravity", nativeMessage: original } };
  const h = claudeExecutionFeedbackHarness(turn);
  const renderedAgents = [], notices = [];
  h.context.renderItem = item => { renderedAgents.push(item.id); return { dataset: {}, textContent: item.text || "" }; };
  h.context.renderTurnErrorNotice = (_error, options = {}) => { notices.push(Array.from(options.nativeTexts || [])); return { dataset: {} }; };
  h.render();
  assert.deepEqual(renderedAgents, [], "与 AGY turn.error 相同的 agentMessage 不再按普通回复渲染");
  assert.deepEqual(notices, [[original]], "统一在轮次尾部渲染一份无边框错误");
  turn.error.nativeDetails = ["  Additional native details\r\n"];
  h.render();
  assert.deepEqual(notices[1], [original, "  Additional native details\r\n"], "合并去重后的扩展详情一并展示");
  turn.items[0].text = "本轮已执行的部分输出";
  h.render();
  assert.deepEqual(renderedAgents, ["native-reply"], "不同的正常部分输出必须保留");
  assert.deepEqual(notices[2], [original, "  Additional native details\r\n"]);
});


test("AGY 历史错误按紧凑无边框过程记录展示，不改变整轮终态且保留先后顺序", () => {
  const raw = " \tQuota exceeded\r\n(America/Los_Angeles)  ";
  withMockDom(() => {
    for (const afterReply of [false, true]) {
      const record = { id: "native-error", type: "error", source: "antigravity",
        message: raw, nativeMessage: raw, recordedAtMs: 2000 };
      const reply = { id: "reply", type: "agentMessage", text: "随后恢复的回复" };
      const turn = { id: "agy-local-turn", status: "completed", turnCompletedAtMs: 9000,
        items: afterReply ? [reply, record] : [record, reply] };
      const h = claudeExecutionFeedbackHarness(turn);
      const itemNodes = [];
      h.context.renderItem = item => {
        if (item.type === "error") {
          const row = renderActivityErrorItem(item);
          itemNodes.push(row);
          return row;
        }
        return { dataset: {}, children: [], textContent: item.text || "" };
      };
      h.context.renderActivity = (value, work, _running, _collapsible, render) => ({
        dataset: { activityKey: value.id }, children: work.map(item => render(item, true)), textContent: ""
      });
      h.render();
      assert.equal(itemNodes.length, 1);
      assert.equal(itemNodes[0].className, "activity-error-row tone-warning");
      assert.equal(collectText(itemNodes[0]), raw);
      assert.equal(turn.error, undefined);
      assert.equal(turn.status, "completed", "展示历史过程记录不得更改整轮结果");
      const visible = collectText(h.root);
      assert.equal(visible.indexOf(raw) > visible.indexOf(reply.text), afterReply, "过程错误必须保留原始先后顺序");
    }
  });
});


test("最终助手回复后的尾部报错独占主会话流一行以红字呈现，不降级前序回复、不并入折叠活动且与 turn.error 去重", async () => {
  const errMsg = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
  const replyText = "第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。";
  withMockDom(() => {
    const turn = {
      id: "agy-turn-trailing-error",
      status: "completed",
      turnStartedAtMs: 1_000,
      turnCompletedAtMs: 460_000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "启动多轮subagent" }] },
        { id: "t1", type: "reasoning", status: "completed", content: ["分析中"] },
        { id: "m1", type: "agentMessage", status: "completed", text: replyText },
        { id: "agy-error-4", type: "error", source: "antigravity", message: errMsg, nativeMessage: errMsg }
      ]
    };
    const h = claudeExecutionFeedbackHarness(turn);
    h.context.reasoningPreviewText = item => item.content?.[0] || "";
    const renderedInActivity = [];
    const renderedTopLevel = [];
    h.context.renderItem = (item, _prev, inActivity) => {
      if (item.type === "error") {
        const row = renderActivityErrorItem(item);
        (inActivity ? renderedInActivity : renderedTopLevel).push({ id: item.id, className: row.className });
        return row;
      }
      const node = { dataset: {}, children: [], textContent: item.text || item.type };
      (inActivity ? renderedInActivity : renderedTopLevel).push({ id: item.id, className: item.type });
      return node;
    };
    h.context.renderActivity = (value, work, _running, collapsible, render) => {
      h.activities.push({ id: value.id, collapsible, work: Array.from(work, item => item.id) });
      return {
        dataset: { activityKey: value.id },
        children: work.map(item => render(item, true)),
        textContent: ""
      };
    };
    h.render();
    assert.equal(h.activities.length, 1);
    assert.equal(h.activities[0].collapsible, true, "前序思考/工具仍须保持可折叠活动摘要");
    assert.deepEqual(h.activities[0].work, ["t1"], "尾部 error 不得并入前置折叠活动抽屉");
    assert.deepEqual(renderedTopLevel.map(entry => entry.id), ["u1", "m1", "agy-error-4"], "尾部报错必须紧随最终回复在主会话流独占一行渲染");
    assert.equal(renderedTopLevel[2].className, "activity-error-row tone-danger", "400 地区限制错误必须归 danger 红色报错行");
    const visible = collectText(h.root);
    assert.ok(visible.indexOf(errMsg) > visible.indexOf(replyText), "报错必须出现在助手回复之后");

    // 当同轮同时存在原文一致的 Antigravity turn.error 时，自动跳过重复的 agy-error-* 项避免双份报错，
    // 同时复用并保留真实回复 m1，不再在 DOM 中渲染两份相同报错。
    turn.error = { source: "antigravity", nativeMessage: errMsg };
    const notices = [];
    h.context.renderTurnErrorNotice = (_error, options = {}) => {
      notices.push(Array.from(options.nativeTexts || []));
      return { dataset: { key: "turn-error-notice" }, children: [], textContent: errMsg };
    };
    h.render();
    const dedupKeys = Array.from(h.root.children[0].children, node => node.dataset?.key || node.dataset?.activityKey);
    assert.deepEqual(
      dedupKeys,
      ["agy-turn-trailing-error:u1", "agy-turn-trailing-error", "agy-turn-trailing-error:m1", "turn-error-notice"],
      "与 turn.error 原文一致的 agy-error-* 必须自动去重，保留 u1、折叠活动与 m1 并在尾部仅展示一份 turn-error-notice"
    );
    assert.deepEqual(notices, [[errMsg]]);
  });

  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".turn > .activity-error-row.tone-danger", "color", /^var\(--danger-text,\s*var\(--danger\)\)$/), true);
  assert.equal(sheet.hasDeclaration(".turn > .activity-error-row.tone-warning", "color", /^var\(--warning-text,\s*var\(--warning\)\)$/), true);
});


test("会话报错双级语义直染（方案 A）：样式与正文区分，且 --danger-text 与 --warning-text 满足 4.5:1 对比度", async () => {
  const sheet = loadHarnessCss();
  const dangerVar = /^var\(--danger-text,\s*var\(--danger\)\)$/;
  const warningVar = /^var\(--warning-text,\s*var\(--warning\)\)$/;
  const dangerTextProp = sheet.getProperties("--danger-text")[0];
  assert.ok(dangerTextProp, "必须声明 @property --danger-text");
  assert.equal(dangerTextProp.declarations.get("syntax"), '"<color>"');
  assert.equal(dangerTextProp.declarations.get("inherits"), "true");
  assert.equal(dangerTextProp.declarations.get("initial-value"), "#b42318");

  assert.equal(sheet.hasDeclaration(".turn-error-text", "color", dangerVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-warning", "color", warningVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-warning .turn-error-text", "color", warningVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-danger", "color", dangerVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-danger .turn-error-text", "color", dangerVar), true);

  // 同名 color 属性回退链：纯色语义变量在前，color-mix 降阶色在后
  const subdetailColors = sheet.getDeclarationValues(".turn-error-notice.tone-warning .turn-error-subdetail", "color");
  assert.ok(
    subdetailColors.length >= 2
      && warningVar.test(subdetailColors[0])
      && /^color-mix\(in srgb,\s*var\(--warning-text,\s*var\(--warning\)\) 76%,\s*var\(--muted\)\)$/.test(subdetailColors.at(-1))
  );
  for (const sel of [".activity-error-row.tone-warning", ".activity-error-details.tone-warning"]) {
    const colors = sheet.getDeclarationValues(sel, "color");
    assert.ok(
      colors.length >= 2
        && warningVar.test(colors[0])
        && /^color-mix\(in srgb,\s*var\(--warning-text,\s*var\(--warning\)\) 86%,\s*var\(--muted\)\)$/.test(colors.at(-1))
    );
  }
  for (const sel of [".activity-error-row.tone-danger", ".activity-error-details.tone-danger"]) {
    const colors = sheet.getDeclarationValues(sel, "color");
    assert.ok(
      colors.length >= 2
        && dangerVar.test(colors[0])
        && /^color-mix\(in srgb,\s*var\(--danger-text,\s*var\(--danger\)\) 86%,\s*var\(--muted\)\)$/.test(colors.at(-1))
    );
  }
  assert.equal(sheet.hasAnyDeclaration(".activity-error-summary:hover", "color", "var(--text)"), false, "过程错误悬停不得退回正常正文颜色");

  // 图标与折叠箭头槽位须按首行行高 1lh（回退 1.65em / 1.55em / 1.5em）垂直居中，不得硬编码 margin-top
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "flex", "0 0 16px"), true, "终态错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "width", "16px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".turn-error-icon", "height"), ["1.65em", "1lh"], "终态错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "justify-content", "center"), true);

  assert.equal(sheet.hasDeclaration(".activity-error-icon", "flex", "0 0 14px"), true, "过程错误图标容器须按首行行高 1lh（回退 1.55em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "width", "14px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".activity-error-icon", "height"), ["1.55em", "1lh"], "过程错误图标容器须按首行行高 1lh（回退 1.55em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "justify-content", "center"), true);

  for (const sel of [
    ".turn > .activity-error-row > .activity-error-icon",
    ".turn > .activity-error-details > .activity-error-summary > .activity-error-icon",
  ]) {
    assert.equal(sheet.hasDeclaration(sel, "flex", "0 0 16px"), true, "主会话流顶层过程错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中");
    assert.equal(sheet.hasDeclaration(sel, "width", "16px"), true);
    assert.deepEqual(sheet.getDeclarationValues(sel, "height"), ["1.65em", "1lh"], "主会话流顶层过程错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中");
  }

  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "flex", "0 0 12px"), true, "过程错误折叠箭头槽位容器须按首行行高 1lh（回退 1.55em）垂直居中，不得在图标本体设 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "width", "12px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".activity-error-chevron", "height"), ["1.55em", "1lh"], "过程错误折叠箭头槽位容器须按首行行高 1lh（回退 1.55em）垂直居中，不得在图标本体设 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "justify-content", "center"), true);

  assert.deepEqual(
    sheet.getDeclarationValues(".turn > .activity-error-details > .activity-error-summary > .activity-error-chevron", "height"),
    ["1.65em", "1lh"],
    "主会话流顶层可展开过程错误折叠箭头槽位须按 1.65 行高居中"
  );
  assert.equal(sheet.hasDeclaration(".activity-error-summary:hover > .activity-error-chevron > .reconnecting-chevron", "opacity", "1"), true, "过程错误折叠箭头悬停须作用于槽位内图标");
  assert.equal(sheet.hasDeclaration(".activity-error-details[open] > summary > .activity-error-chevron > .reconnecting-chevron", "transform", "rotate(0deg)"), true, "过程错误折叠箭头展开旋转须作用于槽位内图标");
  assert.equal(sheet.hasDeclaration(".turn-error-retry-inline", "vertical-align", "middle"), true, "终态错误内联重试按钮须使用 vertical-align:middle 避免基线撑高首行导致左侧图标错位");
  for (const sel of [".turn-error-icon", ".activity-error-icon", ".activity-error-chevron", ".fork-source-icon"]) {
    assert.equal(sheet.hasAnyDeclaration(sel, "margin-top"), false, "错误与继续自聊天图标槽位容器不得使用固定 margin-top 硬编码偏移");
  }

  assert.equal(sheet.hasDeclaration(".tool-state", "display", "inline-flex"), true, "过程明细状态符须在 14px 槽位内水平垂直居中");
  assert.equal(sheet.hasDeclaration(".tool-state", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "justify-content", "center"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "width", "14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "height", "14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "flex", "0 0 14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "line-height", "1"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "text-align", "center"), true);

  assert.equal(sheet.hasDeclaration(".command-group-panel > .tool-item > summary", "line-height", "1.45"), true, "展开过程明细行须使用无单位行高 1.45 适配全字号");
  const detailLeadIconSel = ".command-group-panel > .tool-item > summary > .ui-icon:not(.tool-chevron):not(.command-chevron)";
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "width", "14px"), true, "展开过程明细前置图标须限定排除折叠箭头并固定 14px 正方形槽位");
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "height", "14px"), true);
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "flex", "0 0 14px"), true);

  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "width", "12px"), true, "展开过程明细进行中采用 12px 同源微缩星轨彗星并在 14px 左槽中居中");
  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "height", "12px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "overflow", "visible"), true);

  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "width", "12px"), true, "命令折叠箭头须锁定 12px 正方形尺寸");
  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "height", "12px"), true);
  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "flex", "0 0 12px"), true);

  assert.equal(sheet.hasDeclaration(".fork-source", "display", "flex"), true, "继续自聊天入口折行时须顶对齐首行");
  assert.equal(sheet.hasDeclaration(".fork-source", "align-items", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "gap", "6px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "line-height", "1.5"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "text-align", "left"), true);

  assert.equal(sheet.hasDeclaration(".fork-source-icon", "display", "inline-flex"), true, "继续自聊天左侧图标槽位须按首行行高 1lh（回退 1.5em）垂直居中");
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "justify-content", "center"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "flex", "0 0 16px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "width", "16px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".fork-source-icon", "height"), ["1.5em", "1lh"], "继续自聊天左侧图标槽位须按首行行高 1lh（回退 1.5em）垂直居中");

  assert.equal(sheet.hasDeclaration(".fork-source-icon > .ui-icon", "width", "16px"), true, "继续自聊天左侧 .ui-icon 仅保留 16px 图形尺寸");
  assert.equal(sheet.hasDeclaration(".fork-source-icon > .ui-icon", "height", "16px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-label", "min-width", "0"), true, "继续自聊天标题容器须设 min-width:0 避免长无空格标题溢出");
  for (const sel of [".fork-source > .ui-icon", ".reconnecting-chevron"]) {
    assert.equal(sheet.hasAnyDeclaration(sel, "margin-top"), false, "继续自聊天与过程错误折叠图标本体均不得使用 margin-top 承担布局职责");
  }

  const loadedThemeSource = await loadHarnessAppSource();
  const themeApi = nodeVm.runInNewContext(
    `(() => {\n${loadedThemeSource.themeFilesBootstrapCode()}\n${loadedThemeSource.moduleText("features/appearance/theme.js")}\nreturn { appearanceThemes, appearanceThemeColors, appearanceContrastRatio };\n})()`,
    { recordDiagnostic() {}, isAndroidContainer: () => false }
  );
  const cases = [
    ...Object.entries(themeApi.appearanceThemes).flatMap(([name, preset]) =>
      ["light", "dark"].map(mode => ({ label: `${name}/${mode}`, mode, palette: preset.colors[mode] }))
    ),
    { label: "custom-warm-light", mode: "light", palette: { background: "#f5e6d8", foreground: "#2c1f14", accent: "#0078d4", contrast: 45 } },
    { label: "custom-slate-dark", mode: "dark", palette: { background: "#2a313c", foreground: "#dde4ee", accent: "#60a5fa", contrast: 60 } },
  ];
  for (const { label, mode, palette } of cases) {
    const colors = themeApi.appearanceThemeColors(mode, palette);
    const dangerRatio = themeApi.appearanceContrastRatio(colors["danger-text"], palette.background);
    const warningRatio = themeApi.appearanceContrastRatio(colors["warning-text"], palette.background);
    assert.ok(dangerRatio >= 4.5, `${label} 下 --danger-text (${colors["danger-text"]}) 对比度应 >= 4.5:1，实测 ${dangerRatio.toFixed(2)}`);
    assert.ok(warningRatio >= 4.5, `${label} 下 --warning-text (${colors["warning-text"]}) 对比度应 >= 4.5:1，实测 ${warningRatio.toFixed(2)}`);
  }
});


test("Codex turn/completed 通过真实事件入口纠正引导位置", () => {
  const outcomes = [], markReads = [];
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "main", privateInputScope: () => "scope",
    sessionMenu: { invalidate: () => null }, relatedSessionView: null, relatedMenuTimer: null, connected: true,
    thread: { id: "main", status: { type: "active" } }, turns: new Map(), pending: null, sending: false,
    followMessages: true,
    messageVersion: 0, statusVersion: 0, itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(), threadDeleted: () => false,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {},
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }), enrichTurnTranscriptEvents: value => value,
    applySidebarThreadOutcome: (...args) => { outcomes.push(args); return false; },
    normalizeTurnOutcome: turn => ({ turnId: turn?.id || null, status: turn?.status || "completed",
      kind: "completed", error: null }),
    updateComposer() {}, scheduleReload() {}, markVisibleThreadRead: async (...args) => markReads.push(args),
    scheduleMessages() {}, rememberTranscript() {}, scheduleSidebarRefresh() {},
  });
  installSentMessageDisplayHarness(context);
  const turn = { id: "turn", status: "inProgress", items: [] };
  context.turns.set(turn.id, turn);
  context.confirmSendDisplay({ threadId: "main", clientUserMessageId: "guide", prompt: "引导" },
    { ok: true, threadId: "main", turnId: turn.id }, { steering: true });
  const preview = [...context.sentMessageDisplays.values()][0].item;
  const native = { id: "native", type: "userMessage", clientId: "guide", content: preview.content };
  const reply = { id: "reply", type: "agentMessage", text: "回复", phase: "final_answer" };
  turn.items = [reply, preview];
  mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  context.receive({ method: "turn/completed", params: { threadId: "main",
    turn: { id: turn.id, status: "completed", items: [native, reply] } } });
  assert.deepEqual(Array.from(context.withSentMessageDisplays()[0].items, item => item.id), ["native", "reply"]);
  assert.equal(outcomes[0][2].unread, false, "当前会话跟随最新消息时不产生未读");
  assert.equal(markReads.length, 1, "当前会话完成后提交已读");
  context.followMessages = false;
  context.receive({ method: "turn/completed", params: {
    threadId: "main", turn: { id: "turn-2", status: "completed", items: [] }
  } });
  assert.equal(outcomes[1][2].unread, true, "阅读旧历史时新回复保留未读");
  context.receive({ method: "error", params: {
    threadId: "main", turnId: "turn-3", willRetry: false,
    error: { statusCode: 429, message: "upstream rate limit" }
  } });
  assert.equal(context.turns.get("turn-3").status, "failed", "终态429错误必须结束当前轮次");
  assert.equal(context.turns.get("turn-3").error.statusCode, 429, "终态错误保留状态码");
  for (const attempt of [1, 2, 3]) context.receive({ method: "error", params: {
    threadId: "main", turnId: "turn-reconnect", willRetry: true,
    error: { message: `Reconnecting... ${attempt}/5` }
  } });
  const retryTurn = context.turns.get("turn-reconnect");
  assert.equal(retryTurn.items.length, 1, "同一轮重连次数不能生成多个正文条目");
  assert.equal(retryTurn.items[0].id, "native-retry-turn-reconnect");
  assert.equal(retryTurn.items[0].message, "Reconnecting... 3/5", "重连条目应原位更新到最新次数");
});


test("侧边 turn/completed 与主会话共用可见跟随未读规则", () => {
  const outcomes = [], markReads = [], renders = [];
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "side", privateInputScope: () => "scope",
    sessionMenu: { invalidate: () => null }, relatedSessionView: { kind: "side" }, relatedMenuTimer: null,
    connected: true, document: { hidden: false, documentElement: { dataset: { workspaceSidePanelVisible: "true" } } },
    thread: { id: "side", viewKind: "side", hasUnreadTurn: false, status: { type: "active" } },
    turns: new Map(), pending: null, sending: false, followMessages: true,
    messageVersion: 0, statusVersion: 0, itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(), threadDeleted: () => false,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {},
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }), enrichTurnTranscriptEvents: value => value,
    reconcileConfirmedInputOrder() {},
    applySidebarThreadOutcome: (...args) => { outcomes.push(args); return false; },
    normalizeTurnOutcome: turn => ({ turnId: turn?.id || null, status: turn?.status || "completed",
      kind: "completed", error: null }),
    rememberThreadDisplay() {}, updateComposer() {}, scheduleReload() {},
    markVisibleThreadRead: async (...args) => markReads.push(args), scheduleMessages() {},
    rememberTranscript() {}, scheduleSidebarRefresh() {}, renderSidebar: () => renders.push(true),
  });
  mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  context.receive({ method: "turn/completed", params: {
    threadId: "side", turn: { id: "side-turn", status: "completed", items: [] }
  } });
  assert.equal(outcomes[0][2].unread, false, "可见且跟随最新消息的侧边完成轮次不产生未读");
  assert.equal(markReads.length, 1, "侧边完成后沿用主会话已读回执");
  assert.equal(context.thread.hasUnreadTurn, false);
  assert.equal(renders.length, 1, "侧边状态立即同步到外层标签");

  context.followMessages = false;
  context.receive({ method: "turn/completed", params: {
    threadId: "side", turn: { id: "side-turn-2", status: "completed", items: [] }
  } });
  assert.equal(outcomes[1][2].unread, true, "侧边滚离底部后保留未读");
  assert.equal(context.thread.hasUnreadTurn, true);
  context.applySidebarThreadReadState = () => false;
  const beforeRead = renders.length;
  context.receive({ method: "thread/readState/changed", params: {
    threadId: "side", readState: { firstUnread: null, revision: "read-1" }
  } });
  assert.equal(context.thread.hasUnreadTurn, false);
  assert.equal(renders.length, beforeRead + 1, "其他端已读事件也立即同步侧边标签，不等待目录补读");
});


test("侧边标签未读状态尊重正文已读和审批优先级", () => {
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state, "idle",
    "明确的正文已读不显示蓝点");
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true }).state, "unread",
    "正文未读保留蓝点");
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true,
    requests: [{ method: "item/commandExecution/requestApproval" }] }).state, "approval",
    "等待期间审批优先显示，不覆盖真实正文未读记录");
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false,
    requests: [{ method: "remote/requestUserInputAsync" }] }).state, "reply",
    "问答使用三点气泡，不制造正文未读蓝点");
});


test("Claude 恢复后单独压缩的状态行始终位于已经完成的回复之后", () => {
  const turn = { id: "restored", _nativeUserId: "native-restored", _nativeDone: true,
    status: "completed", durationMs: 59000, items: [
      { id: "input", type: "userMessage" },
      { id: "tool", type: "dynamicToolCall", status: "completed" },
      { id: "reply", type: "agentMessage", text: "压缩前已经完成的回复" },
    ] };
  const h = claudeExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
    turn.items[3] = { id: "compact", type: "contextCompaction", backend: "claude", source: "manual",
      remoteInlineEvent: true, remoteCompactionLifecycle: true, status,
      compactionAnchor: { afterItemId: "reply", afterTurn: true },
      completed: ["completed", "failed", "interrupted"].includes(status) };
    h.render();
    const order = Array.from(h.root.children[0].children, node => node.dataset.key || "activity");
    assert.deepEqual(order, ["restored:input", "activity", "restored:reply", "restored:compact"],
      `${status} 状态及重复重绘均须保留原生先后顺序，不能把旧回复挪到压缩提示后`);
  }
});


test("Claude 正文渲染按明确的轮末锚点放置压缩，不根据终态猜位置", () => {
  const turn = { id: "render-fallback", _nativeUserId: "native-render-fallback",
    status: "completed", items: [
      { id: "input", type: "userMessage" },
      { id: "compact", type: "contextCompaction", backend: "claude", source: "manual", status: "completed",
        compactionAnchor: { afterItemId: "reply", afterTurn: true },
        completed: true, remoteInlineEvent: true, remoteCompactionLifecycle: true },
      { id: "reply", type: "agentMessage", text: "已完成回复", phase: "final_answer" },
    ] };
  const h = claudeExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  h.render();
  assert.deepEqual(Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["render-fallback:input", "render-fallback:reply", "render-fallback:compact"]);
});


test("Claude 轮末压缩的所有状态始终位于文件卡片和任务清单之后", () => {
  const turn = { id: "render-tail", _nativeUserId: "native-render-tail",
    status: "failed", plan: [{ step: "保留任务清单", status: "completed" }], items: [
      { id: "input", type: "userMessage" },
      { id: "reply", type: "agentMessage", text: "You've hit your 5-hour limit",
        phase: "final_answer" },
      { id: "compact", type: "contextCompaction", backend: "claude", source: "manual", status: "completed",
        compactionAnchor: { afterItemId: "reply", afterTurn: true },
        completed: true, remoteInlineEvent: true, remoteCompactionLifecycle: true },
    ] };
  const h = claudeExecutionFeedbackHarness(turn);
  const editedFiles = { dataset: { key: "edited-files" } };
  h.context.renderEditedFiles = () => editedFiles;
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
    turn.items[2] = { ...turn.items[2], status, completed: ["completed", "failed", "interrupted"].includes(status) };
    h.render();
    const children = h.root.children[0].children;
    const compact = children.find(node => node.dataset.key === "render-tail:compact");
    const plan = children.find(node => node.dataset.planScope === "turn");
    assert.ok(compact && plan);
    assert.ok(children.indexOf(editedFiles) < children.indexOf(plan));
    assert.ok(children.indexOf(plan) < children.indexOf(compact), `${status} 均须保留同一位置`);
    assert.equal(plan.dataset.turnId, turn.id);
    assert.deepEqual(plan.plan, turn.plan);
  }
});


test("Claude 只显示最新会话级任务清单，不把第一轮快照重复渲染", () => {
  const first = { id: "plan-first", _nativeUserId: "native-plan-first", status: "completed",
    plan: [{ step: "旧任务", status: "completed" }],
    items: [{ id: "input", type: "userMessage" }, { id: "reply", type: "agentMessage", text: "第一轮" }] };
  const second = { id: "plan-second", _nativeUserId: "native-plan-second", status: "completed",
    plan: [{ step: "新任务", status: "inProgress" }],
    items: [{ id: "input", type: "userMessage" }, { id: "reply", type: "agentMessage", text: "第二轮" }] };
  const h = claudeExecutionFeedbackHarness([first, second]);
  h.render();
  assert.deepEqual(Array.from(h.root.children, node => node.dataset.planScope || "turn"), ["turn", "turn"]);
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]), [
    [second.id, second.plan, "claude-session"]
  ]);
  assert.equal(h.root.children[0].children.some(node => node.dataset.planScope === "claude-session"), false,
    "旧全局任务清单不能继续追加到会话末尾");

  second.plan = [
    { step: "新任务", status: "completed" },
    { step: "收尾", status: "pending" },
  ];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]), [
    [second.id, second.plan, "claude-session"]
  ]);

  second.plan = [];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), [],
    "当前轮次明确清空后不能继续显示旧快照");
});


test("Claude 会话级快照只兼容到最新轮次，补齐旧页后各轮次快照分别显示", () => {
  const turns = Array.from({ length: 12 }, (_,index) => ({ id: `turn-${index}`,
    _nativeUserId: `native-${index}`, status: "completed",
    items: [{ id: `input-${index}`, type: "userMessage" }] }));
  turns[0].plan = [{ step: "较早轮次中的任务", status: "pending" }];
  const h = claudeExecutionFeedbackHarness(turns.slice(-10));
  h.context.sessionPlan = [{ step: "会话最新任务", status: "inProgress" }];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]), [
    ["turn-11", h.context.sessionPlan, "claude-session"]
  ]);
  h.context.turns = new Map(turns.map(turn => [turn.id, turn]));
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), ["turn-11"],
    "加载旧页后仍只显示最新轮次的会话任务清单");
  assert.deepEqual(h.taskPlans.find(item => item.turnId === "turn-11").plan, h.context.sessionPlan);
  h.context.sessionPlan = [];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), [],
    "最新会话快照明确为空时不能伪造任务清单");
  h.context.sessionPlan = null;
  h.context.turns = new Map([["codex-turn", { id: "codex-turn", status: "inProgress",
    plan: [{ step: "Codex 任务", status: "pending" }], items: [{ id: "input", type: "userMessage" }] }]]);
  h.render();
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan]), [
    ["codex-turn", h.context.turns.get("codex-turn").plan]
  ]);
});


test("Antigravity 按轮次独立展示与更新任务清单，不顺延到后续轮次也不复用 Claude 会话级 sessionPlan", () => {
  const agyId = "antigravity-00000000-0000-4000-8000-000000000001";
  const first = { id: "agy-turn-1", status: "completed",
    plan: [{ step: "第一轮步骤", status: "completed" }],
    items: [{ id: "u1", type: "userMessage" }, { id: "a1", type: "agentMessage", text: "完成第一轮" }] };
  const second = { id: "agy-turn-2", status: "completed",
    items: [{ id: "u2", type: "userMessage" }, { id: "a2", type: "agentMessage", text: "简单问答" }] };
  const third = { id: "agy-turn-3", status: "inProgress",
    items: [{ id: "u3", type: "userMessage" }] };
  const h = claudeExecutionFeedbackHarness([first, second, third]);
  h.context.selectedId = agyId;
  h.context.thread = { id: agyId, backend: "antigravity", status: { type: "active" } };
  h.render();
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]), [
    [first.id, first.plan, first.id]
  ], "仅第一轮展示自己的任务清单，未更新计划的后续轮次不得继承前序清单");

  // 实时 turn/plan/updated 只更新目标轮次 turn.plan，不得写入全局 sessionPlan
  const ev = vm.createContext({
    nativeConnectionVersion: 1, session: { device: { id: "device" } }, selectedId: agyId,
    privateInputScope: () => "scope", sessionMenu: { invalidate: () => null }, relatedSessionView: null,
    relatedMenuTimer: null, connected: true, thread: h.context.thread, turns: h.context.turns,
    pending: null, sending: false, messageVersion: 0, statusVersion: 0, sessionPlan: null,
    itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(), threadDeleted: () => false,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {}, reconcileConfirmedInputOrder() {},
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }), enrichTurnTranscriptEvents: value => value,
    updateComposer() {}, scheduleReload() {}, markVisibleThreadRead: async () => {},
    scheduleMessages() {}, rememberTranscript() {}, scheduleSidebarRefresh() {},
  });
  mountSingleSourceMainPane(ev, { loadHistory: true, loadEvents: true });
  const thirdPlan = [{ step: "第三轮步骤", status: "inProgress" }];
  ev.receive({ method: "turn/plan/updated", params: { threadId: agyId, turnId: third.id, plan: thirdPlan } });
  assert.equal(ev.sessionPlan, null, "Antigravity 实时计划更新不得写入会话级 sessionPlan");
  assert.deepEqual(h.context.turns.get(third.id).plan, thirdPlan);

  h.render();
  assert.deepEqual(h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]), [
    [first.id, first.plan, first.id],
    [third.id, thirdPlan, third.id]
  ], "第三轮新计划与第一轮历史计划各自按轮次独立展示，互不覆盖");

  // 缓存恢复：仅 Claude 恢复 cached.sessionPlan，Antigravity 忽略旧缓存中的 sessionPlan
  const cachedAgy = { turns: [first, second], transcriptEvents: [], historyCursor: null, followMessages: true,
    sessionPlan: [{ step: "旧缓存残留", status: "completed" }] };
  const restoreCtx = vm.createContext({
    session: { device: { id: "device" } }, selectedId: agyId, relatedReturnTranscript: null,
    relatedSessionView: null, relatedThreadViews: new Map(), readScope: null,
    turns: new Map(), sessionPlan: null, turnFieldVersions: new Map(),
    renderedItems: new Map(), renderedTurns: new Map(), renderedActivities: new Map(),
    transcriptCache: { get: () => cachedAgy, takeView: () => null, remove() {} },
    privateInputScope: () => "scope", normalizeRelatedView: () => null,
    syncRelatedSessionLayout() {}, replaceTranscriptEvents() {}, renderMessages() {}, $: () => null,
  });
  vm.runInContext(sourceSection("function legacySentDisplayTurn(", "function orderClaudeHistoryTurns(") + "\n" + sourceSection("function restoreTran"), restoreCtx);
  restoreCtx.restoreTranscript(agyId);
  assert.equal(restoreCtx.sessionPlan, null, "Antigravity 恢复缓存时不得复活旧版会话级 sessionPlan");
  restoreCtx.restoreTranscript("claude-00000000-0000-4000-8000-000000000001");
  assert.deepEqual(Array.from(restoreCtx.sessionPlan), cachedAgy.sessionPlan, "Claude 恢复缓存时继续保留会话级 sessionPlan");
});


test("任务列表所有实例默认收起，用户展开/收起状态按轮次或会话保留，PC 端按内容宽度展示滚动条", async () => {
  const node = (tag, className = "", textContent = "") => ({
    tag, className, textContent, children: [], dataset: {}, open: false,
    isConnected: true, clientHeight: 120, scrollHeight: 320, scrollTop: 0,
    classList: { add() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type, callback) { this.listeners ||= {}; this.listeners[type] = callback; },
  });
  const context = vm.createContext({
    selectedId: "thread",
    turnPlanExpansion: new Map(),
    element: (tag, className, text) => node(tag, className, text),
    icon: () => node("svg"),
  });
  vm.runInContext(sourceSection("function renderTurnPlanTitle(", "function legacySentDisplayTurn("), context);
  const plan = [{ step: "任务", status: "inProgress" }];
  const first = context.renderTurnPlan(plan, "turn-a", "claude-session");
  assert.equal(first.open, false, "任务列表默认保持收起状态");
  assert.equal(first.children[1].children.length, 1);
  // 用户手动展开后，新轮次更新保留展开状态并定位到底部
  first.open = true; first.listeners.toggle();
  const updated = context.renderTurnPlan([...plan, { step: "收尾", status: "pending" }], "turn-b", "claude-session");
  assert.equal(updated.open, true, "Claude 会话级清单在新轮次继续沿用用户展开状态");
  assert.equal(updated, first, "更新任务复用原清单容器");
  assert.equal(updated.children[1].children.length, 2, "更新只替换条目，不重复追加旧任务");
  // 用户再次收起后继续保持收起
  updated.open = false; updated.listeners.toggle();
  assert.equal(context.renderTurnPlan([...plan, { step: "收尾", status: "completed" }], "turn-c", "claude-session").open, false,
    "用户重新收起后不再自动展开");
  // Codex/AGY 新轮次默认保持收起，展开只影响对应轮次
  const turnB = context.renderTurnPlan(plan, "turn-b", "turn-b");
  assert.equal(turnB.open, false, "Codex/AGY 新轮次清单默认收起");
  turnB.open = true; turnB.listeners.toggle();
  assert.equal(context.renderTurnPlan(plan, "turn-b", "turn-b").open, true, "已展开轮次保持展开");
  assert.equal(context.renderTurnPlan(plan, "turn-c", "turn-c").open, false, "其他轮次仍默认收起");
  // CSS 契约：按自身内容宽度占位（fit-content + max-width:100%），PC 端展开态最小 350px 且右侧增加 50px 空白并显示细滚动条
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".turn-plan-block", "width", "fit-content", { media: null }), true, "任务列表块按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block", "max-width", "100%", { media: null }), true, "任务列表块按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > summary", "width", "fit-content", { media: null }), true, "任务列表标题行按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > summary", "max-width", "100%", { media: null }), true, "任务列表标题行按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "width", "fit-content", { media: null }), true, "任务列表明细按内容宽度占位并保留 120px 内部滚动");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "max-width", "100%", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "max-height", "120px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "overflow-y", "auto", { media: null }), true);

  const finePointer = { media: "(hover: hover) and (pointer: fine)" };
  assert.equal(sheet.hasDeclaration(".turn-plan-block[open]", "min-width", /^min\(350px,\s*100%\)$/, finePointer), true,
    "PC 端展开态最小宽 350px（不超会话区 100%），明细右侧预留 50px 空白并显示细滚动条与稳定滚动槽");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "min-width", "100%", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "padding-inline-end", "50px", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "scrollbar-width", "thin", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "scrollbar-gutter", "stable", finePointer), true);
  assert.equal(
    sheet.hasAnyDeclaration(".turn-plan-block > .turn-plan::-webkit-scrollbar", "display", "none", { media: null }),
    false,
    "不能在全局隐藏 webkit 滚动条导致 PC 端无滚动条"
  );
  assert.equal(
    sheet.hasDeclaration(".turn-plan-block > .turn-plan::-webkit-scrollbar", "display", "none", { media: "(hover: none), (pointer: coarse)" }),
    true,
    "移动端/触屏保持隐藏滚动条"
  );
});


test("Codex 任务计划实时更新与重进历史共用快照，较旧版本和迟到读取不撤回新状态", () => {
  const c = vm.createContext({ nativeConnectionVersion: 1,
    session: { device: { id: "device" } }, selectedId: "main", privateInputScope: () => "scope",
    sessionMenu: { invalidate: () => null }, relatedSessionView: null, relatedMenuTimer: null, connected: true,
    thread: { id: "main", status: { type: "active" } }, turns: new Map(), pending: null, sending: false,
    messageVersion: 0, statusVersion: 0, itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(), threadDeleted: () => false,
    handleRemoteChannelEvent: () => false, scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {}, reconcileConfirmedInputOrder() {},
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }), enrichTurnTranscriptEvents: value => value,
    updateComposer() {}, scheduleReload() {}, markVisibleThreadRead: async () => {},
    scheduleMessages() {}, rememberTranscript() {}, scheduleSidebarRefresh() {},
  });
  mountSingleSourceMainPane(c, { loadHistory: true, loadEvents: true });
  const initial = { id: "turn", status: "inProgress", items: [], remotePlanEpoch: "engine",
    remotePlanRevision: 2, plan: [{ step: "任务", status: "pending" }] };
  let turn = c.mergeHistoryTurn(initial, 0);
  assert.equal(turn.plan[0].status, "pending", "新页面仅凭历史快照即可恢复任务");
  c.turns.set(turn.id, turn);
  const receive = (revision, plan) => c.receive({ method: "turn/plan/updated",
    params: { threadId: "main", turnId: "turn", remotePlanEpoch: "engine", remotePlanRevision: revision, plan } });
  receive(4, [{ step: "任务", status: "inProgress" }]);
  turn = c.mergeHistoryTurn(initial, c.messageVersion);
  assert.equal(turn.plan[0].status, "inProgress", "服务版本较旧，即使请求较晚也不能倒退");
  assert.equal(turn.remotePlanRevision, 4);
  c.turns.set(turn.id, turn);
  receive(3, initial.plan);
  assert.equal(c.turns.get(turn.id).plan[0].status, "inProgress", "乱序旧事件不能倒退");
  const beforeClear = c.messageVersion;
  receive(5, []);
  turn = c.mergeHistoryTurn(initial, beforeClear);
  assert.equal(turn.plan.length, 0, "迟到 HTTP 不能撤回原生清空");
  c.turns.set(turn.id, turn);
  turn = c.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "engine" }, c.messageVersion);
  assert.equal(turn.plan.length, 0, "字段缺失不改变已确认清单");
  receive(6, initial.plan);
  turn = c.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "new-engine" }, c.messageVersion);
  assert.equal(turn.plan, undefined, "新引擎无恢复证据时不保留旧缓存计划");
  c.turns.set(turn.id, { ...initial, remotePlanEpoch: undefined, remotePlanRevision: undefined });
  turn = c.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "new-engine" }, c.messageVersion);
  assert.equal(turn.plan, undefined, "升级前没有代次标识的缓存也不能冒充新引擎的计划");
});


test("Claude 提问回答保留未回答题目并按受鉴权地址显示截图，拒答回退工具卡片", () => {
  const context = nodeVm.createContext({});
  nodeVm.runInContext(sourceSection("function claudeQuestionReplies(", "function renderClaudeQuestionReply("), context);
  const item = {
    type: "dynamicToolCall", source: "claude", tool: "AskUserQuestion", status: "completed",
    arguments: { questions: [
      { question: "选择方案？", header: "方案" },
      { question: "提交吗？", header: "提交" },
    ] },
    questionAnswers: [
      { question: "选择方案？", answer: "方案一", images: [{ url: "inline:answer-image" }] },
      { question: "提交吗？", answer: null, images: [] },
    ],
    remoteImages: [{ source: "inline:answer-image", url: "/api/images/answer-image-12345678901234567890" }],
  };
  const replies = context.claudeQuestionReplies(item);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].answer, "方案一");
  assert.equal(replies[0].images[0].source, "inline:answer-image");
  assert.equal(replies[0].images[0].asset.url, "/api/images/answer-image-12345678901234567890");
  assert.equal(replies[1].answer, null);
  assert.equal(context.claudeQuestionReplies({
    ...item, questionAnswers: [{ question: "选择方案？", answer: null, images: [] }],
  }), null, "拒答或没有结构化答案时保留原生工具卡片");
});


test("Claude 回复前的手动和自动压缩在所有状态下均保留原位置", () => {
  const turn = { id: "during", _nativeUserId: "native-during", status: "completed", items: [
    { id: "input", type: "userMessage" },
    { id: "tool", type: "dynamicToolCall", status: "completed" },
    { id: "compact", type: "contextCompaction", backend: "claude", source: "automatic", status: "completed",
      compactionAnchor: { afterItemId: "tool", afterTurn: false },
      completed: true, remoteInlineEvent: true, remoteCompactionLifecycle: true },
    { id: "reply", type: "agentMessage", text: "压缩后生成的回复" },
  ] };
  const h = claudeExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const source of ["manual", "automatic"])
    for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
      turn.items[2] = { ...turn.items[2], source, status,
        completed: ["completed", "failed", "interrupted"].includes(status) };
      h.render();
      assert.deepEqual(Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
        ["during:input", "activity", "during:compact", "during:reply"]);
    }
  turn.items[2] = { ...turn.items[2], compactionAnchor: { afterItemId: "tool", afterTurn: true } };
  h.render();
  assert.deepEqual(Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["during:input", "activity", "during:compact", "during:reply"], "同一轮继续输出不能把先前压缩拖到新回复后");
});


test("Claude 回复后的压缩保持末尾位置，尾随工具完成记录仍按原逻辑归入活动", () => {
  const turn = { id: "trailing", _nativeUserId: "native-trailing", status: "completed", items: [
    { id: "input", type: "userMessage" },
    { id: "tool-before", type: "dynamicToolCall", status: "completed" },
    { id: "reply", type: "agentMessage", text: "已完成的最终回复", phase: "final_answer" },
    { id: "tool-after", type: "dynamicToolCall", status: "completed" },
    { id: "compact-first", type: "contextCompaction", source: "manual", status: "completed",
      completed: true, remoteCompactionLifecycle: true },
    { id: "compact-second", type: "contextCompaction", source: "manual", status: "completed",
      completed: true, remoteCompactionLifecycle: true },
  ] };
  const h = claudeExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  h.render();
  assert.deepEqual(h.activities[0].work, ["tool-before", "tool-after"]);
  assert.deepEqual(Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["trailing:input", "activity", "trailing:reply", "trailing:compact-first", "trailing:compact-second"]);
});


test("Claude 实时问答等待不继续显示工具运行计时", () => {
  const turn = { id: "asked", _nativeUserId: "native-asked", status: "inProgress",
    turnStartedAtMs: Date.now() - 60000, items: [
      { id: "input", type: "userMessage" },
      { id: "read", type: "dynamicToolCall", status: "completed" },
    ] };
  const h = claudeExecutionFeedbackHarness(turn);
  h.context.thread.status = { type: "waiting", activeFlags: ["waitingOnUserInput"] };
  assert.ok(h.render().every(activity => !activity.running && !activity.ticking),
    "原生等待回答时不能把已经完成的工具继续计时");
});


test("Claude 实时多问复用问答输入，完整发送选项及自由回答，缺答时保留草稿", () => {
  const make = (tag, className = "", textContent = "") => ({ tag, className, textContent, children: [], attributes: {}, dataset: {}, disabled: false,
    append(...items) { this.children.push(...items); },
    setAttribute(key, value) { this.attributes[key] = value; } });
  const answers = [], notices = [], draft = new Map();
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    requestThreadId: "claude-question",
    request: { params: { questions: [
      { id: "branch", header: "分支", question: "选择分支？", options: [{ label: "test", description: "测试环境" }, { label: "pre-production", description: "预发环境" }] },
      { id: "master", question: "主分支怎么处理？", options: [{ label: "master" }, { label: "跳过" }] },
    ] } },
    card: make("section"), actions: make("div"),
    element: (tag, className, text) => make(tag, className, text),
    button: (text, _label, action, className) => Object.assign(make("button", className, text), { action }),
    blockingApprovalDraft: () => draft, isClaude: () => true,
    reply: (action, value) => answers.push({ action, value }),
    notice: text => notices.push(text),
  });
  const source = sourceSection('    } else if (request.method === "item/tool/requestUserInput") {',
    '    } else if (request.method === "item/permissions/requestApproval") {');
  nodeVm.runInContext(`{${source.slice(source.indexOf("{") + 1)}}`, context);
  const [first, second] = context.card.children, submit = context.actions.children.at(-1);
  // 题干头展示原生 header 分类标签，选项卡片展示原生 description 且不截断。
  assert.equal(first.children[0].children[0].textContent, "分支");
  const firstChoices = first.children[1];
  const secondInput = second.children[2];
  firstChoices.children[1].action();
  assert.equal(firstChoices.children[1].attributes["aria-pressed"], "true");
  submit.action();
  assert.equal(answers.length, 0);
  assert.equal(notices[0], "请回答所有问题");
  secondInput.value = "保留 master，自定义回答";
  secondInput.oninput();
  submit.action();
  assert.equal(answers.length, 1);
  assert.equal(answers[0].action, "answer");
  assert.deepEqual(JSON.parse(JSON.stringify(answers[0].value)), {
    response: { answers: { branch: { answers: ["pre-production"] },
      master: { answers: ["保留 master，自定义回答"] } } },
  });
  assert.equal(draft.get("branch"), "pre-production");
  assert.equal(draft.get("master"), "保留 master，自定义回答");
});


test("Claude 补齐多选显示不清除问答草稿，新问题和已提交状态仍有独立身份", () => {
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, session: { device: { id: "device" } },
    blockingRequestState: () => ({ sourceVersion: 1 }), approvalDrafts: new Map() });
  nodeVm.runInContext(sourceSection("function approvalRep", "function rep"), context);
  const request = { id: "native-question-one", method: "item/tool/requestUserInput",
    params: { nativeQuestion: { id: "native-question-one", state: "waiting" },
      questions: [{ id: "q", question: "选择？", options: [{ label: "A" }, { label: "B" }] }] } };
  const identity = context.blockingApprovalIdentity("thread", request);
  const draft = context.blockingApprovalDraft("thread", request);
  draft.set("q", "A");
  request.params.questions[0].multiSelect = true;
  assert.equal(context.blockingApprovalIdentity("thread", request), identity);
  assert.equal(context.blockingApprovalDraft("thread", request).get("q"), "A");
  request.params.nativeQuestion.state = "submitted";
  assert.notEqual(context.blockingApprovalIdentity("thread", request), identity);
  assert.equal(context.blockingApprovalDraft("thread", request).get("q"), "A",
    "Claude 问答进入 submitted 锁定态时必须原位保留用户已选草稿，不得清空成空白表单");
  request.params.nativeQuestion.state = "waiting";
  request.id = request.params.nativeQuestion.id = "native-question-two";
  assert.notEqual(context.blockingApprovalIdentity("thread", request), identity);
  assert.equal(context.blockingApprovalDraft("thread", request).get("q"), undefined, "新问答不得串用旧草稿");
});


test("Antigravity 原生选项提问只显示选项并明示边界，提供取消按钮并提交 optionId", () => {
  const make = (tag, className = "", textContent = "") => ({ tag, className, textContent, children: [], attributes: {}, dataset: {}, disabled: false,
    append(...items) { this.children.push(...items); },
    setAttribute(key, value) { this.attributes[key] = value; } });
  const answers = [], notices = [], draft = new Map();
  const context = nodeVm.createContext({
    requestThreadId: "antigravity-question",
    request: { params: { questions: [{
      id: "interaction_1", question: "选择分支？", optionsOnly: true,
      options: [{ value: "branch_main", label: "主分支" }, { value: "branch_dev", label: "开发分支" }],
    }] } },
    card: make("section"), actions: make("div"),
    element: (tag, className, text) => make(tag, className, text),
    button: (text, _label, action, className) => Object.assign(make("button", className, text), { action }),
    blockingApprovalDraft: () => draft, isClaude: () => false,
    reply: (action, value) => answers.push({ action, value }),
    notice: text => notices.push(text),
  });
  const source = sourceSection('    } else if (request.method === "item/tool/requestUserInput") {',
    '    } else if (request.method === "item/permissions/requestApproval") {');
  nodeVm.runInContext(`{${source.slice(source.indexOf("{") + 1)}}`, context);
  const field = context.card.children[0], choices = field.children[1], hint = field.children[2];
  const [cancel, submit] = context.actions.children;
  assert.equal(field.children.some(child => child.tag === "input" || child.tag === "textarea"), false, "ACP 不接受自由文本，不显示输入框");
  assert.match(hint.textContent, /仅支持选择 Antigravity 提供的选项/);
  assert.equal(cancel.textContent, "取消");
  assert.equal(submit.textContent, "提交回答");
  submit.action();
  assert.equal(answers.length, 0);
  assert.equal(notices[0], "请回答所有问题");
  choices.children[1].action();
  assert.equal(choices.children[1].attributes["aria-pressed"], "true");
  assert.equal(choices.children[0].attributes["aria-pressed"], "false");
  submit.action();
  assert.equal(draft.get("interaction_1"), "branch_dev");
  assert.deepEqual(JSON.parse(JSON.stringify(answers[0])), {
    action: "answer", value: { response: { answers: { interaction_1: { answers: ["branch_dev"] } } } },
  });
  cancel.action();
  assert.deepEqual(JSON.parse(JSON.stringify(answers[1])), {
    action: "answer", value: { response: { skip: true } },
  });
});


test("AGY 表单按原始字段分题发送单选、多选和自由回答，统一右对齐按钮顺序并保留草稿", () => {
  const h = elicitationFormHarness([
    { id: "field-a", question: "分支", kind: "singleSelect", options: [{ value: "a", label: "主分支" }, { value: "b", label: "开发分支" }] },
    { id: "field-b", question: "验证", kind: "multiSelect", options: [{ value: "1", label: "编译,检查" }, { value: "2", label: "测试" }] },
    { id: "custom", question: "其他说明", kind: "string" },
    { id: "optional", question: "可留空", kind: "string" },
  ]);
  let { card, actions, submit, decline, cancel } = h.render();
  assert.deepEqual(actions.children.map(node => node.textContent), ["取消问答", "拒绝回答", "提交回答"],
    "底部操作区应按次操作在左、唯一主按钮在最右统一排序");
  assert.equal(h.draft.size, 0, "没有原生默认值时不得自动选择第一项");
  card.children[0].children[1].children[1].action();
  card.children[1].children[1].children[0].action();
  card.children[1].children[1].children[1].action();
  const free = card.children[2].children[1];
  free.value = "保留历史配置"; free.oninput();
  ({ card, actions, submit, decline, cancel } = h.render());
  assert.equal(card.children[0].children[1].children[1].attributes["aria-pressed"], "true");
  assert.equal(card.children[1].children[1].children[0].attributes["aria-pressed"], "true");
  assert.equal(card.children[2].children[1].value, "保留历史配置");
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0])), { action: "answer", value: {
    response: { action: "accept", content: { "field-a": "b", "field-b": ["1", "2"], custom: "保留历史配置" } },
  } });
  decline.action(); cancel.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers.slice(1))), [
    { action: "answer", value: { response: { action: "decline" } } },
    { action: "answer", value: { response: { action: "cancel" } } },
  ]);
});


test("AGY 表单将紧邻的 qN_other 融合进对应题下方，单选互斥、多选共存且按原生键分别提交", () => {
  const h = elicitationFormHarness([
    { id: "q1", question: "构建范围", kind: "singleSelect", options: [
      { value: "1", label: "(Recommended) 独立客户端 — 快速编译" },
      { value: "2", label: "完整安装包" },
    ] },
    { id: "q1_other", question: "Other", kind: "string", required: false },
    { id: "q2", question: "附加检查", kind: "multiSelect", options: [
      { value: "1", label: "前端检查" },
      { value: "2", label: "Rust 单测" },
    ] },
    { id: "q2_other", question: "Other", kind: "string", required: false },
  ]);
  const { card, submit } = h.render();
  assert.equal(card.children.length, 2, "配对的 q1_other / q2_other 应内嵌在对应题下，不再渲染 4 个割裂区块");
  const q1Choices = card.children[0].children[1], q1Other = card.children[0].children[2];
  const q2Choices = card.children[1].children[1], q2Other = card.children[1].children[2];
  q1Choices.children[0].action();
  assert.equal(h.draft.get("q1"), "1");
  q1Other.value = "只要便携版"; q1Other.oninput();
  assert.equal(h.draft.get("q1"), undefined, "单选输入 Other 时自动取消上方选项");
  assert.equal(q1Choices.children[0].attributes["aria-pressed"], "false");
  q2Choices.children[0].action();
  q2Other.value = "外加手机截图"; q2Other.oninput();
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0])), {
    action: "answer",
    value: { response: { action: "accept", content: { q1_other: "只要便携版", q2: ["1"], q2_other: "外加手机截图" } } },
  });
});


test("AGY 必填单选与 qN_other 保持共存不致校验死锁，且选项展示先去重再拆分说明并保留完整 aria-label", () => {
  const h = elicitationFormHarness([
    { id: "q1", question: "目标平台", kind: "singleSelect", required: true, options: [
      { value: "1", label: "(Recommended) 独立客户端 — 快速编译", description: "(Recommended) 独立客户端 — 快速编译" },
      { value: "2", label: "安装包 (Recommended)" },
    ] },
    { id: "q1_other", question: "Other", kind: "string", required: false },
  ]);
  const { card, submit } = h.render();
  const q1Choices = card.children[0].children[1], q1Other = card.children[0].children[2];
  assert.equal(card.children[0].attributes["aria-required"], "true");
  const opt0 = q1Choices.children[0];
  assert.equal(opt0.attributes["aria-label"], "独立客户端（推荐），快速编译");
  assert.equal(q1Choices.children[1].attributes["aria-label"], "安装包（推荐）");
  opt0.action();
  q1Other.value = "附加签名"; q1Other.oninput();
  assert.equal(h.draft.get("q1"), "1", "必填单选输入 Other 时绝不可清空已选必填项造成校验死锁");
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { q1: "1", q1_other: "附加签名" });
});


test("Claude 多选含逗号选项重绘不串态、不污染自由输入框，空白问答与头信息正确归一化", async () => {
  const make = (tag, className = "", textContent = "") => ({
    tag, className, textContent, children: [], attributes: {}, dataset: {}, disabled: false, value: "",
    append(...items) { this.children.push(...items); },
    setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(type, fn) { if (type === "click") this.action = fn; },
  });
  const answers = [], notices = [], draft = new Map();
  const renderOnce = () => {
    const context = nodeVm.createContext({
      requestThreadId: "claude-comma",
      request: { params: { questions: [{
        id: "stack", question: "技术栈？", multiSelect: true,
        options: [{ label: "React, Vue", description: "双框架" }, { label: "Rust" }],
      }] } },
      card: make("section"), actions: make("div"),
      element: make, notice: text => notices.push(text),
      blockingApprovalDraft: () => draft, isClaude: () => true,
      reply: (action, value) => answers.push({ action, value }),
    });
    const source = sourceSection('    } else if (request.method === "item/tool/requestUserInput") {',
      '    } else if (request.method === "item/permissions/requestApproval") {');
    nodeVm.runInContext(`{${source.slice(source.indexOf("{") + 1)}}`, context);
    return context;
  };
  let ctx = renderOnce();
  const choices = ctx.card.children[0].children[1];
  const freeInput = ctx.card.children[0].children[2];
  choices.children[0].action();
  freeInput.value = "保留尾空格 "; freeInput.oninput();
  // 重绘后含 ", " 的多选选项仍应保持选中，自由输入保留原样不被拆坏。
  ctx = renderOnce();
  assert.equal(ctx.card.children[0].children[1].children[0].attributes["aria-pressed"], "true");
  assert.equal(ctx.card.children[0].children[2].value, "保留尾空格 ");
  ctx.actions.children[0].action();
  assert.deepEqual(JSON.parse(JSON.stringify(answers[0].value)), {
    response: { answers: { stack: { answers: ["React, Vue, 保留尾空格"] } } },
  });

  // 校验兼容旧版 Android WebView（<105）：顶层 .is-checked / .is-disabled / .has-question-card 降级规则不得与 :has() 混在同一规则选择器列表中。
  const sheet = loadHarnessCss();
  for (const selectorFragment of [
    ".has-question-card",
    ".question-option.is-checked",
    ".question-option.is-disabled",
    ".question-option.is-checked .question-option-indicator",
  ]) {
    const matching = sheet.findRules((_raw, _rule, norm) => norm.includes(selectorFragment));
    assert.ok(matching.length > 0, `缺少降级规则：${selectorFragment}`);
    assert.ok(
      matching.every(rule => !rule.selectors.some(sel => sel.includes(":has("))),
      `旧 WebView 降级规则不得与 :has() 混在同一顶层选择器：${matching.map(rule => rule.selectorText).join(" | ")}`
    );
  }

  // 校验 question-reply.js 对空白回答归一化为 null 及 header 两端去空白匹配。
  const qCtx = nodeVm.createContext({});
  nodeVm.runInContext(sourceSection("function claudeQuestionReplies(", "function renderClaudeQuestionReply("), qCtx);
  const blankOnly = qCtx.claudeQuestionReplies({
    type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    arguments: { questions: [{ header: " 构建 ", question: "  范围？ " }] },
    questionAnswers: [{ question: "范围？", answer: "   " }],
  });
  assert.equal(blankOnly, null, "仅含空白回答时应归为未作答并回退工具卡片");
  const trimmedHeader = qCtx.claudeQuestionReplies({
    type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    arguments: { questions: [{ header: " 构建 ", question: "  范围？ " }] },
    questionAnswers: [{ question: " 范围？ ", answer: "0" }, { question: "补充？", answer: "  " }],
  });
  assert.equal(trimmedHeader[0].header, "构建");
  assert.equal(trimmedHeader[0].answer, "0");
  assert.equal(trimmedHeader[1].answer, null);
});


test("AGY 表单保留 false 和零默认值，校验必填和数字范围，省略空的可选答案", () => {
  const h = elicitationFormHarness([
    { id: "enabled", question: "启用", kind: "boolean", required: true, default: false,
      options: [{ value: "true", label: "是" }, { value: "false", label: "否" }] },
    { id: "count", question: "数量", kind: "integer", minimum: 0, maximum: 3, required: true, default: 0 },
    { id: "text", question: "描述", kind: "string", required: true, minLength: 2, maxLength: 4 },
    { id: "unused", question: "说明", kind: "string" },
  ]);
  const { card, submit } = h.render();
  assert.equal(h.draft.get("enabled"), false); assert.equal(h.draft.get("count"), 0);
  submit.action();
  assert.equal(h.answers.length, 0); assert.match(h.notices[0], /描述/);
  const text = card.children[2].children[1];
  text.value = "中文"; text.oninput();
  const count = card.children[1].children[1];
  for (const invalid of ["1.5", "4", "Infinity", "0x1", "1e99", "invalid"]) {
    count.value = invalid; count.oninput(); submit.action();
    assert.equal(h.answers.length, 0, invalid);
  }
  count.value = "0"; count.oninput(); submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { enabled: false, count: 0, text: "中文" });
  card.children[0].children[1].children[1].action();
  h.render().submit.action();
  assert.equal(h.answers.length, 1, "取消显式默认值后不能通过重绘自动恢复选择");
});


test("AGY 表单拒绝重复和未知多选值，保留原生特殊字段名", () => {
  const h = elicitationFormHarness([
    { id: "many", question: "多选", kind: "multiSelect", required: true, minItems: 1, maxItems: 2,
      options: [{ value: "1", label: "一" }, { value: "2", label: "二" }] },
    { id: "__proto__", question: "原生字段", kind: "string" },
  ]);
  const { submit } = h.render();
  for (const invalid of [[], ["1", "1"], ["unknown"], "1, 2"]) {
    h.draft.set("many", invalid); submit.action(); assert.equal(h.answers.length, 0);
  }
  h.draft.set("many", ["1", "2"]); h.draft.set("__proto__", "原样回答");
  submit.action();
  const content = JSON.parse(JSON.stringify(h.answers[0].value.response.content));
  assert.deepEqual(content.many, ["1", "2"]);
  assert.equal(Object.hasOwn(content, "__proto__"), true); assert.equal(content.__proto__, "原样回答");
});


test("AGY 表单按 schema 接受空字符串选项和无最小长度的显式必填文本", () => {
  const h = elicitationFormHarness([
    { id: "choice", question: "空值选项", kind: "singleSelect", required: true, options: [{ value: "", label: "不设置" }] },
    { id: "text", question: "允许空文本", kind: "string", required: true, default: "" },
  ]);
  const { card, submit } = h.render();
  submit.action(); assert.equal(h.answers.length, 0);
  card.children[0].children[1].children[0].action();
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { choice: "", text: "" });
});


test("Antigravity 问答回答复用独立用户气泡展示，全部跳过或未完成时回退工具卡片", () => {
  const context = nodeVm.createContext({});
  nodeVm.runInContext(sourceSection("function claudeQuestionReplies(", "function renderClaudeQuestionReply("), context);
  const item = {
    type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    arguments: { questions: JSON.stringify([{ question: "选择构建范围？", header: "构建" }, { question: "补充备注？" }]) },
    questionAnswers: [
      { question: "选择构建范围？", answer: "仅编译独立客户端 EXE" },
      { question: "补充备注？", answer: null },
    ],
  };
  const replies = context.claudeQuestionReplies(item);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].header, "构建");
  assert.equal(replies[0].answer, "仅编译独立客户端 EXE");
  assert.equal(replies[1].answer, null);
  assert.equal(context.claudeQuestionReplies({
    ...item, questionAnswers: [{ question: "选择构建范围？", answer: null }],
  }), null, "全部跳过或未作答时不生成已回答用户气泡");
  assert.equal(context.claudeQuestionReplies({ ...item, status: "inProgress" }), null);
});


test("Antigravity 问答实时事件按题干双向精准去重：不误删不同单题、原位替换保序且防反序双气泡", () => {
  const turns = new Map();
  const context = nodeVm.createContext({
    selectedId: "main", thread: { id: "main", backend: "antigravity", status: { type: "active" } },
    turns, turnVersions: new Map(), itemVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), transcriptEventTypes: new Set(), sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(),
    eventVersion: 0, statusVersion: 0, messageVersion: 0, notifiedStatus: null, followMessages: true, sending: false,
    setEventVersion: v => { context.eventVersion = v; },
    setStatusVersion: v => { context.statusVersion = v; },
    setMessageVersion: v => { context.messageVersion = v; },
    setNotifiedStatus: v => { context.notifiedStatus = v; },
    completedItem: item => item?.status === "completed",
    threadDeleted: () => false, handleRemoteChannelEvent: () => false,
    scheduleRelatedMenuRefresh() {}, rememberBackgroundThreadDisplay() {},
    receiveCompactionLifecycle() {}, mergeTranscriptEvents() {},
    clearThreadInlineError() {},
    reconcileConfirmedInputOrder() {},
    isSubagentItem: () => false,
    mergeItemProjection: (previous, incoming) => ({ ...previous, ...incoming }),
    enrichTurnTranscriptEvents: value => value,
    applySidebarThreadOutcome: () => false,
    normalizeTurnOutcome: turn => ({ turnId: turn?.id || null, status: turn?.status || "completed", kind: "completed", error: null }),
    updateComposer() {}, scheduleReload() {}, markVisibleThreadRead: async () => {},
    scheduleMessages() {}, rememberTranscript() {}, scheduleSidebarRefresh() {},
  });
  mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  const turn = { id: "t1", status: "inProgress", items: [
    { id: "agy-question-reply-1", type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
      questionAnswers: [{ question: "选择方案？", answer: "方案 A" }] },
    { id: "agy-msg-1", type: "agentMessage", text: "收到方案 A" },
    { id: "agy-question-reply-2", type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
      questionAnswers: [{ question: "确认发布？", answer: "立即发布" }] },
  ] };
  turns.set("t1", turn);

  // 1) 第二题原生完成到达：仅原位替换 reply-2，绝不误删同样为 1 题的 reply-1，且保持 reply-1 -> msg-1 -> tc-2 顺序。
  context.receive({ method: "item/completed", params: { threadId: "main", turnId: "t1", item: {
    id: "agy-tool-tc-2", type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
  } } });
  assert.deepEqual(Array.from(turns.get("t1").items, i => i.id), ["agy-question-reply-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 2) 第一题原生完成乱序后到：跨过 msg-1 与 tc-2 原位替换 reply-1，维持气泡在模型回复之前不跳动。
  context.receive({ method: "item/completed", params: { threadId: "main", turnId: "t1", item: {
    id: "agy-tool-tc-1", type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
  } } });
  assert.deepEqual(Array.from(turns.get("t1").items, i => i.id), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 3) 反序竞态：原生 tc-2 已在列表中，迟到的 agy-question-reply-late 被直接忽略不产生双气泡。
  context.receive({ method: "item/completed", params: { threadId: "main", turnId: "t1", item: {
    id: "agy-question-reply-late", type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
    questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
  } } });
  assert.deepEqual(Array.from(turns.get("t1").items, i => i.id), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);
});


test("AGY 表单等待期间禁用引导并再次校验入口，保留队列编辑删除和排序", async () => {
  const messages = [{ id: "waiting", clientUserMessageId: "waiting", createdAt: 1,
    text: "下一步", remoteQueueSource: "remote", submission: { status: "queued" } },
    { id: "later", clientUserMessageId: "later", createdAt: 2,
      text: "后续步骤", remoteQueueSource: "remote", submission: { status: "queued" } }];
  const { context, notices } = queueDeliveryHarness(messages);
  context.thread.backend = "antigravity"; context.thread.status = { type: "active" };
  context.thread.requests = [{ method: "item/tool/requestUserInput", params: { nativeForm: true } }];
  const row = context.renderQueuedMessages(messages).children[0];
  const steer = row.children.find(node => node.className === "queued-steer-button");
  assert.equal(steer.disabled, true); assert.match(steer.title, /先回答或取消/);
  const menu = row.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.menuOptions.find(option => option.icon === "edit").disabled, false);
  assert.equal(menu.menuOptions.some(option => option.value === "remove"), true);
  assert.equal(context.queueReorderAvailable(), true);
  rawVm.runInContext(sourceSection("async function steerQueuedMessage("), context);
  await context.steerQueuedMessage("main", "waiting");
  assert.match(notices[0], /先回答或取消/);
  context.thread.requests = [];
  assert.equal(context.renderQueuedMessages(messages).children[0].children
    .find(node => node.className === "queued-steer-button").disabled, false);
});


test("Claude 已接收但未启动时显示等待提示，执行与完成后自然接替，不改变真实执行状态", () => {
  const turn = { id: "accepted", _nativeUserId: "native-accepted", status: "pending",
    turnStartedAtMs: Date.now() - 3000, items: [{ id: "input", type: "userMessage" }] };
  const h = claudeExecutionFeedbackHarness(turn);
  assert.deepEqual(h.render(), [{ text: "已接收，等待 Claude 开始", ticking: false, live: false, running: false, work: [] }]);
  assert.equal(h.context.thread.status.type, "idle", "等待提示不能把未知/空闲改为执行或入队依据");
  assert.equal(turn.status, "pending");
  h.context.thread.nativeDialog = { kind: "model", state: "waiting" };
  assert.equal(h.render()[0].text, "已接收，等待确认模型切换");
  h.context.thread.nativeDialog = { kind: "unknown", state: "waiting" };
  assert.equal(h.render()[0].text, "已接收，等待 Claude 本机确认");
  delete h.context.thread.nativeDialog;
  turn.status = "inProgress"; h.context.thread.status.type = "active";
  assert.match(h.render()[0].text, /^已处理 /);
  assert.equal(h.activities[0].running, true);
  assert.equal(h.activities[0].ticking, true);
  turn.items.push({ id: "reply", type: "agentMessage", text: "已完成", phase: "final_answer" });
  turn.status = "completed"; turn._nativeDone = true; h.context.thread.status.type = "idle";
  assert.equal(h.render().length, 0, "已完成后不能继续保留待启动占位");
});


test("Claude 等待提示只属于最新已接收轮次，不将旧历史、未知状态或未确认占位显示为等待执行", () => {
  const accepted = { id: "accepted", _nativeUserId: "native-accepted", status: "pending",
    items: [{ id: "input", type: "userMessage" }] };
  for (const value of [
    { ...accepted, _nativeUserId: undefined },
    { ...accepted, status: "unknown" },
    { ...accepted, _nativeDone: true },
    { ...accepted, items: [{ id: "input", type: "userMessage", remotePendingInput: true }] },
    { ...accepted, items: [...accepted.items, { id: "reply", type: "agentMessage", text: "已到达的回复" }] },
  ]) {
    const h = claudeExecutionFeedbackHarness(value);
    assert.equal(h.context.claudeTurnAwaitingStart(value), false);
    assert.equal(h.render().some(value => value.text.includes("等待 Claude")), false);
  }
  const h = claudeExecutionFeedbackHarness(accepted);
  h.context.turns.set("latest", { id: "latest", status: "completed",
    items: [{ id: "latest-reply", type: "agentMessage", text: "新轮次已结束" }] });
  assert.equal(h.render().length, 0, "旧轮次不能恢复为当前等待提示");
});


test("Claude 原生已结束且无回复时保留消息并结束等待，不伪造用户停止", () => {
  const turn = { id: "ended", _nativeUserId: "native-ended", status: "completed",
    _nativeDone: true, _nativeEndedWithoutReply: true,
    items: [{ id: "input", type: "userMessage", text: "已接收的消息" }] };
  const h = claudeExecutionFeedbackHarness(turn);
  assert.equal(h.render().some(value => value.text.includes("等待 Claude")), false);
  const texts = h.root.children.flatMap(node => node.children).map(node => node.textContent);
  assert.ok(texts.includes("已接收的消息"));
  assert.ok(texts.includes("本轮已结束，未生成回复"));
  assert.ok(!texts.includes("已停止"));
  h.render();
  assert.equal(h.context.turns.get("ended").items.length, 1, "重复渲染不删除或重复已接收正文");
});


test("Claude 原生队列允许执行中继续发送，仅提交期间防重复", () => {
  const h = queuedEditFeedbackHarness(), context = h.context;
  Object.assign(context, {
    selectedId: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    thread: { id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
      backend: "claude", capabilities: { queue: true } },
    active: true, prompt: "下一条消息", editing: false, editingQueuedMessage: null,
    pending: null, busy: false, stopping: false, modelsLoadedAt: 1,
  });
  context.renderSendFeedback();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, false);
  context.busy = true;
  context.renderSendFeedback();
  assert.equal(h.send.disabled, true);
  context.busy = false;
  context.renderSendFeedback();
  assert.equal(h.send.disabled, false);
});


test("Claude 实时历史投影接收 CLI 消息，重复快照不产生重复消息", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,
    selectedId: "claude-live", thread: { id: "claude-live", backend: "claude" },
    turns: new Map(), turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
    messageVersion: 0, statusVersion: 0, queueVersion: 0,
    normalizeDisplayedTurnItems: value => value, enrichTurnTranscriptEvents: value => value,
    rememberThreadDisplay() {}, rememberTranscript() {}, reconcileSentMessageDisplays() {},
    updateComposer() {}, scheduleMessages() {}, scheduleSidebarRefresh() {},
    markVisibleThreadRead: async () => {},
  });
  mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  const snapshot = { threadId: "claude-live",
    thread: { id: "claude-live", backend: "claude", status: { type: "active" },
      capabilities: { queue: true }, queuedMessages: [{ id: "web-next", text: "网页补充" }],
      queuedEdits: [{ editId: "edit-active", messageId: "web-edit", state: "editing" }] },
    turns: [{ id: "native-cli-user", status: "inProgress", items: [
      { id: "native-cli-user", type: "userMessage", content: [{ type: "text", text: "CLI 发出的消息" }] },
      { id: "native-reply", type: "agentMessage", text: "正在回复" },
    ] }] };
  context.receiveClaudeHistory(snapshot);
  context.receiveClaudeHistory(structuredClone(snapshot));
  assert.equal(context.turns.size, 1);
  assert.equal(context.turns.get("native-cli-user").items.length, 2);
  assert.equal(context.turns.get("native-cli-user").items[0].content[0].text, "CLI 发出的消息");
  assert.equal(context.thread.queuedMessages[0].id, "web-next");
  assert.equal(context.notifiedQueueEdits[0].editId, "edit-active", "实时快照必须保留队列编辑，供迟到读取合并");
  context.receiveClaudeHistory({ ...snapshot, threadId: "another" });
  assert.equal(context.turns.size, 1);
});


test("Claude 终端预览只更新当前临时气泡，迟到或缩短的片段不能覆盖正式正文", () => {
  let renders = 0, cached = 0, sidebarReads = 0;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    selectedId: "claude-preview", selectionVersion: 1, thread: { id: "claude-preview", backend: "claude" },
    turns: new Map(), turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
    messageVersion: 0, statusVersion: 0, queueVersion: 0,
    normalizeDisplayedTurnItems: value => value, enrichTurnTranscriptEvents: value => value,
    rememberThreadDisplay() {}, rememberTranscript() { cached++; }, reconcileSentMessageDisplays() {},
    updateComposer() {}, scheduleMessages() { renders++; }, scheduleSidebarRefresh() { sidebarReads++; },
    markVisibleThreadRead: async () => {},
  });
  mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  const canonical = { id: "turn", _nativeUserId: "native-user", _process: "generation",
    _nativePreviewBasis: "b".repeat(64), status: "inProgress", items: [
      { id: "user", type: "userMessage", text: "question" },
      { id: "official", type: "agentMessage", text: "正式 **Markdown** 正文" },
    ] };
  const event = { threadId: "claude-preview", thread: { id: "claude-preview", status: { type: "active" },
    queuedMessages: [], queuedEdits: [] }, turns: [canonical], turnIds: ["turn"] };
  context.receiveClaudeHistory(event);
  const previews = (basis, text) => context.receiveClaudeHistory({ ...event, preview: true,
    turns: [{ ...canonical, _nativePreviewBasis: basis, items: [
      { id: "user", type: "userMessage", text: "迟到副本不能覆盖的旧内容" },
      { id: "native-live-native-user", type: "agentMessage", text, status: "inProgress", _nativePreview: true },
    ] }] });
  previews("a".repeat(64), "旧的终端片段");
  assert.equal(context.turns.get("turn").items.length, 2);
  assert.equal(context.turns.get("turn").items[1].id, "official", "迟到预览不能把正式回复替换掉");
  assert.equal(renders, 1, "无效预览不触发页面重绘");
  previews("b".repeat(64), "下一段回复");
  assert.equal(context.turns.get("turn").items[0].text, "question");
  assert.equal(context.turns.get("turn").items[1].text, "正式 **Markdown** 正文");
  assert.equal(context.turns.get("turn").items[2].text, "下一段回复");
  assert.equal(context.itemVersions.get("turn:official"), 1, "预览不能把旧正式正文标成比 HTTP 读取更新");
  previews("b".repeat(64), "下一段");
  assert.equal(context.turns.get("turn").items[2].text, "下一段回复");
  assert.equal(cached, 1, "终端预览不写正式正文缓存");
  context.receiveClaudeHistory({ ...event, turns: [{ ...canonical, _nativePreviewBasis: "c".repeat(64),
    items: [...canonical.items, { id: "official-next", type: "agentMessage", text: "下一段**回复**" }] }] });
  previews("b".repeat(64), "下一段回复的迟到片段");
  assert.deepEqual(Array.from(context.turns.get("turn").items, item => item.id),
    ["user", "official", "official-next"]);
  const before = sidebarReads;
  context.receiveClaudeHistory({ ...event, threadId: "another", preview: true });
  assert.equal(sidebarReads, before, "其他会话的预览不触发重复侧栏读取");
});


test("Claude HTTP 完整历史接替预览且迟到读取不能复活旧预览", () => {
  const context = vm.createContext({ nativeConnectionVersion: 1,
    turns: new Map(), itemVersions: new Map(), turnVersions: new Map(), turnFieldVersions: new Map(),
    partialItems: new Set(), enrichTurnTranscriptEvents: value => value,
  });
  vm.runInContext((sourceSection("function mergeLi") + "\n" + sourceSection("function mergeRe") + "\n" + sourceSection("function mergeHi", "async functi")), context);
  const base = { id: "turn", _nativeUserId: "native-user", _process: "generation",
    _nativePreviewBasis: "a".repeat(64), status: "inProgress", itemsComplete: true, itemsView: "full",
    items: [{ id: "user", type: "userMessage", text: "question" }] };
  const preview = { id: "native-live-native-user", type: "agentMessage", text: "partial reply",
    status: "inProgress", _nativePreview: true };
  context.turns.set("turn", { ...base, items: [...base.items, preview] });
  context.itemVersions.set("turn:native-live-native-user", 2);
  const metadata = context.mergeHistoryTurn(base, 1);
  assert.equal(metadata.items.at(-1).text, preview.text, "正文基线未变时保留已显示预览");
  const official = { ...base, _nativePreviewBasis: "b".repeat(64), items: [
    ...base.items, { id: "official", type: "agentMessage", text: "partial **reply**", status: "completed" },
  ] };
  const replaced = context.mergeHistoryTurn(official, 1);
  assert.deepEqual(Array.from(replaced.items, item => item.id), ["user", "official"],
    "即使预览晚于 HTTP 发起，正式正文基线变化也必须使其退役");
  context.turns.set("turn", replaced);
  context.turnVersions.set("turn", 3);
  const stale = context.mergeHistoryTurn({ ...base, items: [...base.items, preview] }, 1);
  assert.deepEqual(Array.from(stale.items, item => item.id), ["user", "official"]);
  assert.equal(stale._nativePreviewBasis, official._nativePreviewBasis);
  context.turns.set("turn", { ...base, items: [...base.items, preview] });
  context.turnVersions.set("turn", 0);
  assert.equal(context.mergeHistoryTurn({ ...base, status: "completed", _nativeDone: true }, 0).items.length, 1);

  const started = { type: "contextCompaction", id: "compact", status: "inProgress", completed: false,
    remoteCompactionLifecycle: true };
  context.turns.set("turn", { ...base, items: [...base.items, started] });
  context.itemVersions.set("turn:compact", 4);
  const late = context.mergeHistoryTurn(official, 3);
  assert.deepEqual(Array.from(late.items, item => item.id), ["user", "compact", "official"],
    "先发起的 HTTP 读取既不能抹掉新开始，也不能被整轮旧正文挡掉");
  assert.deepEqual(Array.from(context.mergeHistoryTurn(official, 5).items, item => item.id), ["user", "official"],
    "不复活已被更新的权威历史移除的条目");
});


test("Claude 长历史按原生顺序补齐实时快照，零散缓存不能跳过中间分页", () => {
  const id = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const ids = Array.from({ length: 30 }, (_, index) => `turn-${index + 1}`);
  const turn = key => ({ id: key, _nativeUserId: key, items: [], status: "completed" });
  const context = vm.createContext({ nativeConnectionVersion: 1,
    selectedId: id, selectionVersion: 1, thread: { id, backend: "claude" },
    turns: new Map(ids.slice(-10).map(key => [key, turn(key)])),
    turnVersions: new Map(), itemVersions: new Map(), partialItems: new Set(),
    messageVersion: 0, statusVersion: 0, queueVersion: 0,
    normalizeDisplayedTurnItems: value => value, enrichTurnTranscriptEvents: value => value,
    rememberThreadDisplay() {}, rememberTranscript() {}, reconcileSentMessageDisplays() {},
    updateComposer() {}, scheduleMessages() {}, scheduleSidebarRefresh() {},
    markVisibleThreadRead: async () => {},
  });
  const { pane } = mountSingleSourceMainPane(context, { loadHistory: true, loadEvents: true });
  context.receiveClaudeHistory({ threadId: id, thread: { id, queuedMessages: [], queuedEdits: [] },
    turnIds: ids, turns: ids.slice(-20).reverse().map(turn) });
  assert.deepEqual([...context.turns.keys()], ids.slice(-20), "实时补入的旧轮次必须在最新轮次前面");
  context.turns.set(ids[0], turn(ids[0]));
  assert.equal(context.claudeHistoryCursor(ids), "10", "第一条已缓存不代表中间九轮已加载");
  context.turns.set("live-new", turn("live-new"));
  context.turnVersions.set("live-new", 3);
  pane.syncLiveStore();
  const newest = [...ids, "live-new"];
  context.receiveClaudeHistory({ threadId: id, thread: { id, queuedMessages: [] },
    turnIds: newest, turns: [turn("live-new")] });
  context.orderClaudeHistoryTurns([...ids].reverse(), 0);
  assert.deepEqual([...context.turns.keys()], [ids[0], ...ids.slice(-20), "live-new"],
    "迟到 HTTP 顺序不能覆盖较新的原生顺序或移走新轮次");
  assert.equal(context.claudeHistoryCursor(ids), "10");
  for (const key of ids.slice(1, 10)) context.turns.set(key, turn(key));
  context.orderClaudeHistoryTurns(newest);
  assert.deepEqual([...context.turns.keys()], newest);
  assert.equal(context.claudeHistoryCursor(newest), null);
});


test("新建类型切换后，迟到 Codex 模型不覆盖 Claude，项目 ID 保持共用", async () => {
  const reads = [];
  const context = {
    creating: true, creationBackend: "codex", creationProject: "shared-project",
    appearance: { sessionInstances: { "codex:local": true, "claude:wsl:test": true } },
    session: { device: { id: "backend-device" }, runtime: { revision: 1 } },
    models: [], modelsPromise: null, modelsLoadedAt: 0, modelsRetryAt: 0, modelDefaults: {},
    modelCatalogCacheVersion: 1, catalogFallbackMs: 1000, catalogRetryMs: 1000,
    privateInputScope: () => "backend-device", catalogUsable: () => false,
    api: (_path, payload) => { const response = deferred(); reads.push({ payload, response }); return response.promise; },
    cacheDisplayData() {}, scheduleCatalogRefresh() {}, updateComposer() {}, $: () => null,
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("async function loadModels("), context);
  const codex = context.loadModels(true);
  context.creationBackend = "claude";
  context.creationInstanceId = "claude:wsl:test";
  context.modelsPromise = null;
  const claude = context.loadModels(true);
  assert.equal(reads[1].payload.backend, "claude");
  assert.equal(reads[1].payload.projectId, "shared-project");
  reads[1].response.resolve({ data: [{ model: "haiku" }], defaultModel: "haiku" });
  await claude;
  reads[0].response.resolve({ data: [{ model: "codex-model" }], defaultModel: "codex-model" });
  await codex;
  assert.equal(context.models[0].model, "haiku");
  assert.equal(context.modelDefaults.model, "haiku");
});


function claudeHistoryModelMenuHarness({ cached = false, stale = false } = {}) {
  const reads = [], cacheWrites = [];
  const catalog = { data: [
    { model: "history-haiku", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    { model: "fixture-opus", supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
    { model: "fixture-sonnet", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
  ], defaultModel: "history-haiku", defaultReasoningEffort: "" };
  function element(tag, className = "", textContent = "") {
    return { tag, className, textContent, children: [], hidden: false,
      append(...nodes) { this.children.push(...nodes); },
      prepend(...nodes) { this.children.unshift(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute() {} };
  }
  const menu = element("div"), trigger = element("button");
  menu.hidden = true;
  menu.isConnected = true;
  menu.querySelector = () => null;
  menu.hasAttribute = () => false;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    disposed: false, modelBtn: trigger, modelMenu: menu, pane: null,
    creating: false, selectedId: "claude-00000000-0000-4000-8000-000000000001",
    thread: { id: "claude-00000000-0000-4000-8000-000000000001", backend: "claude",
      instanceId: "claude:wsl:history", model: "history-haiku", reasoningEffort: "high" },
    appearance: { sessionInstances: { "claude:wsl:history": true } },
    session: { device: { id: "history-model-device" }, runtime: { revision: 1 } },
    models: cached ? catalog.data : [],
    modelsPromise: null, modelsLoadedAt: cached ? Date.now() - (stale ? 3600001 : 0) : 0, modelsRetryAt: 0,
    modelDefaults: cached ? { model: catalog.defaultModel, reasoningEffort: "" } : {},
    modelCatalogCacheVersion: 1, catalogFallbackMs: 1000, catalogRetryMs: 1000,
    selectedModel: "", selectedEffort: "", modelQuery: "",
    privateInputScope: value => value?.device?.id,
    catalogUsable: value => value.loadedAt > 0,
    catalogNeedsRefresh: value => Date.now() - value.loadedAt > 3600000,
    api(path, payload) {
      assert.equal(path, "/api/read/models", "模型菜单只允许模型读取，不能发送或恢复会话");
      const response = deferred(); reads.push({ payload, response }); return response.promise;
    },
    cacheDisplayData(...args) { cacheWrites.push(args); }, scheduleCatalogRefresh() {}, updateComposer() {}, element,
    $: selector => selector === "#model-settings" ? menu : selector === "#model-button" ? trigger : null,
    threadReadOnly: () => false, isReadOnly: () => context.threadReadOnly(), isDisposed: () => context.disposed,
    capabilities: { fixedThread: false },
    currentThreadId: () => context.selectedId || "",
    activePaneBackend: () => context.activeBackend(),
    activePaneInstanceId: () => context.activeInstanceId(),
    closePopup() {}, closeComposerMenus() { menu.hidden = true; },
    closeSessionSkillMenu() {}, closeSessionFileMentionMenu() {}, closeSessionModelMenu() { menu.hidden = true; },
    fitComposerMenu() {}, fitSessionModelMenu() { context.fitComposerMenu(); },
    focusSessionModelMenuOption() {},
    renderModelMenu() {
      menu.replaceChildren(...Array.from(context.models, model => element("button", "", model.model)));
    },
    renderSessionModelMenu() { context.renderModelMenu(); },
  });
  vm.runInContext(sourceSection("async function loadModels("), context);
  vm.runInContext(sourceSection("  modelBtn.onclick = async () => {", "  modelMenu.onkeydown ="), context);
  return { context, reads, cacheWrites, menu, trigger, catalog, settle: () => new Promise(resolve => setImmediate(resolve)) };
}


function claudeAliasModelMenuHarness() {
  class MenuNode {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.text = text;
      this.children = []; this.dataset = {}; this.attributes = {}; this.hidden = false; this.scrollTop = 0;
    }
    get textContent() { return this.text + this.children.map(node => node.textContent).join(""); }
    append(...nodes) { this.children.push(...nodes); }
    prepend(...nodes) { this.children.unshift(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(name, value) { this.attributes[name] = value; }
    contains(value) { return !!value && (this === value || this.children.some(node => node.contains(value))); }
    querySelectorAll(selector) {
      const match = (node, rawPart) => {
        const part = rawPart.trim();
        if (part.startsWith("#")) return node.id === part.slice(1);
        const tagMatch = part.match(/^([a-z][a-z0-9-]*)/i);
        if (tagMatch && node.tag !== tagMatch[1].toLowerCase()) return false;
        const classes = part.match(/\.[a-z0-9_-]+/gi) || [];
        const nodeClasses = String(node.className || "").split(/\s+/);
        return classes.every(cls => nodeClasses.includes(cls.slice(1)));
      };
      const parts = selector.split(",");
      return this.children.flatMap(node => [
        ...(parts.some(part => match(node, part)) ? [node] : []),
        ...node.querySelectorAll(selector),
      ]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { context.document.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  }
  const menu = new MenuNode("div"), prompt = new MenuNode("input"), trigger = new MenuNode("button");
  trigger.searchMode = "auto";
  const context = vm.createContext({ nativeConnectionVersion: 1,
    models: [
      { model: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })) },
      { model: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5",
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
      { model: "legacy-haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku 4.5",
        supportedReasoningEfforts: [] },
    ],
    selectedId: "claude-00000000-0000-4000-8000-000000000001", creating: false,
    thread: { backend: "claude", model: "claude-opus-5-5", reasoningEffort: "max" },
    selectedModel: "", selectedEffort: "", modelQuery: "",
    draftKey: () => context.selectedId, rememberDraft() {},
    modelDefaults: { model: "opus", reasoningEffort: "high" },
    document: { activeElement: prompt }, newChatModels: new Map(),
    session: { device: { id: "model-device" } }, privateInputScope: () => "model-device",
    localStorage: { getItem: () => "", setItem() {} },
    currentThreadDisplay: () => context.thread,
    effortLabels: { low: "轻度", medium: "中", high: "高", xhigh: "极高", max: "Max" },
    element: (tag, className, text) => new MenuNode(tag, className, text),
    button: (text, _label, action, className) => Object.assign(new MenuNode("button", className, text), { onclick: action }),
    $: (selector, root) => root ? root.querySelector(selector)
      : selector === "#model-settings" ? menu : selector === "#prompt" ? prompt
        : selector === "#model-button" ? trigger : menu.querySelector(selector),
    updateComposer() {}, fitComposerMenu() {}, closeComposerMenus() { menu.hidden = true; },
  });
  installUnifiedModelMenuHarness(context, vm);
  const choices = group => (menu.querySelector(`.${group}`)?.children || []).filter(node => node.tag === "button");
  return { context, menu, trigger, choices };
}


test("模型搜索共用三档策略，隐藏模型与思考深度不计数且关闭后重新判断", () => {
  const h = claudeAliasModelMenuHarness(), c = h.context;
  const entries = Array.from({ length: 10 }, (_, index) => ({
    model: `model-${index}`, displayName: `模型 ${index}`,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map(reasoningEffort => ({ reasoningEffort })),
    hiddenByInstance: index >= 8
  }));
  c.models = entries;
  c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null, "只计算八个可见模型，不加隐藏模型或思考深度");
  c.models[8].hiddenByInstance = false;
  c.renderModelMenu();
  assert.ok(h.menu.querySelector(".model-search"));
  c.modelQuery = "model-0"; c.renderModelMenu();
  assert.ok(h.menu.querySelector(".model-search"), "过滤后仍保留搜索");
  c.models = entries.slice(0, 1);
  c.modelQuery = ""; c.renderModelMenu();
  assert.ok(h.menu.querySelector(".model-search"), "同次展开清空查询及缩小目录均不隐藏");
  c.closeModelMenu(); h.menu.hidden = false; c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null);
  h.trigger.searchMode = "on"; c.models = []; c.renderModelMenu();
  assert.ok(h.menu.querySelector(".model-search"));
  h.trigger.searchMode = "off"; c.modelQuery = "不能隐藏残留的筛选"; c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null);
  assert.equal(c.modelQuery, "");
});


function codexDefaultModelHarness(disk = storage()) {
  const h = claudeAliasModelMenuHarness(), { context } = h;
  Object.assign(context, {
    creating: true, selectedId: null, thread: null, creationBackend: "codex",
    creationInstanceId: "codex:local", selectedModel: "", selectedEffort: "",
    isClaude: () => false, activeInstanceId: () => "codex:local",
    session: { device: { id: "codex-default-device", createdAtMs: 1 }, capabilities: {} },
    privateInputScope: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    localStorage: disk, newChatModels: new Map(),
    modelDefaults: { model: "gpt-fixture", reasoningEffort: "xhigh" },
    models: [{ model: "gpt-fixture", defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })) }],
  });
  return { ...h, disk };
}


function claudeNewChatPreferenceHarness(disk = storage(), instanceId = "claude:wsl:wsl-elves-us") {
  const h = claudeAliasModelMenuHarness(), c = h.context;
  Object.assign(c, {
    creating: true, selectedId: null, thread: null, creationBackend: "claude",
    creationInstanceId: instanceId, selectedModel: "", selectedEffort: "",
    isClaude: () => c.creationBackend === "claude", activeBackend: () => c.creationBackend,
    activeInstanceId: () => c.creationInstanceId,
    session: { device: { id: "claude-preferences-device", createdAtMs: 1 }, capabilities: {} },
    privateInputScope: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    localStorage: disk, newChatModels: new Map(),
    modelDefaults: { model: "gpt-6.1-sol", reasoningEffort: "high" },
    models: [
      { model: "gpt-6.1-sol", defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high", "max"].map(reasoningEffort => ({ reasoningEffort })) },
      { model: "haiku", resolvedModel: "haiku-5.5", defaultReasoningEffort: "low",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    ],
  });
  const scope = c.privateInputScope(c.session);
  c.instancePermissionCatalogs.set(instanceId, { scope, defaultMode: "acceptEdits",
    modes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"], loadedAt: Date.now() });
  return { ...h, disk };
}


test("Claude 新建记住模型和思考深度，重复新建及刷新后继续使用 Max", () => {
  const h = claudeNewChatPreferenceHarness(), c = h.context;
  c.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:max").onclick();
  c.selectedModel = c.selectedEffort = "";
  assert.equal(c.currentModelId(), "gpt-6.1-sol");
  assert.equal(c.currentEffort(), "max");
  const reopened = claudeNewChatPreferenceHarness(h.disk);
  assert.equal(reopened.context.currentModelId(), "gpt-6.1-sol");
  assert.equal(reopened.context.currentEffort(), "max");
});


test("Claude 模型、权限和等级按实例共享，Codex 偏好不串用", () => {
  const a = claudeNewChatPreferenceHarness(), bId = "claude:wsl:other-fixture";
  a.context.rememberNewChatSettings({ model: "gpt-6.1-sol", reasoningEffort: "max", permissionMode: "plan" });
  const b = claudeNewChatPreferenceHarness(a.disk, bId);
  assert.equal(b.context.currentEffort(), "high");
  assert.equal(b.context.newClaudePermissionMode(), "");
  b.context.rememberNewChatSettings({ model: "haiku", reasoningEffort: "low", permissionMode: "acceptEdits" });
  const reopened = claudeNewChatPreferenceHarness(a.disk);
  assert.equal(reopened.context.currentEffort(), "max");
  assert.equal(reopened.context.newClaudePermissionMode(), "plan");
  const codex = codexDefaultModelHarness(a.disk);
  codex.context.session = a.context.session;
  assert.equal(codex.context.rememberedNewChatModel(), null);
  assert.equal(codex.context.rememberedNewChatSettings().permissionMode, undefined);
  reopened.context.session.device.createdAtMs = 2;
  assert.equal(reopened.context.rememberedNewChatModel().model, "gpt-6.1-sol");
  assert.equal(reopened.context.newClaudePermissionMode(), "");
});


test("Claude 已有会话修改模型和等级不覆盖新建偏好，原生模型目录更新后校验旧选择", () => {
  const h = claudeNewChatPreferenceHarness(), c = h.context;
  c.rememberNewChatSettings({ model: "gpt-6.1-sol", reasoningEffort: "max", permissionMode: "plan" });
  c.creating = false; c.selectedId = "claude-existing";
  c.thread = { model: "gpt-6.1-sol", reasoningEffort: "high" };
  c.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:low").onclick();
  assert.equal(c.currentEffort(), "low");
  assert.equal(claudeNewChatPreferenceHarness(h.disk).context.currentEffort(), "max");
  c.creating = true; c.selectedId = null; c.selectedModel = c.selectedEffort = "";
  c.models[0].supportedReasoningEfforts = [{ reasoningEffort: "low" }];
  c.models[0].defaultReasoningEffort = "low";
  assert.equal(c.currentEffort(), "low", "已失效的 Max 及原生旧默认 High 均不能继续发送");
  c.models.shift(); c.modelDefaults = { model: "haiku", reasoningEffort: "low" };
  assert.equal(c.currentModelId(), "haiku");
  assert.equal(c.currentEffort(), "low");
});


test("Claude 兼容旧模型记录和完整模型 ID，权限恢复按 CLI 模式及 manual 别名校验", () => {
  const h = claudeNewChatPreferenceHarness(), c = h.context, scope = c.newChatPreferenceScope();
  h.disk.setItem(`elves-new-chat-model:${scope}`, "haiku-5.5");
  assert.equal(c.rememberedNewChatModel(), c.models[1]);
  c.rememberNewChatSettings({ model: "haiku-5.5", reasoningEffort: "low", permissionMode: "default" });
  const reopened = claudeNewChatPreferenceHarness(h.disk), next = reopened.context;
  assert.equal(next.rememberedNewChatModel(), next.models[1]);
  assert.equal(next.currentEffort(), "low");
  const catalog = next.instancePermissionCatalogs.get(next.activeInstanceId());
  catalog.modes = ["manual", "acceptEdits"];
  assert.equal(next.newClaudePermissionMode(), "manual");
  next.rememberNewChatSettings({ permissionMode: "bypassPermissions" });
  assert.equal(next.newClaudePermissionMode(), "", "CLI 未开放绕过时沿用实例默认，不恢复旧绕过选择");
  next.rememberNewChatSettings({ permissionMode: "dontAsk" });
  assert.equal(next.newClaudePermissionMode(), "", "旧兼容模式不作为新的自动权限覆盖");
});


test("Claude 权限按钮恢复新建记忆，已有会话切换权限不覆盖该偏好", async () => {
  const disk = storage();
  function open() {
    const h = composerPermissionHarness({ creating: true, backend: "claude" }), c = h.context;
    Object.assign(c, { localStorage: disk, newChatModels: new Map(), selectedId: null, thread: null });
    installUnifiedModelMenuHarness(c, nodeVm);
    c.instancePermissionCatalogs.get(c.activeInstanceId()).defaultMode = "acceptEdits";
    return h;
  }
  const first = open(), c = first.context;
  c.updateComposerPermissions();
  assert.equal(first.button.value, "acceptEdits");
  first.button.value = "plan";
  await c.changeComposerPermissions();
  c.draftPermissionChoices.clear();
  c.updateComposerPermissions();
  assert.equal(first.button.value, "plan");
  const reopened = open(), next = reopened.context;
  next.updateComposerPermissions();
  assert.equal(reopened.button.value, "plan");
  assert.equal(next.instancePermissionCatalogs.get(next.activeInstanceId()).defaultMode, "acceptEdits");
  assert.equal(reopened.requests.length, 0, "恢复选择不写入实例全局权限");
  next.creating = false; next.selectedId = "claude-existing";
  next.thread = { id: "claude-existing", nativeSettings: { permissionMode: "acceptEdits" } };
  next.updateComposerPermissions();
  assert.equal(reopened.button.value, "acceptEdits", "已有会话使用自身实际权限");
  reopened.button.value = "default";
  await next.changeComposerPermissions();
  const later = open();
  later.context.updateComposerPermissions();
  assert.equal(later.button.value, "plan", "已有会话的权限选择不能覆盖新建默认值");
});


test("Codex 新建按模型记住思考深度，刷新和再次新建不恢复全局 xhigh", () => {
  const h = codexDefaultModelHarness();
  h.context.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  h.context.selectedModel = h.context.selectedEffort = "";
  assert.equal(h.context.currentModelId(), "gpt-fixture");
  assert.equal(h.context.currentEffort(), "high");
  const reopened = codexDefaultModelHarness(h.disk);
  assert.equal(reopened.context.currentEffort(), "high");
  reopened.context.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "low" });
  assert.equal(codexDefaultModelHarness(h.disk).context.currentEffort(), "low",
    "未选择权限的空字段不能使第二次刷新时的模型深度记忆失效");
  reopened.context.models[0].supportedReasoningEfforts = [{ reasoningEffort: "medium" }];
  reopened.context.models[0].defaultReasoningEffort = "medium";
  // 目录能力变化后不复用已失效的记忆等级，即使全局配置还保存着 xhigh。
  reopened.context.session.capabilities.codexSessionDefaults = true;
  reopened.context.creationProject = ""; reopened.context.selectionVersion = 1;
  reopened.context.codexCreationDefaultsState = { key: reopened.context.codexCreationDefaultsKey(),
    value: { model: "gpt-fixture", reasoningEffort: "medium" } };
  assert.equal(reopened.context.currentEffort(), "medium");
});


test("Codex 新建偏好在同一服务共享，旧模型记录可迁移，已有会话保持自己的模型和深度", () => {
  const h = codexDefaultModelHarness();
  const scope = h.context.newChatPreferenceScope();
  h.disk.setItem(`elves-new-chat-model:${scope}`, "gpt-fixture");
  assert.equal(h.context.rememberedNewChatModel(), h.context.models[0]);
  h.context.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "low", permissionMode: "full-access" });
  h.context.creating = false; h.context.selectedId = "existing";
  h.context.thread = { id: "existing", model: "existing-model", reasoningEffort: "max" };
  assert.equal(h.context.currentModelId(), "existing-model");
  assert.equal(h.context.currentEffort(), "max");
  h.context.creating = true; h.context.selectedId = null;
  h.context.session.device.createdAtMs = 2;
  assert.equal(h.context.rememberedNewChatModel().model, "gpt-fixture");
  assert.equal(h.context.rememberedNewChatSettings().permissionMode, "full-access");
});


test("Codex 切换模型保留仍受支持的深度，目标模型不支持时才使用其默认值", () => {
  const h = codexDefaultModelHarness(), c = h.context;
  c.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "high" });
  c.models.push(
    { model: "gpt-second", defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
    { model: "gpt-small", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
  );
  c.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:gpt-second").onclick();
  assert.equal(c.currentEffort(), "high");
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:gpt-small").onclick();
  assert.equal(c.currentEffort(), "low");
  c.selectedModel = c.selectedEffort = "";
  assert.equal(c.currentModelId(), "gpt-small");
  assert.equal(c.currentEffort(), "low");
});


test("Codex 新建权限优先显式草稿和有效记忆，再采用独立服务默认，管理员禁用后不会沿用旧权限", async () => {
  const h = composerPermissionHarness({ creating: true }), c = h.context;
  Object.assign(c, {
    newChatModels: new Map(), localStorage: storage(), creationProject: "project-a", selectionVersion: 1,
    selectedModel: "", selectedEffort: "", models: [], modelDefaults: {},
  });
  installUnifiedModelMenuHarness(c, nodeVm);
  c.session.capabilities.codexSessionDefaults = true;
  c.codexCreationDefaultsState = { key: c.codexCreationDefaultsKey(), value: {
    model: "gpt-fixture", reasoningEffort: "medium", permissionMode: "full-access",
    permissionModes: ["auto", "guardian-approvals", "full-access", "configured"]
  } };
  c.updateComposerPermissions();
  assert.equal(h.button.value, "full-access", "未选择时应显示 App 权限，不能固定为自定义");
  h.button.value = "guardian-approvals";
  await c.changeComposerPermissions();
  c.draftPermissionChoices.clear();
  c.updateComposerPermissions();
  assert.equal(h.button.value, "guardian-approvals");
  c.codexCreationDefaultsState.value.permissionModes = ["auto", "configured"];
  c.codexCreationDefaultsState.value.permissionMode = "auto";
  c.updateComposerPermissions();
  assert.equal(h.button.value, "auto");
  assert.equal(h.requests.length, 0);
});


test("Codex 默认设置的迟到响应不能覆盖后来选择的项目或授权", async () => {
  const h = codexDefaultModelHarness(), c = h.context, reads = [];
  Object.assign(c, { creationProject: "project-a", selectionVersion: 1, codexCreationDefaultsState: null,
    connected: true, notice() {}, api: async (_path, payload) => {
      const pending = deferred(); reads.push({ payload, ...pending }); return pending.promise;
    } });
  c.session.capabilities.codexSessionDefaults = true;
  const first = c.loadCodexCreationDefaults();
  c.creationProject = "project-b"; ++c.selectionVersion;
  const second = c.loadCodexCreationDefaults();
  const reply = model => ({ ok: true, model, reasoningEffort: "medium",
    permissionMode: "auto", permissionModes: ["auto", "configured"] });
  reads[1].resolve(reply("project-b-model"));
  await second;
  reads[0].resolve(reply("project-a-model"));
  assert.equal(await first, null);
  assert.equal(c.codexCreationDefaults().model, "project-b-model");
  assert.equal(c.currentModelId(), "project-b-model");
});


test("队列编辑中选择模型和深度仅更新后续选择，不改写队列消息", () => {
  const h = claudeAliasModelMenuHarness();
  h.context.editingQueuedMessage = { state: "editing" };
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.selectedModel, "sonnet");
  assert.equal(h.context.selectedEffort, "medium");
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  assert.equal(h.context.selectedEffort, "high");
  assert.deepEqual(Object.keys(h.context.editingQueuedMessage), ["state"]);
});


test("Claude 完整模型 ID 匹配原生别名，重选和切换模型保留受支持的思考深度", () => {
  const h = claudeAliasModelMenuHarness();
  h.context.renderModelMenu();
  assert.equal(h.context.currentModel(), h.context.models[0]);
  assert.equal(h.context.currentEffort(), "max");
  assert.deepEqual(h.choices("model-options").filter(node => node.attributes["aria-checked"] === "true")
    .map(node => node.dataset.choiceKey), ["model:opus"]);
  assert.deepEqual(h.choices("effort-options").map(node => node.dataset.choiceKey),
    ["effort:low", "effort:medium", "effort:high", "effort:xhigh", "effort:max"]);
  assert.equal(h.menu.textContent.includes("原生模型列表暂未提供"), false);
  h.choices("model-options")[0].onclick();
  assert.equal(h.context.selectedModel, "");
  assert.equal(h.context.currentEffort(), "max");
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  assert.equal(h.context.selectedEffort, "high");
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.selectedModel, "sonnet");
  assert.equal(h.context.selectedEffort, "high", "目标模型支持当前深度时，切换不能重置为中");
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:opus").onclick();
  assert.equal(h.context.currentEffort(), "high", "切回原模型也应沿用当前深度");
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:max").onclick();
  h.context.models[1].supportedReasoningEfforts.push({ reasoningEffort: "max" });
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.currentEffort(), "max", "目标模型报告支持 Max 时，切换必须保留 Max");
});


test("Claude 模型确认期间展示待切换选择，拒绝后恢复原模型并保留后来选择", () => {
  const h = claudeAliasModelMenuHarness();
  h.context.thread.model = "sonnet";
  h.context.thread.nativeSettings = { changes: { model: {
    id: "switch", requested: "opus", previous: "sonnet", state: "confirmation"
  } } };
  assert.equal(h.context.currentModelId(), "opus");
  assert.equal(h.context.claudePendingSetting("model").state, "confirmation");
  h.context.thread.nativeSettings.changes.model.state = "rejected";
  assert.equal(h.context.currentModelId(), "sonnet");
  h.context.selectedModel = "legacy-haiku";
  h.context.thread.nativeSettings.changes.model.state = "applied";
  h.context.thread.model = "opus";
  assert.equal(h.context.currentModelId(), "legacy-haiku", "迟到的原生结果不能覆盖新草稿选择");
});


test("Claude 发送回执释放已提交的模型草稿，迟到回执不清除后来选择", () => {
  const h = claudeAliasModelMenuHarness(), c = h.context;
  const payload = { threadId: c.selectedId, model: "opus", prompt: "原消息" };
  Object.assign(c, {
    submittedDrafts: new WeakMap(), failedInputRecoveries: new Map(), recoveryScope: "",
    persistSmallInputRecoveries() {}, composerAttachmentsLoading: () => false,
    matchingDraft: () => false, storedDraft: () => null, snapshotDraft: () => ({}),
    selectedModel: "opus", selectedEffort: "max", modelChoiceVersion: 3,
  });
  c.submittedDrafts.set(payload, { modelChoice: { version: 3, model: "opus", effort: "max" } });
  vm.runInContext(sourceSection("function clearSu"), c);
  c.clearSubmittedDraft(payload, true);
  assert.equal(c.selectedModel, "");
  assert.equal(c.selectedEffort, "");
  c.selectedModel = "opus"; c.selectedEffort = "high"; c.modelChoiceVersion = 4;
  c.clearSubmittedDraft(payload, true);
  assert.equal(c.selectedModel, "opus");
  assert.equal(c.selectedEffort, "high", "即使重新选择相同模型，旧回执也不能清掉新等级");
});


test("新建会话发送成功后，显式权限草稿和图片不会阻止编辑框清空", () => {
  const key = "$new:project", prompt = { value: "原消息" };
  const image = { kind: "inline", name: "附件.png", mime: "image/png",
    dataUrl: "data:image/png;base64,AA==", size: 2, width: 10, height: 10 };
  let cleared = 0;
  const draftPermissionChoices = new Map([[key, "guardian-approvals"]]);
  const drafts = new Map([[key, prompt.value]]), attachments = new Map([[key, [image]]]);
  const context = vm.createContext({
    nativeConnectionVersion: 1, session: { device: { id: "device-a", createdAtMs: 1 } },
    selectedId: null, creating: true, creationProject: "project", creationBackend: "codex", creationInstanceId: "codex:local",
    selectedSkills: [], selectedGoal: null, selectedModel: "", selectedEffort: "", modelChoiceVersion: 1,
    draftPermissionChoices, drafts, skillDrafts: new Map(), attachmentDrafts: attachments, goalDrafts: new Map(),
    failedInputRecoveries: new Map(), submittedDrafts: new WeakMap(), recoveryScope: "scope",
    persistSmallInputRecoveries() {}, composerAttachmentsLoading: () => false,
    composerPrompt: text => String(text).trim(), sameSkills: (left, right) =>
      JSON.stringify(left.map(skill => `${skill.name || ""}\0${skill.path || ""}`))
        === JSON.stringify(right.map(skill => `${skill.name || ""}\0${skill.path || ""}`)),
    newDraftKey: project => `$new:${project || ""}`,
    storedDraft: draftKey => ({ text: drafts.get(draftKey) || "", skills: [], attachments: attachments.get(draftKey) || [],
      goalMode: null, ...(draftPermissionChoices.has(draftKey)
        ? { permissionMode: draftPermissionChoices.get(draftKey) } : {}) }),
    snapshotDraft: () => ({ text: prompt.value, skills: [], attachments: attachments.get(key) || [], goalMode: null,
      ...(draftPermissionChoices.has(key) ? { permissionMode: draftPermissionChoices.get(key) } : {}) }),
    deleteDraft: draftKey => {
      drafts.delete(draftKey); attachments.delete(draftKey); draftPermissionChoices.delete(draftKey);
    },
    $: () => prompt, isClaude: () => false,
    clearComposerAttachments: () => { ++cleared; attachments.delete(key); },
    renderSelectedSkills() {}, recoveryStore: { remove() {} }, notice() {},
  });
  const payload = { projectId: "project", backend: "codex", instanceId: "codex:local",
    prompt: prompt.value, permissionMode: "guardian-approvals",
    images: [{ name: image.name, mime: image.mime, dataUrl: image.dataUrl, size: image.size }] };
  context.submittedDrafts.set(payload, { text: prompt.value, skills: [], attachments: [image],
    goalMode: null, permissionMode: "guardian-approvals" });
  context.payload = payload;
  vm.runInContext((sourceSection("function mat") + "\n" + sourceSection("function clearSu")), context);
  context.clearSubmittedDraft(payload, true);
  assert.equal(prompt.value, "", "清理草稿前删除权限选择不能阻止编辑框清空");
  assert.equal(cleared, 1);
  assert.equal(context.draftPermissionChoices.has(key), false);
});


test("SessionSendController 快/慢回执清理显式权限与撤回定时草稿时先固定编辑框快照并可靠清空", () => {
  const createHarness = ({ key, initialText, permissionMode = "", scheduledMessage = null, backend = "antigravity" }) => {
    const prompt = { value: initialText, editHistory: { reset() {} } };
    const drafts = new Map([[key, initialText]]);
    const draftPermissionChoices = new Map(permissionMode ? [[key, permissionMode]] : []);
    const scheduledMessageDrafts = new Map(scheduledMessage ? [[key, scheduledMessage]] : []);
    const submittedDrafts = new WeakMap();
    const state = {
      selectedSkills: [],
      quotedReferences: [],
      selectedGoal: null,
      selectedScheduledAt: null,
      selectedModel: "",
      selectedEffort: "",
      modelChoiceVersion: 1
    };
    let clearedAttachments = 0;
    let resetCalls = 0;
    let submittedClearedCalls = 0;
    let activeKey = key;
    const snapshot = () => ({
      text: prompt.value,
      skills: [],
      attachments: [],
      quotes: [],
      goalMode: state.selectedGoal,
      scheduledAtMs: state.selectedScheduledAt,
      ...(scheduledMessageDrafts.has(activeKey) ? { scheduledMessage: { ...scheduledMessageDrafts.get(activeKey) } } : {}),
      ...(draftPermissionChoices.has(activeKey) ? { permissionMode: draftPermissionChoices.get(activeKey) } : {})
    });
    const stored = k => ({
      text: drafts.get(k) || "",
      skills: [],
      attachments: [],
      quotes: [],
      goalMode: null,
      scheduledAtMs: null,
      ...(scheduledMessageDrafts.has(k) ? { scheduledMessage: { ...scheduledMessageDrafts.get(k) } } : {}),
      ...(draftPermissionChoices.has(k) ? { permissionMode: draftPermissionChoices.get(k) } : {})
    });
    const deleteDraft = k => {
      drafts.delete(k);
      draftPermissionChoices.delete(k);
      scheduledMessageDrafts.delete(k);
    };
    const context = vm.createContext({
      session: { device: { id: "device-a", createdAtMs: 1 } },
      state,
      prompt,
      drafts,
      draftPermissionChoices,
      scheduledMessageDrafts,
      failedInputRecoveries: new Map(),
      submittedDrafts,
      recoveryScope: "scope",
      awaitingDraftRestore: false,
      lastBoundDraftKey: key,
      attachments: { isLoading: () => false, clear: () => { clearedAttachments += 1; } },
      isDisposed: () => false,
      currentKey: () => activeKey,
      currentScope: () => "scope",
      activePaneBackend: () => backend,
      shouldResetComposerModelChoice: () => false,
      newDraftKey: (projectId, b, instanceId) =>
        instanceId && instanceId !== "codex:local" ? `$new:instance:${instanceId}:${projectId || ""}` : `$new:${projectId || ""}`,
      draftSnapshot: snapshot,
      snapshotDraft: snapshot,
      storedDraft: stored,
      deleteDraft,
      cancelPromptOptimizationForScope() {},
      promptOptimizationScopeKey: (s, k) => `${s}:${k}`,
      recoveryStore: { remove: async () => {} },
      persistSmallInputRecoveries() {},
      composerPrompt: text => String(text).trim(),
      sameSkills: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      isCommandSkillPath: () => false,
      serializeQuotesPayload: list => list || [],
      writePromptContent: (el, text) => { el.value = String(text ?? ""); },
      onInputReset: () => { resetCalls += 1; },
      onSubmittedCleared: () => { submittedClearedCalls += 1; },
      resizeEditorInput() {},
      updateComposer() {},
      isClaude: () => backend === "claude",
      isAntigravity: () => backend === "antigravity",
      privateInputScope: () => "scope",
      readMainComposerState: () => state,
      getMainPaneAttachments: () => ({ isLoading: () => false, clear: () => { clearedAttachments += 1; } }),
      getMainPaneRef: () => prompt,
      getMainPaneComposer: () => ({
        clearSubmittedInput: (payload, options) => context.clearSessionSubmittedInput(payload, options)
      }),
      getConversationPanesForThread: () => []
    });
    const code = [
      sourceSection("function matchingDraft("),
      sourceSection("function clearSessionSubmittedInput(", "function currentPendingReceipt("),
      sourceSection("function clearSubmittedDraft(")
    ].join("\n");
    vm.runInContext(code, context);
    return {
      context,
      prompt,
      drafts,
      draftPermissionChoices,
      scheduledMessageDrafts,
      submittedDrafts,
      setActiveKey: next => { activeKey = next; },
      stats: () => ({ clearedAttachments, resetCalls, submittedClearedCalls })
    };
  };

  // 1) 快回执（persistDelete: true）：新建 Antigravity 会话带显式无限制权限与尾换行，发送成功后必须清空编辑框
  const fastNewKey = "$new:instance:antigravity:wsl:cc-us:proj-1";
  const fastNew = createHarness({
    key: fastNewKey,
    initialText: "今天调整过claude的图标\n",
    permissionMode: "bypassPermissions",
    backend: "antigravity"
  });
  const fastNewPayload = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "今天调整过claude的图标",
    permissionMode: "bypassPermissions"
  };
  fastNew.submittedDrafts.set(fastNewPayload, {
    text: "今天调整过claude的图标\n",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions"
  });
  fastNew.context.clearSessionSubmittedInput(fastNewPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(fastNew.prompt.value, "", "快回执删除显式权限草稿后仍必须清空编辑框内容");
  assert.equal(fastNew.drafts.has(fastNewKey), false);
  assert.equal(fastNew.draftPermissionChoices.has(fastNewKey), false);
  assert.equal(fastNew.stats().submittedClearedCalls, 1);

  // 2) 慢回执（draft-restore::clearSubmittedDraft -> composer.clearSubmittedInput）：同样必须穿透清空编辑框
  const slowNew = createHarness({
    key: fastNewKey,
    initialText: "慢回执新建显式权限消息",
    permissionMode: "bypassPermissions",
    backend: "antigravity"
  });
  const slowNewPayload = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "慢回执新建显式权限消息",
    permissionMode: "bypassPermissions"
  };
  slowNew.submittedDrafts.set(slowNewPayload, {
    text: "慢回执新建显式权限消息",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions"
  });
  slowNew.context.clearSubmittedDraft(slowNewPayload, true);
  assert.equal(slowNew.prompt.value, "", "慢回执经 composer.clearSubmittedInput 也必须清空显式权限新建编辑框");
  assert.equal(slowNew.draftPermissionChoices.has(fastNewKey), false);

  // 3) 快回执重发撤回的定时消息：deleteDraft 会删 scheduledMessageDrafts，也必须先固定快照并清空编辑框
  const schedKey = "thread-sched-1";
  const sched = createHarness({
    key: schedKey,
    initialText: "撤回后重发的定时消息",
    scheduledMessage: { withdrawalId: "w-1", permissionMode: "auto" },
    backend: "codex"
  });
  const schedPayload = { threadId: schedKey, prompt: "撤回后重发的定时消息" };
  sched.submittedDrafts.set(schedPayload, {
    text: "撤回后重发的定时消息",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    scheduledMessage: { withdrawalId: "w-1", permissionMode: "auto" }
  });
  sched.context.clearSessionSubmittedInput(schedPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(sched.prompt.value, "", "重发撤回的定时消息成功后必须清空编辑框");
  assert.equal(sched.scheduledMessageDrafts.has(schedKey), false);

  // 4) 发后保护：发送后用户又改了权限或改了正文时，不得误清编辑框
  const edited = createHarness({
    key: fastNewKey,
    initialText: "已发送后又改了的新内容",
    permissionMode: "bypassPermissions",
    backend: "antigravity"
  });
  edited.submittedDrafts.set(fastNewPayload, {
    text: "今天调整过claude的图标\n",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions"
  });
  edited.context.clearSessionSubmittedInput(fastNewPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(edited.prompt.value, "已发送后又改了的新内容", "发送后用户修改了正文时必须保留新编辑");
});


test("Claude 模型匹配优先精确值，未知或未报告等级不猜测，Codex 不扩展别名规则", () => {
  const h = claudeAliasModelMenuHarness();
  h.context.models.push({ model: "claude-opus-5-5", supportedReasoningEfforts: [{ reasoningEffort: "low" }] });
  assert.equal(h.context.currentModel(), h.context.models[3]);
  h.context.renderModelMenu();
  assert.deepEqual(h.choices("effort-options").map(node => node.dataset.choiceKey), ["effort:low"]);
  h.context.models.pop();
  h.context.thread.model = "claude-opus-unreported";
  h.context.renderModelMenu();
  assert.equal(h.context.currentModel(), null);
  assert.ok(h.menu.textContent.includes("原生模型列表暂未提供"));
  assert.equal(h.choices("effort-options").length, 0);
  h.context.thread.model = "claude-haiku-4-5";
  h.context.renderModelMenu();
  assert.equal(h.choices("effort-options").length, 0);
  h.context.thread = { backend: "codex", model: "claude-opus-5-5" };
  assert.equal(h.context.currentModel(), null);
  assert.equal(h.context.modelForId(""), null);
  assert.equal(h.context.modelForId(undefined), null);
});


test("Claude 新建默认等级与记住的完整模型 ID 复用同一别名目录", () => {
  const h = claudeAliasModelMenuHarness();
  Object.assign(h.context, { creating: true, selectedId: null, creationBackend: "claude",
    creationInstanceId: "claude:wsl:fixture", selectedModel: "claude-opus-5-5" });
  h.context.sharedSettingsState.settings.newChat["claude:wsl:fixture"] = { model: "claude-opus-5-5" };
  assert.equal(h.context.rememberedNewChatModel(), h.context.models[0]);
  assert.equal(h.context.currentEffort(), "high");
});


test("历史当前模型不进入共用目录，点击选择器时读取完整模型和思考深度", async () => {
  const h = claudeHistoryModelMenuHarness();
  const history = h.context.loadModels();
  assert.equal(h.reads[0].payload.includeAvailable, false, "单纯显示历史不能触发能力初始化");
  h.reads[0].response.resolve({ data: [h.catalog.data[0]], catalogComplete: false,
    defaultModel: "history-haiku", defaultReasoningEffort: "high" });
  await history;
  assert.equal(h.context.modelsLoadedAt, 0);
  assert.equal(h.context.models.length, 0);
  assert.equal(h.cacheWrites.length, 0, "单个历史模型不能污染实例的共用目录缓存");
  const opened = h.trigger.onclick();
  assert.equal(h.reads.length, 2, "当前模型展示不能阻止显式读取可用选项");
  assert.deepEqual({ ...h.reads[1].payload }, { backend: "claude", instanceId: "claude:wsl:history",
    threadId: h.context.selectedId, forceReload: false, includeAvailable: true });
  assert.ok(h.menu.children.some(node => /正在读取/.test(node.textContent)));
  h.reads[1].response.resolve(h.catalog);
  await opened;
  assert.deepEqual(Array.from(h.context.models, model => model.model), ["history-haiku", "fixture-opus", "fixture-sonnet"]);
  assert.equal(h.context.models[1].supportedReasoningEfforts[0].reasoningEffort, "max");
  assert.deepEqual(h.menu.children.map(node => node.textContent), ["history-haiku", "fixture-opus", "fixture-sonnet"]);
  assert.equal(h.context.thread.model, "history-haiku");
  assert.equal(h.context.selectedModel, "", "读取完整目录不能自行切换历史会话模型");
  assert.equal(h.cacheWrites[0][1], "claude:wsl:history");
});


test("同一实例的新建与多个历史会话共用完整模型缓存，不逐会话请求目录", async () => {
  const h = claudeHistoryModelMenuHarness({ cached: true });
  const key = h.context.modelContextKey();
  await h.trigger.onclick();
  h.context.selectedId = "claude-00000000-0000-4000-8000-000000000002";
  h.context.thread = { ...h.context.thread, id: h.context.selectedId, model: "fixture-opus", reasoningEffort: "max" };
  assert.equal(h.context.modelContextKey(), key);
  await h.context.loadModels();
  h.context.creating = true; h.context.selectedId = null; h.context.thread = null;
  h.context.creationBackend = "claude"; h.context.creationInstanceId = "claude:wsl:history";
  h.context.creationProject = "another-project";
  assert.equal(h.context.modelContextKey(), key);
  await h.context.loadModels();
  assert.equal(h.context.models.length, 3);
  assert.equal(h.reads.length, 0);
  assert.equal(h.context.modelDefaults.reasoningEffort, "", "历史会话的等级不能污染新建默认值");
});


test("点击模型菜单会在进行中的历史读取后补读完整目录，并合并重复选择请求", async () => {
  const h = claudeHistoryModelMenuHarness({ cached: false });
  const history = h.context.loadModels();
  const opened = h.trigger.onclick();
  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].payload.includeAvailable, false);
  h.reads[0].response.resolve({ data: [h.catalog.data[0]], catalogComplete: false });
  await history; await h.settle();
  assert.equal(h.reads.length, 2);
  assert.equal(h.reads[1].payload.includeAvailable, true);
  const repeated = h.context.loadModels(false, { includeAvailable: true });
  assert.equal(h.reads.length, 2);
  h.reads[1].response.resolve(h.catalog);
  await Promise.all([opened, repeated]);
  assert.equal(h.context.models.length, 3);
});


test("历史模型读取期间切换会话后，旧菜单不能替新实例发起能力探测", async () => {
  const h = claudeHistoryModelMenuHarness({ cached: false });
  const history = h.context.loadModels(), opened = h.trigger.onclick();
  h.context.selectedId = "claude-00000000-0000-4000-8000-000000000002";
  h.context.thread = { ...h.context.thread, id: h.context.selectedId, instanceId: "claude:wsl:other" };
  h.context.appearance.sessionInstances["claude:wsl:other"] = true;
  h.context.models = [{ model: "other-instance-model" }];
  h.reads[0].response.resolve({ data: [h.catalog.data[0]] });
  await Promise.all([history, opened]);
  assert.equal(h.reads.length, 1);
  assert.equal(h.context.models[0].model, "other-instance-model");
});


test("历史模型目录读取失败时显示错误并保留旧目录，重新打开可重试", async () => {
  const h = claudeHistoryModelMenuHarness({ cached: true, stale: true });
  const opened = h.trigger.onclick();
  h.reads[0].response.reject(new Error("模拟原生模型目录读取失败"));
  await opened;
  assert.ok(h.menu.children.some(node => /模拟原生模型目录读取失败/.test(node.textContent)));
  assert.equal(h.context.models[0].model, "history-haiku");
  assert.equal(h.context.modelLoadError, "模拟原生模型目录读取失败");
  await h.trigger.onclick();
  const retried = h.trigger.onclick();
  assert.equal(h.reads.length, 2);
  h.reads[1].response.resolve(h.catalog);
  await retried;
  assert.equal(h.context.models.length, 3);
  assert.equal(h.context.modelLoadError, "");
  assert.ok(h.menu.children.every(node => !node.className.includes("error-text")));
});


test("服务部分侧栏保留旧会话展示，完整目录及其他后端不合并旧记录", () => {
  const previous = { nativeBridge: "harness", recent: [{ id: "old" }, { id: "known", title: "旧名" },
    { id: "loose", projectId: "workspace-old" }],
    pinnedThreads: [{ id: "unpin" }, { id: "old-pin" }],
    projects: [{ id: "p", threads: [{ id: "old" }, { id: "known", title: "旧名" }] },
      { id: "workspace-old", synthetic: true, threads: [{ id: "loose", projectId: "workspace-old" }] }] };
  const current = { nativeBridge: "harness", complete: false,
    recent: [{ id: "known", title: "新名" }, { id: "unpin", pinned: false }], pinnedThreads: [],
    projects: [{ id: "p", threads: [{ id: "known", title: "新名" }] }] };
  const context = {};
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext((sourceSection("function mergeIn", "function set") + "\n" + sourceSection("function clientUnreadBad", "async function l") + "\n" + sourceSection("function clientUnreadThr", "function sid")), context);
  const merged = context.mergeIncompleteSidebar(previous, current);
  assert.deepEqual(Array.from(merged.recent, row => row.id), ["known", "unpin", "old", "loose"]);
  assert.equal(merged.recent[0].title, "新名");
  assert.equal(merged.recent[3].projectId, null);
  assert.deepEqual(Array.from(merged.pinnedThreads, row => row.id), ["old-pin"]);
  assert.deepEqual(Array.from(merged.projects, project => project.id), ["p"]);
  assert.deepEqual(Array.from(merged.projects[0].threads, row => row.id), ["known", "old"]);
  for (const input of [{ ...current, complete: true }, { ...current, nativeBridge: "cdp" }])
    assert.equal(context.mergeIncompleteSidebar(previous, input), input);
});


test("原生置顶完整时不被部分最近目录恢复，取消的旧会话仍保留在普通列表", () => {
  const previous = { nativeBridge: "harness",
    recent: [{ id: "unpin", projectId: "p", pinned: true }],
    pinnedThreads: [{ id: "unpin", projectId: "p", pinned: true }, { id: "pin-only", pinned: true }],
    projects: [{ id: "p", threads: [{ id: "unpin", projectId: "p", pinned: true }] }] };
  const current = { nativeBridge: "harness", complete: false, pinnedThreadsComplete: true,
    recent: [{ id: "new-pin", pinned: true }], pinnedThreads: [{ id: "new-pin", pinned: true }],
    projects: [{ id: "p", threads: [] }] };
  const context = {};
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext((sourceSection("function mergeIn", "function set") + "\n" + sourceSection("function clientUnreadBad", "async function l") + "\n" + sourceSection("function clientUnreadThr", "function sid")), context);
  const merged = context.mergeIncompleteSidebar(previous, current);
  assert.deepEqual(Array.from(merged.pinnedThreads, row => row.id), ["new-pin"]);
  assert.equal(merged.recent.find(row => row.id === "unpin").pinned, false);
  assert.equal(merged.recent.find(row => row.id === "pin-only").pinned, false);
  assert.equal(merged.projects[0].threads[0].pinned, false);
  assert.equal(new Set(merged.recent.map(row => row.id)).size, merged.recent.length);
  const empty = context.mergeIncompleteSidebar(previous, { ...current, recent: [], pinnedThreads: [] });
  assert.equal(empty.pinnedThreads.length, 0, "原生取消全部置顶后不能复活旧置顶");
});


test("旧服务缓存去除合成项目后仍保留无项目会话及已有项目名称和顺序", () => {
  const context = {};
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function sidebarSnapshot(", "function clearReadViews("), context);
  const snapshot = context.sidebarSnapshot({
    nativeBridge: "harness",
    recent: [{ id: "loose", projectId: "workspace-old", externalWriter: true,
      displayStatus: { state: "occupied", label: "旧占用状态" } }, { id: "assigned", projectId: "saved-z" }],
    pinnedThreads: [{ id: "pinned-loose", projectId: "workspace-old" }],
    projects: [
      { id: "saved-z", name: "已保存项目", threads: [{ id: "assigned", projectId: "saved-z" }] },
      { id: "workspace-old", name: "new-chat", synthetic: true, threads: [{ id: "loose" }] },
      { id: "saved-a", name: "空项目", threads: [] }
    ]
  });
  assert.deepEqual(Array.from(snapshot.projects, project => project.id), ["saved-z", "saved-a"]);
  assert.equal(snapshot.recent[0].projectId, null);
  assert.equal(snapshot.recent[0].externalWriter, undefined);
  assert.equal(snapshot.recent[0].displayStatus, undefined);
  assert.equal(snapshot.recent[1].projectId, "saved-z");
  assert.equal(snapshot.pinnedThreads[0].projectId, null);
  assert.equal(snapshot.projects[0].name, "已保存项目");
});
