// 行内 @ 工作区文件/目录提及（方案 A1 青绿无底框，编辑区与气泡 100% 同款）专项单元测试：
// 1. 纯规则模块：格式化（含空格/目录）、提取（跳过代码块/行内代码/邮箱/非法路径/32 项上限）、同名消歧、Codex Mention 去重与 4 键草稿序列化；
// 2. 触发与粘贴：readAtQuery 防邮箱误触与引号含空格支持、parsePastedFileMentionsFromHtml；
// 3. 序列化与队列展示：composerPrompt 原位混排 Skill + @文件；
// 4. 气泡渲染与 DOMPurify：三态渲染（存在/不存在/待探测）、防误伤邮箱/行内代码/代码块、安全属性过滤；
// 5. 主题对比度：--file-mention-text 在浅/深色主题下对编辑区与用户气泡均 >= 4.5:1；
// 6. 6 处 /api/workspace/mention-search 端点同步契约。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  extractInlineFileMentionPaths,
  formatFileMentionToken,
  isMentionOwnedByInlineFileMentions,
  normalizeFileMentionPath,
  parseFileMentionPath,
  sameFileMentionsList,
  serializeFileMentionDraftEntry
} from "../assets/harness/features/composer/file-mentions.js";
import {
  parsePastedFileMentionsFromHtml,
  readAtQuery
} from "../assets/harness/features/composer/composer-rules.js";
import { createMarkdownRenderer } from "../assets/harness/markdown-renderer.js";
import { appearanceContrastRatio, appearanceThemeColors, mixColor } from "../assets/harness/features/appearance/theme.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetRoot = path.join(rootDir, "assets/harness");

// 复用型 ESM 夹具：真实加载 prompt-editor.js 与 input-content.js（及其内部真实的 file-mentions / quotes/model / skill-path），
// 仅 Mock ProseMirror 与主面板/UI 边界依赖，彻底替代源码切片与 node:vm。
function withComposerPromptModules(fn) {
  return withHarnessMocks(
    {
      "vendor/prosemirror.esm.js": { TextSelection: {}, closeHistory() {} },
      "platform.js": { isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: () => "" },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => false,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneAttachments: () => [],
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({ selectedSkills: [] }),
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getPageLeaving: () => false, session: null },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing() {} },
      "features/composer/skill-catalog.js": { setSelectedSkills() {} },
      "features/goal/state.js": { setSelectedGoal() {} },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt() {} },
      "features/session/capabilities.js": { privateInputScope: () => "scope" },
      "features/composer/prosemirror-prompt.js": {
        buildDocFromParts() {}, buildPlainTextSlice() {}, clampInlinePos: (_d, p) => p,
        createFileMentionChipElement() {}, createInlineQuoteChipElement() {}, createSkillChipElement() {},
        destroyProseMirrorPrompt() {}, docToPlainText: () => "", docTokenPlacements: () => [],
        extractStateFromDoc: () => ({}), getPromptPmView: () => null,
        insertPmFileMentionAtCaret() {}, insertPmFileMentionAtRange() {}, insertPmGoalAtSlash() {},
        insertPmInlineQuoteAtCaret() {}, insertPmInlineQuoteAtRange() {}, insertPmSkillAtSlash() {},
        mountProseMirrorPrompt() {}, pastePmCodexSkills() {}, pastePmInlineMentions() {},
        plainOffsetToPmPos: (_d, p) => p, pmFileMentionNodeKey: () => "", pmInlineQuoteNodeKey: () => "",
        pmPosToPlainOffset: (_d, p) => p, pmSkillNodeKey: () => "", pmTokensBeforePos: () => [],
        readPmSlashSnapshot: () => null, removePmInlineQuoteById() {}, resolvePmDocRange: () => null,
        serializePmRangeForClipboard: () => "", syncDomSelectionToView() {}, syncPmSkillMentions() {},
        syncPromptEmptyClasses() {},
      },
    },
    async loader => {
      const [promptEditor, inputContent] = await Promise.all([
        loader.importModule("features/composer/prompt-editor.js"),
        loader.importModule("features/composer/input-content.js"),
      ]);
      return fn({ promptEditor, inputContent });
    }
  );
}

