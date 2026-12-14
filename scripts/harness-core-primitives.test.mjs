// ARCH-003 核心状态原语与集中式操作门禁行为单测：
// 覆盖 assets/harness/core/store.js、assets/harness/core/state.js、assets/harness/core/action-guards.js
// 以及 features/composer/（composer-rules.js、scheduled-message.js、composer.js、session-aux-controller.js、session-send-controller.js）
// 的真实接入、UI-010 三入口门禁一致性与向后兼容契约。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";
import { loadHarnessCss, parseCss } from "./harness-css-helper.mjs";
import { createStore, shallowEqual } from "../assets/harness/core/store.js";
import { bindLongPressPointerGesture, mergeClassList, normalizeSize, readCssPx, setAttr } from "../assets/harness/ui/dom.js";
import { isCodexPayloadSkill } from "../assets/harness/skill-path.js";
import { abortError, notifyStreamOnlineIfNotGuarded } from "../assets/harness/channels.js";
import { canonicalImageMime } from "../assets/harness/attachments.js";
import { normalizeBackgroundTaskKind } from "../assets/harness/background-tasks.js";
import { filterModelUltraReasoningEfforts } from "../assets/harness/features/composer/catalog-resource.js";
import { createReaderTransitionFilter } from "../assets/harness/session-tools/reader-layout.js";
import { applyScrollFollowRestore } from "../assets/harness/ui/scroll-follow.js";
import { stagedVideoUrl } from "../assets/harness/local-inputs.js";
import { stepCalendarMonth } from "../assets/harness/ui/datetime.js";
import { escapeHtml, formatByteSize, maskAccountEmail, normalizeUnixTimestampMs } from "../assets/harness/format.js";
import {
  ACTION_GUARD_CODES,
  SCHEDULE_MAX_WINDOW_MS,
  buildComposerGuardSnapshot,
  canEditLastMessage,
  canForkOrRewind,
  canQueueMessage,
  canScheduleMessage,
  canSendMessage,
  canStartGoal,
  canSteerRunningTurn,
  canStopTurn,
  evaluateComposerGuards,
  normalizeActionGuardSnapshot,
  resolveComposerBlockedState,
  resolveInstanceEnabledFlag,
} from "../assets/harness/core/action-guards.js";
import {
  buildComposerAddMenuOptions,
  evaluateComposerActionGuards,
  resolveEffectiveSessionSendMode,
} from "../assets/harness/features/composer/composer-rules.js";

// ---------------------------------------------------------------------------
// 1. core/store.js 响应式状态原语
// ---------------------------------------------------------------------------

test("core/store：shallowEqual 覆盖原始值、NaN、数组、普通对象与非普通内建对象边界", () => {
  assert.equal(shallowEqual(1, 1), true);
  assert.equal(shallowEqual(NaN, NaN), true);
  assert.equal(shallowEqual(+0, -0), false);
  assert.equal(shallowEqual([1, "a", NaN], [1, "a", NaN]), true);
  assert.equal(shallowEqual([1, 2], [1, 2, 3]), false);
  assert.equal(shallowEqual([1], { 0: 1 }), false);
  assert.equal(shallowEqual({ a: 1, b: "x" }, { b: "x", a: 1 }), true);
  assert.equal(shallowEqual({ a: 1 }, { a: 1, b: undefined }), false);
  // Date / Map / Set 仅同引用视为相等，绝不能因为 Object.keys 均为空误判为等值
  const d1 = new Date(1000);
  const d2 = new Date(2000);
  assert.equal(shallowEqual(d1, d1), true);
  assert.equal(shallowEqual(d1, d2), false);
  assert.equal(shallowEqual(new Map([["a", 1]]), new Map([["b", 2]])), false);
});

test("core/store：不可变快照隔离、单向写通道、无变更去重与 revision 严格单调递增", () => {
  const seed = { count: 0, label: "idle", extra: "keep" };
  const store = createStore(seed);

  // 外部篡改原始 seed 对象不能污染内部快照
  seed.count = 999;
  assert.equal(store.getState().count, 0);
  assert.equal(store.getRevision(), 0);
  assert.equal(Object.isFrozen(store.getState()), true);

  const events = [];
  const unsub = store.subscribe((next, prev, ctx) => {
    events.push({ next, prev, ctx });
  });

  // 等价写操作（对象 patch、patchState、函数 updater、空 patch、返回 undefined）均去重且不推进 revision
  assert.equal(store.setState({ count: 0 }), false);
  assert.equal(store.patchState({}), false);
  assert.equal(store.patchState({ label: "idle" }), false);
  assert.equal(
    store.setState(prev => prev),
    false,
  );
  assert.equal(
    store.setState(() => undefined),
    false,
  );
  assert.equal(store.reset(), false);
  assert.equal(store.getRevision(), 0);
  assert.equal(events.length, 0);

  // 真实对象 patch
  assert.equal(store.setState({ count: 1 }, "inc"), true);
  assert.equal(store.getRevision(), 1);
  assert.deepEqual(store.getState(), { count: 1, label: "idle", extra: "keep" });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].ctx, { revision: 1, prevRevision: 0, meta: "inc" });

  // 函数 updater 支持替换与删除可选键
  assert.equal(
    store.setState(prev => {
      const { extra: _removed, ...rest } = prev;
      return { ...rest, count: prev.count + 1, label: "running" };
    }, "drop-extra"),
    true,
  );
  assert.equal(store.getRevision(), 2);
  assert.deepEqual(store.getState(), { count: 2, label: "running" });
  assert.equal(Object.hasOwn(store.getState(), "extra"), false);

  // patchState 增量更新
  assert.equal(store.patchState({ label: "done" }, "patch"), true);
  assert.equal(store.getRevision(), 3);
  assert.equal(store.getState().label, "done");

  // reset 回到初始化基线快照，二次 reset 幂等无操作
  assert.equal(store.reset("reset-all"), true);
  assert.equal(store.getRevision(), 4);
  assert.deepEqual(store.getState(), { count: 0, label: "idle", extra: "keep" });
  assert.equal(store.reset("reset-again"), false);
  assert.equal(store.getRevision(), 4);

  unsub();
  assert.equal(store.getSubscriberCount(), 0);
});

test("core/store：subscribeSelector 精准切片通知、自定义 equals、fireImmediately 与幂等退订", () => {
  const store = createStore({ count: 0, filter: "all", tags: ["a"] });

  const countHits = [];
  const unsubCount = store.subscribeSelector(
    s => s.count,
    (next, prev, ctx) => countHits.push({ next, prev, rev: ctx.revision }),
  );

  const viewHits = [];
  const unsubView = store.subscribeSelector(
    s => ({ filter: s.filter, size: s.tags.length }),
    (next, prev) => viewHits.push({ next, prev }),
    { equals: shallowEqual, fireImmediately: true },
  );

  // fireImmediately 首次立即触发
  assert.equal(viewHits.length, 1);
  assert.deepEqual(viewHits[0].next, { filter: "all", size: 1 });

  // 仅更新无关字段 filter，count selector 不应被触发
  store.setState({ filter: "active" });
  assert.equal(countHits.length, 0);
  assert.equal(viewHits.length, 2);
  assert.deepEqual(viewHits[1].next, { filter: "active", size: 1 });

  // 替换同长度新数组 tags，shallowEqual 视图切片等价，不应抖动触发
  store.setState({ tags: ["b"] });
  assert.equal(viewHits.length, 2);

  // 更新 count 仅触发 count selector
  store.setState({ count: 5 });
  assert.deepEqual(countHits, [{ next: 5, prev: 0, rev: 3 }]);
  assert.equal(viewHits.length, 2);

  // 幂等多次退订
  unsubCount();
  unsubCount();
  unsubView();
  unsubView();
  assert.equal(store.getSubscriberCount(), 0);

  store.setState({ count: 6, filter: "closed" });
  assert.equal(countHits.length, 1);
  assert.equal(viewHits.length, 2);
});

test("core/store：同函数多次订阅独立退订，回调内退订后置监听器立即跳过", () => {
  const store = createStore({ value: 0 });
  const calls = [];
  const shared = next => calls.push(`shared:${next.value}`);

  const unsub1 = store.subscribe(shared);
  const unsub2 = store.subscribe(shared);
  let unsubLate = () => {};
  store.subscribe(() => {
    calls.push("canceler");
    unsubLate();
  });
  unsubLate = store.subscribe(() => {
    calls.push("should-not-run");
  });

  store.setState({ value: 1 });
  assert.deepEqual(calls, ["shared:1", "shared:1", "canceler"]);

  // 退订第一份引用不应误伤第二份订阅
  unsub1();
  unsub1();
  calls.length = 0;
  store.setState({ value: 2 });
  assert.deepEqual(calls, ["shared:2", "canceler"]);

  unsub2();
  assert.equal(store.getSubscriberCount(), 1);
});

test("core/store：batch 合并嵌套写为单次通知、消除回弹抖动并保证异常安全释放", () => {
  const store = createStore({ step: 0, status: "idle", message: "" });
  const notifications = [];
  store.subscribe((next, prev, ctx) => {
    notifications.push({ next, prev, ctx });
  });

  // 嵌套 batch 合并为单次通知
  const batchReturn = store.batch(() => {
    store.setState({ step: 1 }, "s1");
    store.batch(() => {
      store.setState({ status: "loading" }, "s2");
      store.patchState({ message: "working" }, "s3");
    });
    // 批内读取应立刻反映最新状态和单调 revision
    assert.equal(store.getState().step, 1);
    assert.equal(store.getRevision(), 3);
    assert.equal(notifications.length, 0);
    return "ok";
  });

  assert.equal(batchReturn, "ok");
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].prev, { step: 0, status: "idle", message: "" });
  assert.deepEqual(notifications[0].next, { step: 1, status: "loading", message: "working" });
  assert.deepEqual(notifications[0].ctx, { revision: 3, prevRevision: 0, meta: "s3" });

  // 批内改后又改回等价初值：消除中间态抖动通知，revision 仍单调递增不回退
  store.batch(() => {
    store.setState({ step: 2 });
    store.setState({ step: 1 });
  });
  assert.equal(notifications.length, 1);
  assert.equal(store.getRevision(), 5);

  // 异常安全：批内抛错时原始错误不被吞掉，已生效状态同步，且批锁完全释放不卡死后续写入
  assert.throws(() => {
    store.batch(() => {
      store.setState({ step: 9, status: "error" }, "before-throw");
      throw new Error("boom-in-batch");
    });
  }, /boom-in-batch/);

  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].next.step, 9);
  assert.equal(notifications[1].ctx.meta, "before-throw");

  // 异常后普通 setState 立即恢复实时通知
  store.setState({ status: "recovered" }, "after-throw");
  assert.equal(notifications.length, 3);
  assert.equal(notifications[2].next.status, "recovered");
});

test("core/store：非法参数与自定义 equals 校验", () => {
  const store = createStore({ id: "a", ts: 1 }, { equals: (a, b) => a.id === b.id });
  assert.equal(store.setState({ id: "a", ts: 999 }), false, "自定义 equals 认为等价时不更新");
  assert.equal(store.getRevision(), 0);
  assert.equal(store.setState({ id: "b", ts: 2 }), true);
  assert.equal(store.getRevision(), 1);

  assert.throws(() => store.subscribe(/** @type {any} */ (null)), TypeError);
  assert.throws(() => store.subscribeSelector(/** @type {any} */ (null), () => {}), TypeError);
  assert.throws(() => store.subscribeSelector(s => s, /** @type {any} */ (null)), TypeError);
  assert.throws(() => store.batch(/** @type {any} */ ("not-fn")), TypeError);

  const primitiveStore = createStore(10);
  assert.throws(() => primitiveStore.patchState(/** @type {any} */ ({ a: 1 })), TypeError);
  assert.equal(primitiveStore.setState(20), true);
  assert.equal(primitiveStore.getState(), 20);
});

test("core/store：重入 setState/patchState/reset 通过 trampoline 严格按递增 revision 派发，绝不倒序", () => {
  const store = createStore({ count: 0, phase: "init" });
  const l1Log = [];
  const l2Log = [];
  const l3Log = [];
  const selectorLog = [];

  store.subscribe((next, prev, ctx) => {
    l1Log.push({ rev: ctx.revision, prevRev: ctx.prevRevision, from: prev.count, to: next.count, meta: ctx.meta });
    if (ctx.revision === 1) {
      // 重入 patchState：状态与 revision 立即同步可见，但通知延后到本轮结束后按序派发
      assert.equal(store.patchState({ count: 2, phase: "reentrant-1" }, "r2"), true);
      assert.equal(store.getState().count, 2);
      assert.equal(store.getRevision(), 2);
    } else if (ctx.revision === 3) {
      assert.equal(store.reset("r4"), true);
      assert.equal(store.getState().count, 0);
      assert.equal(store.getRevision(), 4);
    }
  });

  store.subscribe((next, prev, ctx) => {
    l2Log.push({ rev: ctx.revision, prevRev: ctx.prevRevision, from: prev.count, to: next.count, meta: ctx.meta });
    if (ctx.revision === 1) {
      // 同一轮中后置监听器继续重入 setState，必须排在 rev 2 之后派发
      assert.equal(store.setState({ count: 3, phase: "reentrant-2" }, "r3"), true);
      assert.equal(store.getRevision(), 3);
    }
  });

  store.subscribe((next, prev, ctx) => {
    l3Log.push({ rev: ctx.revision, prevRev: ctx.prevRevision, from: prev.count, to: next.count, meta: ctx.meta });
  });

  store.subscribeSelector(
    s => s.count,
    (next, prev, ctx) => {
      selectorLog.push({ rev: ctx.revision, prev, next });
    },
  );

  store.setState({ count: 1, phase: "start" }, "r1");

  const expected = [
    { rev: 1, prevRev: 0, from: 0, to: 1, meta: "r1" },
    { rev: 2, prevRev: 1, from: 1, to: 2, meta: "r2" },
    { rev: 3, prevRev: 2, from: 2, to: 3, meta: "r3" },
    { rev: 4, prevRev: 3, from: 3, to: 0, meta: "r4" },
  ];
  assert.deepEqual(l1Log, expected, "L1 必须按严格递增 revision 顺序收到全部变更");
  assert.deepEqual(l2Log, expected, "L2 必须先收到 rev 1 再收到 rev 2/3/4，绝不可先收 rev 2 再收过时 rev 1");
  assert.deepEqual(l3Log, expected, "L3 必须按严格递增 revision 顺序收到全部变更");
  assert.deepEqual(selectorLog, [
    { rev: 1, prev: 0, next: 1 },
    { rev: 2, prev: 1, next: 2 },
    { rev: 3, prev: 2, next: 3 },
    { rev: 4, prev: 3, next: 0 },
  ]);

  // 异常安全：监听器内重入 setState 后抛错，受控异常隔离必须继续派发队列中已提交的 n=2 并复位 notifying 锁，最后抛出原始异常
  const throwingStore = createStore({ n: 0 });
  const afterThrowLog = [];
  let shouldThrow = true;
  throwingStore.subscribe(next => {
    if (shouldThrow && next.n === 1) {
      shouldThrow = false;
      throwingStore.setState({ n: 2 });
      throw new Error("listener-boom");
    }
    afterThrowLog.push(next.n);
  });
  assert.throws(() => throwingStore.setState({ n: 1 }), /listener-boom/);
  assert.equal(throwingStore.getState().n, 2);
  throwingStore.setState({ n: 3 });
  assert.deepEqual(afterThrowLog, [2, 3], "受控异常隔离须继续派发队列中已提交的 n=2，并释放锁恢复后续写入通知");
});

test("core/store：subscribeSelector 在 fireImmediately 回调内重入 setState 后同步 prevSlice，不吞掉后续回切变更", () => {
  const store = createStore({ count: 0, label: "init" });
  const hits = [];
  let reentered = false;

  const unsub = store.subscribeSelector(
    s => s.count,
    (next, prev, ctx) => {
      hits.push({ next, prev, rev: ctx.revision });
      if (!reentered && next === 0) {
        reentered = true;
        store.setState({ count: 1 }, "promote-in-immediate");
      }
    },
    { fireImmediately: true },
  );

  // 首次立即回调触发后，store 已变为 count=1，且 prevSlice 已同步为 1
  assert.deepEqual(hits, [{ next: 0, prev: 0, rev: 0 }]);
  assert.equal(store.getState().count, 1);
  assert.equal(store.getRevision(), 1);

  // 关键回归：回切到原初始值 count=0，若 prevSlice 仍停留在过时的 0 会被误判等价而吞掉
  store.setState({ count: 0 }, "revert-to-zero");
  assert.deepEqual(
    hits,
    [
      { next: 0, prev: 0, rev: 0 },
      { next: 0, prev: 1, rev: 2 },
    ],
    "回切至初始值 0 时必须收到 (prev=1 -> next=0) 变更，不能被过时 prevSlice 吞掉",
  );

  // 后续继续变更也以最新切片为 prev
  store.setState({ count: 2 }, "advance");
  assert.deepEqual(hits.at(-1), { next: 2, prev: 0, rev: 3 });

  unsub();
});

// ---------------------------------------------------------------------------
// 2. core/action-guards.js 集中式操作门禁矩阵
// ---------------------------------------------------------------------------

test("core/action-guards：正常空闲态组合矩阵与 evaluateComposerGuards 一致性", () => {
  const snapshot = {
    connected: true,
    hasThread: true,
    hasDraft: true,
    isLastUserMessageEditable: true,
    hasForkTarget: true,
    backend: "codex",
  };
  const evaluated = evaluateComposerGuards(snapshot);

  assert.equal(evaluated.send.allowed, true);
  assert.equal(evaluated.send.code, ACTION_GUARD_CODES.ALLOWED);
  assert.equal(evaluated.send.reason, "");
  assert.equal(evaluated.queue.allowed, true);
  assert.equal(evaluated.schedule.allowed, true);
  assert.equal(evaluated.editLastMessage.allowed, true);
  assert.equal(evaluated.startGoal.allowed, true);
  assert.equal(evaluated.forkOrRewind.allowed, true);

  // 空闲态不可 steer / stop
  assert.equal(evaluated.steer.allowed, false);
  assert.equal(evaluated.steer.code, ACTION_GUARD_CODES.NOT_RUNNING);
  assert.equal(evaluated.stop.allowed, false);
  assert.equal(evaluated.stop.code, ACTION_GUARD_CODES.NOT_RUNNING);

  // 聚合结果与 8 个单函数结果严格一致
  assert.deepEqual(evaluated.send, canSendMessage(snapshot));
  assert.deepEqual(evaluated.queue, canQueueMessage(snapshot));
  assert.deepEqual(evaluated.schedule, canScheduleMessage(snapshot));
  assert.deepEqual(evaluated.steer, canSteerRunningTurn(snapshot));
  assert.deepEqual(evaluated.stop, canStopTurn(snapshot));
  assert.deepEqual(evaluated.editLastMessage, canEditLastMessage(snapshot));
  assert.deepEqual(evaluated.startGoal, canStartGoal(snapshot));
  assert.deepEqual(evaluated.forkOrRewind, canForkOrRewind(snapshot));
});

test("core/action-guards：断线、只读、外部占用、删除锁定与实例停用硬锁矩阵", () => {
  const hardLocks = [
    { name: "断线", patch: { connected: false }, expectedCode: ACTION_GUARD_CODES.OFFLINE },
    { name: "只读", patch: { readOnly: true, readOnlyReason: "当前设备为只读模式" }, expectedCode: ACTION_GUARD_CODES.READ_ONLY },
    { name: "外部占用", patch: { ownedElsewhere: true }, expectedCode: ACTION_GUARD_CODES.OWNED_ELSEWHERE },
    { name: "删除锁定", patch: { deleting: true }, expectedCode: ACTION_GUARD_CODES.DELETING },
  ];

  for (const { name, patch, expectedCode } of hardLocks) {
    const guards = evaluateComposerGuards({
      connected: true,
      hasThread: true,
      hasDraft: true,
      running: true,
      ...patch,
    });
    for (const key of ["send", "queue", "schedule", "steer", "stop", "editLastMessage", "startGoal", "forkOrRewind"]) {
      const result = guards[key];
      assert.equal(result.allowed, false, `${name} 必须拦截 ${key}`);
      assert.equal(result.code, expectedCode, `${name} 下 ${key} 门禁码应为 ${expectedCode}`);
      assert.ok(result.reason.length > 0, `${name} 下 ${key} 必须提供用户可读原因`);
    }
    if (patch.readOnlyReason) {
      assert.equal(guards.send.reason, patch.readOnlyReason);
    }
  }

  // 实例被停用时禁用 7 项写入动作，但允许停止已在运行中的任务
  const disabledInstance = evaluateComposerGuards({
    connected: true,
    instanceEnabled: false,
    hasThread: true,
    hasDraft: true,
    running: true,
  });
  for (const key of ["send", "queue", "schedule", "steer", "editLastMessage", "startGoal", "forkOrRewind"]) {
    assert.equal(disabledInstance[key].allowed, false);
    assert.equal(disabledInstance[key].code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
  }
  assert.equal(disabledInstance.stop.allowed, true, "停用实例类型不得阻止停止已运行任务");
});

test("core/action-guards：UI-010 复合边界 — 额度受限 + 存在排队消息 / 队列暂停 / 正在运行，定时发送与排队自洽", () => {
  const nowMs = 1_800_000_000_000;

  // 场景 A：额度受限 + 存在排队消息 + 队列暂停等待重试（UI-010 核心场景）
  const quotaWithQueue = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    quotaLimited: true,
    hasQueuedMessages: true,
    queuePaused: true,
    queuedCount: 2,
    hasDraft: true,
    nowMs,
  });
  assert.equal(quotaWithQueue.send.allowed, false, "额度受限时立即发送必须明确拦截");
  assert.equal(quotaWithQueue.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
  assert.equal(quotaWithQueue.queue.allowed, true, "支持队列时仍允许加入排队等待恢复");
  assert.equal(quotaWithQueue.schedule.allowed, true, "额度受限且有排队消息时定时发送必须保持可用");

  // 场景 B：叠加正在运行 — 不可直发/不可引导，但可入队、可定时、可停止
  const quotaRunning = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    quotaLimited: true,
    hasQueuedMessages: true,
    running: true,
    hasDraft: true,
    nowMs,
  });
  assert.equal(quotaRunning.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
  assert.equal(quotaRunning.steer.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
  assert.equal(quotaRunning.queue.allowed, true);
  assert.equal(quotaRunning.schedule.allowed, true);
  assert.equal(quotaRunning.stop.allowed, true);

  // 场景 C：已附加合法未来定时时间并提交 — 主发送委托定时门禁，不受额度受限与排队/运行阻塞
  const scheduledSubmit = canSendMessage({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    quotaLimited: true,
    hasQueuedMessages: true,
    queuePaused: true,
    running: true,
    scheduling: true,
    scheduledAtMs: nowMs + 60 * 60 * 1000,
    nowMs,
    hasDraft: true,
  });
  assert.equal(scheduledSubmit.allowed, true, "提交未来定时消息不立即消耗额度，必须放行");

  // 场景 D：定时时间非法（过去时间或超过 24 小时）必须被统一拦截
  const pastSchedule = canScheduleMessage({
    hasThread: true,
    scheduledAtMs: nowMs - 1000,
    nowMs,
  });
  assert.equal(pastSchedule.allowed, false);
  assert.equal(pastSchedule.code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);

  const tooFarSchedule = canScheduleMessage({
    hasThread: true,
    scheduledAtMs: nowMs + SCHEDULE_MAX_WINDOW_MS + 1,
    nowMs,
  });
  assert.equal(tooFarSchedule.allowed, false);
  assert.equal(tooFarSchedule.code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);

  // 场景 E：叠加活跃队列编辑态（UI-010 图 1 真实阻断线索）— 定时与目标统一报 editing
  const editingQueue = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    quotaLimited: true,
    hasQueuedMessages: true,
    editingQueued: true,
    hasDraft: true,
  });
  assert.equal(editingQueue.schedule.allowed, false);
  assert.equal(editingQueue.schedule.code, ACTION_GUARD_CODES.EDITING);
  assert.equal(editingQueue.schedule.reason, "请先完成消息或队列编辑");
  assert.equal(editingQueue.startGoal.allowed, false);
  assert.equal(editingQueue.startGoal.code, ACTION_GUARD_CODES.EDITING);
});

test("core/action-guards：运行态、压缩态、未完成 /goal、无草稿与各后端能力关闭矩阵", () => {
  // 1) 正常 Codex 运行态
  const runningCodex = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    backend: "codex",
    running: true,
    hasDraft: true,
    isLastUserMessageEditable: true,
    hasForkTarget: true,
  });
  assert.equal(runningCodex.send.allowed, true);
  assert.equal(runningCodex.queue.allowed, true);
  assert.equal(runningCodex.schedule.allowed, true);
  assert.equal(runningCodex.steer.allowed, true);
  assert.equal(runningCodex.stop.allowed, true);
  assert.equal(runningCodex.editLastMessage.allowed, false);
  assert.equal(runningCodex.editLastMessage.code, ACTION_GUARD_CODES.TURN_IN_PROGRESS);
  assert.equal(runningCodex.forkOrRewind.allowed, false);
  assert.equal(runningCodex.forkOrRewind.code, ACTION_GUARD_CODES.TURN_IN_PROGRESS);

  // 2) 旧版 Claude print 运行态（无队列无引导）：主发送/排队/引导禁用，但停止与定时仍可用
  const claudePrintRunning = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    backend: "claude",
    running: true,
    supportsQueue: false,
    supportsSteer: false,
    hasDraft: true,
  });
  assert.equal(claudePrintRunning.send.allowed, false);
  assert.equal(claudePrintRunning.send.code, ACTION_GUARD_CODES.RUNNING_UNSUPPORTED);
  assert.equal(claudePrintRunning.queue.allowed, false);
  assert.equal(claudePrintRunning.queue.code, ACTION_GUARD_CODES.QUEUE_UNSUPPORTED);
  assert.equal(claudePrintRunning.steer.allowed, false);
  assert.equal(claudePrintRunning.steer.code, ACTION_GUARD_CODES.STEER_UNSUPPORTED);
  assert.equal(claudePrintRunning.stop.allowed, true);
  assert.equal(claudePrintRunning.schedule.allowed, true);
  assert.equal(claudePrintRunning.forkOrRewind.allowed, false);
  assert.equal(claudePrintRunning.forkOrRewind.code, ACTION_GUARD_CODES.FORK_UNSUPPORTED);

  // 3) 已有未完成 /goal：startGoal 与 goalMode 发送均拦截，普通消息与普通定时发送不受阻
  const unfinishedGoalGuards = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    hasDraft: true,
    hasUnfinishedGoal: true,
  });
  assert.equal(unfinishedGoalGuards.startGoal.allowed, false);
  assert.equal(unfinishedGoalGuards.startGoal.code, ACTION_GUARD_CODES.UNFINISHED_GOAL);
  assert.equal(unfinishedGoalGuards.send.allowed, true);
  assert.equal(unfinishedGoalGuards.schedule.allowed, true);

  const sendInGoalMode = canSendMessage({
    connected: true,
    hasThread: true,
    hasDraft: true,
    goalMode: true,
    hasUnfinishedGoal: true,
  });
  assert.equal(sendInGoalMode.allowed, false);
  assert.equal(sendInGoalMode.code, ACTION_GUARD_CODES.UNFINISHED_GOAL);

  // 目标模式与定时发送互斥、与引用互斥
  assert.equal(canScheduleMessage({ hasThread: true, goalMode: true }).code, ACTION_GUARD_CODES.GOAL_MODE_CONFLICT);
  assert.equal(canStartGoal({ hasThread: true, scheduling: true }).code, ACTION_GUARD_CODES.SCHEDULE_MODE_CONFLICT);
  assert.equal(canStartGoal({ hasThread: true, hasQuoteGoalConflict: true }).code, ACTION_GUARD_CODES.QUOTES_CONFLICT);
  assert.equal(canStartGoal({ hasThread: true, isTemporarySideThread: true }).code, ACTION_GUARD_CODES.TEMPORARY_SIDE_UNSUPPORTED);

  // 4) 无草稿态：打开定时/停止/编辑/开启目标/分叉允许；发送/入队/引导/定时提交拦截 empty_draft
  const emptyDraft = evaluateComposerGuards({
    connected: true,
    hasThread: true,
    hasDraft: false,
    running: false,
    isLastUserMessageEditable: true,
    hasForkTarget: true,
  });
  assert.equal(emptyDraft.send.code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(emptyDraft.queue.code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(emptyDraft.schedule.allowed, true, "无草稿时仍应允许先打开定时时间选择器");
  assert.equal(emptyDraft.editLastMessage.allowed, true);
  assert.equal(emptyDraft.startGoal.allowed, true);
  assert.equal(emptyDraft.forkOrRewind.allowed, true);
  assert.equal(canScheduleMessage({ hasThread: true, hasDraft: false, requireDraftForSchedule: true }).code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(canSteerRunningTurn({ hasThread: true, running: true, hasDraft: false }).code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(canStopTurn({ hasThread: true, running: true, hasDraft: false }).allowed, true);

  // 5) 各能力标志关闭与新建/侧边边界
  assert.equal(canScheduleMessage({ hasThread: true, supportsScheduled: false }).code, ACTION_GUARD_CODES.SCHEDULED_UNSUPPORTED);
  assert.equal(canSteerRunningTurn({ hasThread: true, running: true, hasDraft: true, supportsSteer: false }).code, ACTION_GUARD_CODES.STEER_UNSUPPORTED);
  assert.equal(canForkOrRewind({ hasThread: true, supportsFork: false }).code, ACTION_GUARD_CODES.FORK_UNSUPPORTED);
  assert.equal(canEditLastMessage({ hasThread: true, supportsEdit: false }).code, ACTION_GUARD_CODES.EDIT_UNSUPPORTED);
  assert.equal(canStartGoal({ hasThread: true, supportsGoal: false }).code, ACTION_GUARD_CODES.GOAL_UNSUPPORTED);
  assert.equal(canEditLastMessage({ hasThread: true, isSideThread: true }).code, ACTION_GUARD_CODES.SIDE_THREAD_UNSUPPORTED);
  assert.equal(canForkOrRewind({ hasThread: true, isSideThread: true }).code, ACTION_GUARD_CODES.SIDE_THREAD_UNSUPPORTED);
  assert.equal(canScheduleMessage({ creating: true }).code, ACTION_GUARD_CODES.THREAD_REQUIRED);
  assert.equal(canQueueMessage({ creating: true, hasDraft: true }).code, ACTION_GUARD_CODES.THREAD_REQUIRED);
  assert.equal(canStartGoal({ creating: true, hasThread: false }).allowed, true, "新建会话允许开启目标模式");
  assert.equal(canSendMessage({ creating: true, hasThread: false, hasDraft: true }).allowed, true, "新建会话允许首条发送");
});

test("core/action-guards：normalizeActionGuardSnapshot 支持从原始 thread 自动派生并允许显式字段覆盖", () => {
  const snap = normalizeActionGuardSnapshot({
    thread: {
      id: "antigravity-123",
      backend: "antigravity",
      status: { type: "running", activeFlags: ["waitingOnApproval"] },
      goal: { objective: "完成回归检查", status: "active" },
      queuedMessages: [{ paused: true }],
      passiveActiveTurnId: "passive-turn-1",
      activeTurnId: null,
      capabilities: { queue: true, supportsSteering: false, forkThread: true, messageEdit: true },
    },
    draftText: "继续执行",
  });

  assert.equal(snap.backend, "antigravity");
  assert.equal(snap.hasThread, true);
  assert.equal(snap.running, true);
  assert.equal(snap.hasPendingRequests, true);
  assert.equal(snap.hasUnfinishedGoal, true);
  assert.equal(snap.hasQueuedMessages, true);
  assert.equal(snap.queuePaused, true);
  assert.equal(snap.queuedCount, 1);
  assert.equal(snap.passiveActiveTurn, true);
  assert.equal(snap.supportsSteer, false);
  assert.equal(snap.hasDraft, true);

  // 显式字段优先于 thread 派生
  const overridden = normalizeActionGuardSnapshot({
    thread: { id: "t1", readOnly: true, externalWriter: true },
    readOnly: false,
    ownedElsewhere: false,
  });
  assert.equal(overridden.readOnly, false);
  assert.equal(overridden.ownedElsewhere, false);
});

// ---------------------------------------------------------------------------
// 3. features/composer/composer-rules.js 接入点与向后兼容验证
// ---------------------------------------------------------------------------

test("composer-rules.js：buildComposerAddMenuOptions 接入集中式 Action Guards 并在 UI-010 场景下保持一致", () => {
  // 1) 额度受限 + 存在排队消息 + 运行中：定时发送在 + 菜单中保持可用
  const quotaQueueItems = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    compactSupported: true,
    localFilesSupported: true,
    guardSnapshot: {
      connected: true,
      hasThread: true,
      backend: "antigravity",
      quotaLimited: true,
      hasQueuedMessages: true,
      queuePaused: true,
      running: true,
    },
  });
  const schedItem = quotaQueueItems.find(item => item.value === "scheduled");
  const goalItem = quotaQueueItems.find(item => item.value === "goal");
  assert.equal(schedItem?.disabled, false, "额度受限且有排队消息时，+ 菜单中的定时发送不得被误置灰");
  assert.equal(goalItem?.disabled, true, "Antigravity 执行中时目标入口统一按门禁置灰");
  assert.match(goalItem?.description || "", /Antigravity/);

  // 2) 队列编辑中：定时发送与目标同步置灰并展示统一门禁原因
  const editingItems = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: {
      connected: true,
      hasThread: true,
      quotaLimited: true,
      hasQueuedMessages: true,
      editingQueued: true,
    },
  });
  assert.equal(editingItems.find(item => item.value === "scheduled")?.disabled, true);
  assert.equal(editingItems.find(item => item.value === "scheduled")?.description, "请先完成消息或队列编辑");
  assert.equal(editingItems.find(item => item.value === "goal")?.disabled, true);
  assert.equal(editingItems.find(item => item.value === "goal")?.description, "请先完成消息或队列编辑");

  // 3) 存在未完成目标：目标禁用且透传原因，定时发送仍可用
  const unfinishedGoalItems = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: {
      connected: true,
      hasThread: true,
      hasUnfinishedGoal: true,
    },
  });
  assert.equal(unfinishedGoalItems.find(item => item.value === "scheduled")?.disabled, false);
  assert.equal(unfinishedGoalItems.find(item => item.value === "goal")?.disabled, true);
  assert.match(unfinishedGoalItems.find(item => item.value === "goal")?.description || "", /未完成目标/);

  // 4) 向后兼容：传统不传 guardSnapshot 的调用保持原有菜单顺序、文案与显式 scheduledDisabled 覆写
  const legacyItems = buildComposerAddMenuOptions({
    scheduledSupported: true,
    scheduledDisabled: false,
    compactSupported: true,
    compactUsageText: "（32%）",
    goalSupported: true,
    localFilesSupported: true,
  });
  assert.deepEqual(
    legacyItems.map(item => item.value),
    ["schedule", "compact", "goal", "files", "images"],
  );
  assert.equal(legacyItems.find(item => item.value === "schedule")?.disabled, false);
  assert.equal(legacyItems.find(item => item.value === "goal")?.disabled, false);
});

