// Harness 统一 JS/MJS 静态 AST 基础设施（适配 TypeScript 7.x 原生编译器 + oxc-parser Rust NAPI ESTree 解析器）。
// TypeScript 7.0 将编译器迁移至原生 Go 二进制（bin/tsc）并移除旧 JS Compiler API，
// 本模块将所有纯 JS 静态门禁统一收口至 oxc-parser，同时保留 TypeScript 存在性与 lib.*.d.ts / tsc 路径探测，
// 确保缺少必需依赖时继续硬失败、绝不静默跳过检查。

import { existsSync, readFileSync } from "node:fs";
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
