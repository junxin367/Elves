import { readFile, readdir } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseThemeDocument, parseThemeManifest } from "../assets/harness/features/appearance/theme-files.js";
import { checkHarnessCoreTypes } from "./check-harness-core-types.mjs";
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
          findings.push(
            `assets/harness/style.css: 首个 @import 之前禁止重复声明 @layer 顺序语句（仅允许唯一一条 @layer ${expectedStyleLayers.join(", ")};）`,
          );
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
    findings.push(
      `assets/harness/styles/: 禁止存在未分层（layer.length === 0）普通样式规则（共 ${unlayeredRules.length} 条，示例：${sample}）`,
    );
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

function getCheckAssetsTypeScript(explicitTs = null) {
  if (explicitTs) return explicitTs;
  const configured = process.env.HARNESS_TS_PACKAGE_JSON || "";
  if (!configured && cachedCheckAssetsTs) return cachedCheckAssetsTs;
  const tsPackageJson = configured || resolve(import.meta.dirname, "..", "apps/elves-management/package.json");
  let ts = loadTypeScript(tsPackageJson);
  if (!ts && !configured) {
    ts = loadTypeScript(import.meta.url);
  }
  if (!ts) {
    throw new Error("未找到 TypeScript，无法执行前端静态架构规则 AST 校验（请先在 apps/elves-management 执行 npm ci）。");
  }
  if (!configured) cachedCheckAssetsTs = ts;
  return ts;
}

function parseHarnessJsAst(ts, fileName, sourceText) {
  return ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

function unwrapParens(ts, node) {
  let cur = node;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function readStaticString(ts, node) {
  const cur = unwrapParens(ts, node);
  if (!cur) return null;
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) return cur.text;
  return null;
}

function isStringLikeLiteral(ts, node) {
  const cur = unwrapParens(ts, node);
  if (!cur) return false;
  return ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur) || ts.isTemplateExpression(cur);
}

function collectStringsInExpr(ts, node, out) {
  if (!node) return;
  const staticStr = readStaticString(ts, node);
  if (staticStr !== null) {
    out.push(staticStr);
    return;
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text) out.push(node.head.text);
    for (const span of node.templateSpans) {
      collectStringsInExpr(ts, span.expression, out);
      if (span.literal.text) out.push(span.literal.text);
    }
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectStringsInExpr(ts, node.whenTrue, out);
    collectStringsInExpr(ts, node.whenFalse, out);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    collectStringsInExpr(ts, node.left, out);
    collectStringsInExpr(ts, node.right, out);
    return;
  }
  if (ts.isParenthesizedExpression(node)) {
    collectStringsInExpr(ts, node.expression, out);
  }
}

function getPropertyNameText(ts, nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return readStaticString(ts, nameNode.expression);
  }
  return null;
}

function hasExportModifier(ts, node) {
  const modifiers = typeof ts.canHaveModifiers === "function" && ts.canHaveModifiers(node) ? ts.getModifiers(node) : node.modifiers;
  return Boolean(modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword));
}

function collectBindingIdentifiers(ts, nameNode, out) {
  if (!nameNode) return;
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
    return;
  }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingIdentifiers(ts, el.name, out);
    }
  }
}

function isIconCallExpression(ts, node) {
  const cur = unwrapParens(ts, node);
  if (!cur || !ts.isCallExpression(cur)) return false;
  const callee = unwrapParens(ts, cur.expression);
  return Boolean(callee && ts.isIdentifier(callee) && callee.text === "icon");
}

function isAstScopeNode(ts, node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node)
  );
}

