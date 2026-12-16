/**
 * 前端 TS/TSX 生产函数长度棘轮门禁模块（执行提示词第 8 节第 2 条）。
 *
 * 统计口径：
 * - 扫描 `apps/elves-workspace/src` 与 `packages/elves-ui/src` 下所有 `.ts` / `.tsx` 生产源码（排除 `.d.ts`）；
 * - 使用 `oxc-parser` 解析真实 TS/TSX AST，统计所有 `FunctionDeclaration`、`FunctionExpression`、
 *   `ArrowFunctionExpression`、`MethodDefinition` 的起止行跨度（`endLine - startLine + 1 >= 300`）；
 * - 返回超过 300 行的函数清单与总数，作为 `tsFunctionsGte300` 棘轮门禁（只降不升）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { buildLineIndex, lineOfOffset, resolveHarnessAstRuntime } from "./harness-ast.mjs";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");

const TS_PROD_ROOTS = Object.freeze(["apps/elves-workspace/src", "packages/elves-ui/src"]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectTsProdFiles(repoRoot) {
  const out = [];
  for (const relRoot of TS_PROD_ROOTS) {
    const absRoot = join(repoRoot, relRoot);
    if (!existsSync(absRoot)) continue;
    const stack = [absRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          stack.push(join(dir, entry.name));
        } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
          const absPath = join(dir, entry.name);
          out.push({
            absPath,
            relPath: relative(repoRoot, absPath).replaceAll("\\", "/"),
          });
        }
      }
    }
  }
  return out.sort((a, b) => compareAscii(a.relPath, b.relPath));
}

function resolveFunctionName(node, parent) {
  if (node?.id?.name) return node.id.name;
  if (parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier") return parent.id.name;
  if (parent?.type === "Property" && parent.key?.type === "Identifier") return parent.key.name;
  if (parent?.type === "MethodDefinition" && parent.key?.type === "Identifier") return parent.key.name;
  if (parent?.type === "CallExpression" && parent.callee?.type === "Identifier") {
    return `${parent.callee.name}(anonymous)`;
  }
  return "<anonymous>";
}

export function measureTsFunctionsInSource(runtime, relPath, sourceText, minLines = 300) {
  const oxc = runtime?.oxc || runtime;
  const parsed = oxc.parseSync(relPath, sourceText, {
    lang: relPath.endsWith(".tsx") ? "tsx" : "ts",
    sourceType: "module",
  });
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    throw new Error(`TS/TSX AST 解析失败（${relPath}）：${parsed.errors[0]?.message || String(parsed.errors[0])}`);
  }
  const program = parsed.program;
  const lineStarts = buildLineIndex(sourceText);
  const hits = [];

  const visit = (node, parent) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      const start = typeof node.start === "number" ? node.start : 0;
      const end = typeof node.end === "number" ? node.end : start;
      const startLine = lineOfOffset(lineStarts, start);
      const endLine = lineOfOffset(lineStarts, Math.max(start, end - 1));
      const lines = endLine - startLine + 1;
      if (lines >= minLines) {
        const name = resolveFunctionName(node, parent);
        hits.push({
          id: `${relPath}::${name}`,
          file: relPath,
          name,
          startLine,
          endLine,
          lines,
        });
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && typeof item.type === "string") visit(item, node);
        }
      } else if (value && typeof value === "object" && typeof value.type === "string") {
        visit(value, node);
      }
    }
  };

  visit(program, null);
  return hits;
}

export function collectTsFunctionsGte300(repoRoot, options = {}) {
  const root = resolve(repoRoot);
  const files = collectTsProdFiles(root);
  if (files.length === 0) {
    return { count: 0, functions: [] };
  }
  const pkgCandidates = [
    options.packageJsonPath,
    join(root, "apps/elves-management/package.json"),
    join(MAIN_REPO_ROOT, "apps/elves-management/package.json"),
  ].filter(Boolean);
  let runtime = null;
  for (const pkgPath of pkgCandidates) {
    if (!existsSync(pkgPath)) continue;
    runtime = resolveHarnessAstRuntime(pkgPath);
    if (runtime) break;
  }
  if (!runtime) {
    return { count: 0, functions: [], toolError: "未找到 oxc-parser，无法统计 TS/TSX 函数长度" };
  }
  const functions = [];
  for (const file of files) {
    const src = readFileSync(file.absPath, "utf8");
    const hits = measureTsFunctionsInSource(runtime, file.relPath, src, 300);
    functions.push(...hits);
  }
  functions.sort((a, b) => compareAscii(a.id, b.id) || a.startLine - b.startLine);
  return { count: functions.length, functions };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("arch-ratchets-ts-fn.mjs")) {
  const result = collectTsFunctionsGte300(process.cwd());
  console.log(`tsFunctionsGte300: ${result.count}`);
  for (const fn of result.functions) {
    console.log(`  ${fn.lines}L ${fn.id}:${fn.startLine}-${fn.endLine}`);
  }
}
