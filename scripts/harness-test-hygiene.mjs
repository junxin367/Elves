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

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return", "case", "throw", "in", "instanceof", "of", "typeof", "void",
  "delete", "new", "else", "do", "yield", "await", "export", "default",
]);
// 双字符 ++ / -- 刻意不纳入此集合，避免 count++ / 2 被误判为正则字面量起点；
// "control)" 代表 if/while/for/with 条件括号闭合，其后紧跟 `/` 属于新语句正则字面量。
const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "\n", "...", "control)",
]);

// 前瞻检查从 slashIdx 开始在本行是否存在合法正则字面量闭合 `/`（排除跨行除法撞上行尾 // 或 /* 注释）
function hasValidRegexEndOnLine(src, slashIdx) {
  const n = src.length;
  let j = slashIdx + 1;
  let inClass = false;
  while (j < n) {
    const c = src[j];
    if (c === "\n" || c === "\r") return false;
    if (c === "\\" && j + 1 < n) {
      if (src[j + 1] === "\n" || src[j + 1] === "\r") return false;
      j += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      if (src[j + 1] === "/" || src[j + 1] === "*") return false;
      return true;
    }
    j++;
  }
  return false;
}

// 精确剥离 JS 单行/块级注释，保留字符串、模板字符串（含 ${...} 嵌套）与正则字面量，
// 防止注释文字误报，也防止正则字面量内的 /* 或引号破坏状态机。
export function stripJsComments(source) {
  const src = String(source || "");
  const n = src.length;
  const parts = [];
  let segStart = 0;
  let i = 0;
  let lastToken = "\n";
  let seenNewline = false;
  const parenStack = [];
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
    seenNewline = false;
  }

  function skipTemplateSegment() {
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      if (c === "`") { i++; lastToken = "string"; seenNewline = false; return; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(1);
        lastToken = "{";
        seenNewline = false;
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
    seenNewline = false;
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
      if (newlines) seenNewline = true;
      parts.push(newlines || " ");
      segStart = i;
      continue;
    }
    if (ch === "/") {
      const isRegex = REGEX_PREV_PUNCT.has(lastToken)
        || REGEX_PREV_KEYWORDS.has(lastToken)
        || (seenNewline && lastToken !== "." && hasValidRegexEndOnLine(src, i))
        || (lastToken === "}" && hasValidRegexEndOnLine(src, i));
      if (isRegex) {
        skipRegex();
        continue;
      }
    }
    if (ch === "(") {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastToken));
      i++;
      lastToken = "(";
      seenNewline = false;
      continue;
    }
    if (ch === ")") {
      const isControlParen = parenStack.length ? parenStack.pop() : false;
      i++;
      lastToken = isControlParen ? "control)" : ")";
      seenNewline = false;
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length) templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      lastToken = "{";
      seenNewline = false;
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
      seenNewline = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      // 成员访问 `.`（含 `?.`）之后的属性名（如 obj.return / 2）归为普通成员，不命中关键字正则前驱
      lastToken = lastToken === "." ? "member" : word;
      seenNewline = false;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z._]/.test(src[j])) j++;
      lastToken = "number";
      seenNewline = false;
      i = j;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      seenNewline = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      lastToken = ch + next;
      seenNewline = false;
      i += 2;
      continue;
    }
    if (ch === "." && next === "." && src[i + 2] === ".") {
      lastToken = "...";
      seenNewline = false;
      i += 3;
      continue;
    }
    lastToken = ch;
    seenNewline = false;
    i++;
  }

  if (segStart < n) parts.push(src.slice(segStart));
  return parts.join("");
}

