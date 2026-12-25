/**
 * Elves 工作区 Store Hook 与模块依赖防回归静态校验（由 build-workspace.mjs 与 check-harness-assets.mjs 共用）：
 * 1. 禁止在 apps/elves-workspace/src 生产代码中以 `workspaceStores.<store>(...)` 成员表达式调用 Zustand Hook，
 *    防止 React Compiler 1.0 将非 `use*` 成员调用误包进条件缓存分支，导致二次渲染触发 React #310 白屏；
 * 2. 禁止 `apps/elves-workspace/src/stores/*.ts` 子模块直接或间接值依赖 `stores/index.ts`（或 store 之间形成值依赖环），
 *    防止 ESM TDZ 与单文件打包下 `workspaceStores.receipt` 等字段初始化为 `undefined`；
 * 3. 校验生产构建产物 chunk 中不存在被 React Compiler 条件缓存分支包裹的 Store Hook 成员调用。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";

export const WORKSPACE_STORE_HOOK_MEMBERS = new Set(["theme", "session", "sidebar", "overlay", "threadLive", "receipt"]);

function walkWorkspaceTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkWorkspaceTsFiles(fullPath, out);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

function lineNumberAtOffset(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function resolveRelativeTsModule(fromFile, specifier) {
  if (!specifier || !specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

/**
 * 扫描单个 TS/TSX 源码，找出所有 `workspaceStores.<store>(...)` 成员表达式直接调用（不含 `.getState()` / `.subscribe()` 等属性访问）。
 */
export function findMemberStoreHookCallsInSource(source, filePath) {
  const parsed = parseSync(filePath, source, { sourceType: "module" });
  const hits = [];
  if (parsed.errors.length > 0) {
    hits.push({
      file: filePath,
      line: 1,
      member: "<parse-error>",
      message: `${filePath}: AST 解析失败：${parsed.errors[0].message}`,
    });
    return hits;
  }

  const stack = [parsed.program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;

    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.object?.type === "Identifier" &&
      node.callee.object.name === "workspaceStores" &&
      node.callee.property?.type === "Identifier" &&
      WORKSPACE_STORE_HOOK_MEMBERS.has(node.callee.property.name)
    ) {
      const prop = node.callee.property.name;
      const line = lineNumberAtOffset(source, node.start ?? 0);
      hits.push({
        file: filePath,
        line,
        member: prop,
        message: `${filePath}:${line} 禁止以 workspaceStores.${prop}(...) 成员表达式调用 Store Hook，请直接从对应 stores/* 子模块导入并调用 use*Store(...)（防止 React Compiler 误缓存引发 React #310 白屏）。`,
      });
    }

    for (const key of Object.keys(node)) {
      const val = node[key];
      if (!val || typeof val !== "object") continue;
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === "object" && typeof child.type === "string") {
            stack.push(child);
          }
        }
      } else if (typeof val.type === "string") {
        stack.push(val);
      }
    }
  }
  hits.sort((a, b) => a.line - b.line);
  return hits;
}

/**
 * 从单份 TS/TSX 源码中提取所有静态值导入/重导出 specifier（精确跳过 `import type` 与纯 type specifier）。
 */
export function extractRuntimeRelativeImportSpecifiers(source, filePath) {
  const parsed = parseSync(filePath, source, { sourceType: "module" });
  if (parsed.errors.length > 0) return [];

  const specs = new Set();
  for (const stmt of parsed.program.body) {
    if (stmt.type === "ImportDeclaration") {
      if (stmt.importKind === "type") continue;
      const hasRuntimeSpecifier = !Array.isArray(stmt.specifiers) || stmt.specifiers.length === 0 || stmt.specifiers.some(sp => sp.importKind !== "type");
      if (hasRuntimeSpecifier && typeof stmt.source?.value === "string" && stmt.source.value.startsWith(".")) {
        specs.add(stmt.source.value);
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exportKind === "type") continue;
      if (typeof stmt.source?.value === "string" && stmt.source.value.startsWith(".")) {
        specs.add(stmt.source.value);
      }
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
      if (stmt.exportKind === "type") continue;
      const hasRuntimeSpecifier = !Array.isArray(stmt.specifiers) || stmt.specifiers.length === 0 || stmt.specifiers.some(sp => sp.exportKind !== "type");
      if (hasRuntimeSpecifier && typeof stmt.source.value === "string" && stmt.source.value.startsWith(".")) {
        specs.add(stmt.source.value);
      }
    }
  }
  return [...specs];
}

/**
 * 给定模块值依赖邻接表（Map<string, string[]>），检查 `stores/*.ts` 是否存在到达 `stores/index.ts` 的回边或 store 间循环值依赖。
 */