test("[行内 @文件提及] 纯规则：格式化、提取、防误伤、同名消歧、4 键序列化与 Codex 去重", () => {
  // 1) 路径规范化与格式化
  assert.equal(normalizeFileMentionPath("crates\\elves-harness\\src\\quote_refs.rs"), "crates/elves-harness/src/quote_refs.rs");
  assert.equal(normalizeFileMentionPath("assets/harness/features/quotes/"), "assets/harness/features/quotes");
  assert.deepEqual(parseFileMentionPath("assets/harness/features/quotes/"), {
    path: "assets/harness/features/quotes",
    isDirHint: true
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
    "```"
  ].join("\n");
  const extracted = extractInlineFileMentionPaths(mixedText);
  assert.deepEqual(extracted, [
    { path: "crates/elves-harness/src/quote_refs.rs", isDirHint: false },
    { path: "assets/harness/features/quotes", isDirHint: true },
    { path: "docs/产品 设计/需求 评审.md", isDirHint: false }
  ]);

  // 3) 32 条上限截断
  const manyText = Array.from({ length: 40 }, (_, i) => `@src/file_${i}.rs`).join(" ");
  assert.equal(extractInlineFileMentionPaths(manyText).length, MAX_FILE_MENTIONS);

  // 4) 同名文件动态消歧
  const map = computeFileMentionDisplayMap([
    "crates/elves-harness/src/claude_local/mod.rs",
    "crates/elves-harness/src/antigravity/mod.rs",
    "crates/elves-harness/src/quote_refs.rs",
    "assets/harness/features/quotes/"
  ]);
  assert.deepEqual(map.get("crates/elves-harness/src/claude_local/mod.rs"), {
    prefix: "claude_local/",
    base: "mod.rs",
    fullText: "claude_local/mod.rs"
  });
  assert.deepEqual(map.get("crates/elves-harness/src/antigravity/mod.rs"), {
    prefix: "antigravity/",
    base: "mod.rs",
    fullText: "antigravity/mod.rs"
  });
  assert.deepEqual(map.get("crates/elves-harness/src/quote_refs.rs"), {
    prefix: "",
    base: "quote_refs.rs",
    fullText: "quote_refs.rs"
  });
  assert.deepEqual(map.get("assets/harness/features/quotes"), {
    prefix: "",
    base: "quotes/",
    fullText: "quotes/"
  });

  // 5) 严格 4 键草稿序列化（对齐 queue_input.rs 白名单）
  const serialized = serializeFileMentionDraftEntry({
    path: "crates/elves-harness/src/quote_refs.rs",
    name: "quote_refs.rs",
    isDir: false,
    unresolved: true,
    _offset: 12,
    extra: "drop-me"
  }, 100);
  assert.deepEqual(Object.keys(serialized).sort(), ["_offset", "isDir", "name", "path"]);
  assert.equal(sameFileMentionsList([serialized], [{ ...serialized }]), true);

  // 6) Codex 原生 UserInput::Mention 去重（保护暂存上传目录不被误吞）
  assert.equal(
    isMentionOwnedByInlineFileMentions(
      "E:\\repo\\crates\\elves-harness\\src\\quote_refs.rs",
      "对比 @crates/elves-harness/src/quote_refs.rs",
      "E:\\repo"
    ),
    true
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions(
      "C:\\Users\\demo\\AppData\\Local\\Elves\\desktop-input-files\\abc\\quote_refs.rs",
      "对比 @crates/elves-harness/src/quote_refs.rs",
      "E:\\repo"
    ),
    false,
    "暂存上传目录附件绝不能被行内文件去重误吞"
  );
});

test("[行内 @文件提及] readAtQuery 防邮箱误触与引号含空格支持 + 无 DOMParser 安全降级", () => {
  assert.equal(readAtQuery({ value: "user@example.com", selectionStart: 16, selectionEnd: 16 }), null, "邮箱绝不触发 @ 菜单");
  assert.equal(readAtQuery({ value: "foo@bar", selectionStart: 7, selectionEnd: 7 }), null, "标识符中间 @ 不触发");

  const atStart = readAtQuery({ value: "@qref", selectionStart: 5, selectionEnd: 5 });
  assert.deepEqual(atStart, { query: "qref", raw: "qref", quoted: false, start: 0, end: 5 });

  const afterCn = readAtQuery({ value: "对比，@model", selectionStart: 9, selectionEnd: 9 });
  assert.deepEqual(afterCn, { query: "model", raw: "model", quoted: false, start: 3, end: 9 });

  const quoted = readAtQuery({ value: '更新 @"docs/产品 设计', selectionStart: 15, selectionEnd: 15 });
  assert.deepEqual(quoted, { query: "docs/产品 设计", raw: '"docs/产品 设计', quoted: true, start: 3, end: 15 });

  // Node 无 DOMParser 时安全返回 null 不抛异常
  assert.equal(
    parsePastedFileMentionsFromHtml(
      '<div><span data-elves-file-mention="1" data-file-mention-path="crates/elves-harness/src/quote_refs.rs">quote_refs.rs</span></div>'
    ),
    null
  );
});

test("[行内 @文件提及] markdown-renderer：气泡三态渲染、防误伤代码/邮箱与 DOMPurify 白名单", async () => {
  const { marked, Marked, Renderer } = await import("../assets/harness/vendor/marked.esm.js");
  const { markdown } = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html })
  });

  const verdicts = new Map([
    ["crates/elves-harness/src/quote_refs.rs", true],
    ["assets/harness/features/quotes", true],
    ["docs/产品 设计/需求 评审.md", true],
    ["crates/elves-harness/src/deleted.rs", false]
  ]);
  const html = markdown(
    '检查 @crates/elves-harness/src/quote_refs.rs、@assets/harness/features/quotes/、@"docs/产品 设计/需求 评审.md"、@crates/elves-harness/src/deleted.rs、@README.md，通知 dev@elves.app，代码 `@src/a.rs`。\n\n```ts\n@Component("x") // @assets/harness/style.css\n```',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: p => (verdicts.has(p) ? verdicts.get(p) : null)
    }
  );

  // 确认存在 -> 可点击 <a> 青绿无底框芯片（含普通路径、目录带尾 / 与含空格引号路径）
  assert.match(html, /<a class="inline-file message-file-mention" href="#project-file" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/quote_refs\.rs"/);
  assert.match(html, /data-file-mention-path="assets\/harness\/features\/quotes" data-file-mention-dir="true"/);
  assert.match(html, /data-file-mention-path="docs\/产品 设计\/需求 评审\.md" data-file-mention-dir="false"/);
  // 确认不存在 -> 灰字降级 <span>
  assert.match(html, /<span class="inline-file message-file-mention" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/deleted\.rs"[^>]*data-file-mention-unresolved="true"/);
  // 未命中缓存 -> 待探活 pending-file-mention（根目录单文件名 @README.md 也正常识别）
  assert.match(html, /<span class="inline-file message-file-mention pending-file-mention" data-elves-file-mention="1" data-file-mention-path="README\.md"[^>]*data-pending-file-mention="true"/);
  // 邮箱、行内代码、代码块绝不误变芯片
  assert.doesNotMatch(html, /data-file-mention-path="(?:example|elves\.app|src\/a\.rs|assets\/harness\/style\.css)/);

  // 非用户消息（AI 回复）不触发 @ 文件提及
  const aiHtml = markdown("参考 @crates/elves-harness/src/quote_refs.rs", [], {
    userMessage: false,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true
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
      contrast: mode === "dark" ? 60 : 45
    });
    assert.ok(colors["file-mention-text"], `${mode} 模式应输出 file-mention-text`);
    const composerBg = colors["composer-bg"];
    const bubbleBg = mixColor(background, foreground, 0.05);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], composerBg) >= 4.5, `${mode} 编辑区对比度须 >= 4.5`);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], bubbleBg) >= 4.5, `${mode} 用户气泡对比度须 >= 4.5`);
  }
});