// 静态架构规则（DESIGN.md 第 12.1 / 56.1 条）：
// 经 TypeScript AST 按作用域收集 assets/harness 下所有附加在 icon() 节点上的扩展图标类（不受多行折行、尾逗号或长表达式影响），
// 供全仓 CSS 图标规范门禁禁止在 .ui-icon 及扩展图标类上使用非零 padding/margin 承担布局职责。
export function collectIconExtensionClasses(sources, tsOverride = null) {
  const iconClasses = new Set(["ui-icon"]);
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const ts = getCheckAssetsTypeScript(tsOverride);

  for (const [file, src] of entries) {
    if (String(file).startsWith("vendor/") || typeof src !== "string") continue;
    const sf = parseHarnessJsAst(ts, String(file), src);
    const scopeStack = [];

    const lookupIconVar = name => {
      for (let i = scopeStack.length - 1; i >= 0; i--) {
        if (scopeStack[i].has(name)) return scopeStack[i].get(name);
      }
      return false;
    };

    const recordClasses = expr => {
      const strs = [];
      collectStringsInExpr(ts, expr, strs);
      for (const s of strs) {
        for (const cls of s.split(/\s+/).filter(Boolean)) iconClasses.add(cls);
      }
    };

    const visit = node => {
      const pushed = isAstScopeNode(ts, node);
      if (pushed) scopeStack.push(new Map());

      const currentScope = scopeStack[scopeStack.length - 1];
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        currentScope.set(node.name.text, Boolean(node.initializer && isIconCallExpression(ts, node.initializer)));
      } else if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        const left = unwrapParens(ts, node.left);
        if (op === ts.SyntaxKind.EqualsToken && left && ts.isIdentifier(left) && isIconCallExpression(ts, node.right)) {
          currentScope.set(left.text, true);
        } else if (
          (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.PlusEqualsToken) &&
          left &&
          ts.isPropertyAccessExpression(left) &&
          left.name.text === "className"
        ) {
          const recv = unwrapParens(ts, left.expression);
          if (recv && ts.isIdentifier(recv) && lookupIconVar(recv.text)) {
            recordClasses(node.right);
          }
        }
      } else if (ts.isCallExpression(node)) {
        const callee = unwrapParens(ts, node.expression);
        if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "add") {
          const classListExpr = unwrapParens(ts, callee.expression);
          if (classListExpr && ts.isPropertyAccessExpression(classListExpr) && classListExpr.name.text === "classList") {
            const recv = unwrapParens(ts, classListExpr.expression);
            if (recv && ts.isIdentifier(recv) && lookupIconVar(recv.text)) {
              for (const arg of node.arguments) recordClasses(arg);
            }
          }
        }
      }

      ts.forEachChild(node, visit);
      if (pushed) scopeStack.pop();
    };

    visit(sf);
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

const DIRECT_STATE_SETTER_IMPORTS = new Set([
  "setSelectedId",
  "setThread",
  "setTurns",
  "setSelectionVersion",
  "setSelectionToken",
  "setCreating",
]);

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

