// Harness 前端测试卫生与防回归静态门禁（ARCH-006 棘轮基线 + ARCH-007 分层样式防回归）：
// 1. 严禁新增 scripts/harness-source.mjs 导入或 vm.runInContext / vm.createContext 调用，既有文件不得突破历史上限；
// 2. 严禁新增直接读取 assets/harness/style.css 或 assets/harness/styles/*.css 源码做文本/正则断言
//    （真实浏览器夹具中的 <link rel="stylesheet" href="/style.css"> 与 .style.cssText 不受限制），
//    既有文件不得突破历史上限。后续分批迁移清零时逐步调低并删除对应基线条目。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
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
      `未找到 TypeScript（解析路径：${cacheKey}），无法执行前端测试卫生 CSS 直接读取 AST 检查（请先在 apps/elves-management 执行 npm ci）。`
    );
  }
  tsModuleCache.set(cacheKey, ts);
  return ts;
}

// 基础设施与门禁脚本白名单（相对于仓库根目录的 POSIX 路径）
export const HYGIENE_INFRA_WHITELIST = new Set([
  "scripts/harness-source.mjs",
  "scripts/harness-css-helper.mjs",
  "scripts/harness-esm-loader.mjs",
  "scripts/harness-test-hygiene.mjs",
  "scripts/harness-test-infra.test.mjs",
  "scripts/check-harness-assets.mjs",
  "scripts/check-harness-core-types.mjs",
  "scripts/harness-resources.mjs",
  "scripts/harness-undeclared-names.mjs",
]);