test("[行内 @文件提及] 6 处 /api/workspace/mention-search 端点与样式同款契约校验", async () => {
  const [httpApiRs, channelsRs, channelsJs, devHarness, androidOrigin] = await Promise.all([
    readFile(path.join(rootDir, "crates/elves-harness/src/http_api.rs"), "utf8"),
    readFile(path.join(rootDir, "crates/elves-harness/src/channels.rs"), "utf8"),
    readFile(path.join(assetRoot, "channels.js"), "utf8"),
    readFile(path.join(rootDir, "scripts/dev-harness.mjs"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java"), "utf8")
  ]);
  for (const [name, content] of [
    ["http_api.rs", httpApiRs],
    ["channels.rs", channelsRs],
    ["channels.js", channelsJs],
    ["dev-harness.mjs", devHarness],
    ["ServiceOrigin.java", androidOrigin]
  ]) {
    assert.match(content, /\/api\/workspace\/mention-search/, `${name} 必须同步登记 /api/workspace/mention-search`);
  }
  const css = loadHarnessCss();
  assert.ok(css.getProperties("--file-mention-text").length > 0, "样式表须声明 --file-mention-text @property");
  const sharedMentionRules = css.findRules(
    (_sel, rule) => rule.normalizedSelectors.includes(".inline-file")
      && rule.normalizedSelectors.includes(".message-file-mention"),
    { media: null }
  );
  assert.ok(sharedMentionRules.length > 0, "编辑区与气泡文件芯片须共享同款方案 A 青绿无底框样式");
});

test("[行内 @文件提及] 第 1 轮审查回归：停顿字符、未闭合引号、4空格缩进、转义引号/星号、目录类型校正与 _order 保序", async () => {
  // 1) 逗号/分号/中文引号停顿 + 未闭合 @" 不吞同行 + 4 空格缩进不误判围栏
  const r1Extracted = extractInlineFileMentionPaths(
    '查看“@src/a.rs”,@src/b.rs;@src/c.rs!@"unclosed @src/d.rs\n    ```\n@src/e.rs'
  );
  assert.deepEqual(r1Extracted.map(x => x.path), [
    "src/a.rs",
    "src/b.rs",
    "src/c.rs",
    "src/d.rs",
    "src/e.rs"
  ]);

  // 2) 气泡渲染：引号内转义引号/Markdown 星号不拆词 + 逗号分隔 + 目录真实类型校正
  const { marked, Marked, Renderer } = await import("../assets/harness/vendor/marked.esm.js");
  const { markdown } = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html })
  });
  const kindMap = new Map([
    ["docs/a \"b\".md", { exists: true, kind: "file" }],
    ["docs/a *b*.md", { exists: true, kind: "file" }],
    ["crates/elves-harness", { exists: true, kind: "directory" }],
    ["src/a.rs", { exists: true, kind: "file" }],
    ["src/b.rs", { exists: true, kind: "file" }]
  ]);
  const r1Html = markdown(
    '对比 @"docs/a \\"b\\".md"、@"docs/a *b*.md"、@crates/elves-harness、@src/a.rs,@src/b.rs',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: (p, opts) => {
        if (!kindMap.has(p)) return null;
        const entry = kindMap.get(p);
        return opts?.includeDirectories ? entry : (entry.kind === "file");
      }
    }
  );
  assert.match(r1Html, /data-file-mention-path="docs\/a &quot;b&quot;\.md"/, "含转义引号的路径必须渲染为芯片");
  assert.match(r1Html, /data-file-mention-path="docs\/a \*b\*\.md"/, "含 Markdown 星号的路径必须不被拆词");
  assert.match(r1Html, /data-file-mention-path="crates\/elves-harness" data-file-mention-dir="true"[^>]*><span class="inline-file-name">elves-harness\/<\/span>/, "无尾斜杠目录按真实 kind 校正为目录并补尾 /");
  assert.match(r1Html, /data-file-mention-path="src\/a\.rs"/);
  assert.match(r1Html, /data-file-mention-path="src\/b\.rs"/);

  // 3) 相同 _offset 混排 @a.js + $skill-x + @b.js 严格按 _order 保序（原生 ESM 加载 composerPrompt）
  const orderedPrompt = await withComposerPromptModules(({ promptEditor }) =>
    promptEditor.composerPrompt(
      " ",
      [{ name: "skill-x", path: "/skills/skill-x/SKILL.md", _offset: 0, _order: 1 }],
      "codex",
      [
        { path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 },
        { path: "src/b.js", name: "b.js", isDir: false, _offset: 0, _order: 2 }
      ]
    )
  );
  assert.equal(orderedPrompt, "@src/a.js [$skill-x](/skills/skill-x/SKILL.md) @src/b.js", "同 offset 混排必须按 _order 保持原始顺序");

  // 4) 第 2 轮回归：紧贴行内 token 后的 @path 不得误变芯片，加粗内部 **@src/a.rs** 正常变芯片，sameFileMentionsList 感知 _order 互换
  const boundaryHtml = markdown(
    '合法 **@src/a.rs**；非法 `code`@src/b.rs、**bold**@src/b.rs、[link](https://example.com)@src/b.rs',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: () => ({ exists: true, kind: "file" })
    }
  );
  assert.match(boundaryHtml, /<strong><a class="inline-file message-file-mention"[^>]*data-file-mention-path="src\/a\.rs"/, "加粗内部 **@src/a.rs** 应渲染为芯片");
  assert.doesNotMatch(boundaryHtml, /data-file-mention-path="src\/b\.rs"/, "紧贴反引号/加粗/链接后的 @path 绝不能绕过边界检查误变芯片");
  assert.equal(
    sameFileMentionsList(
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 }],
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 1 }]
    ),
    false,
    "同偏移 _order 变化时 sameFileMentionsList 必须判定为已修改"
  );
});

