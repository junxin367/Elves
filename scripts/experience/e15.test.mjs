// T8 ② 长期防回归测试：表格驱动校验 E15 整会话订阅统计（跨行/尾随逗号/泛型/块体返回/Boolean 排除/子字段排除）。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { countWholeSessionStoreSubscribes, countWholeThreadLiveSubscribes } from "./scenarios/e15.mjs";

const SESSION_STORE_CASES = [
  { name: "无参整 store 订阅", code: "const s = useSessionStore();", expected: 1 },
  { name: "带泛型无参订阅", code: "const s = useSessionStore<SessionState>();", expected: 1 },
  { name: "恒等箭头函数", code: "const s = useSessionStore(s => s);", expected: 1 },
  { name: "跨行带尾随逗号", code: "const s = useSessionStore(\n  s => s,\n);", expected: 1 },
  { name: "带泛型跨行加类型标注和尾随逗号", code: "const s = useSessionStore<SessionState>(\n  (state: SessionState) => state,\n);", expected: 1 },
  { name: "块体返回整个 state", code: "const s = useSessionStore((s) => {\n  return s;\n});", expected: 1 },
  { name: "带第二参数 shallow 的恒等订阅", code: "const s = useSessionStore(s => s, shallow);", expected: 1 },
  { name: "带 as 类型断言返回 state", code: "const s = useSessionStore(s => s as SessionState);", expected: 1 },
  { name: "useShallow 包裹恒等订阅", code: "const s = useSessionStore(useShallow(s => s));", expected: 1 },
  { name: "useShallow 包裹对象返回整 store", code: "const s = useSessionStore(useShallow(s => ({ store: s, id: s.selectedThreadId })));", expected: 1 },
  { name: "只取单个字段不算整订阅", code: "const id = useSessionStore(s => s.selectedThreadId);", expected: 0 },
  { name: "getState 非订阅读取", code: "const st = useSessionStore.getState();", expected: 0 },
  { name: "字符串和注释中出现不算", code: '// useSessionStore()\nconst x = "useSessionStore()";', expected: 0 },
  { name: "对象成员方法调用不算", code: "const x = stores.useSessionStore();", expected: 0 },
];

