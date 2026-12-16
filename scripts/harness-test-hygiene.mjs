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
import { getStaticStringValue, parseJsAst, unwrapParens, walkAst } from "./harness-ast.mjs";
import { loadTypeScript } from "./harness-undeclared-names.mjs";

const DEFAULT_TS_PACKAGE_JSON = resolve(import.meta.dirname, "..", "package.json");
const FALLBACK_TS_PACKAGE_JSON = resolve(import.meta.dirname, "..", "apps/elves-management/package.json");
const tsModuleCache = new Map();

// 复用 scripts/check-harness-assets.mjs 的 TypeScript + oxc-parser 解析路径与兜底策略：
// 1. 优先读取显式传入的 tsPackageJson 或环境变量 HARNESS_TS_PACKAGE_JSON（显式指定时不做静默回退，便于缺失依赖门禁稳定报错）；
// 2. 默认解析仓库根 package.json，失败时依次兜底管理端与当前脚本依赖树；
// 3. 环境中缺少必需解析依赖时明确抛错，严禁静默放行直接 CSS 读取检查。
function requireTypeScript(explicitPackageJson = "") {
  const configured = explicitPackageJson || process.env.HARNESS_TS_PACKAGE_JSON || "";
  const cacheKey = configured || DEFAULT_TS_PACKAGE_JSON;
  if (tsModuleCache.has(cacheKey)) return tsModuleCache.get(cacheKey);

  let runtime = loadTypeScript(cacheKey);
  if (!runtime && !configured) {
    runtime = loadTypeScript(FALLBACK_TS_PACKAGE_JSON) || loadTypeScript(import.meta.url);
  }
  if (!runtime) {
    throw new Error(`未找到 TypeScript（解析路径：${cacheKey}），无法执行前端测试卫生 CSS 直接读取 AST 检查（请在仓库根目录执行 npm ci）。`);
  }
  tsModuleCache.set(cacheKey, runtime);
  return runtime;
}