test("composer-rules.js：resolveEffectiveSessionSendMode 与 core/action-guards.js 单源对齐", () => {
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: false, serviceSupported: true }).effective, "idle");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: true }).effective, "steer");

  const compactRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    compacting: true,
    serviceSupported: true,
  });
  assert.equal(compactRes.effective, "queue");
  assert.equal(compactRes.restricted, true);
  assert.equal(compactRes.restrictedReason, canSteerRunningTurn({ hasThread: true, running: true, compacting: true, requireDraftForSteer: false }).reason);

  const agyPassiveRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { passiveActiveTurnId: "p1", activeTurnId: null },
    serviceSupported: true,
  });
  assert.equal(agyPassiveRes.effective, "queue");
  assert.equal(agyPassiveRes.restricted, true);
  assert.equal(
    agyPassiveRes.restrictedReason,
    canSteerRunningTurn({
      hasThread: true,
      backend: "antigravity",
      running: true,
      passiveActiveTurn: true,
      requireDraftForSteer: false,
    }).reason,
  );

  // evaluateComposerActionGuards 桥接返回与 evaluateComposerGuards 一致
  const fixedNowMs = 1_760_000_000_000;
  const bridged = evaluateComposerActionGuards({ hasThread: true, hasDraft: true, nowMs: fixedNowMs });
  assert.ok(bridged);
  assert.deepEqual(bridged, evaluateComposerGuards({ hasThread: true, hasDraft: true, nowMs: fixedNowMs }));
});

// ---------------------------------------------------------------------------
// 4. core/state.js 响应式 coreStateStore 单一真相源（无同名 export let 双写）
// ---------------------------------------------------------------------------

test("core/state.js：全部 setter 仅写入 coreStateStore、读取函数与 Store 单源一致且严格递增 getCoreStateRevision", async () => {
  // 通过 harness-esm-loader.mjs 加载真实 core/state.js + core/store.js，验证无同名模块变量副本、
  // 单调 revision 递增、选择订阅与批处理契约。
  await withHarnessMocks(
    mockModules(["dom"]),
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      // ARCH-R09 硬门禁：core/state.js 不再导出任何与 coreStateStore 同名的模块级 export let 副本
      for (const retiredExport of ["sidebar", "connected", "transportConnected", "busy", "stopping", "pageLeaving", "nativeConnectionVersion"]) {
        assert.equal(retiredExport in stateMod, false, `core/state.js 不得再保留与 Store 同名的导出变量 ${retiredExport}`);
      }
      assert.equal(stateMod.getCoreStateRevision(), 0);
      assert.equal(Object.isFrozen(stateMod.getCoreState()), true);
      assert.equal(stateMod.getConnected(), false);
      assert.equal(stateMod.getTransportConnected(), null);
      assert.equal(stateMod.getCoreState().activeRoute, "sessions");
      assert.equal(stateMod.getSidebar(), null);

      const allEvents = [];
      const routeHits = [];
      const unsubAll = stateMod.subscribeCoreState((next, prev, ctx) => {
        allEvents.push({ next, prev, ctx });
      });
      const unsubRoute = stateMod.subscribeCoreStateSelector(
        s => s.activeRoute,
        (next, prev, ctx) => routeHits.push({ next, prev, rev: ctx.revision }),
      );

      // 1) 逐一验证全部 7 个 setter 写入 coreStateStore 并递增 revision
      let rev = stateMod.getCoreStateRevision();

      // (1) setSession：同时兼容 session.device.readOnly 与 session.readOnly
      stateMod.setSession({ device: { id: "dev-legacy-1", readOnly: true } });
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setSession 必须实时同步并递增 revision");
      assert.equal(stateMod.getCoreState().deviceId, "dev-legacy-1");
      assert.equal(stateMod.getCoreState().readOnly, true);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setSession");

      stateMod.setSession({ device: { id: "dev-legacy-2" }, readOnly: false });
      assert.equal(stateMod.getCoreStateRevision(), ++rev);
      assert.equal(stateMod.getCoreState().deviceId, "dev-legacy-2");
      assert.equal(stateMod.getCoreState().readOnly, false);

      // (2) setSidebar
      const sidebarSnap = { projects: [{ id: "p-1", name: "Elves" }], threads: [] };
      stateMod.setSidebar(sidebarSnap);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setSidebar 必须实时同步并递增 revision");
      assert.equal(stateMod.getSidebar(), sidebarSnap);
      assert.equal(stateMod.getCoreState().sidebar, sidebarSnap);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setSidebar");

      // (3) setConnected
      stateMod.setConnected(true);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setConnected 必须实时同步并递增 revision");
      assert.equal(stateMod.getConnected(), true);
      assert.equal(stateMod.getCoreState().connected, true);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setConnected");

      // 等价重复 setConnected 不应抖动递增 revision
      stateMod.setConnected(true);
      assert.equal(stateMod.getCoreStateRevision(), rev);

      // (4) setBusy
      stateMod.setBusy(true);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setBusy 必须实时同步并递增 revision");
      assert.equal(stateMod.getBusy(), true);
      assert.equal(stateMod.getCoreState().busy, true);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setBusy");

      // (5) setNativeConnectionVersion
      stateMod.setNativeConnectionVersion(7);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setNativeConnectionVersion 必须实时同步并递增 revision");
      assert.equal(stateMod.getNativeConnectionVersion(), 7);
      assert.equal(stateMod.getCoreState().nativeConnectionVersion, 7);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setNativeConnectionVersion");

      // (6) setPageLeaving
      stateMod.setPageLeaving(true);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setPageLeaving 必须实时同步并递增 revision");
      assert.equal(stateMod.getPageLeaving(), true);
      assert.equal(stateMod.getCoreState().pageLeaving, true);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setPageLeaving");

      // (7) setStopping
      stateMod.setStopping(true);
      assert.equal(stateMod.getCoreStateRevision(), ++rev, "setStopping 必须实时同步并递增 revision");
      assert.equal(stateMod.getStopping(), true);
      assert.equal(stateMod.getCoreState().stopping, true);
      assert.equal(allEvents.at(-1)?.ctx.meta, "setStopping");

      // 归零恢复后继续验证其余响应式 API
      stateMod.setBusy(false);
      stateMod.setPageLeaving(false);
      stateMod.setStopping(false);
      rev = stateMod.getCoreStateRevision();

      // 2) setTransportConnected 直接写入 coreStateStore
      assert.equal(stateMod.setTransportConnected(true), true);
      assert.equal(stateMod.getTransportConnected(), true);
      assert.equal(stateMod.getCoreState().transportConnected, true);
      assert.equal(stateMod.getCoreStateRevision(), rev + 1);
      assert.equal(routeHits.length, 0, "更新传输层在线态不应误触发 activeRoute 选择器");

      // 3) updateConnectionState 与直接 coreStateStore.patchState 均直接反映到读取函数（单一真相源证明）
      assert.equal(
        stateMod.updateConnectionState(
          {
            connected: false,
            connecting: true,
            nativeConnectionVersion: 9,
            serverVersion: "0.26.4",
            appVersion: "0.26.4-web",
          },
          "ws-reconnecting",
        ),
        true,
      );
      assert.equal(stateMod.getConnected(), false, "updateConnectionState 写入后 getConnected() 必须立即可见");
      assert.equal(stateMod.getNativeConnectionVersion(), 9);
      assert.equal(stateMod.getCoreState().connected, false);
      assert.equal(stateMod.getCoreState().serverVersion, "0.26.4");
      assert.equal(stateMod.getCoreState().appVersion, "0.26.4-web");
      assert.equal(allEvents.at(-1)?.ctx.meta, "ws-reconnecting");

      stateMod.coreStateStore.patchState({ connected: true, busy: true }, "direct-store-patch");
      assert.equal(stateMod.getConnected(), true, "直接写 coreStateStore 后 getConnected() 必须实时返回最新值");
      assert.equal(stateMod.getBusy(), true, "直接写 coreStateStore 后 getBusy() 必须实时返回最新值");
      stateMod.coreStateStore.patchState({ connected: false, busy: false }, "direct-store-restore");

      // 4) setSession + syncCoreStateStore 合并路由与可见性
      stateMod.setSession({ device: { id: "dev-store-1" }, readOnly: true });
      stateMod.setBusy(true);
      assert.equal(stateMod.syncCoreStateStore({ activeRoute: "remote", pageVisible: false }, "route-switch"), true);
      assert.equal(stateMod.getCoreState().deviceId, "dev-store-1");
      assert.equal(stateMod.getCoreState().readOnly, true);
      assert.equal(stateMod.getCoreState().busy, true);
      assert.equal(stateMod.getCoreState().activeRoute, "remote");
      assert.equal(stateMod.getCoreState().pageVisible, false);
      assert.deepEqual(routeHits, [{ next: "remote", prev: "sessions", rev: stateMod.getCoreStateRevision() }]);

      // 重复等价同步必须去重，不递增 revision
      const revBeforeNoop = stateMod.getCoreStateRevision();
      assert.equal(stateMod.syncCoreStateStore({ activeRoute: "remote", pageVisible: false }), false);
      assert.equal(stateMod.getCoreStateRevision(), revBeforeNoop);

      // 5) batchCoreState 合并多次写入为单次订阅通知
      const countBeforeBatch = allEvents.length;
      stateMod.batchCoreState(() => {
        stateMod.syncCoreStateStore({ pageVisible: true }, "b1");
        stateMod.syncCoreStateStore({ activeRoute: "scheduled-tasks" }, "b2");
      });
      assert.equal(allEvents.length, countBeforeBatch + 1);
      assert.equal(stateMod.getCoreState().activeRoute, "scheduled-tasks");
      assert.equal(stateMod.getCoreState().pageVisible, true);

      // 6) resetCoreStateStore 恢复初始化基线快照并归零基础标志
      assert.equal(stateMod.resetCoreStateStore("logout"), true);
      assert.equal(stateMod.session, null);
      assert.equal(stateMod.getSidebar(), null);
      assert.equal(stateMod.getConnected(), false);
      assert.equal(stateMod.getTransportConnected(), null);
      assert.equal(stateMod.getBusy(), false);
      assert.equal(stateMod.getCoreState().activeRoute, "sessions");
      assert.equal(stateMod.getCoreState().deviceId, "");
      assert.equal(stateMod.getCoreState().readOnly, false);

      unsubAll();
      unsubRoute();
      assert.equal(stateMod.coreStateStore.getSubscriberCount(), 0);
    },
    { globals: { document: { hidden: false } } },
  );
});

// ---------------------------------------------------------------------------
// 5. 真实模块集成测试：UI-010 定时发送、主/侧弹窗与发送控制器门禁三入口一致性
// ---------------------------------------------------------------------------

const noop = () => {};
const asyncNoop = async () => {};

function makeMockButton({ label = "", accessibleLabel = "", onClick, className = "" } = {}) {
  return Object.assign(makeMiniEl("button", className, label), { ariaLabel: accessibleLabel, onClick });
}

function createInteractiveDomOverride(
  buttonFn = (label, ariaLabel, onClick, cls) => makeMockButton({ label, accessibleLabel: ariaLabel, onClick, className: cls }),
) {
  return {
    element: (tag, cls, text) => makeMiniEl(tag, cls, text),
    button: buttonFn,
  };
}

function createDateTimeOverride({ onInvalid = noop } = {}) {
  return {
    createDateTimePicker: ({ id, className } = {}) => Object.assign(makeMiniEl("input", className), id ? { id } : {}),
    setDateTimeBounds(el, { min, max }) {
      el.min = min;
      el.max = max;
    },
    setDateTimeInvalid(_el, invalid) {
      onInvalid(Boolean(invalid));
    },
    setDateTimeValue(el, ms) {
      el.value = new Date(ms).toISOString();
    },
  };
}

function createModalDialogOverride() {
  return {
    createModalDialog: ({ id, className, onClose } = {}) => {
      const dialog = makeMiniEl("dialog", className);
      if (id) dialog.id = id;
      dialog.close = () => {
        dialog.open = false;
        onClose?.();
      };
      return {
        dialog,
        title: makeMiniEl("h2"),
        closeButton: makeMiniEl("button"),
        body: makeMiniEl("div"),
        foot: makeMiniEl("div"),
        open: () => {
          dialog.open = true;
        },
      };
    },
  };
}

function createMenuPartsOverride() {
  return {
    MODEL_MENU_MAX_WIDTH: 350,
    MODEL_MENU_MIN_WIDTH: 250,
    createMenuEmpty: () => makeMiniEl("div"),
    createMenuGroup: () => makeMiniEl("div"),
    createMenuItem: () => makeMiniEl("button"),
    createMenuSearch: () => makeMiniEl("div"),
    shouldShowMenuSearch: () => false,
  };
}

function createComposerEnvGlobals({ prompt = null, makeNode = makeMiniEl, withWindow = true } = {}) {
  const doc = {
    hidden: false,
    activeElement: prompt,
    body: makeNode("body"),
    createElement: tag => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  if (!withWindow) {
    return { document: doc, queueMicrotask: cb => cb() };
  }
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
  };
  return { document: doc, window: win, matchMedia: win.matchMedia, queueMicrotask: cb => cb() };
}

function makeRichEl(tag = "div", className = "", text = "") {
  const base = makeMiniEl(tag, className, text);
  base.parentElement = null;
  base.contains = node => node === base || base.children.some(c => c?.contains?.(node));
  base.querySelector = () => null;
  base.querySelectorAll = () => [];
  base.prepend = (...nodes) => {
    base.children.unshift(...nodes.filter(Boolean));
  };
  base.after = noop;
  base.before = noop;
  base.insertBefore = node => {
    base.children.push(node);
    return node;
  };
  base.classList.remove = noop;
  base.getBoundingClientRect = () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 });
  return base;
}

function createMainPaneRegistryOverride({ promptEl, selectedId, selectionToken, creating = false, getThread, composerState, readComposerState, extra = {} }) {
  return {
    canMainPaneTakeFocus: () => true,
    getMainConversationPane: () => ({ id: "main" }),
    getMainPaneAttachments: () => ({ isLoading: () => false, hasAttachments: () => false }),
    getMainPaneComposer: () => ({
      state: composerState,
      attachments: { isLoading: () => false, hasAttachments: () => false },
      updateComposer: noop,
    }),
    getMainPaneRef: key => (key === "prompt" ? promptEl : null),
    readMainComposerState: readComposerState || (() => composerState),
    readMainSessionState: () => ({
      selectedId,
      selectionVersion: 1,
      selectionToken,
      creating,
      thread: getThread(),
      tokenUsageVersion: 0,
    }),
    ...extra,
  };
}

function createComposerSharedState({ getGoal, setGoal, getScheduledAt, setScheduledAt, extra = {} } = {}) {
  const state = {
    sending: false,
    stopping: false,
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    ...extra,
  };
  if (getGoal) {
    Object.defineProperty(state, "selectedGoal", { enumerable: true, configurable: true, get: getGoal, set: setGoal });
  } else if (!Object.hasOwn(state, "selectedGoal")) {
    state.selectedGoal = null;
  }
  if (getScheduledAt) {
    Object.defineProperty(state, "selectedScheduledAt", { enumerable: true, configurable: true, get: getScheduledAt, set: setScheduledAt });
  } else if (!Object.hasOwn(state, "selectedScheduledAt")) {
    state.selectedScheduledAt = null;
  }
  return state;
}

function createComposerAttachmentsStub(extra = {}) {
  return {
    isLoading: () => false,
    hasAttachments: () => false,
    canAddLocalInputs: () => true,
    canAddImages: () => true,
    chooseLocalInputs: asyncNoop,
    chooseImages: noop,
    snapshot: () => [],
    imagesPayload: () => [],
    localInputsPayload: () => [],
    stagedImageConversionNote: () => "",
    clear: noop,
    setAttachments: noop,
    ...extra,
  };
}

function createBaseControllerOpts({
  pane,
  capabilities,
  threadId,
  ownerScope,
  draftKey = threadId,
  state,
  attachments,
  activeThread,
  backend = "antigravity",
  instanceId = `${backend}:local`,
}) {
  return {
    pane,
    capabilities,
    getThreadId: () => threadId,
    isCreating: () => false,
    ...(ownerScope !== undefined ? { getOwnerScope: () => ownerScope } : {}),
    getDraftKey: () => draftKey,
    state,
    attachments,
    isDisposed: () => false,
    isReadOnly: () => false,
    activeThread,
    activePaneBackend: () => backend,
    activePaneInstanceId: () => instanceId,
    canTakeFocus: () => false,
    updateComposer: noop,
  };
}

function createAuxControllerOpts({ prompt, ...rest }) {
  return {
    ...createBaseControllerOpts(rest),
    dom: {
      prompt,
      queuedArea: makeMiniEl("div"),
      scheduledArea: makeMiniEl("div"),
      goalArea: makeMiniEl("div"),
      pendingArea: makeMiniEl("div"),
      approvalArea: makeMiniEl("div"),
      metricsNode: makeMiniEl("div"),
    },
    isScopeValid: () => true,
    isMissing: () => false,
    draftSnapshot: () => ({ text: prompt.value }),
    rememberDraft: noop,
    restoreDraft: noop,
    ...rest.overrides,
  };
}

function createSendControllerOpts({ prompt, ...rest }) {
  return {
    ...createBaseControllerOpts(rest),
    dom: {
      prompt,
      optimizeBtn: makeMiniEl("button"),
      fastBtn: makeMiniEl("button"),
      ownershipRetryBtn: makeMiniEl("button"),
      ownershipReleaseBtn: makeMiniEl("button"),
      permissionsBtn: makeMiniEl("button"),
      projectSelect: null,
    },
    isScopeValid: () => true,
    effectiveModelId: () => "gemini-2.5",
    effectiveEffort: () => "",
    renderPendingArea: noop,
    loadScheduledMessages: asyncNoop,
    ...rest.overrides,
  };
}

function createMenuControllerOpts({ prompt, addBtn, domExtra = {}, ...rest }) {
  return {
    ...createBaseControllerOpts({ ...rest, ownerScope: undefined }),
    dom: {
      form: makeMiniEl("form"),
      prompt,
      addBtn,
      optimizeBtn: makeMiniEl("button"),
      modelBtn: makeMiniEl("button"),
      modelMenu: makeMiniEl("div"),
      skillMenu: makeMiniEl("div"),
      fileMentionMenu: makeMiniEl("div"),
      fileMentionMenuId: "fm-1",
      contextInfoBtn: makeMiniEl("button"),
      claudeUsageBtn: null,
      projectSelect: null,
      skillMenuId: "sm-1",
      ...domExtra,
    },
    lifecycleAbort: new AbortController(),
    goalComposerReason: () => "",
    hasPendingReceipt: () => false,
    effectiveModelId: () => "gemini-2.5",
    effectiveEffort: () => "",
    rememberDraft: noop,
    triggerCompaction: asyncNoop,
    activateOptimization: noop,
    openSchedulePicker: noop,
    getScheduleDialog: () => null,
    fitApprovalArea: noop,
    ...rest.overrides,
  };
}

function createPaneStub({ primaryMain = true, bindingToken, threadId, getThread, isActiveThread = () => true, extra = {} }) {
  return {
    primaryMain,
    visible: true,
    bindingEpoch: 1,
    bindingToken,
    threadId,
    root: makeMiniEl("div"),
    get state() {
      return { thread: getThread(), turns: new Map(), queueVersion: 1, goalVersion: 0 };
    },
    isActiveThread,
    scheduleMessages: noop,
    reloadThread: asyncNoop,
    reloadQueue: asyncNoop,
    ...extra,
  };
}

function createSessionComposerWiringStubs({ onGuardCall, fakeGuardResult, onMenuOpts }) {
  return {
    sessionAuxController: {
      createSessionAuxController: () => ({
        openSchedulePicker: noop,
        getScheduleDialog: () => null,
        fitApprovalArea: noop,
        renderQueuedArea: noop,
        renderScheduledArea: noop,
        renderGoalArea: noop,
        renderPendingArea: noop,
        renderApprovalArea: noop,
        loadScheduledMessages: asyncNoop,
        syncMetrics: noop,
        onRebind: noop,
        dispose: noop,
      }),
    },
    sessionSendController: {
      createSessionSendController: () => ({
        evaluateActionGuards: overrides => {
          onGuardCall(overrides);
          return fakeGuardResult;
        },
        goalComposerReason: () => "",
        isFastWriting: () => false,
        hasPendingReceipt: () => false,
        currentPendingReceipt: () => null,
        isReceiptSending: () => false,
        syncOwnershipButtons: noop,
        updateFastButton: noop,
        updateOptimizationButton: noop,
        retryOwnership: asyncNoop,
        releaseOwnership: asyncNoop,
        triggerCompaction: asyncNoop,
        draftSnapshot: () => ({}),
        rememberDraft: noop,
        restoreDraft: noop,
        clearSubmittedInput: noop,
        restoreDraftFromRecovery: noop,
        cancelPendingOptimization: noop,
        activateOptimization: noop,
        canRetryFailedTurn: () => false,
        isRetryingTurn: () => false,
        retryFailedTurn: asyncNoop,
        sendMessage: asyncNoop,
        stopGeneration: asyncNoop,
        onRebind: noop,
        dispose: noop,
      }),
    },
    sessionMenuController: {
      createSessionMenuController: opts => {
        onMenuOpts(opts);
        return {
          syncAddMenuOptions: noop,
          updateModelButton: noop,
          updateModelMenu: noop,
          closeMenus: noop,
          refitMenus: noop,
          closeSkillMenu: noop,
          closeFileMentionMenu: noop,
          updateSkillMenu: noop,
          updateFileMentionMenu: noop,
          handlePromptKeydown: () => false,
          onSkillsUpdated: noop,
          resetSlashSuppression: noop,
          resetAtSuppression: noop,
          cancelComposedSlashSelection: noop,
          cancelComposedAtSelection: noop,
          finishComposedSlashSelection: () => false,
          finishComposedAtSelection: () => false,
          dispose: noop,
        };
      },
    },
  };
}

// 显式模块清单：各输入区控制器集成测试按需组合，避免重复内联桩定义的同时保持依赖边界透明。
const COMPOSER_COMMON_PLAIN = [
  "scrollFollow",
  "stores",
  "compaction",
  "pendingState",
  "taskPlanScroll",
  "threadCache",
  "threadDisplay",
  "selectedSkills",
  "draftRestore",
];

const SEND_AUX_EXTRA_PLAIN = [
  "channels",
  "diagnostics",
  "platform",
  "lazyPage",
  "api",
  "claudeNotices",
  "historyState",
  "pendingStore",
  "receiptRegistry",
  "sessionModel",
  "streamPacer",
  "turnError",
  "goalComposer",
  "composerSubmission",
  "goalState",
  "userContent",
  "queue",
  "sentDisplay",
  "related",
  "sharedState",
  "composerPermissions",
  "promptOptimizationState",
  "sendTiming",
];

const MENU_EXTRA_PLAIN = ["displayLabels", "overlayCoordinator", "fileIcons", "shellState", "claudeUsage", "fileMentions", "skillContext", "skills"];

function createComposerControllerBaseOverrides({ promptEl, notices, onDateTimeInvalid, includeMenu = false, includeAux = true } = {}) {
  return {
    permissions: { permissionModeKnown: () => false },
    recoveryStore: { recoveryStorageMessage: () => "" },
    dom: createInteractiveDomOverride(),
    button: { createButton: makeMockButton },
    dialog: createModalDialogOverride(),
    datetime: createDateTimeOverride({ onInvalid: onDateTimeInvalid }),
    icons: { icon: name => makeMiniEl("span", `icon-${name}`) },
    ...(notices ? { notice: { notice: (msg, err) => notices.push({ msg, err: Boolean(err) }) } } : {}),
    tooltip: { composerTooltips: { update: noop, clearContent: noop, setHooks: noop, isOpen: () => false } },
    ...(includeAux
      ? {
          approvals: { renderApprovals: noop },
          status: { createGoalStatusController: () => ({ render: noop, stopTimer: noop, onRebind: noop, dispose: noop }) },
        }
      : {}),
    ...(includeMenu
      ? {
          attachments: { composerLocalInputsSupported: () => true },
          menuParts: createMenuPartsOverride(),
        }
      : {}),
    actionCapabilities: { antigravityCommandSupported: () => true, claudeCommandSupported: () => true, claudeCompactMenuVisible: () => true },
    creationState: { codexCreationDefaultsState: null, creationProject: "" },
    drafts: {
      inputDraftEmpty: () => false,
      persistInputDraft: asyncNoop,
      persistQueuedEditDraft: asyncNoop,
      snapshotDraft: () => ({ text: promptEl?.value || "" }),
      storedDraft: () => ({ text: "" }),
    },
    inputContent: {
      composerInputContent: draft => ({ prompt: draft.text, images: [], files: [], quotes: [], composerDraft: draft }),
      queuedMessageInputDraft: () => ({ text: "", skills: [] }),
    },
    metrics: {
      composerMetricsTimingSummary: () => ({ timingData: null, details: [], modelDurationDetail: "" }),
      tokenCount: () => "0",
    },
    modelCatalog: {
      modelContext: () => ({}),
      readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: Date.now(), error: "" }),
    },
    newChatSettings: {
      loadCodexCreationDefaults: async () => ({}),
      newAntigravityPermissionMode: () => "default",
      newClaudePermissionMode: () => "configured",
      newCodexPermissionMode: () => "configured",
      rememberedNewChatSettings: () => null,
    },
    optionsState: { modelsLoadedAt: Date.now() },
    promptEditor: {
      composerPrompt: text => text,
      ensureScheduledPromptSpacing: () => 0,
      promptPlainText: el => el?.value || "",
      writePromptContent(el, text) {
        el.value = text;
      },
    },
    queuedEdit: { submitQueuedMessageEdit: async () => true },
    sendState: { sendSyncSatisfied: () => true },
    skillCatalog: {
      catalogWithinMaxAge: () => true,
      compactCommandIcon: () => makeMiniEl("span"),
      globalSkillsInvalidated: false,
      globalSkillsLoadedAt: 0,
      goalComposerIcon: () => makeMiniEl("span"),
      promptOptimizationCommandIcon: () => makeMiniEl("span"),
      skillCatalogPending: new Map(),
    },
  };
}

function makeMiniEl(tag = "div", className = "", text = "") {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    className,
    textContent: text,
    value: "",
    disabled: false,
    hidden: false,
    open: false,
    isConnected: true,
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    children: [],
    classList: {
      add(...names) {
        const cur = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        for (const n of names) if (n) cur.add(n);
        el.className = [...cur].join(" ");
      },
      remove(...names) {
        const cur = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        for (const n of names) cur.delete(n);
        el.className = [...cur].join(" ");
      },
      toggle(name, force) {
        const cur = new Set(
          String(el.className || "")
            .split(/\s+/)
            .filter(Boolean),
        );
        const shouldAdd = force === undefined ? !cur.has(name) : Boolean(force);
        if (shouldAdd) cur.add(name);
        else cur.delete(name);
        el.className = [...cur].join(" ");
        return shouldAdd;
      },
      contains(name) {
        return String(el.className || "")
          .split(/\s+/)
          .includes(name);
      },
    },
    append(...nodes) {
      el.children.push(...nodes.filter(Boolean));
    },
    replaceChildren(...nodes) {
      el.children = nodes.filter(Boolean);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    focus() {},
    closest() {
      return null;
    },
    contains() {
      return false;
    },
    showModal() {
      el.open = true;
    },
    close() {
      el.open = false;
      listeners.get("close")?.();
    },
    remove() {
      el.isConnected = false;
    },
  };
  return el;
}

