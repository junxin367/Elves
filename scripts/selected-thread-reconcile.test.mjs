// 侧栏刷新后复核当前主会话：占用提示同步（AGY-007）与外部变化后的静默重读（AGY-008 遗留）的判定规则。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer as createViteServer } from "vite";
import "./harness-test-safety.mjs";
import { findCalls, getObjProp, hasAstNode, parseTsxFile } from "./harness-ast.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
const { OWNERSHIP_RETRY_DELAY_MS, createSelectedThreadReconciler } = await importWorkspaceModule(
  "apps/elves-workspace/src/protocol/sidebar/selected-thread-reconcile.ts",
);

const ID = "antigravity-a";

function fixture() {
  let clock = 1_000_000;
  const reconciler = createSelectedThreadReconciler({ now: () => clock });
  const evaluate = (patch = {}) =>
    reconciler.evaluate({
      scope: "device-1",
      id: ID,
      row: { externalWriter: false, updatedAt: 100, ...patch.row },
      thread: { id: ID, externalWriter: false, ...patch.thread },
      active: false,
      busy: false,
      contentReconcile: true,
      ...Object.fromEntries(Object.entries(patch).filter(([key]) => !["row", "thread"].includes(key))),
    });
  return {
    evaluate,
    reconciler,
    advance: ms => {
      clock += ms;
    },
  };
}

test("刚选中会话时只记录基线，不触发重读", () => {
  const { evaluate } = fixture();
  assert.deepEqual(evaluate({ row: { externalWriter: true } }), { reload: false, reason: "" });
});

test("先打开会话、之后被占用：列表变为占用时重读一次", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { externalWriter: true } }), { reload: true, reason: "ownership" });
});

test("占用释放同样触发重读", () => {
  const { evaluate } = fixture();
  evaluate({ row: { externalWriter: true }, thread: { externalWriter: true } });
  assert.deepEqual(evaluate({ row: { externalWriter: false }, thread: { externalWriter: true } }), { reload: true, reason: "ownership" });
});

test("详情重读后两边一致，不再触发", () => {
  const { evaluate } = fixture();
  evaluate();
  evaluate({ row: { externalWriter: true } });
  assert.equal(evaluate({ row: { externalWriter: true }, thread: { externalWriter: true } }).reload, false);
});

test("列表与详情持续不一致时同一列表值最多补读一次", () => {
  const { evaluate, advance } = fixture();
  evaluate();
  const mismatch = { row: { externalWriter: true } };
  assert.equal(evaluate(mismatch).reload, true);
  advance(OWNERSHIP_RETRY_DELAY_MS - 1);
  assert.equal(evaluate(mismatch).reload, false, "间隔不足不补读");
  advance(1);
  assert.equal(evaluate(mismatch).reload, true, "间隔足够后补读最后一次");
  advance(60_000);
  assert.equal(evaluate(mismatch).reload, false, "两次之后不再重试");
});

test("持续不一致后列表值翻转，重新获得补读机会", () => {
  const { evaluate, advance } = fixture();
  evaluate();
  evaluate({ row: { externalWriter: true } });
  advance(OWNERSHIP_RETRY_DELAY_MS);
  evaluate({ row: { externalWriter: true } });
  advance(60_000);
  assert.equal(evaluate({ row: { externalWriter: true } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: false }, thread: { externalWriter: true } }).reload, true);
});

test("占用状态未知（null 或缺失）不当作已占用或已释放", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { externalWriter: null } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true }, thread: { externalWriter: undefined } }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: undefined }, thread: { externalWriter: true } }).reload, false);
});

test("已有读取在途时不触发，也不消耗补读机会", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { externalWriter: true }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { externalWriter: true } }).reload, true);
});

test("AGY 内容：列表 updatedAt 推进且本会话空闲，静默重读并吸收基线", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { updatedAt: 200 } }), { reload: true, reason: "content" });
  assert.equal(evaluate({ row: { updatedAt: 200 } }).reload, false, "同一个值不重复重读");
  assert.equal(evaluate({ row: { updatedAt: 300 } }).reload, true, "再次推进再重读");
});

test("本会话自己执行期间和刚结束的第一次刷新不当作外部变化", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: 200 }, active: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 300 }, active: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 400 } }).reload, false, "执行刚结束的这次刷新只吸收基线");
  assert.equal(evaluate({ row: { updatedAt: 500 } }).reload, true, "之后的推进才是外部变化");
});

test("非 AGY 会话只吸收基线，不做内容重读", () => {
  const { evaluate } = fixture();
  evaluate({ contentReconcile: false });
  assert.equal(evaluate({ row: { updatedAt: 200 }, contentReconcile: false }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 200 }, contentReconcile: true }).reload, false, "基线已吸收");
});

test("读取在途时内容推进保留旧基线，空闲后再重读", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: 200 }, busy: true }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 200 } }).reload, true);
});

test("updatedAt 缺失或没有变化时不重读", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.equal(evaluate({ row: { updatedAt: null } }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 100 } }).reload, false);
  assert.equal(evaluate({ row: { updatedAt: 50 } }).reload, false, "时间倒退不算外部变化");
});

test("占用与内容同时变化只触发一次，原因为占用", () => {
  const { evaluate } = fixture();
  evaluate();
  assert.deepEqual(evaluate({ row: { externalWriter: true, updatedAt: 200 } }), { reload: true, reason: "ownership" });
  assert.equal(evaluate({ row: { externalWriter: true, updatedAt: 200 }, thread: { externalWriter: true } }).reload, false, "内容基线已随同一次重读吸收");
});

test("详情尚未加载或身份不一致时不判断，换会话重新记录基线", () => {
  const { evaluate, reconciler } = fixture();
  assert.equal(evaluate({ thread: { id: "antigravity-b" } }).reload, false);
  assert.equal(reconciler.evaluate({ scope: "device-1", id: ID, row: { externalWriter: true, updatedAt: 1 }, thread: null }).reload, false);
  assert.equal(reconciler.evaluate({ scope: "device-1", id: ID, row: null, thread: { id: ID } }).reload, false);
  evaluate();
  assert.equal(
    reconciler.evaluate({
      scope: "device-1",
      id: "antigravity-b",
      row: { externalWriter: true, updatedAt: 9 },
      thread: { id: "antigravity-b", externalWriter: false },
      contentReconcile: true,
    }).reload,
    false,
    "换会话先记录基线",
  );
  assert.equal(
    reconciler.evaluate({
      scope: "device-2",
      id: "antigravity-b",
      row: { externalWriter: true, updatedAt: 9 },
      thread: { id: "antigravity-b", externalWriter: false },
      contentReconcile: true,
    }).reload,
    false,
    "换设备同样重新记录",
  );
});

// ==================== LPK-queue-01（LP-0493 / LP-0642 / LP-0645 / LP-0646 / LP-0647 / LP-0648 / LP-0649） ====================

let queueSsrServer = null;
async function getQueueSsrServer() {
  if (!queueSsrServer) {
    queueSsrServer = await createViteServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
    });
  }
  return queueSsrServer;
}
after(async () => {
  if (queueSsrServer) {
    await queueSsrServer.close();
    queueSsrServer = null;
  }
});

async function createQueueApprovalFixture({ requestJson, runtimeHooks = {}, queuedMessages = [] } = {}) {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createReceiptStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const notices = [];
  const prevSessionState = useSessionStore.getState();
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-q1" });
  liveStore.getState().ingestThreadMeta("t-q", { id: "t-q", backend: "codex", instanceId: "codex:local" });
  if (queuedMessages.length) {
    liveStore.getState().ingestQueueSnapshot("t-q", { queuedMessages, queueEpoch: "ep-1", queueRevision: 1, authoritative: true });
  }
  const approval = createApprovalController({
    transport: {
      requestJson: requestJson || (async () => ({ state: "completed", result: { ok: true } })),
      randomId: () => `req-${Math.random().toString(16).slice(2, 8)}`,
    },
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
  });
  if (typeof approval.setQueueRuntimeHooks === "function") {
    approval.setQueueRuntimeHooks({
      onNotice: (message, isError = false) => notices.push({ message, isError }),
      getDeviceId: () => "dev-q1",
      getRecoveryScope: () => "scope-q1",
      getRecoveryGeneration: () => 1,
      getSelectedThreadId: () => "t-q",
      isBackendOnline: () => true,
      isThreadReadOnly: () => false,
      supportsQueueEditRecovery: () => true,
      ...runtimeHooks,
    });
  }
  return {
    approval,
    liveStore,
    receiptStore,
    notices,
    cleanup: () => {
      approval.dispose();
      useSessionStore.setState(prevSessionState);
    },
  };
}

function makeFakePointerList({ scrollHeight = 200, clientHeight = 100, top = 0, bottom = 100, rowIds = ["m1", "m2", "m3"] } = {}) {
  const listeners = new Map();
  let captured = new Set();
  const rows = rowIds.map((id, idx) => ({
    dataset: { messageId: id },
    getBoundingClientRect: () => ({ top: idx * 34, bottom: (idx + 1) * 34, height: 34 }),
  }));
  return {
    scrollTop: 40,
    scrollHeight,
    clientHeight,
    captured,
    releaseCalls: [],
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top }),
    querySelectorAll: () => rows,
    setPointerCapture: id => captured.add(id),
    hasPointerCapture: id => captured.has(id),
    releasePointerCapture: id => {
      captured.delete(id);
      listeners.get("__released__")?.push(id);
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type);
      if (list)
        listeners.set(
          type,
          list.filter(item => item !== fn),
        );
    },
    dispatch: (type, event) => {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    hasListener: type => (listeners.get(type) || []).length > 0,
  };
}

test("LP-0493：persistQueuedEdits 处理 sessionStorage 禁用异常（required=true/false）、同步写 IndexedDB 与 finishQueuedMessageEdit 存储键一致", async () => {
  const deletionMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/thread-deletion.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const queueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const coreStores = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const notices = [];
  const putCalls = [];
  const removeCalls = [];
  const origPut = coreStores.recoveryStore.put;
  const origRemove = coreStores.recoveryStore.remove;
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-493" } });
  coreStores.recoveryStore.put = async (scope, records) => {
    putCalls.push({ scope, records });
  };
  coreStores.recoveryStore.remove = async (scope, kind, id) => {
    removeCalls.push({ scope, kind, id });
  };

  try {
    const hooks = deletionMod.createWorkspaceThreadDeletionHostHooks({
      composer: {
        deleteDraft: async () => {},
        clearFailedRecoveriesForThread: async () => 0,
        cancelPromptOptimizationsForThread: () => 0,
      },
      getCurrentDeviceId: () => "dev-493",
      getRecoveryScope: () => "scope-493",
      getSelectedThreadId: () => "t-493",
      onNotice: (message, isError = false) => notices.push({ message, isError }),
    });

    // 1) sessionStorage getter 本身抛 SecurityError 时，required=true 必须抛旧文案，required=false 弹错误提示
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage disabled");
      },
    });
    assert.throws(
      () => hooks.persistQueuedEdits(true),
      /无法保存队列编辑草稿，操作未提交。请允许此网页使用浏览器会话存储。/,
      "sessionStorage 禁用且 required=true 时必须抛出旧版错误文案",
    );
    hooks.persistQueuedEdits(false);
    assert.equal(notices.at(-1)?.message, "无法保存队列编辑草稿，请保持页面打开并完成发送。");
    assert.equal(notices.at(-1)?.isError, true);

    // 2) 正常存储：写入 elves-queue-edits（剥离 hydrating/completing）并按 threadIdOverride 同步调用 persistQueuedEditDraft
    const storeMap = new Map();
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
        setItem: (k, v) => storeMap.set(k, String(v)),
        removeItem: k => storeMap.delete(k),
      },
    });
    const edit = {
      threadId: "t-override",
      editId: "edit-493",
      deviceId: "dev-493",
      message: { id: "m-1" },
      originalText: "a",
      text: "b",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      backup: { text: "", skills: [], fileMentions: [], inlineQuotes: [] },
      state: "editing",
      hydrating: true,
      completing: true,
    };
    queueState.queuedEdits.clear();
    queueState.queuedEdits.set("t-override", edit);
    hooks.persistQueuedEdits(false, "t-override");
    await Promise.resolve();
    const persisted = JSON.parse(storeMap.get("elves-queue-edits") || "[]");
    assert.equal(persisted.length, 1);
    assert.equal("hydrating" in persisted[0], false, "sanitizeQueuedEdit 须剥离 hydrating");
    assert.equal("completing" in persisted[0], false, "sanitizeQueuedEdit 须剥离 completing");
    assert.equal(putCalls.length, 1, "persistQueuedEdits 须按 threadIdOverride 同步调用 persistQueuedEditDraft");
    assert.equal(putCalls[0].records[0].id, "edit-493");

    // 3) pending.ts finishQueuedMessageEditHook 必须使用 elves-queue-edits 键而非拼错的 elves-queued-edits，并清理 IndexedDB
    const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
      auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-493", authScope: "scope-493", authenticated: true, readOnly: false }) },
      conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
      composer: {
        saveDraft: async () => {},
        loadDraft: async () => null,
        deleteDraft: async () => {},
        saveAbortedMessageEditRecovery: async () => {},
        cancelPromptOptimizationsForThread: () => 0,
      },
      approval: { reloadQueue: async () => [] },
      sidebar: { loadSidebar: async () => {} },
      transport: { request: async () => ({}) },
      messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
      stores: {
        threadLive: { getState: () => ({}) },
        receipt: { getState: () => ({ authEpoch: 1 }) },
        streamPacer: { clearThreadPacerEntries: () => 0, clearAllPacerEntries: () => {} },
      },
      getSelectedThreadId: () => "t-override",
      showNotice: (message, isError = false) => notices.push({ message, isError }),
      getRecoveryScope: () => "scope-493",
    });
    pendingHooks.finishQueuedMessageEdit(edit);
    await Promise.resolve();
    assert.equal(storeMap.has("elves-queue-edits"), false, "finishQueuedMessageEdit 须清理 elves-queue-edits");
    assert.equal(storeMap.has("elves-queued-edits"), false, "不得写入拼错键名 elves-queued-edits");
    assert.equal(
      removeCalls.some(c => c.kind === "queue-edit" && c.id === "edit-493"),
      true,
      "finishQueuedMessageEdit 须清理 IndexedDB queue-edit",
    );

    // 4) LP-0493：sidebarController 删除会话触发 onThreadDeleted 内部 persistQueuedEdits 抛错告警时，
    // 紧随其后的非错误「会话已永久删除」通知不得覆盖该存储告警
    const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
    const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
    const sbSession = storesMod.useSessionStore;
    sbSession.getState().reset();
    const sbStore = storesMod.createSidebarStore();
    const sbLive = storesMod.createThreadLiveStore();
    const sbReceipt = storesMod.createReceiptStore();
    sbSession.getState().syncFromCoreState({ authenticated: true, connected: true, transportConnected: true, deviceId: "dev-493" });
    const sbStorage = new Map();
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: k => (sbStorage.has(k) ? sbStorage.get(k) : null),
        setItem: (k, v) => {
          if (k === "elves-queue-edits") throw new DOMException("blocked", "SecurityError");
          sbStorage.set(k, String(v));
        },
        removeItem: k => {
          if (k === "elves-queue-edits") throw new DOMException("blocked", "SecurityError");
          sbStorage.delete(k);
        },
      },
    });
    const sbNotices = [];
    const sbCtrl = sidebarMod.createSidebarController({
      transport: {
        action: async () => ({ ok: true, deleted: true, threadId: "t-del-493" }),
        request: async () => ({ projects: [], recent: [], pinnedThreads: [] }),
        getAuthScope: () => "scope-493",
        getAuthEpoch: () => sbReceipt.getState().authEpoch,
        randomId: () => "rcpt-del-493",
        isReadOnly: () => false,
      },
      sessionStore: sbSession,
      sidebarStore: sbStore,
      threadLiveStore: sbLive,
      receiptStore: sbReceipt,
      onNotice: (msg, isError = false) => sbNotices.push({ msg, isError }),
      onThreadDeleted: () => {
        const delHooks = deletionMod.createWorkspaceThreadDeletionHostHooks({
          composer: {
            deleteDraft: async () => {},
            clearFailedRecoveriesForThread: async () => 0,
            cancelPromptOptimizationsForThread: () => 0,
          },
          getCurrentDeviceId: () => "dev-493",
          getRecoveryScope: () => "scope-493",
          getSelectedThreadId: () => "t-del-493",
          onNotice: (msg, isError = false) => sbNotices.push({ msg, isError }),
        });
        delHooks.persistQueuedEdits(false, "t-del-493");
      },
    });
    await sbCtrl.deleteThread({ id: "t-del-493", title: "测试删除" });
    sbCtrl.dispose();
    assert.equal(
      sbNotices.at(-1)?.msg,
      "无法保存队列编辑草稿，请保持页面打开并完成发送。",
      "LP-0493：删除会话触发队列编辑存储异常告警时，后续非错误删除成功通知不得同步覆盖该告警",
    );
  } finally {
    queueState.queuedEdits.clear();
    coreStores.recoveryStore.put = origPut;
    coreStores.recoveryStore.remove = origRemove;
    coreState.setSession(prevSession);
    if (prevStorageDesc) Object.defineProperty(globalThis, "sessionStorage", prevStorageDesc);
    else delete globalThis.sessionStorage;
  }
});

test("LP-0642：reloadPaneQueueWithNotice / applyQueueReorderResult 失败提示与指针拖拽（capture/lostpointercapture/自动滚动/触感）", async () => {
  // 1) approvalController：reloadQueue 失败弹出「队列正在重新核对：」与「队列顺序同步失败：」，AbortError 静默
  let readErr = new Error("网络断开");
  const queueReads = [];
  const flushQueueReads = async () => {
    assert.ok(queueReads.length > 0, "必须已触发后台 /api/read/queue 重读");
    while (queueReads.length > 0) {
      await Promise.allSettled(queueReads.splice(0));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    }
    await new Promise(resolve => setImmediate(resolve));
  };
  const fx = await createQueueApprovalFixture({
    queuedMessages: [
      { id: "m1", prompt: "一" },
      { id: "m2", prompt: "二" },
    ],
    requestJson: path => {
      if (path === "/api/action/pauseQueued")
        return Promise.resolve({ state: "completed", result: { queueSyncPending: true, queuedMessages: [{ id: "m1", prompt: "一" }] } });
      if (path === "/api/action/reorderQueued") return Promise.resolve({ state: "completed", result: { queueSyncPending: true } });
      if (path === "/api/read/queue") {
        const readPromise = (async () => {
          throw readErr;
        })();
        queueReads.push(readPromise);
        return readPromise;
      }
      return Promise.resolve({ state: "completed", result: { ok: true } });
    },
  });
  try {
    await fx.approval.pauseQueuedMessage("main", "t-q", "m1");
    await flushQueueReads();
    assert.equal(
      fx.notices.some(n => n.isError && n.message === "队列正在重新核对：网络断开"),
      true,
      "queueSyncPending 重读失败须提示「队列正在重新核对：」",
    );

    await fx.approval.reorderQueuedMessages("main", "t-q", ["m1", "m2"], ["m2", "m1"]);
    await flushQueueReads();
    assert.equal(
      fx.notices.some(n => n.isError && n.message === "队列顺序同步失败：网络断开"),
      true,
      "reorderQueued 同步失败须提示「队列顺序同步失败：」",
    );

    const countBeforeAbort = fx.notices.length;
    readErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    await fx.approval.reorderQueuedMessages("main", "t-q", ["m1", "m2"], ["m2", "m1"]);
    await flushQueueReads();
    assert.equal(fx.notices.length, countBeforeAbort, "AbortError 不得弹出错误提示");
  } finally {
    fx.cleanup();
  }

  // 2) QueueRowParts 导出的指针拖拽控制器：setPointerCapture、lostpointercapture(buttons===0提交/!==0取消)、边缘滚动、240ms长按与 Android 触感
  const server = await getQueueSsrServer();
  const rowParts = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  assert.equal(typeof rowParts.createQueuePointerDragController, "function", "必须导出 createQueuePointerDragController 承载完整指针拖拽逻辑");

  const fakeWinListeners = new Map();
  const fakeWindow = {
    addEventListener: (t, fn) => {
      if (!fakeWinListeners.has(t)) fakeWinListeners.set(t, []);
      fakeWinListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      fakeWinListeners.set(
        t,
        (fakeWinListeners.get(t) || []).filter(f => f !== fn),
      );
    },
    dispatch: (t, ev) => {
      for (const fn of [...(fakeWinListeners.get(t) || [])]) fn(ev);
    },
  };
  const haptics = [];
  const commits = [];
  const rafQueue = [];
  const list = makeFakePointerList();
  const ctrl = rowParts.createQueuePointerDragController({
    eventTarget: fakeWindow,
    requestFrame: fn => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelFrame: () => {},
    performHaptic: kind => haptics.push(kind),
    onStateChange: () => {},
    onCommit: (sourceId, targetId) => commits.push({ sourceId, targetId }),
    onCancelNotice: () => {},
  });

  ctrl.start(
    { pointerId: 7, pointerType: "mouse", button: 0, isPrimary: true, clientX: 10, clientY: 10, isTrusted: true, preventDefault: () => {} },
    "m1",
    false,
    ["m1", "m2", "m3"],
    list,
  );
  assert.equal(list.captured.has(7), true, "拖拽开始须在队列容器上 setPointerCapture");
  assert.equal(list.hasListener("lostpointercapture"), true, "须监听队列容器 lostpointercapture");

  // 鼠标拖动 >=4px 激活并触发 drag-start + 靠近底部边缘 (<28px) 触发自动滚动 + drag-tick
  fakeWindow.dispatch("pointermove", { pointerId: 7, clientX: 10, clientY: 85, preventDefault: () => {} });
  assert.equal(haptics.includes("drag-start"), true, "鼠标拖动激活且 isTrusted 须触发 drag-start 触感");
  assert.equal(haptics.includes("drag-tick"), true, "悬停行切换须触发 drag-tick 触感");
  assert.ok(rafQueue.length > 0, "靠近底边 28px 内须调度自动滚动 rAF");
  const beforeScroll = list.scrollTop;
  rafQueue.shift()();
  assert.equal(list.scrollTop, beforeScroll + 8, "自动滚动每帧须推进 scrollTop +8px");

  // lostpointercapture 且 buttons===0 按提交处理并释放指针捕获
  list.dispatch("lostpointercapture", { type: "lostpointercapture", pointerId: 7, target: list, buttons: 0 });
  assert.deepEqual(commits, [{ sourceId: "m1", targetId: "m3" }], "lostpointercapture 且 buttons===0 须提交拖拽结果");
  assert.equal(list.captured.has(7), false, "结束后须 releasePointerCapture");
});

test("LP-0645：拖拽期间队列变更取消拖拽并提示、nativeForm 表单等待弹窗拦截、引导 beginSendTiming/remote.steer/清未读/reloadThread 与 confirmQueuedSteerDisplay", async () => {
  // 1) 拖拽期间队列 ID 变更取消拖拽并提示「队列已更新，拖动已取消，请重新调整顺序」
  const server = await getQueueSsrServer();
  const rowParts = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  assert.equal(typeof rowParts.createQueuePointerDragController, "function");
  const fakeWindow = { addEventListener: () => {}, removeEventListener: () => {} };
  const dragNotices = [];
  const commits = [];
  const list = makeFakePointerList();
  const ctrl = rowParts.createQueuePointerDragController({
    eventTarget: fakeWindow,
    onStateChange: () => {},
    onCommit: (s, t) => commits.push({ s, t }),
    onCancelNotice: msg => dragNotices.push(msg),
  });
  ctrl.start(
    { pointerId: 9, pointerType: "mouse", button: 0, isPrimary: true, clientX: 5, clientY: 5, isTrusted: true, preventDefault: () => {} },
    "m1",
    false,
    ["m1", "m2", "m3"],
    list,
  );
  ctrl.handleItemsChanged(["m2", "m1", "m3"]);
  assert.deepEqual(dragNotices, ["队列已更新，拖动已取消，请重新调整顺序"], "队列顺序变化须取消活跃拖拽并弹出提示");
  assert.equal(commits.length, 0);

  // 2) nativeForm===true 等待期点击引导：阻止引导并弹出错误提示；3) 正常非 compact 引导走 beginSendTiming + remote.steer + 清未读 + reloadThread
  const timingEvents = [];
  const diagnostics = [];
  const clearedUnread = [];
  const reloadedThreads = [];
  let onReloadDiagComplete = null;
  let reloadDiagTimer = null;
  const fx = await createQueueApprovalFixture({
    queuedMessages: [{ id: "q-1", clientUserMessageId: "cid-1", prompt: "引导正文" }],
    runtimeHooks: {
      beginSendTiming: opts => {
        timingEvents.push({ type: "begin", opts });
        return {
          now: () => 10,
          setContext: ctx => timingEvents.push({ type: "ctx", ctx }),
          markAccepted: () => timingEvents.push({ type: "accepted" }),
          markStage: (k, v) => timingEvents.push({ type: "stage", k, v }),
          flush: () => timingEvents.push({ type: "flush" }),
        };
      },
      recordDiagnostic: (name, fields) => {
        diagnostics.push({ name, fields });
        if (name === "remote.steer.reload" && fields?.phase === "complete") {
          onReloadDiagComplete?.({ name, fields });
        }
      },
      onClearThreadUnread: tid => clearedUnread.push(tid),
      onReloadThread: async tid => reloadedThreads.push(tid),
    },
    requestJson: async path => {
      if (path === "/api/action/steerQueued") return { state: "completed", result: { ok: true, turnId: "turn-99", queuedMessages: [] } };
      return { state: "completed", result: { ok: true } };
    },
  });
  try {
    fx.receiptStore.getState().setApprovalsAndQuestions("main", {
      approvals: [],
      questions: [
        {
          id: "q-form",
          method: "item/tool/requestUserInput",
          params: { nativeForm: true },
          status: "pending",
          isAsync: false,
          isElicitation: false,
          kind: "question",
        },
      ],
      authEpoch: fx.receiptStore.getState().authEpoch,
    });
    await assert.rejects(() => fx.approval.steerQueuedMessage("main", "t-q", "q-1"), /请先回答或取消当前问题表单/);
    assert.equal(
      fx.notices.some(n => n.isError && n.message === "请先回答或取消当前问题表单"),
      true,
      "nativeForm 等待期点击引导须弹出错误提示",
    );

    fx.receiptStore.getState().setApprovalsAndQuestions("main", { approvals: [], questions: [], authEpoch: fx.receiptStore.getState().authEpoch });
    const reloadDiagDone = new Promise((resolve, reject) => {
      reloadDiagTimer = setTimeout(() => reject(new Error("等待 remote.steer.reload complete 诊断超时（2000ms）")), 2000);
      onReloadDiagComplete = entry => {
        clearTimeout(reloadDiagTimer);
        reloadDiagTimer = null;
        resolve(entry);
      };
    });
    const outcome = await fx.approval.steerQueuedMessage("main", "t-q", "q-1");
    assert.equal(outcome.status, "completed");
    assert.equal(
      timingEvents.some(e => e.type === "begin" && e.opts.action === "steerQueued"),
      true,
      "引导须调用 beginSendTiming",
    );
    assert.equal(
      timingEvents.some(e => e.type === "accepted"),
      true,
      "引导成功须调用 timing.markAccepted",
    );
    assert.equal(
      timingEvents.some(e => e.type === "flush"),
      true,
      "引导结束须调用 timing.flush",
    );
    assert.equal(
      diagnostics.some(d => d.name === "remote.steer" && d.fields.phase === "request"),
      true,
      "引导须记录 remote.steer request",
    );
    assert.equal(
      diagnostics.some(d => d.name === "remote.steer" && d.fields.phase === "complete"),
      true,
      "引导成功须记录 remote.steer complete",
    );
    assert.deepEqual(clearedUnread, ["t-q"], "主会话引导成功须清未读");
    await reloadDiagDone;
    assert.deepEqual(reloadedThreads, ["t-q"], "引导成功须触发 reloadThread");
    assert.equal(
      diagnostics.some(d => d.name === "remote.steer.reload" && d.fields.phase === "complete"),
      true,
      "引导重读须记录 remote.steer.reload complete",
    );
  } finally {
    if (reloadDiagTimer) clearTimeout(reloadDiagTimer);
    onReloadDiagComplete = null;
    fx.cleanup();
  }

  // 4) pending.ts confirmQueuedSteerDisplay 须同步调用 confirmSendDisplay 建立已确认展示缓存
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const sentDisplay = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const { createReceiptStore, createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-1" } });
  try {
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    liveStore.getState().ingestQueueSnapshot("t-sd", {
      queuedMessages: [{ id: "q-sd", clientUserMessageId: "cid-sd", prompt: "延迟确认" }],
      authoritative: true,
    });
    const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
      auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-1", authScope: "scope-1", authenticated: true, readOnly: false }) },
      conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
      composer: {
        saveDraft: async () => {},
        loadDraft: async () => null,
        deleteDraft: async () => {},
        saveAbortedMessageEditRecovery: async () => {},
        cancelPromptOptimizationsForThread: () => 0,
      },
      approval: { reloadQueue: async () => [] },
      sidebar: { loadSidebar: async () => {} },
      transport: { request: async () => ({}) },
      messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
      stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: { clearThreadPacerEntries: () => 0, clearAllPacerEntries: () => {} } },
      getSelectedThreadId: () => "t-sd",
      showNotice: () => {},
    });
    sentDisplay.clearSentMessageDisplays("t-sd");
    pendingHooks.confirmQueuedSteerDisplay("t-sd", "q-sd", { ok: true, turnId: "turn-sd" });
    assert.equal(
      Boolean(sentDisplay.confirmedSendDisplayFor({ id: "q-sd", clientUserMessageId: "cid-sd" }, "t-sd")),
      true,
      "confirmQueuedSteerDisplay 须经 confirmSendDisplay 确认展示缓存",
    );
    const confirmedInPool = receiptStore.getState().owners.main?.confirmedMessages?.find(r => r.clientMessageId === "cid-sd");
    assert.ok(confirmedInPool?.item, "confirmQueuedSteerDisplay 须在已确认展示池保留完整 item");
  } finally {
    sentDisplay.clearSentMessageDisplays("t-sd");
    coreState.setSession(prevSession);
  }
});

test("LP-0646：checkQueuedMessageEdit 能力/在线守卫、单飞去重、归属校验、自动结案三类提示与 404/默认错误记录", async () => {
  // 旧用例来源：ref/scripts/cross-device-recovery-audit.test.mjs:1053
  const queueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const receiptRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-q1" }, capabilities: { queueEditRecovery: true } });

  let mode = "mismatch";
  let reqCount = 0;
  let supportsRecovery = true;
  let online = true;
  const fx = await createQueueApprovalFixture({
    runtimeHooks: {
      isBackendOnline: () => online,
      supportsQueueEditRecovery: () => supportsRecovery,
    },
    requestJson: async (path, body) => {
      if (path !== "/api/read/queueEdit") return { state: "completed", result: { ok: true } };
      reqCount += 1;
      if (mode === "mismatch") return { threadId: "other-thread", editId: body.editId, editState: "editing" };
      if (mode === "slow") {
        await new Promise(r => setTimeout(r, 20));
        return { threadId: body.threadId, editId: body.editId, editState: "editing", canResume: true };
      }
      if (mode === "begin") return { threadId: body.threadId, editId: body.editId, editState: "editing", operationPending: false, queuedMessages: [] };
      if (mode === "dismissed") return { threadId: body.threadId, editId: body.editId, editState: "missing", operationPending: false, queuedMessages: [] };
      if (mode === "terminal") {
        const fp = await queueState.queuedEditFingerprint("editQueued", { threadId: "t-q", editId: "e-term", prompt: "改后" });
        return {
          threadId: body.threadId,
          editId: body.editId,
          editState: "committed",
          operationPending: false,
          result: { ok: true },
          operationFingerprint: fp,
          queuedMessages: [],
        };
      }
      if (mode === "404") throw Object.assign(new Error("会话不存在"), { code: 404 });
      throw new Error("");
    },
  });

  try {
    assert.equal(typeof fx.approval.checkQueuedMessageEdit, "function", "approvalController 必须暴露 checkQueuedMessageEdit");
    queueState.queuedEditChecks.clear();

    // 1) 离线或不支持能力直接返回 null
    online = false;
    assert.equal(await fx.approval.checkQueuedMessageEdit("t-q", "e-1"), null);
    online = true;
    supportsRecovery = false;
    assert.equal(await fx.approval.checkQueuedMessageEdit("t-q", "e-1"), null);
    supportsRecovery = true;
    assert.equal(reqCount, 0);

    // 2) 归属不一致记录错误「队列编辑状态归属不一致，请重新读取」
    mode = "mismatch";
    assert.equal(await fx.approval.checkQueuedMessageEdit("t-q", "e-mis"), null);
    assert.equal(queueState.queuedEditChecks.get("e-mis")?.error, "队列编辑状态归属不一致，请重新读取");

    // 3) 同设备单飞去重
    mode = "slow";
    const beforeSlow = reqCount;
    const [r1, r2] = await Promise.all([fx.approval.checkQueuedMessageEdit("t-q", "e-dedup"), fx.approval.checkQueuedMessageEdit("t-q", "e-dedup")]);
    assert.equal(reqCount - beforeSlow, 1, "同设备并发 checkQueuedMessageEdit 须单飞去重");
    assert.equal(r1?.editId, "e-dedup");
    assert.equal(r2?.editId, "e-dedup");

    // 4) 三种自动结案与精准提示
    receiptRegistry.clearReceipts?.();
    const cases = [
      { m: "begin", id: "rc-b", action: "beginQueuedEdit", payload: { threadId: "t-q", editId: "e-begin" }, expectedNotice: "排队消息已取回输入框" },
      {
        m: "dismissed",
        id: "rc-d",
        action: "dismissQueuedEdit",
        payload: { threadId: "t-q", editId: "e-dis" },
        expectedNotice: "已结束待确认编辑，未保存、删除或重发消息",
      },
      {
        m: "terminal",
        id: "rc-t",
        action: "editQueued",
        payload: { threadId: "t-q", editId: "e-term", prompt: "改后" },
        expectedNotice: "队列编辑完成状态已核对",
      },
    ];
    for (const c of cases) {
      mode = c.m;
      receiptRegistry.installReceipt({ id: c.id, action: c.action, payload: c.payload, deviceId: "dev-q1" });
      await fx.approval.checkQueuedMessageEdit("t-q", c.payload.editId);
      assert.equal(fx.notices.at(-1)?.message, c.expectedNotice);
      assert.equal(receiptRegistry.receiptById(c.id), null, `${c.m} 自动结案须清除原回执`);
    }

    // 5) 404 记 notFound=true；空消息默认「无法核对队列编辑状态」
    mode = "404";
    await fx.approval.checkQueuedMessageEdit("t-q", "e-404");
    assert.equal(queueState.queuedEditChecks.get("e-404")?.notFound, true);
    mode = "empty";
    await fx.approval.checkQueuedMessageEdit("t-q", "e-empty");
    assert.equal(queueState.queuedEditChecks.get("e-empty")?.error, "无法核对队列编辑状态");
  } finally {
    queueState.queuedEditChecks.clear();
    receiptRegistry.clearReceipts?.();
    coreState.setSession(prevSession);
    fx.cleanup();
  }
});

