// Harness 前端测试卫生与防回归静态门禁（ARCH-006 棘轮基线 + ARCH-007 分层样式防回归）：
// 1. 严禁新增 scripts/harness-source.mjs 导入或 vm.runInContext / vm.createContext 调用，既有文件不得突破历史上限；
// 2. 严禁新增直接读取 assets/harness/style.css 或 assets/harness/styles/*.css 源码做文本/正则断言
//    （真实浏览器夹具中的 <link rel="stylesheet" href="/style.css"> 与 .style.cssText 不受限制），
//    既有文件不得突破历史上限。后续分批迁移清零时逐步调低并删除对应基线条目。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

// 基础设施与门禁脚本白名单（相对于仓库根目录的 POSIX 路径）
export const HYGIENE_INFRA_WHITELIST = new Set([
  "scripts/harness-source.mjs",
  "scripts/harness-css-helper.mjs",
  "scripts/harness-esm-loader.mjs",
  "scripts/harness-test-hygiene.mjs",
  "scripts/harness-test-infra.test.mjs",
  "scripts/check-harness-assets.mjs",
  "scripts/check-harness-core-types.mjs",
  "scripts/harness-resources.mjs",
  "scripts/harness-undeclared-names.mjs",
]);

// 既有 harness-source.mjs 导入与 vm.runInContext / vm.createContext 调用上限基线（P0-B 分批清零，不得新增或上涨；
// 全仓独立 scripts/*.test.mjs 已 100% 清零移除，目前仅余 scripts/harness-ui-state/* 22 个历史文件待分批迁移）
export const LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS = Object.freeze({
  "scripts/harness-ui-state/01-navigation-settings.case.mjs": 59,
  "scripts/harness-ui-state/02-attachments-fast-usage.case.mjs": 74,
  "scripts/harness-ui-state/03-files-subagents-filters.case.mjs": 93,
  "scripts/harness-ui-state/04-permissions-composer-theme.case.mjs": 72,
  "scripts/harness-ui-state/05-goal-queue-compaction.case.mjs": 68,
  "scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs": 35,
  "scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs": 50,
  "scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs": 44,
  "scripts/harness-ui-state/09-claude-codex-history-models.case.mjs": 51,
  "scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs": 40,
  "scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs": 45,
  "scripts/harness-ui-state/12-instances-ui-components.case.mjs": 46,
  "scripts/harness-ui-state/13-context-menu-live-store.case.mjs": 77,
  "scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs": 37,
  "scripts/harness-ui-state/15-streaming-scheduler-worker.case.mjs": 28,
  "scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs": 28,
  "scripts/harness-ui-state/17-history-edit-handoff.case.mjs": 19,
  "scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs": 43,
  "scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs": 85,
  "scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs": 96,
  "scripts/harness-ui-state/shared-core.mjs": 16,
  "scripts/harness-ui-state/shared-harnesses.mjs": 68,
});

// 既有直接读取 style.css / styles/*.css 源码做文本/正则断言的上限基线：
// 全仓 26 个文件（96 处直接读取）已在 ARCH-006 P0-A + ARCH-007 彻底清零；
// 永久锁死为空对象，严禁任何测试脚本重新直接读取 assets/harness/style.css 或 styles/*.css 做文本/正则断言。
export const LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS = Object.freeze({});

// 真实无头浏览器代理管理器夹具伺服精准白名单（0 条文本/正则断言）：
// 仅放行真实 Chromium 夹具直接读取 styles/shared-ui.css 作为 HTTP `/manager-shared.css` 响应体
// （与 apps/elves-management/vite.config.ts 的直连伺服等价）；禁止借此放行 style.css 或其他 styles/*.css，也不得超额新增。
export const BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS = Object.freeze({
  "scripts/conversation-pane-dom.test.mjs": 2,
});

const REGEX_PREV_KEYWORDS = new Set([
  "return", "case", "throw", "in", "instanceof", "of", "typeof", "void",
  "delete", "new", "else", "do", "yield", "await", "export", "default",
]);
const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "\n",
]);

// 精确剥离 JS 单行/块级注释，保留字符串、模板字符串（含 ${...} 嵌套）与正则字面量，
// 防止注释文字误报，也防止正则字面量内的 /* 或引号破坏状态机。
export function stripJsComments(source) {
  const src = String(source || "");
  const n = src.length;
  const parts = [];
  let segStart = 0;
  let i = 0;
  let lastToken = "\n";
  const templateBraceStack = [];

  function skipString(quote) {
    i++;
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      i++;
      if (c === quote) break;
    }
    lastToken = "string";
  }

  function skipTemplateSegment() {
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      if (c === "`") { i++; lastToken = "string"; return; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(1);
        lastToken = "{";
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
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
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
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "\"" || ch === "'") {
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
      parts.push(newlines || " ");
      segStart = i;
      continue;
    }
    if (ch === "/" && (REGEX_PREV_PUNCT.has(lastToken) || REGEX_PREV_KEYWORDS.has(lastToken))) {
      skipRegex();
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length) templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      lastToken = "{";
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
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      lastToken = src.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z._]/.test(src[j])) j++;
      lastToken = "number";
      i = j;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    lastToken = ch;
    i++;
  }

  if (segStart < n) parts.push(src.slice(segStart));
  return parts.join("");
}

