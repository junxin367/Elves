// Harness 统一 JS/MJS 静态 AST 基础设施（适配 TypeScript 7.x 原生编译器 + oxc-parser Rust NAPI ESTree 解析器）。
// TypeScript 7.0 将编译器迁移至原生 Go 二进制（bin/tsc）并移除旧 JS Compiler API，
// 本模块将所有纯 JS 静态门禁统一收口至 oxc-parser，同时保留 TypeScript 存在性与 lib.*.d.ts / tsc 路径探测，
// 确保缺少必需依赖时继续硬失败、绝不静默跳过检查。

import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");

function resolveNativeTscBin(tsPkgDir) {
  const platformPkg = `@typescript/typescript-${process.platform}-${process.arch}`;
  const exeName = process.platform === "win32" ? "tsgo.exe" : "tsgo";
  const tscJs = join(tsPkgDir, "bin", "tsc");
  const candidates = [
    resolve(tsPkgDir, "..", platformPkg, "lib", exeName),
    resolve(DEFAULT_REPO_ROOT, "node_modules", platformPkg, "lib", exeName),
    resolve(DEFAULT_REPO_ROOT, "apps/elves-management/node_modules", platformPkg, "lib", exeName),
  ];
  for (const bin of candidates) {
    if (existsSync(bin)) {
      return { command: bin, prefixArgs: [], libDir: dirname(bin) };
    }
  }
  const libDir = existsSync(join(tsPkgDir, "lib", "lib.dom.d.ts")) ? join(tsPkgDir, "lib") : null;
  if (existsSync(tscJs)) {
    return { command: process.execPath, prefixArgs: [tscJs], libDir };
  }
  return { command: null, prefixArgs: [], libDir };
}

function resolveTypeScriptLibDir(tsPkgDir, fallbackLibDir = null) {
  if (fallbackLibDir && existsSync(join(fallbackLibDir, "lib.dom.d.ts"))) return fallbackLibDir;
  const platformPkg = `@typescript/typescript-${process.platform}-${process.arch}`;
  const candidates = [
    resolve(tsPkgDir, "..", platformPkg, "lib"),
    join(tsPkgDir, "lib"),
    resolve(DEFAULT_REPO_ROOT, "node_modules", platformPkg, "lib"),
    resolve(DEFAULT_REPO_ROOT, "node_modules/typescript/lib"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "lib.dom.d.ts"))) return dir;
  }
  return null;
}

/**
 * 加载 TypeScript 7 运行时元数据（version / tsc / libDir）与 oxc-parser。
 * 显式传入 packageJsonPath（如测试负例 missingTypeScriptPackage）时，以该路径解析 typescript，
 * 失败直接返回 null，绝不静默回退到宿主依赖。
 */
export function resolveHarnessAstRuntime(packageJsonPath) {
  let req;
  try {
    req = createRequire(packageJsonPath);
  } catch {
    return null;
  }
  let tsMod;
  let tsPkgJsonPath;
  try {
    tsMod = req("typescript");
    tsPkgJsonPath = req.resolve("typescript/package.json");
  } catch {
    return null;
  }
  let oxc = null;
  try {
    oxc = req("oxc-parser");
  } catch {
    try {
      oxc = createRequire(import.meta.url)("oxc-parser");
    } catch {
      return null;
    }
  }
  const tsPkgDir = dirname(tsPkgJsonPath);
  let version = typeof tsMod?.version === "string" ? tsMod.version : null;
  if (!version) {
    try {
      version = JSON.parse(readFileSync(tsPkgJsonPath, "utf8")).version || null;
    } catch {}
  }
  const tsc = resolveNativeTscBin(tsPkgDir);
  const libDir = resolveTypeScriptLibDir(tsPkgDir, tsc.libDir);
  return {
    isHarnessAstRuntime: true,
    version,
    tsPkgDir,
    libDir,
    tscCommand: tsc.command,
    tscPrefixArgs: tsc.prefixArgs,
    oxc,
  };
}

