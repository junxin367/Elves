// 跨设备并发与异常恢复专项审查回归测试（原样恢复自 6072e9be6，仅调整 TS 模块路径与加载器）：
// - [P0-2 & P1-5] approval-requests.ts：异步问答同 revision 读取不复活已答问题、快照消失自动清理回执与草稿、recoverQuestionReceipts 404 标记 receiptMissing；
// - [P0-3 & P2-8] pending.ts：withdrawScheduledMessage 回执 404 首次标记 receiptMissing 并保存，二次 404 不重复写盘；
// - [P1-4] message-edit.ts + history.ts + events.ts：提交在途绝不误退、pruneCachedHistory 裁剪目标时自动退出并保留未提交文字与引用、turn/started 与 contextCompaction 触发 abortIdleMessageEdit。
// 注：原基线中依赖已删除旧 Vanilla 视图控制器（approvals.js、session-aux-controller.js、history-view.js、goal/composer-submission.js、composer/drafts.js）的 DOM 用例已记录于 temp/protocol-migration-report.md。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

const noop = () => {};
const asyncNoop = async () => {};

let protocolTsHookReady = false;
function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        throw err;
      }
    },
  });
}

function addDualMock(mocks, relNoExt, value) {
  mocks[relNoExt] = value;
  mocks[relNoExt + ".ts"] = value;
}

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