test("UI-010 真实模块集成：额度受限 + 排队消息 / 队列暂停 / 运行中时，+ 菜单、scheduled-message.js 弹窗与 composer.js 口径 100% 一致", async () => {
  const nowMs = Date.now();
  const futureMs = nowMs + 30 * 60_000;

  const agyThread = {
    id: "agy-ui-010",
    backend: "antigravity",
    status: { type: "running" },
    queuedMessages: [{ id: "q-1", text: "启动flash subagent进行代码审核和修复", paused: true }],
    capabilities: { queue: true, supportsSteering: false, goalComposer: true },
  };

  async function runMainUi010Scenario({ editingQueued = null, editingMsg = null, initialGoal = null, initialScheduledAt = null } = {}, fn) {
    const notices = [];
    let selectedScheduledAt = initialScheduledAt;
    let selectedGoal = initialGoal;
    let dateTimeInvalid = false;

    const mainPrompt = makeMiniEl("div", "prompt-editor");
    mainPrompt.value = "继续";

    const mocks = mockModules([...COMPOSER_COMMON_PLAIN, "popup", "coreActions", "util", "deletionState", "metrics", "sendState"], {
      dom: createInteractiveDomOverride(),
      button: { createButton: makeMockButton },
      dialog: createModalDialogOverride(),
      datetime: createDateTimeOverride({
        onInvalid: invalid => {
          dateTimeInvalid = invalid;
        },
      }),
      icons: { icon: name => makeMiniEl("span", `icon-${name}`) },
      notice: { notice: (msg, err) => notices.push({ msg, err: Boolean(err) }) },
      paneRegistry: createMainPaneRegistryOverride({
        promptEl: mainPrompt,
        selectedId: agyThread.id,
        selectionToken: "tok-1",
        getThread: () => agyThread,
        composerState: createComposerSharedState({
          getGoal: () => selectedGoal,
          setGoal: v => {
            selectedGoal = v;
          },
          getScheduledAt: () => selectedScheduledAt,
          setScheduledAt: v => {
            selectedScheduledAt = v;
          },
        }),
        readComposerState: () => ({ selectedGoal, selectedScheduledAt }),
      }),
      coreState: {
        session: { device: { id: "dev-ui-010" }, readOnly: false, capabilities: { scheduledMessages: true, sessionSendMode: true } },
      },
      api: { receiptResultState: () => "completed" },
      drafts: {
        inputDraftEmpty: () => false,
        persistInputDraft: asyncNoop,
        snapshotDraft: () => ({ text: mainPrompt.value }),
        storedDraft: () => ({ text: "" }),
      },
      inputContent: { queuedMessageInputDraft: () => ({ text: "", skills: [] }) },
      promptEditor: { ensureScheduledPromptSpacing: () => 0 },
      scheduledState: {
        scheduledTimeLabel: () => "今天 17:06",
        setSelectedScheduledAt: value => {
          selectedScheduledAt = value;
        },
      },
      receiptContext: { captureReceiptOwner: () => ({}) },
      messageEdit: { editingMessage: editingMsg },
      queueState: { editingQueuedMessage: editingQueued },
      capabilities: {
        activeBackend: () => "antigravity",
        antigravityThreadId: id => String(id || "").startsWith("agy-"),
        conversationBackend: () => "antigravity",
        isActiveThread: () => true,
        privateInputScope: () => "scope-ui-010",
      },
      instances: {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
      },
    });

    await withHarnessMocks(
      mocks,
      async loader => {
        const schedMod = await loader.importModule("features/composer/scheduled-message.js");
        const composerMod = await loader.importModule("features/composer/composer.js");
        const rulesMod = await loader.importModule("features/composer/composer-rules.js");
        await fn({
          schedMod,
          composerMod,
          rulesMod,
          notices,
          getSelectedScheduledAt: () => selectedScheduledAt,
          getDateTimeInvalid: () => dateTimeInvalid,
        });
      },
      { globals: createComposerEnvGlobals({ prompt: mainPrompt, withWindow: false }) },
    );
  }

  // A. 额度受限 + 存在暂停排队消息 + 运行中（UI-010 图 2）：三处入口全部允许定时发送
  await runMainUi010Scenario({}, async ({ schedMod, composerMod, rulesMod, getSelectedScheduledAt, getDateTimeInvalid }) => {
    const mainGuards = composerMod.evaluateMainComposerGuards({ quotaLimited: true, nowMs });
    const schedGuard = schedMod.evaluateMainScheduleGuard({ quotaLimited: true, nowMs });
    const addMenu = rulesMod.buildComposerAddMenuOptions({
      inlineDescriptions: true,
      scheduledSupported: true,
      goalSupported: true,
      guards: mainGuards,
    });

    assert.equal(mainGuards.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED, "额度受限时普通即时发送明确受限");
    assert.equal(mainGuards.schedule.allowed, true, "composer.js 聚合门禁必须允许定时发送");
    assert.equal(schedGuard.allowed, true, "scheduled-message.js 弹窗门禁必须允许定时发送");
    assert.equal(addMenu.find(i => i.value === "scheduled")?.disabled, false, "+ 菜单定时发送必须启用");

    // 打开真实定时弹窗并确认合法未来时间
    schedMod.openScheduledMessagePicker();
    const dialog = schedMod.getScheduledMessageDialog();
    assert.equal(dialog?.open, true, "UI-010 额度受限+排队场景下必须正常打开定时发送弹窗");
    dialog.scheduleFields.input.value = new Date(futureMs).toISOString();
    dialog.scheduleFields.confirm.onClick();
    assert.equal(dialog.open, false);
    assert.equal(getSelectedScheduledAt(), futureMs, "确认合法时间后应写入定时时间");

    // 已选定时芯片后，主发送按钮门禁自动放行（不受 quotaLimited 阻断）
    const scheduledSendGuard = composerMod.canSendMainComposerMessage({ quotaLimited: true, nowMs });
    assert.equal(scheduledSendGuard.allowed, true, "已选合法定时芯片后发送按钮必须放行");

    // 弹窗内选择过去时间必须由 core/action-guards.js 统一拦截并标红
    schedMod.openScheduledMessagePicker();
    assert.equal(dialog.open, true);
    dialog.scheduleFields.input.value = new Date(nowMs - 60_000).toISOString();
    dialog.scheduleFields.confirm.onClick();
    assert.equal(dialog.open, true, "非法过去时间不得关闭弹窗");
    assert.equal(getDateTimeInvalid(), true);
    assert.equal(dialog.scheduleFields.error.textContent, "请选择未来 24 小时内的时间");
    dialog.close();
  });

  // B. 叠加活跃队列编辑态（UI-010 图 1 阻断线索）：+ 菜单、弹窗与 composer.js 三处口径完全一致
  await runMainUi010Scenario(
    { editingQueued: { state: "editing", threadId: agyThread.id, editId: "qe-1" } },
    async ({ schedMod, composerMod, rulesMod, notices }) => {
      const editingGuards = composerMod.evaluateMainComposerGuards({ quotaLimited: true, nowMs });
      const editingSchedGuard = schedMod.evaluateMainScheduleGuard({ quotaLimited: true, nowMs });
      const editingAddMenu = rulesMod.buildComposerAddMenuOptions({
        inlineDescriptions: true,
        scheduledSupported: true,
        goalSupported: true,
        guards: editingGuards,
      });

      assert.equal(editingGuards.schedule.allowed, false);
      assert.equal(editingGuards.schedule.code, ACTION_GUARD_CODES.EDITING);
      assert.deepEqual(editingSchedGuard, editingGuards.schedule, "弹窗门禁与主面板门禁必须 100% 一致");
      assert.equal(editingAddMenu.find(i => i.value === "scheduled")?.disabled, true);
      assert.equal(editingAddMenu.find(i => i.value === "scheduled")?.description, "请先完成消息或队列编辑");
      assert.equal(editingAddMenu.find(i => i.value === "goal")?.disabled, true);
      assert.equal(editingAddMenu.find(i => i.value === "goal")?.description, "请先完成消息或队列编辑");

      schedMod.openScheduledMessagePicker();
      assert.equal(schedMod.getScheduledMessageDialog(), null, "队列编辑态下定时弹窗不得打开");
      assert.equal(notices.at(-1)?.msg, "请先完成消息或队列编辑");
    },
  );

  // C. 目标模式互斥：与 + 菜单、composer.js 保持同一门禁原因
  await runMainUi010Scenario({ initialGoal: "goal-1" }, async ({ schedMod, composerMod, notices }) => {
    const goalGuards = composerMod.evaluateMainComposerGuards({ nowMs });
    assert.equal(goalGuards.schedule.code, ACTION_GUARD_CODES.GOAL_MODE_CONFLICT);
    schedMod.openScheduledMessagePicker();
    assert.equal(schedMod.getScheduledMessageDialog(), null);
    assert.equal(notices.at(-1)?.msg, "目标模式不支持定时发送，请先取消目标模式");
  });
});

test("UI-010 真实模块集成：session-send-controller.js 与 session-aux-controller.js 定时发送提交及侧边弹窗全链路门禁一致", async () => {
  const notices = [];
  const submittedScheduledPayloads = [];
  let editingQueued = null;
  let selectedGoal = null;
  let selectedScheduledAt = Date.now() + 20 * 60_000;
  let isActive = true;

  const sideThread = {
    id: "agy-side-ui010",
    backend: "antigravity",
    serviceSide: true,
    ephemeral: false,
    status: { type: "running" },
    queuedMessages: [{ id: "q-side-1", text: "排队中", paused: true }],
    capabilities: { queue: true, supportsSteering: false, goalComposer: true },
  };

  const prompt = makeMiniEl("textarea");
  prompt.value = "继续";

  await withHarnessMocks(
    mockModules([...COMPOSER_COMMON_PLAIN, ...SEND_AUX_EXTRA_PLAIN, "popup", "messageEdit", "deletionState"], {
      ...createComposerControllerBaseOverrides({ promptEl: prompt, notices }),
      coreActions: { applyQueuedSendResult: () => false, mutate: async () => ({ ok: true }), renderQueuedEditRecoveryControls: noop },
      paneRegistry: { readMainSessionState: () => ({ selectionToken: "tok-side" }) },
      coreState: {
        session: {
          device: { id: "dev-side-ui010" },
          readOnly: false,
          capabilities: { scheduledMessages: true, sessionSendMode: true, goalComposer: true },
        },
      },
      util: { randomId: () => "rand-ui010" },
      receiptContext: {
        receiptNotice: (_owner, msg, err) => notices.push({ msg, err: Boolean(err) }),
        receiptOwnerKey: p => p?.threadId || "",
      },
      queueState: {
        get editingQueuedMessage() {
          return editingQueued;
        },
        getPaneEditingQueuedMessage: () => editingQueued,
        queuedEditActions: new Set(),
      },
      capabilities: {
        antigravityThreadId: () => true,
        claudeNativeQueue: () => true,
        conversationBackend: () => "antigravity",
        privateInputScope: () => "scope-side-ui010",
      },
      instances: { conversationInstanceId: () => "antigravity:local" },
      scheduledMessage: {
        submitScheduledMessage: async payload => {
          submittedScheduledPayloads.push(payload);
          return { ok: true };
        },
      },
      scheduledState: { scheduledTimeLabel: () => "今天 17:06" },
    }),
    async loader => {
      const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
      const { createSessionAuxController } = await loader.importModule("features/composer/session-aux-controller.js");

      const pane = createPaneStub({
        primaryMain: false,
        bindingToken: "tok-side-1",
        threadId: sideThread.id,
        getThread: () => sideThread,
        isActiveThread: () => isActive,
      });
      const sharedState = createComposerSharedState({
        getGoal: () => selectedGoal,
        setGoal: v => {
          selectedGoal = v;
        },
        getScheduledAt: () => selectedScheduledAt,
        setScheduledAt: v => {
          selectedScheduledAt = v;
        },
      });
      const attachments = createComposerAttachmentsStub();
      const caps = {
        fixedThread: true,
        allowCreating: false,
        queuedEdit: true,
        allowEdit: false,
        fullScheduledControls: false,
        fullGoalControls: false,
      };
      const common = {
        pane,
        capabilities: caps,
        threadId: sideThread.id,
        ownerScope: "scope-side-ui010",
        prompt,
        state: sharedState,
        attachments,
        activeThread: () => sideThread,
      };
      const auxCtrl = createSessionAuxController(createAuxControllerOpts(common));
      const sendCtrl = createSessionSendController(createSendControllerOpts(common));

      // 1) 额度受限 + 暂停排队 + 运行中：侧边弹窗门禁与发送控制器评估完全一致且均放行定时发送
      const auxGuard = auxCtrl.evaluateScheduleGuard({ quotaLimited: true });
      const sendGuards = sendCtrl.evaluateActionGuards({ quotaLimited: true, hasDraft: true });
      assert.equal(auxGuard.allowed, true);
      assert.equal(sendGuards.schedule.allowed, true);
      assert.equal(sendGuards.send.allowed, true, "已选合法未来定时芯片时主发送委托定时门禁并放行");

      // 侧边目标模式在已选定时发送时优先命中定时互斥，清空定时芯片后命中 Antigravity 执行中，均由 canStartGoal 单源驱动
      assert.equal(sendCtrl.goalComposerReason(), "目标模式与定时发送不能同时使用，请先取消定时发送");
      const savedSchedule = selectedScheduledAt;
      selectedScheduledAt = null;
      assert.match(sendCtrl.goalComposerReason(), /Antigravity/);
      selectedScheduledAt = savedSchedule;

      // 已选合法未来定时芯片 -> sendMessage 成功直达 submitScheduledMessage
      await sendCtrl.sendMessage();
      assert.equal(submittedScheduledPayloads.length, 1);
      assert.equal(submittedScheduledPayloads[0].threadId, sideThread.id);
      assert.equal(submittedScheduledPayloads[0].prompt, "继续");

      // 2) 已选定时芯片时间过期 -> sendMessage 经 canScheduleMessage 统一拦截且不发请求
      notices.length = 0;
      selectedScheduledAt = Date.now() - 5000;
      await sendCtrl.sendMessage();
      assert.equal(submittedScheduledPayloads.length, 1, "过期定时时间不得穿透提交");
      assert.equal(notices.at(-1)?.msg, "请选择未来 24 小时内的时间");

      // 3) 侧边面板队列编辑态 -> openSchedulePicker 经 canScheduleMessage 拦截并展示统一文案
      notices.length = 0;
      editingQueued = { state: "editing", threadId: sideThread.id, editId: "qe-side" };
      await auxCtrl.openSchedulePicker();
      assert.equal(auxCtrl.getScheduleDialog(), null, "侧边队列编辑态不得打开定时发送弹窗");
      assert.equal(notices.at(-1)?.msg, "请先完成消息或队列编辑");

      // 4) 解除编辑态后，即使仍处于运行中与暂停排队，侧边 openSchedulePicker 正常打开弹窗
      editingQueued = null;
      selectedScheduledAt = Date.now() + 25 * 60_000;
      await auxCtrl.openSchedulePicker();
      assert.equal(auxCtrl.getScheduleDialog()?.open, true, "侧边非编辑态在运行中与排队场景下必须可打开定时弹窗");

      auxCtrl.dispose();
      sendCtrl.dispose();
    },
    { globals: createComposerEnvGlobals() },
  );
});

