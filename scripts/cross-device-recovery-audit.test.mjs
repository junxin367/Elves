// 跨设备并发与异常恢复专项审查回归测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）：
// - [P0-2 & P1-5] approval-requests.ts：异步问答同 revision 读取不复活已答问题、快照消失自动清理回执与草稿、recoverQuestionReceipts 404 标记 receiptMissing；
// - [P0-3 & P2-8] pending.ts：withdrawScheduledMessage 回执 404 首次标记 receiptMissing 并保存，二次 404 不重复写盘；
// - [P1-4] message-edit.ts + history.ts + events.ts：提交在途绝不误退、pruneCachedHistory 裁剪目标时自动退出并保留未提交文字与引用、turn/started 与 contextCompaction 触发 abortIdleMessageEdit。
// 注：原基线中依赖已删除旧 Vanilla 视图控制器（approvals.js、session-aux-controller.js、history-view.js、goal/composer-submission.js、composer/drafts.js）的 DOM 用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { addDualMock, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const noop = () => {};
const asyncNoop = async () => {};

function createBrowserGlobals() {
  return {
    document: { hidden: false, body: { append: noop }, createElement: () => ({}) },
    navigator: { onLine: true },
    window: { location: { origin: "http://127.0.0.1:45223" }, addEventListener: noop, removeEventListener: noop },
  };
}

async function initConnectedSession(loader, deviceId = "dev-1") {
  const [stateMod, actionsMod] = await Promise.all([loader.importModule("core/state.ts"), loader.importModule("core/actions.ts")]);
  stateMod.setConnected(true);
  stateMod.setTransportConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession({ device: { id: deviceId, createdAtMs: 1 }, readOnly: false, serviceConnected: true });
  stateMod.setSidebar({ recent: [], pinnedThreads: [], projects: [], recentPriorityIds: [], recentPriorityClearableIds: [], unreadSideThreads: [] });
  actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(name => [name, asyncNoop])));
  return { stateMod, actionsMod };
}

test("[P0-2 & P1-5] 异步问答同版本读取不复活已答问题，快照消失自动清理回执且 404/unknown 标记 receiptMissing 并刷新审批区", async () => {
  ensureProtocolTsHook();
  const threadId = "codex-async-1";
  const q1 = {
    id: "q-1",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f1", question: "是否继续？", options: [{ label: "是" }] }] },
  };
  const q2 = {
    id: "q-2",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f2", question: "选择分支", options: [{ label: "main" }] }] },
  };
  const key1 = JSON.stringify(["dev-1", threadId, "q-1"]);
  const key2 = JSON.stringify(["dev-1", threadId, "q-2"]);
  const blockingStates = new Map();
  const getState = id => {
    let st = blockingStates.get(id);
    if (!st) {
      st = {
        epoch: "",
        revision: 0,
        generation: 0,
        sourceVersion: 0,
        requests: null,
        includesAsyncQuestions: false,
        retiredEpochs: new Set(),
        completed: new Set(),
      };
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
  let renderedApprovals = 0;
  let renderedSidebar = 0;
  let notifiedSide = 0;

  const mocks = {};
  addDualMock(mocks, "ui/host-hooks", {
    MODEL_MENU_MIN_WIDTH: 250,
    MODEL_MENU_MAX_WIDTH: 350,
    $: () => null,
    isElvesClient: () => false,
    registerProtocolUiHooks: noop,
    notice: noop,
    confirmAction: async () => true,
    syncNoticeOwner: noop,
  });
  addDualMock(mocks, "core/state", {
    getPageLeaving: () => false,
    session: { device: { id: "dev-1" } },
    getSidebar: () => ({ recent: [], pinnedThreads: [], projects: [] }),
  });
  addDualMock(mocks, "core/actions", {
    mutate: async fn => fn(),
    reloadThread: asyncNoop,
    renderApprovals: () => {
      renderedApprovals += 1;
    },
    renderSidebar: () => {
      renderedSidebar += 1;
    },
  });
  addDualMock(mocks, "core/pane-registry", {
    getConversationPanesForThread: () => [],
    notifySidePanesApprovalChanged: () => {
      notifiedSide += 1;
    },
    readMainSessionState: () => ({ selectedId: threadId, thread: { id: threadId, requests: [q2] } }),
  });
  addDualMock(mocks, "conversation/receipt-context", { receiptNotice: () => "" });
  addDualMock(mocks, "api", {
    api: async reqPath => {
      if (reqPath === "/api/receipts/rec-q2") {
        const err = new Error("not found");
        err.code = 404;
        throw err;
      }
      throw new Error(`unexpected api: ${reqPath}`);
    },
    operationErrorState: () => "unknown",
    receiptResultState: () => "unknown",
  });
  addDualMock(mocks, "approval-state", {
    approvalReplies: new Map(),
    approvalReplyKey: (tid, req) => JSON.stringify(["dev-1", tid, req?.id]),
    blockingApprovalDraftKey: (tid, req) => JSON.stringify(["dev-1", tid, req?.id]),
    blockingApprovalIdentity: (tid, req) => JSON.stringify([tid, req?.method, req?.id]),
    blockingRequestState: getState,
    clearBlockingApprovalDraft: noop,
    pruneApprovalReplyReceipts: noop,
    questionDrafts,
    questionReceiptChecks: new Map(),
    questionReplyReceipts,
    replaceApprovalRequests: (target, requests, partition) => {
      const blockingSource = partition === "blocking" ? requests || [] : target.requests || [];
      const asyncSource = partition === "async" ? requests || [] : target.requests || [];
      target.requests = [
        ...blockingSource.filter(r => r?.method !== "remote/requestUserInputAsync"),
        ...asyncSource.filter(r => r?.method === "remote/requestUserInputAsync"),
      ];
    },
    requestsSnapshotIsVersioned: snap => typeof snap?.requestsEpoch === "string" && snap.requestsEpoch.length > 0 && Number.isInteger(snap?.requestsRevision),
    setApprovalSignature: noop,
    setQuestionReceipt: (key, val) => {
      if (val) questionReplyReceipts.set(key, val);
      else questionReplyReceipts.delete(key);
    },
    approvalReplyReceipts: new Map(),
    setApprovalReplyReceipt: noop,
    blockingApprovalDrafts: new Map(),
  });
  addDualMock(mocks, "session/capabilities", {
    approvalsAllowed: () => true,
    backendConnected: () => true,
    privateInputScope: () => "scope-1",
    threadReadOnly: () => false,
  });

  await withHarnessMocks(
    mocks,
    async loader => {
      const approvalRequests = await loader.importModule("approval-requests.ts");

      // 1) 初始权威快照带回 q-1 与 q-2（requestsRevision = 10）
      approvalRequests.applyBlockingRequestsSnapshot(
        threadId,
        [q1, q2],
        { requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true },
        { render: false },
      );
      assert.equal(getState(threadId).requests.length, 2);
      const readGen = getState(threadId).generation;

      // 2) 其他端回答了 q-1，后端同一 requestsRevision=10 返回仅剩 [q2]：mergeBlockingRequestsRead 绝不复活 q-1，且自动清理 key1 回执与草稿
      const latest = { id: threadId, requests: [q2], requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true };
      approvalRequests.mergeBlockingRequestsRead(threadId, latest, readGen);
      assert.deepEqual(
        latest.requests.map(r => r.id),
        ["q-2"],
        "同 revision 读取不得从陈旧缓存复活已答异步问题 q-1",
      );
      assert.equal(questionReplyReceipts.has(key1), false, "消失的异步问题应自动清理本地回执锁");
      assert.equal(questionDrafts.has(key1), false, "消失的异步问题应自动清理本地草稿");
      assert.equal(questionReplyReceipts.has(key2), true, "仍在待答列表中的问题 q-2 回执保持完整");

      // 3) recoverQuestionReceipts 遇到 404 应将 q-2 标记为 unknown + receiptMissing，并刷新审批区
      await approvalRequests.recoverQuestionReceipts();
      const updatedRec = questionReplyReceipts.get(key2);
      assert.equal(updatedRec.state, "unknown");
      assert.equal(updatedRec.receiptMissing, true);
      assert.ok(renderedApprovals >= 1 && notifiedSide >= 1);
      assert.equal(renderedSidebar >= 0, true);
    },
    { assetRoot: PROTOCOL_ROOT, globals: { document: { hidden: false }, navigator: { onLine: true } } },
  );
});

test("[P0-3 & P2-8] 定时撤回回执 404 标记 receiptMissing 并保存，二次 404 不重复写盘", async () => {
  ensureProtocolTsHook();
  const pendingSaved = [];
  let pendingObj = {
    id: "w-404",
    action: "withdrawScheduledMessage",
    deviceId: "dev-1",
    operationScope: "dev-1",
    payload: { threadId: "t-1", messageId: "sched-1" },
  };
  const mocks = {};
  addDualMock(mocks, "ui/host-hooks", {
    MODEL_MENU_MIN_WIDTH: 250,
    MODEL_MENU_MAX_WIDTH: 350,
    $: () => null,
    isElvesClient: () => false,
    registerProtocolUiHooks: noop,
    notice: noop,
    confirmAction: async () => true,
    syncNoticeOwner: noop,
  });
  addDualMock(mocks, "api", {
    api: async () => {
      throw Object.assign(new Error("Not Found"), { code: 404 });
    },
    operationErrorState: () => null,
    receiptResultState: () => null,
    readTurnIndex: async () => ({}),
    readTurnsAround: async () => ({}),
    hydrateToolOutput: async () => ({}),
  });
  addDualMock(mocks, "conversation/pending-store", {
    goalComposerStorageRecord: x => x,
    validGoalComposerDraft: () => false,
    restoreStoredPending: () => null,
    savePending: next => {
      pendingSaved.push(next);
      pendingObj = next;
    },
  });

  await withHarnessMocks(
    mocks,
    async loader => {
      const { stateMod } = await initConnectedSession(loader);
      const capMod = await loader.importModule("session/capabilities.ts");
      pendingObj.operationScope = capMod.privateInputScope(stateMod.session);
      const pendingStateMod = await loader.importModule("conversation/pending-state.ts");
      pendingStateMod.setPending(pendingObj);
      const receiptRegistryMod = await loader.importModule("conversation/receipt-registry.ts");
      receiptRegistryMod.trackReceipt?.(pendingObj);
      const pendingMod = await loader.importModule("conversation/pending.ts");
      await pendingMod.resolvePending(pendingObj);
      const marked = pendingSaved.at(-1);
      assert.equal(marked?.receiptMissing, true, "pending.ts 遇到 withdrawScheduledMessage 404 须调用 savePending 标记 receiptMissing");
      const countAfterFirst = pendingSaved.length;
      pendingStateMod.setPending(marked);
      receiptRegistryMod.trackReceipt?.(marked);
      await pendingMod.resolvePending(marked);
      assert.equal(pendingSaved.length, countAfterFirst, "已标记 receiptMissing 后再次 404 不得重复写入");
    },
    { assetRoot: PROTOCOL_ROOT, globals: createBrowserGlobals() },
  );
});

test("[P1-4] 空闲历史行内编辑在目标消失或外部新轮次/压缩时自动退出并保留未提交修改，提交在途中绝不误退", async () => {
  ensureProtocolTsHook();
  const recovered = [];
  let composerUpdates = 0;
  let scheduledMsgs = 0;
  const notices = [];
  let turns = new Map();

  const mocks1 = {};
  mocks1[path.join(HARNESS_ROOT, "background-tasks.js")] = { preserveBackgroundTaskSnapshot: x => x };
  addDualMock(mocks1, "ui/host-hooks", {
    $: () => null,
    notice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  addDualMock(mocks1, "core/actions", {
    mutate: async fn => fn(),
    renderApprovals: noop,
    renderMessages: noop,
    renderSidebar: noop,
    resolvePending: asyncNoop,
    scheduleMessages: () => {
      scheduledMsgs += 1;
    },
    selectThread: asyncNoop,
    updateComposer: () => {
      composerUpdates += 1;
    },
  });
  addDualMock(mocks1, "core/pane-registry", {
    getMainConversationPane: () => null,
    readMainSessionState: () => ({
      selectedId: "t-edit",
      turns,
      turnVersions: new Map(),
      turnFieldVersions: new Map(),
      itemVersions: new Map(),
      transcriptEvents: new Map(),
    }),
  });
  addDualMock(mocks1, "core/state", {
    getBusy: () => false,
    getPageLeaving: () => false,
    session: { device: { id: "dev-1" } },
    getSidebar: () => ({ recent: [], pinnedThreads: [], projects: [] }),
  });
  addDualMock(mocks1, "core/stores", {
    readCache: { delete: asyncNoop },
    transcriptCache: { delete: asyncNoop },
  });
  addDualMock(mocks1, "core/util", { randomId: () => "rand-1" });
  addDualMock(mocks1, "composer/model-catalog", { reconcileRemoteFastPreference: noop });
  addDualMock(mocks1, "composer/send-state", { sending: false });
  addDualMock(mocks1, "conversation/event-sync", {
    pendingOpenReadVersion: 0,
    pendingPassiveReadThreadId: null,
    scheduleReload: noop,
    setPendingOpenReadVersion: noop,
    setPendingPassiveReadThreadId: noop,
  });
  addDualMock(mocks1, "conversation/history-state", {
    clearPendingSteeringFlag: x => x,
    completedItem: () => false,
    mergeLiveText: (a, b) => b || a,
    normalizeDisplayedTurnItems: x => x,
    orderClaudeHistoryTurns: x => x,
    setRecentHistoryPage: noop,
  });
  addDualMock(mocks1, "conversation/live-store", { preserveUnchangedHistoryItems: x => x, removeLiveThreadStore: noop });
  addDualMock(mocks1, "conversation/transcript-events", {
    enrichTurnTranscriptEvents: noop,
    mergeItemProjection: (a, b) => b || a,
    mergeRemoteImageProjection: (a, b) => b || a,
    mergeTranscriptEvents: noop,
    refreshTranscriptEvents: noop,
  });
  addDualMock(mocks1, "conversation/pending-state", { pending: null, acceptedSendItem: () => null });
  addDualMock(mocks1, "conversation/receipt-registry", { receiptForPayload: () => null });
  addDualMock(mocks1, "queue/sent-display", { reconcileConfirmedInputOrder: noop, reconcileSentMessageDisplays: noop });
  addDualMock(mocks1, "queue/state", { pendingSteer: null, setPendingSteer: noop, syncEditableMessageMetadata: noop });
  addDualMock(mocks1, "session/capabilities", {
    claudeThreadId: () => false,
    isActiveThread: () => false,
    normalizeRelatedView: () => null,
    privateInputScope: () => "scope-1",
  });
  addDualMock(mocks1, "session/connection-state", { recoveryErrorSilenceDepth: 0, refreshTimer: null, setRefreshTimer: noop });
  addDualMock(mocks1, "session/instances", { threadLocation: () => null });
  addDualMock(mocks1, "session/related-state", { relatedSessionView: () => null, relatedThreadViews: new Map(), setRelatedSessionView: noop });
  addDualMock(mocks1, "session/related", {
    applyRelatedThreadMetadata: noop,
    clearMissingThreadSelection: noop,
    isMissingThreadError: () => false,
    sideThreadExpired: () => false,
  });
  addDualMock(mocks1, "session/thread-cache", {
    currentThreadDisplay: () => null,
    discardPersistentThreadDisplay: noop,
    threadDisplayKey: () => "",
    threadDisplays: new Map(),
    threadEphemeralState: () => ({}),
  });
  addDualMock(mocks1, "session/thread-display", { rememberThreadDisplay: noop });
  addDualMock(mocks1, "sidebar/deletion-state", { threadDeleted: () => false });
  addDualMock(mocks1, "session/shell-hooks", { sessionMenu: null, sessionTools: null });

  await withHarnessMocks(
    mocks1,
    async loader => {
      // 同一个 loader 实例内同时导入 message-edit.ts 与 history.ts，共享真实模块级 editingMessage 活绑定。
      const messageEdit = await loader.importModule("messages/message-edit.ts");
      const history = await loader.importModule("conversation/history.ts");

      messageEdit.registerMessageEditRecovery(async record => {
        recovered.push(record);
      });

      // 1) 提交在途（submitting: true）绝不被 abortIdleMessageEdit 中断
      messageEdit.setEditingMessage({
        threadId: "t-edit",
        turnId: "turn-2",
        messageId: "m-2",
        text: "修改中",
        originalText: "原文",
        quotes: [],
        originalQuotes: [],
        submitting: true,
      });
      assert.equal(messageEdit.abortIdleMessageEdit("t-edit", { reason: "会话已开始新轮次" }), false);
      assert.ok(messageEdit.editingMessage, "提交在途的行内编辑不得被自动退出");

      // 2) 空闲态目标轮次被 pruneCachedHistory 裁剪时，自动退出并保存未提交文字与引用
      messageEdit.setEditingMessage({
        threadId: "t-edit",
        turnId: "turn-2",
        messageId: "m-2",
        text: "已修改未提交内容",
        originalText: "原文",
        quotes: [{ id: "q1", text: "引用片段" }],
        originalQuotes: [],
        submitting: false,
      });
      turns = new Map([
        ["turn-1", { id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }],
        ["turn-2", { id: "turn-2", items: [{ id: "m-2", type: "userMessage" }] }],
      ]);
      history.pruneCachedHistory([{ id: "turn-1", items: [{ id: "m-1", type: "userMessage" }] }], 1);
      assert.equal(messageEdit.editingMessage, null, "目标轮次被裁剪后空闲编辑态必须自动退出");
      assert.equal(recovered.length, 1, "未提交的编辑内容必须写入失败输入恢复横幅");
      assert.equal(recovered[0].draft.text, "已修改未提交内容");
      assert.equal(recovered[0].draft.quotes.length, 1);
      assert.ok(composerUpdates >= 1 && scheduledMsgs >= 1);
      assert.match(notices.at(-1).msg, /已保留/);
    },
    { assetRoot: PROTOCOL_ROOT },
  );

  // 3) 真实执行 events.ts：turn/started 与 contextCompaction 均触发 abortIdleMessageEdit
  const evAborts = [];
  const mocks2 = {};
  mocks2[path.join(HARNESS_ROOT, "channels.js")] = { handleRemoteChannelEvent: () => false };
  mocks2[path.join(HARNESS_ROOT, "diagnostics.js")] = { receiveDiagnosticRequest: noop, recordDiagnostic: noop };
  addDualMock(mocks2, "ui/host-hooks", {
    MODEL_MENU_MIN_WIDTH: 250,
    MODEL_MENU_MAX_WIDTH: 350,
    $: () => null,
    isElvesClient: () => false,
    registerProtocolUiHooks: noop,
    notice: noop,
    confirmAction: async () => true,
    syncNoticeOwner: noop,
  });
  addDualMock(mocks2, "messages/message-edit", {
    editingMessage: { threadId: "t-edit", turnId: "turn-1", messageId: "m-1" },
    abortIdleMessageEdit: (tid, opts) => evAborts.push({ tid, opts }),
    cancelPendingTranscriptPersist: noop,
    clearCompletedLocalEditReverts: noop,
    consumeLocalEditRevertEcho: () => null,
    isLocalMessageEditInFlight: () => false,
    markMessageEditApplied: noop,
    noteLocalEditReverted: noop,
    setEditingMessage: noop,
    settleLocalEditRevertAfterApply: noop,
  });
  addDualMock(mocks2, "core/pane-registry", {
    dispatchToSubscribedPanes: noop,
    getConversationPanesForThread: () => [],
    getMainConversationPane: () => null,
    getMainPaneRef: () => null,
    getSubscribedConversationPanes: () => [],
    readMainSessionState: () => ({ selectedId: "t-edit", turns: new Map() }),
  });
  addDualMock(mocks2, "core/stores", { readCache: { invalidate: noop }, transcriptCache: { invalidate: noop } });
  addDualMock(mocks2, "approval-requests", {
    applyBlockingRequestsSnapshot: noop,
    invalidateBlockingRequests: noop,
    syncAsyncQuestionsInBlockingState: noop,
  });
  addDualMock(mocks2, "approval-state", { blockingRequestState: () => ({ requests: [] }) });
  addDualMock(mocks2, "composer/model-catalog", { rememberRemoteFastPreference: noop });
  addDualMock(mocks2, "composer/options-state", { rememberPermissionSelection: noop });
  addDualMock(mocks2, "composer/send-state", { sending: false });
  addDualMock(mocks2, "conversation/compaction", { receiveCompactionLifecycle: noop });
  addDualMock(mocks2, "conversation/event-sync", { scheduleSidebarRefresh: noop });
  addDualMock(mocks2, "conversation/history-state", {
    clearThreadInlineError: noop,
    normalizeDisplayedTurnItems: x => x,
    normalizeDisplayedUserMessage: x => x,
    setRecentHistoryPage: noop,
  });
  addDualMock(mocks2, "conversation/live-ingest", {
    applyAnchoredCompactionsToLiveStore: noop,
    ingestBackgroundThreadEvent: noop,
    pruneLiveStoreBranch: noop,
  });
  addDualMock(mocks2, "conversation/live-store", { markLiveThreadStale: noop, removeLiveThreadStore: noop });
  addDualMock(mocks2, "conversation/stream-pacer", { flushStreamPacer: noop });
  addDualMock(mocks2, "conversation/pending-state", { acceptedSendItem: () => null });
  addDualMock(mocks2, "conversation/receipt-context", { receiptActivityForThread: () => null });
  addDualMock(mocks2, "conversation/receipt-registry", { receiptForPayload: () => null });
  addDualMock(mocks2, "messages/subagents", { isSubagentItem: () => false });
  addDualMock(mocks2, "queue/sent-display", { clearSentMessageDisplays: noop, retiredSendPayloads: new Set() });
  addDualMock(mocks2, "session/connection-state", { stream: { readyState: 1 }, withRecoveryErrorSilence: fn => fn() });
  addDualMock(mocks2, "session/related", { retireNativeSideThreads: asyncNoop });
  addDualMock(mocks2, "session/thread-cache", { readScope: () => "scope-1", threadDisplayKey: () => "", threadDisplays: new Map() });
  addDualMock(mocks2, "session/thread-display", { rememberBackgroundThreadDisplay: noop });
  addDualMock(mocks2, "session/shell-hooks", { sessionMenu: null, sessionTools: null });
  addDualMock(mocks2, "sidebar/deletion-state", { threadDeleted: () => false });
  addDualMock(mocks2, "sidebar/thread-deletion", { applyThreadDeletion: noop });

  await withHarnessMocks(
    mocks2,
    async loader => {
      await initConnectedSession(loader);
      const eventsMod = await loader.importModule("conversation/events.ts");
      eventsMod.receive({
        method: "turn/started",
        params: { threadId: "t-edit", turn: { id: "turn-new", status: "inProgress", items: [] } },
      });
      eventsMod.receive({
        method: "item/started",
        params: { threadId: "t-edit", afterItemId: "m-1", item: { id: "cmp-1", type: "contextCompaction" } },
      });
      assert.equal(evAborts.length, 2, "events.ts 收到 turn/started 与 contextCompaction 时均须触发 abortIdleMessageEdit");
      assert.equal(evAborts[0].tid, "t-edit");
      assert.equal(evAborts[1].tid, "t-edit");
    },
    { assetRoot: PROTOCOL_ROOT, globals: createBrowserGlobals() },
  );
});

/* ==================== LPK-approvals-01：审批与提问逻辑对齐回归测试（LP-0445 ~ LP-0460） ==================== */

import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer as createViteServer } from "vite";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

let sharedSsrServer = null;
async function getWorkspaceSsrServer() {
  if (!sharedSsrServer) {
    sharedSsrServer = await createViteServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return sharedSsrServer;
}

test.after(async () => {
  if (sharedSsrServer) {
    await sharedSsrServer.close();
    sharedSsrServer = null;
  }
});

// LP-0445：旧用例参考 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:5034「OPT-023：多题滑动和分段跳转、漏答提示与提交锁」
test("LP-0445：多题问答 pointer 横滑（不限 mobile、排鼠标与异 pointerId、260ms click 拦截）、ResizeObserver 阴影与 visibilitychange/dialog 取消守卫", async () => {
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
  assert.equal(typeof model.evaluatePointerSwipe, "function", "必须导出 pointer 横滑判定 evaluatePointerSwipe");
  assert.equal(typeof model.shouldCancelQuestionAutoAdvance, "function", "必须导出自动跳题取消守卫 shouldCancelQuestionAutoAdvance");

  // 1) 桌面鼠标拖拽不得触发切题；多指不同 pointerId 不得触发；触屏/触屏笔单指左滑 >=56px 且横向>=纵向*1.6 切至第 2 题
  assert.equal(
    model.evaluatePointerSwipe(
      { x: 260, y: 100, pointerId: 1, pointerType: "mouse" },
      { clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse" },
      0,
      3,
    ),
    null,
    "桌面鼠标横向拖拽不得误触发滑屏切题",
  );
  assert.equal(
    model.evaluatePointerSwipe(
      { x: 260, y: 100, pointerId: 2, pointerType: "touch" },
      { clientX: 140, clientY: 100, pointerId: 3, pointerType: "touch" },
      0,
      3,
    ),
    null,
    "多指触控不同 pointerId 不得误配对触发切题",
  );
  assert.equal(
    model.evaluatePointerSwipe(
      { x: 260, y: 100, pointerId: 2, pointerType: "touch" },
      { clientX: 160, clientY: 108, pointerId: 2, pointerType: "touch" },
      0,
      3,
    ),
    1,
    "触屏主指针左滑 >=56px 且横向>=纵向*1.6 应切至第 2 题",
  );
  assert.equal(
    model.evaluatePointerSwipe({ x: 120, y: 100, pointerId: 5, pointerType: "pen" }, { clientX: 220, clientY: 105, pointerId: 5, pointerType: "pen" }, 1, 3),
    0,
    "触控笔向右轻滑应回切上一题（不受 mobile 断点限制）",
  );

  // 2) 自动跳题取消守卫：dialog[open] / document.hidden / 祖先 hidden 或 inert 均须取消
  assert.equal(model.shouldCancelQuestionAutoAdvance({ hasActiveModal: true, documentHidden: false, ancestorHiddenOrInert: false }), true);
  assert.equal(model.shouldCancelQuestionAutoAdvance({ hasActiveModal: false, documentHidden: true, ancestorHiddenOrInert: false }), true);
  assert.equal(model.shouldCancelQuestionAutoAdvance({ hasActiveModal: false, documentHidden: false, ancestorHiddenOrInert: true }), true);
  assert.equal(model.shouldCancelQuestionAutoAdvance({ hasActiveModal: false, documentHidden: false, ancestorHiddenOrInert: false }), false);

  // 3) 校验组件接入 ResizeObserver、pointer 事件与 visibilitychange/focusin 取消守卫
  const cardSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuestionDeckCard.tsx"), "utf8");
  const partsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuestionDeckParts.tsx"), "utf8");
  assert.match(partsSrc, /ResizeObserver/, "QuestionDeckParts 须通过 ResizeObserver 监听容器缩放更新滚动阴影");
  assert.match(partsSrc, /onPointerDown/, "QuestionDeckParts 须绑定 pointerdown 横滑监听");
  assert.match(partsSrc, /onPointerUp/, "QuestionDeckParts 须绑定 pointerup 横滑监听");
  assert.match(partsSrc, /onPointerCancel/, "QuestionDeckParts 须绑定 pointercancel 清理追踪");
  assert.match(cardSrc, /visibilitychange/, "QuestionDeckCard 须监听 document visibilitychange 取消自动跳题");
  assert.match(cardSrc, /dialog\[open\]/, "QuestionDeckCard 须在打开模态框 dialog[open] 时取消自动跳题");
});

// LP-0446：旧用例参考 scripts/conversation-pane-dom.test.mjs:5963「OPT-002 审批拆分菜单淡出」与 approval-deck-render.js:897-1079
test("LP-0446：PC 端命令/文件审批仅渲染「拒绝」+「允许一次 ▾」（不重复渲染左侧 ⋯），手机端使用轻量底部操作表并支持遮罩/取消/返回键", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const cmdApproval = {
    id: "ap-split-1",
    kind: "command",
    method: "item/commandExecution/requestApproval",
    title: "运行测试命令",
    command: "npm test",
    availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
  };

  // 1) PC 端：不得存在重复的左侧 approval-more-button，仅保留「拒绝」与「允许一次 | ▾」拆分按钮
  const desktopHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [cmdApproval],
      questions: [],
      mode: "card",
      isMobileViewport: false,
      onModeChange: noop,
    }),
  );
  assert.equal(desktopHtml.includes('data-role="approval-more-button"'), false, "PC 端不得同时渲染左侧重复的「⋯」触发器");
  assert.ok(desktopHtml.includes("approval-split-caret"), "PC 端须保留「允许一次 | ▾」拆分按钮下拉触发器");
  assert.ok(desktopHtml.includes("允许一次") && desktopHtml.includes("拒绝"), "PC 端须渲染「拒绝」与「允许一次」");

  // 2) 手机端：34px 单行「⋯」「拒绝」「允许一次」，底部操作表使用轻量 .approval-mobile-sheet 而非全屏 MobileScreen
  const mobileHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [cmdApproval],
      questions: [],
      mode: "card",
      isMobileViewport: true,
      onModeChange: noop,
    }),
  );
  assert.ok(mobileHtml.includes("approval-mobile-more-btn"), "手机端须保留单行「⋯」按钮");
  const dockSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ApprovalDock.tsx"), "utf8");
  assert.match(dockSrc, /approval-mobile-sheet-backdrop/, "手机端须使用轻量底部操作表 .approval-mobile-sheet-backdrop");
  assert.match(dockSrc, /approval-mobile-sheet-cancel/, "手机端底部操作表须提供底部「取消」按钮并回焦触发器");
  assert.match(dockSrc, /elves-native-back/, "手机端底部操作表须兼容 Android elves-native-back 返回键关闭");
  assert.match(dockSrc, /更多审批选项/, "底部操作表标题与无障碍标签须为「更多审批选项」");
});

