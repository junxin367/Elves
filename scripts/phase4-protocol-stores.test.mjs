import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const streamPacerMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const storesIndexMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");

const {
  IDLE_STREAM_PACER_SNAPSHOT,
  bindHostStreamPacer,
  buildStreamPacerItemKey,
  createStreamPacerExternalStore,
  resolveStreamPacedText,
  sliceStreamTextSafely,
  streamPacerExternalStore,
  useStreamPacedText,
} = streamPacerMod;

const {
  createThreadLiveStore,
  isThreadSliceActive,
  selectThreadMeta,
  selectThreadQueue,
  selectThreadSlice,
  selectThreadStatus,
  selectThreadTurns,
  useThreadLiveStore,
} = threadLiveMod;

const {
  DEFAULT_ABANDONABLE_AFTER_MS,
  EMPTY_RECEIPT_OWNER_SLICE,
  MAIN_RECEIPT_OWNER_KEY,
  classifyProtocolRequests,
  createReceiptStore,
  decideReceiptSendDisposition,
  isPendingReceiptAbandonable,
  reconcileConfirmedMessages,
  selectOwnerActivity,
  selectOwnerPending,
  selectReceiptOwner,
  sideReceiptOwnerKey,
  useReceiptStore,
} = receiptMod;

const { workspaceStores } = storesIndexMod;

/* ============================================================================
 * 1. streamPacerExternalStore：60fps 按 itemKey 分桶隔离、零订阅红线与宿主桥接
 * ========================================================================== */

test("streamPacerExternalStore：按 itemKey 严格隔离通知，更新项 A 时项 B 监听器 0 触发", () => {
  const store = createStreamPacerExternalStore();
  const keyA = buildStreamPacerItemKey("thread-a", "item-1", "text");
  const keyB = buildStreamPacerItemKey("thread-a", "item-2", "text");
  const keyOtherThread = buildStreamPacerItemKey("thread-b", "item-1", "text");

  assert.equal(keyA, "thread-a:item-1:text");
  assert.equal(store.getDisplayedLengthSnapshot(keyA), IDLE_STREAM_PACER_SNAPSHOT);

  let notifyA = 0;
  let notifyB = 0;
  let notifyOther = 0;

  const unsubA = store.subscribeItemPacer(keyA, () => {
    notifyA += 1;
  });
  const unsubB = store.subscribeItemPacer(keyB, () => {
    notifyB += 1;
  });
  const unsubOther = store.subscribeItemPacer(keyOtherThread, () => {
    notifyOther += 1;
  });

  // 高频更新项 A，项 B 与其他会话监听器严格 0 触发
  assert.equal(store.publishDisplayedLength(keyA, 12, true), true);
  assert.equal(notifyA, 1);
  assert.equal(notifyB, 0);
  assert.equal(notifyOther, 0);

  const snap1 = store.getDisplayedLengthSnapshot(keyA);
  assert.deepEqual(snap1, { displayedLength: 12, isStreaming: true });

  // 重复发布相同 (length, isStreaming) 必须短路，0 触发且快照引用恒等
  assert.equal(store.publishDisplayedLength(keyA, 12, true), false);
  assert.equal(notifyA, 1);
  assert.equal(Object.is(store.getDisplayedLengthSnapshot(keyA), snap1), true);

  // 继续推进项 A 至 28
  assert.equal(store.publishDisplayedLength(keyA, 28, true), true);
  assert.equal(notifyA, 2);
  assert.equal(notifyB, 0);
  assert.equal(notifyOther, 0);

  // 项 A 收尾退出（-1, false），恢复稳定空闲快照引用
  assert.equal(store.publishDisplayedLength(keyA, -1, false), true);
  assert.equal(notifyA, 3);
  assert.equal(store.getDisplayedLengthSnapshot(keyA), IDLE_STREAM_PACER_SNAPSHOT);
  assert.equal(notifyB, 0);
  assert.equal(notifyOther, 0);

  // 退订后桶彻底回收，不再持有监听引用
  unsubA();
  unsubB();
  unsubOther();
  assert.equal(store.getListenerCount(), 0);
});

test("streamPacerExternalStore：clearThreadPacerEntries 精确按会话边界清理且不误杀前缀相似会话", () => {
  const store = createStreamPacerExternalStore();
  const keyT1 = "thread-1:item-a:text";
  const keyT1Pane = "pane:side-1:thread-1:item-b:reasoning";
  const keyT10 = "thread-10:item-a:text";

  store.publishDisplayedLength(keyT1, 10, true);
  store.publishDisplayedLength(keyT1Pane, 6, true);
  store.publishDisplayedLength(keyT10, 20, true);

  let notifyT1 = 0;
  let notifyT1Pane = 0;
  let notifyT10 = 0;
  store.subscribeItemPacer(keyT1, () => {
    notifyT1 += 1;
  });
  store.subscribeItemPacer(keyT1Pane, () => {
    notifyT1Pane += 1;
  });
  store.subscribeItemPacer(keyT10, () => {
    notifyT10 += 1;
  });

  const cleared = store.clearThreadPacerEntries("thread-1");
  assert.equal(cleared, 2);
  assert.equal(notifyT1, 1);
  assert.equal(notifyT1Pane, 1);
  assert.equal(notifyT10, 0, "thread-10 不得被 thread-1 清理误杀");
  assert.equal(store.getDisplayedLengthSnapshot(keyT1), IDLE_STREAM_PACER_SNAPSHOT);
  assert.deepEqual(store.getDisplayedLengthSnapshot(keyT10), { displayedLength: 20, isStreaming: true });
});

