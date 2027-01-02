import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync } from "oxc-parser";
import { parseThemeDocument, parseThemeManifest } from "../assets/harness/features/appearance/theme-files.js";
import { checkHarnessCoreTypes } from "./check-harness-core-types.mjs";
import { checkWorkspaceStoreInvariants } from "./check-workspace-store-invariants.mjs";
import { collectPatternIdentifiers, getPropertyKeyName, getStaticStringValue, parseJsAst, unwrapParens, walkAst } from "./harness-ast.mjs";
import { clearHarnessCssCache, loadHarnessCss, parseCss, stripCssComments } from "./harness-css-helper.mjs";
import { listHarnessUiResources, harnessResourceContentTypes, separatelyServedResources } from "./harness-resources.mjs";
import { checkTestHygiene } from "./harness-test-hygiene.mjs";
import { analyzeHarnessModules, loadTypeScript } from "./harness-undeclared-names.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";
import { extractLocalImports, syncHarnessPreloads } from "./sync-harness-preloads.mjs";

export const EXPECTED_STYLE_LAYERS = Object.freeze(["reset", "tokens", "base", "components", "layout", "features", "overrides"]);

function skipCssQuoted(src, start, end) {
  const quote = src[start];
  let i = start + 1;
  while (i < end) {
    if (src[i] === "\\" && i + 1 < end) {
      i += 2;
      continue;
    }
    if (src[i] === quote) return i + 1;
    i++;
  }
  return end;
}

function skipCssBlock(src, openIdx, end) {
  let depth = 0;
  let i = openIdx;
  while (i < end) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      i = skipCssQuoted(src, i, end);
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return end;
}

function scanTopLevelCssStatements(cssText) {
  const src = stripCssComments(cssText);
  const end = src.length;
  const items = [];
  let i = 0;

  while (i < end) {
    while (i < end && (/\s/.test(src[i]) || src[i] === ";")) i++;
    if (i >= end) break;

    const stmtStart = i;
    let parenDepth = 0;
    let bracketDepth = 0;
    let termIdx = end;
    let termChar = "";

    while (i < end) {
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        i = skipCssQuoted(src, i, end);
        continue;
      }
      if (ch === "\\" && i + 1 < end) {
        i += 2;
        continue;
      }
      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      else if (parenDepth === 0 && bracketDepth === 0 && (ch === ";" || ch === "{")) {
        termIdx = i;
        termChar = ch;
        break;
      }
      i++;
    }

    const head = src.slice(stmtStart, termIdx).trim();
    if (head.startsWith("@")) {
      const match = head.match(/^@([A-Za-z0-9_-]+)([\s\S]*)$/);
      const name = match ? match[1].toLowerCase() : "";
      const prelude = match ? match[2].trim() : "";
      items.push({
        kind: termChar === "{" ? "at-block" : "at-statement",
        name,
        prelude,
      });
    } else if (head) {
      items.push({
        kind: termChar === "{" ? "qualified-rule" : "stray-statement",
        name: "",
        prelude: head,
      });
    }

    if (termChar === "{") i = skipCssBlock(src, termIdx, end);
    else if (termChar === ";") i = termIdx + 1;
    else i = end;
  }

  return items;
}

// 校验 style.css 首个 @import 之前仅允许 @charset 与唯一的 7 层 @layer 顺序声明语句，
// 严禁多余 @layer 声明、带 {} 的 @layer 块、其他 @ 规则或普通样式规则破坏浏览器层序判定。
export function validateStyleEntryLayerPrelude(entryStyleText, expectedStyleLayers = EXPECTED_STYLE_LAYERS) {
  const findings = [];
  const items = scanTopLevelCssStatements(entryStyleText);
  const firstImportIdx = items.findIndex(item => item.kind === "at-statement" && item.name === "import");
  const preludeItems = firstImportIdx >= 0 ? items.slice(0, firstImportIdx) : items;

  const isExactExpectedLayerOrder = item => {
    if (item.kind !== "at-statement" || item.name !== "layer") return false;
    const rawParts = item.prelude.split(",").map(part => part.replace(/\s+/g, ""));
    return rawParts.length === expectedStyleLayers.length && rawParts.every((name, idx) => name === expectedStyleLayers[idx]);
  };

  let validLayerOrderCount = 0;
  for (const item of preludeItems) {
    if (item.kind === "at-statement" && item.name === "charset") continue;
    if (item.kind === "at-statement" && item.name === "layer") {
      if (isExactExpectedLayerOrder(item)) {
        validLayerOrderCount++;
        if (validLayerOrderCount > 1) {
          findings.push(`assets/harness/style.css: 首个 @import 之前禁止重复声明 @layer 顺序语句（仅允许唯一一条 @layer ${expectedStyleLayers.join(", ")};）`);
        }
      } else {
        findings.push(
          `assets/harness/style.css: 首个 @import 之前禁止多余或错误层序的 @layer 声明（实得：@layer ${item.prelude};；期望唯一语句：@layer ${expectedStyleLayers.join(", ")};）`,
        );
      }
      continue;
    }
    if (item.kind === "at-block" && item.name === "layer") {
      findings.push(`assets/harness/style.css: 首个 @import 之前禁止带 {} 的 @layer 块（@layer ${item.prelude || "<anonymous>"} { ... }）`);
      continue;
    }
    if (item.kind === "qualified-rule") {
      findings.push(`assets/harness/style.css: 首个 @import 之前禁止普通样式规则（${item.prelude} { ... }）`);
      continue;
    }
    findings.push(
      `assets/harness/style.css: 首个 @import 之前仅允许 @charset 与唯一的 7 层 @layer 顺序语句，发现非法项：${item.name ? `@${item.name} ${item.prelude}` : item.prelude}`,
    );
  }

  if (validLayerOrderCount === 0) {
    const laterValid = firstImportIdx >= 0 && items.slice(firstImportIdx + 1).some(isExactExpectedLayerOrder);
    if (laterValid) {
      findings.push(
        `assets/harness/style.css: @layer ${expectedStyleLayers.join(", ")}; 顺序声明必须出现在全部 @import 之前，避免先导入的样式表提前确定错误层序`,
      );
    } else {
      findings.push(`assets/harness/style.css: 顶层缺少有效的 @layer 顺序声明（期望：@layer ${expectedStyleLayers.join(", ")};）`);
    }
  }

  return findings;
}

// 校验全量样式表的每条普通样式规则必须显式归属白名单内的合法顶层 @layer：
// 同步拦截未分层规则（layer.length === 0）、匿名 @layer {} 产出的空层名（""）与拼错顶层层名（如 feature）。
export function validateLayeredCssRules(allRules, expectedStyleLayers = EXPECTED_STYLE_LAYERS) {
  const findings = [];
  const allowedTopLayers = new Set(expectedStyleLayers);
  const unlayeredRules = [];
  const invalidLayerRules = [];

  for (const rule of allRules || []) {
    if (!Array.isArray(rule.layer) || rule.layer.length === 0) {
      unlayeredRules.push(rule);
      continue;
    }
    const rawTop = typeof rule.layer[0] === "string" ? rule.layer[0].trim() : "";
    const segments = rawTop ? rawTop.split(".") : [];
    const topLayerName = segments.length > 0 && segments.every(Boolean) ? segments[0] : "";
    if (!topLayerName || !allowedTopLayers.has(topLayerName)) {
      invalidLayerRules.push({ rule, rawTop });
    }
  }

  if (unlayeredRules.length > 0) {
    const sample = unlayeredRules
      .slice(0, 5)
      .map(rule => `${rule.source} -> ${rule.normalizedSelectorText}`)
      .join("；");
    findings.push(`assets/harness/styles/: 禁止存在未分层（layer.length === 0）普通样式规则（共 ${unlayeredRules.length} 条，示例：${sample}）`);
  }

  if (invalidLayerRules.length > 0) {
    const sample = invalidLayerRules
      .slice(0, 5)
      .map(({ rule, rawTop }) => `${rule.source} [layer=${rawTop ? JSON.stringify(rawTop) : '""'}] -> ${rule.normalizedSelectorText}`)
      .join("；");
    findings.push(
      `assets/harness/styles/: 禁止匿名 @layer {}（顶层层名为空）或白名单（${expectedStyleLayers.join(", ")}）之外的未知顶层层名（共 ${invalidLayerRules.length} 条，示例：${sample}）`,
    );
  }

  return findings;
}

let cachedCheckAssetsTs = null;

function isBuiltWorkspaceAppFile(file) {
  const rel = String(file || "").replaceAll("\\", "/");
  return rel === "app" || rel.startsWith("app/");
}

function getCheckAssetsTypeScript(explicitTs = null) {
  if (explicitTs) return explicitTs;
  const configured = process.env.HARNESS_TS_PACKAGE_JSON || "";
  if (!configured && cachedCheckAssetsTs) return cachedCheckAssetsTs;
  const tsPackageJson = configured || resolve(import.meta.dirname, "..", "package.json");
  let runtime = loadTypeScript(tsPackageJson);
  if (!runtime && !configured) {
    runtime = loadTypeScript(resolve(import.meta.dirname, "..", "apps/elves-management/package.json")) || loadTypeScript(import.meta.url);
  }
  if (!runtime) {
    throw new Error("未找到 TypeScript，无法执行前端静态架构规则 AST 校验（请在仓库根目录执行 npm ci）。");
  }
  if (!configured) cachedCheckAssetsTs = runtime;
  return runtime;
}

function parseHarnessJsAst(runtime, fileName, sourceText) {
  return parseJsAst(runtime, fileName, sourceText, { lang: "js", sourceType: "module", preserveParens: true }).program;
}

function readStaticString(node) {
  return getStaticStringValue(node);
}

function isStringLikeLiteral(node) {
  const cur = unwrapParens(node);
  if (!cur) return false;
  return (cur.type === "Literal" && typeof cur.value === "string") || cur.type === "TemplateLiteral";
}