test("UI-010 四入口单源一致回归：session-menu-controller / scheduled-message / session-aux-controller / session-send-controller 在 deleting / instanceEnabled=false / quotaLimited+hasQueuedMessages 下 100% 对齐", async () => {
  const notices = [];
  let isDeletingLocked = false;
  let isDeleted = false;
  let isInstanceEnabled = true;
  let isQuotaLimited = false;
  let selectedScheduledAt = null;
  let selectedGoal = null;
  let threadBusyActivity = null;

  const baseThread = () => ({
    id: "agy-four-entry",
    backend: "antigravity",
    status: { type: "running" },
    quotaLimited: isQuotaLimited,
    queuedMessages: [{ id: "q-4", text: "排队中的指令", paused: true }],
    capabilities: { queue: true, supportsSteering: false, goalComposer: true, compact: true },
  });

  const promptEl = makeMiniEl("div", "prompt-editor");
  promptEl.value = "继续执行";
  const addBtnDirect = makeMiniEl("button", "composer-add-button");
  const addBtnDelegated = makeMiniEl("button", "composer-add-button");
  const mainComposerState = createComposerSharedState({
    getGoal: () => selectedGoal,
    setGoal: v => {
      selectedGoal = v;
    },
    getScheduledAt: () => selectedScheduledAt,
    setScheduledAt: v => {
      selectedScheduledAt = v;
    },
  });

  await withHarnessMocks(
    mockModules([...COMPOSER_COMMON_PLAIN, ...SEND_AUX_EXTRA_PLAIN, ...MENU_EXTRA_PLAIN, "popup", "messageEdit"], {
      ...createComposerControllerBaseOverrides({ promptEl, notices, includeMenu: true }),
      coreActions: {
        applyQueuedSendResult: () => false,
        loadPaneSkillChoices: async () => [],
        loadSkillChoices: async () => [],
        mutate: async () => ({ ok: true }),
        renderQueuedEditRecoveryControls: noop,
      },
      paneRegistry: createMainPaneRegistryOverride({
        promptEl,
        selectedId: "agy-four-entry",
        selectionToken: "tok-four-entry",
        getThread: baseThread,
        composerState: mainComposerState,
        readComposerState: () => ({ selectedGoal, selectedScheduledAt }),
      }),
      coreState: {
        session: {
          device: { id: "dev-four-entry" },
          readOnly: false,
          capabilities: {
            scheduledMessages: true,
            sessionSendMode: true,
            goalComposer: true,
            localFileInput: true,
            compact: true,
          },
        },
      },
      util: { randomId: () => "rand-four-entry" },
      api: { receiptResultState: () => "completed" },
      receiptContext: {
        receiptActivityForThread: () => threadBusyActivity,
        receiptNotice: (_owner, msg, err) => notices.push({ msg, err: Boolean(err) }),
        receiptOwnerKey: p => p?.threadId || "",
      },
      queueState: { queuedEditActions: new Set() },
      capabilities: {
        activeBackend: () => "antigravity",
        antigravityThreadId: () => true,
        claudeNativeQueue: () => true,
        conversationBackend: () => "antigravity",
        isActiveThread: () => true,
        privateInputScope: () => "scope-four-entry",
      },
      instances: {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => isInstanceEnabled,
      },
      deletionState: {
        threadDeleted: () => isDeleted,
        threadDeletionLocked: () => isDeletingLocked,
      },
      scheduledState: {
        scheduledTimeLabel: () => "今天 18:00",
        setSelectedScheduledAt: value => {
          selectedScheduledAt = value;
        },
      },
    }),
    async loader => {
      const composerMod = await loader.importModule("features/composer/composer.js");
      const schedMod = await loader.importModule("features/composer/scheduled-message.js");
      const { createSessionAuxController } = await loader.importModule("features/composer/session-aux-controller.js");
      const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
      const { createSessionMenuController } = await loader.importModule("features/composer/session-menu-controller.js");

      const pane = createPaneStub({
        primaryMain: true,
        bindingToken: "tok-four-entry",
        threadId: "agy-four-entry",
        getThread: baseThread,
      });
      const sharedState = Object.assign(
        createComposerSharedState({
          getGoal: () => selectedGoal,
          setGoal: v => {
            selectedGoal = v;
          },
          getScheduledAt: () => selectedScheduledAt,
          setScheduledAt: v => {
            selectedScheduledAt = v;
          },
        }),
        { compactingSubmit: false },
      );
      const attachments = createComposerAttachmentsStub();
      const caps = {
        fixedThread: false,
        allowCreating: true,
        queuedEdit: true,
        allowEdit: true,
        fullScheduledControls: false,
        fullGoalControls: true,
      };
      const common = {
        pane,
        capabilities: caps,
        threadId: "agy-four-entry",
        ownerScope: "scope-four-entry",
        prompt: promptEl,
        state: sharedState,
        attachments,
        activeThread: baseThread,
      };

      const sendCtrl = createSessionSendController(createSendControllerOpts(common));
      const auxCtrl = createSessionAuxController(createAuxControllerOpts(common));
      const makeMenuCtrl = (addBtn, extra = {}) =>
        createSessionMenuController(
          createMenuControllerOpts({
            ...common,
            addBtn,
            overrides: {
              goalComposerReason: () => sendCtrl.goalComposerReason(),
              openSchedulePicker: () => auxCtrl.openSchedulePicker(),
              getScheduleDialog: () => auxCtrl.getScheduleDialog(),
              ...extra,
            },
          }),
        );

      // 同时测试默认生产装配（无 sendController 参数，内部走 core/action-guards.js）与显式传入 sendController 两种路径
      const menuCtrlDirect = makeMenuCtrl(addBtnDirect);
      const menuCtrlDelegated = makeMenuCtrl(addBtnDelegated, { sendController: sendCtrl });

      const readAllFour = () => {
        menuCtrlDirect.syncAddMenuOptions();
        menuCtrlDelegated.syncAddMenuOptions();
        return {
          menuDirect: addBtnDirect.menuOptions.find(item => item.value === "scheduled"),
          menuDelegated: addBtnDelegated.menuOptions.find(item => item.value === "scheduled"),
          scheduledGuard: schedMod.evaluateMainScheduleGuard({ scheduledAtMs: null }),
          auxGuard: auxCtrl.evaluateScheduleGuard({ scheduledAtMs: null }),
          sendGuards: sendCtrl.evaluateActionGuards({ scheduledAtMs: null, hasDraft: true }),
          composerGuards: composerMod.evaluateMainComposerGuards({ scheduledAtMs: null }),
        };
      };

      // 场景 1a：deleting=true（删除锁定 threadDeletionLocked）-> 四入口统一禁用且原因为 deleting
      isDeletingLocked = true;
      isDeleted = false;
      isInstanceEnabled = true;
      isQuotaLimited = false;
      const deletingLockedRes = readAllFour();
      assert.equal(deletingLockedRes.menuDirect?.disabled, true, "+ 菜单（直连 action-guards）在 deleting=true 时必须禁用定时发送");
      assert.equal(deletingLockedRes.menuDelegated?.disabled, true, "+ 菜单（委托 sendController）在 deleting=true 时必须禁用定时发送");
      assert.equal(deletingLockedRes.menuDirect?.description, "此会话正在删除或待核对删除结果");
      assert.equal(deletingLockedRes.menuDelegated?.description, "此会话正在删除或待核对删除结果");
      assert.equal(deletingLockedRes.scheduledGuard.allowed, false);
      assert.equal(deletingLockedRes.scheduledGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletingLockedRes.auxGuard.allowed, false);
      assert.equal(deletingLockedRes.auxGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletingLockedRes.sendGuards.schedule.allowed, false);
      assert.equal(deletingLockedRes.sendGuards.schedule.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletingLockedRes.composerGuards.schedule.code, ACTION_GUARD_CODES.DELETING);
      schedMod.openScheduledMessagePicker();
      assert.equal(schedMod.getScheduledMessageDialog(), null, "deleting=true 时主定时弹窗不得打开");
      await auxCtrl.openSchedulePicker();
      assert.equal(auxCtrl.getScheduleDialog(), null, "deleting=true 时侧边定时弹窗不得打开");

      // 场景 1b：deleting=true（已删除 threadDeleted）-> 四入口同样统一禁用
      isDeletingLocked = false;
      isDeleted = true;
      const deletedRes = readAllFour();
      assert.equal(deletedRes.menuDirect?.disabled, true);
      assert.equal(deletedRes.menuDelegated?.disabled, true);
      assert.equal(deletedRes.scheduledGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletedRes.auxGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletedRes.sendGuards.schedule.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(deletedRes.composerGuards.schedule.code, ACTION_GUARD_CODES.DELETING);

      // 场景 2：instanceEnabled=false -> 四入口统一禁用且原因为 instance_disabled
      isDeleted = false;
      isInstanceEnabled = false;
      const disabledInstRes = readAllFour();
      assert.equal(disabledInstRes.menuDirect?.disabled, true, "+ 菜单在 instanceEnabled=false 时必须禁用定时发送");
      assert.equal(disabledInstRes.menuDelegated?.disabled, true);
      assert.equal(disabledInstRes.menuDirect?.description, "当前会话实例已在设置中停用");
      assert.equal(disabledInstRes.menuDelegated?.description, "当前会话实例已在设置中停用");
      assert.equal(disabledInstRes.scheduledGuard.allowed, false);
      assert.equal(disabledInstRes.scheduledGuard.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(disabledInstRes.auxGuard.allowed, false);
      assert.equal(disabledInstRes.auxGuard.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(disabledInstRes.sendGuards.schedule.allowed, false);
      assert.equal(disabledInstRes.sendGuards.schedule.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(disabledInstRes.composerGuards.schedule.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);

      // 场景 3：quotaLimited=true + hasQueuedMessages=true（叠加暂停队列 + 运行中）-> 四入口统一允许定时发送，即时发送按 quota_limited 拦截
      isInstanceEnabled = true;
      isQuotaLimited = true;
      const quotaRes = readAllFour();
      assert.equal(quotaRes.menuDirect?.disabled, false, "额度受限+排队消息时 + 菜单定时发送必须启用");
      assert.equal(quotaRes.menuDelegated?.disabled, false);
      assert.equal(quotaRes.scheduledGuard.allowed, true);
      assert.equal(quotaRes.auxGuard.allowed, true);
      assert.equal(quotaRes.sendGuards.schedule.allowed, true);
      assert.equal(quotaRes.sendGuards.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED, "普通即时发送仍须明确报 quota_limited");
      assert.equal(quotaRes.composerGuards.schedule.allowed, true);
      assert.equal(quotaRes.composerGuards.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED);

      // 场景 4：在途发送活动（activity.busy=true）-> 四入口统一报 busy 禁用定时发送
      threadBusyActivity = { busy: true, stopping: false };
      const busyRes = readAllFour();
      assert.equal(busyRes.menuDirect?.disabled, true);
      assert.equal(busyRes.menuDelegated?.disabled, true);
      assert.equal(busyRes.scheduledGuard.code, ACTION_GUARD_CODES.BUSY);
      assert.equal(busyRes.auxGuard.code, ACTION_GUARD_CODES.BUSY);
      assert.equal(busyRes.sendGuards.schedule.code, ACTION_GUARD_CODES.BUSY);
      assert.equal(busyRes.composerGuards.schedule.code, ACTION_GUARD_CODES.BUSY);
      threadBusyActivity = null;

      // 场景 5：已选的定时芯片已过期时，+ 菜单仍允许打开选择器改期（不被旧过期时间戳锁死）
      selectedScheduledAt = Date.now() - 60_000;
      const expiredChipRes = readAllFour();
      assert.equal(expiredChipRes.menuDirect?.disabled, false, "已选过期定时时间时 + 菜单仍须允许点开修改时间");
      assert.equal(expiredChipRes.menuDelegated?.disabled, false);

      menuCtrlDirect.dispose();
      menuCtrlDelegated.dispose();
      auxCtrl.dispose();
      sendCtrl.dispose();
    },
    { globals: createComposerEnvGlobals({ prompt: promptEl }) },
  );
});

// ---------------------------------------------------------------------------
// 6. Fix Wave 2 专项回归：订阅代次门禁、creating=true 非 Codex 新建、三态口径与装配、
//    VM 切片 coreStateStore 同步、sidebar/list-state.js 限流镜像对称性
// ---------------------------------------------------------------------------

test("[P1-1] core/store：监听器重入 setState 后动态注册的订阅者受 minRevision 门禁保护，不收到过时低版本或倒退抖动", () => {
  const store = createStore({ count: 0, tag: "init" });
  const lateSubEvents = [];
  const lateSelectorOffEvents = [];
  const lateSelectorOnEvents = [];
  const lateSelectorReentrantEvents = [];
  const sameCallbackFutureEvents = [];

  let unsubLate = null;
  let unsubSelOff = null;
  let unsubSelOn = null;
  let unsubSelReentrant = null;
  let unsubFuture = null;

  store.subscribe((next, _prev, ctx) => {
    if (ctx.revision === 1) {
      // 1a) 在收到 rev=1 时先动态注册一个订阅者，然后再推 rev=2：
      //     它注册瞬间 minRevision=1，必须跳过 rev=1、正常收到之后的 rev=2。
      unsubFuture = store.subscribe((s, _p, c) => {
        sameCallbackFutureEvents.push({ rev: c.revision, count: s.count });
      });

      // 连续重入写入 rev=2 与 rev=3，均压入 trampoline 队列待后续派发
      store.setState({ count: 2, tag: "r2" }, "reenter-2");
      store.setState({ count: 3, tag: "r3" }, "reenter-3");
      assert.equal(store.getRevision(), 3);

      // 此时 revision=3，在 trampoline 尚未排空 rev=2/rev=3 前动态注册 4 类新订阅者：
      unsubLate = store.subscribe((s, _p, c) => {
        lateSubEvents.push({ rev: c.revision, count: s.count, meta: c.meta });
      });
      unsubSelOff = store.subscribeSelector(
        s => s.count,
        (nextVal, prevVal, c) => {
          lateSelectorOffEvents.push({ rev: c.revision, prevVal, nextVal });
        },
        { fireImmediately: false },
      );
      unsubSelOn = store.subscribeSelector(
        s => s.count,
        (nextVal, prevVal, c) => {
          lateSelectorOnEvents.push({ rev: c.revision, prevVal, nextVal });
        },
        { fireImmediately: true },
      );
      unsubSelReentrant = store.subscribeSelector(
        s => s.count,
        (nextVal, prevVal, c) => {
          lateSelectorReentrantEvents.push({ rev: c.revision, prevVal, nextVal });
          if (c.revision === 3 && nextVal === 3) {
            // fireImmediately 回调自身再重入推进 rev=4
            store.setState({ count: 4, tag: "r4" }, "reenter-4");
          }
        },
        { fireImmediately: true },
      );
    }
  });

  // 触发初始变更 rev=1，连带在 trampoline 内排空 rev=2、rev=3、rev=4
  store.setState({ count: 1, tag: "r1" }, "outer-1");

  // 1) 在 rev=1 注册且随后发生 rev=2/3/4 的订阅者，跳过 rev=1，按严格递增收到 2/3/4
  assert.deepEqual(
    sameCallbackFutureEvents,
    [
      { rev: 2, count: 2 },
      { rev: 3, count: 3 },
      { rev: 4, count: 4 },
    ],
    "在 rev=1 注册的订阅者必须跳过 rev=1，按序收到其后的 rev=2/3/4",
  );

  // 2) 在 rev=3 注册的普通 subscribe：跳过排队中的 rev=2 与 rev=3，仅收到之后的 rev=4
  assert.deepEqual(lateSubEvents, [{ rev: 4, count: 4, meta: "reenter-4" }], "在 rev=3 动态注册的 subscribe 绝不得收到过时 rev=2 或已生效的 rev=3");

  // 3) 在 rev=3 注册的 subscribeSelector(fireImmediately=false)：
  //    无 minRevision 时排队中的 rev=2 会导致 3->2->3 倒退抖动；有门禁时直接跳过 rev=2/3，仅收到 3->4
  assert.deepEqual(
    lateSelectorOffEvents,
    [{ rev: 4, prevVal: 3, nextVal: 4 }],
    "subscribeSelector(fireImmediately=false) 绝不得因队列内旧 rev=2 触发 3->2 倒退抖动",
  );

  // 4) 在 rev=3 注册的 subscribeSelector(fireImmediately=true)：先立即触发一次 (3,3,rev=3)，随后跳过 rev=2/3，仅收到 rev=4
  assert.deepEqual(
    lateSelectorOnEvents,
    [
      { rev: 3, prevVal: 3, nextVal: 3 },
      { rev: 4, prevVal: 3, nextVal: 4 },
    ],
    "subscribeSelector(fireImmediately=true) 立即回放 rev=3 后，仅接收严格大于 3 的变更",
  );

  // 5) fireImmediately 回调内重入 setState 推到 rev=4 后才挂 subscribe（minRevision=4）：
  //    排队中的 rev=2/3/4 全部跳过，既不倒退回 2/3 也不重复触发 4
  assert.deepEqual(
    lateSelectorReentrantEvents,
    [{ rev: 3, prevVal: 3, nextVal: 3 }],
    "fireImmediately 内部重入推到 rev=4 后，minRevision=4 必须屏蔽队列中的 rev=2/3/4",
  );

  // 后续正常变更 rev=5 时，所有订阅者均从最新基线（count=4）平滑过渡到 count=5
  store.setState({ count: 5, tag: "r5" }, "outer-5");
  assert.deepEqual(lateSubEvents.at(-1), { rev: 5, count: 5, meta: "outer-5" });
  assert.deepEqual(lateSelectorOffEvents.at(-1), { rev: 5, prevVal: 4, nextVal: 5 });
  assert.deepEqual(lateSelectorOnEvents.at(-1), { rev: 5, prevVal: 4, nextVal: 5 });
  assert.deepEqual(lateSelectorReentrantEvents.at(-1), { rev: 5, prevVal: 4, nextVal: 5 });

  unsubLate?.();
  unsubSelOff?.();
  unsubSelOn?.();
  unsubSelReentrant?.();
  unsubFuture?.();
});

test("[P1-2] 真实 composer.js + scheduled-message.js + instances.js + capabilities.js + action-guards.js：creating=true 停用 codex:local 时新建 Claude/Antigravity 正确放行，反之正确拦截", async () => {
  const appearance = {
    sessionInstances: {
      "codex:local": false,
      "claude:local": true,
      "antigravity:local": true,
    },
  };
  const promptEl = makeMiniEl("div", "prompt-editor");
  promptEl.value = "新建非 Codex 会话提示词";
  const mainSessionState = {
    selectedId: null,
    selectionVersion: 1,
    selectionToken: "tok-p1-2",
    creating: true,
    thread: null,
    tokenUsageVersion: 0,
  };
  const mainComposerState = {
    selectedGoal: null,
    selectedScheduledAt: null,
    sending: false,
    stopping: false,
    quotedReferences: [],
    selectedInlineQuotes: [],
  };

  await withHarnessMocks(
    mockModules([...COMPOSER_COMMON_PLAIN, "notice", "popup", "messageEdit", "queueState", "deletionState", "scheduledState", "metrics", "promptEditor"], {
      dom: createInteractiveDomOverride((label, _a, _c, cls) => makeMiniEl("button", cls, label)),
      button: { createButton: () => makeMiniEl("button") },
      datetime: createDateTimeOverride(),
      dialog: createModalDialogOverride(),
      icons: { icon: () => makeMiniEl("span") },
      coreActions: { mutate: async () => ({ ok: true }) },
      paneRegistry: createMainPaneRegistryOverride({
        promptEl,
        selectedId: null,
        selectionToken: "tok-p1-2",
        creating: true,
        getThread: () => mainSessionState.thread,
        composerState: mainComposerState,
        extra: {
          readMainSessionState: () => mainSessionState,
        },
      }),
      coreState: {
        session: {
          device: { id: "dev-p1-2" },
          readOnly: false,
          serviceConnected: true,
          capabilities: {
            claudeSessions: true,
            antigravitySessions: true,
            scheduledMessages: true,
            sessionSendMode: true,
          },
        },
        getTransportConnected: () => true,
      },
      util: { randomId: () => "rand-p1-2" },
      api: { api: async () => ({ ok: true }), receiptResultState: () => "ok" },
      theme: { appearance },
      receiptContext: { captureReceiptOwner: () => ({}) },
      relatedState: { relatedNavigationOwner: "test" },
      drafts: {
        inputDraftEmpty: () => false,
        recoveryGeneration: 0,
        snapshotDraft: () => ({}),
        storedDraft: () => null,
      },
      inputContent: { queuedMessageInputDraft: () => null },
      sendState: { claudeGiveUpDelayMs: 15_000 },
    }),
    async loader => {
      // 真实加载 creation-state.js + capabilities.js + instances.js + action-guards.js + composer.js + scheduled-message.js
      const creationMod = await loader.importModule("features/composer/creation-state.js");
      const instancesMod = await loader.importModule("features/session/instances.js");
      const composerMod = await loader.importModule("features/composer/composer.js");
      const schedMod = await loader.importModule("features/composer/scheduled-message.js");

      instancesMod.setSessionInstances([
        { id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, legacyDefault: true },
        { id: "claude:local", backend: "claude", label: "Claude", ready: true, installed: true, legacyDefault: true },
        { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true, legacyDefault: false },
      ]);

      // 1) 停用 codex:local，启用 claude:local -> 新建 Claude 会话必须放行
      creationMod.assignCreationBackend("claude");
      creationMod.setCreationInstanceId("claude:local");
      const claudeSnap = composerMod.buildMainComposerGuardSnapshot();
      assert.equal(claudeSnap.creating, true);
      assert.equal(claudeSnap.backend, "claude", "creating=true 时必须通过 activeBackend() 读取到 claude");
      assert.equal(claudeSnap.instanceEnabled, true, "停用 codex:local 不得短路误禁已启用的 claude:local");
      assert.equal(composerMod.canSendMainComposerMessage().allowed, true, "新建已启用 Claude 会话必须允许发送");
      assert.equal(
        schedMod.evaluateMainScheduleGuard().code,
        ACTION_GUARD_CODES.THREAD_REQUIRED,
        "新建已启用 Claude 会话时定时门禁应报 thread_required 而非 instance_disabled",
      );

      // 2) 停用 codex:local，启用 antigravity:local -> 新建 Antigravity 会话同样放行
      creationMod.assignCreationBackend("antigravity");
      creationMod.setCreationInstanceId("antigravity:local");
      const agySnap = composerMod.buildMainComposerGuardSnapshot();
      assert.equal(agySnap.backend, "antigravity");
      assert.equal(agySnap.instanceEnabled, true);
      assert.equal(composerMod.canSendMainComposerMessage().allowed, true, "新建已启用 Antigravity 会话必须允许发送");

      // 3) 反向：启用 codex:local、停用 claude:local -> 新建 Claude 会话必须被精确拦截为 instance_disabled
      appearance.sessionInstances["codex:local"] = true;
      appearance.sessionInstances["claude:local"] = false;
      creationMod.assignCreationBackend("claude");
      creationMod.setCreationInstanceId("claude:local");
      const disabledClaudeSnap = composerMod.buildMainComposerGuardSnapshot();
      assert.equal(disabledClaudeSnap.backend, "claude");
      assert.equal(disabledClaudeSnap.instanceEnabled, false);
      assert.equal(composerMod.canSendMainComposerMessage().code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(schedMod.evaluateMainScheduleGuard().code, ACTION_GUARD_CODES.INSTANCE_DISABLED);

      // 4) 停用 codex:local、启用 claude:local 时 scheduled-message.js 经统一单源 composer.js + action-guards.js 放行，
      //    并在已有会话下准确识别 composerState.sending / composerState.stopping
      appearance.sessionInstances["codex:local"] = false;
      appearance.sessionInstances["claude:local"] = true;
      assert.equal(schedMod.evaluateMainScheduleGuard().code, ACTION_GUARD_CODES.THREAD_REQUIRED);

      mainSessionState.creating = false;
      mainSessionState.selectedId = "claude-00000000-0000-0000-0000-000000000001";
      mainSessionState.thread = { id: mainSessionState.selectedId, backend: "claude", instanceId: "claude:local" };
      mainComposerState.sending = true;
      assert.equal(schedMod.evaluateMainScheduleGuard().code, ACTION_GUARD_CODES.BUSY);
      mainComposerState.sending = false;
      mainComposerState.stopping = true;
      assert.equal(schedMod.evaluateMainScheduleGuard().code, ACTION_GUARD_CODES.STOPPING);
      mainComposerState.stopping = false;
      assert.equal(schedMod.evaluateMainScheduleGuard().allowed, true);
    },
    { globals: { document: { hidden: false } } },
  );
});

test("[P2-5] UI-010 四入口 instanceEnabled 三态边界（undefined/null/true 放行、仅 false 停用）与 session-composer.js 装配 evaluateActionGuards 接线", async () => {
  // 1) 通过 withHarnessMocks 真实加载四入口模块并剥离 core/action-guards.js 函数以激活兜底分支，
  //    验证四入口对 instanceEnabled 的三态边界严格一致（对齐 core/action-guards.js:408：仅 === false 视为停用）。
  let rawEnabledReturn = undefined;
  const promptEl = makeMiniEl("div", "prompt-editor");
  promptEl.value = "hello";
  const menuAddBtn = makeMiniEl("button", "composer-add-button");
  const tristateThread = {
    id: "t-tristate",
    backend: "codex",
    status: { type: "idle" },
    queuedMessages: [],
    capabilities: { queue: true, supportsSteering: true, goalComposer: true, compact: true },
  };
  const tristateComposerState = createComposerSharedState();
  // 直接使用真实 core/action-guards.js 单源门禁验证四入口三态口径（仅 === false 视为停用）
  await withHarnessMocks(
    mockModules([...COMPOSER_COMMON_PLAIN, ...SEND_AUX_EXTRA_PLAIN, ...MENU_EXTRA_PLAIN, "notice", "popup", "messageEdit", "deletionState", "scheduledState"], {
      ...createComposerControllerBaseOverrides({ promptEl, includeMenu: true }),
      coreActions: {
        loadPaneSkillChoices: async () => [],
        loadSkillChoices: async () => [],
        mutate: async () => ({ ok: true }),
        renderQueuedEditRecoveryControls: noop,
      },
      paneRegistry: createMainPaneRegistryOverride({
        promptEl,
        selectedId: "t-tristate",
        selectionToken: "tok-tristate",
        getThread: () => tristateThread,
        composerState: tristateComposerState,
        readComposerState: () => ({ selectedGoal: null, selectedScheduledAt: null, sending: false, stopping: false }),
      }),
      coreState: {
        session: {
          device: { id: "dev-tristate" },
          readOnly: false,
          capabilities: { scheduledMessages: true, sessionSendMode: true, goalComposer: true, localFileInput: true, compact: true },
        },
      },
      util: { randomId: () => "rand-tristate" },
      api: { receiptResultState: () => "completed" },
      receiptContext: {},
      queueState: { queuedEditActions: new Set() },
      capabilities: {
        privateInputScope: () => "scope-tristate",
      },
      instances: { sessionInstanceEnabled: () => rawEnabledReturn },
    }),
    async loader => {
      const composerMod = await loader.importModule("features/composer/composer.js");
      const schedMod = await loader.importModule("features/composer/scheduled-message.js");
      const auxMod = await loader.importModule("features/composer/session-aux-controller.js");
      const menuMod = await loader.importModule("features/composer/session-menu-controller.js");

      const pane = {
        primaryMain: true,
        isActiveThread: () => false,
        capabilities: { allowCreating: true, queuedEdit: false, allowEdit: false },
      };
      const sharedState = createComposerSharedState();
      const sharedAttachments = createComposerAttachmentsStub();
      const common = {
        pane,
        capabilities: pane.capabilities,
        threadId: "t-tristate",
        ownerScope: "scope-tristate",
        draftKey: "$t-tristate",
        prompt: promptEl,
        state: sharedState,
        attachments: sharedAttachments,
        activeThread: () => tristateThread,
        backend: "codex",
      };
      const auxCtrl = auxMod.createSessionAuxController(createAuxControllerOpts(common));
      const menuCtrl = menuMod.createSessionMenuController(
        createMenuControllerOpts({
          ...common,
          addBtn: menuAddBtn,
          domExtra: {
            fileMentionMenuId: "fm-tristate",
            claudeUsageBtn: makeMiniEl("button"),
            projectSelect: makeMiniEl("select"),
            skillMenuId: "sk-tristate",
          },
          overrides: {
            isPromptReadOnly: () => false,
            effectiveModelId: () => "gpt-5",
          },
        }),
      );

      for (const val of [undefined, null, true]) {
        rawEnabledReturn = val;
        assert.equal(composerMod.canScheduleMainComposerMessage().allowed, true, `composer 兜底 sessionInstanceEnabled=${String(val)} 必须放行`);
        assert.equal(
          composerMod.canScheduleMainComposerMessage({ instanceEnabled: val }).allowed,
          true,
          `composer 兜底 overrides.instanceEnabled=${String(val)} 必须放行`,
        );
        assert.equal(schedMod.evaluateMainScheduleGuard().allowed, true, `scheduled-message 兜底 sessionInstanceEnabled=${String(val)} 必须放行`);
        assert.equal(
          schedMod.evaluateMainScheduleGuard({ instanceEnabled: val }).allowed,
          true,
          `scheduled-message 兜底 overrides.instanceEnabled=${String(val)} 必须放行`,
        );
        assert.equal(auxCtrl.evaluateScheduleGuard().allowed, true, `session-aux-controller 兜底 sessionInstanceEnabled=${String(val)} 必须放行`);
        assert.equal(
          auxCtrl.evaluateScheduleGuard({ instanceEnabled: val }).allowed,
          true,
          `session-aux-controller 兜底 overrides.instanceEnabled=${String(val)} 必须放行`,
        );
        menuCtrl.syncAddMenuOptions();
        assert.equal(
          menuAddBtn.menuOptions.find(opt => opt.value === "scheduled")?.disabled,
          false,
          `+ 菜单兜底 sessionInstanceEnabled=${String(val)} 定时发送必须启用`,
        );
        assert.equal(menuAddBtn.disabled, false, `+ 菜单兜底 sessionInstanceEnabled=${String(val)} 时 + 按钮不得置灰`);
      }

      rawEnabledReturn = false;
      assert.equal(composerMod.canScheduleMainComposerMessage().allowed, false, "composer 兜底 instanceEnabled=false 必须拦截");
      assert.equal(composerMod.canScheduleMainComposerMessage({ instanceEnabled: false }).allowed, false);
      assert.equal(schedMod.evaluateMainScheduleGuard().code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(auxCtrl.evaluateScheduleGuard().code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(auxCtrl.evaluateScheduleGuard({ instanceEnabled: false }).code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      menuCtrl.syncAddMenuOptions();
      assert.equal(menuAddBtn.menuOptions.find(opt => opt.value === "scheduled")?.disabled, true);
      assert.equal(menuAddBtn.disabled, true, "sessionInstanceEnabled=false 时 + 按钮必须置灰");

      menuCtrl.dispose();
      auxCtrl.dispose();
    },
    { globals: createComposerEnvGlobals({ prompt: promptEl }) },
  );

  // 2) 真实加载 session-composer.js，验证 createSessionComposer 装配 createSessionMenuController 时注入了 evaluateActionGuards，
  //    且调用时真实委托给 sendController.evaluateActionGuards(overrides)
  let capturedMenuOpts = null;
  const capturedGuardCalls = [];
  const fakeGuardResult = { snapshot: { instanceEnabled: true }, schedule: { allowed: true, code: "allowed", reason: "" } };

  await withHarnessMocks(
    mockModules(
      [
        "backgroundTasks",
        "channels",
        "displayLabels",
        "permissions",
        "platform",
        "coreActions",
        "overlayCoordinator",
        "paneRegistry",
        "notice",
        "popup",
        "approvalDeck",
        "compaction",
        "receiptContext",
        "goalState",
        "mainNavigation",
        "mediaState",
        "messageEdit",
        "queuedEdit",
        "queueState",
        "connectionState",
        "instances",
        "relatedState",
        "related",
        "threadCache",
        "shellState",
        "deletionState",
        "sharedState",
        "creationState",
        "fileMentions",
        "metrics",
        "modelChoice",
        "newChat",
        "optionsState",
        "composerPermissions",
        "promptEditHistory",
        "promptEditor",
        "scheduledState",
        "skillCatalog",
        "warm",
        "model",
        "render",
        "toolbar",
      ],
      {
        attachments: {
          LONG_PASTE_TEXT_THRESHOLD: 8000,
          createComposerAttachmentsController: () =>
            createComposerAttachmentsStub({
              remoteAttachmentSources: () => [],
              remoteFileSources: () => [],
              addImageFiles: asyncNoop,
              syncUi: noop,
              dispose: noop,
            }),
        },
        sessionFiles: { createWorkspaceBranch: () => makeRichEl("span") },
        coreState: { session: { device: { id: "dev-wire" }, capabilities: {} } },
        util: { randomId: () => "rand-wire" },
        button: { createButton: ({ label = "", className = "" } = {}) => makeRichEl("button", className, label) },
        clipboard: { copyRichContent: async () => true, copyText: async () => true },
        dom: {
          element: (tag, cls, text) => makeRichEl(tag, cls, text),
          button: (label, _a, _c, cls) => makeRichEl("button", cls, label),
        },
        icons: { icon: () => makeRichEl("span"), promptOptimizationIcon: () => makeRichEl("span") },
        select: {
          selectControl: () => ({
            root: makeRichEl("div"),
            trigger: makeRichEl("button"),
            value: "",
            setOptions: noop,
            setDisabled: noop,
            dispose: noop,
          }),
        },
        tooltip: { composerTooltips: null },
        sessionModel: { resolveSessionComposerMode: () => "send" },
        actionCapabilities: { antigravityCommandSupported: () => true, claudeCommandSupported: () => true },
        capabilities: { privateInputScope: () => "scope-wire" },
        claudeUsage: { mountClaudeUsage: () => ({ update: noop, dispose: noop }) },
        composerComposer: {
          mountComposerScroll: () => ({ expand: noop, scrollConversation: noop, collapsed: false, dispose: noop }),
        },
        drafts: { newDraftKey: () => "draft-wire" },
        modelCatalog: { readModelCatalogForInstance: () => [] },
        sendState: { composerDiagnosticState: null, sendSyncSatisfied: () => true },
        ...createSessionComposerWiringStubs({
          onGuardCall: overrides => capturedGuardCalls.push(overrides),
          fakeGuardResult,
          onMenuOpts: opts => {
            capturedMenuOpts = opts;
          },
        }),
      },
    ),
    async loader => {
      const { createSessionComposer } = await loader.importModule("features/composer/session-composer.js");
      const pane = {
        primaryMain: true,
        paneId: "main-wire",
        threadId: "t-wire",
        bindingEpoch: 1,
        visible: true,
        root: makeRichEl("div"),
        capabilities: { queuedEdit: true, allowEdit: true, fixedThread: false },
        state: { creating: false, thread: { id: "t-wire", backend: "codex" }, turns: new Map() },
        getOwnerScope: () => "scope-wire",
        isActiveThread: () => false,
        syncTabState: noop,
      };
      const composer = createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
      assert.equal(
        typeof capturedMenuOpts?.evaluateActionGuards,
        "function",
        "session-composer.js 必须向 createSessionMenuController 注入 evaluateActionGuards",
      );
      const probeOverrides = { scheduledAtMs: null, supportsScheduled: true, supportsGoal: true };
      const returned = capturedMenuOpts.evaluateActionGuards(probeOverrides);
      assert.equal(returned, fakeGuardResult, "注入的 evaluateActionGuards 必须返回 sendController.evaluateActionGuards 的结果");
      assert.deepEqual(capturedGuardCalls, [probeOverrides], "evaluateActionGuards 必须原样透传 overrides 给 sendController");
      composer.dispose();
    },
    { globals: createComposerEnvGlobals({ makeNode: makeRichEl }) },
  );
});

test("[P2-6] core/state.js：遗留 harness-source/VM 夹具已永久删除，7 个导出 setter 实时同步 coreStateStore 与活绑定", async () => {
  // 1) 确认 ARCH-006 遗留 VM 切片基础设施已彻底从磁盘删除
  const retiredLegacyFiles = ["harness-source.mjs", "harness-ui-state/shared-core.mjs", "harness-ui-state/shared-harnesses.mjs"];
  for (const relPath of retiredLegacyFiles) {
    assert.equal(existsSync(resolve(import.meta.dirname, relPath)), false, `遗留 VM 切片基础设施 scripts/${relPath} 必须已永久删除`);
  }

  // 2) 通过原生 ESM Loader 加载真实 core/state.js，依次调用 7 个真实导出 setter，
  //    断言每次调用均实时同步 coreStateStore、推进 getCoreStateRevision() 7 次，且 getCoreState() 与模块导出活绑定完全一致。
  const expectedCoreSetters = ["setSession", "setSidebar", "setConnected", "setBusy", "setNativeConnectionVersion", "setPageLeaving", "setStopping"];

  await withHarnessMocks(
    mockModules(["dom"]),
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      const startRev = stateMod.getCoreStateRevision();
      const metaLog = [];
      const revLog = [];
      const unsub = stateMod.subscribeCoreState((_next, _prev, ctx) => {
        metaLog.push(ctx.meta);
        revLog.push(ctx.revision);
      });
      try {
        const nextSession = {
          device: { id: "esm-dev-1", readOnly: true },
          serverVersion: "0.26.9",
          appVersion: "0.26.9-web",
        };
        const nextSidebar = { projects: [{ id: "p-esm" }], threads: [] };

        assert.equal(stateMod.setSession(nextSession), nextSession);
        assert.equal(stateMod.session, nextSession);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 1);
        const afterSessionSnap = stateMod.getCoreState();
        assert.equal(afterSessionSnap.deviceId, "esm-dev-1");
        assert.equal(afterSessionSnap.readOnly, true);
        assert.equal(afterSessionSnap.serverVersion, "0.26.9");
        assert.equal(afterSessionSnap.appVersion, "0.26.9-web");

        assert.equal(stateMod.setSidebar(nextSidebar), nextSidebar);
        assert.equal(stateMod.getSidebar(), nextSidebar);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 2);
        assert.deepEqual(stateMod.getCoreState().sidebar, nextSidebar);

        assert.equal(stateMod.setConnected(true), true);
        assert.equal(stateMod.getConnected(), true);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 3);
        assert.equal(stateMod.getCoreState().connected, true);

        assert.equal(stateMod.setBusy(true), true);
        assert.equal(stateMod.getBusy(), true);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 4);
        assert.equal(stateMod.getCoreState().busy, true);

        assert.equal(stateMod.setNativeConnectionVersion(42), 42);
        assert.equal(stateMod.getNativeConnectionVersion(), 42);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 5);
        assert.equal(stateMod.getCoreState().nativeConnectionVersion, 42);

        assert.equal(stateMod.setPageLeaving(true), true);
        assert.equal(stateMod.getPageLeaving(), true);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 6);
        assert.equal(stateMod.getCoreState().pageLeaving, true);

        assert.equal(stateMod.setStopping(true), true);
        assert.equal(stateMod.getStopping(), true);
        assert.equal(stateMod.getCoreStateRevision(), startRev + 7);
        assert.equal(stateMod.getCoreState().stopping, true);

        assert.deepEqual(metaLog, expectedCoreSetters, "7 个真实导出 setter 均须以对应 setter 名实时同步 coreStateStore");
        assert.deepEqual(
          revLog,
          [startRev + 1, startRev + 2, startRev + 3, startRev + 4, startRev + 5, startRev + 6, startRev + 7],
          "7 次状态变更须逐次推进 7 次 coreStateStore revision",
        );
        assert.equal(stateMod.getCoreStateRevision(), startRev + 7, "7 次状态变更须推进 7 次 coreStateStore revision");

        const snap = stateMod.getCoreState();
        assert.equal(snap.deviceId, stateMod.session.device.id);
        assert.equal(snap.readOnly, stateMod.session.device.readOnly);
        assert.equal(snap.serverVersion, stateMod.session.serverVersion);
        assert.equal(snap.appVersion, stateMod.session.appVersion);
        assert.deepEqual(snap.sidebar, stateMod.getSidebar());
        assert.equal(snap.connected, stateMod.getConnected());
        assert.equal(snap.busy, stateMod.getBusy());
        assert.equal(snap.nativeConnectionVersion, stateMod.getNativeConnectionVersion());
        assert.equal(snap.pageLeaving, stateMod.getPageLeaving());
        assert.equal(snap.stopping, stateMod.getStopping());
      } finally {
        unsub();
      }
    },
    { globals: { document: { hidden: false } } },
  );
});

function createListStateMocks() {
  return mockModules(["capabilities"], {
    coreState: { getTransportConnected: () => true },
    sessionStatus: { sessionAttentionState: () => "idle", sessionScheduledLabel: () => "", sessionWaitingLabel: () => "" },
  });
}

test("[R2-Rust P2-3] features/sidebar/list-state.js：normalizeTurnOutcome 限流识别与余额/账单排除词与后端完全对称", async () => {
  await withHarnessMocks(createListStateMocks(), async loader => {
    const { normalizeTurnOutcome } = await loader.importModule("features/sidebar/list-state.js");

    // 1) 限流命中项（含新增 usageLimitExceeded 与 usage-limit）
    for (const [label, error] of [
      ["usageLimitExceeded 驼峰错误码", { code: "usageLimitExceeded", message: "Request denied" }],
      ["usage-limit 连字符文案", { message: "Workspace usage-limit reached" }],
      ["usage_limit 下划线文案", { message: "usage_limit exceeded" }],
      ["rate-limit 连字符文案", { message: "API rate-limit hit" }],
      ["RESOURCE_EXHAUSTED", { nativeMessage: "RESOURCE_EXHAUSTED" }],
      ["纯 429 上游状态码", { upstreamStatusCode: 429, message: "retry later" }],
    ]) {
      assert.equal(normalizeTurnOutcome({ id: "rl-1", status: "failed", error }).kind, "rateLimit", `${label} 应识别为 rateLimit`);
    }

    // 2) 余额/账单/鉴权排除项（即便带 429 或 quota/limit 字样也不得误标为 rateLimit）
    for (const [label, error] of [
      ["429 + billing_error", { statusCode: 429, code: "billing_error", message: "Too many requests" }],
      ["429 + Insufficient balance（空格版）", { statusCode: 429, message: "Insufficient balance on account" }],
      ["429 + insufficient_balance", { statusCode: 429, message: "insufficient_balance" }],
      ["429 + Insufficient credits（空格版）", { statusCode: 429, message: "Insufficient credits remaining" }],
      ["429 + insufficient_credits", { statusCode: 429, message: "insufficient_credits" }],
      ["429 + Insufficient quota（空格版）", { statusCode: 429, message: "Insufficient quota for this billing period" }],
      ["429 + insufficient_quota", { statusCode: 429, message: "insufficient_quota" }],
      ["429 + credit balance is too low", { statusCode: 429, message: "Your credit balance is too low to access the API" }],
      ["429 + account...balance", { statusCode: 429, message: "Your account has zero balance" }],
      ["429 + account...credit", { statusCode: 429, message: "Account credit depleted" }],
      ["429 + billing_not_active", { statusCode: 429, message: "billing_not_active" }],
      ["429 + disk quota", { statusCode: 429, message: "disk quota exceeded" }],
      ["424 backendAuthRequired + rate limit", { statusCode: 424, backendAuthRequired: true, message: "rate limit" }],
      ["localFallback 429", { statusCode: 429, statusCodeSource: "localFallback", message: "unknown error" }],
    ]) {
      assert.equal(normalizeTurnOutcome({ id: "bl-1", status: "failed", error }).kind, "failed", `${label} 必须被排除并归类为 failed，不得误标为 rateLimit`);
    }
  });
});

/**
 * 解析 Rust 源码中 `pub(crate) const <NAME>: &[&str] = &[ ... ];` 常量字符串数组，
 * 用于跨语言防漂移契约测试（只读解析，不依赖外部工具）。
 */
function extractRustStringArrayConst(rustSrc, constName) {
  const declRe = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${constName}\\s*:\\s*&\\[&str\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];`, "u");
  const match = rustSrc.match(declRe);
  assert.ok(match, `service_history.rs 必须定义常量数组 ${constName}`);
  const body = match[1].replace(/\/\/[^\n]*/gu, "");
  const items = [];
  const strRe = /"((?:\\.|[^"\\])*)"/gu;
  let rest = body;
  for (const m of body.matchAll(strRe)) {
    items.push(JSON.parse(`"${m[1]}"`));
  }
  rest = body.replace(strRe, "").replace(/[\s,]+/gu, "");
  assert.equal(rest, "", `${constName} 包含无法识别的字面量片段: ${rest}`);
  return items;
}

test("[Fix Wave 3 · StructFix-2] 跨语言防漂移契约：list-state.js 与 service_history.rs 限流/账单规范词典及分类结果 1:1 严格一致", async () => {
  const rustPath = resolve(import.meta.dirname, "../crates/elves-harness/src/service_history.rs");
  const rustSrc = await readFile(rustPath, "utf8");
  const rustBillingPhrases = extractRustStringArrayConst(rustSrc, "BILLING_EXCLUSION_PHRASES");
  const rustRateLimitPhrases = extractRustStringArrayConst(rustSrc, "RATE_LIMIT_SIGNAL_PHRASES");

  await withHarnessMocks(createListStateMocks(), async loader => {
    const { BILLING_EXCLUSION_PHRASES, RATE_LIMIT_SIGNAL_PHRASES, normalizeRateLimitText, normalizeTurnOutcome } =
      await loader.importModule("features/sidebar/list-state.js");

    // 1) 词表 1:1 严格镜像校验（顺序与元素完全一致，杜绝前后端再次漂移）
    assert.ok(rustBillingPhrases.length > 0, "后端 BILLING_EXCLUSION_PHRASES 不能为空");
    assert.ok(rustRateLimitPhrases.length > 0, "后端 RATE_LIMIT_SIGNAL_PHRASES 不能为空");
    assert.deepEqual([...BILLING_EXCLUSION_PHRASES], rustBillingPhrases, "前端 BILLING_EXCLUSION_PHRASES 必须与 service_history.rs 完全一致");
    assert.deepEqual([...RATE_LIMIT_SIGNAL_PHRASES], rustRateLimitPhrases, "前端 RATE_LIMIT_SIGNAL_PHRASES 必须与 service_history.rs 完全一致");

    // 2) 词表规范化不变式校验：所有词条均须无重复且处于已归一化形式
    for (const [name, list] of [
      ["BILLING_EXCLUSION_PHRASES", BILLING_EXCLUSION_PHRASES],
      ["RATE_LIMIT_SIGNAL_PHRASES", RATE_LIMIT_SIGNAL_PHRASES],
    ]) {
      const seen = new Set();
      for (const phrase of list) {
        assert.ok(phrase.length > 0, `${name} 不得包含空词条`);
        assert.equal(normalizeRateLimitText(phrase), phrase, `${name} 词条必须已是归一化形式（小写、单空格、无 -/_）: ${phrase}`);
        assert.equal(seen.has(phrase), false, `${name} 不得包含重复词条: ${phrase}`);
        seen.add(phrase);
      }
    }

    // 3) 全套共享限流正例（含全分隔符变体、中文词、throttl、retry-after、API Error 文本码、codexErrorInfo 与跨字段防误排）
    const rateLimitCases = [
      ["quota_exhausted 下划线", { code: "quota_exhausted", message: "temporary limit" }],
      ["quota-exhausted 连字符", { message: "upstream quota-exhausted, try again" }],
      ["quota exhausted 空格", { message: "Hourly quota exhausted" }],
      ["quota_exceeded 下划线", { code: "quota_exceeded", message: "wait" }],
      ["quota-exceeded 连字符", { message: "daily quota-exceeded" }],
      ["quota exceeded 空格", { message: "quota exceeded" }],
      ["usage_limit 下划线", { message: "workspace usage_limit hit" }],
      ["usage-limit 连字符", { message: "workspace usage-limit hit" }],
      ["usage limit 空格", { message: "usage limit reached" }],
      ["usageLimitExceeded 驼峰字符串", { codexErrorInfo: "usageLimitExceeded", message: "reached plan cap" }],
      ["codexErrorInfo 对象变体 usageLimitExceeded", { codexErrorInfo: { usageLimitExceeded: { resetsAt: 1700000000 } }, message: "cap" }],
      ["codexErrorInfo httpStatusCode 429", { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } }, message: "connection failed" }],
      ["rate_limit 下划线", { code: "rate_limit", message: "slow down" }],
      ["rate-limit 连字符", { message: "API rate-limit hit" }],
      ["rate limit 空格", { message: "Rate   limit hit" }],
      ["ratelimit 无分隔符", { code: "RateLimitError" }],
      ["resource_exhausted 下划线", { nativeMessage: "RESOURCE_EXHAUSTED" }],
      ["resource-exhausted 连字符", { message: "RESOURCE-EXHAUSTED: slow down" }],
      ["resource exhausted 空格", { message: "resource exhausted" }],
      ["retry-after 连字符", { message: "Please retry-after 30s" }],
      ["retry_after 下划线", { message: "backoff retry_after=15" }],
      ["retry after 空格", { message: "Please retry after 10 seconds" }],
      ["throttl 词根", { code: "ThrottlingException", message: "request throttled" }],
      ["too many requests", { message: "Too many requests" }],
      ["中文：限流", { message: "当前请求已触发限流" }],
      ["中文：频率限制", { message: "超出接口频率限制，请稍后" }],
      ["中文：请求过于频繁", { message: "请求过于频繁，请稍后再试" }],
      ["中文：额度已满", { message: "当前窗口额度已满" }],
      ["中文：额度用尽", { message: "临时额度用尽" }],
      ["API error: 429 混合大小写文本", { message: "aPi ErRoR: 429 temporarily overloaded" }],
      ["纯字符串 API error: 429", "API error: 429 overloaded"],
      ["内嵌 JSON 429", { message: '{"error":{"status":429,"message":"slow down"}}' }],
      ["跨字段 account_id + credits 防误排（对象）", { account_id: "1", code: "rate_limit_exceeded", hint: "see credits page" }],
      ["跨字段 account_id + 429 + credit faq 防误排（对象）", { account_id: "acct_1", statusCode: 429, message: "Too many requests; see credit faq" }],
      [
        "跨字段 account_id + 429 + credit faq 防误排（内嵌 JSON 字符串）",
        { message: JSON.stringify({ account_id: "acct_1", statusCode: 429, message: "Too many requests; see credit faq" }) },
      ],
      ["无关对象键 account_balance 不得误排真实 429", { account_balance: 42.5, statusCode: 429, message: "Too many requests" }],
    ];
    for (const [label, error] of rateLimitCases) {
      assert.equal(normalizeTurnOutcome({ id: "rl-contract", status: "failed", error }).kind, "rateLimit", `${label} 必须判为 rateLimit（与后端一致）`);
    }

    // 4) 全套共享账单/余额/鉴权排除负例（含全分隔符变体、明确账户余额/信用短语与 4xx 文本前缀）
    const billingAndAuthCases = [
      ["insufficient-quota 连字符", { statusCode: 429, message: "insufficient-quota for workspace" }],
      ["insufficient_quota 下划线", { statusCode: 429, message: "You exceeded your current quota: insufficient_quota" }],
      ["insufficient quota 空格", { statusCode: 429, message: "Insufficient quota for current plan" }],
      ["insufficientQuota 驼峰连写", { statusCode: 429, code: "insufficientQuota", message: "too many requests" }],
      ["insufficient-balance 连字符", { statusCode: 429, message: "insufficient-balance" }],
      ["insufficient_balance 下划线", { statusCode: 429, error: { code: "insufficient_balance", message: "rate limit" } }],
      ["insufficient balance 空格", { statusCode: 429, message: "Insufficient balance, please recharge" }],
      ["insufficientBalance 驼峰连写", { statusCode: 429, code: "insufficientBalance" }],
      ["insufficient-credits 连字符", { statusCode: 429, message: "insufficient-credits" }],
      ["insufficient_credits 下划线", { statusCode: 429, message: "request rejected: insufficient_credits" }],
      ["insufficient credits 空格", { statusCode: 429, message: "Insufficient credits" }],
      ["insufficientCredits 驼峰连写", { statusCode: 429, code: "insufficientCredits" }],
      ["credit balance is too low", { statusCode: 429, message: "Your credit balance is too low" }],
      ["credit_balance 下划线", { statusCode: 429, code: "credit_balance_low" }],
      ["billing-error 连字符", { statusCode: 429, code: "billing-error", message: "rate limit" }],
      ["billing_error 下划线", { statusCode: 429, code: "billing_error", message: "quota exceeded" }],
      ["billing error 空格", { statusCode: 429, message: "Billing error on subscription" }],
      ["billing-not-active 连字符", { statusCode: 429, code: "billing-not-active", message: "quota exceeded" }],
      ["billing_not_active 下划线", { statusCode: 429, code: "billing_not_active", message: "quota disabled" }],
      ["billing not active 空格", { statusCode: 429, message: "Billing not active" }],
      ["disk-quota 连字符", { statusCode: 429, message: "write failed: disk-quota exceeded" }],
      ["disk_quota 下划线", { statusCode: 429, message: "write failed: disk_quota exceeded" }],
      ["disk quota 空格", { statusCode: 429, message: "write failed: disk quota exceeded" }],
      ["Your account has zero balance", { statusCode: 429, message: "Your account has zero balance" }],
      ["Your account has insufficient balance", { statusCode: 429, message: "Your account has insufficient balance" }],
      ["Account credit depleted", { statusCode: 429, message: "Account credit depleted" }],
      ["Account balance is low", { statusCode: 429, message: "Account balance is low" }],
      ["Account out of credits", { statusCode: 429, message: "Account out of credits" }],
      ["Your account is out of credits", { statusCode: 429, message: "Your account is out of credits" }],
      ["中文账户余额不足叠加额度用尽", { statusCode: 429, message: "账户余额不足，额度用尽请充值" }],
      ["API error: 401 rate limit header invalid", { message: "API error: 401 rate limit header invalid" }],
      ["API Error: 403 rate limit policy blocked", { message: "API Error: 403 rate limit policy blocked" }],
      ["api Error: 400 too many requests parameter invalid", { message: "api Error: 400 too many requests parameter invalid" }],
      ["402 Payment Required + quota exceeded", { statusCode: 402, message: "quota exceeded" }],
      ["424 字符串状态码 + rate limit", { statusCode: "424", message: "rate limit exceeded" }],
      ["backendAuthRequired + rate limit", { backendAuthRequired: true, statusCode: 429, message: "rate limit" }],
      ["localFallback 429", { statusCode: 429, statusCodeSource: "localFallback", message: "internal error" }],
      ["内嵌 JSON 含 insufficient_quota 与 429", { message: JSON.stringify({ error: { status: 429, code: "insufficient_quota", message: "rate limit" } }) }],
    ];
    for (const [label, error] of billingAndAuthCases) {
      assert.equal(normalizeTurnOutcome({ id: "bl-contract", status: "failed", error }).kind, "failed", `${label} 必须判为 failed（与后端一致）`);
    }
  });
});

// ---------------------------------------------------------------------------
// 11. Round 1 审查全量架构修复正负向回归（ARCH-003 / ARCH-005 / ARCH-007）
// ---------------------------------------------------------------------------

test("[R1-P0] related.js：collectStyleSheetCssText 递归展开 @import / @layer / @media、防循环与跨源兜底", async () => {
  const noop = () => {};
  const adoptedSheets = [];
  const docBody = makeMiniEl("body");
  const conversationEl = makeMiniEl("div", "conversation");
  conversationEl.querySelectorAll = () => [];
  conversationEl.cloneNode = () => {
    const copy = makeMiniEl("div", "conversation");
    copy.querySelectorAll = () => [];
    copy.addEventListener = noop;
    copy.removeEventListener = noop;
    return copy;
  };
  const workspaceEl = makeMiniEl("div", "workspace related-session-view");
  workspaceEl.querySelector = sel => (sel === ".conversation" ? conversationEl : null);
  workspaceEl.cloneNode = () => {
    const copy = makeMiniEl("div", "workspace related-session-view");
    copy.removeAttribute = noop;
    return copy;
  };
  const sharedChildSheet = {
    cssRules: [{ cssText: ".ui-button { color: var(--text); }" }],
  };
  const layoutChildSheet = {
    cssRules: [
      { cssText: "@keyframes related-session-exit { from { opacity: 1; } to { opacity: 0; } }" },
      { cssText: ".workspace.related-session-exiting > .conversation { animation: related-session-exit 165ms forwards; }" },
    ],
  };
  const crossOriginSheet = {
    get cssRules() {
      throw new DOMException("SecurityError", "SecurityError");
    },
  };
  const cycleSheet = { cssRules: [] };
  const rootSheet = {
    cssRules: [
      { cssText: "@layer reset, tokens, base, components, layout, features, overrides;" },
      {
        type: 3,
        href: "./styles/shared-ui.css",
        layerName: "components",
        styleSheet: sharedChildSheet,
        cssText: '@import "./styles/shared-ui.css" layer(components);',
      },
      {
        type: 3,
        href: "./styles/layout.css",
        layerName: null,
        media: { mediaText: "screen" },
        styleSheet: layoutChildSheet,
        cssText: '@import "./styles/layout.css" screen;',
      },
      {
        type: 3,
        href: "https://cdn.example.com/x.css",
        layerName: null,
        styleSheet: crossOriginSheet,
        cssText: '@import "https://cdn.example.com/x.css";',
      },
      { type: 3, href: "./cycle.css", layerName: "", styleSheet: cycleSheet, cssText: '@import "./cycle.css" layer;' },
    ],
  };
  cycleSheet.cssRules.push({ type: 3, href: "./style.css", layerName: null, styleSheet: rootSheet }, { cssText: ".anon-rule { display: block; }" });

  class MockCSSStyleSheet {
    replaceSync(text) {
      this.replacedText = text;
    }
  }
  class MockShadowRoot {}
  MockShadowRoot.prototype.adoptedStyleSheets = [];

  const mockDocument = {
    hidden: false,
    documentElement: { dataset: { theme: "dark" } },
    body: docBody,
    querySelector: sel => {
      if (sel === ".workspace") return workspaceEl;
      if (sel === 'link[rel="stylesheet"][href$="/style.css"]') return { sheet: rootSheet };
      return null;
    },
  };

  await withHarnessMocks(
    mockModules(
      [
        "platform",
        "dialog",
        "motion",
        "mobileScreen",
        "notice",
        "popup",
        "coreActions",
        "coreState",
        "stores",
        "util",
        "modelChoice",
        "optionsState",
        "sendState",
        "liveStore",
        "selectionState",
        "userContent",
        "sidePanel",
        "threadCache",
        "threadDisplay",
      ],
      {
        button: { createButton: () => makeMiniEl("button") },
        dom: {
          $: sel => mockDocument.querySelector(sel),
          element: (tag, cls, text) => {
            const el = makeMiniEl(tag, cls, text);
            el.attachShadow = () => {
              const shadow = {
                set adoptedStyleSheets(sheets) {
                  adoptedSheets.push(...sheets);
                },
                append: noop,
              };
              return shadow;
            };
            return el;
          },
        },
        icons: { icon: () => makeMiniEl("span") },
        paneRegistry: {
          readMainSessionState: () => ({ selectedId: "t1", thread: null, creating: false, selectionVersion: 1 }),
        },
        api: { receiptResultState: () => "ok" },
        capabilities: { normalizeRelatedView: () => null, sideThreadsEnabled: () => false },
        relatedState: {
          conversationHistoryPosition: () => 0,
          relatedHistoryKey: "k",
          relatedNavigationOwner: "o",
          relatedOperationStorageKey: "op",
          sideCreationHistoryKey: "sk",
        },
        shellState: { syncRelatedSidebarLayout: noop },
        sidebarActions: { filterSideThreadSidebar: () => false },
        listState: { applySidebarThreadOwnership: () => false },
      },
    ),
    async loader => {
      const relatedMod = await loader.importModule("features/session/related.js");
      const collected = relatedMod.collectStyleSheetCssText(rootSheet);
      assert.match(collected, /@layer reset, tokens, base, components, layout, features, overrides;/);
      assert.match(collected, /@layer components \{\n\.ui-button \{ color: var\(--text\); \}\n\}/);
      assert.match(collected, /@media screen \{\n@keyframes related-session-exit/);
      assert.match(collected, /@layer \{\n\.anon-rule \{ display: block; \}\n\}/);
      assert.doesNotMatch(collected, /@import\b/, "递归展开后不得残留任何会被 replaceSync 丢弃的 @import");

      const transition = relatedMod.prepareRelatedSessionExit();
      assert.ok(transition, "存在有效展开规则时必须成功创建退场过渡快照");
      assert.equal(adoptedSheets.length, 1);
      assert.match(adoptedSheets[0].replacedText, /@keyframes related-session-exit/);
      assert.doesNotMatch(adoptedSheets[0].replacedText, /@import\b/);
      clearTimeout(transition.timer);
    },
    {
      globals: {
        document: mockDocument,
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ transform: "none", opacity: "1" }),
        CSSStyleSheet: MockCSSStyleSheet,
        ShadowRoot: MockShadowRoot,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        HTMLSelectElement: class {},
      },
    },
  );
});

test("[R1-P1] ARCH-007：#notice 安全区回退与代理管理器 Tailwind v4 @layer components 对齐", async () => {
  const css = loadHarnessCss();
  const desktopTop = css.getDeclarationValue("#notice", "top", { media: null });
  const mobileTop = css.getDeclarationValue("#notice", "top", { media: "(max-width: 760px)" });
  assert.equal(desktopTop, "max(24px,calc(12px + var(--safe-area-top, 0px)))");
  assert.equal(mobileTop, "max(16px,calc(10px + var(--safe-area-top, 0px)))");

  const repoRoot = resolve(import.meta.dirname, "..");
  const viteConfigSrc = await readFile(resolve(repoRoot, "apps/elves-management/vite.config.ts"), "utf8");
  assert.match(viteConfigSrc, /@layer theme, base, components, utilities;\\n@layer components \{/);

  const mgmtStylesSrc = await readFile(resolve(repoRoot, "apps/elves-management/src/styles.css"), "utf8");
  const mgmtStylesParsed = parseCss(mgmtStylesSrc, { source: "apps/elves-management/src/styles.css" });
  const firstLayer = mgmtStylesParsed.getAtRules("layer")[0];
  assert.equal(firstLayer?.prelude, "theme, base, components, utilities");

  const bridgeSrc = await readFile(resolve(repoRoot, "apps/elves-management/src/components/harness/harness-bridge.css"), "utf8");
  assert.doesNotMatch(bridgeSrc, /assets\/harness\/style\.css/, "harness-bridge.css 须清理指向旧 style.css 的过期注释");
  assert.match(bridgeSrc, /assets\/harness\/styles\/shared-ui\.css/);
  assert.match(bridgeSrc, /@layer components\s*\{/);
  assert.match(bridgeSrc, /--safe-area-top:\s*0px/);
});

test("[R1-P1] ARCH-003：action-guards 残缺快照收紧、editingQueued/pendingRequests 补齐与 resolveComposerBlockedState 单源一致", () => {
  // 1) 残缺空快照不再偏乐观
  const emptySnap = normalizeActionGuardSnapshot({});
  assert.equal(emptySnap.hasThread, false);
  assert.equal(emptySnap.isLastUserMessageEditable, false);
  assert.equal(emptySnap.hasForkTarget, false);
  assert.equal(canSendMessage({}).code, ACTION_GUARD_CODES.THREAD_NOT_LOADED);
  assert.equal(canEditLastMessage({ hasThread: true }).code, ACTION_GUARD_CODES.NOT_EDITABLE);
  assert.equal(canForkOrRewind({ hasThread: true }).code, ACTION_GUARD_CODES.FORK_TARGET_MISSING);

  // 2) checkSendMessage 补齐 editingQueued 与 claudeModelsReady 拦截
  assert.equal(canSendMessage({ hasThread: true, hasDraft: true, editingQueued: true }).code, ACTION_GUARD_CODES.EDITING);
  assert.equal(canSendMessage({ hasThread: true, hasDraft: true, backend: "claude", claudeModelsReady: false }).code, ACTION_GUARD_CODES.CLAUDE_MODELS_LOADING);

  // 3) checkForkOrRewind 补齐 hasPendingRequests 与 editingMessage/editingQueued 拦截
  assert.equal(canForkOrRewind({ hasThread: true, hasForkTarget: true, hasPendingRequests: true }).code, ACTION_GUARD_CODES.PENDING_REQUESTS);
  assert.equal(canForkOrRewind({ hasThread: true, hasForkTarget: true, editingMessage: true }).code, ACTION_GUARD_CODES.EDITING);
  assert.equal(canForkOrRewind({ hasThread: true, hasForkTarget: true, editingQueued: true }).code, ACTION_GUARD_CODES.EDITING);

  // 4) resolveInstanceEnabledFlag 与 buildComposerGuardSnapshot 三态一致
  assert.equal(
    resolveInstanceEnabledFlag("", () => false),
    true,
  );
  assert.equal(
    resolveInstanceEnabledFlag("codex:local", () => undefined),
    true,
  );
  assert.equal(
    resolveInstanceEnabledFlag("codex:local", () => true),
    true,
  );
  assert.equal(
    resolveInstanceEnabledFlag("codex:local", () => false),
    false,
  );
  const built = buildComposerGuardSnapshot({ thread: { id: "t-1", quotaLimited: true }, hasDraft: true });
  assert.equal(built.hasThread, true);
  assert.equal(built.quotaLimited, true);

  // 5) resolveComposerBlockedState 与 canSendMessage 同源
  const claudeBlocked = resolveComposerBlockedState({
    hasThread: true,
    hasDraft: true,
    backend: "claude",
    claudeModelsReady: false,
  });
  assert.equal(claudeBlocked.blockedBy, "claude-models");
  assert.equal(claudeBlocked.disabled, true);

  const quotaBlocked = resolveComposerBlockedState({
    hasThread: true,
    hasDraft: true,
    quotaLimited: true,
  });
  assert.equal(quotaBlocked.blockedBy, "quota-limited");
  assert.equal(quotaBlocked.disabled, true);

  const queuedEditReady = resolveComposerBlockedState(
    { hasThread: true, hasDraft: true, editingQueued: true, compacting: true },
    { allowQueuedEditSubmit: true },
  );
  assert.equal(queuedEditReady.blockedBy, "ready");
  assert.equal(queuedEditReady.disabled, false);

  const queuedEditOffline = resolveComposerBlockedState(
    { hasThread: true, hasDraft: true, editingQueued: true, connected: false },
    { allowQueuedEditSubmit: true },
  );
  assert.equal(queuedEditOffline.blockedBy, "offline");
  assert.equal(queuedEditOffline.disabled, true);
});

test("[R1-P1] session-send-controller：真实 quotaLimited 拦截即时发送且放行定时发送，队列编辑态禁止跳过断线/只读门禁", async () => {
  const notices = [];
  let isConnected = true;
  let readOnlyFlag = false;
  let queuedEditSubmits = 0;
  let activeQueuedEdit = null;
  let selectedScheduledAt = null;
  const submitted = [];
  const thread = {
    id: "t-quota-1",
    backend: "antigravity",
    quotaLimited: true,
    status: { type: "idle" },
    capabilities: { queue: true, supportsSteering: false, goalComposer: true },
  };
  const promptEl = makeMiniEl("div", "prompt-editor");
  promptEl.value = "发送测试";
  promptEl.setRangeText = () => {};

  await withHarnessMocks(
    mockModules([...COMPOSER_COMMON_PLAIN, ...SEND_AUX_EXTRA_PLAIN, "messageEdit", "deletionState"], {
      ...createComposerControllerBaseOverrides({ promptEl, notices, includeAux: false }),
      coreActions: {
        applyQueuedSendResult: () => false,
        mutate: async (action, payload) => {
          submitted.push({ action, payload });
          return { ok: true, threadId: payload.threadId };
        },
      },
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: thread.id, thread, creating: false, selectionToken: "tok" }),
      },
      util: { randomId: () => "rid-q" },
      notice: { notice: (msg, err) => notices.push({ msg, err }) },
      api: { api: async () => ({ ok: true }) },
      receiptContext: {
        receiptNotice: (_owner, msg, err) => notices.push({ msg, err: Boolean(err) }),
        receiptOwnerKey: p => JSON.stringify(p),
      },
      queuedEdit: {
        submitQueuedMessageEdit: async () => {
          queuedEditSubmits += 1;
          return true;
        },
      },
      sentDisplay: { rememberSendDisplay: () => null },
      queueState: {
        get editingQueuedMessage() {
          return activeQueuedEdit;
        },
        getPaneEditingQueuedMessage: () => activeQueuedEdit,
      },
      capabilities: {
        backendConnected: () => isConnected,
        claudeNativeQueue: () => true,
        privateInputScope: () => "scope-q",
        threadReadOnly: () => readOnlyFlag,
      },
      instances: { conversationInstanceId: () => "antigravity:local" },
      sharedState: { sharedSettingsState: { settings: { sessionSendMode: "queue" } } },
      drafts: {
        inputDraftEmpty: () => false,
        persistInputDraft: asyncNoop,
        persistQueuedEditDraft: asyncNoop,
        recoveryGeneration: 0,
        storedDraft: () => null,
      },
      newChatSettings: {
        loadCodexCreationDefaults: async () => ({}),
        newAntigravityPermissionMode: () => "default",
        newClaudePermissionMode: () => "configured",
        newCodexPermissionMode: () => "default",
        rememberedNewChatSettings: () => null,
      },
      optionsState: { modelsLoadedAt: 1 },
      scheduledMessage: {
        submitScheduledMessage: async payload => {
          submitted.push({ action: "createScheduledMessage", payload });
          return { ok: true };
        },
      },
      scheduledState: { scheduledTimeLabel: () => "今天 17:06" },
    }),
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      stateMod.setConnected(true);
      stateMod.setSession({
        device: { id: "dev-q" },
        readOnly: false,
        capabilities: { scheduledMessages: true, sessionSendMode: true, queueSendRecovery: true },
      });
      const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
      const state = createComposerSharedState({
        getScheduledAt: () => selectedScheduledAt,
        setScheduledAt: v => {
          selectedScheduledAt = v;
        },
        extra: { sendingPayload: null, sendingSubmission: null },
      });
      let activeThreadRunning = false;
      const ctrl = createSessionSendController(
        createSendControllerOpts({
          pane: {
            primaryMain: true,
            bindingEpoch: 1,
            state: { thread, turns: new Map(), bindingToken: "tok", goalVersion: 0 },
            isActiveThread: () => activeThreadRunning,
            reloadThread: asyncNoop,
            scheduleMessages: noop,
          },
          capabilities: { queuedEdit: true, allowEdit: true, allowCreating: false },
          threadId: thread.id,
          ownerScope: "scope-q",
          prompt: promptEl,
          state,
          attachments: createComposerAttachmentsStub(),
          activeThread: () => thread,
          overrides: {
            isReadOnly: () => readOnlyFlag,
            effectiveModelId: () => "m1",
            loadScheduledMessages: noop,
          },
        }),
      );

      // 1) quotaLimited=true 下普通即时发送必须被拦截并提示额度受限，不发请求
      await ctrl.sendMessage();
      assert.equal(submitted.length, 0);
      assert.match(notices.at(-1)?.msg || "", /额度受限/);

      // 2) quotaLimited=true + 合法未来定时时间：放行提交定时消息
      notices.length = 0;
      selectedScheduledAt = Date.now() + 20 * 60_000;
      await ctrl.sendMessage();
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0].action, "createScheduledMessage");

      // 3) 队列编辑态断线/只读不得无条件短路调用 submitQueuedMessageEdit
      selectedScheduledAt = null;
      activeQueuedEdit = { state: "editing", threadId: thread.id, editId: "qe-1" };
      isConnected = false;
      stateMod.setConnected(false);
      await ctrl.sendMessage();
      assert.equal(queuedEditSubmits, 0, "断线时队列编辑不得绕过门禁提交");

      isConnected = true;
      stateMod.setConnected(true);
      readOnlyFlag = true;
      await ctrl.sendMessage();
      assert.equal(queuedEditSubmits, 0, "只读时队列编辑不得绕过门禁提交");

      readOnlyFlag = false;
      await ctrl.sendMessage();
      assert.equal(queuedEditSubmits, 1, "在线可写时队列编辑应正常放行提交");

      // 4) ARCH-003 排队入队终审路径真实接入 canQueueMessage：
      //    运行中显式 sendMode="queue" 且 capabilities.queue=false 时必须拦截；capabilities.queue=true 时放行并携带 sendMode="queue"。
      activeQueuedEdit = null;
      notices.length = 0;
      submitted.length = 0;
      thread.quotaLimited = false;
      thread.capabilities = { queue: false, supportsSteering: true };
      activeThreadRunning = true;
      await ctrl.sendMessage();
      assert.equal(submitted.length, 0, "运行中显式入队但会话不支持队列时必须被 canQueueMessage 拦截");
      assert.match(notices.at(-1)?.msg || "", /暂不支持消息排队/);

      thread.capabilities = { queue: true, supportsSteering: true };
      await ctrl.sendMessage();
      assert.equal(submitted.length, 1, "运行中会话支持队列时 canQueueMessage 放行并派发入队消息");
      assert.equal(submitted[0].action, "send");
      assert.equal(submitted[0].payload?.sendMode, "queue");
      ctrl.dispose();
    },
    { globals: { document: { hidden: false } } },
  );
});

test("[R1-P1] core/state.js：零顶层 DOM 监听副作用、setSession 清空旧版本与 main-navigation 真实同步 activeRoute", async () => {
  const docListeners = new Map();
  const mockDoc = {
    hidden: false,
    documentElement: { dataset: {} },
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  await withHarnessMocks(
    mockModules(["motion", "popup", "diagnostics", "platform", "approvalDeck"], {
      dom: createInteractiveDomOverride((text, _label, action, cls) => Object.assign(makeMiniEl("button", cls, text), { onclick: action })),
      icons: { icon: name => makeMiniEl("span", `icon-${name}`) },
      lazyPage: { loadDeferredModule: async () => ({ mountDesktopUpdateControl: () => noop }) },
    }),
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      assert.equal(docListeners.size, 0, "core/state.js 模块导入时严禁挂接顶层 document 事件监听");

      stateMod.setSession({
        transport: "desktop",
        device: { id: "dev-v1" },
        serverVersion: "1.2.3",
        appVersion: "1.2.3-web",
        capabilities: { desktopRemoteAccess: true },
      });
      assert.equal(stateMod.getCoreState().serverVersion, "1.2.3");
      assert.equal(stateMod.getCoreState().appVersion, "1.2.3-web");

      // 清空会话必须清除旧版本号
      stateMod.setSession(null);
      assert.equal(stateMod.getCoreState().deviceId, "");
      assert.equal(stateMod.getCoreState().serverVersion, "");
      assert.equal(stateMod.getCoreState().appVersion, "");

      // 切到未携带版本的新会话同样清除旧版本号
      stateMod.setSession({ device: { id: "dev-v2" }, serverVersion: "2.0.0", appVersion: "2.0.0-web" });
      stateMod.setSession({ transport: "desktop", device: { id: "dev-v3" }, capabilities: { desktopRemoteAccess: true } });
      assert.equal(stateMod.getCoreState().deviceId, "dev-v3");
      assert.equal(stateMod.getCoreState().serverVersion, "");
      assert.equal(stateMod.getCoreState().appVersion, "");

      // 显式 setPageVisible 与 setActiveRoute 真实同步
      assert.equal(stateMod.getCoreState().pageVisible, true);
      assert.equal(stateMod.setPageVisible(false, "visibilitychange"), false);
      assert.equal(stateMod.getCoreState().pageVisible, false);
      assert.equal(stateMod.setPageVisible(true, "visibilitychange"), true);
      assert.equal(stateMod.getCoreState().pageVisible, true);

      // 真实挂载 features/main-navigation.js 并切页，验证 activeRoute 随视图切换实时同步
      const navMod = await loader.importModule("features/main-navigation.js");
      const sidebar = makeMiniEl("aside");
      const workspace = makeMiniEl("div", "workspace");
      workspace.querySelector = sel => (sel === "#session-sidebar" ? sidebar : null);
      workspace.before = noop;
      const mounted = navMod.mountMainNavigation({
        workspace,
        openSettings: () => noop,
        openScheduledTasks: () => noop,
        openRemoteAccess: () => noop,
        logout: noop,
        onConversationVisibility: noop,
      });
      assert.equal(stateMod.getCoreState().activeRoute, "conversation");
      assert.equal(mounted.choose("scheduled"), true);
      assert.equal(stateMod.getCoreState().activeRoute, "scheduled");
      assert.equal(mounted.choose("remoteAccess"), true);
      assert.equal(stateMod.getCoreState().activeRoute, "remoteAccess");
      assert.equal(mounted.choose("settings"), true);
      assert.equal(stateMod.getCoreState().activeRoute, "settings");
      assert.equal(mounted.choose("conversation"), true);
      assert.equal(stateMod.getCoreState().activeRoute, "conversation");
      navMod.disposeMainNavigation();
    },
    {
      globals: {
        document: mockDoc,
        window: { addEventListener: noop, removeEventListener: noop },
        __ELVES_CLIENT__: { open: noop },
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
      },
    },
  );
});

test("[R1-P2] core/store.js：多订阅者异常隔离保留剩余派发与 AggregateError，batch 抛错通知异常不静默吞错", () => {
  // 1) L1 抛错不得阻塞 L2 收到 rev 1 和队列里的 rev 2
  const store = createStore({ n: 0 });
  const l2Events = [];
  store.subscribe(next => {
    if (next.n === 1) {
      store.setState({ n: 2 });
      throw new Error("l1-boom");
    }
  });
  store.subscribe(next => {
    l2Events.push(next.n);
  });
  assert.throws(() => store.setState({ n: 1 }), /l1-boom/);
  assert.deepEqual(l2Events, [1, 2], "L1 抛错后 L2 仍须完整收到本轮 rev 1 与已入队的 rev 2");

  // 2) 多订阅者同轮抛错统一抛出 AggregateError
  const multiErrStore = createStore({ v: 0 });
  const l3Calls = [];
  multiErrStore.subscribe(() => {
    throw new Error("err-a");
  });
  multiErrStore.subscribe(() => {
    throw new Error("err-b");
  });
  multiErrStore.subscribe(next => l3Calls.push(next.v));
  assert.throws(
    () => multiErrStore.setState({ v: 1 }),
    err => err instanceof AggregateError && err.errors.length === 2,
  );
  assert.deepEqual(l3Calls, [1], "前两个订阅者均抛错时第三个订阅者仍须正常执行");

  // 3) batch 业务抛错 + 订阅者抛错：保留原始业务异常且通过 onNotificationError 上报通知异常，不静默吞错
  const reported = [];
  const batchStore = createStore({ step: 0 }, { onNotificationError: (notifyErr, origErr) => reported.push({ notifyErr, origErr }) });
  const healthyEvents = [];
  batchStore.subscribe(() => {
    throw new Error("notify-boom");
  });
  batchStore.subscribe(next => healthyEvents.push(next.step));
  assert.throws(() => {
    batchStore.batch(() => {
      batchStore.setState({ step: 1 });
      throw new Error("batch-body-boom");
    });
  }, /batch-body-boom/);
  assert.deepEqual(healthyEvents, [1], "batch 抛错后的健康订阅者仍应收到已提交状态");
  assert.equal(reported.length, 1, "batch 抛错后的订阅者异常绝不得静默吞掉");
  assert.match(reported[0].notifyErr.message, /notify-boom/);
  assert.match(reported[0].origErr.message, /batch-body-boom/);
});

test("[R1-P1] ARCH-003：fork.js::forkAvailable 真实经由 core/action-guards.js::canForkOrRewind 裁决", async () => {
  let connected = true;
  let readOnly = false;
  let currentThread = { id: "t-agy", backend: "antigravity", status: { type: "idle" }, requests: [] };
  await withHarnessMocks(
    mockModules(["dom", "coreActions", "pendingState", "receiptContext", "promptEditor"], {
      paneRegistry: {
        readMainSessionState: () => ({ selectedId: currentThread.id, thread: currentThread, turns: new Map() }),
      },
      capabilities: {
        privateInputScope: () => "scope-1",
        threadForkAllowed: () => true,
      },
    }),
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      stateMod.setConnected(true);
      stateMod.setSession({ device: { id: "d1" }, readOnly: false });
      const { forkAvailable } = await loader.importModule("features/conversation/fork.js");

      // 空闲且联网可读写：允许分支
      assert.equal(forkAvailable("t-agy"), true);

      // Antigravity 存在待处理审批请求：被 canForkOrRewind 拦截
      currentThread = { id: "t-agy", backend: "antigravity", status: { type: "idle" }, requests: [{ id: "req-1" }] };
      assert.equal(forkAvailable("t-agy"), false, "Antigravity 存在待处理审批时必须禁用分支");

      // Antigravity 运行中：拦截
      currentThread = { id: "t-agy", backend: "antigravity", status: { type: "running" }, requests: [] };
      assert.equal(forkAvailable("t-agy"), false, "Antigravity 运行中必须禁用分支");

      // Codex 运行中允许从历史终态回复分支（不因 running 拦截），但离线/只读仍由 canForkOrRewind 拦截
      currentThread = { id: "t-codex", backend: "codex", status: { type: "running" }, requests: [] };
      assert.equal(forkAvailable("t-codex"), true, "Codex 运行中允许分支（由消息终态控制）");
      stateMod.setConnected(false);
      assert.equal(forkAvailable("t-codex"), false, "离线时必须由 canForkOrRewind 拦截分支");
      stateMod.setConnected(true);
      stateMod.setSession({ device: { id: "d1" }, readOnly: true });
      assert.equal(forkAvailable("t-codex"), false, "只读会话必须由 canForkOrRewind 拦截分支");
    },
    { globals: { document: { hidden: false } } },
  );
});

test("[ARCH-R26] 前端统一小工具单源语义契约（format / ui/dom / ui/motion / session-status / core / windowed-transcript）", async () => {
  const [formatMod, motionMod, statusMod, guardsMod, capsMod, transcriptMod] = await Promise.all([
    import("../assets/harness/format.js"),
    import("../assets/harness/ui/motion.js"),
    import("../assets/harness/session-status.js"),
    import("../assets/harness/core/action-guards.js"),
    import("../assets/harness/core/object-capabilities.js"),
    import("../assets/harness/features/conversation/windowed-transcript.js"),
  ]);

  // R26-Q4: isPlainObject 统一采纳 core/store.js 严格原型语义，拒绝 Date/Map/Set/Array
  assert.equal(formatMod.isPlainObject({}), true);
  assert.equal(formatMod.isPlainObject(Object.create(null)), true);
  for (const rejected of [null, undefined, 42, "str", [], new Date(), new Map(), new Set()]) {
    assert.equal(formatMod.isPlainObject(rejected), false);
  }
  assert.equal(formatMod.pad2(5), "05");
  assert.equal(formatMod.pad2(12), "12");
  assert.equal(formatMod.nonempty("  ok  "), true);
  assert.equal(formatMod.nonempty("   "), false);
  assert.equal(formatMod.finiteTime(123), true);
  assert.equal(formatMod.finiteTime(-1), false);
  assert.equal(formatMod.finiteTime(Number.NaN), false);
  assert.equal(formatMod.duration(0), "0s");
  assert.equal(formatMod.duration(65_000), "1m5s");

  // ui/dom.js 纯辅助单源
  assert.equal(mergeClassList("a b", ["b c", "a", "d"]), "a b c d");
  assert.equal(normalizeSize("lg"), "lg");
  assert.equal(normalizeSize("xl"), "md");
  assert.equal(normalizeSize("lg", ["md", "sm"]), "md");
  const attrs = {};
  setAttr({ setAttribute: (k, v) => (attrs[k] = v) }, "role", "switch");
  assert.equal(attrs.role, "switch");
  setAttr(null, "role", "ignored");

  // ui/motion.js / session-status.js / core / windowed-transcript 单源
  assert.equal(Number.isFinite(motionMod.nowMs()), true);
  assert.equal(statusMod.statusTypeOf("running"), "running");
  assert.equal(statusMod.statusTypeOf({ type: "inProgress" }), "inProgress");
  assert.equal(statusMod.isActiveStatusType("active"), true);
  assert.equal(statusMod.isActiveStatusType("idle"), false);
  assert.equal(guardsMod.normalizeBackend("antigravity"), "antigravity");
  assert.equal(guardsMod.normalizeBackend("claude"), "claude");
  assert.equal(guardsMod.normalizeBackend("unknown"), "codex");
  assert.equal(capsMod.utf8ByteLength("你好a"), 7);
  assert.equal(capsMod.utf8ByteLength(null), 0);
  assert.equal(transcriptMod.textFromParts([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "a\nb");
});

test("[ARCH-R45] format.js 唯一实现直接单测（isValidNonNegativeNumber / nativePngIconData / countChar / encodeBase64Bytes）", async () => {
  const { isValidNonNegativeNumber, nativePngIconData, countChar, encodeBase64Bytes } = await import("../assets/harness/format.js");

  // 1. isValidNonNegativeNumber：0、正整数、小数与 MAX_SAFE_INTEGER 为合法；负数、非有限数、超安全整数与非数字类型均拒绝
  for (const valid of [0, -0, 1, 0.5, 123456.789, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isValidNonNegativeNumber(valid), true, `expected valid: ${String(valid)}`);
  }
  for (const invalid of [
    -0.0001,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "0",
    "1",
    true,
    false,
    null,
    undefined,
    {},
    [],
  ]) {
    assert.equal(isValidNonNegativeNumber(invalid), false, `expected invalid: ${String(invalid)}`);
  }

  // 2. nativePngIconData：合法 PNG base64 data URL 返回原值；长度超过 200000、非 PNG MIME、非法字符或非字符串返回 null
  const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB=";
  assert.equal(nativePngIconData(validPng), validPng);
  const boundaryPng = `data:image/png;base64,${"A".repeat(200000 - "data:image/png;base64,".length)}`;
  assert.equal(boundaryPng.length, 200000);
  assert.equal(nativePngIconData(boundaryPng), boundaryPng);
  assert.equal(nativePngIconData(`${boundaryPng}A`), null);
  for (const invalid of [
    "",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/jpeg;base64,AAAA",
    "data:image/png;base64,invalid!char",
    "data:image/png;base64,AAA===",
    "javascript:alert(1)",
    null,
    undefined,
    123,
  ]) {
    assert.equal(nativePngIconData(invalid), null);
  }

  // 3. countChar：空串、单字符命中、多处命中与未命中
  assert.equal(countChar("", ")"), 0);
  assert.equal(countChar("src/(a)/(b))", ")"), 3);
  assert.equal(countChar("src/(a)/(b))", "("), 2);
  assert.equal(countChar("hello", "z"), 0);

  // 4. encodeBase64Bytes：空字节、常规 ASCII/二进制以及跨 32768 字节分块的大数组编码
  assert.equal(encodeBase64Bytes(new Uint8Array(0)), "");
  assert.equal(encodeBase64Bytes(new TextEncoder().encode("Elves-R45")), Buffer.from("Elves-R45").toString("base64"));
  const multiChunk = new Uint8Array(0x8000 * 2 + 17);
  for (let i = 0; i < multiChunk.length; i++) multiChunk[i] = i & 0xff;
  assert.equal(encodeBase64Bytes(multiChunk), Buffer.from(multiChunk).toString("base64"));
});

test("[ARCH-R45] format.js / session-model.js / channels.js 唯一实现直接单测（parseDateTimeLocalInputMs / resolveTomorrowLocalTimeMs / isVersionedQueueSnapshot / measurementsExcludingOrigin）", async () => {
  const [formatMod, sessionModelMod, channelsMod] = await Promise.all([
    import("../assets/harness/format.js"),
    import("../assets/harness/features/conversation/session-model.js"),
    import("../assets/harness/channels.js"),
  ]);
  const { formatDateTimeLocalInput, parseDateTimeLocalInputMs, resolveTomorrowLocalTimeMs } = formatMod;
  const { isVersionedQueueSnapshot } = sessionModelMod;
  const { measurementsExcludingOrigin } = channelsMod;

  // 1. parseDateTimeLocalInputMs：合法 datetime-local / ISO 字符串返回毫秒时间戳，空串或非法值返回 0，并与 formatDateTimeLocalInput 成对往返
  const expectedLocalMs = new Date(2026, 11, 15, 9, 30, 0, 0).getTime();
  assert.equal(parseDateTimeLocalInputMs("2026-12-15T09:30"), expectedLocalMs);
  assert.equal(parseDateTimeLocalInputMs(formatDateTimeLocalInput(expectedLocalMs)), expectedLocalMs);
  assert.equal(parseDateTimeLocalInputMs("2026-12-15T09:30:00Z"), Date.UTC(2026, 11, 15, 9, 30, 0, 0));
  for (const invalid of ["", "not-a-date", "2026-99-99T99:99", null, undefined]) {
    assert.equal(parseDateTimeLocalInputMs(invalid), 0, `expected 0 for ${String(invalid)}`);
  }

  // 2. resolveTomorrowLocalTimeMs：默认次日 09:00:00.000，支持自定义时/分且秒与毫秒清零
  const beforeDefault = new Date();
  const tomorrowDefaultMs = resolveTomorrowLocalTimeMs();
  const afterDefault = new Date();
  const expectedCandidates = [beforeDefault, afterDefault].map(base => {
    const next = new Date(base.getTime());
    next.setDate(next.getDate() + 1);
    next.setHours(9, 0, 0, 0);
    return next.getTime();
  });
  assert.equal(expectedCandidates.includes(tomorrowDefaultMs), true, "默认应返回次日本地 09:00:00.000");
  const defaultDate = new Date(tomorrowDefaultMs);
  assert.equal(defaultDate.getHours(), 9);
  assert.equal(defaultDate.getMinutes(), 0);
  assert.equal(defaultDate.getSeconds(), 0);
  assert.equal(defaultDate.getMilliseconds(), 0);

  const customDate = new Date(resolveTomorrowLocalTimeMs(18, 45));
  assert.equal(customDate.getHours(), 18);
  assert.equal(customDate.getMinutes(), 45);
  assert.equal(customDate.getSeconds(), 0);
  assert.equal(customDate.getMilliseconds(), 0);

  // 3. isVersionedQueueSnapshot：非空字符串 queueEpoch + 非负安全整数 queueRevision 为 true，其余一律为 false
  assert.equal(isVersionedQueueSnapshot({ queueEpoch: "ep-1", queueRevision: 0 }), true);
  assert.equal(isVersionedQueueSnapshot({ queueEpoch: "ep-2", queueRevision: 42 }), true);
  for (const invalid of [
    null,
    undefined,
    {},
    { queueEpoch: "", queueRevision: 0 },
    { queueEpoch: 123, queueRevision: 1 },
    { queueEpoch: "ep-1", queueRevision: -1 },
    { queueEpoch: "ep-1", queueRevision: 1.5 },
    { queueEpoch: "ep-1", queueRevision: "1" },
    { queueEpoch: "ep-1", queueRevision: Number.NaN },
    { queueEpoch: "ep-1", queueRevision: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.equal(isVersionedQueueSnapshot(invalid), false, `expected unversioned: ${JSON.stringify(invalid)}`);
  }

  // 4. measurementsExcludingOrigin：标脏已有源、追加缺失源、不修改原数组、空源原样返回且累积不可枚举 excludedOrigins
  const base = [
    { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 12 },
    { origin: "https://alt.example.test", status: "ready", milliseconds: 5 },
  ];
  assert.equal(measurementsExcludingOrigin("", base), base);
  assert.deepEqual(measurementsExcludingOrigin("", null), []);

  const excludedExisting = measurementsExcludingOrigin("https://alt.example.test", base);
  assert.deepEqual(excludedExisting, [
    { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 12 },
    { origin: "https://alt.example.test", status: "unavailable", milliseconds: 5 },
  ]);
  assert.equal(base[1].status, "ready", "不得原地篡改入参 base");
  assert.deepEqual(excludedExisting.excludedOrigins, ["https://alt.example.test"]);
  assert.equal(Object.keys(excludedExisting).includes("excludedOrigins"), false, "excludedOrigins 必须不可枚举");

  const excludedMissing = measurementsExcludingOrigin("https://missing.example.test", excludedExisting);
  assert.deepEqual(excludedMissing, [
    { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 12 },
    { origin: "https://alt.example.test", status: "unavailable", milliseconds: 5 },
    { origin: "https://missing.example.test", status: "unavailable" },
  ]);
  assert.deepEqual(excludedMissing.excludedOrigins, ["https://alt.example.test", "https://missing.example.test"]);
});

test("[ARCH-R45] queue/state.js / recovery-store.js / changes-store.js 唯一实现直接单测（refreshQueuePaneComposer / clearPendingWriteIfCurrent / clearChangesProjects）", async () => {
  // 1. refreshQueuePaneComposer：主面板（null / primaryMain: true）直连 updateComposer；侧边面板未销毁调用 pane.composer.updateComposer，已销毁或缺少 composer 不误触发也不抛错
  let mainUpdateCount = 0;
  await withHarnessMocks(
    mockModules(["platform", "paneRegistry", "fileMentions", "promptEditor", "pendingState", "model"], {
      sha256: { sha256Hex: async () => "" },
      coreActions: {
        updateComposer: () => {
          mainUpdateCount++;
        },
      },
    }),
    async loader => {
      const { refreshQueuePaneComposer } = await loader.importModule("features/queue/state.js");
      let sideUpdateCount = 0;
      const sidePane = {
        primaryMain: false,
        disposed: false,
        composer: {
          updateComposer: () => {
            sideUpdateCount++;
          },
        },
      };
      const primaryPane = {
        primaryMain: true,
        disposed: false,
        composer: {
          updateComposer: () => {
            sideUpdateCount++;
          },
        },
      };
      const disposedSidePane = {
        primaryMain: false,
        disposed: true,
        composer: {
          updateComposer: () => {
            sideUpdateCount++;
          },
        },
      };

      refreshQueuePaneComposer();
      refreshQueuePaneComposer(null);
      refreshQueuePaneComposer(primaryPane);
      assert.equal(mainUpdateCount, 3, "无 pane 或 primaryMain=true 时必须统一调用主面板 updateComposer");
      assert.equal(sideUpdateCount, 0);

      refreshQueuePaneComposer(sidePane);
      assert.equal(sideUpdateCount, 1, "未销毁侧边面板必须调用 pane.composer.updateComposer");
      assert.equal(mainUpdateCount, 3);

      refreshQueuePaneComposer(disposedSidePane);
      assert.equal(sideUpdateCount, 1, "已销毁侧边面板不得触发 updateComposer");
      assert.equal(mainUpdateCount, 3);

      refreshQueuePaneComposer({ primaryMain: false, disposed: false, composer: null });
      assert.equal(sideUpdateCount, 1);
      assert.equal(mainUpdateCount, 3);
    },
  );

  // 2. clearPendingWriteIfCurrent：仅当 opId 匹配当前在途条目时删除；较新写入覆盖、缺失键或空容器均安全保留并返回 false；兼容 .finally(bind)
  const { clearPendingWriteIfCurrent } = await import("../assets/harness/recovery-store.js");
  const pendingWrites = new Map([
    ["k1", { opId: 10, type: "put" }],
    ["k2", { opId: 20, type: "delete" }],
  ]);
  assert.equal(clearPendingWriteIfCurrent(null, "k1", 10), false);
  assert.equal(clearPendingWriteIfCurrent(pendingWrites, "missing", 10), false);
  assert.equal(clearPendingWriteIfCurrent(pendingWrites, "k1", 9), false, "过期 opId 不得误删较新的在途写入");
  assert.equal(pendingWrites.get("k1")?.opId, 10);
  assert.equal(clearPendingWriteIfCurrent(pendingWrites, "k1", 10), true);
  assert.equal(pendingWrites.has("k1"), false);
  assert.equal(pendingWrites.get("k2")?.opId, 20, "清理 k1 不得影响其他键");

  await Promise.resolve("ok").finally(clearPendingWriteIfCurrent.bind(null, pendingWrites, "k2", 20));
  assert.equal(pendingWrites.has("k2"), false, "bind 形式作为 Promise.finally 回调应正确清理匹配条目");

  pendingWrites.set("k3", { opId: 30, type: "put" });
  await Promise.reject(new Error("fail"))
    .finally(clearPendingWriteIfCurrent.bind(null, pendingWrites, "k3", 30))
    .catch(() => {});
  assert.equal(pendingWrites.has("k3"), false, "Promise reject 路径经 finally(bind) 同样应清理匹配条目");

  // 3. clearChangesProjects：取消全部 saveTimer、清空 listView / buttons / groups / repos / details，置空每条 detail 的 view 与 stats，并清空 projects Map
  await withHarnessMocks(mockModules(["channels", "markdown"]), async loader => {
    const { clearChangesProjects } = await loader.importModule("session-tools/changes-store.js");
    clearChangesProjects(null);
    let timerFired = 0;
    let replaceCountA = 0;
    let replaceCountB = 0;
    const detailA = { view: { kind: "node" }, stats: { added: 3 } };
    const detailB = { view: { kind: "node-b" }, stats: { removed: 1 } };
    const projectA = {
      saveTimer: setTimeout(() => {
        timerFired++;
      }, 60_000),
      listView: {
        replaceChildren: () => {
          replaceCountA++;
        },
      },
      buttons: new Map([["a.js", {}]]),
      groups: new Map([["root", {}]]),
      repos: new Map([["repo1", {}]]),
      details: new Map([["a.js", detailA]]),
    };
    const projectB = {
      saveTimer: null,
      listView: {
        replaceChildren: () => {
          replaceCountB++;
        },
      },
      buttons: new Map([["b.js", {}]]),
      groups: new Map([["root", {}]]),
      repos: undefined,
      details: new Map([["b.js", detailB]]),
    };
    const projects = new Map([
      ["p-a", projectA],
      ["p-b", projectB],
    ]);

    clearChangesProjects(projects);
    assert.equal(projects.size, 0);
    assert.equal(replaceCountA, 1);
    assert.equal(replaceCountB, 1);
    assert.equal(projectA.buttons.size, 0);
    assert.equal(projectA.groups.size, 0);
    assert.equal(projectA.repos.size, 0);
    assert.equal(projectA.details.size, 0);
    assert.equal(detailA.view, null);
    assert.equal(detailA.stats, null);
    assert.equal(projectB.buttons.size, 0);
    assert.equal(projectB.groups.size, 0);
    assert.equal(projectB.details.size, 0);
    assert.equal(detailB.view, null);
    assert.equal(detailB.stats, null);
    assert.equal(timerFired, 0);
  });
});

test("[ARCH-R45] composer-view-model / goal/status / request-scheduler / messages/media / attachments 唯一实现直接单测", async () => {
  // 1. shiftOffsetItems：空值安全、前移偏移量、下限归零、缺省 _offset 按 0 计算且不篡改原数组元素
  await withHarnessMocks(
    mockModules(["notice", "pwa", "promptEditor"]),
    async loader => {
      const { shiftOffsetItems } = await loader.importModule("features/composer/composer-view-model.js");
      assert.deepEqual(shiftOffsetItems(null, 6), []);
      assert.deepEqual(shiftOffsetItems(undefined, 6), []);
      assert.deepEqual(shiftOffsetItems([], 6), []);

      const original = [
        { id: "a", path: "src/a.js", _offset: 12 },
        { id: "b", path: "src/b.js", _offset: 4 },
        { id: "c", path: "src/c.js" },
        { id: "d", path: "src/d.js", _offset: null },
      ];
      const shifted = shiftOffsetItems(original, 6);
      assert.deepEqual(shifted, [
        { id: "a", path: "src/a.js", _offset: 6 },
        { id: "b", path: "src/b.js", _offset: 0 },
        { id: "c", path: "src/c.js", _offset: 0 },
        { id: "d", path: "src/d.js", _offset: 0 },
      ]);
      assert.equal(original[0]._offset, 12, "不得原地修改原条目偏移量");
      assert.notEqual(shifted[0], original[0]);
    },
    { globals: createComposerEnvGlobals() },
  );

  // 2. focusGoalEditInput：仅在 #goal-edit-dialog 打开时经微任务聚焦 #goal-edit-input，关闭或缺失时不触发且不抛错
  let focusCalls = 0;
  let dialogOpen = true;
  let dialogPresent = true;
  const fakeInput = {
    focus: () => {
      focusCalls++;
    },
  };
  const resolveGoalDom = selector => {
    if (selector === "#goal-edit-dialog") return dialogPresent ? { open: dialogOpen } : null;
    if (selector === "#goal-edit-input") return fakeInput;
    return null;
  };
  await withHarnessMocks(
    mockModules(["api", "notice", "coreActions", "paneRegistry", "pwa"], {
      dom: { $: resolveGoalDom },
    }),
    async loader => {
      const { focusGoalEditInput } = await loader.importModule("features/goal/status.js");
      focusGoalEditInput();
      assert.equal(focusCalls, 0, "聚焦必须通过 queueMicrotask 延后执行，而非同步触发");
      await Promise.resolve();
      assert.equal(focusCalls, 1, "dialog.open === true 时微任务后应聚焦 #goal-edit-input");

      dialogOpen = false;
      focusGoalEditInput();
      await Promise.resolve();
      assert.equal(focusCalls, 1, "dialog.open === false 时不得触发 focus");

      dialogPresent = false;
      focusGoalEditInput();
      await Promise.resolve();
      assert.equal(focusCalls, 1, "dialog 缺失时应静默跳过");
    },
    { globals: { ...createComposerEnvGlobals(), queueMicrotask: globalThis.queueMicrotask } },
  );

  // 3. releaseAuxSlot：普通与侧栏计数递减、下限归零与触发队列 drainQueue 唤醒排队请求
  const scheduler = await import("../assets/harness/core/request-scheduler.js");
  scheduler.resetRequestSchedulerForTests();
  try {
    let granted = 0;
    const coord = {
      p0Active: 0,
      yieldUntil: 0,
      yieldTimer: null,
      auxActive: 2,
      sideAuxActive: 1,
      queue: [
        {
          priority: scheduler.REQUEST_PRIORITY.P2,
          isSidePanel: true,
          ownerWindow: null,
          canceled: false,
          granted: false,
          grant: () => {
            granted++;
          },
        },
      ],
    };
    // 非侧栏释放只减 auxActive（2 -> 1），由于 sideAuxActive 仍为 1，侧栏排队项不得被提前唤醒
    scheduler.releaseAuxSlot(coord, false);
    assert.equal(coord.auxActive, 1);
    assert.equal(coord.sideAuxActive, 1);
    assert.equal(granted, 0, "sideAuxActive 未释放时不得唤醒侧栏排队项");

    // 侧栏释放同时递减 auxActive 与 sideAuxActive，随即 drainQueue 唤醒侧栏排队项并重新占满 1 个槽位
    scheduler.releaseAuxSlot(coord, true);
    assert.equal(granted, 1, "释放侧栏槽位后必须立即唤醒排队中的侧栏项");
    assert.equal(coord.auxActive, 1);
    assert.equal(coord.sideAuxActive, 1);
    assert.equal(coord.queue.length, 0);

    // 归零边界不产生负数
    const emptyCoord = { p0Active: 0, yieldUntil: 0, yieldTimer: null, auxActive: 0, sideAuxActive: 0, queue: [] };
    scheduler.releaseAuxSlot(emptyCoord, true);
    assert.equal(emptyCoord.auxActive, 0);
    assert.equal(emptyCoord.sideAuxActive, 0);
  } finally {
    scheduler.resetRequestSchedulerForTests();
  }

  // 4. bindGuardedClick：主指针左键位移 <= 6px 且选区折叠时触发回调并阻断冒泡；>6px 拖拽、非折叠选区、非左键与非主指针均拦截
  await withHarnessMocks(
    mockModules([
      "attachments",
      "channels",
      "dom",
      "icons",
      "mediaMenu",
      "notice",
      "paneRegistry",
      "api",
      "promptEditor",
      "prosemirrorPrompt",
      "prosemirrorEsm",
      "pwa",
    ]),
    async loader => {
      const { bindGuardedClick } = await loader.importModule("features/messages/media.js");
      const listeners = new Map();
      const el = {
        addEventListener: (type, fn) => {
          listeners.set(type, fn);
        },
      };
      const calls = [];
      bindGuardedClick(el, ev => {
        calls.push(ev.tag);
      });

      const origWindow = globalThis.window;
      let collapsed = true;
      globalThis.window = { getSelection: () => ({ isCollapsed: collapsed }) };
      try {
        const makeEvent = extra => ({
          isPrimary: true,
          button: 0,
          clientX: 10,
          clientY: 10,
          prevented: false,
          stopped: false,
          preventDefault() {
            this.prevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
          ...extra,
        });

        // 正常左键点击（边界 6px）应触发并 preventDefault + stopPropagation
        listeners.get("pointerdown")(makeEvent({ clientX: 10, clientY: 10 }));
        const okEv = makeEvent({ clientX: 16, clientY: 10, tag: "ok-6px" });
        listeners.get("click")(okEv);
        assert.deepEqual(calls, ["ok-6px"]);
        assert.equal(okEv.prevented, true);
        assert.equal(okEv.stopped, true);

        // 拖拽位移 > 6px 拦截
        listeners.get("pointerdown")(makeEvent({ clientX: 10, clientY: 10 }));
        const dragEv = makeEvent({ clientX: 17, clientY: 10, tag: "drag" });
        listeners.get("click")(dragEv);
        assert.deepEqual(calls, ["ok-6px"]);
        assert.equal(dragEv.prevented, false);

        // 非折叠文本选区拦截
        collapsed = false;
        listeners.get("pointerdown")(makeEvent({ clientX: 10, clientY: 10 }));
        const selEv = makeEvent({ clientX: 10, clientY: 10, tag: "selected" });
        listeners.get("click")(selEv);
        assert.deepEqual(calls, ["ok-6px"]);
        assert.equal(selEv.prevented, false);
        collapsed = true;

        // 非左键 click 拦截
        const rightEv = makeEvent({ button: 2, tag: "right" });
        listeners.get("click")(rightEv);
        assert.deepEqual(calls, ["ok-6px"]);

        // 非主指针 pointerdown 不覆盖起点，后续直接 click 仍可触发
        listeners.get("pointerdown")(makeEvent({ isPrimary: false, clientX: 500, clientY: 500 }));
        const afterNonPrimaryEv = makeEvent({ clientX: 10, clientY: 10, tag: "after-non-primary" });
        listeners.get("click")(afterNonPrimaryEv);
        assert.deepEqual(calls, ["ok-6px", "after-non-primary"]);
      } finally {
        if (origWindow === undefined) delete globalThis.window;
        else globalThis.window = origWindow;
      }
    },
    { globals: createComposerEnvGlobals() },
  );

  // 5. startImageRecovery：候选去重、依次回退、全部失败置 failed=true、空候选微任务派发 error 且被新恢复覆盖后不误派发
  await withHarnessMocks(mockModules(["channels", "clipboard", "icons", "fileIcons", "mediaMenu"], { sha256: { sha256Hex: async () => "" } }), async loader => {
    const { startImageRecovery } = await loader.importModule("attachments.js");
    const dispatched = [];
    const image = {
      src: "",
      onerror: null,
      dispatchEvent: event => {
        dispatched.push(event.type);
      },
    };

    startImageRecovery(image, "/api/images/abc", ["/thumb-1", "/thumb-1", "/full-1"]);
    assert.equal(image.originalImageSource, "/api/images/abc");
    assert.deepEqual(image.attachmentRecovery.candidates, ["/thumb-1", "/full-1"], "重复候选路径必须去重");
    assert.equal(image.src, "/thumb-1");
    assert.equal(image.attachmentRecovery.failed, false);

    // 首次 onerror 回退到第二个候选
    image.onerror();
    assert.equal(image.src, "/full-1");
    assert.equal(image.attachmentRecovery.failed, false);

    // 全部候选耗尽后置 failed = true
    image.onerror();
    assert.equal(image.attachmentRecovery.failed, true);

    // 空候选立即标记 failed 并在微任务中派发 error 事件
    startImageRecovery(image, "/api/images/empty", []);
    assert.equal(image.attachmentRecovery.failed, true);
    assert.deepEqual(dispatched, []);
    await Promise.resolve();
    assert.deepEqual(dispatched, ["error"]);

    // 空候选在微任务执行前被新一轮 startImageRecovery 覆盖时，旧 recovery 不得误派发 error
    startImageRecovery(image, "/api/images/stale", []);
    startImageRecovery(image, "/api/images/fresh", ["/fresh-thumb"]);
    await Promise.resolve();
    assert.deepEqual(dispatched, ["error"], "被新一轮恢复覆盖后旧空候选不得误派发 error");
    assert.equal(image.src, "/fresh-thumb");
    assert.equal(image.attachmentRecovery.failed, false);
  });
});

test("[ARCH-R45] format.js / file-preview.js / stream-pacer.js / drafts.js 唯一实现直接单测（formatMediaTime / startMediaPlayback / extractReasoningText / hasDraftChanged）", async () => {
  // 1. formatMediaTime：非正/非有限/非数字归 0:00，正数按整秒截断为 m:ss
  const { formatMediaTime } = await import("../assets/harness/format.js");
  assert.equal(formatMediaTime(0), "0:00");
  assert.equal(formatMediaTime(-12), "0:00");
  assert.equal(formatMediaTime(Number.NaN), "0:00");
  assert.equal(formatMediaTime(Number.POSITIVE_INFINITY), "0:00");
  assert.equal(formatMediaTime(Number.NEGATIVE_INFINITY), "0:00");
  assert.equal(formatMediaTime(null), "0:00");
  assert.equal(formatMediaTime(undefined), "0:00");
  assert.equal(formatMediaTime("65"), "0:00");
  assert.equal(formatMediaTime(0.9), "0:00");
  assert.equal(formatMediaTime(5), "0:05");
  assert.equal(formatMediaTime(65.9), "1:05");
  assert.equal(formatMediaTime(600), "10:00");
  assert.equal(formatMediaTime(3661), "61:01");

  // 2. startMediaPlayback：成功不报错，仅在未 retired、未 suspended、无 media.error 且非 AbortError 时提示点击播放按钮
  await withHarnessMocks(mockModules(["button", "icons", "mediaMenu"]), async loader => {
    const { startMediaPlayback } = await loader.importModule("file-preview.js");
    const failures = [];
    const onFailure = reason => failures.push(reason);

    await startMediaPlayback({ error: null, play: () => Promise.resolve() }, { isRetired: () => false, isSuspended: () => false, onFailure });
    assert.deepEqual(failures, [], "play() 成功时不得触发失败回调");

    const notAllowed = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
    await startMediaPlayback({ error: null, play: () => Promise.reject(notAllowed) }, { isRetired: () => false, isSuspended: () => false, onFailure });
    assert.deepEqual(failures, ["请点击播放器中的播放按钮继续。"]);

    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    await startMediaPlayback({ error: null, play: () => Promise.reject(abortErr) }, { isRetired: () => false, isSuspended: () => false, onFailure });
    assert.equal(failures.length, 1, "AbortError 不得触发失败提示");

    await startMediaPlayback({ error: null, play: () => Promise.reject(notAllowed) }, { isRetired: () => true, isSuspended: () => false, onFailure });
    assert.equal(failures.length, 1, "retired 后不得触发失败提示");

    await startMediaPlayback({ error: null, play: () => Promise.reject(notAllowed) }, { isRetired: () => false, isSuspended: () => true, onFailure });
    assert.equal(failures.length, 1, "suspended 时不得触发失败提示");

    await startMediaPlayback({ error: { code: 3 }, play: () => Promise.reject(notAllowed) }, { isRetired: () => false, isSuspended: () => false, onFailure });
    assert.equal(failures.length, 1, "存在 media.error 时不得覆盖为自动播放受阻提示");
  });

  // 3. extractReasoningText：按 [summary, content] 展平数组（优先 entry.text）与标量并以双换行拼接
  const { extractReasoningText } = await import("../assets/harness/features/conversation/stream-pacer.js");
  assert.equal(extractReasoningText({ summary: "先分析", content: "再实现" }), "先分析\n\n再实现");
  assert.equal(
    extractReasoningText({
      summary: [{ text: "步骤1" }, "步骤2"],
      content: [{ text: "细节A" }, { text: "" }],
    }),
    "步骤1\n\n步骤2\n\n细节A\n\n[object Object]",
  );
  assert.equal(extractReasoningText({ summary: ["仅摘要"], content: "" }), "仅摘要\n\n");
  assert.equal(extractReasoningText({ summary: null, content: undefined }), "\n\n");

  // 4. hasDraftChanged：覆盖正文、skills（含 _offset 与 _order/inlineItemOrderKey 边界）、mentions/quotes、attachments 全部字段、goal/schedule/queueAnchor/permissionMode
  await withHarnessMocks(
    mockModules(
      [
        "skillPath",
        "permissions",
        "dom",
        "notice",
        "paneRegistry",
        "coreState",
        "stores",
        "util",
        "creationState",
        "optionsState",
        "pendingState",
        "goalState",
        "queueState",
        "capabilities",
        "threadCache",
        "deletionState",
      ],
      {
        recoveryStore: {
          recoveryStorageMessage: () => "",
        },
        promptEditor: {
          sameSkills: (left, right) =>
            left.length === right.length && left.every((skill, index) => skill.name === right[index]?.name && skill.path === right[index]?.path),
        },
        fileMentions: {
          sameFileMentionsList: (left, right) => JSON.stringify(left || []) === JSON.stringify(right || []),
        },
        model: {
          sameInlineQuotesList: (left, right) => JSON.stringify(left || []) === JSON.stringify(right || []),
          sameQuotesList: (left, right) => JSON.stringify(left || []) === JSON.stringify(right || []),
        },
      },
    ),
    async loader => {
      const { hasDraftChanged } = await loader.importModule("features/composer/drafts.js");
      const baseDraft = () => ({
        text: "hello",
        skills: [{ name: "s1", path: "/s1", _offset: 0, _order: 1 }],
        fileMentions: [{ path: "a.js" }],
        inlineQuotes: [{ id: "iq1" }],
        attachments: [
          {
            kind: "image",
            name: "a.png",
            mime: "image/png",
            size: 12,
            dataUrl: "data:image/png;base64,AA==",
            source: "paste",
            url: "/img/1",
            staged: { id: "st1" },
            files: ["a.txt"],
            directories: ["dir1"],
          },
        ],
        quotes: [{ id: "q1" }],
        goalMode: "g1",
        scheduledAtMs: 1000,
        scheduledMessage: { id: "sm1" },
        queueInsertBeforeIds: ["m1", "m2"],
        permissionMode: "default",
      });

      assert.equal(hasDraftChanged(baseDraft(), baseDraft()), false, "完全相同的草稿应返回 false");

      // 正文变化
      const textChanged = baseDraft();
      textChanged.text = "hello!";
      assert.equal(hasDraftChanged(textChanged, baseDraft()), true);

      // skills 内容、_offset 与 _order 边界
      const skillNameChanged = baseDraft();
      skillNameChanged.skills[0].name = "s2";
      assert.equal(hasDraftChanged(skillNameChanged, baseDraft()), true);

      const skillOffsetChanged = baseDraft();
      skillOffsetChanged.skills[0]._offset = 2;
      assert.equal(hasDraftChanged(skillOffsetChanged, baseDraft()), true);

      const skillOffsetDefaultLeft = baseDraft();
      delete skillOffsetDefaultLeft.skills[0]._offset;
      assert.equal(hasDraftChanged(skillOffsetDefaultLeft, baseDraft()), false, "_offset 缺省与 0 等价");

      const skillOrderChanged = baseDraft();
      skillOrderChanged.skills[0]._order = 2;
      assert.equal(hasDraftChanged(skillOrderChanged, baseDraft()), true, "两边 _order 均为非负安全整数且不等时判变");

      const skillOrderNegative = baseDraft();
      skillOrderNegative.skills[0]._order = -1;
      assert.equal(hasDraftChanged(skillOrderNegative, baseDraft()), false, "负 _order 归一化为 null 不触发顺序差异");

      const skillOrderFloat = baseDraft();
      skillOrderFloat.skills[0]._order = 1.5;
      assert.equal(hasDraftChanged(skillOrderFloat, baseDraft()), false, "非安全整数 _order 归一化为 null 不触发顺序差异");

      // fileMentions / inlineQuotes / quotes 变化
      const mentionChanged = baseDraft();
      mentionChanged.fileMentions = [{ path: "b.js" }];
      assert.equal(hasDraftChanged(mentionChanged, baseDraft()), true);

      const inlineQuoteChanged = baseDraft();
      inlineQuoteChanged.inlineQuotes = [{ id: "iq2" }];
      assert.equal(hasDraftChanged(inlineQuoteChanged, baseDraft()), true);

      const quoteChanged = baseDraft();
      quoteChanged.quotes = [{ id: "q2" }];
      assert.equal(hasDraftChanged(quoteChanged, baseDraft()), true);

      // attachments 长度、标量字段、staged / files / directories 变化与空值等价
      const attLenChanged = baseDraft();
      attLenChanged.attachments = [];
      assert.equal(hasDraftChanged(attLenChanged, baseDraft()), true);

      for (const [field, nextValue] of [
        ["kind", "file"],
        ["name", "b.png"],
        ["mime", "image/jpeg"],
        ["size", 99],
        ["dataUrl", "data:image/png;base64,BB=="],
        ["source", "drop"],
        ["url", "/img/2"],
      ]) {
        const changed = baseDraft();
        changed.attachments[0][field] = nextValue;
        assert.equal(hasDraftChanged(changed, baseDraft()), true, `attachment.${field} 变化应判变`);
      }

      const stagedChanged = baseDraft();
      stagedChanged.attachments[0].staged = { id: "st2" };
      assert.equal(hasDraftChanged(stagedChanged, baseDraft()), true);

      const filesChanged = baseDraft();
      filesChanged.attachments[0].files = ["b.txt"];
      assert.equal(hasDraftChanged(filesChanged, baseDraft()), true);

      const dirsChanged = baseDraft();
      dirsChanged.attachments[0].directories = ["dir2"];
      assert.equal(hasDraftChanged(dirsChanged, baseDraft()), true);

      const attEmptyLeft = baseDraft();
      const attEmptyRight = baseDraft();
      attEmptyLeft.attachments[0].staged = undefined;
      attEmptyLeft.attachments[0].files = undefined;
      attEmptyLeft.attachments[0].directories = undefined;
      attEmptyRight.attachments[0].staged = null;
      attEmptyRight.attachments[0].files = [];
      attEmptyRight.attachments[0].directories = [];
      assert.equal(hasDraftChanged(attEmptyLeft, attEmptyRight), false, "attachments 空 staged/files/directories 默认值等价");

      // goalMode / scheduledAtMs / scheduledMessage / queueInsertBeforeIds / permissionMode
      const goalChanged = baseDraft();
      goalChanged.goalMode = null;
      assert.equal(hasDraftChanged(goalChanged, baseDraft()), true);

      const schedAtChanged = baseDraft();
      schedAtChanged.scheduledAtMs = 2000;
      assert.equal(hasDraftChanged(schedAtChanged, baseDraft()), true);

      const schedMsgChanged = baseDraft();
      schedMsgChanged.scheduledMessage = { id: "sm2" };
      assert.equal(hasDraftChanged(schedMsgChanged, baseDraft()), true);

      const queueAnchorChanged = baseDraft();
      queueAnchorChanged.queueInsertBeforeIds = ["m2", "m1"];
      assert.equal(hasDraftChanged(queueAnchorChanged, baseDraft()), true);

      const queueAnchorNormalizedLeft = baseDraft();
      const queueAnchorNormalizedRight = baseDraft();
      queueAnchorNormalizedLeft.queueInsertBeforeIds = ["m1", "m1", ""];
      queueAnchorNormalizedRight.queueInsertBeforeIds = ["m1"];
      assert.equal(hasDraftChanged(queueAnchorNormalizedLeft, queueAnchorNormalizedRight), false, "queueInsertBeforeIds 经归一化后相同应返回 false");

      const permChanged = baseDraft();
      permChanged.permissionMode = "plan";
      assert.equal(hasDraftChanged(permChanged, baseDraft()), true);

      const nullNormLeft = baseDraft();
      const nullNormRight = baseDraft();
      nullNormLeft.goalMode = "";
      nullNormLeft.scheduledAtMs = 0;
      nullNormLeft.scheduledMessage = undefined;
      nullNormLeft.permissionMode = "";
      nullNormRight.goalMode = null;
      nullNormRight.scheduledAtMs = null;
      nullNormRight.scheduledMessage = null;
      nullNormRight.permissionMode = null;
      assert.equal(hasDraftChanged(nullNormLeft, nullNormRight), false, "falsy goalMode/scheduledAtMs/scheduledMessage/permissionMode 均按 null 比较");
    },
  );
});

test("ARCH-R45 pack-07：composer-rules / stream-pacer / item-presentation / recovery-store 唯一实现覆盖", async () => {
  // 1. r45-ef-7：sanitizeDisplayName 控制字符清理、trim、256 截断与非字符串安全转换
  const { sanitizeDisplayName } = await import("../assets/harness/features/composer/composer-rules.js");
  assert.equal(sanitizeDisplayName("  foo\u0000\u001fbar\u007fbaz  "), "foo bar baz");
  assert.equal(sanitizeDisplayName("a".repeat(300)).length, 256);
  assert.equal(sanitizeDisplayName(null), "");
  assert.equal(sanitizeDisplayName(undefined), "");
  assert.equal(sanitizeDisplayName(12345), "12345");

  // 2. r45-ef-8：updateStreamArrivalEwma 增长速率 EWMA、dt 边界钳制与同长/缩短修订
  const { updateStreamArrivalEwma } = await import("../assets/harness/features/conversation/stream-pacer.js");
  const entry = {
    targetText: "abcd",
    displayedLength: 4,
    ewmaCharsPerMs: 0.24,
    lastArrivalAt: 1000,
  };
  updateStreamArrivalEwma(entry, "abcdef", 1010);
  // dt = clamp(10, 20, 1500) = 20, deltaLen = 2, instantRate = 0.1
  assert.ok(Math.abs(entry.ewmaCharsPerMs - (0.15 * 0.1 + 0.85 * 0.24)) < 1e-12);
  assert.equal(entry.lastArrivalAt, 1010);
  assert.equal(entry.targetText, "abcdef");

  const ewmaBeforeLongGap = entry.ewmaCharsPerMs;
  updateStreamArrivalEwma(entry, "abcdef123456", 5000);
  // dt = clamp(3990, 20, 1500) = 1500, deltaLen = 6, instantRate = 6 / 1500 = 0.004
  assert.ok(Math.abs(entry.ewmaCharsPerMs - (0.15 * (6 / 1500) + 0.85 * ewmaBeforeLongGap)) < 1e-12);
  assert.equal(entry.lastArrivalAt, 5000);

  const ewmaBeforeShrink = entry.ewmaCharsPerMs;
  entry.displayedLength = 10;
  updateStreamArrivalEwma(entry, "abc", 5100);
  assert.equal(entry.targetText, "abc");
  assert.equal(entry.displayedLength, 3, "文本变短时 displayedLength 必须钳制到新长度");
  assert.equal(entry.ewmaCharsPerMs, ewmaBeforeShrink, "非增长分支不得改写 ewmaCharsPerMs");
  assert.equal(entry.lastArrivalAt, 5000, "非增长分支不得改写 lastArrivalAt");

  updateStreamArrivalEwma(entry, "abc", 5200);
  assert.equal(entry.lastArrivalAt, 5000, "文本完全一致时无副作用");

  // 3. r45-ef-9：clipToolParamText / clipToolFileName 与双后端工具展示一致
  await withHarnessMocks(mockModules(["optionsState", "compaction"]), async loader => {
    const { antigravityToolPresentation, claudeToolPresentation, clipToolFileName, clipToolParamText } =
      await loader.importModule("features/messages/item-presentation.js");
    assert.equal(clipToolParamText("  hello \n\t  world  "), "hello world");
    assert.equal(clipToolParamText(null), "");
    assert.equal(clipToolParamText(undefined), "");
    const emojiLong = "😀".repeat(85);
    assert.equal(Array.from(clipToolParamText(emojiLong)).length, 80, "必须按 Unicode 码点截断至 80，绝不劈开代理对");
    assert.equal(clipToolFileName("C:\\repo\\src\\main.rs"), "main.rs");
    assert.equal(clipToolFileName("/home/user/project/dir/"), "dir");
    assert.equal(clipToolFileName(""), "");
    assert.equal(Array.from(clipToolFileName(`/tmp/${"x".repeat(95)}.txt`)).length, 80);

    const longFile = `C:\\workspace\\${"a".repeat(90)}.js`;
    assert.equal(
      claudeToolPresentation({ tool: "Read", arguments: { file_path: longFile } }).description,
      antigravityToolPresentation({ tool: "read_file", arguments: { AbsolutePath: longFile } }).description,
    );
    assert.equal(
      claudeToolPresentation({ tool: "Grep", arguments: { pattern: "foo\n  bar", path: "a/b/c.js" } }).description,
      antigravityToolPresentation({ tool: "grep_search", arguments: { Query: "foo\n  bar", SearchPath: "a\\b\\c.js" } }).description,
    );
  });

  // 4. r45-h-1：createSerialQueue 串行顺序、异常恢复与实例隔离
  const { createSerialQueue } = await import("../assets/harness/recovery-store.js");
  const queueA = createSerialQueue();
  const queueB = createSerialQueue();
  const order = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => {
    releaseFirst = resolve;
  });

  const taskA1 = queueA(async () => {
    order.push("A1:start");
    await firstGate;
    order.push("A1:end");
    return "ok-A1";
  });
  const taskA2 = queueA(async () => {
    order.push("A2:throw");
    throw new Error("boom");
  });
  const taskA3 = queueA(async () => {
    order.push("A3:after-error");
    return "ok-A3";
  });

  // 队列 A 阻塞时，队列 B 必须独立立即完成，绝不共享全局链
  const taskB1 = await queueB(async () => {
    order.push("B1:independent");
    return "ok-B1";
  });
  assert.equal(taskB1, "ok-B1");
  assert.deepEqual(order, ["A1:start", "B1:independent"]);

  releaseFirst();
  assert.equal(await taskA1, "ok-A1");
  await assert.rejects(() => taskA2, /boom/);
  assert.equal(await taskA3, "ok-A3");
  assert.deepEqual(order, ["A1:start", "B1:independent", "A1:end", "A2:throw", "A3:after-error"]);
});

test("ARCH-R45 pack-08：prosemirror-prompt / composer-rules / queue-state / history-state / connection-state / approval-requests / prompt-edit-history 唯一实现覆盖", async () => {
  // 1. r45-ef-6 (4dd4dac09285)：compareInlineAtoms 排序优先级（offset -> order -> kindOrder -> index）
  const { compareInlineAtoms } = await import("../assets/harness/features/composer/composer-rules.js");
  const sortedAtoms = [
    { offset: 10, order: 2, kindOrder: 0, index: 1, tag: "off10-ord2" },
    { offset: 5, order: 2, kindOrder: 1, index: 0, tag: "off5-ord2-k1" },
    { offset: 5, order: 1, kindOrder: 2, index: 0, tag: "off5-ord1-k2" },
    { offset: 5, order: 2, kindOrder: 0, index: 1, tag: "off5-ord2-k0-i1" },
    { offset: 5, order: 2, kindOrder: 0, index: 0, tag: "off5-ord2-k0-i0" },
    { offset: 0, order: null, kindOrder: 1, index: 0, tag: "off0-noord-k1" },
    { offset: 0, order: 0, kindOrder: 0, index: 0, tag: "off0-ord0-k0" },
  ].sort(compareInlineAtoms);
  assert.deepEqual(
    sortedAtoms.map(item => item.tag),
    ["off0-ord0-k0", "off0-noord-k1", "off5-ord1-k2", "off5-ord2-k0-i0", "off5-ord2-k0-i1", "off5-ord2-k1", "off10-ord2"],
  );

  // 2. r45-ef-6 (e289917aa418 + ea884c682ae2)：degradedSkillText、skillMention leafText 一致性与 deleteAtomicNearCaret("before"|"after")
  await withHarnessMocks(mockModules(["dom", "icons", "skillCatalog", "scheduledState"]), async loader => {
    const { EditorState, TextSelection } = await loader.importModule("vendor/prosemirror.esm.js");
    const { buildDocFromParts, degradedSkillText, deleteAtomicNearCaret, docToPlainText } = await loader.importModule(
      "features/composer/prosemirror-prompt.js",
    );
    assert.equal(degradedSkillText({ name: "review", path: "claude://command/review", backend: "claude" }), "/review");
    assert.equal(degradedSkillText({ name: "deploy", path: "", backend: "antigravity" }), "/deploy");
    assert.equal(degradedSkillText({ name: "lint", path: "/skills/lint/SKILL.md", displayName: "代码检查", backend: "codex" }), "代码检查");
    assert.equal(degradedSkillText({ name: "code-lint", path: "/skills/code-lint/SKILL.md", backend: "codex" }), "Code Lint");
    const docWithSkill = buildDocFromParts("ab", [{ name: "review", path: "claude://command/review", backend: "claude", _offset: 1 }]);
    const skillNode = docWithSkill.firstChild.child(1);
    assert.equal(skillNode.type.spec.leafText(skillNode), degradedSkillText(skillNode.attrs));

    // doc 布局：paragraph(pos 1): "a"(1..2), skillMention(2..3), "b"(3..4)
    const beforeAtomState = EditorState.create({
      doc: docWithSkill,
      selection: TextSelection.create(docWithSkill, 2),
    });
    const afterAtomState = EditorState.create({
      doc: docWithSkill,
      selection: TextSelection.create(docWithSkill, 3),
    });
    const rangedState = EditorState.create({
      doc: docWithSkill,
      selection: TextSelection.create(docWithSkill, 2, 3),
    });
    assert.equal(deleteAtomicNearCaret("before")(rangedState), false, "非空选区不得执行原子删除");
    assert.equal(deleteAtomicNearCaret("after")(rangedState), false, "非空选区不得执行原子删除");
    assert.equal(deleteAtomicNearCaret("before")(beforeAtomState), false, "光标前为普通文本时返回 false");
    assert.equal(deleteAtomicNearCaret("after")(afterAtomState), false, "光标后为普通文本时返回 false");
    assert.equal(deleteAtomicNearCaret("before")(afterAtomState), true, "缺省 dispatch 时探测返回 true");

    let nextBeforeState = afterAtomState;
    assert.equal(
      deleteAtomicNearCaret("before")(afterAtomState, tr => {
        nextBeforeState = afterAtomState.apply(tr);
      }),
      true,
    );
    assert.equal(docToPlainText(nextBeforeState.doc), "ab");
    assert.equal(nextBeforeState.doc.firstChild.childCount, 1);

    let nextAfterState = beforeAtomState;
    assert.equal(
      deleteAtomicNearCaret("after")(beforeAtomState, tr => {
        nextAfterState = beforeAtomState.apply(tr);
      }),
      true,
    );
    assert.equal(docToPlainText(nextAfterState.doc), "ab");
    assert.equal(nextAfterState.doc.firstChild.childCount, 1);
  });

  // 3. r45-g-1 (11e18d4aba6b)：resolveQueuePaneThread 侧边匹配/不匹配与主面板读取
  const mainThread = { id: "t-main", queuedMessages: [] };
  const sideThread = { id: "t-side", queuedMessages: [] };
  await withHarnessMocks(
    mockModules(["platform", "coreActions", "fileMentions", "promptEditor", "pendingState", "model"], {
      paneRegistry: { readMainSessionState: () => ({ thread: mainThread }) },
    }),
    async loader => {
      const { resolveQueuePaneThread } = await loader.importModule("features/queue/state.js");
      const sidePane = { primaryMain: false, state: { thread: sideThread } };
      const mainPane = { primaryMain: true, state: { thread: sideThread } };
      assert.equal(resolveQueuePaneThread(sidePane, "t-side"), sideThread);
      assert.equal(resolveQueuePaneThread(sidePane, "t-other"), null);
      assert.equal(resolveQueuePaneThread(null, "t-side"), mainThread);
      assert.equal(resolveQueuePaneThread(mainPane, "t-side"), mainThread);
    },
  );

  // 4. r45-g-2 (10e5e0e98f6e)：clearPendingSteeringFlag 浅拷贝剥离与非待生效条目原样返回
  await withHarnessMocks(mockModules(["dom", "icons", "scrollFollow", "paneRegistry", "coreState", "capabilities"]), async loader => {
    const { clearPendingSteeringFlag } = await loader.importModule("features/conversation/history-state.js");
    const pendingEntry = { id: "u-1", type: "userMessage", pendingSteering: true, text: "hi" };
    const settled = clearPendingSteeringFlag(pendingEntry);
    assert.notEqual(settled, pendingEntry);
    assert.equal(Object.hasOwn(settled, "pendingSteering"), false);
    assert.equal(pendingEntry.pendingSteering, true, "不得原地修改输入对象");
    assert.equal(settled.text, "hi");

    const normalEntry = { id: "u-2", type: "userMessage", pendingSteering: false };
    assert.equal(clearPendingSteeringFlag(normalEntry), normalEntry);
    assert.equal(clearPendingSteeringFlag(null), null);
    assert.equal(clearPendingSteeringFlag(undefined), undefined);
  });

  // 5. r45-g-3 (dff1171e6135)：isCurrentConnectionContext 6 条件逐一校验
  await withHarnessMocks(
    mockModules(["channels", "diagnostics", "format", "dom", "coreActions", "paneRegistry", "capabilities", "mainNavigation"]),
    async loader => {
      const coreState = await loader.importModule("core/state.js");
      const connState = await loader.importModule("features/session/connection-state.js");
      const streamA = { id: "s-a" };
      const streamB = { id: "s-b" };
      coreState.setPageLeaving(false);
      coreState.setSession({ device: { id: "dev-1" } });
      coreState.setNativeConnectionVersion(10);
      connState.setStream(streamA);
      connState.setConnectionCycleVersion(3);
      connState.setConnectionPollVersion(7);

      const baseCtx = {
        source: streamA,
        deviceId: "dev-1",
        nativeVersion: 10,
        connectionVersion: 3,
        pollVersion: 7,
      };
      assert.equal(connState.isCurrentConnectionContext(baseCtx), true);

      coreState.setPageLeaving(true);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "pageLeaving=true 必须失效");
      coreState.setPageLeaving(false);

      connState.setStream(streamB);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "stream 变更必须失效");
      connState.setStream(streamA);

      coreState.setSession({ device: { id: "dev-2" } });
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "deviceId 变更必须失效");
      coreState.setSession({ device: { id: "dev-1" } });

      coreState.setNativeConnectionVersion(11);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "nativeVersion 变更必须失效");
      coreState.setNativeConnectionVersion(10);

      connState.setConnectionCycleVersion(4);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "connectionVersion 变更必须失效");
      connState.setConnectionCycleVersion(3);

      connState.setConnectionPollVersion(8);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), false, "pollVersion 变更必须失效");
      connState.setConnectionPollVersion(7);
      assert.equal(connState.isCurrentConnectionContext(baseCtx), true);
    },
  );

  // 6. r45-h-3 (c82dbca1e0b6)：refreshApprovalRequestView 自定义刷新回调与默认主视图刷新分支
  const approvalCalls = [];
  await withHarnessMocks(
    mockModules(["notice", "coreState", "util", "api", "receiptContext", "capabilities"], {
      coreActions: { renderApprovals: () => approvalCalls.push("renderApprovals") },
      approvalState: { setApprovalSignature: v => approvalCalls.push(["setApprovalSignature", v]) },
      paneRegistry: { notifySidePanesApprovalChanged: id => approvalCalls.push(["notifySide", id]) },
    }),
    async loader => {
      const { refreshApprovalRequestView } = await loader.importModule("features/approval-requests.js");
      refreshApprovalRequestView("t-custom", () => approvalCalls.push("customRefresh"));
      assert.deepEqual(approvalCalls, ["customRefresh", ["notifySide", "t-custom"]]);

      approvalCalls.length = 0;
      refreshApprovalRequestView("t-default");
      assert.deepEqual(approvalCalls, [["setApprovalSignature", null], "renderApprovals", ["notifySide", "t-default"]]);
    },
  );

  // 7. r45-h-3 (b283cc3b119e)：resetPromptHistoryForScope 同作用域早退、跨作用域重置、force=true 强重置与已销毁视图安全跳过
  let resetCalls = [];
  let activeCtrl = {
    view: { isDestroyed: false, state: { doc: "doc-1" } },
    resetState: (doc, opts) => resetCalls.push({ doc, opts }),
  };
  await withHarnessMocks(
    mockModules(["coreState", "drafts", "goalState", "scheduledState", "queueState", "capabilities"], {
      promptEditor: { getPromptPmView: () => activeCtrl },
    }),
    async loader => {
      const { resetPromptHistoryForScope } = await loader.importModule("features/composer/prompt-edit-history.js");
      assert.equal(resetPromptHistoryForScope({}, "scope-a", "scope-a"), "scope-a");
      assert.equal(resetCalls.length, 0, "同作用域且 force=false 必须早退不重置");

      assert.equal(resetPromptHistoryForScope({}, "scope-a", "scope-b"), "scope-b");
      assert.deepEqual(resetCalls, [{ doc: "doc-1", opts: { silent: true } }]);

      resetCalls = [];
      assert.equal(resetPromptHistoryForScope({}, "scope-b", "scope-b", { force: true }), "scope-b");
      assert.deepEqual(resetCalls, [{ doc: "doc-1", opts: { silent: true } }]);

      resetCalls = [];
      activeCtrl = { view: { isDestroyed: true, state: { doc: "doc-2" } }, resetState: () => resetCalls.push("bad") };
      assert.equal(resetPromptHistoryForScope({}, "scope-b", "scope-c"), "scope-c");
      assert.equal(resetCalls.length, 0, "已销毁视图不得调用 resetState");

      activeCtrl = null;
      assert.equal(resetPromptHistoryForScope({}, "scope-c", "scope-d", { force: true }), "scope-d");
    },
  );
});

test("ARCH-R45 合并包 r45-pack-10：直接 ESM 导入覆盖 r45-10-1/2/3/4/5/6/8 全部唯一实现", async () => {
  // 1. r45-10-1 (98804ff49044)：channels.js::abortError
  const existingErr = new Error("已有错误");
  assert.equal(abortError(existingErr), existingErr);
  const customAbort = abortError("用户主动取消");
  assert.equal(customAbort.name, "AbortError");
  assert.equal(customAbort.message, "用户主动取消");
  const defaultAbort = abortError("");
  assert.equal(defaultAbort.name, "AbortError");
  assert.equal(defaultAbort.message, "请求已取消");
  const savedDomException = globalThis.DOMException;
  try {
    globalThis.DOMException = undefined;
    const fallbackAbort = abortError("无 DOMException 环境");
    assert.ok(fallbackAbort instanceof Error);
    assert.equal(fallbackAbort.name, "AbortError");
    assert.equal(fallbackAbort.message, "无 DOMException 环境");
  } finally {
    globalThis.DOMException = savedDomException;
  }

  // 2. r45-10-1 (aa68a1a4be29)：channels.js::notifyStreamOnlineIfNotGuarded
  const onlineCalls = [];
  const fakeStream = { noteNetworkChange: payload => onlineCalls.push(payload) };
  assert.equal(notifyStreamOnlineIfNotGuarded({ inactive: true, explicitOffline: false, explicitOfflineAt: 0, now: 5000, stream: fakeStream }), false);
  assert.equal(notifyStreamOnlineIfNotGuarded({ inactive: false, explicitOffline: true, explicitOfflineAt: 1000, now: 2499, stream: fakeStream }), false);
  assert.equal(onlineCalls.length, 0);
  assert.equal(notifyStreamOnlineIfNotGuarded({ inactive: false, explicitOffline: true, explicitOfflineAt: 1000, now: 2500, stream: fakeStream }), true);
  assert.equal(notifyStreamOnlineIfNotGuarded({ inactive: false, explicitOffline: true, explicitOfflineAt: 5000, now: 4000, stream: fakeStream }), true);
  assert.equal(notifyStreamOnlineIfNotGuarded({ inactive: false, explicitOffline: false, explicitOfflineAt: 1000, now: 1200, stream: fakeStream }), true);
  assert.deepEqual(onlineCalls, [
    { reason: "online", online: true },
    { reason: "online", online: true },
    { reason: "online", online: true },
  ]);

  // 3. r45-10-2 (3782cbb57550)：ui/dom.js::readCssPx
  const inlineNode = { style: { getPropertyValue: prop => (prop === "--w" ? "512px" : "0px") } };
  assert.equal(readCssPx(inlineNode, "--w", 480), 512);
  const mapStyleNode = { style: { values: new Map([["--w", "360px"]]) } };
  assert.equal(readCssPx(mapStyleNode, "--w", 480), 360);
  const savedWindow = globalThis.window;
  try {
    globalThis.window = {
      getComputedStyle: node => ({
        getPropertyValue: prop => (node === inlineNode && prop === "--computed" ? "920px" : "-10px"),
      }),
    };
    assert.equal(readCssPx(inlineNode, "--computed", 950), 920);
    assert.equal(readCssPx(inlineNode, "--bad", 24), 24);
    assert.ok(Number.isNaN(readCssPx(inlineNode, "--missing", NaN)));
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }

  // 4. r45-10-2 (4844c63dbe3c)：session-tools/reader-layout.js::createReaderTransitionFilter
  const dock = { id: "dock" };
  const other = { id: "child" };
  const finishCalls = [];
  const finish = arg => finishCalls.push(arg);
  const enterFilter = createReaderTransitionFilter(dock, finish, { completeExit: false });
  const exitFilter = createReaderTransitionFilter(dock, finish, { completeExit: true });
  enterFilter({ target: other, propertyName: "transform" });
  enterFilter({ target: dock, propertyName: "width" });
  assert.equal(finishCalls.length, 0);
  enterFilter({ target: dock, propertyName: "transform" });
  exitFilter({ target: dock, propertyName: "opacity" });
  exitFilter({});
  assert.deepEqual(finishCalls, [{ completeExit: false }, { completeExit: true }, { completeExit: true }]);

  // 5. r45-10-4 (67afd8f7bca6)：ui/scroll-follow.js::applyScrollFollowRestore
  const hiddenEl = { isConnected: true, clientHeight: 0, scrollHeight: 400, scrollTop: 10 };
  assert.deepEqual(applyScrollFollowRestore(hiddenEl, { follow: true, lastTop: 80 }), { restored: false, lastTop: 80 });
  assert.equal(hiddenEl.scrollTop, 10);

  let writeCount = 0;
  const makeScrollEl = (scrollTop, scrollHeight = 500, clientHeight = 200) => {
    let top = scrollTop;
    return {
      isConnected: true,
      clientHeight,
      scrollHeight,
      get scrollTop() {
        return top;
      },
      set scrollTop(val) {
        writeCount++;
        top = Math.max(0, Math.min(scrollHeight - clientHeight, val));
      },
    };
  };
  const followEl = makeScrollEl(100);
  assert.deepEqual(applyScrollFollowRestore(followEl, { follow: true, lastTop: 100 }), { restored: true, lastTop: 300 });
  assert.equal(followEl.scrollTop, 300);
  const prevWrites = writeCount;
  assert.deepEqual(applyScrollFollowRestore(followEl, { follow: true, lastTop: 300 }), { restored: true, lastTop: 300 });
  assert.equal(writeCount, prevWrites, "距底 < 0.5px 不应重复写 scrollTop");

  const pausedEl = makeScrollEl(0);
  assert.deepEqual(applyScrollFollowRestore(pausedEl, { follow: false, lastTop: 120 }), { restored: true, lastTop: 120 });
  assert.equal(pausedEl.scrollTop, 120);
  assert.deepEqual(applyScrollFollowRestore(pausedEl, { follow: false, lastTop: 9999 }), { restored: true, lastTop: 300 });
  assert.equal(pausedEl.scrollTop, 300);

  // 6. r45-10-5 (f49ed245f655)：local-inputs.js::stagedVideoUrl
  const validVideoEntry = {
    name: "demo.MP4",
    staged: { id: "12345678-1234-1234-1234-123456789abc", index: 3, entries: 1 },
  };
  assert.equal(stagedVideoUrl(validVideoEntry), "/api/input-files/12345678-1234-1234-1234-123456789abc/3/video");
  assert.equal(stagedVideoUrl(validVideoEntry, { poster: true }), "/api/input-files/12345678-1234-1234-1234-123456789abc/3/video/poster");
  assert.equal(stagedVideoUrl({ ...validVideoEntry, name: "readme.txt" }), null);
  assert.equal(stagedVideoUrl({ ...validVideoEntry, name: "readme.txt" }, { poster: true }), null);
  assert.equal(stagedVideoUrl({ name: "demo.webm", staged: { id: "bad", index: 0, entries: 1 } }), null);
  assert.equal(stagedVideoUrl({ name: "demo.webm", staged: { id: validVideoEntry.staged.id, index: 16, entries: 1 } }), null);
  assert.equal(stagedVideoUrl({ name: "demo.webm", staged: { id: validVideoEntry.staged.id, index: 0, entries: 2 } }), null);

  // 7. r45-10-8 (7a26a3361641)：ui/datetime.js::stepCalendarMonth
  assert.deepEqual(stepCalendarMonth(2026, 0, -1), { year: 2025, month: 11 });
  assert.deepEqual(stepCalendarMonth(2026, 11, 1), { year: 2027, month: 0 });
  assert.deepEqual(stepCalendarMonth(2026, 5, -1), { year: 2026, month: 4 });
  assert.deepEqual(stepCalendarMonth(2026, 5, 1), { year: 2026, month: 6 });
  assert.deepEqual(stepCalendarMonth(2026, 0, -13), { year: 2024, month: 11 });
  assert.deepEqual(stepCalendarMonth(2026, 10, 14), { year: 2028, month: 0 });

  // 8. 真实 ESM 加载需要最小 document/window 环境的模块（零 mockModules）：
  //    r45-10-2 (3b9088726a4f) selectReaderBatchCloseTabs、
  //    r45-10-3 (d6206c9d6944 + 5969f6f20966) buildOpenInMenuChoices、
  //    r45-10-6 (4fea9eb50a47) applyLoadedBuiltinThemes、
  //    r45-10-8 (53761d76540c) matchesRenderedMessageItem
  const noop = () => {};
  const makeNode = (tag = "div") => ({
    tagName: String(tag).toUpperCase(),
    style: { setProperty: noop, removeProperty: noop, getPropertyValue: () => "" },
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    dataset: {},
    children: [],
    setAttribute: noop,
    removeAttribute: noop,
    getAttribute: () => null,
    addEventListener: noop,
    removeEventListener: noop,
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const minimalDoc = {
    documentElement: makeNode("html"),
    body: makeNode("body"),
    hidden: false,
    addEventListener: noop,
    removeEventListener: noop,
    createElement: makeNode,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const minimalWin = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    location: { origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
  };
  await withHarnessMocks(
    {},
    async loader => {
      // r45-10-2 (3b9088726a4f)：selectReaderBatchCloseTabs
      const { selectReaderBatchCloseTabs } = await loader.importModule("session-tools/reader-tabs.js");
      const tabKeys = ["a", "b", "c", "d"];
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "b", "others"), ["a", "c", "d"]);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "c", "left"), ["a", "b"]);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "a", "left"), []);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "b", "right"), ["c", "d"]);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "d", "right"), []);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "missing", "left"), []);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "missing", "right"), []);
      assert.deepEqual(selectReaderBatchCloseTabs(tabKeys, "b", "unknown"), []);

      // r45-10-3 (d6206c9d6944 + 5969f6f20966)：buildOpenInMenuChoices
      const { buildOpenInMenuChoices } = await loader.importModule("features/session/open-in.js");
      assert.deepEqual(buildOpenInMenuChoices([], noop), [{ label: "未检测到可用应用", disabled: true }]);
      const selected = [];
      const choices = buildOpenInMenuChoices(
        [
          { target: "vscode", label: "VS Code", icon: "data:image/png;base64,AA==" },
          { target: "fileManager", label: "资源管理器" },
        ],
        target => selected.push(target.target),
      );
      assert.equal(choices.length, 2);
      assert.equal(choices[0].value, "vscode");
      assert.equal(choices[0].label, "VS Code");
      assert.equal(choices[0].iconKey, "data:image/png;base64,AA==");
      assert.equal(choices[1].iconKey, "");
      assert.ok(choices[0].renderIcon());
      choices[0].action();
      choices[1].action();
      assert.deepEqual(selected, ["vscode", "fileManager"]);

      // r45-10-6 (4fea9eb50a47)：applyLoadedBuiltinThemes
      const themeMod = await loader.importModule("features/appearance/theme.js");
      const { applyLoadedBuiltinThemes } = await loader.importModule("features/appearance/apply.js");
      let controlSyncCount = 0;
      themeMod.setSyncAppearanceThemeControls(() => {
        controlSyncCount++;
      });
      assert.equal(applyLoadedBuiltinThemes(null), false);
      assert.equal(applyLoadedBuiltinThemes({ ok: false }), false);
      assert.equal(controlSyncCount, 0);
      assert.equal(applyLoadedBuiltinThemes({ ok: true, failed: ["theme-a"] }), true);
      assert.equal(controlSyncCount, 1);
      assert.equal(applyLoadedBuiltinThemes({ ok: true, failed: [] }), true);
      assert.equal(controlSyncCount, 2);
      assert.ok(minimalDoc.documentElement.dataset.theme === "light" || minimalDoc.documentElement.dataset.theme === "dark");

      // r45-10-8 (53761d76540c)：matchesRenderedMessageItem
      const { matchesRenderedMessageItem } = await loader.importModule("features/messages/media-state.js");
      assert.equal(matchesRenderedMessageItem({ id: "item-1" }, "item-1", "turn-9", "turn-9:item-1"), true);
      assert.equal(matchesRenderedMessageItem({ id: "item-1" }, "item-2", "turn-9", "turn-9:item-1"), false);
      assert.equal(matchesRenderedMessageItem({ id: "item-1" }, "item-1", "turn-9", "turn-8:item-1"), false);
      assert.equal(matchesRenderedMessageItem({ id: "item-1" }, "item-1", "turn-9", "turn-9:item-2"), false);
      assert.equal(matchesRenderedMessageItem(null, "item-1", "turn-9", "turn-9:item-1"), false);
    },
    { globals: { document: minimalDoc, window: minimalWin } },
  );
});

test("ARCH-R45 r45-pack-14：replaceApprovalRequests 分区替换、canonicalImageMime 别名归一化与 filterModelUltraReasoningEfforts 选项矩阵", async () => {
  // r45-14-1 (c2e130ad2de4)：replaceApprovalRequests
  const noop = () => {};
  const minimalDoc = {
    documentElement: { dataset: {}, style: { setProperty: noop }, classList: { add: noop, remove: noop, toggle: noop } },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: noop,
    removeEventListener: noop,
  };
  const minimalWin = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    location: { origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
  };
  await withHarnessMocks(
    {},
    async loader => {
      const { replaceApprovalRequests } = await loader.importModule("features/approval-state.js");
      const b1 = { id: "b1", method: "item/commandExecution/requestApproval" };
      const b2 = { id: "b2", method: "item/fileChange/requestApproval" };
      const a1 = { id: "a1", method: "remote/requestUserInputAsync" };
      const a2 = { id: "a2", method: "remote/requestUserInputAsync" };
      const cases = [
        { initial: [b1, a1], incoming: [b2, a2], partition: "blocking", expected: [b2, a1] },
        { initial: [b1, a1], incoming: [b2, a2], partition: "async", expected: [b1, a2] },
        { initial: undefined, incoming: [b1, a1], partition: "blocking", expected: [b1] },
        { initial: undefined, incoming: [b1, a1], partition: "async", expected: [a1] },
        { initial: [b1, a1], incoming: [], partition: "blocking", expected: [a1] },
        { initial: [b1, a1], incoming: [], partition: "async", expected: [b1] },
      ];
      for (const { initial, incoming, partition, expected } of cases) {
        const target = initial === undefined ? {} : { requests: [...initial] };
        replaceApprovalRequests(target, incoming, partition);
        assert.deepEqual(target.requests, expected);
      }
    },
    { globals: { document: minimalDoc, window: minimalWin } },
  );

  // r45-14-3 (4d318fa7dc81)：canonicalImageMime
  const mimeCases = [
    ["image/jpg", "image/jpeg"],
    ["IMAGE/PJPEG; charset=utf-8", "image/jpeg"],
    [" image/jfif ", "image/jpeg"],
    ["image/apng", "image/png"],
    ["image/x-png", "image/png"],
    ["image/x-ms-bmp", "image/bmp"],
    ["image/x-bmp", "image/bmp"],
    ["image/vnd.microsoft.icon", "image/x-icon"],
    ["image/webp; quality=80", "image/webp"],
    ["", ""],
    [null, ""],
    [undefined, ""],
  ];
  for (const [input, expected] of mimeCases) {
    assert.equal(canonicalImageMime(input), expected);
  }

  // r45-14-5 (25357cd14235)：filterModelUltraReasoningEfforts
  const sampleModels = [
    {
      id: "m1",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, null],
    },
    {
      id: "m2",
      supportedReasoningEfforts: undefined,
    },
  ];
  const ultraCases = [
    {
      options: undefined,
      expectedEfforts: [[{ reasoningEffort: "high" }, null], undefined],
    },
    {
      options: { allowUltra: false, defaultEmptyArray: true },
      expectedEfforts: [[{ reasoningEffort: "high" }, null], []],
    },
    {
      options: { allowUltra: true, defaultEmptyArray: true },
      expectedEfforts: [[{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, null], []],
    },
    {
      options: { allowUltra: true, defaultEmptyArray: false },
      expectedEfforts: [[{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, null], undefined],
    },
  ];
  for (const { options, expectedEfforts } of ultraCases) {
    const filtered = filterModelUltraReasoningEfforts(sampleModels, options);
    assert.deepEqual(
      filtered.map(model => model.supportedReasoningEfforts),
      expectedEfforts,
    );
  }
  assert.deepEqual(filterModelUltraReasoningEfforts(null), []);
});

test("action-guards：发送、排队与运行中引导共用忙碌/设置保存/附件/回执门禁顺序一致", () => {
  const base = { hasThread: true, hasDraft: true, running: true };
  const cases = [
    {
      fn: canSteerRunningTurn,
      patch: { permissionsSaving: true, fastSaving: true, attachmentsLoading: true },
      expectedCode: ACTION_GUARD_CODES.ALLOWED,
    },
    {
      fn: canSteerRunningTurn,
      patch: { busySending: true, busyStopping: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.BUSY,
    },
    {
      fn: canSteerRunningTurn,
      patch: { busyStopping: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.STOPPING,
    },
    {
      fn: canSteerRunningTurn,
      patch: { attachmentsLoading: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.PENDING_RECEIPT,
    },
    {
      fn: canQueueMessage,
      patch: { permissionsSaving: true, fastSaving: true },
      expectedCode: ACTION_GUARD_CODES.ALLOWED,
    },
    {
      fn: canQueueMessage,
      patch: { permissionsSaving: true, attachmentsLoading: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.ATTACHMENTS_LOADING,
    },
    {
      fn: canQueueMessage,
      patch: { pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.PENDING_RECEIPT,
    },
    {
      fn: canSendMessage,
      patch: { permissionsSaving: true, fastSaving: true, attachmentsLoading: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.PERMISSIONS_SAVING,
    },
    {
      fn: canSendMessage,
      patch: { fastSaving: true, attachmentsLoading: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.FAST_SAVING,
    },
    {
      fn: canSendMessage,
      patch: { attachmentsLoading: true, pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.ATTACHMENTS_LOADING,
    },
    {
      fn: canSendMessage,
      patch: { pendingReceipt: true },
      expectedCode: ACTION_GUARD_CODES.PENDING_RECEIPT,
    },
  ];
  for (const { fn, patch, expectedCode } of cases) {
    assert.equal(fn({ ...base, ...patch }).code, expectedCode);
  }
});

test("[ARCH-R45] format.js::maskAccountEmail 表驱动边界校验", () => {
  const cases = [
    ["alice@example.com", "ali***@example.com"],
    ["  bob@corp.io  ", "bob***@corp.io"],
    ["ab@x.cn", "ab***@x.cn"],
    ["@domain.test", "***@domain.test"],
    ["a@b@domain.test", "a@b***@domain.test"],
    ["😀😁😂😃@emoji.dev", "😀😁😂***@emoji.dev"],
    ["plain-account", "plain-account"],
    ["  ", ""],
    [null, ""],
    [undefined, ""],
    [12345, ""],
  ];
  for (const [input, expected] of cases) {
    assert.equal(maskAccountEmail(input), expected);
  }
});

test("[ARCH-R45] format.js::formatByteSize 表驱动参数矩阵与边界校验", () => {
  const desktopOpts = { units: ["B", "KB", "MB"], kiloDecimals: 1 };
  const scheduledOpts = { units: ["B", "KiB"] };
  const cases = [
    [0, undefined, "0 B"],
    [-16, undefined, "0 B"],
    [Number.NaN, undefined, "0 B"],
    [Number.POSITIVE_INFINITY, undefined, "0 B"],
    [null, undefined, "0 B"],
    [512, undefined, "512 B"],
    [512.6, undefined, "513 B"],
    [1024, undefined, "1.0 KiB"],
    [2048, undefined, "2.0 KiB"],
    [9.9 * 1024, undefined, "9.9 KiB"],
    [10 * 1024, undefined, "10 KiB"],
    [24 * 1024, undefined, "24 KiB"],
    [2 * 1024 * 1024, undefined, "2.0 MiB"],
    [0, desktopOpts, "0 B"],
    [-1, desktopOpts, "0 B"],
    [512.4, desktopOpts, "512 B"],
    [1536, desktopOpts, "1.5 KB"],
    [15 * 1024, desktopOpts, "15.0 KB"],
    [44 * 1024 * 1024, desktopOpts, "44.0 MB"],
    [0, scheduledOpts, "0 B"],
    [1023, scheduledOpts, "1023 B"],
    [1536, scheduledOpts, "1.5 KiB"],
    [10 * 1024, scheduledOpts, "10 KiB"],
    [128 * 1024, scheduledOpts, "128 KiB"],
    [2 * 1024 * 1024, scheduledOpts, "2048 KiB"],
  ];
  for (const [bytes, options, expected] of cases) {
    assert.equal(formatByteSize(bytes, options), expected);
  }
});

test("[ARCH-R45] format.js::normalizeUnixTimestampMs 表驱动秒/毫秒/非法值与 fallback 校验", () => {
  const cases = [
    [1_700_000_000, undefined, 1_700_000_000_000],
    [99_999_999_999, undefined, 99_999_999_999_000],
    [100_000_000_000, undefined, 100_000_000_000],
    [1_700_000_000_123, undefined, 1_700_000_000_123],
    [0, undefined, null],
    [-10, undefined, null],
    [Number.NaN, undefined, null],
    [Number.POSITIVE_INFINITY, undefined, null],
    ["1700000000", undefined, null],
    [null, undefined, null],
    [undefined, undefined, null],
    [0, 0, 0],
    [-5, 0, 0],
    [Number.NaN, 0, 0],
    [null, 0, 0],
    [1_700_000_000, 0, 1_700_000_000_000],
    [1_700_000_000_123, 0, 1_700_000_000_123],
  ];
  for (const [input, fallback, expected] of cases) {
    assert.equal(fallback === undefined ? normalizeUnixTimestampMs(input) : normalizeUnixTimestampMs(input, fallback), expected);
  }
});

test("[ARCH-R45] format.js::escapeHtml 表驱动边界校验", () => {
  const cases = [
    ["", ""],
    [null, ""],
    [undefined, ""],
    [0, "0"],
    [42, "42"],
    [false, "false"],
    ["plain text", "plain text"],
    [`&<>"'`, "&amp;&lt;&gt;&quot;&#39;"],
    [`<a href="x" title='y'>a & b</a>`, "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;a &amp; b&lt;/a&gt;"],
    ["中文 & 😀 <tag>", "中文 &amp; 😀 &lt;tag&gt;"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(escapeHtml(input), expected);
  }
});

