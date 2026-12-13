/**
 * ARCH-R30 / ARCH-R39 S2-2 前端测试内联模拟数与 mockModules 重度覆盖棘轮门禁模块（自写代码）。
 *
 * 统计口径：
 * 1. R30（见 `docs/待跟进/2026-12-12-测试精简与并行提速执行提示词.md` R30 第 6 步）：
 *    - 使用 TypeScript AST 扫描 `scripts/*.test.mjs` 与 `scripts/harness-ui-state/*.mjs`；
 *    - 统计所有对象属性赋值（`PropertyAssignment`），其属性键为以 `.js` 结尾的字符串字面量（或无插值模板字面量），
 *      且属性值为对象字面量（`ObjectLiteralExpression`）；
 *    - 属性键去掉前导 `./`、`../`（以及多余前导 `/`）后按模块归并计数；
 *    - 在 `HEAD 5892eebad` 上按此口径为 3,253 处（前 10 高频模块合计 789 处）；基线只降不升。
 * 2. ARCH-R39 S2-2（防止通过 `mockModules(..., overrides)` 大块内联覆盖变相绕过 R30）：
 *    - 复用同一批测试文件的 TypeScript AST，识别所有 `mockModules(list, overrides)` 调用且第二参为对象字面量；
 *    - 遍历 `overrides` 中值为对象字面量的每个单模块属性赋值，按 `scripts/harness-ui-state/modules.mjs` 短名映射
 *      或归一化模块路径（兼容带/省略 `.js`）归并模块键；
 *    - 当该单模块覆盖对象满足源码跨越行数 `>= 8` 行（`endLine - startLine + 1 >= 8`）或顶层属性数 `>= 4` 个
 *      （`properties.length >= 4`）时，计为 1 处重度覆盖；`heavyOverrideTotal` 与 `heavyOverrideTop10Total` 各自只降不升。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

export const HEAVY_MOCK_OVERRIDE_MIN_LINES = 8;
export const HEAVY_MOCK_OVERRIDE_MIN_PROPS = 4;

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

const FALLBACK_MODULE_ALIAS_ENTRIES = Object.freeze([
  ["dom", "ui/dom.js"],
  ["icons", "ui/icons.js"],
  ["notice", "ui/notice.js"],
  ["capabilities", "features/session/capabilities.js"],
  ["paneRegistry", "core/pane-registry.js"],
  ["coreState", "core/state.js"],
  ["api", "features/api.js"],
  ["platform", "platform.js"],
  ["popup", "ui/popup.js"],
  ["button", "ui/button.js"],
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

function unwrapParenthesized(node, ts) {
  let current = node;
  while (current && ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function extractStaticPropertyKey(nameNode, ts, allowIdentifier = false) {
  if (!nameNode) return null;
  if (ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  if (allowIdentifier && ts.isIdentifier(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode) && (ts.isStringLiteral(nameNode.expression) || ts.isNoSubstitutionTemplateLiteral(nameNode.expression))) {
    return nameNode.expression.text;
  }
  return null;
}

function buildFallbackAliasMap() {
  return new Map(FALLBACK_MODULE_ALIAS_ENTRIES);
}

/**
 * 从 `scripts/harness-ui-state/modules.mjs` 的 `const modules = { ... }` 解析短名到模块路径映射。
 */
export function parseModuleRegistryAliases(sourceText, ts, relPath = "scripts/harness-ui-state/modules.mjs") {
  const aliasMap = buildFallbackAliasMap();
  if (!sourceText || !ts) return aliasMap;
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "modules" && node.initializer) {
      const obj = unwrapParenthesized(node.initializer, ts);
      if (ts.isObjectLiteralExpression(obj)) {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const shortKey = extractStaticPropertyKey(prop.name, ts, true);
          const init = unwrapParenthesized(prop.initializer, ts);
          if (!shortKey || !ts.isArrayLiteralExpression(init) || init.elements.length === 0) continue;
          const first = unwrapParenthesized(init.elements[0], ts);
          if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
            const modPath = normalizeInlineMockModuleKey(first.text);
            if (modPath) aliasMap.set(shortKey, modPath);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return aliasMap;
}

export function loadModuleRegistryAliases(repoRoot, ts) {
  const candidates = [join(resolve(repoRoot), "scripts/harness-ui-state/modules.mjs"), join(MAIN_REPO_ROOT, "scripts/harness-ui-state/modules.mjs")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return parseModuleRegistryAliases(readFileSync(candidate, "utf8"), ts, candidate);
    }
  }
  return buildFallbackAliasMap();
}

