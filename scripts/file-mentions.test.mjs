// 行内 @ 工作区文件/目录提及（方案 A1 青绿无底框，编辑区与气泡 100% 同款）专项单元测试：
// 1. 纯规则模块：格式化（含空格/目录）、提取（跳过代码块/行内代码/邮箱/非法路径/32 项上限）、同名消歧、Codex Mention 去重与 4 键草稿序列化；
// 2. 触发与粘贴：readAtQuery 防邮箱误触与引号含空格支持 + parsePastedFileMentionsFromHtml 无 DOMParser 安全降级；
// 3. markdownRenderer：气泡三态渲染（存在/不存在/待探活）、防误伤邮箱/代码、跨项目绝对路径/WSL UNC 与 DOMPurify uponSanitizeAttribute 白名单；
// 4. 序列化与保序：composerPrompt 同 _offset 混排 @file + $skill 按 _order 保序及 Unicode 码点 promptRange；
// 5. 本地文件右键动作与打开方式缓存：目录禁止放行「打开文件」/独立窗口、普通文件正常放行、缓存去重与实例过滤；
// 6. @ 候选弹窗组件（ComposerAutocompleteMenu）：禁用 hover title 保留 aria-label、分配稳定 W-30 option id 与 W-33 外层兜底滚动；
// 7. 跨项目单草稿对齐 Codex App：fileMentions.projectId、quotes.sourceProjectId、失效 Skill 剥离与 prosemirror-prompt.js::syncPmSkillMentions；
// 8. 主题对比度、6 处 /api/workspace/mention-search 端点契约与 ARCH-R45 表驱动单测。

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer as createWorkspaceViteServer } from "vite";
import "./harness-test-safety.mjs";

import { appearanceContrastRatio, appearanceThemeColors, mixColor } from "../assets/harness/features/appearance/theme.js";
import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  extractInlineFileMentionPaths,
  fileMentionDisplayKey,
  formatFileMentionToken,
  isMentionOwnedByInlineFileMentions,
  normalizeAbsoluteFileMentionPath,
  normalizeFileMentionEntry,
  normalizeFileMentionPath,
  parseFileMentionPath,
  sameFileMentionsList,
  scanInlineFileMentions,
  serializeFileMentionDraftEntry,
  validFileMentionSelection,
} from "../assets/harness/features/composer/file-mentions.js";
import { normalizeQuoteInput, sameQuoteSignature, serializeQuotesPayload } from "../assets/harness/features/quotes/model.js";
import { Marked, Renderer, marked } from "marked";
import { findCalls, getMemberPath, getPropertyKeyName, hasAstNode, parseTsxFile, stripModuleSyntaxWithAst, unwrapTsExpr } from "./harness-ast.mjs";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetRoot = path.join(rootDir, "assets/harness");

const { readAtQuery } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
const { parsePastedFileMentionsFromHtml, readAtQuery: protocolReadAtQuery } = await importWorkspaceModule(
  "apps/elves-workspace/src/protocol/composer/composer-rules.ts",
);
const { composerPrompt } = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/prompt-serializer.ts");
const { createMarkdownRenderer } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdownRenderer.ts");
const { adaptDraftForProjectSwitch, createNewChatDraftSlot } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
const { getAutocompleteOptionId, queuedMessageInputDraft, routeQuoteForComposer } = await importWorkspaceModule(
  "apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts",
);
const { filterFileMentionCandidates } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
const {
  canShowOpenInSeparateWindow,
  canShowWorkspaceOpenIn,
  computeOpenInMenuPosition,
  createOpenInTargetsCache,
  filterOpenInTargetsForInstance,
  resolveBrowserOpenStrategy,
  resolveLocalFileContextActions,
  resolveOpenInCliOccupancyDecision,
} = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");

function applyDomPurifyConfig(html, config) {
  if (!config) return String(html);
  const allowedAttrs = new Set(Array.isArray(config.ALLOWED_ATTR) ? config.ALLOWED_ATTR : []);
  const forbidTags = new Set(Array.isArray(config.FORBID_TAGS) ? config.FORBID_TAGS : []);
  const forbidAttrs = new Set(Array.isArray(config.FORBID_ATTR) ? config.FORBID_ATTR : []);
  let out = String(html);
  for (const tag of forbidTags) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), "");
    out = out.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }
  out = out.replace(/<([a-z0-9-]+)([^>]*)>/gi, (_m, tag, attrsStr) => {
    if (!attrsStr) return `<${tag}>`;
    const kept = [];
    for (const am of attrsStr.matchAll(/\s+([a-z0-9:-]+)(?:\s*=\s*"([^"]*)")?/gi)) {
      const attrName = am[1].toLowerCase();
      if (attrName.startsWith("on") || forbidAttrs.has(attrName)) continue;
      if (allowedAttrs.size > 0 && !allowedAttrs.has(attrName)) continue;
      kept.push(am[2] !== undefined ? ` ${am[1]}="${am[2]}"` : ` ${am[1]}`);
    }
    return `<${tag}${kept.join("")}>`;
  });
  return out;
}

function createTestMarkdownRenderer({ onAddHook = null, onSanitize = null } = {}) {
  return createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({
      addHook(name, fn) {
        onAddHook?.(name, fn);
      },
      sanitize(html, config) {
        onSanitize?.(html, config);
        return applyDomPurifyConfig(html, config);
      },
    }),
  });
}

test("[行内 @文件提及] 纯规则：格式化、提取、防误伤、同名消歧、4 键序列化与 Codex 去重", () => {
  // 1) 路径规范化与格式化
  assert.equal(normalizeFileMentionPath("crates\\elves-harness\\src\\quote_refs.rs"), "crates/elves-harness/src/quote_refs.rs");
  assert.equal(normalizeFileMentionPath("assets/harness/features/quotes/"), "assets/harness/features/quotes");
  assert.deepEqual(parseFileMentionPath("assets/harness/features/quotes/"), {
    path: "assets/harness/features/quotes",
    isDirHint: true,
  });
  assert.equal(normalizeFileMentionPath("../secret.txt"), "");
  assert.equal(normalizeFileMentionPath(".git/config"), "");
  assert.equal(normalizeFileMentionPath("C:\\Windows\\win.ini"), "");

  assert.equal(formatFileMentionToken("crates/elves-harness/src/quote_refs.rs", false), "@crates/elves-harness/src/quote_refs.rs");
  assert.equal(formatFileMentionToken("assets/harness/features/quotes", true), "@assets/harness/features/quotes/");
  assert.equal(formatFileMentionToken("docs/产品 设计/需求 评审.md", false), '@"docs/产品 设计/需求 评审.md"');

  // 2) 正文提取：跳过邮箱、行内反引号、围栏代码块与非法路径
  const mixedText = [
    "通知 user@example.com，对比 @crates/elves-harness/src/quote_refs.rs 与（@assets/harness/features/quotes/）",
    '并更新 @"docs/产品 设计/需求 评审.md"，注意 `@src/in_code.rs` 与 @../outside.txt、@.git/HEAD 均不能提取：',
    "```ts",
    '@Component("x") // @assets/harness/style.css',
    "```",
  ].join("\n");
  const extracted = extractInlineFileMentionPaths(mixedText);
  assert.deepEqual(extracted, [
    { path: "crates/elves-harness/src/quote_refs.rs", isDirHint: false },
    { path: "assets/harness/features/quotes", isDirHint: true },
    { path: "docs/产品 设计/需求 评审.md", isDirHint: false },
  ]);

  // 3) 32 条上限截断
  const manyText = Array.from({ length: 40 }, (_, i) => `@src/file_${i}.rs`).join(" ");
  assert.equal(extractInlineFileMentionPaths(manyText).length, MAX_FILE_MENTIONS);

  // 4) 同名文件动态消歧
  const map = computeFileMentionDisplayMap([
    "crates/elves-harness/src/claude_local/mod.rs",
    "crates/elves-harness/src/antigravity/mod.rs",
    "crates/elves-harness/src/quote_refs.rs",
    "assets/harness/features/quotes/",
  ]);
  assert.deepEqual(map.get("crates/elves-harness/src/claude_local/mod.rs"), {
    prefix: "claude_local/",
    base: "mod.rs",
    fullText: "claude_local/mod.rs",
  });
  assert.deepEqual(map.get("crates/elves-harness/src/antigravity/mod.rs"), {
    prefix: "antigravity/",
    base: "mod.rs",
    fullText: "antigravity/mod.rs",
  });
  assert.deepEqual(map.get("crates/elves-harness/src/quote_refs.rs"), {
    prefix: "",
    base: "quote_refs.rs",
    fullText: "quote_refs.rs",
  });
  assert.deepEqual(map.get("assets/harness/features/quotes"), {
    prefix: "",
    base: "quotes/",
    fullText: "quotes/",
  });

  // 5) 严格 4 键草稿序列化（对齐 queue_input.rs 白名单）
  const serialized = serializeFileMentionDraftEntry(
    {
      path: "crates/elves-harness/src/quote_refs.rs",
      name: "quote_refs.rs",
      isDir: false,
      unresolved: true,
      _offset: 12,
      extra: "drop-me",
    },
    100,
  );
  assert.deepEqual(Object.keys(serialized).sort(), ["_offset", "isDir", "name", "path"]);
  assert.equal(sameFileMentionsList([serialized], [{ ...serialized }]), true);

  // 6) Codex 原生 UserInput::Mention 去重（保护暂存上传目录不被误吞）
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\repo\\crates\\elves-harness\\src\\quote_refs.rs", "对比 @crates/elves-harness/src/quote_refs.rs", "E:\\repo"),
    true,
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions(
      "C:\\Users\\demo\\AppData\\Local\\Elves\\desktop-input-files\\abc\\quote_refs.rs",
      "对比 @crates/elves-harness/src/quote_refs.rs",
      "E:\\repo",
    ),
    false,
    "暂存上传目录附件绝不能被行内文件去重误吞",
  );
});

test("[行内 @文件提及] readAtQuery 防邮箱误触与引号含空格支持 + 无 DOMParser 安全降级", () => {
  assert.equal(readAtQuery("user@example.com", 16, 16), null, "邮箱绝不触发 @ 菜单");
  assert.equal(readAtQuery("foo@bar", 7, 7), null, "标识符中间 @ 不触发");
  assert.equal(protocolReadAtQuery({ value: "user@example.com", selectionStart: 16, selectionEnd: 16 }), null, "协议层 readAtQuery 邮箱绝不触发");
  assert.equal(protocolReadAtQuery({ value: "foo@bar", selectionStart: 7, selectionEnd: 7 }), null, "协议层 readAtQuery 标识符中间 @ 不触发");

  const atStart = readAtQuery("@qref", 5, 5);
  assert.deepEqual(atStart, { trigger: "@", query: "qref", raw: "qref", quoted: false, start: 0, end: 5 });
  assert.deepEqual(protocolReadAtQuery({ value: "@qref", selectionStart: 5, selectionEnd: 5 }), {
    query: "qref",
    raw: "qref",
    quoted: false,
    start: 0,
    end: 5,
  });

  const afterCn = readAtQuery("对比，@model", 9, 9);
  assert.deepEqual(afterCn, { trigger: "@", query: "model", raw: "model", quoted: false, start: 3, end: 9 });
  assert.deepEqual(protocolReadAtQuery({ value: "对比，@model", selectionStart: 9, selectionEnd: 9 }), {
    query: "model",
    raw: "model",
    quoted: false,
    start: 3,
    end: 9,
  });

  const quoted = readAtQuery('更新 @"docs/产品 设计', 15, 15);
  assert.deepEqual(quoted, { trigger: "@", query: "docs/产品 设计", raw: '"docs/产品 设计', quoted: true, start: 3, end: 15 });
  assert.deepEqual(protocolReadAtQuery({ value: '更新 @"docs/产品 设计', selectionStart: 15, selectionEnd: 15 }), {
    query: "docs/产品 设计",
    raw: '"docs/产品 设计',
    quoted: true,
    start: 3,
    end: 15,
  });

  // Node 无 DOMParser 时安全返回 null 不抛异常
  assert.equal(
    parsePastedFileMentionsFromHtml(
      '<div><span data-elves-file-mention="1" data-file-mention-path="crates/elves-harness/src/quote_refs.rs">quote_refs.rs</span></div>',
    ),
    null,
    "无 DOMParser 环境须安全降级返回 null",
  );
  assert.equal(parsePastedFileMentionsFromHtml(""), null, "空 HTML 返回 null");
});

test("[行内 @文件提及] markdown-renderer：气泡三态渲染、防误伤代码/邮箱与 DOMPurify 白名单", () => {
  const registeredHooks = [];
  let capturedSanitizeConfig = null;
  const { markdown } = createTestMarkdownRenderer({
    onAddHook: (name, fn) => registeredHooks.push({ name, fn }),
    onSanitize: (_html, config) => {
      if (config && Array.isArray(config.ALLOWED_ATTR)) capturedSanitizeConfig = config;
    },
  });

  const verdicts = new Map([
    ["crates/elves-harness/src/quote_refs.rs", true],
    ["assets/harness/features/quotes", true],
    ["docs/产品 设计/需求 评审.md", true],
    ["crates/elves-harness/src/deleted.rs", false],
  ]);
  const assistantHtml = markdown('安全文本 <script>alert(1)</script><a href="#x" onclick="evil()" style="color:red">xss</a>', [], {
    userMessage: false,
  });
  const html = markdown(
    '检查 @crates/elves-harness/src/quote_refs.rs、@assets/harness/features/quotes/、@"docs/产品 设计/需求 评审.md"、@crates/elves-harness/src/deleted.rs、@README.md，通知 dev@elves.app，代码 `@src/a.rs`。\n\n```ts\n@Component("x") // @assets/harness/style.css\n```',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: p => (verdicts.has(p) ? verdicts.get(p) : null),
    },
  );

  assert.ok(capturedSanitizeConfig, "markdown-renderer 必须向 DOMPurify.sanitize 传入显式白名单配置");
  assert.ok(registeredHooks.length >= 1, "markdown-renderer 必须注册 DOMPurify 钩子");
  assert.equal(capturedSanitizeConfig.ALLOW_DATA_ATTR, false, "必须关闭全局 ALLOW_DATA_ATTR 防止任意 data-* 透传");
  assert.equal(capturedSanitizeConfig.ALLOW_UNKNOWN_PROTOCOLS, false, "必须禁用未知协议");
  for (const attr of [
    "data-elves-file-mention",
    "data-file-mention-path",
    "data-file-mention-dir",
    "data-file-mention-unresolved",
    "data-pending-file-mention",
  ]) {
    assert.ok(capturedSanitizeConfig.ALLOWED_ATTR.includes(attr), `DOMPurify ALLOWED_ATTR 必须包含 ${attr}`);
  }
  assert.ok(
    capturedSanitizeConfig.ADD_URI_SAFE_ATTR.includes("data-file-mention-path"),
    "ADD_URI_SAFE_ATTR 必须保护 data-file-mention-path 不被 Windows 盘符/冒号误剥离",
  );
  for (const tag of ["script", "iframe", "svg", "style"]) {
    assert.ok(capturedSanitizeConfig.FORBID_TAGS.includes(tag), `FORBID_TAGS 必须禁用 <${tag}>`);
  }
  assert.ok(capturedSanitizeConfig.FORBID_ATTR.includes("style"), "FORBID_ATTR 必须禁用内联 style");
  assert.doesNotMatch(assistantHtml, /<script\b|<a\b[^>]*onclick=|<a\b[^>]*style=/i, "Markdown 输出不得包含未转义脚本或危险属性");
  assert.match(assistantHtml, /&lt;script&gt;/i, "原始 HTML 标签须被转义为安全文本");
  const sanitizedDirect = applyDomPurifyConfig(
    '<script>alert(1)</script><a href="#x" onclick="evil()" style="color:red" data-evil="1">xss</a><span data-elves-file-mention="1" data-file-mention-path="C:/a.ts">a.ts</span>',
    capturedSanitizeConfig,
  );
  assert.doesNotMatch(
    sanitizedDirect,
    /<script|alert\(1\)|onclick=|style=|data-evil=/i,
    "捕获的 DOMPurify 白名单配置必须剥离脚本、事件属性、内联样式与非白名单 data-*",
  );
  assert.match(sanitizedDirect, /data-elves-file-mention="1"[^>]*data-file-mention-path="C:\/a\.ts"/, "白名单配置必须放行行内文件提及 data 属性");

  // 确认存在 -> 可点击 <a> 青绿无底框芯片（含普通路径、目录带尾 / 与含空格引号路径）
  assert.match(
    html,
    /<a class="inline-file message-file-mention" href="#project-file" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/quote_refs\.rs"/,
  );
  assert.match(html, /data-file-mention-path="assets\/harness\/features\/quotes" data-file-mention-dir="true"/);
  assert.match(html, /data-file-mention-path="docs\/产品 设计\/需求 评审\.md" data-file-mention-dir="false"/);
  // 确认不存在 -> 灰字降级 <span>
  assert.match(
    html,
    /<span class="inline-file message-file-mention" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/deleted\.rs"[^>]*data-file-mention-unresolved="true"/,
  );
  // 未命中缓存 -> 待探活 pending-file-mention（根目录单文件名 @README.md 也正常识别）
  assert.match(
    html,
    /<span class="inline-file message-file-mention pending-file-mention" data-elves-file-mention="1" data-file-mention-path="README\.md"[^>]*data-pending-file-mention="true"/,
  );
  // 邮箱、行内代码、代码块绝不误变芯片
  assert.doesNotMatch(html, /data-file-mention-path="(?:example|elves\.app|src\/a\.rs|assets\/harness\/style\.css)/);

  // 非用户消息（AI 回复）不触发 @ 文件提及
  const aiHtml = markdown("参考 @crates/elves-harness/src/quote_refs.rs", [], {
    userMessage: false,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true,
  });
  assert.doesNotMatch(aiHtml, /message-file-mention/);
});

test("[行内 @文件提及] 主题对比度：--file-mention-text 浅/深色对编辑区与用户气泡均 >= 4.5:1", () => {
  for (const mode of ["light", "dark"]) {
    const background = mode === "dark" ? "#171717" : "#ffffff";
    const foreground = mode === "dark" ? "#ececec" : "#1f1f1f";
    const colors = appearanceThemeColors(mode, {
      accent: mode === "dark" ? "#7cc0ff" : "#2563a6",
      background,
      foreground,
      contrast: mode === "dark" ? 60 : 45,
    });
    assert.ok(colors["file-mention-text"], `${mode} 模式应输出 file-mention-text`);
    const composerBg = colors["composer-bg"];
    const bubbleBg = mixColor(background, foreground, 0.05);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], composerBg) >= 4.5, `${mode} 编辑区对比度须 >= 4.5`);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], bubbleBg) >= 4.5, `${mode} 用户气泡对比度须 >= 4.5`);
  }
});

test("[行内 @文件提及] 6 处 /api/workspace/mention-search 端点与样式同款契约校验", async () => {
  const [httpApiRs, channelsRs, devHarness, androidOrigin, channelsMod] = await Promise.all([
    readFile(path.join(rootDir, "crates/elves-harness/src/http_api.rs"), "utf8"),
    readFile(path.join(rootDir, "crates/elves-harness/src/channels.rs"), "utf8"),
    readFile(path.join(rootDir, "scripts/dev-harness.mjs"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java"), "utf8"),
    import("../assets/harness/channels.js"),
  ]);
  for (const [name, content] of [
    ["http_api.rs", httpApiRs],
    ["channels.rs", channelsRs],
    ["dev-harness.mjs", devHarness],
    ["ServiceOrigin.java", androidOrigin],
  ]) {
    assert.match(content, /\/api\/workspace\/mention-search/, `${name} 必须同步登记 /api/workspace/mention-search`);
  }
  assert.ok(
    channelsMod.WORKSPACE_READ_ENDPOINTS.some(entry => entry?.path === "/api/workspace/mention-search") &&
      channelsMod.WORKSPACE_READ_ENDPOINT_BY_PATH.has("/api/workspace/mention-search"),
    "channels.js 必须同步登记 /api/workspace/mention-search 读端点",
  );
  const css = loadHarnessCss();
  assert.ok(css.getProperties("--file-mention-text").length > 0, "样式表须声明 --file-mention-text @property");
  const inlineFileRules = css.findRules(".inline-file", { media: null });
  assert.ok(
    inlineFileRules.some(rule => rule.declarations.some(d => d.prop === "color" && d.value.includes("--file-mention-text"))),
    "编辑区文件芯片须应用 --file-mention-text 样式",
  );
  assert.ok(
    inlineFileRules.some(
      rule =>
        rule.declarations.some(d => d.prop === "color" && d.value.includes("--file-mention-text")) &&
        rule.declarations.every(d => d.prop !== "background" && d.prop !== "background-color"),
    ),
    "编辑区与气泡共享 .inline-file 青绿无底框样式（无 background/background-color，应用 --file-mention-text）",
  );
  assert.ok(css.findRules(".inline-file-dir-prefix", { media: null }).length > 0, "重名消歧父目录弱化样式 .inline-file-dir-prefix 须存在");
  const { markdown } = createTestMarkdownRenderer();
  const sampleChipHtml = markdown("检查 @src/a.rs", [], { userMessage: true, verifyImplicitFileRefs: true, resolveImplicitFileRef: () => true });
  assert.match(sampleChipHtml, /class="inline-file message-file-mention"/, "气泡芯片须同时携带 .inline-file 与 .message-file-mention 共享样式类");
});

test("[行内 @文件提及] 第 1 轮审查回归：停顿字符、未闭合引号、4空格缩进、转义引号/星号、目录类型校正与 _order 保序", () => {
  // 1) 逗号/分号/中文引号停顿 + 未闭合 @" 不吞同行 + 4 空格缩进不误判围栏
  const r1Extracted = extractInlineFileMentionPaths('查看“@src/a.rs”,@src/b.rs;@src/c.rs!@"unclosed @src/d.rs\n    ```\n@src/e.rs');
  assert.deepEqual(
    r1Extracted.map(x => x.path),
    ["src/a.rs", "src/b.rs", "src/c.rs", "src/d.rs", "src/e.rs"],
  );

  // 2) 气泡渲染：引号内转义引号/Markdown 星号不拆词 + 逗号分隔 + 目录真实类型校正
  const { markdown } = createTestMarkdownRenderer();
  const kindMap = new Map([
    ['docs/a "b".md', { exists: true, kind: "file" }],
    ["docs/a *b*.md", { exists: true, kind: "file" }],
    ["crates/elves-harness", { exists: true, kind: "directory" }],
    ["src/a.rs", { exists: true, kind: "file" }],
    ["src/b.rs", { exists: true, kind: "file" }],
  ]);
  const r1Html = markdown('对比 @"docs/a \\"b\\".md"、@"docs/a *b*.md"、@crates/elves-harness、@src/a.rs,@src/b.rs', [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: (p, opts) => {
      if (!kindMap.has(p)) return null;
      const entry = kindMap.get(p);
      return opts?.includeDirectories ? entry : entry.kind === "file";
    },
  });
  assert.match(r1Html, /data-file-mention-path="docs\/a &quot;b&quot;\.md"/, "含转义引号的路径必须渲染为芯片");
  assert.match(r1Html, /data-file-mention-path="docs\/a \*b\*\.md"/, "含 Markdown 星号的路径必须不被拆词");
  assert.match(
    r1Html,
    /data-file-mention-path="crates\/elves-harness" data-file-mention-dir="true"[^>]*><span class="inline-file-name">elves-harness\/<\/span>/,
    "无尾斜杠目录按真实 kind 校正为目录并补尾 /",
  );
  assert.match(r1Html, /data-file-mention-path="src\/a\.rs"/);
  assert.match(r1Html, /data-file-mention-path="src\/b\.rs"/);

  // 3) 相同 _offset 混排 @a.js + $skill-x + @b.js 严格按 _order 保序
  const orderedPrompt = composerPrompt(" ", [{ name: "skill-x", path: "/skills/skill-x/SKILL.md", _offset: 0, _order: 1 }], "codex", [
    { path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 },
    { path: "src/b.js", name: "b.js", isDir: false, _offset: 0, _order: 2 },
  ]);
  assert.equal(orderedPrompt, "@src/a.js [$skill-x](/skills/skill-x/SKILL.md) @src/b.js", "同 offset 混排必须按 _order 保持原始顺序");

  // 4) 紧贴行内 token 后的 @path 不得误变芯片，加粗内部 **@src/a.rs** 正常变芯片，sameFileMentionsList 感知 _order 互换
  const boundaryHtml = markdown("合法 **@src/a.rs**；非法 `code`@src/b.rs、**bold**@src/b.rs、[link](https://example.com)@src/b.rs", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => ({ exists: true, kind: "file" }),
  });
  assert.match(
    boundaryHtml,
    /<strong><a class="inline-file message-file-mention"[^>]*data-file-mention-path="src\/a\.rs"/,
    "加粗内部 **@src/a.rs** 应渲染为芯片",
  );
  assert.doesNotMatch(boundaryHtml, /data-file-mention-path="src\/b\.rs"/, "紧贴反引号/加粗/链接后的 @path 绝不能绕过边界检查误变芯片");
  assert.equal(
    sameFileMentionsList(
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 }],
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 1 }],
    ),
    false,
    "同偏移 _order 变化时 sameFileMentionsList 必须判定为已修改",
  );
});

test("[会话右键引用提速] WSL/mnt 兜底首帧即现引用项、目录禁用打开文件与全站打开方式缓存去重", async () => {
  // 1) openInModel.ts::resolveLocalFileContextActions 在工作区文件兜底阶段首帧即包含引用与复制，目录严格禁开文件/独立窗口
  const fileMenu = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: false,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
    scopeMatchesCurrent: true,
  });
  const fileActionIds = fileMenu.actions.map(a => a.id);
  assert.ok(fileActionIds.includes("quote-file"), "工作区文件首帧菜单须包含 quote-file");
  assert.equal(fileMenu.actions.find(a => a.id === "quote-file")?.label, "引用此文件到输入框");
  assert.ok(fileActionIds.includes("open-file"), "普通文件须开放 open-file");
  assert.ok(fileActionIds.includes("open-window"), "桌面端普通文件须开放独立窗口预览");
  assert.equal(fileMenu.showSeparatorBeforeCopy, true, "复制项上方存在打开/引用项时应展示分隔线");
  assert.equal(
    resolveLocalFileContextActions({
      isDesktopClient: true,
      isWideDesktop: true,
      isAndroid: false,
      workspaceOpenIn: true,
      isDirectory: false,
      canOpenFile: true,
      canOpenWindow: true,
      canOpenBrowser: false,
      canQuote: true,
      hasAbsolutePath: true,
      hasRelativePath: true,
      scopeMatchesCurrent: false,
    }).actions.length,
    0,
    "切换授权/会话后旧菜单不得借用当前身份打开",
  );
  assert.equal(
    canShowOpenInSeparateWindow({ isDesktopClient: true, isWideDesktop: true, workspaceOpenIn: true, isDirectory: false }),
    true,
    "桌面端宽屏本机工作区普通文件允许独立窗口",
  );
  assert.equal(
    canShowOpenInSeparateWindow({ isDesktopClient: true, isWideDesktop: true, workspaceOpenIn: true, isDirectory: true }),
    false,
    "目录严禁放行独立文件预览窗口",
  );
  assert.equal(resolveBrowserOpenStrategy(true), "android-in-app", "Android 必须走应用内浏览器");
  assert.equal(resolveBrowserOpenStrategy(false), "system-default", "桌面/网页走系统默认浏览器");

  // 2) 全站右键菜单提速：open-in 缓存命中复用、并发 getOrFetch 在途去重、TTL 失效与按实例过滤
  const now = 1_000;
  const cache = createOpenInTargetsCache(30_000);
  let fetchCount = 0;
  let resolveFetch;
  const fetcher = () => {
    fetchCount += 1;
    return new Promise(resolve => {
      resolveFetch = resolve;
    });
  };
  const p1 = cache.getOrFetch("scope-1:repo:src/a.ts", fetcher, { now });
  const p2 = cache.getOrFetch("scope-1:repo:src/a.ts", fetcher, { now });
  assert.equal(fetchCount, 1, "prefetch 与展开二级菜单并发调用应复用同一在途请求");
  resolveFetch({
    targets: [
      { target: "vscode", label: "VS Code", available: true },
      { target: "defaultApp", label: "Default app", available: true },
      { target: "cursor", label: "Cursor", available: true },
    ],
    preferredTarget: "vscode",
  });
  const [entry1, entry2] = await Promise.all([p1, p2]);
  assert.deepEqual(
    entry1.targets.map(t => t.target),
    ["vscode", "defaultApp", "cursor"],
  );
  assert.deepEqual(entry2.targets, entry1.targets);
  assert.deepEqual(
    cache.peek("scope-1:repo:src/a.ts", entry1.at + 10_000)?.targets.map(t => t.target),
    ["vscode", "defaultApp", "cursor"],
    "TTL 内再次右键应 0ms 同步命中缓存",
  );
  assert.equal(cache.peek("scope-1:repo:src/a.ts", entry1.at + 31_000), null, "超过 TTL 后缓存失效");
  cache.set("scope-1:repo:src/b.ts", { targets: entry1.targets }, now);
  cache.invalidateAll();
  assert.equal(cache.peek("scope-1:repo:src/b.ts", now), null, "invalidateAll 后立即清空全部缓存");

  const filtered = filterOpenInTargetsForInstance(
    [
      { target: "vscode", label: "VS Code", available: true },
      { target: "wsl", label: "WSL", available: true },
      { target: "codexCli", label: "Codex CLI", available: true },
      { target: "claudeCli", label: "Claude CLI", available: true },
      { target: "antigravityCli", label: "Antigravity CLI", available: true },
    ],
    { backend: "claude", instanceId: "claude:wsl:wsl-elves-us", wslDistribution: "wsl-elves-us" },
  );
  assert.equal(
    filtered.some(t => t.target === "claudeCli"),
    true,
    "Claude WSL 实例保留 claudeCli",
  );
  assert.equal(
    filtered.some(t => t.target === "wsl"),
    true,
    "WSL 实例保留纯 WSL 系统入口",
  );
  assert.equal(
    filtered.some(t => t.target === "codexCli"),
    false,
    "Claude 实例屏蔽 codexCli",
  );
  assert.equal(
    filtered.some(t => t.target === "antigravityCli"),
    false,
    "Claude 实例屏蔽 antigravityCli",
  );
  assert.equal(canShowWorkspaceOpenIn({ isDesktopClient: true, workspaceOpenIn: true, thread: { id: "t-1", viewKind: "main" } }), true);
  assert.equal(canShowWorkspaceOpenIn({ isDesktopClient: false, workspaceOpenIn: true, thread: { id: "t-1", viewKind: "main" } }), false);

  const pos = computeOpenInMenuPosition({
    groupRect: { left: 1150, right: 1260, top: 200, bottom: 230 },
    viewportWidth: 1280,
    viewportHeight: 800,
    menuWidth: 178,
    menuHeight: 160,
  });
  assert.ok(pos.left >= 8 && pos.left + 178 <= 1272, "二级打开方式菜单水平坐标不得越界视口");
  assert.equal(
    resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", elvesOwnsSession: true, sessionRunning: true }).kind,
    "blocked_running",
    "Elves 正在执行任务时禁止关闭占用并在终端打开",
  );
  assert.equal(
    resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", elvesOwnsSession: true, sessionRunning: false }).kind,
    "confirm_release",
    "Elves 空闲持有会话时需先确认关闭占用再在终端打开",
  );
  assert.equal(
    resolveOpenInCliOccupancyDecision({ targetId: "claudeCli", externalWriter: { owner: "terminal" } }).kind,
    "blocked_external",
    "外部应用占用时提示已在另一个应用中打开",
  );
});

test("[R1-P1] ARCH-005 目录链接禁止误放行「打开文件」与独立文件预览窗口，普通文件正常放行", () => {
  // 1) 目录兜底阶段与服务端显式声明 isDirectory=true 均禁止 open-file 与 open-window，保留「引用此目录到输入框」
  const dirMenu = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: true,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    dirMenu.actions.some(a => a.id === "open-file"),
    false,
    "目录链接严禁误放行「打开文件」",
  );
  assert.equal(
    dirMenu.actions.some(a => a.id === "open-window"),
    false,
    "目录链接严禁误放行独立文件预览窗口",
  );
  assert.equal(
    dirMenu.actions.some(a => a.id === "open-browser"),
    false,
    "目录链接严禁误放行浏览器打开",
  );
  assert.equal(
    dirMenu.actions.some(a => a.id === "quote-file" && a.label === "引用此目录到输入框"),
    true,
    "目录链接须保留「引用此目录到输入框」",
  );

  // 2) 项目外普通文件禁止引用带路径，保留复制绝对路径
  const outsideFile = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: false,
    canOpenWindow: false,
    canOpenBrowser: false,
    canQuote: false,
    hasAbsolutePath: true,
    hasRelativePath: false,
  });
  assert.equal(
    outsideFile.actions.some(a => a.id === "quote-file"),
    false,
    "项目外文件严禁暴露工作区引用入口",
  );

  // 3) 工作区内普通文件正常放行打开文件与桌面端独立窗口打开
  const normalFile = resolveLocalFileContextActions({
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: false,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    normalFile.actions.some(a => a.id === "open-file"),
    true,
    "普通文件必须正常提供「打开文件」",
  );
  assert.equal(
    normalFile.actions.some(a => a.id === "open-window"),
    true,
    "普通文件在桌面端必须提供独立窗口打开",
  );
});

test("[行内 @文件提及] @ 候选弹窗菜单项禁用 hover 提示（移除全部 title，保留 aria-label、W-30 稳定 id 与 W-33 外层滚动）", async () => {
  const menuSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerAutocompleteMenu.tsx"), "utf8");

  // 1) 文件候选过滤与稳定 W-30 option ID 契约
  const files = filterFileMentionCandidates(
    [
      { path: "scripts/harness-source.mjs", isDir: false, modified: true },
      { path: "assets/harness", isDir: true },
      { path: "docs/other.md", isDir: false },
    ],
    "harness",
  );
  assert.equal(files.length, 2, "应匹配两个候选工作区文件/目录");
  const optId0 = getAutocompleteOptionId("ac-main", `file::${files[0].path}`);
  const optId1 = getAutocompleteOptionId("ac-main", `file::${files[1].path}`);
  assert.notEqual(optId0, optId1, "相邻候选的 ARIA option id 必须唯一");
  assert.match(optId0, /^ac-main-opt-[A-Za-z0-9_-]+$/, "option id 仅包含合法安全字符");

  // 1b) P1-2 回归：后端返回的驼峰/子序列模糊缩写候选（如 @RLV -> ReaderListViews.tsx）不得被前端二次过滤误杀
  const fuzzyFiles = filterFileMentionCandidates(
    [
      { path: "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx", isDir: false },
      { path: "apps/elves-workspace/src/workspace/reader/ReaderListViewsParts.tsx", isDir: false },
      { path: "docs/other.md", isDir: false },
    ],
    "RLV",
  );
  assert.equal(fuzzyFiles.length, 2, "@RLV 驼峰模糊缩写必须保留后端命中的 ReaderListViews 候选并剔除无关项");
  assert.equal(fuzzyFiles[0].path, "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx");

  const multiWordFiles = filterFileMentionCandidates(
    [
      { path: "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx", isDir: false },
      { path: "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx", isDir: false },
      { path: "docs/other.md", isDir: false },
    ],
    "reader views",
  );
  assert.equal(multiWordFiles.length, 1, '@"reader views" 引号内多词查询必须保留同时命中各分词的候选');
  assert.equal(multiWordFiles[0].path, "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx");

  // 2) 源码与模板契约：@ 候选菜单区禁止 title 属性、保留 aria-label、外层采用 overflow-y-auto（W-33）且不抢焦点
  const filesListBlock = menuSource.slice(menuSource.indexOf('data-role="autocomplete-files-list"'));
  assert.equal(/\btitle=/.test(filesListBlock), false, "@ 文件候选菜单项及其子节点均不得包含 title 属性");
  assert.match(filesListBlock, /aria-label=\{file\.isDir \? `目录 \$\{file\.path\}` : `文件 \$\{file\.path\}`\}/, "@ 候选须保留完整 aria-label");
  assert.match(filesListBlock, /id=\{optionId\}/, "@ 候选必须输出稳定 W-30 option id");
  assert.match(menuSource, /role="listbox"[\s\S]*overflow-y-auto/, "W-33：补全浮层外层必须支持 overflow-y-auto 极端低视口兜底滚动");
  assert.equal(/role="listbox"[\s\S]{0,360}overflow-hidden/.test(menuSource), false, "W-33：禁止在补全浮层外层写死 overflow-hidden 阻断滚动");
});

