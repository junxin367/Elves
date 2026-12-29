import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();
const runtime = file => importWorkspaceModule(`apps/elves-workspace/src/workspace/runtime/${file}.ts`);
const { createAuthController } = await runtime("authController");
const { createWorkspaceEventsBridge } = await runtime("eventsBridge");
const { createReceiptStore, buildReceiptTargetKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");

test("本机 401：同身份仅续签一次并保留现场，设备重新创建后清除旧数据", async () => {
  const receiptStore = createReceiptStore();
  const liveStore = createThreadLiveStore();
  let renewals = 0;
  let createdAtMs = 1;
  const resets = [];
  const auth = createAuthController({
    receiptStore,
    threadLiveStore: liveStore,
    transport: {
      isElvesClient: () => true,
      recoverNativeAuthentication: async () => {
        renewals++;
      },
      requestJson: async path => {
        assert.equal(path, "/api/session");
        return { device: { id: "desktop", createdAtMs } };
      },
    },
    onAfterAuthReset: context => resets.push(context.reason),
  });
  await auth.connectSession();
  receiptStore.getState().setPending("main", { clientMessageId: "msg", receiptId: "receipt", threadId: "a", state: "unknown" });
  liveStore.getState().ingestStatus("a", { status: "inProgress" });
  const before = receiptStore.getState();
  const live = liveStore.getState().byThreadId.a;
  const bridge = createWorkspaceEventsBridge({ receiptStore, threadLiveStore: liveStore, onUnauthorized: auth.handleUnauthorized });
  bridge.receive({ method: "remote/unauthorized" });
  await auth.handleUnauthorized();
  assert.equal(renewals, 1);
  assert.deepEqual(resets, []);
  assert.equal(receiptStore.getState().getPendingForTarget("main", buildReceiptTargetKey({ threadId: "a" })).receiptId, "receipt");
  assert.equal(receiptStore.getState().authEpoch, before.authEpoch);
  assert.equal(liveStore.getState().byThreadId.a, live);
  createdAtMs++;
  await auth.recoverNativeAuth();
  assert.deepEqual(resets, ["auth-changed"]);
  assert.equal(receiptStore.getState().owners.main, undefined);
  assert.equal(liveStore.getState().byThreadId.a, undefined);
  auth.dispose();
});

test("续签代次隔离：忽略旧 HTTP 结果和迟到的 401，核实身份前不派发新写操作", async () => {
  const { createHostBridgedTransport } = await runtime("runtimeTransport");
  const requests = [];
  const generation = new AbortController();
  let unauthorized = 0;
  const transport = createHostBridgedTransport({
    hostApi: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
    getRequestSignal: () => generation.signal,
    isRenewing: () => generation.signal.aborted,
    onUnauthorized: () => unauthorized++,
  });
  const reads = [transport.request("/api/read/thread"), transport.request("/api/read/history")];
  generation.abort();
  requests[0].resolve({ thread: { id: "old" } });
  requests[1].reject(Object.assign(new Error("expired"), { code: 401 }));
  for (const result of await Promise.allSettled(reads)) assert.equal(result.reason.name, "AbortError");
  await assert.rejects(transport.action("send", {}), error => error.notSubmitted);
  assert.equal(unauthorized, 0);
  assert.equal(requests.length, 2);
});

test("重新读取会话发现设备已换代时，旧请求和旧事件订阅同时失效", async () => {
  let createdAtMs = 1;
  const auth = createAuthController({
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    transport: { requestJson: async () => ({ device: { id: "desktop", createdAtMs } }) },
  });
  await auth.connectSession();
  const old = auth.getRequestSignal();
  createdAtMs++;
  await auth.connectSession();
  assert.equal(old.aborted, true);
  assert.equal(auth.getRequestSignal().aborted, false);
  assert.equal(auth.getState().authScope, '["desktop",2]');
  auth.dispose();
});

test("续签被登出打断时解除冻结，迟到的原生成功不能重新登录", async () => {
  const gate = Promise.withResolvers();
  const auth = createAuthController({
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    transport: {
      isElvesClient: () => true,
      recoverNativeAuthentication: () => gate.promise,
      requestJson: async () => ({ device: { id: "desktop", createdAtMs: 1 } }),
    },
  });
  await auth.connectSession();
  const renewal = auth.recoverNativeAuth();
  await auth.logout();
  gate.resolve();
  assert.equal(await renewal, null);
  assert.equal(auth.isRenewing(), false);
  assert.equal(auth.getState().authenticated, false);
  auth.dispose();
});

test("手动重连与本机续签并发时只在新 Cookie 写回后核实一次身份", async () => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const auth = createAuthController({
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    transport: {
      isElvesClient: () => true,
      recoverNativeAuthentication: () => gate.promise,
      requestJson: async () => {
        reads++;
        return { device: { id: "desktop", createdAtMs: 1 } };
      },
    },
  });
  await auth.connectSession();
  const renewal = auth.recoverNativeAuth();
  const manual = auth.connectSession();
  assert.equal(reads, 1);
  gate.resolve();
  assert.equal(await manual, await renewal);
  assert.equal(reads, 2);
  auth.dispose();
});