export function resolveMockOverrideModuleKey(rawKey, aliasMap = null, knownPaths = null) {
  const trimmed = String(rawKey || "").trim();
  if (!trimmed) return null;
  if (aliasMap?.has(trimmed)) return aliasMap.get(trimmed);
  const normalized = normalizeInlineMockModuleKey(trimmed);
  if (!normalized) return null;
  if (aliasMap?.has(normalized)) return aliasMap.get(normalized);
  if (normalized.endsWith(".js")) return normalized;
  if (knownPaths?.has(`${normalized}.js`)) return `${normalized}.js`;
  if (/\.[A-Za-z0-9]+$/.test(normalized)) return null;
  if (normalized.includes("/")) return `${normalized}.js`;
  if (/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(normalized)) return normalized;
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
export function countInlineMocksInSource(relPath, sourceText, ts, sourceFile = null) {
  const sf = sourceFile || ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const byModule = Object.create(null);
  let total = 0;

  function visit(node) {
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)) {
      const keyText = extractStaticPropertyKey(node.name, ts, false);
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

function isCalleeNamed(expr, targetNames, ts) {
  const callee = unwrapParenthesized(expr, ts);
  if (ts.isIdentifier(callee)) return targetNames.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) return targetNames.has(callee.name.text);
  return false;
}

function collectModuleLoaderBindings(sf, ts) {
  const loaderFactoryNames = new Set(["moduleLoader"]);
  const loaderCallNames = new Set();

  function collectImports(node) {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const spec of node.importClause.namedBindings.elements) {
        const imported = spec.propertyName ? spec.propertyName.text : spec.name.text;
        if (imported === "moduleLoader") loaderFactoryNames.add(spec.name.text);
      }
    }
    ts.forEachChild(node, collectImports);
  }
  collectImports(sf);

  function collectBindings(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapParenthesized(node.initializer, ts);
      if (ts.isCallExpression(init) && isCalleeNamed(init.expression, loaderFactoryNames, ts)) {
        loaderCallNames.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectBindings);
  }
  collectBindings(sf);

  return { loaderFactoryNames, loaderCallNames };
}

function countHeavyEntriesInOverridesObject(overridesArg, sf, ts, aliasMap, knownPaths, byModule) {
  let count = 0;
  if (!ts.isObjectLiteralExpression(overridesArg)) return count;
  for (const prop of overridesArg.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const overrideObj = unwrapParenthesized(prop.initializer, ts);
    if (!ts.isObjectLiteralExpression(overrideObj)) continue;
    const rawKey = extractStaticPropertyKey(prop.name, ts, true);
    const mod = resolveMockOverrideModuleKey(rawKey, aliasMap, knownPaths);
    if (!mod) continue;
    const startPos = overrideObj.getStart(sf);
    const endPos = Math.max(startPos, overrideObj.getEnd() - 1);
    const lineSpan = sf.getLineAndCharacterOfPosition(endPos).line - sf.getLineAndCharacterOfPosition(startPos).line + 1;
    const propCount = overrideObj.properties.length;
    if (lineSpan >= HEAVY_MOCK_OVERRIDE_MIN_LINES || propCount >= HEAVY_MOCK_OVERRIDE_MIN_PROPS) {
      count += 1;
      byModule[mod] = (byModule[mod] || 0) + 1;
    }
  }
  return count;
}

/**
 * 统计单个 JS/MJS 源码中 `mockModules(..., overrides)` 与 `moduleLoader(...)` 派生调用内的重度单模块覆盖（>= 8 行或 >= 4 个顶层属性）。
 */
export function countHeavyMockOverridesInSource(relPath, sourceText, ts, options = {}) {
  const sf = options.sourceFile || ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const aliasMap = options.aliasMap || buildFallbackAliasMap();
  const knownPaths = options.knownPaths || new Set([...aliasMap.values(), ...TOP10_INLINE_MOCK_MODULES]);
  const { loaderFactoryNames, loaderCallNames } = collectModuleLoaderBindings(sf, ts);
  const mockModulesNames = new Set(["mockModules"]);
  const byModule = Object.create(null);
  const loaderByModule = Object.create(null);
  let total = 0;
  let loaderTotal = 0;

  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      const callee = unwrapParenthesized(node.expression, ts);
      const isDirectMockModules = isCalleeNamed(callee, mockModulesNames, ts);
      const isDerivedLoader =
        (ts.isIdentifier(callee) && loaderCallNames.has(callee.text)) ||
        (ts.isCallExpression(callee) && isCalleeNamed(callee.expression, loaderFactoryNames, ts));
      if (isDirectMockModules) {
        total += countHeavyEntriesInOverridesObject(unwrapParenthesized(node.arguments[1], ts), sf, ts, aliasMap, knownPaths, byModule);
      } else if (isDerivedLoader) {
        loaderTotal += countHeavyEntriesInOverridesObject(unwrapParenthesized(node.arguments[1], ts), sf, ts, aliasMap, knownPaths, loaderByModule);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { total, byModule, loaderTotal, loaderByModule };
}

function sortCountMap(map) {
  const result = {};
  for (const [mod, count] of [...map.entries()].sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]))) {
    result[mod] = count;
  }
  return result;
}

