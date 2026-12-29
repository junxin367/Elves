// E15：静态统计（不需要浏览器），只降不升：
// ① 没被 React Compiler 优化的函数数；② 滚动引擎里的时间窗口常量数；
// ③ 给正文 scrollTop 赋值（含 +=、-= 与 scrollTo）的位置数；
// ④ 订阅整个会话（useSessionStore() 及 useThreadLiveStore 直接返回 byThreadId[...] 整个会话）的位置数。

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { stripJsComments } from "../../harness-test-hygiene.mjs";
import { makeCheckResult } from "../probe.mjs";
import { REPO_ROOT } from "../replay.mjs";

function collectTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

function findMissingDirs(root, relDirs) {
  return relDirs.filter(rel => !fs.existsSync(path.join(root, rel)));
}

function resolveBabelPkgPath(root = REPO_ROOT, gitRoot = REPO_ROOT) {
  return fs.existsSync(path.join(root, "node_modules", "@babel", "core"))
    ? path.join(root, "package.json")
    : fs.existsSync(path.join(gitRoot, "node_modules", "@babel", "core"))
      ? path.join(gitRoot, "package.json")
      : path.join(REPO_ROOT, "package.json");
}

function resolveBabelRequire(root = REPO_ROOT, gitRoot = REPO_ROOT) {
  return createRequire(resolveBabelPkgPath(root, gitRoot));
}

let cachedBabel = null;
function getBabel(root = REPO_ROOT, gitRoot = REPO_ROOT) {
  if (!cachedBabel) {
    cachedBabel = resolveBabelRequire(root, gitRoot)("@babel/core");
  }
  return cachedBabel;
}

function scanCompilerBailoutsChunk(files, root, babel, plugin) {
  const failed = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    if (!/from "react"|\.tsx$/.test(src) && !f.endsWith(".tsx")) continue;
    const events = [];
    try {
      babel.transformSync(src, {
        filename: f,
        babelrc: false,
        configFile: false,
        code: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            plugin.default ?? plugin,
            {
              target: "19",
              panicThreshold: "none",
              logger: {
                logEvent(_n, e) {
                  events.push(e);
                },
              },
            },
          ],
        ],
      });
    } catch {
      failed.push(`${path.relative(root, f).replaceAll("\\", "/")}:0`);
      continue;
    }
    for (const e of events) {
      if (e.kind !== "CompileSuccess") {
        failed.push(`${path.relative(root, f).replaceAll("\\", "/")}:${e.fnLoc?.start?.line ?? 0}`);
      }
    }
  }
  return failed;
}

if (!isMainThread && workerData?.kind === "e15-compiler-worker") {
  const req = createRequire(workerData.pkgPath);
  const babel = req("@babel/core");
  const plugin = req("babel-plugin-react-compiler");
  parentPort.postMessage(scanCompilerBailoutsChunk(workerData.files, workerData.root, babel, plugin));
}

// 阶段 2（2-5 / A2-1）要求：以下 5 个核心渲染文件 React Compiler 未优化函数数必须清零且永不回退。
const STAGE2_ZERO_BAILOUT_FILES = [
  "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx",
  "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx",
  "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx",
  "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx",
  "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx",
];

async function countCompilerBailouts(root, gitRoot = REPO_ROOT) {
  const pkgPath = resolveBabelPkgPath(root, gitRoot);
  const files = [...collectTsFiles(path.join(root, "apps", "elves-workspace", "src")), ...collectTsFiles(path.join(root, "packages", "elves-ui", "src"))];
  const relSet = new Set(files.map(f => path.relative(root, f).replaceAll("\\", "/")));
  const missingCoreFiles = STAGE2_ZERO_BAILOUT_FILES.filter(rel => !relSet.has(rel));
  const workerCount = Math.min(8, Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length), files.length);
  let rawFailed;
  if (workerCount <= 1) {
    const req = createRequire(pkgPath);
    rawFailed = scanCompilerBailoutsChunk(files, root, req("@babel/core"), req("babel-plugin-react-compiler"));
  } else {
    const chunks = Array.from({ length: workerCount }, () => []);
    files.forEach((f, idx) => chunks[idx % workerCount].push(f));
    const parts = await Promise.all(
      chunks.map(
        chunk =>
          new Promise((resolve, reject) => {
            const w = new Worker(new URL(import.meta.url), {
              execArgv: [],
              workerData: { kind: "e15-compiler-worker", files: chunk, root, pkgPath },
            });
            let settled = false;
            w.once("message", msg => {
              settled = true;
              resolve(msg);
            });
            w.once("error", err => {
              if (!settled) {
                settled = true;
                reject(err);
              }
            });
            w.once("exit", code => {
              if (!settled) {
                settled = true;
                if (code === 0) resolve([]);
                else reject(new Error(`E15 compiler worker 退出异常（code=${code}）`));
              }
            });
          }),
      ),
    );
    rawFailed = parts.flat();
  }
  const failed = new Set(rawFailed);
  const coreBailoutList = [...failed].filter(loc => STAGE2_ZERO_BAILOUT_FILES.some(f => loc.startsWith(`${f}:`))).sort();
  return { bailouts: failed.size, fileCount: files.length, coreBailoutList, missingCoreFiles };
}