// 基础设施与门禁脚本白名单（相对于仓库根目录的 POSIX 路径）
export const HYGIENE_INFRA_WHITELIST = new Set([
  "scripts/harness-ast.mjs",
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

export const LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS = Object.freeze({});
export const LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS = Object.freeze({});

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
const REGEX_PREV_PUNCT = new Set(["(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "\n", "...", "control)"]);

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

const HARNESS_SOURCE_IMPORT_RE = /(?:\b(?:from|import)\s*|\b(?:import|require)\s*\(\s*)["'`][^"'`]*harness-source\.mjs["'`]/g;
const VM_CONTEXT_CALL_RE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:runInContext|createContext)\s*\(/g;
const VM_DEBT_HINT_RE = /harness-source\.mjs|runInContext|createContext/;
const DIRECT_STYLE_CSS_TARGET_RE = /(?:^|\/)(?:style\.css|styles\/(?:[^"'`\s/]+\/)*[^"'`\s/]+\.css)$/;

const FILE_READ_CALL_NAMES = new Set(["readFile", "readFileSync"]);
const PATH_JOIN_CALL_NAMES = new Set(["join", "resolve"]);
const SAFE_ASSERT_GUARD_SELF_PATH = "scripts/harness-test-safety.mjs";
const SAFE_ASSERT_GUARD_TARGETS = new Set(["scripts/harness-test-safety.mjs", "scripts/harness-esm-loader.mjs"]);
export const BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS = new Set([
  "scripts/harness-browser-launcher.mjs",
  "scripts/harness-test-hygiene.mjs",
  "scripts/harness-test-infra.test.mjs",
]);
const DIRECT_BROWSER_LAUNCH_RE =
  /(?:(?:^|[\\/])(?:chrome|msedge|chrome-headless-shell|headless_shell)\.exe(?=$|[\s"'`])|Google\\Chrome\\Application|Microsoft\\Edge\\Application|\/usr\/bin\/(?:chromium|chromium-browser|google-chrome)\b|--user-data-dir(?:=|$)|--headless=(?:new|old)\b|--remote-debugging-port(?:=|$))/i;
const NODE_ASSERT_SPECIFIERS = new Set(["node:assert", "node:assert/strict", "assert", "assert/strict"]);
const PATH_RECEIVER_RE = /(?:^posix$|^win32$|path$)/i;

function isNodeAssertSpecifier(rawSpec) {
  if (typeof rawSpec !== "string") return false;
  const clean = rawSpec.trim().split(/[?#]/)[0];
  return NODE_ASSERT_SPECIFIERS.has(clean);
}

function resolveSafeAssertGuardTarget(currentRelPath, rawSpec) {
  if (typeof rawSpec !== "string") return null;
  const cleanSpec = rawSpec.trim().split(/[?#]/)[0];
  if (!cleanSpec.startsWith("./") && !cleanSpec.startsWith("../")) return null;
  const normalizedCurrent = normalizeRelPath(currentRelPath);
  const currentDir = posix.dirname(normalizedCurrent);
  const resolvedTarget = posix.normalize(posix.join(currentDir, cleanSpec));
  return SAFE_ASSERT_GUARD_TARGETS.has(resolvedTarget) ? resolvedTarget : null;
}

function getConstantStringValue(expr) {
  const node = unwrapParens(expr);
  if (!node) return null;
  const direct = getStaticStringValue(node);
  if (direct !== null) return direct;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = getConstantStringValue(node.left);
    const right = getConstantStringValue(node.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function getMemberAccess(expr) {
  let node = unwrapParens(expr);
  if (node?.type === "ChainExpression") node = unwrapParens(node.expression);
  if (!node || node.type !== "MemberExpression") return null;
  if (!node.computed && node.property?.type === "Identifier") {
    return { receiver: unwrapParens(node.object), name: node.property.name };
  }
  if (node.computed) {
    const propStr = getStaticStringValue(node.property);
    if (propStr !== null) {
      return { receiver: unwrapParens(node.object), name: propStr };
    }
  }
  return null;
}

function isCreateRequireInvocation(expr, createRequireAliases) {
  let node = unwrapParens(expr);
  if (node?.type === "ChainExpression") node = unwrapParens(node.expression);
  if (!node || node.type !== "CallExpression") return false;
  const callee = unwrapParens(node.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return createRequireAliases.has(callee.name);
  const member = getMemberAccess(callee);
  return Boolean(member && member.name === "createRequire");
}

function collectAssertLoaderAliases(program) {
  const createRequireAliases = new Set(["createRequire"]);
  const requireAliases = new Set(["require"]);
  const builtinModuleAliases = new Set(["getBuiltinModule"]);

  function recordDirectAlias(targetName, rhsExpr) {
    const rhs = unwrapParens(rhsExpr);
    if (!rhs) return;
    if (rhs.type === "Identifier") {
      if (createRequireAliases.has(rhs.name)) createRequireAliases.add(targetName);
      if (requireAliases.has(rhs.name)) requireAliases.add(targetName);
      if (builtinModuleAliases.has(rhs.name)) builtinModuleAliases.add(targetName);
      return;
    }
    const member = getMemberAccess(rhs);
    if (!member) return;
    if (member.name === "createRequire") createRequireAliases.add(targetName);
    else if (member.name === "require") requireAliases.add(targetName);
    else if (member.name === "getBuiltinModule") builtinModuleAliases.add(targetName);
  }

  walkAst(program, node => {
    if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers || []) {
        if (spec.type === "ImportSpecifier") {
          const importedName = spec.imported?.name || spec.imported?.value;
          if (importedName === "createRequire" && spec.local?.name) createRequireAliases.add(spec.local.name);
        }
      }
    } else if (node.type === "VariableDeclarator" && node.init) {
      if (node.id?.type === "Identifier") {
        recordDirectAlias(node.id.name, node.init);
      } else if (node.id?.type === "ObjectPattern") {
        for (const prop of node.id.properties || []) {
          if (prop.type !== "Property" || prop.value?.type !== "Identifier") continue;
          const propName =
            !prop.computed && prop.key?.type === "Identifier"
              ? prop.key.name
              : !prop.computed && prop.key?.type === "Literal" && typeof prop.key.value === "string"
                ? prop.key.value
                : getStaticStringValue(prop.key) || "";
          if (propName === "createRequire") createRequireAliases.add(prop.value.name);
          else if (propName === "require") requireAliases.add(prop.value.name);
          else if (propName === "getBuiltinModule") builtinModuleAliases.add(prop.value.name);
        }
      }
    } else if (node.type === "AssignmentExpression" && node.operator === "=" && node.left?.type === "Identifier") {
      recordDirectAlias(node.left.name, node.right);
    }
  });

  walkAst(program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) {
      const rhs = unwrapParens(node.init);
      if (isCreateRequireInvocation(rhs, createRequireAliases) || (rhs?.type === "Identifier" && requireAliases.has(rhs.name))) {
        requireAliases.add(node.id.name);
      }
    } else if (node.type === "AssignmentExpression" && node.operator === "=" && node.left?.type === "Identifier") {
      const rhs = unwrapParens(node.right);
      if (isCreateRequireInvocation(rhs, createRequireAliases) || (rhs?.type === "Identifier" && requireAliases.has(rhs.name))) {
        requireAliases.add(node.left.name);
      }
    }
  });

  return { createRequireAliases, requireAliases, builtinModuleAliases };
}

function isNodeAssertLoadCall(callExpr, aliases) {
  if (!callExpr.arguments || callExpr.arguments.length < 1) return false;
  const firstArg = getConstantStringValue(callExpr.arguments[0]);
  if (!isNodeAssertSpecifier(firstArg)) return false;

  const callee = unwrapParens(callExpr.callee);
  if (!callee) return false;

  if (isCreateRequireInvocation(callee, aliases.createRequireAliases)) return true;

  if (callee.type === "Identifier") {
    return aliases.requireAliases.has(callee.name) || aliases.builtinModuleAliases.has(callee.name);
  }

  const member = getMemberAccess(callee);
  return Boolean(member && (member.name === "require" || member.name === "getBuiltinModule"));
}

function isPathLikeReceiver(expr) {
  const node = unwrapParens(expr);
  if (!node) return false;
  if (node.type === "Identifier") {
    return PATH_RECEIVER_RE.test(node.name);
  }
  const member = getMemberAccess(node);
  if (!member) return false;
  if (member.name === "posix" || member.name === "win32") {
    return isPathLikeReceiver(member.receiver);
  }
  return /path$/i.test(member.name);
}

function classifyStyleCssCall(callExpr) {
  const callee = unwrapParens(callExpr.callee);
  if (!callee) return null;

  if (callee.type === "Identifier") {
    if (FILE_READ_CALL_NAMES.has(callee.name)) return { kind: "readFile", bare: true };
    if (PATH_JOIN_CALL_NAMES.has(callee.name)) return { kind: "pathJoin", bare: true };
    return null;
  }

  const member = getMemberAccess(callee);
  if (!member) return null;
  if (FILE_READ_CALL_NAMES.has(member.name)) return { kind: "readFile", bare: false };
  if (PATH_JOIN_CALL_NAMES.has(member.name) && isPathLikeReceiver(member.receiver)) {
    return { kind: "pathJoin", bare: false };
  }
  return null;
}

function isFileUrlToPathCall(callExpr) {
  const callee = unwrapParens(callExpr.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return callee.name === "fileURLToPath";
  const member = getMemberAccess(callee);
  return Boolean(member && member.name === "fileURLToPath");
}

function isUrlNewExpression(expr) {
  const node = unwrapParens(expr);
  if (!node || node.type !== "NewExpression") return false;
  const ctor = unwrapParens(node.callee);
  if (!ctor) return false;
  if (ctor.type === "Identifier") return ctor.name === "URL";
  const member = getMemberAccess(ctor);
  return Boolean(member && member.name === "URL");
}

function isImportMetaUrlExpr(expr) {
  const member = getMemberAccess(expr);
  if (!member || member.name !== "url") return false;
  const recv = unwrapParens(member.receiver);
  return Boolean(recv && recv.type === "MetaProperty" && recv.meta?.name === "import" && recv.property?.name === "meta");
}

function isNonPathLiteralExpr(expr) {
  const node = unwrapParens(expr);
  if (!node) return true;
  if (
    node.type === "ObjectExpression" ||
    node.type === "ArrayExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ClassExpression"
  ) {
    return true;
  }
  if (node.type === "Literal") {
    return typeof node.value !== "string";
  }
  return false;
}

function hasDisallowedBarePathArg(args) {
  for (const arg of args || []) {
    const unwrapped = unwrapParens(arg);
    if (unwrapped && (unwrapped.type === "ObjectExpression" || unwrapped.type === "ArrayExpression")) {
      return true;
    }
  }
  return false;
}

function evaluateStringishExpr(expr, consumedNodes) {
  const node = unwrapParens(expr);
  if (!node) return null;
  const direct = getStaticStringValue(node);
  if (direct !== null) return direct;

  if (node.type === "TemplateLiteral") {
    let text = node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? "";
    for (let i = 0; i < (node.expressions || []).length; i++) {
      const inner = evaluateStringishExpr(node.expressions[i], consumedNodes);
      if (inner !== null) {
        text += inner;
      } else {
        const nested = extractPathSegmentsFromExpr(node.expressions[i], consumedNodes);
        text += nested.length > 0 ? nested.join("/") : "__expr__";
      }
      text += node.quasis[i + 1]?.value?.cooked ?? node.quasis[i + 1]?.value?.raw ?? "";
    }
    return text;
  }

  if (node.type === "BinaryExpression" && node.operator === "+") {
    const parts = [];
    let hasLiteral = false;
    const collectPlus = current => {
      const unwrapped = unwrapParens(current);
      if (!unwrapped) return;
      if (unwrapped.type === "BinaryExpression" && unwrapped.operator === "+") {
        collectPlus(unwrapped.left);
        collectPlus(unwrapped.right);
        return;
      }
      const lit = evaluateStringishExpr(unwrapped, consumedNodes);
      if (lit !== null) {
        hasLiteral = true;
        parts.push(lit);
      } else {
        const nested = extractPathSegmentsFromExpr(unwrapped, consumedNodes);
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

function extractPathSegmentsFromExpr(expr, consumedNodes) {
  let node = unwrapParens(expr);
  if (node?.type === "ChainExpression") node = unwrapParens(node.expression);
  if (!node || isNonPathLiteralExpr(node)) return [];

  const str = evaluateStringishExpr(node, consumedNodes);
  if (str !== null) return [str];

  if (node.type === "CallExpression") {
    const callInfo = classifyStyleCssCall(node);
    if (callInfo && callInfo.kind === "pathJoin") {
      if (callInfo.bare && hasDisallowedBarePathArg(node.arguments)) {
        return [];
      }
      consumedNodes.push(node);
      return extractPathSegmentsFromArgs(node.arguments, consumedNodes);
    }
    if (isFileUrlToPathCall(node) && node.arguments?.length >= 1) {
      return extractPathSegmentsFromExpr(node.arguments[0], consumedNodes);
    }
    return [];
  }

  if (isUrlNewExpression(node)) {
    if (node.arguments && node.arguments.length >= 1) {
      consumedNodes.push(node);
      return extractPathSegmentsFromExpr(node.arguments[0], consumedNodes);
    }
    return [];
  }

  const member = getMemberAccess(node);
  if (member && (member.name === "pathname" || member.name === "href") && isUrlNewExpression(member.receiver)) {
    return extractPathSegmentsFromExpr(member.receiver, consumedNodes);
  }

  return [];
}

function extractPathSegmentsFromArgs(args, consumedNodes) {
  const segments = [];
  let hasRealSegment = false;
  for (const arg of args || []) {
    const extracted = extractPathSegmentsFromExpr(arg, consumedNodes);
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

  for (const item of normalized) {
    const clean = item.split(/[?#]/)[0];
    if (DIRECT_STYLE_CSS_TARGET_RE.test(clean)) return clean;
  }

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

function scanDirectStyleCssReadsAst(runtime, raw, filePath = "inline.mjs") {
  let directStyleCssReads = 0;
  if (!raw) {
    return {
      directStyleCssReads,
      importsNodeAssert: false,
      importsSafeAssertGuard: false,
      directBrowserLaunchCount: 0,
    };
  }

  const { program } = parseJsAst(runtime, filePath, raw, { lang: "js", sourceType: "module", preserveParens: true });
  const suppressedPathNodes = new Set();

  function recordHit(consumedNodes) {
    directStyleCssReads++;
    for (const inner of consumedNodes) {
      suppressedPathNodes.add(inner);
    }
  }

  let importsNodeAssert = false;
  let importsSafeAssertGuard = false;
  let directBrowserLaunchCount = 0;
  const assertLoaderAliases = collectAssertLoaderAliases(program);

  walkAst(program, (node, parent) => {
    if (node.type === "Literal" && typeof node.value === "string") {
      if (DIRECT_BROWSER_LAUNCH_RE.test(node.value)) {
        directBrowserLaunchCount++;
      }
    } else if (node.type === "TemplateElement") {
      const val = node.value?.cooked ?? node.value?.raw ?? "";
      if (DIRECT_BROWSER_LAUNCH_RE.test(val)) {
        directBrowserLaunchCount++;
      }
    }

    if (node.type === "ImportDeclaration" && node.source) {
      const spec = getConstantStringValue(node.source);
      if (isNodeAssertSpecifier(spec)) {
        importsNodeAssert = true;
      } else if (parent === program && node.importKind !== "type" && resolveSafeAssertGuardTarget(filePath, spec)) {
        importsSafeAssertGuard = true;
      }
    } else if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) {
      const spec = getConstantStringValue(node.source);
      if (isNodeAssertSpecifier(spec)) {
        importsNodeAssert = true;
      }
    } else if (node.type === "ImportExpression" && node.source) {
      const spec = getConstantStringValue(node.source);
      if (isNodeAssertSpecifier(spec)) {
        importsNodeAssert = true;
      }
    } else if (node.type === "CallExpression") {
      if (!importsNodeAssert && isNodeAssertLoadCall(node, assertLoaderAliases)) {
        importsNodeAssert = true;
      }
      if (!suppressedPathNodes.has(node)) {
        const callInfo = classifyStyleCssCall(node);
        if (callInfo) {
          if (callInfo.kind === "readFile") {
            for (const arg of node.arguments || []) {
              const consumed = [];
              const segments = extractPathSegmentsFromExpr(arg, consumed);
              const target = matchDirectStyleCssTarget(segments);
              if (target) {
                recordHit(consumed);
                break;
              }
            }
          } else if (callInfo.kind === "pathJoin") {
            if (!callInfo.bare || !hasDisallowedBarePathArg(node.arguments)) {
              const consumed = [];
              const segments = extractPathSegmentsFromArgs(node.arguments, consumed);
              const target = matchDirectStyleCssTarget(segments);
              if (target) {
                recordHit(consumed);
              }
            }
          }
        }
      }
    } else if (
      node.type === "NewExpression" &&
      !suppressedPathNodes.has(node) &&
      isUrlNewExpression(node) &&
      node.arguments &&
      node.arguments.length >= 2 &&
      isImportMetaUrlExpr(node.arguments[1])
    ) {
      const consumed = [];
      const segments = extractPathSegmentsFromExpr(node.arguments[0], consumed);
      const target = matchDirectStyleCssTarget(segments);
      if (target) {
        recordHit(consumed);
      }
    }
  });

  return {
    directStyleCssReads,
    importsNodeAssert,
    importsSafeAssertGuard,
    directBrowserLaunchCount,
  };
}

export function countTestHygieneDebt(source, options = {}) {
  const raw = String(source || "");
  const filePath = typeof options === "string" ? options : options.filePath || "inline.mjs";
  const tsPackageJson = typeof options === "object" && options ? options.tsPackageJson || "" : "";
  const runtime = requireTypeScript(tsPackageJson);

  let harnessSourceImports = 0;
  let vmContextCalls = 0;
  if (VM_DEBT_HINT_RE.test(raw)) {
    const stripped = stripJsComments(raw);
    harnessSourceImports = (stripped.match(HARNESS_SOURCE_IMPORT_RE) || []).length;
    vmContextCalls = (stripped.match(VM_CONTEXT_CALL_RE) || []).length;
  }

  const { directStyleCssReads, importsNodeAssert, importsSafeAssertGuard, directBrowserLaunchCount } = scanDirectStyleCssReadsAst(runtime, raw, filePath);
  return {
    harnessSourceImports,
    vmContextCalls,
    vmAndHarnessSourceCount: harnessSourceImports + vmContextCalls,
    directStyleCssReadCount: directStyleCssReads,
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

    const { vmAndHarnessSourceCount, directStyleCssReadCount, importsNodeAssert, importsSafeAssertGuard, directBrowserLaunchCount } = countTestHygieneDebt(
      source,
      { filePath: relPath, tsPackageJson },
    );

    if (!isSafetySelf && importsNodeAssert && !importsSafeAssertGuard) {
      errors.push(
        `${relPath}: 使用 node:assert 的脚本必须静态导入 scripts/harness-test-safety.mjs（或经由 scripts/harness-esm-loader.mjs 自动接入），以防 Node 22 myersDiff 触发 O(N²) 堆外 OOM`,
      );
    }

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
      const ceiling = Object.prototype.hasOwnProperty.call(cssReadCeilings, relPath) ? cssReadCeilings[relPath] : 0;
      if (ceiling === 0) {
        errors.push(
          `${relPath}: 禁止新增直接读取 style.css 或 styles/*.css 源码做文本/正则断言（检测到 ${directStyleCssReadCount} 处），请改用 scripts/harness-css-helper.mjs`,
        );
      } else if (directStyleCssReadCount > ceiling) {
        errors.push(
          `${relPath}: 直接读取 style.css 或 styles/*.css 源码计数超过棘轮上限（当前 ${directStyleCssReadCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-css-helper.mjs`,
        );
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