function summarizeTop10(byModuleMap, trackedTop10) {
  const top10ByModule = {};
  let top10Total = 0;
  for (const mod of trackedTop10) {
    const count = byModuleMap.get(mod) || 0;
    top10ByModule[mod] = count;
    top10Total += count;
  }
  return { top10Total, top10ByModule };
}

/**
 * 扫描仓库内全部前端测试文件，统计 R30 内联模拟数与 R39 S2-2 `mockModules` 重度覆盖数。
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
      heavyOverrideTotal: 0,
      heavyOverrideUniqueModules: 0,
      heavyOverrideByModule: {},
      heavyOverrideByFile: {},
      heavyOverrideTop10Total: 0,
      heavyOverrideTop10ByModule: {},
      loaderHeavyOverrideTotal: 0,
      loaderHeavyOverrideUniqueModules: 0,
      loaderHeavyOverrideByModule: {},
      loaderHeavyOverrideByFile: {},
      loaderHeavyOverrideTop10Total: 0,
      loaderHeavyOverrideTop10ByModule: {},
    };
  }

  const trackedTop10 = Array.isArray(options.top10Modules) && options.top10Modules.length > 0 ? options.top10Modules : TOP10_INLINE_MOCK_MODULES;
  const aliasMap = options.moduleAliasMap instanceof Map ? options.moduleAliasMap : loadModuleRegistryAliases(root, ts);
  const knownPaths = new Set([...aliasMap.values(), ...trackedTop10]);
  const files = listInlineMockScanFiles(root);
  const byModuleMap = new Map();
  const byFile = {};
  let total = 0;
  const heavyByModuleMap = new Map();
  const heavyOverrideByFile = {};
  let heavyOverrideTotal = 0;
  const loaderHeavyByModuleMap = new Map();
  const loaderHeavyOverrideByFile = {};
  let loaderHeavyOverrideTotal = 0;

  for (const relPath of files) {
    const absPath = join(root, relPath);
    const sourceText = readFileSync(absPath, "utf8");
    const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const res = countInlineMocksInSource(relPath, sourceText, ts, sf);
    if (res.total > 0) {
      byFile[relPath] = res.total;
      total += res.total;
      for (const [mod, count] of Object.entries(res.byModule)) {
        byModuleMap.set(mod, (byModuleMap.get(mod) || 0) + count);
      }
    }
    const heavyRes = countHeavyMockOverridesInSource(relPath, sourceText, ts, { aliasMap, knownPaths, sourceFile: sf });
    if (heavyRes.total > 0) {
      heavyOverrideByFile[relPath] = heavyRes.total;
      heavyOverrideTotal += heavyRes.total;
      for (const [mod, count] of Object.entries(heavyRes.byModule)) {
        heavyByModuleMap.set(mod, (heavyByModuleMap.get(mod) || 0) + count);
      }
    }
    if (heavyRes.loaderTotal > 0) {
      loaderHeavyOverrideByFile[relPath] = heavyRes.loaderTotal;
      loaderHeavyOverrideTotal += heavyRes.loaderTotal;
      for (const [mod, count] of Object.entries(heavyRes.loaderByModule)) {
        loaderHeavyByModuleMap.set(mod, (loaderHeavyByModuleMap.get(mod) || 0) + count);
      }
    }
  }

  const { top10Total, top10ByModule } = summarizeTop10(byModuleMap, trackedTop10);
  const { top10Total: heavyOverrideTop10Total, top10ByModule: heavyOverrideTop10ByModule } = summarizeTop10(heavyByModuleMap, trackedTop10);
  const { top10Total: loaderHeavyOverrideTop10Total, top10ByModule: loaderHeavyOverrideTop10ByModule } = summarizeTop10(loaderHeavyByModuleMap, trackedTop10);

  return {
    ok: true,
    toolError: null,
    total,
    uniqueModules: byModuleMap.size,
    byModule: sortCountMap(byModuleMap),
    byFile,
    top10Total,
    top10ByModule,
    heavyOverrideTotal,
    heavyOverrideUniqueModules: heavyByModuleMap.size,
    heavyOverrideByModule: sortCountMap(heavyByModuleMap),
    heavyOverrideByFile,
    heavyOverrideTop10Total,
    heavyOverrideTop10ByModule,
    loaderHeavyOverrideTotal,
    loaderHeavyOverrideUniqueModules: loaderHeavyByModuleMap.size,
    loaderHeavyOverrideByModule: sortCountMap(loaderHeavyByModuleMap),
    loaderHeavyOverrideByFile,
    loaderHeavyOverrideTop10Total,
    loaderHeavyOverrideTop10ByModule,
  };
}