test("useStreamPacedText & sliceStreamTextSafely：非流式/后台条目零订阅零截断，且不拆断 UTF-16 代理对", () => {
  const store = createStreamPacerExternalStore();
  const fullText = "Hello 🚀 World";
  // "Hello " 占 6 个码元，🚀 是 UTF-16 代理对（索引 6、7），传 7 时必须自动补齐至 8 防止孤立高代理乱码
  assert.equal(sliceStreamTextSafely(fullText, 7), "Hello 🚀");
  assert.equal(resolveStreamPacedText(fullText, { displayedLength: 5, isStreaming: true }, true), "Hello");
  assert.equal(resolveStreamPacedText(fullText, { displayedLength: 5, isStreaming: true }, false), fullText);

  const key = "thread-fg:item-1:text";
  store.publishDisplayedLength(key, 5, true);

  function Probe({ enabled }) {
    const visible = useStreamPacedText(key, fullText, enabled, store);
    return React.createElement("span", null, visible);
  }

  // enabled=false（后台会话或非流式历史消息）：零订阅、直接返回全文
  const disabledHtml = renderToStaticMarkup(React.createElement(Probe, { enabled: false }));
  assert.equal(disabledHtml, `<span>${fullText}</span>`);
  assert.equal(store.getListenerCount(), 0);

  // enabled=true：服务端快照（getServerSnapshot）固定返回空闲态不破坏 SSR/水合一致，客户端由 subscribe 接管
  const enabledSsrHtml = renderToStaticMarkup(React.createElement(Probe, { enabled: true }));
  assert.equal(enabledSsrHtml, `<span>${fullText}</span>`);
  assert.equal(store.getListenerCount(), 0);
});

test("bindHostStreamPacer：适配宿主 registerStreamPacerListener 逐帧投影与全局 flush 收尾", () => {
  const store = createStreamPacerExternalStore();
  const hostListeners = new Map();
  const hostStates = new Map();
  const registerStreamPacerListener = (id, cb) => {
    hostListeners.set(id, cb);
  };
  const unregisterStreamPacerListener = id => {
    hostListeners.delete(id);
  };
  const readHostRenderState = key => hostStates.get(key) ?? null;
  const emitHostTick = dirtyKeys => {
    for (const cb of [...hostListeners.values()]) cb(dirtyKeys);
  };

  const paneKey = "pane:side-alpha:turn-1:item-1";
  const otherKey = "pane:side-beta:turn-2:item-2";
  const storeKey = "thread-alpha:item-1:text";
  const otherStoreKey = "thread-beta:item-2:text";

  let alphaHits = 0;
  let betaHits = 0;
  store.subscribeItemPacer(storeKey, () => {
    alphaHits += 1;
  });
  store.subscribeItemPacer(otherStoreKey, () => {
    betaHits += 1;
  });

  const unbind = bindHostStreamPacer(registerStreamPacerListener, {
    listenerId: "test-phase4-protocol-store",
    unregisterListener: unregisterStreamPacerListener,
    readHostRenderState,
    mapKey: raw => (raw === paneKey ? storeKey : raw === otherKey ? otherStoreKey : raw),
    store,
  });

  try {
    const longText = "这是一段用于验证宿主平滑吐字逐帧投影的长文本内容，确保每一帧只通知对应条目分桶。".repeat(3);
    // 宿主推进一帧，只更新 paneKey，对应 storeKey 收到推进，beta 严格 0 触发
    hostStates.set(paneKey, { displayedLength: 32, active: true });
    emitHostTick([paneKey]);
    const midSnap = store.getDisplayedLengthSnapshot(storeKey);
    assert.ok(midSnap.displayedLength > 0 && midSnap.displayedLength < longText.length);
    assert.equal(midSnap.isStreaming, true);
    assert.ok(alphaHits >= 1);
    assert.equal(betaHits, 0);

    // 结束并全局 flush（无参触发）：收尾后退出调度器，不吞尾字
    hostStates.delete(paneKey);
    emitHostTick(undefined);
    assert.equal(store.getDisplayedLengthSnapshot(storeKey), IDLE_STREAM_PACER_SNAPSHOT);
    assert.equal(betaHits, 0);
  } finally {
    unbind();
    hostStates.clear();
  }

  // 解绑后再推进宿主不应写入已解绑 Store
  assert.equal(hostListeners.size, 0);
  const beforeHits = alphaHits;
  hostStates.set(paneKey, { displayedLength: 48, active: true });
  emitHostTick([paneKey]);
  hostStates.clear();
  assert.equal(alphaHits, beforeHits);
});

/* ============================================================================
 * 2. threadLiveStore：分项修订号隔离、DETACHED 窗口态与受保护会话淘汰
 * ========================================================================== */