test("[会话右键引用提速] 预热在途去重、缓存同步命中、WSL/mnt 兜底首帧即现引用项与预热事件接线", async () => {
  const markdownSrc = await readFile(path.join(assetRoot, "markdown.js"), "utf8");

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  const makeEl = (tag, className = "", text = null) => {
    const attrs = new Map();
    const children = [];
    const node = {
      tag,
      tagName: String(tag).toUpperCase(),
      className,
      ownText: text ?? "",
      children,
      dataset: {},
      style: {},
      disabled: false,
      hidden: false,
      isConnected: true,
      offsetWidth: 160,
      offsetHeight: 80,
      parentElement: null,
      classList: {
        contains: n => node.className.split(/\s+/).includes(n),
        add: (...names) => { node.className = [...new Set([...node.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { const d = new Set(names); node.className = node.className.split(/\s+/).filter(n => n && !d.has(n)).join(" "); },
        toggle: (n, f) => { const on = f === undefined ? !node.classList.contains(n) : !!f; on ? node.classList.add(n) : node.classList.remove(n); return on; },
      },
      get textContent() { return node.ownText + node.children.map(c => c.textContent).join(""); },
      set textContent(v) { node.ownText = v ?? ""; node.children.length = 0; },
      set title(v) { if (v) attrs.set("title", String(v)); else attrs.delete("title"); },
      get title() { return attrs.get("title") || ""; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      append(...nodes) {
        for (const c of nodes) {
          if (!c) continue;
          c.parentElement = node;
          children.push(c);
        }
      },
      replaceChildren(...nodes) { children.length = 0; node.ownText = ""; node.append(...nodes); },
      remove() {
        if (!node.parentElement) return;
        const idx = node.parentElement.children.indexOf(node);
        if (idx >= 0) node.parentElement.children.splice(idx, 1);
        node.parentElement = null;
      },
      contains(target) { return node === target || children.some(c => c.contains?.(target)); },
      closest: () => null,
      querySelectorAll(sel) {
        const res = [];
        for (const c of children) {
          if (sel === "button" ? c.tag === "button" : sel === "button:not(:disabled)" ? c.tag === "button" && !c.disabled : false) res.push(c);
          res.push(...(c.querySelectorAll?.(sel) || []));
        }
        return res;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      addEventListener() {},
      focus() {},
      scrollIntoView() {},
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 170, bottom: 100, width: 160, height: 80 }),
    };
    return node;
  };
  const body = makeEl("body");
  const fakeDoc = {
    body,
    documentElement: makeEl("html"),
    activeElement: body,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
  };

  const apiCalls = [];
  const opened = [];

  await withHarnessMocks(
    {
      "platform.js": {
        desktopWindowBridge: () => null,
        isAndroidContainer: () => false,
        openAndroidBrowser: async () => {},
      },
      "file-reference.js": {
        localFileReference: value => ({ path: value, name: value.split(/[\\/]/).at(-1) || value, line: null }),
        normalizeAbsoluteMentionPath: value => value,
      },
      "skill-path.js": { isOpenableSkillPath: () => false, normalizeSkillFilePath: value => value },
      "workspace-preview.js": { openWorkspacePreviewWindow: () => {} },
      "ui/dom.js": {
        element: makeEl,
        button: (text, label, action, className = "") => {
          const node = makeEl("button", className, text);
          node.type = "button";
          node.title = label;
          node.setAttribute("aria-label", label);
          node.onclick = action;
          return node;
        },
      },
      "ui/icons.js": { icon: name => makeEl("span", `icon-${name}`) },
      "ui/input.js": { createSearchInput: () => makeEl("input") },
      "ui/position.js": { menuHorizontalLeft: (box, w, vp, pad) => Math.max(vp.left + pad, Math.min(box.left, vp.left + vp.width - w - pad)) },
      "ui/notice.js": { notice: () => {} },
      "ui/clipboard.js": { copyText: async () => {} },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          creating: false,
          selectedId: "t-quote-fast",
          thread: { id: "t-quote-fast", cwd: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo" },
        }),
      },
      "core/state.js": {
        getPageLeaving: () => false,
        session: {
          transport: "remote",
          readOnly: false,
          device: { id: "d1" },
          capabilities: { workspaceFileCapabilities: true, workspacePathsExist: true },
        },
      },
      "features/session/capabilities.js": { privateInputScope: () => "scope-1" },
      "features/session/open-in.js": { applicationIcon: name => makeEl("span", `icon-${name}`), fileOpenInMenu: () => null },
      "features/quotes/model.js": { normalizeWorkspaceRelativePath: normalizeFileMentionPath },
      "features/quotes/selection.js": {
        resolveTargetWritablePane: () => ({
          composer: { canInsertFileMention: () => true, insertFileMention: () => ({ ok: true }) },
        }),
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/api.js": {
        api: (endpoint, payload, _opts, signal) => {
          const def = deferred();
          apiCalls.push({ endpoint, payload, signal, def });
          return def.promise;
        },
      },
    },
    async loader => {
      // 真实加载 ui/popup.js + ui/menu-parts.js + features/local-files.js，完整验证预热去重、兜底首帧与同步缓存命中
      const { localFileReferenceActions } = await loader.importModule("features/local-files.js");

      // 1) 兜底阶段（capabilities 为 null）：WSL UNC cwd（无 linuxCwd）遇到 Linux 绝对路径，首帧即能算出相对路径并显示「引用此文件到输入框」
      const actions = localFileReferenceActions({ openFile: () => {} });
      const fallbackOptions = actions.getMenuOptions("/home/dev/repo/src/main.rs", null, null);
      const quoteOption = fallbackOptions.find(opt => opt.value === "quoteFile");
      assert.ok(quoteOption, "WSL UNC cwd 下 Linux 绝对路径在兜底首帧就应包含引用项");
      assert.equal(quoteOption.label, "引用此文件到输入框");

      // 2) 预热 + 在途去重：prefetchContextMenu 后紧跟 openContextMenu 复用同一在途请求，返回后再次右键 0ms 同步命中缓存
      const link = Object.assign(makeEl("a"), { dataset: { localFilePath: "/home/dev/repo/src/main.rs" } });
      const recordOpen = trigger => {
        opened.push({
          trigger,
          values: trigger.menuOptions.map(o => o.value),
          labels: trigger.menuOptions.map(o => o.label),
        });
      };
      actions.prefetchContextMenu("/home/dev/repo/src/main.rs");
      assert.equal(apiCalls.length, 1, "预热应发起一次 file-capabilities 请求");
      actions.openContextMenu(link, "/home/dev/repo/src/main.rs", null, { x: 10, y: 20 }, recordOpen);
      assert.equal(apiCalls.length, 1, "右键紧随预热时应复用在途请求，不重复发包");
      apiCalls[0].def.resolve({
        ok: true, exists: true, kind: "file", outsideWorkspace: false, workspaceRelativePath: "src/main.rs",
        canPreview: true, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false,
        canReveal: false, canOpenIn: false, openInCategory: "text", size: 42
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened.length, 1, "在途预热返回后立即弹出完整菜单");
      assert.ok(opened[0].values.includes("quoteFile"), "弹出菜单首帧即包含 quoteFile");

      actions.openContextMenu(link, "/home/dev/repo/src/main.rs", null, { x: 12, y: 24 }, recordOpen);
      assert.equal(apiCalls.length, 1, "缓存命中后再次右键应同步弹出且不再请求后端");
      assert.equal(opened.length, 2);
      assert.ok(opened[1].values.includes("quoteFile"));
    },
    {
      globals: {
        document: fakeDoc,
        window: fakeWin,
        location: { href: "http://127.0.0.1:45223/" },
        matchMedia: () => ({ matches: true }),
      },
    }
  );

  // 3) markdown.js 已接入悬停防抖、右键按下（button===2）与触摸长按预热
  assert.match(markdownSrc, /event\.button === 2[\s\S]{0,120}triggerPrefetch\(\)/, "右键按下应零延迟触发预热");
  assert.match(markdownSrc, /addEventListener\("pointerenter"[\s\S]{0,220}triggerPrefetch\(\)/, "鼠标停留应防抖预热");
});

test("[全站右键菜单提速] 打开方式预热去重与文本编辑器共享缓存、侧栏懒构造与文件树/变更悬停预热", async () => {
  const [actionsSrc, sessionFilesSrc, changesViewsSrc] = await Promise.all([
    readFile(path.join(assetRoot, "features/sidebar/actions.js"), "utf8"),
    readFile(path.join(assetRoot, "session-files.js"), "utf8"),
    readFile(path.join(assetRoot, "session-tools/changes-views.js"), "utf8")
  ]);

  // 1) open-in.js: prefetchSubmenu + submenu 在途去重，且同工作区新文本文件 peekSubmenu 共享通用编辑器（不含 defaultApp）
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const calls = [];
  const item = { id: "t-openin", cwd: "E:\\repo", instanceId: "codex:local" };
  await withHarnessMocks(
    {
      "ui/dom.js": { element: (_tag, className) => ({ className, setAttribute() {}, append() {} }), button: () => ({}) },
      "ui/icons.js": { icon: name => ({ name }) },
      "ui/notice.js": { notice: () => {} },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/popup.js": { activePopup: null, closePopup() {}, openPopup() {}, renderPopup() {} },
      "core/pane-registry.js": { readMainSessionState: () => ({}) },
      "core/state.js": {
        getNativeConnectionVersion: () => 1,
        getPageLeaving: () => false,
        getSidebar: () => ({ recent: [item] }),
        session: { transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceOpenIn: true } },
      },
      "core/util.js": { randomId: () => "id-1" },
      "channels.js": { validateRemoteReceipt: () => true },
      "core/actions.js": { reloadThread: async () => {} },
      "features/session/capabilities.js": {
        privateInputScope: s => s.device.id,
        threadReadOnlyApartFromOwnership: () => false,
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/api.js": {
        api: (endpoint, payload, _id, signal) => {
          const def = deferred();
          calls.push({ endpoint, payload, signal, def });
          return def.promise;
        },
      },
    },
    async loader => {
      const { fileOpenInMenu } = await loader.importModule("features/session/open-in.js");
      const menuA = fileOpenInMenu("src/a.ts", { getItem: () => item });
      menuA.prefetchSubmenu();
      assert.equal(calls.length, 1, "prefetchSubmenu 应发起一次 open-in-targets 请求");
      const submenuPromise = menuA.submenu({ signal: new AbortController().signal });
      assert.equal(calls.length, 1, "紧随预热展开二级菜单应复用同一在途请求");
      calls[0].def.resolve({
        ok: true, root: item.cwd, path: "src/a.ts",
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "defaultApp", label: "Default app", available: true }
        ]
      });
      const choicesA = await submenuPromise;
      assert.deepEqual(choicesA.map(c => c.value), ["vscode", "defaultApp"]);

      const menuB = fileOpenInMenu("src/b.ts", { getItem: () => item });
      const peekB = menuB.peekSubmenu();
      assert.deepEqual(peekB?.map(c => c.value), ["vscode"], "同工作区新文本文件应零闪现复用通用编辑器列表且排除 defaultApp");
    }
  );

  // 2) setLazyRowMenuOptions 懒构造：未读取不调用 builder，首次读取缓存，重设后失效重建
  await withHarnessMocks(
    {
      "platform.js": { desktopWindowBridge: () => null, isAndroidContainer: () => false },
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow() {} },
      "ui/button.js": { createButton: () => ({}) },
      "ui/clipboard.js": { copyText: async () => {} },
      "ui/dialog.js": { createModalDialog: () => ({}) },
      "ui/dom.js": { $: () => null, button: () => ({}), element: () => ({}) },
      "ui/icons.js": { icon: () => ({}) },
      "ui/input.js": { createTextInput: () => ({}) },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": { closePopup() {}, openPopup() {}, togglePopup() {} },
      "core/actions.js": { closeComposerMenus() {}, loadSidebar: async () => {}, mutate: async () => {}, reloadThread: async () => {}, renderSidebar() {}, saveSharedSettings: async () => {} },
      "core/pane-registry.js": { readMainSessionState: () => ({}) },
      "core/state.js": { getConnected: () => true, session: null, getSidebar: () => null },
      "features/local-files.js": { buildFileContextMenuOptions: () => [], openLocalFileInBrowser() {}, openPopupWithFileCapabilities() {}, prefetchFileMenuCapabilities() {}, resolveFileCopyPaths: () => ({}) },
      "features/composer/drafts.js": { recoveryGeneration: 0 },
      "features/session/capabilities.js": { anyBackendConnected: () => true, normalizeRelatedView: v => v, privateInputScope: () => "scope", validRelatedThreadId: () => false },
      "features/session/open-in.js": { fileOpenInMenu: () => null },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedThreadViews: new Map() },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: false, settings: { sidebar: {} } }, subscribeSharedSettings: () => () => {} },
    },
    async loader => {
      const { setLazyRowMenuOptions } = await loader.importModule("features/sidebar/actions.js");
      const node = {};
      let buildCount = 0;
      setLazyRowMenuOptions(node, () => [{ value: `v-${++buildCount}` }]);
      assert.equal(buildCount, 0, "挂载懒 builder 时不得提前执行");
      assert.deepEqual(node.menuOptions, [{ value: "v-1" }]);
      assert.deepEqual(node.menuOptions, [{ value: "v-1" }]);
      assert.equal(buildCount, 1, "同一渲染周期内重复读取应复用缓存");
      setLazyRowMenuOptions(node, () => [{ value: `v-${++buildCount}` }]);
      assert.equal(buildCount, 1, "刷新重设 builder 时不得提前执行");
      assert.deepEqual(node.menuOptions, [{ value: "v-2" }]);
    }
  );

  // 3) 文件树、变更列表与侧栏右键均已接线预热
  assert.match(actionsSrc, /event\.button === 2[\s\S]{0,160}prefetchRowSubmenus\(menu\)/, "侧栏会话行右键按下应预热子菜单");
  assert.match(sessionFilesSrc, /addEventListener\("pointerenter"[\s\S]{0,360}prefetchFileMenu\(\)/, "文件树应支持 60ms 悬停防抖预热");
  assert.match(changesViewsSrc, /addEventListener\("pointerenter"[\s\S]{0,360}prefetchChangeMenu\(\)/, "变更列表应支持 60ms 悬停防抖预热");
});