export function buildLineIndex(sourceText) {
  const starts = [0];
  for (let i = 0; i < sourceText.length; i++) {
    if (sourceText.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function lineOfOffset(lineStarts, offset) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

export function parseJsAst(runtimeOrOxc, fileName, sourceText, options = {}) {
  const oxc = runtimeOrOxc?.oxc || runtimeOrOxc;
  if (!oxc || typeof oxc.parseSync !== "function") {
    throw new Error("未找到 oxc-parser，无法解析 JS/MJS AST。");
  }
  const normalizedName = String(fileName || "inline.mjs");
  const text = String(sourceText ?? "");
  const result = oxc.parseSync(normalizedName, text, {
    lang: options.lang || "js",
    sourceType: options.sourceType || "module",
    preserveParens: options.preserveParens !== false,
  });
  const errors = result.errors || [];
  if (options.allowErrors !== true && errors.length > 0) {
    const first = errors[0];
    const detail = first?.message || String(first);
    throw new Error(`JS/MJS AST 解析失败（${normalizedName}）：${detail}`);
  }
  return {
    program: result.program,
    errors,
    sourceText: text,
    lineStarts: buildLineIndex(text),
  };
}

// 仅跳过纯标量/元数据键；严禁跳过 "value"（Property/MethodDefinition/PropertyDefinition/AccessorProperty 的子节点均挂在 value 上，
// 而 Literal.value 与 TemplateElement.value 不含字符串 type 字段，会在 walkAst 中自然跳过）。
const SKIP_WALK_KEYS = new Set([
  "type",
  "start",
  "end",
  "loc",
  "range",
  "raw",
  "name",
  "operator",
  "kind",
  "computed",
  "shorthand",
  "method",
  "async",
  "generator",
  "static",
  "optional",
  "prefix",
  "tail",
  "flags",
  "regex",
  "bigint",
  "sourceType",
  "hashbang",
  "directive",
]);

export function walkAst(node, visit, parent = null) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (visit(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (SKIP_WALK_KEYS.has(key)) continue;
    const child = node[key];
    if (!child || typeof child !== "object") continue;
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === "object" && typeof item.type === "string") {
          walkAst(item, visit, node);
        }
      }
    } else if (typeof child.type === "string") {
      walkAst(child, visit, node);
    }
  }
}

export function unwrapParens(node) {
  let current = node;
  while (current && current.type === "ParenthesizedExpression") {
    current = current.expression;
  }
  return current;
}

export function getStaticStringValue(node) {
  const cur = unwrapParens(node);
  if (!cur) return null;
  if (cur.type === "Literal" && typeof cur.value === "string") return cur.value;
  if (cur.type === "TemplateLiteral" && cur.expressions.length === 0 && cur.quasis.length === 1) {
    return cur.quasis[0]?.value?.cooked ?? cur.quasis[0]?.value?.raw ?? "";
  }
  return null;
}

export function getPropertyKeyName(keyNode, computed = false, allowIdentifier = true) {
  if (!keyNode) return null;
  if (!computed) {
    if (allowIdentifier && keyNode.type === "Identifier") return keyNode.name;
    if (keyNode.type === "Literal") {
      if (typeof keyNode.value === "string") return keyNode.value;
      if (typeof keyNode.value === "number") return String(keyNode.value);
    }
    return null;
  }
  const str = getStaticStringValue(keyNode);
  if (str !== null) return str;
  const unwrapped = unwrapParens(keyNode);
  if (unwrapped?.type === "Literal" && typeof unwrapped.value === "number") {
    return String(unwrapped.value);
  }
  return null;
}

export function collectPatternIdentifiers(pattern, out, restSibling = false) {
  if (!pattern || typeof pattern !== "object") return;
  switch (pattern.type) {
    case "Identifier":
      out.push(restSibling ? { ...pattern, isRestSibling: true } : pattern);
      return;
    case "RestElement":
      collectPatternIdentifiers(pattern.argument, out, false);
      return;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern.left, out, restSibling);
      return;
    case "ArrayPattern":
      for (const el of pattern.elements || []) {
        if (el) collectPatternIdentifiers(el, out, restSibling);
      }
      return;
    case "ObjectPattern": {
      const hasRest = (pattern.properties || []).some(p => p?.type === "RestElement");
      for (const prop of pattern.properties || []) {
        if (!prop) continue;
        if (prop.type === "RestElement") collectPatternIdentifiers(prop.argument, out, false);
        else if (prop.type === "Property") collectPatternIdentifiers(prop.value, out, hasRest || restSibling);
      }
      return;
    }
    default:
      return;
  }
}

