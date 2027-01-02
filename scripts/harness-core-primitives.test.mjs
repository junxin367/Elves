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
import {
  WORKSPACE_APP_TOTAL_BYTES_BUDGET,
  WORKSPACE_ISLANDS_STATIC_CLOSURE_MAX_BYTES,
  findTopLevelDomHostAccesses,
  validateNoDuplicatedHostRuntimeModules,
  validateWorkspaceAppBuildBudgets,
  validateWorkspaceAppRelativeImportsAndWorkers,
} from "./check-harness-assets.mjs";
import { findJsxOpenings, getJsxClassTokens, getJsxStaticAttrText, parseTsxFile } from "./harness-ast.mjs";
import { loadHarnessCss, parseCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { createFakeIndexedDb as createP0FakeIndexedDb, ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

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
  const conversationModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationModel.ts");
  let bundle = null;
  await withHarnessMocks(
    {
      "apps/elves-workspace/src/workspace/conversation/conversationModel": { ...conversationModel },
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
        resolveRevertedEditComposerBackfill: compMod.resolveRevertedEditComposerBackfill,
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

test("[R1-P1] core/state.js：零顶层 DOM 监听副作用、setSession 清空旧版本与 sessionStore 真实投影", async () => {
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

      // 显式 setPageVisible 与 setActiveRoute 在 coreState 侧生效
      assert.equal(stateMod.getCoreState().pageVisible, true);
      assert.equal(stateMod.setPageVisible(false, "visibilitychange"), false);
      assert.equal(stateMod.getCoreState().pageVisible, false);
      assert.equal(stateMod.setPageVisible(true, "visibilitychange"), true);
      assert.equal(stateMod.getCoreState().pageVisible, true);
      for (const route of ["scheduled", "remoteAccess", "settings", "sessions"]) {
        stateMod.setActiveRoute(route);
        assert.equal(stateMod.getCoreState().activeRoute, route, `coreState.activeRoute 应更新为 ${route}`);
      }

      // 验证 bindCoreStateToSessionStore 对已投影真实字段的单向自动同步（不依赖手动 syncFromCoreState）
      sessionStoreMod.useSessionStore.getState().reset();
      const unbind = sessionStoreMod.bindCoreStateToSessionStore();
      stateMod.setConnected(true);
      stateMod.setTransportConnected(true);
      stateMod.setBusy(true);
      stateMod.setStopping(true);
      stateMod.setSession({ device: { id: "dev-proj" }, readOnly: true });
      assert.equal(sessionStoreMod.useSessionStore.getState().connected, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().transportConnected, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().busy, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().stopping, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().readOnly, true);
      assert.equal(sessionStoreMod.useSessionStore.getState().deviceId, "dev-proj");

      stateMod.setBusy(false);
      stateMod.setStopping(false);
      assert.equal(sessionStoreMod.useSessionStore.getState().busy, false);
      assert.equal(sessionStoreMod.useSessionStore.getState().stopping, false);
      unbind();

      // 解除绑定后，coreState 变更不得再自动同步到 sessionStore
      stateMod.setConnected(false);
      stateMod.setBusy(true);
      stateMod.setStopping(true);
      stateMod.setSession({ device: { id: "dev-after-unbind" }, readOnly: false });
      assert.equal(stateMod.getConnected(), false);
      assert.equal(stateMod.getBusy(), true);
      assert.equal(stateMod.getStopping(), true);
      assert.equal(stateMod.getCoreState().deviceId, "dev-after-unbind");
      assert.equal(sessionStoreMod.useSessionStore.getState().connected, true, "unbind 后 connected 变更不得再投影到 sessionStore");
      assert.equal(sessionStoreMod.useSessionStore.getState().busy, false, "unbind 后 busy 变更不得再投影到 sessionStore");
      assert.equal(sessionStoreMod.useSessionStore.getState().stopping, false, "unbind 后 stopping 变更不得再投影到 sessionStore");
      assert.equal(sessionStoreMod.useSessionStore.getState().deviceId, "dev-proj", "unbind 后 deviceId 变更不得再投影到 sessionStore");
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
  assert.equal(
    resolveWorkspaceSkillsLoadParams({ ...baseCtx, creating: false, selectedThreadId: "01a27c8b" }),
    null,
    "LP-0027：未确认 threadMeta 归属前不得抢先发 /api/read/skills",
  );
  assert.deepEqual(resolveWorkspaceSkillsLoadParams({ ...baseCtx, creating: false, selectedThreadId: "01a27c8b", threadMeta: { id: "01a27c8b" } }), {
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
          selectedScheduledAt,
          scheduledLabel: selectedScheduledAt ? "已过期定时" : "",
          goalSupported: true,
          guardSnapshot: snap,
        }).find(i => i.value === "scheduled");
        const menuDelegated = buildComposerAddMenuOptions({
          inlineDescriptions: true,
          scheduledSupported: true,
          selectedScheduledAt,
          scheduledLabel: selectedScheduledAt ? "已过期定时" : "",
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

      // 场景 5：已选定时芯片过期时，+ 菜单仍允许打开改期并透传已选标签，但直接按过期时间戳提交仍被 INVALID_SCHEDULE_TIME 拦截
      selectedScheduledAt = nowMs - 60_000;
      const r5 = readAllEntries();
      assert.equal(r5.menuDirect?.disabled, false, "已选过期定时芯片时 + 菜单仍须允许点开修改时间");
      assert.equal(r5.menuDelegated?.disabled, false);
      assert.equal(r5.menuDirect?.description, "已过期定时", "已选定时芯片必须真实透传至菜单项描述");
      assert.equal(r5.menuDelegated?.description, "已过期定时");
      const expiredSubmitSnap = buildComposerGuardSnapshot({
        connected: true,
        hasThread: true,
        backend: "antigravity",
        supportsScheduled: true,
        hasDraft: true,
        nowMs,
        scheduledAtMs: selectedScheduledAt,
      });
      assert.equal(canScheduleMessage(expiredSubmitSnap).code, ACTION_GUARD_CODES.INVALID_SCHEDULE_TIME);
      const expiredMenuFromExpiredSnap = buildComposerAddMenuOptions({
        inlineDescriptions: true,
        scheduledSupported: true,
        selectedScheduledAt,
        scheduledLabel: "已过期定时",
        guardSnapshot: expiredSubmitSnap,
      }).find(i => i.value === "scheduled");
      assert.equal(expiredMenuFromExpiredSnap?.disabled, true, "未清除旧时间戳直接按提交快照评估时必须被 guard 拦截");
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
      assert.equal(relatedMod.isMissingThreadError({ code: 403, readThreadId: "side-ephemeral-1", message: "forbidden" }, "side-ephemeral-1"), false);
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
      name: "touch 长按 500ms 打开文件菜单并置位 1200ms 点击抑制，紧随 click 被吞掉",
      pointerType: "touch",
      button: 0,
      action: "hold",
      expectMenuOpened: true,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
    },
    {
      name: "pen 长按 500ms 同样打开文件菜单并抑制 click",
      pointerType: "pen",
      button: 0,
      action: "hold",
      expectMenuOpened: true,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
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
      name: "touch pointermove 位移 > 10px 取消长按并抑制紧随合成 click（suppressClickOnCancel=true）",
      pointerType: "touch",
      button: 0,
      action: "move-cancel",
      expectMenuOpened: false,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
    },
    {
      name: "touch pointercancel 取消长按并抑制紧随合成 click（suppressClickOnCancel=true）",
      pointerType: "touch",
      button: 0,
      action: "pointercancel",
      expectMenuOpened: false,
      expectSuppressed: true,
      expectClickOpenedFile: false,
      expectPrefetch: 1,
    },
    {
      name: "touch 短按 pointerup (<500ms) 取消长按并正常走 click 打开文件",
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
      isPrimary: true,
      pointerType: row.pointerType,
      clientX: 10,
      clientY: 20,
      preventDefault: noop,
    });

    let upPrevented = false;
    let upStopped = false;
    if (row.action === "move-cancel") {
      link.dispatch("pointermove", { pointerId: 1, clientX: 25, clientY: 20 });
      t.mock.timers.tick(600);
    } else if (row.action === "pointercancel") {
      link.dispatch("pointercancel", { pointerId: 1 });
      t.mock.timers.tick(600);
    } else if (row.action === "short-up") {
      t.mock.timers.tick(200);
      link.dispatch("pointerup", { pointerId: 1 });
      t.mock.timers.tick(400);
    } else {
      t.mock.timers.tick(500);
      link.dispatch("pointerup", {
        pointerId: 1,
        preventDefault: () => {
          upPrevented = true;
        },
        stopImmediatePropagation: () => {
          upStopped = true;
        },
      });
    }

    assert.equal(menuOpens > 0, row.expectMenuOpened, `${row.name}: menuOpened`);
    assert.equal(Boolean(link.dataset.localFileClickSuppressedUntil), row.expectSuppressed, `${row.name}: suppressed`);
    assert.equal(prefetches, row.expectPrefetch, `${row.name}: prefetch`);
    if (row.action === "hold") {
      assert.equal(upPrevented && upStopped, row.expectMenuOpened, `${row.name}: pointerup blocked`);
    }

    link.dispatch("click", { button: 0, preventDefault: noop, stopImmediatePropagation: noop });
    assert.equal(fileOpens > 0, row.expectClickOpenedFile, `${row.name}: click openFile`);
  }
});

// 旧用例：scripts/harness-core-primitives.test.mjs:3574
test("[ARCH-R45 单元测试] LP-0132 engines/markdown/markdown.ts::bindLongPressPointerGesture 表驱动覆盖触发过滤、位移/取消抑制与长按打开", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { bindLongPressPointerGesture } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  assert.equal(typeof bindLongPressPointerGesture, "function", "必须导出 bindLongPressPointerGesture");
  const cases = [
    {
      name: "session-files 位移取消不抑制点击",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      key: "workspaceFileClickSuppressedUntil",
      touchOnly: true,
      action: "move-cancel",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "markdown 位移取消抑制点击",
      suppressClickOnCancel: true,
      cancelOnScroll: false,
      key: "localFileClickSuppressedUntil",
      touchOnly: false,
      action: "move-cancel",
      expectSuppressed: true,
      expectOpened: false,
    },
    {
      name: "session-files pointercancel 不抑制",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      key: "workspaceFileClickSuppressedUntil",
      touchOnly: true,
      action: "pointercancel",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "markdown pointercancel 抑制点击",
      suppressClickOnCancel: true,
      cancelOnScroll: false,
      key: "localFileClickSuppressedUntil",
      touchOnly: false,
      action: "pointercancel",
      expectSuppressed: true,
      expectOpened: false,
    },
    {
      name: "mouse 被 canTrigger 拦截",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      key: "workspaceFileClickSuppressedUntil",
      touchOnly: true,
      pointerType: "mouse",
      action: "hold",
      expectSuppressed: false,
      expectOpened: false,
    },
    {
      name: "长按 500ms 打开并阻断 pointerup",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      key: "workspaceFileClickSuppressedUntil",
      touchOnly: true,
      action: "hold",
      expectSuppressed: true,
      expectOpened: true,
    },
    {
      name: "canOpen=false 到期取消",
      suppressClickOnCancel: false,
      cancelOnScroll: true,
      key: "workspaceFileClickSuppressedUntil",
      touchOnly: true,
      canOpen: false,
      action: "hold",
      expectSuppressed: false,
      expectOpened: false,
    },
  ];
  for (const row of cases) {
    const handlers = new Map();
    const target = { isConnected: true, dataset: {}, addEventListener: (type, fn) => handlers.set(type, fn) };
    const activePressCleanups = new Set();
    let opened = false;
    let started = 0;
    const ctrl = bindLongPressPointerGesture(target, {
      suppressedUntilKey: row.key,
      suppressClickOnCancel: row.suppressClickOnCancel,
      cancelOnScroll: row.cancelOnScroll,
      activePressCleanups,
      canTrigger: row.touchOnly ? e => e.isPrimary !== false && e.button === 0 && ["touch", "pen"].includes(e.pointerType) : undefined,
      canOpen: row.canOpen === false ? () => false : undefined,
      onPressStart: () => started++,
      onLongPress: () => (opened = true),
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
    } else {
      t.mock.timers.tick(500);
      let prevented = false;
      let stopped = false;
      handlers.get("pointerup")({ pointerId: 1, preventDefault: () => (prevented = true), stopImmediatePropagation: () => (stopped = true) });
      assert.equal(prevented && stopped, row.expectOpened, row.name);
    }
    assert.equal(opened, row.expectOpened, row.name);
    assert.equal(Boolean(target.dataset[row.key]), row.expectSuppressed, row.name);
    assert.equal(ctrl.wasRecentlyOpened(), row.expectOpened, row.name);
    assert.equal(activePressCleanups.size, 0, row.name);
    if (row.pointerType === "mouse" && row.touchOnly) assert.equal(started, 0, row.name);
  }
});

// 旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:2655 & :2681 + 18-skills-effort-approval-deck.case.mjs:2687
test("LP-0135 & LP-0152：正文文件长按/拖动防误开、下一次主动左键立即生效、阅读模式与 800ms 长按 contextmenu 去重", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  const { bindLocalFileReferences } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");

  const makeLink = (filePath, bindOpts = {}) => {
    const link = createMiniEl("a", "message-file-reference", filePath);
    link.dataset.localFilePath = filePath;
    const menus = [];
    const opened = [];
    bindLocalFileReferences(
      { querySelectorAll: () => [link] },
      {
        openFile: (p, l) => opened.push(["fallback", p, l]),
        openContextMenu: (_el, p, l, pos) => {
          menus.push({ p, l, pos });
          return null;
        },
        ...bindOpts,
      },
    );
    const fire = (name, extra = {}) =>
      link.dispatch(name, {
        pointerId: 1,
        button: 0,
        isPrimary: true,
        clientX: 10,
        clientY: 20,
        preventDefault: noop,
        stopPropagation: noop,
        stopImmediatePropagation: noop,
        ...extra,
      });
    return { link, menus, opened, fire };
  };

  // 1) 旧用例 C2-0169：长按和拖动不误打开，下一次主动左键立即生效
  const h = makeLink("src/app.ts");
  h.fire("pointerdown");
  t.mock.timers.tick(500);
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.menus.length, 1);
  assert.equal(h.opened.length, 0, "长按后的合成 click 不能打开文件");
  h.fire("pointerdown");
  t.mock.timers.tick(500);
  h.fire("pointerup");
  h.fire("pointerdown");
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 1, "新的主动点击不等待上次长按抑制超时");
  h.fire("pointerdown");
  h.fire("pointermove", { clientX: 40 });
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 1, "拖动不打开文件");
  h.fire("pointerdown");
  h.fire("pointerup");
  h.fire("click");
  assert.equal(h.opened.length, 2);

  // 2) 旧用例 C2-0170：文件阅读链接保留原打开回调，正文纯文件名不新增点击行为
  const docLink = makeLink("README.md#L8", { allowFilename: true });
  docLink.fire("click");
  assert.deepEqual(docLink.opened, [["fallback", "README.md", 8]]);
  const plainLink = makeLink("README.md");
  plainLink.fire("click");
  assert.equal(plainLink.link.listeners.size, 0);
  assert.equal(plainLink.opened.length, 0);

  // 3) 旧用例 C2-1217：触屏长按 500ms 后 800ms 内（例如 600ms）补发合成 contextmenu 不重开菜单
  const touchLink = makeLink("src/touch.ts");
  touchLink.fire("pointerdown", { pointerType: "touch" });
  t.mock.timers.tick(500);
  assert.equal(touchLink.menus.length, 1);
  touchLink.fire("pointerup", { pointerType: "touch" });
  t.mock.timers.tick(600);
  touchLink.fire("contextmenu", { pointerType: "touch" });
  assert.equal(touchLink.menus.length, 1, "长按后 800ms 内补发的 contextmenu 不得中断重开菜单");
});