test("LP-0647：QueuedEditRecoveryBanner 不支持能力、5 条 aria-label、committed/canceled 不隐藏与已人工确认 TOCTOU", async () => {
  // 旧用例来源：ref/scripts/cross-device-recovery-audit.test.mjs:1056-1073
  const server = await getQueueSsrServer();
  const { QueuedEditRecoveryBanner } = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  const { QueueSection } = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");

  // 1) LP-0647 分支 1：服务端不支持 queueEditRecovery 时仅渲染升级提示文案
  const unsupportedHtml = renderToStaticMarkup(
    React.createElement(QueuedEditRecoveryBanner, {
      recovery: { editId: "e-1", threadId: "t-q", supported: false },
      readOnly: false,
      busy: false,
      onCheck: () => {},
    }),
  );
  assert.match(unsupportedHtml, /更新远程服务后可在此核对和结束待确认编辑。/);
  assert.doesNotMatch(unsupportedHtml, /核对编辑状态/);

  // 2) LP-0647 分支 2：5 个按钮均具备旧版无障碍 aria-label
  const buttonsHtml = renderToStaticMarkup(
    React.createElement(QueuedEditRecoveryBanner, {
      recovery: { editId: "e-2", threadId: "t-q", draftText: "草稿", canResume: true, canDismiss: true, error: "核对失败", hasResult: false },
      readOnly: false,
      busy: false,
      onCheck: () => {},
      onCopyDraft: () => {},
      onResume: () => {},
      onDismiss: () => {},
      onManualUnlock: () => {},
    }),
  );
  for (const aria of [
    "只读取本机编辑状态，不会重新保存或恢复消息",
    "复制本次编辑的文字，不会发送消息",
    "核对后继续本机保留的编辑，不会重发上次请求",
    "核对后只结束编辑标记，不会修改队列或重发消息",
    "确认会话和队列状态后解除待确认队列编辑锁定",
  ]) {
    assert.equal(buttonsHtml.includes(`aria-label="${aria}"`), true, `缺失按钮无障碍说明：${aria}`);
  }

  // 3) LP-0647 分支 4：committed / canceled 不得隐藏横幅，须展示核对提醒
  const committedHtml = renderToStaticMarkup(
    React.createElement(QueueSection, {
      items: [],
      recovery: { editId: "e-3", threadId: "t-q", editState: "committed", hasResult: true },
      onCheckQueuedEdit: () => {},
    }),
  );
  assert.match(committedHtml, /本机已完成编辑；若当前草稿与已完成操作不同，请保留草稿后核对。/);

  // 4) LP-0647 分支 3：已人工确认危险确认框（404 与普通失败双文案）+ TOCTOU 二次校验
  const queueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const receiptRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-q1" }, capabilities: { queueEditRecovery: true } });

  let selectedId = "t-q";
  let switchDuringConfirm = false;
  const confirms = [];
  let refreshCount = 0;
  const fx = await createQueueApprovalFixture({
    runtimeHooks: {
      getSelectedThreadId: () => selectedId,
      confirmAction: async (title, body, confirmLabel, danger) => {
        confirms.push({ title, body, confirmLabel, danger });
        if (switchDuringConfirm) selectedId = "other-thread";
        return true;
      },
      onRefreshComposer: () => {
        refreshCount += 1;
      },
    },
    requestJson: async path => {
      if (path === "/api/read/queueEdit") throw Object.assign(new Error("会话不存在"), { code: 404 });
      return { state: "completed", result: { ok: true } };
    },
  });
  try {
    assert.equal(typeof fx.approval.manualUnlockQueuedMessageEdit, "function", "approvalController 必须暴露 manualUnlockQueuedMessageEdit");
    queueState.queuedEdits.clear();
    queueState.queuedEditChecks.clear();
    receiptRegistry.clearReceipts?.();
    queueState.queuedEdits.set("t-q", { threadId: "t-q", editId: "e-old", text: "旧修改", deviceId: "dev-q1" });
    receiptRegistry.installReceipt({ id: "p-qe", action: "editQueued", payload: { threadId: "t-q", editId: "e-old" }, deviceId: "dev-q1" });
    await fx.approval.checkQueuedMessageEdit("t-q", "e-old");

    switchDuringConfirm = true;
    await fx.approval.manualUnlockQueuedMessageEdit("main", "t-q", "e-old");
    assert.equal(confirms.at(-1)?.title, "解除队列编辑锁定");
    assert.match(confirms.at(-1)?.body || "", /未找到该会话或编辑记录/);
    assert.equal(confirms.at(-1)?.danger, true);
    assert.ok(receiptRegistry.receiptById("p-qe"), "弹窗期间切会话后 TOCTOU 须拦截，不得误清回执");
    assert.equal(queueState.queuedEditChecks.has("e-old"), true);

    selectedId = "t-q";
    switchDuringConfirm = false;
    await fx.approval.manualUnlockQueuedMessageEdit("main", "t-q", "e-old");
    assert.equal(receiptRegistry.receiptById("p-qe"), null, "确认后须清除原会话回执");
    assert.equal(queueState.queuedEdits.has("t-q"), false, "确认后须调用 finishQueuedMessageEdit 清理编辑");
    assert.equal(queueState.queuedEditChecks.has("e-old"), false, "确认后须删除 queuedEditChecks");
    assert.ok(refreshCount >= 1);
  } finally {
    queueState.queuedEdits.clear();
    queueState.queuedEditChecks.clear();
    receiptRegistry.clearReceipts?.();
    coreState.setSession(prevSession);
    fx.cleanup();
  }
});

test("LP-0648：核对成功且非 operationPending/committed/canceled/canDismiss 时展示「本机编辑仍可继续，请勿重复取出原消息。」", async () => {
  const server = await getQueueSsrServer();
  const { QueuedEditRecoveryBanner } = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  const resumableHtml = renderToStaticMarkup(
    React.createElement(QueuedEditRecoveryBanner, {
      recovery: { editId: "e-4", threadId: "t-q", editState: "editing", canResume: true, canDismiss: false, operationPending: false, hasResult: true },
      readOnly: false,
      busy: false,
      onCheck: () => {},
    }),
  );
  assert.match(resumableHtml, /本机编辑仍可继续，请勿重复取出原消息。/);
  assert.doesNotMatch(resumableHtml, /检测到未完成的排队编辑记录/);
});

test("LP-0649：resumePendingQueuedMessageEdit 与 dismissQueuedMessageEdit 确认流、复核与失败回滚", async () => {
  const queueState = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const receiptRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevSession = coreState.session;
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const storeMap = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: k => storeMap.delete(k),
    },
  });
  coreState.setSession({ device: { id: "dev-q1" }, capabilities: { queueEditRecovery: true } });

  const confirms = [];
  const focused = [];
  const apiCalls = [];
  let dismissShouldFail = false;
  const fx = await createQueueApprovalFixture({
    runtimeHooks: {
      confirmAction: async (title, body, confirmLabel, danger) => {
        confirms.push({ title, body, confirmLabel, danger });
        return true;
      },
      onFocusPromptEditor: tid => focused.push(tid),
    },
    requestJson: async (path, body) => {
      apiCalls.push({ path, body });
      if (path === "/api/read/queueEdit") {
        return { threadId: body.threadId, editId: body.editId, editState: "editing", operationPending: false, canResume: true, canDismiss: true };
      }
      if (path === "/api/action/dismissQueuedEdit") {
        if (dismissShouldFail) throw new Error("服务端拒绝结束编辑");
        return { state: "completed", result: { ok: true, queuedMessages: [] } };
      }
      if (path === "/api/read/queue") {
        return { threadId: "t-q", queuedMessages: [] };
      }
      return { state: "completed", result: { ok: true } };
    },
  });
  try {
    assert.equal(typeof fx.approval.resumePendingQueuedMessageEdit, "function", "approvalController 必须暴露 resumePendingQueuedMessageEdit");
    assert.equal(typeof fx.approval.dismissQueuedMessageEdit, "function", "approvalController 必须暴露 dismissQueuedMessageEdit");

    // 1) resumePendingQueuedMessageEdit
    queueState.queuedEdits.clear();
    queueState.queuedEditChecks.clear();
    receiptRegistry.clearReceipts?.();
    const editObj = { threadId: "t-q", editId: "e-res", deviceId: "dev-q1", text: "编辑中" };
    queueState.queuedEdits.set("t-q", editObj);
    queueState.setEditingQueuedMessage(editObj);
    receiptRegistry.installReceipt({ id: "rc-res", action: "editQueued", payload: { threadId: "t-q", editId: "e-res" }, deviceId: "dev-q1" });
    await fx.approval.resumePendingQueuedMessageEdit("main", "t-q", "e-res");
    assert.equal(confirms.at(-1)?.title, "继续队列编辑");
    assert.match(confirms.at(-1)?.body || "", /本机仍保留可恢复的编辑/);
    assert.equal(receiptRegistry.receiptById("rc-res"), null, "继续编辑确认且复核 canResume 后须解除 pending 锁定");
    assert.deepEqual(focused, ["t-q"], "继续编辑后须聚焦编辑框");

    // 2) dismissQueuedMessageEdit 失败时恢复 previousPending 并弹错误提示
    await fx.approval.checkQueuedMessageEdit("t-q", "e-res");
    receiptRegistry.installReceipt({ id: "rc-dis", action: "editQueued", payload: { threadId: "t-q", editId: "e-res" }, deviceId: "dev-q1" });
    dismissShouldFail = true;
    await fx.approval.dismissQueuedMessageEdit("main", "t-q", "e-res");
    assert.equal(confirms.at(-1)?.title, "结束待确认编辑");
    assert.equal(confirms.at(-1)?.confirmLabel, "已核对，结束编辑");
    assert.equal(confirms.at(-1)?.danger, true);
    assert.ok(receiptRegistry.receiptById("rc-dis"), "dismissQueuedEdit 失败且未结案须恢复 previousPending");
    assert.equal(fx.notices.at(-1)?.isError, true);

    // 3) dismissQueuedMessageEdit 成功时发 confirmed: true、清编辑、重读队列并提示
    dismissShouldFail = false;
    await fx.approval.dismissQueuedMessageEdit("main", "t-q", "e-res");
    const disCall = apiCalls.findLast(c => c.path === "/api/action/dismissQueuedEdit");
    assert.deepEqual(disCall?.body, { threadId: "t-q", editId: "e-res", confirmed: true });
    assert.equal(queueState.queuedEdits.has("t-q"), false);
    assert.equal(
      apiCalls.some(c => c.path === "/api/read/queue"),
      true,
    );
    assert.equal(fx.notices.at(-1)?.message, "已结束待确认编辑，未保存、删除或重发消息");
  } finally {
    queueState.setEditingQueuedMessage(null);
    queueState.queuedEdits.clear();
    queueState.queuedEditChecks.clear();
    receiptRegistry.clearReceipts?.();
    coreState.setSession(prevSession);
    if (prevStorageDesc) Object.defineProperty(globalThis, "sessionStorage", prevStorageDesc);
    else delete globalThis.sessionStorage;
    fx.cleanup();
  }
});

// ==================== LPK-queue-guards-p0-01（LP-0270 / LP-0266 / LP-0417 / LP-0276 / LP-0076） ====================

test("LP-0270：Token 弹窗在新轮发起但数据未更新前仍可打开并展示上一轮数据，数据更新后自动刷新，切换会话立即清理", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/12-instances-ui-components.case.mjs:493-612
  const server = await getQueueSsrServer();
  const footerMod = await server.ssrLoadModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const metricsProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");

  assert.equal(typeof footerMod.resolveComposerMetricsPopoverState, "function", "ComposerFooterBar 须导出 resolveComposerMetricsPopoverState");

  const baseNow = 1_760_000_100_000;
  const prevStart = baseNow - 20_000;
  const prevTurn = {
    id: "turn-current",
    status: "completed",
    turnStartedAtMs: prevStart,
    turnCompletedAtMs: prevStart + 18_000,
    items: [],
  };
  const prevRaw = {
    source: "codex-rollout",
    turnId: "turn-current",
    steps: 20,
    turnTokens: 1_000_000,
    totalTokens: 5_000_000,
    requestDurationMs: 1000,
    timedRequests: 1,
    outputTokens: 48,
    timedOutputTokens: 48,
    tokensPerSecond: 48,
    durationMs: 18_000,
  };

  // 1) 上一轮已有完整统计数据并完成
  const prevEnriched = metricsProto.enrichComposerMetricsWithTurnTimings(prevRaw, [prevTurn], { isRunning: false });
  const step1 = footerMod.resolveComposerMetricsPopoverState({
    desiredOpen: true,
    openSessionKey: "thread-a",
    sessionKey: "thread-a",
    snapshot: prevEnriched,
    now: baseNow,
    connected: true,
  });
  assert.equal(step1.open, true, "上一轮应生成并打开 Token 详情");
  assert.ok(step1.detailKey, "上一轮详情 key 不得为空");
  assert.deepEqual(step1.presentation?.barParts, ["48tk/s", "本轮 20步 1M", "总 5M"]);
  assert.equal(
    step1.presentation?.orderedTimings.some(([k, v]) => k === "输出速度" && v === "48tk/s"),
    true,
  );
  assert.equal(
    step1.presentation?.orderedTimings.some(([k, v]) => k === "本轮耗时" && v === "18s"),
    true,
  );
  assert.equal(
    step1.presentation?.orderedTimings.some(([k, v]) => k === "模型耗时" && v === "1s"),
    true,
  );
  assert.equal(step1.shouldRunDurationTimer, false, "已完成轮次不得启动读秒计时器");

  // 2) 新一轮已发起（进行中）但新轮数据尚未返回：继续完整显示上一轮数据且不启动读秒计时器
  const nextTurn = { id: "next", status: "inProgress", turnStartedAtMs: baseNow, items: [] };
  const transitionEnriched = metricsProto.enrichComposerMetricsWithTurnTimings(prevRaw, [prevTurn, nextTurn], { isRunning: true });
  const step2 = footerMod.resolveComposerMetricsPopoverState({
    desiredOpen: true,
    openSessionKey: "thread-a",
    sessionKey: "thread-a",
    snapshot: transitionEnriched,
    activeTurnDurationMs: 3000,
    now: baseNow + 3000,
    connected: true,
  });
  assert.equal(step2.open, true, "新一轮数据未更新前点击弹窗必须能正常打开");
  assert.deepEqual(step2.presentation?.barParts, ["48tk/s", "本轮 20步 1M", "总 5M"], "新轮数据未返回前继续完整显示上一轮数据，绝不显示 —tk/s");
  assert.equal(
    step2.presentation?.orderedTimings.some(([k, v]) => k === "本轮耗时" && v === "18s"),
    true,
    "更新前弹窗继续展示上一轮冻结耗时",
  );
  assert.equal(
    step2.presentation?.orderedTimings.some(([k, v]) => k === "输出速度" && v === "48tk/s"),
    true,
  );
  assert.equal(step2.shouldRunDurationTimer, false, "展示上一轮冻结数据时不得误启动读秒计时器");

  const transitionHtml = renderToStaticMarkup(
    React.createElement(footerMod.ComposerMetricsStrip, {
      metrics: transitionEnriched,
      activeTurnDurationMs: 3000,
      connected: true,
      sessionKey: "thread-a",
    }),
  );
  assert.equal(transitionHtml.includes("—tk/s"), false, "底栏绝不得渲染 —tk/s 占位");
  assert.equal(transitionHtml.includes("48"), true);

  // 3) 新一轮 Token 数据到达后：已打开弹窗原地刷新（detailKey 变化）并启动每秒墙钟读秒
  const nextRaw = {
    source: "codex-rollout",
    turnId: "next",
    steps: 1,
    inputTokens: 1200,
    outputTokens: 100,
    timedOutputTokens: 100,
    tokensPerSecond: 100,
    turnTokens: 1300,
    totalTokens: 5_001_300,
    requestDurationMs: 1000,
    timedRequests: 1,
    durationMs: 3000,
  };
  const nextEnriched = metricsProto.enrichComposerMetricsWithTurnTimings(nextRaw, [prevTurn, nextTurn], { isRunning: true });
  const step3 = footerMod.resolveComposerMetricsPopoverState({
    desiredOpen: true,
    openSessionKey: "thread-a",
    sessionKey: "thread-a",
    snapshot: nextEnriched,
    now: baseNow + 3000,
    connected: true,
  });
  assert.equal(step3.open, true, "新一轮数据到达后弹窗保持打开");
  assert.notEqual(step3.detailKey, step1.detailKey, "新一轮数据到达后详情 key 必须变化以触发原地刷新");
  assert.equal(
    step3.presentation?.orderedTimings.some(([k, v]) => k === "输出速度" && v === "100tk/s"),
    true,
  );
  assert.equal(
    step3.presentation?.orderedTimings.some(([k, v]) => k === "本轮耗时" && v === "3s"),
    true,
  );
  assert.equal(
    step3.presentation?.orderedTimings.some(([k, v]) => k === "模型耗时" && v === "1s"),
    true,
  );
  assert.equal(step3.shouldRunDurationTimer, true, "切到运行中的新一轮数据后应启动每秒墙钟读秒");

  // 4) 切换会话（即使新会话也有缓存 metrics）或清空指标时必须立即关闭并停表
  const step4Switch = footerMod.resolveComposerMetricsPopoverState({
    desiredOpen: true,
    openSessionKey: "thread-a",
    sessionKey: "thread-b",
    snapshot: nextEnriched,
    now: baseNow + 4000,
    connected: true,
  });
  assert.equal(step4Switch.open, false, "切换会话时即使新会话已有统计也必须立即关闭旧浮层");
  assert.equal(step4Switch.shouldRunDurationTimer, false, "切换会话时必须立即停止旧读秒计时器");

  const step4Reset = footerMod.resolveComposerMetricsPopoverState({
    desiredOpen: true,
    openSessionKey: "thread-a",
    sessionKey: "thread-a",
    snapshot: null,
    now: baseNow + 4000,
    connected: true,
  });
  assert.equal(step4Reset.open, false, "重置统计后弹窗必须关闭");
  assert.equal(step4Reset.detailKey, null, "重置统计后详情 key 为空");

  // 5) 主/侧共享 composerMetricsTimingSummary 产出平均速度与轮数无障碍说明并排除 0 速度
  const sideSummary = metricsProto.composerMetricsTimingSummary(
    {
      source: "codex-side",
      tokensPerSecond: null,
      requestDurationMs: null,
      timedRequests: null,
      timedOutputTokens: null,
      avgTokensPerSecond: 91.6,
      avgSpeedTurns: 3,
    },
    { showSnapshot: true, turnDuration: { durationMs: 4000 } },
  );
  assert.equal(
    sideSummary.timingData.some(([k, v]) => k === "平均速度" && v === "92tk/s"),
    true,
  );
  assert.equal(
    sideSummary.details.some(line => line.includes("平均速度 92tk/s（3轮均值）")),
    true,
  );

  const zeroSummary = metricsProto.composerMetricsTimingSummary({ source: "codex-side", avgTokensPerSecond: 0, avgSpeedTurns: 1 }, { showSnapshot: true });
  assert.equal(
    zeroSummary.timingData.some(([k]) => k === "平均速度"),
    false,
    "0 速度不进入侧边或主面板弹窗",
  );
});

test("LP-0266：图片重读期间切换会话、重新进入或授权变化后丢弃迟到结果，且在途保持失败占位不提前移除", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:2812-2845
  const server = await getQueueSsrServer();
  const lightboxMod = await server.ssrLoadModule("/src/workspace/conversation/MediaLightbox.tsx");

  // 1) 渲染失败占位按钮须包含 .image-load-retry 与悬停失败提示 title（桌面与手机共用）
  const failedHtml = renderToStaticMarkup(
    React.createElement(lightboxMod.MessageMediaStrip, {
      media: [{ id: "img-1", kind: "image", url: "/api/images/old", alt: "报错截图", unavailable: true }],
      retryOwnerKey: "thread-a:1:dev-1:1",
      onRetryMedia: () => new Promise(() => {}),
    }),
  );
  assert.equal(failedHtml.includes("image-load-retry"), true, "失败占位按钮须保留 image-load-retry 类名");
  assert.equal(failedHtml.includes("图片不可用：报错截图，点击重新加载"), true, "失败占位按钮须保留悬停说明 title");
  assert.equal(failedHtml.includes('aria-label="重新加载图片：报错截图"'), true);
  assert.equal(typeof lightboxMod.executeGuardedImageRetry, "function", "MediaLightbox 须导出 executeGuardedImageRetry 守卫函数");

  // 2) 四类失效变化（切会话、selectionVersion 推进、授权续期、登出）在途到达后必须彻底丢弃迟到结果
  const invalidationChanges = [
    state => {
      state.selectedId = "another-thread";
    },
    state => {
      state.selectionVersion += 1;
    },
    state => {
      state.session = { device: { id: "image-device", createdAtMs: 2 } };
    },
    state => {
      state.session = null;
    },
  ];
  for (const mutate of invalidationChanges) {
    const state = {
      selectedId: "thread-a",
      selectionVersion: 1,
      session: { device: { id: "image-device", createdAtMs: 1 } },
      mounted: true,
    };
    const ownerKeyOf = () =>
      JSON.stringify([state.selectedId, state.selectionVersion, state.session?.device?.id ?? null, state.session?.device?.createdAtMs ?? null]);
    const turnsBefore = JSON.stringify([["t-1", { url: "/api/images/old" }]]);
    const turns = new Map([["t-1", { url: "/api/images/old" }]]);
    let resolveReq;
    let renders = 0;
    let remembered = 0;
    let placeholderReplaced = false;
    let retryingFlag = false;
    const asset = { id: "img-1", kind: "image", url: "/api/images/old", alt: "截图" };

    const pending = lightboxMod.executeGuardedImageRetry({
      asset,
      readOwnerKey: ownerKeyOf,
      isMounted: () => state.mounted,
      isRetrying: () => retryingFlag,
      setRetrying: next => {
        retryingFlag = next;
      },
      onRetryMedia: () =>
        new Promise(resolve => {
          resolveReq = resolve;
        }),
      onRecovered: refreshed => {
        placeholderReplaced = true;
        renders += 1;
        remembered += 1;
        if (refreshed?.url) turns.set("t-1", { url: refreshed.url });
      },
      onErrorTitle: () => {},
    });

    await Promise.resolve();
    assert.equal(retryingFlag, true, "重读在途期间须禁用重试按钮并标记 busy");
    assert.equal(placeholderReplaced, false, "重读返回前不得提前移除失败占位");

    mutate(state);
    resolveReq({ url: "/api/images/fresh" });
    const outcome = await pending;

    assert.equal(outcome.status, "discarded", "失效后必须丢弃迟到结果");
    assert.equal(placeholderReplaced, false, "失效后不能替换占位");
    assert.equal(JSON.stringify([...turns]), turnsBefore, "失效后不能修改轮次集合");
    assert.equal(renders, 0);
    assert.equal(remembered, 0);
  }

  // 3) 同会话同代次同授权：失败时保留占位并更新失败 title，成功时才移除占位并采用新地址
  {
    let errorTitle = "";
    let recovered = null;
    let retrying = false;
    const failOutcome = await lightboxMod.executeGuardedImageRetry({
      asset: { id: "img-2", kind: "image", url: "/api/images/old", alt: "图2" },
      readOwnerKey: () => "thread-a:1:dev-1:1",
      isMounted: () => true,
      isRetrying: () => retrying,
      setRetrying: next => {
        retrying = next;
      },
      onRetryMedia: async () => {
        throw new Error("服务暂不可达");
      },
      onRecovered: res => {
        recovered = res;
      },
      onErrorTitle: title => {
        errorTitle = title;
      },
    });
    assert.equal(failOutcome.status, "failed");
    assert.equal(recovered, null, "重读失败时必须保留原占位");
    assert.equal(errorTitle, "图片暂未恢复：服务暂不可达，点击重试");
    assert.equal(retrying, false, "结束后恢复按钮可点");

    const okOutcome = await lightboxMod.executeGuardedImageRetry({
      asset: { id: "img-2", kind: "image", url: "/api/images/old", alt: "图2" },
      readOwnerKey: () => "thread-a:1:dev-1:1",
      isMounted: () => true,
      isRetrying: () => retrying,
      setRetrying: next => {
        retrying = next;
      },
      onRetryMedia: async () => ({ url: "/api/images/fresh-2" }),
      onRecovered: res => {
        recovered = res;
      },
      onErrorTitle: () => {},
    });
    assert.equal(okOutcome.status, "recovered");
    assert.equal(recovered?.url, "/api/images/fresh-2");
    assert.equal(retrying, false);
  }
});

test("LP-0417：503 sessionStoreSyncing 经 protocol/core/store 统一识别，4 类只读接口与 UI 均保留现场并提供重试", async () => {
  const storeMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/store.ts");
  const toolModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/toolPresentationModel.ts");
  const server = await getQueueSsrServer();
  const paneHelpers = await server.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  const syncErr = Object.assign(new Error("会话存储正在后台对账，请稍后重试"), {
    status: 503,
    errorCode: "sessionStoreSyncing",
  });
  const emptyMsgSyncErr = Object.assign(new Error("   "), { status: 503, errorCode: "sessionStoreSyncing" });

  // 1) core/store 判定与默认文案回退
  assert.equal(storeMod.isSessionStoreSyncingError(syncErr), true);
  assert.equal(storeMod.isSessionStoreSyncingError({ errorCode: "other" }), false);
  assert.equal(storeMod.sessionStoreSyncingMessage(syncErr), "会话存储正在后台对账，请稍后重试");
  assert.equal(storeMod.sessionStoreSyncingMessage(emptyMsgSyncErr), "会话记录正在同步中，请稍后重试");

  // 2) UI 标题与工具补水重试标签
  assert.equal(paneHelpers.resolveHistoryErrorTitle("sessionStoreSyncing"), "会话记录同步中");
  assert.equal(paneHelpers.resolveHistoryErrorTitle("other"), "最新消息加载失败");
  const hydrateFail = toolModelMod.resolveToolHydrateFailure(syncErr);
  assert.equal(hydrateFail.buttonLabel, "重试加载完整输出");
  assert.equal(hydrateFail.errorText, "会话存储正在后台对账，请稍后重试");

  // 3) conversationController 覆盖 /api/read/history、/api/read/turnsAround、/api/read/hydrateOutput 返回 503 保留既有画面
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  const threadId = "claude-lp0417-thread";
  liveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [{ id: "t-keep", status: "completed", items: [{ id: "u-1", type: "userMessage", content: [{ type: "text", text: "保留正文" }] }] }],
    updatedAt: 1,
  });
  const ctrl = createConversationController({
    paneId: "lp0417-main",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "lp0417-dev",
      requestJson: async pathName => {
        if (pathName === "/api/read/thread") return { thread: { id: threadId, backend: "claude", status: { type: "idle" } } };
        if (
          pathName === "/api/read/history" ||
          pathName === "/api/read/turnIndex" ||
          pathName === "/api/read/turnsAround" ||
          pathName === "/api/read/hydrateOutput"
        ) {
          throw syncErr;
        }
        return {};
      },
    },
    now: () => 2,
  });
  try {
    const reloadRes = await ctrl.reloadThread(threadId);
    assert.equal(reloadRes.ok, false);
    assert.equal(reloadRes.errorCode, "sessionStoreSyncing");
    assert.equal(reloadRes.retryable, true);
    assert.equal(liveStore.getState().byThreadId[threadId]?.turns.length, 1, "/api/read/history 503 不得清空既有画面");
    assert.equal(liveStore.getState().byThreadId[threadId]?.historyErrorCode, "sessionStoreSyncing");
    assert.equal(liveStore.getState().byThreadId[threadId]?.historyError, "会话存储正在后台对账，请稍后重试");

    await assert.rejects(
      () => ctrl.readTurnIndex(threadId),
      err => storeMod.isSessionStoreSyncingError(err),
    );

    const jumpRes = await ctrl.jumpToTurn(threadId, { turnSeq: 99 });
    assert.equal(jumpRes.ok, false);
    assert.equal(jumpRes.reason, "session_store_syncing");
    assert.equal(jumpRes.retryable, true);
    assert.equal(liveStore.getState().byThreadId[threadId]?.turns.length, 1, "/api/read/turnsAround 503 不得清空既有画面");

    await assert.rejects(
      () => ctrl.hydrateToolOutput(threadId, { blobId: "blob-1", turnId: "t-keep", itemId: "cmd-1" }),
      err => err?.errorCode === "sessionStoreSyncing" && err?.retryable === true,
    );
  } finally {
    ctrl.dispose();
  }
});

test("LP-0276（protocol 层）：manuallyUnlockCompaction 表驱动 5 分支（前置锁定守卫、确认、取消、并发重验与可选 onUnlocked）", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:5484-5583
  const compactionMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/compaction.ts");
  const coreActions = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const uiHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-1" }, capabilities: {} });
  coreActions.registerActions({ updateComposer: () => {}, scheduleMessages: () => {} });

  const cases = [
    {
      name: "未锁定态直接返回 false 且不弹确认框",
      initialRecord: { state: "idle", deviceId: "dev-1" },
      confirmResult: true,
      mutateDuringConfirm: false,
      withOnUnlocked: true,
      expectResult: false,
      expectConfirmCalls: 0,
      expectOnUnlockedCalls: 0,
      expectFinalState: "idle",
    },
    {
      name: "锁定态确认解除且带 onUnlocked 回调",
      initialRecord: { state: "unknown", deviceId: "dev-1", turnId: "t1", itemId: "i1" },
      confirmResult: true,
      mutateDuringConfirm: false,
      withOnUnlocked: true,
      expectResult: true,
      expectConfirmCalls: 1,
      expectOnUnlockedCalls: 1,
      expectFinalState: "idle",
    },
    {
      name: "锁定态确认解除且不传 onUnlocked 回调",
      initialRecord: { state: "unknown", deviceId: "dev-1", turnId: "t1", itemId: "i1" },
      confirmResult: true,
      mutateDuringConfirm: false,
      withOnUnlocked: false,
      expectResult: true,
      expectConfirmCalls: 1,
      expectOnUnlockedCalls: 0,
      expectFinalState: "idle",
    },
    {
      name: "用户取消确认保持锁定态",
      initialRecord: { state: "unknown", deviceId: "dev-1" },
      confirmResult: false,
      mutateDuringConfirm: false,
      withOnUnlocked: true,
      expectResult: false,
      expectConfirmCalls: 1,
      expectOnUnlockedCalls: 0,
      expectFinalState: "unknown",
    },
    {
      name: "确认期间压缩记录已变更：并发重验拒绝覆写",
      initialRecord: { state: "unknown", deviceId: "dev-1" },
      confirmResult: true,
      mutateDuringConfirm: true,
      withOnUnlocked: true,
      expectResult: false,
      expectConfirmCalls: 1,
      expectOnUnlockedCalls: 0,
      expectFinalState: "running",
    },
  ];

  try {
    for (const c of cases) {
      let confirmCalls = 0;
      let unlockedCalls = 0;
      uiHooks.registerProtocolUiHooks({
        confirmAction: async () => {
          confirmCalls += 1;
          if (c.mutateDuringConfirm) compactionMod.compactions.set("main-1", { state: "running", deviceId: "dev-1" });
          return c.confirmResult;
        },
      });
      compactionMod.compactions.set("main-1", c.initialRecord);
      const unlocked = await compactionMod.manuallyUnlockCompaction(
        "main-1",
        c.withOnUnlocked
          ? {
              onUnlocked: () => {
                unlockedCalls += 1;
              },
            }
          : undefined,
      );
      assert.equal(unlocked, c.expectResult, c.name);
      assert.equal(confirmCalls, c.expectConfirmCalls, c.name);
      assert.equal(unlockedCalls, c.expectOnUnlockedCalls, c.name);
      assert.equal(compactionMod.compactions.get("main-1")?.state, c.expectFinalState, c.name);
    }
  } finally {
    compactionMod.compactions.delete("main-1");
    coreState.setSession(prevSession);
  }
});