function isRootedInReadMainSessionState(ts, expr) {
  let cur = unwrapParens(ts, expr);
  let hasMemberAccess = false;
  while (cur) {
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      hasMemberAccess = true;
      cur = unwrapParens(ts, cur.expression);
      continue;
    }
    if (ts.isCallExpression(cur)) {
      const callee = unwrapParens(ts, cur.expression);
      if (hasMemberAccess && callee && ts.isIdentifier(callee) && callee.text === "readMainSessionState") {
        return true;
      }
      if (hasMemberAccess && callee && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
        cur = unwrapParens(ts, callee.expression);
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
// 全部结构规则均走 TypeScript AST，不受多行折行、注释换行、链式调用或初始化器影响。
export function validateSingleSourceMainSessionBoundary(sources, tsOverride = null) {
  const findings = [];
  const legacyBridgeMarkerRe =
    /\b(isMainHost|hostMode|hostComposerDom|syncHostMirrors|syncMainSessionGlobals|syncMainGlobals|main-session-bridge|mainHandler|hasMainState|hasPaneState)\b/;
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const ts = getCheckAssetsTypeScript(tsOverride);

  for (const [file, text] of entries) {
    const rel = String(file);
    if (rel.startsWith("vendor/") || typeof text !== "string") continue;
    if (rel === "core/main-session-bridge.js" || rel === "features/conversation/pane-composer.js") {
      findings.push(`assets/harness/${rel}: 禁止恢复已归零删除的旧主会话过渡桥接或平行副本模块`);
    }
    if (legacyBridgeMarkerRe.test(text)) {
      findings.push(`assets/harness/${rel}: 禁止回流旧双轨主会话桥接、mainHandler 或镜像同步标记`);
    }

    const sf = parseHarnessJsAst(ts, rel, text);
    let hasReadMainWrite = false;
    let hasLegacyMirrorExport = false;
    let hasDirectSetterImport = false;
    let hasShellMainStateImport = false;

    const visit = node => {
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment && isRootedInReadMainSessionState(ts, node.left)) {
          hasReadMainWrite = true;
        }
      } else if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        isRootedInReadMainSessionState(ts, node.operand)
      ) {
        hasReadMainWrite = true;
      } else if (ts.isVariableStatement(node) && hasExportModifier(ts, node)) {
        for (const decl of node.declarationList.declarations) {
          const bound = [];
          collectBindingIdentifiers(ts, decl.name, bound);
          if (bound.some(name => LEGACY_MIRROR_EXPORT_NAMES.has(name))) {
            hasLegacyMirrorExport = true;
          }
        }
      } else if (
        ts.isFunctionDeclaration(node) &&
        hasExportModifier(ts, node) &&
        node.name &&
        LEGACY_MIRROR_EXPORT_NAMES.has(node.name.text)
      ) {
        hasLegacyMirrorExport = true;
      } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const spec of node.exportClause.elements) {
          if (LEGACY_MIRROR_EXPORT_NAMES.has(spec.name.text)) {
            hasLegacyMirrorExport = true;
          }
        }
      } else if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        const spec = readStaticString(ts, node.moduleSpecifier) || "";
        if (rel.startsWith("features/") && /core\/state\.js$/.test(spec)) {
          for (const el of node.importClause.namedBindings.elements) {
            const importedName = el.propertyName ? el.propertyName.text : el.name.text;
            if (DIRECT_STATE_SETTER_IMPORTS.has(importedName)) {
              hasDirectSetterImport = true;
            }
          }
        }
        if (rel === "features/shell.js" && spec === "../core/state.js") {
          for (const el of node.importClause.namedBindings.elements) {
            const importedName = el.propertyName ? el.propertyName.text : el.name.text;
            if (SHELL_MAIN_STATE_IMPORTS.has(importedName)) {
              hasShellMainStateImport = true;
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);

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

function isPromptEditorFocusTarget(ts, recvNode) {
  const recv = unwrapParens(ts, recvNode);
  if (!recv) return false;
  if (ts.isIdentifier(recv) && PROMPT_EDITOR_IDENT_NAMES.has(recv.text)) {
    return true;
  }
  if (ts.isCallExpression(recv)) {
    const callee = unwrapParens(ts, recv.expression);
    if (callee && ts.isIdentifier(callee)) {
      if (PROMPT_EDITOR_IDENT_NAMES.has(callee.text) && recv.arguments.length === 0) {
        return true;
      }
      if (callee.text === "getMainPaneRef" && recv.arguments.length >= 1 && readStaticString(ts, recv.arguments[0]) === "prompt") {
        return true;
      }
    }
  }
  if (ts.isPropertyAccessExpression(recv) && recv.name.text === "prompt") {
    const obj = unwrapParens(ts, recv.expression);
    if (obj && ts.isIdentifier(obj) && obj.text === "refs") {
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
// 全部结构规则经 TypeScript AST 解析，不受 Biome 多行折行、尾逗号或超长对象属性展开影响。
export function validateStaticArchitectureContracts(
  sources,
  { registeredIcons = new Set(), allowedActions = new Set(), ts: tsOverride = null } = {},
) {
  const findings = [];
  const entries = sources instanceof Map ? sources.entries() : Object.entries(sources || {});
  const ts = getCheckAssetsTypeScript(tsOverride);

  for (const [rawFile, text] of entries) {
    const file = String(rawFile);
    if (file.startsWith("vendor/") || typeof text !== "string") continue;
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

    const sf = parseHarnessJsAst(ts, file, text);
    let hasDuplicateEffortLabelsVar = false;
    let hasEnglishEffortOption = false;
    let hasDuplicateEffortMap = false;
    let hasBarePromptFocus = false;

    const visit = node => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(ts, node.expression);

        if (registeredIcons.size && file !== "ui/icons.js") {
          if (callee && ts.isIdentifier(callee) && callee.text === "icon" && node.arguments.length >= 1) {
            const iconName = readStaticString(ts, node.arguments[0]);
            if (iconName !== null && /^[A-Za-z0-9_]+$/.test(iconName) && !registeredIcons.has(iconName)) {
              findings.push(`assets/harness/${file}: 调用了 ui/icons.js 未注册的图标名 icon("${iconName}")`);
            }
          }
          const isCreateMenuItem =
            callee &&
            ((ts.isIdentifier(callee) && callee.text === "createMenuItem") ||
              (ts.isPropertyAccessExpression(callee) && callee.name.text === "createMenuItem"));
          if (isCreateMenuItem) {
            for (const arg of node.arguments) {
              const obj = unwrapParens(ts, arg);
              if (!obj || !ts.isObjectLiteralExpression(obj)) continue;
              for (const prop of obj.properties) {
                if (!ts.isPropertyAssignment(prop)) continue;
                if (getPropertyNameText(ts, prop.name) !== "icon") continue;
                const iconName = readStaticString(ts, prop.initializer);
                if (iconName !== null && /^[A-Za-z0-9_]+$/.test(iconName) && !registeredIcons.has(iconName)) {
                  findings.push(`assets/harness/${file}: createMenuItem 使用了未注册图标名 "${iconName}"`);
                }
              }
            }
          }
        }

        if (allowedActions.size && callee && ts.isIdentifier(callee) && callee.text === "mutate" && node.arguments.length >= 1) {
          const actionName = readStaticString(ts, node.arguments[0]);
          if (actionName !== null && /^[a-zA-Z0-9_]+$/.test(actionName) && !allowedActions.has(actionName)) {
            findings.push(`assets/harness/${file}: mutate("${actionName}") 不在后端 http_api.rs 白名单内`);
          }
        }

        if (
          file.startsWith("features/") &&
          file !== "features/composer/prompt-editor.js" &&
          callee &&
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "focus" &&
          isPromptEditorFocusTarget(ts, callee.expression)
        ) {
          hasBarePromptFocus = true;
        }
      } else if (file !== "display-labels.js") {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "effortLabels" && node.initializer) {
          hasDuplicateEffortLabelsVar = true;
        } else if (ts.isObjectLiteralExpression(node)) {
          let englishValue = null;
          let englishLabel = null;
          let hasXhighString = false;
          let hasSecondaryEffortString = false;
          for (const prop of node.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const key = getPropertyNameText(ts, prop.name);
            if (!key) continue;
            if (key === "value") {
              const val = readStaticString(ts, prop.initializer);
              if (val !== null && ENGLISH_EFFORT_VALUES.has(val)) englishValue = val;
            } else if (key === "label") {
              const val = readStaticString(ts, prop.initializer);
              if (val !== null && ENGLISH_EFFORT_LABELS.has(val)) englishLabel = val;
            }
            if (key === "xhigh" && isStringLikeLiteral(ts, prop.initializer)) {
              hasXhighString = true;
            } else if (DUPLICATE_EFFORT_SECONDARY_KEYS.has(key) && isStringLikeLiteral(ts, prop.initializer)) {
              hasSecondaryEffortString = true;
            }
          }
          if (englishValue && englishLabel) hasEnglishEffortOption = true;
          if (hasXhighString && hasSecondaryEffortString) hasDuplicateEffortMap = true;
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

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
    if (file === "app.js") return "entry";
    const top = file.split("/")[0];
    return ["ui", "core", "features"].includes(top) ? top : "root";
  }
  const forbiddenLayers = {
    root: ["core", "features", "entry"],
    ui: ["core", "features", "entry"],
    core: ["features", "entry"],
    features: ["entry"],
    entry: [],
  };

  const errors = [];
  const resources = await listHarnessUiResources(assetRoot);
  const jsFiles = resources
    .filter(resource => resource.file.endsWith(".js") || resource.file.endsWith(".mjs"))
    .map(resource => resource.file);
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
              new RegExp(`import\\s*\\{[^}]*\\b${escapeRegExp(missing[2])}\\b[^}]*\\}\\s*from\\s*["']${escapeRegExp(missing[1])}["']`).test(
                text,
              ),
            )
            .map(([file]) => `assets/harness/${file}`)
        : [];
      errors.push(`ES module 链接检查失败${importers.length ? `（${importers.join("、")}）` : ""}：${message}`);
    }
  }

  // 链接检查只核对“导入了但对方没导出”；用了却没导入的名字要到运行时才暴露，页面里有同名 id 的元素时还会被浏览器
  // 变成同名全局变量，表现为“notice is not a function”。因此再用 TypeScript 的名称解析核对一遍（约 3 秒，不含 vendor）。
  // TypeScript 随管理端前端安装（CI 均先在 apps/elves-management 执行 npm ci）；缺少必需依赖时必须以非零状态失败，禁止静默跳过并输出“均有效”。
  const tsPackageJson = process.env.HARNESS_TS_PACKAGE_JSON || resolve(root, "apps/elves-management/package.json");
  const loadedTs = loadTypeScript(tsPackageJson);
  if (!loadedTs) {
    errors.push(
      "未找到 TypeScript，无法执行网页模块的未声明名字、重复属性键、重复声明与未使用变量/导入检查（请先在 apps/elves-management 执行 npm ci）。",
    );
  } else {
    const checked = new Map(
      [...sources].filter(([file]) => !file.startsWith("vendor/")).map(([file, text]) => [resolve(assetRoot, file), text]),
    );
    const { undeclared, duplicates, redeclared, unused } = analyzeHarnessModules(loadedTs, checked);
    const fmt = finding => (finding.file.includes(":") ? finding.file : relative(root, finding.file));
    for (const finding of undeclared) errors.push(`${fmt(finding)}:${finding.line}: 使用了没有导入也没有声明的名字 ${finding.name}`);
    for (const finding of duplicates) errors.push(`${fmt(finding)}:${finding.line}: 对象字面量存在重复属性键 ${finding.name}`);
    for (const finding of redeclared) errors.push(`${fmt(finding)}:${finding.line}: 存在重复声明 ${finding.name}`);
    for (const finding of unused) errors.push(`${fmt(finding)}:${finding.line}: 存在未使用的声明或导入 ${finding.name}`);
  }

  // 静态架构契约门禁：
  // 1. 全仓 icon("...") 与 createMenuItem(..., { icon: "..." }) 必须已在 ui/icons.js 注册，杜绝空白图标回归；
  // 2. 全仓 /api/action/<name> 与 mutate("<name>") 字面量必须在 Rust 后端 http_api.rs 写动作白名单内；
  // 3. 禁止已废弃幽灵选择器 .workspace-reader-dock 回归；
  // 4. 禁止在 display-labels.js 之外重复定义思考深度字典或英文思考深度选项表，禁止回流旧称“推理等级”“推理强度”“思路深度”“思考等级”（UI-004）。
  if (loadedTs) {
    const iconsSource = sources.get("ui/icons.js") || "";
    const iconsPathsBlock = iconsSource.match(/const paths = \{([\s\S]*?)\n\s*\};/)?.[1] || iconsSource;
    const registeredIcons = new Set([...iconsPathsBlock.matchAll(/(?:^|[{,\s])([a-zA-Z0-9_]+)\s*:\s*['"`]/gm)].map(m => m[1]));
    if (!registeredIcons.size) {
      errors.push("未能从 assets/harness/ui/icons.js 提取已注册图标列表，无法校验前端图标名");
    }
    const httpApiRs = await readFile(resolve(root, "crates/elves-harness/src/http_api.rs"), "utf8");
    // 使用 [^)]* 严格限定在 action() 的 matches! 块内，避免跨函数误吞 execute_read_value 中的读动作；提取为空必须报错，禁止静默跳过校验。
    const actionBlock =
      httpApiRs.match(
        /if !matches!\(\s*action\.as_str\(\),([^)]*)\)\s*\{\s*return Err\(ApiError::new\(404,\s*"不支持的会话操作"\)\);/,
      )?.[1] || "";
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
  // 1. 设置页、正文 Markdown 渲染器、Mermaid 等 7 个动态入口的“非首屏静态依赖闭包”必须与 core/lazy-page.js 的 preloadDeps 及 sw.js deferredResourcePaths 严格对齐；
  // 2. 防止后续向延迟子模块新增静态 import 后漏配预检或 SW 列表，导致离线/弱网下首次进入污染 ES Module Map。
  {
    const deferredEntries = [
      { entry: "features/appearance/dialog.js", preloadConst: "SETTINGS_PAGE_PRELOAD_DEPS" },
      { entry: "features/scheduled-tasks.js", preloadConst: null },
      { entry: "features/remote-access.js", preloadConst: null },
      { entry: "features/composer/prompt-optimization.js", preloadConst: null },
      { entry: "features/desktop-update.js", preloadConst: null },
      { entry: "markdown-renderer.js", preloadConst: null },
      { entry: "vendor/mermaid.esm.js", preloadConst: null },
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
    const lazyPageSource = sources.get("core/lazy-page.js") || "";
    const settingsDepsMatch = lazyPageSource.match(/export const SETTINGS_PAGE_PRELOAD_DEPS = Object\.freeze\(\[([\s\S]*?)\]\);/);
    if (!settingsDepsMatch) {
      errors.push("assets/harness/core/lazy-page.js: 未找到 SETTINGS_PAGE_PRELOAD_DEPS 声明，无法校验设置页延迟依赖闭包");
    }
    const declaredSettingsDeps = settingsDepsMatch ? new Set([...settingsDepsMatch[1].matchAll(/"(\/[^"]+)"/g)].map(m => m[1])) : new Set();

    const swSource = sources.get("sw.js") || "";
    const swDeferredMatch = swSource.match(/const deferredResourcePaths = new Set\(\[([\s\S]*?)\]\);/);
    if (!swDeferredMatch) {
      errors.push("assets/harness/sw.js: 未找到 deferredResourcePaths 声明，无法校验延迟资源集合");
    }
    const swDeferredPaths = swDeferredMatch ? new Set([...swDeferredMatch[1].matchAll(/"(\/[^"]+)"/g)].map(m => m[1])) : new Set();

    const allDeferredModulePaths = new Set();
    for (const { entry, preloadConst } of deferredEntries) {
      if (closure.has(entry)) {
        errors.push(`assets/harness/${entry}: 延迟入口被 app.js 静态导入，破坏首屏按需拆分`);
        continue;
      }
      const deps = deferredClosureOf(entry);
      for (const path of deps) allDeferredModulePaths.add(path);
      if (preloadConst === "SETTINGS_PAGE_PRELOAD_DEPS" && settingsDepsMatch) {
        for (const path of [...deps].sort()) {
          if (!declaredSettingsDeps.has(path)) {
            errors.push(`assets/harness/core/lazy-page.js: SETTINGS_PAGE_PRELOAD_DEPS 缺少设置页延迟依赖 ${path}`);
          }
        }
        for (const path of [...declaredSettingsDeps].sort()) {
          if (!deps.has(path)) {
            errors.push(`assets/harness/core/lazy-page.js: SETTINGS_PAGE_PRELOAD_DEPS 包含设置页不再独占依赖的陈旧条目 ${path}`);
          }
        }
      } else if (!preloadConst) {
        // 其余 6 个延迟入口当前无额外独占子模块；若未来新增独占静态依赖，须同步补充 preloadDeps 并在门禁登记。
        const extra = [...deps].filter(path => path !== `/${entry}`).sort();
        if (extra.length) {
          errors.push(
            `assets/harness/${entry}: 新增独占延迟依赖 ${extra.join("、")}，请为其 loadDeferredModule/mountLazyPage 调用补充 preloadDeps 并在 check-harness-assets.mjs 登记`,
          );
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
  // 1. 校验 5 份物理分层 CSS（tokens / shared-ui / layout / conversation / features）均在网页资源清单中；
  // 2. 校验 style.css 首个 @import 之前仅允许 @charset 与唯一的 7 层 @layer 顺序声明语句（禁止多余 @layer、@layer {} 块或普通规则）；
  // 3. 校验 style.css 导入 styles/shared-ui.css 必须显式带 layer(components)，且递归 @import 零悬空、零越界、零循环，styles/*.css 零孤立未引用文件；
  // 4. 校验 @property 全部置于顶层（不包在 @layer 内），styles/shared-ui.css 自身不含外层 @layer，且全量 fullSheet.allRules 全部归属 7 层白名单（零未分层、零匿名 @layer {}、零拼错层名）。
  {
    const expectedStyleLayers = EXPECTED_STYLE_LAYERS;
    const expectedLayeredCssFiles = [
      "styles/tokens.css",
      "styles/shared-ui.css",
      "styles/layout.css",
      "styles/conversation.css",
      "styles/features.css",
    ];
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
      const entryParsed = parseCss(entryStyleText, { source: "style.css" });
      for (const msg of validateStyleEntryLayerPrelude(entryStyleText, expectedStyleLayers)) {
        errors.push(msg);
      }

      // 校验 style.css 导入 styles/shared-ui.css 必须显式带 layer(components)，防止退化为未分层样式反压全部 @layer
      const entryImports = entryParsed.getAtRules("import");
      let foundSharedUiImport = false;
      for (const atRule of entryImports) {
        const href = String(atRule.href || "")
          .trim()
          .split(/[?#]/)[0];
        if (!href) continue;
        const targetPath = href.startsWith("/") ? resolve(assetRoot, href.replace(/^\/+/, "")) : resolve(assetRoot, href);
        const targetRel = relative(assetRoot, targetPath).split(sep).join("/");
        if (targetRel === "styles/shared-ui.css") {
          foundSharedUiImport = true;
          // 剥离开头 URL 字面量后再匹配 layer(components)，避免文件名误匹配
          const conditionsText = String(atRule.prelude || "").replace(
            /^(?:url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)|"[^"]*"|'[^']*')\s*/i,
            "",
          );
          if (!/\blayer\s*\(\s*components\s*\)/i.test(conditionsText)) {
            errors.push(
              `assets/harness/style.css: @import "${atRule.href}" 必须显式携带 layer(components)（当前：@import ${atRule.prelude};）`,
            );
          }
        }
      }
      if (!foundSharedUiImport) {
        errors.push("assets/harness/style.css: 缺少对 styles/shared-ui.css 的显式 @import ... layer(components); 导入");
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
          const targetPath = cleanHref.startsWith("/")
            ? resolve(assetRoot, cleanHref.replace(/^\/+/, ""))
            : resolve(dirname(fullPath), cleanHref);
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

      // 校验 shared-ui.css 自身不含 @layer 块（确保管理端直连无分层反压），且全量 @property 均位于顶层
      if (resourceFileSet.has("styles/shared-ui.css")) {
        const sharedText = await readFile(resolve(assetRoot, "styles/shared-ui.css"), "utf8");
        const sharedParsed = parseCss(sharedText, { source: "styles/shared-ui.css" });
        if (sharedParsed.getAtRules("layer").length > 0) {
          errors.push(
            "assets/harness/styles/shared-ui.css: 共享组件样式自身禁止包裹 @layer（须由 style.css 通过 @import ... layer(components) 纳入分层，以兼容代理管理器未分层样式）",
          );
        }
        const { blocks, errors: sharedBlockErrors } = sharedParsed.listSharedUiBlocks();
        for (const msg of sharedBlockErrors) errors.push(msg);
        if (blocks.length < 6) {
          errors.push(`assets/harness/styles/shared-ui.css: @harness-shared-ui 共享区块数量异常（实得 ${blocks.length}）`);
        }
      }

      clearHarnessCssCache();
      const fullSheet = loadHarnessCss(assetRoot);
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