function stripStringsAndComments(source) {
  return stripJsComments(source).replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function walkAst(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor);
    return;
  }
  if (typeof node.type === "string") visitor(node);
  for (const [k, v] of Object.entries(node)) {
    if (k === "loc" || k === "start" || k === "end" || k === "tokens" || k === "comments") continue;
    if (v && typeof v === "object") walkAst(v, visitor);
  }
}

function parseTsxAst(source, { root = REPO_ROOT, gitRoot = REPO_ROOT, filename = "check.tsx" } = {}) {
  const babel = getBabel(root, gitRoot);
  const isJsx = /\.[jt]sx$/i.test(filename);
  return babel.parseSync(source, {
    filename,
    babelrc: false,
    configFile: false,
    sourceType: "unambiguous",
    parserOpts: { plugins: isJsx ? ["typescript", "jsx"] : ["typescript"] },
  });
}

function extractReturnExprsAndAliases(fnNode) {
  const aliases = new Map();
  const returns = [];
  if (fnNode.body.type !== "BlockStatement") {
    returns.push(fnNode.body);
    return { returns, aliases };
  }
  // 仅遍历当前函数块体内的语句（不跨入嵌套子函数，避免误收子函数的 return）
  const visitBlock = node => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visitBlock(item);
      return;
    }
    if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration") {
      return;
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      aliases.set(node.id.name, node.init);
    } else if (node.type === "ReturnStatement" && node.argument) {
      returns.push(node.argument);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      if (v && typeof v === "object") visitBlock(v);
    }
  };
  visitBlock(fnNode.body.body);
  return { returns, aliases };
}

function exprMatchesTarget(node, matcher, aliases, seen = new Set()) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (matcher(cur)) return true;
  if (cur.type === "Identifier" && aliases.has(cur.name) && !seen.has(cur.name)) {
    const nextSeen = new Set(seen);
    nextSeen.add(cur.name);
    return exprMatchesTarget(aliases.get(cur.name), matcher, aliases, nextSeen);
  }
  if (cur.type === "ConditionalExpression") {
    return exprMatchesTarget(cur.consequent, matcher, aliases, seen) || exprMatchesTarget(cur.alternate, matcher, aliases, seen);
  }
  if (cur.type === "LogicalExpression") {
    if (cur.operator === "&&") return exprMatchesTarget(cur.right, matcher, aliases, seen);
    if (cur.operator === "??" || cur.operator === "||") {
      return exprMatchesTarget(cur.left, matcher, aliases, seen) || exprMatchesTarget(cur.right, matcher, aliases, seen);
    }
  }
  // G5 用户要求：返回对象或数组字面量时逐个字段/元素检查，防止包成对象或元组绕过整会话订阅统计。
  if (cur.type === "ObjectExpression") {
    for (const prop of cur.properties || []) {
      if (prop.type === "ObjectProperty" && exprMatchesTarget(prop.value, matcher, aliases, seen)) {
        return true;
      }
      if (prop.type === "SpreadElement" && exprMatchesTarget(prop.argument, matcher, aliases, seen)) {
        return true;
      }
    }
    return false;
  }
  if (cur.type === "ArrayExpression") {
    for (const el of cur.elements || []) {
      if (!el) continue;
      if (el.type === "SpreadElement") {
        if (exprMatchesTarget(el.argument, matcher, aliases, seen)) return true;
      } else if (exprMatchesTarget(el, matcher, aliases, seen)) {
        return true;
      }
    }
    return false;
  }
  return false;
}