export function isFunctionLikeNode(node) {
  return Boolean(node && (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"));
}

// ============================================================================
// 共享 TS / TSX AST 查询与模块语法剥离辅助（供测试套件复用，避免各文件重复定义）
// ============================================================================

let cachedOxcParser = null;
const parsedTsxFileCache = new Map();

export function getDefaultOxcParser() {
  if (!cachedOxcParser) {
    cachedOxcParser = createRequire(import.meta.url)("oxc-parser");
  }
  return cachedOxcParser;
}

function inferOxcLang(fileName) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "ts";
  if (lower.endsWith(".jsx")) return "jsx";
  return "js";
}

export function parseTsxSource(sourceText, fileName = "inline.tsx", options = {}) {
  const oxc = getDefaultOxcParser();
  const normalizedName = String(fileName || "inline.tsx");
  const text = String(sourceText ?? "");
  const result = oxc.parseSync(normalizedName, text, {
    lang: options.lang || inferOxcLang(normalizedName),
    sourceType: options.sourceType || "module",
    preserveParens: options.preserveParens !== false,
  });
  const errors = result.errors || [];
  if (options.allowErrors !== true && errors.length > 0) {
    const first = errors[0];
    throw new Error(`TS/TSX AST 解析失败（${normalizedName}）：${first?.message || String(first)}`);
  }
  return {
    program: result.program,
    comments: result.comments || [],
    errors,
    sourceText: text,
    lineStarts: buildLineIndex(text),
  };
}

export function parseTsxFile(filePath, options = {}) {
  const absPath = resolve(filePath);
  const st = statSync(absPath);
  const cacheKey = `${absPath}|${options.lang || ""}|${options.sourceType || "module"}|${options.preserveParens === false ? 0 : 1}|${options.allowErrors === true ? 1 : 0}`;
  const cached = parsedTsxFileCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.parsed;
  }
  const parsed = parseTsxSource(readFileSync(absPath, "utf8"), absPath, options);
  parsedTsxFileCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

export function unwrapTsExpr(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSInstantiationExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function findAstNodes(root, predicate) {
  const hits = [];
  walkAst(root, (node, parent) => {
    if (predicate(node, parent)) hits.push(node);
  });
  return hits;
}

export function hasAstNode(root, predicate) {
  let found = false;
  walkAst(root, (node, parent) => {
    if (found) return false;
    if (predicate(node, parent)) {
      found = true;
      return false;
    }
  });
  return found;
}

export function jsxNameOf(nameNode) {
  if (!nameNode) return "";
  if (nameNode.type === "JSXIdentifier") return nameNode.name || "";
  if (nameNode.type === "JSXMemberExpression") {
    return `${jsxNameOf(nameNode.object)}.${jsxNameOf(nameNode.property)}`;
  }
  if (nameNode.type === "JSXNamespacedName") {
    return `${jsxNameOf(nameNode.namespace)}:${jsxNameOf(nameNode.name)}`;
  }
  return "";
}

export function getJsxAttr(opening, attrName) {
  const attrs = opening?.attributes || [];
  for (const attr of attrs) {
    if (attr?.type === "JSXAttribute" && jsxNameOf(attr.name) === attrName) {
      return attr;
    }
  }
  return null;
}

export function getJsxStaticAttrText(opening, attrName) {
  const attr = getJsxAttr(opening, attrName);
  if (!attr) return null;
  if (!attr.value) return "";
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") return attr.value.value;
  if (attr.value.type === "JSXExpressionContainer") {
    return getStaticStringValue(unwrapTsExpr(attr.value.expression));
  }
  return null;
}

function isStaticFalsyExpr(node) {
  const cur = unwrapTsExpr(node);
  if (!cur) return true;
  if (cur.type === "Literal") {
    return cur.value === false || cur.value === null || cur.value === 0 || cur.value === "";
  }
  if (cur.type === "Identifier" && cur.name === "undefined") return true;
  if (cur.type === "UnaryExpression" && cur.operator === "void") return true;
  return false;
}

const CLASS_HELPER_NAMES = new Set(["cn", "clsx", "classNames", "classnames", "cx", "twMerge", "cva"]);
const CLASS_CHAIN_METHODS = new Set(["join", "concat", "filter", "map", "flat", "flatMap", "slice", "trim"]);

function isClassBuilderCallee(callee) {
  const cur = unwrapTsExpr(callee);
  if (!cur) return false;
  if (cur.type === "Identifier") {
    return CLASS_HELPER_NAMES.has(cur.name) || /(class|cls|cn|style)/i.test(cur.name);
  }
  if (cur.type === "MemberExpression") {
    const prop = getPropertyKeyName(cur.property, cur.computed, true);
    if (!prop) return false;
    return CLASS_HELPER_NAMES.has(prop) || CLASS_CHAIN_METHODS.has(prop) || /(class|cls|cn)/i.test(prop);
  }
  return false;
}

/**
 * 专门从 className / 类名组合表达式中提取可能渲染进 DOM class 列表的静态字符串：
 * - 跳过 `&&` / `??` 左侧条件表达式，避免把 `mode.includes("x") && "real-cls"` 的条件串误判为类名；
 * - 对对象字面量仅取非静态 falsy 的属性键，不采集 `prop.value` 里的布尔/比较值；
 * - 对函数调用仅追踪类名组合函数（如 `cn` / `clsx` / `twMerge`）与数组链式拼接（`[].filter().join(" ")`）。
 */
export function collectClassExprStrings(node, constMap = null, out = [], seenIds = null) {
  const cur = unwrapTsExpr(node);
  if (!cur) return out;
  if (cur.type === "Literal" && typeof cur.value === "string") {
    out.push(cur.value);
    return out;
  }
  if (cur.type === "TemplateLiteral") {
    for (const q of cur.quasis || []) {
      const text = q?.value?.cooked ?? q?.value?.raw ?? "";
      if (text) out.push(text);
    }
    for (const expr of cur.expressions || []) {
      collectClassExprStrings(expr, constMap, out, seenIds);
    }
    return out;
  }
  if (cur.type === "Identifier" && constMap?.has(cur.name)) {
    const visited = seenIds || new Set();
    if (!visited.has(cur.name)) {
      visited.add(cur.name);
      for (const s of constMap.get(cur.name)) out.push(s);
    }
    return out;
  }
  if (cur.type === "ConditionalExpression") {
    collectClassExprStrings(cur.consequent, constMap, out, seenIds);
    collectClassExprStrings(cur.alternate, constMap, out, seenIds);
    return out;
  }
  if (cur.type === "LogicalExpression") {
    if (cur.operator === "&&" || cur.operator === "??") {
      collectClassExprStrings(cur.right, constMap, out, seenIds);
    } else if (cur.operator === "||") {
      collectClassExprStrings(cur.left, constMap, out, seenIds);
      collectClassExprStrings(cur.right, constMap, out, seenIds);
    }
    return out;
  }
  if (cur.type === "BinaryExpression" && cur.operator === "+") {
    collectClassExprStrings(cur.left, constMap, out, seenIds);
    collectClassExprStrings(cur.right, constMap, out, seenIds);
    return out;
  }
  if (cur.type === "ArrayExpression") {
    for (const el of cur.elements || []) {
      collectClassExprStrings(el?.type === "SpreadElement" ? el.argument : el, constMap, out, seenIds);
    }
    return out;
  }
  if (cur.type === "ObjectExpression") {
    for (const prop of cur.properties || []) {
      if (prop?.type === "Property") {
        if (isStaticFalsyExpr(prop.value)) continue;
        const key = getPropertyKeyName(prop.key, prop.computed, true);
        if (key) out.push(key);
      } else if (prop?.type === "SpreadElement") {
        collectClassExprStrings(prop.argument, constMap, out, seenIds);
      }
    }
    return out;
  }
  if (cur.type === "CallExpression") {
    const callee = unwrapTsExpr(cur.callee);
    if (!isClassBuilderCallee(callee)) return out;
    if (callee?.type === "MemberExpression") {
      const prop = getPropertyKeyName(callee.property, callee.computed, true);
      if (prop && CLASS_CHAIN_METHODS.has(prop)) {
        collectClassExprStrings(callee.object, constMap, out, seenIds);
        if (prop === "concat") {
          for (const arg of cur.arguments || []) {
            collectClassExprStrings(arg?.type === "SpreadElement" ? arg.argument : arg, constMap, out, seenIds);
          }
        }
        return out;
      }
    }
    for (const arg of cur.arguments || []) {
      collectClassExprStrings(arg?.type === "SpreadElement" ? arg.argument : arg, constMap, out, seenIds);
    }
  }
  return out;
}

const STATIC_STRING_EXPR_TYPES = new Set([
  "Literal",
  "TemplateLiteral",
  "Identifier",
  "ConditionalExpression",
  "LogicalExpression",
  "BinaryExpression",
  "ArrayExpression",
  "ObjectExpression",
  "CallExpression",
  "JSXText",
  "JSXExpressionContainer",
]);

export function collectStaticStrings(node, constMap = null, out = [], seenIds = null) {
  const cur = unwrapTsExpr(node);
  if (!cur) return out;
  if (cur.type === "Literal" && typeof cur.value === "string") {
    out.push(cur.value);
    return out;
  }
  if (cur.type === "JSXText") {
    const text = String(cur.value ?? "").trim();
    if (text) out.push(text);
    return out;
  }
  if (cur.type === "JSXExpressionContainer") {
    collectStaticStrings(cur.expression, constMap, out, seenIds);
    return out;
  }
  if (cur.type === "TemplateLiteral") {
    for (const q of cur.quasis || []) {
      const text = q?.value?.cooked ?? q?.value?.raw ?? "";
      if (text) out.push(text);
    }
    for (const expr of cur.expressions || []) {
      collectStaticStrings(expr, constMap, out, seenIds);
    }
    return out;
  }
  if (cur.type === "Identifier" && constMap?.has(cur.name)) {
    const visited = seenIds || new Set();
    if (!visited.has(cur.name)) {
      visited.add(cur.name);
      for (const s of constMap.get(cur.name)) out.push(s);
    }
    return out;
  }
  if (cur.type === "ConditionalExpression") {
    collectStaticStrings(cur.consequent, constMap, out, seenIds);
    collectStaticStrings(cur.alternate, constMap, out, seenIds);
    return out;
  }
  if (cur.type === "LogicalExpression" || (cur.type === "BinaryExpression" && cur.operator === "+")) {
    collectStaticStrings(cur.left, constMap, out, seenIds);
    collectStaticStrings(cur.right, constMap, out, seenIds);
    return out;
  }
  if (cur.type === "ArrayExpression") {
    for (const el of cur.elements || []) {
      collectStaticStrings(el?.type === "SpreadElement" ? el.argument : el, constMap, out, seenIds);
    }
    return out;
  }
  if (cur.type === "ObjectExpression") {
    for (const prop of cur.properties || []) {
      if (prop?.type === "Property") {
        const key = getPropertyKeyName(prop.key, prop.computed, true);
        if (key) out.push(key);
        collectStaticStrings(prop.value, constMap, out, seenIds);
      } else if (prop?.type === "SpreadElement") {
        collectStaticStrings(prop.argument, constMap, out, seenIds);
      }
    }
    return out;
  }
  if (cur.type === "CallExpression") {
    for (const arg of cur.arguments || []) {
      collectStaticStrings(arg?.type === "SpreadElement" ? arg.argument : arg, constMap, out, seenIds);
    }
    return out;
  }
  // 当传入 Program、语句块、函数声明或 JSXElement 等容器节点时，向下全树遍历所有字面量、模板静态段与 JSXText，
  // 杜绝调用方传入 ast.program 静默返回空数组导致否定断言假绿。
  if (!STATIC_STRING_EXPR_TYPES.has(cur.type)) {
    walkAst(cur, child => {
      if (child.type === "Literal" && typeof child.value === "string") {
        out.push(child.value);
      } else if (child.type === "TemplateLiteral") {
        for (const q of child.quasis || []) {
          const text = q?.value?.cooked ?? q?.value?.raw ?? "";
          if (text) out.push(text);
        }
      } else if (child.type === "JSXText") {
        const text = String(child.value ?? "").trim();
        if (text) out.push(text);
      }
    });
  }
  return out;
}

export function collectTopLevelConstStrings(program) {
  const declarators = [];
  for (const stmt of program?.body || []) {
    const varDecl =
      stmt?.type === "VariableDeclaration"
        ? stmt
        : stmt?.type === "ExportNamedDeclaration" && stmt.declaration?.type === "VariableDeclaration"
          ? stmt.declaration
          : null;
    if (!varDecl) continue;
    for (const decl of varDecl.declarations || []) {
      if (decl?.type === "VariableDeclarator" && decl.id?.type === "Identifier" && decl.init) {
        declarators.push(decl);
      }
    }
  }
  const map = new Map();
  // 仅限模块顶层声明，杜绝内层函数同名局部变量覆盖；多轮不动点收敛以解析顶层常量前向引用。
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const decl of declarators) {
      const strings = collectClassExprStrings(decl.init, map, [], new Set([decl.id.name]));
      if (strings.length === 0) continue;
      const prev = map.get(decl.id.name);
      if (!prev || prev.length !== strings.length || prev.some((v, idx) => v !== strings[idx])) {
        map.set(decl.id.name, strings);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return map;
}

export function classTokensFromText(text) {
  return String(text || "")
    .split(/\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

export function getJsxClassTokens(opening, constMap = null) {
  const tokens = new Set();
  const attr = getJsxAttr(opening, "className") || getJsxAttr(opening, "class");
  if (!attr?.value) return tokens;
  const strings =
    attr.value.type === "Literal" && typeof attr.value.value === "string"
      ? [attr.value.value]
      : attr.value.type === "JSXExpressionContainer"
        ? collectClassExprStrings(attr.value.expression, constMap, [])
        : [];
  for (const s of strings) {
    for (const tok of classTokensFromText(s)) tokens.add(tok);
  }
  return tokens;
}

export function findJsxOpenings(root, tagPredicate = null) {
  return findAstNodes(root, node => {
    if (node.type !== "JSXOpeningElement") return false;
    if (!tagPredicate) return true;
    const name = jsxNameOf(node.name);
    return typeof tagPredicate === "string" ? name === tagPredicate : Boolean(tagPredicate(name, node));
  });
}

export function getMemberPath(node) {
  const cur = unwrapTsExpr(node);
  if (!cur) return null;
  if (cur.type === "Identifier") return cur.name;
  if (cur.type === "ThisExpression") return "this";
  if (cur.type === "ChainExpression") return getMemberPath(cur.expression);
  if (cur.type === "MemberExpression") {
    const obj = getMemberPath(cur.object);
    const prop = getPropertyKeyName(cur.property, cur.computed, true);
    if (obj && prop) return `${obj}.${prop}`;
  }
  return null;
}

export function findCalls(root, calleePredicate = null) {
  return findAstNodes(root, node => {
    if (node.type !== "CallExpression") return false;
    if (!calleePredicate) return true;
    const path = getMemberPath(node.callee);
    return typeof calleePredicate === "string" ? path === calleePredicate : Boolean(calleePredicate(path, node));
  });
}

export function getObjProp(objExpr, propName) {
  const cur = unwrapTsExpr(objExpr);
  if (!cur || cur.type !== "ObjectExpression") return null;
  for (const prop of cur.properties || []) {
    if (prop?.type === "Property" && getPropertyKeyName(prop.key, prop.computed, true) === propName) {
      return prop;
    }
  }
  return null;
}

export function getImportSources(program) {
  const out = [];
  for (const stmt of program?.body || []) {
    if (stmt?.type === "ImportDeclaration" && typeof stmt.source?.value === "string") {
      out.push(stmt.source.value);
    }
  }
  return out;
}

export function getExportedNames(program) {
  const names = new Set();
  for (const stmt of program?.body || []) {
    if (stmt?.type === "ExportDefaultDeclaration") {
      names.add("default");
    } else if (stmt?.type === "ExportAllDeclaration") {
      const expName = stmt.exported?.name ?? stmt.exported?.value;
      if (expName) names.add(expName);
    } else if (stmt?.type === "ExportNamedDeclaration") {
      if (stmt.declaration) {
        if (stmt.declaration.id?.name) names.add(stmt.declaration.id.name);
        for (const decl of stmt.declaration.declarations || []) {
          const bound = [];
          collectPatternIdentifiers(decl?.id, bound);
          for (const id of bound) {
            if (id?.name) names.add(id.name);
          }
        }
      }
      for (const spec of stmt.specifiers || []) {
        const expName = spec?.exported?.name ?? spec?.exported?.value;
        if (expName) names.add(expName);
      }
    }
  }
  return names;
}

export function stripCommentsWithOxc(sourceText, fileName = "inline.tsx") {
  const { comments, sourceText: text } = parseTsxSource(sourceText, fileName, { allowErrors: true });
  if (!comments.length) return text;
  const sorted = [...comments].sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  for (const c of sorted) {
    if (c.start < pos) continue;
    out += text.slice(pos, c.start);
    out += text.slice(c.start, c.end).replace(/[^\n]/g, " ");
    pos = c.end;
  }
  return out + text.slice(pos);
}

const TS_TYPE_ONLY_DECL_TYPES = new Set(["TSTypeAliasDeclaration", "TSInterfaceDeclaration"]);

export function stripModuleSyntaxWithAst(sourceText, fileName = "inline.tsx") {
  const { program, sourceText: text } = parseTsxSource(sourceText, fileName);
  const edits = [];
  const exported = new Map();
  let defaultExpr = null;

  for (const stmt of program.body || []) {
    if (stmt.type === "ImportDeclaration" || stmt.type === "ExportAllDeclaration") {
      edits.push({ start: stmt.start, end: stmt.end, replacement: "" });
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.exportKind === "type" || (stmt.declaration && TS_TYPE_ONLY_DECL_TYPES.has(stmt.declaration.type))) {
        edits.push({ start: stmt.start, end: stmt.end, replacement: "" });
        continue;
      }
      if (stmt.declaration) {
        edits.push({ start: stmt.start, end: stmt.declaration.start, replacement: "" });
        if (stmt.declaration.id?.name) exported.set(stmt.declaration.id.name, stmt.declaration.id.name);
        for (const decl of stmt.declaration.declarations || []) {
          const bound = [];
          collectPatternIdentifiers(decl?.id, bound);
          for (const id of bound) {
            if (id?.name) exported.set(id.name, id.name);
          }
        }
      } else {
        edits.push({ start: stmt.start, end: stmt.end, replacement: "" });
        if (!stmt.source) {
          for (const spec of stmt.specifiers || []) {
            if (spec?.exportKind === "type") continue;
            const local = spec?.local?.name;
            const exp = spec?.exported?.name ?? spec?.exported?.value;
            if (local && exp) exported.set(exp, local);
          }
        }
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if ((decl?.type === "FunctionDeclaration" || decl?.type === "ClassDeclaration") && decl.id?.name) {
        edits.push({ start: stmt.start, end: decl.start, replacement: "" });
        exported.set("default", decl.id.name);
        defaultExpr = decl.id.name;
      } else if (decl) {
        edits.push({ start: stmt.start, end: decl.start, replacement: "const __elvesDefaultExport = " });
        // 匿名函数/类声明改写为 const 赋值表达式时补尾分号，避免后接 `(` / `[` 语句时触发 ASI 连体调用。
        if (!text.slice(stmt.start, stmt.end).trimEnd().endsWith(";")) {
          edits.push({ start: stmt.end, end: stmt.end, replacement: ";" });
        }
        exported.set("default", "__elvesDefaultExport");
        defaultExpr = "__elvesDefaultExport";
      }
    }
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let code = "";
  let pos = 0;
  for (const ed of edits) {
    if (ed.start < pos) continue;
    code += text.slice(pos, ed.start) + ed.replacement;
    pos = ed.end;
  }
  code += text.slice(pos);
  return { code, exported, defaultExpr };
}

// ============================================================================
// 单遍词法级 Rust / Java 去注释、字面量掩码与大括号切块工具（O(N)，无奇偶反转或字面量截断）
// ============================================================================

function maskPreservingNewlines(segment) {
  return segment.replace(/[^\n]/g, " ");
}

function isRustCharLiteralAt(src, i) {
  if (src[i] !== "'") return -1;
  const n = src.length;
  if (i + 1 >= n || src[i + 1] === "'" || src[i + 1] === "\n" || src[i + 1] === "\r") return -1;
  if (src[i + 1] === "\\") {
    let j = i + 2;
    while (j < n && src[j] !== "'" && src[j] !== "\n" && src[j] !== "\r") {
      if (src[j] === "\\") j += 2;
      else j += 1;
      if (j - i > 16) return -1;
    }
    return j < n && src[j] === "'" ? j + 1 : -1;
  }
  if (i + 2 < n && src[i + 2] === "'") return i + 3;
  // 代理对（4 字节 UTF-16 字符字面量）
  const code = src.charCodeAt(i + 1);
  if (code >= 0xd800 && code <= 0xdbff && i + 3 < n && src[i + 3] === "'") return i + 4;
  return -1;
}

function matchRustRawStringEnd(src, i) {
  const n = src.length;
  let k = i;
  if (src[k] === "b" && src[k + 1] === "r") k += 2;
  else if (src[k] === "c" && src[k + 1] === "r") k += 2;
  else if (src[k] === "r") k += 1;
  else return -1;
  // 避免把标识符后缀（如 var"..."）误判为原始字符串
  if (i > 0 && /[A-Za-z0-9_$]/.test(src[i - 1])) return -1;
  let hashes = 0;
  while (k < n && src[k] === "#") {
    hashes += 1;
    k += 1;
  }
  if (k >= n || src[k] !== '"') return -1;
  k += 1;
  const closeToken = `"${"#".repeat(hashes)}`;
  const closeIdx = src.indexOf(closeToken, k);
  return closeIdx < 0 ? n : closeIdx + closeToken.length;
}

/**
 * 单遍扫描 Rust 源码，移除行注释与嵌套块注释。
 * 当 `maskLiterals: true` 时，同步将字符串、原始字符串与字符字面量内部字符掩码为空格（保留引号与换行、总长度不变），
 * 供大括号深度切块使用，彻底杜绝字面量内含 `}` / `{` 导致提前截断。
 */
export function stripRustComments(sourceText, { maskLiterals = false } = {}) {
  const src = String(sourceText ?? "");
  const n = src.length;
  const parts = [];
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      parts.push(" ".repeat(i - start));
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      parts.push(maskPreservingNewlines(src.slice(start, i)));
      continue;
    }
    const rawEnd = matchRustRawStringEnd(src, i);
    if (rawEnd > i) {
      const seg = src.slice(i, rawEnd);
      parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
      i = rawEnd;
      continue;
    }
    if ((ch === "b" || ch === "c") && next === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      const start = i;
      i += 2;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      const seg = src.slice(start, i);
      parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      const seg = src.slice(start, i);
      parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
      continue;
    }
    if (ch === "b" && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      const charEnd = isRustCharLiteralAt(src, i + 1);
      if (charEnd > i + 1) {
        const seg = src.slice(i, charEnd);
        parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
        i = charEnd;
        continue;
      }
    }
    if (ch === "'") {
      const charEnd = isRustCharLiteralAt(src, i);
      if (charEnd > i) {
        const seg = src.slice(i, charEnd);
        parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
        i = charEnd;
        continue;
      }
    }
    parts.push(ch);
    i += 1;
  }
  return parts.join("");
}

/**
 * 线性 O(N) Rust 代码空白/标点压缩器：完整保留字符串/原始字符串/字符字面量原样，仅压缩注释外的代码空白与标点，
 * 避免前瞻引号计数在遇 `\"`、`'"'`、`r#"..."#` 时发生全文件引号奇偶翻转与 O(N²) 退化。
 */
export function compactRustCode(sourceText) {
  const src = String(sourceText ?? "");
  const n = src.length;
  const tokens = [];
  let codeStart = 0;
  const flushCode = end => {
    if (end <= codeStart) return;
    tokens.push({ kind: "code", text: src.slice(codeStart, end) });
  };
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      flushCode(i);
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      tokens.push({ kind: "code", text: " " });
      codeStart = i;
      continue;
    }
    if (ch === "/" && next === "*") {
      flushCode(i);
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      tokens.push({ kind: "code", text: " " });
      codeStart = i;
      continue;
    }
    const rawEnd = matchRustRawStringEnd(src, i);
    if (rawEnd > i) {
      flushCode(i);
      tokens.push({ kind: "lit", text: src.slice(i, rawEnd) });
      i = rawEnd;
      codeStart = i;
      continue;
    }
    if ((ch === "b" || ch === "c") && next === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      flushCode(i);
      const start = i;
      i += 2;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      tokens.push({ kind: "lit", text: src.slice(start, i) });
      codeStart = i;
      continue;
    }
    if (ch === '"') {
      flushCode(i);
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      tokens.push({ kind: "lit", text: src.slice(start, i) });
      codeStart = i;
      continue;
    }
    if (ch === "b" && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      const charEnd = isRustCharLiteralAt(src, i + 1);
      if (charEnd > i + 1) {
        flushCode(i);
        tokens.push({ kind: "lit", text: src.slice(i, charEnd) });
        i = charEnd;
        codeStart = i;
        continue;
      }
    }
    if (ch === "'") {
      const charEnd = isRustCharLiteralAt(src, i);
      if (charEnd > i) {
        flushCode(i);
        tokens.push({ kind: "lit", text: src.slice(i, charEnd) });
        i = charEnd;
        codeStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushCode(n);

  const out = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.kind === "lit") {
      out.push(tok.text);
      continue;
    }
    let chunk = tok.text.replace(/\s+/g, " ").replace(/\s*([:,{}()\[\];])\s*/g, "$1");
    // 消除字面量紧邻标点之间的残留空格（例如 `"method" : "foo"` -> `"method":"foo"`）
    if (idx > 0 && tokens[idx - 1].kind === "lit" && /^ [:,{}()\[\];]/.test(chunk)) {
      chunk = chunk.slice(1);
    }
    if (idx + 1 < tokens.length && tokens[idx + 1].kind === "lit" && /[:,{}()\[\];] $/.test(chunk)) {
      chunk = chunk.slice(0, -1);
    }
    out.push(chunk);
  }
  return out.join("");
}

/**
 * 单遍扫描 Java 源码，移除行注释与块注释。
 * 当 `maskLiterals: true` 时，同步将文本块 `"""..."""`、字符串与字符字面量掩码为空格（总长度与行号不变）。
 */
export function stripJavaComments(sourceText, { maskLiterals = false } = {}) {
  const src = String(sourceText ?? "");
  const n = src.length;
  const parts = [];
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      parts.push(" ".repeat(i - start));
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      parts.push(maskPreservingNewlines(src.slice(start, i)));
      continue;
    }
    if (ch === '"' && next === '"' && src[i + 2] === '"') {
      const start = i;
      i += 3;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
          i += 3;
          break;
        } else i += 1;
      }
      const seg = src.slice(start, i);
      parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === quote) {
          i += 1;
          break;
        } else i += 1;
      }
      const seg = src.slice(start, i);
      parts.push(maskLiterals ? maskPreservingNewlines(seg) : seg);
      continue;
    }
    parts.push(ch);
    i += 1;
  }
  return parts.join("");
}

/**
 * 借助等长掩码串（已去注释并掩码字面量内的 `{`/`}`）定位与 `openBraceIndex` 匹配的闭合大括号块，
 * 返回 `{ body, endIndex }`，其中 `body` 从原始无注释源码 `cleanSrc` 切片，保留字面量用于业务语义断言。
 */
export function extractBalancedBraceBlock(cleanSrc, maskedSrc, openBraceIndex) {
  if (openBraceIndex < 0 || maskedSrc[openBraceIndex] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIndex; i < maskedSrc.length; i++) {
    if (maskedSrc[i] === "{") depth += 1;
    else if (maskedSrc[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: cleanSrc.slice(openBraceIndex, i + 1),
          maskedBody: maskedSrc.slice(openBraceIndex, i + 1),
          endIndex: i + 1,
        };
      }
    }
  }
  return null;
}
