import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createFakeIndexedDb, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import {
  findAstNodes,
  findCalls,
  getMemberPath,
  getObjProp,
  getPropertyKeyName,
  getStaticStringValue,
  hasAstNode,
  parseTsxFile,
  stripModuleSyntaxWithAst,
  unwrapTsExpr,
} from "./harness-ast.mjs";
import { evaluateVirtualModuleCode } from "./fixtures/logic-parity-test-helpers.mjs";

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
  useOnDemandStreamPacedText,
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
  buildReceiptTargetKey,
  classifyProtocolRequests,
  createReceiptStore,
  decideReceiptSendDisposition,
  isPendingReceiptAbandonable,
  reconcileConfirmedMessages,
  selectOwnerActivity,
  selectReceiptOwner,
  selectTargetPending,
  sideReceiptOwnerKey,
  useReceiptStore,
} = receiptMod;
const targetPending = (store, ownerKey, threadId) => store.getState().getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }));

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

test("useOnDemandStreamPacedText & sliceStreamTextSafely：非流式/后台条目零订阅零截断，且不拆断 UTF-16 代理对", () => {
  const store = createStreamPacerExternalStore();
  const fullText = "Hello 🚀 World";
  // "Hello " 占 6 个码元，🚀 是 UTF-16 代理对（索引 6、7），传 7 时必须自动补齐至 8 防止孤立高代理乱码
  assert.equal(sliceStreamTextSafely(fullText, 7), "Hello 🚀");
  assert.equal(resolveStreamPacedText(fullText, { displayedLength: 5, isStreaming: true }, true), "Hello");
  assert.equal(resolveStreamPacedText(fullText, { displayedLength: 5, isStreaming: true }, false), fullText);

  const key = "thread-fg:item-1:text";
  store.publishDisplayedLength(key, 5, true);

  function Probe({ enabled }) {
    const visible = useOnDemandStreamPacedText(key, fullText, enabled, { store, active: enabled });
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

  // LP-0489：thread.status 仍残留 active 时，ingestStatus 切为 idle 后 isThreadSliceActive 须返回 false 且不改 thread 引用
  store.getState().ingestThreadMeta("t-lp489", { id: "t-lp489", status: { type: "active" } });
  const ref489 = store.getState().byThreadId["t-lp489"].thread;
  store.getState().ingestTurnsPatch("t-lp489", { turns: [{ id: "t-b2", status: "completed", items: [] }] });
  store.getState().ingestStatus("t-lp489", { status: { type: "idle" } });
  const slice489 = store.getState().byThreadId["t-lp489"];
  assert.equal(Object.is(slice489.thread, ref489), true, "LP-0489：ingestStatus 不得改动 slice.thread 引用");
  assert.equal(isThreadSliceActive(slice489), false, "LP-0489：收到 idle 状态后即便 thread.status 仍为 active 也须判定为空闲");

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
  const msg1Target = buildReceiptTargetKey({ threadId: "t-msg-1" });
  store.getState().setPending(owner, {
    clientMessageId: "msg-1",
    threadId: "t-msg-1",
    state: "sending",
    abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
  });
  assert.equal(isPendingReceiptAbandonable(selectTargetPending(owner, msg1Target)(store.getState()), clock + 600_000), false);

  // 传入错误 clientMessageId 清理不得误杀
  assert.equal(store.getState().clearPending(owner, "msg-other"), false);
  assert.equal(selectTargetPending(owner, msg1Target)(store.getState())?.clientMessageId, "msg-1");

  // 转入 unknown 后按 abandonableAfterMs 精确判定
  store.getState().updatePendingState(owner, "msg-1", { state: "unknown", error: "连接中断" });
  assert.equal(isPendingReceiptAbandonable(selectTargetPending(owner, msg1Target)(store.getState()), clock + DEFAULT_ABANDONABLE_AFTER_MS - 1), false);
  assert.equal(isPendingReceiptAbandonable(selectTargetPending(owner, msg1Target)(store.getState()), clock + DEFAULT_ABANDONABLE_AFTER_MS), true);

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
  const sideATarget = buildReceiptTargetKey({ threadId: "thread-side-a" });
  const freshTarget = buildReceiptTargetKey({ threadId: "t-fresh" });
  assert.equal(selectTargetPending(sideA, sideATarget)(store.getState())?.clientMessageId, "c-side-a");
  assert.equal(selectOwnerActivity(sideA)(store.getState()).activeTurnId, "t-side-a");
  assert.equal(selectReceiptOwner(sideB)(store.getState()).approvals.length, 1);

  // 未登记的 owner 返回稳定冻结空切片
  assert.equal(selectReceiptOwner("side:unseen")(store.getState()), EMPTY_RECEIPT_OWNER_SLICE);

  // 更换授权：彻底清空所有面板全部敏感态并递增 authEpoch
  const nextEpoch = store.getState().resetForAuthChange(2);
  assert.equal(nextEpoch, 2);
  assert.equal(store.getState().authEpoch, 2);
  assert.deepEqual(Object.keys(store.getState().owners), []);
  assert.equal(selectTargetPending(mainKey, freshTarget)(store.getState()), null);
  assert.equal(selectTargetPending(sideA, sideATarget)(store.getState()), null);
  assert.equal(selectReceiptOwner(sideB)(store.getState()).deferredErrors.length, 0);
  assert.equal(selectReceiptOwner(sideB)(store.getState()).approvals.length, 0);
  assert.equal(store.getState().reconcileOwnerTurns(mainKey, []).turns.length, 0);

  // 旧授权代次（authEpoch=1）在途异步回调必须被全部拒收
  assert.equal(store.getState().setPending(mainKey, { clientMessageId: "c-stale", threadId: "t-fresh", state: "sending", authEpoch: 1 }), false);
  assert.equal(store.getState().setActivity(mainKey, { busy: true }, 1), false);
  assert.equal(store.getState().pushDeferredError(mainKey, { turnId: "t-old", message: "旧错误", authEpoch: 1 }), false);
  assert.equal(store.getState().ingestProtocolRequests(mainKey, [{ id: "old-req", method: "item/fileChange/requestApproval" }], { authEpoch: 1 }), false);
  assert.equal(store.getState().recordConfirmedMessage(mainKey, { clientMessageId: "c-old-ok", status: "confirmed" }, 1), false);
  assert.deepEqual(Object.keys(store.getState().owners), []);

  // 新授权代次（authEpoch=2）正常写入
  assert.equal(store.getState().setPending(mainKey, { clientMessageId: "c-fresh", threadId: "t-fresh", state: "sending", authEpoch: 2 }), true);
  assert.equal(selectTargetPending(mainKey, freshTarget)(store.getState())?.clientMessageId, "c-fresh");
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

/* ============================================================================
 * 5. LPK-hooks-01（LP-0006 ～ LP-0010）：协议宿主回调总装与核心行为回归
 * ========================================================================== */

const runtimeFilePath = path.resolve("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
const runtimeSrc = fs.readFileSync(runtimeFilePath, "utf8");
const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
const pendingStoreMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending-store.ts");
const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
const eventsProtocolMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/events.ts");
const historyProtocolMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history.ts");
const receiptRegistryMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
const coreStoresMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");
const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
const msgEditProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
const queueStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");

function assertRuntimeRegistersHooks(registerFnName, hookNames) {
  const runtimeAst = parseTsxFile(runtimeFilePath);
  const calls = findCalls(runtimeAst.program, registerFnName);
  assert.ok(calls.length >= 1, `useWorkspaceRuntime.ts 必须在生产启动路径调用 ${registerFnName}`);
  const objArgs = calls.map(c => unwrapTsExpr(c.arguments?.[0])).filter(arg => arg?.type === "ObjectExpression");
  assert.ok(objArgs.length >= 1, `useWorkspaceRuntime.ts 调用 ${registerFnName} 须传入对象字面量`);
  for (const name of hookNames) {
    const prop = objArgs.map(obj => getObjProp(obj, name)).find(Boolean);
    assert.ok(prop, `useWorkspaceRuntime.ts 登记 ${registerFnName} 必须包含真实回调 ${name}`);
    const val = unwrapTsExpr(prop.value);
    const isEmptyFn =
      (val?.type === "ArrowFunctionExpression" || val?.type === "FunctionExpression") && val.body?.type === "BlockStatement" && val.body.body.length === 0;
    assert.equal(isEmptyFn, false, `useWorkspaceRuntime.ts 不得为 ${name} 登记空函数`);
  }
}

function createMemoryStorageLike() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: idx => [...map.keys()][idx] ?? null,
    getItem: key => (map.has(String(key)) ? map.get(String(key)) : null),
    setItem: (key, val) => {
      map.set(String(key), String(val));
    },
    removeItem: key => {
      map.delete(String(key));
    },
    clear: () => map.clear(),
  };
}

function withFakeSessionStorage(fn) {
  const prev = globalThis.sessionStorage;
  const mem = createMemoryStorageLike();
  Object.defineProperty(globalThis, "sessionStorage", { value: mem, configurable: true, writable: true });
  return Promise.resolve()
    .then(() => fn(mem))
    .finally(() => {
      if (prev === undefined) delete globalThis.sessionStorage;
      else Object.defineProperty(globalThis, "sessionStorage", { value: prev, configurable: true, writable: true });
    });
}

test("LP-0006：events.ts 与 eventsBridge.ts 接通 refreshSkillCatalog、applyMessageEditProgress、refreshConnectedSession、setConnection", async () => {
  // 1) 长期契约：生产组装路径必须调用 registerConversationEventsHostHooks 并登记全部 4 个回调
  assertRuntimeRegistersHooks("registerConversationEventsHostHooks", [
    "refreshSkillCatalog",
    "applyMessageEditProgress",
    "refreshConnectedSession",
    "setConnection",
  ]);
  assert.equal(typeof eventsProtocolMod.createWorkspaceConversationEventsHostHooks, "function", "events.ts 须导出宿主回调工厂供生产总装复用");

  // 2) React 生产主路径 eventsBridge：skills/changed 触发 onSkillsChanged，thread/editProgress 触发 onMessageEditProgress
  const skillEvents = [];
  const editProgressCalls = [];
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    streamPacerStore: createStreamPacerExternalStore(),
    onSkillsChanged: params => skillEvents.push(params),
    onMessageEditProgress: (threadId, stage) => editProgressCalls.push([threadId, stage]),
  });

  bridge.receive({ method: "skills/changed", params: { scope: "workspace" } });
  bridge.receive({ method: "thread/editProgress", params: { threadId: "t-edit-1", stage: "rewinding" } });

  assert.equal(skillEvents.length, 1, "skills/changed 必须触发 onSkillsChanged 刷新 Skill 目录");
  assert.deepEqual(editProgressCalls, [["t-edit-1", "rewinding"]], "thread/editProgress 必须推进编辑阶段");

  // 3) events.ts 模块内：skills/changed 与 remote/disconnected/reconnected 走真实回调而非静默跳过
  let skillRefreshed = 0;
  let connUpdates = [];
  let reconnectedRefreshes = 0;
  let protoEditStages = [];
  eventsProtocolMod.registerConversationEventsHostHooks({
    refreshSkillCatalog: async () => {
      skillRefreshed += 1;
    },
    applyMessageEditProgress: (tid, stage) => {
      protoEditStages.push([tid, stage]);
    },
    refreshConnectedSession: async () => {
      reconnectedRefreshes += 1;
    },
    setConnection: (connected, opts) => {
      connUpdates.push({ connected, opts });
    },
  });
  const prevEventSource = globalThis.EventSource;
  globalThis.EventSource = { OPEN: 1 };
  try {
    eventsProtocolMod.receive({ method: "skills/changed", params: {} });
    eventsProtocolMod.receive({ method: "thread/editProgress", params: { threadId: "t-proto", stage: "sending" } });
    eventsProtocolMod.receive({ method: "remote/reconnected", params: { serviceConnected: true } });
    eventsProtocolMod.receive({ method: "remote/resync", params: {} });
    await Promise.resolve();
  } finally {
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  }

  assert.equal(skillRefreshed, 1);
  assert.deepEqual(protoEditStages, [["t-proto", "sending"]]);
  assert.equal(connUpdates.length, 1);
  assert.equal(reconnectedRefreshes, 2);

  // fix4 G1-C：生产链路 skills/changed 必须走 invalidateSkillCatalog() 并通过订阅驱动重拉，而非仅调 clearCaches()
  const runtimeSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(
    runtimeSrc,
    /onSkillsChanged:\s*\(\)\s*=>\s*\{[\s\S]*?invalidateSkillCatalog\(\)/,
    "useWorkspaceRuntime.onSkillsChanged 必须调用 invalidateSkillCatalog()",
  );
  const auxSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /__invalidated__/, "useWorkspaceRootAux 必须订阅 __invalidated__ 失效通知并重拉 /api/read/skills");
});

test("LP-0007：registerHistoryHostHooks 生产全量登记，且编辑提交在途历史分页按 17-history-edit-handoff.case.mjs 护框与原位裁剪", async () => {
  // 1) 长期契约：生产组装路径必须调用 registerHistoryHostHooks 并登记全部 10 个回调且无空函数
  assertRuntimeRegistersHooks("registerHistoryHostHooks", [
    "recoverFailedInput",
    "updateContextUsage",
    "syncThreadHash",
    "rememberTranscript",
    "resetMessages",
    "applyAcceptedMessageEdit",
    "prepareHistoryPageEditHandoff",
    "markVisibleThreadRead",
    "reconcileQueuedEditRecovery",
    "historyPlaceholder",
  ]);
  assert.equal(typeof historyProtocolMod.getHistoryHostHooks, "function");

  // 2) 搬用旧用例 17-history-edit-handoff.case.mjs：
  //    - 编辑历史：Codex 编辑期间忽略尚未确认的中间分页
  //    - 历史编辑：分页读取命中新轮的权威快照
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const threadId = "t-codex-edit";
  const editClientId = "edit-client-1";
  const t1 = { id: "turn-1", status: "completed", items: [{ id: "u1", type: "userMessage", text: "第一轮" }] };
  const t2 = { id: "turn-2", status: "completed", items: [{ id: "u2", type: "userMessage", text: "旧第二轮" }] };
  const t3 = { id: "turn-3", status: "completed", items: [{ id: "u3", type: "userMessage", text: "旧第三轮" }] };
  liveStore
    .getState()
    .ingestThreadMeta(threadId, { id: threadId, backend: "codex", messageEditReady: true, editableMessage: { turnId: "turn-2", messageId: "u2" } });
  liveStore.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: [t1, t2, t3] });

  // 登记在途编辑 pending
  msgEditProtoMod.noteLocalMessageEditStarted(threadId, editClientId);
  receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
    clientMessageId: editClientId,
    receiptId: "rcpt-edit-1",
    threadId,
    action: "editMessage",
    state: "sending",
    editPayload: { threadId, turnId: "turn-2", messageId: "u2", clientUserMessageId: editClientId },
  });

  let historyStage = "reverted-mid";
  const ctrl = convCtrlMod.createConversationController({
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      requestJson: async pathName => {
        if (pathName === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
        if (pathName === "/api/read/history") {
          if (historyStage === "reverted-mid") {
            // 中间页：服务端刚回退掉 turn-2/turn-3，但尚未生成带 editClientId 的新轮次
            return { threadId, data: [t1], nextCursor: null };
          }
          // 权威确认页：已带回包含 editClientId 的新轮次
          const t2New = {
            id: "turn-2-new",
            status: "inProgress",
            items: [{ id: "u2-new", type: "userMessage", clientId: editClientId, text: "新第二轮" }],
          };
          return { threadId, data: [t2New, t1], nextCursor: null };
        }
        return {};
      },
    },
  });

  // 阶段 A：中间回退页不得覆盖编辑前的 [t1, t2, t3]，避免行内编辑框瞬间蒸发
  await ctrl.reloadThread(threadId);
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId].turns.map(t => t.id),
    ["turn-1", "turn-2", "turn-3"],
    "编辑在途未包含新 clientId 的中间历史页必须早退保住编辑前轮次",
  );

  // 阶段 B：包含新 clientId 的权威最新页到达后，原位裁剪旧分支 [turn-2, turn-3] 并落盘 [turn-1, turn-2-new]
  historyStage = "confirmed";
  await ctrl.reloadThread(threadId);
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId].turns.map(t => t.id),
    ["turn-1", "turn-2-new"],
    "历史最新页命中已确认 editClientId 后必须裁掉旧分支并原位落盘新轮次",
  );
  assert.equal(targetPending(receiptStore, MAIN_RECEIPT_OWNER_KEY, threadId), null, "确认历史页落地后须清理在途 editMessage pending");
  assert.equal(msgEditProtoMod.isMessageEditApplied(threadId, editClientId), true, "确认历史页落地后须标记编辑已幂等应用");

  // 3) 验证 createWorkspaceHistoryHostHooks 10 个回调均可真实执行并产生预期副作用
  const hashCalls = [];
  const readCalls = [];
  const finishedEdits = [];
  const pacerStore = createStreamPacerExternalStore();
  pacerStore.publishDisplayedLength(`${threadId}:item-1:text`, 8, true);
  const historyHooks = historyProtocolMod.createWorkspaceHistoryHostHooks({
    recoverFailedInput: async () => {},
    applyAcceptedMessageEdit: () => ({ applied: true, rendered: true, needsFullSelect: false }),
    syncThreadHash: id => hashCalls.push(id),
    markVisibleThreadRead: async (id, opts) => {
      readCalls.push([id, opts]);
      return { reported: true, suppressed: false };
    },
    finishQueuedMessageEdit: edit => finishedEdits.push(edit.editId),
    getSelectedThreadId: () => threadId,
    queuedEdits: queueStateMod.queuedEdits,
    queuedEditChain: queueStateMod.queuedEditChain,
    stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: pacerStore },
  });
  historyHooks.syncThreadHash(threadId);
  await historyHooks.markVisibleThreadRead(threadId, { opened: true });
  await historyHooks.markVisibleThreadRead(threadId, { opened: true, clearManualUnreadHold: true });
  historyHooks.resetMessages();
  const placeholder = historyHooks.historyPlaceholder();
  const staleEdit = {
    threadId,
    editId: "edit-stale-7",
    deviceId: "dev-7",
    message: { id: "q-7" },
    originalText: "a",
    text: "b",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    backup: { text: "", skills: [], fileMentions: [], inlineQuotes: [] },
    state: "editing",
    previousEdit: null,
  };
  queueStateMod.queuedEdits.set(threadId, staleEdit);
  try {
    historyHooks.reconcileQueuedEditRecovery(threadId, []);
  } finally {
    queueStateMod.queuedEdits.delete(threadId);
  }
  assert.deepEqual(hashCalls, [threadId]);
  assert.deepEqual(readCalls, [
    [threadId, { opened: true }],
    [threadId, { opened: true, clearManualUnreadHold: true }],
  ]);
  assert.equal(pacerStore.getDisplayedLengthSnapshot(`${threadId}:item-1:text`), IDLE_STREAM_PACER_SNAPSHOT);
  assert.ok(placeholder, "historyPlaceholder 必须返回真实占位节点或结构描述");
  assert.deepEqual(finishedEdits, ["edit-stale-7"], "reconcileQueuedEditRecovery 须清理服务端已不存在的残留编辑");
});

test("LP-0008：registerPendingStoreHooks 生产接线、目标草稿严格校验与瘦身存储、savePending(null) 正确清理 recoveryStore", async () => {
  // 1) 长期契约：生产组装路径必须调用 registerPendingStoreHooks 并登记全部 3 个回调
  assertRuntimeRegistersHooks("registerPendingStoreHooks", ["getRecoveryScope", "goalComposerStorageRecord", "validGoalComposerDraft"]);

  // 2) validGoalComposerDraft 按 6072e9be6 goal/composer.js:20-29 严格校验
  assert.equal(typeof pendingStoreMod.validGoalComposerDraft, "function");
  assert.equal(typeof pendingStoreMod.goalComposerStorageRecord, "function");
  assert.equal(pendingStoreMod.validGoalComposerDraft({ text: "实现目标", skills: [], attachments: [], goalMode: "goal-1" }), true);
  assert.equal(
    pendingStoreMod.validGoalComposerDraft({ text: "缺少结构字段" }),
    false,
    "退化的 typeof === object 不得放过缺少 skills/attachments/goalMode 的非法目标草稿",
  );
  assert.equal(pendingStoreMod.validGoalComposerDraft({ text: "非法 goalMode", skills: [], attachments: [], goalMode: "bad mode!" }), false);

  // 3) goalComposerStorageRecord 按 6072e9be6 goal/composer.js:30-53 剥离大字段与重复 dataUrl
  const withRef = pendingStoreMod.goalComposerStorageRecord({
    id: "rcpt-g1",
    action: "create",
    recoveryRef: "rcpt-g1",
    draft: { text: "big", skills: [], attachments: [], goalMode: "g1" },
    scheduledMessageData: { foo: 1 },
    payload: { prompt: "big", goalMode: true, images: [{ dataUrl: "data:image/png;base64,AAA" }], files: [{ path: "/a" }] },
  });
  assert.equal("draft" in withRef, false, "含 recoveryRef 的记录写入 sessionStorage 必须剥离 draft");
  assert.equal("images" in withRef.payload, false, "含 recoveryRef 的记录写入 sessionStorage 必须剥离 payload.images");
  assert.equal("files" in withRef.payload, false, "含 recoveryRef 的记录写入 sessionStorage 必须剥离 payload.files");

  const withoutRef = pendingStoreMod.goalComposerStorageRecord({
    id: "rcpt-g2",
    action: "setGoal",
    payload: { threadId: "t-1", prompt: "目标", goalMode: true, images: [{ dataUrl: "data:image/png;base64,BBB" }] },
    draft: {
      text: "目标",
      skills: [],
      goalMode: "g2",
      attachments: [{ kind: "inline", name: "a.png", dataUrl: "data:image/png;base64,BBB" }],
    },
  });
  assert.equal("dataUrl" in withoutRef.draft.attachments[0], false, "无 recoveryRef 的目标草稿必须剥离与 payload.images 重复的内联 dataUrl");
  assert.equal(withoutRef.draft.attachments[0].goalImageIndex, 0);

  // 4) restoreStoredPending 拒绝非法 goalMode 草稿；savePending(null, previous) 不抛错且调用 recoveryStore.remove
  await withFakeSessionStorage(async mem => {
    const prevDevice = coreStateMod.session;
    coreStateMod.setSession({ device: { id: "dev-lp8" }, capabilities: {} });
    const removed = [];
    const origRemove = coreStoresMod.recoveryStore.remove;
    coreStoresMod.recoveryStore.remove = async (scope, kind, id) => {
      removed.push([scope, kind, id]);
    };
    try {
      pendingStoreMod.registerPendingStoreHooks({
        getRecoveryScope: () => "scope-lp8",
        goalComposerStorageRecord: pendingStoreMod.goalComposerStorageRecord,
        validGoalComposerDraft: pendingStoreMod.validGoalComposerDraft,
      });

      // 非法 goal draft（无 recoveryRef）恢复后必须标为 invalid: true
      mem.setItem(
        "elves-pending",
        JSON.stringify({
          id: "rcpt-bad-goal",
          action: "setGoal",
          deviceId: "dev-lp8",
          payload: { threadId: "t-1", prompt: "目标", goalMode: true, skills: [] },
          draft: { broken: true },
        }),
      );
      pendingStoreMod.restoreStoredPending();
      const restored = receiptRegistryMod.receiptById("rcpt-bad-goal");
      assert.equal(restored?.invalid, true, "损坏目标草稿不得绕过 validGoalComposerDraft 校验");
      receiptRegistryMod.removeReceipt(restored);

      // savePending(null, previous) 清理回执：既不能抛 previous.getRecoveryScope is not a function，也必须清理 active/pending
      const rec = { id: "rcpt-clean-1", action: "send", deviceId: "dev-lp8", recoveryRef: "rcpt-clean-1", payload: { threadId: "t-1", prompt: "hi" } };
      pendingStoreMod.savePending(rec);
      pendingStoreMod.savePending(null, rec);
      assert.deepEqual(
        removed,
        [
          ["scope-lp8", "active", "rcpt-clean-1"],
          ["scope-lp8", "pending", "rcpt-clean-1"],
        ],
        "savePending(null, previous) 必须通过 getRecoveryScope 清理 recoveryStore 的 active 与 pending 记录",
      );
    } finally {
      coreStoresMod.recoveryStore.remove = origRemove;
      coreStateMod.setSession(prevDevice);
    }
  });
});

test("LP-0009：registerPendingHostHooks 生产登记全部 14 个业务/草稿回调并验证核心回执与失败恢复行为", async () => {
  // 1) 长期契约：生产组装路径必须登记 LP-0009 全部 14 个业务/草稿回调
  assertRuntimeRegistersHooks("registerPendingHostHooks", [
    "getRecoveryGeneration",
    "setRecoveryScope",
    "smallInputStorageRecord",
    "snapshotDraft",
    "clearSubmittedDraft",
    "recoverFailedInput",
    "restorePrivateInputs",
    "openForkResult",
    "validForkResult",
    "selectCreatedThread",
    "applyGoalComposerReceipt",
    "updateGoalComposerPending",
    "applyAcceptedMessageEdit",
    "cancelMessageEdit",
  ]);
  assert.equal(typeof pendingMod.smallInputStorageRecord, "function");
  assert.equal(typeof pendingMod.validForkResult, "function");

  // 2) smallInputStorageRecord 按 6072e9be6 drafts.js:371 校验 128KB 上限
  assert.equal(typeof pendingMod.smallInputStorageRecord({ text: "hello" }), "string");
  assert.equal(pendingMod.smallInputStorageRecord({ text: "x".repeat(130 * 1024) }), null);

  // 3) validForkResult 按 6072e9be6 fork.js:52-61 严格校验源会话、目标会话、conversationId 与状态
  assert.equal(
    pendingMod.validForkResult({ ok: true, status: "created", sourceThreadId: "t-src", threadId: "t-fork", conversationId: "t-fork" }, "t-src"),
    true,
  );
  assert.equal(
    pendingMod.validForkResult({ ok: true, status: "created", sourceThreadId: "t-other", threadId: "t-fork", conversationId: "t-fork" }, "t-src"),
    false,
    "sourceThreadId 不匹配的分支回执必须被拒绝",
  );
  assert.equal(
    pendingMod.validForkResult({ ok: true, status: "created", sourceThreadId: "t-src", threadId: "t-src", conversationId: "t-src" }, "t-src"),
    false,
    "threadId 等于源会话的分支回执必须被拒绝",
  );

  // 4) 通过生产工厂装配并验证 settleFailedPendingReceipt 真实恢复失败普通发送输入，以及 recoveryRef 缺草稿时抛错保回执
  const savedRecoveries = [];
  const deletedDrafts = [];
  const selectedThreads = [];
  const notices = [];
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
    auth: { getState: () => ({ authEpoch: 7, deviceId: "dev-lp9", authScope: "scope-lp9", authenticated: true, readOnly: false }) },
    conversation: {
      selectAndLoadThread: async id => {
        selectedThreads.push(id);
        return { ok: true };
      },
      reloadThread: async () => ({ ok: true }),
      reportThreadRead: async () => ({ reported: true, suppressed: false }),
    },
    composer: {
      clearCaches: async () => {},
      saveDraft: async () => null,
      loadDraft: async () => null,
      deleteDraft: async key => {
        deletedDrafts.push(key);
      },
      saveAbortedMessageEditRecovery: async input => {
        savedRecoveries.push({ kind: "edit", ...input });
        return { id: "aborted-edit-1" };
      },
      cancelPromptOptimizationsForThread: () => 0,
    },
    approval: { reloadQueue: async () => [] },
    sidebar: { loadSidebar: async () => true },
    transport: { request: async () => ({}) },
    messageEditBridge: {
      applyMessageEditProgress: () => {},
      applyAgyOnboardingFailure: () => false,
      cancelMessageEdit: () => {},
    },
    stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: createStreamPacerExternalStore() },
    getSelectedThreadId: () => "t-main-9",
    showNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });

  // 核对恢复工厂产出的所有回调均已注册且非空
  assert.equal(pendingHooks.getRecoveryGeneration(), 7);
  await withFakeSessionStorage(async () => {
    const prevSession = coreStateMod.session;
    coreStateMod.setSession({ device: { id: "dev-lp9" }, capabilities: {} });
    const putCalls = [];
    const origPut = coreStoresMod.recoveryStore.put;
    coreStoresMod.recoveryStore.put = async (scope, entries) => {
      putCalls.push({ scope, entries });
    };
    try {
      await pendingHooks.recoverFailedInput({
        id: "rcpt-fail-send-1",
        action: "send",
        deviceId: "dev-lp9",
        payload: { threadId: "t-main-9", prompt: "失败需恢复的正文" },
        draft: { text: "失败需恢复的正文", skills: [], attachments: [], quotes: [], goalMode: null },
      });
      assert.equal(putCalls.length, 1, "普通 send 失败输入必须写入 recoveryStore failed 分区");
      assert.equal(putCalls[0].entries[0].kind, "failed");
      assert.equal(putCalls[0].entries[0].value.draft.text, "失败需恢复的正文");

      await assert.rejects(
        () =>
          pendingHooks.recoverFailedInput({
            id: "rcpt-missing-draft",
            action: "send",
            deviceId: "dev-lp9",
            recoveryRef: "rcpt-missing-draft",
            payload: { threadId: "t-main-9", prompt: "x" },
          }),
        /本地草稿暂时无法读取/,
      );

      await pendingHooks.selectCreatedThread("t-created-9");
      assert.deepEqual(selectedThreads, ["t-created-9"]);
      assert.ok(deletedDrafts.includes("$new"), "selectCreatedThread 迁移草稿后须清理 $new 草稿");
    } finally {
      coreStoresMod.recoveryStore.put = origPut;
      coreStateMod.setSession(prevSession);
    }
  });
});

test("LP-0010：registerPendingHostHooks 生产登记全部 7 个队列回调并验证重排、引导防重复、撤回草稿与编辑释放行为", async () => {
  // 1) 长期契约：生产组装路径必须登记 LP-0010 全部 7 个队列回调
  assertRuntimeRegistersHooks("registerPendingHostHooks", [
    "applyQueueReorderResult",
    "confirmQueuedSteerDisplay",
    "reloadQueue",
    "checkQueuedMessageEdit",
    "applyWithdrawnQueuedMessageDraft",
    "completeQueuedEditAction",
    "finishQueuedMessageEdit",
  ]);

  // 2) 通过生产工厂验证 7 个队列回调的真实业务行为（搬用 05-goal-queue-compaction.case.mjs 核心约束）
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const savedDrafts = [];
  const reloadedQueueIds = [];
  const apiRequests = [];
  const threadId = "t-queue-10";

  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex" });
  liveStore.getState().ingestQueueSnapshot(threadId, {
    queuedMessages: [
      { id: "q-msg-1", clientUserMessageId: "c-q-1", prompt: "第一条排队消息" },
      { id: "q-compact-2", action: "compact", prompt: "/compact" },
    ],
    queueEpoch: "ep-1",
    queueRevision: 1,
    authoritative: true,
  });

  const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
    auth: { getState: () => ({ authEpoch: 3, deviceId: "dev-lp10", authScope: "scope-lp10", authenticated: true, readOnly: false }) },
    conversation: {
      selectAndLoadThread: async () => ({ ok: true }),
      reloadThread: async () => ({ ok: true }),
      reportThreadRead: async () => ({ reported: true, suppressed: false }),
    },
    composer: {
      clearCaches: async () => {},
      saveDraft: async (tid, draft) => {
        savedDrafts.push({ tid, draft });
        return null;
      },
      loadDraft: async () => null,
      deleteDraft: async () => {},
      saveAbortedMessageEditRecovery: async () => null,
      cancelPromptOptimizationsForThread: () => 0,
    },
    approval: {
      reloadQueue: async tid => {
        reloadedQueueIds.push(tid);
        return [];
      },
    },
    sidebar: { loadSidebar: async () => true },
    transport: {
      request: async (url, opts) => {
        apiRequests.push({ url, body: opts?.body });
        return { threadId, editId: "edit-10", operationPending: true };
      },
    },
    messageEditBridge: {
      applyMessageEditProgress: () => {},
      applyAgyOnboardingFailure: () => false,
      cancelMessageEdit: () => {},
    },
    stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: createStreamPacerExternalStore() },
    getSelectedThreadId: () => threadId,
    showNotice: () => {},
  });

  // 2a) applyQueueReorderResult：带合法 queuedMessages 同步 threadLiveStore；缺失时回退 reloadQueue
  pendingHooks.applyQueueReorderResult(threadId, {
    queuedMessages: [
      { id: "q-compact-2", action: "compact" },
      { id: "q-msg-1", clientUserMessageId: "c-q-1", prompt: "第一条排队消息" },
    ],
    queueEpoch: "ep-1",
    queueRevision: 2,
  });
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId].queue.messages.map(m => m.id),
    ["q-compact-2", "q-msg-1"],
  );
  pendingHooks.applyQueueReorderResult(threadId, { queueSyncPending: true });
  assert.deepEqual(reloadedQueueIds, [threadId]);

  // 2b) confirmQueuedSteerDisplay：普通排队消息记录已确认展示；compact 操作绝不恢复为用户消息
  pendingHooks.confirmQueuedSteerDisplay(threadId, "q-compact-2", { ok: true });
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages?.length ?? 0, 0, "压缩队列项不得恢复为用户消息");
  pendingHooks.confirmQueuedSteerDisplay(threadId, "q-msg-1", { ok: true, turnId: "turn-steer-1" });
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages?.length, 1);
  assert.equal(receiptStore.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages[0].clientMessageId, "c-q-1");

  // 2c) applyWithdrawnQueuedMessageDraft：回填草稿含锚点，且同 key 二次调用严格去重
  const applied1 = pendingHooks.applyWithdrawnQueuedMessageDraft(
    threadId,
    { messageId: "q-msg-1", draft: { text: "撤回的草稿", skills: [], attachments: [] }, queueInsertBeforeIds: ["q-compact-2"] },
    { interactive: false },
  );
  const applied2 = pendingHooks.applyWithdrawnQueuedMessageDraft(
    threadId,
    { messageId: "q-msg-1", draft: { text: "重复撤回", skills: [], attachments: [] } },
    { interactive: false },
  );
  assert.equal(applied1, true);
  assert.equal(applied2, false, "同一撤回消息回执重复触发不得二次覆盖草稿");
  assert.equal(savedDrafts.length, 1);
  assert.equal(savedDrafts[0].draft.text, "撤回的草稿");
  assert.deepEqual(savedDrafts[0].draft.queueInsertBeforeIds, ["q-compact-2"]);

  // 2d) checkQueuedMessageEdit：请求 /api/read/queueEdit 并返回 operationPending
  const prevSession = coreStateMod.session;
  coreStateMod.setSession({ device: { id: "dev-lp10" }, capabilities: { queueEditRecovery: true } });
  try {
    const checkRes = await pendingHooks.checkQueuedMessageEdit(threadId, "edit-10");
    assert.equal(apiRequests[0].url, "/api/read/queueEdit");
    assert.equal(checkRes.operationPending, true);

    // 2e) completeQueuedEditAction & finishQueuedMessageEdit：精确摘除目标 editId，不误杀同会话另一条编辑
    const makeValidQueuedEdit = (editId, previousEdit = null) => ({
      threadId,
      editId,
      deviceId: "dev-lp10",
      message: { id: `msg-${editId}` },
      originalText: "orig",
      text: "edited",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      backup: { text: "", skills: [], fileMentions: [], inlineQuotes: [] },
      state: "editing",
      previousEdit,
    });
    const olderEdit = makeValidQueuedEdit("edit-keep", null);
    const headEdit = makeValidQueuedEdit("edit-remove", olderEdit);
    queueStateMod.queuedEdits.set(threadId, headEdit);
    queueStateMod.setEditingQueuedMessage(headEdit);
    pendingHooks.completeQueuedEditAction("editQueued", { threadId, editId: "edit-remove" }, {});
    assert.equal(queueStateMod.queuedEdits.get(threadId), olderEdit, "须精确移除目标 editId 并保留前序编辑项");
    assert.equal(queueStateMod.editingQueuedMessage, null);
  } finally {
    queueStateMod.queuedEdits.delete(threadId);
    queueStateMod.setEditingQueuedMessage(null);
    coreStateMod.setSession(prevSession);
  }
});

/* ============================================================================
 * 6. LPK-hooks-02（LP-0002、LP-0013 ～ LP-0017）：通知跳转、关联会话、生命周期与侧栏钩子总装
 * ========================================================================== */

const rootAppSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
const relatedProtocolMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related.ts");
const relatedStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/related-state.ts");
const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
const sidebarListProtocolMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list.ts");
const sidebarActionsProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/actions.ts");
const paneRegistryMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
const actionsProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/actions.ts");
const uiHostHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
const capabilitiesProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/capabilities.ts");
const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

function withFakeBrowserEnv(env, fn) {
  const keys = ["window", "document", "location", "history", "localStorage", "EventTarget", "CustomEvent"];
  const prev = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(env)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, desc] of prev.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
    });
}

function createFakeEventWindow(extra = {}) {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return !event.defaultPrevented;
    },
    ...extra,
  };
}

test("LP-0002：Android 系统通知 elves-notification-open 校验、延迟暂存/消费与打开目标会话", async () => {
  // 1) 长期契约：生产总装必须登记 setPendingNotificationOpen / drainPendingNotificationOpen 并安装监听
  assertRuntimeRegistersHooks("registerSessionLifecycleHooks", ["setPendingNotificationOpen", "drainPendingNotificationOpen"]);
  assert.match(runtimeSrc, /\binstallNotificationOpenListener\b/, "useWorkspaceRuntime.ts 必须接入 installNotificationOpenListener");

  const notifMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/notificationOpen.ts");
  assert.equal(typeof notifMod.createNotificationOpenController, "function");

  // 2) 非 Android 容器不注册 elves-notification-open 监听
  const desktopWin = createFakeEventWindow();
  await withFakeBrowserEnv({ window: desktopWin, document: { querySelectorAll: () => [] } }, async () => {
    const ctrl = notifMod.createNotificationOpenController({
      isAndroidContainer: () => false,
      isReady: () => true,
      showConversationPage: () => true,
      selectThread: async () => {},
      notice: () => {},
    });
    const dispose = ctrl.installListener();
    assert.equal(desktopWin.listeners.get("elves-notification-open")?.size ?? 0, 0, "非 Android 容器不得注册通知跳转监听");
    dispose();
  });

  // 3) Android 容器内：合法/非法 detail 校验、关闭 dialog[open]、未就绪暂存、就绪后 drain、登出清空与失败提示
  const closedCalls = [];
  const makeDialog = (isConfirm = false) => ({
    classList: { contains: cls => isConfirm && cls === "confirmation-dialog" },
    close: arg => closedCalls.push(arg ?? "default"),
  });
  const dialogs = [makeDialog(false), makeDialog(true)];
  const androidWin = createFakeEventWindow();
  const opened = [];
  const notices = [];
  let ready = false;
  let switchResult = true;
  let selectError = null;

  await withFakeBrowserEnv({ window: androidWin, document: { querySelectorAll: sel => (sel === "dialog[open]" ? dialogs : []) } }, async () => {
    const ctrl = notifMod.createNotificationOpenController({
      isAndroidContainer: () => true,
      isReady: () => ready,
      showConversationPage: () => switchResult,
      selectThread: async tid => {
        if (selectError) throw selectError;
        opened.push(tid);
      },
      notice: (msg, isError) => notices.push({ msg, isError }),
    });
    const dispose = ctrl.installListener();
    try {
      const dispatch = (detail, cancelable = true) => {
        let prevented = false;
        const ev = {
          type: "elves-notification-open",
          cancelable,
          detail,
          get defaultPrevented() {
            return prevented;
          },
          preventDefault() {
            if (cancelable) prevented = true;
          },
        };
        androidWin.dispatchEvent(ev);
        return prevented;
      };

      // 非法事件静默忽略，不 preventDefault
      assert.equal(dispatch({ threadId: "ok_1" }, false), false, "非 cancelable 事件必须忽略");
      assert.equal(dispatch({ threadId: "ok_1", extra: 1 }, true), false, "包含多余字段必须忽略");
      assert.equal(dispatch(["ok_1"], true), false, "数组 detail 必须忽略");
      assert.equal(dispatch({ threadId: "bad/id" }, true), false, "非法字符 threadId 必须忽略");
      assert.equal(dispatch({ threadId: "a".repeat(121) }, true), false, "超长 threadId 必须忽略");
      assert.equal(ctrl.getPending(), null);
      assert.equal(closedCalls.length, 0);

      // 未就绪时：合法事件 preventDefault、倒序关闭 dialog（confirmation-dialog 传 cancel）、暂存 pendingNotificationOpen
      assert.equal(dispatch({ threadId: "thread_ok-1" }, true), true);
      assert.deepEqual(closedCalls, ["cancel", "default"], "必须倒序关闭 dialog[open] 且确认弹窗传 cancel");
      assert.equal(ctrl.getPending(), "thread_ok-1");
      assert.deepEqual(opened, []);

      // 登出清空后 drain 不再打开旧授权会话
      ctrl.setPending(null);
      ready = true;
      ctrl.drainPending();
      assert.deepEqual(opened, [], "setPendingNotificationOpen(null) 清空后不得再打开旧会话");

      // 再次未就绪暂存 -> 就绪后异步 showConversationPage 返回 true 打开目标会话
      ready = false;
      assert.equal(dispatch({ threadId: "thread_ok-2" }, true), true);
      assert.equal(ctrl.getPending(), "thread_ok-2");
      ready = true;
      switchResult = Promise.resolve(true);
      ctrl.drainPending();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(ctrl.getPending(), null);
      assert.deepEqual(opened, ["thread_ok-2"]);

      // 异步 showConversationPage 返回 false 时中止打开
      switchResult = Promise.resolve(false);
      assert.equal(dispatch({ threadId: "thread_abort" }, true), true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(opened, ["thread_ok-2"]);

      // selectThread 失败时给出错误提示
      switchResult = true;
      selectError = new Error("目标会话不存在");
      assert.equal(dispatch({ threadId: "thread_fail" }, true), true);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(notices.at(-1)?.isError, true);
      assert.match(notices.at(-1)?.msg || "", /无法打开通知关联的会话：目标会话不存在/);
    } finally {
      dispose();
    }
  });
});

test("LP-0013：registerRelatedSessionHooks 生产全量登记与关联会话缺失四分支/返回父会话/hash 同步", async () => {
  // 1) 长期契约：生产组装必须调用 registerRelatedSessionHooks 并登记全部 4 个回调
  assertRuntimeRegistersHooks("registerRelatedSessionHooks", [
    "clearMissingThreadSelection",
    "returnToParentSession",
    "syncRelatedSessionLayout",
    "syncThreadHash",
  ]);
  assert.equal(typeof relatedProtocolMod.createWorkspaceRelatedSessionHostHooks, "function");
  assert.equal(typeof relatedProtocolMod.getRelatedSessionHooks, "function");

  const notices = [];
  const selectedCalls = [];
  let welcomeCalls = 0;
  let retryRecoveryCalls = 0;
  let historyBackCalls = 0;
  const historyRecords = [];
  let currentHistoryState = {};
  const fakeLocation = { pathname: "/", search: "", hash: "" };
  const fakeHistory = {
    get state() {
      return currentHistoryState;
    },
    pushState(state, _title, url) {
      currentHistoryState = state;
      fakeLocation.hash = url.includes("#") ? `#${url.split("#")[1]}` : "";
      historyRecords.push({ op: "push", state, url });
    },
    replaceState(state, _title, url) {
      currentHistoryState = state;
      fakeLocation.hash = url.includes("#") ? `#${url.split("#")[1]}` : "";
      historyRecords.push({ op: "replace", state, url });
    },
    back() {
      historyBackCalls += 1;
    },
  };
  let openPreviewClosed = 0;
  let hasOpenPreview = false;
  const fakeDocument = {
    hidden: false,
    querySelector: sel =>
      sel.includes("#image-preview-dialog") && hasOpenPreview
        ? {
            close() {
              openPreviewClosed += 1;
            },
          }
        : null,
  };
  const fakeWindow = createFakeEventWindow({ location: fakeLocation, history: fakeHistory });

  const prevSession = coreStateMod.session;
  const prevView = relatedStateMod.relatedSessionView;
  const prevPane = paneRegistryMod.getMainConversationPane();
  const prevUiNotice = uiHostHooksMod.notice;
  const mainState = { threadId: "side-1", thread: null, turns: new Map(), creating: false };
  const fakePane = {
    primaryMain: true,
    state: mainState,
    setThread(next) {
      mainState.thread = next;
    },
    setHistoryState(next) {
      mainState.historyState = next;
    },
  };

  await withFakeBrowserEnv({ window: fakeWindow, document: fakeDocument, location: fakeLocation, history: fakeHistory }, async () => {
    coreStateMod.setSession({ device: { id: "dev-lp13" }, capabilities: {} });
    paneRegistryMod.registerMainConversationPane(fakePane);
    uiHostHooksMod.registerProtocolUiHooks({ notice: (msg, isError) => notices.push({ msg, isError }) });
    actionsProtoMod.registerActions({
      renderMessages: () => {},
      renderSidebar: () => {},
      selectThread: async (id, opts) => {
        selectedCalls.push({ id, opts });
        mainState.threadId = id;
      },
      showWelcome: () => {
        welcomeCalls += 1;
        mainState.threadId = null;
      },
      retryConnectionRecovery: () => {
        retryRecoveryCalls += 1;
      },
    });
    try {
      const hooks = relatedProtocolMod.createWorkspaceRelatedSessionHostHooks({
        selectThread: async (id, opts) => {
          selectedCalls.push({ id, opts });
          mainState.threadId = id;
        },
        showWelcome: () => {
          welcomeCalls += 1;
          mainState.threadId = null;
        },
        retryConnectionRecovery: () => {
          retryRecoveryCalls += 1;
        },
        onNotice: (msg, isError) => notices.push({ msg, isError }),
      });
      relatedProtocolMod.registerRelatedSessionHooks(hooks);

      // 2a) syncThreadHash：写入 elvesRelatedSession，同条目 replace 不复活已失效的 returnToParent
      const lp13Scope = capabilitiesProtoMod.privateInputScope(coreStateMod.session);
      const owner = relatedStateMod.relatedNavigationOwner;
      relatedStateMod.setRelatedSessionView({
        scope: lp13Scope,
        threadId: "side-1",
        parentThreadId: "main-1",
        openedFromThreadId: "main-1",
        kind: "side",
        name: "侧边",
        ephemeral: false,
        owner,
        returnToParent: true,
      });
      hooks.syncThreadHash("side-1", { replace: false });
      assert.equal(currentHistoryState[relatedStateMod.relatedHistoryKey]?.threadId, "side-1");
      assert.equal(currentHistoryState[relatedStateMod.relatedHistoryKey]?.returnToParent, true);

      // 同条目 replaceState 若既有条目 returnToParent 已被清除，不得复活
      delete currentHistoryState[relatedStateMod.relatedHistoryKey].returnToParent;
      hooks.syncThreadHash("side-1", { replace: true });
      assert.equal(currentHistoryState[relatedStateMod.relatedHistoryKey]?.returnToParent, undefined, "同条目 replace 不得复活已失效的 returnToParent");

      // 2b) returnToParentSession：关闭打开的媒体预览，纯 H2 历史走 history.back()；存在嵌套工具路由则直返父会话
      currentHistoryState[relatedStateMod.relatedHistoryKey] = { ...relatedStateMod.relatedSessionView, returnToParent: true };
      hasOpenPreview = true;
      await relatedProtocolMod.returnToParentSession();
      assert.equal(openPreviewClosed, 1, "返回父会话前必须关闭打开的媒体预览弹窗");
      assert.equal(historyBackCalls, 1, "纯本页 H2 历史应走 history.back()");
      assert.equal(relatedStateMod.relatedBackPending, true);

      // 存在嵌套工具路由 elvesFiles 时，必须跳过 history.back() 直返父会话
      relatedStateMod.setRelatedBackPending(false);
      hasOpenPreview = false;
      currentHistoryState.elvesFiles = { open: true };
      await relatedProtocolMod.returnToParentSession();
      assert.equal(selectedCalls.at(-1)?.id, "main-1", "嵌套工具路由下必须直返父会话");
      assert.equal(selectedCalls.at(-1)?.opts?.replaceHistory, true);
      delete currentHistoryState.elvesFiles;

      // 2c) clearMissingThreadSelection 四分支
      // 分支 1：持久侧边 -> 返回父会话 + 提示
      mainState.threadId = "side-persist";
      mainState.thread = { id: "side-persist", ephemeral: false };
      relatedStateMod.setRelatedSessionView({
        scope: lp13Scope,
        threadId: "side-persist",
        parentThreadId: "main-1",
        openedFromThreadId: "main-1",
        kind: "side",
        ephemeral: false,
      });
      assert.equal(await relatedProtocolMod.clearMissingThreadSelection("side-persist"), true);
      assert.equal(selectedCalls.at(-1)?.id, "main-1");
      assert.match(notices.at(-1)?.msg || "", /此持久侧边已不可读取，已返回主会话/);

      // 分支 2：临时侧边 -> 保留只读过期态 sideThreadExpired
      mainState.threadId = "side-temp";
      mainState.thread = { id: "side-temp", ephemeral: true };
      relatedStateMod.setRelatedSessionView({
        scope: lp13Scope,
        threadId: "side-temp",
        parentThreadId: "main-1",
        openedFromThreadId: "main-1",
        kind: "side",
        ephemeral: true,
      });
      assert.equal(await relatedProtocolMod.clearMissingThreadSelection("side-temp"), true);
      assert.equal(mainState.thread?.sideThreadExpired, true, "临时侧边缺失应转为过期只读态");

      // 分支 3：只读子智能体 -> 返回父会话并提示
      mainState.threadId = "sub-1";
      mainState.thread = { id: "sub-1", viewKind: "subagent" };
      relatedStateMod.setRelatedSessionView({
        scope: lp13Scope,
        threadId: "sub-1",
        parentThreadId: "main-1",
        openedFromThreadId: "main-1",
        kind: "subagent",
      });
      assert.equal(await relatedProtocolMod.clearMissingThreadSelection("sub-1"), true);
      assert.equal(selectedCalls.at(-1)?.id, "main-1");
      assert.match(notices.at(-1)?.msg || "", /子智能体已不可读取，已返回主会话/);

      // 分支 4：普通主会话 -> 退回欢迎页 + 提示 + retryConnectionRecovery
      mainState.threadId = "main-gone";
      mainState.thread = { id: "main-gone" };
      relatedStateMod.setRelatedSessionView(null);
      assert.equal(await relatedProtocolMod.clearMissingThreadSelection("main-gone"), true);
      assert.equal(welcomeCalls, 1);
      assert.equal(retryRecoveryCalls, 1);
      assert.match(notices.at(-1)?.msg || "", /当前会话已不存在，已返回会话列表/);
    } finally {
      relatedStateMod.setRelatedSessionView(prevView);
      relatedStateMod.setRelatedBackPending(false);
      paneRegistryMod.unregisterMainConversationPane(fakePane);
      if (prevPane) paneRegistryMod.registerMainConversationPane(prevPane);
      coreStateMod.setSession(prevSession);
      uiHostHooksMod.registerProtocolUiHooks({ notice: prevUiNotice });
    }
  });
});

test("LP-0014：registerSessionLifecycleHooks 生产登记第 1 组 15 个回调并验证核心清理与恢复行为", async () => {
  assertRuntimeRegistersHooks("registerSessionLifecycleHooks", [
    "closeActiveMediaPreviews",
    "syncAppearanceThemeControls",
    "cancelAllQuestionAutoAdvance",
    "resetClaudeUsage",
    "syncClaudeUsage",
    "syncComposerMetrics",
    "clearPrivateInputs",
    "restorePrivateInputs",
    "restoreSmallInputRecoveries",
    "rememberDraft",
    "resetComposerMetrics",
    "closeContextUsageTip",
    "promptSelection",
    "focusPromptEditor",
    "syncHistoryButtons",
  ]);
  assert.equal(typeof lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks, "function");
  assert.equal(typeof lifecycleHooksMod.getSessionLifecycleHooks, "function");

  let remembered = 0;
  let clearedPrivate = 0;
  let restoredPrivate = 0;
  let scopeReady = 0;
  let autoAdvanceEvents = 0;
  let dialogClosed = 0;
  const fakeWin = createFakeEventWindow();
  fakeWin.addEventListener("elves:cancel-question-auto-advance", () => {
    autoAdvanceEvents += 1;
  });
  let focused = false;
  let selRange = null;
  const fakePrompt = {
    value: "hello world",
    selectionStart: 2,
    selectionEnd: 5,
    isConnected: true,
    closest: () => null,
    focus: () => {
      focused = true;
    },
    setSelectionRange: (s, e) => {
      selRange = [s, e];
    },
  };
  let hasOpenDialog = false;
  const fakeDoc = {
    hidden: false,
    documentElement: { dataset: {} },
    querySelector: sel => {
      if (sel === "dialog[open]") return hasOpenDialog ? { open: true } : null;
      return null;
    },
    querySelectorAll: sel => {
      if (sel.includes("image-preview-dialog")) {
        return [{ close: () => (dialogClosed += 1) }];
      }
      return [];
    },
  };
  const memStorage = createMemoryStorageLike();

  await withFakeBrowserEnv({ window: fakeWin, document: fakeDoc, localStorage: memStorage }, async () => {
    const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({
      rememberCurrentDraft: () => {
        remembered += 1;
      },
      clearPrivateInputs: async () => {
        clearedPrivate += 1;
      },
      restorePrivateInputs: async (_latest, opts) => {
        restoredPrivate += 1;
        opts?.onAuthorizedScopeReady?.();
      },
      getRecoveryScope: () => "dev-lp14",
    });

    hooks.closeActiveMediaPreviews();
    assert.equal(dialogClosed, 1, "closeActiveMediaPreviews 须关闭打开的媒体灯箱");

    hooks.cancelAllQuestionAutoAdvance();
    assert.equal(autoAdvanceEvents, 1, "cancelAllQuestionAutoAdvance 须广播取消问题自动推进事件");

    hooks.rememberDraft();
    assert.equal(remembered, 1, "rememberDraft 须触发当前草稿立即保存");

    await hooks.clearPrivateInputs({ persisted: false });
    assert.equal(clearedPrivate, 1);

    await hooks.restorePrivateInputs({}, { onAuthorizedScopeReady: () => (scopeReady += 1) });
    assert.equal(restoredPrivate, 1);
    assert.equal(scopeReady, 1);

    const sel = hooks.promptSelection(fakePrompt);
    assert.deepEqual({ start: sel?.start, end: sel?.end }, { start: 2, end: 5 }, "promptSelection 须返回准确光标选区");

    assert.equal(hooks.focusPromptEditor(fakePrompt, { selection: { start: 1, end: 4 } }), true);
    assert.equal(focused, true);
    assert.deepEqual(selRange, [1, 4]);

    const passive = { intent: "passive-restore", requireActiveAfterFocus: true, selection: sel };
    fakeDoc.activeElement = null;
    assert.equal(hooks.focusPromptEditor(fakePrompt, passive), false, "未实际获焦不能消费前台恢复快照");
    assert.deepEqual(selRange, [1, 4], "聚焦失败不能改写选区");
    fakeDoc.activeElement = fakePrompt;
    assert.equal(hooks.focusPromptEditor(fakePrompt, passive), true);
    assert.deepEqual(selRange, [2, 5]);

    hasOpenDialog = true;
    assert.equal(hooks.focusPromptEditor(fakePrompt), false, "存在打开模态弹窗时 focusPromptEditor 必须返回 false");
  });
});

test("LP-0015：registerSessionLifecycleHooks 生产登记第 2 组 15 个回调并验证重连补读与目标/侧边/窗口模式行为", async () => {
  assertRuntimeRegistersHooks("registerSessionLifecycleHooks", [
    "selectedThreadReadIncomplete",
    "resetMessages",
    "flushPendingTranscriptPersists",
    "rememberTranscript",
    "restoreGoalComposerDrafts",
    "resumePendingGoalEditReceipts",
    "invalidateFileMenuCapabilities",
    "cancelPendingFileContextMenu",
    "stopActivityTimer",
    "syncActivityTimer",
    "finishQueueDrag",
    "scheduleRelatedSessionCheck",
    "resetRelatedSessions",
    "scheduleRelatedOperationCheck",
    "applyWorkspaceWindowMode",
  ]);

  let selectedIncomplete = true;
  let resetMessagesCount = 0;
  let flushedTranscripts = 0;
  let rememberedTranscript = 0;
  let resumedGoalReceipts = 0;
  let invalidatedFileMenu = 0;
  const fakeDoc = {
    hidden: false,
    documentElement: { dataset: {} },
    querySelectorAll: () => [],
  };
  const fakeLoc = { search: "?sessionWindow=1", pathname: "/", hash: "" };
  const fakeWin = createFakeEventWindow({ location: fakeLoc, __ELVES_CLIENT__: { open: () => {} } });

  const prevSession = coreStateMod.session;
  await withFakeBrowserEnv({ window: fakeWin, document: fakeDoc, location: fakeLoc }, async () => {
    coreStateMod.setSession({ transport: "desktop", device: { id: "dev-lp15" }, capabilities: {} });
    try {
      const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({
        isSelectedThreadReadIncomplete: () => selectedIncomplete,
        resetMessages: () => {
          resetMessagesCount += 1;
        },
        flushPendingTranscriptPersists: () => {
          flushedTranscripts += 1;
        },
        rememberTranscript: () => {
          rememberedTranscript += 1;
        },
        resumePendingGoalEditReceipts: () => {
          resumedGoalReceipts += 1;
        },
        invalidateFileMenuCapabilities: () => {
          invalidatedFileMenu += 1;
        },
        isDesktopClient: () => true,
      });

      assert.equal(hooks.selectedThreadReadIncomplete(), true, "未读完会话必须返回 true 触发重连补读");
      selectedIncomplete = false;
      assert.equal(hooks.selectedThreadReadIncomplete(), false);

      hooks.resetMessages();
      hooks.flushPendingTranscriptPersists();
      hooks.rememberTranscript();
      hooks.resumePendingGoalEditReceipts();
      hooks.invalidateFileMenuCapabilities();
      assert.equal(resetMessagesCount, 1);
      assert.equal(flushedTranscripts, 1);
      assert.equal(rememberedTranscript, 1);
      assert.equal(resumedGoalReceipts, 1);
      assert.equal(invalidatedFileMenu, 1);

      // 独立会话窗口模式：桌面客户端 + ?sessionWindow=1 设置 dataset.sessionWindow = "true"
      hooks.applyWorkspaceWindowMode();
      assert.equal(fakeDoc.documentElement.dataset.sessionWindow, "true");

      // 非桌面远程会话即使带 ?sessionWindow=1 也不得进入独立窗口模式
      coreStateMod.setSession({ transport: "remote", device: { id: "dev-lp15" }, capabilities: {} });
      hooks.applyWorkspaceWindowMode();
      assert.equal(fakeDoc.documentElement.dataset.sessionWindow, undefined, "远程网页不得因 sessionWindow 参数进入独立窗口布局");

      // 生产运行时连接 session 后必须主动调用 applyWorkspaceWindowMode() 同步独立窗口标记，且根据 transport 响应式判定
      assert.match(
        runtimeSrc,
        /sessionLifecycleHooks\.applyWorkspaceWindowMode\?\.\(\)/,
        "useWorkspaceRuntime 拿到 sessionSnapshot 后必须主动调用 applyWorkspaceWindowMode() 清除远程残留或激活桌面 #thread= 独立窗口",
      );
    } finally {
      coreStateMod.setSession(prevSession);
    }
  });
});

test("LP-0016：registerSessionLifecycleHooks 生产登记第 3 组 6 个回调并验证窗口标题、侧边租约、延迟侧栏与活跃动效同步", async () => {
  assertRuntimeRegistersHooks("registerSessionLifecycleHooks", [
    "installSessionWindowTitleSync",
    "syncSideThreadPresence",
    "flushDeferredSidebarRender",
    "checkThreadDeletion",
    "warmMarkdownRenderer",
    "syncSessionActiveAnimations",
  ]);

  let sidebarRenderCount = 0;
  const deletionChecks = [];
  const orbitAnim = { animationName: "session-active-orbit", playState: "running", startTime: 320, timeline: { currentTime: 500 } };
  const pausedAnim = { animationName: "session-active-halo", playState: "paused", startTime: 240, timeline: { currentTime: 500 } };
  const otherAnim = { animationName: "fade-in", playState: "running", startTime: 180, timeline: { currentTime: 500 } };
  const sidebarContentNode = { _sidebarHiddenDeferred: true, _sidebarHiddenDeferredProjectionOnly: false };
  const fakeDoc = {
    hidden: false,
    title: "Elves",
    documentElement: { dataset: { pageHidden: "false", sessionWindow: "true" }, getAttribute: () => "false" },
    getElementById: id => (id === "sidebar-content" ? sidebarContentNode : null),
    querySelector: sel => (sel === "#sidebar-content" ? sidebarContentNode : null),
    querySelectorAll: sel => (sel.includes("session-active-rotor") ? [{ getAnimations: () => [orbitAnim, pausedAnim, otherAnim] }] : []),
  };
  const fakeWin = createFakeEventWindow();

  await withFakeBrowserEnv({ window: fakeWin, document: fakeDoc }, async () => {
    const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({
      renderSidebar: () => {
        sidebarRenderCount += 1;
      },
      checkThreadDeletion: async (record, opts) => {
        deletionChecks.push({ record, opts });
      },
    });

    // 1) syncSessionActiveAnimations：可见态归零运行中彗星动画，跳过暂停与非目标动画
    hooks.syncSessionActiveAnimations(fakeDoc);
    assert.equal(orbitAnim.startTime, 0, "运行中 session-active-orbit 动画 startTime 须归零");
    assert.equal(pausedAnim.startTime, 240, "paused 动画不得改写");
    assert.equal(otherAnim.startTime, 180, "非星轨彗星动画不得改写");

    // 隐藏态零干预
    orbitAnim.startTime = 99;
    fakeDoc.hidden = true;
    hooks.syncSessionActiveAnimations(fakeDoc);
    assert.equal(orbitAnim.startTime, 99, "文档隐藏态不得修改动画相位");

    // 2) flushDeferredSidebarRender：隐藏态返回 false，切回可见态立即冲刷并复位标记
    assert.equal(hooks.flushDeferredSidebarRender(), false);
    assert.equal(sidebarRenderCount, 0);
    fakeDoc.hidden = false;
    assert.equal(hooks.flushDeferredSidebarRender(), true);
    assert.equal(sidebarRenderCount, 1);
    assert.equal(sidebarContentNode._sidebarHiddenDeferred, false);

    // 3) checkThreadDeletion 透传核对记录与参数
    await hooks.checkThreadDeletion({ id: "del-1", threadId: "t-1" }, { background: true });
    assert.equal(deletionChecks.length, 1);
    assert.equal(deletionChecks[0].record.id, "del-1");

    // 4) warmMarkdownRenderer 返回 Promise
    assert.equal(typeof hooks.warmMarkdownRenderer()?.then, "function");

    // 5) installSessionWindowTitleSync 须同步标题为「<标题> · Elves」，且生产运行时连接后主动安装；shellGlobalInputModel 也保持同后缀
    const headingNode = { textContent: "LP-0016-动态同步标题" };
    let observerCb = null;
    const prevMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class FakeMO {
      constructor(cb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    };
    const prevGetById = fakeDoc.getElementById;
    fakeDoc.getElementById = id => (id === "app" ? {} : id === "thread-title" ? headingNode : prevGetById(id));
    try {
      hooks.installSessionWindowTitleSync();
      assert.equal(fakeDoc.title, "LP-0016-动态同步标题 · Elves", "独立窗口标题必须带「 · Elves」后缀（对齐 side-panel.js:34）");
      headingNode.textContent = "更新后的标题";
      observerCb?.();
      assert.equal(fakeDoc.title, "更新后的标题 · Elves", "#thread-title 变化后须实时同步为「<新标题> · Elves」");
    } finally {
      globalThis.MutationObserver = prevMO;
      fakeDoc.getElementById = prevGetById;
    }
    const shellInputModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellGlobalInputModel.ts");
    assert.equal(
      shellInputModelMod.resolveSessionWindowDocumentTitle("LP-0016-动态同步标题", "Elves"),
      "LP-0016-动态同步标题 · Elves",
      "shellGlobalInputModel.resolveSessionWindowDocumentTitle 须统一输出「<标题> · Elves」防止双写覆写",
    );
    assert.match(
      runtimeSrc,
      /sessionLifecycleHooks\.installSessionWindowTitleSync\?\.\(\)/,
      "useWorkspaceRuntime 连接后必须主动调用 installSessionWindowTitleSync()",
    );
  });
});

test("LP-0017：registerSidebarListPriorityHooks 生产全量登记、hasUnsentDraft 10s 保护、copySessionId 跨后端格式与跨标签页 storage 同步", async () => {
  // 1) 长期契约：生产组装登记全部 8 个侧栏优先回调与跨标签页同步；WorkspaceRootApp 传 hasUnsentDraft 并走 copySessionId
  assertRuntimeRegistersHooks("registerSidebarListPriorityHooks", [
    "getActivePopup",
    "renderSidebar",
    "threadHasUnsentDraft",
    "copyText",
    "copySessionId",
    "applicationIcon",
    "reconcileSelectedThread",
    "markVisibleThreadRead",
  ]);
  assert.match(
    runtimeSrc,
    /\binstallSidebarPrioritySortSync\s*\(\s*\{[\s\S]*?sidebarStore:\s*workspaceStores\.sidebar/,
    "useWorkspaceRuntime.ts 必须通过单一 installSidebarPrioritySortSync 入口同步协议缓存与 sidebarStore",
  );
  assert.doesNotMatch(
    runtimeSrc,
    /\binstallSidebarPriorityStorageSync\s*\(/,
    "useWorkspaceRuntime.ts 不得再同时挂载第二套 installSidebarPriorityStorageSync（OPT-052）",
  );
  assert.match(rootAppSrc, /\bhasUnsentDraft\s*:/, "WorkspaceRootApp.tsx 渲染 WorkspaceSidebar 时必须传入 hasUnsentDraft");
  assert.doesNotMatch(
    rootAppSrc,
    /onCopyThreadSessionId:\s*thread\s*=>\s*copyText\(\s*thread\.nativeId\s*\|\|\s*thread\.id\s*\)/,
    "WorkspaceRootApp.tsx 不得绕过 session-id-copy.js 直接复制 thread.nativeId || thread.id",
  );

  // 2) 状态优先切离保护时长：聚焦保位后切离，有草稿 10s vs 无草稿 4s
  const stepWithDraft = sidebarListProtocolMod.stepPriorityDemotionState({
    previousPending: { "t-draft": true, "t-clean": true },
    baseIds: ["t-draft", "t-clean"],
    pendingById: new Map([
      ["t-draft", false],
      ["t-clean", false],
    ]),
    existingEntries: {
      "t-draft": { mode: "focus-hold", dueAt: null },
      "t-clean": { mode: "focus-hold", dueAt: null },
    },
    nowMs: 1000,
    focusedId: null,
    blocked: false,
    hasUnsentDraft: id => id === "t-draft",
  });
  assert.equal(stepWithDraft.scheduledDueAt.get("t-draft"), 11000, "有未发送草稿切离必须延迟 10000ms 沉降");
  assert.equal(stepWithDraft.scheduledDueAt.get("t-clean"), 5000, "无草稿切离必须延迟 4000ms 沉降");

  // 3) copySessionId 跨后端格式化：WSL / 本机 / 非法拒绝
  const copied = [];
  const hooks = sidebarListProtocolMod.createWorkspaceSidebarListPriorityHostHooks({
    copyText: async text => {
      copied.push(text);
      return true;
    },
    renderSidebar: () => {},
    threadHasUnsentDraft: () => false,
    getActivePopup: () => null,
    applicationIcon: () => null,
    reconcileSelectedThread: () => {},
    markVisibleThreadRead: async () => {},
  });
  assert.equal(
    await hooks.copySessionId({
      id: "claude-12345678-1234-1234-1234-123456789abc",
      nativeId: "12345678-1234-1234-1234-123456789abc",
      backend: "claude",
      instanceId: "claude:wsl:wsl-cc-us",
      wslDistribution: "wsl-cc-us",
    }),
    true,
  );
  assert.equal(copied.at(-1), "wsl-cc-us claude 12345678-1234-1234-1234-123456789abc");
  assert.equal(await hooks.copySessionId({ id: "t-local", nativeId: "native-1", backend: "codex" }), true);
  assert.equal(copied.at(-1), "codex native-1");
  assert.equal(
    await hooks.copySessionId({ id: "t-bad-wsl", nativeId: "native-2", backend: "claude", instanceId: "claude:wsl:u1", wslDistribution: "" }),
    false,
    "WSL 实例缺少发行版名称时必须拒绝复制",
  );

  // 4) installSidebarPrioritySortSync 跨标签页 storage 只读投影重绘，绝不回写 localStorage
  const fakeWin = createFakeEventWindow();
  const memStorage = createMemoryStorageLike();
  let storageWrites = 0;
  const origSetItem = memStorage.setItem;
  memStorage.setItem = (k, v) => {
    storageWrites += 1;
    return origSetItem(k, v);
  };
  let storageRemoves = 0;
  const origRemoveItem = memStorage.removeItem;
  memStorage.removeItem = k => {
    storageRemoves += 1;
    return origRemoveItem(k);
  };
  let renderCalls = 0;
  const fakeDoc = {
    hidden: false,
    querySelector: sel => (sel === "#sidebar-content" ? { id: "sidebar-content" } : null),
  };
  const sbStore = sidebarStoreMod.createSidebarStore({ localStorage: memStorage });
  sbStore.getState().setScope("dev-lp17");
  sbStore.getState().setPrioritySort("status", { authoritative: false });

  const prevSession = coreStateMod.session;
  const prevPrioritySort = sidebarActionsProtoMod.sidebarFilters.prioritySort;
  await withFakeBrowserEnv({ window: fakeWin, document: fakeDoc, localStorage: memStorage }, async () => {
    coreStateMod.setSession({ device: { id: "dev-lp17" } });
    const lp17Scope = capabilitiesProtoMod.privateInputScope(coreStateMod.session);
    sbStore.getState().setScope(lp17Scope);
    sbStore.getState().setPrioritySort("status", { authoritative: false });
    sidebarActionsProtoMod.sidebarFilters.prioritySort = "status";
    sidebarListProtocolMod.registerSidebarListPriorityHooks({
      renderSidebar: () => {
        renderCalls += 1;
        // 模拟真实 useWorkspaceRuntime.ts:3097 的 renderSidebar 实现，验证真实 DOM 存在 #sidebar-content 时不会导致 sidebarStore.revision 连续递增 2 次
        sbStore.setState(s => ({ revision: s.revision + 1 }));
      },
    });
    try {
      const dispose = sidebarListProtocolMod.installSidebarPrioritySortSync({
        win: fakeWin,
        doc: fakeDoc,
        sidebarStore: sbStore,
      });
      try {
        assert.equal(fakeWin.listeners.get("storage")?.size, 1, "跨标签页优先序同步必须仅注册 1 个 window storage 监听器");
        const key = sidebarListProtocolMod.recentPriorityOrderStorageKey(lp17Scope);
        const payload = JSON.stringify({ version: 1, order: ["t2", "t1"], pending: ["t2"] });
        const revBefore = sbStore.getState().revision;
        fakeWin.dispatchEvent({ type: "storage", key, newValue: payload });
        assert.equal(renderCalls, 0, "sidebarStore 已完成只读投影并递增 revision 时，不得重复调用 renderSidebar 触发二次 setState");
        assert.equal(sbStore.getState().revision, revBefore + 1, "真实存在 #sidebar-content 时单次 StorageEvent 仍只能递增 sidebarStore.revision 1 次");
        assert.deepEqual(sbStore.getState().priorityStatusOrder?.order, ["t2", "t1"], "sidebarStore 应同步最新只读投影次序");
        assert.equal(storageWrites, 0, "storage 同步回调严禁回写 localStorage");
        assert.equal(storageRemoves, 0, "storage 同步回调严禁删除 localStorage");

        // newValue === null 清空本地状态且不触发重绘/不回写
        fakeWin.dispatchEvent({ type: "storage", key, newValue: null });
        assert.equal(renderCalls, 0);
        assert.equal(sbStore.getState().priorityStatusOrder, null);
        assert.equal(storageWrites, 0);
        assert.equal(storageRemoves, 0);

        // 页面隐藏态（document.hidden 或 data-page-hidden="true"）不触发重绘且不覆盖前台内存排序
        fakeDoc.hidden = true;
        fakeWin.dispatchEvent({ type: "storage", key, newValue: payload });
        assert.equal(renderCalls, 0);
        assert.equal(sbStore.getState().priorityStatusOrder, null);
        fakeDoc.hidden = false;
        fakeDoc.documentElement = { getAttribute: attr => (attr === "data-page-hidden" ? "true" : null), dataset: { pageHidden: "true" } };
        fakeWin.dispatchEvent({ type: "storage", key, newValue: payload });
        assert.equal(renderCalls, 0, "data-page-hidden=true 隐藏态下不得触发前台投影重绘");
        assert.equal(sbStore.getState().priorityStatusOrder, null, "data-page-hidden=true 隐藏态下不得覆盖前台内存排序");
      } finally {
        dispose();
      }

      // 兼容对照：旧无 sidebarStore 模式下，installSidebarPrioritySortSync 仍经 renderSidebar() 触发只读投影重绘 1 次
      fakeDoc.hidden = false;
      fakeDoc.documentElement = { getAttribute: () => null, dataset: {} };
      let legacyRenderCalls = 0;
      sidebarListProtocolMod.registerSidebarListPriorityHooks({
        renderSidebar: () => {
          legacyRenderCalls += 1;
        },
      });
      const disposeLegacy = sidebarListProtocolMod.installSidebarPrioritySortSync({ win: fakeWin, doc: fakeDoc });
      try {
        const key = sidebarListProtocolMod.recentPriorityOrderStorageKey(lp17Scope);
        const payload = JSON.stringify({ version: 1, order: ["t1", "t2"], pending: ["t1"] });
        fakeWin.dispatchEvent({ type: "storage", key, newValue: payload });
        assert.equal(legacyRenderCalls, 1, "未传 sidebarStore 的旧协议模式下仍须通过 renderSidebar() 触发 1 次重绘");
      } finally {
        disposeLegacy();
      }
    } finally {
      sidebarActionsProtoMod.sidebarFilters.prioritySort = prevPrioritySort;
      coreStateMod.setSession(prevSession);
    }
  });
});

/* ============================================================================
 * LPK-live-store-01：LP-0227 / LP-0233 / LP-0234 / LP-0238 / LP-0239 / LP-0292
 * ========================================================================== */

test("LP-0227：[P0-4][R2-BUG03] 未打开线程先收 serverRequest/resolved 再打开热同步，零崩溃且过滤已解决审批（搬自 conversation-pane-parity-streaming.test.mjs:346）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  const threadId = "req-parity-p0";
  const serverRequests = [
    { id: "req-done-p0", method: "item/commandExecution/requestApproval", params: { command: "echo done-p0" } },
    { id: "req-keep-p0", method: "item/commandExecution/requestApproval", params: { command: "echo keep-p0" } },
  ];

  // 主面板与侧边面板两条链路均验证（对应桌面/手机主侧矩阵）
  for (const paneKind of ["main", "side"]) {
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    let selectedId = "other-thread";

    const bridge = createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => selectedId,
      resolveOwnerKeysForThread: tid => (tid === selectedId ? [MAIN_RECEIPT_OWNER_KEY] : []),
    });

    // 1) 未打开 threadId 前收到 serverRequest/resolved：此时无 owner、requests === null，零崩溃并记录 completed
    assert.doesNotThrow(() => {
      bridge.receive({ method: "serverRequest/resolved", params: { threadId, requestId: "req-done-p0" } });
    });

    // 2) 打开目标线程（带旧快照包含 req-done-p0 与 req-keep-p0），再推流式增量覆盖热同步
    if (paneKind === "main") selectedId = threadId;
    const ctrl = createConversationController({
      paneId: `${paneKind}-p0-4`,
      paneKind,
      initialThreadId: paneKind === "side" ? threadId : null,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "dev-p0-4",
        requestJson: async pathName => {
          if (pathName === "/api/read/thread") {
            return { thread: { id: threadId, title: "审批测试", status: { type: "idle" }, requests: serverRequests } };
          }
          if (pathName === "/api/read/history") {
            return {
              data: [{ id: "req-turn-1", status: "inProgress", items: [{ id: "req-a1", type: "agentMessage", text: "审批等待正文" }] }],
              nextCursor: null,
            };
          }
          return { ok: true };
        },
      },
    });
    if (paneKind === "main") await ctrl.selectAndLoadThread(threadId);
    else await ctrl.reloadThread(threadId);

    bridge.receive({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: "req-turn-1", itemId: "req-a1", delta: "·热同步" },
    });

    const ownerKey = paneKind === "main" ? MAIN_RECEIPT_OWNER_KEY : sideReceiptOwnerKey(threadId);
    const approvals = receipt.getState().owners[ownerKey]?.approvals ?? [];
    const commands = approvals.map(a => a.params?.command);
    assert.equal(commands.includes("echo keep-p0"), true, `[${paneKind}] 未解决审批 echo keep-p0 必须展示`);
    assert.equal(commands.includes("echo done-p0"), false, `[${paneKind}] 已解决审批 echo done-p0 不得复活`);
    ctrl.dispose();
  }
});

test("LP-0233：当前主会话回复/审批侧栏即时同步图标且不切会话；占用锁优先于审批/未读且不叠显等待胶囊，释放后恢复（搬自 06-sidebar-prompt-queue-receipts:1163,1194）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { resolveSessionStatus, resolveThreadSecondaryBadges } = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const badgesSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/shell/SidebarRowBadges.tsx"), "utf8");

  const prevSessionSnap = useSessionStore.getState();
  try {
    // 1) 当前主会话回复(chatMore)/审批(textCheck)事件即时同步侧栏全部重复行，处理后恢复图标且不切换选中会话（搬自 06:1163）
    const threadId = "t-regular-lp233";
    const rowA = { id: threadId, title: "普通会话", hasUnreadTurn: false, requests: [] };
    const rowPinned = { id: threadId, title: "普通会话", hasUnreadTurn: false, requests: [] };
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: threadId,
      sidebar: { threads: [rowA], pinned: [rowPinned], projects: [{ id: "p1", name: "P1", threads: [{ ...rowA }] }] },
    });
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    const bridge = createWorkspaceEventsBridge({
      sessionStore: useSessionStore,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => useSessionStore.getState().selectedThreadId,
    });

    const getSidebarItems = id => {
      const s = useSessionStore.getState().sidebar;
      return [
        ...(s?.threads ?? []).filter(x => x.id === id),
        ...(s?.pinned ?? []).filter(x => x.id === id),
        ...(s?.projects ?? []).flatMap(p => (p.threads ?? []).filter(x => x.id === id)),
      ];
    };

    bridge.receive({ method: "remote/asyncQuestionsChanged", params: { threadId, requests: [{ id: "question", method: "remote/requestUserInputAsync" }] } });
    for (const item of getSidebarItems(threadId)) {
      const status = resolveSessionStatus(item);
      assert.equal(status.state, "waitingInput", "异步提问必须即时把侧栏全部重复行置为 waitingInput");
      assert.equal(status.icon, "chatMore");
      assert.equal(status.ariaLabel, "等待你的回复");
    }

    bridge.receive({
      method: "remote/requestsChanged",
      params: { threadId, requests: [{ id: "appr-1", method: "item/commandExecution/requestApproval" }], requestsEpoch: "e1", requestsRevision: 1 },
    });
    for (const item of getSidebarItems(threadId)) {
      const status = resolveSessionStatus(item);
      assert.equal(status.state, "waitingApproval", "阻塞审批与异步回复共存时侧栏必须优先显示 waitingApproval（textCheck）");
      assert.equal(status.icon, "textCheck");
      assert.equal(status.ariaLabel, "等待你的回复或审批");
    }

    bridge.receive({ method: "remote/asyncQuestionsChanged", params: { threadId, requests: [] } });
    for (const item of getSidebarItems(threadId)) {
      const status = resolveSessionStatus(item);
      assert.equal(status.state, "waitingApproval", "仅剩阻塞审批时侧栏必须显示等待你的审批");
      assert.equal(status.icon, "textCheck");
      assert.equal(status.ariaLabel, "等待你的审批");
    }

    bridge.receive({ method: "serverRequest/resolved", params: { threadId, requestId: "appr-1" } });
    for (const item of getSidebarItems(threadId)) {
      assert.equal(resolveSessionStatus(item).state, "idle", "审批与提问全部处理后侧栏必须恢复空闲");
    }
    assert.equal(useSessionStore.getState().selectedThreadId, threadId, "审批变化与恢复不得切换选中会话");

    // 2) 主列表占用锁优先于审批和未读、同一位置只显示 sessionLock 不叠显等待文字胶囊；null 不充当释放；false 确认释放后全部重复行恢复（搬自 06:1194）
    const unreadId = "t-unread-lp233";
    const unreadRow = { id: unreadId, title: "未读审批会话", hasUnreadTurn: true, requests: [{ id: "q-u", method: "item/tool/requestUserInput" }] };
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: unreadId,
      sidebar: { threads: [{ ...unreadRow }], pinned: [{ ...unreadRow }], projects: [{ id: "p1", name: "P1", threads: [{ ...unreadRow }] }] },
    });
    let serverExternalWriter = true;
    const ctrl = createConversationController({
      paneId: "main-lp233",
      paneKind: "main",
      initialThreadId: unreadId,
      sessionStore: useSessionStore,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "dev-lp233",
        requestJson: async pathName => {
          if (pathName === "/api/read/thread") {
            return {
              thread: {
                id: unreadId,
                externalWriter: serverExternalWriter,
                hasUnreadTurn: true,
                requests: [{ id: "q-u", method: "item/tool/requestUserInput" }],
              },
            };
          }
          if (pathName === "/api/read/history") return { data: [], nextCursor: null };
          return { ok: true };
        },
      },
    });

    await ctrl.reloadThread(unreadId);
    assert.equal(badgesSrc.includes("data-waiting-overlay"), false, "SidebarRowBadges.tsx 在 occupied 占用锁位置只显示一种状态，不得叠加待审批/待回复胶囊");
    assert.equal(
      /status\.state\s*===\s*["']occupied["']\s*&&\s*(?:Boolean\()?badges\.waitingKind/.test(badgesSrc),
      false,
      "SidebarRowBadges.tsx 不得为 occupied 状态叠加 waitingKind 副态",
    );
    for (const item of getSidebarItems(unreadId)) {
      const st = resolveSessionStatus(item);
      const badges = resolveThreadSecondaryBadges(item);
      assert.equal(st.state, "occupied");
      assert.equal(st.icon, "sessionLock");
      assert.match(st.ariaLabel, /当前仅可查看/);
      assert.equal(badges.isExternalWriter, true);
    }

    // externalWriter: null 未知不能充当确认释放
    serverExternalWriter = null;
    await ctrl.reloadThread(unreadId);
    for (const item of getSidebarItems(unreadId)) {
      assert.equal(item.externalWriter, true, "externalWriter=null 未知状态不得覆盖已有占用锁");
    }

    // externalWriter: false 确认释放后所有重复行恢复 chatMore；清空请求后恢复 unread
    serverExternalWriter = false;
    await ctrl.reloadThread(unreadId);
    for (const item of getSidebarItems(unreadId)) {
      assert.equal(resolveSessionStatus(item).icon, "chatMore");
    }
    bridge.receive({ method: "serverRequest/resolved", params: { threadId: unreadId, requestId: "q-u" } });
    for (const item of getSidebarItems(unreadId)) {
      assert.equal(resolveSessionStatus(item).state, "unread");
      assert.equal(item.hasUnreadTurn, true);
    }
    assert.equal(useSessionStore.getState().selectedThreadId, unreadId);
    ctrl.dispose();
  } finally {
    useSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSessionSnap.selectedThreadId, sidebar: prevSessionSnap.sidebar });
  }
});

test("LP-0234：升级恢复旧缓存自动剔除旧版补插提问轮次并保留真实轮次与未同步投影；问答成功后迟到旧读不复活原题且保留其他题（搬自 07:4219,4395,4726）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  // 1) 升级/重启恢复旧缓存时剔除旧版补插提问轮次，真实轮次和未同步 remote-confirmed-turn:* 保留（搬自 07:4219,4395）
  {
    const live = createThreadLiveStore();
    const legacy = (id, clientId, text) => ({
      id,
      status: "completed",
      items: [{ id: `u-${id}`, type: "userMessage", clientUserMessageId: clientId, content: [{ type: "text", text }], remoteConfirmedInput: true }],
    });
    const cachedTurns = [
      {
        id: "latest",
        status: "completed",
        startedAt: 1,
        itemsView: "full",
        items: [{ id: "u-latest", type: "userMessage", content: [{ type: "text", text: "最近一轮" }] }],
      },
      legacy("turn-y", "y", "立即发送消息"),
      legacy("turn-x", "x", "队列消息"),
      {
        id: "question-only",
        status: "completed",
        startedAt: 2,
        itemsView: "full",
        items: [
          { id: "u-q", type: "userMessage", clientUserMessageId: "q", content: [{ type: "text", text: "只有提问的真实轮次" }], remoteConfirmedInput: true },
        ],
      },
      {
        id: "remote-confirmed-turn:p",
        status: "completed",
        items: [
          {
            id: "u-p",
            type: "userMessage",
            clientUserMessageId: "p",
            content: [{ type: "text", text: "尚未同步的成功消息" }],
            remoteConfirmedInput: true,
            remotePendingInput: true,
          },
        ],
      },
    ];
    live.getState().ingestTurnsPatch("main", { mode: "replace", turns: cachedTurns });
    assert.deepEqual(
      live.getState().byThreadId["main"].turns.map(t => t.id),
      ["latest", "question-only", "remote-confirmed-turn:p"],
      "恢复旧缓存时必须剔除旧版补插提问轮次，保留真实轮次和未同步成功投影",
    );

    // 收到新历史读取后以新历史为准，结合未同步已确认消息，不把旧补插轮次插到执行中轮次前
    const receipt = createReceiptStore();
    receipt.getState().recordConfirmedMessage(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "p",
      threadId: "main",
      prompt: "尚未同步的成功消息",
      confirmed: true,
    });
    const reconciled = receipt.getState().reconcileOwnerTurns(MAIN_RECEIPT_OWNER_KEY, [
      { id: "latest", status: "completed", items: [{ id: "u-latest", type: "userMessage", content: [{ type: "text", text: "最近一轮" }] }] },
      { id: "running", status: "inProgress", items: [{ id: "u-run", type: "userMessage", content: [{ type: "text", text: "执行中的提问" }] }] },
    ]);
    live.getState().ingestTurnsPatch("main", { mode: "replace", turns: reconciled.turns });
    assert.deepEqual(
      live.getState().byThreadId["main"].turns.map(t => t.id),
      ["latest", "running", "remote-confirmed-turn:p"],
    );
  }

  // 2) 问答成功后迟到旧读不复活原题且保留阻塞审批与剩余题（loading=false/true 均验证，搬自 07:4726）
  for (const loading of [false, true]) {
    const first = { id: "answered", method: "remote/requestUserInputAsync", params: { questions: [{ id: "answered-field" }] } };
    const remaining = { id: "remaining", method: "remote/requestUserInputAsync", params: { questions: [{ id: "remaining-field" }] } };
    const blocking = { id: "blocking", method: "item/tool/requestUserInput", params: {} };
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();

    if (!loading) {
      receipt.getState().ingestProtocolRequests(MAIN_RECEIPT_OWNER_KEY, [first, remaining, blocking], {
        partition: "all",
        threadId: "main",
        requestsEpoch: "e-q",
        requestsRevision: 1,
      });
    }

    let resolveOldRead = null;
    const ctrl = createConversationController({
      paneId: `main-q-${loading}`,
      paneKind: "main",
      initialThreadId: "main",
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "device-a",
        requestJson: async pathName => {
          if (pathName === "/api/read/thread") {
            return new Promise(resolve => {
              resolveOldRead = () =>
                resolve({
                  thread: {
                    id: "main",
                    title: "测试问答",
                    requests: [first, remaining, blocking],
                    requestsEpoch: "e-q",
                    requestsRevision: 1,
                    requestsKnown: true,
                  },
                });
            });
          }
          if (pathName === "/api/read/history") return { data: [], nextCursor: null };
          return { ok: true };
        },
      },
    });

    // 先发起旧详情读取（在途）
    const oldReadPromise = ctrl.reloadThread("main");
    await Promise.resolve();
    // 在途期间首题问答成功结案
    receipt.getState().resolveRequest(MAIN_RECEIPT_OWNER_KEY, first.id, { threadId: "main" });
    // 早先的旧详情读取迟到返回（包含 first、remaining、blocking）
    resolveOldRead();
    await oldReadPromise;

    const owner = receipt.getState().owners[MAIN_RECEIPT_OWNER_KEY];
    const allIds = [...(owner?.approvals ?? []).map(a => a.id), ...(owner?.questions ?? []).map(q => q.id)];
    assert.equal(allIds.includes(first.id), false, `[loading=${loading}] 迟到旧读绝不得复活已答原题`);
    assert.equal(allIds.includes(blocking.id), true, `[loading=${loading}] 迟到旧读必须保留阻塞审批`);
    assert.equal(allIds.includes(remaining.id), true, `[loading=${loading}] 迟到旧读必须保留剩余未答问题`);
    ctrl.dispose();
  }
});

test("LP-0238：审批无实质变化不触发冗余侧栏刷新；非完整快照不抹除共存异步提问（搬自 13-context-menu-live-store:654,4133）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  const prevSessionSnap = useSessionStore.getState();
  try {
    // 1) 无审批变化不触发冗余侧栏刷新，真实变化仍触发（搬自 13:654，跳过 W1 定时摘要）
    const sidebarRefreshes = [];
    const threadId = "thread-b-lp238";
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: threadId,
      sidebar: { threads: [{ id: threadId, title: "B", hasUnreadTurn: false, requests: [] }], pinned: [], projects: [] },
    });
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    const bridge = createWorkspaceEventsBridge({
      sessionStore: useSessionStore,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => threadId,
      onScheduleSidebarRefresh: reason => sidebarRefreshes.push(reason),
    });

    // 连续推送空请求无实质变化 → 0 次冗余侧栏刷新
    const rEmpty = bridge.receive({ method: "remote/requestsChanged", params: { threadId, requests: [] } });
    assert.equal(rEmpty.sidebarRefreshScheduled, false, "无审批空列表重复推送不得触发冗余侧栏刷新");
    assert.equal(sidebarRefreshes.length, 0);

    // 出现待处理审批请求 → 触发 1 次刷新
    const rAdd = bridge.receive({
      method: "remote/requestsChanged",
      params: {
        threadId,
        requests: [{ id: "req-1", method: "item/commandExecution/requestApproval", params: { command: "ls" } }],
        requestsEpoch: "e1",
        requestsRevision: 1,
      },
    });
    assert.equal(rAdd.sidebarRefreshScheduled, true);
    assert.equal(sidebarRefreshes.length, 1);

    // 相同 revision/内容重复推送 → 不触发冗余刷新
    const rDup = bridge.receive({
      method: "remote/requestsChanged",
      params: {
        threadId,
        requests: [{ id: "req-1", method: "item/commandExecution/requestApproval", params: { command: "ls" } }],
        requestsEpoch: "e1",
        requestsRevision: 1,
      },
    });
    assert.equal(rDup.sidebarRefreshScheduled, false);
    assert.equal(sidebarRefreshes.length, 1);

    // 审批清空 → 触发刷新
    const rClear = bridge.receive({
      method: "remote/requestsChanged",
      params: { threadId, requests: [], requestsEpoch: "e1", requestsRevision: 2 },
    });
    assert.equal(rClear.sidebarRefreshScheduled, true);
    assert.equal(sidebarRefreshes.length, 2);

    // 2) 异步提问与阻塞审批共存：remote/requestsChanged 及非完整 thread 快照绝不抹除共存异步提问（搬自 13:4133）
    const coId = "codex-run-2";
    const live2 = createThreadLiveStore();
    const receipt2 = createReceiptStore();
    const sb2 = createSidebarStore();
    const bridge2 = createWorkspaceEventsBridge({
      threadLiveStore: live2,
      receiptStore: receipt2,
      sidebarStore: sb2,
      getSelectedThreadId: () => coId,
    });
    bridge2.receive({ method: "remote/asyncQuestionsChanged", params: { threadId: coId, requests: [{ id: "aq-1", method: "remote/requestUserInputAsync" }] } });
    bridge2.receive({
      method: "remote/requestsChanged",
      params: { threadId: coId, requests: [{ id: "bk-1", method: "item/fileChange/requestApproval" }], requestsEpoch: "e1", requestsRevision: 2 },
    });
    const ownerAfterEvents = receipt2.getState().owners[MAIN_RECEIPT_OWNER_KEY];
    assert.deepEqual(
      [...ownerAfterEvents.approvals.map(a => a.id), ...ownerAfterEvents.questions.map(q => q.id)],
      ["bk-1", "aq-1"],
      "remote/requestsChanged 不得抹掉共存的异步提问",
    );

    // 非完整快照（未版本化且无 requestsKnown: true，或显式 requestsKnown: false）通过 conversationController.reloadThread 返回时绝不抹除共存异步提问
    let payload = { id: coId, requests: [{ id: "bk-2", method: "item/fileChange/requestApproval" }] };
    const ctrl = createConversationController({
      paneId: "main-lp238",
      paneKind: "main",
      initialThreadId: coId,
      threadLiveStore: live2,
      receiptStore: receipt2,
      sidebarStore: sb2,
      transport: {
        getAuthScope: () => "dev-lp238",
        requestJson: async pathName => (pathName === "/api/read/thread" ? { thread: payload } : { data: [], nextCursor: null }),
      },
    });
    await ctrl.reloadThread(coId);
    assert.equal(
      receipt2.getState().owners[MAIN_RECEIPT_OWNER_KEY].questions.some(q => q.id === "aq-1"),
      true,
      "未声明完整快照的 thread.requests 仅替换阻塞分区，绝不得抹除共存异步提问 aq-1",
    );

    payload = { id: coId, requestsKnown: false, requests: [] };
    await ctrl.reloadThread(coId);
    assert.equal(
      receipt2.getState().owners[MAIN_RECEIPT_OWNER_KEY].questions.some(q => q.id === "aq-1"),
      true,
      "requestsKnown: false 时必须跳过请求覆写，保留现有异步提问",
    );
    ctrl.dispose();
  } finally {
    useSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSessionSnap.selectedThreadId, sidebar: prevSessionSnap.sidebar });
  }
});

test("LP-0239：Antigravity 被动唤醒侧栏状态投影保护 Codex activeFlags 等待态、按 lastTurnOutcome 恢复 AGY 错误态，且自动已读覆盖 projects[].threads（搬自 15:2709,3143）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const { resolveSessionStatus } = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");

  const prevSessionSnap = useSessionStore.getState();
  try {
    // 1) 自动已读检查必须覆盖 projects[].threads 内的当前会话（搬自 15:2710-2763）
    const markReadPayloads = [];
    const projThread = { id: "proj-only-thread", backend: "antigravity", title: "仅在项目分组内的会话", status: { type: "idle" }, hasUnreadTurn: true };
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: projThread.id,
      sidebar: { threads: [], pinned: [], projects: [{ id: "p1", name: "Proj", threads: [projThread] }] },
    });
    const live1 = createThreadLiveStore();
    const receipt1 = createReceiptStore();
    const sb1 = createSidebarStore();
    const ctrl = createConversationController({
      paneId: "main-lp239",
      paneKind: "main",
      initialThreadId: projThread.id,
      sessionStore: useSessionStore,
      threadLiveStore: live1,
      receiptStore: receipt1,
      sidebarStore: sb1,
      transport: {
        getAuthScope: () => "dev-lp239",
        requestJson: async (pathName, body) => {
          if (pathName === "/api/action/markRead") markReadPayloads.push(body);
          return { ok: true };
        },
      },
    });
    await ctrl.reportThreadRead(projThread.id);
    assert.deepEqual(markReadPayloads, [{ threadId: "proj-only-thread" }], "自动已读检查必须覆盖 projects[].threads 内的当前会话");
    ctrl.dispose();

    // 2) thread/status/changed 投影保护 Codex activeFlags 等待态，AGY 被动唤醒隐藏红三角、回 idle 按 lastTurnOutcome 恢复 error（搬自 15:2765-2801）
    const mockRows = [
      {
        id: "codex-1",
        status: { type: "idle" },
        hasUnreadTurn: false,
        priority: { status: { type: "idle" }, active: false, attentionState: "idle" },
        requests: [],
      },
      {
        id: "agy-1",
        status: { type: "idle" },
        hasUnreadTurn: false,
        lastTurnOutcome: { status: "failed", kind: "failed" },
        priority: { status: { type: "idle" }, active: false, attentionState: "error" },
        requests: [],
      },
    ];
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: "other",
      sidebar: { threads: mockRows, pinned: [], projects: [] },
    });
    const bridge = createWorkspaceEventsBridge({
      sessionStore: useSessionStore,
      threadLiveStore: createThreadLiveStore(),
      receiptStore: createReceiptStore(),
      sidebarStore: createSidebarStore(),
      getSelectedThreadId: () => "other",
    });

    const getRow = id => useSessionStore.getState().sidebar.threads.find(item => item.id === id);

    bridge.receive({ method: "thread/status/changed", params: { threadId: "codex-1", status: { type: "active", activeFlags: ["waitingOnApproval"] } } });
    assert.equal(
      resolveSessionStatus(getRow("codex-1")).state,
      "waitingApproval",
      "Codex activeFlags=waitingOnApproval 必须保持 waitingApproval，绝不能被硬写成 running",
    );

    bridge.receive({ method: "thread/status/changed", params: { threadId: "codex-1", status: { type: "active", activeFlags: ["waitingOnUserInput"] } } });
    assert.equal(resolveSessionStatus(getRow("codex-1")).state, "waitingInput", "Codex activeFlags=waitingOnUserInput 必须保持 waitingInput");

    bridge.receive({ method: "thread/status/changed", params: { threadId: "agy-1", status: { type: "active" } } });
    assert.equal(resolveSessionStatus(getRow("agy-1")).state, "running", "AGY 被动唤醒期间必须切为 running 隐藏红三角");

    bridge.receive({ method: "thread/status/changed", params: { threadId: "agy-1", status: { type: "idle" }, passiveSettled: true } });
    assert.equal(resolveSessionStatus(getRow("agy-1")).state, "error", "AGY 回 idle 后必须按 lastTurnOutcome 恢复 error 错误态");
  } finally {
    useSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSessionSnap.selectedThreadId, sidebar: prevSessionSnap.sidebar });
  }
});

test("LP-0292：Antigravity 被动唤醒在途旧快照不复活编辑入口、resetNotifiedPassiveState 清空状态且冷切读取前登记 pendingOpenReadVersion（搬自 15:2961,3289）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const eventSyncMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/event-sync.ts");

  eventSyncMod.resetNotifiedPassiveState();

  // 1) threadLiveStore.ingestThreadMeta + conversationController.reloadThread 在途旧空闲快照撞上被动唤醒事件时不复活 messageEditReady/editableMessage 并保留 passiveActiveTurnId
  {
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    const threadId = "agy-r5";
    live
      .getState()
      .ingestThreadMeta(threadId, { id: threadId, status: { type: "idle" }, messageEditReady: true, editableMessage: { turnId: "t1", messageId: "u1" } });

    const bridge = createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => threadId,
    });

    let resolveThreadRead = null;
    const ctrl = createConversationController({
      paneId: "main-lp292-reconcile",
      paneKind: "main",
      initialThreadId: threadId,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "dev-lp292",
        requestJson: async pathName => {
          if (pathName === "/api/read/thread") {
            return new Promise(resolve => {
              resolveThreadRead = () =>
                resolve({
                  thread: {
                    id: threadId,
                    status: { type: "idle" },
                    messageEditReady: true,
                    editableMessage: { turnId: "t1", messageId: "u1" },
                  },
                });
            });
          }
          if (pathName === "/api/read/history") return { data: [], nextCursor: null };
          return { ok: true };
        },
      },
    });

    const reloadPromise = ctrl.reloadThread(threadId);
    await Promise.resolve();
    // 读取在途期间收到实时被动唤醒事件
    bridge.receive({
      method: "thread/status/changed",
      params: { threadId, status: { type: "active" }, passiveActiveTurnId: "t-wake", passiveStartedAtMs: 1000 },
    });
    // 在途旧空闲快照返回
    resolveThreadRead();
    await reloadPromise;

    const after = live.getState().byThreadId[threadId]?.thread;
    assert.equal(after?.messageEditReady, false, "在途旧快照撞上被动唤醒时不得复活 messageEditReady");
    assert.equal(after?.editableMessage, null, "在途旧快照撞上被动唤醒时不得复活 editableMessage");
    assert.equal(after?.passiveActiveTurnId, "t-wake", "必须保留被动唤醒 passiveActiveTurnId");
    assert.equal(after?.passiveStartedAtMs, 1000);
    ctrl.dispose();
  }

  // 2) selectAndLoadThread 冷切读取前登记正整数 pendingOpenReadVersion，读取提交后消费并补交 opened:true 已读；切会话/重置调用 resetNotifiedPassiveState 清空状态
  {
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    const observedOpenVersions = [];
    const markReadCalls = [];
    let resolveColdThread = null;

    const ctrl = createConversationController({
      paneId: "main-lp292-cold",
      paneKind: "main",
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        getAuthScope: () => "dev-lp292-cold",
        requestJson: async (pathName, body) => {
          if (pathName === "/api/read/thread") {
            observedOpenVersions.push(eventSyncMod.pendingOpenReadVersion);
            return new Promise(resolve => {
              resolveColdThread = () => resolve({ thread: { id: body.threadId, title: "AGY Cold", status: { type: "idle" }, hasUnreadTurn: true } });
            });
          }
          if (pathName === "/api/read/history") return { data: [], nextCursor: null };
          if (pathName === "/api/action/markRead") {
            markReadCalls.push(body);
            return { ok: true };
          }
          return { ok: true };
        },
      },
    });

    // 先污染旧被动状态，验证 selectAndLoadThread 切换前清空 pendingPassiveReadThreadId
    eventSyncMod.setPendingPassiveReadThreadId("t-reset");
    const selectPromise = ctrl.selectAndLoadThread("agy-cold-1");
    await Promise.resolve();
    assert.equal(eventSyncMod.pendingPassiveReadThreadId, null, "切会话前必须经 resetNotifiedPassiveState 清空 pendingPassiveReadThreadId");
    assert.ok(
      observedOpenVersions.length >= 1 && Number.isInteger(observedOpenVersions[0]) && observedOpenVersions[0] > 0,
      `selectAndLoadThread 冷切读取前必须登记正整数 pendingOpenReadVersion，实际: ${JSON.stringify(observedOpenVersions)}`,
    );

    resolveColdThread();
    await selectPromise;
    await Promise.resolve();
    assert.equal(eventSyncMod.pendingOpenReadVersion, null, "冷切读取提交后必须消费清空 pendingOpenReadVersion");
    assert.deepEqual(markReadCalls, [{ threadId: "agy-cold-1" }], "冷切读取提交后必须按原契约补交已读");

    // resetForAuthChange 同样调用 resetNotifiedPassiveState 清空状态
    eventSyncMod.setPendingPassiveReadThreadId("t-reset-2");
    eventSyncMod.setPendingOpenReadVersion(77);
    ctrl.resetForAuthChange();
    assert.equal(eventSyncMod.pendingPassiveReadThreadId, null);
    assert.equal(eventSyncMod.pendingOpenReadVersion, null);
    ctrl.dispose();
  }
});

/* ============================================================================
 * LPK-live-store-02：LP-0075 / LP-0094 / LP-0351 / LP-0578 / LP-0579 / LP-0591 / LP-0734
 * ========================================================================== */

const runtimeTransportMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
const approvalCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

function createLiveStore02Fixture(seedSidebarThreads = []) {
  const live = createThreadLiveStore({ now: () => 1700001000000 });
  const receipt = createReceiptStore({ now: () => 1700001000000 });
  const sb = sidebarStoreMod.createSidebarStore();
  sessionStoreMod.useSessionStore.getState().reset();
  if (seedSidebarThreads.length > 0) {
    sessionStoreMod.useSessionStore.getState().syncFromCoreState({
      deviceId: "dev-lpk02",
      connected: true,
      readOnly: false,
      sidebar: { threads: seedSidebarThreads, pinned: [], projects: [] },
    });
  }
  return { live, receipt, sb, sessionStore: sessionStoreMod.useSessionStore };
}

function occupySchedulerAuxSlots(scheduler) {
  const blockers = [];
  const holdAux = () =>
    scheduler.runScheduledRequest({
      priority: scheduler.REQUEST_PRIORITY.P2,
      run: async (_sig, acquireSlot) => {
        const release = await acquireSlot();
        try {
          await new Promise(resolve => blockers.push(resolve));
        } finally {
          release();
        }
      },
    });
  return { blockers, held: [holdAux(), holdAux()] };
}

test("LP-0075：请求调度前台升格与多订阅副本隔离、promoteReadPriority 联调、单通道 WS 504 不标脏与流式缓存稳定（搬自 15-streaming-scheduler-worker.case.mjs:1115,1521,1734,2055）", async () => {
  const scheduler = await import("../assets/harness/core/request-scheduler.js");
  const channels = await import("../assets/harness/channels.js");
  scheduler.resetRequestSchedulerForTests();

  // 1) 通过 assets/harness/app.js 真实导出的 createHostTransportDeps 联调：验证透传 dedupeKey/callerSignal 与 buildError/onChannelFailure
  const origWinForApp = globalThis.window;
  const origDocForApp = globalThis.document;
  const origLocForApp = globalThis.location;
  if (typeof globalThis.window === "undefined") {
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
  }
  if (typeof globalThis.document === "undefined") {
    globalThis.document = {
      documentElement: { dataset: {}, style: { setProperty() {} } },
      head: { appendChild() {} },
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => ({ rel: "", href: "", setAttribute() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
  }
  if (typeof globalThis.location === "undefined") {
    globalThis.location = new URL("http://127.0.0.1:45223/");
  }
  let appHostMod;
  try {
    appHostMod = await import("../assets/harness/app.js");
  } finally {
    globalThis.window = origWinForApp;
    globalThis.document = origDocForApp;
    globalThis.location = origLocForApp;
  }
  assert.equal(typeof appHostMod.createHostTransportDeps, "function", "app.js 必须导出 createHostTransportDeps");
  const hostTransportDeps = appHostMod.createHostTransportDeps();

  // 2) 通过 createFetchRuntimeTransport + app.js 真实 scheduleRequest 联调：后台 P3 排队被同 dedupeKey 前台升格放行且多订阅者副本隔离
  const { blockers, held } = occupySchedulerAuxSlots(scheduler);
  await Promise.resolve();
  await Promise.resolve();
  let promotedStarted = false;
  let releasePromoted = null;
  let fetchCount = 0;
  const transport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp75",
    scheduleRequest: hostTransportDeps.scheduleRequest,
    fetchImpl: async () => {
      fetchCount += 1;
      promotedStarted = true;
      return new Promise(resolve => {
        releasePromoted = () =>
          resolve(
            new Response(JSON.stringify({ ok: true, items: [{ id: "m1" }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
      });
    },
  });

  // 使用 /api/read/thread（P0）验证同 dedupeKey 后台排队被前台 P0 升格立即放行（或先以 P3 排入后由前台 P0 命中去重）
  const pSlow = transport.request("/api/read/models", { body: {}, resourcePriority: "background" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(promotedStarted, false, "2 个辅助槽位占满时后台 P3 必须处于排队状态");
  const pFast = transport.request("/api/read/models", { body: {}, resourcePriority: "foreground" });
  // 2 个辅助槽位释放 1 个后，升格为 P1 的请求必须抢先于排队 P3 放行；若同 key 被 P0 命中则无需等待槽位立即放行
  blockers.shift()();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(promotedStarted, true, "更高优先级前台请求命中 dedupeKey 必须升格放行且仅执行一次底层请求");
  assert.equal(fetchCount, 1, "命中去重不应重复执行底层请求");

  releasePromoted();
  const [resSlow, resFast] = await Promise.all([pSlow, pFast]);
  resSlow.items.push({ id: "mutated-by-caller-1" });
  assert.deepEqual(resFast.items, [{ id: "m1" }], "同批在途去重订阅方必须获得隔离副本");
  while (blockers.length) blockers.shift()();
  await Promise.all(held);

  // 2b) 精确复现旧用例 15:1521：2 个辅助槽位占满时 P3 排队，同 dedupeKey 的 P0 命中立即升格放行（无需释放任何辅助槽位）
  const slotsP0 = occupySchedulerAuxSlots(scheduler);
  await Promise.resolve();
  await Promise.resolve();
  let p0PromotedStarted = false;
  let releaseP0Promoted = null;
  const p3Queued = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    dedupeKey: "dev:/api/read/models:{}",
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      p0PromotedStarted = true;
      try {
        return await new Promise(resolve => {
          releaseP0Promoted = () => resolve({ ok: true, items: [{ id: "m1" }] });
        });
      } finally {
        release();
      }
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(p0PromotedStarted, false, "2 个辅助槽位占满时 P3 必须处于排队状态");
  const p0Promote = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P0,
    dedupeKey: "dev:/api/read/models:{}",
    run: () => {
      throw new Error("命中去重不应重复执行 run");
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(p0PromotedStarted, true, "更高优先级 P0 命中去重后必须立即将排队中的请求升格放行");
  releaseP0Promoted();
  const [p3Res, p0Res] = await Promise.all([p3Queued, p0Promote]);
  p3Res.items.push({ id: "mutated-by-caller-1" });
  assert.deepEqual(p0Res.items, [{ id: "m1" }], "同批在途去重订阅方必须获得隔离副本");
  while (slotsP0.blockers.length) slotsP0.blockers.shift()();
  await Promise.all(slotsP0.held);

  // 3) 无 scheduleRequest 时 inFlightDedupe 兜底同样隔离多订阅者副本
  let releaseFallback = null;
  const fallbackTransport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp75-fb",
    fetchImpl: async () =>
      new Promise(resolve => {
        releaseFallback = () =>
          resolve(new Response(JSON.stringify({ ok: true, list: [{ k: 1 }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }),
  });
  const fbA = fallbackTransport.request("/api/read/models", { body: { backend: "codex" } });
  const fbB = fallbackTransport.request("/api/read/models", { body: { backend: "codex" } });
  releaseFallback();
  const [valA, valB] = await Promise.all([fbA, fbB]);
  valA.list.push({ k: 2 });
  assert.deepEqual(valB.list, [{ k: 1 }], "兜底 inFlightDedupe 多订阅方同样必须获得隔离副本");

  // 4) promoteReadPriority 导出并将排队中的 P3 升格至 P2 抢先执行
  assert.equal(typeof runtimeTransportMod.promoteReadPriority, "function", "runtimeTransport 必须导出 promoteReadPriority");
  const slots2 = occupySchedulerAuxSlots(scheduler);
  await Promise.resolve();
  await Promise.resolve();
  const order = [];
  const p3First = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      order.push("p3-first");
      release();
    },
  });
  const promotedReq = { resourcePriority: "background", apiStarted: true, controller: new AbortController(), releasePriority: null };
  const p3Promoted = scheduler.runScheduledRequest({
    priority: scheduler.REQUEST_PRIORITY.P3,
    callerSignal: promotedReq.controller.signal,
    run: async (_sig, acquireSlot) => {
      const release = await acquireSlot();
      order.push("p3-promoted-to-p2");
      release();
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  runtimeTransportMod.promoteReadPriority(promotedReq, "foreground");
  slots2.blockers.shift()();
  await Promise.resolve();
  await Promise.resolve();
  slots2.blockers.shift()();
  await Promise.all([...slots2.held, p3First, p3Promoted]);
  assert.deepEqual(order, ["p3-promoted-to-p2", "p3-first"], "promoteReadPriority 必须将排队中的 P3 升格至 P2 抢先执行");

  // 5) 单通道 WS 应用层 504 不标脏主通道也不回落 HTTP；只读 POST 异常/成功不推 mutationEpoch；写后读不复用写前在途读
  const unavailableOrigins = [];
  const httpCalls = [];
  const wsTransport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp75-ws",
    readOverWs: ({ action, payload, signal, buildError, onChannelFailure }) =>
      channels.readJsonOverWsOrFallback({
        action,
        payload,
        signal,
        buildError,
        onChannelFailure: origin => {
          unavailableOrigins.push(origin);
          onChannelFailure?.(origin);
        },
        readOverWs: async () => ({
          status: 504,
          body: { ok: false, message: "Antigravity ACP 请求超时", notSent: true },
          origin: "http://127.0.0.1:45223",
          secondaryChannel: false,
        }),
      }),
    fetchImpl: async url => {
      httpCalls.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  await assert.rejects(
    () => wsTransport.request("/api/read/thread", { body: { threadId: "agy-1" } }),
    err => err?.code === 504 && /Antigravity ACP 请求超时/.test(err.message),
  );
  assert.deepEqual(unavailableOrigins, [], "单通道应用层 504 严禁标记唯一主通道为 unavailable");
  assert.equal(httpCalls.length, 0, "应用层 504 不得回落 HTTP 重放");

  const roTransport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-lp75-ro",
    fetchImpl: async url => {
      if (String(url).includes("/api/workspace/context")) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const epoch0 = scheduler.getReadMutationEpoch();
  await roTransport.request("/api/settings/instance-api", { body: { instanceId: "codex:local", operation: "read" } });
  await roTransport.request("/api/settings/instance", { body: { instanceId: "codex:local", section: "extra", forceReload: true } });
  await assert.rejects(
    () => roTransport.request("/api/workspace/context", { body: { projectId: "p1" } }),
    err => err?.name === "AbortError",
  );
  assert.equal(scheduler.getReadMutationEpoch(), epoch0, "只读 POST 成功或中止均不得误推进 mutationEpoch");

  // 6) 流式增量 delta 原地更新对应轮次，未变轮次引用与后台会话切片引用保持不变
  const { live, receipt, sb } = createLiveStore02Fixture();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({ threadLiveStore: live, receiptStore: receipt, sidebarStore: sb });
  live.getState().ingestTurnsPatch("t-active", {
    mode: "replace",
    turns: [
      { id: "turn-1", status: "completed", items: [{ id: "m1", type: "agentMessage", text: "历史轮次" }] },
      { id: "turn-2", status: "inProgress", items: [{ id: "m2", type: "agentMessage", text: "流式" }] },
    ],
  });
  live.getState().ingestTurnsPatch("t-bg", {
    mode: "replace",
    turns: [{ id: "bg-1", status: "completed", items: [{ id: "b1", type: "agentMessage", text: "后台缓存" }] }],
  });
  const frozenTurn1 = live.getState().byThreadId["t-active"].turns[0];
  const frozenBgSlice = live.getState().byThreadId["t-bg"];
  bridge.receive({ method: "item/agentMessage/delta", params: { threadId: "t-active", turnId: "turn-2", itemId: "m2", delta: "追加" } });
  assert.equal(live.getState().byThreadId["t-active"].turns[0], frozenTurn1, "流式增量更新不得破坏未变更历史轮次引用");
  assert.equal(live.getState().byThreadId["t-active"].turns[1].items[0].text, "流式追加");
  assert.equal(live.getState().byThreadId["t-bg"], frozenBgSlice, "切会话/流式更新不得破坏后台会话缓存引用");

  scheduler.resetRequestSchedulerForTests();
});

test("LP-0094：停止压缩防重与回读恢复、目标未知回执不覆写后来目标、问答并发共读/失败解锁/切会话隔离与业务503线路退避隔离（搬自 05-goal-queue-compaction.case.mjs:1224,3394,3805,3824,3898,4704,4725,4764,4790）", async () => {
  // 1) C2-0496：停止进行中的上下文压缩（running / pending+acknowledged / pending+nativeConfirmed）
  for (const compaction of [{ state: "running" }, { state: "pending", acknowledged: true }, { state: "pending", nativeConfirmed: true }]) {
    const { live, receipt, sb } = createLiveStore02Fixture();
    let resolveStop = null;
    const writes = [];
    let reloaded = 0;
    const ctrl = convCtrlMod.createConversationController({
      paneId: "main-lp94-compact",
      paneKind: "main",
      initialThreadId: "owned-thread",
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        requestJson: async (reqPath, body) => {
          if (reqPath === "/api/action/stop") {
            writes.push({ action: "stop", ...body });
            return new Promise(resolve => {
              resolveStop = resolve;
            });
          }
          if (reqPath === "/api/read/thread") {
            reloaded += 1;
            return { thread: { id: "owned-thread", status: { type: "idle" }, compaction: { state: "idle" } } };
          }
          if (reqPath === "/api/read/history") return { data: [], nextCursor: null };
          return { ok: true };
        },
      },
    });
    live.getState().ingestThreadMeta("owned-thread", { id: "owned-thread", backend: "codex", status: { type: "idle" } });
    live.getState().ingestStatus("owned-thread", {
      status: { type: "idle" },
      compaction: { active: true, completed: false, ...compaction },
    });
    assert.equal(typeof ctrl.stopCompaction, "function", "conversationController 必须提供 stopCompaction");
    const op = ctrl.stopCompaction("owned-thread");
    assert.equal(receipt.getState().owners.main?.activities.stopping, true, "点击停止压缩必须立即置 stopping=true");
    await ctrl.stopCompaction("owned-thread");
    assert.deepEqual(writes, [{ action: "stop", threadId: "owned-thread" }], "在途重复点击停止压缩不得重复提交 stop 请求");
    resolveStop({ state: "completed", result: { ok: true } });
    await op;
    assert.equal(reloaded, 1, "停止压缩完成后必须触发回读");
    assert.equal(receipt.getState().owners.main?.activities.stopping, false, "回读完成后必须恢复 stopping=false");
    assert.equal(ctrl.getCompactionRecord("owned-thread").state, "idle", "回读确认压缩结束后状态应复位 idle");
    ctrl.dispose();
  }

  // 2) C2-0451：目标操作结果未知时只查原回执，不重复暂停或删除，不覆盖后来目标
  {
    const { live, receipt, sb } = createLiveStore02Fixture();
    const originalGoal = { objective: "旧目标", status: "active", createdAt: 100 };
    live.getState().ingestThreadMeta("main", { id: "main", goal: structuredClone(originalGoal) });
    const calls = [];
    let nextRespond = () => ({ state: "unknown", result: { outcomeUnknown: true } });
    const approvalCtrl = approvalCtrlMod.createApprovalController({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        requestJson: async (reqPath, body) => {
          calls.push({ path: reqPath, body });
          return nextRespond(reqPath, body);
        },
      },
    });
    assert.equal(typeof approvalCtrl.submitGoalOperation, "function", "approvalController 必须提供 submitGoalOperation");
    assert.equal(typeof approvalCtrl.checkGoalOperationReceipt, "function", "approvalController 必须提供 checkGoalOperationReceipt");
    const pausePayload = {
      threadId: "main",
      operation: "pause",
      objective: originalGoal.objective,
      expectedCreatedAt: originalGoal.createdAt,
      expectedObjective: originalGoal.objective,
      expectedStatus: originalGoal.status,
    };
    await approvalCtrl.submitGoalOperation("main", pausePayload);
    const pendingRec = approvalCtrl.getPendingGoalOperation("main");
    assert.ok(pendingRec?.id, "未知回执必须保留原目标操作锁");
    await approvalCtrl.submitGoalOperation("main", pausePayload);
    await approvalCtrl.submitGoalOperation("main", { ...pausePayload, operation: "delete" });
    assert.equal(calls.length, 1, "待决期间重复暂停或删除不得再发网络请求");

    live.getState().ingestThreadMeta("main", { goal: { ...originalGoal, objective: "后来创建的目标", createdAt: 200 } });
    nextRespond = () => ({
      requestId: pendingRec.id,
      state: "completed",
      result: { threadId: "main", goal: { ...originalGoal, status: "paused" } },
    });
    await approvalCtrl.checkGoalOperationReceipt("main");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, `/api/receipts/${pendingRec.id}`);
    assert.equal(approvalCtrl.getPendingGoalOperation("main"), null, "回执结案后应清除待决目标锁");
    assert.equal(live.getState().byThreadId.main.thread.goal.objective, "后来创建的目标", "旧回执结案不得覆盖后来新建的目标");
    approvalCtrl.dispose();
  }

  // 3) C2-0503 / C2-0504 / C2-0507：问答明确失败解锁留草稿、unknown/404不解锁、并发核对共读合并、切会话仅解原锁
  for (const outcome of ["failed", "unknown", "not-found", "failed-unknown"]) {
    const { live, receipt, sb } = createLiveStore02Fixture();
    const calls = [];
    const approvalCtrl = approvalCtrlMod.createApprovalController({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        requestJson: async (reqPath, body) => {
          calls.push({ path: reqPath, body });
          if (reqPath === "/api/action/answer") return { state: "pending", result: null };
          if (outcome === "not-found") throw Object.assign(new Error("未找到"), { code: 404 });
          return {
            requestId: reqPath.slice("/api/receipts/".length),
            state: outcome === "failed-unknown" ? "failed" : outcome,
            result: { message: "未完成", outcomeUnknown: outcome === "failed-unknown" },
          };
        },
      },
    });
    approvalCtrl.setQuestionDraft("thread-a", "question-a", { "question-field": "未提交的私密答案" });
    calls.length = 0;
    await approvalCtrl.submitAsyncQuestion(
      "main",
      "thread-a",
      { id: "question-a", method: "remote/requestUserInputAsync", status: "pending", params: {} },
      { "question-field": { answers: ["未提交的私密答案"] } },
    );
    await approvalCtrl.recoverAsyncQuestionReceipts();
    // LP-0229：submitAsyncQuestion 的 finally 已自动启动回执核对；紧随其后的手动 recoverAsyncQuestionReceipts 复用同一在途核对，/api/receipts/* 合计仅请求 1 次。
    const receiptCalls = calls.filter(c => /^\/api\/receipts\//.test(c.path));
    assert.equal(receiptCalls.length, 1);
    assert.match(receiptCalls[0].path, /^\/api\/receipts\//);
    assert.equal(receiptCalls[0].body, undefined);
    const hasLock = approvalCtrl.listAsyncQuestionReceipts().some(r => r.threadId === "thread-a" && r.requestId === "question-a");
    assert.equal(hasLock, outcome !== "failed", `问答回执 outcome=${outcome} 锁定状态不符`);
    assert.equal(approvalCtrl.getQuestionDraft("thread-a", "question-a")?.["question-field"], "未提交的私密答案", "失败/未知均不得丢弃答案草稿");
    approvalCtrl.dispose();
  }

  // 3b) C2-0504：并发问答回执核对共用一次读取，且不误清同键后来新建的锁
  {
    const { live, receipt, sb } = createLiveStore02Fixture();
    const calls = [];
    let finishCheck = null;
    let firstReceiptId = "";
    const approvalCtrl = approvalCtrlMod.createApprovalController({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      transport: {
        requestJson: async reqPath => {
          calls.push(reqPath);
          if (reqPath === "/api/action/answer") return { state: "pending", result: null };
          // LP-0229：仅挂起首次核对（firstReceiptId），避免第二次 submitAsyncQuestion 的 finally 自动核对覆盖 finishCheck 导致悬空 Promise。
          if (!finishCheck) {
            return new Promise(resolve => {
              finishCheck = resolve;
            });
          }
          return { requestId: reqPath.slice("/api/receipts/".length), state: "pending", result: null };
        },
      },
    });
    approvalCtrl.setQuestionDraft("thread-a", "question-a", { "question-field": "私密草稿" });
    calls.length = 0;
    await approvalCtrl.submitAsyncQuestion(
      "main",
      "thread-a",
      { id: "question-a", method: "remote/requestUserInputAsync", status: "pending", params: {} },
      { "question-field": { answers: ["私密草稿"] } },
    );
    firstReceiptId = approvalCtrl.listAsyncQuestionReceipts()[0].receiptId;

    const first = approvalCtrl.recoverAsyncQuestionReceipts();
    const second = approvalCtrl.recoverAsyncQuestionReceipts();
    // LP-0229：submitAsyncQuestion 的 finally 已自动启动回执核对；紧随其后的两次手动调用复用同一在途核对，/api/receipts/* 合计仅请求 1 次。
    assert.equal(calls.filter(c => /^\/api\/receipts\//.test(c)).length, 1, "并发问答回执核对必须共用一次读取");
    // 模拟核对在途同键写入新锁
    approvalCtrl.dismissAsyncQuestionReceipt("thread-a", "question-a");
    await approvalCtrl.submitAsyncQuestion(
      "main",
      "thread-a",
      { id: "question-a", method: "remote/requestUserInputAsync", status: "pending", params: {} },
      { "question-field": { answers: ["新回答"] } },
    );
    const newReceiptId = approvalCtrl.listAsyncQuestionReceipts()[0].receiptId;
    assert.notEqual(newReceiptId, firstReceiptId);
    finishCheck({ requestId: firstReceiptId, state: "completed", result: { ok: true } });
    await Promise.all([first, second]);
    assert.equal(approvalCtrl.listAsyncQuestionReceipts()[0]?.receiptId, newReceiptId, "迟到旧核对不得清除同键后来新建的操作锁");
    assert.equal(approvalCtrl.getQuestionDraft("thread-a", "question-a")?.["question-field"], "私密草稿");
    assert.equal(approvalCtrl.getActiveQuestionCheckCount(), 0, "核对结束后在途检查集合必须清空");
    approvalCtrl.dispose();
  }

  // 3c) C2-0507：切到另一会话后核对原回答，只解除原锁，不改当前会话的问题与草稿，不触发重载
  {
    const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
    const reloads = [];
    const approvalCtrl = approvalCtrlMod.createApprovalController({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      queueHooks: {
        getSelectedThreadId: () => sessionStore.getState().selectedThreadId,
        onReloadThread: async id => reloads.push(id),
      },
      transport: {
        requestJson: async reqPath => {
          if (reqPath === "/api/action/answer") return { state: "pending", result: null };
          return {
            requestId: reqPath.slice("/api/receipts/".length),
            state: "completed",
            result: { ok: true, threadId: "thread-a", requestId: "question-a", requests: [] },
          };
        },
      },
    });
    sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-a" });
    await approvalCtrl.submitAsyncQuestion(
      "main",
      "thread-a",
      { id: "question-a", method: "remote/requestUserInputAsync", status: "pending", params: {} },
      { q1: { answers: ["a"] } },
    );
    // 切到 thread-b 并写入 thread-b 的未决问题
    sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-b" });
    receipt
      .getState()
      .ingestProtocolRequests("main", [{ id: "other-question", method: "remote/requestUserInputAsync" }], { partition: "all", threadId: "thread-b" });
    await approvalCtrl.recoverAsyncQuestionReceipts();
    assert.equal(approvalCtrl.listAsyncQuestionReceipts().length, 0, "原锁应已解除");
    assert.deepEqual(
      receipt.getState().owners.main.questions.map(q => q.id),
      ["other-question"],
      "切到其他会话后核对原回答不得改动当前会话的问题列表",
    );
    assert.deepEqual(reloads, [], "切到其他会话后核对原回答不得触发当前会话重载");
    approvalCtrl.dispose();
  }

  // 4) C2-0528 / 0529 / 0530 / 0532：createFetchRuntimeTransport 业务 503 中性隔离、网关 503/429/Retry-After 冷却与未知写回执单次派发
  const channels = await import("../assets/harness/channels.js");
  const jsonRes = (body, status = 200, extraHeaders = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...extraHeaders } });
  const runWithBrowserFetch = async responder => {
    const calls = [];
    const origWindow = globalThis.window;
    const origLocation = globalThis.location;
    const origFetch = globalThis.fetch;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.location = new URL("http://127.0.0.1:54321/");
    globalThis.fetch = async (url, init) => {
      const u = new URL(String(url));
      calls.push({ path: u.pathname, options: init });
      return responder({ path: u.pathname, options: init });
    };
    channels.clearRemoteChannels();
    try {
      const transport = runtimeTransportMod.createFetchRuntimeTransport({ getDeviceId: () => "dev-lp94-net" });
      return {
        transport,
        calls,
        cleanup: () => {
          channels.clearRemoteChannels();
          globalThis.window = origWindow;
          globalThis.location = origLocation;
          globalThis.fetch = origFetch;
        },
      };
    } catch (e) {
      globalThis.window = origWindow;
      globalThis.location = origLocation;
      globalThis.fetch = origFetch;
      throw e;
    }
  };

  // 4a) C2-0528：业务 503 不阻断同线路 /api/session 和 /api/action/send
  {
    const env = await runWithBrowserFetch(({ path: p, options }) => {
      if (p === "/api/read/relatedThreads") return jsonRes({ ok: false, message: "侧边会话暂不可用" }, 503);
      if (p === "/api/session") return jsonRes({ ok: true, serviceConnected: true });
      return jsonRes({ requestId: new Headers(options.headers).get("Idempotency-Key"), state: "completed", result: { ok: true, threadId: "owned" } });
    });
    try {
      await assert.rejects(
        () => env.transport.request("/api/read/relatedThreads", { body: { threadId: "owned" } }),
        err => err.code === 503 && err.message === "侧边会话暂不可用",
      );
      assert.equal((await env.transport.request("/api/session")).serviceConnected, true);
      assert.equal(
        (await env.transport.request("/api/action/send", { body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "only-once" })).state,
        "completed",
      );
      assert.deepEqual(
        env.calls.map(c => c.path),
        ["/api/read/relatedThreads", "/api/session", "/api/action/send"],
      );
    } finally {
      env.cleanup();
    }
  }

  // 4b) C2-0529：迟到业务 503 保持中性，不清除并发 /api/session 503 建立的退避
  {
    let replySession;
    let replyFeature;
    let sessionReady;
    let featureReady;
    const pSessionReady = new Promise(r => (sessionReady = r));
    const pFeatureReady = new Promise(r => (featureReady = r));
    const env = await runWithBrowserFetch(({ path: p, options }) => {
      if (p === "/api/session")
        return new Promise(res => {
          replySession = res;
          sessionReady();
        });
      if (p === "/api/read/relatedThreads")
        return new Promise(res => {
          replyFeature = res;
          featureReady();
        });
      return jsonRes({ requestId: new Headers(options.headers).get("Idempotency-Key"), state: "completed", result: { ok: true } });
    });
    try {
      const sessionRead = env.transport.request("/api/session").catch(e => e);
      const featureRead = env.transport.request("/api/read/relatedThreads", { body: { threadId: "owned" } }).catch(e => e);
      await Promise.all([pSessionReady, pFeatureReady]);
      replySession(jsonRes({ ok: false, message: "服务暂不可用" }, 503));
      assert.equal((await sessionRead).code, 503);
      await assert.rejects(
        () => env.transport.request("/api/action/send", { body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "before-feature" }),
        err => err.notSubmitted === true,
      );
      replyFeature(jsonRes({ ok: false, message: "侧边会话暂不可用" }, 503));
      assert.equal((await featureRead).code, 503);
      await assert.rejects(
        () => env.transport.request("/api/action/send", { body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "after-feature" }),
        err => err.notSubmitted === true,
      );
      assert.deepEqual(
        env.calls.map(c => c.path),
        ["/api/session", "/api/read/relatedThreads"],
      );
    } finally {
      env.cleanup();
    }
  }

  // 4c) C2-0530：网关 503、非业务 JSON、429 及 Retry-After 阻止冷却期内新请求
  for (const responder of [
    () => new Response("<html>gateway unavailable</html>", { status: 503 }),
    () => jsonRes({ message: "unknown gateway" }, 503),
    () => jsonRes({ ok: false, message: "限流" }, 429, { "Retry-After": "60" }),
    () => jsonRes({ ok: false, message: "稍后重试" }, 503, { "Retry-After": "30" }),
  ]) {
    const env = await runWithBrowserFetch(responder);
    try {
      await assert.rejects(() => env.transport.request("/api/read/relatedThreads", { body: { threadId: "owned" } }));
      await assert.rejects(
        () => env.transport.request("/api/action/send", { body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "only-once" }),
        err => err.notSubmitted === true,
      );
      assert.equal(env.calls.length, 1, "传输退避期间不得偷偷发送");
    } finally {
      env.cleanup();
    }
  }

  // 4d) C2-0532：未知写回执 503 保持 outcomeUnknown 且只派发一次
  {
    const env = await runWithBrowserFetch(() => jsonRes({ ok: false, message: "结果待确认", outcomeUnknown: true }, 503));
    try {
      await assert.rejects(
        () => env.transport.request("/api/action/send", { body: { threadId: "owned", prompt: "测试" }, idempotencyKey: "only-once" }),
        err => err.code === 503 && err.outcomeUnknown === true,
      );
      assert.equal(env.calls.length, 1);
    } finally {
      env.cleanup();
    }
  }
});

test("LP-0351：Antigravity 按轮次独立展示与更新任务清单且不复活 sessionPlan，真实 claude- UUID 会话正确同步与恢复 sessionPlan（搬自 09-claude-codex-history-models.case.mjs:3743）", async () => {
  const agyId = "antigravity-00000000-0000-4000-8000-000000000001";
  const claudeId = "claude-00000000-0000-4000-8000-000000000002";
  const { live, receipt, sb } = createLiveStore02Fixture();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({ threadLiveStore: live, receiptStore: receipt, sidebarStore: sb });

  // 1) Antigravity 实时 turn/plan/updated 仅更新目标轮次 turn.plan，绝不写入 sessionPlan
  const agyPlan = [{ step: "第三轮步骤", status: "inProgress" }];
  bridge.receive({ method: "turn/plan/updated", params: { threadId: agyId, turnId: "agy-turn-3", plan: agyPlan } });
  assert.equal(live.getState().byThreadId[agyId].sessionPlan, null, "Antigravity 实时计划更新不得写入会话级 sessionPlan");
  assert.deepEqual(live.getState().byThreadId[agyId].turns[0].plan, agyPlan);

  // 2) 真实 Claude UUID 会话（claude- 前缀，非 claude:）实时 turn/plan/updated 必须写入 sessionPlan
  const claudePlan = [{ step: "Claude 实时计划", status: "inProgress" }];
  bridge.receive({ method: "turn/plan/updated", params: { threadId: claudeId, turnId: "cl-turn-1", plan: claudePlan } });
  assert.deepEqual(live.getState().byThreadId[claudeId].sessionPlan, claudePlan, "真实 claude- UUID 会话实时计划必须写入会话级 sessionPlan");

  // 3) 缓存/快照恢复：Antigravity 忽略旧缓存残留的 sessionPlan（强制置 null），Claude 保留 sessionPlan
  live.getState().ingestTurnsPatch(agyId, {
    mode: "replace",
    turns: [{ id: "agy-turn-1", status: "completed", plan: [{ step: "第一轮步骤", status: "completed" }], items: [] }],
    sessionPlan: [{ step: "旧缓存残留", status: "completed" }],
  });
  assert.equal(live.getState().byThreadId[agyId].sessionPlan, null, "Antigravity 缓存恢复必须忽略旧缓存残留的 sessionPlan");

  const ctrl = convCtrlMod.createConversationController({
    paneId: "main-lp351",
    paneKind: "main",
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    transport: {
      requestJson: async (reqPath, body) => {
        if (reqPath === "/api/read/thread") return { thread: { id: body.threadId, status: { type: "idle" } } };
        if (reqPath === "/api/read/history") {
          return {
            threadId: body.threadId,
            data: [{ id: "t-hist", status: "completed", items: [] }],
            sessionPlan: [{ step: "缓存计划", status: "completed" }],
            nextCursor: null,
          };
        }
        return { ok: true };
      },
    },
  });
  await ctrl.selectAndLoadThread(claudeId);
  assert.deepEqual(
    live.getState().byThreadId[claudeId].sessionPlan,
    [{ step: "缓存计划", status: "completed" }],
    "真实 claude- UUID 会话历史恢复必须保留 sessionPlan",
  );
  await ctrl.selectAndLoadThread(agyId);
  assert.equal(live.getState().byThreadId[agyId].sessionPlan, null, "Antigravity 历史恢复必须清空 sessionPlan");
  ctrl.dispose();
});

test("LP-0578：thread/settings/updated 统一委托 applyThreadSettingsUpdate 执行 permissionRevision 单调保护、透传 model/reasoningEffort 并联动 nativeCapabilities/forkHistory（搬自 session-model.test.mjs）", () => {
  const { live, receipt, sb } = createLiveStore02Fixture();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({ threadLiveStore: live, receiptStore: receipt, sidebarStore: sb });

  live.getState().ingestThreadMeta("thread-set-1", {
    id: "thread-set-1",
    nativeId: "native-1",
    permissionMode: "auto",
    permissionRevision: 3,
    capabilities: { forkThread: true, forkHistory: true },
  });

  // 1) 乱序旧 permissionRevision=2 不得回退当前 permissionMode，但同时携带的 model/reasoningEffort/nativeCapabilities 正常生效
  bridge.receive({
    method: "thread/settings/updated",
    params: {
      threadId: "thread-set-1",
      permissionMode: "readOnly",
      permissionRevision: 2,
      model: "gpt-5.4",
      reasoningEffort: "high",
      fastMode: true,
      nativeCapabilities: { fork: false, forkHistory: true, goal: true, compact: true, side: true },
    },
  });
  const afterStale = live.getState().byThreadId["thread-set-1"].thread;
  assert.equal(afterStale.permissionMode, "auto", "乱序旧 permissionRevision 不得回退权限模式");
  assert.equal(afterStale.permissionRevision, 3);
  assert.equal(afterStale.model, "gpt-5.4", "thread/settings/updated 必须透传 model");
  assert.equal(afterStale.reasoningEffort, "high", "thread/settings/updated 必须透传 reasoningEffort");
  assert.equal(afterStale.fastMode, true);
  assert.equal(afterStale.capabilities?.forkThread, false, "nativeCapabilities.fork=false 必须关闭 capabilities.forkThread");
  assert.equal(afterStale.capabilities?.forkHistory, false, "nativeCapabilities.fork=false 时必须同步置 capabilities.forkHistory=false");
  assert.equal(afterStale.capabilities?.goalComposer, true);
  assert.equal(afterStale.capabilities?.compact, true);
  assert.equal(afterStale.capabilities?.sideThreads, true);

  // 2) 新 permissionRevision=4 推进权限模式，且重新开启 fork=true 联动恢复 forkHistory
  bridge.receive({
    method: "thread/settings/updated",
    params: {
      threadId: "thread-set-1",
      permissionMode: "fullAccess",
      permissionRevision: 4,
      nativeCapabilities: { fork: true, forkHistory: true },
    },
  });
  const afterNew = live.getState().byThreadId["thread-set-1"].thread;
  assert.equal(afterNew.permissionMode, "fullAccess");
  assert.equal(afterNew.permissionRevision, 4);
  assert.equal(afterNew.capabilities?.forkThread, true);
  assert.equal(afterNew.capabilities?.forkHistory, true);
});

test("Antigravity P1：thread/settings/updated 透传 nativeSettings 并遵循 permissionRevision 单调保护", () => {
  const { live, receipt, sb } = createLiveStore02Fixture();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({ threadLiveStore: live, receiptStore: receipt, sidebarStore: sb });

  live.getState().ingestThreadMeta("thread-agy-perm-1", {
    id: "thread-agy-perm-1",
    permissionMode: "bypassPermissions",
    permissionRevision: 5,
    nativeSettings: {
      permissionMode: "default",
      changes: {
        permissionMode: {
          requested: "bypassPermissions",
          state: "pending",
          reason: "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
        },
      },
    },
  });

  // 1) 乱序旧 permissionRevision=4 携带的 nativeSettings 必须被单调保护忽略
  bridge.receive({
    method: "thread/settings/updated",
    params: {
      threadId: "thread-agy-perm-1",
      permissionMode: "default",
      permissionRevision: 4,
      nativeSettings: { permissionMode: "default", changes: {} },
    },
  });
  const afterStale = live.getState().byThreadId["thread-agy-perm-1"].thread;
  assert.equal(afterStale.permissionMode, "bypassPermissions");
  assert.equal(afterStale.permissionRevision, 5);
  assert.equal(afterStale.nativeSettings?.changes?.permissionMode?.state, "pending", "乱序旧 permissionRevision 不得覆盖 nativeSettings");

  // 2) 新 permissionRevision=6 轮末转正生效后，同步更新 nativeSettings 清除 pending
  bridge.receive({
    method: "thread/settings/updated",
    params: {
      threadId: "thread-agy-perm-1",
      permissionMode: "bypassPermissions",
      permissionRevision: 6,
      nativeSettings: {
        permissionMode: "bypassPermissions",
        changes: {
          permissionMode: {
            requested: "bypassPermissions",
            state: "applied",
          },
        },
      },
    },
  });
  const afterApplied = live.getState().byThreadId["thread-agy-perm-1"].thread;
  assert.equal(afterApplied.permissionRevision, 6);
  assert.equal(afterApplied.nativeSettings?.permissionMode, "bypassPermissions");
  assert.equal(afterApplied.nativeSettings?.changes?.permissionMode?.state, "applied");

  // 3) 迟到的在途 /api/read/thread 旧快照（permissionRevision=4）经 ingestThreadMeta / reconcileThreadReadSnapshot 写入时，
  //    严禁覆盖更高 revision=6 的 nativeSettings（防止抹掉刚切换出的 `· 待生效` 或刚转正状态）
  live.getState().ingestThreadMeta("thread-agy-perm-1", {
    id: "thread-agy-perm-1",
    permissionMode: "default",
    permissionRevision: 4,
    nativeSettings: {
      permissionMode: "default",
      changes: { permissionMode: null },
    },
  });
  const afterLateRead = live.getState().byThreadId["thread-agy-perm-1"].thread;
  assert.equal(afterLateRead.permissionMode, "bypassPermissions");
  assert.equal(afterLateRead.permissionRevision, 6);
  assert.equal(afterLateRead.nativeSettings?.permissionMode, "bypassPermissions", "迟到 read/thread 快照不得回退 nativeSettings");
  assert.equal(afterLateRead.nativeSettings?.changes?.permissionMode?.state, "applied");
});

test("LP-0579：jumpToTurn 本地命中快路径、目标命中校验不覆写现场、显式同步 olderCursor 与 Codex 不透明游标防污染（搬自 windowed-transcript.test.mjs）", async () => {
  const { live, receipt, sb } = createLiveStore02Fixture();
  const aroundCalls = [];
  let nextAroundResp = null;
  const ctrl = convCtrlMod.createConversationController({
    paneId: "main-lp579",
    paneKind: "main",
    initialThreadId: "codex-t1",
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    transport: {
      requestJson: async (reqPath, body) => {
        if (reqPath === "/api/read/turnsAround") {
          aroundCalls.push(body);
          return nextAroundResp;
        }
        return { ok: true };
      },
    },
  });
  live.getState().ingestTurnsPatch("codex-t1", {
    mode: "replace",
    turns: [
      { id: "t-10", turnSeq: 10, status: "completed", items: [] },
      { id: "t-11", turnSeq: 11, status: "completed", items: [] },
    ],
    olderCursor: "cursor-10",
    hasOlder: true,
    hasNewer: false,
  });

  // 1) 本地命中快路径（turnId / turnSeq）：不发 /api/read/turnsAround 网络请求
  const localById = await ctrl.jumpToTurn("codex-t1", { turnId: "t-10" });
  assert.equal(localById.ok, true);
  assert.equal(localById.mode, "local");
  assert.equal(localById.anchorTurnId, "t-10");
  const localBySeq = await ctrl.jumpToTurn("codex-t1", { turnSeq: 11 });
  assert.equal(localBySeq.ok, true);
  assert.equal(localBySeq.mode, "local");
  assert.equal(localBySeq.anchorTurnId, "t-11");
  assert.equal(aroundCalls.length, 0, "目标已在当前内存时必须走本地快路径，不得发起网络请求");

  // 2) 空窗或返回轮次未命中目标：返回失败且绝不覆写现场 turns
  nextAroundResp = { turns: [{ id: "t-other", turnSeq: 99, items: [] }], anchorTurnId: "t-other", anchorTurnSeq: 99, hasOlder: false, hasNewer: false };
  const missed = await ctrl.jumpToTurn("codex-t1", { turnId: "t-missing" });
  assert.equal(missed.ok, false);
  assert.equal(missed.reason, "not_found_or_unavailable");
  assert.deepEqual(
    live.getState().byThreadId["codex-t1"].turns.map(t => t.id),
    ["t-10", "t-11"],
    "未命中目标时绝不得覆写当前窗口",
  );

  // 3) 远程进入 DETACHED 分离窗时显式传递 olderCursor
  nextAroundResp = {
    turns: [
      { id: "t-3", turnSeq: 3, items: [] },
      { id: "t-4", turnSeq: 4, items: [] },
    ],
    anchorTurnId: "t-4",
    anchorTurnSeq: 4,
    olderCursor: "opaque-cursor-3",
    hasOlder: true,
    hasNewer: true,
    totalTurns: 20,
  };
  const detached = await ctrl.jumpToTurn("codex-t1", { turnId: "t-4" });
  assert.equal(detached.ok, true);
  assert.equal(detached.mode, "detached");
  assert.equal(live.getState().byThreadId["codex-t1"].olderCursor, "opaque-cursor-3", "进入 DETACHED 必须显式同步 olderCursor");
  assert.equal(live.getState().byThreadId["codex-t1"].hasOlder, true);

  // 4) Codex 不透明游标后端返回 hasNewer=false, hasOlder=true 但缺 olderCursor 时，退入 detached 防污染 live_tail
  nextAroundResp = {
    turns: [
      { id: "t-19", turnSeq: 19, items: [] },
      { id: "t-20", turnSeq: 20, items: [] },
    ],
    anchorTurnId: "t-20",
    anchorTurnSeq: 20,
    hasOlder: true,
    hasNewer: false,
    totalTurns: 20,
  };
  const guarded = await ctrl.jumpToTurn("codex-t1", { turnId: "t-20" });
  assert.equal(guarded.ok, true);
  assert.equal(guarded.mode, "detached", "Codex 缺 olderCursor 且 hasOlder=true 时必须退入 detached 防污染游标");
  assert.equal(live.getState().byThreadId["codex-t1"].olderCursor, null);
  ctrl.dispose();
});

test("LP-0591：threadLiveStore 在 LIVE_TAIL 模式默认 enforceContiguousTail=true 清理空洞前孤立旧轮并保留末尾实时新轮（搬自 windowed-transcript.test.mjs）", async () => {
  const live = createThreadLiveStore();
  // 先有空洞前孤立旧轮 t1、连续尾部 t3/t4，以及尚未进入 order 的末尾实时新轮 t5
  live.getState().ingestTurnsPatch("codex-long", {
    mode: "replace",
    turns: [
      { id: "t1", status: "completed", items: [] },
      { id: "t3", status: "completed", items: [] },
      { id: "t4", status: "completed", items: [] },
      { id: "t5", status: "inProgress", items: [] },
    ],
  });
  live.getState().ingestTurnsPatch("codex-long", {
    mode: "upsert",
    turns: [{ id: "t4", status: "completed", items: [{ id: "a4", type: "agentMessage", text: "ok" }] }],
    order: ["t1", "t2", "t3", "t4"],
  });
  assert.deepEqual(
    live.getState().byThreadId["codex-long"].turns.map(t => t.id),
    ["t3", "t4", "t5"],
    "LIVE_TAIL 权威 order 对齐必须清理空洞(t2)前的孤立旧轮 t1，并保留末尾连续段 t3/t4 与实时新轮 t5",
  );

  // 显式 enforceContiguousTail=false（例如加载更早历史）时保留全部轮次不裁剪
  live.getState().ingestTurnsPatch("codex-older", {
    mode: "replace",
    turns: [
      { id: "t1", status: "completed", items: [] },
      { id: "t3", status: "completed", items: [] },
    ],
    order: ["t1", "t2", "t3"],
    enforceContiguousTail: false,
  });
  assert.deepEqual(
    live.getState().byThreadId["codex-older"].turns.map(t => t.id),
    ["t1", "t3"],
  );

  // 真实生产路径：conversationController.reloadThread 消费 /api/read/history 返回的权威 turnIds（不含 order）时必须清理空洞前孤立旧轮
  const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const live2 = createThreadLiveStore();
  const receipt2 = createReceiptStore();
  const session2 = sessionStoreMod.createSessionStore ? sessionStoreMod.createSessionStore() : sessionStoreMod.useSessionStore;
  const tid = "claude-lpv-591-unit";
  const conv = convCtrlMod.createConversationController({
    transport: {
      requestJson: async reqPath => {
        if (reqPath === "/api/read/thread") {
          return { ok: true, thread: { id: tid, backend: "claude", status: { type: "idle" }, turns: [] } };
        }
        if (reqPath === "/api/read/history") {
          return {
            ok: true,
            backend: "claude",
            scope: "main",
            threadId: tid,
            turnIds: ["t1", "t2", "t3", "t4"],
            data: [
              { id: "t4", status: "completed", items: [{ id: "t4-u", type: "userMessage", text: "t4" }] },
              { id: "t3", status: "completed", items: [{ id: "t3-u", type: "userMessage", text: "t3" }] },
              { id: "t1", status: "completed", items: [{ id: "t1-u", type: "userMessage", text: "t1" }] },
            ],
            nextCursor: "c-2",
            turnsComplete: false,
          };
        }
        return { ok: true };
      },
      getAuthScope: () => "scope-591",
    },
    threadLiveStore: live2,
    receiptStore: receipt2,
    sessionStore: session2,
    paneKind: "main",
    paneId: "main-591",
    initialThreadId: tid,
  });
  await conv.reloadThread(tid);
  assert.deepEqual(
    (live2.getState().byThreadId[tid]?.turns ?? []).map(t => t.id),
    ["t3", "t4"],
    "conversationController 读取 /api/read/history 的 turnIds 时必须清理空洞 t2 前的孤立旧轮 t1",
  );
  conv.dispose();
});

test("LP-0734：eventsBridge 实时 turn/completed、terminal error 与 turn/started 经 normalizeTurnOutcome 投影侧栏 lastTurnOutcome 与 priority（搬自 harness-core-primitives.test.mjs & list-state.js）", () => {
  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture([
    { id: "t-rate", title: "限流会话", status: { type: "active" }, hasUnreadTurn: false, priority: { active: true, attentionState: "active" } },
    { id: "t-billing", title: "余额不足会话", status: { type: "active" }, hasUnreadTurn: false, priority: { active: true, attentionState: "active" } },
    { id: "t-interrupt", title: "中断会话", status: { type: "active" }, hasUnreadTurn: false, priority: { active: true, attentionState: "active" } },
  ]);
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
    getSelectedThreadId: () => "t-interrupt",
    isThreadVisible: id => id === "t-interrupt",
    isFollowingMessages: () => true,
    isDocumentHidden: () => false,
  });

  // 1) HTTP 429 限流失败 → kind='rateLimit' & attentionState='error'
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId: "t-rate",
      turn: { id: "turn-r1", status: "failed", error: { message: "HTTP 429 Too Many Requests: rate limit exceeded", status: 429 } },
    },
  });
  const rateItem = sessionStore.getState().sidebar.threads.find(t => t.id === "t-rate");
  assert.equal(rateItem.lastTurnOutcome?.kind, "rateLimit", "429 限流必须即时标为 rateLimit");
  assert.equal(rateItem.priority?.active, false);
  assert.equal(rateItem.priority?.attentionState, "error");

  // 2) 余额/积分不足同时含 quota 字样 → 余额排除规则优先，归类 failed 而非 rateLimit
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId: "t-billing",
      turn: { id: "turn-b1", status: "failed", error: { message: "insufficient quota: credit balance is too low (billing)", status: 429 } },
    },
  });
  const billingItem = sessionStore.getState().sidebar.threads.find(t => t.id === "t-billing");
  assert.equal(billingItem.lastTurnOutcome?.kind, "failed", "余额不足即使含 quota/429 也不得误标为 rateLimit");
  assert.equal(billingItem.priority?.attentionState, "error");

  // 3) interrupted 中断轮次（当前可见跟随）→ kind='interrupted' 且不挂红三角（attentionState='idle'）
  bridge.receive({
    method: "turn/completed",
    params: { threadId: "t-interrupt", turn: { id: "turn-i1", status: "interrupted" } },
  });
  const interruptItem = sessionStore.getState().sidebar.threads.find(t => t.id === "t-interrupt");
  assert.equal(interruptItem.lastTurnOutcome?.kind, "interrupted");
  assert.equal(interruptItem.priority?.attentionState, "idle", "interrupted 不得挂红三角 error");

  // 4) 迟到同一轮 turn/started 重放不得清除已完成/失败的 lastTurnOutcome；新一轮 turn/started 必须清除旧 lastTurnOutcome
  bridge.receive({ method: "turn/started", params: { threadId: "t-rate", turn: { id: "turn-r1", status: "inProgress" } } });
  const afterReplay = sessionStore.getState().sidebar.threads.find(t => t.id === "t-rate");
  assert.equal(afterReplay.lastTurnOutcome?.kind, "rateLimit", "迟到的同一轮 turn/started 不得复活或清除终态 lastTurnOutcome");

  bridge.receive({ method: "turn/started", params: { threadId: "t-rate", turn: { id: "turn-r2", status: "inProgress" } } });
  const afterNewTurn = sessionStore.getState().sidebar.threads.find(t => t.id === "t-rate");
  assert.equal(afterNewTurn.lastTurnOutcome, null, "新一轮 turn/started 必须清除旧 lastTurnOutcome");
  assert.equal(afterNewTurn.priority?.active, true);
  assert.equal(afterNewTurn.priority?.attentionState, "active");
});

/* ============================================================================
 * LPK-pending-send-02（LP-0491 / LP-0492 / LP-0494 / LP-0568 ～ LP-0572）
 * ========================================================================== */

const composerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");

function createPendingSend02Fixture(requestJson, opts = {}) {
  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
  const disk = new Map();
  const sessionDisk = createMemoryStorageLike();
  const timers = [];
  const timerWaiters = [];
  const notifyTimerWaiters = handle => {
    for (let i = timerWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = timerWaiters[i];
      if (waiter.predicate(handle)) {
        clearTimeout(waiter.timeoutId);
        timerWaiters.splice(i, 1);
        waiter.resolve(handle);
      }
    }
  };
  const waitForTimer = (predicate, timeoutMs = 2_000) => {
    const existing = timers.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timeoutId: null };
      waiter.timeoutId = setTimeout(() => {
        const idx = timerWaiters.indexOf(waiter);
        if (idx >= 0) timerWaiters.splice(idx, 1);
        reject(new Error(`等待定时器注册超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      waiter.timeoutId.unref?.();
      timerWaiters.push(waiter);
    });
  };
  const notices = [];
  const receiptEvents = [];
  const clearedUnreads = [];
  const createdSelections = [];
  const reloads = [];
  const appliedEdits = [];
  const queueCalls = [];
  let authChangedCalls = 0;
  let seq = 0;
  const draftBacking = {
    get: k => disk.get(k) ?? null,
    peekSync: k => ({ hit: true, value: disk.has(k) ? disk.get(k) : null }),
    set: (k, v) => {
      if (opts.failBackingSet?.(k, v)) throw Object.assign(new Error("backing full"), { name: "QuotaExceededError" });
      disk.set(k, v);
    },
    remove: k => {
      disk.delete(k);
    },
  };
  const transport = {
    requestJson,
    getAuthScope: () => opts.scope ?? "scope-ps02",
    getAuthEpoch: () => receipt.getState().authEpoch,
    randomId: () => `ps02-${++seq}`,
    isReadOnly: () => false,
    ...(opts.now ? { now: opts.now } : {}),
  };
  const composer = composerCtrlMod.createComposerController({
    transport,
    receiptStore: receipt,
    threadLiveStore: live,
    sessionStore,
    draftBacking,
    sessionStorage: sessionDisk,
    ...(opts.storageEventTarget !== undefined ? { storageEventTarget: opts.storageEventTarget } : {}),
    recoveryStore: opts.recoveryStore ?? null,
    setTimer: (cb, ms) => {
      const handle = { id: timers.length + 1, ms, cb, cleared: false };
      timers.push(handle);
      notifyTimerWaiters(handle);
      return handle;
    },
    clearTimer: handle => {
      if (handle) handle.cleared = true;
    },
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    onReceiptEvent: (tid, evt) => receiptEvents.push({ tid, evt }),
    onClearThreadUnread: (tid, scope) => clearedUnreads.push({ tid, scope }),
    onSelectCreatedThread: async tid => {
      createdSelections.push(tid);
    },
    onReloadThread: async (tid, reloadOpts) => {
      reloads.push({ tid, force: Boolean(reloadOpts?.force) });
    },
    onApplyAcceptedMessageEdit: params => {
      appliedEdits.push(params);
      return opts.editHandoffResult ?? { applied: true, rendered: true, needsFullSelect: false };
    },
    onCancelMessageEdit: () => queueCalls.push({ kind: "cancelMessageEdit" }),
    onApplyGoalComposerReceipt: opts.onApplyGoalComposerReceipt,
    onAuthorizationChanged: () => {
      authChangedCalls += 1;
      opts.onAuthorizationChanged?.();
    },
    queueHooks: {
      confirmQueuedSteerDisplay: (tid, mid, res) => queueCalls.push({ kind: "confirmQueuedSteerDisplay", tid, mid, res }),
      applyWithdrawnQueuedMessageDraft: (tid, res, extra) => queueCalls.push({ kind: "applyWithdrawnQueuedMessageDraft", tid, res, extra }),
      applyQueueReorderResult: (tid, res) => queueCalls.push({ kind: "applyQueueReorderResult", tid, res }),
      reloadQueue: async tid => {
        queueCalls.push({ kind: "reloadQueue", tid });
        return [];
      },
      checkQueuedMessageEdit: async (tid, editId) => {
        queueCalls.push({ kind: "checkQueuedMessageEdit", tid, editId });
        return opts.queueEditCheckResult ?? { threadId: tid, editId, operationPending: true };
      },
      completeQueuedEditAction: (action, payload, res) => queueCalls.push({ kind: "completeQueuedEditAction", action, payload, res }),
      finishQueuedMessageEdit: edit => queueCalls.push({ kind: "finishQueuedMessageEdit", edit }),
    },
  });
  return {
    live,
    receipt,
    sb,
    sessionStore,
    disk,
    sessionDisk,
    timers,
    waitForTimer,
    notices,
    receiptEvents,
    clearedUnreads,
    createdSelections,
    reloads,
    appliedEdits,
    queueCalls,
    getAuthChangedCalls: () => authChangedCalls,
    transport,
    composer,
  };
}

function buildMinimalPendingHostHooks(authState) {
  return pendingMod.createWorkspacePendingHostHooks({
    auth: { getState: () => authState },
    conversation: { selectAndLoadThread: async () => ({}), reloadThread: async () => ({}) },
    composer: {
      saveDraft: async () => null,
      loadDraft: async () => null,
      deleteDraft: async () => {},
      saveAbortedMessageEditRecovery: async () => null,
      cancelPromptOptimizationsForThread: () => 0,
    },
    approval: { reloadQueue: async () => [] },
    sidebar: { loadSidebar: async () => true },
    transport: { request: async () => ({}) },
    messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
    stores: { threadLive: createThreadLiveStore(), receipt: createReceiptStore(), streamPacer: createStreamPacerExternalStore() },
    getSelectedThreadId: () => null,
    showNotice: () => {},
  });
}

test("LP-0491：授权启动恢复时清理旧版 IndexedDB queue-edit 残留与 sessionStorage elves-queue-edits（搬自 08-reconnect-side-drafts.case.mjs & draft-restore.js:216,254-257）", async () => {
  await withFakeSessionStorage(async storage => {
    storage.setItem("elves-queue-edits", JSON.stringify([{ editId: "legacy-q-1", threadId: "t-old" }]));
    const prevSession = coreStateMod.session;
    const origActivate = coreStoresMod.recoveryStore.activate;
    const origList = coreStoresMod.recoveryStore.list;
    const origListMany = coreStoresMod.recoveryStore.listMany;
    const origRemove = coreStoresMod.recoveryStore.remove;
    const removed = [];
    const activateCalls = [];
    coreStateMod.setSession({ device: { id: "dev-491" }, capabilities: {} });
    coreStoresMod.recoveryStore.activate = async (scope, opts) => {
      activateCalls.push([scope, opts]);
      return { owner: "dev-491", generation: "1" };
    };
    coreStoresMod.recoveryStore.list = async (_scope, kind) => {
      if (kind === "queue-edit")
        return [
          { id: "qe-legacy-1", value: { editId: "qe-legacy-1" } },
          { id: "qe-legacy-2", value: { editId: "qe-legacy-2" } },
        ];
      return [];
    };
    coreStoresMod.recoveryStore.listMany = undefined;
    coreStoresMod.recoveryStore.remove = async (scope, kind, id) => {
      removed.push([scope, kind, id]);
    };
    try {
      const hooks = buildMinimalPendingHostHooks({
        authEpoch: 2,
        deviceId: "dev-491",
        authScope: "dev-491",
        authenticated: true,
        readOnly: false,
      });
      const expectedScope = capabilitiesProtoMod.privateInputScope({ device: { id: "dev-491" } });
      await hooks.restorePrivateInputs({ device: { id: "dev-491" } });
      assert.equal(storage.getItem("elves-queue-edits"), null, "授权恢复必须清理旧版 sessionStorage elves-queue-edits");
      assert.deepEqual(
        removed,
        [
          [expectedScope, "queue-edit", "qe-legacy-1"],
          [expectedScope, "queue-edit", "qe-legacy-2"],
        ],
        "授权恢复必须遍历删除当前 scope 下全部 IndexedDB queue-edit 残留记录",
      );
      assert.deepEqual(activateCalls, [[expectedScope, { replace: true }]], "首次恢复私有输入必须以 replace: true 激活当前授权作用域");
      const runtimeAst = parseTsxFile(path.join(process.cwd(), "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"));
      const onConnectedProp = findAstNodes(
        runtimeAst.program,
        n => n.type === "Property" && n.key?.type === "Identifier" && n.key.name === "onSessionConnected",
      )[0];
      assert.ok(onConnectedProp, "useWorkspaceRuntime 必须定义 onSessionConnected 启动恢复钩子");
      assert.ok(findCalls(onConnectedProp.value, "restoreQueuedEdits").length >= 1, "useWorkspaceRuntime 授权启动链路必须调用 restoreQueuedEdits()");
      const restorePrivateCalls = findCalls(onConnectedProp.value, p => Boolean(p?.endsWith(".restorePrivateInputs")));
      assert.ok(
        restorePrivateCalls.some(call => {
          const replaceExpr = unwrapTsExpr(getObjProp(call.arguments?.[1], "replace")?.value);
          return replaceExpr?.type === "UnaryExpression" && replaceExpr.operator === "!";
        }),
        "useWorkspaceRuntime onSessionConnected 必须按 !sameIdentity 激活 recoveryStore 清理旧授权残留",
      );
    } finally {
      coreStoresMod.recoveryStore.activate = origActivate;
      coreStoresMod.recoveryStore.list = origList;
      coreStoresMod.recoveryStore.listMany = origListMany;
      coreStoresMod.recoveryStore.remove = origRemove;
      coreStateMod.setSession(prevSession);
    }
  });
});

test("LP-0492：失败输入恢复在 recoveryRef 缺草稿时抛错保留原回执、存储失败不删 pending、草稿可读时空槽自动回填且非空不覆盖（搬自 08-reconnect-side-drafts.case.mjs & draft-restore.js:385-487）", async () => {
  // 1) pollPendingReceipt 遇 failed 且 pending 带 recoveryRef 但本地无草稿 -> 保留 pending(state=failed) + 报错 + 预约 5000ms 重试
  const fx = createPendingSend02Fixture(async () => ({ state: "failed", result: { ok: false, message: "后端拒绝" } }));
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-492-missing",
    receiptId: "rcpt-492-missing",
    threadId: "t-492",
    action: "send",
    state: "unknown",
    recoveryRef: "rcpt-492-missing",
    draft: null,
    scope: "scope-ps02",
  });
  const missingOut = await fx.composer.pollPendingReceipt("main", "rcpt-492-missing", { threadId: "t-492", clientUserMessageId: "cid-492-missing" });
  assert.equal(missingOut.state, "failed");
  assert.equal(missingOut.message, "本地草稿暂时无法读取，原回执已保留。请恢复存储后再核对，勿重新发送。");
  assert.equal(targetPending(fx.receipt, "main", "t-492")?.receiptId, "rcpt-492-missing", "草稿无法读取时严禁清除原回执");
  assert.equal(targetPending(fx.receipt, "main", "t-492")?.state, "failed", "原回执须保持 failed 态不可回退为 unknown");
  assert.ok(
    fx.timers.some(t => !t.cleared && t.ms === 5000),
    "草稿读取失败保留原回执时须预约 5 秒后重试",
  );
  fx.composer.dispose();

  // 2) submitMessage 明确失败且底层存储写失败 + 单条超 128 KiB 无法降级 sessionStorage -> 保留 pending(state=failed) 绝不丢回执
  const fxQuota = createPendingSend02Fixture(async () => ({ state: "failed", result: { ok: false, message: "发送失败" } }), { failBackingSet: () => true });
  const bigText = "大文本".repeat(50_000);
  const bigOut = await fxQuota.composer.submitMessage({
    creating: false,
    threadId: "t-492-big",
    backend: "codex",
    draft: { text: bigText },
  });
  assert.equal(bigOut.status, "failed");
  assert.ok(targetPending(fxQuota.receipt, "main", "t-492-big"), "恢复存储失败时必须保留原 pending 回执");
  assert.equal(targetPending(fxQuota.receipt, "main", "t-492-big")?.state, "failed");
  fxQuota.composer.dispose();

  // 3) pendingHooks.recoverFailedInput：草稿可读且目标空槽自动回填并清理 failed 记录；目标非空不一致时不覆盖并保留 failed 记录
  await withFakeSessionStorage(async () => {
    const prevSession = coreStateMod.session;
    const origPut = coreStoresMod.recoveryStore.put;
    const origRemove = coreStoresMod.recoveryStore.remove;
    const removed = [];
    const draftsMap = new Map();
    coreStateMod.setSession({ device: { id: "dev-492" }, capabilities: {} });
    coreStoresMod.recoveryStore.put = async () => {};
    coreStoresMod.recoveryStore.remove = async (scope, kind, id) => {
      removed.push([scope, kind, id]);
    };
    try {
      const hooks = pendingMod.createWorkspacePendingHostHooks({
        auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-492", authScope: "dev-492", authenticated: true, readOnly: false }) },
        conversation: { selectAndLoadThread: async () => ({}), reloadThread: async () => ({}) },
        composer: {
          saveDraft: async (key, draft) => {
            draftsMap.set(key || "$new", draft);
            return draft;
          },
          loadDraft: async key => draftsMap.get(key || "$new") ?? null,
          deleteDraft: async key => {
            draftsMap.delete(key || "$new");
          },
          saveAbortedMessageEditRecovery: async () => null,
          cancelPromptOptimizationsForThread: () => 0,
        },
        approval: { reloadQueue: async () => [] },
        sidebar: { loadSidebar: async () => true },
        transport: { request: async () => ({}) },
        messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
        stores: { threadLive: createThreadLiveStore(), receipt: createReceiptStore(), streamPacer: createStreamPacerExternalStore() },
        getSelectedThreadId: () => "t-empty",
        showNotice: () => {},
      });
      // 空槽自动回填（create 补齐 permissionMode / permissionBackend 并清 failed 记录）
      const scope492 = capabilitiesProtoMod.privateInputScope({ device: { id: "dev-492" } });
      await hooks.recoverFailedInput({
        id: "rcpt-auto-fill",
        action: "create",
        deviceId: "dev-492",
        recoveryScope: scope492,
        payload: { backend: "codex", permissionMode: "full-access", prompt: "新建失败正文" },
        draft: { text: "新建失败正文", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null },
      });
      assert.equal(draftsMap.get("$new")?.text, "新建失败正文", "空草稿槽必须自动回填失败输入");
      assert.equal(draftsMap.get("$new")?.permissionMode, "full-access", "create 自动回填必须保留原 permissionMode");
      assert.deepEqual(removed, [[scope492, "failed", "rcpt-auto-fill"]], "非 sessionRecovery 自动回填落盘后须清理 failed 记录");

      // 非空不匹配草稿拒绝覆盖并保留 failed 记录
      removed.length = 0;
      draftsMap.set("t-busy", { text: "用户新写的内容", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: false });
      await hooks.recoverFailedInput({
        id: "rcpt-keep-banner",
        action: "send",
        deviceId: "dev-492",
        recoveryScope: scope492,
        payload: { threadId: "t-busy", prompt: "失败的旧消息" },
        draft: { text: "失败的旧消息", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null },
      });
      assert.equal(draftsMap.get("t-busy")?.text, "用户新写的内容", "目标草稿非空且不一致时严禁覆盖");
      assert.equal(removed.length, 0, "未自动回填时必须保留 failed 恢复记录供横幅恢复");
    } finally {
      coreStoresMod.recoveryStore.put = origPut;
      coreStoresMod.recoveryStore.remove = origRemove;
      coreStateMod.setSession(prevSession);
    }
  });
});

test("LP-0494：$new 单一新建槽位与小文字失败恢复 256 KiB 上限保护及 elves-failed-inputs 兼容读写统一真源（搬自 08-reconnect-side-drafts.case.mjs & drafts.js:82,365-380）", async () => {
  assert.equal(composerModelMod.NEW_CHAT_DRAFT_KEY, "$new");
  assert.equal(composerModelMod.SMALL_INPUT_RECORD_LIMIT, 128 * 1024);
  assert.equal(composerModelMod.SMALL_INPUT_TOTAL_LIMIT, 256 * 1024);
  assert.equal(typeof composerModelMod.persistSmallInputRecoveriesToStorage, "function");
  assert.equal(typeof composerModelMod.readSmallInputRecoveriesFromStorage, "function");

  const sessionDisk = createMemoryStorageLike();
  sessionDisk.setItem(
    "elves-failed-inputs",
    JSON.stringify([
      {
        id: "legacy-rec-1",
        action: "send",
        deviceId: "dev-494",
        recoveryScope: "scope-494",
        sessionRecovery: true,
        payload: { threadId: "t-494" },
        draft: { text: "旧键恢复正文", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] },
      },
      {
        id: "legacy-ended",
        action: "send",
        deviceId: "dev-494",
        recoveryScope: "scope-494",
        recoveryReason: "queue-edit-ended",
        draft: { text: "已废弃提示" },
      },
    ]),
  );
  let failPrimary = false;
  const mem = new Map();
  const adapter = composerModelMod.createDraftPersistenceAdapter(
    {
      get: k => mem.get(k) ?? null,
      set: (k, v) => {
        if (failPrimary) throw new Error("idb unavailable");
        mem.set(k, v);
      },
      remove: k => mem.delete(k),
    },
    "elves:drafts:v2",
    { sessionStorage: sessionDisk, getDeviceId: () => "dev-494" },
  );

  // 1) $new 单一新建槽位切换归并
  assert.equal(adapter.resolveDraftKey("$new:codex:proj-a"), "$new");
  assert.equal(adapter.resolveDraftKey(null), "$new");

  // 2) 兼容读取旧键 elves-failed-inputs 并清理废弃 queue-edit-ended
  const restored = await adapter.listFailedRecoveries("scope-494", "t-494");
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, "legacy-rec-1");
  assert.equal(restored[0].draft.text, "旧键恢复正文");

  // 3) 写入 elves-failed-inputs 超过 256 KiB 总上限时抛出 QuotaExceededError("小文字恢复记录已达到会话存储上限。")
  failPrimary = true;
  const chunk = "a".repeat(100 * 1024);
  for (const id of ["small-1", "small-2"]) {
    await adapter.saveFailedRecovery({
      id,
      key: "t-494",
      scope: "scope-494",
      action: "sendMessage",
      draft: { text: chunk, fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
    });
  }
  await assert.rejects(
    () =>
      adapter.saveFailedRecovery({
        id: "small-3",
        key: "t-494",
        scope: "scope-494",
        action: "sendMessage",
        draft: { text: chunk, fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false, scheduledAtMs: null },
      }),
    err => err?.name === "QuotaExceededError" && /小文字恢复记录已达到会话存储上限。/.test(err.message),
  );

  // 4) 生产 composerController 路径：主存储写入失败时自动降级写入 sessionStorage['elves-failed-inputs']，超 256 KiB 报存储空间不足且保留既有记录
  const composerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const ctrlSessionDisk = createMemoryStorageLike();
  const notices = [];
  const prevDev = sessionStoreMod.useSessionStore.getState();
  sessionStoreMod.useSessionStore.setState({ deviceId: "dev-494-ctrl", authScope: '["dev-494-ctrl",1]' });
  const ctrl = composerCtrlMod.createComposerController({
    transport: {
      requestJson: async () => {
        throw Object.assign(new Error("模拟发送失败"), { code: 500, notSubmitted: true });
      },
      getAuthScope: () => '["dev-494-ctrl",1]',
      randomId: () => `id-494-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    },
    receiptStore: createReceiptStore(),
    liveStore: createThreadLiveStore(),
    sessionStore: sessionStoreMod.useSessionStore,
    draftBacking: {
      get: () => null,
      set: () => {
        throw Object.assign(new Error("localStorage quota exceeded"), { name: "QuotaExceededError" });
      },
      remove: () => {},
    },
    sessionStorage: ctrlSessionDisk,
    onNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  try {
    await ctrl.submitMessage({ creating: false, threadId: "t-494-ctrl", backend: "codex", draft: { text: "LP-0494降级正文" } });
    const rawFallback = ctrlSessionDisk.getItem("elves-failed-inputs") || "";
    assert.ok(rawFallback.includes("LP-0494降级正文"), "composerController 主存储写入失败时必须降级写入 sessionStorage['elves-failed-inputs']");

    const bigSeed = [1, 2, 3].map(idx => ({
      id: `pad-${idx}`,
      key: "t-494-ctrl",
      action: "send",
      deviceId: "dev-494-ctrl",
      recoveryScope: '["dev-494-ctrl",1]',
      scope: '["dev-494-ctrl",1]',
      sessionRecovery: true,
      draft: { text: "A".repeat(idx === 3 ? 81000 : 90000), skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] },
    }));
    ctrlSessionDisk.setItem("elves-failed-inputs", JSON.stringify(bigSeed));
    notices.length = 0;
    await ctrl.submitMessage({ creating: false, threadId: "t-494-ctrl", backend: "codex", draft: { text: "LP-0494超限正文" } });
    assert.ok(
      notices.some(n => n.isError && /存储空间不足|会话存储上限/.test(n.msg)),
      "超出 256 KiB 上限时必须向用户提示存储上限/空间不足",
    );
    assert.ok((ctrlSessionDisk.getItem("elves-failed-inputs") || "").includes("pad-1"), "超限时必须保留既有恢复记录");
  } finally {
    ctrl.dispose();
    sessionStoreMod.useSessionStore.setState({ deviceId: prevDev.deviceId, authScope: prevDev.authScope });
  }
});

test("LP-0568：可靠提交并发防重提交（reserveReceipt）、selectionToken/operationScope 落盘、recoveryStore 降级/阻断与 post_settled 事件（搬自 06/07/17 & pending.js:90-285）", async () => {
  // 1) 同会话已有 pending 时并发 submitMessage / submitMessageEdit 必须拦截（notSubmitted: true）且不覆盖原回执
  const calls = [];
  const fx = createPendingSend02Fixture(async (reqPath, body) => {
    calls.push({ reqPath, body });
    return { state: "completed", result: { ok: true, threadId: "t-568", messageId: "m-1" } };
  });
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-existing",
    receiptId: "rcpt-existing",
    threadId: "t-568",
    action: "send",
    state: "unknown",
  });
  await assert.rejects(
    () => fx.composer.submitMessage({ creating: false, threadId: "t-568", backend: "codex", draft: { text: "重复提交" } }),
    err => err?.notSubmitted === true && /待确认/.test(err.message),
  );
  assert.equal(calls.length, 0, "并发拦截不得发起第二次 POST");
  assert.equal(targetPending(fx.receipt, "main", "t-568")?.receiptId, "rcpt-existing", "并发拦截不得覆盖原 pending 回执");

  const conv = convCtrlMod.createConversationController({
    paneId: "main-568",
    paneKind: "main",
    initialThreadId: "t-568",
    threadLiveStore: fx.live,
    receiptStore: fx.receipt,
    sidebarStore: fx.sb,
    sessionStore: fx.sessionStore,
    transport: fx.transport,
  });
  await assert.rejects(
    () => conv.submitMessageEdit({ threadId: "t-568", turnId: "turn-1", messageId: "m-1", prompt: "并发编辑" }),
    err => err?.notSubmitted === true && /待确认/.test(err.message),
  );
  assert.equal(calls.length, 0);
  conv.dispose();
  fx.composer.dispose();

  // 2) recoveryStore 正常落盘 pending+active -> 成功后清理并派发 post_settled；落盘失败小体量降级提示、大附件阻断提交
  const storeLog = [];
  let failPut = false;
  const mockRecoveryStore = {
    activate: async scope => {
      storeLog.push(["activate", scope]);
    },
    put: async (scope, items) => {
      if (failPut) throw Object.assign(new Error("idb broken"), { name: "QuotaExceededError" });
      storeLog.push(["put", scope, items.map(i => i.kind)]);
    },
    remove: async (scope, kind, id) => {
      storeLog.push(["remove", scope, kind, id]);
    },
  };
  const fxStore = createPendingSend02Fixture(
    async () => ({ state: "completed", result: { ok: true, threadId: "t-568-ok", deliveryState: "accepted", messageId: "m-ok" } }),
    { recoveryStore: mockRecoveryStore },
  );
  const okOut = await fxStore.composer.submitMessage({ creating: false, threadId: "t-568-ok", backend: "codex", draft: { text: "正常落盘" } });
  assert.equal(okOut.status, "completed");
  assert.ok(
    storeLog.some(e => e[0] === "put" && e[2].includes("pending") && e[2].includes("active")),
    "提交前须落盘 pending 与 active 到 recoveryStore",
  );
  assert.ok(
    storeLog.some(e => e[0] === "remove" && e[1] === "scope-ps02" && e[2] === "active"),
    "结案后须清理 recoveryStore active 记录",
  );
  assert.ok(
    fxStore.receiptEvents.some(e => e.evt?.kind === "post_settled" && e.tid === "t-568-ok"),
    "提交成功后须派发 post_settled 事件",
  );

  // 2a) recoveryStore 写入失败 + 小体量 -> 降级会话存储并弹提示，仍允许提交
  failPut = true;
  const smallFallback = await fxStore.composer.submitMessage({ creating: false, threadId: "t-568-ok", backend: "codex", draft: { text: "小体量降级" } });
  assert.equal(smallFallback.status, "completed");
  assert.ok(
    fxStore.notices.some(n => n.isErr && /浏览器本地草稿存储不可用；本次回执将保存在会话存储/.test(n.msg)),
    "小体量降级须弹本地草稿存储不可用提示",
  );

  // 2b) recoveryStore 写入失败 + 超 128 KiB 大载荷 -> 优雅返回 failed + notSubmitted: true（不抛未捕获 reject，保留草稿）
  const largeBlocked = await fxStore.composer.submitMessage({
    creating: false,
    threadId: "t-568-ok",
    backend: "codex",
    draft: { text: "大".repeat(140_000) },
  });
  assert.equal(largeBlocked.status, "failed");
  assert.equal(largeBlocked.notSubmitted, true);
  assert.ok(largeBlocked.error, "大载荷阻断必须携带失败提示文案");
  fxStore.composer.dispose();

  // 3) 真实 createRecoveryStore 回归：客户端重启后 IndexedDB 残留上一会话旧 owner，经 restorePrivateInputs 接管后发送绝不误报“浏览器本地草稿存储不可用”；
  //    而跨标签页在运行中更换 owner 后，旧页面提交必须被 RecoveryAuthorizationError 阻断且不误报本地草稿存储不可用。
  const { createRecoveryStore } = await import("../assets/harness/recovery-store.js");
  const idbTables = { records: new Map(), images: new Map(), meta: new Map() };
  const realRecoveryStore = createRecoveryStore({ indexedDB: createFakeIndexedDb(idbTables) });
  const staleScope = JSON.stringify(["dev-old", 1700000000000]);
  await realRecoveryStore.activate(staleScope, { replace: true });
  await realRecoveryStore.put(staleScope, [{ kind: "pending", id: "stale-rcpt", value: { id: "stale-rcpt" } }]);

  const nextSession = { device: { id: "dev-new", createdAtMs: 1700000099999 }, capabilities: {} };
  const nextScope = capabilitiesProtoMod.privateInputScope(nextSession);
  const origGlobalActivate = coreStoresMod.recoveryStore.activate;
  const origGlobalListMany = coreStoresMod.recoveryStore.listMany;
  const origGlobalRemove = coreStoresMod.recoveryStore.remove;
  const prevGlobalSession = coreStateMod.session;
  coreStateMod.setSession(nextSession);
  coreStoresMod.recoveryStore.activate = (s, o) => realRecoveryStore.activate(s, o);
  coreStoresMod.recoveryStore.listMany = (s, k) => realRecoveryStore.listMany(s, k);
  coreStoresMod.recoveryStore.remove = (s, k, id) => realRecoveryStore.remove(s, k, id);
  try {
    const hostHooks = buildMinimalPendingHostHooks({
      authEpoch: 3,
      deviceId: "dev-new",
      authScope: nextScope,
      authenticated: true,
      readOnly: false,
    });
    await hostHooks.restorePrivateInputs(nextSession, { replace: true });
    const postCalls = [];
    const fxReal = createPendingSend02Fixture(
      async (reqPath, body) => {
        postCalls.push({ reqPath, body });
        return { state: "completed", result: { ok: true, threadId: "t-real-idb", deliveryState: "accepted", messageId: "m-real" } };
      },
      { recoveryStore: realRecoveryStore, scope: nextScope },
    );
    const sendRes = await fxReal.composer.submitMessage({
      creating: false,
      threadId: "t-real-idb",
      backend: "antigravity",
      draft: { text: "重启后首次发送" },
    });
    assert.equal(sendRes.status, "completed");
    assert.equal(
      fxReal.notices.some(n => /浏览器本地草稿存储不可用/.test(n.msg)),
      false,
      "重启后接管旧 owner 并发送时绝不得弹出本地草稿存储不可用错误提示",
    );

    // 另一标签页切换 owner 后，当前旧标签页未重连直接发送须被 RecoveryAuthorizationError 阻断，
    // 优雅返回 failed + notSubmitted: true 并自动触发 onAuthorizationChanged 重拉 /api/session，且不误报本地草稿存储不可用
    const otherTabScope = JSON.stringify(["dev-other-tab", 1700000199999]);
    await realRecoveryStore.activate(otherTabScope, { replace: true });
    const callsBeforeStaleTab = postCalls.length;
    const staleOut = await fxReal.composer.submitMessage({
      creating: false,
      threadId: "t-real-idb",
      backend: "antigravity",
      draft: { text: "过期标签页发送" },
    });
    assert.equal(staleOut.status, "failed");
    assert.equal(staleOut.notSubmitted, true);
    assert.equal(staleOut.errorName, "RecoveryAuthorizationError");
    assert.match(staleOut.error ?? "", /授权已在其他页面更换/);
    assert.equal(fxReal.getAuthChangedCalls(), 1, "遇到 RecoveryAuthorizationError 须同步触发 onAuthorizationChanged 重拉 /api/session");
    assert.equal(postCalls.length, callsBeforeStaleTab, "跨页面授权已更换时必须阻断提交，不得发出 POST 请求");
    assert.equal(
      fxReal.notices.some(n => /浏览器本地草稿存储不可用/.test(n.msg)),
      false,
      "跨页面授权已更换时不得误报浏览器本地草稿存储不可用",
    );
    fxReal.composer.dispose();
  } finally {
    coreStoresMod.recoveryStore.activate = origGlobalActivate;
    coreStoresMod.recoveryStore.listMany = origGlobalListMany;
    coreStoresMod.recoveryStore.remove = origGlobalRemove;
    coreStateMod.setSession(prevGlobalSession);
  }
});

test("LP-0569：可靠写入 POST 未知/5xx/pending 保留原回执、清 agySending、派发 post_unknown 并自动调度周期轮询绝不自动重发（搬自 06/07 & pending.js:350-385）", async () => {
  const reqs = [];
  let mode = "503";
  const fx = createPendingSend02Fixture(async reqPath => {
    reqs.push(reqPath);
    if (reqPath === "/api/action/send" && mode === "503") throw Object.assign(new Error("gateway timeout"), { code: 503 });
    if (reqPath === "/api/action/send" && mode === "pending") return { state: "pending", result: {} };
    if (reqPath.startsWith("/api/receipts/"))
      return { state: "completed", result: { ok: true, threadId: "antigravity-569", deliveryState: "accepted", messageId: "m-569" } };
    return { state: "completed", result: { ok: true } };
  });

  // 1) AGY POST 503 -> 保留原回执、agySending=false、派发 post_unknown、自动调度 5000ms 只读轮询且绝不重发 /api/action/send
  const out = await fx.composer.submitMessage({
    creating: false,
    threadId: "antigravity-569",
    backend: "antigravity",
    draft: { text: "断网未知消息" },
  });
  assert.equal(out.status, "unknown");
  const pend = targetPending(fx.receipt, "main", "antigravity-569");
  assert.ok(pend, "结果未知必须保留原回执");
  assert.equal(pend.agySending, false, "结果未知必须清除 agySending");
  assert.ok(
    fx.receiptEvents.some(e => e.evt?.kind === "post_unknown" && e.tid === "antigravity-569"),
    "必须派发 post_unknown 事件",
  );
  const retryTimer = fx.timers.find(t => !t.cleared && t.ms === 5000);
  assert.ok(retryTimer, "unknown 态必须自动调度 5000ms 周期只读核对");

  // 触发定时器 -> 只查 /api/receipts/<id>，绝不重发 /api/action/send
  await retryTimer.cb();
  assert.equal(reqs.filter(p => p === "/api/action/send").length, 1, "绝不得自动重发 /api/action/send");
  assert.ok(
    reqs.some(p => p.startsWith("/api/receipts/")),
    "轮询必须只读核对 /api/receipts/<id>",
  );
  assert.equal(targetPending(fx.receipt, "main", "antigravity-569"), null, "轮询确认送达后应结案清理 pending");

  // 2) POST 返回 state=pending -> 调度 2000ms 只读核对
  mode = "pending";
  fx.timers.length = 0;
  const outPending = await fx.composer.submitMessage({
    creating: false,
    threadId: "antigravity-569",
    backend: "codex",
    draft: { text: "pending 轮询" },
  });
  assert.equal(outPending.status, "pending");
  assert.ok(
    fx.timers.some(t => !t.cleared && t.ms === 2000),
    "pending 态必须调度 2000ms 只读核对",
  );
  fx.composer.dispose();
});

test("LP-0570：pollPendingReceipt 完整支持队列操作回执校验与结算（搬自 06-sidebar-prompt-queue-receipts.case.mjs:5454 & pending.js:586-704）", async () => {
  let nextResp = null;
  const fx = createPendingSend02Fixture(async () => nextResp);

  // 1) pauseQueued 带匹配 messageId -> 结案清 pending 并派发 queue_completed
  fx.receipt.getState().setPending("main", {
    clientMessageId: "q-msg-a",
    messageId: "q-msg-a",
    receiptId: "rcpt-pause-1",
    threadId: "t-q-570",
    action: "pauseQueued",
    state: "unknown",
  });
  nextResp = {
    state: "completed",
    result: { ok: true, threadId: "t-q-570", messageId: "q-msg-a", queuedMessages: [{ id: "q-msg-a", manualPaused: true }] },
  };
  const pauseOut = await fx.composer.pollPendingReceipt("main", "rcpt-pause-1");
  assert.equal(pauseOut.state, "completed");
  assert.equal(targetPending(fx.receipt, "main", "t-q-570"), null);
  assert.equal(fx.receipt.getState().owners.main?.confirmedMessages.length ?? 0, 0, "队列操作绝不能误插 confirmedMessages 正文池");
  assert.ok(fx.receiptEvents.some(e => e.evt?.kind === "queue_completed" && e.evt?.action === "pauseQueued"));

  // 2) pauseQueued messageId 不匹配 -> 拒绝放行保留 pending 并弹提示
  fx.receipt.getState().setPending("main", {
    clientMessageId: "q-msg-a",
    messageId: "q-msg-a",
    receiptId: "rcpt-pause-mismatch",
    threadId: "t-q-570",
    action: "pauseQueued",
    state: "unknown",
  });
  nextResp = { state: "completed", result: { ok: true, threadId: "t-q-570", messageId: "other-msg", queuedMessages: [] } };
  const mismatchOut = await fx.composer.pollPendingReceipt("main", "rcpt-pause-mismatch");
  assert.equal(mismatchOut.state, "unknown");
  assert.equal(targetPending(fx.receipt, "main", "t-q-570")?.receiptId, "rcpt-pause-mismatch", "messageId 不匹配必须保留 pending");
  assert.ok(fx.notices.some(n => n.isErr && /会话或消息不匹配/.test(n.msg)));
  fx.receipt.getState().clearPendingForTarget("main", buildReceiptTargetKey({ threadId: "t-q-570" }));

  // 3) removeQueued(returnDraft: true) -> 调用 applyWithdrawnQueuedMessageDraft（带 fallbackDraft）
  fx.receipt.getState().setPending("main", {
    clientMessageId: "q-msg-b",
    messageId: "q-msg-b",
    receiptId: "rcpt-remove-1",
    threadId: "t-q-570",
    action: "removeQueued",
    returnDraft: true,
    draft: { text: "本地兜底草稿" },
    state: "unknown",
  });
  nextResp = { state: "completed", result: { ok: true, threadId: "t-q-570", messageId: "q-msg-b", queuedMessages: [] } };
  await fx.composer.pollPendingReceipt("main", "rcpt-remove-1");
  assert.ok(
    fx.queueCalls.some(c => c.kind === "applyWithdrawnQueuedMessageDraft" && c.extra?.fallbackDraft?.text === "本地兜底草稿"),
    "removeQueued + returnDraft 结算必须调用 applyWithdrawnQueuedMessageDraft",
  );

  // 4) reorderQueued 成功调 applyQueueReorderResult；beginQueuedEdit unknown 调 checkQueuedMessageEdit 且 operationPending 预约 2s 重试
  fx.receipt.getState().setPending("main", {
    clientMessageId: "rcpt-reorder-1",
    receiptId: "rcpt-reorder-1",
    threadId: "t-q-570",
    action: "reorderQueued",
    state: "unknown",
  });
  nextResp = { state: "completed", result: { ok: true, queuedMessages: [{ id: "m2" }, { id: "m1" }] } };
  await fx.composer.pollPendingReceipt("main", "rcpt-reorder-1");
  assert.ok(fx.queueCalls.some(c => c.kind === "applyQueueReorderResult" && c.tid === "t-q-570"));

  fx.timers.length = 0;
  fx.receipt.getState().setPending("main", {
    clientMessageId: "rcpt-qedit-1",
    receiptId: "rcpt-qedit-1",
    threadId: "t-q-570",
    editId: "edit-570",
    action: "beginQueuedEdit",
    state: "unknown",
  });
  nextResp = { state: "unknown", result: {} };
  await fx.composer.pollPendingReceipt("main", "rcpt-qedit-1");
  assert.ok(fx.queueCalls.some(c => c.kind === "checkQueuedMessageEdit" && c.editId === "edit-570"));
  assert.ok(
    fx.timers.some(t => !t.cleared && t.ms === 2000),
    "queuedEdit operationPending 必须预约 2 秒重试",
  );
  fx.composer.dispose();
});

test("LP-0571：pollPendingReceipt 完整结算 create/editMessage/setGoal 与 Claude/AGY steerQueued 404 双源原生核对（搬自 06:5510, 11, 17 & pending.js:680-850）", async () => {
  const reqLog = [];
  let routeFn = null;
  let goalCalls = 0;
  const fx = createPendingSend02Fixture(
    async (reqPath, body) => {
      reqLog.push({ reqPath, body });
      return routeFn(reqPath, body);
    },
    {
      onApplyGoalComposerReceipt: async () => {
        goalCalls += 1;
        return "succeeded";
      },
    },
  );

  // 1) create 结算：清 $new 草稿 + 调 selectCreatedThread
  await fx.composer.saveDraft("$new", {
    text: "新建内容",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  fx.receipt.getState().setPending("main", { clientMessageId: "cid-create-1", receiptId: "rcpt-create-1", action: "create", state: "unknown" });
  routeFn = async () => ({ state: "completed", result: { ok: true, threadId: "t-created-571" } });
  await fx.composer.pollPendingReceipt("main", "rcpt-create-1");
  assert.deepEqual(fx.createdSelections, ["t-created-571"], "create 结算必须调用 selectCreatedThread");
  assert.equal(await fx.composer.loadDraft("$new"), null, "create 结算必须清理 $new 草稿");

  // 2) editMessage 结算：清未读 + applyAcceptedMessageEdit 原位交接 + send_settled
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-edit-571",
    receiptId: "rcpt-edit-571",
    threadId: "t-edit-571",
    action: "editMessage",
    editPayload: { threadId: "t-edit-571", turnId: "turn-2", messageId: "u-2", clientUserMessageId: "cid-edit-571" },
    draft: { text: "编辑后的问题" },
    state: "unknown",
  });
  routeFn = async () => ({ state: "completed", result: { ok: true, threadId: "t-edit-571", turnId: "turn-3", messageId: "u-3" } });
  await fx.composer.pollPendingReceipt("main", "rcpt-edit-571");
  assert.equal(fx.appliedEdits.length, 1, "editMessage 结算必须走 applyAcceptedMessageEdit 原位交接");
  assert.ok(
    fx.clearedUnreads.some(u => u.tid === "t-edit-571"),
    "editMessage 结算必须清理未读",
  );
  assert.ok(fx.receiptEvents.some(e => e.evt?.kind === "send_settled" && e.evt?.action === "editMessage"));

  // 3) setGoal 结算走 applyGoalComposerReceipt；setGoal 404 保留回执并提示目标文案
  fx.receipt
    .getState()
    .setPending("main", { clientMessageId: "cid-goal-1", receiptId: "rcpt-goal-1", threadId: "t-goal", action: "setGoal", goalMode: true, state: "unknown" });
  routeFn = async () => ({ state: "completed", result: { ok: true, threadId: "t-goal" } });
  await fx.composer.pollPendingReceipt("main", "rcpt-goal-1");
  assert.equal(goalCalls, 1);

  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-goal-404",
    receiptId: "rcpt-goal-404",
    threadId: "t-goal",
    action: "setGoal",
    goalMode: true,
    state: "unknown",
  });
  routeFn = async () => {
    throw Object.assign(new Error("not found"), { code: 404 });
  };
  await fx.composer.pollPendingReceipt("main", "rcpt-goal-404");
  assert.ok(
    fx.notices.some(n => /未找到原目标回执/.test(n.msg)),
    "setGoal 404 必须提示未找到原目标回执并保留原请求",
  );
  assert.equal(targetPending(fx.receipt, "main", "t-goal")?.receiptId, "rcpt-goal-404");
  fx.receipt.getState().clearPendingForTarget("main", buildReceiptTargetKey({ threadId: "t-goal" }));

  // 4) Claude / AGY steerQueued 404 双源原生核对（queue 已移出 + history 含原生非 pending userMessage -> confirmQueuedSteerDisplay + steer_404_confirmed）
  const agyTid = "antigravity-11111111-2222-4333-8444-555555555555";
  fx.receipt.getState().setPending("main", {
    clientMessageId: "q-steer-1",
    messageId: "q-steer-1",
    receiptId: "rcpt-steer-404",
    threadId: agyTid,
    action: "steerQueued",
    state: "unknown",
  });
  routeFn = async reqPath => {
    if (reqPath.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
    if (reqPath === "/api/read/queue") return { threadId: agyTid, queuedMessages: [] };
    if (reqPath === "/api/read/history") {
      return {
        threadId: agyTid,
        data: [{ id: "t-1", items: [{ id: "u-native", type: "userMessage", clientId: "q-steer-1" }] }],
      };
    }
    return {};
  };
  const steerOut = await fx.composer.pollPendingReceipt("main", "rcpt-steer-404");
  assert.equal(steerOut.state, "completed");
  assert.equal(targetPending(fx.receipt, "main", agyTid), null);
  assert.ok(fx.queueCalls.some(c => c.kind === "confirmQueuedSteerDisplay" && c.mid === "q-steer-1"));
  assert.ok(fx.receiptEvents.some(e => e.evt?.kind === "steer_404_confirmed" && e.tid === agyTid));

  // 5) AGY pauseQueued 404 绝不误走 queue/history/sendState 双源核对，直接标 receiptMissing=true
  reqLog.length = 0;
  fx.receipt.getState().setPending("main", {
    clientMessageId: "q-pause-404",
    messageId: "q-pause-404",
    receiptId: "rcpt-pause-404",
    threadId: agyTid,
    action: "pauseQueued",
    state: "unknown",
  });
  await fx.composer.pollPendingReceipt("main", "rcpt-pause-404");
  assert.equal(reqLog.length, 1, "非 steerQueued 遇 404 不得额外发 /api/read/queue、/api/read/history 或 /api/read/sendState");
  assert.equal(targetPending(fx.receipt, "main", agyTid)?.receiptMissing, true);
  fx.composer.dispose();
});

test("LP-0572：send 与 editMessage 回执 404 经 /api/read/sendState 完整二次核对（搬自 06/17:2052 & pending.js:855-952）", async () => {
  let sendStateResp = null;
  const fx = createPendingSend02Fixture(async reqPath => {
    if (reqPath.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
    if (reqPath === "/api/read/sendState") return sendStateResp;
    return {};
  });

  // 1) editMessage 404 -> sendState confirmed+accepted -> 清未读 + applyAcceptedMessageEdit 原位交接 + 静默 reloadThread（不强刷）
  const agyId = "antigravity-22222222-3333-4444-8555-666666666666";
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-404-edit",
    receiptId: "rcpt-404-edit",
    threadId: agyId,
    action: "editMessage",
    editPayload: { threadId: agyId, turnId: "t2", messageId: "u2", clientUserMessageId: "cid-404-edit" },
    draft: { text: "404 核对后的新问题" },
    state: "unknown",
  });
  sendStateResp = {
    ok: true,
    confirmed: true,
    threadId: agyId,
    clientUserMessageId: "cid-404-edit",
    deliveryState: "accepted",
    messageId: "native-u3",
    turnId: "t3",
  };
  const editOk = await fx.composer.pollPendingReceipt("main", "rcpt-404-edit");
  assert.equal(editOk.state, "completed");
  assert.equal(fx.appliedEdits.length, 1, "editMessage 404 确认送达必须走 applyAcceptedMessageEdit 原位交接");
  assert.ok(fx.clearedUnreads.some(u => u.tid === agyId));
  assert.deepEqual(fx.reloads, [{ tid: agyId, force: false }], "已初始化会话应走静默 reloadThread 而非强制 selectThread");

  // 2) AGY editMessage 404 -> sendState deliveryState=failed + 历史已回退 -> 关闭行内编辑、保存失败草稿、强制重读
  fx.reloads.length = 0;
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-404-agy-fail",
    receiptId: "rcpt-404-agy-fail",
    threadId: agyId,
    action: "editMessage",
    editPayload: { threadId: agyId, turnId: "t2", messageId: "u2", clientUserMessageId: "cid-404-agy-fail" },
    draft: { text: "失败需保留的编辑文字" },
    state: "unknown",
  });
  sendStateResp = {
    ok: false,
    confirmed: false,
    threadId: agyId,
    clientUserMessageId: "cid-404-agy-fail",
    deliveryState: "failed",
    message: "历史已回退，编辑发送失败",
  };
  const agyFail = await fx.composer.pollPendingReceipt("main", "rcpt-404-agy-fail");
  assert.equal(agyFail.state, "failed");
  assert.equal(targetPending(fx.receipt, "main", agyId), null);
  assert.ok(
    fx.queueCalls.some(c => c.kind === "cancelMessageEdit"),
    "编辑失败恢复前须关闭行内编辑",
  );
  assert.equal((await fx.composer.listFailedRecoveries(agyId)).length, 1, "编辑 404 确认失败必须保留失败恢复草稿");
  assert.deepEqual(fx.reloads, [{ tid: agyId, force: true }], "已回退的编辑失败必须触发强制重读");

  // 3) send 404 -> sendState confirmed+accepted -> 清未读 + 清已提交草稿 + 派发 send_404_confirmed
  await fx.composer.saveDraft("t-send-404", {
    text: "已发正文",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  });
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-send-404",
    receiptId: "rcpt-send-404",
    threadId: "t-send-404",
    action: "send",
    draft: { text: "已发正文" },
    state: "unknown",
  });
  sendStateResp = { ok: true, confirmed: true, threadId: "t-send-404", clientUserMessageId: "cid-send-404", deliveryState: "accepted", messageId: "m-404-ok" };
  await fx.composer.pollPendingReceipt("main", "rcpt-send-404");
  assert.equal(await fx.composer.loadDraft("t-send-404"), null, "send 404 确认送达必须清理已提交草稿");
  assert.ok(fx.clearedUnreads.some(u => u.tid === "t-send-404"));
  assert.ok(fx.receiptEvents.some(e => e.evt?.kind === "send_404_confirmed" && e.tid === "t-send-404"));

  // 4) Claude send 404 -> sendState notDelivered -> 保留草稿 + 提示「消息没有送达，内容已保留，可以恢复后重新发送。」
  const claudeId = "claude-33333333-4444-4555-8666-777777777777";
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-not-deliv",
    receiptId: "rcpt-not-deliv",
    threadId: claudeId,
    action: "send",
    draft: { text: "未送达草稿" },
    state: "unknown",
  });
  sendStateResp = { threadId: claudeId, clientUserMessageId: "cid-not-deliv", deliveryState: "notDelivered", notSent: true, confirmed: false };
  const notDelivOut = await fx.composer.pollPendingReceipt("main", "rcpt-not-deliv");
  assert.equal(notDelivOut.state, "failed");
  assert.equal(
    (await fx.composer.loadDraft(claudeId))?.text,
    "未送达草稿",
    "notDelivered 在空槽位下须直接落盘保留草稿并清掉冗余恢复条（对齐 draft-restore.js:474-482）",
  );
  assert.equal((await fx.composer.listFailedRecoveries(claudeId)).length, 0, "直接落盘保留后不得残留冗余失败恢复条");
  assert.ok(
    fx.notices.some(n => n.isErr && n.msg === "消息没有送达，内容已保留，可以恢复后重新发送。"),
    "notDelivered 结案必须提示固定文案",
  );

  // 5) 404 后未确认 -> 标记 receiptMissing=true 并预约 5000ms 自动重试
  fx.timers.length = 0;
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-unconfirmed",
    receiptId: "rcpt-unconfirmed",
    threadId: claudeId,
    action: "send",
    draft: { text: "继续等待" },
    state: "unknown",
  });
  sendStateResp = { threadId: claudeId, clientUserMessageId: "cid-unconfirmed", deliveryState: "unknown", confirmed: false };
  const unconfirmed = await fx.composer.pollPendingReceipt("main", "rcpt-unconfirmed");
  assert.equal(unconfirmed.state, "unknown");
  assert.equal(targetPending(fx.receipt, "main", claudeId)?.receiptMissing, true);
  assert.ok(
    fx.timers.some(t => !t.cleared && t.ms === 5000),
    "404 未确认必须预约 5 秒自动重试",
  );

  // 6) 第二轮回归（LP-0572）：AGY send 404 经 /api/read/sendState 返回明确失败时，接入 onAutoRestoreDraft 后直接把草稿恢复到输入框并清掉冗余恢复条
  fx.receipt.getState().clearPendingForTarget("main", buildReceiptTargetKey({ threadId: claudeId }));
  const autoRestoredAgy = [];
  fx.composer.setRuntimeHooks({
    onAutoRestoreDraft: async (tid, nextDraft) => {
      autoRestoredAgy.push({ tid, text: nextDraft.text });
      return true;
    },
  });
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-agy-572",
    receiptId: "rcpt-agy-572",
    threadId: agyId,
    action: "send",
    backend: "antigravity",
    draft: { text: "LPV_AGY_FAIL_DRAFT_572" },
    state: "unknown",
  });
  sendStateResp = {
    ok: true,
    threadId: agyId,
    clientUserMessageId: "cid-agy-572",
    deliveryState: "failed",
    confirmed: false,
    message: "AGY上游拒绝572",
  };
  const agySendFail = await fx.composer.pollPendingReceipt("main", "rcpt-agy-572");
  assert.equal(agySendFail.state, "failed");
  assert.equal(targetPending(fx.receipt, "main", agyId), null);
  assert.deepEqual(autoRestoredAgy, [{ tid: agyId, text: "LPV_AGY_FAIL_DRAFT_572" }], "AGY 404 确认失败后必须自动恢复草稿到空输入框");
  assert.equal(
    (await fx.composer.listFailedRecoveries(agyId)).some(r => r.draft.text === "LPV_AGY_FAIL_DRAFT_572"),
    false,
    "自动恢复至输入框后不得残留冗余失败恢复条",
  );
  // 6b) 第二轮回归（LP-0572）：冷加载时宿主尚未注册 onAutoRestoreDraft 或尚未切入该会话（返回 inactive），仍须落盘草稿并清掉冗余恢复条
  fx.receipt.getState().clearPendingForTarget("main", buildReceiptTargetKey({ threadId: agyId }));
  await fx.composer.deleteDraft(agyId);
  fx.composer.setRuntimeHooks({ onAutoRestoreDraft: undefined });
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-agy-572-cold",
    receiptId: "rcpt-agy-572-cold",
    threadId: agyId,
    action: "send",
    backend: "antigravity",
    draft: { text: "LPV_AGY_COLD_DRAFT_572" },
    state: "unknown",
  });
  sendStateResp = {
    ok: true,
    threadId: agyId,
    clientUserMessageId: "cid-agy-572-cold",
    deliveryState: "failed",
    confirmed: false,
    message: "AGY上游拒绝572冷加载",
  };
  const agyColdFail = await fx.composer.pollPendingReceipt("main", "rcpt-agy-572-cold");
  assert.equal(agyColdFail.state, "failed");
  const coldDraft = await fx.composer.loadDraft(agyId);
  assert.equal(coldDraft?.text, "LPV_AGY_COLD_DRAFT_572", "冷加载尚未注册 onAutoRestoreDraft 时仍须直接落盘草稿供切入/启动恢复");
  assert.equal(
    (await fx.composer.listFailedRecoveries(agyId)).some(r => r.draft.text === "LPV_AGY_COLD_DRAFT_572"),
    false,
    "冷加载落盘草稿后不得残留冗余失败恢复条",
  );
  fx.composer.dispose();
});

/* ============================================================================
 * LPK-runtime-events-02：8 个行为回归测试（LP-0069/0073/0101/0232/0454/0148/0296/0354）
 * ========================================================================== */

test("LP-0069：Codex 引导按有序原生快照纠正位置、turn/completed 真实事件归位与重连原位更新、Claude 实时快照保留 notifiedQueueEdits（搬自 09-claude-codex-history-models.case.mjs:2654,3420,4893,5483）", async () => {
  const sentMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");

  // 1) reconcileConfirmedInputOrder 直接契约：多引导、连续/逆序引导与空快照
  const { setSession } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  setSession({ device: { id: "dev-69" }, scope: "scope-69" });
  sentMod.clearSentMessageDisplays();
  sentMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "first", prompt: "引导-first" },
    { ok: true, threadId: "main", turnId: "t-steer", steered: true },
  );
  sentMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "second", prompt: "引导-second" },
    { ok: true, threadId: "main", turnId: "t-steer", steered: true },
  );
  const p = { id: "process", type: "commandExecution", status: "completed" };
  const c = { id: "commentary", type: "agentMessage", text: "过程回复", phase: "commentary" };
  const f = { id: "final", type: "agentMessage", text: "最终回复", phase: "final_answer" };
  const n1 = { id: "native-1", type: "userMessage", clientId: "first", content: [{ type: "text", text: "引导-first" }] };
  const n2 = { id: "native-2", type: "userMessage", clientId: "second", content: [{ type: "text", text: "引导-second" }] };
  const turn = { id: "t-steer", status: "inProgress", items: [p, c, f, n1, n2] };
  assert.equal(sentMod.reconcileConfirmedInputOrder(turn, [n1, p, n2, c, f], "main"), true);
  assert.deepEqual(
    turn.items.map(it => it.id),
    ["native-1", "process", "native-2", "commentary", "final"],
  );
  for (const seq of [
    [c, n1, n2],
    [c, n2, n1],
  ]) {
    turn.items = [...seq];
    sentMod.reconcileConfirmedInputOrder(turn, [n1, n2, c], "main");
    assert.deepEqual(
      turn.items.map(it => it.id),
      ["native-1", "native-2", "commentary"],
      "连续及逆序引导必须从后向前归位",
    );
  }
  const beforeEmpty = turn.items.map(it => it.id);
  assert.equal(sentMod.reconcileConfirmedInputOrder(turn, [], "main"), false);
  assert.deepEqual(
    turn.items.map(it => it.id),
    beforeEmpty,
  );

  // 2) 真实 eventsBridge 入口：turn/completed 纠正乱序引导位置（含仅存在于本地的已确认项）、已读与重连原位更新
  const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "main", connected: true, deviceId: "dev-69" });
  const preview = { id: "remote-sent:guide", type: "userMessage", clientId: "guide", remotePendingInput: true, content: [{ type: "text", text: "引导" }] };
  const reply = { id: "reply", type: "agentMessage", text: "回复", phase: "final_answer" };
  const native = { id: "native", type: "userMessage", clientId: "guide", content: preview.content };
  liveStore.getState().putLiveSnapshot("main", {
    thread: { id: "main", backend: "codex", status: { type: "active" } },
    turns: [{ id: "t-1", status: "inProgress", items: [reply, preview] }],
  });
  let follow = true;
  const markReads = [];
  const bridge = createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    isFollowingMessages: () => follow,
    onMarkVisibleThreadRead: tid => markReads.push(tid),
  });

  bridge.receive({
    method: "turn/completed",
    params: { threadId: "main", turn: { id: "t-1", status: "completed", items: [native, reply] } },
  });
  const afterItems = liveStore.getState().byThreadId.main.turns[0].items;
  assert.deepEqual(
    afterItems.map(it => it.id),
    ["native", "reply"],
    "turn/completed 必须通过 reconcileConfirmedInputOrder 纠正引导条目顺序为 [native, reply]",
  );
  assert.equal(markReads.length, 1, "当前会话跟随底部完成后提交 1 次已读");

  follow = false;
  bridge.receive({
    method: "turn/completed",
    params: { threadId: "main", turn: { id: "t-2", status: "completed", items: [] } },
  });
  assert.equal(liveStore.getState().byThreadId.main.thread?.hasUnreadTurn, true, "滚离底部阅读历史时新回复保留未读");

  for (const attempt of [1, 2, 3]) {
    bridge.receive({
      method: "error",
      params: { threadId: "main", turnId: "turn-reconnect", willRetry: true, error: { message: `Reconnecting... ${attempt}/5` } },
    });
  }
  const retryTurn = liveStore.getState().byThreadId.main.turns.find(t => t.id === "turn-reconnect");
  assert.equal(retryTurn?.items.length, 1, "同一轮重连次数不能生成多个正文条目");
  assert.equal(retryTurn?.items[0]?.id, "native-retry-turn-reconnect");
  assert.equal(retryTurn?.items[0]?.message, "Reconnecting... 3/5", "重连条目应原位更新到最新次数");

  // 3) Claude 实时历史投影：重复快照不产生重复消息且保留 notifiedQueueEdits
  const claudeSnap = {
    threadId: "claude-live",
    thread: {
      id: "claude-live",
      backend: "claude",
      status: { type: "active" },
      capabilities: { queue: true },
      queuedMessages: [{ id: "web-next", text: "网页补充" }],
      queuedEdits: [{ editId: "edit-active", messageId: "web-edit", state: "editing" }],
    },
    turns: [
      {
        id: "native-cli-user",
        status: "inProgress",
        items: [
          { id: "native-cli-user", type: "userMessage", content: [{ type: "text", text: "CLI 发出的消息" }] },
          { id: "native-reply", type: "agentMessage", text: "正在回复" },
        ],
      },
    ],
  };
  bridge.receive({ method: "claude/history/updated", params: claudeSnap });
  bridge.receive({ method: "claude/history/updated", params: structuredClone(claudeSnap) });
  const claudeSlice = liveStore.getState().byThreadId["claude-live"];
  assert.equal(claudeSlice.turns.length, 1);
  assert.equal(claudeSlice.turns[0].items.length, 2);
  assert.equal(claudeSlice.queue.messages[0]?.id, "web-next");
  assert.equal(claudeSlice.notifiedQueueEdits?.[0]?.editId, "edit-active", "实时快照必须保留 notifiedQueueEdits 供迟到读取合并");
});

test("LP-0073：三端排队判定口径统一（isQueuedSendResult + queueSyncPending 补刷）、回执 conversationId 匹配校验与 readCache 跨授权隔离（搬自 13-context-menu-live-store.case.mjs:3080,5305,5341）", async () => {
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const sentMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/sent-display.ts");
  const { setSession } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");

  assert.equal(typeof composerMod.isQueuedSendResult, "function", "composerController 必须导出统一三端排队判定 isQueuedSendResult");
  assert.equal(composerMod.isQueuedSendResult({ deliveryState: "accepted", queuedMessages: [] }), false, "Claude 直发附带空 queuedMessages 不得误判为排队");
  assert.equal(composerMod.isQueuedSendResult({ queued: false, queuedMessages: [{ id: "q1" }] }), false);
  assert.equal(composerMod.isQueuedSendResult({ deliveryState: "queued" }), true);
  assert.equal(composerMod.isQueuedSendResult({ queued: true }), true);
  assert.equal(composerMod.isQueuedSendResult({ queueSyncPending: true }), true);
  assert.equal(composerMod.isQueuedSendResult({ queuedMessages: [{ id: "q1" }] }), true);

  let nextResp = null;
  const fx = createPendingSend02Fixture(async path => {
    if (path === "/api/action/send") return nextResp;
    return { ok: true };
  });
  fx.live.getState().putLiveSnapshot("claude-1", {
    thread: { id: "claude-1", backend: "claude", status: { type: "idle" } },
    turns: [],
  });
  nextResp = {
    state: "completed",
    result: { ok: true, threadId: "claude-1", deliveryState: "accepted", queued: false, queuedMessages: [{ id: "q-keep", text: "已有排队" }] },
  };
  const directRes = await fx.composer.submitMessage({ threadId: "claude-1", backend: "claude", draft: { text: "直发正文" } });
  assert.equal(directRes.status, "completed", "Claude 直发附带 queuedMessages 必须判定为 completed 而非 queued");
  assert.equal(fx.live.getState().byThreadId["claude-1"].queue.messages[0]?.id, "q-keep", "直发同时仍同步队列快照");
  assert.equal(fx.queueCalls.filter(c => c.kind === "reloadQueue").length, 0, "无需补刷时不触发 reloadQueue");

  nextResp = {
    state: "completed",
    result: { ok: true, threadId: "claude-1", deliveryState: "queued", queueSyncPending: true },
  };
  const syncPendingRes = await fx.composer.submitMessage({ threadId: "claude-1", backend: "claude", draft: { text: "需要补刷的入队" } });
  assert.equal(syncPendingRes.status, "queued");
  assert.deepEqual(
    fx.queueCalls.filter(c => c.kind === "reloadQueue").map(c => c.tid),
    ["claude-1"],
    "queueSyncPending:true 必须触发队列补刷",
  );

  nextResp = {
    state: "completed",
    result: { ok: true, conversationId: "t-other", queued: false, queuedMessages: [] },
  };
  const mismatchRes = await fx.composer.submitMessage({ threadId: "claude-1", backend: "claude", draft: { text: "串会话测试" } });
  assert.equal(mismatchRes.status, "unknown", "回执 conversationId 与目标会话不匹配时必须拒绝确认并留作 unknown");
  assert.equal(
    fx.receipt.getState().owners.main?.confirmedMessages?.some(m => m.text === "串会话测试"),
    false,
    "串会话回执绝不得写入已确认直发消息列表",
  );
  setSession({ device: { id: "d-73" }, scope: "s-73" });
  assert.equal(
    sentMod.confirmSendDisplay(
      { threadId: "t-conv", clientUserMessageId: "c-1", prompt: "hello" },
      { ok: true, conversationId: "t-conv", queued: false, queuedMessages: [] },
    ),
    true,
  );
  assert.equal(
    sentMod.confirmSendDisplay(
      { threadId: "t-conv", clientUserMessageId: "c-2", prompt: "mismatch" },
      { ok: true, conversationId: "t-other", queued: false, queuedMessages: [] },
    ),
    false,
  );
  fx.composer.dispose();

  // readCache 跨授权隔离：授权 A 写入的缓存切换到授权 B 后不得被 B 读出，且 A 旧授权凭据读写均须拒绝
  const { createReadCache } = await import("../assets/harness/recovery-store.js");
  const isoTables = { records: new Map(), images: new Map(), meta: new Map() };
  const isoCache = createReadCache({ indexedDB: createFakeIndexedDb(isoTables) });
  const scopeA = JSON.stringify(["dev-73-a", 1]);
  const scopeB = JSON.stringify(["dev-73-b", 2]);
  await isoCache.activate(scopeA);
  const putOk = await isoCache.put(scopeA, "thread", "t-iso", { id: "t-iso", secret: "auth-a-only" });
  assert.equal(putOk, true, "授权 A 激活态须成功写入 readCache");
  assert.equal((await isoCache.get(scopeA, "thread", "t-iso"))?.secret, "auth-a-only");

  await isoCache.activate(scopeB);
  assert.equal(await isoCache.get(scopeB, "thread", "t-iso"), null, "切换到授权 B 后绝不得读出授权 A 的缓存快照");
  await assert.rejects(() => isoCache.get(scopeA, "thread", "t-iso"), /只读快照所属授权已变化/, "切换后旧授权 A 读取必须拒绝");
  await assert.rejects(
    () => isoCache.put(scopeA, "thread", "t-iso", { id: "t-iso", secret: "stale-write" }),
    /只读快照所属授权已变化/,
    "切换后旧授权 A 写入必须拒绝",
  );
});

test("LP-0101：warmSessionOnInput 90s 静默限频与压缩 6 条边界（持久化失败回滚不发请求、已确认读失败不退回 unknown、原生开始/旧轮完成守卫、明确拒绝保留模型与 502/409/503 分流）（搬自 11-compaction-fork-scheduled.case.mjs:646,656,851,886,915,926,3039）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");

  let warmNow = 10_000;
  let warmAttempts = 0;
  const fxWarm = createPendingSend02Fixture(
    async path => {
      if (path === "/api/action/warmSession") {
        warmAttempts += 1;
        throw new Error("服务端暂时不可用");
      }
      return { ok: true };
    },
    { now: () => warmNow },
  );
  const claudeWarmId = "claude-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  fxWarm.sessionStore.getState().syncFromCoreState({ selectedThreadId: claudeWarmId, connected: true, readOnly: false });
  fxWarm.live.getState().putLiveSnapshot(claudeWarmId, {
    thread: { id: claudeWarmId, backend: "claude", status: { type: "idle" } },
    turns: [],
  });
  assert.equal(typeof fxWarm.composer.warmSessionOnInput, "function", "composerController 必须提供 warmSessionOnInput");
  fxWarm.composer.warmSessionOnInput({ threadId: claudeWarmId, backend: "claude", text: "hello", capabilities: { warmSession: true } });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(warmAttempts, 1);
  assert.equal(fxWarm.notices.length, 0, "warmSession 请求失败必须静默不弹提示");
  warmNow += 89_000;
  fxWarm.composer.warmSessionOnInput({ threadId: claudeWarmId, backend: "claude", text: "hello2", capabilities: { warmSession: true } });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(warmAttempts, 1, "89s 内限频不重复请求");
  warmNow += 2_000;
  fxWarm.composer.warmSessionOnInput({ threadId: claudeWarmId, backend: "claude", text: "hello3", capabilities: { warmSession: true } });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(warmAttempts, 2, "超过 90s 后允许再次尝试");
  fxWarm.composer.dispose();

  const compactCalls = [];
  const compactNotices = [];
  const makeCompactCtrl = ({ storageFails = false, callImpl } = {}) => {
    const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
    sessionStore.getState().syncFromCoreState({ selectedThreadId: "t-c", connected: true, deviceId: "dev-c" });
    liveStore.getState().putLiveSnapshot("t-c", { thread: { id: "t-c", backend: "claude", status: { type: "idle" } }, turns: [] });
    const storage = storageFails
      ? {
          getItem: () => null,
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
          removeItem: () => {},
        }
      : createMemoryStorageLike();
    const ctrl = createConversationController({
      transport: {
        requestJson: async (path, body) => {
          compactCalls.push({ path, body });
          return callImpl ? await callImpl(path, body) : { state: "completed", result: { ok: true } };
        },
        randomId: () => "rcpt-compact",
      },
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      storage,
      onNotice: (msg, isErr) => compactNotices.push({ msg, isErr }),
    });
    return { ctrl, liveStore };
  };

  const c1 = makeCompactCtrl({ storageFails: true });
  await c1.ctrl.triggerCompaction("t-c");
  assert.equal(compactCalls.length, 0, "回执持久化失败必须拒绝发起 /api/action/compact");
  assert.equal(c1.ctrl.getCompactionRecord("t-c").state, "idle", "持久化失败必须回滚内存锁为 idle");
  assert.equal(compactNotices.length, 1, "持久化失败须弹出 1 条错误提示");

  compactCalls.length = 0;
  compactNotices.length = 0;
  const c2 = makeCompactCtrl({
    callImpl: async path => {
      if (path === "/api/action/compact") return { state: "completed", result: { ok: true } };
      throw new Error("刷新读取超时");
    },
  });
  await c2.ctrl.triggerCompaction("t-c", {
    reloadThread: async () => {
      throw new Error("刷新读取超时");
    },
  });
  const rec2 = c2.ctrl.getCompactionRecord("t-c");
  assert.equal(rec2.acknowledged, true);
  assert.equal(rec2.state, "pending", "已确认后读取失败不得退回 unknown");
  assert.ok(compactNotices.some(n => /读取|刷新/.test(n.msg)));
  assert.ok(compactNotices.every(n => !/未收到压缩回执/.test(n.msg)));

  let resolveCompactPost;
  const c3 = makeCompactCtrl({
    callImpl: () =>
      new Promise(resolve => {
        resolveCompactPost = resolve;
      }),
  });
  const pendingPost = c3.ctrl.triggerCompaction("t-c");
  assert.equal(typeof c3.ctrl.receiveCompactionLifecycle, "function", "conversationController 必须实现 receiveCompactionLifecycle");
  c3.ctrl.receiveCompactionLifecycle(
    { method: "item/started" },
    { threadId: "t-c", turnId: "turn-1", item: { type: "contextCompaction", id: "live-c", source: "automatic", remoteCompactionLifecycle: true } },
  );
  assert.equal(c3.ctrl.getCompactionRecord("t-c").state, "pending", "automatic 压缩不得改写手动 pending");
  c3.ctrl.receiveCompactionLifecycle(
    { method: "item/started" },
    { threadId: "t-c", turnId: "turn-1", item: { type: "contextCompaction", id: "live-c", source: "manual", remoteCompactionLifecycle: true } },
  );
  assert.equal(c3.ctrl.getCompactionRecord("t-c").state, "running");
  resolveCompactPost({ state: "unknown" });
  await pendingPost;
  c3.ctrl.receiveCompactionLifecycle({ method: "turn/completed" }, { threadId: "t-c", turn: { id: "turn-1", items: [] } });
  assert.equal(c3.ctrl.getCompactionRecord("t-c").state, "running", "原生开始后迟到 unknown 回执与不含该项的 turn/completed 均不得撤销 running");
  assert.equal(c3.ctrl.getCompactionRecord("t-c").receiptId, "rcpt-compact");

  const c4 = makeCompactCtrl({ callImpl: () => new Promise(() => {}) });
  void c4.ctrl.triggerCompaction("t-c", { baselineTurnId: "old-turn", baselineItemId: "old-compact" });
  c4.ctrl.receiveCompactionLifecycle(
    { method: "item/completed" },
    { threadId: "t-c", turnId: "old-turn", item: { type: "contextCompaction", id: "old-compact", status: "completed" } },
  );
  assert.equal(c4.ctrl.getCompactionRecord("t-c").state, "pending", "上一轮迟到的 item/completed 不得解除新请求回执锁");

  const c5 = makeCompactCtrl({
    callImpl: async () => {
      throw Object.assign(new Error("Bad Gateway"), { code: 502 });
    },
  });
  const r502 = await c5.ctrl.triggerCompaction("t-c");
  assert.equal(r502.state, "unknown");
  const c6 = makeCompactCtrl({
    callImpl: async () => {
      throw Object.assign(new Error("outcome unknown"), { code: 409, outcomeUnknown: true });
    },
  });
  const r409 = await c6.ctrl.triggerCompaction("t-c");
  assert.equal(r409.state, "unknown");
  const c7 = makeCompactCtrl({
    callImpl: async () => {
      throw Object.assign(new Error("未提交"), { code: 503, notSubmitted: true });
    },
  });
  await assert.rejects(() => c7.ctrl.triggerCompaction("t-c"));
  assert.equal(c7.ctrl.getCompactionRecord("t-c").state, "idle", "503 notSubmitted 必须退回 idle 解锁");
});

test("LP-0232：审批明确失败清锁报原文、已接受后刷新失败保持 pending 不清后续审批、问答未知回执持久化 sessionStorage 且完成重读线程（搬自 05-goal-queue-compaction.case.mjs:1290,1303,3785）", async () => {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");

  const makeApprovalFx = ({ callImpl, reloadImpl, storage = createMemoryStorageLike() } = {}) => {
    const { live: liveStore, receipt: receiptStore, sessionStore } = createLiveStore02Fixture();
    const notices = [];
    const reloads = [];
    sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-a", connected: true, deviceId: "dev-232" });
    liveStore.getState().putLiveSnapshot("thread-a", { thread: { id: "thread-a", backend: "codex", status: { type: "active" } }, turns: [] });
    const ctrl = createApprovalController({
      transport: {
        requestJson: async (path, body) => (callImpl ? await callImpl(path, body) : { state: "completed", result: { ok: true } }),
        randomId: () => "receipt-a",
      },
      sessionStore,
      threadLiveStore: liveStore,
      receiptStore,
      storage,
      queueHooks: {
        onNotice: (msg, isErr) => notices.push({ msg, isErr }),
        onReloadThread: async tid => {
          reloads.push(tid);
          if (reloadImpl) return await reloadImpl(tid);
        },
      },
    });
    return { ctrl, receiptStore, notices, reloads, storage };
  };

  for (const code of [409, 503]) {
    const fx = makeApprovalFx({
      callImpl: async () => {
        throw Object.assign(new Error("原生拒绝原文"), { approvalState: "failed", code });
      },
    });
    fx.receiptStore
      .getState()
      .ingestProtocolRequests("main", [{ id: "req-1", method: "item/commandExecution/requestApproval", params: {} }], { threadId: "thread-a" });
    const entry = fx.receiptStore.getState().owners.main.approvals[0];
    await fx.ctrl.submitApproval("main", "thread-a", entry, { decision: "accept" });
    assert.equal(fx.ctrl.getApprovalReplyState?.("thread-a", "req-1") ?? null, null, `${code} 明确失败不得滞留核对态`);
    assert.deepEqual(
      fx.notices.map(n => n.msg),
      ["原生拒绝原文"],
      `${code} 明确失败必须直接通知原生拒绝原文`,
    );
  }

  const fxAccepted = makeApprovalFx({
    callImpl: async () => ({ state: "completed", result: { ok: true } }),
    reloadImpl: async () => {
      throw new Error("只读刷新失败");
    },
  });
  fxAccepted.receiptStore.getState().ingestProtocolRequests(
    "main",
    [
      { id: "req-1", method: "item/commandExecution/requestApproval", params: {} },
      { id: "req-next", method: "item/commandExecution/requestApproval", params: {} },
    ],
    { threadId: "thread-a" },
  );
  const firstReq = fxAccepted.receiptStore.getState().owners.main.approvals[0];
  await fxAccepted.ctrl.submitApproval("main", "thread-a", firstReq, { decision: "accept" });
  assert.equal(fxAccepted.ctrl.getApprovalReplyState?.("thread-a", "req-1"), "pending", "等原生快照同步，不变成送达未知");
  assert.equal(
    fxAccepted.receiptStore.getState().owners.main.approvals.find(a => a.id === "req-1")?.status,
    "submitting",
    "LP-0232：审批已接受但后续 reloadThread 失败时必须保持 submitting（非 confirming），避免提前显示未知核对条",
  );
  assert.deepEqual(fxAccepted.notices, [], "只读刷新失败不得弹多余通知");
  assert.ok(
    fxAccepted.receiptStore.getState().owners.main.approvals.some(a => a.id === "req-next"),
    "不得清除之后的审批",
  );

  const writes = [];
  const backing = createMemoryStorageLike();
  const spyStorage = {
    getItem: k => backing.getItem(k),
    setItem: (k, v) => {
      writes.push({ key: k, value: v });
      backing.setItem(k, v);
    },
    removeItem: k => backing.removeItem(k),
  };
  const fxQ1 = makeApprovalFx({ storage: spyStorage, callImpl: async () => ({ state: "unknown" }) });
  fxQ1.receiptStore
    .getState()
    .ingestProtocolRequests(
      "main",
      [{ id: "question-a", method: "remote/requestUserInputAsync", params: { async: true, questions: [{ id: "q1", prompt: "秘密" }] } }],
      { partition: "async", threadId: "thread-a" },
    );
  const qEntry = fxQ1.receiptStore.getState().owners.main.questions[0];
  await fxQ1.ctrl.submitAsyncQuestion("main", "thread-a", qEntry, { q1: { answers: ["未提交的私密答案"] } });
  const storedRaw = backing.getItem("elves-question-receipts");
  assert.ok(storedRaw, "异步问答回执必须持久化到 sessionStorage('elves-question-receipts')");
  assert.ok(
    writes.every(w => !String(w.value).includes("未提交的私密答案")),
    "持久化中严禁写入未提交私密答案",
  );

  const calls = [];
  const fxQ2 = makeApprovalFx({
    storage: spyStorage,
    callImpl: async (path, payload) => {
      calls.push({ path, payload });
      return { requestId: "receipt-a", state: "completed", result: { ok: true, threadId: "thread-a", requestId: "question-a" } };
    },
  });
  fxQ2.receiptStore
    .getState()
    .ingestProtocolRequests("main", [{ id: "question-new", method: "remote/requestUserInputAsync", params: { async: true, questions: [] } }], {
      partition: "async",
      threadId: "thread-a",
    });
  await fxQ2.ctrl.recoverAsyncQuestionReceipts();
  assert.deepEqual(calls, [{ path: "/api/receipts/receipt-a", payload: undefined }], "问答未知回执只查询原 ID");
  assert.equal(backing.getItem("elves-question-receipts"), null, "完成后必须移除持久化回执锁");
  assert.deepEqual(
    fxQ2.receiptStore.getState().owners.main.questions.map(q => q.id),
    ["question-new"],
    "完成后必须保留后来的 question-new",
  );
  assert.deepEqual(fxQ2.reloads, ["thread-a"], "问答回执核对完成后必须重读线程");
});

test("LP-0454：审批/问答请求变化即时同步主侧栏、侧边标签与 AGY 队列引导态，且 useWorkspaceRuntime 不登记空函数（搬自 approvals.js:213-264）", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");

  const runtimeAst = parseTsxFile(runtimeFilePath);
  const registerActionsObj = unwrapTsExpr(findCalls(runtimeAst.program, "registerActions")[0]?.arguments?.[0]);
  assert.ok(registerActionsObj?.type === "ObjectExpression", "useWorkspaceRuntime 必须以对象字面量调用 registerActions");
  for (const hookKey of ["renderApprovals", "updateComposer"]) {
    const prop = getObjProp(registerActionsObj, hookKey);
    const val = unwrapTsExpr(prop?.value);
    assert.ok(
      val &&
        (val.type === "ArrowFunctionExpression" || val.type === "FunctionExpression") &&
        !(val.body?.type === "BlockStatement" && val.body.body.length === 0),
      `${hookKey} 严禁注册为空函数`,
    );
  }
  assert.ok(
    runtimeAst.comments.some(c => c.value.includes("用户要求") && c.value.includes("同步主侧栏与侧边标签")),
    "必须保留 C3-0036 用户要求注释",
  );

  const agySideId = "antigravity-side-1";
  const {
    live: liveStore,
    receipt: receiptStore,
    sb: sidebarStore,
    sessionStore,
  } = createLiveStore02Fixture([
    { id: agySideId, title: "侧边AGY", backend: "antigravity", requests: [], priority: { active: false, attentionState: "idle" } },
  ]);
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "main-1" });
  liveStore.getState().putLiveSnapshot(agySideId, {
    thread: { id: agySideId, backend: "antigravity", status: { type: "active" }, requests: [] },
    turns: [],
  });
  const syncedChanges = [];
  const bridge = createWorkspaceEventsBridge({
    sessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    onRequestsChanged: (tid, requests, meta) => syncedChanges.push({ tid, count: requests.length, meta }),
  });

  bridge.receive({
    method: "remote/requestsChanged",
    params: { threadId: agySideId, requests: [{ id: "form-1", method: "item/tool/requestUserInput", params: { nativeForm: true } }] },
  });
  assert.equal(syncedChanges.length, 1, "请求出现时必须立即触发 onRequestsChanged 同步侧边标签与 AGY 队列引导态");
  assert.equal(syncedChanges[0].tid, agySideId);
  assert.equal(syncedChanges[0].count, 1);
  assert.equal(syncedChanges[0].meta.isAntigravity, true);

  bridge.receive({ method: "serverRequest/resolved", params: { threadId: agySideId, requestId: "form-1" } });
  assert.equal(syncedChanges.length, 2, "请求处理完成时必须立即再次触发 onRequestsChanged 同步主侧栏、侧边标签与 AGY 队列引导态");
  assert.equal(syncedChanges[1].count, 0);
});

test("LP-0148：sendSyncSatisfied 接入发送控制器与 eventsBridge：在途 sending 严禁被早到事件提前释放，受理后 syncing 收到思考/回复立即释放，新建会话迁移归属", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { resolveComposerPrimaryAction } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModelHelpers.ts");

  let resolveSend;
  let resolveReload;
  const fx = createPendingSend02Fixture(async path => {
    if (path === "/api/action/send") {
      return await new Promise(resolve => {
        resolveSend = resolve;
      });
    }
    return { ok: true };
  });
  fx.composer.setRuntimeHooks({
    onReloadThread: () =>
      new Promise(resolve => {
        resolveReload = resolve;
      }),
  });
  const agyId = "antigravity-sync-1";
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: agyId, connected: true, deviceId: "dev-148" });
  fx.live.getState().putLiveSnapshot(agyId, {
    thread: { id: agyId, backend: "antigravity", status: { type: "idle" } },
    turns: [],
  });
  assert.equal(typeof fx.composer.tryReleaseSendSync, "function", "composerController 必须暴露 tryReleaseSendSync 接入 sendSyncSatisfied");

  const bridge = createWorkspaceEventsBridge({
    sessionStore: fx.sessionStore,
    sidebarStore: fx.sb,
    threadLiveStore: fx.live,
    receiptStore: fx.receipt,
    onLiveTurnActivity: tid => fx.composer.tryReleaseSendSync(tid),
    onPendingMatchedByStream: info => fx.composer.handleStreamMatchedPending(info),
  });

  let draftCleared = false;
  const sendPromise = fx.composer.submitMessage({
    threadId: agyId,
    backend: "antigravity",
    clientUserMessageId: "c-sync-1",
    draft: { text: "思考测试" },
    onAccepted: () => {
      draftCleared = true;
    },
  });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(fx.receipt.getState().owners.main.activities.sending, true, "发送进行中处于 sending 态");

  // 1) AGY 真实运行特征：HTTP /api/action/send 等待转录确认尚未返回（草稿未清）时，实时流 turn/started 先到达
  bridge.receive({ method: "turn/started", params: { threadId: agyId, turn: { id: "agy-t1", status: "inProgress", items: [] } } });
  assert.equal(draftCleared, false, "HTTP 尚未受理返回前草稿保留");
  assert.equal(fx.receipt.getState().owners.main.activities.sending, true, "HTTP 在途 sending 阶段严禁被早到 turn/started 提前释放");
  assert.equal(
    resolveComposerPrimaryAction({
      backend: "antigravity",
      sending: fx.receipt.getState().owners.main.activities.sending,
      active: true,
      hasSendableInput: !draftCleared,
    }),
    "sending",
    "草稿未清期间主按钮必须维持 sending，不得退回未发送 send 上箭头",
  );

  // 2) HTTP /api/action/send 确认受理返回：同步清空草稿，且因会话已在执行态同步到位立即释放，一步切为 stop
  resolveSend({ state: "completed", result: { ok: true, threadId: agyId, turnId: "agy-t1", deliveryState: "accepted" } });
  await sendPromise;
  assert.equal(draftCleared, true);
  assert.equal(fx.receipt.getState().owners.main.activities.sending, false, "受理清稿后已满足同步条件须立即释放，不压住停止按钮");
  assert.equal(
    resolveComposerPrimaryAction({
      backend: "antigravity",
      sending: fx.receipt.getState().owners.main.activities.sending,
      active: true,
      hasSendableInput: !draftCleared,
    }),
    "stop",
    "受理清稿后按钮一步从 sending 切到 stop，零未发送中间帧",
  );

  // 3) 若 HTTP 先返回（视图尚处于 idle 进入 syncing），随后收到思考流则立即提前释放 syncing
  resolveSend = null;
  resolveReload = null;
  bridge.receive({ method: "turn/completed", params: { threadId: agyId, turn: { id: "agy-t1", status: "completed", items: [] } } });
  fx.live.getState().putLiveSnapshot(agyId, {
    thread: { id: agyId, backend: "antigravity", status: { type: "idle" } },
    turns: [],
  });
  let draftCleared2 = false;
  const sendP2 = fx.composer.submitMessage({
    threadId: agyId,
    backend: "antigravity",
    clientUserMessageId: "c-sync-2",
    draft: { text: "第二条" },
    onAccepted: () => {
      draftCleared2 = true;
    },
  });
  for (let i = 0; i < 20 && !resolveSend; i += 1) await new Promise(r => setTimeout(r, 2));
  resolveSend({ state: "completed", result: { ok: true, threadId: agyId, turnId: "agy-t2", deliveryState: "accepted" } });
  for (let i = 0; i < 20 && !resolveReload; i += 1) await new Promise(r => setTimeout(r, 2));
  assert.equal(draftCleared2, true);
  assert.equal(fx.receipt.getState().owners.main.activities.sendingPhase, "syncing");
  bridge.receive({ method: "turn/started", params: { threadId: agyId, turn: { id: "agy-t2", status: "inProgress", items: [] } } });
  bridge.receive({ method: "item/started", params: { threadId: agyId, turnId: "agy-t2", item: { id: "r2", type: "reasoning", summary: ["思考中"] } } });
  assert.equal(fx.receipt.getState().owners.main.activities.sending, false, "syncing 阶段收到思考条目立即释放，不阻塞停止按钮");
  resolveReload();
  await sendP2;

  assert.equal(typeof fx.composer.migrateSendSyncThread, "function", "composerController 必须支持新建会话活动归属迁移");
  fx.composer.dispose();
});

test("发送状态机边界：执行中流式并发排队/引导不掉发送态，新建跨异步清理零空窗，202 慢回执保活/双路清稿/异常释放与主侧边多订阅隔离", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { resolveComposerPrimaryAction } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModelHelpers.ts");
  const { buildReceiptTargetKey, sideReceiptOwnerKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  // 1) 执行中会话持续推送流式 item/updated 期间提交排队消息：在途保持 sending，受理清稿后一步回 stop
  let resolveInFlightSend;
  const tidActive = "agy-running-1";
  const keyActive = buildReceiptTargetKey({ threadId: tidActive });
  const fxStream = createPendingSend02Fixture(async path => {
    if (path === "/api/action/send") {
      return await new Promise(r => {
        resolveInFlightSend = r;
      });
    }
    return { ok: true };
  });
  fxStream.sessionStore.getState().syncFromCoreState({ selectedThreadId: tidActive, connected: true, deviceId: "dev-b1" });
  fxStream.live.getState().putLiveSnapshot(tidActive, {
    thread: { id: tidActive, backend: "antigravity", status: { type: "active" } },
    turns: [{ id: "t-run", status: "inProgress", items: [{ id: "m1", type: "agentMessage", text: "输出中" }] }],
  });
  const streamBridge = createWorkspaceEventsBridge({
    sessionStore: fxStream.sessionStore,
    sidebarStore: fxStream.sb,
    threadLiveStore: fxStream.live,
    receiptStore: fxStream.receipt,
    onLiveTurnActivity: id => fxStream.composer.tryReleaseSendSync(id),
    onPendingMatchedByStream: info => fxStream.composer.handleStreamMatchedPending(info),
  });
  let queuedDraftCleared = false;
  const qPromise = fxStream.composer.submitMessage({
    threadId: tidActive,
    backend: "antigravity",
    clientUserMessageId: "c-q-stream",
    draft: { text: "执行中追加" },
    onAccepted: () => {
      queuedDraftCleared = true;
    },
  });
  for (let i = 0; i < 20 && !resolveInFlightSend; i += 1) await new Promise(r => setTimeout(r, 2));
  streamBridge.receive({
    method: "item/updated",
    params: { threadId: tidActive, turnId: "t-run", item: { id: "m1", type: "agentMessage", text: "输出中更多内容" } },
  });
  assert.equal(fxStream.receipt.getState().getActivityForTarget("main", keyActive).sending, true, "流式 chunk 不得提前释放排队提交的 sending");
  resolveInFlightSend({ state: "completed", result: { ok: true, threadId: tidActive, queued: true, messageId: "q-msg-1" } });
  await qPromise;
  assert.equal(queuedDraftCleared, true);
  assert.equal(
    resolveComposerPrimaryAction({
      backend: "antigravity",
      sending: fxStream.receipt.getState().getActivityForTarget("main", keyActive).sending,
      active: true,
      hasSendableInput: !queuedDraftCleared,
    }),
    "stop",
  );
  fxStream.composer.dispose();

  // 2) 新建会话跨异步草稿持久化清理（cleanupSubmittedDraftAndSessionRecoveries 挂起）期间：新会话已持锁、原新建页已释放（零空窗）
  let resolveDraftRemove;
  const baseMem = new Map();
  const gaplessStores = createLiveStore02Fixture();
  const gaplessComposer = composerCtrlMod.createComposerController({
    transport: {
      requestJson: async () => ({ state: "completed", result: { ok: true, threadId: "agy-created-gapless", turnId: "turn-new", deliveryState: "accepted" } }),
      getAuthScope: () => "scope-gapless",
      getAuthEpoch: () => gaplessStores.receipt.getState().authEpoch,
      randomId: () => `gap-${Math.random()}`,
      isReadOnly: () => false,
    },
    receiptStore: gaplessStores.receipt,
    threadLiveStore: gaplessStores.live,
    sessionStore: gaplessStores.sessionStore,
    draftBacking: {
      get: k => baseMem.get(k) ?? null,
      set: (k, v) => baseMem.set(k, v),
      remove: () =>
        new Promise(r => {
          resolveDraftRemove = r;
        }),
    },
    recoveryStore: null,
  });
  await gaplessComposer.saveDraft(null, { text: "新建无空窗", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [], goalMode: false });
  const newKey = buildReceiptTargetKey({ creating: true, backend: "antigravity", instanceId: "antigravity:local", projectId: "p-new" });
  const createdTid = "agy-created-gapless";
  const createdKey = buildReceiptTargetKey({ threadId: createdTid });
  let resolveCreatedLoad;
  const gaplessP = gaplessComposer.submitMessage({
    creating: true,
    projectId: "p-new",
    backend: "antigravity",
    instanceId: "antigravity:local",
    draft: { text: "新建无空窗" },
    onAccepted: () => {
      gaplessStores.sessionStore.getState().syncFromCoreState({ selectedThreadId: createdTid, connected: true, deviceId: "dev-b2" });
      return new Promise(r => {
        resolveCreatedLoad = r;
      });
    },
  });
  for (let i = 0; i < 20 && !resolveDraftRemove; i += 1) await new Promise(r => setTimeout(r, 2));
  assert.equal(gaplessStores.receipt.getState().getActivityForTarget("main", newKey).sending, false, "切视图瞬间原新建页令牌已释放");
  assert.equal(gaplessStores.receipt.getState().getActivityForTarget("main", createdKey).sending, true, "跨异步磁盘清理期间新会话目标必须已持 sending 锁");
  resolveDraftRemove();
  for (let i = 0; i < 20 && !resolveCreatedLoad; i += 1) await new Promise(r => setTimeout(r, 2));
  resolveCreatedLoad();
  await gaplessP;
  assert.equal(gaplessStores.receipt.getState().getActivityForTarget("main", createdKey).sending, false);
  gaplessComposer.dispose();

  // 3) 202 pending 慢回执（主会话与侧边会话）：保活 -> 遇 turn/started 不掉回未发送 -> 轮询/实时流双路先清稿再释放 -> 转 unknown 立即防死锁释放
  let nextPollResponse = { state: "completed", result: { ok: true, threadId: "agy-slow-t1", turnId: "t-s1", deliveryState: "accepted" } };
  const fxSlow = createPendingSend02Fixture(async path => {
    if (path === "/api/action/send") return { state: "pending", result: { ok: true } };
    if (path.startsWith("/api/receipts/")) return nextPollResponse;
    return { ok: true };
  });
  const slowTid = "agy-slow-t1";
  const slowKey = buildReceiptTargetKey({ threadId: slowTid });
  const sideOwner = sideReceiptOwnerKey(slowTid);
  fxSlow.sessionStore.getState().syncFromCoreState({ selectedThreadId: slowTid, connected: true, deviceId: "dev-slow" });
  fxSlow.live.getState().putLiveSnapshot(slowTid, { thread: { id: slowTid, backend: "antigravity", status: { type: "idle" } }, turns: [] });

  const clearedOwners = [];
  const unsubMain = fxSlow.composer.subscribeSubmittedDraftClear(p => {
    if (p.ownerKey === "main") {
      assert.equal(fxSlow.receipt.getState().getActivityForTarget("main", slowKey).sending, true, "慢回执清草稿瞬间 sending 仍须为 true");
      clearedOwners.push(`main:${p.threadId}`);
    }
  });
  const unsubSide = fxSlow.composer.subscribeSubmittedDraftClear(p => {
    if (p.ownerKey === sideOwner) {
      assert.equal(fxSlow.receipt.getState().getActivityForTarget(sideOwner, slowKey).sending, true, "侧边慢回执清草稿瞬间 sending 仍须为 true");
      clearedOwners.push(`${sideOwner}:${p.threadId}`);
    }
  });
  const slowBridge = createWorkspaceEventsBridge({
    sessionStore: fxSlow.sessionStore,
    sidebarStore: fxSlow.sb,
    threadLiveStore: fxSlow.live,
    receiptStore: fxSlow.receipt,
    onLiveTurnActivity: id => fxSlow.composer.tryReleaseSendSync(id),
    onPendingMatchedByStream: info => fxSlow.composer.handleStreamMatchedPending(info),
  });

  // 3a) 主会话 202 pending 后收到 turn/started 进入 active -> 仍保持 sending，pollPendingReceipt 结案先清稿再释放
  const pOut1 = await fxSlow.composer.submitMessage({ threadId: slowTid, backend: "antigravity", clientUserMessageId: "cm-slow-1", draft: { text: "慢发1" } });
  assert.equal(pOut1.status, "pending");
  slowBridge.receive({ method: "turn/started", params: { threadId: slowTid, turn: { id: "t-s1", status: "inProgress", items: [] } } });
  assert.equal(fxSlow.receipt.getState().getActivityForTarget("main", slowKey).sending, true, "202 pending 等待期收到 turn/started 仍须保活 sending");
  await fxSlow.composer.pollPendingReceipt("main", pOut1.receiptId);
  assert.deepEqual(clearedOwners, [`main:${slowTid}`]);
  assert.equal(fxSlow.receipt.getState().getActivityForTarget("main", slowKey).sending, false);

  // 3b) 侧边会话 202 pending 后实时流先推来匹配 clientId 的 userMessage -> 走 onPendingMatchedByStream 先清侧边草稿再释放
  const pOutSide = await fxSlow.composer.submitMessage({
    ownerKey: sideOwner,
    isSidePanel: true,
    threadId: slowTid,
    backend: "antigravity",
    clientUserMessageId: "cm-side-stream",
    draft: { text: "侧边慢发" },
  });
  assert.equal(pOutSide.status, "pending");
  assert.equal(fxSlow.receipt.getState().getActivityForTarget(sideOwner, slowKey).sending, true, "侧边 202 pending 期间须保活 sending");
  slowBridge.receive({
    method: "item/started",
    params: { threadId: slowTid, turnId: "t-s1", item: { id: "u-side", type: "userMessage", clientId: "cm-side-stream" } },
  });
  assert.deepEqual(clearedOwners, [`main:${slowTid}`, `${sideOwner}:${slowTid}`], "实时流命中侧边慢回执须触发侧边清草稿且不污染主会话");
  assert.equal(fxSlow.receipt.getState().getActivityForTarget(sideOwner, slowKey).sending, false, "实时流结案清稿后须立即释放侧边 sending");

  // 3c) 202 pending 轮询转为 unknown -> 订阅守卫立即自动释放 sending（交由顶部待确认横幅锁定，绝不死锁转圈）
  nextPollResponse = { state: "unknown", result: { message: "暂未确认" } };
  const pOutUnknown = await fxSlow.composer.submitMessage({
    threadId: slowTid,
    backend: "codex",
    clientUserMessageId: "cm-slow-unk",
    draft: { text: "转未知" },
  });
  assert.equal(fxSlow.receipt.getState().getActivityForTarget("main", slowKey).sending, true);
  const unkPolled = await fxSlow.composer.pollPendingReceipt("main", pOutUnknown.receiptId);
  assert.equal(unkPolled.state, "unknown");
  assert.equal(fxSlow.receipt.getState().getActivityForTarget("main", slowKey).sending, false, "转入 unknown 后必须立即释放活动锁防死锁");

  unsubMain();
  unsubSide();
  fxSlow.composer.dispose();
});

test("发送状态机时序：点击立即置位 sending，落盘失败干净释放，受理后先清草稿再保持 syncing 至同步满足，新建会话令牌原子迁移", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { resolveComposerPrimaryAction } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModelHelpers.ts");
  const { buildReceiptTargetKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  // 1) recoveryStore.put 挂起期间，sending 与 pending 必须已经同步置位；大附件落盘失败时干净释放不泄漏
  let resolvePut;
  let rejectPut;
  const mockRecovery = {
    activate: async () => {},
    put: async () =>
      await new Promise((resolve, reject) => {
        resolvePut = resolve;
        rejectPut = reject;
      }),
    remove: async () => {},
  };
  let resolveReload;
  const fx = createPendingSend02Fixture(
    async reqPath => {
      if (reqPath === "/api/action/send")
        return { state: "completed", result: { ok: true, threadId: "t-timing-1", turnId: "turn-1", deliveryState: "accepted" } };
      if (reqPath === "/api/action/create")
        return { state: "completed", result: { ok: true, threadId: "t-created-1", turnId: "turn-c1", deliveryState: "accepted" } };
      return { ok: true };
    },
    { recoveryStore: mockRecovery },
  );
  fx.composer.setRuntimeHooks({
    onReloadThread: () =>
      new Promise(resolve => {
        resolveReload = resolve;
      }),
  });
  const tid = "t-timing-1";
  const targetKey = buildReceiptTargetKey({ threadId: tid });
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: tid, connected: true, deviceId: "dev-timing" });
  fx.live.getState().putLiveSnapshot(tid, { thread: { id: tid, backend: "codex", status: { type: "idle" } }, turns: [] });

  let draftCleared = false;
  let sendingWhenAccepted = null;
  let pendingWhenAccepted = null;
  const sendP = fx.composer.submitMessage({
    threadId: tid,
    backend: "codex",
    clientUserMessageId: "c-timing-1",
    draft: { text: "测试发送衔接" },
    onAccepted: () => {
      sendingWhenAccepted = fx.receipt.getState().getActivityForTarget("main", targetKey).sending;
      pendingWhenAccepted = fx.receipt.getState().getPendingForTarget("main", targetKey);
      draftCleared = true;
    },
  });
  await Promise.resolve();
  assert.equal(fx.receipt.getState().getActivityForTarget("main", targetKey).sending, true, "recoveryStore.put 挂起期间 sending 须已为 true");
  assert.equal(fx.receipt.getState().getPendingForTarget("main", targetKey)?.state, "sending", "recoveryStore.put 挂起期间 pending 须已为 sending");
  resolvePut();

  // 等待进入 syncing（reloadThread 挂起）
  for (let i = 0; i < 20 && !resolveReload; i += 1) await new Promise(r => setTimeout(r, 2));
  assert.equal(sendingWhenAccepted, true, "onAccepted 清草稿时 sending 仍须保持为 true");
  assert.equal(pendingWhenAccepted, null, "onAccepted 调用前 pending 已结案清理");
  assert.equal(draftCleared, true, "释放 sending 之前须已执行 onAccepted 清草稿");
  const syncingAct = fx.receipt.getState().getActivityForTarget("main", targetKey);
  assert.equal(syncingAct.sending, true, "视图尚未同步到位时须继续保持 sending");
  assert.equal(syncingAct.sendingPhase, "syncing", "视图尚未同步到位时 sendingPhase 须切为 syncing");
  assert.equal(
    resolveComposerPrimaryAction({ backend: "codex", sending: syncingAct.sending, active: false, hasSendableInput: !draftCleared }),
    "sending",
    "syncing 期间主按钮不得回闪为未发送 send",
  );

  const bridge = createWorkspaceEventsBridge({
    sessionStore: fx.sessionStore,
    sidebarStore: fx.sb,
    threadLiveStore: fx.live,
    receiptStore: fx.receipt,
    onLiveTurnActivity: id => fx.composer.tryReleaseSendSync(id),
  });
  bridge.receive({ method: "turn/started", params: { threadId: tid, turn: { id: "turn-1", status: "inProgress", items: [] } } });
  const afterSyncAct = fx.receipt.getState().getActivityForTarget("main", targetKey);
  assert.equal(afterSyncAct.sending, false, "收到 turn/started 后 tryReleaseSendSync 须立即释放 syncing");
  assert.equal(
    resolveComposerPrimaryAction({ backend: "codex", sending: afterSyncAct.sending, active: true, hasSendableInput: !draftCleared }),
    "stop",
    "草稿已清且已进入执行态，按钮须直接从 sending 切到 stop，零中间 send 帧",
  );
  resolveReload();
  await sendP;

  // 2) 大载荷落盘失败 -> 干净释放 pending 与 sending（不泄漏卡死）
  const largeDraft = { text: "大".repeat(140_000) };
  const failP = fx.composer.submitMessage({
    threadId: tid,
    backend: "codex",
    clientUserMessageId: "c-timing-fail",
    draft: largeDraft,
  });
  await Promise.resolve();
  assert.equal(fx.receipt.getState().getActivityForTarget("main", targetKey).sending, true);
  rejectPut(Object.assign(new Error("idb failed"), { name: "QuotaExceededError" }));
  await assert.rejects(
    () => failP,
    err => err?.notSubmitted === true,
  );
  assert.equal(fx.receipt.getState().getActivityForTarget("main", targetKey).sending, false, "落盘失败后必须释放 sending");
  assert.equal(fx.receipt.getState().getPendingForTarget("main", targetKey), null, "落盘失败后必须清理预置 pending");

  // 3) 排队（queued）受理：释放前先清草稿，但不进入 syncing 等待 reloadThread
  let queueAcceptedSending = null;
  let queuedReloadCalls = 0;
  const fxQueue = createPendingSend02Fixture(async () => ({
    state: "completed",
    result: { ok: true, threadId: tid, queued: true, messageId: "q-1" },
  }));
  fxQueue.composer.setRuntimeHooks({
    onReloadThread: async () => {
      queuedReloadCalls += 1;
    },
  });
  fxQueue.live.getState().putLiveSnapshot(tid, { thread: { id: tid, backend: "codex", status: { type: "active" } }, turns: [] });
  await fxQueue.composer.submitMessage({
    threadId: tid,
    backend: "codex",
    draft: { text: "排队消息" },
    onAccepted: info => {
      assert.equal(info.isQueued, true);
      queueAcceptedSending = fxQueue.receipt.getState().getActivityForTarget("main", targetKey).sending;
    },
  });
  assert.equal(queueAcceptedSending, true, "排队受理时 onAccepted 清草稿阶段 sending 仍须为 true");
  assert.equal(queuedReloadCalls, 0, "排队受理不应进入 syncing 阻塞等待 onReloadThread");
  assert.equal(fxQueue.receipt.getState().getActivityForTarget("main", targetKey).sending, false);

  // 4) 新建会话 create：活动令牌原子迁移至新 threadId（旧新建目标立清不泄漏，新目标保持 syncing 直至切入加载完成）
  let resolveSelect;
  const newTargetKey = buildReceiptTargetKey({ creating: true, backend: "codex", instanceId: "codex:local", projectId: "proj-1" });
  const createdTargetKey = buildReceiptTargetKey({ threadId: "t-created-1" });
  const fxCreate = createPendingSend02Fixture(async () => ({
    state: "completed",
    result: { ok: true, threadId: "t-created-1", turnId: "turn-c1", deliveryState: "accepted" },
  }));
  const createP = fxCreate.composer.submitMessage({
    creating: true,
    projectId: "proj-1",
    backend: "codex",
    instanceId: "codex:local",
    draft: { text: "新建第一条" },
    onAccepted: () => {
      fxCreate.sessionStore.getState().syncFromCoreState({ selectedThreadId: "t-created-1", connected: true, deviceId: "dev-timing" });
      return new Promise(resolve => {
        resolveSelect = resolve;
      });
    },
  });
  for (let i = 0; i < 20 && !resolveSelect; i += 1) await new Promise(r => setTimeout(r, 2));
  assert.equal(fxCreate.receipt.getState().getActivityForTarget("main", newTargetKey).sending, false, "新建令牌须从原新建目标迁走，避免残留拦截（UI-026）");
  const migratedAct = fxCreate.receipt.getState().getActivityForTarget("main", createdTargetKey);
  assert.equal(migratedAct.sending, true, "新建令牌须原子迁移至新 threadId 目标");
  assert.equal(migratedAct.sendingPhase, "syncing", "新会话切入加载期间须保持 syncing");
  resolveSelect();
  await createP;
  assert.equal(fxCreate.receipt.getState().getActivityForTarget("main", createdTargetKey).sending, false, "切入加载完成后新目标须释放 syncing");

  fx.composer.dispose();
  fxQueue.composer.dispose();
  fxCreate.composer.dispose();
});

test("LP-0296：threadLiveStore 会话租约保护与零租约 LRU 回收，conversationController.dispatchLifecycle 真实执行 6 类副作用（搬自 conversation-pane.test.mjs:1632）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");

  const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
  assert.equal(typeof liveStore.getState().acquireSessionLease, "function", "threadLiveStore 必须提供 acquireSessionLease");
  assert.equal(typeof liveStore.getState().releaseSessionLease, "function", "threadLiveStore 必须提供 releaseSessionLease");
  liveStore.getState().putLiveSnapshot("t-leased", { thread: { id: "t-leased", status: { type: "idle" } }, turns: [] });
  liveStore.getState().putLiveSnapshot("t-free-1", { thread: { id: "t-free-1", status: { type: "idle" } }, turns: [] });
  liveStore.getState().putLiveSnapshot("t-free-2", { thread: { id: "t-free-2", status: { type: "idle" } }, turns: [] });

  liveStore.getState().acquireSessionLease("t-leased", "main-pane");
  liveStore.getState().acquireSessionLease("t-leased", "side-pane");
  assert.equal(liveStore.getState().getSessionLeaseCount("t-leased"), 2);
  const evictedWhileLeased = liveStore.getState().evictStaleThreads(1, ["t-free-1"]);
  assert.equal(evictedWhileLeased.includes("t-leased"), false, "持有活跃租约的线程绝不得被 LRU 淘汰");
  assert.ok(liveStore.getState().byThreadId["t-leased"]);

  liveStore.getState().releaseSessionLease("t-leased", "main-pane", { maxCached: 1 });
  assert.equal(liveStore.getState().getSessionLeaseCount("t-leased"), 1);
  assert.ok(liveStore.getState().byThreadId["t-leased"], "仍余 1 份租约时继续受保护");

  liveStore.getState().releaseSessionLease("t-leased", "side-pane", { maxCached: 1 });
  assert.equal(liveStore.getState().getSessionLeaseCount("t-leased"), 0);
  assert.equal(liveStore.getState().byThreadId["t-leased"], undefined, "所有租约归零后应驱动零租约 LRU 回收");

  const calls = [];
  const tid = "b5-side-thread-1";
  liveStore.getState().putLiveSnapshot(tid, {
    thread: { id: tid, ephemeral: true, status: { type: "active" }, hasUnreadTurn: true, requests: [{ id: "r1" }] },
    turns: [{ id: "t1", status: "completed", items: [] }],
    olderCursor: "cur-1",
  });
  const ctrl = createConversationController({
    transport: { requestJson: async () => ({}), randomId: () => "r" },
    sessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    paneKind: "side",
    initialThreadId: tid,
    lifecycleHooks: {
      onReleasePresence: () => calls.push("releasePresence"),
      onUpdateComposer: () => calls.push("updateComposer"),
      onRenderMessages: () => calls.push("renderMessages"),
      onSyncTabState: () => calls.push("syncTabState"),
    },
  });
  assert.equal(typeof ctrl.dispatchLifecycle, "function", "conversationController 必须实现 dispatchLifecycle");

  const missingRes = ctrl.dispatchLifecycle({ type: "THREAD_MISSING", message: "not found" }, { threadId: tid });
  assert.ok(missingRes.effects.includes("clearTranscript") && missingRes.effects.includes("removeLiveStore"));
  assert.equal(liveStore.getState().byThreadId[tid], undefined, "removeLiveStore 必须移除失效 liveStore");
  assert.ok(calls.includes("releasePresence"));
  assert.ok(calls.includes("updateComposer") && calls.includes("renderMessages") && calls.includes("syncTabState"));
  assert.deepEqual(ctrl.getLastExecutedEffects(), missingRes.effects);

  calls.length = 0;
  liveStore.getState().putLiveSnapshot(tid, { thread: { id: tid, ephemeral: false, status: { type: "idle" } }, turns: [] });
  const persistRes = ctrl.dispatchLifecycle(
    { type: "SIDE_IDLE_RELEASED", mode: "side", threadEphemeral: false, paramEphemeral: false },
    { threadId: tid, ephemeral: false },
  );
  assert.ok(persistRes.effects.includes("markThreadNotLoaded"));
  assert.deepEqual(liveStore.getState().byThreadId[tid]?.thread?.status, { type: "notLoaded" });
  assert.equal(liveStore.getState().byThreadId[tid]?.thread?.sideThreadExpired, undefined, "持久侧边绝不得被标记过期");

  calls.length = 0;
  liveStore.getState().putLiveSnapshot(tid, { thread: { id: tid, ephemeral: true, status: { type: "active" }, hasUnreadTurn: true }, turns: [] });
  const expRes = ctrl.dispatchLifecycle({ type: "SIDE_EXPIRED", mode: "side", threadEphemeral: true }, { threadId: tid, ephemeral: true });
  assert.ok(expRes.effects.includes("markThreadExpired"));
  assert.equal(liveStore.getState().byThreadId[tid]?.thread?.sideThreadExpired, true);
  assert.equal(liveStore.getState().byThreadId[tid]?.thread?.hasUnreadTurn, false);
  assert.ok(calls.includes("releasePresence"));
  ctrl.dispose();
});

test("LP-0354：会话选择重连退避读离线缓存并合并 view:last，上翻旧轮次不误计 addedTurns 引发指纹假失配，transcriptEvents=undefined 不清空已恢复事件，指纹失配先中止在途 loadOlderHistory（搬自 13-context-menu-live-store.case.mjs:5068）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { transcriptCache } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/stores.ts");

  const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
  sessionStore.getState().syncFromCoreState({ connected: false, deviceId: "device-a", authScope: "device-a" });

  const cacheCalls = [];
  const historyCalls = [];
  let streamState = { connected: false, readyState: 0, inErrorBackoff: true };
  let nextThreadHandler = null;
  let olderAborted = false;
  let releaseOlder = null;

  const ctrl = createConversationController({
    transport: {
      requestJson: async (path, body, reqOpts) => {
        if (path === "/api/read/thread") return await nextThreadHandler(body.threadId);
        if (path === "/api/read/history") {
          historyCalls.push(body);
          if (body?.cursor) {
            return await new Promise((resolve, reject) => {
              const onAbort = () => {
                olderAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (reqOpts?.signal?.aborted) return onAbort();
              reqOpts?.signal?.addEventListener?.("abort", onAbort, { once: true });
              releaseOlder = () => resolve({ data: [], nextCursor: null });
            });
          }
          return { data: [], nextCursor: null };
        }
        return { ok: true };
      },
      randomId: () => "r-354",
      getAuthScope: () => "device-a",
    },
    sessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    getStreamState: () => streamState,
    readCache: {
      get: async (_owner, kind, id) => {
        cacheCalls.push([kind, id]);
        if (kind === "transcript") {
          return {
            turns: [{ id: "t-off", status: "completed", items: [] }],
            transcriptEvents: [{ turnId: "t-off", item: { id: "ev-off", type: "contextCompaction", completed: true } }],
            sessionPlan: [{ step: "should-be-filtered-for-non-claude" }],
            olderCursor: null,
            followMessages: true,
            scrollTop: 0,
          };
        }
        if (kind === "view" && id === "last") {
          return { threadId: "backoff-offline", followMessages: false, scrollTop: 420, anchor: null };
        }
        return null;
      },
      put: async () => {},
      remove: async () => {},
    },
  });

  await ctrl.selectAndLoadThread("backoff-offline");
  assert.equal(
    cacheCalls.some(([k, id]) => k === "transcript" && id === "backoff-offline"),
    true,
    "错误退避期必须允许离线回退读取 transcript",
  );
  assert.equal(
    cacheCalls.some(([k, id]) => k === "view" && id === "last"),
    true,
    "离线回退必须同时读取 view:last 合并阅读位置",
  );
  assert.equal(transcriptCache.get("device-a", "backoff-offline")?.scrollTop, 420, "必须合并 view:last 的 scrollTop=420 到展示缓存");
  assert.equal(liveStore.getState().byThreadId["backoff-offline"]?.sessionPlan, null, "非 Claude 离线缓存必须隔离过滤 sessionPlan");

  streamState = { connected: true, readyState: 1, inErrorBackoff: false };
  sessionStore.getState().syncFromCoreState({ connected: true });
  historyCalls.length = 0;
  liveStore.getState().putLiveSnapshot("agy-scroll-test", {
    thread: { id: "agy-scroll-test", backend: "antigravity", title: "AGY", status: { type: "idle" } },
    turns: [{ id: "t-2", status: "completed", items: [{ id: "m-2", type: "agentMessage", status: "completed", text: "hi" }] }],
    transcriptEvents: [{ turnId: "t-2", item: { id: "ev-1", type: "contextCompaction", completed: true } }],
    olderCursor: "1",
    totalTurns: 2,
    syncState: "live",
  });
  nextThreadHandler = async id => {
    const cur = liveStore.getState().byThreadId[id];
    liveStore.getState().ingestTurnsPatch(id, {
      mode: "replace",
      turns: [{ id: "t-1", status: "completed", items: [] }, ...cur.turns],
      totalTurns: 2,
    });
    return {
      thread: {
        id,
        title: "AGY",
        status: { type: "idle" },
        historyFingerprint: {
          turnCount: 2,
          latestTurnId: "t-2",
          latestTurnStatus: "completed",
          latestItemCount: 1,
          incompleteItemCount: 0,
          checkpointCount: 0,
          truncatable: false,
          latestItemId: "m-2",
          latestItemStatus: "completed",
          latestItemContentLen: 2,
        },
      },
    };
  };
  await ctrl.selectAndLoadThread("agy-scroll-test");
  assert.equal(historyCalls.length, 0, "上翻插入前置旧轮次不得被误计入 addedTurns 引发指纹假失配");
  assert.equal(liveStore.getState().byThreadId["agy-scroll-test"]?.transcriptEvents?.length, 1, "thread.transcriptEvents 为 undefined 时绝不得清空已恢复事件");

  historyCalls.length = 0;
  olderAborted = false;
  nextThreadHandler = async id => {
    void ctrl.loadOlderHistory(id).catch(() => {});
    await new Promise(r => setTimeout(r, 5));
    return {
      thread: {
        id,
        title: "AGY",
        status: { type: "idle" },
        historyFingerprint: {
          turnCount: 3,
          latestTurnId: "t-3",
          latestTurnStatus: "completed",
          latestItemCount: 1,
          incompleteItemCount: 0,
          checkpointCount: 0,
          truncatable: false,
          latestItemId: "m-3",
          latestItemStatus: "completed",
          latestItemContentLen: 5,
        },
      },
    };
  };
  await ctrl.selectAndLoadThread("agy-scroll-test");
  assert.equal(olderAborted, true, "指纹失配补拉最新历史前必须先 abort 在途 loadOlderHistory");
  assert.ok(
    historyCalls.some(b => !b.cursor),
    "指纹失配后必须补拉最新一页历史",
  );
  releaseOlder?.();
  ctrl.dispose();
});

/* ============================================================================
 * LPK-runtime-events-03：LP-0054 / LP-0098 / LP-0108 / LP-0597 / LP-0670 逻辑对齐回归
 * ========================================================================== */

// 来源旧用例：scripts/conversation-pane-parity-lifecycle.test.mjs:21,905,1131（[Suite 5]/[M4-10A]/[M4-10B]）
test("LP-0054：跨 queueEpoch 迟到快照（事件与发送回执）保持排队区不变并各触发一次权威队列重读，且不覆写侧栏与无关实时事件不回退", async () => {
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().reset();

  const threadId = "codex-lp0054";
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  sessionStore.getState().syncFromCoreState({
    authenticated: true,
    connected: true,
    deviceId: "dev-1",
    selectedThreadId: threadId,
    sidebar: { threads: [{ id: threadId, title: "队列测试", hasActiveQueue: true }], pinned: [], projects: [] },
  });
  liveStore.getState().ingestThreadMeta(threadId, {
    id: threadId,
    backend: "codex",
    status: { type: "active" },
    permissions: { approvalPolicy: "never", sandbox: "workspace-write" },
    permissionRevision: 5,
    goal: { status: "active", title: "目标 A" },
    goalRevision: 3,
  });
  // 建立权威队列基线（ep-live / rev=5）
  liveStore.getState().ingestQueueSnapshot(threadId, {
    queuedMessages: [{ id: "q-keep", text: "保持排队", submission: { status: "queued" } }],
    queuedEdits: [],
    queueEpoch: "ep-live",
    queueRevision: 5,
    authoritative: true,
  });

  // 1) 事件路径：跨 epoch 迟到非权威 thread/queue/changed 不覆写队列与侧栏，并触发一次权威 onReloadQueue
  const bridgeReloads = [];
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    streamPacerStore: createStreamPacerExternalStore(),
    onReloadQueue: tid => bridgeReloads.push(tid),
  });
  bridge.receive({
    method: "thread/queue/changed",
    params: {
      threadId,
      queueEpoch: "ep-stale-ev",
      queueRevision: 99,
      queuedMessages: [],
      queuedEdits: [],
    },
  });
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId]?.queue.messages.map(m => m.id),
    ["q-keep"],
    "跨 epoch 迟到事件不得覆写当前排队区",
  );
  assert.equal(liveStore.getState().byThreadId[threadId]?.queue.needsReload, true, "跨 epoch 迟到事件须标记 needsReload");
  assert.equal(bridgeReloads.length, 1, "跨 epoch 迟到 thread/queue/changed 必须触发一次权威队列重读");
  assert.equal(bridgeReloads[0], threadId);
  const sidebarEntry = sessionStore.getState().sidebar?.threads?.find(t => t.id === threadId);
  assert.equal(sidebarEntry?.hasActiveQueue, true, "被拒绝的跨 epoch 空队列快照不得清空侧栏 hasActiveQueue");

  // 2) 同 epoch 较低修订号忽略且不触发重读
  bridge.receive({
    method: "thread/queue/changed",
    params: {
      threadId,
      queueEpoch: "ep-live",
      queueRevision: 4,
      queuedMessages: [{ id: "q-old-rev", text: "旧修订" }],
      queuedEdits: [],
    },
  });
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId]?.queue.messages.map(m => m.id),
    ["q-keep"],
    "同 epoch 低修订号快照必须忽略",
  );
  assert.equal(bridgeReloads.length, 1, "低修订号 ignore 不得额外触发重读");

  // 3) 发送回执路径：composerController.submitMessage 收到跨 epoch 迟到队列快照时保持排队区不变并触发一次权威 reloadQueue
  const rcptReloads = [];
  const composer = createComposerController({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      getDeviceId: () => "dev-1",
      getAuthScope: () => "scope-1",
      getRequestSignal: () => new AbortController().signal,
      requestJson: async () => ({
        state: "completed",
        result: {
          ok: true,
          threadId,
          messageId: "m-sent",
          queueEpoch: "ep-stale-rcpt",
          queueRevision: 88,
          queuedMessages: [{ id: "q-stale-rcpt", text: "回执迟到错epoch" }],
          queuedEdits: [],
        },
      }),
    },
    queueHooks: {
      reloadQueue: async tid => {
        rcptReloads.push(tid);
      },
    },
  });
  await composer.submitMessage({
    threadId,
    creating: false,
    backend: "codex",
    draft: { text: "新发送", sendMode: "queue", queueOnly: true },
  });
  assert.deepEqual(
    liveStore.getState().byThreadId[threadId]?.queue.messages.map(m => m.id),
    ["q-keep"],
    "跨 epoch 迟到发送回执不得覆写排队区",
  );
  assert.equal(rcptReloads.length, 1, "跨 epoch 迟到发送回执必须触发一次权威 reloadQueue");
  assert.equal(rcptReloads[0], threadId);

  // 4) [M4-10B] 无关实时事件（tokenUsage）与旧线程快照不回退最新权限/目标/队列；remote/threadReverted 清理运行态与 pending
  bridge.receive({ method: "thread/tokenUsage/updated", params: { threadId, tokenUsage: { inputTokens: 100 } } });
  assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.permissions?.approvalPolicy, "never");
  assert.equal(liveStore.getState().byThreadId[threadId]?.thread?.goal?.title, "目标 A");
  receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
    clientMessageId: "c-rev",
    receiptId: "r-rev",
    threadId,
    action: "send",
    state: "unknown",
  });
  bridge.receive({ method: "remote/threadReverted", params: { threadId } });
  assert.equal(liveStore.getState().byThreadId[threadId], undefined, "remote/threadReverted 必须清除运行态切片");
  assert.equal(targetPending(receiptStore, MAIN_RECEIPT_OWNER_KEY, threadId), null, "remote/threadReverted 必须清理 pending");

  // 5) 生产总装接线核对
  const latestRuntimeSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(latestRuntimeSrc, /\bonReloadQueue\s*:/, "useWorkspaceRuntime.ts 必须向 eventsBridge 接入 onReloadQueue");
});

// 来源旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:3984,4346,4401,4564,4610,4641,5000,5071
test("LP-0098：Codex 任务计划防回滚、Claude 统一 item/updated 流式合流防截断回退、长历史顺序保护与 AGY 表单边界校验", async () => {
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const elicitationMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().reset();
  sessionStore.getState().syncFromCoreState({ authenticated: true, connected: true, deviceId: "dev-1" });

  // --- A. C2-0796：Codex 任务计划实时更新与历史回读防回滚 + 跨代次清除 ---
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sidebarStore = createSidebarStore();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    streamPacerStore: createStreamPacerExternalStore(),
  });
  let historyPlanResponse = {
    data: [
      {
        id: "turn",
        status: "inProgress",
        items: [],
        remotePlanEpoch: "engine",
        remotePlanRevision: 2,
        plan: [{ step: "任务", status: "pending" }],
      },
    ],
    nextCursor: null,
    totalTurns: 1,
  };
  let deferHistoryRead = null;
  const ctrl = convCtrlMod.createConversationController({
    sessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      getDeviceId: () => "dev-1",
      getAuthScope: () => "scope-1",
      getRequestSignal: () => new AbortController().signal,
      requestJson: async path => {
        if (path === "/api/read/thread") return { thread: { id: "main", backend: "codex", status: { type: "active" } } };
        if (path === "/api/read/history") {
          if (deferHistoryRead) {
            const p = deferHistoryRead();
            deferHistoryRead = null;
            return await p;
          }
          return historyPlanResponse;
        }
        return {};
      },
    },
  });
  await ctrl.selectAndLoadThread("main");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan?.[0]?.status, "pending", "新页面凭历史快照恢复任务计划");

  const receivePlan = (revision, plan, epoch = "engine") =>
    bridge.receive({
      method: "turn/plan/updated",
      params: { threadId: "main", turnId: "turn", remotePlanEpoch: epoch, remotePlanRevision: revision, plan },
    });
  receivePlan(4, [{ step: "任务", status: "inProgress" }]);
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.remotePlanRevision, 4);
  // 晚发起的历史回读返回较旧版本 rev=2：绝不能倒退 rev=4
  await ctrl.reloadThread("main");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan?.[0]?.status, "inProgress", "服务版本较旧，即使请求较晚也不能倒退");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.remotePlanRevision, 4);

  // 乱序旧事件 rev=3 不能倒退 rev=4
  receivePlan(3, [{ step: "任务", status: "pending" }]);
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan?.[0]?.status, "inProgress", "乱序旧事件不能倒退");

  // 迟到 HTTP 不能撤回原生清空（rev=5, plan=[]）
  let resolveLatePlanRead;
  deferHistoryRead = () => new Promise(resolve => (resolveLatePlanRead = resolve));
  const lateClearPromise = ctrl.reloadThread("main");
  await new Promise(r => setTimeout(r, 0));
  receivePlan(5, []);
  resolveLatePlanRead(historyPlanResponse);
  await lateClearPromise;
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan?.length, 0, "迟到 HTTP 不能撤回原生清空");

  // 同 epoch 缺失 plan 字段不改变已确认清单
  historyPlanResponse = { data: [{ id: "turn", items: [], remotePlanEpoch: "engine" }], nextCursor: null, totalTurns: 1 };
  await ctrl.reloadThread("main");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan?.length, 0, "字段缺失不改变已确认清单");

  // 新引擎 remotePlanEpoch 无 plan 时不保留旧缓存计划
  receivePlan(6, [{ step: "任务", status: "pending" }]);
  historyPlanResponse = { data: [{ id: "turn", items: [], remotePlanEpoch: "new-engine" }], nextCursor: null, totalTurns: 1 };
  await ctrl.reloadThread("main");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan, undefined, "新引擎无恢复证据时不保留旧缓存计划");

  // 升级前无代次标识缓存遇到新引擎也不冒充新引擎计划
  liveStore.getState().ingestTurnsPatch("main", {
    mode: "replace",
    turns: [{ id: "turn", status: "inProgress", items: [], plan: [{ step: "旧缓存", status: "pending" }] }],
  });
  await ctrl.reloadThread("main");
  assert.equal(liveStore.getState().byThreadId.main?.turns[0]?.plan, undefined, "升级前没有代次标识的缓存不能冒充新引擎计划");
  ctrl.dispose();

  // --- B. C2-0820：Claude 统一经 item/updated 推送正式编号正文，HTTP 完整历史合流防截断/防抹除且迟到读取不能回退正式正文 ---
  const claudeId = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const claudeLive = createThreadLiveStore();
  const claudeReceipt = createReceiptStore();
  const claudeBridge = eventsBridgeMod.createWorkspaceEventsBridge({
    sessionStore,
    threadLiveStore: claudeLive,
    receiptStore: claudeReceipt,
    sidebarStore: createSidebarStore(),
    streamPacerStore: createStreamPacerExternalStore(),
  });
  const baseTurn = {
    id: "turn",
    _nativeUserId: "native-user",
    _process: "generation",
    status: "inProgress",
    itemsComplete: true,
    itemsView: "full",
    items: [{ id: "user", type: "userMessage", text: "question" }],
  };
  const liveItem = {
    id: "msg_1-0",
    type: "agentMessage",
    text: "partial reply",
    status: "inProgress",
  };
  const officialTurn = {
    ...baseTurn,
    items: [...baseTurn.items, { id: "msg_1-0", type: "agentMessage", text: "partial **reply**", status: "completed" }],
  };
  let claudeHistoryPayload = { data: [baseTurn], nextCursor: null, totalTurns: 1 };
  let deferClaudeHistory = null;
  const claudeCtrl = convCtrlMod.createConversationController({
    sessionStore,
    threadLiveStore: claudeLive,
    receiptStore: claudeReceipt,
    transport: {
      getDeviceId: () => "dev-1",
      getAuthScope: () => "scope-1",
      getRequestSignal: () => new AbortController().signal,
      requestJson: async path => {
        if (path === "/api/read/thread") return { thread: { id: claudeId, backend: "claude", status: { type: "active" } } };
        if (path === "/api/read/history") {
          if (deferClaudeHistory) {
            const p = deferClaudeHistory();
            deferClaudeHistory = null;
            return await p;
          }
          return claudeHistoryPayload;
        }
        return {};
      },
    },
  });
  await claudeCtrl.selectAndLoadThread(claudeId);
  claudeBridge.receive({
    method: "item/updated",
    params: { threadId: claudeId, turnId: "turn", item: liveItem },
  });
  assert.equal(claudeLive.getState().byThreadId[claudeId]?.turns[0]?.items.at(-1)?.id, "msg_1-0");
  assert.equal(claudeLive.getState().byThreadId[claudeId]?.turns[0]?.items.at(-1)?.text, "partial reply");

  // 进行中 HTTP 重读返回同编号较短快照时，不得截断本地已展示的更长流式正文
  claudeHistoryPayload = { data: [{ ...baseTurn, items: [...baseTurn.items, { ...liveItem, text: "partial" }] }], nextCursor: null, totalTurns: 1 };
  await claudeCtrl.reloadThread(claudeId);
  assert.equal(claudeLive.getState().byThreadId[claudeId]?.turns[0]?.items.at(-1)?.text, "partial reply", "同编号未完成快照更短时不得截断本地流式正文");

  // 先发起 HTTP 读取期间刚收到 item/updated 推送的正式编号正文，旧快照返回不得抹掉新正文，且插在待生效引导之前
  claudeLive.getState().ingestTurnsPatch(claudeId, { mode: "replace", turns: [baseTurn] });
  let resolveInFlightStreamRead;
  deferClaudeHistory = () => new Promise(resolve => (resolveInFlightStreamRead = resolve));
  const inFlightStreamRead = claudeCtrl.reloadThread(claudeId);
  await new Promise(r => setTimeout(r, 0));
  claudeBridge.receive({
    method: "item/updated",
    params: { threadId: claudeId, turnId: "turn", item: liveItem },
  });
  resolveInFlightStreamRead({
    data: [{ ...baseTurn, items: [...baseTurn.items, { id: "steer-q", type: "userMessage", text: "steer", pendingSteering: true }] }],
    nextCursor: null,
    totalTurns: 1,
  });
  const readClaudeItems = () => claudeLive.getState().byThreadId[claudeId]?.turns[0]?.items ?? [];
  const expectOfficialItems = (expectedIds, msg, expectedText = "partial **reply**", expectedStatus = "completed") => {
    const items = readClaudeItems();
    assert.deepEqual(
      items.map(i => i.id),
      expectedIds,
      msg,
    );
    if (expectedText !== null) assert.equal(items[1]?.text, expectedText);
    if (expectedStatus !== null) assert.equal(items[1]?.status, expectedStatus);
  };
  await inFlightStreamRead;
  expectOfficialItems(["user", "msg_1-0", "steer-q"], "先发起的 HTTP 读取不能抹掉流式正文，且须排在待生效引导之前", "partial reply", null);

  // 正式落盘后 HTTP 重读返回同编号 completed 条目，原位升格且不产生重复条目
  claudeHistoryPayload = { data: [officialTurn], nextCursor: null, totalTurns: 1 };
  await claudeCtrl.reloadThread(claudeId);
  expectOfficialItems(["user", "msg_1-0"], "同编号正式正文落盘后应原位升格无重复条目");

  // 迟到 HTTP 带着旧进行中快照回来不能回退正式正文（发起 HTTP 时页面处于 baseTurn+liveItem，挂起期间实时通知推进至 officialTurn）
  claudeLive.getState().ingestTurnsPatch(claudeId, { mode: "replace", turns: [{ ...baseTurn, items: [...baseTurn.items, liveItem] }] });
  let resolveLateClaude;
  deferClaudeHistory = () => new Promise(resolve => (resolveLateClaude = resolve));
  const lateClaudeReq = claudeCtrl.reloadThread(claudeId);
  await new Promise(r => setTimeout(r, 0));
  claudeBridge.receive({
    method: "claude/history/updated",
    params: { threadId: claudeId, thread: { id: claudeId, status: { type: "active" } }, turns: [officialTurn], turnIds: ["turn"] },
  });
  resolveLateClaude({ data: [{ ...baseTurn, items: [...baseTurn.items, liveItem] }], nextCursor: null, totalTurns: 1 });
  await lateClaudeReq;
  expectOfficialItems(["user", "msg_1-0"], "迟到 HTTP 读取不能回退正式正文");

  // 先发起 HTTP 读取保护期间刚收到的 contextCompaction 小事件，但不复活已被更新权威历史移除的压缩项
  claudeLive.getState().ingestTurnsPatch(claudeId, { mode: "replace", turns: [baseTurn] });
  let resolveCompactRead;
  deferClaudeHistory = () => new Promise(resolve => (resolveCompactRead = resolve));
  const compactRead = claudeCtrl.reloadThread(claudeId);
  await new Promise(r => setTimeout(r, 0));
  claudeBridge.receive({
    method: "item/started",
    params: {
      threadId: claudeId,
      turnId: "turn",
      item: { id: "compact", type: "contextCompaction", status: "inProgress", completed: false, remoteCompactionLifecycle: true },
    },
  });
  resolveCompactRead({ data: [officialTurn], nextCursor: null, totalTurns: 1 });
  await compactRead;
  expectOfficialItems(["user", "compact", "msg_1-0"], "先发起的 HTTP 读取不能抹掉期间新开始的压缩事件", null, null);
  claudeHistoryPayload = { data: [officialTurn], nextCursor: null, totalTurns: 1 };
  await claudeCtrl.reloadThread(claudeId);
  expectOfficialItems(["user", "msg_1-0"], "不复活已被更新权威历史移除的压缩条目", null, null);

  // --- C. C2-0821：Claude 长历史按原生顺序补齐实时快照，迟到 HTTP 顺序不能覆盖较新原生顺序 ---
  const ids = Array.from({ length: 30 }, (_, index) => `turn-${index + 1}`);
  const mkTurn = key => ({ id: key, _nativeUserId: key, items: [], status: "completed" });
  claudeLive.getState().ingestTurnsPatch(claudeId, { mode: "replace", turns: ids.slice(-10).map(mkTurn) });
  claudeBridge.receive({
    method: "claude/history/updated",
    params: { threadId: claudeId, thread: { id: claudeId }, turnIds: ids, turns: ids.slice(-20).reverse().map(mkTurn) },
  });
  assert.deepEqual(
    claudeLive.getState().byThreadId[claudeId]?.turns.map(t => t.id),
    ids.slice(-20),
    "实时补入的旧轮次必须按原生顺序排在最新轮次前面",
  );
  let resolveOrderRead;
  deferClaudeHistory = () => new Promise(resolve => (resolveOrderRead = resolve));
  const lateOrderReq = claudeCtrl.reloadThread(claudeId);
  await new Promise(r => setTimeout(r, 0));
  const newestIds = [...ids, "live-new"];
  claudeBridge.receive({
    method: "claude/history/updated",
    params: { threadId: claudeId, thread: { id: claudeId }, turnIds: newestIds, turns: [mkTurn("live-new")] },
  });
  resolveOrderRead({ data: ids.slice(-20).reverse().map(mkTurn), order: [...ids].reverse(), nextCursor: "10", totalTurns: 30 });
  await lateOrderReq;
  const finalOrderIds = claudeLive.getState().byThreadId[claudeId]?.turns.map(t => t.id);
  assert.deepEqual(finalOrderIds, [...ids.slice(-20), "live-new"], "迟到 HTTP 顺序不能覆盖较新的原生顺序或移走新轮次");
  claudeCtrl.dispose();

  // --- D. C2-0804/0805/0808/0809/0810：AGY 表单 schema 边界校验 ---
  // 1) 空字符串选项与无 minLength 显式必填空文本（C2-0810）
  const emptySchemaFields = [
    { id: "choice", question: "空值选项", kind: "singleSelect", required: true, options: [{ value: "", label: "不设置" }] },
    { id: "text", question: "允许空文本", kind: "string", required: true, hasDefault: true, defaultValue: "" },
  ];
  const emptyDraft = elicitationMod.buildInitialElicitationDraft(emptySchemaFields);
  assert.equal(emptyDraft.get("text"), "", "显式空串默认值应保留");
  assert.equal(elicitationMod.validateElicitationDraft(emptySchemaFields, emptyDraft).ok, false, "未选择必填空值选项前应阻断提交");
  emptyDraft.set("choice", "");
  const emptyResult = elicitationMod.validateElicitationDraft(emptySchemaFields, emptyDraft);
  assert.equal(emptyResult.ok, true, "显式选择空串选项和无 minLength 必填空文本应允许提交");
  assert.deepEqual(emptyResult.content, { choice: "", text: "" });

  // 2) 拒绝重复/未知/非字符串多选值并保留 __proto__ 自有属性（C2-0809）
  const multiFields = [
    {
      id: "many",
      question: "多选",
      kind: "multiSelect",
      required: true,
      minItems: 1,
      maxItems: 2,
      options: [
        { value: "1", label: "一" },
        { value: "2", label: "二" },
      ],
    },
    { id: "__proto__", question: "原生字段", kind: "string", required: false },
  ];
  for (const invalid of [[], ["1", "1"], ["unknown"], [1], "1, 2"]) {
    assert.equal(elicitationMod.validateElicitationDraft(multiFields, new Map([["many", invalid]])).ok, false, `非法多选值应阻断: ${JSON.stringify(invalid)}`);
  }
  const protoOk = elicitationMod.validateElicitationDraft(
    multiFields,
    new Map([
      ["many", ["1", "2"]],
      ["__proto__", "原样回答"],
    ]),
  );
  assert.equal(protoOk.ok, true);
  assert.deepEqual(protoOk.content.many, ["1", "2"]);
  assert.equal(Object.hasOwn(protoOk.content, "__proto__"), true);
  assert.equal(protoOk.content.__proto__, "原样回答");
  // 普通对象草稿不含自有 __proto__ 时不得误读 Object.prototype
  const plainProtoCheck = elicitationMod.validateElicitationDraft(multiFields, { many: ["1"] });
  assert.equal(plainProtoCheck.ok, true);
  assert.equal(Object.hasOwn(plainProtoCheck.content, "__proto__"), false);
});

// 来源旧用例：scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:3901
test("LP-0108：多题问答 3 秒自动下一题覆盖禁用选项/重置/末题/blur/document.hidden/祖先 hidden/dialog[open]/cancelAllQuestionAutoAdvance 与销毁防泄漏", async () => {
  const { createServer: createViteServer } = await import("vite");
  const elicitationMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/approvalElicitationModel.ts");
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const ssrServer = await createViteServer({
    configFile: path.resolve("apps/elves-workspace/vite.config.ts"),
    root: path.resolve("apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const questionCardMod = await ssrServer.ssrLoadModule("/src/workspace/conversation/QuestionDeckCard.tsx");
    assert.equal(typeof questionCardMod.attachQuestionAutoAdvanceGuards, "function", "QuestionDeckCard 须导出可测自动推进守卫装配器");
    assert.equal(typeof questionCardMod.applyQuestionOptionToggle, "function", "QuestionDeckCard 须导出禁用选项安全的选择更新器");
    assert.equal(elicitationMod.QUESTION_AUTO_ADVANCE_CANCEL_EVENT, "elves:cancel-question-auto-advance");

    // 1) 禁用选项点击不得修改选中态或启动自动跳题计时；多选连点重置计时；取消唯一项取消计时；末题不启动计时
    const field1 = {
      id: "q1",
      multiSelect: true,
      options: [
        { id: "a", label: "选项 A" },
        { id: "b", label: "选项 B" },
        { id: "d", label: "禁用项", disabled: true },
      ],
    };
    const st = elicitationMod.createQuestionStepState(3);
    const disabledClick = questionCardMod.applyQuestionOptionToggle({
      field: field1,
      optionId: "d",
      stepState: st,
      customExpandedIds: {},
      nowMs: 1000,
    });
    assert.equal(disabledClick.stepState.autoAdvanceStartedAtMs, null, "点击禁用选项不得启动自动跳题计时");
    assert.deepEqual(disabledClick.stepState.answers.q1 ?? [], [], "点击禁用选项不得改变已选项");

    const firstClick = questionCardMod.applyQuestionOptionToggle({
      field: field1,
      optionId: "a",
      stepState: st,
      customExpandedIds: {},
      nowMs: 1000,
    });
    assert.equal(firstClick.stepState.autoAdvanceStartedAtMs, 1000);
    const secondClick = questionCardMod.applyQuestionOptionToggle({
      field: field1,
      optionId: "b",
      stepState: firstClick.stepState,
      customExpandedIds: {},
      nowMs: 3000,
    });
    assert.equal(secondClick.stepState.autoAdvanceStartedAtMs, 3000, "连点多选项须重置 3 秒计时起点");
    assert.equal(elicitationMod.computeQuestionAutoAdvanceProgress(secondClick.stepState, 5999).shouldAdvance, false);
    assert.equal(elicitationMod.computeQuestionAutoAdvanceProgress(secondClick.stepState, 6000).shouldAdvance, true);

    // 取消唯一已选项后立即取消自动跳题
    const singleField = { id: "q2", multiSelect: false, options: [{ id: "x", label: "单选 X" }] };
    const s1 = questionCardMod.applyQuestionOptionToggle({ field: singleField, optionId: "x", stepState: st, customExpandedIds: {}, nowMs: 1000 });
    assert.equal(s1.stepState.autoAdvanceStartedAtMs, 1000);
    const s2 = questionCardMod.applyQuestionOptionToggle({ field: singleField, optionId: "x", stepState: s1.stepState, customExpandedIds: {}, nowMs: 2000 });
    assert.equal(s2.stepState.autoAdvanceStartedAtMs, null);
    assert.equal(s2.stepState.autoAdvanceCancelled, true);

    // 2) 宿主守卫：document.hidden / dialog[open] focusin / window.blur / 祖先 hidden / cancelAllQuestionAutoAdvance 广播 + 清理无监听泄漏
    const winListeners = new Map();
    const docListeners = new Map();
    const addMap = (m, t, fn) => {
      const arr = m.get(t) ?? [];
      arr.push(fn);
      m.set(t, arr);
    };
    const rmMap = (m, t, fn) => {
      const arr = m.get(t);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
    const emitMap = (m, t) => {
      for (const fn of [...(m.get(t) ?? [])]) fn({ type: t });
    };
    const fakeWin = {
      addEventListener: (t, fn) => addMap(winListeners, t, fn),
      removeEventListener: (t, fn) => rmMap(winListeners, t, fn),
      dispatchEvent: ev => emitMap(winListeners, ev.type),
    };
    let modalOpen = false;
    const fakeDoc = {
      hidden: false,
      activeElement: null,
      querySelector: sel => (sel === "dialog[open]" && modalOpen ? { open: true } : null),
      addEventListener: (t, fn) => addMap(docListeners, t, fn),
      removeEventListener: (t, fn) => rmMap(docListeners, t, fn),
    };
    const ancestor = { hidden: false, parentElement: null };
    const cardNode = { isConnected: true, hidden: false, parentElement: ancestor, contains: () => false };

    let cancelled = 0;
    let cleanup = questionCardMod.attachQuestionAutoAdvanceGuards({
      win: fakeWin,
      doc: fakeDoc,
      getCardNode: () => cardNode,
      onCancel: () => {
        cancelled += 1;
      },
    });
    fakeDoc.hidden = true;
    emitMap(docListeners, "visibilitychange");
    assert.equal(cancelled, 1, "document.hidden 切后台必须立即取消自动跳题");
    fakeDoc.hidden = false;

    modalOpen = true;
    emitMap(docListeners, "focusin");
    assert.equal(cancelled, 2, "打开 dialog[open] 瞬间必须立即取消自动跳题");
    modalOpen = false;

    emitMap(winListeners, "blur");
    assert.equal(cancelled, 3, "window.blur 必须立即取消自动跳题");

    const prevWin = globalThis.window;
    Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true, writable: true });
    try {
      const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({});
      hooks.cancelAllQuestionAutoAdvance();
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, "window", { value: prevWin, configurable: true, writable: true });
    }
    assert.equal(cancelled, 4, "cancelAllQuestionAutoAdvance 广播必须立即取消活跃问答卡自动跳题");

    cleanup();
    assert.equal((winListeners.get("blur") ?? []).length, 0);
    assert.equal((winListeners.get("elves:cancel-question-auto-advance") ?? []).length, 0);
    assert.equal((docListeners.get("visibilitychange") ?? []).length, 0);
    assert.equal((docListeners.get("focusin") ?? []).length, 0);

    ancestor.hidden = true;
    cancelled = 0;
    cleanup = questionCardMod.attachQuestionAutoAdvanceGuards({
      win: fakeWin,
      doc: fakeDoc,
      getCardNode: () => cardNode,
      onCancel: () => {
        cancelled += 1;
      },
    });
    assert.equal(cancelled, 1, "祖先容器已 hidden 时必须立即取消自动跳题");
    cleanup();
  } finally {
    await ssrServer.close();
  }
});

// 来源旧模块与用例：assets/harness/features/goal/composer-submission.js:37-237 & 05-goal-queue-compaction.case.mjs
test("LP-0597：goal/composer-submission 完整恢复分阶段回执、存储降级、人工核对解锁与新建会话目标模式提交", async () => {
  const goalSubMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/composer-submission.ts");
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const sessionStore = sessionStoreMod.useSessionStore;
  sessionStore.getState().reset();
  sessionStore.getState().syncFromCoreState({ authenticated: true, connected: true, deviceId: "dev-1" });

  assert.equal(typeof goalSubMod.createGoalComposerSubmissionController, "function");

  const notices = [];
  const installed = [];
  const removedPending = [];
  const recoveries = new Map();
  let selectedId = "t-goal-1";
  let creating = false;
  let storagePutThrows = false;
  let sidebarError = null;
  let reloadError = null;
  let selectCreatedError = null;
  let readThreadResult = async () => ({ thread: { id: "t-goal-1" } });
  const confirmCalls = [];
  const confirmAnswer = true;
  const sidePaneEvents = [];
  const appliedGoals = [];

  const goalCtrl = goalSubMod.createGoalComposerSubmissionController({
    getDeviceId: () => "dev-1",
    getScope: () => "scope-1",
    getSelectedThreadId: () => selectedId,
    isCreating: () => creating,
    isBusy: () => false,
    isConnected: () => true,
    goalComposerRecoveries: recoveries,
    persistGoalComposerRecoveries: () => {},
    savePending: (record, prev) => {
      if (record) throw new Error("QuotaExceededError");
      removedPending.push(prev?.id);
    },
    installReceipt: record => installed.push(record),
    receiptById: id => ({ id }),
    receiptInView: () => true,
    draftKey: () => "t-goal-1",
    snapshotDraft: () => ({ text: "目标" }),
    matchingDraft: () => true,
    clearSubmittedDraft: () => {},
    storeDraft: () => {},
    hasDraftForThread: () => false,
    isThreadDeleted: () => false,
    recoveryStorePut: async () => {
      if (storagePutThrows) throw new Error("IDB broken");
    },
    getPanesForThread: tid => [
      {
        primaryMain: true,
        applyGoalUpdate: (goal, opts) => appliedGoals.push({ tid, goal, opts }),
      },
      {
        primaryMain: false,
        handleReceiptChanged: () => sidePaneEvents.push(["changed", tid]),
        reloadThread: async () => sidePaneEvents.push(["reload", tid]),
        applyGoalUpdate: (goal, opts) => appliedGoals.push({ tid, side: true, goal, opts }),
      },
    ],
    selectThread: async () => {},
    selectCreatedThread: async () => {
      if (selectCreatedError) throw selectCreatedError;
    },
    reloadThread: async () => {
      if (reloadError) throw reloadError;
    },
    loadSidebar: async () => {
      if (sidebarError) throw sidebarError;
    },
    updateComposer: () => {},
    readThread: id => readThreadResult(id),
    confirmAction: async (title, body, label, danger) => {
      confirmCalls.push({ title, body, label, danger });
      return confirmAnswer;
    },
    onNotice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
  });

  const baseRecord = {
    id: "rcpt-1",
    action: "setGoal",
    deviceId: "dev-1",
    operationScope: "scope-1",
    payload: { threadId: "t-goal-1", goalMode: true },
    draft: { text: "目标内容", goalMode: true },
  };
  goalCtrl.updateGoalComposerPending(baseRecord);
  assert.equal(installed.length, 1, "savePending 失败必须降级 installReceipt");
  assert.ok(
    notices.some(n => n.isError && n.msg.includes("目标回执已保留在当前页面，但浏览器无法更新会话存储；请保持页面打开并核对。")),
    "savePending 失败须提示精确降级文案",
  );

  // Claude 原生 /goal 命令回执
  notices.length = 0;
  reloadError = new Error("read timeout");
  const claudeOutcome = await goalCtrl.applyGoalComposerReceipt(
    baseRecord,
    {
      state: "completed",
      result: { ok: true, backend: "claude", threadId: "t-goal-1", nativeCommand: { name: "goal", id: "cmd-1" } },
    },
    { allowSelection: true },
  );
  assert.equal(claudeOutcome, "succeeded");
  assert.ok(notices.some(n => n.isError && n.msg.includes("命令已受理，状态读取失败：read timeout")));
  assert.ok(sidePaneEvents.some(([k, tid]) => k === "changed" && tid === "t-goal-1"));
  reloadError = null;

  notices.length = 0;
  creating = true;
  selectCreatedError = new Error("open failed");
  await goalCtrl.applyGoalComposerReceipt(
    { ...baseRecord, id: "rcpt-claude-create", action: "create", payload: { projectId: "p1", backend: "claude", instanceId: "i1", goalMode: true } },
    {
      state: "completed",
      result: { ok: true, backend: "claude", threadId: "claude-new-1", nativeCommand: { name: "goal", id: "cmd-2" } },
    },
    { allowSelection: true },
  );
  assert.ok(notices.some(n => n.isError && n.msg.includes("命令已受理，会话读取失败：open failed")));
  creating = false;
  selectCreatedError = null;

  // recoveryStore 更新失败
  notices.length = 0;
  storagePutThrows = true;
  await goalCtrl.applyGoalComposerReceipt(
    { ...baseRecord, recoveryRef: "ref-1" },
    {
      state: "completed",
      result: {
        ok: true,
        goal: { status: "active" },
        goalSubmission: { action: "setGoal", phase: "complete", threadId: "t-goal-1", firstTurnAccepted: false, goalSet: "succeeded" },
      },
    },
  );
  assert.ok(notices.some(n => n.isError && n.msg.includes("目标结果已收到，但恢复记录未能更新：")));
  storagePutThrows = false;

  // 成功应用 result.goal 广播多面板 + 侧栏/会话同步失败提示
  notices.length = 0;
  appliedGoals.length = 0;
  sidebarError = new Error("sb-err");
  reloadError = new Error("sync-err");
  const okOutcome = await goalCtrl.applyGoalComposerReceipt(baseRecord, {
    state: "completed",
    result: {
      ok: true,
      goal: { status: "active", title: "新目标" },
      goalSubmission: { action: "setGoal", phase: "complete", threadId: "t-goal-1", firstTurnAccepted: false, goalSet: "succeeded" },
    },
  });
  assert.equal(okOutcome, "succeeded");
  assert.equal(appliedGoals.length, 2, "result.goal 必须广播到全部同会话面板（主+侧）");
  await new Promise(r => setTimeout(r, 0));
  assert.ok(notices.some(n => n.isError && n.msg.includes("目标提交已处理，但会话列表更新失败：sb-err")));
  assert.ok(notices.some(n => n.isError && n.msg.includes("目标已创建，但会话同步失败：sync-err")));
  sidebarError = null;
  reloadError = null;

  // manuallyResolveGoalComposer：不匹配 / 404 / 成功解除锁定
  notices.length = 0;
  readThreadResult = async () => ({ thread: { id: "wrong-id" } });
  await goalCtrl.manuallyResolveGoalComposer(baseRecord);
  assert.equal(confirmCalls.at(-1)?.label, "已在本机核对，解除锁定");
  assert.ok(confirmCalls.at(-1)?.body.includes("本机核对首条消息和目标后，仅继续设置目标，不重建会话或重发。"));
  assert.ok(notices.some(n => n.isError && n.msg.includes("核对失败，仍保留目标提交锁定：会话读取结果不匹配，请保留原回执继续核对")));

  notices.length = 0;
  recoveries.set("t-goal-1", baseRecord);
  readThreadResult = async () => {
    throw Object.assign(new Error("not found"), { code: 404 });
  };
  await goalCtrl.manuallyResolveGoalComposer(baseRecord);
  assert.equal(recoveries.has("t-goal-1"), false, "404 必须解除目标恢复锁定避免死锁");
  assert.ok(notices.some(n => !n.isError && n.msg === "目标所属会话已不存在，已解除锁定。"));

  notices.length = 0;
  readThreadResult = async () => ({ thread: { id: "t-goal-1" } });
  await goalCtrl.manuallyResolveGoalComposer(baseRecord);
  assert.ok(notices.some(n => !n.isError && n.msg === "已按人工核对解除锁定，目标草稿已保留。已有会话只会重试设置目标。"));

  // composerController：creating=true + draft.goalMode=true 发送 goalMode: true 并委托 onApplyGoalComposerReceipt
  const sentPayloads = [];
  const appliedGoalReceipts = [];
  const composer = createComposerController({
    sessionStore,
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    transport: {
      getDeviceId: () => "dev-1",
      getAuthScope: () => "scope-1",
      getRequestSignal: () => new AbortController().signal,
      requestJson: async (path, body) => {
        sentPayloads.push({ path, body });
        return {
          state: "completed",
          result: {
            ok: true,
            status: "created",
            threadId: "t-created-goal",
            goalSubmission: { action: "create", phase: "complete", threadId: "t-created-goal", firstTurnAccepted: true, goalSet: "succeeded" },
          },
        };
      },
    },
    onApplyGoalComposerReceipt: async (rec, rcpt, opts) => {
      appliedGoalReceipts.push({ rec, rcpt, opts });
      return "succeeded";
    },
  });
  await composer.submitMessage({
    creating: true,
    projectId: "proj-1",
    backend: "codex",
    draft: { text: "实现功能 X", goalMode: true },
  });
  assert.equal(sentPayloads[0]?.path, "/api/action/create");
  assert.equal(sentPayloads[0]?.body?.goalMode, true, "新建会话目标模式提交必须携带 goalMode: true");
  assert.equal(appliedGoalReceipts.length, 1, "目标提交回执必须经 onApplyGoalComposerReceipt 分阶段结案");

  const latestRuntimeSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(latestRuntimeSrc, /\bcreateGoalComposerSubmissionController\b/, "useWorkspaceRuntime.ts 必须接入 createGoalComposerSubmissionController");
});

// 来源旧模块与用例：assets/harness/features/session/lifecycle.js:229-354 & 08-reconnect-side-drafts.case.mjs
test("LP-0670：事件流 openStream 软重连连续游标不整页重读、onmessage 消费异常记录 stream.receiveError、CLOSED 外层指数退避重建流", async () => {
  assert.equal(typeof eventsBridgeMod.createWorkspaceStreamSupervisor, "function", "eventsBridge.ts 须导出事件流重连监督器");
  const latestRuntimeSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(latestRuntimeSrc, /\bcreateWorkspaceStreamSupervisor\b/, "useWorkspaceRuntime.ts 必须接入 createWorkspaceStreamSupervisor");

  const diagnostics = [];
  let invalidateCount = 0;
  let flushCount = 0;
  let recoverOpsCount = 0;
  let reconnectStartCount = 0;
  let streamBackoffVal = 1000;
  let streamRetryHandle = null;
  let softReconnecting = true;
  let retiredReads = false;
  let incompleteThread = false;
  let currentStream = { readyState: 1, hasContinuousCursor: true };
  const scheduled = [];

  let syncConnCalls = [];
  const sup = eventsBridgeMod.createWorkspaceStreamSupervisor({
    getStream: () => currentStream,
    isTransportConnected: () => true,
    isSoftReconnecting: () => softReconnecting,
    isForegroundReadsRetired: () => retiredReads,
    setForegroundReadsRetired: v => {
      retiredReads = v;
    },
    isSelectedThreadReadIncomplete: () => incompleteThread,
    isPageLeaving: () => false,
    isDocumentHidden: () => false,
    isSharedEventsAvailable: () => false,
    isAuthenticated: () => true,
    getRequestSignal: () => ({ aborted: false }),
    getStreamRetry: () => streamRetryHandle,
    setStreamRetry: v => {
      streamRetryHandle = v;
    },
    getStreamBackoff: () => streamBackoffVal,
    setStreamBackoff: v => {
      streamBackoffVal = v;
    },
    observeStreamOpen: () => {
      softReconnecting = false;
      return true;
    },
    observeBackendAvailability: () => {},
    superviseStreamLoss: () => {},
    syncConnectionState: async (_source, opts) => {
      syncConnCalls.push(opts ?? null);
      return true;
    },
    recoverOperations: () => {
      recoverOpsCount += 1;
    },
    invalidateRecovery: () => {
      invalidateCount += 1;
    },
    flushRecovery: () => {
      flushCount += 1;
    },
    restartStream: () => {
      reconnectStartCount += 1;
    },
    recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }),
    scheduleTimer: (fn, ms) => {
      const token = { fn, ms, cleared: false };
      scheduled.push(token);
      return token;
    },
    clearTimer: token => {
      if (token) token.cleared = true;
    },
  });

  // 1) 软重连宽限期内 + hasContinuousCursor === true + 当前会话完整：不触发整页 invalidate，仅 flush 与恢复回执
  streamBackoffVal = 8000;
  streamRetryHandle = { cleared: false };
  const prevRetry = streamRetryHandle;
  await sup.handleReconnected({ initial: false });
  assert.equal(prevRetry.cleared, true, "onopen 必须清除外层旧 streamRetry");
  assert.equal(streamBackoffVal, 1000, "onopen 必须重置 streamBackoff 为 1000");
  assert.equal(recoverOpsCount, 1, "onopen 必须触发待确认回执恢复");
  // LP-0095 / LP-0519 / LP-0652：重连 stream-open 必须携带 recoveryProbe: true，避免被离线退避拦截导致连接卡在“连接中…”且后续写操作/查回执失败
  assert.equal(syncConnCalls[0]?.recoveryProbe, true, "handleReconnected 调用 syncConnectionState 必须传 recoveryProbe: true");
  assert.equal(invalidateCount, 0, "软重连宽限期内且有连续游标时不得盲目全量 invalidate");
  assert.equal(flushCount, 1, "软重连宽限期内且有连续游标时应仅 flush 增量续接");

  // 2) 非连续游标重连必须触发全量 invalidate
  softReconnecting = true;
  currentStream = { readyState: 1, hasContinuousCursor: false };
  await sup.handleReconnected({ initial: false });
  assert.equal(invalidateCount, 1, "无连续游标时重连必须触发全量 invalidate");

  // 3) onmessage 消费异常：捕获不抛出、不中断后续事件、记录 stream.receiveError 诊断
  let deliveredAfterError = 0;
  sup.deliverSafely({ method: "turn/updated" }, () => {
    throw new TypeError("boom");
  });
  sup.deliverSafely({ method: "turn/completed" }, () => {
    deliveredAfterError += 1;
  });
  assert.equal(deliveredAfterError, 1, "单条消息异常不得中断后续事件消费");
  assert.ok(
    diagnostics.some(d => d.name === "stream.receiveError" && d.fields?.method === "turn/updated" && d.fields?.errorType === "TypeError"),
    "消息处理异常必须记录 stream.receiveError 诊断",
  );

  // 4) onerror 且 readyState !== CLOSED：不启动外层拆流重连
  currentStream = { readyState: 0, hasContinuousCursor: true };
  sup.handleDisconnected("fluctuation", {});
  assert.equal(scheduled.length, 0, "底层未 CLOSED 时不启动外层重建流");

  // 5) onerror 且 readyState === CLOSED：指数退避重建流（1000 -> 2000 -> ... 上限 30000）
  currentStream = { readyState: 2, hasContinuousCursor: false };
  sup.handleDisconnected("stream-closed", {});
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 1000, "首次 CLOSED 外层重建退避应为 1000ms");
  assert.equal(streamBackoffVal, 2000, "退避应翻倍至 2000ms");
  scheduled[0].fn();
  assert.equal(reconnectStartCount, 1, "外层退避到期必须重建事件流");
  assert.equal(streamRetryHandle, null);

  sup.handleDisconnected("stream-closed", {});
  assert.equal(scheduled[1].ms, 2000);
  streamBackoffVal = 20000;
  scheduled[1].fn();
  sup.handleDisconnected("stream-closed", {});
  assert.equal(streamBackoffVal, 30000, "指数退避上限不得超过 30000ms");
});

/* ============================================================================
 * LPK-runtime-b5-01：LP-0671 / LP-0674 / LP-0091 实机跨进程回归根治
 * ========================================================================== */

async function withSimulatedSameOriginFetch(origin, fetchHandler, run) {
  const channelsMod = await import("../assets/harness/channels.js");
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  channelsMod.clearRemoteChannels();
  globalThis.fetch = fetchHandler;
  globalThis.window = globalThis;
  globalThis.location = { origin, href: `${origin}/`, pathname: "/", search: "", hash: "" };
  try {
    return await run(channelsMod);
  } finally {
    channelsMod.clearRemoteChannels();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
}

test("[LP-0671][b5-fix] 本机首屏 /api/session 503 失败后点击重试本机连接必须真实发出新 HTTP 请求并可恢复连接", async () => {
  const [{ createFetchRuntimeTransport }, { createAuthController }, { createSidebarStore }] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
  ]);

  const requests = [];
  let mode = "503";
  await withSimulatedSameOriginFetch(
    "http://127.0.0.1:46223",
    async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, method: init?.method ?? "GET" });
      if (mode === "503") {
        return new Response(JSON.stringify({ ok: false, message: "LP-0671 模拟本机初始化失败" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (mode === "429") {
        return new Response(JSON.stringify({ ok: false, message: "限流中" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "30" },
        });
      }
      return new Response(
        JSON.stringify({
          device: { id: "dev-native-b5", createdAtMs: 1797621346577 },
          readOnly: false,
          capabilities: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
    async channelsMod => {
      sessionStoreMod.useSessionStore.getState().reset();
      const transport = createFetchRuntimeTransport();
      const auth = createAuthController({
        mode: "native",
        sessionStore: sessionStoreMod.useSessionStore,
        sidebarStore: createSidebarStore(),
        threadLiveStore: createThreadLiveStore(),
        receiptStore: createReceiptStore(),
        transport: {
          requestJson: (p, body, reqOpts) => transport.request(p, { method: body === undefined ? "GET" : "POST", body, ...reqOpts }),
          isElvesClient: () => true,
          recoverNativeAuthentication: async () => {},
        },
      });

      // 1) 首屏 GET /api/session 返回 503，进入本机连接恢复态（此时 channels.js 主路由已标 failures=1）
      const bootState = await auth.bootstrap();
      assert.equal(bootState.phase, "connection_error");
      assert.equal(requests.length, 1, "首屏应发出 1 次 GET /api/session");

      // 2) 退避期内首次点击「重试本机连接」，服务端仍返回 503：必须真实发出第 2 次 HTTP 请求且保留服务端错误，绝不报「当前没有可用的请求线路」
      const retryFail = await auth.recoverNativeAuth();
      assert.equal(retryFail, null);
      assert.equal(requests.length, 2, "重试本机连接必须真实发出第 2 次 GET /api/session");
      assert.equal(auth.getState().phase, "connection_error");
      assert.doesNotMatch(auth.getState().errorMessage, /当前没有可用的请求线路/);
      assert.match(auth.getState().errorMessage, /LP-0671 模拟本机初始化失败/);

      // 3) 服务端恢复 200，再次点击「重试本机连接」必须发出第 3 次 HTTP 请求并成功进入 connected
      mode = "ok";
      const recovered = await auth.recoverNativeAuth();
      assert.equal(requests.length, 3, "服务端恢复后点击重试必须发出第 3 次 GET /api/session");
      assert.equal(recovered?.device?.id, "dev-native-b5");
      assert.equal(auth.getState().phase, "connected");
      assert.equal(auth.getState().authenticated, true);

      // 4) 429 Retry-After 限流窗内，即便 recoveryProbe:true 也必须遵守限流不得越界发包
      channelsMod.clearRemoteChannels();
      mode = "429";
      const before429 = requests.length;
      await assert.rejects(
        () => transport.request("/api/session", { method: "GET" }),
        err => err?.code === 429,
      );
      assert.equal(requests.length, before429 + 1);
      await assert.rejects(
        () => transport.request("/api/session", { method: "GET", recoveryProbe: true }),
        err => err?.notSubmitted === true,
      );
      assert.equal(requests.length, before429 + 1, "429 Retry-After 窗内不得越界重发");

      // 5) 核对生产 useWorkspaceRuntime.ts 在 onNativeRenewing 中按 6072e9be6 清空远端通道态，且当默认 channelMeasurements 残留主同源 unavailable 时，
      //    本机 401 自动恢复（recoveryProbe:true）仍须真实发出 GET /api/session 而绝不误报「当前没有可用的请求线路」
      channelsMod.clearRemoteChannels();
      mode = "ok";
      channelsMod.setRemoteChannelMeasurements([{ origin: "http://127.0.0.1:46223", status: "unavailable" }]);
      const beforeStaleUnavailable = requests.length;
      const recoveredFromStale = await auth.recoverNativeAuth();
      assert.equal(
        requests.length,
        beforeStaleUnavailable + 1,
        "即使陈旧 channelMeasurements 标记主同源 unavailable，本机恢复探测也必须真实发出 GET /api/session",
      );
      assert.equal(recoveredFromStale?.device?.id, "dev-native-b5");
      assert.equal(auth.getState().phase, "connected");
      assert.doesNotMatch(auth.getState().errorMessage, /当前没有可用的请求线路/);

      const runtimeSrc = fs.readFileSync(path.join(process.cwd(), "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
      assert.match(
        runtimeSrc,
        /onNativeRenewing\s*:\s*\(\)\s*=>\s*\{[\s\S]*?clearRemoteChannels\(/,
        "useWorkspaceRuntime.ts 的 onNativeRenewing 必须调用 clearRemoteChannels() 清理旧线路退避",
      );
      auth.dispose();
    },
  );
});

test("[LP-0674][b5-fix] 远程首屏 /api/session 断网失败后点击重新连接必须真实发出新 HTTP 请求、支持 401 跳回登录页并恢复连通", async () => {
  const [{ createFetchRuntimeTransport }, { createAuthController }, { createSidebarStore }] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
  ]);

  const requests = [];
  const platformEvents = [];
  let sessionMode = "offline";
  await withSimulatedSameOriginFetch(
    "https://remote.example.test",
    async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url).pathname;
      requests.push({ pathname, method: init?.method ?? "GET" });
      if (pathname === "/api/login-status") {
        return new Response(JSON.stringify({ loginLocked: false }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (pathname === "/api/read/models") {
        return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (sessionMode === "offline") {
        throw new TypeError("Failed to fetch");
      }
      if (sessionMode === "401") {
        return new Response(JSON.stringify({ ok: false, message: "设备授权已失效" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          device: { id: "dev-remote-b5", createdAtMs: 1797621346999 },
          readOnly: false,
          capabilities: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
    async channelsMod => {
      sessionStoreMod.useSessionStore.getState().reset();
      const transport = createFetchRuntimeTransport();
      const auth = createAuthController({
        mode: "remote",
        sessionStore: sessionStoreMod.useSessionStore,
        sidebarStore: createSidebarStore(),
        threadLiveStore: createThreadLiveStore(),
        receiptStore: createReceiptStore(),
        onAfterAuthReset: () => {
          channelsMod.clearRemoteChannels();
        },
        transport: {
          requestJson: (p, body, reqOpts) => transport.request(p, { method: body === undefined ? "GET" : "POST", body, ...reqOpts }),
          isElvesClient: () => false,
          postPlatformMessage: evt => platformEvents.push(evt),
        },
      });

      // 1) 首屏 GET /api/session 断网失败，进入 connection_error 连接恢复页
      const boot = await auth.bootstrap();
      assert.equal(boot.phase, "connection_error");
      assert.equal(requests.filter(r => r.pathname === "/api/session").length, 1);

      // 2) 仍在断网态下点击「重新连接」：必须真实发出第 2 次 GET /api/session（绝不报「当前没有可用的请求线路」）
      await assert.rejects(() => auth.connectSession());
      assert.equal(requests.filter(r => r.pathname === "/api/session").length, 2, "断网态点击重新连接必须真实发出第 2 次 GET /api/session");
      assert.equal(auth.getState().phase, "connection_error");
      assert.doesNotMatch(auth.getState().errorMessage, /当前没有可用的请求线路/);

      // 3) 服务端恢复但返回 401：点击「重新连接」必须发出第 3 次 GET /api/session，跳回登录页并可正常查询 /api/login-status
      sessionMode = "401";
      await assert.rejects(() => auth.connectSession());
      assert.equal(requests.filter(r => r.pathname === "/api/session").length, 3, "401 场景点击重新连接必须真实发出第 3 次 GET /api/session");
      assert.equal(auth.getState().phase, "unauthenticated", "服务端返回 401 时必须退出恢复页跳回登录页");
      assert.ok(platformEvents.includes("auth-required"), "401 跳回登录页必须派发 auth-required");
      assert.equal(requests.filter(r => r.pathname === "/api/login-status").length, 1, "401 跳回登录页后应能正常发出 /api/login-status");

      // 4) 再次模拟断网恢复页 -> 服务端返回 200：点击「重新连接」应成功连接并恢复主路由供后续读取使用
      sessionMode = "offline";
      const boot2 = await auth.bootstrap();
      assert.equal(boot2.phase, "connection_error");
      sessionMode = "ok";
      const connected = await auth.connectSession();
      assert.equal(connected.device?.id, "dev-remote-b5");
      assert.equal(auth.getState().phase, "connected");
      const modelsRes = await transport.request("/api/read/models", { method: "POST", body: {} });
      assert.deepEqual(modelsRes, { models: [] }, "恢复连接后常规只读接口必须复用已恢复健康的主路由");
      auth.dispose();
    },
  );
});

test("[LP-0091][b5-fix] 生产链路 eventsBridge -> useWorkspaceRuntime -> SideSessionView 接入 handlePaneEvent 并执行终态轻量重读", async () => {
  const [{ createWorkspaceEventsBridge }, { createConversationController }, { createSidebarStore }] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
  ]);

  // 1) 真实端到端行为验证：eventsBridge.receive -> onSidePaneEvent -> sideController.handlePaneEvent -> /api/read/thread & /api/read/history
  const threadId = "side-b5-lp0091";
  const apiCalls = [];
  let serverFingerprint = {
    latestTurnId: "turn-s91-1",
    turnCount: 1,
    latestTurnStatus: "completed",
    latestItemCount: 1,
    incompleteItemCount: 0,
    latestItemId: "item-s91-1",
  };
  let serverTurns = [
    {
      id: "turn-s91-1",
      status: "completed",
      items: [{ id: "item-s91-1", type: "agentMessage", status: "completed", text: "旧回复" }],
    },
  ];
  sessionStoreMod.useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const sidebarStore = createSidebarStore();
  const receiptStore = createReceiptStore();
  liveStore.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", viewKind: "side", status: { type: "idle" } });
  liveStore.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: [structuredClone(serverTurns[0])], totalTurns: 1, syncState: "live" });

  const sideController = createConversationController({
    paneId: `side-pane-${threadId}`,
    paneKind: "side",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "b5-scope",
      requestJson: async p => {
        apiCalls.push(p);
        if (p === "/api/read/thread") {
          return {
            thread: {
              id: threadId,
              backend: "codex",
              viewKind: "side",
              status: { type: "idle" },
              historyFingerprint: serverFingerprint,
            },
          };
        }
        if (p === "/api/read/history") {
          return { data: [...serverTurns].reverse(), nextCursor: null, totalTurns: serverTurns.length };
        }
        return { ok: true };
      },
    },
  });

  const inflight = [];
  let paneOnline = true;
  const bridge = createWorkspaceEventsBridge({
    sessionStore: sessionStoreMod.useSessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    onSidePaneEvent: (tid, evt) => {
      if (tid !== threadId || !paneOnline) return;
      const p = sideController.handlePaneEvent(evt);
      if (p) inflight.push(p);
    },
  });

  // 1a) 非终态事件与可重试错误不得触发重读
  bridge.receive({ method: "thread/status/changed", params: { threadId, status: { type: "active" } } });
  bridge.receive({ method: "thread/status/changed", params: { threadId, status: { type: "waiting" } } });
  bridge.receive({ method: "error", params: { threadId, willRetry: true, error: { message: "retryable" } } });
  assert.equal(inflight.length, 0);
  assert.deepEqual(apiCalls, []);

  // 1b) turn/completed 指纹一致：仅发 /api/read/thread，跳过 /api/read/history
  bridge.receive({
    method: "turn/completed",
    params: { threadId, turn: { id: "turn-s91-1", status: "completed" } },
  });
  assert.equal(inflight.length, 1, "turn/completed 必须经 onSidePaneEvent 触发轻量重读");
  await Promise.all(inflight.splice(0));
  assert.deepEqual(apiCalls, ["/api/read/thread"], "指纹一致时必须跳过 /api/read/history");

  // 1c) turn/completed 指纹变更（新增 turn-s91-2 回复）：先发 /api/read/thread 检出失配再补发 /api/read/history 并落入新回复
  apiCalls.length = 0;
  serverTurns = [
    serverTurns[0],
    {
      id: "turn-s91-2",
      status: "completed",
      items: [{ id: "item-s91-2", type: "agentMessage", status: "completed", text: "LP-0091 实机新回复" }],
    },
  ];
  serverFingerprint = {
    latestTurnId: "turn-s91-2",
    turnCount: 2,
    latestTurnStatus: "completed",
    latestItemCount: 1,
    incompleteItemCount: 0,
    latestItemId: "item-s91-2",
  };
  bridge.receive({
    method: "turn/completed",
    params: { threadId, turn: { id: "turn-s91-2", status: "completed" } },
  });
  assert.equal(inflight.length, 1);
  await Promise.all(inflight.splice(0));
  assert.deepEqual(apiCalls, ["/api/read/thread", "/api/read/history"], "指纹变更时必须补发 /api/read/history");
  const updatedTurn = liveStore.getState().byThreadId[threadId]?.turns.find(t => t.id === "turn-s91-2");
  assert.equal(updatedTurn?.items?.[0]?.text, "LP-0091 实机新回复", "补读完成后侧边会话必须渲染出新回复内容");

  // 1d) 面板离线时不触发重读
  apiCalls.length = 0;
  paneOnline = false;
  bridge.receive({ method: "turn/completed", params: { threadId, turn: { id: "turn-s91-2", status: "completed" } } });
  assert.equal(inflight.length, 0);
  assert.deepEqual(apiCalls, []);

  // 2) 核对生产源码接线与 SideSessionView.tsx 行数门禁（<= 900 行）
  const sideViewPath = path.join(process.cwd(), "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx");
  const sideViewSrc = fs.readFileSync(sideViewPath, "utf8");
  const sideViewLines = sideViewSrc.split(/\r?\n/).length;
  assert.ok(sideViewLines <= 900, `SideSessionView.tsx 必须 <= 900 行，当前 ${sideViewLines} 行`);
  assert.match(sideViewSrc, /handleEvent\s*\??\s*:/, "SidePaneRuntimeHandle 必须声明 handleEvent");
  assert.match(sideViewSrc, /sideController\.handlePaneEvent\(/, "SideSessionView 必须在注册侧边面板句柄时接通 sideController.handlePaneEvent");

  const runtimeSrc = fs.readFileSync(path.join(process.cwd(), "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(runtimeSrc, /onMainPaneEvent\s*:/, "useWorkspaceRuntime 必须将 onMainPaneEvent 接入 createWorkspaceEventsBridge");
  assert.match(runtimeSrc, /onSidePaneEvent\s*:/, "useWorkspaceRuntime 必须将 onSidePaneEvent 接入 createWorkspaceEventsBridge");

  bridge.dispose();
  sideController.dispose();
});

test("[AGY-003] 主面板点击停止收到 turn/completed(interrupted) 后经 onMainPaneEvent 轻量重读恢复最后一条消息可编辑", async () => {
  const [
    { createWorkspaceEventsBridge },
    { createConversationController },
    { createSidebarStore },
    { resolveLiveTurnEditFlags, resolveEffectiveEditableTarget },
  ] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationPaneModel.ts"),
  ]);

  const threadId = "antigravity-stop-edit-main";
  const turnId = "agy-turn-stop-1";
  const messageId = `${turnId}-user`;
  const apiCalls = [];
  const serverFingerprint = {
    latestTurnId: turnId,
    turnCount: 1,
    latestTurnStatus: "interrupted",
    latestItemCount: 1,
    incompleteItemCount: 0,
    latestItemId: messageId,
  };

  sessionStoreMod.useSessionStore.getState().reset();
  sessionStoreMod.useSessionStore.getState().syncFromCoreState({ selectedThreadId: threadId });
  const liveStore = createThreadLiveStore();
  const sidebarStore = createSidebarStore();
  const receiptStore = createReceiptStore();

  // 模拟停止请求在途（turn 仍为 inProgress、messageEditReady=false、editableMessage=null、messageMetadata.editable=false）
  liveStore.getState().ingestThreadMeta(threadId, {
    id: threadId,
    backend: "antigravity",
    status: { type: "active" },
    capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true },
    messageEditReady: false,
    editableMessage: null,
  });
  liveStore.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [
      {
        id: turnId,
        status: "inProgress",
        items: [
          {
            id: messageId,
            type: "userMessage",
            content: [{ type: "text", text: "停止前的最后一条消息" }],
            messageMetadata: { turnId, messageId, editable: false },
          },
        ],
      },
    ],
    totalTurns: 1,
    syncState: "live",
  });

  const mainController = createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    sidebarStore,
    transport: {
      getAuthScope: () => "agy-stop-scope",
      requestJson: async p => {
        apiCalls.push(p);
        if (p === "/api/read/thread") {
          return {
            thread: {
              id: threadId,
              backend: "antigravity",
              status: { type: "idle" },
              capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true },
              messageEditReady: true,
              editableMessage: { turnId, messageId, editable: true },
              requests: [],
              historyFingerprint: serverFingerprint,
            },
          };
        }
        if (p === "/api/read/history") {
          return { data: [], nextCursor: null, totalTurns: 1 };
        }
        return { ok: true };
      },
    },
  });

  const inflight = [];
  const mainBridge = createWorkspaceEventsBridge({
    sessionStore: sessionStoreMod.useSessionStore,
    sidebarStore,
    threadLiveStore: liveStore,
    receiptStore,
    onMainPaneEvent: (tid, evt) => {
      if (tid !== threadId) return;
      const p = mainController.handlePaneEvent(evt);
      if (p) inflight.push(p);
    },
  });

  // 服务端推送 turn/completed(interrupted)，即使条目仍残留旧 editable:false 且指纹命中跳过 /api/read/history，也必须恢复可编辑
  mainBridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId,
      turn: {
        id: turnId,
        status: "interrupted",
        items: [
          {
            id: messageId,
            type: "userMessage",
            content: [{ type: "text", text: "停止前的最后一条消息" }],
            messageMetadata: { turnId, messageId, editable: false },
          },
        ],
      },
    },
  });

  assert.equal(inflight.length, 1, "主面板收到 turn/completed(interrupted) 后必须触发轻量重读");
  await Promise.all(inflight.splice(0));
  assert.deepEqual(apiCalls, ["/api/read/thread"], "指纹一致时应仅请求 /api/read/thread");

  const sliceAfter = liveStore.getState().byThreadId[threadId];
  assert.equal(sliceAfter?.thread?.messageEditReady, true, "重读后 messageEditReady 应恢复为 true");
  const transcriptItem = { id: messageId, role: "user", turnId, text: "停止前的最后一条消息" };
  const flags = resolveLiveTurnEditFlags(sliceAfter, transcriptItem);
  assert.equal(flags.messageEditReady, true);
  assert.equal(flags.itemEditable, true, "权威 editableMessage 命中末条消息时不应被旧 messageMetadata.editable=false 锁死");
  assert.equal(
    resolveEffectiveEditableTarget({
      isUser: true,
      item: { ...transcriptItem, messageMetadata: { turnId, messageId, editable: false } },
      itemEditable: flags.itemEditable,
      editSupported: true,
      historyEditSupported: false,
      editableMessage: flags.editableMessage,
      isLastUserMessage: true,
    }),
    true,
    "停止并确认中断后最后一条用户消息必须恢复可编辑",
  );

  mainBridge.dispose();
  mainController.dispose();
});

test("[LP-0071] 压缩小事件三端五序补读守卫与授权变更迟到回执隔离（搬自 11-compaction-fork-scheduled.case.mjs:666,871）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");

  // 1) 搬自 11-compaction-fork-scheduled.case.mjs:666
  // 三端（claude/codex/antigravity）× 5 种顺序（event-first/receipt-first/lost/changed-authorization/queued）
  for (const backend of ["claude", "codex", "antigravity"]) {
    for (const order of ["event-first", "receipt-first", "lost", "changed-authorization", "queued"]) {
      const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
      const id = `compact-${backend}-${order}`;
      sessionStore.getState().syncFromCoreState({ selectedThreadId: id, connected: true, transportConnected: true, deviceId: "dev-a" });
      liveStore.getState().putLiveSnapshot(id, { thread: { id, backend, status: { type: "idle" } }, turns: [] });
      const timers = [];
      let reads = 0;
      let queueReads = 0;
      let resolvePost;
      const ctrl = createConversationController({
        initialThreadId: id,
        sessionStore,
        sidebarStore,
        threadLiveStore: liveStore,
        receiptStore,
        storage: createMemoryStorageLike(),
        setTimer: cb => {
          timers.push(cb);
          return timers.length;
        },
        clearTimer: () => {},
        transport: {
          requestJson: async pathName => {
            if (pathName === "/api/action/compact") {
              return await new Promise(resolve => {
                resolvePost = resolve;
              });
            }
            return { ok: true };
          },
          randomId: () => "receipt",
          getAuthScope: () => sessionStore.getState().deviceId,
        },
      });
      const item = { type: "contextCompaction", id: "operation", source: "manual", completed: false };
      const emit = () => ctrl.receiveCompactionLifecycle({ method: "item/started" }, { threadId: id, turnId: "turn", item });
      const compacting = ctrl.triggerCompaction(id, {
        compactionItemEvents: true,
        reloadThread: async () => {
          reads += 1;
        },
        onQueuedSendResult: () => {
          queueReads += 1;
        },
      });
      const queued = order === "queued";
      const result = queued
        ? { threadId: id, deliveryState: "queued" }
        : {
            compaction:
              backend === "codex"
                ? { state: "pending", itemId: "pending-manual-context-compaction" }
                : backend === "antigravity"
                  ? { state: "running", itemId: "operation", turnId: "turn" }
                  : { state: "pending", itemId: "operation" },
            ...(backend === "claude" ? { nativeCommand: { id: "operation" } } : {}),
          };
      if (order === "event-first") emit();
      resolvePost({ state: "completed", result });
      await compacting;
      assert.equal(reads, 0, `${backend}: ${order}`);
      if (order === "receipt-first") emit();
      if (order === "changed-authorization") sessionStore.getState().syncFromCoreState({ deviceId: "new-auth" });
      for (const cb of timers) cb();
      assert.equal(reads, Number(order === "lost"), `${backend}: ${order} fallback`);
      assert.equal(queueReads, Number(queued), `${backend}: ${order} queued`);
      if (order === "event-first" || order === "receipt-first") {
        assert.equal(ctrl.getCompactionRecord(id).turnId, "turn");
        ctrl.receiveCompactionLifecycle({ method: "item/completed" }, { threadId: id, turnId: "turn", item: { ...item, completed: true } });
        emit();
        assert.equal(ctrl.getCompactionRecord(id).state, "idle", "迟到开始不能复活已完成的操作");
      }
      ctrl.dispose();
    }
  }

  // 2) 搬自 11-compaction-fork-scheduled.case.mjs:871
  // 授权变化后迟到排队回执不能清除新授权的 selectedModel 也不弹提示
  const { live: live2, receipt: receipt2, sb: sb2, sessionStore: session2 } = createLiveStore02Fixture();
  const cid = "claude-auth-change-compact";
  session2.getState().syncFromCoreState({ selectedThreadId: cid, connected: true, transportConnected: true, deviceId: "dev-1" });
  live2.getState().putLiveSnapshot(cid, { thread: { id: cid, backend: "claude", status: { type: "idle" } }, turns: [] });
  const notices = [];
  let selectedModel = "selected-model";
  const ctrl2 = createConversationController({
    initialThreadId: cid,
    sessionStore: session2,
    sidebarStore: sb2,
    threadLiveStore: live2,
    receiptStore: receipt2,
    storage: createMemoryStorageLike(),
    onNotice: (text, isError) => notices.push({ text, isError }),
    transport: {
      requestJson: async () => {
        session2.getState().syncFromCoreState({ deviceId: "another-device" });
        ctrl2.resetForAuthChange();
        return { state: "completed", result: { deliveryState: "queued", queuedMessages: [] } };
      },
      randomId: () => "rcpt-auth-change",
      getAuthScope: () => session2.getState().deviceId,
    },
  });
  await ctrl2.triggerCompaction(cid, {
    compactionItemEvents: true,
    onAccepted: () => {
      selectedModel = "";
    },
  });
  assert.equal(selectedModel, "selected-model", "授权变化后迟到回执不得清除新授权的模型选择");
  assert.equal(ctrl2.getCompactionRecord(cid).state, "idle", "授权变化清空后的压缩状态不得被旧回执写回");
  assert.deepEqual(notices, [], "授权变化后的迟到回执不得弹提示");
  ctrl2.dispose();

  // LP-0071：未传 reloadThread 回调且未收到同次开始事件时，3s 补读定时器必须兜底调用 controller.reloadThread 发起 /api/read/thread
  const { live: live3, receipt: receipt3, sb: sb3, sessionStore: session3 } = createLiveStore02Fixture();
  const cid3 = "claude-lp0071-fallback";
  session3.getState().syncFromCoreState({ authenticated: true, connected: true, deviceId: "dev-lp0071", selectedThreadId: cid3 });
  live3.getState().putLiveSnapshot(cid3, {
    thread: { id: cid3, backend: "claude", status: { type: "idle" } },
    turns: [],
    syncState: "live",
  });
  const fallbackReadPaths = [];
  const scheduledTimers = [];
  const ctrl3 = createConversationController({
    initialThreadId: cid3,
    sessionStore: session3,
    sidebarStore: sb3,
    threadLiveStore: live3,
    receiptStore: receipt3,
    storage: createMemoryStorageLike(),
    setTimer: fn => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
    clearTimer: () => {},
    transport: {
      requestJson: async reqPath => {
        fallbackReadPaths.push(reqPath);
        if (reqPath === "/api/action/compact") {
          return { state: "completed", result: { accepted: true, compactionId: "cmp-71-fb", compaction: { state: "pending", itemId: "cmp-71-fb" } } };
        }
        if (reqPath === "/api/read/thread") {
          return { ok: true, thread: { id: cid3, backend: "claude", status: { type: "idle" }, turns: [] } };
        }
        return { ok: true };
      },
      randomId: () => "rcpt-lp0071-fb",
      getAuthScope: () => "dev-lp0071",
    },
  });
  await ctrl3.triggerCompaction(cid3, { compactionItemEvents: true });
  assert.ok(scheduledTimers.length >= 1, "LP-0071：未收到开始事件应安排 3s 补读定时器");
  for (const fn of scheduledTimers) await fn();
  assert.ok(
    fallbackReadPaths.includes("/api/read/thread"),
    "LP-0071：triggerCompaction 未传 reloadThread 时，3s 补读兜底必须直接调用 reloadThread 请求 /api/read/thread",
  );
  ctrl3.dispose();
});

test("[LP-0106] 历史编辑交接 10 项全链路边界（搬自 17-history-edit-handoff.case.mjs:2543-2986）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");

  const makeTurn = (id, msgId, text, extra = {}) => ({
    id,
    status: extra.status ?? "completed",
    ...(extra.nativeUserId ? { _nativeUserId: extra.nativeUserId } : {}),
    ...(extra.turnExtra ?? {}),
    items: [
      {
        id: msgId,
        type: "userMessage",
        ...(extra.clientId ? { clientId: extra.clientId } : {}),
        text,
        content: [{ type: "text", text }],
      },
      ...(extra.extraItems ?? []),
    ],
  });

  const makeEditFixture = ({ threadId, backend, turns, apiImpl, readCache, onCancelTranscriptPersist, onFollowMessagesChange, onWakeEditReceipt }) => {
    const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
    sessionStore.getState().syncFromCoreState({ selectedThreadId: threadId, connected: true, transportConnected: true, deviceId: "dev-1" });
    liveStore.getState().putLiveSnapshot(threadId, {
      thread: { id: threadId, backend, status: { type: "idle" }, messageEditReady: true },
      turns,
      syncState: "live",
    });
    const selectCalls = [];
    const silentReloads = [];
    const cancelCalls = [];
    const abortCalls = [];
    let activeEdit = null;
    const cancelEdit = tid => {
      cancelCalls.push(tid ?? null);
      if (!tid || !activeEdit || activeEdit.threadId === tid) activeEdit = null;
    };
    const ctrl = createConversationController({
      initialThreadId: threadId,
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      storage: createMemoryStorageLike(),
      readCache,
      getActiveMessageEdit: () => activeEdit,
      onCancelMessageEdit: cancelEdit,
      onAbortIdleMessageEdit: (tid, opts) => {
        abortCalls.push({ threadId: tid, reason: opts?.reason ?? "" });
        if (!activeEdit || activeEdit.threadId !== tid || activeEdit.submitting) return false;
        activeEdit = null;
        return true;
      },
      onCancelTranscriptPersist,
      onFollowMessagesChange,
      onWakeEditReceipt,
      onForceSelectThread: tid => selectCalls.push(tid),
      transport: {
        requestJson: async (p, body) => (apiImpl ? await apiImpl(p, body) : { ok: true }),
        randomId: () => `id-${Math.random().toString(36).slice(2, 8)}`,
        getAuthScope: () => "dev-1",
      },
    });
    const bridge = createWorkspaceEventsBridge({
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      getActiveMessageEdit: () => activeEdit,
      onCancelMessageEdit: cancelEdit,
      onAbortIdleMessageEdit: (tid, opts) => {
        abortCalls.push({ threadId: tid, reason: opts?.reason ?? "" });
      },
      onThreadReverted: tid => selectCalls.push(tid),
      onForceSelectThread: tid => selectCalls.push(tid),
      onAbsorbedThreadRevertReload: tid => silentReloads.push(tid),
      onFollowMessagesChange,
      onWakeEditReceipt,
    });
    return {
      liveStore,
      receiptStore,
      sessionStore,
      ctrl,
      bridge,
      selectCalls,
      silentReloads,
      cancelCalls,
      abortCalls,
      getActiveEdit: () => activeEdit,
      setActiveEdit: next => {
        activeEdit = next;
      },
    };
  };

  // 1) C2-1170：Claude 只消费对应的晚到回声
  {
    const id = "claude-hot-echo";
    let cid = "";
    const fx = makeEditFixture({
      threadId: id,
      backend: "claude",
      turns: [makeTurn("h-t1", "h-u1", "前序问题", { nativeUserId: "nu-h1" }), makeTurn("h-t2", "h-u2", "旧热会话问题", { nativeUserId: "nu-h2" })],
      apiImpl: async (p, body) => {
        if (p === "/api/action/editMessage") {
          cid = body.clientUserMessageId;
          return { state: "completed", result: { ok: true, confirmed: true, threadId: id, clientUserMessageId: cid, deliveryState: "accepted" } };
        }
        return { ok: true };
      },
    });
    await fx.ctrl.submitMessageEdit({ threadId: id, turnId: "h-t2", messageId: "h-u2", prompt: "热会话修改后", clientUserMessageId: "cid-echo-1" });
    assert.equal(fx.selectCalls.length, 0);
    fx.bridge.receive({ method: "remote/threadReverted", params: { threadId: id } });
    assert.equal(fx.selectCalls.length, 0, "晚到的本地编辑回退回声不得触发 selectThread 清屏");
    assert.equal(fx.silentReloads.length, 1, "吸收回声后应触发静默 scheduleReload");
    const turnsAfterEcho = fx.liveStore.getState().byThreadId[id]?.turns ?? [];
    assert.equal(
      turnsAfterEcho.some(t => t.items.some(i => i.clientId === cid)),
      true,
      "吸收本地编辑回退回声时必须保留刚确认的新消息气泡",
    );
    fx.bridge.receive({ method: "remote/threadReverted", params: { threadId: id } });
    assert.equal(fx.selectCalls.length, 1, "一次性凭证消费后，其他端真实回退必须正常重载");
    fx.bridge.dispose();
    fx.ctrl.dispose();
  }

  // 2) C2-1171：分页读取命中新轮的权威快照（保留 completed/_nativeUserId/回复项/startedAt 并唤醒回执，HTTP 收尾不覆写）
  {
    const id = "claude-hist-confirmed";
    let resolveEdit;
    let woke = 0;
    const fx = makeEditFixture({
      threadId: id,
      backend: "claude",
      turns: [makeTurn("p-t1", "p-u1", "第一轮", { nativeUserId: "nu-p1" }), makeTurn("p-t2", "p-u2", "旧第二轮", { nativeUserId: "nu-p2" })],
      onWakeEditReceipt: () => {
        woke += 1;
      },
      apiImpl: async p => {
        if (p === "/api/action/editMessage") {
          return await new Promise(resolve => {
            resolveEdit = resolve;
          });
        }
        if (p === "/api/read/thread") return { thread: { id, backend: "claude", status: { type: "idle" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: id,
            order: ["p-t1", "p-t2-new"],
            nextCursor: null,
            data: [
              makeTurn("p-t2-new", "p-u2-new", "新第二轮", {
                nativeUserId: "nu-p2-new",
                clientId: "cid-hist-1",
                status: "completed",
                turnExtra: { startedAt: 1700000100000, itemsComplete: true },
                extraItems: [{ id: "p-a2-new", type: "agentMessage", status: "completed", text: "服务端已完成的完整答复" }],
              }),
              makeTurn("p-t1", "p-u1", "第一轮", { nativeUserId: "nu-p1" }),
            ],
          };
        }
        return { ok: true };
      },
    });
    fx.setActiveEdit({
      threadId: id,
      turnId: "p-t2",
      messageId: "p-u2",
      text: "新第二轮",
      originalText: "旧第二轮",
      quotes: [],
      originalQuotes: [],
      clientUserMessageId: "cid-hist-1",
      submitting: true,
    });
    const submitPromise = fx.ctrl.submitMessageEdit({ threadId: id, turnId: "p-t2", messageId: "p-u2", prompt: "新第二轮", clientUserMessageId: "cid-hist-1" });
    await Promise.resolve();
    await fx.ctrl.reloadThread(id);
    assert.equal(fx.getActiveEdit(), null, "readHistoryPage 命中新消息后应经单源桥接立即退出编辑态");
    assert.equal(fx.abortCalls.length, 0, "readHistoryPage 命中新消息后不得误触发空闲编辑缺失退出");
    const mergedNewTurn = fx.liveStore.getState().byThreadId[id].turns.find(t => t.id === "p-t2-new");
    assert.equal(mergedNewTurn.status, "completed", "不得用硬编码 inProgress 覆盖服务端已终态 status");
    assert.equal(mergedNewTurn._nativeUserId, "nu-p2-new", "必须完整保留 _nativeUserId");
    assert.equal(mergedNewTurn.items.length, 2, "必须完整保留服务端返回的回复项");
    assert.equal(mergedNewTurn.items[1].text, "服务端已完成的完整答复");
    assert.equal(mergedNewTurn.startedAt, 1700000100000, "不得覆盖服务端 startedAt");
    assert.ok(woke >= 1, "readHistoryPage 命中新消息后应唤醒在途回执核对");
    resolveEdit({ state: "completed", result: { ok: true, confirmed: true, threadId: id, clientUserMessageId: "cid-hist-1", deliveryState: "accepted" } });
    await submitPromise;
    assert.equal(fx.liveStore.getState().byThreadId[id].turns.find(t => t.id === "p-t2-new")?.items?.length, 2, "HTTP 收尾幂等不得覆写已确认完整回复");
    assert.equal(fx.selectCalls.length, 0);
    fx.bridge.dispose();
    fx.ctrl.dispose();
  }

  // 3) C2-1172：Claude 退役保护与回退失败恢复
  {
    const id = "claude-retire-protect";
    let resolveEdit;
    const fx = makeEditFixture({
      threadId: id,
      backend: "claude",
      turns: [
        makeTurn("r-t1", "r-u1", "第一轮", { nativeUserId: "nu-r1" }),
        makeTurn("r-t2", "r-u2", "第二轮编辑中", { nativeUserId: "nu-r2" }),
        makeTurn("r-t3", "r-u3", "第三轮", { nativeUserId: "nu-r3" }),
      ],
      apiImpl: async p => {
        if (p === "/api/action/editMessage") {
          return await new Promise(resolve => {
            resolveEdit = resolve;
          });
        }
        if (p === "/api/read/thread") return { thread: { id, backend: "claude", status: { type: "idle" } } };
        if (p === "/api/read/history") {
          return { ok: true, threadId: id, order: ["r-t1"], nextCursor: null, data: [makeTurn("r-t1", "r-u1", "第一轮", { nativeUserId: "nu-r1" })] };
        }
        return { ok: true };
      },
    });
    fx.setActiveEdit({
      threadId: id,
      turnId: "r-t2",
      messageId: "r-u2",
      text: "修改后",
      originalText: "第二轮编辑中",
      quotes: [],
      originalQuotes: [],
      clientUserMessageId: "cid-retire-1",
      submitting: true,
    });
    const submitPromise = fx.ctrl.submitMessageEdit({ threadId: id, turnId: "r-t2", messageId: "r-u2", prompt: "修改后", clientUserMessageId: "cid-retire-1" });
    await Promise.resolve();
    await fx.ctrl.reloadThread(id);
    assert.deepEqual(
      fx.liveStore.getState().byThreadId[id].turns.map(t => t.id),
      ["r-t1", "r-t2", "r-t3"],
      "在途编辑未确认前必须护住编辑轮及后续旧轮",
    );
    resolveEdit({ state: "failed", result: { ok: false, message: "上游模型拒绝请求 (400)" } });
    const failOutcome = await submitPromise;
    assert.equal(failOutcome.revertedBeforeFail, true, "检测到原编辑轮已不在服务端 order 时应通过 noteLocalEditReverted 记为 revertedBeforeFail");
    assert.equal(fx.getActiveEdit(), null, "已观测到回退后发送失败，必须经单源桥接自动退出幽灵编辑态");
    assert.equal(fx.selectCalls.length, 1, "已回退后发送失败应刷新会话清理失效旧分支");
    fx.bridge.dispose();
    fx.ctrl.dispose();
  }

  // 4) C2-1173：未找到截断点时退回 needsFullSelect、后台清理延迟写盘与 readCache、Codex 首轮未落盘 t4-new 留尾并刷新 olderCursor
  {
    const persistedCanceled = [];
    const readCacheRemoved = [];
    const fxCut = makeEditFixture({
      threadId: "codex-cut-miss",
      backend: "codex",
      turns: [makeTurn("t4", "u4", "第4轮")],
      onCancelTranscriptPersist: tid => persistedCanceled.push(tid),
      readCache: {
        get: async () => null,
        remove: async (scope, kind, tid) => {
          readCacheRemoved.push({ scope, kind, tid });
        },
      },
    });
    const cutRes = fxCut.ctrl.applyAcceptedMessageEdit({
      threadId: "codex-cut-miss",
      turnId: "t2-not-in-window",
      messageId: "u2",
      prompt: "新内容",
      clientUserMessageId: "cid-cut-1",
      result: { ok: true, confirmed: true, threadId: "codex-cut-miss", turnId: "t2-new", clientUserMessageId: "cid-cut-1" },
    });
    assert.equal(cutRes.applied, false);
    assert.equal(cutRes.needsFullSelect, true, "原编辑轮不在当前窗口时必须安全退回 needsFullSelect");
    assert.equal(
      fxCut.liveStore.getState().byThreadId["codex-cut-miss"].turns.some(t => t.id === "t2-new"),
      false,
      "不得把 t2-new 尾插到未知旧轮之后",
    );
    fxCut.ctrl.applyAcceptedMessageEdit({
      threadId: "other-thread-bg",
      turnId: "o1",
      messageId: "ou1",
      prompt: "后台完成",
      clientUserMessageId: "cid-bg-1",
      result: { ok: true, confirmed: true, threadId: "other-thread-bg", turnId: "o2", clientUserMessageId: "cid-bg-1" },
    });
    assert.deepEqual(persistedCanceled, ["other-thread-bg"], "切离会话时必须取消延迟写盘任务");
    assert.equal(readCacheRemoved.filter(r => r.tid === "other-thread-bg").length, 2, "切离会话时须清理 transcript 与 thread readCache");
    fxCut.bridge.dispose();
    fxCut.ctrl.dispose();

    const fxOrder = makeEditFixture({
      threadId: "codex-order-tail",
      backend: "codex",
      turns: [{ id: "t4-new", status: "inProgress", items: [] }],
      apiImpl: async p => {
        if (p === "/api/read/thread") return { thread: { id: "codex-order-tail", backend: "codex", status: { type: "active" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: "codex-order-tail",
            nextCursor: "cursor-before-t2",
            data: [makeTurn("t3", "u3", "第3轮"), makeTurn("t2", "u2", "第2轮")],
          };
        }
        return { ok: true };
      },
    });
    await fxOrder.ctrl.reloadThread("codex-order-tail");
    assert.deepEqual(
      fxOrder.liveStore.getState().byThreadId["codex-order-tail"].turns.map(t => t.id),
      ["t2", "t3", "t4-new"],
      "firstShared < 0 时新建进行中的 t4-new 必须留在历史末尾",
    );
    assert.equal(fxOrder.liveStore.getState().byThreadId["codex-order-tail"].olderCursor, "cursor-before-t2", "仅有未落盘尾部新轮时同样必须刷新 olderCursor");
    fxOrder.bridge.dispose();
    fxOrder.ctrl.dispose();
  }

  // 5) C2-1174：Claude 追随态与在途回执（editingMessage===null 护住 Frame 1、Frame 2 恢复 followMessages=true、唤醒回执且缺 turnIds 剔除旧轮 f-t2）
  {
    const id = "claude-follow-check";
    const followChanges = [];
    let wakeCount = 0;
    const fx = makeEditFixture({
      threadId: id,
      backend: "claude",
      turns: [makeTurn("f-t1", "f-u1", "第一轮", { nativeUserId: "nu-f1" }), makeTurn("f-t2", "f-u2", "第二轮", { nativeUserId: "nu-f2" })],
      onFollowMessagesChange: (_tid, follow) => followChanges.push(follow),
      onWakeEditReceipt: () => {
        wakeCount += 1;
      },
    });
    msgEditProtoMod.setEditingMessage(null);
    fx.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-f2",
      receiptId: "rcpt-f2",
      threadId: id,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: id, turnId: "f-t2", messageId: "f-u2", clientUserMessageId: "cid-f2" },
    });
    fx.liveStore.getState().ingestTurnsPatch(id, { mode: "replace", turns: fx.liveStore.getState().byThreadId[id].turns, order: ["f-t1", "f-t2"] });
    // Frame 1：仅剩 f-t1，editingMessage===null 仍须护住 f-t2
    fx.bridge.receive({
      method: "claude/history/updated",
      params: { threadId: id, thread: { id, backend: "claude", status: { type: "idle" } }, turnIds: ["f-t1"], turns: [makeTurn("f-t1", "f-u1", "第一轮")] },
    });
    assert.equal(
      fx.liveStore.getState().byThreadId[id].turns.some(t => t.id === "f-t2"),
      true,
      "回执在途即使无本地编辑框也须跳过 Frame 1 截断",
    );
    // Frame 2：不传 turnIds 验证兜底清理 + 携带匹配 clientId
    fx.bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: id,
        thread: { id, backend: "claude", status: { type: "active" } },
        turns: [
          makeTurn("f-t1", "f-u1", "第一轮", { nativeUserId: "nu-f1" }),
          makeTurn("f-t2-new", "f-u2-new", "新第二轮", { nativeUserId: "nu-f2-new", status: "inProgress", clientId: "cid-f2" }),
        ],
      },
    });
    assert.equal(followChanges.at(-1), true, "Frame 2 接替必须恢复 followMessages=true");
    assert.equal(wakeCount, 1, "Frame 2 到达须立即唤醒 resolvePending");
    assert.equal(
      fx.liveStore.getState().byThreadId[id].turns.some(t => t.id === "f-t2"),
      false,
      "缺 params.turnIds 时同样须剔除旧轮 f-t2",
    );
    fx.bridge.dispose();
    fx.ctrl.dispose();
  }

  // 6) C2-1175 & C2-1176：Codex 编辑期间忽略未确认中间分页 + 截断点在窗口外清空旧轮次并同步活跃态 + 事件触发全量重读且重复确认不清屏
  {
    const idEarly = "codex-inflight-early-return";
    let resolveEarly;
    const fxEarly = makeEditFixture({
      threadId: idEarly,
      backend: "codex",
      turns: [makeTurn("t4", "u4", "旧第4轮"), makeTurn("t5", "u5", "旧第5轮")],
      apiImpl: async (p, body) => {
        if (p === "/api/action/editMessage") {
          return await new Promise(resolve => {
            resolveEarly = () =>
              resolve({
                state: "completed",
                result: {
                  ok: true,
                  confirmed: true,
                  threadId: idEarly,
                  turnId: "t4-new",
                  clientUserMessageId: body.clientUserMessageId,
                  deliveryState: "accepted",
                },
              });
          });
        }
        if (p === "/api/read/thread") return { thread: { id: idEarly, backend: "codex", status: { type: "active" } } };
        if (p === "/api/read/history")
          return { ok: true, threadId: idEarly, nextCursor: null, data: [makeTurn("t3", "u3", "第3轮"), makeTurn("t2", "u2", "第2轮")] };
        return { ok: true };
      },
    });
    fxEarly.setActiveEdit({
      threadId: idEarly,
      turnId: "t4",
      messageId: "u4",
      text: "新第4轮",
      originalText: "第4轮",
      quotes: [],
      originalQuotes: [],
      clientUserMessageId: "cid-early",
      submitting: true,
    });
    const pEarly = fxEarly.ctrl.submitMessageEdit({ threadId: idEarly, turnId: "t4", messageId: "u4", prompt: "新第4轮", clientUserMessageId: "cid-early" });
    await Promise.resolve();
    await fxEarly.ctrl.reloadThread(idEarly);
    assert.deepEqual(
      fxEarly.liveStore.getState().byThreadId[idEarly].turns.map(t => t.id),
      ["t4", "t5"],
      "编辑在途收到未确认中间分页必须早退",
    );
    assert.equal(fxEarly.getActiveEdit()?.turnId, "t4", "未确认中间分页不得提前退出在途编辑");
    assert.equal(fxEarly.abortCalls.length, 0);
    resolveEarly();
    await pEarly;
    assert.equal(fxEarly.getActiveEdit(), null, "HTTP 确认完成后必须经单源桥接退出编辑态");
    await fxEarly.ctrl.reloadThread(idEarly);
    assert.deepEqual(
      fxEarly.liveStore.getState().byThreadId[idEarly].turns.map(t => t.id),
      ["t2", "t3", "t4-new"],
      "确认后静默重读顺序应为 [t2, t3, t4-new]",
    );
    fxEarly.bridge.dispose();
    fxEarly.ctrl.dispose();

    const idWin = "antigravity-window-out";
    const fxWin = makeEditFixture({
      threadId: idWin,
      backend: "antigravity",
      turns: [makeTurn("old-t4", "ou4", "旧4"), makeTurn("old-t5", "ou5", "旧5")],
      apiImpl: async p => {
        if (p === "/api/read/thread") return { thread: { id: idWin, backend: "antigravity", status: { type: "idle" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: idWin,
            order: ["t1", "t2-new"],
            nextCursor: null,
            data: [makeTurn("t2-new", "u2-new", "窗口外编辑新消息", { status: "inProgress", clientId: "cid-win" }), makeTurn("t1", "u1", "第一轮")],
          };
        }
        return { ok: true };
      },
    });
    fxWin.liveStore.getState().ingestThreadMeta(idWin, { lastTurnOutcome: { kind: "failed" } });
    fxWin.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-win",
      receiptId: "rcpt-win",
      threadId: idWin,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: idWin, turnId: "t2-offscreen", messageId: "u2-off", clientUserMessageId: "cid-win" },
    });
    await fxWin.ctrl.reloadThread(idWin);
    assert.deepEqual(
      fxWin.liveStore.getState().byThreadId[idWin].turns.map(t => t.id),
      ["t1", "t2-new"],
    );
    assert.equal(fxWin.liveStore.getState().byThreadId[idWin].thread.status.type, "active");
    assert.equal(fxWin.liveStore.getState().byThreadId[idWin].thread.lastTurnOutcome, null);
    fxWin.bridge.dispose();
    fxWin.ctrl.dispose();

    const idLoop = "codex-needs-full-select";
    const fxLoop = makeEditFixture({ threadId: idLoop, backend: "codex", turns: [makeTurn("stale-t4", "su4", "旧4")] });
    fxLoop.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-loop",
      receiptId: "rcpt-loop",
      threadId: idLoop,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: idLoop, turnId: "t2-missing", messageId: "u2-missing", clientUserMessageId: "cid-loop" },
    });
    fxLoop.bridge.receive({
      method: "item/updated",
      params: { threadId: idLoop, turnId: "t2-new", item: { id: "u2-new", type: "userMessage", clientId: "cid-loop", text: "新问题" } },
    });
    assert.equal(fxLoop.selectCalls.length, 1, "item/updated 遇到 needsFullSelect 必须立即触发一次 selectThread");
    assert.equal(
      fxLoop.liveStore.getState().byThreadId[idLoop].turns.some(t => t.id === "t2-new"),
      false,
      "needsFullSelect 时不得先把乱序中间帧写入正文",
    );
    const secondHandoff = fxLoop.ctrl.applyAcceptedMessageEdit({
      threadId: idLoop,
      turnId: "t2-missing",
      messageId: "u2-missing",
      prompt: "新问题",
      clientUserMessageId: "cid-loop",
      result: { ok: true, confirmed: true, threadId: idLoop, turnId: "t2-new", clientUserMessageId: "cid-loop" },
    });
    assert.equal(secondHandoff.needsFullSelect, false, "二次确认路径不得重复返回 needsFullSelect 导致二次清屏");
    fxLoop.bridge.dispose();
    fxLoop.ctrl.dispose();
  }

  // 7) C2-1178：刷新恢复只吸收一次本地回声，重连后放行外部回退
  {
    const id = "claude-reload-echo";
    const fx = makeEditFixture({
      threadId: id,
      backend: "claude",
      turns: [makeTurn("rl-t1", "rl-u1", "前序"), makeTurn("rl-t2", "rl-u2", "旧问")],
    });
    fx.ctrl.applyAcceptedMessageEdit({
      threadId: id,
      turnId: "rl-t2",
      messageId: "rl-u2",
      prompt: "刷新恢复后新问",
      clientUserMessageId: "cid-rl",
      result: { ok: true, confirmed: true, threadId: id, clientUserMessageId: "cid-rl", deliveryState: "accepted" },
    });
    fx.bridge.receive({ method: "remote/threadReverted", params: { threadId: id } });
    assert.equal(fx.selectCalls.length, 0, "刷新后恢复的编辑同样应吸收紧随其后晚到的回退回声");
    assert.equal(
      fx.liveStore.getState().byThreadId[id].turns.some(t => t.items.some(i => i.clientId === "cid-rl")),
      true,
    );
    fx.liveStore.getState().ingestTurnsPatch(id, { mode: "upsert", turns: [makeTurn("rl-t3", "rl-u3", "第三轮")] });
    fx.ctrl.applyAcceptedMessageEdit({
      threadId: id,
      turnId: "rl-t3",
      messageId: "rl-u3",
      prompt: "第三轮修改",
      clientUserMessageId: "cid-rl-2",
      result: { ok: true, confirmed: true, threadId: id, clientUserMessageId: "cid-rl-2", deliveryState: "accepted" },
    });
    fx.bridge.receive({ method: "remote/reconnected", params: { serviceConnected: true } });
    fx.bridge.receive({ method: "remote/threadReverted", params: { threadId: id } });
    assert.equal(fx.selectCalls.length, 1, "SSE 重连后旧未消费回声凭证必须失效，不得误吞外部真实回退");
    fx.bridge.dispose();
    fx.ctrl.dispose();
  }

  // 8) C2-1179：Codex 窗口外前序保留 + Claude 编辑分页首轮无 turnId 时新气泡置尾
  {
    const idCodex = "codex-r3-page-keep";
    const fxCodex = makeEditFixture({
      threadId: idCodex,
      backend: "codex",
      turns: [makeTurn("T1", "U1", "第一轮"), makeTurn("T9-stale", "U9", "残留旧轮")],
      apiImpl: async p => {
        if (p === "/api/read/thread") return { thread: { id: idCodex, backend: "codex", status: { type: "active" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: idCodex,
            nextCursor: null,
            data: [makeTurn("T2-new", "U2-new", "新第二轮", { status: "inProgress", clientId: "cid-r3-1" }), makeTurn("T1", "U1", "第一轮")],
          };
        }
        return { ok: true };
      },
    });
    fxCodex.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-r3-1",
      receiptId: "rcpt-r3-1",
      threadId: idCodex,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: idCodex, turnId: "T2-missing", messageId: "U2", clientUserMessageId: "cid-r3-1" },
    });
    await fxCodex.ctrl.reloadThread(idCodex);
    assert.deepEqual(
      fxCodex.liveStore.getState().byThreadId[idCodex].turns.map(t => t.id),
      ["T1", "T2-new"],
      "Codex cutIndex < 0 时必须保留本页合法前序轮 T1 并清理残留旧轮 T9-stale",
    );
    fxCodex.bridge.dispose();
    fxCodex.ctrl.dispose();

    const idTail = "claude-r3-tail-order";
    const fxTail = makeEditFixture({
      threadId: idTail,
      backend: "claude",
      turns: [makeTurn("T3", "U3", "旧第3轮", { nativeUserId: "nu-3" }), makeTurn("T4", "U4", "旧第4轮", { nativeUserId: "nu-4" })],
      apiImpl: async (p, body) => {
        if (p === "/api/action/editMessage") {
          return {
            state: "completed",
            result: { ok: true, confirmed: true, threadId: idTail, clientUserMessageId: body.clientUserMessageId, deliveryState: "accepted" },
          };
        }
        if (p === "/api/read/thread") return { thread: { id: idTail, backend: "claude", status: { type: "active" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: idTail,
            order: ["T1", "T2"],
            nextCursor: null,
            data: [makeTurn("T2", "U2", "第2轮", { nativeUserId: "nu-2" }), makeTurn("T1", "U1", "第1轮", { nativeUserId: "nu-1" })],
          };
        }
        return { ok: true };
      },
    });
    await fxTail.ctrl.submitMessageEdit({ threadId: idTail, turnId: "T3", messageId: "U3", prompt: "编辑后的第3轮", clientUserMessageId: "cid-tail-1" });
    await fxTail.ctrl.reloadThread(idTail);
    const tailTexts = fxTail.liveStore.getState().byThreadId[idTail].turns.map(t => t.items[0]?.text ?? t.items[0]?.content?.[0]?.text);
    assert.deepEqual(tailTexts, ["第1轮", "第2轮", "编辑后的第3轮"], "编辑分页首轮无 turnId 时，补回更早历史后新气泡必须位于末尾");
    fxTail.bridge.dispose();
    fxTail.ctrl.dispose();
  }

  // 9) C2-1180：复用同 turnId 经 item/updated 重建、editingMessage===null 回退后失败触发 selectThread、reloadThread 抛错不误删回声凭证
  {
    const idReuse = "codex-r3-reuse-via-event";
    const fxReuse = makeEditFixture({
      threadId: idReuse,
      backend: "codex",
      turns: [
        makeTurn("T1", "U1", "第一轮"),
        makeTurn("T2", "U2-old", "旧问题", {
          turnExtra: { error: { message: "旧错误" }, plan: [{ step: "旧计划", status: "completed" }] },
          extraItems: [{ id: "A2-old", type: "agentMessage", status: "completed", text: "旧回答" }],
        }),
      ],
    });
    fxReuse.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-reuse-ev",
      receiptId: "rcpt-reuse-ev",
      threadId: idReuse,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: idReuse, turnId: "T2", messageId: "U2-old", clientUserMessageId: "cid-reuse-ev" },
    });
    fxReuse.bridge.receive({
      method: "item/updated",
      params: { threadId: idReuse, turnId: "T2", item: { id: "U2-new", type: "userMessage", clientId: "cid-reuse-ev", text: "复用同ID新问题" } },
    });
    const rebuiltT2 = fxReuse.liveStore.getState().byThreadId[idReuse].turns.find(t => t.id === "T2");
    assert.equal(rebuiltT2.status, "inProgress", "复用同 turnId 经事件到达时必须重建为 inProgress");
    assert.equal(rebuiltT2.error, undefined, "不得保留旧轮 error");
    assert.equal(rebuiltT2.plan, undefined, "不得保留旧轮 plan");
    assert.deepEqual(
      rebuiltT2.items.map(i => i.id),
      ["U2-new"],
      "必须清除旧轮 U2-old 与 A2-old，仅留新 U2-new",
    );
    assert.equal(fxReuse.liveStore.getState().byThreadId[idReuse].thread.status.type, "active");
    fxReuse.bridge.dispose();
    fxReuse.ctrl.dispose();

    const idBgFail = "codex-r3-bg-revert-fail";
    let resolveBgFail;
    const fxBg = makeEditFixture({
      threadId: idBgFail,
      backend: "codex",
      turns: [makeTurn("T1", "U1", "第一轮"), makeTurn("T2", "U2", "旧第二轮")],
      apiImpl: async p => {
        if (p === "/api/action/editMessage") {
          return await new Promise(resolve => {
            resolveBgFail = resolve;
          });
        }
        return { ok: true };
      },
    });
    const bgPromise = fxBg.ctrl.submitMessageEdit({
      threadId: idBgFail,
      turnId: "T2",
      messageId: "U2",
      prompt: "将失败的新问题",
      clientUserMessageId: "cid-bg-fail",
    });
    await Promise.resolve();
    msgEditProtoMod.setEditingMessage(null);
    fxBg.bridge.receive({ method: "remote/threadReverted", params: { threadId: idBgFail } });
    assert.equal(fxBg.selectCalls.length, 0);
    resolveBgFail({ state: "failed", result: { ok: false, message: "upstream 500 error" } });
    await bgPromise;
    assert.equal(fxBg.selectCalls.length, 1, "即使 editingMessage 已为空，在途拦截过回退后失败也必须触发 selectThread 清理失效旧分支");
    fxBg.bridge.dispose();
    fxBg.ctrl.dispose();

    const idReloadErr = "claude-r3-reload-throws";
    const fxErr = makeEditFixture({
      threadId: idReloadErr,
      backend: "claude",
      turns: [makeTurn("E1", "EU1", "第一轮", { nativeUserId: "nu-e1" }), makeTurn("E2", "EU2", "旧第二轮", { nativeUserId: "nu-e2" })],
      apiImpl: async (p, body) => {
        if (p === "/api/action/editMessage") {
          return {
            state: "completed",
            result: { ok: true, confirmed: true, threadId: idReloadErr, clientUserMessageId: body.clientUserMessageId, deliveryState: "accepted" },
          };
        }
        throw new Error("network blip");
      },
    });
    await fxErr.ctrl.submitMessageEdit({
      threadId: idReloadErr,
      turnId: "E2",
      messageId: "EU2",
      prompt: "已提交但 reload 偶发报错",
      clientUserMessageId: "cid-reload-err",
      reloadThread: async () => {
        throw new Error("network blip");
      },
    });
    fxErr.bridge.receive({ method: "remote/threadReverted", params: { threadId: idReloadErr } });
    assert.equal(fxErr.selectCalls.length, 0, "reloadThread 偶发报错不得误删已提交编辑的一次性回声凭证");
    assert.equal(
      fxErr.liveStore.getState().byThreadId[idReloadErr].turns.some(t => t.items.some(i => i.clientId === "cid-reload-err")),
      true,
      "reloadThread 偶发报错后晚到回声仍须保留已确认新气泡",
    );
    fxErr.bridge.dispose();
    fxErr.ctrl.dispose();
  }
});

test("[LP-0106] UI-006 Slash 多词查询、CamelHumps 打分排序与抑制状态机（搬自 17-history-edit-handoff.case.mjs:3175,3303,3399,3433,3461）", async () => {
  const acModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
  const rules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // 1) C2-1182 & C2-1184：readSlashQuery 合法触发、15 类非法拦截、minStart、NBSP/+ /越界 cursor clamp/5000 长前缀与 >80 拦截
  assert.deepEqual(acModel.readSlashQuery("/", 1), { trigger: "/", query: "", raw: "", hasTrailingSpace: false, start: 0, end: 1 });
  assert.deepEqual(acModel.readSlashQuery("解释 /", 4), { trigger: "/", query: "", raw: "", hasTrailingSpace: false, start: 3, end: 4 });
  assert.deepEqual(acModel.readSlashQuery("/open ", 6), { trigger: "/", query: "open", raw: "open ", hasTrailingSpace: true, start: 0, end: 6 });
  assert.deepEqual(acModel.readSlashQuery("/open item", 10), {
    trigger: "/",
    query: "open item",
    raw: "open item",
    hasTrailingSpace: false,
    start: 0,
    end: 10,
  });
  assert.deepEqual(acModel.readSlashQuery("/openItem", 9), { trigger: "/", query: "openitem", raw: "openItem", hasTrailingSpace: false, start: 0, end: 9 });
  assert.deepEqual(acModel.readSlashQuery("/plugin:open-item", 17), {
    trigger: "/",
    query: "plugin:open-item",
    raw: "plugin:open-item",
    hasTrailingSpace: false,
    start: 0,
    end: 17,
  });
  assert.deepEqual(acModel.readSlashQuery("/提示词 优化", 7), {
    trigger: "/",
    query: "提示词 优化",
    raw: "提示词 优化",
    hasTrailingSpace: false,
    start: 0,
    end: 7,
  });
  assert.deepEqual(acModel.readSlashQuery("请帮我 /open item 然后继续", 14), {
    trigger: "/",
    query: "open item",
    raw: "open item",
    hasTrailingSpace: false,
    start: 4,
    end: 14,
  });
  for (const invalid of [
    "/ ",
    "1 / 2",
    "A / B",
    "/open  ",
    "/open  item",
    "/open\nitem",
    "/usr/local/bin",
    "/review src/app.js",
    "docs/open item",
    "https://a.com/open",
    "/open, hello",
    "/open（说明）",
    "/open?",
    `/${"a".repeat(81)}`,
    "/a b c d e f g h i",
  ]) {
    assert.equal(acModel.readSlashQuery(invalid, invalid.length), null, `不应触发 Slash 查询: ${JSON.stringify(invalid)}`);
  }
  assert.equal(acModel.readSlashQuery("/open item", 1, 5), null, "非折叠选区不触发");
  assert.equal(acModel.readSlashQuery("/old item", 9, 9, 5), null, "不得跨内联标签匹配芯片前的 /old");
  assert.deepEqual(acModel.readSlashQuery("前文/open item", 12, 12, 2), {
    trigger: "/",
    query: "open item",
    raw: "open item",
    hasTrailingSpace: false,
    start: 2,
    end: 12,
  });
  // C2-1184：NBSP、+、cursor 越界 clamp、5000 长前缀 O(1) 与超 80 字符拒绝
  assert.deepEqual(acModel.readSlashQuery("/open\u00A0item", 10), {
    trigger: "/",
    query: "open item",
    raw: "open item",
    hasTrailingSpace: false,
    start: 0,
    end: 10,
  });
  assert.deepEqual(acModel.readSlashQuery("/open\u00A0", 6), { trigger: "/", query: "open", raw: "open ", hasTrailingSpace: true, start: 0, end: 6 });
  assert.deepEqual(acModel.readSlashQuery("/c++", 4), { trigger: "/", query: "c++", raw: "c++", hasTrailingSpace: false, start: 0, end: 4 });
  assert.deepEqual(acModel.readSlashQuery("/open-item ", 12, 12), {
    trigger: "/",
    query: "open-item",
    raw: "open-item ",
    hasTrailingSpace: true,
    start: 0,
    end: 11,
  });
  const longLead = `${"x".repeat(5000)} /open item`;
  assert.deepEqual(acModel.readSlashQuery(longLead, longLead.length), {
    trigger: "/",
    query: "open item",
    raw: "open item",
    hasTrailingSpace: false,
    start: 5001,
    end: 5011,
  });
  assert.equal(acModel.readSlashQuery(`${"x".repeat(5000)} /${"a".repeat(81)}`, 5083), null);

  // 2) C2-1182 & C2-1183：React filterSlashAutocompleteItems 必须复用 scoreSlashCandidate 实现 CamelHumps/多词/缩写/命名空间/内置命令排序
  const slashItems = [
    { id: "s1", kind: "skill", name: "alpha-helper", displayName: "Alpha Helper", description: "Shortcut to open item view" },
    { id: "s2", kind: "skill", name: "open-item-details", displayName: "Open Item Details", description: "Inspect item details" },
    { id: "s3", kind: "skill", name: "open-item", displayName: "Open Item", description: "Open target item" },
    { id: "s4", kind: "skill", name: "create-readme", displayName: "Create Readme", description: "Create a README.md file for the project" },
    {
      id: "s5",
      kind: "skill",
      name: "superpowers:systematic-debugging",
      displayName: "Superpowers: Systematic Debugging",
      description: "Systematic debugging workflow",
    },
    { id: "promptOptimize", kind: "command", name: "prompt-optimize", displayName: "提示词优化", description: "优化当前输入提示词" },
  ];
  for (const input of ["open item", "openItem", "openitem", "op it", "oi", "opit"]) {
    const filtered = acModel.filterSlashAutocompleteItems(slashItems, input);
    const names = filtered.skills.map(s => s.name);
    assert.equal(names[0], "open-item", `输入 ${input} 时 Open Item 必须排首位，实际为 ${JSON.stringify(names)}`);
    assert.equal(names[1], "open-item-details", `输入 ${input} 时 Open Item Details 应排第二，实际为 ${JSON.stringify(names)}`);
  }
  assert.equal(acModel.filterSlashAutocompleteItems(slashItems, "superpowers debug").skills[0]?.name, "superpowers:systematic-debugging");
  assert.equal(acModel.filterSlashAutocompleteItems(slashItems, "ssd").skills[0]?.name, "superpowers:systematic-debugging");
  for (const cmdQuery of ["prompt optimize", "promptOptimize", "promptoptimize"]) {
    const filtered = acModel.filterSlashAutocompleteItems(slashItems, cmdQuery);
    assert.deepEqual(
      filtered.commands.map(c => c.id),
      ["promptOptimize"],
      `内置命令应命中 ${cmdQuery}`,
    );
  }

  // 3) C2-1185：scoreSlashField / scoreSlashDescription DP 最优性、词首高于词中、Unicode 词界与保底 >= 2000
  assert.equal(rules.scoreSlashField("a-bx-x-b-c", "a b c"), 31790);
  const t0 = performance.now();
  assert.ok(rules.scoreSlashField("x-a-".repeat(24) + "end", "a-".repeat(12).slice(0, -1)) >= 2000);
  assert.ok(performance.now() - t0 < 50);
  assert.ok(rules.scoreSlashField("my-app-my-api", "ma") > 24000);
  assert.ok(rules.scoreSlashField("open-item-xray-o-item-xray", "oix") > 24000);
  assert.ok(rules.scoreSlashField("bitem-item", "item") > 35000);
  assert.ok(rules.scoreSlashField("copilot-open", "op") > 35000);
  assert.ok(rules.scoreSlashField("v2api", "v a") > 0 && rules.scoreSlashField("v2api", "va") > 0);
  assert.ok(rules.scoreSlashField("HTTP2Server", "h2s") > 0);
  assert.ok(rules.scoreSlashField("gpt5codex", "gpt c") > 0);
  assert.equal(rules.scoreSlashField("überTest", "b"), rules.scoreSlashField("uberTest", "b"));
  assert.equal(rules.scoreSlashField("open-item", "-"), 0);
  assert.equal(rules.scoreSlashDescription("Create a README.md file.", "."), 0);
  assert.ok(rules.scoreSlashField("open-item-view", "op it") > rules.scoreSlashField("foo-opit", "op it"));
  const farGapTarget = `open-${"mid-".repeat(85)}item`;
  assert.ok(rules.scoreSlashField(farGapTarget, "open item") >= 2000);
  assert.ok(rules.scoreSlashField(farGapTarget, "oi") >= 2000);

  // 4) C2-1183 & C2-1186：evaluateSlashSuppression & recordSlashSuppression 完整抑制状态机（前文补字重定位、光标移入命令名内部、多条共存、ArrowLeft 与逗号退格）
  let sup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  let r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf("请帮我 /open-item 123")), { promptText: "请帮我 /open-item 123", scope: "s1" });
  assert.equal(r.blocked, true);
  sup = r.nextSuppressed;
  r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(" /open-item\u00A0123")), { promptText: " /open-item\u00A0123", scope: "s1" });
  assert.equal(r.blocked, true);
  r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(" /open-item 123", 7)), { promptText: " /open-item 123", scope: "s1" });
  assert.equal(r.blocked, false);
  assert.ok(r.nextSuppressed);
  sup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  sup = rules.recordSlashSuppression(sup, { reason: "committed", start: 15, prefix: "/create-readme ", scope: "s1" });
  sup = rules.recordSlashSuppression(sup, { reason: "escaped", start: 34, queryRaw: "foo", scope: "s1" });
  const multiText = "/open-item 123 /create-readme 456 /foo";
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 14)), { promptText: multiText, scope: "s1" }).blocked, true);
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 33)), { promptText: multiText, scope: "s1" }).blocked, true);
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 38)), { promptText: multiText, scope: "s1" }).blocked, true);
  const escOnly = { reason: "escaped", start: 0, queryRaw: "open", scope: "s1" };
  r = rules.evaluateSlashSuppression(escOnly, rules.readSlashQuery(promptOf("/open", 4)), { promptText: "/open", scope: "s1" });
  assert.equal(r.blocked, true);
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open,")), { promptText: "/open,", scope: "s1" });
  assert.ok(r.nextSuppressed);
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open")), { promptText: "/open", scope: "s1" });
  assert.equal(r.blocked, true);
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/ope")), { promptText: "/ope", scope: "s1" });
  assert.equal(r.blocked, false);
  assert.equal(r.nextSuppressed, null);
});

/* ============================================================================
 * LPK-runtime-p1-01：LP-0034 / LP-0045 / LP-0046 / LP-0158 / LP-0224 / LP-0432 / LP-0722 / LP-0811
 * ========================================================================== */

function makeRuntimeP1Storage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    data: map,
    get length() {
      return map.size;
    },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  };
}

function makeValidSharedSnapshot(overrides = {}) {
  const baseSettings = {
    conversationWidth: 950,
    projectThreadLimit: 5,
    sessionTypes: { codex: true, claude: false, antigravity: false },
    sessionInstances: null,
    sessionFilter: "all",
    sidebar: { mode: "project", prioritySort: "default", showPinned: false },
    newChat: {},
    notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    sendShortcut: "ctrl_enter",
    sessionSendMode: "queue",
  };
  return {
    revision: 1,
    epoch: "ep-1",
    instanceRevision: 1,
    stored: {},
    ...overrides,
    settings: { ...baseSettings, ...(overrides.settings ?? {}) },
  };
}

const RUNTIME_P1_WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const readWorkspaceRuntimeFile = rel => fs.readFileSync(path.join(RUNTIME_P1_WORKTREE_ROOT, rel), "utf8");

test("[LP-0034] 独立客户端角标去重与排除运行中、后台 60s 轻量轮询共享合并与陈旧丢弃、最近 8 日历分组（搬运 02-attachments-fast-usage:513,536,562,1351,1400）", async () => {
  const listState = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  // 1) C2-0181：独立客户端角标按未读主会话去重（旧用例 02-attachments-fast-usage:513）
  const mainItem = { id: "codex-a", hasUnreadTurn: true };
  const dedupVal = {
    recent: [
      mainItem,
      { id: "claude-b", hasUnreadTurn: true },
      { id: "side", hasUnreadTurn: true },
      { id: "agent", threadSource: "subagent", hasUnreadTurn: true },
      { id: "child", parentThreadId: "codex-a", hasUnreadTurn: true },
      { id: "archived", archived: true, hasUnreadTurn: true },
      { id: "read", hasUnreadTurn: false, priority: { attentionState: "unread" } },
    ],
    pinnedThreads: [mainItem],
    projects: [{ threads: [mainItem, { id: "only-project", hasUnreadTurn: true }] }],
    sideThreadIds: ["side"],
  };
  assert.equal(listState.clientUnreadThreadCount(dedupVal), 3);
  dedupVal.recent[1].hasUnreadTurn = false;
  assert.equal(listState.clientUnreadThreadCount(dedupVal), 2);
  assert.equal(listState.clientUnreadThreadCount(null), 0);

  // 2) C2-0182：排除执行中会话与显式 idle 优先（旧用例 02-attachments-fast-usage:536）
  const activeVal = {
    pinnedThreads: [],
    projects: [],
    recent: [
      { id: "idle-unread", hasUnreadTurn: true },
      { id: "priority-running", hasUnreadTurn: true, priority: { attentionState: "unread", active: true } },
      { id: "status-running", hasUnreadTurn: true, status: { type: "inProgress" } },
      { id: "waiting-reply", hasUnreadTurn: true, status: { type: "waiting" } },
      { id: "side-running", hasUnreadTurn: true, sideThreadAttention: { active: true } },
      { id: "explicit-idle", hasUnreadTurn: true, status: { type: "active" }, priority: { attentionState: "unread", active: false } },
    ],
  };
  assert.equal(listState.clientUnreadThreadCount(activeVal), 2, "执行中会话不计入，明确的 idle 优先于旧 status");
  activeVal.recent[0].priority = { attentionState: "unread", active: true };
  assert.equal(listState.clientUnreadThreadCount(activeVal), 1, "未读会话开始执行后立即减少角标");
  activeVal.recent[0].priority.active = false;
  assert.equal(listState.clientUnreadThreadCount(activeVal), 2, "执行结束后仍按原未读标记恢复计数");

  // 3) C2-0183：后台角标共享在途请求、合并后续刷新、lightweight:true 且不替换侧栏对象（旧用例 02-attachments-fast-usage:562）
  const makeBadgeEnv = () => {
    const requests = [];
    const counts = [];
    const intervals = [];
    let hidden = true;
    let deviceId = "dev-badge-1";
    let scope = "scope-badge-1";
    let badgeAvailable = true;
    const sbStore = sidebarStoreMod.createSidebarStore();
    sbStore.getState().setScope(scope);
    const sessStore = sessionStoreMod.useSessionStore;
    sessStore.getState().reset();
    const initialSidebar = { projects: [], threads: [], pinned: [], nextCursor: null, hasMore: false };
    sessStore.getState().syncFromCoreState({ deviceId, sidebar: initialSidebar });
    const ctrl = sidebarCtrlMod.createSidebarController({
      sidebarStore: sbStore,
      sessionStore: sessStore,
      isDocumentHidden: () => hidden,
      isUnreadBadgeAvailable: () => badgeAvailable,
      onUnreadBadgeSync: n => counts.push(n),
      setIntervalFn: (fn, delay) => {
        const entry = { fn, delay, cleared: false };
        intervals.push(entry);
        return entry;
      },
      clearIntervalFn: id => {
        if (id && typeof id === "object") id.cleared = true;
      },
      transport: {
        getDeviceId: () => deviceId,
        getScope: () => scope,
        getEnabledInstanceIds: () => ["codex:local"],
        request: (reqPath, opts) =>
          new Promise((resolve, reject) => {
            requests.push({ reqPath, payload: opts?.body, signal: opts?.signal, resourcePriority: opts?.resourcePriority, resolve, reject });
          }),
        action: async () => ({ ok: true }),
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    return {
      ctrl,
      sbStore,
      sessStore,
      initialSidebar,
      requests,
      counts,
      intervals,
      setHidden: v => (hidden = v),
      setDevice: (d, s) => {
        deviceId = d;
        scope = s;
      },
      setBadgeAvailable: v => (badgeAvailable = v),
    };
  };

  const env = makeBadgeEnv();
  assert.equal(typeof env.ctrl.refreshUnreadBadge, "function", "sidebarController 必须暴露 refreshUnreadBadge");
  const first = env.ctrl.refreshUnreadBadge();
  const second = env.ctrl.refreshUnreadBadge();
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].payload.lightweight, true);
  assert.equal(env.requests[0].resourcePriority, "background");
  env.requests[0].resolve({ recent: [{ id: "a", hasUnreadTurn: true }], pinnedThreads: [], projects: [] });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(env.requests.length, 2, "在途期间的第二次刷新必须合并并在首包后补发一次");
  env.requests[1].resolve({ recent: [], pinnedThreads: [], projects: [] });
  await Promise.all([first, second]);
  assert.deepEqual(env.counts, [1, 0]);
  assert.equal(env.sessStore.getState().sidebar, env.initialSidebar, "后台角标读取不得替换主侧栏快照对象");

  // 4) 授权切换 / 回到前台拒绝旧结果，网络错误不伪造清零（旧用例 02-attachments-fast-usage:579）
  for (const reason of ["authorization", "visible", "network"]) {
    const sub = makeBadgeEnv();
    const op = sub.ctrl.refreshUnreadBadge();
    if (reason === "authorization") sub.setDevice("dev-badge-2", "scope-badge-2");
    if (reason === "visible") sub.setHidden(false);
    if (reason === "network") sub.requests[0].reject(new Error("暂时离线"));
    else sub.requests[0].resolve({ recent: [{ id: "stale", hasUnreadTurn: true }], pinnedThreads: [], projects: [] });
    await op;
    assert.deepEqual(sub.counts, [], `reason=${reason} 时不得更新或伪造清零角标`);
    sub.ctrl.dispose();
  }

  // 5) 60s 轻量轮询、停止清零与迟到拒绝、普通网页无后台轮询（旧用例 02-attachments-fast-usage:596）
  const pollEnv = makeBadgeEnv();
  pollEnv.ctrl.startUnreadBadgePolling();
  assert.equal(pollEnv.intervals[0].delay, 60_000);
  assert.equal(pollEnv.requests.length, 1);
  assert.equal(pollEnv.requests[0].payload.lightweight, true);
  pollEnv.ctrl.stopUnreadBadgePolling(true);
  assert.equal(pollEnv.requests[0].signal.aborted, true);
  pollEnv.requests[0].resolve({ recent: [{ id: "late", hasUnreadTurn: true }], pinnedThreads: [], projects: [] });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(pollEnv.counts, [0]);
  pollEnv.setBadgeAvailable(false);
  await pollEnv.ctrl.refreshUnreadBadge();
  pollEnv.ctrl.startUnreadBadgePolling();
  assert.equal(pollEnv.requests.length, 1, "普通网页没有新增后台查询");
  assert.equal(pollEnv.intervals.length, 1);
  pollEnv.ctrl.dispose();
  env.ctrl.dispose();

  // 6) 生产运行时接线：useWorkspaceRuntime.ts 经 handleWorkspaceVisibilityChange 隐藏态启动 startUnreadBadgePolling，回前台停轮询并同步角标
  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(
    runtimeSrc,
    /export function handleWorkspaceVisibilityChange\([\s\S]{0,700}deps\.sidebar\.startUnreadBadgePolling\s*\([\s\S]{0,400}deps\.sidebar\.syncUnreadBadge\s*\(/,
    "handleWorkspaceVisibilityChange 切后台必须启动 startUnreadBadgePolling、回前台必须同步 syncUnreadBadge",
  );
  assert.match(
    runtimeSrc,
    /handleWorkspaceVisibilityChange\(\s*hidden\s*,\s*\{[\s\S]{0,200}sidebar:\s*controllers\.sidebar/,
    "useWorkspaceRuntime 必须将 controllers.sidebar 接入 handleWorkspaceVisibilityChange",
  );

  // 7) C2-0194 & C2-0196：原生活动时间排序与 8 个日历分组（旧用例 02-attachments-fast-usage:1351,1400）
  const now1 = new Date(2026, 10, 15, 20, 45).getTime();
  const rows = [
    { id: "old", recencyAt: new Date(2026, 9, 22, 18).getTime(), updatedAt: new Date(2026, 9, 22, 18).getTime() },
    { id: "recent", recencyAt: new Date(2026, 10, 14, 18).getTime(), updatedAt: new Date(2026, 10, 14, 18).getTime() },
    { id: "current", recencyAt: now1 - 60_000, updatedAt: now1 - 60_000 },
  ];
  const order = () => [...rows].sort((l, r) => listState.sidebarUpdatedAt(r) - listState.sidebarUpdatedAt(l)).map(i => i.id);
  assert.deepEqual(order(), ["current", "recent", "old"]);
  for (const row of [rows[1], rows[0]]) {
    row.updatedAt = now1 + 1_000;
    row.hasUnreadTurn = false;
    row.status = { type: "idle" };
  }
  assert.deepEqual(order(), ["current", "recent", "old"]);
  const groups1 = listState.sidebarRecentDateGroups(rows, now1);
  assert.deepEqual(
    groups1.find(g => g.key === "today").items.map(i => i.id),
    ["current"],
  );
  assert.deepEqual(
    groups1.find(g => g.key === "yesterday").items.map(i => i.id),
    ["recent"],
  );
  assert.deepEqual(
    groups1.find(g => g.key === "history").items.map(i => i.id),
    ["old"],
  );

  const now2 = new Date(2026, 10, 15, 12, 0, 0);
  const eightDayItems = Array.from({ length: 8 }, (_, offset) => {
    const d = new Date(now2);
    d.setDate(d.getDate() - offset);
    return { id: `day-${offset}`, updatedAt: d.getTime() };
  });
  const tenDaysAgo = new Date(now2);
  tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);
  eightDayItems.push({ id: "history", updatedAt: tenDaysAgo.getTime() });
  const groups8 = listState.sidebarRecentDateGroups(eightDayItems, now2.getTime());
  assert.deepEqual(
    groups8.map(g => g.label),
    ["今天", "昨天", "前天", "星期四", "星期三", "星期二", "星期一", "历史"],
  );
  assert.deepEqual(
    groups8.map(g => g.items.map(i => i.id)),
    [["day-0"], ["day-1"], ["day-2"], ["day-3"], ["day-4"], ["day-5"], ["day-6"], ["day-7", "history"]],
  );
});

test("[LP-0045] 页面离开时 loadSidebar 直接短路零请求，隐藏态停止连接轮询，被动唤醒 passiveSettled 同步侧栏与实时池（搬运 15-streaming:1245,3142）", async () => {
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  // 1) C2-1118：getPageLeaving()=true 时 sidebarController.loadSidebar 必须短路零请求
  let sidebarApiCalls = 0;
  const sbStore = sidebarStoreMod.createSidebarStore();
  sbStore.getState().setScope("dev-leave");
  const sessStore = sessionStoreMod.useSessionStore;
  sessStore.getState().reset();
  const ctrl = sidebarCtrlMod.createSidebarController({
    sidebarStore: sbStore,
    sessionStore: sessStore,
    isDocumentHidden: () => false,
    transport: {
      getDeviceId: () => "dev-leave",
      getScope: () => "dev-leave",
      request: async () => {
        sidebarApiCalls += 1;
        return { recent: [], projects: [], pinnedThreads: [] };
      },
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  const prevLeaving = coreStateMod.getPageLeaving();
  coreStateMod.setPageLeaving(true);
  try {
    await ctrl.loadSidebar({ fresh: true });
    assert.equal(sidebarApiCalls, 0, "页面离开时 loadSidebar 必须直接短路发出 0 个请求");
  } finally {
    coreStateMod.setPageLeaving(prevLeaving);
    ctrl.dispose();
  }

  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(runtimeSrc, /createSidebarController\(\{[\s\S]*?\bisPageLeaving\s*:/, "useWorkspaceRuntime 创建 sidebarController 必须传入 isPageLeaving");

  // 2) C2-1132：Antigravity 被动唤醒 thread/status/changed(passiveSettled: true) 同步侧栏 idle/未读并清 5s 已读抑制窗
  const live = createThreadLiveStore();
  const receipt = createReceiptStore();
  const sb2 = sidebarStoreMod.createSidebarStore();
  const sess2 = sessionStoreMod.useSessionStore;
  sess2.getState().reset();
  sess2.getState().syncFromCoreState({
    selectedThreadId: "other-thread",
    sidebar: { threads: [{ id: "antigravity-p1", title: "AGY", hasUnreadTurn: false, status: { type: "active" } }], pinned: [], projects: [] },
  });
  sb2.getState().beginReadRefreshSuppression("antigravity-p1");
  assert.equal(sb2.getState().isReadRefreshSuppressed("antigravity-p1"), true);
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb2,
    sessionStore: sess2,
    isDocumentHidden: () => false,
  });
  bridge.receive({
    method: "thread/status/changed",
    params: { threadId: "antigravity-p1", status: { type: "idle" }, passiveSettled: true },
  });
  assert.equal(sb2.getState().isReadRefreshSuppressed("antigravity-p1"), false, "passiveSettled=true 必须清除 5s 已读抑制窗");
  assert.equal(sess2.getState().sidebar.threads[0].hasUnreadTurn, true, "后台会话 passiveSettled 回 idle 必须写回未读");
  assert.deepEqual(live.getState().byThreadId["antigravity-p1"].status, { type: "idle" });
  sb2.getState().dispose();
});

test("[LP-0046] 自动命名后台失败与待核对静默不弹 Toast、完成静默刷新并重载命中会话、仅 manual:true 失败提示一次（搬运 16-ws:1443）", async () => {
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const notices = [];
  let sidebarRefreshes = 0;
  let reloads = 0;
  const activeThreadId = "thread-active";
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: createThreadLiveStore(),
    receiptStore: createReceiptStore(),
    onNotice: (message, isError = false) => notices.push({ message, isError }),
    onScheduleSidebarRefresh: () => {
      sidebarRefreshes += 1;
    },
    onConversationNaming: params => {
      if (params.state === "completed" && typeof params.threadId === "string" && params.threadId === activeThreadId) {
        reloads += 1;
      }
    },
  });

  bridge.receive({
    method: "remote/conversationNaming",
    params: { state: "failed", threadId: "thread-active", message: "自动命名未完成：命名结果为空或包含换行、格式字符" },
  });
  bridge.receive({
    method: "remote/conversationNaming",
    params: { state: "failed", manual: false, threadId: "thread-active", message: "自动命名未完成：超时" },
  });
  bridge.receive({
    method: "remote/conversationNaming",
    params: { state: "unknown", manual: false, threadId: "thread-active", message: "自动命名未完成：断流" },
  });
  assert.deepEqual(notices, [], "后台自动命名失败与待核对不得弹出全局 Toast 提醒用户");
  assert.equal(sidebarRefreshes, 0);
  assert.equal(reloads, 0);

  bridge.receive({ method: "remote/conversationNaming", params: { state: "completed", threadId: "thread-other", title: "其他会话标题" } });
  assert.equal(sidebarRefreshes, 1, "其他会话完成命名应静默刷新侧栏");
  assert.equal(reloads, 0, "非当前会话完成命名不应触发当前会话重载");
  bridge.receive({ method: "remote/conversationNaming", params: { state: "completed", threadId: "thread-active", title: "修复 <br> 表格换行" } });
  assert.equal(sidebarRefreshes, 2, "当前会话完成命名应静默刷新侧栏");
  assert.equal(reloads, 1, "当前会话完成命名应静默刷新当前会话标题");
  assert.deepEqual(notices, [], "自动命名完成静默更新不应弹出 Toast");

  bridge.receive({
    method: "remote/conversationNaming",
    params: { state: "failed", manual: true, threadId: "thread-active", message: "重新生成标题未完成：命名模型不可用" },
  });
  bridge.receive({ method: "remote/conversationNaming", params: { state: "unknown", manual: true, threadId: "thread-active" } });
  assert.deepEqual(notices, [
    { message: "重新生成标题未完成：命名模型不可用", isError: true },
    { message: "重新生成标题未完成，请检查会话命名设置。", isError: true },
  ]);

  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(runtimeSrc, /createWorkspaceEventsBridge\(\{[\s\S]*?\bonConversationNaming\s*:/, "useWorkspaceRuntime 必须接入 onConversationNaming");
});

test("[LP-0158] page-lifecycle 恢复可见时经 registerSessionLifecycleHooks 对齐星轨彗星相位且跳过隐藏态与无关动画", async () => {
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(
    runtimeSrc,
    /registerSessionLifecycleHooks\(\{[\s\S]*?\bsyncSessionActiveAnimations\s*:\s*sessionLifecycleHooks\.syncSessionActiveAnimations/,
    "useWorkspaceRuntime 必须登记 syncSessionActiveAnimations",
  );

  const orbitAnim = { animationName: "session-active-orbit", playState: "running", timeline: { currentTime: 500 }, startTime: 320 };
  const haloAnim = { animationName: "session-active-halo", playState: "running", timeline: { currentTime: 500 }, startTime: 410 };
  const unrelatedAnim = { animationName: "pulse-other", playState: "running", timeline: { currentTime: 500 }, startTime: 222 };
  const fakeDoc = {
    hidden: false,
    documentElement: { getAttribute: attr => (attr === "data-page-hidden" ? "true" : null), dataset: { pageHidden: "true" } },
    querySelectorAll: () => [{ getAnimations: () => [orbitAnim, haloAnim, unrelatedAnim] }],
  };
  const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({});
  // 隐藏态（data-page-hidden=true）不干预
  hooks.syncSessionActiveAnimations(fakeDoc);
  assert.equal(orbitAnim.startTime, 320);
  // 解除隐藏后对齐星轨彗星 startTime=0，不触碰无关动画
  fakeDoc.documentElement.getAttribute = () => "false";
  fakeDoc.documentElement.dataset.pageHidden = "false";
  hooks.syncSessionActiveAnimations(fakeDoc);
  assert.equal(orbitAnim.startTime, 0);
  assert.equal(haloAnim.startTime, 0);
  assert.equal(unrelatedAnim.startTime, 222);
});

test("[LP-0224] 共享设置瞬时失联不擦盘、多标签页 storage 同步含 data-page-hidden 守卫、在途快速连点与反向切换不丢序（搬运 priority-sort:1207）", async () => {
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");

  // 1) 共享设置瞬时 ready=false 不擦除 localStorage 持久化顺序，恢复 ready=true 回到演进序
  let clockMs = 1000;
  const storage = makeRuntimeP1Storage();
  const baseIds = ["t1", "t2", "t3", "t4", "t5", "t6"];
  const pendingInit = new Map([
    ["t1", false],
    ["t2", true],
    ["t3", true],
    ["t4", true],
    ["t5", false],
    ["t6", true],
  ]);
  const tabA = sidebarStoreMod.createSidebarStore({ localStorage: storage, now: () => clockMs });
  tabA.getState().syncSharedPreferences({ scope: "scope-224", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  tabA.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingInit });
  const pendingNext = new Map([
    ["t1", false],
    ["t2", false],
    ["t3", true],
    ["t4", true],
    ["t5", true],
    ["t6", true],
  ]);
  tabA.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingNext });
  clockMs += 3_000;
  const afterDemote = tabA.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingNext });
  assert.deepEqual(afterDemote.order, ["t5", "t3", "t4", "t6", "t2", "t1"]);

  tabA.getState().syncSharedPreferences({ scope: "scope-224", epoch: "ep-1", ready: false, sidebar: { prioritySort: "default" } });
  assert.equal([...storage.data.keys()].filter(k => k.includes("priority")).length, 1, "共享设置瞬时未就绪不得擦除 localStorage 持久化排序");
  tabA.getState().syncSharedPreferences({ scope: "scope-224", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  assert.deepEqual(tabA.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingNext }).order, ["t5", "t3", "t4", "t6", "t2", "t1"]);

  // 2) 多标签页 storage 同步：监听 window storage 并尊重 data-page-hidden="true"，统一经 installSidebarPrioritySortSync 收口并删除废弃旧函数（OPT-052）
  assert.equal(
    sidebarStoreMod.installSidebarPriorityStorageSync,
    undefined,
    "生产零调用的废弃函数 installSidebarPriorityStorageSync 必须删除，严禁新旧双轨并存",
  );
  const tabB = sidebarStoreMod.createSidebarStore({ localStorage: storage, now: () => clockMs });
  tabB.getState().syncSharedPreferences({ scope: "scope-224", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  const storageListeners = [];
  const fakeWin = {
    addEventListener: (type, fn) => {
      if (type === "storage") storageListeners.push(fn);
    },
    removeEventListener: (type, fn) => {
      const idx = storageListeners.indexOf(fn);
      if (idx >= 0) storageListeners.splice(idx, 1);
    },
  };
  const fakeDoc = {
    hidden: false,
    documentElement: { getAttribute: attr => (attr === "data-page-hidden" ? "true" : null), dataset: { pageHidden: "true" } },
  };
  const key = `${sidebarStoreMod.PRIORITY_STATUS_SORT_STORAGE_PREFIX}${encodeURIComponent("scope-224")}`;
  // tabA 激活 t1 写入新序
  const pendingT1 = new Map([
    ["t1", true],
    ["t2", false],
    ["t3", true],
    ["t4", true],
    ["t5", true],
    ["t6", true],
  ]);
  const resA = tabA.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingT1 });
  assert.deepEqual(resA.order, ["t1", "t5", "t3", "t4", "t6", "t2"]);
  const rawFromA = storage.getItem(key);

  // 验证唯一生产入口 installSidebarPrioritySortSync 尊重 data-page-hidden="true"，回到前台后仅投影 1 次
  const stopUnifiedSync = sidebarListProtocolMod.installSidebarPrioritySortSync({ win: fakeWin, doc: fakeDoc, sidebarStore: tabB });
  assert.equal(storageListeners.length, 1, "统一优先序同步入口只能注册 1 个 storage 监听器");
  storageListeners[0]({ key, newValue: rawFromA });
  assert.equal(tabB.getState().priorityStatusOrder, null, "data-page-hidden=true 隐藏态收到 storage 事件不应直接写入前台内存态");
  fakeDoc.documentElement.getAttribute = () => "false";
  fakeDoc.documentElement.dataset.pageHidden = "false";
  const revBeforeUnified = tabB.getState().revision;
  storageListeners[0]({ key, newValue: rawFromA });
  assert.equal(tabB.getState().revision, revBeforeUnified + 1, "统一入口单次 storage 事件应只投影 sidebarStore 一次");
  assert.deepEqual(tabB.getState().evaluatePriorityStatusOrder({ baseIds, pendingById: pendingT1 }).order, ["t1", "t5", "t3", "t4", "t6", "t2"]);
  stopUnifiedSync();

  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(
    runtimeSrc,
    /\binstallSidebarPrioritySortSync\s*\(\s*\{[\s\S]*?sidebarStore:\s*workspaceStores\.sidebar/,
    "useWorkspaceRuntime 必须经单一 installSidebarPrioritySortSync 入口同步 sidebarStore",
  );
  assert.doesNotMatch(runtimeSrc, /\binstallSidebarPriorityStorageSync\s*\(/, "useWorkspaceRuntime 不得双挂 installSidebarPriorityStorageSync");

  // 3) 在途快速连点与反向切换竞态：双击同项去重、反向切回排队第 2 次写入、连点两次置顶依次提交 true/false
  const pendingWrites = [];
  const raceStore = sidebarStoreMod.createSidebarStore({ localStorage: storage });
  raceStore.getState().syncSharedPreferences({ scope: "scope-race", epoch: "ep-r", ready: true, sidebar: { prioritySort: "default", showPinned: false } });
  const raceCtrl = sidebarCtrlMod.createSidebarController({
    sidebarStore: raceStore,
    isBackendConnected: () => true,
    saveSharedSettings: patch =>
      new Promise(resolve => {
        pendingWrites.push({ patch: structuredClone(patch), resolve });
      }),
    transport: {
      getDeviceId: () => "scope-race",
      getScope: () => "scope-race",
      getConnected: () => true,
      request: async () => ({ ok: true }),
      action: async () => ({ ok: true }),
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });
  const p1 = raceCtrl.setPrioritySort("status");
  const p2 = raceCtrl.setPrioritySort("status");
  assert.equal(pendingWrites.length, 1);
  assert.deepEqual(pendingWrites[0].patch, { sidebar: { prioritySort: "status" } });
  const p3 = raceCtrl.setPrioritySort("default");
  assert.equal(pendingWrites.length, 2);
  assert.deepEqual(pendingWrites[1].patch, { sidebar: { prioritySort: "default" } });
  const p4 = raceCtrl.toggleShowPinned();
  const p5 = raceCtrl.toggleShowPinned();
  assert.equal(pendingWrites.length, 4);
  assert.deepEqual(pendingWrites[2].patch, { sidebar: { showPinned: true } });
  assert.deepEqual(pendingWrites[3].patch, { sidebar: { showPinned: false } });
  for (const w of pendingWrites) w.resolve();
  await Promise.all([p1, p2, p3, p4, p5]);
  raceCtrl.dispose();
  tabA.getState().dispose();
  tabB.getState().dispose();
});

test("[LP-0432] 常规页修改会话缓存数时生产 settingsRuntimeBridge 必须注入 pruneLiveThreadStores 并保护当前选中会话裁剪空闲缓存", async () => {
  const runtimeAst = parseTsxFile(runtimeFilePath);
  const generalAst = parseTsxFile(path.resolve("apps/elves-workspace/src/pages/settings/general/GeneralSection.tsx"));
  const hostActionsProp = findAstNodes(
    runtimeAst.program,
    n => n.type === "Property" && n.key?.type === "Identifier" && n.key.name === "hostActions" && unwrapTsExpr(n.value)?.type === "ObjectExpression",
  ).find(prop => Boolean(getObjProp(unwrapTsExpr(prop.value), "pruneLiveThreadStores")));
  assert.ok(hostActionsProp, "useWorkspaceRuntime 构造 settingsRuntimeBridge.hostActions 必须注入 pruneLiveThreadStores，不得落入空桩");
  const pruneProp = getObjProp(unwrapTsExpr(hostActionsProp.value), "pruneLiveThreadStores");
  const pruneFn = unwrapTsExpr(pruneProp?.value);
  assert.ok(
    pruneFn &&
      (pruneFn.type === "ArrowFunctionExpression" || pruneFn.type === "FunctionExpression") &&
      findAstNodes(pruneFn, n => n.type === "CallExpression" && n.callee?.type === "MemberExpression" && n.callee.property?.name === "evictStaleThreads")
        .length >= 1,
    "useWorkspaceRuntime pruneLiveThreadStores 必须同步裁剪 workspaceStores.threadLive 空闲会话",
  );
  assert.ok(
    findCalls(generalAst.program, p => Boolean(p?.endsWith(".pruneLiveThreadStores"))).length >= 1,
    "GeneralSection 修改会话缓存数必须调用 pruneLiveThreadStores",
  );

  // 行为验证：降低缓存上限至 1 时保护当前选中空闲会话与运行中会话，淘汰多余空闲会话
  const live = createThreadLiveStore();
  live.getState().ingestThreadMeta("t-idle-old", { id: "t-idle-old", status: { type: "idle" } });
  live.getState().ingestThreadMeta("t-idle-selected", { id: "t-idle-selected", status: { type: "idle" } });
  live.getState().ingestThreadMeta("t-running", { id: "t-running", status: { type: "inProgress" } });
  const evicted = live.getState().evictStaleThreads(1, ["t-idle-selected"]);
  assert.deepEqual(evicted, ["t-idle-old"]);
  assert.ok(live.getState().byThreadId["t-idle-selected"], "受保护的当前选中会话不得被淘汰");
  assert.ok(live.getState().byThreadId["t-running"], "运行中会话始终保留不淘汰");
});

test("[LP-0722] 共享设置快照严格校验、Android 通知迁移与原生同步、不支持提示与 instanceRevision 连续性/skillCatalogChanged 刷新", async () => {
  const sharedMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sharedSettingsBridge.ts");

  // 1) checkedSnapshot：非法快照置 ready=false 并报错「共享设置返回格式无效，请重新连接后核对。」
  const invalidCases = [
    { revision: -1, epoch: "ep-1", instanceRevision: 0, stored: {}, settings: makeValidSharedSnapshot().settings },
    { revision: 1, epoch: "", instanceRevision: 0, stored: {}, settings: makeValidSharedSnapshot().settings },
    makeValidSharedSnapshot({ settings: { conversationWidth: 100 } }),
    makeValidSharedSnapshot({ settings: { projectThreadLimit: 15 } }),
    makeValidSharedSnapshot({ settings: { sessionFilter: ["BAD ID"] } }),
    makeValidSharedSnapshot({ settings: { notifications: { enabled: true, approval: true, question: true, completed: true, failed: true } } }),
    makeValidSharedSnapshot({ settings: { sendShortcut: "alt_enter" } }),
    makeValidSharedSnapshot({ settings: { sessionSendMode: "burst" } }),
    makeValidSharedSnapshot({ settings: { promptOptimization: { prompts: null } } }),
  ];
  for (const bad of invalidCases) {
    const ctrl = sharedMod.createSharedSettingsController({
      transport: { request: async () => ({ ok: true }) },
      isConnected: () => true,
      isReadOnly: () => false,
      isSupported: () => true,
      storage: makeRuntimeP1Storage(),
    });
    ctrl.applySessionSnapshot({ scope: "s-bad", snapshot: bad, supported: true });
    assert.equal(ctrl.getSnapshot().ready, false, "非法共享设置快照必须保持 ready=false");
    assert.equal(ctrl.getSnapshot().error, "共享设置返回格式无效，请重新连接后核对。");
  }

  // 2) capabilities.sharedSettings !== true：置 ready=false、revision=-1 与升级提示
  const unsupportedCtrl = sharedMod.createSharedSettingsController({
    transport: { request: async () => ({ ok: true }) },
    isConnected: () => true,
    isReadOnly: () => false,
    isSupported: () => false,
    storage: makeRuntimeP1Storage(),
  });
  unsupportedCtrl.applySessionSnapshot({ scope: "s-old", snapshot: null, supported: false });
  assert.equal(unsupportedCtrl.getSnapshot().ready, false);
  assert.equal(unsupportedCtrl.getSnapshot().revision, -1);
  assert.equal(unsupportedCtrl.getSnapshot().error, "当前服务不支持共享设置，请更新服务后修改。");

  // 3) Android 容器 initializeLegacy 迁移通知设置 & synchronizeNativeNotifications 同步与错误提示
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  const waitWithTimeout = waitPromiseWithTimeout;

  const androidDisk = makeRuntimeP1Storage();
  const androidNotices = [];
  const androidPosts = [];
  const nativeApplied = [];
  const androidInFlight = [];
  const androidPostDeferred = Promise.withResolvers();
  const androidReadyDeferred = Promise.withResolvers();
  const nativeAppliedDeferred = Promise.withResolvers();
  let nativeCurrent = { enabled: true, approval: true, question: false, completed: true, failed: false };
  const androidCtrl = sharedMod.createSharedSettingsController({
    transport: {
      request: async (_path, opts) => {
        if (opts?.method === "POST") {
          androidPosts.push(opts.body);
          androidPostDeferred.resolve();
          return {
            ok: true,
            snapshot: makeValidSharedSnapshot({
              revision: 2,
              settings: { notifications: opts.body.patch.notifications ?? nativeCurrent },
              stored: { notifications: opts.body.patch.notifications ?? nativeCurrent },
            }),
          };
        }
        return {
          ok: true,
          snapshot: makeValidSharedSnapshot({
            revision: 3,
            settings: { notifications: { enabled: false, approval: false, question: false, completed: true, failed: false } },
          }),
        };
      },
    },
    isConnected: () => true,
    isReadOnly: () => false,
    isSupported: () => true,
    storage: androidDisk,
    isAndroidContainer: () => true,
    getAndroidNotificationSettings: () => {
      const p = Promise.resolve({ supported: true, settings: { ...nativeCurrent } });
      androidInFlight.push(p);
      return p;
    },
    setAndroidNotificationSettings: next => {
      const p = Promise.resolve().then(() => {
        nativeCurrent = { ...next };
        nativeApplied.push({ ...next });
        nativeAppliedDeferred.resolve();
      });
      androidInFlight.push(p);
      return p;
    },
    onNotice: (message, isError) => androidNotices.push({ message, isError }),
  });
  const unsubAndroidReady = androidCtrl.subscribe(() => {
    if (androidCtrl.getSnapshot().notificationsReady) androidReadyDeferred.resolve();
  });
  androidCtrl.applySessionSnapshot({ scope: "s-and", snapshot: makeValidSharedSnapshot(), supported: true });
  await waitWithTimeout(Promise.all([androidPostDeferred.promise, androidReadyDeferred.promise]), "Android 通知迁移完成");
  await Promise.allSettled(androidInFlight);
  await flushMicrotasks();
  unsubAndroidReady();
  assert.equal(androidPosts.length, 1);
  assert.equal(androidPosts[0].operation, "initialize");
  assert.deepEqual(androidPosts[0].patch.notifications, { enabled: true, approval: true, question: false, completed: true, failed: false });
  assert.equal(androidDisk.getItem("elves-legacy-settings-migrated:s-and"), "1");
  // 跨端更新通知设置后应自动同步到 Android 原生壳
  await androidCtrl.refreshSharedSettings(true);
  await waitWithTimeout(nativeAppliedDeferred.promise, "Android 原生通知同步完成");
  await Promise.allSettled(androidInFlight);
  await flushMicrotasks();
  assert.equal(nativeApplied.length, 1);
  assert.equal(nativeApplied[0].enabled, false);
  assert.deepEqual(androidNotices, []);

  // Android 读取通知迁移失败静默处理且不写完成标记，待下次启动重试
  const failDisk = makeRuntimeP1Storage();
  const failNotices = [];
  const failInFlight = [];
  const failReadyDeferred = Promise.withResolvers();
  const failSyncReadDeferred = Promise.withResolvers();
  let failReadCount = 0;
  const failCtrl = sharedMod.createSharedSettingsController({
    transport: { request: async () => ({ ok: true, snapshot: makeValidSharedSnapshot() }) },
    isConnected: () => true,
    isReadOnly: () => false,
    isSupported: () => true,
    storage: failDisk,
    isAndroidContainer: () => true,
    getAndroidNotificationSettings: () => {
      failReadCount += 1;
      const p = Promise.reject(new Error("桥超时"));
      failInFlight.push(p);
      // initializeLegacy 失败后仍会触发一次后台 synchronizeNativeNotifications 读取，两次均收敛后再断言静默无提示
      if (failReadCount >= 2) failSyncReadDeferred.resolve();
      return p;
    },
    setAndroidNotificationSettings: () => {
      const p = Promise.reject(new Error("写入失败"));
      failInFlight.push(p);
      return p;
    },
    onNotice: (message, isError) => failNotices.push({ message, isError }),
  });
  const unsubFailReady = failCtrl.subscribe(() => {
    if (failCtrl.getSnapshot().notificationsReady) failReadyDeferred.resolve();
  });
  failCtrl.applySessionSnapshot({ scope: "s-and-fail", snapshot: makeValidSharedSnapshot(), supported: true });
  await waitWithTimeout(Promise.all([failReadyDeferred.promise, failSyncReadDeferred.promise]), "Android 迁移失败与后台同步静默收敛");
  await Promise.allSettled(failInFlight);
  await flushMicrotasks();
  unsubFailReady();
  assert.deepEqual(failNotices, [], "后台迁移读取失败须静默处理，不弹强提示");
  assert.equal(failDisk.getItem("elves-legacy-settings-migrated:s-and-fail"), null, "迁移失败不得写入迁移完成标记");

  // 4) settings/changed instanceRevision 连续性：连续事件保留 modelCatalogChanged/skillCatalogChanged=false；跳号退回全量刷新
  let nextRemoteSnap = makeValidSharedSnapshot({ revision: 2, instanceRevision: 2 });
  const eventsSeen = [];
  const revRequests = [];
  const revEventWaiters = [];
  const waitForInstanceEvents = count => {
    if (eventsSeen.length >= count) return Promise.resolve();
    return new Promise(resolve => {
      revEventWaiters.push({ count, resolve });
    });
  };
  const revCtrl = sharedMod.createSharedSettingsController({
    transport: {
      request: () => {
        const p = Promise.resolve({ ok: true, snapshot: nextRemoteSnap });
        revRequests.push(p);
        return p;
      },
    },
    isConnected: () => true,
    isReadOnly: () => false,
    isSupported: () => true,
    storage: makeRuntimeP1Storage({ "elves-legacy-settings-migrated:s-rev": "1" }),
  });
  revCtrl.applySessionSnapshot({ scope: "s-rev", snapshot: makeValidSharedSnapshot({ revision: 1, instanceRevision: 1 }), supported: true });
  revCtrl.subscribe(ev => {
    if (ev.instance) {
      eventsSeen.push(ev);
      for (let i = revEventWaiters.length - 1; i >= 0; i -= 1) {
        if (eventsSeen.length >= revEventWaiters[i].count) {
          const [waiter] = revEventWaiters.splice(i, 1);
          waiter.resolve();
        }
      }
    }
  });
  // 连续版本 1 -> 2：保留布尔标记与 instanceId
  revCtrl.handleSettingsEvent({ kind: "instance", instanceId: "claude:local", instanceRevision: 2, modelCatalogChanged: false, skillCatalogChanged: false });
  await waitWithTimeout(waitForInstanceEvents(1), "连续 instanceRevision=2 事件投递");
  await Promise.allSettled(revRequests);
  await flushMicrotasks();
  assert.equal(eventsSeen.length, 1);
  assert.equal(eventsSeen[0].instanceId, "claude:local");
  assert.equal(eventsSeen[0].modelCatalogChanged, false);
  assert.equal(eventsSeen[0].skillCatalogChanged, false);
  // 跳号 2 -> 4（漏事件）：清空 instanceId 并退回全量刷新
  nextRemoteSnap = makeValidSharedSnapshot({ revision: 3, instanceRevision: 4 });
  revCtrl.handleSettingsEvent({ kind: "instance", instanceId: "claude:local", instanceRevision: 4, modelCatalogChanged: false, skillCatalogChanged: false });
  await waitWithTimeout(waitForInstanceEvents(2), "跳号 instanceRevision=4 事件投递");
  await Promise.allSettled(revRequests);
  await flushMicrotasks();
  assert.equal(eventsSeen.length, 2);
  assert.equal(eventsSeen[1].instanceId, undefined, "漏事件跳号必须清除 changedInstance 退回全量刷新");
  assert.notEqual(eventsSeen[1].modelCatalogChanged, false, "漏事件跳号不得跳过模型目录刷新");
  assert.notEqual(eventsSeen[1].skillCatalogChanged, false, "漏事件跳号不得跳过 Skill 目录刷新");

  // 5) useWorkspaceRuntime 必须消费 skillCatalogChanged 与 skillsChanged 刷新 Skill 目录并接入 onNotice
  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(runtimeSrc, /skillCatalogChanged/, "useWorkspaceRuntime 必须消费 skillCatalogChanged");
  assert.match(runtimeSrc, /skillsChanged/, "useWorkspaceRuntime 必须消费 skillsChanged");
  assert.match(
    runtimeSrc,
    /createSharedSettingsController\(\{[\s\S]*?\bonNotice\s*:/,
    "useWorkspaceRuntime 必须给 createSharedSettingsController 注入 onNotice",
  );
  // fix4 G1-C：invalidateSkillCatalog() 必须通知 subscribeSkillCatalog 监听方触发重拉
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const cat = catalogMod.createComposerCatalogController({
    transport: { getAuthScope: () => "s-722", getAuthEpoch: () => 1, randomId: () => "r-1", requestJson: async () => ({}) },
  });
  const events = [];
  cat.subscribeSkillCatalog(ev => events.push(ev.scopeKey));
  await cat.invalidateSkillCatalog();
  assert.ok(events.includes("__invalidated__"), "invalidateSkillCatalog 必须广播 __invalidated__ 事件以驱动重拉 /api/read/skills");
  cat.dispose();
});

test("[LP-0811] WorkspaceEventsBridge 与 SidebarController 接入统一 isDocumentHidden（同时判定 document.hidden 与 data-page-hidden=true）", async () => {
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.match(runtimeSrc, /createSidebarController\(\{[\s\S]*?\bisDocumentHidden\s*:/, "useWorkspaceRuntime 创建 sidebarController 必须传入 isDocumentHidden");
  assert.match(runtimeSrc, /createWorkspaceEventsBridge\(\{[\s\S]*?\bisDocumentHidden\s*:/, "useWorkspaceRuntime 创建 eventsBridge 必须传入 isDocumentHidden");

  // 默认 isHidden 在 document.hidden=false 但 data-page-hidden="true" 时仍须识别为隐藏
  const prevDoc = globalThis.document;
  globalThis.document = {
    hidden: false,
    documentElement: {
      getAttribute: attr => (attr === "data-page-hidden" ? "true" : null),
      dataset: { pageHidden: "true" },
    },
  };
  try {
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = sidebarStoreMod.createSidebarStore();
    const sess = sessionStoreMod.useSessionStore;
    sess.getState().reset();
    sess.getState().syncFromCoreState({
      selectedThreadId: "t-811",
      sidebar: { threads: [{ id: "t-811", title: "隐藏测试", hasUnreadTurn: false }], pinned: [], projects: [] },
    });
    const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      sessionStore: sess,
      isFollowingMessages: () => true,
    });
    bridge.receive({ method: "turn/completed", params: { threadId: "t-811", turn: { id: "turn-1", status: "completed" } } });
    assert.equal(sess.getState().sidebar.threads[0].hasUnreadTurn, true, "data-page-hidden=true 时当前会话完成新轮次必须记未读");

    let badgeRequested = 0;
    const ctrl = sidebarCtrlMod.createSidebarController({
      sidebarStore: sb,
      sessionStore: sess,
      isUnreadBadgeAvailable: () => true,
      transport: {
        getDeviceId: () => "dev-811",
        getScope: () => "dev-811",
        request: async (_p, opts) => {
          if (opts?.body?.lightweight === true) badgeRequested += 1;
          return { recent: [], projects: [], pinnedThreads: [] };
        },
        action: async () => ({ ok: true }),
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    await ctrl.loadSidebar({ fresh: true });
    assert.equal(badgeRequested, 1, "data-page-hidden=true 时 loadSidebar 必须按隐藏态走 lightweight 后台角标路径");
    ctrl.dispose();
    sb.getState().dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

/* ============================================================================
 * LPK-runtime-perm-p0-01：LP-0102 / LP-0162 / LP-0179 / LP-0180 / LP-0192
 * ========================================================================== */

test("[LP-0102] Antigravity 额度自动刷新、5s 后台复查、60s 轮询、换号清旧窗口/72h 保留资料及 syncClaudeUsage/resetClaudeUsage 生命周期联动（搬自 11-compaction-fork-scheduled.case.mjs:4502）", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const lifecycleHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  const auxSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  let tick = Date.parse("2026-12-01T10:00:00Z");
  let hidden = false;
  const requests = [];
  const emitted = [];
  const timers = new Map();
  let nextTimerId = 1;
  const ctrl = auxMod.createInstanceQuotaController({
    now: () => tick,
    isDocumentHidden: () => hidden,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    requestQuota: req =>
      new Promise((resolve, reject) => {
        requests.push({ req, resolve, reject, aborted: false });
        req.signal?.addEventListener?.("abort", () => {
          const hit = requests.find(r => r.req === req);
          if (hit) hit.aborted = true;
        });
      }),
    onChange: summary => emitted.push(summary),
  });

  const baseInput = {
    authScope: "dev-1:1",
    authenticated: true,
    connected: true,
    activeBackend: "antigravity",
    activeInstanceId: "antigravity:local",
    creating: false,
    selectedThreadId: "agy-thread-1",
    capabilities: { antigravityUsage: true },
    threadMeta: { id: "agy-thread-1", viewKind: "main" },
  };

  // 1) 无需点击自动刷新：首次查询不含 includeLocal / manualRefresh，在途不重复发请求
  ctrl.sync(baseInput);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].req.backend, "antigravity");
  assert.equal(requests[0].req.includeLocal, undefined, "首次自动查询不扫描本地预测");
  assert.equal(requests[0].req.manualRefresh, undefined);
  ctrl.sync(baseInput);
  assert.equal(requests.length, 1, "自动读取进行中不重复发起查询");

  // 2) refreshing: true 时按 5 秒后台复查（QUOTA_FOLLOW_UP_MS = 5000）
  requests[0].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "first-login",
    refreshing: true,
    profile: { accountEmail: "demo.user@example.com", subscriptionType: "Google AI Pro" },
    usage: {
      source: "antigravity-native-usage",
      observedAtMs: tick,
      accountEmail: "demo.user@example.com",
      subscriptionType: "Google AI Pro",
      groups: [
        {
          id: "gemini",
          label: "Gemini",
          fiveHour: { usedPercentage: 16.25, resetsAt: "2026-12-01T15:00:00Z" },
          sevenDay: { usedPercentage: 29.81, resetsAt: "2026-12-03T07:00:00Z" },
        },
        {
          id: "thirdParty",
          label: "Claude · GPT",
          fiveHour: { usedPercentage: 0, resetsAt: null },
          sevenDay: { usedPercentage: 0, resetsAt: null },
        },
      ],
    },
  });
  await new Promise(r => setTimeout(r, 0));
  const followUpTimer = [...timers.values()].at(-1);
  assert.ok(followUpTimer && followUpTimer.ms <= 5100, `refreshing=true 必须排程 5s 后台复查，实际=${followUpTimer?.ms}`);
  const latest = emitted.at(-1);
  assert.equal(latest?.accountEmail, "demo.user@example.com");
  assert.equal(latest?.groups?.length, 2, "AGY 必须同时展示 Gemini 与 Claude·GPT 两组");

  // 3) 展开弹层带 includeLocal，且超过 72h 后台不查询、回前台恢复查询并长期保留账号资料
  ctrl.refresh({ manual: true, tipOpen: true });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].req.includeLocal, true, "展开弹层必须带 includeLocal=true");
  requests[1].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "first-login",
    profile: { accountEmail: "demo.user@example.com", subscriptionType: "Google AI Pro" },
    usage: {
      observedAtMs: tick,
      accountEmail: "demo.user@example.com",
      subscriptionType: "Google AI Pro",
      groups: [
        {
          id: "gemini",
          label: "Gemini",
          fiveHour: { usedPercentage: 16.25, resetsAt: "2026-12-01T15:00:00Z" },
          sevenDay: { usedPercentage: 29.81, resetsAt: "2026-12-03T07:00:00Z" },
        },
      ],
    },
  });
  await new Promise(r => setTimeout(r, 0));

  tick += 73 * 3600 * 1000;
  hidden = true;
  ctrl.sync(baseInput);
  assert.equal(requests.length, 2, "后台页面不继续查询");
  hidden = false;
  ctrl.sync(baseInput);
  assert.equal(requests.length, 3, "切回前台后必须立即恢复自动刷新");
  assert.equal(emitted.at(-1)?.accountEmail, "demo.user@example.com", "超过 72h 账号资料仍应长期保留");

  // 4) resetClaudeUsage 生命周期钩子：中止在途请求、清定时器，按 hideTrigger/clearCache 通知 UI
  assert.equal(typeof ctrl.reset, "function", "createInstanceQuotaController 必须提供 reset(options) 供 resetClaudeUsage 钩子调用");
  ctrl.reset({ hideTrigger: true, clearCache: true });
  assert.equal(requests[2].aborted, true, "reset 必须中止在途额度请求");
  assert.equal(timers.size, 0, "reset 必须清理排程定时器");
  assert.equal(emitted.at(-1), null, "reset(hideTrigger:true) 必须通知隐藏额度触发器");

  assert.equal(auxMod.ELVES_SYNC_CLAUDE_USAGE_EVENT, "elves:sync-claude-usage", "必须导出 syncClaudeUsage 生命周期事件名");
  assert.equal(auxMod.ELVES_RESET_CLAUDE_USAGE_EVENT, "elves:reset-claude-usage", "必须导出 resetClaudeUsage 生命周期事件名");
  assert.match(
    runtimeSrc,
    /createWorkspaceSessionLifecycleHostHooks\(\{[\s\S]*?\bsyncClaudeUsage\s*:/,
    "useWorkspaceRuntime 必须向 sessionLifecycleHooks 接入 syncClaudeUsage",
  );
  assert.match(
    runtimeSrc,
    /createWorkspaceSessionLifecycleHostHooks\(\{[\s\S]*?\bresetClaudeUsage\s*:/,
    "useWorkspaceRuntime 必须向 sessionLifecycleHooks 接入 resetClaudeUsage",
  );
  assert.match(auxSrc, /addEventListener\(\s*ELVES_SYNC_CLAUDE_USAGE_EVENT\b/, "useInstanceQuotaSummary 必须监听 elves:sync-claude-usage");
  assert.match(auxSrc, /addEventListener\(\s*ELVES_RESET_CLAUDE_USAGE_EVENT\b/, "useInstanceQuotaSummary 必须监听 elves:reset-claude-usage");

  const prevWin = globalThis.window;
  const dispatched = [];
  globalThis.window = {
    dispatchEvent: ev => {
      dispatched.push({ type: ev?.type, detail: ev?.detail });
      return true;
    },
  };
  try {
    let customResetCalled = 0;
    const hooks = lifecycleHooksMod.createWorkspaceSessionLifecycleHostHooks({
      resetClaudeUsage: opts => {
        customResetCalled += 1;
        globalThis.window.dispatchEvent({ type: auxMod.ELVES_RESET_CLAUDE_USAGE_EVENT, detail: opts });
      },
      syncClaudeUsage: () => {},
    });
    hooks.syncClaudeUsage();
    hooks.resetClaudeUsage({ clearCache: true });
    assert.equal(customResetCalled, 1);
    assert.ok(dispatched.some(e => e.type === "elves:sync-claude-usage"));
    assert.ok(dispatched.some(e => e.type === "elves:reset-claude-usage" && e.detail?.clearCache === true));
  } finally {
    globalThis.window = prevWin;
  }
  ctrl.dispose();
});

test("[LP-0162] 持久侧边收到 remote/sideIdleReleased 保持可写与 Skills 可用、临时侧边切入只读过期终态，及多面板同源共享租约同步（搬自 conversation-pane-dom.test.mjs:697,907）", async () => {
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const catalogCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const sessionModelMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const auxSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  const live = createThreadLiveStore();
  const receipt = createReceiptStore();
  const sb = sidebarStoreMod.createSidebarStore();
  const sess = sessionStoreMod.useSessionStore;
  sess.getState().reset();

  live.getState().ingestThreadMeta("side-persistent-1", {
    id: "side-persistent-1",
    backend: "codex",
    viewKind: "side",
    ephemeral: false,
    status: { type: "idle" },
    hasUnreadTurn: true,
    updatedAt: 1000,
  });
  live.getState().ingestThreadMeta("side-ephemeral-1", {
    id: "side-ephemeral-1",
    backend: "codex",
    viewKind: "side",
    ephemeral: true,
    status: { type: "idle" },
    hasUnreadTurn: true,
    requests: [{ id: "req-1", kind: "approval" }],
    updatedAt: 1000,
  });

  const releasedCallbacks = [];
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore: sess,
    onSideIdleReleased: (tid, info) => releasedCallbacks.push({ tid, info }),
  });

  // 1) 持久侧边收到 remote/sideIdleReleased(ephemeral: false) 必须保持可写、不写 sideIdleReleased/sideThreadExpired，仅标 notLoaded+stale
  bridge.receive({ method: "remote/sideIdleReleased", params: { threadId: "side-persistent-1", ephemeral: false } });
  const pSlice = live.getState().byThreadId["side-persistent-1"];
  assert.equal(pSlice?.thread?.ephemeral, false, "持久侧边 ephemeral 必须保持 false");
  assert.notEqual(pSlice?.thread?.sideIdleReleased, true, "持久侧边不得写入 sideIdleReleased=true");
  assert.notEqual(pSlice?.thread?.sideThreadExpired, true, "持久侧边不得写入 sideThreadExpired=true");
  assert.equal(threadLiveMod.normalizeThreadStatusType(pSlice?.status), "notLoaded", "持久侧边收到退订后状态应标记为 notLoaded 以便切回恢复");
  assert.equal(pSlice?.syncState, "stale", "持久侧边收到退订后应标记 stale");
  assert.equal(sessionModelMod.resolveSessionComposerMode(null, pSlice?.thread), "form", "持久侧边输入框不得被隐藏或切入过期横幅");

  assert.deepEqual(
    catalogCtrlMod.resolveWorkspaceSkillsLoadParams({
      authenticated: true,
      creating: false,
      selectedThreadId: "side-persistent-1",
      selectedProjectId: null,
      activeBackend: "codex",
      activeInstanceId: "codex:local",
      capabilities: {},
      threadMeta: { id: "side-persistent-1", ephemeral: false, sideIdleReleased: true },
    }),
    { backend: "codex", instanceId: "codex:local", threadId: "side-persistent-1" },
    "持久侧边不得被 sideIdleReleased 误判过期而阻断 Skills 加载",
  );
  assert.match(
    auxSrc,
    /resolveWorkspaceSkillsLoadParams\(\{[\s\S]*?ephemeral\s*:/,
    "useWorkspaceRootAux 调用 resolveWorkspaceSkillsLoadParams 必须透传 threadMeta.ephemeral",
  );

  // 2) 临时侧边收到 remote/sideIdleReleased(ephemeral: true) 必须切入只读过期终态，清空未读与待审批
  bridge.receive({ method: "remote/sideIdleReleased", params: { threadId: "side-ephemeral-1", ephemeral: true } });
  const eSlice = live.getState().byThreadId["side-ephemeral-1"];
  assert.equal(eSlice?.thread?.ephemeral, true);
  assert.equal(eSlice?.thread?.sideIdleReleased, true, "临时侧边必须置 sideIdleReleased=true");
  assert.equal(eSlice?.thread?.sideThreadExpired, true, "临时侧边必须置 sideThreadExpired=true");
  assert.equal(eSlice?.thread?.hasUnreadTurn, false, "临时侧边过期后必须清未读");
  assert.deepEqual(eSlice?.thread?.requests, [], "临时侧边过期后必须清 requests");
  assert.equal(sessionModelMod.resolveSessionComposerMode(null, eSlice?.thread), "idle_released_banner", "临时侧边必须展示临时侧边已闲置退订横幅");
  assert.equal(
    catalogCtrlMod.resolveWorkspaceSkillsLoadParams({
      authenticated: true,
      creating: false,
      selectedThreadId: "side-ephemeral-1",
      selectedProjectId: null,
      activeBackend: "codex",
      activeInstanceId: "codex:local",
      capabilities: {},
      threadMeta: { id: "side-ephemeral-1", ephemeral: true, sideIdleReleased: true },
    }),
    null,
    "临时侧边过期后不得继续加载 Skills",
  );

  // 3) 4 面板同源同步与共享租约（Main A + Side C 共享 thread-s1，销毁 C 后保留 A 租约且同源标题同步）
  live.getState().ingestThreadMeta("thread-s1", { id: "thread-s1", title: "初始标题 A", backend: "codex", updatedAt: 1000 });
  live.getState().ingestThreadMeta("thread-s2", { id: "thread-s2", title: "独立侧边 B", backend: "codex", updatedAt: 1000 });
  assert.equal(live.getState().acquireSessionLease("thread-s1", "panel-A"), 1);
  assert.equal(live.getState().acquireSessionLease("thread-s1", "panel-C"), 2);
  assert.equal(live.getState().acquireSessionLease("thread-s2", "panel-B"), 1);
  bridge.receive({ method: "thread/name/updated", params: { threadId: "thread-s1", title: "同源新标题 A+C" } });
  assert.equal(live.getState().byThreadId["thread-s1"]?.thread?.title, "同源新标题 A+C", "同源面板共享标题更新");
  assert.equal(live.getState().byThreadId["thread-s2"]?.thread?.title, "独立侧边 B", "跨会话标题严格隔离");
  assert.equal(live.getState().releaseSessionLease("thread-s1", "panel-C"), 1, "销毁同源 Side C 后必须保留 Main A 租约");
  assert.equal(live.getState().hasSessionLease("thread-s1"), true);
  assert.equal(releasedCallbacks.length, 2);
  sb.getState().dispose();
});

test("[LP-0179] 快/慢回执清理显式权限草稿先固定快照并保留发后新编辑，Claude 新建权限恢复按 CLI 模式与 manual 别名校验拒绝 dontAsk（搬自 09-claude-codex-history-models.case.mjs:5286,5568,5613）", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");

  // 1) Claude 新建权限恢复校验：旧兼容模式 dontAsk 不作为新自动覆盖，CLI 未开放绕过回退 ""，manual/default 别名映射
  assert.equal(
    auxMod.resolveNewChatPermissionMode("claude", false, null, "dontAsk", null, ["default", "acceptEdits", "dontAsk"], "acceptEdits"),
    "acceptEdits",
    "resolveNewChatPermissionMode 不得命中旧兼容模式 dontAsk，应回退实例默认",
  );
  assert.equal(typeof auxMod.resolveRememberedClaudeNewChatPermissionMode, "function", "必须导出 resolveRememberedClaudeNewChatPermissionMode");
  assert.equal(auxMod.resolveRememberedClaudeNewChatPermissionMode("default", ["manual", "acceptEdits"]), "manual", "default 记忆须映射到 CLI 开放的 manual");
  assert.equal(auxMod.resolveRememberedClaudeNewChatPermissionMode("manual", ["default", "acceptEdits"]), "default", "manual 记忆须映射到 CLI 开放的 default");
  assert.equal(
    auxMod.resolveRememberedClaudeNewChatPermissionMode("bypassPermissions", ["manual", "acceptEdits"]),
    "",
    "CLI 未开放绕过时沿用实例默认，不恢复旧绕过选择",
  );
  assert.equal(
    auxMod.resolveRememberedClaudeNewChatPermissionMode("dontAsk", ["default", "acceptEdits", "dontAsk"]),
    "",
    "旧兼容模式 dontAsk 不作为新的自动权限覆盖",
  );

  // 2) pendingHostHooks snapshotDraft / clearSubmittedDraft：先固定含显式权限的快照，匹配时可靠清空并清权限；用户发后修改正文则保留新编辑
  let liveDraft = {
    text: "慢回执新建显式权限消息",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions",
    permissionBackend: "antigravity",
  };
  const deletedKeys = [];
  const clearedEvents = [];
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const hooks = pendingMod.createWorkspacePendingHostHooks({
    auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-179", authScope: "scope-179", authenticated: true, readOnly: false }) },
    conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
    composer: {
      saveDraft: async () => {},
      loadDraft: async () => null,
      deleteDraft: async key => {
        deletedKeys.push(key);
      },
      getCurrentDraftSnapshot: () => ({ ...liveDraft }),
      clearSubmittedDraftInput: (key, payload) => {
        clearedEvents.push({ key, payload });
        liveDraft = { ...liveDraft, text: "", attachments: [], permissionMode: undefined, permissionBackend: undefined };
      },
      saveAbortedMessageEditRecovery: async () => ({}),
      cancelPromptOptimizationsForThread: () => 0,
    },
    approval: { reloadQueue: async () => [] },
    sidebar: { loadSidebar: async () => {} },
    transport: { request: async () => ({}) },
    messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
    stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: createStreamPacerExternalStore() },
    getSelectedThreadId: () => null,
    showNotice: () => {},
  });

  const snap = hooks.snapshotDraft();
  assert.equal(snap.permissionMode, "bypassPermissions", "snapshotDraft 必须保留显式 permissionMode");
  assert.equal(snap.permissionBackend, "antigravity", "snapshotDraft 必须保留 permissionBackend");

  const submittedMap = new Map();
  pendingMod.registerPendingHostHooks({ submittedDrafts: submittedMap });

  const payload1 = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "慢回执新建显式权限消息",
    permissionMode: "bypassPermissions",
  };
  submittedMap.set(payload1, { ...snap });
  hooks.clearSubmittedDraft(payload1);
  assert.equal(liveDraft.text, "", "慢回执匹配快照时必须清空编辑框");
  assert.equal(liveDraft.permissionMode, undefined, "慢回执匹配快照时必须清理显式权限草稿");
  assert.deepEqual(deletedKeys, ["$new"]);
  assert.equal(clearedEvents.length, 1);

  // 发后保护：发送后用户又编辑了新正文时，慢回执到达不得误清编辑框或删除用户新草稿
  liveDraft = { ...snap, text: "已发送后又改了的新内容" };
  const payload2 = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "今天调整过claude的图标",
    permissionMode: "bypassPermissions",
  };
  submittedMap.set(payload2, { ...snap, text: "今天调整过claude的图标\n" });
  hooks.clearSubmittedDraft(payload2);
  assert.equal(liveDraft.text, "已发送后又改了的新内容", "发送后用户修改了正文时必须保留新编辑，不得被慢回执误清");
  assert.deepEqual(deletedKeys, ["$new"], "快照不匹配时不得删除用户新编辑后的草稿");
  assert.equal(clearedEvents.length, 1);
});

test("[LP-0180] 分支回执 openForkResult 校验 selectionToken 并聚焦新会话不误清源草稿，及 warmSession 10 项门控与 90s 限频（搬自 11-compaction-fork-scheduled.case.mjs:1165,2006,3019）", async () => {
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const prevCoreSession = coreStateMod.session;
  coreStateMod.setSession(null);
  try {
    let selectedId = "main-thread";
    let selectionToken = "tok-1";
    const selections = [];
    const focused = [];
    const notices = [];
    const deletedDrafts = [];
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();

    const hooks = pendingMod.createWorkspacePendingHostHooks({
      auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-180", authScope: "scope-180", authenticated: true, readOnly: false }) },
      conversation: {
        selectAndLoadThread: async id => {
          selectedId = id;
          selections.push(id);
        },
        reloadThread: async () => {},
      },
      composer: {
        saveDraft: async () => {},
        loadDraft: async () => null,
        deleteDraft: async key => {
          deletedDrafts.push(key);
        },
        saveAbortedMessageEditRecovery: async () => ({}),
        cancelPromptOptimizationsForThread: () => 0,
      },
      approval: { reloadQueue: async () => [] },
      sidebar: { loadSidebar: async () => {} },
      transport: { request: async () => ({}) },
      messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
      stores: { threadLive: liveStore, receipt: receiptStore, streamPacer: createStreamPacerExternalStore() },
      getSelectedThreadId: () => selectedId,
      getSelectionToken: () => selectionToken,
      focusPromptEditor: () => focused.push(selectedId),
      showNotice: (msg, isErr) => notices.push({ msg, isErr }),
    });

    const validForkFixture = { ok: true, status: "created", threadId: "fork-new", conversationId: "fork-new", sourceThreadId: "main-thread" };

    // 1) 切换了 selectionToken 后不得强制跳转
    selectionToken = "tok-other";
    await hooks.openForkResult(
      { payload: { threadId: "main-thread" }, deviceId: "dev-180", operationScope: "scope-180", selectionToken: "tok-1" },
      validForkFixture,
    );
    assert.deepEqual(selections, [], "selectionToken 已变化时不得强制跳转新分支");
    assert.deepEqual(focused, []);

    // 2) selectionToken 一致且仍在源会话时切入新分支、聚焦输入框、透传 permissionWarning 且不清空源草稿
    selectionToken = "tok-1";
    await hooks.openForkResult(
      { payload: { threadId: "main-thread" }, deviceId: "dev-180", operationScope: "scope-180", selectionToken: "tok-1" },
      { ...validForkFixture, permissionWarning: "分支已创建，权限保存失败" },
    );
    assert.deepEqual(selections, ["fork-new"]);
    assert.deepEqual(focused, ["fork-new"], "打开分支新会话后必须聚焦输入框");
    assert.deepEqual(deletedDrafts, [], "分支创建成功不得清空源草稿");
    assert.ok(notices.some(n => n.isErr && n.msg.includes("权限保存失败")));

    // 3) 串会话回执必须拒绝导航并抛错
    await assert.rejects(
      () =>
        hooks.openForkResult(
          { payload: { threadId: "main-thread" }, deviceId: "dev-180", operationScope: "scope-180", selectionToken: "tok-1" },
          { ...validForkFixture, sourceThreadId: "foreign-thread" },
        ),
      /不匹配/,
    );
  } finally {
    coreStateMod.setSession(prevCoreSession);
  }

  // 4) warmSessionOnInput：10 项前置拦截条件 + 失败静默 + 90 秒节流续期
  const runWarmCase = (overrides = {}) => {
    let nowMs = 100_000;
    const warmCalls = [];
    const fx = createPendingSend02Fixture(
      async (path, body, reqOpts) => {
        warmCalls.push({ path, body, reqOpts });
        if (overrides.fail) throw new Error("服务端暂时不可用");
        return { ok: true };
      },
      { now: () => nowMs },
    );
    fx.sessionStore.setState({
      selectedThreadId: overrides.selectedId === undefined ? "claude-1" : overrides.selectedId,
      connected: overrides.connected ?? true,
      readOnly: overrides.readOnly ?? false,
    });
    if (overrides.thread !== null) {
      fx.live.getState().putLiveSnapshot("claude-1", {
        thread: {
          id: overrides.thread?.id ?? "claude-1",
          backend: overrides.backend ?? "claude",
          status: overrides.active ? { type: "active" } : { type: "idle" },
          externalWriter: overrides.externalWriter ?? false,
        },
        turns: [],
      });
    }
    if (overrides.busy) {
      fx.receipt.getState().setActivity(MAIN_RECEIPT_OWNER_KEY, { busy: true });
    }
    return {
      ctrl: fx.composer,
      warmCalls,
      advance: ms => {
        nowMs += ms;
      },
      trigger: () =>
        fx.composer.warmSessionOnInput({
          threadId: overrides.selectedId === undefined ? "claude-1" : overrides.selectedId,
          backend: overrides.backend ?? "claude",
          creating: overrides.creating ?? false,
          text: overrides.text === undefined ? "hello" : overrides.text,
          capabilities: overrides.capabilities ?? { warmSession: true },
        }),
    };
  };

  for (const [label, opts] of Object.entries({
    无能力声明: { capabilities: {} },
    未连接: { connected: false },
    新建会话: { creating: true },
    正在发送: { busy: true },
    非Claude会话: { backend: "codex" },
    详情未载入: { thread: null },
    设备只读: { readOnly: true },
    外部占用只读: { externalWriter: true },
    会话执行中: { active: true },
    空文本: { text: "   \n" },
    未选中会话: { selectedId: null },
  })) {
    const h = runWarmCase(opts);
    assert.equal(h.trigger(), false, `warmSession 拦截条件失败：${label}`);
    assert.equal(h.warmCalls.length, 0, label);
  }

  const hFail = runWarmCase({ fail: true });
  assert.equal(hFail.trigger(), true);
  await Promise.resolve();
  assert.equal(hFail.warmCalls.length, 1);
  // 真实通道 requestRemote（channels.js:301）要求 /api/action/* 必须带合法 Idempotency-Key 头，否则直接拒绝且静默无感。
  const warmKey = hFail.warmCalls[0]?.reqOpts?.idempotencyKey;
  assert.equal(typeof warmKey, "string", "warmSession 必须携带字符串 idempotencyKey，避免被 channels.js:301 拒绝");
  assert.match(warmKey, /^[a-zA-Z0-9-]{1,100}$/, "warmSession idempotencyKey 必须匹配 channels.js:301 格式约束");
  hFail.advance(89_000);
  assert.equal(hFail.trigger(), false, "失败后 90s 内仍按间隔限频");
  hFail.advance(2_000);
  assert.equal(hFail.trigger(), true, "超过 90s 后允许续期");
  assert.equal(hFail.warmCalls.length, 2);
});

test("[LP-0192] 隐藏态侧栏跳过 DOM 重排仅更新过滤与托盘未读角标，回前台经 flushDeferredSidebarRender 补绘且纯跨页 storage 保持只读不回写（搬自 session-active-sync.test.mjs:338）", async () => {
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const runtimeSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  const sidebarSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx");

  assert.equal(typeof eventsBridgeMod.createSidebarHiddenRenderController, "function", "必须导出 createSidebarHiddenRenderController 管控隐藏态侧栏延后重绘");
  assert.equal(eventsBridgeMod.ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT, "elves:flush-deferred-sidebar-render");
  assert.match(runtimeSrc, /ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT/, "useWorkspaceRuntime 必须将 flushDeferredSidebarRender 与侧栏补绘连通");
  assert.match(
    sidebarSrc,
    /createSidebarHiddenRenderController|ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT/,
    "WorkspaceSidebar 必须接入隐藏态跳过 DOM 重排与回前台补绘",
  );

  const root = { id: "sidebar-content", _sidebarHiddenDeferred: false, _sidebarHiddenDeferredProjectionOnly: false };
  const fakeDoc = { hidden: true };
  let filterCalls = 0;
  const badgeCounts = [];
  const renderCalls = [];

  const ctrl = eventsBridgeMod.createSidebarHiddenRenderController({
    getDocument: () => fakeDoc,
    getRoot: () => root,
    onHiddenSync: () => {
      filterCalls += 1;
      badgeCounts.push(1);
    },
    onRender: opts => {
      renderCalls.push(opts);
    },
  });

  // 1) 隐藏态多次更新：仅做过滤与托盘未读角标同步，跳过 DOM 重排，置 _sidebarHiddenDeferred=true
  assert.equal(ctrl.requestRender({ projectionOnly: false }), false, "隐藏态不得进入 DOM 渲染");
  assert.equal(ctrl.requestRender({ projectionOnly: false }), false);
  assert.equal(filterCalls, 2);
  assert.deepEqual(badgeCounts, [1, 1], "隐藏态仍须实时更新桌面托盘未读角标");
  assert.equal(renderCalls.length, 0, "隐藏态不得执行侧栏 DOM 渲染");
  assert.equal(root._sidebarHiddenDeferred, true);
  assert.equal(root._sidebarHiddenDeferredProjectionOnly, false);
  assert.equal(ctrl.flushDeferred(), false, "仍处于隐藏态时 flush 不应提前渲染");

  // 2) 切回可见态：flushDeferred 消费脏标记并同步补绘一次，二次 flush 为空操作
  fakeDoc.hidden = false;
  assert.equal(ctrl.flushDeferred(), true);
  assert.equal(renderCalls.length, 1);
  assert.equal(renderCalls[0].projectionOnly, false);
  assert.equal(root._sidebarHiddenDeferred, false);
  assert.equal(ctrl.flushDeferred(), false, "无挂起更新时再次 flush 应为空操作");

  // 3) 隐藏期仅收到跨页只读 storage 投影时，回前台补绘保持 readOnlyProjection=true 不回写 localStorage
  const storageMap = new Map();
  let storageWrites = 0;
  const fakeStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      storageWrites += 1;
      storageMap.set(k, String(v));
    },
    removeItem: k => storageMap.delete(k),
  };
  const sbStore = sidebarStoreMod.createSidebarStore({ localStorage: fakeStorage });
  sbStore.getState().setScope("dev-192:1");
  sbStore.getState().setPrioritySort("status", { authoritative: false });
  sbStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2"],
    pendingById: new Map([
      ["t1", true],
      ["t2", false],
    ]),
    complete: true,
    statusAuthoritative: true,
  });
  const storageKey = [...storageMap.keys()][0];
  assert.ok(storageKey, "初始化权威排序应落盘优先序键");
  const writesAfterInit = storageWrites;
  const externalPayload = JSON.stringify({ version: 1, order: ["t2", "t1"], pending: ["t1"] });
  storageMap.set(storageKey, externalPayload);

  fakeDoc.hidden = true;
  ctrl.requestRender({ projectionOnly: true });
  assert.equal(root._sidebarHiddenDeferred, true);
  assert.equal(root._sidebarHiddenDeferredProjectionOnly, true, "隐藏期纯只读投影须保留只读延后标记");
  fakeDoc.hidden = false;
  assert.equal(ctrl.flushDeferred(), true);
  const lastRender = renderCalls.at(-1);
  assert.equal(lastRender.projectionOnly, true, "隐藏期纯只读投影补绘必须携带 projectionOnly=true");
  sbStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2"],
    pendingById: new Map([
      ["t1", true],
      ["t2", false],
    ]),
    readOnlyProjection: lastRender.projectionOnly,
    complete: true,
    statusAuthoritative: true,
  });
  assert.equal(storageWrites, writesAfterInit, "纯跨页 storage 延后补绘必须保持只读，绝不回写 localStorage");
  assert.equal(root._sidebarHiddenDeferredProjectionOnly, false, "补绘结束后必须复位只读标记");

  // 4) 隐藏期先有只读投影、后夹杂本页权威更新，回前台补绘降级为非只读并正常写盘
  fakeDoc.hidden = true;
  ctrl.requestRender({ projectionOnly: true });
  assert.equal(root._sidebarHiddenDeferredProjectionOnly, true);
  ctrl.requestRender({ projectionOnly: false });
  assert.equal(root._sidebarHiddenDeferredProjectionOnly, false, "混合权威更新后隐藏态延后标记须降级为非只读");
  fakeDoc.hidden = false;
  assert.equal(ctrl.flushDeferred(), true);
  const mixedRender = renderCalls.at(-1);
  assert.equal(mixedRender.projectionOnly, false);
  sbStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2"],
    pendingById: new Map([
      ["t1", true],
      ["t2", false],
    ]),
    readOnlyProjection: mixedRender.projectionOnly,
    complete: true,
    statusAuthoritative: true,
  });
  assert.equal(storageWrites, writesAfterInit + 1, "混合权威更新后恢复补绘须走权威模式写盘");

  // 5) 冷启动隐藏态（#sidebar-content 尚不存在）安全不抛错
  const coldCtrl = eventsBridgeMod.createSidebarHiddenRenderController({
    getDocument: () => ({ hidden: true }),
    getRoot: () => null,
    onHiddenSync: () => {},
    onRender: () => {},
  });
  assert.doesNotThrow(() => coldCtrl.requestRender({ projectionOnly: false }));
  assert.equal(coldCtrl.flushDeferred(), false);
  sbStore.getState().dispose();
});

test("LP-0089：[M4-10C] send_404_confirmed 主/侧一致：send 回执 404 经 /api/read/sendState 二次补证后清回执、重读线程且正文精确显示 1 次（搬自 conversation-pane-parity-receipts.test.mjs:578）", async () => {
  async function runSend404ForOwner(mode) {
    const threadId = "codex-m4-404";
    const ownerKey = mode === "side" ? `side:${threadId}` : "main";
    let sendStateCalled = false;
    const fx = createPendingSend02Fixture(async (reqPath, body) => {
      if (reqPath === "/api/receipts/r-send-404") {
        throw Object.assign(new Error("receipt not found"), { code: 404 });
      }
      if (reqPath === "/api/read/sendState" && body?.threadId === threadId && body?.clientUserMessageId === "cid-m4-404") {
        sendStateCalled = true;
        return {
          ok: true,
          threadId,
          clientUserMessageId: "cid-m4-404",
          confirmed: true,
          deliveryState: "accepted",
          turnId: "turn-m4-404",
        };
      }
      return { ok: true };
    });

    fx.live.getState().ingestThreadMeta(threadId, { id: threadId, backend: "codex", status: { type: "idle" } });
    fx.composer.setRuntimeHooks({
      onReloadThread: async tid => {
        fx.reloads.push({ tid, force: false });
        if (tid === threadId) {
          fx.live.getState().ingestTurnsPatch(threadId, {
            mode: "replace",
            turns: [
              {
                id: "turn-m4-404",
                status: "completed",
                items: [
                  {
                    id: "u-m4-404",
                    type: "userMessage",
                    clientId: "cid-m4-404",
                    clientUserMessageId: "cid-m4-404",
                    text: "404补认送达正文",
                  },
                ],
              },
            ],
          });
        }
      },
    });
    fx.receipt.getState().setPending(ownerKey, {
      clientMessageId: "cid-m4-404",
      receiptId: "r-send-404",
      threadId,
      action: "send",
      draft: { text: "404补认送达正文" },
      state: "unknown",
    });

    const out = await fx.composer.pollPendingReceipt(ownerKey, "r-send-404");
    assert.equal(out.state, "completed");
    const reconciled = fx.receipt.getState().reconcileOwnerTurns(ownerKey, fx.live.getState().byThreadId[threadId]?.turns ?? [], { threadId }).turns;
    const bodyText = reconciled.flatMap(t => t.items.map(it => it.text ?? "")).join("\n");
    const result = {
      pendingCleared: targetPending(fx.receipt, ownerKey, threadId) === null,
      occurrences: bodyText.split("404补认送达正文").length - 1,
      sendStateCalled,
      reloadedThread: fx.reloads.filter(r => r.tid === threadId).length >= 1,
    };
    fx.composer.dispose();
    return result;
  }

  const mainOutcome = await runSend404ForOwner("main");
  const sideOutcome = await runSend404ForOwner("side");

  assert.deepEqual(
    mainOutcome,
    { pendingCleared: true, occurrences: 1, sendStateCalled: true, reloadedThread: true },
    "[M4-10C] 主面板 send_404_confirmed 结果不符",
  );
  assert.deepEqual(sideOutcome, mainOutcome, "[M4-10C] send_404_confirmed 主侧结果必须完全一致");

  // 回归（LP-0089 第二轮）：模拟 useWorkspaceRuntime.ts:2664 将 sessionStore.sidebar（threads/pinned/projects）镜像进 protocol/core/state，
  // 验证 404 sendState 确认受理后 clearThreadUnreadOnSend -> markSidebarThreadReadLocally 不因缺少 recent/pinnedThreads 抛出 TypeError。
  const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const sidebarCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const sessionSidebar = {
    threads: [{ id: "codex-m4-404", hasUnreadTurn: true }],
    pinned: [],
    projects: [{ id: "proj-1", threads: [{ id: "codex-m4-404", hasUnreadTurn: true }] }],
  };
  const mirrorFn = sidebarCtrlMod.toProtocolSidebarMirror;
  coreStateMod.setSidebar(typeof mirrorFn === "function" ? mirrorFn(sessionSidebar) : sessionSidebar);
  try {
    const mirroredOutcome = await runSend404ForOwner("main");
    assert.equal(mirroredOutcome.pendingCleared, true, "镜像 sidebar 后 404 补证必须清除 pending");
    assert.equal(mirroredOutcome.occurrences, 1, "镜像 sidebar 后正文必须精确显示 1 次");
    assert.equal(typeof mirrorFn, "function", "sidebarController 必须导出 toProtocolSidebarMirror 转换 sessionStore.sidebar");
  } finally {
    coreStateMod.setSidebar(null);
  }
});

/* ============================================================================
 * LPK-composer-send-p0-02（LP-0056 / LP-0290 / LP-0664）
 * ========================================================================== */

test("LP-0056：回执结算与 404 sendState 遇跨 epoch needsReload/queueSyncPending 触发 reloadQueue，并保留 B3、QA-R1/R2 与 applyPaneQueueSnapshotOrReload（搬自 conversation-pane.test.mjs:1243,1769,1926,2867,2990）", async () => {
  const [liveIngestMod, liveStoreProtoMod, sessionModelMod, teMod, viewProjMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-ingest.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-store.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/session-model.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/transcript-events.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts"),
  ]);

  // 1) pollPendingReceipt 完成结算遇跨 epoch 非权威队列快照（needsReload）必须触发 reloadQueue
  const tid = "codex-lp56-q";
  const fx = createPendingSend02Fixture(async reqPath => {
    if (reqPath === "/api/receipts/rcpt-lp56-epoch") {
      return {
        state: "completed",
        result: {
          ok: true,
          threadId: tid,
          deliveryState: "queued",
          queued: true,
          queuedMessages: [{ id: "q-stale", text: "旧 epoch 快照" }],
          queueEpoch: "ep-old",
          queueRevision: 1,
        },
      };
    }
    if (reqPath === "/api/receipts/rcpt-lp56-404") {
      throw Object.assign(new Error("not found"), { code: 404 });
    }
    if (reqPath === "/api/read/sendState") {
      return {
        ok: true,
        confirmed: true,
        threadId: tid,
        clientUserMessageId: "cid-lp56-404",
        deliveryState: "queued",
        queueSyncPending: true,
        queuedMessages: [{ id: "q-404-stale", text: "滞后快照" }],
        queueEpoch: "ep-old",
        queueRevision: 1,
      };
    }
    return { ok: true };
  });
  fx.live.getState().ingestQueueSnapshot(
    tid,
    {
      queuedMessages: [{ id: "q-cur", text: "新 epoch 队列" }],
      queueEpoch: "ep-new",
      queueRevision: 3,
    },
    { authoritative: true },
  );
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-lp56-epoch",
    receiptId: "rcpt-lp56-epoch",
    threadId: tid,
    action: "send",
    draft: { text: "排队消息" },
    state: "unknown",
  });
  const epochOut = await fx.composer.pollPendingReceipt("main", "rcpt-lp56-epoch");
  assert.equal(epochOut.state, "queued");
  assert.equal(
    fx.queueCalls.filter(c => c.kind === "reloadQueue" && c.tid === tid).length,
    1,
    "pollPendingReceipt 跨 epoch 非权威快照触发 needsReload 时必须补读 reloadQueue",
  );

  // 2) verifySendStateAfter404 遇 needsReload 或 queueSyncPending:true 也必须触发 reloadQueue
  fx.queueCalls.length = 0;
  fx.receipt.getState().setPending("main", {
    clientMessageId: "cid-lp56-404",
    receiptId: "rcpt-lp56-404",
    threadId: tid,
    action: "send",
    draft: { text: "404 排队消息" },
    state: "unknown",
  });
  const out404 = await fx.composer.pollPendingReceipt("main", "rcpt-lp56-404");
  assert.equal(out404.state, "queued");
  assert.equal(
    fx.queueCalls.filter(c => c.kind === "reloadQueue" && c.tid === tid).length,
    1,
    "404 sendState 结算遇 needsReload 或 queueSyncPending 时必须补读 reloadQueue",
  );

  // 3) [B3] 行为契约：发送中/仅入队不插正文，直发确认进入正文并在空快照下不消失，原生到达接替去重
  const baseTurns = [{ id: "turn-0", status: "completed", items: [{ id: "u-0", type: "userMessage", text: "历史提问" }] }];
  const ownerB3 = "main";
  fx.receipt.getState().setPending(ownerB3, {
    clientMessageId: "client-b3-1",
    receiptId: "rcpt-b3-1",
    threadId: "thread-b3-send",
    action: "send",
    draft: { text: "第一条直发" },
    state: "sending",
  });
  const whileSending = fx.receipt.getState().reconcileOwnerTurns(ownerB3, baseTurns, { threadId: "thread-b3-send" }).turns;
  assert.equal(
    whileSending.flatMap(t => t.items).some(i => i.clientId === "client-b3-1"),
    false,
    "发送中未获成功回执不得提前插正文",
  );
  fx.receipt.getState().clearPendingForTarget(ownerB3, buildReceiptTargetKey({ threadId: "thread-b3-send" }));
  fx.receipt.getState().recordConfirmedMessage(ownerB3, {
    clientMessageId: "client-b3-1",
    threadId: "thread-b3-send",
    turnId: "turn-1",
    status: "confirmed",
    text: "第一条直发",
  });
  const afterAccepted = fx.receipt.getState().reconcileOwnerTurns(ownerB3, baseTurns, { threadId: "thread-b3-send" }).turns;
  assert.equal(afterAccepted.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length, 1, "直发确认后必须在正文展示 1 次");
  const afterEmpty = fx.receipt.getState().reconcileOwnerTurns(ownerB3, [], { threadId: "thread-b3-send" }).turns;
  assert.equal(afterEmpty.flatMap(t => t.items).filter(i => i.clientId === "client-b3-1").length, 1, "迟到空快照不得令已确认消息消失");
  const nativeTurns = [
    ...baseTurns,
    { id: "turn-1", status: "inProgress", items: [{ id: "native-u-1", type: "userMessage", clientUserMessageId: "client-b3-1", text: "第一条直发" }] },
  ];
  const afterNative = fx.receipt.getState().reconcileOwnerTurns(ownerB3, nativeTurns, { threadId: "thread-b3-send" }).turns;
  const matchedNative = afterNative
    .flatMap(t => t.items)
    .filter(i => i.type === "userMessage" && (i.clientId === "client-b3-1" || i.clientUserMessageId === "client-b3-1"));
  assert.equal(matchedNative.length, 1, "原生到达必须按稳定身份接替去重");
  assert.equal(matchedNative[0].id, "native-u-1");
  fx.composer.dispose();

  // 4) [QA-R1 / QA-R2] 写时复制防 delta 双写、unread:false 不误标未读、isQueuedSendResult、队列版本防覆写、replaceTranscriptEvents 与 canSendNow 默认可用
  const prevSession = coreStateMod.session;
  const scope = "qa-r2-lp56-scope";
  try {
    coreStateMod.setSession({ device: { id: scope }, capabilities: { sideThreads: true } });
    const sharedId = "t-r2-lp56";
    const mainTurn = { id: "turn-1", status: "inProgress", items: [{ id: "m-1", type: "agentMessage", status: "inProgress", text: "Hello" }] };
    const store = liveStoreProtoMod.putLiveThreadStore(scope, sharedId, {
      thread: { id: sharedId, status: { type: "active" }, priority: { active: true, attentionState: "active" } },
      turns: new Map([["turn-1", mainTurn]]),
      active: true,
    });
    liveIngestMod.ingestBackgroundThreadEvent(
      scope,
      { method: "item/agentMessage/delta" },
      { threadId: sharedId, turnId: "turn-1", itemId: "m-1", delta: " World" },
      { selectedId: sharedId, allowSelected: true },
    );
    assert.notEqual(store.turns.get("turn-1"), mainTurn, "live-ingest 写时复制不得共享原 turn 引用");
    assert.equal(mainTurn.items[0].text, "Hello", "live-ingest 不得就地篡改原 turn.items");
    assert.equal(store.turns.get("turn-1").items[0].text, "Hello World");
    liveIngestMod.ingestBackgroundThreadEvent(
      scope,
      { method: "turn/completed" },
      {
        threadId: sharedId,
        turn: { id: "turn-1", status: "completed", items: [{ id: "m-1", type: "agentMessage", status: "completed", text: "Hello World" }] },
      },
      { selectedId: sharedId, allowSelected: true, unread: false },
    );
    assert.equal(store.thread.priority.attentionState, "idle", "前台已读 unread:false 不得误标 unread");
  } finally {
    liveStoreProtoMod.clearLiveThreadStores(scope);
    coreStateMod.setSession(prevSession);
  }
  assert.equal(composerCtrlMod.isQueuedSendResult({ ok: true, deliveryState: "accepted", queuedMessages: [] }), false);
  assert.equal(composerCtrlMod.isQueuedSendResult({ ok: true, queueSyncPending: true }), true);
  const newerServerThread = { id: "t-q", queueRevision: 3, queuedMessages: [{ id: "M1" }, { id: "M2" }] };
  sessionModelMod.reconcileThreadReadSnapshot(newerServerThread, null, {
    queueChanged: true,
    notifiedQueue: [{ id: "M1" }],
    notifiedQueueRevision: 2,
  });
  assert.deepEqual(
    newerServerThread.queuedMessages.map(m => m.id),
    ["M1", "M2"],
  );
  const localEvents = new Map([
    ["turn-old:c-old", { turnId: "turn-old", item: { id: "c-old", type: "contextCompaction", completed: true }, beforeItemId: null }],
    ["turn-new:c-live", { turnId: "turn-new", item: { id: "c-live", type: "contextCompaction", completed: false }, beforeItemId: null }],
  ]);
  teMod.replaceTranscriptEvents([], 2, {
    targetMap: localEvents,
    versionsMap: new Map([
      ["turn-old:c-old", 1],
      ["turn-new:c-live", 5],
    ]),
  });
  assert.equal(localEvents.has("turn-old:c-old"), false);
  assert.equal(localEvents.has("turn-new:c-live"), true);
  const projectedQ = viewProjMod.projectQueuedMessages([{ id: "q-def", text: "无显式 canSendNow" }]);
  assert.equal(projectedQ[0].canSendNow, true, "未显式传 canSendNow 时须按 !== false 默认启用");

  // 5) C2-0086：applyPaneQueueSnapshotOrReload 8 组组合矩阵
  for (const [name, paneQueueVersion, result, opts, outcome, expectApplied, expectReload] of [
    ["非权威无快照无 pending 不重拉", 1, { ok: true }, { authoritative: false, readVersion: 1 }, null, false, false],
    ["非权威无快照但 queueSyncPending 触发重拉", 1, { queueSyncPending: true }, { authoritative: false, readVersion: 1 }, null, false, true],
    ["非权威版本匹配应用且不重拉", 2, { queuedMessages: [{ id: "q1" }] }, { authoritative: false, readVersion: 2 }, { needsReload: false }, true, false],
    [
      "非权威版本匹配但 outcome.needsReload 触发重拉",
      2,
      { queuedMessages: [{ id: "q1" }] },
      { authoritative: false, readVersion: 2 },
      { needsReload: true },
      true,
      true,
    ],
    ["非权威版本失配且无版本号跳过应用并重拉", 3, { queuedMessages: [{ id: "q1" }] }, { authoritative: false, readVersion: 2 }, null, false, true],
    [
      "非权威版本失配但带有效版本号直接应用",
      3,
      { queuedMessages: [{ id: "q1" }], queueEpoch: "ep-1", queueRevision: 4 },
      { authoritative: false, readVersion: 2 },
      { needsReload: false },
      true,
      false,
    ],
    [
      "权威带快照即使失配与 pending 也仅覆盖不重拉",
      5,
      { queuedMessages: [], queueSyncPending: true },
      { authoritative: true, readVersion: 1, reloadWhenMissing: true },
      { needsReload: true },
      true,
      false,
    ],
    ["权威缺快照且 reloadWhenMissing 触发重拉", 5, { ok: true }, { authoritative: true, readVersion: 5, reloadWhenMissing: true }, null, false, true],
  ]) {
    const appliedCalls = [];
    let reloadCalls = 0;
    const target = {
      state: { queueVersion: paneQueueVersion },
      applyQueueSnapshot(messages, edits, snapshot, options) {
        appliedCalls.push({ messages, edits, snapshot, options });
        return outcome;
      },
      reloadQueue: () => {
        reloadCalls += 1;
        return Promise.reject(new Error("expected-swallowed"));
      },
    };
    const needsReload = sessionModelMod.applyPaneQueueSnapshotOrReload(target, "t-q", result, opts);
    assert.equal(appliedCalls.length > 0, expectApplied, name);
    assert.equal(needsReload, expectReload, name);
    assert.equal(reloadCalls > 0, expectReload, name);
  }
});

test("LP-0290：Claude/AGY send 与 editMessage 未知/pending/404 回执自动核对 /api/read/sendState、未派发恢复、正常等待不标 unknown 与 AGY 编辑 404 清展示强刷（搬自 11-compaction-fork-scheduled.case.mjs:2508,2539,2569,2622,2646,2667）", async () => {
  const viewProjMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const claudeTid = "claude-11111111-1111-4111-8111-111111111111";
  const agyTid = "antigravity-11111111-1111-4111-8111-111111111111";

  // 1) C2-0939：Claude send / editMessage 查回执返回 unknown -> 依次查两次 /api/read/sendState -> 仅明确 notDelivered+notSent 恢复草稿、清 pending、提示未送达、停轮询且绝不重发
  for (const action of ["send", "editMessage"]) {
    const reqs = [];
    const fx = createPendingSend02Fixture(async (reqPath, body) => {
      reqs.push({ path: reqPath, body });
      if (reqs.length === 1) return { requestId: "send-receipt-1", state: "unknown", result: { message: "送达状态未知" } };
      if (reqs.length === 2) return { threadId: claudeTid, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" };
      return { threadId: claudeTid, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", notSent: true };
    });
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-1",
      receiptId: "send-receipt-1",
      threadId: claudeTid,
      backend: "claude",
      action,
      draft: { text: `未送达稿-${action}` },
      state: "sending",
    });
    const out = await fx.composer.pollPendingReceipt("main", "send-receipt-1");
    assert.equal(out.state, "failed", `${action}：明确未派发应结案为 failed`);
    assert.deepEqual(
      reqs.map(r => r.path),
      ["/api/receipts/send-receipt-1", "/api/read/sendState", "/api/read/sendState"],
      `${action}：须依次查回执与两次 /api/read/sendState`,
    );
    if (action === "editMessage") {
      assert.equal((await fx.composer.listFailedRecoveries(claudeTid)).length, 1, "editMessage：行内编辑未送达稿须保留在失败恢复条");
    } else {
      assert.equal((await fx.composer.loadDraft(claudeTid))?.text, `未送达稿-${action}`, `${action}：输入必须自动恢复至空草稿槽位（LP-0572）`);
      assert.equal((await fx.composer.listFailedRecoveries(claudeTid)).length, 0, `${action}：自动落盘后不得残留冗余失败恢复条`);
    }
    assert.equal(targetPending(fx.receipt, "main", claudeTid), null, `${action}：锁定必须解除`);
    assert.match(fx.notices.at(-1)?.msg ?? "", /消息没有送达/);
    assert.equal(fx.notices.at(-1)?.isErr, true);
    assert.ok(!reqs.some(r => r.path.startsWith("/api/action/")), "绝不自动重发");
    assert.equal(fx.timers.filter(t => !t.cleared).length, 0, "已结案不再轮询");
    if (action === "editMessage") {
      assert.ok(
        fx.queueCalls.some(c => c.kind === "cancelMessageEdit"),
        "editMessage 未送达恢复前须退出行内编辑",
      );
    }
    fx.composer.dispose();
  }

  // 2) C2-0939 伴随回归：旧超时结案、串会话或 outcomeUnknown:true 均不能当作未派发，继续 5s 只读核对且不重发
  for (const invalid of [{ threadId: "claude-other", notSent: true }, {}, { notSent: true, outcomeUnknown: true }]) {
    const reqs = [];
    const fx = createPendingSend02Fixture(async reqPath => {
      reqs.push(reqPath);
      if (reqs.length === 1) return { requestId: "send-receipt-1", state: "unknown", result: {} };
      if (reqs.length === 2) return { threadId: claudeTid, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" };
      return { threadId: claudeTid, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", ...invalid };
    });
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-1",
      receiptId: "send-receipt-1",
      threadId: claudeTid,
      backend: "claude",
      action: "send",
      draft: { text: "不可误判未派发" },
      state: "sending",
    });
    const out = await fx.composer.pollPendingReceipt("main", "send-receipt-1");
    assert.equal(out.state, "unknown");
    assert.equal((await fx.composer.listFailedRecoveries(claudeTid)).length, 0);
    assert.equal(targetPending(fx.receipt, "main", claudeTid)?.receiptId, "send-receipt-1");
    assert.deepEqual(
      fx.timers.filter(t => !t.cleared).map(t => t.ms),
      [5000],
      "5 秒后只读核对",
    );
    assert.ok(reqs.every(p => !p.startsWith("/api/action/")));
    fx.composer.dispose();
  }

  // 3) C2-0941：Claude 正常 pending 轮询仍保 pending（不标 unknown、不显横幅），unknown 初期无按钮、满 3 分钟显示「放弃等待」，Codex 保留「查回执」「已人工确认」
  {
    const nowMs = 1_000_000;
    const fx = createPendingSend02Fixture(
      async reqPath => {
        if (reqPath === "/api/receipts/send-receipt-p") return { requestId: "send-receipt-p", state: "pending", result: {} };
        return { threadId: claudeTid, clientUserMessageId: "client-p", confirmed: false, deliveryState: "pending" };
      },
      { now: () => nowMs },
    );
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-p",
      receiptId: "send-receipt-p",
      threadId: claudeTid,
      backend: "claude",
      action: "send",
      createdAt: nowMs - 6000,
      draft: { text: "正常等待" },
      state: "sending",
    });
    const pendOut = await fx.composer.pollPendingReceipt("main", "send-receipt-p");
    assert.equal(pendOut.state, "pending");
    const afterPend = targetPending(fx.receipt, "main", claudeTid);
    assert.equal(afterPend?.state, "sending", "正常 pending 轮询绝不能误改成 unknown");
    assert.deepEqual(viewProjMod.projectPendingReceipts(afterPend, { backend: "claude" }), [], "Claude 正常 pending 不展示横幅");
    assert.deepEqual(
      fx.timers.filter(t => !t.cleared).map(t => t.ms),
      [2000],
      "pending 态应保持 2 秒只读轮询",
    );
    const unknownItem = viewProjMod.projectPendingReceipts({ ...afterPend, state: "unknown" }, { backend: "claude" })[0];
    assert.match(unknownItem.bannerText, /正在确认消息送达，确认后会自动更新/);
    const viewEarly = composerCtrlMod.resolvePendingReceiptBannerView(unknownItem, { backend: "claude", connected: true, nowMs });
    assert.equal(viewEarly.showCheck, false);
    assert.equal(viewEarly.showManual, false);
    assert.equal(viewEarly.canGiveUp, false, "未满 3 分钟无任何按钮");
    const viewAfter3Min = composerCtrlMod.resolvePendingReceiptBannerView(unknownItem, { backend: "claude", connected: true, nowMs: nowMs + 175_000 });
    assert.equal(viewAfter3Min.canGiveUp, true, "满 3 分钟显示放弃等待");
    const codexUnknown = viewProjMod.projectPendingReceipts(
      { ...afterPend, threadId: "codex-thread", backend: "codex", state: "unknown" },
      { backend: "codex" },
    )[0];
    const codexView = composerCtrlMod.resolvePendingReceiptBannerView(codexUnknown, { backend: "codex", connected: true, nowMs });
    assert.equal(codexView.showCheck, true);
    assert.equal(codexView.showManual, true);
    assert.equal(codexView.canGiveUp, false);
    fx.composer.dispose();
  }

  // 4) AGY 未知回执：经 sendState 接受后静默结案；迟到原生拒绝只提示原文一次、不查第二次 sendState
  {
    let sendStateGate = null;
    const reqs = [];
    const fx = createPendingSend02Fixture(async reqPath => {
      reqs.push(reqPath);
      if (reqPath.startsWith("/api/receipts/")) return { requestId: "agy-rcpt-1", state: "unknown", result: {} };
      return await new Promise(resolve => {
        sendStateGate = resolve;
      });
    });
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-agy-1",
      receiptId: "agy-rcpt-1",
      threadId: agyTid,
      backend: "antigravity",
      action: "send",
      agySending: true,
      draft: { text: "agy 等待" },
      state: "sending",
    });
    const polling = fx.composer.pollPendingReceipt("main", "agy-rcpt-1");
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    assert.deepEqual(
      viewProjMod.projectPendingReceipts(targetPending(fx.receipt, "main", agyTid), { backend: "antigravity" }),
      [],
      "先只读核对原生证据期间不得提前闪出待确认横幅",
    );
    sendStateGate({ threadId: agyTid, clientUserMessageId: "client-agy-1", confirmed: true, deliveryState: "accepted", messageId: "native-message" });
    const okOut = await polling;
    assert.equal(okOut.state, "completed");
    assert.equal(targetPending(fx.receipt, "main", agyTid), null);
    assert.deepEqual(fx.notices, []);
    assert.ok(reqs.every(p => !p.startsWith("/api/action/")));
    fx.composer.dispose();
  }
  {
    const raw = " Native error\n  detail ";
    const reqs = [];
    const fx = createPendingSend02Fixture(async reqPath => {
      reqs.push(reqPath);
      if (reqPath.startsWith("/api/receipts/")) return { requestId: "agy-rcpt-fail", state: "unknown", result: {} };
      return { threadId: agyTid, clientUserMessageId: "client-agy-fail", confirmed: false, deliveryState: "failed", message: raw };
    });
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-agy-fail",
      receiptId: "agy-rcpt-fail",
      threadId: agyTid,
      backend: "antigravity",
      action: "send",
      agySending: true,
      draft: { text: "agy 拒绝恢复" },
      state: "sending",
    });
    const failOut = await fx.composer.pollPendingReceipt("main", "agy-rcpt-fail");
    assert.equal(failOut.state, "failed");
    assert.equal(targetPending(fx.receipt, "main", agyTid), null);
    assert.equal((await fx.composer.loadDraft(agyTid))?.text, "agy 拒绝恢复", "AGY send 失败输入须自动恢复至空草稿槽位（LP-0572）");
    assert.equal((await fx.composer.listFailedRecoveries(agyTid)).length, 0, "自动落盘后不得残留冗余失败恢复条");
    assert.deepEqual(fx.notices, [{ msg: raw, isErr: true }], "AGY 迟到原生拒绝只提示原文一次");
    assert.deepEqual(reqs, ["/api/receipts/agy-rcpt-fail", "/api/read/sendState"]);
    fx.composer.dispose();
  }

  // 5) C2-0944：AGY editMessage 404 -> sendState 确认后（无原位 handoff）关闭行内编辑、清除已确认展示缓存并强刷；未知时 5s 轮询；满 3 分钟放弃等待先退编辑再恢复
  {
    const fx = createPendingSend02Fixture(async reqPath => {
      if (reqPath.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
      return { threadId: agyTid, clientUserMessageId: "client-agy-edit", confirmed: true, deliveryState: "accepted", messageId: "native-edited-msg" };
    });
    fx.composer.setRuntimeHooks({ onApplyAcceptedMessageEdit: () => null });
    fx.receipt.getState().recordConfirmedMessage("main", {
      clientMessageId: "old-sent-display",
      threadId: agyTid,
      status: "confirmed",
      text: "旧展示缓存",
    });
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-agy-edit",
      receiptId: "rcpt-agy-edit-404",
      threadId: agyTid,
      backend: "antigravity",
      action: "editMessage",
      draft: { text: "修改稿" },
      state: "unknown",
    });
    const out = await fx.composer.pollPendingReceipt("main", "rcpt-agy-edit-404");
    assert.equal(out.state, "completed");
    assert.equal(targetPending(fx.receipt, "main", agyTid), null);
    assert.equal(fx.queueCalls.filter(c => c.kind === "cancelMessageEdit").length, 1, "核对成功后必须退出行内编辑态");
    assert.equal(
      fx.receipt.getState().owners.main?.confirmedMessages.filter(m => m.threadId === agyTid).length,
      0,
      "无原位 handoff 时必须清理该会话已确认展示缓存",
    );
    assert.deepEqual(fx.reloads, [{ tid: agyTid, force: true }], "核对成功后必须强制重选刷新会话");
    fx.composer.dispose();
  }
  {
    const nowBox = { value: 2_000_000 };
    const fx = createPendingSend02Fixture(
      async reqPath => {
        if (reqPath.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
        return { threadId: agyTid, clientUserMessageId: "client-agy-edit-2", confirmed: false, deliveryState: "unknown" };
      },
      { now: () => nowBox.value },
    );
    fx.receipt.getState().setPending("main", {
      clientMessageId: "client-agy-edit-2",
      receiptId: "rcpt-agy-edit-unk",
      threadId: agyTid,
      backend: "antigravity",
      action: "editMessage",
      createdAt: nowBox.value - 6000,
      draft: { text: "修改稿2" },
      state: "unknown",
    });
    await fx.composer.pollPendingReceipt("main", "rcpt-agy-edit-unk");
    assert.equal(targetPending(fx.receipt, "main", agyTid)?.receiptId, "rcpt-agy-edit-unk");
    assert.deepEqual(
      fx.timers.filter(t => !t.cleared).map(t => t.ms),
      [5000],
    );
    nowBox.value += 180_000;
    let editing = { threadId: agyTid, turnId: "t1", messageId: "m1" };
    let editingDuringRecover = "unset";
    const gaveUp = await fx.composer.giveUpPendingReceipt("main", {
      threadId: agyTid,
      editingThreadId: agyTid,
      confirm: async () => true,
      onClearEditingMessage: () => {
        const prev = editing;
        editing = null;
        return prev;
      },
      onRecoverDraft: async () => {
        editingDuringRecover = editing;
      },
    });
    assert.equal(gaveUp, true);
    assert.equal(editingDuringRecover, null, "放弃等待恢复输入前必须先退出行内编辑态");
    assert.equal(targetPending(fx.receipt, "main", agyTid), null);
    fx.composer.dispose();
  }
});

test("LP-0664：Antigravity 技能目录读取与缓存命中按实例隔离同步 nativeCapabilities.fork/forkHistory，并支持旧缓存缺 forkHistory 后台补探与 forkHistoryProbed 守卫（搬自 11-compaction-fork-scheduled.case.mjs:2122 & skills.js:216,481,756）", async () => {
  const catalogCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { live, receipt, sessionStore } = createLiveStore02Fixture();
  const nowBox = { value: 50_000_000 };
  const skillDisk = new Map();
  const netReqs = [];
  let nextResp = null;

  const agyTid = "antigravity-664-1";
  sessionStore.setState({ selectedThreadId: agyTid, connected: true });
  live.getState().ingestThreadMeta(agyTid, {
    id: agyTid,
    backend: "antigravity",
    instanceId: "agy:1",
    nativeId: "native-664-1",
    cwd: "/repo/agy664",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: {},
  });

  const controller = catalogCtrlMod.createComposerCatalogController(
    {
      transport: {
        requestJson: async (reqPath, body) => {
          netReqs.push({ reqPath, body });
          return typeof nextResp === "function" ? nextResp(reqPath, body) : nextResp;
        },
        getAuthScope: () => "scope-664",
        getAuthEpoch: () => 1,
        now: () => nowBox.value,
      },
      receiptStore: receipt,
      threadLiveStore: live,
      sessionStore,
    },
    {
      skillStore: {
        get: async (owner, key) => skillDisk.get(`${owner}|${key}`) ?? null,
        set: async (owner, key, val) => {
          skillDisk.set(`${owner}|${key}`, val);
        },
      },
      isOnline: () => true,
      isInstanceEnabled: () => true,
    },
  );

  // 1) 分批乱序到达：先通过技能目录收到 forkHistory:true，再收到 fork:true -> 保留既有 forkHistory 并同步开放历史分支
  nextResp = {
    backend: "antigravity",
    instanceId: "agy:1",
    cwd: "/repo/agy664",
    data: [{ name: "wf", path: "antigravity-skill:wf", command: "wf", backend: "antigravity" }],
    nativeCapabilities: { forkHistory: true },
  };
  const snap1 = await controller.loadSkills({ backend: "antigravity", instanceId: "agy:1", threadId: agyTid, cwd: "/repo/agy664", forceReload: true });
  assert.equal(snap1.forkHistoryProbed, true, "AGY 技能目录拉取后须标记 forkHistoryProbed:true");
  assert.equal(live.getState().byThreadId[agyTid]?.thread?.nativeCapabilities?.forkHistory, true, "技能目录 nativeCapabilities.forkHistory 须同步至主会话");
  assert.equal(live.getState().byThreadId[agyTid]?.thread?.capabilities?.forkHistory, false, "fork 未就绪时 forkHistory 尚不开放");

  nextResp = {
    backend: "antigravity",
    instanceId: "agy:1",
    cwd: "/repo/agy664",
    data: [{ name: "wf", path: "antigravity-skill:wf", command: "wf", backend: "antigravity" }],
    nativeCapabilities: { fork: true },
  };
  await controller.loadSkills({ backend: "antigravity", instanceId: "agy:1", threadId: agyTid, cwd: "/repo/agy664", forceReload: true });
  assert.equal(live.getState().byThreadId[agyTid]?.thread?.capabilities?.forkThread, true, "随后收到 fork:true 必须同步开放 forkThread");
  assert.equal(live.getState().byThreadId[agyTid]?.thread?.capabilities?.forkHistory, true, "随后收到 fork:true 必须保留既有 forkHistory 并开放历史分支");

  // 2) 不同实例 agy:2 返回 fork:false 不得串改 agy:1 主会话
  nextResp = {
    backend: "antigravity",
    instanceId: "agy:2",
    cwd: "/repo/agy664-other",
    data: [],
    nativeCapabilities: { fork: false, forkHistory: false },
  };
  await controller.loadSkills({ backend: "antigravity", instanceId: "agy:2", projectId: "p-other", cwd: "/repo/agy664-other", forceReload: true });
  assert.equal(live.getState().byThreadId[agyTid]?.thread?.capabilities?.forkHistory, true, "跨实例技能目录不得污染当前实例主会话能力");

  // 3) 旧版磁盘技能缓存缺少 forkHistory 布尔字段且未 forkHistoryProbed -> 后台触发一次补探并同步能力；旧服务端仍缺字段则标记 forkHistoryProbed 不再反复补探
  const agyTid2 = "antigravity-664-2";
  sessionStore.setState({ selectedThreadId: agyTid2 });
  live.getState().ingestThreadMeta(agyTid2, {
    id: agyTid2,
    backend: "antigravity",
    instanceId: "agy:3",
    nativeId: "native-664-2",
    cwd: "/repo/agy664-legacy",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: {},
  });
  const legacyKey = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "antigravity", instanceId: "agy:3", cwd: "/repo/agy664-legacy" });
  skillDisk.set(`scope-664|${legacyKey}`, {
    data: [{ name: "legacy-wf", path: "antigravity-skill:legacy-wf", command: "legacy-wf", backend: "antigravity" }],
    loadedAt: nowBox.value - 1000,
    epoch: "",
    backend: "antigravity",
    cwd: "/repo/agy664-legacy",
    nativeCapabilities: { fork: true, side: true },
    forkProbed: true,
  });
  const reqsBeforeProbe = netReqs.length;
  nextResp = {
    backend: "antigravity",
    instanceId: "agy:3",
    cwd: "/repo/agy664-legacy",
    data: [{ name: "legacy-wf", path: "antigravity-skill:legacy-wf", command: "legacy-wf", backend: "antigravity" }],
    nativeCapabilities: { fork: true, side: true },
  };
  const probeDone = Promise.withResolvers();
  const liveSynced = Promise.withResolvers();
  const checkLiveForkReady = () => {
    if (live.getState().byThreadId[agyTid2]?.thread?.capabilities?.forkThread === true) liveSynced.resolve();
  };
  const unsubLiveProbe = live.subscribe(checkLiveForkReady);
  const unsubSkillProbe = controller.subscribeSkillCatalog(ev => {
    if (ev.scopeKey === legacyKey && ev.snapshot?.forkHistoryProbed === true) probeDone.resolve(ev);
  });
  try {
    await controller.loadSkills({ backend: "antigravity", instanceId: "agy:3", threadId: agyTid2, cwd: "/repo/agy664-legacy" });
    checkLiveForkReady();
    await waitPromiseWithTimeout(Promise.all([probeDone.promise, liveSynced.promise]), "旧缓存后台补探完成并同步主会话能力");
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    assert.equal(netReqs.length, reqsBeforeProbe + 1, "旧磁盘缓存缺 forkHistory 且未 forkHistoryProbed 须触发一次后台补探");
    assert.equal(live.getState().byThreadId[agyTid2]?.thread?.capabilities?.forkThread, true, "磁盘缓存与补探的 fork:true 须同步到主会话");
    const reqsAfterProbe = netReqs.length;
    await controller.loadSkills({ backend: "antigravity", instanceId: "agy:3", threadId: agyTid2, cwd: "/repo/agy664-legacy" });
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    assert.equal(netReqs.length, reqsAfterProbe, "补探记录 forkHistoryProbed:true 后不得反复探测");
  } finally {
    unsubLiveProbe();
    unsubSkillProbe();
    controller.dispose();
  }
});

/* ============================================================================
 * LPK-root-sweep-p0-03：LP-0097 / LP-0093 / LP-0540 / LP-0068 / LP-0549 / LP-0293 / LP-0213 / LP-0257
 * ========================================================================== */

let sharedSweepSsrServer = null;
async function getSweepSsrServer() {
  if (!sharedSweepSsrServer) {
    const { createServer } = await import("vite");
    const repoRoot = path.resolve(import.meta.dirname, "..");
    sharedSweepSsrServer = await createServer({
      configFile: path.join(repoRoot, "apps/elves-workspace/vite.config.ts"),
      root: path.join(repoRoot, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return sharedSweepSsrServer;
}

test.after(async () => {
  if (sharedSweepSsrServer) {
    await sharedSweepSsrServer.close();
    sharedSweepSsrServer = null;
  }
});

function waitPromiseWithTimeout(promise, label, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${label} 超时 (${timeoutMs}ms)`)), timeoutMs);
    timer.unref?.();
    Promise.resolve(promise).then(
      val => {
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function createEditValidationInputBase(overrides) {
  return {
    quotes: [],
    inlineQuotes: [],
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
    messageEditModelSettingsSupported: false,
    ...overrides,
  };
}

const SWEEP_EMPTY_DRAFT_FIELDS = Object.freeze({
  fileMentions: [],
  skills: [],
  inlineQuotes: [],
  quotes: [],
  attachments: [],
  goalMode: false,
  scheduledAtMs: null,
});

async function loadSweepComposerModules() {
  const server = await getSweepSsrServer();
  const [composerCtrlMod, composerModelMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/runtime/composerController.ts"),
    server.ssrLoadModule("/src/workspace/conversation/composerModel.ts"),
  ]);
  return { server, composerCtrlMod, composerModelMod, emptyDraft: SWEEP_EMPTY_DRAFT_FIELDS };
}

function resetSweepSessionStore() {
  sessionStoreMod.useSessionStore.getState().reset();
  return sessionStoreMod.useSessionStore;
}

function createDeferredReadConversationHarness({ threadId, deviceId, scope, readCache, ssrConvCtrlMod, sidebarStoreMod }) {
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sessionStore = resetSweepSessionStore();
  const sidebarStore = sidebarStoreMod.createSidebarStore();
  sessionStore.setState({ selectedThreadId: threadId, deviceId, authScope: scope, transportConnected: true });
  const deferredReads = [];
  const callJson = async (url, init) => {
    const body = init?.body ?? init ?? {};
    if (url === "/api/read/thread") {
      return await new Promise(resolve => deferredReads.push({ threadId: body.threadId, resolve }));
    }
    if (url === "/api/read/history") {
      return { ok: true, threadId: body.threadId, data: [], nextCursor: null };
    }
    return { ok: true };
  };
  const conv = ssrConvCtrlMod.createConversationController({
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore,
    sidebarStore,
    readCache,
    transport: {
      requestJson: callJson,
      randomId: () => `id-${Math.random().toString(36).slice(2, 8)}`,
      getAuthScope: () => scope,
      getAuthEpoch: () => 1,
      getDeviceId: () => deviceId,
    },
  });
  return { liveStore, receiptStore, sessionStore, sidebarStore, deferredReads, conv };
}

test("[LP-0097][sweep] ConversationMessageRow 活动组内错误条目透传 entry.errorPayload 渲染紧凑无边框 ActivityErrorRow", async () => {
  const server = await getSweepSsrServer();
  const rowMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationMessageRow.tsx");
  const errorPayload = {
    message: "Antigravity 过程错误：工具调用失败",
    additionalDetails: "upstream_detail=timeout",
    isActivityError: true,
    canRetry: false,
  };
  const htmlWithDetail = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      rowMod.renderSpecialRoleRow({
        item: {
          id: "act-lp0097",
          role: "activity",
          turnId: "t-agy-97",
          activityGroupId: "grp-97",
          activityCollapsible: false,
          activityEntries: [
            {
              kind: "error",
              id: "err-act-97",
              message: errorPayload.message,
              additionalDetails: errorPayload.additionalDetails,
              errorPayload,
            },
          ],
        },
        paneKind: "main",
        backend: "antigravity",
      }),
    ),
  );
  assert.ok(htmlWithDetail.includes("activity-error-details"), "带扩展详情的活动组错误条目透传 entry.errorPayload 后必须渲染 activity-error-details");
  assert.ok(!htmlWithDetail.includes('data-role="transcript-error-item"'), "活动组过程错误不得退化为轮次终态 transcript-error-item");

  const htmlCompact = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      rowMod.renderSpecialRoleRow({
        item: {
          id: "act-lp0097-plain",
          role: "activity",
          turnId: "t-agy-97",
          activityGroupId: "grp-97-plain",
          activityCollapsible: false,
          activityEntries: [
            {
              kind: "error",
              id: "err-act-97-plain",
              message: errorPayload.message,
              errorPayload: { message: errorPayload.message, isActivityError: true, canRetry: false },
            },
          ],
        },
        paneKind: "main",
        backend: "antigravity",
      }),
    ),
  );
  assert.ok(htmlCompact.includes('data-role="activity-error-row"'), "无额外详情的活动组错误条目透传 entry.errorPayload 后必须渲染紧凑无边框 ActivityErrorRow");
  assert.ok(!htmlCompact.includes('data-role="transcript-error-item"'), "无额外详情的活动组错误不得退化为 transcript-error-item");
});

test("[LP-0093][sweep] WorkspaceRootApp 历史已回退发送失败经单源 resolveRevertedEditComposerBackfill 退出幽灵编辑态、回填并聚焦主输入区", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const rootSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.ok(
    rootSrc.includes("resolveRevertedEditComposerBackfill"),
    "WorkspaceRootApp 必须单源调用 composerController.resolveRevertedEditComposerBackfill 而非重复实现",
  );

  const makeRevertedEditArgs = ({
    text,
    receiptId,
    clientUserMessageId,
    error,
    draftText,
    applyRestoredDraft,
    focusPromptEditor,
    forceSelectThread,
    onClearEdit,
    onNotice,
  }) => ({
    validationInput: createEditValidationInputBase({
      threadId: "claude-reverted-fail",
      selectedThreadId: "claude-reverted-fail",
      turnId: "last-turn",
      messageId: "user-last",
      backend: "claude",
      text,
      originalText: "旧问题",
    }),
    submitMessageEdit: async () => ({
      status: "failed",
      receiptId,
      clientUserMessageId,
      revertedBeforeFail: true,
      error,
    }),
    clearUnread: () => {},
    reloadThread: async () => {},
    forceSelectThread: forceSelectThread ?? (async () => {}),
    loadSidebar: async () => {},
    isStillSameSelection: () => true,
    isStillSameScope: () => true,
    isStillEditingThis: () => true,
    getCurrentDraft: () => ({
      text: draftText,
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    }),
    applyRestoredDraft,
    focusPromptEditor: focusPromptEditor ?? (() => {}),
    onStartSubmitting: () => {},
    onClearEdit: onClearEdit ?? (() => {}),
    onEditError: () => {},
    onEditOnboarding: () => {},
    onNotice: onNotice ?? (() => {}),
    onFinishSubmitting: () => {},
  });

  let cleared = 0;
  let focused = 0;
  let forcedThread = "";
  let restoredDraft = null;
  const notices = [];
  await rootMod.executeMainMessageEditSubmit(
    makeRevertedEditArgs({
      text: "回退后待重试的新问题",
      receiptId: "rcpt-93",
      clientUserMessageId: "cid-93",
      error: "历史已回退，修改后的消息未发送，可直接重新发送",
      draftText: "",
      forceSelectThread: async tid => {
        forcedThread = tid;
      },
      applyRestoredDraft: draft => {
        restoredDraft = draft;
      },
      focusPromptEditor: () => {
        focused += 1;
      },
      onClearEdit: () => {
        cleared += 1;
      },
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    }),
  );

  assert.equal(cleared, 1, "历史已回退发送失败必须自动退出幽灵编辑态");
  assert.equal(restoredDraft?.text, "回退后待重试的新问题", "主输入区为空时必须安全回填编辑正文");
  assert.equal(focused, 1, "回填主输入区后必须聚焦 #prompt 编辑器");
  assert.equal(forcedThread, "claude-reverted-fail", "已回退场景必须强刷会话对齐真实历史");
  assert.ok(notices.some(n => n.isErr && n.msg.includes("历史已回退")));

  // 主输入区已有草稿或附件时绝不覆盖
  let overwritten = false;
  await rootMod.executeMainMessageEditSubmit(
    makeRevertedEditArgs({
      text: "不应覆盖",
      receiptId: "rcpt-93-b",
      clientUserMessageId: "cid-93-b",
      error: "历史已回退",
      draftText: "用户已有草稿",
      applyRestoredDraft: () => {
        overwritten = true;
      },
    }),
  );
  assert.equal(overwritten, false, "主输入区已有内容时不得覆盖用户草稿");
});

test("[LP-0540][sweep] WorkspaceRootApp handleSubmitPrompt 透传发前门禁与新建预读参数并经 composer.submitMessage 精确拦截", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  assert.equal(typeof rootMod.buildMainSubmitMessageInput, "function", "WorkspaceRootApp 须导出并经 buildMainSubmitMessageInput 构造发送载荷");

  const notices = [];
  let codexDefaultsCalled = 0;
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const ctrl = composerCtrlMod.createComposerController({
    transport: {
      request: async () => ({ ok: true }),
      getAuthEpoch: () => 1,
      getAuthScope: () => "scope-540",
      getDeviceId: () => "dev-540",
      createIdempotencyKey: () => "idem-540",
    },
    liveStore,
    receiptStore,
    sessionStore: resetSweepSessionStore(),
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });

  const baseArgs = {
    ownerKey: MAIN_RECEIPT_OWNER_KEY,
    creating: false,
    threadId: "t-540",
    projectId: undefined,
    backend: "codex",
    instanceId: "codex:local",
    capabilities: { codexSessionDefaults: true, sessionPermissions: true, claudeProjectTrust: true },
    confirmClaudeProjectTrust: async () => true,
    draft: { prompt: "hello", model: "gpt-5" },
    connected: true,
    deleting: false,
    editingMessage: false,
    editingQueued: false,
    fastSaving: false,
    permissionsSaving: false,
    hasPendingReceipt: false,
    attachmentsLoading: false,
    quotaLimited: false,
    rememberedNewChat: { model: "gpt-5", reasoningEffort: "high", permissionMode: "default" },
    loadCodexCreationDefaults: async () => {
      codexDefaultsCalled += 1;
      throw new Error("默认设置读取超时");
    },
    isCreationContextCurrent: () => true,
    configuredSendMode: "queue",
  };

  const editBlocked = await ctrl.submitMessage(rootMod.buildMainSubmitMessageInput({ ...baseArgs, editingMessage: true }));
  assert.equal(editBlocked.status, "cancelled", "编辑态下普通发送必须拦截");

  notices.length = 0;
  const attBlocked = await ctrl.submitMessage(rootMod.buildMainSubmitMessageInput({ ...baseArgs, attachmentsLoading: true }));
  assert.equal(attBlocked.status, "cancelled");
  assert.equal(notices.at(-1)?.msg, "附件正在读取，请稍候再发送");

  notices.length = 0;
  const fastBlocked = await ctrl.submitMessage(rootMod.buildMainSubmitMessageInput({ ...baseArgs, fastSaving: true }));
  assert.equal(fastBlocked.status, "cancelled");
  assert.equal(notices.at(-1)?.msg, "正在保存 Fast 设置，请稍后再发送");

  notices.length = 0;
  const pendingBlocked = await ctrl.submitMessage(rootMod.buildMainSubmitMessageInput({ ...baseArgs, hasPendingReceipt: true }));
  assert.equal(pendingBlocked.status, "cancelled");
  assert.equal(pendingBlocked.error, "上次操作结果尚未确认，请先核对回执后再发送。");

  notices.length = 0;
  const createPayload = rootMod.buildMainSubmitMessageInput({
    ...baseArgs,
    creating: true,
    threadId: null,
    projectId: "proj-540",
  });
  assert.equal(createPayload.rememberedNewChat?.model, "gpt-5");
  assert.equal(typeof createPayload.loadCodexCreationDefaults, "function");
  const createBlocked = await ctrl.submitMessage(createPayload);
  assert.equal(codexDefaultsCalled, 1, "新建 Codex 会话发前必须调用 loadCodexCreationDefaults");
  assert.equal(createBlocked.status, "cancelled");
  assert.match(createBlocked.error ?? "", /无法确认新会话模型：默认设置读取超时/);
});

test("[LP-0549][sweep] ConversationDockStage 与 WorkspaceRootApp 透传 onReloadCompaction、online、canReload、isClaude 与 nativeCommands", async () => {
  const server = await getSweepSsrServer();
  const dockMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
  const rootSrc = fs.readFileSync(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.ok(rootSrc.includes("onReloadCompaction:"), "WorkspaceRootApp 必须向主会话透传 onReloadCompaction");

  const makeDockProps = overrides => ({
    props: {
      pane: {
        paneId: "main-pane",
        paneKind: "main",
        threadId: "t-comp-549",
        backend: "claude",
        bindingEpoch: 1,
        capabilities: { readOnly: false, canApprove: true },
      },
      compactionState: { state: "unknown", message: "压缩回执未知" },
      onCheckCompactionReceipt: () => {},
      onReloadCompaction: () => {},
      onManualUnlockCompaction: () => {},
      ...overrides,
    },
    currentDockMode: "expanded",
    updateDockMode: () => {},
    dispatchDockEvent: () => {},
    effectiveApprovals: [],
    effectiveQuestions: [],
    effectiveElicitations: [],
    hasActiveDock: false,
    compactComposerForDock: false,
    onSubmitPrompt: () => {},
    onPreviewAttachmentImage: () => {},
  });

  const offlineHtml = renderToStaticMarkup(React.createElement(dockMod.ConversationDockStage, makeDockProps({ compactionOnline: false, connected: false })));
  assert.ok(offlineHtml.includes("重新读取"), "透传 onReloadCompaction 时必须渲染「重新读取」按钮");
  assert.match(offlineHtml, /<button[^>]*disabled=""[^>]*aria-label="只查询压缩请求回执，不会重新提交"/, "离线时「查回执」按钮必须禁用");
  assert.match(offlineHtml, /<button[^>]*disabled=""[^>]*aria-label="从原生会话重新读取压缩状态"/, "离线时「重新读取」按钮必须禁用");

  const noReloadHtml = renderToStaticMarkup(
    React.createElement(dockMod.ConversationDockStage, makeDockProps({ compactionOnline: true, compactionCanReload: false })),
  );
  assert.match(noReloadHtml, /<button[^>]*disabled=""[^>]*aria-label="从原生会话重新读取压缩状态"/, "canReload=false 时「重新读取」按钮必须禁用");

  const claudePendingHtml = renderToStaticMarkup(
    React.createElement(
      dockMod.ConversationDockStage,
      makeDockProps({
        compactionState: { state: "pending", acknowledged: false, nativeConfirmed: false, startedAt: 1 },
        compactionIsClaude: true,
        compactionNativeCommands: [{ name: "compact", state: "pending" }],
      }),
    ),
  );
  assert.ok(!claudePendingHtml.includes('data-role="compaction-status-banner"'), "Claude 已受理 pending compact 时不得展示压缩恢复横幅");
});

test("[LP-0213][sweep] WorkspaceRootApp 经 composer.catalog.antigravityCommandSupported 按会话与项目 cwd 隔离判定 AGY 原生目标能力", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const catalogCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");
  assert.equal(typeof rootMod.resolveMainAntigravityGoalSupported, "function", "WorkspaceRootApp 须导出并经 composer.catalog 判定 AGY 目标能力");

  const live = createThreadLiveStore();
  const sessionStore = resetSweepSessionStore();
  let resp = {
    backend: "antigravity",
    instanceId: "agy:1",
    cwd: "/repo/proj-a",
    data: [],
    nativeCapabilities: { goal: true },
  };
  const catalog = catalogCtrlMod.createComposerCatalogController({
    transport: {
      requestJson: async () => resp,
      getAuthEpoch: () => 1,
      getAuthScope: () => "scope-213",
      getDeviceId: () => "dev-213",
      createIdempotencyKey: () => "k-213",
    },
    liveStore: live,
    sessionStore,
  });
  await catalog.loadSkills({ backend: "antigravity", instanceId: "agy:1", projectId: "proj-a", cwd: "/repo/proj-a", forceReload: true });
  resp = {
    backend: "antigravity",
    instanceId: "agy:1",
    cwd: "/repo/proj-b",
    data: [],
    nativeCapabilities: { goal: false },
  };
  await catalog.loadSkills({ backend: "antigravity", instanceId: "agy:1", projectId: "proj-b", cwd: "/repo/proj-b", forceReload: true });

  assert.equal(
    rootMod.resolveMainAntigravityGoalSupported({
      backend: "antigravity",
      catalog,
      creating: true,
      instanceId: "agy:1",
      projectId: "proj-a",
      cwd: "/repo/proj-a",
      thread: null,
    }),
    true,
    "项目 A 已确认 AGY goal 能力时应返回 true",
  );
  assert.equal(
    rootMod.resolveMainAntigravityGoalSupported({
      backend: "antigravity",
      catalog,
      creating: true,
      instanceId: "agy:1",
      projectId: "proj-b",
      cwd: "/repo/proj-b",
      thread: null,
    }),
    false,
    "项目 B 未开放 AGY goal 能力时不得从项目 A 泄漏",
  );
  assert.equal(
    rootMod.resolveMainAntigravityGoalSupported({
      backend: "codex",
      catalog,
      creating: true,
      instanceId: "codex:local",
      projectId: "proj-b",
      cwd: "/repo/proj-b",
      thread: null,
    }),
    true,
    "非 Antigravity 后端不受 AGY 目标能力限制",
  );
  catalog.dispose();
});

test("[LP-0257][sweep] WorkspaceRootApp useComposerModels 切换实例首帧同步命中 composer.catalog.peekCachedModels 热缓存", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const catalogCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");
  assert.equal(typeof rootMod.resolveActiveModelCatalogState, "function", "WorkspaceRootApp 须导出并经 resolveActiveModelCatalogState 首帧同步读取热缓存");

  const live = createThreadLiveStore();
  const sessionStore = resetSweepSessionStore();
  const hydratedEvents = [];
  const catalog = catalogCtrlMod.createComposerCatalogController({
    transport: {
      requestJson: async () => ({
        data: [{ id: "claude-sonnet-4-5", model: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" }],
        defaultModel: "claude-sonnet-4-5",
        defaultReasoningEffort: "high",
        ultraReasoningEnabled: true,
      }),
      getAuthEpoch: () => 1,
      getAuthScope: () => "scope-257",
      getDeviceId: () => "dev-257",
      createIdempotencyKey: () => "k-257",
    },
    liveStore: live,
    sessionStore,
  });
  catalog.subscribeModelHydrated(evt => hydratedEvents.push(evt));
  await catalog.loadModels({ backend: "claude", instanceId: "claude:wsl", forceReload: true });

  const nextOwner = JSON.stringify(["scope-257", "claude", "claude:wsl", ""]);
  const resolved = rootMod.resolveActiveModelCatalogState({
    catalog: {
      owner: JSON.stringify(["scope-257", "codex", "codex:local", ""]),
      list: [],
      defaultModel: "",
      defaultReasoningEffort: "",
      allowUltra: true,
      loadedAt: 0,
      ready: false,
      fastModeAvailability: null,
      fastModelAliases: null,
      error: "",
    },
    catalogOwner: nextOwner,
    scope: "scope-257",
    backend: "claude",
    instanceId: "claude:wsl",
    composerCatalog: catalog,
  });
  assert.equal(resolved.ready, true, "目标实例已有热缓存时首帧必须同步命中 ready:true");
  assert.equal(resolved.owner, nextOwner);
  assert.equal(resolved.list[0]?.id, "claude-sonnet-4-5", "首帧 0ms 必须直接展示缓存模型名");
  assert.equal(resolved.defaultModel, "claude-sonnet-4-5");

  const missOwner = JSON.stringify(["scope-257", "antigravity", "agy:cold", ""]);
  const missed = rootMod.resolveActiveModelCatalogState({
    catalog: resolved,
    catalogOwner: missOwner,
    scope: "scope-257",
    backend: "antigravity",
    instanceId: "agy:cold",
    composerCatalog: catalog,
  });
  assert.equal(missed.ready, false);
  assert.equal(missed.list.length, 0);
  catalog.dispose();
});

test("[LP-0068][sweep] 持久化目标与队列展示缓存全链路：conversationController、eventsBridge 与 WorkspaceRootApp 接线", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const threadCacheMod = await server.ssrLoadModule("/src/protocol/session/thread-cache.ts");
  const ssrCoreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const ssrCoreStoresMod = await server.ssrLoadModule("/src/protocol/core/stores.ts");
  const ssrCapsMod = await server.ssrLoadModule("/src/protocol/session/capabilities.ts");
  const ssrConvCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/conversationController.ts");
  const ssrEventsBridgeMod = await server.ssrLoadModule("/src/workspace/runtime/eventsBridge.ts");
  assert.equal(typeof rootMod.resolveMainThreadDisplayFallback, "function", "WorkspaceRootApp 须导出并接入展示缓存回退解析");

  const prevSession = ssrCoreStateMod.session;
  const prevReadScope = threadCacheMod.readScope;
  const origCachePut = ssrCoreStoresMod.readCache.put;
  const origCacheGet = ssrCoreStoresMod.readCache.get;
  const disk = new Map();
  const persistedWrites = [];
  ssrCoreStateMod.setSession({ device: { id: "dev-lp68", createdAtMs: 1 }, capabilities: {} });
  const scope68 = ssrCapsMod.privateInputScope(ssrCoreStateMod.session);
  threadCacheMod.setReadScope(scope68);
  threadCacheMod.threadDisplays.clear();
  ssrCoreStoresMod.readCache.put = async (scope, kind, id, value) => {
    disk.set(`${scope}|${kind}|${id}`, structuredClone(value));
    persistedWrites.push({ scope, kind, id, value: structuredClone(value) });
  };
  ssrCoreStoresMod.readCache.get = async (scope, kind, id) => {
    const hit = disk.get(`${scope}|${kind}|${id}`);
    return hit ? structuredClone(hit) : null;
  };

  try {
    const { liveStore, receiptStore, sessionStore, sidebarStore, deferredReads, conv } = createDeferredReadConversationHarness({
      threadId: "main-68",
      deviceId: "dev-lp68",
      scope: scope68,
      readCache: ssrCoreStoresMod.readCache,
      ssrConvCtrlMod,
      sidebarStoreMod,
    });

    const loadMain = conv.selectAndLoadThread("main-68");
    await Promise.resolve();
    const firstRead = deferredReads.shift();
    firstRead.resolve({
      thread: {
        id: "main-68",
        backend: "codex",
        model: "gpt-5",
        status: { type: "active" },
        readOnly: false,
        requests: [{ id: "req-strip" }],
        goal: { objective: "首轮持久化目标", status: "active" },
        queuedMessages: [{ id: "q-1", text: "首轮排队消息" }],
      },
    });
    await loadMain;
    const savedDisplay = threadCacheMod.threadDisplays.get(threadCacheMod.threadDisplayKey("main-68"));
    assert.equal(savedDisplay?.goal?.objective, "首轮持久化目标", "reloadThread 必须写入目标展示缓存");
    assert.equal(savedDisplay?.queuedMessages?.[0]?.text, "首轮排队消息", "reloadThread 必须写入队列展示缓存");
    assert.equal(savedDisplay?.requests, undefined, "展示缓存必须剥离 requests");
    assert.equal(savedDisplay?.readOnly, undefined, "展示缓存必须剥离 readOnly");
    assert.equal(savedDisplay?.status, undefined, "展示缓存必须剥离 status");
    assert.ok(
      persistedWrites.some(w => w.kind === "thread" && w.id === "main-68"),
      "非临时会话必须持久化写入 readCache('thread')",
    );

    threadCacheMod.threadDisplays.clear();
    liveStore.getState().removeThread("main-68");
    const reloadCold = conv.selectAndLoadThread("main-68");
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    assert.equal(liveStore.getState().byThreadId["main-68"]?.thread ?? null, null, "展示缓存不得伪装为已读取的实时会话");
    const fallbackBeforeNet = rootMod.resolveMainThreadDisplayFallback({
      creating: false,
      selectedThreadId: "main-68",
      threadRec: liveStore.getState().byThreadId["main-68"]?.thread ?? null,
      liveQueueMessages: liveStore.getState().byThreadId["main-68"]?.queue.messages ?? [],
      hasLiveThread: Boolean(liveStore.getState().byThreadId["main-68"]?.thread),
    });
    assert.equal(fallbackBeforeNet.goal?.objective, "首轮持久化目标", "网络返回前须立即回退展示持久化目标");
    assert.equal(fallbackBeforeNet.queuedMessages?.[0]?.text, "首轮排队消息", "网络返回前须立即回退展示持久化队列");
    assert.equal(fallbackBeforeNet.fromDisplayCache, true, "来自展示缓存时必须标记只读不可写");

    deferredReads.shift().resolve({
      thread: { id: "main-68", backend: "codex", goal: null, queuedMessages: [] },
    });
    await reloadCold;
    const afterEmpty = rootMod.resolveMainThreadDisplayFallback({
      creating: false,
      selectedThreadId: "main-68",
      threadRec: null,
      liveQueueMessages: [],
      hasLiveThread: false,
    });
    assert.equal(afterEmpty.goal, null, "服务端明确返回空目标后不得复活旧缓存");
    assert.equal(afterEmpty.queuedMessages.length, 0, "服务端明确返回空队列后不得复活旧缓存");

    const bridge = ssrEventsBridgeMod.createWorkspaceEventsBridge({
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore,
      sidebarStore,
      streamPacerStore: createStreamPacerExternalStore(),
      transport: { getAuthScope: () => scope68, getAuthEpoch: () => 1, getDeviceId: () => "dev-lp68" },
    });
    sessionStore.setState({ selectedThreadId: "side-68" });
    bridge.receive({
      method: "thread/queue/changed",
      params: { threadId: "main-68", queuedMessages: [{ id: "q-bg", text: "后台更新排队" }] },
    });
    bridge.receive({
      method: "thread/goal/updated",
      params: { threadId: "main-68", goal: { objective: "后台更新目标", status: "paused" } },
    });
    sessionStore.setState({ selectedThreadId: "main-68" });
    const bgRestored = rootMod.resolveMainThreadDisplayFallback({
      creating: false,
      selectedThreadId: "main-68",
      threadRec: null,
      liveQueueMessages: [],
      hasLiveThread: false,
    });
    assert.equal(bgRestored.goal?.objective, "后台更新目标", "查看侧边期间后台目标更新必须同步进父会话展示缓存");
    assert.equal(bgRestored.queuedMessages?.[0]?.text, "后台更新排队", "查看侧边期间后台队列更新必须同步进父会话展示缓存");

    ssrCoreStateMod.setSession({ device: { id: "other-device-68", createdAtMs: 2 }, capabilities: {} });
    const crossScope = rootMod.resolveMainThreadDisplayFallback({
      creating: false,
      selectedThreadId: "main-68",
      threadRec: null,
      liveQueueMessages: [],
      hasLiveThread: false,
    });
    assert.equal(crossScope.goal, null, "切换授权后展示缓存必须严格隔离");
    assert.equal(crossScope.queuedMessages.length, 0, "切换授权后队列展示缓存必须严格隔离");
  } finally {
    ssrCoreStoresMod.readCache.put = origCachePut;
    ssrCoreStoresMod.readCache.get = origCacheGet;
    ssrCoreStateMod.setSession(prevSession);
    threadCacheMod.setReadScope(prevReadScope);
    threadCacheMod.threadDisplays.clear();
  }
});

test("[LP-0293] 历史消息编辑原位切换全链路（Antigravity/Codex/Claude 与边界保护，搬自 17-history-edit-handoff.case.mjs:1611,1754,1893,2052,2689）", async () => {
  const prevSession = coreStateMod.session;
  coreStateMod.setSession({ device: { id: "dev-293", createdAtMs: 1 }, capabilities: {} });
  msgEditProtoMod.setEditingMessage(null);
  const makePair = (threadId, backend, initialTurns, callJson) => {
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const sessionStore = resetSweepSessionStore();
    const sidebarStore = sidebarStoreMod.createSidebarStore();
    const streamPacerStore = createStreamPacerExternalStore();
    sessionStore.setState({ selectedThreadId: threadId, deviceId: "dev-293", authScope: "scope-293", transportConnected: true });
    liveStore.getState().ingestThreadMeta(threadId, { id: threadId, backend, status: { type: "idle" } });
    if (initialTurns) {
      liveStore.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: initialTurns, updatedAt: 100 });
    }
    const forceSelects = [];
    const ctrl = convCtrlMod.createConversationController({
      paneKind: "main",
      initialThreadId: threadId,
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore,
      sidebarStore,
      onForceSelectThread: tid => forceSelects.push(tid),
      transport: {
        requestJson: callJson,
        randomId: () => `rcpt-293-${Math.random().toString(36).slice(2, 8)}`,
        getAuthScope: () => "scope-293",
        getAuthEpoch: () => 1,
        getDeviceId: () => "dev-293",
      },
    });
    const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore,
      sidebarStore,
      streamPacerStore,
      onForceSelectThread: tid => forceSelects.push(tid),
      transport: { getAuthScope: () => "scope-293", getAuthEpoch: () => 1, getDeviceId: () => "dev-293" },
    });
    return { liveStore, receiptStore, sessionStore, sidebarStore, ctrl, bridge, forceSelects };
  };

  try {
    // 1) Codex（1754）：HTTP 200 先于原生到达 -> 原位保留原图片/Skill/文件/remoteImages、屏蔽迟到旧历史复活、刷新 olderCursor、原生 item/updated 去重 remoteConfirmedInput
    const idCodex = "codex-293-atomic";
    let resolveStaleHistory;
    let historySeq = 0;
    let codexClientId = "";
    const preservedImg = { type: "image", url: "/api/images/abc" };
    const preservedSkill = { type: "skill", name: "demo-skill", path: "/skills/demo" };
    const preservedFile = { kind: "file", name: "spec.md", path: "docs/spec.md" };
    const fxCodex = makePair(
      idCodex,
      "codex",
      [
        {
          id: "t4",
          status: "completed",
          items: [
            {
              id: "u4",
              type: "userMessage",
              content: [{ type: "text", text: "旧第4轮" }, preservedImg, preservedSkill],
              fileAttachments: [preservedFile],
              remoteImages: [{ source: "local.png", url: "/api/images/abc" }],
            },
            { id: "a4", type: "agentMessage", status: "completed", text: "旧第4轮回复" },
          ],
        },
        { id: "t5", status: "completed", items: [{ id: "u5", type: "userMessage", text: "旧第5轮" }] },
        { id: "t6", status: "completed", items: [{ id: "u6", type: "userMessage", text: "旧第6轮" }] },
      ],
      async (url, init) => {
        const body = init?.body ?? init ?? {};
        if (url === "/api/action/editMessage") {
          codexClientId = body.clientUserMessageId;
          return {
            state: "completed",
            result: {
              ok: true,
              confirmed: true,
              threadId: idCodex,
              turnId: "t4-new",
              clientUserMessageId: codexClientId,
              deliveryState: "accepted",
              status: "inProgress",
            },
          };
        }
        if (url === "/api/read/thread") return { thread: { id: idCodex, backend: "codex", status: { type: "active" } } };
        if (url === "/api/read/history") {
          historySeq += 1;
          if (historySeq === 1) {
            return await new Promise(resolve => {
              resolveStaleHistory = resolve;
            });
          }
          return {
            ok: true,
            threadId: idCodex,
            data: [
              { id: "t4-new", status: "inProgress", items: [] },
              { id: "t3", status: "completed", items: [{ id: "u3", type: "userMessage", text: "第3轮" }] },
              { id: "t2", status: "completed", items: [{ id: "u2", type: "userMessage", text: "第2轮" }] },
            ],
            nextCursor: "cursor-before-t2",
          };
        }
        return { ok: true };
      },
    );
    const staleRead = fxCodex.ctrl.reloadThread(idCodex);
    await Promise.resolve();
    const editRes = await fxCodex.ctrl.submitMessageEdit({
      threadId: idCodex,
      turnId: "t4",
      messageId: "u4",
      prompt: "修改后的第4轮",
      originalAttachments: {
        content: [preservedImg, preservedSkill],
        fileAttachments: [preservedFile],
        remoteImages: [{ source: "local.png", url: "/api/images/abc" }],
      },
      reloadThread: tid => fxCodex.ctrl.reloadThread(tid),
    });
    assert.equal(editRes.status, "completed");
    assert.equal(fxCodex.forceSelects.length, 0, "Codex 编辑成功不得触发全量清屏");
    const turnsAfterCodex = fxCodex.liveStore.getState().byThreadId[idCodex].turns;
    assert.deepEqual(
      turnsAfterCodex.map(t => t.id),
      ["t2", "t3", "t4-new"],
    );
    assert.equal(fxCodex.liveStore.getState().byThreadId[idCodex].olderCursor, "cursor-before-t2", "静默重读必须同步刷新 olderCursor");
    const t4NewUser = turnsAfterCodex.find(t => t.id === "t4-new")?.items?.[0];
    assert.deepEqual(
      (t4NewUser?.content ?? []).map(c => c.type),
      ["text", "image", "skill"],
      "已确认投影必须保留原图片与 Skill 节点",
    );
    assert.equal(t4NewUser?.fileAttachments?.length, 1, "已确认投影必须保留原 fileAttachments");
    assert.equal(t4NewUser?.remoteImages?.length, 1, "已确认投影必须保留原 remoteImages");

    resolveStaleHistory({
      ok: true,
      threadId: idCodex,
      data: [
        { id: "t6", status: "completed", items: [] },
        { id: "t5", status: "completed", items: [] },
        { id: "t4", status: "completed", items: [] },
      ],
      nextCursor: "cursor-before-t4",
    });
    await staleRead;
    const idsAfterStale = fxCodex.liveStore.getState().byThreadId[idCodex].turns.map(t => t.id);
    assert.equal(idsAfterStale.includes("t4"), false, "迟到历史不得复活已回退的 t4");
    assert.equal(idsAfterStale.includes("t5"), false, "迟到历史不得复活已回退的 t5");
    assert.equal(idsAfterStale.includes("t6"), false, "迟到历史不得复活已回退的 t6");

    fxCodex.bridge.receive({
      method: "item/updated",
      params: {
        threadId: idCodex,
        turnId: "t4-new",
        item: {
          id: "u4-native",
          type: "userMessage",
          clientId: codexClientId,
          content: [{ type: "text", text: "修改后的第4轮" }, preservedImg, preservedSkill],
        },
      },
    });
    const finalUsers = fxCodex.liveStore
      .getState()
      .byThreadId[idCodex].turns.find(t => t.id === "t4-new")
      .items.filter(i => i.type === "userMessage");
    assert.equal(finalUsers.length, 1, "原生消息到达后须与 remoteConfirmedInput 无缝去重，只留 1 条气泡");
    assert.equal(finalUsers[0].id, "u4-native");

    // 2) Claude 单轮编辑（1893 场景 B）：HTTP 200 无 turnId 维持 1 条已确认投影，随后 Frame 2 到达清除合成轮次零重复
    const idClaudeSingle = "claude-293-single";
    let claudeSingleClientId = "";
    const fxClaude = makePair(
      idClaudeSingle,
      "claude",
      [{ id: "only-t1", status: "completed", items: [{ id: "only-u1", type: "userMessage", text: "唯一旧问题" }] }],
      async (url, init) => {
        const body = init?.body ?? init ?? {};
        if (url === "/api/action/editMessage") {
          claudeSingleClientId = body.clientUserMessageId;
          return {
            state: "completed",
            result: {
              ok: true,
              confirmed: true,
              threadId: idClaudeSingle,
              messageId: claudeSingleClientId,
              clientUserMessageId: claudeSingleClientId,
              deliveryState: "accepted",
            },
          };
        }
        if (url === "/api/read/thread") return { thread: { id: idClaudeSingle, backend: "claude", status: { type: "active" } } };
        if (url === "/api/read/history") return { ok: true, threadId: idClaudeSingle, turnIds: [], data: [], nextCursor: null };
        return { ok: true };
      },
    );
    await fxClaude.ctrl.submitMessageEdit({
      threadId: idClaudeSingle,
      turnId: "only-t1",
      messageId: "only-u1",
      prompt: "唯一新问题",
      reloadThread: tid => fxClaude.ctrl.reloadThread(tid),
    });
    assert.equal(fxClaude.liveStore.getState().byThreadId[idClaudeSingle].turns.length, 1, "单轮编辑后历史暂空也必须维持 1 条已确认新消息");
    fxClaude.bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: idClaudeSingle,
        thread: { id: idClaudeSingle, status: { type: "active" } },
        turnIds: ["only-t1-new"],
        turns: [
          {
            id: "only-t1-new",
            status: "inProgress",
            items: [{ id: "only-u1-new", type: "userMessage", clientId: claudeSingleClientId, content: [{ type: "text", text: "唯一新问题" }] }],
          },
        ],
      },
    });
    const claudeFinalTurns = fxClaude.liveStore.getState().byThreadId[idClaudeSingle].turns;
    assert.equal(claudeFinalTurns.length, 1, "Claude Frame 2 到达后必须清理单轮合成确认轮，不得双渲染");
    assert.equal(claudeFinalTurns[0].id, "only-t1-new");
    assert.equal(claudeFinalTurns[0].items.length, 1);

    // 3) Antigravity（1611）：在途 remote/threadReverted + turn/started + 校验重读护住编辑框；早到 item/updated 同帧裁剪旧轮；HTTP 200 幂等收尾
    const idAgy = "antigravity-293-in-place";
    let resolveAgyEdit;
    let agyClientId = "";
    const fxAgy = makePair(
      idAgy,
      "antigravity",
      [
        {
          id: "agy-t1",
          status: "completed",
          items: [
            { id: "agy-u1", type: "userMessage", text: "第一轮问题" },
            { id: "agy-a1", type: "agentMessage", status: "completed", text: "第一轮回复" },
          ],
        },
        { id: "agy-t2", status: "failed", items: [{ id: "agy-u2", type: "userMessage", text: "旧问题" }] },
      ],
      async (url, init) => {
        const body = init?.body ?? init ?? {};
        if (url === "/api/action/editMessage") {
          agyClientId = body.clientUserMessageId;
          return await new Promise(resolve => {
            resolveAgyEdit = resolve;
          });
        }
        if (url === "/api/read/thread") return { thread: { id: idAgy, backend: "antigravity", status: { type: "active" } } };
        if (url === "/api/read/history") return { ok: true, threadId: idAgy, data: [{ id: "agy-t1", status: "completed", items: [] }], nextCursor: null };
        return { ok: true };
      },
    );
    const agySubmit = fxAgy.ctrl.submitMessageEdit({
      threadId: idAgy,
      turnId: "agy-t2",
      messageId: "agy-u2",
      prompt: "编辑后的新问题",
      reloadThread: tid => fxAgy.ctrl.reloadThread(tid),
    });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    fxAgy.bridge.receive({ method: "remote/threadReverted", params: { threadId: idAgy } });
    assert.equal(fxAgy.forceSelects.length, 0, "AGY 在途编辑收到 remote/threadReverted 不得清屏");
    fxAgy.bridge.receive({
      method: "item/updated",
      params: {
        threadId: idAgy,
        turnId: "agy-t3",
        item: { id: "agy-u3", type: "userMessage", clientId: agyClientId, content: [{ type: "text", text: "编辑后的新问题" }] },
      },
    });
    assert.deepEqual(
      fxAgy.liveStore.getState().byThreadId[idAgy].turns.map(t => t.id),
      ["agy-t1", "agy-t3"],
      "AGY 早到 item/updated 须同帧裁剪旧轮并保留 agy-t1",
    );
    resolveAgyEdit({
      state: "completed",
      result: { ok: true, confirmed: true, threadId: idAgy, turnId: "agy-t3", clientUserMessageId: agyClientId, deliveryState: "accepted" },
    });
    const agyDone = await agySubmit;
    assert.equal(agyDone.status, "completed");
    assert.equal(agyDone.alreadyApplied, true, "早到事件接替后 HTTP 200 必须命中幂等不重复裁剪");
    assert.equal(fxAgy.forceSelects.length, 0);

    // 4) pending.ts 必须单源委托 conversation.applyAcceptedMessageEdit，删除重复实现
    const delegated = [];
    let composerUpdated = 0;
    const unregisterActions = actionsProtoMod.registerActions({
      updateComposer: () => {
        composerUpdated += 1;
      },
    });
    try {
      const pendingHooks = pendingMod.createWorkspacePendingHostHooks({
        auth: { getState: () => ({ authEpoch: 1, deviceId: "dev-293", authScope: "scope-293", authenticated: true, readOnly: false }) },
        conversation: {
          selectAndLoadThread: async () => ({ ok: true }),
          reloadThread: async () => ({ ok: true }),
          applyAcceptedMessageEdit: params => {
            delegated.push(params);
            return { applied: true, rendered: true, needsFullSelect: false };
          },
        },
        composer: {
          saveDraft: async () => null,
          loadDraft: async () => null,
          deleteDraft: async () => {},
          saveAbortedMessageEditRecovery: async () => null,
          cancelPromptOptimizationsForThread: () => 0,
        },
        approval: { reloadQueue: async () => [] },
        sidebar: { loadSidebar: async () => true },
        transport: { request: async () => ({}) },
        messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
        stores: { threadLive: createThreadLiveStore(), receipt: createReceiptStore(), streamPacer: createStreamPacerExternalStore() },
        getSelectedThreadId: () => "t-delegate",
        showNotice: () => {},
      });
      const delOut = pendingHooks.applyAcceptedMessageEdit({ threadId: "t-delegate", turnId: "t1", prompt: "新消息", clientUserMessageId: "cid-del" });
      assert.equal(delegated.length, 1, "pending.ts 必须单源委托 conversation.applyAcceptedMessageEdit");
      assert.equal(delOut.applied, true);
      assert.equal(composerUpdated, 1, "单源委托应用后须同步刷新输入区");
    } finally {
      if (typeof unregisterActions === "function") unregisterActions();
    }

    // 5) 边界：复用同 turnId 清除旧回答项 + 切离会话不串染 + 冷启动 !historyInitialized 兜底幂等
    const fxReuse = makePair(
      "codex-reuse-293",
      "codex",
      [
        { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", text: "第一轮" }] },
        {
          id: "t2",
          status: "completed",
          items: [
            { id: "u2-old", type: "userMessage", text: "旧问题" },
            { id: "a2-old", type: "agentMessage", status: "completed", text: "必须清除的旧回答" },
          ],
        },
      ],
      async () => ({ ok: true }),
    );
    const reuseRes = fxReuse.ctrl.applyAcceptedMessageEdit({
      threadId: "codex-reuse-293",
      turnId: "t2",
      messageId: "u2-old",
      prompt: "同ID新问题",
      clientUserMessageId: "cid-reuse-293",
      result: { ok: true, threadId: "codex-reuse-293", turnId: "t2", clientUserMessageId: "cid-reuse-293" },
    });
    assert.equal(reuseRes.applied, true);
    const reuseT2 = fxReuse.liveStore.getState().byThreadId["codex-reuse-293"].turns.find(t => t.id === "t2");
    assert.equal(
      reuseT2.items.some(i => i.id === "a2-old"),
      false,
      "复用同 turnId 时必须清除旧轮次遗留回答项",
    );

    const fxSwitch = makePair(
      "thread-B-293",
      "codex",
      [{ id: "b-t1", status: "completed", items: [{ id: "b-u1", type: "userMessage", text: "B" }] }],
      async () => ({ ok: true }),
    );
    fxSwitch.liveStore
      .getState()
      .ingestTurnsPatch("thread-A-293", { mode: "replace", turns: [{ id: "a-t2", status: "completed", items: [] }], updatedAt: 100 });
    const swRes = fxSwitch.ctrl.applyAcceptedMessageEdit({
      threadId: "thread-A-293",
      turnId: "a-t2",
      messageId: "a-u2",
      prompt: "A的新消息",
      clientUserMessageId: "cid-sw-293",
      result: { ok: true, threadId: "thread-A-293", turnId: "a-t3", clientUserMessageId: "cid-sw-293" },
    });
    assert.equal(swRes.applied, false);
    assert.deepEqual(
      fxSwitch.liveStore.getState().byThreadId["thread-B-293"].turns.map(t => t.id),
      ["b-t1"],
      "切离会话后不得串染当前前台会话 B",
    );
    assert.equal(fxSwitch.liveStore.getState().byThreadId["thread-A-293"], undefined, "后台会话编辑确认应清理目标旧缓存");

    const fxCold = makePair("thread-cold-293", "codex", null, async () => ({ ok: true }));
    const cold1 = fxCold.ctrl.applyAcceptedMessageEdit({
      threadId: "thread-cold-293",
      turnId: "t1",
      messageId: "u1",
      prompt: "冷启动编辑",
      clientUserMessageId: "cid-cold-293",
      result: { ok: true, threadId: "thread-cold-293", turnId: "t2", clientUserMessageId: "cid-cold-293" },
    });
    assert.equal(cold1.applied, false);
    assert.equal(cold1.needsFullSelect, true, "未初始化冷启动必须返回 needsFullSelect:true");
    const cold2 = fxCold.ctrl.applyAcceptedMessageEdit({
      threadId: "thread-cold-293",
      turnId: "t1",
      messageId: "u1",
      prompt: "冷启动编辑",
      clientUserMessageId: "cid-cold-293",
      result: { ok: true, threadId: "thread-cold-293", turnId: "t2", clientUserMessageId: "cid-cold-293" },
    });
    assert.equal(cold2.needsFullSelect, false, "二次进入命中幂等不得再次清屏");
  } finally {
    msgEditProtoMod.setEditingMessage(null);
    coreStateMod.setSession(prevSession);
  }
});

test("[LP-0096] 断线恢复门控、侧边冻结模型深度与主动返回保护、Fast 目录容错、压缩静默/入队占位及 purgeSubmittedDraftPersistence 全链路（搬自 08-reconnect-side-drafts.case.mjs）", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  const readerCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/readerController.ts");
  const composerCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/composerController.ts");
  const convCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/conversationController.ts");
  const catalogCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");
  const promptOptMod = await server.ssrLoadModule("/src/workspace/conversation/promptOptimizationState.ts");
  const relatedStateMod = await server.ssrLoadModule("/src/protocol/session/related-state.ts");

  // 1) C2-0699 / C2-0700 / C2-0702 / C2-0705：只要 /api/session 探测已应用（refresh=true），即使 WS 仍在握手（readyState=0）或原生未就绪也不得封锁补读
  assert.equal(typeof runtimeMod.shouldRunWorkspaceRecovery, "function", "useWorkspaceRuntime 须导出 shouldRunWorkspaceRecovery 门控函数");
  assert.equal(
    runtimeMod.shouldRunWorkspaceRecovery({
      authenticated: true,
      pageLeaving: false,
      documentHidden: false,
      streamReadyState: 0,
      refresh: true,
    }),
    true,
    "WS 仍在连接（readyState=0）但 session 探测已应用时必须放行补读",
  );
  assert.equal(
    runtimeMod.shouldRunWorkspaceRecovery({
      authenticated: true,
      pageLeaving: false,
      documentHidden: false,
      streamReadyState: 0,
      refresh: false,
    }),
    false,
    "非显式刷新且 WS 未 OPEN 时不触发常规静默冲刷",
  );
  assert.equal(
    runtimeMod.shouldRunWorkspaceRecovery({
      authenticated: true,
      pageLeaving: false,
      documentHidden: false,
      streamReadyState: 1,
      refresh: false,
    }),
    true,
    "WS 已 OPEN 时允许常规静默冲刷",
  );
  assert.equal(
    runtimeMod.shouldRunWorkspaceRecovery({
      authenticated: true,
      pageLeaving: true,
      documentHidden: false,
      streamReadyState: 1,
      refresh: true,
    }),
    false,
    "页面离开态禁止触发恢复读取",
  );
  assert.equal(
    runtimeMod.shouldRunWorkspaceRecovery({
      authenticated: true,
      pageLeaving: false,
      documentHidden: true,
      streamReadyState: 1,
      refresh: true,
    }),
    false,
    "页面隐藏态禁止触发恢复读取",
  );

  // 2) C2-0715：新建侧边继承主会话尚未发送的模型和深度，创建后更改主会话不改原请求
  assert.equal(typeof rootMod.resolveSideCreationModelSettings, "function", "WorkspaceRootApp 须导出 resolveSideCreationModelSettings 冻结模型与深度");
  let currentSelectedModel = "parent-selected";
  let currentSelectedEffort = "xhigh";
  const frozenSettings = rootMod.resolveSideCreationModelSettings({
    selectedModelId: currentSelectedModel,
    selectedEffort: currentSelectedEffort,
  });
  assert.deepEqual(frozenSettings, { model: "parent-selected", reasoningEffort: "xhigh" });
  const sideWrites = [];
  const readerCtrl = readerCtrlMod.createReaderController({
    transport: {
      request: async () => ({}),
      requestJson: async () => ({}),
      action: async (action, payload) => {
        sideWrites.push({ action, payload: JSON.parse(JSON.stringify(payload)) });
        return { ok: true, result: { sideThread: { threadId: "created-side", parentThreadId: "main", title: "侧边" } } };
      },
      getAuthEpoch: () => 1,
      getAuthScope: () => "scope-96",
      getDeviceId: () => "dev-96",
      createIdempotencyKey: () => "rk-96",
    },
  });
  const createReq = readerCtrl.createSideThreadRaw("main", { receiptId: "side-rec-1", ...frozenSettings });
  currentSelectedModel = "later-choice";
  currentSelectedEffort = "low";
  await createReq;
  assert.equal(sideWrites.length, 1);
  assert.deepEqual(sideWrites[0].payload, {
    threadId: "main",
    model: "parent-selected",
    reasoningEffort: "xhigh",
  });
  assert.equal(sideWrites[0].payload.model, "parent-selected", "创建后更改主会话模型不得改写已发出原请求");
  const rootAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  for (const propName of ["getSelectedModel", "getSelectedReasoningEffort"]) {
    const prop = findAstNodes(rootAst.program, n => n.type === "Property" && n.key?.type === "Identifier" && n.key.name === propName)[0];
    assert.ok(
      prop && findCalls(prop.value, "resolveSideCreationModelSettings").length >= 1,
      `WorkspaceRootApp::${propName} 必须调用 resolveSideCreationModelSettings 透传冻结模型与深度`,
    );
  }
  readerCtrl.dispose?.();

  // 3) C2-0735：侧边创建主动返回仍后退一次，迟到成功只登记关系且保留父会话草稿
  const prevView = relatedStateMod.sideCreationView;
  relatedStateMod.relatedThreadOperations.clear();
  relatedStateMod.relatedThreadViews.clear();
  relatedStateMod.setSideCreationView(null);
  let backCalls = 0;
  let overlayOpen = false;
  let selectedId = "main";
  let draftValue = "M 的未发送草稿";
  let autoOpenedCount = 0;
  const histState = { keep: true };
  const fakeHistory = {
    state: histState,
    pushState(next) {
      this.state = next;
    },
    replaceState(next) {
      this.state = next;
    },
    back() {
      backCalls += 1;
    },
  };
  const tx = readerCtrlMod.createSideCreationTransactionController({
    getScope: () => "scope-96",
    getSelectedThreadId: () => selectedId,
    getSelectionToken: () => 1,
    history: fakeHistory,
    getLocationHref: () => "http://127.0.0.1/#thread=main",
    storage: { setItem() {}, removeItem() {} },
    onOverlayChange: open => {
      overlayOpen = open;
    },
    onOpenCreatedSide: () => {
      autoOpenedCount += 1;
    },
  });
  try {
    const rec = tx.beginMobileSideCreation({ requestId: "req-back-1", parentThreadId: "main" });
    assert.equal(overlayOpen, true);
    assert.equal(tx.requestBack(), true);
    assert.equal(backCalls, 1);
    assert.equal(relatedStateMod.sideCreationView, null);
    assert.equal(overlayOpen, false);
    assert.equal(rec.autoOpen, false);
    assert.equal(selectedId, "main");
    assert.equal(draftValue, "M 的未发送草稿");
    const done = await tx.completeSideCreation(rec, { threadId: "created-side", parentThreadId: "main", title: "侧边", status: "idle" }, { canceled: true });
    assert.equal(done.autoOpened, false);
    assert.equal(autoOpenedCount, 0);
    assert.equal(backCalls, 1);
    assert.equal(selectedId, "main");
    assert.equal(draftValue, "M 的未发送草稿");
    assert.equal(relatedStateMod.relatedThreadViews.get("created-side")?.parentThreadId, "main");
  } finally {
    relatedStateMod.setSideCreationView(prevView);
    relatedStateMod.relatedThreadOperations.clear();
    relatedStateMod.relatedThreadViews.clear();
  }

  // 4) C2-0766：Fast 环境暂不可读复用目录重试不清空模型；普通目录失败保留最后已确认能力
  assert.equal(typeof rootMod.applyModelCatalogLoadError, "function", "WorkspaceRootApp 须导出 applyModelCatalogLoadError 保留已确认目录能力");
  let fastNow = 1000;
  let fastAvailable = null;
  let failCatalog = false;
  const catalogCalls = [];
  const live4 = createThreadLiveStore();
  const session4 = resetSweepSessionStore();
  const catalogCtrl = catalogCtrlMod.createComposerCatalogController({
    now: () => fastNow,
    transport: {
      requestJson: async reqPath => {
        catalogCalls.push(reqPath);
        if (failCatalog) throw new Error("目录临时不可读");
        return {
          data: [{ id: "gpt-6.1-sol", model: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }] }],
          fastModeAvailability: { available: fastAvailable },
        };
      },
      getAuthEpoch: () => 1,
      getAuthScope: () => "dev-a",
      getDeviceId: () => "dev-a",
      createIdempotencyKey: () => "cat-96",
    },
    threadLiveStore: live4,
    sessionStore: session4,
  });
  const snap1 = await catalogCtrl.loadModels({ backend: "codex", instanceId: "codex:local", forceReload: true });
  assert.equal(snap1.models.length, 1);
  await catalogCtrl.loadModels({ backend: "codex", instanceId: "codex:local" });
  assert.equal(catalogCalls.length, 1, "退避期内不重复请求目录");
  fastAvailable = true;
  fastNow += 60_000;
  const snap2 = await catalogCtrl.loadModels({ backend: "codex", instanceId: "codex:local" });
  assert.equal(catalogCalls.length, 2, "退避到期后自动重试 Fast 目录");
  assert.equal(snap2.fastModeAvailability?.available, true);
  failCatalog = true;
  await assert.rejects(catalogCtrl.loadModels({ backend: "codex", instanceId: "codex:local", forceReload: true }), /临时不可读/);
  const ownerKey = JSON.stringify(["dev-a", "codex", "codex:local", ""]);
  const confirmedState = {
    owner: ownerKey,
    list: snap2.models,
    defaultModel: snap2.defaultModel,
    defaultReasoningEffort: snap2.defaultReasoningEffort,
    allowUltra: true,
    loadedAt: snap2.loadedAt,
    ready: true,
    fastModeAvailability: snap2.fastModeAvailability,
    fastModelAliases: null,
    error: "",
  };
  const afterError = rootMod.applyModelCatalogLoadError(confirmedState, ownerKey, "目录临时不可读");
  assert.equal(afterError.ready, true, "普通目录失败不得把已确认目录降回 ready:false");
  assert.equal(afterError.fastModeAvailability?.available, true, "普通目录失败必须保留最后已确认 Fast 能力");
  assert.equal(afterError.list[0]?.serviceTiers?.[0]?.id, "priority", "普通目录失败必须保留最后已确认模型能力");
  catalogCtrl.dispose();

  // 5) C2-0757 / C2-0758：压缩完成回执与事件静默解锁、失败提示去重与不误报、入队回执解除占位且不覆盖已确认 running
  const compNotices = [];
  const live5 = createThreadLiveStore();
  const receipt5 = createReceiptStore();
  const session5 = resetSweepSessionStore();
  session5.setState({ selectedThreadId: "main", connected: true, readOnly: false, deviceId: "dev-a" });
  const conv5 = convCtrlMod.createConversationController({
    transport: {
      request: async () => ({ ok: true }),
      requestJson: async () => ({ state: "completed", result: { compaction: { state: "idle", turnId: "turn", itemId: "compact" } } }),
      getAuthEpoch: () => 1,
      getAuthScope: () => "scope-96",
      getDeviceId: () => "dev-a",
      createIdempotencyKey: () => "cmp-rec-1",
    },
    threadLiveStore: live5,
    receiptStore: receipt5,
    sessionStore: session5,
    onNotice: (message, error) => compNotices.push({ message, error }),
  });
  await conv5.triggerCompaction("main", { compactionItemEvents: false });
  assert.equal(conv5.getCompactionRecord("main").state, "idle");
  assert.deepEqual(compNotices, []);
  for (const source of ["manual", "automatic"]) {
    conv5.receiveCompactionLifecycle(
      { method: "item/started" },
      { threadId: "main", turnId: "turn", item: { type: "contextCompaction", id: "compact", source } },
    );
    conv5.receiveCompactionLifecycle(
      { method: "item/completed" },
      { threadId: "main", turnId: "turn", item: { type: "contextCompaction", id: "compact", source, completed: true, status: "completed" } },
    );
    assert.equal(conv5.getCompactionRecord("main").state, "idle");
    assert.deepEqual(compNotices, []);
  }
  conv5.receiveCompactionLifecycle({ method: "item/started" }, { threadId: "main", turnId: "turn", item: { type: "contextCompaction", id: "compact-fail" } });
  conv5.receiveCompactionLifecycle(
    { method: "item/completed" },
    { threadId: "main", turnId: "turn", item: { type: "contextCompaction", id: "compact-fail", completed: true, status: "failed" } },
  );
  assert.deepEqual(compNotices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);
  conv5.receiveCompactionLifecycle(
    { method: "turn/completed" },
    { threadId: "main", turn: { id: "turn", status: "failed", items: [{ type: "contextCompaction", id: "compact-fail", completed: true, status: "failed" }] } },
  );
  assert.equal(compNotices.length, 1, "同一失败压缩随 turn/completed 到达不得重复弹窗");
  compNotices.length = 0;
  conv5.receiveCompactionLifecycle(
    { method: "turn/completed" },
    {
      threadId: "main",
      turn: {
        id: "agy-turn-1",
        status: "failed",
        items: [
          { type: "userMessage", id: "u-1" },
          { type: "contextCompaction", id: "agy-auto-1", source: "automatic", status: "completed", completed: true },
        ],
      },
    },
  );
  assert.deepEqual(compNotices, [], "已完成的自动压缩在同轮后续失败时不得误报压缩失败");
  for (const running of [false, true]) {
    let reloads = 0;
    const convQ = convCtrlMod.createConversationController({
      transport: {
        request: async () => ({ ok: true }),
        requestJson: async () => {
          if (running) {
            convQ.receiveCompactionLifecycle(
              { method: "item/started" },
              { threadId: "main", turnId: "t-live", item: { type: "contextCompaction", id: "c-live" } },
            );
          }
          return { state: "completed", result: { deliveryState: "queued", queuedMessages: [{ id: "compact", action: "compact" }] } };
        },
        getAuthEpoch: () => 1,
        getAuthScope: () => "scope-96",
        getDeviceId: () => "dev-a",
        createIdempotencyKey: () => `cmp-q-${running}`,
      },
      threadLiveStore: createThreadLiveStore(),
      receiptStore: createReceiptStore(),
      sessionStore: session5,
      onNotice: (message, error) => compNotices.push({ message, error }),
    });
    await convQ.triggerCompaction("main", { compactionItemEvents: false, reloadThread: async () => ++reloads });
    assert.equal(convQ.getCompactionRecord("main").state !== "idle", running, running ? "已确认 running 不得被入队回执覆盖" : "入队回执必须解除 pending 占位");
    assert.equal(reloads, 1);
    convQ.dispose();
  }
  conv5.dispose();

  // 6) C2-0773：表驱动校验 composerController.purgeSubmittedDraftPersistence（草稿删除、优化取消、多设备/作用域恢复清理）
  const purgeCases = [
    {
      name: "deleteStoredDraft=true 删除匹配草稿、取消提示词优化并仅清理当前设备与作用域记录",
      deleteStoredDraft: true,
      records: [
        { id: "r-match-idb", key: "t-1", scope: "scope-1", deviceId: "dev-1", sessionRecovery: false, draft: { text: "hello" } },
        { id: "r-match-small", key: "t-1", scope: "scope-1", deviceId: "dev-1", sessionRecovery: true, draft: { text: "hello" } },
        { id: "r-other-dev", key: "t-1", scope: "scope-1", deviceId: "dev-2", sessionRecovery: false, draft: { text: "hello" } },
        { id: "r-other-scope", key: "t-1", scope: "scope-2", deviceId: "dev-1", sessionRecovery: false, draft: { text: "hello" } },
        { id: "r-other-text", key: "t-1", scope: "scope-1", deviceId: "dev-1", sessionRecovery: false, draft: { text: "different" } },
      ],
      expectDraftDeleted: true,
      expectOptimizationCancelled: true,
      expectRemovedIds: ["r-match-idb", "r-match-small"],
      expectIdbRemovals: [["scope-1", "failed", "r-match-idb"]],
      expectSmallChanged: true,
      expectSessionStorageWritten: true,
    },
    {
      name: "deleteStoredDraft=false（附件加载中边界）保留草稿与优化，仅清匹配非小存储记录且不写 sessionStorage",
      deleteStoredDraft: false,
      records: [{ id: "r-idb-only", key: "t-1", scope: "scope-1", deviceId: "dev-1", sessionRecovery: false, draft: { text: "hello" } }],
      expectDraftDeleted: false,
      expectOptimizationCancelled: false,
      expectRemovedIds: ["r-idb-only"],
      expectIdbRemovals: [["scope-1", "failed", "r-idb-only"]],
      expectSmallChanged: false,
      expectSessionStorageWritten: false,
    },
  ];
  for (const entry of purgeCases) {
    const kv = new Map();
    const idbRemovals = [];
    const ssMap = new Map();
    let storageWrites = 0;
    const fakeSessionStorage = {
      getItem: k => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => {
        storageWrites += 1;
        ssMap.set(k, String(v));
      },
      removeItem: k => {
        storageWrites += 1;
        ssMap.delete(k);
      },
    };
    const smallSeed = [];
    const byScopeRecoveries = new Map();
    for (const r of entry.records) {
      if (r.sessionRecovery) {
        smallSeed.push({
          id: r.id,
          key: r.key,
          scope: r.scope,
          deviceId: r.deviceId,
          action: "send",
          reason: "network",
          draft: r.draft,
          sessionRecovery: true,
          createdAtMs: 1,
        });
      } else {
        const list = byScopeRecoveries.get(r.scope) ?? [];
        list.push({
          id: r.id,
          key: r.key,
          scope: r.scope,
          deviceId: r.deviceId,
          action: "send",
          reason: "network",
          draft: r.draft,
          createdAtMs: 1,
        });
        byScopeRecoveries.set(r.scope, list);
      }
    }
    for (const [sc, list] of byScopeRecoveries.entries()) {
      kv.set(`elves:drafts:v2:recoveries:${sc}`, JSON.stringify(list));
    }
    if (smallSeed.length > 0) {
      ssMap.set("elves-failed-inputs", JSON.stringify(smallSeed));
    }
    const sessionStore6 = resetSweepSessionStore();
    sessionStore6.setState({ deviceId: "dev-1" });
    const composer6 = composerCtrlMod.createComposerController({
      transport: {
        request: async () => ({ ok: true }),
        requestJson: async () => ({ ok: true }),
        getAuthEpoch: () => 1,
        getAuthScope: () => "scope-1",
        getDeviceId: () => "dev-1",
        createIdempotencyKey: () => "cmp-6",
      },
      sessionStore: sessionStore6,
      threadLiveStore: createThreadLiveStore(),
      receiptStore: createReceiptStore(),
      sessionStorage: fakeSessionStorage,
      recoveryStore: {
        put: async () => {},
        remove: async (scope, kind, id) => {
          idbRemovals.push([scope, kind, id]);
        },
      },
      draftBacking: {
        get: async key => kv.get(key) ?? null,
        set: async (key, value) => {
          kv.set(key, value);
        },
        remove: async key => {
          kv.delete(key);
        },
      },
    });
    await composer6.saveDraft("t-1", {
      text: "hello",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      attachments: [],
      quotes: [],
      goalMode: false,
      scheduledAtMs: null,
    });
    assert.equal(typeof composer6.purgeSubmittedDraftPersistence, "function", "ComposerController 须实现 purgeSubmittedDraftPersistence");
    const optKey = promptOptMod.promptOptimizationScopeKey("scope-1", "t-1", null);
    let cancelCalled = false;
    promptOptMod.promptOptimizations.set(optKey, {
      state: "pending",
      draftKey: "t-1",
      queuedEditId: null,
      cancel: () => {
        cancelCalled = true;
        promptOptMod.promptOptimizations.delete(optKey);
      },
    });
    const res = await composer6.purgeSubmittedDraftPersistence(
      "t-1",
      { threadId: "t-1", prompt: "hello", skills: [], quotes: [], images: [], files: [] },
      { scope: "scope-1", deleteStoredDraft: entry.deleteStoredDraft },
    );
    assert.equal(res.draftDeleted, entry.expectDraftDeleted, entry.name);
    assert.equal(kv.has("elves:drafts:v2:draft:scope-1:t-1"), !entry.expectDraftDeleted, entry.name);
    assert.equal(cancelCalled, entry.expectOptimizationCancelled, entry.name);
    assert.deepEqual(res.removedRecoveryIds, entry.expectRemovedIds, entry.name);
    assert.deepEqual(idbRemovals, entry.expectIdbRemovals, entry.name);
    assert.equal(res.smallChanged, entry.expectSmallChanged, entry.name);
    assert.equal(storageWrites > 0, entry.expectSessionStorageWritten, entry.name);
    promptOptMod.promptOptimizations.delete(optKey);
    composer6.dispose();
  }
});

test("[LP-0269] Claude 与 Antigravity 压缩按需携带模型与深度切换、按 modelChoiceVersion 清覆盖与入队不改活跃轮，Codex 不透传（搬自 11-compaction-fork-scheduled.case.mjs:942）", async () => {
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const convCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/conversationController.ts");

  assert.equal(typeof rootMod.resolveCompactionModelChoice, "function", "WorkspaceRootApp 须导出 resolveCompactionModelChoice");
  assert.equal(typeof rootMod.applyAcceptedCompactionChoice, "function", "WorkspaceRootApp 须导出 applyAcceptedCompactionChoice");

  const calls = [];
  const notices = [];
  let apiHandler = async (reqPath, body) => {
    calls.push([reqPath, body]);
    return { state: "completed", result: { ok: true } };
  };
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sessionStore = resetSweepSessionStore();
  sessionStore.setState({ selectedThreadId: "claude-thread", connected: true, readOnly: false, deviceId: "dev-269" });
  liveStore.getState().ingestThreadMeta("claude-thread", {
    id: "claude-thread",
    backend: "claude",
    model: "claude-opus-5-5",
    reasoningEffort: "xhigh",
  });
  let conv = null;
  const makeConv = () => {
    conv?.dispose();
    const ss = new Map();
    conv = convCtrlMod.createConversationController({
      transport: {
        request: async () => ({ ok: true }),
        requestJson: async (reqPath, body) => apiHandler(reqPath, body),
        getAuthEpoch: () => 1,
        getAuthScope: () => "scope-269",
        getDeviceId: () => "dev-269",
        createIdempotencyKey: () => `cmp-269-${calls.length + 1}`,
      },
      storage: {
        getItem: k => (ss.has(k) ? ss.get(k) : null),
        setItem: (k, v) => ss.set(k, String(v)),
        removeItem: k => ss.delete(k),
      },
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore,
      onNotice: (text, error) => notices.push({ text, error }),
    });
    return conv;
  };

  const localState = {
    threadId: "claude-thread",
    backend: "claude",
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
  };

  let statusTick = Date.now() + 10_000;
  const run = async (overrides = {}) => {
    calls.length = 0;
    const activeConv = makeConv();
    Object.assign(
      localState,
      {
        selectedModel: "",
        selectedEffort: "",
        modelChoiceVersion: 0,
        backend: "claude",
        threadId: "claude-thread",
      },
      overrides,
    );
    const tid = localState.threadId;
    liveStore.getState().ingestStatus(tid, { compaction: null, updatedAt: ++statusTick });
    const thread = liveStore.getState().byThreadId[tid]?.thread ?? null;
    const choiceVersion = localState.modelChoiceVersion;
    const choiceModel = localState.selectedModel;
    const choiceEffort = localState.selectedEffort;
    const choice = rootMod.resolveCompactionModelChoice({
      backend: localState.backend,
      threadModel: thread?.model,
      threadReasoningEffort: thread?.reasoningEffort,
      selectedModel: choiceModel,
      selectedEffort: choiceEffort,
      models: [],
    });
    try {
      await activeConv.triggerCompaction(tid, {
        ...(choice ?? {}),
        compactionItemEvents: false,
        reloadThread: async () => {},
        onAccepted: env => {
          rootMod.applyAcceptedCompactionChoice({
            backend: localState.backend,
            threadId: tid,
            currentThreadId: sessionStore.getState().selectedThreadId,
            choice,
            choiceModel,
            choiceEffort,
            choiceVersion,
            currentChoiceVersion: localState.modelChoiceVersion,
            currentSelectedModel: localState.selectedModel,
            currentSelectedEffort: localState.selectedEffort,
            currentThread: liveStore.getState().byThreadId[tid]?.thread ?? null,
            receipt: env,
            patchThread: (targetId, patch) => {
              liveStore.getState().ingestThreadMeta(targetId, patch);
            },
            clearChoice: ({ clearModel, clearEffort }) => {
              if (clearModel) localState.selectedModel = "";
              if (clearEffort) localState.selectedEffort = "";
            },
          });
        },
      });
    } catch (error) {
      notices.push({ text: error instanceof Error ? error.message : String(error), error: true });
    }
    return calls.at(-1)?.[1];
  };

  // 1) 没有本地选择：普通压缩，不带模型
  assert.deepEqual({ ...(await run()) }, { threadId: "claude-thread" });
  // 2) 选了 haiku：随压缩请求带上模型和深度；送达后清掉本地覆盖值
  assert.deepEqual(
    { ...(await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "high" })) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "high" },
  );
  assert.equal(localState.selectedModel, "");
  assert.equal(localState.selectedEffort, "");
  // 3) 选择与会话当前设置相同：不发切换，也不清除选择
  assert.deepEqual({ ...(await run({ selectedModel: "claude-opus-5-5", selectedEffort: "xhigh" })) }, { threadId: "claude-thread" });
  assert.equal(localState.selectedModel, "claude-opus-5-5");
  assert.equal(localState.selectedEffort, "xhigh");
  // 4) 只改思考深度
  assert.deepEqual({ ...(await run({ selectedEffort: "max" })) }, { threadId: "claude-thread", reasoningEffort: "max" });
  // 5) 换模型时深度一并带上，即使数值与旧模型当前深度相同
  assert.deepEqual(
    { ...(await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "xhigh" })) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "xhigh" },
  );
  // 6) 非 Claude 非 Antigravity（Codex）不带模型字段
  assert.deepEqual({ ...(await run({ selectedModel: "gpt-x", backend: "codex" })) }, { threadId: "claude-thread" });
  // 7) 请求期间菜单又做了新选择：迟到回执不能清掉新选择
  apiHandler = async (reqPath, body) => {
    calls.push([reqPath, body]);
    localState.modelChoiceVersion += 1;
    localState.selectedModel = "claude-sonnet-5-5";
    return { state: "completed", result: { ok: true } };
  };
  await run({ selectedModel: "claude-haiku-5-5" });
  assert.equal(localState.selectedModel, "claude-sonnet-5-5");
  // 8) 服务端拒绝切换：提示原因、不清除选择，压缩状态回到空闲
  apiHandler = async () => {
    throw Object.assign(new Error("所选模型未在当前 Claude 的可用模型列表中"), { code: 400 });
  };
  await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "" });
  assert.equal(localState.selectedModel, "claude-haiku-5-5");
  assert.equal(conv.getCompactionRecord("claude-thread").state, "idle");
  assert.deepEqual([notices.at(-1).text, notices.at(-1).error], ["所选模型未在当前 Claude 的可用模型列表中", true]);

  // 9) Antigravity 与 Claude 一致：空闲受理后同步 thread 模型与深度并清覆盖
  sessionStore.setState({ selectedThreadId: "antigravity-thread" });
  liveStore.getState().ingestThreadMeta("antigravity-thread", {
    id: "antigravity-thread",
    backend: "antigravity",
    model: "gemini-4-neon",
    reasoningEffort: "medium",
  });
  apiHandler = async (reqPath, body) => {
    calls.push([reqPath, body]);
    return { state: "completed", result: { ok: true, model: "gemini-4-pro", reasoningEffort: "high" } };
  };
  const agyIdleBody = await run({
    threadId: "antigravity-thread",
    backend: "antigravity",
    selectedModel: "gemini-4-pro",
    selectedEffort: "high",
  });
  assert.deepEqual({ ...agyIdleBody }, { threadId: "antigravity-thread", model: "gemini-4-pro", reasoningEffort: "high" });
  assert.equal(liveStore.getState().byThreadId["antigravity-thread"].thread.model, "gemini-4-pro");
  assert.equal(liveStore.getState().byThreadId["antigravity-thread"].thread.reasoningEffort, "high");
  assert.equal(localState.selectedModel, "");
  assert.equal(localState.selectedEffort, "");

  // 10) Antigravity 入队压缩不提前篡改正在运行轮次的 thread.model
  apiHandler = async (reqPath, body) => {
    calls.push([reqPath, body]);
    return { state: "completed", result: { ok: true, deliveryState: "queued" } };
  };
  const agyQueuedBody = await run({
    threadId: "antigravity-thread",
    backend: "antigravity",
    selectedModel: "gemini-4-flash",
    selectedEffort: "low",
  });
  assert.deepEqual({ ...agyQueuedBody }, { threadId: "antigravity-thread", model: "gemini-4-flash", reasoningEffort: "low" });
  assert.equal(liveStore.getState().byThreadId["antigravity-thread"].thread.model, "gemini-4-pro", "入队压缩尚未执行，不应提前改写当前活跃轮次模型");

  // 11) Codex 仍不透传 model/reasoningEffort
  const codexBody = await run({
    threadId: "antigravity-thread",
    backend: "codex",
    selectedModel: "gpt-6",
    selectedEffort: "xhigh",
  });
  assert.deepEqual({ ...codexBody }, { threadId: "antigravity-thread" });
  const rootAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const compactHandlerDecl = findAstNodes(
    rootAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "handleTriggerCompaction",
  )[0];
  assert.ok(compactHandlerDecl, "WorkspaceRootApp 必须定义 handleTriggerCompaction");
  assert.ok(findCalls(compactHandlerDecl.init, "resolveCompactionModelChoice").length >= 1, "handleTriggerCompaction 必须接入 resolveCompactionModelChoice");
  assert.ok(findCalls(compactHandlerDecl.init, "applyAcceptedCompactionChoice").length >= 1, "handleTriggerCompaction 必须接入 applyAcceptedCompactionChoice");
  conv?.dispose();
});

test("[LP-0318] Claude Skill 读取迟到时不覆盖另一实例，授权切换后不写入旧目录（搬自 10-workspace-metrics-prosemirror.case.mjs:4740）", async () => {
  const catalogCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const { live, receipt, sessionStore } = createLiveStore02Fixture();
  const cwd = "/repo/claude-skills-parity";
  let authScope = "dev-initial";
  let authEpoch = 1;
  const calls = [];
  const writes = [];
  const skillDisk = new Map();
  const skillEvents = [];

  const controller = catalogCtrlMod.createComposerCatalogController(
    {
      transport: {
        requestJson: (reqPath, body) =>
          new Promise((resolve, reject) => {
            calls.push({ reqPath, body, resolve, reject });
          }),
        getAuthScope: () => authScope,
        getAuthEpoch: () => authEpoch,
        now: () => 1_700_000_000_000,
      },
      receiptStore: receipt,
      threadLiveStore: live,
      sessionStore,
    },
    {
      skillStore: {
        get: async (owner, key) => skillDisk.get(`${owner}|${key}`) ?? null,
        set: async (owner, key, val) => {
          writes.push({ owner, key, val });
          skillDisk.set(`${owner}|${key}`, val);
        },
      },
      isOnline: () => true,
      isInstanceEnabled: () => true,
    },
  );
  const unsub = controller.subscribeSkillCatalog(evt => skillEvents.push(evt));

  const makeResponse = (name, instanceId = "claude:wsl:first") => ({
    backend: "claude",
    instanceId,
    cwd,
    data: [{ name, path: `claude-skill:${name}`, command: name, backend: "claude" }],
  });

  // 模拟 useWorkspaceRootAux.ts 的 cancelled 隔离 effect 生命周期
  let slashItems = [];
  let cancelActiveEffect = null;
  const startAuxEffect = (instanceId, extra = {}) => {
    cancelActiveEffect?.();
    let cancelled = false;
    const target = catalogCtrlMod.resolveWorkspaceSkillsLoadParams({
      authenticated: true,
      creating: true,
      selectedThreadId: null,
      selectedProjectId: "proj-1",
      activeBackend: "claude",
      activeInstanceId: instanceId,
      capabilities: { claudeSessions: true },
    });
    assert.ok(target, `实例 ${instanceId} 应解析出有效 Skills 目标`);
    const promise = controller.loadSkills({ ...target, cwd, ...extra }).then(snap => {
      if (cancelled) return snap;
      slashItems = snap.skills ?? [];
      return snap;
    });
    cancelActiveEffect = () => {
      cancelled = true;
    };
    return promise;
  };

  try {
    // 1) 实例 A 读取在途期间切换至实例 B，随后实例 A 迟到返回：不得覆盖实例 B 的展示与缓存
    const reqA = startAuxEffect("claude:wsl:first");
    await new Promise(resolve => setImmediate(resolve));
    const reqB = startAuxEffect("claude:wsl:other");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.instanceId, "claude:wsl:first");
    assert.equal(calls[1].body.instanceId, "claude:wsl:other");

    calls[0].resolve(makeResponse("old-instance", "claude:wsl:first"));
    await reqA;
    assert.equal(slashItems.length, 0, "实例 A 迟到响应不得写入已切换后的实例 B slashItems");
    const keyB = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "claude", instanceId: "claude:wsl:other", projectId: "proj-1", cwd });
    assert.equal(controller.peekCachedSkillCatalog(keyB), null, "实例 A 迟到响应不得污染实例 B 缓存键");

    // 2) 实例 B 返回后正常展示 new-instance 并写入持久化目录
    calls[1].resolve(makeResponse("new-instance", "claude:wsl:other"));
    await reqB;
    assert.equal(slashItems.length, 1);
    assert.equal(slashItems[0].name, "new-instance");
    assert.equal(controller.peekCachedSkillCatalog(keyB)?.skills?.[0]?.name, "new-instance");

    // 3) 实例 B 强制刷新在途期间切换授权 scope / authEpoch：旧请求返回不得写入旧目录或覆盖当前视图
    const pending = startAuxEffect("claude:wsl:other", { forceReload: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 3);
    const writesBeforeAuthSwitch = writes.length;
    const eventsBeforeAuthSwitch = skillEvents.length;

    authScope = "new-device";
    authEpoch = 2;
    cancelActiveEffect?.();
    calls[2].resolve(makeResponse("wrong-owner", "claude:wsl:other"));
    await pending;

    assert.equal(writes.length, writesBeforeAuthSwitch, "授权 scope 切换后迟到响应严禁写入旧目录持久化存储");
    assert.equal(skillEvents.length, eventsBeforeAuthSwitch, "授权 scope 切换后迟到响应严禁派发技能目录更新事件");
    assert.equal(controller.peekCachedSkillCatalog(keyB)?.skills?.[0]?.name, "new-instance", "授权切换后迟到响应不得覆盖既有缓存目录");
    assert.equal(slashItems[0].name, "new-instance", "授权切换后迟到响应不得覆盖当前 slashItems");

    // 4) 通过 AST 核对生产 useWorkspaceRootAux.ts 的 loadSkills useEffect 取消守卫、cleanup 与依赖数组（不绑定私有变量名）
    const auxAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"));
    const skillsEffectCall = findCalls(auxAst.program, "useEffect").find(
      call => findCalls(call.arguments?.[0], p => Boolean(p?.endsWith(".loadSkills"))).length >= 1,
    );
    assert.ok(skillsEffectCall, "useWorkspaceRootAux.ts 必须存在调用 loadSkills 的 useEffect");
    const effectFn = skillsEffectCall.arguments?.[0];
    const cancelDecl = findAstNodes(
      effectFn,
      n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.init?.type === "Literal" && n.init.value === false,
    )[0];
    assert.ok(cancelDecl, "loadSkills effect 须声明初始为 false 的取消标记");
    const cancelVar = cancelDecl.id.name;
    const cleanupReturn = findAstNodes(
      effectFn,
      n =>
        n.type === "ReturnStatement" &&
        findAstNodes(n.argument, inner => inner.type === "AssignmentExpression" && inner.left?.name === cancelVar && inner.right?.value === true).length >= 1,
    )[0];
    assert.ok(cleanupReturn, "loadSkills effect cleanup 须将取消标记置为 true");
    const thenCall = findAstNodes(
      effectFn,
      n =>
        n.type === "CallExpression" &&
        n.callee?.type === "MemberExpression" &&
        n.callee.property?.name === "then" &&
        findCalls(n.callee.object, p => Boolean(p?.endsWith(".loadSkills"))).length >= 1,
    )[0];
    assert.ok(
      thenCall &&
        findAstNodes(thenCall.arguments?.[0], n => n.type === "IfStatement" && n.test?.name === cancelVar && n.consequent?.type === "ReturnStatement").length >=
          1,
      "loadSkills.then 必须先检查取消标记再写入 skills store",
    );
    const depsArr = skillsEffectCall.arguments?.[1];
    const depNames = new Set((depsArr?.elements ?? []).filter(el => el?.type === "Identifier").map(el => el.name));
    assert.ok(depNames.has("activeInstanceId"), "loadSkills effect 依赖数组必须包含 activeInstanceId");
    assert.ok(depNames.has("authScope"), "loadSkills effect 依赖数组必须包含 authScope");
  } finally {
    unsub();
    controller.dispose();
  }
});

test("[LP-0060][b7] editMessage 404 回退 /api/read/sendState：queued 拒绝误判、accepted 结案彻底清除 receiptStore 与 localStorage（含 elves-pending 防复燃）", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:832-868 & temp/logic-parity/runtime/LP-0060/build-07.json
  const server = await getSweepSsrServer();
  const receiptStoreMod = await server.ssrLoadModule("/src/stores/receiptStore.ts");
  const liveStoreMod = await server.ssrLoadModule("/src/stores/threadLiveStore.ts");
  const sessionStoreMod = await server.ssrLoadModule("/src/stores/sessionStore.ts");
  const sidebarStoreMod = await server.ssrLoadModule("/src/stores/sidebarStore.ts");
  const composerMod = await server.ssrLoadModule("/src/workspace/runtime/composerController.ts");
  const coreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const registryMod = await server.ssrLoadModule("/src/protocol/conversation/receipt-registry.ts");

  const realScope = '["0ce8a4d5-98f0-40c1-b470-ec7a4b1c62b3",1797499733630]';
  const deviceId = "0ce8a4d5-98f0-40c1-b470-ec7a4b1c62b3";
  const threadId = "claude-b07-t60";
  const receiptId = "rec-edit-b07-60";
  const clientUserMessageId = "cid-edit-b07-60";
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
        clientMessageId: clientUserMessageId,
        receiptId,
        action: "editMessage",
        threadId,
        deviceId,
        scope: realScope,
        operationScope: realScope,
        state: "unknown",
        createdAt: 1797664000000,
        draft: { text: "编辑后的历史消息", quotes: [] },
      },
    }),
  );
  fakeStorage.setItem(
    "elves-pending",
    JSON.stringify([
      {
        id: receiptId,
        action: "editMessage",
        deviceId,
        operationScope: realScope,
        receiptState: "unknown",
        time: 1797664000000,
        payload: { threadId, clientUserMessageId, prompt: "编辑后的历史消息" },
      },
    ]),
  );

  const prevSession = coreStateMod.session;
  const prevSessState = sessionStoreMod.useSessionStore.getState();
  coreStateMod.setSession({
    device: { id: deviceId, createdAtMs: 1797499733630 },
    capabilities: { queueSendRecovery: true, claudeSessions: true },
  });
  sessionStoreMod.useSessionStore.setState({ selectedThreadId: threadId, deviceId, connected: true, readOnly: false });

  const receiptStore = receiptStoreMod.createReceiptStore({ storage: fakeStorage, scope: realScope });
  const liveStore = liveStoreMod.createThreadLiveStore();
  const sidebarStore = sidebarStoreMod.createSidebarStore();

  let sendStateMode = "queued";
  const sendStateCalls = [];
  const composer = composerMod.createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: sessionStoreMod.useSessionStore,
    sidebarStore,
    transport: {
      requestJson: async (path, body) => {
        if (path === `/api/receipts/${encodeURIComponent(receiptId)}`) {
          const err = new Error("回执不存在");
          err.code = 404;
          throw err;
        }
        if (path === "/api/read/sendState") {
          sendStateCalls.push({ mode: sendStateMode, body });
          if (sendStateMode === "queued") {
            return {
              ok: true,
              threadId,
              clientUserMessageId,
              confirmed: true,
              deliveryState: "queued",
              messageId: "msg-queued-60",
            };
          }
          return {
            ok: true,
            threadId,
            clientUserMessageId,
            confirmed: true,
            deliveryState: "accepted",
            messageId: "msg-accepted-60",
            turnId: "turn-accepted-60",
          };
        }
        return { ok: true };
      },
      randomId: () => "id-60",
      getAuthScope: () => realScope,
      getAuthEpoch: () => 1,
      getDeviceId: () => deviceId,
    },
  });

  try {
    // 1) 冷重载（selectedThreadId 尚未落位即 mainThreadId=null）水合不得把同一回执复制成 main 与 side:* 两份
    const hydrated = receiptStore.getState().hydratePersistedPending(realScope, { mainThreadId: null });
    assert.equal(hydrated, 1, "同 ID 待确认回执在 v1 与 elves-pending 同时存在时不得重复水合为双份 owner");
    assert.equal(targetPending(receiptStore, `side:${threadId}`, threadId), null, "不得多出重复的 side:* 影子待确认回执");
    assert.equal(targetPending(receiptStore, "main", threadId)?.receiptId, receiptId);

    // 2) /api/read/sendState 返回 deliveryState="queued" 时绝不误判编辑成功
    const queuedOutcome = await composer.pollPendingReceipt("main", receiptId, { threadId });
    assert.equal(queuedOutcome.state, "unknown");
    assert.equal(targetPending(receiptStore, "main", threadId)?.state, "unknown", "排队证据不得解除 editMessage 待确认回执");
    assert.ok(fakeStorage.getItem(v1Key), "排队证据不得清除持久化待确认回执");

    // 3) /api/read/sendState 返回 confirmed=true + deliveryState="accepted" 后必须彻底结案清除内存、v1 与 elves-pending
    sendStateMode = "accepted";
    const acceptedOutcome = await composer.pollPendingReceipt("main", receiptId, { threadId });
    assert.equal(acceptedOutcome.state, "completed");
    assert.equal(acceptedOutcome.confirmed, true);
    assert.equal(targetPending(receiptStore, "main", threadId), null, "accepted 确认后必须清除主 owner 待确认回执");
    assert.equal(fakeStorage.getItem(v1Key), null, "accepted 确认后必须从 localStorage 清除 v1 待确认键");
    assert.equal(fakeStorage.getItem("elves-pending"), null, "accepted 确认后必须同步清除 elves-pending，防后续恢复复燃");

    // 4) 模拟 SSE 重连再次触发 recoverOperations -> hydratePersistedPending：不得复燃旧回执
    const resurrected = receiptStore.getState().hydratePersistedPending(realScope, { mainThreadId: threadId });
    assert.equal(resurrected, 0, "结案后再次 hydratePersistedPending 不得复燃已清除回执");
    assert.equal(fakeStorage.getItem(v1Key), null, "复查后 localStorage 仍须保持清空");
    assert.equal(sendStateCalls.length, 2);

    // 5) 协议层 pending.ts::createWorkspacePendingHostHooks.clearStorePending 结案回调同步清除 receiptStore 与持久化存储
    const pendingMod = await server.ssrLoadModule("/src/protocol/conversation/pending.ts");
    receiptStore.getState().setPending("main", {
      clientMessageId: "cid-proto-60",
      receiptId: "rec-proto-60",
      action: "editMessage",
      threadId,
      state: "unknown",
      scope: realScope,
    });
    assert.ok(fakeStorage.getItem(v1Key), "写入待确认回执后应落盘至 v1 持久化键");
    const hostHooks = pendingMod.createWorkspacePendingHostHooks({
      auth: { getState: () => ({ authEpoch: 1, deviceId, authScope: realScope, authenticated: true, readOnly: false }) },
      conversation: { selectAndLoadThread: async () => {}, reloadThread: async () => {} },
      composer: {
        saveDraft: async () => {},
        loadDraft: async () => null,
        deleteDraft: async () => {},
        saveAbortedMessageEditRecovery: async () => {},
        cancelPromptOptimizationsForThread: () => 0,
      },
      approval: { reloadQueue: async () => {} },
      sidebar: { loadSidebar: async () => {} },
      transport: { request: async () => ({ ok: true }) },
      messageEditBridge: { applyAgyOnboardingFailure: () => false, cancelMessageEdit: () => {} },
      stores: {
        threadLive: liveStore,
        receipt: receiptStore,
        streamPacer: { clearThreadPacerEntries: () => 0, clearAllPacerEntries: () => {} },
      },
      getSelectedThreadId: () => threadId,
      showNotice: () => {},
    });
    assert.equal(typeof hostHooks.clearStorePending, "function", "pending hostHooks 必须提供 clearStorePending 同步清理回调");
    hostHooks.clearStorePending({ id: "rec-proto-60", payload: { threadId, clientUserMessageId: "cid-proto-60" } });
    assert.equal(targetPending(receiptStore, "main", threadId), null, "clearStorePending 必须清除 receiptStore 待确认回执");
    assert.equal(fakeStorage.getItem(v1Key), null, "clearStorePending 必须同步清除持久化键");
  } finally {
    composer.dispose();
    const cur = registryMod.receiptById(receiptId);
    if (cur) registryMod.removeReceipt(cur);
    sessionStoreMod.useSessionStore.setState(prevSessState);
    coreStateMod.setSession(prevSession);
  }
});

test("[LP-0068][b7] 真实 readCache 激活与多实例统一：访问含 goal 与 queuedMessages 的会话必须实际落盘 readCache('thread') 且延迟重载网络返回前预展示缓存队列", async () => {
  // 旧用例来源：ref/scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5390-6021 & temp/logic-parity/runtime/LP-0068/build-07.json
  const server = await getSweepSsrServer();
  const rootMod = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const threadCacheMod = await server.ssrLoadModule("/src/protocol/session/thread-cache.ts");
  const ssrCoreStateMod = await server.ssrLoadModule("/src/protocol/core/state.ts");
  const ssrCapsMod = await server.ssrLoadModule("/src/protocol/session/capabilities.ts");
  const ssrConvCtrlMod = await server.ssrLoadModule("/src/workspace/runtime/conversationController.ts");
  const rtMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");

  // 严格模拟 recovery-store.js::createReadCache 的 owner 激活门控：未调用 activate(scope) 时 put/get 必须拒绝
  const createGuardedReadCache = () => {
    let activeOwner = null;
    const disk = new Map();
    const writes = [];
    return {
      writes,
      getActiveOwner: () => activeOwner,
      async activate(scope) {
        if (typeof scope !== "string" || !scope) throw new Error("只读快照缺少授权身份");
        if (activeOwner !== scope) {
          activeOwner = scope;
        }
      },
      async put(scope, kind, id, value) {
        if (!scope || activeOwner !== scope) throw new Error("只读快照所属授权已变化");
        disk.set(`${scope}|${kind}|${id}`, structuredClone(value));
        writes.push({ scope, kind, id, value: structuredClone(value) });
        return true;
      },
      async get(scope, kind, id) {
        if (!scope || activeOwner !== scope) throw new Error("只读快照所属授权已变化");
        const hit = disk.get(`${scope}|${kind}|${id}`);
        return hit ? structuredClone(hit) : null;
      },
      async remove(scope, kind, id) {
        if (!scope || activeOwner !== scope) throw new Error("只读快照所属授权已变化");
        disk.delete(`${scope}|${kind}|${id}`);
      },
      async clear(scope) {
        if (!scope || activeOwner === scope) {
          activeOwner = null;
          disk.clear();
        }
      },
    };
  };

  const prevSession = ssrCoreStateMod.session;
  const prevReadScope = threadCacheMod.readScope;
  const prevBoundCache = typeof threadCacheMod.getActiveReadCache === "function" ? threadCacheMod.getActiveReadCache() : null;

  const hostReadCache = createGuardedReadCache();
  const threadId = "codex-b07-t68";
  ssrCoreStateMod.setSession({ device: { id: "dev-b07-68", createdAtMs: 1797499733630 }, capabilities: {} });
  const scope68 = ssrCapsMod.privateInputScope(ssrCoreStateMod.session);
  threadCacheMod.threadDisplays.clear();

  try {
    // 1) 生产连接激活链必须导出并调用 activateWorkspaceReadCache，统一绑定宿主 hostReadCache 并仅激活单一实例（不再并发打开 protocolReadCache 第二连接）
    assert.equal(typeof threadCacheMod.bindReadCache, "function", "thread-cache 必须导出 bindReadCache 以统一宿主与协议层 readCache 实例");
    assert.equal(typeof rtMod.activateWorkspaceReadCache, "function", "useWorkspaceRuntime 必须导出 activateWorkspaceReadCache 并在 onSessionConnected 激活");
    const storesMod68 = await server.ssrLoadModule("/src/protocol/core/stores.ts");
    const origProtocolActivate = storesMod68.readCache.activate;
    let protocolActivateCalls = 0;
    storesMod68.readCache.activate = async (...args) => {
      protocolActivateCalls += 1;
      return origProtocolActivate.apply(storesMod68.readCache, args);
    };
    try {
      rtMod.activateWorkspaceReadCache(scope68, hostReadCache);
    } finally {
      storesMod68.readCache.activate = origProtocolActivate;
    }
    assert.equal(hostReadCache.getActiveOwner(), scope68, "激活后宿主 readCache 的 owner 必须等于当前授权 scope");
    assert.equal(protocolActivateCalls, 0, "绑定宿主 hostReadCache 后不得再并发激活 protocolReadCache 打开第二条 IndexedDB 连接");
    await hostReadCache.put(scope68, "thread", "delegated-check", { id: "delegated-check", ok: true });
    assert.deepEqual(
      await storesMod68.readCache.get(scope68, "thread", "delegated-check"),
      { id: "delegated-check", ok: true },
      "绑定宿主 hostReadCache 后，协议层 core/stores::readCache 必须自动委托至同一宿主实例",
    );

    const { liveStore, deferredReads, conv } = createDeferredReadConversationHarness({
      threadId,
      deviceId: "dev-b07-68",
      scope: scope68,
      readCache: hostReadCache,
      ssrConvCtrlMod,
      sidebarStoreMod,
    });

    // 2) 访问含 goal 与 queuedMessages 的会话，必须真正写入宿主 readCache('thread', threadId)（且不写 transcript/view 破坏 LP-0576）
    const firstLoad = conv.selectAndLoadThread(threadId);
    await Promise.resolve();
    deferredReads.shift().resolve({
      thread: {
        id: threadId,
        backend: "codex",
        model: "gpt-5",
        goal: { objective: "B07 持久化目标", status: "active" },
        queuedMessages: [{ id: "q-b07-1", text: "B07 缓存排队消息" }],
      },
    });
    await firstLoad;
    const savedOnDisk = await hostReadCache.get(scope68, "thread", threadId);
    assert.ok(savedOnDisk, "访问含 goal/queuedMessages 会话后必须在宿主 readCache 落盘 thread 展示缓存");
    assert.equal(savedOnDisk.goal?.objective, "B07 持久化目标");
    assert.equal(savedOnDisk.queuedMessages?.[0]?.text, "B07 缓存排队消息");

    // 3) 模拟刷新延迟重载：清空内存 threadDisplays 与 liveStore，在线状态下不读 transcript/view，但在网络返回前从持久化缓存预展示目标与队列
    threadCacheMod.threadDisplays.clear();
    liveStore.getState().removeThread(threadId);
    let revTicks = 0;
    const unsubRev = ssrConvCtrlMod.subscribeThreadDisplayCacheRevision(() => {
      revTicks += 1;
    });
    try {
      const delayedReload = conv.selectAndLoadThread(threadId);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      assert.ok(revTicks >= 1, "预恢复持久化 thread 展示缓存后必须触发 displayCacheRevision 重绘");
      const beforeNet = rootMod.resolveMainThreadDisplayFallback({
        creating: false,
        selectedThreadId: threadId,
        threadRec: liveStore.getState().byThreadId[threadId]?.thread ?? null,
        liveQueueMessages: liveStore.getState().byThreadId[threadId]?.queue.messages ?? [],
        hasLiveThread: Boolean(liveStore.getState().byThreadId[threadId]?.thread),
      });
      assert.equal(beforeNet.fromDisplayCache, true);
      assert.equal(beforeNet.goal?.objective, "B07 持久化目标", "延迟重载网络返回前必须预展示缓存目标");
      assert.equal(beforeNet.queuedMessages?.[0]?.text, "B07 缓存排队消息", "延迟重载网络返回前必须预展示缓存队列");

      // 4) 空队列权威返回后立即清除展示，且落盘最新空态
      deferredReads.shift().resolve({
        thread: { id: threadId, backend: "codex", goal: null, queuedMessages: [] },
      });
      await delayedReload;
      const afterEmpty = rootMod.resolveMainThreadDisplayFallback({
        creating: false,
        selectedThreadId: threadId,
        threadRec: liveStore.getState().byThreadId[threadId]?.thread ?? null,
        liveQueueMessages: liveStore.getState().byThreadId[threadId]?.queue.messages ?? [],
        hasLiveThread: Boolean(liveStore.getState().byThreadId[threadId]?.thread),
      });
      assert.equal(afterEmpty.goal, null, "空目标权威返回后必须清除预展示目标");
      assert.equal(afterEmpty.queuedMessages.length, 0, "空队列权威返回后必须清除预展示队列");
    } finally {
      unsubRev();
    }
  } finally {
    if (prevBoundCache && typeof threadCacheMod.bindReadCache === "function") {
      threadCacheMod.bindReadCache(prevBoundCache);
    }
    threadCacheMod.threadDisplays.clear();
    threadCacheMod.setReadScope(prevReadScope);
    ssrCoreStateMod.setSession(prevSession);
  }
});

test("[LP-0019] 压缩状态提示登记会话归属后切换会话调用 syncNoticeOwner 自动收起旧通知", async () => {
  const hostHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
  const dismissed = [];
  const shown = [];
  const hooks = hostHooks.createWorkspaceProtocolUiHostHooks({
    showNotice: message => {
      const id = `toast-compaction-${shown.length + 1}`;
      shown.push({ id, message });
      return id;
    },
    dismissNotice: id => dismissed.push(id),
    confirmAction: async () => false,
  });
  hostHooks.registerProtocolUiHooks(hooks);
  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
  sessionStore.getState().syncFromCoreState({ selectedThreadId: "thread-a", connected: true, transportConnected: true, deviceId: "dev-19" });
  live.getState().putLiveSnapshot("thread-a", { thread: { id: "thread-a", backend: "codex", status: { type: "idle" } }, turns: [] });
  live.getState().putLiveSnapshot("thread-b", { thread: { id: "thread-b", backend: "codex", status: { type: "idle" } }, turns: [] });
  const conv = convCtrlMod.createConversationController({
    transport: {
      request: async () => ({ ok: true }),
      requestJson: async () => ({ ok: true, thread: { id: "thread-b", backend: "codex", status: { type: "idle" } }, turns: [] }),
      getAuthEpoch: () => receipt.getState().authEpoch,
      getAuthScope: () => "scope-19",
      getDeviceId: () => "dev-19",
    },
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
    paneKind: "main",
    initialThreadId: "thread-a",
  });
  try {
    // 1) 真实调用 recoverCompaction 在 thread-a 发出绑定 isSameOwner 的压缩提示
    const ok = await conv.recoverCompaction("thread-a", { reloadThread: async () => {} });
    assert.equal(ok, true);
    assert.equal(shown.length, 1, "recoverCompaction 须经 host-hooks.notice 发出归属 thread-a 的提示");
    assert.deepEqual(dismissed, []);

    // 2) 真实调用 selectAndLoadThread 切换到 thread-b，验证自动调用 syncNoticeOwner 收起旧通知
    await conv.selectAndLoadThread("thread-b");
    assert.deepEqual(dismissed, [shown[0].id], "LP-0019：切换会话后 selectAndLoadThread 必须触发 syncNoticeOwner 收起旧通知");
  } finally {
    conv.dispose();
    hostHooks.registerProtocolUiHooks({ notice: undefined, syncNoticeOwner: undefined, confirmAction: undefined });
  }
});

test("[LP-0712][LP-0808][LP-0557] 鉴权恢复等待、空 Error 保留及 disconnect 先升代次再中止只读", async () => {
  const transportMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  const authMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const transport = transportMod.createFetchRuntimeTransport({
    fetchImpl: async () => {
      throw new Error("");
    },
    resolveEndpoint: () => ({ url: "http://127.0.0.1:45223/api/settings/shared", channel: "local" }),
  });
  await assert.rejects(
    () => transport.request("/api/settings/shared"),
    err => err instanceof Error && err.message === "",
    "LP-0808：显式空 Error('') 不得被 runtimeTransport 覆写为「请求 … 失败」",
  );

  // LP-0712：真实运行 authController.waitForRecovery()，验证等待在途恢复/连接落定且拒绝时不外抛
  let rejectConnect;
  const auth = authMod.createAuthController({
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    sessionStore: { getState: () => ({ syncFromCoreState() {} }) },
    transport: {
      isElvesClient: () => false,
      requestJson: () =>
        new Promise((_resolve, reject) => {
          rejectConnect = reject;
        }),
    },
  });
  try {
    const connectPromise = auth.connectSession().catch(() => null);
    let settled = false;
    const waitPromise = auth.waitForRecovery().then(() => {
      settled = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, "LP-0712：在途鉴权连接未落定时 waitForRecovery 不得提前返回");
    rejectConnect(new Error("401"));
    await Promise.all([connectPromise, waitPromise]);
    assert.equal(settled, true, "LP-0712：在途鉴权连接失败落定后 waitForRecovery 必须正常 resolve");
  } finally {
    auth.dispose();
  }

  // LP-0557：通过 AST 精确核对 lifecycle.ts 的 disconnect 函数体内先调用 bumpBinding 再调用 abortAllPaneReads
  const lifecycleAst = parseTsxFile(path.resolve("apps/elves-workspace/src/protocol/session/lifecycle.ts"));
  const disconnectFn = findAstNodes(lifecycleAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "disconnect")[0];
  assert.ok(disconnectFn, "lifecycle.ts 必须导出 disconnect 函数");
  const bumpCall = findAstNodes(
    disconnectFn,
    n => n.type === "CallExpression" && n.callee?.type === "MemberExpression" && n.callee.property?.name === "bumpBinding",
  )[0];
  const abortCall = findCalls(disconnectFn, "abortAllPaneReads")[0];
  assert.ok(bumpCall && abortCall, "disconnect 必须同时调用 bumpBinding 与 abortAllPaneReads");
  assert.ok(bumpCall.start < abortCall.start, "LP-0557：disconnect 必须先推进主面板 bindingEpoch 再中止只读请求");
});

test("回归：turn/started 与空闲状态事件不得污染 receiptStore.busy（不误置灰引导/压缩），并发写令牌互不覆盖且删除冲突不退化", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createSidebarController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const { buildReceiptTargetKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { isThreadSliceActive } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const server = await getSweepSsrServer();
  const { resolveQueuedRowStates } = await server.ssrLoadModule("/src/workspace/conversation/QueueSectionParts.tsx");
  const { resolveThreadCompactionControlState } = await server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  const fx = createLiveStore02Fixture();
  const agyId = "antigravity-bg-resume-1";
  const sideAgyId = "antigravity-bg-side-1";
  const agyThread = {
    id: agyId,
    backend: "antigravity",
    status: { type: "idle" },
    capabilities: { compact: true, remoteQueue: true, queueSendNow: true },
  };
  fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: agyId, connected: true, deviceId: "dev-bg-1" });
  fx.live.getState().putLiveSnapshot(agyId, { thread: agyThread, turns: [] });
  fx.live.getState().putLiveSnapshot(sideAgyId, { thread: { ...agyThread, id: sideAgyId }, turns: [] });

  const bridge = createWorkspaceEventsBridge({
    sessionStore: fx.sessionStore,
    sidebarStore: fx.sb,
    threadLiveStore: fx.live,
    receiptStore: fx.receipt,
  });

  // 1) 无写操作令牌时收到主/侧边 turn/started（模拟退后台重连后重放或晚到）：运行态进 threadLiveStore，receiptStore.busy 保持 false
  bridge.receive({ method: "turn/started", params: { threadId: agyId, turn: { id: "agy-turn-1", status: "inProgress", items: [] } } });
  bridge.receive({ method: "turn/started", params: { threadId: sideAgyId, turn: { id: "agy-side-turn-1", status: "inProgress", items: [] } } });
  const mainTargetKey = buildReceiptTargetKey({ threadId: agyId });
  const mainActivity = fx.receipt.getState().getActivityForTarget("main", mainTargetKey);
  assert.equal(isThreadSliceActive(fx.live.getState().byThreadId[agyId]), true, "turn/started 后 threadLiveStore 须处于活跃态");
  assert.equal(fx.receipt.getState().owners.main?.activities.activeTurnId, "agy-turn-1", "turn/started 仍须维护 activeTurnId");
  assert.equal(fx.receipt.getState().owners.main?.activities.busy, false, "turn/started 不得写入主会话 receiptStore.busy");
  assert.equal(mainActivity.busy, false, "无写令牌时 getActivityForTarget.busy 必须为 false");
  assert.equal(fx.receipt.getState().owners[`side:${sideAgyId}`]?.activities.busy ?? false, false, "turn/started 不得写入侧边会话 receiptStore.busy");

  const queuedRow = resolveQueuedRowStates({
    item: { id: "q1", text: "设置压缩提示词弹窗对回基线" },
    index: 0,
    backend: "antigravity",
    supportsRemoteQueue: true,
    supportsQueueSendNow: true,
    active: true,
    compacting: false,
    waitingForForm: false,
    readOnly: false,
    busy: mainActivity.busy,
    connected: true,
  });
  assert.equal(queuedRow.primaryDisabled, false, "运行中无写操作在途时队列「引导」按钮不得置灰");
  assert.equal(queuedRow.menuDisabled, false, "运行中无写操作在途时队列「...」按钮不得置灰");

  const compactCtrl = resolveThreadCompactionControlState({
    capabilities: { compact: true },
    thread: agyThread,
    compaction: null,
    activeBackend: "antigravity",
    creating: false,
    selectedThreadId: agyId,
    readOnly: false,
    activeConnected: true,
    isRunning: true,
    sendingOrBusy: mainActivity.busy || mainActivity.sending || mainActivity.stopping,
    hasPendingReceipts: false,
    editingMessage: false,
    editingQueued: false,
  });
  assert.equal(compactCtrl.compactionDisabled, false, "AGY 运行中无写操作在途时「压缩」按钮不得置灰");

  // 2) 移除 busy 兜底后，sidebarController.hasDeletionConflict 仍须拦截 status={type:'active'} 的运行中会话
  const sidebarCtrl = createSidebarController({
    sessionStore: fx.sessionStore,
    sidebarStore: fx.sb,
    threadLiveStore: fx.live,
    receiptStore: fx.receipt,
  });
  assert.equal(sidebarCtrl.hasDeletionConflict(agyId), true, "status={type:'active'} 的运行中会话仍须拦截删除");

  // 3) 存在并发写令牌时，释放其一或收到异步空闲快照均不得误清剩余写操作的 busy 锁
  const releaseSend = fx.receipt.getState().beginTargetActivity("main", mainTargetKey, "send");
  const releaseRetry = fx.receipt.getState().beginTargetActivity("main", mainTargetKey, "write");
  assert.equal(fx.receipt.getState().getActivityForTarget("main", mainTargetKey).busy, true);
  bridge.receive({ method: "thread/status/changed", params: { threadId: agyId, status: { type: "idle" } } });
  bridge.receive({ method: "thread/read", params: { thread: { ...agyThread, status: { type: "idle" } }, turns: [] } });
  assert.equal(fx.receipt.getState().owners.main?.activities.busy, true, "异步空闲快照不得覆盖仍在途写操作的 busy 锁");
  assert.equal(fx.receipt.getState().owners.main?.activities.activeTurnId, null, "空闲快照仍须清理 activeTurnId");
  releaseSend();
  assert.equal(fx.receipt.getState().getActivityForTarget("main", mainTargetKey).busy, true, "释放一个写令牌不得误清仍在途的另一个写令牌");
  assert.equal(fx.receipt.getState().getActivityForTarget("main", mainTargetKey).sending, false, "send 令牌释放后 sending 归零");
  releaseRetry();
  assert.equal(fx.receipt.getState().getActivityForTarget("main", mainTargetKey).busy, false, "全部写令牌释放后 busy 归零");
  assert.equal(fx.receipt.getState().owners.main?.activities.busy, false, "全部写令牌释放后 owner.busy 归零");
});

test("2026-12-21 生产三缺陷与第二轮边界回归：窗口老化防堆叠、WSL 大会话编辑防旧轮复活与防双无时间戳气泡、连续多次编辑修订号守卫及虚拟锚点保序", async () => {
  const prevSession = coreStateMod.session;
  coreStateMod.setSession({ device: { id: "dev-20261221", createdAtMs: 1 }, capabilities: {} });
  msgEditProtoMod.resetMessageEditProtocolState();
  msgEditProtoMod.setEditingMessage(null);
  try {
    // 1) 问题1 + 边界：receiptStore 同消息多身份去重、命中原生后回写 nativeMatched/turnId，空快照保持桥接，knownTurnIds 与 Codex hasOlder 局部窗口均不堆叠孤立旧提问
    const rs = createReceiptStore();
    rs.getState().recordConfirmedMessage("main", { clientMessageId: "cid-m1", messageId: "q-m1", threadId: "codex-win", status: "confirmed", text: "第一问" });
    rs.getState().recordConfirmedMessage("main", {
      clientMessageId: "steer-rcpt-1",
      messageId: "q-m1",
      threadId: "codex-win",
      status: "confirmed",
      text: "第一问",
    });
    assert.equal(rs.getState().owners.main.confirmedMessages.length, 1, "同一排队消息跨引导回执 ID 不得录入双份 ConfirmedMessageRecord");

    rs.getState().recordConfirmedMessage("main", { clientMessageId: "cid-m2", threadId: "codex-win", status: "confirmed", text: "第二问" });
    const nativeWindow1 = [
      {
        id: "t1",
        status: "completed",
        items: [
          { id: "u1", clientId: "cid-m1", type: "userMessage", text: "第一问" },
          { id: "a1", type: "agentMessage", text: "答1" },
        ],
      },
      {
        id: "t2",
        status: "completed",
        items: [
          { id: "u2", clientId: "cid-m2", type: "userMessage", text: "第二问" },
          { id: "a2", type: "agentMessage", text: "答2" },
        ],
      },
    ];
    rs.getState().reconcileOwnerTurns("main", nativeWindow1, { threadId: "codex-win" });
    assert.equal(
      rs.getState().owners.main.confirmedMessages.every(r => r.nativeMatched === true && Boolean(r.turnId)),
      true,
      "命中原生轮次后必须回写 nativeMatched 与 turnId",
    );

    const emptyGap = rs.getState().reconcileOwnerTurns("main", [], { threadId: "codex-win" });
    assert.equal(emptyGap.turns.length, 2, "空快照历史空档仍须桥接保活已确认消息");

    const partialTail = [
      {
        id: "t19",
        status: "completed",
        items: [
          { id: "u19", type: "userMessage", text: "第19问" },
          { id: "a19", type: "agentMessage", text: "答19" },
        ],
      },
      {
        id: "t20",
        status: "completed",
        items: [
          { id: "u20", type: "userMessage", text: "第20问" },
          { id: "a20", type: "agentMessage", text: "答20" },
        ],
      },
    ];
    const codexAged = rs.getState().reconcileOwnerTurns("main", partialTail, { threadId: "codex-win", hasOlder: true });
    assert.deepEqual(
      codexAged.turns.map(t => t.id),
      ["t19", "t20"],
      "Codex 局部尾窗口（hasOlder=true）不得在顶部堆叠已滑出窗口的旧提问",
    );
    const claudeAged = rs.getState().reconcileOwnerTurns("main", partialTail, { threadId: "codex-win", knownTurnIds: ["t1", "t2", "t19", "t20"] });
    assert.deepEqual(
      claudeAged.turns.map(t => t.id),
      ["t19", "t20"],
      "Claude/AGY 权威 knownTurnIds 局部窗口不得重放窗口外旧提问",
    );

    // 2) 问题2（图1 wsl-cc-us 竞态）+ 连续二次编辑边界：HTTP 200 后紧跟未完成快照重算的旧 /api/read/history 与旧 SSE 不复活 ReA，_nativeUserId 晋升为 clientId 不出双 RCA 气泡
    const wid = "claude-wsl-6m";
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sess = resetSweepSessionStore();
    const sb = sidebarStoreMod.createSidebarStore();
    sess.setState({ selectedThreadId: wid, deviceId: "dev-20261221", authScope: "scope-20261221", transportConnected: true });
    live.getState().ingestThreadMeta(wid, { id: wid, backend: "claude", status: { type: "idle" } });
    const oldReaTurn = {
      id: "u2-rea",
      _nativeUserId: "native-u2-rea",
      status: "completed",
      items: [
        {
          id: "u2-rea",
          clientId: "u2-rea",
          type: "userMessage",
          sentAtMs: 1700000000000,
          content: [{ type: "text", text: "使用ReA cli看看gemini的桥接为什么会这样" }],
        },
        { id: "tool-read", type: "commandExecution", status: "completed", command: "ls" },
      ],
    };
    const oldTailTurn = {
      id: "cid-after-rea",
      _nativeUserId: "native-u3-old",
      status: "completed",
      items: [{ id: "cid-after-rea", clientId: "cid-after-rea", type: "userMessage", content: [{ type: "text", text: "后续被一并回退的消息" }] }],
    };
    receipt.getState().recordConfirmedMessage("main", {
      clientMessageId: "cid-after-rea",
      threadId: wid,
      turnId: "cid-after-rea",
      status: "confirmed",
      text: "后续被一并回退的消息",
    });
    live.getState().ingestTurnsPatch(wid, {
      mode: "replace",
      turns: [{ id: "t1", _nativeUserId: "native-u1", status: "completed", items: [{ id: "t1", type: "userMessage", text: "首问" }] }, oldReaTurn, oldTailTurn],
      order: ["t1", "u2-rea", "cid-after-rea"],
      updatedAt: 10,
    });

    let activeEditCid = "";
    let staleBackendSnapshot = true;
    const ctrl = convCtrlMod.createConversationController({
      paneKind: "main",
      initialThreadId: wid,
      threadLiveStore: live,
      receiptStore: receipt,
      sessionStore: sess,
      sidebarStore: sb,
      transport: {
        randomId: () => `cid-${Math.random().toString(36).slice(2, 9)}`,
        getAuthScope: () => "scope-20261221",
        getAuthEpoch: () => 1,
        getDeviceId: () => "dev-20261221",
        requestJson: async (url, init) => {
          const body = init?.body ?? init ?? {};
          if (url === "/api/action/editMessage") {
            activeEditCid = body.clientUserMessageId;
            return {
              state: "completed",
              result: { ok: true, confirmed: true, threadId: wid, messageId: activeEditCid, clientUserMessageId: activeEditCid, deliveryState: "accepted" },
            };
          }
          if (url === "/api/read/thread") return { thread: { id: wid, backend: "claude", status: { type: "active" } } };
          if (url === "/api/read/history" && staleBackendSnapshot) {
            return {
              ok: true,
              threadId: wid,
              turnIds: ["t1", "u2-rea", "cid-after-rea"],
              data: [
                oldTailTurn,
                oldReaTurn,
                { id: "t1", _nativeUserId: "native-u1", status: "completed", items: [{ id: "t1", type: "userMessage", text: "首问" }] },
              ],
              nextCursor: null,
            };
          }
          return { ok: true, threadId: wid, turnIds: ["t1", activeEditCid], data: [], nextCursor: null };
        },
      },
    });
    const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipt,
      sessionStore: sess,
      sidebarStore: sb,
      streamPacerStore: createStreamPacerExternalStore(),
      transport: { getAuthScope: () => "scope-20261221", getAuthEpoch: () => 1, getDeviceId: () => "dev-20261221" },
    });

    await ctrl.submitMessageEdit({
      threadId: wid,
      turnId: "u2-rea",
      messageId: "u2-rea",
      prompt: "使用RCA cli看看gemini的桥接为什么会这样",
      reloadThread: tid => ctrl.reloadThread(tid),
    });
    const editCidV1 = activeEditCid;
    bridge.receive({
      method: "claude/history/updated",
      params: { threadId: wid, thread: { id: wid, status: { type: "active" } }, turnIds: ["t1", "u2-rea"], turns: [oldReaTurn] },
    });
    const afterStaleRace = live.getState().byThreadId[wid].turns;
    assert.equal(
      afterStaleRace.some(t => t.id === "u2-rea" || t.id === "cid-after-rea"),
      false,
      "编辑后滞后的旧快照重读与晚到 SSE 均不得复活已裁剪的 ReA 或后续旧轮",
    );
    assert.equal(afterStaleRace.length, 2, "仅保留 t1 与 1 条新 RCA 确认气泡");

    // 模拟先到达未映射 native_user UUID 快照，随后晋升为 editCidV1：必须原地替换旧 UUID 轮并核销合成轮，严禁出现双 RCA 气泡
    bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: wid,
        thread: { id: wid, status: { type: "active" } },
        turnIds: ["t1", "native-rca-v1"],
        turns: [
          {
            id: "native-rca-v1",
            _nativeUserId: "native-rca-v1",
            status: "inProgress",
            items: [
              {
                id: "native-rca-v1",
                clientId: "native-rca-v1",
                type: "userMessage",
                content: [{ type: "text", text: "使用RCA cli看看gemini的桥接为什么会这样" }],
              },
            ],
          },
        ],
      },
    });
    bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: wid,
        thread: { id: wid, status: { type: "idle" } },
        turnIds: ["t1", editCidV1],
        sessionPlan: [{ step: "核查桥接", status: "completed" }],
        turns: [
          {
            id: editCidV1,
            _nativeUserId: "native-rca-v1",
            status: "completed",
            items: [
              {
                id: editCidV1,
                clientId: editCidV1,
                type: "userMessage",
                sentAtMs: 1700000010000,
                content: [{ type: "text", text: "使用RCA cli看看gemini的桥接为什么会这样" }],
              },
            ],
          },
        ],
      },
    });
    assert.deepEqual(
      live.getState().byThreadId[wid].turns.map(t => t.id),
      ["t1", editCidV1],
      "_nativeUserId 晋升为 clientId 后必须淘汰旧 UUID 轮与合成确认轮，仅留唯一 RCA 轮",
    );
    assert.equal(live.getState().byThreadId[wid].sessionPlan?.length, 1, "claude/history/updated 须同步写入 sessionPlan");

    // 连续二次编辑同一轮（v1 -> v2）：旧 v1 虽曾记入 appliedMessageEdits，但被二次编辑淘汰后绝不得凭旧修订号复活
    staleBackendSnapshot = false;
    await ctrl.submitMessageEdit({
      threadId: wid,
      turnId: editCidV1,
      messageId: editCidV1,
      prompt: "使用RCA cli v2",
    });
    const editCidV2 = activeEditCid;
    bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: wid,
        thread: { id: wid, status: { type: "active" } },
        turnIds: ["t1", editCidV1],
        turns: [
          {
            id: editCidV1,
            _nativeUserId: "native-rca-v1",
            status: "completed",
            items: [{ id: editCidV1, clientId: editCidV1, type: "userMessage", content: [{ type: "text", text: "使用RCA cli看看gemini的桥接为什么会这样" }] }],
          },
        ],
      },
    });
    assert.equal(
      live.getState().byThreadId[wid].turns.some(t => t.id === editCidV1),
      false,
      "连续二次编辑后上一版 v1 快照不得命中旧 appliedMessageEdits 复活",
    );
    assert.equal(
      live.getState().byThreadId[wid].turns.some(t => t.id === `remote-confirmed-turn:${editCidV2}`),
      true,
    );

    // 3) 问题3：reconcileLiveTailTurns 对锚定在已知轮次之间的虚拟确认轮保持相对位置稳定，不发生首尾乒乓互换
    const { reconcileLiveTailTurns } = await import("../apps/elves-workspace/src/protocol/conversation/windowed-transcript.ts");
    const anchoredMap = new Map([
      ["k1", { id: "k1", items: [] }],
      ["remote-confirmed-turn:mid", { id: "remote-confirmed-turn:mid", remoteConfirmedDisplay: true, items: [] }],
      ["k2", { id: "k2", items: [] }],
      ["live-tail-new", { id: "live-tail-new", status: "inProgress", items: [] }],
    ]);
    reconcileLiveTailTurns(["k1", "k2"], anchoredMap, { enforceContiguousTail: true });
    assert.deepEqual(
      [...anchoredMap.keys()],
      ["k1", "remote-confirmed-turn:mid", "k2", "live-tail-new"],
      "锚定虚拟轮保持在 k1 与 k2 之间不跳往尾部，真实未知新轮保持在末尾",
    );
  } finally {
    msgEditProtoMod.resetMessageEditProtocolState();
    msgEditProtoMod.setEditingMessage(null);
    coreStateMod.setSession(prevSession);
  }
});

test("Milestone-3 会话消息深度边界回归：流式缓释主键帧驱动与清理、回执轮询编辑结案、脱离窗口编辑回归尾部与侧边面板隔离", async () => {
  const pacerProtoMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");

  // (A) 60fps stream-pacer 主面板键 (`${threadId}:${itemId}`) 必须响应 stepStreamPacerForTest 并按 `${threadId}:` 精确隔离清理
  pacerProtoMod.clearStreamPacer();
  const extPacer = createStreamPacerExternalStore();
  const unbindPacer = streamPacerMod.bindProtocolStreamPacer({ store: extPacer });
  try {
    const chunk60 = "流式首段输出后进入工具调用停顿，依靠 rAF 持续排空剩余文本而不卡死在首帧几个字符。".repeat(3);
    const seed1 = pacerProtoMod.syncStreamText("thread-1:item-a", chunk60, { running: true });
    const seed10 = pacerProtoMod.syncStreamText("thread-10:item-b", chunk60, { running: true });
    extPacer.publishDisplayedLength("thread-1:item-a", seed1.text.length, seed1.active);
    extPacer.publishDisplayedLength("thread-10:item-b", seed10.text.length, seed10.active);
    assert.equal(seed1.active, true, "长增量首帧应处于未排空渐进状态");
    assert.ok(seed1.text.length < chunk60.length);

    let tickNotifications = 0;
    const unsubA = extPacer.subscribeItemPacer("thread-1:item-a", () => {
      tickNotifications += 1;
    });
    for (let frame = 0; frame < 80; frame += 1) {
      pacerProtoMod.stepStreamPacerForTest(16);
    }
    unsubA();

    assert.ok(tickNotifications > 0, "rAF 帧推进必须触发主面板键的外部 store 监听通知");
    const snapDrained = extPacer.getDisplayedLengthSnapshot("thread-1:item-a");
    assert.equal(snapDrained.displayedLength, chunk60.length, "rAF 帧推进必须将主面板外部 store 游标推进至全文末尾");
    assert.equal(snapDrained.isStreaming, false);

    streamPacerMod.clearProtocolStreamPacerForThread("thread-1", extPacer);
    assert.equal(extPacer.getTrackedEntryCount(), 1, "清理 thread-1 不得因无冒号前缀误删 thread-10");
    assert.deepEqual(pacerProtoMod.streamPacerRenderState("thread-1:item-a"), { active: false, displayedLength: -1 });
    assert.equal(extPacer.getDisplayedLengthSnapshot("thread-10:item-b").displayedLength, chunk60.length);
  } finally {
    unbindPacer();
    pacerProtoMod.clearStreamPacer();
  }

  // (B) pollPendingReceipt 命中 nativeMatch 且 action === "editMessage" 时：零网络结案编辑并回调 onApplyAcceptedMessageEdit，绝不写入幽灵 confirmedMessages
  {
    const sess = resetSweepSessionStore();
    const live = createThreadLiveStore();
    const receipts = createReceiptStore();
    const tid = "m3-edit-poll-t1";
    sess.setState({ selectedThreadId: tid, deviceId: "dev-m3", authScope: "scope-m3", transportConnected: true });
    live.getState().ingestThreadMeta(tid, { id: tid, backend: "claude", status: { type: "idle" } });
    live.getState().ingestTurnsPatch(tid, {
      mode: "replace",
      turns: [
        {
          id: "turn-edited-1",
          status: "completed",
          items: [{ id: "u-edit-1", clientId: "cid-edit-poll-1", type: "userMessage", content: [{ type: "text", text: "编辑后的新提问" }] }],
        },
      ],
      order: ["turn-edited-1"],
      updatedAt: 100,
    });
    receipts.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-edit-poll-1",
      receiptId: "rid-edit-1",
      action: "editMessage",
      state: "unknown",
      authEpoch: 1,
      threadId: tid,
      draft: { text: "编辑后的新提问" },
      editPayload: { turnId: "turn-old-1", messageId: "msg-old-1" },
    });
    let appliedEditPayload = null;
    const composer = composerCtrlMod.createComposerController({
      sessionStore: sess,
      threadLiveStore: live,
      receiptStore: receipts,
      transport: {
        getDeviceId: () => "dev-m3",
        getAuthScope: () => "scope-m3",
        getAuthEpoch: () => 1,
        requestJson: async () => {
          throw new Error("nativeMatched fast path must remain zero-network");
        },
      },
      onApplyAcceptedMessageEdit: payload => {
        appliedEditPayload = payload;
      },
    });
    const outcome = await composer.pollPendingReceipt(MAIN_RECEIPT_OWNER_KEY, "rid-edit-1", {
      threadId: tid,
      clientUserMessageId: "cid-edit-poll-1",
    });
    assert.equal(outcome.state, "completed");
    assert.equal(outcome.confirmed, true);
    assert.equal(targetPending(receipts, MAIN_RECEIPT_OWNER_KEY, tid), null, "编辑回执结案后 pending 须清空");
    assert.equal(
      receipts.getState().getConfirmedMessagesForThread(MAIN_RECEIPT_OWNER_KEY, tid).length,
      0,
      "editMessage 命中原生轮次结案时严禁误走 confirmDirectOrQueued 产生重复蓝色确认气泡",
    );
    assert.equal(appliedEditPayload?.turnId, "turn-old-1", "必须触发 onApplyAcceptedMessageEdit 关闭行内编辑框并裁剪旧分支");
    assert.equal(appliedEditPayload?.clientUserMessageId, "cid-edit-poll-1");
  }

  // (C) windowMode === "detached" 历史浏览态下接受消息编辑（applyAcceptedMessageEdit）与侧边面板（paneKind: "side"）跨会话隔离
  {
    const sess = resetSweepSessionStore();
    const live = createThreadLiveStore();
    const receipts = createReceiptStore();
    const sb = sidebarStoreMod.createSidebarStore();
    const mainTid = "m3-main-selected";
    const sideTid = "m3-side-detached";
    sess.setState({ selectedThreadId: mainTid, deviceId: "dev-m3", authScope: "scope-m3", transportConnected: true });
    live.getState().ingestThreadMeta(sideTid, { id: sideTid, backend: "claude", status: { type: "idle" } });
    live.getState().ingestTurnsPatch(sideTid, {
      mode: "replace",
      turns: [
        { id: "s-t1", turnSeq: 1, status: "completed", items: [{ id: "su-1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
        { id: "s-t2", turnSeq: 2, status: "completed", items: [{ id: "su-2", type: "userMessage", content: [{ type: "text", text: "待编辑第二轮" }] }] },
        { id: "s-t3", turnSeq: 3, status: "completed", items: [{ id: "su-3", type: "userMessage", content: [{ type: "text", text: "旧第三轮" }] }] },
      ],
      order: ["s-t1", "s-t2", "s-t3"],
      updatedAt: 100,
    });
    const sideCtrl = convCtrlMod.createConversationController({
      paneKind: "side",
      initialThreadId: sideTid,
      sessionStore: sess,
      threadLiveStore: live,
      receiptStore: receipts,
      sidebarStore: sb,
      transport: {
        getDeviceId: () => "dev-m3",
        getAuthScope: () => "scope-m3",
        getAuthEpoch: () => 1,
        requestJson: async () => ({ thread: { id: sideTid, turns: [] } }),
      },
    });
    live.getState().setWindowMode(sideTid, { windowMode: "detached", anchorTurnId: "s-t2", anchorTurnSeq: 2, hasOlder: true, hasNewer: true });
    assert.equal(live.getState().byThreadId[sideTid].windowMode, "detached");

    const applied = sideCtrl.applyAcceptedMessageEdit({
      threadId: sideTid,
      turnId: "s-t2",
      messageId: "su-2",
      prompt: "侧边脱离窗口编辑后新提问",
      clientUserMessageId: "side-edit-cid-1",
    });
    assert.equal(applied?.applied, true, "侧边控制器在主面板选中其他会话时仍须按自身 paneIdentity 正常应用编辑裁剪");
    assert.equal(live.getState().byThreadId[sideTid].windowMode, "live_tail", "历史脱离窗口内完成消息编辑分叉后必须自动切回 live_tail 以接收后续实时流");
    assert.equal(live.getState().byThreadId[sideTid].hasNewer, false, "旧未来分支已被裁剪，hasNewer 必须清零");

    const sideBridge = eventsBridgeMod.createWorkspaceEventsBridge({
      threadLiveStore: live,
      receiptStore: receipts,
      sessionStore: sess,
      sidebarStore: sb,
      streamPacerStore: createStreamPacerExternalStore(),
      conversationController: sideCtrl,
      transport: { getDeviceId: () => "dev-m3", getAuthScope: () => "scope-m3", getAuthEpoch: () => 1 },
    });
    sideBridge.receive({
      method: "item/agentMessage/delta",
      params: { threadId: sideTid, turnId: "s-t2-new", itemId: "sa-2", delta: "侧边新流式回复" },
    });
    assert.equal(
      live.getState().byThreadId[sideTid].turns.some(t => t.id === "s-t2-new"),
      true,
      "切回 live_tail 后实时流增量必须立即写入侧边会话而非被 isDetached 静默丢弃",
    );
  }
});

test("OPT-036：thread/status/changed 实时同步 backgroundTaskItems 至 threadLiveStore 与侧栏，归零 [] 清空过期摘要", async () => {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  const prevSnap = useSessionStore.getState();
  try {
    const tid = "agy-live-bg-1";
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    const sb = createSidebarStore();
    useSessionStore.getState().syncFromCoreState({
      selectedThreadId: tid,
      sidebar: {
        threads: [{ id: tid, backend: "antigravity", status: { type: "active" }, backgroundTaskItems: [], backgroundTasks: "1 shell" }],
        pinned: [],
        projects: [],
      },
    });
    live.getState().ingestThreadMeta(tid, { id: tid, backend: "antigravity", backgroundTaskItems: [], backgroundTasks: "1 shell" });

    const bridge = createWorkspaceEventsBridge({
      sessionStore: useSessionStore,
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      getSelectedThreadId: () => tid,
    });

    const runningItem = { id: "task-39", kind: "shell", status: "running", name: "git diff", canStop: false, outputKind: "live" };
    bridge.receive({
      method: "thread/status/changed",
      params: { threadId: tid, status: { type: "active" }, backgroundTaskItems: [runningItem] },
    });
    assert.deepEqual(live.getState().byThreadId[tid].thread.backgroundTaskItems, [runningItem]);
    assert.deepEqual(useSessionStore.getState().sidebar.threads.find(item => item.id === tid)?.backgroundTaskItems, [runningItem]);

    bridge.receive({
      method: "thread/status/changed",
      params: { threadId: tid, status: { type: "idle" }, backgroundTaskItems: [] },
    });
    assert.deepEqual(live.getState().byThreadId[tid].thread.backgroundTaskItems, []);
    assert.equal(live.getState().byThreadId[tid].thread.backgroundTasks, null, "空明细 [] 须清空 threadLiveStore 旧摘要");
    const rowAfter = useSessionStore.getState().sidebar.threads.find(item => item.id === tid);
    assert.deepEqual(rowAfter?.backgroundTaskItems, []);
    assert.equal(rowAfter?.backgroundTasks, undefined, "空明细 [] 须清空侧栏旧摘要");
  } finally {
    useSessionStore.getState().syncFromCoreState({ selectedThreadId: prevSnap.selectedThreadId, sidebar: prevSnap.sidebar });
  }
});

test("回归：主/侧边编辑区有草稿时点击消息队列引导或暂停，实时流推送排队/原生消息不得误结案、清空草稿或删除磁盘草稿", async () => {
  const { createApprovalController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { sideReceiptOwnerKey } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  for (const mode of ["main", "side"]) {
    const tid = mode === "main" ? "codex-steer-draft-main" : "codex-steer-draft-side";
    const ownerKey = mode === "main" ? "main" : sideReceiptOwnerKey(tid);
    let resolveSteer;
    let resolvePause;
    const fx = createPendingSend02Fixture(async (path, body) => {
      if (path === "/api/action/steerQueued") {
        return new Promise(resolve => {
          resolveSteer = () =>
            resolve({
              state: "completed",
              result: { ok: true, threadId: tid, messageId: body.messageId, queuedMessages: [], turnId: "t-steer-1" },
            });
        });
      }
      if (path === "/api/action/pauseQueued") {
        return new Promise(resolve => {
          resolvePause = () =>
            resolve({
              state: "completed",
              result: {
                ok: true,
                threadId: tid,
                messageId: body.messageId,
                queuedMessages: [{ id: "q-pause-1", clientUserMessageId: "cm-pause-1", text: "待暂停", status: "paused", paused: true, manualPaused: true }],
              },
            });
        });
      }
      return { ok: true };
    });

    const cleared = [];
    const unsub = fx.composer.subscribeSubmittedDraftClear(params => cleared.push(params));
    const approval = createApprovalController({
      transport: {
        requestJson: async (path, opts) => fx.transport.requestJson(path, opts?.body ?? {}),
        getAuthScope: () => "scope-ps02",
        getAuthEpoch: () => fx.receipt.getState().authEpoch,
        randomId: () => `ap-steer-${Math.random().toString(16).slice(2)}`,
        isReadOnly: () => false,
      },
      receiptStore: fx.receipt,
      threadLiveStore: fx.live,
      sessionStore: fx.sessionStore,
      queueHooks: {
        getDeviceId: () => "dev-steer",
        getRecoveryScope: () => "scope-ps02",
        getSelectedThreadId: () => tid,
        onReloadThread: async () => {},
      },
    });
    const bridge = createWorkspaceEventsBridge({
      sessionStore: fx.sessionStore,
      sidebarStore: fx.sb,
      threadLiveStore: fx.live,
      receiptStore: fx.receipt,
      getSelectedThreadId: () => (mode === "main" ? tid : "other-main-thread"),
      onPendingMatchedByStream: info => fx.composer.handleStreamMatchedPending(info),
    });

    try {
      fx.sessionStore.getState().syncFromCoreState({
        selectedThreadId: mode === "main" ? tid : "other-main-thread",
        connected: true,
        deviceId: "dev-steer",
      });
      fx.live.getState().putLiveSnapshot(tid, {
        thread: { id: tid, backend: "codex", status: { type: "active" }, capabilities: { remoteQueue: true, queueSendNow: true } },
        turns: [{ id: "t-steer-1", status: "inProgress", items: [] }],
      });
      fx.live.getState().ingestQueueSnapshot(tid, {
        queuedMessages: [{ id: "q-steer-1", clientUserMessageId: "cm-steer-1", text: "队列待引导", status: "queued" }],
        authoritative: true,
      });
      await fx.composer.saveDraft(tid, { text: "编辑区未发送草稿", fileMentions: [], skills: [], inlineQuotes: [], quotes: [], attachments: [] });

      // 1) 发起 steerQueued 后，在途收到包含同 clientUserMessageId 的队列事件与原生 userMessage 事件
      const steerPromise = approval.steerQueuedMessage(ownerKey, tid, "q-steer-1");
      await Promise.resolve();
      const steerPending = targetPending(fx.receipt, ownerKey, tid);
      assert.equal(steerPending?.action, "steerQueued");
      assert.equal(steerPending?.clientMessageId, "cm-steer-1");

      bridge.receive({
        method: "thread/queue/changed",
        params: {
          threadId: tid,
          queuedMessages: [{ id: "q-steer-1", clientUserMessageId: "cm-steer-1", text: "队列待引导", status: "steering" }],
        },
      });
      assert.equal(cleared.length, 0, `${mode}：steerQueued 收到 thread/queue/changed 不得触发清草稿`);
      assert.equal(targetPending(fx.receipt, ownerKey, tid)?.action, "steerQueued", `${mode}：thread/queue/changed 不得误清 steerQueued pending`);

      bridge.receive({
        method: "item/started",
        params: {
          threadId: tid,
          turnId: "t-steer-1",
          item: { id: "u-steered-1", type: "userMessage", clientId: "cm-steer-1", text: "队列待引导" },
        },
      });
      assert.equal(cleared.length, 0, `${mode}：steerQueued 收到 item/started 不得触发清草稿`);
      assert.equal(targetPending(fx.receipt, ownerKey, tid)?.action, "steerQueued", `${mode}：item/started 不得误清 steerQueued pending`);

      bridge.receive({
        method: "turn/started",
        params: {
          threadId: tid,
          turn: { id: "t-steer-1", status: "inProgress", items: [{ id: "u-steered-1", type: "userMessage", clientId: "cm-steer-1", text: "队列待引导" }] },
        },
      });
      assert.equal(cleared.length, 0, `${mode}：steerQueued 收到 turn/started 不得触发清草稿`);

      bridge.receive({
        method: "claude/history/updated",
        params: {
          threadId: tid,
          turns: [{ id: "t-steer-1", status: "inProgress", items: [{ id: "u-steered-1", type: "userMessage", clientId: "cm-steer-1", text: "队列待引导" }] }],
        },
      });
      assert.equal(cleared.length, 0, `${mode}：steerQueued 收到 claude/history/updated 不得触发清草稿`);

      // 直接调用 handleStreamMatchedPending 也必须拒绝非 send/editMessage 动作
      const directMatched = fx.composer.handleStreamMatchedPending({
        ownerKey,
        threadId: tid,
        pending: steerPending,
        isQueued: false,
        messageId: "u-steered-1",
      });

      assert.equal(directMatched, false, `${mode}：steerQueued 不得被 handleStreamMatchedPending 误结案`);
      assert.equal(cleared.length, 0, `${mode}：steerQueued 在途收到实时流事件不得触发清草稿`);
      assert.equal(targetPending(fx.receipt, ownerKey, tid)?.action, "steerQueued", `${mode}：steerQueued pending 须保留等待自身回执结案`);
      assert.equal((await fx.composer.loadDraft(tid))?.text, "编辑区未发送草稿", `${mode}：磁盘草稿不得被 steerQueued 实时流误删`);

      resolveSteer();
      const steerOutcome = await steerPromise;
      assert.equal(steerOutcome.status, "completed");
      assert.equal(cleared.length, 0, `${mode}：steerQueued 回执 completed 后不得触发清草稿`);
      assert.equal((await fx.composer.loadDraft(tid))?.text, "编辑区未发送草稿", `${mode}：steerQueued 回执 completed 后磁盘草稿仍须保留`);

      // 2) pauseQueued 同理：队列事件命中 receiptId / clientMessageId 时不得误结案或清稿
      fx.live.getState().ingestQueueSnapshot(tid, {
        queuedMessages: [{ id: "q-pause-1", clientUserMessageId: "cm-pause-1", text: "待暂停", status: "queued" }],
        authoritative: true,
      });
      const pausePromise = approval.pauseQueuedMessage(ownerKey, tid, "q-pause-1");
      await Promise.resolve();
      const pausePending = targetPending(fx.receipt, ownerKey, tid);
      assert.equal(pausePending?.action, "pauseQueued");
      bridge.receive({
        method: "thread/queue/changed",
        params: {
          threadId: tid,
          queuedMessages: [{ id: "q-pause-1", clientUserMessageId: pausePending.clientMessageId, text: "待暂停", status: "queued" }],
        },
      });
      assert.equal(cleared.length, 0, `${mode}：pauseQueued 在途不得误清草稿`);
      assert.equal(targetPending(fx.receipt, ownerKey, tid)?.action, "pauseQueued");
      resolvePause();
      await pausePromise;
      assert.equal((await fx.composer.loadDraft(tid))?.text, "编辑区未发送草稿", `${mode}：pauseQueued 完成后磁盘草稿仍须保留`);
    } finally {
      unsub();
      fx.composer.dispose();
    }
  }
});

test("发送前防抖旧草稿在切走会话后仍须清理，且不得误删发送后新编辑、他页草稿或受旧异步写入回填", async () => {
  const { composerCtrlMod, composerModelMod, emptyDraft } = await loadSweepComposerModules();
  const makeComposerFixture = ({ callImpl, backing, now }) => {
    const sessionStore = resetSweepSessionStore();
    sessionStore.setState({ selectedThreadId: "t-a", connected: true, readOnly: false, deviceId: "dev-draft-fix" });
    const live = createThreadLiveStore();
    const receipt = createReceiptStore();
    live.getState().putLiveSnapshot("t-a", { thread: { id: "t-a", backend: "antigravity", status: { type: "idle" } }, turns: [] });
    live.getState().putLiveSnapshot("t-b", { thread: { id: "t-b", backend: "antigravity", status: { type: "idle" } }, turns: [] });
    const composer = composerCtrlMod.createComposerController({
      transport: {
        requestJson: callImpl,
        getAuthScope: () => "scope-draft-fix",
        getAuthEpoch: () => receipt.getState().authEpoch,
        randomId: (() => {
          let seq = 0;
          return () => `df-${++seq}`;
        })(),
        isReadOnly: () => false,
        ...(now ? { now } : {}),
      },
      sessionStore,
      threadLiveStore: live,
      receiptStore: receipt,
      draftBacking: backing,
      recoveryStore: null,
    });
    return { sessionStore, live, receipt, composer };
  };
  const makeDeferredSendFixture = ({ now } = {}) => {
    const disk = new Map();
    let resolveSend;
    const sendStarted = Promise.withResolvers();
    const fx = makeComposerFixture({
      now,
      backing: {
        get: k => disk.get(k) ?? null,
        peekSync: k => ({ hit: true, value: disk.get(k) ?? null }),
        set: (k, v) => disk.set(k, v),
        remove: k => disk.delete(k),
      },
      callImpl: async reqPath => {
        if (reqPath === "/api/action/send") {
          return await new Promise(resolve => {
            resolveSend = resolve;
            sendStarted.resolve();
          });
        }
        return { state: "completed", result: { ok: true } };
      },
    });
    return {
      disk,
      fx,
      resolve: payload => resolveSend(payload),
      hasResolve: () => typeof resolveSend === "function",
      waitForSendStarted: () => sendStarted.promise,
    };
  };

  // 1) 截图精确场景：自动保存旧快照（少最后一个“等”）-> 300ms 内补齐并点击发送 -> 立即切去 t-b -> 回包完成 -> t-a 磁盘与缓存均已清空
  {
    const { fx, resolve, hasResolve, waitForSendStarted } = makeDeferredSendFixture();
    try {
      await fx.composer.saveDraft("t-a", { ...emptyDraft, text: "n1在扩展几个以为调整去入场的时间等" });
      const sendP = fx.composer.submitMessage({
        ownerKey: "main",
        creating: false,
        threadId: "t-a",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "n1在扩展几个以为调整去入场的时间等等" },
      });
      await waitForSendStarted();
      fx.sessionStore.getState().syncFromCoreState({ selectedThreadId: "t-b", connected: true, deviceId: "dev-draft-fix" });
      assert.equal(hasResolve(), true, "发送请求应已发出");
      resolve({ state: "completed", result: { ok: true, threadId: "t-a", turnId: "turn-1", deliveryState: "accepted" } });
      const outcome = await sendP;
      assert.equal(outcome.status, "completed");
      assert.equal(fx.composer.peekDraftSync("t-a").record, null, "切回前内存缓存须已清空旧防抖草稿");
      assert.equal(await fx.composer.loadDraft("t-a"), null, "切回 t-a 时磁盘旧防抖草稿须已被删除");
    } finally {
      fx.composer.dispose();
    }
  }

  // 2) 同标签发送后新编辑须保留
  {
    const { fx, resolve, waitForSendStarted } = makeDeferredSendFixture();
    try {
      await fx.composer.saveDraft("t-a", { ...emptyDraft, text: "旧快照" });
      const sendP = fx.composer.submitMessage({
        ownerKey: "main",
        creating: false,
        threadId: "t-a",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "旧快照补全" },
      });
      await waitForSendStarted();
      await fx.composer.saveDraft("t-a", { ...emptyDraft, text: "发送后新输入草稿" });
      resolve({ state: "completed", result: { ok: true, threadId: "t-a", turnId: "turn-2", deliveryState: "accepted" } });
      await sendP;
      assert.equal((await fx.composer.loadDraft("t-a"))?.text, "发送后新输入草稿", "发送后本页新编辑的草稿不得被误删");
    } finally {
      fx.composer.dispose();
    }
  }

  // 3) 他页写入的新草稿（含发送开始前已落盘的他页稿）须保留
  {
    const origDateNow = Date.now;
    let fakeNow = 1_765_000_000_000;
    Date.now = () => fakeNow;
    const { disk, fx, resolve, waitForSendStarted } = makeDeferredSendFixture({ now: () => fakeNow });
    try {
      await fx.composer.saveDraft("t-a", { ...emptyDraft, text: "本页旧快照" });
      fakeNow += 50;
      const otherTabRecord = {
        ...emptyDraft,
        text: "另一标签页的新草稿",
        key: "t-a",
        scope: "scope-draft-fix",
        updatedAtMs: fakeNow,
      };
      disk.set("elves:drafts:v2:draft:scope-draft-fix:t-a", JSON.stringify(otherTabRecord));
      const sendP = fx.composer.submitMessage({
        ownerKey: "main",
        creating: false,
        threadId: "t-a",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "本页发送文本" },
      });
      await waitForSendStarted();
      resolve({ state: "completed", result: { ok: true, threadId: "t-a", turnId: "turn-3", deliveryState: "accepted" } });
      await sendP;
      assert.equal((await fx.composer.loadDraft("t-a"))?.text, "另一标签页的新草稿", "他页已写入的草稿绝不得被本页发送回执误删");
    } finally {
      Date.now = origDateNow;
      fx.composer.dispose();
    }
  }

  // 4) 慢回执 202 pending（send 与 create）：切走再切回时旧防抖草稿仍可识别清理；$new 已改写时保留
  {
    const disk = new Map();
    let pollResp = { state: "completed", result: { ok: true, threadId: "t-a", turnId: "turn-slow", deliveryState: "accepted" } };
    const fx = makeComposerFixture({
      backing: {
        get: k => disk.get(k) ?? null,
        peekSync: k => ({ hit: true, value: disk.get(k) ?? null }),
        set: (k, v) => disk.set(k, v),
        remove: k => disk.delete(k),
      },
      callImpl: async reqPath => {
        if (reqPath === "/api/action/send" || reqPath === "/api/action/create") return { state: "pending", result: { ok: true } };
        if (reqPath.startsWith("/api/receipts/")) return pollResp;
        return { state: "completed", result: { ok: true } };
      },
    });
    const clearedEvents = [];
    const unsub = fx.composer.subscribeSubmittedDraftClear(evt => clearedEvents.push(evt));
    try {
      await fx.composer.saveDraft("t-a", { ...emptyDraft, text: "慢回执旧快照等" });
      const pendingSend = await fx.composer.submitMessage({
        ownerKey: "main",
        creating: false,
        threadId: "t-a",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "慢回执旧快照等等" },
      });
      assert.equal(pendingSend.status, "pending");
      await fx.composer.pollPendingReceipt("main", pendingSend.receiptId, { threadId: "t-a" });
      assert.equal(clearedEvents.at(-1)?.stalePreSendDraft?.text, "慢回执旧快照等", "202 慢回执结案须附带未触碰的发送前旧快照供编辑框清理");
      assert.equal(await fx.composer.loadDraft("t-a"), null);

      await fx.composer.saveDraft(null, { ...emptyDraft, text: "新建慢回执旧快照等" });
      const pendingCreate = await fx.composer.submitMessage({
        ownerKey: "main",
        creating: true,
        threadId: null,
        projectId: "proj-1",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "新建慢回执旧快照等等" },
      });
      assert.equal(pendingCreate.status, "pending");
      pollResp = { state: "completed", result: { ok: true, threadId: "t-new-1", turnId: "turn-new-1", deliveryState: "accepted" } };
      await fx.composer.pollPendingReceipt("main", pendingCreate.receiptId, {});
      assert.equal(await fx.composer.loadDraft(null), null, "新建慢回执结案须清理未改动的 $new 发送前旧快照");
    } finally {
      unsub();
      fx.composer.dispose();
    }
  }

  // 5) 异步 draftBacking：旧 saveDraft 晚于 deleteDraft 完成时不得复活内存缓存
  {
    const disk = new Map();
    let releaseSlowSet;
    const adapter = composerModelMod.createDraftPersistenceAdapter(
      {
        get: async k => disk.get(k) ?? null,
        set: (k, v) =>
          new Promise(resolve => {
            releaseSlowSet = () => {
              disk.set(k, v);
              resolve();
            };
          }),
        remove: async k => {
          disk.delete(k);
        },
      },
      "elves:drafts:async-race",
    );
    const slowSave = adapter.saveDraft("s1", "t-async", { ...emptyDraft, text: "旧异步稿" });
    await Promise.resolve();
    const baseline = adapter.captureDraftBaseline("s1", "t-async");
    assert.equal(baseline.hasSnapshot, true, "在途保存也须纳入发送前基线");
    assert.equal(baseline.storedRecord?.text, "旧异步稿");
    await adapter.deleteDraft("s1", "t-async");
    releaseSlowSet();
    await slowSave;
    assert.equal(adapter.peekDraftSync("s1", "t-async").record, null, "旧异步 saveDraft 晚到不得覆盖 deleteDraft 后的空缓存");
  }
});

test("草稿自动保存防抖支持 maxWait、IME 组词挂起、失焦/发送强冲刷及跨刷新基线与外部同步采样", async () => {
  const { composerCtrlMod, composerModelMod, emptyDraft } = await loadSweepComposerModules();

  // 1) createDebouncedDraftSaver：300ms 防抖、1000ms maxWait、IME 组词挂起与强制 flush
  {
    let nowMs = 0;
    let nextTimerId = 1;
    const timers = new Map();
    const advanceTo = targetMs => {
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.due <= targetMs && (!earliest || entry.due < earliest.due)) {
            earliest = { id, ...entry };
          }
        }
        if (!earliest) break;
        nowMs = earliest.due;
        timers.delete(earliest.id);
        earliest.cb();
      }
      nowMs = targetMs;
    };
    let dirty = false;
    let flushes = 0;
    const saver = composerModelMod.createDebouncedDraftSaver({
      isDirty: () => dirty,
      onFlush: () => {
        if (!dirty) return;
        dirty = false;
        flushes += 1;
      },
      setTimer: (cb, ms) => {
        const id = nextTimerId++;
        timers.set(id, { due: nowMs + ms, cb });
        return id;
      },
      clearTimer: id => {
        timers.delete(id);
      },
    });

    // 连续高速输入（每 200ms 一次），300ms 防抖不断重置，但 1000ms maxWait 仍须强制落盘
    dirty = true;
    saver.schedule();
    advanceTo(200);
    saver.schedule();
    advanceTo(400);
    saver.schedule();
    advanceTo(600);
    saver.schedule();
    advanceTo(800);
    saver.schedule();
    assert.equal(flushes, 0, "1000ms 内连续敲字尚未触发 maxWait");
    advanceTo(1000);
    assert.equal(flushes, 1, "持续高速输入达到 1000ms maxWait 时须强制落盘");

    // IME 组词期间即使停顿超过 300ms / 1000ms 也不得自动落盘中间态拼音
    dirty = true;
    saver.setComposing(true);
    saver.schedule();
    advanceTo(2500);
    assert.equal(flushes, 1, "IME 组词中不得把半截拼音写入草稿存储");
    saver.setComposing(false);
    advanceTo(2799);
    assert.equal(flushes, 1, "上屏后未满 300ms 仍等待防抖");
    advanceTo(2800);
    assert.equal(flushes, 2, "上屏后 300ms 须正常保存终稿");

    // 失焦/发送强冲刷：即使仍处于组词标记下也能立刻落盘并重置组词态
    dirty = true;
    saver.setComposing(true);
    saver.schedule();
    saver.flush({ resetComposing: true });
    assert.equal(flushes, 3, "flush 须立刻保存脏草稿");
    assert.equal(saver.isComposing(), false, "resetComposing 须复位组词态");
  }

  // 2) captureDraftBaseline 在缓存未命中时通过 peekSync 同步采样外部/他页旧草稿，且不破坏 LP-0141 空稿保护
  {
    const disk = new Map();
    const storageKey = "elves:drafts:ext-test:draft:s1:t-ext";
    disk.set(
      storageKey,
      JSON.stringify({
        ...emptyDraft,
        key: "t-ext",
        scope: "s1",
        text: "他页旧拼音 wo",
        updatedAtMs: 123456,
      }),
    );
    const adapter = composerModelMod.createDraftPersistenceAdapter(
      {
        get: k => disk.get(k) ?? null,
        peekSync: k => ({ hit: true, value: disk.get(k) ?? null }),
        set: (k, v) => {
          disk.set(k, v);
        },
        remove: k => {
          disk.delete(k);
        },
      },
      "elves:drafts:ext-test",
    );
    const baseline = adapter.captureDraftBaseline("s1", "t-ext");
    assert.equal(baseline.hasSnapshot, true, "未在本页加载过的外部旧草稿须经 peekSync 纳入发送前基线");
    assert.equal(baseline.storedUpdatedAtMs, 123456);
    assert.equal(baseline.storedRecord?.text, "他页旧拼音 wo");
    const stored = await adapter.loadDraft("s1", "t-ext");
    assert.equal(adapter.matchesUntouchedDraftBaseline("s1", "t-ext", stored, baseline), true);
    assert.equal(
      adapter.matchesUntouchedDraftBaseline("s1", "t-ext", { ...stored, updatedAtMs: 123457 }, baseline),
      false,
      "外部更新 updatedAtMs 后不得误判为未改动旧快照",
    );

    const disk2 = new Map();
    disk2.set(storageKey, JSON.stringify({ ...emptyDraft, key: "t-ext", scope: "s1", text: "他页新稿", updatedAtMs: 222222 }));
    const adapter2 = composerModelMod.createDraftPersistenceAdapter(
      {
        get: k => disk2.get(k) ?? null,
        peekSync: k => ({ hit: true, value: disk2.get(k) ?? null }),
        set: (k, v) => {
          disk2.set(k, v);
        },
        remove: k => {
          disk2.delete(k);
        },
      },
      "elves:drafts:ext-test",
    );
    assert.equal(adapter2.captureDraftBaseline("s1", "t-ext").hasSnapshot, true);
    await adapter2.saveDraft("s1", "t-ext", { ...emptyDraft, text: "" });
    assert.ok(disk2.has(storageKey), "captureDraftBaseline 不得污染缓存从而绕过 LP-0141 空稿不删他页新稿保护");
  }

  // 3) 202 pending 期间刷新页面：紧凑 preSendDraftBaseline 随 receiptStore 持久化并在重载后结案清理旧快照、保留新编辑
  {
    const runReloadScenario = async ({ editAfterReload }) => {
      const disk = new Map();
      const lsMap = new Map();
      const mockStorage = {
        getItem: k => lsMap.get(k) ?? null,
        setItem: (k, v) => {
          lsMap.set(k, String(v));
        },
        removeItem: k => {
          lsMap.delete(k);
        },
        key: i => [...lsMap.keys()][i] ?? null,
        get length() {
          return lsMap.size;
        },
      };
      const backing = {
        get: k => disk.get(k) ?? null,
        peekSync: k => ({ hit: true, value: disk.get(k) ?? null }),
        set: (k, v) => {
          disk.set(k, v);
        },
        remove: k => {
          disk.delete(k);
        },
      };
      const makeCtrl = (receipt, sessionStore, live) =>
        composerCtrlMod.createComposerController({
          transport: {
            requestJson: async reqPath => {
              if (reqPath === "/api/action/create") return { state: "pending", result: { ok: true } };
              if (reqPath.startsWith("/api/receipts/")) {
                return { state: "completed", result: { ok: true, threadId: "t-reload-new", turnId: "turn-r1", deliveryState: "accepted" } };
              }
              return { state: "completed", result: { ok: true } };
            },
            getAuthScope: () => "scope-reload",
            getAuthEpoch: () => receipt.getState().authEpoch,
            randomId: (() => {
              let seq = 0;
              return () => `rl-${++seq}`;
            })(),
            isReadOnly: () => false,
          },
          sessionStore,
          threadLiveStore: live,
          receiptStore: receipt,
          draftBacking: backing,
        });

      const session1 = resetSweepSessionStore();
      session1.setState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-reload" });
      const live1 = createThreadLiveStore();
      const receipt1 = createReceiptStore({ storage: mockStorage, scope: "scope-reload" });
      const ctrl1 = makeCtrl(receipt1, session1, live1);
      await ctrl1.saveDraft(null, { ...emptyDraft, text: "跨刷新旧拼音 wo" });
      const pending = await ctrl1.submitMessage({
        ownerKey: "main",
        creating: true,
        threadId: null,
        projectId: "proj-r",
        backend: "antigravity",
        instanceId: "antigravity:local",
        draft: { ...emptyDraft, text: "跨刷新旧拼音 我需要去处理" },
      });
      assert.equal(pending.status, "pending");
      const rawPending = lsMap.get("elves:pending-receipts:v1:scope-reload");
      assert.ok(rawPending, "pending 回执须已持久化");
      const parsedPending = JSON.parse(rawPending);
      const createBucketKey = `main::${buildReceiptTargetKey({ creating: true, backend: "antigravity", instanceId: "antigravity:local", projectId: "proj-r" })}`;
      const savedMeta = parsedPending[createBucketKey]?.preSendDraftBaseline;
      assert.equal(savedMeta?.hasSnapshot, true, "pending 回执须携带紧凑 preSendDraftBaseline 元数据");
      assert.equal("storedRecord" in savedMeta, false, "持久化基线不得夹带 storedRecord 大对象");
      ctrl1.dispose();

      // 模拟整页刷新：全新 Store + 全新 Controller（内存 Map 为空）
      const session2 = resetSweepSessionStore();
      session2.setState({ selectedThreadId: null, connected: true, readOnly: false, deviceId: "dev-reload" });
      const live2 = createThreadLiveStore();
      const receipt2 = createReceiptStore({ storage: mockStorage, scope: "scope-reload" });
      assert.equal(receipt2.getState().hydratePersistedPending("scope-reload"), 1);
      const ctrl2 = makeCtrl(receipt2, session2, live2);
      if (editAfterReload) {
        await ctrl2.saveDraft(null, { ...emptyDraft, text: "刷新后新编辑内容" });
      }
      await ctrl2.pollPendingReceipt("main", pending.receiptId, {});
      const afterDraft = await ctrl2.loadDraft(null);
      ctrl2.dispose();
      return afterDraft;
    };

    assert.equal(await runReloadScenario({ editAfterReload: false }), null, "202 pending 期间刷新页面且未改动草稿，结案后须清理旧快照");
    assert.equal((await runReloadScenario({ editAfterReload: true }))?.text, "刷新后新编辑内容", "202 pending 期间刷新页面并编辑新草稿，结案后须保留新草稿");
  }
});

test("在途 5s 旁路快探（下行黑洞早结案 / 双次快速 404 半开死连接快切）与 abandonReceipt 墓碑封口自动解锁", async () => {
  const prevSession = coreStateMod.session;
  try {
    coreStateMod.setSession({
      device: { id: "dev-tombstone" },
      capabilities: { receiptAbandonment: true, queueSendRecovery: true },
    });

    // 场景 A：原 POST /api/action/send 掉入半开死连接黑洞不返回，5s 与 6.5s 两次旁路 GET /api/receipts/:id 均低延迟返回 404
    // -> 自动快切中止死连接 -> POST /api/action/abandonReceipt 原子写入墓碑 -> 自动解锁 pending 并保留原输入框草稿（零重发）。
    const apiLog = [];
    const claudeTid = "claude-e1854781-2042-4b0a-bb1f-748b2b01344d";
    const fxA = createPendingSend02Fixture(
      async (reqPath, body, opts) => {
        apiLog.push({ reqPath, body });
        if (reqPath === "/api/action/send") {
          return await new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason || new DOMException("Aborted", "AbortError")), { once: true });
          });
        }
        if (reqPath.startsWith("/api/receipts/")) {
          throw Object.assign(new Error("未找到此请求回执"), { code: 404 });
        }
        if (reqPath === "/api/read/sendState") {
          return { threadId: claudeTid, clientUserMessageId: body?.clientUserMessageId, deliveryState: "unknown", confirmed: false };
        }
        if (reqPath === "/api/action/abandonReceipt") {
          return {
            requestId: opts?.idempotencyKey || "ab-1",
            state: "completed",
            result: {
              ok: true,
              abandoned: true,
              targetReceipt: {
                requestId: body?.targetRequestId,
                state: "failed",
                result: {
                  ok: false,
                  notSent: true,
                  code: "not-delivered",
                  abandonedBeforeAdmission: true,
                  message: "消息没有送达，内容已保留，可以恢复后重新发送。",
                },
              },
            },
          };
        }
        return {};
      },
      { now: () => 1_700_001_000_000 },
    );
    fxA.sessionStore.setState({ selectedThreadId: claudeTid, connected: true, readOnly: false, deviceId: "dev-tombstone" });
    fxA.composer.setRuntimeHooks({ onAutoRestoreDraft: async () => true });

    const submitTask = fxA.composer.submitMessage({
      ownerKey: "main",
      creating: false,
      threadId: claudeTid,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      capabilities: { receiptAbandonment: true, queueSendRecovery: true },
      draft: {
        text: "提交相关代码推送",
        fileMentions: [],
        skills: [],
        inlineQuotes: [],
        quotes: [],
        attachments: [],
        goalMode: false,
        scheduledAtMs: null,
      },
    });

    const firstProbe = await fxA.waitForTimer(t => !t.cleared && t.ms === 5_000);
    assert.ok(firstProbe, "小载荷发送须挂载 5 秒旁路回执快探");
    firstProbe.cb();

    const secondProbe = await fxA.waitForTimer(t => t !== firstProbe && !t.cleared && t.ms >= 1_500 && t.ms <= 3_000);
    assert.ok(secondProbe, "首次快速 404 后须挂载二次确认探测");
    secondProbe.cb();

    const outcomeA = await submitTask;
    assert.equal(
      outcomeA.status,
      "failed",
      `双次快速 404 经墓碑封口后应自动结案为未送达 failed (apiLog=${JSON.stringify(apiLog)}, notices=${JSON.stringify(fxA.notices)})`,
    );
    assert.equal(targetPending(fxA.receipt, "main", claudeTid), null, "必须自动清除 pending 锁定，不滞留未知黄条");
    assert.equal((await fxA.composer.loadDraft(claudeTid))?.text, "提交相关代码推送", "原输入草稿必须无损保留");
    assert.equal(apiLog.filter(entry => entry.reqPath === "/api/action/send").length, 1, "严禁自动重发第二次 /api/action/send");
    assert.equal(apiLog.filter(entry => entry.reqPath === "/api/action/abandonReceipt").length, 1, "必须调用一次 /api/action/abandonReceipt 原子封口");
    assert.ok(fxA.notices.some(n => n.isErr && /消息没有送达/.test(n.msg)));
    fxA.composer.dispose();

    // 场景 B：原 POST 回包丢入黑洞，但 5 秒旁路快探发现服务端早已 completed -> 立即采用权威回执提前结案并中止旧连接。
    let capturedReceiptId = "";
    let capturedClientMsgId = "";
    const fxB = createPendingSend02Fixture(async (reqPath, body, opts) => {
      if (reqPath === "/api/action/send") {
        capturedReceiptId = opts?.idempotencyKey || "";
        capturedClientMsgId = body?.clientUserMessageId || "";
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal.reason || new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (reqPath === `/api/receipts/${encodeURIComponent(capturedReceiptId)}`) {
        return {
          requestId: capturedReceiptId,
          state: "completed",
          result: {
            ok: true,
            confirmed: true,
            threadId: claudeTid,
            clientUserMessageId: capturedClientMsgId,
            messageId: capturedClientMsgId,
            deliveryState: "queued",
            queuedMessages: [{ id: capturedClientMsgId, clientUserMessageId: capturedClientMsgId, text: "下行丢包早结案" }],
          },
        };
      }
      return {};
    });
    fxB.sessionStore.setState({ selectedThreadId: claudeTid, connected: true, readOnly: false, deviceId: "dev-tombstone" });
    const submitTaskB = fxB.composer.submitMessage({
      ownerKey: "main",
      creating: false,
      threadId: claudeTid,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      capabilities: { receiptAbandonment: true, queueSendRecovery: true },
      draft: {
        text: "下行丢包早结案",
        fileMentions: [],
        skills: [],
        inlineQuotes: [],
        quotes: [],
        attachments: [],
        goalMode: false,
        scheduledAtMs: null,
      },
    });
    const probeB = await fxB.waitForTimer(t => !t.cleared && t.ms === 5_000);
    assert.ok(probeB);
    probeB.cb();
    const outcomeB = await submitTaskB;
    assert.equal(outcomeB.status, "queued", "旁路查到服务端已完成入队时应提前无感结案为 queued");
    assert.equal(targetPending(fxB.receipt, "main", claudeTid), null);
    fxB.composer.dispose();
  } finally {
    coreStateMod.setSession(prevSession);
  }
});

test("主面板多会话回执与面板状态隔离：持久化全量恢复、并发不互锁、独立轮询定时器、全会话流核销与精准回退清理", async () => {
  const storageMap = new Map();
  const makeStorage = map => ({
    getItem: key => map.get(key) ?? null,
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
    get length() {
      return map.size;
    },
    key: idx => [...map.keys()][idx] ?? null,
  });
  const seedBlockingOnA = store =>
    store.getState().setApprovalsAndQuestions("main", {
      approvals: [
        {
          id: "ap-a",
          method: "item/commandExecution/requestApproval",
          kind: "command",
          threadId: "t-iso-a",
          isElicitation: false,
          status: "pending",
          params: null,
        },
      ],
      questions: [
        {
          id: "q-a",
          method: "item/tool/requestUserInput",
          kind: "elicitation",
          threadId: "t-iso-a",
          isAsync: false,
          isElicitation: true,
          status: "pending",
          params: { nativeForm: true },
        },
      ],
    });
  const scope = "scope-multi-iso";
  const storage = makeStorage(storageMap);
  const targetA = buildReceiptTargetKey({ threadId: "t-iso-a" });
  const targetB = buildReceiptTargetKey({ threadId: "t-iso-b" });
  const targetNew = buildReceiptTargetKey({ creating: true, backend: "codex", instanceId: "codex:local", projectId: "p-iso" });
  const sideS = sideReceiptOwnerKey("t-iso-s");

  // 1) 无目标写入/盲清拒绝 + 多目标共存 + 全量持久化 + 兼容旧版单槽字典水合
  const s1 = createReceiptStore({ storage, scope });
  assert.equal(s1.getState().setPending("main", { clientMessageId: "no-target", state: "unknown" }), false);
  assert.equal(s1.getState().setPending("main", { clientMessageId: "c-a", receiptId: "r-a", threadId: "t-iso-a", action: "send", state: "unknown" }), true);
  assert.equal(s1.getState().setPending("main", { clientMessageId: "c-b", receiptId: "r-b", threadId: "t-iso-b", action: "send", state: "unknown" }), true);
  assert.equal(
    s1.getState().setPending("main", {
      clientMessageId: "c-new",
      receiptId: "r-new",
      action: "create",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "p-iso",
      state: "unknown",
    }),
    true,
  );
  assert.equal(s1.getState().setPending(sideS, { clientMessageId: "c-s", receiptId: "r-s", threadId: "t-iso-s", action: "send", state: "unknown" }), true);
  assert.equal("pending" in (s1.getState().owners.main ?? {}), false, "ReceiptOwnerSlice 不得残留单槽 pending 属性");
  assert.equal(s1.getState().clearPending("main"), false, "main 未指定回执 ID 时严禁盲清全部会话");
  assert.equal(s1.getState().setPending("main", null), false, "main setPending(null) 严禁盲清全部会话");
  assert.equal(s1.getState().listPendingEntries("main").length, 3);
  const s2 = createReceiptStore({ storage, scope });
  assert.equal(s2.getState().hydratePersistedPending(scope), 4);
  assert.equal(s2.getState().getPendingForTarget("main", targetA)?.receiptId, "r-a");
  assert.equal(s2.getState().getPendingForTarget("main", targetB)?.receiptId, "r-b");
  assert.equal(s2.getState().getPendingForTarget("main", targetNew)?.receiptId, "r-new");
  assert.equal(s2.getState().getPendingForTarget(sideS, buildReceiptTargetKey({ threadId: "t-iso-s" }))?.receiptId, "r-s");

  const legacyMap = new Map([
    [
      "elves:pending-receipts:v1:legacy-iso",
      JSON.stringify({
        main: { clientMessageId: "l-m", receiptId: "rl-m", threadId: "t-lm", action: "send", state: "unknown" },
        "side:t-ls": { clientMessageId: "l-s", receiptId: "rl-s", threadId: "t-ls", action: "send", state: "unknown" },
      }),
    ],
  ]);
  const legacyStore = createReceiptStore({ storage: makeStorage(legacyMap), scope: "legacy-iso" });
  assert.equal(legacyStore.getState().hydratePersistedPending("legacy-iso"), 2);
  assert.equal(legacyStore.getState().findPendingByReceiptId("main", "rl-m")?.threadId, "t-lm");
  assert.equal(legacyStore.getState().findPendingByReceiptId("side:t-ls", "rl-s")?.threadId, "t-ls");

  // 2) approvals / questions / confirmedMessages 按线程隔离
  seedBlockingOnA(s2);
  s2.getState().recordConfirmedMessage("main", { clientMessageId: "cm-a", threadId: "t-iso-a", status: "confirmed", text: "A" });
  s2.getState().recordConfirmedMessage("main", { clientMessageId: "cm-b", threadId: "t-iso-b", status: "confirmed", text: "B" });
  assert.equal(s2.getState().getApprovalsForThread("main", "t-iso-b").length, 0);
  assert.equal(s2.getState().getQuestionsForThread("main", "t-iso-b").length, 0);
  assert.deepEqual(
    s2
      .getState()
      .getConfirmedMessagesForThread("main", "t-iso-b")
      .map(m => m.clientMessageId),
    ["cm-b"],
  );
  assert.equal(s2.getState().clearConfirmedMessagesForThread("main", "t-iso-a"), 1);
  assert.deepEqual(
    s2
      .getState()
      .getConfirmedMessagesForThread("main", "t-iso-b")
      .map(m => m.clientMessageId),
    ["cm-b"],
  );

  // 3) 运行时联动：编辑/队列/引导/分支/权限切换互不阻塞 + 独立 retryTimers + captureReceipt 存活隔离 + recoverPendingSends 全量遍历
  const approvalMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/approvalController.ts");
  const authMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const sess = resetSweepSessionStore();
  sess.setState({ selectedThreadId: "t-iso-b", connected: true, readOnly: false, deviceId: "dev-iso" });
  const live = createThreadLiveStore();
  live.getState().ingestThreadMeta("t-iso-a", { id: "t-iso-a", backend: "codex", status: { type: "idle" } });
  live.getState().ingestThreadMeta("t-iso-b", { id: "t-iso-b", backend: "antigravity", status: { type: "idle" } });
  live.getState().ingestQueueSnapshot("t-iso-b", { queuedMessages: [{ id: "qb-1", clientUserMessageId: "cb-1", text: "B队列" }], authoritative: true });
  const calls = [];
  const receipt = createReceiptStore({ storage: null, scope });
  receipt.getState().setPending("main", {
    clientMessageId: "c-create",
    receiptId: "r-create",
    action: "create",
    backend: "codex",
    instanceId: "codex:local",
    projectId: "p-iso",
    state: "unknown",
  });
  receipt.getState().setPending("main", { clientMessageId: "c-a", receiptId: "r-a", threadId: "t-iso-a", action: "send", state: "unknown" });
  seedBlockingOnA(receipt);
  const authDeps = authMod.resolveRuntimeStores({
    receiptStore: receipt,
    threadLiveStore: live,
    sessionStore: sess,
    transport: { requestJson: async () => ({}), getAuthScope: () => scope, getAuthEpoch: () => receipt.getState().authEpoch },
  });
  const capA = authDeps.captureReceipt("main", "r-a");
  const capUnregistered = authDeps.captureReceipt("main", "r-external-approval");
  assert.equal(capUnregistered.stale(), false, "无预存 pending 的独立审批或外部回执查询不得误判 stale");
  receipt.getState().setPending("main", { clientMessageId: "c-x", receiptId: "r-x", threadId: "t-iso-x", action: "send", state: "sending" });
  assert.equal(capA.stale(), false, "会话 X 写入新回执不得导致会话 A 的 captureReceipt 误判 stale");
  assert.equal(capUnregistered.stale(), false, "其他会话写入 pending 不得导致独立审批回执查询误判 stale");
  receipt.getState().clearPending("main", "r-x");

  const fx = createPendingSend02Fixture(async reqPath => {
    calls.push(reqPath);
    if (reqPath === "/api/receipts/r-a") return { requestId: "r-a", state: "unknown", result: {} };
    if (reqPath === "/api/receipts/r-b")
      return { requestId: "r-b", state: "completed", result: { ok: true, threadId: "t-iso-b", clientUserMessageId: "c-b", deliveryState: "accepted" } };
    if (reqPath === "/api/action/send")
      return { requestId: "r-b-ok", state: "completed", result: { ok: true, threadId: "t-iso-b", clientUserMessageId: "c-b-ok", deliveryState: "accepted" } };
    if (reqPath === "/api/action/setPermissions") throw Object.assign(new Error("timeout"), { code: 0 });
    return {
      requestId: reqPath.split("/").pop(),
      state: "completed",
      result: {
        ok: true,
        threadId: "t-iso-b",
        turnId: "t2",
        messageId: "qb-1",
        sourceThreadId: "t-iso-b",
        conversationId: "t-iso-b-fork",
        status: "created",
        queuedMessages: [],
      },
    };
  });
  fx.receipt.getState().setPending("main", { clientMessageId: "c-a", receiptId: "r-a", threadId: "t-iso-a", action: "send", state: "unknown" });
  fx.receipt.getState().setPending("main", { clientMessageId: "c-b", receiptId: "r-b", threadId: "t-iso-b", action: "send", state: "unknown" });
  await fx.composer.pollPendingReceipt("main", "r-a", { threadId: "t-iso-a", clientUserMessageId: "c-a" });
  const timerA = fx.timers.find(t => !t.cleared && t.ms === 5000);
  assert.ok(timerA, "会话 A 须调度 5s 后台轮询定时器");
  await fx.composer.pollPendingReceipt("main", "r-b", { threadId: "t-iso-b", clientUserMessageId: "c-b" });
  assert.equal(timerA.cleared, false, "会话 B 结案绝不得取消会话 A 的后台轮询定时器");
  fx.receipt.getState().setPending("main", { clientMessageId: "c-c", receiptId: "r-c", threadId: "t-iso-c", action: "send", state: "unknown" });
  calls.length = 0;
  await fx.composer.recoverPendingSends(async () => {});
  assert.ok(calls.includes("/api/receipts/r-a") && calls.includes("/api/receipts/r-c"), "recoverPendingSends 须遍历全部未结案回执");
  fx.composer.dispose();

  const transport = {
    randomId: () => `iso-${calls.length}`,
    getAuthScope: () => scope,
    getAuthEpoch: () => receipt.getState().authEpoch,
    requestJson: async reqPath => {
      calls.push(reqPath);
      if (reqPath === "/api/action/setPermissions") throw Object.assign(new Error("net"), { code: 0 });
      if (reqPath === "/api/action/forkThread")
        return {
          state: "completed",
          result: { ok: true, status: "created", sourceThreadId: "t-iso-b", threadId: "t-iso-b-fork", conversationId: "t-iso-b-fork" },
        };
      return { state: "completed", result: { ok: true, threadId: "t-iso-b", messageId: "qb-1", turnId: "tb-1", queuedMessages: [] } };
    },
  };
  const approval = approvalMod.createApprovalController({
    transport,
    receiptStore: receipt,
    threadLiveStore: live,
    sessionStore: sess,
    queueHooks: { confirmAction: async () => true },
  });
  const conv = convMod.createConversationController({
    paneId: "main-iso",
    paneKind: "main",
    initialThreadId: "t-iso-b",
    transport,
    receiptStore: receipt,
    threadLiveStore: live,
    sessionStore: sess,
  });
  const catalog = catalogMod.createComposerCatalogController({ transport, receiptStore: receipt, threadLiveStore: live, sessionStore: sess });
  assert.equal(
    (await approval.steerQueuedMessage("main", "t-iso-b", "qb-1")).status,
    "completed",
    "会话 A 的 create 超时与 nativeForm 问题不得锁死会话 B 引导队列",
  );
  assert.equal(
    (await conv.submitMessageEdit({ threadId: "t-iso-b", turnId: "t1", messageId: "m1", prompt: "编辑B" })).status,
    "completed",
    "会话 A 有待确认回执不得阻塞会话 B 编辑重发",
  );
  assert.equal((await conv.forkThreadAtTurn("t-iso-b", "t1")).status, "created", "会话 A 的待审批不得误锁 AGY 会话 B 分支");
  await assert.rejects(() => catalog.setThreadPermissionMode("t-iso-a-perm", "codex:local", "default"), /net/);
  assert.ok(receipt.getState().getPendingForTarget("main", buildReceiptTargetKey({ threadId: "t-iso-a-perm" })), "权限超时回执须归入自身线程目标桶");
  assert.equal((await approval.pauseQueuedMessage("main", "t-iso-b", "qb-1")).status, "completed", "会话 A-perm 权限超时不得阻塞会话 B 队列写操作");
  receipt.getState().setPending("main", {
    clientMessageId: "c-unlock-a",
    receiptId: "r-unlock-a",
    threadId: "t-iso-a",
    action: "pauseQueued",
    receiptMissing: true,
    state: "unknown",
  });
  receipt.getState().setPending("main", {
    clientMessageId: "c-unlock-b",
    receiptId: "r-unlock-b",
    threadId: "t-iso-b",
    action: "pauseQueued",
    receiptMissing: true,
    state: "unknown",
  });
  assert.equal(await approval.manualUnlockPendingQueueReceipt("main", { threadId: "t-iso-a" }), true);
  assert.equal(targetPending(receipt, "main", "t-iso-a"), null);
  assert.equal(targetPending(receipt, "main", "t-iso-b")?.receiptId, "r-unlock-b", "人工解锁会话 A 不得误解锁会话 B");

  // 4) 实时流后台自动静默核销（选中会话为 B，收到 A 的原生消息仍自动核销 A）+ 单会话 threadReverted 隔离清理
  receipt.getState().setPending("main", { clientMessageId: "c-stream-a", receiptId: "r-stream-a", threadId: "t-iso-a", action: "send", state: "unknown" });
  receipt.getState().pushDeferredError("main", { turnId: "err-a", threadId: "t-iso-a", message: "A错误" });
  receipt.getState().pushDeferredError("main", { turnId: "err-b", threadId: "t-iso-b", message: "B错误" });
  const bridge = bridgeMod.createWorkspaceEventsBridge({ receiptStore: receipt, threadLiveStore: live, sessionStore: sess });
  bridge.receive({
    method: "item/started",
    params: { threadId: "t-iso-a", turnId: "ta-1", item: { id: "ua-1", type: "userMessage", clientId: "c-stream-a", text: "A" } },
  });
  assert.equal(targetPending(receipt, "main", "t-iso-a"), null, "切到会话 B 时收到会话 A 实时流也须自动静默核销 A");
  assert.equal(targetPending(receipt, "main", "t-iso-b")?.receiptId, "r-unlock-b");
  receipt.getState().setPending("main", { clientMessageId: "c-rev-a", receiptId: "r-rev-a", threadId: "t-iso-a", action: "send", state: "unknown" });
  bridge.receive({ method: "remote/threadReverted", params: { threadId: "t-iso-a" } });
  assert.equal(targetPending(receipt, "main", "t-iso-a"), null);
  assert.equal(targetPending(receipt, "main", "t-iso-b")?.receiptId, "r-unlock-b", "remote/threadReverted(A) 不得误清会话 B 的回执");
  assert.deepEqual(
    receipt.getState().owners.main.deferredErrors.map(e => e.threadId),
    ["t-iso-b"],
    "remote/threadReverted(A) 不得误清会话 B 的延迟错误",
  );

  // 5) 深层边界 B-1~B-5：多会话并发 stopping 分桶、主/侧同线程互斥、迟到审批不冲当前会话弹窗、resolveSendDisposition 隔离与 thread/deleted 全量清理
  receipt.getState().setActivity("main", { stopping: true, activeTurnId: "launch-a" }, undefined, targetA);
  receipt.getState().setActivity("main", { stopping: true }, undefined, targetB);
  assert.equal(receipt.getState().getActivityForTarget("main", targetA).stopping, true, "会话 B 触发停止不得覆盖丢失会话 A 的在途 stopping");
  assert.equal(receipt.getState().getActivityForTarget("main", targetB).stopping, true);
  const dispB = receipt.getState().resolveSendDisposition("main", {
    threadId: "t-iso-b",
    confirmedRunning: true,
    pendingLaunchToken: "launch-b",
  });
  const dispA = receipt.getState().resolveSendDisposition("main", {
    threadId: "t-iso-a",
    confirmedRunning: true,
    pendingLaunchToken: "launch-b",
  });
  assert.equal(dispB, "direct", "会话 A 的 activeTurnId 不得泄漏为会话 B 的 activeLaunchToken 误判入队");
  assert.equal(dispA, "enqueue", "会话 A 自身持有不同 activeTurnId 时仍须准确入队");
  assert.equal(receipt.getState().getBlockingPendingForTarget("side:t-iso-b", targetB)?.receiptId, "r-unlock-b", "同线程主/侧面板须共享防重提交保护");
  assert.equal(receipt.getState().getBlockingPendingForTarget("side:t-iso-a", targetA), null, "不同线程侧边面板不得被会话 B 误锁");

  // 主面板已切到会话 B（持有审批 req-b）时，会话 A 迟到审批响应不得冲掉会话 B 在 main 的审批弹窗
  sess.getState().syncFromCoreState({ selectedThreadId: "t-iso-b", connected: true, readOnly: false, deviceId: "dev-iso" });
  receipt.getState().ingestProtocolRequests("main", [{ id: "req-b", method: "item/commandExecution/requestApproval", params: { threadId: "t-iso-b" } }], {
    partition: "blocking",
    threadId: "t-iso-b",
  });
  await approval.submitApproval("main", "t-iso-a", { id: "req-a", method: "item/commandExecution/requestApproval" }, { decision: "accept" });
  assert.equal(receipt.getState().getApprovalsForThread("main", "t-iso-b").length, 1, "后台会话 A 审批返回不得清空当前选中会话 B 的审批弹窗");

  // thread/deleted(B) 须一次性清除 main::thread:B 的 pending、stopping、confirmedMessages、deferredErrors 与审批，且保留会话 A
  receipt.getState().setPending("main", { clientMessageId: "c-keep-a", receiptId: "r-keep-a", threadId: "t-iso-a", action: "send", state: "unknown" });
  receipt.getState().recordConfirmedMessage("main", { clientMessageId: "cm-b", threadId: "t-iso-b", text: "B" });
  bridge.receive({ method: "thread/deleted", params: { threadId: "t-iso-b" } });
  assert.equal(targetPending(receipt, "main", "t-iso-b"), null, "thread/deleted 须清除主面板对应会话待确认回执");
  assert.equal(receipt.getState().getActivityForTarget("main", targetB).stopping, false, "thread/deleted 须清除对应会话 stopping 状态");
  assert.equal(receipt.getState().getConfirmedMessagesForThread("main", "t-iso-b").length, 0, "thread/deleted 须按 threadId 清除已确认消息");
  assert.equal(receipt.getState().getApprovalsForThread("main", "t-iso-b").length, 0, "thread/deleted 须清除对应会话审批");
  assert.equal(receipt.getState().owners.main.deferredErrors.length, 0, "thread/deleted 须清除对应会话延迟错误");
  assert.equal(targetPending(receipt, "main", "t-iso-a")?.receiptId, "r-keep-a", "thread/deleted(B) 不得影响会话 A 的待确认回执");
  assert.equal(receipt.getState().getActivityForTarget("main", targetA).stopping, true, "thread/deleted(B) 不得清除会话 A 的 stopping 状态");

  approval.dispose();
  conv.dispose();
  catalog.dispose();
});

test("useSideReceiptOwner 经 React Compiler 编译后多次同参渲染保持固定 Hook 次数，防止侧边会话触发 React #310 白屏", () => {
  const hooksFilePath = path.resolve("apps/elves-workspace/src/workspace/reader/SideSessionViewHooks.tsx");
  const fullAst = parseTsxFile(hooksFilePath);
  const fullSource = fullAst.sourceText;
  const hookFnNode = findAstNodes(fullAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "useSideReceiptOwner")[0];
  assert.ok(hookFnNode, "SideSessionViewHooks.tsx 必须导出 useSideReceiptOwner");
  assert.equal(
    findCalls(hookFnNode, "workspaceStores.receipt").length,
    0,
    "useSideReceiptOwner 不得以 workspaceStores.receipt(...) 成员表达式调用 Hook，否则 React Compiler 会将其包进条件缓存分支引发 React #310",
  );
  assert.ok(findCalls(hookFnNode, "useReceiptStore").length >= 1, "useSideReceiptOwner 必须直接通过 useReceiptStore(...) 标识符订阅回执状态");
  assert.equal(
    storesIndexMod.workspaceStores.receipt,
    receiptMod.useReceiptStore,
    "stores/index.ts 与 stores/receiptStore.ts 之间不得存在循环初始化导致 workspaceStores.receipt 为 undefined 或 TDZ",
  );

  const workspaceRequire = createRequire(path.resolve("apps/elves-workspace/package.json"));
  const babel = workspaceRequire("@babel/core");
  const reactCompilerPlugin = workspaceRequire("babel-plugin-react-compiler");

  // 1) 整份文件经真实 babel-plugin-react-compiler 编译不得报错
  const fullCompiled = babel.transformSync(fullSource, {
    filename: hooksFilePath,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [reactCompilerPlugin],
    babelrc: false,
    configFile: false,
  });
  assert.ok(fullCompiled?.code && fullCompiled.code.includes("function useSideReceiptOwner"), "整份 SideSessionViewHooks.tsx 须能正常通过 React Compiler 编译");

  // 2) 通过 AST 精确提取 useSideReceiptOwner 函数体，编译后经 AST 剥离模块语法并按 sourceURL 沙盒验证跨渲染固定 Hook 次数
  const hookSource = `export ${fullSource.slice(hookFnNode.start, hookFnNode.end)}`;
  const isolatedModule = [
    'import { useMemo } from "react";',
    'import { buildReceiptTargetKey, buildReceiptTargetViewSlice, useReceiptStore } from "../../stores/receiptStore";',
    hookSource,
  ].join("\n");
  const isolatedCompiled = babel.transformSync(isolatedModule, {
    filename: "SideSessionViewHooks.isolated.tsx",
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [reactCompilerPlugin],
    babelrc: false,
    configFile: false,
  });
  assert.ok(isolatedCompiled?.code, "独立的 useSideReceiptOwner 模块须成功经 React Compiler 编译");

  const strippedTypes = stripTypeScriptTypes(isolatedCompiled.code);
  const { code: runnableBody } = stripModuleSyntaxWithAst(strippedTypes, "SideSessionViewHooks.isolated.js");

  const sentinel = Symbol.for("react.memo_cache_sentinel");
  let memoCacheSlots = null;
  const _c = size => {
    if (!memoCacheSlots) memoCacheSlots = Array.from({ length: size }, () => sentinel);
    return memoCacheSlots;
  };

  const mockStoreState = {
    owners: { "side:t-1": { confirmedMessages: [] } },
    getPendingForTarget: () => null,
    getActivityForTarget: () => ({ sending: false, stopping: false, busy: false }),
    getConfirmedMessagesForThread: () => [],
  };
  let hookCallsInRender = 0;
  const mockUseReceiptStore = selector => {
    hookCallsInRender += 1;
    return selector(mockStoreState);
  };
  mockUseReceiptStore.getState = () => mockStoreState;

  const compiledHook = evaluateVirtualModuleCode(
    hooksFilePath,
    {
      _c,
      useMemo: fn => fn(),
      useReceiptStore: mockUseReceiptStore,
      buildReceiptTargetKey: receiptMod.buildReceiptTargetKey,
      buildReceiptTargetViewSlice: receiptMod.buildReceiptTargetViewSlice,
    },
    runnableBody,
    "useSideReceiptOwner",
  );

  const renderCounts = [];
  for (const args of [
    ["side:t-1", "t-1", "tab-1"],
    ["side:t-1", "t-1", "tab-1"],
    ["side:t-1", "t-2", "tab-1"],
  ]) {
    hookCallsInRender = 0;
    const result = compiledHook(...args);
    assert.ok(result && typeof result.sideTargetKey === "string");
    renderCounts.push(hookCallsInRender);
  }
  assert.deepEqual(
    renderCounts,
    [3, 3, 3],
    "useSideReceiptOwner 在首次渲染、同参数重渲染（命中 React Compiler 缓存）及切换 threadId 时都必须稳定执行 3 次 useReceiptStore Hook",
  );
});

test("回归：editMessage 8s Fast-Ack 返回 pending 后，三处早到原位交接同步清 React 编辑态且 2s 轮询闭环收敛（绝不误报历史消息已不在当前记录中）", async () => {
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createComposerController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { pendingFeedbackReady } = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/send-state.ts");
  const ssrServer = await getSweepSsrServer();
  const { executeMainMessageEditSubmit, shouldAbortMissingInlineEdit } = await ssrServer.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");

  // 静态防线：workspace/runtime/ 严禁再引用废弃全局 editingMessage / setEditingMessage / isLocalMessageEditInFlight
  for (const rel of ["apps/elves-workspace/src/workspace/runtime/eventsBridge.ts", "apps/elves-workspace/src/workspace/runtime/conversationController.ts"]) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.doesNotMatch(src, /\b(setEditingMessage|isLocalMessageEditInFlight)\b/, `${rel} 不得再依赖废弃全局编辑态接口`);
    assert.doesNotMatch(src, /\beditingMessage\b/, `${rel} 不得再读写废弃全局 editingMessage`);
  }

  const createFullEditHarness = ({ threadId, backend, initialTurns, apiImpl }) => {
    const { live: liveStore, receipt: receiptStore, sb: sidebarStore, sessionStore } = createLiveStore02Fixture();
    sessionStore.getState().syncFromCoreState({
      selectedThreadId: threadId,
      connected: true,
      transportConnected: true,
      deviceId: "dev-fast-ack",
      authenticated: true,
    });
    liveStore.getState().putLiveSnapshot(threadId, {
      thread: { id: threadId, backend, status: { type: "idle" }, messageEditReady: true, capabilities: { messageEditHistory: backend !== "antigravity" } },
      turns: initialTurns,
      syncState: "live",
    });

    const timers = new Map();
    let timerSeq = 1;
    const notices = [];
    const abortCalls = [];
    const reloadCalls = [];
    const onboardingCalls = [];
    const scheduledPolls = [];
    const backingMap = new Map();
    const draftBacking = {
      get: k => backingMap.get(k) ?? null,
      set: (k, v) => backingMap.set(k, v),
      remove: k => backingMap.delete(k),
    };

    // 模拟 WorkspaceRootApp 的单源 React inlineOp + inlineOpRef
    let inlineOp = {
      editId: null,
      editTurnId: null,
      editThreadId: null,
      editOriginalText: "",
      editBusy: false,
      editProgressStage: "",
      editError: null,
    };
    let editDraftText = "";
    const clearInlineEdit = tid => {
      if (tid && inlineOp.editThreadId && inlineOp.editThreadId !== tid) return;
      inlineOp = {
        editId: null,
        editTurnId: null,
        editThreadId: null,
        editOriginalText: "",
        editBusy: false,
        editProgressStage: "",
        editError: null,
      };
    };
    const getActiveEdit = () =>
      inlineOp.editId && inlineOp.editThreadId && inlineOp.editTurnId
        ? {
            threadId: inlineOp.editThreadId,
            turnId: inlineOp.editTurnId,
            messageId: inlineOp.editId,
            text: editDraftText,
            originalText: inlineOp.editOriginalText,
            quotes: [],
            originalQuotes: [],
            submitting: inlineOp.editBusy,
          }
        : null;

    const transport = {
      requestJson: async (p, body, opts) => (apiImpl ? await apiImpl(p, body, opts) : { ok: true }),
      randomId: () => `id-${Math.random().toString(36).slice(2, 8)}`,
      getAuthScope: () => "scope-fast-ack",
      getDeviceId: () => "dev-fast-ack",
      getAuthEpoch: () => receiptStore.getState().authEpoch,
      isReadOnly: () => false,
    };

    let composer;
    const abortIdle = async (tid, reason) => {
      if (!inlineOp.editId || inlineOp.editThreadId !== tid || inlineOp.editBusy) return false;
      const activePending = receiptStore.getState().getPendingForTarget(MAIN_RECEIPT_OWNER_KEY, buildReceiptTargetKey({ threadId: tid }));
      if (activePending && activePending.action === "editMessage" && activePending.threadId === tid) return false;
      abortCalls.push({ threadId: tid, reason });
      const orig = inlineOp.editOriginalText;
      clearInlineEdit(tid);
      const saved = await composer.saveAbortedMessageEditRecovery({
        threadId: tid,
        text: editDraftText,
        originalText: orig,
        quotes: [],
        originalQuotes: [],
        reason,
      });
      notices.push({ message: saved ? `${reason}，你未提交的编辑内容已保留。` : `${reason}，已退出历史消息编辑。`, isError: Boolean(saved) });
      return true;
    };

    const conv = createConversationController({
      initialThreadId: threadId,
      backend,
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      storage: createMemoryStorageLike(),
      draftBacking,
      getActiveMessageEdit: getActiveEdit,
      onCancelMessageEdit: clearInlineEdit,
      onAbortIdleMessageEdit: (tid, opts) => abortIdle(tid, opts?.reason ?? ""),
      onScheduleEditReceiptPoll: params => {
        scheduledPolls.push(params);
        composer.schedulePendingReceiptPoll(params);
      },
      onEditMessageSettled: params => composer.settleStreamConfirmedEditReceipt(params),
      onForceSelectThread: tid => reloadCalls.push({ tid, force: true }),
      transport,
    });

    composer = createComposerController({
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      storage: createMemoryStorageLike(),
      draftBacking,
      transport,
      setTimer: (cb, ms) => {
        const id = timerSeq++;
        timers.set(id, { cb, ms });
        return id;
      },
      clearTimer: id => {
        timers.delete(id);
      },
      onNotice: (message, isError) => notices.push({ message, isError: Boolean(isError) }),
      onApplyAcceptedMessageEdit: params => {
        const outcome = conv.applyAcceptedMessageEdit(params);
        if (outcome.applied || outcome.needsFullSelect) clearInlineEdit(params.threadId);
        return outcome;
      },
      onCancelMessageEdit: clearInlineEdit,
      onReloadThread: (tid, opts) => {
        reloadCalls.push({ tid, force: Boolean(opts?.force) });
      },
    });
    composer.setAgyOnboardingFailureHandler((tid, detail) => {
      onboardingCalls.push({ tid, detail });
      return true;
    });

    const bridge = createWorkspaceEventsBridge({
      sessionStore,
      sidebarStore,
      threadLiveStore: liveStore,
      receiptStore,
      getActiveMessageEdit: getActiveEdit,
      onCancelMessageEdit: clearInlineEdit,
      onAbortIdleMessageEdit: (tid, opts) => void abortIdle(tid, opts?.reason ?? ""),
      onMessageEditProgress: (tid, stage) => {
        if (inlineOp.editId && inlineOp.editThreadId === tid) {
          inlineOp = { ...inlineOp, editProgressStage: stage };
        }
      },
      onEditMessageSettledByStream: params => composer.settleStreamConfirmedEditReceipt(params),
      onForceSelectThread: tid => reloadCalls.push({ tid, force: true }),
      onPendingMatchedByStream: info => composer.handleStreamMatchedPending(info),
      transport,
    });

    const startEdit = (turnId, messageId, originalText, nextText) => {
      inlineOp = {
        editId: messageId,
        editTurnId: turnId,
        editThreadId: threadId,
        editOriginalText: originalText,
        editBusy: false,
        editProgressStage: "",
        editError: null,
      };
      editDraftText = nextText;
    };

    const runSubmit = () =>
      executeMainMessageEditSubmit({
        validationInput: createEditValidationInputBase({
          threadId,
          selectedThreadId: threadId,
          turnId: inlineOp.editTurnId,
          messageId: inlineOp.editId,
          backend,
          text: editDraftText,
          originalText: inlineOp.editOriginalText,
          messageEditHistory: backend !== "antigravity",
        }),
        submitMessageEdit: payload => conv.submitMessageEdit(payload),
        clearUnread: () => {},
        reloadThread: async tid => {
          reloadCalls.push({ tid, force: false });
        },
        forceSelectThread: async tid => {
          reloadCalls.push({ tid, force: true });
        },
        loadSidebar: async () => {},
        isStillSameSelection: () => true,
        isStillSameScope: () => true,
        isStillEditingThis: () => inlineOp.editThreadId === threadId && Boolean(inlineOp.editId),
        getCurrentDraft: () => ({
          text: "",
          fileMentions: [],
          skills: [],
          inlineQuotes: [],
          quotes: [],
          attachments: [],
          goalMode: false,
          scheduledAtMs: null,
        }),
        applyRestoredDraft: () => {},
        onStartSubmitting: () => {
          inlineOp = { ...inlineOp, editBusy: true, editError: null, editProgressStage: "" };
        },
        onClearEdit: () => clearInlineEdit(threadId),
        onEditError: message => {
          inlineOp = { ...inlineOp, editError: message };
        },
        onEditOnboarding: () => {},
        onNotice: (message, isError) => notices.push({ message, isError: Boolean(isError) }),
        onFinishSubmitting: opts => {
          inlineOp = {
            ...inlineOp,
            editBusy: false,
            ...(opts?.keepProgressStage ? {} : { editProgressStage: "" }),
          };
        },
      });

    const checkMissingEffect = async () => {
      const pending = targetPending(receiptStore, MAIN_RECEIPT_OWNER_KEY, threadId);
      const hasInFlightEditPending = Boolean(pending && pending.action === "editMessage" && pending.threadId === inlineOp.editThreadId);
      const turns = liveStore.getState().byThreadId[threadId]?.turns ?? [];
      const transcriptItems = turns.flatMap(t => t.items ?? []);
      if (
        shouldAbortMissingInlineEdit({
          editingMessageId: inlineOp.editId,
          editingTurnId: inlineOp.editTurnId,
          editingThreadId: inlineOp.editThreadId,
          selectedThreadId: threadId,
          editBusy: inlineOp.editBusy,
          hasInFlightEditPending,
          historyInitialized: true,
          fullTurns: turns,
          transcriptItems,
        })
      ) {
        await abortIdle(inlineOp.editThreadId, "正在编辑的历史消息已不在当前记录中");
      }
    };

    const runNextTimer = async () => {
      const first = timers.entries().next().value;
      if (!first) return false;
      const [id, entry] = first;
      timers.delete(id);
      await entry.cb();
      return true;
    };

    return {
      liveStore,
      receiptStore,
      conv,
      composer,
      bridge,
      timers,
      notices,
      abortCalls,
      reloadCalls,
      onboardingCalls,
      scheduledPolls,
      getInlineOp: () => inlineOp,
      startEdit,
      runSubmit,
      checkMissingEffect,
      runNextTimer,
      dispose: () => {
        bridge.dispose();
        composer.dispose();
        conv.dispose();
      },
    };
  };

  // 场景 1（实机根因精确复现）：Antigravity 编辑 8s Fast-Ack 返回 pending -> 47ms 后流式 item/updated 携带新 userMessage 到达
  {
    const tid = "antigravity-fast-ack-item-updated";
    let sentClientId = "";
    let sentReceiptId = "";
    let resolveHttp;
    const h = createFullEditHarness({
      threadId: tid,
      backend: "antigravity",
      initialTurns: [
        { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", text: "第一轮" }] },
        { id: "t2", status: "interrupted", items: [{ id: "u2", type: "userMessage", text: "旧问题" }] },
      ],
      apiImpl: async (p, body, opts) => {
        if (p === "/api/action/editMessage") {
          sentClientId = body.clientUserMessageId;
          sentReceiptId = opts?.idempotencyKey ?? "";
          return await new Promise(r => {
            resolveHttp = r;
          });
        }
        return { ok: true };
      },
    });
    h.startEdit("t2", "u2", "旧问题", "优先修根因");
    const submitting = h.runSubmit();
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    // 后端推进进度、发 remote/threadReverted、发空 items 的 turn/started
    h.bridge.receive({ method: "thread/editProgress", params: { threadId: tid, stage: "sending" } });
    h.bridge.receive({ method: "remote/threadReverted", params: { threadId: tid } });
    h.bridge.receive({ method: "turn/started", params: { threadId: tid, turnId: "t3", turn: { id: "t3", status: "inProgress", items: [] } } });
    assert.equal(h.getInlineOp().editProgressStage, "sending");

    // 满 8s：后端返回 state="pending"
    resolveHttp({ requestId: sentReceiptId, state: "pending" });
    await submitting;

    const pendingAfter8s = targetPending(h.receiptStore, MAIN_RECEIPT_OWNER_KEY, tid);
    assert.equal(pendingAfter8s?.state, "sending", "8s Fast-Ack 返回 pending 时须保持 sending 态，绝不提前降级为 unknown 弹回执栏");
    assert.equal(pendingFeedbackReady(pendingAfter8s), false, "正常 pending 等待不得触发 pendingFeedbackReady");
    assert.equal(h.getInlineOp().editBusy, false);
    assert.equal(h.getInlineOp().editProgressStage, "sending", "8s pending 期间必须保留分阶段进度文案");
    assert.equal(h.scheduledPolls.length, 1, "8s pending 后必须启动 2s 后台轮询兜底");
    assert.equal(h.scheduledPolls[0].delayMs, 2000);
    assert.equal(h.timers.size, 1);

    // 47ms 后：后端确认落盘并广播 item/updated（userMessage）
    h.bridge.receive({
      method: "item/updated",
      params: {
        threadId: tid,
        turnId: "t3",
        item: { id: "t3-user", type: "userMessage", clientId: sentClientId, content: [{ type: "text", text: "优先修根因" }] },
      },
    });
    assert.equal(h.getInlineOp().editId, null, "item/updated 原位接替必须同步清空 React inlineOp，杜绝双轨失步");
    assert.equal(targetPending(h.receiptStore, MAIN_RECEIPT_OWNER_KEY, tid), null, "item/updated 接替后必须清理 pending");
    assert.equal(h.timers.size, 0, "流式早到结案后必须同步取消 2s 后台轮询定时器");
    assert.deepEqual(
      h.liveStore.getState().byThreadId[tid].turns.map(t => t.id),
      ["t1", "t3"],
    );

    // 下一帧 WorkspaceRootApp 缺失检测 useEffect 执行
    await h.checkMissingEffect();
    assert.equal(h.abortCalls.length, 0, "绝不得误触发 abortIdleInlineEdit");
    assert.equal(h.notices.length, 0, "绝不得弹出「正在编辑的历史消息已不在当前记录中」错误提示");
    assert.equal((await h.composer.listFailedRecoveries(tid)).length, 0, "绝不得写入「上次历史编辑未完成」失败恢复横幅");
    h.dispose();
  }

  // 场景 2：Claude 8s pending 后由 claude/history/updated 早到接替
  {
    const tid = "claude-fast-ack-history-updated";
    let sentClientId = "";
    const h = createFullEditHarness({
      threadId: tid,
      backend: "claude",
      initialTurns: [
        { id: "c1", status: "completed", items: [{ id: "cu1", type: "userMessage", text: "第一轮" }] },
        { id: "c2", status: "completed", items: [{ id: "cu2", type: "userMessage", text: "旧第二轮" }] },
      ],
      apiImpl: async (p, body, opts) => {
        if (p === "/api/action/editMessage") {
          sentClientId = body.clientUserMessageId;
          return { requestId: opts?.idempotencyKey, state: "pending" };
        }
        return { ok: true };
      },
    });
    h.startEdit("c2", "cu2", "旧第二轮", "Claude 新问题");
    await h.runSubmit();
    assert.equal(h.timers.size, 1);

    h.bridge.receive({
      method: "claude/history/updated",
      params: {
        threadId: tid,
        thread: { id: tid, backend: "claude", status: { type: "active" } },
        turnIds: ["c1", "c2-new"],
        turns: [
          { id: "c1", status: "completed", items: [{ id: "cu1", type: "userMessage", text: "第一轮" }] },
          { id: "c2-new", status: "inProgress", items: [{ id: "cu2-new", type: "userMessage", clientId: sentClientId, text: "Claude 新问题" }] },
        ],
      },
    });
    assert.equal(h.getInlineOp().editId, null, "claude/history/updated 原位接替必须同步清空 React inlineOp");
    assert.equal(h.timers.size, 0, "claude/history/updated 接替后必须取消 2s 轮询");
    await h.checkMissingEffect();
    assert.equal(h.abortCalls.length, 0);
    assert.equal((await h.composer.listFailedRecoveries(tid)).length, 0);
    h.dispose();
  }

  // 场景 3：8s pending 后由 /api/read/history（applyHistoryPage）早到接替，同函数末尾绝不自触发缺失退出
  {
    const tid = "codex-fast-ack-read-history";
    let sentClientId = "";
    const h = createFullEditHarness({
      threadId: tid,
      backend: "codex",
      initialTurns: [
        { id: "h1", status: "completed", items: [{ id: "hu1", type: "userMessage", text: "第一轮" }] },
        { id: "h2", status: "completed", items: [{ id: "hu2", type: "userMessage", text: "旧第二轮" }] },
      ],
      apiImpl: async (p, body, opts) => {
        if (p === "/api/action/editMessage") {
          sentClientId = body.clientUserMessageId;
          return { requestId: opts?.idempotencyKey, state: "pending" };
        }
        if (p === "/api/read/thread") return { thread: { id: tid, backend: "codex", status: { type: "active" } } };
        if (p === "/api/read/history") {
          return {
            ok: true,
            threadId: tid,
            order: ["h1", "h2-new"],
            nextCursor: null,
            data: [
              { id: "h2-new", status: "inProgress", items: [{ id: "hu2-new", type: "userMessage", clientId: sentClientId, text: "分页确认新问题" }] },
              { id: "h1", status: "completed", items: [{ id: "hu1", type: "userMessage", text: "第一轮" }] },
            ],
          };
        }
        return { ok: true };
      },
    });
    h.startEdit("h2", "hu2", "旧第二轮", "分页确认新问题");
    await h.runSubmit();
    await h.conv.reloadThread(tid);
    assert.equal(h.getInlineOp().editId, null, "applyHistoryPage 命中确认新轮后必须同步清空 React inlineOp");
    assert.equal(h.timers.size, 0, "applyHistoryPage 接替后必须取消 2s 轮询");
    assert.equal(h.abortCalls.length, 0, "applyHistoryPage 末尾绝不得对刚完成交接的编辑误触发缺失退出");
    await h.checkMissingEffect();
    assert.equal((await h.composer.listFailedRecoveries(tid)).length, 0);
    h.dispose();
  }

  // 场景 4：8s pending 后无流式推送，经 2s 轮询自动收敛失败（含回退后失败强刷 + 未回退 agyOnboardingRequired 留框引导）与网络 unknown 5s 轮询
  {
    const tidFail = "antigravity-fast-ack-poll-fail";
    let pollStep = 0;
    const hFail = createFullEditHarness({
      threadId: tidFail,
      backend: "antigravity",
      initialTurns: [
        { id: "f1", status: "completed", items: [{ id: "fu1", type: "userMessage", text: "第一轮" }] },
        { id: "f2", status: "completed", items: [{ id: "fu2", type: "userMessage", text: "旧问题" }] },
      ],
      apiImpl: async (p, _body, opts) => {
        if (p === "/api/action/editMessage") return { requestId: opts?.idempotencyKey, state: "pending" };
        if (p.startsWith("/api/receipts/")) {
          const rid = decodeURIComponent(p.slice("/api/receipts/".length));
          pollStep += 1;
          if (pollStep === 1) return { requestId: rid, state: "pending" };
          return { requestId: rid, state: "failed", result: { ok: false, message: "历史已回退，但重发超时" } };
        }
        if (p === "/api/read/sendState") return { ok: true, confirmed: false };
        return { ok: true };
      },
    });
    hFail.startEdit("f2", "fu2", "旧问题", "轮询失败草稿");
    await hFail.runSubmit();
    assert.equal(await hFail.runNextTimer(), true);
    assert.equal(targetPending(hFail.receiptStore, MAIN_RECEIPT_OWNER_KEY, tidFail)?.state, "sending", "首轮轮询仍 pending 时保持 sending");
    assert.equal(await hFail.runNextTimer(), true);
    assert.equal(hFail.getInlineOp().editId, null, "轮询确认回退失败后必须退出编辑态");
    assert.equal(targetPending(hFail.receiptStore, MAIN_RECEIPT_OWNER_KEY, tidFail), null, "失败结案后清除 pending");
    assert.equal((await hFail.composer.listFailedRecoveries(tidFail)).length, 1, "失败结案后须保留编辑草稿供恢复");
    assert.ok(
      hFail.reloadCalls.some(c => c.tid === tidFail && c.force === true),
      "轮询确认回退后失败必须触发强制重读清理旧分支",
    );
    hFail.dispose();

    const tidOnb = "antigravity-fast-ack-poll-onboarding";
    const hOnb = createFullEditHarness({
      threadId: tidOnb,
      backend: "antigravity",
      initialTurns: [{ id: "o1", status: "completed", items: [{ id: "ou1", type: "userMessage", text: "旧问题" }] }],
      apiImpl: async (p, _body, opts) => {
        if (p === "/api/action/editMessage") return { requestId: opts?.idempotencyKey, state: "pending" };
        if (p.startsWith("/api/receipts/")) {
          const rid = decodeURIComponent(p.slice("/api/receipts/".length));
          return {
            requestId: rid,
            state: "failed",
            result: { ok: false, message: "需先完成首次引导", errorCode: "agyOnboardingRequired", onboardingCommand: "agy", instanceLabel: "本机 AGY" },
          };
        }
        return { ok: true };
      },
    });
    hOnb.startEdit("o1", "ou1", "旧问题", "需要引导");
    await hOnb.runSubmit();
    assert.equal(await hOnb.runNextTimer(), true);
    assert.equal(targetPending(hOnb.receiptStore, MAIN_RECEIPT_OWNER_KEY, tidOnb), null);
    assert.equal(hOnb.getInlineOp().editId, "ou1", "未回退的 agyOnboardingRequired 必须保留原行内编辑框");
    assert.equal(hOnb.onboardingCalls.length, 1);
    assert.equal((await hOnb.composer.listFailedRecoveries(tidOnb)).length, 0);
    hOnb.dispose();

    const tidUnk = "antigravity-fast-ack-unknown";
    const hUnk = createFullEditHarness({
      threadId: tidUnk,
      backend: "antigravity",
      initialTurns: [{ id: "k1", status: "completed", items: [{ id: "ku1", type: "userMessage", text: "旧问题" }] }],
      apiImpl: async p => {
        if (p === "/api/action/editMessage") throw Object.assign(new Error("网络中断"), { code: 503 });
        return { ok: true };
      },
    });
    hUnk.startEdit("k1", "ku1", "旧问题", "断网草稿");
    await hUnk.runSubmit();
    const unkPending = targetPending(hUnk.receiptStore, MAIN_RECEIPT_OWNER_KEY, tidUnk);
    assert.equal(unkPending?.state, "unknown");
    assert.equal(unkPending?.abandonableAfterMs, 180000, "进入 unknown 态必须写入 180s 放弃等待门限");
    assert.equal(hUnk.scheduledPolls.length, 1);
    assert.equal(hUnk.scheduledPolls[0].delayMs, 5000, "进入 unknown 态必须启动 5s 后台轮询");
    hUnk.dispose();
  }

  // 场景 5：实时流 item/updated 已在 HTTP 回包前确认接替，随后 HTTP 遭遇 503 网络闪断 -> 幂等按成功收尾，绝不误弹错误提示或重开轮询
  {
    const tid = "antigravity-stream-first-http-blip";
    let sentClientId = "";
    let rejectHttp;
    const h = createFullEditHarness({
      threadId: tid,
      backend: "antigravity",
      initialTurns: [
        { id: "b1", status: "completed", items: [{ id: "bu1", type: "userMessage", text: "第一轮" }] },
        { id: "b2", status: "completed", items: [{ id: "bu2", type: "userMessage", text: "旧问题" }] },
      ],
      apiImpl: async (p, body) => {
        if (p === "/api/action/editMessage") {
          sentClientId = body.clientUserMessageId;
          return await new Promise((_resolve, reject) => {
            rejectHttp = reject;
          });
        }
        return { ok: true };
      },
    });
    h.startEdit("b2", "bu2", "旧问题", "早到成功但 HTTP 闪断");
    const submitting = h.runSubmit();
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    h.bridge.receive({
      method: "item/updated",
      params: {
        threadId: tid,
        turnId: "b3",
        item: { id: "b3-user", type: "userMessage", clientId: sentClientId, content: [{ type: "text", text: "早到成功但 HTTP 闪断" }] },
      },
    });
    assert.equal(h.getInlineOp().editId, null);

    // HTTP 随后因连接闪断报错
    rejectHttp(Object.assign(new Error("连接中断"), { code: 503 }));
    await submitting;
    assert.equal(h.notices.length, 0, "流式已确认应用的编辑遇迟到 HTTP 503 绝不得弹出错误 Toast");
    assert.equal(h.scheduledPolls.length, 0, "流式已确认应用后绝不得再调度 5s 轮询");
    assert.equal(targetPending(h.receiptStore, MAIN_RECEIPT_OWNER_KEY, tid), null);
    assert.equal((await h.composer.listFailedRecoveries(tid)).length, 0);
    h.dispose();
  }

  // 场景 6：Codex 8s pending 后经 turn/started 直接携带原生 userMessage -> 完整保留原生 item（含附件与元数据）而不降级为合成占位
  {
    const tid = "codex-fast-ack-turn-started-item";
    let sentClientId = "";
    const h = createFullEditHarness({
      threadId: tid,
      backend: "codex",
      initialTurns: [
        { id: "x1", status: "completed", items: [{ id: "xu1", type: "userMessage", text: "第一轮" }] },
        { id: "x2", status: "completed", items: [{ id: "xu2", type: "userMessage", text: "旧问题" }] },
      ],
      apiImpl: async (p, body, opts) => {
        if (p === "/api/action/editMessage") {
          sentClientId = body.clientUserMessageId;
          return { requestId: opts?.idempotencyKey, state: "pending" };
        }
        return { ok: true };
      },
    });
    h.startEdit("x2", "xu2", "旧问题", "带图新提问");
    await h.runSubmit();
    h.bridge.receive({
      method: "turn/started",
      params: {
        threadId: tid,
        turnId: "x3",
        turn: {
          id: "x3",
          status: "inProgress",
          items: [
            {
              id: "xu3-native",
              type: "userMessage",
              clientId: sentClientId,
              sentAtMs: 1798181500000,
              remoteImages: [{ id: "img-keep-1", url: "/api/images/keep" }],
              content: [{ type: "text", text: "带图新提问" }],
            },
          ],
        },
      },
    });
    assert.equal(h.getInlineOp().editId, null, "turn/started 匹配结案必须同步清空编辑态");
    assert.equal(h.timers.size, 0, "turn/started 匹配结案必须取消 2s 轮询");
    const turns = h.liveStore.getState().byThreadId[tid].turns;
    assert.deepEqual(
      turns.map(t => t.id),
      ["x1", "x3"],
    );
    assert.equal(turns[1].items[0].id, "xu3-native", "必须保留 turn/started 原生 userMessage 条目而非退化为合成占位");
    assert.equal(turns[1].items[0].remoteConfirmedInput, undefined);
    assert.equal(turns[1].items[0].remoteImages?.[0]?.id, "img-keep-1", "原生 userMessage 附件信息必须完整保留");
    h.dispose();
  }

  // 场景 7：后台会话 item/updated 遇 cutIndex < 0 不抢切前台，且按 threadId 隔离不误清当前前台会话编辑框
  {
    const tidBg = "antigravity-bg-cut-miss";
    const tidFg = "antigravity-fg-active";
    const { live: live2, receipt: receipt2, sb: sb2, sessionStore: sess2 } = createLiveStore02Fixture();
    sess2.getState().syncFromCoreState({ selectedThreadId: tidFg, connected: true, transportConnected: true, deviceId: "dev-bg" });
    live2.getState().putLiveSnapshot(tidBg, { thread: { id: tidBg, backend: "antigravity", status: { type: "idle" } }, turns: [], syncState: "live" });
    receipt2.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "cid-bg-1",
      receiptId: "rcpt-bg-1",
      threadId: tidBg,
      action: "editMessage",
      state: "sending",
      editPayload: { threadId: tidBg, turnId: "bg-missing", messageId: "bgu1", clientUserMessageId: "cid-bg-1" },
    });
    const fgForceSelects = [];
    let fgEditThread = tidFg;
    const bridgeBg = createWorkspaceEventsBridge({
      sessionStore: sess2,
      sidebarStore: sb2,
      threadLiveStore: live2,
      receiptStore: receipt2,
      onCancelMessageEdit: tid => {
        if (!tid || fgEditThread === tid) fgEditThread = null;
      },
      onForceSelectThread: tid => fgForceSelects.push(tid),
    });
    bridgeBg.receive({
      method: "item/updated",
      params: {
        threadId: tidBg,
        turnId: "bg-new",
        item: { id: "bg-new-u", type: "userMessage", clientId: "cid-bg-1", content: [{ type: "text", text: "后台新消息" }] },
      },
    });
    assert.equal(fgForceSelects.length, 0, "后台会话 cutIndex < 0 不得调用 onForceSelectThread 抢切前台会话");
    assert.equal(fgEditThread, tidFg, "后台会话清编辑态按 threadId 隔离，不得误清前台其他会话的编辑框");
    assert.equal(live2.getState().byThreadId[tidBg], undefined, "后台会话切点缺失时应清理旧 live 切片以便切回重读");
    assert.equal(targetPending(receipt2, MAIN_RECEIPT_OWNER_KEY, tidBg), null);
    bridgeBg.dispose();
  }

  // 场景 8：重连 recoverPendingSends 立即唤醒已进入 8s 轮询池的 sending 回执 + 人工解除 editMessage 锁定同步清编辑态 + agyOnboardingFailure 清 editProgressStage
  {
    const tid = "codex-fast-ack-reconnect-and-manual";
    let receiptPolls = 0;
    let pollResponse = { state: "pending" };
    const h = createFullEditHarness({
      threadId: tid,
      backend: "codex",
      initialTurns: [{ id: "m1", status: "completed", items: [{ id: "mu1", type: "userMessage", text: "旧问题" }] }],
      apiImpl: async (p, _body, opts) => {
        if (p === "/api/action/editMessage") return { requestId: opts?.idempotencyKey, state: "pending" };
        if (p.startsWith("/api/receipts/")) {
          receiptPolls += 1;
          const rid = decodeURIComponent(p.slice("/api/receipts/".length));
          return { requestId: rid, ...pollResponse };
        }
        if (p === "/api/read/sendState") return { ok: true, confirmed: false };
        return { ok: true };
      },
    });
    h.startEdit("m1", "mu1", "旧问题", "重连测试");
    await h.runSubmit();
    assert.equal(h.timers.size, 1);

    // 断线重连立即唤醒已处于 8s 轮询池的 sending 回执
    await h.composer.recoverPendingSends(async () => {});
    assert.equal(receiptPolls, 1, "重连 recoverPendingSends 必须立即唤醒已入轮询池的 8s Fast-Ack 回执");

    // 用户点击「已人工确认」解除 editMessage 锁定 -> 必须先退出编辑态再清 pending/重读，防止误报缺失退出
    const unlocked = await h.composer.manualConfirmPendingReceipt(MAIN_RECEIPT_OWNER_KEY, {
      threadId: tid,
      confirm: async () => true,
      isOnline: () => true,
      getCurrentThreadId: () => tid,
    });
    assert.equal(unlocked, true);
    assert.equal(h.getInlineOp().editId, null, "manualConfirmPendingReceipt 解除 editMessage 锁定时必须同步退出行内编辑态");
    assert.equal(targetPending(h.receiptStore, MAIN_RECEIPT_OWNER_KEY, tid), null);
    h.dispose();

    // AST 核对 WorkspaceRootApp.onAgyOnboardingFailure 必须清空残留的 editBusy 与 editProgressStage（不绑定参数名）
    const rootAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
    const onboardingProp = findAstNodes(
      rootAst.program,
      n =>
        n.type === "Property" &&
        n.key?.type === "Identifier" &&
        n.key.name === "onAgyOnboardingFailure" &&
        (n.value?.type === "ArrowFunctionExpression" || n.value?.type === "FunctionExpression"),
    )[0];
    assert.ok(onboardingProp, "WorkspaceRootApp 须注册 onAgyOnboardingFailure 回调");
    const refAssign = findAstNodes(onboardingProp.value, n => n.type === "AssignmentExpression" && getMemberPath(n.left) === "inlineOpRef.current")[0];
    assert.equal(
      getStaticStringValue(getObjProp(refAssign?.right, "editProgressStage")?.value),
      "",
      "onAgyOnboardingFailure 必须同步清空 inlineOpRef.current.editProgressStage",
    );
    assert.equal(getObjProp(refAssign?.right, "editBusy")?.value?.value, false, "onAgyOnboardingFailure 必须同步清空 inlineOpRef.current.editBusy");
    const setInlineCall = findCalls(onboardingProp.value, "setInlineOp")[0];
    const updaterObj = unwrapTsExpr(setInlineCall?.arguments?.[0]?.body);
    assert.equal(
      getStaticStringValue(getObjProp(updaterObj, "editProgressStage")?.value),
      "",
      "onAgyOnboardingFailure 必须同步清空 React state editProgressStage",
    );
    assert.equal(getObjProp(updaterObj, "editBusy")?.value?.value, false, "onAgyOnboardingFailure 必须同步清空 React state editBusy");
  }
});

test("扩展防线回归：设置页保存默认权限保留旧 newChat.permissionMode 记忆且刷新权限目录缓存", async () => {
  // 通过 AST 核验四处联动边界（无正则）：仅刷新目录缓存，保留用户上一次新建权限选择记忆（newChat[id].permissionMode）与当前草稿选择
  const permAst = parseTsxFile(path.resolve("apps/elves-workspace/src/pages/settings/agents/PermissionsSection.tsx"));
  const runtimeAst = parseTsxFile(runtimeFilePath);
  const auxAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"));
  const rootAppAst = parseTsxFile(path.resolve("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));

  const rememberCalls = findCalls(permAst.program, p => Boolean(p?.endsWith(".rememberInstancePermissionCatalog")));
  assert.ok(
    rememberCalls.some(c => getMemberPath(c.arguments?.[1]) === "mergedResult.raw"),
    "PermissionsSection 保存成功后必须调用 rememberInstancePermissionCatalog(id, mergedResult.raw)",
  );
  assert.equal(
    findAstNodes(permAst.program, n => n.type === "Identifier" && n.name === "resetNewChatChoice").length,
    0,
    "PermissionsSection 不得引用 resetNewChatChoice",
  );
  assert.equal(
    findCalls(permAst.program, p => p === "saveSharedSettings" || Boolean(p?.endsWith(".saveSharedSettings"))).some(call => {
      const newChatVal = getObjProp(call.arguments?.[0], "newChat")?.value;
      return Boolean(
        newChatVal &&
          findAstNodes(
            newChatVal,
            n =>
              n.type === "Property" &&
              getPropertyKeyName(n.key, n.computed, true) === "permissionMode" &&
              unwrapTsExpr(n.value)?.type === "Literal" &&
              unwrapTsExpr(n.value)?.value === null,
          ).length,
      );
    }),
    false,
    "PermissionsSection 保存默认权限时不得清空 newChat.<id>.permissionMode",
  );

  const hostActionsProp = findAstNodes(
    runtimeAst.program,
    n => n.type === "Property" && n.key?.type === "Identifier" && n.key.name === "hostActions" && unwrapTsExpr(n.value)?.type === "ObjectExpression",
  ).find(prop => Boolean(getObjProp(unwrapTsExpr(prop.value), "rememberInstancePermissionCatalog")));
  assert.ok(hostActionsProp, "useWorkspaceRuntime.hostActions 必须注入 rememberInstancePermissionCatalog");
  const hostActionsObj = unwrapTsExpr(hostActionsProp.value);
  assert.equal(getObjProp(hostActionsObj, "resetNewChatChoice"), null, "useWorkspaceRuntime.hostActions 不得暴露 resetNewChatChoice");
  assert.equal(
    findCalls(runtimeAst.program, p => p === "pruneStaleDraftScopes" || Boolean(p?.endsWith(".pruneStaleDraftScopes"))).length,
    0,
    "useWorkspaceRuntime 不得调用 pruneStaleDraftScopes",
  );
  const isDetailPath = p => p === "detail" || Boolean(p?.endsWith(".detail"));
  const hasDetailResetNewChatChoice = program =>
    hasAstNode(program, n => {
      if (n.type === "MemberExpression") {
        const p = getMemberPath(n);
        if (p === "detail.resetNewChatChoice" || Boolean(p?.endsWith(".detail.resetNewChatChoice"))) return true;
      }
      if (
        (n.type === "VariableDeclarator" && n.id?.type === "ObjectPattern" && n.init) ||
        (n.type === "AssignmentExpression" && n.left?.type === "ObjectPattern" && n.right)
      ) {
        const pattern = n.type === "VariableDeclarator" ? n.id : n.left;
        const source = n.type === "VariableDeclarator" ? n.init : n.right;
        const touchesDetail = hasAstNode(source, s => isDetailPath(getMemberPath(s)));
        if (
          touchesDetail &&
          hasAstNode(pattern, prop => prop.type === "Property" && getPropertyKeyName(prop.key, prop.computed, true) === "resetNewChatChoice")
        ) {
          return true;
        }
      }
      if (n.type === "Property" && getPropertyKeyName(n.key, n.computed, true) === "detail" && n.value?.type === "ObjectPattern") {
        return hasAstNode(n.value, prop => prop.type === "Property" && getPropertyKeyName(prop.key, prop.computed, true) === "resetNewChatChoice");
      }
      return false;
    });
  assert.equal(hasDetailResetNewChatChoice(rootAppAst.program), false, "WorkspaceRootApp 不得消费 detail.resetNewChatChoice");
  assert.equal(hasDetailResetNewChatChoice(auxAst.program), false, "useWorkspaceRootAux 不得消费 detail.resetNewChatChoice");
});

test("AC-R2-05：撤回定时消息前强制落盘 recoveryStore，失败/换授权阻断撤回，成功落盘后清理，未知/超时保留并兼容重连恢复", async () => {
  const schedMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/scheduledMessageController.ts");
  const { createRecoveryStore } = await import("../assets/harness/recovery-store.js");
  const idbTables = { records: new Map(), images: new Map(), meta: new Map() };
  const realRecoveryStore = createRecoveryStore({ indexedDB: createFakeIndexedDb(idbTables) });
  const scope = JSON.stringify(["dev-sched-1", 1700001000000]);
  await realRecoveryStore.activate(scope, { replace: true });

  const futureSendAt = Date.now() + 600_000;
  const origDraft = { threadId: "t-sched-r2", prompt: "必须受保护的定时消息", quotes: [], images: [], files: [] };
  const item = { id: "sm-r2-1", threadId: "t-sched-r2", status: "pending", sendAtMs: futureSendAt, updatedAtMs: 500, canEdit: true };

  let actionMode = "completed";
  let persistedDuringPost = null;
  let postCount = 0;
  let authChangedCount = 0;
  const registeredPending = [];
  const notices = [];

  const ctrl = schedMod.createScheduledMessageController({
    callJson: async (apiPath, body) => {
      if (apiPath === "/api/read/scheduledMessage") {
        return { ok: true, threadId: body.threadId, messageId: body.messageId, sendAtMs: futureSendAt, draft: origDraft };
      }
      if (apiPath === "/api/action/withdrawScheduledMessage") {
        postCount += 1;
        const listed = await realRecoveryStore.listMany(scope, ["pending", "active"]);
        persistedDuringPost = listed;
        if (actionMode === "completed") {
          return { state: "completed", result: { ok: true, threadId: body.threadId, messageId: body.messageId, sendAtMs: futureSendAt, draft: origDraft } };
        }
        if (actionMode === "pending") return { state: "pending", result: {} };
        if (actionMode === "failed") return { state: "failed", result: { ok: false, message: "已被发送" } };
        if (actionMode === "409") throw Object.assign(new Error("版本冲突"), { code: 409 });
        throw Object.assign(new Error("网关超时"), { code: 503 });
      }
      return { messages: [], revision: 1 };
    },
    isConnected: () => true,
    isHidden: () => false,
    isPageLeaving: () => false,
    isSupported: () => true,
    isWithdrawalSupported: () => true,
    isReadOnly: () => false,
    getSelectedThreadId: () => "t-sched-r2",
    getScopeKey: () => `main:${scope}:t-sched-r2`,
    getAuthScope: () => scope,
    getDeviceId: () => "dev-sched-1",
    getSelectionToken: () => "sel-r2",
    recoveryStore: realRecoveryStore,
    onAuthorizationChanged: () => {
      authChangedCount += 1;
    },
    onRegisterPendingWithdrawal: rec => registeredPending.push(rec),
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });

  // 1) 正常撤回：POST 执行前 recoveryStore 已有 pending+active 记录；onDraftReady 接手后清理干净
  let draftReadySeenStillPersisted = false;
  const okRes = await ctrl.withdrawScheduledMessageForEdit(item, {
    withdrawalId: "wd-ok-1",
    onDraftReady: async () => {
      const [p] = await realRecoveryStore.listMany(scope, ["pending"]);
      draftReadySeenStillPersisted = p.some(e => e.id === "wd-ok-1");
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(persistedDuringPost?.[0]?.[0]?.value?.action, "withdrawScheduledMessage");
  assert.equal(persistedDuringPost?.[0]?.[0]?.value?.scheduledMessageData?.messageId, "sm-r2-1");
  assert.equal(persistedDuringPost?.[1]?.[0]?.id, "wd-ok-1");
  assert.equal(draftReadySeenStillPersisted, true, "草稿尚未接手前不得提前清理 recoveryStore");
  const afterOk = await realRecoveryStore.listMany(scope, ["pending", "active"]);
  assert.equal(afterOk[0].length, 0);
  assert.equal(afterOk[1].length, 0);

  // 2) pending / 503 未知结果：必须保留 recoveryStore 记录并登记待核对回执
  actionMode = "pending";
  const pendingRes = await ctrl.withdrawScheduledMessageForEdit(item, { withdrawalId: "wd-pend-1" });
  assert.equal(pendingRes.ok, false);
  const afterPend = await realRecoveryStore.listMany(scope, ["pending", "active"]);
  assert.equal(
    afterPend[0].some(e => e.id === "wd-pend-1"),
    true,
    "pending 结果必须保留 pending 记录",
  );
  assert.equal(
    afterPend[1].some(e => e.id === "wd-pend-1"),
    true,
    "pending 结果必须保留 active 记录",
  );
  assert.equal(registeredPending.at(-1)?.id, "wd-pend-1");
  assert.equal(registeredPending.at(-1)?.action, "withdrawScheduledMessage");

  actionMode = "503";
  const timeoutRes = await ctrl.withdrawScheduledMessageForEdit(item, { withdrawalId: "wd-503-1" });
  assert.equal(timeoutRes.ok, false);
  const after503 = await realRecoveryStore.listMany(scope, ["pending"]);
  assert.equal(
    after503[0].some(e => e.id === "wd-503-1"),
    true,
    "503 超时结果未知必须保留 recoveryStore 记录",
  );

  // 2b) 端到端核验重连 restorePrivateInputs 能直接读出上述持久化记录并登记至协议层回执注册表
  const receiptRegMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/receipt-registry.ts");
  const origAct = coreStoresMod.recoveryStore.activate;
  const origListMany = coreStoresMod.recoveryStore.listMany;
  const origRemove = coreStoresMod.recoveryStore.remove;
  const prevSess = coreStateMod.session;
  const reconnectSession = { device: { id: "dev-sched-1", createdAtMs: 1700001000000 }, capabilities: {} };
  coreStateMod.setSession(reconnectSession);
  coreStoresMod.recoveryStore.activate = (s, o) => realRecoveryStore.activate(s, o);
  coreStoresMod.recoveryStore.listMany = (s, k) => realRecoveryStore.listMany(s, k);
  coreStoresMod.recoveryStore.remove = (s, k, id) => realRecoveryStore.remove(s, k, id);
  try {
    const hooks = buildMinimalPendingHostHooks({ authEpoch: 1, deviceId: "dev-sched-1", authScope: scope, authenticated: true, readOnly: false });
    await hooks.restorePrivateInputs(reconnectSession, { replace: false });
    const restoredRec = receiptRegMod.receiptById("wd-pend-1");
    assert.equal(restoredRec?.action, "withdrawScheduledMessage");
    assert.equal(restoredRec?.payload?.messageId, "sm-r2-1");
    assert.equal(restoredRec?.scheduledMessageData?.draft?.prompt, "必须受保护的定时消息");
    receiptRegMod.removeReceipt(restoredRec);
    const restored503 = receiptRegMod.receiptById("wd-503-1");
    if (restored503) receiptRegMod.removeReceipt(restored503);
  } finally {
    coreStoresMod.recoveryStore.activate = origAct;
    coreStoresMod.recoveryStore.listMany = origListMany;
    coreStoresMod.recoveryStore.remove = origRemove;
    coreStateMod.setSession(prevSess);
  }

  // 3) 明确 failed / 409：服务端未删除，清理本次对应记录
  actionMode = "409";
  const conflictRes = await ctrl.withdrawScheduledMessageForEdit(item, { withdrawalId: "wd-409-1" });
  assert.equal(conflictRes.ok, false);
  const after409 = await realRecoveryStore.listMany(scope, ["pending", "active"]);
  assert.equal(
    after409[0].some(e => e.id === "wd-409-1"),
    false,
    "409 明确未删除应清理本次 recoveryStore 记录",
  );
  assert.equal(
    after409[1].some(e => e.id === "wd-409-1"),
    false,
  );

  // 4) 跨页换授权（RecoveryAuthorizationError）：阻断撤回绝不发 POST，并触发 onAuthorizationChanged
  const postsBeforeAuth = postCount;
  await realRecoveryStore.activate(JSON.stringify(["dev-other", 1700009999999]), { replace: true });
  const authBlocked = await ctrl.withdrawScheduledMessageForEdit(item, { withdrawalId: "wd-auth-1" });
  assert.equal(authBlocked.ok, false);
  assert.equal(postCount, postsBeforeAuth, "RecoveryAuthorizationError 时绝不得发起 withdrawScheduledMessage POST");
  assert.equal(authChangedCount, 1, "RecoveryAuthorizationError 时须触发 onAuthorizationChanged 自愈");
  assert.match(authBlocked.reason ?? "", /授权已在其他页面更换/);

  // 5) 存储写入失败（QuotaExceededError）：绝不降级无备份裸发请求
  let quotaPostCalled = false;
  const quotaCtrl = schedMod.createScheduledMessageController({
    callJson: async apiPath => {
      if (apiPath === "/api/read/scheduledMessage") {
        return { ok: true, threadId: "t-sched-r2", messageId: "sm-r2-1", sendAtMs: futureSendAt, draft: origDraft };
      }
      if (apiPath === "/api/action/withdrawScheduledMessage") quotaPostCalled = true;
      return { messages: [], revision: 1 };
    },
    isConnected: () => true,
    isHidden: () => false,
    isPageLeaving: () => false,
    isSupported: () => true,
    isWithdrawalSupported: () => true,
    isReadOnly: () => false,
    getSelectedThreadId: () => "t-sched-r2",
    getScopeKey: () => "k-quota",
    getAuthScope: () => scope,
    recoveryStore: {
      activate: async () => {},
      put: async () => {
        throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
      },
      remove: async () => {},
    },
  });
  const quotaRes = await quotaCtrl.withdrawScheduledMessageForEdit(item, { withdrawalId: "wd-quota-1" });
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaPostCalled, false, "recoveryStore 写入失败时绝不得裸发撤回请求");
  ctrl.dispose();
  quotaCtrl.dispose();
});

test("AC-R2-10：跨授权隔离权限与 Fast 乐观覆盖，Claude 未配置 defaultMode 保持空值", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  // 1) Claude 已有会话未显式设置（"" 或 "configured"）且 nativePermissionMode/catalogDefaultMode 均为空时保持返回 ""
  assert.equal(
    auxMod.resolveExistingThreadPermissionMode({ backend: "claude", threadPermissionMode: "", nativePermissionMode: "", catalogDefaultMode: "" }),
    "",
  );
  assert.equal(
    auxMod.resolveExistingThreadPermissionMode({ backend: "claude", threadPermissionMode: "configured", nativePermissionMode: null, catalogDefaultMode: "" }),
    "",
  );
  // 显式值与 Codex 语义不受影响
  assert.equal(
    auxMod.resolveExistingThreadPermissionMode({ backend: "claude", threadPermissionMode: "plan", nativePermissionMode: "", catalogDefaultMode: "" }),
    "plan",
  );
  assert.equal(
    auxMod.resolveExistingThreadPermissionMode({ backend: "codex", threadPermissionMode: "", nativePermissionMode: "", catalogDefaultMode: "" }),
    "configured",
  );

  // 2) AC-R2-10：跨 authScope 隔离 threadPermissionOverride 与 threadFastOverride，杜绝切授权落回同 threadId 串读旧覆盖
  const permOverride = { scope: "scope-rw", threadId: "t-same", mode: "full-access", baseRevision: 3 };
  assert.equal(
    auxMod.resolveScopedThreadPermissionOverride({
      authScope: "scope-rw",
      selectedThreadId: "t-same",
      override: permOverride,
      serverPermissionMode: "auto",
      serverPermissionRevision: 3,
    }),
    "full-access",
  );
  assert.equal(
    auxMod.resolveScopedThreadPermissionOverride({
      authScope: "scope-ro",
      selectedThreadId: "t-same",
      override: permOverride,
      serverPermissionMode: "auto",
      serverPermissionRevision: 3,
    }),
    null,
    "切换 authScope 后绝不得沿用旧授权的权限乐观覆盖",
  );
  const fastOverride = { scope: "scope-rw", threadId: "t-same", enabled: true };
  assert.equal(auxMod.resolveScopedThreadFastOverride({ authScope: "scope-rw", selectedThreadId: "t-same", override: fastOverride, fallback: false }), true);
  assert.equal(
    auxMod.resolveScopedThreadFastOverride({ authScope: "scope-ro", selectedThreadId: "t-same", override: fastOverride, fallback: false }),
    false,
    "切换 authScope 后绝不得沿用旧授权的 Fast 乐观覆盖",
  );
});

test("AC-R2-11：被 threadLiveStore LRU 驱逐的后台非活跃会话收到 thread/settings/updated 同步更新 threadDisplays 与 readCache 且不写空壳", async () => {
  const { createReadCache } = await import("../assets/harness/recovery-store.js");
  const threadCacheMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-cache.ts");
  const threadDisplayMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/thread-display.ts");

  const idbTables = { records: new Map(), images: new Map(), meta: new Map() };
  const hostReadCache = createReadCache({ indexedDB: createFakeIndexedDb(idbTables) });
  const testSession = { device: { id: "dev-r2-11", createdAtMs: 1700003000000 }, capabilities: {} };
  const testScope = capabilitiesProtoMod.privateInputScope(testSession);

  const prevSession = coreStateMod.session;
  const prevReadScope = threadCacheMod.readScope;
  const prevBoundCache = threadCacheMod.getActiveReadCache();
  coreStateMod.setSession(testSession);
  threadCacheMod.setReadScope(testScope);
  threadCacheMod.bindReadCache(hostReadCache);
  threadCacheMod.threadDisplays.clear();
  await hostReadCache.activate(testScope);

  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
  sessionStore.setState({ selectedThreadId: "active-thread-11" });
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
  });

  try {
    // 1) 已被 threadLiveStore 和 threadDisplays 驱逐，但 readCache("thread", id) 中已有历史快照的后台会话
    await hostReadCache.put(testScope, "thread", "bg-evicted-11", {
      id: "bg-evicted-11",
      backend: "claude",
      model: "claude-sonnet-4",
      reasoningEffort: "medium",
      fastMode: false,
      permissionMode: "default",
      permissionRevision: 2,
      goal: { objective: "保留原有目标", status: "active" },
    });
    assert.equal(live.getState().byThreadId["bg-evicted-11"], undefined);
    assert.equal(threadCacheMod.threadDisplays.has(threadCacheMod.threadDisplayKey("bg-evicted-11")), false);

    // 乱序旧 permissionRevision=1 须被单调保护忽略，但 model / fastMode 仍生效
    bridge.receive({
      method: "thread/settings/updated",
      params: {
        threadId: "bg-evicted-11",
        permissionMode: "plan",
        permissionRevision: 1,
        model: "claude-opus-4",
        fastMode: true,
      },
    });
    // 推进 permissionRevision=3 携 nativeSettings 同步落盘
    bridge.receive({
      method: "thread/settings/updated",
      params: {
        threadId: "bg-evicted-11",
        permissionMode: "acceptEdits",
        permissionRevision: 3,
        reasoningEffort: "high",
        nativeSettings: { permissionMode: "acceptEdits", changes: { permissionMode: { requested: "acceptEdits", state: "applied" } } },
      },
    });
    // 等待异步 readCache 串行合并写回完成
    await threadDisplayMod.syncThreadSettingsDisplayCache("bg-evicted-11", {});

    assert.equal(live.getState().byThreadId["bg-evicted-11"], undefined, "后台已驱逐会话不得向 threadLiveStore 写入无 turns 空壳");
    const persistedBg = await hostReadCache.get(testScope, "thread", "bg-evicted-11");
    assert.equal(persistedBg?.permissionMode, "acceptEdits");
    assert.equal(persistedBg?.permissionRevision, 3);
    assert.equal(persistedBg?.nativeSettings?.permissionMode, "acceptEdits");
    assert.equal(persistedBg?.model, "claude-opus-4");
    assert.equal(persistedBg?.reasoningEffort, "high");
    assert.equal(persistedBg?.fastMode, true);
    assert.equal(persistedBg?.goal?.objective, "保留原有目标", "增量更新设置不得覆盖已有 goal 等展示字段");

    // 2) 仍在 threadDisplays 中但已被 threadLiveStore 驱逐的后台会话 -> 立即同步更新 threadDisplays 与 readCache
    threadDisplayMod.rememberThreadDisplay({
      id: "bg-display-11",
      backend: "antigravity",
      model: "gemini-2.5",
      permissionMode: "default",
      permissionRevision: 4,
    });
    bridge.receive({
      method: "thread/settings/updated",
      params: {
        threadId: "bg-display-11",
        permissionMode: "bypassPermissions",
        permissionRevision: 5,
        nativeSettings: { permissionMode: "bypassPermissions", changes: {} },
      },
    });
    const updatedDisplay = threadCacheMod.threadDisplays.get(threadCacheMod.threadDisplayKey("bg-display-11"));
    assert.equal(updatedDisplay?.permissionMode, "bypassPermissions");
    assert.equal(updatedDisplay?.permissionRevision, 5);
    assert.equal(updatedDisplay?.nativeSettings?.permissionMode, "bypassPermissions");
    const persistedInDisp = await hostReadCache.get(testScope, "thread", "bg-display-11");
    assert.equal(persistedInDisp?.permissionMode, "bypassPermissions");
    assert.equal(persistedInDisp?.permissionRevision, 5);

    // 3) 从未加载过的会话：readCache 与 threadDisplays 中均无记录，收到 thread/settings/updated 绝不写入残缺空壳
    bridge.receive({
      method: "thread/settings/updated",
      params: { threadId: "never-loaded-11", permissionMode: "plan", permissionRevision: 1, model: "gpt-5" },
    });
    await threadDisplayMod.syncThreadSettingsDisplayCache("never-loaded-11", {});
    assert.equal(live.getState().byThreadId["never-loaded-11"], undefined);
    assert.equal(threadCacheMod.threadDisplays.has(threadCacheMod.threadDisplayKey("never-loaded-11")), false);
    assert.equal(await hostReadCache.get(testScope, "thread", "never-loaded-11"), null, "未加载过的会话绝不得凭空写入残缺空壳快照");
  } finally {
    threadCacheMod.bindReadCache(prevBoundCache);
    threadCacheMod.setReadScope(prevReadScope);
    threadCacheMod.threadDisplays.clear();
    coreStateMod.setSession(prevSession);
  }
});

test("阶段 0.6-5（Codex P3）：turn/completed 的 itemsView 为 summary 或 notLoaded 时原地按编号更新并按序补新项，绝不删除或重排已有条目", () => {
  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
  const threadId = "codex-p3-summary";
  sessionStore.setState({ selectedThreadId: threadId });
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
    getSelectedThreadId: () => threadId,
  });

  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [
          { id: "u-first", type: "userMessage", content: [{ type: "text", text: "【首】跑命令" }] },
          { id: "cmd-1", type: "commandExecution", status: "completed", command: "sleep 3" },
          { id: "u-jia", type: "userMessage", clientId: "cid-jia", content: [{ type: "text", text: "【甲】补充" }] },
          { id: "cmd-2", type: "commandExecution", status: "completed", command: "sleep 3" },
          { id: "u-yi", type: "userMessage", clientId: "cid-yi", content: [{ type: "text", text: "【乙】补充" }] },
          { id: "msg-final", type: "agentMessage", status: "inProgress", text: "甲收到…" },
        ],
      },
    ],
    updatedAt: 1000,
  });

  // 1) Codex turn/completed 仅带 itemsView: "summary"（只有最后一条总结）
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-1",
      turn: {
        id: "turn-1",
        status: "completed",
        itemsView: "summary",
        items: [
          { id: "msg-final", type: "agentMessage", status: "completed", phase: "final_answer", text: "甲收到，乙收到。" },
          { id: "msg-tail", type: "agentMessage", status: "completed", text: "补充尾注" },
        ],
      },
    },
  });

  const turnAfterSummary = live.getState().byThreadId[threadId]?.turns.find(t => t.id === "turn-1");
  assert.deepEqual(
    turnAfterSummary?.items.map(i => i.id),
    ["u-first", "cmd-1", "u-jia", "cmd-2", "u-yi", "msg-final", "msg-tail"],
    "itemsView=summary 时必须保留全部已有提问/过程/引导且不重排，仅按编号更新 msg-final 并按序补上新条目 msg-tail",
  );
  assert.equal(turnAfterSummary?.items.find(i => i.id === "msg-final")?.text, "甲收到，乙收到。");
  assert.equal(turnAfterSummary?.status, "completed");

  // 2) itemsView: "notLoaded" 携带部分条目同样不得删除或重排已有条目
  live.getState().ingestTurnsPatch(threadId, {
    mode: "upsert",
    turns: [
      {
        id: "turn-2",
        status: "inProgress",
        items: [
          { id: "u-2", type: "userMessage", content: [{ type: "text", text: "第二轮" }] },
          { id: "cmd-2-1", type: "commandExecution", status: "completed", command: "echo hi" },
        ],
      },
    ],
    updatedAt: 2000,
  });
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-2",
      turn: {
        id: "turn-2",
        status: "completed",
        itemsView: "notLoaded",
        items: [{ id: "m-2", type: "agentMessage", status: "completed", phase: "final_answer", text: "完成" }],
      },
    },
  });
  const turn2 = live.getState().byThreadId[threadId]?.turns.find(t => t.id === "turn-2");
  assert.deepEqual(
    turn2?.items.map(i => i.id),
    ["u-2", "cmd-2-1", "m-2"],
    "itemsView=notLoaded 时同样不得删除已有提问与过程，仅追加新条目",
  );
});

test("阶段 0.6-7（AGY P11）：补读指纹与 eventsBridge 同步比对所有未结束轮次，AGY 拆轮漏发前轮结束通知后仍补读收敛停止按钮", async () => {
  const liveStoreProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/live-store.ts");
  const { live, receipt, sb, sessionStore } = createLiveStore02Fixture();
  const threadId = "antigravity-p11-split";
  sessionStore.setState({ selectedThreadId: threadId });

  const makeTurn1 = status => ({ id: "turn-1", status, items: [{ id: "u-1", type: "userMessage", content: [{ type: "text", text: "首" }] }] });
  const completedTurn2 = {
    id: "turn-2",
    status: "completed",
    items: [
      { id: "u-2", type: "userMessage", content: [{ type: "text", text: "甲" }] },
      { id: "a-2", type: "agentMessage", status: "completed", phase: "final_answer", text: "完成" },
    ],
  };

  // 1) liveThreadMatchesFingerprint 纯函数断言：本地 turn-1 仍 inProgress、turn-2 已 completed，服务端指纹仅描述最后一轮 turn-2 completed
  const splitStoreView = {
    hydrated: true,
    syncState: "live",
    knownTurnCount: 2,
    thread: { id: threadId, status: { type: "idle" } },
    turns: new Map([
      ["turn-1", makeTurn1("inProgress")],
      ["turn-2", completedTurn2],
    ]),
  };
  const serverIdleThread = {
    id: threadId,
    status: { type: "idle" },
    historyFingerprint: {
      latestTurnId: "turn-2",
      latestTurnStatus: "completed",
      turnCount: 2,
      latestItemCount: 2,
      incompleteItemCount: 0,
      latestItemId: "a-2",
      latestItemStatus: "completed",
      latestItemContentLen: 2,
    },
  };
  assert.equal(
    liveStoreProto.liveThreadMatchesFingerprint(splitStoreView, serverIdleThread),
    false,
    "P11：即使最后一轮 turn-2 与指纹完全一致，存在其他未结束轮次 turn-1(inProgress) 时指纹比对必须返回 false",
  );

  // 2) 端到端链路：eventsBridge 收到拆轮后的 turn/completed(turn-2)（漏发 turn-1 结束）-> 标 stale -> reloadThread(skipInitialHistoryIfFresh:true) 必拉 history 并清除停止态
  const historyCalls = [];
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [makeTurn1("inProgress")],
    syncState: "live",
    updatedAt: 1000,
  });
  live.getState().ingestStatus(threadId, { status: { type: "active" }, updatedAt: 1000 });

  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
    getSelectedThreadId: () => threadId,
  });
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-2",
      turn: completedTurn2,
    },
  });
  assert.equal(live.getState().byThreadId[threadId]?.syncState, "stale", "P11：收到拆轮末轮 turn/completed 且仍有未结束前轮时必须标 stale");

  const ctrl = convCtrlMod.createConversationController({
    paneKind: "main",
    initialThreadId: threadId,
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sb,
    sessionStore,
    transport: {
      getAuthEpoch: () => 1,
      getAuthScope: () => "local",
      isReadOnly: () => false,
      requestJson: async reqPath => {
        if (reqPath === "/api/read/thread") return { thread: serverIdleThread };
        if (reqPath === "/api/read/history") {
          historyCalls.push(reqPath);
          return {
            threadId,
            data: [makeTurn1("completed"), completedTurn2],
            turnIds: ["turn-1", "turn-2"],
            totalTurns: 2,
          };
        }
        return {};
      },
    },
  });
  try {
    await ctrl.reloadThread(threadId, { skipInitialHistoryIfFresh: true });
    assert.equal(historyCalls.length, 1, "P11：补读必须拉取 /api/read/history 收敛残留未结束轮次");
    assert.equal(isThreadSliceActive(live.getState().byThreadId[threadId]), false, "P11：补读完成后所有轮次终态收敛，不再显示停止按钮");

    // 3) 即使本地 syncState 仍为 live（未经过 eventsBridge 标 stale），reloadThread(skipInitialHistoryIfFresh:true) 也必须因非末轮 inProgress 触发补拉
    live.getState().ingestTurnsPatch(threadId, {
      mode: "replace",
      turns: [makeTurn1("inProgress"), completedTurn2],
      syncState: "live",
      updatedAt: 2000,
    });
    await ctrl.reloadThread(threadId, { skipInitialHistoryIfFresh: true });
    assert.equal(historyCalls.length, 2, "P11：syncState=live 且存在非末轮 inProgress 时不得跳过历史补读");
    assert.equal(isThreadSliceActive(live.getState().byThreadId[threadId]), false, "P11：二次补读收敛后必须清除停止按钮");
  } finally {
    ctrl.dispose();
  }
});

test("阶段 2-2：composerDraftStore 独立托管主会话草稿、rebindSeq、handleRef 身份绑定与细粒度选择器", async () => {
  const draftStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/composerDraftStore.ts");
  const store = draftStoreMod.createComposerDraftStore();

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // 1) 普通打字仅变更 draft.text，细粒度低频选择器保持严格相等，避免触发根组件重算
  const initialState = store.getState();
  assert.equal(draftStoreMod.selectMainComposerQuoteCount(initialState), 0);
  assert.equal(draftStoreMod.selectMainComposerGoalMode(initialState), false);
  assert.equal(draftStoreMod.selectMainComposerScheduledAtMs(initialState), null);
  assert.equal(draftStoreMod.selectMainComposerCompactMode(initialState), false);

  store.getState().updateDraft(prev => ({ ...prev, text: "hello" }));
  assert.equal(notifications, 1);
  assert.equal(store.getState().draft.text, "hello");
  assert.equal(draftStoreMod.selectMainComposerQuoteCount(store.getState()), 0);
  assert.equal(draftStoreMod.selectMainComposerGoalMode(store.getState()), false);
  assert.equal(draftStoreMod.selectMainComposerScheduledAtMs(store.getState()), null);
  assert.equal(draftStoreMod.selectMainComposerCompactMode(store.getState()), false);

  // 2) 内容语义等价的 updateDraft 不得重复推送订阅者
  store.getState().updateDraft(prev => ({ ...prev, text: "hello" }));
  assert.equal(notifications, 1, "语义等价的 updateDraft 不得触发多余通知");

  // 3) 切会话重绑时 bumpRebindSeq 推进 rebindSeq，即使目标草稿同样为空也通知监听方（如提示词优化 syncView）
  store.getState().setDraft(draftStoreMod.createEmptyComposerDraft(), { bumpRebindSeq: true });
  assert.equal(store.getState().rebindSeq, 1);
  assert.equal(notifications, 2);

  // 4) 引用、目标、定时与权限低频选择器随对应字段精准变化
  store.getState().updateDraft(prev => ({
    ...prev,
    quotes: [{ id: "q-1", kind: "message", text: "引用" }],
    inlineQuotes: [{ id: "iq-1", kind: "message", text: "短引用", _offset: 0, _order: 0 }],
    goalMode: true,
    scheduledAtMs: 1800000000000,
    compactMode: true,
    permissionMode: "plan",
    permissionBackend: "claude",
  }));
  const richState = store.getState();
  assert.equal(draftStoreMod.selectMainComposerQuoteCount(richState), 2);
  assert.equal(draftStoreMod.selectMainComposerGoalMode(richState), true);
  assert.equal(draftStoreMod.selectMainComposerScheduledAtMs(richState), 1800000000000);
  assert.equal(draftStoreMod.selectMainComposerCompactMode(richState), true);
  assert.equal(draftStoreMod.selectMainComposerPermissionMode(richState), "plan");
  assert.equal(draftStoreMod.selectMainComposerPermissionBackend(richState), "claude");

  // 5) resetDraft 彻底清空草稿且可按需推进 rebindSeq
  store.getState().resetDraft({ bumpRebindSeq: true });
  assert.equal(store.getState().draft.text, "");
  assert.equal(store.getState().draft.quotes.length, 0);
  assert.equal(store.getState().rebindSeq, 2);

  // 6) handleRef 绑定仅识别显式登记的主面板 ref，侧边面板与独立测试 ref 不受影响
  const mainRef = { current: null };
  const sideRef = { current: null };
  assert.equal(draftStoreMod.isMainComposerDraftHandleRef(mainRef), false);
  draftStoreMod.bindMainComposerDraftHandleRef(mainRef);
  assert.equal(draftStoreMod.isMainComposerDraftHandleRef(mainRef), true);
  assert.equal(draftStoreMod.isMainComposerDraftHandleRef(sideRef), false);
  assert.equal(draftStoreMod.isMainComposerDraftHandleRef(null), false);

  unsub();
});

test("阶段 2-1：threadLiveStore 拆分结构切片与流式正文文本订阅，纯文本增量不触发结构引用变更", async () => {
  const { readLiveTurnItemDisplayText } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadStructureModel.ts");
  let clock = 1000;
  const store = createThreadLiveStore({ now: () => (clock += 10) });
  const tid = "t-stream-split";

  let targetNotifies = 0;
  let otherNotifies = 0;
  const unsubTarget = store.getState().subscribeLiveItemText(tid, "msg-1", () => {
    targetNotifies += 1;
  });
  const unsubOther = store.getState().subscribeLiveItemText(tid, "msg-other", () => {
    otherNotifies += 1;
  });

  // 1) 首包空正文 -> 结构更新
  store.getState().ingestTurnsPatch(tid, {
    mode: "upsert",
    fromLiveTail: true,
    turns: [{ id: "turn-1", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "" }] }],
  });
  const structEmpty = store.getState().structureByThreadId[tid];
  assert.ok(structEmpty);

  // 2) 空正文变为首个可见字 -> 结构必须更新（驱动首次挂载正文与撤除思考占位）
  store.getState().ingestTurnsPatch(tid, {
    mode: "upsert",
    fromLiveTail: true,
    turns: [{ id: "turn-1", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "你好" }] }],
  });
  const structFirst = store.getState().structureByThreadId[tid];
  assert.notEqual(structFirst, structEmpty, "空正文到首个可见字必须更新结构切片");

  // 3) 后续流式纯文本增量 -> byThreadId 更新，structureByThreadId 保持原引用不变，且仅精准通知 msg-1
  const prevTargetNotifies = targetNotifies;
  const prevOtherNotifies = otherNotifies;
  const prevStructureMap = store.getState().structureByThreadId;
  store.getState().ingestTurnsPatch(tid, {
    mode: "upsert",
    fromLiveTail: true,
    turns: [{ id: "turn-1", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "你好，世界" }] }],
  });
  assert.equal(store.getState().structureByThreadId, prevStructureMap, "纯流式文本增量不得更换 structureByThreadId 引用");
  assert.equal(store.getState().structureByThreadId[tid], structFirst, "纯流式文本增量不得更换当前会话结构引用");
  assert.equal(targetNotifies, prevTargetNotifies + 1, "必须通知正在输出条目自身订阅者");
  assert.equal(otherNotifies, prevOtherNotifies, "不得误通知其他条目订阅者");
  assert.equal(readLiveTurnItemDisplayText(store.getState().byThreadId[tid], "msg-1", "", true), "你好，世界");

  // 4) 条目完成（status=completed）与历史 replace -> 必须同步刷新结构切片至最终全文
  store.getState().ingestTurnsPatch(tid, {
    mode: "upsert",
    fromLiveTail: true,
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [{ id: "msg-1", type: "agentMessage", status: "completed", remoteItemCompleted: true, text: "你好，世界！" }],
      },
    ],
  });
  assert.notEqual(store.getState().structureByThreadId[tid], structFirst, "条目完成时必须更新结构切片");
  assert.equal(store.getState().structureByThreadId[tid]?.turns[0]?.items[0]?.text, "你好，世界！");

  store.getState().ingestTurnsPatch(tid, {
    mode: "replace",
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [{ id: "msg-1", type: "agentMessage", status: "completed", text: "历史补全正文" }],
      },
    ],
  });
  assert.equal(store.getState().structureByThreadId[tid]?.turns[0]?.items[0]?.text, "历史补全正文", "replace 历史重载必须更新结构切片");

  unsubTarget();
  unsubOther();
});

test("阶段 2-3：useWorkspaceAuxStore 独立切片更新、runAfterMainFirstReveal 首屏放行与空 backgroundTaskItems 幂等", async () => {
  const auxStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/workspaceAuxStore.ts");
  const coordMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/sessionSwitchCoordinator.ts");

  // 1) useWorkspaceAuxStore 独立切片短路去重
  const aux = auxStoreMod.useWorkspaceAuxStore;
  aux.getState().reset();
  let notifications = 0;
  const unsubAux = aux.subscribe(() => {
    notifications += 1;
  });
  aux.getState().setSkills({ loading: false, errorMessage: "", items: [] });
  assert.equal(notifications, 0, "空技能初始值写入不得产生多余通知");
  aux.getState().setSkills({ loading: true });
  assert.equal(notifications, 1);
  aux.getState().setConnectionIndicator({ connected: true, rttMs: 12, probing: false });
  assert.equal(notifications, 2);
  aux.getState().setConnectionIndicator({ connected: true, rttMs: 12, probing: false });
  assert.equal(notifications, 2, "相同网络延迟快照不得重复通知");
  unsubAux();
  aux.getState().reset();

  // 2) runAfterMainFirstReveal：冷切等待中暂缓执行，主会话落位后立即触发且只触发一次
  const gate = coordMod.createMainSessionRevealGate({ timeoutMs: 5000 });
  gate.beginSwitch("th-cold", { alreadyWarm: false });
  let ran = 0;
  const cancel = coordMod.runAfterMainFirstReveal(
    "th-cold",
    () => {
      ran += 1;
    },
    gate,
  );
  assert.equal(ran, 0, "冷切首屏落位前附属任务必须延后");
  gate.markMainThreadSettled("th-cold");
  assert.equal(ran, 1, "主会话首屏落位后附属任务必须立即放行");
  gate.markMainThreadSettled("th-cold");
  assert.equal(ran, 1, "重复落位通知不得重复触发附属任务");
  cancel();

  // 3) threadLiveStore.ingestThreadMeta：首次写入空 backgroundTaskItems/backgroundTasks 不应引起 thread 对象引用变化
  const live = createThreadLiveStore();
  live.getState().ingestThreadMeta("th-bg", { id: "th-bg", title: "测试" });
  const threadRefBefore = live.getState().byThreadId["th-bg"]?.thread;
  const changed = live.getState().ingestThreadMeta("th-bg", { backgroundTaskItems: [], backgroundTasks: null });
  assert.equal(changed, false, "缺省与空后台任务列表语义等价，不得触发整页 thread 引用抖动");
  assert.equal(live.getState().byThreadId["th-bg"]?.thread, threadRefBefore);
});

test("验收修复（Carbon C3 / C4）：sidebar 项目选择器不得吞掉 cwd/roots 变更，extractRawLiveItemText 空串时应回退 content/message", async () => {
  const sidebarSel = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceSidebarSelectors.ts");
  const structModel = await importWorkspaceModule("apps/elves-workspace/src/stores/threadStructureModel.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  // 1) C3：项目 cwd 或多根目录 roots 变化时必须返回最新投影列表，普通会话 updatedAt 变化仍保持同引用
  const prevState = useSessionStore.getState();
  try {
    useSessionStore.setState({
      sidebar: {
        projects: [{ id: "p1", name: "App", path: "/repo/a", cwd: "/repo/a", roots: ["/repo/a"], threads: [{ id: "t1", title: "会话1", updatedAt: 1 }] }],
        threads: [],
        pinned: [],
      },
    });
    const first = sidebarSel.selectSidebarProjectsList(useSessionStore.getState());
    assert.deepEqual(first[0]?.roots, ["/repo/a"]);
    assert.equal(first[0]?.cwd, "/repo/a");

    // 仅会话 updatedAt 抖动：必须复用同一数组引用
    useSessionStore.setState({
      sidebar: {
        projects: [{ id: "p1", name: "App", path: "/repo/a", cwd: "/repo/a", roots: ["/repo/a"], threads: [{ id: "t1", title: "会话1", updatedAt: 2 }] }],
        threads: [],
        pinned: [],
      },
    });
    const sameAfterThreadTick = sidebarSel.selectSidebarProjectsList(useSessionStore.getState());
    assert.equal(Object.is(sameAfterThreadTick, first), true, "普通会话 updatedAt 变化不应触发项目列表引用重建");

    // roots 新增多根目录：必须更新
    useSessionStore.setState({
      sidebar: {
        projects: [
          { id: "p1", name: "App", path: "/repo/a", cwd: "/repo/a", roots: ["/repo/a", "/repo/b"], threads: [{ id: "t1", title: "会话1", updatedAt: 3 }] },
        ],
        threads: [],
        pinned: [],
      },
    });
    const afterRoots = sidebarSel.selectSidebarProjectsList(useSessionStore.getState());
    assert.deepEqual(afterRoots[0]?.roots, ["/repo/a", "/repo/b"], "多根目录 roots 更新不得被缓存吞掉");

    // cwd 变更：必须更新
    useSessionStore.setState({
      sidebar: {
        projects: [
          { id: "p1", name: "App", path: "/repo/a", cwd: "/repo/c", roots: ["/repo/a", "/repo/b"], threads: [{ id: "t1", title: "会话1", updatedAt: 4 }] },
        ],
        threads: [],
        pinned: [],
      },
    });
    const afterCwd = sidebarSel.selectSidebarProjectsList(useSessionStore.getState());
    assert.equal(afterCwd[0]?.cwd, "/repo/c", "工作目录 cwd 更新不得被缓存吞掉");
  } finally {
    useSessionStore.setState(prevState);
  }

  // 2) C4：item.text === "" 时必须回退读取 content 数组或 message，与 readItemText 一致
  assert.equal(
    structModel.extractRawLiveItemText({ id: "m1", type: "agentMessage", text: "", content: [{ type: "text", text: "来自 content 的正文" }] }),
    "来自 content 的正文",
    "text 为空串时应回退读取 content",
  );
  assert.equal(
    structModel.extractRawLiveItemText({ id: "m2", type: "agentMessage", text: "", message: "来自 message 的正文" }),
    "来自 message 的正文",
    "text 为空串且无 content 时应回退读取 message",
  );
});

test("UI-046（阶段 3.8-4）：引导晋升单源清 item.pendingSteering、跨轮滑出/未完整分页摘要免尾插与在途新确认保桥接", async () => {
  const projCacheMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/transcriptProjectionCache.ts");
  const tid = "codex-ui046-store";
  const makePendingSteerRecord = (cid, text, turnId = "turn-0") => ({
    clientMessageId: cid,
    threadId: tid,
    turnId,
    status: "confirmed",
    text,
    pendingSteering: true,
    item: {
      id: `remote-confirmed-input:${cid}`,
      type: "userMessage",
      clientId: cid,
      remotePendingInput: true,
      remoteConfirmedInput: true,
      pendingSteering: true,
      content: [{ type: "text", text }],
    },
  });

  // 1) 原生正式 userMessage 接替后，必须同步剥离 record.item.pendingSteering 并置 remotePendingInput: false
  const initialRecords = [makePendingSteerRecord("cid-s1", "【引导甲】"), makePendingSteerRecord("cid-s2", "【引导乙】")];
  const terminalTurn0 = {
    id: "turn-0",
    turnSeq: 1,
    status: "completed",
    items: [
      { id: "u-0", type: "userMessage", content: [{ type: "text", text: "首问" }] },
      { id: "u-s1", type: "userMessage", clientId: "cid-s1", content: [{ type: "text", text: "【引导甲】" }] },
      { id: "u-s2", type: "userMessage", clientId: "cid-s2", content: [{ type: "text", text: "【引导乙】" }] },
      { id: "a-0", type: "agentMessage", status: "completed", phase: "final_answer", text: "【首轮终答】" },
    ],
  };
  const promoted = reconcileConfirmedMessages(initialRecords, [terminalTurn0], { threadId: tid });
  assert.equal(promoted.recordsChanged, true);
  for (const rec of promoted.updatedRecords) {
    assert.equal(rec.nativeMatched, true);
    assert.equal(rec.nativeTurnTerminal, true);
    assert.equal(rec.pendingSteering, undefined, "顶层 pendingSteering 必须清除");
    assert.equal(rec.item?.pendingSteering, undefined, "内嵌 item.pendingSteering 必须同步剥离，防止下次对账复活");
    assert.equal(rec.item?.remotePendingInput, false, "内嵌 item.remotePendingInput 必须置为 false");
  }

  // 2) 跨 3 轮滑出窗口（无 knownTurnIds、hasOlder=true）：晋升后与遗留 nativeMatched+item.pendingSteering 记录均不得沉底
  const latestThreeTurns = [2, 3, 4].map(seq => ({
    id: `turn-${seq - 1}`,
    turnSeq: seq,
    status: "completed",
    items: [
      { id: `u-${seq}`, type: "userMessage", content: [{ type: "text", text: `提问-${seq}` }] },
      { id: `a-${seq}`, type: "agentMessage", status: "completed", phase: "final_answer", text: `回复-${seq}` },
    ],
  }));
  const afterSlide = reconcileConfirmedMessages(promoted.updatedRecords, latestThreeTurns, { threadId: tid, hasOlder: true });
  assert.deepEqual(
    afterSlide.turns.map(t => t.id),
    ["turn-1", "turn-2", "turn-3"],
    "跨轮滑出窗口后绝不得把 turn-0 引导拼成合成轮沉底",
  );
  const legacyDirtyRecord = { ...makePendingSteerRecord("cid-legacy", "遗留脏记录"), nativeMatched: true, nativeTurnTerminal: true, nativeTurnSeq: 1 };
  const afterLegacySlide = reconcileConfirmedMessages([legacyDirtyRecord], latestThreeTurns, { threadId: tid, hasOlder: true });
  assert.deepEqual(
    afterLegacySlide.turns.map(t => t.id),
    ["turn-1", "turn-2", "turn-3"],
    "nativeMatched=true 时即使旧记录残留 item.pendingSteering=true 也必须强制按非 pendingSteering 处理",
  );

  // 3) 单轮未完整分页摘要（itemsComplete:false / itemsView:summary|notLoaded）：已接替空洞免尾插，未见原生的新确认与待生效引导保持桥接
  const inflightNew = {
    clientMessageId: "cid-inflight",
    threadId: tid,
    turnId: "turn-0",
    status: "confirmed",
    text: "在途新确认输入",
    item: {
      id: "remote-confirmed-input:cid-inflight",
      type: "userMessage",
      clientId: "cid-inflight",
      remotePendingInput: true,
      remoteConfirmedInput: true,
      content: [{ type: "text", text: "在途新确认输入" }],
    },
  };
  const activePendingSteer = makePendingSteerRecord("cid-still-pending", "未晋升待生效引导", "turn-0");
  const partialCases = [
    { label: "itemsComplete=false", extra: { itemsComplete: false, itemsPageComplete: true, itemsNextCursor: "cur-40" } },
    { label: "itemsView=summary", extra: { itemsView: "summary" } },
    { label: "itemsView=notLoaded", extra: { itemsView: "notLoaded" } },
  ];
  for (const { label, extra } of partialCases) {
    const partialTurn0 = {
      id: "turn-0",
      turnSeq: 1,
      status: "completed",
      ...extra,
      items: [
        { id: "u-0", type: "userMessage", remoteHistoryContext: true, content: [{ type: "text", text: "首问" }] },
        { id: "cmd-40", type: "commandExecution", status: "completed", command: "echo tail" },
        { id: "a-0", type: "agentMessage", status: "completed", phase: "final_answer", text: "【首轮终答】" },
      ],
    };
    const resPromotedOnly = reconcileConfirmedMessages(promoted.updatedRecords, [partialTurn0], { threadId: tid });
    assert.deepEqual(
      resPromotedOnly.turns[0].items.map(it => it.id),
      ["u-0", "cmd-40", "a-0"],
      `${label} 下已接替空洞引导不得尾插到 final_answer 下方`,
    );
    const settledRecords = promoted.updatedRecords.map(r => ({ ...r, settled: true, nativeMatched: false }));
    const resSettledOnly = reconcileConfirmedMessages(settledRecords, [partialTurn0], { threadId: tid });
    assert.deepEqual(
      resSettledOnly.turns[0].items.map(it => it.id),
      ["u-0", "cmd-40", "a-0"],
      `${label} 下 settled=true 已接替引导不得尾插到 final_answer 下方`,
    );
    const resWithInflight = reconcileConfirmedMessages([...promoted.updatedRecords, inflightNew, activePendingSteer], [partialTurn0], { threadId: tid });
    const ids = resWithInflight.turns[0].items.map(it => it.clientId || it.id);
    assert.equal(ids.includes("cid-s1"), false, `${label} 下已接替引导甲不应尾插`);
    assert.equal(ids.includes("cid-s2"), false, `${label} 下已接替引导乙不应尾插`);
    assert.equal(ids.includes("cid-inflight"), true, `${label} 下未见原生接替的在途新确认输入必须继续桥接可见`);
    assert.equal(ids.includes("cid-still-pending"), true, `${label} 下仍待生效的引导必须保持可见`);
  }

  // 空快照下未见原生的在途新确认输入不得消失
  const emptyRes = reconcileConfirmedMessages([inflightNew], [], { threadId: tid, hasOlder: true });
  assert.equal(emptyRes.turns.length, 1);
  assert.equal(emptyRes.turns[0].items[0].clientId, "cid-inflight");

  // 4) transcriptProjectionCache 增量尾轮投影对齐：前缀轮次为未完整分页摘要且有已接替空洞记录时，不尾插且复用前缀投影引用
  const cache = projCacheMod.createTranscriptProjectionCache();
  const partialPrefixTurn = {
    id: "turn-0",
    turnSeq: 1,
    status: "completed",
    itemsComplete: false,
    itemsPageComplete: true,
    itemsNextCursor: "cur-40",
    items: [
      { id: "u-0", type: "userMessage", remoteHistoryContext: true, content: [{ type: "text", text: "首问" }] },
      { id: "a-0", type: "agentMessage", status: "completed", phase: "final_answer", text: "【首轮终答】" },
    ],
  };
  const liveTail1 = {
    id: "turn-1",
    turnSeq: 2,
    status: "inProgress",
    items: [
      { id: "u-1", type: "userMessage", content: [{ type: "text", text: "第二轮提问" }] },
      { id: "a-1", type: "agentMessage", status: "inProgress", text: "正在输出第一段" },
    ],
  };
  const liveTail2 = {
    ...liveTail1,
    items: [liveTail1.items[0], { id: "a-1", type: "agentMessage", status: "inProgress", text: "正在输出第一段与第二段" }],
  };
  const baseOpts = { backend: "codex", threadId: tid, threadRunning: true, confirmedMessages: promoted.updatedRecords };
  const frame1 = cache.project({
    authEpoch: 1,
    threadId: tid,
    creating: false,
    turns: [partialPrefixTurn, liveTail1],
    projectOptions: baseOpts,
    inlineError: null,
  });
  const frame2 = cache.project({
    authEpoch: 1,
    threadId: tid,
    creating: false,
    turns: [partialPrefixTurn, liveTail2],
    projectOptions: baseOpts,
    inlineError: null,
  });
  assert.equal(
    frame2.some(item => item.role === "user" && String(item.text || "").includes("引导")),
    false,
    "transcriptProjectionCache 不得在未完整摘要前缀轮尾插已接替引导",
  );
  const turn0Items1 = frame1.filter(item => item.turnId === "turn-0");
  const turn0Items2 = frame2.filter(item => item.turnId === "turn-0");
  assert.ok(turn0Items1.length >= 2 && turn0Items1.length === turn0Items2.length);
  assert.equal(Object.is(turn0Items1[0], turn0Items2[0]), true, "未完整分页摘要前缀轮命中空洞守卫后必须走增量尾轮复用，不得退回全量重建");

  // 5) Carbon #2：inProgress 期间原生接替（无 turnSeq / 未终态）→ 错过实时 turn/completed 直接读终态 itemsComplete:false 截断页 → 后续跨 3 轮滑出零沉底
  const inProgressSteerRec = {
    clientMessageId: "cid-c2-steer",
    threadId: tid,
    turnId: "turn-c2-0",
    status: "confirmed",
    text: "【C2 引导】",
    pendingSteering: true,
    item: {
      id: "remote-confirmed-input:cid-c2-steer",
      type: "userMessage",
      clientId: "cid-c2-steer",
      pendingSteering: true,
      remotePendingInput: true,
      remoteConfirmedInput: true,
      content: [{ type: "text", text: "【C2 引导】" }],
    },
  };
  const liveInProgressTurn = {
    id: "turn-c2-0",
    status: "inProgress",
    items: [
      { id: "u-c2-0", type: "userMessage", content: [{ type: "text", text: "C2 首问" }] },
      { id: "u-c2-steer", type: "userMessage", clientId: "cid-c2-steer", content: [{ type: "text", text: "【C2 引导】" }] },
    ],
  };
  const afterLiveAdopt = reconcileConfirmedMessages([inProgressSteerRec], [liveInProgressTurn], { threadId: tid });
  assert.equal(afterLiveAdopt.updatedRecords[0].nativeMatched, true);
  assert.notEqual(afterLiveAdopt.updatedRecords[0].nativeTurnTerminal, true, "前置：执行中接替时尚未终态");

  const terminalPartialC2 = {
    id: "turn-c2-0",
    turnSeq: 1,
    status: "completed",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "cur-c2",
    items: [
      { id: "u-c2-0", type: "userMessage", remoteHistoryContext: true, content: [{ type: "text", text: "C2 首问" }] },
      { id: "a-c2-0", type: "agentMessage", status: "completed", phase: "final_answer", text: "C2 终答" },
    ],
  };
  const afterTerminalHole = reconcileConfirmedMessages(afterLiveAdopt.updatedRecords, [terminalPartialC2], { threadId: tid });
  assert.deepEqual(
    afterTerminalHole.turns[0].items.map(it => it.id),
    ["u-c2-0", "a-c2-0"],
    "Carbon #2：终态截断页不应尾插已接替引导",
  );
  assert.equal(afterTerminalHole.updatedRecords[0].nativeTurnTerminal, true, "Carbon #2：命中终态截断页空洞提前跳过时须同步回写 nativeTurnTerminal=true");
  assert.equal(afterTerminalHole.updatedRecords[0].nativeTurnSeq, 1, "Carbon #2：命中终态截断页空洞提前跳过时须同步回写 nativeTurnSeq");

  const slidTurnsC2 = [
    { id: "turn-c2-1", turnSeq: 2, status: "completed", items: [{ id: "a-c2-1", type: "agentMessage", text: "2" }] },
    { id: "turn-c2-2", turnSeq: 3, status: "completed", items: [{ id: "a-c2-2", type: "agentMessage", text: "3" }] },
    { id: "turn-c2-3", turnSeq: 4, status: "completed", items: [{ id: "a-c2-3", type: "agentMessage", text: "4" }] },
  ];
  const afterSlideC2 = reconcileConfirmedMessages(afterTerminalHole.updatedRecords, slidTurnsC2, { threadId: tid, hasOlder: true });
  assert.deepEqual(
    afterSlideC2.turns.map(t => t.id),
    ["turn-c2-1", "turn-c2-2", "turn-c2-3"],
    "Carbon #2：断网错过 turn/completed 经终态截断页后再跨 3 轮滑出窗口，绝不得重新沉底",
  );

  // 6) Helium R1：Codex itemsPageComplete:false 合成占位轮不得被 isPartialTurnSummary 误判为空洞摘要
  const placeholderTurn = {
    id: "turn-r1-ph",
    status: "inProgress",
    itemsView: "summary",
    itemsComplete: false,
    itemsPageComplete: false,
    items: [{ id: "pending-r1", type: "userMessage", clientId: "cid-r1-pending", pendingSteering: true, content: [{ type: "text", text: "待生效" }] }],
  };
  const r1InitRecord = {
    clientMessageId: "cid-r1-init",
    threadId: tid,
    turnId: "turn-r1-ph",
    status: "confirmed",
    text: "首问不能丢",
    nativeMatched: true,
    item: {
      id: "u-r1-init",
      type: "userMessage",
      clientId: "cid-r1-init",
      remotePendingInput: false,
      remoteConfirmedInput: true,
      content: [{ type: "text", text: "首问不能丢" }],
    },
  };
  const afterPlaceholder = reconcileConfirmedMessages([r1InitRecord], [placeholderTurn], { threadId: tid });
  assert.equal(
    afterPlaceholder.turns[0].items.some(it => it.clientId === "cid-r1-init" || it.id === "u-r1-init"),
    true,
    "Helium R1：itemsPageComplete:false 合成占位轮不得拒绝补回首问",
  );

  // 7) MUST-4（第 1 轮返工）：实时流先晋升 nativeMatched=true → 迟到 HTTP steerQueued 调 recordConfirmedMessage 带回 pendingSteering:true → 终态空洞清洗 → clearReturnedPendingSteerings 不误删 + 跨 3 轮零沉底
  const m4Store = createReceiptStore();
  const m4Tid = "codex-ui046-must4";
  const m4Cid = "cid-must4-steer";
  const makeM4Steer = (cid, text, extra = {}) => ({
    ...makePendingSteerRecord(cid, text, "turn-m4-1"),
    threadId: m4Tid,
    ...extra,
  });
  // 先由实时流/对账建立并晋升记录（nativeMatched=true, nativeTurnTerminal=true, nativeTurnSeq=1, nativeId="u-m4-native"）
  m4Store.getState().recordConfirmedMessage("main", makeM4Steer(m4Cid, "【MUST-4 引导】"));
  m4Store.getState().reconcileOwnerTurns(
    "main",
    [
      {
        id: "turn-m4-1",
        turnSeq: 1,
        status: "completed",
        items: [
          { id: "u-m4-0", type: "userMessage", content: [{ type: "text", text: "首问" }] },
          { id: "u-m4-native", type: "userMessage", clientId: m4Cid, content: [{ type: "text", text: "【MUST-4 引导】" }] },
          { id: "a-m4-1", type: "agentMessage", status: "completed", phase: "final_answer", text: "终答" },
        ],
      },
    ],
    { threadId: m4Tid },
  );
  const beforeLateHttp = m4Store.getState().owners.main.confirmedMessages.find(r => r.clientMessageId === m4Cid);
  assert.equal(beforeLateHttp?.nativeMatched, true);
  assert.equal(beforeLateHttp?.nativeTurnTerminal, true);
  assert.equal(beforeLateHttp?.nativeId, "u-m4-native");
  assert.equal(beforeLateHttp?.pendingSteering, undefined);

  // 迟到的 POST /api/action/steerQueued HTTP 响应到达并调用 recordConfirmedMessage（携带 pendingSteering: true 与浅占位 item）
  m4Store.getState().recordConfirmedMessage("main", makeM4Steer(m4Cid, "【MUST-4 引导】", { messageId: "q-m4-1" }));
  const afterLateHttp = m4Store.getState().owners.main.confirmedMessages.find(r => r.clientMessageId === m4Cid);
  assert.equal(afterLateHttp?.nativeMatched, true, "MUST-4：迟到 HTTP 回执不得回退 nativeMatched");
  assert.equal(afterLateHttp?.pendingSteering, undefined, "MUST-4：迟到 HTTP 回执不得将已晋升记录顶层 pendingSteering 写回 true");
  assert.equal(afterLateHttp?.item?.pendingSteering, undefined, "MUST-4：迟到 HTTP 回执不得将已晋升记录 item.pendingSteering 写回 true");
  assert.equal(afterLateHttp?.item?.remotePendingInput, false, "MUST-4：已晋升记录 item.remotePendingInput 必须保持 false");
  assert.equal(afterLateHttp?.nativeId, "u-m4-native", "MUST-4：已有真实 nativeId 不得被迟到浅回执清空");
  assert.equal(afterLateHttp?.nativeTurnTerminal, true, "MUST-4：已有 nativeTurnTerminal=true 不得被迟到回执倒退");
  assert.equal(afterLateHttp?.nativeTurnSeq, 1, "MUST-4：已有 nativeTurnSeq 不得被迟到回执倒退");

  // 终态 itemsComplete:false 空洞分支若收到带残留脏标记的 nativeMatched=true 记录，须同步清洗写回
  const dirtyNativeHoleRecord = makeM4Steer("cid-must4-dirty-hole", "【脏空洞引导】", { nativeMatched: true });
  const partialM4Turn1 = {
    id: "turn-m4-1",
    turnSeq: 1,
    status: "completed",
    itemsPageComplete: true,
    itemsComplete: false,
    itemsNextCursor: "cur-m4-mid",
    items: [
      { id: "u-m4-0", type: "userMessage", remoteHistoryContext: true, content: [{ type: "text", text: "首问" }] },
      { id: "a-m4-1", type: "agentMessage", status: "completed", phase: "final_answer", text: "终答" },
    ],
  };
  const cleanedHole = reconcileConfirmedMessages([dirtyNativeHoleRecord], [partialM4Turn1], { threadId: m4Tid });
  assert.equal(cleanedHole.recordsChanged, true, "MUST-4：空洞分支命中残留 pendingSteering 的 nativeMatched 记录时必须触发写回清洗");
  assert.equal(cleanedHole.updatedRecords[0].pendingSteering, undefined, "MUST-4：空洞分支须清零顶层 pendingSteering");
  assert.equal(cleanedHole.updatedRecords[0].item?.pendingSteering, undefined, "MUST-4：空洞分支须剥离 item.pendingSteering");
  assert.equal(cleanedHole.updatedRecords[0].item?.remotePendingInput, false, "MUST-4：空洞分支须规范化 item.remotePendingInput=false");

  // clearReturnedPendingSteerings 绝不得误删已晋升（nativeMatched=true）正式引导记录
  m4Store
    .getState()
    .clearReturnedPendingSteerings("main", m4Tid, [{ id: "q-m4-1", clientUserMessageId: m4Cid, text: "【MUST-4 引导】", submission: { status: "paused" } }], {
      includePlainQueued: true,
    });
  const remainingM4 = m4Store.getState().owners.main.confirmedMessages.filter(r => r.clientMessageId === m4Cid);
  assert.equal(remainingM4.length, 1, "MUST-4：clearReturnedPendingSteerings 绝不得误删已 nativeMatched=true 的正式引导记录");

  // 随后跨 3 轮滑出窗口零沉底
  const m4SlidTurns = [2, 3, 4].map(seq => ({
    id: `turn-m4-${seq}`,
    turnSeq: seq,
    status: "completed",
    items: [
      { id: `u-m4-${seq}`, type: "userMessage", content: [{ type: "text", text: `提问-${seq}` }] },
      { id: `a-m4-${seq}`, type: "agentMessage", status: "completed", phase: "final_answer", text: `终答-${seq}` },
    ],
  }));
  const afterM4Slide = m4Store.getState().reconcileOwnerTurns("main", m4SlidTurns, { threadId: m4Tid, hasOlder: true });
  assert.deepEqual(
    afterM4Slide.turns.map(t => t.id),
    ["turn-m4-2", "turn-m4-3", "turn-m4-4"],
    "MUST-4：迟到 HTTP 回执 + 终态空洞 + 跨 3 轮滑出后零沉底",
  );

  // 8) MUST-R2-1（第 2 轮返工）：SSE 裸 userMessage 先晋升 nativeMatched=true → 迟到 HTTP steerQueued 携完整富字段到达（及反向场景）必须互补保留附件/引用胶囊且不复活 pendingSteering
  const r2Rich = {
    content: [{ type: "text", text: "【R2 富引导】" }],
    fileAttachments: [{ path: "README.md", name: "README.md" }],
    remoteImages: [{ url: "/api/media/img-r2.png", mime: "image/png" }],
    remoteVideos: [{ url: "/api/media/vid-r2.mp4", mime: "video/mp4" }],
    quotedReferences: [{ id: "q-r2", label: "摘要引用", text: "被引用片段" }],
    quotePromptText: "> 被引用片段",
    quotes: [{ id: "q-r2", text: "被引用片段" }],
    skills: [{ name: "skill-r2" }],
    sentAtMs: 1700001234567,
  };
  const r2CidA = "cid-must-r2-forward";
  m4Store.getState().recordConfirmedMessage("main", {
    clientMessageId: r2CidA,
    threadId: m4Tid,
    turnId: "turn-r2-1",
    nativeId: "u-r2-native-a",
    status: "native_received",
    text: "【R2 富引导】",
    nativeMatched: true,
    nativeTurnTerminal: true,
    nativeTurnSeq: 1,
    item: { id: "u-r2-native-a", type: "userMessage", clientId: r2CidA, content: [] },
  });
  m4Store.getState().recordConfirmedMessage(
    "main",
    makeM4Steer(r2CidA, "【R2 富引导】", {
      turnId: "turn-r2-1",
      sentAtMs: r2Rich.sentAtMs,
      item: { id: `remote-confirmed-input:${r2CidA}`, type: "userMessage", clientId: r2CidA, pendingSteering: true, remotePendingInput: true, ...r2Rich },
    }),
  );
  const mergedForward = m4Store.getState().owners.main.confirmedMessages.find(r => r.clientMessageId === r2CidA);
  assert.equal(mergedForward?.nativeMatched, true);
  assert.equal(mergedForward?.pendingSteering, undefined, "MUST-R2-1：正向合并后顶层 pendingSteering 必须保持清除");
  assert.equal(mergedForward?.item?.id, "u-r2-native-a", "MUST-R2-1：正向合并必须保留原生正式 item.id");
  assert.equal(mergedForward?.item?.pendingSteering, undefined, "MUST-R2-1：正向合并后 item.pendingSteering 必须清除");
  assert.equal(mergedForward?.item?.remotePendingInput, false, "MUST-R2-1：正向合并后 item.remotePendingInput 必须为 false");
  assert.deepEqual(mergedForward?.item?.fileAttachments, r2Rich.fileAttachments, "MUST-R2-1：迟到 HTTP 的 fileAttachments 不得丢失");
  assert.deepEqual(mergedForward?.item?.quotedReferences, r2Rich.quotedReferences, "MUST-R2-1：迟到 HTTP 的 quotedReferences 不得丢失");
  assert.equal(mergedForward?.item?.quotePromptText, r2Rich.quotePromptText, "MUST-R2-1：迟到 HTTP 的 quotePromptText 不得丢失");
  assert.deepEqual(mergedForward?.item?.remoteImages, r2Rich.remoteImages, "MUST-R2-1：迟到 HTTP 的 remoteImages 不得丢失");
  assert.deepEqual(mergedForward?.item?.remoteVideos, r2Rich.remoteVideos, "MUST-R2-1：迟到 HTTP 的 remoteVideos 不得丢失");
  assert.deepEqual(mergedForward?.item?.quotes, r2Rich.quotes, "MUST-R2-1：迟到 HTTP 的 quotes 不得丢失");
  assert.deepEqual(mergedForward?.item?.skills, r2Rich.skills, "MUST-R2-1：迟到 HTTP 的 skills 不得丢失");
  assert.deepEqual(mergedForward?.item?.content, r2Rich.content, "MUST-R2-1：基底空 content 必须回填迟到富 content");
  assert.equal(mergedForward?.item?.sentAtMs, r2Rich.sentAtMs, "MUST-R2-1：基底缺失 sentAtMs 必须回填");

  // Carbon #2（端到端画面投影）：经过 reconcileConfirmedMessages 遇裸原生 userMessage（省略 fileAttachments，含文本但缺 quotes/skills）须保留全部富字段
  const projectedRich = reconcileConfirmedMessages(
    [mergedForward],
    [
      {
        id: "turn-r2-1",
        turnSeq: 1,
        status: "completed",
        items: [{ id: "u-r2-native-a", type: "userMessage", clientId: r2CidA, content: [{ type: "text", text: "【R2 富引导】" }] }],
      },
    ],
    { threadId: m4Tid },
  );
  assert.deepEqual(projectedRich.turns[0]?.items?.[0]?.fileAttachments, r2Rich.fileAttachments, "Carbon #2：投影到画面后 fileAttachments 须保留");
  assert.deepEqual(projectedRich.turns[0]?.items?.[0]?.quotes, r2Rich.quotes, "Carbon #2：sent-display 原生接替投影后 quotes 不得丢失");
  assert.deepEqual(projectedRich.turns[0]?.items?.[0]?.skills, r2Rich.skills, "Carbon #2：sent-display 原生接替投影后 skills 不得丢失");

  // 反向场景 + Carbon #1（未晋升旧乐观记录的父轮 turnId 不得吞掉新权威拆分子轮 turnId）+ Carbon #2（显式 fileAttachments: [] 契约不复活旧附件）
  const r2CidB = "cid-must-r2-reverse";
  m4Store.getState().recordConfirmedMessage(
    "main",
    makeM4Steer(r2CidB, "【R2 反向】", {
      turnId: "turn-r2-2",
      item: { id: `remote-confirmed-input:${r2CidB}`, type: "userMessage", clientId: r2CidB, pendingSteering: true, remotePendingInput: true, ...r2Rich },
    }),
  );
  m4Store.getState().recordConfirmedMessage("main", {
    clientMessageId: r2CidB,
    threadId: m4Tid,
    turnId: "turn-r2-2-steer-turn-1",
    nativeId: "u-r2-native-b",
    status: "native_received",
    nativeMatched: true,
    item: { id: "u-r2-native-b", type: "userMessage", clientId: r2CidB, content: [], quotedReferences: [] },
  });
  const mergedReverse = m4Store.getState().owners.main.confirmedMessages.find(r => r.clientMessageId === r2CidB);
  assert.equal(mergedReverse?.turnId, "turn-r2-2-steer-turn-1", "Carbon #1：未晋升旧乐观记录的父轮 turnId 不得吞掉新权威原生记录的拆分子轮 turnId");
  assert.equal(mergedReverse?.nativeId, "u-r2-native-b", "Carbon #1：反向合并必须采纳权威原生 nativeId");
  assert.equal(mergedReverse?.item?.id, "u-r2-native-b", "MUST-R2-1 反向：必须以新原生正式 item.id 为基底");
  assert.equal(mergedReverse?.item?.pendingSteering, undefined);
  assert.equal(mergedReverse?.item?.remotePendingInput, false);
  assert.deepEqual(mergedReverse?.item?.fileAttachments, r2Rich.fileAttachments, "MUST-R2-1 反向：原生省略 fileAttachments 时须保留旧附件");
  assert.deepEqual(mergedReverse?.item?.quotedReferences, r2Rich.quotedReferences, "MUST-R2-1 反向：旧记录 quotedReferences 不得丢失");
  assert.deepEqual(mergedReverse?.item?.remoteImages, r2Rich.remoteImages, "MUST-R2-1 反向：旧记录 remoteImages 不得丢失");

  // Carbon #2：服务端显式返回 fileAttachments: []（去重/作废清空）时，绝不得从旧记录复活脏附件
  const r2CidEmptyFiles = "cid-must-r2-explicit-empty-files";
  m4Store.getState().recordConfirmedMessage(
    "main",
    makeM4Steer(r2CidEmptyFiles, "【显式清空附件】", {
      turnId: "turn-r2-3",
      item: { id: `remote-confirmed-input:${r2CidEmptyFiles}`, type: "userMessage", clientId: r2CidEmptyFiles, fileAttachments: r2Rich.fileAttachments },
    }),
  );
  m4Store.getState().recordConfirmedMessage("main", {
    clientMessageId: r2CidEmptyFiles,
    threadId: m4Tid,
    turnId: "turn-r2-3",
    nativeId: "u-r2-empty-files",
    status: "native_received",
    nativeMatched: true,
    item: { id: "u-r2-empty-files", type: "userMessage", clientId: r2CidEmptyFiles, fileAttachments: [] },
  });
  const mergedExplicitEmpty = m4Store.getState().owners.main.confirmedMessages.find(r => r.clientMessageId === r2CidEmptyFiles);
  assert.deepEqual(mergedExplicitEmpty?.item?.fileAttachments, [], "Carbon #2：后端显式下发 fileAttachments: [] 时绝不得复活旧附件");

  // 联动 :1038：reconcileConfirmedMessages 中 record.item.content 为空时须回退读取顶层 record.content
  const topContentRec = {
    clientMessageId: "cid-must-r2-top-content",
    threadId: m4Tid,
    turnId: "turn-r2-top",
    status: "confirmed",
    text: "顶层正文回退",
    content: [{ type: "text", text: "顶层正文块" }],
    item: { id: "remote-confirmed-input:cid-must-r2-top-content", type: "userMessage", clientId: "cid-must-r2-top-content", content: [] },
  };
  const reconciledTopContent = reconcileConfirmedMessages([topContentRec], [{ id: "turn-r2-top", status: "inProgress", items: [] }], { threadId: m4Tid });
  assert.deepEqual(
    reconciledTopContent.turns[0]?.items?.[0]?.content,
    topContentRec.content,
    "MUST-R2-1：reconcileConfirmedMessages 中 record.item.content 为空时必须回退使用顶层 record.content",
  );
});

/* ============================================================================
 * OPT-052（阶段 3.9-6）：请求单层去重与侧栏协议镜像引用守卫
 * ========================================================================== */

test("OPT-052：请求单层去重（ownsInFlightDedupe 跳过内层 inFlightDedupe）、未标注包装保留兜底与侧栏协议镜像引用守卫", async () => {
  const [scheduler, runtimeTransportMod] = await Promise.all([
    import("../assets/harness/core/request-scheduler.js"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts"),
  ]);

  // 1) 调度器标注 ownsInFlightDedupe=true 时，runtimeTransport 必须跳过内层 inFlightDedupe 直接把 executeFetch 传给 scheduleRequest
  assert.equal(scheduler.runScheduledRequest.ownsInFlightDedupe, true, "runScheduledRequest 必须标注 ownsInFlightDedupe=true");
  let ownedFetchCount = 0;
  const ownedResolvers = [];
  const ownedSchedule = async ({ signal, run }) => run(signal);
  ownedSchedule.ownsInFlightDedupe = true;
  const ownedTransport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-opt052-owned",
    scheduleRequest: ownedSchedule,
    fetchImpl: async () => {
      ownedFetchCount += 1;
      const seq = ownedFetchCount;
      return new Promise(resolve => {
        ownedResolvers.push(() => resolve(new Response(JSON.stringify({ ok: true, seq }), { status: 200, headers: { "Content-Type": "application/json" } })));
      });
    },
  });
  const ownedReqA = ownedTransport.request("/api/read/models", { body: { backend: "codex" } });
  const ownedReqB = ownedTransport.request("/api/read/models", { body: { backend: "codex" } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ownedFetchCount, 2, "scheduleRequest 标注 ownsInFlightDedupe=true 时，runtimeTransport 必须跳过内层 inFlightDedupe");
  while (ownedResolvers.length) ownedResolvers.shift()();
  const [ownedResA, ownedResB] = await Promise.all([ownedReqA, ownedReqB]);
  assert.deepEqual([ownedResA.seq, ownedResB.seq], [1, 2]);

  // 2) 未标注 ownsInFlightDedupe 的自定义 scheduleRequest 包装仍须保留内层 inFlightDedupe 兜底与副本隔离
  let fallbackFetchCount = 0;
  let releaseCustom = null;
  const customSchedule = async ({ signal, run }) => run(signal);
  const customTransport = runtimeTransportMod.createFetchRuntimeTransport({
    getDeviceId: () => "dev-opt052-custom",
    scheduleRequest: customSchedule,
    fetchImpl: async () => {
      fallbackFetchCount += 1;
      return new Promise(resolve => {
        releaseCustom = () =>
          resolve(new Response(JSON.stringify({ ok: true, rows: [{ v: 1 }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
      });
    },
  });
  const fbReqA = customTransport.request("/api/read/models", { body: { backend: "claude" } });
  const fbReqB = customTransport.request("/api/read/models", { body: { backend: "claude" } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(fallbackFetchCount, 1, "未标注 ownsInFlightDedupe 的自定义包装仍须走内层 inFlightDedupe 合并底层请求");
  releaseCustom();
  const [fbResA, fbResB] = await Promise.all([fbReqA, fbReqB]);
  fbResA.rows.push({ v: 2 });
  assert.deepEqual(fbResB.rows, [{ v: 1 }], "未标注包装的内层兜底必须隔离多订阅方返回对象");

  // 3) 侧栏协议镜像引用守卫：初始化非空镜像一次，非 sidebar 状态变更零重复克隆，sidebar 引用变更或清空重设后精确更新
  assert.equal(
    typeof sidebarListProtocolMod.attachSidebarProtocolMirror,
    "function",
    "protocol/sidebar/list 必须导出 attachSidebarProtocolMirror 供 useWorkspaceRuntime 挂载引用守卫",
  );
  assert.match(
    runtimeSrc,
    /\battachSidebarProtocolMirror\s*\(\s*workspaceStores\.session\s*,\s*setCoreSidebar\s*,\s*toProtocolSidebarMirror\s*\)/,
    "useWorkspaceRuntime 必须经 attachSidebarProtocolMirror 挂载侧栏协议镜像引用守卫",
  );
  const sidebarA = { threads: [{ id: "t-a" }], pinned: [], projects: [] };
  const sidebarB = { threads: [{ id: "t-b" }], pinned: [], projects: [] };
  let curState = { sidebar: sidebarA, selectedThreadId: "t-a", connected: true };
  const subs = new Set();
  const fakeSessionStore = {
    getState: () => curState,
    subscribe: fn => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
  const emitState = next => {
    curState = next;
    for (const fn of subs) fn(curState);
  };
  let mirrorCalls = 0;
  const mirroredPayloads = [];
  const detachMirror = sidebarListProtocolMod.attachSidebarProtocolMirror(
    fakeSessionStore,
    mirrored => mirroredPayloads.push(mirrored),
    sb => {
      mirrorCalls += 1;
      return { mirroredIds: sb.threads.map(t => t.id) };
    },
  );
  try {
    assert.equal(mirrorCalls, 1, "初始化时若 sidebar 非空必须镜像 1 次");
    assert.deepEqual(mirroredPayloads.at(-1), { mirroredIds: ["t-a"] });

    // 切会话或连接态变化但 sidebar 引用未变：严禁触发重复克隆与写回
    emitState({ ...curState, selectedThreadId: "t-b", connected: false });
    emitState({ ...curState, selectedThreadId: "t-c", connected: true });
    assert.equal(mirrorCalls, 1, "sidebar 引用未变时，切会话或连接态变更不得重复执行 toProtocolSidebarMirror");

    // sidebar 换为新引用：精确触发 1 次镜像
    emitState({ ...curState, sidebar: sidebarB });
    assert.equal(mirrorCalls, 2, "sidebar 引用变更时应重新镜像 1 次");
    assert.deepEqual(mirroredPayloads.at(-1), { mirroredIds: ["t-b"] });

    // sidebar 清空为 null 不调用 setCoreSidebar，且释放旧引用后再次写入同引用可正常重新镜像
    emitState({ ...curState, sidebar: null });
    assert.equal(mirrorCalls, 2, "sidebar 清空为 null 不得调用镜像函数");
    emitState({ ...curState, sidebar: sidebarB });
    assert.equal(mirrorCalls, 3, "sidebar 清空后再次写入非空引用应恢复镜像");
  } finally {
    detachMirror();
  }

  // 4) 回归（三模型验收 Helium REG-1）：WorkspaceRootApp goalDeps.isReadOnly 必须按 tid 读取 liveStore，不得跨会话错读 latestThreadSliceRef
  const rootAppSrc = readWorkspaceRuntimeFile("apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx");
  assert.match(
    rootAppSrc,
    /isReadOnly:\s*tid\s*=>[\s\S]{0,180}getThreadLiveState\(\)\.byThreadId\[tid\]\?\.externalWriter\s*===\s*true/,
    "goalDeps.isReadOnly 必须按目标 tid 读取 getThreadLiveState().byThreadId[tid]?.externalWriter",
  );
  assert.doesNotMatch(
    rootAppSrc,
    /isReadOnly:\s*tid\s*=>[\s\S]{0,180}latestThreadSliceRef\.current\?\.externalWriter/,
    "goalDeps.isReadOnly 严禁读取会随切会话覆写的 latestThreadSliceRef.current?.externalWriter",
  );
});