// LP-0452：旧用例原样搬自 temp/logic-parity/ref/scripts/cross-device-recovery-audit.test.mjs:195「[P0-2 & P1-5] 异步问答 unknown 查回执与人工确认解锁」
test("LP-0452：异步问答按钮文案与 placeholder 对齐，unknown 态展示「查回执」「已人工确认」及解除锁确认，并联动 controller 查回执/解锁", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");

  // 1) 正常态异步问答：按钮文案「跳过」「提交回答」与 aria-label；有选项 placeholder「输入自定义回答…」，无选项「输入你的回答…」
  const asyncNormalHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [],
      questions: [
        {
          id: "q-async-1",
          isAsync: true,
          allowSkip: true,
          questions: [{ id: "f1", prompt: "是否继续？", options: [{ id: "是", label: "是" }] }],
        },
      ],
      mode: "card",
      isMobileViewport: false,
      onModeChange: noop,
    }),
  );
  assert.ok(asyncNormalHtml.includes("跳过此次问答"), "异步问答跳过按钮须带 aria-label「跳过此次问答」");
  assert.ok(asyncNormalHtml.includes("提交回答"), "异步问答主按钮文案须为「提交回答」");
  assert.ok(asyncNormalHtml.includes("提交问答选择"), "异步问答主按钮须带 aria-label「提交问答选择」");

  const asyncNoOptHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [],
      questions: [
        {
          id: "q-async-2",
          isAsync: true,
          allowSkip: true,
          questions: [{ id: "f2", prompt: "请补充说明" }],
        },
      ],
      mode: "card",
      isMobileViewport: false,
      onModeChange: noop,
    }),
  );
  assert.ok(asyncNoOptHtml.includes("输入你的回答…"), "无预设选项的异步问答自由输入 placeholder 须为「输入你的回答…」");

  // 2) controller 提交异步问答遇网络未知错误 -> 自动标记 submissionState="unknown" + hasLocalReceipt=true；查回执 404 保持 unknown；人工确认解锁恢复 pending
  const receiptStore = createReceiptStore();
  const liveStore = createThreadLiveStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-1" });
  receiptStore.getState().ingestProtocolRequests(
    "main",
    [
      {
        id: "q-unk",
        method: "remote/requestUserInputAsync",
        params: { threadId: "t-async", questions: [{ id: "f1", question: "是否继续？", options: [{ label: "是" }] }] },
      },
    ],
    { partition: "async", threadId: "t-async" },
  );
  const receiptCalls = [];
  const controller = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      requestJson: async reqPath => {
        receiptCalls.push(reqPath);
        if (reqPath === "/api/action/answer") {
          throw Object.assign(new Error("network timeout"), { status: 0 });
        }
        if (reqPath.startsWith("/api/receipts/")) {
          throw Object.assign(new Error("not found"), { code: 404, status: 404 });
        }
        return { state: "completed", result: { ok: true } };
      },
    },
  });
  const rawQ = receiptStore.getState().owners.main.questions[0];
  const submitOutcome = await controller.submitAsyncQuestion("main", "t-async", rawQ, null, { skip: true });
  assert.equal(submitOutcome.status, "unknown");
  const projectedUnknown = projectDockEntries([], receiptStore.getState().owners.main.questions).questions[0];
  assert.equal(projectedUnknown.submissionState, "unknown", 'controller 进入 unknown 后须投影 submissionState="unknown"');
  assert.equal(projectedUnknown.receiptSkip, true, "跳过进入 unknown 须保留 receiptSkip=true");
  assert.equal(projectedUnknown.hasLocalReceipt, true, "unknown 态须保留 hasLocalReceipt=true");

  // 3) unknown 态渲染：显示「正在确认问题跳过结果。」「跳过中…」「查回执」「已人工确认」及 390px 换行 wrapActions
  const unknownHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [],
      questions: [projectedUnknown],
      mode: "card",
      isMobileViewport: true,
      backendOnline: true,
      onModeChange: noop,
    }),
  );
  assert.ok(unknownHtml.includes("正在确认问题跳过结果。"), "unknown 跳过态须显示「正在确认问题跳过结果。」");
  assert.ok(unknownHtml.includes("跳过中…"), "unknown 跳过态跳过按钮须显示「跳过中…」");
  assert.ok(unknownHtml.includes("查回执") && unknownHtml.includes("只查询原问答提交回执，不会重复提交"), "unknown 态须提供「查回执」按钮");
  assert.ok(unknownHtml.includes("已人工确认") && unknownHtml.includes("确认会话记录后解除问答提交锁定"), "unknown 态须提供「已人工确认」按钮");
  assert.ok(unknownHtml.includes("flex-wrap"), "unknown 态追加双按钮后操作区须启用换行防 390px 溢出");

  // 4) 解除锁定二次确认文案校验 + controller 查回执 404 后解锁恢复 pending
  const unlockCopy = model.resolveAsyncUnlockConfirmCopy();
  assert.equal(unlockCopy.title, "解除问答提交锁定");
  assert.match(unlockCopy.description, /请先检查会话记录确认此问题是否已处理/);
  assert.equal(unlockCopy.confirmLabel, "已核对，解除锁定");

  await controller.recoverAsyncQuestionReceipts();
  assert.ok(
    receiptCalls.some(p => p.startsWith("/api/receipts/")),
    "查回执须请求 /api/receipts/<id>",
  );
  assert.equal(controller.dismissAsyncQuestionReceipt("t-async", "q-unk"), true, "人工确认须清除本地回执锁");
  const afterUnlock = projectDockEntries([], receiptStore.getState().owners.main.questions).questions[0];
  assert.equal(afterUnlock.status, "pending", "人工确认解锁后请求状态须恢复 pending");
  assert.equal(afterUnlock.submissionState, undefined, "人工确认解锁后须清除 submissionState");
});

// LP-0455：旧用例参考 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:1272「UI-004：审批卡显示中文思考深度」
test("LP-0455：多请求无障碍计数标签、Claude nativeDialog 投影与 UI-004 中文思考深度、只读无权提示", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const classified = classifyProtocolRequests(
    [
      {
        id: "nd-effort",
        method: "remote/nativeDialog",
        params: {
          nativeDialog: {
            kind: "effort",
            state: "waiting",
            target: "xhigh",
            remoteSupported: true,
          },
        },
      },
      {
        id: "nd-unknown",
        method: "remote/nativeDialog",
        params: {
          nativeDialog: {
            kind: "unknown",
            state: "waiting",
            remoteSupported: false,
          },
        },
      },
    ],
    "t-effort-card",
  );
  const projected = projectDockEntries(classified.approvals, classified.questions);
  assert.equal(projected.approvals[0].kind, "native_dialog", "nativeDialog 不得被降级为 permission");
  assert.equal(projected.approvals[0].nativeDialog?.kind, "effort");

  // 1) effort waiting：中文思考深度「极高」+「切换思考深度需要确认」+「确认切换」+「保留原思考深度」+ 多请求 aria-label
  const effortHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: projected.approvals,
      questions: [],
      mode: "card",
      onModeChange: noop,
    }),
  );
  assert.ok(effortHtml.includes("第 1 项待处理请求，共 2 项"), "多请求审批卡须设置无障碍计数标签「第 1 项待处理请求，共 2 项」");
  assert.ok(effortHtml.includes("切换思考深度需要确认"), "effort waiting 标题须为「切换思考深度需要确认」");
  assert.match(effortHtml, /极高/, "原生思考深度确认卡必须经 formatReasoningEffortLabel 格式化为中文「极高」");
  assert.match(effortHtml, /保留原思考深度/, "确认卡取消按钮必须统一称「保留原思考深度」");
  assert.doesNotMatch(effortHtml, /保留原等级|模型或等级切换/, "确认卡不得残留旧称「等级」");
  assert.ok(effortHtml.includes("确认切换"), "model/effort waiting 须提供「确认切换」按钮");

  // 2) unknown / !remoteSupported
  const unknownHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [projected.approvals[1]],
      questions: [],
      mode: "card",
      onModeChange: noop,
    }),
  );
  assert.ok(unknownHtml.includes("Claude 正在等待本机确认"), "unknown nativeDialog 标题须为「Claude 正在等待本机确认」");
  assert.ok(unknownHtml.includes("请在该会话的原版 Claude CLI 中处理，完成后这里会自动同步。"), "不支持远程或 unknown nativeDialog 须显示原版 CLI 提示");

  // 3) 只读/无远程审批权限：仍渲染审批内容并展示「此设备没有远程审批权限。」
  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [projected.approvals[0]],
      questions: [],
      mode: "card",
      readOnly: true,
      onModeChange: noop,
    }),
  );
  assert.ok(readOnlyHtml.includes("此设备没有远程审批权限。"), "只读/无权审批卡须在底部提示「此设备没有远程审批权限。」");
  assert.equal(readOnlyHtml.includes("确认切换"), false, "只读审批卡不得渲染可执行审批按钮");
});

// LP-0456：Claude nativeDialog(model/effort/plan/rewind) 交互分支（按 6072e9be6 approvals.js:350-470）
test("LP-0456：Claude nativeDialog model 确认、plan Markdown + 原生批准项编号/修改意见草稿、rewind 说明与关闭按钮", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");

  assert.equal(model.claudePlanOptionLabel("Yes, bypass permissions"), "批准并跳过权限确认");
  assert.equal(model.claudePlanOptionLabel("Yes, auto-accept edits"), "批准并自动接受编辑");
  assert.equal(model.claudePlanOptionLabel("Yes, manually approve edits"), "批准，编辑逐项确认");
  assert.equal(model.claudePlanOptionLabel("Yes, auto mode"), "批准并使用自动模式");

  const classified = classifyProtocolRequests(
    [
      {
        id: "nd-model",
        method: "remote/nativeDialog",
        params: { nativeDialog: { kind: "model", state: "waiting", target: "claude-opus", remoteSupported: true } },
      },
      {
        id: "nd-plan",
        method: "remote/nativeDialog",
        params: {
          nativeDialog: {
            kind: "plan",
            state: "waiting",
            remoteSupported: true,
            description: "## 实施计划\n- 第一步修改接口",
            options: [
              { index: 1, label: "Yes, auto-accept edits", action: "approve" },
              { index: 2, label: "Yes, manually approve edits", action: "approve" },
              { index: 3, label: "Tell Claude what to change", action: "feedback" },
            ],
          },
        },
      },
      {
        id: "nd-rewind",
        method: "remote/nativeDialog",
        params: {
          nativeDialog: {
            kind: "rewind",
            state: "waiting",
            step: "confirm",
            description: "回退前用户消息内容",
            remoteSupported: true,
          },
        },
      },
    ],
    "t-claude-nd",
  );
  const projected = projectDockEntries(classified.approvals, []);

  // 1) model waiting
  const modelHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [projected.approvals[0]], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(modelHtml.includes("确认原生模型或思考深度切换，并继续已经收到的消息"), "model/effort 确认按钮须带完整无障碍说明");
  assert.ok(modelHtml.includes("保留原模型"), "model 确认卡次按钮须为「保留原模型」");

  // 2) plan waiting
  const planHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [projected.approvals[1]], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(planHtml.includes("Claude 已写好计划，等待你确认"), "plan waiting 标题须为「Claude 已写好计划，等待你确认」");
  assert.ok(planHtml.includes("批准并自动接受编辑"), "plan 审批项须经 claudePlanOptionLabel 映射中文标签");
  assert.ok(planHtml.includes("原生选项：Yes, auto-accept edits"), "plan 审批项 aria-label 须保留原生原文");
  assert.ok(planHtml.includes("告诉 Claude 需要修改什么") && planHtml.includes("计划修改意见"), "plan 存在 feedback 项时须渲染修改意见 textarea");
  assert.ok(planHtml.includes("提交修改意见") && planHtml.includes("把修改意见交给 Claude，继续规划"), "plan 须渲染「提交修改意见」按钮");

  // 3) rewind waiting
  const rewindHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [projected.approvals[2]], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(rewindHtml.includes("原版终端打开了回退菜单（/rewind）"), "rewind waiting 标题须对齐旧版");
  assert.ok(rewindHtml.includes("终端正在确认回退到这条消息之前：回退前用户消息内容"), "rewind 须渲染 claudeRewindDialogText 说明行");
  assert.ok(rewindHtml.includes("关闭终端回退菜单"), "rewind 须渲染「关闭终端回退菜单」按钮");
});

// LP-0457：Claude nativeDialog(kind="rewind") 关闭终端回退菜单无障碍说明与二次确认弹窗
test("LP-0457：关闭终端回退菜单按钮无障碍说明与二次确认弹窗文案（只取消、不回退）", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const classified = classifyProtocolRequests(
    [
      {
        id: "nd-rewind-confirm",
        method: "remote/nativeDialog",
        params: { nativeDialog: { kind: "rewind", state: "waiting", step: "select", remoteSupported: true } },
      },
      {
        id: "nd-rewind-submitted",
        method: "remote/nativeDialog",
        params: { nativeDialog: { kind: "rewind", state: "submitted", remoteSupported: true } },
      },
    ],
    "t-rewind",
  );
  const projected = projectDockEntries(classified.approvals, []);

  const html = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [projected.approvals[0]], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(html.includes("等同在终端取消回退，不会回退任何内容"), "关闭按钮须带无障碍说明「等同在终端取消回退，不会回退任何内容」");

  const copy = model.resolveRewindCloseConfirmCopy();
  assert.equal(copy.title, "关闭终端回退菜单");
  assert.equal(copy.description, "将取消原版终端里打开的回退菜单，不会回退任何内容。如果终端那边有人正在操作，会被打断。");
  assert.equal(copy.confirmLabel, "关闭菜单");

  const submittedHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [projected.approvals[1]], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(submittedHtml.includes("正在关闭终端回退菜单"), "rewind submitted 状态标题须为「正在关闭终端回退菜单」");
  assert.equal(submittedHtml.includes("等同在终端取消回退，不会回退任何内容"), false, "rewind submitted 状态不得再渲染可点击关闭按钮");
});

function makeAgyOptionsOnlyQuestionRequest(id) {
  return {
    id,
    method: "item/tool/requestUserInput",
    params: {
      questions: [
        {
          id: "interaction_1",
          question: "选择分支？",
          optionsOnly: true,
          options: [
            { value: "branch_main", label: "主分支" },
            { value: "branch_dev", label: "开发分支" },
          ],
        },
      ],
    },
  };
}

// LP-0458：旧用例参考 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:4301「Antigravity 原生选项提问只显示选项并明示边界，提供取消按钮并提交 optionId」
test("LP-0458：本会话允许二次确认文案、取消本轮与无可用方式提示、AGY optionsOnly 边界提示与取消按钮及 isSecret placeholder", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  // 1) 本会话允许二次确认文案（具名原生范围 vs 通用）
  const scopedConfirm = model.resolveAcceptForSessionConfirmCopy("git status *");
  assert.equal(scopedConfirm.title, "本会话允许");
  assert.equal(scopedConfirm.description, "原生授权范围：git status *\n请确认已了解该操作范围。");
  assert.equal(scopedConfirm.confirmLabel, "允许本会话");
  const genericConfirm = model.resolveAcceptForSessionConfirmCopy("");
  assert.equal(genericConfirm.description, "允许此会话后续同类操作，不再逐次询问。请确认已了解该操作范围。");

  // 2) availableDecisions 为空展示「当前服务暂不支持此请求的审批方式。」；取消按钮文案为「取消本轮」
  const noDecisionHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [
        {
          id: "ap-empty-dec",
          kind: "command",
          method: "item/commandExecution/requestApproval",
          title: "受限审批",
          availableDecisions: [],
        },
      ],
      questions: [],
      mode: "card",
      onModeChange: noop,
    }),
  );
  assert.ok(noDecisionHtml.includes("当前服务暂不支持此请求的审批方式。"), "availableDecisions 为空须提示「当前服务暂不支持此请求的审批方式。」");

  const dockSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ApprovalDock.tsx"), "utf8");
  const planSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/approvalDecisionPlan.ts"), "utf8");
  assert.match(planSrc, /label:\s*"取消本轮"/, "命令/文件审批取消按钮文案须为「取消本轮」");
  assert.doesNotMatch(dockSrc, /resolveAcceptForSessionConfirmCopy/, "OPT-020：会话级与持久生效项均免二次确认一步提交");
  assert.match(dockSrc, /data-role="approval-deny-split-button"/, "OPT-020：PC 端须采用双轨语义拆分，将取消本轮与始终拒绝归入左侧「拒绝 ▾」");

  // 3) Antigravity optionsOnly 原样旧用例场景：无自由输入框 + 明示边界提示 + 左侧「取消」+ 右侧「提交回答」
  const classifiedQ = classifyProtocolRequests(
    [
      makeAgyOptionsOnlyQuestionRequest("agy-q-1"),
      {
        id: "allow-other-false",
        method: "item/tool/requestUserInput",
        params: {
          questions: [
            {
              id: "q_no_other",
              question: "选择环境",
              allowOther: false,
              options: [{ label: "生产" }],
            },
          ],
        },
      },
      {
        id: "secret-q",
        method: "item/tool/requestUserInput",
        params: {
          questions: [{ id: "q_sec", question: "输入 API Key", isSecret: true }],
        },
      },
    ],
    "antigravity-question",
  );
  const projQ = projectDockEntries([], classifiedQ.questions);
  assert.equal(projQ.questions[0].allOptionsOnly, true);
  assert.equal(projQ.questions[0].questions[0].optionsOnly, true);
  assert.equal(projQ.questions[0].questions[0].options[1].id, "branch_dev", "optionsOnly 须保留 optionId value");

  const agyHtml = renderToStaticMarkup(React.createElement(ApprovalDock, { approvals: [], questions: [projQ.questions[0]], mode: "card", onModeChange: noop }));
  assert.equal(agyHtml.includes("<textarea") || agyHtml.includes("<input"), false, "ACP 不接受自由文本，不显示输入框");
  assert.ok(agyHtml.includes("仅支持选择 Antigravity 提供的选项"), "optionsOnly 须明示边界提示");
  assert.ok(agyHtml.includes(">取消<") && agyHtml.includes("取消此次提问"), "allOptionsOnly 左侧按钮文案须为「取消」");
  assert.ok(agyHtml.includes("提交回答"), "阻塞问答主按钮文案须为「提交回答」");

  const noOtherHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [], questions: [projQ.questions[1]], mode: "card", onModeChange: noop }),
  );
  assert.ok(noOtherHtml.includes("请从上方选项中选择"), "非 optionsOnly 禁用自由输入须提示「请从上方选项中选择」");

  const secretHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [], questions: [projQ.questions[2]], mode: "card", onModeChange: noop }),
  );
  assert.ok(secretHtml.includes('placeholder="输入内容…"'), "isSecret 输入框 placeholder 须为「输入内容…」");
});

// LP-0460：裸 JSON 工具询问、未知请求降级只读提示、Claude 原生提问 submitted 锁与离线态
test("LP-0460：裸 JSON 工具询问校验与提交、未知请求不渲染审批按钮、Claude nativeQuestion submitted 锁与离线态", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { classifyProtocolRequests, createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");

  // 1) 无 requestedSchema 的 mcpServer/elicitation/request(mode="openai/form") 渲染裸 JSON textarea 并校验有效 JSON
  assert.deepEqual(model.parseRawElicitationJson("{bad json"), { ok: false, error: "请输入有效 JSON" });
  assert.deepEqual(model.parseRawElicitationJson('{"token":"abc"}'), { ok: true, content: { token: "abc" } });

  const classified = classifyProtocolRequests(
    [
      {
        id: "el-raw-json",
        method: "mcpServer/elicitation/request",
        params: { mode: "openai/form", message: "请提供配置 JSON" },
      },
      {
        id: "req-unknown-type",
        method: "vendor/customUnsupportedMethod",
        params: { reason: "未知服务端请求" },
      },
      {
        id: "q-claude-submitted",
        method: "item/tool/requestUserInput",
        params: {
          nativeQuestion: { state: "submitted" },
          questions: [{ id: "q1", question: "确认部署？", options: [{ label: "是" }] }],
        },
      },
    ],
    "t-460",
  );
  const projected = projectDockEntries(classified.approvals, classified.questions);
  const rawEl = projected.elicitations[0];
  assert.equal(rawEl.rawJsonMode, true, "无 schema 的 form/openai/form 须投影为 rawJsonMode=true");

  const rawElHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [], questions: [], elicitations: [rawEl], mode: "card", onModeChange: noop }),
  );
  assert.ok(rawElHtml.includes("按请求的 JSON 格式填写回答"), "裸 JSON 询问须渲染 placeholder「按请求的 JSON 格式填写回答」");
  assert.ok(rawElHtml.includes("工具询问回答"), "裸 JSON textarea 须带 aria-label「工具询问回答」");
  assert.ok(rawElHtml.includes("提交工具询问") && rawElHtml.includes("拒绝工具询问"), "裸 JSON 询问须渲染「提交」「拒绝」按钮");

  // controller 提交裸 JSON 不得被 schema 校验清洗成 {}
  const calls = [];
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-1" });
  const controller = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    transport: {
      requestJson: async (reqPath, body) => {
        calls.push({ reqPath, body });
        return { state: "completed", result: { ok: true, requests: [] } };
      },
    },
  });
  await controller.submitElicitationForm("main", "t-460", rawEl, { token: "abc" });
  assert.deepEqual(calls[0]?.body?.response, { action: "accept", content: { token: "abc" } }, "裸 JSON 模式提交不得丢失原始 JSON 载荷");

  // 2) 未知请求类型：保持 kind="unknown"，不渲染审批按钮，展示「当前服务暂不支持处理此类请求。」
  const unknownApproval = projected.approvals[0];
  assert.equal(unknownApproval.kind, "unknown", "未知请求不得被兜底映射为 permission");
  const unknownReqHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [unknownApproval], questions: [], mode: "card", onModeChange: noop }),
  );
  assert.ok(unknownReqHtml.includes("当前服务暂不支持处理此类请求。"), "未知请求须展示「当前服务暂不支持处理此类请求。」");
  assert.equal(unknownReqHtml.includes("允许一次"), false, "未知请求绝不得错误渲染「允许一次」审批按钮");

  // 3) Claude nativeQuestion.state === "submitted" 与目标后端离线禁用态
  const claudeSubmittedQ = projected.questions[0];
  assert.equal(claudeSubmittedQ.nativeQuestionSubmitted, true);
  const submittedQHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, { approvals: [], questions: [claudeSubmittedQ], mode: "card", onModeChange: noop }),
  );
  assert.ok(submittedQHtml.includes("回答已提交，等待 Claude 确认结果。"), "Claude submitted 态须展示「回答已提交，等待 Claude 确认结果。」");
  assert.ok(submittedQHtml.includes("提交中…"), "Claude submitted 态主按钮须显示「提交中…」");

  const offlineQHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [],
      questions: [{ id: "q-off", questions: [{ id: "q1", prompt: "离线问答" }] }],
      mode: "card",
      backendOnline: false,
      onModeChange: noop,
    }),
  );
  assert.ok(offlineQHtml.includes("连接恢复后可以提交回答。"), "问答离线态须显示「连接恢复后可以提交回答。」");

  const offlineApprovalHtml = renderToStaticMarkup(
    React.createElement(ApprovalDock, {
      approvals: [{ id: "ap-off", kind: "command", method: "item/commandExecution/requestApproval", title: "离线审批" }],
      questions: [],
      mode: "card",
      backendOnline: false,
      onModeChange: noop,
    }),
  );
  assert.ok(offlineApprovalHtml.includes("连接恢复后可以处理此请求。"), "审批离线态须显示「连接恢复后可以处理此请求。」");
});

/* ==================== LPK-approvals-03：审批与提问逻辑对齐回归测试（LP-0312 ~ LP-0594） ==================== */

function renderDockMarkup(ApprovalDock, props) {
  return renderToStaticMarkup(React.createElement(ApprovalDock, { approvals: [], questions: [], mode: "card", onModeChange: noop, ...props }));
}