// 旧用例：scripts/conversation-pane-dom.test.mjs:6426 & 18-skills-effort-approval-deck.case.mjs:4388,4425,4443,4455
test("LP-0086：隐式文件路径定态保持原长与类名，且 .messages 收缩缓冲吸收 2 行→1 行与 HiDPI 裁减", async () => {
  const {
    clearScrollShrinkBuffer,
    createWidthScrollAnchor,
    decayScrollShrinkBufferOnUserScroll,
    getScrollShrinkBufferPx,
    noteScrollShrinkBaseline,
    settlePendingFileReference,
    settleScrollAfterContentChange,
  } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");

  // 1) settlePendingFileReference 保留完整原路径文本与 implicit/code 类名，不升级目录
  const prevDoc = globalThis.document;
  let replacedNode = null;
  globalThis.document = {
    createElement: tag => {
      const el = createMiniEl(tag, "", "");
      el.href = "";
      el.title = "";
      el.append = (...nodes) => el.children.push(...nodes);
      el.querySelector = sel => (sel === ".message-file-label" ? el.children.find(c => c.className === "message-file-label") || null : null);
      return el;
    },
    createTextNode: text => ({ textContent: text }),
  };
  try {
    const pendingCode = createMiniEl("code", "pending-file-reference", "crates/elves-harness/src/remote_access/history_projection.rs:128");
    pendingCode.tagName = "CODE";
    pendingCode.dataset.pendingFilePath = "crates/elves-harness/src/remote_access/history_projection.rs";
    pendingCode.dataset.pendingFileLine = "128";
    pendingCode.hasAttribute = name => name === "data-pending-file-path";
    pendingCode.replaceWith = node => {
      replacedNode = node;
    };
    assert.equal(settlePendingFileReference(pendingCode, true, { openFile: noop }), true);
    assert.ok(replacedNode, "隐式代码路径定态后应替换为链接节点");
    assert.equal(replacedNode.className, "local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code");
    assert.equal(
      replacedNode.querySelector(".message-file-label")?.textContent,
      "crates/elves-harness/src/remote_access/history_projection.rs:128",
      "隐式文件链接必须保留完整原路径文本不缩短为基名",
    );
    assert.equal(replacedNode.dataset.localFileLine, "128");
  } finally {
    globalThis.document = prevDoc;
  }

  // 2) 收缩缓冲吸收 2 行→1 行、回涨消费、allowAbsorb:false 清零、HiDPI 向下取整、短会话不生缓冲、160px 上限
  // 注：markdown.css 的 .message-file-reference--implicit / --code 样式缺失不在本包租约内，已列入 needLease/blockers。
  const makeScrollRoot = (contentHeight, clientHeight, scrollTop) => {
    const props = new Map();
    let baseContent = contentHeight;
    let curTop = scrollTop;
    const root = {
      isConnected: true,
      clientHeight,
      clientWidth: 420,
      classList: { contains: () => false },
      style: {
        setProperty: (k, v) => props.set(k, v),
        removeProperty: k => props.delete(k),
      },
      get scrollHeight() {
        return baseContent + getScrollShrinkBufferPx(root);
      },
      get scrollTop() {
        return curTop;
      },
      set scrollTop(v) {
        curTop = Math.min(Math.max(0, v), Math.max(0, this.scrollHeight - clientHeight));
      },
      setContentHeight(next) {
        baseContent = next;
        const maxTop = Math.max(0, this.scrollHeight - clientHeight);
        if (curTop > maxTop) curTop = maxTop;
      },
      cssProp: k => props.get(k),
    };
    return root;
  };
  const root = makeScrollRoot(800, 400, 400);
  const anchor = createWidthScrollAnchor({ getRoot: () => root, isFollowing: () => true });
  const base1 = noteScrollShrinkBaseline(root);
  root.setContentHeight(772);
  const mutated1 = settleScrollAfterContentChange(root, base1, { follow: true, allowAbsorb: true });
  assert.equal(mutated1, true);
  anchor.noteProgrammaticScroll(root, 400, { force: mutated1 });
  assert.equal(getScrollShrinkBufferPx(root), 28);
  assert.equal(root.cssProp("--messages-shrink-buffer"), "28px");
  assert.equal(root.scrollTop, 400);
  assert.equal(anchor.consumeProgrammaticScroll(root), true, "收缩 clamp 排队的异步 scroll 必须被抑制");

  const baseGrow = noteScrollShrinkBaseline(root);
  root.setContentHeight(800);
  settleScrollAfterContentChange(root, baseGrow, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(root), 0);

  const base2 = noteScrollShrinkBaseline(root);
  root.setContentHeight(740);
  settleScrollAfterContentChange(root, base2, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(root), 60);
  root.scrollTop = 359.4;
  assert.equal(decayScrollShrinkBufferOnUserScroll(root), 20, "HiDPI 小数位移向下取整裁减 40px 剩 20px");
  assert.equal(root.scrollTop, 359.4);

  const baseClear = noteScrollShrinkBaseline(root);
  settleScrollAfterContentChange(root, baseClear, { follow: true, allowAbsorb: false });
  assert.equal(getScrollShrinkBufferPx(root), 0);
  anchor.dispose();

  const shortRoot = makeScrollRoot(280, 400, 0);
  const shortBase = noteScrollShrinkBaseline(shortRoot);
  shortRoot.setContentHeight(220);
  settleScrollAfterContentChange(shortRoot, shortBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(shortRoot), 0);

  const capped = makeScrollRoot(1200, 600, 600);
  const capBase = noteScrollShrinkBaseline(capped);
  capped.setContentHeight(700);
  settleScrollAfterContentChange(capped, capBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(capped), 160);
  assert.equal(clearScrollShrinkBuffer(capped), 0);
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

test("request-scheduler: turnIndex / turnsAround / hydrateOutput 均归属 P0 交互读优先级且直通不被后台请求阻塞（OPT-052 ownsInFlightDedupe）", async () => {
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

    // OPT-052（阶段 3.9-6）：runScheduledRequest 必须标注 ownsInFlightDedupe=true，并在带 dedupeKey 路径把同标记透传给 acquireSlot
    assert.equal(runScheduledRequest.ownsInFlightDedupe, true, "runScheduledRequest 必须标注静态属性 ownsInFlightDedupe = true");
    let dedupeAcquireFlag = null;
    await runScheduledRequest({
      priority: REQUEST_PRIORITY.P0,
      dedupeKey: "opt052-dedupe-flag",
      run: async (_sig, acquireSlot) => {
        dedupeAcquireFlag = acquireSlot?.ownsInFlightDedupe;
        const release = await acquireSlot();
        release();
        return "ok";
      },
    });
    assert.equal(dedupeAcquireFlag, true, "带 dedupeKey 的 runScheduledRequest 传给 run 的 acquireSlot 须标注 ownsInFlightDedupe = true");
    let plainAcquireFlag = null;
    await runScheduledRequest({
      priority: REQUEST_PRIORITY.P0,
      run: async (_sig, acquireSlot) => {
        plainAcquireFlag = acquireSlot?.ownsInFlightDedupe;
        const release = await acquireSlot();
        release();
        return "ok";
      },
    });
    assert.notEqual(plainAcquireFlag, true, "无 dedupeKey 的 runScheduledRequest 不应标注 acquireSlot.ownsInFlightDedupe");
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

  // 3) @elves/ui Toast.tsx 真源锁定 760px 移动端安全区断点（AST 读取 viewport 节点的 className token，免疫类名重排与格式化）
  const toastAst = parseTsxFile(resolve(REPO_ROOT, "packages/elves-ui/src/primitives/Toast.tsx"));
  const viewportDiv = findJsxOpenings(toastAst.program, "div").find(el => getJsxStaticAttrText(el, "data-toast-viewport") === "true");
  assert.ok(viewportDiv, "Toast.tsx 必须包含 data-toast-viewport='true' 视口容器");
  const viewportClasses = getJsxClassTokens(viewportDiv);
  assert.ok(viewportClasses.has("top-[max(24px,calc(12px+var(--safe-area-top,0px)))]"), "Toast.tsx 须包含桌面端安全区 top token");
  assert.ok(viewportClasses.has("max-[760px]:top-[max(16px,calc(10px+var(--safe-area-top,0px)))]"), "Toast.tsx 须包含 760px 移动端安全区 top token");

  // 4) 代理管理器 Tailwind v4 首个 @layer 层序声明
  const mgmtStylesSrc = await readFile(resolve(REPO_ROOT, "apps/elves-management/src/styles.css"), "utf8");
  const mgmtStylesParsed = parseCss(mgmtStylesSrc, { source: "apps/elves-management/src/styles.css" });
  const firstLayer = mgmtStylesParsed.getAtRules("layer")[0];
  assert.equal(firstLayer?.prelude, "reset, tokens, theme, base, components, utilities");
});

test("LP-0092：[P1-2] 生产发送入口 composerController.submitMessage 与 usePromptComposerSubmission 接入 action-guards 实例停用拦截（搬自 harness-core-primitives.test.mjs:2279）", async () => {
  const [composerCtrlMod, storesMod, instMod, themeMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/index.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/session/instances.ts"),
    import(pathToFileURL(resolve(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href),
  ]);
  const prevSessionInstances = themeMod.appearance.sessionInstances;
  const prevCatalog = [...instMod.sessionInstances];

  try {
    themeMod.appearance.sessionInstances = {
      "codex:local": false,
      "claude:local": true,
      "antigravity:local": true,
    };
    instMod.setSessionInstances([
      { id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true, legacyDefault: true },
      { id: "claude:local", backend: "claude", label: "Claude", ready: true, installed: true, legacyDefault: true },
      { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true, legacyDefault: false },
    ]);

    const live = storesMod.createThreadLiveStore();
    const receipt = storesMod.createReceiptStore();
    const sb = storesMod.createSidebarStore();
    const sessionStore = storesMod.useSessionStore;
    sessionStore.getState().reset();
    sessionStore.setState({ authenticated: true, connected: true, readOnly: false, deviceId: "dev-92" });

    const apiCalls = [];
    const notices = [];
    let seq = 0;
    const composer = composerCtrlMod.createComposerController({
      transport: {
        requestJson: async (reqPath, body) => {
          apiCalls.push({ reqPath, body });
          return { state: "completed", result: { ok: true, threadId: `${body.backend}-created-${++seq}` } };
        },
        getAuthScope: () => "scope-92",
        getAuthEpoch: () => receipt.getState().authEpoch,
        randomId: () => `id-92-${++seq}`,
        isReadOnly: () => false,
      },
      threadLiveStore: live,
      receiptStore: receipt,
      sidebarStore: sb,
      sessionStore,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    });

    // 1) 停用 codex:local，启用 claude:local / antigravity:local -> 新建 Claude 与 Antigravity 正确放行
    const claudeOk = await composer.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:local",
      draft: { text: "新建已启用 Claude" },
    });
    assert.equal(claudeOk.status, "completed", "停用 codex:local 时新建已启用 Claude 必须放行发送");
    const agyOk = await composer.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "antigravity",
      instanceId: "antigravity:local",
      draft: { text: "新建已启用 Antigravity" },
    });
    assert.equal(agyOk.status, "completed", "停用 codex:local 时新建已启用 Antigravity 必须放行发送");
    assert.equal(apiCalls.length, 2);

    // 2) 新建已停用的 codex:local -> 必须被 action-guards 精确拦截（0 新增请求 + 提示停用原因）
    const codexBlocked = await composer.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "codex",
      instanceId: "codex:local",
      draft: { text: "新建已停用 Codex" },
    });
    assert.equal(codexBlocked.status, "cancelled", "新建已停用 codex:local 必须被拦截");
    assert.equal(apiCalls.length, 2, "已停用实例拦截不得发起 /api/action/create 请求");
    assert.ok(
      notices.some(n => n.isErr && /已.*停用/.test(n.msg)),
      "已停用实例拦截必须给出停用原因提示",
    );

    // 3) 反向：启用 codex:local、停用 claude:local -> 新建 Claude 被精确拦截，新建 Codex 放行
    notices.length = 0;
    themeMod.appearance.sessionInstances["codex:local"] = true;
    themeMod.appearance.sessionInstances["claude:local"] = false;
    const claudeBlocked = await composer.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:local",
      draft: { text: "新建已停用 Claude" },
    });
    assert.equal(claudeBlocked.status, "cancelled", "反向停用 claude:local 后新建 Claude 必须被拦截");
    assert.equal(apiCalls.length, 2, "反向停用 claude:local 后不得发起 /api/action/create 请求");
    assert.ok(notices.some(n => n.isErr && /已.*停用/.test(n.msg)));

    const codexAllowed = await composer.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "codex",
      instanceId: "codex:local",
      draft: { text: "新建已启用 Codex" },
    });
    assert.equal(codexAllowed.status, "completed", "重新启用 codex:local 后新建 Codex 必须放行");
    assert.equal(apiCalls.length, 3);
    composer.dispose();

    // 4) usePromptComposerSubmission（React 提交入口）同样接入实例停用拦截
    const [{ createServer }, React, { renderToStaticMarkup }] = await Promise.all([import("vite"), import("react"), import("react-dom/server")]);
    const viteServer = await createServer({
      configFile: resolve(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: resolve(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const lifecycleMod = await viteServer.ssrLoadModule("/src/workspace/conversation/usePromptComposerLifecycle.tsx");
      let submitted = 0;
      let captured = null;
      function ProbeInstSub({ props }) {
        captured = lifecycleMod.usePromptComposerSubmission(props);
        return null;
      }
      renderToStaticMarkup(
        React.createElement(ProbeInstSub, {
          props: {
            backend: "claude",
            creating: true,
            selectedInstanceId: "claude:local",
            instanceDisabled: true,
            capabilities: { readOnly: false, canSend: true, canUseSkills: true },
            text: "已停用实例 UI 提交",
            onTextChange: () => {},
            connected: true,
            onSubmit: () => {
              submitted += 1;
            },
          },
        }),
      );
      captured.submitCurrentPrompt();
      assert.equal(submitted, 0, "instanceDisabled=true 时 usePromptComposerSubmission 必须拦截提交");
    } finally {
      await viteServer.close();
    }
  } finally {
    themeMod.appearance.sessionInstances = prevSessionInstances;
    instMod.setSessionInstances(prevCatalog);
  }
});

// ---------------------------------------------------------------------------
// LPK-composer-send-p0-03：LP-0059 / LP-0060 / LP-0093 / LP-0540 / LP-0541
// ---------------------------------------------------------------------------

// 旧用例来源：scripts/harness-core-primitives.test.mjs:1744, 1894, 3145 (C2-0112, C2-0113, C2-0119)
test("LP-0059：composerController 真实 quotaLimited 拦截即时发送并放行合法定时消息、拦截过期定时时间、队列编辑态环境门禁及运行中 canQueueMessage 终审", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const requests = [];
  const notices = [];
  const nowMs = 1_800_000_000_000;

  liveStore.getState().ingestThreadMeta("t-lp59", {
    id: "t-lp59",
    backend: "antigravity",
    quotaLimited: true,
    status: { type: "idle" },
    capabilities: { queue: false, supportsSteering: false, goalComposer: true },
  });

  const ctrl = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    transport: {
      now: () => nowMs,
      randomId: () => `lp59-${requests.length + 1}`,
      getAuthScope: () => "scope-lp59",
      requestJson: async (path, body) => {
        requests.push({ path, body });
        return { state: "completed", result: { ok: true, threadId: body?.threadId, deliveryState: body?.sendMode === "queue" ? "queued" : "accepted" } };
      },
    },
  });

  // 1) quotaLimited=true 拦截普通即时发送并提示额度受限，0 次请求
  const blockedImmediate = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    capabilities: { scheduledMessages: true, sessionSendMode: true },
    draft: { text: "普通即时消息" },
  });
  assert.equal(blockedImmediate.status, "cancelled", "quotaLimited=true 必须拦截普通即时发送");
  assert.equal(requests.length, 0, "quotaLimited=true 不得向后端发起 /api/action/send");
  assert.match(notices.at(-1)?.msg || "", /额度/, "必须提示额度受限原因");

  // 2) quotaLimited=true 下合法未来定时发送放行，过期定时时间拦截
  const expiredSched = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    capabilities: { scheduledMessages: true, sessionSendMode: true },
    draft: { text: "过期定时消息", scheduledAtMs: nowMs - 5_000 },
  });
  assert.equal(expiredSched.status, "cancelled", "过期定时时间不得穿透提交");
  assert.equal(requests.length, 0);
  assert.equal(notices.at(-1)?.msg, "请选择未来 24 小时内的时间");

  const validSched = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    capabilities: { scheduledMessages: true, sessionSendMode: true },
    draft: { text: "未来定时消息", scheduledAtMs: nowMs + 20 * 60_000 },
  });
  assert.equal(validSched.status, "completed", "quotaLimited=true 下合法未来定时发送必须放行");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/action/createScheduledMessage");

  // 3) 队列编辑态下断线禁止跳过环境门禁；在线可写时正常放行
  notices.length = 0;
  const offlineQueuedEdit = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    connected: false,
    editingQueued: true,
    capabilities: { scheduledMessages: true, sessionSendMode: true },
    draft: { text: "离线队列编辑" },
  });
  assert.equal(offlineQueuedEdit.status, "cancelled", "队列编辑态断线禁止跳过环境门禁");
  assert.equal(requests.length, 1);

  // 4) 运行中入队经 canQueueMessage 终审：supportsQueue=false 拦截并提示，supportsQueue=true 放行
  liveStore.getState().ingestThreadMeta("t-lp59", {
    id: "t-lp59",
    backend: "antigravity",
    quotaLimited: false,
    status: { type: "running" },
    capabilities: { queue: false, supportsSteering: false, goalComposer: true },
  });
  notices.length = 0;
  const blockedQueue = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    readLiveRunningState: () => true,
    capabilities: { sessionSendMode: true },
    draft: { text: "运行中入队", sendMode: "queue" },
  });
  assert.equal(blockedQueue.status, "cancelled", "supportsQueue=false 时运行中入队必须经 canQueueMessage 拦截");
  assert.equal(requests.length, 1);
  assert.match(notices.at(-1)?.msg || "", /暂不支持消息排队/);

  liveStore.getState().ingestThreadMeta("t-lp59", {
    id: "t-lp59",
    backend: "antigravity",
    quotaLimited: false,
    status: { type: "running" },
    capabilities: { queue: true, supportsSteering: false, goalComposer: true },
  });
  const allowedQueue = await ctrl.submitMessage({
    creating: false,
    threadId: "t-lp59",
    backend: "antigravity",
    readLiveRunningState: () => true,
    capabilities: { sessionSendMode: true },
    draft: { text: "运行中入队放行", sendMode: "queue" },
  });
  assert.equal(allowedQueue.status, "queued");
  assert.equal(requests.length, 2);
  ctrl.dispose();
});

// 旧用例来源：scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:832, 2535, 3453, 3478 (C2-0188, C2-0208, C2-0223, C2-0224)
test("LP-0060：editMessage 404 sendState 排除 queued、unifiedStagedInputs 跨实例暂存图门控、编辑/队列草稿态 Fast 与模型锁定规则", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  const [auxMod, viewModelMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts"),
  ]);

  // 1) C2-0188：Claude & Codex 双后端历史编辑未知回执 404 后经 /api/read/sendState 核对，queued 返回 unknown，accepted 才确认成功
  for (const backend of ["claude", "codex"]) {
    const tid = backend === "claude" ? "claude-11111111-2222-4333-8444-555555555555" : "11111111-2222-4333-8444-555555555555";
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    let sendStateDelivery = "queued";
    const sendStateCalls = [];
    const ctrl = createComposerController({
      threadLiveStore: liveStore,
      receiptStore,
      sessionStore: useSessionStore,
      transport: {
        getAuthScope: () => "scope-c2-0188",
        requestJson: async (path, body) => {
          if (path === "/api/read/operation") {
            throw Object.assign(new Error("not found"), { code: 404 });
          }
          if (path === "/api/read/sendState") {
            sendStateCalls.push(body);
            return { confirmed: true, threadId: tid, clientUserMessageId: body.clientUserMessageId, deliveryState: sendStateDelivery };
          }
          return {};
        },
      },
    });
    const coreStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
    const prevSess = coreStateMod.session;
    coreStateMod.setSession({ device: { id: "dev-188" }, capabilities: { queueSendRecovery: true } });
    try {
      receiptStore.getState().setPending("main", {
        clientMessageId: "edit-client-188",
        receiptId: "rcpt-188",
        threadId: tid,
        action: "editMessage",
        state: "unknown",
        scope: "scope-c2-0188",
        authEpoch: receiptStore.getState().authEpoch,
      });
      const rQueued = await ctrl.pollPendingReceipt("main", "rcpt-188", { threadId: tid, clientUserMessageId: "edit-client-188" });
      assert.equal(rQueued.state, "unknown", `${backend} editMessage 仅 queued 证据不得确认成功`);
      sendStateDelivery = "accepted";
      const rAccepted = await ctrl.pollPendingReceipt("main", "rcpt-188", { threadId: tid, clientUserMessageId: "edit-client-188" });
      assert.equal(rAccepted.state, "completed", `${backend} editMessage deliveryState=accepted 必须确认成功`);
      assert.equal(sendStateCalls.length, backend === "claude" ? 3 : 2);
    } finally {
      coreStateMod.setSession(prevSess);
      ctrl.dispose();
    }
  }

  // 2) C2-0208：unifiedStagedInputs=true 三端新建带暂存图放行，false 时关闭旧门控拦截
  const stagedImg = { name: "screenshot.png", mime: "image/png", size: 128, staged: { id: "00000000-0000-4000-8000-000000000011", index: 0, entries: 1 } };
  for (const [backend, instanceId] of [
    ["antigravity", "antigravity:local"],
    ["codex", "codex:local"],
    ["claude", "claude:local"],
  ]) {
    for (const unifiedStagedInputs of [true, false]) {
      const liveStore = createThreadLiveStore();
      const receiptStore = createReceiptStore();
      const calls = [];
      const notices = [];
      const ctrl = createComposerController({
        threadLiveStore: liveStore,
        receiptStore,
        sessionStore: useSessionStore,
        onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
        transport: {
          requestJson: async (path, body) => {
            calls.push({ path, body });
            return { state: "completed", result: { ok: true, threadId: `${backend}-created` } };
          },
        },
      });
      const caps = {
        unifiedStagedInputs,
        desktopCodexImageInput: false,
        imageInput: true,
        claudeSessions: true,
        antigravitySessions: true,
      };
      const outcome = await ctrl.submitMessage({
        creating: true,
        projectId: "proj-1",
        backend,
        instanceId,
        capabilities: caps,
        draft: { text: "带暂存图", images: [stagedImg] },
      });
      if (unifiedStagedInputs) {
        assert.equal(outcome.status, "completed", `unifiedStagedInputs=true 时 ${backend} 新建暂存图必须放行`);
        assert.equal(calls.length, 1);
      } else {
        assert.notEqual(outcome.status, "completed", `unifiedStagedInputs=false 时 ${backend} 暂存图必须拦截`);
        assert.equal(calls.length, 0);
        assert.match(notices.at(-1)?.msg || outcome.error || "", /原图/);
      }
      ctrl.dispose();
    }
  }

  // 3) C2-0223：消息编辑与队列草稿态不禁用 Fast，实际提交(busySending)、回执待确认(hasPendingReceipt)或断连仍锁定
  const fastBaseInput = {
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    creating: false,
    selectedThreadId: "t-fast-60",
    selectedModelId: "gpt-6.1-sol",
    modelCatalog: {
      models: [{ id: "gpt-6.1-sol" }],
      loadedAt: Date.now(),
      ready: true,
      fastModeAvailability: { available: true },
      fastModeOwner: "owner-1",
    },
    fastOwner: "owner-1",
    preference: false,
    writing: false,
    connected: true,
    readOnly: false,
  };
  for (const patch of [{ editingMessage: true }, { editingQueued: true }]) {
    const view = auxMod.resolveComposerFastModeView({ ...fastBaseInput, ...patch });
    assert.equal(view.state?.disabled, false, `编辑/队列草稿标记 (${JSON.stringify(patch)}) 不能禁用 Fast`);
  }
  for (const patch of [{ busySending: true }, { hasPendingReceipt: true }, { connected: false }]) {
    const view = auxMod.resolveComposerFastModeView({ ...fastBaseInput, ...patch });
    assert.equal(view.state?.disabled, true, `提交中/回执待确认/断连 (${JSON.stringify(patch)}) 必须锁定 Fast`);
  }

  // 4) C2-0224：buildPromptComposerRuntimeView 正确透传 editingMessage 与 busyStopping 给 resolveModelButtonDisabled
  const modelIdleEdit = viewModelMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: { readOnly: false, canSend: true, canUseSkills: true },
      text: "hello",
      onTextChange: noop,
      connected: true,
      sending: false,
      editingMessage: true,
    },
    { selectedThreadId: "t-m1", sessionCapabilities: {}, threadMeta: { id: "t-m1", backend: "codex" } },
  );
  assert.equal(modelIdleEdit.modelBtnDisabled, false, "消息编辑空闲态仍可选择后续模型");
  const modelBusyEdit = viewModelMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: { readOnly: false, canSend: true, canUseSkills: true },
      text: "hello",
      onTextChange: noop,
      connected: true,
      sending: true,
      editingMessage: true,
    },
    { selectedThreadId: "t-m1", sessionCapabilities: {}, threadMeta: { id: "t-m1", backend: "codex" } },
  );
  assert.equal(modelBusyEdit.modelBtnDisabled, true, "消息编辑提交中必须锁定模型按钮");
  const modelPendingEdit = viewModelMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      capabilities: { readOnly: false, canSend: true, canUseSkills: true },
      text: "hello",
      onTextChange: noop,
      connected: true,
      sending: false,
      editingMessage: true,
      pendingReceipts: [{ id: "r1", kind: "pending", title: "待确认" }],
    },
    { selectedThreadId: "t-m1", sessionCapabilities: {}, threadMeta: { id: "t-m1", backend: "codex" } },
  );
  assert.equal(modelPendingEdit.modelBtnDisabled, true, "消息编辑回执待确认时必须锁定模型按钮");
});