test("核对发送回执时拒绝错配 requestId，不把旧操作当成已送达", async () => {
  const { createComposerController } = await runtime("composerController");
  const receiptStore = createReceiptStore();
  receiptStore.getState().setPending("main", { clientMessageId: "m", threadId: "a", state: "unknown", receiptId: "expected" });
  const composer = createComposerController({
    receiptStore,
    transport: { requestJson: async () => ({ requestId: "unrelated", state: "completed", result: { ok: true } }) },
  });
  const outcome = await composer.pollPendingReceipt("main", "expected");
  assert.equal(outcome.state, "unknown");
  assert.equal(receiptStore.getState().getPendingForTarget("main", buildReceiptTargetKey({ threadId: "a" })).receiptId, "expected");
  composer.dispose();
});

for (const action of ["send", "steerQueued"]) {
  test(`${action} 迟到回执不得清除同一消息的新一轮回执`, async () => {
    const { createConversationRuntimeBundle } = await runtime("conversationRuntimeIndex");
    const receiptStore = createReceiptStore();
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const opts = { receiptStore, threadLiveStore: createThreadLiveStore() };
    const bundle = createConversationRuntimeBundle({
      composer: opts,
      approval: opts,
      transport: {
        requestJson: async path => {
          if (action === "send" && path.startsWith("/api/receipts/")) throw Object.assign(new Error("missing"), { code: 404 });
          started.resolve();
          return gate.promise;
        },
      },
    });
    const set = receiptId => receiptStore.getState().setPending("main", { action, clientMessageId: "m", threadId: "a", state: "unknown", receiptId });
    set("old");
    const read = bundle.recoverReceipts();
    await started.promise;
    set("new");
    gate.resolve(
      action === "send" ? { threadId: "a", clientUserMessageId: "m", confirmed: true, deliveryState: "accepted" } : { requestId: "old", state: "failed" },
    );
    await read;
    assert.equal(receiptStore.getState().getPendingForTarget("main", buildReceiptTargetKey({ threadId: "a" }))?.receiptId, "new");
    bundle.dispose();
  });
}

test("队列操作已确认而权威队列读取失败时，下次只补读一次，不丢核对任务", async () => {
  const { createApprovalController } = await runtime("approvalController");
  const calls = [];
  const threadLiveStore = createThreadLiveStore();
  const controller = createApprovalController({
    threadLiveStore,
    receiptStore: createReceiptStore(),
    transport: {
      randomId: () => "queued",
      requestJson: async path => {
        calls.push(path);
        if (path === "/api/action/removeQueued") return { state: "unknown" };
        if (path === "/api/receipts/queued") return { state: "completed", result: { ok: true, threadId: "a", messageId: "old" } };
        if (calls.length === 3) throw new Error("busy");
        return { queuedMessages: [{ id: "latest" }] };
      },
    },
  });
  await controller.removeQueuedMessage("main", "a", "old");
  await controller.recoverPendingActions();
  await controller.recoverPendingActions();
  await controller.recoverPendingActions();
  assert.deepEqual(calls, ["/api/action/removeQueued", "/api/receipts/queued", "/api/read/queue", "/api/read/queue"]);
  assert.equal(threadLiveStore.getState().byThreadId.a.queue.messages[0].id, "latest");
  controller.dispose();
});