test("[ARCH-R45] background-tasks.js::normalizeBackgroundTaskKind 表驱动参数矩阵与边界校验", () => {
  const objCapOpts = { allowSubagent: true, matchCommand: true };
  const cases = [
    ["shell", undefined, "shell"],
    ["  LOCAL_BASH  ", undefined, "shell"],
    ["command", undefined, "task"],
    ["background_command", undefined, "task"],
    ["monitor", undefined, "monitor"],
    ["file_monitor", undefined, "monitor"],
    ["agent", undefined, "agent"],
    ["subagent", undefined, "agent"],
    ["subagent_child", undefined, "agent"],
    ["other", undefined, "task"],
    ["", undefined, "task"],
    [null, undefined, "task"],
    [undefined, undefined, "task"],
    [123, undefined, "task"],
    ["subagent", { allowSubagent: true }, "subagent"],
    ["  SubAgent  ", { allowSubagent: true }, "subagent"],
    ["subagent_child", { allowSubagent: true }, "agent"],
    ["command", { allowSubagent: true }, "task"],
    ["command", { matchCommand: true }, "shell"],
    ["background_command", { matchCommand: true }, "shell"],
    ["subagent", { matchCommand: true }, "agent"],
    ["subagent", objCapOpts, "subagent"],
    ["  SubAgent  ", objCapOpts, "subagent"],
    ["subagent_child", objCapOpts, "agent"],
    ["command", objCapOpts, "shell"],
    ["shell_command", objCapOpts, "shell"],
    ["BASH", objCapOpts, "shell"],
    ["monitor", objCapOpts, "monitor"],
    ["agent", objCapOpts, "agent"],
    [null, objCapOpts, "task"],
  ];
  for (const [input, options, expected] of cases) {
    assert.equal(options === undefined ? normalizeBackgroundTaskKind(input) : normalizeBackgroundTaskKind(input, options), expected);
  }
});

