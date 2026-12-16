// OPT-011 多源内容引用完整单元测试与行为回归：
// 覆盖 assets/harness/features/quotes/model.js、assets/harness/file-reference.js、assets/harness/features/composer/file-mentions.js、
// apps/elves-workspace/src/engines/markdown/markdownRenderer.ts、apps/elves-workspace/src/protocol/{composer,queue,goal}/*
// 与 apps/elves-workspace/src/workspace/conversation/{composerFileMentions.ts,QuoteSelectionToolbar.tsx,PromptComposer.tsx,prosemirrorPromptBridge.ts}：
// 1. 零私有 XML 标签纯净 Markdown（「引用在前、提问在后」、极短内联来源标头、自适应反引号围栏、0-based lineRange 脱壳）；
// 2. 仅工作区内相对路径开放带路径与整文件引用，项目外路径自动降级纯文本无路径；上限 5 条 / 4,000 / 12,000 字；
// 3. markdownRenderer 斜杠技能（/app、/span、/a、/fai-ops）与隐式路径及 $skill 共存不破坏 HTML；
// 4. queueMessageDisplayPrompt 还原技能芯片 & antigravityUnsupportedGoalControl 显式 backend 隔离；
// 5. 布局契约：附件在引用胶囊上方、物理分离、单行横滚无内部分隔线、已发送气泡静态无展开且去除来源角色描述；
// 6. 队列编辑、/goal 与引用互斥、Fast/权限策略与 AGY Skill+/goal 序列化回归；
// 7. 划词选区提取（含禁止区域、项目外降级、代码块语言、行号）、PC 右键「引用到输入框」与手机 220ms 防抖底栏/全屏留页 dock；
// 8. 焦点回归：先清浏览器旧选区再回焦 ProseMirror 防僵尸光标、点击选区内部 setTimeout(0) 防闪现；
// 9. 行内短引用单源阈值、serializeComposerPromptParts 精确 Unicode promptRange、markdownRenderer 精确替换与紧邻 @path 边界、普通编辑对账与空白无损反解；
// 10. ARCH-R45 表驱动边界。

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "./harness-test-safety.mjs";

import { scanQuotedFileMention } from "../assets/harness/features/composer/file-mentions.js";
import {
  MAX_INLINE_QUOTES,
  MAX_INLINE_QUOTE_CHARS,
  MAX_QUOTES,
  MAX_SINGLE_QUOTE_CHARS,
  MAX_TOTAL_QUOTE_CHARS,
  addQuoteToList,
  extractEditableQuotesFromItem,
  formatInlineQuoteToken,
  formatQuoteBlockMarkdown,
  formatQuotesForCopy,
  isGoalSlashPrompt,
  isInlineQuoteCandidate,
  isLeadingSlashSkillPrompt,
  isMentionOwnedByWorkspaceQuotes,
  matchesWorkspaceRelativeMentionPath,
  normalizeQuoteInput,
  quoteIconName,
  quoteRenderSignatureTuple,
  reconcileInlineQuotesForPlainEdit,
  sameQuotesList,
  serializeQuotesPayload,
  splitQuotesByPlacement,
  totalQuoteChars,
} from "../assets/harness/features/quotes/model.js";
import { normalizeWorkspaceRelativePath, scanQuotedStringEnd } from "../assets/harness/file-reference.js";
import { Marked, Renderer, marked } from "marked";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { createMarkdownRenderer } = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdownRenderer.ts");
const { composerPrompt, serializeComposerPromptParts } = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/prompt-serializer.ts");
const {
  buildComposerAddMenuOptions,
  evaluateComposerActionGuards,
  evaluateFastModePolicy,
  isFastModelSupported,
  parseGoalPrefix,
  resolveTypedGoalPrefix,
  supportsSessionGoalComposer,
} = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
const { queueMessageDisplayPrompt, queueMessageQuotes } = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");
const { antigravityUnsupportedGoalControl } = await importWorkspaceModule("apps/elves-workspace/src/protocol/goal/state.ts");
const { extractSelectionQuoteCandidate, quoteDisplayLabel, resolveContextMenuQuoteAction, routeQuoteForComposer } = await importWorkspaceModule(
  "apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts",
);
const { buildWithdrawnQueuedDraft, extractEditableQuotesFromMessage } = await importWorkspaceModule(
  "apps/elves-workspace/src/workspace/conversation/transcriptFeaturesModel.ts",
);
const { createProseMirrorPromptBridge, syncComposerAutocompleteAria } = await importWorkspaceModule(
  "apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts",
);

function createTestMarkdown() {
  return createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html }),
  });
}

