/**
 * ARCH-R30 / ARCH-R39 S2-2 前端测试内联模拟数与 mockModules 重度覆盖棘轮门禁模块（自写代码）。
 *
 * 统计口径：
 * 1. R30（见 `docs/待跟进/2026-12-12-测试精简与并行提速执行提示词.md` R30 第 6 步）：
 *    - 使用 oxc-parser ESTree AST 扫描 `scripts/*.test.mjs` 与 `scripts/harness-ui-state/*.mjs`；
 *    - 统计所有对象属性赋值（`Property` 且非 shorthand/method），其属性键为以 `.js` 结尾的字符串字面量（或无插值模板字面量），
 *      且属性值为对象字面量（`ObjectExpression`）；
 *    - 属性键去掉前导 `./`、`../`（以及多余前导 `/`）后按模块归并计数；
 *    - 在 `HEAD 5892eebad` 上按此口径为 3,253 处（前 10 高频模块合计 789 处）；基线只降不升。
 * 2. ARCH-R39 S2-2（防止通过 `mockModules(..., overrides)` 大块内联覆盖变相绕过 R30）：
 *    - 复用同一批测试文件的 ESTree AST，识别所有 `mockModules(list, overrides)` 调用且第二参为对象字面量；
 *    - 遍历 `overrides` 中值为对象字面量的每个单模块属性赋值，按 `scripts/harness-ui-state/modules.mjs` 短名映射
 *      或归一化模块路径（兼容带/省略 `.js`）归并模块键；
 *    - 当该单模块覆盖对象满足源码跨越行数 `>= 8` 行（`endLine - startLine + 1 >= 8`）或顶层属性数 `>= 4` 个
 *      （`properties.length >= 4`）时，计为 1 处重度覆盖；`heavyOverrideTotal` 与 `heavyOverrideTop10Total` 各自只降不升。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getPropertyKeyName, lineOfOffset, parseJsAst, resolveHarnessAstRuntime, unwrapParens, walkAst } from "./harness-ast.mjs";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");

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

function resolveAstRuntime(repoRoot) {
  const candidates = [
    join(resolve(repoRoot), "package.json"),
    join(resolve(repoRoot), "apps/elves-management/package.json"),
    join(MAIN_REPO_ROOT, "package.json"),
    join(MAIN_REPO_ROOT, "apps/elves-management/package.json"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const runtime = resolveHarnessAstRuntime(candidate);
    if (runtime) return runtime;
  }
  return null;
}

function extractStaticPropertyKey(prop, allowIdentifier = false) {
  if (!prop || prop.type !== "Property") return null;
  if (!prop.computed) {
    if (prop.key?.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
    if (allowIdentifier && prop.key?.type === "Identifier") return prop.key.name;
    return null;
  }
  return getPropertyKeyName(prop.key, true, false);
}

function buildFallbackAliasMap() {
  return new Map(FALLBACK_MODULE_ALIAS_ENTRIES);
}

function ensureParsedAst(relPath, sourceText, runtime, parsedAst = null) {
  if (parsedAst && parsedAst.program) return parsedAst;
  return parseJsAst(runtime, relPath, sourceText, { lang: "js", sourceType: "module", preserveParens: true });
}

/**
 * 从 `scripts/harness-ui-state/modules.mjs` 的 `const modules = { ... }` 解析短名到模块路径映射。
 */
export function parseModuleRegistryAliases(sourceText, runtime, relPath = "scripts/harness-ui-state/modules.mjs") {
  const aliasMap = buildFallbackAliasMap();
  if (!sourceText || !runtime) return aliasMap;
  const parsed = parseJsAst(runtime, relPath, sourceText, { lang: "js", sourceType: "module", preserveParens: true });
  walkAst(parsed.program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "modules" && node.init) {
      const obj = unwrapParens(node.init);
      if (obj?.type === "ObjectExpression") {
        for (const prop of obj.properties || []) {
          if (prop.type !== "Property" || prop.kind !== "init") continue;
          const shortKey = extractStaticPropertyKey(prop, true);
          const init = unwrapParens(prop.value);
          if (!shortKey || init?.type !== "ArrayExpression" || !init.elements?.length) continue;
          const first = unwrapParens(init.elements[0]);
          const firstStr =
            first?.type === "Literal" && typeof first.value === "string"
              ? first.value
              : first?.type === "TemplateLiteral" && first.expressions.length === 0
                ? (first.quasis[0]?.value?.cooked ?? "")
                : null;
          if (firstStr !== null) {
            const modPath = normalizeInlineMockModuleKey(firstStr);
            if (modPath) aliasMap.set(shortKey, modPath);
          }
        }
      }
    }
  });
  return aliasMap;
}

