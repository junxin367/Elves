import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";
import { missingTypeScriptPackage } from "./workspace-ts-test-loader.mjs";
import { resolve } from "node:path";
import { findDuplicateObjectKeys, findRedeclaredNames, findUndeclaredNames, findUnusedNames, loadTypeScript } from "./harness-undeclared-names.mjs";

const ts = loadTypeScript(resolve(import.meta.dirname, "../apps/elves-management/package.json"));

function requireTs() {
  assert.ok(ts, "未找到必需依赖 TypeScript，禁止静默跳过 OPT-006 静态检查测试（请先在 apps/elves-management 执行 npm ci）");
  return ts;
}

function check(files) {
  const sources = new Map(Object.entries(files).map(([name, text]) => [`/virtual/${name}`, text]));
  return findUndeclaredNames(requireTs(), sources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
}

test("缺少 TypeScript 时 check-harness-assets 硬门禁必须非零退出且不得输出“均有效”", t => {
  requireTs();
  const checkScript = resolve(import.meta.dirname, "check-harness-assets.mjs");
  const missingPkg = missingTypeScriptPackage(t);
  assert.equal(loadTypeScript(missingPkg), null, "负例不能解析到宿主环境的 TypeScript");
  const res = spawnHiddenSync(process.execPath, [checkScript], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_TS_PACKAGE_JSON: missingPkg },
  });
  assert.ifError(res.error);
  assert.ok(Number.isInteger(res.status) && res.status !== 0, `缺少 TypeScript 时必须以非零状态退出，实际 status=${res.status}`);
  assert.match(res.stderr || "", /未找到 TypeScript/, `stderr 应明确提示缺少 TypeScript，实得：${res.stderr}`);
  assert.doesNotMatch(res.stdout || "", /均有效/, `缺少 TypeScript 时绝不得输出“均有效”，实得：${res.stdout}`);
});

test("漏掉导入的调用被发现（页面有 id=notice 元素时运行时只会报 notice is not a function）", () => {
  assert.deepEqual(
    check({
      "a.js": 'export function recover(record) {\n  if (record.action === "editMessage")\n    notice("失败", true);\n}\n',
    }),
    ["a.js:3:notice"],
  );
  assert.deepEqual(
    check({
      "a.js": 'import { notice } from "./notice.js";\nexport function recover() { notice("失败", true); }\n',
    }),
    [],
  );
});

test("模块层函数不能使用别的函数的参数（侧边会话已读回调曾因此抛 ReferenceError）", () => {
  assert.deepEqual(
    check({
      "a.js": "export function mount(options) { return side(); }\nfunction side() {\n  return options.onRead?.(1);\n}\n",
    }),
    ["a.js:3:options"],
  );
  assert.deepEqual(
    check({
      "a.js": "export function mount(options) { return side(options.onRead); }\nfunction side(onRead) { return onRead?.(1); }\n",
    }),
    [],
  );
});

test("简写属性和展开里的未声明名字同样被发现", () => {
  assert.deepEqual(check({ "a.js": "export const value = { renderSidebar, ...missing };\n" }), ["a.js:1:renderSidebar", "a.js:1:missing"]);
});

test("局部声明、解构、参数默认值、catch、类和提升的函数都算已声明", () => {
  assert.deepEqual(
    check({
      "a.js": [
        "export function run({ a, b: [c] }, d = a, ...rest) {",
        "  try { later(); } catch (error) { return [error, c, d, rest, label]; }",
        "  for (const item of rest) { if (item) break; }",
        "  const { x = 1, ...others } = d; class Local { static value = x; method() { return others; } }",
        "  return new Local();",
        "  function later() {}",
        "}",
        "const label = 1;",
      ].join("\n"),
    }),
    [],
  );
});

test("typeof 探测不计入，浏览器与 Service Worker 全局不误报", () => {
  assert.deepEqual(
    check({
      "a.js": [
        'export const ok = typeof notDefinedAnywhere === "function";',
        "export const globals = [document, window, navigator, isSecureContext, HTMLDetailsElement, XMLSerializer,",
        "  Infinity, NaN, fetch, structuredClone, matchMedia, requestAnimationFrame, indexedDB, EventSource];",
      ].join("\n"),
      "sw.js": "self.addEventListener('fetch', event => { event.respondWith(caches.match(event.request)); self.clients.claim(); });\n",
    }),
    [],
  );
});