test("[OPT-011 单元测试] 数据模型：上限校验、隐私路径降级、引用在前纯净 Markdown 与行号区间脱壳", () => {
  // 1) 路径安全校验与项目外自动降级
  assert.equal(normalizeWorkspaceRelativePath("src/lib.rs"), "src/lib.rs");
  assert.equal(normalizeWorkspaceRelativePath("./a\\b/c.ts"), "a/b/c.ts");
  assert.equal(normalizeWorkspaceRelativePath("../secret.txt"), "");
  assert.equal(normalizeWorkspaceRelativePath("C:\\Windows\\System32\\hosts"), "");
  assert.equal(normalizeWorkspaceRelativePath("/etc/passwd"), "");
  assert.equal(normalizeWorkspaceRelativePath(".git/config"), "");

  const outsideFile = normalizeQuoteInput({
    kind: "file",
    path: "C:\\Users\\demo\\outside.rs",
    lineStart: 10,
    lineEnd: 12,
    text: "fn secret() {}",
  });
  assert.equal(outsideFile.kind, "code", "项目外文件划词必须降级为无路径代码片段");
  assert.equal(outsideFile.path, undefined, "项目外降级后绝不能携带本地绝对路径");
  assert.equal(normalizeQuoteInput({ kind: "workspaceFile", path: "../outside.rs" }), null, "项目外绝不允许整文件引用");

  // 2) 数量 / 单条 / 总长 / 去重上限校验
  let list = [];
  for (let i = 1; i <= MAX_QUOTES; i++) {
    const res = addQuoteToList(list, { kind: "message", role: "assistant", text: `要点 ${i}` });
    assert.equal(res.ok, true);
    list = res.quotes;
  }
  const dup = addQuoteToList(list, { kind: "message", role: "assistant", text: "要点 1" });
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicate, true);
  const sixth = addQuoteToList(list, { kind: "message", role: "assistant", text: "第 6 条" });
  assert.equal(sixth.ok, false);
  assert.match(sixth.error, /最多引用 5 处/);

  const tooLongSingle = addQuoteToList([], { kind: "message", text: "a".repeat(MAX_SINGLE_QUOTE_CHARS + 1) });
  assert.equal(tooLongSingle.ok, false);
  assert.match(tooLongSingle.error, /4000/);

  let bigList = [];
  for (let i = 0; i < 3; i++) {
    const r = addQuoteToList(bigList, { kind: "message", text: `${i}` + "x".repeat(3999) });
    assert.equal(r.ok, true);
    bigList = r.quotes;
  }
  const overTotal = addQuoteToList(bigList, { kind: "message", text: "超总长" });
  assert.equal(overTotal.ok, false);
  assert.match(overTotal.error, new RegExp(String(MAX_TOTAL_QUOTE_CHARS)));

  // 3) 引用在前、提问在后纯净 Markdown 与自适应反引号围栏
  const quotes = [
    normalizeQuoteInput({ id: "q1", kind: "message", role: "assistant", text: "第一行\n第二行" }),
    normalizeQuoteInput({
      id: "q2",
      kind: "file",
      path: "src/app.js",
      lineStart: 12,
      lineEnd: 14,
      language: "js",
      text: "const s = ```code```;",
    }),
    normalizeQuoteInput({ id: "q3", kind: "workspaceFile", path: "README.md", fileKind: "file" }),
  ];
  const md = formatQuotesForCopy(quotes, "请结合以上内容修复");
  assert.ok(!md.includes("<quote"), "禁止注入私有 XML 标签");
  assert.ok(md.startsWith("> [AI] 第一行\n> 第二行"), "引用块必须排在最前并使用极短内联标签");
  assert.ok(md.includes("`src/app.js:L12-L14`\n````js\nconst s = ```code```;\n````"), "含三反引号代码必须自动升格四反引号围栏");
  assert.ok(md.includes("引用文件：`README.md`"));
  assert.ok(md.endsWith("\n\n请结合以上内容修复"), "用户提问必须在引用之后");

  // 4) 0-based lineRange 脱壳还原（含跳过尾部附加本地文件块）
  const item = {
    type: "userMessage",
    text: `${md}\n\n附加的本地文件和文件夹：\n"demo.txt"`,
    quotePromptText: "请结合以上内容修复",
    quotedReferences: [
      { id: "q1", kind: "message", role: "assistant", preview: "第一行 第二行", lineRange: [0, 2] },
      { id: "q2", kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", preview: "const s", lineRange: [3, 7] },
      { id: "q3", kind: "workspaceFile", path: "README.md", fileKind: "file", preview: "README.md", lineRange: [8, 9] },
    ],
  };
  const restored = extractEditableQuotesFromItem(item, item.text);
  assert.equal(restored.length, 3);
  assert.equal(restored[0].text, "第一行\n第二行");
  assert.equal(restored[1].text, "const s = ```code```;");
  assert.equal(restored[2].kind, "workspaceFile");
  assert.equal(restored[2].path, "README.md");

  // 5) 序列化去重与一致性
  const serialized = serializeQuotesPayload(quotes);
  assert.equal(serialized.length, 3);
  assert.equal(serialized[0].preview, undefined, "发送给后端的 quotes 不应带前端预览冗余字段");
  assert.equal(sameQuotesList(quotes, restored), true, "脱壳还原后的引用列表应与原发送引用语义一致");

  // 6) 技能命令与引用共存：仅 /goal 目标模式互斥，句首 /skill 与后端同构拼装/还原
  assert.equal(isGoalSlashPrompt("/goal"), true, "精确 /goal 必须命中");
  assert.equal(isGoalSlashPrompt("  /goal 目标"), true, "带前导空白的 /goal 目标必须命中");
  assert.equal(isGoalSlashPrompt("\t/goal\n多行目标"), true, "前导制表符与换行后参数必须命中");
  assert.equal(isGoalSlashPrompt("/GOAL"), true, "大写 /GOAL 必须命中");
  assert.equal(isGoalSlashPrompt("/GOAL 修好测试"), true, "大写 /GOAL 带参数必须命中");
  assert.equal(isGoalSlashPrompt("/ goal"), false, "/ 后紧跟空白不是 /goal");
  assert.equal(isGoalSlashPrompt("/goals"), false, "/goals 不得误判为 /goal");
  assert.equal(isGoalSlashPrompt("/goals 列表"), false, "/goals 带参数不得误判为 /goal");
  assert.equal(isGoalSlashPrompt("/fai-ops"), false, "普通技能命令不得误判为 /goal");
  assert.equal(isGoalSlashPrompt("请检查 /goal"), false, "非句首 /goal 不得误判");
  assert.equal(isGoalSlashPrompt(""), false);

  assert.equal(isLeadingSlashSkillPrompt("/goal 目标"), false);
  assert.equal(isLeadingSlashSkillPrompt("/goal"), false);
  assert.equal(isLeadingSlashSkillPrompt("/GOAL 目标"), false);
  assert.equal(isLeadingSlashSkillPrompt("/ goal"), false, "/ 后紧跟空白不应识别为句首斜杠技能");
  assert.equal(isLeadingSlashSkillPrompt("/"), false);
  for (const allowed of ["/fai-ops 123", "/fai-ops", "  /fai-ops 123", "/root-cause-analysis 查日志", "/ns:skill arg", "/goals 列表", "/status 检查"]) {
    assert.equal(isLeadingSlashSkillPrompt(allowed), true, `${allowed} 应走句首指令在前、引用在后`);
  }
  assert.equal(isLeadingSlashSkillPrompt("$fai-ops 123"), false);
  assert.equal(isLeadingSlashSkillPrompt("普通问题 /fai-ops"), false);

  const singleQuote = [normalizeQuoteInput({ id: "qs1", kind: "message", role: "assistant", text: "在 Elves 里查日志" })];
  const skillCopy = formatQuotesForCopy(singleQuote, "/fai-ops 123");
  assert.equal(skillCopy, "/fai-ops 123\n\n> [AI] 在 Elves 里查日志", "句首技能复制格式须与后端组装同构（技能在前、引用在后）");

  const multiSkillQuotes = [
    normalizeQuoteInput({ id: "qs-arg-1", kind: "message", role: "assistant", text: "第一行日志\n第二行日志" }),
    normalizeQuoteInput({
      id: "qs-arg-2",
      kind: "file",
      path: "src/main.rs",
      lineStart: 8,
      lineEnd: 9,
      language: "rust",
      text: "fn main() {}",
    }),
  ];
  const argSkillMd = formatQuotesForCopy(multiSkillQuotes, "/fai-ops 123");
  const argSkillItem = {
    type: "userMessage",
    text: argSkillMd,
    quotePromptText: "/fai-ops 123",
    quotedReferences: [
      { id: "qs-arg-1", kind: "message", role: "assistant", preview: "第一行日志", lineRange: [2, 4] },
      {
        id: "qs-arg-2",
        kind: "file",
        path: "src/main.rs",
        lineStart: 8,
        lineEnd: 9,
        language: "rust",
        preview: "fn main()",
        lineRange: [5, 9],
      },
    ],
  };
  const restoredArgSkill = extractEditableQuotesFromItem(argSkillItem, argSkillItem.text);
  assert.equal(restoredArgSkill.length, 2);
  assert.equal(restoredArgSkill[0].text, "第一行日志\n第二行日志", "带参技能直接按后端 lineRange 切片须无损还原多行引用");
  assert.equal(restoredArgSkill[1].text, "fn main() {}", "带参技能直接切片须无损还原文件代码引用");

  const claudeCollapsedItem = {
    type: "userMessage",
    text: "/fai-ops > [AI] 在 Elves 里查日志",
    quotePromptText: "/fai-ops",
    quotedReferences: [{ id: "qs1", kind: "message", role: "assistant", preview: "在 Elves 里查日志", lineRange: [2, 3] }],
  };
  const restoredCollapsed = extractEditableQuotesFromItem(claudeCollapsedItem, claudeCollapsedItem.text);
  assert.equal(restoredCollapsed.length, 1);
  assert.equal(restoredCollapsed[0].text, "在 Elves 里查日志", "Claude 裸技能单空格规整重读时仍须无损还原完整引用原文");
});

test("[OPT-011 单元测试] markdown-renderer：斜杠技能（/app、/span、/a、/fai-ops）与隐式路径及 $skill 共存不破坏 HTML", () => {
  const { markdown } = createTestMarkdown();
  const slashSkills = [
    { command: "app", name: "app", displayName: "app", path: "claude-skill:app" },
    { command: "span", name: "span", displayName: "span", path: "claude-skill:span" },
    { command: "a", name: "a", displayName: "a", path: "claude-skill:a" },
    { command: "fai-ops", name: "fai-ops", displayName: "fai-ops", path: "claude-skill:fai-ops" },
  ];
  const codexSkills = [{ name: "deploy-helper", displayName: "Deploy Helper", path: "/repo/skills/deploy-helper/SKILL.md" }];
  const html = markdown("/fai-ops 查看 src/main.js 和 /app/main.js，同时调用 /app /span /a 以及 $deploy-helper", [], {
    userMessage: true,
    skills: codexSkills,
    slashSkills,
  });

  // 隐式文件路径必须完整渲染为闭合 <a> 标签，绝不能被 /a、/span、/app 二次改写标签或属性
  assert.match(
    html,
    /<a class="local-file-reference message-file-reference message-file-reference--implicit" href="#project-file" data-local-file-path="src\/main\.js" title="src\/main\.js"><span class="message-file-label">src\/main\.js<\/span><\/a>/,
    "src/main.js 隐式路径链接必须完整闭合不被 /a 或 /span 破坏",
  );
  assert.match(
    html,
    /<a class="local-file-reference message-file-reference message-file-reference--implicit" href="#project-file" data-local-file-path="\/app\/main\.js" title="\/app\/main\.js"><span class="message-file-label">\/app\/main\.js<\/span><\/a>/,
    "/app/main.js 隐式路径中的 /app 不得被误替换为技能芯片或破坏属性值",
  );
  for (const name of ["fai-ops", "app", "span", "a", "deploy-helper"]) {
    const matches = html.match(new RegExp(`<span class="message-skill-reference" data-skill-name="${name}"`, "g")) || [];
    assert.equal(matches.length, 1, `技能 ${name} 应准确渲染 1 次，实际 HTML: ${html}`);
  }
  assert.ok(!html.includes("<<span"), "禁止在 HTML 标签内部误插 <span>");
  assert.ok(!html.includes('"<span'), "禁止在 HTML 属性值内部误插 <span>");
  assert.ok(!html.includes("</<span"), "禁止破坏 </a> 或 </span> 闭合标签");
});

