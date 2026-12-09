import assert from "node:assert/strict";
import test from "node:test";
import nodeVm from "node:vm";
import { loadHarnessAppSource } from "./harness-source.mjs";

const source = await loadHarnessAppSource();

function makeElement(tag, className = "", text = "") {
  const el = {
    tag,
    className,
    text,
    hidden: false,
    disabled: false,
    attrs: {},
    dataset: {},
    children: [],
    classList: {
      toggle() {},
      contains() { return false; }
    },
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.text = ""; this.children = items; },
    get textContent() {
      return this.text + this.children.map(child => (typeof child === "string" ? child : child?.textContent || "")).join("");
    },
    set textContent(value) {
      this.text = String(value ?? "");
      this.children = [];
    },
    querySelectorAll(selector) {
      const result = [];
      const visit = node => {
        if (!node || typeof node !== "object") return;
        if (selector === "button" && node.tag === "button") result.push(node);
        for (const child of node.children || []) visit(child);
      };
      visit(this);
      return result;
    }
  };
  return el;
}

function makeButton(opts) {
  const btn = makeElement("button", opts.className || "", opts.label || "");
  btn.label = opts.label || "";
  btn.accessibleLabel = opts.accessibleLabel || "";
  btn.disabled = Boolean(opts.disabled);
  btn.onClick = opts.onClick || null;
  btn.click = () => btn.onClick?.();
  return btn;
}