test("对象字面量重复属性键（TS1117）被静态捕获", () => {
  const sources = new Map([["/virtual/dup.js", "export const pane = { syncLiveStore: 1, other: 2, syncLiveStore: 3 };\n"]]);
  const dupes = findDuplicateObjectKeys(requireTs(), sources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.deepEqual(dupes, ["dup.js:1:syncLiveStore"]);
});

test("no-redeclare：同作用域块级、函数、导入、形参、顶层提升 var、catch 与块内函数冲突均被捕获，合法子作用域不误报", () => {
  const sources = new Map([
    [
      "/virtual/redecl.js",
      [
        'import { foo, imp, imp2 } from "./dep.js";',
        "const foo = 1;",
        "let a = 1;",
        "let a = 2;",
        "if (true) { var imp = 1; }",
        "for (var imp2 = 0; imp2 < 1; imp2++) {}",
        "export function run(param = 1, p2) {",
        "  var param = 2;",
        "  var p2;",
        "  var x = 1;",
        "  var x = 2;",
        "  const inner = () => { var x = 3; return x; };",
        "  try { if (param) { function dupFn() {} function dupFn() {} dupFn(); } } catch (err) { let err = 1; return err; }",
        "  try {} catch ({ destructured }) { var destructured = 1; return destructured; }",
        "  if (p2) { const ok = 1; return ok; } else { const ok = 2; return ok; }",
        "  for (let i = 0; i < 1; i++) {} for (let i = 0; i < 1; i++) {}",
        "  const fnExpr = function myName() { const myName = 1; return myName; };",
        "  return foo + a + x + inner() + fnExpr();",
        "}",
      ].join("\n"),
    ],
  ]);
  const findings = findRedeclaredNames(requireTs(), sources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.ok(findings.includes("redecl.js:2:foo"), `应捕获导入与局部声明冲突: ${findings}`);
  assert.ok(findings.includes("redecl.js:4:a"), `应捕获同作用域 let 重复声明: ${findings}`);
  assert.ok(findings.includes("redecl.js:5:imp"), `应捕获顶层块内提升 var 与导入冲突: ${findings}`);
  assert.ok(findings.includes("redecl.js:6:imp2"), `应捕获顶层循环内提升 var 与导入冲突: ${findings}`);
  assert.ok(findings.includes("redecl.js:8:param"), `应捕获函数内 var 覆写带默认值形参: ${findings}`);
  assert.ok(findings.includes("redecl.js:9:p2"), `应捕获函数内无初始化器 var 覆写形参: ${findings}`);
  assert.ok(findings.includes("redecl.js:11:x"), `应捕获同函数作用域 var 重复声明: ${findings}`);
  assert.ok(findings.includes("redecl.js:13:dupFn"), `应捕获词法块内重复函数声明: ${findings}`);
  assert.ok(findings.includes("redecl.js:13:err"), `应捕获 catch 块内 let 重声明 (TS2492): ${findings}`);
  assert.ok(findings.includes("redecl.js:14:destructured"), `应捕获解构 catch 内 var 冲突: ${findings}`);
  assert.ok(!findings.some(item => item.startsWith("redecl.js:12:")), `内层函数作用域 var 不得误报: ${findings}`);
  assert.ok(!findings.some(item => item.startsWith("redecl.js:15:")), `不同 if/else 块同名 const 不得误报: ${findings}`);
  assert.ok(!findings.some(item => item.startsWith("redecl.js:16:")), `多个独立 for 循环同名 let 不得误报: ${findings}`);
  assert.ok(!findings.some(item => item.startsWith("redecl.js:17:")), `函数表达式名遮蔽不得误报: ${findings}`);
});

test("no-unused-vars：捕获未使用的导入（含 _ 前缀与多行 import）、局部变量与参数，放行非导入 _ 前缀忽略写法", () => {
  const sources = new Map([
    [
      "/virtual/unused.js",
      [
        'import { usedFn, deadImport } from "./dep.js";',
        "import {\n  multiDeadA,\n  multiDeadB\n} from './dead.js';",
        'import _deadDef from "./def.js";',
        'import { _deadNamed, x as _deadAlias, _usedNamed } from "./under.js";',
        'import * as _deadNs from "./ns.js";',
        "export function run(usedArg, unusedArg, _ignoredArg, ..._rest) {",
        "  const deadLocal = 1;",
        "  const _ignoredLocal = 2;",
        "  const { kept, skipped: _skipped = 1, _renamedProp: realUnused, deadField } = usedArg;",
        "  const { _onlyIgnored, second: _alsoIgnored } = usedArg;",
        "  const _multiIgnored = 1, multiDead = 2;",
        "  const shadow = (_deadNamed) => _deadNamed;",
        "  const propAccess = { _deadAlias: 1 }._deadAlias;",
        "  return usedFn(kept, _usedNamed, shadow(1), propAccess);",
        "}",
      ].join("\n"),
    ],
  ]);
  const findings = findUnusedNames(requireTs(), sources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.ok(findings.includes("unused.js:1:deadImport"), `应捕获部分未使用导入: ${findings}`);
  assert.ok(
    findings.some(item => item.startsWith("unused.js:2:") && item.includes("multiDeadA") && item.includes("./dead.js")),
    `多行未用 import 应折叠保留完整符号与路径: ${findings}`,
  );
  assert.ok(findings.includes("unused.js:6:_deadDef"), `不应豁免未使用的 _ 前缀默认导入: ${findings}`);
  assert.ok(findings.includes("unused.js:7:_deadNamed"), `被子函数形参遮蔽的未用 _ 导入仍应报错: ${findings}`);
  assert.ok(findings.includes("unused.js:7:_deadAlias"), `仅同名属性名访问的未用 _ 别名导入仍应报错: ${findings}`);
  assert.ok(findings.includes("unused.js:8:_deadNs"), `不应豁免未使用的 _ 前缀命名空间导入: ${findings}`);
  assert.ok(!findings.some(item => item.includes("_usedNamed")), `已实际引用的 _ 前缀导入不得误报: ${findings}`);
  assert.ok(findings.includes("unused.js:9:unusedArg"), `应捕获未使用参数: ${findings}`);
  assert.ok(findings.includes("unused.js:10:deadLocal"), `应捕获未使用局部变量: ${findings}`);
  assert.ok(findings.includes("unused.js:12:realUnused"), `解构 { _renamedProp: realUnused } 必须检查本地绑定名: ${findings}`);
  assert.ok(findings.includes("unused.js:12:deadField"), `应捕获未使用解构字段: ${findings}`);
  assert.ok(findings.includes("unused.js:14:multiDead"), `多变量声明混写 _ 与未用变量应仅报未用项: ${findings}`);
  assert.ok(!findings.some(item => item.includes("_ignoredArg") || item.includes("_rest")), `_ 前缀参数与剩余参数应豁免: ${findings}`);
  assert.ok(!findings.some(item => item.includes("_ignoredLocal") || item.includes("_multiIgnored")), `_ 前缀局部变量应豁免: ${findings}`);
  assert.ok(
    !findings.some(item => item.includes("_skipped") || item.includes("_onlyIgnored") || item.includes("_alsoIgnored")),
    `_ 前缀解构绑定与全 _ 解构模式应豁免: ${findings}`,
  );
});

test("moduleDetection:Force：无 import/export 脚本按独立模块检查未用顶层绑定且不跨文件误报重声明", () => {
  const sources = new Map([
    ["/virtual/script-a.js", "const sharedName = 1;\nconst deadTop = 2;\nconsole.log(sharedName);\n"],
    ["/virtual/script-b.js", "const sharedName = 3;\nconsole.log(sharedName);\n"],
  ]);
  const redeclared = findRedeclaredNames(requireTs(), sources);
  const unused = findUnusedNames(requireTs(), sources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.deepEqual(redeclared, [], "两个独立脚本的同名顶层声明不得跨文件误报重声明");
  assert.deepEqual(unused, ["script-a.js:2:deadTop"], "无 import/export 脚本的未用顶层声明也应被捕获");
});

test("第 2 轮对抗边界：参数默认值与计算方法名不误报、重导出与静态块 var 及 catch 函数/类冲突不漏报", () => {
  const unusedSources = new Map([
    [
      "/virtual/edge-unused.js",
      [
        'import { _paramDefault, _computedMethod, _computedGetter, _methodNameRef, _reexportOnly, _nsReexport, _staticBlockVar } from "./dep.js";',
        'export { _reexportOnly } from "./other.js";',
        'export * as _nsReexport from "./other.js";',
        "export function f(a = _paramDefault) { var _paramDefault = 1; return [a, _paramDefault]; }",
        "export const obj = {",
        "  [_computedMethod](_computedMethod) { return _computedMethod; },",
        "  get [_computedGetter]() { const _computedGetter = 1; return _computedGetter; },",
        "  _methodNameRef() { return _methodNameRef; },",
        "};",
        "export class Box { static { if (true) { var _staticBlockVar = 1; } console.log(_staticBlockVar); } }",
      ].join("\n"),
    ],
  ]);
  const unused = findUnusedNames(requireTs(), unusedSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.deepEqual(unused, ["edge-unused.js:1:_reexportOnly", "edge-unused.js:1:_nsReexport", "edge-unused.js:1:_staticBlockVar"]);

  const redeclSources = new Map([
    [
      "/virtual/edge-redecl.js",
      [
        "export function f() {",
        "  try {} catch (e1) { function e1() {} e1(); }",
        "  try {} catch ({ e2 }) { function e2() {} e2(); }",
        "  try {} catch (e3) { class e3 {} return e3; }",
        "  try {} catch ({ e4 }) { class e4 {} return e4; }",
        "}",
      ].join("\n"),
    ],
  ]);
  const redeclared = findRedeclaredNames(requireTs(), redeclSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.ok(redeclared.includes("edge-redecl.js:2:e1"), `应捕获 catch(e) 内同名函数声明: ${redeclared}`);
  assert.ok(redeclared.includes("edge-redecl.js:3:e2"), `应捕获 catch({e}) 内同名函数声明: ${redeclared}`);
  assert.ok(redeclared.includes("edge-redecl.js:4:e3"), `应捕获 catch(e) 内同名类声明: ${redeclared}`);
  assert.ok(redeclared.includes("edge-redecl.js:5:e4"), `应捕获 catch({e}) 内同名类声明: ${redeclared}`);
});

test("using / await using 词法作用域、重声明与副作用免报未使用，以及类/成员/accessor 装饰器解析", () => {
  const usingSources = new Map([
    [
      "/virtual/using-sample.js",
      [
        'import { acquireSync, acquireAsync, listSync, listAsync } from "./res.js";',
        "export async function run() {",
        "  {",
        "    using syncGuard = acquireSync();",
        "    await using asyncGuard = acquireAsync();",
        "    using usedGuard = acquireSync();",
        "    usedGuard.touch();",
        "  }",
        "  for (using item of listSync()) {",
        "    item.step();",
        "  }",
        "  for (await using item of listAsync()) {",
        "    item.step();",
        "  }",
        "  using badInit = missingAcquire();",
        "  return syncGuard;",
        "}",
      ].join("\n"),
    ],
  ]);
  const usingUndeclared = findUndeclaredNames(requireTs(), usingSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  const usingUnused = findUnusedNames(requireTs(), usingSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.deepEqual(usingUndeclared, ["using-sample.js:15:missingAcquire", "using-sample.js:16:syncGuard"]);
  assert.deepEqual(usingUnused, [], "using / await using 副作用绑定不得误报 unused");

  const usingRedeclSources = new Map([
    [
      "/virtual/using-redecl.js",
      [
        "export async function f(make) {",
        "  using dup = make();",
        "  const dup = 1;",
        "  await using dupAsync = make();",
        "  await using dupAsync = make();",
        "  return [dup, dupAsync];",
        "}",
      ].join("\n"),
    ],
  ]);
  const usingRedecl = findRedeclaredNames(requireTs(), usingRedeclSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.ok(usingRedecl.includes("using-redecl.js:3:dup"), `应捕获 using 与同作用域 const 重声明: ${usingRedecl}`);
  assert.ok(usingRedecl.includes("using-redecl.js:5:dupAsync"), `应捕获同作用域重复 await using 声明: ${usingRedecl}`);

  const decoratorSources = new Map([
    [
      "/virtual/decorators-sample.js",
      [
        'import { classDec, methodDec, fieldDec, accessorDec, unusedDec } from "./decs.js";',
        "@classDec",
        "@missingClassDec",
        "export class Widget {",
        "  @fieldDec",
        "  @missingFieldDec",
        "  title = 'ok';",
        "  @accessorDec",
        "  @missingAccessorDec",
        "  accessor count = 0;",
        "  @methodDec",
        "  @missingMethodDec",
        "  render() {",
        "    return this.title + this.count;",
        "  }",
        "}",
      ].join("\n"),
    ],
  ]);
  const decUndeclared = findUndeclaredNames(requireTs(), decoratorSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  const decUnused = findUnusedNames(requireTs(), decoratorSources).map(({ file, line, name }) => `${file.slice("/virtual/".length)}:${line}:${name}`);
  assert.deepEqual(decUndeclared, [
    "decorators-sample.js:3:missingClassDec",
    "decorators-sample.js:6:missingFieldDec",
    "decorators-sample.js:9:missingAccessorDec",
    "decorators-sample.js:12:missingMethodDec",
  ]);
  assert.deepEqual(decUnused, ["decorators-sample.js:1:unusedDec"], "被装饰器引用的导入应记为已使用，仅真正未用的 unusedDec 报错");
});