// LP-0312：旧用例原样搬自 temp/logic-parity/ref/scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:3846「迟到的初始问答回执和换授权后的读取不能清除新记录」
test("LP-0312：迟到的初始问答回执和换授权后的读取不能清除新记录", async () => {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

  const seedQuestion = store => {
    store.getState().ingestProtocolRequests(
      "main",
      [
        {
          id: "question-a",
          method: "remote/requestUserInputAsync",
          params: { threadId: "thread-a", questions: [{ id: "question-field", question: "确认？" }] },
        },
      ],
      { partition: "async", threadId: "thread-a" },
    );
    return store.getState().owners.main.questions[0];
  };

  // 1) 挂起初始 submitAsyncQuestion 请求，在返回前写入新记录 receipt-new，验证迟到的初始回执完成/失败均不能覆盖或清除 receipt-new
  let finishInitial;
  let finishReplacement;
  let seq = 0;
  const receiptStore1 = createReceiptStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-a" });
  const rawQ1 = seedQuestion(receiptStore1);
  const controller1 = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: receiptStore1,
    transport: {
      randomId: () => (++seq === 1 ? "receipt-a" : "receipt-new"),
      requestJson: (reqPath, _body, opts) => {
        if (reqPath === "/api/action/answer" && opts?.idempotencyKey === "receipt-a") {
          return new Promise(res => {
            finishInitial = res;
          });
        }
        if (reqPath === "/api/action/answer" && opts?.idempotencyKey === "receipt-new") {
          return new Promise(res => {
            finishReplacement = res;
          });
        }
        return Promise.resolve({ requestId: "receipt-new", state: "pending" });
      },
    },
  });
  const submittingOld = controller1.submitAsyncQuestion("main", "thread-a", rawQ1, { "question-field": { answers: ["答案"] } });
  controller1.dismissAsyncQuestionReceipt("thread-a", "question-a");
  const submittingNew = controller1.submitAsyncQuestion("main", "thread-a", rawQ1, { "question-field": { answers: ["新答案"] } });
  finishInitial({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await submittingOld;
  const afterStaleComplete = controller1.listAsyncQuestionReceipts();
  assert.equal(afterStaleComplete.length, 1, "迟到的初始问答完成回执不得清除后来写入的 receipt-new");
  assert.equal(afterStaleComplete[0]?.receiptId, "receipt-new", "当前有效回执须完整保留为 receipt-new");
  finishReplacement({ requestId: "receipt-new", state: "pending" });
  await submittingNew;

  // 2) 换授权后迟到的回执读取不能清除记录（对应旧用例第 2、3 个断言）
  let finishRecovery;
  const recoveryCalls = [];
  const receiptStore2 = createReceiptStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-a" });
  const rawQ2 = seedQuestion(receiptStore2);
  const controller2 = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: receiptStore2,
    transport: {
      randomId: () => "receipt-a",
      requestJson: reqPath => {
        if (reqPath === "/api/action/answer") {
          return Promise.reject(Object.assign(new Error("timeout"), { status: 0 }));
        }
        recoveryCalls.push(reqPath);
        return new Promise(res => {
          finishRecovery = res;
        });
      },
    },
  });
  await controller2.submitAsyncQuestion("main", "thread-a", rawQ2, { "question-field": { answers: ["答案"] } });
  const recovery = controller2.recoverAsyncQuestionReceipts();
  assert.equal(recoveryCalls.length, 1, "核对回执应发起 1 次 /api/receipts 读取");
  receiptStore2.getState().resetForAuthChange();
  finishRecovery({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await recovery;
  assert.equal(controller2.listAsyncQuestionReceipts().length, 1, "换授权后迟到的回执读取不得清除记录");
});

// LP-0316：旧用例原样搬自 temp/logic-parity/ref/scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:4449「AGY 必填单选与 qN_other 保持共存不致校验死锁，且选项展示先去重再拆分说明并保留完整 aria-label」
test("LP-0316：AGY 必填单选与 qN_other 保持共存不致校验死锁，且选项展示先去重再拆分说明并保留完整 aria-label", async () => {
  const server = await getWorkspaceSsrServer();
  const { ElicitationFormCard, splitQuestionOptionDisplay } = await server.ssrLoadModule("/src/workspace/conversation/ElicitationFormCard.tsx");
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const model = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");

  const agyFields = [
    {
      id: "q1",
      question: "目标平台",
      kind: "singleSelect",
      required: true,
      options: [
        { value: "1", label: "(Recommended) 独立客户端 — 快速编译", description: "(Recommended) 独立客户端 — 快速编译" },
        { value: "2", label: "安装包 (Recommended)" },
      ],
    },
    { id: "q1_other", question: "Other", kind: "string", required: false },
  ];

  // 1) 选项展示先去重再拆分说明
  const parsedOpt0 = splitQuestionOptionDisplay(agyFields[0].options[0].label, agyFields[0].options[0].description);
  assert.deepEqual(parsedOpt0, { label: "独立客户端", description: "快速编译", recommended: true, recommendedPosition: "prefix" });

  // 2) ElicitationFormCard 渲染：必填 group 带 aria-required="true"，选项按钮保留完整 aria-label
  const html = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, {
      request: { id: "agy-form-1", method: "item/tool/requestUserInput", fields: agyFields },
      onCollapse: noop,
    }),
  );
  assert.ok(html.includes('aria-required="true"'), '必填字段组须设置 aria-required="true"');
  assert.ok(html.includes('aria-label="独立客户端（推荐），快速编译"'), "选项 0 须先去重再拆分说明并生成完整 aria-label");
  assert.ok(html.includes('aria-label="安装包（推荐）"'), "选项 1 须生成完整 aria-label");

  // 3) QuestionDeckCard 选项同样生成完整 aria-label
  const qHtml = renderDockMarkup(ApprovalDock, {
    questions: [
      {
        id: "q-aria",
        questions: [
          {
            id: "q1",
            prompt: "目标平台",
            options: [{ id: "1", label: "(Recommended) 独立客户端 — 快速编译", description: "(Recommended) 独立客户端 — 快速编译" }],
          },
        ],
      },
    ],
  });
  assert.ok(qHtml.includes('aria-label="独立客户端（推荐），快速编译"'), "QuestionDeckCard 选项按钮须同步保留完整 aria-label");

  // 4) 必填单选与 q1_other 配对保持共存不清空，校验提交同时保留 q1 与 q1_other
  const paired = model.pairElicitationFields(agyFields);
  assert.equal(paired.length, 1);
  assert.equal(paired[0].otherQuestion?.id, "q1_other");
  const validation = model.validateElicitationDraft(
    agyFields,
    new Map([
      ["q1", "1"],
      ["q1_other", "附加签名"],
    ]),
  );
  assert.equal(validation.ok, true);
  assert.deepEqual(validation.content, { q1: "1", q1_other: "附加签名" });
});

// LP-0442：按 6072e9be6 approval-deck-render.js:75-162,270-299 与 docs/product-standards/sessions/messaging.md#问答与审核弹窗停靠与输入区联动
test("LP-0442：收起胶囊单题/多题/多请求计数与审核身份前缀、无障碍标签及多请求切换条对齐", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) 单题单请求问答收起胶囊：默认标题「请回答当前问题」，不显示「已答 0/1」，带 aria-label="展开待回答：..." 与内部「展开卡片」按钮
  const singleEmptyQHtml = renderDockMarkup(ApprovalDock, {
    mode: "manual-collapse",
    questions: [{ id: "q-s1", questions: [{ id: "f1", prompt: "" }] }],
  });
  assert.ok(singleEmptyQHtml.includes("请回答当前问题"), "问答收起胶囊默认标题须为「请回答当前问题」");
  assert.equal(singleEmptyQHtml.includes("已答 0/1"), false, "单题单请求收起胶囊不得显示「已答 0/1」徽章");
  assert.ok(singleEmptyQHtml.includes('aria-label="展开待回答：请回答当前问题"'), "问答收起胶囊须设置 aria-label「展开待回答：…」");
  assert.ok(singleEmptyQHtml.includes('aria-label="展开卡片"'), "收起胶囊展开按钮须设置 aria-label「展开卡片」");

  // 2) 单题多请求问答收起胶囊：显示「项 1/2」（规范 docs/product-standards/sessions/messaging.md#问答与审核弹窗停靠与输入区联动）
  const singleMultiReqHtml = renderDockMarkup(ApprovalDock, {
    mode: "manual-collapse",
    questions: [{ id: "q-m1", questions: [{ id: "f1", prompt: "是否发布？" }] }],
    approvals: [{ id: "ap-m2", kind: "command", title: "运行构建" }],
  });
  assert.ok(singleMultiReqHtml.includes("项 1/2"), "单题多请求问答收起胶囊须展示「项 1/2」");

  // 3) 审核收起胶囊：按身份拼出「待审核 · 终端：」，默认标题「等待你的审核确认」，单请求不显示「待审批」，多请求显示「1/2」
  const singleApprovalPillHtml = renderDockMarkup(ApprovalDock, {
    mode: "manual-collapse",
    approvals: [{ id: "ap-1", kind: "command", title: "" }],
  });
  assert.ok(singleApprovalPillHtml.includes("待审核 · 终端：等待你的审核确认"), "审核收起胶囊须包含身份前缀与默认标题「等待你的审核确认」");
  assert.ok(singleApprovalPillHtml.includes('aria-label="展开待审核 · 终端：等待你的审核确认"'), "审核收起胶囊须带完整 aria-label");
  assert.equal(singleApprovalPillHtml.includes(">待审批<"), false, "单请求审核收起胶囊不应额外渲染独立「待审批」徽章");

  const multiApprovalPillHtml = renderDockMarkup(ApprovalDock, {
    mode: "manual-collapse",
    approvals: [
      { id: "ap-1", kind: "command", title: "执行命令" },
      { id: "ap-2", kind: "file", title: "修改文件" },
    ],
  });
  assert.ok(multiApprovalPillHtml.includes("1/2"), "多请求审核收起胶囊须展示「1/2」");

  // 4) 并发 >=2 请求多请求横向胶囊条：待处理 1/2、aria-label="待处理请求列表" 及品牌+题数短标签
  const multiStripHtml = renderDockMarkup(ApprovalDock, {
    mode: "card",
    questions: [
      {
        id: "q-strip-1",
        isAsync: true,
        questions: [
          { id: "f1", prompt: "第一题" },
          { id: "f2", prompt: "第二题" },
          { id: "f3", prompt: "第三题" },
        ],
      },
    ],
    approvals: [{ id: "ap-strip-2", kind: "command", title: "运行测试" }],
  });
  assert.ok(multiStripHtml.includes("待处理 1/2"), "多请求切换条须显示「待处理 1/2」");
  assert.ok(multiStripHtml.includes('aria-label="待处理请求列表"'), "多请求切换条须带 aria-label「待处理请求列表」");
  assert.ok(multiStripHtml.includes("1. Codex · 3题"), "问答短标签须按品牌+题数生成「1. Codex · 3题」");
  assert.ok(multiStripHtml.includes("2. 终端"), "审核短标签须按身份生成「2. 终端」");

  // LP-0442：非异步 Codex 问答（item/tool/requestUserInput）无 title 时也须按品牌生成「Codex · 3题」；
  // projectDockEntries 须按原始到达顺序保留请求次序；空标题命令审批收起胶囊回落「等待你的审核确认」而非「请求执行权限」
  const { projectDockEntries } = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const { createReceiptStore } = await server.ssrLoadModule("/src/stores/receiptStore.ts");
  const rs442 = createReceiptStore();
  rs442.getState().ingestProtocolRequests(
    "main",
    [
      {
        id: "q-442-first",
        method: "item/tool/requestUserInput",
        params: {
          questions: [
            { id: "q1", question: "一？" },
            { id: "q2", question: "二？" },
            { id: "q3", question: "三？" },
          ],
        },
      },
      { id: "ap-442-second", method: "item/commandExecution/requestApproval", params: { command: "" } },
    ],
    { threadId: "t-442" },
  );
  const owner442 = rs442.getState().owners.main;
  const projected442 = projectDockEntries(owner442.approvals, owner442.questions);
  assert.deepEqual(projected442.dockRequestOrder, ["q-442-first", "ap-442-second"], "LP-0442：dockRequestOrder 必须严格保持服务端 requests 到达顺序");
  const syncMultiStripHtml = renderDockMarkup(ApprovalDock, {
    approvals: projected442.approvals,
    questions: projected442.questions,
    requestOrder: projected442.dockRequestOrder,
  });
  assert.ok(syncMultiStripHtml.includes("1. Codex · 3题"), "LP-0442：同步 Codex 问答在多请求切换条中须显示「1. Codex · 3题」");
  const emptyCmdPillHtml = renderDockMarkup(ApprovalDock, {
    approvals: projected442.approvals,
    mode: "manual-collapse",
  });
  assert.ok(emptyCmdPillHtml.includes("待审核 · 终端：等待你的审核确认"), "LP-0442：空标题命令审批收起胶囊必须回落「等待你的审核确认」");
});

// LP-0443：按 6072e9be6 approval-deck-render.js:302-415
test("LP-0443：顶栏进度条整轨/单题/多题/超6题无障碍语义与收起问答/收起审核按钮标签对齐", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) 单题进度条与收起问答按钮（按 6072e9be6 approval-deck-render.js:328：title="共 1 题"，aria-label="第 1 题"）
  const singleQHtml = renderDockMarkup(ApprovalDock, {
    questions: [{ id: "q-1", questions: [{ id: "f1", prompt: "单题" }] }],
  });
  assert.ok(singleQHtml.includes('aria-label="当前第 1 题，共 1 题"'), "进度轨须带「当前第 1 题，共 1 题」");
  assert.ok(
    singleQHtml.includes('title="共 1 题"') && singleQHtml.includes('aria-label="第 1 题"'),
    "LP-0443：单题进度段须设 title=「共 1 题」与 aria-label=「第 1 题」",
  );
  assert.ok(singleQHtml.includes('aria-label="收起问答"'), "问答卡片收起按钮须为「收起问答」");

  // 2) 多题进度段区分已作答与未作答（title 区分已作答/未作答，aria-label 为「第 X 题」）
  const multiQHtml = renderDockMarkup(ApprovalDock, {
    questions: [
      {
        id: "q-3",
        isAsync: true,
        questions: [
          { id: "f1", prompt: "题 1", options: [{ id: "a", label: "A" }] },
          { id: "f2", prompt: "题 2" },
          { id: "f3", prompt: "题 3" },
        ],
      },
    ],
  });
  assert.ok(multiQHtml.includes('aria-label="当前第 1 题，共 3 题"'), "多题进度轨须标明当前题号与总题数");
  assert.ok(
    multiQHtml.includes('title="第 1 题（已作答）"') && multiQHtml.includes('aria-label="第 1 题"'),
    "LP-0443：第 1 题进度段须设 title 已作答与 aria-label=「第 1 题」",
  );
  assert.ok(
    multiQHtml.includes('title="第 2 题（未作答）"') && multiQHtml.includes('aria-label="第 2 题"'),
    "LP-0443：第 2 题进度段须设 title 未作答与 aria-label=「第 2 题」",
  );

  // 3) >6 题连续进度轨
  const sevenQHtml = renderDockMarkup(ApprovalDock, {
    questions: [{ id: "q-7", questions: Array.from({ length: 7 }, (_, i) => ({ id: `f${i + 1}`, prompt: `题 ${i + 1}` })) }],
  });
  assert.ok(sevenQHtml.includes('title="当前第 1 / 7 题"'), "连续进度轨须设置 title「当前第 1 / 7 题」");

  // 4) 审核卡片收起按钮
  const approvalHtml = renderDockMarkup(ApprovalDock, {
    approvals: [{ id: "ap-c", kind: "command", title: "审批" }],
  });
  assert.ok(approvalHtml.includes('aria-label="收起审核"'), "审核卡片收起按钮须为「收起审核」");
});

// LP-0444：按 6072e9be6 approval-deck-render.js:836-838
test("LP-0444：非末题「下一题」主按钮设置目标题号无障碍标签「进入下一题（第 X / Y 题）」", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const html = renderDockMarkup(ApprovalDock, {
    questions: [
      {
        id: "q-step",
        questions: [
          { id: "f1", prompt: "题 1", options: [{ id: "a", label: "A" }] },
          { id: "f2", prompt: "题 2", options: [{ id: "b", label: "B" }] },
          { id: "f3", prompt: "题 3", options: [{ id: "c", label: "C" }] },
        ],
      },
    ],
  });
  assert.ok(html.includes('aria-label="进入下一题（第 2 / 3 题）"'), "非末题「下一题」按钮须设置具体目标题号 aria-label");
});

// LP-0451：按 6072e9be6 approval-state.js:158-175,315-343
test("LP-0451：命令审批展开/收起按钮无障碍标签与阻塞审批 confirming 态「正在确认操作结果。」「核对状态」恢复入口", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { recheckBlockingApprovalStatus } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalActionParts.tsx");
  const { registerActions } = await server.ssrLoadModule("/src/protocol/core/actions.ts");

  const longCmd = "git status --short && npm run test:all && " + "echo ".repeat(30);
  // 1) 命令展开按钮带 aria-label="展开完整命令" 与 title="展开完整命令"
  const cmdHtml = renderDockMarkup(ApprovalDock, {
    approvals: [{ id: "ap-cmd", kind: "command", title: "运行长命令", command: longCmd }],
  });
  assert.ok(cmdHtml.includes('aria-label="展开完整命令"') && cmdHtml.includes('title="展开完整命令"'), "命令折叠按钮须设置「展开完整命令」标签");

  // 2) confirming 态渲染「正在确认操作结果。」与「核对状态」（在线可点、离线禁用）；submitting 态不渲染「核对状态」
  const confirmingOnlineHtml = renderDockMarkup(ApprovalDock, {
    approvals: [{ id: "ap-conf", kind: "command", title: "确认中审批", status: "confirming" }],
    backendOnline: true,
  });
  assert.ok(confirmingOnlineHtml.includes("正在确认操作结果。"), "confirming 态须展示「正在确认操作结果。」");
  assert.ok(
    confirmingOnlineHtml.includes("核对状态") && confirmingOnlineHtml.includes('aria-label="重新读取原生待处理状态"'),
    "confirming 态须提供「核对状态」按钮",
  );
  const confirmingOfflineHtml = renderDockMarkup(ApprovalDock, {
    approvals: [{ id: "ap-conf-off", kind: "command", title: "离线确认中审批", status: "confirming" }],
    backendOnline: false,
  });
  assert.match(confirmingOfflineHtml, /<button[^>]*disabled=""[^>]*aria-label="重新读取原生待处理状态"/, "离线时「核对状态」按钮须禁用");

  const submittingHtml = renderDockMarkup(ApprovalDock, {
    approvals: [{ id: "ap-sub", kind: "command", title: "提交中审批", status: "submitting" }],
    backendOnline: true,
  });
  assert.equal(submittingHtml.includes("核对状态"), false, "普通 submitting 在途态不得显示「核对状态」按钮");

  // 3) 点击「核对状态」经 reloadThread 重新读取原生待处理状态
  let reloaded = 0;
  registerActions({
    reloadThread: async () => {
      reloaded += 1;
    },
  });
  await recheckBlockingApprovalStatus();
  assert.equal(reloaded, 1, "「核对状态」须调用 reloadThread 重读原生待处理状态");

  // 4) LP-0451：重读 /api/read/thread 返回相同未结案审批请求时，receiptStore 必须保留本地 confirming 态不重置为 pending
  const { createReceiptStore } = await server.ssrLoadModule("/src/stores/receiptStore.ts");
  const rs451 = createReceiptStore();
  rs451.getState().ingestProtocolRequests("main", [{ id: "ap-keep-conf", method: "item/commandExecution/requestApproval", params: { command: "echo hi" } }], {
    threadId: "t-451",
    requestsEpoch: "ep-1",
    requestsRevision: 1,
  });
  const baseOwner = rs451.getState().owners.main;
  rs451.getState().setApprovalsAndQuestions("main", {
    approvals: baseOwner.approvals.map(a => ({ ...a, status: "confirming" })),
    questions: baseOwner.questions,
  });
  // 重读同一未结案请求（revision 推进）
  rs451.getState().ingestProtocolRequests("main", [{ id: "ap-keep-conf", method: "item/commandExecution/requestApproval", params: { command: "echo hi" } }], {
    threadId: "t-451",
    requestsEpoch: "ep-1",
    requestsRevision: 2,
  });
  assert.equal(
    rs451.getState().owners.main.approvals.find(a => a.id === "ap-keep-conf")?.status,
    "confirming",
    "LP-0451：重读线程返回同一未结案审批时必须保留 confirming 态，防止「核对状态」按钮消失",
  );
});

// LP-0453：按 6072e9be6 approvals.js:91-94,132-209
test("LP-0453：异步问答提交中「提交中…」、只读/离线展示、空题回退标题「Codex 需要你回答」与提交态优先级对齐", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) 提交中（非跳过）显示「提交中…」
  const submittingHtml = renderDockMarkup(ApprovalDock, {
    questions: [{ id: "q-sub", isAsync: true, status: "submitting", questions: [{ id: "f1", prompt: "是否继续？" }] }],
  });
  assert.ok(submittingHtml.includes("提交中…"), "异步问答提交中主按钮须显示「提交中…」");

  // 2) 只读与离线均保留问答内容并展示对应状态说明（只读隐藏操作按钮）
  const readOnlyHtml = renderDockMarkup(ApprovalDock, {
    readOnly: true,
    questions: [{ id: "q-ro", isAsync: true, questions: [{ id: "f1", prompt: "只读查看题干" }] }],
  });
  assert.ok(readOnlyHtml.includes("只读查看题干"), "只读态仍须展示异步问答内容供查看");
  assert.ok(readOnlyHtml.includes("此设备没有问答回复权限，请使用有权限的远程设备处理。"), "只读态须提示无权说明");
  assert.equal(readOnlyHtml.includes("提交回答"), false, "只读态须隐藏操作按钮");

  const offlineHtml = renderDockMarkup(ApprovalDock, {
    backendOnline: false,
    questions: [{ id: "q-off", isAsync: true, questions: [{ id: "f1", prompt: "离线查看题干" }] }],
  });
  assert.ok(offlineHtml.includes("连接恢复后可以提交回答。"), "离线态须提示「连接恢复后可以提交回答。」");

  // 3) 无题目字段的异步问答回退展示「Codex 需要你回答」，并禁用跳过与提交按钮
  const emptyAsyncHtml = renderDockMarkup(ApprovalDock, {
    questions: [{ id: "q-empty", isAsync: true, allowSkip: true, questions: [] }],
  });
  assert.ok(emptyAsyncHtml.includes("Codex 需要你回答"), "异步问答空字段回退头部须显示「Codex 需要你回答」");
  assert.match(emptyAsyncHtml, /<button[^>]*disabled=""[^>]*aria-label="跳过此次问答"/, "异步问答无题时跳过按钮须禁用");
  assert.match(emptyAsyncHtml, /<button[^>]*disabled=""[^>]*aria-label="提交问答选择"/, "异步问答无题时提交按钮须禁用");

  // 4) submissionState="unknown" 优先于 readOnly 展示「正在确认回答结果。」，但只读下不暴露查回执/解锁按钮
  const roUnknownHtml = renderDockMarkup(ApprovalDock, {
    readOnly: true,
    questions: [{ id: "q-ro-unk", isAsync: true, submissionState: "unknown", hasLocalReceipt: true, questions: [{ id: "f1", prompt: "题干" }] }],
  });
  assert.ok(roUnknownHtml.includes("正在确认回答结果。"), "unknown 提交态文案须优先于只读提示");
  assert.equal(roUnknownHtml.includes("查回执"), false, "只读态不得暴露「查回执」操作按钮");
});

// LP-0594：按 6072e9be6 elicitation-form.js:380-425,585-625
test("LP-0594：可折叠其他回答清除按钮 title/aria-label 对齐「收起并清空」，结构化 Elicitation 校验失败自动滚入聚焦并 toast 提示", async () => {
  const server = await getWorkspaceSsrServer();
  const { ElicitationFormCard, focusInvalidElicitationField } = await server.ssrLoadModule("/src/workspace/conversation/ElicitationFormCard.tsx");
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) ElicitationFormCard 其他回答清除按钮带 title="收起并清空" 与 aria-label="收起并清空"
  const elHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, {
      request: {
        id: "el-other-1",
        fields: [
          { id: "q1", question: "部署模式", kind: "singleSelect", required: false, options: [{ value: "a", label: "方案 A" }] },
          { id: "q1_other", question: "Other", kind: "string", required: false, hasDefault: true, defaultValue: "自定义方案" },
        ],
      },
      onCollapse: noop,
    }),
  );
  assert.ok(elHtml.includes('title="收起并清空"') && elHtml.includes('aria-label="收起并清空"'), "ElicitationFormCard 其他回答清除按钮须带「收起并清空」");

  // 2) QuestionDeckParts 源码中自定义回答清除按钮同样带 title="收起并清空" 与 aria-label="收起并清空"
  const partsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QuestionDeckParts.tsx"), "utf8");
  assert.match(partsSrc, /title="收起并清空"/, "QuestionDeckParts 清除按钮须带 title「收起并清空」");
  assert.match(partsSrc, /aria-label="收起并清空"/, "QuestionDeckParts 清除按钮须带 aria-label「收起并清空」");

  // 3) 结构化 Elicitation 校验失败须自动滚入/聚焦出错字段（含配对 *_other 回溯主字段）并弹出 toast 提示
  let scrolled = false;
  let focused = false;
  const mockControl = {
    disabled: false,
    focus: () => {
      focused = true;
    },
  };
  const mockFieldEl = {
    scrollIntoView: () => {
      scrolled = true;
    },
    querySelectorAll: () => [mockControl],
  };
  const mockCard = {
    querySelector: sel => (sel === '[data-elicitation-field="q2"]' ? mockFieldEl : null),
  };
  const jumped = focusInvalidElicitationField(
    mockCard,
    [
      { question: { id: "q1" }, otherQuestion: null },
      { question: { id: "q2" }, otherQuestion: { id: "q2_other" } },
    ],
    "q2_other",
  );
  assert.equal(jumped, true, "出错字段定位须支持配对 *_other 回溯至所属字段容器");
  assert.equal(scrolled, true, "校验失败须自动将出错字段滚入可视区");
  assert.equal(focused, true, "校验失败须自动聚焦出错字段内首个可用控件");

  const elSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ElicitationFormCard.tsx"), "utf8");
  assert.match(elSrc, /showToast\(validation\.firstErrorMessage,\s*\{\s*variant:\s*"error"\s*\}\)/, "结构化校验失败须调用 showToast 提示首个错误");
  assert.ok(
    renderDockMarkup(ApprovalDock, { elicitations: [{ id: "el-btn", fields: [{ id: "x", question: "X", kind: "string", required: true }] }] }).includes(
      "取消问答",
    ),
  );
});

/* ==================== LPK-composer-dock-01：输入区与审批停靠逻辑对齐回归测试（LP-0241 / LP-0467 / LP-0480 / LP-0482 / LP-0490） ==================== */