test("LP-0076（租约组件层）：队列混合附件与缺图降级芯片、同版本附件补全及 Antigravity 桌面/远程引导视图", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/17-history-edit-handoff.case.mjs:2988,4098,4292
  const server = await getQueueSsrServer();
  const queueParts = await server.ssrLoadModule("/src/workspace/conversation/QueueRowParts.tsx");
  const editMod = await server.ssrLoadModule("/src/workspace/conversation/MessageEditInline.tsx");
  const sessionModel = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");

  // 1) QueueRowParts.QueuedInlineAttachments 同时展示图片缩略图、+N 计数、首文件名与缺图占位芯片
  const mixedHtml = renderToStaticMarkup(
    React.createElement(queueParts.QueuedInlineAttachments, {
      attachments: [
        { id: "i1", kind: "image", name: "a.png", previewUrl: `/api/images/${"1".repeat(64)}` },
        { id: "i2", kind: "image", name: "b.png", previewUrl: `/api/images/${"2".repeat(64)}` },
        { id: "f1", kind: "file", name: "demo.mp4" },
        { id: "f2", kind: "folder", name: "docs" },
      ],
    }),
  );
  assert.equal(mixedHtml.includes('aria-label="4 个附件"'), true);
  assert.equal(mixedHtml.includes("queued-message-attachment"), true);
  assert.equal(mixedHtml.includes(">+1<"), true);
  assert.equal(mixedHtml.includes("demo.mp4"), true);

  const fallbackHtml = renderToStaticMarkup(
    React.createElement(queueParts.QueuedInlineAttachments, {
      attachments: [{ id: "i-fb", kind: "image", name: "shot.png" }],
    }),
  );
  assert.equal(fallbackHtml.includes("queued-message-image-fallback"), true, "缺缩略图时须降级展示图片芯片而非空白");

  // 2) 同 revision 附件补全判定
  const staleMsg = { id: "m1", context: { imageAttachments: [{ src: "C:\\a.png", name: "a.png" }] } };
  const richMsg = {
    id: "m1",
    remoteImages: [{ source: "C:\\a.png", url: `/api/images/${"c".repeat(64)}`, mime: "image/png" }],
    context: { imageAttachments: [{ src: "C:\\a.png", name: "a.png" }] },
  };
  assert.equal(sessionModel.hasRicherQueueAttachments([staleMsg], [richMsg]), true);
  assert.equal(sessionModel.hasRicherQueueAttachments([richMsg], [staleMsg]), false);
  assert.equal(sessionModel.hasRicherQueueAttachments([richMsg], [richMsg]), false);
  assert.equal(sessionModel.hasRicherQueueEditAttachments([{ editId: "e1", message: staleMsg }], [{ editId: "e1", message: richMsg }]), true);

  // 3) MessageEditInline：桌面端默认隐藏命令块并展示打开终端与 text 复制按钮；远程端隐藏打开终端并直接展示命令块
  const onboardingCmd = "wsl.exe -d wsl-elves-us -- agy";
  const baseItem = { id: "agy-u1", role: "user", text: "原始问题", timestamp: 1 };
  const desktopHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: baseItem,
      backend: "antigravity",
      threadId: "antigravity-t1",
      revertsFiles: true,
      isDesktopClient: true,
      supportsAgyOnboardingTerminal: true,
      onboarding: { command: onboardingCmd, instanceLabel: "WSL wsl-elves-us" },
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.equal(desktopHtml.includes("打开终端完成引导"), true);
  assert.equal(desktopHtml.includes("复制命令"), true);
  assert.equal(desktopHtml.includes('data-role="message-editor-onboarding-cmd"'), false, "桌面端正常态默认隐藏冗长命令块");
  assert.equal(desktopHtml.includes('data-role="message-editor-revert-hint"'), false, "引导区可见时文件回退提示须让位隐藏");

  const remoteHtml = renderToStaticMarkup(
    React.createElement(editMod.MessageEditInline, {
      item: baseItem,
      backend: "antigravity",
      threadId: "antigravity-t1",
      revertsFiles: true,
      isDesktopClient: false,
      supportsAgyOnboardingTerminal: false,
      onboarding: { command: onboardingCmd, instanceLabel: "WSL wsl-elves-us" },
      onSave: () => {},
      onCancel: () => {},
    }),
  );
  assert.equal(remoteHtml.includes("打开终端完成引导"), false, "远程/手机端严禁展示打开本机终端按钮");
  assert.equal(remoteHtml.includes('data-role="message-editor-onboarding-cmd"'), true, "远程/手机端须直接展示宿主机引导命令块");
  assert.equal(remoteHtml.includes(onboardingCmd), true);
  assert.equal(remoteHtml.includes("复制命令"), true);
});

// ---------------------------------------------------------------------------
// LPK-root-compaction-p0-02 行为对齐测试（LP-0076 / LP-0276 / LP-0573 / LP-0557 / LP-0726 / LP-0600 / LP-0128 / LP-0057）
// ---------------------------------------------------------------------------

async function createMinimalMainConvController(extra = {}) {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  const ctrl = createConversationController({
    paneId: "lpk02-main",
    paneKind: "main",
    initialThreadId: "main-1",
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: extra.transport ?? { getAuthScope: () => "lpk02-dev", requestJson: async () => ({}) },
    ...extra,
  });
  return { ctrl, liveStore, receiptStore, sidebarStore };
}

test("LP-0076：hydrateWithdrawnOrdinaryDraft 还原无 kind 的 raw.images 为 staged-image 并保留视频暂存与 raw.videos", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/17-history-edit-handoff.case.mjs:3138-3172
  const { hydrateWithdrawnOrdinaryDraft } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/queuedWithdrawModel.ts");
  const authDraft = {
    prompt: "看截图和视频",
    skills: [],
    images: [
      {
        name: "a.png",
        mime: "image/png",
        size: 1234,
        staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 },
      },
    ],
    files: [
      {
        kind: "file",
        name: "demo.mp4",
        size: 5678,
        staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 },
      },
      {
        kind: "file",
        name: "doc.txt",
        size: 10,
        staged: { id: "22222222-2222-4222-8222-222222222222", index: 1, entries: 1 },
      },
    ],
  };
  const restored = hydrateWithdrawnOrdinaryDraft(authDraft);
  assert.equal(restored.text, "看截图和视频");
  assert.equal(restored.attachments.length, 3, "取回普通草稿须同时还原图片、视频与文件附件");
  assert.equal(restored.attachments[0].kind, "staged-image", "服务端重暂存图片无 kind 字段时应还原为 staged-image");
  assert.deepEqual(restored.attachments[0].staged, { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 });
  assert.equal(
    restored.attachments[0].previewUrl,
    "/api/input-files/11111111-1111-4111-8111-111111111111/0/image",
    "取回的 staged-image 须补齐原图 previewUrl，确保放大预览与重新排队缩略图可用",
  );
  assert.equal(restored.attachments[1].kind, "file");
  assert.equal(restored.attachments[1].staged.id, "22222222-2222-4222-8222-222222222222", "视频保留暂存槽位用于普通草稿封面预览与播放");
  assert.equal(restored.attachments[2].name, "doc.txt");

  // 旧版桌面 staged-image（legacyDesktop: true）须保留标记并生成 /api/desktop/input-files/... 原图地址
  const legacyRestored = hydrateWithdrawnOrdinaryDraft({
    prompt: "旧桌面暂存图",
    images: [
      {
        name: "legacy.png",
        mime: "image/png",
        size: 512,
        legacyDesktop: true,
        staged: { id: "44444444-4444-4444-8444-444444444444", index: 0, entries: 1 },
      },
    ],
  });
  assert.equal(legacyRestored.attachments[0].legacyDesktop, true);
  assert.equal(legacyRestored.attachments[0].previewUrl, "/api/desktop/input-files/44444444-4444-4444-8444-444444444444/0/image");

  // 放大预览与队列行缩略图须统一复用 resolveAttachmentOriginalImageSrc（即使历史草稿缺 previewUrl 或带 /thumbnail 后缀也可看原图）
  const { resolveAttachmentOriginalImageSrc } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  assert.equal(
    resolveAttachmentOriginalImageSrc({
      id: "legacy-missing-preview",
      kind: "staged-image",
      name: "no-preview.png",
      staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 },
    }),
    "/api/input-files/11111111-1111-4111-8111-111111111111/0/image",
  );
  assert.equal(
    resolveAttachmentOriginalImageSrc({
      id: "thumb-url",
      kind: "image",
      name: "remote.png",
      previewUrl: "/api/images/abcdefghijklmnopqrst1234/thumbnail",
    }),
    "/api/images/abcdefghijklmnopqrst1234",
  );
  const scrollHelpersAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneScrollHelpers.ts"));
  let previewHandlerInit = null;
  hasAstNode(scrollHelpersAst.program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "handlePreviewAttachmentImage") {
      previewHandlerInit = node.init;
      return true;
    }
    return false;
  });
  assert.ok(previewHandlerInit, "ConversationPaneScrollHelpers 必须定义 handlePreviewAttachmentImage");
  assert.ok(
    findCalls(previewHandlerInit, "resolveAttachmentOriginalImageSrc").length >= 1,
    "handlePreviewAttachmentImage 必须复用 resolveAttachmentOriginalImageSrc",
  );
  const queuePartsAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/QueueRowParts.tsx"));
  assert.ok(findCalls(queuePartsAst.program, "resolveAttachmentOriginalImageSrc").length >= 1, "QueueRowParts 必须复用 resolveAttachmentOriginalImageSrc");

  // 额外分支：无 staged 的内联图片与 raw.videos 项
  const extraDraft = hydrateWithdrawnOrdinaryDraft({
    prompt: "内联图与视频",
    images: [{ name: "inline.png", mime: "image/png", dataUrl: "data:image/png;base64,AA==" }],
    videos: [{ name: "clip.mp4", mime: "video/mp4", staged: { id: "33333333-3333-4333-8333-333333333333", index: 0, entries: 1 } }],
  });
  assert.equal(extraDraft.attachments.length, 2);
  assert.equal(extraDraft.attachments[0].kind, "image", "raw.images 无 staged 时还原为 image 而非 file");
  assert.equal(extraDraft.attachments[1].kind, "video", "raw.videos 须还原为 video 并保留 staged");
  assert.equal(extraDraft.attachments[1].staged.id, "33333333-3333-4333-8333-333333333333");

  // 嵌套 draft.composerDraft（Rust restage_queued_draft 实际返回结构）：须无损还原 fileMentions / inlineQuotes / skills / quotes
  const nestedRestored = hydrateWithdrawnOrdinaryDraft({
    prompt: "@python/sc-video-engine/temp/eval-arch/step2-compare.html 增加素材轨道让我可以看看选择了哪些素材，时长是多少",
    skills: [],
    composerDraft: {
      text: " 增加素材轨道让我可以看看选择了哪些素材，时长是多少",
      skills: [],
      fileMentions: [
        {
          path: "python/sc-video-engine/temp/eval-arch/step2-compare.html",
          name: "step2-compare.html",
          isDir: false,
          _offset: 0,
          _order: 0,
        },
      ],
    },
  });
  assert.equal(nestedRestored.text, " 增加素材轨道让我可以看看选择了哪些素材，时长是多少");
  assert.equal(nestedRestored.fileMentions.length, 1);
  assert.equal(nestedRestored.fileMentions[0].path, "python/sc-video-engine/temp/eval-arch/step2-compare.html");
  assert.equal(nestedRestored.fileMentions[0]._offset, 0);

  const nestedWithQuotes = hydrateWithdrawnOrdinaryDraft({
    prompt: "/review @src/a.ts 「关键结论」 请核对",
    skills: [],
    quotes: [{ id: "tq-1", kind: "file", path: "README.md", text: "说明" }],
    composerDraft: {
      text: "   请核对",
      skills: [{ name: "review", path: "antigravity-skill:review", _offset: 0, _order: 0 }],
      fileMentions: [{ path: "src/a.ts", name: "a.ts", isDir: false, _offset: 1, _order: 1 }],
      inlineQuotes: [{ id: "iq-1", kind: "message", text: "关键结论", sourceMessageId: "m-1", _offset: 2, _order: 2 }],
      quotes: [{ id: "tq-1", kind: "file", path: "README.md", text: "说明" }],
    },
  });
  assert.equal(nestedWithQuotes.skills.length, 1);
  assert.equal(nestedWithQuotes.skills[0].name, "review");
  assert.equal(nestedWithQuotes.fileMentions.length, 1);
  assert.equal(nestedWithQuotes.inlineQuotes.length, 1);
  assert.equal(nestedWithQuotes.inlineQuotes[0].id, "iq-1");
  assert.equal(nestedWithQuotes.inlineQuotes[0]._offset, 2);
  assert.equal(nestedWithQuotes.quotes.length, 1);

  // prompt 与嵌套 composerDraft 不一致且无引用时拒绝盲信
  const mismatchedNested = hydrateWithdrawnOrdinaryDraft({
    prompt: "实际发送的正文",
    skills: [],
    composerDraft: {
      text: "过期草稿",
      skills: [],
      fileMentions: [{ path: "src/stale.ts", name: "stale.ts", isDir: false, _offset: 0, _order: 0 }],
    },
  });
  assert.equal(mismatchedNested.text, "实际发送的正文");
  assert.equal(mismatchedNested.fileMentions.length, 0);
});

test("LP-0276：生产主路径 conversationController.manuallyUnlockCompaction 表驱动 5 分支（守卫、确认、取消、并发重验与 onUnlocked）", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:5484-5560
  const matrix = [
    ["未锁定态直接返回 false 且不弹确认框", { state: "idle" }, true, false, true, false, 0, 0, "idle"],
    ["锁定态确认解除且带 onUnlocked 回调", { state: "unknown", turnId: "t1", itemId: "i1" }, true, false, true, true, 1, 1, "idle"],
    ["锁定态确认解除且不传 onUnlocked 回调", { state: "unknown", turnId: "t1", itemId: "i1" }, true, false, false, true, 1, 0, "idle"],
    ["用户取消确认保持锁定态", { state: "unknown" }, false, false, true, false, 1, 0, "unknown"],
    ["确认期间压缩记录已变更：并发重验拒绝覆写", { state: "unknown" }, true, true, true, false, 1, 0, "running"],
  ];
  for (const [name, initRec, confirmOk, mutateMid, withCb, expRet, expConfirm, expCb, expFinal] of matrix) {
    let confirmCalls = 0;
    let unlockedCalls = 0;
    let ctrlRef = null;
    const { ctrl } = await createMinimalMainConvController({
      confirmAction: async () => {
        confirmCalls += 1;
        if (mutateMid) ctrlRef.setCompactionRecord("main-1", { state: "running", turnId: "t2", itemId: "i2" });
        return confirmOk;
      },
    });
    ctrlRef = ctrl;
    try {
      ctrl.setCompactionRecord("main-1", initRec);
      const pendingRet = ctrl.manuallyUnlockCompaction(
        "main-1",
        withCb
          ? {
              onUnlocked: () => {
                unlockedCalls += 1;
              },
            }
          : undefined,
      );
      assert.equal(typeof pendingRet?.then, "function", `${name}：生产主路径须异步经 confirmAction 确认`);
      const unlocked = await pendingRet;
      assert.equal(unlocked, expRet, name);
      assert.equal(confirmCalls, expConfirm, name);
      assert.equal(unlockedCalls, expCb, name);
      assert.equal(ctrl.getCompactionRecord("main-1").state, expFinal, name);
    } finally {
      ctrl.dispose();
    }
  }
});

test("LP-0573：settleFailedPendingReceipt 引用恒等与生产主路径 manuallyUnlockCompaction 确认文案、保留 turnId/itemId 与侧边通知", async () => {
  // 旧位置：ref/assets/harness/features/conversation/pending.js:411-425 & compaction.js:571-583
  const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const confirmArgs = [];
  const sideNotified = [];
  const hostUnlocked = [];
  const mockSide = {
    id: "side-lp0573",
    primaryMain: false,
    disposed: false,
    threadId: "main-1",
    state: { threadId: "main-1" },
    handleCompactionChanged: () => sideNotified.push("main-1"),
  };
  paneRegistry.registerConversationPane(mockSide);
  const { ctrl } = await createMinimalMainConvController({
    confirmAction: async (...args) => {
      confirmArgs.push(args);
      return true;
    },
    onCompactionUnlocked: tid => hostUnlocked.push(tid),
  });
  try {
    ctrl.setCompactionRecord("main-1", { state: "unknown", turnId: "turn-k", itemId: "item-k" });
    const pendingRet = ctrl.manuallyUnlockCompaction("main-1");
    assert.equal(typeof pendingRet?.then, "function", "manuallyUnlockCompaction 须为异步确认流程");
    const ok = await pendingRet;
    assert.equal(ok, true);
    assert.equal(confirmArgs.length, 1);
    assert.equal(confirmArgs[0][0], "解除压缩锁定");
    assert.match(confirmArgs[0][1], /请先检查本机原生会话/);
    assert.equal(confirmArgs[0][2], "已核对，解除锁定");
    assert.equal(confirmArgs[0][3], true);
    const finalRec = ctrl.getCompactionRecord("main-1");
    assert.equal(finalRec.state, "idle");
    assert.equal(finalRec.turnId, "turn-k", "解锁后须保留原 turnId");
    assert.equal(finalRec.itemId, "item-k", "解锁后须保留原 itemId");
    assert.deepEqual(sideNotified, ["main-1"], "解锁后须同步通知同会话侧边面板");
    assert.deepEqual(hostUnlocked, ["main-1"]);
  } finally {
    paneRegistry.unregisterConversationPane(mockSide);
    ctrl.dispose();
  }

  // 2) 回归（LP-0573）：从 sessionStorage['elves-compact-pending'] 恢复 unknown 压缩锁定时必须同步至 liveStore，
  //    且服务端 /api/read/thread 返回 compaction: { state: "idle" } 时不得静默抹除本地未结 unknown 锁定横幅。
  const storageMap = new Map();
  const preSeededStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      storageMap.set(k, String(v));
    },
    removeItem: k => {
      storageMap.delete(k);
    },
  };
  preSeededStorage.setItem(
    "elves-compact-pending",
    JSON.stringify([{ state: "unknown", threadId: "t-573-restore", receiptId: "rcpt-573", acknowledged: false, turnId: null, itemId: null }]),
  );
  const { ctrl: restoreCtrl, liveStore: restoreLive } = await createMinimalMainConvController({
    storage: preSeededStorage,
    transport: {
      getAuthScope: () => "lp0573-dev",
      requestJson: async endpoint => {
        if (endpoint === "/api/read/thread") {
          return { thread: { id: "t-573-restore", title: "恢复测试", backend: "codex", status: { type: "idle" }, compaction: { state: "idle" } } };
        }
        return { threadId: "t-573-restore", data: [], turnsComplete: true };
      },
    },
  });
  try {
    assert.equal(
      restoreLive.getState().byThreadId["t-573-restore"]?.compaction?.state,
      "unknown",
      "restoreCompactions 恢复的 unknown 记录必须立即同步写入 liveStore 以驱动横幅渲染",
    );
    await restoreCtrl.reloadThread("t-573-restore");
    assert.equal(
      restoreLive.getState().byThreadId["t-573-restore"]?.compaction?.state,
      "unknown",
      "服务端返回 compaction.state=idle 时不得抹除本地未结 unknown 压缩锁定",
    );
  } finally {
    restoreCtrl.dispose();
  }
});

test("LP-0557：registerRuntimeMainPaneAdapter 与 conversationController.bumpBinding 中止旧读、递增代次、同步 dataset 与 onRebind", async () => {
  // 旧位置：ref/assets/harness/features/conversation/conversation-pane.js:2118-2126
  const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const hooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const abortReasons = [];
  const rebindCalls = [];
  const fakeRoot = { dataset: {} };
  const { ctrl } = await createMinimalMainConvController({
    onRebind: info => rebindCalls.push(info),
    transport: {
      getAuthScope: () => "lp0557-dev",
      requestJson: async (_path, _body, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            abortReasons.push(opts.signal.reason?.message || String(opts.signal.reason || ""));
            reject(opts.signal.reason);
          });
        }),
    },
  });
  let snap = {
    selectedThreadId: "main-1",
    creating: false,
    thread: { id: "main-1" },
    bindingEpoch: ctrl.getPaneIdentity().bindingEpoch,
    bindingToken: ctrl.getPaneIdentity().bindingToken,
  };
  const unregister = hooksMod.registerRuntimeMainPaneAdapter({
    getState: () => snap,
    getRootRef: () => fakeRoot,
    bumpBinding: opts => {
      const res = ctrl.bumpBinding(opts);
      if (res) snap = { ...snap, bindingEpoch: res.bindingEpoch, bindingToken: res.bindingToken };
      return res;
    },
  });
  try {
    const mainPane = paneRegistry.getMainConversationPane();
    assert.equal(typeof mainPane?.bumpBinding, "function", "主面板适配器必须挂载 bumpBinding 方法");
    assert.equal(typeof ctrl.bumpBinding, "function", "conversationController 必须实现 bumpBinding 方法");

    // 发起在途读请求，确认 bumpBinding 以精确原因中止它
    const inFlight = ctrl.reloadThread("main-1").catch(() => null);
    const before = ctrl.getPaneIdentity();
    const resKeep = mainPane.bumpBinding({ resetToken: false });
    await inFlight;
    assert.equal(resKeep.bindingEpoch, before.bindingEpoch + 1);
    assert.equal(resKeep.bindingToken, before.bindingToken, "resetToken: false 须保留原 bindingToken");
    assert.equal(fakeRoot.dataset.bindingEpoch, String(resKeep.bindingEpoch));
    assert.ok(abortReasons.includes("会话绑定代次变更"), "bumpBinding 须以「会话绑定代次变更」中止旧在途读请求");
    assert.deepEqual(rebindCalls.at(-1), { expectDraftRestore: false });

    const resReset = mainPane.bumpBinding({ resetToken: true });
    assert.equal(resReset.bindingEpoch, resKeep.bindingEpoch + 1);
    assert.notEqual(resReset.bindingToken, resKeep.bindingToken, "resetToken: true 须生成新 bindingToken");
    assert.equal(fakeRoot.dataset.bindingEpoch, String(resReset.bindingEpoch));
    assert.deepEqual(rebindCalls.at(-1), { expectDraftRestore: true });

    // fixedThread 面板（如侧边面板）不得允许 bumpBinding
    const { ctrl: sideCtrl } = await createMinimalMainConvController({ paneKind: "side", paneId: "side-fixed" });
    try {
      assert.equal(sideCtrl.bumpBinding(), null, "fixedThread 面板 bumpBinding 须返回 null");
    } finally {
      sideCtrl.dispose();
    }
  } finally {
    unregister();
    ctrl.dispose();
  }
});

test("LP-0726：WorkspaceRootApp buildWorkspaceRelatedHeader 透传 onBack Promise，异步失败时由调用方捕获", async () => {
  // 旧位置：ref/assets/harness/features/shell.js:161,181
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.buildWorkspaceRelatedHeader, "function", "WorkspaceRootApp 须导出 buildWorkspaceRelatedHeader 透传异步 onBack Promise");
  const header = rootMod.buildWorkspaceRelatedHeader({
    creating: false,
    selectedThreadId: "side-1",
    thread: { id: "side-1", viewKind: "side", parentThreadId: "parent-1" },
    relatedView: { kind: "side", threadId: "side-1", parentThreadId: "parent-1" },
    models: [],
    onReturnToParent: async () => {
      throw new Error("返回父会话失败");
    },
  });
  assert.ok(header && typeof header.onBack === "function", "关联会话须推导带 onBack 的 relatedHeader");
  const ret = header.onBack();
  assert.equal(typeof ret?.then, "function", "relatedHeader.onBack 必须透传 Promise，不得用 void 吞掉");
  await assert.rejects(() => ret, /返回父会话失败/);
});

test("LP-0600：goalComposerReason 13 条规则、persist/restore/dismissGoalComposerRecoveries 单源去重与异常文案", async () => {
  // 旧位置：ref/assets/harness/features/goal/composer.js:20-159
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const threadDelMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/thread-deletion.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const coreActions = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
  const receiptCtx = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-context.ts");
  const uiHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  coreActions.registerActions({ updateComposer: () => {} });

  assert.equal(typeof pendingMod.goalComposerReason, "function", "必须提供单源 goalComposerReason");
  assert.equal(typeof pendingMod.persistGoalComposerRecoveries, "function", "必须提供单源 persistGoalComposerRecoveries");
  assert.equal(typeof pendingMod.restoreGoalComposerRecoveries, "function", "必须提供单源 restoreGoalComposerRecoveries");
  assert.equal(typeof pendingMod.dismissGoalComposerRecovery, "function", "必须提供单源 dismissGoalComposerRecovery");

  // 1) goalComposerReason 13 条阻断规则逐条验证
  const baseCtx = {
    session: { device: { id: "dev-1" }, readOnly: false, capabilities: { goalComposer: true } },
    creating: false,
    selectedThreadId: "t-1",
    thread: { id: "t-1", backend: "codex", capabilities: { goalComposer: true }, goal: null },
    backend: "codex",
    connected: true,
    busy: false,
    stopping: false,
    readOnly: false,
    readOnlyMessage: "当前只读",
    temporarySide: false,
    editingMessage: false,
    editingQueued: false,
    deletionLocked: false,
    threadDeleted: false,
    compactionLocked: false,
    activeThread: false,
    hasPending: false,
    unknownGoalRecovery: false,
    claudeGoalSupported: true,
    antigravityGoalSupported: true,
  };
  assert.equal(pendingMod.goalComposerReason(baseCtx), "");
  assert.match(pendingMod.goalComposerReason({ ...baseCtx, backend: "claude", claudeGoalSupported: false }), /Claude 实例尚未确认原生目标能力/);
  assert.match(pendingMod.goalComposerReason({ ...baseCtx, backend: "antigravity", antigravityGoalSupported: false }), /Antigravity 实例尚未确认原生目标能力/);
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, session: null }), "请先打开会话或新建会话");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, readOnly: true, readOnlyMessage: "远程只读" }), "远程只读");
  assert.match(pendingMod.goalComposerReason({ ...baseCtx, temporarySide: true }), /临时侧边会话不创建持续目标/);
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, thread: { id: "t-1", capabilities: { goalComposer: false } } }), "当前会话不支持目标模式");
  assert.equal(
    pendingMod.goalComposerReason({ ...baseCtx, session: { device: { id: "dev-1" }, capabilities: {} } }),
    "当前服务尚不支持创建目标，请更新远程服务；目标草稿会保留",
  );
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, editingMessage: true }), "请先完成消息或队列编辑");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, deletionLocked: true }), "会话正在删除或已删除，请先核对删除结果");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, submitting: true, compactionLocked: true }), "可继续编辑目标，压缩完成后再创建");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, submitting: false, compactionLocked: true }), "", "非提交态压缩中允许继续编辑目标草稿");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, backend: "antigravity", activeThread: true }), "请等待 Antigravity 结束当前执行后再创建目标");
  assert.equal(
    pendingMod.goalComposerReason({ ...baseCtx, thread: { id: "t-1", goal: { objective: "g", status: "active" } } }),
    "此会话已有未完成目标，请通过上方目标栏编辑",
  );
  assert.equal(
    pendingMod.goalComposerReason({ ...baseCtx, backend: "antigravity", thread: { id: "t-1", goal: { objective: "g", status: "active" } } }),
    "当前轮次正在执行原生目标，请等待结束或先点击停止",
  );
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, connected: false }), "连接恢复后可创建目标");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, busy: true }), "请等待当前提交完成");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, hasPending: true }), "请先核对上次提交回执，勿重复创建目标");
  assert.equal(pendingMod.goalComposerReason({ ...baseCtx, unknownGoalRecovery: true }), "目标设置结果未知，请先查回执或在本机核对");

  // 2) persistGoalComposerRecoveries：过滤 pending 重叠 unknown + goalImageIndex 去重 + 异常文案 + restore + dismiss
  const prevStorage = globalThis.sessionStorage;
  const prevSession = coreState.session;
  const storeMap = new Map();
  let throwOnSet = false;
  const notices = [];
  const removedRefs = [];
  globalThis.sessionStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => {
      if (throwOnSet) throw new Error("QuotaExceededError");
      storeMap.set(k, String(v));
    },
    removeItem: k => storeMap.delete(k),
  };
  coreState.setSession({ device: { id: "dev-1" }, capabilities: { goalComposer: true } });
  uiHooks.registerProtocolUiHooks({ notice: (msg, err) => notices.push({ msg, err }) });
  goalStateMod.goalComposerRecoveries.clear();
  try {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const recFailed = {
      id: "goal-rec-1",
      action: "create",
      deviceId: "dev-1",
      recoveryState: "failed",
      confirmedCreated: true,
      goalSubmission: { action: "create", phase: "goalSet", threadId: "t-goal-1", firstTurnAccepted: true, goalSet: "failed" },
      payload: { threadId: "t-goal-1", goalMode: true, images: [{ dataUrl, mime: "image/png" }] },
      draft: { text: "实现目标", skills: [], attachments: [{ kind: "inline", name: "a.png", mime: "image/png", dataUrl }], goalMode: "g1" },
    };
    const recWithRef = {
      id: "goal-rec-ref",
      action: "create",
      deviceId: "dev-1",
      recoveryState: "failed",
      confirmedCreated: true,
      recoveryRef: "ref-1",
      goalSubmission: { action: "create", phase: "goalSet", threadId: "t-goal-ref", firstTurnAccepted: true, goalSet: "failed" },
      payload: { threadId: "t-goal-ref", goalMode: true },
      draft: { text: "带远端恢复引用", skills: [], attachments: [], goalMode: "g3" },
    };
    const recUnknownOverlap = {
      id: "pending-overlap",
      action: "create",
      deviceId: "dev-1",
      recoveryState: "unknown",
      confirmedCreated: true,
      goalSubmission: { action: "create", phase: "goalSet", threadId: "t-goal-2", firstTurnAccepted: true, goalSet: "unknown" },
      payload: { threadId: "t-goal-2", goalMode: true },
      draft: { text: "重叠记录", skills: [], attachments: [], goalMode: "g2" },
    };
    goalStateMod.goalComposerRecoveries.set("t-goal-1", recFailed);
    goalStateMod.goalComposerRecoveries.set("t-goal-2", recUnknownOverlap);

    const ok = pendingMod.persistGoalComposerRecoveries(false, { activePendingId: "pending-overlap" });
    assert.equal(ok, true);
    const saved = JSON.parse(storeMap.get(receiptCtx.goalReceiptStorageKey) || "[]");
    assert.equal(saved.length, 1, "与当前 pending 重叠的 unknown 记录不得重复落盘");
    assert.equal(saved[0].draft.attachments[0].goalImageIndex, 0, "内联图须经 goalComposerStorageRecord 转为 goalImageIndex 去重");
    assert.equal(saved[0].draft.attachments[0].dataUrl, undefined, "去重后 draft 中不得重复保存 Base64 dataUrl");

    // restoreGoalComposerRecoveries 重载还原内联图与记录
    goalStateMod.goalComposerRecoveries.clear();
    pendingMod.restoreGoalComposerRecoveries();
    assert.equal(goalStateMod.goalComposerRecoveries.has("t-goal-1"), true);
    assert.equal(goalStateMod.goalComposerRecoveries.get("t-goal-1").draft.attachments[0].dataUrl, dataUrl);

    // thread-deletion 复用同一单源持久化逻辑（图片去重生效）
    const delHooks = threadDelMod.createWorkspaceThreadDeletionHostHooks({
      composer: { loadDraft: async () => null, deleteDraft: async () => {} },
      getCurrentDeviceId: () => "dev-1",
      getRecoveryScope: () => "scope-1",
      getSelectedThreadId: () => "t-goal-1",
      storage: globalThis.sessionStorage,
    });
    delHooks.persistGoalComposerRecoveries(false);
    const savedByDel = JSON.parse(storeMap.get(receiptCtx.goalReceiptStorageKey) || "[]");
    assert.equal(savedByDel[0].draft.attachments[0].goalImageIndex, 0, "thread-deletion 须复用单源去重持久化");

    // 异常文案：required=true 抛出，required=false 提示
    throwOnSet = true;
    assert.throws(() => pendingMod.persistGoalComposerRecoveries(true), /无法保存已创建会话的目标草稿，请保留页面并核对回执。/);
    assert.equal(pendingMod.persistGoalComposerRecoveries(false), false);
    assert.equal(notices.at(-1)?.msg, "无法保存目标恢复草稿，请保留页面并完成核对。");
    throwOnSet = false;

    // dismissGoalComposerRecovery 守卫与清理
    goalStateMod.goalComposerRecoveries.set("t-goal-ref", recWithRef);
    assert.equal(
      pendingMod.dismissGoalComposerRecovery(recWithRef, {
        activePendingId: "goal-rec-ref",
        scope: "scope-1",
        removeRecovery: async (_s, _k, ref) => removedRefs.push(ref),
      }),
      false,
      "与当前活跃 pending 同 ID 时不得关闭恢复记录",
    );
    assert.equal(
      pendingMod.dismissGoalComposerRecovery(recWithRef, {
        activePendingId: null,
        scope: "scope-1",
        removeRecovery: async (_s, _k, ref) => removedRefs.push(ref),
      }),
      true,
    );
    assert.equal(goalStateMod.goalComposerRecoveries.has("t-goal-ref"), false);
    assert.deepEqual(removedRefs, ["ref-1"]);

    // LP-0600：主会话 Codex 的「+」菜单在旧服务或会话不支持目标时仍保持显示禁用项与原因文案
    const rulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
    const legacyGoalItems = rulesMod.resolveComposerAddMenuDescriptors({
      backend: "codex",
      capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
      isSidePane: false,
      goalSupported: false,
      goalDisabledReason: "当前服务尚不支持创建目标，请更新远程服务；目标草稿会保留",
      onToggleGoalMode: () => {},
    });
    const legacyGoalOpt = legacyGoalItems.find(item => item.id === "goal");
    assert.ok(legacyGoalOpt, "LP-0600：旧服务不支持 goalComposer 时主会话 Codex「+」菜单仍须显示「目标」项");
    assert.equal(legacyGoalOpt.disabled, true);
    assert.match(legacyGoalOpt.description ?? "", /当前服务尚不支持创建目标，请更新远程服务；目标草稿会保留/);
  } finally {
    goalStateMod.goalComposerRecoveries.clear();
    globalThis.sessionStorage = prevStorage;
    coreState.setSession(prevSession);
  }
});