test("threadLiveStore：更新后台会话 turnsRev 不改动前台切片引用且前台订阅者 0 触发", () => {
  let clock = 1_000;
  const store = createThreadLiveStore({ now: () => (clock += 10) });

  const fgTurn1 = { id: "fg-turn-1", status: "completed", items: [{ id: "fg-m1", type: "agentMessage", text: "前台消息" }] };
  const bgTurn1 = { id: "bg-turn-1", status: "inProgress", items: [{ id: "bg-m1", type: "agentMessage", text: "后台初始" }] };

  store.getState().ingestThreadMeta("thread-fg", { title: "前台会话" });
  store.getState().ingestTurnsPatch("thread-fg", { turns: [fgTurn1] });
  store.getState().ingestThreadMeta("thread-bg", { title: "后台会话" });
  store.getState().ingestTurnsPatch("thread-bg", { turns: [bgTurn1] });

  const fgSliceBefore = selectThreadSlice("thread-fg")(store.getState());
  const fgTurnsBefore = selectThreadTurns("thread-fg")(store.getState());
  const fgMetaBefore = selectThreadMeta("thread-fg")(store.getState());
  const fgQueueBefore = selectThreadQueue("thread-fg")(store.getState());
  const fgStatusBefore = selectThreadStatus("thread-fg")(store.getState());

  // 模拟 React useStore(selectThreadSlice("thread-fg")) 的 Object.is 选择器重渲染检测
  let fgRenderCount = 0;
  let lastFgSlice = fgSliceBefore;
  const unsubscribe = store.subscribe(state => {
    const nextFg = selectThreadSlice("thread-fg")(state);
    if (!Object.is(nextFg, lastFgSlice)) {
      lastFgSlice = nextFg;
      fgRenderCount += 1;
    }
  });

  // 后台会话连续流式更新 5 次
  for (let i = 1; i <= 5; i += 1) {
    store.getState().ingestTurnsPatch("thread-bg", {
      turns: [{ id: "bg-turn-1", status: "inProgress", items: [{ id: "bg-m1", type: "agentMessage", text: `后台增量-${i}` }] }],
    });
  }
  unsubscribe();

  const fgSliceAfter = selectThreadSlice("thread-fg")(store.getState());
  const bgSliceAfter = selectThreadSlice("thread-bg")(store.getState());

  assert.equal(fgRenderCount, 0, "后台会话高频流式更新绝不能触发前台组件重渲染");
  assert.equal(Object.is(fgSliceBefore, fgSliceAfter), true);
  assert.equal(Object.is(fgTurnsBefore, fgSliceAfter?.turns), true);
  assert.equal(Object.is(fgMetaBefore, fgSliceAfter?.thread), true);
  assert.equal(Object.is(fgQueueBefore, fgSliceAfter?.queue), true);
  assert.equal(Object.is(fgStatusBefore, fgSliceAfter?.status), true);

  assert.equal(bgSliceAfter?.turnsRev, 6);
  assert.equal(bgSliceAfter?.metaRev, 1);
  assert.equal(bgSliceAfter?.queueRev, 0);
  assert.equal(bgSliceAfter?.statusRev, 0);
});

