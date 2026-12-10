// ARCH-003 核心状态原语与集中式操作门禁行为单测：
// 覆盖 assets/harness/core/store.js、assets/harness/core/state.js、assets/harness/core/action-guards.js
// 以及 features/composer/（composer-rules.js、scheduled-message.js、composer.js、session-aux-controller.js、session-send-controller.js）
// 的真实接入、UI-010 三入口门禁一致性与向后兼容契约。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { createStore, shallowEqual } from "../assets/harness/core/store.js";
import {
  ACTION_GUARD_CODES,
  SCHEDULE_MAX_WINDOW_MS,
  canEditLastMessage,
  canForkOrRewind,
  canQueueMessage,
  canScheduleMessage,
  canSendMessage,
  canStartGoal,
  canSteerRunningTurn,
  canStopTurn,
  evaluateComposerGuards,
  normalizeActionGuardSnapshot
} from "../assets/harness/core/action-guards.js";
import {
  buildComposerAddMenuOptions,
  evaluateComposerActionGuards,
  resolveEffectiveSessionSendMode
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
  assert.equal(store.setState(prev => prev), false);
  assert.equal(store.setState(() => undefined), false);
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
    true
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
    (next, prev, ctx) => countHits.push({ next, prev, rev: ctx.revision })
  );

  const viewHits = [];
  const unsubView = store.subscribeSelector(
    s => ({ filter: s.filter, size: s.tags.length }),
    (next, prev) => viewHits.push({ next, prev }),
    { equals: shallowEqual, fireImmediately: true }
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

// ---------------------------------------------------------------------------
// 2. core/action-guards.js 集中式操作门禁矩阵
// ---------------------------------------------------------------------------

test("core/action-guards：正常空闲态组合矩阵与 evaluateComposerGuards 一致性", () => {
  const snapshot = {
    connected: true,
    hasThread: true,
    hasDraft: true,
    backend: "codex"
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
    { name: "删除锁定", patch: { deleting: true }, expectedCode: ACTION_GUARD_CODES.DELETING }
  ];

  for (const { name, patch, expectedCode } of hardLocks) {
    const guards = evaluateComposerGuards({
      connected: true,
      hasThread: true,
      hasDraft: true,
      running: true,
      ...patch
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
    running: true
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
    nowMs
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
    nowMs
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
    hasDraft: true
  });
  assert.equal(scheduledSubmit.allowed, true, "提交未来定时消息不立即消耗额度，必须放行");

  // 场景 D：定时时间非法（过去时间或超过 24 小时）必须被统一拦截
  const pastSchedule = canScheduleMessage({
    hasThread: true,
    scheduledAtMs: nowMs - 1000,
    nowMs
  });
  assert.equal(pastSchedule.allowed, false);
  assert.equal(pastSchedule.code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);

  const tooFarSchedule = canScheduleMessage({
    hasThread: true,
    scheduledAtMs: nowMs + SCHEDULE_MAX_WINDOW_MS + 1,
    nowMs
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
    hasDraft: true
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
    hasDraft: true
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
    hasDraft: true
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
    hasUnfinishedGoal: true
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
    hasUnfinishedGoal: true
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
    running: false
  });
  assert.equal(emptyDraft.send.code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(emptyDraft.queue.code, ACTION_GUARD_CODES.EMPTY_DRAFT);
  assert.equal(emptyDraft.schedule.allowed, true, "无草稿时仍应允许先打开定时时间选择器");
  assert.equal(emptyDraft.editLastMessage.allowed, true);
  assert.equal(emptyDraft.startGoal.allowed, true);
  assert.equal(emptyDraft.forkOrRewind.allowed, true);
  assert.equal(
    canScheduleMessage({ hasThread: true, hasDraft: false, requireDraftForSchedule: true }).code,
    ACTION_GUARD_CODES.EMPTY_DRAFT
  );
  assert.equal(
    canSteerRunningTurn({ hasThread: true, running: true, hasDraft: false }).code,
    ACTION_GUARD_CODES.EMPTY_DRAFT
  );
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
      capabilities: { queue: true, supportsSteering: false, forkThread: true, messageEdit: true }
    },
    draftText: "继续执行"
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
    ownedElsewhere: false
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
      running: true
    }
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
      editingQueued: true
    }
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
      hasUnfinishedGoal: true
    }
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
    localFilesSupported: true
  });
  assert.deepEqual(legacyItems.map(item => item.value), ["schedule", "compact", "goal", "files", "images"]);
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
    serviceSupported: true
  });
  assert.equal(compactRes.effective, "queue");
  assert.equal(compactRes.restricted, true);
  assert.equal(
    compactRes.restrictedReason,
    canSteerRunningTurn({ hasThread: true, running: true, compacting: true, requireDraftForSteer: false }).reason
  );

  const agyPassiveRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { passiveActiveTurnId: "p1", activeTurnId: null },
    serviceSupported: true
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
      requireDraftForSteer: false
    }).reason
  );

  // evaluateComposerActionGuards 桥接返回与 evaluateComposerGuards 一致
  const bridged = evaluateComposerActionGuards({ hasThread: true, hasDraft: true });
  assert.ok(bridged);
  assert.deepEqual(bridged, evaluateComposerGuards({ hasThread: true, hasDraft: true }));
});

