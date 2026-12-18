// ARCH-003 核心状态原语、集中式操作门禁与共享运行时契约单测：
// 覆盖存活共享运行时（core/action-guards.js、core/request-scheduler.js、format.js、file-reference.js、skill-path.js、
// session-status.js、background-tasks.js）与已迁入 apps/elves-workspace/src/protocol/、packages/elves-ui/src/ 的全部核心基元
// （core/store.ts、core/state.ts、core/util.ts、composer/composer-rules.ts、composer/session-send-rules.ts、
// composer/creation-state.ts、session/instances.ts、session/capabilities.ts、session/related.ts、
// sidebar/list-state.ts、sidebar/deletion-state.ts、messages/message-actions.ts、engines/markdown/markdown.ts、
// stores/sessionStore.ts、workspace/runtime/composerController.ts、@elves/ui motion），
// 以及 boot.css / workspace-islands.css / Toast.tsx / apps/elves-management/src/styles.css 安全区与 Tailwind v4 层级契约。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./harness-test-safety.mjs";

import { normalizeBackgroundTasks } from "../assets/harness/background-tasks.js";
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
import { REQUEST_PRIORITY, classifyApiPriority, resetRequestSchedulerForTests, runScheduledRequest } from "../assets/harness/core/request-scheduler.js";
import { localFileReference, normalizeWorkspaceRelativePath } from "../assets/harness/file-reference.js";
import { escapeHtml, formatDurationMs } from "../assets/harness/format.js";
import { sessionStatusPresentation } from "../assets/harness/session-status.js";
import { canonicalSkillPathKey, decodeLocalSkillUri, isOpenableSkillPath, normalizeSkillFilePath } from "../assets/harness/skill-path.js";
import { loadHarnessCss, parseCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();
const REPO_ROOT = resolve(import.meta.dirname, "..");

const TS_EXT_HOOK_SYMBOL = Symbol.for("elves.test.tsFileExtResolveHook");
if (!globalThis[TS_EXT_HOOK_SYMBOL]) {
  globalThis[TS_EXT_HOOK_SYMBOL] = registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith("file:") && !/\.(?:m?js|cjs|ts|tsx|json)(?:[?#]|$)/.test(specifier)) {
          const parsed = new URL(specifier);
          const fsPath = fileURLToPath(parsed);
          for (const candidate of [`${fsPath}.ts`, `${fsPath}/index.ts`]) {
            if (existsSync(candidate)) {
              const nextUrl = pathToFileURL(candidate);
              nextUrl.search = parsed.search;
              nextUrl.hash = parsed.hash;
              return nextResolve(nextUrl.href, context);
            }
          }
        }
        throw error;
      }
    },
  });
}

const { createStore, shallowEqual } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/store.ts");
const { buildComposerAddMenuOptions, evaluateComposerActionGuards, resolveEffectiveSessionSendMode } = await importWorkspaceModule(
  "apps/elves-workspace/src/protocol/composer/composer-rules.ts",
);
const { evaluateSendSubmissionPolicy } = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/session-send-rules.ts");

const noop = () => {};

function createMiniEl(tag = "div", className = "", text = "") {
  const listeners = new Map();
  const classes = new Set(
    String(className || "")
      .split(/\s+/)
      .filter(Boolean),
  );
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    textContent: text,
    isConnected: true,
    dataset: {},
    children: [],
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: node => node === el,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    listeners,
  };
  return el;
}

async function loadComposerControllerIsolated() {
  const [coreModel, composerModel] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts"),
  ]);
  let bundle = null;
  await withHarnessMocks(
    {
      "apps/elves-workspace/src/workspace/conversation/conversationModel": { ...coreModel, ...composerModel },
    },
    async loader => {
      const [compMod, liveMod, receiptMod, sessMod] = await Promise.all([
        loader.importModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
        loader.importModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
        loader.importModule("apps/elves-workspace/src/stores/receiptStore.ts"),
        loader.importModule("apps/elves-workspace/src/stores/sessionStore.ts"),
      ]);
      bundle = {
        createComposerController: compMod.createComposerController,
        createThreadLiveStore: liveMod.createThreadLiveStore,
        createReceiptStore: receiptMod.createReceiptStore,
        useSessionStore: sessMod.useSessionStore,
      };
    },
    { assetRoot: REPO_ROOT },
  );
  return bundle;
}

// ---------------------------------------------------------------------------
// 1. protocol/core/store.ts 响应式状态原语（原 core/store.js 全量回归）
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

  assert.throws(() => store.subscribe(null), TypeError);
  assert.throws(() => store.subscribeSelector(null, () => {}), TypeError);
  assert.throws(() => store.subscribeSelector(s => s, null), TypeError);
  assert.throws(() => store.batch("not-fn"), TypeError);

  const primitiveStore = createStore(10);
  assert.throws(() => primitiveStore.patchState({ a: 1 }), TypeError);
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
      unsubFuture = store.subscribe((s, _p, c) => {
        sameCallbackFutureEvents.push({ rev: c.revision, count: s.count });
      });

      store.setState({ count: 2, tag: "r2" }, "reenter-2");
      store.setState({ count: 3, tag: "r3" }, "reenter-3");
      assert.equal(store.getRevision(), 3);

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
            store.setState({ count: 4, tag: "r4" }, "reenter-4");
          }
        },
        { fireImmediately: true },
      );
    }
  });

  store.setState({ count: 1, tag: "r1" }, "outer-1");

  assert.deepEqual(
    sameCallbackFutureEvents,
    [
      { rev: 2, count: 2 },
      { rev: 3, count: 3 },
      { rev: 4, count: 4 },
    ],
    "在 rev=1 注册的订阅者必须跳过 rev=1，按序收到其后的 rev=2/3/4",
  );
  assert.deepEqual(lateSubEvents, [{ rev: 4, count: 4, meta: "reenter-4" }], "在 rev=3 动态注册的 subscribe 绝不得收到过时 rev=2 或已生效的 rev=3");
  assert.deepEqual(
    lateSelectorOffEvents,
    [{ rev: 4, prevVal: 3, nextVal: 4 }],
    "subscribeSelector(fireImmediately=false) 绝不得因队列内旧 rev=2 触发 3->2 倒退抖动",
  );
  assert.deepEqual(
    lateSelectorOnEvents,
    [
      { rev: 3, prevVal: 3, nextVal: 3 },
      { rev: 4, prevVal: 3, nextVal: 4 },
    ],
    "subscribeSelector(fireImmediately=true) 立即回放 rev=3 后，仅接收严格大于 3 的变更",
  );
  assert.deepEqual(
    lateSelectorReentrantEvents,
    [{ rev: 3, prevVal: 3, nextVal: 3 }],
    "fireImmediately 内部重入推到 rev=4 后，minRevision=4 必须屏蔽队列中的 rev=2/3/4",
  );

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

// ---------------------------------------------------------------------------
// 3. protocol/composer/composer-rules.ts 接入点与向后兼容验证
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
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: true }).effective, "steer");

  const compactRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    compacting: true,
    serviceSupported: true,
  });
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
// 4. protocol/core/state.ts 响应式 coreStateStore 单一真相源 + sessionStore 同步
// ---------------------------------------------------------------------------

test("core/state.js：全部 setter 仅写入 coreStateStore、读取函数与 Store 单源一致且严格递增 getCoreStateRevision", async () => {
  await withHarnessMocks(
    {
      "apps/elves-workspace/src/protocol/ui/host-hooks": { $: () => null },
    },
    async loader => {
      const stateMod = await loader.importModule("apps/elves-workspace/src/protocol/core/state.ts");
      // ARCH-R09 硬门禁：core/state.ts 不再导出任何与 coreStateStore 同名的模块级 export let 副本
      for (const retiredExport of ["sidebar", "connected", "transportConnected", "busy", "stopping", "pageLeaving", "nativeConnectionVersion"]) {
        assert.equal(retiredExport in stateMod, false, `core/state.ts 不得再保留与 Store 同名的导出变量 ${retiredExport}`);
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

      // 1) 表驱动验证全部 7 个 setter 写入 coreStateStore、单源读取与严格递增 revision
      let rev = stateMod.getCoreStateRevision();
      const sidebarSnap = { projects: [{ id: "p-1", name: "Elves" }], threads: [] };
      const setterCases = [
        {
          setter: "setSession",
          arg: { device: { id: "dev-legacy-1", readOnly: true } },
          check: s => assert.equal(s.deviceId, "dev-legacy-1") || assert.equal(s.readOnly, true),
        },
        {
          setter: "setSession",
          arg: { device: { id: "dev-legacy-2" }, readOnly: false },
          check: s => assert.equal(s.deviceId, "dev-legacy-2") || assert.equal(s.readOnly, false),
        },
        { setter: "setSidebar", arg: sidebarSnap, getter: "getSidebar", key: "sidebar" },
        { setter: "setConnected", arg: true, getter: "getConnected", key: "connected", verifyNoop: true },
        { setter: "setBusy", arg: true, getter: "getBusy", key: "busy" },
        { setter: "setNativeConnectionVersion", arg: 7, getter: "getNativeConnectionVersion", key: "nativeConnectionVersion" },
        { setter: "setPageLeaving", arg: true, getter: "getPageLeaving", key: "pageLeaving" },
        { setter: "setStopping", arg: true, getter: "getStopping", key: "stopping" },
      ];
      for (const item of setterCases) {
        stateMod[item.setter](item.arg);
        assert.equal(stateMod.getCoreStateRevision(), ++rev, `${item.setter} 必须实时同步并递增 revision`);
        assert.equal(allEvents.at(-1)?.ctx.meta, item.setter);
        if (item.check) item.check(stateMod.getCoreState());
        if (item.getter) {
          assert.equal(stateMod[item.getter](), item.arg);
          assert.equal(stateMod.getCoreState()[item.key], item.arg);
        }
        if (item.verifyNoop) {
          stateMod[item.setter](item.arg);
          assert.equal(stateMod.getCoreStateRevision(), rev);
        }
      }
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
        stateMod.syncCoreStateStore({ activeRoute: "remote-access" }, "b2");
      });
      assert.equal(allEvents.length, countBeforeBatch + 1);
      assert.equal(stateMod.getCoreState().activeRoute, "remote-access");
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
    { assetRoot: REPO_ROOT, globals: { document: { hidden: false } } },
  );
});