test("[跨项目单草稿对齐 Codex App] fileMentions.projectId 与 quotes.sourceProjectId 透传及失效 Skill 提交剥离", async () => {
  // 1) fileMention 跨项目 projectId 规整、序列化与变更比对
  const entryA = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-a", _offset: 3, _order: 1 }, 20);
  const entryB = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-b", _offset: 3, _order: 1 }, 20);
  const entryPlain = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, _offset: 3 }, 20);
  assert.equal(entryA?.projectId, "proj-a");
  assert.equal("projectId" in entryPlain, false, "无来源项目时不冗余输出 projectId");
  assert.equal(sameFileMentionsList([entryA], [entryB]), false, "不同来源项目的同名相对路径应视为变更");
  assert.deepEqual(serializeFileMentionDraftEntry(entryA, 20), {
    path: "src/main.rs",
    name: "main.rs",
    isDir: false,
    projectId: "proj-a",
    _offset: 3,
    _order: 1,
  });

  // 2) 工作区引用 sourceProjectId 规整、序列化、路由与去重签名
  const qA = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-a", lineStart: 1, text: "const x = 1;" });
  const qB = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-b", lineStart: 1, text: "const x = 1;" });
  const qMsg = normalizeQuoteInput({ kind: "message", sourceProjectId: "proj-a", text: "普通消息引用" });
  assert.equal(qA?.sourceProjectId, "proj-a");
  assert.equal(qMsg?.sourceProjectId, undefined, "非工作区引用不附带 sourceProjectId");
  assert.equal(sameQuoteSignature(qA, qB), false, "跨项目同路径引用不应被去重误合并");
  const serializedQuotes = serializeQuotesPayload([qA]);
  assert.equal(serializedQuotes[0]?.sourceProjectId, "proj-a");

  const routedCrossProject = routeQuoteForComposer(
    { kind: "file", sourcePath: "src/app.js", lineStart: 2, lineEnd: 4, text: "const x = 1;" },
    { currentProjectId: "proj-a", currentThreadId: "t-1" },
  );
  assert.equal(routedCrossProject.ok, true);
  assert.equal(routedCrossProject.placement, "top", "带路径文件引用固定路由至顶部引用栏");
  assert.equal(routedCrossProject.topQuote?.sourceProjectId, "proj-a", "切项目引用必须记住来源项目 ID");

  // 3) 切项目单草稿保留正文/文件提及/引用，并将不可用 Skill 标记为 unresolved + 空 path（提交时剥离）
  const baseDraft = createNewChatDraftSlot({
    projectId: "proj-a",
    text: "执行检查",
    fileMentions: [{ path: "src/main.rs", projectId: "proj-a" }],
    quotes: [routedCrossProject.topQuote],
    skills: [
      { name: "valid-skill", path: "/repo/.agents/skills/valid/SKILL.md" },
      { name: "stale-skill", path: "/repo/.agents/skills/stale/SKILL.md" },
    ],
  });
  const switchedDraft = adaptDraftForProjectSwitch(baseDraft, "proj-b", {
    availableSkillPaths: ["/repo/.agents/skills/valid/SKILL.md"],
    availableSkillNames: ["valid-skill"],
  });
  assert.equal(switchedDraft.text, "执行检查", "切项目不得清空新建单草稿正文");
  assert.equal(switchedDraft.fileMentions[0]?.projectId, "proj-a", "切项目保留原文件提及与 projectId");
  assert.equal(switchedDraft.quotes[0]?.sourceProjectId, "proj-a", "切项目保留原工作区引用与 sourceProjectId");
  assert.equal(switchedDraft.skills.find(s => s.name === "valid-skill")?.unresolved, false);
  assert.equal(switchedDraft.skills.find(s => s.name === "stale-skill")?.unresolved, true);
  assert.equal(switchedDraft.skills.find(s => s.name === "stale-skill")?.path, "", "不可用 Skill 降级空 path 以便提交剥离");
  const submittableSkills = switchedDraft.skills.filter(s => !s.unresolved && Boolean(s.path));
  assert.deepEqual(
    submittableSkills.map(s => s.name),
    ["valid-skill"],
    "提交载荷必须剥离 path 为空的失效灰态 Skill",
  );

  // 4) 留存真源 prosemirror-prompt.js 导出 syncPmSkillMentions 契约（原生 ESM 导入，不直读 JS 源码）
  const pmMod = await import("../assets/harness/features/composer/prosemirror-prompt.js");
  assert.equal(typeof pmMod.syncPmSkillMentions, "function", "prosemirror-prompt.js 必须导出 syncPmSkillMentions");
});

test("[跨项目 @file 收口] 绝对路径气泡渲染与去重、跨项目重名消歧与 Windows↔WSL 互通", () => {
  const { markdown } = createTestMarkdownRenderer();

  // 1) 跨项目绝对路径（Windows / WSL / 含空格目录）在已发送用户气泡中直接渲染青绿文件芯片，不被当前工作区探活误标不存在
  const absHtml = markdown(
    '请对比 @E:/code/projA/src/main.rs、@"E:/code/my proj/docs/" 与 @/mnt/e/code/projB/README.md，忽略 @/etc/../passwd 与 @E:/repo/.git/config',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: () => false,
    },
  );
  assert.match(absHtml, /class="inline-file message-file-mention"[^>]*data-file-mention-path="E:\/code\/projA\/src\/main\.rs"/);
  assert.match(absHtml, /data-file-mention-path="E:\/code\/my proj\/docs" data-file-mention-dir="true"/);
  assert.match(absHtml, /data-file-mention-path="\/mnt\/e\/code\/projB\/README\.md"/);
  assert.doesNotMatch(absHtml, /data-file-mention-unresolved="true"/, "服务端已核验的跨项目绝对路径不得被当前工作区探活标灰");
  assert.doesNotMatch(absHtml, /data-file-mention-path="[^"]*passwd"/, "含 .. 的越界绝对路径必须拒绝渲染为芯片");
  assert.doesNotMatch(absHtml, /data-file-mention-path="[^"]*\.git\/config"/, "含 .git 的路径必须拒绝渲染为芯片");

  // 2) Codex 原生 UserInput::Mention 去重支持跨项目绝对路径及 Windows <-> WSL 互通归一化
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projA\\src\\main.rs", "查看 @E:/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    true,
    "Windows 绝对路径跨项目 @file 应去重对应的 Codex 原生 Mention",
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projA\\src\\main.rs", "查看 @/mnt/e/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    true,
    "WSL 投影路径跨项目 @file 应与宿主机 Windows 路径互通去重",
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projC\\src\\main.rs", "查看 @E:/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    false,
    "不同项目路径的 Mention 不得误去重",
  );

  // 3) 跨项目重名消歧：编辑区同相对路径跨项目前置项目名，已发送气泡跨项目绝对路径按差异父目录消歧
  const editorMap = computeFileMentionDisplayMap([
    { path: "README.md", isDir: false, projectId: "proj-a", projectName: "Alpha" },
    { path: "README.md", isDir: false, projectId: "proj-b", projectName: "Beta" },
  ]);
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-a"))?.fullText, "Alpha/README.md");
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-b"))?.fullText, "Beta/README.md");

  const bubbleMap = computeFileMentionDisplayMap([
    { path: "E:/code/projA/README.md", isDir: false },
    { path: "E:/code/projB/README.md", isDir: false },
  ]);
  assert.equal(bubbleMap.get("E:/code/projA/README.md")?.fullText, "projA/README.md");
  assert.equal(bubbleMap.get("E:/code/projB/README.md")?.fullText, "projB/README.md");
});

test("[第 2 轮架构收敛回归] WSL UNC 气泡属性保留与安全边界、promptRange Unicode 码点计数与不配对括号自动加引号", async () => {
  const { normalizeWslUncFileReference } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);

  // 1) normalizeWslUncFileReference 放行合法 WSL UNC，拒绝公网协议相对 URL 与越界路径
  assert.deepEqual(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/home/u/app.ts"), {
    path: "//wsl.localhost/Ubuntu/home/u/app.ts",
    name: "app.ts",
    line: null,
  });
  assert.deepEqual(normalizeWslUncFileReference("//WSL$/Ubuntu-24.04/workspace/README.md"), {
    path: "//wsl$/Ubuntu-24.04/workspace/README.md",
    name: "README.md",
    line: null,
  });
  assert.equal(normalizeWslUncFileReference("//example.com/evil.js"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/../etc/passwd"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/repo/.git/config"), null);

  // 2) WSL UNC 芯片经 DOMPurify uponSanitizeAttribute 校验后仍保留 data-local-file-path 与 data-file-mention-path
  const hooks = [];
  const { markdown } = createTestMarkdownRenderer({
    onAddHook: (name, fn) => hooks.push({ name, fn }),
  });
  const html = markdown("对比 @//wsl.localhost/Ubuntu/home/u/projA/app.ts", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => false,
  });
  assert.match(html, /data-file-mention-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  assert.match(html, /data-local-file-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  const attrHook = hooks.find(h => h.name === "uponSanitizeAttribute")?.fn;
  assert.equal(typeof attrHook, "function");
  const mentionNode = {
    tagName: "A",
    classList: { contains: cls => cls === "message-file-mention" },
  };
  const localPathData = {
    attrName: "data-local-file-path",
    attrValue: "//wsl.localhost/Ubuntu/home/u/projA/app.ts",
    keepAttr: true,
  };
  attrHook(mentionNode, localPathData);
  assert.equal(localPathData.keepAttr, true, "DOMPurify uponSanitizeAttribute 必须保留 WSL UNC 的 data-local-file-path");
  const evilData = {
    attrName: "data-local-file-path",
    attrValue: "//example.com/evil.js",
    keepAttr: true,
  };
  attrHook(mentionNode, evilData);
  assert.equal(evilData.keepAttr, false, "DOMPurify 必须继续拒绝公网协议相对 URL");

  // 3) WSL UNC 与 //wsl$/ 去重归一化
  assert.equal(
    isMentionOwnedByInlineFileMentions("\\\\wsl.localhost\\Ubuntu\\home\\u\\projA\\app.ts", "看下 @//wsl$/Ubuntu/home/u/projA/app.ts", "E:/code/projB"),
    true,
  );

  // 4) LP-0058（搬自 6072e9be6 scripts/file-mentions.test.mjs:1412-1432）：
  //    queuedMessageInputDraft：前文手打 @README.md + 同项目 @README.md + 乱序跨项目 fileMentions 均精确匹配恢复
  assert.equal(typeof queuedMessageInputDraft, "function", "LP-0058：composerFileMentions.ts 必须导出 queuedMessageInputDraft");
  const restored = queuedMessageInputDraft({
    text: "手打 @README.md 和 @README.md 再看 @E:/projA/README.md 与 @E:/projA/src/b.ts",
    context: {
      skills: [],
      composerDraft: {
        text: "手打 @README.md 和  再看  与 ",
        skills: [],
        // 故意倒序传入，验证按 (_offset, _order) 分段对齐而非按数组顺序 indexOf
        fileMentions: [
          { path: "src/b.ts", projectId: "projA", _offset: 23, _order: 2 },
          { path: "README.md", projectId: "projA", _offset: 20, _order: 1 },
          { path: "README.md", _offset: 16, _order: 0 },
        ],
      },
    },
  });
  assert.equal(restored.text, "手打 @README.md 和  再看  与 ");
  assert.equal(restored.fileMentions.length, 3);
  assert.equal(restored.fileMentions.filter(item => item.projectId === "projA").length, 2);

  // 4b) 跨项目 prompt 不一致时拒绝盲信 composerDraft，旧队列仅按词边界剥离已有结构化 Skill
  const mismatched = queuedMessageInputDraft({
    text: "请执行 $audit 和 $fake",
    context: {
      skills: [{ name: "audit", path: "skills/audit/SKILL.md" }],
      composerDraft: {
        text: "已被篡改的草稿",
        skills: [{ name: "audit", path: "skills/audit/SKILL.md", _offset: 0 }],
        fileMentions: [{ path: "README.md", projectId: "projA", _offset: 0, _order: 0 }],
      },
    },
  });
  assert.equal(mismatched.text, "请执行  和 $fake");
  assert.deepEqual(
    mismatched.skills.map(s => ({ name: s.name, path: s.path, _offset: s._offset })),
    [{ name: "audit", path: "skills/audit/SKILL.md", _offset: 4 }],
  );
  assert.deepEqual(mismatched.fileMentions, []);

  // 4c) LP-0058 真实主面板撤回链：withdrawQueuedMessageToOrdinaryDraft 在 supportsQueuedWithdrawDraft=true 且服务端 draft 缺 fileMentions 时，
  // 须用原始排队项 context.composerDraft 按 (_offset, _order) 精修还原手打 @README.md 与跨项目 projectId
  const withdrawMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/queuedWithdrawModel.ts");
  const richQueuedMsg = {
    id: "q-lp0058-1",
    clientUserMessageId: "client-lp0058-1",
    createdAt: Date.now() - 5000,
    text: "手打 @README.md 和 @README.md 再看 @E:/projA/README.md 与 @E:/projA/src/b.ts",
    prompt: "手打 @README.md 和 @README.md 再看 @E:/projA/README.md 与 @E:/projA/src/b.ts",
    status: "queued",
    context: {
      skills: [],
      composerDraft: {
        text: "手打 @README.md 和  再看  与 ",
        skills: [],
        fileMentions: [
          { path: "src/b.ts", projectId: "projA", _offset: 23, _order: 2 },
          { path: "README.md", projectId: "projA", _offset: 20, _order: 1 },
          { path: "README.md", _offset: 16, _order: 0 },
        ],
      },
    },
  };
  const withdrawn = await withdrawMod.withdrawQueuedMessageToOrdinaryDraft({
    supportsQueuedWithdrawDraft: true,
    message: richQueuedMsg,
    currentQueueIds: ["q-lp0058-1"],
    withdrawFromServer: async () => ({
      status: "completed",
      withdrawnDraft: {
        text: richQueuedMsg.text,
        prompt: richQueuedMsg.prompt,
        skills: [],
      },
      queueInsertBeforeIds: [],
    }),
    showNotice: () => {},
  });
  assert.equal(withdrawn.ok, true);
  assert.equal(withdrawn.draft?.text, "手打 @README.md 和  再看  与 ", "LP-0058：主面板撤回须保留前文手打 @README.md 原文");
  assert.equal(withdrawn.draft?.fileMentions?.length, 3, "LP-0058：主面板撤回须还原 3 个 fileMentions");
  assert.equal(withdrawn.draft?.fileMentions?.filter(item => item.projectId === "projA").length, 2, "LP-0058：主面板撤回须保留 2 个跨项目 projectId=projA");

  // 5) composerPrompt 产出的 fileMentionRangeSink 含精确 Unicode 码点 promptRange（含 emoji 代理对）
  const mentionRanges = [];
  const rawBody = "🚀手打 @README.md ";
  const cpPrompt = composerPrompt(rawBody, [], false, [{ path: "README.md", projectId: "projA", _offset: rawBody.length, _order: 0 }], [], null, mentionRanges);
  assert.equal(cpPrompt, "🚀手打 @README.md @README.md");
  assert.equal(mentionRanges.length, 1);
  const cps = [...cpPrompt];
  assert.equal(cps.slice(mentionRanges[0].promptRange[0], mentionRanges[0].promptRange[1]).join(""), "@README.md");
  assert.equal(mentionRanges[0].promptRange[0], 15, "emoji 代理对应按 Unicode 码点计数而非 UTF-16 长度");

  // 5) normalizeAbsoluteFileMentionPath 拦截 #/? 防去重丢卡 + 不配对闭合括号自动加引号 + (@src/app)/ 不吞并括号
  assert.equal(normalizeAbsoluteFileMentionPath("E:/projA/docs#1/note.md"), "");
  assert.equal(normalizeAbsoluteFileMentionPath("/home/u/projA/what?.md"), "");
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\projA\\docs#1\\note.md", '查看 @"E:/projA/docs#1/note.md"', "E:\\projB"),
    false,
    "含 # 的绝对路径未被渲染为芯片时不得被去重隐藏附件卡片",
  );
  assert.equal(formatFileMentionToken("docs/item)", false), '@"docs/item)"');
  assert.equal(formatFileMentionToken("docs/v1)", true), '@"docs/v1)/"');
  assert.equal(formatFileMentionToken("src/pages/[id].tsx", false), "@src/pages/[id].tsx");
  assert.equal(formatFileMentionToken("app/(auth)", true), "@app/(auth)/");

  const parenHtml = markdown("看下 (@src/app)/ 吧", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true,
  });
  assert.match(parenHtml, /data-file-mention-path="src\/app" data-file-mention-dir="false"/);
  assert.match(parenHtml, /<\/a>\)\//, "闭合括号与后续斜杠必须留在原文中不被芯片吞并");
});

test("[ARCH-R45 单元测试] validFileMentionSelection 表驱动路径安全与数量上限边界", () => {
  const atLimit = Array.from({ length: MAX_FILE_MENTIONS }, (_, idx) => ({ path: `src/f${idx}.js` }));
  for (const [input, expected] of [
    [null, true],
    [undefined, true],
    [[], true],
    ["src/app.js", false],
    [{}, false],
    [
      [
        { path: "src/app.js", isDir: false },
        { path: "src/components/", isDir: true },
      ],
      true,
    ],
    [[null], false],
    [[{ path: "" }], false],
    [[{ path: "../secret.txt" }], false],
    [[{ path: "C:\\Windows\\win.ini" }], false],
    [[{ path: ".git/config" }], false],
    [[{ path: "src/ok.js" }, { path: "/etc/passwd" }], false],
    [atLimit, true],
    [[...atLimit, { path: "src/extra.js" }], false],
  ]) {
    assert.equal(validFileMentionSelection(input), expected);
  }
});

test("[ARCH-R45 单元测试] file-mentions.js::scanInlineFileMentions 表驱动覆盖换行归一化、代码块/行内代码跳过与双调用方差异", () => {
  const cases = [
    {
      name: "CRLF 与孤立 CR 换行归一化及围栏闭合识别",
      text: "```sh\r@ignored/in-fence.js\r```\r\n@src/app.js\r@E:/repo/abs.ts",
      expectedRaw: [
        { path: "src/app.js", isDirHint: false },
        { path: "E:/repo/abs.ts", isDirHint: false },
      ],
      expectedRel: [{ path: "src/app.js", isDirHint: false }],
      ownedAbs: "E:/repo/abs.ts",
    },
    {
      name: "闭合行内反引号与未闭合反引号及目录尾斜杠",
      text: '跳过 `@inside/code.js` 并识别 @src/dir/、@"docs/my note.md"、邮箱 foo@bar.com、孤立 ` 与 @src/tail.js。',
      expectedRaw: [
        { path: "src/dir", isDirHint: true },
        { path: "docs/my note.md", isDirHint: false },
        { path: "src/tail.js", isDirHint: false },
      ],
      expectedRel: [
        { path: "src/dir", isDirHint: true },
        { path: "docs/my note.md", isDirHint: false },
        { path: "src/tail.js", isDirHint: false },
      ],
      ownedAbs: null,
    },
    {
      name: "绝对路径提及数量不受 MAX_FILE_MENTIONS 截断而相对路径保留上限",
      text: [
        ...Array.from({ length: MAX_FILE_MENTIONS + 3 }, (_, idx) => `@src/f${idx}.js`),
        ...Array.from({ length: MAX_FILE_MENTIONS + 2 }, (_, idx) => `@E:/abs/a${idx}.js`),
      ].join(" "),
      expectedRawCount: MAX_FILE_MENTIONS * 2 + 5,
      expectedRelCount: MAX_FILE_MENTIONS,
      ownedAbs: `E:/abs/a${MAX_FILE_MENTIONS + 1}.js`,
    },
  ];

  for (const item of cases) {
    const collected = [];
    scanInlineFileMentions(item.text, (raw, isDirHint) => collected.push({ path: raw, isDirHint }));
    if (item.expectedRaw) {
      assert.deepEqual(collected, item.expectedRaw, item.name);
    }
    if (item.expectedRawCount != null) {
      assert.equal(collected.length, item.expectedRawCount, item.name);
    }
    const rel = extractInlineFileMentionPaths(item.text);
    if (item.expectedRel) {
      assert.deepEqual(rel, item.expectedRel, item.name);
    }
    if (item.expectedRelCount != null) {
      assert.equal(rel.length, item.expectedRelCount, item.name);
    }
    if (item.ownedAbs) {
      assert.equal(isMentionOwnedByInlineFileMentions(item.ownedAbs, item.text, "E:/other"), true, item.name);
    }
  }
});

test("[ARCH-R45 单元测试] file-reference.js::resolveActionableFileReference 表驱动优先级与安全边界", async () => {
  const { resolveActionableFileReference } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);
  const cases = [
    {
      name: "默认顺序保留 ./ 前缀（localFileReference 优先）",
      rawPath: "./src/app.js",
      options: undefined,
      expected: { path: "./src/app.js", name: "app.js", line: null },
    },
    {
      name: "preferWorkspaceRelative 优先归一工作区相对路径并去掉 ./ 前缀",
      rawPath: "./src/app.js",
      options: { preferWorkspaceRelative: true },
      expected: { path: "src/app.js", name: "app.js", line: null },
    },
    {
      name: "默认顺序保留带行号的本地引用",
      rawPath: "src/app.js:42",
      options: { preferWorkspaceRelative: false },
      expected: { path: "src/app.js", name: "app.js", line: 42 },
    },
    {
      name: "preferWorkspaceRelative 遇到含冒号行号时回退到 localFileReference",
      rawPath: "src/app.js:42",
      options: { preferWorkspaceRelative: true },
      expected: { path: "src/app.js", name: "app.js", line: 42 },
    },
    {
      name: "默认顺序兜底放行工作区根目录单文件名",
      rawPath: "README.md",
      options: { preferWorkspaceRelative: false },
      expected: { path: "README.md", name: "README.md", line: null },
    },
    {
      name: "preferWorkspaceRelative 放行工作区根目录单文件名",
      rawPath: "README.md",
      options: { preferWorkspaceRelative: true },
      expected: { path: "README.md", name: "README.md", line: null },
    },
    {
      name: "默认顺序不二次解码含字面 %20 的路径",
      rawPath: "src/a%20b.js",
      options: { preferWorkspaceRelative: false },
      expected: { path: "src/a%20b.js", name: "a%20b.js", line: null },
    },
    {
      name: "受限 WSL UNC 路径在两种优先级下均归一放行",
      rawPath: "\\\\wsl.localhost\\Ubuntu\\home\\a.txt",
      options: { preferWorkspaceRelative: false },
      expected: { path: "//wsl.localhost/Ubuntu/home/a.txt", name: "a.txt", line: null },
    },
    {
      name: "preferWorkspaceRelative 放行受限 WSL UNC 路径",
      rawPath: "\\\\wsl.localhost\\Ubuntu\\home\\a.txt",
      options: { preferWorkspaceRelative: true },
      expected: { path: "//wsl.localhost/Ubuntu/home/a.txt", name: "a.txt", line: null },
    },
    {
      name: "Windows 绝对路径在 preferWorkspaceRelative 下盘符大写归一",
      rawPath: "c:\\repo\\src\\a.js",
      options: { preferWorkspaceRelative: true },
      expected: { path: "C:/repo/src/a.js", name: "a.js", line: null },
    },
    {
      name: "默认顺序保留 localFileReference 的盘符原大小写",
      rawPath: "c:\\repo\\src\\a.js",
      options: { preferWorkspaceRelative: false },
      expected: { path: "c:/repo/src/a.js", name: "a.js", line: null },
    },
    {
      name: "两种优先级均拦截普通协议相对公网 URL",
      rawPath: "//example.com/a.js",
      options: { preferWorkspaceRelative: false },
      expected: null,
    },
    {
      name: "preferWorkspaceRelative 同样拦截普通协议相对公网 URL 与 https URL",
      rawPath: "https://example.com/a.js",
      options: { preferWorkspaceRelative: true },
      expected: null,
    },
  ];
  for (const row of cases) {
    const actual = row.options === undefined ? resolveActionableFileReference(row.rawPath) : resolveActionableFileReference(row.rawPath, row.options);
    assert.deepEqual(actual, row.expected, row.name);
  }
});

test("[ARCH-R45 单元测试] skill-path.js 与 file-reference.js 单一真源边界（零复刻守卫 + 路径安全表驱动）", async () => {
  const {
    canonicalSkillPathKey,
    commandSkillBackendFromPath,
    isCommandSkillPath,
    isLocalSkillReferenceHref,
    isOpenableSkillPath,
    normalizeSkillFilePath,
    resolveMessageSkillPath,
    skillPathAllowedForBackend,
  } = await import(pathToFileURL(path.join(assetRoot, "skill-path.js")).href);
  const { localFileReference, normalizeAbsoluteMentionPath, scanQuotedStringEnd } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);

  // 1) commandSkill 后端识别与跨后端隔离
  assert.equal(commandSkillBackendFromPath("claude-skill:fai-ops"), "claude");
  assert.equal(commandSkillBackendFromPath("antigravity-skill:rca"), "antigravity");
  assert.equal(commandSkillBackendFromPath("/repo/skills/a/SKILL.md"), "");
  assert.equal(isCommandSkillPath("claude-skill:fai-ops"), true);
  assert.equal(isCommandSkillPath("antigravity-skill:rca"), true);
  assert.equal(isCommandSkillPath("/repo/skills/a/SKILL.md"), false);
  assert.equal(skillPathAllowedForBackend("claude-skill:fai-ops", "claude"), true);
  assert.equal(skillPathAllowedForBackend("claude-skill:fai-ops", "codex"), false);
  assert.equal(skillPathAllowedForBackend("antigravity-skill:rca", "antigravity"), true);
  assert.equal(skillPathAllowedForBackend("antigravity-skill:rca", "claude"), false);
  assert.equal(skillPathAllowedForBackend("/repo/skills/a/SKILL.md", "codex"), true);

  // 2) 可打开 Skill 路径与规范化键
  assert.equal(isOpenableSkillPath("C:\\Users\\u\\.codex\\skills\\a\\SKILL.md"), true);
  assert.equal(isOpenableSkillPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md"), true);
  assert.equal(isOpenableSkillPath("claude-skill:fai-ops"), false);
  assert.equal(isOpenableSkillPath("../evil/SKILL.md"), false);
  assert.equal(normalizeSkillFilePath("  C:\\Users\\u\\a\\SKILL.md  "), "C:\\Users\\u\\a\\SKILL.md");
  assert.equal(canonicalSkillPathKey("C:\\Users\\u\\a\\SKILL.md"), canonicalSkillPathKey("c:/users/u/a/SKILL.md"));
  assert.equal(isLocalSkillReferenceHref("//wsl.localhost/Ubuntu/home/u/a/SKILL.md"), true);
  assert.equal(isLocalSkillReferenceHref("//?/C:/Users/u/a/SKILL.md"), true);
  assert.equal(isLocalSkillReferenceHref("https://example.com/SKILL.md"), false);
  assert.equal(resolveMessageSkillPath("file:///C:/Users/u/a/SKILL.md", { decodeUri: true }), "C:/Users/u/a/SKILL.md");

  // 3) file-reference.js::localFileReference / normalizeAbsoluteMentionPath / scanQuotedStringEnd
  assert.deepEqual(localFileReference("src/main.rs:88"), { path: "src/main.rs", name: "main.rs", line: 88 });
  assert.equal(localFileReference("https://example.com/a.js"), null);
  assert.equal(normalizeAbsoluteMentionPath("c:\\repo\\src\\a.ts"), "C:/repo/src/a.ts");
  assert.equal(normalizeAbsoluteMentionPath("C:/repo/../evil.ts"), "");
  assert.equal(normalizeAbsoluteMentionPath("C:/repo/.git/HEAD"), "");
  assert.deepEqual(scanQuotedStringEnd('"hello \\"world\\""', 1), { closed: true, value: 'hello "world"', nextIndex: 17 });
  assert.deepEqual(scanQuotedStringEnd('"unterminated', 1), { closed: false, value: "", nextIndex: 1 });

  // 4) 单一真源反复刻守卫：composerFileMentions.ts 严禁本地复刻底层工具函数
  const fmBridgeSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts"), "utf8");
  for (const forbiddenLocalFn of ["function countChar", "function scanQuotedStringEnd", "function normalizeWorkspaceRelativePath"]) {
    assert.equal(fmBridgeSrc.includes(forbiddenLocalFn), false, `严禁在 TS 中复刻真源函数：${forbiddenLocalFn}`);
  }
});

test("[ARCH-R45 单元测试] 真实底层词法与文件/引用工具唯一真源行为覆盖（取代局部副本与 typeof 弱断言）", async () => {
  const fmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const formatMod = await import("../assets/harness/format.js");
  const fileRefMod = await import("../assets/harness/file-reference.js");

  // 1) 唯一真源 format.js::countChar 与 file-reference.js::scanQuotedStringEnd / normalizeWorkspaceRelativePath 行为断言
  assert.equal(formatMod.countChar("a/b/c/", "/"), 3);
  assert.equal(formatMod.countChar("plain", "/"), 0);
  assert.deepEqual(fileRefMod.scanQuotedStringEnd('"docs/产品 \\"评审\\".md" rest', 1), {
    closed: true,
    value: 'docs/产品 "评审".md',
    nextIndex: 19,
  });
  assert.deepEqual(fileRefMod.scanQuotedStringEnd('"unterminated', 1), { closed: false, value: "", nextIndex: 1 });
  assert.equal(fileRefMod.normalizeWorkspaceRelativePath("./src\\app\\index.ts"), "src/app/index.ts");
  assert.equal(fileRefMod.normalizeWorkspaceRelativePath("../escape.txt"), "");
  assert.equal(fileRefMod.normalizeWorkspaceRelativePath(".git/HEAD"), "");

  // 2) composerFileMentions.ts 真实函数端到端输入→输出行为验证（非 typeof function）
  assert.equal(fmMod.formatFileMentionToken("docs/带 空格.md", false), '@"docs/带 空格.md"');
  assert.equal(fmMod.formatFileMentionToken("src/dir", true), "@src/dir/");
  const displayMap = fmMod.computeFileMentionDisplayMap(["a/mod.rs", "b/mod.rs", "unique.ts"]);
  assert.equal(displayMap.get("a/mod.rs")?.fullText, "a/mod.rs");
  assert.equal(displayMap.get("b/mod.rs")?.fullText, "b/mod.rs");
  assert.equal(displayMap.get("unique.ts")?.fullText, "unique.ts");

  const scanned = [];
  fmMod.scanInlineFileMentions("请看 @src/a.ts 与 `跳过 @src/b.ts` 以及 user@example.com", candidate => {
    scanned.push(candidate);
  });
  assert.deepEqual(scanned, ["src/a.ts"]);
  assert.equal(fmMod.isMentionOwnedByInlineFileMentions("E:\\repo\\src\\a.ts", "请看 @src/a.ts", "E:\\repo"), true);
  assert.equal(fmMod.isMentionOwnedByInlineFileMentions("E:\\repo\\src\\b.ts", "请看 @src/a.ts", "E:\\repo"), false);

  const normalizedQuote = fmMod.normalizeQuoteInput({
    kind: "file",
    path: "src\\a.ts",
    lineStart: 10,
    lineEnd: 12,
    text: "const x = 1;",
  });
  assert.equal(normalizedQuote?.path, "src/a.ts");
  assert.equal(fmMod.isInlineQuoteCandidate(normalizedQuote), false, "带工作区路径的文件引用须走顶部引用胶囊，而非行内短引用");
  assert.match(fmMod.quoteDisplayLabel(normalizedQuote), /a\.ts/);
  const shortInlineQuote = fmMod.normalizeQuoteInput({ kind: "message", text: "短引用片段" });
  assert.equal(fmMod.isInlineQuoteCandidate(shortInlineQuote), true, "无路径单行短消息引用必须识别为行内短引用");
  assert.match(fmMod.formatInlineQuoteToken(shortInlineQuote), /短引用片段/);
  assert.equal(
    fmMod.resolveContextMenuQuoteAction(null, () => {}),
    null,
  );
  assert.equal(fmMod.getAutocompleteOptionId("slash-menu", "a/b:1"), "slash-menu-opt-a_b_1");
});

async function loadTsxModule(relPath, scope, exportNames) {
  const { transformWithOxc } = await import("vite");
  const fullPath = path.join(rootDir, relPath);
  const src = await readFile(fullPath, "utf8");
  const transformed = await transformWithOxc(src, fullPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
  const { code: bodyCode, exported } = stripModuleSyntaxWithAst(transformed.code, fullPath);
  const returnExpr = `{ ${exportNames
    .map(name => {
      const local = exported.get(name) ?? name;
      return `${name}: typeof ${local} !== "undefined" ? ${local} : undefined`;
    })
    .join(", ")} }`;
  const keys = Object.keys(scope);
  const sourceUrl = `${pathToFileURL(fullPath).href}?elvesVirtualTsx=1`;
  const factory = new Function(...keys, `${bodyCode}\nreturn ${returnExpr};\n//# sourceURL=${sourceUrl}`);
  return factory(...keys.map(k => scope[k]));
}

async function loadLocalFileMenuExports(extraScope = {}) {
  const objectCapabilities = await import("../assets/harness/core/object-capabilities.js");
  const fileRef = await import("../assets/harness/file-reference.js");
  const openInModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const settledCacheMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/settledSnapshotCache.ts");
  return loadTsxModule(
    "apps/elves-workspace/src/workspace/localFileMenuController.tsx",
    {
      __h: (type, props, ...children) => ({ type, props, children }),
      __Frag: "Fragment",
      useCallback: fn => fn,
      useEffect: () => {},
      useRef: v => ({ current: v }),
      buildWorkspaceTargetMenuDescriptors: objectCapabilities.buildWorkspaceTargetMenuDescriptors,
      describeWorkspaceTarget: objectCapabilities.describeWorkspaceTarget,
      inferWorkspaceTargetFallbackCapabilities: objectCapabilities.inferWorkspaceTargetFallbackCapabilities,
      utf8ByteLength: objectCapabilities.utf8ByteLength,
      normalizeWorkspaceRelativePath: fileRef.normalizeWorkspaceRelativePath,
      resolveActionableFileReference: fileRef.resolveActionableFileReference,
      FILE_MENU_CAPABILITY_CACHE_TTL_MS: openInModel.FILE_MENU_CAPABILITY_CACHE_TTL_MS,
      OPEN_IN_SUBMENU_WIDTH: openInModel.OPEN_IN_SUBMENU_WIDTH,
      renderOpenInTargetIcon: () => null,
      openAndroidBrowser: async () => {},
      registerDeferredLocalFileMenuDriver: markdownMod.registerDeferredLocalFileMenuDriver ?? (() => {}),
      bumpSettledMarkdownPathsEpoch: settledCacheMod.bumpSettledMarkdownPathsEpoch,
      ...extraScope,
    },
    [
      "FILE_MENU_CAPABILITY_WAIT_MS",
      "buildLocalFileBrowserUrl",
      "openLocalFileInBrowser",
      "resolveEffectiveFileBrowserThreadId",
      "installLocalFileOpenListener",
      "openDeferredMenuWithClose",
      "buildLocalFileContextMenuOptions",
      "createLocalFileReferenceActions",
      "createDeferredFileMenuController",
      "independentWindowAvailable",
      "expandWorkspaceBaseDirs",
      "resolveFileCopyPaths",
      "deriveWorkspaceRootFromCapabilities",
      "createWorkspacePathsExistController",
      "supportsWorkspacePathsExist",
      "peekVerifiedFilePath",
      "probeWorkspacePathsExist",
      "invalidateWorkspacePathsExist",
      "resolveWorkspacePathsExistOwnerKey",
      "useLocalFileContextMenu",
    ],
  );
}

async function loadReaderContextMenuExports() {
  const objectCapabilities = await import("../assets/harness/core/object-capabilities.js");
  const openInModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const readerModels = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerModels.ts");
  return loadTsxModule(
    "apps/elves-workspace/src/workspace/reader/ReaderFileContextMenu.tsx",
    {
      __h: (type, props, ...children) => ({ type, props, children }),
      __Frag: "Fragment",
      COMPACT_CONTEXT_MENU_MIN_WIDTH: 112,
      ContextMenu: () => null,
      Icon: () => null,
      copyClipboardText: () => {},
      useCallback: fn => fn,
      useEffect: () => {},
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, () => {}],
      buildWorkspaceTargetMenuDescriptors: objectCapabilities.buildWorkspaceTargetMenuDescriptors,
      OPEN_IN_SUBMENU_WIDTH: openInModel.OPEN_IN_SUBMENU_WIDTH,
      renderOpenInTargetIcon: () => null,
      isHtmlFilePath: readerModels.isHtmlFilePath,
      normalizeReaderPath: readerModels.normalizeReaderPath,
    },
    ["buildReaderFileContextMenuItems"],
  );
}