test("[ARCH-R45] queue/state.js::isQueuePaneBusy 表驱动覆盖 isSide 布尔、闭包调用与空值防御", async () => {
  await withHarnessMocks(mockModules(["platform", "coreActions", "paneRegistry", "fileMentions", "promptEditor", "pendingState", "model"]), async loader => {
    const { isQueuePaneBusy } = await loader.importModule("features/queue/state.js");
    const cases = [
      {
        name: "主窗格 isSide=false 走 getBusy() 为 true 且不查 receiptActivity",
        input: { isSide: false, pane: { composer: { state: { sending: false } } }, threadId: "t-1" },
        busyVal: true,
        activity: { busy: false },
        expected: true,
        expectReceiptCalls: 0,
      },
      {
        name: "主窗格 isSide=false 走 getBusy() 为 false（忽略侧栏 sending/activity）",
        input: { isSide: false, pane: { composer: { state: { sending: true } } }, threadId: "t-1" },
        busyVal: false,
        activity: { busy: true },
        expected: false,
        expectReceiptCalls: 0,
      },
      {
        name: "侧栏发送中 sending=true 短路返回 true",
        input: { isSide: true, pane: { composer: { state: { sending: true } } }, threadId: "t-1" },
        busyVal: false,
        activity: { busy: false },
        expected: true,
        expectReceiptCalls: 0,
      },
      {
        name: "侧栏未发送但 threadId 存在活动回执 busy=true 返回 true",
        input: { isSide: true, pane: { composer: { state: { sending: false } } }, threadId: "t-2" },
        busyVal: false,
        activity: { busy: true },
        expected: true,
        expectReceiptCalls: 1,
      },
      {
        name: "侧栏 pane 为 null 且 threadId 为空时不触发 receiptActivityForThread",
        input: { isSide: true, pane: null, threadId: "" },
        busyVal: true,
        activity: { busy: true },
        expected: false,
        expectReceiptCalls: 0,
      },
      {
        name: "侧栏无发送且无活动回执返回 false",
        input: { isSide: true, pane: null, threadId: "t-3" },
        busyVal: true,
        activity: null,
        expected: false,
        expectReceiptCalls: 1,
      },
    ];
    for (const row of cases) {
      let receiptCalls = 0;
      const actual = isQueuePaneBusy({
        ...row.input,
        getBusy: () => row.busyVal,
        receiptActivityForThread: tid => {
          receiptCalls++;
          assert.equal(tid, row.input.threadId);
          return row.activity;
        },
      });
      assert.equal(actual, row.expected, row.name);
      assert.equal(receiptCalls, row.expectReceiptCalls, `${row.name}（receiptActivity 调用次数）`);
    }
  });
});