test("[R1-P1] core/state.js：零顶层 DOM 监听副作用、setSession 清空旧版本与 sessionStore 真实同步 activeRoute", async () => {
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
    {
      "apps/elves-workspace/src/protocol/ui/host-hooks": { $: () => null },
    },
    async loader => {
      const stateMod = await loader.importModule("apps/elves-workspace/src/protocol/core/state.ts");
      const sessionStoreMod = await loader.importModule("apps/elves-workspace/src/stores/sessionStore.ts");
      assert.equal(docListeners.size, 0, "core/state.ts 模块导入时严禁挂接顶层 document 事件监听");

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

      // 验证 bindCoreStateToSessionStore 单向投影与 activeRoute 切换同步
      sessionStoreMod.useSessionStore.getState().reset();
      const unbind = sessionStoreMod.bindCoreStateToSessionStore();
      stateMod.setConnected(true);
      stateMod.setTransportConnected(true);
      stateMod.setSession({ device: { id: "dev-proj" }, readOnly: false });
      assert.equal(sessionStoreMod.useSessionStore.getState().connected, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().transportConnected, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().deviceId, "dev-proj");

      for (const route of ["scheduled", "remoteAccess", "settings", "sessions"]) {
        stateMod.setActiveRoute(route);
        sessionStoreMod.useSessionStore.getState().syncFromCoreState({ activeRoute: stateMod.getCoreState().activeRoute });
        assert.equal(stateMod.getCoreState().activeRoute, route);
        assert.equal(sessionStoreMod.useSessionStore.getState().activeRoute, route);
      }
      unbind();
    },
    { assetRoot: REPO_ROOT, globals: { document: mockDoc } },
  );
});

// ---------------------------------------------------------------------------
// 5. UI-010 真实模块集成与四入口门禁一致性（protocol + action-guards + composerController）
// ---------------------------------------------------------------------------

test("UI-010 真实模块集成：额度受限 + 排队消息 / 队列暂停 / 运行中时，+ 菜单、定时门禁与 session-send-rules 口径 100% 一致", () => {
  const nowMs = 1_800_000_000_000;
  const baseSnapshot = buildComposerGuardSnapshot({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    quotaLimited: true,
    hasQueuedMessages: true,
    queuePaused: true,
    queuedCount: 2,
    running: true,
    supportsScheduled: true,
    supportsGoal: true,
    supportsQueue: true,
    hasDraft: true,
    nowMs,
  });

  // 1) 额度受限 + 暂停排队 + 运行中：+ 菜单、evaluateComposerActionGuards、canScheduleMessage、session-send-rules 均放行合法定时
  const menuItems = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: baseSnapshot,
  });
  const guards = evaluateComposerActionGuards(baseSnapshot);
  assert.equal(menuItems.find(i => i.value === "scheduled")?.disabled, false, "+ 菜单定时发送必须可用");
  assert.equal(guards.schedule.allowed, true, "evaluateComposerActionGuards 定时门禁必须放行");
  assert.equal(guards.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED, "普通即时发送仍按 quota_limited 拦截");

  const validFuture = nowMs + 30 * 60_000;
  const futureGuard = canScheduleMessage({ ...baseSnapshot, scheduledAtMs: validFuture });
  assert.equal(futureGuard.allowed, true);
  assert.equal(canSendMessage({ ...baseSnapshot, scheduling: true, scheduledAtMs: validFuture }).allowed, true);
  const policyScheduled = evaluateSendSubmissionPolicy({
    wasCreating: false,
    goalMode: false,
    scheduledAt: validFuture,
    backend: "antigravity",
    wasActiveOnSend: true,
    hasScheduledMessage: true,
    guardSnapshot: baseSnapshot,
  });
  assert.equal(policyScheduled.willQueueSubmission, false, "定时消息提交不得误入普通运行中排队分支");
  assert.equal(policyScheduled.canSpecifySendMode, false, "定时消息不得透传 sendMode");

  // 2) 过去时间统一拦截
  const pastGuard = canScheduleMessage({ ...baseSnapshot, scheduledAtMs: nowMs - 60_000 });
  assert.equal(pastGuard.allowed, false);
  assert.equal(pastGuard.code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);

  // 3) 叠加队列编辑态：三入口统一按 editing 拦截
  const editingSnap = { ...baseSnapshot, editingQueued: true };
  const editingMenu = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: editingSnap,
  });
  const editingGuards = evaluateComposerActionGuards(editingSnap);
  assert.equal(editingMenu.find(i => i.value === "scheduled")?.disabled, true);
  assert.equal(editingMenu.find(i => i.value === "scheduled")?.description, "请先完成消息或队列编辑");
  assert.equal(editingMenu.find(i => i.value === "goal")?.disabled, true);
  assert.equal(editingGuards.schedule.code, ACTION_GUARD_CODES.EDITING);
  assert.equal(editingGuards.startGoal.code, ACTION_GUARD_CODES.EDITING);

  // 4) 叠加目标模式：定时发送统一按 goal_mode_conflict 拦截
  const goalSnap = { ...baseSnapshot, goalMode: true };
  const goalMenu = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: goalSnap,
  });
  assert.equal(goalMenu.find(i => i.value === "scheduled")?.disabled, true);
  assert.equal(canScheduleMessage(goalSnap).code, ACTION_GUARD_CODES.GOAL_MODE_CONFLICT);
});

test("UI-014 模型目录：新请求先返回时旧请求不能覆盖；隐藏项保留身份但不可选", async () => {
  const { createComposerController } = await loadComposerControllerIsolated();
  const calls = [];
  const ctrl = createComposerController({
    transport: { requestJson: (_path, body) => new Promise((resolve, reject) => calls.push({ body, resolve, reject })) },
  });
  const target = { backend: "claude", instanceId: "claude:wsl:api" };
  const old = ctrl.loadModels(target);
  const current = ctrl.loadModels({ ...target, forceReload: true });
  calls[1].resolve({
    data: [
      { model: "added[1m]", displayName: "New", contextWindow: 1000000 },
      { model: "other", hiddenByInstance: true },
    ],
  });
  await current;
  calls[0].resolve({ data: [{ model: "obsolete" }] });
  await old;
  const snapshot = await ctrl.loadModels(target);
  assert.equal(snapshot.models[0].id, "added[1m]");
  assert.equal(snapshot.models[0].contextWindowTokens, 1000000);
  assert.equal(snapshot.models[1].hidden, true);
  assert.equal(calls.length, 2);
  ctrl.invalidateModelCatalog(target.instanceId);
  const failed = ctrl.loadModels(target);
  calls[2].reject(new Error("模型目录不可用"));
  await assert.rejects(failed, /模型目录不可用/);
  const next = ctrl.loadModels(target);
  const concurrent = ctrl.loadModels(target);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].body.forceReload, true);
  calls[3].resolve({ data: [{ model: "other", hiddenByInstance: true }, { model: "latest" }] });
  assert.equal((await next).models[0].hidden, true);
  assert.equal((await concurrent).models[1].id, "latest");
  ctrl.dispose();
});