test("[行内 @文件提及] @ 候选弹窗菜单项禁用 hover 提示（移除按钮/文件名/路径全部 title，保留 aria-label）", async () => {
  const menuCtrlSrc = await readFile(path.join(assetRoot, "features/composer/session-menu-controller.js"), "utf8");
  const makeEl = (tag, className = "", text = null) => {
    const attrs = new Map();
    const children = [];
    const el = {
      tag, className, textContent: text ?? "", children,
      set title(v) { if (v) attrs.set("title", String(v)); else attrs.delete("title"); },
      get title() { return attrs.get("title") || ""; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      append(...nodes) { children.push(...nodes); },
      addEventListener() {}
    };
    return el;
  };
  await withHarnessMocks(
    {
      "ui/dom.js": {
        element: makeEl,
        button: (text, label, _action, className = "") => {
          const node = makeEl("button", className, text);
          node.type = "button";
          node.title = label;
          node.setAttribute("aria-label", label);
          return node;
        },
      },
      "ui/icons.js": { icon: name => makeEl("span", `icon-${name}`) },
      "ui/input.js": { createSearchInput: () => makeEl("input") },
    },
    async loader => {
      const { createMenuItem } = await loader.importModule("ui/menu-parts.js");

      const item = createMenuItem({
        label: "harness-source.mjs",
        accessibleLabel: "文件 scripts/harness-source.mjs（变更 M）",
        title: "scripts/harness-source.mjs",
        description: "scripts/harness-source.mjs",
        suppressTooltip: true,
        role: "option",
        showCheck: false,
        labelTag: "strong",
        className: "file-mention-option"
      });
      const collectTitles = node => {
        const list = [];
        if (node.hasAttribute("title")) list.push(`${node.tag}.${node.className}=${node.getAttribute("title")}`);
        for (const child of node.children || []) list.push(...collectTitles(child));
        return list;
      };
      assert.deepEqual(collectTitles(item), [], "suppressTooltip=true 时按钮、文件名与路径描述均不得带 title 属性");
      assert.equal(item.getAttribute("aria-label"), "文件 scripts/harness-source.mjs（变更 M）", "移除 hover 提示时须保留 aria-label 无障碍朗读");

      const defaultItem = createMenuItem({
        label: "demo",
        accessibleLabel: "demo",
        title: "demo-title",
        description: "demo-desc"
      });
      assert.equal(collectTitles(defaultItem).length, 3, "未开启 suppressTooltip 时其他菜单项原有提示行为保持不变");
    }
  );

  const blockMatch = menuCtrlSrc.match(/createMenuItem\(\{[\s\S]*?className:\s*`file-mention-option[\s\S]*?\}\);/);
  assert.ok(blockMatch, "应能定位 session-menu-controller.js 中的 file-mention-option 构造块");
  assert.match(blockMatch[0], /\bsuppressTooltip:\s*true\b/, "@ 弹窗菜单项必须显式传入 suppressTooltip: true");
  assert.doesNotMatch(blockMatch[0], /\btitle:\s*relPath\b/, "@ 弹窗菜单项不应再传入 title: relPath");
});

test("[跨项目单草稿对齐 Codex App] fileMentions.projectId 与 quotes.sourceProjectId 透传及失效 Skill 提交剥离", async () => {
  const { normalizeFileMentionEntry, sameFileMentionsList, serializeFileMentionDraftEntry } = await import("../assets/harness/features/composer/file-mentions.js");
  const { normalizeQuoteInput, sameQuoteSignature, serializeQuotesPayload } = await import("../assets/harness/features/quotes/model.js");

  // 1) fileMention 跨项目 projectId 规整、序列化与变更比对
  const entryA = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-a", _offset: 3, _order: 1 }, 20);
  const entryB = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-b", _offset: 3, _order: 1 }, 20);
  const entryPlain = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, _offset: 3 }, 20);
  assert.equal(entryA?.projectId, "proj-a");
  assert.equal("projectId" in entryPlain, false, "无来源项目时不冗余输出 projectId");
  assert.equal(sameFileMentionsList([entryA], [entryB]), false, "不同来源项目的同名相对路径应视为变更");
  assert.deepEqual(
    serializeFileMentionDraftEntry(entryA, 20),
    { path: "src/main.rs", name: "main.rs", isDir: false, projectId: "proj-a", _offset: 3, _order: 1 }
  );

  // 2) 工作区引用 sourceProjectId 规整、序列化与去重签名
  const qA = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-a", lineStart: 1, text: "const x = 1;" });
  const qB = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-b", lineStart: 1, text: "const x = 1;" });
  const qMsg = normalizeQuoteInput({ kind: "message", sourceProjectId: "proj-a", text: "普通消息引用" });
  assert.equal(qA?.sourceProjectId, "proj-a");
  assert.equal(qMsg?.sourceProjectId, undefined, "非工作区引用不附带 sourceProjectId");
  assert.equal(sameQuoteSignature(qA, qB), false, "跨项目同路径引用不应被去重误合并");
  const serializedQuotes = serializeQuotesPayload([qA]);
  assert.equal(serializedQuotes[0]?.sourceProjectId, "proj-a");

  // 3) 静态核验 input-content.js 与 prosemirror-prompt.js 对失效灰态 Skill 的处理闭环
  const [inputContentSrc, pmSrc, menuCtrlSrc] = await Promise.all([
    readFile(path.join(assetRoot, "features/composer/input-content.js"), "utf8"),
    readFile(path.join(assetRoot, "features/composer/prosemirror-prompt.js"), "utf8"),
    readFile(path.join(assetRoot, "features/composer/session-menu-controller.js"), "utf8")
  ]);
  assert.match(inputContentSrc, /\.filter\(skill => typeof skill\?\.path === "string" && skill\.path\.trim\(\)\.length > 0\)/,
    "composerDraft.skills 必须同步过滤 path 为空的灰态失效 Skill");
  assert.match(pmSrc, /export function syncPmSkillMentions\(/, "prosemirror-prompt.js 必须导出 syncPmSkillMentions");
  assert.match(menuCtrlSrc, /syncSkillMentionsFromCatalog\(\);/, "目录刷新后必须自动同步 Skill 胶囊有效/灰态");
});

test("[跨项目 @file 收口] 绝对路径气泡渲染与去重、跨项目重名消歧与跨项目目录打开", async () => {
  const {
    computeFileMentionDisplayMap,
    fileMentionDisplayKey,
    isMentionOwnedByInlineFileMentions
  } = await import("../assets/harness/features/composer/file-mentions.js");
  const { marked, Marked, Renderer } = await import("../assets/harness/vendor/marked.esm.js");
  const { markdown } = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html })
  });

  // 1) 跨项目绝对路径（Windows / WSL / 含空格目录）在已发送用户气泡中直接渲染青绿文件芯片，不被当前工作区探活误标不存在
  const absHtml = markdown(
    '请对比 @E:/code/projA/src/main.rs、@"E:/code/my proj/docs/" 与 @/mnt/e/code/projB/README.md，忽略 @/etc/../passwd 与 @E:/repo/.git/config',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: () => false
    }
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
    "Windows 绝对路径跨项目 @file 应去重对应的 Codex 原生 Mention"
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projA\\src\\main.rs", "查看 @/mnt/e/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    true,
    "WSL 投影路径跨项目 @file 应与宿主机 Windows 路径互通去重"
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projC\\src\\main.rs", "查看 @E:/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    false,
    "不同项目路径的 Mention 不得误去重"
  );

  // 3) 跨项目重名消歧：编辑区同相对路径跨项目前置项目名，已发送气泡跨项目绝对路径按差异父目录消歧
  const editorMap = computeFileMentionDisplayMap([
    { path: "README.md", isDir: false, projectId: "proj-a", projectName: "Alpha" },
    { path: "README.md", isDir: false, projectId: "proj-b", projectName: "Beta" }
  ]);
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-a"))?.fullText, "Alpha/README.md");
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-b"))?.fullText, "Beta/README.md");

  const bubbleMap = computeFileMentionDisplayMap([
    { path: "E:/code/projA/README.md", isDir: false },
    { path: "E:/code/projB/README.md", isDir: false }
  ]);
  assert.equal(bubbleMap.get("E:/code/projA/README.md")?.fullText, "projA/README.md");
  assert.equal(bubbleMap.get("E:/code/projB/README.md")?.fullText, "projB/README.md");

  // 4) 跨项目目录芯片点击透传 projectId 给 sessionTools.open("files", { projectId })
  const [editorBindingsSrc, toolsSrc] = await Promise.all([
    readFile(path.join(assetRoot, "features/composer/composer-editor-bindings.js"), "utf8"),
    readFile(path.join(assetRoot, "session-tools.js"), "utf8")
  ]);
  assert.match(editorBindingsSrc, /sessionTools\?\.open\?\.\("files",\s*mentionProjectId \? \{ projectId: mentionProjectId \} : undefined\)/);
  assert.match(toolsSrc, /function open\(name,\s*\{ projectId = null \} = \{\}\)/);
});

test("[第 2 轮架构收敛回归] WSL UNC 气泡属性保留与安全边界、排队取回手打同名/乱序跨项目无损恢复", async () => {
  const { normalizeWslUncFileReference } = await import(
    pathToFileURL(path.join(assetRoot, "file-reference.js")).href
  );
  // 1) normalizeWslUncFileReference 放行合法 WSL UNC，拒绝公网协议相对 URL 与越界路径
  assert.deepEqual(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/home/u/app.ts"), {
    path: "//wsl.localhost/Ubuntu/home/u/app.ts",
    name: "app.ts",
    line: null
  });
  assert.deepEqual(normalizeWslUncFileReference("//WSL$/Ubuntu-24.04/workspace/README.md"), {
    path: "//wsl$/Ubuntu-24.04/workspace/README.md",
    name: "README.md",
    line: null
  });
  assert.equal(normalizeWslUncFileReference("//example.com/evil.js"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/../etc/passwd"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/repo/.git/config"), null);

  // 2) WSL UNC 芯片经 DOMPurify uponSanitizeAttribute 校验后仍保留 data-local-file-path 与 data-file-mention-path
  const { marked, Marked, Renderer } = await import("../assets/harness/vendor/marked.esm.js");
  const hooks = [];
  const { markdown } = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({
      addHook(name, fn) { hooks.push({ name, fn }); },
      sanitize: html => html
    })
  });
  const html = markdown("对比 @//wsl.localhost/Ubuntu/home/u/projA/app.ts", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => false
  });
  assert.match(html, /data-file-mention-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  assert.match(html, /data-local-file-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  const attrHook = hooks.find(h => h.name === "uponSanitizeAttribute")?.fn;
  assert.equal(typeof attrHook, "function");
  const mentionNode = {
    tagName: "A",
    classList: { contains: cls => cls === "message-file-mention" }
  };
  const localPathData = {
    attrName: "data-local-file-path",
    attrValue: "//wsl.localhost/Ubuntu/home/u/projA/app.ts",
    keepAttr: true
  };
  attrHook(mentionNode, localPathData);
  assert.equal(localPathData.keepAttr, true, "DOMPurify uponSanitizeAttribute 必须保留 WSL UNC 的 data-local-file-path");
  const evilData = {
    attrName: "data-local-file-path",
    attrValue: "//example.com/evil.js",
    keepAttr: true
  };
  attrHook(mentionNode, evilData);
  assert.equal(evilData.keepAttr, false, "DOMPurify 必须继续拒绝公网协议相对 URL");

  // 3) WSL UNC 与 //wsl$/ 去重归一化
  assert.equal(
    isMentionOwnedByInlineFileMentions(
      "\\\\wsl.localhost\\Ubuntu\\home\\u\\projA\\app.ts",
      "看下 @//wsl$/Ubuntu/home/u/projA/app.ts",
      "E:/code/projB"
    ),
    true
  );

  // 4) queuedMessageInputDraft：前文手打 @README.md + 同项目 @README.md + 乱序跨项目 fileMentions 均精确匹配恢复
  await withComposerPromptModules(({ promptEditor, inputContent }) => {
    const restored = inputContent.queuedMessageInputDraft({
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
            { path: "README.md", _offset: 16, _order: 0 }
          ]
        }
      }
    });
    assert.equal(restored.text, "手打 @README.md 和  再看  与 ");
    assert.equal(restored.fileMentions.length, 3);
    assert.equal(restored.fileMentions.filter(item => item.projectId === "projA").length, 2);

    // 5) 方案 A 单源收敛验证：
    //    a) normalizeAbsoluteFileMentionPath 与 file-reference.js 单源一致，同步拦截 ?/#/<>"` 防去重丢卡；
    //    b) composerPrompt 产出的 fileMentionRangeSink 含精确 Unicode 码点 promptRange（含 emoji 代理对与直角引号后空格）。
    const mentionRanges = [];
    const rawBody = "🚀手打 @README.md ";
    const cpPrompt = promptEditor.composerPrompt(
      rawBody,
      [],
      false,
      [{ path: "README.md", projectId: "projA", _offset: rawBody.length, _order: 0 }],
      [],
      null,
      mentionRanges
    );
    assert.equal(cpPrompt, "🚀手打 @README.md @README.md");
    assert.equal(mentionRanges.length, 1);
    const cps = [...cpPrompt];
    assert.equal(cps.slice(mentionRanges[0].promptRange[0], mentionRanges[0].promptRange[1]).join(""), "@README.md");
    assert.equal(mentionRanges[0].promptRange[0], 15, "emoji 代理对应按 Unicode 码点计数而非 UTF-16 长度");
  });

  const { normalizeAbsoluteFileMentionPath } = await import("../assets/harness/features/composer/file-mentions.js");
  assert.equal(normalizeAbsoluteFileMentionPath("E:/projA/docs#1/note.md"), "");
  assert.equal(normalizeAbsoluteFileMentionPath("/home/u/projA/what?.md"), "");
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\projA\\docs#1\\note.md", '查看 @"E:/projA/docs#1/note.md"', "E:\\projB"),
    false,
    "含 # 的绝对路径未被渲染为芯片时不得被去重隐藏附件卡片"
  );
  //    c) 不配对闭合括号路径强制引号包裹，成对括号路径保持无引号
  assert.equal(formatFileMentionToken("docs/item)", false), '@"docs/item)"');
  assert.equal(formatFileMentionToken("docs/v1)", true), '@"docs/v1)/"');
  assert.equal(formatFileMentionToken("src/pages/[id].tsx", false), "@src/pages/[id].tsx");
  assert.equal(formatFileMentionToken("app/(auth)", true), "@app/(auth)/");
  //    d) 手打无引号 (@src/app)/ 保留括号与尾斜杠原文，不吞并闭合括号
  const parenHtml = markdown("看下 (@src/app)/ 吧", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true
  });
  assert.match(parenHtml, /data-file-mention-path="src\/app" data-file-mention-dir="false"/);
  assert.match(parenHtml, /<\/a>\)\//, "闭合括号与后续斜杠必须留在原文中不被芯片吞并");
});