// G5 用户要求：选择函数外面包了一层或多层调用（如 useShallow(s => s.byThreadId[id])）时，解包取里面的选择函数。
function unwrapSelectorFn(argNode) {
  const cur = unwrapExpr(argNode);
  if (!cur) return null;
  if (cur.type === "ArrowFunctionExpression" || cur.type === "FunctionExpression") return cur;
  if (cur.type === "CallExpression") {
    for (const innerArg of cur.arguments || []) {
      const found = unwrapSelectorFn(innerArg);
      if (found) return found;
    }
  }
  return null;
}

function isParamId(node, paramName) {
  const cur = unwrapExpr(node);
  return Boolean(cur && cur.type === "Identifier" && cur.name === paramName);
}

function isByThreadIdMapExpr(node, paramName, byThreadIdBindings = null) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (cur.type === "Identifier" && byThreadIdBindings?.has(cur.name)) return true;
  if (!paramName || (cur.type !== "MemberExpression" && cur.type !== "OptionalMemberExpression")) return false;
  if (!isParamId(cur.object, paramName)) return false;
  if (!cur.computed && cur.property?.type === "Identifier" && cur.property.name === "byThreadId") return true;
  if (cur.computed && cur.property?.type === "StringLiteral" && cur.property.value === "byThreadId") return true;
  return false;
}