test("LP-0128：Antigravity：拦截非法目标子命令（原样搬运 13-context-menu-live-store.case.mjs:2756-2825）", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/13-context-menu-live-store.case.mjs:2756-2825
  const rulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const goalStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");

  const typedGoalPrefix = (text, skills = []) =>
    rulesMod.resolveTypedGoalPrefix(text, {
      backend: "antigravity",
      backendGoalReady: true,
      selectedSkills: skills,
      unsupportedGoalControl: value => goalStateMod.antigravityUnsupportedGoalControl(value, { backend: "antigravity" }),
    });

  for (const blocked of ["/goal", "/goal clear", "/goal PAUSE", "/goal resume", "/goal edit"]) {
    assert.ok(goalStateMod.antigravityUnsupportedGoalControl(blocked, { backend: "antigravity" }), `应拦截 ${blocked}`);
    assert.equal(typedGoalPrefix(blocked), null, `${blocked} 不应被当作有效目标前缀`);
  }
  for (const blockedArg of ["clear", "pause", "resume", "edit", "/goal", "/goal clear", "/goal pause"]) {
    assert.ok(goalStateMod.antigravityUnsupportedGoalControl(blockedArg, { goalMode: true, backend: "antigravity" }), `目标模式下应拦截 ${blockedArg}`);
  }
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal 修好所有单测", { backend: "antigravity" }), "");
  assert.deepEqual({ start: typedGoalPrefix("/goal 修好所有单测").start, end: typedGoalPrefix("/goal 修好所有单测").end }, { start: 0, end: 6 });
  assert.deepEqual(
    { start: typedGoalPrefix("  /goal 修好所有单测").start, end: typedGoalPrefix("  /goal 修好所有单测").end },
    { start: 0, end: 8 },
    "前导空白 /goal 与后端解析保持一致",
  );
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goals 列出目标", { backend: "antigravity" }), "", "不得误伤 /goals 技能");
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/gooal 测试", { backend: "antigravity" }), "", "仅匹配精确 /goal，不误把 /gooal 当控制命令");
  assert.equal(typedGoalPrefix("/gooal 测试"), null, "Antigravity 不把 /gooal 识别为目标前缀，与后端保持一致");
  assert.ok(
    goalStateMod.antigravityUnsupportedGoalControl("/goal clear", { backend: "antigravity", hasAttachments: true }),
    "带附件同样拦截 /goal clear，避免文本块穿透到 agy",
  );
  assert.equal(
    goalStateMod.antigravityUnsupportedGoalControl("/goal 按图修好样式", { backend: "antigravity", hasAttachments: true }),
    "",
    "带附件发送合法目标正文应正常放行",
  );

  // 原用例 2820-2824：goalComposerReason 针对 AGY 活跃态与原生进行中目标的阻断护栏
  assert.equal(typeof pendingMod.goalComposerReason, "function");
  const agyBase = {
    session: { device: { id: "dev-1" }, readOnly: false, capabilities: { goalComposer: true } },
    creating: false,
    selectedThreadId: "antigravity-1",
    thread: { id: "antigravity-1", backend: "antigravity", capabilities: { goalComposer: true }, goal: null },
    backend: "antigravity",
    connected: true,
    antigravityGoalSupported: true,
  };
  assert.match(pendingMod.goalComposerReason({ ...agyBase, activeThread: true }), /等待 Antigravity 结束当前执行/);
  assert.match(
    pendingMod.goalComposerReason({
      ...agyBase,
      activeThread: false,
      thread: { ...agyBase.thread, goal: { objective: "进行中目标", status: "active", source: "antigravity" } },
    }),
    /当前轮次正在执行原生目标/,
  );
});

test("LP-0057：目标恢复 404/跨会话 pending 不死锁、清空草稿清定时残余、threadHasUnsentDraft 忽略旧 queuedEdits 与定时撤回同步侧边面板", async () => {
  // 旧用例来源：ref/scripts/cross-device-recovery-audit.test.mjs:882-1236
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const goalSubMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/composer-submission.ts");
  const listMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list.ts");
  const queueStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
  const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const coreActions = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
  coreActions.registerActions({ updateComposer: () => {} });
  const server = await getQueueSsrServer();
  const auxBars = await server.ssrLoadModule("/src/workspace/conversation/ComposerAuxBars.tsx");

  // 1) 目标恢复遇 404 删会话 + 跨会话 pending 不禁用本会话「已人工核对」+ 取消弹窗不写 savePending
  const goalRecoveries = new Map();
  const savedPendings = [];
  const notices = [];
  let confirmResult = false;
  const recA = {
    id: "goal-rec-a",
    action: "send",
    deviceId: "dev-1",
    recoveryState: "unknown",
    payload: { threadId: "thread-a", goalMode: "g1" },
    draft: { text: "目标内容", skills: [], attachments: [], goalMode: "g1" },
  };
  goalRecoveries.set("thread-a", recA);
  const model = auxBars.resolveGoalComposerRecoveryModel({
    recoveries: goalRecoveries,
    selectedThreadId: "thread-a",
    creating: false,
    currentDeviceId: "dev-1",
    activePendingId: "other-pending",
    threadPendingReceipt: { id: "other-pending", threadId: "thread-b" },
    connected: true,
    isFeedbackReady: () => true,
  });
  assert.equal(model?.showManualVerify, true);
  assert.equal(model?.manualVerifyDisabled, false, "其他会话 thread-b 的 pending 不得禁用 thread-a 的目标核对按钮");

  const goalSub = goalSubMod.createGoalComposerSubmissionController({
    getDeviceId: () => "dev-1",
    getScope: () => "scope-1",
    getSelectedThreadId: () => "thread-a",
    isCreating: () => false,
    isBusy: () => false,
    isConnected: () => true,
    goalComposerRecoveries: goalRecoveries,
    persistGoalComposerRecoveries: () => true,
    savePending: (v, t) => savedPendings.push([v, t]),
    installReceipt: () => {},
    receiptById: () => null,
    getPendingReceipt: () => null,
    receiptInView: () => true,
    clearSubmittedDraft: () => {},
    storeDraft: () => {},
    isThreadDeleted: () => false,
    recoveryStorePut: async () => {},
    getPanesForThread: () => [],
    selectThread: async () => {},
    selectCreatedThread: async () => {},
    reloadThread: async () => {},
    loadSidebar: async () => {},
    updateComposer: () => {},
    readThread: async () => {
      const err = new Error("not found");
      err.code = 404;
      throw err;
    },
    confirmAction: async () => confirmResult,
    onNotice: (msg, err) => notices.push({ msg, err }),
  });
  await goalSub.manuallyResolveGoalComposer(recA);
  assert.equal(savedPendings.length, 0, "取消目标核对弹窗不得提前写入 savePending");
  assert.equal(goalRecoveries.has("thread-a"), true, "取消弹窗须保持原目标恢复记录");
  confirmResult = true;
  await goalSub.manuallyResolveGoalComposer(recA);
  assert.equal(goalRecoveries.has("thread-a"), false, "目标会话 404 不存在时人工核对应直接解除锁定");
  assert.equal(savedPendings.length, 0, "404 解锁时不得误清其他会话 pending");
  assert.match(notices.at(-1)?.msg || "", /不存在，已解除锁定/);

  // 2) 清空可见草稿自动清除 scheduledMessageDrafts（删时间标签留正文保留），threadHasUnsentDraft 忽略旧 queuedEdits
  assert.equal(typeof pendingMod.syncScheduledMessageDraft, "function", "必须提供 syncScheduledMessageDraft 同步清理定时撤回元数据");
  const schedMeta = { withdrawalId: "w-1", model: "old-model", reasoningEffort: "high", permissionMode: "bypassPermissions" };
  const kept = pendingMod.syncScheduledMessageDraft("t-sched", {
    text: "改成立即发送",
    scheduledAtMs: null,
    scheduledMessage: schedMeta,
  });
  assert.deepEqual(kept.scheduledMessage, schedMeta, "删除时间标签但保留正文时须保留 scheduledMessage 元数据");
  assert.equal(pendingMod.scheduledMessageDrafts.has("t-sched"), true);

  const cleared = pendingMod.syncScheduledMessageDraft("t-sched", {
    text: "",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    scheduledMessage: schedMeta,
  });
  assert.equal(cleared.scheduledMessage, undefined, "清空全部可见内容后不得再携带陈旧 scheduledMessage");
  assert.equal(pendingMod.scheduledMessageDrafts.has("t-sched"), false, "清空可见内容后须同步清理 scheduledMessageDrafts");

  queueStateMod.queuedEdits.set("t-legacy-edit", { editId: "old" });
  try {
    assert.equal(
      listMod.readStoredThreadHasUnsentDraft("t-legacy-edit", "lp0057-scope"),
      false,
      "threadHasUnsentDraft 不得因旧 queuedEdits 残余键误报未发送草稿",
    );
  } finally {
    queueStateMod.queuedEdits.delete("t-legacy-edit");
  }

  // 3) applyScheduledMessageWithdrawal：createWorkspacePendingHostHooks 提供并同步同会话已打开侧边面板
  const sideRestores = [];
  let sideSchedChanged = 0;
  let sideReceiptChanged = 0;
  let sideComposerUpdated = 0;
  const savedDrafts = [];
  const mockSidePane = {
    id: "side-lp0057",
    primaryMain: false,
    disposed: false,
    threadId: "t-sched",
    state: { selectedId: "t-sched" },
    composer: {
      restoreDraft: key => sideRestores.push(key),
      onScheduledMessagesChanged: () => {
        sideSchedChanged += 1;
      },
      onReceiptChanged: () => {
        sideReceiptChanged += 1;
      },
      updateComposer: () => {
        sideComposerUpdated += 1;
      },
    },
  };
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-1" }, capabilities: {} });
  paneRegistry.registerConversationPane(mockSidePane);
  try {
    const hostHooks = pendingMod.createWorkspacePendingHostHooks({
      conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
      composer: {
        saveDraft: async (tid, d) => savedDrafts.push([tid, d]),
        loadDraft: async () => null,
        deleteDraft: async () => {},
        saveAbortedMessageEditRecovery: async () => {},
        cancelPromptOptimizationsForThread: () => 0,
      },
      approval: { reloadQueue: async () => {} },
      sidebar: { loadSidebar: async () => {} },
      transport: { request: async () => ({}) },
      messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
      stores: {
        threadLive: { getState: () => ({ byThreadId: {}, touchThread: () => {} }) },
        receipt: { getState: () => ({ owners: {} }) },
        streamPacer: { clearThreadPacerEntries: () => 0, clearAllPacerEntries: () => {} },
      },
      getSelectedThreadId: () => "other-thread",
      getRecoveryScope: () => "scope-1",
      showNotice: () => {},
    });
    assert.equal(typeof hostHooks.applyScheduledMessageWithdrawal, "function", "createWorkspacePendingHostHooks 必须提供 applyScheduledMessageWithdrawal");
    await hostHooks.applyScheduledMessageWithdrawal(
      {
        id: "w-side-sync",
        deviceId: "dev-1",
        operationScope: "scope-1",
        selectionToken: "tok-1",
        payload: { threadId: "t-sched", messageId: "sm-1" },
      },
      {
        ok: true,
        messageId: "sm-1",
        threadId: "t-sched",
        sendAtMs: Date.now() + 60_000,
        draft: { threadId: "t-sched", prompt: "撤回回到草稿", images: [], files: [], model: "gpt-5", reasoningEffort: "medium" },
      },
      { interactive: true },
    );
    assert.deepEqual(sideRestores, ["t-sched"], "撤回完成后须调用同会话侧边面板 composer.restoreDraft(key)");
    assert.equal(sideSchedChanged, 1, "撤回完成后须通知同会话侧边面板刷新定时消息状态");
    assert.equal(sideReceiptChanged, 1);
    assert.equal(sideComposerUpdated, 1);
    assert.ok(savedDrafts.some(([tid, d]) => tid === "t-sched" && d?.scheduledMessage?.withdrawalId === "w-side-sync"));
  } finally {
    paneRegistry.unregisterConversationPane(mockSidePane);
    coreState.setSession(prevSession);
    pendingMod.scheduledMessageDrafts?.delete?.("t-sched");
  }
});

// ---------------------------------------------------------------------------
// LPK-root-sweep-p0-02 行为对齐测试（LP-0063 / LP-0525 / LP-0630 / LP-0082 / LP-0339 / LP-0266 / LP-0303 / LP-0838）
// ---------------------------------------------------------------------------

test("LPK-root-sweep-p0-02 [LP-0063]：approvalController 优先采纳服务端权威 queueInsertBeforeIds，WorkspaceRootApp 普通发送透传锚点且清空清零", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:2159-2330
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevSession = coreState.session;

  // 1) approvalController.withdrawQueuedMessageToDraft 优先采纳服务端权威锚点（队尾空数组绝不穿透本地兜底）
  coreState.setSession({ device: { id: "dev-q1" }, capabilities: { queueInsertAnchor: true } });
  const fxTail = await createQueueApprovalFixture({
    queuedMessages: [
      { id: "q1", text: "第一条" },
      { id: "q2", text: "第二条" },
    ],
    requestJson: async () => ({
      state: "completed",
      result: { ok: true, messageId: "q1", draft: { prompt: "第一条" }, queueInsertBeforeIds: [] },
    }),
  });
  try {
    const tailRes = await fxTail.approval.withdrawQueuedMessageToDraft("main", "t-q", "q1");
    assert.equal(tailRes.hasAuthoritativeAnchors, true, "服务端声明 queueInsertBeforeIds 时须标记 hasAuthoritativeAnchors");
    assert.deepEqual(tailRes.queueInsertBeforeIds, [], "服务端返回队尾空锚点时绝不得穿透本地旧兜底 ['q2']");
  } finally {
    fxTail.cleanup();
  }

  const fxOverride = await createQueueApprovalFixture({
    queuedMessages: [
      { id: "q1", text: "第一条" },
      { id: "q2", text: "旧第二条" },
    ],
    requestJson: async () => ({
      state: "completed",
      result: { ok: true, messageId: "q1", draft: { prompt: "第一条", queueInsertBeforeIds: ["q3", "q4"] } },
    }),
  });
  try {
    const overrideRes = await fxOverride.approval.withdrawQueuedMessageToDraft("main", "t-q", "q1");
    assert.equal(overrideRes.hasAuthoritativeAnchors, true);
    assert.deepEqual(overrideRes.queueInsertBeforeIds, ["q3", "q4"], "服务端权威锚点须覆盖本地旧快照");
  } finally {
    fxOverride.cleanup();
  }

  coreState.setSession({ device: { id: "dev-q1" }, capabilities: {} });
  const fxFallback = await createQueueApprovalFixture({
    queuedMessages: [
      { id: "q1", text: "第一条" },
      { id: "q2", text: "第二条" },
    ],
    requestJson: async () => ({
      state: "completed",
      result: { ok: true, messageId: "q1", draft: { prompt: "第一条" } },
    }),
  });
  try {
    const fbRes = await fxFallback.approval.withdrawQueuedMessageToDraft("main", "t-q", "q1");
    assert.equal(fbRes.hasAuthoritativeAnchors, false, "老服务端未声明锚点能力与字段时应标记非权威并走本地兜底");
    assert.deepEqual(fbRes.queueInsertBeforeIds, ["q2"]);
  } finally {
    fxFallback.cleanup();
    coreState.setSession(prevSession);
  }

  // 2) WorkspaceRootApp 透传 queueInsertBeforeIds（仅普通发送且具备能力，新建/目标/定时绝不携带，清空草稿清零）
  assert.equal(typeof rootMod.buildMainSubmitDraftPayload, "function", "WorkspaceRootApp 须导出 buildMainSubmitDraftPayload");
  const basePayload = {
    text: "重发排队消息",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
    modelId: "gpt-5",
  };
  const ordinary = rootMod.buildMainSubmitDraftPayload({
    payload: basePayload,
    creating: false,
    activeBackend: "codex",
    capabilities: { queueInsertAnchor: true, fastMode: false, sessionSendMode: false },
    queueInsertBeforeIds: ["q2", "q3"],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.deepEqual(ordinary.queueInsertBeforeIds, ["q2", "q3"], "普通发送须透传 queueInsertBeforeIds 锚点");

  for (const [label, patch] of [
    ["新建会话", { creating: true }],
    ["目标模式", { payload: { ...basePayload, goalMode: true } }],
    ["定时发送", { payload: { ...basePayload, scheduledAtMs: Date.now() + 60_000 } }],
    ["能力关闭", { capabilities: { queueInsertAnchor: false } }],
  ]) {
    const out = rootMod.buildMainSubmitDraftPayload({
      payload: basePayload,
      creating: false,
      activeBackend: "codex",
      capabilities: { queueInsertAnchor: true },
      queueInsertBeforeIds: ["q2"],
      fastModeEnabled: false,
      compacting: false,
      ...patch,
    });
    assert.equal(out.queueInsertBeforeIds, undefined, `${label}绝不得携带 queueInsertBeforeIds`);
  }

  assert.equal(typeof rootMod.clearQueueAnchorWhenDraftEmpty, "function", "WorkspaceRootApp 须导出 clearQueueAnchorWhenDraftEmpty");
  const cleared = rootMod.clearQueueAnchorWhenDraftEmpty({
    ...basePayload,
    text: "   ",
    queueInsertBeforeIds: ["q2"],
  });
  assert.equal(cleared.queueInsertBeforeIds, undefined, "清空输入框内容时必须清零 queueInsertBeforeIds");
  const kept = rootMod.clearQueueAnchorWhenDraftEmpty({
    ...basePayload,
    text: "仍有正文",
    queueInsertBeforeIds: ["q2"],
  });
  assert.deepEqual(kept.queueInsertBeforeIds, ["q2"], "仍有正文时保留 queueInsertBeforeIds");
});

test("LPK-root-sweep-p0-02 [LP-0525]：resolveMainPaneReadOnly 完整对齐 evaluateComposerBusinessReadOnly（含未登录/空串线程只读/外部占用/侧边过期且不含断网）", async () => {
  // 旧用例来源：ref/scripts/object-capabilities.test.mjs:2012-2058 & ref/assets/harness/features/composer/session-composer.js:39-66
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.resolveMainPaneReadOnly, "function");

  // 未登录（authenticated: false）新建与空线程必须返回 true
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authenticated: false,
      authReadOnly: false,
      creating: true,
      selectedThreadId: null,
      thread: null,
      externalWriter: false,
      missingThread: false,
    }),
    true,
    "未登录新建态必须判为业务只读",
  );
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authenticated: false,
      authReadOnly: false,
      creating: false,
      selectedThreadId: null,
      thread: null,
      externalWriter: false,
      missingThread: false,
    }),
    true,
    "未登录无会话态必须判为业务只读",
  );

  // 新建态必须向 isProtocolThreadReadOnly 传入 ""（不得短路跳过）
  const probedIds = [];
  assert.equal(
    rootMod.resolveMainPaneReadOnly({
      authenticated: true,
      authReadOnly: false,
      creating: true,
      selectedThreadId: "t-should-not-read",
      thread: null,
      externalWriter: false,
      missingThread: false,
      isProtocolThreadReadOnly: tid => {
        probedIds.push(tid);
        return tid === "";
      },
    }),
    true,
    "新建态须按旧版调用 isThreadReadOnly('')",
  );
  assert.deepEqual(probedIds, [""]);

  // 全量业务只读边界表（不含 !connected）
  for (const [name, input, expected] of [
    ["新建可写", { creating: true, selectedThreadId: null }, false],
    ["新建会话只读", { creating: true, authReadOnly: true }, true],
    ["线程缺失", { missingThread: true }, true],
    ["侧边已关闭", { thread: { id: "t1", sideThreadClosed: true } }, true],
    ["临时侧边已过期", { thread: { id: "t1", sideThreadExpired: true } }, true],
    ["非临时侧边忽略过期", { thread: { id: "t1", ephemeral: false, sideThreadExpired: true } }, false],
    ["外部占用只读", { externalWriter: true }, true],
    ["线程对象外部占用", { thread: { id: "t1", ownedElsewhere: true } }, true],
    ["线程级只读", { isProtocolThreadReadOnly: tid => tid === "t1" }, true],
    ["正常已登录在线/断网均保持业务可写", { thread: { id: "t1" } }, false],
  ]) {
    assert.equal(
      rootMod.resolveMainPaneReadOnly({
        authenticated: true,
        authReadOnly: false,
        creating: false,
        selectedThreadId: "t1",
        thread: { id: "t1" },
        externalWriter: false,
        missingThread: false,
        isProtocolThreadReadOnly: () => false,
        ...input,
      }),
      expected,
      name,
    );
  }
});

test("LPK-root-sweep-p0-02 [LP-0630]：submitMessageEdit 全量前置校验、载荷序列化、二次校验、成功收尾、已回退回填与未回退失败分流", async () => {
  // 旧用例来源：ref/assets/harness/features/messages/message-edit.js:1148-1382 & ref/scripts/harness-ui-state/17-history-edit-handoff.case.mjs:1611-2052
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.validateMainMessageEditBeforeSubmit, "function", "须导出 validateMainMessageEditBeforeSubmit");
  assert.equal(typeof rootMod.restoreRevertedMessageEditToDraft, "function", "须导出 restoreRevertedMessageEditToDraft");
  assert.equal(typeof rootMod.executeMainMessageEditSubmit, "function", "须导出 executeMainMessageEditSubmit");

  const baseCtx = {
    threadId: "t-edit",
    selectedThreadId: "t-edit",
    turnId: "turn-1",
    messageId: "msg-1",
    backend: "codex",
    text: "修改后的正文",
    originalText: "原正文",
    quotes: [],
    inlineQuotes: [],
    preservedAttachments: null,
    busy: false,
    stopping: false,
    hasPending: false,
    submitting: false,
    onboardingLaunching: false,
    readOnly: false,
    sentMessageEditAllowed: true,
    connected: true,
    compactionLocked: false,
    isActiveThread: false,
    stale: false,
    messageEditHistory: true,
    quotedReferencesSupported: true,
    messageEditModelSettingsSupported: true,
    selectedModelId: "gpt-5.4",
    reasoningEffort: "high",
    threadModelId: "gpt-5",
    threadReasoningEffort: "medium",
  };

  // 1) 全量前置校验：陈旧区分提示、空内容、有保留附件放行、/goal+引用、quotedReferences 能力、AGY /goal、modelSettings 拦截
  assert.deepEqual(rootMod.validateMainMessageEditBeforeSubmit({ ...baseCtx, stale: true, messageEditHistory: true }), {
    kind: "error",
    message: "会话历史已变化，请取消后重新编辑。",
  });
  assert.deepEqual(rootMod.validateMainMessageEditBeforeSubmit({ ...baseCtx, stale: true, messageEditHistory: false }), {
    kind: "error",
    message: "最后一条消息已变化，请取消后重新编辑。",
  });
  assert.deepEqual(rootMod.validateMainMessageEditBeforeSubmit({ ...baseCtx, text: "   " }), {
    kind: "notice",
    message: "请输入修改后的消息",
  });
  assert.equal(
    rootMod.validateMainMessageEditBeforeSubmit({
      ...baseCtx,
      text: "   ",
      preservedAttachments: { remoteImages: [{ url: "/api/images/1" }] },
    }).kind,
    "ok",
    "保留原附件时允许空正文提交",
  );
  assert.deepEqual(
    rootMod.validateMainMessageEditBeforeSubmit({
      ...baseCtx,
      text: "/goal 完成目标",
      quotes: [{ id: "q1", kind: "message", text: "引用片段" }],
    }),
    { kind: "error", message: "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。" },
  );
  assert.deepEqual(
    rootMod.validateMainMessageEditBeforeSubmit({
      ...baseCtx,
      quotes: [{ id: "q1", kind: "message", text: "引用片段" }],
      quotedReferencesSupported: false,
    }),
    { kind: "error", message: "当前运行的服务尚不支持编辑包含引用的消息，请更新程序后再发送。" },
  );
  const agyGoal = rootMod.validateMainMessageEditBeforeSubmit({
    ...baseCtx,
    backend: "antigravity",
    text: "/goal pause",
  });
  assert.equal(agyGoal.kind, "error", "AGY 必须拦截不支持的 /goal 子命令");
  assert.equal(
    rootMod.validateMainMessageEditBeforeSubmit({
      ...baseCtx,
      messageEditModelSettingsSupported: false,
    }).kind,
    "blocked",
    "不支持 messageEditModelSettings 时修改模型或思考深度须拦截",
  );

  assert.deepEqual(
    rootMod
      .validateMainMessageEditBeforeSubmit({
        ...baseCtx,
        quotes: [{ id: "q-file", kind: "file", sourcePath: "src/a.rs", lineStart: 3, lineEnd: 4, text: "let a = 1;" }],
      })
      .quotesPayload.map(({ kind, path }) => ({ kind, path })),
    [{ kind: "file", path: "src/a.rs" }],
    "编辑重发文件引用必须带路径，不得降级成普通代码片段",
  );

  // 2) 行内短引用按 Unicode 码点（含 emoji）还原为主输入框原子芯片
  const inlineText = "😀看「短引」结尾";
  const restored = rootMod.restoreRevertedMessageEditToDraft({
    currentDraft: {
      text: "",
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    },
    preservedText: inlineText,
    originalText: inlineText,
    preservedQuotes: [{ id: "top-1", kind: "message", text: "顶部引用" }],
    preservedInlineQuotes: [{ id: "iq-1", kind: "message", placement: "inline", text: "短引", formatted: "「短引」", promptRange: [2, 6] }],
  });
  assert.ok(restored, "主输入框为空时须还原已回退编辑内容");
  assert.equal(restored.text, "😀看结尾");
  assert.equal(restored.quotes.length, 1);
  assert.equal(restored.inlineQuotes.length, 1);
  assert.equal(restored.inlineQuotes[0].placement, "inline");
  assert.equal(restored.inlineQuotes[0]._offset, "😀看".length);
  assert.equal(restored.inlineQuotes[0].promptRange, undefined);
  assert.equal(
    rootMod.restoreRevertedMessageEditToDraft({
      currentDraft: {
        text: "用户已输入的新草稿",
        fileMentions: [],
        skills: [],
        inlineQuotes: [],
        quotes: [],
        attachments: [],
        goalMode: false,
        scheduledAtMs: null,
      },
      preservedText: "旧编辑",
      originalText: "旧编辑",
      preservedQuotes: [],
      preservedInlineQuotes: [],
    }),
    null,
    "主输入框非空时绝不得覆盖用户已有草稿",
  );

  // 3) conversationController.submitMessageEdit 提交前二次状态变化校验
  const { ctrl, liveStore } = await createMinimalMainConvController({
    transport: { getAuthScope: () => "lpk02-edit", requestJson: async () => ({ state: "completed", result: { ok: true } }) },
  });
  try {
    liveStore.getState().ingestThreadMeta("main-1", { id: "main-1", backend: "codex" });
    await assert.rejects(
      () =>
        ctrl.submitMessageEdit({
          threadId: "main-1",
          turnId: "turn-1",
          messageId: "msg-1",
          prompt: "改一下",
          expectedSelectionEpoch: ctrl.getPaneIdentity().bindingEpoch + 1,
        }),
      /会话状态已变化，请重新核对后编辑/,
      "selectionEpoch 变化时须拒绝提交",
    );
  } finally {
    ctrl.dispose();
  }

  // 4) executeMainMessageEditSubmit 编排：成功清未读+静默刷新+后台侧栏；revertedBeforeFail 回填+强刷；agyOnboardingRequired 挂引导区
  const events = [];
  await rootMod.executeMainMessageEditSubmit({
    validationInput: baseCtx,
    historyHead: "head-1",
    submitMessageEdit: async payload => {
      events.push(["submit", payload]);
      return { status: "completed", receiptId: "r-1", clientUserMessageId: "c-1", needsFullSelect: false };
    },
    clearUnread: tid => events.push(["clearUnread", tid]),
    reloadThread: async tid => events.push(["reloadThread", tid]),
    forceSelectThread: async tid => events.push(["forceSelect", tid]),
    loadSidebar: async () => events.push(["loadSidebar"]),
    isStillSameSelection: () => true,
    isStillSameScope: () => true,
    isStillEditingThis: () => true,
    getCurrentDraft: () => ({ text: "", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null }),
    applyRestoredDraft: () => events.push(["restoreDraft"]),
    onStartSubmitting: () => events.push(["start"]),
    onClearEdit: () => events.push(["clearEdit"]),
    onEditError: msg => events.push(["editError", msg]),
    onEditOnboarding: ob => events.push(["onboarding", ob]),
    onNotice: (msg, err) => events.push(["notice", msg, err]),
    onFinishSubmitting: () => events.push(["finish"]),
  });
  assert.ok(
    events.some(([k, v]) => k === "clearUnread" && v === "t-edit"),
    "编辑成功须清除当前会话未读",
  );
  assert.ok(
    events.some(([k, v]) => k === "reloadThread" && v === "t-edit"),
    "needsFullSelect=false 须走静默 reloadThread",
  );
  assert.ok(
    events.some(([k]) => k === "loadSidebar"),
    "编辑成功须后台刷新侧栏",
  );

  const revertEvents = [];
  await rootMod.executeMainMessageEditSubmit({
    validationInput: { ...baseCtx, text: "回退后保底文案" },
    historyHead: "head-1",
    submitMessageEdit: async () => ({
      status: "failed",
      receiptId: "r-2",
      clientUserMessageId: "c-2",
      revertedBeforeFail: true,
      error: "",
    }),
    clearUnread: () => {},
    reloadThread: async () => {},
    forceSelectThread: async tid => revertEvents.push(["forceSelect", tid]),
    loadSidebar: async () => {},
    isStillSameSelection: () => true,
    isStillSameScope: () => true,
    isStillEditingThis: () => true,
    getCurrentDraft: () => ({ text: "", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null }),
    applyRestoredDraft: d => revertEvents.push(["restoreDraft", d.text]),
    onStartSubmitting: () => {},
    onClearEdit: () => revertEvents.push(["clearEdit"]),
    onEditError: msg => revertEvents.push(["editError", msg]),
    onEditOnboarding: () => {},
    onNotice: (msg, err) => revertEvents.push(["notice", msg, err]),
    onFinishSubmitting: () => {},
  });
  assert.deepEqual(revertEvents, [
    ["clearEdit"],
    ["restoreDraft", "回退后保底文案"],
    ["notice", "历史已回退，修改后的消息未发送，可直接重新发送", true],
    ["forceSelect", "t-edit"],
  ]);
});