// 旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:2945
test("LP-0135：侧边缓存文件菜单补齐父会话后使用原所属身份，切回父会话不能借用旧侧边绑定", async () => {
  const mod = await loadLocalFileMenuExports();
  assert.equal(typeof mod.createLocalFileReferenceActions, "function", "必须导出 createLocalFileReferenceActions");
  const nativeCalls = [];
  let selectedId = "side";
  let thread = null;
  let relatedView = null;
  const actions = mod.createLocalFileReferenceActions({
    getScope: () => "device",
    getMainState: () => ({ creating: false, selectedId, thread }),
    getRelatedSessionView: () => relatedView,
    openFile: () => {},
    createOpening: (filePath, { getItem }) => ({
      disabled: !getItem(),
      submenu: [],
      openTarget: target => {
        if (getItem()) nativeCalls.push([getItem().id, filePath, target.target]);
      },
    }),
  });
  relatedView = { kind: "side", openedFromThreadId: "main" };
  thread = { id: "side", cwd: "E:/repo", instanceId: "codex:local" };
  const options = actions.getMenuOptions("./README.md", null);
  assert.ok(options.length > 0 && options.every(option => !option.disabled));
  const reveal = options.find(option => option.value === "revealFile");
  assert.ok(reveal, "应包含 revealFile 动作");
  reveal.action();
  assert.deepEqual(nativeCalls, [["main", "./README.md", "fileManager"]]);
  selectedId = "main";
  thread = { ...thread, id: "main" };
  reveal.action();
  assert.equal(nativeCalls.length, 1, "切回父会话后旧侧边绑定不得再执行");
  assert.ok(actions.getMenuOptions("./README.md", null).every(option => option.disabled));
});