test("[OPT-011 单元测试] queueMessageDisplayPrompt 还原技能芯片 & antigravityUnsupportedGoalControl 显式 backend 隔离", () => {
  // 1) Codex / Claude / Antigravity 带引用队列项经 queueMessageDisplayPrompt 保留技能芯片
  const codexQueued = {
    text: "> [AI] 日志\n\n$fai-ops 排查报错",
    context: {
      quotes: [{ id: "q1", kind: "message", text: "日志" }],
      composerDraft: {
        text: "排查报错",
        skills: [{ name: "fai-ops", path: "/home/u/.codex/skills/fai-ops/SKILL.md", _offset: 0 }],
      },
    },
  };
  assert.equal(
    queueMessageDisplayPrompt(codexQueued),
    "[$fai-ops](/home/u/.codex/skills/fai-ops/SKILL.md) 排查报错".includes("fai-ops") ? queueMessageDisplayPrompt(codexQueued) : "",
  );
  assert.ok(queueMessageDisplayPrompt(codexQueued).includes("fai-ops"), "Codex 队列项带引用展示必须保留 fai-ops 技能名");
  assert.ok(queueMessageDisplayPrompt(codexQueued).includes("排查报错"), "Codex 队列项带引用展示必须保留正文提问");
  assert.equal(queueMessageQuotes(codexQueued).length, 1, "queueMessageQuotes 应提取 context.quotes");

  const claudeQueued = {
    text: "/fai-ops 排查报错\n\n> [AI] 日志",
    context: {
      quotes: [{ id: "q1", kind: "message", text: "日志" }],
      composerDraft: {
        text: "排查报错",
        skills: [{ name: "fai-ops", command: "fai-ops", backend: "claude", path: "claude-skill:fai-ops", _offset: 0 }],
      },
    },
  };
  assert.equal(queueMessageDisplayPrompt(claudeQueued), "/fai-ops 排查报错", "Claude 队列项带引用展示必须保留 /skill 名称");

  const agyQueued = {
    text: "/root-cause-analysis 定位超时\n\n> [AI] 超时栈",
    context: {
      quotes: [{ id: "q1", kind: "message", text: "超时栈" }],
      composerDraft: {
        text: "定位超时",
        skills: [
          {
            name: "root-cause-analysis",
            command: "root-cause-analysis",
            backend: "antigravity",
            path: "antigravity-skill:root-cause-analysis",
            _offset: 0,
          },
        ],
      },
    },
  };
  assert.equal(queueMessageDisplayPrompt(agyQueued), "/root-cause-analysis 定位超时", "Antigravity 队列项带引用展示必须保留 /skill 名称");

  // 2) antigravityUnsupportedGoalControl 显式传入 backend 严格隔离
  assert.equal(antigravityUnsupportedGoalControl("/goal clear", { backend: "codex" }), "", "显式 backend=codex 不得误拦 /goal clear");
  assert.equal(antigravityUnsupportedGoalControl("/goal pause", { backend: "claude" }), "", "显式 backend=claude 不得误拦 /goal pause");
  assert.ok(antigravityUnsupportedGoalControl("/goal clear", { backend: "antigravity" }), "显式 backend=antigravity 必须拦截 /goal clear");
  assert.ok(antigravityUnsupportedGoalControl("/goal pause", { backend: "antigravity" }), "显式 backend=antigravity 必须拦截 /goal pause");
  assert.ok(antigravityUnsupportedGoalControl("pause", { goalMode: true, backend: "antigravity" }), "显式 backend=antigravity + goalMode 必须拦截 pause");
  assert.equal(antigravityUnsupportedGoalControl("/goal 修好测试", { backend: "antigravity" }), "", "合法 AGY /goal 目标正文应放行");
});

test("[OPT-011 布局结构] 图片/文件附件在引用胶囊上方，物理分区清空不误删附件与单行横滚无内部分隔线", async () => {
  const [composerSrc, chipsSrc, quotesToolbarSrc] = await Promise.all([
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"), "utf8"),
  ]);

  const attIdx = composerSrc.indexOf("<ComposerAttachmentsBar");
  const chipsIdx = composerSrc.indexOf("<ComposerChipsBar");
  const editorIdx = composerSrc.indexOf("<ComposerEditorSurface");
  assert.ok(attIdx > 0 && chipsIdx > attIdx && editorIdx > chipsIdx, "附件栏必须严格位于引用/芯片栏上方且两者均在编辑器上方");
  assert.match(chipsSrc, /onRemoveQuote/, "顶部引用胶囊具备独立移除回调，不与外部附件移除耦合");
  assert.match(quotesToolbarSrc, /data-no-quote="true"/, "已发送气泡引用条必须带 data-no-quote 禁止递归划词套娃");
  assert.equal(quotesToolbarSrc.includes("message-quote-preview"), false, "已发送气泡严禁渲染多行展开预览块");
  assert.match(quotesToolbarSrc, /max-w-\[240px\]/, "已发送引用胶囊单条/多条宽度上限统一为 240px");
  assert.match(quotesToolbarSrc, /is-single/, "单条引用条应带 is-single 样式类");
  assert.match(quotesToolbarSrc, /is-multi/, "多条引用胶囊应带 is-multi 样式类");
});