test("LPK-root-sweep-p0-02 [LP-0082]：WorkspaceRootApp 消费共享 sendShortcut/sessionSendMode 并透传至 ConversationPane 与 submitMessage（受限时静默降级）", async () => {
  // 旧用例来源：ref/scripts/send-preferences.test.mjs:560-760
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.resolveMainSendPreferences, "function", "WorkspaceRootApp 须导出 resolveMainSendPreferences");
  assert.equal(typeof rootMod.buildMainSubmitDraftPayload, "function");

  // 1) scope 匹配时实时生效 Enter + steer，执行中无受限态时 canSteerOnSend=true
  const steerActive = rootMod.resolveMainSendPreferences({
    sharedSettingsSnap: { scope: "scope-1", ready: true, settings: { sendShortcut: "enter", sessionSendMode: "steer" } },
    currentScope: "scope-1",
    capabilities: { sessionSendMode: true },
    backend: "codex",
    thread: { id: "t1", capabilities: { supportsSteering: true } },
    creating: false,
    isRunning: true,
    compacting: false,
    hasPendingRequests: false,
  });
  assert.equal(steerActive.sendShortcut, "enter");
  assert.equal(steerActive.preferredSendMode, "steer");
  assert.equal(steerActive.canSteerOnSend, true);

  // 2) 存在审批/问答等待或压缩时静默降级为 queue（canSteerOnSend=false）
  const restricted = rootMod.resolveMainSendPreferences({
    sharedSettingsSnap: { scope: "scope-1", ready: true, settings: { sendShortcut: "enter", sessionSendMode: "steer" } },
    currentScope: "scope-1",
    capabilities: { sessionSendMode: true },
    backend: "codex",
    thread: { id: "t1", capabilities: { supportsSteering: true } },
    creating: false,
    isRunning: true,
    compacting: false,
    hasPendingRequests: true,
  });
  assert.equal(restricted.sendShortcut, "enter");
  assert.equal(restricted.canSteerOnSend, false, "等待审批/问答期间必须静默降级为排队，不得亮起引导态");
  assert.equal(restricted.effectiveSendMode, "queue");

  // 3) scope 不匹配时回落默认 ctrl_enter + queue
  const mismatched = rootMod.resolveMainSendPreferences({
    sharedSettingsSnap: { scope: "other-scope", ready: true, settings: { sendShortcut: "enter", sessionSendMode: "steer" } },
    currentScope: "scope-1",
    capabilities: { sessionSendMode: true },
    backend: "codex",
    thread: { id: "t1" },
    creating: false,
    isRunning: true,
    compacting: false,
    hasPendingRequests: false,
  });
  assert.equal(mismatched.sendShortcut, "ctrl_enter");
  assert.equal(mismatched.preferredSendMode, "queue");
  assert.equal(mismatched.canSteerOnSend, false);

  // 4) 普通发送透传 sendMode，新建/目标/定时/压缩排队不透传
  const basePayload = {
    text: "测试引导",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
    modelId: "gpt-5",
  };
  const withSteer = rootMod.buildMainSubmitDraftPayload({
    payload: basePayload,
    creating: false,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "steer",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.equal(withSteer.sendMode, "steer", "普通发送且服务端支持 sessionSendMode 须透传 sendMode='steer'");
  const duringCompact = rootMod.buildMainSubmitDraftPayload({
    payload: basePayload,
    creating: false,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "steer",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: true,
  });
  assert.equal(duringCompact.sendMode, undefined, "Codex 压缩排队期不得透传 steer");
  const creatingDraft = rootMod.buildMainSubmitDraftPayload({
    payload: basePayload,
    creating: true,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "steer",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.equal(creatingDraft.sendMode, undefined, "新建会话不得透传 sendMode");

  const shortcutSteerDraft = rootMod.buildMainSubmitDraftPayload({
    payload: { ...basePayload, sendModeOverride: "steer" },
    creating: false,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "queue",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.equal(shortcutSteerDraft.sendMode, "steer", "排队方式下 Ctrl/⌘+Shift+Enter 单次覆盖须透传 sendMode='steer'");
  const shortcutDuringCompact = rootMod.buildMainSubmitDraftPayload({
    payload: { ...basePayload, sendModeOverride: "steer" },
    creating: false,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "queue",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: true,
  });
  assert.equal(shortcutDuringCompact.sendMode, undefined, "Codex 压缩排队期不得被引导快捷键穿透");
  const shortcutDuringQueuedEdit = rootMod.buildMainSubmitDraftPayload({
    payload: { ...basePayload, sendModeOverride: "steer" },
    creating: false,
    activeBackend: "codex",
    capabilities: { sessionSendMode: true },
    preferredSendMode: "queue",
    editingQueued: true,
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.equal(shortcutDuringQueuedEdit.sendMode, "queue", "排队编辑态不得被引导快捷键改写为 steer");
  const shortcutOnLegacyServer = rootMod.buildMainSubmitDraftPayload({
    payload: { ...basePayload, sendModeOverride: "steer" },
    creating: false,
    activeBackend: "codex",
    capabilities: {},
    preferredSendMode: "queue",
    queueInsertBeforeIds: [],
    fastModeEnabled: false,
    compacting: false,
  });
  assert.equal(shortcutOnLegacyServer.sendMode, undefined, "旧版服务端未宣告 sessionSendMode 时不得透传 sendMode");
});

test("LPK-root-sweep-p0-02 [LP-0339]：conversationController 历史合流接入 AGY 冷却期补全、防截断与 passiveStreaming 保护（含子代理隔离）", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/15-streaming-scheduler-worker.case.mjs:3145-3216
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  assert.equal(typeof convMod.mergeHistoryItemsWithLive, "function", "conversationController 须导出 mergeHistoryItemsWithLive");

  const currentCooldownTurn = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余" },
    ],
  };
  const serverCooldownSnapshot = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前段思考+完整补全"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残余分片合并" },
    ],
  };

  // 1) 重连快照更长且本地无更新 -> 补全冷却期 reasoning 与 agentMessage
  const mergedGrew = convMod.mergeHistoryItemsWithLive(currentCooldownTurn, serverCooldownSnapshot, undefined, {
    touchedItemKeys: new Set(["t1:agy-msg-1", "t1:agy-thought-1"]),
  });
  assert.equal(mergedGrew.items[0].content[0], "前段思考+完整补全", "重连快照更长时必须补全冷却期追加的 reasoning");
  assert.equal(mergedGrew.items[1].text, "残余分片合并", "重连快照更长时必须补全冷却期追加的 agentMessage");

  // 2) 本次读取后本地有更新（elevatedItemKeys）-> 不得被旧快照覆盖
  const mergedNewer = convMod.mergeHistoryItemsWithLive(currentCooldownTurn, serverCooldownSnapshot, new Set(["t1:agy-msg-1"]), {
    touchedItemKeys: new Set(["t1:agy-msg-1", "t1:agy-thought-1"]),
  });
  assert.equal(mergedNewer.items[1].text, "残余", "本地在本次读取后有更新（newer）时不得被旧快照覆盖");

  // 3) 服务端快照更短 -> 不得截断本地已完成正文
  const staleShorter = {
    id: "t1",
    status: "completed",
    items: [
      { id: "agy-thought-1", type: "reasoning", status: "completed", content: ["前"] },
      { id: "agy-msg-1", type: "agentMessage", status: "completed", text: "残" },
    ],
  };
  const mergedShorter = convMod.mergeHistoryItemsWithLive(currentCooldownTurn, staleShorter, undefined, {
    touchedItemKeys: new Set(["t1:agy-msg-1", "t1:agy-thought-1"]),
  });
  assert.equal(mergedShorter.items[1].text, "残余", "服务端快照更短时不得截断本地已完成正文");

  // 4) 主视图被动唤醒末轮启用 passiveStreaming 保留未落盘实时项；子代理视图绝不启用
  const liveExtraTurn = {
    id: "t-pass",
    status: "completed",
    items: [
      { id: "m-old", type: "agentMessage", status: "completed", text: "旧内容" },
      { id: "m-live-extra", type: "agentMessage", status: "inProgress", text: "被动续跑实时项" },
    ],
  };
  const snapWithoutExtra = {
    id: "t-pass",
    status: "completed",
    items: [{ id: "m-old", type: "agentMessage", status: "completed", text: "旧内容" }],
  };
  const passiveMain = convMod.mergeHistoryItemsWithLive(liveExtraTurn, snapWithoutExtra, undefined, {
    threadViewKind: "thread",
    passiveActiveTurnId: "t-pass",
    touchedItemKeys: new Set(["t-pass:m-live-extra"]),
  });
  assert.equal(
    passiveMain.items.some(i => i.id === "m-live-extra"),
    true,
    "非子代理被动唤醒末轮必须启用流式防回退保护",
  );

  const passiveSub = convMod.mergeHistoryItemsWithLive(liveExtraTurn, snapWithoutExtra, undefined, {
    threadViewKind: "subagent",
    passiveActiveTurnId: "t-pass",
    touchedItemKeys: new Set(["t-pass:m-live-extra"]),
  });
  assert.equal(
    passiveSub.items.some(i => i.id === "m-live-extra"),
    false,
    "子代理视图不得启用 passiveStreaming 保留旧项",
  );
});

test("LPK-root-sweep-p0-02 [LP-0266]：conversationController.refreshTurnMediaAsset 按轮次刷新并丢弃切会话/重进/授权变化迟到结果，Row 透传 retryOwnerKey", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:2812-2845
  const server = await getQueueSsrServer();
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  assert.equal(typeof rootMod.buildMediaRetryOwnerKey, "function", "WorkspaceRootApp 须导出 buildMediaRetryOwnerKey");
  const keyA = rootMod.buildMediaRetryOwnerKey({ authenticated: true, authEpoch: 1, deviceId: "dev-1", selectionEpoch: 3, threadId: "t-img" });
  const keyB = rootMod.buildMediaRetryOwnerKey({ authenticated: true, authEpoch: 2, deviceId: "dev-1", selectionEpoch: 3, threadId: "t-img" });
  assert.notEqual(keyA, keyB, "授权代次变化须更新 retryOwnerKey");

  // 1) buildMessageRowProps 透传 retryOwnerKey 与 Promise 返回值的 onRetryMedia
  const rowProps = rowMod.buildMessageRowProps({
    props: {
      pane: {
        paneId: "main-pane",
        paneKind: "main",
        threadId: "t-img",
        backend: "codex",
        instanceId: "codex:local",
        bindingEpoch: 3,
        capabilities: { readOnly: false, canSend: true, canApprove: true, canEditMessages: true, canSwitchPermissionMode: true, canUseGoalAndSchedule: true },
      },
      items: [],
      retryOwnerKey: keyA,
      onRetryMedia: async () => ({ url: "/api/images/refreshed" }),
    },
    item: {
      id: "m1",
      turnId: "turn-img",
      role: "user",
      text: "",
      timestamp: 1,
      media: [{ id: "img-1", kind: "image", url: "/api/images/old", source: "src-1" }],
    },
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
  assert.equal(rowProps.retryOwnerKey, keyA, "buildMessageRowProps 须透传 retryOwnerKey");

  // 2) conversationController.refreshTurnMediaAsset 4 种失效路径（切会话、重进、换授权/设备、登出）全部丢弃迟到结果不污染 turns
  const prevSess = useSessionStore.getState();
  try {
    for (const [label, mutateState] of [
      ["切换会话", ({ sessionStore }) => sessionStore.setState({ selectedThreadId: "another-thread" })],
      ["重新进入", ({ ctrl }) => ctrl.bumpBinding()],
      ["授权变化", ({ receiptStore }) => receiptStore.setState({ authEpoch: receiptStore.getState().authEpoch + 1 })],
      ["登出清空设备", ({ sessionStore }) => sessionStore.setState({ deviceId: null, selectedThreadId: null })],
    ]) {
      let resolveReq;
      const { ctrl, liveStore, receiptStore } = await createMinimalMainConvController({
        initialThreadId: "t-img",
        transport: {
          getAuthScope: () => "dev-img",
          requestJson: () =>
            new Promise(resolve => {
              resolveReq = resolve;
            }),
        },
      });
      assert.equal(typeof ctrl.refreshTurnMediaAsset, "function", "conversationController 须提供 refreshTurnMediaAsset");
      useSessionStore.setState({ selectedThreadId: "t-img", deviceId: "dev-img", connected: true, readOnly: false });
      liveStore.getState().ingestThreadMeta("t-img", { id: "t-img", backend: "codex" });
      liveStore.getState().ingestTurnsPatch("t-img", {
        mode: "replace",
        turns: [
          {
            id: "turn-img",
            status: "completed",
            items: [{ id: "m1", type: "userMessage", text: "", remoteImages: [{ source: "src-1", url: "/api/images/old", mime: "image/png" }] }],
          },
        ],
      });
      const before = JSON.stringify(liveStore.getState().byThreadId["t-img"].turns);
      const pending = ctrl.refreshTurnMediaAsset({
        threadId: "t-img",
        turnId: "turn-img",
        itemId: "m1",
        source: "src-1",
      });
      await Promise.resolve();
      mutateState({ ctrl, receiptStore, sessionStore: useSessionStore });
      resolveReq({
        scope: "items",
        threadId: "t-img",
        turnId: "turn-img",
        data: [{ id: "m1", type: "userMessage", remoteImages: [{ source: "src-1", url: "/api/images/new-token", mime: "image/png" }] }],
      });
      const out = await pending;
      assert.equal(out, null, `${label}后迟到图片重读必须返回 null`);
      assert.equal(JSON.stringify(liveStore.getState().byThreadId["t-img"].turns), before, `${label}后绝不得修改 turns`);
      ctrl.dispose();
    }

    // 3) 归属有效时成功刷新目标图片 URL 并仅更新目标条目 remoteImages
    const freshImageUrl = `/api/images/${"a".repeat(32)}`;
    const oldImageUrl = `/api/images/${"0".repeat(32)}`;
    const { ctrl: okCtrl, liveStore: okLive } = await createMinimalMainConvController({
      initialThreadId: "t-img",
      transport: {
        getAuthScope: () => "dev-img",
        requestJson: async (url, body) => {
          assert.equal(url, "/api/read/history");
          assert.equal(body.turnId, "turn-img");
          return {
            scope: "items",
            threadId: "t-img",
            turnId: "turn-img",
            data: [{ id: "m1", type: "userMessage", remoteImages: [{ source: "src-1", url: freshImageUrl, mime: "image/png" }] }],
          };
        },
      },
    });
    useSessionStore.setState({ selectedThreadId: "t-img", deviceId: "dev-img", connected: true, readOnly: false });
    okLive.getState().ingestThreadMeta("t-img", { id: "t-img", backend: "codex" });
    okLive.getState().ingestTurnsPatch("t-img", {
      mode: "replace",
      turns: [
        {
          id: "turn-img",
          status: "completed",
          items: [{ id: "m1", type: "userMessage", text: "正文不变", remoteImages: [{ source: "src-1", url: oldImageUrl, mime: "image/png" }] }],
        },
      ],
    });
    const refreshed = await okCtrl.refreshTurnMediaAsset({ threadId: "t-img", turnId: "turn-img", itemId: "m1", source: "src-1" });
    assert.deepEqual(refreshed, { url: freshImageUrl, mime: "image/png", mediaReadVersion: 1 });
    assert.equal(okLive.getState().byThreadId["t-img"].turns[0].items[0].remoteImages[0].url, freshImageUrl);
    assert.equal(okLive.getState().byThreadId["t-img"].turns[0].items[0].text, "正文不变");
    okCtrl.dispose();
  } finally {
    useSessionStore.setState(prevSess);
  }
});

test("LPK-root-sweep-p0-02 [LP-0303]：WorkspaceRootApp、ConversationPane 与 ConversationMessageRow 透传 probeImplicitFileRefs 与 verifyImplicitFileRefs", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4339-4341
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");

  assert.equal(typeof rootMod.buildImplicitFileRefProps, "function", "WorkspaceRootApp 须导出 buildImplicitFileRefProps");
  const fakeProbe = async () => new Map([["src/app.ts", true]]);
  const fakePeek = () => null;
  const enabledProps = rootMod.buildImplicitFileRefProps({
    workspacePathsExistSupported: true,
    canVerifyPaths: true,
    creating: false,
    selectedThreadId: "t-ref",
    authEpoch: 2,
    scopeKey: "thread:t-ref",
    workspaceCwd: "E:/repo",
    peekPathExists: fakePeek,
    probePaths: fakeProbe,
  });
  assert.equal(enabledProps.verifyImplicitFileRefs, true);
  assert.equal(enabledProps.probeImplicitFileRefs, fakeProbe);
  assert.equal(enabledProps.resolveImplicitFileRef, fakePeek);
  assert.ok(enabledProps.implicitFileRefOwnerKey?.includes("thread:t-ref"));

  const disabledProps = rootMod.buildImplicitFileRefProps({
    workspacePathsExistSupported: false,
    canVerifyPaths: false,
    creating: false,
    selectedThreadId: "t-ref",
    authEpoch: 2,
    scopeKey: "thread:t-ref",
    workspaceCwd: "E:/repo",
    peekPathExists: fakePeek,
    probePaths: fakeProbe,
  });
  assert.equal(disabledProps.verifyImplicitFileRefs, false);

  // buildMessageRowProps 透传给 MessageRowProps，并直达 ConversationPane 渲染的 MarkdownView（输出 pending-file-reference）
  const paneIdentity = {
    paneId: "main-pane",
    paneKind: "main",
    threadId: "t-ref",
    backend: "codex",
    instanceId: "codex:local",
    bindingEpoch: 1,
    capabilities: { readOnly: false, canSend: true, canApprove: true, canEditMessages: true, canSwitchPermissionMode: true, canUseGoalAndSchedule: true },
  };
  const rowProps = rowMod.buildMessageRowProps({
    props: { pane: paneIdentity, items: [], ...enabledProps },
    item: { id: "a1", turnId: "t1", role: "assistant", text: "查看 `src/app.ts` 文件", timestamp: 1 },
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
  const { createMarkdownRenderer } = await server.ssrLoadModule("/src/engines/markdown/markdownRenderer.ts");
  const mdRenderer = createMarkdownRenderer();
  assert.equal(rowProps.verifyImplicitFileRefs, true, "buildMessageRowProps 须透传 verifyImplicitFileRefs");
  assert.equal(rowProps.probeImplicitFileRefs, fakeProbe, "buildMessageRowProps 须透传 probeImplicitFileRefs");
  assert.equal(rowProps.resolveImplicitFileRef, fakePeek, "buildMessageRowProps 须透传 resolveImplicitFileRef");
  assert.equal(rowProps.implicitFileRefOwnerKey, enabledProps.implicitFileRefOwnerKey, "buildMessageRowProps 须透传 implicitFileRefOwnerKey");

  const htmlWithVerify = mdRenderer.markdown("查看 `src/app.ts` 文件", [], {
    verifyImplicitFileRefs: enabledProps.verifyImplicitFileRefs,
    resolveImplicitFileRef: enabledProps.resolveImplicitFileRef,
  });
  assert.equal(htmlWithVerify.includes("pending-file-reference"), true, "启用 verifyImplicitFileRefs 时正文隐式路径须渲染为 pending-file-reference");

  const htmlWithoutVerify = mdRenderer.markdown("查看 `src/app.ts` 文件", [], {
    verifyImplicitFileRefs: disabledProps.verifyImplicitFileRefs,
    resolveImplicitFileRef: disabledProps.resolveImplicitFileRef,
  });
  assert.equal(htmlWithoutVerify.includes("pending-file-reference"), false, "禁用 verifyImplicitFileRefs 时不得输出 pending-file-reference");

  // 确认 ConversationPane 正常渲染接受新透传 props 无报错
  const paneMarkup = renderToStaticMarkup(
    React.createElement(paneMod.ConversationPane, {
      pane: paneIdentity,
      items: [{ id: "a1", turnId: "t1", role: "assistant", text: "查看 `src/app.ts` 文件", timestamp: 1 }],
      ...enabledProps,
    }),
  );
  assert.equal(typeof paneMarkup, "string");
});

test("LPK-root-sweep-p0-02 [LP-0838]：useWorkspaceRuntime 显式传入 hasDeletionConflict，WorkspaceRootApp 删除弹窗前拦截并发冲突", async () => {
  // 旧用例来源：ref/assets/harness/features/sidebar/thread-deletion.js:167-216 & 07-ownership-deletion-send-recovery.case.mjs
  const server = await getQueueSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const rtMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  assert.equal(typeof rtMod.hasWorkspaceThreadDeletionConflict, "function", "useWorkspaceRuntime 须导出 hasWorkspaceThreadDeletionConflict");
  assert.equal(typeof rootMod.beginGuardedThreadDeletionConfirm, "function", "WorkspaceRootApp 须导出 beginGuardedThreadDeletionConfirm");

  const sbStore = createSidebarStore();
  const receiptStore = createReceiptStore();
  const liveStore = createThreadLiveStore();
  const prevSess = useSessionStore.getState();
  try {
    useSessionStore.setState({ selectedThreadId: "t-busy" });
    liveStore.getState().ingestThreadMeta("t-busy", { id: "t-busy", status: { type: "active" } });
    liveStore.getState().ingestThreadMeta("t-idle", { id: "t-idle", status: { type: "idle" } });

    const checkConflict = tid =>
      rtMod.hasWorkspaceThreadDeletionConflict(tid, {
        sidebarStore: sbStore,
        sessionStore: useSessionStore,
        threadLiveStore: liveStore,
        receiptStore,
      });
    assert.equal(checkConflict("t-busy"), true, "正在执行的选中会话必须判定存在删除冲突");
    assert.equal(checkConflict("t-idle"), false, "另一会话运行绝不得误阻空闲会话删除");

    // 待确认回执冲突
    receiptStore.getState().setPending("main", { clientMessageId: "c1", receiptId: "r1", threadId: "t-idle", action: "send", state: "sending" });
    assert.equal(checkConflict("t-idle"), true, "目标会话存在待确认回执时必须阻止删除");
    receiptStore.getState().clearPending("main", "c1");
    assert.equal(checkConflict("t-idle"), false);
  } finally {
    useSessionStore.setState(prevSess);
  }

  // 弹窗前拦截：存在并发冲突/只读/离线/未登录时不登记 confirming 锁、不弹确认框
  let modalOpened = 0;
  for (const [label, override] of [
    ["存在并发冲突", { hasDeletionConflict: () => true }],
    ["会话只读", { readOnly: true }],
    ["后端全断线", { anyBackendConnected: false }],
    ["未登录", { authenticated: false }],
  ]) {
    const ok = rootMod.beginGuardedThreadDeletionConfirm({
      authenticated: true,
      readOnly: false,
      anyBackendConnected: true,
      hasDeletionConflict: () => false,
      sidebarStore: sbStore,
      deviceId: "dev-del",
      thread: { id: "t-del-1", title: "待删会话" },
      openConfirm: () => {
        modalOpened += 1;
      },
      ...override,
    });
    assert.equal(ok, false, `${label}时弹窗前必须直接拦截`);
    assert.equal(sbStore.getState().getThreadDeletion("t-del-1", "dev-del"), null, `${label}拦截后不得残留 confirming 锁`);
  }
  assert.equal(modalOpened, 0);

  // 无冲突时允许登记 confirming 并打开弹窗，且重入被拦截
  const opened = rootMod.beginGuardedThreadDeletionConfirm({
    authenticated: true,
    readOnly: false,
    anyBackendConnected: true,
    hasDeletionConflict: () => false,
    sidebarStore: sbStore,
    deviceId: "dev-del",
    thread: { id: "t-del-1", title: "待删会话" },
    openConfirm: () => {
      modalOpened += 1;
    },
  });
  assert.equal(opened, true);
  assert.equal(modalOpened, 1);
  assert.equal(sbStore.getState().getThreadDeletion("t-del-1", "dev-del")?.state, "confirming");
});

test("[LP-0057][b7] 跨刷新旧待确认 editQueued 回执恢复：启动恢复链将持久化回执恢复至 receipt-registry 与 receiptStore，渲染核对编辑状态横幅并在 404 后人工确认彻底清除", async () => {
  // 旧用例来源：ref/scripts/cross-device-recovery-audit.test.mjs:980-1075 & temp/logic-parity/runtime/LP-0057/build-07.json
  const server = await getQueueSsrServer();
  const rtMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  const approvalMod = await server.ssrLoadModule("/src/workspace/runtime/approvalController.ts");
  const receiptStoreMod = await server.ssrLoadModule("/src/stores/receiptStore.ts");
  const liveStoreMod = await server.ssrLoadModule("/src/stores/threadLiveStore.ts");
  const sessionStoreMod = await server.ssrLoadModule("/src/stores/sessionStore.ts");
  const coreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const registryMod = await server.ssrLoadModule("/src/protocol/conversation/receipt-registry.ts");
  const queueStateMod = await server.ssrLoadModule("/src/protocol/queue/state.ts");

  const realScope = '["0ce8a4d5-98f0-40c1-b470-ec7a4b1c62b3",1797499733630]';
  const deviceId = "0ce8a4d5-98f0-40c1-b470-ec7a4b1c62b3";
  const threadId = "claude-b07-t57";
  const editId = "edit-b07-57";
  const receiptId = "rcpt-edit-queued-57";
  const v1Key = `${receiptStoreMod.PENDING_RECEIPTS_STORAGE_KEY_PREFIX}${realScope}`;

  const storageMap = new Map();
  const fakeStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
    get length() {
      return storageMap.size;
    },
    key: i => [...storageMap.keys()][i] ?? null,
  };
  fakeStorage.setItem(
    v1Key,
    JSON.stringify({
      main: {
        clientMessageId: receiptId,
        receiptId,
        action: "editQueued",
        threadId,
        editId,
        deviceId,
        scope: realScope,
        operationScope: realScope,
        state: "unknown",
        createdAt: 1797664000000,
      },
    }),
  );
  fakeStorage.setItem(
    "elves-pending",
    JSON.stringify([
      {
        id: receiptId,
        action: "editQueued",
        deviceId,
        operationScope: realScope,
        receiptState: "unknown",
        time: 1797664000000,
        payload: { threadId, editId, prompt: "已修改队列文案" },
      },
    ]),
  );

  const prevSession = coreStateMod.session;
  const prevSessState = sessionStoreMod.useSessionStore.getState();
  const receiptStore = receiptStoreMod.createReceiptStore({ storage: fakeStorage, scope: realScope });
  const liveStore = liveStoreMod.createThreadLiveStore();
  liveStore.getState().ingestThreadMeta(threadId, {
    id: threadId,
    backend: "claude",
    capabilities: { queue: true, queueEditRecovery: true },
  });
  coreStateMod.setSession({
    device: { id: deviceId, createdAtMs: 1797499733630 },
    capabilities: { queueEditRecovery: true, claudeSessions: true },
  });
  sessionStoreMod.useSessionStore.setState({ selectedThreadId: threadId, deviceId, connected: true, readOnly: false });

  const queueEditReads = [];
  let confirmCalls = 0;
  let recoveryTicks = 0;
  const approval = approvalMod.createApprovalController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: sessionStoreMod.useSessionStore,
    transport: {
      requestJson: async (path, body) => {
        if (path === "/api/read/queueEdit") {
          queueEditReads.push(body);
          const err = new Error("未找到队列编辑记录");
          err.code = 404;
          throw err;
        }
        return { ok: true };
      },
      randomId: () => "id-57",
      getAuthScope: () => realScope,
      getAuthEpoch: () => 1,
      getDeviceId: () => deviceId,
    },
    queueHooks: {
      getDeviceId: () => deviceId,
      getRecoveryScope: () => realScope,
      getRecoveryGeneration: () => 1,
      getSelectedThreadId: () => threadId,
      isBackendOnline: () => true,
      isThreadReadOnly: () => false,
      supportsQueueEditRecovery: () => true,
      confirmAction: async () => {
        confirmCalls += 1;
        return true;
      },
    },
  });
  const unsub = approval.subscribeQueueEditRecovery(() => {
    recoveryTicks += 1;
  });

  try {
    // 1) 生产启动恢复链必须导出并调用 restoreWorkspacePendingReceipts，将持久化回执恢复至 receiptStore 与 receipt-registry
    assert.equal(typeof rtMod.restoreWorkspacePendingReceipts, "function", "useWorkspaceRuntime 必须导出 restoreWorkspacePendingReceipts");
    const restoredCount = rtMod.restoreWorkspacePendingReceipts({
      scope: realScope,
      deviceId,
      mainThreadId: null,
      receiptStore,
      onQueueEditChanged: () => approval.notifyQueuedEditRecoveryChanged?.(),
    });
    assert.ok(restoredCount >= 1, "冷重载后必须恢复持久化 editQueued 待确认回执");
    assert.ok(recoveryTicks >= 1, "恢复后必须通知 queueEditRecovery 订阅者刷新恢复横幅");
    assert.equal(registryMod.receiptForPayload({ threadId })?.id, receiptId, "receipt-registry 必须装入恢复的 editQueued 回执");

    // 2) 冷重载后 approvalController.getQueuedEditRecoveryState 必须立刻返回恢复状态以渲染「核对编辑状态」横幅
    const beforeCheck = approval.getQueuedEditRecoveryState(threadId);
    assert.ok(beforeCheck, "冷重载后 getQueuedEditRecoveryState 不得返回 null");
    assert.equal(beforeCheck.editId, editId);
    assert.equal(beforeCheck.supported, true);
    assert.equal(beforeCheck.targetOnline, true);

    // 3) 点击「核对编辑状态」触发 /api/read/queueEdit 返回 404 后，必须暴露 notFound/error 供展示「已人工确认」解锁入口
    const checkRes = await approval.checkQueuedMessageEdit(threadId, editId);
    assert.equal(checkRes, null);
    assert.equal(queueEditReads.length, 1);
    assert.deepEqual(queueEditReads[0], { threadId, editId });
    const after404 = approval.getQueuedEditRecoveryState(threadId);
    assert.equal(after404?.notFound, true, "404 核对失败必须标记 notFound=true");
    assert.ok(after404?.error, "404 核对失败必须记录错误信息以开放「已人工确认」按钮");

    // 4) 人工确认解锁后必须同时清除 receipt-registry、receiptStore 与 localStorage（含 elves-pending 防再次刷新复燃）
    const unlocked = await approval.manualUnlockQueuedMessageEdit("main", threadId, editId);
    assert.equal(unlocked, true);
    assert.equal(confirmCalls, 1);
    assert.equal(approval.getQueuedEditRecoveryState(threadId), null, "人工解锁后横幅状态必须清零");
    assert.equal(registryMod.receiptForPayload({ threadId }), null, "人工解锁后必须清除 receipt-registry 中的旧回执");
    assert.equal(fakeStorage.getItem(v1Key), null, "人工解锁后必须清除 v1 持久化待确认回执");
    assert.equal(fakeStorage.getItem("elves-pending"), null, "人工解锁后必须清除旧版 elves-pending 防刷新复燃");
    const rehydrated = receiptStoreMod.createReceiptStore({ storage: fakeStorage, scope: realScope }).getState().hydratePersistedPending(realScope);
    assert.equal(rehydrated, 0, "人工解锁后再次冷重载不得复活已解除的 editQueued 回执");

    // 5) 第二轮回归（LP-0057）：主工作区在有 editQueued 待确认回执时 queueBusy=true，但 QueuedEditRecoveryBanner「已人工确认」不得因此被禁用死锁
    const rootAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
    let recoveryBusyProp = null;
    hasAstNode(rootAst.program, node => {
      if (node.type === "ObjectExpression") {
        const hit = getObjProp(node, "queuedEditRecoveryBusy");
        if (hit) {
          recoveryBusyProp = hit;
          return true;
        }
      }
      return false;
    });
    assert.ok(recoveryBusyProp, "WorkspaceRootApp 必须向 ConversationPane 单独透传排除 hasActivePendingReceipt 的 queuedEditRecoveryBusy");
    assert.equal(
      hasAstNode(recoveryBusyProp.value, inner => inner.type === "Identifier" && inner.name === "hasActivePendingReceipt"),
      false,
      "queuedEditRecoveryBusy 计算式不得包含 hasActivePendingReceipt",
    );
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");
    const server = await getQueueSsrServer();
    const queueMod = await server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx");
    const bannerHtml = renderToStaticMarkup(
      React.createElement(queueMod.QueueSection, {
        items: [],
        threadId,
        backend: "claude",
        busy: true,
        queuedEditRecoveryBusy: false,
        readOnly: false,
        recovery: {
          editId,
          supported: true,
          loading: false,
          notFound: true,
          error: "未找到队列编辑记录",
          result: null,
          targetOnline: true,
          draftText: "已修改队列文案",
        },
        onManualUnlockQueuedEdit: () => {},
      }),
    );
    const manualBtnMatch = bannerHtml.match(/<button[^>]*aria-label="确认会话和队列状态后解除待确认队列编辑锁定"[^>]*>/);
    assert.ok(manualBtnMatch, "必须渲染「已人工确认」按钮");
    assert.equal(/disabled=""/.test(manualBtnMatch[0]), false, "仅有待确认 editQueued 回执时「已人工确认」按钮不得禁用死锁");
  } finally {
    unsub();
    approval.dispose();
    const cur = registryMod.receiptById(receiptId);
    if (cur) registryMod.removeReceipt(cur);
    queueStateMod.queuedEditChecks.delete(editId);
    sessionStoreMod.useSessionStore.setState(prevSessState);
    coreStateMod.setSession(prevSession);
  }
});