// 旧用例来源：scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:1147, 3614, 3632, 3660, 3719, 4244, 5082, 5964, 5994
test("LP-0093：历史回退失败安全回填主输入区(C2-0191)、Fast 全状态机、AGY 关闭弹层恢复 5s 复查与退避、Claude 断连留缓存与容量计算", async () => {
  const { resolveRevertedEditComposerBackfill } = await loadComposerControllerIsolated();
  const [auxMod, metricsMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts"),
  ]);

  // 1) C2-0191：历史已回退但后续发送失败时安全回填主输入框（含 Unicode 码点行内短引用剥离与非空/内联胶囊防覆盖）
  assert.equal(typeof resolveRevertedEditComposerBackfill, "function", "composerController 必须导出 resolveRevertedEditComposerBackfill");
  const restored = resolveRevertedEditComposerBackfill({
    editText: "请解释「旧代码」细节",
    originalText: "请解释「旧代码」",
    editQuotes: [{ id: "tq-1", kind: "file", text: "const a = 1;" }],
    editInlineQuotes: [{ id: "iq-1", kind: "message", text: "旧代码", placement: "inline", promptRange: [3, 8] }],
    currentDraft: { text: "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] },
  });
  assert.ok(restored, "主输入区为空时必须返回回填草稿");
  assert.equal(restored.text, "请解释细节");
  assert.equal(restored.inlineQuotes.length, 1);
  assert.equal(restored.inlineQuotes[0]._offset, 3);
  assert.equal(restored.quotes.length, 1);
  const blockedByInline = resolveRevertedEditComposerBackfill({
    editText: "修改后待重发内容",
    originalText: "旧问题",
    currentDraft: { text: "", skills: [{ name: "s", path: "/a", _offset: 0, _order: 0 }], fileMentions: [], inlineQuotes: [], quotes: [] },
  });
  assert.equal(blockedByInline, null, "主输入区已有内联胶囊时绝不得覆盖");

  // 2) C2-0226..0231：Fast 管理员禁用可关不可开、防连点与切会话隔离、新建草稿不发写请求、不支持模型零写请求
  const fastWrites = [];
  let fastCtx = {
    authScope: "scope-f",
    backend: "codex",
    instanceId: "codex:local",
    creating: false,
    threadId: "thread-fast-a",
    modelId: "gpt-6.1-sol",
    nativeConnectionVersion: 1,
    busySending: false,
    hasPendingReceipt: false,
  };
  const appliedFast = [];
  let draftFastSaved = null;
  const fastCtrl = auxMod.createFastModeController({
    getContext: () => fastCtx,
    setFastMode: (threadId, enabled, extra) =>
      new Promise(resolve => {
        fastWrites.push({ threadId, enabled, extra, resolve });
      }),
    onPersistDraftFast: enabled => {
      draftFastSaved = enabled;
    },
    onApplyThreadFast: (threadId, enabled) => appliedFast.push({ threadId, enabled }),
    onReloadModels: async () => {},
    onReloadThread: async () => {},
    showNotice: noop,
  });
  // 2a) 防连点 + 切会话迟到回执不改变新会话
  const firstOp = fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  await fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(fastWrites.length, 1, "在途期间连点不得发出第二次 setFast");
  fastCtx = { ...fastCtx, threadId: "thread-fast-b" };
  fastWrites[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
  await firstOp;
  assert.equal(appliedFast.at(-1)?.threadId, "thread-fast-a");
  // 2b) 管理员禁用后可关闭旧偏好，不可再开启
  const disableOp = fastCtrl.toggle({ nextEnabled: false, supported: false, canDisable: true });
  assert.equal(fastWrites.length, 2);
  fastWrites[1].resolve({ threadId: "thread-fast-b", model: "gpt-6.1-sol", supported: true, enabled: false });
  await disableOp;
  await fastCtrl.toggle({ nextEnabled: true, supported: false, canDisable: false });
  assert.equal(fastWrites.length, 2, "管理员禁用后不得再次开启");
  // 2c) 提交中/回执待确认时 toggle 必须被拦截
  fastCtx = { ...fastCtx, busySending: true };
  await fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(fastWrites.length, 2, "busySending=true 时不得提交 setFast");
  fastCtx = { ...fastCtx, busySending: false, hasPendingReceipt: true };
  await fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(fastWrites.length, 2, "hasPendingReceipt=true 时不得提交 setFast");
  // 2d) 新建草稿仅持久化本地草稿，不发 setFast
  fastCtx = { ...fastCtx, creating: true, threadId: null, hasPendingReceipt: false };
  await fastCtrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
  assert.equal(draftFastSaved, true);
  assert.equal(fastWrites.length, 2);

  // 3) C2-0238 & C2-0252：AGY 额度 1.5s->关闭弹层恢复 5s 复查、退避期不顺延与在途点击补读本地明细；Claude 断连留缓存与取消防覆盖
  let now = 1_800_000_000_000;
  let timerSeq = 0;
  const timers = new Map();
  const quotaReqs = [];
  const emitted = [];
  const quotaCtrl = auxMod.createInstanceQuotaController({
    now: () => now,
    setTimer: (cb, delay) => {
      const id = ++timerSeq;
      timers.set(id, { cb, delay });
      return id;
    },
    clearTimer: id => timers.delete(id),
    isDocumentHidden: () => false,
    requestQuota: params =>
      new Promise((resolve, reject) => {
        quotaReqs.push({ params, resolve, reject });
      }),
    onChange: summary => emitted.push(summary),
  });
  const agyInput = {
    authenticated: true,
    connected: true,
    creating: false,
    selectedThreadId: "antigravity-session",
    activeBackend: "antigravity",
    activeInstanceId: "antigravity:local",
    capabilities: { antigravityUsage: true, claudeSubscriptionUsage: true },
    authScope: "scope-q",
  };
  const mkAgyUsage = used5h => ({
    source: "antigravity-native-usage",
    observedAtMs: now,
    hostLocal: true,
    groups: [
      {
        id: "gemini",
        label: "Gemini",
        observedAtMs: now,
        fiveHour: { usedPercentage: used5h, resetsAt: new Date(now + 7_200_000).toISOString() },
        sevenDay: { usedPercentage: 23, resetsAt: new Date(now + 500_000_000).toISOString() },
      },
    ],
    fiveHour: { usedPercentage: used5h, resetsAt: new Date(now + 7_200_000).toISOString() },
  });
  const flushMicro = () => new Promise(r => setImmediate(r));
  quotaCtrl.sync(agyInput);
  quotaReqs[0].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "agy-s1",
    usage: mkAgyUsage(87),
    refreshing: false,
    cacheStatus: { state: "fresh", error: null, retryAfterMs: 60_000 },
  });
  await flushMicro();
  // 弹层打开且无预测 + refreshing=true -> 1.5s 快速复查；关闭弹层后必须立即重排恢复 5s 常规复查
  now += 60_005;
  quotaCtrl.sync(agyInput);
  quotaCtrl.refresh({ manual: true, verifyAccount: true, tipOpen: true });
  assert.equal(quotaReqs.length, 2, "在途期间点开弹层不并发第二请求");
  quotaReqs[1].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "agy-s1",
    usage: mkAgyUsage(87),
    refreshing: true,
    cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flushMicro();
  assert.equal(quotaReqs.length, 3, "在途普通轮询返回后须立即补发 includeLocal 刷新");
  assert.equal(quotaReqs[2].params.includeLocal, true);
  quotaReqs[2].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "agy-s1",
    usage: mkAgyUsage(87),
    refreshing: true,
    cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flushMicro();
  assert.equal([...timers.values()].at(-1)?.delay, 1505, "弹层打开且无预测时 refreshing=true 按 1.5s 快速复查");
  quotaCtrl.refresh({ tipOpen: false });
  assert.equal([...timers.values()].at(-1)?.delay, 5005, "关闭弹层后 refreshing=true 必须立即重排恢复 5s 常规复查");

  // 3b) C2-0252：Claude 断连暂停中止在途请求但保留缓存，重连补读且取消的旧请求迟到不能覆盖
  const claudeInput = { ...agyInput, selectedThreadId: "claude-s1", activeBackend: "claude", activeInstanceId: "claude:local" };
  const mkClaudeUsage = used5h => ({
    source: "claude-native-usage",
    observedAtMs: now,
    fiveHour: { usedPercentage: used5h, resetsAt: new Date(now + 7_200_000).toISOString() },
    sevenDay: { usedPercentage: 12, resetsAt: new Date(now + 500_000_000).toISOString() },
  });
  quotaCtrl.sync(claudeInput);
  const cReq0 = quotaReqs.at(-1);
  cReq0.resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:local",
    usage: mkClaudeUsage(24),
  });
  await flushMicro();
  now += 61_000;
  quotaCtrl.sync(claudeInput);
  const cReqAborted = quotaReqs.at(-1);
  quotaCtrl.sync({ ...claudeInput, connected: false });
  assert.equal(cReqAborted.params.signal.aborted, true, "断连暂停必须中止在途 Claude 额度请求");
  assert.notEqual(emitted.at(-1), null, "断连暂停必须保留缓存展示不隐藏");
  quotaCtrl.sync({ ...claudeInput, connected: true });
  const cReqNew = quotaReqs.at(-1);
  cReqAborted.resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:local",
    usage: mkClaudeUsage(99),
  });
  await flushMicro();
  assert.equal(emitted.at(-1)?.windows?.[0]?.remainingPercent, 76, "已取消的旧请求迟到不得覆盖缓存");
  cReqNew.resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:local",
    usage: mkClaudeUsage(30),
  });
  await flushMicro();
  assert.equal(emitted.at(-1)?.windows?.[0]?.remainingPercent, 70);
  quotaCtrl.dispose();

  // 4) C2-0267 / C2-0268：模型容量优先于配置窗口，Codex 原生 475k 优先，提前压缩比例不改分母
  assert.equal(
    metricsMod.buildContextUsageRingPresentation(
      { modelContextWindow: 1_000_000, compaction: { windowTokens: 600_000, triggerPercent: 90 }, last: { totalTokens: 215_496 } },
      true,
    ).singleLineText,
    "215.5k / 22%，1M",
  );
  assert.equal(
    metricsMod.buildContextUsageRingPresentation(
      { modelContextWindow: undefined, compaction: { windowTokens: 600_000, triggerPercent: 50 }, last: { totalTokens: 215_496 } },
      true,
    ).singleLineText,
    "215.5k / 36%，600k",
  );
  assert.equal(
    metricsMod.buildContextUsageRingPresentation({ modelContextWindow: 475_000, compaction: { windowTokens: 900_000 }, last: { totalTokens: 194_100 } }, true)
      .singleLineText,
    "194.1k / 41%，475k",
  );
});

// 旧实现来源：assets/harness/features/composer/session-send-controller.js:1517-1689 (sendSessionMessage#part1 / notifyPreSendBlock)
test("LP-0540：发前安全门禁（删除锁定/编辑态/5类notifyPreSendBlock精确文案）与新建会话 Codex/Claude/AGY 三项记忆预读及二次核对", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const calls = [];
  const notices = [];
  const ctrl = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    transport: {
      getAuthScope: () => "scope-540",
      requestJson: async (path, body) => {
        calls.push({ path, body });
        return { state: "completed", result: { ok: true, threadId: body?.threadId || "created-540" } };
      },
    },
  });

  // 1) 删除锁定与消息编辑态拦截
  const delOut = await ctrl.submitMessage({ creating: false, threadId: "t-540", backend: "codex", deleting: true, draft: { text: "hi" } });
  assert.equal(delOut.status, "cancelled");
  const editOut = await ctrl.submitMessage({ creating: false, threadId: "t-540", backend: "codex", editingMessage: true, draft: { text: "hi" } });
  assert.equal(editOut.status, "cancelled");
  assert.equal(calls.length, 0);

  // 2) notifyPreSendBlock 精确提示：待确认回执 / 附件读取中 / Fast 保存中 / 权限保存中 / 额度受限
  const cases = [
    { input: { hasPendingReceipt: true }, expectMsg: "上次操作结果尚未确认，请先核对回执后再发送。", expectErr: true },
    { input: { attachmentsLoading: true }, expectMsg: "附件正在读取，请稍候再发送", expectErr: false },
    { input: { fastSaving: true }, expectMsg: "正在保存 Fast 设置，请稍后再发送", expectErr: false },
    { input: { permissionsSaving: true }, expectMsg: "正在保存权限，请稍后发送", expectErr: false },
    { input: { quotaLimited: true }, expectMsg: /额度/, expectErr: true },
  ];
  for (const c of cases) {
    notices.length = 0;
    const out = await ctrl.submitMessage({ creating: false, threadId: "t-540", backend: "codex", ...c.input, draft: { text: "hi" } });
    assert.equal(out.status, "cancelled", `预期拦截: ${JSON.stringify(c.input)}`);
    assert.equal(calls.length, 0);
    if (typeof c.expectMsg === "string") {
      assert.equal(notices.at(-1)?.msg, c.expectMsg);
    } else {
      assert.match(notices.at(-1)?.msg || "", c.expectMsg);
    }
    assert.equal(notices.at(-1)?.isErr, c.expectErr);
  }

  // 3) 新建 Codex（codexSessionDefaults=true）：失败提示「无法确认新会话模型：…」且不提交
  notices.length = 0;
  const codexDefaultFail = await ctrl.submitMessage({
    creating: true,
    projectId: "p-1",
    backend: "codex",
    instanceId: "codex:local",
    capabilities: { codexSessionDefaults: true },
    loadCodexCreationDefaults: async () => {
      throw new Error("默认模型超时");
    },
    loadModelsForCreate: async () => ({ models: [], loadedAt: 1 }),
    draft: { text: "新建 Codex" },
  });
  assert.equal(codexDefaultFail.status, "cancelled");
  assert.equal(calls.length, 0);
  assert.equal(notices.at(-1)?.msg, "无法确认新会话模型：默认模型超时");
  assert.equal(notices.at(-1)?.isErr, true);

  // 4) 新建 Claude/AGY 记忆三项设置：allowStaleCache=true 预读、失败提示与空目录提示、等待后二次状态核对
  for (const [backend, label] of [
    ["claude", "Claude"],
    ["antigravity", "Antigravity"],
  ]) {
    const seenOpts = [];
    notices.length = 0;
    const emptyModelsOut = await ctrl.submitMessage({
      creating: true,
      projectId: "p-1",
      backend,
      instanceId: `${backend}:local`,
      capabilities: { sessionPermissions: true, claudeSessions: true, antigravitySessions: true },
      rememberedNewChat: { model: "m-1", permissionMode: "default" },
      loadModelsForCreate: async opts => {
        seenOpts.push(opts);
        return { models: [], loadedAt: 0 };
      },
      loadPermissionsForCreate: async () => ({ ok: true }),
      draft: { text: `新建 ${label}` },
    });
    assert.equal(emptyModelsOut.status, "cancelled");
    assert.equal(calls.length, 0);
    assert.equal(seenOpts[0]?.allowStaleCache, true, "OPT-001 必须携带 allowStaleCache: true 复用 7 天内快照");
    assert.equal(notices.at(-1)?.msg, `无法确认 ${label} 新会话设置：模型目录尚未就绪，请稍后重试`);

    notices.length = 0;
    const permFailOut = await ctrl.submitMessage({
      creating: true,
      projectId: "p-1",
      backend,
      instanceId: `${backend}:local`,
      capabilities: { sessionPermissions: true, claudeSessions: true, antigravitySessions: true },
      rememberedNewChat: { permissionMode: "default" },
      loadPermissionsForCreate: async () => {
        throw new Error("权限接口失败");
      },
      draft: { text: `新建 ${label}` },
    });
    assert.equal(permFailOut.status, "cancelled");
    assert.equal(calls.length, 0);
    assert.equal(notices.at(-1)?.msg, `无法确认 ${label} 新会话设置：权限接口失败`);
  }
  ctrl.dispose();
});