test("UIP-0067/0238/0301 composerCatalogController：/api/read/skills 契约守卫拦截无目标 Codex 与切会话过渡帧并复用全局缓存", async () => {
  const { createComposerCatalogController, resolveSkillsRequestBody, resolveWorkspaceSkillsLoadParams } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts",
  );

  // 1) 请求体契约：Codex 必须有非空 threadId 或 projectId；Claude/Antigravity 无 threadId 时必须有 instanceId
  assert.equal(resolveSkillsRequestBody({ backend: "codex", instanceId: "codex:local" }), null);
  assert.equal(resolveSkillsRequestBody({ backend: "codex", instanceId: "codex:local", threadId: "   ", projectId: "" }), null);
  assert.deepEqual(resolveSkillsRequestBody({ backend: "codex", instanceId: "codex:local", threadId: "t-1", projectId: "p-1" }), {
    backend: "codex",
    forceReload: false,
    instanceId: "codex:local",
    threadId: "t-1",
  });
  assert.deepEqual(resolveSkillsRequestBody({ backend: "codex", instanceId: "codex:local", projectId: "p-1" }), {
    backend: "codex",
    forceReload: false,
    instanceId: "codex:local",
    projectId: "p-1",
  });
  assert.equal(resolveSkillsRequestBody({ backend: "claude" }), null);
  assert.deepEqual(resolveSkillsRequestBody({ backend: "claude", instanceId: "claude:wsl:u" }), {
    backend: "claude",
    forceReload: false,
    instanceId: "claude:wsl:u",
  });

  // 2) 工作区目标解析：拦截冷启动无项目 Codex、切会话过渡帧、未确认归属的 Claude/AGY 与不可写会话
  const baseCtx = {
    authenticated: true,
    creating: true,
    selectedThreadId: null,
    selectedProjectId: null,
    activeBackend: "codex",
    activeInstanceId: "codex:local",
    capabilities: { projectlessCreation: true, claudeSessions: true, antigravitySessions: true },
    threadMeta: null,
  };
  assert.equal(resolveWorkspaceSkillsLoadParams({ ...baseCtx, authenticated: false }), null);
  assert.equal(resolveWorkspaceSkillsLoadParams(baseCtx), null, "冷启动无项目 Codex 新建态不得发 /api/read/skills");
  assert.equal(resolveWorkspaceSkillsLoadParams({ ...baseCtx, creating: false }), null, "切会话 !creating && !selectedThreadId 过渡帧不得发请求");
  assert.deepEqual(resolveWorkspaceSkillsLoadParams({ ...baseCtx, selectedProjectId: "proj-1" }), {
    backend: "codex",
    instanceId: "codex:local",
    projectId: "proj-1",
  });
  assert.deepEqual(resolveWorkspaceSkillsLoadParams({ ...baseCtx, creating: false, selectedThreadId: "01a27c8b" }), {
    backend: "codex",
    instanceId: "codex:local",
    threadId: "01a27c8b",
  });
  assert.equal(
    resolveWorkspaceSkillsLoadParams({
      ...baseCtx,
      creating: false,
      selectedThreadId: "antigravity-1",
      activeBackend: "antigravity",
      activeInstanceId: "antigravity:local",
    }),
    null,
    "AGY/Claude 已有会话须等 threadMeta.id 匹配确认归属实例后再查",
  );
  assert.deepEqual(
    resolveWorkspaceSkillsLoadParams({
      ...baseCtx,
      creating: false,
      selectedThreadId: "antigravity-1",
      activeBackend: "antigravity",
      activeInstanceId: "antigravity:local",
      threadMeta: { id: "antigravity-1", instanceId: "antigravity:wsl:u" },
    }),
    { backend: "antigravity", instanceId: "antigravity:wsl:u", threadId: "antigravity-1" },
  );
  assert.equal(
    resolveWorkspaceSkillsLoadParams({
      ...baseCtx,
      creating: false,
      selectedThreadId: "antigravity-1",
      activeBackend: "antigravity",
      activeInstanceId: "antigravity:local",
      threadMeta: { id: "antigravity-1", instanceId: "antigravity:local", viewKind: "subagent" },
    }),
    null,
  );
  assert.equal(
    resolveWorkspaceSkillsLoadParams({
      ...baseCtx,
      creating: false,
      selectedThreadId: "t-side",
      threadMeta: { id: "t-side", sideThreadClosed: true },
    }),
    null,
  );
  assert.deepEqual(resolveWorkspaceSkillsLoadParams({ ...baseCtx, activeBackend: "claude", activeInstanceId: "claude:wsl:u" }), {
    backend: "claude",
    instanceId: "claude:wsl:u",
  });
  assert.equal(
    resolveWorkspaceSkillsLoadParams({ ...baseCtx, activeBackend: "claude", activeInstanceId: "claude:wsl:u", capabilities: { claudeSessions: false } }),
    null,
  );

  // 3) loadSkills 运行时：拦截 Codex 无目标请求、命中后复用全局 Skills、clearCaches 清空与跨后端隔离校验
  const calls = [];
  const ctrl = createComposerCatalogController({
    transport: {
      requestJson: async (path, body) => {
        calls.push({ path, body });
        if (body.threadId === "claude-bad") return { ok: true, backend: "codex", data: [] };
        return {
          ok: true,
          cwd: "E:/repo",
          data: [
            { name: "global-z", path: "/u/z", scope: "user", description: "全局 Z" },
            { name: "repo-only", path: "/r/a", scope: "repo", description: "项目内" },
            { name: "global-a", path: "/u/a", scope: "system", description: "全局 A" },
          ],
        };
      },
    },
  });
  assert.deepEqual((await ctrl.loadSkills({ backend: "codex", instanceId: "codex:local" })).skills, []);
  assert.equal(calls.length, 0, "Codex 无 threadId/projectId 必须零网络请求");

  const loaded = await ctrl.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "01a27c8b-a7a4-7fd3-b733-4a3f0fa7efbe" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/read/skills");
  assert.equal(loaded.skills.length, 3);

  const cachedGlobals = await ctrl.loadSkills({ backend: "codex", instanceId: "codex:local" });
  assert.equal(calls.length, 1, "Codex 无项目新建态复用全局 Skills 时仍不得发请求");
  assert.deepEqual(
    cachedGlobals.skills.map(s => s.name),
    ["global-a", "global-z"],
  );

  await assert.rejects(ctrl.loadSkills({ backend: "claude", instanceId: "claude:wsl:u", threadId: "claude-bad" }), /Claude Skill 目录与当前实例不匹配/);

  ctrl.clearCaches();
  assert.deepEqual((await ctrl.loadSkills({ backend: "codex", instanceId: "codex:local" })).skills, []);
  assert.equal(calls.length, 2);
  ctrl.dispose();
});

test("UI-010 真实模块集成：composerController 与侧边面板定时发送提交、目标原因单源驱动及队列编辑态解锁一致", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const sentCalls = [];
  const nowMs = 1_800_000_000_000;
  const futureAtMs = nowMs + 25 * 60_000;

  const ctrl = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    transport: {
      now: () => nowMs,
      randomId: () => `id-${sentCalls.length + 1}`,
      getAuthScope: () => "scope-side",
      requestJson: async (path, body, opts) => {
        sentCalls.push({ path, body, opts });
        return { state: "completed", result: { ok: true, threadId: body?.threadId } };
      },
    },
  });

  // 1) 侧边面板（isSidePanel=true）在额度受限 + 暂停排队 + 运行中下，门禁放行定时发送且提交 createScheduledMessage
  const sideGuardSnap = buildComposerGuardSnapshot({
    connected: true,
    hasThread: true,
    backend: "antigravity",
    isSideThread: true,
    isTemporarySideThread: true,
    quotaLimited: true,
    hasQueuedMessages: true,
    queuePaused: true,
    running: true,
    supportsScheduled: true,
    supportsGoal: true,
    hasDraft: true,
    nowMs,
  });
  assert.equal(canScheduleMessage({ ...sideGuardSnap, scheduledAtMs: futureAtMs }).allowed, true);
  assert.equal(canScheduleMessage({ ...sideGuardSnap, scheduledAtMs: nowMs - 10_000 }).code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);
  const sideAddMenu = buildComposerAddMenuOptions({
    inlineDescriptions: true,
    scheduledSupported: true,
    goalSupported: true,
    guardSnapshot: sideGuardSnap,
  });
  assert.equal(sideAddMenu.find(i => i.value === "scheduled")?.disabled, false);
  assert.equal(sideAddMenu.find(i => i.value === "goal")?.disabled, true);
  assert.equal(sideAddMenu.find(i => i.value === "goal")?.description, canStartGoal(sideGuardSnap).reason, "侧边目标禁用原因必须单源驱动");

  const sideOutcome = await ctrl.submitMessage({
    creating: false,
    threadId: "side-t-1",
    backend: "antigravity",
    isSidePanel: true,
    draft: { text: "侧边定时消息", scheduledAtMs: futureAtMs },
  });
  assert.equal(sideOutcome.status, "completed");
  assert.equal(sideOutcome.action, "createScheduledMessage");
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].path, "/api/action/createScheduledMessage");
  assert.equal(sentCalls[0].body.scheduledAtMs, futureAtMs);
  assert.equal(sentCalls[0].opts.isSidePanel, true);

  // 2) 队列编辑态禁开定时弹窗，解除编辑态后立即恢复放行
  assert.equal(canScheduleMessage({ ...sideGuardSnap, editingQueued: true }).code, ACTION_GUARD_CODES.EDITING);
  assert.equal(canScheduleMessage({ ...sideGuardSnap, editingQueued: false }).allowed, true);
});