export function findStoreValueCyclesInGraph(depGraph, storeIndexKey, storeEntryKeys) {
  const cycles = [];

  for (const startKey of storeEntryKeys) {
    if (startKey === storeIndexKey) continue;
    // BFS 查找从单个 store 出发回到 stores/index.ts 或回到自身的最短值依赖环路
    const queue = [[startKey]];
    const visited = new Set([startKey]);
    let foundBarrelPath = null;
    let foundSelfCycle = null;

    while (queue.length > 0 && (!foundBarrelPath || !foundSelfCycle)) {
      const pathNodes = queue.shift();
      const tail = pathNodes[pathNodes.length - 1];
      const nextDeps = depGraph.get(tail) ?? [];
      for (const next of nextDeps) {
        if (next === storeIndexKey && !foundBarrelPath) {
          foundBarrelPath = [...pathNodes, next];
          continue;
        }
        if (next === startKey && pathNodes.length > 1 && !foundSelfCycle) {
          foundSelfCycle = [...pathNodes, next];
          continue;
        }
        if (!visited.has(next)) {
          visited.add(next);
          queue.push([...pathNodes, next]);
        }
      }
    }

    if (foundBarrelPath) {
      cycles.push({
        kind: "store-to-barrel",
        path: foundBarrelPath,
        message: `检测到 Store 模块值依赖回指 barrel（易导致 TDZ 或 workspaceStores 字段初始化为 undefined）：${foundBarrelPath.join(" -> ")}`,
      });
    }
    if (foundSelfCycle) {
      cycles.push({
        kind: "store-self-cycle",
        path: foundSelfCycle,
        message: `检测到 Store 模块循环值依赖：${foundSelfCycle.join(" -> ")}`,
      });
    }
  }

  return cycles;
}

/**
 * 校验生产构建后的 JS chunk 不存在被 React Compiler 缓存条件分支包裹的 Store Hook 成员调用。
 */
export function findConditionalStoreHooksInBuiltChunk(code, relPath) {
  const patterns = [
    /[A-Za-z_$][\w$]*\[\d+\]\s*[!=]==[^?]*\?\s*\([^;{}]*?\.(receipt|threadLive|sidebar|session|overlay|theme)\(/g,
    /[A-Za-z_$][\w$]*\[\d+\]\s*===[^:]*:\s*\([^;{}]*?\.(receipt|threadLive|sidebar|session|overlay|theme)\(/g,
  ];
  const errors = [];
  for (const re of patterns) {
    let match = re.exec(code);
    while (match !== null) {
      errors.push(`${relPath}: 生产产物存在被 React Compiler 条件缓存分支包裹的 Store Hook 成员调用（可能导致 React #310 白屏）：${match[0].slice(0, 140)}`);
      match = re.exec(code);
    }
  }
  return errors;
}

/**
 * 执行完整工作区 Store 不变量静态校验，返回 `{ errors, checkedFiles }`。
 */
export function checkWorkspaceStoreInvariants(repoRoot) {
  const srcRoot = resolve(repoRoot, "apps/elves-workspace/src");
  const files = walkWorkspaceTsFiles(srcRoot);
  const errors = [];
  const depGraph = new Map();
  const storeEntryKeys = [];
  const storeIndexKey = "stores/index.ts";

  for (const absFile of files) {
    const relKey = relative(srcRoot, absFile).replaceAll("\\", "/");
    const relFromRepo = relative(repoRoot, absFile).replaceAll("\\", "/");
    const source = readFileSync(absFile, "utf8");

    for (const hit of findMemberStoreHookCallsInSource(source, relFromRepo)) {
      errors.push(hit.message);
    }

    const specs = extractRuntimeRelativeImportSpecifiers(source, absFile);
    const resolvedDeps = [];
    for (const spec of specs) {
      const target = resolveRelativeTsModule(absFile, spec);
      if (target && target.startsWith(srcRoot)) {
        resolvedDeps.push(relative(srcRoot, target).replaceAll("\\", "/"));
      }
    }
    depGraph.set(relKey, resolvedDeps);

    if (/^stores\/[^/]+\.ts$/.test(relKey) && relKey !== storeIndexKey) {
      storeEntryKeys.push(relKey);
    }
  }

  for (const cycle of findStoreValueCyclesInGraph(depGraph, storeIndexKey, storeEntryKeys)) {
    errors.push(cycle.message);
  }

  return { errors, checkedFiles: files.length };
}

export function assertWorkspaceStoreInvariants(repoRoot) {
  const result = checkWorkspaceStoreInvariants(repoRoot);
  if (result.errors.length > 0) {
    throw new Error(`工作区 Store Hook 与模块依赖校验失败：\n${result.errors.join("\n")}`);
  }
  return result;
}
