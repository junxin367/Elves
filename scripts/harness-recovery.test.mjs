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

test("OPT-032: 单遍 UTF-8 计数精确等价 TextEncoder，未变轮次/相同快照跳过重复 JSON.stringify 与双重 UTF-8 遍历", async () => {
  const { computeUtf8ByteLength, createTranscriptCache, createReadCache } = await import("../assets/harness/recovery-store.js");

  for (const sample of [
    "",
    "ascii-only-12345",
    "简体中文与代码块 ```ts\nconst x = 1;\n```",
    "表情符号 🚀🔥🧪 与混合字符",
    "孤立代理对 \uD800 尾部 \uDC00 中间 \uD83D\uDE80",
  ]) {
    assert.equal(computeUtf8ByteLength(sample), new TextEncoder().encode(sample).length);
  }

  const turns = Array.from({ length: 160 }, (_, idx) => ({
    id: `turn-${idx + 1}`,
    status: "completed",
    items: [
      { id: `u-${idx + 1}`, type: "userMessage", text: `第 ${idx + 1} 轮提问：${"检查长会话序列化开销 ".repeat(120)}` },
      { id: `a-${idx + 1}`, type: "agentMessage", text: `第 ${idx + 1} 轮回答：${"包含多段代码与说明内容 ".repeat(480)}` },
    ],
  }));

  let largeStringifyCalls = 0;
  let textEncoderCalls = 0;
  const origStringify = JSON.stringify;
  const origEncode = TextEncoder.prototype.encode;
  JSON.stringify = function (...args) {
    const out = origStringify.apply(this, args);
    if (typeof out === "string" && out.length > 5000) {
      largeStringifyCalls += 1;
    }
    return out;
  };
  TextEncoder.prototype.encode = function (...args) {
    textEncoderCalls += 1;
    return origEncode.apply(this, args);
  };

  try {
    const cache = createTranscriptCache({ maxBytes: 8 * 1024 * 1024, maxTurns: 250 });
    const first = cache.put("dev-1", "thread-long", {
      turns,
      turnsRev: 10,
      olderCursor: null,
      sessionPlan: null,
      transcriptEvents: [],
    });
    assert.ok(first, "首次提交 160 轮长会话应成功写入缓存");
    const callsAfterFirst = largeStringifyCalls;
    assert.equal(callsAfterFirst, 160, "首次按轮次记忆化序列化 160 轮");
    assert.equal(textEncoderCalls, 0, "单遍 UTF-8 计数应完全消除 TextEncoder.encode 临时内存分配");

    // 相同 turnsRev / 相同轮次引用重复提交：0 次大对象 JSON.stringify
    const second = cache.put("dev-1", "thread-long", {
      turns,
      turnsRev: 10,
      olderCursor: null,
      sessionPlan: null,
      transcriptEvents: [],
    });
    assert.ok(second);
    assert.equal(largeStringifyCalls, callsAfterFirst, "未变快照重复提交必须跳过全部轮次 JSON.stringify");

    // 仅追加 1 轮新回复（160 -> 161 轮）：历史 160 轮全部命中 WeakMap 记忆化，仅新增轮次执行 1 次序列化
    const nextTurns = [
      ...turns,
      {
        id: "turn-161",
        status: "completed",
        items: [{ id: "a-161", type: "agentMessage", text: "新增第 161 轮：".concat("增量回复文本 ".repeat(900)) }],
      },
    ];
    cache.put("dev-1", "thread-long", {
      turns: nextTurns,
      turnsRev: 11,
      olderCursor: null,
      sessionPlan: null,
      transcriptEvents: [],
    });
    assert.equal(largeStringifyCalls, callsAfterFirst + 1, "追加单轮时不得重跑前 160 轮历史 JSON.stringify");

    const restored = cache.get("dev-1", "thread-long");
    assert.equal(restored.turns.length, 161);
    assert.equal(restored.turns[160].id, "turn-161");
  } finally {
    JSON.stringify = origStringify;
    TextEncoder.prototype.encode = origEncode;
  }
});