test("Claude 引导受理回归：排队行立即隐藏、快照恢复（含纯图/禁空行/禁压缩）、虚拟轮次保活、去重、重排排除 accepted、编辑复ID 与主/侧/AGY/Codex 隔离", async () => {
  const vp = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const sentDisplay = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const { createReceiptStore, sideReceiptOwnerKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const prevSession = coreState.session;
  coreState.setSession({ device: { id: "dev-claude-guide" } });

  try {
    const receiptStore = createReceiptStore();
    const threadId = "claude-guide-t1";
    const sideOwner = sideReceiptOwnerKey(threadId);
    const runningTurn = {
      id: "claude-turn-1",
      status: "inProgress",
      _nativeUserId: "u1",
      items: [
        { id: "u1", type: "userMessage", clientId: "web-first", content: [{ type: "text", text: "检查编译状态" }] },
        { id: "r1", type: "reasoning", summary: [], content: [], status: "inProgress" },
        { id: "c1", type: "commandExecution", command: "sleep 50", status: "inProgress" },
      ],
    };
    const acceptedTextRow = {
      id: "m-acc-1",
      clientUserMessageId: "cid-acc-1",
      text: "补充说明",
      content: [{ type: "text", text: "补充说明" }],
      remoteQueueSource: "native",
      remoteDeliveryState: "accepted",
      canSendNow: false,
      submission: { status: "accepted" },
    };
    const acceptedPureImageRow = {
      id: "m-acc-img",
      clientUserMessageId: "cid-acc-img",
      text: "",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
      remoteQueueSource: "native",
      remoteDeliveryState: "accepted",
      canSendNow: false,
      submission: { status: "accepted" },
    };
    const acceptedEmptyRow = {
      id: "m-acc-empty",
      clientUserMessageId: "cid-acc-empty",
      text: "",
      content: [],
      remoteDeliveryState: "accepted",
      canSendNow: false,
    };
    const acceptedCompactRow = {
      id: "m-acc-compact",
      clientUserMessageId: "cid-acc-compact",
      action: "compact",
      text: "压缩上下文",
      remoteDeliveryState: "accepted",
      canSendNow: false,
    };
    const queuedRow = { id: "m-q-1", clientUserMessageId: "cid-q-1", text: "普通排队消息", remoteDeliveryState: "queued" };
    const pausedRow = { id: "m-q-2", clientUserMessageId: "cid-q-2", text: "暂停消息", manualPaused: true };
    const unknownRow = { id: "m-q-3", clientUserMessageId: "cid-q-3", text: "待确认消息", submission: { status: "outcome-unknown" } };
    const allRows = [acceptedTextRow, acceptedPureImageRow, acceptedEmptyRow, acceptedCompactRow, queuedRow, pausedRow, unknownRow];

    // 1) 无已确认记录时，projectQueuedMessages 保持原契约不隐藏 accepted 行
    assert.deepEqual(
      vp.projectQueuedMessages([acceptedTextRow, queuedRow], { threadId }).map(r => r.id),
      ["m-acc-1", "m-q-1"],
      "无已确认记录时不得隐藏 accepted 行",
    );

    // 2) 刷新或另一端打开：recordAcceptedQueueMessages 幂等登记有内容的非 compact accepted 行（含纯图片），忽略其余状态
    const changedFirst = receiptStore.getState().recordAcceptedQueueMessages("main", threadId, allRows, 1);
    assert.equal(changedFirst, true, "首次登记快照中的 accepted 行应返回 true");
    const changedSecond = receiptStore.getState().recordAcceptedQueueMessages("main", threadId, allRows, 1);
    assert.equal(changedSecond, false, "重复登记相同快照必须幂等返回 false");
    const mainConfirmed = receiptStore.getState().owners.main?.confirmedMessages ?? [];
    assert.deepEqual(
      mainConfirmed.map(r => r.clientMessageId),
      ["cid-acc-1", "cid-acc-img"],
      "只登记有可展示内容的非 compact accepted 行，跳过空行、compact、queued、paused、unknown",
    );
    assert.equal(mainConfirmed[1].item?.remoteImages?.[0]?.url, "data:image/png;base64,iVBORw0KGgo=", "纯 base64 图片 accepted 行须生成可预览图地址");

    // 3) 主/侧按 ownerKey 隔离：只登记 main 时 side 不受影响，side 独立登记后各自生效
    assert.equal(
      vp.projectQueuedMessages([acceptedTextRow], { threadId, confirmedMessages: receiptStore.getState().owners[sideOwner]?.confirmedMessages }).length,
      1,
      "主会话登记不得串改侧边会话已确认池",
    );
    assert.equal(receiptStore.getState().recordAcceptedQueueMessages(sideOwner, threadId, [acceptedTextRow, queuedRow], 1), true);
    assert.deepEqual(
      vp
        .projectQueuedMessages([acceptedTextRow, queuedRow], {
          threadId,
          confirmedMessages: receiptStore.getState().owners[sideOwner]?.confirmedMessages,
        })
        .map(r => r.id),
      ["m-q-1"],
      "侧边会话登记后应立即隐藏 accepted 行并保留 queued 行",
    );

    // 4) 主会话排队区隐藏已确认的 accepted 行；空 accepted、compact、queued、paused、unknown 均保留
    assert.deepEqual(
      vp.projectQueuedMessages(allRows, { threadId, confirmedMessages: mainConfirmed }).map(r => r.id),
      ["m-acc-empty", "m-acc-compact", "m-q-1", "m-q-2", "m-q-3"],
      "已登记正文的 accepted 行立即隐藏，空行/compact 与未受理行保持可见",
    );

    // 5) 正文投影：虚拟轮次追加在底部展示两条引导消息（含纯图缩略图），且上一轮运行态不被误判为已结束
    const projectedBeforeAbsorb = vp.projectTurnsToTranscript([runningTurn], {
      backend: "claude",
      threadId,
      threadRunning: true,
      nowMs: 1000,
      confirmedMessages: mainConfirmed,
    });
    const activityBefore = projectedBeforeAbsorb.find(i => i.role === "activity");
    assert.equal(activityBefore?.activityRunning, true, "虚拟确认轮次不得把正在执行的上一轮误判为 running=false");
    const textGuideBubblesBefore = projectedBeforeAbsorb.filter(i => i.role === "user" && i.text === "补充说明");
    assert.equal(textGuideBubblesBefore.length, 1, "吸收前正文应展示 1 条引导文本消息");
    const imgGuideBubble = projectedBeforeAbsorb.find(i => i.role === "user" && i.clientId === "cid-acc-img");
    assert.equal(imgGuideBubble?.media?.[0]?.url, "data:image/png;base64,iVBORw0KGgo=", "纯图片引导在正文应渲染缩略图而非空气泡");

    // 6) CLI 吸收后原生 userMessage 到达：正文接替去重，始终只有 1 条
    const absorbedTurn = {
      ...runningTurn,
      items: [...runningTurn.items, { id: "native-guide-1", type: "userMessage", clientId: "cid-acc-1", content: [{ type: "text", text: "补充说明" }] }],
    };
    const projectedAfterAbsorb = vp.projectTurnsToTranscript([absorbedTurn], {
      backend: "claude",
      threadId,
      threadRunning: true,
      nowMs: 2000,
      confirmedMessages: mainConfirmed,
    });
    assert.equal(projectedAfterAbsorb.filter(i => i.role === "user" && i.text === "补充说明").length, 1, "原生引导消息到达后正文应精确去重为 1 条");

    // 7) 排队消息带图片/文件/引用/技能，且编辑沿用原 ID 后点击引导：保留当前编辑后的完整内容 + 隐藏 accepted 后剩余排队可正常重排
    const reorderBodies = [];
    const richEditMsg = {
      id: "m-edit-1",
      clientUserMessageId: "cid-edit-1",
      prompt: "改后的新引导",
      context: {
        imageAttachments: [{ name: "shot.png", dataUrl: "data:image/png;base64,AAAA" }],
        fileAttachments: [{ kind: "file", name: "a.ts", path: "src/a.ts" }],
        skills: [{ name: "fai-ops", path: "/skills/fai-ops/SKILL.md" }],
        quotes: [{ id: "q1", kind: "message", text: "引用片段", placement: "top" }],
      },
    };
    const fx = await createQueueApprovalFixture({
      queuedMessages: [
        {
          id: "m-acc-1",
          clientUserMessageId: "cid-acc-1",
          text: "已受理旧行",
          remoteDeliveryState: "accepted",
          canSendNow: false,
        },
        richEditMsg,
        { id: "m-stay-2", clientUserMessageId: "cid-stay-2", prompt: "排在后面的消息" },
      ],
      requestJson: async (reqPath, body) => {
        if (reqPath === "/api/action/reorderQueued") {
          reorderBodies.push(body);
          return {
            state: "completed",
            result: {
              ok: true,
              queueEpoch: "ep-1",
              queueRevision: 2,
              queuedMessages: [
                { id: "m-acc-1", clientUserMessageId: "cid-acc-1", text: "已受理旧行", remoteDeliveryState: "accepted" },
                { id: "m-stay-2", clientUserMessageId: "cid-stay-2", prompt: "排在后面的消息" },
                richEditMsg,
              ],
            },
          };
        }
        if (reqPath === "/api/action/steerQueued") {
          return {
            state: "completed",
            result: {
              ok: true,
              threadId: "t-q",
              messageId: body.messageId,
              clientUserMessageId: body.messageId === "m-agy-1" ? "cid-agy-1" : "cid-edit-1",
              deliveryState: "accepted",
              queueEpoch: "ep-1",
              queueRevision: body.messageId === "m-agy-1" ? 5 : 3,
              pendingSteering: body.messageId === "m-agy-1" ? true : undefined,
              queuedMessages: [
                {
                  id: "m-edit-1",
                  clientUserMessageId: "cid-edit-1",
                  text: "改后的新引导",
                  remoteDeliveryState: "accepted",
                  canSendNow: false,
                },
                { id: "m-stay-2", clientUserMessageId: "cid-stay-2", prompt: "排在后面的消息" },
              ],
            },
          };
        }
        return { state: "completed", result: { ok: true } };
      },
    });
    try {
      // 存在隐藏的 accepted 行时，只传其余待发项 ID 进行拖动排序必须成功，不被本地基线误拒
      const reorderOutcome = await fx.approval.reorderQueuedMessages("main", "t-q", ["m-edit-1", "m-stay-2"], ["m-stay-2", "m-edit-1"]);
      assert.equal(reorderOutcome.status, "completed", "存在已隐藏 accepted 行时重排剩余待发项必须成功");
      assert.deepEqual(reorderBodies[0], {
        threadId: "t-q",
        expectedMessageIds: ["m-edit-1", "m-stay-2"],
        messageIds: ["m-stay-2", "m-edit-1"],
      });

      // 模拟编辑前曾缓存旧内容但沿用同一 clientUserMessageId
      sentDisplay.clearSentMessageDisplays("t-q");
      sentDisplay.rememberSendDisplay({ threadId: "t-q", clientUserMessageId: "cid-edit-1", prompt: "改之前的旧文字" });
      const steerOutcome = await fx.approval.steerQueuedMessage("main", "t-q", "m-edit-1");
      assert.equal(steerOutcome.status, "completed");
      const confirmed = fx.receiptStore.getState().owners.main?.confirmedMessages?.find(r => r.clientMessageId === "cid-edit-1");
      assert.equal(confirmed?.text, "改后的新引导", "编辑后沿用原 ID 的引导必须展示改后的文字");
      assert.equal(confirmed?.item?.remoteImages?.[0]?.url, "data:image/png;base64,AAAA", "本端引导须在正文保留图片附件");
      assert.equal(
        confirmed?.item?.content?.some(p => p.type === "mention" && p.path === "src/a.ts"),
        true,
        "本端引导须保留文件附件节点",
      );
      assert.equal(
        confirmed?.item?.content?.some(p => p.type === "skill" && p.name === "fai-ops"),
        true,
        "本端引导须保留技能节点",
      );
      assert.equal(confirmed?.item?.quotedReferences?.length, 1, "本端引导须保留引用片段");

      // 受理后的排队行在 projectQueuedMessages 中被立即隐藏，仅剩 m-stay-2
      const liveAfterSteer = fx.liveStore.getState().byThreadId["t-q"]?.queue.messages ?? [];
      assert.deepEqual(
        vp
          .projectQueuedMessages(liveAfterSteer, { threadId: "t-q", confirmedMessages: fx.receiptStore.getState().owners.main?.confirmedMessages })
          .map(r => r.id),
        ["m-stay-2"],
        "引导受理后队列快照里的 accepted 行应立即隐藏，其余排队项不受影响",
      );

      // 8) Antigravity pendingSteering 透传不变 & Codex 普通队列行为不变
      fx.liveStore.getState().ingestQueueSnapshot("t-q", {
        queuedMessages: [{ id: "m-agy-1", clientUserMessageId: "cid-agy-1", prompt: "AGY 运行中引导" }],
        queueEpoch: "ep-1",
        queueRevision: 4,
        authoritative: true,
      });
      const agySteer = await fx.approval.steerQueuedMessage("main", "t-q", "m-agy-1");
      assert.equal(agySteer.status, "completed");
      const agyConfirmed = fx.receiptStore.getState().owners.main?.confirmedMessages?.find(r => r.clientMessageId === "cid-agy-1");
      assert.equal(agyConfirmed?.item?.pendingSteering, true, "Antigravity pendingSteering 标记必须透传不变");
    } finally {
      sentDisplay.clearSentMessageDisplays("t-q");
      fx.cleanup();
    }
  } finally {
    coreState.setSession(prevSession);
  }
});

test("UI-046（阶段 3.8-4）：Codex 跨轮滑出不吞顶部旧轮、单轮 >40 步本地完整前缀不被残缺页尾插覆盖、驱逐返回与 jumpToTurn 回尾零沉底", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { confirmedInputItem } = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const { createReceiptStore, createSidebarStore, createThreadLiveStore, useSessionStore } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/index.ts",
  );
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevCoreSession = coreState.session;
  const prevSessionState = useSessionStore.getState();
  coreState.setSession({ device: { id: "dev-ui046" } });
  useSessionStore.setState({ connected: true, readOnly: false, deviceId: "dev-ui046" });

  const buildLongTurn1Items = () => {
    const items = [
      { id: "u-init", type: "userMessage", content: [{ type: "text", text: "首轮提问" }] },
      { id: "c-01", type: "commandExecution", status: "completed", command: "echo pre-1" },
      { id: "u-s1", type: "userMessage", clientId: "cid-s1", content: [{ type: "text", text: "【引导甲】" }] },
      { id: "c-02", type: "commandExecution", status: "completed", command: "echo mid-1" },
      { id: "u-s2", type: "userMessage", clientId: "cid-s2", content: [{ type: "text", text: "【引导乙】" }] },
    ];
    for (let i = 1; i <= 42; i += 1) {
      items.push({ id: `c-tail-${String(i).padStart(2, "0")}`, type: "commandExecution", status: "completed", command: `echo step-${i}` });
    }
    items.push({ id: "a-final-1", type: "agentMessage", status: "completed", phase: "final_answer", text: "【首轮终答】" });
    return items;
  };
  const makePartialTurn1 = fullItems => ({
    id: "turn-1",
    turnSeq: 1,
    status: "completed",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "cur-mid",
    items: [{ ...fullItems[0], remoteHistoryContext: true }, ...fullItems.slice(-40)],
  });
  const makeSimpleTurn = seq => ({
    id: `turn-${seq}`,
    turnSeq: seq,
    status: "completed",
    items: [
      { id: `u-${seq}`, type: "userMessage", content: [{ type: "text", text: `第 ${seq} 轮提问` }] },
      { id: `a-${seq}`, type: "agentMessage", status: "completed", phase: "final_answer", text: `第 ${seq} 轮终答` },
    ],
  });
  const recordSteer = (receiptStore, tid, cid, prompt, turnId = "turn-1") => {
    const item = confirmedInputItem({ threadId: tid, clientUserMessageId: cid, prompt, pendingSteering: true });
    receiptStore.getState().recordConfirmedMessage("main", {
      clientMessageId: cid,
      threadId: tid,
      turnId,
      status: "confirmed",
      text: prompt,
      pendingSteering: true,
      item,
    });
  };

  try {
    const tid = "codex-ui046-ctrl";
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const sidebarStore = createSidebarStore();
    const fullItems = buildLongTurn1Items();
    const fullTurn1 = { id: "turn-1", turnSeq: 1, status: "completed", itemsComplete: true, items: fullItems };
    const partialTurn1 = makePartialTurn1(fullItems);
    let historyResp = null;
    let aroundResp = null;

    const ctrl = createConversationController({
      paneKind: "main",
      initialThreadId: tid,
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore: useSessionStore,
      sidebarStore,
      transport: {
        requestJson: async reqPath => {
          if (reqPath === "/api/read/thread") return { thread: { id: tid, backend: "codex", status: { type: "idle" } } };
          if (reqPath === "/api/read/history") return historyResp;
          if (reqPath === "/api/read/turnsAround") return aroundResp;
          return { ok: true };
        },
        getAuthScope: () => "scope-ui046",
        getAuthEpoch: () => receiptStore.getState().authEpoch,
        getDeviceId: () => "dev-ui046",
      },
    });

    try {
      // 1) 单轮 >40 步本地持有完整前缀（含未提前 acknowledge 的引导记录）：残缺尾页重读必须保留前缀原位，绝不在 final_answer 下方尾插
      liveStore.getState().ingestThreadMeta(tid, { id: tid, backend: "codex", status: { type: "idle" } });
      liveStore.getState().ingestTurnsPatch(tid, { mode: "replace", turns: [fullTurn1], updatedAt: 100 });
      recordSteer(receiptStore, tid, "cid-s1", "【引导甲】");
      recordSteer(receiptStore, tid, "cid-s2", "【引导乙】");
      historyResp = { ok: true, threadId: tid, data: [partialTurn1], nextCursor: null, totalTurns: 1 };
      await ctrl.reloadThread(tid);
      const turn1AfterPartial = liveStore.getState().byThreadId[tid].turns[0];
      assert.equal(turn1AfterPartial.items.at(-1)?.id, "a-final-1", "保留完整前缀后末条仍必须是【首轮终答】，不得尾插引导");
      const s1Idx = turn1AfterPartial.items.findIndex(it => it.clientId === "cid-s1");
      const s2Idx = turn1AfterPartial.items.findIndex(it => it.clientId === "cid-s2");
      const finalIdx = turn1AfterPartial.items.findIndex(it => it.id === "a-final-1");
      assert.ok(s1Idx > 0 && s2Idx > s1Idx && s2Idx < finalIdx, `两条引导必须留在首轮中间原位（s1=${s1Idx}, s2=${s2Idx}, final=${finalIdx}）`);

      // 2) 跨 3 轮滑出窗口：本地已有 [turn-1..turn-4]，服务端返回最新 3 轮 [turn-4, turn-3, turn-2] + nextCursor
      const t2 = makeSimpleTurn(2);
      const t3 = makeSimpleTurn(3);
      const t4 = makeSimpleTurn(4);
      liveStore.getState().ingestTurnsPatch(tid, { mode: "replace", turns: [turn1AfterPartial, t2, t3, t4], updatedAt: 200 });
      historyResp = { ok: true, threadId: tid, data: [t4, t3, t2], nextCursor: "cur-before-t2", totalTurns: 4 };
      await ctrl.reloadThread(tid);
      const turnsAfterSlide = liveStore.getState().byThreadId[tid].turns;
      assert.deepEqual(
        turnsAfterSlide.map(t => t.id),
        ["turn-1", "turn-2", "turn-3", "turn-4"],
        "跨 3 轮滑出窗口后必须完整保留顶部已加载 turn-1，绝不把 turn-1 引导沉底并吞掉顶部轮次",
      );

      // 3) 切走驱逐保活（无 prevTurn 冷加载）回到 itemsComplete=false 单轮：已接替引导零沉底，新确认在途输入仍保桥接
      receiptStore.getState().settleConfirmedMessages("main", tid);
      liveStore.getState().removeThread(tid);
      assert.equal(liveStore.getState().byThreadId[tid], undefined);
      receiptStore.getState().recordConfirmedMessage("main", {
        clientMessageId: "cid-new-live",
        threadId: tid,
        turnId: "turn-1",
        status: "confirmed",
        text: "未见原生的新确认输入",
        item: {
          id: "remote-confirmed-input:cid-new-live",
          type: "userMessage",
          clientId: "cid-new-live",
          remotePendingInput: true,
          remoteConfirmedInput: true,
          content: [{ type: "text", text: "未见原生的新确认输入" }],
        },
      });
      historyResp = { ok: true, threadId: tid, data: [partialTurn1], nextCursor: null, totalTurns: 1 };
      await ctrl.selectAndLoadThread(tid);
      const coldItems = liveStore.getState().byThreadId[tid].turns[0].items;
      assert.equal(
        coldItems.some(it => it.clientId === "cid-s1" || it.clientId === "cid-s2"),
        false,
        "冷加载残缺单轮不得沉底已接替引导",
      );
      assert.equal(
        coldItems.some(it => it.clientId === "cid-new-live"),
        true,
        "冷加载残缺单轮仍须保留未见原生接替的在途新确认输入",
      );
      receiptStore.getState().removeConfirmedMessages("main", ["cid-new-live"]);

      // 4a) Codex jumpToTurn 回 live_tail：补传 threadId & hasOlder，turn-1 引导不沉底到 turn-4 下方
      aroundResp = {
        turns: [t2, t3, t4],
        anchorTurnId: "turn-4",
        anchorTurnSeq: 4,
        olderCursor: "cur-before-t2",
        hasOlder: true,
        hasNewer: false,
        totalTurns: 4,
      };
      const codexJump = await ctrl.jumpToTurn(tid, { turnId: "turn-4" });
      assert.equal(codexJump.ok, true);
      assert.equal(codexJump.mode, "live_tail");
      assert.deepEqual(
        liveStore.getState().byThreadId[tid].turns.map(t => t.id),
        ["turn-2", "turn-3", "turn-4"],
        "Codex jumpToTurn 回 live_tail 时必须传 hasOlder=true，不得把已滑出 turn-1 引导沉底",
      );

      // 4b) Claude/AGY 权威 order 下 jumpToTurn 回 live_tail：补传 knownTurnIds，即便 nativeTurnTerminal 未置真也不沉底
      const cidThread = "claude-ui046-jump";
      const claudeCtrl = createConversationController({
        paneKind: "main",
        initialThreadId: cidThread,
        threadLiveStore: liveStore,
        receiptStore,
        sessionStore: useSessionStore,
        sidebarStore,
        transport: {
          requestJson: async reqPath => (reqPath === "/api/read/turnsAround" ? aroundResp : { ok: true }),
          getAuthScope: () => "scope-ui046",
          getAuthEpoch: () => receiptStore.getState().authEpoch,
          getDeviceId: () => "dev-ui046",
        },
      });
      try {
        liveStore.getState().ingestThreadMeta(cidThread, { id: cidThread, backend: "claude", status: { type: "idle" } });
        liveStore.getState().ingestTurnsPatch(cidThread, {
          mode: "replace",
          turns: [makeSimpleTurn(1)],
          order: ["turn-1", "turn-2", "turn-3", "turn-4"],
          hasOlder: false,
          updatedAt: 300,
        });
        receiptStore.getState().recordConfirmedMessage("main", {
          clientMessageId: "cid-cl-1",
          threadId: cidThread,
          turnId: "turn-1",
          status: "confirmed",
          text: "Claude 旧轮已接替引导",
          nativeMatched: true,
          item: {
            id: "u-cl-1",
            type: "userMessage",
            clientId: "cid-cl-1",
            remotePendingInput: false,
            remoteConfirmedInput: true,
            content: [{ type: "text", text: "Claude 旧轮已接替引导" }],
          },
        });
        aroundResp = {
          turns: [t2, t3, t4],
          anchorTurnId: "turn-4",
          anchorTurnSeq: 4,
          olderCursor: "2",
          hasOlder: true,
          hasNewer: false,
          totalTurns: 4,
        };
        const claudeJump = await claudeCtrl.jumpToTurn(cidThread, { turnId: "turn-4" });
        assert.equal(claudeJump.ok, true);
        assert.equal(claudeJump.mode, "live_tail");
        assert.deepEqual(
          liveStore.getState().byThreadId[cidThread].turns.map(t => t.id),
          ["turn-2", "turn-3", "turn-4"],
          "Claude/AGY jumpToTurn 回 live_tail 必须传 knownTurnIds，不得把已滑出 turn-1 引导沉底",
        );
      } finally {
        claudeCtrl.dispose();
      }

      // 回归反证（Helium R1）：Codex 执行中合成占位轮（itemsPageComplete: false）不得因 isPartialTurnSummary 误吞本地已有首问 u-0
      const r1Thread = "codex-ui046-r1-placeholder";
      const r1Ctrl = createConversationController({
        paneKind: "main",
        initialThreadId: r1Thread,
        threadLiveStore: liveStore,
        receiptStore,
        sessionStore: useSessionStore,
        sidebarStore,
        transport: {
          requestJson: async reqPath => {
            if (reqPath === "/api/read/thread") return { thread: { id: r1Thread, backend: "codex", status: { type: "active" } } };
            if (reqPath === "/api/read/history") {
              return {
                ok: true,
                threadId: r1Thread,
                data: [
                  {
                    id: "turn-r1",
                    status: "inProgress",
                    itemsView: "summary",
                    itemsComplete: false,
                    itemsPageComplete: false,
                    items: [
                      {
                        id: "pending-s1",
                        type: "userMessage",
                        clientId: "cid-r1-s1",
                        pendingSteering: true,
                        content: [{ type: "text", text: "待生效引导" }],
                      },
                    ],
                  },
                ],
                nextCursor: null,
                totalTurns: 1,
              };
            }
            return { ok: true };
          },
          getAuthScope: () => "scope-ui046",
          getAuthEpoch: () => receiptStore.getState().authEpoch,
          getDeviceId: () => "dev-ui046",
        },
      });
      try {
        liveStore.getState().ingestThreadMeta(r1Thread, { id: r1Thread, backend: "codex", status: { type: "active" } });
        const initPromptItem = {
          id: "u-r1-0",
          type: "userMessage",
          clientId: "cid-r1-u0",
          remoteConfirmedInput: true,
          remotePendingInput: false,
          content: [{ type: "text", text: "原始首问不能被占位轮吞掉" }],
        };
        liveStore.getState().ingestTurnsPatch(r1Thread, {
          mode: "replace",
          turns: [{ id: "turn-r1", status: "inProgress", items: [initPromptItem] }],
          hasOlder: false,
          updatedAt: 400,
        });
        receiptStore.getState().recordConfirmedMessage("main", {
          clientMessageId: "cid-r1-u0",
          threadId: r1Thread,
          turnId: "turn-r1",
          status: "confirmed",
          text: "原始首问不能被占位轮吞掉",
          nativeMatched: true,
          item: initPromptItem,
        });
        await r1Ctrl.reloadThread(r1Thread);
        const r1Items = liveStore.getState().byThreadId[r1Thread]?.turns?.[0]?.items ?? [];
        assert.equal(
          r1Items.some(it => it.id === "u-r1-0" || it.clientId === "cid-r1-u0"),
          true,
          "Helium R1：Codex itemsPageComplete:false 合成占位轮绝不得吞掉当前轮已确认原始首问",
        );
        assert.equal(
          r1Items.some(it => it.id === "pending-s1"),
          true,
          "Helium R1：待生效引导仍须保留在当前轮末尾",
        );

        // 返工复验 Helium R-1：reconcileOwnerTurns 补回的 !preReconcileTurnIds 轮次须复用 mergeHistoryPageTurnsWithLive 保留 plan 与 diff
        const r1bThread = "codex-ui046-reconcile-plan-diff";
        const prevPlan = [{ step: "核对分页边界", status: "in_progress" }];
        const prevTurnWithPlanDiff = {
          id: "turn-r1b-2",
          turnSeq: 2,
          status: "completed",
          plan: prevPlan,
          diff: "diff --git a/a.ts b/a.ts\n+keep",
          items: [
            {
              id: "remote-confirmed-input:cid-r1b-u2",
              type: "userMessage",
              clientId: "cid-r1b-u2",
              remotePendingInput: true,
              remoteConfirmedInput: true,
              content: [{ type: "text", text: "未落盘确认输入" }],
            },
          ],
        };
        const r1bTransport = {
          requestJson: async (apiPath, body) => {
            if (apiPath === "/api/read/thread") return { thread: { id: r1bThread, backend: "codex", status: { type: "idle" } } };
            if (apiPath === "/api/read/history") {
              liveStore.getState().putLiveSnapshot(r1bThread, { turns: [prevTurnWithPlanDiff], syncState: "stale" }, { touchFields: ["turn-r1b-2:diff"] });
              return {
                ok: true,
                threadId: r1bThread,
                data: [
                  {
                    id: "turn-r1b-1",
                    turnSeq: 1,
                    status: "completed",
                    items: [{ id: "u-r1b-1", type: "userMessage", content: [{ type: "text", text: "旧轮" }] }],
                  },
                ],
                order: ["turn-r1b-1", "turn-r1b-2"],
                nextCursor: null,
                totalTurns: 2,
              };
            }
            return { ok: true, body };
          },
          randomId: () => "req-r1b",
          getAuthScope: () => "dev-ui046",
        };
        const r1bCtrl = createConversationController({
          transport: r1bTransport,
          sessionStore: useSessionStore,
          sidebarStore,
          threadLiveStore: liveStore,
          receiptStore,
          paneKind: "main",
          initialThreadId: r1bThread,
        });
        try {
          liveStore.getState().putLiveSnapshot(r1bThread, {
            thread: { id: r1bThread, backend: "codex", status: { type: "idle" } },
            turns: [prevTurnWithPlanDiff],
            order: ["turn-r1b-2"],
            syncState: "stale",
            hasOlder: false,
            updatedAt: 500,
          });
          receiptStore.getState().recordConfirmedMessage("main", {
            clientMessageId: "cid-r1b-u2",
            threadId: r1bThread,
            turnId: "turn-r1b-2",
            status: "confirmed",
            text: "未落盘确认输入",
            item: prevTurnWithPlanDiff.items[0],
          });
          await r1bCtrl.reloadThread(r1bThread);
          const restoredTurn2 = (liveStore.getState().byThreadId[r1bThread]?.turns ?? []).find(t => t.id === "turn-r1b-2");
          assert.ok(restoredTurn2, "Helium R-1 前置：reconcileOwnerTurns 应补回未落盘 turn-r1b-2");
          assert.deepEqual(restoredTurn2.plan, prevPlan, "Helium R-1：补回轮次必须经 mergeHistoryPageTurnsWithLive 保留 prevTurn.plan");
          assert.equal(restoredTurn2.diff, prevTurnWithPlanDiff.diff, "Helium R-1：补回轮次必须保留 prevTurn.diff");
        } finally {
          r1bCtrl.dispose();
        }

        // MUST-R2-2 / Neon P1 / Carbon #4 / Neon P1-R3：AGY 父轮拆出 turn-1-steer-turn-1 的双向与两阶段补回场景均不得在父轮残留已迁走 plan 与工具项
        const migratedPlan = [{ step: "拆分子轮已接管计划", status: "in_progress" }];
        const migratedTool = { id: "tool-r2-migrated", type: "commandExecution", status: "completed", command: "echo ok" };
        const parentPrevTurn = {
          id: "turn-1",
          turnSeq: 1,
          status: "completed",
          plan: migratedPlan,
          items: [
            {
              id: "remote-confirmed-input:cid-r2-parent-u1",
              type: "userMessage",
              clientId: "cid-r2-parent-u1",
              remotePendingInput: true,
              remoteConfirmedInput: true,
              content: [{ type: "text", text: "AGY 父轮首问" }],
            },
            migratedTool,
          ],
        };
        const runAgySplitCase = async (tid, initSnap, onHistory, beforeReload) => {
          const splitCtrl = createConversationController({
            transport: {
              requestJson: async (apiPath, body) => {
                if (apiPath === "/api/read/thread") return { thread: { id: tid, backend: "antigravity", status: { type: "idle" } } };
                if (apiPath === "/api/read/history") return onHistory();
                return { ok: true, body };
              },
              randomId: () => `req-${tid}`,
              getAuthScope: () => "dev-ui046",
            },
            sessionStore: useSessionStore,
            sidebarStore,
            threadLiveStore: liveStore,
            receiptStore,
            paneKind: "main",
            initialThreadId: tid,
          });
          try {
            liveStore.getState().putLiveSnapshot(tid, {
              thread: { id: tid, backend: "antigravity", status: { type: "idle" } },
              hasOlder: false,
              updatedAt: 650,
              ...initSnap,
            });
            beforeReload?.();
            await splitCtrl.reloadThread(tid);
            const turns = liveStore.getState().byThreadId[tid]?.turns ?? [];
            return { parent: turns.find(t => t.id === "turn-1"), child: turns.find(t => t.id === "turn-1-steer-turn-1") };
          } finally {
            splitCtrl.dispose();
          }
        };

        // 场景 A（MUST-R2-2 + Neon P1）：父轮经 reconciledExtraTurns 补回，服务端倒序返回拆分子轮且读取期间父轮收到 turn/plan/updated
        const r2SplitThread = "antigravity-ui046-r2-split";
        const caseA = await runAgySplitCase(
          r2SplitThread,
          { turns: [parentPrevTurn], order: ["turn-1"], syncState: "stale" },
          () => {
            liveStore
              .getState()
              .putLiveSnapshot(
                r2SplitThread,
                { turns: [parentPrevTurn], syncState: "stale" },
                { touchItems: ["turn-1:tool-r2-migrated"], touchFields: ["turn-1:plan"] },
              );
            return {
              ok: true,
              threadId: r2SplitThread,
              data: [
                {
                  id: "turn-1-steer-turn-1",
                  turnSeq: 2,
                  status: "completed",
                  plan: migratedPlan,
                  items: [{ id: "u-r2-steer-1", type: "userMessage", content: [{ type: "text", text: "AGY 中间引导拆分子轮" }] }, migratedTool],
                },
                {
                  id: "turn-0",
                  turnSeq: 0,
                  status: "completed",
                  items: [{ id: "u-r2-0", type: "userMessage", content: [{ type: "text", text: "更早一轮" }] }],
                },
              ],
              order: ["turn-0", "turn-1", "turn-1-steer-turn-1"],
              nextCursor: null,
              totalTurns: 3,
            };
          },
          () => {
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r2-parent-u1",
              threadId: r2SplitThread,
              turnId: "turn-1",
              status: "confirmed",
              text: "AGY 父轮首问",
              item: parentPrevTurn.items[0],
            });
          },
        );
        assert.ok(caseA.parent && caseA.child, "MUST-R2-2 前置：补回父轮与拆分子轮均应存在");
        assert.equal(caseA.parent.plan, undefined, "MUST-R2-2 / Neon P1：已迁入拆分子轮的 plan 不得重复粘回补回父轮 turn-1");
        assert.equal(
          caseA.parent.items.some(it => it.id === "tool-r2-migrated"),
          false,
          "MUST-R2-2：已迁入拆分子轮的触达工具项不得重复粘回补回父轮 turn-1",
        );
        assert.deepEqual(caseA.child.plan, migratedPlan, "MUST-R2-2：拆分子轮仍须保留迁入后的 plan");

        // 场景 B（Carbon #4）：turnsData 含父轮，实时流刚拆出子轮进 appendedLiveTailTurns
        const r2RevThread = "antigravity-ui046-r2-split-live-child";
        const revChild = {
          id: "turn-1-steer-turn-1",
          turnSeq: 2,
          status: "completed",
          plan: migratedPlan,
          items: [{ id: "u-r2-rev-steer", type: "userMessage", content: [{ type: "text", text: "实时流刚拆出的子轮" }] }, migratedTool],
        };
        const caseB = await runAgySplitCase(r2RevThread, { turns: [parentPrevTurn], order: ["turn-1"], syncState: "live" }, () => {
          liveStore
            .getState()
            .putLiveSnapshot(
              r2RevThread,
              { turns: [parentPrevTurn, revChild], syncState: "live" },
              { touchTurns: ["turn-1-steer-turn-1"], touchItems: ["turn-1:tool-r2-migrated"], touchFields: ["turn-1:plan"] },
            );
          return {
            ok: true,
            threadId: r2RevThread,
            data: [
              {
                id: "turn-1",
                turnSeq: 1,
                status: "completed",
                items: [{ id: "u-r2-rev-p", type: "userMessage", content: [{ type: "text", text: "AGY 父轮首问" }] }],
              },
            ],
            order: ["turn-1"],
            nextCursor: null,
            totalTurns: 1,
          };
        });
        assert.ok(caseB.parent && caseB.child, "Carbon #4 前置：父轮与实时流拆出的子轮均应保留");
        assert.equal(caseB.parent.plan, undefined, "Carbon #4：实时流拆出子轮后，历史页返回的父轮绝不得残留已迁走 plan");
        assert.equal(
          caseB.parent.items.some(it => it.id === "tool-r2-migrated"),
          false,
          "Carbon #4：实时流拆出子轮后，历史页返回的父轮绝不得残留已迁走工具项",
        );

        // 场景 C（Neon P1-R3 + P1-R4）：turnsData 含父轮，拆分子轮由 reconciledExtraTurns 补回并在首阶段合并出 prevTurnsById 的 plan 与工具项；
        // 父轮原地剥离迁走 plan/工具项的同时，绝不得抹除 reconcileOwnerTurns 刚刚合入父轮的在途确认消息与原生 userMessage 富字段回填（quotes）
        const r3Thread = "antigravity-ui046-r3-reconciled-child";
        const r3ParentQuotes = [{ id: "q-r3-parent", text: "父轮引用胶囊不能丢" }];
        const r3ChildItem = {
          id: "remote-confirmed-input:cid-r3-child",
          type: "userMessage",
          clientId: "cid-r3-child",
          remotePendingInput: true,
          remoteConfirmedInput: true,
          content: [{ type: "text", text: "补回的拆分子轮引导" }],
        };
        const r3ChildPrev = { id: "turn-1-steer-turn-1", turnSeq: 2, status: "completed", plan: migratedPlan, items: [r3ChildItem, migratedTool] };
        const caseC = await runAgySplitCase(
          r3Thread,
          { turns: [parentPrevTurn, r3ChildPrev], order: ["turn-1", "turn-1-steer-turn-1"], syncState: "stale" },
          () => {
            liveStore
              .getState()
              .putLiveSnapshot(
                r3Thread,
                { turns: [parentPrevTurn, r3ChildPrev], syncState: "stale" },
                { touchItems: ["turn-1:tool-r2-migrated", "turn-1-steer-turn-1:tool-r2-migrated"], touchFields: ["turn-1:plan"] },
              );
            return {
              ok: true,
              threadId: r3Thread,
              data: [
                {
                  id: "turn-1",
                  turnSeq: 1,
                  status: "completed",
                  items: [{ id: "u-r3-p", type: "userMessage", clientId: "cid-r3-p-native", content: [{ type: "text", text: "AGY 父轮首问" }] }],
                },
              ],
              order: ["turn-1", "turn-1-steer-turn-1"],
              nextCursor: null,
              totalTurns: 2,
            };
          },
          () => {
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r3-p-native",
              threadId: r3Thread,
              turnId: "turn-1",
              status: "confirmed",
              text: "AGY 父轮首问",
              item: { id: "remote-confirmed-input:cid-r3-p-native", type: "userMessage", clientId: "cid-r3-p-native", quotes: r3ParentQuotes },
            });
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r3-p-inflight",
              threadId: r3Thread,
              turnId: "turn-1",
              status: "confirmed",
              text: "父轮在途未落盘确认消息",
              item: {
                id: "remote-confirmed-input:cid-r3-p-inflight",
                type: "userMessage",
                clientId: "cid-r3-p-inflight",
                remotePendingInput: true,
                remoteConfirmedInput: true,
                content: [{ type: "text", text: "父轮在途未落盘确认消息" }],
              },
            });
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r3-child",
              threadId: r3Thread,
              turnId: "turn-1-steer-turn-1",
              status: "confirmed",
              text: "补回的拆分子轮引导",
              item: r3ChildItem,
            });
          },
        );
        assert.ok(caseC.parent && caseC.child, "P1-R3 前置：父轮与经 reconciledExtraTurns 补回的拆分子轮均应存在");
        assert.deepEqual(caseC.child.plan, migratedPlan, "P1-R3 前置：补回的拆分子轮须合并出迁入后的 plan");
        assert.equal(
          caseC.child.items.some(it => it.id === "tool-r2-migrated"),
          true,
          "P1-R3 前置：补回的拆分子轮须合并出迁入后的工具项",
        );
        assert.equal(caseC.parent.plan, undefined, "P1-R3：经 reconciledExtraTurns 补回拆分子轮合并出 plan 后，父轮绝不得残留重复 plan");
        assert.equal(
          caseC.parent.items.some(it => it.id === "tool-r2-migrated"),
          false,
          "P1-R3：经 reconciledExtraTurns 补回拆分子轮合并出工具项后，父轮绝不得残留重复工具项",
        );
        assert.deepEqual(
          caseC.parent.items.find(it => it.id === "u-r3-p")?.quotes,
          r3ParentQuotes,
          "P1-R4：父轮剥离迁走项绝不得抹除 reconcileOwnerTurns 刚刚回填到原生 userMessage 的 quotes 富字段",
        );
        assert.equal(
          caseC.parent.items.some(it => it.clientId === "cid-r3-p-inflight"),
          true,
          "P1-R4：父轮剥离迁走项绝不得抹除 reconcileOwnerTurns 刚刚补插到父轮的在途未落盘确认消息",
        );

        // 场景 D（Neon P1-R3 + P1-R4 延伸）：父轮落在 preservedEarlierTurns（分页上方已保留旧轮），拆分子轮由 reconciledExtraTurns 补回时，
        // 上方父轮须剥离已迁走 plan 与工具项，同时保留 reconcileOwnerTurns 合入的原生富字段（quotes）
        const r3EarlierThread = "antigravity-ui046-r3-earlier-parent";
        const r3EarlierParentPrev = {
          ...parentPrevTurn,
          items: [
            { id: "u-r3-ear-native", type: "userMessage", clientId: "cid-r3-ear-native", content: [{ type: "text", text: "上方父轮原生问" }] },
            migratedTool,
          ],
        };
        const r3EarlierChildItem = { ...r3ChildItem, id: "remote-confirmed-input:cid-r3-earlier", clientId: "cid-r3-earlier" };
        const r3EarlierChildPrev = { ...r3ChildPrev, items: [r3EarlierChildItem, migratedTool] };
        const caseD = await runAgySplitCase(
          r3EarlierThread,
          { turns: [r3EarlierParentPrev, r3EarlierChildPrev], order: ["turn-1", "turn-2", "turn-1-steer-turn-1"], syncState: "stale" },
          () => {
            liveStore
              .getState()
              .putLiveSnapshot(
                r3EarlierThread,
                { turns: [r3EarlierParentPrev, r3EarlierChildPrev], syncState: "stale" },
                { touchItems: ["turn-1-steer-turn-1:tool-r2-migrated"] },
              );
            return {
              ok: true,
              threadId: r3EarlierThread,
              data: [
                { id: "turn-2", turnSeq: 3, status: "completed", items: [{ id: "u-r3-t2", type: "userMessage", content: [{ type: "text", text: "后续轮" }] }] },
              ],
              order: ["turn-1", "turn-2", "turn-1-steer-turn-1"],
              nextCursor: "cur-t1",
              totalTurns: 3,
            };
          },
          () => {
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r3-ear-native",
              threadId: r3EarlierThread,
              turnId: "turn-1",
              status: "confirmed",
              text: "上方父轮原生问",
              item: { id: "remote-confirmed-input:cid-r3-ear-native", type: "userMessage", clientId: "cid-r3-ear-native", quotes: r3ParentQuotes },
            });
            receiptStore.getState().recordConfirmedMessage("main", {
              clientMessageId: "cid-r3-earlier",
              threadId: r3EarlierThread,
              turnId: "turn-1-steer-turn-1",
              status: "confirmed",
              text: "补回的拆分子轮引导",
              item: r3EarlierChildItem,
            });
          },
        );
        assert.ok(caseD.parent && caseD.child, "P1-R3(preservedEarlierTurns) 前置：上方保留父轮与补回拆分子轮均应存在");
        assert.deepEqual(caseD.child.plan, migratedPlan, "P1-R3(preservedEarlierTurns) 前置：补回拆分子轮须合并出 plan");
        assert.equal(
          caseD.child.items.some(it => it.id === "tool-r2-migrated"),
          true,
          "P1-R3(preservedEarlierTurns) 前置：补回拆分子轮须合并出工具项",
        );
        assert.equal(caseD.parent.plan, undefined, "P1-R3(preservedEarlierTurns)：上方保留父轮绝不得残留已迁走 plan");
        assert.equal(
          caseD.parent.items.some(it => it.id === "tool-r2-migrated"),
          false,
          "P1-R3(preservedEarlierTurns)：上方保留父轮绝不得残留已迁走工具项",
        );
        assert.deepEqual(
          caseD.parent.items.find(it => it.id === "u-r3-ear-native")?.quotes,
          r3ParentQuotes,
          "P1-R4(preservedEarlierTurns)：上方父轮剥离迁走项时绝不得抹除 reconcileOwnerTurns 回填的 quotes 富字段",
        );
      } finally {
        r1Ctrl.dispose();
      }
    } finally {
      ctrl.dispose();
    }
  } finally {
    coreState.setSession(prevCoreSession);
    useSessionStore.setState(prevSessionState);
  }
});