// 匹配静态/动态导入 harness-source.mjs（避免误报 UI 补全样本中的普通文件名字符串）
const HARNESS_SOURCE_IMPORT_RE = /(?:\b(?:from|import)\s*|\b(?:import|require)\s*\(\s*)["'`][^"'`]*harness-source\.mjs["'`]/g;
// 匹配 vm.runInContext / vm.createContext（含别名如 rawVm.runInContext 与解构调用）
const VM_CONTEXT_CALL_RE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:runInContext|createContext)\s*\(/g;
// 匹配直接读取 style.css / styles/*.css 文件或构造对应磁盘路径（放行 HTML 夹具 <link rel="stylesheet" href="/..."> 与 .style.cssText）
const DIRECT_STYLE_CSS_READ_RE = /\b(?:readFile|readFileSync)\s*\([^;{}]{0,240}?["'`]([^"'`]*(?:style\.css|styles(?:\/|\\\\)[^"'`]+\.css))["'`]|\b(?:new\s+URL|(?:path\.)?join|(?:path\.)?resolve)\s*\([^;{}]{0,160}?["'`]([^"'`]*(?:style\.css|styles(?:\/|\\\\)[^"'`]+\.css))["'`]/g;
const SHARED_UI_CSS_TARGET_RE = /(?:^|[\\/])styles(?:\/|\\\\)shared-ui\.css$/;
const QUICK_DEBT_HINT_RE = /harness-source\.mjs|runInContext|createContext|style\.css|styles(?:\/|\\)[^"'`\s]+\.css/;

export function countTestHygieneDebt(source) {
  const raw = String(source || "");
  if (!QUICK_DEBT_HINT_RE.test(raw)) {
    return {
      harnessSourceImports: 0,
      vmContextCalls: 0,
      vmAndHarnessSourceCount: 0,
      directStyleCssReadCount: 0,
      directSharedUiFixtureReadCount: 0,
      directNonSharedStyleCssReadCount: 0,
    };
  }
  const stripped = stripJsComments(raw);
  const harnessSourceImports = (stripped.match(HARNESS_SOURCE_IMPORT_RE) || []).length;
  const vmContextCalls = (stripped.match(VM_CONTEXT_CALL_RE) || []).length;
  let directStyleCssReads = 0;
  let directSharedUiFixtureReads = 0;
  for (const match of stripped.matchAll(DIRECT_STYLE_CSS_READ_RE)) {
    directStyleCssReads++;
    const target = match[1] || match[2] || "";
    if (SHARED_UI_CSS_TARGET_RE.test(target)) {
      directSharedUiFixtureReads++;
    }
  }
  return {
    harnessSourceImports,
    vmContextCalls,
    vmAndHarnessSourceCount: harnessSourceImports + vmContextCalls,
    directStyleCssReadCount: directStyleCssReads,
    directSharedUiFixtureReadCount: directSharedUiFixtureReads,
    directNonSharedStyleCssReadCount: directStyleCssReads - directSharedUiFixtureReads,
  };
}

function normalizeRelPath(relPath) {
  return String(relPath || "").replaceAll("\\", "/").replace(/^\.\//, "");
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

export function checkTestHygieneEntries(entries, {
  whitelist = HYGIENE_INFRA_WHITELIST,
  vmCeilings = LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS,
  cssReadCeilings = LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS,
  sharedUiFixtureCeilings = BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS,
} = {}) {
  const errors = [];

  for (const [rawRel, source] of entries) {
    const relPath = normalizeRelPath(rawRel);
    if (whitelist.has(relPath)) continue;

    const {
      vmAndHarnessSourceCount,
      directStyleCssReadCount,
      directSharedUiFixtureReadCount,
      directNonSharedStyleCssReadCount,
    } = countTestHygieneDebt(source);

    if (vmAndHarnessSourceCount > 0) {
      const ceiling = Object.prototype.hasOwnProperty.call(vmCeilings, relPath) ? vmCeilings[relPath] : 0;
      if (ceiling === 0) {
        errors.push(
          `${relPath}: 禁止新增 harness-source.mjs 导入或 vm.runInContext / vm.createContext 债务（检测到 ${vmAndHarnessSourceCount} 处），请改用 scripts/harness-esm-loader.mjs`
        );
      } else if (vmAndHarnessSourceCount > ceiling) {
        errors.push(
          `${relPath}: harness-source.mjs / vm.runInContext / vm.createContext 计数超过棘轮上限（当前 ${vmAndHarnessSourceCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-esm-loader.mjs`
        );
      }
    }

    if (directStyleCssReadCount > 0) {
      const sharedUiAllowed = Object.prototype.hasOwnProperty.call(sharedUiFixtureCeilings, relPath)
        ? sharedUiFixtureCeilings[relPath]
        : 0;
      const effectiveDirectCount = sharedUiAllowed > 0
        ? directNonSharedStyleCssReadCount + Math.max(0, directSharedUiFixtureReadCount - sharedUiAllowed)
        : directStyleCssReadCount;
      if (effectiveDirectCount > 0) {
        const ceiling = Object.prototype.hasOwnProperty.call(cssReadCeilings, relPath) ? cssReadCeilings[relPath] : 0;
        if (ceiling === 0) {
          errors.push(
            `${relPath}: 禁止新增直接读取 style.css 或 styles/*.css 源码做文本/正则断言（检测到 ${effectiveDirectCount} 处），请改用 scripts/harness-css-helper.mjs`
          );
        } else if (effectiveDirectCount > ceiling) {
          errors.push(
            `${relPath}: 直接读取 style.css 或 styles/*.css 源码计数超过棘轮上限（当前 ${effectiveDirectCount} > 上限 ${ceiling}），禁止扩张历史债务，请改用 scripts/harness-css-helper.mjs`
          );
        }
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