function collectStringsInExpr(node, out) {
  const cur = unwrapParens(node);
  if (!cur) return;
  const staticStr = readStaticString(cur);
  if (staticStr !== null) {
    out.push(staticStr);
    return;
  }
  if (cur.type === "TemplateLiteral") {
    for (let i = 0; i < (cur.quasis || []).length; i++) {
      const q = cur.quasis[i]?.value?.cooked ?? cur.quasis[i]?.value?.raw ?? "";
      if (q) out.push(q);
      if (i < (cur.expressions || []).length) collectStringsInExpr(cur.expressions[i], out);
    }
    return;
  }
  if (cur.type === "ConditionalExpression") {
    collectStringsInExpr(cur.consequent, out);
    collectStringsInExpr(cur.alternate, out);
    return;
  }
  if (cur.type === "BinaryExpression" || cur.type === "LogicalExpression") {
    collectStringsInExpr(cur.left, out);
    collectStringsInExpr(cur.right, out);
  }
}

function getPropertyNameText(prop) {
  if (!prop) return null;
  return getPropertyKeyName(prop.key, Boolean(prop.computed), true);
}

function isIconCallExpression(node) {
  const cur = unwrapParens(node);
  if (!cur || cur.type !== "CallExpression") return false;
  const callee = unwrapParens(cur.callee);
  return Boolean(callee && callee.type === "Identifier" && callee.name === "icon");
}

function isAstScopeNode(node) {
  return Boolean(
    node &&
      (node.type === "Program" ||
        node.type === "BlockStatement" ||
        node.type === "SwitchCase" ||
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression" ||
        node.type === "ForStatement" ||
        node.type === "ForInStatement" ||
        node.type === "ForOfStatement"),
  );
}

// 静态架构规则（DESIGN.md 第 12.1 / 56.1 条）：
// 经 oxc-parser ESTree AST 按作用域收集 assets/harness 下所有附加在 icon() 节点上的扩展图标类（不受多行折行、尾逗号或长表达式影响），
// 供全仓 CSS 图标规范门禁禁止在 .ui-icon 及扩展图标类上使用非零 padding/margin 承担布局职责。
export function collectIconExtensionClasses(sources, tsOverride = null) {
  const iconClasses = new Set(["ui-icon"]);
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const runtime = getCheckAssetsTypeScript(tsOverride);

  for (const [file, src] of entries) {
    if (String(file).startsWith("vendor/") || isBuiltWorkspaceAppFile(file) || typeof src !== "string") continue;
    let program;
    try {
      program = parseHarnessJsAst(runtime, String(file), src);
    } catch {
      // 语法错误已由主流程链接与静态分析汇总上报，此处跳过损坏文件避免阻断后续检查。
      continue;
    }
    const scopeStack = [];

    const lookupIconVar = name => {
      for (let i = scopeStack.length - 1; i >= 0; i--) {
        if (scopeStack[i].has(name)) return scopeStack[i].get(name);
      }
      return false;
    };

    const recordClasses = expr => {
      const strs = [];
      collectStringsInExpr(expr, strs);
      for (const s of strs) {
        for (const cls of s.split(/\s+/).filter(Boolean)) iconClasses.add(cls);
      }
    };

    const visit = node => {
      if (!node || typeof node !== "object" || typeof node.type !== "string") return;
      const pushed = isAstScopeNode(node);
      if (pushed) scopeStack.push(new Map());

      const currentScope = scopeStack[scopeStack.length - 1];
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
        currentScope.set(node.id.name, Boolean(node.init && isIconCallExpression(node.init)));
      } else if (node.type === "AssignmentExpression") {
        const op = node.operator;
        const left = unwrapParens(node.left);
        if (op === "=" && left?.type === "Identifier" && isIconCallExpression(node.right)) {
          currentScope.set(left.name, true);
        } else if (
          (op === "=" || op === "+=") &&
          left?.type === "MemberExpression" &&
          !left.computed &&
          left.property?.type === "Identifier" &&
          left.property.name === "className"
        ) {
          const recv = unwrapParens(left.object);
          if (recv?.type === "Identifier" && lookupIconVar(recv.name)) {
            recordClasses(node.right);
          }
        }
      } else if (node.type === "CallExpression") {
        const callee = unwrapParens(node.callee);
        if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier" && callee.property.name === "add") {
          const classListExpr = unwrapParens(callee.object);
          if (
            classListExpr?.type === "MemberExpression" &&
            !classListExpr.computed &&
            classListExpr.property?.type === "Identifier" &&
            classListExpr.property.name === "classList"
          ) {
            const recv = unwrapParens(classListExpr.object);
            if (recv?.type === "Identifier" && lookupIconVar(recv.name)) {
              for (const arg of node.arguments || []) recordClasses(arg);
            }
          }
        }
      }

      for (const key of Object.keys(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        const child = node[key];
        if (!child || typeof child !== "object") continue;
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === "object" && typeof item.type === "string") visit(item);
          }
        } else if (typeof child.type === "string") {
          visit(child);
        }
      }
      if (pushed) scopeStack.pop();
    };

    visit(program);
  }
  return iconClasses;
}

// 静态架构规则（DESIGN.md 第 12.1 / 56.1 条）：
// .ui-icon 及其扩展图标类仅按图形规格设置，禁止使用非零 padding/margin（含逻辑属性）承担布局、边距、底框或热区职责。
export function validateIconSpacingRules(sources, sheetOrCss, tsOverride = null) {
  const iconClasses = sources instanceof Set ? sources : collectIconExtensionClasses(sources, tsOverride);
  const sheet = typeof sheetOrCss === "string" ? parseCss(sheetOrCss) : sheetOrCss;
  const spacingPropRe = /^(?:padding|margin)(?:-(?:top|right|bottom|left|inline(?:-(?:start|end))?|block(?:-(?:start|end))?))?$/i;
  const zeroSpacingValRe = /^0(?:[a-z%]+)?(?:\s+0(?:[a-z%]+)?)*$/i;
  const extractSelectorSubject = sel => {
    // 仅按顶层组合器切取复合选择器末段（目标元素自身），并剥离 :has(...) / :not(...) 条件参数，避免把外层容器误判为图标本体。
    let depth = 0;
    let lastCut = -1;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === "(" || ch === "[") depth++;
      else if ((ch === ")" || ch === "]") && depth > 0) depth--;
      else if (depth === 0 && /[\s>+~]/.test(ch)) lastCut = i;
    }
    return sel.slice(lastCut + 1).replace(/:(?:has|not)\([^)]*\)/g, "");
  };
  const findings = [];
  for (const rule of sheet?.allRules || []) {
    const badDecls = rule.declarations.filter(d => spacingPropRe.test(d.prop) && !zeroSpacingValRe.test(d.value.trim()));
    if (badDecls.length === 0) continue;
    const targetsIcon = rule.normalizedSelectors.some(sel => {
      const subject = extractSelectorSubject(sel);
      const classTokens = [...subject.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
      return classTokens.some(cls => iconClasses.has(cls));
    });
    if (targetsIcon) {
      findings.push(
        `assets/harness/${rule.source}#${rule.order}: 禁止在 .ui-icon 及 icon() 扩展图标类上使用非零 padding/margin 承担布局职责（DESIGN.md 第 12.1 / 56.1 条）：${rule.selectorText}{${badDecls.map(d => `${d.prop}:${d.value}`).join(";")}}`,
      );
    }
  }
  return findings;
}

// 静态架构门禁：禁止 Vite/Rolldown 构建把顶层及共享宿主 ESM 模块（由 app.js / workspace-preview.js / events-client.js
// 或资产目录直接提供）再次打包内联进 assets/harness/app/**/*.js，否则双份 channels.js / diagnostics.js / core/request-scheduler.js
// 会在冷启动时造成状态/请求调度器单例分裂并白白膨胀 8 MiB 内嵌资源预算（OPT-054）。
export const HOST_RUNTIME_SINGLETON_SIGNATURES = Object.freeze([
  Object.freeze({ module: "channels.js", marker: "第二通道发现暂不可用" }),
  Object.freeze({ module: "diagnostics.js", marker: "diagnostics-snapshot" }),
  Object.freeze({ module: "events-client.js", marker: "elves-events-v4" }),
  Object.freeze({ module: "platform.js", marker: "ambient-light-subscribe" }),
  Object.freeze({ module: "pwa.js", marker: "elves-pwa-state" }),
  Object.freeze({ module: "recovery-store.js", marker: "elves-input-recovery-v1" }),
  Object.freeze({ module: "core/request-scheduler.js", marker: "sideAuxActive" }),
  Object.freeze({ module: "core/object-capabilities.js", marker: "目标归属已失效，请重新打开菜单" }),
  Object.freeze({ module: "core/action-guards.js", marker: "owned_elsewhere" }),
  Object.freeze({ module: "features/appearance/theme.js", marker: "elves-has-remote-background-v1" }),
  Object.freeze({ module: "features/quotes/model.js", marker: "所选内容为空或不支持引用" }),
  Object.freeze({ module: "session-status.js", marker: "侧边会话执行异常" }),
  Object.freeze({ module: "background-tasks.js", marker: "后台命令仍在运行" }),
]);

// 用户要求与架构硬门禁（OPT-054；2027-01-02 用户指定将总上限由 8 MiB 调整为 16 MiB）：
// 1. assets/harness/app 全部产物总字节 <= 16,580_608 B（16 * 1024 * 1024 - 192 * 1024 = 16,192 KiB，
//    相对 build-workspace.mjs 的 MAX_TOTAL_BYTES = 16 MiB 硬上限保留 >= 192 KiB 余量，联动修改须同步核对两处）；
// 2. assets/harness/app/workspace-islands.js 在 /app/ 内的静态 import 递归闭包总字节 <= 1,310,720 B（1.25 MiB），确保独立预览页与首屏入口轻量按需分包。
export const WORKSPACE_APP_TOTAL_BYTES_BUDGET = 16_580_608;
export const WORKSPACE_ISLANDS_STATIC_CLOSURE_MAX_BYTES = 1_310_720;
export const WORKSPACE_WORKER_ENTRIES = Object.freeze([
  "app/document-worker.js",
  "app/image-worker.js",
  "app/highlight-worker.js",
  "app/pierre-diff-worker.js",
]);