test("[P0-2 & P1-5] 异步问答同版本读取不复活已答问题，快照消失自动清理回执且 404/unknown 支持查回执与人工确认解锁", async () => {
  const threadId = "codex-async-1";
  const q1 = { id: "q-1", method: "remote/requestUserInputAsync", params: { threadId, questions: [{ id: "f1", question: "是否继续？", options: [{ label: "是" }] }] } };
  const q2 = { id: "q-2", method: "remote/requestUserInputAsync", params: { threadId, questions: [{ id: "f2", question: "选择分支", options: [{ label: "main" }] }] } };
  const key1 = JSON.stringify(["dev-1", threadId, "q-1"]);
  const key2 = JSON.stringify(["dev-1", threadId, "q-2"]);
  const blockingStates = new Map();
  const getState = id => {
    let st = blockingStates.get(id);
    if (!st) {
      st = { epoch: "", revision: 0, generation: 0, sourceVersion: 0, requests: null, includesAsyncQuestions: false, retiredEpochs: new Set(), completed: new Set() };
      blockingStates.set(id, st);
    }
    return st;
  };
  const questionReplyReceipts = new Map([
    [key1, { id: "rec-q1", deviceId: "dev-1", threadId, requestId: "q-1", state: "pending" }],
    [key2, { id: "rec-q2", deviceId: "dev-1", threadId, requestId: "q-2", state: "pending" }],
  ]);
  const questionDrafts = new Map([
    [key1, new Map([["f1", "是"]])],
    [key2, new Map([["f2", "main"]])],
  ]);
  let reloaded = 0, renderedApprovals = 0, renderedSidebar = 0, notifiedSide = 0;
  const ctx = nodeVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Boolean, String, Number, Error,
    session: { device: { id: "dev-1" } },
    connected: true, pageLeaving: false,
    document: { hidden: false },
    navigator: { onLine: true },
    sidebar: { recent: [], pinnedThreads: [], projects: [] },
    approvalReplies: new Map(),
    questionReplyReceipts,
    questionDrafts,
    questionReceiptChecks: new Map(),
    blockingRequestState: getState,
    requestsSnapshotIsVersioned: snap => typeof snap?.requestsEpoch === "string" && snap.requestsEpoch.length > 0 && Number.isInteger(snap?.requestsRevision),
    replaceBlockingRequests: (target, requests) => {
      const asyncItems = (target.requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
      const blocking = (requests || []).filter(r => r?.method !== "remote/requestUserInputAsync");
      target.requests = [...blocking, ...asyncItems];
    },
    replaceAsyncQuestions: (target, requests) => {
      const blocking = (target.requests || []).filter(r => r?.method !== "remote/requestUserInputAsync");
      const asyncItems = (requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
      target.requests = [...blocking, ...asyncItems];
    },
    setQuestionReceipt: (key, val) => { if (val) questionReplyReceipts.set(key, val); else questionReplyReceipts.delete(key); },
    setApprovalSignature: () => {},
    renderApprovals: () => { renderedApprovals += 1; },
    renderSidebar: () => { renderedSidebar += 1; },
    reloadThread: async () => { reloaded += 1; },
    notifySidePanesApprovalChanged: () => { notifiedSide += 1; },
    getConversationPanesForThread: () => [],
    readMainSessionState: () => ({ selectedId: threadId, thread: { id: threadId, requests: [q2] } }),
    privateInputScope: () => "scope-1",
    backendConnected: () => true,
    approvalsAllowed: () => true,
    threadReadOnly: () => false,
    receiptNotice: () => {},
    api: async path => {
      if (path === "/api/receipts/rec-q2") {
        const err = new Error("not found");
        err.code = 404;
        throw err;
      }
      throw new Error(`unexpected api: ${path}`);
    },
    // approvals.js 所需 UI 桩
    element: makeElement,
    createButton: makeButton,
    createTextarea: ({ value = "", disabled = false } = {}) => {
      const ta = makeElement("textarea", "", "");
      ta.value = value; ta.disabled = disabled;
      return ta;
    },
    appendQuestionHeader: () => {},
    createQuestionFieldHead: () => makeElement("div"),
    splitQuestionOptionDisplay: label => ({ label, description: "" }),
    appendQuestionOptionLabel: (node, d) => { node.text = d.label; },
    toggleQuestionClass: () => {},
    confirmAction: async () => true,
    notice: () => {},
  });

  nodeVm.runInContext(source.moduleText("features/approval-requests.js"), ctx);

  // 1) 初始权威快照带回 q-1 与 q-2（requestsRevision = 10）
  ctx.applyBlockingRequestsSnapshot(threadId, [q1, q2], { requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true }, { render: false });
  assert.equal(getState(threadId).requests.length, 2);
  const readGen = getState(threadId).generation;

  // 2) 其他端回答了 q-1，后端同一 requestsRevision=10 返回仅剩 [q2]：mergeBlockingRequestsRead 绝不复活 q-1，且自动清理 key1 回执与草稿
  const latest = { id: threadId, requests: [q2], requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true };
  ctx.mergeBlockingRequestsRead(threadId, latest, readGen);
  assert.deepEqual(latest.requests.map(r => r.id), ["q-2"], "同 revision 读取不得从陈旧缓存复活已答异步问题 q-1");
  assert.equal(questionReplyReceipts.has(key1), false, "消失的异步问题应自动清理本地回执锁");
  assert.equal(questionDrafts.has(key1), false, "消失的异步问题应自动清理本地草稿");
  assert.equal(questionReplyReceipts.has(key2), true, "仍在待答列表中的问题 q-2 回执保持完整");

  // 3) recoverQuestionReceipts 遇到 404 应将 q-2 标记为 unknown + receiptMissing，并刷新审批区
  await ctx.recoverQuestionReceipts();
  const updatedRec = questionReplyReceipts.get(key2);
  assert.equal(updatedRec.state, "unknown");
  assert.equal(updatedRec.receiptMissing, true);
  assert.ok(renderedApprovals >= 1 && notifiedSide >= 1);

  // 4) renderAsyncQuestion 在 unknown 态渲染“查回执”与“已人工确认”，侧边解锁须同步刷新主面板与侧边面板并触发重读
  nodeVm.runInContext(source.section("function renderAsyncQuestion(", "function renderApprovals("), ctx);
  const card = makeElement("section");
  let sideRefreshed = 0, sideReloaded = 0;
  const prevMainRenderApprovals = renderedApprovals;
  ctx.renderAsyncQuestion(card, q2, threadId, {
    thread: { id: threadId, requests: [q2] },
    onRefresh: () => { sideRefreshed += 1; },
    onReload: async () => { sideReloaded += 1; }
  });
  const labels = card.querySelectorAll("button").map(b => b.label);
  assert.ok(labels.includes("查回执"), "unknown 异步问答卡须提供查回执按钮");
  assert.ok(labels.includes("已人工确认"), "unknown 异步问答卡须提供已人工确认解锁按钮");
  const manualBtn = card.querySelectorAll("button").find(b => b.label === "已人工确认");
  await manualBtn.click();
  assert.equal(questionReplyReceipts.has(key2), false, "人工确认后须清除异步问答锁定回执");
  assert.equal(sideRefreshed, 1, "侧边面板解锁须刷新自身");
  assert.ok(renderedApprovals > prevMainRenderApprovals, "侧边面板解锁必须同步刷新主面板审批区");
  assert.equal(sideReloaded, 1, "侧边面板解锁须重读侧边会话");
  assert.equal(reloaded, 1, "同会话主面板在线时须同步重读主会话");
  assert.ok(renderedSidebar >= 1);
});