// 匹配静态/动态导入 harness-source.mjs（避免误报 UI 补全样本中的普通文件名字符串）
const HARNESS_SOURCE_IMPORT_RE = /(?:\b(?:from|import)\s*|\b(?:import|require)\s*\(\s*)["'`][^"'`]*harness-source\.mjs["'`]/g;
// 匹配 vm.runInContext / vm.createContext（含别名如 rawVm.runInContext 与解构调用）
const VM_CONTEXT_CALL_RE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:runInContext|createContext)\s*\(/g;
// 直接读取或构造 assets/harness/style.css 与 styles/*.css 磁盘路径的目标路径正则（含多参数 join/resolve 拼接结果）
const DIRECT_STYLE_CSS_TARGET_RE = /(?:^|\/)(?:style\.css|styles\/(?:[^"'`\s/]+\/)*[^"'`\s/]+\.css)$/;
const SHARED_UI_CSS_TARGET_RE = /(?:^|\/)styles\/shared-ui\.css$/;
const QUICK_DEBT_HINT_RE = /harness-source\.mjs|runInContext|createContext|\.css\b/;
const STYLE_CSS_CALL_HEAD_RE = /(?:readFile|readFileSync|new\s+URL|(?:[A-Za-z_$][\w$]*\.)?(?:join|resolve))\s*\(/y;

function skipQuotedLiteral(src, start) {
  const n = src.length;
  const quote = src[start];
  let i = start + 1;
  while (i < n) {
    if (src[i] === "\\" && i + 1 < n) { i += 2; continue; }
    i++;
    if (src[i - 1] === quote) break;
  }
  return i;
}

function skipTemplateLiteral(src, start) {
  const n = src.length;
  let i = start + 1;
  while (i < n) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < n) { i += 2; continue; }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = src[i];
        if (c === "\"" || c === "'") { i = skipQuotedLiteral(src, i); continue; }
        if (c === "`") { i = skipTemplateLiteral(src, i); continue; }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return n;
}

// 查找从 openIdx（指向 '('）开始的配对 ')'，跳过引号与模板字符串内部括号，确保绝不跨出当前调用参数区间。
function findMatchingParen(src, openIdx) {
  const n = src.length;
  let depth = 0;
  let i = openIdx;
  while (i < n) {
    const ch = src[i];
    if (ch === "\"" || ch === "'") { i = skipQuotedLiteral(src, i); continue; }
    if (ch === "`") { i = skipTemplateLiteral(src, i); continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function decodeSimpleStringBody(raw) {
  return raw.replace(/\\(.)/g, "$1");
}

// 提取指定调用参数区间内的全部字符串与模板字面量（模板插值替换为 __expr__ 占位，用于拦截多参数路径拼接与模板绕过）。
function extractStringLiteralsInRange(src, start, end) {
  const literals = [];
  let i = start;
  while (i < end) {
    const ch = src[i];
    if (ch === "\"" || ch === "'") {
      const nextIdx = Math.min(end, skipQuotedLiteral(src, i));
      const raw = src.slice(i + 1, nextIdx - (src[nextIdx - 1] === ch ? 1 : 0));
      literals.push(decodeSimpleStringBody(raw));
      i = nextIdx;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let text = "";
      while (j < end) {
        const c = src[j];
        if (c === "\\" && j + 1 < end) { text += src[j + 1]; j += 2; continue; }
        if (c === "`") { j++; break; }
        if (c === "$" && src[j + 1] === "{") {
          text += "__expr__";
          j += 2;
          let depth = 1;
          while (j < end && depth > 0) {
            const inner = src[j];
            if (inner === "\"" || inner === "'") { j = Math.min(end, skipQuotedLiteral(src, j)); continue; }
            if (inner === "`") { j = Math.min(end, skipTemplateLiteral(src, j)); continue; }
            if (inner === "{") depth++;
            else if (inner === "}") depth--;
            j++;
          }
          continue;
        }
        text += c;
        j++;
      }
      literals.push(text);
      i = j;
      continue;
    }
    i++;
  }
  return literals;
}

function matchDirectStyleCssTarget(literals) {
  if (!literals.length) return null;
  const normalized = literals.map(item => String(item || "").replaceAll("\\", "/").trim());

  // 1) 单参数完整路径（如 "assets/harness/style.css"、"../assets/harness/styles/features.css"）
  for (const item of normalized) {
    const clean = item.split(/[?#]/)[0];
    if (DIRECT_STYLE_CSS_TARGET_RE.test(clean)) return clean;
  }

  // 2) 多参数分段拼接（如 path.join(root, "assets", "harness", "styles", "features.css")、resolve(root, "assets/harness/styles", "features.css")）
  let lastCssIdx = -1;
  for (let idx = normalized.length - 1; idx >= 0; idx--) {
    const clean = normalized[idx].split(/[?#]/)[0];
    if (/\.css$/i.test(clean)) {
      lastCssIdx = idx;
      break;
    }
  }
  if (lastCssIdx >= 0) {
    const joined = normalized
      .slice(0, lastCssIdx + 1)
      .map(seg => seg.split(/[?#]/)[0].replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .join("/");
    if (DIRECT_STYLE_CSS_TARGET_RE.test(joined)) return joined;
  }

  return null;
}

// 在已剥离注释的源码上按括号平衡参数区间扫描直接读取或构造 style.css / styles/*.css 的调用：
// - 外层 readFile/readFileSync 命中时直接跳过其参数区间，避免嵌套 path.join/new URL 重复计数；
// - 严格限定在当前调用的 (...) 内，杜绝跨过 `)` 吞掉后续 HTML `<link rel="stylesheet" href="/styles/features.css">` 夹具产生误报；
// - 跳过普通字符串与模板静态文本，但正常扫描模板插值 `${...}` 内的调用表达式。
function scanDirectStyleCssReads(stripped) {
  let directStyleCssReads = 0;
  let directSharedUiFixtureReads = 0;
  const n = stripped.length;
  const templateBraceStack = [];
  let i = 0;

  function skipTemplateText() {
    while (i < n) {
      const c = stripped[i];
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      if (c === "`") { i++; return; }
      if (c === "$" && stripped[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(1);
        return;
      }
      i++;
    }
  }

  while (i < n) {
    const ch = stripped[i];
    if (ch === "\"" || ch === "'") {
      i = skipQuotedLiteral(stripped, i);
      continue;
    }
    if (ch === "`") {
      i++;
      skipTemplateText();
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length) templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (templateBraceStack.length) {
        templateBraceStack[templateBraceStack.length - 1]--;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i++;
          skipTemplateText();
          continue;
        }
      }
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const prevCh = i > 0 ? stripped[i - 1] : "";
      if (!/[A-Za-z0-9_$]/.test(prevCh)) {
        STYLE_CSS_CALL_HEAD_RE.lastIndex = i;
        const match = STYLE_CSS_CALL_HEAD_RE.exec(stripped);
        if (match) {
          const openIdx = i + match[0].length - 1;
          const closeIdx = findMatchingParen(stripped, openIdx);
          if (closeIdx > openIdx) {
            const literals = extractStringLiteralsInRange(stripped, openIdx + 1, closeIdx);
            const target = matchDirectStyleCssTarget(literals);
            if (target) {
              directStyleCssReads++;
              if (SHARED_UI_CSS_TARGET_RE.test(target)) {
                directSharedUiFixtureReads++;
              }
            }
            i = closeIdx + 1;
            continue;
          }
        }
      }
      while (i < n && /[A-Za-z0-9_$]/.test(stripped[i])) i++;
      continue;
    }
    i++;
  }

  return { directStyleCssReads, directSharedUiFixtureReads };
}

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
  const { directStyleCssReads, directSharedUiFixtureReads } = scanDirectStyleCssReads(stripped);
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