test("UI-010 四入口单源一致回归：deletion-state / instances / composer-rules / action-guards / session-send-rules 在 deleting / instanceEnabled=false / quotaLimited / busy / expiredChip 下 100% 对齐", async () => {
  const appearance = { sessionInstances: { "antigravity:local": true } };
  let deletingLocked = false;
  let deleted = false;
  let quotaLimited = false;
  let busySending = false;
  let selectedScheduledAt = null;
  const nowMs = 1_800_000_000_000;

  await withHarnessMocks(
    {
      "assets/harness/features/appearance/theme.js": { appearance },
      "apps/elves-workspace/src/protocol/ui/host-hooks": { $: () => null, notice: noop },
      "apps/elves-workspace/src/protocol/core/pane-registry": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => ({ id: "main", state: { selectedId: "agy-four-entry" } }),
        getSubscribedConversationPanes: () => [],
        readMainSessionState: () => ({ selectedId: "agy-four-entry", creating: false, thread: { id: "agy-four-entry", backend: "antigravity" } }),
      },
      "apps/elves-workspace/src/protocol/core/state": {
        session: { device: { id: "dev-4" } },
        getConnected: () => true,
        getTransportConnected: () => true,
        getSidebar: () => null,
      },
      "apps/elves-workspace/src/protocol/session/thread-cache": {
        currentThreadDisplay: () => null,
      },
      "apps/elves-workspace/src/protocol/composer/creation-state": {
        creationBackend: "antigravity",
        creationInstanceId: "antigravity:local",
      },
    },
    async loader => {
      const delMod = await loader.importModule("apps/elves-workspace/src/protocol/sidebar/deletion-state.ts");
      const instMod = await loader.importModule("apps/elves-workspace/src/protocol/session/instances.ts");
      instMod.setSessionInstances([{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true }]);

      const readAllEntries = () => {
        const delKey = delMod.threadDeletionKey("agy-four-entry");
        if (deletingLocked) delMod.setThreadDeletion(delKey, { id: "del-1", threadId: "agy-four-entry", state: "pending", deviceId: "dev-4" });
        else if (deleted) delMod.setThreadDeletion(delKey, { id: "del-1", threadId: "agy-four-entry", state: "deleted", deviceId: "dev-4" });
        else delMod.setThreadDeletion(delKey, null);

        const isDeleting = delMod.threadDeletionLocked("agy-four-entry") || delMod.threadDeleted("agy-four-entry");
        const instanceEnabled = resolveInstanceEnabledFlag("antigravity:local", id => instMod.sessionInstanceEnabled(id));
        const snap = buildComposerGuardSnapshot({
          connected: true,
          hasThread: true,
          backend: "antigravity",
          deleting: isDeleting,
          instanceEnabled,
          quotaLimited,
          hasQueuedMessages: true,
          queuePaused: true,
          running: true,
          busySending,
          supportsScheduled: true,
          supportsGoal: true,
          supportsQueue: true,
          hasDraft: true,
          nowMs,
          // 已选过期芯片仍允许打开选择器改期，不把旧时间戳当提交时刻阻断菜单打开
          scheduledAtMs: null,
        });
        const guardsDirect = evaluateComposerActionGuards(snap);
        const menuDirect = buildComposerAddMenuOptions({
          inlineDescriptions: true,
          scheduledSupported: true,
          goalSupported: true,
          guardSnapshot: snap,
        }).find(i => i.value === "scheduled");
        const menuDelegated = buildComposerAddMenuOptions({
          inlineDescriptions: true,
          scheduledSupported: true,
          goalSupported: true,
          guards: guardsDirect,
        }).find(i => i.value === "scheduled");
        return {
          menuDirect,
          menuDelegated,
          scheduleGuard: canScheduleMessage(snap),
          guardsDirect,
          sendPolicy: evaluateSendSubmissionPolicy({
            backend: "antigravity",
            wasActiveOnSend: true,
            configuredSendMode: "queue",
            sessionSendModeCapability: true,
            guardSnapshot: snap,
          }),
          selectedScheduledAt,
        };
      };

      // 场景 1a：deletingLocked=true
      deletingLocked = true;
      const r1a = readAllEntries();
      assert.equal(r1a.menuDirect?.disabled, true);
      assert.equal(r1a.menuDelegated?.disabled, true);
      assert.equal(r1a.menuDirect?.description, "此会话正在删除或待核对删除结果");
      assert.equal(r1a.menuDelegated?.description, "此会话正在删除或待核对删除结果");
      assert.equal(r1a.scheduleGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(r1a.guardsDirect.schedule.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(r1a.sendPolicy.queueGuard?.code, ACTION_GUARD_CODES.DELETING);

      // 场景 1b：deleted=true
      deletingLocked = false;
      deleted = true;
      const r1b = readAllEntries();
      assert.equal(r1b.menuDirect?.disabled, true);
      assert.equal(r1b.menuDelegated?.disabled, true);
      assert.equal(r1b.scheduleGuard.code, ACTION_GUARD_CODES.DELETING);
      assert.equal(r1b.guardsDirect.schedule.code, ACTION_GUARD_CODES.DELETING);

      // 场景 2：instanceEnabled=false
      deleted = false;
      appearance.sessionInstances["antigravity:local"] = false;
      const r2 = readAllEntries();
      assert.equal(r2.menuDirect?.disabled, true);
      assert.equal(r2.menuDelegated?.disabled, true);
      assert.equal(r2.menuDirect?.description, "当前会话实例已在设置中停用");
      assert.equal(r2.scheduleGuard.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(r2.guardsDirect.schedule.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(r2.sendPolicy.queueGuard?.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);

      // 场景 3：quotaLimited=true + hasQueuedMessages=true
      appearance.sessionInstances["antigravity:local"] = true;
      quotaLimited = true;
      const r3 = readAllEntries();
      assert.equal(r3.menuDirect?.disabled, false);
      assert.equal(r3.menuDelegated?.disabled, false);
      assert.equal(r3.scheduleGuard.allowed, true);
      assert.equal(r3.guardsDirect.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
      assert.equal(r3.sendPolicy.queueGuard?.allowed, true);

      // 场景 4：在途发送 busySending=true
      busySending = true;
      const r4 = readAllEntries();
      assert.equal(r4.menuDirect?.disabled, true);
      assert.equal(r4.menuDelegated?.disabled, true);
      assert.equal(r4.scheduleGuard.code, ACTION_GUARD_CODES.BUSY);
      assert.equal(r4.guardsDirect.schedule.code, ACTION_GUARD_CODES.BUSY);
      busySending = false;

      // 场景 5：已选定时芯片过期时，+ 菜单仍允许打开改期
      selectedScheduledAt = nowMs - 60_000;
      const r5 = readAllEntries();
      assert.equal(r5.menuDirect?.disabled, false, "已选过期定时芯片时 + 菜单仍须允许点开修改时间");
      assert.equal(r5.menuDelegated?.disabled, false);
      assert.equal(
        canScheduleMessage({ connected: true, hasThread: true, scheduledAtMs: selectedScheduledAt, nowMs }).code,
        ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME,
      );
    },
    { assetRoot: REPO_ROOT, globals: { sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop } } },
  );
});

test("[P1-2] 真实 instances.ts + creation-state.ts + capabilities.ts + action-guards.js：creating=true 停用 codex:local 时新建 Claude/Antigravity 正确放行，反之正确拦截", async () => {
  const appearance = {
    sessionInstances: {
      "codex:local": false,
      "claude:local": true,
      "antigravity:local": true,
    },
  };
  const mainSessionState = { selectedId: null, creating: true, thread: null };

  await withHarnessMocks(
    {
      "assets/harness/features/appearance/theme.js": { appearance },
      "apps/elves-workspace/src/protocol/ui/host-hooks": { $: () => null, notice: noop },
      "apps/elves-workspace/src/protocol/core/pane-registry": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => ({ id: "main", state: mainSessionState }),
        getSubscribedConversationPanes: () => [],
        getMainPaneRef: () => null,
        readMainSessionState: () => mainSessionState,
      },
      "apps/elves-workspace/src/protocol/core/state": {
        session: { device: { id: "dev-p1-2" }, claudeInstanceId: "claude:local" },
        getConnected: () => true,
        getTransportConnected: () => true,
        getSidebar: () => null,
      },
      "apps/elves-workspace/src/protocol/session/thread-cache": {
        currentThreadDisplay: () => null,
      },
    },
    async loader => {
      const creationMod = await loader.importModule("apps/elves-workspace/src/protocol/composer/creation-state.ts");
      const instMod = await loader.importModule("apps/elves-workspace/src/protocol/session/instances.ts");
      instMod.setSessionInstances([
        { id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, legacyDefault: true },
        { id: "claude:local", backend: "claude", label: "Claude", ready: true, installed: true, legacyDefault: true },
        { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true },
      ]);

      // 1) 停用 codex:local，新建 Claude / Antigravity 均正确解析对应实例并放行发送，定时报 thread_required
      for (const [backend, instId] of [
        ["claude", "claude:local"],
        ["antigravity", "antigravity:local"],
      ]) {
        creationMod.assignCreationBackend(backend);
        creationMod.setCreationInstanceId(instId);
        const resolvedId = instMod.activeInstanceId();
        assert.equal(resolvedId, instId, `creating=true 时 activeInstanceId 必须返回 ${instId}`);
        const enabled = resolveInstanceEnabledFlag(resolvedId, id => instMod.sessionInstanceEnabled(id));
        assert.equal(enabled, true, `停用 codex:local 时 ${instId} 仍须判定为已启用`);
        const snap = buildComposerGuardSnapshot({
          connected: true,
          creating: true,
          hasThread: false,
          backend,
          instanceEnabled: enabled,
          hasDraft: true,
          claudeModelsReady: true,
        });
        assert.equal(canSendMessage(snap).allowed, true, `新建已启用 ${backend} 会话必须放行发送`);
        assert.equal(canScheduleMessage(snap).code, ACTION_GUARD_CODES.THREAD_REQUIRED, "新建会话定时发送应报 thread_required");
      }

      // 2) 反向停用 claude:local：新建 Claude 精确拦截为 instance_disabled
      appearance.sessionInstances["claude:local"] = false;
      creationMod.assignCreationBackend("claude");
      creationMod.setCreationInstanceId("claude:local");
      const disabledFlag = resolveInstanceEnabledFlag(instMod.activeInstanceId(), id => instMod.sessionInstanceEnabled(id));
      assert.equal(disabledFlag, false);
      const disabledSnap = buildComposerGuardSnapshot({
        connected: true,
        creating: true,
        hasThread: false,
        backend: "claude",
        instanceEnabled: disabledFlag,
        hasDraft: true,
      });
      assert.equal(canSendMessage(disabledSnap).code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
      assert.equal(canScheduleMessage(disabledSnap).code, ACTION_GUARD_CODES.INSTANCE_DISABLED);

      // 3) 已有会话下准确识别 sending / stopping 报 busy / stopping
      mainSessionState.creating = false;
      mainSessionState.selectedId = "t-existing";
      mainSessionState.thread = { id: "t-existing", backend: "antigravity", instanceId: "antigravity:local" };
      assert.equal(instMod.activeInstanceId(), "antigravity:local");
      assert.equal(canSendMessage({ connected: true, hasThread: true, hasDraft: true, busySending: true }).code, ACTION_GUARD_CODES.BUSY);
      assert.equal(canSendMessage({ connected: true, hasThread: true, hasDraft: true, busyStopping: true }).code, ACTION_GUARD_CODES.STOPPING);
    },
    { assetRoot: REPO_ROOT },
  );
});

test("[P2-5] UI-010 四入口 instanceEnabled 三态边界（undefined/null/true 放行、仅 false 停用）与 buildComposerAddMenuOptions guards 透传接线", () => {
  for (const val of [undefined, null, true]) {
    const resolved = resolveInstanceEnabledFlag("codex:local", () => val);
    assert.equal(resolved, true, `resolveInstanceEnabledFlag(${String(val)}) 必须放行`);
    const snap = buildComposerGuardSnapshot({
      connected: true,
      hasThread: true,
      hasDraft: true,
      supportsScheduled: true,
      supportsGoal: true,
      instanceEnabled: val,
    });
    assert.equal(snap.instanceEnabled, true, `buildComposerGuardSnapshot(instanceEnabled=${String(val)}) 必须归一化为 true`);
    const guards = evaluateComposerActionGuards(snap);
    assert.equal(guards.schedule.allowed, true);
    assert.equal(guards.send.allowed, true);
    const menuFromSnap = buildComposerAddMenuOptions({ inlineDescriptions: true, scheduledSupported: true, goalSupported: true, guardSnapshot: snap });
    const menuFromGuards = buildComposerAddMenuOptions({ inlineDescriptions: true, scheduledSupported: true, goalSupported: true, guards });
    const normalizeMenu = list => list.map(({ value, label, description, disabled, icon }) => ({ value, label, description, disabled, icon }));
    assert.equal(menuFromSnap.find(i => i.value === "scheduled")?.disabled, false);
    assert.deepEqual(normalizeMenu(menuFromSnap), normalizeMenu(menuFromGuards), "传入 guardSnapshot 与预计算 guards 必须产出完全一致菜单项");
  }

  assert.equal(
    resolveInstanceEnabledFlag("codex:local", () => false),
    false,
  );
  const falseSnap = buildComposerGuardSnapshot({
    connected: true,
    hasThread: true,
    hasDraft: true,
    supportsScheduled: true,
    supportsGoal: true,
    instanceEnabled: false,
  });
  assert.equal(falseSnap.instanceEnabled, false);
  const falseGuards = evaluateComposerActionGuards(falseSnap);
  assert.equal(falseGuards.schedule.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
  assert.equal(falseGuards.send.code, ACTION_GUARD_CODES.INSTANCE_DISABLED);
  const falseMenu = buildComposerAddMenuOptions({ inlineDescriptions: true, scheduledSupported: true, goalSupported: true, guards: falseGuards });
  assert.equal(falseMenu.find(i => i.value === "scheduled")?.disabled, true);
  assert.equal(falseMenu.find(i => i.value === "goal")?.disabled, true);
});

test("[R1-P1] session-send-rules & composerController：真实 quotaLimited 拦截即时发送且放行定时发送，队列编辑态禁止跳过断线/只读门禁，运行中入队经 canQueueMessage 终审", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const requests = [];
  let readOnlyFlag = false;
  const nowMs = 1_800_000_000_000;

  const ctrl = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    transport: {
      now: () => nowMs,
      randomId: () => `rid-${requests.length + 1}`,
      getAuthScope: () => "scope-q",
      isReadOnly: () => readOnlyFlag,
      requestJson: async (path, body) => {
        requests.push({ path, body });
        return { state: "completed", result: { ok: true, threadId: body?.threadId, deliveryState: body?.sendMode === "queue" ? "queued" : "direct" } };
      },
    },
  });

  // 1) quotaLimited=true 拦截普通即时发送并放行合法定时消息
  const quotaSnap = { connected: true, hasThread: true, backend: "antigravity", quotaLimited: true, hasDraft: true, nowMs };
  const immediateRes = canSendMessage(quotaSnap);
  assert.equal(immediateRes.allowed, false);
  assert.equal(immediateRes.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
  assert.match(immediateRes.reason, /额度/);

  const schedAt = nowMs + 20 * 60_000;
  assert.equal(canSendMessage({ ...quotaSnap, scheduling: true, scheduledAtMs: schedAt }).allowed, true);
  const schedOutcome = await ctrl.submitMessage({
    creating: false,
    threadId: "t-quota-1",
    backend: "antigravity",
    draft: { text: "定时发送", scheduledAtMs: schedAt },
  });
  assert.equal(schedOutcome.status, "completed");
  assert.equal(schedOutcome.action, "createScheduledMessage");
  assert.equal(requests.at(-1)?.path, "/api/action/createScheduledMessage");

  // 2) 队列编辑态下断线/只读禁止跳过门禁；在线可写放行；只读提交抛 403
  assert.equal(
    resolveComposerBlockedState({ hasThread: true, hasDraft: true, editingQueued: true, connected: false }, { allowQueuedEditSubmit: true }).blockedBy,
    "offline",
  );
  assert.equal(
    resolveComposerBlockedState({ hasThread: true, hasDraft: true, editingQueued: true, readOnly: true }, { allowQueuedEditSubmit: true }).blockedBy,
    "read-only",
  );
  assert.equal(
    resolveComposerBlockedState({ hasThread: true, hasDraft: true, editingQueued: true, connected: true, readOnly: false }, { allowQueuedEditSubmit: true })
      .disabled,
    false,
  );
  readOnlyFlag = true;
  await assert.rejects(
    ctrl.submitMessage({ creating: false, threadId: "t-quota-1", backend: "antigravity", draft: { text: "只读拦截" } }),
    err => err?.code === 403 && err?.notSubmitted === true,
  );
  readOnlyFlag = false;

  // 3) ARCH-003 排队入队终审路径真实接入 canQueueMessage（session-send-rules.ts::evaluateSendSubmissionPolicy）
  const unsupportedQueuePolicy = evaluateSendSubmissionPolicy({
    wasCreating: false,
    goalMode: false,
    scheduledAt: null,
    backend: "antigravity",
    wasActiveOnSend: true,
    supportsSteerNow: true,
    sessionSendModeCapability: true,
    configuredSendMode: "queue",
    guardSnapshot: { connected: true, hasThread: true, hasDraft: true, running: true, supportsQueue: false },
  });
  assert.equal(unsupportedQueuePolicy.willQueueSubmission, true);
  assert.equal(unsupportedQueuePolicy.queueGuard?.allowed, false);
  assert.equal(unsupportedQueuePolicy.queueGuard?.code, ACTION_GUARD_CODES.QUEUE_UNSUPPORTED);
  assert.match(unsupportedQueuePolicy.queueGuard?.reason || "", /暂不支持消息排队/);

  const supportedQueuePolicy = evaluateSendSubmissionPolicy({
    wasCreating: false,
    goalMode: false,
    scheduledAt: null,
    backend: "antigravity",
    wasActiveOnSend: true,
    supportsSteerNow: true,
    sessionSendModeCapability: true,
    configuredSendMode: "queue",
    guardSnapshot: { connected: true, hasThread: true, hasDraft: true, running: true, supportsQueue: true },
  });
  assert.equal(supportedQueuePolicy.willQueueSubmission, true);
  assert.equal(supportedQueuePolicy.requestedSendMode, "queue");
  assert.equal(supportedQueuePolicy.queueGuard?.allowed, true);

  // 4) AGENTS.md 远程发送铁律：空闲/未知态直发，明确执行中才入队
  const idleOutcome = await ctrl.submitMessage({
    creating: false,
    threadId: "t-idle",
    backend: "codex",
    readLiveRunningState: () => false,
    draft: { text: "空闲直发", sendMode: "queue" },
  });
  assert.equal(idleOutcome.disposition, "direct");
  const runningOutcome = await ctrl.submitMessage({
    creating: false,
    threadId: "t-run",
    backend: "codex",
    readLiveRunningState: () => true,
    draft: { text: "运行入队", sendMode: "queue" },
  });
  assert.equal(runningOutcome.disposition, "enqueue");
  assert.equal(runningOutcome.status, "queued");
  assert.equal(requests.at(-1)?.body?.sendMode, "queue");
});

// ---------------------------------------------------------------------------
// 6. protocol/sidebar/list-state.ts 与 crates/elves-harness/src/service_history.rs 跨语言限流防漂移契约
// ---------------------------------------------------------------------------

function createListStateMocks() {
  return {
    "apps/elves-workspace/src/protocol/core/state": {
      getSidebar: () => null,
      getTransportConnected: () => true,
    },
    "apps/elves-workspace/src/protocol/session/capabilities": {
      antigravityThreadId: id => String(id || "").startsWith("antigravity:"),
      claudeThreadId: id => String(id || "").startsWith("claude:"),
    },
    "assets/harness/session-status.js": {
      sessionAttentionState: () => "idle",
      sessionScheduledLabel: () => "",
      sessionWaitingLabel: () => "",
    },
  };
}

test("[R2-Rust P2-3] protocol/sidebar/list-state.ts：normalizeTurnOutcome 限流识别与余额/账单排除词与后端完全对称", async () => {
  await withHarnessMocks(
    createListStateMocks(),
    async loader => {
      const { normalizeTurnOutcome } = await loader.importModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");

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
    },
    { assetRoot: REPO_ROOT },
  );
});

function extractRustStringArrayConst(rustSrc, constName) {
  const declRe = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${constName}\\s*:\\s*&\\[&str\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];`, "u");
  const match = rustSrc.match(declRe);
  assert.ok(match, `service_history.rs 必须定义常量数组 ${constName}`);
  const body = match[1].replace(/\/\/[^\n]*/gu, "");
  const items = [];
  const strRe = /"((?:\\.|[^"\\])*)"/gu;
  for (const m of body.matchAll(strRe)) {
    items.push(JSON.parse(`"${m[1]}"`));
  }
  const rest = body.replace(strRe, "").replace(/[\s,]+/gu, "");
  assert.equal(rest, "", `${constName} 包含无法识别的字面量片段: ${rest}`);
  return items;
}

test("[Fix Wave 3 · StructFix-2] 跨语言防漂移契约：list-state.ts 与 service_history.rs 限流/账单规范词典及分类结果 1:1 严格一致", async () => {
  const rustPath = resolve(REPO_ROOT, "crates/elves-harness/src/service_history.rs");
  const rustSrc = await readFile(rustPath, "utf8");
  const rustBillingPhrases = extractRustStringArrayConst(rustSrc, "BILLING_EXCLUSION_PHRASES");
  const rustRateLimitPhrases = extractRustStringArrayConst(rustSrc, "RATE_LIMIT_SIGNAL_PHRASES");

  await withHarnessMocks(
    createListStateMocks(),
    async loader => {
      const { BILLING_EXCLUSION_PHRASES, RATE_LIMIT_SIGNAL_PHRASES, normalizeRateLimitText, normalizeTurnOutcome } = await loader.importModule(
        "apps/elves-workspace/src/protocol/sidebar/list-state.ts",
      );

      // 1) 词表 1:1 严格镜像校验
      assert.ok(rustBillingPhrases.length > 0, "后端 BILLING_EXCLUSION_PHRASES 不能为空");
      assert.ok(rustRateLimitPhrases.length > 0, "后端 RATE_LIMIT_SIGNAL_PHRASES 不能为空");
      assert.deepEqual([...BILLING_EXCLUSION_PHRASES], rustBillingPhrases, "前端 BILLING_EXCLUSION_PHRASES 必须与 service_history.rs 完全一致");
      assert.deepEqual([...RATE_LIMIT_SIGNAL_PHRASES], rustRateLimitPhrases, "前端 RATE_LIMIT_SIGNAL_PHRASES 必须与 service_history.rs 完全一致");

      // 2) 词表规范化不变式校验
      for (const [name, list] of [
        ["BILLING_EXCLUSION_PHRASES", BILLING_EXCLUSION_PHRASES],
        ["RATE_LIMIT_SIGNAL_PHRASES", RATE_LIMIT_SIGNAL_PHRASES],
      ]) {
        const seen = new Set();
        for (const phrase of list) {
          assert.ok(phrase.length > 0, `${name} 不得包含空词条`);
          assert.equal(normalizeRateLimitText(phrase), phrase, `${name} 词条必须已是归一化形式: ${phrase}`);
          assert.equal(seen.has(phrase), false, `${name} 不得包含重复词条: ${phrase}`);
          seen.add(phrase);
        }
      }

      // 3) 全部 36 条共享限流正例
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

      // 4) 全部 38 条共享账单/余额/鉴权排除负例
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
    },
    { assetRoot: REPO_ROOT },
  );
});

// ---------------------------------------------------------------------------
// 7. protocol/session/related.ts、ARCH-003 分支裁决与 engines/markdown/markdown.ts 长按手势
// ---------------------------------------------------------------------------

test("[R1-P0] protocol/session/related.ts：关联会话缺失错误区分（临时/持久侧边与 AGY 404）及关闭退场释放缓存与返回父会话", async () => {
  const closedTools = [];
  const removedMenus = [];
  const notices = [];
  let returnedToParent = 0;
  let currentSelectedId = "side-ephemeral-1";
  let currentThread = { id: "side-ephemeral-1", viewKind: "side", ephemeral: true, parentThreadId: "main-1" };
  const initialRelatedView = {
    scope: "dev-rel:",
    threadId: "side-ephemeral-1",
    parentThreadId: "main-1",
    kind: "side",
    name: "临时排查",
    ephemeral: true,
  };
  const cachedDisplays = new Map([["k:side-ephemeral-1", { id: "side-ephemeral-1" }]]);
  const removedTranscripts = [];
  const removedLiveStores = [];

  await withHarnessMocks(
    {
      "apps/elves-workspace/src/protocol/core/actions": { renderMessages: noop, renderSidebar: noop, updateComposer: noop },
      "apps/elves-workspace/src/protocol/core/pane-registry": {
        getMainConversationPane: () => ({
          state: { turns: new Map() },
          setThread: t => {
            currentThread = t;
          },
          setHistoryState: noop,
        }),
        readMainSessionState: () => ({ selectedId: currentSelectedId, thread: currentThread }),
      },
      "apps/elves-workspace/src/protocol/core/state": {
        getSidebar: () => ({ unreadSideThreads: [{ id: "side-ephemeral-1" }, { id: "side-keep" }] }),
        session: { device: { id: "dev-rel" } },
      },
      "apps/elves-workspace/src/protocol/core/stores": {
        readCache: { remove: async () => {} },
        transcriptCache: { remove: (dev, id) => removedTranscripts.push(`${dev}:${id}`) },
      },
      "apps/elves-workspace/src/protocol/conversation/live-store": {
        removeLiveThreadStore: (scope, id) => removedLiveStores.push(`${scope}:${id}`),
      },
      "apps/elves-workspace/src/protocol/session/capabilities": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity:"),
        normalizeRelatedView: (view, id) => (view && (!id || view.threadId === id) ? view : null),
        privateInputScope: () => "dev-rel:",
        validRelatedThreadId: id => typeof id === "string" && id.length > 0,
      },
      "apps/elves-workspace/src/protocol/session/thread-cache": {
        discardPersistentThreadDisplay: noop,
        readScope: "dev-rel:",
        threadDisplayKey: id => `k:${id}`,
        threadDisplays: cachedDisplays,
      },
      "apps/elves-workspace/src/protocol/session/shell-hooks": {
        sessionMenu: { removeThread: id => removedMenus.push(id), markSideThreadRead: noop },
        sessionTools: { closeThread: (id, kind) => closedTools.push({ id, kind }) },
      },
      "apps/elves-workspace/src/protocol/sidebar/list-state": {
        applySidebarThreadOwnership: () => false,
        markSidebarThreadReadLocally: noop,
      },
      "apps/elves-workspace/src/protocol/ui/host-hooks": {
        $: () => null,
        notice: msg => notices.push(msg),
      },
    },
    async loader => {
      const relatedStateMod = await loader.importModule("apps/elves-workspace/src/protocol/session/related-state.ts");
      const relatedMod = await loader.importModule("apps/elves-workspace/src/protocol/session/related.ts");
      relatedStateMod.setRelatedSessionView(initialRelatedView);
      relatedStateMod.relatedThreadViews.set("side-ephemeral-1", initialRelatedView);
      relatedMod.registerRelatedSessionHooks({
        returnToParentSession: async () => {
          returnedToParent += 1;
        },
      });

      // 1) 临时侧边 503 missing thread 与 410 均判定为缺失；401/403/500 绝不误判缺失
      assert.equal(
        relatedMod.isMissingThreadError({ code: 503, readThreadId: "side-ephemeral-1", message: 'thread not loaded: "side-ephemeral-1"' }, "side-ephemeral-1"),
        true,
      );
      assert.equal(relatedMod.isMissingThreadError({ code: 410, readThreadId: "side-ephemeral-1", message: "gone" }, "side-ephemeral-1"), true);
      assert.equal(relatedMod.isMissingThreadError({ code: 401, readThreadId: "side-ephemeral-1", message: "unauthorized" }, "side-ephemeral-1"), false);
      assert.equal(relatedMod.isMissingThreadError({ code: 500, readThreadId: "side-ephemeral-1", message: "internal" }, "side-ephemeral-1"), false);

      // 2) 持久侧边遇到瞬态 503 不误判过期，但 Antigravity 永久删除 404 收敛回父会话
      const persistentView = { scope: "dev-rel:", threadId: "antigravity:side-p", parentThreadId: "main-1", kind: "side", ephemeral: false };
      relatedStateMod.setRelatedSessionView(persistentView);
      relatedStateMod.relatedThreadViews.set("antigravity:side-p", persistentView);
      currentSelectedId = "antigravity:side-p";
      currentThread = { id: "antigravity:side-p", viewKind: "side", ephemeral: false };
      assert.equal(
        relatedMod.isMissingThreadError(
          { code: 503, readThreadId: "antigravity:side-p", message: "thread not loaded: antigravity:side-p" },
          "antigravity:side-p",
        ),
        false,
        "持久侧边不得因瞬态 503 套用临时侧边过期态",
      );
      assert.equal(
        relatedMod.isMissingThreadError({ code: 404, readThreadId: "antigravity:side-p", message: "会话已永久删除" }, "antigravity:side-p"),
        true,
        "Antigravity 持久侧边明确返回永久删除 404 时须收敛回父会话",
      );

      // 3) retireNativeSideThreads 释放标签/缓存/liveStore 并通知退回父会话
      relatedStateMod.setRelatedSessionView(initialRelatedView);
      currentSelectedId = "side-ephemeral-1";
      currentThread = { id: "side-ephemeral-1", viewKind: "side", ephemeral: true };
      await relatedMod.retireNativeSideThreads(["side-ephemeral-1"], { notify: true, reason: "expired" });
      assert.deepEqual(closedTools, [{ id: "side-ephemeral-1", kind: "side" }]);
      assert.deepEqual(removedMenus, ["side-ephemeral-1"]);
      assert.deepEqual(removedTranscripts, ["dev-rel:side-ephemeral-1"]);
      assert.deepEqual(removedLiveStores, ["dev-rel::side-ephemeral-1"]);
      assert.equal(cachedDisplays.has("k:side-ephemeral-1"), false);
      assert.equal(currentThread.readOnly, true);
      assert.equal(currentThread.sideThreadClosed, true);
      assert.equal(returnedToParent, 1);
      assert.match(notices[0] || "", /侧边会话已过期/);
    },
    { assetRoot: REPO_ROOT, globals: { history: { state: {} } } },
  );
});

test("[R1-P1] ARCH-003：分支可用性经由 core/action-guards.js::canForkOrRewind 与 protocol/messages/message-actions.ts 真实裁决", async () => {
  let connected = true;
  let readOnly = false;
  let currentThread = { id: "t-agy", backend: "antigravity", status: { type: "idle" }, requests: [] };

  await withHarnessMocks(
    {
      "apps/elves-workspace/src/protocol/core/pane-registry": {
        readMainSessionState: () => ({ selectedId: currentThread.id, thread: currentThread, turns: new Map() }),
      },
      "apps/elves-workspace/src/protocol/core/state": {
        getConnected: () => connected,
        session: {
          device: { id: "d1" },
          get readOnly() {
            return readOnly;
          },
          capabilities: { forkThread: true, forkHistory: true },
        },
      },
      "apps/elves-workspace/src/protocol/session/capabilities": {
        antigravityThreadId: id => String(id || "").includes("agy"),
        claudeThreadId: id => String(id || "").includes("claude"),
        conversationBackend: t => t?.backend || "codex",
        threadForkAllowed: () => true,
        threadMessageEditAllowed: () => true,
        threadReadOnly: () => readOnly,
      },
    },
    async loader => {
      const { messageActionState } = await loader.importModule("apps/elves-workspace/src/protocol/messages/message-actions.ts");
      const { describeMessageObject } = await import("../assets/harness/core/object-capabilities.js");

      // 1) AGY 空闲可写：canForkOrRewind 与 messageActionState 均允许分支
      const agyIdleFork = canForkOrRewind({
        connected: true,
        readOnly: false,
        hasThread: true,
        hasForkTarget: true,
        backend: "antigravity",
        running: false,
        hasPendingRequests: false,
        supportsFork: true,
      });
      assert.equal(agyIdleFork.allowed, true);
      const agyIdleMsg = messageActionState({
        item: { id: "m-1", type: "agentMessage", text: "done", turnId: "turn-1" },
        backend: "antigravity",
        readOnly: false,
        turnInProgress: false,
        completed: true,
        forkSupported: true,
        hasPendingRequests: false,
      });
      assert.equal(agyIdleMsg.canFork, true);
      assert.equal(agyIdleMsg.forkDisabled, false);

      // 2) Antigravity 存在待处理审批请求：被 canForkOrRewind 与 describeMessageObject 双重拦截
      currentThread = { id: "t-agy", backend: "antigravity", status: { type: "idle" }, requests: [{ id: "req-1" }] };
      const agyPendingFork = canForkOrRewind({ connected: true, thread: currentThread, hasForkTarget: true, supportsFork: true });
      assert.equal(agyPendingFork.allowed, false, "Antigravity 存在待处理审批时必须禁用分支");
      assert.equal(agyPendingFork.code, ACTION_GUARD_CODES.PENDING_REQUESTS);
      const agyPendingMsg = describeMessageObject(
        { id: "m-1", type: "agentMessage", text: "done", turnId: "turn-1" },
        { backend: "antigravity", completed: true, forkSupported: true, hasPendingRequests: true, turnId: "turn-1" },
      );
      assert.equal(agyPendingMsg.forkDisabled, true, "Antigravity 存在待处理审批时消息分支须禁用");

      // 3) Antigravity 运行中：被 canForkOrRewind 拦截
      currentThread = { id: "t-agy", backend: "antigravity", status: { type: "running" }, requests: [] };
      assert.equal(
        canForkOrRewind({ connected: true, thread: currentThread, hasForkTarget: true, supportsFork: true }).code,
        ACTION_GUARD_CODES.TURN_IN_PROGRESS,
      );

      // 4) Codex 终态回复允许分支（running 由消息终态控制），但离线/只读必须由 canForkOrRewind 拦截
      currentThread = { id: "t-codex", backend: "codex", status: { type: "idle" }, requests: [] };
      assert.equal(canForkOrRewind({ connected: true, readOnly: false, thread: currentThread, hasForkTarget: true, supportsFork: true }).allowed, true);
      connected = false;
      assert.equal(
        canForkOrRewind({ connected: false, readOnly: false, thread: currentThread, hasForkTarget: true, supportsFork: true }).code,
        ACTION_GUARD_CODES.OFFLINE,
      );
      connected = true;
      readOnly = true;
      assert.equal(
        canForkOrRewind({ connected: true, readOnly: true, thread: currentThread, hasForkTarget: true, supportsFork: true }).code,
        ACTION_GUARD_CODES.READ_ONLY,
      );
    },
    { assetRoot: REPO_ROOT },
  );
});

test("[ARCH-R45 单元测试] engines/markdown/markdown.ts::bindLocalFileReferences 长按手势表驱动覆盖触发过滤、位移/取消抑制与长按打开", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { bindLocalFileReferences } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");

  const cases = [
    {
      name: "touch 长按 450ms 打开文件菜单并置位点击抑制，紧随 click 被吞掉",
      pointerType: "touch",
      button: 0,
      action: "hold",
      expectMenuOpened: true,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
    },
    {
      name: "pen 长按 450ms 同样打开文件菜单并抑制 click",
      pointerType: "pen",
      button: 0,
      action: "hold",
      expectMenuOpened: true,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
    },
    {
      name: "mouse pointerdown 被长按手势过滤，不启动长按定时器",
      pointerType: "mouse",
      button: 0,
      action: "hold",
      expectMenuOpened: false,
      expectSuppressed: false,
      expectClickOpenedFile: true,
      expectPrefetch: 0,
    },
    {
      name: "button===2 鼠标右键按下触发预热而不启动长按定时器",
      pointerType: "mouse",
      button: 2,
      action: "hold",
      expectMenuOpened: false,
      expectSuppressed: false,
      expectClickOpenedFile: true,
      expectPrefetch: 1,
    },
    {
      name: "touch pointermove 位移 > 10px 取消长按定时器不误开菜单",
      pointerType: "touch",
      button: 0,
      action: "move-cancel",
      expectMenuOpened: false,
      expectSuppressed: false,
      expectClickOpenedFile: true,
      expectPrefetch: 1,
    },
    {
      name: "touch pointercancel 取消长按定时器",
      pointerType: "touch",
      button: 0,
      action: "pointercancel",
      expectMenuOpened: false,
      expectSuppressed: false,
      expectClickOpenedFile: true,
      expectPrefetch: 1,
    },
    {
      name: "touch 短按 pointerup (<450ms) 取消长按并正常走 click 打开文件",
      pointerType: "touch",
      button: 0,
      action: "short-up",
      expectMenuOpened: false,
      expectSuppressed: false,
      expectClickOpenedFile: true,
      expectPrefetch: 1,
    },
  ];

  for (const row of cases) {
    const link = createMiniEl("a", "message-file-link", "src/app.ts");
    link.dataset.localFilePath = "src/app.ts";
    link.dataset.localFileLine = "12";
    const root = { querySelectorAll: () => [link] };

    let menuOpens = 0;
    let fileOpens = 0;
    let prefetches = 0;
    bindLocalFileReferences(root, {
      openFile: () => {
        fileOpens += 1;
      },
      prefetchContextMenu: () => {
        prefetches += 1;
      },
      openContextMenu: () => {
        menuOpens += 1;
        return null;
      },
    });

    link.dispatch("pointerdown", {
      pointerId: 1,
      button: row.button,
      pointerType: row.pointerType,
      clientX: 10,
      clientY: 20,
      preventDefault: noop,
    });

    if (row.action === "move-cancel") {
      link.dispatch("pointermove", { pointerId: 1, clientX: 25, clientY: 20 });
      t.mock.timers.tick(500);
    } else if (row.action === "pointercancel") {
      link.dispatch("pointercancel", { pointerId: 1 });
      t.mock.timers.tick(500);
    } else if (row.action === "short-up") {
      t.mock.timers.tick(200);
      link.dispatch("pointerup", { pointerId: 1 });
      t.mock.timers.tick(400);
    } else {
      t.mock.timers.tick(450);
      link.dispatch("pointerup", { pointerId: 1 });
    }

    assert.equal(menuOpens > 0, row.expectMenuOpened, `${row.name}: menuOpened`);
    assert.equal(Boolean(link.dataset.localFileClickSuppressedUntil), row.expectSuppressed, `${row.name}: suppressed`);
    assert.equal(prefetches, row.expectPrefetch, `${row.name}: prefetch`);

    // 验证紧随 click 行为（长按成功后被抑制不打开文件；未抑制则正常打开文件）
    link.dispatch("click", { button: 0, preventDefault: noop, stopImmediatePropagation: noop });
    assert.equal(fileOpens > 0, row.expectClickOpenedFile, `${row.name}: click openFile`);
  }
});

// ---------------------------------------------------------------------------
// 8. 留存共享运行时基础基元与 @elves/ui motion / protocol/core/util.ts 契约
// ---------------------------------------------------------------------------

test("共享运行时基础基元：format / file-reference / skill-path / session-status / background-tasks / protocol util / @elves/ui motion", async () => {
  const { randomId, awaitWithAbort } = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/util.ts");
  const { MOTION_ENTER_MS, MOTION_EXIT_MS, MENU_EXIT_DURATION_MS, computePanelExitDurationMs } =
    await importWorkspaceModule("packages/elves-ui/src/lib/motion.ts");

  // format.js
  assert.equal(formatDurationMs(12), "12ms");
  assert.equal(escapeHtml("<script>\"&'</script>"), "&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;");

  // file-reference.js
  assert.equal(normalizeWorkspaceRelativePath("./src\\app.ts"), "src/app.ts");
  assert.equal(normalizeWorkspaceRelativePath("../etc/passwd"), "");
  assert.equal(localFileReference("src/app.ts:42")?.line, 42);

  // skill-path.js
  assert.equal(normalizeSkillFilePath("\\\\?\\C:\\skills\\demo\\SKILL.md"), "C:\\skills\\demo\\SKILL.md");
  assert.equal(decodeLocalSkillUri("file:///C:/skills/demo/SKILL.md"), "C:/skills/demo/SKILL.md");
  assert.equal(isOpenableSkillPath("C:/skills/demo/SKILL.md"), true);
  assert.equal(canonicalSkillPathKey("C:\\Skills\\Demo\\SKILL.md"), canonicalSkillPathKey("c:/skills/demo/SKILL.md"));

  // session-status.js & background-tasks.js
  assert.equal(sessionStatusPresentation({ running: true }).state, "active");
  assert.equal(normalizeBackgroundTasks([{ id: "bg-1", status: "running", title: "build" }]).length, 1);

  // protocol/core/util.ts
  assert.ok(randomId().length >= 16);
  assert.equal(await awaitWithAbort(Promise.resolve("ok"), new AbortController().signal), "ok");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(awaitWithAbort(new Promise(noop), ac.signal), err => err?.name === "AbortError");

  // @elves/ui motion 单源常量（220ms 弹入 / 165ms 弹出 / 120ms 菜单关闭）
  assert.equal(MOTION_ENTER_MS, 220);
  assert.equal(MOTION_EXIT_MS, 165);
  assert.equal(computePanelExitDurationMs(220), 165);
  assert.equal(MENU_EXIT_DURATION_MS, 120);
});

// ---------------------------------------------------------------------------
// 9. core/request-scheduler.js P0 交互读优先级直通
// ---------------------------------------------------------------------------

test("request-scheduler: turnIndex / turnsAround / hydrateOutput 均归属 P0 交互读优先级且直通不被后台请求阻塞", async () => {
  resetRequestSchedulerForTests();
  try {
    for (const path of ["/api/read/turnIndex", "/api/read/turnsAround", "/api/read/hydrateOutput"]) {
      assert.equal(classifyApiPriority(path), REQUEST_PRIORITY.P0, `${path} 须与 /api/read/history 一致归属 P0`);
      assert.equal(classifyApiPriority(path, { resourcePriority: "background" }), REQUEST_PRIORITY.P0);
    }

    // 占满全部 2 个 aux HTTP 槽位后，P0 的 hydrateOutput 必须立刻获得槽位直通
    const releases = [];
    const holdAux = () =>
      runScheduledRequest({
        priority: REQUEST_PRIORITY.P2,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          releases.push(release);
          return "held";
        },
      });
    await holdAux();
    await holdAux();

    let p0GrantedImmediately = false;
    await runScheduledRequest({
      priority: classifyApiPriority("/api/read/hydrateOutput"),
      run: async (_sig, acquireSlot) => {
        const release = await acquireSlot();
        p0GrantedImmediately = true;
        release();
        return "ok";
      },
    });
    assert.equal(p0GrantedImmediately, true, "aux 槽位占满时 P0 交互读仍须直通不排队");
    for (const r of releases) r();
  } finally {
    resetRequestSchedulerForTests();
  }
});

test("request-scheduler: 不注册 unload 监听（UIP-0004/0239/0300/0307）并保留 pagehide/pageshow/visibilitychange/window.closed 生命周期", async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fakeWindow = {
    closed: false,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  const fakeDocument = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const fireWindow = (type, event = {}) => {
    for (const fn of winListeners.get(type) || []) fn(event);
  };
  const fireDocument = (type, event = {}) => {
    for (const fn of docListeners.get(type) || []) fn(event);
  };

  await withHarnessMocks(
    {},
    async loader => {
      const sched = await loader.importModule("core/request-scheduler.js");

      // 1) 严禁注册被 Chromium/WebView2 Permissions-Policy 禁止的 unload 监听
      assert.equal(winListeners.has("unload"), false, "core/request-scheduler.js 不得注册 window unload 事件监听");
      assert.equal(winListeners.has("pagehide"), true);
      assert.equal(winListeners.has("pageshow"), true);
      assert.equal(docListeners.has("visibilitychange"), true);

      // 2) pagehide 须释放活跃槽位、取消排队项、中止在途去重读取并拒收后续请求
      let inFlightAborted = false;
      let markInFlightAcquired;
      const inFlightAcquired = new Promise(r => {
        markInFlightAcquired = r;
      });
      const inFlightPromise = sched.runScheduledRequest({
        priority: sched.REQUEST_PRIORITY.P2,
        dedupeKey: "lifecycle-inflight-read",
        run: async (sig, acquireSlot) => {
          const release = await acquireSlot();
          markInFlightAcquired();
          return await new Promise((_resolve, reject) => {
            sig.addEventListener("abort", () => {
              inFlightAborted = true;
              release();
              reject(sig.reason);
            });
          });
        },
      });
      await inFlightAcquired;

      let releaseHeldSlot = null;
      await sched.runScheduledRequest({
        priority: sched.REQUEST_PRIORITY.P2,
        run: async (_sig, acquireSlot) => {
          releaseHeldSlot = await acquireSlot();
          return "held";
        },
      });
      const queuedPromise = sched.runScheduledRequest({
        priority: sched.REQUEST_PRIORITY.P2,
        run: async (_sig, acquireSlot) => {
          const release = await acquireSlot();
          release();
          return "queued";
        },
      });
      await Promise.resolve();

      fireWindow("pagehide", { persisted: false });
      await assert.rejects(
        () => inFlightPromise,
        err => err?.name === "AbortError",
      );
      assert.equal(inFlightAborted, true, "pagehide 必须中止在途去重读取的共享 AbortSignal");
      await assert.rejects(
        () => queuedPromise,
        err => err?.name === "AbortError",
      );
      // 幂等释放守卫不得在 pagehide 已强回收后再次扣减槽位
      releaseHeldSlot?.();

      const runP0Probe = () =>
        sched.runScheduledRequest({
          priority: sched.REQUEST_PRIORITY.P0,
          run: async (_sig, acquireSlot) => {
            const release = await acquireSlot();
            release();
            return "ok";
          },
        });
      await assert.rejects(runP0Probe, err => err?.name === "AbortError");

      // 3) 移动浏览器/WebView 前台恢复路径：hidden=true 时保持拒收，hidden=false 时恢复且 2 个 aux 槽位均已完整归还
      fakeDocument.hidden = true;
      fireDocument("visibilitychange");
      await assert.rejects(runP0Probe, err => err?.name === "AbortError");

      fakeDocument.hidden = false;
      fireDocument("visibilitychange");
      assert.equal(await runP0Probe(), "ok");

      const recoveredReleases = [];
      for (let i = 0; i < 2; i++) {
        await sched.runScheduledRequest({
          priority: sched.REQUEST_PRIORITY.P2,
          run: async (_sig, acquireSlot) => {
            recoveredReleases.push(await acquireSlot());
            return i;
          },
        });
      }
      assert.equal(recoveredReleases.length, 2, "pagehide 回收后两个 aux 并发槽位均须可用");
      for (const release of recoveredReleases) release();

      // 4) BFCache 恢复路径：pagehide(persisted=true) -> pageshow 恢复调度
      fireWindow("pagehide", { persisted: true });
      await assert.rejects(runP0Probe, err => err?.name === "AbortError");
      fireWindow("pageshow", { persisted: true });
      assert.equal(await runP0Probe(), "ok");

      // 5) 窗口已关闭（window.closed=true）后，即使触发 visibilitychange/pageshow 也必须永久拒收
      fireWindow("pagehide", { persisted: false });
      fakeWindow.closed = true;
      fakeDocument.hidden = false;
      fireDocument("visibilitychange");
      await assert.rejects(runP0Probe, err => err?.name === "AbortError");
      fireWindow("pageshow", { persisted: false });
      await assert.rejects(runP0Probe, err => err?.name === "AbortError");
    },
    { globals: { window: fakeWindow, document: fakeDocument } },
  );
});

// ---------------------------------------------------------------------------
// 10. ARCH-007 安全区与代理管理器 Tailwind v4 层级声明契约
// ---------------------------------------------------------------------------

test("[R1-P1] ARCH-007：#notice 与 Toast 桌面/移动端安全区回退及代理管理器 Tailwind v4 @layer components 对齐", async () => {
  // 1) boot.css 引导兜底 #notice 底部安全区
  const css = loadHarnessCss();
  const noticeBottom = css.getDeclarationValue("#notice", "bottom", { media: null });
  assert.equal(noticeBottom, "calc(20px + var(--safe-area-bottom, 0px))");

  // 2) 编译态 workspace-islands.css 中的 Toast 桌面与移动端顶部安全区回退
  const islandsCss = loadHarnessCss(resolve(REPO_ROOT, "assets/harness/app/workspace-islands.css"));
  const normVal = v => String(v || "").replace(/\s*,\s*/g, ",");
  const topSafeRules = islandsCss.allRules.flatMap(r =>
    (r.declarations || []).filter(d => d.prop === "top" && String(d.value).includes("--safe-area-top")).map(d => ({ rule: r, value: d.value })),
  );
  const desktopTopRule = topSafeRules.find(item => item.rule.media.length === 0 && normVal(item.value) === "max(24px,calc(12px + var(--safe-area-top,0px)))");
  const mobileTopRule = topSafeRules.find(item => item.rule.media.length > 0 && normVal(item.value) === "max(16px,calc(10px + var(--safe-area-top,0px)))");
  assert.ok(desktopTopRule, "workspace-islands.css 必须保留桌面端 Toast 顶部安全区 max(24px, calc(12px + var(--safe-area-top, 0px)))");
  assert.ok(mobileTopRule, "workspace-islands.css 必须保留移动端断点 Toast 顶部安全区 max(16px, calc(10px + var(--safe-area-top, 0px)))");

  // 3) @elves/ui Toast.tsx 真源锁定 760px 移动端安全区断点
  const toastSrc = await readFile(resolve(REPO_ROOT, "packages/elves-ui/src/primitives/Toast.tsx"), "utf8");
  assert.match(toastSrc, /top-\[max\(24px,calc\(12px\+var\(--safe-area-top,0px\)\)\)\]/);
  assert.match(toastSrc, /max-\[760px\]:top-\[max\(16px,calc\(10px\+var\(--safe-area-top,0px\)\)\)\]/);

  // 4) 代理管理器 Tailwind v4 首个 @layer 层序声明
  const mgmtStylesSrc = await readFile(resolve(REPO_ROOT, "apps/elves-management/src/styles.css"), "utf8");
  const mgmtStylesParsed = parseCss(mgmtStylesSrc, { source: "apps/elves-management/src/styles.css" });
  const firstLayer = mgmtStylesParsed.getAtRules("layer")[0];
  assert.equal(firstLayer?.prelude, "tokens, theme, base, components, utilities");
});