// 旧实现来源：assets/harness/features/composer/session-send-controller.js:1760-1912 (sendSessionMessage#part2)
test("LP-0541：发送前 8 项能力与互斥校验、canSendMessage/canQueueMessage 单源门禁及 queueInsertAnchor 能力门控", async () => {
  const { createComposerController, createThreadLiveStore, createReceiptStore, useSessionStore } = await loadComposerControllerIsolated();
  useSessionStore.getState().reset();
  const liveStore = createThreadLiveStore();
  const receiptStore = createReceiptStore();
  const calls = [];
  const notices = [];
  const ctrl = createComposerController({
    threadLiveStore: liveStore,
    receiptStore,
    sessionStore: useSessionStore,
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    transport: {
      getAuthScope: () => "scope-541",
      requestJson: async (path, body) => {
        calls.push({ path, body });
        return { state: "completed", result: { ok: true, threadId: body?.threadId || "created-541" } };
      },
    },
  });

  const fullCaps = {
    quotedReferences: true,
    localFileInput: true,
    imageInput: true,
    unifiedStagedInputs: true,
    projectlessCreation: true,
    queueInsertAnchor: true,
    claudeSessions: true,
    antigravitySessions: true,
  };

  // 1) 8 项能力与互斥校验逐项拦截并报精确文案，0 次请求
  const blockCases = [
    {
      name: "目标模式与引用互斥",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: fullCaps,
        draft: { text: "执行目标", goalMode: true, quotes: [{ id: "q1", kind: "message", text: "引用" }] },
      },
      expect: "目标模式暂不支持附带引用，请先清空引用或取消目标模式。",
    },
    {
      name: "非 goalMode 但正文精确命中 /goal 且带引用",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: fullCaps,
        draft: { text: "/goal 完成测试", quotes: [{ id: "q1", kind: "message", text: "引用" }] },
      },
      expect: "目标模式暂不支持附带引用，请先清空引用或取消目标模式。",
    },
    {
      name: "服务端不支持 quotedReferences",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: { ...fullCaps, quotedReferences: false },
        draft: { text: "说明", quotes: [{ id: "q1", kind: "message", text: "引用" }] },
      },
      expect: "当前运行的服务尚不支持内容引用，请更新程序后再发送；引用已保留。",
    },
    {
      name: "草稿含原排队消息远程附件",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: fullCaps,
        draft: { text: "带旧附件", attachments: [{ id: "a1", kind: "remote-file", name: "old.txt" }] },
      },
      expect: "草稿含原排队消息的附件，请重新添加或移除这些附件后发送；修改已保留。",
    },
    {
      name: "原图 staged 不支持（非统一暂存 + 非本机 Codex）",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "claude",
        capabilities: { ...fullCaps, unifiedStagedInputs: false, desktopCodexImageInput: true },
        draft: { text: "发原图", images: [{ name: "a.png", staged: { id: "s1", index: 0, entries: 1 } }] },
      },
      expect: "草稿中的原图只能在支持原图发送的本机 Codex 会话使用，附件已保留。",
    },
    {
      name: "服务端不支持 localFileInput",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: { ...fullCaps, localFileInput: false },
        draft: { text: "发文件", files: [{ path: "/tmp/a.txt", name: "a.txt" }] },
      },
      expect: "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。",
    },
    {
      name: "服务端不支持 imageInput",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "codex",
        capabilities: { ...fullCaps, imageInput: false },
        draft: { text: "发图片", images: [{ name: "a.png", dataUrl: "data:image/png;base64,AA==" }] },
      },
      expect: "当前服务版本尚不支持图片发送，附件已保留，请先更新程序。",
    },
    {
      name: "Antigravity 原生目标需填写目标描述",
      input: {
        creating: false,
        threadId: "t-541",
        backend: "antigravity",
        capabilities: fullCaps,
        draft: { text: "   ", goalMode: true },
      },
      expect: "Antigravity 原生目标需要填写目标描述",
    },
    {
      name: "服务端不支持 projectlessCreation",
      input: {
        creating: true,
        projectId: "",
        backend: "codex",
        capabilities: { ...fullCaps, projectlessCreation: false },
        draft: { text: "无项目新建" },
      },
      expect: "当前服务版本尚不支持无项目会话，草稿已保留，请先更新程序或选择已有项目。",
    },
  ];
  for (const tc of blockCases) {
    notices.length = 0;
    const out = await ctrl.submitMessage(tc.input);
    assert.notEqual(out.status, "completed", `${tc.name} 必须拦截提交`);
    assert.equal(calls.length, 0, `${tc.name} 不得发起后端请求`);
    assert.equal(notices.at(-1)?.msg || out.error, tc.expect, `${tc.name} 提示文案必须精确一致`);
  }

  // 2) queueInsertAnchor 能力门控（附录 B.3）：仅普通 send 且 capabilities.queueInsertAnchor === true 时附带 queueInsertBeforeIds
  const withoutAnchorCap = await ctrl.submitMessage({
    creating: false,
    threadId: "t-541",
    backend: "codex",
    capabilities: { ...fullCaps, queueInsertAnchor: false },
    draft: { text: "无锚点能力重发", queueInsertBeforeIds: ["q-2", "q-3"] },
  });
  assert.equal(withoutAnchorCap.status, "completed");
  assert.equal(Object.hasOwn(calls.at(-1).body, "queueInsertBeforeIds"), false, "queueInsertAnchor !== true 时不得向旧服务端发送 queueInsertBeforeIds");

  const withAnchorCap = await ctrl.submitMessage({
    creating: false,
    threadId: "t-541",
    backend: "codex",
    capabilities: { ...fullCaps, queueInsertAnchor: true },
    draft: { text: "有锚点能力重发", queueInsertBeforeIds: ["q-2", "q-3"] },
  });
  assert.equal(withAnchorCap.status, "completed");
  assert.deepEqual(calls.at(-1).body.queueInsertBeforeIds, ["q-2", "q-3"], "queueInsertAnchor === true 且普通 send 时必须附带 queueInsertBeforeIds");

  const goalWithAnchor = await ctrl.submitMessage({
    creating: false,
    threadId: "t-541",
    backend: "codex",
    capabilities: { ...fullCaps, queueInsertAnchor: true },
    draft: { text: "目标模式不带锚点", goalMode: true, queueInsertBeforeIds: ["q-2"] },
  });
  assert.equal(goalWithAnchor.status, "completed");
  assert.equal(Object.hasOwn(calls.at(-1).body, "queueInsertBeforeIds"), false, "目标模式不得携带 queueInsertBeforeIds");
  ctrl.dispose();
});

// ---------------------------------------------------------------------------
// LPK-composer-aux-p0-01 回归：LP-0246 / LP-0095 / LP-0207 / LP-0485
// ---------------------------------------------------------------------------

test("[LP-0246] 提示词优化：recentContext、写入受限、切授权不携新凭据取消且不串写、并发 token 隔离与隐藏侧边多宿主隔离", async () => {
  // 对应旧用例：scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:4061,4098,4409,4589,4590
  const optMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts");
  optMod.clearPromptOptimizations({ notifyServer: false });

  // 1) recentContext 提取：逆序找最近一轮同时有非空 userMessage 与去重 agentMessage 文本
  assert.equal(typeof optMod.extractRecentPromptOptimizationContext, "function", "必须导出 extractRecentPromptOptimizationContext");
  const recent = optMod.extractRecentPromptOptimizationContext([
    {
      id: "turn-1",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "旧问题" }] },
        { type: "agentMessage", text: "旧回答" },
      ],
    },
    {
      id: "turn-2",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "最近问题" }] },
        { type: "agentMessage", text: "第一段" },
        { type: "agentMessage", text: "第一段" },
        { type: "agentMessage", text: "第二段" },
      ],
    },
    {
      id: "turn-3",
      items: [{ type: "userMessage", content: [{ type: "text", text: "未回复问题" }] }],
    },
  ]);
  assert.deepEqual(recent, { user: "最近问题", assistant: "第一段\n\n第二段" });

  // 2) 写入受限（只读/无能力/忙碌）时不发请求
  let optCalls = [];
  let cancelCalls = [];
  const persistedBg = new Map();
  const appliedNotices = [];
  const focusCalls = [];
  let currentScope = "scope-a";
  let currentDevice = "dev-a";
  let currentDraftKey = "thread-a";
  let canOpt = false;
  let blocked = false;
  let fgDraft = {
    text: "原提示词长一点",
    skills: [{ name: "s1", path: "/skills/s1", _offset: 7 }],
    fileMentions: [],
    inlineQuotes: [],
  };
  const pendingResolvers = [];

  const mainRunner = optMod.createPromptOptimizationRunner({
    getOwnerScope: () => currentScope,
    getDeviceId: () => currentDevice,
    getActiveDraftKey: () => currentDraftKey,
    getActiveQueuedEditId: () => null,
    getActiveDraft: () => fgDraft,
    applyActiveDraft: next => {
      fgDraft = { ...fgDraft, ...next };
    },
    persistActiveDraft: async () => {
      persistedBg.set(currentDraftKey, structuredClone(fgDraft));
    },
    loadBackgroundDraft: async key => persistedBg.get(key) ?? null,
    saveBackgroundDraft: async (key, next) => {
      persistedBg.set(key, structuredClone(next));
    },
    getRecentContext: () => recent,
    canOptimize: () => canOpt,
    isBlocked: () => blocked,
    isPaneVisible: () => true,
    isSurfaceVisible: () => true,
    onApplied: info => appliedNotices.push(info),
    onAfterApplied: info => focusCalls.push({ host: "main", ...info }),
    optimizePrompt: params =>
      new Promise(resolve => {
        optCalls.push(params);
        pendingResolvers.push(resolve);
      }),
    cancelPromptOptimization: async reqId => {
      cancelCalls.push({ reqId, device: currentDevice, scope: currentScope });
    },
    onModelRequired: () => {},
    showNotice: () => {},
  });

  await mainRunner.trigger();
  assert.equal(optCalls.length, 0, "写入受限时点击优化不得发起请求");

  // 3) 允许优化：携带 recentContext、触发前落盘草稿、隐藏侧边陈旧 DOM 不误取消、完成后同步多宿主且隐藏侧边不抢焦
  canOpt = true;
  let hiddenSideDraft = { text: "陈旧隐藏内容", skills: [], fileMentions: [], inlineQuotes: [] };
  const hiddenSideRunner = optMod.createPromptOptimizationRunner({
    getOwnerScope: () => currentScope,
    getDeviceId: () => currentDevice,
    getActiveDraftKey: () => "thread-a",
    getActiveQueuedEditId: () => null,
    getActiveDraft: () => hiddenSideDraft,
    applyActiveDraft: next => {
      hiddenSideDraft = { ...hiddenSideDraft, ...next };
    },
    loadBackgroundDraft: async key => persistedBg.get(key) ?? null,
    saveBackgroundDraft: async (key, next) => {
      persistedBg.set(key, structuredClone(next));
    },
    isPaneVisible: () => false,
    isSurfaceVisible: () => false,
    onAfterApplied: info => focusCalls.push({ host: "hidden-side", ...info }),
    optimizePrompt: async () => ({ status: "cancelled", requestId: "unused" }),
    cancelPromptOptimization: async reqId => {
      cancelCalls.push({ reqId, device: currentDevice, scope: currentScope });
    },
    onModelRequired: () => {},
    showNotice: () => {},
  });

  const runA = mainRunner.trigger();
  await Promise.resolve();
  assert.equal(optCalls.length, 1);
  assert.deepEqual(optCalls[0].recentContext, recent, "优化请求必须携带 recentContext");
  assert.equal(persistedBg.get("thread-a")?.text, "原提示词长一点", "发起优化前必须先落盘当前草稿");

  // 隐藏侧边面板同步视图不得取消主面板在途优化
  hiddenSideRunner.syncView();
  assert.equal(cancelCalls.length, 0, "隐藏侧边陈旧 DOM 不得误取消主面板优化");
  assert.equal(mainRunner.getViewState().status, "loading");

  // 切换到会话 B 并发发起优化 B（不取消 A）
  currentDraftKey = "thread-b";
  fgDraft = { text: "会话 B 原文", skills: [], fileMentions: [], inlineQuotes: [] };
  mainRunner.syncView();
  assert.equal(mainRunner.getViewState().status, "idle", "切到会话 B 后按钮应独立恢复 idle");
  const runB = mainRunner.trigger();
  await Promise.resolve();
  assert.equal(optCalls.length, 2);
  assert.equal(cancelCalls.length, 0, "切会话不得发送取消请求");

  // 会话 A 后台完成（携带 totalTokens=321），会话 B 前台完成（携带 totalTokens=654），各自独立不串稿不串 token
  pendingResolvers[0]({ status: "completed", requestId: optCalls[0].requestId, text: "A 优化后", totalTokens: 321 });
  await runA;
  assert.equal(fgDraft.text, "会话 B 原文", "A 后台完成绝不能覆盖当前前景 B");
  assert.equal(persistedBg.get("thread-a")?.text, "A 优化后");
  assert.equal(persistedBg.get("thread-a")?.skills?.[0]?._offset, 5, "后台写回必须钳位 Skill 偏移");
  assert.deepEqual(appliedNotices.at(-1), { mode: "draft-background", totalTokens: 321, focus: false });

  pendingResolvers[1]({ status: "completed", requestId: optCalls[1].requestId, text: "B 优化后", totalTokens: 654 });
  await runB;
  assert.equal(fgDraft.text, "B 优化后");
  assert.deepEqual(appliedNotices.at(-1), { mode: "foreground", totalTokens: 654, focus: true });
  assert.equal(
    focusCalls.some(c => c.host === "hidden-side" && c.focus === true),
    false,
    "隐藏侧边绝不能抢焦",
  );

  // 切回 A 保留淡绿撤销态，点击撤销恢复原文与原始 Skill 偏移
  currentDraftKey = "thread-a";
  fgDraft = structuredClone(persistedBg.get("thread-a"));
  mainRunner.syncView();
  assert.equal(mainRunner.getViewState().status, "applied");
  mainRunner.undo();
  assert.equal(fgDraft.text, "原提示词长一点");
  assert.equal(fgDraft.skills[0]._offset, 7);

  // 4) 切授权域后：syncView/cancel/dispose 取消旧授权在途请求均绝不携带新凭据发送 cancelPromptOptimize，且迟到结果绝不写回新授权后台草稿
  const runAuth = mainRunner.trigger();
  await Promise.resolve();
  assert.equal(optCalls.length, 3);
  currentScope = "scope-b";
  currentDevice = "dev-b";
  persistedBg.set("thread-a", { text: "新授权草稿", skills: [], fileMentions: [], inlineQuotes: [] });
  mainRunner.syncView();
  assert.equal(mainRunner.getViewState().status, "idle", "切授权后 syncView 必须丢弃旧在途状态并回到 idle");
  assert.equal(cancelCalls.length, 0, "切授权后 syncView 丢弃旧请求时绝不能携带新凭据发送 cancelPromptOptimize");
  mainRunner.cancel();
  assert.equal(cancelCalls.length, 0, "切授权后调用 cancel 绝不能携带新凭据发送 cancelPromptOptimize");
  pendingResolvers[2]({ status: "completed", requestId: optCalls[2].requestId, text: "旧授权迟到结果", totalTokens: 99 });
  await runAuth;
  assert.equal(persistedBg.get("thread-a")?.text, "新授权草稿", "切授权后迟到结果绝不能写回后台草稿");
  assert.equal(cancelCalls.length, 0, "切授权后绝不能携带新凭据发送 cancelPromptOptimize");

  // 5) 排队编辑后台完成同样回调 queued-background 与 totalTokens
  let activeQueuedEditId = "q-edit-1";
  const queuedStore = new Map([
    ["thread-q:q-edit-1", { threadId: "thread-q", editId: "q-edit-1", text: "排队原文", skills: [], fileMentions: [], inlineQuotes: [] }],
  ]);
  let qKey = "thread-q";
  let qDraft = { text: "排队原文", skills: [], fileMentions: [], inlineQuotes: [] };
  const qNotices = [];
  const qRunner = optMod.createPromptOptimizationRunner({
    getOwnerScope: () => "scope-q",
    getDeviceId: () => "dev-q",
    getActiveDraftKey: () => qKey,
    getActiveQueuedEditId: () => activeQueuedEditId,
    getActiveDraft: () => qDraft,
    applyActiveDraft: next => {
      qDraft = { ...qDraft, ...next };
    },
    loadBackgroundDraft: async () => null,
    saveBackgroundDraft: async () => {},
    loadQueuedEdit: (tid, eid) => queuedStore.get(`${tid}:${eid}`) ?? null,
    saveQueuedEdit: async (tid, nextEdit) => {
      queuedStore.set(`${tid}:${nextEdit.editId}`, nextEdit);
    },
    onApplied: info => qNotices.push(info),
    optimizePrompt: params =>
      new Promise(resolve => {
        pendingResolvers.push(resolve);
        optCalls.push(params);
      }),
    cancelPromptOptimization: async () => {},
    onModelRequired: () => {},
    showNotice: () => {},
  });
  const runQ = qRunner.trigger();
  await Promise.resolve();
  qKey = "thread-other";
  activeQueuedEditId = null;
  pendingResolvers.at(-1)({ status: "completed", requestId: optCalls.at(-1).requestId, text: "排队优化后", totalTokens: 88 });
  await runQ;
  assert.equal(queuedStore.get("thread-q:q-edit-1")?.text, "排队优化后");
  assert.deepEqual(qNotices.at(-1), { mode: "queued-background", totalTokens: 88, focus: false });

  mainRunner.dispose();
  hiddenSideRunner.dispose();
  qRunner.dispose();
  optMod.clearPromptOptimizations({ notifyServer: false });
});