function isWholeThreadSliceExpr(node, paramName, byThreadIdBindings = null) {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (paramName && isParamId(cur, paramName)) return true;
  if (isByThreadIdMapExpr(cur, paramName, byThreadIdBindings)) return true;
  if (
    (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression") &&
    cur.computed &&
    isByThreadIdMapExpr(cur.object, paramName, byThreadIdBindings)
  ) {
    return true;
  }
  return false;
}

function extractByThreadIdBindings(paramNode) {
  const bindings = new Set();
  if (!paramNode || paramNode.type !== "ObjectPattern") return bindings;
  for (const prop of paramNode.properties || []) {
    if (prop.type !== "ObjectProperty") continue;
    const keyName = !prop.computed && prop.key?.type === "Identifier" ? prop.key.name : prop.key?.type === "StringLiteral" ? prop.key.value : null;
    if (keyName !== "byThreadId") continue;
    const target = prop.value?.type === "AssignmentPattern" ? prop.value.left : prop.value;
    if (target?.type === "Identifier") bindings.add(target.name);
  }
  return bindings;
}

function countHookWholeSubscribes(source, hookName, matcherFactory, opts) {
  if (!source || !source.includes(hookName)) return 0;
  const ast = parseTsxAst(source, opts);
  let count = 0;
  walkAst(ast, node => {
    if (node.type !== "CallExpression") return;
    if (node.callee?.type !== "Identifier" || node.callee.name !== hookName) return;
    if (node.arguments.length === 0) {
      count += 1;
      return;
    }
    const selector = unwrapSelectorFn(node.arguments[0]);
    if (!selector) return;
    const firstParam = selector.params?.[0];
    if (!firstParam) return;
    const paramName = firstParam.type === "Identifier" ? firstParam.name : null;
    const byThreadIdBindings = extractByThreadIdBindings(firstParam);
    if (!paramName && byThreadIdBindings.size === 0) return;
    const { returns, aliases } = extractReturnExprsAndAliases(selector);
    const matcher = matcherFactory(paramName, byThreadIdBindings);
    if (returns.some(ret => exprMatchesTarget(ret, matcher, aliases))) {
      count += 1;
    }
  });
  return count;
}

/**
 * T8 ② 用户要求：用 AST 统计 useSessionStore 无参或恒等返回整个 store 的订阅点，
 * 准确覆盖跨行、尾随逗号、泛型（useSessionStore<T>(...)）及块体返回。
 */
export function countWholeSessionStoreSubscribes(source, opts) {
  return countHookWholeSubscribes(source, "useSessionStore", paramName => node => Boolean(paramName) && isParamId(node, paramName), opts);
}

/**
 * T8 ② 用户要求：用 AST 统计 useThreadLiveStore 中订阅整个 store、整个 byThreadId 字典
 * 或直接返回 byThreadId[...] 整个会话切片的订阅点（含对象解构写法）；排除 Boolean(s.byThreadId[id])、
 * 子字段访问（s.byThreadId[id]?.thread）及 .getState() 非订阅访问。
 */
export function countWholeThreadLiveSubscribes(source, opts) {
  return countHookWholeSubscribes(
    source,
    "useThreadLiveStore",
    (paramName, byThreadIdBindings) => node => isWholeThreadSliceExpr(node, paramName, byThreadIdBindings),
    opts,
  );
}

export async function runE15({ root: rawRoot, rootDir, gitRoot: rawGitRoot, origRootDir, limits }) {
  const root = path.resolve(rawRoot ?? rootDir ?? REPO_ROOT);
  const gitRoot = path.resolve(rawGitRoot ?? origRootDir ?? REPO_ROOT);
  const results = [];

  // ① 未被 React Compiler 优化的函数数
  const compilerDirs = ["apps/elves-workspace/src", "packages/elves-ui/src"];
  const missingCompiler = findMissingDirs(root, compilerDirs);
  if (missingCompiler.length > 0) {
    results.push(
      makeCheckResult({
        id: "E15",
        target: "compiler-bailouts",
        device: "静态",
        unmeasuredReasons: [`扫描目录不存在：${missingCompiler.join("、")}`],
        limit: limits["E15.compilerBailouts"],
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  } else {
    const { bailouts, fileCount, coreBailoutList, missingCoreFiles } = await countCompilerBailouts(root, gitRoot);
    const lim = limits["E15.compilerBailouts"];
    const limCore = limits["E15.coreFileBailouts"];
    const unmeasuredReasons = [];
    if (fileCount === 0) unmeasuredReasons.push("扫描目录中未找到 TS/TSX 文件");
    if (missingCoreFiles.length > 0) unmeasuredReasons.push(`缺少核心编译优化受控文件：${missingCoreFiles.join("、")}`);
    if (typeof limCore !== "number" || !Number.isFinite(limCore)) unmeasuredReasons.push("缺少有效的上限配置 E15.coreFileBailouts");
    results.push(
      makeCheckResult({
        id: "E15",
        target: "compiler-bailouts",
        device: "静态",
        passed: bailouts <= lim && typeof limCore === "number" && coreBailoutList.length <= limCore,
        unmeasuredReasons,
        preconditions: { scannedDirs: compilerDirs, fileCount, checkedCoreFiles: STAGE2_ZERO_BAILOUT_FILES.length },
        value: { total: bailouts, coreFiles: coreBailoutList.length },
        limit: { total: lim, coreFiles: limCore },
        details: coreBailoutList,
        summary: `未优化函数 ${bailouts}（上限 ${lim}），5 个核心文件未优化 ${coreBailoutList.length}（上限 ${limCore ?? "未定"}）`,
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  }

  // ② 滚动引擎时间窗口常量数
  const virtualRel = "apps/elves-workspace/src/engines/virtual";
  const missingVirtual = findMissingDirs(root, [virtualRel]);
  const virtualFiles = missingVirtual.length === 0 ? collectTsFiles(path.join(root, virtualRel)) : [];
  if (missingVirtual.length > 0) {
    results.push(
      makeCheckResult({
        id: "E15",
        target: "scroll-time-windows",
        device: "静态",
        unmeasuredReasons: [`扫描目录不存在：${missingVirtual.join("、")}`],
        limit: limits["E15.scrollTimeWindows"],
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  } else {
    let scrollTimeWindows = 0;
    for (const f of virtualFiles) {
      const cleaned = stripStringsAndComments(fs.readFileSync(f, "utf8"));
      const matches = cleaned.match(/^\s*(?:export\s+)?const\s+[A-Z0-9_]+_MS\b/gm);
      scrollTimeWindows += matches ? matches.length : 0;
    }
    const lim = limits["E15.scrollTimeWindows"];
    results.push(
      makeCheckResult({
        id: "E15",
        target: "scroll-time-windows",
        device: "静态",
        passed: scrollTimeWindows <= lim,
        unmeasuredReasons: virtualFiles.length === 0 ? [`${virtualRel} 下未找到 TS/TSX 文件`] : [],
        preconditions: { scannedDirs: [virtualRel], fileCount: virtualFiles.length },
        value: scrollTimeWindows,
        limit: lim,
        summary: `滚动时间窗口常量 ${scrollTimeWindows}（上限 ${lim}）`,
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  }

  // ③ 给正文 scrollTop 赋值的位置数（含 =、+=、-= 等复合赋值及 .scrollTo(）
  const scrollDirs = ["apps/elves-workspace/src/engines/virtual", "apps/elves-workspace/src/engines/panel", "apps/elves-workspace/src/workspace/conversation"];
  const missingScroll = findMissingDirs(root, scrollDirs);
  if (missingScroll.length > 0) {
    results.push(
      makeCheckResult({
        id: "E15",
        target: "transcript-scroll-writes",
        device: "静态",
        unmeasuredReasons: [`扫描目录不存在：${missingScroll.join("、")}`],
        limit: limits["E15.transcriptScrollWrites"],
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  } else {
    const transcriptScrollFiles = [
      ...virtualFiles,
      ...collectTsFiles(path.join(root, "apps", "elves-workspace", "src", "engines", "panel")),
      ...collectTsFiles(path.join(root, "apps", "elves-workspace", "src", "workspace", "conversation")).filter(f =>
        /(?:ConversationPane|MainTranscript|MessageList|StaticUserQuotesBar|taskPlanScroll)/.test(path.basename(f)),
      ),
    ];
    let transcriptScrollWrites = 0;
    for (const f of transcriptScrollFiles) {
      const cleaned = stripStringsAndComments(fs.readFileSync(f, "utf8"));
      const writes = cleaned.match(/\.scrollTop\s*(?:[+\-*/%&|^]?=(?!=))|\.scrollTo\s*\(|\.scrollIntoView\s*\(/g);
      transcriptScrollWrites += writes ? writes.length : 0;
    }
    const lim = limits["E15.transcriptScrollWrites"];
    results.push(
      makeCheckResult({
        id: "E15",
        target: "transcript-scroll-writes",
        device: "静态",
        passed: transcriptScrollWrites <= lim,
        unmeasuredReasons: transcriptScrollFiles.length === 0 ? ["未找到正文滚动相关 TS/TSX 文件"] : [],
        preconditions: { scannedDirs: scrollDirs, fileCount: transcriptScrollFiles.length },
        value: transcriptScrollWrites,
        limit: lim,
        summary: `正文 scrollTop 写入点 ${transcriptScrollWrites}（上限 ${lim}）`,
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  }

  // ④ 订阅整个会话的位置数（useSessionStore() + useThreadLiveStore 直接返回 byThreadId[...]）
  const workspaceRel = "apps/elves-workspace/src";
  const missingWorkspace = findMissingDirs(root, [workspaceRel]);
  if (missingWorkspace.length > 0) {
    results.push(
      makeCheckResult({
        id: "E15",
        target: "whole-session-subscribes",
        device: "静态",
        unmeasuredReasons: [`扫描目录不存在：${missingWorkspace.join("、")}`],
        limit: limits["E15.wholeSessionSubscribes"],
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  } else {
    const workspaceFiles = collectTsFiles(path.join(root, workspaceRel));
    let sessionStoreSubs = 0;
    let threadLiveWholeSubs = 0;
    const parseOpts = { root, gitRoot };
    for (const f of workspaceFiles) {
      const raw = fs.readFileSync(f, "utf8");
      const fileOpts = { ...parseOpts, filename: f };
      sessionStoreSubs += countWholeSessionStoreSubscribes(raw, fileOpts);
      threadLiveWholeSubs += countWholeThreadLiveSubscribes(raw, fileOpts);
    }
    const wholeSessionSubscribes = sessionStoreSubs + threadLiveWholeSubs;
    const lim = limits["E15.wholeSessionSubscribes"];
    results.push(
      makeCheckResult({
        id: "E15",
        target: "whole-session-subscribes",
        device: "静态",
        passed: wholeSessionSubscribes <= lim,
        unmeasuredReasons: workspaceFiles.length === 0 ? [`${workspaceRel} 下未找到 TS/TSX 文件`] : [],
        preconditions: { scannedDirs: [workspaceRel], fileCount: workspaceFiles.length, sessionStoreSubs, threadLiveWholeSubs },
        value: wholeSessionSubscribes,
        limit: lim,
        summary: `整会话订阅点 ${wholeSessionSubscribes}（useSessionStore:${sessionStoreSubs} + useThreadLiveStore:${threadLiveWholeSubs}，上限 ${lim}）`,
        rerunCmd: "npm run experience:check -- --only E15",
      }),
    );
  }

  return results;
}