test("threadLiveStore：同会话 4 项修订号（turnsRev/metaRev/queueRev/statusRev）严格独立且保留未变对象引用", () => {
  let clock = 5_000;
  const store = createThreadLiveStore({ now: () => (clock += 5) });
  const id = "thread-1";

  const turn1 = { id: "t1", status: "completed", items: [{ id: "i1", type: "userMessage", text: "你好" }] };
  const turn2 = { id: "t2", status: "inProgress", items: [{ id: "i2", type: "agentMessage", text: "回复中" }] };

  // 1) ingestTurnsPatch 只涨 turnsRev
  store.getState().ingestTurnsPatch(id, { turns: [turn1] });
  let slice = store.getState().byThreadId[id];
  assert.deepEqual(slice.revisions, { turnsRev: 1, metaRev: 0, queueRev: 0, statusRev: 0 });
  const queueRef0 = slice.queue;

  // 2) ingestThreadMeta 只涨 metaRev，保持 turns / queue / status 引用不动，并校验单调 revision 保护
  store.getState().ingestThreadMeta(id, {
    title: "初始标题",
    permissionMode: "workspace-write",
    permissionRevision: 3,
    scheduledMessageSummary: { count: 2, nextSendAtMs: 99_999 },
    scheduledMessageRevision: 5,
  });
  const turnsRefAfterTurns = slice.turns;
  slice = store.getState().byThreadId[id];
  assert.deepEqual(slice.revisions, { turnsRev: 1, metaRev: 1, queueRev: 0, statusRev: 0 });
  assert.equal(Object.is(slice.turns, turnsRefAfterTurns), true);
  assert.equal(Object.is(slice.queue, queueRef0), true);

  // 旧 permissionRevision / scheduledMessageRevision 不得回退
  const downgraded = store.getState().ingestThreadMeta(id, {
    permissionMode: "read-only",
    permissionRevision: 2,
    scheduledMessageSummary: null,
    scheduledMessageRevision: 4,
  });
  assert.equal(downgraded, false);
  assert.equal(store.getState().byThreadId[id].thread?.permissionMode, "workspace-write");
  assert.equal(store.getState().byThreadId[id].thread?.permissionRevision, 3);
  assert.equal(store.getState().byThreadId[id].thread?.scheduledMessageRevision, 5);

  const threadRef1 = store.getState().byThreadId[id].thread;

  // 3) ingestQueueSnapshot 只涨 queueRev，含版本单调与跨 epoch 守卫
  const q1 = store.getState().ingestQueueSnapshot(id, {
    queuedMessages: [{ id: "q-1", clientUserMessageId: "c-1" }],
    queueEpoch: "epoch-a",
    queueRevision: 2,
    authoritative: true,
  });
  assert.equal(q1.decision, "apply");
  slice = store.getState().byThreadId[id];
  assert.deepEqual(slice.revisions, { turnsRev: 1, metaRev: 1, queueRev: 1, statusRev: 0 });
  assert.equal(Object.is(slice.turns, turnsRefAfterTurns), true);
  assert.equal(Object.is(slice.thread, threadRef1), true);

  // 同 epoch 旧 revision 静默忽略，queueRev 不涨
  const qStaleRev = store.getState().ingestQueueSnapshot(id, {
    queuedMessages: [],
    queueEpoch: "epoch-a",
    queueRevision: 2,
    authoritative: false,
  });
  assert.equal(qStaleRev.decision, "ignore");
  assert.equal(store.getState().byThreadId[id].queueRev, 1);
  assert.equal(store.getState().byThreadId[id].queue.messages.length, 1);

  // 非权威跨 epoch 拒收并标 needsReload，不得清空既有队列
  const qCrossEpochNonAuth = store.getState().ingestQueueSnapshot(id, {
    queuedMessages: [],
    queueEpoch: "epoch-b",
    queueRevision: 1,
    authoritative: false,
  });
  assert.equal(qCrossEpochNonAuth.decision, "needsReload");
  assert.equal(store.getState().byThreadId[id].queue.needsReload, true);
  assert.equal(store.getState().byThreadId[id].queue.messages.length, 1);
  assert.equal(store.getState().byThreadId[id].syncState, "stale");

  // 权威跨 epoch 接管并作废 epoch-a
  const qCrossEpochAuth = store.getState().ingestQueueSnapshot(id, {
    queuedMessages: [{ id: "q-2", clientUserMessageId: "c-2" }],
    queueEpoch: "epoch-b",
    queueRevision: 1,
    authoritative: true,
  });
  assert.equal(qCrossEpochAuth.decision, "apply");
  assert.equal(qCrossEpochAuth.retiredEpoch, "epoch-a");
  assert.equal(store.getState().byThreadId[id].queue.needsReload, false);

  // 已作废 epoch-a 的高 revision 迟到快照同样静默忽略
  const qRetired = store.getState().ingestQueueSnapshot(id, {
    queuedMessages: [],
    queueEpoch: "epoch-a",
    queueRevision: 99,
    authoritative: true,
  });
  assert.equal(qRetired.decision, "ignore");
  assert.equal(store.getState().byThreadId[id].queue.messages[0]?.id, "q-2");

  const queueRefAfter = store.getState().byThreadId[id].queue;

  // 4) ingestStatus 只涨 statusRev，保持 turns / thread / queue 引用不动
  store.getState().ingestStatus(id, {
    status: { type: "active" },
    externalWriter: true,
    compaction: { active: true, turnId: "t2" },
  });
  slice = store.getState().byThreadId[id];
  assert.equal(slice.statusRev, 1);
  assert.equal(slice.turnsRev, 1);
  assert.equal(slice.metaRev, 1);
  assert.equal(Object.is(slice.turns, turnsRefAfterTurns), true);
  assert.equal(Object.is(slice.thread, threadRef1), true);
  assert.equal(Object.is(slice.queue, queueRefAfter), true);
  assert.equal(slice.externalWriter, true);
  assert.equal(slice.compaction?.active, true);

  // 5) upsert 新轮次时旧轮次对象引用保持不变
  store.getState().ingestTurnsPatch(id, { turns: [turn2] });
  const nextTurns = store.getState().byThreadId[id].turns;
  assert.equal(nextTurns.length, 2);
  assert.equal(Object.is(nextTurns[0], turn1), true);
  assert.equal(Object.is(nextTurns[1], turn2), true);
});

test("threadLiveStore：DETACHED 窗口态锚点保活、实时尾部保护与回切 live_tail 复位", () => {
  const store = createThreadLiveStore();
  const id = "thread-long";
  const oldTurns = [
    { id: "turn-49", status: "completed", items: [] },
    { id: "turn-50", status: "completed", items: [] },
  ];

  store.getState().ingestTurnsPatch(id, { mode: "replace", turns: oldTurns, olderCursor: "49", hasOlder: true });
  store.getState().setWindowMode(id, {
    windowMode: "detached",
    anchorTurnId: "turn-50",
    anchorTurnSeq: 50,
    hasOlder: true,
    hasNewer: false,
    totalTurns: 200,
  });

  let slice = store.getState().byThreadId[id];
  assert.equal(slice.windowMode, "detached");
  assert.equal(slice.anchorTurnId, "turn-50");
  assert.equal(slice.anchorTurnSeq, 50);
  assert.equal(slice.hasOlder, true);
  assert.equal(slice.hasNewer, false);
  const detachedTurnsRef = slice.turns;

  // DETACHED 模式下收到来自实时尾部的流事件：不得破坏当前分离历史窗口，仅标记 hasNewer=true
  const liveEventApplied = store.getState().ingestTurnsPatch(id, {
    fromLiveTail: true,
    turns: [{ id: "turn-201", status: "inProgress", items: [] }],
    totalTurns: 201,
  });
  assert.equal(liveEventApplied, true);
  slice = store.getState().byThreadId[id];
  assert.equal(Object.is(slice.turns, detachedTurnsRef), true, "detached 模式下 live tail 增量不得替换阅读窗口 turns");
  assert.equal(slice.hasNewer, true);
  assert.equal(slice.totalTurns, 201);

  // 切回 live_tail：清空 anchorTurnId / anchorTurnSeq 并归零 hasNewer
  store.getState().setWindowMode(id, {
    windowMode: "live_tail",
    olderCursor: "180",
  });
  slice = store.getState().byThreadId[id];
  assert.equal(slice.windowMode, "live_tail");
  assert.equal(slice.anchorTurnId, null);
  assert.equal(slice.anchorTurnSeq, null);
  assert.equal(slice.hasOlder, true);
  assert.equal(slice.hasNewer, false);
});

