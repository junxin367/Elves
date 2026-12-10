// Harness 首屏 <link rel="modulepreload"> 自动生成器与一致性校验工具（ARCH-007）：
// 1. 与 scripts/check-harness-assets.mjs 共用完全一致的静态本地 import 闭包算法，排除动态 import()
//    延迟模块与 <script type="module" src="/..."> 入口脚本自身；
// 2. 在 assets/harness/index.html 中通过 <!-- @harness-modulepreload:start/end --> 标记区块实现幂等读写，
//    避免人工维护近两百条 modulepreload 条目产生遗漏、陈旧或顺序抖动。

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listHarnessUiResources } from "./harness-resources.mjs";
import { stripJsComments } from "./harness-test-hygiene.mjs";

export const MODULEPRELOAD_START_MARKER = "<!-- @harness-modulepreload:start -->";
export const MODULEPRELOAD_END_MARKER = "<!-- @harness-modulepreload:end -->";

const HTML_LINK_TAG_RE = /<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const HTML_SCRIPT_TAG_RE = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const HTML_COMMENT_OR_LINK_RE = /<!--[\s\S]*?-->|<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;

function stripHtmlComments(html) {
  return String(html || "").replace(/<!--[\s\S]*?-->/g, "");
}

// 单趟词法扫描 HTML 标签属性表：属性名须完整读取（起于起始/空白或前属性值闭合后），
// 彻底排除 data-rel / data-href 等连字符前缀与引号内伪属性子串，并安全剔除自闭合尾部 `/`。
function parseHtmlAttrs(rawAttrs) {
  const src = String(rawAttrs || "");
  const n = src.length;
  const attrs = new Map();
  let i = 0;

  while (i < n) {
    while (i < n && (/\s/.test(src[i]) || src[i] === "/")) i++;
    if (i >= n) break;

    const nameStart = i;
    while (i < n && !/[\s=\/"'<>]/.test(src[i])) i++;
    const name = src.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }

    while (i < n && /\s/.test(src[i])) i++;

    let value = "";
    if (i < n && src[i] === "=") {
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      if (i < n && (src[i] === "\"" || src[i] === "'")) {
        const quote = src[i++];
        const valStart = i;
        while (i < n && src[i] !== quote) i++;
        value = src.slice(valStart, i);
        if (i < n && src[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < n && !/[\s"'=<>`]/.test(src[i])) i++;
        value = src.slice(valStart, i);
        // 剔除未加引号属性紧贴自闭合斜杠的尾部 `/`（如 <link rel=modulepreload href=/ui/btn.js/>）
        if (value.endsWith("/") && /^\s*$/.test(src.slice(i))) {
          value = value.slice(0, -1);
        }
      }
    }

    if (!attrs.has(name)) {
      attrs.set(name, value.trim());
    }
  }

  return attrs;
}

function readHtmlAttr(attrs, name) {
  const map = attrs instanceof Map ? attrs : parseHtmlAttrs(attrs);
  const key = String(name || "").toLowerCase();
  return map.has(key) ? map.get(key) : null;
}

// 解析 <script ...> 属性（忽略 HTML 注释、支持 type/src 任意属性顺序）
function extractModuleScriptsFromHtml(html) {
  const found = [];
  const cleaned = stripHtmlComments(html);
  for (const match of cleaned.matchAll(HTML_SCRIPT_TAG_RE)) {
    const attrMap = parseHtmlAttrs(match[1]);
    const type = readHtmlAttr(attrMap, "type");
    if (!type || type.toLowerCase() !== "module") continue;
    const src = readHtmlAttr(attrMap, "src");
    if (src && src.startsWith("/") && src.length > 1) found.push(src.slice(1));
  }
  return found;
}

function parseModulepreloadHref(attrs) {
  const attrMap = parseHtmlAttrs(attrs);
  const rel = readHtmlAttr(attrMap, "rel");
  if (!rel) return null;
  const relTokens = rel.toLowerCase().split(/\s+/);
  if (!relTokens.includes("modulepreload")) return null;
  const href = readHtmlAttr(attrMap, "href");
  if (!href || !href.startsWith("/") || href.length <= 1) return null;
  return href.slice(1);
}

// 解析 <link ...> 中的 modulepreload 条目（忽略 HTML 注释、支持 rel/href 任意属性顺序）
function extractModulepreloadsFromHtml(html) {
  const found = [];
  const cleaned = stripHtmlComments(html);
  for (const match of cleaned.matchAll(HTML_LINK_TAG_RE)) {
    const file = parseModulepreloadHref(match[1]);
    if (file) found.push(file);
  }
  return found;
}

// 清理标记区块外的真实游离 <link rel="modulepreload">：
// 1. 保留 HTML 注释与 data-rel / 引号内伪属性等非 modulepreload 标签；
// 2. 仅当整行只含游离标签及空白时才删除整行，不吞同行后续合法标签缩进；
// 3. 同一行连续多个游离标签合并清理，确保不残留空行。
function stripStrayModulepreloads(htmlFragment) {
  const src = String(htmlFragment || "");
  const removals = [];
  for (const match of src.matchAll(HTML_COMMENT_OR_LINK_RE)) {
    if (match[0].startsWith("<!--")) continue;
    if (!parseModulepreloadHref(match[1])) continue;
    removals.push({ start: match.index, end: match.index + match[0].length });
  }
  if (!removals.length) return src;

  const groups = [];
  for (const item of removals) {
    const prev = groups[groups.length - 1];
    if (prev && /^[ \t]*$/.test(src.slice(prev.end, item.start))) {
      prev.end = item.end;
    } else {
      groups.push({ start: item.start, end: item.end });
    }
  }

  let out = "";
  let cursor = 0;
  for (const group of groups) {
    let wsStart = group.start;
    while (wsStart > cursor && (src[wsStart - 1] === " " || src[wsStart - 1] === "\t")) {
      wsStart--;
    }
    let wsEnd = group.end;
    while (wsEnd < src.length && (src[wsEnd] === " " || src[wsEnd] === "\t")) {
      wsEnd++;
    }
    let eolEnd = wsEnd;
    if (src[eolEnd] === "\r" && src[eolEnd + 1] === "\n") eolEnd += 2;
    else if (src[eolEnd] === "\n") eolEnd += 1;

    const atLineStart = wsStart === 0 || src[wsStart - 1] === "\n";
    const atLineEnd = eolEnd > wsEnd || wsEnd === src.length;

    if (atLineStart && atLineEnd) {
      out += src.slice(cursor, wsStart);
      cursor = eolEnd;
    } else if (atLineStart) {
      out += src.slice(cursor, group.start);
      cursor = wsEnd;
    } else if (atLineEnd) {
      out += src.slice(cursor, wsStart);
      cursor = wsEnd;
    } else {
      out += src.slice(cursor, group.start);
      cursor = wsStart < group.start ? wsEnd : group.end;
    }
  }
  out += src.slice(cursor);
  return out;
}

// 与 check-harness-assets.mjs 共享同一静态/动态本地导入提取规则，先剥离 JS 注释避免注释内伪 import/from 误报。
export function extractLocalImports(source, { dynamic = true } = {}) {
  const stripped = stripJsComments(source);
  const imports = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    ...(dynamic ? [/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g] : []),
  ];
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) {
      if (match[1].startsWith(".")) imports.add(match[1]);
    }
  }
  return imports;
}

// 确定性分层序：先底层共享模块（ui -> core -> vendor -> 根工具模块），再业务功能模块（features），
// 同层内严格按 POSIX 路径 ASCII 码点升序，避免跨平台 locale 差异造成 diff 抖动。
function preloadLayerRank(file) {
  if (file.startsWith("ui/")) return 0;
  if (file.startsWith("core/")) return 1;
  if (file.startsWith("vendor/")) return 2;
  if (!file.includes("/")) return 3;
  if (file.startsWith("features/")) return 4;
  return 5;
}

export function comparePreloadPaths(left, right) {
  const rankDiff = preloadLayerRank(left) - preloadLayerRank(right);
  if (rankDiff !== 0) return rankDiff;
  return left < right ? -1 : left > right ? 1 : 0;
}

function toKiB(bytes) {
  return Number((bytes / 1024).toFixed(1));
}

// 计算首屏入口的完整静态依赖闭包与应预加载列表（含模块总数与 KiB 体积统计）。
export async function computeFirstScreenPreloads(assetRoot, { entry = "app.js", htmlFile = "index.html" } = {}) {
  const resolvedRoot = resolve(assetRoot);
  const resources = await listHarnessUiResources(resolvedRoot);
  const jsFiles = resources
    .filter(resource => resource.file.endsWith(".js") || resource.file.endsWith(".mjs"))
    .map(resource => resource.file)
    .sort();

  const sources = new Map();
  const fileSizes = new Map();
  for (const file of jsFiles) {
    const buffer = await readFile(resolve(resolvedRoot, file));
    sources.set(file, buffer.toString("utf8"));
    fileSizes.set(file, buffer.byteLength);
  }

  if (!sources.has(entry)) {
    throw new Error(`未在 ${resolvedRoot} 中找到入口模块：${entry}`);
  }

  const scripts = new Set([entry]);
  const htmlPath = resolve(resolvedRoot, htmlFile);
  if (existsSync(htmlPath)) {
    const html = await readFile(htmlPath, "utf8");
    for (const scriptFile of extractModuleScriptsFromHtml(html)) {
      scripts.add(scriptFile);
    }
  }

  const closureSet = new Set();
  (function visit(file) {
    if (closureSet.has(file) || !sources.has(file)) return;
    closureSet.add(file);
    for (const specifier of extractLocalImports(sources.get(file), { dynamic: false })) {
      visit(posix.normalize(posix.join(posix.dirname(file), specifier)));
    }
  })(entry);

  const closure = [...closureSet].sort(comparePreloadPaths);
  const preloads = closure.filter(file => !scripts.has(file));
  const closureBytes = closure.reduce((sum, file) => sum + (fileSizes.get(file) || 0), 0);
  const preloadBytes = preloads.reduce((sum, file) => sum + (fileSizes.get(file) || 0), 0);

  return {
    assetRoot: resolvedRoot,
    entry,
    scripts: [...scripts].sort(comparePreloadPaths),
    closure,
    preloads,
    fileSizes,
    closureCount: closure.length,
    closureBytes,
    closureKiB: toKiB(closureBytes),
    preloadCount: preloads.length,
    preloadBytes,
    preloadKiB: toKiB(preloadBytes),
  };
}

export function renderModulepreloadBlock(preloads, { indent = "  ", eol = "\n" } = {}) {
  const lines = [
    `${indent}${MODULEPRELOAD_START_MARKER}`,
    ...preloads.map(file => `${indent}<link rel="modulepreload" href="/${file}">`),
    `${indent}${MODULEPRELOAD_END_MARKER}`,
  ];
  return lines.join(eol);
}

function resolveTargetAssetRoot(root, { assetRoot = null, htmlFile = "index.html" } = {}) {
  const resolvedRoot = resolve(root);
  if (assetRoot) return resolve(resolvedRoot, assetRoot);
  const repoAssetsRoot = resolve(resolvedRoot, "assets/harness");
  if (existsSync(resolve(repoAssetsRoot, htmlFile))) return repoAssetsRoot;
  if (existsSync(resolve(resolvedRoot, htmlFile))) return resolvedRoot;
  return repoAssetsRoot;
}

function locateMarkerBlock(html) {
  const startMatches = [];
  let cursor = 0;
  while (cursor <= html.length) {
    const idx = html.indexOf(MODULEPRELOAD_START_MARKER, cursor);
    if (idx < 0) break;
    startMatches.push(idx);
    cursor = idx + MODULEPRELOAD_START_MARKER.length;
  }
  const endMatches = [];
  cursor = 0;
  while (cursor <= html.length) {
    const idx = html.indexOf(MODULEPRELOAD_END_MARKER, cursor);
    if (idx < 0) break;
    endMatches.push(idx);
    cursor = idx + MODULEPRELOAD_END_MARKER.length;
  }

  if (startMatches.length === 0 || endMatches.length === 0) {
    return {
      error: `index.html 缺少 ${MODULEPRELOAD_START_MARKER} 与 ${MODULEPRELOAD_END_MARKER} 标记区块`,
    };
  }
  if (startMatches.length > 1 || endMatches.length > 1) {
    return {
      error: `index.html 存在重复的 @harness-modulepreload 标记（start=${startMatches.length}, end=${endMatches.length}）`,
    };
  }
  const startIdx = startMatches[0];
  const endIdx = endMatches[0];
  if (endIdx < startIdx) {
    return {
      error: `index.html 中 ${MODULEPRELOAD_END_MARKER} 出现在 ${MODULEPRELOAD_START_MARKER} 之前`,
    };
  }

  const lineStart = html.lastIndexOf("\n", startIdx) + 1;
  const leading = html.slice(lineStart, startIdx);
  const indent = /^[ \t]*$/.test(leading) ? leading : "  ";
  const blockStart = /^[ \t]*$/.test(leading) ? lineStart : startIdx;
  const blockEnd = endIdx + MODULEPRELOAD_END_MARKER.length;
  return { blockStart, blockEnd, indent };
}

// 校验或幂等重写 assets/harness/index.html 中的 modulepreload 区块。
export async function syncHarnessPreloads(root, { write = false, entry = "app.js", htmlFile = "index.html", assetRoot = null } = {}) {
  const targetAssetRoot = resolveTargetAssetRoot(root, { assetRoot, htmlFile });
  const htmlPath = resolve(targetAssetRoot, htmlFile);
  const html = await readFile(htmlPath, "utf8");
  const stats = await computeFirstScreenPreloads(targetAssetRoot, { entry, htmlFile });
  const marker = locateMarkerBlock(html);

  if (marker.error) {
    return {
      ok: false,
      changed: false,
      write,
      htmlPath,
      ...stats,
      missing: [],
      extra: [],
      duplicates: [],
      stray: [],
      orderOrFormatMismatch: false,
      errors: [marker.error],
    };
  }

  const eol = html.includes("\r\n") ? "\r\n" : "\n";
  const { blockStart, blockEnd, indent } = marker;
  const beforeBlock = html.slice(0, blockStart);
  const currentBlock = html.slice(blockStart, blockEnd);
  const afterBlock = html.slice(blockEnd);

  const blockPreloads = extractModulepreloadsFromHtml(currentBlock);
  const stray = [
    ...extractModulepreloadsFromHtml(beforeBlock),
    ...extractModulepreloadsFromHtml(afterBlock),
  ];

  const expectedSet = new Set(stats.preloads);
  const seen = new Set();
  const duplicates = [];
  for (const file of blockPreloads) {
    if (seen.has(file) && !duplicates.includes(file)) duplicates.push(file);
    seen.add(file);
  }

  const missing = stats.preloads.filter(file => !seen.has(file));
  const extra = [...seen].filter(file => !expectedSet.has(file)).sort(comparePreloadPaths);
  const renderedBlock = renderModulepreloadBlock(stats.preloads, { indent, eol });
  const orderOrFormatMismatch = missing.length === 0
    && extra.length === 0
    && duplicates.length === 0
    && currentBlock !== renderedBlock;

  if (write) {
    const cleanBefore = stripStrayModulepreloads(beforeBlock);
    const cleanAfter = stripStrayModulepreloads(afterBlock);
    const nextHtml = `${cleanBefore}${renderedBlock}${cleanAfter}`;
    const changed = nextHtml !== html;
    if (changed) {
      await writeFile(htmlPath, nextHtml, "utf8");
    }
    return {
      ok: true,
      changed,
      write: true,
      htmlPath,
      ...stats,
      missing,
      extra,
      duplicates,
      stray,
      orderOrFormatMismatch,
      errors: [],
    };
  }

  const errors = [];
  for (const file of missing) {
    errors.push(`index.html 缺少入口静态依赖的预加载：/${file}`);
  }
  for (const file of extra) {
    errors.push(`index.html 预加载了入口不再静态依赖或与 <script type="module"> 重复的模块：/${file}`);
  }
  for (const file of duplicates) {
    errors.push(`index.html 的 modulepreload 区块包含重复条目：/${file}`);
  }
  for (const file of stray) {
    errors.push(`index.html 在 @harness-modulepreload 标记区块之外存在游离预加载：/${file}`);
  }
  if (orderOrFormatMismatch) {
    errors.push("index.html 的 @harness-modulepreload 区块顺序或缩进格式与规范输出不一致");
  }

  return {
    ok: errors.length === 0,
    changed: false,
    write: false,
    htmlPath,
    ...stats,
    missing,
    extra,
    duplicates,
    stray,
    orderOrFormatMismatch,
    errors,
  };
}

function parseCliArgs(argv) {
  let check = false;
  let write = false;
  let root = resolve(import.meta.dirname, "..");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--write") {
      write = true;
    } else if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("--root 参数缺少目录路径");
      root = resolve(value);
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) throw new Error("--root 参数缺少目录路径");
      root = resolve(value);
    } else if (arg === "-h" || arg === "--help") {
      console.log("用法：node scripts/sync-harness-preloads.mjs [--check | --write] [--root <dir>]");
      process.exit(0);
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }

  if (check && write) {
    throw new Error("--check 与 --write 不能同时指定");
  }
  return { write, root };
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const invokedPath = resolve(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === invokedPath.toLowerCase()
    : selfPath === invokedPath;
}

