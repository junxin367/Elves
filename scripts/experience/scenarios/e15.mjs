// E15：静态统计（不需要浏览器），只降不升：
// ① 没被 React Compiler 优化的函数数；② 滚动引擎里的时间窗口常量数；
// ③ 给正文 scrollTop 赋值（含 +=、-= 与 scrollTo）的位置数；
// ④ 订阅整个会话（useSessionStore() 及 useThreadLiveStore 直接返回 byThreadId[...] 整个会话）的位置数。

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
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

function countCompilerBailouts(root, gitRoot = REPO_ROOT) {
  const pkgPath = fs.existsSync(path.join(root, "node_modules", "@babel", "core"))
    ? path.join(root, "package.json")
    : fs.existsSync(path.join(gitRoot, "node_modules", "@babel", "core"))
      ? path.join(gitRoot, "package.json")
      : path.join(REPO_ROOT, "package.json");
  const req = createRequire(pkgPath);
  const babel = req("@babel/core");
  const plugin = req("babel-plugin-react-compiler");
  const files = [...collectTsFiles(path.join(root, "apps", "elves-workspace", "src")), ...collectTsFiles(path.join(root, "packages", "elves-ui", "src"))];
  const failed = new Set();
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
      failed.add(`${path.relative(root, f).replaceAll("\\", "/")}:0`);
      continue;
    }
    for (const e of events) {
      if (e.kind !== "CompileSuccess") {
        failed.add(`${path.relative(root, f).replaceAll("\\", "/")}:${e.fnLoc?.start?.line ?? 0}`);
      }
    }
  }
  return { bailouts: failed.size, fileCount: files.length };
}

function stripStringsAndComments(source) {
  return stripJsComments(source).replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
}

/**
 * 提取指定 hook 调用的参数表达式列表（排除 hookName.getState() 等成员访问）。
 */
function extractHookCallArgs(cleanedSource, hookName) {
  const out = [];
  const callRe = new RegExp(`\\b${hookName}\\s*\\(`, "g");
  for (const m of cleanedSource.matchAll(callRe)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < cleanedSource.length && depth > 0) {
      const ch = cleanedSource[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    out.push(cleanedSource.slice(start, Math.max(start, i - 1)).trim());
  }
  return out;
}

/** 判定 selector 是否恒等返回整个 state（如 s => s、(s) => (s)、s => { return s; }）。 */
function isIdentitySelector(argBody) {
  const arrow = /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*([\s\S]+)$/.exec(argBody);
  if (!arrow) return false;
  const param = arrow[1];
  const body = arrow[2].trim();
  const unwrapped = body.replace(/^\(\s*([\s\S]+?)\s*\)$/, "$1").trim();
  if (unwrapped === param) return true;
  const block = /^\{\s*return\s+([\s\S]+?);?\s*\}$/.exec(body);
  if (
    block &&
    block[1]
      .trim()
      .replace(/^\(\s*([\s\S]+?)\s*\)$/, "$1")
      .trim() === param
  )
    return true;
  return false;
}

/** 统计 useSessionStore() 无参或恒等返回整个 store（s => s）的订阅点。 */
export function countWholeSessionStoreSubscribes(cleanedSource) {
  let count = 0;
  for (const argBody of extractHookCallArgs(cleanedSource, "useSessionStore")) {
    if (argBody === "" || isIdentitySelector(argBody)) count += 1;
  }
  return count;
}

/**
 * 统计 useThreadLiveStore(...) 中订阅整个 store 或整个会话对象的订阅点：
 * - 无参 useThreadLiveStore()
 * - 恒等返回整个 store（s => s）或整个 byThreadId 字典（s => s.byThreadId）
 * - 直接返回 byThreadId[...] 整个会话切片（排除只取子字段如 byThreadId[id]?.thread 与 .getState() 非订阅访问）
 */
export function countWholeThreadLiveSubscribes(cleanedSource) {
  let count = 0;
  for (const argBody of extractHookCallArgs(cleanedSource, "useThreadLiveStore")) {
    if (argBody === "" || isIdentitySelector(argBody)) {
      count += 1;
      continue;
    }
    const wholeMapMatch = /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\(?\s*([A-Za-z_$][\w$]*)\.byThreadId\s*\)?$/.exec(argBody);
    if (wholeMapMatch && wholeMapMatch[1] === wholeMapMatch[2]) {
      count += 1;
      continue;
    }
    const sliceRe = /\bbyThreadId\s*\[/g;
    let wholeMatch = false;
    for (const sm of argBody.matchAll(sliceRe)) {
      let bDepth = 1;
      let j = sm.index + sm[0].length;
      while (j < argBody.length && bDepth > 0) {
        const ch = argBody[j];
        if (ch === "[") bDepth += 1;
        else if (ch === "]") bDepth -= 1;
        j += 1;
      }
      let k = j;
      while (k < argBody.length && /[\s)]/.test(argBody[k])) k += 1;
      const tail = argBody.slice(k);
      if (!tail.startsWith(".") && !tail.startsWith("?.") && !tail.startsWith("[")) {
        wholeMatch = true;
        break;
      }
    }
    if (wholeMatch) count += 1;
  }
  return count;
}

export function runE15({ root = REPO_ROOT, gitRoot = REPO_ROOT, limits }) {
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
    const { bailouts, fileCount } = countCompilerBailouts(root, gitRoot);
    const lim = limits["E15.compilerBailouts"];
    results.push(
      makeCheckResult({
        id: "E15",
        target: "compiler-bailouts",
        device: "静态",
        passed: bailouts <= lim,
        unmeasuredReasons: fileCount === 0 ? ["扫描目录中未找到 TS/TSX 文件"] : [],
        preconditions: { scannedDirs: compilerDirs, fileCount },
        value: bailouts,
        limit: lim,
        summary: `未优化函数 ${bailouts}（上限 ${lim}）`,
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
        /(?:ConversationPane|MainTranscript|MessageList)/.test(path.basename(f)),
      ),
    ];
    let transcriptScrollWrites = 0;
    for (const f of transcriptScrollFiles) {
      const cleaned = stripStringsAndComments(fs.readFileSync(f, "utf8"));
      const writes = cleaned.match(/\.scrollTop\s*(?:[+\-*/%&|^]?=(?!=))|\.scrollTo\s*\(/g);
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
    for (const f of workspaceFiles) {
      const cleaned = stripStringsAndComments(fs.readFileSync(f, "utf8"));
      sessionStoreSubs += countWholeSessionStoreSubscribes(cleaned);
      threadLiveWholeSubs += countWholeThreadLiveSubscribes(cleaned);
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