test("重连并发核对原发送、审批、排队和压缩回执，404 只读 sendState，不重发", async () => {
  const { createConversationRuntimeBundle } = await runtime("conversationRuntimeIndex");
  const receiptStore = createReceiptStore();
  const threadLiveStore = createThreadLiveStore();
  const stores = { receiptStore, threadLiveStore };
  const calls = [];
  const submitted = [];
  let ids = 0;
  const bundle = createConversationRuntimeBundle({
    auth: stores,
    approval: stores,
    composer: stores,
    conversation: stores,
    transport: {
      randomId: () => `r${++ids}`,
      requestJson: async (path, body, opts) => {
        calls.push(path);
        if (path.startsWith("/api/action/")) {
          submitted.push(opts.idempotencyKey);
          return { state: "unknown" };
        }
        if (path === "/api/receipts/send") throw Object.assign(new Error("missing"), { code: 404 });
        if (path === "/api/read/sendState") return { ...body, confirmed: true, deliveryState: "queued" };
        if (path === "/api/read/queue") return { threadId: "a", queuedMessages: [{ id: "new" }] };
        if (path === "/api/read/thread") return { thread: { id: "a", status: "idle", requests: [], queuedMessages: [{ id: "new" }] } };
        if (path === "/api/read/history") return { threadId: "a", data: [] };
        if (path === `/api/receipts/${submitted[1]}`) return { state: "completed", result: { ok: true, threadId: "a", messageId: "old" } };
        return { state: "completed", result: { ok: true, compaction: { state: "running" } } };
      },
    },
  });
  await bundle.approval.submitApproval("main", "a", { id: "approval", method: "commandExecution" }, { decision: "accept" });
  await bundle.approval.removeQueuedMessage("main", "a", "old");
  await bundle.conversation.triggerCompaction("a");
  receiptStore.getState().setPending("main", { clientMessageId: "msg", receiptId: "send", threadId: "a", state: "unknown" });
  calls.length = 0;
  await Promise.all([bundle.recoverReceipts(), bundle.recoverReceipts()]);
  assert.equal(submitted.length, 3);
  assert.deepEqual(
    calls.sort(),
    [
      "/api/read/history",
      "/api/read/queue",
      "/api/read/sendState",
      "/api/read/thread",
      ...submitted.map(id => `/api/receipts/${id}`),
      "/api/receipts/send",
    ].sort(),
  );
  assert.equal(receiptStore.getState().getPendingForTarget("main", buildReceiptTargetKey({ threadId: "a" })), null);
  assert.equal(threadLiveStore.getState().byThreadId.a.queue.messages[0].id, "new");
  assert.equal(bundle.conversation.getCompactionRecord("a").state, "running");
  bundle.dispose();
});

test("同一传输的两个窗口独立核对消费进度，单窗抛错不重放写操作或拖住另一窗口", async () => {
  const { createWorkspaceRecovery } = await runtime("workspaceRecovery");
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const reads = [[], []];
  const windows = reads.map(list =>
    createWorkspaceRecovery({
      visible: () => true,
      targets: () => ["a", "side"],
      stale() {},
      diagnostic() {},
      refreshWorkspace: async () => true,
      read: async id => {
        list.push(id);
        await gate;
        return true;
      },
    }),
  );
  const delivered = [[], []];
  for (const seq of [41, 42, 41]) {
    windows.forEach((win, index) =>
      win.deliver({ method: "turn/started", params: { threadId: "a" }, channelEpoch: "e", channelSequence: seq }, () => {
        if (index && seq === 41) throw new Error("consume");
        delivered[index].push(seq);
      }),
    );
  }
  await Promise.resolve();
  assert.deepEqual(reads, [[], ["a"]]);
  assert.deepEqual(delivered, [[41, 42], [42]]);
  assert.equal(windows[0].progress().applied, 42);
  assert.equal(windows[1].progress().received, 42);
  assert.ok(windows[1].progress().applied < 41);
  windows[1].invalidate("a");
  windows[1].invalidate("a");
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [[], ["a", "a"]]);
  assert.equal(windows[1].progress().applied, 42);
});