// LP-0490：按 6072e9be6 features/composer/creation-state.js:31-63（C8-0093 / commit b33a903ae）
test("LP-0490：新建会话项目选择器复用 buildWorkspaceProjectOptions，过滤无效与合成项目、空名兜底 id、重名拼 roots 并支持已保存项目回退", async () => {
  const server = await getWorkspaceSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
  assert.equal(typeof bannersMod.buildNewChatProjectSelectOptions, "function", "必须导出 buildNewChatProjectSelectOptions 复用 buildWorkspaceProjectOptions");

  const options = bannersMod.buildNewChatProjectSelectOptions(
    [
      null,
      { id: "", name: "无效空ID" },
      { id: "syn-1", name: "App", synthetic: true, cwd: "/tmp/history" },
      { id: "p-1", name: "App", roots: ["/repo/a", "/repo/a-sub"] },
      { id: "p-2", name: "App", cwd: "/repo/b" },
      { id: "p-no-name", name: "", path: "/repo/noname" },
    ],
    "p-saved-missing",
  );
  const values = options.map(o => o.value);
  assert.equal(values.includes("syn-1"), false, "必须过滤 synthetic 历史工作目录");
  assert.equal(values.includes(""), false, "必须过滤无 id 无效项目项");
  const p1 = options.find(o => o.value === "p-1");
  const p2 = options.find(o => o.value === "p-2");
  const pNoName = options.find(o => o.value === "p-no-name");
  const noneOpt = options.find(o => o.value === bannersMod.NO_PROJECT_OPTION_VALUE);
  const fallbackOpt = options.find(o => o.value === "p-saved-missing");
  assert.equal(p1?.description, "/repo/a · /repo/a-sub", "重名项目须按 roots.join(' · ') 生成副标题");
  assert.equal(p2?.description, "/repo/b", "重名项目无 roots 时回退 cwd");
  assert.equal(p1?.searchLabelOnly, true, "项目选项须设置 searchLabelOnly=true");
  assert.equal(pNoName?.label, "p-no-name", "项目 name 为空时须兜底展示 project.id");
  assert.equal(noneOpt?.pinned, "footer", "「不在项目中工作」须固定在 footer");
  assert.equal(fallbackOpt?.label, "p-saved-missing（已保存项目）", "已选项目不在列表时须补齐已保存项目回退项");

  const html = renderToStaticMarkup(
    React.createElement(bannersMod.NewChatCreationBar, {
      projects: [
        { id: "syn-2", name: "历史目录", synthetic: true },
        { id: "proj-fallback-id", name: "" },
      ],
      selectedProjectId: "proj-fallback-id",
      instances: [],
      selectedInstanceId: "",
    }),
  );
  assert.ok(html.includes("proj-fallback-id"), "选中空名称项目时触发器须兜底展示 project.id");
  assert.equal(html.includes("历史目录"), false, "渲染层不得展示 synthetic 历史目录");

  // 真实生产投影链：projectSidebarData 必须保留原始 id/name/synthetic/roots/cwd，不可提前清洗改写导致下游 buildNewChatProjectSelectOptions 失效
  const projMod = await server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts");
  const projected = projMod.projectSidebarData({
    projects: [
      { id: "", name: "无效空ID", cwd: "/tmp/empty", threads: [] },
      { id: "syn-raw", name: "合成目录", synthetic: true, cwd: "/tmp/syn", threads: [] },
      { id: "dup-a", name: "Dup", roots: ["/r/a", "/r/a2"], cwd: "/r/a", threads: [] },
      { id: "dup-b", name: "Dup", cwd: "/r/b", threads: [] },
      { id: "noname-raw", name: "", cwd: "/r/noname", threads: [] },
    ],
    pinned: [],
    threads: [],
  });
  const fromProjected = bannersMod.buildNewChatProjectSelectOptions(projected.projects);
  assert.equal(
    fromProjected.some(o => o.value === "syn-raw"),
    false,
    "经 projectSidebarData 后仍必须过滤 synthetic 历史目录",
  );
  assert.equal(
    fromProjected.some(o => o.label === "无效空ID"),
    false,
    "经 projectSidebarData 后仍必须过滤空 id 无效项目",
  );
  assert.equal(fromProjected.find(o => o.value === "noname-raw")?.label, "noname-raw", "经 projectSidebarData 后空名项目仍须兜底显示 project.id");
  assert.equal(
    fromProjected.find(o => o.value === "dup-a")?.description,
    "/r/a · /r/a2",
    "经 projectSidebarData 后重名项目须按 roots.join(' · ') 显示多根路径",
  );
  assert.equal(fromProjected.find(o => o.value === "dup-b")?.description, "/r/b", "经 projectSidebarData 后无 roots 重名项目须回退 cwd");

  // 真实侧栏同步链：sidebarController.loadSidebar -> toSessionSidebarState 必须透传 roots 与 synthetic
  const sidebarMod = await server.ssrLoadModule("/src/workspace/runtime/sidebarController.ts");
  const storesMod = await server.ssrLoadModule("/src/stores/index.ts");
  const sessionStore = storesMod.useSessionStore;
  sessionStore.getState().reset();
  const sidebarStore = storesMod.createSidebarStore();
  const threadLiveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore();
  sessionStore.getState().syncFromCoreState({ authenticated: true, connected: true, deviceId: "dev-lp0490" });
  const sbCtrl = sidebarMod.createSidebarController({
    transport: {
      request: async reqPath => {
        if (reqPath === "/api/read/sidebar") {
          return {
            projects: [
              { id: "syn-sb", name: "App", synthetic: true, cwd: "/tmp/syn", threads: [] },
              { id: "dup-sb-1", name: "App", roots: ["/repo/x", "/repo/y"], cwd: "/repo/x", threads: [] },
              { id: "dup-sb-2", name: "App", cwd: "/repo/z", threads: [] },
            ],
            recent: [],
            pinnedThreads: [],
          };
        }
        return {};
      },
      getAuthScope: () => "scope-lp0490",
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      randomId: () => "id-lp0490",
      isReadOnly: () => false,
    },
    sessionStore,
    sidebarStore,
    threadLiveStore,
    receiptStore,
  });
  await sbCtrl.loadSidebar({ fresh: true });
  const syncedProjects = sessionStore.getState().sidebar.projects;
  const synEntry = syncedProjects.find(p => p.id === "syn-sb");
  const dupEntry = syncedProjects.find(p => p.id === "dup-sb-1");
  assert.equal(synEntry?.synthetic, true, "LP-0490：toSessionSidebarState 必须保留 synthetic 字段");
  assert.deepEqual(dupEntry?.roots, ["/repo/x", "/repo/y"], "LP-0490：toSessionSidebarState 必须保留 roots 数组");
  sbCtrl.dispose();
});

// LP-0467：按 6072e9be6 features/composer/composer-dom.js:21-168（C3-0052~0057 / C4-0189~0190 / C10-0212 / C5-0023）
test("LP-0467：项目搜索聚焦按平台分支判定、清除项目归焦、排队与目标区 aria-label 及动态 promptAriaLabel", async () => {
  const server = await getWorkspaceSsrServer();
  const bannersMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerBanners.tsx");
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  assert.equal(typeof bannersMod.shouldFocusProjectSearchOnOpen, "function", "必须导出 shouldFocusProjectSearchOnOpen 按平台区分是否自动聚焦项目搜索框");

  const prevWindow = globalThis.window;
  const prevElvesClient = globalThis.__ELVES_CLIENT__;
  const prevAndroid = globalThis.ElvesAndroid;
  try {
    // 1) Android 容器禁止自动聚焦搜索框
    globalThis.ElvesAndroid = { postMessage: noop };
    globalThis.__ELVES_CLIENT__ = { open: noop };
    globalThis.window = { ElvesAndroid: globalThis.ElvesAndroid, matchMedia: () => ({ matches: true }) };
    assert.equal(bannersMod.shouldFocusProjectSearchOnOpen(), false, "Android 容器必须禁止项目选择器自动聚焦搜索框");

    // 2) 移动 OS 网页与窄屏手机网页禁止自动聚焦搜索框（UI-045 单一真源）
    delete globalThis.ElvesAndroid;
    delete globalThis.__ELVES_CLIENT__;
    globalThis.window = {
      innerWidth: 390,
      navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile" },
      matchMedia: () => ({ matches: false }),
    };
    assert.equal(bannersMod.shouldFocusProjectSearchOnOpen(), false, "移动端网页必须禁止项目选择器自动聚焦搜索框");

    // 3) Elves Windows 客户端允许自动聚焦搜索框（即使主机上报粗指针）
    globalThis.__ELVES_CLIENT__ = { open: noop };
    globalThis.window = { innerWidth: 1440, matchMedia: () => ({ matches: true }) };
    assert.equal(bannersMod.shouldFocusProjectSearchOnOpen(), true, "Elves 本机客户端必须允许项目选择器自动聚焦搜索框");

    // 4) 宽屏桌面浏览器允许自动聚焦搜索框（即使主机上报粗指针）
    delete globalThis.__ELVES_CLIENT__;
    globalThis.window = { innerWidth: 1440, navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }, matchMedia: () => ({ matches: true }) };
    assert.equal(bannersMod.shouldFocusProjectSearchOnOpen(), true, "宽屏桌面浏览器必须允许项目选择器自动聚焦搜索框");
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevElvesClient === undefined) delete globalThis.__ELVES_CLIENT__;
    else globalThis.__ELVES_CLIENT__ = prevElvesClient;
    if (prevAndroid === undefined) delete globalThis.ElvesAndroid;
    else globalThis.ElvesAndroid = prevAndroid;
  }

  // 5) 清除按钮归焦 + ConversationDockStage 排队/目标区域 aria-label="排队消息" / "会话目标"
  const bannersSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerBanners.tsx"), "utf8");
  assert.doesNotMatch(bannersSrc, /^\s+focusSearchOnOpen\s*$/m, "NewChatCreationBar 不得无条件写死 focusSearchOnOpen");
  assert.match(
    bannersSrc,
    /focusSearchOnOpen=\{shouldFocusProjectSearchOnOpen\(\)\}/,
    "NewChatCreationBar 必须通过 shouldFocusProjectSearchOnOpen() 计算 focusSearchOnOpen",
  );
  assert.match(bannersSrc, /projectControlRef/, "点击清除项目按钮后须通过容器 ref 将焦点归还至 #project-select");

  const dockHtml = renderToStaticMarkup(
    React.createElement(ConversationDockStage, {
      props: {
        pane: {
          paneId: "main-pane",
          paneKind: "main",
          backend: "codex",
          threadId: "t-dock-aria",
          capabilities: {
            canSend: true,
            canApprove: true,
            canSwitchModel: true,
            canSwitchReasoningEffort: true,
            canSwitchPermissionMode: true,
            canManageAttachments: true,
            canUseSkills: true,
            canUseGoalAndSchedule: true,
            readOnly: false,
          },
        },
        queuedMessages: [{ id: "q1", text: "排队项 1", status: "queued" }],
        activeGoal: { id: "g1", title: "推进目标", status: "active" },
      },
      currentDockMode: "card",
      updateDockMode: noop,
      dispatchDockEvent: noop,
      effectiveApprovals: [],
      effectiveQuestions: [],
      effectiveElicitations: [],
      hasActiveDock: false,
      compactComposerForDock: false,
      onSubmitPrompt: noop,
      onPreviewAttachmentImage: noop,
    }),
  );
  assert.ok(dockHtml.includes('aria-label="排队消息"'), '排队消息容器须提供 aria-label="排队消息"');
  assert.ok(dockHtml.includes('aria-label="会话目标"'), '会话目标容器须提供 aria-label="会话目标"');

  const composerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  assert.match(composerSrc, /resolveComposerPromptAriaLabel/, "PromptComposer 须动态同步主/侧边编辑器 aria-label");
});

// LP-0480：按 6072e9be6 features/composer/composer-view-model.js:397-422（C3-0066 / C3-0067）
test("LP-0480：压缩执行中空输入显示停止压缩、有输入可入原生队列、旧 Claude print 保持停止，排队撤回编辑空草稿不误显停止", async () => {
  const server = await getWorkspaceSsrServer();
  const vmMod = await server.ssrLoadModule("/src/workspace/conversation/composerViewModel.ts");
  const { PromptComposer } = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof vmMod.resolveComposerPrimaryAction, "function", "必须导出 resolveComposerPrimaryAction 统一推导 send/stop/sending");

  // 1) 上下文压缩执行中：空输入 -> stop；有输入 -> send（原生队列）
  assert.equal(vmMod.resolveComposerPrimaryAction({ backend: "codex", compacting: true, hasSendableInput: false, hasThread: true }), "stop");
  assert.equal(vmMod.resolveComposerPrimaryAction({ backend: "codex", compacting: true, hasSendableInput: true, hasThread: true }), "send");
  // 2) 旧 Claude print 会话（claudeNativeQueue: false）：运行中即使有输入也保留 stop
  assert.equal(
    vmMod.resolveComposerPrimaryAction({ backend: "claude", active: true, claudeNativeQueue: false, hasSendableInput: true, hasThread: true }),
    "stop",
  );
  // 3) 撤回排队消息到输入框编辑（editingQueued: true）：即使运行中且清空草稿为空，绝不误显 stop
  assert.equal(vmMod.resolveComposerPrimaryAction({ backend: "codex", active: true, editingQueued: true, hasSendableInput: false, hasThread: true }), "send");
  // 4) 目标模式或新建无会话不误显 stop；有在途待确认回执且运行中保留 stop
  assert.equal(vmMod.resolveComposerPrimaryAction({ backend: "codex", active: true, goalMode: true, hasSendableInput: false, hasThread: true }), "send");
  assert.equal(vmMod.resolveComposerPrimaryAction({ backend: "codex", active: true, hasSendableInput: false, hasThread: false }), "send");
  assert.equal(
    vmMod.resolveComposerPrimaryAction({ backend: "codex", active: true, hasSendableInput: true, hasPendingReceipt: true, hasThread: true }),
    "stop",
  );

  const baseCaps = {
    canSend: true,
    canApprove: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canManageAttachments: true,
    canUseSkills: true,
    canUseGoalAndSchedule: true,
    readOnly: false,
  };
  // SSR 1: 压缩中空输入 -> 显示「停止压缩」且 data-action="stop"
  const compactEmptyHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: noop,
      compacting: true,
      confirmedRunning: false,
    }),
  );
  assert.ok(compactEmptyHtml.includes('data-action="stop"'), '压缩中空输入主按钮须为 data-action="stop"');
  assert.ok(compactEmptyHtml.includes('aria-label="停止压缩"'), '压缩中空输入主按钮须显示 aria-label="停止压缩"');

  // SSR 2: 压缩中有正文 -> Codex 进入原生队列发送态（非 stop）
  const compactWithTextHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "压缩完请继续",
      onTextChange: noop,
      compacting: true,
      confirmedRunning: false,
    }),
  );
  assert.equal(compactWithTextHtml.includes('data-action="stop"'), false, "压缩中有输入时 Codex 不得显示停止按钮");
  assert.ok(compactWithTextHtml.includes("发送到原生消息队列"), "压缩中有输入时须提示发送到原生消息队列");

  // SSR 3: 运行中撤回排队消息并清空草稿 -> 沿用普通「发送消息」，不得误显停止
  const editingQueuedEmptyHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: noop,
      confirmedRunning: true,
      editingQueued: true,
    }),
  );
  assert.equal(editingQueuedEmptyHtml.includes('data-action="stop"'), false, "撤回排队消息编辑清空草稿时绝不得误显停止按钮");
  assert.ok(editingQueuedEmptyHtml.includes('aria-label="发送消息"'), "排队取回编辑空草稿须沿用普通「发送消息」按钮");
});

// LP-0482：按 6072e9be6 features/composer/composer-view-model.js:580-620（C4-0239 / C3-0068 / C3-0069）
test("LP-0482：删除锁定 sendTitle、队列编辑/执行中独立 modelBtnDisabled 与后台任务统一 placeholder 前缀", async () => {
  const server = await getWorkspaceSsrServer();
  const vmMod = await server.ssrLoadModule("/src/workspace/conversation/composerViewModel.ts");
  const { PromptComposer } = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof vmMod.resolveModelButtonDisabled, "function", "必须导出 resolveModelButtonDisabled 独立计算模型按钮禁用态");
  assert.equal(typeof vmMod.withBackgroundTaskPlaceholder, "function", "必须导出 withBackgroundTaskPlaceholder 统一拼接后台任务前缀");

  // 1) C3-0068 modelBtnDisabled 独立规则
  assert.equal(
    vmMod.resolveModelButtonDisabled({ readOnly: false, deleting: false, editingQueued: true, connected: true, sending: false }),
    false,
    "在线队列编辑期间仍允许选择后续模型",
  );
  assert.equal(
    vmMod.resolveModelButtonDisabled({ readOnly: false, deleting: false, editingQueued: false, connected: false, sending: false }),
    false,
    "非编辑态断线时不应误禁模型按钮（仅编辑中断线/在途才禁）",
  );
  assert.equal(
    vmMod.resolveModelButtonDisabled({ readOnly: false, deleting: false, editingQueued: true, connected: false, sending: false }),
    true,
    "队列编辑且断线时应禁用模型按钮",
  );
  assert.equal(
    vmMod.resolveModelButtonDisabled({ readOnly: false, deleting: false, editingQueued: true, connected: true, sending: true }),
    true,
    "队列编辑提交在途时应禁用模型按钮",
  );
  assert.equal(vmMod.resolveModelButtonDisabled({ readOnly: true, deleting: false, editingQueued: false, connected: true, sending: false }), true);
  assert.equal(vmMod.resolveModelButtonDisabled({ readOnly: false, deleting: true, editingQueued: false, connected: true, sending: false }), true);

  // 2) C3-0069 withBackgroundTaskPlaceholder
  assert.equal(vmMod.withBackgroundTaskPlaceholder("给 Codex 发送消息…", true), "后台任务执行中，给 Codex 发送消息…");
  assert.equal(vmMod.withBackgroundTaskPlaceholder("后台任务执行中，已加前缀", true), "后台任务执行中，已加前缀");
  assert.equal(vmMod.withBackgroundTaskPlaceholder("给 Codex 发送消息…", false), "给 Codex 发送消息…");

  const baseCaps = {
    canSend: true,
    canApprove: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canManageAttachments: true,
    canUseSkills: true,
    canUseGoalAndSchedule: true,
    readOnly: false,
  };
  // SSR 1: deleting -> sendTitle 为删除锁定专用文案（C4-0239）
  const deletingHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "hello",
      onTextChange: noop,
      deleting: true,
    }),
  );
  assert.ok(
    deletingHtml.includes('title="此会话正在删除或待核对删除结果，可在侧栏菜单核对"'),
    "删除锁定态发送按钮 title 须为「此会话正在删除或待核对删除结果，可在侧栏菜单核对」",
  );

  // SSR 2: 显式传入 placeholder 且存在后台任务（非新建）-> 仍统一加「后台任务执行中，」前缀（C3-0069）
  const bgPlaceholderHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: noop,
      placeholder: "自定义输入提示…",
      hasBackgroundTasks: true,
      creating: false,
    }),
  );
  assert.ok(
    bgPlaceholderHtml.includes('placeholder="后台任务执行中，自定义输入提示…"'),
    "存在后台任务时即使用自定义 placeholder 也须加「后台任务执行中，」前缀",
  );

  // SSR 3: 离线非编辑态仍允许打开模型按钮（验证 PromptComposer 使用 modelBtnDisabled 而非全量 isDisabled）
  const offlineModelHtml = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: noop,
      connected: false,
      models: [{ id: "gpt-5", displayName: "GPT-5" }],
      selectedModelId: "gpt-5",
    }),
  );
  assert.doesNotMatch(offlineModelHtml, /data-role="composer-model-trigger"[^>]*disabled=""/, "非编辑态离线时模型选择按钮不应随 isDisabled 误禁用");
});

// LP-0241：旧用例搬自 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:1272,2856,2971,5034,5225
test("LP-0241：审批卡三态联动与 overlay-coordinator Esc 仲裁、紧凑编辑器聚焦/过渡锁及问答预设与自由回答互斥收起", async () => {
  const server = await getWorkspaceSsrServer();
  const helpersMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  const questionMod = await server.ssrLoadModule("/src/workspace/conversation/QuestionDeckCard.tsx");
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) C2-1218：overlay-coordinator 注册 approval-composer-focus（escPriority=55，拒 outside 与 dialog[open]，Esc 失焦复位 card）与外部点击拖选保护
  assert.equal(typeof helpersMod.createApprovalComposerFocusOverlayDescriptor, "function", "必须导出 createApprovalComposerFocusOverlayDescriptor");
  assert.equal(typeof helpersMod.blurPromptForApproval, "function", "必须导出 blurPromptForApproval");
  assert.equal(typeof helpersMod.shouldRestoreApprovalFromMessageClick, "function", "必须导出 shouldRestoreApprovalFromMessageClick");

  let mode = "composer-focus";
  let openDialog = null;
  let blurCalls = 0;
  let blurringFlagSeen = false;
  const fakePrompt = {
    isConnected: true,
    disabled: false,
    _approvalBlurring: false,
    blur() {
      blurCalls += 1;
      blurringFlagSeen = this._approvalBlurring === true;
    },
  };
  const fakeDoc = {
    activeElement: fakePrompt,
    querySelector: sel => (sel === "dialog[open]" ? openDialog : null),
  };
  const desc = helpersMod.createApprovalComposerFocusOverlayDescriptor({
    paneId: "pane-af-1",
    isOpen: () => mode === "composer-focus",
    getPromptElement: () => fakePrompt,
    getDocument: () => fakeDoc,
    onRestoreCard: () => {
      mode = "card";
    },
  });
  assert.equal(desc.kind, "approval-composer-focus");
  assert.equal(desc.escPriority, 55, "approval-composer-focus 的 escPriority 须为 55");
  assert.equal(desc.close("outside"), false, "approval-composer-focus 必须拒绝 outside 点击关闭");
  openDialog = { id: "dlg-1" };
  assert.equal(desc.close("escape"), false, "存在 dialog[open] 时 approval-composer-focus 不得拦截 Esc");
  openDialog = null;
  let prevented = false;
  let stopped = false;
  assert.equal(
    desc.close("escape", {
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    }),
    true,
    "无模态框时 Esc 须消费事件并恢复 card",
  );
  assert.equal(prevented && stopped, true);
  assert.equal(mode, "card", "Esc 必须恢复审批卡为 card 态");
  assert.equal(blurCalls, 1, "Esc 恢复 card 须经 blurPromptForApproval 失焦");
  assert.equal(blurringFlagSeen, true, "blurPromptForApproval 失焦期间 _approvalBlurring 必须为 true");
  assert.equal(fakePrompt._approvalBlurring, false, "blurPromptForApproval 完成后须复原 _approvalBlurring=false");

  // 正文区点击拖选保护：位移 >6px 或存在非折叠选区时不恢复，普通点击恢复
  assert.equal(helpersMod.shouldRestoreApprovalFromMessageClick({ downX: 100, downY: 100, upX: 120, upY: 100, selectionCollapsed: true }), false);
  assert.equal(helpersMod.shouldRestoreApprovalFromMessageClick({ downX: 100, downY: 100, upX: 102, upY: 101, selectionCollapsed: false }), false);
  assert.equal(helpersMod.shouldRestoreApprovalFromMessageClick({ downX: 100, downY: 100, upX: 102, upY: 101, selectionCollapsed: true }), true);

  // ConversationDockStage 同步 has-active-approval / is-approval-collapsed / has-active-question
  const collapsedDockHtml = renderToStaticMarkup(
    React.createElement(ConversationDockStage, {
      props: {
        pane: {
          paneId: "main-pane",
          paneKind: "main",
          backend: "codex",
          threadId: "t-dock-state",
          capabilities: {
            canSend: true,
            canApprove: true,
            canSwitchModel: true,
            canSwitchReasoningEffort: true,
            canSwitchPermissionMode: true,
            canManageAttachments: true,
            canUseSkills: true,
            canUseGoalAndSchedule: true,
            readOnly: false,
          },
        },
      },
      currentDockMode: "composer-focus",
      updateDockMode: noop,
      dispatchDockEvent: noop,
      effectiveApprovals: [],
      effectiveQuestions: [{ id: "q-dock-1", questions: [{ id: "f1", prompt: "请确认" }] }],
      effectiveElicitations: [],
      hasActiveDock: true,
      compactComposerForDock: false,
      onSubmitPrompt: noop,
      onPreviewAttachmentImage: noop,
    }),
  );
  assert.ok(collapsedDockHtml.includes("has-active-approval"), "存在活跃审批/问答时 .composer-dock-stage 须带 has-active-approval");
  assert.ok(collapsedDockHtml.includes("is-approval-collapsed"), "收起态时 .composer-dock-stage 须带 is-approval-collapsed（不限于有队列时）");
  assert.ok(collapsedDockHtml.includes("has-active-question"), "存在活跃问答时 .approval-area 须带 has-active-question");

  // 2) C2-1219：紧凑编辑器只响应主动聚焦、清空内联高度与归零 scrollTop、展开 240ms 过渡期被动 resize 不打断仅 followEnd 解锁
  assert.equal(typeof helpersMod.resizePromptEditorInput, "function", "必须导出 resizePromptEditorInput");
  assert.equal(typeof helpersMod.focusPromptEditorWithGuard, "function", "必须导出 focusPromptEditorWithGuard");
  let compactMode = true;
  let expandedCalls = 0;
  let focusedCompact = false;
  const compactEl = {
    isConnected: true,
    disabled: false,
    scrollTop: 42,
    scrollHeight: 120,
    style: { height: "120px", overflowY: "auto" },
    closest: sel => (sel === ".composer.is-compact-for-approval" ? (compactMode ? {} : null) : null),
    focus() {
      focusedCompact = true;
    },
  };
  helpersMod.resizePromptEditorInput(compactEl);
  assert.equal(compactEl.style.height, "", "两行紧凑态必须清空内联高度");
  assert.equal(compactEl.style.overflowY, "hidden");
  assert.equal(compactEl.scrollTop, 0, "两行紧凑态应归零 scrollTop 露出第一行草稿");

  assert.equal(helpersMod.focusPromptEditorWithGuard(compactEl, { intent: "passive-restore" }), false, "passive-restore 在紧凑态须直接拒焦");
  assert.equal(focusedCompact, false);
  assert.equal(
    helpersMod.focusPromptEditorWithGuard(compactEl, {
      intent: "user-edit",
      onExpandCompact: () => {
        expandedCalls += 1;
        return false;
      },
    }),
    false,
    "若仍被约束在紧凑态，user-edit 不得把焦点塞入单行截断框",
  );
  assert.equal(
    helpersMod.focusPromptEditorWithGuard(compactEl, {
      intent: "user-edit",
      onExpandCompact: () => {
        expandedCalls += 1;
        compactMode = false;
        return true;
      },
    }),
    true,
    "user-edit 解除紧凑态后须允许聚焦",
  );
  assert.equal(expandedCalls, 2);
  assert.equal(focusedCompact, true);
  assert.ok(compactEl._authorizedEditFocusAt > 0, "user-edit 须写入短暂授权时间戳");

  const expandingEl = {
    isConnected: true,
    _approvalTransitioning: true,
    scrollHeight: 120,
    scrollTop: 0,
    style: { height: "80px", overflowY: "hidden" },
    closest: () => null,
  };
  helpersMod.resizePromptEditorInput(expandingEl, { followEnd: false, minHeight: 80, maxHeight: 180 });
  assert.equal(expandingEl.style.height, "80px", "展开 240ms 过渡期间被动 resize 不得打断动画");
  assert.equal(expandingEl._approvalTransitioning, true);
  helpersMod.resizePromptEditorInput(expandingEl, { followEnd: true, minHeight: 80, maxHeight: 180 });
  assert.equal(expandingEl._approvalTransitioning, false, "用户主动输入 followEnd 应立刻解除过渡锁并重算高度");
  assert.equal(expandingEl.style.height, "120px");

  // 3) C2-1241：QuestionDeckCard 单选点选预设选项须清空自由输入并同步收起折叠自由输入框
  assert.equal(typeof questionMod.applyQuestionOptionToggle, "function", "必须导出 applyQuestionOptionToggle 同步收起单选自由输入框");
  const singleField = {
    id: "q1",
    prompt: "统一组件单轨验证",
    multiSelect: false,
    options: [
      { id: "opt-a", label: "选项 A" },
      { id: "opt-b", label: "选项 B" },
    ],
  };
  const toggled = questionMod.applyQuestionOptionToggle({
    field: singleField,
    optionId: "opt-b",
    stepState: {
      currentIndex: 0,
      total: 1,
      answers: { q1: [] },
      customInputs: { q1: "自定义说明" },
      autoAdvanceStartedAtMs: null,
      autoAdvanceCancelled: true,
    },
    customExpandedIds: { q1: true },
    nowMs: 1000,
  });
  assert.deepEqual(toggled.stepState.answers.q1, ["opt-b"], "点选预设选项应高亮新项");
  assert.equal(toggled.stepState.customInputs.q1, "", "点选预设选项应清空自由输入");
  assert.equal(toggled.customExpandedIds.q1, false, "点选预设选项应同步收起折叠自由输入框");

  // 4) C2-1238：提交锁定期间选项与提交禁用，但顶部进度条切题与收起按钮不得被锁死
  const lockedMultiHtml = renderDockMarkup(ApprovalDock, {
    questions: [
      {
        id: "q-lock",
        status: "submitting",
        questions: [
          { id: "f1", prompt: "第一题", options: [{ id: "o1", label: "选项 1" }] },
          { id: "f2", prompt: "第二题", options: [{ id: "o2", label: "选项 2" }] },
        ],
      },
    ],
  });
  const collapseBtn = lockedMultiHtml.match(/<button\b[^>]*aria-label="收起问答"[^>]*>/);
  assert.ok(collapseBtn, "提交锁定期间应渲染收起问答按钮");
  assert.doesNotMatch(collapseBtn[0], /\bdisabled\b/, "提交锁定期间收起问答按钮不得被锁死");

  // 核对 QuestionDeckParts.tsx:66：进度段 aria-label 恒为「第 X 题」，已作答/未作答标记在 title 与 data-answered 属性上
  const secondSegBtn = lockedMultiHtml.match(/<button\b[^>]*aria-label="第 2 题"[^>]*>/);
  assert.ok(secondSegBtn, '提交锁定期间应渲染第 2 题进度段按钮（aria-label="第 2 题"）');
  assert.match(secondSegBtn[0], /\btitle="第 2 题（未作答）"/, "未作答进度段应在 title 标注未作答");
  assert.match(secondSegBtn[0], /\bdata-answered="false"/, '未作答进度段应标明 data-answered="false"');
  assert.doesNotMatch(secondSegBtn[0], /\bdisabled\b/, "提交锁定期间顶部进度条切题浏览不得被锁死");
  assert.match(lockedMultiHtml, /<button\b[^>]*disabled=""[^>]*>[\s\S]*?选项 1/, "提交锁定期间预设选项按钮应被真实禁用");

  // 正反对照：异步提问首题预选为已作答、次题无选项为未作答，确认两者 title / data-answered 标记差异且提交锁定期间均不禁用切题
  const lockedMixedHtml = renderDockMarkup(ApprovalDock, {
    questions: [
      {
        id: "q-lock-mixed",
        isAsync: true,
        status: "submitting",
        questions: [
          { id: "f1", prompt: "第一题", options: [{ id: "o1", label: "选项 1" }] },
          { id: "f2", prompt: "第二题" },
        ],
      },
    ],
  });
  const mixedSeg1 = lockedMixedHtml.match(/<button\b[^>]*aria-label="第 1 题"[^>]*>/);
  const mixedSeg2 = lockedMixedHtml.match(/<button\b[^>]*aria-label="第 2 题"[^>]*>/);
  assert.ok(mixedSeg1 && mixedSeg2, "正反对照应同时渲染第 1 题与第 2 题进度段按钮");
  assert.match(mixedSeg1[0], /\btitle="第 1 题（已作答）"/, "已作答进度段应在 title 标注已作答");
  assert.match(mixedSeg1[0], /\bdata-answered="true"/, '已作答进度段应标明 data-answered="true"');
  assert.doesNotMatch(mixedSeg1[0], /\bdisabled\b/, "已作答进度段在提交锁定期间不得被锁死");
  assert.match(mixedSeg2[0], /\btitle="第 2 题（未作答）"/, "未作答进度段应在 title 标注未作答");
  assert.match(mixedSeg2[0], /\bdata-answered="false"/, '未作答进度段应标明 data-answered="false"');
  assert.doesNotMatch(mixedSeg2[0], /\bdisabled\b/, "未作答进度段在提交锁定期间不得被锁死");
});