test("[LP-0095] 删除 unknown 跨设备隔离、Fast 写锁与默认模型、Claude 信任确认期切走阻断", async () => {
  // 对应旧用例：scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:2773,2811,2985,3537,3612,3690,3715
  const [sidebarCtrlMod, sidebarStoreMod, compBundle] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
    loadComposerControllerIsolated(),
  ]);

  // 1) 删除 unknown 迟到网络错误、旧版删除提示、跨设备同 ID 已删除不得清除当前设备状态
  {
    const sbStore = sidebarStoreMod.createSidebarStore();
    const liveStore = compBundle.createThreadLiveStore();
    const receiptStore = compBundle.createReceiptStore();
    const sessionStore = compBundle.useSessionStore;
    sessionStore.setState({ deviceId: "device-a", selectedThreadId: "delete-target", readOnly: false, connected: true });
    liveStore.getState().ingestThreadMeta("delete-target", { id: "delete-target", backend: "codex", title: "目标" });
    const notices = [];
    const actions = [];
    const reads = [];
    let rejectDelete = null;
    const legacyMsg = "送达状态未知，请查看原生会话，不要重复发送";
    const expectedMsg = "删除结果尚未确认，请在原生客户端核对，勿重复删除。";
    const sbCtrl = sidebarCtrlMod.createSidebarController({
      sidebarStore: sbStore,
      sessionStore,
      threadLiveStore: liveStore,
      receiptStore,
      transport: {
        isOnline: () => true,
        isReadOnly: () => false,
        getAuthScope: () => "scope-a",
        requestJson: async () => ({ recent: [], pinnedThreads: [], projects: [] }),
        action: (name, body, opts) => {
          actions.push({ name, body, receiptId: opts?.receiptId });
          return new Promise((_resolve, reject) => {
            rejectDelete = reject;
          });
        },
        readReceipt: async id => {
          reads.push(id);
          return { requestId: id, state: "unknown", result: { message: legacyMsg } };
        },
      },
      onNotice: (message, isError) => notices.push({ message, isError }),
    });

    // 1a) 删除期间其他设备同 ID（device-b）完成删除 -> 不得清除 device-a 的 liveStore 与 unknown 回执
    const delPromise = sbCtrl.deleteThread({ id: "delete-target", title: "目标" }, { requireStorage: false });
    await Promise.resolve();
    assert.equal(actions.length, 1);
    const origReceiptId = actions[0].receiptId;
    // 模拟另一设备 device-b 收到 deleted 决策：其他设备删除同 ID 绝不能移除当前设备 device-a 的 liveStore 会话与未确认回执
    assert.equal(typeof sbCtrl.applyExternalThreadDeletion, "function", "sidebarController 必须提供按设备隔离的 applyExternalThreadDeletion");
    sbCtrl.applyExternalThreadDeletion("delete-target", "device-b");
    assert.ok(liveStore.getState().byThreadId["delete-target"], "其他设备删除同 ID 绝不能移除当前设备 device-a 的 liveStore 会话");
    rejectDelete(Object.assign(new Error(legacyMsg), { operationState: "unknown", outcomeUnknown: true }));
    await delPromise;
    const rec = sbStore.getState().getThreadDeletion("delete-target", "device-a");
    assert.equal(rec?.id, origReceiptId);
    assert.equal(rec?.state, "unknown");
    assert.equal(notices.at(-1)?.message, expectedMsg);
    assert.equal(notices.at(-1)?.isError, true);

    // 1b) 手动核对仍未知 -> 再次弹删除专属提示，绝不重发 deleteThread
    await sbCtrl.checkThreadDeletion(rec);
    assert.deepEqual(reads, [origReceiptId]);
    assert.equal(sbStore.getState().getThreadDeletion("delete-target", "device-a")?.state, "unknown");
    assert.equal(notices.at(-1)?.message, expectedMsg);
    assert.equal(actions.length, 1, "核对删除结果绝不能重发 deleteThread");
    sbCtrl.dispose();
  }

  // 2) 远程新建首条携带 Fast 布尔值，开启时明确默认模型且不额外查能力；仅当前会话保存 Fast 期间阻止抢先发送，其他会话不阻塞
  {
    const calls = [];
    const notices = [];
    let resolveFast = null;
    const ctrl = compBundle.createComposerController({
      transport: {
        requestJson: async (path, body, opts) => {
          calls.push({ path, body });
          if (path === "/api/read/models") {
            return {
              data: [
                { id: "gpt-default", model: "gpt-default" },
                { id: "gpt-5.4", model: "gpt-5.4" },
              ],
              defaultModel: "gpt-default",
              fastModeAvailability: { available: true },
              fastModelAliases: { "gpt-default": "gpt-5.4" },
            };
          }
          if (path === "/api/action/setFast") {
            return new Promise(resolve => {
              resolveFast = () => resolve({ requestId: opts?.idempotencyKey || "fast-1", state: "completed", result: { ok: true } });
            });
          }
          return {
            requestId: opts?.idempotencyKey || "req-1",
            state: "completed",
            result: { ok: true, threadId: body?.threadId || "created-1", deliveryState: "accepted" },
          };
        },
        getAuthScope: () => "scope-fast",
      },
      liveStore: compBundle.createThreadLiveStore(),
      receiptStore: compBundle.createReceiptStore(),
      sessionStore: compBundle.useSessionStore,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    });

    await ctrl.loadModels({ backend: "codex", instanceId: "codex:local" });
    calls.length = 0;

    // 2a) 新建开启 Fast 且未显式选模型 -> 明确携带 fastMode: true 和默认模型 gpt-default，且不额外查能力
    const createOn = await ctrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "codex",
      instanceId: "codex:local",
      capabilities: { fastMode: true, serviceFastMode: true },
      draft: { text: "开启 Fast 新建", fastMode: true },
    });
    assert.equal(createOn.status, "completed");
    assert.equal(calls.length, 1, "发送不得额外查询 Fast 能力");
    assert.equal(calls[0].path, "/api/action/create");
    assert.equal(calls[0].body.fastMode, true);
    assert.equal(calls[0].body.model, "gpt-default", "开启 Fast 新建首条必须明确默认模型");

    // 2b) 新建关闭 Fast -> fastMode: false
    calls.length = 0;
    const createOff = await ctrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "codex",
      instanceId: "codex:local",
      capabilities: { fastMode: true, serviceFastMode: true },
      draft: { text: "关闭 Fast 新建", fastMode: false },
    });
    assert.equal(createOff.status, "completed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.fastMode, false);

    // 2c) 仅当前会话保存 Fast 期间阻止抢先发送，其他会话不阻塞且旧会话不带 fastMode
    calls.length = 0;
    const savingMain = ctrl.setFastMode("main", true);
    await Promise.resolve();
    const blockedMain = await ctrl.submitMessage({
      creating: false,
      threadId: "main",
      backend: "codex",
      instanceId: "codex:local",
      draft: { text: "主会话发消息" },
    });
    assert.equal(blockedMain.status, "cancelled");
    assert.match(notices.at(-1)?.msg || "", /正在保存 Fast/);
    assert.equal(calls.filter(c => c.path === "/api/action/send").length, 0);

    const allowedOther = await ctrl.submitMessage({
      creating: false,
      threadId: "other",
      backend: "codex",
      instanceId: "codex:local",
      draft: { text: "他会话发消息" },
    });
    assert.equal(allowedOther.status, "completed");
    const otherSend = calls.find(c => c.path === "/api/action/send");
    assert.ok(otherSend);
    assert.equal(Object.hasOwn(otherSend.body, "fastMode"), false, "旧会话直接复用原生偏好不附多余 fastMode");
    resolveFast();
    await savingMain;
    ctrl.dispose();

    // 3) Claude 信任确认期间切换选择必须取消发送，不得置 trustProject 或发 create；实例不匹配抛出「检查结果不匹配」
    const trustCalls = [];
    let stillSelected = true;
    let trustMode = "switch";
    const trustReceiptStore = compBundle.createReceiptStore();
    const trustCtrl = compBundle.createComposerController({
      transport: {
        requestJson: async (path, body, opts) => {
          trustCalls.push({ path, body, idempotencyKey: opts?.idempotencyKey });
          if (path === "/api/action/create" && body?.trustProject !== true) {
            return {
              requestId: opts?.idempotencyKey || "c-untrusted",
              state: "failed",
              result: {
                ok: false,
                code: 409,
                notSent: true,
                errorCode: "CLAUDE_PROJECT_UNTRUSTED",
                instanceId: trustMode === "mismatch" ? "claude:other" : "claude:wsl:test",
                instanceLabel: "Claude · 测试",
                trustPath: "/project",
              },
            };
          }
          return { requestId: opts?.idempotencyKey || "c-1", state: "completed", result: { ok: true, threadId: "created-claude" } };
        },
        getAuthScope: () => "scope-trust",
      },
      liveStore: compBundle.createThreadLiveStore(),
      receiptStore: trustReceiptStore,
      sessionStore: compBundle.useSessionStore,
    });

    const outSwitch = await trustCtrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      requireClaudeProjectTrust: true,
      isCreationContextCurrent: () => stillSelected,
      confirmClaudeProjectTrust: async () => {
        stillSelected = false;
        return true;
      },
      draft: { text: "切走测试" },
    });
    assert.equal(outSwitch.status, "cancelled", "确认期间切换选择必须取消发送");
    assert.equal(trustCalls.filter(c => c.body?.trustProject === true).length, 0, "确认期间切走绝不能派发带 trustProject 的确认创建");
    assert.equal(trustReceiptStore.getState().owners.main?.activities.busy ?? false, false);

    // 实例不匹配
    trustCalls.length = 0;
    stillSelected = true;
    trustMode = "mismatch";
    const outMismatch = await trustCtrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      requireClaudeProjectTrust: true,
      isCreationContextCurrent: () => true,
      draft: { text: "实例不匹配" },
    });
    assert.equal(outMismatch.status, "failed");
    assert.match(outMismatch.error || "", /检查结果不匹配/);
    assert.equal(trustCalls.filter(c => c.body?.trustProject === true).length, 0);

    // 取消确认 -> 不发起二次信任提交；同意确认 -> 轮换 receiptId 携带 trustProject & expectedProjectPath 完成创建
    trustCalls.length = 0;
    trustMode = "ok";
    const outCancel = await trustCtrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      requireClaudeProjectTrust: true,
      isCreationContextCurrent: () => true,
      confirmClaudeProjectTrust: async () => false,
      draft: { text: "取消信任" },
    });
    assert.equal(outCancel.status, "cancelled");
    assert.equal(trustCalls.filter(c => c.body?.trustProject === true).length, 0);

    trustCalls.length = 0;
    const outAccept = await trustCtrl.submitMessage({
      creating: true,
      projectId: "proj-1",
      backend: "claude",
      instanceId: "claude:wsl:test",
      requireClaudeProjectTrust: true,
      isCreationContextCurrent: () => true,
      confirmClaudeProjectTrust: async () => true,
      draft: { text: "确认信任" },
    });
    assert.equal(outAccept.status, "completed");
    assert.equal(trustCalls.length, 2);
    const createCall = trustCalls[1];
    assert.equal(createCall.path, "/api/action/create");
    assert.equal(createCall.body.trustProject, true);
    assert.equal(createCall.body.expectedProjectPath, "/project");
    assert.notEqual(createCall.idempotencyKey, trustCalls[0].idempotencyKey);
    assert.equal(trustReceiptStore.getState().owners.main?.activities.busy ?? false, false);
    trustCtrl.dispose();
  }
});