// ---------------------------------------------------------------------------
// 4. core/state.js 响应式 coreStateStore 接入与旧 VM 单行 setter 契约
// ---------------------------------------------------------------------------

test("core/state.js：保留全部 7 个单行 setter 与历史单行提取正则兼容，同时真实接入 core/store.js 响应式通道", async () => {
  // 1) 静态核验：7 个既有单行 setter 必须维持原始单行签名，确保历史 VM 辅助的 setter 正则持续 100% 匹配
  const stateSource = await readFile(resolve(import.meta.dirname, "../assets/harness/core/state.js"), "utf8");
  const matchedSetters = new Map();
  for (const match of stateSource.matchAll(/^export function (\w+)\(value\) \{\s*return (\w+) = value;\s*\}$/gm)) {
    matchedSetters.set(match[1], match[2]);
  }
  assert.deepEqual(
    [...matchedSetters.entries()],
    [
      ["setSession", "session"],
      ["setSidebar", "sidebar"],
      ["setConnected", "connected"],
      ["setBusy", "busy"],
      ["setNativeConnectionVersion", "nativeConnectionVersion"],
      ["setPageLeaving", "pageLeaving"],
      ["setStopping", "stopping"]
    ],
    "core/state.js 的 7 个单行 setter 必须原样保留单行签名，防止旧 VM 测试断裂"
  );

  // 2) 通过 harness-esm-loader.mjs 加载真实 core/state.js + core/store.js，验证单调 revision、选择订阅与双向镜像
  await withHarnessMocks(
    {
      "ui/dom.js": { $: () => null }
    },
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      assert.equal(stateMod.getCoreStateRevision(), 0);
      assert.equal(Object.isFrozen(stateMod.getCoreState()), true);
      assert.equal(stateMod.getCoreState().connected, false);
      assert.equal(stateMod.getCoreState().transportConnected, null);
      assert.equal(stateMod.getCoreState().activeRoute, "sessions");

      const allEvents = [];
      const routeHits = [];
      const unsubAll = stateMod.subscribeCoreState((next, prev, ctx) => {
        allEvents.push({ next, prev, ctx });
      });
      const unsubRoute = stateMod.subscribeCoreStateSelector(
        s => s.activeRoute,
        (next, prev, ctx) => routeHits.push({ next, prev, rev: ctx.revision })
      );

      // setTransportConnected 直接实时同步至 coreStateStore
      assert.equal(stateMod.setTransportConnected(true), true);
      assert.equal(stateMod.transportConnected, true);
      assert.equal(stateMod.getCoreState().transportConnected, true);
      assert.equal(stateMod.getCoreStateRevision(), 1);
      assert.equal(routeHits.length, 0, "更新传输层在线态不应误触发 activeRoute 选择器");

      // updateConnectionState 在单事务内合并更新连接态、版本与模块级导出变量
      assert.equal(
        stateMod.updateConnectionState({
          connected: true,
          connecting: false,
          nativeConnectionVersion: 3,
          serverVersion: "0.26.4",
          appVersion: "0.26.4-web"
        }, "ws-open"),
        true
      );
      assert.equal(stateMod.connected, true, "updateConnectionState 必须反向同步既有模块级 connected 导出");
      assert.equal(stateMod.nativeConnectionVersion, 3);
      assert.equal(stateMod.getCoreState().connected, true);
      assert.equal(stateMod.getCoreState().serverVersion, "0.26.4");
      assert.equal(stateMod.getCoreState().appVersion, "0.26.4-web");
      assert.equal(allEvents.at(-1)?.ctx.meta, "ws-open");

      // 既有单行 setter 写入后，通过 syncCoreStateStore 无损收敛镜像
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

      // batchCoreState 合并多次写入为单次订阅通知
      const countBeforeBatch = allEvents.length;
      stateMod.batchCoreState(() => {
        stateMod.syncCoreStateStore({ pageVisible: true }, "b1");
        stateMod.syncCoreStateStore({ activeRoute: "scheduled-tasks" }, "b2");
      });
      assert.equal(allEvents.length, countBeforeBatch + 1);
      assert.equal(stateMod.getCoreState().activeRoute, "scheduled-tasks");
      assert.equal(stateMod.getCoreState().pageVisible, true);

      // resetCoreStateStore 恢复初始化基线快照并归零基础标志
      assert.equal(stateMod.resetCoreStateStore("logout"), true);
      assert.equal(stateMod.connected, false);
      assert.equal(stateMod.transportConnected, null);
      assert.equal(stateMod.busy, false);
      assert.equal(stateMod.getCoreState().activeRoute, "sessions");

      unsubAll();
      unsubRoute();
      assert.equal(stateMod.coreStateStore.getSubscriberCount(), 0);
    },
    { globals: { document: { hidden: false } } }
  );
});