/* ==================== LPK-approval-elicit-01：审批/提问/表单/侧边目标/队列恢复对齐回归测试 ==================== */

const DOCK_FULL_CAPS = Object.freeze({
  canSend: true,
  canApprove: true,
  canEditMessages: true,
  canSwitchModel: true,
  canSwitchReasoningEffort: true,
  canSwitchPermissionMode: true,
  canManageAttachments: true,
  canUseSkills: true,
  canUseGoalAndSchedule: true,
  canQuote: true,
  readOnly: false,
});

function makeDockStageElement(ConversationDockStage, overrides = {}) {
  return React.createElement(ConversationDockStage, {
    props: {
      pane: {
        paneId: "main-pane",
        paneKind: "main",
        backend: "codex",
        threadId: "t-dock-lpk",
        capabilities: DOCK_FULL_CAPS,
      },
      ...(overrides.paneProps || {}),
    },
    currentDockMode: overrides.currentDockMode ?? "card",
    updateDockMode: noop,
    dispatchDockEvent: noop,
    effectiveApprovals: overrides.effectiveApprovals ?? [],
    effectiveQuestions: overrides.effectiveQuestions ?? [],
    effectiveElicitations: overrides.effectiveElicitations ?? [],
    hasActiveDock: overrides.hasActiveDock ?? false,
    compactComposerForDock: overrides.compactComposerForDock ?? false,
    onSubmitPrompt: noop,
    onPreviewAttachmentImage: noop,
  });
}