test("[LP-0207] Codex 新建等待模型目录保留记住的模型与深度；发送成功保留图片与技能且原生身份先到不闪空", async () => {
  // 对应旧用例：scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:3348,3833
  const [compBundle, receiptMod] = await Promise.all([
    loadComposerControllerIsolated(),
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
  ]);

  // 1) C2-0654: 默认设置先于模型目录返回，目录未就绪前不抢先发默认模型，目录返回后按记住的 model/high/full-access 发 1 次 create
  {
    const actions = [];
    let resolveDefaults = null;
    let resolveCatalog = null;
    let catalogReady = false;
    const ctrl = compBundle.createComposerController({
      transport: {
        requestJson: async (path, body, opts) => {
          actions.push({ path, body });
          return { requestId: opts?.idempotencyKey || "c-207", state: "completed", result: { ok: true, threadId: "created-207" } };
        },
        getAuthScope: () => "scope-207",
      },
      liveStore: compBundle.createThreadLiveStore(),
      receiptStore: compBundle.createReceiptStore(),
      sessionStore: compBundle.useSessionStore,
    });

    const sending = ctrl.submitMessage({
      creating: true,
      projectId: "project",
      backend: "codex",
      instanceId: "codex:local",
      capabilities: { codexSessionDefaults: true, sessionPermissions: true },
      loadCodexCreationDefaults: () =>
        new Promise(resolve => {
          resolveDefaults = resolve;
        }),
      loadModelsForCreate: () =>
        new Promise(resolve => {
          resolveCatalog = () => {
            catalogReady = true;
            resolve({
              models: [
                { model: "native-model", supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }] },
                { model: "remembered-model", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
              ],
              defaultModel: "native-model",
              loadedAt: Date.now(),
            });
          };
        }),
      rememberedNewChat: { model: "remembered-model", reasoningEffort: "high", permissionMode: "full-access" },
      draft: { text: "新建发送", model: "native-model", reasoningEffort: "xhigh", permissionMode: "full-access" },
    });

    resolveDefaults({ model: "native-model", reasoningEffort: "xhigh" });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(actions.length, 0, "目录尚未返回时不能发送原生默认模型");
    resolveCatalog();
    const out = await sending;
    assert.equal(out.status, "completed");
    assert.equal(actions.length, 1);
    assert.equal(actions[0].path, "/api/action/create");
    assert.equal(actions[0].body.model, "remembered-model");
    assert.equal(actions[0].body.reasoningEffort, "high");
    assert.equal(actions[0].body.permissionMode, "full-access");
    assert.equal(catalogReady, true);

    // 1b) 无 loadCodexCreationDefaults 但 catalog 已有在途 loadModels 时同样等待目录返回后再发出记住的模型和深度
    let resolveInFlightModels = null;
    const actions2 = [];
    const ctrl2 = compBundle.createComposerController({
      transport: {
        requestJson: async (path, body, opts) => {
          if (path === "/api/read/models") {
            return new Promise(resolve => {
              resolveInFlightModels = () =>
                resolve({
                  data: [{ id: "remembered-model", model: "remembered-model", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
                  defaultModel: "native-model",
                });
            });
          }
          actions2.push({ path, body });
          return { requestId: opts?.idempotencyKey || "c-207-b", state: "completed", result: { ok: true, threadId: "created-207-b" } };
        },
        getAuthScope: () => "scope-207-b",
      },
      liveStore: compBundle.createThreadLiveStore(),
      receiptStore: compBundle.createReceiptStore(),
      sessionStore: compBundle.useSessionStore,
    });
    const bgLoad = ctrl2.loadModels({ backend: "codex", instanceId: "codex:local" });
    await Promise.resolve();
    const sending2 = ctrl2.submitMessage({
      creating: true,
      projectId: "project",
      backend: "codex",
      instanceId: "codex:local",
      rememberedNewChat: { model: "remembered-model", reasoningEffort: "high", permissionMode: "full-access" },
      draft: { text: "等待在途目录" },
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(actions2.length, 0, "存在在途 Codex 模型目录加载时不得抢先发送");
    resolveInFlightModels();
    await bgLoad;
    const out2 = await sending2;
    assert.equal(out2.status, "completed");
    assert.equal(actions2.length, 1);
    assert.equal(actions2[0].body.model, "remembered-model");
    assert.equal(actions2[0].body.reasoningEffort, "high");
    assert.equal(actions2[0].body.permissionMode, "full-access");
    ctrl.dispose();
    ctrl2.dispose();
  }

  // 2) C2-0666: 发送成功完整保留图片 dataUrl 与技能项，原生身份先到（content: []）正文后到时不闪空
  {
    const image = { id: "image-1", name: "附件.png", dataUrl: "data:image/png;base64,AA==" };
    const receiptStore = compBundle.createReceiptStore();
    const sendActions = [];
    let resolveSend = null;
    const ctrl = compBundle.createComposerController({
      transport: {
        requestJson: (path, body, opts) => {
          sendActions.push({ path, body, idempotencyKey: opts?.idempotencyKey });
          return new Promise(resolve => {
            resolveSend = result => resolve({ requestId: opts?.idempotencyKey || "send-207", ...result });
          });
        },
        getAuthScope: () => "scope-img",
      },
      liveStore: compBundle.createThreadLiveStore(),
      receiptStore,
      sessionStore: compBundle.useSessionStore,
    });

    const sending = ctrl.submitMessage({
      creating: false,
      threadId: "main",
      backend: "codex",
      capabilities: { imageInput: true },
      draft: {
        text: "带图片和技能",
        images: [image],
        skills: [{ name: "示例", path: "/skills/example" }],
      },
    });
    await Promise.resolve();
    assert.equal(sendActions.length, 1);
    assert.equal(receiptStore.getState().owners.main?.confirmedMessages?.length ?? 0, 0, "发送确认前不得插入正文");

    const clientUserMessageId = sendActions[0].body.clientUserMessageId;
    resolveSend({
      state: "completed",
      result: { ok: true, threadId: "main", deliveryState: "accepted", turnId: "native-turn" },
    });
    await sending;

    const confirmedList = receiptStore.getState().owners.main?.confirmedMessages ?? [];
    assert.equal(confirmedList.length, 1);
    const confirmed = confirmedList[0];
    assert.equal(confirmed.content?.find(part => part.type === "image")?.url, image.dataUrl, "已确认消息必须保留图片 dataUrl");
    assert.equal(confirmed.content?.find(part => part.type === "skill")?.name, "示例", "已确认消息必须保留技能项");

    // 原生身份先到但 content 为空数组 -> 接替后保留图片和技能不闪空
    const reconciled = receiptMod.reconcileConfirmedMessages(
      confirmedList,
      [
        {
          id: "native-turn",
          items: [{ id: "native-input", type: "userMessage", clientId: clientUserMessageId, content: [] }],
        },
      ],
      { threadId: "main" },
    );
    const adoptedUsers = reconciled.turns.flatMap(turn => (turn.items || []).filter(item => item.type === "userMessage"));
    assert.equal(adoptedUsers.length, 1);
    assert.equal(adoptedUsers[0].id, "native-input");
    assert.equal(adoptedUsers[0].content.find(part => part.type === "image")?.url, image.dataUrl, "原生空正文接替过程图片不得闪空");
    assert.equal(adoptedUsers[0].content.find(part => part.type === "skill")?.name, "示例", "原生空正文接替过程技能不得闪空");
    assert.equal(sendActions.length, 1);
    ctrl.dispose();
  }

  // 3) 第二轮回归（LP-0207）：无缓存冷启动模型目录加载期间，Fast 按钮自身可显示 loading，但不得误置 saving=true 以“正在保存 Fast 设置”锁死发送按钮
  {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const vmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts");
    const fastPending = auxMod.resolveComposerFastModeView({
      capabilities: { fastMode: true, serviceFastMode: true },
      backend: "codex",
      creating: true,
      selectedThreadId: null,
      selectedModelId: "gpt-6.3-astra",
      modelCatalog: { models: [], loadedAt: 0, ready: false },
      preference: undefined,
      writing: false,
      connected: true,
      readOnly: false,
    });
    assert.equal(fastPending.state?.loading, true, "目录加载期间 Fast 按钮本身保持 loading");
    assert.equal(fastPending.state?.saving, false, "目录加载期间 writing=false 时不得将 fastMode.saving 标为 true");

    const runtimeView = vmMod.buildPromptComposerRuntimeView(
      {
        backend: "codex",
        creating: true,
        capabilities: {
          readOnly: false,
          canSend: true,
          canAttachImages: true,
          canAttachFiles: true,
          canUseSkills: true,
          canQuote: true,
          canEditMessages: true,
        },
        text: "LPV_WAIT_MODELS_207",
        onTextChange: () => {},
        connected: true,
        fastMode: fastPending.state,
      },
      {
        selectedThreadId: null,
        sessionCapabilities: { fastMode: true, serviceFastMode: true, codexSessionDefaults: true },
        threadMeta: null,
      },
    );
    assert.notEqual(runtimeView.viewModel.blockedBy, "fast-saving", "目录加载期间不得以 fast-saving 拦截新建发送");
    assert.equal(runtimeView.viewModel.sendDisabled, false, "目录加载期间 Codex 新建发送按钮不得被 Fast 加载态禁用");
  }
});

test("[LP-0485] 切实例自动转内联前先同步附件禁用态，禁用时不触发 fetch，启用时正常转内联并保留超限图提示", async () => {
  // 对应旧用例：scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:1996 & composer-view-model.js:753-760
  const attMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const validStaged = {
    id: "staged-485",
    kind: "staged-image",
    name: "截图.png",
    mime: "image/png",
    sizeBytes: 68,
    staged: { id: "00000000-0000-4000-8000-000000000485", index: 0, entries: 1 },
  };
  let fetchCount = 0;
  const mockFetch = async () => {
    fetchCount += 1;
    return { ok: true, headers: new Headers({ "Content-Type": "image/png" }), blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) };
  };

  // 先同步附件禁用态：isDisabled === true 时不允许自动转内联，也不得发起任何 fetch
  assert.equal(
    attMod.canInlineStagedImages({
      attachments: [validStaged],
      unifiedStagedInputs: false,
      isDisabled: true,
      canStageImages: false,
      canReadDesktopImages: true,
    }),
    false,
    "附件禁用态下 canInlineStagedImages 必须返回 false",
  );
  const disabledRes = await attMod.inlineStagedImages([validStaged], { isDisabled: true, fetchImpl: mockFetch });
  assert.equal(disabledRes.changed, false);
  assert.equal(disabledRes.note, "");
  assert.equal(fetchCount, 0, "附件禁用态下 inlineStagedImages 不得发起网络读取");

  // 启用态：允许自动转内联，合法暂存图成功转为 inline image，超限暂存图保留原图并给出准确提示
  assert.equal(
    attMod.canInlineStagedImages({
      attachments: [validStaged],
      unifiedStagedInputs: false,
      isDisabled: false,
      canStageImages: false,
      canReadDesktopImages: true,
    }),
    true,
    "附件启用态且非统一暂存时 canInlineStagedImages 必须返回 true",
  );
  const png1x1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevFileReader = globalThis.FileReader;
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  globalThis.FileReader = class MockFileReader {
    readAsDataURL(blob) {
      blob.arrayBuffer().then(
        buf => {
          this.result = `data:${blob.type || "image/png"};base64,${Buffer.from(buf).toString("base64")}`;
          this.onload?.();
        },
        err => {
          this.onerror?.(err);
        },
      );
    }
  };
  try {
    let inlineFetchCount = 0;
    const inlineMockFetch = async () => {
      inlineFetchCount += 1;
      return {
        ok: true,
        headers: new Headers({ "Content-Type": "image/png" }),
        blob: async () => new Blob([png1x1], { type: "image/png" }),
      };
    };
    const enabledRes = await attMod.inlineStagedImages([validStaged], { isDisabled: false, fetchImpl: inlineMockFetch });
    assert.equal(enabledRes.changed, true, "启用态合法暂存图必须成功转为内联图");
    assert.equal(inlineFetchCount, 1, "启用态转换应触发 1 次暂存图读取");
    assert.equal(enabledRes.nextAttachments[0]?.kind, "image");
    assert.match(enabledRes.nextAttachments[0]?.dataUrl || "", /^data:image\/png;base64,/);
    assert.equal(enabledRes.note, "");

    const oversizedStaged = {
      ...validStaged,
      id: "staged-485-big",
      name: "大图.png",
      sizeBytes: 5 * 1024 * 1024 + 1,
      staged: { id: "00000000-0000-4000-8000-000000000486", index: 0, entries: 1 },
    };
    const mixedRes = await attMod.inlineStagedImages([validStaged, oversizedStaged], { isDisabled: false, fetchImpl: inlineMockFetch });
    assert.equal(mixedRes.changed, true, "混合列表中合法暂存图仍应转内联");
    assert.equal(mixedRes.nextAttachments[0]?.kind, "image");
    assert.equal(mixedRes.nextAttachments[1]?.kind, "staged-image", "超限暂存图必须保留原图");
    assert.match(mixedRes.note, /大图\.png：单张图片不能超过 5 MiB/);
    assert.match(mixedRes.note, /原图已保留/);
  } finally {
    if (prevCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = prevCreateImageBitmap;
    if (prevFileReader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = prevFileReader;
  }
});

// ---------------------------------------------------------------------------
// LPK-p0-consistent-tests-01：P0 一致单元补齐长期行为测试
// 覆盖 LP-0149, LP-0321, LP-0322, LP-0759, LP-0760, LP-0185, LP-0796
// ---------------------------------------------------------------------------

test("[LP-0149] recovery-store.js::deleteOwnedReadCacheEntries 精准清理孤儿/单键/批量归属只读缓存且不误删其他 scope 或会话", async () => {
  // 对应旧用例：scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:4410（[ARCH-R45 r45-16-3]）
  const { createReadCache, deleteOwnedReadCacheEntries } = await import("../assets/harness/recovery-store.js");
  const cases = [
    {
      name: "单键命中索引时删除记录并过滤索引（不重复删孤儿键）",
      index: [
        { key: "k1", kind: "thread" },
        { key: "k2", kind: "models" },
      ],
      matchEntry: entry => entry.key === "k1",
      orphanKeys: ["k1"],
      expectDeleted: ["k1"],
      expectNextKeys: ["k2"],
      expectReturned: ["k1"],
    },
    {
      name: "单键孤儿记录不在索引中时仍删除 records 并返回孤儿键",
      index: [{ key: "k2", kind: "models" }],
      matchEntry: entry => entry.key === "k-orphan",
      orphanKeys: ["k-orphan"],
      expectDeleted: ["k-orphan"],
      expectNextKeys: ["k2"],
      expectReturned: ["k-orphan"],
    },
    {
      name: "按 kind 谓词批量删除并返回全部已删键",
      index: [
        { key: "m1", kind: "models" },
        { key: "t1", kind: "thread" },
        { key: "m2", kind: "models" },
      ],
      matchEntry: entry => entry.kind === "models",
      orphanKeys: [],
      expectDeleted: ["m1", "m2"],
      expectNextKeys: ["t1"],
      expectReturned: ["m1", "m2"],
    },
  ];
  for (const entry of cases) {
    const deleted = [];
    let writtenIndex = null;
    const tx = {
      objectStore(name) {
        if (name === "records") {
          return {
            delete(key) {
              deleted.push(key);
            },
          };
        }
        return {
          put(value, key) {
            if (key === "index") writtenIndex = value;
          },
        };
      },
    };
    const returned = await deleteOwnedReadCacheEntries({
      enqueue: work => Promise.resolve().then(work),
      owned: (_scope, _revision, work) => new Promise(resolve => work(tx, entry.index, resolve)),
      scope: "scope-1",
      revision: 1,
      matchEntry: entry.matchEntry,
      orphanKeys: entry.orphanKeys,
    });
    assert.deepEqual(deleted, entry.expectDeleted, entry.name);
    assert.deepEqual(
      writtenIndex.map(item => item.key),
      entry.expectNextKeys,
      entry.name,
    );
    assert.deepEqual(returned, entry.expectReturned, entry.name);
  }

  // 跨会话与跨 scope 隔离：按 threadId/kind 清理不误删其他会话与其他 scope
  const stores = { records: new Map(), meta: new Map() };
  const rc = createReadCache({ indexedDB: createP0FakeIndexedDb(stores), now: () => 50_000 });
  await rc.activate("scope-a");
  await rc.put("scope-a", "thread", "t-1", { id: "t-1", title: "A1" });
  await rc.put("scope-a", "thread", "t-2", { id: "t-2", title: "A2" });
  await rc.put("scope-a", "models", "codex:local", { items: ["gpt-5"] });
  await rc.remove("scope-a", "thread", "t-1");
  assert.equal(await rc.get("scope-a", "thread", "t-1"), null);
  assert.deepEqual(await rc.get("scope-a", "thread", "t-2"), { id: "t-2", title: "A2" });
  assert.deepEqual(await rc.get("scope-a", "models", "codex:local"), { items: ["gpt-5"] });
  await rc.invalidate("scope-a", "models");
  assert.equal(await rc.get("scope-a", "models", "codex:local"), null);
  assert.deepEqual(await rc.get("scope-a", "thread", "t-2"), { id: "t-2", title: "A2" });

  await rc.activate("scope-b");
  await rc.put("scope-b", "thread", "t-2", { id: "t-2", title: "B2" });
  await assert.rejects(() => rc.remove("scope-a", "thread", "t-2"), /所属授权已变化/);
  await assert.rejects(() => rc.invalidate("scope-a", "thread"), /所属授权已变化/);
  assert.deepEqual(await rc.get("scope-b", "thread", "t-2"), { id: "t-2", title: "B2" });
});

test("[LP-0321] recoveryStore.list 与 listMany 在未授权或已更换 scope 时于 indexedDB.open 前即抛 RecoveryAuthorizationError", async () => {
  // 对应旧用例：scripts/harness-ui-state/13-context-menu-live-store.case.mjs:4709
  const { createRecoveryStore } = await import("../assets/harness/recovery-store.js");
  let coldOpenCount = 0;
  let coldTxCount = 0;
  const coldIdb = createP0FakeIndexedDb({ records: new Map(), images: new Map(), meta: new Map() }, null, {
    onOpen: () => {
      coldOpenCount++;
    },
    onTransaction: () => {
      coldTxCount++;
    },
  });
  const coldStore = createRecoveryStore({ indexedDB: coldIdb });
  const isAuthError = error => error?.name === "RecoveryAuthorizationError";
  await assert.rejects(() => coldStore.list("scope-unauth", "draft"), isAuthError);
  await assert.rejects(() => coldStore.listMany("scope-unauth", ["draft", "receipt"]), isAuthError);
  await assert.rejects(() => coldStore.list("", "draft"), isAuthError);
  await assert.rejects(() => coldStore.listMany(null, ["draft"]), isAuthError);
  assert.equal(coldOpenCount, 0, "未授权作用域调用 list/listMany 不得触发 indexedDB.open()");
  assert.equal(coldTxCount, 0, "未授权作用域调用 list/listMany 不得开启任何 IndexedDB 事务");

  // 授权已更换：即便底层连接已断开需要重新 open()，以旧 scope 调用 list/listMany 仍须在 open() 前即拒绝
  let openedDb = null;
  let openCount = 0;
  let txCount = 0;
  const activeIdb = createP0FakeIndexedDb({ records: new Map(), images: new Map(), meta: new Map() }, null, {
    onOpen: db => {
      openedDb = db;
      openCount++;
    },
    onTransaction: () => {
      txCount++;
    },
  });
  const store = createRecoveryStore({ indexedDB: activeIdb });
  await store.activate("scope-a");
  await store.activate("scope-b");
  const sampleImage = "data:image/png;base64,AAAA";
  await store.put("scope-b", [
    { kind: "draft", id: "t-1", value: { text: "hello", image: sampleImage } },
    { kind: "receipt", id: "r-1", value: { ok: true } },
  ]);
  openedDb.onversionchange?.();
  openCount = 0;
  txCount = 0;
  await assert.rejects(() => store.list("scope-a", "draft"), isAuthError);
  await assert.rejects(() => store.listMany("scope-a", ["draft", "receipt"]), isAuthError);
  assert.equal(openCount, 0, "已更换授权后以旧 scope 调用 list/listMany 不得触发 indexedDB.open()");
  assert.equal(txCount, 0, "已更换授权后以旧 scope 调用 list/listMany 不得开启任何 IndexedDB 事务");

  // 当前合法授权仍可正常读取（含图片解包路径）
  const drafts = await store.list("scope-b", "draft");
  assert.deepEqual(drafts, [{ id: "t-1", value: { text: "hello", image: sampleImage } }]);
  const [manyDrafts, manyReceipts] = await store.listMany("scope-b", ["draft", "receipt"]);
  assert.deepEqual(manyDrafts, [{ id: "t-1", value: { text: "hello", image: sampleImage } }]);
  assert.deepEqual(manyReceipts, [{ id: "r-1", value: { ok: true } }]);
});

test("[LP-0322] createReadCache 拦截未知 kind 且对合法 instance-settings 仍严格校验授权 scope", async () => {
  // 对应旧用例：scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:1181
  const { createReadCache } = await import("../assets/harness/recovery-store.js");
  const rc = createReadCache({ indexedDB: null });
  await assert.rejects(() => rc.list("scope-a", "unknown-kind"), /缓存类型无效/);
  await assert.rejects(() => rc.invalidate("scope-a", "unknown-kind"), /缓存类型无效/);
  assert.throws(() => rc.get("scope-a", "unknown-kind", "inst-1"), /只读快照缓存键无效/);
  await assert.rejects(() => rc.list("scope-a", "instance-settings"), /所属授权已变化/, "instance-settings 须通过 readCacheKinds 校验并执行授权检查");

  // 激活后合法读取，切 scope 后旧授权再次被拦截
  const stores = { records: new Map(), meta: new Map() };
  const liveCache = createReadCache({ indexedDB: createP0FakeIndexedDb(stores), now: () => 20_000 });
  await liveCache.activate("scope-a");
  assert.equal(await liveCache.put("scope-a", "instance-settings", "codex:local", { fast: true }), true);
  assert.deepEqual(await liveCache.list("scope-a", "instance-settings"), [{ id: "codex:local", value: { fast: true } }]);
  await liveCache.activate("scope-b");
  await assert.rejects(() => liveCache.list("scope-a", "instance-settings"), /所属授权已变化/);
});

test("[LP-0759] recovery-store.js open/transaction/ownedTransaction 与 readRecordsSnapshot assertOwner 归属校验", async () => {
  // 对应旧源码：assets/harness/recovery-store.js:56-295,682
  const { createRecoveryStore } = await import("../assets/harness/recovery-store.js");

  // 1) 无 IndexedDB 时报错拒绝
  const unsupportedStore = createRecoveryStore({ indexedDB: null });
  await assert.rejects(() => unsupportedStore.observe(), /不支持 IndexedDB 恢复存储/);

  // 2) onupgradeneeded 建表、onerror 失败后允许重试、onsuccess 缓存句柄、onversionchange 关闭句柄并重开
  const stores = {};
  const createdStores = [];
  let openCount = 0;
  let closeCount = 0;
  let failOnce = new Error("transient-open-fail");
  let openedDb = null;
  const txModes = [];
  const idb = createP0FakeIndexedDb(stores, null, {
    upgradeNeeded: true,
    nextOpenError: () => {
      const err = failOnce;
      failOnce = null;
      return err;
    },
    onOpen: db => {
      openedDb = db;
      openCount++;
    },
    onCreateObjectStore: name => createdStores.push(name),
    onClose: () => {
      closeCount++;
    },
    onTransaction: mode => txModes.push(mode),
  });
  const store = createRecoveryStore({ indexedDB: idb });
  await assert.rejects(() => store.observe(), /transient-open-fail/);
  assert.equal(openCount, 1);

  const initial = await store.observe();
  assert.deepEqual(initial, { owner: null, generation: null });
  assert.deepEqual(createdStores, ["records", "images", "meta"]);
  assert.equal(txModes.at(-1), "readonly");

  // 第二次调用复用缓存句柄不重复 open
  const activated = await store.activate("scope-a");
  assert.equal(activated.owner, "scope-a");
  assert.ok(typeof activated.generation === "string" && activated.generation.length > 0);
  assert.equal(openCount, 2);

  // onversionchange 关闭句柄，下次事务自动重新 open
  openedDb.onversionchange();
  assert.equal(closeCount, 1);
  assert.deepEqual(await store.observe(), activated);
  assert.equal(openCount, 3);

  // 3) activate expected 代次不匹配与 replace=false 防覆盖
  await assert.rejects(
    () => store.activate("scope-b", { expected: { owner: "scope-a", generation: "stale-gen" } }),
    err => err?.name === "RecoveryAuthorizationError" && err?.staleSession === true,
  );
  await assert.rejects(
    () => store.activate("scope-b", { replace: false }),
    err => err?.name === "RecoveryAuthorizationError",
  );

  // 4) ownedTransaction 事务内二次校验 meta.owner === scope（模拟其他页面篡改 owner）
  stores.meta.set("owner", "scope-other-tab");
  await assert.rejects(
    () => store.put("scope-a", [{ kind: "draft", id: "t-1", value: { text: "hi" } }]),
    err => err?.name === "RecoveryAuthorizationError" && /其他页面更换/.test(err.message),
  );
  await assert.rejects(
    () => store.list("scope-a", "draft"),
    err => err?.name === "RecoveryAuthorizationError" && /其他页面更换/.test(err.message),
  );
});

test("[LP-0760] recovery-store.js clear/owned/removeIfStaleOrCorrupt 过期、损坏与跨授权清理保护", async () => {
  // 对应旧源码与用例：assets/harness/recovery-store.js:352,558,621,720,824,958 & 13-context-menu-live-store.case.mjs:4768-4842
  const { createReadCache, createRecoveryStore } = await import("../assets/harness/recovery-store.js");

  // 1) recoveryStore.clear 仅当 meta.owner === expectedScope 时清理，绝不误删其他页面新授权数据
  const recStores = { records: new Map(), images: new Map(), meta: new Map() };
  const recStore = createRecoveryStore({ indexedDB: createP0FakeIndexedDb(recStores) });
  const actA = await recStore.activate("scope-a");
  await recStore.put("scope-a", [{ kind: "draft", id: "d1", value: { text: "keep", img: "data:image/png;base64,BBBB" } }]);
  recStores.meta.set("owner", "scope-newer");
  await recStore.clear("scope-a");
  assert.equal(recStores.records.size, 1, "meta.owner 已变更为新授权时 clear(旧 scope) 不得抹除记录");
  assert.equal(recStores.images.size, 1);
  assert.equal(recStores.meta.get("owner"), "scope-newer");

  await recStore.activate("scope-newer");
  const prevGen = recStores.meta.get("generation");
  await recStore.clear("scope-newer");
  assert.equal(recStores.records.size, 0, "匹配 scope 的 clear 必须清空 records");
  assert.equal(recStores.images.size, 0, "匹配 scope 的 clear 必须清空 images");
  assert.equal(recStores.meta.has("owner"), false, "匹配 scope 的 clear 必须删除 owner");
  assert.notEqual(recStores.meta.get("generation"), prevGen, "匹配 scope 的 clear 必须轮换 generation");
  assert.ok(actA.generation);

  // 2) createReadCache readonly 并发读 + Read-Your-Own-Writes + removeIfStaleOrCorrupt 条件过期/损坏/孤儿清理 + clear 保护
  const rcStores = { records: new Map(), meta: new Map() };
  const modes = [];
  let holdPutFinish = null;
  let fakeNow = 1_000_000;
  const rcIdb = createP0FakeIndexedDb(rcStores, mode => {
    modes.push(mode);
    if (mode !== "readwrite") return null;
    const gate = holdPutFinish;
    holdPutFinish = null;
    return gate;
  });
  const cache = createReadCache({ indexedDB: rcIdb, now: () => fakeNow });
  await cache.activate("scope-a");
  const modeCountAfterFirstActivate = modes.length;
  await Promise.all([cache.activate("scope-a"), cache.activate("scope-a")]);
  assert.equal(modes.length, modeCountAfterFirstActivate, "同 scope 重复/并发 activate 必须复用在途/已完成结果，不再排队额外事务");
  await cache.put("scope-a", "thread", "t-1", { id: "t-1", title: "缓存标题" });

  // 模拟冷启动：warmOpen() 提前打开句柄且不开启任何事务，并与并发 activate 共享同一 open() 请求；
  // meta.owner 已匹配当前 scope 时，并发 activate 须去重并仅执行一次 readonly 校验、不开 readwrite 排他锁。
  const coldModes = [];
  let coldOpenCalls = 0;
  const coldBaseIdb = createP0FakeIndexedDb(rcStores, mode => {
    coldModes.push(mode);
    return null;
  });
  const coldIdb = {
    open(name, version) {
      coldOpenCalls++;
      return coldBaseIdb.open(name, version);
    },
  };
  const coldCache = createReadCache({
    indexedDB: coldIdb,
    now: () => fakeNow,
  });
  assert.equal(await coldCache.warmOpen(), true, "warmOpen 正常打开句柄应返回 true");
  assert.equal(coldOpenCalls, 1, "warmOpen 只应发起一次 indexedDB.open");
  assert.deepEqual(coldModes, [], "warmOpen 不得开启任何事务或触碰 meta.owner");
  await Promise.all([coldCache.warmOpen(), coldCache.activate("scope-a"), coldCache.activate("scope-a")]);
  assert.equal(coldOpenCalls, 1, "warmOpen 与后续并发 activate 必须复用已打开数据库句柄");
  assert.deepEqual(coldModes, ["readonly"], "冷启动 meta.owner 已匹配时，并发 activate 须去重并仅执行一次 readonly 校验");
  assert.deepEqual(await coldCache.get("scope-a", "thread", "t-1"), { id: "t-1", title: "缓存标题" });

  // warmOpen 首次打开失败时须静默返回 false 并清空 opening 状态，绝不阻断后续正式 activate 重试成功
  let warmFailOnce = true;
  const warmRetryStores = { records: new Map(), meta: new Map() };
  const warmRetryBase = createP0FakeIndexedDb(warmRetryStores);
  const warmRetryCache = createReadCache({
    indexedDB: {
      open(name, version) {
        if (warmFailOnce) {
          warmFailOnce = false;
          const req = { result: null, error: new Error("warm-open-fail"), onupgradeneeded: null, onsuccess: null, onerror: null };
          queueMicrotask(() => req.onerror?.());
          return req;
        }
        return warmRetryBase.open(name, version);
      },
    },
    now: () => fakeNow,
  });
  assert.equal(await warmRetryCache.warmOpen(), false, "warmOpen 遇底层打开失败须吞错返回 false");
  await warmRetryCache.activate("scope-warm-retry");
  assert.equal(warmRetryStores.meta.get("owner"), "scope-warm-retry", "warmOpen 失败后正式 activate 必须仍能重新打开并激活");

  const { bootWorkspaceWithDeps } = await import("../assets/harness/app.js");
  const bootOrder = [];
  const fakeCache = { warmOpen: () => (bootOrder.push("warmOpen"), Promise.resolve(true)) };
  const fakeRoot = {};
  const returnedCache = await bootWorkspaceWithDeps({
    root: fakeRoot,
    currentReadCache: null,
    loadRecovery: async () => ({ createReadCache: () => (bootOrder.push("createReadCache"), fakeCache) }),
    loadIslands: async () => ({
      createProseMirrorPromptEditor: () => ({}),
      mountWorkspaceRoot: () => bootOrder.push("mountWorkspaceRoot"),
    }),
    makeHostDeps: () => ({}),
    onError: (_root, error) => {
      throw error;
    },
  });
  assert.equal(returnedCache, fakeCache);
  assert.deepEqual(
    bootOrder,
    ["createReadCache", "warmOpen", "mountWorkspaceRoot"],
    "app.js 在 bootWorkspace 创建 readCache 后必须立即调用 warmOpen() 预打开 IndexedDB",
  );

  // 跨页签改写 meta.owner 触发 owned 校验失败后，再次 activate(同 scope) 必须能够重新认领而非卡死在旧完成态
  rcStores.meta.set("owner", "scope-hijacked");
  await assert.rejects(() => coldCache.get("scope-a", "thread", "t-1"), /所属授权已变化/);
  await coldCache.activate("scope-a");
  assert.equal(rcStores.meta.get("owner"), "scope-a", "跨页签失主后再次 activate 须重新认领 owner");

  // 首次 activate(scope) 因瞬态错误（如打开超时）失败后，后续 put/get 须自动补激活自愈；
  // 而激活成功后遭跨页签改写 meta.owner 时仍严格拒绝，绝不劫持其他页签授权。
  const flakyStores = { records: new Map(), meta: new Map() };
  let failOpenOnce = true;
  const baseFlakyIdb = createP0FakeIndexedDb(flakyStores);
  const flakyIdb = {
    open(name, version) {
      if (failOpenOnce) {
        failOpenOnce = false;
        const req = { result: null, error: new Error("transient-open-fail"), onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onerror?.());
        return req;
      }
      return baseFlakyIdb.open(name, version);
    },
  };
  const flakyCache = createReadCache({ indexedDB: flakyIdb, now: () => fakeNow });
  await assert.rejects(() => flakyCache.activate("scope-flaky"), /transient-open-fail/);
  assert.equal(await flakyCache.put("scope-flaky", "view", "last", { threadId: "t-healed" }), true, "首次 activate 瞬态失败后，后续 put 须自动补激活自愈");
  assert.deepEqual(await flakyCache.get("scope-flaky", "view", "last"), { threadId: "t-healed" });
  flakyStores.meta.set("owner", "scope-other-tab");
  await assert.rejects(
    () => flakyCache.put("scope-flaky", "view", "last", { threadId: "t-hijack" }),
    /所属授权已变化/,
    "已激活成功后被跨页签换主必须继续拒绝，不得自动劫持",
  );

  await cache.put("scope-a", "thread", "t-1", { id: "t-1", title: "缓存标题" });

  const putGate = Promise.withResolvers();
  holdPutFinish = putGate.promise;
  const slowPut = cache.put("scope-a", "transcript", "t-big", { turns: [{ id: "1" }] });
  assert.deepEqual(await cache.get("scope-a", "thread", "t-1"), { id: "t-1", title: "缓存标题" });
  assert.equal(modes.at(-1), "readonly", "get() 必须使用 readonly 事务");
  assert.deepEqual(await cache.get("scope-a", "transcript", "t-big"), { turns: [{ id: "1" }] });
  const pendingDelete = cache.remove("scope-a", "thread", "t-1");
  assert.equal(await cache.get("scope-a", "thread", "t-1"), null, "在途 remove 期间不得复活旧缓存");
  putGate.resolve();
  await slowPut;
  await pendingDelete;

  // 过期条目清理不得误删并发新写入的新鲜数据
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 1 }, { maxAge: 100 });
  fakeNow += 200;
  assert.equal(await cache.get("scope-a", "thread", "t-exp"), null);
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 2 }, { maxAge: 10_000 });
  assert.deepEqual(await cache.get("scope-a", "thread", "t-exp"), { id: "t-exp", v: 2 });

  // 损坏 JSON 与缺失记录（孤儿索引）在 get()/list() 时返回空并由 removeIfStaleOrCorrupt 异步清理
  await cache.put("scope-a", "thread", "t-corrupt", { ok: true }, { maxAge: 60_000 });
  await cache.put("scope-a", "thread", "t-orphan", { ok: true }, { maxAge: 60_000 });
  await cache.put("scope-a", "thread", "t-list-bad", { ok: true }, { maxAge: 60_000 });
  const corruptKey = JSON.stringify(["thread", "t-corrupt"]);
  const orphanKey = JSON.stringify(["thread", "t-orphan"]);
  const listBadKey = JSON.stringify(["thread", "t-list-bad"]);
  rcStores.records.set(corruptKey, "{not-valid-json");
  rcStores.records.delete(orphanKey);
  rcStores.records.set(listBadKey, "{broken-list-json");

  assert.equal(await cache.get("scope-a", "thread", "t-corrupt"), null);
  assert.equal(await cache.get("scope-a", "thread", "t-orphan"), null);
  const listed = await cache.list("scope-a", "thread");
  assert.deepEqual(
    listed.map(item => item.id),
    ["t-exp"],
  );
  await new Promise(resolve => setTimeout(resolve, 20));
  const remainingIndexKeys = (rcStores.meta.get("index") || []).map(entry => entry.key);
  assert.equal(remainingIndexKeys.includes(corruptKey), false, "损坏 JSON 条目须被 removeIfStaleOrCorrupt 清理出索引");
  assert.equal(remainingIndexKeys.includes(orphanKey), false, "孤儿索引条目须被 removeIfStaleOrCorrupt 清理出索引");
  assert.equal(remainingIndexKeys.includes(listBadKey), false, "list 发现的损坏条目须被异步清理出索引");

  // readCache.clear(scope) 仅清理匹配 owner
  rcStores.meta.set("owner", "scope-other");
  await cache.clear("scope-a");
  assert.equal(rcStores.meta.get("owner"), "scope-other", "owner 不匹配时 clear 不得清空其他授权 meta");
  await cache.activate("scope-other");
  await cache.clear("scope-other");
  assert.equal(rcStores.records.size, 0);
  assert.equal(rcStores.meta.size, 0);
});