export function extractAstModuleImportSpecifiers(fileName, sourceText) {
  const parsed = parseSync(fileName, sourceText, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    throw new Error(`${fileName}: ES module 语法解析失败：${parsed.errors[0].message}`);
  }
  const staticSpecifiers = new Set();
  for (const imp of parsed.module.staticImports) {
    const spec = imp.moduleRequest?.value;
    if (typeof spec === "string" && spec) staticSpecifiers.add(spec);
  }
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      const spec = entry.moduleRequest?.value;
      if (typeof spec === "string" && spec) staticSpecifiers.add(spec);
    }
  }
  const dynamicSpecifiers = new Set();
  walkAst(parsed.program, node => {
    if (node.type === "ImportExpression") {
      const spec = readStaticString(node.source);
      if (spec) dynamicSpecifiers.add(spec);
    }
  });
  return {
    staticSpecifiers: [...staticSpecifiers],
    dynamicSpecifiers: [...dynamicSpecifiers],
  };
}

export function findTopLevelDomHostAccesses(fileName, sourceText) {
  const parsed = parseSync(fileName, sourceText, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    throw new Error(`${fileName}: ES module 语法解析失败：${parsed.errors[0].message}`);
  }
  const domGlobals = new Set(["window", "document", "localStorage", "sessionStorage"]);
  const localFns = new Map();
  const collectDecl = stmt => {
    if (!stmt) return;
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
      localFns.set(stmt.id.name, stmt.body);
    } else if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations || []) {
        if (decl.id?.type === "Identifier" && decl.init && (decl.init.type === "FunctionExpression" || decl.init.type === "ArrowFunctionExpression")) {
          localFns.set(decl.id.name, decl.init.body);
        }
      }
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      collectDecl(stmt.declaration);
    } else if (stmt.type === "ExportDefaultDeclaration" && stmt.declaration?.type === "FunctionDeclaration" && stmt.declaration.id?.name) {
      localFns.set(stmt.declaration.id.name, stmt.declaration.body);
    }
  };
  for (const stmt of parsed.program.body || []) {
    collectDecl(stmt);
  }
  const hits = new Set();
  const visitedFns = new Set();
  const walkTopLevel = (node, parent) => {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      return;
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (node.superClass) walkTopLevel(node.superClass, node);
      for (const member of node.body?.body || []) {
        if (member.type === "StaticBlock") {
          for (const stmt of member.body || []) walkTopLevel(stmt, member);
        } else if (member.type === "PropertyDefinition" && member.static) {
          if (member.computed && member.key) walkTopLevel(member.key, member);
          if (member.value) walkTopLevel(member.value, member);
        } else if (member.computed && member.key) {
          walkTopLevel(member.key, member);
        }
      }
      return;
    }
    if (node.type === "UnaryExpression" && node.operator === "typeof") {
      return;
    }
    if (node.type === "CallExpression") {
      const callee = unwrapParens(node.callee);
      if (callee && (callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression")) {
        walkTopLevel(callee.body, callee);
      } else if (callee?.type === "Identifier" && localFns.has(callee.name) && !visitedFns.has(callee.name)) {
        visitedFns.add(callee.name);
        walkTopLevel(localFns.get(callee.name), null);
      }
    }
    if (node.type === "MemberExpression" && !node.computed) {
      const obj = unwrapParens(node.object);
      if (obj?.type === "Identifier" && obj.name === "globalThis" && node.property?.type === "Identifier" && domGlobals.has(node.property.name)) {
        hits.add(`globalThis.${node.property.name}`);
      }
    }
    if (node.type === "Identifier" && domGlobals.has(node.name)) {
      const isNonValueRef =
        parent &&
        ((parent.type === "MemberExpression" && !parent.computed && parent.property === node) ||
          (parent.type === "Property" && !parent.computed && parent.key === node) ||
          (parent.type === "MethodDefinition" && !parent.computed && parent.key === node) ||
          (parent.type === "VariableDeclarator" && parent.id === node));
      if (!isNonValueRef) {
        hits.add(node.name);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const child = node[key];
      if (!child || typeof child !== "object") continue;
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === "object" && typeof item.type === "string") {
            walkTopLevel(item, node);
          }
        }
      } else if (typeof child.type === "string") {
        walkTopLevel(child, node);
      }
    }
  };
  walkTopLevel(parsed.program, null);
  return [...hits].sort();
}

export function validateWorkspaceAppBuildBudgets({
  appFileSizes,
  sources,
  maxTotalBytes = WORKSPACE_APP_TOTAL_BYTES_BUDGET,
  maxIslandsStaticClosureBytes = WORKSPACE_ISLANDS_STATIC_CLOSURE_MAX_BYTES,
}) {
  const findings = [];
  const sizesMap = appFileSizes instanceof Map ? appFileSizes : new Map(Object.entries(appFileSizes || {}));
  const sourcesMap = sources instanceof Map ? sources : new Map(Object.entries(sources || {}));

  let totalBytes = 0;
  let appFileCount = 0;
  for (const [rawRel, size] of sizesMap.entries()) {
    const rel = String(rawRel).replaceAll("\\", "/");
    if (!isBuiltWorkspaceAppFile(rel)) continue;
    appFileCount++;
    totalBytes += Number(size) || 0;
  }

  if (appFileCount === 0) {
    findings.push("assets/harness/app/: 未发现任何工作区构建产物文件，请先执行 npm run workspace:build");
    return { findings, totalBytes: 0, closureBytes: 0, closureFiles: [] };
  }
  if (totalBytes > maxTotalBytes) {
    findings.push(
      `assets/harness/app/: 全部构建产物总字节数 ${totalBytes} B 超出预算上限 ${maxTotalBytes} B（超出 ${totalBytes - maxTotalBytes} B，距 16 MiB 硬上限安全余量不足 192 KiB）`,
    );
  }

  const entryFile = "app/workspace-islands.js";
  if (!sizesMap.has(entryFile) || !sourcesMap.has(entryFile)) {
    findings.push(`assets/harness/${entryFile}: 缺少工作区入口文件，无法校验静态导入闭包预算`);
    return { findings, totalBytes, closureBytes: 0, closureFiles: [] };
  }

  const visited = new Set();
  const closureFiles = [];
  let closureBytes = 0;

  const visit = rel => {
    if (visited.has(rel) || !isBuiltWorkspaceAppFile(rel)) return;
    visited.add(rel);
    if (!sizesMap.has(rel) || !sourcesMap.has(rel)) {
      findings.push(`assets/harness/${rel}: workspace-islands.js 静态闭包引用了缺失的 /app/ 产物模块`);
      return;
    }
    const size = Number(sizesMap.get(rel)) || 0;
    closureBytes += size;
    closureFiles.push({ file: rel, bytes: size });
    let specifiers;
    try {
      specifiers = extractAstModuleImportSpecifiers(rel, sourcesMap.get(rel)).staticSpecifiers;
    } catch (error) {
      findings.push(`assets/harness/${rel}: ${error?.message || String(error)}`);
      return;
    }
    for (const spec of specifiers) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      const target = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (isBuiltWorkspaceAppFile(target)) {
        visit(target);
      }
    }
  };

  visit(entryFile);

  if (closureBytes > maxIslandsStaticClosureBytes) {
    const topContributors = [...closureFiles]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map(item => `${item.file} (${item.bytes} B)`)
      .join("、");
    findings.push(
      `assets/harness/${entryFile}: 在 /app/ 内的静态导入递归闭包达 ${closureBytes} B（${closureFiles.length} 个文件），超出上限 ${maxIslandsStaticClosureBytes} B（1.25 MiB）；最大贡献项：${topContributors}`,
    );
  }

  return { findings, totalBytes, closureBytes, closureFiles };
}

export function validateWorkspaceAppRelativeImportsAndWorkers({ sources, resourceFileSet, workerEntries = WORKSPACE_WORKER_ENTRIES }) {
  const findings = [];
  const sourcesMap = sources instanceof Map ? sources : new Map(Object.entries(sources || {}));
  const resourcesSet = resourceFileSet instanceof Set ? resourceFileSet : new Set(resourceFileSet || []);
  const astSpecCache = new Map();

  const readSpecifiers = rel => {
    if (astSpecCache.has(rel)) return astSpecCache.get(rel);
    const code = sourcesMap.get(rel);
    if (typeof code !== "string") return { staticSpecifiers: [], dynamicSpecifiers: [] };
    const result = extractAstModuleImportSpecifiers(rel, code);
    astSpecCache.set(rel, result);
    return result;
  };

  const resolveRelTarget = (fromRel, specifier) => {
    const normalized = posix.normalize(posix.join(posix.dirname(fromRel), specifier));
    if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
      return null;
    }
    return normalized;
  };

  // 1. 遍历 assets/harness/app/**/*.js 的全部静态与动态相对导入目标，确认目标文件在资源集合与磁盘上 100% 存在。
  for (const [rawRel, code] of sourcesMap.entries()) {
    const rel = String(rawRel).replaceAll("\\", "/");
    if (!isBuiltWorkspaceAppFile(rel) || (!rel.endsWith(".js") && !rel.endsWith(".mjs")) || typeof code !== "string") continue;
    let parsedSpecs;
    try {
      parsedSpecs = readSpecifiers(rel);
    } catch (error) {
      findings.push(`assets/harness/${rel}: ${error?.message || String(error)}`);
      continue;
    }
    for (const [kind, list] of [
      ["静态", parsedSpecs.staticSpecifiers],
      ["动态", parsedSpecs.dynamicSpecifiers],
    ]) {
      for (const spec of list) {
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          findings.push(`assets/harness/${rel}: ${kind} import 包含非相对路径引用 "${spec}"，违反 /app/ 离线同源契约`);
          continue;
        }
        const targetRel = resolveRelTarget(rel, spec);
        if (!targetRel) {
          findings.push(`assets/harness/${rel}: ${kind} import 越过 assets/harness 目录边界：${spec}`);
          continue;
        }
        if (!resourcesSet.has(targetRel)) {
          findings.push(`assets/harness/${rel}: ${kind} import 目标在磁盘/网页资源清单中不存在：${spec}（解析为 assets/harness/${targetRel}）`);
        }
      }
    }
  }

  // 2. Web Worker 边界校验：4 个 Worker 入口的静态导入闭包不得引用顶层访问 window/document 的宿主模块。
  const topLevelDomCache = new Map();
  for (const workerEntry of workerEntries) {
    if (!sourcesMap.has(workerEntry)) {
      findings.push(`assets/harness/${workerEntry}: 缺少必需的 Web Worker 构建入口，无法执行 Worker 边界校验`);
      continue;
    }
    const visited = new Set();
    const walkWorkerClosure = rel => {
      if (visited.has(rel) || !sourcesMap.has(rel)) return;
      visited.add(rel);
      if (!isBuiltWorkspaceAppFile(rel)) {
        let domHits = topLevelDomCache.get(rel);
        if (!domHits) {
          try {
            domHits = findTopLevelDomHostAccesses(rel, sourcesMap.get(rel));
          } catch (error) {
            findings.push(`assets/harness/${rel}: Worker 边界静态分析失败：${error?.message || String(error)}`);
            domHits = [];
          }
          topLevelDomCache.set(rel, domHits);
        }
        if (domHits.length > 0) {
          findings.push(`assets/harness/${workerEntry}: Web Worker 静态导入闭包违规引用了顶层访问 ${domHits.join("/")} 的宿主模块 assets/harness/${rel}`);
        }
      }
      let specs;
      try {
        specs = readSpecifiers(rel).staticSpecifiers;
      } catch {
        return;
      }
      for (const spec of specs) {
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
        const targetRel = resolveRelTarget(rel, spec);
        if (targetRel) walkWorkerClosure(targetRel);
      }
    };
    walkWorkerClosure(workerEntry);
  }

  return findings;
}