// LP-0235：旧用例原样搬自 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:4844, 5236, 5901
test("LP-0235：主/侧完整请求快照同步防复活、visualViewport/innerHeight 动态收窄审批高度与等待期控件锁/未知态核对入口", async () => {
  const server = await getWorkspaceSsrServer();
  const { createReceiptStore, sideReceiptOwnerKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const dockStageMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");

  // 1) C2-0725（08-reconnect-side-drafts.case.mjs:4844）：主会话与侧边会话共享线程级请求版本与已结案防复活守卫
  const store = createReceiptStore();
  const tid = "side-a";
  const sideKey = sideReceiptOwnerKey(tid);
  const approvalReq = { id: "approve", method: "item/commandExecution/requestApproval", threadId: tid };
  const questionReq = { id: "ask", method: "remote/requestUserInputAsync", threadId: tid };
  const snap = rev => ({ partition: "all", threadId: tid, requestsEpoch: "native-epoch", requestsRevision: rev });

  // 完整快照 v1 写入主会话，同时包含审批与异步问答
  assert.equal(store.getState().ingestProtocolRequests("main", [approvalReq, questionReq], snap(1)), true);
  assert.equal(store.getState().owners.main.approvals.length, 1);
  assert.equal(store.getState().owners.main.questions.length, 1);

  // 推进至 v2（仅剩异步问答），同步后侧边收到迟到的 v1 旧快照必须被线程级版本守卫拒绝，不得复活已处理的审批
  assert.equal(store.getState().ingestProtocolRequests("main", [questionReq], snap(2)), true);
  assert.equal(store.getState().owners.main.approvals.length, 0);
  assert.equal(store.getState().owners.main.questions[0].id, questionReq.id);
  assert.equal(store.getState().ingestProtocolRequests(sideKey, [approvalReq, questionReq], snap(1)), false, "侧边收到迟到旧 revision 快照不得复活已处理审批");
  assert.equal(store.getState().owners[sideKey]?.approvals.length ?? 0, 0);

  // v4 写入主与侧边，原生 resolved 结案后，同版本 v4 迟到读取不得在主或侧边复活已处理异步问答
  assert.equal(store.getState().ingestProtocolRequests("main", [questionReq], snap(4)), true);
  assert.equal(store.getState().ingestProtocolRequests(sideKey, [questionReq], snap(4)), true);
  const genBeforeResolve = store.getState().getThreadRequestGeneration(tid);
  assert.equal(store.getState().recordResolvedRequest(tid, questionReq.id), true);
  assert.equal(store.getState().owners.main.questions.length, 0, "原生 resolved 须移除主会话异步问答");
  assert.equal(store.getState().owners[sideKey].questions.length, 0, "原生 resolved 须同步移除侧边会话异步问答");
  assert.equal(
    store.getState().ingestProtocolRequests("main", [questionReq], { ...snap(4), readGeneration: genBeforeResolve }),
    false,
    "同版本迟到读取不得复活主会话已处理异步问答",
  );
  assert.equal(
    store.getState().ingestProtocolRequests(sideKey, [questionReq], { ...snap(4), readGeneration: genBeforeResolve }),
    false,
    "同版本迟到读取不得复活侧边已处理异步问答",
  );

  // 2) C2-0739（08-reconnect-side-drafts.case.mjs:5236）：ConversationDockStage 挂载 visualViewport / innerHeight 动态收窄审批高度
  assert.equal(typeof dockStageMod.syncApprovalAreaViewportFit, "function", "ConversationDockStage 必须导出 syncApprovalAreaViewportFit");
  assert.equal(typeof dockStageMod.attachApprovalAreaViewportFit, "function", "ConversationDockStage 必须导出 attachApprovalAreaViewportFit");

  const makeFitHarness = ({ queueBox = null, qaOverlap = false, viewport = null, innerHeight = 900 } = {}) => {
    const styles = new Map();
    const stageClasses = new Set(["composer-dock-stage", ...(qaOverlap ? ["is-qa-overlap"] : [])]);
    const queueEl = queueBox ? { hidden: Boolean(queueBox.hidden), getBoundingClientRect: () => queueBox } : null;
    const composerArea = { querySelector: sel => (sel === ".composer-anchor" ? { getBoundingClientRect: () => ({ height: 84 }) } : null) };
    const stage = {
      classList: {
        contains: cls => stageClasses.has(cls),
        add: cls => stageClasses.add(cls),
        remove: cls => stageClasses.delete(cls),
      },
      closest: sel => (sel === ".composer-area" ? composerArea : null),
      querySelector: sel => (sel === ".composer-context" ? queueEl : null),
    };
    const root = {
      isConnected: true,
      childElementCount: 1,
      parentElement: stage,
      style: {
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
      },
    };
    const win = { innerHeight, visualViewport: viewport };
    return { styles, stage, queueEl, root, win };
  };

  const prevWindow = globalThis.window;
  try {
    // 2a) visualViewport 400 -> 140px，innerHeight 600 -> 296px
    const h1 = makeFitHarness({ qaOverlap: true, innerHeight: 900 });
    globalThis.window = h1.win;
    dockStageMod.syncApprovalAreaViewportFit(h1.root);
    assert.equal(h1.styles.get("--approval-lift"), "0px");
    assert.equal(h1.styles.get("--approval-available-height"), "596px");
    h1.win.visualViewport = { offsetTop: 120, height: 400 };
    dockStageMod.syncApprovalAreaViewportFit(h1.root);
    assert.equal(h1.styles.get("--approval-lift"), "0px");
    assert.equal(h1.styles.get("--approval-available-height"), "140px");
    h1.win.visualViewport = null;
    h1.win.innerHeight = 600;
    dockStageMod.syncApprovalAreaViewportFit(h1.root);
    assert.equal(h1.styles.get("--approval-lift"), "0px");
    assert.equal(h1.styles.get("--approval-available-height"), "296px");

    // 2b) 普通审批扣减队列高度，切为问答叠压 is-qa-overlap 后释放队列扣减
    const qBox = { height: 36, hidden: false };
    const h2 = makeFitHarness({ queueBox: qBox, qaOverlap: false, innerHeight: 900 });
    globalThis.window = h2.win;
    dockStageMod.syncApprovalAreaViewportFit(h2.root);
    assert.equal(h2.styles.get("--approval-available-height"), "560px");
    qBox.height = 177;
    dockStageMod.syncApprovalAreaViewportFit(h2.root);
    assert.equal(h2.styles.get("--approval-available-height"), "419px");
    h2.stage.classList.add("is-qa-overlap");
    dockStageMod.syncApprovalAreaViewportFit(h2.root);
    assert.equal(h2.styles.get("--approval-available-height"), "596px");

    // 2c) 极小视口保底 120px；空内容/无父节点/非 .composer-dock-stage 不写样式
    const h3 = makeFitHarness({ queueBox: { height: 80, hidden: false }, viewport: { offsetTop: 200, height: 220 }, qaOverlap: false });
    globalThis.window = h3.win;
    dockStageMod.syncApprovalAreaViewportFit(h3.root);
    assert.equal(h3.styles.get("--approval-available-height"), "120px");
    h3.styles.clear();
    h3.root.childElementCount = 0;
    dockStageMod.syncApprovalAreaViewportFit(h3.root);
    assert.equal(h3.styles.size, 0);
    h3.root.childElementCount = 1;
    h3.root.parentElement = null;
    dockStageMod.syncApprovalAreaViewportFit(h3.root);
    assert.equal(h3.styles.size, 0);
  } finally {
    globalThis.window = prevWindow;
  }

  // 3) C2-0760（08-reconnect-side-drafts.case.mjs:5901）：等待期保留控件锁且无状态条，确实未知（confirming）才展示「正在确认操作结果。」与核对入口并保持锁定
  const cmdBase = {
    id: "ap-lock-1",
    kind: "command",
    method: "item/commandExecution/requestApproval",
    title: "执行构建命令",
    command: "npm run build",
    availableDecisions: ["accept", "decline"],
  };
  const submittingHtml = renderDockMarkup(ApprovalDock, { approvals: [{ ...cmdBase, status: "submitting" }], backendOnline: true });
  assert.match(submittingHtml, /<button[^>]*disabled=""[^>]*>.*?允许一次/s, "等待提交期间必须锁定审批按钮防重提");
  assert.equal(submittingHtml.includes("remote-approval-reply-status"), false, "正常等待期间不得提前显示 remote-approval-reply-status 状态条");
  assert.equal(submittingHtml.includes("正在确认操作结果。"), false, "正常等待期间不得提前展示未知确认文案");

  const confirmingHtml = renderDockMarkup(ApprovalDock, { approvals: [{ ...cmdBase, status: "confirming" }], backendOnline: true });
  assert.match(confirmingHtml, /<button[^>]*disabled=""[^>]*>.*?允许一次/s, "进入未知确认态后仍须保持审批按钮禁用锁");
  assert.ok(confirmingHtml.includes("remote-approval-reply-status"), "进入未知确认态须渲染 .remote-approval-reply-status");
  assert.ok(confirmingHtml.includes("正在确认操作结果。"), "进入未知确认态须显示「正在确认操作结果。」");
  assert.ok(confirmingHtml.includes("核对状态") && confirmingHtml.includes("重新读取原生待处理状态"), "进入未知确认态须提供核对状态入口");

  const dockSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ApprovalDock.tsx"), "utf8");
  assert.match(dockSrc, /onCheckBlockingStatus/, "ApprovalDock 须支持 onCheckBlockingStatus 以便侧边面板独立核对原生待处理状态");
  assert.match(dockSrc, /--approval-available-height/, "ApprovalDock 卡片高度须受 var(--approval-available-height) 视口收窄约束");

  // 4) LP-0235：approvalController 收到 202 pending 时请求状态须保持 submitting（非 confirming），等待期仅锁按钮不显未知状态条；
  // 后续 /api/receipts/* 返回 404 时才切入 confirming 展示未知状态条与核对入口
  const { createApprovalController } = await server.ssrLoadModule("/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore: createReceiptStore235 } = await server.ssrLoadModule("/src/stores/receiptStore.ts");
  const { createThreadLiveStore: createThreadLiveStore235 } = await server.ssrLoadModule("/src/stores/threadLiveStore.ts");
  const rs235 = createReceiptStore235();
  rs235.getState().ingestProtocolRequests("main", [{ id: "ap-235-p", method: "item/commandExecution/requestApproval", params: { command: "echo 235" } }], {
    threadId: "t-235",
  });
  let receiptMode = "pending";
  const ctrl235 = createApprovalController({
    transport: {
      requestJson: async url => {
        if (url === "/api/action/approve") return { ok: true, state: "pending", requestId: "rcpt-235-1", result: null };
        if (String(url).startsWith("/api/receipts/")) {
          if (receiptMode === "pending") return { ok: true, state: "pending", requestId: "rcpt-235-1", result: null };
          throw Object.assign(new Error("receipt not found"), { code: 404 });
        }
        return { ok: true };
      },
      randomId: () => "rcpt-235-1",
    },
    receiptStore: rs235,
    threadLiveStore: createThreadLiveStore235(),
    sessionStore: { getState: () => ({ connected: true, readOnly: false, authScope: "s-235" }) },
  });
  await ctrl235.submitApproval("main", "t-235", rs235.getState().owners.main.approvals[0], { decision: "allow_once" });
  assert.equal(
    rs235.getState().owners.main.approvals.find(a => a.id === "ap-235-p")?.status,
    "submitting",
    "LP-0235：202 pending 等待期审批状态必须保持 submitting，不得提前变为 confirming",
  );
  receiptMode = "404";
  await ctrl235.recoverPendingActions();
  assert.equal(
    rs235.getState().owners.main.approvals.find(a => a.id === "ap-235-p")?.status,
    "confirming",
    "LP-0235：/api/receipts/* 返回 404 后审批状态必须切为 confirming 展示「正在确认操作结果。」与「核对状态」",
  );
});

// LP-0595：旧实现参考 assets/harness/features/elicitation-form.js:166-201,437-445 & approvals.js:618
test("LP-0595：QuestionDeckParts 私密输入显隐眼图标切换按钮、禁用态保护与多选触发行/选项无障碍标签", async () => {
  const server = await getWorkspaceSsrServer();
  const { QuestionFieldSection } = await server.ssrLoadModule("/src/workspace/conversation/QuestionDeckParts.tsx");

  const renderQuestionField = overrides =>
    renderToStaticMarkup(
      React.createElement(QuestionFieldSection, {
        introText: "",
        isAsync: false,
        isMobile: false,
        locked: false,
        hasPresetOptions: false,
        currentSelections: [],
        currentCustomText: "",
        showCustomInput: true,
        customInputRef: { current: null },
        onToggleOption: noop,
        onCancelAutoAdvance: noop,
        onCustomInputChange: noop,
        onExpandCustomInput: noop,
        onCollapseCustomInput: noop,
        onTouchStart: noop,
        onTouchEnd: noop,
        onClickCapture: noop,
        autoAdvanceActive: false,
        ...overrides,
      }),
    );
  const secretHtml = renderQuestionField({
    currentField: { id: "sec-1", prompt: "请输入访问密钥", isSecret: true },
    currentCustomText: "s3cr3t",
  });
  assert.ok(secretHtml.includes("question-secret-wrap"), "私密输入须包裹 .question-secret-wrap 容器");
  assert.ok(secretHtml.includes('type="password"'), "私密输入默认必须为 type=password");
  assert.ok(secretHtml.includes('aria-label="显示内容"'), "私密输入须提供右侧「显示内容」眼图标切换按钮");
  assert.ok(secretHtml.includes('aria-pressed="false"'), "私密输入切换按钮默认 aria-pressed 须为 false");
  assert.ok(secretHtml.includes('title="显示内容"'), "私密输入切换按钮默认 title 须为「显示内容」");

  const lockedSecretHtml = renderQuestionField({
    currentField: { id: "sec-2", prompt: "锁定私密密钥", isSecret: true },
    locked: true,
  });
  assert.match(lockedSecretHtml, /<button[^>]*disabled=""[^>]*aria-label="显示内容"/, "禁用态下私密输入显隐切换按钮必须同步禁用");

  const multiHtml = renderQuestionField({
    currentField: {
      id: "m-1",
      prompt: "选择发布范围",
      multiSelect: true,
      options: [{ id: "pc", label: "(Recommended) 桌面端", description: "包含 Windows 客户端" }],
    },
    hasPresetOptions: true,
    showCustomInput: false,
  });
  assert.ok(multiHtml.includes("补充其他说明…（可与多选共存）"), "多选预设题折叠触发行须显示「补充其他说明…（可与多选共存）」");
  assert.ok(multiHtml.includes('aria-label="桌面端（推荐），包含 Windows 客户端"'), "选项行按钮须带含（推荐）与描述的完整 aria-label");
});

// LP-0121：旧用例参考 scripts/conversation-pane-dom.test.mjs:618（持久侧边开放目标模式，临时侧边禁用）
test("LP-0121：持久侧边面板开放 canUseGoalAndSchedule 目标模式能力，临时侧边与只读/子代理保持禁用", async () => {
  const coreModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");

  const defaultSide = coreModel.resolvePaneCapabilities("side");
  assert.equal(defaultSide.canUseGoalAndSchedule, false, "未显式允许（临时侧边）时侧边面板默认禁用目标模式");

  const persistentSide = coreModel.resolvePaneCapabilities("side", { canUseGoalAndSchedule: true });
  assert.equal(persistentSide.canUseGoalAndSchedule, true, "持久侧边（ephemeral: false）传入 canUseGoalAndSchedule: true 必须开放目标模式");

  const readOnlySide = coreModel.resolvePaneCapabilities("side", { readOnly: true, canUseGoalAndSchedule: true });
  assert.equal(readOnlySide.canUseGoalAndSchedule, false, "只读侧边面板必须强制关闭目标模式");

  const subagent = coreModel.resolvePaneCapabilities("subagent", { canUseGoalAndSchedule: true });
  assert.equal(subagent.canUseGoalAndSchedule, false, "subagent 面板必须强制关闭目标模式");

  const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideViewSrc, /canUseGoalAndSchedule:\s*!isEphemeral/, "SideSessionView 须按 !isEphemeral 为持久侧边开放 canUseGoalAndSchedule");
  assert.match(sideViewSrc, /onToggleGoalMode=/, "SideSessionView 须向 ConversationPane 接线 onToggleGoalMode");
});

// LP-0241-C2-1240：旧用例原样搬自 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:5162「OPT-023：Antigravity 表单的必填、多选和自由回答」
test("LP-0241-C2-1240：AGY 原生多题表单配对步进、非末题 3 按钮（取消问答/拒绝回答/下一题）、必填/多选/boolean/折叠其他与提交锁", async () => {
  const server = await getWorkspaceSsrServer();
  const { ElicitationFormCard } = await server.ssrLoadModule("/src/workspace/conversation/ElicitationFormCard.tsx");

  const agyRequest = {
    id: "agy-form-1",
    method: "item/tool/requestUserInput",
    mode: "form",
    title: "Antigravity 需要你回答",
    message: "The agent has 2 questions.",
    fields: [
      {
        id: "q1",
        kind: "multiSelect",
        required: true,
        question: "需要同步纳入哪些范围？",
        options: [
          { value: "pc", label: "(Recommended) PC 桌面端" },
          { value: "mobile", label: "手机端 390px" },
        ],
      },
      { id: "q1_other", kind: "string", required: false, question: "Other" },
      {
        id: "q2",
        kind: "boolean",
        required: false,
        question: "是否保留旧版兼容？",
        options: [
          { value: "true", label: "是" },
          { value: "false", label: "否" },
        ],
      },
      { id: "q3", kind: "string", required: false, question: "补充备注" },
    ],
  };

  // 1) 非末题（第 1 / 3 题）：3 个 .question-field，仅当前题可见，顶部 3 段进度条与 1/3 计数，底部 3 按钮为 取消问答 / 拒绝回答 / 下一题，且过滤 AGY 占位题数导语
  const step0Html = renderToStaticMarkup(React.createElement(ElicitationFormCard, { request: agyRequest, onCollapse: noop, onSubmit: noop }));
  assert.equal(step0Html.includes("The agent has 2 questions."), false, "AGY 原生表单不得渲染英文题数占位导语");
  assert.doesNotMatch(step0Html, /<p class="m-0 text-\[length:var\(--control-font-size-sm,12px\)\] text-muted select-text">/, "被过滤的导语不得残留空 <p> 行");
  const singlePlaceholderHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, { request: { ...agyRequest, message: "The agent has a question." }, onCollapse: noop, onSubmit: noop }),
  );
  assert.equal(singlePlaceholderHtml.includes("The agent has a question."), false, "AGY 单题占位导语同样须被过滤");
  const rawMethodHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, { request: { ...agyRequest, message: "item/tool/requestUserInput" }, onCollapse: noop, onSubmit: noop }),
  );
  assert.equal(rawMethodHtml.includes("item/tool/requestUserInput"), false, "AGY 原生表单不得渲染裸 RPC 方法名");
  const mcpBusinessMsgHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, {
      request: {
        id: "mcp-form-1",
        method: "mcpServer/elicitation/request",
        mode: "form",
        serverName: "github-mcp",
        message: "请填写用于创建 PR 的附加信息",
        fields: [{ id: "email", kind: "string", format: "email", question: "通知邮箱", required: true }],
      },
      onCollapse: noop,
      onSubmit: noop,
    }),
  );
  assert.ok(mcpBusinessMsgHtml.includes("请填写用于创建 PR 的附加信息"), "MCP 表单须保留自然语言业务说明");
  const mcpRawMethodHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, {
      request: {
        id: "mcp-form-2",
        method: "mcpServer/elicitation/request",
        mode: "form",
        serverName: "github-mcp",
        message: "mcpServer/elicitation/request",
        fields: [{ id: "email", kind: "string", format: "email", question: "通知邮箱", required: true }],
      },
      onCollapse: noop,
      onSubmit: noop,
    }),
  );
  assert.equal(mcpRawMethodHtml.includes("mcpServer/elicitation/request"), false, "MCP 表单不得渲染裸 RPC 方法名");
  assert.equal((step0Html.match(/class="[^"]*question-field(?:\s|")/g) || []).length, 3, "AGY q1 + q1_other 配对后总题数应为 3 题");
  assert.ok(step0Html.includes('data-segment-count="3"'), "AGY 3 题表单顶部应渲染 3 段进度条");
  assert.ok(step0Html.includes("1/3"), "AGY 多题表单顶栏应展示 1/3 步进计数");
  assert.ok(
    step0Html.includes("取消问答") && step0Html.includes("拒绝回答") && step0Html.includes("下一题"),
    "AGY 非末题底部应展示 取消问答 / 拒绝回答 / 下一题 3 按钮",
  );
  assert.equal(step0Html.includes(">提交回答<"), false, "AGY 非末题非提交态不得直接显示「提交回答」替代「下一题」");
  assert.ok(step0Html.includes("question-tag--multi"), "AGY 多选题应展示 .question-tag--multi 标签");
  assert.ok(step0Html.includes("question-tag--required"), "AGY 必填题应展示 .question-tag--required 标签");
  assert.ok(
    step0Html.includes("question-other-collapsible") && step0Html.includes("is-collapsed"),
    "AGY 配对 *_other 默认折叠为 .question-other-collapsible.is-collapsed",
  );
  assert.ok(step0Html.includes("question-options--inline-pair"), "AGY boolean 题须保持 .question-options--inline-pair 横排容器类名");

  // 2) 提交中（status: "submitting"）：保留「提交回答」按钮不回退为「下一题」，且不锁死顶部进度条与收起问答按钮
  const submittingAgyHtml = renderToStaticMarkup(
    React.createElement(ElicitationFormCard, { request: { ...agyRequest, status: "submitting" }, onCollapse: noop, onSubmit: noop }),
  );
  assert.ok(submittingAgyHtml.includes("提交回答"), "提交中即使停在非末题也必须保留「提交回答」而非回退为「下一题」");
  assert.doesNotMatch(submittingAgyHtml, /<button[^>]*disabled=""[^>]*aria-label="收起问答"/, "提交中收起问答按钮不得被锁死");

  // 3) 7 题 AGY 原生表单降级为连续进度条
  const sevenAgy = {
    id: "agy-form-7",
    method: "item/tool/requestUserInput",
    mode: "form",
    fields: Array.from({ length: 7 }, (_, i) => ({ id: `f${i + 1}`, kind: "string", question: `问题 ${i + 1}` })),
  };
  const sevenHtml = renderToStaticMarkup(React.createElement(ElicitationFormCard, { request: sevenAgy, onCollapse: noop, onSubmit: noop }));
  assert.ok(sevenHtml.includes("approval-deck-progress-continuous"), "超过 6 题的 AGY 表单顶部进度条须降级为连续进度轨道");
});

// LP-0645-dock-side：ConversationDockStage 仅对 nativeForm 禁用队列引导 & SideSessionView 队列写操作错误提示接线
test("LP-0645-dock-side：ConversationDockStage 仅对 AGY nativeForm 禁用队列引导与 SideSessionView 队列写操作错误提示接线", async () => {
  const server = await getWorkspaceSsrServer();
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");

  const queuedItems = [{ id: "q-msg-1", text: "后续跟进", status: "queued" }];
  // 1) 普通提问（非 nativeForm）不应触发 waitingForForm 禁用引导
  const normalQuestionHtml = renderToStaticMarkup(
    makeDockStageElement(ConversationDockStage, {
      paneProps: { queuedMessages: queuedItems, confirmedRunning: true, onSteerQueued: noop },
      effectiveQuestions: [{ id: "q-normal", questions: [{ id: "f1", prompt: "普通提问" }] }],
      hasActiveDock: true,
    }),
  );
  assert.equal(normalQuestionHtml.includes('title="请先回答或取消当前问题表单"'), false, "普通问答不得误触发 nativeForm 引导禁用提示");

  // 2) MCP 普通 elicitation（method !== item/tool/requestUserInput）不应禁用引导
  const mcpElicitHtml = renderToStaticMarkup(
    makeDockStageElement(ConversationDockStage, {
      paneProps: { queuedMessages: queuedItems, confirmedRunning: true, onSteerQueued: noop },
      effectiveElicitations: [{ id: "el-mcp", method: "mcpServer/elicitation/request", fields: [{ id: "a", kind: "string", question: "参数" }] }],
      hasActiveDock: true,
    }),
  );
  assert.equal(mcpElicitHtml.includes('title="请先回答或取消当前问题表单"'), false, "普通 MCP elicitation 不得误触发 nativeForm 引导禁用");

  // 3) AGY 原生表单（method === item/tool/requestUserInput）必须禁用队列引导并提示「请先回答或取消当前问题表单」
  const nativeFormHtml = renderToStaticMarkup(
    makeDockStageElement(ConversationDockStage, {
      paneProps: { queuedMessages: queuedItems, confirmedRunning: true, onSteerQueued: noop },
      effectiveElicitations: [{ id: "el-native", method: "item/tool/requestUserInput", fields: [{ id: "a", kind: "string", question: "原生表单" }] }],
      hasActiveDock: true,
    }),
  );
  assert.ok(nativeFormHtml.includes('title="请先回答或取消当前问题表单"'), "AGY 原生问题表单等待期间必须禁用引导并提示「请先回答或取消当前问题表单」");

  // 4) SideSessionView 队列写操作（含 onSteerQueued）须经错误处理与 onNotice 反馈，不得裸 void 吞错
  const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(
    sideViewSrc,
    /notifyQueueOutcome\([\s\S]*approval\.steerQueuedMessage/,
    "SideSessionView onSteerQueued 须经 notifyQueueOutcome 统一向 onNotice 报告失败与 409 异常",
  );
});

// LP-0647-dock-stage：ConversationDockStage 移除 committed/canceled 过滤，完整渲染待确认编辑恢复横幅
test("LP-0647-dock-stage：ConversationDockStage 在 queuedEditRecovery 为 committed/canceled 时仍渲染恢复横幅提示", async () => {
  const server = await getWorkspaceSsrServer();
  const { ConversationDockStage } = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");

  for (const editState of ["committed", "canceled"]) {
    const html = renderToStaticMarkup(
      makeDockStageElement(ConversationDockStage, {
        paneProps: {
          queuedEditRecovery: {
            editId: `ed-${editState}`,
            editState,
            canResume: false,
            canDismiss: false,
            hasResult: true,
            supported: true,
            targetOnline: true,
          },
          onCheckQueuedEdit: noop,
        },
      }),
    );
    assert.ok(
      html.includes("本机已完成编辑；若当前草稿与已完成操作不同，请保留草稿后核对。"),
      `ConversationDockStage 在 queuedEditRecovery.editState="${editState}" 时不得隐藏恢复横幅`,
    );
  }
});

/* ==================== LPK-composer-approvals-01：LP-0466 + LP-0105 C2-1148 回归测试 ==================== */

// LP-0466：旧实现参考 assets/harness/features/composer/composer-approval-focus.js:256-352；
// 旧用例参考 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:2856,2971；
// 尾项 LP-0105 C2-1148 旧断言搬自 scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs:2008-2010
test("LP-0466：编辑区 form pointerdown/focusin 豁免控件、工具按钮不抢焦、摘要引用胶囊聚焦与移交、无光标兜底及程序性聚焦拒焦", async () => {
  const server = await getWorkspaceSsrServer();
  const composerMod = await server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx");
  const lifecycleMod = await server.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx");
  const helpersMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");

  assert.equal(typeof composerMod.expandComposerFromApprovalTarget, "function", "PromptComposer 须导出 expandComposerFromApprovalTarget");
  assert.equal(typeof composerMod.handleComposerFormPointerDown, "function", "PromptComposer 须导出 handleComposerFormPointerDown");
  assert.equal(typeof composerMod.handleComposerFormFocusIn, "function", "PromptComposer 须导出 handleComposerFormFocusIn");
  assert.equal(typeof lifecycleMod.handleProseMirrorEditorFocus, "function", "usePromptComposerLifecycle 须导出 handleProseMirrorEditorFocus");

  const makeTarget = (matchedSelectors = []) => {
    const matchedSet = new Set(matchedSelectors);
    const matchSelectorList = sel =>
      String(sel || "")
        .split(",")
        .some(part => matchedSet.has(part.trim()));
    return {
      _authorizedEditFocusAt: 0,
      closest: sel => (matchSelectorList(sel) ? {} : null),
      matches: sel => matchSelectorList(sel),
    };
  };

  const runScenario = (overrides = {}) => {
    let nowMs = overrides.nowMs ?? 1000;
    let recentPointerAt = overrides.recentPointerAt ?? 0;
    let pointerCompactSummary = overrides.pointerCompactSummary ?? false;
    let compact = overrides.compact ?? true;
    let expandCalls = 0;
    let userEditFocusCalls = 0;
    let passiveFocusCalls = 0;
    let blurCalls = 0;
    let blurringFlagSeen = false;
    const rafQueue = [];
    const promptEl = {
      isConnected: true,
      disabled: Boolean(overrides.promptDisabled),
      _authorizedEditFocusAt: overrides.authorizedEditFocusAt ?? 0,
      _approvalBlurring: false,
      contains: node => node === promptEl || node === overrides.promptChild,
      closest: sel => (compact && sel.includes(".composer.is-compact-for-approval") ? {} : null),
      matches: sel => sel.includes(".prompt-editor") || sel.includes('[contenteditable="true"]'),
      blur() {
        blurCalls += 1;
        blurringFlagSeen = this._approvalBlurring === true;
        if (doc.activeElement === this) doc.activeElement = null;
      },
      focus() {
        doc.activeElement = this;
      },
    };
    const doc = {
      activeElement: overrides.promptActive ? promptEl : null,
      documentElement: { dataset: { inputModality: overrides.inputModality ?? "pointer" } },
      querySelector: () => null,
    };
    const ctx = {
      isDisposed: () => Boolean(overrides.disposed),
      isCompactForApproval: () => compact,
      isPromptDisabled: () => Boolean(overrides.promptDisabled),
      getPromptElement: () => promptEl,
      getDocument: () => doc,
      getWindow: () => ({ getSelection: () => overrides.selection ?? null }),
      now: () => nowMs,
      scheduleRaf: fn => {
        rafQueue.push(fn);
      },
      getRecentFormPointerAt: () => recentPointerAt,
      setRecentFormPointerAt: ts => {
        recentPointerAt = ts;
      },
      setPointerExpandedCompactSummary: val => {
        pointerCompactSummary = val;
      },
      consumePointerExpandedCompactSummary: () => {
        const prev = pointerCompactSummary;
        pointerCompactSummary = false;
        return prev;
      },
      onExpandApproval: () => {
        expandCalls += 1;
        if (!overrides.keepCompactOnExpand) compact = false;
      },
      focusEditorUserEdit: el => {
        userEditFocusCalls += 1;
        if (el) el._authorizedEditFocusAt = nowMs;
        doc.activeElement = el;
        return true;
      },
      focusEditorPassiveRestore: el => {
        if (compact || !el || el.disabled || el.isConnected === false) return false;
        passiveFocusCalls += 1;
        doc.activeElement = el;
        return true;
      },
      findFirstEnabledQuotePill: () => overrides.firstQuotePill ?? null,
    };
    return {
      ctx,
      promptEl,
      doc,
      rafQueue,
      flushRaf: () => {
        while (rafQueue.length > 0) rafQueue.shift()();
      },
      setNow: ts => {
        nowMs = ts;
      },
      setCompact: val => {
        compact = val;
      },
      stats: () => ({ recentPointerAt, compact, expandCalls, userEditFocusCalls, passiveFocusCalls, blurCalls, blurringFlagSeen }),
    };
  };

  // 1) 非主指针 / 右键 / 中键 pointerdown 必须忽略：不记录时间、不收审批卡、不聚焦
  {
    const s = runScenario();
    const blank = makeTarget([]);
    composerMod.handleComposerFormPointerDown({ isPrimary: false, button: 0, target: blank, preventDefault: noop }, s.ctx);
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 2, target: blank, preventDefault: noop }, s.ctx);
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 1, target: blank, preventDefault: noop }, s.ctx);
    s.flushRaf();
    assert.deepEqual(
      { recentPointerAt: s.stats().recentPointerAt, expandCalls: s.stats().expandCalls, userEditFocusCalls: s.stats().userEditFocusCalls },
      { recentPointerAt: 0, expandCalls: 0, userEditFocusCalls: 0 },
      "非主指针/右键/中键 pointerdown 不得记录时间、收起审批卡或聚焦编辑器",
    );
  }

  // 2) 豁免控件（.context-info / .fast-button / .send-button[data-action=stop]）左键点击不收审批卡、不抢焦
  for (const [label, sels] of [
    [".context-info", [".context-info", "button"]],
    [".fast-button", [".fast-button", "button"]],
    [".send-button[data-action=stop]", [".send-button[data-action=stop]", ".send-button", "button"]],
  ]) {
    const s = runScenario();
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 0, target: makeTarget(sels), preventDefault: noop }, s.ctx);
    s.flushRaf();
    assert.equal(s.stats().recentPointerAt, 1000, `左键点击 ${label} 仍记录 recentFormPointerAt`);
    assert.equal(s.stats().expandCalls, 0, `点击豁免控件 ${label} 不得收起审批卡`);
    assert.equal(s.stats().passiveFocusCalls + s.stats().userEditFocusCalls, 0, `点击豁免控件 ${label} 不得抢焦编辑框`);
  }

  // 3) 非豁免工具控件（＋/权限/模型/提示词优化/常规发送/附件/常规引用栏）展开编辑区但不抢焦
  for (const ctrlSel of [
    ".composer-add-button",
    ".permission-button",
    ".prompt-optimize-button",
    ".model-button",
    ".send-button",
    ".composer-attachments",
    ".composer-context-bar",
  ]) {
    const s = runScenario();
    let prevented = false;
    composerMod.handleComposerFormPointerDown(
      {
        isPrimary: true,
        button: 0,
        target: makeTarget([ctrlSel]),
        preventDefault: () => {
          prevented = true;
        },
      },
      s.ctx,
    );
    s.flushRaf();
    assert.equal(s.stats().expandCalls, 1, `点击控制按钮 ${ctrlSel} 须展开编辑区收起审批卡`);
    assert.equal(s.stats().passiveFocusCalls + s.stats().userEditFocusCalls, 0, `点击控制按钮 ${ctrlSel} 不得抢焦编辑框`);
    assert.equal(prevented, false, `点击控制按钮 ${ctrlSel} 不得 preventDefault 阻断原生控件行为`);
  }

  // 4) 审批紧凑态点击摘要引用胶囊 .quote-compact-summary-pill：展开并在下一帧聚焦输入框（中途新到审批则 passive-restore 拒焦）
  {
    const pillFocuses = [];
    const s = runScenario({
      firstQuotePill: {
        isConnected: true,
        focus: () => pillFocuses.push("pill"),
      },
    });
    const summaryTarget = makeTarget([".quote-compact-summary-pill", ".composer-context-bar", "button"]);
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 0, target: summaryTarget, preventDefault: noop }, s.ctx);
    assert.equal(s.stats().expandCalls, 1, "点击摘要引用胶囊须立即触发展开编辑区");
    assert.equal(s.stats().userEditFocusCalls, 0, "点击按钮类摘要胶囊不走空白处同步聚焦");
    // 同次点击紧随其后的 focusin 不得把焦点劫持去 .quote-pill-main
    composerMod.handleComposerFormFocusIn({ target: summaryTarget }, s.ctx);
    s.flushRaf();
    assert.equal(s.stats().passiveFocusCalls, 1, "点击摘要引用胶囊须在下一帧聚焦输入框");
    assert.equal(pillFocuses.length, 0, "指针点击摘要引用胶囊不得将焦点劫持到 .quote-pill-main");

    // 若中途新到审批重新进入紧凑态，延迟帧 passive-restore 不得把焦点塞进紧凑框
    const sInterrupted = runScenario({ keepCompactOnExpand: true });
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 0, target: summaryTarget, preventDefault: noop }, sInterrupted.ctx);
    sInterrupted.flushRaf();
    assert.equal(sInterrupted.stats().passiveFocusCalls, 0, "延迟帧中途新到审批重回紧凑态时 passive-restore 不得抢焦");
  }

  // 5) 点击编辑区非控件空白留白处：preventDefault + 同步 user-edit 聚焦并写授权时间戳；点击工具栏空白不 preventDefault
  {
    const s = runScenario();
    let prevented = false;
    composerMod.handleComposerFormPointerDown(
      {
        isPrimary: true,
        button: 0,
        target: makeTarget([]),
        preventDefault: () => {
          prevented = true;
        },
      },
      s.ctx,
    );
    assert.equal(s.stats().expandCalls, 1);
    assert.equal(prevented, true, "点击编辑区空白留白处须 preventDefault 防选区闪失");
    assert.equal(s.stats().userEditFocusCalls, 1, "点击空白留白处须同步以 user-edit 聚焦编辑框");
    assert.equal(s.promptEl._authorizedEditFocusAt, 1000);

    const sToolbarBlank = runScenario();
    let toolbarPrevented = false;
    composerMod.handleComposerFormPointerDown(
      {
        isPrimary: true,
        button: 0,
        target: makeTarget([".composer-toolbar"]),
        preventDefault: () => {
          toolbarPrevented = true;
        },
      },
      sToolbarBlank.ctx,
    );
    assert.equal(toolbarPrevented, false, "点击 .composer-toolbar 空白处不触发空白留白同步 preventDefault");
    sToolbarBlank.flushRaf();
    assert.equal(sToolbarBlank.stats().expandCalls, 1);
    assert.equal(sToolbarBlank.stats().passiveFocusCalls, 1);
  }

  // 6) 点击编辑框自身但处于 activeElement===prompt 且 rangeCount===0（或锚点不在编辑框内）的异常无光标态：下一帧兜底同步光标
  {
    const s = runScenario({ promptActive: true, selection: { rangeCount: 0, anchorNode: null } });
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 0, target: s.promptEl, preventDefault: noop }, s.ctx);
    assert.equal(s.stats().userEditFocusCalls, 0, "异常无光标态应延后至下一帧复检后再兜底聚焦");
    s.flushRaf();
    assert.equal(s.stats().userEditFocusCalls, 1, "下一帧选区仍为 rangeCount===0 时须以 user-edit 兜底恢复可见光标");

    const insideAnchor = {};
    const sHealthy = runScenario({ promptActive: true, promptChild: insideAnchor, selection: { rangeCount: 1, anchorNode: insideAnchor } });
    composerMod.handleComposerFormPointerDown({ isPrimary: true, button: 0, target: sHealthy.promptEl, preventDefault: noop }, sHealthy.ctx);
    sHealthy.flushRaf();
    assert.equal(sHealthy.stats().userEditFocusCalls, 0, "选区已正常落在编辑框内时不得重复兜底聚焦");
  }

  // 7) 未授权程序性 focusin（超过 250ms 且非 keyboard modality）：立即 blurPromptForApproval 踢出，绝不收起审批卡；ProseMirror onFocus 同理
  {
    const s = runScenario({ promptActive: true, recentPointerAt: 500, nowMs: 1000, inputModality: "pointer" });
    const handled = composerMod.handleComposerFormFocusIn({ target: s.promptEl }, s.ctx);
    assert.equal(handled, false, "未授权程序性 focusin 不得触发审批展开");
    assert.equal(s.stats().expandCalls, 0, "未授权聚焦不得收起审批卡");
    assert.equal(s.stats().blurCalls, 1, "未授权聚焦落入紧凑态编辑框须立即 blur 踢出");
    assert.equal(s.stats().blurringFlagSeen, true, "踢出期间须经 blurPromptForApproval 标记 _approvalBlurring");

    let pmExpandCalls = 0;
    let pmBlurs = 0;
    const pmEl = {
      _authorizedEditFocusAt: 0,
      _approvalBlurring: false,
      closest: sel => (sel.includes(".composer.is-compact-for-approval") ? {} : null),
      blur() {
        pmBlurs += 1;
      },
    };
    const pmDoc = { activeElement: pmEl, documentElement: { dataset: { inputModality: "pointer" } } };
    assert.equal(
      lifecycleMod.handleProseMirrorEditorFocus({
        editorEl: pmEl,
        hostEl: pmEl,
        compactForDock: true,
        recentFormPointerAt: 0,
        nowMs: 1000,
        doc: pmDoc,
        onComposerFocusIntent: () => {
          pmExpandCalls += 1;
        },
      }),
      false,
      "ProseMirror 紧凑态收到未授权程序性 focus 时须拒绝触发 onComposerFocusIntent",
    );
    assert.equal(pmExpandCalls, 0);
    assert.equal(pmBlurs, 1);

    // 250ms 内授权时间戳放行 ProseMirror focus
    pmEl._authorizedEditFocusAt = 900;
    assert.equal(
      lifecycleMod.handleProseMirrorEditorFocus({
        editorEl: pmEl,
        hostEl: pmEl,
        compactForDock: true,
        recentFormPointerAt: 0,
        nowMs: 1000,
        doc: pmDoc,
        onComposerFocusIntent: () => {
          pmExpandCalls += 1;
        },
      }),
      true,
      "250ms 内 user-edit 授权的 ProseMirror focus 须正常触发展开",
    );
    assert.equal(pmExpandCalls, 1);
  }

  // 8) 键盘导航 focusin：普通控件与编辑框展开，豁免控件（.context-info/.fast-button/stop）不误收审批卡
  {
    const sExempt = runScenario({ inputModality: "keyboard" });
    composerMod.handleComposerFormFocusIn({ target: makeTarget([".fast-button"]) }, sExempt.ctx);
    assert.equal(sExempt.stats().expandCalls, 0, "键盘 Tab 聚焦豁免控件 .fast-button 不得误收审批卡");

    const sBtn = runScenario({ inputModality: "keyboard" });
    composerMod.handleComposerFormFocusIn({ target: makeTarget([".model-button"]) }, sBtn.ctx);
    assert.equal(sBtn.stats().expandCalls, 1, "键盘 Tab 聚焦非豁免控件 .model-button 须展开编辑区");
  }

  // 9) 键盘导航聚焦紧凑摘要引用胶囊 .quote-compact-summary-pill：展开后下一帧焦点移交至首枚 .quote-pill-main，无可用胶囊时回落至输入框
  {
    const focusedTargets = [];
    const firstPill = {
      isConnected: true,
      focus: opts => focusedTargets.push({ node: "quote-pill-main", preventScroll: opts?.preventScroll }),
    };
    const sPill = runScenario({ inputModality: "keyboard", firstQuotePill: firstPill });
    composerMod.handleComposerFormFocusIn({ target: makeTarget([".quote-compact-summary-pill"]) }, sPill.ctx);
    assert.equal(sPill.stats().expandCalls, 1, "键盘聚焦摘要引用胶囊须触发展开");
    sPill.flushRaf();
    assert.deepEqual(focusedTargets, [{ node: "quote-pill-main", preventScroll: true }], "展开后须将焦点移交至首枚可用 .quote-pill-main");

    const sFallback = runScenario({ inputModality: "keyboard", firstQuotePill: null });
    composerMod.handleComposerFormFocusIn({ target: makeTarget([".quote-compact-summary-pill"]) }, sFallback.ctx);
    sFallback.flushRaf();
    assert.equal(sFallback.stats().passiveFocusCalls, 1, "展开后无可用引用胶囊时须回落聚焦输入框防焦点跌回 document.body");
  }

  // 10) 组件接线核对：PromptComposer 由统一 onPointerDown/onFocus 驱动，不再向 ComposerEditorSurface 裸传无守卫 onFocusIntent
  const composerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  assert.match(composerSrc, /handleComposerFormPointerDown/, "PromptComposer 须在 form onPointerDown 接入 handleComposerFormPointerDown");
  assert.match(composerSrc, /handleComposerFormFocusIn/, "PromptComposer 须在 form onFocus 接入 handleComposerFormFocusIn");
  assert.doesNotMatch(
    composerSrc,
    /<ComposerEditorSurface[\s\S]*?onFocusIntent=\{props\.onComposerFocusIntent\}/,
    "PromptComposer 不得再向 ComposerEditorSurface 裸传无守卫的 props.onComposerFocusIntent",
  );

  // 11) LP-0105 C2-1148 尾项（搬自 16-ws-binary-media-collapsed.case.mjs:2008-2010）：历史错误重试按钮须带 aria-label="重试加载最新消息" 且无原生 title
  const historyErrorHtml = renderToStaticMarkup(
    React.createElement(helpersMod.ConversationDefaultEmptyState, {
      pane: {
        paneId: "main-pane",
        paneKind: "main",
        backend: "codex",
        threadId: "t-err",
        capabilities: DOCK_FULL_CAPS,
      },
      creating: false,
      historyError: "网络超时",
      onRetryHistory: noop,
    }),
  );
  const retryBtnMatch = historyErrorHtml.match(/<button\b[^>]*>[\s\S]*?重试[\s\S]*?<\/button>/);
  assert.ok(retryBtnMatch, "历史错误态应渲染「重试」按钮");
  assert.equal(retryBtnMatch[0].includes('aria-label="重试加载最新消息"'), true, '历史错误区重试按钮须带 aria-label="重试加载最新消息"');
  assert.equal(retryBtnMatch[0].includes("title="), false, "历史错误区带文字「重试」按钮不得设置原生 title");
});