test("[LP-0185] channels.js WebSocket 二进制 gzip 解码、Zip Bomb、FIFO 保序与次通道权限白名单", async () => {
  // 对应旧用例：scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs:683
  const { gzipSync } = await import("node:zlib");
  const channelsMod = await import(`../assets/harness/channels.js?lp0185=${Date.now()}`);
  const buildBinaryGzipFrame = (payloadBytes, declaredLen = payloadBytes.byteLength, magic = 0x7a, kind = 0x01) => {
    const gz = gzipSync(payloadBytes);
    const out = new Uint8Array(6 + gz.byteLength);
    out[0] = magic;
    out[1] = kind;
    new DataView(out.buffer).setUint32(2, declaredLen, true);
    out.set(gz, 6);
    return out.buffer;
  };

  // 1) 正常 6 字节头 gzip 二进制帧解码还原
  const sampleObj = {
    method: "remote/rpcResult",
    id: "bin-1",
    status: 200,
    body: { ok: true, items: "中文数据".repeat(400) },
  };
  const sampleBytes = new TextEncoder().encode(JSON.stringify(sampleObj));
  assert.deepEqual(await channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(sampleBytes)), sampleObj, "6 字节头 gzip 二进制帧必须完整解码还原");

  // 2) Zip Bomb 与帧头/长度边界拒绝
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(sampleBytes, 16)),
    /ws-binary-frame-overflow/,
    "实际解压超过声明长度时必须触发 Zip Bomb 拦截",
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(sampleBytes, 8 * 1024 * 1024 + 1)),
    /ws-binary-frame-invalid-length/,
    "超过 8 MiB 硬上限必须拒绝",
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(sampleBytes, sampleBytes.byteLength, 0x79, 0x01)),
    /ws-binary-frame-invalid-header/,
  );
  await assert.rejects(
    () => channelsMod.decodeWsBinaryJsonFrame(buildBinaryGzipFrame(sampleBytes, sampleBytes.byteLength + 10)),
    /ws-binary-frame-length-mismatch/,
  );

  // 3) WS ?bin=1 协商 + binaryType=arraybuffer + FIFO 保序 + 畸形帧断链回落 + 次通道白名单
  const origWs = globalThis.WebSocket;
  const origDoc = globalThis.document;
  const origLoc = globalThis.location;
  const origNav = globalThis.navigator;
  const sockets = [];
  const streams = [];
  class FakeWs {
    constructor(url, protocols) {
      this.url = String(url);
      this.protocols = protocols;
      this.readyState = 0;
      this.binaryType = "blob";
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
    addEventListener() {}
  }
  globalThis.WebSocket = FakeWs;
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  globalThis.location = { origin: "http://127.0.0.1:45223", pathname: "/" };
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  try {
    channelsMod.clearRemoteChannels();
    const stream = channelsMod.createChannelEventStream();
    streams.push(stream);
    const received = [];
    const twoReceived = Promise.withResolvers();
    stream.onmessage = ev => {
      received.push(JSON.parse(ev.data));
      if (received.length >= 2) twoReceived.resolve();
    };
    await Promise.resolve();
    const ws = sockets[0];
    assert.ok(ws, "应建立 /api/events/ws 连接");
    assert.ok(ws.url.includes("bin=1"), "支持 DecompressionStream 时必须协商 bin=1");
    assert.equal(ws.binaryType, "arraybuffer", "WS 必须设置 binaryType='arraybuffer'");
    ws.readyState = 1;
    ws.onopen();
    ws.onmessage({ data: JSON.stringify({ method: "remote/streamReady", channelEpoch: "epoch-primary", cursor: 0, events: [] }) });
    received.length = 0;

    const ev1 = { method: "remote/settingsChanged", seqMarker: 1, pad: "x".repeat(5000) };
    const ev2 = { method: "remote/heartbeat", seqMarker: 2 };
    ws.onmessage({ data: buildBinaryGzipFrame(new TextEncoder().encode(JSON.stringify(ev1))) });
    ws.onmessage({ data: JSON.stringify(ev2) });
    await twoReceived.promise;
    assert.deepEqual(
      received.map(item => item.method),
      ["remote/settingsChanged", "remote/heartbeat"],
      "异步解压二进制帧后紧跟的明文帧必须排队 FIFO，不得乱序超车",
    );

    const hangingRpc = channelsMod.requestReadOverWs("workspace/context", { projectId: "p1" });
    ws.onmessage({ data: new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0xff]).buffer });
    await assert.rejects(
      () => hangingRpc,
      err => err?.wsTransportUnavailable === true,
      "畸形二进制帧必须触发断链并将待定 RPC 回落 HTTP",
    );
    stream.close();

    // 次通道权限白名单：未放行设置动作返回 null 且 0 帧发出，放行 workspace/files 正常走次通道 WS
    sockets.length = 0;
    channelsMod.applyChannelConfiguration({
      serverId: "44444444-4444-4444-4444-444444444444",
      token: "a".repeat(64),
      origins: ["http://127.0.0.1:45223", "https://secondary.shares.zrok.io"],
      expiresAtMs: Date.now() + 60_000,
      requestRoutingVersion: 2,
      channelRequestVersion: 2,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 400 },
        { origin: "https://secondary.shares.zrok.io", status: "ready", milliseconds: 30 },
      ],
    });
    const secStream = channelsMod.createChannelEventStream();
    streams.push(secStream);
    await Promise.resolve();
    const secWs = sockets[0];
    assert.ok(secWs, "应建立次通道 WS 连接");
    assert.ok(secWs.url.startsWith("wss://secondary.shares.zrok.io/"), "应优先选择延迟更低的次通道 WS");
    secWs.readyState = 1;
    secWs.onopen();
    secWs.onmessage({
      data: JSON.stringify({ method: "remote/streamReady", channelEpoch: "44444444-4444-4444-4444-444444444444", cursor: 0, events: [] }),
    });
    assert.equal(await channelsMod.requestReadOverWs("settings/permissions", { instanceId: "codex:local" }), null);
    assert.equal(await channelsMod.requestReadOverWs("settings/instance-api", { instanceId: "codex:local" }), null);
    assert.equal(secWs.sent.length, 0, "被次通道门禁跳过的动作不得发出无意义的 WS 帧");
    const allowedSecRpc = channelsMod.requestReadOverWs("workspace/files", { threadId: "t1", path: "" });
    assert.equal(secWs.sent.length, 1, "放行的 workspace/files 应走次通道 WS");
    const sentSecFrame = JSON.parse(secWs.sent[0]);
    secWs.onmessage({ data: JSON.stringify({ method: "remote/rpcResult", id: sentSecFrame.id, status: 200, body: { ok: true, files: [] } }) });
    assert.equal((await allowedSecRpc).status, 200);
    secStream.close();

    // requestRoutingVersion=1 时次通道禁止带斜杠动作（如 workspace/files）
    sockets.length = 0;
    channelsMod.applyChannelConfiguration({
      serverId: "66666666-6666-6666-6666-666666666666",
      token: "e".repeat(64),
      origins: ["http://127.0.0.1:45223", "https://secondary.shares.zrok.io"],
      expiresAtMs: Date.now() + 60_000,
      requestRoutingVersion: 1,
      channelRequestVersion: 2,
      measurements: [
        { origin: "http://127.0.0.1:45223", status: "ready", milliseconds: 400 },
        { origin: "https://secondary.shares.zrok.io", status: "ready", milliseconds: 30 },
      ],
    });
    const v1Stream = channelsMod.createChannelEventStream();
    streams.push(v1Stream);
    await Promise.resolve();
    const v1Ws = sockets[0];
    v1Ws.readyState = 1;
    v1Ws.onopen();
    v1Ws.onmessage({
      data: JSON.stringify({ method: "remote/streamReady", channelEpoch: "66666666-6666-6666-6666-666666666666", cursor: 0, events: [] }),
    });
    assert.equal(await channelsMod.requestReadOverWs("workspace/files", { threadId: "t1", path: "" }), null);
    v1Stream.close();
  } finally {
    for (const s of streams) s?.close?.();
    channelsMod.clearRemoteChannels();
    globalThis.WebSocket = origWs;
    globalThis.document = origDoc;
    globalThis.location = origLoc;
    Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
  }
});