test("OPT-052（阶段 3.9-1）：threadLiveStore 淘汰事件联动 transcriptProjectionCache 与有界 LRU hydratedBlobs", async () => {
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const projCacheMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/transcriptProjectionCache.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  // 1) DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY 须由 24 降至 8
  assert.equal(projCacheMod.DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY, 8, "默认投影缓存容量须为 8");
  assert.equal(convMod.MAX_HYDRATED_BLOB_ENTRIES, 64, "hydratedBlobs 最大条目数须为 64");
  assert.equal(convMod.MAX_HYDRATED_BLOB_BYTES, 8 * 1024 * 1024, "hydratedBlobs 最大 UTF-16 字节预算须为 8 MiB");

  // 2) threadLiveStore.subscribeThreadEviction 同步通知 evictStaleThreads / removeThread / reset("all")
  const liveStore = liveMod.createThreadLiveStore();
  assert.equal(typeof liveStore.getState().subscribeThreadEviction, "function", "threadLiveStore 须提供 subscribeThreadEviction");
  const events = [];
  const unsub = liveStore.getState().subscribeThreadEviction(payload => {
    events.push(payload);
  });
  const makeTurn = (id, text) => ({
    id,
    status: "completed",
    items: [
      { id: `${id}-u`, type: "userMessage", content: [{ type: "text", text }] },
      { id: `${id}-a`, type: "agentMessage", status: "completed", text: `reply:${text}` },
    ],
  });

  const cache = projCacheMod.createTranscriptProjectionCache(projCacheMod.DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY, {
    subscribeEviction: listener => liveStore.getState().subscribeThreadEviction(listener),
  });
  const projectThread = (tid, turns) =>
    cache.project({
      authEpoch: 1,
      threadId: tid,
      creating: false,
      turns,
      inlineError: null,
      projectOptions: { backend: "codex", threadId: tid, threadRunning: false },
    });

  try {
    const turnsByTid = {};
    for (let i = 1; i <= 5; i += 1) {
      const tid = `opt052-t-${i}`;
      const turns = [makeTurn(`turn-${i}`, `hello-${i}`)];
      turnsByTid[tid] = turns;
      liveStore.getState().ingestTurnsPatch(tid, { mode: "replace", turns });
      liveStore.getState().ingestStatus(tid, "idle");
      projectThread(tid, turns);
    }
    assert.equal(cache.size(), 5);

    const evicted = liveStore.getState().evictStaleThreads(3, ["opt052-t-5"]);
    assert.deepEqual(evicted, ["opt052-t-1", "opt052-t-2"]);
    assert.deepEqual(events[0], ["opt052-t-1", "opt052-t-2"]);
    assert.equal(cache.size(), 3, "被 evictStaleThreads 淘汰的会话须同步从 transcriptProjectionCache 移除");

    assert.equal(liveStore.getState().removeThread("opt052-t-3"), true);
    assert.deepEqual(events[1], ["opt052-t-3"]);
    assert.equal(cache.size(), 2, "被 removeThread 移除的会话须同步从 transcriptProjectionCache 移除");

    liveStore.getState().reset();
    assert.equal(events[2], "all");
    assert.equal(cache.size(), 0, "liveStore.reset() 须同步清空 transcriptProjectionCache");

    unsub();
    liveStore.getState().ingestTurnsPatch("opt052-after-unsub", { mode: "replace", turns: [makeTurn("tu-1", "x")] });
    liveStore.getState().removeThread("opt052-after-unsub");
    assert.equal(events.length, 3, "取消订阅后不得继续收到淘汰事件");
  } finally {
    cache.dispose();
  }

  // 2b) 默认 createTranscriptProjectionCache() 自动绑定全局 useThreadLiveStore
  const globalCache = projCacheMod.createTranscriptProjectionCache();
  const gTid = "opt052-global-evict";
  try {
    const gTurns = [makeTurn("g-turn-1", "global")];
    liveMod.useThreadLiveStore.getState().ingestTurnsPatch(gTid, { mode: "replace", turns: gTurns });
    globalCache.project({
      authEpoch: 1,
      threadId: gTid,
      creating: false,
      turns: gTurns,
      inlineError: null,
      projectOptions: { backend: "codex", threadId: gTid, threadRunning: false },
    });
    assert.equal(globalCache.size(), 1);
    liveMod.useThreadLiveStore.getState().removeThread(gTid);
    assert.equal(globalCache.size(), 0, "默认投影缓存须自动随 useThreadLiveStore 移除同步失效");
  } finally {
    globalCache.dispose();
    liveMod.useThreadLiveStore.getState().removeThread(gTid);
  }

  // 3) conversationController 有界 LRU hydratedBlobs（64 条 & 8 MiB UTF-16）及淘汰/删除/鉴权清理
  const ctrlLive = liveMod.createThreadLiveStore();
  const ctrlReceipt = receiptMod.createReceiptStore();
  const hydrateCalls = [];
  const blobContents = new Map();
  const historyByThread = new Map();
  const ctrl = convMod.createConversationController({
    paneKind: "main",
    paneId: "opt052-hydrate-pane",
    backend: "codex",
    instanceId: "codex-local",
    threadLiveStore: ctrlLive,
    receiptStore: ctrlReceipt,
    transport: {
      getAuthScope: () => "opt052-dev",
      requestJson: async (endpoint, payload) => {
        if (endpoint === "/api/read/thread") {
          return { thread: { id: payload.threadId, backend: "codex", status: { type: "idle" } } };
        }
        if (endpoint === "/api/read/history") {
          return { ok: true, threadId: payload.threadId, data: historyByThread.get(payload.threadId) ?? [], nextCursor: null };
        }
        if (endpoint === "/api/read/hydrateOutput") {
          hydrateCalls.push(`${payload.threadId}\0${payload.blobId}`);
          return { content: blobContents.get(payload.blobId) ?? `blob:${payload.blobId}` };
        }
        return {};
      },
    },
  });
  try {
    assert.equal(typeof ctrl.evictHydratedBlobsForThread, "function", "conversationController 须暴露 evictHydratedBlobsForThread");
    const makeDeferredTurn = (tid, blobIds) => ({
      id: `turn-${tid}`,
      status: "completed",
      items: [
        {
          id: `cmd-${tid}`,
          type: "commandExecution",
          status: "completed",
          command: "echo test",
          output: { __deferred: true, blobId: blobIds[0], byteLen: 128 },
        },
        ...blobIds.slice(1).map((blobId, idx) => ({
          id: `cmd-${tid}-${idx + 1}`,
          type: "commandExecution",
          status: "completed",
          command: `echo ${idx + 1}`,
          output: { __deferred: true, blobId, byteLen: 128 },
        })),
      ],
    });

    // 3a) 条数上限 64（LRU）：写入 66 条后总留存 64 条，最旧 2 条被淘汰
    const tCap = "opt052-cap-thread";
    const capBlobIds = Array.from({ length: 66 }, (_, i) => `cap-blob-${i}`);
    historyByThread.set(tCap, [makeDeferredTurn(tCap, capBlobIds)]);
    await ctrl.selectAndLoadThread(tCap);
    for (let i = 0; i < capBlobIds.length; i += 1) {
      const itemId = i === 0 ? `cmd-${tCap}` : `cmd-${tCap}-${i}`;
      await ctrl.hydrateToolOutput(tCap, { itemId, turnId: `turn-${tCap}`, blobId: capBlobIds[i] });
    }
    const evictedCap = ctrl.evictHydratedBlobsForThread(tCap);
    assert.equal(evictedCap, 64, "hydratedBlobs 条数不得超过 64 条");
    assert.equal(ctrl.evictHydratedBlobsForThread(tCap), 0, "evictHydratedBlobsForThread 后对应会话缓存须归零");

    // 3b) 字节上限 8 MiB UTF-16：每条 3 MiB UTF-16（1.5M 字符）写 3 条，最多留存 2 条（6 MiB <= 8 MiB）；单条 9 MiB UTF-16 不留存
    const tBytes = "opt052-bytes-thread";
    const threeMiBChars = "a".repeat(1.5 * 1024 * 1024);
    const nineMiBChars = "z".repeat(4.5 * 1024 * 1024);
    blobContents.set("big-1", threeMiBChars);
    blobContents.set("big-2", threeMiBChars);
    blobContents.set("big-3", threeMiBChars);
    blobContents.set("huge-9m", nineMiBChars);
    const byteBlobs = ["big-1", "big-2", "big-3", "huge-9m"];
    historyByThread.set(tBytes, [makeDeferredTurn(tBytes, byteBlobs)]);
    await ctrl.selectAndLoadThread(tBytes);
    for (let i = 0; i < byteBlobs.length; i += 1) {
      const itemId = i === 0 ? `cmd-${tBytes}` : `cmd-${tBytes}-${i}`;
      await ctrl.hydrateToolOutput(tBytes, { itemId, turnId: `turn-${tBytes}`, blobId: byteBlobs[i] });
    }
    assert.equal(ctrl.evictHydratedBlobsForThread(tBytes), 2, "超过 8 MiB UTF-16 预算时须按 LRU 裁剪旧块且不缓存超预算单块");

    // 3c) liveStore 淘汰、abortThreadReads 与 resetForAuthChange 联动清理
    const tEvictA = "opt052-evict-a";
    const tEvictB = "opt052-evict-b";
    const tAuth = "opt052-auth-c";
    const tKeep = "opt052-keep-d";
    for (const tid of [tEvictA, tEvictB, tAuth, tKeep]) {
      historyByThread.set(tid, [makeDeferredTurn(tid, [`b-${tid}`])]);
      await ctrl.selectAndLoadThread(tid);
      await ctrl.hydrateToolOutput(tid, { itemId: `cmd-${tid}`, turnId: `turn-${tid}`, blobId: `b-${tid}` });
    }
    // 连续切换 6 个会话超过默认 liveThreadCacheLimit(4) 时，最旧的 tCap/tBytes 须已自动从 liveStore 驱逐；
    // 且切回池内最旧驻留会话 tEvictA 时须先续租再释放旧租约，不得误把 tEvictA 提前驱逐。
    assert.equal(Boolean(ctrlLive.getState().byThreadId[tCap]), false, "连续切换超过 4 会话后最旧的 tCap 须已自动驱逐");
    assert.equal(Boolean(ctrlLive.getState().byThreadId[tBytes]), false, "连续切换超过 4 会话后次旧的 tBytes 须已自动驱逐");
    assert.equal(Object.keys(ctrlLive.getState().byThreadId).length, 4, "实时池空闲驻留数须受默认上限 4 约束");
    await ctrl.selectAndLoadThread(tEvictA);
    assert.equal(Boolean(ctrlLive.getState().byThreadId[tEvictA]), true, "切回池内最旧会话 tEvictA 时不得误驱逐目标会话");
    await ctrl.selectAndLoadThread(tKeep);
    ctrl.releaseSessionLease();
    // evictStaleThreads 淘汰 tEvictB（tEvictA 刚切回为次新，tKeep 为最新；以受保护集合精确驱逐 tEvictA 验证联动清 hydratedBlobs）
    const evictedCtrlThreads = ctrlLive.getState().evictStaleThreads(3, [tEvictB, tAuth, tKeep]);
    assert.equal(evictedCtrlThreads.includes(tEvictA), true, "前置：tEvictA 须被 evictStaleThreads 淘汰");
    assert.equal(ctrl.evictHydratedBlobsForThread(tEvictA), 0, "liveStore.evictStaleThreads 须联动清空已淘汰会话 hydratedBlobs");
    assert.equal(ctrl.evictHydratedBlobsForThread(tKeep), 1, "未被淘汰的 tKeep 须仍保留其 hydratedBlobs，且手动 evict 只清目标会话");
    // abortThreadReads 删除 tEvictB
    ctrl.abortThreadReads(tEvictB, "会话已删除");
    assert.equal(ctrl.evictHydratedBlobsForThread(tEvictB), 0, "abortThreadReads 须立即清空对应会话 hydratedBlobs");
    // resetForAuthChange 清空 tAuth
    ctrl.resetForAuthChange();
    assert.equal(ctrl.evictHydratedBlobsForThread(tAuth), 0, "resetForAuthChange 须清空全部 hydratedBlobs");
  } finally {
    ctrl.dispose();
  }
});