test("threadLiveStore：evictStaleThreads 保护主/侧边查看与运行中会话并按 LRU 淘汰超出上限空闲会话", () => {
  const store = createThreadLiveStore();

  // 准备 5 个会话：
  // - t-idle-1（最旧空闲，可淘汰）
  // - t-idle-2（次旧空闲，受主面板保护）
  // - t-running（运行中，永不淘汰且不占空闲名额）
  // - t-idle-3（空闲，可淘汰，但后续 touchThread 刷新为最新）
  // - t-idle-4（较新空闲，受侧边面板保护）
  // - t-idle-5（最新空闲，可淘汰）
  for (const id of ["t-idle-1", "t-idle-2", "t-running", "t-idle-3", "t-idle-4", "t-idle-5"]) {
    store.getState().ingestThreadMeta(id, { title: id });
  }
  store.getState().ingestStatus("t-running", { status: { type: "active" } });
  assert.equal(isThreadSliceActive(store.getState().byThreadId["t-running"]), true);

  // 验证 touchThread 刷新 LRU 顺位但不触发任何 Zustand 订阅通知
  let subscribeCalls = 0;
  const unsub = store.subscribe(() => {
    subscribeCalls += 1;
  });
  store.getState().touchThread("t-idle-3");
  unsub();
  assert.equal(subscribeCalls, 0, "touchThread 绝不能触发 Zustand 组件重渲染");

  const protectedRef = store.getState().byThreadId["t-idle-2"];
  const runningRef = store.getState().byThreadId["t-running"];

  // 当前空闲总数 5（t-idle-1, t-idle-2, t-idle-4, t-idle-5, t-idle-3），上限 3 -> 应淘汰最旧的 2 个可淘汰空闲会话：t-idle-1 与 t-idle-5
  // （t-idle-2 与 t-idle-4 受保护跳过；t-idle-3 刚 touch 为最新保留；t-running 活跃不占空闲名额且绝不淘汰）
  const evicted = store.getState().evictStaleThreads(3, ["t-idle-2", "t-idle-4"]);
  assert.deepEqual(evicted, ["t-idle-1", "t-idle-5"]);

  const remaining = store.getState().byThreadId;
  assert.equal(Boolean(remaining["t-idle-1"]), false);
  assert.equal(Boolean(remaining["t-idle-5"]), false);
  assert.equal(Boolean(remaining["t-idle-2"]), true);
  assert.equal(Boolean(remaining["t-idle-3"]), true);
  assert.equal(Boolean(remaining["t-idle-4"]), true);
  assert.equal(Boolean(remaining["t-running"]), true);
  // 存活切片对象引用严格恒等
  assert.equal(Object.is(remaining["t-idle-2"], protectedRef), true);
  assert.equal(Object.is(remaining["t-running"], runningRef), true);
});

/* ============================================================================
 * 3. receiptStore：远程发送铁律、防消失守卫、多面板隔离与换授权全清
 * ========================================================================== */

test("receiptStore：远程发送直发 vs 入队铁律（仅明确执行中且非自身启动占位时入队）", () => {
  const store = createReceiptStore();
  store.getState().setActivity(MAIN_RECEIPT_OWNER_KEY, {
    busy: true,
    sending: true,
    activeTurnId: "launch-self-1",
  });

  // 1) 明确运行中且非自身启动占位 -> enqueue
  assert.equal(
    decideReceiptSendDisposition({
      confirmedRunning: true,
      pendingLaunchToken: "launch-new-2",
      activeLaunchToken: "turn-other-running",
    }),
    "enqueue",
  );
  assert.equal(
    store.getState().resolveSendDisposition(MAIN_RECEIPT_OWNER_KEY, {
      confirmedRunning: true,
      pendingLaunchToken: "launch-other-2",
    }),
    "enqueue",
  );

  // 2) 空闲 / 未知 / 仅有旧队列残留 -> 一律 direct
  assert.equal(decideReceiptSendDisposition({ confirmedRunning: false, hasStaleQueueOnly: true }), "direct");
  assert.equal(decideReceiptSendDisposition({ confirmedRunning: "unknown", hasStaleQueueOnly: true }), "direct");
  assert.equal(decideReceiptSendDisposition({ confirmedRunning: null }), "direct");
  assert.equal(decideReceiptSendDisposition({}), "direct");

  // 3) 活跃态正是本次发送自身的启动占位 -> 绝不误判为入队，必须 direct
  assert.equal(
    decideReceiptSendDisposition({
      confirmedRunning: true,
      isOwnPendingLaunch: true,
    }),
    "direct",
  );
  assert.equal(
    store.getState().resolveSendDisposition(MAIN_RECEIPT_OWNER_KEY, {
      confirmedRunning: true,
      pendingLaunchToken: "launch-self-1",
    }),
    "direct",
  );
});