test("[LP-0796] sw.js 预缓存资源排序 rank() 确保 /styles/ 优先于 JS 与其他资源并保持确定性顺序", async () => {
  // 对应旧源码：assets/harness/sw.js:507-517（现位于 assets/harness/sw.js:487-499）
  const { createHash } = await import("node:crypto");
  const sha256Hex = bytes => createHash("sha256").update(bytes).digest("hex");
  const rawEntries = [
    { path: "/misc/other.svg", contentType: "image/svg+xml", body: "<svg/>" },
    { path: "/features/appearance/theme.js", contentType: "application/javascript; charset=utf-8", body: "// theme" },
    { path: "/styles/features.css", contentType: "text/css; charset=utf-8", body: "/* features */" },
    { path: "/app.js", contentType: "application/javascript; charset=utf-8", body: "// app" },
    { path: "/styles/tokens.css", contentType: "text/css; charset=utf-8", body: "/* tokens */" },
    { path: "/style.css", contentType: "text/css; charset=utf-8", body: "/* style */" },
    { path: "/themes/elver.json", contentType: "application/json; charset=utf-8", body: "{}" },
    { path: "/", contentType: "text/html; charset=utf-8", body: "<!doctype html>" },
    { path: "/platform.js", contentType: "application/javascript; charset=utf-8", body: "// platform" },
    { path: "/core/action-guards.js", contentType: "application/javascript; charset=utf-8", body: "// guards" },
    { path: "/styles/layout.css", contentType: "text/css; charset=utf-8", body: "/* layout */" },
    { path: "/app/workspace-islands.js", contentType: "application/javascript; charset=utf-8", body: "// deferred island" },
    { path: "/vendor/mermaid.esm.js", contentType: "application/javascript; charset=utf-8", body: "// deferred mermaid" },
  ];
  const fileMap = new Map();
  const manifestFiles = [...rawEntries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(entry => {
      const bytes = new TextEncoder().encode(entry.body);
      const record = { path: entry.path, contentType: entry.contentType, size: bytes.byteLength, sha256: sha256Hex(bytes) };
      fileMap.set(entry.path, { ...record, bytes });
      return record;
    });

  // 按 sw.js::manifestVersion 规则计算有效摘要，驱动真实 install 事件端到端排序验证
  const versionParts = [];
  const pushU64 = n => {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, BigInt(n), false);
    versionParts.push(buf);
  };
  const pushStr = s => {
    const b = new TextEncoder().encode(s);
    pushU64(b.byteLength);
    versionParts.push(b);
  };
  for (const file of manifestFiles) {
    pushStr(file.path);
    pushStr(file.contentType);
    pushU64(file.size);
    pushStr(file.sha256);
  }
  const version = sha256Hex(Buffer.concat(versionParts));
  const manifest = { schemaVersion: 1, minShellVersion: 1, version, files: manifestFiles };

  const runInstall = async () => {
    const listeners = new Map();
    const cacheStorage = new Map();
    const fetchedPaths = [];
    const openCache = name => {
      if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
      const store = cacheStorage.get(name);
      return {
        async match(key) {
          const resp = store.get(typeof key === "string" ? key : key.url);
          return resp ? resp.clone() : undefined;
        },
        async put(key, resp) {
          store.set(typeof key === "string" ? key : key.url, resp.clone());
        },
        async delete(key) {
          return store.delete(typeof key === "string" ? key : key.url);
        },
      };
    };
    const swGlobals = {
      self: {
        location: new URL(`https://elves.test/sw.js?resources=${version}`),
        clients: { matchAll: async () => [], claim: async () => {} },
        skipWaiting: async () => {},
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
      },
      caches: {
        open: async name => openCache(name),
        keys: async () => [...cacheStorage.keys()],
        delete: async name => cacheStorage.delete(name),
      },
      fetch: async input => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(rawUrl, "https://elves.test").pathname;
        if (path === "/app-resources.json") {
          const resp = new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
          Object.defineProperty(resp, "url", { value: "https://elves.test/app-resources.json" });
          return resp;
        }
        fetchedPaths.push(path);
        const item = fileMap.get(path);
        const resp = new Response(item.bytes, {
          status: 200,
          headers: { "Content-Type": item.contentType, "Content-Length": String(item.size) },
        });
        Object.defineProperty(resp, "url", { value: `https://elves.test${path}` });
        return resp;
      },
    };
    await withHarnessMocks(
      {},
      async loader => {
        await loader.importModule("assets/harness/sw.js");
        let installPromise = null;
        listeners.get("install")({
          waitUntil(promise) {
            installPromise = promise;
          },
        });
        await installPromise;
      },
      { assetRoot: REPO_ROOT, globals: swGlobals },
    );
    return fetchedPaths;
  };

  // 两次独立安装验证确定性排序：/styles/* 紧跟 /style.css（早于 /platform.js、/app.js 与核心模块目录），延迟资源排除
  const firstOrder = await runInstall();
  const secondOrder = await runInstall();
  const expectedOrder = [
    "/",
    "/style.css",
    "/styles/features.css",
    "/styles/layout.css",
    "/styles/tokens.css",
    "/platform.js",
    "/app.js",
    "/core/action-guards.js",
    "/features/appearance/theme.js",
    "/themes/elver.json",
    "/misc/other.svg",
  ];
  assert.deepEqual(firstOrder, expectedOrder);
  assert.deepEqual(secondOrder, expectedOrder, "多次安装必须保持确定性排序");
  assert.equal(firstOrder.includes("/app/workspace-islands.js"), false, "/app/* 延迟资源不得进入必需预缓存");
  assert.equal(firstOrder.includes("/vendor/mermaid.esm.js"), false, "deferredResourcePaths 不得进入必需预缓存");
});

test("[LP-0397] cache-recovery.js 前端交互：waitForVersion 状态流转、30s 超时中止、MessageChannel warmup 与 #recovery-retry 重试节流", async () => {
  // 对应旧源码：assets/harness/cache-recovery.js:137-248（C10-0033~0038）
  const { sha256Hex } = await import("../assets/harness/sha256.js");
  const encodeU64 = value => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(value));
    return out;
  };
  const rootBytes = new TextEncoder().encode("<!doctype html>");
  const manifestFiles = [{ path: "/", contentType: "text/html; charset=utf-8", size: rootBytes.byteLength, sha256: await sha256Hex(rootBytes) }];
  const digestChunks = [];
  for (const item of manifestFiles) {
    for (const part of [item.path, item.contentType]) {
      const encoded = new TextEncoder().encode(part);
      digestChunks.push(encodeU64(encoded.byteLength), encoded);
    }
    digestChunks.push(encodeU64(item.size));
    const shaEncoded = new TextEncoder().encode(item.sha256);
    digestChunks.push(encodeU64(shaEncoded.byteLength), shaEncoded);
  }
  const version = await sha256Hex(Buffer.concat(digestChunks));
  const manifest = { schemaVersion: 1, minShellVersion: 1, version, files: manifestFiles };
  const origin = "https://demo.shares.zrok.io";
  const swUrl = `${origin}/sw.js?resources=${encodeURIComponent(version)}`;

  const makeTarget = (extra = {}) => {
    const map = new Map();
    return Object.assign(extra, {
      listeners: map,
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      emit(type, evt = {}) {
        for (const fn of [...(map.get(type) ?? [])]) fn(evt);
      },
    });
  };
  const nativeSetTimeout = globalThis.setTimeout;
  const flush = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise(resolve => nativeSetTimeout(resolve, 2));
    }
  };

  async function runRecoveryScenario({ isSecure = true, onRegister, fetchManifest }, run) {
    const els = {
      "recovery-status": { textContent: "" },
      "recovery-next-step": { textContent: "" },
      "recovery-retry": makeTarget({ disabled: false }),
      "recovery-return": { hidden: true },
      "recovery-address": { textContent: "" },
    };
    const cookies = [];
    const docStub = {
      getElementById: id => els[id] ?? null,
      set cookie(v) {
        cookies.push(String(v));
      },
      get cookie() {
        return cookies.at(-1) ?? "";
      },
    };
    const timers = new Map();
    let nextTimerId = 1;
    let nowMs = 1_700_000_000_000;
    const origDateNow = Date.now;
    const channels = [];
    class FakeMessageChannel {
      constructor() {
        this.port1 = {
          onmessage: null,
          closed: false,
          close() {
            this.closed = true;
          },
        };
        this.port2 = {
          closed: false,
          close() {
            this.closed = true;
          },
        };
        channels.push(this);
      }
    }
    const winStub = makeTarget();
    let manifestCalls = 0;
    let registerCalls = 0;
    const globals = {
      window: winStub,
      document: docStub,
      location: { origin, protocol: "https:", hostname: "demo.shares.zrok.io" },
      isSecureContext: isSecure,
      navigator: {
        serviceWorker: {
          register: async (scriptPath, opts) => {
            registerCalls += 1;
            return onRegister(scriptPath, opts, registerCalls);
          },
        },
      },
      MessageChannel: FakeMessageChannel,
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: id => {
        timers.delete(id);
      },
      fetch: async input => {
        manifestCalls += 1;
        if (fetchManifest) return fetchManifest(input, manifestCalls);
        const resp = new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
        Object.defineProperty(resp, "url", { value: `${origin}/app-resources.json` });
        return resp;
      },
    };
    Date.now = () => nowMs;
    try {
      await withHarnessMocks(
        {},
        async loader => {
          await loader.importModule("assets/harness/cache-recovery.js");
          await flush();
          await run({
            els,
            cookies,
            channels,
            timers,
            getManifestCalls: () => manifestCalls,
            getRegisterCalls: () => registerCalls,
            advanceNow: ms => {
              nowMs += ms;
            },
            fireTimers: (minDelay = 0) => {
              for (const [id, entry] of [...timers.entries()]) {
                if (entry.delay >= minDelay) {
                  timers.delete(id);
                  entry.fn();
                }
              }
            },
            clickRetry: async () => {
              els["recovery-retry"].emit("click");
              await flush();
            },
          });
        },
        { assetRoot: REPO_ROOT, globals },
      );
    } finally {
      Date.now = origDateNow;
    }
  }

  // 1) waitForVersion：installing -> updatefound/statechange -> redundant 报安装失败；waiting(installed) 提示关闭旧页
  {
    let reg;
    await runRecoveryScenario(
      {
        onRegister: () => {
          reg = makeTarget({ installing: makeTarget({ scriptURL: swUrl, state: "installing" }), waiting: null, active: null });
          return reg;
        },
      },
      async s => {
        assert.equal(s.els["recovery-address"].textContent, `${origin}/`);
        assert.ok(
          s.cookies.some(c => c.includes("zrok_interstitial=1")),
          "zrok HTTPS 恢复页须自动设置 zrok_interstitial Cookie",
        );
        assert.equal(reg.listeners.get("updatefound")?.size, 1, "waitForVersion 须监听 registration updatefound");
        assert.equal(reg.installing.listeners.get("statechange")?.size, 1, "waitForVersion 须监听 worker statechange");
        // 1a) redundant 触发安装失败并清理全部订阅
        reg.installing.state = "redundant";
        reg.installing.emit("statechange", { target: reg.installing });
        await flush();
        assert.equal(s.els["recovery-status"].textContent, "网页资源安装失败，请稍后重新检查");
        assert.equal(reg.listeners.get("updatefound")?.size ?? 0, 0, "失败后须解除 updatefound 监听");
        assert.equal(reg.installing.listeners.get("statechange")?.size ?? 0, 0, "失败后须解除 statechange 监听");
        // 1b) 超过 10s 后点击重试，waiting installed 返回 waiting 提示关闭旧页面
        s.advanceNow(10_000);
        await s.clickRetry();
        const waitingWorker = reg.installing;
        reg.waiting = waitingWorker;
        reg.installing = null;
        waitingWorker.state = "installed";
        waitingWorker.emit("statechange", { target: waitingWorker });
        await flush();
        assert.equal(s.els["recovery-status"].textContent, "新版网页资源已准备好。");
        assert.match(s.els["recovery-next-step"].textContent, /关闭此网站的所有旧页面/);
        assert.equal(s.els["recovery-return"].hidden, true);
      },
    );
  }

  // 2) waitForVersion 30s 超时中止（signal abort）并解除监听
  {
    let reg;
    await runRecoveryScenario(
      {
        onRegister: () => {
          reg = makeTarget({ installing: makeTarget({ scriptURL: swUrl, state: "installing" }), waiting: null, active: null });
          return reg;
        },
      },
      async s => {
        assert.equal(s.els["recovery-retry"].disabled, true, "恢复进行中应禁用重试按钮");
        // 并发点击重试在 busy=true 期间必须被拦截
        await s.clickRetry();
        assert.equal(s.getManifestCalls(), 1, "busy 期间点击 #recovery-retry 不得重入 recover");
        s.fireTimers(30_000);
        await flush();
        assert.match(s.els["recovery-status"].textContent, /超过30秒/);
        assert.equal(s.els["recovery-retry"].disabled, false);
        assert.equal(reg.listeners.get("updatefound")?.size ?? 0, 0, "超时中止后必须清理 updatefound 监听");
        assert.equal(reg.installing.listeners.get("statechange")?.size ?? 0, 0, "超时中止后必须清理 statechange 监听");
      },
    );
  }

  // 3) MessageChannel warmup：忽略无关/错版本消息、30s 超时关闭端口、失败展示原因、成功后展示返回链接，以及 #recovery-retry 10s 节流与节流后重跑
  {
    const posted = [];
    const activeWorker = makeTarget({
      scriptURL: swUrl,
      state: "activated",
      postMessage(msg, transfer) {
        posted.push({ msg, transfer });
      },
    });
    await runRecoveryScenario(
      {
        onRegister: () => makeTarget({ installing: null, waiting: null, active: activeWorker }),
      },
      async s => {
        assert.equal(posted.length, 1);
        assert.deepEqual(posted[0].msg, { type: "elves-cache-warmup", version });
        // 3a) 无关类型和错版本消息不得提前结束 warmup
        const ch1 = s.channels[0];
        ch1.port1.onmessage({ data: { type: "other", version, ok: true } });
        ch1.port1.onmessage({ data: { type: "elves-cache-warmup-result", version: "0".repeat(64), ok: true } });
        await flush();
        assert.equal(s.els["recovery-return"].hidden, true);
        // 3b) warmup 30s 超时中止并关闭 MessageChannel 双端口
        s.fireTimers(30_000);
        await flush();
        assert.match(s.els["recovery-status"].textContent, /校验网页资源超过30秒/);
        assert.equal(ch1.port1.closed, true, "warmup 超时必须关闭 port1");
        assert.equal(ch1.port2.closed, true, "warmup 超时必须关闭 port2");

        // 3c) 10s 内点击 #recovery-retry 触发节流提示且不发新请求
        s.advanceNow(5_000);
        await s.clickRetry();
        assert.equal(s.els["recovery-status"].textContent, "刚刚已检查，请稍候再试。");
        assert.equal(s.getRegisterCalls(), 1, "10s 节流期内点击 #recovery-retry 不得重新执行 recover");

        // 3d) 满 10s 后点击重试 -> warmup ok:false 展示失败消息
        s.advanceNow(5_000);
        await s.clickRetry();
        assert.equal(s.getRegisterCalls(), 2);
        const ch2 = s.channels[1];
        ch2.port1.onmessage({ data: { type: "elves-cache-warmup-result", version, ok: false, message: "缺少必需脚本" } });
        await flush();
        assert.equal(s.els["recovery-status"].textContent, "缺少必需脚本");
        assert.equal(s.els["recovery-return"].hidden, true);
        assert.equal(ch2.port1.closed, true);

        // 3e) 再次满 10s 点击重试 -> warmup ok:true 修复成功并显示返回链接
        s.advanceNow(10_000);
        await s.clickRetry();
        const ch3 = s.channels[2];
        ch3.port1.onmessage({ data: { type: "elves-cache-warmup-result", version, ok: true } });
        await flush();
        assert.equal(s.els["recovery-status"].textContent, "网页缓存已修复，可以重新打开远程会话。");
        assert.equal(s.els["recovery-return"].hidden, false, "warmup 成功后须显示返回远程会话链接");
        assert.equal(ch3.port1.closed, true);
        assert.equal(ch3.port2.closed, true);
      },
    );
  }

  // 4) 非安全上下文提示需 HTTPS 或本机安全访问环境
  {
    await runRecoveryScenario({ isSecure: false, onRegister: () => makeTarget({}) }, async s => {
      assert.equal(s.els["recovery-status"].textContent, "网页缓存恢复需要 HTTPS 或本机安全访问环境");
      assert.equal(s.getManifestCalls(), 0);
    });
  }
});

test("OPT-054 防退化门禁：总体积/入口闭包预算、/app/ 相对导入与 Web Worker DOM 边界及宿主去重校验", async () => {
  // 1) validateWorkspaceAppBuildBudgets：拦截总体积 > 16,580,608 B（16 MiB - 192 KiB）与 workspace-islands.js 静态闭包 > 1,310,720 B
  assert.equal(WORKSPACE_APP_TOTAL_BYTES_BUDGET, 16 * 1024 * 1024 - 192 * 1024);
  const okBudgets = validateWorkspaceAppBuildBudgets({
    appFileSizes: {
      "app/workspace-islands.js": 6_000,
      "app/chunks/core.js": 800_000,
      "app/chunks/lazy-only.js": WORKSPACE_APP_TOTAL_BYTES_BUDGET - 806_000,
    },
    sources: {
      "app/workspace-islands.js": `import "./chunks/core.js"; export const load = () => import("./chunks/lazy-only.js");`,
      "app/chunks/core.js": `import "../../core/request-scheduler.js"; export const ok = 1;`,
      "app/chunks/lazy-only.js": `export const lazy = 2;`,
    },
  });
  assert.deepEqual(okBudgets.findings, []);
  assert.equal(okBudgets.totalBytes, WORKSPACE_APP_TOTAL_BYTES_BUDGET);
  assert.equal(okBudgets.closureBytes, 806_000);

  const overBudgets = validateWorkspaceAppBuildBudgets({
    appFileSizes: {
      "app/workspace-islands.js": 10_000,
      "app/chunks/huge-static.js": WORKSPACE_ISLANDS_STATIC_CLOSURE_MAX_BYTES + 1,
      "app/chunks/extra.js": WORKSPACE_APP_TOTAL_BYTES_BUDGET,
    },
    sources: {
      "app/workspace-islands.js": `import "./chunks/huge-static.js";`,
      "app/chunks/huge-static.js": `export const x = 1;`,
      "app/chunks/extra.js": `export const y = 2;`,
    },
  });
  assert.ok(overBudgets.findings.some(msg => msg.includes("全部构建产物总字节数") && msg.includes("超出预算上限")));
  assert.ok(overBudgets.findings.some(msg => msg.includes("静态导入递归闭包") && msg.includes("超出上限")));

  // 3) validateWorkspaceAppRelativeImportsAndWorkers：拦截悬空相对导入与 Worker 闭包引用顶层 DOM 宿主模块
  const workerFindings = validateWorkspaceAppRelativeImportsAndWorkers({
    sources: {
      "app/document-worker.js": `import "./chunks/doc-helper.js";`,
      "app/image-worker.js": `export {};`,
      "app/highlight-worker.js": `import "../format.js";`,
      "app/pierre-diff-worker.js": `export const ok = 1;`,
      "app/chunks/doc-helper.js": `import "../../pwa.js"; import("./missing-lazy.js");`,
      "format.js": `export const fmt = x => String(x);`,
      "pwa.js": `window.addEventListener("load", () => document.title);`,
    },
    resourceFileSet: new Set([
      "app/document-worker.js",
      "app/image-worker.js",
      "app/highlight-worker.js",
      "app/pierre-diff-worker.js",
      "app/chunks/doc-helper.js",
      "format.js",
      "pwa.js",
    ]),
  });
  assert.ok(workerFindings.some(msg => msg.includes("missing-lazy.js") && msg.includes("不存在")));
  assert.ok(workerFindings.some(msg => msg.includes("app/document-worker.js") && msg.includes("assets/harness/pwa.js")));
  assert.equal(
    workerFindings.some(msg => msg.includes("app/highlight-worker.js")),
    false,
    "纯无 DOM 宿主模块 format.js 应允许被 Worker 静态引用",
  );
  assert.deepEqual(findTopLevelDomHostAccesses("clean.js", `export function later() { return window.location.href; }`), []);
  assert.deepEqual(findTopLevelDomHostAccesses("bad.js", `const init = () => document.body; init();`), ["document"]);
  assert.deepEqual(findTopLevelDomHostAccesses("bad-static.js", `class A { static { document.title = "x"; } static v = localStorage.getItem("k"); }`), [
    "document",
    "localStorage",
  ]);

  // 4) validateNoDuplicatedHostRuntimeModules：覆盖新去重的宿主共享模块（含 core/request-scheduler.js 单例）
  const dupFindings = validateNoDuplicatedHostRuntimeModules({
    "app/chunks/bad-dup.js": `const c = { sideAuxActive: 0 }; const m = "elves-has-remote-background-v1";`,
    "app/chunks/clean-ext.js": `import { runScheduledRequest } from "../../core/request-scheduler.js"; export { runScheduledRequest };`,
  });
  assert.ok(dupFindings.some(msg => msg.includes("core/request-scheduler.js")));
  assert.ok(dupFindings.some(msg => msg.includes("features/appearance/theme.js")));
  assert.equal(
    dupFindings.some(msg => msg.includes("clean-ext.js")),
    false,
  );
});