const THREAD_LIVE_STORE_CASES = [
  { name: "无参整 store 订阅", code: "const t = useThreadLiveStore();", expected: 1 },
  { name: "带泛型无参订阅", code: "const t = useThreadLiveStore<ThreadLiveState>();", expected: 1 },
  { name: "恒等返回整 store", code: "const t = useThreadLiveStore(s => s);", expected: 1 },
  { name: "跨行带尾随逗号返回整个 byThreadId 字典", code: "const m = useThreadLiveStore(\n  s => s.byThreadId,\n);", expected: 1 },
  { name: "带泛型返回 byThreadId[id] 整切片", code: "const sl = useThreadLiveStore<ThreadSlice | undefined>(\n  s => s.byThreadId[id],\n);", expected: 1 },
  { name: "三元表达式返回整切片", code: "const sl = useThreadLiveStore(s => (id ? s.byThreadId[id] : undefined));", expected: 1 },
  {
    name: "三元加空值合并返回整切片",
    code: "const sl = useThreadLiveStore(state => (pane.threadId ? (state.byThreadId[pane.threadId] ?? null) : null));",
    expected: 1,
  },
  { name: "块体经局部别名返回整切片", code: "const sl = useThreadLiveStore(s => { const cur = s.byThreadId[id]; return cur; });", expected: 1 },
  { name: "解构参数直接返回 byThreadId[id]", code: "const sl = useThreadLiveStore(({ byThreadId }) => byThreadId[id]);", expected: 1 },
  { name: "解构重命名返回整 byThreadId 字典", code: "const map = useThreadLiveStore(({ byThreadId: dict }) => dict);", expected: 1 },
  { name: "useShallow 包裹直接返回整切片", code: "const sl = useThreadLiveStore(useShallow(s => s.byThreadId[id]));", expected: 1 },
  { name: "useShallow 包裹返回对象含整切片", code: "const res = useThreadLiveStore(useShallow(s => ({ slice: s.byThreadId[id], count: 1 })));", expected: 1 },
  { name: "直接返回对象含整切片", code: "const res = useThreadLiveStore(s => ({ slice: s.byThreadId[id] }));", expected: 1 },
  { name: "useShallow 包裹返回数组含整切片", code: "const pair = useThreadLiveStore(useShallow(s => [s.byThreadId[id], s.version]));", expected: 1 },
  { name: "展开整切片到对象字面量", code: "const copy = useThreadLiveStore(useShallow(s => ({ ...s.byThreadId[id] })));", expected: 1 },
  {
    name: "useShallow 包裹对象仅取子字段不算整订阅",
    code: "const res = useThreadLiveStore(useShallow(s => ({ thread: s.byThreadId[id]?.thread, has: Boolean(s.byThreadId[id]) })));",
    expected: 0,
  },
  {
    name: "useShallow 包裹数组仅取子字段不算整订阅",
    code: "const pair = useThreadLiveStore(useShallow(s => [s.byThreadId[id]?.thread, s.byThreadId[id]?.status]));",
    expected: 0,
  },
  { name: "解构参数转 Boolean 不算整订阅", code: "const has = useThreadLiveStore(({ byThreadId }) => Boolean(byThreadId[id]));", expected: 0 },
  { name: "解构参数只取子字段不算整订阅", code: "const th = useThreadLiveStore(({ byThreadId }) => byThreadId[id]?.thread ?? null);", expected: 0 },
  { name: "Boolean(s.byThreadId[id]) 判定存在性不算整订阅", code: "const has = useThreadLiveStore(s => Boolean(s.byThreadId[id]));", expected: 0 },
  { name: "逻辑非 !!s.byThreadId[id] 不算整订阅", code: "const has = useThreadLiveStore(s => !!s.byThreadId[id]);", expected: 0 },
  { name: "与 null/undefined 比较不算整订阅", code: "const has = useThreadLiveStore(s => s.byThreadId[id] != null);", expected: 0 },
  { name: "只取切片子字段 thread 不算整订阅", code: "const th = useThreadLiveStore(s => (id ? (s.byThreadId[id]?.thread ?? null) : null));", expected: 0 },
  {
    name: "只取切片嵌套字段 compaction 不算整订阅",
    code: "const locked = useThreadLiveStore(state => (id ? Boolean(state.byThreadId[id]?.compaction?.active) : false));",
    expected: 0,
  },
  { name: "复用预定义 selector 函数不算整订阅", code: "const ver = useThreadLiveStore(selectThreadTokenUsageVersion(id));", expected: 0 },
  { name: "getState().byThreadId[id] 非订阅读取不算", code: "const sl = useThreadLiveStore.getState().byThreadId[id];", expected: 0 },
  { name: "注释或字符串里出现不算", code: '/* useThreadLiveStore(s => s.byThreadId[id]) */\nconst s = "useThreadLiveStore()";', expected: 0 },
];

test("E15 useSessionStore 整会话订阅表格校验", () => {
  for (const tc of SESSION_STORE_CASES) {
    const actual = countWholeSessionStoreSubscribes(tc.code);
    assert.equal(actual, tc.expected, `${tc.name}: 期望 ${tc.expected}，实际 ${actual}`);
  }
});

test("E15 useThreadLiveStore 整会话订阅表格校验", () => {
  for (const tc of THREAD_LIVE_STORE_CASES) {
    const actual = countWholeThreadLiveSubscribes(tc.code);
    assert.equal(actual, tc.expected, `${tc.name}: 期望 ${tc.expected}，实际 ${actual}`);
  }
});

test("E15 纯 .ts 文件中的无逗号泛型箭头函数不因 JSX 插件误报语法错", () => {
  const pureTs = "const idFn = <T>(x: T) => x;\nconst sl = useThreadLiveStore(s => s.byThreadId[id]);";
  assert.equal(countWholeThreadLiveSubscribes(pureTs, { filename: "helper.ts" }), 1);
  assert.equal(countWholeSessionStoreSubscribes("const idFn = <T>(x: T) => x;\nconst s = useSessionStore();", { filename: "helper.ts" }), 1);
});