export function loadModuleRegistryAliases(repoRoot, runtime) {
  const candidates = [join(resolve(repoRoot), "scripts/harness-ui-state/modules.mjs"), join(MAIN_REPO_ROOT, "scripts/harness-ui-state/modules.mjs")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return parseModuleRegistryAliases(readFileSync(candidate, "utf8"), runtime, candidate);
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
export function countInlineMocksInSource(relPath, sourceText, runtime, parsedAst = null) {
  const parsed = ensureParsedAst(relPath, sourceText, runtime, parsedAst);
  const byModule = Object.create(null);
  let total = 0;

  walkAst(parsed.program, node => {
    if (node.type === "Property" && node.kind === "init" && !node.shorthand && !node.method && unwrapParens(node.value)?.type === "ObjectExpression") {
      const keyText = extractStaticPropertyKey(node, false);
      if (keyText && keyText.endsWith(".js")) {
        const mod = normalizeInlineMockModuleKey(keyText);
        if (mod) {
          total += 1;
          byModule[mod] = (byModule[mod] || 0) + 1;
        }
      }
    }
  });

  return { total, byModule };
}

const MOCK_MODULES_MEMBER_NAMES = new Set(["mockModules"]);
const MODULE_LOADER_MEMBER_NAMES = new Set(["moduleLoader"]);

function unwrapCallTarget(expr) {
  let current = unwrapParens(expr);
  while (current?.type === "ChainExpression") {
    current = unwrapParens(current.expression);
  }
  return current;
}

function addBindingName(set, name) {
  if (!name || set.has(name)) return false;
  set.add(name);
  return true;
}

function isCalleeNamed(expr, localNames, memberNames) {
  const callee = unwrapCallTarget(expr);
  if (!callee) return false;
  if (callee.type === "Identifier") return localNames.has(callee.name);
  if (callee.type === "MemberExpression" && memberNames) {
    const propName = getPropertyKeyName(callee.property, Boolean(callee.computed), true);
    return propName !== null && memberNames.has(propName);
  }
  return false;
}

function collectObjectPatternAliases(pattern, onMockModules, onLoaderFactory) {
  let changed = false;
  if (!pattern || pattern.type !== "ObjectPattern") return changed;
  for (const prop of pattern.properties || []) {
    if (!prop || prop.type !== "Property") continue;
    const keyName = getPropertyKeyName(prop.key, Boolean(prop.computed), true);
    let target = prop.value;
    while (target?.type === "AssignmentPattern") {
      target = target.left;
    }
    if (target?.type === "Identifier") {
      if (keyName !== null && MOCK_MODULES_MEMBER_NAMES.has(keyName)) {
        changed = onMockModules(target.name) || changed;
      }
      if (keyName !== null && MODULE_LOADER_MEMBER_NAMES.has(keyName)) {
        changed = onLoaderFactory(target.name) || changed;
      }
    } else if (target?.type === "ObjectPattern") {
      changed = collectObjectPatternAliases(target, onMockModules, onLoaderFactory) || changed;
    }
  }
  return changed;
}

function collectModuleLoaderBindings(program) {
  const loaderFactoryNames = new Set(["moduleLoader"]);
  const mockModulesNames = new Set(["mockModules"]);
  const loaderCallNames = new Set();
  const assignments = [];

  walkAst(program, node => {
    if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers || []) {
        if (spec.type === "ImportSpecifier") {
          const imported = spec.imported?.name || spec.imported?.value;
          if (imported === "moduleLoader" && spec.local?.name) loaderFactoryNames.add(spec.local.name);
          if (imported === "mockModules" && spec.local?.name) mockModulesNames.add(spec.local.name);
        }
      }
    } else if (node.type === "VariableDeclarator" && node.id && node.init) {
      assignments.push({ left: node.id, right: node.init });
    } else if (node.type === "AssignmentExpression" && node.operator === "=" && node.left && node.right) {
      assignments.push({ left: unwrapParens(node.left), right: node.right });
    }
  });

  // 不动点迭代传播：支持二次别名、后置声明、MemberExpression 别名与 ObjectPattern 解构别名。
  let changed = true;
  while (changed) {
    changed = false;
    for (const { left, right } of assignments) {
      if (!left || !right) continue;
      if (left.type === "Identifier") {
        const init = unwrapCallTarget(right);
        if (init?.type === "CallExpression" && isCalleeNamed(init.callee, loaderFactoryNames, MODULE_LOADER_MEMBER_NAMES)) {
          changed = addBindingName(loaderCallNames, left.name) || changed;
        } else if (init?.type === "Identifier") {
          if (mockModulesNames.has(init.name)) changed = addBindingName(mockModulesNames, left.name) || changed;
          if (loaderFactoryNames.has(init.name)) changed = addBindingName(loaderFactoryNames, left.name) || changed;
          if (loaderCallNames.has(init.name)) changed = addBindingName(loaderCallNames, left.name) || changed;
        } else if (init?.type === "MemberExpression") {
          const propName = getPropertyKeyName(init.property, Boolean(init.computed), true);
          if (propName !== null && MOCK_MODULES_MEMBER_NAMES.has(propName)) {
            changed = addBindingName(mockModulesNames, left.name) || changed;
          }
          if (propName !== null && MODULE_LOADER_MEMBER_NAMES.has(propName)) {
            changed = addBindingName(loaderFactoryNames, left.name) || changed;
          }
        }
      } else if (left.type === "ObjectPattern") {
        changed =
          collectObjectPatternAliases(
            left,
            name => addBindingName(mockModulesNames, name),
            name => addBindingName(loaderFactoryNames, name),
          ) || changed;
      }
    }
  }

  return { loaderFactoryNames, loaderCallNames, mockModulesNames };
}