test("[ARCH-R45 单元测试] ui/dom.js::bindLongPressPointerGesture 表驱动覆盖触发过滤、位移/取消抑制、滚动取消与长按打开", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const cases = [
    {
      name: "session-files 模式：位移 >10px 取消不抑制点击，滚动取消并清理 activePressCleanups",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      suppressedUntilKey: "workspaceFileClickSuppressedUntil",
      touchOrPenOnly: true,
      action: "move-cancel",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "markdown 模式：位移 >10px 取消抑制点击 1200ms",
      suppressClickOnCancel: true,
      cancelOnScroll: false,
      suppressedUntilKey: "localFileClickSuppressedUntil",
      touchOrPenOnly: false,
      action: "move-cancel",
      expectSuppressed: true,
      expectOpened: false,
    },
    {
      name: "session-files 模式：pointercancel 不抑制点击",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      suppressedUntilKey: "workspaceFileClickSuppressedUntil",
      touchOrPenOnly: true,
      action: "pointercancel",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "markdown 模式：pointercancel 抑制点击",
      suppressClickOnCancel: true,
      cancelOnScroll: false,
      suppressedUntilKey: "localFileClickSuppressedUntil",
      touchOrPenOnly: false,
      action: "pointercancel",
      expectSuppressed: true,
      expectOpened: false,
    },
    {
      name: "session-files 模式：mouse 按下被 canTrigger 拦截",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      suppressedUntilKey: "workspaceFileClickSuppressedUntil",
      touchOrPenOnly: true,
      pointerType: "mouse",
      action: "hold",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "长按满 500ms 触发 onLongPress、写入抑制时间戳并在 pointerup 阻断合成点击",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      suppressedUntilKey: "workspaceFileClickSuppressedUntil",
      touchOrPenOnly: true,
      action: "hold",
      expectSuppressed: true,
      expectOpened: true,
    },
    {
      name: "canOpen 返回 false 时到期自动取消且不触发 onLongPress",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      suppressedUntilKey: "workspaceFileClickSuppressedUntil",
      touchOrPenOnly: true,
      canOpen: false,
      action: "hold",
      expectSuppressed: false,
      expectOpened: false,
    },
  ];

  for (const row of cases) {
    const handlers = new Map();
    const target = {
      isConnected: true,
      dataset: {},
      addEventListener(type, fn) {
        handlers.set(type, fn);
      },
    };
    const activePressCleanups = new Set();
    let openedPayload = null;
    let started = 0;
    const ctrl = bindLongPressPointerGesture(target, {
      suppressedUntilKey: row.suppressedUntilKey,
      suppressClickOnCancel: row.suppressClickOnCancel,
      cancelOnScroll: row.cancelOnScroll,
      activePressCleanups,
      canTrigger: row.touchOrPenOnly ? e => e.isPrimary !== false && e.button === 0 && ["touch", "pen"].includes(e.pointerType) : undefined,
      canOpen: row.canOpen === false ? () => false : undefined,
      onPressStart() {
        started++;
      },
      onLongPress(payload) {
        openedPayload = payload;
      },
    });
    handlers.get("pointerdown")({
      pointerId: 1,
      button: 0,
      isPrimary: true,
      pointerType: row.pointerType || "touch",
      clientX: 10,
      clientY: 20,
      preventDefault() {},
    });
    if (row.action === "move-cancel") {
      handlers.get("pointermove")({ pointerId: 1, clientX: 25, clientY: 20 });
      t.mock.timers.tick(600);
    } else if (row.action === "pointercancel") {
      handlers.get("pointercancel")({ pointerId: 1 });
      t.mock.timers.tick(600);
    } else if (row.action === "hold") {
      t.mock.timers.tick(500);
      let prevented = false;
      let stopped = false;
      handlers.get("pointerup")({
        pointerId: 1,
        preventDefault() {
          prevented = true;
        },
        stopImmediatePropagation() {
          stopped = true;
        },
      });
      assert.equal(prevented, row.expectOpened, `${row.name}（pointerup preventDefault）`);
      assert.equal(stopped, row.expectOpened, `${row.name}（pointerup stopImmediatePropagation）`);
    }
    assert.equal(Boolean(openedPayload), row.expectOpened, row.name);
    assert.equal(Boolean(target.dataset[row.suppressedUntilKey]), row.expectSuppressed, `${row.name}（dataset 抑制标记）`);
    assert.equal(ctrl.wasRecentlyOpened(), row.expectOpened, `${row.name}（wasRecentlyOpened）`);
    assert.equal(activePressCleanups.size, 0, `${row.name}（清理集合归零）`);
    if (row.pointerType === "mouse" && row.touchOrPenOnly) {
      assert.equal(started, 0, `${row.name}（不应触发 onPressStart）`);
    }
  }
});