test("reconcileConfirmedMessages：未确认消息禁插正文、已确认消息不因空快照消失、原生到达接替去重与显式删除", () => {
  // 1) sending / guiding / queued / unknown / failed 严禁提前插入正文
  const unconfirmedGuard = reconcileConfirmedMessages(
    [
      { clientMessageId: "c-sending", status: "sending", text: "发送中" },
      { clientMessageId: "c-guiding", status: "guiding", text: "引导中" },
      { clientMessageId: "c-queued", status: "queued", text: "仅入队" },
      { clientMessageId: "c-unknown", status: "unknown", text: "状态未知" },
      { clientMessageId: "c-failed", status: "failed", text: "已失败" },
      { clientMessageId: "c-false", confirmed: false, text: "未确认" },
      {
        clientMessageId: "c-ok",
        status: "confirmed",
        text: "已确认消息",
        item: {
          id: "remote-confirmed-input:c-ok",
          type: "userMessage",
          clientId: "c-ok",
          remotePendingInput: true,
          remoteConfirmedInput: true,
          content: [{ type: "text", text: "已确认消息" }],
          fileAttachments: [{ name: "spec.md", path: "/repo/spec.md" }],
        },
      },
    ],
    [],
  );

  assert.deepEqual(unconfirmedGuard.rejectedUnconfirmedIds, ["c-sending", "c-guiding", "c-queued", "c-unknown", "c-failed", "c-false"]);
  // 空快照下已确认消息绝不消失
  assert.deepEqual(unconfirmedGuard.preservedClientMessageIds, ["c-ok"]);
  assert.equal(unconfirmedGuard.turns.length, 1);
  assert.equal(unconfirmedGuard.turns[0].items.length, 1);
  assert.equal(unconfirmedGuard.turns[0].items[0].clientId, "c-ok");

  // 2) 原生消息到达（同时快照里还残留临时投影）：按稳定 clientId 接替去重，仅保留 1 条并保留附件
  const confirmedRecord = {
    clientMessageId: "c-ok",
    turnId: "turn-10",
    status: "confirmed",
    item: {
      id: "remote-confirmed-input:c-ok",
      type: "userMessage",
      clientId: "c-ok",
      remotePendingInput: true,
      remoteConfirmedInput: true,
      content: [{ type: "text", text: "已确认消息" }],
      fileAttachments: [{ name: "spec.md", path: "/repo/spec.md" }],
    },
  };
  const nativeSynced = reconcileConfirmedMessages(
    [confirmedRecord],
    [
      {
        id: "turn-10",
        status: "inProgress",
        items: [
          {
            id: "remote-confirmed-input:c-ok",
            type: "userMessage",
            clientId: "c-ok",
            remotePendingInput: true,
            remoteConfirmedInput: true,
          },
          {
            id: "native-user-msg-10",
            type: "userMessage",
            clientId: "c-ok",
            content: [{ type: "text", text: "已确认消息" }],
          },
          {
            id: "native-assistant-10",
            type: "agentMessage",
            text: "收到！",
          },
        ],
      },
    ],
  );

  assert.deepEqual(nativeSynced.matchedClientMessageIds, ["c-ok"]);
  assert.deepEqual(nativeSynced.preservedClientMessageIds, []);
  const userItems = nativeSynced.turns[0].items.filter(item => item.type === "userMessage");
  assert.equal(userItems.length, 1, "原生到达后必须去重，绝不显示两条相同用户消息");
  assert.equal(userItems[0].id, "native-user-msg-10");
  assert.equal(userItems[0].remotePendingInput, false);
  assert.deepEqual(userItems[0].fileAttachments, [{ name: "spec.md", path: "/repo/spec.md" }]);

  // 3) 显式编辑回退/删除（explicitRemovalIds）可以移除已确认消息
  const afterRevert = reconcileConfirmedMessages([confirmedRecord], [], {
    explicitRemovalIds: ["c-ok"],
  });
  assert.deepEqual(afterRevert.removedIds, ["c-ok"]);
  assert.equal(afterRevert.turns.length, 0);

  // 4) AGY-010：权威全量轮次顺序下，已被原生接替且自然滚出当前窗口的旧轮不补插孤立提问
  const rolledOut = reconcileConfirmedMessages(
    [{ clientMessageId: "c-old", turnId: "turn-1", status: "confirmed", nativeMatched: true, text: "旧提问" }],
    [{ id: "turn-20", status: "completed", items: [{ id: "m-20", type: "agentMessage", text: "最新轮" }] }],
    { knownTurnIds: ["turn-1", "turn-20"] },
  );
  assert.equal(rolledOut.turns.length, 1);
  assert.equal(rolledOut.turns[0].id, "turn-20");
});