// 旧用例：scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:1996 & :2518
test("LP-0152：UI-005 异步能力探测 180ms 单帧直出、缓存复用、慢网兜底原位刷新、子菜单冻结与 Esc/滚动/弹窗仲裁", async () => {
  const mod = await loadLocalFileMenuExports();
  assert.equal(typeof mod.createDeferredFileMenuController, "function", "必须导出 createDeferredFileMenuController");
  assert.equal(mod.FILE_MENU_CAPABILITY_WAIT_MS, 180);

  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const nextTick = () => new Promise(res => setTimeout(res, 0));
  const makeCaps = (overrides = {}) => ({
    ok: true,
    exists: true,
    kind: "file",
    outsideWorkspace: false,
    workspaceRelativePath: "assets/fake.svg",
    canPreview: false,
    canOpenBrowserDesktop: false,
    canOpenBrowserAndroid: false,
    canReveal: true,
    canOpenIn: true,
    openInCategory: "nonText",
    ...overrides,
  });

  const apiCalls = [];
  const opened = [];
  const updated = [];
  const timers = new Map();
  let nextTimerId = 0;
  let activePopup = null;
  let openDialog = null;
  const docListeners = new Map();
  const winListeners = new Map();
  const addMapListener = (map, type, fn, opts) => {
    const list = map.get(type) || [];
    const entry = { fn, once: Boolean(opts?.once) };
    list.push(entry);
    map.set(type, list);
    opts?.signal?.addEventListener?.("abort", () => {
      const cur = map.get(type);
      if (cur)
        map.set(
          type,
          cur.filter(item => item !== entry),
        );
    });
  };
  const fireMapListeners = (map, type, event) => {
    for (const entry of [...(map.get(type) || [])]) {
      if (entry.once) {
        const cur = map.get(type);
        if (cur)
          map.set(
            type,
            cur.filter(item => item !== entry),
          );
      }
      entry.fn(event);
    }
  };
  const makeTrigger = () => ({ isConnected: true, disabled: false, hidden: false, closest: () => null });
  const buildOptions = caps =>
    mod.buildLocalFileContextMenuOptions({
      path: "assets/fake.svg",
      kind: "file",
      capabilities: caps,
      onOpenFile: () => {},
      onOpenBrowser: () => {},
      opening: { disabled: false, submenu: [], revealFile: () => {} },
      fullPath: "E:\\repo\\assets\\fake.svg",
      relativePath: "assets/fake.svg",
    });

  const controller = mod.createDeferredFileMenuController({
    requestCapabilities: async (payload, signal) => {
      const def = deferred();
      apiCalls.push({ payload, signal, def });
      return def.promise;
    },
    host: {
      isActive: () => Boolean(activePopup),
      getActiveTrigger: () => activePopup?.trigger ?? null,
      isSubmenuOpen: () => Boolean(activePopup?.submenu),
      open: (trigger, options, position) => {
        activePopup = { trigger, options, position, submenu: null };
        opened.push({ trigger, values: options.map(o => o.value) });
        return true;
      },
      update: (trigger, options) => {
        if (activePopup?.trigger !== trigger) return false;
        activePopup.options = options;
        updated.push({ trigger, values: options.map(o => o.value) });
        return true;
      },
      close: () => {
        activePopup = null;
      },
    },
    env: {
      doc: {
        addEventListener: (type, fn, opts) => addMapListener(docListeners, type, fn, opts),
        querySelector: sel => (sel === "dialog[open]" ? openDialog : null),
      },
      win: {
        addEventListener: (type, fn, opts) => addMapListener(winListeners, type, fn, opts),
      },
      setTimer: (fn, ms) => {
        const id = ++nextTimerId;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimer: id => timers.delete(id),
    },
  });

  // 1) <180ms 快速返回：单帧直出服务端实测结果，不闪现兜底
  const t1 = makeTrigger();
  controller.openWithCapabilities({
    trigger: t1,
    position: { x: 10, y: 20 },
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  assert.equal(opened.length, 0);
  assert.equal(controller.hasPending(), true);
  assert.equal(apiCalls.length, 1);
  apiCalls[0].def.resolve(makeCaps());
  await nextTick();
  assert.equal(opened.length, 1);
  assert.equal(controller.hasPending(), false);
  assert.deepEqual(opened[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

  // 2) 缓存命中零请求同步单帧直出
  const t2 = makeTrigger();
  controller.openWithCapabilities({
    trigger: t2,
    position: { x: 15, y: 25 },
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  assert.equal(opened.length, 2);
  assert.equal(apiCalls.length, 1);
  assert.deepEqual(opened[1].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

  // 3) >180ms 慢网：先出兜底，回包原位刷新
  controller.invalidateCache();
  const t3 = makeTrigger();
  controller.openWithCapabilities({
    trigger: t3,
    position: { x: 30, y: 40 },
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-slow", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  const timerEntry = [...timers.values()].at(-1);
  assert.equal(timerEntry.ms, 180);
  timerEntry.fn();
  assert.equal(opened.length, 3);
  assert.ok(opened[2].values.includes("openFile"));
  fireMapListeners(docListeners, "pointerdown", {});
  assert.equal(apiCalls[1].signal.aborted, false, "兜底弹出后点击菜单内部不得误杀在途探测");
  apiCalls[1].def.resolve(makeCaps());
  await nextTick();
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

  // 4) 已展开二级子菜单时冻结迟到原位刷新
  controller.invalidateCache();
  const t3b = makeTrigger();
  controller.openWithCapabilities({
    trigger: t3b,
    position: { x: 35, y: 45 },
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-slow-sub", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  [...timers.values()].at(-1).fn();
  assert.equal(opened.length, 4);
  activePopup.submenu = { value: "openIn" };
  apiCalls[2].def.resolve(makeCaps());
  await nextTick();
  assert.equal(updated.length, 1, "已展开二级子菜单时冻结迟到原位刷新");

  // 5) 主动取消中止请求且迟到不弹幽灵菜单
  controller.invalidateCache();
  const t4 = makeTrigger();
  const cancel4 = controller.openWithCapabilities({
    trigger: t4,
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-cancel", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  cancel4();
  assert.equal(apiCalls[3].signal.aborted, true);
  apiCalls[3].def.resolve(makeCaps({ canPreview: true }));
  await nextTick();
  assert.equal(opened.length, 4);

  // 6) 等待期 Esc / 外部 dialog[open] / 容器滚动 / cancelOnScroll:false / trigger.disabled / closePopup 仲裁
  const makeEscEvent = () => ({
    key: "Escape",
    prevented: false,
    stoppedImmediate: false,
    preventDefault() {
      this.prevented = true;
    },
    stopImmediatePropagation() {
      this.stoppedImmediate = true;
    },
  });
  const tEsc = makeTrigger();
  controller.openWithCapabilities({
    trigger: tEsc,
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-esc", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  const escEv = makeEscEvent();
  assert.equal(controller.handleEscape(escEv), true);
  assert.equal(apiCalls[4].signal.aborted, true);
  assert.equal(escEv.prevented, true);
  assert.equal(escEv.stoppedImmediate, true);

  const tDlg = makeTrigger();
  controller.openWithCapabilities({
    trigger: tDlg,
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-dlg", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  openDialog = { id: "external-modal" };
  const dlgEsc = makeEscEvent();
  assert.equal(controller.handleEscape(dlgEsc), false);
  assert.equal(apiCalls[5].signal.aborted, true);
  assert.equal(dlgEsc.prevented, false);
  openDialog = null;

  const tScroll = makeTrigger();
  controller.openWithCapabilities({
    trigger: tScroll,
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-scroll", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  fireMapListeners(docListeners, "scroll", { target: { contains: () => false } });
  assert.equal(apiCalls[6].signal.aborted, false, "无关容器滚动不得取消");
  controller.dismissOutside({ target: tScroll, composedPath: () => [tScroll] });
  assert.equal(apiCalls[6].signal.aborted, false, "触发器自身 focus/事件不得误取消");
  fireMapListeners(docListeners, "scroll", { target: { contains: node => node === tScroll } });
  assert.equal(apiCalls[6].signal.aborted, true, "包含触发器的容器滚动须取消");

  activePopup = { trigger: makeTrigger(), options: [], submenu: null };
  const tChat = makeTrigger();
  let onOpenCalls = 0;
  controller.openWithCapabilities({
    trigger: tChat,
    cancelOnScroll: false,
    owns: () => true,
    buildOptions,
    onOpen: () => {
      onOpenCalls += 1;
    },
    probe: { cacheKey: "k-chat", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  assert.equal(activePopup, null, "启动等待窗前关闭旧 activePopup 消除双态共存");
  fireMapListeners(docListeners, "scroll", { target: { contains: node => node === tChat } });
  assert.equal(apiCalls[7].signal.aborted, false, "cancelOnScroll=false 不受滚动取消");
  tChat.disabled = true;
  [...timers.values()].at(-1).fn();
  assert.equal(apiCalls[7].signal.aborted, true, "触发器变 disabled 兜底中止探测");
  assert.equal(onOpenCalls, 0);

  assert.equal(controller.cancelPending(), false);
  const tRet = makeTrigger();
  controller.openWithCapabilities({
    trigger: tRet,
    owns: () => true,
    buildOptions,
    probe: { cacheKey: "k-ret", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
  });
  assert.equal(controller.cancelPending(), true);
  assert.equal(controller.cancelPending(), false);
});

// 旧位置：assets/harness/core/object-capabilities.js:816-1015 & features/local-files.js:24-58
test("LP-0411：正文本地文件跨端浏览器打开与 ReaderFileContextMenu 标准文案对齐 core/object-capabilities.js", async () => {
  const androidOpened = [];
  const requests = [];
  const localMod = await loadLocalFileMenuExports({
    openAndroidBrowser: async url => {
      androidOpened.push(url);
    },
  });
  assert.equal(typeof localMod.buildLocalFileBrowserUrl, "function", "必须导出 buildLocalFileBrowserUrl");
  assert.equal(typeof localMod.openLocalFileInBrowser, "function", "必须导出 openLocalFileInBrowser");

  // 1) PC 浏览器打开调用 POST /api/workspace/open-browser，不走 Android 内置浏览器
  await localMod.openLocalFileInBrowser({
    path: "docs/文件 #1.html",
    isAndroidContainer: false,
    threadId: "thread-1",
    request: async (endpoint, init) => {
      requests.push([endpoint, init]);
      return { ok: true };
    },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], "/api/workspace/open-browser");
  assert.deepEqual(requests[0][1].body, { threadId: "thread-1", path: "docs/文件 #1.html" });
  assert.equal(androidOpened.length, 0);

  // 2) Android 浏览器打开走 /api/workspace/view/<threadId>/<path>，保留前导斜杠与 ./ 规范化、拒绝 ..
  await localMod.openLocalFileInBrowser({
    path: "./docs/文件 #1.html",
    isAndroidContainer: true,
    threadId: "thread-1",
    baseHref: "http://127.0.0.1:45222/#thread=thread-1",
  });
  assert.deepEqual(androidOpened, ["http://127.0.0.1:45222/api/workspace/view/thread-1/docs/%E6%96%87%E4%BB%B6%20%231.html"]);
  assert.equal(
    localMod.buildLocalFileBrowserUrl("/home/u/repo/a.html", "t1", "http://127.0.0.1:45222/"),
    "http://127.0.0.1:45222/api/workspace/view/t1/%2Fhome/u/repo/a.html",
  );
  assert.throws(() => localMod.buildLocalFileBrowserUrl("../secret.html", "t1", "http://127.0.0.1:45222/"));

  // 3) ReaderFileContextMenu 直接消费 buildWorkspaceTargetMenuDescriptors 标准标签（不再硬编码覆写文案）
  const readerMenuMod = await loadReaderContextMenuExports();
  const desktopItems = readerMenuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "docs/index.html", absolutePath: "E:\\repo\\docs\\index.html" },
    isDesktopClient: true,
    isAndroidContainer: false,
    allowHtmlPreview: false,
    readOnly: false,
    onOpenInRightTab: () => {},
    onOpenIndependentWindow: () => {},
    onOpenBrowser: () => {},
    onRevealInFolder: () => {},
    onOpenInApp: () => {},
    onQuoteTarget: () => {},
    copyText: () => {},
  });
  assert.deepEqual(
    desktopItems.map(item => item.label),
    ["打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "引用此文件到输入框", "复制路径", "复制相对路径"],
  );
  assert.equal(desktopItems.find(i => i.id === "quote-target")?.separatorBefore, undefined, "引用项上方不额外插入分隔线");
  assert.equal(desktopItems.find(i => i.id === "copy-absolute-path")?.separatorBefore, true, "仅首个复制项上方带分隔线");
});

// 旧位置：assets/harness/core/object-capabilities.js:649-860
test("LP-0414：openInModel 与 ReaderFileContextMenu 统一委托 core/object-capabilities.js 执行格式白名单、体积上限与跨端裁剪", async () => {
  // 1) openInModel.ts::resolveLocalFileContextActions 委托 describeWorkspaceTarget 拦截不支持格式、超体积、已删变更与只读
  const exeMenu = resolveLocalFileContextActions({
    path: "dist/setup.exe",
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.deepEqual(
    exeMenu.actions.map(a => a.id),
    ["open-explorer", "open-with", "copy-path", "copy-relative-path"],
    "不可预览二进制 .exe 必须隐藏打开文件/独立窗口/浏览器打开",
  );

  const androidHugeImg = resolveLocalFileContextActions({
    path: "assets/large.png",
    size: 5 * 1024 * 1024,
    isDesktopClient: false,
    isWideDesktop: false,
    isAndroid: true,
    workspaceOpenIn: false,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    androidHugeImg.actions.some(a => a.id === "open-browser"),
    false,
    "Android 超 4 MiB 图片隐藏浏览器打开",
  );

  const hugePdf = resolveLocalFileContextActions({
    path: "docs/spec.pdf",
    size: 40 * 1024 * 1024,
    isDesktopClient: true,
    isWideDesktop: true,
    isAndroid: false,
    workspaceOpenIn: true,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: true,
    canOpenBrowser: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    hugePdf.actions.some(a => a.id === "open-file"),
    false,
    "超 32 MiB PDF 隐藏打开文件",
  );
  assert.equal(
    hugePdf.actions.some(a => a.id === "open-browser"),
    true,
    "桌面端超 32 MiB PDF 保留浏览器打开",
  );

  const readOnlyHtml = resolveLocalFileContextActions({
    path: "docs/index.html",
    readOnly: true,
    isDesktopClient: false,
    isWideDesktop: false,
    isAndroid: false,
    workspaceOpenIn: false,
    isDirectory: false,
    canOpenFile: true,
    canOpenWindow: false,
    canOpenBrowser: true,
    canQuote: true,
    hasAbsolutePath: true,
    hasRelativePath: true,
  });
  assert.equal(
    readOnlyHtml.actions.some(a => a.id === "open-browser"),
    false,
    "只读会话隐藏宿主机浏览器打开",
  );
  assert.equal(
    readOnlyHtml.actions.some(a => a.id === "quote-file"),
    false,
    "只读会话隐藏引用到输入框",
  );

  // 2) ReaderFileContextMenu 同步执行 PDF/Android 体积上限、只读、工作区外与已删除变更裁剪
  const readerMenuMod = await loadReaderContextMenuExports();
  const androidPdf = readerMenuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "docs/spec.pdf", absolutePath: "E:\\repo\\docs\\spec.pdf" },
    targetSize: 40 * 1024 * 1024,
    isDesktopClient: false,
    isAndroidContainer: true,
    readOnly: false,
    onOpenInRightTab: () => {},
    onOpenBrowser: () => {},
    onQuoteTarget: () => {},
    copyText: () => {},
  });
  assert.deepEqual(
    androidPdf.map(i => i.label),
    ["引用此文件到输入框", "复制路径", "复制相对路径"],
  );
});

async function flushTestMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

let lpSsrServer = null;
let lpSsrCacheDir = null;

async function loadLpSsrModule(modulePath) {
  if (!lpSsrServer) {
    lpSsrCacheDir = path.resolve(os.tmpdir(), `elves-vite-lp-aux03-${process.pid}-${Date.now()}`);
    lpSsrServer = await createWorkspaceViteServer({
      configFile: path.resolve(rootDir, "apps/elves-workspace/vite.config.ts"),
      root: path.resolve(rootDir, "apps/elves-workspace"),
      cacheDir: lpSsrCacheDir,
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return lpSsrServer.ssrLoadModule(modulePath);
}

test.after(async () => {
  if (lpSsrServer) {
    await lpSsrServer.close();
    lpSsrServer = null;
  }
  if (lpSsrCacheDir) {
    rmSync(lpSsrCacheDir, { recursive: true, force: true });
    lpSsrCacheDir = null;
  }
});

// LP-0171（搬自 6072e9be6 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:4092,4117,4347）：
// Claude 权限读取失败不自动循环重试、实例不匹配拒绝、显式重读可恢复，空候选不隐藏且待生效说明含原生 reason
test("LP-0171：Claude 权限目录读取校验防循环与显式重读恢复、空目录保留入口及待生效原因展示", async () => {
  const auxMod = await loadLpSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  const menusMod = await loadLpSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  assert.equal(typeof auxMod.createPermissionCatalogController, "function", "LP-0171：useWorkspaceRootAux 必须导出 createPermissionCatalogController");

  let nowMs = 1_700_000_000_000;
  let reads = 0;
  const notices = [];
  const snapshots = [];
  let apiImpl = async () => {
    reads += 1;
    return {
      instanceId: "claude:wsl:other",
      backend: "claude",
      supportedModes: ["bypassPermissions"],
      settings: { permissionMode: "bypassPermissions" },
    };
  };
  let scope = "device-a";
  const ctrl = auxMod.createPermissionCatalogController({
    now: () => nowMs,
    getScope: () => scope,
    loadPermissions: (id, signal) => apiImpl(id, signal),
    onNotice: (msg, isError) => notices.push([msg, isError]),
    onChange: map => snapshots.push(map),
  });

  // 1) 实例不匹配必须拒绝，清空候选与默认值，记录错误缓存但后台自动同步静默不弹强提示
  await ctrl.load("claude:wsl:fixture", { explicit: false });
  assert.equal(reads, 1);
  const failedEntry = ctrl.get("claude:wsl:fixture");
  assert.equal(failedEntry?.defaultMode, "");
  assert.deepEqual(failedEntry?.modes, []);
  assert.match(String(failedEntry?.error || ""), /不匹配/);
  assert.equal(notices.length, 0, "后台自动同步权限目录失败须静默处理，不弹强提示");

  // 2) 失败后的页面自动刷新不得形成读取循环；显式重读（explicit=true）若仍失败则提示原因
  await ctrl.load("claude:wsl:fixture", { explicit: false });
  assert.equal(reads, 1, "失败后的页面刷新不得形成读取循环");
  await ctrl.load("claude:wsl:fixture", { explicit: true });
  assert.equal(reads, 2);
  assert.match(String(notices.at(-1)?.[0] || ""), /不匹配/);
  assert.equal(notices.at(-1)?.[1], true);

  // 3) 显式重读（点击/键盘打开权限按钮）跳过错误缓存恢复 manual 选项
  apiImpl = async id => {
    reads += 1;
    return {
      instanceId: id,
      backend: "claude",
      supportedModes: ["manual", "acceptEdits", "plan"],
      settings: { permissionMode: "manual" },
    };
  };
  await ctrl.load("claude:wsl:fixture", { explicit: true });
  assert.equal(reads, 3);
  const okEntry = ctrl.get("claude:wsl:fixture");
  assert.equal(okEntry?.error, undefined);
  assert.equal(okEntry?.defaultMode, "manual");
  assert.deepEqual(okEntry?.modes, ["manual", "acceptEdits", "plan"]);

  // 4) 60s 内有效缓存不重复请求，授权切换后缓存失效重新读取
  await ctrl.load("claude:wsl:fixture", { explicit: false });
  assert.equal(reads, 3);
  scope = "device-b";
  await ctrl.load("claude:wsl:fixture", { explicit: false });
  assert.equal(reads, 4);
  ctrl.dispose();

  // 5) Claude 空候选/读取失败时按钮不能消失（保留重读入口）且显示失败提示 title；待生效时含原生 reason 与 data-permission-pending
  const failedHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "",
      supportedModes: [],
      catalogError: "实例权限读取结果不匹配，请重新读取。",
    }),
  );
  assert.match(failedHtml, /permission-button/, "Claude 权限目录读取失败时按钮必须保留以便点击重读");
  assert.match(failedHtml, /实例权限读取失败：实例权限读取结果不匹配，请重新读取。；点击重新读取/);

  const pendingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "plan",
      supportedModes: ["default", "acceptEdits", "plan"],
      pendingMode: "plan",
      effectiveMode: "acceptEdits",
      pendingReason: "原生正在等待审批",
    }),
  );
  assert.match(pendingHtml, /data-permission-pending="true"/);
  assert.match(pendingHtml, /data-permission-mode="plan"/);
  assert.match(pendingHtml, /已选“计划”，待生效；当前“接受编辑”。原生正在等待审批/);

  const appliedHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "plan",
      supportedModes: ["default", "acceptEdits", "plan"],
      pendingMode: null,
      effectiveMode: null,
    }),
  );
  assert.match(appliedHtml, /data-permission-pending="false"/);
  assert.doesNotMatch(appliedHtml, /待生效/);
});

// LP-0311（搬自 6072e9be6 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:346,4496,4599,4985,5424）：
// 正文浏览器菜单跨端与授权失效 + Claude 额度刷新只回 7d 冻结双窗口、旧时间不回退、停用停止读取、新鲜缓存不重扫与预测缺金额不渲染占位
test("LP-0311：正文浏览器菜单跨端与切授权失效、额度只回 7d 冻结双窗口与预测缺金额无占位", async () => {
  // 1) 正文浏览器菜单（C2-0178）
  for (const android of [true, false]) {
    const opened = [];
    const requests = [];
    const notices = [];
    let deviceId = "device-a";
    const localMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async url => {
        opened.push(["android", url]);
      },
    });
    const actions = localMod.createLocalFileReferenceActions({
      getScope: () => deviceId,
      getMainState: () => ({
        creating: false,
        selectedId: "thread-1",
        thread: { id: "thread-1", cwd: "E:/repo" },
      }),
      isAndroid: () => android,
      isReadOnly: () => false,
      request: async (endpoint, init) => {
        requests.push([endpoint, init.body]);
        return { ok: true };
      },
      baseHref: "http://127.0.0.1:45222/#thread=thread-1",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.equal(
      actions.getMenuOptions("./README.md", null).find(o => o.value === "openBrowser"),
      undefined,
      "非 HTML 文件不展示浏览器打开入口",
    );
    const options = actions.getMenuOptions("./index.html", null);
    const browserOption = options.find(o => o.value === "openBrowser");
    assert.ok(browserOption, "HTML 文件展示浏览器打开入口");
    assert.equal(browserOption.disabled, false, "浏览器入口不依赖正文预览回调");
    browserOption.action();
    await new Promise(resolve => setImmediate(resolve));
    if (android) {
      assert.equal(opened[0]?.[0], "android");
      assert.equal(new URL(opened[0][1]).pathname, "/api/workspace/view/thread-1/E%3A/repo/index.html");
      assert.deepEqual(requests, []);
    } else {
      assert.deepEqual(requests[0], ["/api/workspace/open-browser", { threadId: "thread-1", path: "E:/repo/index.html" }]);
      assert.deepEqual(opened, []);
    }
    deviceId = "other-device";
    browserOption.action();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(android ? opened.length : requests.length, 1, "切换授权后旧菜单动作失效");
    assert.deepEqual(notices, []);
  }

  // 2) Claude 额度刷新只回 7d 时冻结双窗口、原子替换、旧 observedAtMs 不回退、实例停用不读与缺金额不渲染占位（C2-0241/C2-0243/C2-0249/C2-0262）
  const auxMod = await loadLpSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  const footerMod = await loadLpSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  let nowMs = 1_750_000_000_000;
  const timers = new Map();
  let nextTimerId = 1;
  const reqs = [];
  const snapshots = [];
  const makeUsage = (fiveUsed, sevenUsed = 52) => ({
    source: "claude-native-usage",
    observedAtMs: nowMs,
    fiveHour: { usedPercentage: fiveUsed, resetsAt: new Date(nowMs + 3 * 3_600_000).toISOString() },
    sevenDay: { usedPercentage: sevenUsed, resetsAt: new Date(nowMs + 5 * 86_400_000).toISOString() },
  });
  const ctrl = auxMod.createInstanceQuotaController({
    now: () => nowMs,
    setTimer: (cb, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { cb, delayMs });
      return id;
    },
    clearTimer: id => timers.delete(id),
    isDocumentHidden: () => false,
    requestQuota: params =>
      new Promise((resolve, reject) => {
        reqs.push({ params, resolve, reject });
      }),
    onChange: s => snapshots.push(s),
  });
  const baseInput = {
    authScope: "scope-a",
    authenticated: true,
    connected: true,
    instanceEnabled: true,
    activeBackend: "claude",
    activeInstanceId: "claude:wsl:a",
    creating: false,
    selectedThreadId: "thread-1",
    capabilities: { claudeSubscriptionUsage: true },
    threadMeta: { id: "thread-1", backend: "claude", instanceId: "claude:wsl:a" },
  };
  ctrl.sync(baseInput);
  const initial = makeUsage(40, 52);
  reqs[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "same-account", usage: initial });
  await flushTestMicrotasks();
  const initialObservedAt = initial.observedAtMs;
  assert.equal(snapshots.at(-1)?.observedAtMs, initialObservedAt, "必须保留原始采集时间 usage.observedAtMs");

  // 刷新只回 7d（缺 fiveHour）：必须冻结原 5h/7d 双窗口并标 historical=true
  nowMs += 2.5 * 3_600_000;
  ctrl.sync(baseInput);
  const partial = makeUsage(70, 80);
  delete partial.fiveHour;
  reqs[1].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "same-account", usage: partial });
  await flushTestMicrotasks();
  const frozen = snapshots.at(-1);
  assert.deepEqual(
    frozen?.windows?.map(w => `${w.short}:${w.remainingPercent}%`),
    ["5h:60%", "7d:48%"],
    "刷新只回 7d 时必须冻结原有 5h/7d 双窗口，不得清空或拼接",
  );
  assert.equal(frozen?.observedAtMs, initialObservedAt, "冻结态必须保留原采集时间");
  assert.equal(frozen?.historical, true, "冻结态必须标记 historical=true");
  const frozenHeader = auxMod.buildExternalQuotaHeaderMeta(frozen, null, frozen.windows, "", false);
  assert.match(frozenHeader.compactButtonAria, /上次记录/, "冻结态 aria-label 必须标注上次记录");
  const frozenBarHtml = renderToStaticMarkup(React.createElement(footerMod.ExternalQuotaBar, { quota: frozen }));
  const frozenBarText = frozenBarHtml.replace(/<[^>]+>/g, "");
  assert.equal(frozenBarText, "5h60%7d48%", "底栏可见按钮文本不得出现上次记录前缀");

  // 拿到新一对（含无金额仅 Token 的本地指标）后原子替换，并清除上次记录
  nowMs += 61_000;
  ctrl.sync(baseInput);
  const full = makeUsage(50, 80);
  const end = Date.parse(full.fiveHour.resetsAt);
  full.fiveHour.metrics = {
    source: "claude-wsl-local-journal",
    observedAtMs: full.observedAtMs,
    windowStartMs: end - 18_000_000,
    windowEndMs: end,
    usedTokens: 100,
    usedCostUsd: null,
  };
  reqs[2].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "same-account", usage: full });
  await flushTestMicrotasks();
  const replaced = snapshots.at(-1);
  assert.deepEqual(
    replaced?.windows?.map(w => `${w.short}:${w.remainingPercent}%`),
    ["5h:50%", "7d:20%"],
  );
  const replacedHeader = auxMod.buildExternalQuotaHeaderMeta(replaced, null, replaced.windows, "", false);
  assert.doesNotMatch(replacedHeader.compactButtonAria, /上次记录/);
  const tokenOnlyConsumedHtml = renderToStaticMarkup(
    React.createElement(footerMod.QuotaMetricBadge, {
      kind: "consumed",
      cost: replaced.windows[0].usedCostUsd,
      tokens: replaced.windows[0].usedTokens,
      title: "已消耗",
    }),
  );
  const tokenOnlyForecastHtml = renderToStaticMarkup(
    React.createElement(footerMod.QuotaMetricBadge, {
      kind: "forecast",
      cost: replaced.windows[0].estimatedTotalCostUsd,
      tokens: replaced.windows[0].estimatedTotalTokens,
      title: "预估总额度",
    }),
  );
  assert.match(tokenOnlyConsumedHtml, /100 Token/);
  assert.match(tokenOnlyForecastHtml, /200 Token/);
  assert.doesNotMatch(tokenOnlyForecastHtml, /claude-usage-slash|\$/);

  // 较旧 observedAtMs 不回退已更新的额度
  nowMs += 61_000;
  ctrl.sync(baseInput);
  const stale = { ...makeUsage(10, 10), observedAtMs: initialObservedAt };
  reqs[3].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "same-account", usage: stale });
  await flushTestMicrotasks();
  assert.equal(snapshots.at(-1)?.windows?.[0]?.remainingPercent, 50, "较旧 observedAtMs 响应不得回退新额度");

  // 实例停用时停止读取并隐藏额度
  ctrl.sync({ ...baseInput, instanceEnabled: false });
  assert.equal(snapshots.at(-1), null, "实例停用时必须隐藏额度并停止读取");
  assert.equal(timers.size, 0);
  ctrl.dispose();
});

// LP-0317（搬自 6072e9be6 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:2359,3695-3797）：
// 编辑框后台焦点快照恢复与 11 种失效条件防抢焦点 + AGY 2000ms 执行期轮询/结束降频/缓存恢复
test("LP-0317：编辑框后台焦点快照恢复、11 种失效条件防抢焦点与 AGY 2000ms 轮询缓存恢复", async () => {
  const composerMod = await loadLpSsrModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof composerMod.createPromptFocusSnapshotController, "function", "LP-0317：PromptComposer 必须导出 createPromptFocusSnapshotController");

  function makeFocusHarness(initialSelection = { start: 4, end: 9 }) {
    const docListeners = new Map();
    const winListeners = new Map();
    const restores = [];
    const body = { nodeName: "BODY" };
    const documentElement = { nodeName: "HTML" };
    const state = {
      authenticated: true,
      selectedId: "thread-1",
      selectionToken: "tok-1",
      scope: "device-1",
      dialog: false,
      inert: false,
      compact: false,
      focusEffective: true,
      promptOverride: null,
    };
    const prompt = {
      isConnected: true,
      disabled: false,
      _approvalBlurring: false,
      focusCalls: 0,
      focusOptions: null,
      contains(target) {
        return target === this;
      },
      closest(sel) {
        if (sel === "[inert]") return state.inert ? {} : null;
        if (sel === ".composer.is-compact-for-approval") return state.compact ? {} : null;
        return null;
      },
      focus(opts) {
        this.focusCalls += 1;
        this.focusOptions = opts;
        if (state.focusEffective) documentMock.activeElement = this;
      },
    };
    const documentMock = {
      hidden: false,
      focused: true,
      body,
      documentElement,
      activeElement: prompt,
      hasFocus: () => documentMock.focused,
      querySelector: sel => (sel === "dialog[open]" && state.dialog ? {} : null),
      addEventListener: (t, fn) => docListeners.set(t, fn),
      removeEventListener: t => docListeners.delete(t),
    };
    const windowMock = {
      addEventListener: (t, fn) => winListeners.set(t, fn),
      removeEventListener: t => winListeners.delete(t),
    };
    const ctrl = composerMod.createPromptFocusSnapshotController({
      doc: documentMock,
      win: windowMock,
      isAuthenticated: () => state.authenticated,
      getPromptElement: () => state.promptOverride ?? prompt,
      getContextKey: () => ({ threadId: state.selectedId, selectionToken: state.selectionToken, scope: state.scope }),
      readSelection: () => initialSelection,
      canTakeFocus: () => true,
      focusEditor: (el, opts) => {
        el.focus({ preventScroll: true });
        if (opts.requireActiveAfterFocus && documentMock.activeElement !== el) return false;
        if (opts.selection) restores.push([el, opts.selection.start, opts.selection.end]);
        return true;
      },
    });
    const losePromptFirst = () => {
      documentMock.activeElement = body;
      docListeners.get("focusout")({ target: prompt, relatedTarget: null });
      winListeners.get("blur")();
    };
    return {
      state,
      document: documentMock,
      prompt,
      docListeners,
      winListeners,
      restores,
      rememberPromptFocus: () => winListeners.get("blur")(),
      restorePromptFocus: () => winListeners.get("focus")(),
      losePromptFirst,
      dispose: () => ctrl.dispose(),
    };
  }

  // 1) 正常切回前台恢复焦点与选区，连续事件不重复恢复；WebView 未拿到焦点或 focus 未生效时保留快照等待
  {
    const h = makeFocusHarness({ start: 4, end: 9 });
    h.losePromptFirst();
    h.document.focused = false;
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 0);
    h.document.focused = true;
    h.state.focusEffective = false;
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 1);
    assert.equal(h.restores.length, 0);
    h.state.focusEffective = true;
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 2);
    assert.equal(h.prompt.focusOptions?.preventScroll, true);
    assert.deepEqual(h.restores[0], [h.prompt, 4, 9]);
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 2, "多个前台事件不能重复改写选区");
    h.dispose();
  }

  // 2) C2-0900 全部 11 种失效条件：旧编辑框快照不得抢焦点
  for (const change of [
    h => {
      h.state.selectedId = "other";
    },
    h => {
      h.state.selectionToken = "new-selection";
    },
    h => {
      h.state.scope = "device-2";
    },
    h => {
      h.state.promptOverride = { ...h.prompt };
    },
    h => {
      h.state.dialog = true;
    },
    h => {
      h.state.inert = true;
    },
    h => {
      h.prompt.disabled = true;
    },
    h => {
      h.document.activeElement = {};
    },
    h => {
      h.docListeners.get("focusin")({ target: {} });
    },
    h => {
      h.docListeners.get("pointerdown")({ target: {} });
    },
    h => {
      h.docListeners.get("focusout")({ target: h.prompt, relatedTarget: {} });
    },
  ]) {
    const h = makeFocusHarness();
    h.losePromptFirst();
    change(h);
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 0);
    assert.equal(h.restores.length, 0);
    h.dispose();
  }

  // 2.5) 手机端息屏亮屏防误抢焦回归：
  // ① 点击页面不可聚焦空白区时真实浏览器先触发外部 pointerdown 再触发 focusout(relatedTarget=null)，不得重新写回快照；
  // ② Android 容器（ElvesAndroid）或纯触屏粗指针环境禁用后台被动回焦，防止锁屏再亮屏在空编辑框上诱发原生浮层。
  {
    const h = makeFocusHarness();
    h.docListeners.get("pointerdown")({ target: { nodeName: "HEADER" } });
    h.document.activeElement = h.document.body;
    h.docListeners.get("focusout")({ target: h.prompt, relatedTarget: null });
    h.winListeners.get("blur")();
    h.document.hidden = true;
    h.docListeners.get("visibilitychange")();
    h.document.hidden = false;
    h.docListeners.get("visibilitychange")();
    h.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 0, "外部空白处 pointerdown 先于 focusout(relatedTarget=null) 时不得写回后台焦点快照");
    assert.equal(h.restores.length, 0);
    h.dispose();
  }
  for (const mobileEnv of [
    {
      label: "Android 容器",
      patch: win => {
        win.ElvesAndroid = { postMessage() {} };
      },
    },
    {
      label: "触屏移动网页",
      patch: win => {
        win.innerWidth = 390;
        win.navigator = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile" };
      },
    },
  ]) {
    const docListeners = new Map();
    const winListeners = new Map();
    const body = { nodeName: "BODY" };
    const prompt = {
      isConnected: true,
      disabled: false,
      focusCalls: 0,
      contains: target => target === prompt,
      closest: () => null,
      focus() {
        this.focusCalls += 1;
        docMock.activeElement = this;
      },
    };
    const docMock = {
      hidden: false,
      body,
      documentElement: { nodeName: "HTML" },
      activeElement: prompt,
      hasFocus: () => true,
      querySelector: () => null,
      addEventListener: (t, fn) => docListeners.set(t, fn),
      removeEventListener: t => docListeners.delete(t),
    };
    const winMock = {
      addEventListener: (t, fn) => winListeners.set(t, fn),
      removeEventListener: t => winListeners.delete(t),
    };
    mobileEnv.patch(winMock);
    const ctrl = composerMod.createPromptFocusSnapshotController({
      doc: docMock,
      win: winMock,
      isAuthenticated: () => true,
      getPromptElement: () => prompt,
      getContextKey: () => ({ threadId: "t-mob", selectionToken: "t-mob", scope: "dev-m" }),
      readSelection: () => ({ start: 0, end: 0 }),
      focusEditor: el => {
        el.focus({ preventScroll: true });
        return true;
      },
    });
    docMock.activeElement = body;
    docListeners.get("focusout")({ target: prompt, relatedTarget: null });
    winListeners.get("blur")();
    docMock.hidden = true;
    docListeners.get("visibilitychange")();
    docMock.hidden = false;
    docListeners.get("visibilitychange")();
    winListeners.get("focus")();
    assert.equal(prompt.focusCalls, 0, `${mobileEnv.label}锁屏再亮屏不得被动抢回编辑框焦点`);
    assert.equal(ctrl.hasSnapshot(), false, `${mobileEnv.label}不得保存后台焦点快照`);
    ctrl.dispose();
  }

  // 3) C2-0883：AGY 执行期 2000ms 轮询、结束后 15000ms 降频、重开会话在 turns 就绪前先从缓存恢复
  const auxMod = await loadLpSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  let nowMs = 1_760_000_000_000;
  const timers = new Map();
  let timerSeq = 1;
  const metricsReqs = [];
  const persisted = new Map();
  const snapshots = [];
  const agyCtrl = auxMod.createSessionMetricsController({
    now: () => nowMs,
    setTimer: (cb, ms) => {
      const id = timerSeq++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimer: id => timers.delete(id),
    isDocumentHidden: () => false,
    getCachedMetrics: tid => persisted.get(tid) ?? null,
    requestMetrics: payload =>
      new Promise((resolve, reject) => {
        metricsReqs.push({ payload, resolve, reject });
      }),
    onSnapshot: (snap, meta) => {
      snapshots.push(snap);
      if (snap && meta?.persist && meta.threadId) persisted.set(meta.threadId, snap);
    },
  });
  const agyBase = {
    authenticated: true,
    connected: true,
    metricsActive: true,
    capabilities: { sessionMetrics: true },
    creating: false,
    authScope: "local",
    activeBackend: "antigravity",
    activeInstanceId: "antigravity:local",
    selectedThreadId: "agy-t1",
    threadMeta: { id: "agy-t1", backend: "antigravity", instanceId: "antigravity:local" },
    threadTurns: [{ id: "turn-1" }],
    isRunning: true,
    tokenUsageVersion: 0,
  };
  agyCtrl.sync(agyBase);
  assert.equal(metricsReqs.length, 1);
  metricsReqs[0].resolve({
    ok: true,
    threadId: "agy-t1",
    backend: "antigravity",
    metrics: { source: "antigravity-acp", turnId: "turn-1", steps: 1, turnTokens: 120, totalTokens: 120 },
  });
  await flushTestMicrotasks();
  assert.equal([...timers.values()].at(-1)?.ms, 2000, "AGY 执行期必须按 2000ms 轮询");

  // 结束转为 idle 后落盘缓存并降频至 15000ms
  agyCtrl.sync({ ...agyBase, isRunning: false });
  metricsReqs[1].resolve({
    ok: true,
    threadId: "agy-t1",
    backend: "antigravity",
    metrics: {
      source: "antigravity-acp",
      turnId: "turn-1",
      steps: 2,
      timedRequests: 2,
      requestDurationMs: 4000,
      timedOutputTokens: 25,
      turnTokens: 320,
      totalTokens: 320,
    },
  });
  await flushTestMicrotasks();
  assert.equal([...timers.values()].at(-1)?.ms, 15000, "AGY 结束后必须降频为 15000ms");
  assert.equal(persisted.get("agy-t1")?.totalTokens, 320);

  // 重开会话时即使 turns 尚未就绪也先从缓存恢复展示
  agyCtrl.reset();
  agyCtrl.sync({ ...agyBase, threadTurns: [], isRunning: false });
  assert.equal(snapshots.at(-1)?.totalTokens, 320, "重开 AGY 会话在 turns 就绪前须先完整恢复缓存");
  agyCtrl.dispose();
});

function createMiniDocumentMock() {
  const makeNode = (tag, ns = null) => {
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: String(tag).toUpperCase(),
      namespaceURI: ns,
      className: "",
      dataset: {},
      children,
      innerHTML: "",
      textContent: "",
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      append(...items) {
        children.push(...items);
      },
      appendChild(item) {
        children.push(item);
        return item;
      },
      prepend(...items) {
        children.unshift(...items);
      },
      querySelector(selector) {
        if (selector.includes("ui-icon")) {
          return children.find(child => String(child?.className || "").includes("ui-icon")) ?? null;
        }
        if (selector === ".message-file-label") {
          return children.find(child => String(child?.className || "").includes("message-file-label")) ?? null;
        }
        return null;
      },
      classList: {
        contains(name) {
          return String(node.className || "")
            .split(/\s+/)
            .includes(name);
        },
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return node;
  };
  return {
    createElement: tag => makeNode(tag, null),
    createElementNS: (ns, tag) => makeNode(tag, ns),
    createTextNode: text => ({ textContent: String(text) }),
    addEventListener() {},
    removeEventListener() {},
  };
}

function createMockLocalFileLink(rawPath, { messageFile = false, line = null, labelText = "" } = {}) {
  const events = new Map();
  const attrs = new Map();
  const children = [];
  const classes = new Set(messageFile ? ["local-file-reference", "message-file-reference"] : ["local-file-reference"]);
  const link = {
    tagName: "A",
    isConnected: true,
    dataset: { localFilePath: rawPath, ...(line != null ? { localFileLine: String(line) } : {}) },
    textContent: labelText || rawPath,
    children,
    events,
    attributes: attrs,
    classList: {
      contains: name => classes.has(name),
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
    },
    prepend(...nodes) {
      children.unshift(...nodes);
    },
    querySelector(selector) {
      if (selector.includes("ui-icon")) {
        return children.find(child => String(child?.className || "").includes("ui-icon")) ?? null;
      }
      if (selector === ".message-file-label") {
        return labelText ? { textContent: labelText } : null;
      }
      return null;
    },
    contains: node => node === link || children.includes(node),
    getBoundingClientRect: () => ({ left: 10, bottom: 30, width: 80, height: 18 }),
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    addEventListener(name, fn) {
      const list = events.get(name) || [];
      list.push(fn);
      events.set(name, list);
    },
    fire(name, extra = {}) {
      const ev = {
        button: 0,
        isPrimary: true,
        pointerId: 1,
        pointerType: "mouse",
        clientX: 12,
        clientY: 24,
        prevented: false,
        stopped: false,
        immediate: false,
        preventDefault() {
          this.prevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
        stopImmediatePropagation() {
          this.immediate = true;
        },
        ...extra,
      };
      for (const fn of events.get(name) || []) {
        fn(ev);
        if (ev.immediate) break;
      }
      return ev;
    },
  };
  return link;
}

// LP-0298（搬自 6072e9be6 scripts/harness-ui-state/01-navigation-settings.case.mjs:2431,2452,2491,2625,3024,3032,3043,3054）：
// 正文文件引用路径解析、Markdown 渲染、前置文档图标绑定、左键复用菜单动作与跨端/侧边原项目身份浏览器打开
test("LP-0298：正文文件引用解析/渲染/前置文档图标、左键打开与跨端侧边原身份浏览器打开", async () => {
  const { localFileReference } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);

  // 1) 旧用例 01-navigation-settings.case.mjs:2431（C2-0165）
  for (const value of ["README.md", "app.ts", "app.ts:12", "README.md#L10", "LICENSE", "README%2Emd"]) {
    assert.equal(localFileReference(value, true), null, value);
  }
  for (const [value, expectedPath, line] of [
    ["src/app.ts", "src/app.ts", null],
    ["./README.md", "./README.md", null],
    ["docs/guide.markdown", "docs/guide.markdown", null],
    ["./notes.mdown", "./notes.mdown", null],
    ["docs/spec.mkd:5", "docs/spec.mkd", 5],
    ["src\\app.ts:12:3", "src/app.ts", 12],
    [".\\README.md", "./README.md", null],
    ["E:\\repo\\app.ts#L9", "E:/repo/app.ts", 9],
    ["/home/junes/repo/app.ts", "/home/junes/repo/app.ts", null],
    ["file:///E:/repo/app.ts", "E:/repo/app.ts", null],
    ["src%2Fapp.ts", "src/app.ts", null],
  ]) {
    assert.deepEqual(localFileReference(value), { path: expectedPath, name: expectedPath.split("/").at(-1), line });
  }
  for (const value of ["https://example.com/app.ts", "javascript:alert(1)", "file://other-host/app.ts"]) {
    assert.equal(localFileReference(value, true), null, value);
  }

  // 2) 旧用例 01-navigation-settings.case.mjs:2452（C2-0166）
  const fixture = createTestMarkdownRenderer();
  const plain = fixture.markdown("README.md `app.ts:12` [README.md](README.md)");
  assert.doesNotMatch(plain, /data-local-file-path|local-file-reference/);
  assert.match(plain, /README\.md/);
  assert.match(plain, /<code>app\.ts:12<\/code>/);
  const files = fixture.markdown("src/app.ts `./README.md` [app.ts](src/app.ts#L12)");
  assert.equal((files.match(/data-local-file-path=/g) || []).length, 3);
  assert.match(files, /data-local-file-path="src\/app\.ts" data-local-file-line="12"/);
  const artifacts = fixture.markdown("[安装包（19.2 MiB）](E:/repo/out/setup.exe) · [便携版](E:/repo/out/portable.exe) · [ ](src/app.ts)");
  for (const [filePath, label] of [
    ["E:/repo/out/setup.exe", "安装包（19.2 MiB）"],
    ["E:/repo/out/portable.exe", "便携版"],
    ["src/app.ts", "app.ts"],
  ]) {
    assert.ok(artifacts.includes(`data-local-file-path="${filePath}" title="${filePath}"><span class="message-file-label">${label}</span>`));
  }
  assert.match(
    fixture.markdown("[**说明** &amp; 示例](./README.md:9)"),
    /data-local-file-line="9"[^>]*><span class="message-file-label"><strong>说明<\/strong> &amp; 示例<\/span>/,
  );
  const imageLabel = fixture.markdown("[![封面](image)](./README.md)", [{ source: "image", url: "/api/images/00000000000000000000" }]);
  assert.equal((imageLabel.match(/<a\b/g) || []).length, 1, "文件标签里的图像不生成第二个交互目标");
  assert.doesNotMatch(imageLabel, /<(?:img|button)\b/);
  assert.match(imageLabel, /class="message-file-label">封面<\/span>/);
  const webLink = fixture.markdown("[网页](https://example.com/report)");
  assert.match(webLink, /target="_blank"[^>]*>网页<\/a>/);
  assert.doesNotMatch(webLink, /message-file-reference/);
  const documentLink = fixture.markdown("[文档说明](README.md)", [], { fileDocument: true });
  assert.match(documentLink, /data-local-file-path="README\.md"[^>]*>README\.md<\/a>/, "文件预览文档仍保留原有相对链接和展示");
  assert.doesNotMatch(documentLink, /message-file-reference/);

  // 3) 旧用例 01-navigation-settings.case.mjs:2491（C2-0167）与 :2625（C2-0168）
  const { bindLocalFileReferences } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const prevDoc = globalThis.document;
  globalThis.document = createMiniDocumentMock();
  try {
    const links = [
      createMockLocalFileLink("README.md", { messageFile: true }),
      createMockLocalFileLink("app.ts:12"),
      createMockLocalFileLink("src/app.ts", { messageFile: true }),
      createMockLocalFileLink("./README.md"),
    ];
    bindLocalFileReferences({ querySelectorAll: () => links });
    bindLocalFileReferences({ querySelectorAll: () => links });
    assert.equal(links[0].events.size, 0);
    assert.equal(links[1].events.size, 0);
    assert.deepEqual(
      links.map(item => item.children.map(node => node.dataset?.icon || "")),
      [[], [], ["document"], []],
      "仅正文真实路径 .message-file-reference 前置一次 document 图标",
    );
    assert.equal(links[2].children[0].children[0]?.tagName, "SVG");
    for (const item of links.slice(2)) {
      assert.ok(item.events.has("contextmenu"));
      assert.ok(item.events.has("pointerdown"));
    }

    // 左键复用右键菜单 openFile、保留行号与禁用校验、Shift+F10 与自动关闭已开菜单
    const clickLink = createMockLocalFileLink("src/VolcengineTtsHttpClient.java#L12");
    const opened = [];
    const menus = [];
    const closed = [];
    const state = { disabled: false };
    const bindClick = () =>
      bindLocalFileReferences(
        { querySelectorAll: () => [clickLink] },
        {
          openFile: (...args) => opened.push(["fallback", ...args]),
          getMenuOptions: (p, line) => [{ value: "openFile", label: "打开文件", disabled: state.disabled, action: () => opened.push(["menu", p, line]) }],
          openPopupMenu: (el, opts, pos) => {
            menus.push([el, opts, pos]);
            return () => closed.push(true);
          },
        },
      );
    bindClick();
    bindClick();
    clickLink.fire("click", { button: 2 });
    assert.equal(opened.length, 0);
    let otherClicks = 0;
    clickLink.addEventListener("click", () => {
      otherClicks += 1;
    });
    const firstClick = clickLink.fire("click");
    assert.equal(firstClick.prevented, true);
    assert.equal(firstClick.immediate, true);
    assert.equal(otherClicks, 0);
    assert.deepEqual(opened, [["menu", "src/VolcengineTtsHttpClient.java", 12]]);
    assert.equal(menus.length, 0);
    clickLink.dataset.localFileLine = "31";
    clickLink.fire("click");
    assert.deepEqual(opened.at(-1), ["menu", "src/VolcengineTtsHttpClient.java", 31]);
    state.disabled = true;
    clickLink.fire("click");
    assert.equal(opened.length, 2, "菜单禁用时不能回退到独立 openFile 回调");
    clickLink.fire("contextmenu");
    clickLink.fire("keydown", { key: "F10", shiftKey: true });
    assert.equal(menus.length, 2);
    assert.equal(opened.length, 2);
    const closedBefore = closed.length;
    clickLink.fire("click");
    assert.equal(closed.length, closedBefore + 1, "左键点击须关闭已打开的文件右键菜单");
    assert.equal(opened.length, 2);
  } finally {
    globalThis.document = prevDoc;
  }

  // 4) 旧用例 01-navigation-settings.case.mjs:3024,3032,3043,3054（C2-0175）
  const relatedState = await loadLpSsrModule("/src/protocol/session/related-state.ts");
  const localMod = await loadLpSsrModule("/src/workspace/localFileMenuController.tsx");
  assert.equal(typeof localMod.resolveEffectiveFileBrowserThreadId, "function", "必须导出 resolveEffectiveFileBrowserThreadId");
  assert.equal(typeof localMod.installLocalFileOpenListener, "function", "必须导出 installLocalFileOpenListener");

  const prevWindow = globalThis.window;
  const prevMatchMedia = globalThis.matchMedia;
  const prevAndroid = globalThis.ElvesAndroid;
  const listeners = new Map();
  const openedAndroid = [];
  const notices = [];
  const requests = [];
  const mockWin = {
    __TAURI__: { core: { invoke() {} } },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
  };
  globalThis.window = mockWin;
  globalThis.ElvesAndroid = {
    openBrowser(url) {
      openedAndroid.push(url);
    },
  };
  try {
    // 窄版 Windows 客户端与非 Android 窄屏网页仍调用系统默认浏览器 /api/workspace/open-browser
    globalThis.matchMedia = () => ({ matches: false });
    relatedState.setRelatedSessionView(null);
    const reqFn = async (endpoint, init) => {
      requests.push([endpoint, init.body]);
      return { ok: true };
    };
    await localMod.openLocalFileInBrowser({
      path: "AGENTS.md",
      isAndroidContainer: false,
      selectedThreadId: "thread-1",
      request: reqFn,
      onNotice: (...a) => notices.push(a),
    });
    assert.deepEqual(requests, [["/api/workspace/open-browser", { threadId: "thread-1", path: "AGENTS.md" }]]);
    assert.deepEqual(openedAndroid, []);

    // PC / 窄屏侧边会话自动采用 relatedSessionView.openedFromThreadId 原项目身份（而非侧边会话自身 ID）
    requests.length = 0;
    relatedState.setRelatedSessionView({ kind: "side", threadId: "side-1", openedFromThreadId: "parent-thread" });
    assert.equal(
      localMod.resolveEffectiveFileBrowserThreadId({ creating: false, selectedThreadId: "side-1" }),
      "parent-thread",
      "侧边会话未显式传 parentThreadId 时须自动读取 relatedSessionView.openedFromThreadId",
    );
    await localMod.openLocalFileInBrowser({
      path: "README.md",
      isAndroidContainer: false,
      selectedThreadId: "side-1",
      request: reqFn,
      onNotice: (...a) => notices.push(a),
    });
    assert.deepEqual(requests, [["/api/workspace/open-browser", { threadId: "parent-thread", path: "README.md" }]]);
    assert.deepEqual(openedAndroid, []);

    // Android 无论宽屏/窄屏均使用内置浏览器 /api/workspace/view/<threadId>/<path>，不请求系统浏览器
    relatedState.setRelatedSessionView(null);
    const androidLocalMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async url => {
        openedAndroid.push(url);
      },
    });
    for (const desktop of [true, false]) {
      globalThis.matchMedia = () => ({ matches: desktop });
      requests.length = 0;
      openedAndroid.length = 0;
      await androidLocalMod.openLocalFileInBrowser({
        path: "docs/index.html",
        isAndroidContainer: true,
        selectedThreadId: "thread-1",
        baseHref: "http://127.0.0.1:45222/#thread=thread-1",
        request: reqFn,
        onNotice: (...a) => notices.push(a),
      });
      assert.deepEqual(requests, []);
      assert.equal(openedAndroid.length, 1);
      assert.equal(new URL(openedAndroid[0]).pathname, "/api/workspace/view/thread-1/docs/index.html");
      assert.deepEqual(notices, []);
    }

    // elves-open-local-file 自定义事件由 installLocalFileOpenListener 转发到 openLocalFileInBrowser
    requests.length = 0;
    relatedState.setRelatedSessionView({ kind: "side", threadId: "side-2", parentThreadId: "parent-from-event" });
    const disposeListener = localMod.installLocalFileOpenListener({
      isAndroidContainer: () => false,
      getSelectedThreadId: () => "side-2",
      getSelectedProjectId: () => null,
      isCreating: () => false,
      request: reqFn,
      onNotice: (...a) => notices.push(a),
    });
    mockWin.dispatchEvent({ type: "elves-open-local-file", detail: { path: "docs/spec.html" } });
    await flushTestMicrotasks();
    assert.deepEqual(requests, [["/api/workspace/open-browser", { threadId: "parent-from-event", path: "docs/spec.html" }]]);
    disposeListener();
  } finally {
    relatedState.setRelatedSessionView(null);
    globalThis.window = prevWindow;
    globalThis.matchMedia = prevMatchMedia;
    globalThis.ElvesAndroid = prevAndroid;
  }
});

// LP-0754（旧位置 assets/harness/markdown.js:1131-1298 & session-files.js:2096-2120；旧用例 18-skills-effort-approval-deck.case.mjs:1794）：
// 正文前置文档图标、悬停/按下预热、异步能力探测后展开与关闭同步、跨链接划词放行、文件预览 Markdown 浏览器菜单与左键兜底
test("LP-0754：Markdown 正文前置图标、异步能力探测关闭与文件预览 Markdown 浏览器菜单", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000 });
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const { bindLocalFileReferences, settlePendingFileReference } = markdownMod;
  const localMod = await loadLocalFileMenuExports();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = createMiniDocumentMock();
  let mockSelection = null;
  globalThis.window = {
    getSelection: () => mockSelection,
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    // 1) 正文 .message-file-reference 前置 document 图标 + settlePendingFileReference 同步前置 + fileDocument 不插图标
    const msgLink = createMockLocalFileLink("src/app.ts", { messageFile: true });
    const docLink = createMockLocalFileLink("README.md", { messageFile: false });
    const prefetched = [];
    const openedFallback = [];
    const popupRecords = [];
    bindLocalFileReferences(
      { querySelectorAll: () => [msgLink] },
      {
        openFile: (p, l) => openedFallback.push([p, l]),
        prefetchContextMenu: p => prefetched.push(p),
        getMenuOptions: (p, l) => [{ value: "copyPath", label: "复制路径", disabled: false, action: () => {} }],
      },
    );
    assert.equal(msgLink.children[0]?.dataset?.icon, "document", "正文 .message-file-reference 必须前置 document 图标");
    bindLocalFileReferences(
      { querySelectorAll: () => [docLink] },
      {
        allowFilename: true,
        openFile: (p, l) => openedFallback.push(["doc-file", p, l]),
        openBrowser: (p, l) => openedFallback.push(["doc-browser", p, l]),
        openPopupMenu: (_el, opts, pos) => {
          popupRecords.push({ opts, pos });
          return () => {};
        },
      },
    );
    assert.equal(docLink.children.length, 0, "fileDocument 相对链接不插入正文文档图标");

    // 2) 悬停 60ms 防抖预热 / pointerleave 取消 / 右键与触控按下预热
    msgLink.fire("pointerenter", { pointerType: "mouse" });
    t.mock.timers.tick(30);
    msgLink.fire("pointerleave", { pointerType: "mouse" });
    t.mock.timers.tick(60);
    assert.equal(prefetched.length, 0, "pointerleave 须取消 60ms 悬停预热");
    msgLink.fire("pointerenter", { pointerType: "mouse" });
    t.mock.timers.tick(60);
    assert.deepEqual(prefetched, ["src/app.ts"]);
    msgLink.fire("pointerdown", { button: 2, pointerType: "mouse" });
    msgLink.fire("pointerdown", { button: 0, pointerType: "touch" });
    assert.equal(prefetched.length, 3);

    // 3) 跨链接划词选区右键放行给全局选区菜单
    const outsideNode = {};
    mockSelection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "跨链接文字",
      getRangeAt: () => ({
        startContainer: msgLink,
        endContainer: outsideNode,
        intersectsNode: node => node === msgLink,
      }),
    };
    const crossEv = msgLink.fire("contextmenu");
    assert.equal(crossEv.prevented, false, "跨链接非折叠选区右键必须放行");
    mockSelection = null;

    // 4) 左键点击：不可预览隐藏 openFile 但有其他可用项时仍兜底调用 openFile 避免点死
    msgLink.fire("click");
    assert.deepEqual(openedFallback, [["src/app.ts", null]]);

    // 5) settlePendingFileReference 升级隐式链接同样前置 document 图标
    const pendingEl = createMiniDocumentMock().createElement("code");
    pendingEl.tagName = "CODE";
    pendingEl.isConnected = true;
    pendingEl.dataset.pendingFilePath = "src/demo.ts";
    pendingEl.textContent = "src/demo.ts";
    pendingEl.hasAttribute = name => name === "data-pending-file-path";
    let upgradedLink = null;
    pendingEl.replaceWith = node => {
      upgradedLink = node;
    };
    assert.equal(settlePendingFileReference(pendingEl, true, { openFile: () => {} }), true);
    assert.equal(upgradedLink?.children[0]?.dataset?.icon, "document", "隐式路径升级为 .message-file-reference 后须前置 document 图标");

    // 6) 文件预览 Markdown（fileDocument=true）默认右键菜单包含可用「文件」与「浏览器」两项
    docLink.fire("contextmenu");
    assert.equal(popupRecords.length, 1);
    assert.deepEqual(
      popupRecords[0].opts.map(item => ({ value: item.value, label: item.label, disabled: item.disabled })),
      [
        { value: "openFile", label: "文件", disabled: false },
        { value: "openBrowser", label: "浏览器", disabled: false },
      ],
    );
    popupRecords[0].opts[1].action();
    assert.deepEqual(openedFallback.at(-1), ["doc-browser", "README.md", null]);

    // 6b) P0-4 远程端未传 openBrowser 回调时，兜底右键菜单须省略「浏览器」项，仅保留「文件」
    const remoteDocLink = createMockLocalFileLink("README.md", { messageFile: false });
    const remotePopupRecords = [];
    bindLocalFileReferences(
      { querySelectorAll: () => [remoteDocLink] },
      {
        allowFilename: true,
        openFile: (p, l) => openedFallback.push(["remote-doc-file", p, l]),
        openPopupMenu: (_el, opts, pos) => {
          remotePopupRecords.push({ opts, pos });
          return () => {};
        },
      },
    );
    remoteDocLink.fire("contextmenu");
    assert.equal(remotePopupRecords.length, 1);
    assert.deepEqual(
      remotePopupRecords[0].opts.map(item => ({ value: item.value, label: item.label, disabled: item.disabled })),
      [{ value: "openFile", label: "文件", disabled: false }],
    );

    // 7) 异步探测展开后的菜单在左键点击（closeLocalFileMenu）时须同步关闭，且动态裁剪无悬空分隔线（旧用例 18:1794）
    const asyncLink = createMockLocalFileLink("docs/guide.html", { messageFile: true });
    let activeTrigger = null;
    let closeCalls = 0;
    let openedOpts = [];
    const host = {
      isActive: () => activeTrigger !== null,
      getActiveTrigger: () => activeTrigger,
      isSubmenuOpen: () => false,
      open: (trigger, opts) => {
        activeTrigger = trigger;
        openedOpts = opts;
        return true;
      },
      update: (_trigger, opts) => {
        openedOpts = opts;
        return true;
      },
      close: () => {
        if (activeTrigger) closeCalls += 1;
        activeTrigger = null;
      },
    };
    const controller = localMod.createDeferredFileMenuController({
      requestCapabilities: async () => ({
        ok: true,
        exists: true,
        kind: "file",
        outsideWorkspace: false,
        workspaceRelativePath: "docs/guide.html",
        canPreview: true,
        canOpenBrowserDesktop: true,
        canOpenBrowserAndroid: true,
        canReveal: false,
        canOpenIn: false,
        openInCategory: "text",
      }),
      host,
    });
    assert.equal(typeof localMod.openDeferredMenuWithClose, "function", "localFileMenuController 必须导出 openDeferredMenuWithClose 并在关闭时收起已展开弹窗");
    bindLocalFileReferences(
      { querySelectorAll: () => [asyncLink] },
      {
        openFile: () => {},
        openContextMenu: (link, p, _line, pos, onOpened) =>
          localMod.openDeferredMenuWithClose(controller, host, {
            trigger: link,
            position: pos,
            cancelOnScroll: false,
            owns: () => true,
            buildOptions: cap =>
              localMod.buildLocalFileContextMenuOptions({
                valid: true,
                path: p,
                kind: cap?.kind || "file",
                capabilities: cap,
                android: false,
                readOnly: false,
                canOpenFile: true,
                onOpenFile: () => {},
                canOpenBrowser: true,
                onOpenBrowser: () => {},
                canQuoteFile: true,
                onQuoteFile: () => {},
                fullPath: "E:\\repo\\docs\\guide.html",
                relativePath: "docs/guide.html",
                onCopyFullPath: () => {},
                onCopyRelativePath: () => {},
              }),
            probe: { cacheKey: "k1", payload: { threadId: "t1", path: p, kind: "file", pathBase: "cwd" } },
            onOpen: onOpened,
          }),
      },
    );
    asyncLink.fire("contextmenu");
    await flushTestMicrotasks();
    assert.equal(activeTrigger, asyncLink, "缓存未命中时异步探测完成后应单帧展开菜单");
    assert.deepEqual(
      openedOpts.map(item => item.value),
      ["openFile", "openBrowser", "quoteFile", "copyPath", "copyRelativePath"],
    );
    assert.equal(openedOpts.find(item => item.value === "copyPath")?.separatorBefore, true);
    asyncLink.fire("click");
    assert.equal(closeCalls, 1, "左键点击须关闭经 openContextMenu 异步展开的菜单");
    assert.equal(activeTrigger, null);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }

  // 8) FileDetailView（ReaderContentViews.tsx）向 <MarkdownView fileDocument> 传入 onOpenBrowser：
  // 越界拦截提示「该路径超出了当前项目。」，合法路径优先调用 onOpenExternalHtml，未传时派发 elves-open-local-file
  const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  const readerHelpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const stateSlots = [];
  let sIdx = 0;
  const tag = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const tagNames = [
    "Badge",
    "Button",
    "FileIcon",
    "Icon",
    "Segmented",
    "StateBlock",
    "StateStage",
    "MarkdownView",
    "FileEntryTrailingMeta",
    "ArchiveHeaderActions",
    "ArchiveHeaderMeta",
    "ArchiveTreePreviewer",
    "ImageFilePreviewer",
    "MediaFilePreviewer",
    "RichDocumentHeaderActions",
    "RichDocumentHeaderMeta",
    "RichDocumentPreviewer",
    "SharedImageLightbox",
    "SpreadsheetPreviewer",
    "UnavailableFileCard",
    "DirectoryPreviewBody",
    "TabSearchD1Layer",
    "MatchTickRail",
  ];
  const emptyTabSearchState = {
    isSearching: false,
    canSearch: false,
    entry: { open: false, query: "", revealSeq: 0 },
    total: 0,
    error: null,
    placeholder: "",
    scopeAction: null,
    ticks: [],
    clampedActiveIndex: 0,
    spreadsheetSearchResult: null,
    lineSearchResult: null,
    onClose: () => {},
  };
  const viewExports = await loadTsxModule(
    "apps/elves-workspace/src/workspace/reader/ReaderContentViews.tsx",
    {
      ...Object.fromEntries(tagNames.map(name => [name, tag(name)])),
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
      useState: init => {
        const i = sIdx++;
        if (!(i in stateSlots)) stateSlots[i] = typeof init === "function" ? init() : init;
        return [stateSlots[i], v => (stateSlots[i] = typeof v === "function" ? v(stateSlots[i]) : v)];
      },
      useRef: v => ({ current: v }),
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useEffect: () => {},
      useLayoutEffect: () => {},
      cn: (...parts) => parts.filter(Boolean).join(" "),
      copyClipboardText: () => Promise.resolve(),
      useVirtualizer: () => ({ getTotalSize: () => 0, getVirtualItems: () => [], measure: () => {}, measureElement: () => {}, scrollToIndex: () => {} }),
      buildFileCodeHighlightKey: () => "",
      createFileCodeHighlightDriver: () => ({ subscribe: () => () => {}, sync: () => {} }),
      getHighlightedLineTokens: () => null,
      useTextIndex: () => ({ length: 0, widest: 0, pending: false, get: () => "" }),
      PREVIEW_CONTROLS_SHELL_STYLE: readerCtrlMod.PREVIEW_CONTROLS_SHELL_STYLE,
      invalidateWorkspaceFilePreview: readerCtrlMod.invalidateWorkspaceFilePreview,
      parseFileWindowRequestError: readerCtrlMod.parseFileWindowRequestError,
      resolveFileWindowBannerState: readerCtrlMod.resolveFileWindowBannerState,
      extractCodeSelectionQuote: () => null,
      TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX: 240,
      applyTextWindowLayoutSync: () => {},
      executeTextWindowAutoLoad: () => false,
      maybeAutofillShortTextViewport: () => {},
      useRestoredScrollTop: () => ({ ref: { current: null }, handleScroll: () => {} }),
      computeArchiveHeaderState: () => null,
      computeRichDocumentHeaderState: () => null,
      ...readerStoreMod,
      ...readerHelpersMod,
      createPreviewControlsScrollController: () => ({ reset() {}, dispose() {} }),
      useFileLineHeight: () => 20,
      computeVirtualSourceHeightPx: h => h + 16,
      computeVirtualSourceRowTranslateY: ({ rowStart }) => rowStart,
      isVirtualSourceHeightCapped: () => false,
      mapDomScrollTopToVirtual: top => top,
      useTabSearchStore: { getState: () => ({ stepMatch: () => {} }) },
      useFileDetailTabSearch: () => emptyTabSearchState,
      renderSourceLineWithSearchHits: ({ line }) => line,
    },
    ["FileDetailView"],
  );
  const findNodes = (tree, out = []) => {
    if (!tree || typeof tree !== "object") return out;
    if (Array.isArray(tree)) {
      for (const item of tree) findNodes(item, out);
      return out;
    }
    out.push(tree);
    findNodes(tree.props?.children, out);
    return out;
  };
  const renderFileDetail = props => {
    sIdx = 0;
    const tree = viewExports.FileDetailView(props);
    return findNodes(tree);
  };
  const mdTab = {
    id: "tab-md-lp0754",
    kind: "file",
    scopeKey: "thread:thread-md-1",
    dedupeKey: "file::thread:thread-md-1::docs/index.md",
    title: "index.md",
    path: "docs/index.md",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    fileData: { path: "docs/index.md", root: "D:/repo", text: "[预览](./guide.html)", size: 24 },
    createdAt: 1,
    lastActiveAt: 1,
  };
  const externalOpened = [];
  const nodes1 = renderFileDetail({
    tab: mdTab,
    isDesktopClient: true,
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink() {},
    onOpenExternalHtml: p => externalOpened.push(p),
    onScrollTopChange() {},
  });
  const mdNode1 = nodes1.find(n => n.type?.displayName === "MarkdownView");
  assert.ok(mdNode1, "FileDetailView 须渲染 MarkdownView");
  assert.equal(typeof mdNode1.props.onOpenBrowser, "function", "文件预览 MarkdownView 必须传入 onOpenBrowser 回调");
  mdNode1.props.onOpenBrowser("../../outside.html");
  assert.equal(externalOpened.length, 0, "越界路径不得调用 onOpenExternalHtml");
  const nodesAfterErr = renderFileDetail({
    tab: mdTab,
    isDesktopClient: true,
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink() {},
    onOpenExternalHtml: p => externalOpened.push(p),
    onScrollTopChange() {},
  });
  const errBanner = nodesAfterErr.find(n => n.props?.["data-file-status-banner"] === "true");
  assert.ok(errBanner, "越界浏览器链接须提示「该路径超出了当前项目。」");
  mdNode1.props.onOpenBrowser("./guide.html");
  assert.deepEqual(externalOpened, ["D:/repo/docs/guide.html"], "合法相对路径须基于当前文档真实根目录解析后交给 onOpenExternalHtml");

  // 未传 onOpenExternalHtml 时派发 elves-open-local-file 自定义事件（对齐 6072e9be6 session-files.js:2109-2117）
  const dispatched = [];
  const prevWin2 = globalThis.window;
  globalThis.window = {
    dispatchEvent(ev) {
      dispatched.push(ev);
      return true;
    },
  };
  try {
    const nodes2 = renderFileDetail({
      tab: mdTab,
      isDesktopClient: true,
      onChangeViewMode() {},
      onToggleWrapLines() {},
      onOpenFileLink() {},
      onScrollTopChange() {},
    });
    const mdNode2 = nodes2.find(n => n.type?.displayName === "MarkdownView");
    mdNode2.props.onOpenBrowser("./guide.html");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, "elves-open-local-file");
    assert.deepEqual(dispatched[0].detail, { path: "D:/repo/docs/guide.html", threadId: "thread-md-1", projectId: null });
  } finally {
    globalThis.window = prevWin2;
  }

  // P0-4 远程网页场景（isDesktopClient: false, isAndroidContainer: false）：MarkdownView 不透传宿主机 onOpenBrowser
  const nodesRemote = renderFileDetail({
    tab: mdTab,
    isDesktopClient: false,
    isAndroidContainer: false,
    onChangeViewMode() {},
    onToggleWrapLines() {},
    onOpenFileLink() {},
    onScrollTopChange() {},
  });
  const mdNodeRemote = nodesRemote.find(n => n.type?.displayName === "MarkdownView");
  assert.ok(mdNodeRemote, "远程态 FileDetailView 仍须正常渲染 MarkdownView");
  assert.equal(mdNodeRemote.props.onOpenBrowser, undefined, "远程网页端 MarkdownView 不得透传宿主机 onOpenBrowser 回调");
});