test("OPT-052（阶段 3.9-2）：reconcileOwnerTurns WeakMap 单次复用与已落定 confirmedMessages 256 条有界 LRU", async () => {
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const liveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const viewMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const projCacheMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/transcriptProjectionCache.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");

  assert.equal(receiptMod.MAX_SETTLED_CONFIRMED_MESSAGES, 256, "MAX_SETTLED_CONFIRMED_MESSAGES 须为 256");
  assert.equal(typeof receiptMod.isReconciledTurnsReusable, "function", "receiptStore 须导出 isReconciledTurnsReusable");

  // 1) reconcileOwnerTurns WeakMap 单次复用：projectTurnsToTranscript 命中时不重复执行 reconcileConfirmedMessages
  const rs = receiptMod.createReceiptStore();
  const tid = "opt052-reconcile-t1";
  const otherTid = "opt052-reconcile-t2";
  rs.getState().recordConfirmedMessage("main", {
    clientMessageId: "cid-r1",
    threadId: tid,
    turnId: "turn-r1",
    status: "confirmed",
    text: "已确认提问",
    sentAtMs: 1_700_000_000_000,
  });
  rs.getState().recordConfirmedMessage("main", {
    clientMessageId: "cid-other",
    threadId: otherTid,
    turnId: "turn-other",
    status: "confirmed",
    text: "另一会话提问",
    sentAtMs: 1_700_000_000_100,
  });
  const incomingTurns = [
    {
      id: "turn-r1",
      status: "completed",
      items: [
        { id: "u-r1", type: "userMessage", clientId: "cid-r1", content: [{ type: "text", text: "已确认提问" }] },
        { id: "a-r1", type: "agentMessage", status: "completed", text: "助手答复" },
      ],
    },
  ];
  const reconciled = rs.getState().reconcileOwnerTurns("main", incomingTurns, { threadId: tid, hasOlder: false });
  const confirmedRef = rs.getState().owners.main.confirmedMessages;
  assert.equal(
    receiptMod.isReconciledTurnsReusable(reconciled.turns, confirmedRef, { threadId: tid, hasOlder: false }),
    true,
    "reconcileOwnerTurns 产出的 turns 须命中 WeakMap 复用标记",
  );
  assert.equal(
    receiptMod.isReconciledTurnsReusable([...reconciled.turns], confirmedRef, { threadId: tid, hasOlder: false }),
    false,
    "未登记的新数组不得命中 WeakMap",
  );
  assert.equal(
    receiptMod.isReconciledTurnsReusable(
      reconciled.turns,
      confirmedRef.map(rec => (rec.threadId === tid ? { ...rec, text: "记录已更新" } : rec)),
      { threadId: tid, hasOlder: false },
    ),
    false,
    "当前会话确认记录元素引用变化时须失效重算",
  );
  assert.equal(
    receiptMod.isReconciledTurnsReusable(reconciled.turns, [...confirmedRef, { ...confirmedRef[0], clientMessageId: "cid-r1-extra", confirmationOrder: 99 }], {
      threadId: tid,
      hasOlder: false,
    }),
    false,
    "当前会话新增确认记录时须失效重算",
  );
  assert.equal(receiptMod.isReconciledTurnsReusable(reconciled.turns, confirmedRef, { threadId: tid, hasOlder: true }), false, "hasOlder 变化时须失效重算");
  assert.equal(
    receiptMod.isReconciledTurnsReusable(reconciled.turns, confirmedRef, { threadId: tid, hasOlder: false, explicitRemovalIds: ["cid-r1"] }),
    false,
    "传入 explicitRemovalIds 时须失效重算",
  );

  // 行为验证：命中 WeakMap 时 projectTurnsToTranscript 跳过 confirmedRef.filter 与 reconcileConfirmedMessages
  let filterCalls = 0;
  const origFilter = confirmedRef.filter;
  Object.defineProperty(confirmedRef, "filter", {
    configurable: true,
    value(...args) {
      filterCalls += 1;
      return origFilter.apply(this, args);
    },
  });
  try {
    const projectedDirect = viewMod.projectTurnsToTranscript(reconciled.turns, {
      backend: "codex",
      threadId: tid,
      hasOlder: false,
      confirmedMessages: confirmedRef,
    });
    assert.equal(filterCalls, 0, "直接调用 projectTurnsToTranscript 命中 WeakMap 时不得再次跑 reconcileConfirmedMessages");
    assert.equal(projectedDirect.filter(it => it.role === "user").length, 1);

    // 经 transcriptProjectionCache 调用同样命中 WeakMap（即使 owners.main 含其他会话记录）
    const projCache = projCacheMod.createTranscriptProjectionCache(8, { subscribeEviction: null });
    const projectedCached = projCache.project({
      authEpoch: 1,
      threadId: tid,
      creating: false,
      turns: reconciled.turns,
      inlineError: null,
      projectOptions: { backend: "codex", threadId: tid, hasOlder: false, confirmedMessages: confirmedRef },
    });
    assert.equal(filterCalls, 0, "经 transcriptProjectionCache 全量投影命中 WeakMap 时同样不得双跑对账");
    assert.equal(projectedCached.filter(it => it.role === "user").length, 1);

    // 真实生产路径（WorkspaceRootApp.tsx:3673）：多会话下 getConfirmedMessagesForThread 返回过滤子数组，同样必须命中 WeakMap 免二次对账
    const scopedConfirmedForTid = rs.getState().getConfirmedMessagesForThread("main", tid);
    assert.notEqual(scopedConfirmedForTid, confirmedRef, "多会话下 getConfirmedMessagesForThread 应返回新过滤子数组");
    assert.equal(scopedConfirmedForTid.length, 1);
    assert.equal(
      receiptMod.isReconciledTurnsReusable(reconciled.turns, scopedConfirmedForTid, { threadId: tid, hasOlder: false }),
      true,
      "真实生产传入 getConfirmedMessagesForThread 过滤子数组时，isReconciledTurnsReusable 必须命中 WeakMap 返回 true",
    );
    let scopedFilterCalls = 0;
    const origScopedFilter = Array.prototype.filter;
    scopedConfirmedForTid.filter = function (...args) {
      scopedFilterCalls += 1;
      return origScopedFilter.apply(this, args);
    };
    try {
      const projectedScopedDirect = viewMod.projectTurnsToTranscript(reconciled.turns, {
        backend: "codex",
        threadId: tid,
        hasOlder: false,
        confirmedMessages: scopedConfirmedForTid,
      });
      assert.equal(scopedFilterCalls, 0, "多会话过滤子数组路径直接调 projectTurnsToTranscript 时不得回退二次对账");
      assert.equal(projectedScopedDirect.filter(it => it.role === "user").length, 1);

      const projCacheScoped = projCacheMod.createTranscriptProjectionCache(8, { subscribeEviction: null });
      const projectedScoped = projCacheScoped.project({
        authEpoch: 1,
        threadId: tid,
        creating: false,
        turns: reconciled.turns,
        inlineError: null,
        projectOptions: { backend: "codex", threadId: tid, hasOlder: false, confirmedMessages: scopedConfirmedForTid },
      });
      assert.equal(scopedFilterCalls, 0, "多会话过滤子数组路径经全新 transcriptProjectionCache 投影时不得回退二次对账");
      assert.equal(projectedScoped.filter(it => it.role === "user").length, 1);
    } finally {
      delete scopedConfirmedForTid.filter;
    }
    // 当本会话记录引用发生变化（新增/替换记录）时，WeakMap 必须立即失效重算
    const mutatedScoped = [{ ...scopedConfirmedForTid[0], text: "改写后的提问" }];
    assert.equal(
      receiptMod.isReconciledTurnsReusable(reconciled.turns, mutatedScoped, { threadId: tid, hasOlder: false }),
      false,
      "本会话确认记录引用变更时，isReconciledTurnsReusable 必须失效返回 false",
    );

    // 传入 explicitRemovalIds 时必须回退重跑对账并生效删除
    const afterExplicitRemove = viewMod.projectTurnsToTranscript(reconciled.turns, {
      backend: "codex",
      threadId: tid,
      hasOlder: false,
      confirmedMessages: confirmedRef,
      explicitRemovalIds: ["cid-r1", "u-r1"],
    });
    assert.equal(filterCalls > 0, true, "传入 explicitRemovalIds 时必须回退执行 reconcileConfirmedMessages");
    assert.equal(afterExplicitRemove.filter(it => it.role === "user").length, 0, "explicitRemovalIds 须正常生效");
  } finally {
    delete confirmedRef.filter;
  }

  // 1b) 端到端链路：conversationController.selectAndLoadThread -> threadLiveStore -> projectTurnsToTranscript 零双跑
  const e2eLive = liveMod.createThreadLiveStore();
  const e2eReceipt = receiptMod.createReceiptStore({ getLiveThreadMap: () => e2eLive.getState().byThreadId });
  const e2eTid = "opt052-e2e-reconcile";
  e2eReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "cid-e2e-1",
    threadId: e2eTid,
    turnId: "turn-e2e-1",
    status: "confirmed",
    text: "端到端提问",
    sentAtMs: 1_700_000_001_000,
  });
  const e2eCtrl = convMod.createConversationController({
    paneKind: "main",
    paneId: "opt052-e2e-pane",
    backend: "codex",
    instanceId: "codex-local",
    threadLiveStore: e2eLive,
    receiptStore: e2eReceipt,
    transport: {
      getAuthScope: () => "opt052-e2e",
      requestJson: async endpoint => {
        if (endpoint === "/api/read/thread") return { thread: { id: e2eTid, backend: "codex", status: { type: "idle" } } };
        if (endpoint === "/api/read/history") {
          return {
            ok: true,
            threadId: e2eTid,
            data: [
              {
                id: "turn-e2e-1",
                status: "completed",
                items: [
                  { id: "u-e2e-1", type: "userMessage", clientId: "cid-e2e-1", content: [{ type: "text", text: "端到端提问" }] },
                  { id: "a-e2e-1", type: "agentMessage", status: "completed", text: "端到端回复" },
                ],
              },
            ],
            nextCursor: null,
            totalTurns: 1,
          };
        }
        return {};
      },
    },
  });
  try {
    await e2eCtrl.selectAndLoadThread(e2eTid);
    const storedTurns = e2eLive.getState().byThreadId[e2eTid]?.turns;
    const e2eConfirmed = e2eReceipt.getState().owners.main.confirmedMessages;
    assert.ok(storedTurns && storedTurns.length === 1);
    assert.equal(
      receiptMod.isReconciledTurnsReusable(storedTurns, e2eConfirmed, { threadId: e2eTid, hasOlder: false }),
      true,
      "loadHistory 写入 threadLiveStore 的 turns 须保持 WeakMap 复用标记，避免渲染期双跑对账",
    );
  } finally {
    e2eCtrl.dispose();
  }

  // 2) 已落定旧回执有界 LRU（256 条）：100% 保留未落定/待生效/驻留池内会话记录，仅按 confirmationOrder 升序裁剪离开驻留池的 settled && nativeMatched
  const lruLive = liveMod.createThreadLiveStore();
  const liveThreadId = "opt052-live-resident";
  lruLive.getState().ingestTurnsPatch(liveThreadId, {
    mode: "replace",
    turns: [{ id: "live-t1", status: "completed", items: [{ id: "lu-1", type: "userMessage", content: [{ type: "text", text: "live" }] }] }],
  });
  const lruReceipt = receiptMod.createReceiptStore({ getLiveThreadMap: () => lruLive.getState().byThreadId });

  // 写入 4 条不同受保护的未落定/待生效记录（所属会话不在驻留池内，confirmationOrder 很旧，仍须 100% 保留）
  const protectedIds = ["prot-unsettled", "prot-unmatched", "prot-steer-flag", "prot-item-steer"];
  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "prot-unsettled",
    threadId: "evicted-prot",
    turnId: "t-p1",
    status: "confirmed",
    nativeMatched: true,
    settled: false,
    confirmationOrder: 1,
    text: "未落定",
  });
  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "prot-unmatched",
    threadId: "evicted-prot",
    turnId: "t-p2",
    status: "confirmed",
    nativeMatched: false,
    settled: true,
    confirmationOrder: 2,
    text: "未原生匹配",
  });
  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "prot-steer-flag",
    threadId: "evicted-prot",
    turnId: "t-p3",
    status: "confirmed",
    pendingSteering: true,
    settled: true,
    confirmationOrder: 3,
    text: "待生效引导",
  });
  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "prot-item-steer",
    threadId: "evicted-prot",
    turnId: "t-p4",
    status: "confirmed",
    settled: true,
    confirmationOrder: 4,
    text: "item 待生效引导",
    item: { id: "it-steer", type: "userMessage", pendingSteering: true, text: "item 待生效引导" },
  });

  // 写入 5 条驻留池内会话的 settled && nativeMatched 记录（confirmationOrder 5..9，须 100% 保留）
  const residentIds = [];
  for (let i = 0; i < 5; i += 1) {
    const cid = `live-settled-${i}`;
    residentIds.push(cid);
    lruReceipt.getState().recordConfirmedMessage("main", {
      clientMessageId: cid,
      threadId: liveThreadId,
      turnId: `live-t-${i}`,
      status: "confirmed",
      nativeMatched: true,
      settled: true,
      confirmationOrder: 5 + i,
      text: `驻留池记录-${i}`,
    });
  }

  // 写入 270 条已离开驻留池的 settled && nativeMatched 记录（confirmationOrder 100..369）
  for (let i = 0; i < 270; i += 1) {
    lruReceipt.getState().recordConfirmedMessage("main", {
      clientMessageId: `evicted-settled-${i}`,
      threadId: `evicted-thread-${i % 10}`,
      turnId: `evicted-turn-${i}`,
      status: "confirmed",
      nativeMatched: true,
      settled: true,
      confirmationOrder: 100 + i,
      text: `历史落定-${i}`,
    });
  }

  const afterRecord = lruReceipt.getState().owners.main.confirmedMessages;
  const afterRecordIds = new Set(afterRecord.map(r => r.clientMessageId));
  for (const cid of protectedIds) {
    assert.equal(afterRecordIds.has(cid), true, `未落定/待生效保护记录 ${cid} 必须 100% 保留`);
  }
  for (const cid of residentIds) {
    assert.equal(afterRecordIds.has(cid), true, `仍在 liveStore 驻留池的记录 ${cid} 必须 100% 保留`);
  }
  const keptEvictedAfterRecord = afterRecord.filter(r => r.clientMessageId.startsWith("evicted-settled-"));
  assert.equal(keptEvictedAfterRecord.length, 256, "离开驻留池的 settled && nativeMatched 历史记录须封顶 256 条");
  assert.equal(afterRecordIds.has("evicted-settled-0"), false, "confirmationOrder 最旧项须先被裁剪");
  assert.equal(afterRecordIds.has("evicted-settled-13"), false, "超出 256 的最旧 14 项须被裁剪");
  assert.equal(afterRecordIds.has("evicted-settled-14"), true, "第 15 条起的最新 256 项须保留");
  assert.equal(afterRecordIds.has("evicted-settled-269"), true, "最新一条须保留");

  // 验证 settleConfirmedMessages 与 acknowledgeNativeTurns 提交前同样执行 256 条裁剪
  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "settle-trigger-1",
    threadId: "evicted-settle-extra",
    turnId: "ev-settle-t1",
    status: "confirmed",
    nativeMatched: true,
    settled: false,
    confirmationOrder: 900,
    text: "待 settle",
  });
  assert.equal(lruReceipt.getState().settleConfirmedMessages("main", "evicted-settle-extra"), 1);
  const afterSettle = lruReceipt.getState().owners.main.confirmedMessages;
  const prunableAfterSettle = afterSettle.filter(r => r.clientMessageId.startsWith("evicted-settled-") || r.clientMessageId === "settle-trigger-1");
  assert.equal(prunableAfterSettle.length, 256, "settleConfirmedMessages 后离开驻留池的 settled 记录总数须仍 <= 256");
  assert.equal(
    afterSettle.some(r => r.clientMessageId === "evicted-settled-14"),
    false,
    "settleConfirmedMessages 裁剪时须淘汰次旧项 evicted-settled-14",
  );
  assert.equal(
    afterSettle.some(r => r.clientMessageId === "settle-trigger-1"),
    true,
    "新 settle 的高 confirmationOrder 记录须保留",
  );

  lruReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "ack-trigger-1",
    threadId: "evicted-ack-extra",
    turnId: "ev-ack-t1",
    status: "confirmed",
    nativeMatched: false,
    settled: true,
    confirmationOrder: 950,
    text: "待 ack 匹配",
  });
  const acked = lruReceipt.getState().acknowledgeNativeTurns(
    "main",
    [
      {
        id: "ev-ack-t1",
        status: "completed",
        items: [{ id: "u-ack-1", type: "userMessage", clientId: "ack-trigger-1", content: [{ type: "text", text: "待 ack 匹配" }] }],
      },
    ],
    { threadId: "evicted-ack-extra" },
  );
  assert.equal(acked, true);
  const afterAck = lruReceipt.getState().owners.main.confirmedMessages;
  const prunableAfterAck = afterAck.filter(
    r => r.clientMessageId.startsWith("evicted-settled-") || r.clientMessageId === "settle-trigger-1" || r.clientMessageId === "ack-trigger-1",
  );
  assert.equal(prunableAfterAck.length, 256, "acknowledgeNativeTurns 后离开驻留池的 settled 记录总数须仍 <= 256");
  assert.equal(
    afterAck.some(r => r.clientMessageId === "evicted-settled-15"),
    false,
    "acknowledgeNativeTurns 裁剪时须淘汰最旧项 evicted-settled-15",
  );
  assert.equal(
    afterAck.some(r => r.clientMessageId === "ack-trigger-1"),
    true,
    "新 acknowledgeNativeTurns 匹配的高 confirmationOrder 记录须保留",
  );

  // 回归（三模型验收 Carbon #1）：reconciledTurnsCache 必须校验 knownTurnIds，仅 slice.order 变化时不可误复用跳过重对账
  const orderReceipt = receiptMod.createReceiptStore();
  orderReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-order-old",
    threadId: "th-order-1",
    turnId: "t-old-out-of-window",
    status: "confirmed",
    nativeMatched: true,
    settled: false,
    confirmationOrder: 1,
    text: "滑出尾窗口的旧提问",
  });
  const liveWindowTurn = {
    id: "t-live-1",
    status: "completed",
    items: [
      { id: "u-live-1", type: "userMessage", content: [{ type: "text", text: "当前窗口提问" }] },
      { id: "a-live-1", type: "agentMessage", text: "当前窗口回复" },
    ],
  };
  const firstReconcile = orderReceipt.getState().reconcileOwnerTurns("main", [liveWindowTurn], {
    threadId: "th-order-1",
    knownTurnIds: null,
    hasOlder: false,
  });
  const orderConfirmedRef = orderReceipt.getState().owners.main.confirmedMessages;
  assert.equal(
    receiptMod.isReconciledTurnsReusable(firstReconcile.turns, orderConfirmedRef, { threadId: "th-order-1", hasOlder: false, knownTurnIds: null }),
    true,
    "knownTurnIds 保持一致时应命中 WeakMap 复用",
  );
  const fullAuthoritativeOrder = ["t-old-out-of-window", "t-live-1"];
  assert.equal(
    receiptMod.isReconciledTurnsReusable(firstReconcile.turns, orderConfirmedRef, {
      threadId: "th-order-1",
      hasOlder: false,
      knownTurnIds: fullAuthoritativeOrder,
    }),
    false,
    "knownTurnIds 从空变为权威全量顺序时，isReconciledTurnsReusable 必须失效返回 false",
  );
  const projectedAfterOrder = viewMod.projectTurnsToTranscript(firstReconcile.turns, {
    threadId: "th-order-1",
    confirmedMessages: orderConfirmedRef,
    knownTurnIds: fullAuthoritativeOrder,
    hasOlder: false,
  });
  assert.equal(
    projectedAfterOrder.some(item => item.role === "user" && item.text === "滑出尾窗口的旧提问"),
    false,
    "knownTurnIds 权威顺序到达后须重新对账并按窗口退出规则过滤已滑出窗口的旧提问",
  );
  assert.deepEqual(
    projectedAfterOrder.map(it => it.text),
    ["当前窗口提问", "当前窗口回复"],
    "knownTurnIds 权威顺序到达后投影结果不得在最新回复下方残留滑出窗口的合成旧提问",
  );

  // 回归（MUST-1）：hasOlder 从 false 变为 true 时，对已对账含合成桥接轮的 turns 重跑 projectTurnsToTranscript 同样须撤回沉底旧提问
  const hasOlderReceipt = receiptMod.createReceiptStore();
  hasOlderReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-older-codex",
    threadId: "th-older-1",
    turnId: "t-old-codex-rolled-out",
    nativeId: "u-native-old-1",
    status: "confirmed",
    nativeMatched: true,
    nativeTurnTerminal: true,
    settled: false,
    confirmationOrder: 1,
    text: "Codex 已滑出窗口的旧提问",
    item: {
      id: "u-native-old-1",
      type: "userMessage",
      clientId: "c-older-codex",
      content: [{ type: "text", text: "Codex 已滑出窗口的旧提问" }],
    },
  });
  const firstHasOlderReconcile = hasOlderReceipt.getState().reconcileOwnerTurns("main", [liveWindowTurn], {
    threadId: "th-older-1",
    knownTurnIds: null,
    hasOlder: false,
  });
  const hasOlderConfirmedRef = hasOlderReceipt.getState().owners.main.confirmedMessages;
  assert.equal(
    firstHasOlderReconcile.turns.some(t => t.id === "t-old-codex-rolled-out"),
    true,
    "首轮 hasOlder=false 时已确认记录应作为合成桥接轮保留",
  );
  assert.equal(
    receiptMod.isReconciledTurnsReusable(firstHasOlderReconcile.turns, hasOlderConfirmedRef, {
      threadId: "th-older-1",
      hasOlder: true,
      knownTurnIds: null,
    }),
    false,
    "hasOlder 从 false 变为 true 时 WeakMap 复用必须失效",
  );
  const projectedAfterHasOlder = viewMod.projectTurnsToTranscript(firstHasOlderReconcile.turns, {
    threadId: "th-older-1",
    confirmedMessages: hasOlderConfirmedRef,
    knownTurnIds: null,
    hasOlder: true,
  });
  assert.deepEqual(
    projectedAfterHasOlder.map(it => it.text),
    ["当前窗口提问", "当前窗口回复"],
    "hasOlder=true 重对账时必须剥离上次尾插的合成桥接轮并按滑出守卫撤回旧提问",
  );

  // 保护性断言（MUST-1）：页面冷启动仅从展示缓存恢复、confirmed=[] 未命中 eligibleConfirmed 时，remoteConfirmedInput 条目必须原样保留
  const coldRestoredTurn = {
    id: "remote-confirmed-turn:c-cold-cache",
    status: "completed",
    remoteConfirmedTurn: true,
    items: [
      {
        id: "remote-confirmed-input:c-cold-cache",
        type: "userMessage",
        clientId: "c-cold-cache",
        remotePendingInput: true,
        remoteConfirmedInput: true,
        content: [{ type: "text", text: "冷启动缓存恢复的提问" }],
      },
    ],
  };
  const coldReconcile = receiptMod.reconcileConfirmedMessages([], [liveWindowTurn, coldRestoredTurn], {
    threadId: "th-cold-1",
    knownTurnIds: null,
    hasOlder: false,
  });
  assert.equal(
    coldReconcile.turns.some(t => (t.items ?? []).some(it => it.id === "remote-confirmed-input:c-cold-cache")),
    true,
    "未命中当前 eligibleConfirmed 的缓存恢复 remoteConfirmedInput 条目必须原样保留",
  );
  const secondReconcile = orderReceipt.getState().reconcileOwnerTurns("main", [liveWindowTurn], {
    threadId: "th-order-1",
    knownTurnIds: fullAuthoritativeOrder,
    hasOlder: false,
  });
  assert.equal(
    receiptMod.isReconciledTurnsReusable(secondReconcile.turns, orderConfirmedRef, {
      threadId: "th-order-1",
      hasOlder: false,
      knownTurnIds: ["t-old-out-of-window", "t-live-1"],
    }),
    true,
    "knownTurnIds 内容等价的新数组引用应可安全复用",
  );
  assert.equal(
    receiptMod.isReconciledTurnsReusable(secondReconcile.turns, orderConfirmedRef, {
      threadId: "th-order-1",
      hasOlder: false,
      knownTurnIds: null,
    }),
    false,
    "knownTurnIds 反向清空时同样不得误复用旧盖章结果",
  );

  // 回归（三模型验收 Neon #2 / Carbon #5）：WorkspaceRootApp 卸载必须 dispose transcriptProjectionCache，且惰性订阅兼顾 StrictMode
  const { readFileSync } = await import("node:fs");
  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootAppSrc,
    /transcriptProjectionCacheRef\.current\?\.dispose\(\)/,
    "WorkspaceRootApp 卸载清理必须调用 transcriptProjectionCacheRef.current?.dispose() 退订全局淘汰监听",
  );
  const mockListeners = new Set();
  const lifecycleCache = projCacheMod.createTranscriptProjectionCache(8, {
    subscribeEviction: listener => {
      mockListeners.add(listener);
      return () => mockListeners.delete(listener);
    },
  });
  assert.equal(mockListeners.size, 0, "创建投影缓存须惰性订阅，避免 StrictMode 双构造泄漏孤儿监听");
  lifecycleCache.project({
    authEpoch: 1,
    creating: false,
    threadId: "th-life-1",
    turns: [liveWindowTurn],
    projectOptions: { threadId: "th-life-1" },
  });
  assert.equal(mockListeners.size, 1, "首次 project() 须惰性注册淘汰监听");
  assert.equal(lifecycleCache.size(), 1);
  lifecycleCache.dispose();
  assert.equal(mockListeners.size, 0, "dispose() 必须退订全局淘汰监听");
  assert.equal(lifecycleCache.size(), 0, "dispose() 必须清空缓存条目");
  // StrictMode 双跑后再次 project() 须自愈重订并继续响应淘汰
  lifecycleCache.project({
    authEpoch: 1,
    creating: false,
    threadId: "th-life-2",
    turns: [liveWindowTurn],
    projectOptions: { threadId: "th-life-2" },
  });
  assert.equal(mockListeners.size, 1, "dispose() 后再次 project() 须自动重新订阅淘汰监听（兼容 StrictMode）");
  for (const fn of mockListeners) fn(["th-life-2"]);
  assert.equal(lifecycleCache.size(), 0, "自愈重订后应正常响应会话淘汰并清理条目");
  lifecycleCache.dispose();

  // 回归（MUST-R2-1）：其他会话存在 confirmedMessages 时，新建会话 th-new 空数组不可盖章误复用，避免吞掉 createdHandoverTurn 首帧
  const handoverReceipt = receiptMod.createReceiptStore();
  handoverReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-other-existing",
    threadId: "th-other",
    turnId: "t-other-1",
    status: "confirmed",
    nativeMatched: true,
    settled: true,
    confirmationOrder: 1,
    text: "其他会话历史提问",
  });
  const newThreadReconcile = handoverReceipt.getState().reconcileOwnerTurns("main", [], {
    threadId: "th-new",
    hasOlder: false,
  });
  const confirmedAllWithOther = handoverReceipt.getState().owners.main.confirmedMessages;
  assert.equal(
    receiptMod.isReconciledTurnsReusable(newThreadReconcile.turns, confirmedAllWithOther, { threadId: "th-new", hasOlder: false }),
    false,
    "当前会话 scopedConfirmed 为空时，reconcileOwnerTurns 返回的空数组绝不可命中 WeakMap 复用",
  );
  const seedTurn = {
    id: "seed-handover-turn-1",
    status: "inProgress",
    items: [
      { id: "seed-u-1", type: "userMessage", content: [{ type: "text", text: "新建会话首条提问" }] },
      { id: "seed-r-1", type: "reasoning", status: "inProgress", summary: ["正在思考"] },
    ],
  };
  const projectedNewHandover = viewMod.projectTurnsToTranscript(newThreadReconcile.turns, {
    backend: "codex",
    threadId: "th-new",
    hasOlder: false,
    confirmedMessages: confirmedAllWithOther,
    createdHandoverTurn: seedTurn,
  });
  assert.equal(projectedNewHandover.length, 2, "新建会话空数组传入 createdHandoverTurn 时必须渲染首帧交接轮（用户气泡+思考态）");
  assert.equal(projectedNewHandover[0]?.role, "user");
  assert.equal(projectedNewHandover[0]?.text, "新建会话首条提问");

  // 回归（MUST-R2-2 场景 A）：Codex >40 步截断摘要真实轮首轮补插 pendingSteering 后，记录晋升 nativeMatched/settled 再重投影不得沉底
  const partialSummaryReceipt = receiptMod.createReceiptStore();
  partialSummaryReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-steer-summary",
    threadId: "th-partial-summary",
    turnId: "t-summary-1",
    status: "confirmed",
    pendingSteering: true,
    nativeMatched: false,
    settled: false,
    confirmationOrder: 1,
    text: "中间引导气泡",
  });
  const summaryRealTurn = {
    id: "t-summary-1",
    status: "completed",
    itemsComplete: false,
    itemsView: "summary",
    items: [
      { id: "u-sum-1", type: "userMessage", content: [{ type: "text", text: "首问" }] },
      { id: "a-sum-1", type: "agentMessage", text: "最终答复" },
    ],
  };
  const summaryPass1 = partialSummaryReceipt.getState().reconcileOwnerTurns("main", [summaryRealTurn], {
    threadId: "th-partial-summary",
    hasOlder: false,
  });
  assert.equal(summaryPass1.preservedClientMessageIds.includes("c-steer-summary"), true, "首轮补插进真实轮的桥接引导仍须准确记入 preservedClientMessageIds");
  // 随后记录晋升为 nativeMatched: true, settled: true（已落盘收编进截断空洞，非待生效）
  partialSummaryReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-steer-summary",
    threadId: "th-partial-summary",
    turnId: "t-summary-1",
    nativeId: "u-steer-native-1",
    status: "confirmed",
    pendingSteering: undefined,
    nativeMatched: true,
    settled: true,
    confirmationOrder: 1,
    text: "中间引导气泡",
  });
  const projectedSummaryAfterPromote = viewMod.projectTurnsToTranscript(summaryPass1.turns, {
    backend: "codex",
    threadId: "th-partial-summary",
    hasOlder: false,
    confirmedMessages: partialSummaryReceipt.getState().getConfirmedMessagesForThread("main", "th-partial-summary"),
  });
  assert.deepEqual(
    projectedSummaryAfterPromote.map(it => it.text),
    ["首问", "最终答复"],
    "截断摘要真实轮内曾补插的合成桥接引导在记录晋升后重投影必须剥离，严禁沉底滞留在最终答复下方",
  );

  // 回归（MUST-R2-2 场景 B）：t-native-1 残留桥接副本后，另一真实轮 t-native-2 携带真正原生引导到达，重投影不得错删真原生引导且仅显 1 次
  const crossTurnReceipt = receiptMod.createReceiptStore();
  crossTurnReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-steer-cross",
    threadId: "th-cross-turn",
    turnId: "t-native-1",
    status: "confirmed",
    pendingSteering: true,
    nativeMatched: false,
    settled: false,
    confirmationOrder: 1,
    text: "跨轮落地的引导",
  });
  const tNative1 = {
    id: "t-native-1",
    status: "completed",
    items: [
      { id: "u-n1", type: "userMessage", content: [{ type: "text", text: "第一轮提问" }] },
      { id: "a-n1", type: "agentMessage", text: "第一轮答复" },
    ],
  };
  const crossPass1 = crossTurnReceipt.getState().reconcileOwnerTurns("main", [tNative1], {
    threadId: "th-cross-turn",
    hasOlder: false,
  });
  const tNative2WithRealSteer = {
    id: "t-native-2",
    status: "completed",
    items: [
      { id: "u-n2-native-steer", type: "userMessage", clientId: "c-steer-cross", content: [{ type: "text", text: "跨轮落地的引导" }] },
      { id: "a-n2", type: "agentMessage", text: "第二轮答复" },
    ],
  };
  const projectedCrossTurn = viewMod.projectTurnsToTranscript([...crossPass1.turns, tNative2WithRealSteer], {
    backend: "codex",
    threadId: "th-cross-turn",
    hasOlder: false,
    confirmedMessages: crossTurnReceipt.getState().getConfirmedMessagesForThread("main", "th-cross-turn"),
  });
  const crossTexts = projectedCrossTurn.map(it => it.text);
  assert.deepEqual(
    crossTexts,
    ["第一轮提问", "第一轮答复", "跨轮落地的引导", "第二轮答复"],
    "真实轮 t-native-2 携带真正原生引导到达后，t-native-1 残留桥接副本须被剥离，真原生引导须保留在 t-native-2 且全会话仅显示 1 次",
  );
  const realSteerItem = projectedCrossTurn.find(it => it.role === "user" && it.text === "跨轮落地的引导");
  assert.equal(realSteerItem?.turnId, "t-native-2", "保留的引导必须归属于携带真正原生消息的 t-native-2");

  // 回归（Helium R-1）：前置剥离合成桥接项时，若 receiptStore 匹配的是瘦记录（仅 text/content 或无 text/content/item），重对账须保留原桥接项富字段与正文
  const richBridgeTurn = {
    id: "remote-confirmed-turn:c-rich-1",
    status: "completed",
    remoteConfirmedTurn: true,
    items: [
      {
        id: "remote-confirmed-input:c-rich-1",
        type: "userMessage",
        clientId: "c-rich-1",
        remotePendingInput: true,
        remoteConfirmedInput: true,
        remoteConfirmedBridgeItem: true,
        content: [
          { type: "text", text: "看附件" },
          { type: "image", url: "/api/images/rich-1" },
        ],
        remoteImages: [{ source: "pic.png", url: "/api/images/rich-1" }],
        fileAttachments: [{ name: "a.ts", path: "src/a.ts" }],
        quotes: [{ label: "src/a.ts:1" }],
        skills: [{ name: "demo-skill", path: ".agents/skills/demo" }],
      },
    ],
  };
  const thinWithTextOnly = [
    {
      clientMessageId: "c-rich-1",
      threadId: "th-rich-1",
      status: "confirmed",
      confirmationOrder: 1,
      text: "看附件",
      content: [{ type: "text", text: "看附件" }],
    },
  ];
  const richReconciled1 = receiptMod.reconcileConfirmedMessages(thinWithTextOnly, [liveWindowTurn, richBridgeTurn], {
    threadId: "th-rich-1",
    hasOlder: false,
  });
  const richItem1 = richReconciled1.turns.flatMap(t => t.items ?? []).find(it => it.clientId === "c-rich-1");
  assert.ok(richItem1, "瘦记录重对账后仍须保留桥接项");
  assert.deepEqual(
    (richItem1.content ?? []).map(c => c.type),
    ["text", "image"],
    "瘦记录重对账不得丢失原桥接项的 image content 节点",
  );
  assert.equal(richItem1.remoteImages?.length, 1, "瘦记录重对账不得丢失 remoteImages");
  assert.equal(richItem1.fileAttachments?.length, 1, "瘦记录重对账不得丢失 fileAttachments");
  assert.equal(richItem1.quotes?.length, 1, "瘦记录重对账不得丢失 quotes");
  assert.equal(richItem1.skills?.length, 1, "瘦记录重对账不得丢失 skills");

  // 瘦记录无 text/content/item 兜底路径同样不得退化为空白气泡 content: []
  const thinEmptyRecord = [{ clientMessageId: "c-rich-1", threadId: "th-rich-1", status: "confirmed", confirmationOrder: 1 }];
  const richReconciled2 = receiptMod.reconcileConfirmedMessages(thinEmptyRecord, [liveWindowTurn, richBridgeTurn], {
    threadId: "th-rich-1",
    hasOlder: false,
  });
  const richItem2 = richReconciled2.turns.flatMap(t => t.items ?? []).find(it => it.clientId === "c-rich-1");
  assert.ok(richItem2 && (richItem2.content ?? []).length === 2, "无 text/content/item 瘦记录重对账须保留原桥接项正文与图片，不得退化为空气泡");

  // 回归（Neon M-1）：带首尾空白的 threadId 在 recordConfirmedMessage / reconcileConfirmedMessages / projectTurnsToTranscript 中须统一 trim 口径
  const trimReceipt = receiptMod.createReceiptStore();
  trimReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-trim-1",
    threadId: "  th-trim-1  ",
    status: "confirmed",
    confirmationOrder: 1,
    text: "空白规范化提问",
  });
  const trimRes = trimReceipt.getState().reconcileOwnerTurns("main", [], { threadId: "th-trim-1", hasOlder: false });
  assert.equal(trimRes.turns.length, 1, "record.threadId 经 trim 后须正常参与 reconcileOwnerTurns");
  assert.equal(
    receiptMod.isReconciledTurnsReusable(trimRes.turns, trimReceipt.getState().owners.main.confirmedMessages, { threadId: "  th-trim-1  ", hasOlder: false }),
    true,
    "入参 threadId 带首尾空白时同样应归一化命中 WeakMap",
  );

  // 回归（Helium R-5 / Neon #4）：冷切回曾被驱逐出 liveByThreadId 的会话执行 reconcileOwnerTurns 时，pruneConfirmed 不得在 ingestTurnsPatch 入池前误裁该目标会话旧已落定记录
  const coldLiveMap = { "th-cold-reopen": true };
  const coldReceipt = receiptMod.createReceiptStore({ getLiveThreadMap: () => coldLiveMap });
  coldReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-cold-old-keep",
    threadId: "th-cold-reopen",
    turnId: "t-cold-1b",
    status: "confirmed",
    nativeMatched: true,
    settled: true,
    confirmationOrder: 2,
    text: "冷会话受保护早期记录",
  });
  for (let i = 0; i < 256; i += 1) {
    coldReceipt.getState().recordConfirmedMessage("main", {
      clientMessageId: `c-other-settled-${i}`,
      threadId: `th-other-settled-${i}`,
      turnId: `t-other-${i}`,
      status: "confirmed",
      nativeMatched: true,
      settled: true,
      confirmationOrder: 10 + i,
      text: `其他已离池记录-${i}`,
    });
  }
  // 模拟 th-cold-reopen 驱逐前尚有 1 条未晋升记录，随后会话被驱逐出驻留池；用户冷切回时在 ingestTurnsPatch 入池前先触发 reconcileOwnerTurns
  coldReceipt.getState().recordConfirmedMessage("main", {
    clientMessageId: "c-cold-promote-2",
    threadId: "th-cold-reopen",
    turnId: "t-cold-2",
    status: "confirmed",
    nativeMatched: false,
    settled: false,
    confirmationOrder: 500,
    text: "冷会话待晋升记录",
  });
  delete coldLiveMap["th-cold-reopen"];
  assert.equal(
    coldReceipt.getState().owners.main.confirmedMessages.some(r => r.clientMessageId === "c-cold-old-keep"),
    true,
    "前置校验：进入 reconcileOwnerTurns 前旧记录须仍在 confirmedMessages 中",
  );
  coldReceipt.getState().reconcileOwnerTurns(
    "main",
    [
      {
        id: "t-cold-2",
        status: "completed",
        items: [{ id: "u-cold-2", type: "userMessage", clientId: "c-cold-promote-2", content: [{ type: "text", text: "冷会话待晋升记录" }] }],
      },
    ],
    { threadId: "th-cold-reopen", hasOlder: false },
  );
  const coldRemainingIds = new Set(coldReceipt.getState().owners.main.confirmedMessages.map(r => r.clientMessageId));
  assert.equal(coldRemainingIds.has("c-cold-old-keep"), true, "冷切回尚未重新入驻 liveByThreadId 的当前对账会话记录必须受 pruneConfirmed 保护");
});
