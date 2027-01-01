// Phase 1（A 组）Markdown 引擎与共享 Shiki 高亮综合验收测试：
// 覆盖 2026-12-16 架构重构收尾纠偏执行提示词 第 6.1 节 第 1、2、3、4、6、7、8 条，
// 验证固定语义不变量、DOMPurify 配置与钩子真实执行效果、流式增量与一次性解析逐字节自洽。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked, Renderer, marked } from "marked";
import { buildVirtualWorkspaceFixtureRoutes, createWorkspaceSsrLoader, respondVirtualFixtureRoute } from "./fixtures/logic-parity-test-helpers.mjs";
import {
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getMemberPath,
  getStaticStringValue,
  hasAstNode,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { loadUiStylesheet, parseCss } from "./harness-css-helper.mjs";

const { getSsr: getMarkdownSsr, closeSsr: closeMarkdownSsr } = createWorkspaceSsrLoader(path.resolve(import.meta.dirname, ".."));

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE_SRC_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src");
const MARKDOWN_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown");
const HIGHLIGHT_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/highlight");
const PANEL_ENGINE_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/engines/panel");

// Node 22 原生 TS 剥离执行辅助：将 engines/{markdown,highlight} 与 workspace 纯 .ts 内部无扩展名相对导入解析到 .ts 源码，零构建产物依赖。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) {
      return { shortCircuit: true, url: "data:text/javascript,export default '';" };
    }
    if (specifier === "@elves/ui") {
      return { shortCircuit: true, url: pathToFileURL(path.join(REPO_ROOT, "packages/elves-ui/src/lib/clipboard.ts")).href };
    }
    if (
      context.parentURL &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".mjs")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      if (parentPath.startsWith(WORKSPACE_SRC_DIR)) {
        const candidate = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
        if (existsSync(candidate)) {
          return { shortCircuit: true, url: pathToFileURL(candidate).href };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

// Node 环境为 markdown.ts 顶层事件监听提供最小无害桩（仅限 Node 纯逻辑测试导入）。
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    addEventListener() {},
    querySelectorAll() {
      return [];
    },
  };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    addEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
}

const markdownDirUrl = pathToFileURL(MARKDOWN_ENGINE_DIR).href;
const highlightDirUrl = pathToFileURL(HIGHLIGHT_ENGINE_DIR).href;

const [markdownRendererMod, markdownMod, attachmentsMod, codeFenceMod, frameSchedulerMod, engineMod, highlightMod] = await Promise.all([
  import(`${markdownDirUrl}/markdownRenderer.ts`),
  import(`${markdownDirUrl}/markdown.ts`),
  import(`${markdownDirUrl}/attachments.ts`),
  import(`${markdownDirUrl}/codeFence.ts`),
  import(`${markdownDirUrl}/frameScheduler.ts`),
  import(`${markdownDirUrl}/incrementalEngine.ts`),
  import(`${highlightDirUrl}/index.ts`),
]);

const { createMarkdownRenderer, stripUserMessageInterBlockNewlines } = markdownRendererMod;
const { stabilizeStreamingMarkdown, stripGoalSentinelForDisplay } = markdownMod;
const { attachmentsFromRemoteImages, canonicalImageMime, safeInlineImageSource, videoPreviewMarkup } = attachmentsMod;
const { appendCodeLines, bucketCodeLines, CODE_MAJOR_BUCKET_SIZE, CODE_MINOR_BUCKET_SIZE } = codeFenceMod;
const { DEFAULT_FRAME_BUDGET_MS, FrameBudgetScheduler } = frameSchedulerMod;
const { createIncrementalMarkdownEngine, mayDefineLinkReference, renderDocumentHtml, stripHighlightAndBucketSpans } = engineMod;
const {
  advanceIncrementalShikiHighlight,
  computeWcagContrastRatio,
  ELVES_CODE_SURFACE_BACKGROUNDS,
  ELVES_HIGHLIGHT_PALETTE_HEX,
  ensureShikiLanguageLoaded,
  getLoadedShikiLanguages,
  getSharedShikiHighlighterIfReady,
  normalizeShikiLanguage,
  resetSharedShikiHighlighterForTests,
  tokenizeCodeOneShot,
} = highlightMod;

const VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const DROP_CONTENT_HTML_TAGS = new Set(["script", "style", "iframe", "object", "embed", "svg", "math", "noembed", "noframes"]);
const SAFE_URI_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:", "file:", "data:", "blob:"]);

function decodeBasicHtmlEntities(value) {
  return String(value ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeHtmlAttrValue(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function createCapturingDOMPurify({ supportSetConfig = false } = {}) {
  const hooks = new Map();
  let lastConfig = null;
  let sanitizeCalls = 0;
  const hookCalls = new Map();
  const strippedTags = [];
  const strippedAttrs = [];
  const instances = [];

  const getHookList = (name, source = hooks) => source.get(name) ?? [];
  const bumpHookCalls = name => hookCalls.set(name, (hookCalls.get(name) ?? 0) + 1);

  const sanitizeHtmlWithConfig = (dirty, config, activeHooks = hooks) => {
    const raw = String(dirty ?? "");
    if (!config) return raw;

    const allowedTags = Array.isArray(config.ALLOWED_TAGS) ? new Set(config.ALLOWED_TAGS.map(t => String(t).toLowerCase())) : null;
    const forbidTags = Array.isArray(config.FORBID_TAGS) ? new Set(config.FORBID_TAGS.map(t => String(t).toLowerCase())) : new Set();
    const allowedAttrs = Array.isArray(config.ALLOWED_ATTR) ? new Set(config.ALLOWED_ATTR.map(a => String(a).toLowerCase())) : null;
    const forbidAttrs = Array.isArray(config.FORBID_ATTR) ? new Set(config.FORBID_ATTR.map(a => String(a).toLowerCase())) : new Set();
    const uriSafeAttrs = Array.isArray(config.ADD_URI_SAFE_ATTR) ? new Set(config.ADD_URI_SAFE_ATTR.map(a => String(a).toLowerCase())) : new Set();
    const allowDataAttr = config.ALLOW_DATA_ATTR !== false;
    const allowAriaAttr = config.ALLOW_ARIA_ATTR !== false;
    const allowUnknownProtocols = Boolean(config.ALLOW_UNKNOWN_PROTOCOLS);
    const allowComments = Boolean(config.ALLOW_COMMENTS);
    const uponAttrHooks = getHookList("uponSanitizeAttribute", activeHooks);
    const afterAttrHooks = getHookList("afterSanitizeAttributes", activeHooks);

    const tokenRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
    const openStack = [];
    let dropContentTag = null;
    let out = "";
    let cursor = 0;
    let match;

    while ((match = tokenRe.exec(raw)) !== null) {
      if (match.index > cursor && !dropContentTag) {
        out += raw.slice(cursor, match.index);
      }
      cursor = tokenRe.lastIndex;

      const token = match[0];
      if (token.startsWith("<!--")) {
        if (!dropContentTag && allowComments) out += token;
        continue;
      }

      const isClosing = Boolean(match[1]);
      const tagLower = match[2].toLowerCase();
      const rawAttrChunk = match[3] || "";
      const selfClosing = !isClosing && /\/\s*$/.test(rawAttrChunk);
      const attrBody = selfClosing ? rawAttrChunk.replace(/\/\s*$/, "") : rawAttrChunk;

      if (dropContentTag) {
        if (isClosing && tagLower === dropContentTag) dropContentTag = null;
        continue;
      }

      const tagDisallowed = forbidTags.has(tagLower) || (allowedTags !== null && !allowedTags.has(tagLower));
      if (tagDisallowed) {
        if (!isClosing) {
          strippedTags.push(tagLower);
          if (!selfClosing && DROP_CONTENT_HTML_TAGS.has(tagLower)) {
            dropContentTag = tagLower;
          }
        }
        continue;
      }

      if (isClosing) {
        for (let i = openStack.length - 1; i >= 0; i--) {
          if (openStack[i].tagLower === tagLower) {
            openStack.length = i;
            break;
          }
        }
        out += token;
        continue;
      }

      // 先完整解析所有原始属性，再执行白名单与钩子，确保 node.classList / getAttribute 不受属性书写顺序影响
      const parsedAttrs = [];
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrBody)) !== null) {
        const rawName = am[1];
        const attrLower = rawName.toLowerCase();
        const hasValue = am[2] !== undefined || am[3] !== undefined || am[4] !== undefined;
        const rawVal = am[2] ?? am[3] ?? am[4] ?? "";
        parsedAttrs.push({
          rawName,
          attrLower,
          rawToken: am[0],
          hasValue,
          rawVal,
          decodedVal: hasValue ? decodeBasicHtmlEntities(rawVal) : "",
        });
      }

      const attrMap = new Map();
      for (const attr of parsedAttrs) {
        attrMap.set(attr.attrLower, attr.decodedVal);
      }
      const mutatedKeys = new Set();
      const parentEntry = openStack.length > 0 ? openStack[openStack.length - 1] : null;
      const getClasses = () =>
        new Set(
          String(attrMap.get("class") ?? "")
            .split(/\s+/)
            .filter(Boolean),
        );
      const node = {
        tagName: tagLower.toUpperCase(),
        parentElement: parentEntry ? { tagName: parentEntry.tagLower.toUpperCase() } : null,
        classList: {
          contains: cls => getClasses().has(cls),
          add: (...names) => {
            const set = getClasses();
            for (const name of names) {
              if (name) set.add(name);
            }
            attrMap.set("class", [...set].join(" "));
            mutatedKeys.add("class");
          },
        },
        getAttribute: k => {
          const key = String(k).toLowerCase();
          return attrMap.has(key) ? attrMap.get(key) : null;
        },
        setAttribute: (k, v) => {
          const key = String(k).toLowerCase();
          attrMap.set(key, String(v));
          mutatedKeys.add(key);
        },
      };

      const keptAttrParts = [];
      const emittedKeys = new Set();
      for (const attr of parsedAttrs) {
        if (forbidAttrs.has(attr.attrLower)) {
          strippedAttrs.push({ tag: tagLower, attr: attr.attrLower, reason: "forbid-attr" });
          continue;
        }
        const inAllowed = allowedAttrs === null || allowedAttrs.has(attr.attrLower);
        const wildcardAllowed = (attr.attrLower.startsWith("data-") && allowDataAttr) || (attr.attrLower.startsWith("aria-") && allowAriaAttr);
        if (!inAllowed && !wildcardAllowed) {
          strippedAttrs.push({ tag: tagLower, attr: attr.attrLower, reason: "not-allowed-attr" });
          continue;
        }

        const hookData = { attrName: attr.attrLower, attrValue: attr.decodedVal, keepAttr: true };
        for (const fn of uponAttrHooks) {
          bumpHookCalls("uponSanitizeAttribute");
          fn(node, hookData);
          if (!hookData.keepAttr) break;
        }
        if (!hookData.keepAttr) {
          strippedAttrs.push({ tag: tagLower, attr: attr.attrLower, reason: "hook" });
          continue;
        }

        if (!allowUnknownProtocols && (attr.attrLower === "href" || attr.attrLower === "src") && !uriSafeAttrs.has(attr.attrLower)) {
          const protoMatch = /^\s*([a-z][a-z0-9+.-]*:)/i.exec(hookData.attrValue);
          if (protoMatch && !SAFE_URI_PROTOCOLS.has(protoMatch[1].toLowerCase())) {
            strippedAttrs.push({ tag: tagLower, attr: attr.attrLower, reason: "unknown-protocol" });
            continue;
          }
        }

        if (mutatedKeys.has(attr.attrLower)) {
          const nextVal = attrMap.get(attr.attrLower) ?? "";
          keptAttrParts.push(`${attr.rawName}="${escapeHtmlAttrValue(nextVal)}"`);
          mutatedKeys.delete(attr.attrLower);
        } else if (hookData.attrValue !== attr.decodedVal) {
          keptAttrParts.push(`${attr.rawName}="${escapeHtmlAttrValue(hookData.attrValue)}"`);
        } else {
          keptAttrParts.push(attr.rawToken);
        }
        emittedKeys.add(attr.attrLower);
      }

      for (const fn of afterAttrHooks) {
        bumpHookCalls("afterSanitizeAttributes");
        fn(node);
      }

      for (const key of mutatedKeys) {
        if (emittedKeys.has(key) || forbidAttrs.has(key)) continue;
        if (allowedAttrs !== null && !allowedAttrs.has(key)) continue;
        keptAttrParts.push(`${key}="${escapeHtmlAttrValue(attrMap.get(key) ?? "")}"`);
        emittedKeys.add(key);
      }

      const closeSuffix = selfClosing ? "/>" : ">";
      out += keptAttrParts.length > 0 ? `<${match[2]} ${keptAttrParts.join(" ")}${closeSuffix}` : `<${match[2]}${closeSuffix}`;
      if (!selfClosing && !VOID_HTML_TAGS.has(tagLower)) {
        openStack.push({ tagLower });
      }
    }

    if (cursor < raw.length && !dropContentTag) {
      out += raw.slice(cursor);
    }
    return out;
  };

  return {
    createDOMPurify: () => {
      if (!supportSetConfig) {
        return {
          isSupported: true,
          addHook(name, fn) {
            const list = hooks.get(name) ?? [];
            list.push(fn);
            hooks.set(name, list);
          },
          sanitize(html, config) {
            lastConfig = config;
            sanitizeCalls += 1;
            return sanitizeHtmlWithConfig(html, config);
          },
        };
      }
      const instanceHooks = new Map();
      const record = {
        setConfigCalls: 0,
        parseConfigCalls: 0,
        sanitizeCalls: 0,
        sanitizeWithConfigArgCalls: 0,
        presetConfig: null,
        hookNames: [],
      };
      instances.push(record);
      return {
        isSupported: true,
        setConfig(cfg) {
          record.setConfigCalls += 1;
          record.parseConfigCalls += 1;
          record.presetConfig = cfg;
          lastConfig = cfg;
        },
        addHook(name, fn) {
          record.hookNames.push(name);
          const list = instanceHooks.get(name) ?? [];
          list.push(fn);
          instanceHooks.set(name, list);
          const sharedList = hooks.get(name) ?? [];
          sharedList.push(fn);
          hooks.set(name, sharedList);
        },
        sanitize(html, config) {
          sanitizeCalls += 1;
          record.sanitizeCalls += 1;
          if (arguments.length > 1 && config !== undefined) {
            record.sanitizeWithConfigArgCalls += 1;
          }
          const effectiveConfig = record.presetConfig ?? config;
          if (!record.presetConfig) {
            record.parseConfigCalls += 1;
            lastConfig = config;
          }
          return sanitizeHtmlWithConfig(html, effectiveConfig, instanceHooks);
        },
      };
    },
    getInstances() {
      return instances;
    },
    getHook(name) {
      return hooks.get(name)?.[0];
    },
    getHookCallCount(name) {
      return hookCalls.get(name) ?? 0;
    },
    getSanitizeCalls() {
      return sanitizeCalls;
    },
    getStrippedTags() {
      return [...strippedTags];
    },
    getStrippedAttrs() {
      return [...strippedAttrs];
    },
    getLastConfig() {
      return lastConfig;
    },
  };
}

function makeNewRenderer() {
  const purifyHarness = createCapturingDOMPurify();
  const instance = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: purifyHarness.createDOMPurify,
  });
  return { instance, purifyHarness };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function chunkStringFixed(str, step) {
  const out = [];
  for (let i = 0; i < str.length; i += step) {
    out.push(str.slice(i, i + step));
  }
  return out;
}

function chunkStringRandom(str, seed, minLen = 1, maxLen = 19) {
  const rand = mulberry32(seed);
  const out = [];
  let pos = 0;
  while (pos < str.length) {
    const size = minLen + Math.floor(rand() * (maxLen - minLen + 1));
    out.push(str.slice(pos, pos + size));
    pos += size;
  }
  return out;
}

function makeCodeDoc(lineCount, lang = "typescript") {
  const lines = ["下面是一段较长代码：", "", `\`\`\`${lang}`];
  for (let i = 0; i < lineCount; i++) {
    lines.push(`export const line_${i} = computeValue(${i}, "row-${i}"); // 注释 #${i}`);
  }
  lines.push("```", "", "代码结束后的说明段落，包含 **加粗** 与 `src/main.ts:12` 引用。");
  return lines.join("\n");
}

function makeTableDoc(rowCount) {
  const lines = ["数据对比表：", "", "| 序号 | 名称 | 说明 | 状态 |", "| --- | :--- | :---: | ---: |"];
  for (let i = 0; i < rowCount; i++) {
    lines.push(`| ${i + 1} | 项目 **${i}** | 包含 \`code_${i}\`<br>换行说明 | OK |`);
  }
  lines.push("", "表格之后的结束段落。");
  return lines.join("\n");
}

// ============================================================================
// 1. 语料库（覆盖第 6.1 节第 2 条全部场景）
// ============================================================================

const PARITY_CORPUS = [
  {
    name: "短回复-中英混排与基础格式",
    text: "你好 **世界**！请查看 [官方文档](https://example.com/docs) 与 `src/app.ts:42`。",
    options: {},
  },
  {
    name: "长中英文混排-标题-引用-嵌套列表",
    text: [
      "# 主标题 Heading",
      "",
      "第一段包含中英文混排：**「核心指标」**、*（补充说明）* 与 ~~（旧方案）~~。",
      "",
      "> 引用块第一行",
      "> 引用块第二行，带 [外链](https://elves.example.com/a?x=1&y=2)",
      "",
      "- 列表项 1",
      "  - 子列表 1.1",
      "  - 子列表 1.2",
      "- [x] 已完成任务",
      "- [ ] 待办任务",
      "",
      "1. 有序一",
      "2. 有序二",
      "",
      "---",
      "",
      "公式必须与线上一致保持纯文本：$x + y = z$ 与 $$a^2 + b^2 = c^2$$ 不做公式渲染。",
    ].join("\n"),
    options: {},
  },
  {
    name: "D6中文强调正例与防误伤负例",
    text: [
      "正例：**「加粗中文引号」**、**（括号加粗）**、*「斜体」*、~~（删除）~~。",
      "",
      "负例：2*3*4、a**2 + b**3、src/**/*.ts、fn(**kwargs)、int **ptr = NULL;、约 ~~100 次。",
    ].join("\n"),
    options: {},
  },
  {
    name: "长代码块420行(覆盖256/16/tail三段)",
    text: makeCodeDoc(420, "typescript"),
    options: {},
  },
  {
    name: "长GFM管道表220行",
    text: makeTableDoc(220),
    options: {},
  },
  {
    name: "嵌套与松散列表屏障",
    text: ["- 第一项", "", "- 第二项", "", "普通段落屏障（结束列表）", "", "- 新列表第一项"].join("\n"),
    options: {},
  },
  {
    name: "引用式链接定义文末出现(触发全量回退)",
    text: [
      "请先阅读 [设计规范][spec] 和 [实现细节][impl]。",
      "",
      "中间有代码块包含假定义：",
      "",
      "```python",
      "if seen[key]:",
      "    print('[12:00]: ok')",
      "```",
      "",
      "最后给出真实定义：",
      "",
      '[spec]: https://example.com/spec "规范"',
      "[impl]: https://example.com/impl",
    ].join("\n"),
    options: {},
  },
  {
    name: "Mermaid图表块闭合与前后正文",
    text: ["架构流向：", "", "```mermaid", "flowchart LR", "  A[输入] --> B[marked 分词]", "  B --> C[DOMPurify]", "```", "", "后续说明文字。"].join("\n"),
    options: {},
  },
  {
    name: "本地文件路径与WSL_UNC引用",
    text: [
      "请打开 src/engines/markdown/markdownRenderer.ts:120 或 `apps/elves-workspace/package.json`。",
      "",
      "显式链接：[渲染器](apps/elves-workspace/src/engines/markdown/markdownRenderer.ts#L10) 与 [绝对路径](file:///C:/work/demo.rs#L8)。",
      "",
      "网络链接不误伤：https://example.com/foo/bar.js:80 保持普通外链。",
    ].join("\n"),
    options: {},
  },
  {
    name: "Goal哨兵剥离与代码块内保护",
    text: [
      "任务进度汇报：",
      "",
      "```html",
      "<!-- GOAL_COMPLETE -->",
      "```",
      "",
      "行内代码 `<!-- GOAL_CANCELLED -->` 保持原样。",
      "",
      "全部验收完成！<!-- GOAL_COMPLETE -->",
    ].join("\n"),
    options: {},
  },
  {
    name: "XSS安全矩阵与原生HTML转义",
    text: [
      "<script>alert(1)</script>",
      "",
      "<img src=x onerror=alert(2)>",
      "",
      "[恶意链接](javascript:alert(3)) 与 [协议相对](//evil.example/x.js) 与 [数据链接](data:text/html,<script>alert(4)</script>)",
      "",
      "合法换行：第一行<br>第二行<br/>第三行。",
      "",
      "<!-- 普通跨行注释",
      "第二行 -->",
    ].join("\n"),
    options: {},
  },
  {
    name: "Setext标题开关-会话消息默认禁用",
    text: ["这不是标题", "---", "", "这也不是标题", "==="].join("\n"),
    options: { fileDocument: false },
  },
  {
    name: "Setext标题开关-文件预览模式启用",
    text: ["文件一级标题", "===", "", "文件二级标题", "---", "", "正文段落与 `README.md` 文件引用。"].join("\n"),
    options: { fileDocument: true },
  },
  {
    name: "用户消息Skill芯片与行内文件提及",
    text: "请用 $review-code 和 /commit 检查 @src/app.ts 与 @\\\\wsl.localhost\\Ubuntu\\home\\dev\\a.rs",
    options: {
      userMessage: true,
      skills: [{ name: "review-code", displayName: "Review Code", path: "/skills/review-code/SKILL.md" }],
      slashSkills: [{ name: "commit", command: "commit", displayName: "/commit", path: "/commands/commit.md" }],
    },
  },
  {
    name: "表格内br与对齐与空单元格",
    text: ["| 列A | 列B | 列C |", "| :--- | :---: | ---: |", "| a1<br>a2 | | `c1` |", "| **粗** | *斜* | ~~删~~ |"].join("\n"),
    options: {},
  },
];

// 固定预期语义断言：覆盖全部 15 组语料的结构、链接、表格、代码块、Goal 哨兵与 XSS 边界
function assertParityCorpusSemantics(itemName, html, { goalStripped = false } = {}) {
  switch (itemName) {
    case "短回复-中英混排与基础格式":
      assert.match(html, /<strong>世界<\/strong>/, `${itemName}: 粗体渲染缺失`);
      assert.match(html, /<a href="https:\/\/example\.com\/docs"[^>]*>官方文档<\/a>/, `${itemName}: 外链渲染缺失`);
      assert.match(html, /data-local-file-path="src\/app\.ts"/, `${itemName}: 行内本地路径属性缺失`);
      assert.match(html, /data-local-file-line="42"/, `${itemName}: 行号属性缺失`);
      break;
    case "长中英文混排-标题-引用-嵌套列表":
      assert.match(html, /<h1>主标题 Heading<\/h1>/, `${itemName}: H1 标题缺失`);
      assert.match(html, /<blockquote>[\s\S]*https:\/\/elves\.example\.com\/a\?x=1&amp;y=2/, `${itemName}: 引用块与外链缺失`);
      assert.match(html, /<ul>[\s\S]*<li>[\s\S]*<ul>[\s\S]*子列表 1\.1/, `${itemName}: 嵌套无序列表缺失`);
      assert.match(html, /<ol>[\s\S]*有序一[\s\S]*有序二<\/li>\s*<\/ol>/, `${itemName}: 有序列表缺失`);
      assert.match(html, /<hr>/, `${itemName}: 分隔线缺失`);
      assert.ok(html.includes("$x + y = z$") && html.includes("$$a^2 + b^2 = c^2$$"), `${itemName}: 公式须保持纯文本`);
      assert.doesNotMatch(html, /md-math-/, `${itemName}: 不得注入公式渲染节点`);
      break;
    case "D6中文强调正例与防误伤负例":
      assert.ok(html.includes("<strong>「加粗中文引号」</strong>"), `${itemName}: 中文引号加粗缺失`);
      assert.ok(html.includes("<strong>（括号加粗）</strong>"), `${itemName}: 中文括号加粗缺失`);
      assert.ok(html.includes("<em>「斜体」</em>"), `${itemName}: 中文斜体缺失`);
      assert.ok(html.includes("<del>（删除）</del>"), `${itemName}: 中文删除线缺失`);
      assert.ok(html.includes("src/**/*.ts") && html.includes("int **ptr = NULL;"), `${itemName}: Glob 与 C 指针不得被误伤`);
      break;
    case "长代码块420行(覆盖256/16/tail三段)":
      assert.match(html, /data-code-lang="typescript"/, `${itemName}: 代码语言标记缺失`);
      assert.match(html, /<pre><code>[\s\S]*line_0[\s\S]*line_419[\s\S]*<\/code><\/pre>/, `${itemName}: 420 行代码块结构不完整`);
      assert.match(html, /<strong>加粗<\/strong>[\s\S]*data-local-file-path="src\/main\.ts"/, `${itemName}: 代码块后正文缺失`);
      break;
    case "长GFM管道表220行":
      assert.match(html, /<table>[\s\S]*<thead>[\s\S]*<tbody>[\s\S]*code_0[\s\S]*code_219[\s\S]*<\/tbody>\s*<\/table>/, `${itemName}: 220 行表格结构不完整`);
      assert.ok(html.includes("<br>换行说明") && html.includes("表格之后的结束段落"), `${itemName}: 表格单元格换行与尾段缺失`);
      break;
    case "嵌套与松散列表屏障":
      assert.match(
        html,
        /<ul>[\s\S]*第一项[\s\S]*第二项[\s\S]*<\/ul>[\s\S]*<p>普通段落屏障（结束列表）<\/p>[\s\S]*<ul>[\s\S]*新列表第一项/,
        `${itemName}: 列表屏障结构错误`,
      );
      break;
    case "引用式链接定义文末出现(触发全量回退)":
      assert.match(html, /<a href="https:\/\/example\.com\/spec"[^>]*>设计规范<\/a>/, `${itemName}: 文末引用定义未回填 spec 链接`);
      assert.match(html, /<a href="https:\/\/example\.com\/impl"[^>]*>实现细节<\/a>/, `${itemName}: 文末引用定义未回填 impl 链接`);
      assert.match(html, /data-code-lang="python"[\s\S]*<pre><code>[\s\S]*print\('\[12:00\]: ok'\)/, `${itemName}: 代码块内假定义须原样保留`);
      assert.doesNotMatch(html, /\[spec\]:\s*https:\/\/example\.com\/spec/, `${itemName}: 已消费的链接定义不得泄漏至正文`);
      break;
    case "Mermaid图表块闭合与前后正文":
      assert.match(html, /class="code-block mermaid-block"\s+data-code-lang="mermaid"[\s\S]*<pre><code>flowchart LR/, `${itemName}: Mermaid 代码块结构缺失`);
      assert.ok(html.includes("后续说明文字"), `${itemName}: Mermaid 后续正文缺失`);
      break;
    case "本地文件路径与WSL_UNC引用":
      assert.match(
        html,
        /data-local-file-path="src\/engines\/markdown\/markdownRenderer\.ts"[^>]*data-local-file-line="120"/,
        `${itemName}: 显式行号本地路径缺失`,
      );
      assert.match(html, /data-local-file-path="apps\/elves-workspace\/package\.json"/, `${itemName}: 行内代码本地路径缺失`);
      assert.match(html, /<a href="https:\/\/example\.com\/foo\/bar\.js:80"[^>]*>/, `${itemName}: 网络外链不得被误判为本地文件`);
      break;
    case "Goal哨兵剥离与代码块内保护":
      assert.match(html, /<pre><code>&lt;!-- GOAL_COMPLETE --&gt;<\/code><\/pre>/, `${itemName}: 围栏代码块内 Goal 哨兵必须保留`);
      assert.ok(html.includes("<code>&lt;!-- GOAL_CANCELLED --&gt;</code>"), `${itemName}: 行内代码内 Goal 哨兵必须保留`);
      if (goalStripped) {
        assert.match(html, /<p>全部验收完成！<\/p>/, `${itemName}: 正文末尾 GOAL_COMPLETE 哨兵必须被剥离`);
        assert.doesNotMatch(html, /全部验收完成！[\s\S]*GOAL_COMPLETE/, `${itemName}: 渲染 HTML 中正文不得残留 GOAL_COMPLETE 哨兵`);
      }
      break;
    case "XSS安全矩阵与原生HTML转义":
      assert.doesNotMatch(html, /<script\b/i, `${itemName}: 不得输出未转义 <script> 标签`);
      assert.doesNotMatch(html, /<img\b[^>]*onerror=/i, `${itemName}: 不得输出带 onerror 的未转义 <img> 标签`);
      assert.doesNotMatch(html, /href\s*=\s*["']\s*(?:javascript:|data:|\/\/evil\.example)/i, `${itemName}: 危险协议链接必须被拦截`);
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), `${itemName}: 原生 <script> 须被安全转义`);
      assert.ok(html.includes("第一行<br>第二行<br>第三行"), `${itemName}: 合法 <br> 换行须保留`);
      break;
    case "Setext标题开关-会话消息默认禁用":
      assert.doesNotMatch(html, /<h[12]>/, `${itemName}: 会话消息模式禁止 Setext 标题`);
      assert.ok(html.includes("<p>这不是标题</p>") && html.includes("<hr>"), `${itemName}: Setext --- 在禁用时应落为普通段落与分隔线`);
      break;
    case "Setext标题开关-文件预览模式启用":
      assert.ok(html.includes("<h1>文件一级标题</h1>") && html.includes("<h2>文件二级标题</h2>"), `${itemName}: fileDocument=true 必须启用 Setext 标题`);
      assert.match(html, /data-local-file-path="README\.md"/, `${itemName}: 文件预览内路径引用缺失`);
      break;
    case "用户消息Skill芯片与行内文件提及":
      assert.match(html, /data-skill-name="review-code"/, `${itemName}: $skill 芯片缺失`);
      assert.match(html, /data-skill-name="commit"/, `${itemName}: /slash skill 芯片缺失`);
      assert.match(html, /data-file-mention-path="src\/app\.ts"/, `${itemName}: @文件 提及芯片缺失`);
      assert.match(html, /data-file-mention-path="\/\/wsl\.localhost\/Ubuntu\/home\/dev\/a\.rs"/, `${itemName}: WSL UNC 文件提及芯片缺失`);
      break;
    case "表格内br与对齐与空单元格":
      assert.match(
        html,
        /<table>[\s\S]*a1<br>a2[\s\S]*<strong>粗<\/strong>[\s\S]*<em>斜<\/em>[\s\S]*<del>删<\/del>[\s\S]*<\/table>/,
        `${itemName}: 表格内换行与内联格式缺失`,
      );
      break;
    default:
      assert.fail(`缺少固定预期语义断言覆盖：${itemName}`);
  }
}

// ============================================================================
// 测试 1：固定语义不变量 + DOMPurify 安全配置/Hook 实测 + 附件与公式边界（第 6.1 节第 1 条）
// ============================================================================

test("1. 语义与安全不变量：markdownRenderer.ts / markdown.ts / attachments.ts 固定语义与 DOMPurify 配置/Hook 实测", () => {
  const next = makeNewRenderer();

  // 1a. 全部 15 组语料固定语义断言（2026-12-29：userMessage 额外剔除块级标签间排版 `\n` 以安全恢复 pre-wrap）
  for (const item of PARITY_CORPUS) {
    const nextHtml = next.instance.markdown(item.text, [], item.options);
    assertParityCorpusSemantics(item.name, nextHtml, { goalStripped: false });
  }

  // 1a-2. 未闭合围栏代码块须自动闭合生成 <pre><code>；非 Mermaid 块顶栏包含紧邻复制按钮左侧的换行按钮，fileDocument 模式保留该类名
  const unclosedFenceHtml = next.instance.markdown("前文\n\n```ts\nconst x = 1;", [], {});
  assert.ok(
    /<div class="code-block" data-code-lang="ts"><div class="code-header"><span>ts<\/span><div class="code-header-actions"><button class="code-wrap-toggle" type="button" title="自动换行">换行<\/button><button class="copy-code" type="button">复制<\/button><\/div><\/div><pre><code>const x = 1;<\/code><\/pre><\/div>/.test(
      unclosedFenceHtml,
    ),
    `未闭合非 Mermaid 围栏代码块必须包含紧邻复制左侧的换行按钮并生成 <pre><code>，实际：${unclosedFenceHtml}`,
  );
  const fileDocFenceHtml = next.instance.markdown("```md\n# hello\n```", [], { fileDocument: true });
  assert.ok(
    /<div class="code-header-actions"><button class="code-wrap-toggle" type="button" title="自动换行">换行<\/button><button class="copy-code" type="button">复制<\/button><\/div>/.test(
      fileDocFenceHtml,
    ),
    `fileDocument 模式下 DOMPurify 白名单必须保留 code-header-actions 与 code-wrap-toggle，实际：${fileDocFenceHtml}`,
  );
  const mermaidFenceHtml = next.instance.markdown("```mermaid\ngraph TD\nA-->B\n```", [], {});
  assert.equal(/code-wrap-toggle/.test(mermaidFenceHtml), false, `Mermaid 围栏代码块不得渲染 code-wrap-toggle，实际：${mermaidFenceHtml}`);

  // 1b. inlineQuotes、remoteImages、remoteVideos、inline、verifyImplicitFileRefs 固定语义断言
  const remoteImages = [{ source: "shot.png", url: "/api/images/abc12345678901234567890", name: "shot.png", mime: "image/png" }];
  const remoteVideos = [{ source: "clip.mp4", url: `/api/videos/${"a".repeat(64)}`, poster: `/api/videos/${"a".repeat(64)}/poster`, name: "clip.mp4" }];
  const mediaMd = "截图 ![示例](shot.png) 与视频 ![演示](clip.mp4)";
  const mediaHtml = next.instance.markdown(mediaMd, remoteImages, { remoteVideos });
  assert.match(mediaHtml, /data-remote-media="\/api\/images\/abc12345678901234567890"/, "远程图片应渲染受控 data-remote-media");
  assert.match(mediaHtml, /class="message-video-preview"[\s\S]*data-remote-media="\/api\/videos\/a{64}\/poster"/, "远程视频应渲染封面预览按钮");

  const inlineQuoteText = "请修改「foo()」和正文";
  const quoteOpts = {
    userMessage: true,
    inlineQuotes: [{ placement: "inline", promptRange: [3, 10], kind: "code", role: "assistant", preview: "foo()", text: "foo()" }],
  };
  const inlineQuoteHtml = next.instance.markdown(inlineQuoteText, [], quoteOpts);
  assert.match(
    inlineQuoteHtml,
    /class="inline-quote message-inline-quote"[^>]*data-elves-inline-quote="1"[^>]*data-kind="code"[^>]*>[\s\S]*foo\(\)/,
    "用户消息行内短引用须渲染胶囊节点",
  );

  const verifyOpts = {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: p => (p.endsWith("exists.ts") ? { exists: true, kind: "file" } : p.endsWith("missing.ts") ? false : null),
  };
  const verifyMd = "存在 src/exists.ts、不存在 src/missing.ts、待探测 src/pending.ts。";
  const verifyHtml = next.instance.markdown(verifyMd, [], verifyOpts);
  assert.ok(verifyHtml.includes("不存在 src/missing.ts"), "校验不存在的隐式路径须保持纯文本");
  assert.match(verifyHtml, /data-pending-file-path="src\/pending\.ts"/, "待探测隐式路径须渲染 pending 占位");
  assert.doesNotMatch(verifyHtml, /data-pending-file-path="src\/missing\.ts"/, "已确认不存在路径不得渲染 pending 占位");

  // 1c. DOMPurify 安全白名单不变量断言 + 真实消毒过滤与 uponSanitizeAttribute hook 执行实测
  // 注：markdownRenderer.ts 仅注册 uponSanitizeAttribute 钩子，未注册 afterSanitizeAttributes。
  const purifyCfg = next.purifyHarness.getLastConfig();
  assert.ok(purifyCfg, "必须向 DOMPurify 传递显式安全白名单配置");
  assert.equal(purifyCfg.ALLOW_DATA_ATTR, false, "DOMPurify 必须关闭全局 data-* 通配放行");
  assert.equal(purifyCfg.ALLOW_ARIA_ATTR, false, "DOMPurify 必须关闭全局 aria-* 通配放行");
  assert.equal(purifyCfg.ALLOW_UNKNOWN_PROTOCOLS, false, "DOMPurify 必须禁止未知协议");
  assert.deepStrictEqual(purifyCfg.FORBID_ATTR, ["style"], "DOMPurify 必须禁用行内 style 属性");
  for (const forbiddenTag of ["script", "iframe", "object", "embed", "style", "svg", "form"]) {
    assert.ok(purifyCfg.FORBID_TAGS.includes(forbiddenTag), `DOMPurify FORBID_TAGS 必须包含 ${forbiddenTag}`);
  }
  for (const allowedTag of ["a", "code", "pre", "table", "thead", "tbody", "ul", "ol", "li", "h1", "strong", "em", "del", "br"]) {
    assert.ok(purifyCfg.ALLOWED_TAGS.includes(allowedTag), `DOMPurify ALLOWED_TAGS 必须包含 ${allowedTag}`);
  }
  for (const allowedAttr of [
    "data-local-file-path",
    "data-code-lang",
    "data-skill-name",
    "data-elves-file-mention",
    "data-elves-inline-quote",
    "data-remote-media",
  ]) {
    assert.ok(purifyCfg.ALLOWED_ATTR.includes(allowedAttr), `DOMPurify ALLOWED_ATTR 必须包含 ${allowedAttr}`);
  }
  assert.ok(next.purifyHarness.getSanitizeCalls() >= PARITY_CORPUS.length, "全部语料渲染必须经过 DOMPurify.sanitize");
  assert.ok(next.purifyHarness.getHookCallCount("uponSanitizeAttribute") > 0, "DOMPurify.sanitize 必须实际调用已注册的 uponSanitizeAttribute 安全钩子");

  // 直接喂入脏 HTML 验证 FORBID_TAGS / FORBID_ATTR / ALLOWED_ATTR / uponSanitizeAttribute Hook 真实剥离与放行效果
  const dirtyHtml = [
    "<script>alert(1)</script>",
    '<iframe src="https://evil.example"></iframe>',
    '<div data-code-lang="ts;onclick=1" class="code-block" style="color:red" data-evil="1" aria-label="sneaky" onclick="alert(2)">',
    '<a href="javascript:alert(3)">bad</a>',
    '<a href="https://example.com" class="local-file-reference" data-local-file-path="//evil.com/x.js">badpath</a>',
    '<span class="message-skill-reference" data-skill-name="git:commit">ok</span>',
    '<span class="other" data-skill-name="git:commit">badskill</span>',
    '<img class="message-image" src="https://evil.example/a.png" data-remote-media="https://evil.example/a.png">',
    "</div>",
  ].join("");
  const hookCallsBefore = next.purifyHarness.getHookCallCount("uponSanitizeAttribute");
  const sanitizedDirty = next.instance.sanitizeHtml(dirtyHtml);
  assert.ok(next.purifyHarness.getHookCallCount("uponSanitizeAttribute") > hookCallsBefore, "sanitizeHtml 必须触发 uponSanitizeAttribute 钩子");
  assert.doesNotMatch(sanitizedDirty, /<script\b|<iframe\b|alert\(1\)/i, "FORBID_TAGS 必须剥离 <script>/<iframe> 及其载荷");
  assert.doesNotMatch(sanitizedDirty, /\s(?:style|data-evil|aria-label|onclick)=/i, "FORBID_ATTR 与 ALLOWED_ATTR 必须剥离 style/未知 data-*/aria-*/事件属性");
  assert.doesNotMatch(sanitizedDirty, /data-code-lang="ts;onclick=1"/i, "Hook 必须剥离非法 data-code-lang");
  assert.doesNotMatch(sanitizedDirty, /href="javascript:/i, "Hook 与协议检查必须剥离 javascript: 链接");
  assert.doesNotMatch(sanitizedDirty, /data-local-file-path="\/\/evil\.com/i, "Hook 必须剥离协议相对公网路径");
  assert.doesNotMatch(sanitizedDirty, /class="other"[^>]*data-skill-name=/i, "Hook 必须剥离非技能节点上的 data-skill-name");
  assert.doesNotMatch(sanitizedDirty, /data-remote-media="https:\/\/evil\.example/i, "Hook 必须剥离公网 data-remote-media");
  assert.doesNotMatch(sanitizedDirty, /src="https:\/\/evil\.example/i, "Hook 必须剥离公网 img src");
  assert.match(sanitizedDirty, /<span class="message-skill-reference" data-skill-name="git:commit">ok<\/span>/, "合法技能节点属性必须保留");
  assert.match(sanitizedDirty, /<a href="https:\/\/example\.com" class="local-file-reference">badpath<\/a>/, "合法外链与 class 必须保留");

  const hook = next.purifyHarness.getHook("uponSanitizeAttribute");
  assert.equal(typeof hook, "function", "必须注册 DOMPurify uponSanitizeAttribute 安全钩子");

  const runHook = (tagName, attrs, attrName, attrValue) => {
    const classList = new Set(
      String(attrs.class || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const node = {
      tagName: tagName.toUpperCase(),
      classList: { contains: cls => classList.has(cls) },
      getAttribute: k => (k in attrs ? attrs[k] : null),
    };
    const data = { attrName, attrValue, keepAttr: true };
    hook(node, data);
    return data;
  };

  assert.equal(runHook("div", { class: "code-block" }, "data-code-lang", "typescript").keepAttr, true, "合法 data-code-lang 放行");
  assert.equal(runHook("div", { class: "code-block" }, "data-code-lang", "ts;onclick=1").keepAttr, false, "非法 data-code-lang 拦截");
  assert.equal(
    runHook("a", { class: "message-file-mention" }, "data-local-file-path", "\\\\wsl.localhost\\Ubuntu\\home\\a.rs").keepAttr,
    true,
    "WSL UNC 芯片路径放行",
  );
  assert.equal(runHook("a", { class: "local-file-reference" }, "data-local-file-path", "//evil.com/x.js").keepAttr, false, "协议相对公网路径必须拦截");
  assert.equal(runHook("span", { class: "message-skill-reference" }, "data-skill-name", "git:commit").keepAttr, true, "冒号命名空间技能名放行");
  assert.equal(runHook("span", { class: "other" }, "data-skill-name", "git:commit").keepAttr, false, "非技能节点禁止携带 data-skill-name");
  assert.equal(runHook("img", { class: "message-image" }, "data-remote-media", "/api/images/abc12345678901234567890").keepAttr, true, "受控远程图片放行");
  assert.equal(runHook("img", { class: "message-image" }, "data-remote-media", "https://evil.com/a.png").keepAttr, false, "公网 data-remote-media 拦截");

  // 1d. markdown.ts 流式修复与 Goal 哨兵函数：全部 22 组样本固定预期精确断言
  const repairSamples = [
    { sample: "普通文本", stabilized: "普通文本", finalText: "普通文本", streamingText: "普通文本" },
    {
      sample: "半截链接 [文档](https://example.com/a",
      stabilized: "半截链接 ",
      finalText: "半截链接 [文档](https://example.com/a",
      streamingText: "半截链接 [文档](https://example.com/a",
    },
    {
      sample: "半截图片\n![图](https://example.com/a",
      stabilized: "半截图片\n",
      finalText: "半截图片\n![图](https://example.com/a",
      streamingText: "半截图片\n![图](https://example.com/a",
    },
    { sample: "尾方括号 [待定]", stabilized: "尾方括号 ", finalText: "尾方括号 [待定]", streamingText: "尾方括号 [待定]" },
    { sample: "数组下标 JSON[0]", stabilized: "数组下标 JSON[0]", finalText: "数组下标 JSON[0]", streamingText: "数组下标 JSON[0]" },
    { sample: "任务框 - [ ] 未完", stabilized: "任务框 - [ ] 未完", finalText: "任务框 - [ ] 未完", streamingText: "任务框 - [ ] 未完" },
    { sample: "裸路径行号 src/app.ts:", stabilized: "裸路径行号 src/app.ts", finalText: "裸路径行号 src/app.ts:", streamingText: "裸路径行号 src/app.ts:" },
    {
      sample: "裸路径行号2 src/app.ts#L",
      stabilized: "裸路径行号2 src/app.ts",
      finalText: "裸路径行号2 src/app.ts#L",
      streamingText: "裸路径行号2 src/app.ts#L",
    },
    {
      sample: "网址不截断 https://example.com/foo/bar.js:",
      stabilized: "网址不截断 https://example.com/foo/bar.js:",
      finalText: "网址不截断 https://example.com/foo/bar.js:",
      streamingText: "网址不截断 https://example.com/foo/bar.js:",
    },
    {
      sample: "未闭合加粗 **正在输入中",
      stabilized: "未闭合加粗 **正在输入中**",
      finalText: "未闭合加粗 **正在输入中",
      streamingText: "未闭合加粗 **正在输入中",
    },
    { sample: "半个闭合星 **正在输入*", stabilized: "半个闭合星 **正在输入**", finalText: "半个闭合星 **正在输入*", streamingText: "半个闭合星 **正在输入*" },
    {
      sample: "加粗含URL **https://example.com/**",
      stabilized: "加粗含URL **https://example.com/**",
      finalText: "加粗含URL **https://example.com/**",
      streamingText: "加粗含URL **https://example.com/**",
    },
    { sample: "未闭合删除 ~~准备删除", stabilized: "未闭合删除 ~~准备删除~~", finalText: "未闭合删除 ~~准备删除", streamingText: "未闭合删除 ~~准备删除" },
    {
      sample: "不误补指针 int **ptr = NULL;",
      stabilized: "不误补指针 int **ptr = NULL;",
      finalText: "不误补指针 int **ptr = NULL;",
      streamingText: "不误补指针 int **ptr = NULL;",
    },
    {
      sample: "不误补幂次 a**2 + (x+1)**n",
      stabilized: "不误补幂次 a**2 + (x+1)**n",
      finalText: "不误补幂次 a**2 + (x+1)**n",
      streamingText: "不误补幂次 a**2 + (x+1)**n",
    },
    { sample: "不误补Glob src/**/*.ts", stabilized: "不误补Glob src/**/*.ts", finalText: "不误补Glob src/**/*.ts", streamingText: "不误补Glob src/**/*.ts" },
    { sample: "不误补近似值 约 ~~100", stabilized: "不误补近似值 约 ~~100", finalText: "不误补近似值 约 ~~100", streamingText: "不误补近似值 约 ~~100" },
    {
      sample: "多未闭合指针 常见 **p、**q",
      stabilized: "多未闭合指针 常见 **p、**q",
      finalText: "多未闭合指针 常见 **p、**q",
      streamingText: "多未闭合指针 常见 **p、**q",
    },
    {
      sample: "代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE",
      stabilized: "代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE",
      finalText: "代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE",
      streamingText: "代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE",
    },
    {
      sample: "行内代码保护 `**unclosed` 之后 **要补",
      stabilized: "行内代码保护 `**unclosed` 之后 **要补**",
      finalText: "行内代码保护 `**unclosed` 之后 **要补",
      streamingText: "行内代码保护 `**unclosed` 之后 **要补",
    },
    {
      sample: "Goal半截\n已完成 <!-- GOAL_COMP",
      stabilized: "Goal半截\n已完成",
      finalText: "Goal半截\n已完成 <!-- GOAL_COMP",
      streamingText: "Goal半截\n已完成",
    },
    { sample: "Goal完整\n已完成 <!-- GOAL_COMPLETE -->\n", stabilized: "Goal完整\n已完成", finalText: "Goal完整\n已完成", streamingText: "Goal完整\n已完成" },
  ];
  for (const { sample, stabilized, finalText, streamingText } of repairSamples) {
    const actualStabilized = stabilizeStreamingMarkdown(sample);
    const actualFinal = stripGoalSentinelForDisplay(sample, { streaming: false });
    const actualStreaming = stripGoalSentinelForDisplay(sample, { streaming: true });
    assert.strictEqual(actualStabilized, stabilized, `stabilizeStreamingMarkdown 固定预期不符：${JSON.stringify(sample)}`);
    assert.strictEqual(actualFinal, finalText, `stripGoalSentinelForDisplay(final) 固定预期不符：${JSON.stringify(sample)}`);
    assert.strictEqual(actualStreaming, streamingText, `stripGoalSentinelForDisplay(streaming) 固定预期不符：${JSON.stringify(sample)}`);
  }
  // 额外核验 Goal 哨兵剥离后渲染 HTML 不残留哨兵，且未闭合代码块内哨兵留在 <pre><code> 中
  const goalHalfHtml = next.instance.markdown(stabilizeStreamingMarkdown("Goal半截\n已完成 <!-- GOAL_COMP"), [], {});
  assert.doesNotMatch(goalHalfHtml, /GOAL_COMP/, "残缺 Goal 哨兵经流式稳定器渲染后不得残留在 HTML 中");
  const goalDoneHtml = next.instance.markdown(stripGoalSentinelForDisplay("Goal完整\n已完成 <!-- GOAL_COMPLETE -->\n", { streaming: false }), [], {});
  assert.doesNotMatch(goalDoneHtml, /GOAL_COMPLETE/, "完整 Goal 哨兵经剥离渲染后不得残留在 HTML 中");
  const fencedSentinelHtml = next.instance.markdown(
    stabilizeStreamingMarkdown("代码块保护\n```js\nconst a = **unclosed [link](http://\n<!-- GOAL_COMPLETE"),
    [],
    {},
  );
  assert.match(
    fencedSentinelHtml,
    /data-code-lang="js"[\s\S]*<pre><code>[\s\S]*&lt;!-- GOAL_COMPLETE<\/code><\/pre>/,
    "未闭合围栏代码块须正确生成 <pre><code> 且保留内部文本",
  );

  // 1d-2. 用户要求（2026-12-26）：行内代码和表格写完前就按写完后的样子显示，不先露出反引号和竖线
  const liveSamples = [
    ["反引号后面还没有内容", "用 `", "用 "],
    ["行内代码写到一半", "用 `npm run", "用 `npm run`"],
    ["双反引号的结尾只写了一个", "写成 ``a`b`", "写成 ``a`b``"],
    ["行内代码里的半截行号", "见 `src/app.ts:", "见 `src/app.ts`"],
    ["加粗里的行内代码", "**看 `foo", "**看 `foo`**"],
    ["单个反引号后面是空格，不当代码", "按 ` 键", "按 ` 键"],
    ["列表里缩进 4 格的行也处理", "- 一级\n    - 用 `foo", "- 一级\n    - 用 `foo`"],
    ["缩进代码块不改", "前文\n\n    const a = `x", "前文\n\n    const a = `x"],
    ["只有一个竖线", "前文\n\n|", "前文\n\n"],
    ["表头写到一半", "| 文件 | 说", "| 文件 | 说\n| --- | --- |"],
    ["表头第一格是空的", "| | 现在", "| | 现在\n| --- | --- |"],
    ["表头里有转义的竖线", "| a \\| b | c", "| a \\| b | c\n| --- | --- |"],
    ["表头写完，分隔行还没到", "| a | b |\n", "| a | b |\n| --- | --- |"],
    ["分隔行写到一半，保留已写好的对齐", "| a | b |\n| :---: | ", "| a | b |\n| :---: | --- |"],
    ["竖线后没有空格，不当表头", "|x| 表示绝对值", "|x| 表示绝对值"],
    ["竖线后没有空格的表头，等到短横线才算表格", "|a|b|\n|--", "|a|b|\n| -- | --- |"],
    ["正文行只写了竖线，先不显示", "| a | b |\n| --- | --- |\n| ", "| a | b |\n| --- | --- |\n"],
    ["表格正文行不改", "| a | b |\n| --- | --- |\n| 1 | 2", "| a | b |\n| --- | --- |\n| 1 | 2"],
    // UI-043：表格单元格开头纯定界符裁剪（位于 completeStreamingTableHead 之前）
    ["表头首格纯粗体定界符暂隐", "| **", ""],
    ["前文后表头首格纯粗体定界符暂隐", "前文\n\n| **", "前文\n\n"],
    ["表头次格纯粗体定界符裁回竖线空格", "| **编号** | **", "| **编号** | \n| --- |"],
    ["表体首格纯粗体定界符整行暂隐", "| a | b |\n| --- | --- |\n| **", "| a | b |\n| --- | --- |\n"],
    ["表体次格纯粗体定界符裁回竖线空格", "| a | b |\n| --- | --- |\n| **L1** | **", "| a | b |\n| --- | --- |\n| **L1** | "],
    ["表体次格纯删除线定界符裁回竖线空格", "| a | b |\n| --- | --- |\n| **L1** | ~~", "| a | b |\n| --- | --- |\n| **L1** | "],
    ["表体单元格文字后空格紧跟未起字删除线暂隐", "| a | b |\n| --- | --- |\n| **L1** | 补充 ~~", "| a | b |\n| --- | --- |\n| **L1** | 补充 "],
    ["表体单元格半个闭合波浪号合并补全", "| a | b |\n| --- | --- |\n| **L1** | 补充 ~~旧路径~", "| a | b |\n| --- | --- |\n| **L1** | 补充 ~~旧路径~~"],
    ["表内紧贴转义竖线后不误当新列裁剪", "| a \\|**", "| a \\|**\n| --- |"],
    ["非表头绝对值表达式不误裁", "|x| *", "|x| *"],
  ];
  for (const [name, sample, expected] of liveSamples) assert.strictEqual(stabilizeStreamingMarkdown(sample), expected, name);

  // 1e. attachments.ts 关键函数不变量
  assert.strictEqual(canonicalImageMime("image/jpg; charset=utf-8"), "image/jpeg");
  const videoHtml = videoPreviewMarkup(remoteVideos[0], "测试视频");
  assert.match(videoHtml, /<button[^>]*class="message-video-preview"/, "videoPreviewMarkup 须输出真实视频预览按钮容器");
  assert.ok(videoHtml.includes(`data-remote-media="${remoteVideos[0].poster}"`), "videoPreviewMarkup 须携带远端视频封面地址");
  assert.ok(
    videoHtml.includes('alt="测试视频"') && videoHtml.includes('<span class="message-video-name">测试视频</span>'),
    "videoPreviewMarkup 须在封面与标题节点安全展示“测试视频”",
  );
  assert.doesNotMatch(videoHtml, /<video\b|<source\b/i, "正文视频预览仅保留静态封面，不得直出 <video>/<source>");
  assert.deepStrictEqual(attachmentsFromRemoteImages(remoteImages), [
    {
      kind: "remote",
      source: "shot.png",
      url: "/api/images/abc12345678901234567890",
      mime: "image/png",
      name: "shot.png",
    },
  ]);
  assert.strictEqual(safeInlineImageSource("javascript:alert(1)"), null);

  // 1f. 确认无公式渲染
  const mathCheck = next.instance.markdown("行内 $x+1$ 与块级\n\n$$\na^2 + b^2 = c^2\n$$");
  assert.doesNotMatch(mathCheck, /md-math-/, "不得新增线上没有的公式渲染节点");
  assert.ok(mathCheck.includes("$x+1$") && mathCheck.includes("a^2 + b^2 = c^2"), "公式原文必须按纯文本保留");
});

// ============================================================================
// 测试 2：逐字符与多策略分片流式逐步去壳 HTML 与一次性解析逐字节一致（第 6.1 节第 2、3 条）
// ============================================================================

test("2. 逐字节自洽：1/3/17/随机(1~19) 字符分片流式每一步去壳 HTML 与一次性解析逐字节一致", () => {
  const oneShot = makeNewRenderer();
  let totalStepsVerified = 0;
  let totalDocumentsVerified = 0;

  const verifyStreamingSequence = (docName, fullText, options, chunks, label, semanticCheck) => {
    const newRenderer = makeNewRenderer().instance;
    const engine = createIncrementalMarkdownEngine({ ...options, renderer: newRenderer });
    let acc = "";
    let previousHtml = "";
    for (let i = 0; i < chunks.length; i++) {
      acc += chunks[i];
      const snap = engine.update(acc, { streaming: true });
      const actualStripped = stripHighlightAndBucketSpans(renderDocumentHtml(snap));
      const step = `[${docName} | ${label} | step ${i + 1}/${chunks.length} | len=${acc.length}]`;

      const plain = options.userMessage || options.fileDocument;
      const effective = plain ? acc : stabilizeStreamingMarkdown(acc);
      // 引用式链接的定义写到标题时（[spec]: 网址 "规），前面已经变成链接的文字保持链接，不像旧版那样退回方括号。
      const linkKept = /(?:^|\n)\[[^\]\n]+\]: \S+ "[^"\n]*$/u.test(acc) && previousHtml.includes(">设计规范</a>");
      if (linkKept) {
        assert.ok(actualStripped.includes(">设计规范</a>"), `已经变成链接的文字退回了方括号 ${step}`);
      } else {
        assert.strictEqual(actualStripped, oneShot.instance.markdown(effective, [], options), `增量引擎与一次性解析逐步不一致 ${step}`);
      }
      previousHtml = actualStripped;
      totalStepsVerified++;
    }

    // 流式收尾（streaming: false）再对照一次性解析与固定语义断言
    const finalSnap = engine.update(fullText, { streaming: false });
    const finalActual = stripHighlightAndBucketSpans(renderDocumentHtml(finalSnap));
    const finalText = options.userMessage || options.fileDocument ? fullText : stripGoalSentinelForDisplay(fullText, { streaming: false });
    assert.strictEqual(finalActual, oneShot.instance.markdown(finalText, [], options), `流式最终态与一次性解析不一致 [${docName} | ${label}]`);
    semanticCheck?.(finalActual);
    totalStepsVerified++;
    totalDocumentsVerified++;
  };

  // A. 对全部核心非超长语料执行 1 字符逐字分片（最严苛的逐字节检验！）
  for (const item of PARITY_CORPUS) {
    const checkSemantics = html => assertParityCorpusSemantics(item.name, html, { goalStripped: !(item.options.userMessage || item.options.fileDocument) });
    if (item.text.length <= 800) {
      verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 1), "1-char", checkSemantics);
    }
    // 3 字符分片（对 420 行代码/220 行表使用 17 字符 + 随机，中短文档全部覆盖 3 字符）
    if (item.text.length <= 2000) {
      verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 3), "3-char", checkSemantics);
    }
    // 17 字符分片（覆盖全部 15 类语料，含 420 行代码与 220 行表格）
    verifyStreamingSequence(item.name, item.text, item.options, chunkStringFixed(item.text, 17), "17-char", checkSemantics);
    // 固定种子伪随机 1~19 字符分片（覆盖全部 15 类语料）
    verifyStreamingSequence(item.name, item.text, item.options, chunkStringRandom(item.text, 20261216, 1, 19), "rand-1..19", checkSemantics);
  }

  // B. 专项 1 字符逐字验证代码块开闭边界、表格开闭边界、引用定义边界
  const boundaryDocs = [
    {
      name: "围栏代码逐字开闭",
      text: "前文\n\n```ts\nconst x = 1;\nconst y = 2;\n```\n\n后文\n",
      options: {},
      check: html => assert.match(html, /data-code-lang="ts"[\s\S]*<pre><code>const x = 1;\nconst y = 2;<\/code><\/pre>[\s\S]*<p>后文<\/p>/),
    },
    {
      name: "围栏代码Tab与闭合紧邻新块",
      text: "  ```js\n\tconst a = 1;\n  ```\n紧邻段落\n",
      options: {},
      check: html => assert.match(html, /data-code-lang="js"[\s\S]*<pre><code>\tconst a = 1;<\/code><\/pre>[\s\S]*<p>紧邻段落<\/p>/),
    },
    {
      name: "GFM表逐字开闭与懒惰行",
      text: "说明\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n懒惰行\n\n新段\n",
      options: {},
      check: html => assert.match(html, /<table>[\s\S]*<th>A<\/th>[\s\S]*<td>4<\/td>[\s\S]*<\/table>[\s\S]*<p>新段<\/p>/),
    },
    {
      name: "链接定义逐字到达",
      text: "看 [这里][k]\n\n[k]: https://example.com\n",
      options: {},
      check: html => assert.match(html, /<a href="https:\/\/example\.com\/"[^>]*>这里<\/a>/),
    },
  ];
  for (const doc of boundaryDocs) {
    verifyStreamingSequence(doc.name, doc.text, doc.options, chunkStringFixed(doc.text, 1), "1-char-edge", doc.check);
  }

  console.log(`[A-TEST-METRIC] parity_docs_runs=${totalDocumentsVerified} parity_steps_verified=${totalStepsVerified}`);
  assert.ok(totalStepsVerified > 5000, `期望验证至少 5000 个流式分片步，实际=${totalStepsVerified}`);
});

// ============================================================================
// 测试 3：增量效率、累计分词字符数对比、引用复用 (===) 与回退边界（第 6.1 节第 4 条）
// ============================================================================

test("3. 增量效率与引用复用：累计分词字符数大幅下降，冻结块 / CodeParts(256/16) / TablePrefix 严格 === 复用", () => {
  const mixedDoc = [
    "# 性能压测文档",
    "",
    "第一段普通说明文字，包含 **加粗** 和 `src/index.ts:10`。",
    "",
    makeCodeDoc(420, "typescript"),
    "",
    makeTableDoc(220),
    "",
    "最终总结段落。",
  ].join("\n");

  const chunks = chunkStringRandom(mixedDoc, 424242, 12, 36);
  const newRenderer = makeNewRenderer().instance;
  const engine = createIncrementalMarkdownEngine({ renderer: newRenderer });

  let naiveTotalLexedChars = 0;
  let acc = "";
  let firstSettledBlockRef = null;
  let settledReuseChecks = 0;
  let firstMajorBucketRef = null;
  let majorBucketReuseChecks = 0;
  let firstMinorBucketRef = null;
  let minorBucketReuseChecks = 0;
  let firstCommittedRowRef = null;
  let tableRowReuseChecks = 0;

  for (const chunk of chunks) {
    acc += chunk;
    naiveTotalLexedChars += acc.length;
    const snap = engine.update(acc, { streaming: true });

    if (snap.settledBlocks.length > 0) {
      if (!firstSettledBlockRef) {
        firstSettledBlockRef = snap.settledBlocks[0];
      } else {
        assert.strictEqual(snap.settledBlocks[0], firstSettledBlockRef, "已冻结首块必须保持 === 引用相等");
        settledReuseChecks++;
      }
    }

    const activeCode = snap.tailBlocks.find(b => b.kind === "code");
    if (activeCode && activeCode.kind === "code") {
      if (activeCode.codeParts.majorBuckets.length > 0) {
        if (!firstMajorBucketRef) firstMajorBucketRef = activeCode.codeParts.majorBuckets[0];
        else {
          assert.strictEqual(activeCode.codeParts.majorBuckets[0], firstMajorBucketRef, "CodeParts 256 行满桶必须保持 === 引用相等");
          majorBucketReuseChecks++;
        }
      }
      if (activeCode.codeParts.minorBuckets.length > 0 && activeCode.codeParts.majorBuckets.length === 0) {
        if (!firstMinorBucketRef) firstMinorBucketRef = activeCode.codeParts.minorBuckets[0];
        else {
          assert.strictEqual(activeCode.codeParts.minorBuckets[0], firstMinorBucketRef, "CodeParts 16 行满桶必须保持 === 引用相等");
          minorBucketReuseChecks++;
        }
      }
    }

    const activeTable = snap.tailBlocks.find(b => b.kind === "table");
    if (activeTable && activeTable.kind === "table" && activeTable.committedRows.length > 0) {
      if (!firstCommittedRowRef) firstCommittedRowRef = activeTable.committedRows[0];
      else {
        assert.strictEqual(activeTable.committedRows[0], firstCommittedRowRef, "TablePrefix 已完成行必须保持 === 引用相等");
        tableRowReuseChecks++;
      }
    }
  }

  const finalSnap = engine.update(mixedDoc, { streaming: false });
  const stats = finalSnap.stats;
  const reductionPct = ((1 - stats.totalLexedChars / naiveTotalLexedChars) * 100).toFixed(2);
  const speedupRatio = (naiveTotalLexedChars / Math.max(1, stats.totalLexedChars)).toFixed(1);

  console.log(
    `[A-TEST-METRIC] mixed_doc_chars=${mixedDoc.length} chunks=${chunks.length} naive_lexed_chars=${naiveTotalLexedChars} incremental_lexed_chars=${stats.totalLexedChars} reduction=${reductionPct}% speedup=${speedupRatio}x codePrefixHits=${stats.codePrefixHits} tablePrefixHits=${stats.tablePrefixHits} prefixReuseHits=${stats.prefixReuseHits}`,
  );

  // 累计分词字符数显著下降（应下降 > 90%）
  assert.ok(
    stats.totalLexedChars < naiveTotalLexedChars * 0.1,
    `累计分词字符数应下降 90% 以上：naive=${naiveTotalLexedChars}, incremental=${stats.totalLexedChars}`,
  );
  assert.ok(stats.codePrefixHits > 50, `应高频命中 CodePrefix 快路径，实际=${stats.codePrefixHits}`);
  assert.ok(stats.tablePrefixHits > 50, `应高频命中 TablePrefix 快路径，实际=${stats.tablePrefixHits}`);
  assert.ok(settledReuseChecks > 50, `应多次验证冻结块 === 复用，实际=${settledReuseChecks}`);
  assert.ok(majorBucketReuseChecks > 50, `应多次验证 256 行大桶 === 复用，实际=${majorBucketReuseChecks}`);
  assert.ok(minorBucketReuseChecks > 20, `应多次验证 16 行小桶 === 复用，实际=${minorBucketReuseChecks}`);
  assert.ok(tableRowReuseChecks > 50, `应多次验证 TablePrefix 行 === 复用，实际=${tableRowReuseChecks}`);

  // 独立验证 CodeParts 256 / 16 / tail 分桶结构与 appendCodeLines 复用
  const lines300 = Array.from({ length: 300 }, (_, i) => `const v${i} = ${i};`);
  const parts300 = bucketCodeLines(lines300);
  assert.equal(parts300.majorBuckets.length, 1);
  assert.equal(parts300.majorBuckets[0].lines.length, CODE_MAJOR_BUCKET_SIZE);
  assert.equal(parts300.minorBuckets.length, Math.floor((300 - 256) / CODE_MINOR_BUCKET_SIZE));
  assert.equal(parts300.tailLines.length, 300 - 256 - 2 * 16);

  const parts301 = appendCodeLines(parts300, [...lines300, "const v300 = 300;"], 300);
  assert.strictEqual(parts301.majorBuckets[0], parts300.majorBuckets[0], "追加第 301 行必须复用 256 行桶");
  assert.strictEqual(parts301.minorBuckets[0], parts300.minorBuckets[0], "追加第 301 行必须复用第 1 个 16 行桶");
  assert.strictEqual(parts301.minorBuckets[1], parts300.minorBuckets[1], "追加第 301 行必须复用第 2 个 16 行桶");

  // 验证 mayDefineLinkReference 窄范围嗅探不误伤代码内冒号
  assert.equal(mayDefineLinkReference("```python\nif seen[key]:\n    pass\n```"), false, "围栏代码内 [key]: 不得触发 mayDefine");
  assert.equal(mayDefineLinkReference("正文内 `[foo]: bar` 不是定义"), false, "行内非行首 [foo]: 不得触发 mayDefine");
  assert.equal(mayDefineLinkReference("  [ref-1]: https://example.com"), true, "顶层行首 [ref-1]: 必须命中 mayDefine");
});

// ============================================================================
// 测试 4：调度器（2ms 预算 + rAF 合批）与异常恢复（第 6.1 节第 6 条）
// ============================================================================

test("4. 调度与异常恢复：FrameBudgetScheduler 2ms 预算与停止/非追加改写/重同步/reset 全量恢复一致", () => {
  // 4a. FrameBudgetScheduler 合批 + 预算让出 + prefers-reduced-motion 直出
  let now = 0;
  const scheduledRafs = [];
  const scheduler = new FrameBudgetScheduler({
    frameBudgetMs: DEFAULT_FRAME_BUDGET_MS,
    now: () => now,
    requestAnimationFrame: cb => {
      scheduledRafs.push(cb);
      return scheduledRafs.length;
    },
    cancelAnimationFrame: () => {},
    prefersReducedMotion: () => false,
  });

  const executed = [];
  scheduler.schedule(() => {
    executed.push("old-stream");
  }, "stream");
  scheduler.schedule(() => {
    now += 2.5; // 超过 2ms 帧预算
    executed.push("latest-stream");
  }, "stream");
  scheduler.schedule(() => {
    executed.push("deferred-next-frame");
  }, "other");

  assert.equal(scheduledRafs.length, 1, "同帧多次 schedule 只排队一次 rAF");
  scheduledRafs.shift()();
  assert.deepStrictEqual(executed, ["latest-stream"], "同 key 必须合批为最新回调，超 2ms 预算任务延至下一帧");
  assert.equal(scheduledRafs.length, 1, "剩余任务自动排队下一帧 rAF");
  scheduledRafs.shift()();
  assert.deepStrictEqual(executed, ["latest-stream", "deferred-next-frame"], "下一帧必须执行顺延任务");

  // prefers-reduced-motion 直出
  let directRan = false;
  const reducedScheduler = new FrameBudgetScheduler({
    prefersReducedMotion: () => true,
  });
  reducedScheduler.schedule(() => {
    directRan = true;
  }, "k");
  assert.equal(directRan, true, "prefers-reduced-motion 开启时应同步直出");

  // 4b. 异常流式序列：中途停止 -> 断线重同步改写前文 -> 后置 linkDef -> reset
  const oneShot = makeNewRenderer();
  const engine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });

  const sequence = [
    {
      text: "第一段\n\n第二段 **未闭",
      streaming: true,
      expectedHtml: "<p>第一段</p>\n<p>第二段 <strong>未闭</strong></p>\n",
    },
    {
      text: "第一段\n\n第二段 **未闭",
      streaming: false,
      expectedHtml: "<p>第一段</p>\n<p>第二段 **未闭</p>\n",
    }, // 中途停止
    {
      text: "第一段（已改写）\n\n新第二段 [ref][a]\n\n",
      streaming: true,
      expectedHtml: "<p>第一段（已改写）</p>\n<p>新第二段 [ref][a]</p>\n",
    }, // 非追加改写
    {
      text: "第一段（已改写）\n\n新第二段 [ref][a]\n\n[a]: https://example.com\n",
      streaming: false,
      expectedHtml: '<p>第一段（已改写）</p>\n<p>新第二段 <a href="https://example.com/" target="_blank" rel="noopener noreferrer">ref</a></p>\n',
    }, // 文末出现引用定义
  ];

  for (const step of sequence) {
    const snap = engine.update(step.text, { streaming: step.streaming });
    const actual = stripHighlightAndBucketSpans(renderDocumentHtml(snap));
    assert.strictEqual(actual, step.expectedHtml, `异常恢复步固定预期 HTML 不符：${JSON.stringify(step)}`);
    const expectedText = step.streaming ? stabilizeStreamingMarkdown(step.text) : stripGoalSentinelForDisplay(step.text, { streaming: false });
    assert.strictEqual(actual, oneShot.instance.markdown(expectedText, [], {}), `异常恢复步与一次性解析不一致：${JSON.stringify(step)}`);
  }

  engine.reset();
  assert.equal(engine.getSnapshot().blocks.length, 0);
  const afterReset = engine.update("重置后新内容", { streaming: false });
  const afterResetHtml = renderDocumentHtml(afterReset);
  assert.strictEqual(afterResetHtml, "<p>重置后新内容</p>\n", "reset 后重渲染应精确输出新内容且不残留旧块");
  assert.strictEqual(afterResetHtml, oneShot.instance.markdown("重置后新内容", [], {}));
});

// ============================================================================
// 测试 5：大 Markdown 文件预览分段解析（OPT-029 fileDocument:true）与 Reader 上限守卫（第 6.1 节第 7 条）
// ============================================================================

test("5. 文件预览（OPT-029）：大 Markdown 文件分段解析与一次性 fileDocument:true 解析逐字节一致，4 MiB / 256 KiB 规则完好", () => {
  const sections = [];
  for (let i = 0; i < 60; i++) {
    sections.push(
      `## 章节 ${i + 1}\n\n这是第 ${i + 1} 节的正文说明，引用文件 \`src/mod_${i}.ts\` 与 **重点内容**。\n\n` +
        "```ts\n" +
        `export function section${i}(n: number) {\n  return n + ${i};\n}\n` +
        "```\n\n" +
        `| 字段 | 值 |\n| --- | --- |\n| idx | ${i} |\n| tag | sec-${i} |\n`,
    );
  }
  const bigMarkdown = sections.join("\n");
  assert.ok(bigMarkdown.length > 10_000, `大文档样本长度=${bigMarkdown.length}`);

  const oneShot = makeNewRenderer();
  const expectedOneShot = oneShot.instance.markdown(bigMarkdown, [], { fileDocument: true });

  const engine = createIncrementalMarkdownEngine({
    fileDocument: true,
    renderer: makeNewRenderer().instance,
  });

  // 首片切分（每片 2 KiB，确保多步推进且不被静默抬高回 4 KiB）
  let progress = engine.beginLongParse(bigMarkdown, 2048);
  assert.equal(progress.done, false, "大文件首帧分段后应未完成，先展示首屏块");
  assert.ok(progress.cursor < 4096, `2 KiB 分片首片游标应 < 4096，实际=${progress.cursor}`);
  assert.ok(progress.snapshot.blocks.length > 0, "首屏应立即产出可渲染块");

  let stepCount = 1;
  let fakeTime = 0;
  while (!progress.done) {
    progress = engine.stepLongParse(2, () => {
      const cur = fakeTime;
      fakeTime += 2.5;
      return cur;
    });
    stepCount++;
    assert.ok(stepCount < 200, "分段解析不得陷入死循环");
  }
  assert.ok(stepCount >= 3, `大文件应分多步完成，实际步数=${stepCount}`);
  const longParseHtml = stripHighlightAndBucketSpans(renderDocumentHtml(progress.snapshot));
  assert.strictEqual(longParseHtml, expectedOneShot, "大 Markdown 文件分段解析最终 HTML 必须与一次性 fileDocument:true 解析逐字节一致");
  assert.equal((longParseHtml.match(/<h2>章节 \d+<\/h2>/g) || []).length, 60, "大文件必须完整渲染全部 60 个章节标题");
  assert.equal((longParseHtml.match(/<table>/g) || []).length, 60, "大文件必须完整渲染全部 60 张表格");
  assert.equal((longParseHtml.match(/data-code-lang="ts"/g) || []).length, 60, "大文件必须完整渲染全部 60 个代码块");

  // 校验 MarkdownView 按视口挂载（OPT-029）与 Reader 4 MiB / 256 KiB textWindow 规则完好
  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.match(mdViewSrc, /ViewportMountedBlock/, "MarkdownView 必须支持 fileDocument 按视口挂载块");
  assert.match(mdViewSrc, /beginLongParse/, "MarkdownView 必须对大 Markdown 文件启用分段解析");

  const readerModelsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/readerModels.ts"), "utf8");
  assert.match(readerModelsSrc, /computeTextWindowNavigation[\s\S]*fileData\.windowStart[\s\S]*fileData\.windowEnd/, "前端必须按后端 textWindow 窗口坐标导航");
  assert.match(mdViewSrc, /WorkerDocument/, "大文件应按视口读取 Worker 分词结果，保留无 Worker 分段路径");
  const backendWorkspaceSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace.rs"), "utf8");
  assert.match(backendWorkspaceSrc, /MAX_TEXT_BYTES:\s*usize\s*=\s*4\s*\*\s*1024\s*\*\s*1024/, "后端大 Markdown 文件预览必须保留 4 MiB 上限");
  const backendPreviewModSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace/preview/mod.rs"), "utf8");
  assert.match(backendPreviewModSrc, /const\s+CHUNK:\s*usize\s*=\s*256\s*\*\s*1024/, "后端 textWindow 滑动窗口必须保留 256 KiB 段大小");
  const backendPreviewTextSrc = readFileSync(path.join(REPO_ROOT, "crates/elves-harness/src/workspace/preview/text.rs"), "utf8");
  assert.match(backendPreviewTextSrc, /"kind":"textWindow"/, "后端 textWindow 滑动窗口返回格式必须保持不变");
});

// ============================================================================
// 测试 6：共享 Shiki 高亮零首屏下载、零 WASM、3 主题 >=4.5:1 对比度、跨行状态每步一致与线性行数（第 6.1 节第 8 条）
// ============================================================================

test("6. 共享 Shiki 高亮：首屏零加载、零 WASM、3 主题对比度 >=4.5:1、跨行状态每步一致且处理行数线性", async () => {
  // 6a. 无代码块会话：重置后不初始化 Shiki，不加载任何语法或主题
  resetSharedShikiHighlighterForTests();
  const plainEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
  plainEngine.update("这是一段完全不含代码块的普通中文回复，带 **加粗** 与列表：\n\n- A\n- B", { streaming: false });
  assert.equal(getSharedShikiHighlighterIfReady(), null, "无代码块会话绝不得初始化 Shiki 实例");
  assert.deepStrictEqual(getLoadedShikiLanguages(), [], "无代码块会话绝不得下载任何 Shiki 语法");

  // 6b. 未写语言、plain、mermaid 与不支持语言返回 null，不触发加载
  for (const rawLang of ["", "plain", "plaintext", "text", "mermaid", "MERMAID", "not_a_real_lang_123"]) {
    assert.equal(normalizeShikiLanguage(rawLang), null, `语言 ${JSON.stringify(rawLang)} 不应走 Shiki 着色`);
    assert.equal(await ensureShikiLanguageLoaded(rawLang), null);
  }
  assert.equal(getSharedShikiHighlighterIfReady(), null, "仅查询不支持语言或 mermaid 时绝不得加载 Shiki");

  // 6c. WCAG 2.1 三主题对比度全量校验（浅色 / 深色 / 自定义背景图全部 >= 4.5:1）
  const contrastReport = [];
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.light) {
    for (const [surfaceName, bgHex] of Object.entries(ELVES_CODE_SURFACE_BACKGROUNDS.light)) {
      const ratio = computeWcagContrastRatio(hex, bgHex);
      contrastReport.push({ mode: "light", hex, surfaceName, bgHex, ratio });
      assert.ok(ratio >= 4.5, `浅色高亮颜色 ${hex} 在 ${surfaceName}(${bgHex}) 对比度不足 4.5:1：实际 ${ratio.toFixed(2)}:1`);
    }
  }
  for (const hex of ELVES_HIGHLIGHT_PALETTE_HEX.dark) {
    for (const [surfaceName, bgHex] of Object.entries(ELVES_CODE_SURFACE_BACKGROUNDS.dark)) {
      const ratio = computeWcagContrastRatio(hex, bgHex);
      contrastReport.push({ mode: "dark", hex, surfaceName, bgHex, ratio });
      assert.ok(ratio >= 4.5, `深色高亮颜色 ${hex} 在 ${surfaceName}(${bgHex}) 对比度不足 4.5:1：实际 ${ratio.toFixed(2)}:1`);
    }
  }
  const minLightRatio = Math.min(...contrastReport.filter(r => r.mode === "light").map(r => r.ratio));
  const minDarkRatio = Math.min(...contrastReport.filter(r => r.mode === "dark").map(r => r.ratio));

  // 6d. 四种跨行词法结构每步增量高亮 === 一次性 codeToTokens，且累计处理行数 === 总行数
  const multilineCases = [
    {
      name: "Python三引号多行字符串",
      lang: "python",
      lines: [
        "def greet(name):",
        '    doc = """',
        "    def fake_inside_string():",
        "        return 123 # not comment",
        '    """',
        "    return f'hello {name}' # real comment",
      ],
    },
    {
      name: "TypeScript块注释跨行",
      lang: "typescript",
      lines: ["export interface Config {", "  /*", "   * const notKeyword = 'inside comment';", "   * return 42;", "   */", "  readonly port: number;", "}"],
    },
    {
      name: "TypeScript跨行模板字符串与插值",
      lang: "typescript",
      lines: [
        "const user = 'Elves';",
        "const message = `Hello ${user.toUpperCase()},",
        "  line 2 with ${1 + 2} expression",
        "  still inside template string`;",
        "export const done = true;",
      ],
    },
    {
      name: "HTML内嵌script与style跨行状态切换",
      lang: "html",
      lines: [
        '<div class="card">',
        "  <style>",
        "    .card { color: red; }",
        "  </style>",
        "  <script>",
        "    /* cross-line js comment",
        "       still js comment */",
        "    const answer = 42;",
        "  </script>",
        "</div>",
      ],
    },
  ];

  for (const tc of multilineCases) {
    const loaded = await ensureShikiLanguageLoaded(tc.lang);
    assert.ok(loaded, `Shiki 应能按需加载 ${tc.lang}`);

    let hlState = null;
    for (let step = 1; step <= tc.lines.length; step++) {
      const prefixLines = tc.lines.slice(0, step);
      hlState = advanceIncrementalShikiHighlight(prefixLines, tc.lang, hlState, { budgetMs: Number.POSITIVE_INFINITY });
      assert.ok(hlState, `第 ${step} 步高亮结果不得为空`);
      assert.equal(hlState.complete, true);
      assert.equal(hlState.lines.length, step);

      const oneShot = tokenizeCodeOneShot(prefixLines.join("\n"), tc.lang);
      assert.ok(oneShot);
      assert.equal(oneShot.length, step);

      for (let lineIdx = 0; lineIdx < step; lineIdx++) {
        assert.deepStrictEqual(
          hlState.lines[lineIdx].tokens,
          oneShot[lineIdx].tokens,
          `${tc.name} 第 ${step} 步第 ${lineIdx + 1} 行增量高亮与一次性 codeToTokens 不一致`,
        );
      }
    }
    assert.equal(hlState.totalProcessedLines, tc.lines.length, `${tc.name} 累计处理行数应精确等于总行数`);
  }

  // 6e. 420 行长 TS 代码流式逐行推进 + 2ms 帧预算让出再续跑，验证累计处理行数 === 420（绝非二次方 88,410）
  const longLines = Array.from({ length: 420 }, (_, i) =>
    i % 20 === 0 ? `/* block comment start ${i}` : i % 20 === 2 ? `   block comment end ${i} */` : `export const item_${i}: number = compute(${i}, "s_${i}");`,
  );
  let longState = null;
  for (let n = 1; n <= longLines.length; n++) {
    longState = advanceIncrementalShikiHighlight(longLines.slice(0, n), "typescript", longState, {
      budgetMs: Number.POSITIVE_INFINITY,
    });
  }
  assert.ok(longState && longState.complete);
  const longOneShot = tokenizeCodeOneShot(longLines.join("\n"), "typescript");
  assert.ok(longOneShot);
  for (let i = 0; i < longLines.length; i++) {
    assert.deepStrictEqual(longState.lines[i].tokens, longOneShot[i].tokens, `420 行长代码第 ${i + 1} 行不一致`);
  }
  const naiveShikiLines = (longLines.length * (longLines.length + 1)) / 2;
  assert.equal(longState.totalProcessedLines, longLines.length, `Shiki 累计处理行数必须为 ${longLines.length}（线性）`);

  // 验证 2ms 预算分片让出 + 续跑（人工时钟模拟每行 0.6ms -> 每帧处理约 4 行后让出）
  let fakeClock = 0;
  let budgetedState = null;
  let yieldFrames = 0;
  while (!budgetedState?.complete) {
    budgetedState = advanceIncrementalShikiHighlight(longLines.slice(0, 30), "typescript", budgetedState, {
      budgetMs: 2,
      now: () => {
        const cur = fakeClock;
        fakeClock += 0.6;
        return cur;
      },
    });
    yieldFrames++;
    assert.ok(yieldFrames < 50, "预算分片推进不得死循环");
  }
  assert.ok(yieldFrames > 2, `30 行按 2ms 预算应跨多帧让出补色，实际帧数=${yieldFrames}`);
  assert.equal(budgetedState.totalProcessedLines, 30, "跨帧让出续跑也不得重复处理已着色行");
  for (let i = 0; i < 30; i++) {
    assert.deepStrictEqual(budgetedState.lines[i].tokens, longOneShot[i].tokens);
  }

  console.log(
    `[A-TEST-METRIC] shiki_420_lines_incremental=${longState.totalProcessedLines} shiki_420_lines_naive=${naiveShikiLines} min_light_contrast=${minLightRatio.toFixed(2)}:1 min_dark_contrast=${minDarkRatio.toFixed(2)}:1 loaded_langs=${getLoadedShikiLanguages().join(",")}`,
  );
});

// ============================================================================
// 测试 7：CSP、安全边界、清理状态与源码守卫（第 6.1 节第 1、8 条）
// ============================================================================

test("7. 源码与清理守卫：零 WASM、零行内 style=、已删自写模块、无静态 mermaid 导入、复用唯一真源", () => {
  // 7a. 已删除全部自写解析/高亮/公式与误标守卫文件
  const deletedFiles = [
    path.join(MARKDOWN_ENGINE_DIR, "inlineParser.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "codeHighlighter.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "mathFormat.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "pathRules.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "streamingRepair.ts"),
    path.join(PANEL_ENGINE_DIR, "mermaidLazyGuard.ts"),
  ];
  for (const filePath of deletedFiles) {
    assert.equal(existsSync(filePath), false, `必须删除废弃自写文件：${filePath}`);
  }

  // 7b. engines/markdown 与 engines/highlight 全目录零 style= 属性（满足 CSP style-src 'self'）
  const checkedFiles = [
    path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"),
    path.join(MARKDOWN_ENGINE_DIR, "markdownRenderer.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "markdown.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "attachments.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "codeFence.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "tablePrefix.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "tableColumnLock.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "htmlBlockCopyDelegation.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "incrementalEngine.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "mediaActions.ts"),
    path.join(MARKDOWN_ENGINE_DIR, "streamFadePatch.ts"),
    path.join(HIGHLIGHT_ENGINE_DIR, "sharedHighlighter.ts"),
    path.join(HIGHLIGHT_ENGINE_DIR, "themePalette.ts"),
  ];
  for (const filePath of checkedFiles) {
    const content = readFileSync(filePath, "utf8");
    assert.doesNotMatch(content, /style=/, `CSP 约束：${path.basename(filePath)} 严禁出现 style= 属性`);
  }

  // 7c. sharedHighlighter.ts 使用 JS 正则引擎、绝不引入 WASM 或根 shiki 包
  const shikiSrc = readFileSync(path.join(HIGHLIGHT_ENGINE_DIR, "sharedHighlighter.ts"), "utf8");
  assert.match(shikiSrc, /createJavaScriptRegexEngine/, "共享高亮必须使用 createJavaScriptRegexEngine");
  assert.doesNotMatch(shikiSrc, /oniguruma|wasm|from\s+["']shiki["']/, "共享高亮严禁加载 WASM 或静态导入根 shiki 包");

  // 7d. MarkdownView.tsx 源码守卫：仅 DOMPurify 输出用 dangerouslySetInnerHTML；代码块用纯 DOM createElement + textContent；无静态 mermaid；单一惰性初始化
  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.match(mdViewSrc, /computeMarkdownEngineConfigSignature/, "MarkdownView 必须基于语义配置签名防误重建");
  assert.match(mdViewSrc, /MARKDOWN_SESSIONS_BY_TOKEN[\s\S]*?engineSignature/, "MarkdownView 必须复用首挂载引擎消除双实例化");
  assert.match(mdViewSrc, /document\.createElement\("span"\)/, "代码块高亮必须使用纯 DOM API 创建 span");
  assert.match(mdViewSrc, /span\.textContent\s*=/, "代码块高亮必须仅用 textContent 写入文本");
  assert.doesNotMatch(mdViewSrc, /^\s*import\s+.*mermaid/im, "MarkdownView 严禁静态导入 mermaid");
  assert.doesNotMatch(mdViewSrc, /text-\[var\(/, "MarkdownView 不得出现未加 length: 前缀的 text-[var(");

  // 7e. MessageItemViews.tsx 已消除重复 formatByteSize，复用 assets/harness/format.js 真源
  const msgViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  assert.doesNotMatch(msgViewsSrc, /function\s+formatByteSize\b/, "MessageItemViews.tsx 不得再保留重复的 formatByteSize 副本");
  assert.match(msgViewsSrc, /assets\/harness\/format\.js/, "MessageItemViews.tsx 必须直接导入 assets/harness/format.js 真源");

  // 7f. 入口需求注释（第 3.1 节第 3 条）存在
  const mdIndexSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "index.ts"), "utf8");
  assert.match(mdIndexSrc, /高亮只用 shiki.*Diff 只用 @pierre\/diffs.*不加公式/, "engines/markdown/index.ts 必须保留用户需求注释");
});

// ============================================================================
// LPK-media-01（6072e9be6 功能逻辑对齐恢复测试：LP-0118 / LP-0117 / LP-0362 / LP-0387 / LP-0389 / LP-0342 / LP-0345）
// ============================================================================

const mediaActionsMod = await import(`${markdownDirUrl}/mediaActions.ts`);
const sharedVideoCtrlMod = await import(pathToFileURL(path.join(WORKSPACE_SRC_DIR, "workspace/media/useSharedVideoController.ts")).href);
const clipboardLibMod = await import(pathToFileURL(path.join(REPO_ROOT, "packages/elves-ui/src/lib/clipboard.ts")).href);

function createMediaTestNode(tagName, initialClassName = "", textContent = "") {
  const attrs = new Map();
  const classes = new Set(initialClassName ? initialClassName.split(/\s+/).filter(Boolean) : []);
  const children = [];
  const listeners = new Map();
  const node = {
    tagName: tagName.toUpperCase(),
    textContent,
    hidden: false,
    isConnected: true,
    parentElement: null,
    parentNode: null,
    children,
    dataset: {},
    style: {},
    clientHeight: 400,
    scrollHeight: 400,
    scrollTop: 0,
    focusCalls: 0,
    focusOpts: null,
    open: false,
    get className() {
      return [...classes].join(" ");
    },
    set className(val) {
      classes.clear();
      String(val || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach(n => classes.add(n));
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, force) => {
        const shouldHave = force === undefined ? !classes.has(name) : Boolean(force);
        if (shouldHave) classes.add(name);
        else classes.delete(name);
        return shouldHave;
      },
      contains: name => classes.has(name),
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name === "open") this.open = true;
      if (name === "id") this.id = String(value);
      if (name === "class") {
        this.className = String(value);
      }
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === "open") this.open = false;
    },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        item.parentElement = this;
        item.parentNode = this;
        children.push(item);
      }
    },
    insertBefore(item, ref) {
      item.parentElement = this;
      item.parentNode = this;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, item);
      else children.push(item);
      return item;
    },
    replaceWith(next) {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) {
        next.parentElement = parent;
        next.parentNode = parent;
        parent.children.splice(idx, 1, next);
      }
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
    },
    remove() {
      const parent = this.parentElement;
      if (parent) {
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
    },
    after(sibling) {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      sibling.parentElement = parent;
      sibling.parentNode = parent;
      if (idx >= 0) parent.children.splice(idx + 1, 0, sibling);
      else parent.children.push(sibling);
    },
    get firstElementChild() {
      return children[0] || null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel) {
      const matchSimple = (el, part) => {
        if (part.startsWith("#")) return el.id === part.slice(1);
        if (part.startsWith(".")) return el.classList.contains(part.slice(1));
        const attrMatch = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const [, k, v] = attrMatch;
          return v === undefined ? el.hasAttribute(k) : el.getAttribute(k) === v;
        }
        return el.tagName === part.toUpperCase();
      };
      return sel
        .split(",")
        .map(s => s.trim())
        .some(part => {
          const tokens = part.split(/\s+/).filter(Boolean);
          if (tokens.length === 1) return matchSimple(this, tokens[0]);
          if (!matchSimple(this, tokens[tokens.length - 1])) return false;
          let cur = this.parentElement;
          let idx = tokens.length - 2;
          while (cur && idx >= 0) {
            if (matchSimple(cur, tokens[idx])) idx -= 1;
            cur = cur.parentElement;
          }
          return idx < 0;
        });
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const result = [];
      const walk = el => {
        for (const child of el.children) {
          if (child.matches(sel)) result.push(child);
          walk(child);
        }
      };
      walk(this);
      return result;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const type = event?.type || "";
      if (type === "error") this.onerror?.(event);
      if (type === "load") this.onload?.(event);
      for (const fn of listeners.get(type) || []) fn(event);
      return true;
    },
    focus(opts) {
      this.focusCalls += 1;
      this.focusOpts = opts || null;
    },
    decode: async () => {},
  };
  let currentSrcVal = "";
  Object.defineProperty(node, "src", {
    get() {
      return attrs.get("src") || "";
    },
    set(val) {
      const str = String(val);
      attrs.set("src", str);
      currentSrcVal = str.startsWith("http") || str.startsWith("data:") ? str : `http://127.0.0.1:45223${str.startsWith("/") ? str : `/${str}`}`;
    },
  });
  Object.defineProperty(node, "currentSrc", {
    get() {
      return currentSrcVal;
    },
    set(val) {
      currentSrcVal = String(val || "");
    },
  });
  return node;
}

test("LP-0118: 正文悬停：视频卡片保留「预览视频：」无障碍说明并避免重复原生 title（搬自 16-ws-binary-media-collapsed.case.mjs:2041）", () => {
  const videoId = "a".repeat(64);
  const videoHtml = videoPreviewMarkup({ url: `/api/videos/${videoId}`, poster: `/api/videos/${videoId}/poster`, name: "demo.mp4" });
  assert.doesNotMatch(videoHtml, /\stitle="/, "视频卡片按钮不得设置重复原生 title");
  assert.doesNotMatch(videoHtml, /\saria-label="/, "视频卡片内联 HTML 不依赖会被 DOMPurify 剥离的 aria-label");

  assert.equal(typeof mediaActionsMod.formatVideoPreviewAriaLabel, "function", "mediaActions 须导出 formatVideoPreviewAriaLabel");
  assert.equal(mediaActionsMod.formatVideoPreviewAriaLabel("demo.mp4"), "预览视频：demo.mp4");
  assert.equal(mediaActionsMod.formatVideoPreviewAriaLabel(""), "预览视频：视频");

  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  const mediaLightboxSrc = readFileSync(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/MediaLightbox.tsx"), "utf8");
  assert.doesNotMatch(mdViewSrc, /播放视频：\$\{/, "MarkdownView 视频卡片 aria-label 不得改为「播放视频：」");
  assert.doesNotMatch(mediaLightboxSrc, /播放视频：\$\{/, "MediaLightbox 视频卡片 aria-label 不得改为「播放视频：」");
  assert.match(mdViewSrc, /formatVideoPreviewAriaLabel/, "MarkdownView 视频卡片须使用 formatVideoPreviewAriaLabel（预览视频：）");
  assert.match(mediaLightboxSrc, /formatVideoPreviewAriaLabel/, "MediaLightbox 视频卡片须使用 formatVideoPreviewAriaLabel（预览视频：）");
});

test("LP-0117 / LP-0362: 图片复制剪贴板：内联 data: PNG/SVG 绕过 fetch，同源远程图片走 remoteMediaCandidates 多通道回退与降级重试（搬自 13-context-menu-live-store.case.mjs:1988）", async () => {
  assert.equal(typeof mediaActionsMod.resolveClipboardImageCandidates, "function", "mediaActions 须导出 resolveClipboardImageCandidates");

  // 多通道候选解析：/api/images/ 与 /api/input-files/ 走 remoteMediaCandidates，其余原样单地址
  const fakeRoutes = p => [p, `https://secondary.example${p}?channel_token=${"a".repeat(64)}`];
  assert.deepEqual(mediaActionsMod.resolveClipboardImageCandidates("/api/images/aaaaaaaaaaaaaaaaaaaaaaaa", fakeRoutes), [
    "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa",
    `https://secondary.example/api/images/aaaaaaaaaaaaaaaaaaaaaaaa?channel_token=${"a".repeat(64)}`,
  ]);
  assert.deepEqual(mediaActionsMod.resolveClipboardImageCandidates("/api/input-files/11111111-2222-3333-4444-555555555555/0/image", fakeRoutes), [
    "/api/input-files/11111111-2222-3333-4444-555555555555/0/image",
    `https://secondary.example/api/input-files/11111111-2222-3333-4444-555555555555/0/image?channel_token=${"a".repeat(64)}`,
  ]);
  assert.deepEqual(mediaActionsMod.resolveClipboardImageCandidates("/api/workspace/media/abc", fakeRoutes), ["/api/workspace/media/abc"]);

  // 搬自 13-context-menu-live-store.case.mjs:1988 全量 16 项断言 + 多通道自动切源
  const notices = [];
  const fetches = [];
  const writes = [];
  const loadedImgSrcs = [];
  let createBitmapCalls = 0;
  let failPromiseItem = false;
  let failFirstCandidate = false;
  class FakeClipboardItem {
    constructor(data) {
      this.data = data;
    }
  }
  class FakeImage {
    set src(value) {
      loadedImgSrcs.push(value);
      this.naturalWidth = 24;
      this.naturalHeight = 24;
      queueMicrotask(() => this.onload?.());
    }
  }
  const fakeCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb, type) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type })),
  });

  const origImage = globalThis.Image;
  const origClipboardItem = globalThis.ClipboardItem;
  const origDoc = globalThis.document;
  const origNav = globalThis.navigator;
  const origFetch = globalThis.fetch;
  const origCreateBitmap = globalThis.createImageBitmap;
  try {
    globalThis.Image = FakeImage;
    globalThis.ClipboardItem = FakeClipboardItem;
    globalThis.document = { createElement: tag => (tag === "canvas" ? fakeCanvas() : {}) };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          write: async items => {
            const raw = items[0].data["image/png"];
            if (failPromiseItem && typeof raw?.then === "function") throw new TypeError("Promise unsupported");
            const resolved = await raw;
            writes.push({ wasPromise: typeof raw?.then === "function", type: resolved.type, size: resolved.size });
          },
        },
      },
    });
    globalThis.fetch = async url => {
      fetches.push(url);
      if (url.startsWith("data:")) throw new TypeError("Refused by CSP connect-src");
      if (failFirstCandidate && fetches.length === 1) return { ok: false, status: 503 };
      return {
        ok: true,
        status: 200,
        blob: async () => new Blob([new Uint8Array([255, 216, 255])], { type: "image/jpeg" }),
      };
    };
    globalThis.createImageBitmap = async () => {
      createBitmapCalls += 1;
      return { width: 32, height: 32, close() {} };
    };

    const opts = {
      notify: (msg, err) => notices.push({ msg, err: !!err }),
      resolveImageCandidates: src => mediaActionsMod.resolveClipboardImageCandidates(src, fakeRoutes),
    };

    // 1) 内联 data:image/png：直接内存解码，零 fetch，同步传 Promise
    const pngData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    assert.equal(await clipboardLibMod.copyImage({ originalImageSource: pngData }, opts), true);
    assert.equal(fetches.length, 0, "data: PNG 不得走 fetch 避免被 CSP connect-src 拦截");
    assert.equal(writes[0].wasPromise, true);
    assert.equal(writes[0].type, "image/png");
    assert.equal(notices.at(-1).msg, "图片已复制");

    // 2) 内联 data:image/svg+xml（非 base64 URL 编码）：零 fetch，跳过 createImageBitmap，走 data: Image + canvas 转 PNG
    const svgEncoded = "data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20width%3D'16'%20height%3D'16'%2F%3E";
    assert.equal(await clipboardLibMod.copyImage({ originalImageSource: svgEncoded }, opts), true);
    assert.equal(fetches.length, 0, "data: SVG 不得走 fetch");
    assert.equal(createBitmapCalls, 0, "SVG 不得调用会抛解码错的 createImageBitmap");
    assert.equal(loadedImgSrcs[0], svgEncoded, "SVG 须直接以 data: URL 载入 Image 以满足 img-src CSP");
    assert.equal(writes[1].type, "image/png");

    // 3) 同源 /api/images/... JPEG + 主通道 503 自动回退次通道 + 老环境不支持 ClipboardItem Promise 降级为 Blob 写入
    failPromiseItem = true;
    failFirstCandidate = true;
    const imgUrl = "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa";
    assert.equal(await clipboardLibMod.copyImage({ originalImageSource: imgUrl }, opts), true);
    assert.deepEqual(fetches, [imgUrl, `https://secondary.example${imgUrl}?channel_token=${"a".repeat(64)}`]);
    assert.equal(createBitmapCalls, 1);
    assert.equal(writes[2].wasPromise, false, "不支持 Promise 形式的 ClipboardItem 时应回退为 Blob 写入");
    assert.equal(writes[2].type, "image/png");
    assert.equal(notices.at(-1).msg, "图片已复制");
  } finally {
    globalThis.Image = origImage;
    globalThis.ClipboardItem = origClipboardItem;
    globalThis.document = origDoc;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
    globalThis.fetch = origFetch;
    globalThis.createImageBitmap = origCreateBitmap;
  }

  // 确认业务 copyImage 调用全部传入 resolveImageCandidates，且 MarkdownView 统一经 useImageContextMenu 复用（LP-0814）
  for (const relPath of [
    "apps/elves-workspace/src/engines/markdown/mediaActions.ts",
    "apps/elves-workspace/src/workspace/media/useImageContextMenu.tsx",
    "apps/elves-workspace/src/workspace/conversation/ComposerAttachmentsBar.tsx",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(src, /resolveImageCandidates:\s*resolveClipboardImageCandidates/, `${relPath} 的 copyImage 调用必须传入 resolveClipboardImageCandidates`);
  }
  const mdViewCopySrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"), "utf8");
  assert.match(mdViewCopySrc, /useImageContextMenu\(/, "MarkdownView 正文图片与 Mermaid 须统一复用 useImageContextMenu");
});

test("LP-0387: 视频封面 loadVideoPoster 多线路回退与竞态校验 + VideoLightbox 多线路 candidates 解析", () => {
  assert.equal(typeof mediaActionsMod.loadVideoPoster, "function", "mediaActions 须导出 loadVideoPoster");
  assert.equal(typeof sharedVideoCtrlMod.resolveSafeRoutes, "function", "useSharedVideoController 须导出 resolveSafeRoutes");

  const origLocation = globalThis.location;
  globalThis.location = { origin: "http://127.0.0.1:45223", href: "http://127.0.0.1:45223/" };
  try {
    const videoId = "b".repeat(64);
    const posterPath = `/api/videos/${videoId}/poster`;
    const secondaryPoster = `https://secondary.example${posterPath}?channel_token=${"c".repeat(64)}`;
    const img = createMediaTestNode("img", "message-video-poster");
    const loadedCalls = [];
    let failedCalls = 0;

    mediaActionsMod.loadVideoPoster(
      img,
      posterPath,
      src => loadedCalls.push(src),
      () => {
        failedCalls += 1;
      },
      () => [posterPath, secondaryPoster],
    );
    assert.equal(img.crossOrigin, "anonymous");
    assert.equal(img.getAttribute("src"), posterPath, "首跳应尝试主通道封面");

    // 迟到的旧请求 currentSrc 不匹配时，onerror 与 onload 均不得误触发
    img.currentSrc = "http://127.0.0.1:45223/stale-poster";
    img.onerror();
    assert.equal(img.getAttribute("src"), posterPath, "旧请求竞态 onerror 不得误切源");
    img.onload();
    assert.equal(loadedCalls.length, 0, "旧请求竞态 onload 不得误判成功");

    // 主通道真实失败 -> 自动切第二条线路
    img.currentSrc = `http://127.0.0.1:45223${posterPath}`;
    img.onerror();
    assert.equal(img.getAttribute("src"), secondaryPoster, "主通道失败后须自动回退次通道封面");

    // 次通道成功 -> 显示图片并回调 loaded
    img.hidden = true;
    img.currentSrc = secondaryPoster;
    img.onload();
    assert.equal(img.hidden, false);
    assert.deepEqual(loadedCalls, [secondaryPoster]);
    assert.equal(failedCalls, 0);

    // 全部线路失败 -> 隐藏封面并回调 failed
    const img2 = createMediaTestNode("img", "message-video-poster");
    let failed2 = 0;
    mediaActionsMod.loadVideoPoster(
      img2,
      posterPath,
      () => {},
      () => {
        failed2 += 1;
      },
      () => [posterPath, secondaryPoster],
    );
    img2.onerror();
    assert.equal(img2.getAttribute("src"), secondaryPoster);
    img2.onerror();
    assert.equal(img2.hidden, true);
    assert.equal(failed2, 1, "全部候选失败后必须隐藏图片并回调 failed");

    // VideoLightbox / useSharedVideoController 多线路 candidates 解析
    const videoSrc = `/api/videos/${videoId}`;
    const secondaryVideo = `https://secondary.example${videoSrc}?channel_token=${"d".repeat(64)}`;
    assert.deepEqual(
      sharedVideoCtrlMod.resolveSafeRoutes(undefined, videoSrc, () => [videoSrc, secondaryVideo]),
      [videoSrc, secondaryVideo],
      "未显式传入 candidates 时远程视频须经 remoteMediaCandidates 展开多线路",
    );
    assert.deepEqual(
      sharedVideoCtrlMod.resolveSafeRoutes([secondaryVideo, videoSrc], videoSrc, () => [videoSrc]),
      [secondaryVideo, videoSrc],
      "显式传入 candidates 时须优先保留调用方顺序",
    );
  } finally {
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
  }

  for (const relPath of [
    "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx",
    "apps/elves-workspace/src/workspace/conversation/MediaLightbox.tsx",
    "apps/elves-workspace/src/workspace/media/useSharedVideoController.ts",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(src, /loadVideoPoster/, `${relPath} 必须复用 loadVideoPoster 多线路封面加载`);
  }
});

test("LP-0389: 图片加载失败恢复 startImageRecovery / retryOriginalImage（缩略图→原图及多通道候选自动降级）", async () => {
  assert.equal(typeof mediaActionsMod.buildImageRecoveryCandidates, "function", "mediaActions 须导出 buildImageRecoveryCandidates");
  assert.equal(typeof mediaActionsMod.startImageRecovery, "function", "mediaActions 须导出 startImageRecovery");
  assert.equal(typeof mediaActionsMod.retryOriginalImage, "function", "mediaActions 须导出 retryOriginalImage");
  assert.equal(typeof mediaActionsMod.loadAttachmentThumbnail, "function", "mediaActions 须导出 loadAttachmentThumbnail");

  const fakeRoutes = p => [p, `https://secondary.example${p}?channel_token=${"e".repeat(64)}`];
  const imgUrl = "/api/images/12345678901234567890";
  const thumbUrl = `${imgUrl}/thumbnail`;

  // 1) 非 GIF 远程图片：先全部线路 /thumbnail，再全部线路原图
  assert.deepEqual(mediaActionsMod.buildImageRecoveryCandidates(imgUrl, "image/png", fakeRoutes), [
    thumbUrl,
    `https://secondary.example${thumbUrl}?channel_token=${"e".repeat(64)}`,
    imgUrl,
    `https://secondary.example${imgUrl}?channel_token=${"e".repeat(64)}`,
  ]);

  // 2) GIF 远程图片：跳过 /thumbnail，直接多线路原图
  assert.deepEqual(mediaActionsMod.buildImageRecoveryCandidates(imgUrl, "image/gif", fakeRoutes), [
    imgUrl,
    `https://secondary.example${imgUrl}?channel_token=${"e".repeat(64)}`,
  ]);

  // 3) 旧版桌面暂存路径 /api/desktop/input-files/...：只走本地缩略图，不借用远程线路
  const legacyDesktop = "/api/desktop/input-files/11111111-2222-3333-4444-555555555555/0/image";
  assert.deepEqual(mediaActionsMod.buildImageRecoveryCandidates(legacyDesktop, "image/png", fakeRoutes), [`${legacyDesktop}/thumbnail`]);

  // 4) startImageRecovery + retryOriginalImage 逐条降级并在耗尽后标 failed
  const img = createMediaTestNode("img", "message-image");
  mediaActionsMod.loadAttachmentThumbnail(img, imgUrl, "image/png", fakeRoutes);
  assert.equal(img.originalImageSource, imgUrl);
  assert.equal(img.crossOrigin, "anonymous");
  assert.equal(img.getAttribute("data-remote-media"), imgUrl);
  assert.equal(img.getAttribute("src"), thumbUrl, "首跳须加载主通道缩略图");
  assert.equal(img.attachmentRecovery.failed, false);

  img.onerror();
  assert.equal(img.getAttribute("src"), `https://secondary.example${thumbUrl}?channel_token=${"e".repeat(64)}`, "主缩略图失败切次通道缩略图");
  assert.equal(img.attachmentRecovery.failed, false);

  img.onerror();
  assert.equal(img.getAttribute("src"), imgUrl, "缩略图全败自动回退主通道原图");
  assert.equal(img.attachmentRecovery.failed, false);

  img.onerror();
  assert.equal(img.getAttribute("src"), `https://secondary.example${imgUrl}?channel_token=${"e".repeat(64)}`, "主原图失败回退次通道原图");
  assert.equal(img.attachmentRecovery.failed, false);

  img.onerror();
  assert.equal(img.attachmentRecovery.failed, true, "全部候选耗尽后才标记 failed");

  // 5) 空候选立即标 failed 并异步派发 error 事件
  const emptyImg = createMediaTestNode("img", "message-image");
  let asyncErrCount = 0;
  emptyImg.addEventListener("error", () => {
    asyncErrCount += 1;
  });
  mediaActionsMod.startImageRecovery(emptyImg, imgUrl, []);
  assert.equal(emptyImg.attachmentRecovery.failed, true);
  await Promise.resolve();
  assert.equal(asyncErrCount, 1);

  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  const mediaLightboxSrc = readFileSync(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/MediaLightbox.tsx"), "utf8");
  assert.match(mdViewSrc, /loadAttachmentThumbnail|startImageRecovery/, "MarkdownView 正文图片须接入 startImageRecovery/loadAttachmentThumbnail");
  assert.match(mediaLightboxSrc, /buildImageRecoveryCandidates/, "MediaLightbox MessageImageThumb 须接入缩略图→原图多通道恢复队列");
});

test("LP-0342: Mermaid 独立容器观察器、主题切换自动重绘与文件滚动区布局事务（搬自 06-sidebar-prompt-queue-receipts.case.mjs:4718,4748,4918）", async () => {
  assert.equal(typeof mediaActionsMod.resolveMermaidObserverRoot, "function", "mediaActions 须导出 resolveMermaidObserverRoot");
  assert.equal(typeof mediaActionsMod.subscribeMermaidThemeChange, "function", "mediaActions 须导出 subscribeMermaidThemeChange");
  assert.equal(typeof mediaActionsMod.mountMermaidBlockWithRoot, "function", "mediaActions 须导出 mountMermaidBlockWithRoot");

  // 1) resolveMermaidObserverRoot 分别解析到消息滚动区与文件滚动区，不退化为 .mermaid-block 自身
  const messagesScroll = createMediaTestNode("div", "messages");
  messagesScroll.id = "messages";
  const msgMd = createMediaTestNode("div", "markdown");
  const msgBlock = createMediaTestNode("div", "code-block mermaid-block");
  const msgHeader = createMediaTestNode("div", "code-header");
  msgHeader.append(createMediaTestNode("span", "", "mermaid"), createMediaTestNode("button", "copy-code"));
  const msgPre = createMediaTestNode("pre");
  msgPre.append(createMediaTestNode("code", "", "flowchart TD; message --> B"));
  msgBlock.append(msgHeader, msgPre);
  msgMd.append(msgBlock);
  messagesScroll.append(msgMd);

  const fileScroll = createMediaTestNode("div", "min-h-0 flex-1 overflow-auto overscroll-contain");
  const fileMd = createMediaTestNode("div", "markdown session-files-markdown");
  const fileBlock = createMediaTestNode("div", "code-block mermaid-block");
  const fileHeader = createMediaTestNode("div", "code-header");
  fileHeader.append(createMediaTestNode("span", "", "mermaid"), createMediaTestNode("button", "copy-code"));
  const filePre = createMediaTestNode("pre");
  filePre.append(createMediaTestNode("code", "", "flowchart TD; file --> B"));
  fileBlock.append(fileHeader, filePre);
  fileMd.append(fileBlock);
  fileScroll.append(fileMd);

  assert.equal(mediaActionsMod.resolveMermaidObserverRoot(msgBlock), messagesScroll, "消息块须以 #messages 滚动容器作为观察根");
  assert.equal(mediaActionsMod.resolveMermaidObserverRoot(fileBlock), fileScroll, "文件块须以文件滚动区作为观察根");

  // 2) 消息与文件分别创建 2 个独立 IntersectionObserver，打开/关闭文件不干扰消息观察器；主题切换自动重绘且文件走自身布局事务
  const observers = [];
  class FakeIntersectionObserver {
    constructor(cb, options) {
      this.cb = cb;
      this.options = options;
      this.blocks = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.blocks.add(target);
    }
    unobserve(target) {
      this.blocks.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.blocks.clear();
    }
  }

  const mutationObservers = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, opts) {
      this.target = target;
      this.opts = opts;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const mqlListeners = new Set();
  const fakeDoc = {
    body: createMediaTestNode("body"),
    documentElement: { dataset: { theme: "light" } },
    createElement: tag => createMediaTestNode(tag),
  };
  const fakeWin = {
    matchMedia: () => ({
      matches: false,
      addEventListener: (_t, fn) => mqlListeners.add(fn),
      removeEventListener: (_t, fn) => mqlListeners.delete(fn),
    }),
  };

  const origIO = globalThis.IntersectionObserver;
  const origMO = globalThis.MutationObserver;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origDOMParser = globalThis.DOMParser;
  const origXMLSerializer = globalThis.XMLSerializer;
  try {
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    globalThis.MutationObserver = FakeMutationObserver;
    globalThis.document = fakeDoc;
    globalThis.window = fakeWin;
    globalThis.DOMParser = class FakeDOMParser {
      parseFromString(text) {
        const vbMatch = String(text).match(/viewBox="([^"]+)"/);
        const svgEl = createMediaTestNode("svg");
        svgEl.localName = "svg";
        if (vbMatch) svgEl.setAttribute("viewBox", vbMatch[1]);
        svgEl._raw = String(text);
        return { documentElement: svgEl };
      }
    };
    globalThis.XMLSerializer = class FakeXMLSerializer {
      serializeToString(el) {
        return el._raw || '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120" height="80"></svg>';
      }
    };

    const renderedSources = [];
    const renderPromises = [];
    const renderWaiters = [];
    const flushMicrotasks = async (rounds = 12) => {
      for (let i = 0; i < rounds; i += 1) await Promise.resolve();
    };
    const waitForRendersSettled = async (expectedCount, timeoutMs = 2_000) => {
      if (renderPromises.length < expectedCount) {
        await new Promise((resolve, reject) => {
          const waiter = { expectedCount, resolve, timer: null };
          waiter.timer = setTimeout(() => {
            const idx = renderWaiters.indexOf(waiter);
            if (idx >= 0) renderWaiters.splice(idx, 1);
            reject(new Error(`等待 Mermaid 渲染达到 ${expectedCount} 次超时 (${timeoutMs}ms)，实际=${renderPromises.length}`));
          }, timeoutMs);
          waiter.timer.unref?.();
          renderWaiters.push(waiter);
        });
      }
      await Promise.allSettled(renderPromises);
      await flushMicrotasks();
    };
    const layoutCalls = [];
    const renderer = createMarkdownRenderer({
      marked,
      Marked,
      Renderer,
      createDOMPurify: () => ({ addHook() {}, sanitize: s => String(s ?? "") }),
      loadMermaid: async () => ({
        default: {
          initialize() {},
          mermaidAPI: {
            defaultConfig: {},
            render: (_id, source) => {
              renderedSources.push(source);
              const p = Promise.resolve({
                svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120" height="80"></svg>',
              });
              renderPromises.push(p);
              for (let i = renderWaiters.length - 1; i >= 0; i -= 1) {
                if (renderPromises.length >= renderWaiters[i].expectedCount) {
                  const [waiter] = renderWaiters.splice(i, 1);
                  clearTimeout(waiter.timer);
                  waiter.resolve();
                }
              }
              return p;
            },
          },
        },
      }),
    });

    const unmountMsg = mediaActionsMod.mountMermaidBlockWithRoot({
      blockEl: msgBlock,
      fileDocument: false,
      isVisible: () => true,
      renderMermaidBlocks: renderer.renderMermaidBlocks,
      releaseMermaidBlocks: renderer.releaseMermaidBlocks,
      withStableLayout: (root, change) => {
        layoutCalls.push({ kind: "msg", root });
        change();
      },
      doc: fakeDoc,
      win: fakeWin,
    });
    const unmountFile = mediaActionsMod.mountMermaidBlockWithRoot({
      blockEl: fileBlock,
      fileDocument: true,
      isVisible: () => true,
      renderMermaidBlocks: renderer.renderMermaidBlocks,
      releaseMermaidBlocks: renderer.releaseMermaidBlocks,
      withStableLayout: (root, change) => {
        layoutCalls.push({ kind: "file", root });
        change();
      },
      doc: fakeDoc,
      win: fakeWin,
    });

    assert.equal(observers.length, 2, "消息区与文件预览区须分别创建 2 个独立的 IntersectionObserver");
    assert.equal(observers[0].disconnected, false);
    assert.equal(observers[0].options.root, messagesScroll);
    assert.equal(observers[1].options.root, fileScroll);

    // 触发进入可视区并等待完成渲染
    observers[0].cb([{ target: msgBlock, isIntersecting: true }]);
    observers[1].cb([{ target: fileBlock, isIntersecting: true }]);
    await waitForRendersSettled(2);
    assert.equal(msgBlock.classList.contains("mermaid-ready"), true);
    assert.equal(fileBlock.classList.contains("mermaid-ready"), true);
    assert.ok(
      layoutCalls.some(c => c.kind === "file" && c.root === fileScroll),
      "文件 Mermaid 渲染必须使用文件滚动容器自己的布局事务",
    );

    // 主题切换（data-theme = dark）触发自动重绘，不重建 observer（复用原 2 个）
    const keyBefore = fileBlock.mermaidKey;
    fakeDoc.documentElement.dataset.theme = "dark";
    assert.ok(mutationObservers.length >= 1, "须注册 data-theme MutationObserver");
    for (const mo of mutationObservers) if (!mo.disconnected) mo.cb();
    assert.equal(observers.length, 2, "主题刷新重扫须复用现有容器观察器");
    observers[1].cb([{ target: fileBlock, isIntersecting: true }]);
    await waitForRendersSettled(3);
    assert.notEqual(fileBlock.mermaidKey, keyBefore, "切换主题后文件图表须自动更新为新主题 mermaidKey");

    // 卸载文件预览（如切源码/切目录/关闭文件）：仅断开文件观察器，消息观察器保持活跃；之后主题变化不再扫描文件
    unmountFile();
    assert.equal(observers[1].disconnected, true, "关闭文件须断开文件观察器");
    assert.equal(observers[0].disconnected, false, "关闭文件不得断开消息观察器");
    const countBefore = renderedSources.length;
    const msgKeyBefore = msgBlock.mermaidKey;
    fakeDoc.documentElement.dataset.theme = "dark";
    for (const mo of mutationObservers) if (!mo.disconnected) mo.cb();
    assert.equal(observers.length, 2, "卸载后的文件容器不得在主题变化时重建观察器");
    observers[0].cb([{ target: msgBlock, isIntersecting: true }]);
    await waitForRendersSettled(countBefore + 1);
    assert.notEqual(msgBlock.mermaidKey, msgKeyBefore, "仅仍挂载的消息图表须更新为新主题");
    assert.equal(renderedSources.length, countBefore + 1, "仅仍挂载的消息图表响应新主题，已卸载文件图表不再渲染");

    unmountMsg();
    assert.equal(observers[0].disconnected, true);

    // 3) 搬自 06-sidebar-prompt-queue-receipts.case.mjs:4748：文件关闭与主题更新后，迟到的旧任务不得写回或清除新 mermaidKey
    const pendingRenders = new Map();
    const pendingRenderPromises = new Map();
    const staleRenderStarted = Promise.withResolvers();
    const deferredRenderer = createMarkdownRenderer({
      marked,
      Marked,
      Renderer,
      createDOMPurify: () => ({ addHook() {}, sanitize: s => String(s ?? "") }),
      loadMermaid: async () => ({
        default: {
          initialize() {},
          mermaidAPI: {
            defaultConfig: {},
            render: (_id, source) => {
              let resolveFn;
              const promise = new Promise(resolve => {
                resolveFn = resolve;
              });
              pendingRenders.set(source, resolveFn);
              pendingRenderPromises.set(source, promise);
              if (source === "flowchart TD; staleFile --> B") staleRenderStarted.resolve();
              return promise;
            },
          },
        },
      }),
    });
    const staleFileScroll = createMediaTestNode("div", "min-h-0 flex-1 overflow-auto");
    const staleFileBlock = createMediaTestNode("div", "code-block mermaid-block");
    const staleHeader = createMediaTestNode("div", "code-header");
    staleHeader.append(createMediaTestNode("span", "", "mermaid"), createMediaTestNode("button", "copy-code"));
    const stalePre = createMediaTestNode("pre");
    stalePre.append(createMediaTestNode("code", "", "flowchart TD; staleFile --> B"));
    staleFileBlock.append(staleHeader, stalePre);
    staleFileScroll.append(staleFileBlock);

    const unmountStale = mediaActionsMod.mountMermaidBlockWithRoot({
      blockEl: staleFileBlock,
      fileDocument: true,
      isVisible: () => true,
      renderMermaidBlocks: deferredRenderer.renderMermaidBlocks,
      releaseMermaidBlocks: deferredRenderer.releaseMermaidBlocks,
      doc: fakeDoc,
      win: fakeWin,
    });
    const staleObs = observers.at(-1);
    staleObs.cb([{ target: staleFileBlock, isIntersecting: true }]);
    await staleRenderStarted.promise;
    unmountStale();
    assert.equal(staleObs.disconnected, true, "关闭文件容器后观察器须断开");
    const staleSource = "flowchart TD; staleFile --> B";
    pendingRenders.get(staleSource)?.({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"></svg>' });
    await Promise.allSettled([pendingRenderPromises.get(staleSource)]);
    await flushMicrotasks();
    assert.equal(staleFileBlock.classList.contains("mermaid-ready"), false, "已释放文件容器的迟到旧任务不能写回内容");
  } finally {
    globalThis.IntersectionObserver = origIO;
    globalThis.MutationObserver = origMO;
    globalThis.document = origDoc;
    globalThis.window = origWin;
    if (origDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = origDOMParser;
    if (origXMLSerializer === undefined) delete globalThis.XMLSerializer;
    else globalThis.XMLSerializer = origXMLSerializer;
  }

  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.match(mdViewSrc, /mountMermaidBlockWithRoot/, "MarkdownView 必须接入 mountMermaidBlockWithRoot");
});

test("LP-0345: Mermaid 安全 SVG 校验、触发器交互、共享媒体预览关闭焦点归还与多弹窗保护（搬自 16-ws-binary-media-collapsed.case.mjs:1237,1330,1335）", () => {
  // 1) safeInlineImageSource({ allowSvg: true }) 全量安全校验（搬自 1237-1295）
  const validFlowchartSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80"/></svg>';
  const validUtf8Url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(validFlowchartSvg)}`;
  assert.equal(safeInlineImageSource(validUtf8Url, { allowSvg: true }), validUtf8Url, "应放行 Mermaid 产出的合法 UTF-8 SVG data URL");
  assert.equal(safeInlineImageSource(validUtf8Url, { allowSvg: false }), null, "未显式开启 allowSvg 时仍不得放行 SVG");

  for (const unsafeSvg of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@imp/**/ort url(https://evil.example/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:u/**/rl(https://evil.example/a.svg)}</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:\\75rl(https://evil.example/a.svg)}</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(/api/secret)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example/a.svg#g)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.example/a.svg)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://evil.example"/></svg>',
  ]) {
    assert.equal(
      safeInlineImageSource(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(unsafeSvg)}`, { allowSvg: true }),
      null,
      `必须拦截不安全 SVG：${unsafeSvg}`,
    );
  }
  const redosSvg = `<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(${" ".repeat(100_000)}x)"/></svg>`;
  const t0 = performance.now();
  assert.equal(
    safeInlineImageSource(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(redosSvg)}`, { allowSvg: true }),
    null,
    "超长空白畸形 url(...) 必须拦截",
  );
  assert.ok(performance.now() - t0 < 500, "SVG 校验必须是线性复杂度，不能触发 ReDoS");
  const internalUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><path marker-end="url(#flowchart-v2-pointEnd)"/></svg>')}`;
  assert.equal(safeInlineImageSource(internalUrl, { allowSvg: true }), internalUrl, "内部 # 锚点 url(#...) 必须放行");

  // 1b) 触发器交互与源码/图表切换（搬自 16-ws-binary-media-collapsed.case.mjs:921-1003）
  {
    const origDoc2 = globalThis.document;
    const origIO2 = globalThis.IntersectionObserver;
    try {
      const mDoc = {
        documentElement: { dataset: { theme: "light" } },
        body: createMediaTestNode("body"),
        createElement: tag => createMediaTestNode(tag),
      };
      globalThis.document = mDoc;
      globalThis.IntersectionObserver = undefined;
      const mRenderer = createMarkdownRenderer({
        marked,
        Marked,
        Renderer,
        createDOMPurify: () => ({ addHook() {}, sanitize: s => String(s ?? "") }),
      });
      const root = createMediaTestNode("div", "messages");
      const block = createMediaTestNode("div", "code-block mermaid-block");
      const header = createMediaTestNode("div", "code-header");
      header.append(createMediaTestNode("span", "", "mermaid"), createMediaTestNode("button", "copy-code"));
      const pre = createMediaTestNode("pre");
      pre.append(createMediaTestNode("code", "", "flowchart TD\n  A[开始] --> B[结束]"));
      block.append(header, pre);
      root.append(block);
      mDoc.body.append(root);

      const previews = [];
      mRenderer.renderMermaidBlocks(
        root,
        undefined,
        fn => fn(),
        (trigger, img) => previews.push({ trigger, img }),
      );
      const trigger = block.querySelector(".mermaid-diagram-trigger");
      const initialImg = block.querySelector(".mermaid-diagram");
      const toggle = block.querySelector(".mermaid-source-toggle");
      assert.ok(trigger, "Mermaid 图表应由原生 button.mermaid-diagram-trigger 包裹");
      assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
      assert.equal(trigger.getAttribute("aria-label"), "放大查看流程图");
      assert.equal(trigger.title || "", "", "流程图触发器不得设置原生 title");
      assert.equal(trigger.hidden, true, "渲染就绪前应隐藏触发按钮");

      trigger.onclick({ button: 0, preventDefault() {} });
      assert.equal(previews.length, 0, "图表未就绪前点击不得触发预览");

      const renderedImg = createMediaTestNode("img", "mermaid-diagram");
      renderedImg.alt = "流程图";
      renderedImg.isDiagram = true;
      renderedImg.originalImageSource = validUtf8Url;
      renderedImg.src = validUtf8Url;
      initialImg.replaceWith(renderedImg);
      block.classList.add("mermaid-ready");
      pre.hidden = true;
      trigger.hidden = false;
      renderedImg.hidden = false;

      let prevented = false;
      trigger.onclick({
        button: 0,
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(previews.length, 1, "点击就绪流程图必须调用共享预览回调");
      assert.equal(previews[0].trigger, trigger);
      assert.equal(previews[0].img, renderedImg, "应传入替换后的最新图表 img 节点");

      toggle.onclick();
      assert.equal(pre.hidden, false);
      assert.equal(trigger.hidden, true, "切到源码视图时触发按钮必须同步隐藏");
      toggle.onclick();
      assert.equal(pre.hidden, true);
      assert.equal(trigger.hidden, false, "切回图表视图时触发按钮必须恢复显示");
    } finally {
      globalThis.document = origDoc2;
      globalThis.IntersectionObserver = origIO2;
    }
  }

  // 2) 共享媒体预览关闭焦点归还与多弹窗异步 onclose 焦点保护（搬自 1005-1105）
  assert.equal(typeof mediaActionsMod.captureDialogFocusTrigger, "function", "mediaActions 须导出 captureDialogFocusTrigger");
  assert.equal(typeof mediaActionsMod.restoreDialogFocusOnClose, "function", "mediaActions 须导出 restoreDialogFocusOnClose");

  const body = createMediaTestNode("body");
  const trigger = createMediaTestNode("button");
  const currentDialog = createMediaTestNode("dialog", "image-preview-dialog");
  currentDialog.id = "image-preview-dialog";
  const otherDialog = createMediaTestNode("dialog");
  body.append(trigger, currentDialog, otherDialog);

  const fakeDoc = {
    body,
    documentElement: createMediaTestNode("html"),
    activeElement: trigger,
    querySelectorAll(sel) {
      if (sel.includes("dialog[open]")) return body.children.filter(c => c.tagName === "DIALOG" && c.open);
      return [];
    },
  };

  // 打开前捕获触发元素
  const captured = mediaActionsMod.captureDialogFocusTrigger(fakeDoc);
  assert.equal(captured, trigger, "打开前须捕获当前聚焦触发元素");

  // 场景 A：存在其他打开的 dialog[open] 时，异步 onclose 不得抢回焦点且保留 modal-open
  otherDialog.open = true;
  fakeDoc.activeElement = null;
  const focusBefore = trigger.focusCalls;
  assert.equal(mediaActionsMod.restoreDialogFocusOnClose(currentDialog, captured, fakeDoc), false);
  assert.equal(trigger.focusCalls, focusBefore, "存在其他活跃弹窗时 onclose 不得抢回焦点");
  assert.equal(body.classList.contains("modal-open"), true, "仍有其他打开弹窗时须保留 body.modal-open");

  // 场景 B：无其他打开的 dialog[open] 时，关闭归还焦点（preventScroll: true）并清除 modal-open
  otherDialog.open = false;
  fakeDoc.activeElement = body;
  assert.equal(mediaActionsMod.restoreDialogFocusOnClose(currentDialog, captured, fakeDoc), true);
  assert.equal(trigger.focusCalls, focusBefore + 1, "无其他活跃弹窗时关闭应归还触发器焦点");
  assert.deepEqual(trigger.focusOpts, { preventScroll: true });
  assert.equal(body.classList.contains("modal-open"), false);

  // 场景 C：焦点已主动移至页面其他控件时，不得强行夺回
  const otherInput = createMediaTestNode("input");
  body.append(otherInput);
  fakeDoc.activeElement = otherInput;
  assert.equal(mediaActionsMod.restoreDialogFocusOnClose(currentDialog, captured, fakeDoc), false);
  assert.equal(trigger.focusCalls, focusBefore + 1);

  for (const relPath of [
    "apps/elves-workspace/src/workspace/media/SharedImageLightbox.tsx",
    "apps/elves-workspace/src/workspace/media/SharedVideoLightbox.tsx",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(src, /captureDialogFocusTrigger/, `${relPath} 必须在打开前捕获触发元素`);
    assert.match(src, /restoreDialogFocusOnClose/, `${relPath} 必须在关闭时归还触发器焦点并保护其他活跃弹窗`);
  }
});

test("LP-0814: 图片右键菜单统一接入、键盘触发首项聚焦与回焦及模态 dialog 内菜单交互（搬自 conversation-pane-dom.test.mjs:4872-4884,4994-5009）", async () => {
  const os = await import("node:os");
  const { rmSync } = await import("node:fs");
  const { createServer } = await import("vite");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const cacheDir = path.join(os.tmpdir(), `elves-vite-lp0814-${process.pid}-${Date.now()}`);
  const viteServer = await createServer({
    configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    cacheDir,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });

  const origDocument = globalThis.document;
  if (!globalThis.document?.documentElement) {
    globalThis.document = {
      ...origDocument,
      documentElement: { dataset: {} },
    };
  }
  try {
    const contextMenuMod = await viteServer.ssrLoadModule(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"));
    const mediaMenuMod = await viteServer.ssrLoadModule(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/media/useImageContextMenu.tsx"));
    const composerBarMod = await viteServer.ssrLoadModule(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAttachmentsBar.tsx"));
    const paneHelpersMod = await viteServer.ssrLoadModule(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPaneHelpers.tsx"));

    // 1) ContextMenu 键盘触发识别与打开首项聚焦/回焦计划（对齐 ui/popup.js:197-232 与 conversation-pane-dom.test.mjs:4873-4884,4995-5009）
    assert.equal(typeof contextMenuMod.isKeyboardContextMenuTrigger, "function", "ContextMenu 须导出 isKeyboardContextMenuTrigger");
    assert.equal(typeof contextMenuMod.resolveContextMenuOpenFocusPlan, "function", "ContextMenu 须导出 resolveContextMenuOpenFocusPlan");

    assert.equal(contextMenuMod.isKeyboardContextMenuTrigger({ clientX: 0, clientY: 0, button: 2 }), true, "(0,0) contextmenu 必须判为键盘触发");
    assert.equal(
      contextMenuMod.isKeyboardContextMenuTrigger({ clientX: 220, clientY: 140, button: -1, pointerType: "", pointerId: -1 }),
      true,
      "真实 Chromium 非零坐标 button=-1 / pointerType='' / pointerId=-1 必须判为键盘触发",
    );
    assert.equal(
      contextMenuMod.isKeyboardContextMenuTrigger({ clientX: 240, clientY: 160, button: 2, pointerType: "mouse", pointerId: 1 }),
      false,
      "鼠标右键有限坐标不得误判为键盘触发",
    );
    assert.equal(
      contextMenuMod.isKeyboardContextMenuTrigger({ clientX: 120, clientY: 180, button: -1, pointerType: "touch", pointerId: 1 }),
      false,
      "触屏有限坐标不得误判为键盘触发",
    );

    const copyActions = [{ id: "copyImage", label: "复制图片" }];
    const keyFocusPlan = contextMenuMod.resolveContextMenuOpenFocusPlan({ keyboardTriggered: true, actions: copyActions });
    assert.deepEqual(keyFocusPlan, { targetIndex: 0, shouldFocusFirst: true, shouldRestoreFocus: true }, "键盘触发菜单打开必须聚焦首项并保留回焦");
    const pointerFocusPlan = contextMenuMod.resolveContextMenuOpenFocusPlan({ keyboardTriggered: false, actions: copyActions });
    assert.deepEqual(pointerFocusPlan, { targetIndex: -1, shouldFocusFirst: false, shouldRestoreFocus: false }, "指针右键打开菜单不得抢焦点也不得回焦");

    // 2) useImageContextMenu 统一坐标与触发解析（兼容 (0,0)、Chromium 非零坐标键盘事件、鼠标右键与触屏）
    assert.equal(typeof mediaMenuMod.resolveImageContextMenuTrigger, "function", "useImageContextMenu 须导出 resolveImageContextMenuTrigger");
    const imgThumbBtn = {
      id: "img-thumb-btn",
      isConnected: true,
      disabled: false,
      focusCalls: 0,
      focusOpts: null,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 80, top: 60, width: 100, height: 40, right: 180, bottom: 100 }),
      focus(opts) {
        this.focusCalls += 1;
        this.focusOpts = opts ?? null;
      },
    };
    const fakeDoc = { body: {}, documentElement: {}, activeElement: imgThumbBtn };

    // P1-3：键盘 (0,0) contextmenu 定位到触发元素并捕获回焦目标
    const zeroKeyRes = mediaMenuMod.resolveImageContextMenuTrigger({ clientX: 0, clientY: 0, button: 2, currentTarget: imgThumbBtn }, imgThumbBtn, fakeDoc);
    assert.equal(zeroKeyRes.isKeyboard, true, "键盘 (0,0) contextmenu 必须识别为 keyboardTriggered");
    assert.deepEqual(zeroKeyRes.point, { x: 92, y: 104 }, "键盘 (0,0) 必须回退到触发元素锚点而非 (0,0)");
    assert.equal(zeroKeyRes.restoreFocusTarget, imgThumbBtn, "键盘打开图片菜单必须记录回焦目标 img-thumb-btn");

    // 真实 Chromium 非零坐标键盘 PointerEvent（button=-1, pointerType='', pointerId=-1）
    const nonZeroKeyRes = mediaMenuMod.resolveImageContextMenuTrigger(
      { clientX: 220, clientY: 140, button: -1, pointerType: "", pointerId: -1, currentTarget: imgThumbBtn },
      imgThumbBtn,
      fakeDoc,
    );
    assert.equal(nonZeroKeyRes.isKeyboard, true, "Chromium 非零坐标键盘 PointerEvent 必须识别为 keyboardTriggered");
    assert.deepEqual(nonZeroKeyRes.point, { x: 92, y: 104 }, "Chromium 非零坐标键盘触发锚点应回退至触发元素矩形");
    assert.equal(nonZeroKeyRes.restoreFocusTarget, imgThumbBtn, "Chromium 非零坐标键盘触发必须记录回焦目标");

    // 鼠标右键指针事件：使用指针坐标，不记录回焦目标
    const mouseRes = mediaMenuMod.resolveImageContextMenuTrigger(
      { clientX: 240, clientY: 160, button: 2, pointerType: "mouse", pointerId: 1, currentTarget: imgThumbBtn },
      imgThumbBtn,
      fakeDoc,
    );
    assert.equal(mouseRes.isKeyboard, false);
    assert.deepEqual(mouseRes.point, { x: 240, y: 160 });
    assert.equal(mouseRes.restoreFocusTarget, null, "指针右键不得设置回焦目标");

    // 3) 模态 <dialog> 内 DialogInlineImageMenu 键盘首项聚焦、Esc 阻断冒泡回焦、Enter/Space 激活与指针不回焦
    assert.equal(typeof mediaMenuMod.DialogInlineImageMenu, "function", "useImageContextMenu 须导出 DialogInlineImageMenu");
    assert.equal(typeof mediaMenuMod.handleDialogInlineImageMenuKeyDown, "function", "useImageContextMenu 须导出 handleDialogInlineImageMenuKeyDown");
    assert.equal(typeof mediaMenuMod.restoreImageContextMenuFocus, "function", "useImageContextMenu 须导出 restoreImageContextMenuFocus");

    const keyDialogHtml = renderToStaticMarkup(
      React.createElement(mediaMenuMod.DialogInlineImageMenu, {
        open: true,
        point: { x: 92, y: 104 },
        ariaLabel: "图片操作",
        keyboardTriggered: true,
        restoreFocusTarget: null,
        onClose: () => {},
        onCopy: () => {},
      }),
    );
    assert.equal(keyDialogHtml.includes('popover="manual"'), true, "模态 dialog 内菜单须使用 popover=manual 提升顶层");
    assert.equal(keyDialogHtml.includes("min-width:112px"), true, "模态 dialog 内图片菜单须保持 112px 紧凑下限");
    assert.equal(keyDialogHtml.includes("复制图片"), true, "模态 dialog 内图片菜单须包含唯一项「复制图片」");
    assert.equal(keyDialogHtml.includes('data-highlighted="true"'), true, "键盘触发打开模态内菜单时首项「复制图片」须处于高亮态");

    const pointerDialogHtml = renderToStaticMarkup(
      React.createElement(mediaMenuMod.DialogInlineImageMenu, {
        open: true,
        point: { x: 240, y: 160 },
        ariaLabel: "图片操作",
        keyboardTriggered: false,
        restoreFocusTarget: null,
        onClose: () => {},
        onCopy: () => {},
      }),
    );
    assert.equal(pointerDialogHtml.includes('data-highlighted="true"'), false, "指针右键打开模态内菜单不得预高亮首项");

    // 验证 Esc 阻断冒泡（不误关父 dialog）并按 keyboardTriggered 决定是否回焦触发器
    let closeCount = 0;
    let copyCount = 0;
    const menuItemEl = {
      textContent: "复制图片",
      isConnected: true,
      disabled: false,
      focusCalls: 0,
      focus() {
        this.focusCalls += 1;
      },
    };
    const makeKeyEvent = key => {
      const ev = {
        key,
        prevented: false,
        stopped: false,
        immediateStopped: false,
        preventDefault() {
          this.prevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
        stopImmediatePropagation() {
          this.immediateStopped = true;
        },
      };
      return ev;
    };

    const escEvent = makeKeyEvent("Escape");
    mediaMenuMod.handleDialogInlineImageMenuKeyDown(escEvent, {
      menuItemEl,
      onCopy: () => {
        copyCount += 1;
      },
      onCloseWithRestore: () => {
        closeCount += 1;
        mediaMenuMod.restoreImageContextMenuFocus(true, imgThumbBtn);
      },
    });
    assert.equal(escEvent.prevented, true);
    assert.equal(escEvent.stopped, true);
    assert.equal(escEvent.immediateStopped, true, "模态 dialog 内按 Esc 须 stopImmediatePropagation 避免误关父 dialog");
    assert.equal(closeCount, 1);
    assert.equal(imgThumbBtn.focusCalls, 1, "键盘打开模态内图片菜单按 Esc 须回焦触发器");
    assert.deepEqual(imgThumbBtn.focusOpts, { preventScroll: true });

    // 指针右键打开时关闭不得回焦触发器
    assert.equal(mediaMenuMod.restoreImageContextMenuFocus(false, imgThumbBtn), false);
    assert.equal(imgThumbBtn.focusCalls, 1, "指针右键打开图片菜单关闭不得回焦触发器");

    // 方向键聚焦「复制图片」菜单项，Enter 激活复制并关闭
    const arrowEvent = makeKeyEvent("ArrowDown");
    mediaMenuMod.handleDialogInlineImageMenuKeyDown(arrowEvent, {
      menuItemEl,
      onCopy: () => {
        copyCount += 1;
      },
      onCloseWithRestore: () => {
        closeCount += 1;
      },
    });
    assert.equal(arrowEvent.prevented, true);
    assert.equal(menuItemEl.focusCalls, 1, "方向键须聚焦「复制图片」菜单项");

    const enterEvent = makeKeyEvent("Enter");
    mediaMenuMod.handleDialogInlineImageMenuKeyDown(enterEvent, {
      menuItemEl,
      onCopy: () => {
        copyCount += 1;
      },
      onCloseWithRestore: () => {
        closeCount += 1;
      },
    });
    assert.equal(enterEvent.prevented, true);
    assert.equal(copyCount, 1, "键盘 Enter 须执行复制图片");
    assert.equal(closeCount, 2, "键盘 Enter 执行后须关闭菜单");

    const tabEvent = makeKeyEvent("Tab");
    mediaMenuMod.handleDialogInlineImageMenuKeyDown(tabEvent, {
      menuItemEl,
      onCopy: () => {
        copyCount += 1;
      },
      onCloseWithRestore: () => {
        closeCount += 1;
      },
    });
    assert.equal(closeCount, 3, "按 Tab 须关闭模态内图片菜单");

    // 4) 所有图片入口统一复用 useImageContextMenu，消除分散实现与事件截断缺陷
    const composerBarSrc = readFileSync(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/ComposerAttachmentsBar.tsx"), "utf8");
    const paneHelpersSrc = readFileSync(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/ConversationPaneHelpers.tsx"), "utf8");
    const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
    const mediaMenuSrc = readFileSync(path.join(WORKSPACE_SRC_DIR, "workspace/media/useImageContextMenu.tsx"), "utf8");

    assert.match(composerBarSrc, /useImageContextMenu\(/, "ComposerAttachmentsBar 图片缩略图必须复用 useImageContextMenu");
    assert.doesNotMatch(
      composerBarSrc,
      /<ContextMenu[\s\S]*?<div\s+onContextMenu=\{event => \{\s*event\.stopPropagation\(\);/,
      "ComposerAttachmentsBar 不得在 ContextMenu 内层 stopPropagation 阻断右键弹出",
    );
    assert.match(paneHelpersSrc, /useImageContextMenu\(/, "ImageViewGroupBlock 缩略图必须复用 useImageContextMenu");
    assert.doesNotMatch(paneHelpersSrc, /const \[imgMenu,\s*setImgMenu\]/, "ImageViewGroupBlock 不得保留重复的 imgMenu 状态实现");
    assert.match(mdViewSrc, /useImageContextMenu\(/, "MarkdownView 正文图片与 Mermaid 必须复用 useImageContextMenu");
    assert.match(mediaMenuSrc, /resolveImageCandidates:\s*resolveClipboardImageCandidates/, "useImageContextMenu 必须透传 resolveClipboardImageCandidates");

    // SSR 渲染回归：ComposerAttachmentsBar 与 ImageViewGroupBlock 接入 useImageContextMenu 后渲染无异常
    const barHtml = renderToStaticMarkup(
      React.createElement(composerBarMod.ComposerAttachmentsBar, {
        attachments: [
          {
            id: "att-img-1",
            kind: "staged-image",
            name: "demo.png",
            mime: "image/png",
            previewUrl: "/api/input-files/00000000-0000-4000-8000-000000000055/0/image/thumbnail",
          },
        ],
      }),
    );
    assert.equal(barHtml.includes("composer-attachment-preview"), true, "ComposerAttachmentsBar 接入 useImageContextMenu 后须正常渲染图片预览按钮");

    const ivHtml = renderToStaticMarkup(
      React.createElement(paneHelpersMod.ImageViewGroupBlock, {
        steps: [
          {
            id: "iv-lp0814",
            kind: "imageView",
            status: "completed",
            title: "查看图像",
            imagePaths: ["E:/shots/demo.png"],
            remoteImages: [{ source: "E:/shots/demo.png", url: "/api/images/abcdefghijklmnopqrst1234" }],
          },
        ],
      }),
    );
    assert.equal(ivHtml.includes('data-role="image-view-thumb"'), true, "ImageViewGroupBlock 接入 useImageContextMenu 后须正常渲染看图缩略图");

    // 5) 函数式 image 延迟取最新节点（兼容 Mermaid 换肤替换内部 <img>）与多通道回退
    const origNav = globalThis.navigator;
    const origClipItem = globalThis.ClipboardItem;
    const origFetch = globalThis.fetch;
    const copiedBlobs = [];
    const fetchedUrls = [];
    const png1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const png2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let currentDiagramImg = { originalImageSource: png1 };
    const lazyGetter = () => currentDiagramImg;
    // 模拟 Mermaid 换肤替换了内部 <img>
    currentDiagramImg = { originalImageSource: png2 };
    try {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            async write(items) {
              const entry = items[0];
              const val = await entry.data["image/png"];
              copiedBlobs.push(val);
            },
          },
        },
      });
      globalThis.ClipboardItem = class MockClipboardItem {
        constructor(data) {
          this.data = data;
        }
      };
      globalThis.fetch = async url => {
        fetchedUrls.push(String(url));
        return { ok: true, blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }) };
      };
      const copyRes = await mediaActionsMod.copyImageElementToClipboard(lazyGetter);
      assert.equal(copyRes.ok, true, "函数式 image 延迟取最新节点须成功复制");
      assert.equal(fetchedUrls.length, 0, "内联 data: PNG 换肤后复制不得走 fetch");
      assert.equal(copiedBlobs.length, 1);
      const expectedBytes = Buffer.from(png2.split(",")[1], "base64");
      const actualBytes = Buffer.from(await copiedBlobs[0].arrayBuffer());
      assert.deepEqual(actualBytes, expectedBytes, "复制内容必须为换肤后的最新 Mermaid 图表而非旧节点");
    } finally {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
      globalThis.ClipboardItem = origClipItem;
      globalThis.fetch = origFetch;
    }
  } finally {
    globalThis.document = origDocument;
    await viteServer.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("回归：settledSnapshotCache 拒绝未决中间态（HTML/Table）、绑定代次失效与 256 容量 LRU 淘汰", async () => {
  const settledCacheMod = await import(`${markdownDirUrl}/settledSnapshotCache.ts`);
  settledCacheMod.clearSettledMarkdownSnapshots();

  const makeHtmlSnapshot = (html, { streaming = false } = {}) => ({
    settledBlocks: [],
    tailBlocks: [],
    blocks: [{ id: "h-1", kind: "html", tokenType: "paragraph", raw: html, rawHtml: html, html }],
    boundary: 0,
    hasDefinitions: false,
    source: html,
    effectiveText: html,
    streaming,
    stats: { totalLexedChars: 0, lastUpdateLexedChars: 0, fullReparseCount: 1, codePrefixHits: 0, tablePrefixHits: 0, prefixReuseHits: 0 },
  });
  const makeTableSnapshot = ({ thead = "<tr><th>a</th></tr>", committed = [], active = null }) => ({
    settledBlocks: [],
    tailBlocks: [],
    blocks: [
      {
        id: "t-1",
        kind: "table",
        tokenType: "table",
        raw: "|a|",
        rawHtml: "",
        html: "",
        theadInnerHtml: thead,
        committedRows: committed.map((tr, i) => ({ id: `r-${i}`, raw: tr, trHtml: `<tr>${tr}</tr>`, trInnerHtml: tr })),
        activeRow: active ? { id: "r-active", raw: active, trHtml: `<tr>${active}</tr>`, trInnerHtml: active } : null,
        closed: true,
      },
    ],
    boundary: 0,
    hasDefinitions: false,
    source: "|a|",
    effectiveText: "|a|",
    streaming: false,
    stats: { totalLexedChars: 0, lastUpdateLexedChars: 0, fullReparseCount: 1, codePrefixHits: 0, tablePrefixHits: 0, prefixReuseHits: 0 },
  });

  // 1) 非安全边界返回 null
  const baseKeyParams = {
    text: "见 `src/app.ts`",
    streaming: false,
    fileDocument: false,
    configSignature: "sig-1",
    verifyImplicitFileRefs: true,
    implicitFileRefCacheKey: '[1,"E:/repo","",""]',
  };
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, streaming: true }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, fileDocument: true }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, text: "" }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, hasCustomSkillLinkOnText: true }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, implicitFileRefCacheKey: null }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, implicitFileRefCacheKey: "   " }), null);

  // 2) 拒绝含 data-pending-file-path= 的中间态快照（HTML、Table thead/committedRows/activeRow）与 streaming 快照
  const pendingHtml = '<p><code class="pending-file-reference" data-pending-file-path="src/app.ts">src/app.ts</code></p>';
  const settledHtml = '<p><a class="local-file-reference" data-local-file-path="src/app.ts">src/app.ts</a></p>';
  const pendingKey = settledCacheMod.buildSettledMarkdownCacheKey(baseKeyParams);
  assert.ok(pendingKey);
  assert.equal(settledCacheMod.snapshotHasPendingImplicitFileRefs(makeHtmlSnapshot(pendingHtml)), true);
  assert.equal(settledCacheMod.snapshotHasPendingImplicitFileRefs(makeTableSnapshot({ thead: '<tr><th data-pending-file-path="a.ts">a</th></tr>' })), true);
  assert.equal(settledCacheMod.snapshotHasPendingImplicitFileRefs(makeTableSnapshot({ committed: ['<td data-pending-file-path="b.ts">b</td>'] })), true);
  assert.equal(settledCacheMod.snapshotHasPendingImplicitFileRefs(makeTableSnapshot({ active: '<td data-pending-file-path="c.ts">c</td>' })), true);
  settledCacheMod.storeSettledMarkdownSnapshot(pendingKey, makeHtmlSnapshot(pendingHtml));
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(pendingKey), null, "含 pending 节点的 HTML 快照不得入缓存");
  settledCacheMod.storeSettledMarkdownSnapshot(pendingKey, makeTableSnapshot({ active: '<td data-pending-file-path="c.ts">c</td>' }));
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(pendingKey), null, "含 pending 节点的 Table activeRow 快照不得入缓存");
  settledCacheMod.storeSettledMarkdownSnapshot(pendingKey, makeHtmlSnapshot(settledHtml, { streaming: true }));
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(pendingKey), null, "streaming 快照不得入缓存");

  // 3) 终态快照命中复用 + bumpSettledMarkdownPathsEpoch 仅失效路径敏感条目并保留 no-implicit 条目
  const settledSnap = makeHtmlSnapshot(settledHtml);
  const noImplicitKey = settledCacheMod.buildSettledMarkdownCacheKey({
    ...baseKeyParams,
    verifyImplicitFileRefs: false,
    implicitFileRefCacheKey: null,
  });
  const noImplicitSnap = makeHtmlSnapshot("<p>plain text</p>");
  settledCacheMod.storeSettledMarkdownSnapshot(pendingKey, settledSnap);
  settledCacheMod.storeSettledMarkdownSnapshot(noImplicitKey, noImplicitSnap);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(pendingKey), settledSnap, "终态快照应按 === 引用复用");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(noImplicitKey), noImplicitSnap);

  const prevEpoch = settledCacheMod.getSettledMarkdownPathsEpoch();
  assert.equal(settledCacheMod.bumpSettledMarkdownPathsEpoch(), prevEpoch + 1);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(pendingKey), null, "旧代次路径敏感键推进代次后必须立即失效");
  const nextEpochKey = settledCacheMod.buildSettledMarkdownCacheKey(baseKeyParams);
  assert.notEqual(nextEpochKey, pendingKey);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(nextEpochKey), null);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(noImplicitKey), noImplicitSnap, "no-implicit 快照不得被工作区路径代次误清");

  // 4) 256 容量 LRU 淘汰（命中 k0 刷新热度后再写入第 257 项，应淘汰 k1 而保留 k0）
  settledCacheMod.clearSettledMarkdownSnapshots();
  const keys = Array.from({ length: 257 }, (_, i) =>
    settledCacheMod.buildSettledMarkdownCacheKey({ ...baseKeyParams, verifyImplicitFileRefs: false, text: `msg-${i}` }),
  );
  const snaps = keys.map((_, i) => makeHtmlSnapshot(`<p>msg-${i}</p>`));
  for (let i = 0; i < 256; i++) {
    settledCacheMod.storeSettledMarkdownSnapshot(keys[i], snaps[i]);
  }
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(keys[0]), snaps[0], "访问 k0 刷新其 LRU 热度");
  settledCacheMod.storeSettledMarkdownSnapshot(keys[256], snaps[256]);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(keys[0]), snaps[0], "最近命中的 k0 必须留在 256 容量 LRU 中");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(keys[1]), null, "最久未用的 k1 必须被淘汰");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(keys[256]), snaps[256]);
});

test("2026-12-23 回归：流式长列表文件链接保持稳定 block.id 且绘制前同步注入图标", () => {
  const { instance: renderer } = makeNewRenderer();
  const engine = createIncrementalMarkdownEngine({ renderer });

  const streamDoc = [
    "执行提交/推送前核对出 4 个必须由您确认的现状差异，暂未执行 `git commit` 或 `git push`：",
    "",
    "1. **文件范围**：[managed_hooks.rs](crates/elves-harness/src/managed_hooks.rs) 与 [product-behavior.md](docs/product-standards/core/product-behavior.md)：",
    "   - CI/清单：[macos-build.yml](.github/workflows/macos-build.yml)、[release-assets.yml](.github/workflows/release-assets.yml)、[tool-manifest.json](tools/tool-manifest.json)",
    "   - 桌面壳：[desktop_updates.rs](apps/elves/src-tauri/src/desktop_updates.rs)、[lib.rs](apps/elves/src-tauri/src/lib.rs)、[macos.rs](apps/elves/src-tauri/src/macos.rs)",
    "   - 核心与隧道：[tool_runtime.rs](crates/elves-core/src/tool_runtime.rs)、[frp_tunnel.rs](crates/elves-harness/src/frp_tunnel.rs)、[zrok_tunnel.rs](crates/elves-harness/src/zrok_tunnel.rs)",
    "2. **分支现状**：当前 `main` 已领先 `origin/main` 1 个未推送提交。",
    "3. **触发方式**：[macos-build.yml](.github/workflows/macos-build.yml) 仅支持 `workflow_dispatch`。",
    "4. **提交门禁风险**：[lefthook.yml](lefthook.yml) 的 `pre-commit` 会执行格式检查。",
    "",
    "请确认以下决策后再执行：",
    "",
    "- 提交范围与分支策略确认。",
  ].join("\n");

  let introId = null;
  let listId = null;
  for (let len = 4; len <= streamDoc.length; len += 3) {
    const snap = engine.update(streamDoc.slice(0, len), { streaming: true });
    const ids = snap.blocks.map(b => b.id);
    assert.equal(new Set(ids).size, ids.length, "流式更新期间 block.id 必须唯一");
    if (snap.blocks[0]?.tokenType === "paragraph") {
      if (introId === null) {
        introId = snap.blocks[0].id;
      } else {
        assert.equal(snap.blocks[0].id, introId, "首段滑入冻结块前后须保持同一 block.id");
      }
    }
    const listBlock = snap.blocks.find(b => b.tokenType === "list");
    if (listBlock) {
      if (listId === null) {
        listId = listBlock.id;
      } else {
        assert.equal(listBlock.id, listId, "长列表流式追加与冻结时须保持同一 block.id");
      }
    }
  }

  const finalSnap = engine.update(streamDoc, { streaming: false });
  assert.ok(introId && listId, "应捕获到首段与长列表的初始 block.id");
  assert.equal(finalSnap.blocks[0]?.id, introId);
  const settledList = finalSnap.blocks.find(b => b.tokenType === "list");
  assert.equal(settledList?.id, listId, "流式收尾时长列表须保持同一 block.id");
  assert.ok(
    finalSnap.settledBlocks.some(b => b.id === listId),
    "长列表应原位进入 settledBlocks",
  );

  const crlfEngine = createIncrementalMarkdownEngine({ renderer });
  const crlfStep1 = crlfEngine.update("第一段\r\n\r\n1. [a.rs](src/a.rs)", { streaming: true });
  const crlfStep2 = crlfEngine.update("第一段\r\n\r\n1. [a.rs](src/a.rs)\r\n2. [b.rs](src/b.rs)", { streaming: false });
  assert.equal(crlfStep2.blocks[0]?.id, crlfStep1.blocks[0]?.id);
  assert.equal(crlfStep2.blocks[1]?.id, crlfStep1.blocks[1]?.id);

  const mdViewAst = parseTsxFile(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"));
  const mdTsAst = parseTsxFile(path.join(MARKDOWN_ENGINE_DIR, "markdown.ts"));
  const mdSheet = parseCss(readFileSync(path.join(MARKDOWN_ENGINE_DIR, "markdown.css"), "utf8"), {
    source: "apps/elves-workspace/src/engines/markdown/markdown.css",
  });

  // AST 校验绘制前同步布局副作用声明、零 rAF 延迟更新与 HtmlBlockView 使用 memo + useIsomorphicLayoutEffect
  const isTypeofWindowExpr = expr => {
    const cur = unwrapTsExpr(expr);
    if (cur?.type !== "UnaryExpression" || cur.operator !== "typeof") return false;
    const arg = unwrapTsExpr(cur.argument);
    return arg?.type === "Identifier" && arg.name === "window";
  };
  let isomorphicDeclValid = false;
  let htmlBlockViewNode = null;
  walkAst(mdViewAst.program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") {
      if (node.id.name === "useIsomorphicLayoutEffect") {
        const init = unwrapTsExpr(node.init);
        const testExpr = unwrapTsExpr(init?.test);
        const testLeft = unwrapTsExpr(testExpr?.left);
        const testRight = unwrapTsExpr(testExpr?.right);
        const isBrowserCheck =
          testExpr?.type === "BinaryExpression" &&
          testExpr.operator === "!==" &&
          ((isTypeofWindowExpr(testLeft) && getStaticStringValue(testRight) === "undefined") ||
            (getStaticStringValue(testLeft) === "undefined" && isTypeofWindowExpr(testRight)));
        const consequent = unwrapTsExpr(init?.consequent);
        const alternate = unwrapTsExpr(init?.alternate);
        isomorphicDeclValid =
          init?.type === "ConditionalExpression" &&
          isBrowserCheck &&
          consequent?.type === "Identifier" &&
          consequent.name === "useLayoutEffect" &&
          alternate?.type === "Identifier" &&
          alternate.name === "useEffect";
      } else if (node.id.name === "HtmlBlockView") {
        htmlBlockViewNode = node.init;
      }
    }
  });
  assert.equal(isomorphicDeclValid, true, 'MarkdownView 必须在 typeof window !== "undefined" 时选择 useLayoutEffect，否则回退 useEffect');
  assert.equal(
    hasAstNode(mdViewAst.program, n => n.type === "Literal" && n.value === "markdown-stream-update"),
    false,
    "流式提交不得延迟至下一帧 rAF",
  );
  const htmlBlockViewInit = unwrapTsExpr(htmlBlockViewNode);
  const htmlBlockViewMemoCallee = htmlBlockViewInit?.type === "CallExpression" ? getMemberPath(htmlBlockViewInit.callee) : null;
  assert.equal(htmlBlockViewMemoCallee === "memo" || htmlBlockViewMemoCallee === "React.memo", true, "HtmlBlockView 必须由 memo(...) 包裹以防无关状态重渲染");
  assert.ok(
    findCalls(htmlBlockViewInit.arguments?.[0], "useIsomorphicLayoutEffect").length > 0,
    "HtmlBlockView 须在绘制前同步调用 useIsomorphicLayoutEffect 绑定文件引用",
  );

  const hasBareUiIconClass = hasAstNode(
    mdTsAst.program,
    n => n.type === "AssignmentExpression" && n.operator === "=" && getMemberPath(n.left) === "node.className" && getStaticStringValue(n.right) === "ui-icon",
  );
  assert.equal(hasBareUiIconClass, true, "图标本体不得带外边距类");

  assert.equal(mdSheet.hasDeclaration(".markdown a.message-file-reference", "font-weight", "600"), true, "显式文件链接须恢复 600 字重");
  assert.equal(
    mdSheet.hasDeclaration(".markdown a.message-file-reference.message-file-reference--implicit", "display", "inline"),
    true,
    "隐式文件链接须保持 inline 自然折行",
  );
  assert.equal(
    mdSheet.findRules(':root[data-has-background="true"] .markdown a.message-file-reference.message-file-reference--code').length > 0,
    true,
    "背景图模式下须保留代码文件链接对比度规则",
  );
});

test("2026-12-23 回归：流式块内媒体原位保留、1.6 线宽单源芯片图标、基线 CSS 补齐与展开态思考按需缓释", async () => {
  const ssr = await getMarkdownSsr();
  try {
    const [mdViewMod, pacerStoreMod, { ATOM_ICON_PATHS }] = await Promise.all([
      ssr.ssrLoadModule("/src/engines/markdown/MarkdownView.tsx"),
      ssr.ssrLoadModule("/src/stores/streamPacerStore.ts"),
      import("../assets/harness/features/composer/atom-icon-paths.js"),
    ]);
    const mdViewAst = parseTsxFile(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"));
    const mdSheet = parseCss(readFileSync(path.join(MARKDOWN_ENGINE_DIR, "markdown.css"), "utf8"), {
      source: "apps/elves-workspace/src/engines/markdown/markdown.css",
    });
    const wsSheet = loadUiStylesheet("app-workspace");
    const staticQuotesAst = parseTsxFile(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/StaticUserQuotesBar.tsx"));
    const toolOutputViewsAst = parseTsxFile(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/ToolOutputViews.tsx"));

    // 1) 行内芯片图标 100% 与 prosemirror-prompt.js 单源对齐（1.6 线宽 + OPT-011 方案 F 对话气泡双引号 + 方案 J 双层技能卡），实测运行 createInlineChipSvgIcon
    const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const recordedAttrs = new Map();
    const makeMiniEl = tag => ({
      tag,
      dataset: {},
      setAttribute(k, v) {
        recordedAttrs.set(`${tag}:${k}`, v);
      },
      append() {},
      appendChild() {},
      innerHTML: "",
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: {
        createElement: makeMiniEl,
        createElementNS: (_ns, tag) => makeMiniEl(tag),
        addEventListener() {},
        querySelectorAll: () => [],
      },
    });
    try {
      mdViewMod.createInlineChipSvgIcon("skill", "inline-skill-icon", ["skillIcon", "skill"]);
    } finally {
      if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
      else delete globalThis.document;
    }
    assert.equal(recordedAttrs.get("svg:stroke-width"), "1.6", "MarkdownView 行内芯片图标线宽须统一为 1.6");
    assert.notEqual(recordedAttrs.get("svg:stroke-width"), "1.8", "不得残留旧版 1.8 线宽芯片图标");
    for (const key of ["skillCard", "folderClosed", "document", "fileChange", "code", "quote"]) {
      assert.ok(ATOM_ICON_PATHS[key], `prosemirror-prompt.js 应定义 ${key} 路径`);
      assert.equal(mdViewMod.INLINE_CHIP_SVG_PATHS[key], ATOM_ICON_PATHS[key], `MarkdownView INLINE_CHIP_SVG_PATHS.${key} 须与编辑框路径逐字一致`);
    }
    assert.equal(findCalls(staticQuotesAst.program, "useLayoutEffect").length, 0, "StaticUserQuotesBar 不得再对气泡重复执行 useLayoutEffect 图标注入");

    // 2) 流式块内媒体原位保留：导出 reconcileHtmlBlockPreservingMedia 且 HtmlBlockView 渲染受控 dangerouslySetInnerHTML 并调用原位对账
    assert.equal(typeof mdViewMod.reconcileHtmlBlockPreservingMedia, "function", "MarkdownView 必须导出 reconcileHtmlBlockPreservingMedia");
    let htmlBlockViewNode = null;
    walkAst(mdViewAst.program, node => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "HtmlBlockView") {
        htmlBlockViewNode = node.init;
      }
    });
    assert.ok(htmlBlockViewNode, "MarkdownView 必须定义 HtmlBlockView");
    assert.equal(
      findJsxOpenings(htmlBlockViewNode).some(opening => Boolean(getJsxAttr(opening, "dangerouslySetInnerHTML"))),
      true,
      "HtmlBlockView 必须通过 dangerouslySetInnerHTML 渲染净化后 HTML",
    );
    assert.ok(
      findCalls(htmlBlockViewNode, "reconcileHtmlBlockPreservingMedia").length > 0,
      "HtmlBlockView 必须调用 reconcileHtmlBlockPreservingMedia 原位对账",
    );

    // 3) markdown.css 与 workspace-app.css 补齐基线 6072e9be6 表格列对齐、任务复选框、附件/重试占位与用户气泡芯片规则
    assert.equal(mdSheet.hasDeclaration('.markdown th[align="center"], .markdown td[align="center"]', "text-align", "center"), true);
    assert.equal(mdSheet.hasDeclaration('.markdown th[align="right"], .markdown td[align="right"]', "text-align", "right"), true);
    assert.equal(mdSheet.hasDeclaration('.markdown input[type="checkbox"]', "accent-color", "var(--accent-solid)"), true);
    assert.equal(mdSheet.hasDeclaration(".attachment-placeholder", "display", "block"), true);
    assert.equal(mdSheet.hasDeclaration(".attachment-placeholder", "font-size", "0.85714rem"), true);
    assert.equal(mdSheet.hasDeclaration(".image-load-retry", "cursor", "pointer"), true);
    assert.equal(wsSheet.hasDeclaration(".user-bubble .message-inline-quote", "background", /7%,\s*transparent/), true);
    assert.equal(wsSheet.hasDeclaration(".user-bubble .message-inline-quote", "border-color", /16%,\s*transparent/), true);
    for (const sel of [".inline-file", ".message-file-mention", ".markdown a.message-file-mention"]) {
      assert.equal(
        wsSheet
          .findRules(sel)
          .some(rule => rule.media.length === 0 && rule.declarations.some(d => d.prop === "max-width" && d.value === "min(200px, calc(100vw - 84px))")),
        true,
        `${sel} 桌面端 max-width 须为 min(200px, calc(100vw - 84px))`,
      );
    }
    assert.equal(
      wsSheet.hasDeclaration(".message-inline-quote", "max-width", "min(140px, calc(100vw - 84px))", {
        media: /max-width:\s*760px/,
      }),
      true,
      "手机端 .message-inline-quote max-width 须为 min(140px, calc(100vw - 84px))",
    );
    assert.equal(wsSheet.findRules('.message-skill[data-skill-unresolved="true"]').length > 0, true);

    // 4) 展开态思考流按需接入 useOnDemandStreamPacedText（实测阶段 1 返工 F3：挂载有字即一次全显打底，空挂载平滑出字）
    assert.equal(typeof pacerStoreMod.useOnDemandStreamPacedText, "function", "streamPacerStore 必须导出 useOnDemandStreamPacedText");
    assert.equal(
      pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: true, fullTextLength: 12 }),
      "seed_existing",
      "挂载时已有字应返回 seed_existing 打底全显",
    );
    assert.equal(pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: true, fullTextLength: 0 }), "skip_empty_mount", "空挂载不得种入空条目");
    assert.equal(
      pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: true, fullTextLength: 12, seedIfNewOverride: false }),
      "pace_normal",
      "显式禁用打底时走正常出字",
    );
    assert.equal(
      pacerStoreMod.shouldSeedStreamPacerOnSync({
        action: "seed_existing",
        tracked: false,
        everDisplayedForKey: false,
        currentDisplayedLength: 5,
      }),
      true,
      "seed_existing 必须返回 true 以一次全显已有正文",
    );
    assert.equal(
      pacerStoreMod.shouldSeedStreamPacerOnSync({
        action: "pace_normal",
        tracked: false,
        everDisplayedForKey: true,
        currentDisplayedLength: -1,
      }),
      true,
      "已展示过正文的条目在进度被清空后必须续接打底防清空重打",
    );
    assert.equal(
      pacerStoreMod.shouldSeedStreamPacerOnSync({
        action: "pace_normal",
        tracked: false,
        everDisplayedForKey: false,
        currentDisplayedLength: -1,
      }),
      false,
      "全新流式条目不得跳过平滑出字",
    );
    assert.ok(findCalls(toolOutputViewsAst.program, "useOnDemandStreamPacedText").length > 0, "ToolOutputViews 必须调用 useOnDemandStreamPacedText");
  } finally {
    await closeMarkdownSsr();
  }
});

test("2026-12-29 回归：用户气泡 .markdown 恢复 white-space: pre-wrap 并精确剔除块级标签间排版换行，保留连续空格且不复发多余空行", () => {
  const mdCssSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "markdown.css"), "utf8");
  const mdSheet = parseCss(mdCssSrc, { source: "apps/elves-workspace/src/engines/markdown/markdown.css" });
  const paneAst = parseTsxFile(path.join(WORKSPACE_SRC_DIR, "workspace/conversation/ConversationPane.tsx"));

  assert.equal(
    mdSheet.hasDeclaration(".user-bubble .markdown", "white-space", "pre-wrap"),
    true,
    "markdown.css 须声明 .user-bubble .markdown { white-space: pre-wrap; } 以保留用户输入的连续普通空格",
  );
  assert.match(mdCssSrc, /\/\*[\s\S]*?stripUserMessageInterBlockNewlines[\s\S]*?\*\//, "markdown.css 注释须交叉引用块间换行剔除约束");
  assert.equal(
    paneAst.comments.some(c => paneAst.sourceText.slice(c.start, c.end).includes("stripUserMessageInterBlockNewlines")),
    true,
    "ConversationPane.tsx 注释须交叉引用块间换行剔除约束",
  );

  // 1) 边界工具单测：仅剔除 <pre>/<code> 外紧邻块级标签的纯换行段，保留空格、属性内 `>` 与代码内换行
  assert.equal(
    stripUserMessageInterBlockNewlines("<p>a    b</p>\r\n<ul>\n<li>c  <ul>\n<li>d</li>\n</ul>\n</li>\n</ul>\n"),
    "<p>a    b</p><ul><li>c  <ul><li>d</li></ul></li></ul>",
  );
  assert.equal(
    stripUserMessageInterBlockNewlines("<div><pre><code>line1\n\nline2    end\n</code></pre></div>\n<p>after</p>\n"),
    "<div><pre><code>line1\n\nline2    end\n</code></pre></div><p>after</p>",
  );
  assert.equal(stripUserMessageInterBlockNewlines("<p>x    <code>a\nb\n</code>    y</p>\n"), "<p>x    <code>a\nb\n</code>    y</p>");
  assert.equal(
    stripUserMessageInterBlockNewlines('<p><a href="https://example.com" title="a>b">link</a></p>\n<p>next</p>\n'),
    '<p><a href="https://example.com" title="a>b">link</a></p><p>next</p>',
  );
  assert.equal(stripUserMessageInterBlockNewlines("<p>a    \n    b</p>\n"), "<p>a    \n    b</p>");
  assert.equal(stripUserMessageInterBlockNewlines("<span>x</span>\n<span>y</span>"), "<span>x</span>\n<span>y</span>");

  // 2) 用户消息全量与增量渲染：连续 0x20 空格与单回车 <br> 完整保留，块标签间排版 `\n` 全部剔除，无 NBSP 替换
  const { createDOMPurify } = createCapturingDOMPurify();
  const renderer = createMarkdownRenderer({ Marked, Renderer, marked, createDOMPurify });
  const userSample = [
    "ScAiEditAgentUtil 字段后面的注释对齐显示 如",
    "xxx       // xxx",
    "xx         // xx",
    "",
    "- 顶层    项",
    "  - 子项    一",
    "    - 孙项    二",
    "- [x] 完成    任务",
    "",
    "> 引用    行一",
    "> 引用    行二",
    ">",
    "> - 引用列表    项",
    "",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| a    b | c    d |",
    "",
    "# 标题    一",
    "",
    "---",
    "",
    "行内 `foo    bar` 保留",
    "",
    "```js",
    "const a    = 1;",
    "",
    "const b      = 2;",
    "```",
  ].join("\n");

  const userHtml = renderer.markdown(userSample, [], { userMessage: true });
  assert.equal(userHtml.includes("\u00a0"), false, "不得将普通空格替换为 NBSP");
  assert.match(userHtml, /xxx       \/\/ xxx<br>xx         \/\/ xx/, "截图原句 7/9 个连续空格与单回车 <br> 必须原样保留");
  assert.match(userHtml, /<li>顶层    项<ul><li>子项    一<ul><li>孙项    二<\/li><\/ul><\/li><\/ul><\/li>/, "嵌套列表须保留连续空格且剔除标签间换行");
  assert.match(userHtml, /完成    任务<\/li>/, "任务列表须保留连续空格");
  assert.match(userHtml, /<blockquote><p>引用    行一<br>引用    行二<\/p><ul><li>引用列表    项<\/li><\/ul><\/blockquote>/, "引用及内部列表须剔除块间换行");
  assert.match(
    userHtml,
    /<div class="table-scroll"><table><thead><tr><th>列一<\/th><th>列二<\/th><\/tr><\/thead><tbody><tr><td>a    b<\/td><td>c    d<\/td><\/tr><\/tbody><\/table><\/div>/,
    "表格须保留单元格连续空格且无块间换行",
  );
  assert.match(userHtml, /<code>foo    bar<\/code>/, "行内代码须保留连续空格");
  assert.match(userHtml, /<pre><code>const a    = 1;\n\nconst b      = 2;\n<\/code><\/pre><\/div>/, "围栏代码块内部空行与缩进空格必须原样保留");

  // 除去 <pre>...</pre> 后不应残留任何纯块间换行
  const userWithoutPre = userHtml.replace(/<pre>[\s\S]*?<\/pre>/gu, "");
  assert.equal(userWithoutPre.includes("\n"), false, "userMessage 输出在 <pre> 之外不应残留任何排版换行符");

  // 3) 增量引擎 userMessage 输出（含 TablePrefix 紧凑模式与 markdownBlocks）与全量 markdown() 一致
  const userTable = "| 列一 | 列二 |\n| --- | --- |\n| a    b | c    d |\n| e      f | g |";
  const fullTableHtml = renderer.markdown(userTable, [], { userMessage: true });
  const incTableEngine = createIncrementalMarkdownEngine({ renderer, userMessage: true });
  const incTableSnap = incTableEngine.update(userTable, { streaming: false });
  assert.equal(incTableSnap.blocks.length, 1);
  assert.equal(incTableSnap.blocks[0].rawHtml, fullTableHtml, "TablePrefix 紧凑模式在 userMessage 下须与全量渲染逐字节一致");
  assert.equal(incTableSnap.blocks[0].rawHtml.includes("\n"), false, "TablePrefix userMessage 输出不得含排版换行");
  const blocksPlan = renderer.markdownBlocks(userSample, [], { userMessage: true });
  assert.equal(blocksPlan.blocks.map(b => b.renderHtml()).join(""), userHtml, "markdownBlocks(userMessage: true) 须与 markdown() 逐字节一致");

  // 4) 转义后的原始 HTML 多行文本（含用户粘贴）仍保留换行和连续空格
  const rawHtmlText = "<div>\nfoo    bar\n</div>";
  const escapedUserHtml = renderer.markdown(rawHtmlText, [], { userMessage: true });
  assert.match(escapedUserHtml, /&lt;div&gt;\nfoo    bar\n&lt;\/div&gt;/, "用户粘贴的原始 HTML 文本换行与连续空格应保留");

  // 5) 非 userMessage（助手正文 / 文件预览）不受影响，继续保留 marked 原生块间换行
  const assistantHtml = renderer.markdown("- a\n- b\n\n| x | y |\n| - | - |\n| 1 | 2 |", [], { userMessage: false });
  assert.match(assistantHtml, /<ul>\n<li>a<\/li>\n<li>b<\/li>\n<\/ul>\n/, "助手正文列表应保持既有输出不变");
  assert.match(assistantHtml, /<table>\n<thead>\n/, "助手正文表格应保持既有输出不变");
  const assistantIncEngine = createIncrementalMarkdownEngine({ renderer, userMessage: false });
  const assistantIncTable = assistantIncEngine.update(userTable, { streaming: false });
  assert.match(assistantIncTable.blocks[0].rawHtml, /<table>\n<thead>\n/, "TablePrefix 在助手消息下应保持既有换行不变");
  const fileDocHtml = renderer.markdown("- a\n- b", [], { userMessage: true, fileDocument: true });
  assert.match(fileDocHtml, /<ul>\n<li>a<\/li>\n<li>b<\/li>\n<\/ul>\n/, "fileDocument 模式不得触发 userMessage 换行剔除");
});

test("阶段 1（1-2）：长列表逐项冻结、仅重算最后一项，以及紧列表转松散列表逐字节一致", () => {
  const oneShot = makeNewRenderer();

  // 1) 60 项三层嵌套列表：流式追加时已完成顶层项进入 settledBlocks 且严格 === 复用，累计分词字符数大幅下降
  const longListDoc =
    "全部要点如下：\n\n" +
    Array.from(
      { length: 60 },
      (_, i) =>
        `- 第 ${i + 1} 项：检查 \`scrollAnchor.ts\` 的 **第 ${i} 处** 写入，说明它在什么条件下触发\n  - 子项 A：触发时机是尺寸变化回调\n    - 子项 B：影响范围是正文滚动位置`,
    ).join("\n") +
    "\n\n完毕。\n";

  const chunks = chunkStringFixed(longListDoc, 50);
  const engine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
  let naiveLexed = 0;
  let acc = "";
  let firstSettledListItem = null;
  let listItemReuseChecks = 0;
  let sawMidstreamSettledListItems = 0;

  for (const chunk of chunks) {
    acc += chunk;
    naiveLexed += acc.length;
    const snap = engine.update(acc, { streaming: true });
    const settledListItems = snap.settledBlocks.filter(b => b.tokenType === "list");
    if (settledListItems.length > sawMidstreamSettledListItems) {
      sawMidstreamSettledListItems = settledListItems.length;
    }
    if (settledListItems.length > 0) {
      if (!firstSettledListItem) {
        firstSettledListItem = settledListItems[0];
      } else {
        assert.strictEqual(settledListItems[0], firstSettledListItem, "已完成顶层列表项必须严格 === 复用");
        listItemReuseChecks += 1;
      }
    }
  }

  const finalSnap = engine.update(longListDoc, { streaming: false });
  const finalListHtml = stripHighlightAndBucketSpans(renderDocumentHtml(finalSnap));
  assert.strictEqual(finalListHtml, oneShot.instance.markdown(longListDoc, [], {}), "长列表最终去壳 HTML 须与一次性解析逐字节一致");
  assert.ok(sawMidstreamSettledListItems >= 50, `60 项长列表流式期间应逐项冻结至少 50 项，实际=${sawMidstreamSettledListItems}`);
  assert.ok(listItemReuseChecks >= 50, `已完成列表项应高频 === 复用，实际=${listItemReuseChecks}`);
  assert.ok(
    finalSnap.stats.totalLexedChars < naiveLexed * 0.15,
    `长列表逐项解析累计分词应低于全量重算的 15%：naive=${naiveLexed}, incremental=${finalSnap.stats.totalLexedChars}`,
  );

  // 验证各列表项块的 html 与整页重载（fullReparse）完全一致
  const reloadedEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
  const reloadedSnap = reloadedEngine.update(longListDoc, { streaming: false });
  assert.equal(finalSnap.blocks.length, reloadedSnap.blocks.length, "流式收尾与整页重载的块数量必须一致");
  for (let i = 0; i < finalSnap.blocks.length; i++) {
    assert.strictEqual(finalSnap.blocks[i].html, reloadedSnap.blocks[i].html, `第 ${i} 块 html 须与整页重载一致`);
  }

  // 2) 紧列表转松散列表（项间空行、项内空行、有序列表自定义起始号、任务列表、嵌套松散列表、围栏代码与分隔线打断）逐字符校验
  const trickyListDocs = [
    ["项间空行补段落标签", "- 第一项\n  - 子项\n- 第二项\n\n- 第三项\n- 第四项\n\n完毕。\n"],
    ["后项内部空行补段落标签", "- 第一项\n- 第二项一段\n\n  第二项二段\n- 第三项\n\n完毕。\n"],
    ["有序列表自定义起始号转松散", "5. 五\n6. 六\n\n7. 七\n\n结束。\n"],
    ["有序列表空行后数字渐入", "1. 一\n\n2. 二\n\n结束。\n"],
    ["有序括号分隔符转松散", "1) 甲\n2) 乙\n\n3) 丙\n"],
    ["任务列表转松散", "- [x] 完成\n- [ ] 待办\n\n- [x] 第三\n"],
    ["嵌套松散列表不改变外层紧列表", "- 外一\n  - 内一\n\n  - 内二\n- 外二\n"],
    ["列表项内含空行的围栏代码块", "- 项一\n  ```js\n  const a = 1;\n\n  const b = 2;\n  ```\n- 项二\n"],
    ["分隔线打断列表", "- 项一\n- - -\n\n后文\n"],
    ["不同标记列表紧邻", "- 无序一\n- 无序二\n+ 新无序\n1. 有序一\n2. 有序二\n"],
  ];

  for (const [label, doc] of trickyListDocs) {
    const stepEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
    let text = "";
    const firstItemIds = [];
    for (let i = 0; i < doc.length; i++) {
      text += doc[i];
      const snap = stepEngine.update(text, { streaming: true });
      const actual = stripHighlightAndBucketSpans(renderDocumentHtml(snap));
      const stabilized = stabilizeStreamingMarkdown(text);
      assert.strictEqual(
        actual,
        oneShot.instance.markdown(stabilized, [], {}),
        `1-2 逐字不一致 [${label} | step ${i + 1}/${doc.length} | tail=${JSON.stringify(text.slice(-12))}]`,
      );
      const firstListBlock = snap.blocks.find(b => b.tokenType === "list");
      if (firstListBlock) firstItemIds.push(firstListBlock.id);
    }
    const endSnap = stepEngine.update(doc, { streaming: false });
    const endHtml = stripHighlightAndBucketSpans(renderDocumentHtml(endSnap));
    assert.strictEqual(endHtml, oneShot.instance.markdown(doc, [], {}), `1-2 终态不一致 [${label}]`);
    assert.equal(new Set(firstItemIds).size, 1, `[${label}] 首项在紧转松与收尾期间应保持稳定 block.id`);
  }

  // 验证有序列表 5/6/7 的渲染 html 携带正确 start 属性与间距工具类
  const orderedEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
  const orderedSnap = orderedEngine.update("5. 五\n6. 六\n\n7. 七\n", { streaming: false });
  const orderedListBlocks = orderedSnap.blocks.filter(b => b.tokenType === "list");
  assert.equal(orderedListBlocks.length, 3);
  assert.match(orderedListBlocks[0].html, /^<ol start="5" class="mb-0">/);
  assert.match(orderedListBlocks[1].html, /^<ol start="6" class="my-0">/);
  assert.match(orderedListBlocks[2].html, /^<ol start="7" class="mt-0">/);
});

test("阶段 1 返工（F1 / F2 / F7）：流式增量补丁不断渐显、播完拆包、切回不重淡，以及表格后接正文流式结束补跑路径校验", async () => {
  const executable = await findHeadlessBrowserExecutable();
  assert.ok(executable, "必须存在 Chromium/Edge 浏览器以运行真实 DOM 回归测试");

  const virtualEntryId = "\0virtual:phase1-md-rework-entry.tsx";
  const virtualEntryCode = `
import "@/styles/motion-conversation.css";
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownView } from "@/engines/markdown/MarkdownView";
import {
  applyStreamMountFade,
  captureRetiredStreamFade,
  createStreamFadeLedger,
  patchStreamingHtml,
  recordRetiredStreamFade,
  seedStreamAtomicRawHtml,
} from "@/engines/markdown/streamFadePatch";

function F7TableHarness() {
  const [text, setText] = useState("开始说明");
  const [streaming, setStreaming] = useState(true);
  const [slotActive, setSlotActive] = useState(true);
  const [viewKey, setViewKey] = useState(0);
  const [probedPaths, setProbedPaths] = useState<string[]>([]);
  const [openedFiles, setOpenedFiles] = useState<string[]>([]);

  const prober = useMemo(
    () => ({
      canVerifyPaths: () => true,
      isOwnerReady: () => true,
      getOwnerKey: () => "owner:f7",
      ownsKey: (k: string | null) => k === "owner:f7",
      peekPathExists: () => null,
      probePaths: async (paths: readonly string[]) => {
        setProbedPaths(prev => [...prev, ...paths]);
        return new Map(paths.map(p => [p, true]));
      },
    }),
    [],
  );

  (window as any).__mdRework = {
    resetView: (nextText: string, nextStreaming: boolean) => {
      setViewKey(k => k + 1);
      setText(nextText);
      setStreaming(nextStreaming);
      setSlotActive(true);
      setProbedPaths([]);
      setOpenedFiles([]);
    },
    setState: (nextText: string, nextStreaming: boolean, nextSlotActive = true) => {
      setText(nextText);
      setStreaming(nextStreaming);
      setSlotActive(nextSlotActive);
    },
    getLogs: () => ({ probedPaths, openedFiles }),
    runPatchUnit: () => {
      const host = document.createElement("div");
      host.innerHTML = '<ul class="mb-0"><li>前半段 <a class="local-file-reference message-file-reference" data-local-file-path="src/a.ts" href="#project-file">a.ts</a> 尾*</li></ul>';
      document.body.appendChild(host);
      seedStreamAtomicRawHtml(host);
      const origUl = host.querySelector("ul")!;
      const origLink = host.querySelector("a")!;
      // 模拟 bindLocalFileReferences 插入的图标与标记
      const icon = document.createElement("span");
      icon.className = "ui-icon";
      origLink.prepend(icon);

      // 1) 第一次增量：外层 class 变 my-0，句尾 * 被裁并闭合为 <strong>强调</strong>，已有 <a> 保持同一节点
      patchStreamingHtml(
        host,
        '<ul class="my-0"><li>前半段 <a class="local-file-reference message-file-reference" data-local-file-path="src/a.ts" href="#project-file">a.ts</a> 尾<strong>强调</strong></li></ul>',
        true,
      );
      const sameUlAfterClassChange = host.querySelector("ul") === origUl;
      const classUpdated = host.querySelector("ul")?.className === "my-0";
      const sameLinkAfterEnhance = host.querySelector("a") === origLink && Boolean(origLink.querySelector(".ui-icon"));
      const strongFade = host.querySelector("strong .stream-token-fade");
      const strongFadedText = strongFade?.textContent ?? "";

      // 2) 再追加尾部纯文本：已有 strong 内的渐显包裹层保持同一 DOM 节点不断动画
      patchStreamingHtml(
        host,
        '<ul class="my-0"><li>前半段 <a class="local-file-reference message-file-reference" data-local-file-path="src/a.ts" href="#project-file">a.ts</a> 尾<strong>强调</strong>继续</li></ul>',
        true,
      );
      const strongFadePreserved = host.querySelector("strong .stream-token-fade") === strongFade;

      // 3) 代码块 <pre> 跳过渐显，不生成 .stream-token-fade
      patchStreamingHtml(
        host,
        '<ul class="my-0"><li>前半段 <a class="local-file-reference message-file-reference" data-local-file-path="src/a.ts" href="#project-file">a.ts</a> 尾<strong>强调</strong>继续<pre><code>const x = 1;</code></pre></li></ul>',
        true,
      );
      const preFadeCount = host.querySelectorAll("pre .stream-token-fade").length;

      // 4) animationend / animationcancel 拆包还原纯文本
      const spansBeforeEnd = [...host.querySelectorAll<HTMLElement>(".stream-token-fade")];
      if (spansBeforeEnd[0]) {
        const ev = new Event("animationend", { bubbles: true }) as AnimationEvent;
        Object.defineProperty(ev, "animationName", { value: "stream-token-fade-in" });
        spansBeforeEnd[0].dispatchEvent(ev);
      }
      if (spansBeforeEnd[1]) {
        const ev = new Event("animationcancel", { bubbles: true }) as AnimationEvent;
        Object.defineProperty(ev, "animationName", { value: "stream-token-fade-in" });
        spansBeforeEnd[1].dispatchEvent(ev);
      }
      const remainingFadeSpans = host.querySelectorAll(".stream-token-fade").length;
      const finalText = host.textContent ?? "";

      // 5) 跨组件接力：旧块里已全显文字不重淡，仍在播文字按 elapsedMs 续播，末尾新字正常淡入
      const oldHost = document.createElement("div");
      oldHost.innerHTML = '<p>已全显内容<span class="stream-token-fade">在播中</span></p>';
      document.body.appendChild(oldHost);
      const fadingSpan = oldHost.querySelector<HTMLElement>(".stream-token-fade")!;
      fadingSpan.getAnimations = () => [{ currentTime: 120 } as unknown as Animation];
      const ledger = createStreamFadeLedger();
      recordRetiredStreamFade(ledger, captureRetiredStreamFade(oldHost));
      const newHost = document.createElement("div");
      newHost.innerHTML = "<p>已全显内容在播中新增字</p>";
      document.body.appendChild(newHost);
      const handoffConsumed = applyStreamMountFade(newHost, true, ledger);
      const handoffSpans = [...newHost.querySelectorAll<HTMLElement>(".stream-token-fade")].map(s => ({
        text: s.textContent,
        delay: s.style.getPropertyValue("--stream-fade-delay"),
      }));

      // 6) 验收修复 Carbon #2：含普通 HTML 注释（<!-- note -->）时，注释后已显示文本不得被拆掉重淡
      const commentHost = document.createElement("div");
      commentHost.innerHTML = "<p>前文<!-- note -->已显示后文</p>";
      document.body.appendChild(commentHost);
      patchStreamingHtml(commentHost, "<p>前文<!-- note -->已显示后文新增1</p>", true);
      patchStreamingHtml(commentHost, "<p>前文<!-- note -->已显示后文新增1新增2</p>", true);
      const commentFadeTexts = [...commentHost.querySelectorAll<HTMLElement>(".stream-token-fade")].map(s => s.textContent ?? "");

      // 7) 验收修复 Carbon #7：紧列表项含行内元素转松散列表包 <p> 时，已显示后半截文字不得重新包 .stream-token-fade 重淡
      const looseHost = document.createElement("div");
      looseHost.innerHTML = "<ul><li><code>foo</code> 已显示尾文</li></ul>";
      document.body.appendChild(looseHost);
      patchStreamingHtml(looseHost, "<ul><li><p><code>foo</code> 已显示尾文</p></li></ul>", true);
      const looseFadeTexts = [...looseHost.querySelectorAll<HTMLElement>(".stream-token-fade")].map(s => s.textContent ?? "");

      host.remove();
      oldHost.remove();
      newHost.remove();
      commentHost.remove();
      looseHost.remove();
      return {
        sameUlAfterClassChange,
        classUpdated,
        sameLinkAfterEnhance,
        strongFadedText,
        strongFadePreserved,
        preFadeCount,
        remainingFadeSpans,
        finalText,
        handoffConsumed,
        handoffSpans,
        commentFadeTexts,
        looseFadeTexts,
      };
    },
  };

  return (
    <div id="keepalive-slot" data-keepalive-active={slotActive ? "true" : "false"} hidden={!slotActive}>
      <MarkdownView
        key={viewKey}
        text={text}
        streaming={streaming}
        verifyImplicitFileRefs
        implicitFileRefProber={prober}
        onOpenFileLink={p => setOpenedFiles(prev => [...prev, p])}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<F7TableHarness />);
`;

  const routes = await buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "phase1-md-rework-fixture",
    virtualEntryId,
    virtualEntryCode,
    entryFileName: "md-rework.js",
    cssFileName: "md-rework.css",
    htmlRoute: "/__md-rework.html",
  });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    respondVirtualFixtureRoute(res, routes, pathname);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser = null;
  let cdp = null;
  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-md-rework-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `${baseUrl}/__md-rework.html` });
    await waitForPageCondition(cdp, "Boolean(window.__mdRework)", { timeoutMs: 10000 });

    // A. 验证 F1/F2 streamFadePatch 核心 DOM 不变量
    const patchRes = await cdp.eval("window.__mdRework.runPatchUnit()");
    assert.equal(patchRes.sameUlAfterClassChange, true, "外层 class 变化（mb-0 -> my-0）必须就地改属性，不换元素");
    assert.equal(patchRes.classUpdated, true);
    assert.equal(patchRes.sameLinkAfterEnhance, true, "首帧已登记并增强的原子链接在增量补丁期间不得重建");
    assert.equal(patchRes.strongFadedText, "强调", "句尾 * 裁掉后新闭合的 strong 仅淡入新增正文");
    assert.equal(patchRes.strongFadePreserved, true, "后续追加文字不得打断前序正在播放的 .stream-token-fade");
    assert.equal(patchRes.preFadeCount, 0, "代码块 <pre> 内不得包裹 .stream-token-fade");
    assert.equal(patchRes.remainingFadeSpans, 0, "animationend / animationcancel 必须将 .stream-token-fade 拆回裸文本");
    assert.equal(patchRes.finalText, "前半段 a.ts 尾强调继续const x = 1;");
    assert.equal(patchRes.handoffConsumed, true, "跨组件接力应命中前任快照");
    assert.deepEqual(
      patchRes.handoffSpans,
      [
        { text: "在播中", delay: "-120ms" },
        { text: "新增字", delay: "" },
      ],
      "跨组件接力时已全显内容保持裸文本，在播字按 elapsedMs 续播，新增尾字正常淡入",
    );
    assert.deepEqual(patchRes.commentFadeTexts, ["新增1", "新增2"], "含 HTML 注释的流式段落追加文字时，注释后的已显示文本不得被拆掉重淡（Carbon #2）");
    assert.deepEqual(patchRes.looseFadeTexts, [], "紧列表含行内元素转松散列表包 <p> 时，已全显后半截文字不得重淡（Carbon #7）");

    // B. 验证 F2 保活槽切走拆包、切回第一帧积压字 0 淡入、下一帧新字恢复渐显
    await cdp.eval(`window.__mdRework.setState("开始说明，追加第一批文字。", true, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll('#keepalive-slot .stream-token-fade').length > 0`, { timeoutMs: 5000 });
    const fadesBeforeHide = await cdp.eval(`document.querySelectorAll('#keepalive-slot .stream-token-fade').length`);
    assert.ok(fadesBeforeHide > 0, "前台流式追加应产生渐显包裹层");
    await cdp.eval(`window.__mdRework.setState("开始说明，追加第一批文字。", true, false)`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#keepalive-slot')?.getAttribute('data-keepalive-active') === 'false' && document.querySelectorAll('#keepalive-slot .stream-token-fade').length === 0`,
      { timeoutMs: 5000 },
    );
    const fadesWhileHidden = await cdp.eval(`document.querySelectorAll('#keepalive-slot .stream-token-fade').length`);
    assert.equal(fadesWhileHidden, 0, "切入后台保活槽时必须立即拆掉残留渐显包裹层");
    await cdp.eval(`window.__mdRework.setState("开始说明，追加第一批文字。\\n\\n后台期间积压的一大段新文字内容。", true, true)`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#keepalive-slot')?.getAttribute('data-keepalive-active') === 'true' && (document.querySelector('#keepalive-slot')?.textContent || '').includes('后台期间积压的一大段新文字内容。')`,
      { timeoutMs: 5000 },
    );
    await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`);
    const fadesOnReturnFirstFrame = await cdp.eval(`document.querySelectorAll('#keepalive-slot .stream-token-fade').length`);
    assert.equal(fadesOnReturnFirstFrame, 0, "切回第一帧积压文字必须直接全显不淡入");
    await cdp.eval(`window.__mdRework.setState("开始说明，追加第一批文字。\\n\\n后台期间积压的一大段新文字内容。随后新字", true, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll('#keepalive-slot .stream-token-fade').length > 0`, { timeoutMs: 5000 });
    const fadesOnNextFrame = await cdp.eval(`document.querySelectorAll('#keepalive-slot .stream-token-fade').length`);
    assert.ok(fadesOnNextFrame > 0, "切回后的下一帧新到达文字必须恢复渐显");

    // C. 验证 F7：严格流式追加进入 TableBlockView，表格后面还有正文使表格进入 settledBlocks（streamingActive=false 但 fadeActive=true），
    //    流式结束（fadeActive=false）后必须补校验表格内路径并升级为可点击 <a>。
    const p0 = "下面的表里有文件路径：";
    const p1 = `${p0}\n\n| 文件 | 说明 |\n| --- | --- |\n`;
    const p2 = `${p1}| \`apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx\` | 虚拟列表 |\n`;
    const p3 = `${p2}| [scrollAnchor.ts](apps/elves-workspace/src/engines/virtual/scrollAnchor.ts) | 状态机 |\n`;
    const p4 = `${p3}\n表格后面还有正文，提到 \`apps/elves-workspace/src/engines/virtual/scrollAnchor.ts:406\` 这一行。\n\n收尾段落。`;
    await cdp.eval(`window.__mdRework.resetView(${JSON.stringify(p0)}, true)`);
    await waitForPageCondition(
      cdp,
      `(document.querySelector('#keepalive-slot')?.textContent || '').includes('下面的表里有文件路径：') && !document.querySelector('#keepalive-slot table')`,
      { timeoutMs: 5000 },
    );
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(p1)}, true, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll('#keepalive-slot table thead th').length === 2`, { timeoutMs: 5000 });
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(p2)}, true, true)`);
    await waitForPageCondition(
      cdp,
      `document.querySelectorAll('#keepalive-slot table tbody tr').length >= 1 && (document.querySelector('#keepalive-slot table tbody')?.textContent || '').includes('VirtualizedTranscript.tsx')`,
      { timeoutMs: 5000 },
    );
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(p3)}, true, true)`);
    await waitForPageCondition(
      cdp,
      `document.querySelectorAll('#keepalive-slot table tbody tr').length >= 2 && document.querySelectorAll('#keepalive-slot table tr[data-streaming-active-block="true"]').length >= 1`,
      { timeoutMs: 5000 },
    );
    const tableActiveRowsMidStream = await cdp.eval(`document.querySelectorAll('#keepalive-slot table tr[data-streaming-active-block="true"]').length`);
    assert.ok(tableActiveRowsMidStream >= 1, "流式追加表格必须命中 TableBlockView 且行带 data-streaming-active-block");
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(p4)}, true, true)`);
    await waitForPageCondition(cdp, `(document.querySelector('#keepalive-slot')?.textContent || '').includes('收尾段落。')`, { timeoutMs: 5000 });
    // 流式结束：streaming true -> false（表格行 fadeActive true -> false）
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(p4)}, false, true)`);
    await waitForPageCondition(
      cdp,
      `document.querySelectorAll('#keepalive-slot table [data-pending-file-path]').length === 0 && document.querySelectorAll('#keepalive-slot p [data-pending-file-path]').length === 0 && Boolean(document.querySelector('#keepalive-slot table a.local-file-reference[data-local-file-path="apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"]'))`,
      { timeoutMs: 5000 },
    );

    const f7State = await cdp.eval(`(() => {
      const tablePending = document.querySelectorAll('#keepalive-slot table [data-pending-file-path]').length;
      const bodyPending = document.querySelectorAll('#keepalive-slot p [data-pending-file-path]').length;
      const tableLink = document.querySelector('#keepalive-slot table a.local-file-reference[data-local-file-path="apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"]');
      if (tableLink) tableLink.click();
      return {
        tablePending,
        bodyPending,
        hasTableLink: Boolean(tableLink),
        logs: window.__mdRework.getLogs(),
      };
    })()`);
    assert.equal(f7State.bodyPending, 0, "表格外正文路径应完成校验");
    assert.equal(f7State.tablePending, 0, "F7：流式结束后表格内不得残留未校验的 [data-pending-file-path]");
    assert.equal(f7State.hasTableLink, true, "F7：表格内隐式文件路径在写完后必须升级为可点击 <a>");
    await waitForPageCondition(cdp, `(window.__mdRework.getLogs().openedFiles || []).length >= 1`, { timeoutMs: 5000 });
    const openedAfterClick = await cdp.eval(`window.__mdRework.getLogs().openedFiles`);
    assert.deepEqual(
      openedAfterClick,
      ["apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"],
      "F7：表格内升级后的路径链接点击必须触发 onOpenFileLink",
    );

    // D. 回归（UI-043 升级：首字直出 TableBlockView 零换壳 + 表头跨列扩展不透明度单调不降）：
    //    表头首字到达即直接走 TableBlockView（isTableBlockView === true），全程 <table> DOM 引用零更换，
    //    表头跨列扩展与收到真实分隔行期间不透明度严格单调不降，播完无残留 .stream-token-fade。
    await cdp.eval(`window.__mdRework.resetView("说明段落。", true)`);
    await waitForPageCondition(
      cdp,
      `(document.querySelector('#keepalive-slot')?.textContent || '').trim() === '说明段落。' && !document.querySelector('#keepalive-slot thead')`,
      { timeoutMs: 5000 },
    );
    await cdp.eval(`(() => {
      window.__hdrFrames = [];
      window.__hdrOn = true;
      window.__hdrFirstTable = null;
      window.__hdrTableSwitches = 0;
      const sample = () => {
        if (!window.__hdrOn) return;
        const tableEl = document.querySelector("#keepalive-slot table");
        if (tableEl) {
          if (!window.__hdrFirstTable) window.__hdrFirstTable = tableEl;
          else if (window.__hdrFirstTable !== tableEl) {
            window.__hdrTableSwitches += 1;
            window.__hdrFirstTable = tableEl;
          }
        }
        const ths = [...document.querySelectorAll("#keepalive-slot thead th")];
        const chars = [];
        for (const th of ths) {
          const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const txt = (node.data || "").replace(/\\s+/g, "");
            if (!txt) continue;
            const op = Number(getComputedStyle(node.parentElement).opacity);
            for (const ch of txt) chars.push([ch, Number.isFinite(op) ? +op.toFixed(3) : 1]);
          }
        }
        const isTableBlockView = Boolean(tableEl && !tableEl.closest(".md-block"));
        const hasStreamingHead = Boolean(document.querySelector('#keepalive-slot thead[data-streaming-active-block="true"]'));
        window.__hdrFrames.push({ t: Math.round(performance.now()), isTableBlockView, hasStreamingHead, chars });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    })()`);

    const hdrSteps = [
      {
        text: "说明段落。\n\n| 写入方",
        readyExpr: `(window.__hdrFrames || []).some(f => f.isTableBlockView && f.hasStreamingHead && f.chars.length >= 3)`,
      },
      {
        text: "说明段落。\n\n| 写入方 | 触发时机",
        readyExpr: `(window.__hdrFrames || []).some(f => f.isTableBlockView && f.hasStreamingHead && f.chars.length >= 7)`,
      },
      {
        text: "说明段落。\n\n| 写入方 | 触发时机 | 是否同帧 | 影响",
        readyExpr: `(window.__hdrFrames || []).some(f => f.isTableBlockView && f.hasStreamingHead && f.chars.length >= 13 && f.chars.some(c => c[1] > 0.1 && c[1] < 0.95))`,
      },
      {
        text: "说明段落。\n\n| 写入方 | 触发时机 | 是否同帧 | 影响 |\n| --- | --- | --- | --- |\n",
        readyExpr: `(window.__hdrFrames || []).some(f => f.isTableBlockView && f.hasStreamingHead && f.chars.length >= 13)`,
      },
      {
        text: "说明段落。\n\n| 写入方 | 触发时机 | 是否同帧 | 影响 |\n| --- | --- | --- | --- |\n| 引擎 | 渲染前 | 是 | 低 |\n",
        readyExpr: `document.querySelectorAll('#keepalive-slot tbody tr').length >= 1 && (window.__hdrFrames || []).at(-1)?.isTableBlockView === true`,
      },
    ];
    for (const step of hdrSteps) {
      await cdp.eval(`window.__mdRework.setState(${JSON.stringify(step.text)}, true, true)`);
      await waitForPageCondition(cdp, step.readyExpr, { timeoutMs: 5000, intervalMs: 10 });
    }
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(hdrSteps.at(-1).text)}, false, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll("#keepalive-slot .stream-token-fade").length === 0`, { timeoutMs: 5000 });

    const hdrAudit = await cdp.eval(`(() => {
      window.__hdrOn = false;
      const frames = window.__hdrFrames || [];
      let sawHtmlTable = false;
      let sawTableBlockView = false;
      let sawMidFade = false;
      const maxOpByIdx = [];
      const drops = [];
      for (const f of frames) {
        if (f.chars.length > 0 && !f.isTableBlockView) sawHtmlTable = true;
        if (f.chars.length > 0 && f.isTableBlockView) {
          sawTableBlockView = true;
          if (f.chars.some(c => c[1] > 0.1 && c[1] < 0.95)) sawMidFade = true;
        }
        for (let i = 0; i < f.chars.length; i += 1) {
          const [ch, op] = f.chars[i];
          const prevMax = maxOpByIdx[i] ?? -1;
          if (prevMax > 0.08 && op < prevMax - 0.03) {
            drops.push({ idx: i, ch, prevMax, op, isTableBlockView: f.isTableBlockView, t: f.t });
          }
          if (op > prevMax) maxOpByIdx[i] = op;
        }
      }
      return {
        frameCount: frames.length,
        sawHtmlTable,
        sawTableBlockView,
        sawMidFade,
        tableNodeSwitches: window.__hdrTableSwitches ?? -1,
        headerCharsCount: frames.at(-1)?.chars.length ?? 0,
        drops,
        remainingFadeSpans: document.querySelectorAll("#keepalive-slot .stream-token-fade").length,
      };
    })()`);
    assert.equal(hdrAudit.sawHtmlTable, false, "UI-043：流式表格首字到达即应直出 TableBlockView，不得先走 HtmlBlockView 换壳");
    assert.equal(hdrAudit.sawTableBlockView, true, "流式表格全程必须由 TableBlockView 渲染");
    assert.equal(hdrAudit.tableNodeSwitches, 0, "UI-043：表头扩展到分隔行与数据行期间 <table> DOM 引用更换次数必须为 0");
    assert.equal(hdrAudit.sawMidFade, true, "表头扩展期间应观测到半透明渐显态（0.1 < opacity < 0.95）");
    assert.equal(hdrAudit.headerCharsCount, 13, "表头最终应包含全部 13 个非空白字符");
    assert.deepEqual(hdrAudit.drops, [], `表头跨列扩展与分隔行到达期间不透明度严禁回退：${JSON.stringify(hdrAudit.drops.slice(0, 6))}`);
    assert.equal(hdrAudit.remainingFadeSpans, 0, "流式结束 600ms 后不得残留 .stream-token-fade 包裹层");

    // D-2. 回归（fadeLedger 换组件接力）：表后无空行紧接懒惰行触发 TableBlockView -> HtmlBlockView 回退时，
    //      表格既有文字不透明度仍单调不降、不归 0 重播。
    await cdp.eval(`window.__mdRework.resetView("懒惰行测试。", true)`);
    await waitForPageCondition(
      cdp,
      `(document.querySelector('#keepalive-slot')?.textContent || '').trim() === '懒惰行测试。' && !document.querySelector('#keepalive-slot table')`,
      { timeoutMs: 5000 },
    );
    await cdp.eval(`(() => {
      window.__lazyFrames = [];
      window.__lazyOn = true;
      const sample = () => {
        if (!window.__lazyOn) return;
        const tbl = document.querySelector("#keepalive-slot table");
        const chars = [];
        if (tbl) {
          const walker = document.createTreeWalker(tbl, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const txt = (node.data || "").replace(/\\s+/g, "");
            if (!txt) continue;
            const op = Number(getComputedStyle(node.parentElement).opacity);
            for (const ch of txt) chars.push([ch, Number.isFinite(op) ? +op.toFixed(3) : 1]);
          }
        }
        const isTableBlockView = Boolean(document.querySelector('#keepalive-slot thead[data-streaming-active-block="true"]'));
        window.__lazyFrames.push({ t: Math.round(performance.now()), isTableBlockView, chars });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    })()`);
    const lazyBase = "懒惰行测试。\n\n| 甲列 | 乙列 |\n| --- | --- |\n| 一号 | 二号 |\n";
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(lazyBase)}, true, true)`);
    await waitForPageCondition(
      cdp,
      `(window.__lazyFrames || []).some(f => f.isTableBlockView && f.chars.length >= 8 && f.chars.some(c => c[1] > 0.1 && c[1] < 0.95))`,
      { timeoutMs: 5000, intervalMs: 10 },
    );
    const lazyFallback = `${lazyBase}无空行紧接懒惰行`;
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(lazyFallback)}, true, true)`);
    await waitForPageCondition(cdp, `(window.__lazyFrames || []).some(f => !f.isTableBlockView && f.chars.length >= 8)`, { timeoutMs: 5000, intervalMs: 10 });
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(lazyFallback)}, false, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll("#keepalive-slot .stream-token-fade").length === 0`, { timeoutMs: 5000 });
    const lazyAudit = await cdp.eval(`(() => {
      window.__lazyOn = false;
      const frames = window.__lazyFrames || [];
      let sawTableView = false;
      let sawHtmlFallback = false;
      const maxOpByIdx = [];
      const drops = [];
      for (const f of frames) {
        if (f.chars.length >= 8 && f.isTableBlockView) sawTableView = true;
        if (f.chars.length >= 8 && !f.isTableBlockView) sawHtmlFallback = true;
        for (let i = 0; i < Math.min(8, f.chars.length); i += 1) {
          const [ch, op] = f.chars[i];
          const prevMax = maxOpByIdx[i] ?? -1;
          if (prevMax > 0.08 && op < prevMax - 0.03) {
            drops.push({ idx: i, ch, prevMax, op, isTableBlockView: f.isTableBlockView });
          }
          if (op > prevMax) maxOpByIdx[i] = op;
        }
      }
      return { sawTableView, sawHtmlFallback, drops };
    })()`);
    assert.equal(lazyAudit.sawTableView, true, "懒惰行到达前应先走 TableBlockView");
    assert.equal(lazyAudit.sawHtmlFallback, true, "表后无空行紧接懒惰行应回退为 HtmlBlockView");
    assert.deepEqual(lazyAudit.drops, [], `fadeLedger 换组件接力后不透明度严禁回退：${JSON.stringify(lazyAudit.drops.slice(0, 6))}`);

    // E. 回归（UI-043 ④ & 陷阱 P2）：流式复杂多列折行表已提交行列宽锁定、行间空窗保锁、行内吐字期零列宽反向摆动，
    //    且流式结束后移除 <colgroup data-stream-col-lock> 归还原生 auto（终态与冷重载一致）。
    const lockPrefix = "列宽锁实测。\n\n| 级别 | 检查项 | 长说明与路径 | 结论 |\n| --- | --- | --- | --- |\n";
    const lockRow1 =
      "| **L1** | **首页布局与多列折行稳定性专项检查项** | 这是首行较长折行说明文字用于自然撑满整行容器宽度并确立各列基准比例，完整覆盖流式输出期间已提交行与未完成半行并发渲染时的列宽分配与 `src/a.ts` 文件路径对照验证说明 | 通过 |\n";
    const lockRow2Prefix = `${lockPrefix}${lockRow1}`;
    await cdp.eval(`window.__mdRework.resetView("列宽锁实测。", true)`);
    await waitForPageCondition(cdp, `(document.querySelector('#keepalive-slot')?.textContent || '').trim() === '列宽锁实测。'`, { timeoutMs: 5000 });
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(lockRow2Prefix)}, true, true)`);
    await waitForPageCondition(cdp, `document.querySelectorAll('#keepalive-slot table tbody tr').length === 1`, { timeoutMs: 5000 });
    const afterRow1Lock = await cdp.eval(`(() => {
      const tbl = document.querySelector("#keepalive-slot table");
      const ths = [...document.querySelectorAll("#keepalive-slot thead th")].map(th => +th.getBoundingClientRect().width.toFixed(1));
      return {
        hasColGroup: Boolean(tbl?.querySelector("colgroup[data-stream-col-lock]")),
        tableLayout: tbl ? getComputedStyle(tbl).tableLayout : "",
        ths,
      };
    })()`);
    assert.equal(afterRow1Lock.hasColGroup, true, "UI-043：第 1 行提交后流式态必须挂载 <colgroup data-stream-col-lock>");
    assert.equal(afterRow1Lock.tableLayout, "fixed", "UI-043：第 1 行提交后流式态必须切为 table-layout: fixed");

    // 陷阱 P2：换行空窗期（| ** 被裁为空，activeRow === null）不得拆锁
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(`${lockRow2Prefix}| **`)}, true, true)`);
    await new Promise(r => setTimeout(r, 40));
    const gapLock = await cdp.eval(`(() => {
      const tbl = document.querySelector("#keepalive-slot table");
      return {
        hasColGroup: Boolean(tbl?.querySelector("colgroup[data-stream-col-lock]")),
        tableLayout: tbl ? getComputedStyle(tbl).tableLayout : "",
      };
    })()`);
    assert.equal(gapLock.hasColGroup, true, "陷阱 P2：行间空窗期（activeRow === null）严禁拆除列宽锁 <colgroup>");
    assert.equal(gapLock.tableLayout, "fixed", "陷阱 P2：行间空窗期严禁退回 table-layout: auto");

    // 第 2 行前 3 列逐段吐字（右侧仍有空 <td>）：先写第 2 列超长文字，再写第 3 列超长文字，全程 thead th 宽度须保持锁死 0 变化
    const halfRowChunks = [
      "| **L2** | **这是一段非常非常非常长会在第二列反复折行的详细校验项标题内容用来测试未锁列宽时的严重拉锯**",
      "| **L2** | **这是一段非常非常非常长会在第二列反复折行的详细校验项标题内容用来测试未锁列宽时的严重拉锯** | 随后第三列也输入非常非常长的一整段详细文字用来验证是否引发反向拉锯",
    ];
    for (const chunk of halfRowChunks) {
      await cdp.eval(`window.__mdRework.setState(${JSON.stringify(`${lockRow2Prefix}${chunk}`)}, true, true)`);
      await new Promise(r => setTimeout(r, 30));
      const w = await cdp.eval(`[...document.querySelectorAll("#keepalive-slot thead th")].map(th => +th.getBoundingClientRect().width.toFixed(1))`);
      assert.deepEqual(
        w,
        afterRow1Lock.ths,
        `UI-043：半行右侧含空 <td> 吐字期间列宽必须保持锁定不变，基准=${JSON.stringify(afterRow1Lock.ths)} 实际=${JSON.stringify(w)}`,
      );
    }

    // 写到末列后完整收尾：流式结束移除 <colgroup data-stream-col-lock> 并归还原生 table-layout: auto
    const finalLockDoc = `${lockRow2Prefix}${halfRowChunks.at(-1)} | 待确认 |\n`;
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(finalLockDoc)}, true, true)`);
    await new Promise(r => setTimeout(r, 30));
    await cdp.eval(`window.__mdRework.setState(${JSON.stringify(finalLockDoc)}, false, true)`);
    await new Promise(r => setTimeout(r, 60));
    const unlockedState = await cdp.eval(`(() => {
      const tbl = document.querySelector("#keepalive-slot table");
      const ths = [...document.querySelectorAll("#keepalive-slot thead th")].map(th => +th.getBoundingClientRect().width.toFixed(1));
      return {
        hasColGroup: Boolean(tbl?.querySelector("colgroup[data-stream-col-lock]")),
        inlineLayout: tbl?.style?.tableLayout ?? "",
        inlineWidth: tbl?.style?.width ?? "",
        ths,
      };
    })()`);
    assert.equal(unlockedState.hasColGroup, false, "UI-043：流式结束后必须移除 <colgroup data-stream-col-lock>");
    assert.equal(unlockedState.inlineLayout, "", "UI-043：流式结束后必须清空内联 table-layout");
    assert.equal(unlockedState.inlineWidth, "", "UI-043：流式结束后必须清空内联 width");

    // 冷重载同文对照：终态列宽与冷重载逐像素一致（差 <= 1px）
    await cdp.eval(`window.__mdRework.resetView(${JSON.stringify(finalLockDoc)}, false)`);
    await waitForPageCondition(cdp, `document.querySelectorAll('#keepalive-slot table tbody tr').length === 2`, { timeoutMs: 5000 });
    const coldThs = await cdp.eval(`[...document.querySelectorAll("#keepalive-slot thead th")].map(th => +th.getBoundingClientRect().width.toFixed(1))`);
    for (let i = 0; i < coldThs.length; i += 1) {
      assert.ok(Math.abs(unlockedState.ths[i] - coldThs[i]) <= 1, `UI-043：终态第 ${i + 1} 列宽 ${unlockedState.ths[i]}px 与冷重载 ${coldThs[i]}px 差超过 1px`);
    }
  } finally {
    if (cdp) {
      try {
        await cdp.close();
      } catch {}
    }
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    await new Promise(resolve => server.close(resolve));
  }
});

test("阶段 1 返工（F6）：最后一行只有 -、*、+、_ 和空格时先不解析不显示，列表后接分隔线逐字与终态均与一次性解析逐字节一致", () => {
  const oneShot = makeNewRenderer();

  // 1) 流式稳定器边界：仅在最后一行只有 -、*、+、_ 和空格且无文字时暂隐；代码块、表格分隔行与已有文字行不受影响
  const markerOnlyCases = [
    ["列表后空行刚打出单个 -", "- 第一条\n- 第二条\n\n-", "- 第一条\n- 第二条\n\n"],
    ["列表后空行刚打出 ---（未换行）", "- 第一条\n- 第二条\n\n---", "- 第一条\n- 第二条\n\n"],
    ["列表后刚打出 - 和空格", "- 第一条\n- ", "- 第一条\n"],
    ["仅星号分隔线半截", "前文\n\n***", "前文\n\n"],
    ["仅下划线分隔线半截", "前文\n\n___", "前文\n\n"],
    ["仅加号与空格", "前文\n\n  +  ", "前文\n\n"],
    ["混合标点与空格", "前文\n\n- - ", "前文\n\n"],
    ["仅第一行单个 -", "-", ""],
    ["换行后完整 --- 立即落地显示", "- 第一条\n- 第二条\n\n---\n", "- 第一条\n- 第二条\n\n---\n"],
    ["有正文文字不隐藏", "- 第一条\n- 第二", "- 第一条\n- 第二"],
    ["围栏代码块内不隐藏", "```md\n---", "```md\n---"],
    ["缩进代码块内不隐藏", "前文\n\n    ---", "前文\n\n    ---"],
    ["表格分隔行优先走表格补全", "| a | b |\n---", "| a | b |\n| --- | --- |"],
  ];
  for (const [name, sample, expected] of markerOnlyCases) {
    assert.strictEqual(stabilizeStreamingMarkdown(sample), expected, `F6 stabilizeStreamingMarkdown：${name}`);
  }

  // 2) 列表后接分隔线逐步对照：无序列表、有序列表与多种分隔线符号（--- / *** / ___ / - - -）
  const listHrDocs = [
    [
      "无序与有序列表后空行接 ---",
      "先列两条：\n\n- 第一条说明文字\n- 第二条说明文字\n\n---\n\n分隔线后面还有一段正文，用来看间距。\n\n1. 有序一\n2. 有序二\n\n---\n\n结尾一段。",
    ],
    ["列表后空行接 ***", "- 第一条\n- 第二条\n\n***\n\n后文\n"],
    ["列表后空行接 ___", "- 第一条\n- 第二条\n\n___\n\n后文\n"],
    ["列表后空行接 - - -", "- 第一条\n- 第二条\n\n- - -\n\n后文\n"],
  ];

  for (const [label, doc] of listHrDocs) {
    const stepEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
    let acc = "";
    for (let i = 0; i < doc.length; i += 1) {
      acc += doc[i];
      const snap = stepEngine.update(acc, { streaming: true });
      const actual = stripHighlightAndBucketSpans(renderDocumentHtml(snap));
      const stabilized = stabilizeStreamingMarkdown(acc);
      assert.strictEqual(
        actual,
        oneShot.instance.markdown(stabilized, [], {}),
        `F6 逐字不一致 [${label} | step ${i + 1}/${doc.length} | tail=${JSON.stringify(acc.slice(-16))}]`,
      );
    }

    const finalSnap = stepEngine.update(doc, { streaming: false });
    const finalHtml = stripHighlightAndBucketSpans(renderDocumentHtml(finalSnap));
    assert.strictEqual(finalHtml, oneShot.instance.markdown(doc, [], {}), `F6 终态必须与一次性解析逐字节一致 [${label}]`);
    assert.match(finalHtml, /<hr>/, `F6 终态必须渲染分隔线 <hr> [${label}]`);
    assert.doesNotMatch(finalHtml, /<li>\s*<p>/u, `F6 紧列表后接分隔线不得被误判成松散列表多出 <p> [${label}]`);

    const reloadedEngine = createIncrementalMarkdownEngine({ renderer: makeNewRenderer().instance });
    const reloadedSnap = reloadedEngine.update(doc, { streaming: false });
    assert.equal(finalSnap.blocks.length, reloadedSnap.blocks.length, `F6 流式收尾与整页重载块数必须一致 [${label}]`);
    for (let b = 0; b < finalSnap.blocks.length; b += 1) {
      assert.strictEqual(finalSnap.blocks[b].html, reloadedSnap.blocks[b].html, `F6 第 ${b} 块 html 须与整页重载逐字节一致 [${label}]`);
    }
  }
});

test("阶段 1 返工跨组联调与建议 2：主按键划词期暂缓拆包防打断拖选，且列表/引用含 <pre> 时外层文字正常淡入", async () => {
  // 轻量纯 JS DOM 夹具：在纯 Node 环境下真实执行 streamFadePatch.ts 导出的 patchStreamingHtml / releaseFinishedFadeSpan / flushDeferredFadeSpans
  class MiniNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur === miniDoc.body || cur === miniDoc;
    }
    appendChild(child) {
      return this.insertBefore(child, null);
    }
    insertBefore(child, ref) {
      if (child.nodeType === 11) {
        const items = [...child.childNodes];
        for (const item of items) this.insertBefore(item, ref);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      if (ref == null) {
        this.childNodes.push(child);
      } else {
        const idx = this.childNodes.indexOf(ref);
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
      }
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    replaceWith(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      for (const node of nodes) {
        parent.insertBefore(node, this);
      }
      this.remove();
    }
    normalize() {
      normalizeCalls.push(this);
      for (let i = 0; i < this.childNodes.length; i += 1) {
        const cur = this.childNodes[i];
        if (cur.nodeType === 3) {
          if (cur.data === "") {
            cur.remove();
            i -= 1;
            continue;
          }
          while (i + 1 < this.childNodes.length && this.childNodes[i + 1].nodeType === 3) {
            cur.data += this.childNodes[i + 1].data;
            this.childNodes[i + 1].remove();
          }
        }
      }
    }
  }

  class MiniText extends MiniNode {
    constructor(data) {
      super(3, "#text");
      this.data = String(data);
    }
    get textContent() {
      return this.data;
    }
    set textContent(val) {
      this.data = String(val ?? "");
    }
    splitText(offset) {
      const rest = new MiniText(this.data.slice(offset));
      this.data = this.data.slice(0, offset);
      if (this.parentNode) {
        this.parentNode.insertBefore(rest, this.nextSibling);
      }
      return rest;
    }
  }

  class MiniFragment extends MiniNode {
    constructor() {
      super(11, "#document-fragment");
    }
    get textContent() {
      return this.childNodes.map(c => c.textContent).join("");
    }
  }

  function matchesSimpleSelector(el, selector) {
    return selector
      .split(",")
      .map(s => s.trim())
      .some(part => {
        if (!part) return false;
        if (part === "*") return true;
        if (part.startsWith(".")) return el.classList.contains(part.slice(1));
        return el.nodeName === part.toUpperCase();
      });
  }

  class MiniHTMLElement extends MiniNode {
    constructor(tagName) {
      super(1, String(tagName).toUpperCase());
      this._attrs = new Map();
      this._styles = new Map();
      this.style = {
        setProperty: (k, v) => this._styles.set(k, String(v)),
        getPropertyValue: k => this._styles.get(k) ?? "",
      };
      this.classList = {
        contains: cls => this.className.split(/\s+/).filter(Boolean).includes(cls),
      };
      if (this.nodeName === "TEMPLATE") {
        this.content = new MiniFragment();
      }
    }
    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get className() {
      return this._attrs.get("class") ?? "";
    }
    set className(val) {
      this._attrs.set("class", String(val ?? ""));
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    setAttribute(name, value) {
      this._attrs.set(name, String(value));
    }
    removeAttribute(name) {
      this._attrs.delete(name);
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    get textContent() {
      return this.childNodes.map(c => c.textContent).join("");
    }
    set textContent(val) {
      for (const child of [...this.childNodes]) child.remove();
      if (val !== "" && val != null) this.appendChild(new MiniText(String(val)));
    }
    get outerHTML() {
      const attrs = [...this._attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
      const tag = this.nodeName.toLowerCase();
      const inner = this.childNodes.map(c => (c.nodeType === 3 ? c.data : c.outerHTML)).join("");
      return `<${tag}${attrs}>${inner}</${tag}>`;
    }
    set innerHTML(html) {
      const target = this.nodeName === "TEMPLATE" ? this.content : this;
      for (const child of [...target.childNodes]) child.remove();
      parseSimpleHtmlInto(target, String(html ?? ""));
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector) {
      const parts = selector.trim().split(/\s+/);
      const out = [];
      const walk = node => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            const matchLeaf = matchesSimpleSelector(child, parts[parts.length - 1]);
            if (matchLeaf) {
              if (parts.length === 1) {
                out.push(child);
              } else {
                let anc = child.parentElement;
                let idx = parts.length - 2;
                while (anc && idx >= 0) {
                  if (matchesSimpleSelector(anc, parts[idx])) idx -= 1;
                  anc = anc.parentElement;
                }
                if (idx < 0) out.push(child);
              }
            }
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  function parseSimpleHtmlInto(container, html) {
    const stack = [container];
    const tokenRe = /(<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?>)/g;
    let last = 0;
    let match;
    while ((match = tokenRe.exec(html)) !== null) {
      if (match.index > last) {
        stack[stack.length - 1].appendChild(new MiniText(html.slice(last, match.index)));
      }
      const tag = match[1];
      if (tag.startsWith("</")) {
        if (stack.length > 1) stack.pop();
      } else {
        const inner = tag.slice(1, -1).trim();
        const selfClosing = inner.endsWith("/");
        const body = selfClosing ? inner.slice(0, -1).trim() : inner;
        const spaceIdx = body.search(/\s/);
        const tagName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
        const attrPart = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1);
        const el = new MiniHTMLElement(tagName);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrPart)) !== null) {
          el.setAttribute(am[1], am[2] ?? "");
        }
        stack[stack.length - 1].appendChild(el);
        if (!selfClosing) stack.push(el);
      }
      last = match.index + tag.length;
    }
    if (last < html.length) {
      stack[stack.length - 1].appendChild(new MiniText(html.slice(last)));
    }
  }

  const normalizeCalls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  let selectionState = { rangeCount: 0, isCollapsed: true, touchedParent: null };

  const miniBody = new MiniHTMLElement("body");
  const miniDoc = {
    hidden: false,
    body: miniBody,
    createElement: tag => new MiniHTMLElement(tag),
    createTextNode: text => new MiniText(text),
    createDocumentFragment: () => new MiniFragment(),
    createTreeWalker(root, whatToShow) {
      const nodes = [];
      const walk = n => {
        for (const c of n.childNodes) {
          if (whatToShow === 4 && c.nodeType === 3) nodes.push(c);
          if (c.childNodes?.length) walk(c);
        }
      };
      walk(root);
      let idx = -1;
      return {
        currentNode: null,
        nextNode() {
          idx += 1;
          if (idx >= nodes.length) return null;
          this.currentNode = nodes[idx];
          return this.currentNode;
        },
      };
    },
    querySelectorAll: sel => miniBody.querySelectorAll(sel),
    addEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
  const miniWin = {
    getSelection: () => ({
      rangeCount: selectionState.rangeCount,
      isCollapsed: selectionState.isCollapsed,
      containsNode: node => Boolean(selectionState.touchedParent && node === selectionState.touchedParent),
    }),
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };

  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevHtmlElDesc = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  const prevMatchMediaDesc = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  Object.defineProperty(globalThis, "document", { value: miniDoc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: miniWin, configurable: true, writable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: MiniHTMLElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, "matchMedia", {
    value: () => ({ matches: false }),
    configurable: true,
    writable: true,
  });

  try {
    const fadeMod = await import(`${markdownDirUrl}/streamFadePatch.ts?behavior-rework-test=1`);

    // 1) 列表含 <pre>：流式增量补丁保留原有 ul/li/pre/code 节点引用，仅对 <pre> 外部新增文字包 .stream-token-fade，对 <pre> 与 .code-wrap-toggle 内部跳过淡入
    const listRoot = miniDoc.createElement("div");
    miniBody.appendChild(listRoot);
    listRoot.innerHTML =
      '<ul class="mb-0"><li>说明前缀 <div class="code-block"><div class="code-header"><span>ts</span><div class="code-header-actions"><button class="code-wrap-toggle" type="button" title="自动换行">换行</button><button class="copy-code" type="button">复制</button></div></div><pre><code>const a = 1;</code></pre></div> 尾部</li></ul>';
    const origUl = listRoot.querySelector("ul");
    const origLi = listRoot.querySelector("li");
    const origPre = listRoot.querySelector("pre");
    const origCode = listRoot.querySelector("code");

    fadeMod.patchStreamingHtml(
      listRoot,
      '<ul class="my-0"><li>说明前缀新增 <div class="code-block"><div class="code-header"><span>ts</span><div class="code-header-actions"><button class="code-wrap-toggle" type="button" title="自动换行">换行</button><button class="copy-code" type="button">复制</button></div></div><pre><code>const a = 1;\nconst b = 2;</code></pre></div> 尾部追加</li></ul>',
      true,
    );
    assert.equal(listRoot.querySelector("ul"), origUl, "列表含 <pre> 时必须原位复用 <ul> 节点，不得整块重写");
    assert.equal(listRoot.querySelector("ul").className, "my-0", "外层列表 class 应就地同步更新");
    assert.equal(listRoot.querySelector("li"), origLi, "列表含 <pre> 时必须原位复用 <li> 节点");
    assert.equal(listRoot.querySelector("pre"), origPre, "列表内 <pre> 节点必须原位保留不重建");
    assert.equal(listRoot.querySelector("code"), origCode, "列表内 <code> 节点必须原位保留不重建");
    assert.equal(origCode.textContent, "const a = 1;\nconst b = 2;", "<pre><code> 内容必须同步更新");
    assert.equal(listRoot.querySelectorAll("pre .stream-token-fade").length, 0, "<pre> 内部不得生成 .stream-token-fade");
    assert.equal(listRoot.querySelectorAll(".code-wrap-toggle .stream-token-fade").length, 0, ".code-wrap-toggle 内部不得生成 .stream-token-fade");
    const listFadeSpans = listRoot.querySelectorAll(".stream-token-fade");
    assert.deepEqual(
      listFadeSpans.map(s => s.textContent),
      ["新增 ", "追加"],
      "列表含 <pre> 时，外层新增文字必须正常包裹 .stream-token-fade",
    );

    // 2) 引用块含 <pre>：同样只对 <pre> 外部新增文字淡入，跳过 <pre> 内部且不破坏已有节点
    const quoteRoot = miniDoc.createElement("div");
    miniBody.appendChild(quoteRoot);
    quoteRoot.innerHTML = "<blockquote><p>引用前缀</p><pre><code>fn()</code></pre><p>引用尾</p></blockquote>";
    const origBq = quoteRoot.querySelector("blockquote");
    const origBqPre = quoteRoot.querySelector("pre");
    fadeMod.patchStreamingHtml(quoteRoot, "<blockquote><p>引用前缀加字</p><pre><code>fn(1)</code></pre><p>引用尾续写</p></blockquote>", true);
    assert.equal(quoteRoot.querySelector("blockquote"), origBq, "引用块含 <pre> 时必须原位复用 <blockquote>");
    assert.equal(quoteRoot.querySelector("pre"), origBqPre, "引用块内 <pre> 节点必须原位保留");
    assert.equal(quoteRoot.querySelectorAll("pre .stream-token-fade").length, 0, "引用块内 <pre> 不得生成 .stream-token-fade");
    assert.deepEqual(
      quoteRoot.querySelectorAll(".stream-token-fade").map(s => s.textContent),
      ["加字", "续写"],
      "引用块含 <pre> 时，外层段落新增文字必须正常渐显",
    );

    // 3) 主按键按住划词期间：animationend 暂缓拆包防止打断拖选，pointerup 松手立即拆净
    miniDoc.dispatchEvent({ type: "pointerdown", button: 0, pointerType: "mouse" });
    for (const span of listFadeSpans) {
      miniDoc.dispatchEvent({ type: "animationend", animationName: "stream-token-fade-in", target: span });
    }
    assert.equal(listRoot.querySelectorAll(".stream-token-fade").length, 2, "主按键按住划词期间不得立即拆包破坏拖拽起点节点");

    // 4) 松手时若存在活跃非折叠选区覆盖父节点，拆包不得调用 parent.normalize() 破坏选区；选区折叠后正常 normalize
    selectionState = { rangeCount: 1, isCollapsed: false, touchedParent: origLi };
    miniDoc.dispatchEvent({ type: "selectionchange" });
    normalizeCalls.length = 0;
    miniDoc.dispatchEvent({ type: "pointerup", button: 0, pointerType: "mouse" });
    assert.equal(listRoot.querySelectorAll(".stream-token-fade").length, 0, "松手 pointerup 必须立即拆净暂存的 .stream-token-fade");
    assert.equal(normalizeCalls.includes(origLi), false, "活跃非折叠选区覆盖父节点时不得调用 parent.normalize()");
    assert.equal(listRoot.textContent, "说明前缀新增 ts换行复制const a = 1;\nconst b = 2; 尾部追加");

    selectionState = { rangeCount: 0, isCollapsed: true, touchedParent: null };
    miniDoc.dispatchEvent({ type: "selectionchange" });
    normalizeCalls.length = 0;
    const quoteSpans = quoteRoot.querySelectorAll(".stream-token-fade");
    for (const span of quoteSpans) {
      miniDoc.dispatchEvent({ type: "animationend", animationName: "stream-token-fade-in", target: span });
    }
    assert.equal(quoteRoot.querySelectorAll(".stream-token-fade").length, 0, "普通 animationend 须立即拆包");
    assert.ok(normalizeCalls.length >= 2, "无活跃非折叠选区时拆包后应正常调用 parent.normalize() 合并相邻文本节点");
  } finally {
    if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
    else delete globalThis.document;
    if (prevWinDesc) Object.defineProperty(globalThis, "window", prevWinDesc);
    else delete globalThis.window;
    if (prevHtmlElDesc) Object.defineProperty(globalThis, "HTMLElement", prevHtmlElDesc);
    else delete globalThis.HTMLElement;
    if (prevMatchMediaDesc) Object.defineProperty(globalThis, "matchMedia", prevMatchMediaDesc);
    else delete globalThis.matchMedia;
  }
});

test("阶段 3.6（UI-043）：流式表格单元格裸定界符裁剪、未闭合反引号挂起隐式链接、首字直出 TableMarkdownBlock 零换壳", () => {
  const renderer = makeNewRenderer().instance;

  // 1) 未闭合反引号挂起隐式链接（deferUnclosedCodeFileLink: true）：
  //    流式敲出 `task/preset-draft.json` 期间，.js -> .jso -> .json 在闭合反引号前始终保持 <code>，
  //    同时同行已闭合的 `src/a.ts` 正常为 <a>；收到真实闭合反引号或 streaming: false 时立即定态升级为 <a>。
  const engine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
  const doc = [
    "## 三、验收汇总",
    "",
    "| 编号 | 说明 | 关联路径 | 状态 |",
    "| --- | --- | --- | --- |",
    "| **L1** | **首行检查** | 参照 `src/a.ts` 与 `task/preset-draft.json` 完成校验 | 通过 |",
    "| **L2** | **次行检查** | 补充 ~~旧路径~~ 与 `docs/spec.json` 说明 | 通过 |",
    "",
    "收尾说明。",
  ].join("\n");

  let firstTableId = null;
  let tableSwitches = 0;
  let sawHtmlTable = false;
  let rawEmphasisLeaks = 0;
  let sawPresetLink = false;
  let presetLinkFlips = 0;
  let checkedPresetUnclosedJs = false;
  let checkedPresetClosedJson = false;

  for (let i = 1; i <= doc.length; i += 1) {
    const prefix = doc.slice(0, i);
    const snap = engine.update(prefix, { streaming: true });
    const html = renderDocumentHtml(snap);

    // 表格首字出现起就必须是 TableMarkdownBlock，且整张表存在期间 block.id 永不更换
    const tableBlocks = snap.blocks.filter(b => b.tokenType === "table");
    if (tableBlocks.length > 0) {
      const tb = tableBlocks[0];
      if (tb.kind !== "table") sawHtmlTable = true;
      if (firstTableId === null) firstTableId = tb.id;
      else if (firstTableId !== tb.id) {
        tableSwitches += 1;
        firstTableId = tb.id;
      }
    }

    // 剔除 <code>...</code> 后表格内不得出现裸 ** 或 ~~
    const tableMatches = html.match(/<table[\s\S]*?<\/table>/gu) ?? [];
    for (const tableHtml of tableMatches) {
      const noCodeText = tableHtml.replace(/<code[\s\S]*?<\/code>/giu, "").replace(/<[^>]+>/gu, "");
      if (/\*\*|~~/.test(noCodeText)) {
        rawEmphasisLeaks += 1;
      }
    }

    // 追踪 `task/preset-draft.json` 的 .js -> .jso -> .json 与闭合前后状态
    if (prefix.endsWith("`task/preset-draft.js")) {
      checkedPresetUnclosedJs = true;
      assert.equal(/data-local-file-path="task\/preset-draft\.js"/.test(html), false, "未闭合反引号 `task/preset-draft.js 不得提前升级为 <a> 文件链接");
      assert.ok(html.includes("<code>task/preset-draft.js</code>"), "未闭合反引号应保持普通 <code>");
      assert.ok(/data-local-file-path="src\/a\.ts"/.test(html), "同行前序已闭合的 `src/a.ts` 必须保持正常文件链接，不得受尾部未闭合反引号误伤");
    }
    if (prefix.endsWith("`task/preset-draft.json`")) {
      checkedPresetClosedJson = true;
      assert.ok(/data-local-file-path="task\/preset-draft\.json"/.test(html), "收到真实闭合反引号 `task/preset-draft.json` 后必须立即定态升级为文件链接");
    }
    if (prefix.includes("`task/preset-draft.j") && !prefix.includes("`task/preset-draft.json`")) {
      const hasLinkNow = /data-local-file-path="task\/preset-draft\.[^"]*"/.test(html);
      if (hasLinkNow) sawPresetLink = true;
      else if (sawPresetLink) presetLinkFlips += 1;
    }
  }

  // 验证真实分隔行 \n 到达前不提前冻结空表头（表后出现“收尾说明。”后表格才应进入 settledBlocks）
  const finalSnap = engine.update(doc, { streaming: false });
  assert.equal(sawHtmlTable, false, "UI-043：表格首字到达即应产出 TableMarkdownBlock，不得出现 1 步 HtmlMarkdownBlock");
  assert.equal(tableSwitches, 0, "UI-043：表格全程 block.id 更换次数必须为 0");
  assert.equal(rawEmphasisLeaks, 0, "UI-043：表格代码外流式全程裸 ** / ~~ 闪现次数必须为 0");
  assert.equal(checkedPresetUnclosedJs, true);
  assert.equal(checkedPresetClosedJson, true);
  assert.equal(sawPresetLink, false, "未闭合反引号 `task/preset-draft.j... 期间不得提前生成文件链接");
  assert.equal(presetLinkFlips, 0, "行内路径不得发生 <a> -> <code> 回退翻转");
  assert.ok(
    finalSnap.settledBlocks.some(b => b.kind === "table"),
    "表后跟空行与新段后表格应正常冻结进 settledBlocks",
  );

  // 2) 未闭合反引号在 streaming: false（流式异常提前结束）时也能定态升级
  const abruptEngine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
  const mid = abruptEngine.update("见 `task/preset-draft.js", { streaming: true });
  assert.equal(/data-local-file-path="task\/preset-draft\.js"/.test(renderDocumentHtml(mid)), false, "流式未闭合时保持 <code>");
  const ended = abruptEngine.update("见 `task/preset-draft.js`", { streaming: false });
  assert.ok(/data-local-file-path="task\/preset-draft\.js"/.test(renderDocumentHtml(ended)), "streaming:false 定态升级为 <a>");

  // 3) 陷阱 P1（Defect 1/2）：未收到真实分隔行 \n 前绝不持久锁存检查点；收到真实 \n 后正确锁存并继续解析数据行
  const p1Engine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
  const s1 = p1Engine.update("## 标题\n\n| 甲", { streaming: true });
  const s2 = p1Engine.update("## 标题\n\n| 甲 | 乙", { streaming: true });
  const s3 = p1Engine.update("## 标题\n\n| 甲 | 乙 |\n", { streaming: true });
  const s4 = p1Engine.update("## 标题\n\n| 甲 | 乙 |\n| --- | --- |\n", { streaming: true });
  const s5 = p1Engine.update("## 标题\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n", { streaming: true });
  const t1 = s1.blocks.find(b => b.tokenType === "table");
  const t2 = s2.blocks.find(b => b.tokenType === "table");
  const t3 = s3.blocks.find(b => b.tokenType === "table");
  const t4 = s4.blocks.find(b => b.tokenType === "table");
  const t5 = s5.blocks.find(b => b.tokenType === "table");
  assert.equal(t1?.kind, "table", "首字直出 TableMarkdownBlock");
  assert.equal(t2?.kind, "table");
  assert.equal(t3?.kind, "table");
  assert.equal(t4?.kind, "table");
  assert.equal(t5?.kind, "table");
  assert.equal(t1.id, t2.id, "表头扩展复用同一 block.id");
  assert.equal(t2.id, t3.id, "表头换行复用同一 block.id");
  assert.equal(t3.id, t4.id, "真实分隔行到达复用同一 block.id");
  assert.equal(t4.id, t5.id, "首行数据到达复用同一 block.id");
  assert.equal(
    s4.settledBlocks.some(b => b.tokenType === "table"),
    false,
    "收到真实分隔行 \\n 时不得误判表后空行提前冻结空表头",
  );
  assert.equal(t5.committedRows.length, 1, "真实分隔行 \\n 后的数据行必须被 TablePrefix 正确解析入 committedRows");

  // 4) 验收回归（C-P3）：前文图片 alt 含反引号时 countCodespanTokens 必须跳过 image.tokens，不得虚增计数使尾部未闭合路径挂起失效
  const imgAltEngine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
  const imgUnclosed = imgAltEngine.update("![示意 `a.png`](https://example.com/a.png) 参考 `task/preset-draft.js", { streaming: true });
  const imgUnclosedHtml = renderDocumentHtml(imgUnclosed);
  assert.equal(
    /data-local-file-path="task\/preset-draft\.js"/.test(imgUnclosedHtml),
    false,
    "C-P3：前文图片 alt 含反引号时，尾部未闭合反引号路径仍必须保持普通 <code> 不得提前升级为 <a>",
  );
  assert.ok(imgUnclosedHtml.includes("<code>task/preset-draft.js</code>"), "C-P3：尾部未闭合路径应渲染为普通 <code>");
  const imgClosed = imgAltEngine.update("![示意 `a.png`](https://example.com/a.png) 参考 `task/preset-draft.json`", { streaming: true });
  assert.ok(/data-local-file-path="task\/preset-draft\.json"/.test(renderDocumentHtml(imgClosed)), "C-P3：收到真实闭合反引号后应立即升级为 <a>");

  // 5) 验收回归（C-P4）：带前导空行的流式表头（尚未收到表头行尾 \n）内未闭合反引号路径必须挂起
  const leadNlEngine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
  const leadNlUnclosed = leadNlEngine.update("\n| 字段 | 配置文件 `task/preset-draft.js", { streaming: true });
  const leadNlHtml = renderDocumentHtml(leadNlUnclosed);
  assert.equal(
    /data-local-file-path="task\/preset-draft\.js"/.test(leadNlHtml),
    false,
    "C-P4：表头前存在前导换行且表头行本身尚未换行时，表头内未闭合路径不得提前升级为 <a>",
  );
  assert.ok(leadNlHtml.includes("<code>task/preset-draft.js</code>"), "C-P4：表头内未闭合路径应保持普通 <code>");
  const leadNlClosed = leadNlEngine.update("\n| 字段 | 配置文件 `task/preset-draft.json` |\n| --- | --- |\n", { streaming: true });
  assert.ok(/data-local-file-path="task\/preset-draft\.json"/.test(renderDocumentHtml(leadNlClosed)), "C-P4：表头路径闭合后应正常升级为 <a>");

  // 6) 验收回归（#R1-1）：trimTrailingTableCellDelimiter 必须先于 autoCloseLineDelimiter 且按非代码定界符奇偶校验，
  //    严禁误裁 `**已提交...：` 自动闭合符或原文已闭合 `**注意：**`，同时继续裁剪标点后刚起头的奇数未配对 `**` / `~~`
  const r1Cases = [
    {
      name: "表内未闭合粗体经过中文冒号应由 autoClose 补齐闭合而非被误裁裸露",
      input: "| 编号 | 标题 |\n| --- | --- |\n| **L4** | **已提交行列宽锁定与零拉锯验证：",
      mustContain: "<strong>已提交行列宽锁定与零拉锯验证：</strong>",
      mustNotContain: "**",
    },
    {
      name: "表内原文已闭合且以标点结尾的粗体不得被截坏",
      input: "| 编号 | 标题 |\n| --- | --- |\n| **L4** | **注意：**",
      mustContain: "<strong>注意：</strong>",
      mustNotContain: "**",
    },
    {
      name: "表内前序粗体闭合后紧跟冒号刚起头的奇数 ** 必须裁剪",
      input: "| 编号 | 标题 |\n| --- | --- |\n| **L4** | **重点**：**",
      mustContain: "<strong>重点</strong>：",
      mustNotContain: "**",
    },
    {
      name: "表内行内代码含 ** 不干扰代码外奇数起头 ** 裁剪",
      input: "| 编号 | 标题 |\n| --- | --- |\n| **L4** | `a**b`：**",
      mustContain: "<code>a**b</code>：",
      mustNotContain: "：**",
    },
  ];
  for (const tc of r1Cases) {
    const r1Engine = createIncrementalMarkdownEngine({ renderer, deferUnclosedCodeFileLink: true });
    const r1Html = renderDocumentHtml(r1Engine.update(tc.input, { streaming: true }));
    assert.ok(r1Html.includes(tc.mustContain), `#R1-1 ${tc.name}：期望包含 ${tc.mustContain}，实际 ${r1Html}`);
    const noCodeHtml = r1Html.replace(/<code[\s\S]*?<\/code>/giu, "");
    assert.equal(noCodeHtml.includes(tc.mustNotContain), false, `#R1-1 ${tc.name}：代码外不得残留 ${tc.mustNotContain}，实际 ${r1Html}`);
  }
});

test("阶段 3.5+3.6 联合返工（R36-1 / R36-2 / S36-3）：全宽度区间单调表格列宽锁、代码块折行 LRU 记忆及视频链接 codespan 计数修正", async () => {
  const [tableLockMod, delegationMod, rendererMod, engineMod] = await Promise.all([
    import(pathToFileURL(path.join(MARKDOWN_ENGINE_DIR, "tableColumnLock.ts")).href),
    import(pathToFileURL(path.join(MARKDOWN_ENGINE_DIR, "htmlBlockCopyDelegation.ts")).href),
    import(pathToFileURL(path.join(MARKDOWN_ENGINE_DIR, "markdownRenderer.ts")).href),
    import(pathToFileURL(path.join(MARKDOWN_ENGINE_DIR, "incrementalEngine.ts")).href),
  ]);
  const mdIndexSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "index.ts"), "utf8");

  // R36-1：首行占宽 75%（原 inFreeGrowthBand 区间）时必须挂载 <colgroup data-stream-col-lock> 与 table-layout: fixed；
  // 活跃行扩宽时各列宽严格单调不减（Δ >= 0），总宽不超过 containerWidth
  const prevDocument = globalThis.document;
  const makeStyle = () => {
    const map = new Map();
    return {
      setProperty(k, v) {
        map.set(k, String(v));
      },
      removeProperty(k) {
        map.delete(k);
      },
      getPropertyValue(k) {
        return map.get(k) ?? "";
      },
    };
  };
  let curTableWidth = 600; // 75% of 800px container
  let curTableHeight = 140;
  let curColWidths = [100, 260, 140, 100];
  let activeRowHeight = 36;
  let installedColGroup = null;
  const attrs = new Map();
  globalThis.document = {
    createElement(tag) {
      const children = [];
      const elAttrs = new Map();
      return {
        tagName: tag.toUpperCase(),
        style: makeStyle(),
        children,
        setAttribute(k, v) {
          elAttrs.set(k, String(v));
        },
        getAttribute(k) {
          return elAttrs.get(k) ?? null;
        },
        appendChild(child) {
          children.push(child);
          return child;
        },
        remove() {
          if (installedColGroup === this) installedColGroup = null;
        },
      };
    },
  };
  const mkTh = idx => ({
    getBoundingClientRect: () => ({
      width: installedColGroup ? Number.parseFloat(installedColGroup.children[idx].style.getPropertyValue("width")) : curColWidths[idx],
    }),
  });
  const thead = {
    querySelectorAll: sel => (sel.includes("th") ? [mkTh(0), mkTh(1), mkTh(2), mkTh(3)] : []),
  };
  const activeTr = {
    style: makeStyle(),
    getBoundingClientRect: () => ({ height: activeRowHeight }),
  };
  const tbody = {
    querySelector: sel => (sel.includes("data-table-active-row") ? activeTr : null),
  };
  const tableStyle = makeStyle();
  const table = {
    style: tableStyle,
    querySelector: sel => (sel.includes("colgroup") ? installedColGroup : null),
    insertBefore(cg) {
      installedColGroup = cg;
      return cg;
    },
    getBoundingClientRect: () => ({
      width: installedColGroup ? Number.parseFloat(tableStyle.getPropertyValue("width")) : curTableWidth,
      height: curTableHeight,
    }),
    setAttribute(k, v) {
      attrs.set(k, v);
    },
  };
  const container = { clientWidth: 800 };

  try {
    tableLockMod.lockStreamingTableColumns(container, table, thead, tbody);
    assert.ok(installedColGroup, "R36-1：首行占宽 75%（600/800）也必须立即挂 <colgroup data-stream-col-lock>，严禁 inFreeGrowthBand 早退");
    assert.equal(tableStyle.getPropertyValue("table-layout"), "fixed");

    // 模拟第 2 行流式写出：自然测量时第 2 列想缩到 180、第 3 列想扩到 380（总需 +240 > 剩余预算 200）
    curColWidths = [100, 180, 380, 100];
    curTableWidth = 760;
    activeRowHeight = 36;
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, false);
    const updatedCols = installedColGroup.children.map(c => Number.parseFloat(c.style.getPropertyValue("width")));
    assert.equal(updatedCols.length, 4);
    assert.ok(updatedCols[1] >= 260, `R36-1：活跃行期间第 2 列绝不得从 260px 缩小，实测 ${updatedCols[1]}`);
    assert.ok(updatedCols[2] > 140, `R36-1：第 3 列在有容器余量时应单调增宽，实测 ${updatedCols[2]}`);
    const totalW = updatedCols.reduce((a, b) => a + b, 0);
    assert.ok(totalW <= 800.1, `R36-1：单调扩宽后总宽不得超过容器 800px，实测 ${totalW}`);

    // 阶段 3.6 补修（B2 用户选定方案 A）：
    // 1) 已满宽表（800 === container.clientWidth）在半行空列期（trailingCellFilled=false）必须直接保持原列锁且不超容器；
    // 2) 全列已填满（trailingCellFilled=true）但解锁后整表总高未变矮时，同样保持原列锁不扰动；
    // 3) 全列已填满且解锁后活跃行与整表总高均确实变矮时，在容器宽内重平衡为自然列宽 [120, 220, 240, 220]，严禁撑超 containerWidth 800px。
    tableLockMod.unlockStreamingTableColumns(table);
    curColWidths = [120, 360, 220, 100];
    curTableWidth = 800;
    tableLockMod.lockStreamingTableColumns(container, table, thead, tbody);
    curColWidths = [120, 220, 240, 220];
    curTableWidth = 800;
    let heightCalls = 0;
    activeTr.getBoundingClientRect = () => {
      heightCalls += 1;
      return { height: heightCalls % 2 === 1 ? 72 : 36 };
    };
    table.getBoundingClientRect = () => ({
      width: installedColGroup ? Number.parseFloat(tableStyle.getPropertyValue("width")) : curTableWidth,
      height: curTableHeight,
    });

    // (1) 半行空列（trailingCellFilled=false）：严禁缩列且严禁超容器
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, false);
    assert.deepEqual(
      installedColGroup.children.map(c => Number.parseFloat(c.style.getPropertyValue("width"))),
      [120, 360, 220, 100],
      "B2 方案 A：已满宽表半行空列期各列宽必须保持不变",
    );
    assert.equal(Number.parseFloat(tableStyle.getPropertyValue("width")) <= 800.1, true, "B2 方案 A：半行空列期总表宽不得超 800px");

    let removeCalls = 0;
    const mkColGroup = () => {
      const children = [];
      const elAttrs = new Map();
      return {
        tagName: "COLGROUP",
        style: makeStyle(),
        children,
        setAttribute(k, v) {
          elAttrs.set(k, String(v));
        },
        getAttribute(k) {
          return elAttrs.get(k) ?? null;
        },
        appendChild(child) {
          children.push(child);
          return child;
        },
        remove() {
          removeCalls += 1;
          if (installedColGroup === this) installedColGroup = null;
        },
      };
    };
    const prevCreate = globalThis.document.createElement;
    globalThis.document.createElement = tag => (String(tag).toLowerCase() === "colgroup" ? mkColGroup() : prevCreate(tag));

    // (2) 全列填满但整表高度不降（lockedTableHeight === autoTableHeight = 251.5）：不扰动原锁宽，且同高下一帧零冗余拆装重排（Carbon #1 / Neon P5）
    curTableHeight = 251.5;
    heightCalls = 0;
    removeCalls = 0;
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, true);
    assert.deepEqual(
      installedColGroup.children.map(c => Number.parseFloat(c.style.getPropertyValue("width"))),
      [120, 360, 220, 100],
      "B2 方案 A：整表高度未变矮时不得扰动满宽列锁",
    );
    assert.equal(Number.parseFloat(tableStyle.getPropertyValue("width")) <= 800.1, true, "B2 方案 A：总表宽不得超 800px");
    const removesAfterFirstProbe = removeCalls;
    heightCalls = 0;
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, true);
    assert.equal(removeCalls, removesAfterFirstProbe, "Carbon #1 / Neon P5：同活跃行同高下重复调用不得再次拆装 colgroup 触发同步重排");

    // (3) 全列填满且活跃行与整表总高均变矮（271 -> 251.5）：在容器 800px 内一次性重平衡，绝不撑超 800px，且同活跃行最多重平衡 1 次（Carbon #1）
    const activeTrRebalance = {
      style: makeStyle(),
      getBoundingClientRect: () => ({ height: installedColGroup ? 72 : 36 }),
    };
    tbody.querySelector = sel => (sel.includes("data-table-active-row") ? activeTrRebalance : null);
    table.getBoundingClientRect = () => {
      const locked = Boolean(installedColGroup);
      return {
        width: locked ? Number.parseFloat(tableStyle.getPropertyValue("width")) : curTableWidth,
        height: locked ? 271 : 251.5,
      };
    };
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, true);
    const fullWidthCols = installedColGroup.children.map(c => Number.parseFloat(c.style.getPropertyValue("width")));
    const lockedFullTableW = Number.parseFloat(tableStyle.getPropertyValue("width"));
    assert.deepEqual(fullWidthCols, [120, 220, 240, 220], `B2 方案 A：全列填满且整表确会变矮时须在容器内重平衡列宽，实测 ${JSON.stringify(fullWidthCols)}`);
    assert.equal(lockedFullTableW <= 800.1, true, `B2 方案 A：已满宽表重平衡后锁定总表宽绝不得撑超容器 800px，实测 ${lockedFullTableW}`);

    // Carbon #1：同一活跃行已完成 1 次重平衡后，即使后续帧继续折行增高且原生列宽进一步变化，也严禁二次缩列与拆装 colgroup
    const removesAfterRebalance = removeCalls;
    curColWidths = [100, 180, 220, 300];
    activeTrRebalance.getBoundingClientRect = () => ({ height: installedColGroup ? 108 : 54 });
    tableLockMod.expandTableLockForOverflowingActiveRow(container, table, thead, tbody, true);
    assert.equal(removeCalls, removesAfterRebalance, "Carbon #1：已重平衡的同一活跃行后续帧不得再拆装 colgroup");
    assert.deepEqual(
      installedColGroup.children.map(c => Number.parseFloat(c.style.getPropertyValue("width"))),
      [120, 220, 240, 220],
      "Carbon #1：同一活跃行严禁发生第 2 次缩列重平衡",
    );
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }

  // 验收加固（Neon 第六节 #1）：含有效媒体（nextHasMedia=true）的 HtmlBlockView 经 reconcileHtmlBlockPreservingMedia 刷新后，
  // 必须经 enhanceHtmlBlockCodeWrapButtons 从 LRU 立即恢复嵌套代码块折行状态。
  {
    delegationMod.clearWrappedCodeBlocks();
    delegationMod.setCodeBlockWrapped("media-scope::html::blk-1::0", true);
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: () => ({ textContent: "", setAttribute() {}, appendChild() {} }),
      createElementNS: () => ({ setAttribute() {}, appendChild() {} }),
    };
    try {
      const clsSet = new Set(["code-block"]);
      const wrapBtnAttrs = new Map([["aria-pressed", "false"]]);
      const codeBlock = {
        classList: {
          contains: c => clsSet.has(c),
          toggle: (c, force) => (force ? clsSet.add(c) : clsSet.delete(c)),
        },
      };
      const header = {
        parentElement: codeBlock,
        closest: sel => (sel === ".code-block" ? codeBlock : null),
      };
      const wrapBtn = {
        dataset: { wrapEnhanced: "true" },
        textContent: "换行",
        closest: sel => (sel === ".code-header" ? header : sel === ".code-block" ? codeBlock : null),
        setAttribute(k, v) {
          wrapBtnAttrs.set(k, String(v));
        },
        getAttribute(k) {
          return wrapBtnAttrs.get(k) ?? null;
        },
        querySelector: sel => (sel === ".code-wrap-icon" ? {} : null),
        replaceChildren() {},
      };
      const rootEl = {
        contains: node => node === header || node === codeBlock || node === wrapBtn,
        querySelectorAll: sel => (sel.includes("code-wrap-toggle") ? [wrapBtn] : []),
      };
      delegationMod.enhanceHtmlBlockCodeWrapButtons(rootEl, () => "media-scope::html::blk-1");
      assert.equal(clsSet.has("is-wrapped"), true, "含媒体块刷新后嵌套代码块必须从 LRU 恢复 is-wrapped 类名");
      assert.equal(wrapBtnAttrs.get("aria-pressed"), "true", "含媒体块刷新后嵌套代码块按钮必须恢复 aria-pressed=true");
      assert.equal(wrapBtn.dataset.variant, "accent", "含媒体块刷新后嵌套代码块按钮必须恢复 accent 态");
    } finally {
      delegationMod.clearWrappedCodeBlocks();
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
    const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
    assert.equal(
      /reconcileHtmlBlockPreservingMedia\(el,\s*fresh,[\s\S]{0,1400}enhanceHtmlBlockCodeWrapButtons\(el,\s*getLatestHtmlWrapPrefix\)/.test(mdViewSrc),
      true,
      "HtmlBlockView 在 nextHasMedia=true 经 reconcileHtmlBlockPreservingMedia 刷新后必须在同 effect 同步调用 enhanceHtmlBlockCodeWrapButtons 恢复折行",
    );
  }

  // R36-2：engines/markdown/index.ts 与 htmlBlockCopyDelegation.ts 导出 LRU 折行记忆 API，支持 512 容量淘汰与重置
  assert.match(mdIndexSrc, /isCodeBlockWrapped/, "R36-2：engines/markdown/index.ts 必须重导出 isCodeBlockWrapped");
  assert.match(mdIndexSrc, /setCodeBlockWrapped/, "R36-2：engines/markdown/index.ts 必须重导出 setCodeBlockWrapped");
  assert.match(mdIndexSrc, /clearWrappedCodeBlocks/, "R36-2：engines/markdown/index.ts 必须重导出 clearWrappedCodeBlocks");
  assert.equal(typeof delegationMod.isCodeBlockWrapped, "function", "R36-2：必须导出 isCodeBlockWrapped");
  assert.equal(typeof delegationMod.setCodeBlockWrapped, "function", "R36-2：必须导出 setCodeBlockWrapped");
  assert.equal(typeof delegationMod.clearWrappedCodeBlocks, "function", "R36-2：必须导出 clearWrappedCodeBlocks");
  delegationMod.clearWrappedCodeBlocks();
  delegationMod.setCodeBlockWrapped("scope-a::code::b1", true);
  assert.equal(delegationMod.isCodeBlockWrapped("scope-a::code::b1"), true);
  delegationMod.setCodeBlockWrapped("scope-a::code::b1", false);
  assert.equal(delegationMod.isCodeBlockWrapped("scope-a::code::b1"), false);
  for (let i = 0; i < 520; i += 1) {
    delegationMod.setCodeBlockWrapped(`lru::${i}`, true);
  }
  assert.equal(delegationMod.isCodeBlockWrapped("lru::0"), false, "R36-2：超 512 容量后最老键必须被 LRU 淘汰");
  assert.equal(delegationMod.isCodeBlockWrapped("lru::519"), true);
  delegationMod.clearWrappedCodeBlocks();
  assert.equal(typeof delegationMod.enhanceHtmlBlockCodeWrapButtons, "function");

  // 阶段 3.6 补修（B1）：代码块折行 wrapScopeKey 脱离 selectionEpoch/retryOwnerKey、按 paneId+threadId+turnId+itemId 隔离三类面板与同 itemId 跨轮，并在换授权时清空 LRU
  {
    const ssr = await getMarkdownSsr();
    try {
      const paneModelMod = await ssr.ssrLoadModule("/src/workspace/conversation/conversationPaneModel.ts");
      assert.equal(typeof paneModelMod.buildPaneMarkdownWrapScope, "function", "B1：conversationPaneModel.ts 必须导出 buildPaneMarkdownWrapScope");
      const mainTurn1 = paneModelMod.buildPaneMarkdownWrapScope({ paneId: "main", threadId: "th-1" }, "turn-1", "agy-msg-2");
      const mainTurn2 = paneModelMod.buildPaneMarkdownWrapScope({ paneId: "main", threadId: "th-1" }, "turn-2", "agy-msg-2");
      const sideTurn1 = paneModelMod.buildPaneMarkdownWrapScope({ paneId: "side:th-1", threadId: "th-1" }, "turn-1", "agy-msg-2");
      const subTurn1 = paneModelMod.buildPaneMarkdownWrapScope({ paneId: "subagent:th-1", threadId: "th-1" }, "turn-1", "agy-msg-2");
      assert.equal(mainTurn1, "pane:main:th-1::turn-1::agy-msg-2", "B1：主面板折行作用域键必须包含 paneId、threadId、turnId 与 itemId");
      assert.notEqual(mainTurn1, mainTurn2, "B1：同会话不同 turnId 复用相同 itemId（如 agy-msg-2）必须生成独立折行作用域键");
      assert.notEqual(mainTurn1, sideTurn1, "B1：主面板与侧边会话面板必须独立隔离");
      assert.notEqual(sideTurn1, subTurn1, "B1：侧边会话与子智能体会话面板必须独立隔离");
      assert.equal(
        paneModelMod.buildPaneMarkdownWrapScope({ paneId: "main", threadId: null }, "turn-1", "agy-msg-2"),
        undefined,
        "B1：无 threadId 时必须返回 undefined 不污染全局 LRU",
      );
      assert.equal(
        paneModelMod.buildPaneMarkdownWrapScope({ paneId: "main", threadId: "th-1" }, "turn-1", ""),
        undefined,
        "B1：无 itemId 时必须返回 undefined",
      );
    } finally {
      await closeMarkdownSsr();
    }

    const convPaneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
    const msgRowSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx"), "utf8");
    const stepDetailsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ActivityStepItemDetails.tsx"), "utf8");
    const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.equal(
      /wrapScopeKey=\{buildPaneMarkdownWrapScope\(rowProps\.pane,\s*item\.turnId,\s*item\.id\)\}/.test(convPaneSrc),
      true,
      "B1：ConversationPane 必须通过 buildPaneMarkdownWrapScope 生成 wrapScopeKey，禁止复用含 selectionEpoch 的 retryOwnerKey",
    );
    assert.equal(
      /wrapScopeKey=\{buildPaneMarkdownWrapScope\(props\.pane,\s*entryTurnId,\s*entry\.id\)\}/.test(msgRowSrc),
      true,
      "B1：CommentaryMarkdownEntry 必须通过 buildPaneMarkdownWrapScope 生成 wrapScopeKey",
    );
    assert.equal(
      /wrapScopePrefix=\{buildPaneMarkdownWrapPrefix\(props\.pane,\s*item\.turnId\)\}/.test(msgRowSrc) && /handlers\.wrapScopePrefix/.test(stepDetailsSrc),
      true,
      "B1 / Carbon #5/#8：活动组与第 3 层步骤详情必须经单源 buildPaneMarkdownWrapPrefix 透传前缀且不含 retryOwnerKey",
    );
    assert.equal(
      /if\s*\(shouldResetMainDraftForAuthChange\(prev,\s*next\)\)\s*\{[\s\S]{0,220}clearWrappedCodeBlocks\(\)/.test(rootAppSrc),
      true,
      "B1：WorkspaceRootApp 必须在 shouldResetMainDraftForAuthChange 为真时调用 clearWrappedCodeBlocks() 清空折行记忆",
    );
  }

  // S36-3：前文出现带反引号文案的已注册视频链接（linkDepth === 0 命中 videoPreviewMarkup 不进入 codespan）时，尾部未闭合路径仍必须挂起
  const { createDOMPurify } = createCapturingDOMPurify();
  const renderer = rendererMod.createMarkdownRenderer({
    Marked,
    Renderer,
    marked,
    createDOMPurify,
  });
  const videoEngine = engineMod.createIncrementalMarkdownEngine({
    renderer,
    deferUnclosedCodeFileLink: true,
    remoteVideos: [{ source: "demo.mp4", url: "/api/media/demo-video", name: "demo.mp4" }],
  });
  const vSnap = videoEngine.update("[预览 `clip.mp4`](demo.mp4) 参考 `task/preset-draft.js", { streaming: true });
  const vHtml = engineMod.renderDocumentHtml(vSnap);
  assert.equal(
    /data-local-file-path="task\/preset-draft\.js"/.test(vHtml),
    false,
    `S36-3：视频链接内含反引号文案时不得虚增 codespan 计数导致尾部未闭合路径误升链：${vHtml}`,
  );
  assert.ok(vHtml.includes("<code>task/preset-draft.js</code>"), "S36-3：尾部未闭合路径应保持普通 <code>");
});

test("3.7-3: 共享 Shiki 分词 LRU（12 MiB 封顶、authEpoch 清空、reset 联动与关签重开同步首帧命中）", async () => {
  const { workerRuntime } = await import(`${pathToFileURL(WORKSPACE_SRC_DIR).href}/workers/runtime/workerRuntime.ts`);
  assert.equal(typeof highlightMod.peekCachedShikiHighlightState, "function", "engines/highlight/index.ts 必须导出 peekCachedShikiHighlightState");
  assert.equal(typeof highlightMod.storeCachedShikiHighlightState, "function", "engines/highlight/index.ts 必须导出 storeCachedShikiHighlightState");
  assert.equal(typeof highlightMod.clearCachedShikiHighlightStates, "function", "engines/highlight/index.ts 必须导出 clearCachedShikiHighlightStates");
  assert.equal(typeof highlightMod.getCachedShikiHighlightStats, "function", "engines/highlight/index.ts 必须导出 getCachedShikiHighlightStats");
  assert.equal(highlightMod.MAX_SHIKI_HIGHLIGHT_CACHE_BYTES, 12 * 1024 * 1024, "Shiki 分词 LRU 字节上限须为 12 MiB");

  highlightMod.clearCachedShikiHighlightStates();
  const makeBigState = (tag, lineCount, lineChars = 8000) => {
    const pad = tag.repeat(Math.ceil(lineChars / tag.length)).slice(0, lineChars);
    const lines = Array.from({ length: lineCount }, (_, idx) => {
      const raw = `${idx}:${pad}`;
      return Object.freeze({
        raw,
        tokens: Object.freeze([Object.freeze({ text: raw, className: "elves-hl-d-addcff" })]),
        stateOut: undefined,
      });
    });
    return Object.freeze({
      lang: "typescript",
      lines: Object.freeze(lines),
      highlightedCount: lineCount,
      complete: true,
      totalProcessedLines: lineCount,
    });
  };

  // 1) 12 MiB 字节上限 LRU 淘汰与热点保留（每条约 4.5 MiB：存入 A、B，命中 A 刷新热度后存入 C，应淘汰 B 保留 A 与 C）
  const stateA = makeBigState("a", 150);
  const stateB = makeBigState("b", 150);
  const stateC = makeBigState("c", 150);
  highlightMod.storeCachedShikiHighlightState("typescript\0A", stateA);
  highlightMod.storeCachedShikiHighlightState("typescript\0B", stateB);
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0A"), stateA, "命中 A 刷新其 LRU 热度");
  highlightMod.storeCachedShikiHighlightState("typescript\0C", stateC);
  const statsAfterEvict = highlightMod.getCachedShikiHighlightStats();
  assert.ok(statsAfterEvict.totalBytes <= 12 * 1024 * 1024, `Shiki LRU 总字节不得超过 12 MiB，实际=${statsAfterEvict.totalBytes}`);
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0A"), stateA, "最近命中的 A 必须保留");
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0B"), null, "最久未用的 B 必须被字节上限驱逐");
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0C"), stateC, "新写入的 C 必须命中");

  // 2) 防降级：同一键已有更完整状态时不得被较短高亮状态覆盖退化
  const longerState = makeBigState("x", 10, 64);
  const shorterState = makeBigState("x", 3, 64);
  highlightMod.storeCachedShikiHighlightState("typescript\0X", longerState);
  highlightMod.storeCachedShikiHighlightState("typescript\0X", shorterState);
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0X"), longerState, "较短状态不得覆盖已缓存的更完整高亮状态");

  // 3) authEpoch 变化时 peek / stats / store 入口立即清空
  workerRuntime.reset();
  assert.equal(highlightMod.getCachedShikiHighlightStats().entries, 0, "authEpoch 变更后统计查询须先同步清空");
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0A"), null, "authEpoch 变更后旧授权缓存必须立即清空");

  // 4) resetSharedShikiHighlighterForTests 联动清空
  highlightMod.storeCachedShikiHighlightState("typescript\0R", shorterState);
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0R"), shorterState);
  resetSharedShikiHighlighterForTests();
  assert.equal(highlightMod.peekCachedShikiHighlightState("typescript\0R"), null, "resetSharedShikiHighlighterForTests 须同步清空 Shiki LRU");

  // 5) createFileCodeHighlightDriver：关签重开（不同 tabId，相同 lang+sourceText）同步 emit 快照并跳过首块 rAF
  const sharedHlMod = await import(`${highlightDirUrl}/sharedHighlighter.ts`);
  const loadedLang = await ensureShikiLanguageLoaded("typescript");
  assert.equal(loadedLang, "typescript");

  const sampleLines = ["export const alpha = 1;", "export function greet(name: string) {", "  return `hi ${name}`;", "}"];
  const sampleText = sampleLines.join("\n");
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const pendingRafs = new Map();
  let nextRafId = 1;
  let rafScheduleCount = 0;
  globalThis.requestAnimationFrame = cb => {
    rafScheduleCount += 1;
    const id = nextRafId++;
    pendingRafs.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    pendingRafs.delete(id);
  };
  const flushRafs = () => {
    while (pendingRafs.size > 0) {
      const entries = [...pendingRafs.entries()];
      pendingRafs.clear();
      for (const [, cb] of entries) cb(0);
    }
  };

  try {
    const syncForTab = (driver, tabId) =>
      driver.sync({
        enabled: true,
        visible: true,
        tabId,
        filePath: "src/demo.ts",
        sourceText: sampleText,
        linesPending: false,
        lineCount: sampleLines.length,
        getLine: idx => sampleLines[idx] ?? "",
        lastVisibleRowIndex: sampleLines.length - 1,
        targetLine: null,
      });

    // 首次打开 tab-open-1：冷缓存走 rAF 错帧高亮并写入共享 LRU
    const driver1 = sharedHlMod.createFileCodeHighlightDriver();
    const snaps1 = [];
    driver1.subscribe(snap => {
      if (snap) snaps1.push(snap);
    });
    syncForTab(driver1, "tab-open-1");
    assert.equal(snaps1.length, 0, "冷缓存首次打开应走首块 rAF 错帧，不在同步阶段阻塞");
    assert.equal(rafScheduleCount, 1, "冷缓存首次打开应调度 1 次首块 rAF");
    flushRafs();
    assert.ok(snaps1.length >= 1, "首次打开 rAF 推进后应产出高亮快照");
    const lastSnap1 = snaps1.at(-1);
    assert.equal(lastSnap1.lines.length, sampleLines.length, "首次打开完成后应覆盖全部代码行");
    const key1 = sharedHlMod.buildFileCodeHighlightKey(true, "tab-open-1", "src/demo.ts", undefined, sampleText);
    assert.ok(sharedHlMod.getHighlightedLineTokens(lastSnap1, key1, 0, sampleLines[0])?.some(tok => tok.className.includes("elves-hl-")));
    driver1.dispose();

    // 二次重开 tab-open-2（不同 tabId）：命中共享 LRU，同步 emit 且 0 新增 rAF
    const rafBeforeReopen = rafScheduleCount;
    const driver2 = sharedHlMod.createFileCodeHighlightDriver();
    const snaps2 = [];
    driver2.subscribe(snap => {
      if (snap) snaps2.push(snap);
    });
    syncForTab(driver2, "tab-open-2");
    assert.equal(rafScheduleCount, rafBeforeReopen, "命中共享 Shiki LRU 重开必须跳过首块 rAF");
    assert.equal(snaps2.length, 1, "命中共享 Shiki LRU 重开必须在 sync() 内同步 emit 快照");
    const key2 = sharedHlMod.buildFileCodeHighlightKey(true, "tab-open-2", "src/demo.ts", undefined, sampleText);
    assert.equal(snaps2[0].sourceKey, key2, "重开快照的 sourceKey 必须绑定新 tabId 兼容 ReaderContentViews");
    assert.ok(
      sharedHlMod.getHighlightedLineTokens(snaps2[0], key2, 0, sampleLines[0])?.some(tok => tok.className.includes("elves-hl-")),
      "重开首帧同步快照必须携带完整 Shiki 着色 token",
    );
    driver2.dispose();

    // 切换授权代次后重开 tab-open-3：缓存必须清空，重新走 rAF
    workerRuntime.reset();
    const rafBeforeAuthReset = rafScheduleCount;
    const driver3 = sharedHlMod.createFileCodeHighlightDriver();
    const snaps3 = [];
    driver3.subscribe(snap => {
      if (snap) snaps3.push(snap);
    });
    syncForTab(driver3, "tab-open-3");
    assert.equal(snaps3.length, 0, "authEpoch 变化后缓存清空，重开不得命中旧授权快照");
    assert.equal(rafScheduleCount, rafBeforeAuthReset + 1, "authEpoch 变化后应重新走 rAF 着色");
    flushRafs();
    assert.ok(snaps3.length >= 1 && snaps3.at(-1).lines.length === sampleLines.length);
    driver3.dispose();
  } finally {
    if (origRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = origRaf;
    if (origCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = origCancelRaf;
    highlightMod.clearCachedShikiHighlightStates();
  }
});

test("3.7-3: settledSnapshotCache 开放受控 fileDocument(<=32KiB) 缓存与 authEpoch 联动清空", async () => {
  const settledCacheMod = await import(`${markdownDirUrl}/settledSnapshotCache.ts`);
  const { workerRuntime } = await import(`${pathToFileURL(WORKSPACE_SRC_DIR).href}/workers/runtime/workerRuntime.ts`);
  settledCacheMod.clearSettledMarkdownSnapshots();

  assert.equal(typeof settledCacheMod.getSettledMarkdownCacheStats, "function", "settledSnapshotCache 必须导出 getSettledMarkdownCacheStats");

  const validTarget = { authEpoch: 1, scopeKey: "thread:doc-a", targetId: "tab-1", revision: "rev-1" };
  const fileBase = {
    text: "# 标题\n\n```ts\nconst x = 1;\n```",
    streaming: false,
    fileDocument: true,
    fileDocumentPath: "docs/guide.md",
    documentTarget: validTarget,
    configSignature: "cfg-doc-1",
    verifyImplicitFileRefs: false,
  };

  // 1) 缺省或非法参数一律返回 null（严格兼容旧测试）
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, documentTarget: undefined }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, documentTarget: { authEpoch: Number.NaN, scopeKey: "thread:a" } }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, documentTarget: { authEpoch: 1.5, scopeKey: "thread:a" } }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, documentTarget: { authEpoch: 1, scopeKey: "   " } }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, fileDocumentPath: "" }), null);
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, fileDocumentPath: "   " }), null);
  assert.equal(
    settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, text: "a".repeat(32 * 1024 + 1) }),
    null,
    "超过 32768 字符的文件 MD 走 WorkerDocument，不得入定态缓存",
  );

  // 2) 合法 <=32768 字符 fileDocument 返回缓存键，关签重开换 targetId 命中同键，跨 scopeKey/authEpoch/path 隔离
  const keyOpen1 = settledCacheMod.buildSettledMarkdownCacheKey(fileBase);
  const keyReopen = settledCacheMod.buildSettledMarkdownCacheKey({
    ...fileBase,
    documentTarget: { ...validTarget, targetId: "tab-reopened-99" },
  });
  const keyBoundary32k = settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, text: "x".repeat(32 * 1024) });
  const keyOtherScope = settledCacheMod.buildSettledMarkdownCacheKey({
    ...fileBase,
    documentTarget: { ...validTarget, scopeKey: "thread:doc-b" },
  });
  const keyOtherEpoch = settledCacheMod.buildSettledMarkdownCacheKey({
    ...fileBase,
    documentTarget: { ...validTarget, authEpoch: 2 },
  });
  const keyOtherPath = settledCacheMod.buildSettledMarkdownCacheKey({
    ...fileBase,
    fileDocumentPath: "docs/other.md",
  });
  assert.ok(keyOpen1, "合法 <=32KiB fileDocument 必须生成定态缓存键");
  assert.ok(keyBoundary32k, "恰好 32768 字符的 fileDocument 必须允许缓存");
  assert.equal(keyOpen1, keyReopen, "关签重开仅改变 tab targetId 时必须命中同一缓存键");
  assert.notEqual(keyOpen1, keyOtherScope, "不同 scopeKey 必须隔离");
  assert.notEqual(keyOpen1, keyOtherEpoch, "不同 target.authEpoch 必须隔离");
  assert.notEqual(keyOpen1, keyOtherPath, "不同 fileDocumentPath 必须隔离");

  // 3) 实际文件 MD 引擎产物写入并复用，保留阶段 3.6 OPT-047 嵌套代码块换行按钮类名，且随 workerRuntime.authEpoch 变化自动清空
  const { createDOMPurify } = createCapturingDOMPurify();
  const mdRenderer = createMarkdownRenderer({ Marked, Renderer, marked, createDOMPurify });
  const mdEngine = createIncrementalMarkdownEngine({
    renderer: mdRenderer,
    fileDocument: true,
    fileDocumentPath: "docs/guide.md",
  });
  const docText = "# 文档\n\n- 列表内代码块：\n\n  ```ts\n  const answer = 42;\n  ```\n";
  const docKey = settledCacheMod.buildSettledMarkdownCacheKey({ ...fileBase, text: docText });
  const docSnap = mdEngine.update(docText, { streaming: false });
  settledCacheMod.storeSettledMarkdownSnapshot(docKey, docSnap);
  const hit = settledCacheMod.peekSettledMarkdownSnapshot(docKey);
  assert.equal(hit, docSnap, "文件 MD 定态快照关签重开必须按 === 引用命中");
  assert.match(renderDocumentHtml(hit), /code-wrap-toggle/, "缓存的文件 MD 快照必须保留阶段 3.6 OPT-047 换行类名");
  assert.ok(settledCacheMod.getSettledMarkdownCacheStats().entries >= 1);

  workerRuntime.reset();
  assert.equal(settledCacheMod.getSettledMarkdownCacheStats().entries, 0, "workerRuntime.authEpoch 变化后统计查询须立即清空 settledSnapshotCache");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(docKey), null, "workerRuntime.authEpoch 变化后旧授权文件 MD 快照不得命中");

  const mdViewSrc = readFileSync(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"), "utf8");
  assert.equal(
    /buildSettledMarkdownCacheKey\(\{[\s\S]{0,400}fileDocumentPath[\s\S]{0,200}documentTarget/.test(mdViewSrc) ||
      /buildSettledMarkdownCacheKey\(\{[\s\S]{0,400}documentTarget[\s\S]{0,200}fileDocumentPath/.test(mdViewSrc),
    true,
    "MarkdownView.tsx 必须向 buildSettledMarkdownCacheKey 透传 fileDocumentPath 与 documentTarget",
  );
  settledCacheMod.clearSettledMarkdownSnapshots();
});

test("3.7-3/收口: 表格锁宽测量期间锁定容器 min-height 防回夹、冷代码离线程高亮桥接与 8K-32K 文档分片写回缓存", async () => {
  // 1) tableColumnLock：同步测量列宽隐藏 activeTr 时必须锁定外层容器 min-height 防止主会话 scrollHeight 瞬态缩短触发回夹，测完立即清理
  const tableLockMod = await import(`${markdownDirUrl}/tableColumnLock.ts`);
  const prevDoc = globalThis.document;
  const styleBag = () => {
    const map = new Map();
    return {
      getPropertyValue: k => map.get(k) ?? "",
      setProperty: (k, v) => map.set(k, String(v)),
      removeProperty: k => map.delete(k),
      _map: map,
    };
  };
  let minHeightDuringMeasure = "";
  const container = {
    clientWidth: 600,
    style: styleBag(),
    getBoundingClientRect: () => ({ width: 600, height: 180 }),
  };
  const activeTr = { style: styleBag(), getBoundingClientRect: () => ({ width: 600, height: 22 }) };
  const thA = {
    getBoundingClientRect: () => {
      minHeightDuringMeasure = container.style.getPropertyValue("min-height");
      return { width: 220, height: 28 };
    },
  };
  const thB = { getBoundingClientRect: () => ({ width: 240, height: 28 }) };
  const thead = { querySelectorAll: () => [thA, thB] };
  const tbody = { querySelector: () => activeTr };
  const table = {
    style: styleBag(),
    children: [],
    querySelector: () => null,
    insertBefore(node) {
      this.children.push(node);
    },
    getBoundingClientRect: () => ({ width: 460, height: 180 }),
  };
  globalThis.document = {
    createElement: tag => ({
      tag,
      attrs: {},
      style: styleBag(),
      children: [],
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      appendChild(c) {
        this.children.push(c);
      },
    }),
  };
  try {
    const measuredW = tableLockMod.lockStreamingTableColumns(container, table, thead, tbody);
    assert.equal(measuredW, 600);
    assert.equal(minHeightDuringMeasure, "180.00px", "同步列宽测量期间外层容器必须锁定 min-height 防回夹");
    assert.equal(container.style.getPropertyValue("min-height"), "", "测量结束后必须清除临时 min-height");
    assert.equal(activeTr.style.getPropertyValue("display"), "", "测量结束后必须还原 activeTr display");
  } finally {
    globalThis.document = prevDoc;
  }

  // 2) createFileCodeHighlightDriver：浏览器 Worker 可用时冷代码走 tokenizeOffThread 离主线程并回写缓存，二次重开同步命中
  const shMod = await import(`${pathToFileURL(WORKSPACE_SRC_DIR).href}/engines/highlight/sharedHighlighter.ts`);
  const cacheMod = await import(`${pathToFileURL(WORKSPACE_SRC_DIR).href}/engines/highlight/shikiHighlightCache.ts`);
  cacheMod.clearCachedShikiHighlightStates();
  const prevWorker = globalThis.Worker;
  let offThreadCalls = 0;
  let allowWorker = true;
  globalThis.Worker = class FakeWorker {};
  shMod.registerShikiHighlightCacheBridge({
    peek: cacheMod.peekCachedShikiHighlightState,
    store: cacheMod.storeCachedShikiHighlightState,
    clear: cacheMod.clearCachedShikiHighlightStates,
    tokenizeOffThread: async (lines, lang) => {
      offThreadCalls += 1;
      if (!allowWorker) return null;
      return Object.freeze({
        lang,
        lines: Object.freeze(
          lines.map(raw => Object.freeze({ raw, tokens: Object.freeze([Object.freeze({ text: raw, className: "elves-hl-k" })]), stateOut: undefined })),
        ),
        highlightedCount: lines.length,
        complete: true,
        totalProcessedLines: lines.length,
      });
    },
  });
  try {
    const codeLines = Array.from({ length: 120 }, (_, i) => `export const v${i} = ${i};`);
    const sourceText = codeLines.join("\n");
    const driver1 = shMod.createFileCodeHighlightDriver();
    const snaps1 = [];
    driver1.subscribe(s => {
      if (s) snaps1.push(s);
    });
    driver1.sync({
      enabled: true,
      visible: true,
      tabId: "tab-cold",
      filePath: "src/cold.ts",
      sourceText,
      linesPending: false,
      lineCount: codeLines.length,
      getLine: i => codeLines[i] ?? "",
      lastVisibleRowIndex: 30,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(offThreadCalls, 1, "冷代码文件首次打开必须经 tokenizeOffThread 离主线程分词");
    assert.equal(snaps1.at(-1)?.lines.length, 120);
    driver1.dispose();

    const driver2 = shMod.createFileCodeHighlightDriver();
    const snaps2 = [];
    driver2.subscribe(s => {
      if (s) snaps2.push(s);
    });
    driver2.sync({
      enabled: true,
      visible: true,
      tabId: "tab-reopen",
      filePath: "src/cold.ts",
      sourceText,
      linesPending: false,
      lineCount: codeLines.length,
      getLine: i => codeLines[i] ?? "",
      lastVisibleRowIndex: 30,
    });
    assert.equal(offThreadCalls, 1, "二次重开命中共享缓存时不得重复派发 Worker 任务");
    assert.equal(snaps2.length, 1, "二次重开必须同步 emit 首帧高亮快照");
    driver2.dispose();

    // 3) 阶段 3.7 [MUST-3]：2,000 行常规源码首次顶部打开经 Worker 完整分词并缓存 complete=true；
    //    关签后带 targetLine=800 重开首帧同步拿到第 800 行高亮 token（>0）且不重复派发 Worker，滚屏至第 1600 行 0 次重复分词
    cacheMod.clearCachedShikiHighlightStates();
    offThreadCalls = 0;
    allowWorker = true;
    const lines2000 = Array.from({ length: 2000 }, (_, i) => `export const appLine_${i}: number = ${i} * 2;`);
    const source2000 = lines2000.join("\n");
    const syncApp2000 = (driver, tabId, lastVisibleRowIndex, targetLine) =>
      driver.sync({
        enabled: true,
        visible: true,
        tabId,
        filePath: "src/app.ts",
        sourceText: source2000,
        linesPending: false,
        lineCount: lines2000.length,
        getLine: i => lines2000[i] ?? "",
        lastVisibleRowIndex,
        ...(targetLine ? { targetLine } : {}),
      });
    const appDriver1 = shMod.createFileCodeHighlightDriver();
    const appSnaps1 = [];
    appDriver1.subscribe(s => {
      if (s) appSnaps1.push(s);
    });
    syncApp2000(appDriver1, "tab-app-1", 30);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(offThreadCalls, 1, "2,000 行常规代码文件首开仅派发 1 次离线程完整分词");
    assert.equal(appSnaps1.at(-1)?.lines.length, 2000, "2,000 行常规代码文件单次离线程任务应完整着色全部 2,000 行");
    syncApp2000(appDriver1, "tab-app-1", 1600);
    assert.equal(offThreadCalls, 1, "已完整分词的 2,000 行代码向下滚至 1600 行不得重复派发 Worker");
    appDriver1.dispose();

    const appDriver2 = shMod.createFileCodeHighlightDriver();
    const appSnaps2 = [];
    appDriver2.subscribe(s => {
      if (s) appSnaps2.push(s);
    });
    syncApp2000(appDriver2, "tab-app-2", 800, 800);
    assert.equal(offThreadCalls, 1, "关签后带 targetLine=800 重开命中完整缓存不得重复派发 Worker");
    assert.equal(appSnaps2.length, 1, "带 targetLine=800 重开必须首帧同步 emit 高亮快照");
    assert.ok((appSnaps2[0]?.lines[799]?.tokens?.length ?? 0) > 0, "带 targetLine=800 重开首帧第 800 行必须已有高亮 token");
    appDriver2.dispose();

    // 4) 超大文件（>4,000 行）局部前缀入缓存 complete 必须规范化为 false、不得覆盖更长缓存，且滚动扩容回退主线程保留前 240 行防灰白闪烁
    await shMod.ensureShikiLanguageLoaded("typescript");
    cacheMod.clearCachedShikiHighlightStates();
    allowWorker = true;
    const bigLines = Array.from({ length: 4200 }, (_, i) => `export const fallbackLine_${i}: number = ${i} + Math.max(${i}, ${i + 1});`);
    const bigSource = bigLines.join("\n");
    const bigCacheKey = cacheMod.buildShikiHighlightCacheKey("typescript", bigSource);
    const driver3 = shMod.createFileCodeHighlightDriver();
    const emitted3 = [];
    driver3.subscribe(s => {
      if (s) emitted3.push(s);
    });
    driver3.sync({
      enabled: true,
      visible: true,
      tabId: "tab-fb",
      filePath: "src/fallback.ts",
      sourceText: bigSource,
      linesPending: false,
      lineCount: bigLines.length,
      getLine: i => bigLines[i] ?? "",
      lastVisibleRowIndex: 30,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(emitted3.at(-1)?.lines.length, 240, "超大文件首屏 Worker 应先着色前 240 行");
    assert.equal(cacheMod.peekCachedShikiHighlightState(bigCacheKey)?.complete, false, "局部前缀入共享缓存时 complete 必须规范化为 false");
    allowWorker = false;
    // 人为制造单帧预算快速超限，迫使 runChunk 在前 240 行尚未重算完时即先发出中间快照
    const origPerfNow = performance.now.bind(performance);
    let fakeTick = 0;
    performance.now = () => {
      fakeTick += 5;
      return fakeTick;
    };
    try {
      driver3.sync({
        enabled: true,
        visible: true,
        tabId: "tab-fb",
        filePath: "src/fallback.ts",
        sourceText: bigSource,
        linesPending: false,
        lineCount: bigLines.length,
        getLine: i => bigLines[i] ?? "",
        lastVisibleRowIndex: 340,
      });
      await new Promise(resolve => setTimeout(resolve, 40));
    } finally {
      performance.now = origPerfNow;
      driver3.dispose();
    }
    assert.ok(emitted3.length >= 2, "回退主线程分片应产出后续快照");
    for (let sIdx = 1; sIdx < emitted3.length; sIdx += 1) {
      const snap = emitted3[sIdx];
      assert.ok(snap.lines.length >= 240, `回退主线程第 ${sIdx} 次快照行数不得倒退缩水（实际=${snap.lines.length}，原已有 240 行）`);
      assert.ok(snap.lines[239]?.tokens?.length > 0, `回退主线程第 ${sIdx} 次快照第 239 行不得退回无色`);
    }
    // 验证单调缓存保护：不得用 240 行短前缀覆盖更长的已缓存前缀
    const cachedBeforeShort = cacheMod.peekCachedShikiHighlightState(bigCacheKey);
    assert.ok((cachedBeforeShort?.highlightedCount ?? 0) >= 240);
    cacheMod.storeCachedShikiHighlightState(bigCacheKey, {
      ...cachedBeforeShort,
      lines: cachedBeforeShort.lines.slice(0, 100),
      highlightedCount: 100,
      complete: false,
    });
    assert.equal(
      cacheMod.peekCachedShikiHighlightState(bigCacheKey)?.highlightedCount,
      cachedBeforeShort.highlightedCount,
      "共享缓存写入必须严格单调递增，禁止短前缀覆盖长前缀",
    );
  } finally {
    globalThis.Worker = prevWorker;
    shMod.registerShikiHighlightCacheBridge({
      peek: cacheMod.peekCachedShikiHighlightState,
      store: cacheMod.storeCachedShikiHighlightState,
      clear: cacheMod.clearCachedShikiHighlightStates,
    });
    cacheMod.clearCachedShikiHighlightStates();
  }
});

test("3.9-3: DOMPurify.setConfig 预编译双白名单零重复解析、inline 隔离与默认渲染器单例复用", () => {
  // 1) 支持 setConfig 时，初始化阶段预创建 chatPurifier 与 fileDocPurifier 并各自一次性 setConfig + 挂载 uponSanitizeAttribute
  const precompiledHarness = createCapturingDOMPurify({ supportSetConfig: true });
  const precompiledRenderer = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: precompiledHarness.createDOMPurify,
  });
  const initInstances = precompiledHarness.getInstances();
  const chatInst = initInstances.find(inst => inst.presetConfig && !inst.presetConfig.ALLOWED_TAGS?.includes("picture"));
  const fileDocInst = initInstances.find(inst => inst.presetConfig?.ALLOWED_TAGS?.includes("picture"));
  assert.ok(chatInst, "支持 setConfig 时必须预编译独立的 chatPurifier");
  assert.ok(fileDocInst && fileDocInst !== chatInst, "支持 setConfig 时必须预编译独立的 fileDocPurifier");
  assert.equal(chatInst.setConfigCalls, 1, "chatPurifier 仅在初始化调用 1 次 setConfig");
  assert.equal(fileDocInst.setConfigCalls, 1, "fileDocPurifier 仅在初始化调用 1 次 setConfig");
  assert.ok(chatInst.hookNames.includes("uponSanitizeAttribute"), "chatPurifier 必须挂载 uponSanitizeAttribute 钩子");
  assert.ok(fileDocInst.hookNames.includes("uponSanitizeAttribute"), "fileDocPurifier 必须挂载 uponSanitizeAttribute 钩子");

  // 连续渲染多块聊天 Markdown + sanitizeHtml，确认无第二参数调用且 _parseConfig 仍为 1 次
  for (let i = 0; i < 8; i += 1) {
    const out = precompiledRenderer.markdown(`第 ${i} 块 **加粗** <script>alert(${i})</script> <picture><img src="a.png"></picture>`);
    assert.match(out, /<strong>加粗<\/strong>/);
    assert.doesNotMatch(out, /<script|<picture/i, "聊天渲染必须继续拦截 <script> 与 <picture>");
  }
  const cleanDirect = precompiledRenderer.sanitizeHtml(
    '<div class="code-block" data-code-lang="ts;evil" style="color:red"><a href="javascript:alert(1)">bad</a></div>',
  );
  assert.doesNotMatch(cleanDirect, /style=|javascript:|data-code-lang=/i, "预编译 chatPurifier 必须继续经白名单与钩子拦截危险属性");
  assert.equal(chatInst.sanitizeCalls, 9, "8 次聊天渲染 + 1 次 sanitizeHtml 须全部命中 chatPurifier");
  assert.equal(chatInst.sanitizeWithConfigArgCalls, 0, "预编译 chatPurifier 调用 sanitize 时不得传第二参数");
  assert.equal(chatInst.parseConfigCalls, 1, "chatPurifier 不得每块重复触发 _parseConfig");

  // 连续渲染多块 fileDocument Markdown，确认命中 fileDocPurifier、保留 <picture>/相对图重写且零重复 _parseConfig
  for (let i = 0; i < 5; i += 1) {
    const fileHtml = precompiledRenderer.markdown(
      `<picture><source media="(prefers-color-scheme: dark)" srcset="img/logo.png"><img src="img/logo.png" width="120"></picture><script>bad()</script>`,
      [],
      { fileDocument: true, fileDocumentPath: "docs/README.md", fileDocumentThreadId: "thread-39" },
    );
    assert.match(
      fileHtml,
      /<picture>[\s\S]*\/api\/workspace\/view\/thread-39\/docs\/img\/logo\.png/,
      "fileDocument 必须保留 <picture> 并经钩子重写相对路径图片",
    );
    assert.doesNotMatch(fileHtml, /<script/i, "fileDocument 必须剥离 <script>");
  }
  assert.equal(fileDocInst.sanitizeCalls, 5, "5 次 fileDocument 渲染须全部命中 fileDocPurifier");
  assert.equal(fileDocInst.sanitizeWithConfigArgCalls, 0, "预编译 fileDocPurifier 调用 sanitize 时不得传第二参数");
  assert.equal(fileDocInst.parseConfigCalls, 1, "fileDocPurifier 不得每块重复触发 _parseConfig");

  // inline 模式不得受 chatPurifier 预编译影响（仍仅保留 code/del/em/strong 且剥离 <a> 与属性）
  const inlineOut1 = precompiledRenderer.markdown('**bold** [link](https://example.com) `code` <a href="https://evil.test">x</a>', [], { inline: true });
  const inlineOut2 = precompiledRenderer.markdown("~~del~~ *em*", [], { inline: true });
  assert.match(inlineOut1, /<strong>bold<\/strong>/);
  assert.match(inlineOut1, /<code>code<\/code>/);
  assert.doesNotMatch(inlineOut1, /<a\b/i, "inline 模式在预编译下仍不得输出未转义 <a> 标签");
  assert.match(inlineOut2, /<del>del<\/del>/);
  const inlineInst = precompiledHarness.getInstances().find(inst => inst !== chatInst && inst !== fileDocInst && inst.presetConfig?.ALLOWED_TAGS?.length === 4);
  assert.ok(inlineInst, "inline 模式应使用独立预编译 inlinePurifier");
  assert.deepStrictEqual(inlineInst.presetConfig.ALLOWED_TAGS, ["code", "del", "em", "strong"], "inlinePurifier 必须预编译严格 4 标签白名单");
  assert.deepStrictEqual(inlineInst.presetConfig.ALLOWED_ATTR, [], "inlinePurifier 必须预编译空属性白名单");
  assert.equal(inlineInst.setConfigCalls, 1, "inlinePurifier 仅调用 1 次 setConfig");
  assert.equal(inlineInst.sanitizeCalls, 2, "两次 inline 渲染须复用同一 inlinePurifier");
  assert.equal(inlineInst.sanitizeWithConfigArgCalls, 0, "inlinePurifier 调用 sanitize 时不得传第二参数");

  // 2) 单例测试桩（createDOMPurify 每次返回同一带 setConfig 对象）须安全回退双参调用，不得用 fileDoc 配置覆盖 chat 配置
  let singletonSetConfigCalls = 0;
  const singletonConfigs = [];
  const singletonStub = {
    isSupported: true,
    setConfig() {
      singletonSetConfigCalls += 1;
    },
    addHook() {},
    sanitize(html, cfg) {
      singletonConfigs.push(cfg);
      return html;
    },
  };
  const singletonRenderer = createMarkdownRenderer({ marked, Marked, Renderer, createDOMPurify: () => singletonStub });
  singletonRenderer.markdown("hello");
  singletonRenderer.markdown("doc", [], { fileDocument: true });
  assert.equal(singletonSetConfigCalls, 0, "同引用单例桩不得调用 setConfig 互相覆盖");
  assert.equal(singletonConfigs.length, 2);
  assert.equal(singletonConfigs[0]?.ALLOWED_TAGS?.includes("picture"), false);
  assert.equal(singletonConfigs[1]?.ALLOWED_TAGS?.includes("picture"), true);

  // 3) 模块级共享默认渲染器单例：markdownRenderer.ts / markdown.ts / incrementalEngine.ts 共用同一实例
  assert.equal(typeof markdownRendererMod.getSharedDefaultMarkdownRenderer, "function", "markdownRenderer.ts 必须导出 getSharedDefaultMarkdownRenderer");
  const prevWinForShared = globalThis.window;
  globalThis.window = undefined;
  try {
    const sharedDefault = markdownRendererMod.getSharedDefaultMarkdownRenderer();
    assert.equal(markdownRendererMod.getSharedDefaultMarkdownRenderer(), sharedDefault, "重复调用 getSharedDefaultMarkdownRenderer 须返回同一实例");
    assert.equal(markdownMod.getSharedMarkdownRenderer(), sharedDefault, "markdown.ts 必须复用同一共享默认渲染器单例");

    let sharedLexCalls = 0;
    const origLexTokens = sharedDefault.lexTokens;
    sharedDefault.lexTokens = (...args) => {
      sharedLexCalls += 1;
      return origLexTokens(...args);
    };
    try {
      const engA = createIncrementalMarkdownEngine();
      const engB = createIncrementalMarkdownEngine();
      engA.update("第一段正文", { streaming: false });
      engB.update("第二段正文", { streaming: false });
      assert.ok(sharedLexCalls >= 2, "未传 renderer/createDOMPurify 时多个增量引擎必须共用默认渲染器单例");
    } finally {
      sharedDefault.lexTokens = origLexTokens;
    }
  } finally {
    globalThis.window = prevWinForShared;
  }
});

test("3.9-4: settledSnapshotCache 紧凑双哈希键、原文全等防碰撞与 12 MiB 字节预算 LRU 淘汰", async () => {
  const settledCacheMod = await import(`${markdownDirUrl}/settledSnapshotCache.ts`);
  const { workerRuntime } = await import(`${pathToFileURL(WORKSPACE_SRC_DIR).href}/workers/runtime/workerRuntime.ts`);
  settledCacheMod.clearSettledMarkdownSnapshots();

  assert.equal(settledCacheMod.MAX_SETTLED_MARKDOWN_CACHE_BYTES, 12 * 1024 * 1024, "定态缓存总字节上限必须为 12 MiB");
  const initStats = settledCacheMod.getSettledMarkdownCacheStats();
  assert.equal(initStats.totalBytes, 0);
  assert.equal(initStats.maxBytes, 12 * 1024 * 1024);

  // 1) 60 KB 正文生成紧凑双哈希指纹键（绝不拼接整段原文）且对任意单字改动敏感
  const uniqueMarker = "UNIQUE_BODY_MARKER_394_DO_NOT_PUT_IN_KEY";
  const text60k = `${uniqueMarker}${"a".repeat(59_960)}`;
  const keyOpts = {
    text: text60k,
    streaming: false,
    fileDocument: false,
    configSignature: "sig-394",
    verifyImplicitFileRefs: false,
  };
  const key60k = settledCacheMod.buildSettledMarkdownCacheKey(keyOpts);
  assert.ok(key60k && key60k.length < 256, `60 KB 原文的缓存键必须紧凑，实际长度=${key60k?.length}`);
  assert.equal(key60k.includes(uniqueMarker), false, "缓存键不得直接拼接正文原文");
  assert.match(key60k, /\u001D[0-9a-z]+:[0-9a-f]{8}:[0-9a-f]{8}$/, "缓存键尾部必须采用 length(base36):fwdHex:revHex 紧凑指纹");
  assert.equal(settledCacheMod.buildSettledMarkdownCacheKey(keyOpts), key60k, "同原文缓存键必须确定性一致");
  assert.notEqual(settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: `X${text60k.slice(1)}` }), key60k, "首字符改动必须改变紧凑指纹键");
  assert.notEqual(
    settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: `${text60k.slice(0, 30_000)}X${text60k.slice(30_001)}` }),
    key60k,
    "中间字符改动必须改变紧凑指纹键",
  );
  assert.notEqual(settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: `${text60k.slice(0, -1)}Z` }), key60k, "尾字符改动必须改变紧凑指纹键");

  // fileDocument(<=32 KiB) 同样使用紧凑指纹键
  const fileKey = settledCacheMod.buildSettledMarkdownCacheKey({
    text: `${uniqueMarker}${"b".repeat(20_000)}`,
    streaming: false,
    fileDocument: true,
    fileDocumentPath: "docs/spec.md",
    documentTarget: { authEpoch: workerRuntime.authEpoch, scopeKey: "thread:394" },
    configSignature: "sig-file-394",
    verifyImplicitFileRefs: true,
    implicitFileRefCacheKey: '[1,"E:/repo","",""]',
  });
  assert.ok(fileKey && fileKey.length < 320 && !fileKey.includes(uniqueMarker), "fileDocument 缓存键同样必须紧凑且不含原文");

  // 2) 原文全等校验防哈希碰撞 + MarkdownView.tsx 全调用点透传 expectedSourceText
  const makeSizedSnap = (source, { codeBody = "", tableCell = "" } = {}) => {
    const blocks = [{ id: "h-1", kind: "html", tokenType: "paragraph", raw: source, rawHtml: `<p>${source}</p>`, html: `<p>${source}</p>` }];
    if (codeBody) {
      blocks.push({
        id: "c-1",
        kind: "code",
        tokenType: "code",
        raw: codeBody,
        rawHtml: `<pre><code>${codeBody}</code></pre>`,
        html: `<pre><code>${codeBody}</code></pre>`,
        rawLanguage: "ts",
        safeDataCodeLang: "ts",
        language: "ts",
        closed: true,
        isMermaid: false,
        codeText: codeBody,
        committedLines: [codeBody],
        partialTailLine: null,
        codeParts: { majorBuckets: [], minorBuckets: [], tailLines: [codeBody], totalLines: 1 },
      });
    }
    if (tableCell) {
      blocks.push({
        id: "t-1",
        kind: "table",
        tokenType: "table",
        raw: tableCell,
        rawHtml: "",
        html: "",
        theadInnerHtml: "<tr><th>col</th></tr>",
        committedRows: [{ id: "r-0", raw: tableCell, trHtml: `<tr><td>${tableCell}</td></tr>`, trInnerHtml: `<td>${tableCell}</td>` }],
        activeRow: null,
        closed: true,
      });
    }
    return {
      settledBlocks: [],
      tailBlocks: [],
      blocks,
      boundary: 0,
      hasDefinitions: false,
      source,
      effectiveText: source,
      streaming: false,
      stats: { totalLexedChars: 0, lastUpdateLexedChars: 0, fullReparseCount: 1, codePrefixHits: 0, tablePrefixHits: 0, prefixReuseHits: 0 },
    };
  };

  const collideSourceA = "原始消息内容-A";
  const collideKey = settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: collideSourceA });
  const snapA = makeSizedSnap(collideSourceA);
  settledCacheMod.storeSettledMarkdownSnapshot(collideKey, snapA);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(collideKey, collideSourceA), snapA, "原文一致时必须命中缓存");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(collideKey, "假想哈希碰撞内容-B"), null, "原文不一致时必须拒命防哈希碰撞");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(collideKey, collideSourceA), snapA, "碰撞拒命不得破坏原有效缓存项");

  const mdViewAst = parseTsxFile(path.join(MARKDOWN_ENGINE_DIR, "MarkdownView.tsx"));
  const peekCalls = [];
  walkAst(mdViewAst.program, node => {
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "peekSettledMarkdownSnapshot") {
      peekCalls.push(node.arguments.length);
    }
  });
  assert.ok(peekCalls.length >= 3, `MarkdownView.tsx 应至少有 3 处 peekSettledMarkdownSnapshot 调用，实际=${peekCalls.length}`);
  assert.ok(
    peekCalls.every(argCount => argCount >= 2),
    `MarkdownView.tsx 所有 peekSettledMarkdownSnapshot 调用必须传第二参数 text 防碰撞，实际参长=${JSON.stringify(peekCalls)}`,
  );

  // 3) 12 MiB 总字节预算 LRU 淘汰（含 HTML + Code + Table 字节估算，远低于 256 条即触发按字节淘汰）
  settledCacheMod.clearSettledMarkdownSnapshots();
  const largeKeys = [];
  const largeSources = [];
  const largeSnaps = [];
  // 每条含 60,000 字符 source + 60,000 字符 codeText + 60,000 字符 tableCell，单条估算约 1.2 MiB（12 条即超 12 MiB）
  for (let i = 0; i < 15; i += 1) {
    const src = `entry-${i}-${"m".repeat(60_000)}`;
    const key = settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: src });
    const snap = makeSizedSnap(src, { codeBody: `code-${i}-${"c".repeat(60_000)}`, tableCell: `cell-${i}-${"t".repeat(60_000)}` });
    largeKeys.push(key);
    largeSources.push(src);
    largeSnaps.push(snap);
  }
  for (let i = 0; i < 8; i += 1) {
    settledCacheMod.storeSettledMarkdownSnapshot(largeKeys[i], largeSnaps[i]);
  }
  const midStats = settledCacheMod.getSettledMarkdownCacheStats();
  assert.equal(midStats.entries, 8);
  assert.ok(
    midStats.totalBytes > 6 * 1024 * 1024 && midStats.totalBytes <= 12 * 1024 * 1024,
    `8 条大快照估算字节应处于 (6, 12] MiB，实际=${midStats.totalBytes}`,
  );
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(largeKeys[0], largeSources[0]), largeSnaps[0], "访问第 0 项刷新 LRU 热度");

  for (let i = 8; i < 15; i += 1) {
    settledCacheMod.storeSettledMarkdownSnapshot(largeKeys[i], largeSnaps[i]);
  }
  const postStats = settledCacheMod.getSettledMarkdownCacheStats();
  assert.ok(postStats.totalBytes <= 12 * 1024 * 1024, `写入 15 条大快照后 totalBytes 不得超过 12 MiB，实际=${postStats.totalBytes}`);
  assert.ok(postStats.entries < 15, `超出 12 MiB 预算时必须按字节驱逐旧项，实际 entries=${postStats.entries}`);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(largeKeys[0], largeSources[0]), largeSnaps[0], "刚刷新热度的第 0 项必须留在 12 MiB 预算内");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(largeKeys[1], largeSources[1]), null, "最久未用的第 1 项必须被 12 MiB 预算优先驱逐");
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(largeKeys[14], largeSources[14]), largeSnaps[14], "最新写入项必须保留");

  // 单条估算超过 12 MiB 的超大快照直接拒绝入缓存且不得撑破总字节预算
  const hugeBody = "h".repeat(2_200_000);
  const hugeKey = settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: "huge-snap-key" });
  const hugeSnap = makeSizedSnap("huge-snap-key", { codeBody: hugeBody, tableCell: hugeBody });
  settledCacheMod.storeSettledMarkdownSnapshot(hugeKey, hugeSnap);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(hugeKey, "huge-snap-key"), null, "单条超过 12 MiB 的快照不得入缓存");
  assert.ok(settledCacheMod.getSettledMarkdownCacheStats().totalBytes <= 12 * 1024 * 1024);

  // 4) pathsEpoch 淘汰路径敏感项精确扣减 totalBytes，no-implicit 项字节保留；authEpoch 变化归零
  settledCacheMod.clearSettledMarkdownSnapshots();
  const scopedSrc = `scoped-${"s".repeat(10_000)}`;
  const scopedKey = settledCacheMod.buildSettledMarkdownCacheKey({
    ...keyOpts,
    text: scopedSrc,
    verifyImplicitFileRefs: true,
    implicitFileRefCacheKey: '[1,"E:/repo-394","",""]',
  });
  const plainSrc = `plain-${"p".repeat(10_000)}`;
  const plainKey = settledCacheMod.buildSettledMarkdownCacheKey({ ...keyOpts, text: plainSrc });
  settledCacheMod.storeSettledMarkdownSnapshot(plainKey, makeSizedSnap(plainSrc));
  const plainOnlyBytes = settledCacheMod.getSettledMarkdownCacheStats().totalBytes;
  settledCacheMod.storeSettledMarkdownSnapshot(scopedKey, makeSizedSnap(scopedSrc));
  assert.ok(settledCacheMod.getSettledMarkdownCacheStats().totalBytes > plainOnlyBytes);
  settledCacheMod.bumpSettledMarkdownPathsEpoch();
  assert.equal(
    settledCacheMod.getSettledMarkdownCacheStats().totalBytes,
    plainOnlyBytes,
    "bumpSettledMarkdownPathsEpoch 淘汰路径敏感条目后 totalBytes 必须精确回落至 no-implicit 项字节数",
  );
  workerRuntime.reset();
  assert.equal(settledCacheMod.getSettledMarkdownCacheStats().totalBytes, 0, "authEpoch 变化清空缓存后 totalBytes 必须归零");
  settledCacheMod.clearSettledMarkdownSnapshots();
});

test("阶段 4（4-1 / UI-022 热点 2）：聊天定态闭合代码块复用共享 shikiHighlightCache、虚拟卸载重挂首帧零灰白命中、authEpoch 清空、12 MiB 封顶与 OPT-047 折行隔离", async () => {
  const executable = await findHeadlessBrowserExecutable();
  assert.ok(executable, "必须存在 Chromium/Edge 浏览器以运行阶段 4（4-1）聊天代码块跨卸载缓存回归测试");

  const virtualEntryId = "\0virtual:s4-chat-code-shiki-cache-entry.tsx";
  const virtualEntryCode = `
import React, { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  MAX_SHIKI_HIGHLIGHT_CACHE_BYTES,
  buildShikiHighlightCacheKey,
  clearCachedShikiHighlightStates,
  getCachedShikiHighlightStats,
  peekCachedShikiHighlightState,
  storeCachedShikiHighlightState,
} from "@/engines/highlight/index";
import { clearWrappedCodeBlocks, isCodeBlockWrapped } from "@/engines/markdown/htmlBlockCopyDelegation";
import { MarkdownView, readSyncedCachedCodeHighlight, resolveSettledCodeHighlightCacheKey } from "@/engines/markdown/MarkdownView";
import { workerRuntime } from "@/workers/runtime/workerRuntime";

interface HarnessSlot {
  readonly id: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly wrapScopeKey?: string;
  readonly mediaReadVersion?: number;
  readonly remoteImages?: ReadonlyArray<{ readonly source: string; readonly url: string }>;
}

function ChatCodeCacheHarness() {
  const [slots, setSlots] = useState<readonly HarnessSlot[]>([]);

  (window as any).__s4CodeCacheTest = {
    resetAll: () => {
      flushSync(() => setSlots([]));
      clearCachedShikiHighlightStates();
      clearWrappedCodeBlocks();
    },
    setSlotsSync: (nextSlots: readonly HarnessSlot[]) => {
      flushSync(() => setSlots(nextSlots));
      return nextSlots.map(slot => {
        const host = document.querySelector(\`[data-slot-id="\${slot.id}"]\`);
        const blockEl = host?.querySelector<HTMLElement>(".code-block") ?? null;
        const codeEl = host?.querySelector<HTMLElement>("pre > code") ?? null;
        const wrapBtn = host?.querySelector<HTMLButtonElement>("button.code-wrap-toggle") ?? null;
        return {
          id: slot.id,
          highlightComplete: codeEl?.dataset.highlightComplete ?? null,
          coloredTokenCount: codeEl?.querySelectorAll('[class*="elves-hl-"]').length ?? 0,
          isWrappedClass: blockEl?.classList.contains("is-wrapped") ?? false,
          wrapAriaPressed: wrapBtn?.getAttribute("aria-pressed") ?? null,
        };
      });
    },
    toggleWrapSync: (slotId: string) => {
      const btn = document.querySelector<HTMLButtonElement>(\`[data-slot-id="\${slotId}"] button.code-wrap-toggle\`);
      if (!btn) return null;
      flushSync(() => btn.click());
      const blockEl = document.querySelector<HTMLElement>(\`[data-slot-id="\${slotId}"] .code-block\`);
      return {
        isWrappedClass: blockEl?.classList.contains("is-wrapped") ?? false,
        wrapAriaPressed: btn.getAttribute("aria-pressed"),
      };
    },
    checkMediaRetryReloadOnVersionBump: () => {
      const imgMarkdown = "图片加载失败重试回归：![broken-shot](shot-must1.png)";
      const remoteImages = [{ source: "shot-must1.png", url: "/api/images/must1brokenimageplaceholder0001" }];
      const renderImageSlot = (mediaReadVersion: number) => {
        flushSync(() => setSlots([{ id: "must1-img-retry", text: imgMarkdown, streaming: false, mediaReadVersion, remoteImages }]));
      };
      renderImageSlot(1);
      const host = document.querySelector('[data-slot-id="must1-img-retry"]');
      const mdBlock = host?.querySelector<HTMLElement>(".md-block");
      const img = mdBlock?.querySelector<HTMLImageElement>("img.message-image");
      const htmlHadRetryBeforeError = Boolean(mdBlock?.innerHTML.includes("image-load-retry"));
      if (img) {
        if ((img as any).attachmentRecovery) {
          (img as any).attachmentRecovery.failed = true;
        }
        img.dispatchEvent(new Event("error"));
      }
      const retryBtn = mdBlock?.querySelector<HTMLButtonElement & { __elvesRetryReload?: () => void }>("button.image-load-retry");
      let reloadCalls = 0;
      if (retryBtn && typeof retryBtn.__elvesRetryReload === "function") {
        const origReload = retryBtn.__elvesRetryReload;
        retryBtn.__elvesRetryReload = () => {
          reloadCalls += 1;
          origReload();
        };
      }
      renderImageSlot(2);
      return {
        hadImg: Boolean(img),
        htmlHadRetryBeforeError,
        hadRetryBtn: Boolean(retryBtn),
        reloadCalls,
        restoredImgAfterBump: Boolean(mdBlock?.querySelector("img.message-image")),
      };
    },
    inspectCache: (lang: string, codeText: string) => {
      const key = buildShikiHighlightCacheKey(lang, codeText);
      const hit = peekCachedShikiHighlightState(key);
      return {
        key,
        hasHit: Boolean(hit),
        complete: hit?.complete ?? false,
        highlightedCount: hit?.highlightedCount ?? 0,
        stats: getCachedShikiHighlightStats(),
      };
    },
    bumpAuthEpoch: () => {
      const prevEpoch = workerRuntime.authEpoch;
      workerRuntime.reset();
      return {
        prevEpoch,
        nextEpoch: workerRuntime.authEpoch,
        stats: getCachedShikiHighlightStats(),
      };
    },
    checkPureHelpersAndByteCap: () => {
      clearCachedShikiHighlightStates();
      const closedBlock = { closed: true, partialTailLine: null, codeText: "const ok = 1;" };
      const settledKey = resolveSettledCodeHighlightCacheKey(closedBlock, "typescript", false);
      const streamingKey = resolveSettledCodeHighlightCacheKey(closedBlock, "typescript", true);
      const unclosedKey = resolveSettledCodeHighlightCacheKey({ ...closedBlock, closed: false }, "typescript", false);
      const partialKey = resolveSettledCodeHighlightCacheKey({ ...closedBlock, partialTailLine: "con" }, "typescript", false);

      const makeLargeState = (seed: string, lineCount: number) => {
        const lineText = \`export const \${seed} = "\${seed.repeat(2000)}";\`;
        const lines = Array.from({ length: lineCount }, (_, idx) => ({
          raw: \`\${idx}:\${lineText}\`,
          tokens: [{ text: \`\${idx}:\${lineText}\`, className: "elves-hl-d-addcff" }],
          stateOut: undefined,
        }));
        return {
          lang: "typescript",
          lines,
          highlightedCount: lineCount,
          complete: true,
          totalProcessedLines: lineCount,
        };
      };
      const bigA = makeLargeState("alpha", 125);
      const bigB = makeLargeState("bravo", 125);
      const bigC = makeLargeState("charlie", 125);
      const keyA = buildShikiHighlightCacheKey("typescript", "A");
      const keyB = buildShikiHighlightCacheKey("typescript", "B");
      const keyC = buildShikiHighlightCacheKey("typescript", "C");
      storeCachedShikiHighlightState(keyA, bigA);
      storeCachedShikiHighlightState(keyB, bigB);
      peekCachedShikiHighlightState(keyA);
      storeCachedShikiHighlightState(keyC, bigC);
      const stats = getCachedShikiHighlightStats();
      const syncedCheck = readSyncedCachedCodeHighlight(
        keyA,
        "typescript",
        bigA.lines.map(item => item.raw),
      );
      return {
        settledKey,
        streamingKey,
        unclosedKey,
        partialKey,
        maxBytes: MAX_SHIKI_HIGHLIGHT_CACHE_BYTES,
        totalBytes: stats.totalBytes,
        keptHotA: Boolean(syncedCheck),
        evictedOldB: peekCachedShikiHighlightState(keyB) === null,
        keptNewC: peekCachedShikiHighlightState(keyC) !== null,
        wrappedPolluted: isCodeBlockWrapped(keyA),
      };
    },
  };

  return (
    <div id="s4-chat-code-stage">
      {slots.map(slot => (
        <section key={slot.id} data-slot-id={slot.id}>
          <MarkdownView
            text={slot.text}
            streaming={slot.streaming}
            wrapScopeKey={slot.wrapScopeKey}
            mediaReadVersion={slot.mediaReadVersion}
            remoteImages={slot.remoteImages}
          />
        </section>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ChatCodeCacheHarness />);
`;

  const routes = await buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "s4-chat-code-shiki-cache-fixture",
    virtualEntryId,
    virtualEntryCode,
    entryFileName: "s4-code-cache.js",
    cssFileName: "s4-code-cache.css",
    htmlRoute: "/__s4-code-cache.html",
  });

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    respondVirtualFixtureRoute(res, routes, pathname);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser = null;
  let cdp = null;
  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-s4-code-cache-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `${baseUrl}/__s4-code-cache.html` });
    await waitForPageCondition(cdp, "Boolean(window.__s4CodeCacheTest)", { timeoutMs: 10000 });

    // 1) 纯辅助函数与 12 MiB LRU 字节封顶淘汰校验
    const pureRes = await cdp.eval("window.__s4CodeCacheTest.checkPureHelpersAndByteCap()");
    assert.equal(pureRes.settledKey, "typescript\0const ok = 1;", "定态闭合代码块必须生成 ${shikiLang}\\0${codeText} 共享缓存键");
    assert.equal(pureRes.streamingKey, "", "流式活跃尾块（streamingActive=true）不得生成定态缓存键");
    assert.equal(pureRes.unclosedKey, "", "未闭合代码块不得写入定态缓存");
    assert.equal(pureRes.partialKey, "", "存在未固化 partialTailLine 时不得写入定态缓存");
    assert.ok(pureRes.totalBytes <= pureRes.maxBytes, `LRU 字节淘汰后 totalBytes(${pureRes.totalBytes}) 必须 <= ${pureRes.maxBytes}`);
    assert.equal(pureRes.keptHotA, true, "刚刷新热度的缓存项 A 必须保留且通过 readSyncedCachedCodeHighlight 校验");
    assert.equal(pureRes.evictedOldB, true, "超过 12 MiB 上限时最久未用的 B 必须被驱逐");
    assert.equal(pureRes.keptNewC, true, "新写入的 C 必须保留");
    assert.equal(pureRes.wrappedPolluted, false);

    // 2) 聊天流式尾块（fileDocument=false, streaming=true）进行中不写缓存，收尾转定态（streaming=false）后立即写入共享 shikiHighlightCache
    await cdp.eval("window.__s4CodeCacheTest.resetAll()");
    const codeLines = [
      "export interface ScrollMetric {",
      "  readonly fps: number;",
      "  readonly heapDeltaMb: number;",
      "}",
      "export function formatMetric(m: ScrollMetric): string {",
      "  return `${m.fps.toFixed(1)}fps / ${m.heapDeltaMb}MB`;",
      "}",
    ];
    const codeBody = codeLines.join("\n");
    const chatMarkdown = `下面是定态复用的代码块：\n\n\`\`\`ts\n${codeBody}\n\`\`\``;
    const scopeTurn1 = "pane:main:th-s4-p01::turn-1::msg-1";
    const scopeTurn2 = "pane:main:th-s4-p01::turn-2::msg-2";

    await cdp.eval(
      `window.__s4CodeCacheTest.setSlotsSync([{ id: "turn-1-live", text: ${JSON.stringify(chatMarkdown)}, streaming: true, wrapScopeKey: ${JSON.stringify(scopeTurn1)} }])`,
    );
    await waitForPageCondition(cdp, `document.querySelector('[data-slot-id="turn-1-live"] pre > code')?.dataset.highlightComplete === "true"`, {
      timeoutMs: 8000,
    });
    const cacheDuringStream = await cdp.eval(`window.__s4CodeCacheTest.inspectCache("typescript", ${JSON.stringify(codeBody)})`);
    assert.equal(cacheDuringStream.hasHit, false, "流式尾块尚未结束（streaming=true）前不得提前污染定态 Shiki LRU");

    // 流式收尾（streaming: true -> false）：同一组件实例转入定态后必须将已完成高亮同步回写 shikiHighlightCache
    await cdp.eval(
      `window.__s4CodeCacheTest.setSlotsSync([{ id: "turn-1-live", text: ${JSON.stringify(chatMarkdown)}, streaming: false, wrapScopeKey: ${JSON.stringify(scopeTurn1)} }])`,
    );
    const cacheAfterSettle = await cdp.eval(`window.__s4CodeCacheTest.inspectCache("typescript", ${JSON.stringify(codeBody)})`);
    assert.equal(cacheAfterSettle.hasHit, true, "聊天定态闭合代码块（fileDocument=false && block.closed && !streaming）必须写入共享 shikiHighlightCache");
    assert.equal(cacheAfterSettle.complete, true);
    assert.equal(cacheAfterSettle.highlightedCount, codeLines.length);
    assert.equal(cacheAfterSettle.stats.entries, 1);

    // 3) 开启单块折行（OPT-047），随后模拟虚拟列表滚出卸载（slots=[]）再滚回重新挂载新实例：
    //    首帧 flushSync 同步提交后（零 rAF 等待）必须直接拿到完整着色 token + data-highlight-complete="true" 且保留折行态，缓存键仍为单条纯语言+代码文本
    const toggled = await cdp.eval(`window.__s4CodeCacheTest.toggleWrapSync("turn-1-live")`);
    assert.deepEqual(toggled, { isWrappedClass: true, wrapAriaPressed: "true" }, "点击换行按钮应启用单块折行");
    await cdp.eval(`window.__s4CodeCacheTest.setSlotsSync([])`);

    const remountFrame1 = await cdp.eval(
      `window.__s4CodeCacheTest.setSlotsSync([
        { id: "turn-1-remount", text: ${JSON.stringify(chatMarkdown)}, streaming: false, wrapScopeKey: ${JSON.stringify(scopeTurn1)} },
        { id: "turn-2-same-code", text: ${JSON.stringify(chatMarkdown)}, streaming: false, wrapScopeKey: ${JSON.stringify(scopeTurn2)} }
      ])`,
    );
    assert.equal(remountFrame1[0].highlightComplete, "true", "虚拟列表卸载重挂首帧绘制前必须同步命中缓存并标记 data-highlight-complete=true（零灰白退回）");
    assert.ok(remountFrame1[0].coloredTokenCount > 0, "重挂首帧绘制前必须同步填桶写入 .elves-hl-* 着色 span");
    assert.equal(remountFrame1[0].isWrappedClass, true, "OPT-047：已开启折行的代码块滚出再滚回必须保留 .is-wrapped");
    assert.equal(remountFrame1[0].wrapAriaPressed, "true", "OPT-047：重挂后换行按钮 aria-pressed 必须保持 true");

    assert.equal(remountFrame1[1].highlightComplete, "true", "另一轮相同代码（未开启折行）首帧必须复用同一 Shiki 缓存条目");
    assert.ok(remountFrame1[1].coloredTokenCount === remountFrame1[0].coloredTokenCount);
    assert.equal(remountFrame1[1].isWrappedClass, false, "OPT-047：折行状态按稳定块身份隔离，不得跨块串扰");
    assert.equal(remountFrame1[1].wrapAriaPressed, "false");

    const cacheAfterRemount = await cdp.eval(`window.__s4CodeCacheTest.inspectCache("typescript", ${JSON.stringify(codeBody)})`);
    assert.equal(cacheAfterRemount.stats.entries, 1, "折行开关状态绝不得混入 ${shikiLang}\\0${codeText} 缓存键产生重复缓存项");

    // 4) authEpoch 递增后缓存立即清空，绝不跨授权代次串用
    const epochRes = await cdp.eval("window.__s4CodeCacheTest.bumpAuthEpoch()");
    assert.equal(epochRes.nextEpoch, epochRes.prevEpoch + 1);
    assert.equal(epochRes.stats.entries, 0, "authEpoch 递增后共享 Shiki 缓存必须立即清空");
    const cacheAfterAuthBump = await cdp.eval(`window.__s4CodeCacheTest.inspectCache("typescript", ${JSON.stringify(codeBody)})`);
    assert.equal(cacheAfterAuthBump.hasHit, false, "authEpoch 递增后不得命中旧授权代次的缓存结果");

    // 5) MUST-1（LP-0622 / LP-0623）回归：block.html 原文不含 "image-load-retry"，但 DOM 存在图片加载失败动态替换后的 button.image-load-retry 时，
    //    mediaReadVersion 递增必须触发 __elvesRetryReload() 并恢复图片节点（改前 !block.html.includes("image-load-retry") 恒真导致死代码必红）
    const retryRes = await cdp.eval("window.__s4CodeCacheTest.checkMediaRetryReloadOnVersionBump()");
    assert.equal(retryRes.hadImg, true, "Markdown 必须渲染出 img.message-image");
    assert.equal(retryRes.htmlHadRetryBeforeError, false, "block.html 初始原文不得包含 image-load-retry");
    assert.equal(retryRes.hadRetryBtn, true, "图片触发 error 后必须动态替换为 button.image-load-retry");
    assert.equal(retryRes.reloadCalls, 1, "mediaReadVersion 递增（1 -> 2）必须触发 button.image-load-retry.__elvesRetryReload()");
    assert.equal(retryRes.restoredImgAfterBump, true, "触发自动重载后必须将失败占位恢复为 img.message-image");
  } finally {
    if (cdp) {
      try {
        await cdp.close();
      } catch {}
    }
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    await new Promise(resolve => server.close(resolve));
  }
});

test("UI-050: 首屏水合父子 useLayoutEffect 同步桥接零滞留与异步探活定态静默回填会话快照及 settledSnapshotCache", async () => {
  const executable = await findHeadlessBrowserExecutable();
  assert.ok(executable, "必须存在 Chromium/Edge 浏览器以运行 UI-050 首屏水合与定态回填回归测试");

  const virtualEntryId = "\0virtual:ui050-implicit-file-bridge-settle-entry.tsx";
  const virtualEntryCode = `
import React, { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderDocumentHtml } from "@/engines/markdown/incrementalEngine";
import { MarkdownView } from "@/engines/markdown/MarkdownView";
import type { ImplicitFileVerdict } from "@/engines/markdown/markdownRenderer";
import {
  buildSettledMarkdownCacheKey,
  bumpSettledMarkdownPathsEpoch,
  clearSettledMarkdownSnapshots,
  getSettledMarkdownCacheStats,
  peekSettledMarkdownSnapshot,
  snapshotHasPendingImplicitFileRefs,
} from "@/engines/markdown/settledSnapshotCache";

interface HarnessState {
  readonly mounted: boolean;
  readonly instanceKey: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly verifyImplicitFileRefs: boolean;
  readonly implicitFileRefOwnerKey: string | null;
  readonly implicitFileRefCacheKey: string | null;
  readonly mediaReadVersion: number;
  readonly fileDocument: boolean;
  readonly fileDocumentPath?: string;
}

const DEFAULT_VERIFY_CONFIG_SIGNATURE = ["0", "0", "", "", "0", "1", "", "", "", "", "", ""].join("\\u001D");
const pathVerdictCache = new Map<string, ImplicitFileVerdict>();
const pendingProbes: Array<{
  readonly paths: readonly string[];
  readonly resolve: (result: Map<string, ImplicitFileVerdict> | null) => void;
}> = [];
let hostRenderCount = 0;

function resolveCachedImplicitPath(filePath: string): ImplicitFileVerdict {
  return pathVerdictCache.has(filePath) ? (pathVerdictCache.get(filePath) ?? null) : null;
}

function enqueueImplicitProbe(paths: readonly string[]): Promise<Map<string, ImplicitFileVerdict> | null> {
  return new Promise(resolve => {
    pendingProbes.push({ paths: [...paths], resolve });
  });
}

function readDomAudit() {
  const host = document.getElementById("ui050-stage");
  const pendingEls = [...(host?.querySelectorAll<HTMLElement>(".pending-file-reference, [data-pending-file-path]") ?? [])];
  const fileLinks = [...(host?.querySelectorAll<HTMLAnchorElement>("a.local-file-reference.message-file-reference") ?? [])];
  return {
    pendingCount: pendingEls.length,
    pendingPaths: pendingEls.map(el => el.dataset.pendingFilePath || ""),
    linkCount: fileLinks.length,
    links: fileLinks.map(link => ({
      path: link.dataset.localFilePath || "",
      inTable: Boolean(link.closest("table")),
      hasDocIcon: Boolean(link.querySelector(':scope > .ui-icon[data-icon="document"]')),
    })),
  };
}

function Ui050Harness() {
  hostRenderCount += 1;
  const [state, setState] = useState<HarnessState>({
    mounted: false,
    instanceKey: "inst-1",
    text: "",
    streaming: false,
    verifyImplicitFileRefs: false,
    implicitFileRefOwnerKey: null,
    implicitFileRefCacheKey: null,
    mediaReadVersion: 1,
    fileDocument: false,
  });

  (window as any).__ui050Test = {
    bumpPathsEpoch: () => bumpSettledMarkdownPathsEpoch(),
    resetAll: () => {
      pathVerdictCache.clear();
      pendingProbes.length = 0;
      clearSettledMarkdownSnapshots();
      flushSync(() =>
        setState({
          mounted: false,
          instanceKey: "inst-reset",
          text: "",
          streaming: false,
          verifyImplicitFileRefs: false,
          implicitFileRefOwnerKey: null,
          implicitFileRefCacheKey: null,
          mediaReadVersion: 1,
          fileDocument: false,
        }),
      );
      hostRenderCount = 0;
    },
    commitState: (patch: Partial<HarnessState>) => {
      flushSync(() => setState(prev => ({ ...prev, ...patch })));
      return {
        hostRenderCount,
        pendingProbeCount: pendingProbes.length,
        probedPathsFlat: pendingProbes.flatMap(item => item.paths),
        dom: readDomAudit(),
        cacheStats: getSettledMarkdownCacheStats(),
      };
    },
    setCachedVerdicts: (entries: ReadonlyArray<readonly [string, ImplicitFileVerdict]>) => {
      for (const [k, v] of entries) {
        if (v === null) pathVerdictCache.delete(k);
        else pathVerdictCache.set(k, v);
      }
    },
    resolveAllPendingProbes: async (verdictEntries: ReadonlyArray<readonly [string, ImplicitFileVerdict]>, writeCache = true) => {
      if (writeCache) {
        for (const [k, v] of verdictEntries) {
          if (v !== null) pathVerdictCache.set(k, v);
        }
      }
      const map = new Map<string, ImplicitFileVerdict>(verdictEntries);
      const snapshotProbes = pendingProbes.splice(0, pendingProbes.length);
      for (const item of snapshotProbes) {
        const sub = new Map<string, ImplicitFileVerdict>();
        for (const p of item.paths) {
          if (map.has(p)) sub.set(p, map.get(p)!);
        }
        item.resolve(sub);
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      return {
        hostRenderCount,
        dom: readDomAudit(),
        cacheStats: getSettledMarkdownCacheStats(),
      };
    },
    peekVerifiedSettledSnapshot: (expectedText: string, implicitFileRefCacheKey: string) => {
      const settledCacheKey = buildSettledMarkdownCacheKey({
        text: expectedText,
        streaming: false,
        fileDocument: false,
        configSignature: DEFAULT_VERIFY_CONFIG_SIGNATURE,
        verifyImplicitFileRefs: true,
        implicitFileRefCacheKey,
      });
      const snap = peekSettledMarkdownSnapshot(settledCacheKey, expectedText);
      return {
        settledCacheKey,
        hit: Boolean(snap),
        hasPending: snap ? snapshotHasPendingImplicitFileRefs(snap) : null,
        html: snap ? renderDocumentHtml(snap) : "",
      };
    },
  };

  return (
    <div id="ui050-stage">
      {state.mounted ? (
        <MarkdownView
          key={state.instanceKey}
          text={state.text}
          streaming={state.streaming}
          fileDocument={state.fileDocument}
          fileDocumentPath={state.fileDocumentPath}
          documentTarget={state.fileDocument ? { authEpoch: 1, scopeKey: "thread:ui050-doc", targetId: "tab-ui050", revision: "r1" } : undefined}
          mediaReadVersion={state.mediaReadVersion}
          verifyImplicitFileRefs={state.verifyImplicitFileRefs}
          implicitFileRefOwnerKey={state.implicitFileRefOwnerKey}
          implicitFileRefCacheKey={state.implicitFileRefCacheKey}
          resolveImplicitFileRef={resolveCachedImplicitPath}
          probeImplicitFileRefs={enqueueImplicitProbe}
        />
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Ui050Harness />);
`;

  const routes = await buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "ui050-implicit-file-bridge-settle-fixture",
    virtualEntryId,
    virtualEntryCode,
    entryFileName: "ui050-bridge.js",
    cssFileName: "ui050-bridge.css",
    htmlRoute: "/__ui050-bridge.html",
  });

  const fixtureServer = http.createServer((req, res) => respondVirtualFixtureRoute(res, routes, new URL(req.url || "/", "http://127.0.0.1").pathname));
  await new Promise(done => fixtureServer.listen(0, "127.0.0.1", done));
  const fixtureOrigin = `http://127.0.0.1:${fixtureServer.address().port}`;
  const closeSafely = async target => {
    try {
      await target?.close?.();
    } catch {}
  };

  let ui050Browser = null;
  let cdp = null;
  try {
    ui050Browser = await launchHeadlessBrowserProcess({ executablePath: executable, prefix: "elves-ui050-bridge-", windowSize: "1280,860" });
    cdp = new CdpClient(ui050Browser.pageWsUrl);
    await Promise.all([cdp.send("Page.enable"), cdp.send("Runtime.enable")]);
    await cdp.send("Page.navigate", { url: `${fixtureOrigin}/__ui050-bridge.html` });
    await waitForPageCondition(cdp, "Boolean(window.__ui050Test)", { timeoutMs: 10000 });

    const mixedDoc = [
      "已将 `assets/harness/resource-revision.txt` 递增并校验构建产物。",
      "",
      "| 检查文件 | 用途 |",
      "| --- | --- |",
      "| `scripts/check-arch-ratchets.mjs` | 架构棘轮 |",
    ].join("\n");
    const cacheScope = '[1,"E:/repo-ui050","",""]';

    // 1) 首屏水合父子 useLayoutEffect 时序（verifyImplicitFileRefs: false -> true 同实例切换）：
    //    子组件 HtmlBlockView 与 TableBlockView 先于父组件 MarkdownView 执行 useIsomorphicLayoutEffect，
    //    必须在当次 flushSync 提交周期内立即读到最新 verifyImplicitFileRefs=true 与 probeImplicitFileRefs 并发起探活。
    await cdp.eval("window.__ui050Test.resetAll()");
    const mountUnverified = await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-hydration",
        text: ${JSON.stringify(mixedDoc)},
        streaming: false,
        verifyImplicitFileRefs: false,
        implicitFileRefOwnerKey: null,
        implicitFileRefCacheKey: null,
      })`,
    );
    assert.equal(mountUnverified.pendingProbeCount, 0);

    const hydratedCommit = await cdp.eval(
      `window.__ui050Test.commitState({
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-main",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    assert.equal(hydratedCommit.dom.pendingCount, 2, "水合帧尚未返回探活真值前，段落与表格路径均处于 pending-file-reference");
    assert.deepEqual(
      [...new Set(hydratedCommit.probedPathsFlat)].sort(),
      ["assets/harness/resource-revision.txt", "scripts/check-arch-ratchets.mjs"],
      "UI-050 根因 A：同实例 verifyImplicitFileRefs false->true 提交帧内，HtmlBlockView 与 TableBlockView 必须同步读到最新桥接并发起探活（绝不得因读旧闭包而漏探）",
    );

    // 2) 异步探活定态后静默回填 MARKDOWN_SESSIONS_BY_TOKEN 与 settledSnapshotCache（零 setState 重渲染、同实例重算不回退、重挂载首帧直出 <a> + 图标）
    await cdp.eval("window.__ui050Test.resetAll()");
    const coldMount = await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-settle-backfill",
        text: ${JSON.stringify(mixedDoc)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-main",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    assert.equal(coldMount.dom.pendingCount, 2);
    const cacheBeforeSettle = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(mixedDoc)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(cacheBeforeSettle.hit, false, "含 data-pending-file-path 的未定态快照严禁提前写入 settledSnapshotCache");
    const rendersBeforeSettle = coldMount.hostRenderCount;

    const afterAsyncSettle = await cdp.eval(
      `window.__ui050Test.resolveAllPendingProbes([
        ["assets/harness/resource-revision.txt", true],
        ["scripts/check-arch-ratchets.mjs", true],
      ])`,
    );
    assert.equal(afterAsyncSettle.hostRenderCount, rendersBeforeSettle, "异步探活定态回填必须纯内存静默完成，严禁调用 setState 触发额外重渲染");
    assert.equal(afterAsyncSettle.dom.pendingCount, 0, "段落与表格内的待定隐式路径必须全部原位升级完毕");
    assert.equal(afterAsyncSettle.dom.linkCount, 2);
    assert.equal(
      afterAsyncSettle.dom.links.every(item => item.hasDocIcon),
      true,
      "升级后的段落与表格文件芯片均须挂出 .ui-icon[data-icon='document']",
    );

    const peekAfterSettle = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(mixedDoc)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(peekAfterSettle.hit, true, "UI-050：peekSettledMarkdownSnapshot(settledCacheKey, text) 必须立即命中回填后的定态快照");

    // 2b) F3：在途 pathsEpoch 推进后自愈补探定态回填必须使用当前最新代次键（不得写入旧代次死键导致重挂 MISS）
    await cdp.eval("window.__ui050Test.resetAll()");
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-epoch-bump",
        text: ${JSON.stringify(mixedDoc)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-main",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    await cdp.eval("window.__ui050Test.bumpPathsEpoch()");
    await cdp.eval(
      `window.__ui050Test.resolveAllPendingProbes([
        ["assets/harness/resource-revision.txt", true],
        ["scripts/check-arch-ratchets.mjs", true],
      ])`,
    );
    const peekAfterEpochBump = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(mixedDoc)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(peekAfterEpochBump.hit, true, "UI-050(F3): pathsEpoch 在途推进后定态回填必须命中最新代次键而非写入旧代次死键");

    // 回到主验证实例继续同实例重渲染与重挂验证
    await cdp.eval("window.__ui050Test.resetAll()");
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-settle-backfill-2",
        text: ${JSON.stringify(mixedDoc)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-main",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    await cdp.eval(
      `window.__ui050Test.resolveAllPendingProbes([
        ["assets/harness/resource-revision.txt", true],
        ["scripts/check-arch-ratchets.mjs", true],
      ])`,
    );
    assert.equal(peekAfterSettle.hasPending, false, "回填后的定态快照不得残留 data-pending-file-path");
    assert.doesNotMatch(peekAfterSettle.html, /data-pending-file-path|pending-file-reference/, "定态快照 HTML 不得残留待定占位");
    assert.match(
      peekAfterSettle.html,
      /class="local-file-reference message-file-reference/,
      "定态快照 HTML 必须直出 a.local-file-reference.message-file-reference",
    );

    // 同实例后续无关属性重渲染（验证 MARKDOWN_SESSIONS_BY_TOKEN.get(token).snapshot 已被静默替换为定态快照，且清空 pathVerdictCache 也不回退旧 <code>）
    await cdp.eval(
      `window.__ui050Test.setCachedVerdicts([
        ["assets/harness/resource-revision.txt", null],
        ["scripts/check-arch-ratchets.mjs", null],
      ])`,
    );
    const sameInstanceRerender = await cdp.eval(`window.__ui050Test.commitState({ mediaReadVersion: 2 })`);
    assert.equal(sameInstanceRerender.dom.pendingCount, 0, "同实例后续提交必须复用已回填的定态 session.snapshot，绝不回退 pending-file-reference");
    assert.equal(sameInstanceRerender.dom.linkCount, 2);
    assert.equal(
      sameInstanceRerender.dom.links.every(item => item.hasDocIcon),
      true,
      "同实例重渲染后绘制前必须保持 .ui-icon[data-icon='document']",
    );

    // 卸载后用相同参数重新挂载新实例（即便 pathVerdictCache 已空，仅靠 settledSnapshotCache O(1) 命中也必须在首帧同步直出 <a> + 文档图标）
    await cdp.eval(`window.__ui050Test.commitState({ mounted: false })`);
    const remountFrame1 = await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-remounted-from-settled-cache",
      })`,
    );
    assert.equal(remountFrame1.pendingProbeCount, 0, "命中定态 settledSnapshotCache 重挂首帧不得再残留待探活节点");
    assert.equal(remountFrame1.dom.pendingCount, 0, "折叠重挂首帧不得回退 code.pending-file-reference（根治 +15px 宽度横跳）");
    assert.equal(remountFrame1.dom.linkCount, 2);
    assert.deepEqual(
      remountFrame1.dom.links,
      [
        { path: "assets/harness/resource-revision.txt", inTable: false, hasDocIcon: true },
        { path: "scripts/check-arch-ratchets.mjs", inTable: true, hasDocIcon: true },
      ],
      "重挂载首帧 useIsomorphicLayoutEffect 必须在绘制前同步挂出段落与表格的 .ui-icon[data-icon='document']",
    );

    // 3) 边界保护断言：
    // 3a) 部分未定态（2 个路径仅返回 1 个，另 1 个仍为 null 未定态）时严禁把半定态脏快照写入 settledSnapshotCache
    await cdp.eval("window.__ui050Test.resetAll()");
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-partial",
        text: ${JSON.stringify(mixedDoc)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-partial",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    const partialRes = await cdp.eval(`window.__ui050Test.resolveAllPendingProbes([["assets/harness/resource-revision.txt", true]])`);
    assert.equal(partialRes.dom.pendingCount, 1, "未返回真值的第二条路径仍保持待定态");
    const partialPeek = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(mixedDoc)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(partialPeek.hit, false, "仍含未定态 data-pending-file-path 时严禁写入 settledSnapshotCache");

    // 3b) streaming: true（首段已滑入 settledBlocks 触发探活定态，但整条消息仍在流式中）严禁回写定态缓存
    await cdp.eval("window.__ui050Test.resetAll()");
    const streamingDoc = "首段 `assets/harness/resource-revision.txt` 已冻结。\n\n第二段仍在流式输出中";
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-streaming",
        text: ${JSON.stringify(streamingDoc)},
        streaming: true,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-stream",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    const streamSettleRes = await cdp.eval(`window.__ui050Test.resolveAllPendingProbes([["assets/harness/resource-revision.txt", true]])`);
    assert.equal(streamSettleRes.cacheStats.entries, 0, "streaming: true 期间绝不得提前写入 settledSnapshotCache");

    // 3c) 异步回调返回前组件已换文本或换配置：不得将旧文本快照误写进缓存或污染新文本会话
    await cdp.eval("window.__ui050Test.resetAll()");
    const textOld = "旧文本 `assets/harness/resource-revision.txt`";
    const textNew = "新文本不含任何待探活路径";
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-switch-text",
        text: ${JSON.stringify(textOld)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-switch",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    const afterSwitchText = await cdp.eval(`window.__ui050Test.commitState({ text: ${JSON.stringify(textNew)} })`);
    assert.equal(afterSwitchText.cacheStats.entries, 1);
    const afterLateOldProbe = await cdp.eval(`window.__ui050Test.resolveAllPendingProbes([["assets/harness/resource-revision.txt", true]])`);
    assert.equal(afterLateOldProbe.cacheStats.entries, 1);
    const oldTextPeek = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(textOld)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(oldTextPeek.hit, false, "组件已切换文本后，旧探活迟到返回不得误写旧快照到 settledSnapshotCache");

    // 换配置（verifyImplicitFileRefs: true -> false）后旧探活迟到返回同样不得误写旧配置缓存
    await cdp.eval("window.__ui050Test.resetAll()");
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-switch-config",
        text: ${JSON.stringify(textOld)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-cfg",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    await cdp.eval(`window.__ui050Test.commitState({ verifyImplicitFileRefs: false })`);
    await cdp.eval(`window.__ui050Test.resolveAllPendingProbes([["assets/harness/resource-revision.txt", true]])`);
    const oldCfgPeek = await cdp.eval(`window.__ui050Test.peekVerifiedSettledSnapshot(${JSON.stringify(textOld)}, ${JSON.stringify(cacheScope)})`);
    assert.equal(oldCfgPeek.hit, false, "组件已切换配置签名后，旧探活迟到返回不得误写旧配置缓存");

    // 3d) 异步回调返回前组件已卸载：不得误写 settledSnapshotCache
    await cdp.eval("window.__ui050Test.resetAll()");
    await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-unmount-before-settle",
        text: ${JSON.stringify(textOld)},
        streaming: false,
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-unmount",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    await cdp.eval(`window.__ui050Test.commitState({ mounted: false })`);
    const afterUnmountedProbe = await cdp.eval(`window.__ui050Test.resolveAllPendingProbes([["assets/harness/resource-revision.txt", true]])`);
    assert.equal(afterUnmountedProbe.cacheStats.entries, 0, "组件卸载后迟到探活回调严禁写入 settledSnapshotCache");

    // 3e) 长文件分片（isLongFile: true, >8 KiB）与 WorkerDocument（useDocumentWorker: true, >16 KiB）模式边界保护
    await cdp.eval("window.__ui050Test.resetAll()");
    const mediumLongDoc = Array.from({ length: 120 }, (_, idx) => `## 节 ${idx}\n\n引用 \`assets/harness/resource-revision.txt\` 中等分片文档段落。\n`).join(
      "\n",
    );
    const workerLongDoc = Array.from({ length: 260 }, (_, idx) => `## 节 ${idx}\n\n引用 \`assets/harness/resource-revision.txt\` 大文档 Worker 段落。\n`).join(
      "\n",
    );
    const mediumMount = await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-medium-long-file",
        text: ${JSON.stringify(mediumLongDoc)},
        streaming: false,
        fileDocument: true,
        fileDocumentPath: "docs/medium-long.md",
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-doc",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    assert.equal(mediumMount.pendingProbeCount, 0, "isLongFile=true 分片解析模式不触发聊天隐式路径探活回写");
    const workerMount = await cdp.eval(
      `window.__ui050Test.commitState({
        mounted: true,
        instanceKey: "inst-worker-long-file",
        text: ${JSON.stringify(workerLongDoc)},
        streaming: false,
        fileDocument: true,
        fileDocumentPath: "docs/worker-long.md",
        verifyImplicitFileRefs: true,
        implicitFileRefOwnerKey: "owner:ui050-doc",
        implicitFileRefCacheKey: ${JSON.stringify(cacheScope)},
      })`,
    );
    assert.equal(workerMount.pendingProbeCount, 0, "useDocumentWorker=true 模式不触发聊天隐式路径探活回写");
  } finally {
    await closeSafely(cdp);
    await closeSafely(ui050Browser);
    await new Promise(done => fixtureServer.close(done));
  }
});