test("[R1-P1] ARCH-005 local-files.js：目录链接禁止误放行「打开文件」与独立文件预览窗口，普通文件正常放行", async () => {
  const capturedMenus = [];
  const noop = () => {};
  const mockPopupTrigger = {};
  const createEl = (tag, cls = "", attrs = {}) => {
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      className: cls,
      dataset: { ...(attrs.dataset || {}) },
      attributes: { ...(attrs.attributes || {}) },
      getAttribute(k) { return this.attributes[k] ?? null; },
      hasAttribute(k) { return Object.hasOwn(this.attributes, k); },
      closest(sel) {
        if (sel.includes("local-file-link") && cls.includes("local-file-link")) return this;
        return null;
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); },
      dispatch(type, event) { return listeners.get(type)?.(event); },
      isConnected: true,
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 90, bottom: 30, width: 80, height: 20 })
    };
  };

  await withHarnessMocks(
    {
      "platform.js": {
        desktopWindowBridge: () => ({ openWorkspacePreviewWindow: () => true }),
        isAndroidContainer: () => false,
        openAndroidBrowser: () => false
      },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "ui/clipboard.js": { copyText: async () => true },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup: noop,
        openDeferredPopup: ({ trigger, resolveOptions } = {}) => {
          const opts = typeof resolveOptions === "function" ? resolveOptions() : trigger?.menuOptions || [];
          capturedMenus.push(opts || []);
          mockPopupTrigger.trigger = trigger;
        },
        openPopup: trigger => {
          capturedMenus.push(trigger?.menuOptions || []);
          mockPopupTrigger.trigger = trigger;
        }
      },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          selectedId: "t-dir-1",
          creating: false,
          thread: { id: "t-dir-1", cwd: "E:/repo", projectId: "p-1" }
        })
      },
      "core/state.js": {
        getPageLeaving: () => false,
        session: { transport: "desktop", device: { id: "dev-1" }, capabilities: {} }
      },
      "features/api.js": { api: async () => ({ ok: true }) },
      "features/session/capabilities.js": { privateInputScope: () => "scope-1" },
      "features/session/open-in.js": {
        applicationIcon: () => null,
        fileOpenInMenu: () => ({ disabled: true, submenu: async () => [] })
      },
      "features/quotes/selection.js": {
        resolveTargetWritablePane: () => ({
          composer: { canInsertFileMention: () => true, insertFileMention: () => ({ ok: true }) }
        })
      },
      "features/session/related-state.js": { relatedSessionView: null }
    },
    async loader => {
      const { localFileReferenceActions } = await loader.importModule("features/local-files.js");
      const actions = localFileReferenceActions({ openFile: noop });

      // 1) 目录链接（data-file-mention-dir="true"，capabilities 为 null 兜底阶段）不得放行 openFile / 独立窗口
      const dirLink = createEl("a", "local-file-link", {
        dataset: { localFilePath: "src/components", fileMentionDir: "true" },
        attributes: { "data-local-file-path": "src/components", "data-file-mention-dir": "true" }
      });
      actions.openContextMenu(dirLink, "src/components", null, { x: 20, y: 20 });
      const dirMenu = capturedMenus.at(-1) || [];
      assert.equal(dirMenu.some(item => item.label === "打开文件"), false, "目录链接严禁误放行「打开文件」");
      assert.equal(dirMenu.some(item => item.label === "独立窗口打开"), false, "目录链接严禁误放行独立文件预览窗口");
      assert.equal(dirMenu.some(item => item.label === "引用此目录到输入框"), true, "目录链接应保留「引用此目录到输入框」");

      // 1b) 服务端 capabilities 显式声明 kind: "directory" 时同样不得放行 openFile / 独立窗口
      const serverDirMenu = actions.getMenuOptions("src/components", null, {
        kind: "directory",
        workspaceRelativePath: "src/components",
        outsideWorkspace: false
      });
      assert.equal(serverDirMenu.some(item => item.label === "打开文件"), false, "服务端声明为目录时严禁放行「打开文件」");
      assert.equal(serverDirMenu.some(item => item.label === "独立窗口打开"), false, "服务端声明为目录时严禁放行独立窗口");

      // 2) 普通文件链接（data-file-mention-dir="false"）正常放行 openFile 与独立窗口打开
      const fileLink = createEl("a", "local-file-link", {
        dataset: { localFilePath: "src/app.js", fileMentionDir: "false" },
        attributes: { "data-local-file-path": "src/app.js", "data-file-mention-dir": "false" }
      });
      actions.openContextMenu(fileLink, "src/app.js", null, { x: 20, y: 20 });
      const fileMenu = capturedMenus.at(-1) || [];
      assert.equal(fileMenu.some(item => item.label === "打开文件"), true, "普通文件链接必须正常提供「打开文件」");
      assert.equal(fileMenu.some(item => item.label === "独立窗口打开"), true, "普通文件链接在桌面端应提供独立窗口打开");
    },
    { globals: { document: { hidden: false, createElement: tag => createEl(tag) }, window: {} } }
  );
});