test("receiptStore：pending 放弃门控、deferredErrors 按 turnId 去重与审批/提问（含 MCP Elicitation）分流", () => {
  let clock = 10_000;
  const store = createReceiptStore({ now: () => clock });
  const owner = MAIN_RECEIPT_OWNER_KEY;

  // 1) pending：正常 sending 即使超过 3 分钟也绝不可放弃；仅 unknown 且满 abandonableAfterMs 才可放弃
  store.getState().setPending(owner, {
    clientMessageId: "msg-1",
    state: "sending",
    abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
  });
  assert.equal(isPendingReceiptAbandonable(selectOwnerPending(owner)(store.getState()), clock + 600_000), false);

  // 传入错误 clientMessageId 清理不得误杀
  assert.equal(store.getState().clearPending(owner, "msg-other"), false);
  assert.equal(selectOwnerPending(owner)(store.getState())?.clientMessageId, "msg-1");

  // 转入 unknown 后按 abandonableAfterMs 精确判定
  store.getState().updatePendingState(owner, "msg-1", { state: "unknown", error: "连接中断" });
  assert.equal(isPendingReceiptAbandonable(selectOwnerPending(owner)(store.getState()), clock + DEFAULT_ABANDONABLE_AFTER_MS - 1), false);
  assert.equal(isPendingReceiptAbandonable(selectOwnerPending(owner)(store.getState()), clock + DEFAULT_ABANDONABLE_AFTER_MS), true);

  // 2) deferredErrors 按 turnId 去重
  assert.equal(store.getState().pushDeferredError(owner, { turnId: "turn-1", message: "错误 A", code: 500 }), true);
  assert.equal(store.getState().pushDeferredError(owner, { turnId: "turn-1", message: "错误 A", code: 500 }), false);
  assert.equal(store.getState().pushDeferredError(owner, { turnId: "turn-1", message: "错误 A 更新", code: 502 }), true);
  assert.equal(store.getState().pushDeferredError(owner, { turnId: "turn-2", message: "错误 B" }), true);
  assert.equal(store.getState().owners[owner].deferredErrors.length, 2);
  assert.equal(store.getState().owners[owner].deferredErrors[0].message, "错误 A 更新");
  const consumed = store.getState().consumeDeferredErrors(owner);
  assert.equal(consumed.length, 2);
  assert.equal(store.getState().owners[owner].deferredErrors.length, 0);

  // 3) approvals & questions（含 MCP Elicitation 表单提问与 MCP 工具审批）分流与分区隔离
  const rawRequests = [
    { id: "req-cmd", method: "item/commandExecution/requestApproval", params: { command: "rm -rf tmp" } },
    { id: "req-q-block", method: "item/tool/requestUserInput", params: { questions: [{ id: "q1", prompt: "选方案" }] } },
    {
      id: "req-mcp-form",
      method: "mcpServer/elicitation/request",
      params: { mode: "form", serverName: "jira", message: "请输入工单号", requestedSchema: { properties: { key: { type: "string" } } } },
    },
    {
      id: "req-mcp-tool",
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        serverName: "github",
        message: "允许创建 PR？",
        _meta: { codex_approval_kind: "mcp_tool_call", connector_id: "gh-1", tool_params: { title: "feat" } },
      },
    },
  ];
  const classified = classifyProtocolRequests(rawRequests, "thread-main");
  assert.deepEqual(
    classified.approvals.map(a => [a.id, a.kind, a.isElicitation]),
    [
      ["req-cmd", "command", false],
      ["req-mcp-tool", "mcp", true],
    ],
  );
  assert.deepEqual(
    classified.questions.map(q => [q.id, q.kind, q.isElicitation, q.mode]),
    [
      ["req-q-block", "question", false, null],
      ["req-mcp-form", "elicitation", true, "form"],
    ],
  );

  store.getState().ingestProtocolRequests(owner, rawRequests, {
    partition: "blocking",
    threadId: "thread-main",
    requestsEpoch: "req-ep-1",
    requestsRevision: 2,
  });
  store
    .getState()
    .ingestProtocolRequests(
      owner,
      [{ id: "req-q-async", method: "remote/requestUserInputAsync", params: { questions: [{ id: "aq1", prompt: "异步问题" }] } }],
      { partition: "async", threadId: "thread-main" },
    );

  // 阻塞与异步分区互不抹除
  assert.equal(store.getState().owners[owner].approvals.length, 2);
  assert.equal(store.getState().owners[owner].questions.length, 3);
  assert.equal(
    store.getState().owners[owner].questions.some(q => q.id === "req-q-async" && q.isAsync),
    true,
  );
  assert.equal(
    store.getState().owners[owner].questions.some(q => q.id === "req-mcp-form" && q.isElicitation),
    true,
  );

  // 旧 requestsRevision 阻塞快照被拒收
  const staleAccepted = store.getState().ingestProtocolRequests(owner, [], {
    partition: "blocking",
    requestsEpoch: "req-ep-1",
    requestsRevision: 1,
  });
  assert.equal(staleAccepted, false);
  assert.equal(store.getState().owners[owner].approvals.length, 2);

  // serverRequest/resolved 精确移除单条请求
  assert.equal(store.getState().resolveRequest(owner, "req-mcp-form"), true);
  assert.equal(
    store.getState().owners[owner].questions.some(q => q.id === "req-mcp-form"),
    false,
  );
  assert.equal(store.getState().owners[owner].questions.length, 2);
});