// 既有 harness-source.mjs 导入与 vm.runInContext / vm.createContext 调用上限基线（P0-B 分批清零，不得新增或上涨；
// 全仓独立 scripts/*.test.mjs 已 100% 清零移除，目前仅余 scripts/harness-ui-state/* 22 个历史文件待分批迁移）
export const LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS = Object.freeze({
  "scripts/harness-ui-state/01-navigation-settings.case.mjs": 59,
  "scripts/harness-ui-state/02-attachments-fast-usage.case.mjs": 74,
  "scripts/harness-ui-state/03-files-subagents-filters.case.mjs": 93,
  "scripts/harness-ui-state/04-permissions-composer-theme.case.mjs": 72,
  "scripts/harness-ui-state/05-goal-queue-compaction.case.mjs": 68,
  "scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs": 35,
  "scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs": 50,
  "scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs": 44,
  "scripts/harness-ui-state/09-claude-codex-history-models.case.mjs": 51,
  "scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs": 40,
  "scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs": 45,
  "scripts/harness-ui-state/12-instances-ui-components.case.mjs": 46,
  "scripts/harness-ui-state/13-context-menu-live-store.case.mjs": 77,
  "scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs": 37,
  "scripts/harness-ui-state/15-streaming-scheduler-worker.case.mjs": 28,
  "scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs": 28,
  "scripts/harness-ui-state/17-history-edit-handoff.case.mjs": 19,
  "scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs": 43,
  "scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs": 85,
  "scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs": 96,
  "scripts/harness-ui-state/shared-core.mjs": 16,
  "scripts/harness-ui-state/shared-harnesses.mjs": 68,
});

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
  "return", "case", "throw", "in", "instanceof", "of", "typeof", "void",
  "delete", "new", "else", "do", "yield", "await", "export", "default",
]);
// 双字符 ++ / -- 刻意不纳入此集合，避免 count++ / 2 被误判为正则字面量起点；
// "control)" 代表 if/while/for/with 条件括号闭合，其后紧跟 `/` 属于新语句正则字面量。
const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "\n", "...", "control)",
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
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      i++;
      if (c === quote) break;
    }
    lastToken = "string";
    seenNewline = false;
  }

  function skipTemplateSegment() {
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      if (c === "`") { i++; lastToken = "string"; seenNewline = false; return; }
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
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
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

    if (ch === "\"" || ch === "'") {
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
      const isRegex = REGEX_PREV_PUNCT.has(lastToken)
        || REGEX_PREV_KEYWORDS.has(lastToken)
        || (seenNewline && lastToken !== "." && hasValidRegexEndOnLine(src, i))
        || (lastToken === "}" && hasValidRegexEndOnLine(src, i));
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
// 路径模块接收者白名单规则：仅放行 path / posix / win32 / *Path（大小写不敏感，如 nodePath / filePath），
// 明确排除 Promise / deferred / deferredLists[1] / arr / filePaths 等非路径对象，消除 .resolve/.join 误报。
const PATH_RECEIVER_RE = /(?:^posix$|^win32$|path$)/i;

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
  return Boolean(
    recv
    && ts.isMetaProperty(recv)
    && recv.keywordToken === ts.SyntaxKind.ImportKeyword
    && recv.name.text === "meta"
  );
}

// 判断节点是否属于明显非路径字面量（对象/数组/函数/类/布尔/数字/正则等），
// 用于排除裸 resolve({...}) / resolve([...]) 等非 node:path 调用，并防止穿透对象字面量字段。
function isNonPathLiteralExpr(ts, expr) {
  const node = unwrapParens(ts, expr);
  if (!node) return true;
  return ts.isObjectLiteralExpression(node)
    || ts.isArrayLiteralExpression(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isClassExpression(node)
    || ts.isNumericLiteral(node)
    || ts.isBigIntLiteral(node)
    || ts.isRegularExpressionLiteral(node)
    || node.kind === ts.SyntaxKind.TrueKeyword
    || node.kind === ts.SyntaxKind.FalseKeyword
    || node.kind === ts.SyntaxKind.NullKeyword;
}

function hasDisallowedBarePathArg(ts, args) {
  for (const arg of args) {
    const unwrapped = unwrapParens(ts, arg);
    if (
      unwrapped
      && (ts.isObjectLiteralExpression(unwrapped) || ts.isArrayLiteralExpression(unwrapped))
    ) {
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
  const normalized = literals.map(item => String(item || "").replaceAll("\\", "/").trim());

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
    return { directStyleCssReads, directSharedUiFixtureReads };
  }

  const sourceFile = ts.createSourceFile(
    filePath,
    raw,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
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

  function visit(node) {
    if (ts.isCallExpression(node) && !suppressedPathNodes.has(node)) {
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
    } else if (
      ts.isNewExpression(node)
      && !suppressedPathNodes.has(node)
      && isUrlNewExpression(ts, node)
      && node.arguments
      && node.arguments.length >= 2
      && isImportMetaUrlExpr(ts, node.arguments[1])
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
  return { directStyleCssReads, directSharedUiFixtureReads };
}

export function countTestHygieneDebt(source, options = {}) {
  const raw = String(source || "");
  const filePath = typeof options === "string" ? options : (options.filePath || "inline.mjs");
  const tsPackageJson = typeof options === "object" && options ? (options.tsPackageJson || "") : "";
  const ts = requireTypeScript(tsPackageJson);

  let harnessSourceImports = 0;
  let vmContextCalls = 0;
  if (VM_DEBT_HINT_RE.test(raw)) {
    const stripped = stripJsComments(raw);
    harnessSourceImports = (stripped.match(HARNESS_SOURCE_IMPORT_RE) || []).length;
    vmContextCalls = (stripped.match(VM_CONTEXT_CALL_RE) || []).length;
  }

  const { directStyleCssReads, directSharedUiFixtureReads } = scanDirectStyleCssReadsAst(ts, raw, filePath);
  return {
    harnessSourceImports,
    vmContextCalls,
    vmAndHarnessSourceCount: harnessSourceImports + vmContextCalls,
    directStyleCssReadCount: directStyleCssReads,
    directSharedUiFixtureReadCount: directSharedUiFixtureReads,
    directNonSharedStyleCssReadCount: directStyleCssReads - directSharedUiFixtureReads,
  };
}

function normalizeRelPath(relPath) {
  return String(relPath || "").replaceAll("\\", "/").replace(/^\.\//, "");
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

export function checkTestHygieneEntries(entries, {
  whitelist = HYGIENE_INFRA_WHITELIST,
  vmCeilings = LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS,
  cssReadCeilings = LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS,
  sharedUiFixtureCeilings = BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS,
  tsPackageJson = "",
} = {}) {
  requireTypeScript(tsPackageJson);
  const errors = [];

  for (const [rawRel, source] of entries) {
    const relPath = normalizeRelPath(rawRel);
    if (whitelist.has(relPath)) continue;

    const {
      vmAndHarnessSourceCount,
      directStyleCssReadCount,
      directSharedUiFixtureReadCount,
      directNonSharedStyleCssReadCount,
    } = countTestHygieneDebt(source, { filePath: relPath, tsPackageJson });

    if (vmAndHarnessSourceCount > 0) {
      const ceiling = Object.prototype.hasOwnProperty.call(vmCeilings, relPath) ? vmCeilings[relPath] : 0;
      if (ceiling === 0) {
        errors.push(
          `${relPath}: 禁止新增 harness-source.mjs 导入或 vm.runInContext / vm.createContext 债务（检测到 ${vmAndHarnessSourceCount} 处），请改用 scripts/harness-esm-loader.mjs`
        );
      } else if (vmAndHarnessSourceCount > ceiling) {
        errors.push(
          `${relPath}: harness-source.mjs / vm.runInContext / vm.createContext 计数超过棘轮上限（当前 ${vmAndHarnessSourceCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-esm-loader.mjs`
        );
      }
    }

    if (directStyleCssReadCount > 0) {
      const sharedUiAllowed = Object.prototype.hasOwnProperty.call(sharedUiFixtureCeilings, relPath)
        ? sharedUiFixtureCeilings[relPath]
        : 0;
      const effectiveDirectCount = sharedUiAllowed > 0
        ? directNonSharedStyleCssReadCount + Math.max(0, directSharedUiFixtureReadCount - sharedUiAllowed)
        : directStyleCssReadCount;
      if (effectiveDirectCount > 0) {
        const ceiling = Object.prototype.hasOwnProperty.call(cssReadCeilings, relPath) ? cssReadCeilings[relPath] : 0;
        if (ceiling === 0) {
          errors.push(
            `${relPath}: 禁止新增直接读取 style.css 或 styles/*.css 源码做文本/正则断言（检测到 ${effectiveDirectCount} 处），请改用 scripts/harness-css-helper.mjs`
          );
        } else if (effectiveDirectCount > ceiling) {
          errors.push(
            `${relPath}: 直接读取 style.css 或 styles/*.css 源码计数超过棘轮上限（当前 ${effectiveDirectCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-css-helper.mjs`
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
