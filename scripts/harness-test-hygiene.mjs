// Harness 前端测试卫生与防回归静态门禁（ARCH-006 棘轮基线 + ARCH-007 分层样式防回归 + Node 22 myersDiff OOM 防线）：
// 1. 严禁新增 scripts/harness-source.mjs 导入或 vm.runInContext / vm.createContext 调用，既有文件不得突破历史上限；
// 2. 严禁新增直接读取 assets/harness/style.css 或 assets/harness/styles/*.css 源码做文本/正则断言
//    （真实浏览器夹具中的 <link rel="stylesheet" href="/style.css"> 与 .style.cssText 不受限制），
//    既有文件不得突破历史上限。后续分批迁移清零时逐步调低并删除对应基线条目；
// 3. 全仓 scripts/**/*.{mjs,js}（仅豁免 scripts/harness-test-safety.mjs 自身）凡经由任意静态/动态/CJS/builtin 方式导入 node:assert，
//    均必须顶层静态导入解析至 scripts/harness-test-safety.mjs 或 scripts/harness-esm-loader.mjs 的合法路径，
//    从全 AST 静态门禁端杜绝 Node 22 AssertionError/myersDiff 在循环模拟 DOM 或超长文本上触发 O(N²) 堆外 OOM；
// 4. 全仓 scripts/**/*.{mjs,js}（仅豁免统一启动原语与门禁测试）禁止绕过 scripts/harness-browser-launcher.mjs
//    直接声明浏览器可执行路径或 --user-data-dir / --headless=new / --remote-debugging-port 参数（TEST-001 防 Windows 账户锁定守卫）。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { loadTypeScript } from "./harness-undeclared-names.mjs";

const DEFAULT_TS_PACKAGE_JSON = resolve(import.meta.dirname, "..", "apps/elves-management/package.json");
const tsModuleCache = new Map();

// 复用 scripts/check-harness-assets.mjs 的 TypeScript 解析路径与兜底策略：
// 1. 优先读取显式传入的 tsPackageJson 或环境变量 HARNESS_TS_PACKAGE_JSON（显式指定时不做静默回退，便于缺失依赖门禁稳定报错）；
// 2. 默认解析仓库内 apps/elves-management/package.json，失败时兜底尝试当前脚本依赖树；
// 3. 环境中缺少 typescript 时明确抛错，严禁静默放行直接 CSS 读取检查。
function requireTypeScript(explicitPackageJson = "") {
  const configured = explicitPackageJson || process.env.HARNESS_TS_PACKAGE_JSON || "";
  const cacheKey = configured || DEFAULT_TS_PACKAGE_JSON;
  if (tsModuleCache.has(cacheKey)) return tsModuleCache.get(cacheKey);

  let ts = loadTypeScript(cacheKey);
  if (!ts && !configured) {
    ts = loadTypeScript(import.meta.url);
  }
  if (!ts) {
    throw new Error(
      `未找到 TypeScript（解析路径：${cacheKey}），无法执行前端测试卫生 CSS 直接读取 AST 检查（请先在 apps/elves-management 执行 npm ci）。`,
    );
  }
  tsModuleCache.set(cacheKey, ts);
  return ts;
}

// 基础设施与门禁脚本白名单（相对于仓库根目录的 POSIX 路径）
export const HYGIENE_INFRA_WHITELIST = new Set([
  "scripts/harness-browser-launcher.mjs",
  "scripts/harness-css-helper.mjs",
  "scripts/harness-esm-loader.mjs",
  "scripts/harness-test-hygiene.mjs",
  "scripts/harness-test-infra.test.mjs",
  "scripts/harness-test-safety.mjs",
  "scripts/check-harness-assets.mjs",
  "scripts/check-harness-core-types.mjs",
  "scripts/harness-resources.mjs",
  "scripts/harness-undeclared-names.mjs",
]);

// 既有 harness-source.mjs 导入与 vm.runInContext / vm.createContext 调用上限基线：
// 全仓 32 个独立测试与 20 个 harness-ui-state/*.case.mjs 均已 100% 迁至原生 ESM，
// 且 harness-source.mjs 与共享 VM 夹具已永久删除；
// 永久锁死为空对象，严禁任何测试脚本回潮引入 harness-source.mjs 或 vm.runInContext / vm.createContext。
export const LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS = Object.freeze({});

// 既有直接读取 style.css / styles/*.css 源码做文本/正则断言的上限基线：
// 全仓 26 个文件（96 处直接读取）已在 ARCH-006 P0-A + ARCH-007 彻底清零；
// 永久锁死为空对象，严禁任何测试脚本重新直接读取 assets/harness/style.css 或 styles/*.css 做文本/正则断言。
export const LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS = Object.freeze({});