// LP-0229：原样搬自 temp/logic-parity/ref/scripts/cross-device-recovery-audit.test.mjs:195
// 「[P0-2 & P1-5] 异步问答同版本读取不复活已答问题，快照消失自动清理回执且 404/unknown 支持查回执与人工确认解锁」
test("[LP-0229] 异步问答同版本读取不复活已答问题，快照消失自动清理回执与草稿，404/unknown 主/侧展示「查回执」「已人工确认」并联动解锁重读", async () => {
  const server = await getWorkspaceSsrServer();
  const { ApprovalDock } = await server.ssrLoadModule("/src/workspace/conversation/ApprovalDock.tsx");
  const { createSideDockActionHandlers } = await server.ssrLoadModule("/src/workspace/reader/SideSessionViewParts.tsx");
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, sideReceiptOwnerKey, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const { projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

  const threadId = "codex-async-1";
  const sideOwner = sideReceiptOwnerKey(threadId);
  const q1 = {
    id: "q-1",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f1", question: "是否继续？", options: [{ label: "是" }] }] },
  };
  const q2 = {
    id: "q-2",
    method: "remote/requestUserInputAsync",
    params: { threadId, questions: [{ id: "f2", question: "选择分支", options: [{ label: "main" }] }] },
  };

  const storageMap = new Map([
    [
      "elves-question-receipts",
      JSON.stringify([
        {
          id: "rec-q1",
          receiptId: "rec-q1",
          deviceId: "dev-1",
          ownerKey: "main",
          threadId,
          requestId: "q-1",
          state: "pending",
          skip: false,
          receiptMissing: false,
        },
        {
          id: "rec-q2",
          receiptId: "rec-q2",
          deviceId: "dev-1",
          ownerKey: sideOwner,
          threadId,
          requestId: "q-2",
          state: "pending",
          skip: false,
          receiptMissing: false,
        },
      ]),
    ],
  ]);
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  const receiptStore = createReceiptStore();
  const liveStore = createThreadLiveStore();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-1", selectedThreadId: threadId });

  const receiptCalls = [];
  let mainReloaded = 0;
  let sideReloaded = 0;
  let requestsChangedEvents = 0;
  const controller = createApprovalController({
    sessionStore: useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    storage,
    queueHooks: {
      getDeviceId: () => "dev-1",
      getSelectedThreadId: () => threadId,
      isBackendOnline: () => true,
      onReloadThread: async tid => {
        if (tid === threadId) mainReloaded += 1;
      },
      onRequestsChanged: () => {
        requestsChangedEvents += 1;
      },
    },
    transport: {
      requestJson: async reqPath => {
        receiptCalls.push(reqPath);
        if (reqPath === "/api/receipts/rec-q2") {
          throw Object.assign(new Error("not found"), { code: 404, status: 404 });
        }
        throw new Error(`unexpected api: ${reqPath}`);
      },
    },
  });

  controller.setQuestionDraft(threadId, "q-1", { f1: "是" });
  controller.setQuestionDraft(threadId, "q-2", { f2: "main" });

  try {
    // 1) 初始权威快照带回 q-1 与 q-2（requestsEpoch="ep-1", requestsRevision=10），主/侧同时打开该会话
    const snapV10 = { partition: "all", threadId, requestsEpoch: "ep-1", requestsRevision: 10, requestsKnown: true };
    receiptStore.getState().ingestProtocolRequests("main", [q1, q2], snapV10);
    receiptStore.getState().ingestProtocolRequests(sideOwner, [q1, q2], snapV10);
    assert.equal(receiptStore.getState().owners.main.questions.length, 2, "初始权威快照主面板应包含 2 个异步问题");
    assert.equal(receiptStore.getState().owners[sideOwner].questions.length, 2, "初始权威快照侧边面板应包含 2 个异步问题");
    const readGen = receiptStore.getState().getThreadRequestGeneration(threadId);

    // 2) 其他端回答了 q-1，后端同一 requestsRevision=10 返回仅剩 [q2]：不复活 q-1，自动清理 q-1 回执与草稿，保留 q-2 回执与草稿
    const sameRevMeta = { ...snapV10, readGeneration: readGen };
    receiptStore.getState().ingestProtocolRequests("main", [q2], sameRevMeta);
    receiptStore
      .getState()
      .ingestProtocolRequests(sideOwner, [q2], { ...snapV10, readGeneration: receiptStore.getState().getThreadRequestGeneration(threadId) });
    assert.deepEqual(
      receiptStore.getState().owners.main.questions.map(r => r.id),
      ["q-2"],
      "同 revision 读取不得从陈旧缓存复活已答异步问题 q-1",
    );
    assert.equal(
      controller.listAsyncQuestionReceipts().some(r => r.threadId === threadId && r.requestId === "q-1"),
      false,
      "消失的异步问题 q-1 应自动清理本地回执锁",
    );
    const storedAfterPrune = JSON.parse(storage.getItem("elves-question-receipts") || "[]");
    assert.deepEqual(
      storedAfterPrune.map(r => r.requestId),
      ["q-2"],
      "sessionStorage('elves-question-receipts') 须同步移除已消失的 q-1 并保留 q-2",
    );
    assert.equal(controller.getQuestionDraft(threadId, "q-1"), null, "消失的异步问题 q-1 应自动清理本地草稿");
    assert.equal(
      controller.listAsyncQuestionReceipts().some(r => r.threadId === threadId && r.requestId === "q-2"),
      true,
      "仍在待答列表中的问题 q-2 回执保持完整",
    );
    assert.deepEqual(controller.getQuestionDraft(threadId, "q-2"), { f2: "main" }, "仍在待答列表中的问题 q-2 草稿保持完整");
    assert.equal(receiptStore.getState().owners.main.questions[0]?.params?.hasLocalReceipt, true, "同 revision 快照不得抹除存活 q-2 的本地回执锁投影");

    // 2b) 迟到旧读（同 epoch/revision 但 readGeneration 落后）即使在本地已清空异步问题时也不得复活已答 q-1
    const staleGenBeforeClear = receiptStore.getState().getThreadRequestGeneration(threadId);
    receiptStore.getState().ingestProtocolRequests("main", [], { ...snapV10, readGeneration: staleGenBeforeClear });
    receiptStore.getState().ingestProtocolRequests("main", [q1], { ...snapV10, readGeneration: staleGenBeforeClear });
    assert.deepEqual(
      receiptStore.getState().owners.main.questions.map(r => r.id),
      [],
      "同 epoch/revision 迟到旧读在空列表态下同样不得复活已答异步问题 q-1",
    );
    // 恢复 [q2] 以进入 404 核对验证（重新写入 q-2 本地回执及两面板快照）
    storageMap.set(
      "elves-question-receipts",
      JSON.stringify([
        {
          id: "rec-q2",
          receiptId: "rec-q2",
          deviceId: "dev-1",
          ownerKey: sideOwner,
          threadId,
          requestId: "q-2",
          state: "pending",
          skip: false,
          receiptMissing: false,
        },
      ]),
    );
    controller.restoreAsyncQuestionReceipts();
    receiptStore
      .getState()
      .ingestProtocolRequests("main", [q2], { partition: "all", threadId, requestsEpoch: "ep-1", requestsRevision: 11, requestsKnown: true });
    receiptStore
      .getState()
      .ingestProtocolRequests(sideOwner, [q2], { partition: "all", threadId, requestsEpoch: "ep-1", requestsRevision: 11, requestsKnown: true });

    // 3) recoverAsyncQuestionReceipts 遇到 404 将 q-2 标记为 unknown + receiptMissing，持久化并同步刷新主/侧面板审批区与侧栏通知
    const prevChangedEvents = requestsChangedEvents;
    await controller.recoverAsyncQuestionReceipts();
    const updatedRec = controller.listAsyncQuestionReceipts().find(r => r.threadId === threadId && r.requestId === "q-2");
    assert.equal(updatedRec?.state, "unknown", "404 后 q-2 回执状态须标记为 unknown");
    assert.equal(updatedRec?.receiptMissing, true, "404 后 q-2 回执须标记 receiptMissing=true");
    const storedAfter404 = JSON.parse(storage.getItem("elves-question-receipts") || "[]");
    assert.equal(storedAfter404[0]?.receiptMissing, true, "404 后 receiptMissing 须持久化到 sessionStorage");
    assert.ok(requestsChangedEvents > prevChangedEvents, "404 更新 unknown 后须通知主/侧面板与侧栏刷新");

    const mainProjectedUnknown = projectDockEntries([], receiptStore.getState().owners.main.questions).questions[0];
    const sideProjectedUnknown = projectDockEntries([], receiptStore.getState().owners[sideOwner].questions).questions[0];
    assert.equal(mainProjectedUnknown?.submissionState, "unknown", "404 后主面板 q-2 须同步呈现 submissionState=unknown");
    assert.equal(sideProjectedUnknown?.submissionState, "unknown", "404 后侧边面板 q-2 须同步呈现 submissionState=unknown");

    // 4) 侧边异步问答卡渲染验证（桌面 + 390px 手机端 wrapActions + 离线禁用查回执）与 SideSessionViewParts 主/侧联动解锁
    const sideMobileHtml = renderToStaticMarkup(
      React.createElement(ApprovalDock, {
        approvals: [],
        questions: [sideProjectedUnknown],
        mode: "card",
        isMobileViewport: true,
        backendOnline: true,
        onModeChange: noop,
      }),
    );
    assert.ok(sideMobileHtml.includes("正在确认回答结果。"), "unknown 异步问答卡须展示「正在确认回答结果。」");
    assert.ok(sideMobileHtml.includes("查回执"), "unknown 异步问答卡须提供查回执按钮");
    assert.ok(sideMobileHtml.includes("已人工确认"), "unknown 异步问答卡须提供已人工确认解锁按钮");
    assert.ok(sideMobileHtml.includes("flex-wrap"), "手机端 4 按钮区须启用 flex-wrap 防 390px 横向溢出");

    const sideOfflineHtml = renderToStaticMarkup(
      React.createElement(ApprovalDock, {
        approvals: [],
        questions: [sideProjectedUnknown],
        mode: "card",
        isMobileViewport: false,
        backendOnline: false,
        onModeChange: noop,
      }),
    );
    assert.match(
      sideOfflineHtml,
      /disabled=""[^>]*aria-label="只查询原问答提交回执，不会重复提交"|aria-label="只查询原问答提交回执，不会重复提交"[^>]*disabled=""/,
      "离线态须禁用「查回执」按钮",
    );

    const sideDockHandlers = createSideDockActionHandlers({
      approval: controller,
      ownerKey: sideOwner,
      threadId,
      receiptOwner: receiptStore.getState().owners[sideOwner],
      questions: [sideProjectedUnknown],
      elicitations: [],
      paneOnline: true,
      onReloadSide: async () => {
        sideReloaded += 1;
      },
    });
    assert.equal(typeof sideDockHandlers.onCheckAsyncReceipt, "function", "侧边面板须接线 onCheckAsyncReceipt");
    assert.equal(typeof sideDockHandlers.onUnlockAsyncReceipt, "function", "侧边面板须接线 onUnlockAsyncReceipt");

    const prevReceiptCalls = receiptCalls.length;
    sideDockHandlers.onCheckAsyncReceipt("q-2");
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(receiptCalls.length > prevReceiptCalls && receiptCalls.at(-1) === "/api/receipts/rec-q2", "侧边点击「查回执」须只读请求原回执");

    const prevChangedBeforeUnlock = requestsChangedEvents;
    sideDockHandlers.onUnlockAsyncReceipt("q-2");
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(
      controller.listAsyncQuestionReceipts().some(r => r.threadId === threadId && r.requestId === "q-2"),
      false,
      "人工确认后须清除异步问答锁定回执",
    );
    assert.equal(storage.getItem("elves-question-receipts"), null, "人工确认解锁后须从 sessionStorage 移除回执锁避免刷新复活");
    assert.equal(
      projectDockEntries([], receiptStore.getState().owners[sideOwner].questions).questions[0]?.submissionState,
      undefined,
      "侧边面板解锁须刷新自身状态恢复 pending",
    );
    assert.equal(
      projectDockEntries([], receiptStore.getState().owners.main.questions).questions[0]?.submissionState,
      undefined,
      "侧边面板解锁必须同步刷新主面板审批区",
    );
    assert.equal(sideReloaded, 1, "侧边面板解锁须重读侧边会话");
    assert.equal(mainReloaded, 1, "同会话主面板在线时须同步重读主会话");
    assert.ok(requestsChangedEvents > prevChangedBeforeUnlock, "侧边面板解锁须触发侧栏刷新");

    // 核对 SideSessionView.tsx 传入 paneOnline 与 onReloadSide 接通生产侧边面板
    const sideViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
    assert.match(
      sideViewSrc,
      /createSideDockActionHandlers\(\{[\s\S]*?paneOnline[\s\S]*?onReloadSide/,
      "SideSessionView 须传入 paneOnline 与 onReloadSide 给 createSideDockActionHandlers",
    );

    // 5) LP-0229 第二轮回归：submitAsyncQuestion 收到 202 pending 后须立即自动调用 recoverAsyncQuestionReceipts()
    // 查询 /api/receipts/*，遇 404 须转为 unknown + receiptMissing=true，避免卡片永久停在「提交中…」
    const autoCalls = [];
    let resolveAutoReceiptRequest;
    let rejectAutoReceiptRequest;
    const autoReceiptTimer = setTimeout(() => rejectAutoReceiptRequest(new Error("等待自动 /api/receipts/* 核对请求超时")), 3000);
    const waitAutoReceiptRequest = new Promise((resolve, reject) => {
      resolveAutoReceiptRequest = () => {
        clearTimeout(autoReceiptTimer);
        resolve();
      };
      rejectAutoReceiptRequest = reject;
    });
    const autoReceiptStore = createReceiptStore();
    const autoLiveStore = createThreadLiveStore();
    const autoStorageMap = new Map();
    const autoCtrl = createApprovalController({
      sessionStore: useSessionStore,
      threadLiveStore: autoLiveStore,
      receiptStore: autoReceiptStore,
      storage: {
        getItem: k => (autoStorageMap.has(k) ? autoStorageMap.get(k) : null),
        setItem: (k, v) => autoStorageMap.set(k, String(v)),
        removeItem: k => autoStorageMap.delete(k),
      },
      queueHooks: {
        getDeviceId: () => "dev-1",
        getSelectedThreadId: () => threadId,
        isBackendOnline: () => true,
        onRequestsChanged: () => {},
      },
      transport: {
        requestJson: async reqPath => {
          autoCalls.push(reqPath);
          if (reqPath === "/api/action/answer") return { requestId: "auto-rec-229", state: "pending" };
          if (reqPath.startsWith("/api/receipts/")) {
            resolveAutoReceiptRequest();
            throw Object.assign(new Error("receipt not found"), { status: 404, code: 404 });
          }
          return { ok: true };
        },
      },
    });
    try {
      const qAuto = {
        id: "q-auto-229",
        method: "remote/requestUserInputAsync",
        params: { threadId, questions: [{ id: "f1", question: "是否自动核对？", options: [{ label: "是" }] }] },
      };
      autoReceiptStore
        .getState()
        .ingestProtocolRequests("main", [qAuto], { partition: "all", threadId, requestsEpoch: "ep-1", requestsRevision: 12, requestsKnown: true });
      const rawAuto = autoReceiptStore.getState().owners.main.questions[0];
      await autoCtrl.submitAsyncQuestion("main", threadId, rawAuto, { f1: { answers: ["是"] } });
      await waitAutoReceiptRequest;
      const settleDeadline = Date.now() + 3000;
      while (autoCtrl.getActiveQuestionCheckCount() > 0 && Date.now() < settleDeadline) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(autoCtrl.getActiveQuestionCheckCount(), 0, "自动回执核对请求须在超时前收敛结束");
      assert.ok(
        autoCalls.some(u => u.startsWith("/api/receipts/")),
        `submitAsyncQuestion 返回 pending 后必须自动发起 /api/receipts/* 核对，实测请求：${JSON.stringify(autoCalls)}`,
      );
      const autoRec = autoCtrl.listAsyncQuestionReceipts().find(r => r.threadId === threadId && r.requestId === "q-auto-229");
      assert.equal(autoRec?.state, "unknown", "自动核对遇 404 后须转为 unknown");
      assert.equal(autoRec?.receiptMissing, true, "自动核对遇 404 后须标记 receiptMissing=true");
    } finally {
      clearTimeout(autoReceiptTimer);
      autoCtrl.dispose();
    }
  } finally {
    controller.dispose();
  }
});

// ============================================================================
// LPK-projector-queue-p0-01：LP-0542 / LP-0063 / LP-0236 / LP-0339 行为回归测试
// ============================================================================

test("LP-0542：queuedDraftEditing 能力门控、stopGeneration 真实回执与守卫、canRetryFailedTurn/codexTurnRetry 严格门控", async () => {
  // 旧位置：assets/harness/features/composer/session-send-controller.js:1947,2235-2326 & scripts/conversation-pane.test.mjs:2219
  const server = await getWorkspaceSsrServer();
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createReceiptStore, createThreadLiveStore, createSidebarStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const { canRetryFailedTurn, projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { renderSpecialRoleRow } = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");

  const sentCalls = [];
  const receiptStore = createReceiptStore({ initialAuthEpoch: 1 });
  const liveStore = createThreadLiveStore();
  const sidebarStore = createSidebarStore();
  useSessionStore.getState().syncFromCoreState({ selectedThreadId: "t-cap-off", connected: true, readOnly: false, deviceId: "dev-lp0542" });
  let seq = 0;
  const controller = createComposerController({
    receiptStore,
    threadLiveStore: liveStore,
    sidebarStore,
    transport: {
      requestJson: async (endpoint, body) => {
        sentCalls.push({ endpoint, body });
        if (endpoint === "/api/action/send") {
          return { state: "completed", result: { ok: true, turnId: "turn-1", messageId: "msg-1", deliveryState: "accepted" } };
        }
        if (endpoint === "/api/action/setGoal") {
          return { state: "completed", result: { ok: true, goal: { id: "g-1" } } };
        }
        if (endpoint === "/api/action/stop") {
          const mode = body.threadId;
          if (mode === "t-cleanup") return { ok: true, cleanupPending: true };
          if (mode === "t-forced-claude") return { ok: true, forced: true };
          if (mode === "t-forced-agy") return { ok: true, forced: true };
          if (mode === "t-agy-stopped") return { ok: true, stopped: true };
          if (mode === "t-agy-req") return { ok: true, stopped: false };
          if (mode === "t-claude-ok") return { ok: true };
          if (mode === "t-codex-ok") return { ok: true };
          if (mode === "t-fail") throw new Error("网络断开");
        }
        return { state: "completed", result: { ok: true } };
      },
      getAuthScope: () => "scope-lp0542",
      isReadOnly: () => false,
      randomId: () => `lp0542-id-${++seq}`,
    },
  });

  try {
    const sampleComposerDraft = { prompt: "hello", skills: [{ name: "s1", path: "/s1" }] };

    // 1) queuedDraftEditing 未开启时绝不携带 composerDraft
    await controller.submitMessage({
      creating: false,
      threadId: "t-cap-off",
      backend: "codex",
      capabilities: { queuedDraftEditing: false },
      draft: { text: "hello", composerDraft: sampleComposerDraft },
    });
    assert.equal(Object.hasOwn(sentCalls.at(-1).body, "composerDraft"), false, "capabilities.queuedDraftEditing !== true 时发送载荷不得附带 composerDraft");

    // 2) queuedDraftEditing === true 且非 goalMode 时携带 composerDraft
    await controller.submitMessage({
      creating: false,
      threadId: "t-cap-on",
      backend: "codex",
      capabilities: { queuedDraftEditing: true },
      draft: { text: "hello", composerDraft: sampleComposerDraft },
    });
    assert.deepEqual(sentCalls.at(-1).body.composerDraft, sampleComposerDraft, "capabilities.queuedDraftEditing === true 且非目标模式时须携带 composerDraft");

    // 3) goalMode === true 时即使 queuedDraftEditing === true 也不携带 composerDraft
    await controller.submitMessage({
      creating: false,
      threadId: "t-cap-goal",
      backend: "codex",
      capabilities: { queuedDraftEditing: true },
      draft: { text: "goal text", goalMode: true, composerDraft: sampleComposerDraft },
    });
    assert.equal(Object.hasOwn(sentCalls.at(-1).body, "composerDraft"), false, "goalMode 下不得携带 composerDraft");

    // 4) 未显式传入 draft.composerDraft 时，三后端（codex/claude/antigravity）在 queuedDraftEditing === true 且非 goalMode 下须自动构造完整 composerDraft
    for (const backendName of ["codex", "claude", "antigravity"]) {
      const cmdSkill =
        backendName === "codex"
          ? { name: "audit", path: "/skills/audit/SKILL.md", _offset: 1, _order: 0 }
          : { name: "review", path: `${backendName}-skill:review`, backend: backendName, command: "review", _offset: 1, _order: 0 };
      const sentCountBefore = sentCalls.length;
      const submitRes = await controller.submitMessage({
        creating: false,
        threadId: `t-auto-draft-${backendName}`,
        backend: backendName,
        capabilities: { queuedDraftEditing: true, quotedReferences: true },
        draft: {
          text: " 检查 ",
          skills: [cmdSkill],
          fileMentions: [{ path: "python/sc-video-engine/temp/eval-arch/step2-compare.html", projectId: "proj-eval", unresolved: true, _offset: 4, _order: 1 }],
          inlineQuotes: [{ id: "iq-auto-1", kind: "message", text: "短引用", role: "assistant", _offset: 4, _order: 2 }],
          quotes: [{ id: "tq-auto-1", kind: "file", sourcePath: "README.md", text: "长引用内容" }],
        },
      });
      assert.equal(submitRes.status, "completed", `${backendName} submitMessage 须成功发送：${submitRes.error || ""}`);
      assert.equal(sentCalls.length, sentCountBefore + 1);
      const autoBody = sentCalls.at(-1).body;
      assert.ok(autoBody.composerDraft && typeof autoBody.composerDraft === "object", `${backendName} 未显式传 composerDraft 时须自动构造`);
      assert.equal(autoBody.composerDraft.text, " 检查 ");
      assert.equal(autoBody.composerDraft.skills.length, 1);
      assert.equal(autoBody.composerDraft.fileMentions.length, 1);
      assert.equal(autoBody.composerDraft.fileMentions[0].path, "python/sc-video-engine/temp/eval-arch/step2-compare.html");
      assert.equal(autoBody.composerDraft.fileMentions[0].projectId, "proj-eval");
      assert.equal("unresolved" in autoBody.composerDraft.fileMentions[0], false, "composerDraft.fileMentions 不得携带后端白名单外的 unresolved");
      assert.ok(
        Array.isArray(autoBody.composerDraft.fileMentions[0].promptRange) &&
          autoBody.composerDraft.fileMentions[0].promptRange[1] > autoBody.composerDraft.fileMentions[0].promptRange[0],
        "跨项目 fileMentions 须附带精确 promptRange",
      );
      assert.equal(autoBody.composerDraft.inlineQuotes.length, 1);
      assert.equal(autoBody.composerDraft.inlineQuotes[0].id, "iq-auto-1");
      assert.equal(autoBody.composerDraft.quotes.length, 1);
      assert.ok(Array.isArray(autoBody.quotes) && autoBody.quotes.length === 2, "顶层 quotes 须同时包含顶部引用与行内短引用");
    }

    // 4) stopGeneration：区分 6 种服务端真实回执文案 + 错误提示“停止失败” + reloadThread & onAfterStop + compacting/stopping 守卫
    const notices = [];
    const reloaded = [];
    const afterStops = [];
    const runStop = (threadId, backend, extra = {}) =>
      controller.stopGeneration("main", threadId, {
        backend,
        getCurrentThreadId: () => threadId,
        reloadThread: async id => {
          reloaded.push(id);
        },
        onAfterStop: id => {
          afterStops.push(id);
        },
        onNotice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
        ...extra,
      });

    assert.equal(await runStop("t-cleanup", "codex"), true);
    assert.deepEqual(notices.at(-1), { msg: "会话已停止，后台终端清理尚未确认", isError: false });
    assert.equal(await runStop("t-forced-claude", "claude"), true);
    assert.deepEqual(notices.at(-1), { msg: "Claude 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。", isError: false });
    assert.equal(await runStop("t-forced-agy", "antigravity"), true);
    assert.deepEqual(notices.at(-1), { msg: "Antigravity 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。", isError: false });
    assert.equal(await runStop("t-agy-stopped", "antigravity"), true);
    assert.deepEqual(notices.at(-1), { msg: "本轮已结束", isError: false });
    assert.equal(await runStop("t-agy-req", "antigravity"), true);
    assert.deepEqual(notices.at(-1), { msg: "已请求停止", isError: false });
    assert.equal(await runStop("t-claude-ok", "claude"), true);
    assert.deepEqual(notices.at(-1), { msg: "已停止", isError: false });
    assert.equal(await runStop("t-codex-ok", "codex"), true);
    assert.deepEqual(notices.at(-1), { msg: "已请求停止并清理此会话的后台终端", isError: false });
    assert.equal(reloaded.length, 7, "每次成功停止后须重载当前会话");
    assert.equal(afterStops.length, 7, "每次停止收尾解除 stopping 后须回调 onAfterStop 刷新末条可编辑态");

    assert.equal(await runStop("t-fail", "codex"), false);
    assert.equal(notices.at(-1).isError, true, "停止失败须以错误提示呈现");
    assert.equal(await runStop("t-codex-ok", "codex", { compacting: true }), false, "压缩锁定期间禁止触发停止");

    // 5) canRetryFailedTurn 与 codexTurnRetry 严格门控 + ConversationMessageRow 透传 canRetry
    const rateLimitError = { message: "429 Too Many Requests", statusCode: 429, codexErrorInfo: "UsageLimitExceeded" };
    const baseRetryInput = {
      backend: "codex",
      codexTurnRetrySupported: true,
      threadId: "t-retry",
      hasThread: true,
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
      threadRunning: false,
      hasPendingRequests: false,
      isLastRealTurn: true,
      turnId: "turn-err-1",
      turnStatus: "failed",
      error: rateLimitError,
    };
    assert.equal(canRetryFailedTurn(baseRetryInput), true, "Codex 满足全部条件且 codexTurnRetry=true 时允许重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, codexTurnRetrySupported: false }), false, "缺少 codexTurnRetry 能力时禁止重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, backend: "claude" }), false, "Claude 绝不显示重试按钮");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, backend: "antigravity" }), false, "Antigravity 绝不显示重试按钮");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, isLastRealTurn: false }), false, "非最新轮次禁止重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, compacting: true }), false, "压缩锁定期间禁止重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, hasPendingRequests: true }), false, "有待审批/问答请求时禁止重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, readOnly: true }), false, "只读态禁止重试");
    assert.equal(canRetryFailedTurn({ ...baseRetryInput, connected: false }), false, "离线态禁止重试");

    const projectedNoCap = projectTurnsToTranscript([{ id: "turn-err-1", status: "failed", error: rateLimitError, items: [] }], {
      backend: "codex",
      threadId: "t-retry",
      threadRunning: false,
      retryGate: { codexTurnRetrySupported: false },
    });
    const errItemNoCap = projectedNoCap.find(it => it.role === "error");
    assert.equal(errItemNoCap?.errorPayload?.canRetry, false, "未声明 codexTurnRetry 时投影错误项 canRetry 必须为 false");

    const rowSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx"), "utf8");
    assert.match(
      rowSrc,
      /<TurnErrorNotice[\s\S]*?canRetry=\{item\.errorPayload\?\.canRetry\}/,
      "ConversationMessageRow 须显式透传 item.errorPayload?.canRetry 给 TurnErrorNotice",
    );
    const htmlNoCap = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        renderSpecialRoleRow({
          item: errItemNoCap,
          isLastItem: true,
          pane: { paneId: "main", mode: "main", threadId: "t-retry", backend: "codex", readOnly: false },
          isRunning: false,
          onRetryTurnError: () => {},
        }),
      ),
    );
    assert.equal(htmlNoCap.includes("turn-error-retry-button"), false, "canRetry=false 时不得渲染重试按钮");
  } finally {
    controller.dispose();
  }
});