test("[ARCH-R45 单元测试] skill-path.js::isCodexPayloadSkill 表驱动覆盖空路径、命令型 Skill 与三后端边界", () => {
  const cases = [
    { name: "null 拒绝", input: null, expected: false },
    { name: "undefined path 拒绝", input: { name: "demo" }, expected: false },
    { name: "null path 拒绝", input: { name: "demo", path: null }, expected: false },
    { name: "纯空白 path 拒绝", input: { name: "demo", path: "   " }, expected: false },
    { name: "有效 Codex 路径放行", input: { name: "demo", path: "E:/repo/demo/SKILL.md" }, expected: true },
    { name: "显式 codex backend 放行", input: { name: "demo", path: "/skills/demo/SKILL.md", backend: "codex" }, expected: true },
    { name: "claude-skill 命令路径拒绝", input: { name: "review", path: "claude-skill:review" }, expected: false },
    { name: "antigravity-skill 命令路径拒绝", input: { name: "plan", path: "antigravity-skill:plan" }, expected: false },
    { name: "claude backend 即使带真实路径也拒绝", input: { name: "demo", path: "/skills/demo/SKILL.md", backend: "claude" }, expected: false },
    { name: "antigravity backend 即使带真实路径也拒绝", input: { name: "demo", path: "/skills/demo/SKILL.md", backend: "antigravity" }, expected: false },
  ];
  for (const row of cases) {
    assert.equal(isCodexPayloadSkill(row.input), row.expected, row.name);
  }
});

test("[ARCH-R45 单元测试] ui/select.js::renderSelectIconLabel 表驱动覆盖选中态、空态与 showChevron 分支", async () => {
  await withHarnessMocks(
    mockModules([], {
      dom: { element: (tag, className, text) => ({ tag, className, text }) },
      icons: { icon: name => ({ icon: name }) },
    }),
    async loader => {
      const { renderSelectIconLabel } = await loader.importModule("ui/select.js");
      const cases = [
        {
          name: "已选项目 + showChevron=false（composer-dom 口径）",
          selected: { value: "p-1", label: "Elves" },
          opts: { iconName: "folder", emptyLabel: "不在项目中工作" },
          expected: [{ icon: "folder" }, { tag: "span", className: "select-label", text: "Elves" }],
        },
        {
          name: "已选项目 + showChevron=true（scheduled-tasks 口径）",
          selected: { value: "p-1", label: "Elves" },
          opts: { iconName: "folder", emptyLabel: "不在项目中工作", showChevron: true },
          expected: [{ icon: "folder" }, { tag: "span", className: "select-label", text: "Elves" }, { icon: "chevron" }],
        },
        {
          name: "未选项目 null + showChevron=false",
          selected: null,
          opts: { iconName: "folder", emptyLabel: "不在项目中工作" },
          expected: [{ tag: "span", className: "select-label", text: "不在项目中工作" }],
        },
        {
          name: "未选项目空 value + showChevron=true",
          selected: { value: "", label: "" },
          opts: { iconName: "folder", emptyLabel: "不在项目中工作", showChevron: true },
          expected: [{ tag: "span", className: "select-label", text: "不在项目中工作" }, { icon: "chevron" }],
        },
      ];
      for (const row of cases) {
        assert.deepEqual(renderSelectIconLabel(row.selected, row.opts), row.expected, row.name);
      }
    },
  );
});

test("[ARCH-R45 单元测试] skill-catalog.js::catalogWithinMaxAge 表驱动覆盖有效窗口、到期边界与非有限正数 loadedAt", async () => {
  await withHarnessMocks(mockModules(["dom", "icons", "paneRegistry", "coreState"]), async loader => {
    const { catalogCacheMs, catalogFallbackMs, catalogWithinMaxAge } = await loader.importModule("features/composer/skill-catalog.js");
    const realNow = Date.now;
    const fixedNow = 1_700_000_000_000;
    Date.now = () => fixedNow;
    try {
      const cases = [
        { name: "刚加载满足 catalogCacheMs", value: { loadedAt: fixedNow }, maxAgeMs: catalogCacheMs, expected: true },
        { name: "catalogCacheMs 临界前 1ms 有效", value: { loadedAt: fixedNow - catalogCacheMs + 1 }, maxAgeMs: catalogCacheMs, expected: true },
        { name: "刚好达到 catalogCacheMs 失效", value: { loadedAt: fixedNow - catalogCacheMs }, maxAgeMs: catalogCacheMs, expected: false },
        {
          name: "超过 catalogCacheMs 但仍在 catalogFallbackMs 内",
          value: { loadedAt: fixedNow - catalogCacheMs - 1000 },
          maxAgeMs: catalogFallbackMs,
          expected: true,
        },
        { name: "刚好达到 catalogFallbackMs 失效", value: { loadedAt: fixedNow - catalogFallbackMs }, maxAgeMs: catalogFallbackMs, expected: false },
        { name: "未来时间戳拒绝", value: { loadedAt: fixedNow + 1 }, maxAgeMs: catalogFallbackMs, expected: false },
        { name: "loadedAt=0 拒绝", value: { loadedAt: 0 }, maxAgeMs: catalogCacheMs, expected: false },
        { name: "负数 loadedAt 拒绝", value: { loadedAt: -100 }, maxAgeMs: catalogFallbackMs, expected: false },
        { name: "非数字或 NaN/null 拒绝", value: { loadedAt: Number.NaN }, maxAgeMs: catalogFallbackMs, expected: false },
        { name: "字符串数字拒绝", value: { loadedAt: String(fixedNow - 10) }, maxAgeMs: catalogCacheMs, expected: false },
        { name: "空值 value 拒绝", value: null, maxAgeMs: catalogCacheMs, expected: false },
        { name: "非正 maxAgeMs 拒绝", value: { loadedAt: fixedNow - 10 }, maxAgeMs: 0, expected: false },
      ];
      for (const row of cases) {
        assert.equal(catalogWithinMaxAge(row.value, row.maxAgeMs), row.expected, row.name);
      }
    } finally {
      Date.now = realNow;
    }
  });
});

test("[ARCH-R45 单元测试] creation-state.js::buildWorkspaceProjectOptions 表驱动覆盖 footer/header 位置、过滤兜底与已保存缺失项", async () => {
  await withHarnessMocks(mockModules(["paneRegistry", "coreState"]), async loader => {
    const { buildWorkspaceProjectOptions } = await loader.importModule("features/composer/creation-state.js");
    const projects = [
      null,
      { id: "", name: "缺ID" },
      { id: "p-syn", name: "同名", roots: ["E:/tmp"], synthetic: true },
      { id: "p-1", name: "同名", roots: ["E:/repo/1"] },
      { id: "p-2", name: "同名", cwd: "E:/repo/2" },
      { id: "p-noname", name: "", roots: ["E:/repo/noname"] },
    ];
    const cases = [
      {
        name: "默认 footer 模式（新建会话）",
        input: projects,
        opts: undefined,
        expectedValues: ["p-1", "p-2", "p-noname", ""],
        expectedNoneIndex: 3,
        expectedNoneKey: "footer",
        expectedNoNameLabel: "p-noname",
        expectedDupDescriptions: ["E:/repo/1", "E:/repo/2", ""],
      },
      {
        name: "header 模式 + 缺失已保存项目兜底（定时任务）",
        input: projects,
        opts: { nonePosition: "header", selectedId: "p-missing" },
        expectedValues: ["", "p-1", "p-2", "p-noname", "p-missing"],
        expectedNoneIndex: 0,
        expectedNoneKey: "header",
        expectedNoNameLabel: "p-noname",
        expectedDupDescriptions: ["E:/repo/1", "E:/repo/2", ""],
      },
      {
        name: "header 模式 + 已存在项目不重复追加",
        input: projects,
        opts: { nonePosition: "header", selectedId: "p-1" },
        expectedValues: ["", "p-1", "p-2", "p-noname"],
        expectedNoneIndex: 0,
        expectedNoneKey: "header",
        expectedNoNameLabel: "p-noname",
        expectedDupDescriptions: ["E:/repo/1", "E:/repo/2", ""],
      },
      {
        name: "非数组输入安全返回空项目列表",
        input: null,
        opts: { nonePosition: "header" },
        expectedValues: [""],
        expectedNoneIndex: 0,
        expectedNoneKey: "header",
        expectedNoNameLabel: null,
        expectedDupDescriptions: [],
      },
    ];
    for (const row of cases) {
      const result = buildWorkspaceProjectOptions(row.input, row.opts);
      assert.deepEqual(
        result.map(item => item.value),
        row.expectedValues,
        `${row.name}（选项顺序与过滤）`,
      );
      const noneOption = result[row.expectedNoneIndex];
      assert.equal(noneOption.label, "不在项目中工作", `${row.name}（无项目文案）`);
      assert.equal(noneOption[row.expectedNoneKey], true, `${row.name}（${row.expectedNoneKey} 标记）`);
      if (row.expectedNoNameLabel) {
        const noName = result.find(item => item.value === "p-noname");
        assert.equal(noName.label, row.expectedNoNameLabel, `${row.name}（label 兜底 id）`);
        assert.equal(noName.title, row.expectedNoNameLabel, `${row.name}（title 兜底 id）`);
        assert.equal(noName.searchLabelOnly, true, `${row.name}（仅按项目名搜索）`);
        assert.deepEqual(
          ["p-1", "p-2", "p-noname"].map(id => result.find(item => item.value === id).description),
          row.expectedDupDescriptions,
          `${row.name}（重名路径描述）`,
        );
      }
      if (row.opts?.selectedId === "p-missing") {
        const missing = result.at(-1);
        assert.equal(missing.label, "p-missing（已保存项目）");
        assert.equal(missing.title, "p-missing（已保存项目）");
        assert.equal(missing.searchLabelOnly, true);
      }
    }
  });
});
