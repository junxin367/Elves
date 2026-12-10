// ARCH-003 阶段 2 核心状态原语与集中式操作门禁行为单测：
// 覆盖 assets/harness/core/store.js、assets/harness/core/action-guards.js
// 以及 assets/harness/features/composer/composer-rules.js 的真实接入与向后兼容契约。

import test from "node:test";
import assert from "node:assert/strict";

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