// ---------------------------------------------------------------------------
// 5. 真实模块集成测试：UI-010 定时发送、主/侧弹窗与发送控制器门禁三入口一致性
// ---------------------------------------------------------------------------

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
        const cur = new Set(String(el.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) if (n) cur.add(n);
        el.className = [...cur].join(" ");
      },
      toggle() {},
      contains(name) { return String(el.className || "").split(/\s+/).includes(name); }
    },
    append(...nodes) { el.children.push(...nodes.filter(Boolean)); },
    replaceChildren(...nodes) { el.children = nodes.filter(Boolean); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    focus() {},
    closest() { return null; },
    showModal() { el.open = true; },
    close() { el.open = false; listeners.get("close")?.(); },
    remove() { el.isConnected = false; }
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
    queuedMessages: [
      { id: "q-1", text: "启动flash subagent进行代码审核和修复", paused: true }
    ],
    capabilities: { queue: true, supportsSteering: false, goalComposer: true }
  };

  async function runMainUi010Scenario({
    editingQueued = null,
    editingMsg = null,
    initialGoal = null,
    initialScheduledAt = null
  } = {}, fn) {
    const notices = [];
    let selectedScheduledAt = initialScheduledAt;
    let selectedGoal = initialGoal;
    let dateTimeInvalid = false;

    const mainPrompt = makeMiniEl("div", "prompt-editor");
    mainPrompt.value = "继续";
    const mockDoc = {
      hidden: false,
      activeElement: mainPrompt,
      body: makeMiniEl("body"),
      querySelector: () => null
    };

    const mocks = {
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls, text) => makeMiniEl(tag, cls, text),
        button: (label, ariaLabel, onClick, cls) => Object.assign(makeMiniEl("button", cls, label), { ariaLabel, onClick })
      },
      "ui/button.js": {
        createButton: ({ label, accessibleLabel, onClick }) => Object.assign(makeMiniEl("button", "", label), { ariaLabel: accessibleLabel, onClick })
      },
      "ui/dialog.js": {
        createModalDialog: ({ id, className, onClose }) => {
          const dialog = makeMiniEl("dialog", className);
          if (id) dialog.id = id;
          const bodyEl = makeMiniEl("div");
          const footEl = makeMiniEl("div");
          const titleEl = makeMiniEl("h2");
          const closeBtn = makeMiniEl("button");
          dialog.close = () => { dialog.open = false; onClose?.(); };
          return {
            dialog,
            title: titleEl,
            closeButton: closeBtn,
            body: bodyEl,
            foot: footEl,
            open: () => { dialog.open = true; }
          };
        }
      },
      "ui/datetime.js": {
        closeDateTimePicker: () => {},
        createDateTimePicker: ({ id, className }) => Object.assign(makeMiniEl("input", className), { id }),
        setDateTimeBounds: (el, { min, max }) => { el.min = min; el.max = max; },
        setDateTimeInvalid: (_el, invalid) => { dateTimeInvalid = Boolean(invalid); },
        setDateTimeValue: (el, ms) => { el.value = new Date(ms).toISOString(); }
      },
      "ui/icons.js": { icon: name => makeMiniEl("span", `icon-${name}`) },
      "ui/popup.js": { activePopup: null, closePopup() {}, openPopup() {}, renderPopup() {}, togglePopup() {} },
      "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err: Boolean(err) }) },
      "ui/scroll-follow.js": { nestedVerticalScrollCanConsume: () => false },
      "core/actions.js": { closeComposerMenus() {}, mutate: async () => ({}), renderSidebar() {}, updateComposer() {} },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => ({ id: "main" }),
        getMainPaneAttachments: () => ({ isLoading: () => false, hasAttachments: () => false }),
        getMainPaneComposer: () => ({
          state: {
            selectedGoal,
            selectedScheduledAt,
            sending: false,
            stopping: false,
            quotedReferences: [],
            selectedInlineQuotes: []
          },
          attachments: { isLoading: () => false, hasAttachments: () => false },
          updateComposer() {}
        }),
        getMainPaneRef: key => (key === "prompt" ? mainPrompt : null),
        readMainComposerState: () => ({ selectedGoal, selectedScheduledAt }),
        readMainSessionState: () => ({
          selectedId: agyThread.id,
          selectionVersion: 1,
          selectionToken: "tok-1",
          creating: false,
          thread: agyThread,
          tokenUsageVersion: 0
        })
      },
      "core/state.js": {
        busy: false,
        connected: true,
        nativeConnectionVersion: 1,
        pageLeaving: false,
        session: { device: { id: "dev-ui-010" }, readOnly: false, capabilities: { scheduledMessages: true, sessionSendMode: true } },
        stopping: false
      },
      "core/stores.js": { recoveryStore: { put: async () => {}, remove: async () => {} } },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": { api: async () => ({}), receiptResultState: () => "completed" },
      "features/composer/drafts.js": {
        failedInputRecoveries: new Map(),
        inputDraftEmpty: () => false,
        persistInputDraft: async () => {},
        recoveryGeneration: 1,
        rememberDraft() {},
        snapshotDraft: () => ({ text: mainPrompt.value }),
        storeDraft() {},
        storedDraft: () => ({ text: "" })
      },
      "features/composer/draft-restore.js": { restoreDraft() {} },
      "features/composer/input-content.js": { queuedMessageInputDraft: () => ({ text: "", skills: [] }) },
      "features/composer/prompt-editor.js": {
        ensureScheduledPromptSpacing: () => 0,
        focusPromptEditor() {},
        promptSelection: () => ({ start: 0, end: 0 }),
        resizeComposerInput() {}
      },
      "features/composer/selected-skills.js": { renderSelectedSkills() {} },
      "features/composer/scheduled-state.js": {
        scheduledTimeLabel: () => "今天 17:06",
        setSelectedScheduledAt: value => { selectedScheduledAt = value; }
      },
      "features/composer/metrics.js": {
        composerMetricsContext: () => null,
        composerMetricsHasTurn: () => false,
        composerMetricsLatestTurn: () => null,
        composerMetricsState: null,
        normalizeComposerMetrics: v => v,
        renderComposerMetrics() {},
        resetComposerMetrics() {},
        setComposerMetricsState() {}
      },
      "features/composer/send-state.js": {
        claudeGiveUpDelayMs: 180_000,
        clearPendingFeedbackTimer() {},
        pendingFeedbackReady: () => false,
        setPendingFeedbackTimer() {}
      },
      "features/conversation/pending-state.js": { pending: null, reportMutationError() {} },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => () => {},
        captureReceiptOwner: () => ({}),
        receiptInView: () => false
      },
      "features/conversation/task-plan-scroll.js": { taskPlanScrollHandled: () => false },
      "features/messages/message-edit.js": { editingMessage: editingMsg },
      "features/queue/state.js": { editingQueuedMessage: editingQueued },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("agy-"),
        claudeThreadId: () => false,
        isActiveThread: () => true,
        privateInputScope: () => "scope-ui-010",
        threadReadOnly: () => false
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/session/thread-display.js": { rememberThreadDisplay() {} }
    };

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
          getDateTimeInvalid: () => dateTimeInvalid
        });
      },
      { globals: { document: mockDoc, queueMicrotask: cb => cb() } }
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
      guards: mainGuards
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
        guards: editingGuards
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
    }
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
    capabilities: { queue: true, supportsSteering: false, goalComposer: true }
  };

  const mockDoc = {
    hidden: false,
    body: makeMiniEl("body"),
    querySelector: () => null
  };
  const mockWin = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  };

  await withHarnessMocks(
    {
      "channels.js": { validateRemoteReceipt: r => r },
      "diagnostics.js": { recordDiagnostic() {} },
      "permissions.js": { permissionModeKnown: () => false },
      "platform.js": { isAndroidContainer: () => false },
      "recovery-store.js": { recoveryStorageMessage: () => "" },
      "core/actions.js": {
        applyQueuedSendResult: () => false,
        closeComposerMenus() {},
        loadModels: async () => [],
        loadSidebar: async () => {},
        mutate: async () => ({ ok: true }),
        renderQueueArea() {},
        renderQueuedEditRecoveryControls() {},
        resolvePending: async () => {},
        selectThread: async () => {}
      },
      "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
      "core/pane-registry.js": { readMainSessionState: () => ({ selectionToken: "tok-side" }) },
      "core/state.js": {
        connected: true,
        nativeConnectionVersion: 1,
        pageLeaving: false,
        session: {
          device: { id: "dev-side-ui010" },
          readOnly: false,
          capabilities: { scheduledMessages: true, sessionSendMode: true, goalComposer: true }
        }
      },
      "core/stores.js": { recoveryStore: { put: async () => {}, remove: async () => {} } },
      "core/util.js": { randomId: () => "rand-ui010" },
      "ui/button.js": {
        createButton: ({ label, accessibleLabel, onClick }) => Object.assign(makeMiniEl("button", "", label), { ariaLabel: accessibleLabel, onClick })
      },
      "ui/datetime.js": {
        closeDateTimePicker() {},
        createDateTimePicker: ({ className }) => makeMiniEl("input", className),
        setDateTimeBounds(el, { min, max }) { el.min = min; el.max = max; },
        setDateTimeInvalid() {},
        setDateTimeValue(el, ms) { el.value = new Date(ms).toISOString(); }
      },
      "ui/dialog.js": {
        confirmAction: async () => true,
        createModalDialog: ({ className, onClose }) => {
          const dialog = makeMiniEl("dialog", className);
          dialog.close = () => { dialog.open = false; onClose?.(); };
          return { dialog, body: makeMiniEl("div"), foot: makeMiniEl("div"), open: () => { dialog.open = true; } };
        }
      },
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls, text) => makeMiniEl(tag, cls, text),
        button: (label, ariaLabel, onClick, cls) => Object.assign(makeMiniEl("button", cls, label), { ariaLabel, onClick })
      },
      "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err: Boolean(err) }) },
      "ui/popup.js": { closePopup() {} },
      "ui/tooltip.js": { composerTooltips: { update() {}, clearContent() {}, setHooks() {}, isOpen: () => false } },
      "features/api.js": { api: async () => ({}) },
      "features/approvals.js": { renderApprovals() {} },
      "features/claude-notices.js": { renderClaudeControlNotices() {} },
      "features/conversation/compaction.js": {
        compactContextForThread: async () => {},
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionModelChoice: () => null,
        compactionQueueSendReason: () => "",
        currentCompaction: () => null,
        renderCompactionBanner() {}
      },
      "features/conversation/history-state.js": { clearThreadInlineError() {}, setThreadInlineError() {} },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/pending-store.js": { savePending() {} },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => () => {},
        captureReceiptOwner: p => ({ payload: p }),
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptInView: () => false,
        receiptNotice: (_owner, msg, err) => notices.push({ msg, err: Boolean(err) }),
        receiptOwnerKey: p => p?.threadId || ""
      },
      "features/conversation/receipt-registry.js": {
        receiptById: () => null,
        receiptForPayload: () => null,
        retryReceipt() {}
      },
      "features/conversation/session-model.js": { isVersionedQueueSnapshot: () => false },
      "features/conversation/stream-pacer.js": { flushStreamPacer() {} },
      "features/conversation/turn-error.js": { isRetryableTurnError: () => false },
      "features/goal/composer.js": {
        antigravityUnsupportedGoalControl: () => "",
        goalComposerReason: () => ""
      },
      "features/goal/composer-submission.js": {
        applyGoalComposerReceipt: async () => {},
        manuallyResolveGoalComposer: async () => {},
        renderGoalComposerRecovery() {}
      },
      "features/goal/state.js": {
        goalComposerAction: () => false,
        goalComposerRecoveries: new Map(),
        goalRecordThreadId: () => ""
      },
      "features/goal/status.js": {
        createGoalStatusController: () => ({ render() {}, stopTimer() {}, onRebind() {}, dispose() {} })
      },
      "features/messages/message-edit.js": { editingMessage: null, setEditingMessage() {} },
      "features/messages/user-content.js": { messageCopyText: () => "" },
      "features/queue/queue.js": {
        finishQueueDrag() {},
        isQueuedSendResult: () => false,
        reconcileQueuedEditRecovery() {}
      },
      "features/queue/queued-edit.js": { submitQueuedMessageEdit: async () => true },
      "features/queue/sent-display.js": { confirmSendDisplay() {}, finishSendDisplay() {}, rememberSendDisplay() {} },
      "features/queue/state.js": {
        get editingQueuedMessage() { return editingQueued; },
        getPaneEditingQueuedMessage: () => editingQueued,
        queueDrag: null,
        queuedEditActions: new Set(),
        queuedEdits: new Map()
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true
      },
      "features/session/capabilities.js": {
        antigravityThreadId: () => true,
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        claudeThreadId: () => false,
        conversationBackend: () => "antigravity",
        privateInputScope: () => "scope-side-ui010",
        threadReadOnly: () => false
      },
      "features/session/instances.js": {
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => true
      },
      "features/session/related.js": { renderRelatedOperationStatus() {} },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/session/thread-display.js": { rememberThreadDisplay() {} },
      "features/settings/shared-state.js": { sharedSettingsState: { settings: {} } },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/creation-state.js": { codexCreationDefaultsState: null, creationProject: "" },
      "features/composer/draft-restore.js": { recoverFailedInput: async () => {} },
      "features/composer/drafts.js": {
        deleteDraft() {},
        failedInputRecoveries: new Map(),
        inputDraftEmpty: () => false,
        isNewDraftKey: () => false,
        matchingDraft: () => false,
        newDraftKey: () => "$new",
        persistInputDraft: async () => {},
        persistQueuedEditDraft: async () => {},
        persistQueuedEdits() {},
        persistSmallInputRecoveries() {},
        queueAnchorDrafts: new Map(),
        recoveryGeneration: 1,
        rememberQueuedMessageEdit() {},
        sameQueueInsertBeforeIds: () => true,
        scheduledMessageDrafts: new Map(),
        storeDraft() {},
        storedDraft: () => ({ text: "" }),
        submittedDrafts: new WeakMap()
      },
      "features/composer/input-content.js": {
        composerInputContent: draft => ({
          prompt: draft.text,
          images: [],
          files: [],
          quotes: [],
          composerDraft: draft
        })
      },
      "features/composer/metrics.js": {
        composerMetricNumber: () => 0,
        composerMetricsCacheCountdown: () => null,
        composerMetricsCompact: () => "",
        composerMetricsDetail: () => null,
        composerMetricsHasTurn: () => false,
        composerMetricsNumber: () => false,
        composerMetricsTimingSummary: () => ({ timingData: null, details: [], modelDurationDetail: "" }),
        composerMetricsTurnDuration: () => null,
        composerMetricsTurnTimings: () => null,
        normalizeComposerMetrics: () => null,
        tokenCount: () => "0"
      },
      "features/composer/model-catalog.js": {
        modelContext: () => ({}),
        modelForId: () => null,
        readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: Date.now(), error: "" }),
        rememberRemoteFastPreference() {}
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaultsKey: () => "",
        loadCodexCreationDefaults: async () => ({}),
        newAntigravityPermissionMode: () => "default",
        newChatPreferenceScope: () => "",
        newClaudePermissionMode: () => "configured",
        newCodexPermissionMode: () => "configured",
        rememberedNewChatModel: () => null,
        rememberedNewChatSettings: () => null,
        selectCreatedThread: async () => {}
      },
      "features/composer/options-state.js": {
        draftPermissionBackends: new Map(),
        draftPermissionChoices: new Map(),
        getModelSettingsVersion: () => 0,
        instancePermissionCatalogs: new Map(),
        modelDefaults: {},
        modelLoadError: "",
        modelSettingsVersion: 0,
        models: [],
        modelsLoadedAt: Date.now(),
        remoteFastWrites: new Map(),
        remoteFastWriting: null,
        selectedDraftFast: false,
        setRemoteFastState() {},
        setRemoteFastWriting() {},
        setSelectedDraftFast() {}
      },
      "features/composer/permissions.js": { loadInstancePermissionCatalog: async () => {} },
      "features/composer/prompt-editor.js": {
        composerPrompt: text => text,
        ensureScheduledPromptSpacing: () => 0,
        focusPromptEditor() {},
        promptPlainText: el => el.value || "",
        promptSelection: () => ({ start: 0, end: 0 }),
        resizeEditorInput() {},
        sameSkills: () => true,
        syncSelectedSkillsFromPrompt() {},
        writePromptContent(el, text) { el.value = text; }
      },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope() {},
        clampPromptOptimizationFileMentions: x => x,
        clampPromptOptimizationInlineQuotes: x => x,
        clampPromptOptimizationSkills: x => x,
        normalizePromptOptimizationText: x => x,
        promptOptimizationHosts: new Set(),
        promptOptimizationScopeKey: () => "",
        promptOptimizationSignature: () => "",
        promptOptimizations: new Map(),
        prunePromptOptimizations() {},
        registerPromptOptimizationHost: () => () => {}
      },
      "features/composer/scheduled-message.js": {
        getScheduledMessageDialog: () => null,
        openScheduledMessagePicker() {},
        reloadScheduledMessages: async () => {},
        renderScheduledMessages() {},
        submitScheduledMessage: async payload => {
          submittedScheduledPayloads.push(payload);
          return { ok: true };
        }
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "今天 17:06" },
      "features/composer/send-state.js": {
        claudeGiveUpDelayMs: 180_000,
        pendingFeedbackReady: () => false,
        prepareClaudeProjectCreation: async () => true,
        sendSyncSatisfied: () => true
      },
      "features/composer/send-timing.js": { beginSendTiming: () => null },
      "features/composer/skill-catalog.js": { catalogUsable: () => true }
    },
    async loader => {
      const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
      const { createSessionAuxController } = await loader.importModule("features/composer/session-aux-controller.js");

      const prompt = makeMiniEl("textarea");
      prompt.value = "继续";
      const pane = {
        primaryMain: false,
        visible: true,
        bindingEpoch: 1,
        bindingToken: "tok-side-1",
        threadId: sideThread.id,
        root: makeMiniEl("div"),
        state: { thread: sideThread, turns: new Map(), queueVersion: 1, goalVersion: 0 },
        isActiveThread: () => isActive,
        scheduleMessages() {},
        reloadThread: async () => {},
        reloadQueue: async () => {}
      };
      const sharedState = {
        sending: false,
        stopping: false,
        selectedSkills: [],
        selectedFileMentions: [],
        selectedInlineQuotes: [],
        quotedReferences: [],
        get selectedGoal() { return selectedGoal; },
        set selectedGoal(v) { selectedGoal = v; },
        get selectedScheduledAt() { return selectedScheduledAt; },
        set selectedScheduledAt(v) { selectedScheduledAt = v; },
        selectedModel: "",
        selectedEffort: "",
        modelChoiceVersion: 0
      };
      const attachments = {
        isLoading: () => false,
        snapshot: () => [],
        imagesPayload: () => [],
        localInputsPayload: () => [],
        stagedImageConversionNote: () => "",
        clear() {},
        setAttachments() {}
      };
      const caps = {
        fixedThread: true,
        allowCreating: false,
        queuedEdit: true,
        allowEdit: false,
        fullScheduledControls: false,
        fullGoalControls: false
      };

      const auxCtrl = createSessionAuxController({
        pane,
        capabilities: caps,
        getThreadId: () => sideThread.id,
        isCreating: () => false,
        getOwnerScope: () => "scope-side-ui010",
        getDraftKey: () => sideThread.id,
        dom: {
          prompt,
          queuedArea: makeMiniEl("div"),
          scheduledArea: makeMiniEl("div"),
          goalArea: makeMiniEl("div"),
          pendingArea: makeMiniEl("div"),
          approvalArea: makeMiniEl("div"),
          metricsNode: makeMiniEl("div")
        },
        state: sharedState,
        attachments,
        isDisposed: () => false,
        isScopeValid: () => true,
        isMissing: () => false,
        isReadOnly: () => false,
        activeThread: () => sideThread,
        activePaneBackend: () => "antigravity",
        activePaneInstanceId: () => "antigravity:local",
        canTakeFocus: () => false,
        draftSnapshot: () => ({ text: prompt.value }),
        rememberDraft() {},
        restoreDraft() {},
        updateComposer() {}
      });

      const sendCtrl = createSessionSendController({
        pane,
        capabilities: caps,
        getThreadId: () => sideThread.id,
        isCreating: () => false,
        getOwnerScope: () => "scope-side-ui010",
        getDraftKey: () => sideThread.id,
        dom: {
          prompt,
          optimizeBtn: makeMiniEl("button"),
          fastBtn: makeMiniEl("button"),
          ownershipRetryBtn: makeMiniEl("button"),
          ownershipReleaseBtn: makeMiniEl("button"),
          permissionsBtn: makeMiniEl("button"),
          projectSelect: null
        },
        state: sharedState,
        attachments,
        isDisposed: () => false,
        isScopeValid: () => true,
        isReadOnly: () => false,
        activeThread: () => sideThread,
        activePaneBackend: () => "antigravity",
        activePaneInstanceId: () => "antigravity:local",
        effectiveModelId: () => "gemini-2.5",
        effectiveEffort: () => "",
        canTakeFocus: () => false,
        updateComposer() {},
        renderPendingArea() {},
        loadScheduledMessages: async () => {}
      });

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
    { globals: { document: mockDoc, window: mockWin, matchMedia: mockWin.matchMedia, queueMicrotask: fn => fn() } }
  );
});
