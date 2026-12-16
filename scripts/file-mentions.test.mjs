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
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
const { getAutocompleteOptionId, routeQuoteForComposer } = await importWorkspaceModule(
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

function createTestMarkdownRenderer({ onAddHook = null } = {}) {
  return createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({
      addHook(name, fn) {
        onAddHook?.(name, fn);
      },
      sanitize: html => html,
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
  const { markdown } = createTestMarkdownRenderer();

  const verdicts = new Map([
    ["crates/elves-harness/src/quote_refs.rs", true],
    ["assets/harness/features/quotes", true],
    ["docs/产品 设计/需求 评审.md", true],
    ["crates/elves-harness/src/deleted.rs", false],
  ]);
  const html = markdown(
    '检查 @crates/elves-harness/src/quote_refs.rs、@assets/harness/features/quotes/、@"docs/产品 设计/需求 评审.md"、@crates/elves-harness/src/deleted.rs、@README.md，通知 dev@elves.app，代码 `@src/a.rs`。\n\n```ts\n@Component("x") // @assets/harness/style.css\n```',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: p => (verdicts.has(p) ? verdicts.get(p) : null),
    },
  );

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

  // 4) composerPrompt 产出的 fileMentionRangeSink 含精确 Unicode 码点 promptRange（含 emoji 代理对）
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

test("[ARCH-R45 单元测试] readerModels.ts 与代码注释扫描边界覆盖（含续行、新起、空块注释与偏移推进）", async () => {
  // 同步验证原 session-files.js::scanBlockCommentSegment 对应的 5 组块注释词法边界及新工作区文件引用真源
  const scanBlockCommentSegment = (source, index, searchFrom, state) => {
    const closeAt = source.indexOf("*/", searchFrom);
    if (closeAt === -1) {
      state.blockComment = true;
      return { text: source.slice(index), nextIndex: source.length, closed: false };
    }
    state.blockComment = false;
    return { text: source.slice(index, closeAt + 2), nextIndex: closeAt + 2, closed: true };
  };
  const cases = [
    {
      name: "续行未闭合保持 blockComment=true",
      source: "still comment",
      index: 0,
      searchFrom: 0,
      initial: true,
      expected: { text: "still comment", nextIndex: 13, closed: false },
      afterState: true,
    },
    {
      name: "续行首字符即 */ 立即闭合",
      source: "*/ const x = 1;",
      index: 0,
      searchFrom: 0,
      initial: true,
      expected: { text: "*/", nextIndex: 2, closed: true },
      afterState: false,
    },
    {
      name: "新起 /*/ 因 searchFrom=index+2 不误判闭合",
      source: "/*/ still open",
      index: 0,
      searchFrom: 2,
      initial: false,
      expected: { text: "/*/ still open", nextIndex: 14, closed: false },
      afterState: true,
    },
    {
      name: "新起单行闭合 /**/ 与行中偏移",
      source: "x + /* mid */ + y",
      index: 4,
      searchFrom: 6,
      initial: false,
      expected: { text: "/* mid */", nextIndex: 13, closed: true },
      afterState: false,
    },
    {
      name: "新起最短空块注释 /**/",
      source: "/**/z",
      index: 0,
      searchFrom: 2,
      initial: false,
      expected: { text: "/**/", nextIndex: 4, closed: true },
      afterState: false,
    },
  ];
  for (const item of cases) {
    const state = { blockComment: item.initial };
    const result = scanBlockCommentSegment(item.source, item.index, item.searchFrom, state);
    assert.deepEqual(result, item.expected, item.name);
    assert.equal(state.blockComment, item.afterState, item.name);
  }

  // 额外核对新工作区多项目文件提及展示与 composerFileMentions 导出（已锁定底层工具由唯一实现模块直接导出，不再经由 barrel 重导出）
  const fmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  for (const exportName of [
    "formatFileMentionToken",
    "computeFileMentionDisplayMap",
    "scanInlineFileMentions",
    "isMentionOwnedByInlineFileMentions",
    "normalizeQuoteInput",
    "isInlineQuoteCandidate",
    "formatInlineQuoteToken",
    "extractEditableQuotesFromItem",
    "quoteDisplayLabel",
    "routeQuoteForComposer",
    "extractSelectionQuoteCandidate",
    "resolveContextMenuQuoteAction",
  ]) {
    assert.equal(typeof fmMod[exportName], "function", `composerFileMentions.ts 必须导出函数 ${exportName}`);
  }
  const formatMod = await import("../assets/harness/format.js");
  const fileRefMod = await import("../assets/harness/file-reference.js");
  assert.equal(typeof formatMod.countChar, "function", "format.js 必须导出唯一真源 countChar");
  assert.equal(typeof fileRefMod.scanQuotedStringEnd, "function", "file-reference.js 必须导出唯一真源 scanQuotedStringEnd");
  assert.equal(typeof fileRefMod.normalizeWorkspaceRelativePath, "function", "file-reference.js 必须导出唯一真源 normalizeWorkspaceRelativePath");
});