test("[P0-3 & P2-8] 定时撤回回执 404 标记 receiptMissing 并开放人工确认解锁，主会话恢复横幅同样开放忽略入口", async () => {
  const pendingSrc = source.moduleText("features/conversation/pending.js");
  assert.match(pendingSrc, /if \(current\.action === "withdrawScheduledMessage"\)\s*\{\s*\/\/[^\n]*\n\s*if \(!current\.receiptMissing\) savePending\(\{ \.\.\.current, receiptMissing: true \}\);/,
    "pending.js 处理 404 时须为 withdrawScheduledMessage 标记 receiptMissing");

  const auxSrc = source.moduleText("features/composer/session-aux-controller.js");
  const blockBody = source.section(
    "    const sendingPayloadNow =",
    "    if (capabilities.fullGoalControls === true) {"
  );

  const savedPendingCalls = [];
  const reloadedScheduled = [];
  const removedRecoveryIds = [];
  const failedInputRecoveries = new Map([
    ["fail-1", { id: "fail-1", action: "send", deviceId: "dev-1", recoveryScope: "scope-1", payload: { threadId: "t-1" }, draft: { text: "失败旧稿", skills: [], attachments: [] } }]
  ]);
  let composerUpdates = 0, pendingRenders = 0;

  const makeHarness = receipt => {
    const stage = makeElement("div");
    const ctx = nodeVm.createContext({
      Map, Set, Array, Object, JSON, Promise, Boolean, String, Number, Date,
      element: makeElement,
      createButton: makeButton,
      confirmAction: async () => true,
      session: { device: { id: "dev-1" } },
      connected: true,
      recoveryGeneration: 1,
      id: "t-1",
      key: "t-1",
      creating: false,
      backend: "codex",
      instanceId: "codex:local",
      creationProject: "",
      scope: "scope-1",
      receipt,
      receiptActivity: null,
      pane: { primaryMain: true, reloadQueue: async () => {}, reloadThread: async () => {} },
      capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullScheduledControls: true, fullGoalControls: false },
      queuedEditActions: new Set(["beginQueuedEdit", "commitQueuedEdit", "cancelQueuedEdit", "dismissQueuedEdit"]),
      goalComposerAction: () => false,
      goalComposerRecoveries: new Map(),
      goalRecordThreadId: () => null,
      claudeThreadId: () => false,
      antigravityThreadId: () => false,
      pendingFeedbackReady: () => true,
      receiptById: rid => (receipt && receipt.id === rid ? receipt : null),
      privateInputScope: () => "scope-1",
      savePending: (...args) => savedPendingCalls.push(args),
      updateComposer: () => { composerUpdates += 1; },
      reloadScheduledMessages: async tid => { reloadedScheduled.push(tid); },
      fetchScheduledMessages: async () => { reloadedScheduled.push("side-fetch"); },
      currentThreadId: () => "t-1",
      currentKey: () => "t-1",
      isDisposed: () => false,
      isScopeValid: () => true,
      isReadOnly: () => false,
      attachments: { isLoading: () => false },
      state: { sending: false, stopping: false },
      draftSnapshot: () => ({ text: "用户已开始写新草稿", skills: [], attachments: [] }),
      inputDraftEmpty: d => !d?.text,
      editingMessage: null,
      editingQueuedMessage: null,
      getPaneEditingQueuedMessage: () => null,
      receiptActivityForThread: () => null,
      receiptActivityForPayload: () => null,
      restoringRecoveryIds: new Set(),
      failedInputRecoveries,
      recoveryStore: { remove: async (_s, _k, rid) => { removedRecoveryIds.push(rid); } },
      renderSessionPendingArea: () => { pendingRenders += 1; },
      persistSmallInputRecoveries: () => {},
      resolvePending: async () => {},
      claudeGiveUpDelayMs: 180_000,
      stage,
    });
    nodeVm.runInContext(blockBody, ctx);
    return { stage, ctx };
  };

  // 1) 普通 unknown 态 withdrawScheduledMessage：只给“查回执”，不提前开放“已人工确认”
  const normalUnknown = { id: "w-1", action: "withdrawScheduledMessage", payload: { threadId: "t-1" }, deviceId: "dev-1", receiptState: "unknown" };
  const hNormal = makeHarness(normalUnknown);
  const normalBtns = hNormal.stage.children[0].querySelectorAll("button").map(b => b.label);
  assert.deepEqual(normalBtns, ["查回执"]);

  // 2) 404 (receiptMissing: true) withdrawScheduledMessage：开放“已人工确认”，点击后清除回执并刷新定时消息列表
  const missing404 = { id: "w-2", action: "withdrawScheduledMessage", payload: { threadId: "t-1" }, deviceId: "dev-1", receiptState: "unknown", receiptMissing: true };
  const h404 = makeHarness(missing404);
  const missingBtns = h404.stage.children[0].querySelectorAll("button");
  assert.deepEqual(missingBtns.map(b => b.label), ["查回执", "已人工确认"]);
  await missingBtns[1].click();
  assert.equal(savedPendingCalls.length, 1);
  assert.equal(savedPendingCalls[0][0], null);
  assert.deepEqual(reloadedScheduled, ["t-1"], "解除定时撤回锁定后须刷新定时消息列表");
  assert.ok(composerUpdates >= 1);

  // 3) P2-8：主会话（allowCreating: true）失败输入恢复横幅同样渲染“忽略”，点击后不需清空草稿即可丢弃
  const recoveryBanner = h404.stage.children[1];
  const recoveryBtns = recoveryBanner.querySelectorAll("button");
  assert.deepEqual(recoveryBtns.map(b => b.label), ["恢复输入", "忽略"]);
  recoveryBtns[1].click();
  assert.equal(failedInputRecoveries.has("fail-1"), false);
  assert.deepEqual(removedRecoveryIds, ["fail-1"]);
  assert.ok(pendingRenders >= 1);
});

