/**
 * ARCH-R30 前端测试内联模拟数棘轮门禁模块（自写代码）。
 *
 * 统计口径（见 `docs/待跟进/2026-12-12-测试精简与并行提速执行提示词.md` R30 第 6 步）：
 * 1. 使用 TypeScript AST 扫描 `scripts/*.test.mjs` 与 `scripts/harness-ui-state/*.mjs`；
 * 2. 统计所有对象属性赋值（`PropertyAssignment`），其属性键为以 `.js` 结尾的字符串字面量（或无插值模板字面量），
 *    且属性值为对象字面量（`ObjectLiteralExpression`）；
 * 3. 属性键去掉前导 `./`、`../`（以及多余前导 `/`）后按模块归并计数；
 * 4. 在 `HEAD 5892eebad` 上按此口径为 3,253 处（前 10 高频模块合计 789 处）；基线只降不升。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

export const TOP10_INLINE_MOCK_MODULES = Object.freeze([
  "ui/dom.js",
  "ui/icons.js",
  "ui/notice.js",
  "features/session/capabilities.js",
  "core/pane-registry.js",
  "core/state.js",
  "features/api.js",
  "platform.js",
  "ui/popup.js",
  "ui/button.js",
]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeInlineMockModuleKey(rawKey) {
  return String(rawKey || "")
    .trim()
    .replace(/^(?:\.\.?\/)+/, "")
    .replace(/^\/+/, "");
}

function resolveTypeScript(repoRoot) {
  const candidates = [
    join(resolve(repoRoot), "apps/elves-management/node_modules/typescript"),
    join(MAIN_REPO_ROOT, "apps/elves-management/node_modules/typescript"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return require(candidate);
    }
  }
  return null;
}

export function listInlineMockScanFiles(repoRoot) {
  const root = resolve(repoRoot);
  const files = [];
  const scriptsDir = join(root, "scripts");
  if (existsSync(scriptsDir)) {
    for (const entry of readdirSync(scriptsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
        files.push(`scripts/${entry.name}`);
      }
    }
  }
  const uiStateDir = join(scriptsDir, "harness-ui-state");
  if (existsSync(uiStateDir)) {
    for (const entry of readdirSync(uiStateDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".mjs")) {
        files.push(`scripts/harness-ui-state/${entry.name}`);
      }
    }
  }
  return files.sort(compareAscii);
}

/**
 * 统计单个 JS/MJS 源码中符合 R30 口径的内联模块模拟属性。
 */
export function countInlineMocksInSource(relPath, sourceText, ts) {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const byModule = Object.create(null);
  let total = 0;

  function visit(node) {
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)) {
      let keyText = null;
      if (ts.isStringLiteral(node.name) || ts.isNoSubstitutionTemplateLiteral(node.name)) {
        keyText = node.name.text;
      } else if (
        ts.isComputedPropertyName(node.name) &&
        (ts.isStringLiteral(node.name.expression) || ts.isNoSubstitutionTemplateLiteral(node.name.expression))
      ) {
        keyText = node.name.expression.text;
      }
      if (keyText && keyText.endsWith(".js")) {
        const mod = normalizeInlineMockModuleKey(keyText);
        if (mod) {
          total += 1;
          byModule[mod] = (byModule[mod] || 0) + 1;
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { total, byModule };
}

/**
 * 扫描仓库内全部前端测试文件，统计内联模拟总数、按模块分布与前 10 高频模块合计。
 */
export function measureFrontendTestInlineMocks(repoRoot, options = {}) {
  if (typeof options.inlineMockRunner === "function") {
    return options.inlineMockRunner(repoRoot);
  }
  const root = resolve(repoRoot);
  const ts = options.ts || resolveTypeScript(root);
  if (!ts) {
    return {
      ok: false,
      toolError: "未找到 TypeScript 解析器（请先执行 npm --prefix apps/elves-management ci）",
      total: 0,
      uniqueModules: 0,
      byModule: {},
      byFile: {},
      top10Total: 0,
      top10ByModule: {},
    };
  }

  const files = listInlineMockScanFiles(root);
  const byModuleMap = new Map();
  const byFile = {};
  let total = 0;

  for (const relPath of files) {
    const absPath = join(root, relPath);
    const sourceText = readFileSync(absPath, "utf8");
    const res = countInlineMocksInSource(relPath, sourceText, ts);
    if (res.total > 0) {
      byFile[relPath] = res.total;
      total += res.total;
      for (const [mod, count] of Object.entries(res.byModule)) {
        byModuleMap.set(mod, (byModuleMap.get(mod) || 0) + count);
      }
    }
  }

  const byModule = {};
  for (const [mod, count] of [...byModuleMap.entries()].sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]))) {
    byModule[mod] = count;
  }

  const trackedTop10 = Array.isArray(options.top10Modules) && options.top10Modules.length > 0 ? options.top10Modules : TOP10_INLINE_MOCK_MODULES;
  const top10ByModule = {};
  let top10Total = 0;
  for (const mod of trackedTop10) {
    const count = byModuleMap.get(mod) || 0;
    top10ByModule[mod] = count;
    top10Total += count;
  }

  return {
    ok: true,
    toolError: null,
    total,
    uniqueModules: byModuleMap.size,
    byModule,
    byFile,
    top10Total,
    top10ByModule,
  };
}