function countHeavyEntriesInOverridesObject(overridesArg, lineStarts, aliasMap, knownPaths, byModule) {
  let count = 0;
  if (!overridesArg || overridesArg.type !== "ObjectExpression") return count;
  for (const prop of overridesArg.properties || []) {
    if (prop.type !== "Property" || prop.kind !== "init" || prop.shorthand || prop.method) continue;
    const overrideObj = unwrapParens(prop.value);
    if (!overrideObj || overrideObj.type !== "ObjectExpression") continue;
    const rawKey = extractStaticPropertyKey(prop, true);
    const mod = resolveMockOverrideModuleKey(rawKey, aliasMap, knownPaths);
    if (!mod) continue;
    const startPos = overrideObj.start;
    const endPos = Math.max(startPos, overrideObj.end - 1);
    const lineSpan = lineOfOffset(lineStarts, endPos) - lineOfOffset(lineStarts, startPos) + 1;
    const propCount = (overrideObj.properties || []).length;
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
export function countHeavyMockOverridesInSource(relPath, sourceText, runtime, options = {}) {
  const parsed = ensureParsedAst(relPath, sourceText, runtime, options.sourceFile || null);
  const aliasMap = options.aliasMap || buildFallbackAliasMap();
  const knownPaths = options.knownPaths || new Set([...aliasMap.values(), ...TOP10_INLINE_MOCK_MODULES]);
  const { loaderFactoryNames, loaderCallNames, mockModulesNames } = collectModuleLoaderBindings(parsed.program);
  const byModule = Object.create(null);
  const loaderByModule = Object.create(null);
  let total = 0;
  let loaderTotal = 0;

  walkAst(parsed.program, node => {
    if (node.type === "CallExpression" && (node.arguments || []).length >= 2) {
      const callee = unwrapCallTarget(node.callee);
      const isDirectMockModules = isCalleeNamed(callee, mockModulesNames, MOCK_MODULES_MEMBER_NAMES);
      const isDerivedLoader =
        (callee?.type === "Identifier" && loaderCallNames.has(callee.name)) ||
        (callee?.type === "CallExpression" && isCalleeNamed(callee.callee, loaderFactoryNames, MODULE_LOADER_MEMBER_NAMES));
      if (isDirectMockModules) {
        total += countHeavyEntriesInOverridesObject(unwrapParens(node.arguments[1]), parsed.lineStarts, aliasMap, knownPaths, byModule);
      } else if (isDerivedLoader) {
        loaderTotal += countHeavyEntriesInOverridesObject(unwrapParens(node.arguments[1]), parsed.lineStarts, aliasMap, knownPaths, loaderByModule);
      }
    }
  });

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

function buildInlineMocksErrorResult(toolError) {
  return {
    ok: false,
    toolError,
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

/**
 * 扫描仓库内全部前端测试文件，统计 R30 内联模拟数与 R39 S2-2 `mockModules` 重度覆盖数。
 */
export function measureFrontendTestInlineMocks(repoRoot, options = {}) {
  if (typeof options.inlineMockRunner === "function") {
    return options.inlineMockRunner(repoRoot);
  }
  const root = resolve(repoRoot);
  const runtime = options.ts || resolveAstRuntime(root);
  if (!runtime) {
    return buildInlineMocksErrorResult("未找到 JS/TS 解析器（请在仓库根目录执行 npm ci）");
  }

  const trackedTop10 = Array.isArray(options.top10Modules) && options.top10Modules.length > 0 ? options.top10Modules : TOP10_INLINE_MOCK_MODULES;
  let aliasMap;
  try {
    aliasMap = options.moduleAliasMap instanceof Map ? options.moduleAliasMap : loadModuleRegistryAliases(root, runtime);
  } catch (error) {
    return buildInlineMocksErrorResult(error?.message || String(error));
  }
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
  const parseErrors = [];

  for (const relPath of files) {
    const absPath = join(root, relPath);
    const sourceText = readFileSync(absPath, "utf8");
    let parsed;
    try {
      parsed = parseJsAst(runtime, relPath, sourceText, { lang: "js", sourceType: "module", preserveParens: true });
    } catch (error) {
      parseErrors.push(error?.message || `JS/MJS AST 解析失败（${relPath}）`);
      continue;
    }
    const res = countInlineMocksInSource(relPath, sourceText, runtime, parsed);
    if (res.total > 0) {
      byFile[relPath] = res.total;
      total += res.total;
      for (const [mod, count] of Object.entries(res.byModule)) {
        byModuleMap.set(mod, (byModuleMap.get(mod) || 0) + count);
      }
    }
    const heavyRes = countHeavyMockOverridesInSource(relPath, sourceText, runtime, { aliasMap, knownPaths, sourceFile: parsed });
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

  if (parseErrors.length > 0) {
    return buildInlineMocksErrorResult(parseErrors.slice(0, 5).join("；"));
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