test("跳号、服务换代、隐藏窗口、失败留待下次核对以及授权切换均有界", async () => {
  const { createWorkspaceRecovery } = await runtime("workspaceRecovery");
  const reads = [];
  let visible = false;
  let ok = false;
  const win = createWorkspaceRecovery({
    visible: () => visible,
    targets: () => ["active", "side"],
    stale() {},
    diagnostic() {},
    refreshWorkspace: async () => true,
    read: async id => {
      reads.push(id);
      return ok;
    },
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const receive = (channelEpoch, channelSequence) => win.deliver({ method: "turn/completed", channelEpoch, channelSequence }, () => {});
  receive("a", 40);
  receive("a", 42);
  await tick();
  assert.deepEqual(reads, []);
  visible = true;
  win.flush();
  await tick();
  assert.deepEqual(reads, ["active", "side"]);
  assert.equal(win.progress().applied, 40);
  ok = true;
  win.flush();
  await tick();
  assert.equal(win.progress().applied, 42);
  receive("b", 1);
  await tick();
  assert.equal(win.progress().applied, 1);
  let staleApplied = false;
  win.deliver({ method: "turn/completed", channelEpoch: "a", channelSequence: 43 }, () => {
    staleApplied = true;
  });
  assert.equal(staleApplied, false);
  assert.equal(win.progress().epoch, "b");
  win.invalidate("hidden");
  win.invalidate("side");
  await Promise.resolve();
  win.reset();
  await tick();
  assert.deepEqual(reads, ["active", "side", "active", "side", "active", "side", "side"]);
  assert.deepEqual(win.progress(), { epoch: "", received: 0, applied: 0, pending: 0, inFlight: 0 });
});

for (const backend of ["codex", "claude", "antigravity"]) {
  test(`${backend} 补读：迟到快照不覆盖新状态，核对队列、用量、历史，分离窗口不切回尾部`, async () => {
    const { createConversationController } = await runtime("conversationController");
    const threadLiveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const id = `${backend}:local:a`;
    const calls = [];
    let historyThread = id;
    const pane = createConversationController({
      threadLiveStore,
      receiptStore,
      initialThreadId: id,
      transport: {
        requestJson: async path => {
          calls.push(path);
          if (path.endsWith("/history")) return { threadId: historyThread, data: [{ id: "turn", items: [] }] };
          assert.equal(path, "/api/read/thread");
          return { thread: { id, status: "idle", requests: [], queuedMessages: [{ id: "q" }], tokenUsage: { total: 10 } } };
        },
      },
    });
    const read = () => pane.reloadThread(id, { recoveryCurrent: () => true });
    const stale = read();
    threadLiveStore.getState().ingestStatus(id, { status: "inProgress" });
    assert.equal((await stale).superseded, true);
    const current = () => threadLiveStore.getState().byThreadId[id];
    assert.equal(current().status, "inProgress");
    historyThread = "other";
    assert.equal((await read()).ok, false);
    assert.equal(current().status, "inProgress");
    assert.equal(current().turns.length, 0);
    historyThread = id;
    assert.equal((await read()).ok, true);
    assert.equal(current().thread.tokenUsage.total, 10);
    assert.equal(current().turns[0].id, "turn");
    assert.equal(current().queue.messages[0].id, "q");
    threadLiveStore.getState().setWindowMode(id, { windowMode: "detached", anchorTurnId: "turn" });
    calls.length = 0;
    await read();
    assert.deepEqual(calls, ["/api/read/thread"]);
    assert.equal(current().windowMode, "detached");
    pane.dispose();
  });
}