test("[P1-4] 空闲历史行内编辑在目标消失或外部新轮次/压缩时自动退出并保留未提交修改，提交在途中绝不误退", () => {
  const recovered = [];
  let composerUpdates = 0, scheduledMsgs = 0;
  const notices = [];
  const ctx = nodeVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Boolean, String, Number,
    session: { device: { id: "dev-1" } },
    randomId: () => "rand-1",
    updateComposer: () => { composerUpdates += 1; },
    scheduleMessages: () => { scheduledMsgs += 1; },
    notice: (msg, isErr) => notices.push({ msg, isErr }),
    closeQuotePreviewPopover: () => {},
    isLocalMessageEditInFlight: () => Boolean(nodeVm.runInContext("editingMessage", ctx)?.submitting),
    readMainSessionState: () => ({
      selectedId: "t-edit",
      turns: ctx._turns,
      turnVersions: new Map(),
      turnFieldVersions: new Map(),
      itemVersions: new Map(),
      transcriptEvents: new Map()
    }),
  });
  nodeVm.runInContext(
    source.section("let editingMessage = null;", "function isLocalMessageEditInFlight(")
    + "\n"
    + source.section("function pruneCachedHistory(", "function mergeHistoryTurn("),
    ctx
  );
  ctx.registerMessageEditRecovery(async record => { recovered.push(record); });

  // 1) 提交在途（submitting: true）绝不被 abortIdleMessageEdit 中断
  ctx.setEditingMessage({
    threadId: "t-edit", turnId: "turn-2", messageId: "m-2",
    text: "修改中", originalText: "原文", quotes: [], originalQuotes: [], submitting: true
  });
  assert.equal(ctx.abortIdleMessageEdit("t-edit", { reason: "会话已开始新轮次" }), false);
  assert.ok(nodeVm.runInContext("editingMessage", ctx), "提交在途的行内编辑不得被自动退出");

  // 2) 空闲态目标轮次被 pruneCachedHistory 裁剪时，自动退出并保存未提交文字与引用
  ctx.setEditingMessage({
    threadId: "t-edit", turnId: "turn-2", messageId: "m-2",
    text: "已修改未提交内容", originalText: "原文",
    quotes: [{ id: "q1", text: "引用片段" }], originalQuotes: [],
    submitting: false
  });
  ctx._turns = new Map([
    ["turn-1", { id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }],
    ["turn-2", { id: "turn-2", items: [{ id: "m-2", type: "userMessage" }] }],
  ]);
  ctx.pruneCachedHistory([{ id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }], 1);
  assert.equal(nodeVm.runInContext("editingMessage", ctx), null, "目标轮次被裁剪后空闲编辑态必须自动退出");
  assert.equal(recovered.length, 1, "未提交的编辑内容必须写入失败输入恢复横幅");
  assert.equal(recovered[0].draft.text, "已修改未提交内容");
  assert.equal(recovered[0].draft.quotes.length, 1);
  assert.ok(composerUpdates >= 1 && scheduledMsgs >= 1);
  assert.match(notices.at(-1).msg, /已保留/);

  // 3) 静态接线校验：history-view 复用缓存编辑节点刷新 updateMessageEditor 且渲染后无目标自动退出；events 监听 turn/started 与 contextCompaction
  const hvSrc = source.moduleText("features/conversation/history-view.js");
  assert.match(hvSrc, /if \(cached\?\.node === node && typeof updateMessageEditor === "function"\) updateMessageEditor\(\);/);
  assert.match(hvSrc, /!renderedEditingNode[\s\S]*?abortIdleMessageEdit\(activeThreadId/);
  const evSrc = source.moduleText("features/conversation/events.js");
  assert.match(evSrc, /event\.method === "turn\/started"[\s\S]*?abortIdleMessageEdit\(eventThreadId/);
  assert.match(evSrc, /contextCompaction[\s\S]*?abortIdleMessageEdit\(eventThreadId/);
});

test("[P1-6] 目标恢复遇 404 删会话与跨会话待确认不死锁，旧排队编辑核对 404/失败提供人工确认解锁", async () => {
  // 1) goal/composer-submission.js：/api/read/thread 返回 404 时解除锁定，且其他会话 pending 不禁用本会话核对按钮
  const goalRecoveries = new Map();
  const savedPendings = [];
  const notices = [];
  let persistedGoals = 0, composerUpdates = 0;
  const recA = {
    id: "goal-rec-a", action: "send", deviceId: "dev-1", recoveryState: "unknown",
    payload: { threadId: "thread-a", goalMode: "g1" },
    draft: { text: "目标内容", skills: [], attachments: [], goalMode: "g1" }
  };
  const otherThreadPending = { id: "other-pending", action: "send", payload: { threadId: "thread-b" }, deviceId: "dev-1" };
  goalRecoveries.set("thread-a", recA);

  const goalCtx = nodeVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Boolean, String, Number, Error,
    session: { device: { id: "dev-1" } },
    connected: true, busy: false,
    pending: otherThreadPending,
    editingMessage: null, editingQueuedMessage: null,
    goalComposerRecoveries: goalRecoveries,
    element: makeElement,
    createButton: makeButton,
    confirmAction: async () => goalCtx._confirmResult,
    _confirmResult: false,
    notice: (msg, err) => notices.push({ msg, err }),
    updateComposer: () => { composerUpdates += 1; },
    persistGoalComposerRecoveries: () => { persistedGoals += 1; },
    dismissGoalComposerRecovery: r => goalRecoveries.delete(r.payload.threadId),
    goalRecordThreadId: r => r.payload?.threadId || null,
    goalComposerReceiptMessage: () => "目标状态未知",
    unfinishedGoal: () => false,
    pendingFeedbackReady: () => true,
    readMainSessionState: () => ({ selectedId: "thread-a", creating: false }),
    threadReadOnly: () => false,
    threadDeletionLocked: () => false,
    receiptForPayload: ({ threadId }) => (threadId === "thread-b" ? otherThreadPending : (goalCtx._installed || null)),
    receiptById: rid => (goalCtx._installed?.id === rid ? goalCtx._installed : null),
    savePending: (val, target) => {
      savedPendings.push([val, target]);
      goalCtx._installed = val;
    },
    api: async path => {
      if (path === "/api/read/thread") {
        const err = new Error("not found");
        err.code = 404;
        throw err;
      }
      throw new Error(`unexpected: ${path}`);
    }
  });
  nodeVm.runInContext(source.section("async function manuallyResolveGoalComposer(", undefined), goalCtx);

  const stage = makeElement("div");
  goalCtx.renderGoalComposerRecovery(stage);
  const confirmBtn = stage.querySelectorAll("button").find(b => b.label === "已人工核对");
  assert.ok(confirmBtn, "目标恢复条应渲染已人工核对按钮");
  assert.equal(confirmBtn.disabled, false, "其他会话 thread-b 的 pending 不得禁用 thread-a 的目标核对按钮");
  // R1-Bug2 回归：确认弹窗点“取消”不得提前调用 savePending(record) 污染 elves-pending
  await confirmBtn.click();
  assert.equal(savedPendings.length, 0, "取消目标核对弹窗不得提前写入 savePending");
  assert.equal(goalRecoveries.has("thread-a"), true, "取消弹窗须保持原目标恢复记录");
  // 确认后 404 解除锁定
  goalCtx._confirmResult = true;
  await confirmBtn.click();
  assert.equal(goalRecoveries.has("thread-a"), false, "目标会话 404 不存在时人工核对应直接解除锁定");
  assert.equal(savedPendings.length, 0, "未写入 receipt-registry 的恢复记录在 404 解锁时不得误清其他会话 pending");
  assert.ok(persistedGoals >= 1 && composerUpdates >= 1);
  assert.match(notices.at(-1).msg, /不存在，已解除锁定/);

  // 2) queue/queued-edit-recovery.js：/api/read/queueEdit 返回 404 后提供“已人工确认”，且具备确认窗 TOCTOU 二次校验
  const queuedEditChecks = new Map();
  const queuedEdits = new Map([["t-q", { threadId: "t-q", editId: "e-old", text: "旧修改" }]]);
  let finishedEdit = null, savedCleared = false, qeUpdates = 0;
  const qePending = { id: "p-qe", action: "commitQueuedEdit", payload: { threadId: "t-q", editId: "e-old" }, deviceId: "dev-1" };
  let qeSelectedId = "t-q";
  const qeCtx = nodeVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Boolean, String, Number, Error,
    session: { device: { id: "dev-1" } },
    connected: true, busy: false,
    pending: { id: "other-main-pending", action: "send", payload: { threadId: "other-thread" }, deviceId: "dev-1" },
    editingQueuedMessage: null,
    queuedEditActions: new Set(["beginQueuedEdit", "commitQueuedEdit", "cancelQueuedEdit", "dismissQueuedEdit"]),
    queuedEditChecks,
    queuedEdits,
    queuedEditCheckVersion: 1,
    recoveryGeneration: 1,
    privateInputScope: () => "scope-1",
    setQueuedEditCheckVersion: v => { qeCtx.queuedEditCheckVersion = v; },
    queuedEditById: (_tid, eid) => (eid === "e-old" ? queuedEdits.get("t-q") : null),
    queueCapability: () => true,
    backendConnected: () => true,
    threadReadOnly: () => false,
    readMainSessionState: () => ({ selectedId: qeSelectedId, queueVersion: 1 }),
    getPaneEditingQueuedMessage: () => null,
    receiptActivityForThread: () => null,
    receiptForPayload: ({ threadId }) => (threadId === "t-q" ? qePending : null),
    element: makeElement,
    createButton: makeButton,
    confirmAction: async () => {
      if (qeCtx._switchDuringConfirm) qeSelectedId = "other-thread";
      return true;
    },
    _switchDuringConfirm: false,
    copyText: async () => {},
    savePending: (val, rec) => { if (val === null && rec?.id === "p-qe") savedCleared = true; },
    finishQueuedMessageEdit: edit => { finishedEdit = edit; queuedEdits.delete(edit.threadId); },
    updateComposer: () => { qeUpdates += 1; },
    api: async () => {
      const err = new Error("会话不存在");
      err.code = 404;
      throw err;
    }
  });
  nodeVm.runInContext(source.section("async function checkQueuedMessageEdit(", "async function resumePendingQueuedMessageEdit("), qeCtx);

  await qeCtx.checkQueuedMessageEdit("t-q", "e-old");
  assert.equal(queuedEditChecks.get("e-old").notFound, true);
  const qeStage = makeElement("div");
  qeCtx.renderQueuedEditRecoveryControls(qeStage, "t-q", "e-old");
  const manualUnlock = qeStage.querySelectorAll("button").find(b => b.label === "已人工确认");
  assert.ok(manualUnlock, "queueEdit 核对 404/失败时必须提供已人工确认解锁入口");
  // R1-Bug1 回归：确认弹窗期间切换会话时 TOCTOU 校验拦截，不误清回执或编辑
  qeCtx._switchDuringConfirm = true;
  await manualUnlock.click();
  assert.equal(savedCleared, false, "弹窗期间切会话后不得误清回执");
  assert.equal(queuedEditChecks.has("e-old"), true);
  // 切回原会话正常确认：即使全局 pending 指向其他会话，也通过 receiptForPayload({ threadId }) 准确清理原会话回执
  qeSelectedId = "t-q";
  qeCtx._switchDuringConfirm = false;
  await manualUnlock.click();
  assert.equal(savedCleared, true);
  assert.equal(finishedEdit?.editId, "e-old");
  assert.equal(queuedEditChecks.has("e-old"), false);
  assert.ok(qeUpdates >= 1);
});