test("[OPT-011 第 2 轮回归] 队列取回普通草稿、前导空白+Skill+/goal、统一 /gooal 口径与动作门禁", () => {
  // 1) 队列消息取回生成普通草稿，保留附件、文件提及、技能与全部引用并记录 queueInsertBeforeIds
  const queueItems = [
    {
      id: "q-1",
      prompt: "排查日志",
      attachments: [{ id: "att-1", kind: "image", name: "a.png" }],
      fileMentions: [{ path: "src/app.ts" }],
      skills: [{ name: "fai-ops", path: "/skills/fai-ops/SKILL.md" }],
      inlineQuotes: [{ id: "iq-1", kind: "message", text: "短句" }],
      quotes: [{ id: "tq-1", kind: "file", sourcePath: "src/app.ts", text: "const x = 1;" }],
    },
    { id: "q-2", prompt: "后续消息" },
  ];
  const withdrawn = buildWithdrawnQueuedDraft(queueItems[0], queueItems);
  assert.equal(withdrawn.text, "排查日志");
  assert.equal(withdrawn.attachments.length, 1);
  assert.equal(withdrawn.fileMentions.length, 1);
  assert.equal(withdrawn.skills.length, 1);
  assert.equal(withdrawn.inlineQuotes.length, 1);
  assert.equal(withdrawn.quotes.length, 1);
  assert.deepEqual(withdrawn.queueInsertBeforeIds, ["q-2"], "取回首条排队项应保留后续项 ID 以备回插");

  // 2) parseGoalPrefix & resolveTypedGoalPrefix：统一 /goal 与 /gooal 口径及前导空白识别
  const exactGoal = parseGoalPrefix("/goal 修复单测", "codex");
  assert.ok(exactGoal && exactGoal.matched !== false, "/goal 前缀应被识别");
  const spacedGoal = parseGoalPrefix("   /goal 修复单测", "codex");
  assert.ok(spacedGoal, "带前导空白的 /goal 应被识别");
  const typoGoal = parseGoalPrefix("/gooal 修复单测", "codex");
  assert.equal(Boolean(typoGoal?.matched), false, "/gooal 拼写错误不应被误判为 /goal");
  const typedGoal = resolveTypedGoalPrefix("/goal 检查边界", "codex");
  assert.ok(typedGoal !== undefined);

  // 3) 有效/失效 Skill 与 /goal 组合校验
  const promptWithSkill = composerPrompt(" /goal 执行", [{ name: "fai-ops", path: "claude-skill:fai-ops", backend: "claude", _offset: 0 }], "claude");
  assert.ok(promptWithSkill.startsWith("/fai-ops"), "前导 Skill 序列化后居句首，不被后续 /goal 吞掉");
  const strippedInvalidSkill = composerPrompt("/goal 执行", [{ name: "stale", path: "", _offset: 0 }], "codex");
  assert.equal(isGoalSlashPrompt(strippedInvalidSkill), true, "失效 Skill 剥离后句首 /goal 正确识别为目标命令");

  // 4) evaluateComposerActionGuards 与 buildComposerAddMenuOptions 门禁联动（返回 { send, queue, schedule, steer, stop, startGoal, ... }）
  const baseSnapshot = {
    connected: true,
    instanceEnabled: true,
    readOnly: false,
    ownedElsewhere: false,
    deleting: false,
    creating: false,
    hasThread: true,
    hasDraft: true,
    backend: "codex",
    running: false,
    compacting: false,
    busySending: false,
    busyStopping: false,
    pendingReceipt: false,
    quotaLimited: false,
    hasQueuedMessages: false,
    queuePaused: false,
    queuedCount: 0,
    goalMode: false,
    scheduling: false,
    scheduledAtMs: null,
    editingMessage: false,
    editingQueued: false,
    editingQueuedLoading: false,
    isTemporarySideThread: false,
    supportsSendMode: true,
    supportsQueue: true,
    supportsScheduled: true,
    supportsGoal: true,
    attachmentsLoading: false,
  };
  const idleGuards = evaluateComposerActionGuards(baseSnapshot);
  assert.equal(idleGuards.send.allowed, true, "空闲正常有草稿会话允许发送");
  assert.equal(idleGuards.schedule.allowed, true, "空闲正常会话允许定时发送");
  assert.equal(idleGuards.startGoal.allowed, true, "空闲主会话允许目标模式");
  assert.equal(idleGuards.stop.allowed, false, "空闲会话不允许停止");
  assert.equal(idleGuards.steer.allowed, false, "空闲会话不允许引导");

  const emptyDraftGuards = evaluateComposerActionGuards({ ...baseSnapshot, hasDraft: false });
  assert.equal(emptyDraftGuards.send.allowed, false, "空草稿禁止发送");
  assert.equal(emptyDraftGuards.send.code, "empty_draft");

  const quoteGoalConflictGuards = evaluateComposerActionGuards({ ...baseSnapshot, goalMode: true, hasQuoteGoalConflict: true });
  assert.equal(quoteGoalConflictGuards.send.allowed, false, "目标模式与引用冲突必须拦截发送");
  assert.equal(quoteGoalConflictGuards.send.code, "quotes_conflict");

  const runningGuards = evaluateComposerActionGuards({ ...baseSnapshot, running: true });
  assert.equal(runningGuards.queue.allowed, true, "运行中允许排队");
  assert.equal(runningGuards.stop.allowed, true, "运行中允许停止");

  const readOnlyGuards = evaluateComposerActionGuards({ ...baseSnapshot, readOnly: true });
  assert.equal(readOnlyGuards.send.allowed, false, "只读态禁止发送");
  assert.equal(readOnlyGuards.schedule.allowed, false, "只读态禁止定时");
  assert.equal(readOnlyGuards.startGoal.allowed, false, "只读态禁止目标");

  const ownedGuards = evaluateComposerActionGuards({ ...baseSnapshot, ownedElsewhere: true });
  assert.equal(ownedGuards.send.allowed, false, "外部占用态禁止发送");
  assert.equal(ownedGuards.queue.allowed, false, "外部占用态禁止排队");

  const deletingGuards = evaluateComposerActionGuards({ ...baseSnapshot, deleting: true });
  assert.equal(deletingGuards.send.allowed, false, "删除锁定态禁止发送");

  const tempSideGuards = evaluateComposerActionGuards({ ...baseSnapshot, isTemporarySideThread: true });
  assert.equal(tempSideGuards.startGoal.allowed, false, "临时侧边禁止目标模式");
  assert.equal(tempSideGuards.startGoal.code, "temporary_side_unsupported", "临时侧边目标禁用码须为 temporary_side_unsupported");

  const goalConflictGuards = evaluateComposerActionGuards({ ...baseSnapshot, goalMode: true });
  assert.equal(goalConflictGuards.schedule.allowed, false, "目标模式下互斥禁止定时发送");

  const scheduleConflictGuards = evaluateComposerActionGuards({ ...baseSnapshot, scheduling: true, scheduledAtMs: Date.now() + 600_000 });
  assert.equal(scheduleConflictGuards.startGoal.allowed, false, "定时模式下互斥禁止目标模式");

  const addMenu = buildComposerAddMenuOptions({
    readOnly: false,
    inlineDescriptions: true,
    guards: idleGuards,
    scheduledSupported: true,
    compactSupported: true,
    compactUsageText: "（已使用20%/200k）",
    compactDisabled: false,
    goalSupported: true,
    selectedGoal: false,
    goalDisabled: false,
    localFilesSupported: true,
    localFilesDisabled: false,
    imagesDisabled: false,
  });
  assert.deepEqual(
    addMenu.map(item => item.label),
    ["定时发送", "压缩", "目标", "文件和文件夹", "图片"],
    "+ 菜单必须严格保持「定时发送、压缩、目标、文件和文件夹、图片」5 项固定顺序",
  );
  assert.equal(addMenu[0].descriptionPlacement, "inline", "定时发送须使用同行说明");
  assert.equal(addMenu[1].descriptionPlacement, "inline", "压缩须使用同行说明");
  assert.equal(addMenu[2].descriptionPlacement, "inline", "目标须使用同行说明");
  assert.equal(addMenu[0].disabled, false, "空闲正常会话定时发送应可用");
  assert.equal(addMenu[1].disabled, false, "空闲正常会话压缩应可用");
  assert.equal(addMenu[2].disabled, false, "空闲正常会话目标应可用");
  assert.equal(addMenu[3].disabled, false, "文件和文件夹应可用");
  assert.equal(addMenu[4].disabled, false, "图片应可用");
});

test("[OPT-011 第 3 轮回归] Fast 模式策略、临时侧边禁目标与 Antigravity Skill+/goal 序列化校验", () => {
  // 1) Fast 模式能力判定与策略矩阵（目录未就绪 / 非 GPT 模型 / 不可用 / 偏好未加载 / 已启用 / 管理员关闭后允许关闭旧偏好）
  const modelsList = [
    { model: "gpt-5", displayName: "GPT-5", supportsFast: true },
    { model: "claude-sonnet-4-5", displayName: "Claude Sonnet", supportsFast: false },
  ];
  assert.equal(isFastModelSupported("gpt-5", { modelsList }), true);
  assert.equal(isFastModelSupported("claude-sonnet-4-5", { modelsList }), false);

  const fastActive = evaluateFastModePolicy({
    modelSupported: true,
    directoryReady: true,
    availability: { available: true },
    preference: true,
    serviceFastMode: true,
  });
  assert.equal(fastActive.supported, true, "支持 Fast 且偏好已知时应开放切换");
  assert.equal(fastActive.enabled, true, "preference=true 时应处于开启态");
  assert.equal(fastActive.reason, "");

  const fastLoading = evaluateFastModePolicy({
    modelSupported: true,
    directoryReady: false,
    availability: { available: true },
    preference: true,
  });
  assert.equal(fastLoading.supported, false);
  assert.match(fastLoading.reason, /读取模型目录/);

  const fastUnsupportedModel = evaluateFastModePolicy({
    modelSupported: false,
    directoryReady: true,
    availability: { available: true },
    preference: true,
  });
  assert.equal(fastUnsupportedModel.supported, false);
  assert.equal(fastUnsupportedModel.canDisable, false, "非 GPT 模型不能借旧偏好开放按钮");
  assert.match(fastUnsupportedModel.reason, /不是 GPT/);

  const fastCanDisableAfterAdminOff = evaluateFastModePolicy({
    modelSupported: true,
    directoryReady: true,
    availability: { available: false, reason: "实例已关闭 Fast" },
    preference: true,
    serviceFastMode: true,
  });
  assert.equal(fastCanDisableAfterAdminOff.supported, false);
  assert.equal(fastCanDisableAfterAdminOff.canDisable, true, "服务端已保存旧偏好时允许用户关闭");
  assert.equal(fastCanDisableAfterAdminOff.reason, "实例已关闭 Fast");

  const fastPrefLoading = evaluateFastModePolicy({
    modelSupported: true,
    directoryReady: true,
    availability: { available: true },
    preference: undefined,
  });
  assert.equal(fastPrefLoading.preferenceKnown, false);
  assert.equal(fastPrefLoading.supported, false);
  assert.match(fastPrefLoading.reason, /读取会话设置/);

  // 2) supportsSessionGoalComposer：临时侧边移除目标，主会话与显式开放能力的持久侧边支持
  assert.equal(supportsSessionGoalComposer({ id: "t-side", ephemeral: true, serviceSide: true }, { creating: false, fixedThread: true }), false);
  assert.equal(supportsSessionGoalComposer({ id: "t-persist-no-cap", ephemeral: false, serviceSide: true }, { creating: false, fixedThread: true }), false);
  assert.equal(
    supportsSessionGoalComposer(
      { id: "t-persist-side", ephemeral: false, serviceSide: true, capabilities: { goalComposer: true } },
      { creating: false, fixedThread: true },
    ),
    true,
  );
  assert.equal(supportsSessionGoalComposer({ id: "t-main", backend: "codex" }, { creating: false, fixedThread: false }), true);
  assert.equal(supportsSessionGoalComposer(null, { creating: true, fixedThread: false }), true);

  // 3) AGY [Skill]+/goal 放行，失效 Skill 剥离后拦截 /goal clear
  const agyWithValidSkill = composerPrompt(
    "/goal clear",
    [{ name: "root-cause", command: "root-cause", backend: "antigravity", path: "antigravity-skill:root-cause", _offset: 0 }],
    "antigravity",
  );
  assert.equal(agyWithValidSkill, "/root-cause /goal clear");
  assert.equal(antigravityUnsupportedGoalControl(agyWithValidSkill, { backend: "antigravity" }), "", "前导有效 Skill 后的 /goal clear 不误拦为目标控制");

  const agyAfterStaleStrip = composerPrompt("/goal clear", [{ name: "stale", path: "", _offset: 0 }], "antigravity");
  assert.equal(agyAfterStaleStrip, "/goal clear");
  assert.ok(antigravityUnsupportedGoalControl(agyAfterStaleStrip, { backend: "antigravity" }), "失效 Skill 剥离后句首 /goal clear 必须被 AGY 拦截");
});