// 真实无头浏览器代理管理器夹具伺服精准白名单（0 条文本/正则断言）：
// 仅放行真实 Chromium 夹具直接读取 styles/shared-ui.css 作为 HTTP `/manager-shared.css` 响应体
// （与 apps/elves-management/vite.config.ts 的直连伺服等价）；禁止借此放行 style.css 或其他 styles/*.css，也不得超额新增。
export const BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS = Object.freeze({
  "scripts/conversation-pane-dom.test.mjs": 2,
});

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "instanceof",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "export",
  "default",
]);
// 双字符 ++ / -- 刻意不纳入此集合，避免 count++ / 2 被误判为正则字面量起点；
// "control)" 代表 if/while/for/with 条件括号闭合，其后紧跟 `/` 属于新语句正则字面量。
const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "<",
  ">",
  "\n",
  "...",
  "control)",
]);

// 前瞻检查从 slashIdx 开始在本行是否存在合法正则字面量闭合 `/`（排除跨行除法撞上行尾 // 或 /* 注释）
function hasValidRegexEndOnLine(src, slashIdx) {
  const n = src.length;
  let j = slashIdx + 1;
  let inClass = false;
  while (j < n) {
    const c = src[j];
    if (c === "\n" || c === "\r") return false;
    if (c === "\\" && j + 1 < n) {
      if (src[j + 1] === "\n" || src[j + 1] === "\r") return false;
      j += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      if (src[j + 1] === "/" || src[j + 1] === "*") return false;
      return true;
    }
    j++;
  }
  return false;
}

// 精确剥离 JS 单行/块级注释，保留字符串、模板字符串（含 ${...} 嵌套）与正则字面量，
// 防止注释文字误报，也防止正则字面量内的 /* 或引号破坏状态机。
export function stripJsComments(source) {
  const src = String(source || "");
  const n = src.length;
  const parts = [];
  let segStart = 0;
  let i = 0;
  let lastToken = "\n";
  let seenNewline = false;
  const parenStack = [];
  const templateBraceStack = [];

  function skipString(quote) {
    i++;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      i++;
      if (c === quote) break;
    }
    lastToken = "string";
    seenNewline = false;
  }

  function skipTemplateSegment() {
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === "`") {
        i++;
        lastToken = "string";
        seenNewline = false;
        return;
      }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(1);
        lastToken = "{";
        seenNewline = false;
        return;
      }
      i++;
    }
  }

  function skipRegex() {
    i++;
    let inClass = false;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        i++;
        while (i < n && /[a-z]/i.test(src[i])) i++;
        break;
      } else if (c === "\n") {
        i++;
        break;
      }
      i++;
    }
    lastToken = "regex";
    seenNewline = false;
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '"' || ch === "'") {
      skipString(ch);
      continue;
    }
    if (ch === "`") {
      i++;
      skipTemplateSegment();
      continue;
    }
    if (ch === "/" && next === "/") {
      if (i > segStart) parts.push(src.slice(segStart, i));
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      segStart = i;
      continue;
    }
    if (ch === "/" && next === "*") {
      if (i > segStart) parts.push(src.slice(segStart, i));
      const commentStart = i + 2;
      i = commentStart;
      let newlines = "";
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") newlines += "\n";
        i++;
      }
      i = Math.min(n, i + 2);
      if (newlines) seenNewline = true;
      parts.push(newlines || " ");
      segStart = i;
      continue;
    }
    if (ch === "/") {
      const isRegex =
        REGEX_PREV_PUNCT.has(lastToken) ||
        REGEX_PREV_KEYWORDS.has(lastToken) ||
        (seenNewline && lastToken !== "." && hasValidRegexEndOnLine(src, i)) ||
        (lastToken === "}" && hasValidRegexEndOnLine(src, i));
      if (isRegex) {
        skipRegex();
        continue;
      }
    }
    if (ch === "(") {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastToken));
      i++;
      lastToken = "(";
      seenNewline = false;
      continue;
    }
    if (ch === ")") {
      const isControlParen = parenStack.length ? parenStack.pop() : false;
      i++;
      lastToken = isControlParen ? "control)" : ")";
      seenNewline = false;
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length) templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      lastToken = "{";
      seenNewline = false;
      continue;
    }
    if (ch === "}") {
      if (templateBraceStack.length) {
        templateBraceStack[templateBraceStack.length - 1]--;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i++;
          skipTemplateSegment();
          continue;
        }
      }
      i++;
      lastToken = "}";
      seenNewline = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      // 成员访问 `.`（含 `?.`）之后的属性名（如 obj.return / 2）归为普通成员，不命中关键字正则前驱
      lastToken = lastToken === "." ? "member" : word;
      seenNewline = false;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z._]/.test(src[j])) j++;
      lastToken = "number";
      seenNewline = false;
      i = j;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      seenNewline = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      lastToken = ch + next;
      seenNewline = false;
      i += 2;
      continue;
    }
    if (ch === "." && next === "." && src[i + 2] === ".") {
      lastToken = "...";
      seenNewline = false;
      i += 3;
      continue;
    }
    lastToken = ch;
    seenNewline = false;
    i++;
  }

  if (segStart < n) parts.push(src.slice(segStart));
  return parts.join("");
}