export function validateNoDuplicatedHostRuntimeModules(sources) {
  const findings = [];
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  for (const [rawFile, text] of entries) {
    const file = String(rawFile).replaceAll("\\", "/");
    if (!isBuiltWorkspaceAppFile(file) || !file.endsWith(".js") || typeof text !== "string") continue;
    for (const { module, marker } of HOST_RUNTIME_SINGLETON_SIGNATURES) {
      if (text.includes(marker)) {
        findings.push(
          `assets/harness/${file}: 禁止将宿主共享运行时单例 ${module} 重新打包内联进 app/ 产物（命中标记 "${marker}"），请在 apps/elves-workspace/vite.config.ts 保持外部相对引用`,
        );
      }
    }
  }
  return findings;
}

// 静态架构规则（UI-045 / 阶段 3.8）：
// 禁止构建后工作区样式（app/*.css，必需 app/workspace-islands.css）与手写样式表（style.css / styles/*.css，必需 tokens.css / boot.css）
// 残留裸 `@media` `hover` / `pointer` / `any-hover` / `any-pointer`（含布尔形式）查询，且缺失必需 CSS 文件必须报错防静默漏报。
const REQUIRED_SURFACE_CSS_FILES = Object.freeze(["app/workspace-islands.css", "styles/tokens.css", "styles/boot.css"]);

export function validateNoRawHoverPointerMediaCss(textByFile) {
  const findings = [];
  const rawHoverPointerRe = /@media[^{]*\(\s*(?:(?:any-)?hover|(?:any-)?pointer)(?:\s*:\s*[^)]+)?\s*\)/gi;
  const map = new Map();
  const entries = textByFile instanceof Map ? textByFile.entries() : Object.entries(textByFile || {});
  for (const [rawFile, text] of entries) {
    if (typeof text !== "string") continue;
    map.set(String(rawFile).replaceAll("\\", "/"), text);
  }
  for (const reqFile of REQUIRED_SURFACE_CSS_FILES) {
    const content = map.get(reqFile);
    if (typeof content !== "string" || !content.trim()) {
      findings.push(`assets/harness/${reqFile}: 缺少必需样式表，无法完成裸 @media hover/pointer 零残留门禁校验（请先执行 npm run workspace:build）`);
    }
  }
  for (const [rel, text] of map.entries()) {
    const isTargetCss = rel === "style.css" || (rel.startsWith("styles/") && rel.endsWith(".css")) || (rel.startsWith("app/") && rel.endsWith(".css"));
    if (!isTargetCss) continue;
    const stripped = stripCssComments(text);
    const matches = stripped.match(rawHoverPointerRe) || [];
    if (matches.length > 0) {
      findings.push(
        `assets/harness/${rel}: 禁止残留裸 @media hover/pointer 媒体查询（命中 ${matches.length} 处，示例：${matches.slice(0, 3).join(" | ")}），请改用 :root[data-ui-surface] 或 Tailwind surface-mobile/surface-desktop 变体`,
      );
    }
  }
  return findings;
}

// 静态架构规则（侧边会话原生化架构不变量）：
// 全端 assets/harness 下（JS/MJS/CSS/HTML，排除 vendor/*.esm.js）禁止回流旧 iframe / postMessage / /side-thread 遗留逻辑。
export function validateNoLegacyIframeSideThread(textByFile) {
  const forbiddenFrontend =
    /workspaceSidePanel|mountWorkspaceSideThread|requestWorkspaceMediaPreview|installSidePanelAppearanceSync|syncWorkspaceSidePanelState|elves-side-panel|elves-workspace-open-file|elves-create-side-thread|elves-workspace-media-preview|elves-side-thread-read|\/side-thread|workspace-side-thread/;
  const findings = [];
  const entries = textByFile instanceof Map ? textByFile.entries() : Object.entries(textByFile || {});
  for (const [file, text] of entries) {
    const rel = String(file);
    if (rel.endsWith(".esm.js") || typeof text !== "string") continue;
    const match = forbiddenFrontend.exec(text);
    if (match) {
      findings.push(`assets/harness/${rel}: 禁止残留旧 iframe/postMessage/side-thread 遗留标识 "${match[0]}"`);
    }
  }
  return findings;
}

const DIRECT_STATE_SETTER_IMPORTS = new Set(["setSelectedId", "setThread", "setTurns", "setSelectionVersion", "setSelectionToken", "setCreating"]);

const SHELL_MAIN_STATE_IMPORTS = new Set([
  "selectedId",
  "thread",
  "turns",
  "creating",
  "selectionVersion",
  "selectionToken",
  "setSelectedId",
  "setThread",
  "setTurns",
  "setSelectionVersion",
  "setSelectionToken",
]);

const LEGACY_MIRROR_EXPORT_NAMES = new Set([
  "queueVersion",
  "notifiedQueue",
  "notifiedQueueEdits",
  "queueSnapshotVersion",
  "retiredQueueEpochs",
  "goalVersion",
  "notifiedGoal",
  "questionVersion",
  "notifiedQuestions",
  "fastModeVersion",
  "tokenUsageVersion",
  "notifiedTokenUsage",
  "statusVersion",
  "notifiedStatus",
  "notifiedPassiveTurnId",
  "notifiedPassiveStartedAtMs",
  "approvalSignature",
  "approvalResizeObserver",
  "selectedModel",
  "selectedEffort",
  "modelChoiceVersion",
  "selectedGoal",
  "selectedScheduledAt",
  "selectedSkills",
  "setQueueVersion",
  "setNotifiedQueue",
  "setNotifiedQueueEdits",
  "setQueueSnapshotVersion",
  "setGoalVersion",
  "setNotifiedGoal",
  "setQuestionVersion",
  "setNotifiedQuestions",
  "setFastModeVersion",
  "setTokenUsageVersion",
  "setNotifiedTokenUsage",
  "setStatusVersion",
  "setNotifiedStatus",
  "setNotifiedPassiveState",
]);