test("OPT-032: 切离 >=2MB 长会话首屏前零同步全量序列化，A->B->A 经叠加层零读旧，删会话/换授权立即撤销且 pagehide 兜底刷盘", async () => {
  const { createConversationController } = await runtime("conversationController");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { transcriptCache } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");
  const { createReadCache, createTranscriptCache } = await import("../assets/harness/recovery-store.js");

  // 构造轻量内存 IndexedDB 桩供 createReadCache 验证 pendingWrites 叠加层与异步落盘
  function makeMemoryIndexedDb() {
    const dbs = new Map();
    return {
      open(name) {
        const req = {};
        queueMicrotask(() => {
          let db = dbs.get(name);
          if (!db) {
            const stores = new Map();
            db = {
              stores,
              objectStoreNames: { contains: k => stores.has(k) },
              createObjectStore: k => {
                const map = new Map();
                stores.set(k, map);
                return {};
              },
              close() {},
              transaction(names) {
                const tx = {
                  oncomplete: null,
                  onerror: null,
                  onabort: null,
                  abort() {
                    queueMicrotask(() => tx.onabort?.());
                  },
                  objectStore(storeName) {
                    const map = stores.get(storeName);
                    return {
                      get(k) {
                        const r = {};
                        queueMicrotask(() => {
                          r.result = map.get(k);
                          r.onsuccess?.();
                        });
                        return r;
                      },
                      getAll() {
                        const r = {};
                        queueMicrotask(() => {
                          r.result = [...map.values()];
                          r.onsuccess?.();
                        });
                        return r;
                      },
                      put(v, k) {
                        map.set(k, v);
                      },
                      delete(k) {
                        map.delete(k);
                      },
                      clear() {
                        map.clear();
                      },
                    };
                  },
                };
                queueMicrotask(() => {
                  queueMicrotask(() => tx.oncomplete?.());
                });
                return tx;
              },
            };
            dbs.set(name, db);
            req.result = db;
            req.onupgradeneeded?.();
          }
          req.result = db;
          req.onsuccess?.();
        });
        return req;
      },
    };
  }

  const memReadCache = createReadCache({ indexedDB: makeMemoryIndexedDb() });
  const scope = '["dev-opt032",1]';
  await memReadCache.activate(scope);
  transcriptCache.clear();

  const heavyTurns = Array.from({ length: 160 }, (_, idx) => ({
    id: `heavy-${idx + 1}`,
    status: "completed",
    items: [
      { id: `hu-${idx + 1}`, type: "userMessage", text: `用户长输入 ${idx + 1}：` + "性能优化数据核验 ".repeat(140) },
      { id: `ha-${idx + 1}`, type: "agentMessage", text: `助手长输出 ${idx + 1}：` + "虚拟列表与缓存序列化非阻塞 ".repeat(520) },
    ],
  }));

  const threadLiveStore = createThreadLiveStore({ maxRetainedThreads: 4 });
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  const sessionStore = useSessionStore;
  sessionStore.getState().reset();
  sessionStore.getState().syncFromCoreState({
    authenticated: true,
    deviceId: "dev-opt032",
    authScope: scope,
    selectedThreadId: "thread-A",
    transportConnected: true,
  });

  threadLiveStore.getState().putLiveSnapshot("thread-A", {
    thread: { id: "thread-A", backend: "codex", status: { type: "idle" } },
    turns: heavyTurns,
    syncState: "live",
  });

  let bHistoryGate = Promise.withResolvers();
  const ctrl = createConversationController({
    threadLiveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    readCache: memReadCache,
    initialThreadId: "thread-A",
    liveThreadLimit: () => 4,
    transport: {
      getAuthScope: () => scope,
      requestJson: async (reqPath, body) => {
        if (reqPath === "/api/read/thread") {
          return { thread: { id: body.threadId, status: "idle", requests: [], queuedMessages: [] } };
        }
        if (reqPath === "/api/read/history") {
          if (body.threadId === "thread-B") await bHistoryGate.promise;
          return {
            threadId: body.threadId,
            data:
              body.threadId === "thread-A"
                ? heavyTurns
                : [{ id: "b-1", status: "completed", items: [{ id: "bm-1", type: "agentMessage", text: "新会话首屏" }] }],
          };
        }
        return { ok: true };
      },
    },
  });

  // 监测切会话到新会话首屏前的长会话 JSON.stringify 调用（匹配真实 heavy-1..heavy-160 大载荷，杜绝过滤词失配假绿）
  let preFirstScreenStringifyCount = 0;
  let totalHeavyStringifyCount = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = function (...args) {
    const res = origStringify.apply(this, args);
    if (typeof res === "string" && res.length > 4_000 && res.includes("heavy-")) {
      totalHeavyStringifyCount += 1;
      if (trackingPreFirstScreen) preFirstScreenStringifyCount += 1;
    }
    return res;
  };
  let trackingPreFirstScreen = true;

  let switchStartMs = performance.now();
  let switchBlockElapsedMs = 0;
  try {
    const selectPromise = ctrl.selectAndLoadThread("thread-B");
    switchBlockElapsedMs = performance.now() - switchStartMs;
    assert.ok(switchBlockElapsedMs <= 8, `切出 >=2MB 长会话同步阻塞必须 <= 8ms（实测 ${switchBlockElapsedMs.toFixed(2)}ms）`);
    assert.equal(preFirstScreenStringifyCount, 0, "新会话首屏完成前严禁同步执行长会话全量 JSON.stringify");

    bHistoryGate.resolve();
    await selectPromise;
    assert.equal(preFirstScreenStringifyCount, 0, "新会话首屏刚落稳瞬间仍不应抢占主线程做大对象序列化");
    trackingPreFirstScreen = false;
    // 验证监控探针真实可命中 heavy- 载荷：显式刷盘触发空闲落盘后，大对象序列化计数必须真实增长 >= 1
    ctrl.flushPendingTranscriptPersists();
    assert.ok(totalHeavyStringifyCount >= 1, `空闲落盘刷盘后 heavy- 序列化计数必须 >= 1（实测 ${totalHeavyStringifyCount}），确认拦截探针真实生效`);
  } finally {
    JSON.stringify = origStringify;
  }

  // 1) A -> B -> A 立刻切回（重新切出挂起空闲落盘）：在空闲落盘尚未触发前，readCache.get 与 transcriptCache.get 均能经叠加层立即读到最新 160 轮快照
  bHistoryGate = Promise.withResolvers();
  bHistoryGate.resolve();
  await ctrl.selectAndLoadThread("thread-A");
  await ctrl.selectAndLoadThread("thread-B");
  const overlayFromReadCache = await memReadCache.get(scope, "transcript", "thread-A");
  assert.ok(overlayFromReadCache, "pendingWrites 叠加层必须在异步落盘前立即可读（A -> B -> A 零读旧）");
  assert.equal(overlayFromReadCache.turns.length, 160);
  const overlayFromTranscriptCache = transcriptCache.get("dev-opt032", "thread-A");
  assert.ok(overlayFromTranscriptCache);
  assert.equal(overlayFromTranscriptCache.turns.length, 160);

  // 1.5) MUST-4 回归：deferPersist:true 暂存 160 轮后，在空闲落盘前因编辑回退覆盖为 0 已完成轮次快照并再次 rememberTranscriptSnapshot，
  // 必须立即取消旧 staged 句柄并释放 readCache.pendingWrites 与 transcriptCache，绝不得滞留陈旧 160 轮快照或泄漏闭包
  const freshReadCache = createReadCache({ indexedDB: makeMemoryIndexedDb() });
  await freshReadCache.activate(scope);
  transcriptCache.clear();
  const ctrlRevert = createConversationController({
    threadLiveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    readCache: freshReadCache,
    initialThreadId: "thread-revert",
    liveThreadLimit: () => 4,
    transport: {
      getAuthScope: () => scope,
      requestJson: async () => ({ ok: true }),
    },
  });
  const putRevertSnapshot = (turns, statusType = "idle") => {
    threadLiveStore.getState().putLiveSnapshot("thread-revert", {
      thread: { id: "thread-revert", backend: "codex", status: { type: statusType } },
      turns,
      syncState: "live",
    });
  };
  putRevertSnapshot(heavyTurns);
  ctrlRevert.rememberTranscriptSnapshot("thread-revert", { deferPersist: true });
  const stagedBeforeRevert = await freshReadCache.get(scope, "transcript", "thread-revert");
  assert.equal(stagedBeforeRevert?.turns?.length, 160, "首次 deferPersist 暂存后应可通过叠加层读到 160 轮");
  // 编辑回退导致仅剩 0 个已完成轮次（1 个进行中轮次）后再次调用 rememberTranscriptSnapshot
  putRevertSnapshot([{ id: "revert-inprog-1", status: "inProgress", items: [{ id: "ru-1", type: "userMessage", text: "重发" }] }], "running");
  ctrlRevert.rememberTranscriptSnapshot("thread-revert", { deferPersist: false });
  assert.equal(
    await freshReadCache.get(scope, "transcript", "thread-revert"),
    null,
    "覆盖为 0 已完成轮次快照后必须释放旧 staged pendingWrites，readCache.get 不得返回陈旧 160 轮",
  );
  assert.equal(transcriptCache.get("dev-opt032", "thread-revert"), null, "覆盖为 0 已完成轮次快照后 transcriptCache 亦不得残留旧 160 轮");
  // 若再次 deferPersist 覆盖为已删除会话或空轮次，同样不得残留旧 pendingWrites
  putRevertSnapshot(heavyTurns);
  ctrlRevert.rememberTranscriptSnapshot("thread-revert", { deferPersist: true });
  putRevertSnapshot([]);
  ctrlRevert.rememberTranscriptSnapshot("thread-revert", { deferPersist: true });
  assert.equal(await freshReadCache.get(scope, "transcript", "thread-revert"), null, "轮次清空后再次 rememberTranscriptSnapshot 必须释放旧 staged");
  // 临时（ephemeral: true）与侧边（viewKind: "side"）会话：即便延迟落盘触发 flushPendingTranscriptPersists 也绝不得写入持久化读缓存
  for (const [tid, extra] of [
    ["thread-ephemeral", { ephemeral: true }],
    ["thread-side", { viewKind: "side" }],
  ]) {
    threadLiveStore.getState().putLiveSnapshot(tid, {
      thread: { id: tid, backend: "codex", status: { type: "idle" }, ...extra },
      turns: heavyTurns,
      syncState: "live",
    });
    ctrlRevert.rememberTranscriptSnapshot(tid, { deferPersist: true });
    ctrlRevert.flushPendingTranscriptPersists();
    assert.equal(await freshReadCache.get(scope, "transcript", tid), null, `${tid} 禁止落盘读缓存`);
  }
  ctrlRevert.dispose();

  // 2) 删除会话立即取消未落盘任务并清除暂存叠加层
  bHistoryGate = Promise.withResolvers();
  bHistoryGate.resolve();
  await ctrl.selectAndLoadThread("thread-A");
  await ctrl.selectAndLoadThread("thread-B");
  ctrl.abortThreadReads("thread-A", "会话已删除");
  await memReadCache.remove(scope, "transcript", "thread-A");
  assert.equal(await memReadCache.get(scope, "transcript", "thread-A"), null, "删除会话后不得残留或复活未落盘快照");
  assert.equal(transcriptCache.get("dev-opt032", "thread-A"), null);

  // 3) pagehide（flushPendingTranscriptPersists）同步刷盘不丢数据
  let flushedSnapshots = [];
  const ctrlFlush = createConversationController({
    threadLiveStore,
    receiptStore,
    sidebarStore,
    sessionStore,
    readCache: memReadCache,
    initialThreadId: "thread-A",
    liveThreadLimit: () => 4,
    persistTranscriptSnapshot: (tid, payload) => {
      flushedSnapshots.push({ tid, count: payload.turns.length });
    },
    transport: {
      getAuthScope: () => scope,
      requestJson: async (_p, body) => ({
        thread: { id: body?.threadId || "thread-B", status: "idle", requests: [], queuedMessages: [] },
        threadId: body?.threadId || "thread-B",
        data: [],
      }),
    },
  });
  await ctrlFlush.selectAndLoadThread("thread-B");
  assert.equal(flushedSnapshots.length, 0);
  ctrlFlush.flushPendingTranscriptPersists();
  assert.equal(flushedSnapshots.length, 1, "pagehide 触发 flushPendingTranscriptPersists 必须立即刷盘");
  assert.equal(flushedSnapshots[0].tid, "thread-A");
  assert.equal(flushedSnapshots[0].count, 160);

  // 4) 换授权（resetForAuthChange）立即撤销未落盘任务
  await ctrlFlush.selectAndLoadThread("thread-A");
  await ctrlFlush.selectAndLoadThread("thread-B");
  ctrlFlush.resetForAuthChange();
  ctrlFlush.flushPendingTranscriptPersists();
  assert.equal(flushedSnapshots.length, 1, "换授权后旧会话待写盘任务必须被完全撤销");

  // 5) 回归防线（R-06 / N-07 / N-08 / N-10）：stage() 严守 maxEntries 上限、put() 超限清理旧 staged、非末项原地变更不命中过期 WeakMap 缓存
  const boundedCache = createTranscriptCache({ maxEntries: 2, maxBytes: 2 * 1024 * 1024 });
  const mkSnap = id => ({ turns: [{ id: `t-${id}`, status: "completed", items: [{ id: `m-${id}`, type: "agentMessage", text: `snap-${id}` }] }] });
  boundedCache.stage("dev-cap", "th-1", mkSnap(1));
  boundedCache.stage("dev-cap", "th-2", mkSnap(2));
  boundedCache.stage("dev-cap", "th-3", mkSnap(3));
  assert.equal(boundedCache.get("dev-cap", "th-1"), null, "stage() 超出 maxEntries 后必须淘汰最老条目，防止强引用堆积");
  assert.ok(boundedCache.get("dev-cap", "th-2"));
  assert.ok(boundedCache.get("dev-cap", "th-3"));

  const tinyReadCache = createReadCache({ indexedDB: makeMemoryIndexedDb(), maxRecordBytes: 512, maxBytes: 1024 });
  await tinyReadCache.activate("scope-cap");
  tinyReadCache.stagePending("scope-cap", "transcript", "th-over", () => ({
    turns: [{ id: "t1", status: "completed", items: [{ id: "m1", text: "small-old" }] }],
  }));
  const putOk = await tinyReadCache.put("scope-cap", "transcript", "th-over", {
    turns: [{ id: "t1", status: "completed", items: [{ id: "m1", text: "x".repeat(2000) }] }],
  });
  assert.equal(putOk, false, "超 maxRecordBytes 应拒写返回 false");
  assert.equal(await tinyReadCache.get("scope-cap", "transcript", "th-over"), null, "put() 超限拒写后必须清除原 staged 闭包防止 7 天滞留与读旧");

  const mutableTurn = {
    id: "t-mut",
    status: "completed",
    items: [
      { id: "m-first", type: "commandExecution", status: "completed", output: "old-out-1" },
      { id: "m-last", type: "agentMessage", status: "completed", text: "ABCD1234" },
    ],
  };
  const stampCache = createTranscriptCache({ maxEntries: 2, maxBytes: 2 * 1024 * 1024 });
  stampCache.put("dev-mut", "th-mut", { turns: [mutableTurn] });
  mutableTurn.items[0].output = "new-hydrated-output-999";
  mutableTurn.items[1].text = "WXYZ1234"; // 等长替换
  stampCache.put("dev-mut", "th-mut", { turns: [mutableTurn] });
  const rereadMut = stampCache.get("dev-mut", "th-mut");
  assert.equal(rereadMut.turns[0].items[0].output, "new-hydrated-output-999", "非末项 output 变更不得误命中过期 WeakMap JSON");
  assert.equal(rereadMut.turns[0].items[1].text, "WXYZ1234", "末项等长替换不得误命中过期 WeakMap JSON");

  ctrl.dispose();
  ctrlFlush.dispose();
  sidebarStore.getState().dispose();
  sessionStore.getState().reset();
});