test("[P1-7 & P2-8] 清空可见草稿自动清除 scheduledMessageDrafts，threadHasUnsentDraft 忽略旧 queuedEdits，定时撤回同步侧边面板", () => {
  const draftsCtx = nodeVm.createContext({
    Map, Set, Array, Object, JSON, Promise, Boolean, String, Number,
    MAX_FILE_MENTIONS: 32, MAX_INLINE_QUOTES: 10,
    normalizeFileMentionEntry: x => x,
    normalizeInlineQuoteEntry: x => x,
    isNewDraftKey: k => typeof k === "string" && k.startsWith("$new"),
    draftKeyBackend: () => "",
    permissionModeKnown: () => false,
    draftPermissionChoices: new Map(),
    draftPermissionBackends: new Map(),
    getMainPaneComposer: () => null,
    getMainPaneRef: () => ({ value: draftsCtx._promptValue }),
    getMainPaneAttachments: () => ({ snapshot: () => [] }),
    readMainComposerState: () => ({
      selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [],
      quotedReferences: [], selectedGoal: null, selectedScheduledAt: draftsCtx._scheduledAt,
      selectedModel: "old-model", selectedEffort: "high"
    }),
    readMainSessionState: () => ({ selectedId: "t-sched", creating: false }),
    syncSelectedSkillsFromPrompt: () => {},
    creationProject: "", creationBackend: "codex", creationInstanceId: "codex:local",
    queuedEdits: new Map([["t-legacy-edit", { editId: "old" }]]),
    recoveryScope: null, recoveryGeneration: 1, session: null,
    _promptValue: " 定时正文",
    _scheduledAt: Date.now() + 60_000,
  });
  nodeVm.runInContext(source.section("const drafts = new Map();", "function persistInputDraft("), draftsCtx);
  draftsCtx.persistInputDraft = async () => {};
  const scheduledMessageDrafts = nodeVm.runInContext("scheduledMessageDrafts", draftsCtx);

  // 1) 非空定时撤回草稿保留 scheduledMessage 元数据
  draftsCtx.storeDraft("t-sched", {
    text: " 定时正文", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: draftsCtx._scheduledAt,
    scheduledMessage: { withdrawalId: "w-1", model: "old-model", reasoningEffort: "high", permissionMode: "bypassPermissions" }
  });
  assert.equal(scheduledMessageDrafts.has("t-sched"), true);
  assert.equal(draftsCtx.threadHasUnsentDraft("t-sched"), true);

  // 2) 删除时间标签但保留正文：仍保留 scheduledMessage
  draftsCtx._scheduledAt = null;
  draftsCtx.storeDraft("t-sched", {
    text: "改成立即发送", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null,
    scheduledMessage: { withdrawalId: "w-1", model: "old-model", reasoningEffort: "high", permissionMode: "bypassPermissions" }
  });
  assert.equal(scheduledMessageDrafts.has("t-sched"), true);

  // 3) 清空全部可见内容：snapshotDraft 不再附着 scheduledMessage，storeDraft 清除 scheduledMessageDrafts，inputDraftEmpty 与 threadHasUnsentDraft 均为一致空态
  draftsCtx._promptValue = "";
  const snapEmpty = draftsCtx.snapshotDraft();
  assert.equal(snapEmpty.scheduledMessage, undefined, "可见内容已空时 snapshotDraft 不得再携带陈旧 scheduledMessage");
  assert.equal(draftsCtx.inputDraftEmpty(snapEmpty), true);
  draftsCtx.storeDraft("t-sched", {
    text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null,
    scheduledMessage: { withdrawalId: "w-1", model: "old-model" }
  });
  assert.equal(scheduledMessageDrafts.has("t-sched"), false, "清空可见内容后 storeDraft 必须同步清理 scheduledMessageDrafts");
  assert.equal(draftsCtx.threadHasUnsentDraft("t-sched"), false);
  assert.equal(draftsCtx.inputDraftEmpty({ text: "", scheduledMessage: { withdrawalId: "w-1" } }), false, "inputDraftEmpty 对非空 scheduledMessage 判定一致");

  // 4) P2-8：threadHasUnsentDraft 不再因旧 queuedEdits Map 残余键误报未发送草稿
  assert.equal(draftsCtx.threadHasUnsentDraft("t-legacy-edit"), false);

  // 5) P1-7：scheduled-message.js 撤回后同步同会话已打开侧边面板
  const schedSrc = source.moduleText("features/composer/scheduled-message.js");
  assert.match(schedSrc, /syncSidePanesAfterWithdrawal[\s\S]*?sidePane\.composer\?\.restoreDraft\?\.\(key\)[\s\S]*?sidePane\.composer\?\.onScheduledMessagesChanged\?\.\(\)/);
});