// LP-0282（搬自 6072e9be6 scripts/workspace-tabs.test.mjs:2805-3103）：
// 后台任务详情停止状态机（requesting/requested/unknown/明确失败重试/连点去重/响应身份错配/原生 stopRequested）、
// 自然完成先于停止回执（含迟到失败不覆写）、输出轮询周期、结束未补齐保留最近输出及真实截取标记、
// 原生运行代次 token 变化清旧输出、阅读位置记忆与贴底跟随、换授权迟到回执不污染新授权。
test("LP-0282：任务详情停止状态机、自然完成先于回执、输出轮询与代次清旧输出及阅读位置保留", async () => {
  const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const projectorMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

  assert.equal(typeof readerCtrlMod.resolveTaskDetailPollDelayMs, "function", "必须导出 resolveTaskDetailPollDelayMs");
  assert.equal(typeof readerCtrlMod.createTaskDetailScrollMemory, "function", "必须导出 createTaskDetailScrollMemory");

  const makeHarness = () => {
    const store = readerStoreMod.createReaderStore();
    store.getState().setActiveSessionScope("thread:thread-a");
    let row = {
      id: "task-a",
      name: "npm run build",
      command: "npm run build --watch",
      kind: "shell",
      status: "running",
      canStop: true,
      token: "run-a",
      elapsedMs: 92_000,
      startedAtMs: 1_700_000_000_000,
      output: "line-1\nline-2\n",
      outputKind: "live",
      outputTruncated: true,
    };
    const stops = [];
    let stopper = async () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    const controller = readerCtrlMod.createReaderController({
      readerStore: store,
      transport: {
        request: async endpoint => {
          if (endpoint === "/api/read/backgroundTaskDetail") {
            return { ok: true, threadId: "thread-a", taskId: "task-a", task: { ...row } };
          }
          return { ok: true };
        },
        action: async (name, body) => {
          if (name === "stopBackgroundTask") {
            stops.push(body);
            return stopper(body);
          }
          return { ok: true };
        },
      },
    });
    const opened = store
      .getState()
      .openTab({ kind: "task", taskId: "task-a", title: "任务详情", loadState: "ready", taskDetailData: { ...row } }, "thread:thread-a");
    const getTab = () => store.getState().sessions["thread:thread-a"]?.tabs.find(t => t.id === opened.tab.id);
    const refresh = async () => {
      const next = await controller.readTaskDetail("thread-a", "task-a", new AbortController().signal);
      store.getState().updateTab(opened.tab.id, { taskDetailData: next, loadState: "ready", errorMessage: null }, "thread:thread-a");
      return next;
    };
    return {
      store,
      controller,
      stops,
      get row() {
        return row;
      },
      set row(v) {
        row = v;
      },
      set stopper(fn) {
        stopper = fn;
      },
      getTab,
      refresh,
    };
  };

  // 1) C2-1479：停止在途 requesting（锁宽 loading + disabled）、重复点击去重、已受理 requested 保持原生执行态、原生终态接替
  {
    const h = makeHarness();
    let resolveStop;
    h.stopper = () =>
      new Promise(resolve => {
        resolveStop = resolve;
      });
    const firstStopPromise = h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    const duringTask = h.getTab().taskDetailData;
    assert.equal(duringTask.stopState, "requesting", "停止在途须将 tab taskDetailData.stopState 置为 requesting");
    const duringResolved = projectorMod.resolveReaderTaskViewActions(
      duringTask,
      { connected: true, readOnly: false, supportsStop: true },
      { onStop: () => {} },
    );
    assert.equal(duringResolved.stopAction?.label, "正在请求停止", "停止在途 aria-label 须表达「正在请求停止」");
    assert.equal(duringResolved.stopAction?.loading, true, "停止在途须开启 loading");
    assert.equal(duringResolved.stopAction?.disabled, true, "停止在途按钮须禁用");
    assert.equal(duringTask.status, "running", "停止在途保持原生执行状态");
    // 重复点击不重发
    const dupRes = await h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    assert.equal(dupRes.ok, false);
    assert.equal(h.stops.length, 1, "停止在途重复点击不得重发请求");

    resolveStop({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await firstStopPromise;
    const requestedTask = h.getTab().taskDetailData;
    assert.equal(requestedTask.stopState, "requested", "停止已受理须将 stopState 切为 requested");
    const reqResolved = projectorMod.resolveReaderTaskViewActions(
      requestedTask,
      { connected: true, readOnly: false, supportsStop: true },
      { onStop: () => {} },
    );
    assert.equal(reqResolved.stopAction?.label, "已请求停止");
    assert.equal(reqResolved.stopAction?.disabled, true);
    assert.equal(requestedTask.status, "running");
    assert.equal(h.stops[0].threadId, "thread-a");
    assert.equal(h.stops[0].token, "run-a");

    // 原生终态接替右侧按钮并清除 pending
    h.row = { ...h.row, status: "stopped", exitCode: 130, outputKind: "final" };
    await h.refresh();
    const endedTask = h.getTab().taskDetailData;
    assert.equal(endedTask.status, "stopped");
    assert.equal(endedTask.exitCode, 130);
    assert.equal(endedTask.stopState, "none");
    const endedResolved = projectorMod.resolveReaderTaskViewActions(endedTask, { connected: true, readOnly: false, supportsStop: true }, { onStop: () => {} });
    assert.equal(endedResolved.stopAction, null, "原生终态须隐藏停止按钮");
    h.controller.dispose();
  }

  // 2) C2-1480：自然完成先于停止回执（成功/失败）保留完成结果，迟到失败不覆盖也不弹错
  for (const failure of [false, true]) {
    const h = makeHarness();
    let resolveStop;
    let rejectStop;
    h.stopper = () =>
      new Promise((ok, fail) => {
        resolveStop = ok;
        rejectStop = fail;
      });
    const stopPromise = h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    h.row = { ...h.row, status: "completed", exitCode: 0, outputKind: "final" };
    await h.refresh();
    if (failure) rejectStop(new Error("迟到传输失败"));
    else resolveStop({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await stopPromise;
    const task = h.getTab().taskDetailData;
    assert.equal(task.status, "completed");
    assert.equal(task.stopState, "none");
    assert.equal(task.stopError ?? "", "");
    h.controller.dispose();
  }

  // 3) C2-1481：明确停止失败保留错误并允许重试，未知回执禁用按钮（结果待确认）且不重发
  for (const outcomeUnknown of [false, true]) {
    const h = makeHarness();
    h.stopper = async () => {
      throw Object.assign(new Error("原生停止失败详情"), { code: 409, outcomeUnknown });
    };
    await h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    await h.refresh();
    const task = h.getTab().taskDetailData;
    assert.match(task.stopError || "", /原生停止失败详情/);
    assert.equal(task.status, "running");
    assert.equal(task.stopState, outcomeUnknown ? "unknown" : "none");
    const resolved = projectorMod.resolveReaderTaskViewActions(task, { connected: true, readOnly: false, supportsStop: true }, { onStop: () => {} });
    assert.equal(resolved.stopAction?.disabled, outcomeUnknown);
    assert.equal(resolved.stopAction?.label, outcomeUnknown ? "结果待确认" : "停止任务");
    h.stopper = async () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    assert.equal(h.stops.length, outcomeUnknown ? 1 : 2, outcomeUnknown ? "未知回执不得重发" : "明确失败须允许重试");
    h.controller.dispose();
  }

  // 4) C2-1482：停止响应身份不匹配转 unknown（结果待确认），原生 stopRequested 禁止再派发
  {
    const h = makeHarness();
    h.stopper = async () => ({ ok: true, threadId: "another", taskId: "task-a", status: "requested" });
    await h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    const task = h.getTab().taskDetailData;
    assert.equal(task.stopState, "unknown", "停止响应身份不匹配须转入 unknown");
    const resolved = projectorMod.resolveReaderTaskViewActions(task, { connected: true, readOnly: false, supportsStop: true }, { onStop: () => {} });
    assert.equal(resolved.stopAction?.label, "结果待确认");
    assert.equal(resolved.stopAction?.disabled, true);
    h.controller.dispose();

    const native = makeHarness();
    native.row = { ...native.row, stopRequested: true };
    await native.refresh();
    await native.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    assert.equal(native.stops.length, 0, "原生已标记 stopRequested 不得再派发停止");
    native.controller.dispose();
  }

  // 5) C2-1485 & C2-1486：结束输出未补齐保留最近输出与真实截取标记 + 1000ms 轮询，补齐后切回「输出」停轮询；运行代次变化清旧输出
  {
    const h = makeHarness();
    await h.refresh();
    const original = h.row.output;
    h.row = { ...h.row, outputError: "实时读取失败" };
    await h.refresh();
    assert.equal(readerCtrlMod.resolveTaskDetailOutputCaption(h.getTab().taskDetailData, { connected: true, ended: false }), "最近输出");

    h.row = {
      ...h.row,
      status: "completed",
      output: undefined,
      outputKind: "final",
      outputPending: true,
      outputError: "原生输出暂不可读",
      summary: "任务已完成",
    };
    await h.refresh();
    const pendingTask = h.getTab().taskDetailData;
    assert.equal(pendingTask.output, original, "结束输出未补齐时须保留最近实时输出");
    assert.equal(pendingTask.outputTruncated, true, "保留最近输出时须保持真实截取标记");
    assert.equal(readerCtrlMod.resolveTaskDetailOutputCaption(pendingTask, { connected: true, ended: true }), "最近输出");
    assert.equal(readerCtrlMod.resolveTaskDetailPollDelayMs(pendingTask, { connected: true, loadState: "ready" }), 1000, "outputPending 须按 1000ms 轮询");

    h.row = { ...h.row, output: "最终原文", outputKind: "final", outputTruncated: false, outputPending: false, outputError: "" };
    await h.refresh();
    const finalTask = h.getTab().taskDetailData;
    assert.equal(finalTask.output, "最终原文");
    assert.equal(finalTask.outputTruncated, false);
    assert.equal(readerCtrlMod.resolveTaskDetailOutputCaption(finalTask, { connected: true, ended: true }), "输出");
    assert.equal(readerCtrlMod.resolveTaskDetailPollDelayMs(finalTask, { connected: true, loadState: "ready" }), null, "终态且输出补齐须停止轮询");

    // 运行代次变化清掉旧输出
    h.row = { id: "task-a", name: "npm run build", status: "running", token: "run-b", canStop: true, output: undefined, outputKind: undefined };
    await h.refresh();
    const nextGen = h.getTab().taskDetailData;
    assert.equal(nextGen.output, undefined, "原生运行代次 token 变化须清掉旧输出");
    assert.equal(nextGen.outputTruncated, undefined);
    assert.equal(readerCtrlMod.resolveTaskDetailPollDelayMs(nextGen, { connected: true, loadState: "ready" }), 2000);
    assert.equal(readerCtrlMod.resolveTaskDetailPollDelayMs(nextGen, { connected: false, loadState: "ready" }), null);
    h.controller.dispose();
  }

  // 6) C2-1484：阅读位置记忆（按子标签独立、刷新保持非贴底 scrollTop、贴底自动跟随、代次变化重置）
  {
    const mem = readerCtrlMod.createTaskDetailScrollMemory();
    const el = { scrollTop: 137, scrollLeft: 29, scrollHeight: 800, clientHeight: 200 };
    mem.remember("output", el);
    assert.deepEqual(mem.restore("output", { ...el, scrollHeight: 920 }), { scrollTop: 137, scrollLeft: 29 }, "非贴底刷新须保留原阅读位置");
    const cmdEl = { scrollTop: 45, scrollLeft: 11, scrollHeight: 300, clientHeight: 200 };
    mem.remember("command", cmdEl);
    assert.deepEqual(mem.restore("output", { ...el, scrollHeight: 920 }), { scrollTop: 137, scrollLeft: 29 }, "切换子标签再切回须恢复各自阅读位置");
    const bottomEl = { scrollTop: 600, scrollLeft: 0, scrollHeight: 800, clientHeight: 200 };
    mem.remember("output", bottomEl);
    assert.deepEqual(
      mem.restore("output", { scrollTop: 600, scrollLeft: 0, scrollHeight: 950, clientHeight: 200 }),
      { scrollTop: 950, scrollLeft: 0 },
      "处于底部时新输出须自动跟随到底部",
    );
    mem.reset();
    assert.deepEqual(
      mem.restore("output", { scrollTop: 0, scrollLeft: 0, scrollHeight: 950, clientHeight: 200 }),
      { scrollTop: 0, scrollLeft: 0 },
      "代次变化重置后归零",
    );
  }

  // 7) C2-1487：换授权后迟到停止回执不能污染新授权
  {
    const h = makeHarness();
    let resolveStop;
    h.stopper = () =>
      new Promise(resolve => {
        resolveStop = resolve;
      });
    const stopPromise = h.controller.stopBackgroundTask("thread-a", "task-a", { token: "run-a" });
    h.controller.handleAuthChanged();
    h.store.getState().setActiveSessionScope("thread:thread-a");
    const reopened = h.store
      .getState()
      .openTab({ kind: "task", taskId: "task-a", title: "任务详情", loadState: "ready", taskDetailData: { ...h.row } }, "thread:thread-a");
    resolveStop({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await stopPromise;
    const freshTask = h.store.getState().sessions["thread:thread-a"]?.tabs.find(t => t.id === reopened.tab.id)?.taskDetailData;
    assert.equal(freshTask?.stopState ?? "none", "none", "换授权后迟到停止回执绝不能污染新授权同名任务");
    h.controller.dispose();
  }

  // 8) 源码接线校验：TaskDetailView 复制按钮不再被 outputPending 误禁用且接入轮询/滚动记忆与锁宽停止文案；WorkspaceRootApp 透传完整身份守卫
  const extSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx"), "utf8");
  assert.equal(extSrc.includes("disabled={!activeText || Boolean(task.outputPending)}"), false, "复制按钮仅在无文本时禁用，不得被 outputPending 误禁用");
  assert.match(extSrc, /stopAction\.loading\s*\?\s*"停止任务"\s*:\s*stopAction\.label/, "停止在途按钮须保持「停止任务」锁宽文案");
  assert.match(extSrc, /resolveTaskDetailPollDelayMs/, "TaskDetailView 须接入 resolveTaskDetailPollDelayMs 输出轮询");
  assert.match(extSrc, /createTaskDetailScrollMemory/, "TaskDetailView 须接入 createTaskDetailScrollMemory 阅读位置记忆");
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onStopBackgroundTask:[\s\S]{0,360}expectedAuthEpoch/, "WorkspaceRootApp onStopBackgroundTask 须透传 expectedAuthEpoch/scope 身份守卫");
});

// LP-0297（搬自 6072e9be6 scripts/file-mentions.test.mjs:630-755, 1063-1165, 1477-1565）：
// WSL UNC ↔ Linux 与 Windows 盘符 ↔ /mnt 路径展开首帧引用、workspaceFileCapabilities 开关与预热去重、
// data-file-mention-dir="true" 目录链接兜底禁开文件/独立窗口/浏览器，以及正文右键引用透传 sourceProjectId。
test("LP-0297：WSL/mnt 路径展开首帧引用、workspaceFileCapabilities 开关与预热去重、目录链接兜底禁开与 sourceProjectId 透传", async () => {
  const localMod = await loadLocalFileMenuExports();
  assert.equal(typeof localMod.expandWorkspaceBaseDirs, "function", "必须导出 expandWorkspaceBaseDirs");
  assert.equal(typeof localMod.resolveFileCopyPaths, "function", "必须导出 resolveFileCopyPaths");

  // 1) WSL UNC cwd 遇 Linux 绝对路径 & Windows 盘符 ↔ /mnt 互转
  const wslDirs = localMod.expandWorkspaceBaseDirs({ cwd: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo" });
  assert.equal(wslDirs.includes("/home/dev/repo"), true, "WSL UNC cwd 必须自动展开 Linux 根路径");
  const wslResolved = localMod.resolveFileCopyPaths("/home/dev/repo/src/main.rs", { baseDirs: wslDirs });
  assert.equal(wslResolved.relativePath, "src/main.rs", "WSL UNC cwd 下 Linux 绝对路径须算出工作区相对路径");
  const winDirs = localMod.expandWorkspaceBaseDirs({ cwd: "E:\\code\\repo" });
  assert.equal(winDirs.includes("/mnt/e/code/repo"), true, "Windows 盘符 cwd 必须展开 /mnt/<drive> 路径");
  assert.equal(localMod.resolveFileCopyPaths("/mnt/e/code/repo/docs/a.md", { baseDirs: winDirs }).relativePath, "docs/a.md");

  // 2) createLocalFileReferenceActions：WSL UNC 兜底首帧即现「引用此文件到输入框」，并透传 sourceProjectId
  const quoted = [];
  const actions = localMod.createLocalFileReferenceActions({
    getScope: () => "dev-1",
    getMainState: () => ({
      creating: false,
      selectedId: "t-quote-fast",
      thread: { id: "t-quote-fast", cwd: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo", projectId: "proj-wsl" },
    }),
    openFile: () => {},
    isIndependentWindowAvailable: () => true,
    onQuoteFile: (relPath, info, sourceProjectId) => {
      quoted.push({ relPath, isDir: info.isDirectory, sourceProjectId });
    },
  });
  const fallbackOpts = actions.getMenuOptions("/home/dev/repo/src/main.rs", null, null);
  const quoteOpt = fallbackOpts.find(opt => opt.value === "quoteFile");
  assert.ok(quoteOpt, "WSL UNC cwd 下 Linux 绝对路径在兜底首帧就应包含引用项");
  assert.equal(quoteOpt.label, "引用此文件到输入框");
  quoteOpt.action();
  assert.deepEqual(quoted, [{ relPath: "src/main.rs", isDir: false, sourceProjectId: "proj-wsl" }], "右键引用须透传所属会话 sourceProjectId");

  // 3) 目录链接 data-file-mention-dir="true"（兜底阶段 cap=null）与服务端 kind="directory" 均禁开文件/独立窗口/浏览器
  const dirTrigger = { dataset: { fileMentionDir: "true" }, getAttribute: name => (name === "data-file-mention-dir" ? "true" : null) };
  const dirFallbackOpts = actions.getMenuOptions("src/components", null, null, dirTrigger);
  assert.equal(
    dirFallbackOpts.some(item => item.label === "打开文件"),
    false,
    "目录链接兜底阶段严禁误放行「打开文件」",
  );
  assert.equal(
    dirFallbackOpts.some(item => item.label === "独立窗口打开"),
    false,
    "目录链接兜底阶段严禁误放行「独立窗口打开」",
  );
  assert.equal(
    dirFallbackOpts.some(item => item.label === "浏览器打开"),
    false,
    "目录链接兜底阶段严禁误放行「浏览器打开」",
  );
  assert.equal(
    dirFallbackOpts.some(item => item.label === "引用此目录到输入框"),
    true,
    "目录链接须保留「引用此目录到输入框」",
  );

  const fileTrigger = { dataset: { fileMentionDir: "false" }, getAttribute: name => (name === "data-file-mention-dir" ? "false" : null) };
  const fileFallbackOpts = actions.getMenuOptions("src/app.js", null, null, fileTrigger);
  assert.equal(
    fileFallbackOpts.some(item => item.label === "打开文件"),
    true,
    "普通文件正常放行「打开文件」",
  );
  assert.equal(
    fileFallbackOpts.some(item => item.label === "独立窗口打开"),
    true,
    "桌面普通文件正常放行「独立窗口打开」",
  );

  // 4) capabilities.workspaceFileCapabilities=false 时绝不发 /api/workspace/file-capabilities；开启时预热与右键去重且缓存 0ms 同步命中
  const apiCalls = [];
  let openedMenus = [];
  let canProbe = false;
  const ctrl = localMod.createDeferredFileMenuController({
    canProbe: () => canProbe,
    requestCapabilities: payload => {
      let resolveReq;
      const promise = new Promise(resolve => {
        resolveReq = resolve;
      });
      apiCalls.push({ payload, resolve: resolveReq });
      return promise;
    },
    host: {
      isActive: () => false,
      getActiveTrigger: () => null,
      isSubmenuOpen: () => false,
      open: (_trigger, options) => {
        openedMenus.push(options);
        return true;
      },
      update: () => true,
      close: () => {},
    },
  });
  const trigger = { isConnected: true };
  ctrl.prefetch({ cacheKey: "k1", payload: { threadId: "t1", path: "src/main.rs" } });
  ctrl.openWithCapabilities({
    trigger,
    probe: { cacheKey: "k1", payload: { threadId: "t1", path: "src/main.rs" } },
    buildOptions: cap => [{ value: cap ? "server" : "fallback" }],
  });
  assert.equal(apiCalls.length, 0, "workspaceFileCapabilities=false 时不得请求 file-capabilities");
  assert.equal(openedMenus.length, 1);

  canProbe = true;
  openedMenus = [];
  ctrl.prefetch({ cacheKey: "k1", payload: { threadId: "t1", path: "src/main.rs" } });
  assert.equal(apiCalls.length, 1, "开启能力后预热发起一次 file-capabilities 请求");
  ctrl.openWithCapabilities({
    trigger,
    probe: { cacheKey: "k1", payload: { threadId: "t1", path: "src/main.rs" } },
    buildOptions: cap => [{ value: cap?.workspaceRelativePath || "fallback" }],
  });
  assert.equal(apiCalls.length, 1, "紧随预热的右键必须复用同一在途请求");
  apiCalls[0].resolve({ ok: true, exists: true, kind: "file", outsideWorkspace: false, workspaceRelativePath: "src/main.rs", canPreview: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(openedMenus.length, 1);
  assert.equal(openedMenus[0][0].value, "src/main.rs");
  ctrl.openWithCapabilities({
    trigger,
    probe: { cacheKey: "k1", payload: { threadId: "t1", path: "src/main.rs" } },
    buildOptions: cap => [{ value: cap?.workspaceRelativePath || "fallback" }],
  });
  assert.equal(apiCalls.length, 1, "缓存命中后 0ms 同步弹出不再发包");
  assert.equal(openedMenus.length, 2);

  // 5) AST 接线校验：localFileMenuController / markdown.ts / WorkspaceRootApp.tsx / MarkdownView.tsx（防注释误匹配与排版脆弱性）
  const ctrlAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/localFileMenuController.tsx"));
  assert.equal(
    hasAstNode(ctrlAst.program, node => node.type === "Identifier" && node.name === "workspaceFileCapabilities"),
    true,
    "useLocalFileContextMenu 须接入 workspaceFileCapabilities 开关",
  );
  assert.equal(
    hasAstNode(
      ctrlAst.program,
      node => (node.type === "Identifier" && node.name === "fileMentionDir") || (node.type === "Literal" && node.value === "data-file-mention-dir"),
    ),
    true,
    "buildMenuOptionsForCapabilities 须识别触发器 data-file-mention-dir 标记",
  );

  const mdAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/engines/markdown/markdown.ts"));
  const menuOptionCalls = findCalls(mdAst.program, callee => Boolean(callee && callee.endsWith("getMenuOptions")));
  assert.equal(
    menuOptionCalls.some(call => call.arguments?.length >= 3 && call.arguments[2]?.type === "Identifier" && call.arguments[2].name === "link"),
    true,
    "markdown.ts 须向 getMenuOptions 透传 link 触发节点",
  );

  const rootAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  assert.equal(
    hasAstNode(rootAst.program, node => {
      if (node.type !== "Property" || getPropertyKeyName(node.key, node.computed, true) !== "workspaceFileCapabilities") return false;
      const val = unwrapTsExpr(node.value);
      return (
        val?.type === "BinaryExpression" &&
        val.operator === "===" &&
        unwrapTsExpr(val.right)?.type === "Literal" &&
        unwrapTsExpr(val.right)?.value === true &&
        (getMemberPath(val.left) || "").endsWith(".capabilities.workspaceFileCapabilities")
      );
    }),
    true,
    "WorkspaceRootApp 须严格按 === true 透传 workspaceFileCapabilities",
  );
  assert.equal(
    hasAstNode(rootAst.program, node => {
      if (node.type !== "Property" || getPropertyKeyName(node.key, node.computed, true) !== "onQuoteFileMention") return false;
      const fn = unwrapTsExpr(node.value);
      const isFn = fn && (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression");
      return Boolean(isFn && fn.params?.length >= 3 && fn.params[2]?.type === "Identifier" && fn.params[2].name === "sourceProjectId");
    }),
    true,
    "WorkspaceRootApp onQuoteFileMention 须接收并透传 sourceProjectId",
  );

  // 第二轮回归（LP-0297）：MarkdownView createInlineChipSvgIcon 不得对 SVGElement 写入只读 className（真实浏览器抛 TypeError 导致渲染目录芯片整页白屏）
  const mdViewAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"));
  let svgIconFn = null;
  hasAstNode(mdViewAst.program, node => {
    if (node.type === "FunctionDeclaration" && node.id?.name === "createInlineChipSvgIcon") {
      svgIconFn = node;
      return true;
    }
    return false;
  });
  assert.ok(svgIconFn, "MarkdownView.tsx 须包含 createInlineChipSvgIcon");
  const assignsSvgClassName = hasAstNode(
    svgIconFn.body,
    node =>
      node.type === "AssignmentExpression" &&
      node.left?.type === "MemberExpression" &&
      getPropertyKeyName(node.left.property, node.left.computed, true) === "className",
  );
  assert.equal(assignsSvgClassName, false, "LP-0297：SVGElement.className 为只读 getter，须仅使用 setAttribute('class', className)");
});

// LP-0608（搬自 6072e9be6 assets/harness/features/local-files.js:24-62, 170-180, 906-930）：
// independentWindowAvailable 宽屏/桥接双保护（覆盖正文与文件树/变更菜单）、
// localFileBrowserUrl / openLocalFileInBrowser 跨端校验、Android 携带 threadId 与空消息错误回落。
test("LP-0608：independentWindowAvailable 宽屏桥接保护、ReaderFileContextMenu 窄屏隐藏独立窗口与 openLocalFileInBrowser 错误回落", async () => {
  const prevWin = globalThis.window;
  const androidCalls = [];
  const notices = [];
  try {
    const localMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async (url, opts) => {
        androidCalls.push({ url, opts });
        if (url.includes("reject-empty")) throw new Error("");
      },
    });
    assert.equal(typeof localMod.independentWindowAvailable, "function", "必须导出 independentWindowAvailable");

    // 1) independentWindowAvailable：仅桌面客户端 + Tauri invoke + __ELVES_CLIENT__.openPreview + 宽屏（>760px）返回 true
    globalThis.window = {
      __TAURI__: { core: { invoke: () => {} } },
      __ELVES_CLIENT__: { openPreview: () => {} },
      matchMedia: () => ({ matches: true }),
    };
    assert.equal(localMod.independentWindowAvailable({ isDesktopClient: true }), true, "桌面宽屏具备完整桥接时允许独立窗口");
    assert.equal(localMod.independentWindowAvailable({ isDesktopClient: false }), false, "远程 PC / 手机 / Android 隐藏独立窗口");
    globalThis.window.matchMedia = () => ({ matches: false });
    assert.equal(localMod.independentWindowAvailable({ isDesktopClient: true }), false, "桌面窄屏（<=760px）必须隐藏独立窗口入口");
    globalThis.window.matchMedia = () => ({ matches: true });
    globalThis.window.__ELVES_CLIENT__ = {};
    assert.equal(localMod.independentWindowAvailable({ isDesktopClient: true }), false, "缺 openPreview 桥接时必须隐藏独立窗口");

    // 2) ReaderFileContextMenu：窄屏（<=760px）自动隐藏「独立窗口打开」，宽屏正常展示
    const readerMenuMod = await loadReaderContextMenuExports();
    const buildHtmlFileMenuItems = wide => {
      globalThis.window = { matchMedia: () => ({ matches: wide }) };
      const noop = () => {};
      return readerMenuMod.buildReaderFileContextMenuItems({
        target: { kind: "file", path: "docs/index.html", absolutePath: "E:\\repo\\docs\\index.html" },
        isDesktopClient: true,
        isAndroidContainer: false,
        allowHtmlPreview: false,
        readOnly: false,
        onOpenInRightTab: noop,
        onOpenIndependentWindow: noop,
        onOpenBrowser: noop,
        onRevealInFolder: noop,
        onOpenInApp: noop,
        onQuoteTarget: noop,
        copyText: noop,
      });
    };
    const narrowItems = buildHtmlFileMenuItems(false);
    assert.equal(
      narrowItems.some(i => i.id === "open-independent-window"),
      false,
      "文件树/变更菜单在窄屏下不得展示「独立窗口打开」",
    );
    const wideItems = buildHtmlFileMenuItems(true);
    assert.equal(
      wideItems.some(i => i.id === "open-independent-window"),
      true,
      "文件树/变更菜单在桌面宽屏下正常展示「独立窗口打开」",
    );

    // 3) openLocalFileInBrowser：前置校验提示、Android 透传 threadId 与空 message 错误回落
    await localMod.openLocalFileInBrowser({
      path: "",
      isAndroidContainer: true,
      threadId: "t-1",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(notices.at(-1), ["当前会话没有可用的工作区文件", true]);

    await localMod.openLocalFileInBrowser({
      path: "../secret.html",
      isAndroidContainer: true,
      threadId: "t-1",
      baseHref: "http://127.0.0.1:45222/",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(notices.at(-1), ["文件路径无效", true]);

    await localMod.openLocalFileInBrowser({
      path: "docs/page.html",
      isAndroidContainer: true,
      threadId: "t-1",
      baseHref: "http://127.0.0.1:45222/",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(androidCalls.at(-1), {
      url: "http://127.0.0.1:45222/api/workspace/view/t-1/docs/page.html",
      opts: { threadId: "t-1" },
    });

    await localMod.openLocalFileInBrowser({
      path: "docs/reject-empty.html",
      isAndroidContainer: true,
      threadId: "t-1",
      baseHref: "http://127.0.0.1:45222/",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(notices.at(-1), ["无法打开浏览器", true], "Android 浏览器抛空消息错误须回落「无法打开浏览器」");

    await localMod.openLocalFileInBrowser({
      path: "docs/page.html",
      isAndroidContainer: false,
      threadId: "t-1",
      request: async () => {
        throw new Error("");
      },
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(notices.at(-1), ["无法打开本地文件", true], "系统浏览器抛空消息错误须回落「无法打开本地文件」");
  } finally {
    globalThis.window = prevWin;
  }
});

async function importAppHostModuleForTest() {
  const prev = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  const noop = () => {};
  const stubEl = () => ({ rel: "", href: "", setAttribute: noop });
  const stubWin = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  };
  const stubDoc = {
    documentElement: { dataset: {}, style: { setProperty: noop } },
    head: { appendChild: noop },
    querySelector: () => null,
    getElementById: () => null,
    createElement: stubEl,
    addEventListener: noop,
    removeEventListener: noop,
  };
  if (globalThis.window === undefined) globalThis.window = stubWin;
  if (globalThis.document === undefined) globalThis.document = stubDoc;
  if (globalThis.location === undefined) globalThis.location = new URL("http://127.0.0.1:45222/");
  try {
    return await import(`../assets/harness/app.js?t=${Date.now()}-${Math.random()}`);
  } finally {
    Object.assign(globalThis, prev);
  }
}

// LP-0250（搬自 6072e9be6 scripts/harness-ui-state/01-navigation-settings.case.mjs:3043,3054）：
// Android 浏览器打开始终使用内置浏览器不受窗口宽度影响；非 Android 窄屏网页仍请求系统默认浏览器。
test("LP-0250：Android 浏览器打开始终使用内置浏览器不受宽度影响、非 Android 窄屏仍走系统浏览器且 app.js 注入 openAndroidBrowser", async () => {
  const appHostMod = await importAppHostModuleForTest();
  assert.equal(typeof appHostMod.createHostPlatformDeps, "function", "app.js 必须导出 createHostPlatformDeps");
  const platformDeps = appHostMod.createHostPlatformDeps();
  assert.equal(typeof platformDeps.openAndroidBrowser, "function", "app.js hostDeps.platform 必须注入 openAndroidBrowser");

  const prevMatchMedia = globalThis.matchMedia;
  try {
    // 1) 搬自 01-navigation-settings.case.mjs:3043（原 4 条断言 × 宽/窄屏）
    for (const desktop of [true, false]) {
      globalThis.matchMedia = () => ({ matches: desktop });
      const requests = [];
      const opened = [];
      const notices = [];
      const localMod = await loadLocalFileMenuExports({
        openAndroidBrowser: async url => {
          opened.push(["android", url]);
        },
      });
      await localMod.openLocalFileInBrowser({
        path: "docs/index.html",
        isAndroidContainer: true,
        selectedThreadId: "thread-1",
        baseHref: "http://127.0.0.1:45222/",
        request: async (endpoint, init) => {
          requests.push([endpoint, init.body]);
          return { ok: true };
        },
        onNotice: (msg, isErr) => notices.push([msg, isErr]),
      });
      assert.deepEqual(requests, []);
      assert.equal(opened[0]?.[0], "android");
      assert.equal(new URL(opened[0][1]).pathname, "/api/workspace/view/thread-1/docs/index.html");
      assert.deepEqual(notices, []);
    }

    // 2) 搬自 01-navigation-settings.case.mjs:3054（原 2 条断言）
    globalThis.matchMedia = () => ({ matches: false });
    const requests = [];
    const opened = [];
    const localMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async url => {
        opened.push(["android", url]);
      },
    });
    await localMod.openLocalFileInBrowser({
      path: "docs/index.html",
      isAndroidContainer: false,
      selectedThreadId: "thread-1",
      request: async (endpoint, init) => {
        requests.push([endpoint, init.body]);
        return { ok: true };
      },
    });
    assert.deepEqual(requests, [["/api/workspace/open-browser", { threadId: "thread-1", path: "docs/index.html" }]]);
    assert.deepEqual(opened, []);
  } finally {
    globalThis.matchMedia = prevMatchMedia;
  }
});

// LP-0251（搬自 6072e9be6 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:381,398,1425,3827,4205）：
// Android 路径编码与拒绝父级越界、PC 失败仅提示错误、单会话重同步与无 watchId 门控、Fast 失败核对及额度失败静默退避。
test("LP-0251：浏览器路径编码与错误边界、无 watchId workspace/changed 门控、Fast 失败核对与额度退避轮询", async () => {
  // 1) C2-0179（搬自 02-attachments-fast-usage.case.mjs:381，原 6 条断言）
  {
    const requests = [];
    const opened = [];
    const notices = [];
    let androidOpenImpl = async url => {
      opened.push(["android", url]);
    };
    const localMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async (url, opts) => androidOpenImpl(url, opts),
    });
    await localMod.openLocalFileInBrowser({
      path: "/home/junes/文档/文件 #1.html",
      isAndroidContainer: true,
      selectedThreadId: "thread-1",
      baseHref: "http://127.0.0.1:45222/#hash-old",
      request: async (endpoint, init) => {
        requests.push([endpoint, init.body]);
        return { ok: true };
      },
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    const url = new URL(opened[0][1]);
    assert.equal(url.pathname, "/api/workspace/view/thread-1/%2Fhome/junes/%E6%96%87%E6%A1%A3/%E6%96%87%E4%BB%B6%20%231.html");
    assert.equal(url.hash, "");
    await localMod.openLocalFileInBrowser({
      path: "../private.html",
      isAndroidContainer: true,
      selectedThreadId: "thread-1",
      baseHref: "http://127.0.0.1:45222/",
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.equal(opened.length, 1);
    assert.equal(notices.at(-1)[0], "文件路径无效");
    androidOpenImpl = async () => {
      throw new Error("当前 App 不支持浏览器");
    };
    await localMod.openLocalFileInBrowser({
      path: "./README.md",
      isAndroidContainer: true,
      selectedThreadId: "thread-1",
      baseHref: "http://127.0.0.1:45222/",
      request: async (endpoint, init) => {
        requests.push([endpoint, init.body]);
        return { ok: true };
      },
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(requests, []);
    assert.deepEqual(notices.at(-1), ["当前 App 不支持浏览器", true]);
  }

  // 2) C2-0180（搬自 02-attachments-fast-usage.case.mjs:398，原 3 条断言）
  {
    const opened = [];
    const notices = [];
    const localMod = await loadLocalFileMenuExports({
      openAndroidBrowser: async url => {
        opened.push(["android", url]);
      },
    });
    await localMod.openLocalFileInBrowser({
      path: "removed.md",
      isAndroidContainer: false,
      selectedThreadId: "thread-1",
      request: async () => {
        throw new Error("文件不存在或已被删除");
      },
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.deepEqual(opened, []);
    assert.deepEqual(notices, [["文件不存在或已被删除", true]]);
    await localMod.openLocalFileInBrowser({
      path: "AGENTS.md",
      isAndroidContainer: false,
      selectedThreadId: null,
      request: async () => ({ ok: true }),
      onNotice: (msg, isErr) => notices.push([msg, isErr]),
    });
    assert.equal(notices.at(-1)[0], "当前会话没有可用的工作区文件");
  }

  // 3) C2-0197（搬自 02-attachments-fast-usage.case.mjs:1425，原 11 条断言）
  {
    const eventsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
    const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
    const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
    const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
    const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
    const pacerMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");

    const sessionStore = sessionStoreMod.useSessionStore;
    const threadLiveStore = threadLiveMod.createThreadLiveStore();
    const receiptStore = receiptMod.createReceiptStore();
    const sidebarStore = sidebarMod.createSidebarStore();
    const streamPacerStore = pacerMod.createStreamPacerExternalStore();

    let reloads = 0;
    let sidebars = 0;
    let connections = 0;
    const workspaceUpdates = [];
    const bridge = eventsMod.createWorkspaceEventsBridge({
      sessionStore,
      threadLiveStore,
      receiptStore,
      sidebarStore,
      streamPacerStore,
      getSelectedThreadId: () => "selected",
      onResyncThread: tid => {
        if (tid === "selected") reloads += 1;
      },
      onScheduleSidebarRefresh: () => {
        sidebars += 1;
      },
      onResyncAll: () => {
        connections += 1;
        workspaceUpdates.push(undefined);
      },
      onWorkspaceChanged: watchId => {
        workspaceUpdates.push(watchId);
      },
    });
    bridge.receive({ method: "remote/resync", params: { threadId: "background" } });
    assert.equal(reloads, 0);
    assert.equal(sidebars, 1);
    assert.equal(connections, 0);
    bridge.receive({ method: "remote/resync", params: { threadId: "selected" } });
    assert.equal(reloads, 1);
    assert.equal(sidebars, 2);
    assert.equal(connections, 0);
    bridge.receive({ method: "remote/resync", params: {} });
    assert.equal(connections, 1);
    assert.deepEqual(workspaceUpdates, [undefined]);
    bridge.receive({ method: "workspace/changed", params: { watchId: "workspace-a" } });
    assert.deepEqual(workspaceUpdates, [undefined, "workspace-a"]);
    assert.equal(connections, 1, "工作区变化不刷新会话连接");
    bridge.receive({ method: "workspace/changed", params: {} });
    assert.equal(workspaceUpdates.length, 2, "无监听身份的通知不能触发全部页面读取");
  }

  // 4) C2-0235（搬自 02-attachments-fast-usage.case.mjs:3827，原 4 条断言）
  {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    let confirmedFast = false;
    let draftFast = null;
    let currentCtx = {
      authScope: "scope-fast",
      backend: "claude",
      instanceId: "claude:local",
      creating: false,
      threadId: "t-fast",
      modelId: "claude-opus-4-6",
      nativeConnectionVersion: 1,
    };
    const refreshes = [];
    const notices = [];
    const reads = [];
    let pendingWrite;
    const ctrl = auxMod.createFastModeController({
      getContext: () => ({ ...currentCtx }),
      setFastMode: () =>
        new Promise((resolve, reject) => {
          pendingWrite = { resolve, reject };
        }),
      onPersistDraftFast: enabled => {
        draftFast = enabled;
      },
      onApplyThreadFast: (_tid, enabled) => {
        confirmedFast = enabled;
      },
      onReloadModels: async forceReload => {
        refreshes.push("models");
        reads.push({ kind: "models", forceReload });
      },
      onReloadThread: async tid => {
        refreshes.push("thread");
        reads.push({ kind: "thread", threadId: tid });
      },
      showNotice: msg => {
        notices.push(msg);
      },
    });
    // 1) 同 owner 原会话写入失败：保留未确认开关，真实经 onReloadModels(true) 与 onReloadThread 读回调核对
    const op = ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
    pendingWrite.reject(new Error("管理员已关闭 Fast"));
    await op;
    await flushTestMicrotasks();
    assert.equal(confirmedFast, false);
    assert.deepEqual(refreshes, ["models", "thread"]);
    assert.deepEqual(reads, [
      { kind: "models", forceReload: true },
      { kind: "thread", threadId: "t-fast" },
    ]);
    assert.deepEqual(notices, ["管理员已关闭 Fast"]);

    // 2) 对照组：保存确认成功、在途重连失主及新建草稿场景下读回调均不触发，reads 严格保持为 0
    reads.length = 0;
    refreshes.length = 0;
    notices.length = 0;
    const okOp = ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
    pendingWrite.resolve({ threadId: "t-fast", model: "claude-opus-4-6", supported: true, enabled: true });
    await okOp;
    await flushTestMicrotasks();
    assert.equal(confirmedFast, true);
    assert.equal(reads.length, 0, "Fast 保存确认成功后不应触发多余的核对读回调");

    const staleOp = ctrl.toggle({ nextEnabled: false, supported: true, canDisable: true });
    currentCtx = { ...currentCtx, nativeConnectionVersion: 2 };
    pendingWrite.reject(new Error("旧连接失败"));
    await staleOp;
    await flushTestMicrotasks();
    assert.equal(reads.length, 0, "在途发生重连切换 owner 后失败不得触发核对读回调");
    assert.equal(notices.length, 0, "失主后失败不得弹出旧连接错误通知");

    currentCtx = { ...currentCtx, creating: true, threadId: null };
    await ctrl.toggle({ nextEnabled: true, supported: true, canDisable: false });
    assert.equal(draftFast, true);
    assert.equal(reads.length, 0, "新建会话草稿切换不得触发模型或会话重读");
  }

  // 5) C2-0237（搬自 02-attachments-fast-usage.case.mjs:4205，原 9 条断言 + ComposerCatalogController retryAfterMs 规整）
  {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
    const hostHooksMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/ui/host-hooks.ts");
    let nowMs = 1_700_000_000_000;
    const timers = [];
    const notices = [];
    const requests = [];
    let latestSummary = null;
    const makeUsage = () => ({
      source: "claude-native-usage",
      observedAtMs: nowMs,
      fiveHour: { usedPercentage: 24, resetsAt: new Date(nowMs + 7_200_000).toISOString() },
      sevenDay: { usedPercentage: 40, resetsAt: new Date(nowMs + 86_400_000).toISOString() },
    });
    const syncInput = {
      authScope: "scope-quota",
      authenticated: true,
      connected: true,
      instanceEnabled: true,
      activeBackend: "claude",
      activeInstanceId: "claude:local",
      selectedThreadId: "t-quota",
      creating: false,
      capabilities: { claudeSubscriptionUsage: true },
      threadMeta: { id: "t-quota", backend: "claude", instanceId: "claude:local" },
    };
    const onElvesNotice = ev => {
      notices.push({ message: ev?.detail?.message, isError: Boolean(ev?.detail?.error) });
    };
    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("elves-notice", onElvesNotice);
    }
    hostHooksMod.registerProtocolUiHooks({
      notice: (message, isError) => {
        notices.push({ message, isError: Boolean(isError) });
      },
    });
    const ctrl = auxMod.createInstanceQuotaController({
      now: () => nowMs,
      isDocumentHidden: () => false,
      setTimer: (cb, delay) => {
        const entry = { cb, delay, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimer: entry => {
        if (entry) entry.cleared = true;
      },
      requestQuota: () =>
        new Promise((resolve, reject) => {
          requests.push({ resolve, reject });
        }),
      onChange: summary => {
        latestSummary = summary;
      },
    });
    try {
      // 探针对照：确认全局协议 notice 钩子确已接入，任何弹窗报错必被 notices 捕获
      hostHooksMod.notice("探针通知", true);
      assert.equal(notices.length, 1, "registerProtocolUiHooks({ notice }) 必须真实捕获全局弹窗报错");
      notices.length = 0;

      ctrl.sync(syncInput);
      const initial = makeUsage();
      requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:local", usage: initial });
      await flushTestMicrotasks();
      ctrl.refresh({ tipOpen: true });

      nowMs += 60_005;
      ctrl.sync(syncInput);
      requests.at(-1).resolve({
        ok: true,
        backend: "claude",
        instanceId: "claude:local",
        usage: initial,
        cacheStatus: { error: { kind: "query_failed", message: "目标 CLI 查询超时" }, retryAfterMs: 15000 },
      });
      await flushTestMicrotasks();
      assert.equal(notices.length, 0, "额度异常不得弹出全局错误通知");
      const fiveHourWin = latestSummary?.windows?.find(w => w.short === "5h");
      assert.equal(fiveHourWin?.remainingPercent, 76, "应保留原 5h 额度记录（usedPercentage=24 => remainingPercent=76）");
      assert.equal(latestSummary?.observedAtMs, initial.observedAtMs);
      assert.equal(ctrl.getDebugState()?.retryAfterMs, 15000, "应解析服务端回传的剩余退避时长");
      assert.equal(timers.at(-1).delay, 15005);
      assert.doesNotMatch(JSON.stringify(latestSummary ?? {}), /额度信息异常/, "额度弹窗内不得渲染异常提示文案");

      nowMs += 15_005;
      ctrl.sync(syncInput);
      requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: "claude:local", usage: makeUsage(), cacheStatus: { error: null } });
      await flushTestMicrotasks();
      assert.equal(ctrl.getDebugState()?.failure, null);
      assert.equal(ctrl.getDebugState()?.retryAfterMs, null);
      assert.equal(timers.at(-1).delay, 60005);

      // 网络请求直接 reject 同样静默记录 failure 而不弹出全局错误通知
      nowMs += 60_005;
      ctrl.sync(syncInput);
      requests.at(-1).reject(new Error("网络断开"));
      await flushTestMicrotasks();
      assert.equal(notices.length, 0, "额度请求网络失败同样不得弹出全局错误通知");
      assert.ok(ctrl.getDebugState()?.failure, "请求 reject 后应在内部记录 failure 状态");
    } finally {
      ctrl.dispose();
      hostHooksMod.registerProtocolUiHooks({ notice: undefined });
      if (typeof globalThis.removeEventListener === "function") {
        globalThis.removeEventListener("elves-notice", onElvesNotice);
      }
    }

    // 同步核对 ComposerCatalogController.loadQuotaUsage 的 retryAfterMs 规整边界 [1000, 60000]
    const catalogCtrl = catalogMod.createComposerCatalogController({
      transport: {
        requestJson: async () => ({
          ok: true,
          backend: "claude",
          instanceId: "claude:clamp",
          usage: makeUsage(),
          cacheStatus: { error: { kind: "query_failed", message: "超时" }, retryAfterMs: 250.4 },
        }),
      },
      now: () => nowMs,
    });
    const clampedLow = await catalogCtrl.loadQuotaUsage({ backend: "claude", instanceId: "claude:clamp" });
    assert.equal(clampedLow?.retryAfterMs, 1000, "retryAfterMs 低于 1000ms 时应向上规整为 1000ms");
  }
});

// LP-0610（搬自 6072e9be6 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4030-4200 & features/local-files.js:250-586）：
// workspacePathsExist 能力门控与双隔离缓存批探活（64条/192KiB/16KiB/400降级/失效保护/多面板不连坐），
// 以及 probeFileMenuCapabilities 能力门控、LRU 与 rememberOwnerWorkspaceRoot 推导工作区根。
test("LP-0610：workspacePathsExist 批探活双隔离缓存与 400 降级、probeFileMenuCapabilities 能力门控与工作区根推导", async () => {
  const localMod = await loadLocalFileMenuExports();
  assert.equal(typeof localMod.createWorkspacePathsExistController, "function", "必须导出 createWorkspacePathsExistController");
  assert.equal(typeof localMod.deriveWorkspaceRootFromCapabilities, "function", "必须导出 deriveWorkspaceRootFromCapabilities");

  const apiCalls = [];
  let pathsExistSupported = false;
  let ownerActive = true;
  let apiMode = "ok";
  let pendingResolve = null;

  const prober = localMod.createWorkspacePathsExistController({
    isSupported: () => pathsExistSupported,
    request: async (endpoint, init) => {
      const payload = init.body;
      apiCalls.push({ path: endpoint, payload });
      if (apiMode === "fail") throw new Error("network");
      if (apiMode === "http400-withDirs" && payload.includeDirectories === true) {
        const err = new Error("bad request");
        err.status = 400;
        throw err;
      }
      if (apiMode === "defer") {
        return new Promise(resolve => {
          pendingResolve = resolve;
        });
      }
      const results = {};
      const kinds = {};
      for (const item of payload.paths) {
        if (item === "docs") {
          results[item] = payload.includeDirectories === true;
          if (payload.includeDirectories === true) kinds[item] = "directory";
        } else if (item === "/outside/host.txt") {
          results[item] = payload.includeDirectories !== true;
          if (results[item]) kinds[item] = "file";
        } else {
          results[item] = item.startsWith("src/ok");
          if (results[item]) kinds[item] = "file";
        }
      }
      return { ok: true, results, kinds };
    },
  });

  // 1) workspacePathsExist 能力门控：未开启时零请求
  assert.equal(prober.supportsWorkspacePathsExist(), false);
  const disabledRes = await prober.probeWorkspacePathsExist({
    ownerKey: "owner-1",
    threadId: "t-1",
    paths: ["src/ok-1.ts"],
    owns: () => true,
  });
  assert.equal(disabledRes.size, 0);
  assert.equal(apiCalls.length, 0, "workspacePathsExist 未开启时不得请求 /api/workspace/paths-exist");

  pathsExistSupported = true;
  assert.equal(prober.supportsWorkspacePathsExist(), true);

  // 2) 同微任务合并成单次 POST /api/workspace/paths-exist（fileOnly 不携带 includeDirectories）
  const [r1, r2] = await Promise.all([
    prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-1.ts", "fake/nope.md"], owns: () => ownerActive }),
    prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-1.ts", "src/ok-2.ts"], owns: () => ownerActive }),
  ]);
  assert.equal(apiCalls.length, 1, "同帧多条消息的候选路径应合并为一次批量请求");
  assert.equal(apiCalls[0].path, "/api/workspace/paths-exist");
  assert.equal(apiCalls[0].payload.pathBase, "cwd");
  assert.equal("includeDirectories" in apiCalls[0].payload, false, "fileOnly 探测不得携带 includeDirectories");
  assert.deepEqual([...apiCalls[0].payload.paths].sort(), ["fake/nope.md", "src/ok-1.ts", "src/ok-2.ts"]);
  assert.equal(r1.get("src/ok-1.ts"), true);
  assert.equal(r1.get("fake/nope.md"), false);
  assert.equal(r2.get("src/ok-2.ts"), true);

  // 3) 命中缓存不再发请求
  const rCached = await prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-1.ts"], owns: () => ownerActive });
  assert.equal(apiCalls.length, 1);
  assert.equal(rCached.get("src/ok-1.ts"), true);

  // 4) 超过 64 项自动拆批（64 + 6）
  const bulk = Array.from({ length: 70 }, (_, idx) => `src/ok-${idx + 10}.ts`);
  const rBulk = await prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: bulk, owns: () => ownerActive });
  assert.equal(apiCalls.length, 3, "70 条路径应拆分为 64 + 6 两次批量请求");
  assert.equal(apiCalls[1].payload.paths.length, 64);
  assert.equal(apiCalls[2].payload.paths.length, 6);
  assert.equal(rBulk.size, 70);

  // 5) 网络失败不写负缓存
  apiMode = "fail";
  const rFail = await prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-retry.ts"], owns: () => ownerActive });
  assert.equal(rFail.size, 0);
  assert.equal(prober.peekVerifiedFilePath("owner-1", "src/ok-retry.ts"), null, "请求失败不得写入负缓存");

  // 6) invalidate 递增 epoch：旧微任务不枪毙同轮新批次，旧在途晚返回不覆盖新批次
  apiMode = "defer";
  const inFlight = prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-late.ts"], owns: () => ownerActive });
  await Promise.resolve();
  prober.invalidate();
  const deferredOldResolve = pendingResolve;
  apiMode = "ok";
  const oldSameTick = prober.probeWorkspacePathsExist({ ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-oldtick.ts"], owns: () => ownerActive });
  prober.invalidate();
  const newSameTick = prober.probeWorkspacePathsExist({
    ownerKey: "owner-1",
    threadId: "t-1",
    paths: ["src/ok-newtick.ts", "src/ok-late.ts"],
    owns: () => ownerActive,
  });
  deferredOldResolve?.({ ok: true, results: { "src/ok-late.ts": false } });
  const [rLate, rOldTick, rNewTick] = await Promise.all([inFlight, oldSameTick, newSameTick]);
  assert.equal(rLate.size, 0);
  assert.equal(rOldTick.size, 0);
  assert.equal(rNewTick.get("src/ok-newtick.ts"), true, "同轮 invalidate 后新批次不得被旧微任务枪毙");
  assert.equal(rNewTick.get("src/ok-late.ts"), true, "旧在途返回不得覆盖或误删新批次结果");

  // 7) 同 ownerKey 双面板并发 & 跨微任务命中 inFlight 后先发面板关闭不连坐后到活跃面板
  let paneAActive = true;
  let paneBActive = true;
  const [rPaneA, rPaneB] = await Promise.all([
    prober.probeWorkspacePathsExist({ ownerKey: "owner-shared", threadId: "t-shared", paths: ["src/ok-shared-a.ts"], owns: () => paneAActive }),
    prober.probeWorkspacePathsExist({ ownerKey: "owner-shared", threadId: "t-shared", paths: ["src/ok-shared-b.ts"], owns: () => paneBActive }),
    Promise.resolve().then(() => {
      paneAActive = false;
    }),
  ]);
  assert.equal(rPaneB.get("src/ok-shared-b.ts"), true, "同 ownerKey 另一面板仍活跃时不得因关闭方连坐取消");
  assert.equal(rPaneA.get("src/ok-shared-a.ts"), true);

  apiMode = "defer";
  let crossTickA = true;
  let crossTickB = true;
  const crossP1 = prober.probeWorkspacePathsExist({ ownerKey: "owner-cross", threadId: "t-cross", paths: ["src/ok-cross.ts"], owns: () => crossTickA });
  await Promise.resolve();
  const crossP2 = prober.probeWorkspacePathsExist({ ownerKey: "owner-cross", threadId: "t-cross", paths: ["src/ok-cross.ts"], owns: () => crossTickB });
  crossTickA = false;
  pendingResolve?.({ ok: true, results: { "src/ok-cross.ts": true } });
  const [rCross1, rCross2] = await Promise.all([crossP1, crossP2]);
  assert.equal(rCross2.get("src/ok-cross.ts"), true, "跨微任务命中 inFlight 后原面板关闭不得连坐后到活跃面板");
  assert.equal(rCross1.get("src/ok-cross.ts"), true);

  // 8) UTF-8 超 16 KiB 单路径直接判 false 不发往后端
  apiMode = "ok";
  const hugeUtf8Path = `docs/${"汉".repeat(6000)}.md`;
  const rHuge = await prober.probeWorkspacePathsExist({
    ownerKey: "owner-utf8",
    threadId: "t-utf8",
    paths: [hugeUtf8Path, "src/ok-utf8.ts"],
    owns: () => true,
  });
  assert.equal(rHuge.get(hugeUtf8Path), false, "超过 16 KiB UTF-8 字节上限的单路径直接判 false 不发往后端");
  assert.equal(rHuge.get("src/ok-utf8.ts"), true);

  // 9) fileOnly 与 withDirs 双模式缓存隔离 + withDirs 400 自动降级重试且不污染缓存
  const fileOnlyDir = await prober.probeWorkspacePathsExist({ ownerKey: "owner-iso", threadId: "t-iso", paths: ["docs"], owns: () => true });
  assert.equal(fileOnlyDir.get("docs"), false);
  assert.equal(prober.peekVerifiedFilePath("owner-iso", "docs", { includeDirectories: true }), null, "withDirs 不得复用 fileOnly 的 missing");
  const withDirsDir = await prober.probeWorkspacePathsExist({
    ownerKey: "owner-iso",
    threadId: "t-iso",
    paths: ["docs", "/outside/host.txt"],
    owns: () => true,
    includeKinds: true,
  });
  assert.deepEqual(withDirsDir.get("docs"), { exists: true, kind: "directory" });
  assert.equal(withDirsDir.get("/outside/host.txt"), false);
  assert.equal(prober.peekVerifiedFilePath("owner-iso", "/outside/host.txt"), null, "fileOnly 不得复用 withDirs 的 missing");
  assert.equal(prober.peekVerifiedFilePath("owner-iso", "docs"), false, "fileOnly 可复用 withDirs 的 directory 正结果返回 false");

  apiMode = "http400-withDirs";
  const fallbackRes = await prober.probeWorkspacePathsExist({
    ownerKey: "owner-400",
    threadId: "t-400",
    paths: ["src/ok-legacy.ts"],
    owns: () => true,
    includeKinds: true,
  });
  assert.deepEqual(fallbackRes.get("src/ok-legacy.ts"), { exists: true, kind: "file" }, "withDirs 遇 400 应降级为不带 includeDirectories 重试");
  assert.equal(prober.peekVerifiedFilePath("owner-400", "src/ok-legacy.ts", { includeDirectories: true }), null, "400 降级结果不得污染 withDirs 缓存");
  assert.equal(prober.peekVerifiedFilePath("owner-400", "src/ok-legacy.ts"), null, "400 降级结果不得污染 fileOnly 缓存");

  // 10) probeFileMenuCapabilities：workspaceFileCapabilities 门控 + rememberOwnerWorkspaceRoot 推导工作区根
  assert.equal(localMod.deriveWorkspaceRootFromCapabilities("E:\\repo\\src\\main.rs", "src/main.rs"), "E:/repo");
  assert.equal(localMod.deriveWorkspaceRootFromCapabilities("/home/dev/repo/src/main.rs", "src/main.rs"), "/home/dev/repo");
  let fcEnabled = false;
  let fcCalls = 0;
  const deferredCtrl = localMod.createDeferredFileMenuController({
    canProbe: () => fcEnabled,
    requestCapabilities: async () => {
      fcCalls += 1;
      return {
        ok: true,
        exists: true,
        kind: "file",
        outsideWorkspace: false,
        workspaceRelativePath: "src/main.rs",
        canPreview: true,
        canOpenBrowserDesktop: false,
        canOpenBrowserAndroid: false,
        canReveal: true,
        canOpenIn: false,
        openInCategory: "text",
      };
    },
    host: {
      isActive: () => false,
      getActiveTrigger: () => null,
      isSubmenuOpen: () => false,
      open: () => true,
      update: () => true,
      close: () => {},
    },
  });
  assert.equal(
    deferredCtrl.prefetch({
      cacheKey: "fc-1",
      payload: { threadId: "t-1", path: "/mnt/e/repo/src/main.rs" },
      ownerKey: "owner-fc",
      requestedPath: "/mnt/e/repo/src/main.rs",
    }),
    null,
  );
  assert.equal(fcCalls, 0, "workspaceFileCapabilities 为 false 时不得发 file-capabilities 请求");
  fcEnabled = true;
  await deferredCtrl.prefetch({
    cacheKey: "fc-1",
    payload: { threadId: "t-1", path: "/mnt/e/repo/src/main.rs" },
    ownerKey: "owner-fc",
    requestedPath: "/mnt/e/repo/src/main.rs",
  });
  assert.equal(fcCalls, 1);
  assert.equal(deferredCtrl.getOwnerWorkspaceRoot("owner-fc"), "/mnt/e/repo", "探测成功后应反推并缓存 ownerWorkspaceRoot");
  deferredCtrl.invalidateCache();
  assert.equal(deferredCtrl.getOwnerWorkspaceRoot("owner-fc"), "", "invalidateCache 必须清空 ownerWorkspaceRootCache");

  // 11) createLocalFileReferenceActions 补齐 canVerifyPaths / isOwnerReady / peekPathExists / probePaths 与目录兜底菜单识别
  apiMode = "ok";
  const actions = localMod.createLocalFileReferenceActions({
    getScope: () => "scope-act",
    getMainState: () => ({
      creating: false,
      selectedId: "t-act",
      thread: { id: "t-act", cwd: "/repo" },
    }),
    openFile: () => {},
    onQuoteFile: () => {},
    pathsProber: prober,
    getOwnerWorkspaceRoot: () => "/repo",
  });
  assert.equal(actions.canVerifyPaths(), true);
  assert.equal(actions.isOwnerReady(), true);
  const probed = await actions.probePaths(["docs", "src/ok-1.ts"], { includeKinds: true });
  assert.deepEqual(probed.get("docs"), { exists: true, kind: "directory" });
  assert.deepEqual(actions.peekPathExists("docs", { includeDirectories: true }), { exists: true, kind: "directory" });
  const dirMenu = actions.getMenuOptions("docs", null, null);
  assert.equal(
    dirMenu.find(opt => opt.value === "openFile"),
    undefined,
    "兜底菜单复用 peekVerifiedFilePath 识别目录时不得展示「打开文件」",
  );
  assert.ok(
    dirMenu.find(opt => opt.value === "quoteFile"),
    "目录兜底菜单应展示引用目录项",
  );
});

// LP-0757（旧位置 assets/harness/platform.js:180-220,357-425,531-598 & assets/harness/app.js）：
// platform.js 三项原生桥接（通知监听、App 信息并发复用、Android 内置浏览器校验与回执）及 app.js 透传 openAndroidBrowser。
test("LP-0757：platform.js 三项原生桥接监听与 app.js 透传 openAndroidBrowser", async () => {
  const appHostMod = await importAppHostModuleForTest();
  assert.equal(typeof appHostMod.createHostPlatformDeps, "function", "app.js 必须导出 createHostPlatformDeps");
  const hostPlatform = appHostMod.createHostPlatformDeps();
  assert.equal(typeof hostPlatform.openAndroidBrowser, "function", "app.js 必须向 hostDeps.platform 透传 openAndroidBrowser");
  assert.equal(typeof hostPlatform.androidNotifications?.read, "function");
  assert.equal(typeof hostPlatform.androidNotifications?.subscribe, "function");
  assert.equal(typeof hostPlatform.androidDiagnostics?.diagnosticsVersion, "function");

  const prevAndroid = globalThis.ElvesAndroid;
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const listeners = new Set();
  const posted = [];
  const fakeBridge = {
    addEventListener(type, fn) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") listeners.delete(fn);
    },
    postMessage(raw) {
      const msg = JSON.parse(raw);
      posted.push(msg);
      queueMicrotask(() => {
        if (msg.type === "app-info") {
          for (const fn of [...listeners]) {
            fn({
              data: JSON.stringify({
                type: "app-info",
                versionName: "0.2.0",
                versionCode: 20,
                updateSupported: true,
                systemBarsVersion: 2,
                browserVersion: 1,
                diagnosticsVersion: 1,
              }),
            });
          }
        } else if (msg.type === "browser-open") {
          for (const fn of [...listeners]) {
            fn({ data: JSON.stringify({ type: "browser-open-result", requestId: msg.requestId, ok: true }) });
          }
        } else if (msg.type === "notification-settings-get") {
          for (const fn of [...listeners]) {
            fn({
              data: JSON.stringify({
                type: "notification-settings",
                requestId: msg.requestId,
                supported: true,
                settings: { enabled: true, approval: true, question: true, completed: true, failed: true },
                permission: "granted",
                delivery: "connected",
              }),
            });
          }
        }
      });
    },
  };
  try {
    globalThis.ElvesAndroid = fakeBridge;
    globalThis.location = new URL("http://127.0.0.1:45222/");
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ getPropertyValue: () => "", fontSize: "14px" }),
    };
    globalThis.document = {
      documentElement: { dataset: {}, style: {} },
      body: {},
    };
    const platformMod = await import(`../assets/harness/platform.js?lp0757=${Date.now()}`);

    // 1) getAndroidAppInfo 并发复用同一桥接请求，且跨原生 ESM 与 Vite 打包双模块副本共享单例状态（fix4 G1-F）
    const platformModCopy = await import(`../assets/harness/platform.js?lp0757copy=${Date.now()}`);
    const [infoA, infoB, infoC] = await Promise.all([platformMod.getAndroidAppInfo(), platformMod.getAndroidAppInfo(), platformModCopy.getAndroidAppInfo()]);
    assert.equal(infoA.browserVersion, 1);
    assert.equal(infoB.diagnosticsVersion, 1);
    assert.equal(infoC.browserVersion, 1);
    assert.equal(posted.filter(m => m.type === "app-info").length, 1, "并发及跨双模块副本调用 getAndroidAppInfo 须共享单例缓存，仅发 1 次 app-info");

    // 2) openAndroidBrowser 拒绝跨域/逃出路由/含 query 的 URL，放行同源 /api/workspace/view/ 并收到原生回执
    await assert.rejects(() => platformMod.openAndroidBrowser("http://evil.example/api/workspace/view/t/a.html"), /本地文件地址无效/);
    await assert.rejects(() => platformMod.openAndroidBrowser("http://127.0.0.1:45222/api/workspace/view/../../etc/passwd"), /本地文件地址无效/);
    await assert.rejects(() => platformMod.openAndroidBrowser("http://127.0.0.1:45222/api/workspace/view/t/a.html?foo=1"), /本地文件地址无效/);
    await platformMod.openAndroidBrowser("http://127.0.0.1:45222/api/workspace/view/t1/docs/index.html", { threadId: "t1" });
    const browserMsg = posted.find(m => m.type === "browser-open");
    assert.ok(browserMsg, "openAndroidBrowser 必须经 ElvesAndroid 发送 browser-open 消息");
    assert.equal(browserMsg.initialUrl, "http://127.0.0.1:45222/api/workspace/view/t1/docs/index.html");

    // 3) ensureNotificationBridgeListener 处理推送与请求响应，取消订阅后释放监听
    const pushed = [];
    const unsub = platformMod.subscribeAndroidNotificationSettings(state => pushed.push(state));
    const settings = await platformMod.getAndroidNotificationSettings();
    assert.equal(settings.permission, "granted");
    for (const fn of [...listeners]) {
      fn({
        data: JSON.stringify({
          type: "notification-settings-changed",
          supported: true,
          settings: { enabled: false, approval: false, question: false, completed: false, failed: false },
          permission: "denied",
          delivery: "permission-required",
        }),
      });
    }
    assert.equal(pushed.at(-1)?.permission, "denied");
    unsub();
    assert.equal(listeners.size, 0, "取消订阅且无在途请求后必须解绑 bridge message 监听");
  } finally {
    globalThis.ElvesAndroid = prevAndroid;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

/* ==================== LPK-catalog-appear-p1-01：LP-0263 ==================== */

test("LP-0263：[全站右键菜单提速 & @mention 能力降级] 打开方式预热在途去重与同工作区文本编辑器共享缓存、@mention 能力降级与 AbortSignal（搬自 file-mentions.test.mjs:533,780）", async () => {
  // 1) localFileMenuController：prefetchSubmenu + loadSubmenu 在途去重，且同工作区新文本文件 peekSubmenu 共享通用编辑器（不含 defaultApp）
  const localMod = await loadLpSsrModule("/src/workspace/localFileMenuController.tsx");
  assert.equal(typeof localMod.createLocalFileOpenInCache, "function", "localFileMenuController 必须导出 createLocalFileOpenInCache");
  const openInCalls = [];
  const readerStub = {
    peekOpenInTargets: () => null,
    loadOpenInTargets: (_identity, targetPath, opts = {}) => {
      const def = Promise.withResolvers();
      openInCalls.push({ targetPath, signal: opts.signal ?? null, def });
      return def.promise;
    },
    openInApplication: async () => {},
  };
  const sharedOpenInCache = localMod.createLocalFileOpenInCache();
  const buildOpenWith = filePath =>
    localMod.mapDescriptorsToLocalFileMenuOptions({
      descriptors: [{ value: "openIn", label: "打开方式", disabled: false }],
      scopeKey: "dev-1",
      path: filePath,
      explorerIconFallback: null,
      openInCache: sharedOpenInCache,
      reader: readerStub,
      readerIdentity: { threadId: "t-openin" },
      isOwned: () => true,
      mapOpenInTargetsToSubmenu: (_p, targets) => targets.map(t => ({ value: `open-with-${t.target}`, label: t.label })),
    })[0];

  const menuA = buildOpenWith("src/a.ts");
  assert.equal(typeof menuA.prefetchSubmenu, "function", "openWith 菜单项必须提供 prefetchSubmenu");
  menuA.prefetchSubmenu();
  assert.equal(openInCalls.length, 1, "prefetchSubmenu 应发起一次 open-in-targets 请求");
  const submenuPromise = menuA.loadSubmenu({ signal: new AbortController().signal });
  assert.equal(openInCalls.length, 1, "紧随预热展开二级菜单应复用同一在途请求");
  openInCalls[0].def.resolve({
    root: "E:\\repo",
    targets: [
      { target: "vscode", label: "VS Code", available: true },
      { target: "defaultApp", label: "Default app", available: true },
    ],
  });
  const choicesA = await submenuPromise;
  assert.deepEqual(
    choicesA.map(c => c.value),
    ["open-with-vscode", "open-with-defaultApp"],
  );

  const menuB = buildOpenWith("src/b.ts");
  const peekB = menuB.peekSubmenu();
  assert.deepEqual(
    peekB?.map(c => c.value),
    ["open-with-vscode"],
    "同工作区新文本文件应零闪现复用通用编辑器列表且排除 defaultApp",
  );

  // 2) composerCatalogController.searchFileMentions 按 supportsMentionSearch 能力降级 /api/workspace/files 并透传 AbortSignal
  const catalogMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
  const mentionCalls = [];
  const ctrl = catalogMod.createComposerCatalogController({
    transport: {
      requestJson: async (endpoint, body, opts = {}) => {
        mentionCalls.push({ endpoint, body, signal: opts.signal ?? null });
        if (endpoint === "/api/workspace/mention-search") {
          return { items: [{ path: "src/app.ts", name: "app.ts", isDir: false }] };
        }
        return {
          files: [
            { path: "src/app.ts", name: "app.ts", kind: "file" },
            { path: "README.md", name: "README.md", kind: "file" },
          ],
        };
      },
    },
  });
  const sig1 = new AbortController().signal;
  const hitMention = await ctrl.searchFileMentions({ threadId: "t-1" }, "app", { supportsMentionSearch: true, signal: sig1 });
  assert.equal(mentionCalls[0].endpoint, "/api/workspace/mention-search");
  assert.equal(mentionCalls[0].signal, sig1);
  assert.deepEqual(
    hitMention.map(x => x.path),
    ["src/app.ts"],
  );

  const sig2 = new AbortController().signal;
  const hitFallback = await ctrl.searchFileMentions({ threadId: "t-1" }, "readme", { supportsMentionSearch: false, signal: sig2 });
  assert.equal(mentionCalls[1].endpoint, "/api/workspace/files", "旧后端不支持 workspaceMentionSearch 时须降级 /api/workspace/files");
  assert.equal(mentionCalls[1].signal, sig2, "降级路径同样须透传 AbortSignal");
  assert.deepEqual(
    hitFallback.map(x => x.path),
    ["README.md"],
  );
  ctrl.dispose();

  // 3) LP-0263 尾项：WorkspaceReader 与 ReaderTabContentDispatcher 须向 FilesTreeView/ChangesListView 透传 onItemImmediatePrefetch（右键按下零延迟预热）
  const dispatcherMod = await loadLpSsrModule("/src/workspace/reader/ReaderTabContentDispatcher.tsx");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const hoverCalls = [];
  const immediateCalls = [];
  const cancelCalls = [];
  const onItemHoverPrefetch = target => hoverCalls.push(target);
  const onItemImmediatePrefetch = target => immediateCalls.push(target);
  const onItemHoverCancel = () => cancelCalls.push(1);
  const baseDispatcherProps = {
    store: { getState: () => ({ authEpoch: 1, updateTab() {}, setTabScrollTop() {} }) },
    scopeKey: "thread:t-1",
    visible: true,
    hasFilesLoader: true,
    hasChangesLoader: true,
    hasFileLoader: true,
    hasDiffLoader: true,
    hasSubagentsLoader: false,
    hasTaskRecordsLoader: false,
    hasTaskDetailLoader: false,
    onReloadTab() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onOpenDiff() {},
    onOpenSubagent() {},
    onOpenTask() {},
    onLauncherAction() {},
    onToggleDir() {},
    onItemContextMenu() {},
    onItemHoverPrefetch,
    onItemImmediatePrefetch,
    onItemHoverCancel,
  };
  const filesEl = dispatcherMod.ReaderTabContentDispatcher({
    ...baseDispatcherProps,
    tab: { id: "tab-files", kind: "files", scopeKey: "thread:t-1", title: "文件", expandedDirs: [], filterQuery: "" },
  });
  assert.equal(
    filesEl?.props?.onItemImmediatePrefetch,
    onItemImmediatePrefetch,
    "ReaderTabContentDispatcher(files) 必须向 FilesTreeView 透传 onItemImmediatePrefetch",
  );
  const changesEl = dispatcherMod.ReaderTabContentDispatcher({
    ...baseDispatcherProps,
    tab: { id: "tab-changes", kind: "changes", scopeKey: "thread:t-1", title: "变更", expandedDirs: [], filterQuery: "" },
  });
  assert.equal(
    changesEl?.props?.onItemImmediatePrefetch,
    onItemImmediatePrefetch,
    "ReaderTabContentDispatcher(changes) 必须向 ChangesListView 透传 onItemImmediatePrefetch",
  );
  const gesture = readerCtrlMod.createWorkspaceRowContextGesture({
    onItemHoverPrefetch,
    onItemImmediatePrefetch,
    onItemHoverCancel,
  });
  const target = { kind: "file", path: "src/app.ts" };
  gesture.onPointerDown({ pointerType: "mouse", button: 2, isPrimary: true, clientX: 10, clientY: 10, currentTarget: null }, target, true);
  assert.equal(cancelCalls.length, 1, "右键按下应先取消悬停预热定时器");
  assert.deepEqual(immediateCalls, [target], "右键按下应立即触发 onItemImmediatePrefetch");
  assert.equal(hoverCalls.length, 0, "右键按下不得回退到 60ms 悬停防抖 onItemHoverPrefetch");
  gesture.dispose();
  const readerSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
  assert.match(
    readerSource,
    /onItemImmediatePrefetch=\{openInPrefetch\.loadNow\}/,
    "WorkspaceReader 必须将 openInPrefetch.loadNow 作为 onItemImmediatePrefetch 透传",
  );

  // 4) fix4 G1-A：文件树右键「打开方式」loading 态有同工作区共享通用编辑器缓存时必须零闪现渲染通用编辑器，且 WorkspaceRootApp 透传 onPeekOpenInApps 与 signal/reuseInFlight
  const menuMod = await loadLpSsrModule("/src/workspace/reader/ReaderFileContextMenu.tsx");
  const loadingSharedItems = menuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "b.ts" },
    isDesktopClient: true,
    isAndroidContainer: false,
    hasNativePreviewBridge: true,
    onOpenInApp: () => {},
    openInAppsEntry: {
      status: "loading",
      targets: [{ target: "vscode", label: "VS Code", available: true }],
    },
    copyText: () => {},
  });
  const openInMenu = loadingSharedItems.find(it => it.id === "open-in-apps");
  assert.deepEqual(
    openInMenu?.submenu?.map(it => it.label),
    ["VS Code"],
    "loading 态已命中同工作区通用编辑器缓存时须零闪现展示通用编辑器而非「正在检测本地应用…」",
  );
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onPeekOpenInApps/, "WorkspaceRootApp 必须向 WorkspaceReader 透传 onPeekOpenInApps 以共享文本编辑器缓存");
  assert.match(
    rootSrc,
    /reader\.loadOpenInTargets\((?:targetIdentity|readerIdentity),\s*target\.path,\s*\{[^}]*reuseInFlight:\s*true/,
    "WorkspaceRootApp.handleLoadOpenInApps 必须透传 signal 与 reuseInFlight: true",
  );
});

/* ==================== LPK-reader-menu-p1-01：LP-0331 ==================== */

test("LP-0331：后台任务 watchTaskList 不支持停轮询与切连接核对、Codex 短任务事件核实与切换丢弃、countBackgroundTasks 单一真源（搬自 01-navigation-settings.case.mjs:2089,2155,2245）", async () => {
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const shellMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  assert.equal(typeof readerCtrlMod.createBackgroundTaskWatcher, "function", "readerController 必须导出 createBackgroundTaskWatcher");

  // 1) 搬自 01-navigation-settings.case.mjs:2089：supported:false 清除附带旧终端并停止轮询，切换连接恢复轮询
  const prevDocument = globalThis.document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDate = globalThis.Date;
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  try {
    const timers = new Map();
    const listeners = new Map();
    let nextTimer = 0;
    let calls = 0;
    let changes = 0;
    let scope = { id: "a", connected: true, poll: true, scope: "a:1" };
    let reply = {
      ok: true,
      threadId: "a",
      supported: false,
      reason: "无法区分后台任务与普通命令",
      items: [{ id: "legacy", kind: "shell", status: "running" }],
    };
    globalThis.document = {
      hidden: false,
      addEventListener: (name, action) => listeners.set(name, action),
      removeEventListener: name => listeners.delete(name),
    };
    globalThis.setTimeout = action => {
      const id = ++nextTimer;
      timers.set(id, action);
      return id;
    };
    globalThis.clearTimeout = id => timers.delete(id);

    const readerStub = {
      readBackgroundTaskList: async () => {
        calls += 1;
        return reply;
      },
    };
    const watcher = readerCtrlMod.createBackgroundTaskWatcher({
      reader: readerStub,
      getContext: () => scope,
      onChange: () => {
        changes += 1;
      },
    });
    try {
      watcher.value();
      await flushMicrotasks();
      assert.equal(calls, 1);
      assert.equal(changes, 1);
      assert.equal(watcher.value().supported, false);
      assert.equal(watcher.value().items.length, 0, "服务明确不支持时不能展示附带的旧终端条目");
      assert.equal(timers.size, 0, "能力缺失不应每几秒重新查询");
      assert.match(watcher.value().reason, /普通命令/);

      scope = { ...scope, scope: "a:2" };
      reply = { ok: true, threadId: "a", items: [{ id: "native", kind: "shell", status: "running" }] };
      watcher.value();
      await flushMicrotasks();
      assert.equal(calls, 2);
      assert.equal(watcher.value().items[0].id, "native", "换连接后不能沿用旧能力结果");
      assert.equal(timers.size, 1, "未声明不支持的既有实例继续按原协议读取");
    } finally {
      watcher.dispose();
    }
    assert.equal(timers.size, 0);
    assert.equal(listeners.size, 0);

    // 2) 搬自 01-navigation-settings.case.mjs:2155：Codex 短后台任务在慢轮询之间核实，结束及切换时丢弃在途快照
    let time = 0;
    let seq = 0;
    let codexScope = { id: "a", scope: "dev:a", connected: true, poll: true };
    const pending = [];
    const timed = new Map();
    class VirtualDate extends prevDate {
      static now() {
        return time;
      }
    }
    globalThis.Date = VirtualDate;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    globalThis.setTimeout = (fn, delay = 0) => {
      const id = ++seq;
      timed.set(id, { at: time + Math.max(0, Number(delay) || 0), fn });
      return id;
    };
    globalThis.clearTimeout = id => timed.delete(id);

    const watcher2 = readerCtrlMod.createBackgroundTaskWatcher({
      reader: {
        readBackgroundTaskList: (id, opts) => new Promise(resolve => pending.push({ id, signal: opts?.signal, resolve })),
      },
      getContext: () => codexScope,
      onChange: () => {},
    });
    const answer = async (index, items) => {
      pending[index].resolve({ ok: true, threadId: pending[index].id, items });
      await flushMicrotasks();
    };
    const advance = async until => {
      for (;;) {
        const next = [...timed].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        time = next[1].at;
        timed.delete(next[0]);
        next[1].fn();
        await flushMicrotasks();
      }
      time = until;
    };
    try {
      const cmd = { type: "commandExecution", id: "call" };
      const task = { id: "call", status: "running" };
      watcher2.value();
      await answer(0, []);
      watcher2.observe("other", "item/started", cmd);
      await advance(1500);
      assert.equal(pending.length, 1);
      watcher2.observe("a", "item/started", cmd);
      await advance(2500);
      assert.equal(pending.length, 2);
      assert.equal(watcher2.value().items.length, 0, "开始事件不能点亮普通命令");
      await answer(1, []);
      watcher2.observe("a", "turn/completed");
      await advance(2600);
      assert.equal(pending.length, 3);
      await answer(2, [task]);
      assert.equal(watcher2.value().items[0].id, "call");
      await advance(5100);
      assert.equal(pending.length, 4);
      watcher2.observe("a", "item/completed", cmd);
      await answer(3, [task]);
      await advance(5200);
      assert.equal(pending.length, 5);
      await answer(4, []);
      assert.equal(watcher2.value().items.length, 0, "结束复核应清空已完成后台任务");
      await advance(12200);
      assert.equal(pending.length, 6);
      codexScope = { id: "b", scope: "dev:b", connected: true, poll: true };
      watcher2.value();
      assert.equal(pending[5].signal.aborted, true, "切换会话必须中止旧会话在途读取");
      await answer(5, [task]);
      assert.equal(watcher2.value().items, null, "旧会话迟到快照不得污染新会话");
    } finally {
      watcher2.dispose();
    }
  } finally {
    globalThis.document = prevDocument;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.Date = prevDate;
  }

  // 3) ReaderController.readBackgroundTaskList 保留 supported/reason，且 refreshBackgroundTasks 在 supported:false 时返回空数组
  const rc = readerCtrlMod.createReaderController({
    transport: {
      request: async () => ({
        ok: true,
        threadId: "t-bg",
        supported: false,
        reason: "旧宿主不支持",
        items: [{ id: "legacy", kind: "shell", status: "running" }],
      }),
      action: async () => ({}),
    },
    store: {
      authEpoch: 1,
      getState: () => ({ authEpoch: 1 }),
    },
  });
  assert.equal(typeof rc.readBackgroundTaskList, "function", "ReaderController 必须提供 readBackgroundTaskList");
  const full = await rc.readBackgroundTaskList("t-bg");
  assert.equal(full.supported, false);
  assert.equal(full.reason, "旧宿主不支持");
  const listWhenUnsupported = await rc.refreshBackgroundTasks("t-bg");
  assert.deepEqual(listWhenUnsupported, [], "supported:false 时 refreshBackgroundTasks 必须清除旧终端条目");
  rc.dispose();

  // 4) 搬自 01-navigation-settings.case.mjs:2245：shellModel.countBackgroundTasks 统一单一真源，过滤非 running/ambient/重复项，明确空数组与 0 优先
  assert.equal(
    shellMod.countBackgroundTasks({
      backgroundTasks: [
        { id: "a", kind: "shell", status: "running" },
        { id: "a", kind: "shell", status: "running" },
        { id: "done", kind: "shell", status: "completed" },
        { id: "amb", kind: "shell", status: "running", ambient: true },
      ],
    }),
    1,
    "backgroundTasks 数组须委托 normalizeBackgroundTasks 过滤非 running、ambient 与重复项",
  );
  assert.equal(shellMod.countBackgroundTasks({ backgroundTaskItems: [], backgroundTasks: "2 shells" }), 0, "明确空列表优先于旧摘要");
  assert.equal(shellMod.countBackgroundTasks({ backgroundTaskCount: 0, backgroundTasks: "2 shells" }), 0, "显式 0 计数优先于旧摘要");
  assert.equal(shellMod.countBackgroundTasks({ backgroundTasks: "2 shells, 1 monitor" }), 3);
  assert.equal(shellMod.countBackgroundTasks({ backgroundTasks: "0 shells" }), 0);
  assert.equal(shellMod.countBackgroundTasks({ backgroundTasks: "background" }), 0);
});

/* ==================== LPK-reader-menu-p1-01：LP-0474 ==================== */

test("LP-0474：粘贴 Codex Skill 还原行内芯片并触发 16 项上限与去重提示，且 PromptComposer 接入 onNotice（搬自 composer-editor-bindings.js:142-172）", async () => {
  const handlersMod = await loadLpSsrModule("/src/workspace/conversation/usePromptComposerHandlers.ts");
  const composerMod = await loadLpSsrModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof composerMod.resolvePromptComposerNoticeHandler, "function", "PromptComposer 必须导出 resolvePromptComposerNoticeHandler");

  const resolvedDirect = [];
  const resolvedFallback = [];
  const fn1 = composerMod.resolvePromptComposerNoticeHandler({
    onNotice: (m, e) => resolvedDirect.push({ m, e }),
    onCopyImageNotice: (m, e) => resolvedFallback.push({ m, e }),
  });
  fn1?.("已选择该 Skill", false);
  assert.deepEqual(resolvedDirect, [{ m: "已选择该 Skill", e: false }]);
  assert.equal(resolvedFallback.length, 0);
  const fn2 = composerMod.resolvePromptComposerNoticeHandler({ onCopyImageNotice: (m, e) => resolvedFallback.push({ m, e }) });
  fn2?.("最多选择 16 项 Skill", true);
  assert.deepEqual(resolvedFallback, [{ m: "最多选择 16 项 Skill", e: true }]);

  // 通过 createLocalPasteCoordinator 真实粘贴事件触发：重复 Skill、超出 16 项上限、已有 32 文件提及上限、Shift+Ctrl+V 跳过还原
  const notices = [];
  const selectedSkills = [];
  let existingSkills = [{ name: "skill-a", path: "/skills/skill-a/SKILL.md" }];
  let existingFiles = [];
  const coordinator = handlersMod.createLocalPasteCoordinator({
    getBridge: () => null,
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => false,
    isReading: () => false,
    setReading: () => {},
    getVersion: () => 1,
    getBackend: () => "codex",
    getExistingSkills: () => existingSkills,
    getExistingFileMentions: () => existingFiles,
    getKnownSkillsById: () =>
      new Map([
        ["/skills/skill-a/SKILL.md", { name: "skill-a", path: "/skills/skill-a/SKILL.md", displayName: "Skill A" }],
        ["/skills/skill-new/SKILL.md", { name: "skill-new", path: "/skills/skill-new/SKILL.md", displayName: "Skill New" }],
      ]),
    onSelectSkillItem: item => selectedSkills.push(item),
    onSelectFileMentionItem: () => {},
    onAddAttachments: () => {},
    onNotice: (message, isError) => notices.push({ message, isError: Boolean(isError) }),
  });

  const makePasteEvent = ({ plain = "", html = "" }) => {
    let prevented = false;
    return {
      defaultPrevented: false,
      target: null,
      clipboardData: {
        types: [html ? "text/html" : null, plain ? "text/plain" : null].filter(Boolean),
        files: [],
        items: [],
        getData: type => (type === "text/html" ? html : type === "text/plain" ? plain : ""),
      },
      preventDefault() {
        prevented = true;
        this.defaultPrevented = true;
      },
      get prevented() {
        return prevented;
      },
    };
  };

  // 1) 粘贴已选 Skill：提示「已选择该 Skill」
  const dupEv = makePasteEvent({ plain: "[$skill-a](/skills/skill-a/SKILL.md)" });
  assert.equal(coordinator.handlePaste(dupEv), true);
  assert.equal(dupEv.prevented, true);
  assert.deepEqual(notices.at(-1), { message: "已选择该 Skill", isError: false });

  // 2) 已有 16 项 Skill 时再粘贴新 Skill：提示「最多选择 16 项 Skill」且 isError=true
  existingSkills = Array.from({ length: 16 }, (_, idx) => ({ name: `s${idx}`, path: `/skills/s${idx}/SKILL.md` }));
  const overEv = makePasteEvent({ plain: "[$skill-new](/skills/skill-new/SKILL.md)" });
  assert.equal(coordinator.handlePaste(overEv), true);
  assert.deepEqual(notices.at(-1), { message: "最多选择 16 项 Skill", isError: true });

  // 3) 已有 32 个文件提及（经 getExistingFileMentions）再粘贴行内文件提及 HTML：提示 32 项上限
  existingFiles = Array.from({ length: 32 }, (_, idx) => ({ path: `src/f${idx}.ts` }));
  const prevDOMParser = globalThis.DOMParser;
  try {
    globalThis.DOMParser = class MockDOMParser {
      parseFromString() {
        return {
          body: {
            nodeType: 1,
            tagName: "BODY",
            childNodes: [
              {
                nodeType: 1,
                tagName: "SPAN",
                textContent: "@src/extra.ts",
                childNodes: [],
                getAttribute: name =>
                  name === "data-elves-file-mention"
                    ? "1"
                    : name === "data-file-mention-path"
                      ? "src/extra.ts"
                      : name === "data-file-mention-dir"
                        ? "false"
                        : null,
              },
            ],
          },
        };
      }
    };
    const fileOverEv = makePasteEvent({
      html: '<span class="inline-file" data-file-mention-path="src/extra.ts">@src/extra.ts</span>',
    });
    assert.equal(coordinator.handlePaste(fileOverEv), true);
    assert.match(notices.at(-1)?.message || "", /最多提及 32 个工作区文件或目录/);
  } finally {
    globalThis.DOMParser = prevDOMParser;
  }

  // 4) Ctrl+Shift+V 纯文本粘贴短窗期内跳过 Skill 还原
  const beforeCount = notices.length;
  coordinator.handleShortcut({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: "V" });
  const plainEv = makePasteEvent({ plain: "[$skill-new](/skills/skill-new/SKILL.md)" });
  assert.equal(coordinator.handlePaste(plainEv), false);
  assert.equal(notices.length, beforeCount);

  // 5) 核对 PromptComposer 与 usePromptComposerHandlers 生产接线透传 onNotice
  const composerSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  const handlersSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/usePromptComposerHandlers.ts"), "utf8");
  assert.match(composerSource, /onNotice:\s*effectiveOnNotice/, "PromptComposer 必须将 effectiveOnNotice 传入 usePromptComposerHandlers 与右键粘贴绑定");
  assert.match(
    handlersSource,
    /onNotice:\s*\(message,\s*isError\)\s*=>\s*latestRef\.current\.onNotice\?\.\(message,\s*isError\)/,
    "usePromptComposerHandlers 必须将 onNotice 透传给 createLocalPasteCoordinator",
  );
});

/* ==================== LPK-reader-menu-p1-01：LP-0683 ==================== */

test("LP-0683：侧边会话关闭二次确认、创建模型深度冻结与权限等待、回执严格校验、2s 轮询与 404/502 防重锁定及横幅状态（搬自 08-reconnect-side-drafts.case.mjs:4015 & related.js:1035-1305）", async () => {
  const relOpMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/relatedOperationController.ts");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  assert.equal(typeof relOpMod.createRelatedOperationController, "function", "必须导出 createRelatedOperationController");

  const storageMap = new Map();
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  let connected = true;
  let selectedId = "main";
  let selectionToken = 1;
  let scope = "device-a";
  let relatedSessionView = null;
  let readOnly = false;
  let modelId = "gpt-5.4";
  let effort = "high";
  const notices = [];
  const confirms = [];
  const mutates = [];
  const openedSides = [];
  const closedTabs = [];
  const retiredIds = [];
  const sideCreations = [];
  const receipts = new Map();
  let confirmReply = true;
  let mutateImpl = async (action, payload) => {
    mutates.push({ action, payload });
    return {
      ok: true,
      parentThreadId: "main",
      threadId: "side-1",
      thread: { id: "side-1", title: "侧边 1", ephemeral: false },
      warning: "模型已降级",
    };
  };
  let permissionGate = null;
  let timerFn = null;

  const ctrl = relOpMod.createRelatedOperationController({
    storage,
    isEnabled: () => true,
    isConnected: () => connected,
    isReadOnly: () => readOnly,
    getScope: () => scope,
    getMainSession: () => ({ selectedId, threadId: selectedId, selectionToken }),
    getRelatedSessionView: () => relatedSessionView,
    getRelatedView: id =>
      id === "side-persist"
        ? { threadId: "side-persist", kind: "side", parentThreadId: "main", ephemeral: false }
        : id === "side-temp"
          ? { threadId: "side-temp", kind: "side", parentThreadId: "main", ephemeral: true }
          : null,
    getSelectedModel: () => modelId,
    getSelectedReasoningEffort: () => effort,
    awaitPermissionWrite: async () => (permissionGate ? permissionGate : true),
    confirmAction: async opts => {
      confirms.push(opts);
      return confirmReply;
    },
    mutate: async (action, payload, opts) => mutateImpl(action, payload, opts),
    fetchReceipt: async id => {
      const handler = receipts.get(id);
      if (typeof handler === "function") return handler();
      throw Object.assign(new Error("not found"), { code: 404 });
    },
    onNotice: (message, isError) => notices.push({ message, isError: Boolean(isError) }),
    onOpenSideThread: payload => openedSides.push(payload),
    onCloseSideTab: payload => closedTabs.push(payload),
    onRetireSideThreads: ids => retiredIds.push(...ids),
    onShowSideCreation: record => sideCreations.push({ event: "show", id: record.id }),
    onUpdateSideCreation: record => sideCreations.push({ event: "update", id: record.id, state: record.state, terminalUnknown: record.terminalUnknown }),
    onDismissSideCreation: record => sideCreations.push({ event: "dismiss", id: record.id }),
    scheduleTimer: fn => {
      timerFn = fn;
      return 1;
    },
    clearTimer: () => {
      timerFn = null;
    },
  });

  // 分支 1：关闭持久侧边与临时侧边二次确认文案、危险标记，以及确认期间切会话中止
  confirmReply = false;
  await ctrl.runRelatedOperation("closeSideThread", { id: "side-persist", ephemeral: false });
  assert.equal(confirms.at(-1)?.title, "关闭侧边会话");
  assert.equal(confirms.at(-1)?.message, "关闭标签后保留持久侧边历史，可从会话菜单重新打开；正在执行的任务继续运行。");
  assert.equal(confirms.at(-1)?.danger, false);
  assert.equal(mutates.length, 0);

  await ctrl.runRelatedOperation("closeSideThread", { id: "side-temp", ephemeral: true });
  assert.equal(confirms.at(-1)?.message, "关闭后，此临时侧边会话及其内容将无法恢复。确定关闭吗？");
  assert.equal(confirms.at(-1)?.danger, true);
  assert.equal(mutates.length, 0);

  // 持久侧边确认关闭（ephemeral: false && historyRetained: true）只关标签不终态释放
  confirmReply = true;
  mutateImpl = async (action, payload) => {
    mutates.push({ action, payload });
    return { ok: true, parentThreadId: "main", threadId: "side-persist", closed: true, ephemeral: false, historyRetained: true };
  };
  await ctrl.runRelatedOperation("closeSideThread", { id: "side-persist", ephemeral: false });
  assert.equal(closedTabs.length, 1);
  assert.equal(retiredIds.length, 0, "持久侧边关闭保留历史，不得走 retireNativeSideThreads");

  // 临时侧边未确认关闭（closed: false，搬自 08-reconnect-side-drafts.case.mjs:4015）抛无效回执并锁 terminalUnknown
  mutateImpl = async () => ({ ok: true, parentThreadId: "main", threadId: "side-temp", closed: false });
  await ctrl.runRelatedOperation("closeSideThread", { id: "side-temp", ephemeral: true });
  let banners = ctrl.selectBanners({ parentThreadId: "main" });
  assert.equal(banners.length, 1);
  assert.match(banners[0].text, /侧边会话回执内容无效，请在本机核对。不会重复执行/);
  assert.equal(banners[0].checkButton.label, "查回执");
  assert.equal(banners[0].checkButton.ariaLabel, "查询原操作回执，不会重复创建或关闭");
  assert.equal(banners[0].clearButton?.label, "已核对，解除锁定");
  assert.equal(banners[0].clearButton?.ariaLabel, "确认已核对关联会话列表并解除锁定");

  // 再次收到确认关闭（closed: true, ephemeral: true）回执后释放并解除锁定
  const closeRecordId = banners[0].record.id;
  receipts.set(closeRecordId, () => ({
    state: "completed",
    result: { ok: true, parentThreadId: "main", threadId: "side-temp", closed: true, ephemeral: true },
  }));
  await ctrl.resolveRelatedOperation(banners[0].record, { allowSelection: true });
  assert.deepEqual(retiredIds, ["side-temp"]);
  assert.equal(ctrl.selectBanners({ parentThreadId: "main" }).length, 0);

  // 分支 2 & 3：新建侧边等权限保存、冻结 model/reasoningEffort、带 warning 提示「侧边会话已创建。<warning>」
  let releasePerm;
  permissionGate = new Promise(resolve => {
    releasePerm = resolve;
  });
  mutateImpl = async (action, payload) => {
    mutates.push({ action, payload });
    return {
      ok: true,
      parentThreadId: "main",
      threadId: "side-created",
      thread: { id: "side-created", title: "新侧边", ephemeral: false },
      warning: "降级为默认深度",
    };
  };
  const createPromise = ctrl.runRelatedOperation("createSideThread");
  assert.equal(mutates.filter(m => m.action === "createSideThread").length, 0, "权限保存完成前不得发起 createSideThread");
  releasePerm(true);
  await createPromise;
  permissionGate = null;
  const createCall = mutates.find(m => m.action === "createSideThread");
  assert.deepEqual(createCall?.payload, { threadId: "main", model: "gpt-5.4", reasoningEffort: "high" });
  assert.equal(openedSides.length, 1);
  assert.deepEqual(notices.at(-1), { message: "侧边会话已创建。降级为默认深度", isError: true });

  // 分支 4：新建 502/断网保持非终态仅“查回执”；随后查回执 404 置终态锁定并展示“已核对，解除锁定”，解锁清除记录
  mutateImpl = async () => {
    throw Object.assign(new Error("Bad Gateway"), { code: 502, outcomeUnknown: true });
  };
  await ctrl.runRelatedOperation("createSideThread");
  banners = ctrl.selectBanners({ parentThreadId: "main" });
  assert.equal(banners.length, 1);
  assert.equal(banners[0].text, "正在确认侧边会话创建结果。");
  assert.equal(banners[0].clearButton, null, "普通 502 保持非终态，不得过早开放解除锁定");
  const createRec = banners[0].record;
  receipts.set(createRec.id, () => {
    throw Object.assign(new Error("Not Found"), { code: 404 });
  });
  await ctrl.resolveRelatedOperation(createRec, { allowSelection: true });
  banners = ctrl.selectBanners({ parentThreadId: "main" });
  assert.equal(banners[0].text, "未找到该侧边会话回执（服务可能已重启），请核对关联会话列表后解除锁定。");
  assert.equal(banners[0].clearButton?.label, "已核对，解除锁定");
  ctrl.clearTerminalUnknownRelatedOperation(createRec);
  assert.equal(ctrl.selectBanners({ parentThreadId: "main" }).length, 0);

  // 明确失败清除记录并提示「侧边会话操作未完成」
  mutateImpl = async () => {
    throw Object.assign(new Error("pending"), { code: 504, outcomeUnknown: true });
  };
  await ctrl.runRelatedOperation("createSideThread");
  const rec2 = ctrl.selectBanners({ parentThreadId: "main" })[0].record;
  receipts.set(rec2.id, () => ({ state: "failed", result: {} }));
  await ctrl.resolveRelatedOperation(rec2, { allowSelection: true });
  assert.deepEqual(notices.at(-1), { message: "侧边会话操作未完成", isError: true });
  assert.equal(ctrl.selectBanners({ parentThreadId: "main" }).length, 0);

  // ReaderController.createSideThread 透传冻结的 model 与 reasoningEffort
  const actionCalls = [];
  const rc = readerCtrlMod.createReaderController({
    transport: {
      request: async () => ({ ok: true, threadId: "main", sideThreads: [], subagents: [] }),
      action: async (name, payload, opts) => {
        actionCalls.push({ name, payload, opts });
        return { ok: true, parentThreadId: "main", threadId: "side-m", thread: { id: "side-m", title: "侧边 M" } };
      },
    },
    store: { authEpoch: 1, getState: () => ({ authEpoch: 1 }) },
  });
  await rc.createSideThread("main", { scopeKey: "thread:main", receiptId: "rid-1", model: "gpt-5.4", reasoningEffort: "medium" });
  assert.deepEqual(actionCalls[0]?.payload, { threadId: "main", model: "gpt-5.4", reasoningEffort: "medium" });
  rc.dispose();
  ctrl.dispose();
});

test("[LP-0611] 统一经 insertWorkspaceFileMentionFromMenu 插入行内 @path 芯片、目录判定、重复提示与手机全屏「已插入 @」", async () => {
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
  assert.equal(typeof auxMod.insertWorkspaceFileMentionFromMenu, "function", "必须导出 insertWorkspaceFileMentionFromMenu");

  // 1) 桌面文件树/变更列表右键：优先采用 capabilities.kind === "directory"（兼容变更列表 target.kind="change"），透传 projectId，不弹「已插入 @」
  const calls = [];
  const notices = [];
  const resDesktop = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/components",
    capabilities: { kind: "directory" },
    isDirectory: false,
    sourceProjectId: "proj-a",
    inMobileFullScreen: false,
    showMobileSuccessNotice: true,
    editorHandle: {
      insertFileMention: (payload, options) => {
        calls.push({ payload, options });
        return { ok: true, path: payload.path, isDir: payload.isDir, baseName: "components" };
      },
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(resDesktop?.ok, true);
  assert.deepEqual(calls[0], {
    payload: { path: "src/components", isDir: true, projectId: "proj-a" },
    options: { focus: true, expandApproval: true, silent: true },
  });
  assert.equal(notices.length, 0, "桌面非全屏插入成功不弹移动端「已插入 @」提示");

  // 2) 移动端全屏文件/变更页：focus=false / expandApproval=false，不抢焦，成功弹出「已插入 @<baseName>[/]」轻提示
  const resMobileFile = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/app.ts",
    isDirectory: false,
    inMobileFullScreen: true,
    showMobileSuccessNotice: true,
    editorHandle: {
      insertFileMention: (payload, options) => {
        calls.push({ payload, options });
        return { ok: true, path: payload.path, isDir: payload.isDir, baseName: "app.ts" };
      },
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(resMobileFile?.ok, true);
  assert.deepEqual(calls[1].options, { focus: false, expandApproval: false, silent: true });
  assert.deepEqual(notices.at(-1), { msg: "已插入 @app.ts", isError: false });

  const resMobileDir = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/components/",
    info: { isDirectory: true },
    inMobileFullScreen: true,
    showMobileSuccessNotice: true,
    editorHandle: {
      insertFileMention: (payload, options) => {
        calls.push({ payload, options });
        return { ok: true, path: payload.path, isDir: payload.isDir };
      },
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(resMobileDir?.ok, true);
  assert.deepEqual(notices.at(-1), { msg: "已插入 @components/", isError: false });

  // 3) 重复引用弹非错误轻提示（!res.duplicate === false）；其他失败弹错误提示（true）
  const resDup = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/app.ts",
    inMobileFullScreen: true,
    showMobileSuccessNotice: true,
    editorHandle: {
      insertFileMention: () => ({ ok: false, duplicate: true, error: "已引用该文件" }),
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(resDup?.ok, false);
  assert.deepEqual(notices.at(-1), { msg: "已引用该文件", isError: false });

  const resErr = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/app.ts",
    inMobileFullScreen: false,
    editorHandle: {
      insertFileMention: () => ({ ok: false, error: "只读模式不可编辑" }),
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(resErr?.ok, false);
  assert.deepEqual(notices.at(-1), { msg: "只读模式不可编辑", isError: true });

  // 4) 降级无 ProseMirror 句柄时写入草稿 fileMentions（不写 quotes），重复拦截提示，手机全屏成功同样提示「已插入 @」
  let draft = { fileMentions: [], quotes: [] };
  let expanded = 0;
  const fallbackRes1 = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "docs/readme.md",
    sourceProjectId: "proj-b",
    inMobileFullScreen: false,
    updateDraft: fn => {
      draft = fn(draft);
    },
    onExpandComposer: () => {
      expanded += 1;
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(fallbackRes1?.ok, true);
  assert.equal(draft.quotes.length, 0, "不得塞入顶部引用胶囊 quotes");
  assert.deepEqual(draft.fileMentions, [{ path: "docs/readme.md", isDir: false, projectId: "proj-b" }]);
  assert.equal(expanded, 1);

  const fallbackDup = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "docs/readme.md",
    sourceProjectId: "proj-b",
    inMobileFullScreen: true,
    showMobileSuccessNotice: true,
    updateDraft: fn => {
      draft = fn(draft);
    },
    showNotice: (msg, isError) => notices.push({ msg, isError }),
  });
  assert.equal(fallbackDup?.ok, false);
  assert.equal(fallbackDup?.duplicate, true);
  assert.deepEqual(notices.at(-1), { msg: "该文件已在输入框中引用", isError: false });

  // 5) 源码接线校验：handleQuoteReaderFileTarget / onQuoteFileMention / WorkspaceReader / MobileReaderOverlay
  const [auxSrc, rootSrc, readerSrc, mobileOverlaySrc] = await Promise.all([
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/MobileReaderOverlay.tsx"), "utf8"),
  ]);
  assert.match(
    auxSrc,
    /const handleQuoteReaderFileTarget = useCallback\([\s\S]{0,600}insertWorkspaceFileMentionFromMenu\(/,
    "handleQuoteReaderFileTarget 必须改走 insertWorkspaceFileMentionFromMenu 插入行内 @path",
  );
  assert.doesNotMatch(
    auxSrc,
    /const handleQuoteReaderFileTarget = useCallback\([\s\S]{0,500}kind:\s*"workspaceFile"/,
    "handleQuoteReaderFileTarget 不得再将文件树/变更右键引用塞入顶部 workspaceFile 胶囊",
  );
  assert.match(
    rootSrc,
    /onQuoteFileMention:\s*\(quotePath,\s*isDir,\s*sourceProjectId\)\s*=>\s*\{[\s\S]{0,400}insertWorkspaceFileMentionFromMenu\(/,
    "正文文件链接 onQuoteFileMention 必须复用 insertWorkspaceFileMentionFromMenu",
  );
  assert.match(readerSrc, /inMobileFullScreen:\s*isMobileScreenOpen/, "WorkspaceReader 须向 onQuoteFileTarget 透传 inMobileFullScreen");
  assert.match(mobileOverlaySrc, /inMobileFullScreen=\{open && !suspended\}/, "MobileReaderOverlay 须向 QuoteSelectionToolbar 透传 inMobileFullScreen");
});

test("[LP-0667] 手机和 Android 同步拒绝侧边/子智能体/新建等待桌面标签，桌面非法目标与自套不创建面板", async () => {
  // 搬运旧用例：temp/logic-parity/ref/scripts/workspace-tabs.test.mjs:1753「手机和 Android 拒绝侧边与子智能体标签，桌面非法目标不创建面板」
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  assert.equal(typeof readerCtrlMod.openDesktopSideThreadTab, "function", "必须导出 openDesktopSideThreadTab");
  assert.equal(typeof readerCtrlMod.openDesktopSubagentTab, "function", "必须导出 openDesktopSubagentTab");
  assert.equal(typeof readerCtrlMod.openDesktopSideCreationTab, "function", "必须导出 openDesktopSideCreationTab");

  // 1) 手机窄屏与 Android 容器（即使宽屏平板）同步返回 false / null，绝不创建面板标签也不展开面板
  for (const env of [
    { isMobileLayout: true, isAndroidContainer: false },
    { isMobileLayout: false, isAndroidContainer: true },
  ]) {
    const store = readerStoreMod.createReaderStore({ storage: null });
    const scopeKey = "thread:thread-a";
    assert.equal(readerCtrlMod.openDesktopSubagentTab({ store, scopeKey, parentThreadId: "thread-a", item: { id: "agent-a" }, ...env }), false);
    assert.equal(readerCtrlMod.openDesktopSideThreadTab({ store, scopeKey, parentThreadId: "thread-a", item: { threadId: "side-a" }, ...env }), false);
    assert.equal(readerCtrlMod.openDesktopSideCreationTab({ store, scopeKey, parentThreadId: "thread-a", requestId: "request-a", ...env }), null);
    assert.equal(store.getState().sessions[scopeKey]?.tabs.length ?? 0, 0);
    assert.notEqual(store.getState().sessions[scopeKey]?.open, true);
  }

  // 2) 桌面端非法目标（与主会话同 ID、越界路径）同步返回 false，不创建标签不展开面板
  const desktopStore = readerStoreMod.createReaderStore({ storage: null });
  const scopeKey = "thread:thread-a";
  assert.equal(
    readerCtrlMod.openDesktopSideThreadTab({
      store: desktopStore,
      scopeKey,
      parentThreadId: "thread-a",
      item: { threadId: "thread-a" },
      isMobileLayout: false,
      isAndroidContainer: false,
    }),
    false,
  );
  assert.equal(
    readerCtrlMod.openDesktopSideThreadTab({
      store: desktopStore,
      scopeKey,
      parentThreadId: "thread-a",
      item: { threadId: "../outside" },
      isMobileLayout: false,
      isAndroidContainer: false,
    }),
    false,
  );
  assert.equal(
    readerCtrlMod.openDesktopSubagentTab({
      store: desktopStore,
      scopeKey,
      parentThreadId: "thread-a",
      item: { id: "../outside" },
      isMobileLayout: false,
      isAndroidContainer: false,
    }),
    false,
  );
  assert.equal(desktopStore.getState().sessions[scopeKey]?.tabs.length ?? 0, 0);
  assert.notEqual(desktopStore.getState().sessions[scopeKey]?.open, true);

  // 3) 桌面端合法目标同步创建标签并打开面板
  assert.equal(
    readerCtrlMod.openDesktopSideThreadTab({
      store: desktopStore,
      scopeKey,
      parentThreadId: "thread-a",
      item: { threadId: "side-a", title: "侧边 A" },
      isMobileLayout: false,
      isAndroidContainer: false,
    }),
    true,
  );
  assert.equal(desktopStore.getState().sessions[scopeKey]?.tabs.length, 1);
  assert.equal(desktopStore.getState().sessions[scopeKey]?.open, true);

  // 4) 核对 WorkspaceRootApp 桌面端非法 ID 不得 fallthrough 到手机整页，Android 容器明确走整页
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /openDesktopSideThreadTab\(/, "WorkspaceRootApp openSideTab 须经 openDesktopSideThreadTab 守卫桌面分栏与非法 ID");
  assert.match(rootSrc, /openDesktopSideCreationTab\(/, "WorkspaceRootApp onShowSideCreation 须经 openDesktopSideCreationTab 守卫桌面等待标签");
});

test("[LP-0729] 手机/Android 会话菜单浏览器 FRP 校验、菜单失败提示「无法读取会话菜单」与后台任务可见性暂停/恢复", async () => {
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
  assert.equal(typeof readerCtrlMod.openSideMenuAndroidBrowser, "function", "必须导出 openSideMenuAndroidBrowser");

  // 1) C4-1074：未开启 FRP 时弹错误提示且不拉起 Android 浏览器；开启 FRP 时透传主/父会话 threadId
  const notices = [];
  const browserCalls = [];
  await readerCtrlMod.openSideMenuAndroidBrowser({
    routes: [{ name: "zrok" }],
    creating: false,
    selectedThreadId: "t-main",
    relatedSessionView: null,
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    openBrowser: async (url, opts) => {
      browserCalls.push({ url, opts });
    },
  });
  assert.deepEqual(notices.at(-1), { msg: "浏览器网络要求较高，需要在管理端开启FRP", isError: true });
  assert.equal(browserCalls.length, 0);

  await readerCtrlMod.openSideMenuAndroidBrowser({
    routes: [{ name: "FRP" }],
    creating: false,
    selectedThreadId: "t-side",
    relatedSessionView: { openedFromThreadId: "t-parent", parentThreadId: "t-parent" },
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    openBrowser: async (url, opts) => {
      browserCalls.push({ url, opts });
    },
  });
  assert.deepEqual(browserCalls.at(-1), { url: "", opts: { threadId: "t-parent" } });

  await readerCtrlMod.openSideMenuAndroidBrowser({
    routes: [{ name: "FRP" }],
    creating: true,
    selectedThreadId: "t-main",
    relatedSessionView: null,
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    openBrowser: async (url, opts) => {
      browserCalls.push({ url, opts });
    },
  });
  assert.deepEqual(browserCalls.at(-1), { url: "", opts: { threadId: "" } });

  // 2) C4-1075：无缓存刷新失败时不再弹全局错误 Toast，仅返回 loadErrorMessage 供菜单内展示
  const menuNotices = [];
  const store = readerStoreMod.createReaderStore({ storage: null });
  const failCtrl = readerCtrlMod.createReaderController({
    readerStore: store,
    onNotice: (msg, isError) => menuNotices.push({ msg, isError }),
    transport: {
      request: async () => {
        throw new Error("");
      },
      action: async () => ({}),
    },
  });
  const failSnap = await failCtrl.refreshRelatedSnapshot("t-1", { scopeKey: "thread:t-1", force: true, quiet: false });
  assert.deepEqual(menuNotices, [], "会话菜单无缓存读取失败不再弹全局错误 Toast");
  assert.equal(failSnap?.loadErrorMessage, "相关会话读取失败，请重新打开菜单");
  failCtrl.dispose();

  // 3) C8-0057：createBackgroundTaskWatcher 监听 visibilitychange，页面隐藏中止在途请求、恢复可见立即重查
  const prevDoc = globalThis.document;
  const listeners = new Map();
  let hidden = false;
  globalThis.document = {
    get hidden() {
      return hidden;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  let readCount = 0;
  let abortedCount = 0;
  let pendingResolve = null;
  try {
    const watcher = readerCtrlMod.createBackgroundTaskWatcher({
      reader: {
        readBackgroundTaskList: (_id, opts) => {
          readCount += 1;
          return new Promise((resolve, reject) => {
            pendingResolve = resolve;
            opts?.signal?.addEventListener("abort", () => {
              abortedCount += 1;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        },
      },
      getContext: () => ({ id: "t-bg", connected: true, poll: true, scope: '["local","t-bg",1]' }),
      onChange: () => {},
    });
    watcher.value();
    assert.equal(readCount, 1);
    hidden = true;
    listeners.get("visibilitychange")?.();
    assert.equal(abortedCount, 1, "页面隐藏时必须中止在途后台任务轮询");
    hidden = false;
    listeners.get("visibilitychange")?.();
    assert.equal(readCount, 2, "页面恢复可见时必须重新触发后台任务轮询");
    pendingResolve?.({ ok: true, threadId: "t-bg", supported: true, items: [] });
    watcher.dispose();
  } finally {
    globalThis.document = prevDoc;
  }

  // 4) 源码接线校验：WorkspaceRootApp 传入 sideSessionMenu.onOpenBrowser 且打开菜单时静默刷新（quiet: true）
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const sideMenuStart = rootSrc.indexOf("sideSessionMenu={{");
  const sideMenuEnd = rootSrc.indexOf("openIn=", sideMenuStart);
  assert.ok(sideMenuStart >= 0 && sideMenuEnd > sideMenuStart, "WorkspaceRootApp 必须声明 sideSessionMenu 属性块");
  const sideMenuBlock = rootSrc.slice(sideMenuStart, sideMenuEnd);
  assert.match(sideMenuBlock, /onOpenBrowser:/, "WorkspaceRootApp 必须向 sideSessionMenu 传入 onOpenBrowser");
  assert.match(rootSrc, /openSideMenuAndroidBrowser\(/, "WorkspaceRootApp 须经 openSideMenuAndroidBrowser 执行 FRP 校验与打开浏览器");
  assert.match(
    sideMenuBlock,
    /onOpenChange:\s*nextOpen\s*=>\s*\{[\s\S]{0,240}refreshSideMenuData\([^)]*quiet:\s*true/,
    "用户打开会话菜单时须使用 quiet: true 静默读取加载，不弹错误提示",
  );
});

test("[LP-0799] 新标签页 3×2 入口禁用态区分 hasThread/creating/relatedViewKind 与子智能体能力全部分支，并实时同步", async () => {
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const byId = cap => Object.fromEntries(readerCtrlMod.buildReaderLauncherActions(cap).map(item => [item.id, item.reason]));

  // 1) 新建会话页有项目无会话：changes/files 可用，subagents/records 提示「当前没有可查看的会话」（非「当前会话不支持子智能体」）
  const newChatReasons = byId({
    hasTarget: true,
    hasThread: false,
    creating: true,
    threadId: null,
    projectId: "proj-1",
    canCreateSide: false,
    subagentsEnabled: false,
    taskScopeSupported: false,
    connected: true,
  });
  assert.equal(newChatReasons.changes, "");
  assert.equal(newChatReasons.files, "");
  assert.equal(newChatReasons.side, "当前会话不可创建侧边会话");
  assert.equal(newChatReasons.subagents, "当前没有可查看的会话", "新建会话页 subagents 必须提示当前没有可查看的会话");
  assert.equal(newChatReasons.records, "当前没有可查看的会话");
  assert.equal(newChatReasons.terminal, "待接入");

  // 2) 无项目无会话：changes/files 提示「请先选择项目或会话」
  const emptyReasons = byId({ hasTarget: false, hasThread: false, creating: true, threadId: null, projectId: null });
  assert.equal(emptyReasons.changes, "请先选择项目或会话");
  assert.equal(emptyReasons.files, "请先选择项目或会话");

  // 3) 关联视图（relatedViewKind 非空）：subagents 提示「当前没有可查看的会话」
  const relatedReasons = byId({
    hasTarget: true,
    hasThread: true,
    creating: false,
    threadId: "t-1",
    relatedViewKind: "side",
    subagentsEnabled: true,
  });
  assert.equal(relatedReasons.subagents, "当前没有可查看的会话");

  // 4) 子智能体能力等待中 / 离线未知 / 读取失败未知 / 明确不支持 / 支持
  assert.equal(byId({ hasThread: true, threadId: "t-1", subagentsPending: true }).subagents, "正在读取会话能力");
  assert.equal(byId({ hasThread: true, threadId: "t-1", subagentsCapabilityUnknown: true, connected: false }).subagents, "当前离线，子智能体能力待核对");
  assert.equal(byId({ hasThread: true, threadId: "t-1", subagentsCapabilityUnknown: true, connected: true }).subagents, "会话读取失败，子智能体能力待核对");
  assert.equal(byId({ hasThread: true, threadId: "t-1", subagentsEnabled: false }).subagents, "当前会话不支持子智能体");
  assert.equal(byId({ hasThread: true, threadId: "t-1", subagentsEnabled: true, canCreateSide: true, taskScopeSupported: true }).subagents, "");

  // 5) 源码接线：ReaderTabContentDispatcher 优先实时 launcherCapabilities，WorkspaceRootApp 传齐全部字段
  const [dispatcherSrc, rootSrc] = await Promise.all([
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/ReaderTabContentDispatcher.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8"),
  ]);
  assert.match(
    dispatcherSrc,
    /<LauncherTabView\s+capabilities=\{launcherCapabilities\s*\?\?\s*tab\.launcherData\}/,
    "LauncherTabView 必须优先消费实时 launcherCapabilities，不被打开瞬间的静态 tab.launcherData 覆盖",
  );
  assert.match(
    rootSrc,
    /launcherCapabilities:[\s\S]{0,900}relatedViewKind[\s\S]{0,600}subagentsPending[\s\S]{0,200}subagentsCapabilityUnknown/,
    "WorkspaceRootApp 必须向 launcherCapabilities 补传 relatedViewKind/subagentsPending/subagentsCapabilityUnknown",
  );
});

test("[LP-0608] Android 空路径派发 elves-open-local-file 提示「当前会话没有可用的工作区文件」", async () => {
  const localMod = await loadLpSsrModule("/src/workspace/localFileMenuController.tsx");
  const notices = [];
  const prevWin = globalThis.window;
  const listeners = new Map();
  globalThis.window = {
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: t => listeners.delete(t),
  };
  try {
    const dispose = localMod.installLocalFileOpenListener({
      isAndroidContainer: () => true,
      getSelectedThreadId: () => "t-608",
      getSelectedProjectId: () => null,
      isCreating: () => false,
      request: async () => ({ ok: true }),
      onNotice: msg => notices.push(msg),
    });
    listeners.get("elves-open-local-file")?.({ detail: { path: "", threadId: "t-608" } });
    await Promise.resolve();
    dispose();
  } finally {
    globalThis.window = prevWin;
  }
  assert.ok(notices.includes("当前会话没有可用的工作区文件"), `空路径应提示工作区文件不可用，实际: ${JSON.stringify(notices)}`);
});

test("[LP-0186/0304/0767/0821] 文件树右键菜单 8 项顺序、目录路径复制与异步打开方式重试", async () => {
  const menuMod = await loadLpSsrModule("/src/workspace/reader/ReaderFileContextMenu.tsx");
  const htmlItems = menuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "docs/guide.html", size: 1024 },
    isDesktopClient: true,
    allowHtmlPreview: true,
    resolveAbsolutePath: t => `E:\\code\\junes\\test\\${t.path}`,
    onOpenInRightTab: () => {},
    onOpenHtmlPreview: () => {},
    onOpenIndependentWindow: () => {},
    onOpenBrowser: () => {},
    onRevealInFolder: () => {},
    onOpenInApp: () => {},
    onQuoteTarget: () => {},
    copyText: () => {},
  });
  assert.deepEqual(
    htmlItems.map(i => i.label),
    ["打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "引用此文件到输入框", "复制路径", "复制相对路径"],
  );
  assert.deepEqual(
    htmlItems.filter(i => i.separatorBefore).map(i => i.label),
    ["复制路径"],
  );
  const dirItems = menuMod.buildReaderFileContextMenuItems({
    target: { kind: "directory", path: "src" },
    isDesktopClient: true,
    resolveAbsolutePath: t => `E:\\code\\junes\\test\\${t.path}`,
    onQuoteTarget: () => {},
    copyText: () => {},
  });
  assert.ok(dirItems.some(i => i.label === "引用此目录到输入框") && dirItems.some(i => i.label === "复制路径") && !dirItems.some(i => i.label === "打开文件"));
  let retried = 0;
  const errItems = menuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "src/fail.ts" },
    isDesktopClient: true,
    onOpenInApp: () => {},
    onRetryOpenInApps: () => {
      retried += 1;
    },
    openInAppsEntry: { status: "error", targets: [], errorMessage: "模拟读取异常" },
    copyText: () => {},
  });
  const retryEntry = errItems.find(i => i.id === "open-in-apps")?.submenu?.[0];
  assert.equal(retryEntry?.label, "重新加载打开方式");
  assert.equal(retryEntry?.keepOpen, true);
  assert.notEqual(retryEntry?.disabled, true);
  retryEntry?.onSelect?.();
  assert.equal(retried, 1);
  const missingItems = menuMod.buildReaderFileContextMenuItems({
    target: { kind: "file", path: "src/missing.ts" },
    isDesktopClient: true,
    onOpenInApp: () => {},
    openInAppsEntry: { status: "error", targets: [], errorMessage: "文件不存在或已删除" },
    copyText: () => {},
  });
  const missingEntry = missingItems.find(i => i.id === "open-in-apps")?.submenu?.[0];
  assert.equal(missingEntry?.label, "文件不存在或已删除");
  assert.equal(missingEntry?.disabled, true);
});

test("回归：工作区级 pathsOwnerKey 归一化隔离、切会话不误杀在途探活批次、同工作区零重探与侧边共享控制器不覆盖全局", async () => {
  const settledCacheMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/settledSnapshotCache.ts");
  const baseMod = await loadLocalFileMenuExports();
  const resolveKey = baseMod.resolveWorkspacePathsExistOwnerKey;

  // 1) Windows 盘符/斜杠/末尾斜杠/扩展前缀归一化，空 cwd 返回 null，跨目录/WSL/authEpoch 严格隔离
  assert.equal(resolveKey({ authEpoch: 1, workspaceCwd: "" }), null);
  assert.equal(resolveKey({ authEpoch: 1, workspaceCwd: "   " }), null);
  assert.equal(resolveKey({ authEpoch: 1, workspaceCwd: null }), null);
  const winCanonical = resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo" });
  assert.equal(resolveKey({ authEpoch: 2, workspaceCwd: "e:\\repo\\" }), winCanonical);
  assert.equal(resolveKey({ authEpoch: 2, workspaceCwd: "\\\\?\\E:\\repo\\" }), winCanonical);
  assert.equal(resolveKey({ authEpoch: 2, workspaceCwd: "c:\\" }), resolveKey({ authEpoch: 2, workspaceCwd: "C:/" }));
  assert.equal(resolveKey({ authEpoch: 2, workspaceCwd: "/home/dev/repo/" }), resolveKey({ authEpoch: 2, workspaceCwd: "/home/dev/repo" }));
  assert.equal(resolveKey({ authEpoch: 2, workspaceCwd: "/" }), resolveKey({ authEpoch: 2, workspaceCwd: "///" }));
  assert.notEqual(resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo" }), resolveKey({ authEpoch: 3, workspaceCwd: "E:/repo" }));
  assert.notEqual(resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo" }), resolveKey({ authEpoch: 2, workspaceCwd: "E:/other" }));
  assert.notEqual(
    resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo", workspaceLinuxCwd: "/mnt/e/repo", wslDistribution: "Ubuntu" }),
    resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo", workspaceLinuxCwd: "/mnt/e/repo", wslDistribution: "Debian" }),
  );
  assert.notEqual(
    resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo", workspaceLinuxCwd: "/home/a/repo", wslDistribution: "Ubuntu" }),
    resolveKey({ authEpoch: 2, workspaceCwd: "E:/repo", workspaceLinuxCwd: "/home/b/repo", wslDistribution: "Ubuntu" }),
  );

  // 2) 最小可控 React Hooks 运行器：验证切 scopeKey 不误杀同轮在途探活、同工作区零重探、workspace/changed 双向刷新与 authEpoch 失效
  const createHookHost = () => {
    const refs = [];
    const effects = [];
    let refCursor = 0;
    let effectCursor = 0;
    const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    return {
      hooks: {
        useRef: init => {
          const i = refCursor++;
          if (!(i in refs)) refs[i] = { current: init };
          return refs[i];
        },
        useCallback: fn => fn,
        useEffect: (fn, deps) => {
          const i = effectCursor++;
          const prev = effects[i];
          if (!prev || !depsEqual(prev.deps, deps)) {
            effects[i] = { fn, deps, cleanup: prev?.cleanup ?? null, dirty: true };
          }
        },
      },
      render: fn => {
        refCursor = 0;
        effectCursor = 0;
        const result = fn();
        for (const eff of effects) {
          if (eff?.dirty) {
            eff.cleanup?.();
            eff.cleanup = eff.fn() ?? null;
            eff.dirty = false;
          }
        }
        return result;
      },
      unmount: () => {
        for (const eff of effects) {
          eff?.cleanup?.();
          if (eff) eff.cleanup = null;
        }
      },
    };
  };

  const mainHost = createHookHost();
  const sideHost = createHookHost();
  const sharedMod = await loadLocalFileMenuExports({
    useRef: v => (activeHookHost ?? mainHost).hooks.useRef(v),
    useCallback: fn => fn,
    useEffect: (fn, deps) => (activeHookHost ?? mainHost).hooks.useEffect(fn, deps),
  });
  var activeHookHost = mainHost;

  const existingFiles = new Set(["apps/elves-manager/src-tauri/build.rs"]);
  const probeRequests = [];
  const transport = {
    request: async (endpoint, init) => {
      if (endpoint === "/api/workspace/paths-exist") {
        probeRequests.push(init.body);
        const results = {};
        const kinds = {};
        for (const p of init.body.paths) {
          const exists = existingFiles.has(p);
          results[p] = exists;
          if (exists) kinds[p] = "file";
        }
        return { ok: true, results, kinds };
      }
      return { ok: true };
    },
  };
  const noopReader = { loadOpenInTargets: async () => ({ targets: [], root: "" }), openInApplication: async () => {} };
  const makeMenuParams = overrides => ({
    scopeKey: "thread:t-1",
    authEpoch: 1,
    readerIdentity: { scopeKey: "thread:t-1", threadId: "t-1" },
    workspaceCwd: "E:/repo",
    isDesktopClient: true,
    isAndroidContainer: false,
    workspaceOpenIn: false,
    workspacePathsExist: true,
    readOnly: false,
    creating: false,
    selectedThreadId: "t-1",
    selectedProjectId: null,
    transport,
    reader: noopReader,
    onOpenFile: () => {},
    onQuoteFileMention: () => {},
    onCopyText: () => {},
    onShowNotice: () => {},
    ...overrides,
  });

  // 2a) 主宿主渲染 t-1 并入队探活批次，在同一微任务内切换 scopeKey 到同工作区 t-2：在途批次不得被误杀
  activeHookHost = mainHost;
  const menuT1 = mainHost.render(() => sharedMod.useLocalFileContextMenu(makeMenuParams({ scopeKey: "thread:t-1", selectedThreadId: "t-1" })));
  const pendingProbe = menuT1.probePaths(["apps/elves-manager/src-tauri/build.rs", "docs/later-created.md"]);
  // 切换会话（父级 useEffect([scopeKey]) 执行）
  const menuT2 = mainHost.render(() =>
    sharedMod.useLocalFileContextMenu(
      makeMenuParams({
        scopeKey: "thread:t-2",
        selectedThreadId: "t-2",
        readerIdentity: { scopeKey: "thread:t-2", threadId: "t-2" },
        workspaceCwd: "e:\\repo\\",
      }),
    ),
  );
  assert.equal(menuT2.pathsOwnerKey, menuT1.pathsOwnerKey, "同工作区跨会话路径作用域键必须一致");
  const probeRes = await pendingProbe;
  assert.equal(probeRes?.get("apps/elves-manager/src-tauri/build.rs"), true, "切会话不得误杀同轮已入队的探活批次");
  assert.equal(probeRes?.get("docs/later-created.md"), false);
  assert.equal(probeRequests.length, 1);

  // 2b) 切回 t-1 与留在 t-2 均同步命中 peekPathExists 且零重复请求
  assert.equal(menuT2.peekPathExists("apps/elves-manager/src-tauri/build.rs"), true);
  assert.equal(menuT2.peekPathExists("docs/later-created.md"), false);
  const menuT1Again = mainHost.render(() => sharedMod.useLocalFileContextMenu(makeMenuParams({ scopeKey: "thread:t-1", selectedThreadId: "t-1" })));
  assert.equal(menuT1Again.peekPathExists("apps/elves-manager/src-tauri/build.rs"), true);
  assert.deepEqual((await menuT1Again.probePaths(["apps/elves-manager/src-tauri/build.rs"]))?.get("apps/elves-manager/src-tauri/build.rs"), true);
  assert.equal(probeRequests.length, 1, "同工作区切回已打开会话不得重复请求 /api/workspace/paths-exist");

  // 2c) 侧边面板（skipGlobalOpenListener: true）共享主宿主控制器，卸载时不破坏全局实例
  activeHookHost = sideHost;
  const sideMenu = sideHost.render(() =>
    sharedMod.useLocalFileContextMenu(
      makeMenuParams({
        scopeKey: "thread:t-1",
        selectedThreadId: "side-9",
        parentThreadId: "t-1",
        viewKind: "side",
        skipGlobalOpenListener: true,
      }),
    ),
  );
  assert.equal(sideMenu.peekPathExists("apps/elves-manager/src-tauri/build.rs"), true, "同 transport 侧边面板应直接共享主宿主路径缓存");
  sideHost.unmount();
  assert.equal(
    sharedMod.peekVerifiedFilePath(menuT1.pathsOwnerKey, "apps/elves-manager/src-tauri/build.rs"),
    true,
    "侧边面板卸载不得清空或覆盖主宿主全局 activePathsExistController",
  );

  // 2d) workspace/changed 触发 invalidateWorkspacePathsExist()：新建文件从 missing -> true，已删文件从 true -> missing
  const epochBeforeInvalidate = settledCacheMod.getSettledMarkdownPathsEpoch();
  existingFiles.add("docs/later-created.md");
  existingFiles.delete("apps/elves-manager/src-tauri/build.rs");
  sharedMod.invalidateWorkspacePathsExist();
  assert.ok(settledCacheMod.getSettledMarkdownPathsEpoch() > epochBeforeInvalidate, "invalidate 必须推进 settledMarkdownPathsEpoch");
  assert.equal(menuT1Again.peekPathExists("apps/elves-manager/src-tauri/build.rs"), null);
  assert.equal(menuT1Again.peekPathExists("docs/later-created.md"), null);
  const refreshed = await menuT1Again.probePaths(["apps/elves-manager/src-tauri/build.rs", "docs/later-created.md"]);
  assert.equal(refreshed?.get("apps/elves-manager/src-tauri/build.rs"), false, "已删文件在 workspace/changed 后必须退回 false");
  assert.equal(refreshed?.get("docs/later-created.md"), true, "新建文件在 workspace/changed 后必须刷新为 true");

  // 2e) authEpoch 变更清空路径缓存并推进代次
  activeHookHost = mainHost;
  const epochBeforeAuth = settledCacheMod.getSettledMarkdownPathsEpoch();
  const menuAuth2 = mainHost.render(() => sharedMod.useLocalFileContextMenu(makeMenuParams({ scopeKey: "thread:t-1", selectedThreadId: "t-1", authEpoch: 2 })));
  assert.ok(settledCacheMod.getSettledMarkdownPathsEpoch() > epochBeforeAuth, "authEpoch 变更必须失效路径缓存");
  assert.equal(menuAuth2.peekPathExists("docs/later-created.md"), null);
  mainHost.unmount();
  assert.equal(sharedMod.supportsWorkspacePathsExist(), false, "主宿主卸载后应释放全局 activePathsExistController");
});

test("UI-050: FORBID_TAGS 保持禁用 <svg> 安全防线、直出文件芯片同步前置文档图标，以及 resolvePendingFileReferencesInRoot 的 onSettled(settledCount) 与 isDisposed 契约", async () => {
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const { bindLocalFileReferences, createImplicitFileRefResolveOptions, resolvePendingFileReferencesInRoot } = markdownMod;

  // 1) DOMPurify FORBID_TAGS 必须继续禁用 <svg>，恶意 <svg onload=...> 被剥离，且已确认存在路径直出的 a.message-file-reference 不内联 <svg>、由 bindLocalFileReferences 同步前置 .ui-icon[data-icon="document"]
  const capturedConfigs = [];
  const { markdown, DOMPurify } = createTestMarkdownRenderer({
    onSanitize: (_html, config) => {
      if (config && Array.isArray(config.FORBID_TAGS)) capturedConfigs.push(config);
    },
  });
  const renderedHtml = markdown('恶意载荷 <svg onload="alert(1)"><path d="M0 0"/></svg> 与已确认路径 `assets/harness/resource-revision.txt`', [], {
    userMessage: false,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: candidate => (candidate === "assets/harness/resource-revision.txt" ? true : null),
  });
  assert.ok(capturedConfigs.length >= 1, "渲染必须经过 DOMPurify.sanitize");
  for (const cfg of capturedConfigs) {
    assert.ok(cfg.FORBID_TAGS.includes("svg"), "UI-050 安全红线：DOMPurify FORBID_TAGS 必须继续包含 svg");
  }
  assert.doesNotMatch(renderedHtml, /<svg\b|<[^>]*\bonload\s*=/i, "Markdown 输出严禁包含未转义 <svg> 或可执行 onload 属性");
  if (typeof DOMPurify?.sanitize === "function") {
    const sanitizedSvg = DOMPurify.sanitize('<svg onload="alert(1)"><path d="M0 0"/></svg>', capturedConfigs[0]);
    assert.doesNotMatch(sanitizedSvg, /<svg\b|onload=/i, "原生恶意 <svg onload=...> 必须被 DOMPurify 彻底剥离");
  }
  assert.match(
    renderedHtml,
    /<a class="local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code" href="#project-file" data-local-file-path="assets\/harness\/resource-revision\.txt" title="assets\/harness\/resource-revision\.txt"><span class="message-file-label">assets\/harness\/resource-revision\.txt<\/span><\/a>/,
    "命中存在缓存的隐式代码路径必须直出标准 a.message-file-reference 结构",
  );

  const prevDoc = globalThis.document;
  globalThis.document = createMiniDocumentMock();
  try {
    const directLink = createMockLocalFileLink("assets/harness/resource-revision.txt", {
      messageFile: true,
      labelText: "assets/harness/resource-revision.txt",
    });
    bindLocalFileReferences({ querySelectorAll: () => [directLink] });
    assert.equal(directLink.children[0]?.dataset?.icon, "document", "bindLocalFileReferences 必须同步前置 .ui-icon[data-icon='document']");
    assert.equal(directLink.children[0]?.children[0]?.tagName, "SVG", "前置文档图标内部应由 DOM API 构建 SVG 节点");

    // 2) resolvePendingFileReferencesInRoot 在同步命中、异步命中、零定态与卸载态（isDisposed）下的 onSettled(settledCount) 契约
    const makePendingCodeHost = paths => {
      const items = paths.map(filePath => {
        const el = globalThis.document.createElement("code");
        el.tagName = "CODE";
        el.className = "pending-file-reference";
        el.isConnected = true;
        el.parentNode = {};
        el.dataset = { pendingFilePath: filePath };
        el.textContent = filePath;
        const removedAttrs = new Set();
        el.hasAttribute = name => name === "data-pending-file-path" && !removedAttrs.has(name);
        el.removeAttribute = name => {
          removedAttrs.add(name);
          if (name === "data-pending-file-path") delete el.dataset.pendingFilePath;
        };
        el.classList = {
          length: 1,
          remove(cls) {
            if (cls === "pending-file-reference") this.length = 0;
          },
          contains(cls) {
            return cls === "pending-file-reference" && this.length > 0;
          },
        };
        el.closest = () => null;
        el.replacedWith = null;
        el.replaceWith = nextNode => {
          el.replacedWith = nextNode;
          el.isConnected = false;
        };
        return el;
      });
      const root = {
        items,
        querySelector: sel => (sel === "[data-pending-file-path]" ? (items.find(it => it.hasAttribute("data-pending-file-path")) ?? null) : null),
        querySelectorAll: sel => (sel === "[data-pending-file-path]" ? items.filter(it => it.hasAttribute("data-pending-file-path")) : []),
      };
      return root;
    };

    // 2a) 同步缓存直定（1 存在 + 1 不存在 => settledCount === 2，同步传入真实正整数 2）
    const syncCounts = [];
    const syncRoot = makePendingCodeHost(["assets/harness/resource-revision.txt", "src/non-existent.ts"]);
    const syncTotal = await resolvePendingFileReferencesInRoot(
      syncRoot,
      createImplicitFileRefResolveOptions(
        {
          canVerifyPaths: () => true,
          peekPathExists: p => (p === "assets/harness/resource-revision.txt" ? true : false),
        },
        {
          onSettled: count => syncCounts.push(count),
        },
      ),
    );
    assert.equal(syncTotal, 2);
    assert.deepEqual(syncCounts, [2], "同步定态命中必须向 onSettled 传入真实正整数 settledCount");
    assert.equal(syncRoot.items[0].replacedWith?.children[0]?.dataset?.icon, "document", "同步定态升级后的 <a> 须带前置文档图标");

    // 2b) 零定态（缓存返回 null 且异步探活返回空 Map => settledCount === 0，绝不误触发 onSettled）
    const zeroCounts = [];
    const zeroRoot = makePendingCodeHost(["assets/harness/resource-revision.txt"]);
    const zeroTotal = await resolvePendingFileReferencesInRoot(
      zeroRoot,
      createImplicitFileRefResolveOptions(
        {
          canVerifyPaths: () => true,
          peekPathExists: () => null,
          probePaths: async () => new Map(),
        },
        {
          onSettled: count => zeroCounts.push(count),
        },
      ),
    );
    assert.equal(zeroTotal, 0);
    assert.deepEqual(zeroCounts, [], "settledCount === 0 时绝不得误触发 onSettled");

    // 2c) 混合同步（1）+ 异步（2）定态：分别触发 onSettled(1) 与 onSettled(2)
    const mixedCounts = [];
    const mixedRoot = makePendingCodeHost(["src/cached.ts", "src/async-ok.ts", "src/async-missing.ts"]);
    const mixedTotal = await resolvePendingFileReferencesInRoot(
      mixedRoot,
      createImplicitFileRefResolveOptions(
        {
          canVerifyPaths: () => true,
          peekPathExists: p => (p === "src/cached.ts" ? true : null),
          probePaths: async paths => new Map(paths.map(p => [p, p === "src/async-ok.ts"])),
        },
        {
          onSettled: count => mixedCounts.push(count),
        },
      ),
    );
    assert.equal(mixedTotal, 3);
    assert.deepEqual(mixedCounts, [1, 2], "同步与异步定态分支须分别传入各自真实定态正整数");

    // 2d) 异步探活在途组件卸载（isDisposed() === true，且无 ownerKey）：返回后不得改写节点或误触发 onSettled
    let disposed = false;
    let releaseProbe;
    const disposedCounts = [];
    const disposedRoot = makePendingCodeHost(["assets/harness/resource-revision.txt"]);
    const pendingTask = resolvePendingFileReferencesInRoot(
      disposedRoot,
      createImplicitFileRefResolveOptions(
        {
          canVerifyPaths: () => true,
          peekPathExists: () => null,
          probePaths: () =>
            new Promise(resolve => {
              releaseProbe = resolve;
            }),
        },
        {
          isDisposed: () => disposed,
          onSettled: count => disposedCounts.push(count),
        },
      ),
    );
    disposed = true;
    releaseProbe(new Map([["assets/harness/resource-revision.txt", true]]));
    const disposedTotal = await pendingTask;
    assert.equal(disposedTotal, 0);
    assert.deepEqual(disposedCounts, [], "isDisposed 为 true 后异步返回不得误回调 onSettled");
    assert.equal(disposedRoot.items[0].replacedWith, null, "isDisposed 为 true 后不得继续改写已卸载 DOM");

    // 2e) 冷启 ws.onopen/workspace/changed 在途递增 pathsEpoch 导致首批返回空 Map 时受控单次补探自愈，普通网络失败（epoch 不变）绝不重试
    const settledCacheMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/settledSnapshotCache.ts");
    let epochRetryCalls = 0;
    const epochRoot = makePendingCodeHost(["assets/harness/resource-revision.txt"]);
    const epochSettled = await resolvePendingFileReferencesInRoot(
      epochRoot,
      createImplicitFileRefResolveOptions({
        canVerifyPaths: () => true,
        peekPathExists: () => null,
        probePaths: async () => {
          epochRetryCalls += 1;
          if (epochRetryCalls === 1) {
            settledCacheMod.bumpSettledMarkdownPathsEpoch();
            return new Map();
          }
          return new Map([["assets/harness/resource-revision.txt", true]]);
        },
      }),
    );
    assert.equal(epochRetryCalls, 2, "pathsEpoch 在途递增导致空返回时须受控补探 1 次");
    assert.equal(epochSettled, 1, "受控补探 1 次后应成功升级原位节点");

    let netFailCalls = 0;
    const netFailRoot = makePendingCodeHost(["assets/harness/resource-revision.txt"]);
    const netFailSettled = await resolvePendingFileReferencesInRoot(
      netFailRoot,
      createImplicitFileRefResolveOptions({
        canVerifyPaths: () => true,
        peekPathExists: () => null,
        probePaths: async () => {
          netFailCalls += 1;
          return new Map();
        },
      }),
    );
    assert.equal(netFailCalls, 1, "普通网络失败（pathsEpoch 未变化）严禁重试");
    assert.equal(netFailSettled, 0);

    // 2f) 双桶并发（@mention 与普通隐式路径）：一桶先定态、另一桶遇 pathsEpoch 推进返回空 Map 时仍须对残留桶单次补探（F4）
    const dualRoot = makePendingCodeHost(["docs/mention.md", "assets/harness/resource-revision.txt"]);
    dualRoot.items[0].dataset.pendingFileMention = "true";
    let ordinaryProbeRound = 0;
    const dualSettled = await resolvePendingFileReferencesInRoot(
      dualRoot,
      createImplicitFileRefResolveOptions({
        canVerifyPaths: () => true,
        peekPathExists: () => null,
        probePaths: async (paths, opts) => {
          if (opts?.includeKinds) {
            return new Map(paths.map(p => [p, { exists: true, kind: "file" }]));
          }
          ordinaryProbeRound += 1;
          if (ordinaryProbeRound === 1) {
            settledCacheMod.bumpSettledMarkdownPathsEpoch();
            return new Map();
          }
          return new Map(paths.map(p => [p, true]));
        },
      }),
    );
    assert.equal(ordinaryProbeRound, 2, "F4: 双桶并发一桶成功另一桶被 pathsEpoch 作废时仍须对残留普通桶补探 1 次");
    assert.equal(dualSettled, 2, "F4: 双桶补探完成后两项均须定态升级");
  } finally {
    globalThis.document = prevDoc;
  }
});