if (isExecutedDirectly()) {
  try {
    const { write, root } = parseCliArgs(process.argv.slice(2));
    const result = await syncHarnessPreloads(root, { write });
    const summary = `首屏静态闭包 ${result.closureCount} 个模块（${result.closureKiB.toFixed(1)} KiB），index.html 预加载 ${result.preloadCount} 个模块（${result.preloadKiB.toFixed(1)} KiB）`;
    if (!result.ok) {
      console.error(`Harness modulepreload 检查未通过（${summary}）：\n${result.errors.join("\n")}\n\n请运行 node scripts/sync-harness-preloads.mjs --write 一键同步 assets/harness/index.html。`);
      process.exitCode = 1;
    } else if (write) {
      if (result.changed) {
        const details = [];
        if (result.missing.length) details.push(`补齐 ${result.missing.length} 条`);
        if (result.extra.length) details.push(`移除 ${result.extra.length} 条`);
        if (result.duplicates.length) details.push(`去重 ${result.duplicates.length} 条`);
        if (result.stray.length) details.push(`收拢游离 ${result.stray.length} 条`);
        if (result.orderOrFormatMismatch) details.push("规范化排序与格式");
        console.log(`已同步 assets/harness/index.html modulepreload 区块（${details.join("、") || "已更新"}）：${summary}。`);
      } else {
        console.log(`assets/harness/index.html modulepreload 区块已是最新，无需写入：${summary}。`);
      }
    } else {
      console.log(`Harness modulepreload 检查通过：${summary}。`);
    }
  } catch (error) {
    console.error(`sync-harness-preloads 执行失败：${error.message}`);
    process.exitCode = 1;
  }
}