function isRootedInReadMainSessionState(expr) {
  let cur = unwrapParens(expr);
  if (cur?.type === "ChainExpression") cur = unwrapParens(cur.expression);
  let hasMemberAccess = false;
  while (cur) {
    if (cur.type === "ChainExpression") {
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (cur.type === "MemberExpression") {
      hasMemberAccess = true;
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "CallExpression") {
      const callee = unwrapParens(cur.callee);
      if (hasMemberAccess && callee?.type === "Identifier" && callee.name === "readMainSessionState") {
        return true;
      }
      if (hasMemberAccess && callee?.type === "MemberExpression") {
        cur = unwrapParens(callee.object);
        continue;
      }
    }
    break;
  }
  return false;
}

// 静态架构规则（主会话单源与单向写边界）：
// 1. 全仓禁止通过 readMainSessionState() 原地写入属性，也禁止回流已删除的 core/main-session-bridge.js 与旧双轨平行副本 features/conversation/pane-composer.js；
// 2. features/ 下所有模块禁止从 core/state.js 导入主会话写接口，features/shell.js 禁止从 core/state.js 导入主会话全局状态；
// 3. 全仓禁止重新导出已迁入面板实例的模块级主会话副本状态或镜像 setter。
// 全部结构规则均走 oxc-parser ESTree AST，不受多行折行、注释换行、链式调用或初始化器影响。
export function validateSingleSourceMainSessionBoundary(sources, tsOverride = null) {
  const findings = [];
  const legacyBridgeMarkerRe =
    /\b(isMainHost|hostMode|hostComposerDom|syncHostMirrors|syncMainSessionGlobals|syncMainGlobals|main-session-bridge|mainHandler|hasMainState|hasPaneState)\b/;
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const runtime = getCheckAssetsTypeScript(tsOverride);

  for (const [file, text] of entries) {
    const rel = String(file);
    if (rel.startsWith("vendor/") || isBuiltWorkspaceAppFile(rel) || typeof text !== "string") continue;
    if (rel === "core/main-session-bridge.js" || rel === "features/conversation/pane-composer.js") {
      findings.push(`assets/harness/${rel}: 禁止恢复已归零删除的旧主会话过渡桥接或平行副本模块`);
    }
    if (legacyBridgeMarkerRe.test(text)) {
      findings.push(`assets/harness/${rel}: 禁止回流旧双轨主会话桥接、mainHandler 或镜像同步标记`);
    }

    let program;
    try {
      program = parseHarnessJsAst(runtime, rel, text);
    } catch (error) {
      findings.push(`assets/harness/${rel}: 静态语法分析失败：${error?.message || String(error)}`);
      continue;
    }
    let hasReadMainWrite = false;
    let hasLegacyMirrorExport = false;
    let hasDirectSetterImport = false;
    let hasShellMainStateImport = false;

    walkAst(program, node => {
      if (node.type === "AssignmentExpression" && isRootedInReadMainSessionState(node.left)) {
        hasReadMainWrite = true;
      } else if (node.type === "UpdateExpression" && (node.operator === "++" || node.operator === "--") && isRootedInReadMainSessionState(node.argument)) {
        hasReadMainWrite = true;
      } else if (node.type === "ExportNamedDeclaration") {
        if (node.declaration?.type === "VariableDeclaration") {
          for (const decl of node.declaration.declarations || []) {
            const bound = [];
            collectPatternIdentifiers(decl.id, bound);
            if (bound.some(id => LEGACY_MIRROR_EXPORT_NAMES.has(id.name))) {
              hasLegacyMirrorExport = true;
            }
          }
        } else if (node.declaration?.type === "FunctionDeclaration" && node.declaration.id && LEGACY_MIRROR_EXPORT_NAMES.has(node.declaration.id.name)) {
          hasLegacyMirrorExport = true;
        }
        for (const spec of node.specifiers || []) {
          const exportedName = spec.exported?.name || spec.exported?.value || spec.local?.name;
          if (LEGACY_MIRROR_EXPORT_NAMES.has(exportedName)) {
            hasLegacyMirrorExport = true;
          }
        }
      } else if (node.type === "ImportDeclaration") {
        const spec = readStaticString(node.source) || "";
        if (rel.startsWith("features/") && /core\/state\.js$/.test(spec)) {
          for (const el of node.specifiers || []) {
            if (el.type !== "ImportSpecifier") continue;
            const importedName = el.imported?.name || el.imported?.value || el.local?.name;
            if (DIRECT_STATE_SETTER_IMPORTS.has(importedName)) {
              hasDirectSetterImport = true;
            }
          }
        }
        if (rel === "features/shell.js" && spec === "../core/state.js") {
          for (const el of node.specifiers || []) {
            if (el.type !== "ImportSpecifier") continue;
            const importedName = el.imported?.name || el.imported?.value || el.local?.name;
            if (SHELL_MAIN_STATE_IMPORTS.has(importedName)) {
              hasShellMainStateImport = true;
            }
          }
        }
      }
    });

    if (hasReadMainWrite) {
      findings.push(`assets/harness/${rel}: 禁止经 readMainSessionState() 原地写入只读状态属性`);
    }
    if (hasLegacyMirrorExport) {
      findings.push(`assets/harness/${rel}: 禁止重新导出模块级主会话排队/目标/问答/Fast/用量/模型副本或镜像 setter`);
    }
    if (hasDirectSetterImport) {
      findings.push(`assets/harness/${rel}: 禁止直接从 core/state.js 导入主会话写接口，须经主面板实例单源持有`);
    }
    if (hasShellMainStateImport) {
      findings.push(`assets/harness/${rel}: 禁止直接从 core/state.js 导入主会话全局状态或写接口`);
    }
  }
  return findings;
}

const ENGLISH_EFFORT_VALUES = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const ENGLISH_EFFORT_LABELS = new Set(["Minimal", "Low", "Medium", "High", "Xhigh"]);
const DUPLICATE_EFFORT_SECONDARY_KEYS = new Set(["low", "medium", "high"]);
const PROMPT_EDITOR_IDENT_NAMES = new Set(["prompt", "mainPrompt", "promptEl"]);

function isPromptEditorFocusTarget(recvNode) {
  let recv = unwrapParens(recvNode);
  if (recv?.type === "ChainExpression") recv = unwrapParens(recv.expression);
  if (!recv) return false;
  if (recv.type === "Identifier" && PROMPT_EDITOR_IDENT_NAMES.has(recv.name)) {
    return true;
  }
  if (recv.type === "CallExpression") {
    const callee = unwrapParens(recv.callee);
    if (callee?.type === "Identifier") {
      if (PROMPT_EDITOR_IDENT_NAMES.has(callee.name) && (recv.arguments || []).length === 0) {
        return true;
      }
      if (callee.name === "getMainPaneRef" && (recv.arguments || []).length >= 1 && readStaticString(recv.arguments[0]) === "prompt") {
        return true;
      }
    }
  }
  if (recv.type === "MemberExpression" && !recv.computed && recv.property?.type === "Identifier" && recv.property.name === "prompt") {
    const obj = unwrapParens(recv.object);
    if (obj?.type === "Identifier" && obj.name === "refs") {
      return true;
    }
  }
  return false;
}

// 静态架构契约门禁（AST + 字面量混合校验）：
// 1. 全仓 icon("...") 与 createMenuItem(..., { icon: "..." }) 必须已在 ui/icons.js 注册；
// 2. 全仓 /api/action/<name> 与 mutate("<name>") 必须在 Rust 后端 http_api.rs 写动作白名单内；
// 3. 禁止已废弃幽灵选择器 .workspace-reader-dock 回归；
// 4. 禁止在 display-labels.js 之外重复定义 effortLabels、英文思考深度选项表或思考深度映射字典，禁止回流旧称（UI-004）；
// 5. 业务模块禁止绕过 focusPromptEditor 裸调编辑器 .focus()。
// 全部结构规则经 oxc-parser ESTree AST 解析，不受 Biome 多行折行、尾逗号或超长对象属性展开影响。
export function validateStaticArchitectureContracts(sources, { registeredIcons = new Set(), allowedActions = new Set(), ts: tsOverride = null } = {}) {
  const findings = [];
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const runtime = getCheckAssetsTypeScript(tsOverride);

  for (const [rawFile, text] of entries) {
    const file = String(rawFile);
    if (file.startsWith("vendor/") || isBuiltWorkspaceAppFile(file) || typeof text !== "string") continue;
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, "")).replace(/(^|[^:\\])\/\/.*$/gm, "$1");

    if (allowedActions.size) {
      for (const match of stripped.matchAll(/\/api\/action\/([a-zA-Z0-9_]+)/g)) {
        if (!allowedActions.has(match[1])) {
          findings.push(`assets/harness/${file}: 调用了后端 http_api.rs 白名单之外的操作 /api/action/${match[1]}`);
        }
      }
    }
    if (stripped.includes(".workspace-reader-dock")) {
      findings.push(`assets/harness/${file}: 禁止使用不存在的幽灵选择器 .workspace-reader-dock，请统一使用 .workspace-reader`);
    }
    if (/推理等级|推理强度|思路深度|思考等级/.test(stripped)) {
      findings.push(`assets/harness/${file}: 界面文案禁止使用旧称“推理等级/推理强度/思路深度/思考等级”，请统一使用“思考深度”`);
    }

    let program;
    try {
      program = parseHarnessJsAst(runtime, file, text);
    } catch (error) {
      findings.push(`assets/harness/${file}: 静态语法分析失败：${error?.message || String(error)}`);
      continue;
    }
    let hasDuplicateEffortLabelsVar = false;
    let hasEnglishEffortOption = false;
    let hasDuplicateEffortMap = false;
    let hasBarePromptFocus = false;

    walkAst(program, node => {
      if (node.type === "CallExpression") {
        let callee = unwrapParens(node.callee);
        if (callee?.type === "ChainExpression") callee = unwrapParens(callee.expression);

        if (file !== "ui/icons.js") {
          if (callee?.type === "Identifier" && callee.name === "icon" && (node.arguments || []).length >= 1) {
            const iconName = readStaticString(node.arguments[0]);
            if (iconName !== null && /^[A-Za-z0-9_]+$/.test(iconName) && !registeredIcons.has(iconName)) {
              findings.push(`assets/harness/${file}: 调用了未注册的图标名 icon("${iconName}")`);
            }
          }
          const isCreateMenuItem =
            callee &&
            ((callee.type === "Identifier" && callee.name === "createMenuItem") ||
              (callee.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier" && callee.property.name === "createMenuItem"));
          if (isCreateMenuItem) {
            for (const arg of node.arguments || []) {
              const obj = unwrapParens(arg);
              if (!obj || obj.type !== "ObjectExpression") continue;
              for (const prop of obj.properties || []) {
                if (prop.type !== "Property" || prop.kind !== "init") continue;
                if (getPropertyNameText(prop) !== "icon") continue;
                const iconName = readStaticString(prop.value);
                if (iconName !== null && /^[A-Za-z0-9_]+$/.test(iconName) && !registeredIcons.has(iconName)) {
                  findings.push(`assets/harness/${file}: createMenuItem 使用了未注册图标名 "${iconName}"`);
                }
              }
            }
          }
        }

        if (allowedActions.size && callee?.type === "Identifier" && callee.name === "mutate" && (node.arguments || []).length >= 1) {
          const actionName = readStaticString(node.arguments[0]);
          if (actionName !== null && /^[a-zA-Z0-9_]+$/.test(actionName) && !allowedActions.has(actionName)) {
            findings.push(`assets/harness/${file}: mutate("${actionName}") 不在后端 http_api.rs 白名单内`);
          }
        }

        if (
          file.startsWith("features/") &&
          file !== "features/composer/prompt-editor.js" &&
          callee?.type === "MemberExpression" &&
          !callee.computed &&
          callee.property?.type === "Identifier" &&
          callee.property.name === "focus" &&
          isPromptEditorFocusTarget(callee.object)
        ) {
          hasBarePromptFocus = true;
        }
      } else if (file !== "display-labels.js") {
        if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "effortLabels" && node.init) {
          hasDuplicateEffortLabelsVar = true;
        } else if (node.type === "ObjectExpression") {
          let englishValue = null;
          let englishLabel = null;
          let hasXhighString = false;
          let hasSecondaryEffortString = false;
          for (const prop of node.properties || []) {
            if (prop.type !== "Property" || prop.kind !== "init") continue;
            const key = getPropertyNameText(prop);
            if (!key) continue;
            if (key === "value") {
              const val = readStaticString(prop.value);
              if (val !== null && ENGLISH_EFFORT_VALUES.has(val)) englishValue = val;
            } else if (key === "label") {
              const val = readStaticString(prop.value);
              if (val !== null && ENGLISH_EFFORT_LABELS.has(val)) englishLabel = val;
            }
            if (key === "xhigh" && isStringLikeLiteral(prop.value)) {
              hasXhighString = true;
            } else if (DUPLICATE_EFFORT_SECONDARY_KEYS.has(key) && isStringLikeLiteral(prop.value)) {
              hasSecondaryEffortString = true;
            }
          }
          if (englishValue && englishLabel) hasEnglishEffortOption = true;
          if (hasXhighString && hasSecondaryEffortString) hasDuplicateEffortMap = true;
        }
      }
    });

    if (hasDuplicateEffortLabelsVar) {
      findings.push(`assets/harness/${file}: 禁止在 display-labels.js 之外重复定义 effortLabels，请直接从 display-labels.js 导入`);
    }
    if (hasEnglishEffortOption) {
      findings.push(
        `assets/harness/${file}: 禁止在页面内手写英文思考深度选项表，请统一复用 display-labels.js 的 buildReasoningEffortOptions / formatReasoningEffortLabel`,
      );
    }
    if (hasDuplicateEffortMap) {
      findings.push(`assets/harness/${file}: 禁止在 display-labels.js 之外重复定义思考深度映射字典，请统一从 display-labels.js 导入`);
    }
    if (hasBarePromptFocus) {
      findings.push(
        `assets/harness/${file}: 禁止直接裸调编辑器 .focus()，请统一使用 features/composer/prompt-editor.js 的 focusPromptEditor(prompt, { intent })`,
      );
    }
  }

  return findings;
}