test("LP-0063：队列普通/禁用/已接受状态区分、取回前合并超限与目标互斥校验、合并草稿及位置锚点规范化", async () => {
  // 旧用例：scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:1874, 1973, 2159, 2480
  const server = await getWorkspaceSsrServer();
  const { projectQueuedMessages } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { QueueSection } = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  // 1) 旧用例 05-goal-queue-compaction.case.mjs:1874 — 普通引导、原生禁止发送及已接受残留保持各自状态（6 条断言）
  const rawQueue = [
    { id: "normal", text: "普通消息" },
    { id: "blocked", text: "暂不支持", pausedReason: "宿主暂不可用", canSendNow: false },
    { id: "accepted", text: "已接受", pausedReason: "旧异常", remoteDeliveryState: "accepted" },
  ];
  const projected = projectQueuedMessages(rawQueue);
  assert.equal(projected[0].canSendNow, true, "普通队列项缺省 canSendNow 应为 true");
  assert.equal(projected[1].canSendNow, false, "原生禁止发送项 canSendNow 应为 false");
  assert.equal(projected[2].remoteDeliveryState, "accepted", "已接受残留项应保留 accepted 状态");
  const queueHtml = renderToStaticMarkup(
    React.createElement(QueueSection, {
      items: projected,
      active: true,
      readOnly: false,
      supportsRemoteQueue: true,
      onSteerQueued: () => {},
      onResumeQueued: () => {},
      onEditQueued: () => {},
      onDeleteQueued: () => {},
    }),
  );
  const steerButtons = [...queueHtml.matchAll(/<button[^>]*data-role="queued-steer-btn"[^>]*>([\s\S]*?)<\/button>/g)];
  assert.equal(steerButtons.length, 3, "应渲染三条排队操作按钮");
  assert.match(steerButtons[0][1], /引导/);
  assert.equal(/\sdisabled(?:=""|=|\s|>)/.test(steerButtons[0][0]), false, "普通项「引导」按钮必须可用");
  assert.match(steerButtons[1][1], /重试/);
  assert.equal(/\sdisabled(?:=""|=|\s|>)/.test(steerButtons[1][0]), true, "原生禁止发送项「重试」按钮必须禁用");
  assert.match(steerButtons[2][1], /已发送/);
  assert.equal(/\sdisabled(?:=""|=|\s|>)/.test(steerButtons[2][0]), true, "已接受残留项「已发送」按钮必须禁用");

  // 2) 旧用例 05-goal-queue-compaction.case.mjs:2480 — 移除前合并超限校验（图片>8、目标引用互斥）且超限时 0 次调用 withdrawFromServer
  const notices = [];
  let withdrawCalls = 0;
  const currentDraftWith8Images = {
    text: "原草稿",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    quotes: [],
    attachments: Array.from({ length: 8 }, (_, idx) => ({
      id: `img-${idx}`,
      kind: "image",
      name: `i${idx}.png`,
      mime: "image/png",
      dataUrl: "data:image/png;base64,AQID",
      size: 3,
    })),
    goalMode: false,
    scheduledAtMs: null,
  };
  const msgWithImg = {
    id: "q-img",
    text: "带图排队消息",
    clientUserMessageId: "c-img",
    createdAt: 200,
    remoteImages: [{ source: "inline:1", url: "data:image/png;base64,AQID", mime: "image/png", name: "extra.png" }],
    context: {
      prompt: "带图排队消息",
      imageAttachments: [{ src: "inline:1", name: "extra.png" }],
      fileAttachments: [],
    },
  };

  const blockedImgRes = await auxMod.executeQueuedMessageWithdrawToDraft({
    threadId: "t-1",
    message: msgWithImg,
    currentDraft: currentDraftWith8Images,
    supportsQueuedWithdrawDraft: true,
    withdrawFromServer: async () => {
      withdrawCalls += 1;
      return { status: "completed", withdrawnDraft: { prompt: "带图排队消息" } };
    },
    reloadQueue: () => {},
    isOnline: () => true,
    hasActiveReceipt: () => false,
    isCurrentThread: () => true,
    showNotice: (msg, isError) => notices.push({ msg, isError }),
    onApplyDraft: () => {},
  });
  assert.equal(blockedImgRes.ok, false, "图片总数超过 8 张时必须提前拦截");
  assert.equal(withdrawCalls, 0, "合并超限时绝不得调用 removeQueued 移除原排队项");
  assert.match(notices[0]?.msg || "", /图片总数超过 8 张上限/);
  assert.equal(typeof auxMod.validateMergeBeforeWithdraw, "function", "useWorkspaceRootAux 须导出 validateMergeBeforeWithdraw");
  assert.equal(typeof auxMod.mergeOrdinaryDrafts, "function", "useWorkspaceRootAux 须导出 mergeOrdinaryDrafts");
  assert.equal(typeof auxMod.mergeQueueInsertBeforeIds, "function", "useWorkspaceRootAux 须导出 mergeQueueInsertBeforeIds");

  // 目标模式草稿合并带引用排队消息互斥
  notices.length = 0;
  const msgWithQuote = {
    id: "q-quote",
    text: "带引用",
    context: { quotes: [{ id: "qr1", kind: "message", text: "ctx" }] },
  };
  const blockedGoalRes = await auxMod.executeQueuedMessageWithdrawToDraft({
    threadId: "t-1",
    message: msgWithQuote,
    currentDraft: { ...currentDraftWith8Images, attachments: [], goalMode: true },
    supportsQueuedWithdrawDraft: true,
    withdrawFromServer: async () => {
      withdrawCalls += 1;
      return { status: "completed", withdrawnDraft: { prompt: "带引用" } };
    },
    reloadQueue: () => {},
    isOnline: () => true,
    hasActiveReceipt: () => false,
    isCurrentThread: () => true,
    showNotice: (msg, isError) => notices.push({ msg, isError }),
    onApplyDraft: () => {},
  });
  assert.equal(blockedGoalRes.ok, false, "目标模式草稿不得合并带引用的排队消息");
  assert.equal(withdrawCalls, 0, "目标引用互斥时绝不得移除原排队项");
  assert.match(notices[0]?.msg || "", /目标模式.*不支持合并带引用/);

  // 3) 已有普通草稿时取回合并（不覆盖丢稿）+ 位置锚点按当前存活队列排序 & 队尾权威空锚点不穿透旧兜底
  let appliedDraft = null;
  let appliedAnchors = null;
  const okRes = await auxMod.executeQueuedMessageWithdrawToDraft({
    threadId: "t-1",
    message: msgWithImg,
    currentDraft: { ...currentDraftWith8Images, attachments: [] },
    currentQueueIds: ["q-next-1", "q-next-2"],
    baseQueueInsertBeforeIds: ["q-next-2"],
    supportsQueuedWithdrawDraft: true,
    withdrawFromServer: async () => {
      withdrawCalls += 1;
      return {
        status: "completed",
        withdrawnDraft: {
          prompt: "带图排队消息",
          images: [{ kind: "inline", name: "extra.png", mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3 }],
          files: [],
        },
        queueInsertBeforeIds: ["q-next-1", "q-img"],
      };
    },
    reloadQueue: () => {},
    isOnline: () => true,
    hasActiveReceipt: () => false,
    isCurrentThread: () => true,
    showNotice: () => {},
    onApplyDraft: (draft, anchors) => {
      appliedDraft = draft;
      appliedAnchors = anchors;
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(withdrawCalls, 1);
  assert.equal(appliedDraft?.text, "原草稿\n带图排队消息", "已有普通草稿时取回须安全换行拼接而非覆盖丢稿");
  assert.equal(appliedDraft?.attachments?.length, 1, "取回图片附件须保留");
  assert.deepEqual(appliedAnchors, ["q-next-1", "q-next-2"], "合并位置锚点须排除被取回项并按当前存活队列顺序靠前排列");

  // 队尾取回：服务端显式返回空 queueInsertBeforeIds 时不得穿透旧锚点
  assert.deepEqual(auxMod.mergeQueueInsertBeforeIds([], [], { removedId: "q-tail", currentQueueIds: ["q-1", "q-2"] }), [], "队尾取回空锚点应保持空数组");
});

test("LP-0236：问答气泡与受鉴权截图、Claude 多问草稿身份与折叠、AGY optionsOnly、AGY 双向去重与 Codex 新建权限降级", async () => {
  // 旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:3504,4044,4180,4228,4301,4660,4687,5413
  const server = await getWorkspaceSsrServer();
  const { sessionStatusPresentation } = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/session-status.js")).href);
  const { extractClaudeQuestionReplies, projectDockEntries } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { resolveNewChatPermissionMode } = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const cardMod = await server.ssrLoadModule("/src/workspace/conversation/QuestionDeckCard.tsx");
  const { normalizeBlockingApprovalParams, blockingApprovalIdentity, blockingApprovalDraft, blockingRequestStates } =
    await server.ssrLoadModule("/src/protocol/approval-state.ts");
  const { setSession } = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const liveIngestMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-ingest.ts");

  // 0) 旧用例 :5413 — Codex 新建权限在管理员禁用旧权限时按 full-access -> guardian-approvals -> auto 降级
  const fullDefaults = {
    model: "gpt-fixture",
    reasoningEffort: "medium",
    permissionMode: "full-access",
    permissionModes: ["auto", "guardian-approvals", "full-access", "configured"],
  };
  assert.equal(resolveNewChatPermissionMode("codex", true, null, undefined, fullDefaults, [], ""), "full-access", "未选择时应显示独立服务默认权限");
  assert.equal(resolveNewChatPermissionMode("codex", true, null, "guardian-approvals", fullDefaults, [], ""), "guardian-approvals");
  const restrictedDefaults = {
    model: "gpt-fixture",
    reasoningEffort: "medium",
    permissionMode: "auto",
    permissionModes: ["auto", "configured"],
  };
  assert.equal(
    resolveNewChatPermissionMode("codex", true, null, "guardian-approvals", restrictedDefaults, [], ""),
    "auto",
    "管理员禁用记忆权限时须降级为 auto",
  );
  assert.equal(
    resolveNewChatPermissionMode("codex", true, "guardian-approvals", "guardian-approvals", restrictedDefaults, [], ""),
    "auto",
    "管理员禁用显式草稿权限时同样不得沿用被禁用权限，须降级为 auto",
  );

  // 1) 旧用例 :3504 — 侧边标签未读状态尊重正文已读和审批优先级（4 条断言）
  assert.equal(
    sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state,
    "idle",
    "明确的正文已读不显示蓝点",
  );
  assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true }).state, "unread", "正文未读保留蓝点");
  assert.equal(
    sessionStatusPresentation({
      id: "side-a",
      hasUnreadTurn: true,
      requests: [{ method: "item/commandExecution/requestApproval" }],
    }).state,
    "approval",
    "等待期间审批优先显示，不覆盖真实正文未读记录",
  );
  assert.equal(
    sessionStatusPresentation({
      id: "side-a",
      hasUnreadTurn: false,
      requests: [{ method: "remote/requestUserInputAsync" }],
    }).state,
    "reply",
    "问答使用三点气泡，不制造正文未读蓝点",
  );

  // 2) 旧用例 :4044 & :4660 — Claude & Antigravity 问答气泡提取（10 条断言）
  const claudeItem = {
    id: "claude-q-1",
    type: "dynamicToolCall",
    source: "claude",
    tool: "AskUserQuestion",
    status: "completed",
    arguments: {
      questions: [
        { question: "选择方案？", header: "方案" },
        { question: "提交吗？", header: "提交" },
      ],
    },
    questionAnswers: [
      { question: "选择方案？", answer: "方案一", images: [{ url: "inline:answer-image" }] },
      { question: "提交吗？", answer: null, images: [] },
    ],
    remoteImages: [{ source: "inline:answer-image", url: "/api/images/answer-image-12345678901234567890" }],
  };
  const claudeReplies = extractClaudeQuestionReplies(claudeItem);
  assert.equal(claudeReplies?.[0].answer, "方案一");
  assert.equal(claudeReplies?.[0].images?.[0]?.source, "inline:answer-image");
  assert.equal(claudeReplies?.[0].images?.[0]?.url, "/api/images/answer-image-12345678901234567890");
  assert.equal(claudeReplies?.[1].answer, null);
  assert.equal(
    extractClaudeQuestionReplies({ ...claudeItem, questionAnswers: [{ question: "选择方案？", answer: null, images: [] }] }),
    null,
    "拒答或没有结构化答案时保留原生工具卡片",
  );

  const agyItem = {
    id: "agy-q-1",
    type: "dynamicToolCall",
    source: "antigravity",
    tool: "ask_question",
    status: "completed",
    arguments: { questions: JSON.stringify([{ question: "选择构建范围？", header: "构建" }, { question: "补充备注？" }]) },
    questionAnswers: [
      { question: "选择构建范围？", answer: "仅编译独立客户端 EXE" },
      { question: "补充备注？", answer: null },
    ],
  };
  const agyReplies = extractClaudeQuestionReplies(agyItem);
  assert.equal(agyReplies?.[0].header, "构建");
  assert.equal(agyReplies?.[0].answer, "仅编译独立客户端 EXE");
  assert.equal(agyReplies?.[1].answer, null);
  assert.equal(
    extractClaudeQuestionReplies({ ...agyItem, questionAnswers: [{ question: "选择构建范围？", answer: null }] }),
    null,
    "全部跳过或未作答时不生成已回答用户气泡",
  );
  assert.equal(extractClaudeQuestionReplies({ ...agyItem, status: "inProgress" }), null);

  // 3) 旧用例 :4180 & :4228 — Claude 实时多问折叠容器、补齐 multiSelect/submitted 保留草稿、新问题隔离身份
  setSession({ device: { id: "device-lp0236" } });
  blockingRequestStates.set("thread-lp0236", { sourceVersion: 1 });
  assert.equal(typeof cardMod.resolveQuestionDeckDraftKey, "function", "QuestionDeckCard 须导出 resolveQuestionDeckDraftKey 接入 blockingApprovalDraftKey");
  assert.equal(typeof cardMod.resolveQuestionDeckIdentity, "function", "QuestionDeckCard 须导出 resolveQuestionDeckIdentity 接入 blockingApprovalIdentity");
  assert.equal(typeof cardMod.hydrateQuestionStepStateFromDraft, "function", "QuestionDeckCard 须导出 hydrateQuestionStepStateFromDraft");
  assert.equal(typeof cardMod.persistQuestionStepStateToDraft, "function", "QuestionDeckCard 须导出 persistQuestionStepStateToDraft");

  const qReqBase = {
    id: "native-question-one",
    questions: [
      {
        id: "q",
        header: "分支",
        prompt: "选择？",
        question: "选择？",
        options: [
          { id: "A", label: "A" },
          { id: "B", label: "B" },
        ],
      },
    ],
  };
  const htmlClaudeMulti = renderToStaticMarkup(
    React.createElement(cardMod.QuestionDeckCard, {
      questionRequest: qReqBase,
      allQuestions: [qReqBase],
      activeRequestIndex: 0,
      onSelectRequest: () => {},
      backgroundApprovalCount: 0,
      onCollapse: () => {},
      isMobile: false,
      readOnly: false,
      reducedMotion: false,
    }),
  );
  assert.ok(htmlClaudeMulti.includes("question-other-collapsible"), "带预设选项的自由回答默认须包裹在 .question-other-collapsible 容器中");
  assert.ok(htmlClaudeMulti.includes("is-collapsed"), "无草稿时自由回答默认折叠为 .is-collapsed");

  const keyInitial = cardMod.resolveQuestionDeckDraftKey(qReqBase, "thread-lp0236");
  const idInitial = cardMod.resolveQuestionDeckIdentity(qReqBase, "thread-lp0236");
  const qReqWithMulti = {
    ...qReqBase,
    questions: [{ ...qReqBase.questions[0], multiSelect: true }],
  };
  assert.equal(cardMod.resolveQuestionDeckIdentity(qReqWithMulti, "thread-lp0236"), idInitial, "补齐 multiSelect 不改变身份");
  assert.equal(cardMod.resolveQuestionDeckDraftKey(qReqWithMulti, "thread-lp0236"), keyInitial, "补齐 multiSelect 不改变草稿键");
  const qReqSubmitted = { ...qReqWithMulti, nativeQuestionSubmitted: true };
  assert.notEqual(cardMod.resolveQuestionDeckIdentity(qReqSubmitted, "thread-lp0236"), idInitial, "进入 submitted 态须改变身份防止重放");
  assert.equal(cardMod.resolveQuestionDeckDraftKey(qReqSubmitted, "thread-lp0236"), keyInitial, "进入 submitted 态草稿键不变以原位保留已填答案");
  const qReqNew = { ...qReqBase, id: "native-question-two" };
  assert.notEqual(cardMod.resolveQuestionDeckDraftKey(qReqNew, "thread-lp0236"), keyInitial, "新问答必须生成独立草稿键不串用旧草稿");

  const draftMap = blockingApprovalDraft("thread-lp0236", cardMod.buildQuestionApprovalDescriptor(qReqBase));
  cardMod.persistQuestionStepStateToDraft(
    qReqBase,
    { currentIndex: 0, answers: { q: ["A"] }, customInputs: {}, autoAdvanceStartedAtMs: null, autoAdvanceCancelled: false },
    draftMap,
  );
  const restoredSubmitted = cardMod.hydrateQuestionStepStateFromDraft(
    qReqSubmitted,
    blockingApprovalDraft("thread-lp0236", cardMod.buildQuestionApprovalDescriptor(qReqSubmitted)),
  );
  assert.deepEqual(restoredSubmitted.answers.q, ["A"], "submitted 锁定态须原位保留用户已选草稿");
  const restoredNew = cardMod.hydrateQuestionStepStateFromDraft(
    qReqNew,
    blockingApprovalDraft("thread-lp0236", cardMod.buildQuestionApprovalDescriptor(qReqNew)),
  );
  assert.equal(restoredNew.answers.q, undefined, "新问答不得串用旧草稿");

  // normalizeBlockingApprovalParams 5 组原断言
  const normalizeCases = [
    {
      params: { questions: [{ id: "q1", multiSelect: true }] },
      options: { stripNativeState: true },
      expected: { questions: [{ id: "q1", multiSelect: true }] },
    },
    {
      params: { nativeQuestion: { id: "nq", state: "waiting" } },
      options: { stripNativeState: false },
      expected: { nativeQuestion: { id: "nq", state: "waiting" } },
    },
    { params: { nativeQuestion: { id: "nq", state: "waiting" } }, options: { stripNativeState: true }, expected: { nativeQuestion: { id: "nq" } } },
    {
      params: { nativeQuestion: { id: "nq", state: "waiting" }, questions: [{ id: "q1", multiSelect: true }] },
      options: { stripNativeState: false },
      expected: { nativeQuestion: { id: "nq", state: "waiting" }, questions: [{ id: "q1" }] },
    },
    {
      params: { nativeQuestion: { id: "nq", state: "waiting" }, questions: [{ id: "q1", multiSelect: true }] },
      options: { stripNativeState: true },
      expected: { nativeQuestion: { id: "nq" }, questions: [{ id: "q1" }] },
    },
  ];
  for (const row of normalizeCases) {
    assert.deepEqual(normalizeBlockingApprovalParams(row.params, row.options), row.expected);
  }
  const rawReqForProto = {
    id: "native-question-one",
    method: "item/tool/requestUserInput",
    params: { nativeQuestion: { id: "native-question-one", state: "waiting" }, questions: [{ id: "q", question: "选择？", options: [{ label: "A" }] }] },
  };
  assert.equal(typeof blockingApprovalIdentity("thread-lp0236", rawReqForProto), "string");

  // 4) 旧用例 :4301 — Antigravity 原生 optionsOnly 选项提问（投影 + 渲染）
  const agyDock = projectDockEntries([], [makeAgyOptionsOnlyQuestionRequest("agy-req-1")]);
  const agyQ = agyDock.questions[0];
  assert.equal(agyQ.allOptionsOnly, true);
  assert.equal(agyQ.questions[0].allowCustomInput, false);
  assert.equal(agyQ.questions[0].options[1].id, "branch_dev", "optionsOnly 提问选项提交值须为协议 optionId");
  const agyHtml = renderToStaticMarkup(
    React.createElement(cardMod.QuestionDeckCard, {
      questionRequest: agyQ,
      allQuestions: [agyQ],
      activeRequestIndex: 0,
      onSelectRequest: () => {},
      backgroundApprovalCount: 0,
      onCollapse: () => {},
      isMobile: false,
      readOnly: false,
      reducedMotion: false,
    }),
  );
  assert.equal(/<(?:input|textarea)\b/.test(agyHtml), false, "ACP optionsOnly 不接受自由文本，不显示输入框");
  assert.match(agyHtml, /仅支持选择 Antigravity 提供的选项/);
  assert.match(agyHtml, />取消<\/button>/);
  assert.match(agyHtml, />提交回答<\/span>/);

  // 5) 旧用例 :4687 — Antigravity 问答实时事件按题干双向精准去重（3 条原断言）
  assert.equal(typeof liveIngestMod.reconcileAgyAskQuestionItems, "function", "live-ingest 须导出 reconcileAgyAskQuestionItems 供实时事件流复用");
  const agyItems = [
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
  ];
  const makeAgyAsk = (id, question, answer) => ({
    id,
    type: "dynamicToolCall",
    source: "antigravity",
    tool: "ask_question",
    status: "completed",
    questionAnswers: [{ question, answer }],
  });
  liveIngestMod.reconcileAgyAskQuestionItems(agyItems, makeAgyAsk("agy-tool-tc-2", "确认发布？", "立即发布"));
  assert.deepEqual(
    agyItems.map(i => i.id),
    ["agy-question-reply-1", "agy-msg-1", "agy-tool-tc-2"],
  );
  liveIngestMod.reconcileAgyAskQuestionItems(agyItems, makeAgyAsk("agy-tool-tc-1", "选择方案？", "方案 A"));
  assert.deepEqual(
    agyItems.map(i => i.id),
    ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"],
  );
  liveIngestMod.reconcileAgyAskQuestionItems(agyItems, makeAgyAsk("agy-question-reply-late", "确认发布？", "立即发布"));
  assert.deepEqual(
    agyItems.map(i => i.id),
    ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"],
  );
});

test("LP-0339：Antigravity 被动唤醒历史视图末轮运行态（含子代理与压缩锁定隔离）与 mergeHistoryTurn 冷却期合并保护", async () => {
  // 旧用例：scripts/harness-ui-state/15-streaming-scheduler-worker.case.mjs:3068, 3145
  const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { mergeHistoryTurn } = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history.ts");

  // 1) 旧用例 :3068 — 主视图命中 passiveActiveTurnId 且未压缩锁定：running:true 并隐藏 interrupted “已停止”；子代理/未命中/压缩锁定均保留“已停止”
  const interruptedTurn = {
    id: "t-last",
    status: "interrupted",
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "你好" }] },
      { id: "m1", type: "agentMessage", status: "completed", phase: "final_answer", text: "阶段答复" },
      { id: "c1", type: "commandExecution", status: "completed", command: "cargo test" },
    ],
  };
  const projectPassive = ({ viewKind = "thread", paneMode = "main", passiveActiveTurnId = "t-last", compacting = false }) => {
    const items = projectTurnsToTranscript([interruptedTurn], {
      backend: "antigravity",
      threadId: "agy-passive-1",
      threadRunning: true,
      viewKind,
      paneMode,
      passiveActiveTurnId,
      passiveStartedAtMs: Date.now() - 2000,
      compacting,
    });
    return {
      items,
      hasStoppedMarker: items.some(it => it.role === "system" && it.turnEndNote?.text === "已停止"),
      hasStandaloneAssistant: items.some(it => it.role === "assistant" && it.id === "m1"),
    };
  };

  const activeHit = projectPassive({ viewKind: "thread", paneMode: "main", passiveActiveTurnId: "t-last", compacting: false });
  assert.equal(activeHit.hasStoppedMarker, false, "被唤醒续跑中的 interrupted 末轮不得同时展示“已停止”");
  assert.equal(activeHit.hasStandaloneAssistant, false, "命中 passiveActiveTurnId 时 finalMessageIndex(running:true) 须返回 -1，不提前提升为最终回复");

  const subagentMiss = projectPassive({ viewKind: "subagent", paneMode: "subagent", passiveActiveTurnId: "t-last", compacting: false });
  assert.equal(subagentMiss.hasStoppedMarker, true, "子代理视图不得启用 passiveAgyRunning，须保留“已停止”");
  assert.equal(subagentMiss.hasStandaloneAssistant, true, "子代理视图不得标记被动运行态，应保持最终回复展示");

  const otherIdMiss = projectPassive({ viewKind: "thread", paneMode: "main", passiveActiveTurnId: "t-other", compacting: false });
  assert.equal(otherIdMiss.hasStoppedMarker, true, "未命中 passiveActiveTurnId 时须保留“已停止”");
  assert.equal(otherIdMiss.hasStandaloneAssistant, true);

  const compactLocked = projectPassive({ viewKind: "thread", paneMode: "main", passiveActiveTurnId: "t-last", compacting: true });
  assert.equal(compactLocked.hasStoppedMarker, true, "压缩锁定时不得启用 passiveAgyRunning，须保留“已停止”");
  assert.equal(compactLocked.hasStandaloneAssistant, true);

  // 2) 旧用例 :3145 — mergeHistoryTurn 冷却期补全与 passiveStreaming（6 条原断言）
  const currentCooldownTurn = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余" },
    ],
  };
  const mergeState = {
    thread: { id: "agy-r3", backend: "antigravity", viewKind: "thread", passiveActiveTurnId: null },
    turns: new Map([["t1", currentCooldownTurn]]),
    itemVersions: new Map([
      ["t1:agy-msg-1", 5],
      ["t1:agy-thought-1", 5],
    ]),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    transcriptEvents: new Map(),
  };
  const serverCooldownSnapshot = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考+完整补全"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余分片合并" },
    ],
  };
  const mergedGrew = mergeHistoryTurn(serverCooldownSnapshot, 6, { cached: false, state: mergeState });
  assert.equal(mergedGrew.items[0].content[0], "前段思考+完整补全", "重连快照更长时必须补全冷却期追加的 reasoning");
  assert.equal(mergedGrew.items[1].text, "残余分片合并", "重连快照更长时必须补全冷却期追加的 agentMessage");
  assert.equal(
    mergeHistoryTurn(serverCooldownSnapshot, 4, { cached: false, state: mergeState }).items[1].text,
    "残余",
    "本地在本次读取后有更新（newer）时不得被旧快照覆盖",
  );
  const staleShorter = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残" },
    ],
  };
  assert.equal(mergeHistoryTurn(staleShorter, 6, { cached: false, state: mergeState }).items[1].text, "残余", "服务端快照更短时不得截断本地已完成正文");

  const liveExtraTurn = {
    id: "t-pass",
    status: "completed",
    items: [
      { id: "m-old", type: "agentMessage", status: "completed", text: "旧内容" },
      { id: "m-live-extra", type: "agentMessage", status: "inProgress", text: "被动续跑实时项" },
    ],
  };
  const snapWithoutExtra = { id: "t-pass", status: "completed", items: [{ id: "m-old", type: "agentMessage", status: "completed", text: "旧内容" }] };
  const passiveStateMain = {
    thread: { id: "agy-r3", backend: "antigravity", viewKind: "thread", passiveActiveTurnId: "t-pass" },
    turns: new Map([["t-pass", liveExtraTurn]]),
    itemVersions: new Map([["t-pass:m-live-extra", 10]]),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    transcriptEvents: new Map(),
  };
  assert.equal(
    mergeHistoryTurn(snapWithoutExtra, 12, { cached: false, state: passiveStateMain }).items.some(i => i.id === "m-live-extra"),
    true,
    "非子代理被动唤醒末轮必须启用流式防回退保护",
  );
  const passiveStateSub = { ...passiveStateMain, thread: { id: "agy-sub", backend: "antigravity", viewKind: "subagent", passiveActiveTurnId: "t-pass" } };
  assert.equal(
    mergeHistoryTurn(snapWithoutExtra, 12, { cached: false, state: passiveStateSub }).items.some(i => i.id === "m-live-extra"),
    false,
    "子代理视图不得启用 passiveStreaming 保留旧项",
  );
});