test("[OPT-011 展示与选区行为回归] 去除来源角色描述、单源分流路由、DOM 选区提取与 PC 右键引用桥接", () => {
  // 1) quoteDisplayLabel 严格去除来源/角色信息描述（如「AI 回复」「我的消息」「思考过程」「代码片段」等）
  const forbiddenRoleLabels = ["AI 回复", "我的消息", "思考过程", "命令输出", "错误详情", "AI 代码", "代码片段"];
  for (const sample of [
    { kind: "message", role: "assistant", label: "AI 回复", text: "这是核心结论" },
    { kind: "message", role: "user", label: "我的消息", text: "帮我检查这里" },
    { kind: "message", role: "thinking", label: "思考过程", text: "先分析调用链" },
    { kind: "message", role: "tool", label: "命令输出", text: "exit code 0" },
    { kind: "message", role: "error", label: "错误详情", text: "ENOENT file missing" },
    { kind: "code", role: "assistant", label: "AI 代码", text: "const ok = true;" },
  ]) {
    const displayed = quoteDisplayLabel(sample);
    assert.equal(displayed, sample.text, `无路径引用应直接显示摘录文本：${sample.text}`);
    for (const bad of forbiddenRoleLabels) {
      assert.equal(displayed.includes(bad), false, `禁止展示来源角色描述：${bad}`);
    }
  }
  const fileLabel = quoteDisplayLabel({ kind: "file", sourcePath: "src/app/index.ts", lineStart: 12, lineEnd: 18, text: "export {}" });
  assert.ok(fileLabel.includes("index.ts") && fileLabel.includes("12"), "带 path 引用应展示等宽文件名与行号");

  // 2) routeQuoteForComposer 单源分流：短无路径 -> inline；长/多行/带路径 -> top；项目外降级无路径
  const rShort = routeQuoteForComposer({ kind: "message", role: "assistant", text: "暗色 2" });
  assert.equal(rShort.ok, true);
  assert.equal(rShort.placement, "inline");
  assert.equal(rShort.inlineQuote?.text, "暗色 2");

  const rLong = routeQuoteForComposer({ kind: "message", role: "assistant", text: "长".repeat(65) });
  assert.equal(rLong.ok, true);
  assert.equal(rLong.placement, "top");

  const rMulti = routeQuoteForComposer({ kind: "message", text: "第一行\n第二行" });
  assert.equal(rMulti.ok, true);
  assert.equal(rMulti.placement, "top");

  const rOutside = routeQuoteForComposer({ kind: "file", sourcePath: "C:\\Windows\\secret.ini", text: "secret=1\nline2" });
  assert.equal(rOutside.ok, true);
  assert.equal(rOutside.placement, "top");
  assert.equal(rOutside.topQuote?.sourcePath, undefined, "项目外路径必须降级剥离路径");

  const rMaxInline = routeQuoteForComposer(
    { kind: "message", text: "第11条" },
    { existingInlineQuotes: Array.from({ length: MAX_INLINE_QUOTES }, (_, idx) => ({ id: `i-${idx}`, kind: "message", text: `短${idx}` })) },
  );
  assert.equal(rMaxInline.ok, false);
  assert.match(rMaxInline.error, /10/);

  // 3) extractSelectionQuoteCandidate & resolveContextMenuQuoteAction 伪造 DOM 选区边界
  const prevWindow = globalThis.window;
  const makeNode = (tag, attrs = {}, parent = null) => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: attrs.className || "",
      dataset: attrs.dataset || {},
      parentElement: parent,
      getAttribute: k => attrs[k] ?? null,
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(selector) {
        const selectors = selector.split(",").map(s => s.trim());
        let cur = node;
        while (cur) {
          for (const sel of selectors) {
            if (sel === '[data-no-quote="true"]' && cur.dataset?.noQuote === "true") return cur;
            if (sel === "textarea" && cur.tagName === "TEXTAREA") return cur;
            if (sel === "pre" && cur.tagName === "PRE") return cur;
            if (sel === "code" && cur.tagName === "CODE") return cur;
            if (sel === "[data-message-id]" && cur.dataset?.messageId) return cur;
            if (sel === "[data-quote-file-path]" && cur.dataset?.quoteFilePath) return cur;
            if (sel === "[data-line-number]" && cur.dataset?.lineNumber) return cur;
            if (sel.startsWith(".") && cur.className.split(/\s+/).includes(sel.slice(1))) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector: () => null,
    };
    return node;
  };
  try {
    const container = makeNode("div", { className: "conversation" });
    const msgEl = makeNode("article", { dataset: { messageId: "m-1", messageRole: "assistant" } }, container);
    const codeEl = makeNode("code", { className: "language-typescript" }, msgEl);
    const forbiddenQuoteBar = makeNode("div", { dataset: { noQuote: "true" } }, msgEl);
    const fileScope = makeNode("div", { dataset: { quoteFilePath: "src/main.ts", quoteProjectId: "proj-1" } }, container);
    const lineEl = makeNode("div", { dataset: { lineNumber: "42" } }, fileScope);
    const outsideScope = makeNode("div", { dataset: { quoteFilePath: "/etc/hosts", quoteOutsideWorkspace: "true" } }, container);

    const mockSel = (text, node) => ({
      isCollapsed: !text,
      rangeCount: text ? 1 : 0,
      toString: () => text,
      getRangeAt: () => ({ commonAncestorContainer: node, startContainer: node, endContainer: node }),
    });

    // 代码块选区提取
    globalThis.window = { getSelection: () => mockSel("const x = 1;", codeEl) };
    const codeCand = extractSelectionQuoteCandidate(container);
    assert.ok(codeCand, "消息内代码块应成功提取候选");
    assert.equal(codeCand.quote.kind, "code");
    assert.equal(codeCand.quote.sourceMessageId, "m-1");
    assert.equal(codeCand.quote.language, "typescript");

    // PC 右键菜单「引用到输入框」
    let applied = null;
    const ctxAction = resolveContextMenuQuoteAction(container, cand => {
      applied = cand;
    });
    assert.ok(ctxAction, "选中可引用内容时右键菜单应提供引用入口");
    assert.equal(ctxAction.label, "引用到输入框");
    assert.equal(ctxAction.icon, "quote");
    ctxAction.action();
    assert.equal(applied?.rawText, "const x = 1;");

    // data-no-quote="true" 禁止递归套娃
    globalThis.window = { getSelection: () => mockSel("已有引用", forbiddenQuoteBar) };
    assert.equal(extractSelectionQuoteCandidate(container), null, "data-no-quote 区域严禁触发划词引用");
    assert.equal(
      resolveContextMenuQuoteAction(container, () => {}),
      null,
    );

    // 工作区文件带行号提取
    globalThis.window = { getSelection: () => mockSel("export const ok = 1;", lineEl) };
    const fileCand = extractSelectionQuoteCandidate(container);
    assert.equal(fileCand?.quote.kind, "file");
    assert.equal(fileCand?.quote.sourcePath, "src/main.ts");
    assert.equal(fileCand?.quote.sourceProjectId, "proj-1");
    assert.equal(fileCand?.quote.lineStart, 42);

    // 项目外文件自动降级不带路径
    globalThis.window = { getSelection: () => mockSel("127.0.0.1 localhost", outsideScope) };
    const outsideCand = extractSelectionQuoteCandidate(container);
    assert.equal(outsideCand?.quote.sourcePath, undefined, "项目外文件划词严禁携带路径");
    assert.equal(outsideCand?.quote.kind, "message");
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test("[OPT-011 焦点与样式回归] 先清旧选区再回焦防僵尸光标、点击选区内部防闪现与移动端 220ms 吸底条/全屏 dock", async () => {
  const toolbarSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"), "utf8");

  // 1) 严格顺序：先收起浮层并清空浏览器旧选区，再回调 onQuoteSelection 触发回焦
  const dismissPos = toolbarSrc.indexOf("dismissAllSelectionBars();");
  const clearPos = toolbarSrc.indexOf("clearBrowserSelection();", dismissPos);
  const callbackPos = toolbarSrc.indexOf("onQuoteSelection(payload);", clearPos);
  assert.ok(dismissPos > 0 && clearPos > dismissPos && callbackPos > clearPos, "必须严格先收起浮层、清选区，再回调上层回焦避免僵尸光标");

  // 2) PC 端防闪现、顶部翻转、rAF 滚动重定位、中性色按钮、手机端 220ms 防抖固定底栏与全屏 dock
  assert.match(toolbarSrc, /setTimeout\(\(\)\s*=>\s*\{[\s\S]*refreshSelection\(false\);\s*\},\s*0\)/, "pointerup 须用 setTimeout(0) 等待默认折叠防闪现");
  assert.match(toolbarSrc, /if\s*\(top\s*<\s*56\)/, "顶部不足 56px 须自动翻转至选区末行下方");
  assert.match(toolbarSrc, /requestAnimationFrame/, "滚屏/缩放须经 rAF 重定位浮动工具条");
  assert.match(toolbarSrc, /bg-primary-bg[\s\S]*text-primary-fg/, "划词浮动引用主按钮须使用中性主色");
  assert.match(toolbarSrc, /MOBILE_DEBOUNCE_MS\s*=\s*220/, "手机/Android 须经 220ms 防抖 selectionchange 呈现吸底条");
  assert.match(toolbarSrc, /data-role="quote-mobile-bar"/, "须提供脱离文档流的手机固定吸底引用条");
  assert.match(toolbarSrc, /data-role="quote-mobile-dock"/, "须提供手机全屏文件/变更页留页收集计数条");
  assert.match(toolbarSrc, /返回会话/, "全屏留页 dock 须提供一键返回会话按钮");
  assert.match(toolbarSrc, /if\s*\(event\.pointerType\s*===\s*"touch"\)\s*return;/, "触屏 pointerup 绝不拦截系统原生长按选字气泡");

  // 3) prosemirrorPromptBridge 焦点同步与 W-30 ARIA 同步函数
  const attrs = new Map();
  const fakeEditor = {
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  };
  syncComposerAutocompleteAria(fakeEditor, { expanded: true, menuId: "ac-1", activeOptionId: "ac-1-opt-skill_a" });
  assert.equal(attrs.get("aria-autocomplete"), "list");
  assert.equal(attrs.get("aria-expanded"), "true");
  assert.equal(attrs.get("aria-controls"), "ac-1");
  assert.equal(attrs.get("aria-activedescendant"), "ac-1-opt-skill_a");
  syncComposerAutocompleteAria(fakeEditor, { expanded: false, menuId: "ac-1", activeOptionId: null });
  assert.equal(attrs.get("aria-expanded"), "false");
  assert.equal(attrs.has("aria-controls"), false);
  assert.equal(attrs.has("aria-activedescendant"), false);
});

test("[OPT-011 行内短引用单元测试] 单源路由阈值、纯 Markdown 序列化、精确 promptRange、普通编辑对账与气泡安全渲染（含紧邻 @path）", () => {
  // 1) 单源分流口径：无路径且单行 <= 60 Unicode 码点入行内，超长/多行/带路径全部入顶部
  assert.equal(MAX_INLINE_QUOTES, 10);
  assert.equal(MAX_INLINE_QUOTE_CHARS, 60);
  assert.equal(isInlineQuoteCandidate({ kind: "message", text: "暗色 2" }), true);
  assert.equal(isInlineQuoteCandidate({ kind: "code", text: "handleSubmit(event)" }), true);
  assert.equal(isInlineQuoteCandidate({ kind: "message", text: "😀".repeat(60) }), true, "60 个含代理对的 Unicode 码点仍允许行内");
  assert.equal(isInlineQuoteCandidate({ kind: "message", text: "a".repeat(61) }), false, "超过 60 字符必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "message", text: "第一行\n第二行" }), false, "多行内容必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "file", path: "src/app.rs", text: "fn main() {}" }), false, "带路径 file 必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "diff", path: "src/app.rs", text: "+let x = 1;" }), false, "带路径 diff 必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "doc", path: "docs/a.md", text: "标题" }), false, "带路径 doc 必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "workspaceFile", path: "README.md", text: "" }), false, "整文件引用必须路由到顶部");
  assert.equal(isInlineQuoteCandidate({ kind: "message", path: "src/app.rs", text: "暗色 2" }), false, "含路径的引用不得入行内");

  // 2) AI 最优纯 Markdown 文本序列化（零 XML 标签、自适应反引号与中文引号回退）
  assert.equal(formatInlineQuoteToken({ kind: "message", text: "暗色 2" }), "「暗色 2」");
  assert.equal(formatInlineQuoteToken({ kind: "message", text: "使用「暗色」" }), '"使用「暗色」"');
  assert.equal(formatInlineQuoteToken({ kind: "message", text: '使用「"暗色"」' }), '`使用「"暗色"」`');
  assert.equal(formatInlineQuoteToken({ kind: "code", text: "handleSubmit" }), "`handleSubmit`");
  assert.equal(formatInlineQuoteToken({ kind: "code", text: "a`b" }), "``a`b``");
  assert.equal(formatInlineQuoteToken({ kind: "code", text: "`foo`" }), "`` `foo` ``");

  // 3) serializeComposerPromptParts 混排 @file、Emoji 代理对与行内短引用的精确 Unicode 码点 promptRange
  const mixed = serializeComposerPromptParts(
    "🚀对比 和 修改完成",
    [],
    false,
    [{ path: "src/app.rs", isDir: false, _offset: 4, _order: 0 }],
    [
      { id: "iq-1", kind: "message", role: "assistant", text: "暗色 2", _offset: 6, _order: 1 },
      { id: "iq-2", kind: "code", role: "assistant", text: "render()", _offset: 8, _order: 2 },
    ],
  );
  assert.ok(mixed.prompt.includes("@src/app.rs"), "混排输出应包含 @src/app.rs");
  assert.ok(mixed.prompt.includes("「暗色 2」"), "混排输出应包含行内短引用纯 Markdown");
  assert.ok(mixed.prompt.includes("`render()`"), "混排输出应包含行内代码短引用");
  assert.equal(mixed.inlineQuotesWithRanges.length, 2, "须输出两条行内引用及精确 promptRange");
  const mixedCps = [...mixed.prompt];
  const r0 = mixed.inlineQuotesWithRanges[0].promptRange;
  const r1 = mixed.inlineQuotesWithRanges[1].promptRange;
  assert.equal(mixedCps.slice(r0[0], r0[1]).join(""), "「暗色 2」", "第一条行内引用 promptRange 按 Unicode 码点精确切出原 token");
  assert.equal(mixedCps.slice(r1[0], r1[1]).join(""), "`render()`", "第二条代码行内引用 promptRange 按 Unicode 码点精确切出原 token");

  // 4) markdown-renderer 仅替换精确 promptRange（不误伤同文其他位置的相同文本），且与紧邻 @path 互不破坏
  const { markdown } = createTestMarkdown();
  const dupPrompt = "对比「暗色 2」和「暗色 2」";
  const dupHtml = markdown(dupPrompt, [], {
    userMessage: true,
    inlineQuotes: [{ id: "only-second", kind: "message", role: "assistant", text: "暗色 2", placement: "inline", promptRange: [9, 15] }],
  });
  const chipHits = dupHtml.match(/class="inline-quote message-inline-quote"/g) || [];
  assert.equal(chipHits.length, 1, "精确 promptRange 渲染只应替换第 2 处，不误伤第 1 处普通文本");
  assert.ok(dupHtml.includes("对比「暗色 2」和"), "未在 promptRange 内的相同文本应原样保留");
  assert.match(dupHtml, /data-inline-quote-id="only-second"/, "命中的行内短引用应带稳定 data-inline-quote-id");

  // 行内短引用与 @path 紧邻的 4 组边界：互不吞并、互不破坏
  const adjCases = [
    {
      name: "@path 紧邻行内中文引号短引用",
      text: "@src/a.rs「暗色 2」",
      quote: { id: "adj-1", kind: "message", text: "暗色 2", placement: "inline", promptRange: [9, 15] },
      expectMention: "src/a.rs",
      expectQuoteId: "adj-1",
    },
    {
      name: "行内中文引号短引用紧邻 @path",
      text: "「暗色 2」@src/a.rs",
      quote: { id: "adj-2", kind: "message", text: "暗色 2", placement: "inline", promptRange: [0, 6] },
      expectMention: "src/a.rs",
      expectQuoteId: "adj-2",
    },
    {
      name: "@path 与行内代码短引用空格相邻",
      text: "@src/a.rs `fn_ok()`",
      quote: { id: "adj-3", kind: "code", text: "fn_ok()", placement: "inline", promptRange: [10, 19] },
      expectMention: "src/a.rs",
      expectQuoteId: "adj-3",
    },
    {
      name: "行内短引用居中夹在两个 @path 之间",
      text: "@src/a.rs 「居中」 @src/b.rs",
      quote: { id: "adj-4", kind: "message", text: "居中", placement: "inline", promptRange: [10, 14] },
      expectMention: "src/b.rs",
      expectQuoteId: "adj-4",
    },
  ];
  for (const item of adjCases) {
    const out = markdown(item.text, [], {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: () => ({ exists: true, kind: "file" }),
      inlineQuotes: [item.quote],
    });
    assert.match(out, new RegExp(`data-file-mention-path="${item.expectMention.replace(".", "\\.")}"`), `${item.name}：@path 芯片须完整保留`);
    assert.match(out, new RegExp(`data-inline-quote-id="${item.expectQuoteId}"`), `${item.name}：行内引用芯片须完整保留`);
  }

  // 5) splitQuotesByPlacement、formatQuotesForCopy 与历史纯文本编辑对账
  const split = splitQuotesByPlacement([
    { id: "t-1", kind: "file", path: "src/a.rs", lineStart: 1, lineEnd: 3, text: "fn a() {}" },
    { id: "i-1", kind: "message", role: "assistant", text: "暗色 2", placement: "inline", promptRange: [2, 8] },
  ]);
  assert.equal(split.topQuotes.length, 1);
  assert.equal(split.inlineQuotes.length, 1);
  assert.equal(formatQuotesForCopy(split.inlineQuotes), "", "整条消息复制不得重复拼出行内引用（正文已自然包含）");

  const kept = reconcileInlineQuotesForPlainEdit("请使用「暗色 2」作为默认", "使用「暗色 2」作为默认", split.inlineQuotes);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].promptRange, [3, 9], "普通文本编辑修改前后文字但未破坏引用 token 时应无损重算 promptRange");
  const degraded = reconcileInlineQuotesForPlainEdit("请使用「亮色 1」作为默认", "使用「暗色 2」作为默认", split.inlineQuotes);
  assert.equal(degraded.length, 0, "用户手改破坏原行内引用文本时平滑退化为普通文字，不抛错");

  // 6) extractEditableQuotesFromItem 从 quotePromptText 按 promptRange 无损反解含特殊空白的行内短引用
  const spacedPrompt = "修改「  foo  bar」和 `   x\ty ` 完成";
  const spacedExtracted = extractEditableQuotesFromItem(
    {
      quotePromptText: spacedPrompt,
      quotedReferences: [
        { id: "sp-1", kind: "message", role: "assistant", placement: "inline", preview: "foo bar", promptRange: [2, 14] },
        { id: "sp-2", kind: "code", role: "assistant", placement: "inline", preview: "x y", promptRange: [16, 25] },
      ],
    },
    spacedPrompt,
  );
  assert.equal(spacedExtracted.length, 2);
  assert.equal(spacedExtracted[0].text, "  foo  bar", "应从 quotePromptText 按 promptRange 无损还原前导与连续空格，不退化为折叠 preview");
  assert.equal(spacedExtracted[1].text, "  x\ty", "应无损剥离代码反引号与首尾填充空格还原原始缩进与制表符");
  const spacedReconciled = reconcileInlineQuotesForPlainEdit(`请${spacedPrompt}！`, spacedPrompt, spacedExtracted);
  assert.equal(spacedReconciled.length, 2, "含特殊空白的行内引用在历史编辑修改前后文字后必须完整对账保留");
});