test("receiptStore：多面板 ownerKey（main / side:<threadId>）严格隔离与 resetForAuthChange 全清并拦截旧代次", () => {
  const store = createReceiptStore({ initialAuthEpoch: 1 });
  const mainKey = MAIN_RECEIPT_OWNER_KEY;
  const sideA = sideReceiptOwnerKey("thread-side-a");
  const sideB = sideReceiptOwnerKey("thread-side-b");

  store.getState().setPending(mainKey, { clientMessageId: "c-main", state: "sending", threadId: "thread-main" });
  store.getState().setActivity(mainKey, { busy: true, sending: true, activeTurnId: "t-main-1" });
  store.getState().recordConfirmedMessage(mainKey, { clientMessageId: "c-main-ok", status: "confirmed", text: "主面板已确认" });

  const mainSliceBefore = selectReceiptOwner(mainKey)(store.getState());
  let mainNotifyCount = 0;
  let lastMain = mainSliceBefore;
  const unsub = store.subscribe(state => {
    const cur = selectReceiptOwner(mainKey)(state);
    if (!Object.is(cur, lastMain)) {
      lastMain = cur;
      mainNotifyCount += 1;
    }
  });

  // 操作侧边面板 sideA 与 sideB，主面板切片引用完全不变且 0 触发
  store.getState().setPending(sideA, { clientMessageId: "c-side-a", state: "queued", threadId: "thread-side-a" });
  store.getState().setActivity(sideA, { busy: true, stopping: false, sending: false, activeTurnId: "t-side-a" });
  store.getState().pushDeferredError(sideB, { turnId: "t-side-b", message: "侧边错误" });
  store.getState().ingestProtocolRequests(sideB, [{ id: "side-b-req", method: "item/fileChange/requestApproval" }]);
  unsub();

  assert.equal(mainNotifyCount, 0, "侧边面板状态变更绝不能触发主面板订阅重渲染");
  assert.equal(Object.is(selectReceiptOwner(mainKey)(store.getState()), mainSliceBefore), true);
  assert.equal(selectOwnerPending(sideA)(store.getState())?.clientMessageId, "c-side-a");
  assert.equal(selectOwnerActivity(sideA)(store.getState()).activeTurnId, "t-side-a");
  assert.equal(selectReceiptOwner(sideB)(store.getState()).approvals.length, 1);

  // 未登记的 owner 返回稳定冻结空切片
  assert.equal(selectReceiptOwner("side:unseen")(store.getState()), EMPTY_RECEIPT_OWNER_SLICE);

  // 更换授权：彻底清空所有面板全部敏感态并递增 authEpoch
  const nextEpoch = store.getState().resetForAuthChange(2);
  assert.equal(nextEpoch, 2);
  assert.equal(store.getState().authEpoch, 2);
  assert.deepEqual(Object.keys(store.getState().owners), []);
  assert.equal(selectOwnerPending(mainKey)(store.getState()), null);
  assert.equal(selectOwnerPending(sideA)(store.getState()), null);
  assert.equal(selectReceiptOwner(sideB)(store.getState()).deferredErrors.length, 0);
  assert.equal(selectReceiptOwner(sideB)(store.getState()).approvals.length, 0);
  assert.equal(store.getState().reconcileOwnerTurns(mainKey, []).turns.length, 0);

  // 旧授权代次（authEpoch=1）在途异步回调必须被全部拒收
  assert.equal(store.getState().setPending(mainKey, { clientMessageId: "c-stale", state: "sending", authEpoch: 1 }), false);
  assert.equal(store.getState().setActivity(mainKey, { busy: true }, 1), false);
  assert.equal(store.getState().pushDeferredError(mainKey, { turnId: "t-old", message: "旧错误", authEpoch: 1 }), false);
  assert.equal(store.getState().ingestProtocolRequests(mainKey, [{ id: "old-req", method: "item/fileChange/requestApproval" }], { authEpoch: 1 }), false);
  assert.equal(store.getState().recordConfirmedMessage(mainKey, { clientMessageId: "c-old-ok", status: "confirmed" }, 1), false);
  assert.deepEqual(Object.keys(store.getState().owners), []);

  // 新授权代次（authEpoch=2）正常写入
  assert.equal(store.getState().setPending(mainKey, { clientMessageId: "c-fresh", state: "sending", authEpoch: 2 }), true);
  assert.equal(selectOwnerPending(mainKey)(store.getState())?.clientMessageId, "c-fresh");
});

/* ============================================================================
 * 4. stores/index.ts 与 workspaceStores 统一契约导出验证
 * ========================================================================== */

test("stores/index.ts：workspaceStores 正确暴露 threadLive、receipt 与 streamPacer 单例", () => {
  assert.equal(workspaceStores.threadLive, useThreadLiveStore);
  assert.equal(workspaceStores.receipt, useReceiptStore);
  assert.equal(workspaceStores.streamPacer, streamPacerExternalStore);
  assert.equal(typeof workspaceStores.threadLive.getState().ingestTurnsPatch, "function");
  assert.equal(typeof workspaceStores.threadLive.getState().evictStaleThreads, "function");
  assert.equal(typeof workspaceStores.receipt.getState().resetForAuthChange, "function");
  assert.equal(typeof workspaceStores.streamPacer.publishDisplayedLength, "function");
});