// 匹配静态/动态导入 harness-source.mjs（避免误报 UI 补全样本中的普通文件名字符串）
const HARNESS_SOURCE_IMPORT_RE = /(?:\b(?:from|import)\s*|\b(?:import|require)\s*\(\s*)["'`][^"'`]*harness-source\.mjs["'`]/g;
// 匹配 vm.runInContext / vm.createContext（含别名如 rawVm.runInContext 与解构调用）
const VM_CONTEXT_CALL_RE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:runInContext|createContext)\s*\(/g;
const VM_DEBT_HINT_RE = /harness-source\.mjs|runInContext|createContext/;
// 直接读取或构造 assets/harness/style.css 与 styles/*.css 磁盘路径的目标路径正则（含多参数 join/resolve 拼接结果）
const DIRECT_STYLE_CSS_TARGET_RE = /(?:^|\/)(?:style\.css|styles\/(?:[^"'`\s/]+\/)*[^"'`\s/]+\.css)$/;
const SHARED_UI_CSS_TARGET_RE = /(?:^|\/)styles\/shared-ui\.css$/;

const FILE_READ_CALL_NAMES = new Set(["readFile", "readFileSync"]);
const PATH_JOIN_CALL_NAMES = new Set(["join", "resolve"]);
const SAFE_ASSERT_GUARD_SELF_PATH = "scripts/harness-test-safety.mjs";
const SAFE_ASSERT_GUARD_TARGETS = new Set(["scripts/harness-test-safety.mjs", "scripts/harness-esm-loader.mjs"]);
// TEST-001 浏览器启动收口守卫：仅允许统一启动原语自身与门禁/基建自测文件包含原始浏览器路径或启动参数字面量。
export const BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS = new Set([
  "scripts/harness-browser-launcher.mjs",
  "scripts/harness-test-hygiene.mjs",
  "scripts/harness-test-infra.test.mjs",
]);
const DIRECT_BROWSER_LAUNCH_RE =
  /(?:(?:^|[\\/])(?:chrome|msedge|chrome-headless-shell|headless_shell)\.exe(?=$|[\s"'`])|Google\\Chrome\\Application|Microsoft\\Edge\\Application|\/usr\/bin\/(?:chromium|chromium-browser|google-chrome)\b|--user-data-dir(?:=|$)|--headless=(?:new|old)\b|--remote-debugging-port(?:=|$))/i;
const NODE_ASSERT_SPECIFIERS = new Set(["node:assert", "node:assert/strict", "assert", "assert/strict"]);
// 路径模块接收者白名单规则：仅放行 path / posix / win32 / *Path（大小写不敏感，如 nodePath / filePath），
// 明确排除 Promise / deferred / deferredLists[1] / arr / filePaths 等非路径对象，消除 .resolve/.join 误报。
const PATH_RECEIVER_RE = /(?:^posix$|^win32$|path$)/i;

function isNodeAssertSpecifier(rawSpec) {
  if (typeof rawSpec !== "string") return false;
  const clean = rawSpec.trim().split(/[?#]/)[0];
  return NODE_ASSERT_SPECIFIERS.has(clean);
}

// 结合当前文件仓库相对路径严格校验安全守卫静态导入目标，先剥离 ?query / #hash 再经 posix.normalize 精确匹配，
// 放行合法带查询串路径，拒绝 ./fake/harness-test-safety.mjs 等伪路径或层级错误路径。
function resolveSafeAssertGuardTarget(currentRelPath, rawSpec) {
  if (typeof rawSpec !== "string") return null;
  const cleanSpec = rawSpec.trim().split(/[?#]/)[0];
  if (!cleanSpec.startsWith("./") && !cleanSpec.startsWith("../")) return null;
  const normalizedCurrent = normalizeRelPath(currentRelPath);
  const currentDir = posix.dirname(normalizedCurrent);
  const resolvedTarget = posix.normalize(posix.join(currentDir, cleanSpec));
  return SAFE_ASSERT_GUARD_TARGETS.has(resolvedTarget) ? resolvedTarget : null;
}

function getConstantStringValue(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = getConstantStringValue(ts, node.left);
    const right = getConstantStringValue(ts, node.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function isCreateRequireInvocation(ts, expr, createRequireAliases) {
  const node = unwrapParens(ts, expr);
  if (!node || !ts.isCallExpression(node)) return false;
  const callee = unwrapParens(ts, node.expression);
  if (!callee) return false;
  if (ts.isIdentifier(callee)) return createRequireAliases.has(callee.text);
  const member = getMemberAccess(ts, callee);
  return Boolean(member && member.name === "createRequire");
}

function collectAssertLoaderAliases(ts, sourceFile) {
  const createRequireAliases = new Set(["createRequire"]);
  const requireAliases = new Set(["require"]);
  const builtinModuleAliases = new Set(["getBuiltinModule"]);

  function recordDirectAlias(targetName, rhsExpr) {
    const rhs = unwrapParens(ts, rhsExpr);
    if (!rhs) return;
    if (ts.isIdentifier(rhs)) {
      if (createRequireAliases.has(rhs.text)) createRequireAliases.add(targetName);
      if (requireAliases.has(rhs.text)) requireAliases.add(targetName);
      if (builtinModuleAliases.has(rhs.text)) builtinModuleAliases.add(targetName);
      return;
    }
    const member = getMemberAccess(ts, rhs);
    if (!member) return;
    if (member.name === "createRequire") createRequireAliases.add(targetName);
    else if (member.name === "require") requireAliases.add(targetName);
    else if (member.name === "getBuiltinModule") builtinModuleAliases.add(targetName);
  }

  // 第一轮：收集 import / 解构 / 属性别名绑定的 createRequire、require 与 getBuiltinModule
  function pass1(node) {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const spec of node.importClause.namedBindings.elements) {
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
        if (importedName === "createRequire") createRequireAliases.add(spec.name.text);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        recordDirectAlias(node.name.text, node.initializer);
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const propName = el.propertyName
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : ""
            : el.name.text;
          if (propName === "createRequire") createRequireAliases.add(el.name.text);
          else if (propName === "require") requireAliases.add(el.name.text);
          else if (propName === "getBuiltinModule") builtinModuleAliases.add(el.name.text);
        }
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      recordDirectAlias(node.left.text, node.right);
    }
    ts.forEachChild(node, pass1);
  }

  // 第二轮：收集通过 createRequire(...) 构造并赋值给变量的 require 函数别名（含二次赋值传递）
  function pass2(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const rhs = unwrapParens(ts, node.initializer);
      if (isCreateRequireInvocation(ts, rhs, createRequireAliases) || (rhs && ts.isIdentifier(rhs) && requireAliases.has(rhs.text))) {
        requireAliases.add(node.name.text);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      const rhs = unwrapParens(ts, node.right);
      if (isCreateRequireInvocation(ts, rhs, createRequireAliases) || (rhs && ts.isIdentifier(rhs) && requireAliases.has(rhs.text))) {
        requireAliases.add(node.left.text);
      }
    }
    ts.forEachChild(node, pass2);
  }

  pass1(sourceFile);
  pass2(sourceFile);
  return { createRequireAliases, requireAliases, builtinModuleAliases };
}

function isNodeAssertLoadCall(ts, callExpr, aliases) {
  if (!callExpr.arguments || callExpr.arguments.length < 1) return false;
  const firstArg = getConstantStringValue(ts, callExpr.arguments[0]);
  if (!isNodeAssertSpecifier(firstArg)) return false;

  const callee = unwrapParens(ts, callExpr.expression);
  if (!callee) return false;

  // 3) 动态 import("node:assert...")
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;

  // 4a) 立即调用 createRequire(...)("node:assert...")
  if (isCreateRequireInvocation(ts, callee, aliases.createRequireAliases)) return true;

  // 4b) require("node:assert...") 或 createRequire 赋值变量；5b) 解构/别名 getBuiltinModule("node:assert...")
  if (ts.isIdentifier(callee)) {
    return aliases.requireAliases.has(callee.text) || aliases.builtinModuleAliases.has(callee.text);
  }

  // 4c) globalThis.require / module.require；5a) process.getBuiltinModule("node:assert...")
  const member = getMemberAccess(ts, callee);
  return Boolean(member && (member.name === "require" || member.name === "getBuiltinModule"));
}

function unwrapParens(ts, expr) {
  let current = expr;
  while (current && ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function getMemberAccess(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node) return null;
  if (ts.isPropertyAccessExpression(node)) {
    return { receiver: unwrapParens(ts, node.expression), name: node.name.text };
  }
  if (ts.isElementAccessExpression(node) && node.argumentExpression) {
    const arg = unwrapParens(ts, node.argumentExpression);
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      return { receiver: unwrapParens(ts, node.expression), name: arg.text };
    }
  }
  return null;
}

function isPathLikeReceiver(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node) return false;
  if (ts.isIdentifier(node)) {
    return PATH_RECEIVER_RE.test(node.text);
  }
  const member = getMemberAccess(ts, node);
  if (!member) return false;
  if (member.name === "posix" || member.name === "win32") {
    return isPathLikeReceiver(ts, member.receiver);
  }
  return /path$/i.test(member.name);
}

// 仅识别两类直接 CSS 源码读取/路径构造调用：
// 1. 文件读取调用：裸调用 readFile / readFileSync，或属性调用 *.readFile / *.readFileSync；
// 2. 路径拼接调用：裸调用 join / resolve，或路径相关接收者（path / posix / win32 / path.posix / *Path）的 .join / .resolve。
function classifyStyleCssCall(ts, callExpr) {
  const callee = unwrapParens(ts, callExpr.expression);
  if (!callee) return null;

  if (ts.isIdentifier(callee)) {
    if (FILE_READ_CALL_NAMES.has(callee.text)) return { kind: "readFile", bare: true };
    if (PATH_JOIN_CALL_NAMES.has(callee.text)) return { kind: "pathJoin", bare: true };
    return null;
  }

  const member = getMemberAccess(ts, callee);
  if (!member) return null;
  if (FILE_READ_CALL_NAMES.has(member.name)) return { kind: "readFile", bare: false };
  if (PATH_JOIN_CALL_NAMES.has(member.name) && isPathLikeReceiver(ts, member.receiver)) {
    return { kind: "pathJoin", bare: false };
  }
  return null;
}

function isFileUrlToPathCall(ts, callExpr) {
  const callee = unwrapParens(ts, callExpr.expression);
  if (!callee) return false;
  if (ts.isIdentifier(callee)) return callee.text === "fileURLToPath";
  const member = getMemberAccess(ts, callee);
  return Boolean(member && member.name === "fileURLToPath");
}

function isUrlNewExpression(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node || !ts.isNewExpression(node)) return false;
  const ctor = unwrapParens(ts, node.expression);
  if (!ctor) return false;
  if (ts.isIdentifier(ctor)) return ctor.text === "URL";
  const member = getMemberAccess(ts, ctor);
  return Boolean(member && member.name === "URL");
}

function isImportMetaUrlExpr(ts, expr) {
  const member = getMemberAccess(ts, expr);
  if (!member || member.name !== "url") return false;
  const recv = unwrapParens(ts, member.receiver);
  return Boolean(recv && ts.isMetaProperty(recv) && recv.keywordToken === ts.SyntaxKind.ImportKeyword && recv.name.text === "meta");
}

// 判断节点是否属于明显非路径字面量（对象/数组/函数/类/布尔/数字/正则等），
// 用于排除裸 resolve({...}) / resolve([...]) 等非 node:path 调用，并防止穿透对象字面量字段。
function isNonPathLiteralExpr(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node) return true;
  return (
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isClassExpression(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isRegularExpressionLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  );
}

function hasDisallowedBarePathArg(ts, args) {
  for (const arg of args) {
    const unwrapped = unwrapParens(ts, arg);
    if (unwrapped && (ts.isObjectLiteralExpression(unwrapped) || ts.isArrayLiteralExpression(unwrapped))) {
      return true;
    }
  }
  return false;
}

// 归约字符串字面量、模板字面量（插值用 __expr__ 占位）与 `+` 二元拼接表达式；
// 仅当至少含有一处字面量或内嵌路径表达式时返回字符串，不穿透对象字面量或不相关函数调用。
function evaluateStringishExpr(ts, expr, consumedNodes) {
  const node = unwrapParens(ts, expr);
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const inner = evaluateStringishExpr(ts, span.expression, consumedNodes);
      if (inner !== null) {
        text += inner;
      } else {
        const nested = extractPathSegmentsFromExpr(ts, span.expression, consumedNodes);
        text += nested.length > 0 ? nested.join("/") : "__expr__";
      }
      text += span.literal.text;
    }
    return text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const parts = [];
    let hasLiteral = false;
    const collectPlus = current => {
      const unwrapped = unwrapParens(ts, current);
      if (!unwrapped) return;
      if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        collectPlus(unwrapped.left);
        collectPlus(unwrapped.right);
        return;
      }
      const lit = evaluateStringishExpr(ts, unwrapped, consumedNodes);
      if (lit !== null) {
        hasLiteral = true;
        parts.push(lit);
      } else {
        const nested = extractPathSegmentsFromExpr(ts, unwrapped, consumedNodes);
        if (nested.length > 0) {
          hasLiteral = true;
          parts.push(nested.join("/"));
        } else {
          parts.push("__expr__");
        }
      }
    };
    collectPlus(node);
    return hasLiteral ? parts.join("") : null;
  }
  return null;
}

// 从单个直接路径参数提取路径片段：支持字符串/模板/`+` 拼接、内嵌 path.join/path.resolve、fileURLToPath 与 new URL；
// 严禁穿透对象字面量 { path: "..." }、数组字面量或不相关调用（如 p.replace(...) / Promise.resolve(...) / readFile(...)）。
function extractPathSegmentsFromExpr(ts, expr, consumedNodes) {
  const node = unwrapParens(ts, expr);
  if (!node || isNonPathLiteralExpr(ts, node)) return [];

  const str = evaluateStringishExpr(ts, node, consumedNodes);
  if (str !== null) return [str];

  if (ts.isCallExpression(node)) {
    const callInfo = classifyStyleCssCall(ts, node);
    if (callInfo && callInfo.kind === "pathJoin") {
      if (callInfo.bare && hasDisallowedBarePathArg(ts, node.arguments)) {
        return [];
      }
      consumedNodes.push(node);
      return extractPathSegmentsFromArgs(ts, node.arguments, consumedNodes);
    }
    if (isFileUrlToPathCall(ts, node) && node.arguments.length >= 1) {
      return extractPathSegmentsFromExpr(ts, node.arguments[0], consumedNodes);
    }
    return [];
  }

  if (isUrlNewExpression(ts, node)) {
    if (node.arguments && node.arguments.length >= 1) {
      consumedNodes.push(node);
      return extractPathSegmentsFromExpr(ts, node.arguments[0], consumedNodes);
    }
    return [];
  }

  const member = getMemberAccess(ts, node);
  if (member && (member.name === "pathname" || member.name === "href") && isUrlNewExpression(ts, member.receiver)) {
    return extractPathSegmentsFromExpr(ts, member.receiver, consumedNodes);
  }

  return [];
}

function extractPathSegmentsFromArgs(ts, args, consumedNodes) {
  const segments = [];
  let hasRealSegment = false;
  for (const arg of args) {
    const extracted = extractPathSegmentsFromExpr(ts, arg, consumedNodes);
    if (extracted.length > 0) {
      hasRealSegment = true;
      for (const seg of extracted) segments.push(seg);
    } else {
      segments.push("__expr__");
    }
  }
  return hasRealSegment ? segments : [];
}

function matchDirectStyleCssTarget(literals) {
  if (!literals.length) return null;
  const normalized = literals.map(item =>
    String(item || "")
      .replaceAll("\\", "/")
      .trim(),
  );

  // 1) 单参数完整路径（如 "assets/harness/style.css"、"../assets/harness/styles/features.css"）
  for (const item of normalized) {
    const clean = item.split(/[?#]/)[0];
    if (DIRECT_STYLE_CSS_TARGET_RE.test(clean)) return clean;
  }

  // 2) 多参数分段拼接（如 path.join(root, "assets", "harness", "styles", "features.css")、resolve(root, "assets/harness/styles", "features.css")）
  let lastCssIdx = -1;
  for (let idx = normalized.length - 1; idx >= 0; idx--) {
    const clean = normalized[idx].split(/[?#]/)[0];
    if (/\.css$/i.test(clean)) {
      lastCssIdx = idx;
      break;
    }
  }
  if (lastCssIdx >= 0) {
    const joined = normalized
      .slice(0, lastCssIdx + 1)
      .map(seg => seg.split(/[?#]/)[0].replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/");
    if (DIRECT_STYLE_CSS_TARGET_RE.test(joined)) return joined;
  }

  return null;
}

// 使用 TypeScript JS AST 精确遍历识别直接读取/构造 style.css 与 styles/*.css 磁盘路径的调用：
// - 天然 immune 于正则字面量（如 /closeOthers:\s*'<path /、/[\s"'=<>`]/）、注释、字符串与模板插值嵌套，彻底消除手写扫描器失明；
// - 外层 readFile/readFileSync 或外层 path.join/resolve 命中时仅抑制其直接包裹的内层路径构造节点（避免一次读取重复记 2 次），
//   但仍继续递归遍历全部子节点，确保绝不吞掉 Promise.resolve([readFile(...), readFile(...)]) 等外层调用内部嵌套的 readFile 调用。
function scanDirectStyleCssReadsAst(ts, raw, filePath = "inline.mjs") {
  let directStyleCssReads = 0;
  let directSharedUiFixtureReads = 0;
  if (!raw) {
    return {
      directStyleCssReads,
      directSharedUiFixtureReads,
      importsNodeAssert: false,
      importsSafeAssertGuard: false,
    };
  }

  const sourceFile = ts.createSourceFile(filePath, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const suppressedPathNodes = new Set();

  function recordHit(target, consumedNodes) {
    directStyleCssReads++;
    if (SHARED_UI_CSS_TARGET_RE.test(target)) {
      directSharedUiFixtureReads++;
    }
    for (const inner of consumedNodes) {
      suppressedPathNodes.add(inner);
    }
  }

  let importsNodeAssert = false;
  let importsSafeAssertGuard = false;
  let directBrowserLaunchCount = 0;
  const assertLoaderAliases = collectAssertLoaderAliases(ts, sourceFile);

  function visit(node) {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (DIRECT_BROWSER_LAUNCH_RE.test(node.text)) {
        directBrowserLaunchCount++;
      }
    }

    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      // 1) 静态 ImportDeclaration（同时严格校验安全守卫静态导入的仓库相对路径）
      const spec = getConstantStringValue(ts, node.moduleSpecifier);
      if (isNodeAssertSpecifier(spec)) {
        importsNodeAssert = true;
      } else if (node.parent === sourceFile && !node.importClause?.isTypeOnly && resolveSafeAssertGuardTarget(filePath, spec)) {
        importsSafeAssertGuard = true;
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      // 2) ExportDeclaration（export ... from "node:assert..."）
      const spec = getConstantStringValue(ts, node.moduleSpecifier);
      if (isNodeAssertSpecifier(spec)) {
        importsNodeAssert = true;
      }
    } else if (ts.isCallExpression(node)) {
      // 3/4/5) 动态 import() / require() / createRequire()() / process.getBuiltinModule()
      if (!importsNodeAssert && isNodeAssertLoadCall(ts, node, assertLoaderAliases)) {
        importsNodeAssert = true;
      }
      if (!suppressedPathNodes.has(node)) {
        const callInfo = classifyStyleCssCall(ts, node);
        if (callInfo) {
          if (callInfo.kind === "readFile") {
            for (const arg of node.arguments) {
              const consumed = [];
              const segments = extractPathSegmentsFromExpr(ts, arg, consumed);
              const target = matchDirectStyleCssTarget(segments);
              if (target) {
                recordHit(target, consumed);
                break;
              }
            }
          } else if (callInfo.kind === "pathJoin") {
            if (!callInfo.bare || !hasDisallowedBarePathArg(ts, node.arguments)) {
              const consumed = [];
              const segments = extractPathSegmentsFromArgs(ts, node.arguments, consumed);
              const target = matchDirectStyleCssTarget(segments);
              if (target) {
                recordHit(target, consumed);
              }
            }
          }
        }
      }
    } else if (
      ts.isNewExpression(node) &&
      !suppressedPathNodes.has(node) &&
      isUrlNewExpression(ts, node) &&
      node.arguments &&
      node.arguments.length >= 2 &&
      isImportMetaUrlExpr(ts, node.arguments[1])
    ) {
      // 独立构造基于 import.meta.url 的本地 CSS 文件 URL（排除浏览器 HTTP 夹具 new URL("/style.css", baseUrl)）
      const consumed = [];
      const segments = extractPathSegmentsFromExpr(ts, node.arguments[0], consumed);
      const target = matchDirectStyleCssTarget(segments);
      if (target) {
        recordHit(target, consumed);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return {
    directStyleCssReads,
    directSharedUiFixtureReads,
    importsNodeAssert,
    importsSafeAssertGuard,
    directBrowserLaunchCount,
  };
}

export function countTestHygieneDebt(source, options = {}) {
  const raw = String(source || "");
  const filePath = typeof options === "string" ? options : options.filePath || "inline.mjs";
  const tsPackageJson = typeof options === "object" && options ? options.tsPackageJson || "" : "";
  const ts = requireTypeScript(tsPackageJson);

  let harnessSourceImports = 0;
  let vmContextCalls = 0;
  if (VM_DEBT_HINT_RE.test(raw)) {
    const stripped = stripJsComments(raw);
    harnessSourceImports = (stripped.match(HARNESS_SOURCE_IMPORT_RE) || []).length;
    vmContextCalls = (stripped.match(VM_CONTEXT_CALL_RE) || []).length;
  }

  const { directStyleCssReads, directSharedUiFixtureReads, importsNodeAssert, importsSafeAssertGuard, directBrowserLaunchCount } =
    scanDirectStyleCssReadsAst(ts, raw, filePath);
  return {
    harnessSourceImports,
    vmContextCalls,
    vmAndHarnessSourceCount: harnessSourceImports + vmContextCalls,
    directStyleCssReadCount: directStyleCssReads,
    directSharedUiFixtureReadCount: directSharedUiFixtureReads,
    directNonSharedStyleCssReadCount: directStyleCssReads - directSharedUiFixtureReads,
    importsNodeAssert,
    importsSafeAssertGuard,
    directBrowserLaunchCount,
  };
}

function normalizeRelPath(relPath) {
  return String(relPath || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

function collectScriptFiles(scriptsDir) {
  const files = [];
  if (!existsSync(scriptsDir)) return files;
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
        files.push(fullPath);
      }
    }
  };
  walk(scriptsDir);
  return files.sort();
}

export function checkTestHygieneEntries(
  entries,
  {
    whitelist = HYGIENE_INFRA_WHITELIST,
    vmCeilings = LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS,
    cssReadCeilings = LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS,
    sharedUiFixtureCeilings = BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS,
    tsPackageJson = "",
  } = {},
) {
  requireTypeScript(tsPackageJson);
  const errors = [];

  for (const [rawRel, source] of entries) {
    const relPath = normalizeRelPath(rawRel);
    const isInfraWhitelisted = whitelist.has(relPath);
    const isSafetySelf = relPath === SAFE_ASSERT_GUARD_SELF_PATH;
    const isBrowserLauncherExempt = BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS.has(relPath);
    if (isInfraWhitelisted && isSafetySelf && isBrowserLauncherExempt) continue;

    const {
      vmAndHarnessSourceCount,
      directStyleCssReadCount,
      directSharedUiFixtureReadCount,
      directNonSharedStyleCssReadCount,
      importsNodeAssert,
      importsSafeAssertGuard,
      directBrowserLaunchCount,
    } = countTestHygieneDebt(source, { filePath: relPath, tsPackageJson });

    // node:assert 安全守卫检查覆盖全仓 scripts/**/*.{mjs,js}，从 HYGIENE_INFRA_WHITELIST 解耦，仅豁免 harness-test-safety.mjs 自身。
    if (!isSafetySelf && importsNodeAssert && !importsSafeAssertGuard) {
      errors.push(
        `${relPath}: 使用 node:assert 的脚本必须静态导入 scripts/harness-test-safety.mjs（或经由 scripts/harness-esm-loader.mjs 自动接入），以防 Node 22 myersDiff 触发 O(N²) 堆外 OOM`,
      );
    }

    // TEST-001 浏览器启动收口守卫：同样从 HYGIENE_INFRA_WHITELIST 解耦，防止任何脚本绕过 harness-browser-launcher.mjs
    // 直接启动系统 Chrome + 空白 --user-data-dir 触发 Windows 4625/4740 本地账户锁定。
    if (!isBrowserLauncherExempt && directBrowserLaunchCount > 0) {
      errors.push(
        `${relPath}: 禁止绕过 scripts/harness-browser-launcher.mjs 直接声明浏览器可执行路径或 --user-data-dir / --headless / --remote-debugging-port 参数（检测到 ${directBrowserLaunchCount} 处），请统一复用 findHeadlessBrowserExecutable / launchHeadlessBrowserProcess（TEST-001 防 Windows 账户锁定守卫）`,
      );
    }

    if (isInfraWhitelisted) continue;

    if (vmAndHarnessSourceCount > 0) {
      const ceiling = Object.prototype.hasOwnProperty.call(vmCeilings, relPath) ? vmCeilings[relPath] : 0;
      if (ceiling === 0) {
        errors.push(
          `${relPath}: 禁止新增 harness-source.mjs 导入或 vm.runInContext / vm.createContext 债务（检测到 ${vmAndHarnessSourceCount} 处），请改用 scripts/harness-esm-loader.mjs`,
        );
      } else if (vmAndHarnessSourceCount > ceiling) {
        errors.push(
          `${relPath}: harness-source.mjs / vm.runInContext / vm.createContext 计数超过棘轮上限（当前 ${vmAndHarnessSourceCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-esm-loader.mjs`,
        );
      }
    }

    if (directStyleCssReadCount > 0) {
      const sharedUiAllowed = Object.prototype.hasOwnProperty.call(sharedUiFixtureCeilings, relPath) ? sharedUiFixtureCeilings[relPath] : 0;
      const effectiveDirectCount =
        sharedUiAllowed > 0
          ? directNonSharedStyleCssReadCount + Math.max(0, directSharedUiFixtureReadCount - sharedUiAllowed)
          : directStyleCssReadCount;
      if (effectiveDirectCount > 0) {
        const ceiling = Object.prototype.hasOwnProperty.call(cssReadCeilings, relPath) ? cssReadCeilings[relPath] : 0;
        if (ceiling === 0) {
          errors.push(
            `${relPath}: 禁止新增直接读取 style.css 或 styles/*.css 源码做文本/正则断言（检测到 ${effectiveDirectCount} 处），请改用 scripts/harness-css-helper.mjs`,
          );
        } else if (effectiveDirectCount > ceiling) {
          errors.push(
            `${relPath}: 直接读取 style.css 或 styles/*.css 源码计数超过棘轮上限（当前 ${effectiveDirectCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-css-helper.mjs`,
          );
        }
      }
    }
  }

  return errors;
}

export function checkTestHygiene(root, options = {}) {
  const repoRoot = resolve(root);
  const scriptsDir = resolve(repoRoot, "scripts");
  const entries = [];
  for (const fullPath of collectScriptFiles(scriptsDir)) {
    const relPath = normalizeRelPath(relative(repoRoot, fullPath));
    entries.push([relPath, readFileSync(fullPath, "utf8")]);
  }
  return checkTestHygieneEntries(entries, options);
}