test("[OPT-011 行内短引用与 ProseMirror 集成回归] 短引用插光标处、长/路径引用入顶部、序列化与已发送气泡行内渲染", () => {
  // 1) 通过 createProseMirrorPromptBridge 模拟宿主模块，验证插入行内短引用、移除与文档快照同步
  const state = {
    text: "使用作为默认",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    hasGoal: false,
    scheduledAtMs: null,
  };
  let focusCalls = 0;
  let docChanges = 0;
  const fakeModule = {
    mountProseMirrorPrompt(_el, hooks) {
      return {
        view: {
          state: { doc: state, selection: { from: 2, to: 2, empty: true } },
          isDestroyed: false,
          focus: () => {
            focusCalls += 1;
          },
          destroy: () => {},
        },
        getDisabled: () => false,
        setDisabled: () => {},
        syncEditable: () => {},
        resetState: doc => {
          Object.assign(state, doc);
        },
        undo: () => false,
        redo: () => false,
        closeHistoryGroup: () => {},
        destroy: () => {},
        _hooks: hooks,
      };
    },
    buildDocFromParts: (text, skills, hasGoal, scheduledAtMs, fileMentions, inlineQuotes) => ({
      text,
      skills,
      hasGoal,
      scheduledAtMs,
      fileMentions,
      inlineQuotes,
    }),
    extractStateFromDoc: doc => doc,
    insertPmSkillAtSlash: () => null,
    insertPmFileMentionAtCaret: (_el, fm) => {
      state.fileMentions = [...state.fileMentions, fm];
      return true;
    },
    insertPmInlineQuoteAtCaret: (_el, q) => {
      state.inlineQuotes = [...state.inlineQuotes, { ...q, _offset: 2, _order: state.inlineQuotes.length }];
      docChanges += 1;
      return true;
    },
    removePmInlineQuoteById: (_el, id) => {
      const before = state.inlineQuotes.length;
      state.inlineQuotes = state.inlineQuotes.filter(item => item.id !== id);
      return state.inlineQuotes.length < before;
    },
  };

  const bridge = createProseMirrorPromptBridge(fakeModule);
  const hostEl = { dataset: {}, addEventListener: () => {}, removeEventListener: () => {}, blur: () => {} };
  const handle = bridge.createPromptEditor({
    element: hostEl,
    placeholder: "输入消息",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { ...state },
    onDocChanged: () => {},
  });

  // 短引用入行内、长文本与文件引用入顶部
  const topQuotes = [];
  const shortRouted = routeQuoteForComposer({ kind: "message", role: "assistant", sourceMessageId: "ai-1", text: "暗色 2" });
  assert.equal(shortRouted.placement, "inline");
  handle.insertInlineQuote(shortRouted.inlineQuote);
  assert.equal(focusCalls, 1, "插入行内短引用后须自动调用 view.focus() 同步 DOM 选区与光标");
  handle.focus();
  assert.equal(focusCalls, 2, "显式 handle.focus() 须透传调用 view.focus()");
  assert.equal(docChanges, 1);

  const longRouted = routeQuoteForComposer(
    {
      kind: "message",
      text: "这是一段明显超过六十个字符的长引用内容，用于确认系统会自动将其路由到输入框顶部引用胶囊栏而不会塞入正文编辑行内干扰自然输入体验。",
    },
    { existingTopQuotes: topQuotes },
  );
  assert.equal(longRouted.placement, "top");
  topQuotes.push(longRouted.topQuote);

  const fileRouted = routeQuoteForComposer(
    { kind: "file", sourcePath: "src/theme.css", lineStart: 12, lineEnd: 15, text: ":root { --bg: #111; }" },
    { existingTopQuotes: topQuotes },
  );
  assert.equal(fileRouted.placement, "top");
  topQuotes.push(fileRouted.topQuote);
  assert.equal(topQuotes.length, 2, "长引用与带路径文件引用应路由至顶部栏");

  // 序列化与已发送气泡渲染
  const snap = handle.getSnapshot();
  assert.equal(snap.inlineQuotes.length, 1);
  const serialized = serializeComposerPromptParts(snap.text, [], false, [], snap.inlineQuotes);
  assert.equal(serialized.prompt, "使用「暗色 2」作为默认");
  assert.deepEqual(serialized.inlineQuotesWithRanges[0].promptRange, [2, 8]);

  const { markdown } = createTestMarkdown();
  const sentHtml = markdown(serialized.prompt, [], {
    userMessage: true,
    inlineQuotes: serialized.inlineQuotesWithRanges,
  });
  assert.match(sentHtml, /class="inline-quote message-inline-quote"/, "已发送纯行内引用气泡应渲染行内芯片");
  assert.match(sentHtml, /暗色 2/);

  // 移除行内引用后文档归零
  const removed = handle.removeInlineQuoteById(shortRouted.inlineQuote.id);
  assert.equal(removed, true);
  assert.equal(handle.getSnapshot().inlineQuotes.length, 0);
  handle.destroy();
});