async function runCheckHarnessAssets() {
  const root = resolve(import.meta.dirname, "..");
  const assetRoot = resolve(root, "assets/harness");

  const localImports = extractLocalImports;

  // 模块分层：ui 为通用组件，不依赖会话业务；core 为跨领域状态与基础设施，不依赖功能模块；
  // features 为业务功能模块；app.js 为入口。根目录的既有独立模块不得反向依赖上述分层。
  function layer(file) {
    if (file === "app.js" || file === "workspace-preview.js") return "entry";
    const top = file.split("/")[0];
    return ["ui", "core", "features", "app"].includes(top) ? top : "root";
  }
  const forbiddenLayers = {
    root: ["core", "features", "entry"],
    ui: ["core", "features", "entry"],
    core: ["features", "entry"],
    features: ["entry"],
    // assets/harness/app/ 为工作区 React/TS 编译产物，外部引用 root/core/features 宿主共享唯一真源（OPT-054），仅禁止反向依赖入口 app.js。
    app: ["entry"],
    entry: [],
  };

  const errors = [];
  const resources = await listHarnessUiResources(assetRoot);
  const jsFiles = resources.filter(resource => resource.file.endsWith(".js") || resource.file.endsWith(".mjs")).map(resource => resource.file);
  for (const file of separatelyServedResources) if (file.endsWith(".js")) jsFiles.push(file);
  const sources = new Map();

  for (const file of jsFiles.sort()) {
    const path = resolve(assetRoot, file);
    const source = await readFile(path);
    sources.set(file, source.toString("utf8"));
    for (const specifier of localImports(source.toString("utf8"))) {
      const target = resolve(dirname(path), specifier);
      if (!target.startsWith(`${assetRoot}${sep}`)) {
        errors.push(`${relative(root, path)}: import 越过远程资源目录：${specifier}`);
        continue;
      }
      const targetFile = relative(assetRoot, target).split(sep).join("/");
      if (!resources.some(resource => resource.file === targetFile)) {
        errors.push(`${relative(root, path)}: import 目标不是已提供的网页资源：${specifier}`);
        continue;
      }
      if (forbiddenLayers[layer(file)].includes(layer(targetFile)))
        errors.push(`${relative(root, path)}: 分层违规，${layer(file)} 模块不能依赖 ${layer(targetFile)} 模块：${specifier}`);
    }
  }

  // 静态 import 不得成环（2026-11-15 用户要求完整分层重构、消除循环依赖）：环会让模块求值顺序依赖入口导入次序，
  // 加载期读取未初始化的绑定即报错。下层需要调用上层时经 core/actions.js 的注册动作反转依赖，
  // 见 docs/harness-web-architecture.md；动态 import 的可选模块不参与求值顺序，不计入。
  {
    const graph = new Map(
      [...sources].map(([file, text]) => [
        file,
        [...localImports(text, { dynamic: false })]
          .map(specifier => posix.normalize(posix.join(posix.dirname(file), specifier)))
          .filter(target => sources.has(target)),
      ]),
    );
    let index = 0;
    const order = new Map(),
      low = new Map(),
      stack = [],
      onStack = new Set();
    const visit = file => {
      order.set(file, index);
      low.set(file, index);
      index++;
      stack.push(file);
      onStack.add(file);
      for (const target of graph.get(file)) {
        if (!order.has(target)) {
          visit(target);
          low.set(file, Math.min(low.get(file), low.get(target)));
        } else if (onStack.has(target)) low.set(file, Math.min(low.get(file), order.get(target)));
      }
      if (low.get(file) !== order.get(file)) return;
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== file);
      if (component.length === 1 && !graph.get(file).includes(file)) return;
      // 给出分量内一条最短的具体环，便于定位应反转或下沉的依赖
      const inside = new Set(component),
        start = component.sort()[0],
        previous = new Map([[start, null]]),
        queue = [start];
      let cycle = null;
      while (queue.length && !cycle) {
        const current = queue.shift();
        for (const target of graph.get(current)) {
          if (!inside.has(target)) continue;
          if (target === start) {
            cycle = [current];
            break;
          }
          if (!previous.has(target)) {
            previous.set(target, current);
            queue.push(target);
          }
        }
      }
      for (let node = cycle && previous.get(cycle[0]); node; node = previous.get(node)) cycle.unshift(node);
      errors.push(`静态 import 存在循环依赖（${component.length} 个模块）：${[...(cycle || component), start].join(" → ")}`);
    };
    for (const file of [...graph.keys()].sort()) if (!order.has(file)) visit(file);
  }

  // 用户要求缩短编译：在同一个 Node 子进程内完成全部模块的语法解析和链接，避免逐文件启动进程。
  // 具名导入须在目标模块中存在：用 V8 只链接、不执行全部模块，缺失或冲突的导出会在链接阶段报错。
  // 浏览器遇到这类错误会整页无法加载，而截取源码的 vm 测试无法发现，因此作为静态门禁。
  const linkCheck = spawnHiddenSync(
    process.execPath,
    [
      "--experimental-vm-modules",
      "--no-warnings",
      "--input-type=module",
      "-e",
      `
  import vm from "node:vm";
  const sources = JSON.parse(await new Promise(resolve => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => data += chunk);
    process.stdin.on("end", () => resolve(data));
  }));
  const context = vm.createContext({});
  const modules = new Map(), failures = [];
  for (const [identifier, source] of sources) {
    try { modules.set(identifier, new vm.SourceTextModule(source, { identifier, context })); }
    catch (error) { failures.push(identifier + "：ES module 语法检查失败：" + error.message); }
  }
  const linker = specifier => (_, referencing) => {
    const found = modules.get(new URL(specifier, referencing.identifier).href);
    if (!found) throw new Error("未找到模块：" + specifier);
    return found;
  };
  for (const [identifier, module] of modules) {
    if (module.status !== "unlinked") continue;
    try { await module.link((specifier, referencing) => linker(specifier)(null, referencing)); }
    catch (error) { failures.push(identifier + "：" + error.message); }
  }
  if (failures.length) { console.log(failures.join("\\n")); process.exitCode = 1; }
`,
    ],
    {
      // 构建检查可能由无控制台的客户端启动；由 spawnHiddenSync 统一强制无窗口运行。
      // 源码通过 stdin 传递，使用父进程已读取的同一份内容，避免重复 IO 及 Windows 命令行长度限制。
      input: JSON.stringify([...sources].map(([file, source]) => [pathToFileURL(resolve(assetRoot, file)).href, source])),
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (linkCheck.error) throw linkCheck.error;
  if (linkCheck.status !== 0) {
    // 同一处错误会在所有依赖它的模块上重复出现：按错误去重，并按导入语句定位实际写错的模块。
    const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lines = `${linkCheck.stdout || ""}${linkCheck.stderr || ""}`.trim().split("\n").filter(Boolean);
    if (!lines.length) errors.push(`ES module 检查进程异常退出：${linkCheck.status ?? linkCheck.signal ?? "未知原因"}`);
    for (const message of new Set(lines.map(line => line.slice(line.indexOf("：") + 1)))) {
      const missing = message.match(/The requested module '([^']+)' does not provide an export named '([^']+)'/);
      const importers = missing
        ? [...sources]
            .filter(([, text]) =>
              new RegExp(`import\\s*\\{[^}]*\\b${escapeRegExp(missing[2])}\\b[^}]*\\}\\s*from\\s*["']${escapeRegExp(missing[1])}["']`).test(text),
            )
            .map(([file]) => `assets/harness/${file}`)
        : [];
      errors.push(`ES module 链接检查失败${importers.length ? `（${importers.join("、")}）` : ""}：${message}`);
    }
  }

  // 链接检查只核对“导入了但对方没导出”；用了却没导入的名字要到运行时才暴露，页面里有同名 id 的元素时还会被浏览器
  // 变成同名全局变量，表现为“notice is not a function”。因此再用 TypeScript 的名称解析核对一遍（约 3 秒，不含 vendor）。
  // TypeScript 随管理端前端安装（CI 均先在 apps/elves-management 执行 npm ci）；缺少必需依赖时必须以非零状态失败，禁止静默跳过并输出“均有效”。
  const tsPackageJson = process.env.HARNESS_TS_PACKAGE_JSON || resolve(root, "package.json");
  let loadedTs = loadTypeScript(tsPackageJson);
  if (!loadedTs && !process.env.HARNESS_TS_PACKAGE_JSON) {
    loadedTs = loadTypeScript(resolve(root, "apps/elves-management/package.json"));
  }
  if (!loadedTs) {
    errors.push("未找到 TypeScript，无法执行网页模块的未声明名字、重复属性键、重复声明与未使用变量/导入检查（请在仓库根目录执行 npm ci）。");
  } else {
    const checked = new Map(
      [...sources].filter(([file]) => !file.startsWith("vendor/") && !isBuiltWorkspaceAppFile(file)).map(([file, text]) => [resolve(assetRoot, file), text]),
    );
    const fmt = finding => (finding.file.includes(":") ? finding.file : relative(root, finding.file));
    for (const [absFile, text] of checked) {
      try {
        const { undeclared, duplicates, redeclared, unused } = analyzeHarnessModules(loadedTs, new Map([[absFile, text]]));
        for (const finding of undeclared) errors.push(`${fmt(finding)}:${finding.line}: 使用了没有导入也没有声明的名字 ${finding.name}`);
        for (const finding of duplicates) errors.push(`${fmt(finding)}:${finding.line}: 对象字面量存在重复属性键 ${finding.name}`);
        for (const finding of redeclared) errors.push(`${fmt(finding)}:${finding.line}: 存在重复声明 ${finding.name}`);
        for (const finding of unused) errors.push(`${fmt(finding)}:${finding.line}: 存在未使用的声明或导入 ${finding.name}`);
      } catch (error) {
        errors.push(`${relative(root, absFile)}: 静态语法分析失败：${error?.message || String(error)}`);
      }
    }
  }

  // 静态架构契约门禁：
  // 1. 全仓 icon("...") 与 createMenuItem(..., { icon: "..." }) 必须已在 ui/icons.js 注册，杜绝空白图标回归；
  // 2. 全仓 /api/action/<name> 与 mutate("<name>") 字面量必须在 Rust 后端 http_api.rs 写动作白名单内；
  // 3. 禁止已废弃幽灵选择器 .workspace-reader-dock 回归；
  // 4. 禁止在 display-labels.js 之外重复定义思考深度字典或英文思考深度选项表，禁止回流旧称“推理等级”“推理强度”“思路深度”“思考等级”（UI-004）。
  if (loadedTs) {
    const hasLegacyIconsFile = sources.has("ui/icons.js");
    const iconsSource = sources.get("ui/icons.js") || "";
    const iconsPathsBlock = iconsSource.match(/const paths = \{([\s\S]*?)\n\s*\};/)?.[1] || iconsSource;
    const registeredIcons = hasLegacyIconsFile ? new Set([...iconsPathsBlock.matchAll(/(?:^|[{,\s])([a-zA-Z0-9_]+)\s*:\s*['"`]/gm)].map(m => m[1])) : new Set();
    if (hasLegacyIconsFile && !registeredIcons.size) {
      errors.push("未能从 assets/harness/ui/icons.js 提取已注册图标列表，无法校验前端图标名");
    }
    const httpApiRs = await readFile(resolve(root, "crates/elves-harness/src/http_api.rs"), "utf8");
    // 使用 [^)]* 严格限定在 action() 的 matches! 块内，避免跨函数误吞 execute_read_value 中的读动作；提取为空必须报错，禁止静默跳过校验。
    const actionBlock =
      httpApiRs.match(/if !matches!\(\s*action\.as_str\(\),([^)]*)\)\s*\{\s*return Err\(ApiError::new\(404,\s*"不支持的会话操作"\)\);/)?.[1] || "";
    const allowedActions = new Set([...actionBlock.matchAll(/"([a-zA-Z0-9_]+)"/g)].map(m => m[1]));
    if (!allowedActions.size) {
      errors.push("未能从 crates/elves-harness/src/http_api.rs 提取 HTTP 写动作白名单，无法校验网页动作名");
    }

    for (const msg of validateStaticArchitectureContracts(sources, { registeredIcons, allowedActions, ts: loadedTs })) {
      errors.push(msg);
    }
  }

  // 入口的静态依赖须全部在 index.html 中预加载，避免首屏逐层发现模块；动态导入的可选模块与入口脚本自身不预加载。
  // 与 scripts/sync-harness-preloads.mjs 共用同一静态闭包与标记区校验逻辑，失配时直接提示一键同步命令（ARCH-007）。
  const preloadSync = await syncHarnessPreloads(root, { write: false });
  const closure = new Set(preloadSync.closure);
  if (!preloadSync.ok) {
    for (const msg of preloadSync.errors) {
      errors.push(`${msg}（请运行 node scripts/sync-harness-preloads.mjs --write 一键修复）`);
    }
  }

  // 校验延迟按需模块依赖闭包：
  // 1. ProseMirror 编辑器叶子闭包与 Mermaid 均必须独立于 app.js 首屏静态闭包，并与 sw.js deferredResourcePaths 严格对齐；
  // 2. 防止后续向延迟子模块新增静态 import 后漏配 SW 延迟清单或意外拖入首屏 modulepreload。
  {
    const deferredEntries = [
      {
        entry: "features/composer/prosemirror-prompt.js",
        expectedDeps: [
          "/features/composer/prosemirror-prompt.js",
          "/features/composer/atom-icon-paths.js",
          "/vendor/prosemirror.esm.js",
          "/skill-path.js",
          "/features/composer/file-mentions.js",
          "/features/quotes/model.js",
          "/file-reference.js",
          "/session-status.js",
          "/background-tasks.js",
        ],
      },
      { entry: "vendor/mermaid.esm.js" },
    ];
    const deferredClosureOf = entry => {
      const visited = new Set();
      (function walk(file) {
        if (visited.has(file) || closure.has(file) || !sources.has(file)) return;
        visited.add(file);
        for (const specifier of localImports(sources.get(file), { dynamic: false })) {
          walk(posix.normalize(posix.join(posix.dirname(file), specifier)));
        }
      })(entry);
      return new Set([...visited].map(file => `/${file}`));
    };

    const swSource = sources.get("sw.js") || "";
    const swDeferredMatch = swSource.match(/const deferredResourcePaths = new Set\(\[([\s\S]*?)\]\);/);
    if (!swDeferredMatch) {
      errors.push("assets/harness/sw.js: 未找到 deferredResourcePaths 声明，无法校验延迟资源集合");
    }
    const swDeferredPaths = swDeferredMatch ? new Set([...swDeferredMatch[1].matchAll(/"(\/[^"]+)"/g)].map(m => m[1])) : new Set();

    const allDeferredModulePaths = new Set();
    for (const { entry, expectedDeps } of deferredEntries) {
      if (closure.has(entry)) {
        errors.push(`assets/harness/${entry}: 延迟入口被 app.js 静态导入，破坏首屏按需拆分`);
        continue;
      }
      const deps = deferredClosureOf(entry);
      for (const path of deps) allDeferredModulePaths.add(path);
      if (Array.isArray(expectedDeps)) {
        const expectedSet = new Set(expectedDeps);
        for (const path of [...deps].sort()) {
          if (!expectedSet.has(path)) {
            errors.push(`assets/harness/${entry}: 新增独占延迟依赖 ${path}，请同步更新 sw.js 与 check-harness-assets.mjs expectedDeps`);
          }
        }
        for (const path of [...expectedSet].sort()) {
          if (!deps.has(path)) {
            errors.push(`assets/harness/${entry}: expectedDeps 包含不再独占的陈旧条目 ${path}`);
          }
        }
      } else {
        const extra = [...deps].filter(path => path !== `/${entry}`).sort();
        if (extra.length) {
          errors.push(`assets/harness/${entry}: 新增独占延迟依赖 ${extra.join("、")}，请在 check-harness-assets.mjs 登记`);
        }
      }
    }
    if (swDeferredMatch) {
      for (const path of [...allDeferredModulePaths].sort()) {
        if (!swDeferredPaths.has(path)) {
          errors.push(`assets/harness/sw.js: deferredResourcePaths 缺少延迟模块 ${path}`);
        }
      }
      for (const path of [...swDeferredPaths].sort()) {
        const rel = path.slice(1);
        if (closure.has(rel)) {
          errors.push(`assets/harness/sw.js: deferredResourcePaths 包含已被 app.js 静态导入的模块 ${path}`);
        }
        if ((path.startsWith("/features/") || path.startsWith("/ui/") || path.startsWith("/core/")) && !allDeferredModulePaths.has(path)) {
          errors.push(`assets/harness/sw.js: deferredResourcePaths 包含不再由延迟入口独占的陈旧模块 ${path}`);
        }
      }
    }
  }

  // 校验内置主题目录 assets/harness/themes/：清单与各主题 JSON 必须符合统一主题文件协议，且无缺失或未登记的孤立文件。
  {
    const themeDir = resolve(assetRoot, "themes");
    try {
      const entries = await readdir(themeDir, { withFileTypes: true });
      const jsonFiles = entries
        .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
        .map(entry => entry.name)
        .sort();
      const manifestText = await readFile(resolve(themeDir, "index.json"), "utf8");
      const manifest = parseThemeManifest(manifestText);
      const listedFiles = new Set(["index.json"]);
      for (const item of manifest.themes) {
        listedFiles.add(item.file);
        try {
          const themeText = await readFile(resolve(themeDir, item.file), "utf8");
          parseThemeDocument(themeText, { expectedId: item.id });
        } catch (error) {
          errors.push(`assets/harness/themes/${item.file}: 主题文件校验失败：${error.message}`);
        }
      }
      for (const file of jsonFiles) {
        if (!listedFiles.has(file)) errors.push(`assets/harness/themes/${file}: 主题文件未在 themes/index.json 中登记`);
      }
    } catch (error) {
      errors.push(`assets/harness/themes/index.json: 无法读取或校验主题清单：${error.message}`);
    }
  }

  // 各端按同一目录规则生成网页资源清单；规则变化时须同步修改下列实现。
  const ruleImplementations = ["crates/elves-assets/build.rs", "apps/elves-android/app/build.gradle"];
  for (const implementation of ruleImplementations) {
    let text;
    try {
      text = await readFile(resolve(root, implementation), "utf8");
    } catch {
      errors.push(`${implementation}: 无法读取网页资源清单规则实现`);
      continue;
    }
    for (const name of separatelyServedResources) if (!text.includes(name)) errors.push(`${implementation}: 未排除独立提供的 ${name}`);
    for (const extension of Object.keys(harnessResourceContentTypes))
      if (!text.includes(`"${extension.slice(1)}"`)) errors.push(`${implementation}: 未按统一规则处理 .${extension.slice(1)} 资源`);
  }

  // 样式分层静态架构门禁（ARCH-007）：
  // 1. 校验核心物理分层 CSS（tokens / boot）均在网页资源清单中；
  // 2. 校验 style.css 首个 @import 之前仅允许 @charset 与唯一的 7 层 @layer 顺序声明语句（禁止多余 @layer、@layer {} 块或普通规则）；
  // 3. 校验递归 @import 零悬空、零越界、零循环，styles/*.css 零孤立未引用文件；
  // 4. 校验 @property 全部置于顶层（不包在 @layer 内），且全量 fullSheet.allRules 全部归属 7 层白名单（零未分层、零匿名 @layer {}、零拼错层名）。
  {
    const expectedStyleLayers = EXPECTED_STYLE_LAYERS;
    const expectedLayeredCssFiles = ["styles/tokens.css", "styles/boot.css"];
    const resourceFileSet = new Set(resources.map(resource => resource.file));

    for (const relCss of ["style.css", ...expectedLayeredCssFiles]) {
      if (!resourceFileSet.has(relCss)) {
        errors.push(`assets/harness/${relCss}: 分层样式文件缺失或未进入网页资源清单`);
      }
    }

    const entryStylePath = resolve(assetRoot, "style.css");
    let entryStyleText = "";
    try {
      entryStyleText = await readFile(entryStylePath, "utf8");
    } catch (error) {
      errors.push(`assets/harness/style.css: 无法读取样式入口文件：${error.message}`);
    }

    if (entryStyleText) {
      for (const msg of validateStyleEntryLayerPrelude(entryStyleText, expectedStyleLayers)) {
        errors.push(msg);
      }

      // 递归校验 @import 闭包：零悬空、零越界、零循环
      const importedCssFiles = new Set();
      const visitingStack = [];
      const visitedCss = new Set();

      async function walkCssImports(relFile) {
        const fullPath = resolve(assetRoot, relFile);
        if (visitingStack.includes(relFile)) {
          errors.push(`assets/harness/${relFile}: CSS @import 存在循环引用（${[...visitingStack, relFile].join(" → ")}）`);
          return;
        }
        if (visitedCss.has(relFile)) return;
        visitedCss.add(relFile);
        visitingStack.push(relFile);

        let text;
        try {
          text = await readFile(fullPath, "utf8");
        } catch (error) {
          errors.push(`assets/harness/${relFile}: 无法读取样式文件：${error.message}`);
          visitingStack.pop();
          return;
        }
        const parsed = parseCss(text, { source: relFile });
        for (const atRule of parsed.getAtRules("import")) {
          const href = String(atRule.href || "").trim();
          if (!href) {
            errors.push(`assets/harness/${relFile}: 存在无效的 @import 语句：${atRule.prelude}`);
            continue;
          }
          if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
            errors.push(`assets/harness/${relFile}: 禁止外部 CSS @import：${href}`);
            continue;
          }
          const cleanHref = href.split(/[?#]/)[0];
          const targetPath = cleanHref.startsWith("/") ? resolve(assetRoot, cleanHref.replace(/^\/+/, "")) : resolve(dirname(fullPath), cleanHref);
          if (!targetPath.startsWith(`${assetRoot}${sep}`)) {
            errors.push(`assets/harness/${relFile}: @import 越过网页资源目录：${href}`);
            continue;
          }
          const targetRel = relative(assetRoot, targetPath).split(sep).join("/");
          if (!resourceFileSet.has(targetRel)) {
            errors.push(`assets/harness/${relFile}: 悬空 @import，目标不是已提供的网页资源：${href}`);
            continue;
          }
          importedCssFiles.add(targetRel);
          await walkCssImports(targetRel);
        }
        visitingStack.pop();
      }

      await walkCssImports("style.css");

      // 校验 assets/harness/styles/ 下不存在孤立未引用的 .css 文件
      const stylesDir = resolve(assetRoot, "styles");
      try {
        const styleEntries = await readdir(stylesDir, { withFileTypes: true });
        const actualStyleCss = styleEntries
          .filter(entry => entry.isFile() && entry.name.endsWith(".css"))
          .map(entry => `styles/${entry.name}`)
          .sort();
        for (const relCss of actualStyleCss) {
          if (!importedCssFiles.has(relCss)) {
            errors.push(`assets/harness/${relCss}: 存在孤立未被引用的样式文件，请从 style.css 导入或清理`);
          }
        }
      } catch (error) {
        errors.push(`assets/harness/styles/: 无法扫描分层样式目录：${error.message}`);
      }

      clearHarnessCssCache();
      // 仅对手写分层样式入口 style.css（含递归 @import 的 styles/*.css）执行 7 层与 @property 门禁；
      // /app/workspace-islands.css 是 Tailwind v4 编译产物（自带 theme/utilities/properties 层），不混入手写 7 层校验。
      const fullSheet = loadHarnessCss(entryStylePath);
      const layeredProperties = fullSheet.getProperties().filter(prop => prop.layer.length > 0);
      if (layeredProperties.length > 0) {
        errors.push(
          `assets/harness/styles/: @property 规则必须置于文件顶层而不能包裹在 @layer 内（违规：${layeredProperties
            .map(p => p.name)
            .slice(0, 5)
            .join("、")}）`,
        );
      }
      // 全量普通样式规则必须全部显式归属 7 层白名单中的合法顶层 @layer（拦截未分层、匿名 @layer {} 及拼错层名）。
      for (const msg of validateLayeredCssRules(fullSheet.allRules, expectedStyleLayers)) {
        errors.push(msg);
      }
      // DESIGN.md 第 12.1 / 56.1 条：全仓 .ui-icon 及 icon() 扩展图标类禁止使用非零 padding/margin 承担布局职责。
      if (loadedTs) {
        for (const msg of validateIconSpacingRules(sources, fullSheet, loadedTs)) {
          errors.push(msg);
        }
      }
    }
  }

  // 静态架构门禁：全端零旧 iframe/postMessage/side-thread 遗留，以及主会话单源与单向写边界（迁自 conversation-pane.test.mjs）。
  {
    const staticScanFiles = new Map(sources);
    for (const resource of resources) {
      const rel = resource.file;
      if (staticScanFiles.has(rel) || rel.endsWith(".esm.js")) continue;
      if (/\.(?:css|html)$/i.test(rel)) {
        try {
          staticScanFiles.set(rel, await readFile(resolve(assetRoot, rel), "utf8"));
        } catch (error) {
          errors.push(`assets/harness/${rel}: 无法读取静态检查目标文件：${error.message}`);
        }
      }
    }
    for (const msg of validateNoLegacyIframeSideThread(staticScanFiles)) {
      errors.push(msg);
    }
    for (const msg of validateNoRawHoverPointerMediaCss(staticScanFiles)) {
      errors.push(msg);
    }
    for (const msg of validateNoDuplicatedHostRuntimeModules(sources)) {
      errors.push(msg);
    }
    // OPT-054 硬门禁：校验 assets/harness/app 总产物预算、workspace-islands.js 静态闭包上限、
    // 全部 /app/ 静态与动态相对导入目标存在性，以及 4 个 Web Worker 静态闭包不引用顶层访问 window/document 的宿主模块。
    const appFileSizes = new Map();
    const walkAppDirSizes = async currentDir => {
      let entries = [];
      try {
        entries = await readdir(currentDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const fullPath = resolve(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walkAppDirSizes(fullPath);
        } else if (entry.isFile()) {
          const rel = relative(assetRoot, fullPath).split(sep).join("/");
          const info = await stat(fullPath);
          appFileSizes.set(rel, info.size);
        }
      }
    };
    await walkAppDirSizes(resolve(assetRoot, "app"));
    const resourceFileSet = new Set(resources.map(resource => resource.file));
    const budgetCheck = validateWorkspaceAppBuildBudgets({ appFileSizes, sources });
    for (const msg of budgetCheck.findings) {
      errors.push(msg);
    }
    for (const msg of validateWorkspaceAppRelativeImportsAndWorkers({ sources, resourceFileSet })) {
      errors.push(msg);
    }
    if (loadedTs) {
      for (const msg of validateSingleSourceMainSessionBoundary(sources, loadedTs)) {
        errors.push(msg);
      }
    }
  }

  // 前端核心契约零构建 checkJs 静态类型防线（ARCH-003 阶段 1）：覆盖 tsconfig.harness-core.json 登记的无 DOM 核心与协议契约文件。
  {
    const coreTypeResult = checkHarnessCoreTypes(root);
    for (const finding of coreTypeResult.errors) {
      errors.push(finding);
    }
  }

  // 前端测试卫生防回归门禁（ARCH-006）：禁止新增 harness-source.mjs / vm.runInContext / vm.createContext 与直接读取 style.css 债务。
  for (const finding of checkTestHygiene(root)) {
    errors.push(finding);
  }

  // 工作区 Store Hook 与模块循环依赖门禁：禁止成员表达式调用 Store Hook 与 stores/* 回指 barrel 导致 TDZ / React #310 白屏。
  for (const finding of checkWorkspaceStoreInvariants(root).errors) {
    errors.push(finding);
  }

  if (errors.length) {
    console.error(errors.join("\n\n"));
    process.exitCode = 1;
  } else {
    console.log(
      `Harness 资源检查通过：${resources.length} 个网页资源，${jsFiles.length} 个 JS 文件语法、import 与导出链接、未声明名字、重复声明、未使用变量/导入、分层、无循环依赖与预加载均有效。`,
    );
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const invokedPath = resolve(process.argv[1]);
  return process.platform === "win32" ? selfPath.toLowerCase() === invokedPath.toLowerCase() : selfPath === invokedPath;
}

if (isExecutedDirectly()) {
  await runCheckHarnessAssets();
}