test("[OPT-011 完整矩阵] 跨通道 12,000 字总配额、Workspace Mention 去重、历史编辑脱壳与全类型纯净 Markdown", () => {
  // 1) extraUsedChars（行内+顶部共享 12,000 字总上限）
  const sharedLimitHit = addQuoteToList([], { kind: "message", text: "x".repeat(2500) }, { extraUsedChars: 10_000 });
  assert.equal(sharedLimitHit.ok, false, "行内与顶部引用共享 12,000 字总配额");
  assert.equal(totalQuoteChars([{ text: "abc" }, { text: "😀😀" }]), 5, "totalQuoteChars 按 Unicode 码点计数");

  // 2) isMentionOwnedByWorkspaceQuotes 去重（仅 workspaceFile 归属、优先 resolvedPath、排除上传暂存目录、兼容 Git 子目录）
  assert.equal(
    isMentionOwnedByWorkspaceQuotes("E:\\repo\\src\\app.ts", [{ kind: "workspaceFile", path: "src/app.ts" }], "E:\\repo"),
    true,
    "工作区整文件引用应去重对应的 Codex Mention",
  );
  assert.equal(
    isMentionOwnedByWorkspaceQuotes(
      "E:\\repo\\packages\\web\\src\\app.ts",
      [{ kind: "workspaceFile", path: "packages/web/src/app.ts", resolvedPath: "E:/repo/packages/web/src/app.ts" }],
      "E:\\repo\\packages\\web",
    ),
    true,
    "后端下发权威 resolvedPath 须精确命中去重",
  );
  assert.equal(
    isMentionOwnedByWorkspaceQuotes(
      "C:\\Users\\demo\\AppData\\Local\\Elves\\staged-input-files\\abc\\app.ts",
      [{ kind: "workspaceFile", path: "app.ts" }],
      "E:\\repo",
    ),
    false,
    "上传暂存目录附件绝不得被 workspaceFile 引用去重误吞",
  );
  assert.equal(
    isMentionOwnedByWorkspaceQuotes("E:\\repo\\src\\app.ts", [{ kind: "file", path: "src/app.ts" }], "E:\\repo"),
    false,
    "仅代码片段 file 引用不归属整文件 workspaceFile 去重",
  );
  assert.equal(isMentionOwnedByWorkspaceQuotes("E:\\repo\\src\\other.ts", [{ kind: "workspaceFile", path: "src/app.ts" }], "E:\\repo"), false);

  // 3) formatQuoteBlockMarkdown 覆盖 diff / doc / code / workspaceFile（目录）全部零 XML
  const diffMd = formatQuoteBlockMarkdown(normalizeQuoteInput({ kind: "diff", path: "src/a.ts", section: "unstaged", lineStart: 5, text: "+const a = 1;" }));
  assert.ok(diffMd.includes("src/a.ts") && !diffMd.includes("<quote"));
  const docMd = formatQuoteBlockMarkdown(normalizeQuoteInput({ kind: "doc", path: "docs/spec.md", location: "第 3 节", text: "核心条款" }));
  assert.ok(docMd.includes("docs/spec.md") && docMd.includes("第 3 节"));
  const folderMd = formatQuoteBlockMarkdown(normalizeQuoteInput({ kind: "workspaceFile", path: "src/components", fileKind: "folder" }));
  assert.ok(folderMd.includes("src/components"));
  assert.equal(quoteIconName({ kind: "workspaceFile", fileKind: "folder" }), "folder");
  assert.equal(quoteIconName({ kind: "diff", path: "src/a.ts" }), "fileChange");
  assert.equal(quoteIconName({ kind: "code", text: "x()" }), "code");
  assert.equal(quoteIconName({ kind: "doc", path: "docs/a.md" }), "document");
  assert.equal(quoteIconName({ kind: "message", text: "hi" }), "quote");

  // 4) extractEditableQuotesFromMessage 行内编辑脱壳还原顶部 + 行内双轨引用
  const unwrapped = extractEditableQuotesFromMessage({
    id: "m-edit-1",
    role: "user",
    text: "修复「暗色 2」问题",
    rawTextForQuoteUnwrap: "> [AI] 原文背景\n\n修复「暗色 2」问题",
    quotes: [{ id: "tq-1", kind: "message", role: "assistant", text: "", preview: "原文背景", rawLineRange: [0, 1] }],
    inlineQuotes: [{ id: "iq-1", kind: "message", role: "assistant", text: "暗色 2", promptRange: [2, 8] }],
  });
  assert.equal(unwrapped.topQuotes.length, 1);
  assert.equal(unwrapped.topQuotes[0].text, "原文背景");
  assert.equal(unwrapped.inlineQuotes.length, 1);
  assert.equal(unwrapped.inlineQuotes[0].text, "暗色 2");
  assert.equal(unwrapped.promptText, "修复「暗色 2」问题");
});

test("[ARCH-R45 单元测试] normalizeWorkspaceRelativePath / matchesWorkspaceRelativeMentionPath / scanQuoted* / quoteRenderSignatureTuple 表驱动边界", () => {
  // 1) normalizeWorkspaceRelativePath
  for (const [input, expected] of [
    ["./a\\\\b///c/./d.ts", "a/b/c/d.ts"],
    ["a".repeat(1024), "a".repeat(1024)],
    ["a".repeat(1025), ""],
    ["", ""],
    [null, ""],
    [" src/lib.rs", ""],
    ["src/lib.rs ", ""],
    ["src/\u0000lib.rs", ""],
    ["src/\u200blib.rs", ""],
    ["\\abs\\path.rs", ""],
    [".GIT/config", ""],
    ["src/dir./a.rs", ""],
  ]) {
    assert.equal(normalizeWorkspaceRelativePath(input), expected);
  }

  // 2) matchesWorkspaceRelativeMentionPath
  for (const [abs, root, rel, expected] of [
    ["", "e:/repo", "src/a.js", false],
    ["e:/repo/src/a.js", "e:/repo", "", false],
    ["e:/repo/src/a.js", "e:/repo", "src/a.js", true],
    ["e:/repo/packages/app/src/index.ts", "e:/repo/packages/app", "packages/app/src/index.ts", true],
    ["e:/repo/other/src/index.ts", "e:/repo/packages/app", "other/src/index.ts", true],
    ["e:/other/src/a.js", "e:/repo/packages/app", "src/a.js", false],
    ["/src/a.js", "/repo", "src/a.js", false],
    ["src/a.js", "", "src/a.js", true],
    ["/workspace/src/a.js", "", "src/a.js", true],
    ["/workspace/my-src/a.js", "", "src/a.js", false],
  ]) {
    assert.equal(matchesWorkspaceRelativeMentionPath(abs, root, rel), expected);
  }

  // 3) scanQuotedStringEnd / scanQuotedFileMention
  for (const [source, startIndex, expected] of [
    ['@"a b/c.js" rest', 2, { closed: true, value: "a b/c.js", nextIndex: 11 }],
    ['@"dir\\\\a\\"b.txt"', 2, { closed: true, value: 'dir\\a"b.txt', nextIndex: 16 }],
    ['@"a\\xb.txt"', 2, { closed: true, value: "a\\xb.txt", nextIndex: 11 }],
    ['@"" tail', 2, { closed: true, value: "", nextIndex: 3 }],
    ['@"unclosed\n@ok.js', 2, { closed: false, value: "", nextIndex: 2 }],
    ['@"unclosed\r@ok.js', 2, { closed: false, value: "", nextIndex: 2 }],
    ['x @"eof\\', 4, { closed: false, value: "", nextIndex: 4 }],
  ]) {
    assert.deepEqual(scanQuotedStringEnd(source, startIndex), expected);
  }
  for (const [source, atIndex, expected] of [
    ['@"a b/c.js" rest', 0, { closed: true, value: "a b/c.js", nextIndex: 11 }],
    ['@"unclosed\n@ok.js', 0, { closed: false, value: "", nextIndex: 1 }],
    ['x @"eof', 2, { closed: false, value: "", nextIndex: 3 }],
  ]) {
    assert.deepEqual(scanQuotedFileMention(source, atIndex), expected);
  }

  // 4) quoteRenderSignatureTuple
  const fullQuote = {
    id: "q-1",
    kind: "file",
    role: "assistant",
    label: "app.js:10-20",
    path: "src/app.js",
    lineStart: 10,
    lineEnd: 20,
    section: "sec",
    location: "loc",
    fileKind: "code",
    preview: "const x = 1;",
    text: "const x = 1;\nconst y = 2;",
  };
  const baseTuple = ["q-1", "file", "assistant", "app.js:10-20", "src/app.js", 10, 20, "sec", "loc", "code", "const x = 1;"];
  for (const [quote, options, expected] of [
    [fullQuote, undefined, baseTuple],
    [fullQuote, { includeText: false }, baseTuple],
    [fullQuote, { includeText: true }, [...baseTuple, "const x = 1;\nconst y = 2;"]],
    [null, undefined, ["", "", "", "", "", 0, 0, "", "", "", ""]],
    [{ id: "q-empty" }, { includeText: true }, ["q-empty", "", "", "", "", 0, 0, "", "", "", "", ""]],
  ]) {
    assert.deepEqual(quoteRenderSignatureTuple(quote, options), expected);
  }
});
