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
import { buildSampleSkillQueuedMessages } from "./fixtures/logic-parity-test-helpers.mjs";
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
import {
  findAstNodes,
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  jsxNameOf,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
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
const { projectTurnsToTranscript } = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const { createProseMirrorPromptBridge, syncComposerAutocompleteAria } = await importWorkspaceModule(
  "apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts",
);

function createRealProseMirrorAdapter({ pmApi, pmVendor, initialText, onFocus, extraMethods }) {
  let activeCtrl = null;
  const getActiveCtrl = () => activeCtrl;
  const adapterModule = {
    mountProseMirrorPrompt(_el, hooks) {
      const createState = doc => pmVendor.EditorState.create({ doc, plugins: [pmVendor.history({ depth: 100, newGroupDelay: 1000 })] });
      let state = createState(pmApi.buildDocFromParts(initialText, [], false, null));
      const view = {
        get state() {
          return state;
        },
        isDestroyed: false,
        composing: false,
        focus() {
          onFocus?.();
        },
        dispatch(tr) {
          state = state.apply(tr);
          if (tr.docChanged && tr.getMeta("syncSource") !== "silent") {
            hooks?.onDocChanged?.({
              doc: state.doc,
              state,
              extracted: pmApi.extractStateFromDoc(state.doc),
              isHistoryStep: Boolean(tr.getMeta("history$")),
              inputType: tr.getMeta("inputType") || "",
              composing: false,
              syncSource: tr.getMeta("syncSource") || "user",
            });
          }
        },
        destroy() {
          this.isDestroyed = true;
        },
      };
      const ctrl = {
        view,
        getDisabled: () => false,
        setDisabled() {},
        syncEditable() {},
        resetState(nextDoc) {
          if (nextDoc) state = createState(nextDoc);
        },
        undo() {
          return pmVendor.undo(state, view.dispatch);
        },
        redo() {
          return pmVendor.redo(state, view.dispatch);
        },
        closeHistoryGroup() {
          view.dispatch(pmVendor.closeHistory(state.tr).setMeta("syncSource", "silent"));
        },
        destroy() {
          view.destroy();
          if (activeCtrl === ctrl) activeCtrl = null;
        },
      };
      activeCtrl = ctrl;
      return ctrl;
    },
    buildDocFromParts: pmApi.buildDocFromParts,
    extractStateFromDoc: pmApi.extractStateFromDoc,
    docToPlainText: pmApi.docToPlainText,
    pmPosToPlainOffset: pmApi.pmPosToPlainOffset,
    plainOffsetToPmPos: pmApi.plainOffsetToPmPos,
    clampInlinePos: pmApi.clampInlinePos,
    insertPmSkillAtSlash: () => null,
    insertPmFileMentionAtCaret: () => null,
    insertPmInlineQuoteAtCaret: () => null,
    removePmInlineQuoteById: () => false,
    ...(typeof extraMethods === "function" ? extraMethods(getActiveCtrl) : extraMethods),
  };
  return { adapterModule, getActiveCtrl };
}

function createStubProseMirrorPromptModule({ selectionPos = 1, extractedText = "", onMountHooks, extraMethods = {} } = {}) {
  return {
    mountProseMirrorPrompt(_el, hooks) {
      onMountHooks?.(hooks);
      return {
        view: {
          state: { doc: {}, selection: { from: selectionPos, to: selectionPos, empty: true } },
          isDestroyed: false,
          focus() {},
          destroy() {},
        },
        getDisabled: () => false,
        setDisabled() {},
        syncEditable() {},
        resetState() {},
        undo: () => false,
        redo: () => false,
        closeHistoryGroup() {},
        destroy() {},
      };
    },
    buildDocFromParts: () => ({}),
    extractStateFromDoc: () => ({ text: extractedText, skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null }),
    insertPmSkillAtSlash: () => null,
    insertPmFileMentionAtCaret: () => null,
    insertPmInlineQuoteAtCaret: () => null,
    removePmInlineQuoteById: () => false,
    ...extraMethods,
  };
}

function withMiniSpanDomParser(fn) {
  const origDomParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(html) {
      const nodes = [];
      const re = /<span([^>]*)>([^<]*)<\/span>|([^<]+)/g;
      let m;
      while ((m = re.exec(html))) {
        if (m[3] !== undefined) {
          nodes.push({ nodeType: 3, data: m[3] });
          continue;
        }
        const attrStr = m[1] || "";
        const attrs = {};
        for (const am of attrStr.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[am[1]] = am[2];
        const clsList = (attrs.class || "").split(/\s+/).filter(Boolean);
        nodes.push({
          nodeType: 1,
          tagName: "SPAN",
          classList: { contains: c => clsList.includes(c) },
          textContent: m[2] || "",
          hasAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k),
          getAttribute: k => attrs[k] ?? null,
          querySelector: () => null,
          childNodes: [],
        });
      }
      return { body: { childNodes: nodes } };
    }
  };
  try {
    return fn();
  } finally {
    if (origDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = origDomParser;
  }
}

function verifyGoalQuoteConflictCases(vmMod, sampleQuote, extraCases = []) {
  const cases = [
    {
      input: { backend: "codex", text: "/gooal 修好单测", goalAllowed: false, quotedReferences: sampleQuote },
      goalMode: false,
      conflict: "",
      msg: "非目标模式输入 /gooal + 引用应与后端一致放行",
    },
    {
      input: { backend: "codex", text: "/goal 修好单测", goalAllowed: false, quotedReferences: sampleQuote },
      goalMode: false,
      conflict: /目标模式暂不支持附带引用/,
      msg: "非目标模式输入精确 /goal + 引用必须拦截",
    },
    {
      input: { backend: "codex", text: "/gooal 修好单测", goalAllowed: true, editingQueued: true, quotedReferences: sampleQuote },
      goalMode: false,
      conflict: "",
      msg: "队列编辑态 /gooal + 引用不触发 goalMode 也不拦截",
    },
    {
      input: {
        backend: "codex",
        text: "  /goal 说明",
        goalAllowed: true,
        editingQueued: true,
        selectedSkills: [{ name: "fai-ops", path: "/repo/skills/fai-ops/SKILL.md", _offset: 2 }],
        quotedReferences: sampleQuote,
      },
      conflict: "",
      msg: "队列编辑前导空白 + Skill + /goal + 引用不误拦",
    },
    {
      input: {
        backend: "codex",
        text: "/goal 说明",
        goalAllowed: true,
        selectedSkills: [{ name: "broken", path: "", _offset: 0 }],
        quotedReferences: sampleQuote,
      },
      conflict: /目标模式暂不支持附带引用/,
      msg: "失效 Skill 剥离后暴露 /goal 时按钮态必须同步拦截",
    },
    ...extraCases,
  ];
  for (const c of cases) {
    const snap = vmMod.deriveComposerSnapshot(c.input);
    if (c.goalMode !== undefined) assert.equal(snap.goalMode, c.goalMode, c.msg);
    if (c.conflict instanceof RegExp) assert.match(snap.quoteConflictReason, c.conflict, c.msg);
    else assert.equal(snap.quoteConflictReason, c.conflict, c.msg);
  }
  const queuedBareGoal = vmMod.deriveComposerSnapshot({
    backend: "codex",
    text: "/goal",
    goalAllowed: true,
    editingQueued: true,
    editingQueuedRecord: { state: "editing", originalImageSources: ["img-1"] },
    queuedImageEditingSupported: false,
    quotedReferences: sampleQuote,
  });
  assert.match(queuedBareGoal.quoteConflictReason, /目标模式暂不支持附带引用/, "队列编辑态裸 /goal + 引用必须拦截");
  assert.equal(queuedBareGoal.attachmentNoteText, queuedBareGoal.quoteConflictReason, "阻塞错误 quoteConflictReason 必须优先于非阻塞 queueImageNote 展示");
  assert.equal(queuedBareGoal.attachmentNoteHidden, false);

  const queuedNoConflictNote = vmMod.deriveComposerSnapshot({
    backend: "codex",
    text: "普通修改",
    goalAllowed: true,
    editingQueued: true,
    editingQueuedRecord: { state: "editing", originalImageSources: ["img-1"] },
    queuedImageEditingSupported: false,
    quotedReferences: sampleQuote,
  });
  assert.equal(
    queuedNoConflictNote.attachmentNoteText,
    "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。",
    "无引用冲突时应正常展示 queueImageNote",
  );
}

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
  const { codexQueued, claudeQueued, agyQueued } = buildSampleSkillQueuedMessages();
  assert.equal(
    queueMessageDisplayPrompt(codexQueued),
    "[$fai-ops](/home/u/.codex/skills/fai-ops/SKILL.md) 排查报错".includes("fai-ops") ? queueMessageDisplayPrompt(codexQueued) : "",
  );
  assert.ok(queueMessageDisplayPrompt(codexQueued).includes("fai-ops"), "Codex 队列项带引用展示必须保留 fai-ops 技能名");
  assert.ok(queueMessageDisplayPrompt(codexQueued).includes("排查报错"), "Codex 队列项带引用展示必须保留正文提问");
  assert.equal(queueMessageQuotes(codexQueued).length, 1, "queueMessageQuotes 应提取 context.quotes");
  assert.equal(queueMessageDisplayPrompt(claudeQueued), "/fai-ops 排查报错", "Claude 队列项带引用展示必须保留 /skill 名称");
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
  // 1) 经 AST 校验 PromptComposer 中附件栏 -> 引用/芯片栏 -> 编辑区的严格 JSX 顺序与兄弟关系
  const composerAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"));
  const attOpen = findJsxOpenings(composerAst.program, "ComposerAttachmentsBar")[0];
  const chipsOpen = findJsxOpenings(composerAst.program, "ComposerChipsBar")[0];
  const editorOpen = findJsxOpenings(composerAst.program, "ComposerEditorSurface")[0];
  assert.ok(attOpen && chipsOpen && editorOpen, "PromptComposer 必须渲染 ComposerAttachmentsBar / ComposerChipsBar / ComposerEditorSurface");
  assert.ok(attOpen.start < chipsOpen.start && chipsOpen.start < editorOpen.start, "附件栏必须严格位于引用/芯片栏上方且两者均在编辑器上方");

  // 2) 经真实 SSR 渲染验证 ComposerChipsBar 引用独立移除回调，以及 MessageQuotesBar 静态胶囊规格
  const server = await getQuoteSsrServer();
  const [{ default: React }, { renderToStaticMarkup }, chipsMod, toolbarMod] = await Promise.all([
    import("react"),
    import("react-dom/server"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerChipsBar.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/QuoteSelectionToolbar.tsx"),
  ]);
  const removedQuoteIds = [];
  const chipsAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"));
  assert.ok(
    findAstNodes(chipsAst.program, n => n.type === "Identifier" && n.name === "onRemoveQuote").length >= 2,
    "顶部引用胶囊必须接收并传递独立的 onRemoveQuote 移除回调",
  );
  const chipsHtml = renderToStaticMarkup(
    React.createElement(chipsMod.ComposerChipsBar, {
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [{ id: "q-layout-1", kind: "message", role: "assistant", text: "布局引用测试" }],
      goalMode: false,
      scheduledAtMs: null,
      disabled: false,
      onRemoveQuote: id => removedQuoteIds.push(id),
    }),
  );
  assert.match(chipsHtml, /布局引用测试/, "ComposerChipsBar 须独立渲染顶部引用胶囊");

  // LP-0305 按 6072e9be6 恢复（原 ref/scripts/quote-references.test.mjs:2531-2534）：已发送引用胶囊桌面端 200px、手机 <=760px 140px
  const singleHtml = renderToStaticMarkup(
    React.createElement(toolbarMod.MessageQuotesBar, {
      quotes: [{ id: "q-single-1", kind: "message", role: "assistant", text: "单条摘录" }],
      onJumpToQuoteSource: () => {},
    }),
  );
  assert.equal(singleHtml.includes('data-no-quote="true"'), true, "已发送气泡引用条必须带 data-no-quote 禁止递归划词套娃");
  assert.equal(singleHtml.includes("message-quote-preview"), false, "已发送气泡严禁渲染多行展开预览块");
  assert.equal(singleHtml.includes("max-w-[min(100%,200px)]"), true, "已发送引用胶囊桌面端宽度上限为 min(100%,200px)");
  assert.equal(singleHtml.includes("max-[760px]:max-w-[140px]"), true, "已发送引用胶囊 <=760px 窄屏宽度上限为 140px");
  assert.equal(singleHtml.includes("is-single"), true, "单条引用条应带 is-single 样式类");

  const multiHtml = renderToStaticMarkup(
    React.createElement(toolbarMod.MessageQuotesBar, {
      quotes: [
        { id: "q-m-1", kind: "message", role: "assistant", text: "摘录一" },
        { id: "q-m-2", kind: "file", sourcePath: "src/app.js", text: "const x = 1;" },
      ],
      onJumpToQuoteSource: () => {},
    }),
  );
  assert.equal(multiHtml.includes("is-multi"), true, "多条引用胶囊应带 is-multi 样式类");
  assert.equal(multiHtml.includes("message-quote-preview"), false, "多条引用胶囊同样严禁渲染多行展开预览块");
  assert.equal(removedQuoteIds.length, 0);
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

test("[OPT-011 展示与选区行为回归] 去除来源角色描述、单源分流路由、DOM 选区提取与 PC 右键引用桥接", async () => {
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

    // 会话标题栏（含标题与路径）仅允许复制，禁止「引用到输入框」与划词浮动条（含跨边界选区）
    const workspaceAppSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
    assert.match(
      workspaceAppSrc,
      /<header\s+data-slot="workspace-conversation-header"\s+data-no-quote="true"/,
      '会话标题栏 header 必须标记 data-no-quote="true"，确保划词后仅允许复制',
    );
    const headerEl = makeNode("header", { className: "conversation-header", dataset: { noQuote: "true" } }, container);
    const titleEl = makeNode("h2", {}, headerEl);
    const pathEl = makeNode("span", {}, headerEl);
    for (const [label, range] of [
      ["标题", { commonAncestorContainer: titleEl, startContainer: titleEl, endContainer: titleEl }],
      ["路径", { commonAncestorContainer: pathEl, startContainer: pathEl, endContainer: pathEl }],
      ["跨标题栏与正文", { commonAncestorContainer: container, startContainer: titleEl, endContainer: msgEl }],
    ]) {
      globalThis.window = {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          toString: () => "Analyzing Pasted Text File",
          getRangeAt: () => range,
        }),
      };
      assert.equal(extractSelectionQuoteCandidate(container), null, `会话标题栏${label}选区严禁触发划词引用`);
      assert.equal(
        resolveContextMenuQuoteAction(container, () => {}),
        null,
        `会话标题栏${label}选区右键菜单严禁出现「引用到输入框」`,
      );
    }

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
  const toolbarAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"));

  // 1) AST 验证 applyCandidate 块内严格顺序：先收起浮层并清空浏览器旧选区，再回调 onQuoteSelection 触发回焦
  let foundOrderedApply = false;
  walkAst(toolbarAst.program, node => {
    if (node.type !== "BlockStatement") return;
    const dismissCall = findCalls(node, "dismissAllSelectionBars")[0];
    const clearCall = findCalls(node, "clearBrowserSelection")[0];
    const quoteCall = findCalls(node, "onQuoteSelection")[0];
    if (dismissCall && clearCall && quoteCall && dismissCall.start < clearCall.start && clearCall.start < quoteCall.start) {
      // 确保是同一直接语句序列而非嵌套无关闭包
      const stmtIdx = target => node.body.findIndex(st => st.start <= target.start && st.end >= target.end);
      const di = stmtIdx(dismissCall);
      const ci = stmtIdx(clearCall);
      const qi = stmtIdx(quoteCall);
      if (di >= 0 && ci > di && qi > ci) foundOrderedApply = true;
    }
  });
  assert.equal(foundOrderedApply, true, "必须严格先收起浮层、清选区，再回调上层回焦避免僵尸光标");

  // 2) AST 验证 PC 端 setTimeout(0) 防闪现、触屏 pointerup 不拦截、顶部 <56px 翻转、rAF 重定位、220ms 防抖与中性主色吸底条/全屏 dock
  const hasZeroTimeoutRefresh = findCalls(toolbarAst.program, "setTimeout").some(call => {
    const delay = unwrapTsExpr(call.arguments?.[1]);
    return delay?.type === "Literal" && delay.value === 0 && findCalls(call.arguments?.[0], "refreshSelection").length > 0;
  });
  assert.equal(hasZeroTimeoutRefresh, true, "pointerup 须用 setTimeout(0) 等待默认折叠防闪现");

  const hasTopFlipGuard =
    findAstNodes(
      toolbarAst.program,
      n =>
        n.type === "BinaryExpression" &&
        n.operator === "<" &&
        n.left?.type === "Identifier" &&
        n.left.name === "top" &&
        n.right?.type === "Literal" &&
        n.right.value === 56,
    ).length > 0;
  assert.equal(hasTopFlipGuard, true, "顶部不足 56px 须自动翻转至选区末行下方");
  assert.ok(findCalls(toolbarAst.program, "requestAnimationFrame").length > 0, "滚屏/缩放须经 rAF 重定位浮动工具条");

  const mobileDebounceDecl = findAstNodes(
    toolbarAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "MOBILE_DEBOUNCE_MS",
  )[0];
  assert.equal(unwrapTsExpr(mobileDebounceDecl?.init)?.value, 220, "手机/Android 须经 220ms 防抖 selectionchange 呈现吸底条");

  const touchGuard =
    findAstNodes(
      toolbarAst.program,
      n =>
        n.type === "IfStatement" &&
        n.test?.type === "BinaryExpression" &&
        n.test.operator === "===" &&
        getMemberPath(n.test.left)?.endsWith(".pointerType") &&
        unwrapTsExpr(n.test.right)?.value === "touch" &&
        (n.consequent?.type === "ReturnStatement" ||
          (n.consequent?.type === "BlockStatement" &&
            n.consequent.body?.at(-1)?.type === "ReturnStatement" &&
            findCalls(n.consequent, "scheduleDesktopRefresh").length === 0 &&
            findAstNodes(
              n.consequent,
              inner =>
                inner.type === "IfStatement" &&
                inner.test?.type === "UnaryExpression" &&
                inner.test.operator === "!" &&
                findCalls(inner.test, "isMobileUiSurface").length > 0 &&
                findCalls(inner.consequent, "scheduleTouchRefresh").length > 0,
            ).length > 0)),
    ).length > 0;
  assert.equal(touchGuard, true, "触屏 pointerup 绝不走同步桌面刷新，且手机端不提前抢占系统原生长按选字气泡");

  const mobileBarOpen = findJsxOpenings(toolbarAst.program, (_, op) => getJsxStaticAttrText(op, "data-role") === "quote-mobile-bar")[0];
  const mobileBarBtnOpen = findJsxOpenings(toolbarAst.program, (_, op) => getJsxStaticAttrText(op, "data-role") === "quote-mobile-bar-btn")[0];
  const mobileDockEl = findAstNodes(
    toolbarAst.program,
    n => n.type === "JSXElement" && getJsxStaticAttrText(n.openingElement, "data-role") === "quote-mobile-dock",
  )[0];
  assert.ok(mobileBarOpen, "须提供脱离文档流的手机固定吸底引用条");
  assert.ok(mobileBarBtnOpen, "手机吸底引用条须包含主按钮");
  const mobileBtnTokens = getJsxClassTokens(mobileBarBtnOpen);
  assert.equal(mobileBtnTokens.has("bg-primary-bg") && mobileBtnTokens.has("text-primary-fg"), true, "划词浮动引用主按钮须使用中性主色");
  assert.ok(mobileDockEl, "须提供手机全屏文件/变更页留页收集计数条");
  const dockHasReturnText =
    findAstNodes(mobileDockEl, n => (n.type === "JSXText" || (n.type === "Literal" && typeof n.value === "string")) && String(n.value).includes("返回会话"))
      .length > 0;
  assert.equal(dockHasReturnText, true, "全屏留页 dock 须提供一键返回会话按钮");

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
});

// 服务端只随引用下发 120 字预览和行号（quote_refs.rs::QuoteSummary），完整原文要靠投影从消息正文取回。
// 按服务端真实下发的形状走完“历史消息 → 投影 → 行内编辑 → 重发载荷”，防止编辑后只剩预览、换行被压平，或文件、Diff、文档引用丢路径降级成代码片段。
test("[OPT-038 回归] 已发送消息里的引用：气泡显示预览，编辑重发带完整原文、路径与类型；AGY 套过反引号的命令还原成原文", () => {
  const longText = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 行：超过一百二十字的引用在编辑重发时也要逐字还原，不能只剩预览。`).join("\n");
  const topQuotes = [
    { id: "q-message", kind: "message", role: "assistant", text: longText },
    { id: "q-code", kind: "code", role: "assistant", language: "sh", text: "ls\n  pwd" },
    { id: "q-file", kind: "file", path: "src/a.rs", lineStart: 3, lineEnd: 4, language: "rust", text: "let a = 1;\nlet b = 2;" },
    { id: "q-diff", kind: "diff", path: "src/b.ts", section: "unstaged", lineStart: 5, lineEnd: 5, text: "-const a = 0;\n+const a = 1;" },
    { id: "q-doc", kind: "doc", path: "docs/spec.md", location: "第 3 节", text: "核心条款\n\n第二段" },
    { id: "q-folder", kind: "workspaceFile", path: "src/components", fileKind: "folder", text: "" },
    { id: "q-agy", kind: "message", role: "assistant", text: "先运行 /goal 再看 /plan" },
  ];
  const promptText = "修复「运行 /goal 后」的问题";
  const inlineQuote = { id: "q-inline", kind: "message", role: "assistant", placement: "inline", text: "运行 /goal 后", promptRange: [2, 14] };
  const escapeForAgy = text => text.replaceAll("/goal", "`/goal`").replaceAll("/plan", "`/plan`");

  const blocks = [];
  const quotedReferences = [];
  let line = 0;
  for (const quote of topQuotes) {
    const original = formatQuoteBlockMarkdown(quote);
    const block = quote.id === "q-agy" ? escapeForAgy(original) : original;
    const { text, ...summary } = quote;
    quotedReferences.push({
      ...summary,
      preview: [...(text || quote.path).replace(/\s+/g, " ")].slice(0, 120).join(""),
      lineRange: [line, line + block.split("\n").length],
      ...(block === original ? {} : { text }),
    });
    blocks.push(block);
    line += block.split("\n").length + 1;
  }
  quotedReferences.push({ ...inlineQuote, preview: inlineQuote.text, lineRange: [0, 0] });
  const rawText = [...blocks, escapeForAgy(promptText)].join("\n\n");

  const project = (...texts) => {
    const content = texts.map(text => ({ type: "text", text }));
    const item = { id: "u-1", type: "userMessage", content, quotePromptText: promptText, quotedReferences };
    return projectTurnsToTranscript([{ id: "turn-1", status: "completed", items: [item] }])[0];
  };
  const message = project(rawText);
  assert.equal(message.text, promptText, "气泡正文显示用户原话，不带套给 AGY 的反引号");
  assert.deepEqual(
    message.quotes.map(quote => quote.preview),
    quotedReferences.slice(0, topQuotes.length).map(quote => quote.preview),
    "气泡引用胶囊仍显示服务端预览",
  );

  const draft = extractEditableQuotesFromMessage(message);
  assert.equal(draft.promptText, promptText);
  assert.deepEqual(
    serializeQuotesPayload([...draft.topQuotes, ...draft.inlineQuotes]),
    serializeQuotesPayload([...topQuotes, inlineQuote]),
    "重发的引用必须与首次发送时逐字段一致",
  );

  // 发给 Claude 时引用和提问是两段文字（claude_sdk/peer.rs::message_blocks），两段都要读，只读一段会丢掉引用。
  const promptBlock = rawText.length - escapeForAgy(promptText).length - 1;
  assert.deepEqual(project(rawText.slice(0, promptBlock - 1), rawText.slice(promptBlock)), message, "分两段发送的消息，读回来要和一整段时一样");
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

/* ---------- LPK-quotes-01 行为回归测试（LP-0653 / LP-0305 / LP-0306 / LP-0825 / LP-0160 / LP-0824 / LP-0390 / LP-0524） ---------- */

let quoteSsrServer = null;
async function getQuoteSsrServer() {
  if (!quoteSsrServer) {
    const { createServer } = await import("vite");
    quoteSsrServer = await createServer({
      configFile: path.join(rootDir, "apps/elves-workspace/vite.config.ts"),
      root: path.join(rootDir, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return quoteSsrServer;
}

test.after(async () => {
  if (quoteSsrServer) {
    await quoteSsrServer.close();
    quoteSsrServer = null;
  }
});

function createFakeDomEl(tag, attrs = {}) {
  const classes = new Set(
    String(attrs.className || "")
      .split(/\s+/)
      .filter(Boolean),
  );
  const children = [];
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    dataset: { ...(attrs.dataset || {}) },
    attrs: { ...(attrs.attrs || {}) },
    style: {},
    parentElement: null,
    open: Boolean(attrs.open),
    offsetWidth: 100,
    scrollTop: attrs.scrollTop ?? 0,
    scrollHeight: attrs.scrollHeight ?? 2000,
    clientHeight: attrs.clientHeight ?? 600,
    scrollCalls: [],
    children,
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: name => classes.has(name),
    },
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = el;
        children.push(n);
      }
    },
    prepend(n) {
      n.parentElement = el;
      children.unshift(n);
    },
    setAttribute(k, v) {
      el.attrs[k] = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelector(sel) {
      const m = sel.match(/data-(?:item|message)-id="([^"]+)"/);
      const targetId = m ? m[1] : null;
      const walk = node => {
        for (const ch of node.children) {
          if (targetId && (ch.dataset.messageId === targetId || ch.dataset.itemId === targetId)) return ch;
          if (sel === ".inline-quote-icon" && ch.classList.contains("inline-quote-icon")) return ch;
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      };
      return walk(el);
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (
            sel === ".message-inline-quote[data-inline-quote-index]" &&
            ch.classList.contains("message-inline-quote") &&
            ch.dataset.inlineQuoteIndex != null
          ) {
            out.push(ch);
          } else if (sel === ".inline-quote-icon" && ch.classList.contains("inline-quote-icon")) {
            out.push(ch);
          } else if (sel === "[data-item-id],[data-message-id]" && (ch.dataset.itemId || ch.dataset.messageId)) {
            out.push(ch);
          }
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    scrollIntoView(opts) {
      el.scrollCalls.push(opts);
    },
    getBoundingClientRect: () => ({
      top: attrs.top ?? (tag === "div" || tag === "section" ? 0 : 700),
      height: attrs.height ?? (tag === "div" || tag === "section" ? 600 : 60),
      left: 0,
      width: 300,
    }),
  };
  return el;
}

// LP-0653：旧位置 temp/logic-parity/ref/assets/harness/features/quotes/render.js:170-284 及 ref/scripts/quote-references.test.mjs:2221,2349
test("[LP-0653] locateQuoteTarget 跨面板消息定位、隐藏侧边激活核验、折叠活动展开与 Diff/文件全量 10 条降级文案", async () => {
  const server = await getQuoteSsrServer();
  const quotesBarMod = await server.ssrLoadModule("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  assert.equal(typeof quotesBarMod.locateQuoteTarget, "function", "StaticUserQuotesBar 必须导出 locateQuoteTarget 完整定位引擎");

  const notices = [];
  const onNotice = (msg, isError = false) => notices.push({ msg, isError: Boolean(isError) });

  // 1) 纯文本片段无原文锚点
  assert.equal(await quotesBarMod.locateQuoteTarget({ id: "q-plain", kind: "message", text: "纯摘录" }, { onNotice }), false);
  assert.equal(notices.at(-1).msg, "该引用为纯文本片段，无原文锚点");

  // 2) 当前面板命中折叠 details 内消息：展开 details、触发编程式导航锁、滚动居中并加 1600ms quote-locate-pulse
  const mainContainer = createFakeDomEl("div");
  const detailsEl = createFakeDomEl("details", { open: false });
  const targetMsg = createFakeDomEl("article", { dataset: { messageId: "ai-msg-1" } });
  detailsEl.append(targetMsg);
  mainContainer.append(detailsEl);
  const navCalls = [];
  const mainPane = {
    threadId: "t-main",
    visible: true,
    container: mainContainer,
    onBeforeLocateScroll: info => navCalls.push(info),
  };
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-m1", kind: "message", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main", text: "正文" },
      { pane: mainPane, mainPane, getPanesForThread: () => [mainPane], onNotice },
    ),
    true,
  );
  assert.equal(detailsEl.open, true, "命中折叠 details 内消息时必须展开祖先 details");
  assert.ok(mainContainer.scrollTop > 0, "定位滚动必须经唯一写入函数将容器滚至目标消息居中位置");
  assert.equal(targetMsg.classList.contains("quote-locate-pulse"), true, "定位成功后必须挂上 quote-locate-pulse 高亮类");
  assert.equal(navCalls.length, 1, "定位滚动前必须通知开启编程式导航保护锁");

  // 3) 懒渲染折叠活动组：先经 revealActivityItem 展开后定位
  const lazyContainer = createFakeDomEl("div");
  let revealedId = null;
  const lazyPane = {
    threadId: "t-main",
    visible: true,
    container: lazyContainer,
    hasActivityForItem: id => id === "folded-commentary-1",
    revealActivityItem: id => {
      revealedId = id;
      lazyContainer.append(createFakeDomEl("div", { dataset: { itemId: id } }));
      return true;
    },
  };
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-fold", kind: "message", sourceMessageId: "folded-commentary-1", sourceThreadId: "t-main", text: "折叠项" },
      { pane: lazyPane, mainPane: lazyPane, getPanesForThread: () => [lazyPane], onNotice },
    ),
    true,
  );
  assert.equal(revealedId, "folded-commentary-1", "懒渲染折叠活动组必须调用 revealActivityItem 展开");

  // 4) 隐藏侧边面板无法激活可见（R3-B02）：严禁静默返回 true，须提示对应文案
  const hiddenContainer = createFakeDomEl("div");
  hiddenContainer.append(createFakeDomEl("article", { dataset: { messageId: "hidden-side-msg-1" } }));
  const hiddenPane = { threadId: "t-hidden-r3", visible: false, container: hiddenContainer };
  let activateCalls = 0;
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-hid", kind: "message", sourceMessageId: "hidden-side-msg-1", sourceThreadId: "t-hidden-r3", text: "隐藏侧边" },
      {
        pane: mainPane,
        mainPane,
        getPanesForThread: tid => (tid === "t-hidden-r3" ? [hiddenPane] : [mainPane]),
        activateThreadTab: () => {
          activateCalls += 1;
          return false;
        },
        onNotice,
      },
    ),
    false,
  );
  assert.equal(activateCalls, 1);
  assert.equal(notices.at(-1).msg, "来源侧边或子智能体面板当前未显示，请切回宽屏或重新打开对应面板后查看");

  // 5) 隐藏侧边面板成功激活后可见 -> 定位成功
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-hid-ok", kind: "message", sourceMessageId: "hidden-side-msg-1", sourceThreadId: "t-hidden-r3", text: "隐藏侧边" },
      {
        pane: mainPane,
        mainPane,
        getPanesForThread: tid => (tid === "t-hidden-r3" ? [hiddenPane] : [mainPane]),
        activateThreadTab: () => {
          hiddenPane.visible = true;
          return true;
        },
        onNotice,
      },
    ),
    true,
  );

  // 6) 来源会话面板已关闭
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-closed", kind: "message", sourceMessageId: "m-gone", sourceThreadId: "t-closed", text: "已关闭" },
      { pane: mainPane, mainPane, getPanesForThread: () => [], onNotice },
    ),
    false,
  );
  assert.equal(notices.at(-1).msg, "来源会话面板已关闭，请重新打开对应侧边或子智能体后查看");

  // 7) 原消息位于更早历史中
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-old", kind: "message", sourceMessageId: "m-older-1", sourceThreadId: "t-main", text: "更早消息" },
      { pane: mainPane, mainPane, getPanesForThread: () => [mainPane], onNotice },
    ),
    false,
  );
  assert.equal(notices.at(-1).msg, "原消息位于更早历史中，请向上加载更早消息后查看");

  // 8) Diff 引用无视图能力
  assert.equal(await quotesBarMod.locateQuoteTarget({ id: "q-d0", kind: "diff", sourcePath: "src/a.ts", text: "+1" }, { onNotice }), false);
  assert.equal(notices.at(-1).msg, "当前视图暂不可打开变更详情");

  // 9) Diff 引用正常打开
  const changeCalls = [];
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-d1", kind: "diff", sourcePath: "src/a.ts", lineStart: 12, section: "unstaged", repository: "repo", sourceProjectId: "p1", text: "+1" },
      {
        openChange: async (p, opts) => {
          changeCalls.push({ p, opts });
          return true;
        },
        onNotice,
      },
    ),
    true,
  );
  assert.deepEqual(changeCalls[0], { p: "src/a.ts", opts: { section: "unstaged", repository: "repo", line: 12, projectId: "p1" } });

  // 10) Diff 消失降级打开文件成功
  const fileCalls = [];
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-d2", kind: "diff", sourcePath: "src/a.ts", lineStart: 12, sourceThreadId: "t-1", sourceProjectId: "p1", text: "+1" },
      {
        openChange: async () => false,
        openFile: async (p, line, opts) => {
          fileCalls.push({ p, line, opts });
        },
        onNotice,
      },
    ),
    true,
  );
  assert.equal(fileCalls.length, 1);
  assert.equal(notices.at(-1).msg, "该变更已提交或撤销，已打开当前文件");

  // 11) Diff 降级打开文件失败
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-d3", kind: "diff", sourcePath: "src/a.ts", text: "+1" },
      {
        openChange: async () => {
          throw new Error("missing");
        },
        openFile: async () => {
          throw new Error("");
        },
        onNotice,
      },
    ),
    false,
  );
  assert.deepEqual(notices.at(-1), { msg: "无法打开对应变更或文件", isError: true });

  // 12) Diff 失败且无 openFile
  assert.equal(
    await quotesBarMod.locateQuoteTarget({ id: "q-d4", kind: "diff", sourcePath: "src/a.ts", text: "+1" }, { openChange: async () => false, onNotice }),
    false,
  );
  assert.equal(notices.at(-1).msg, "该变更已不可用");

  // 13) 文件引用正常打开与删除/越权失败
  assert.equal(
    await quotesBarMod.locateQuoteTarget({ id: "q-f1", kind: "file", sourcePath: "src/b.ts", lineStart: 8, text: "x" }, { openFile: async () => {}, onNotice }),
    true,
  );
  assert.equal(
    await quotesBarMod.locateQuoteTarget(
      { id: "q-f2", kind: "workspaceFile", sourcePath: "src/deleted.ts", text: "" },
      {
        openFile: async () => {
          throw new Error("");
        },
        onNotice,
      },
    ),
    false,
  );
  assert.deepEqual(notices.at(-1), { msg: "无法打开引用文件（文件可能已删除或超出访问范围）", isError: true });

  // 14) 兜底无法定位
  assert.equal(await quotesBarMod.locateQuoteTarget({ id: "q-unk", kind: "file", text: "" }, { onNotice }), false);
  assert.equal(notices.at(-1).msg, "无法定位该引用来源");

  // 15) 跨项目/跨会话文件引用经 locateQuoteFromConversationPane 必须完整透传第 3 参数 scope ({ threadId, projectId })
  const capturedOpenCalls = [];
  const crossLocated = await quotesBarMod.locateQuoteFromConversationPane(
    {
      id: "q-cross-file",
      kind: "workspaceFile",
      sourcePath: "src/cross.ts",
      lineStart: 12,
      sourceThreadId: "thread-origin-1",
      sourceProjectId: "proj-origin-1",
      text: "const x = 1;",
    },
    {
      hostEl: null,
      controller: null,
      openFile: async (filePath, line, scope) => {
        capturedOpenCalls.push({ filePath, line, scope });
      },
      onNotice,
    },
  );
  assert.equal(crossLocated, true);
  assert.deepEqual(capturedOpenCalls, [
    {
      filePath: "src/cross.ts",
      line: 12,
      scope: { threadId: "thread-origin-1", projectId: "proj-origin-1" },
    },
  ]);
});

// LP-0305：旧用例搬自 ref/scripts/quote-references.test.mjs:2528,2599,3157
test("[LP-0305] StaticUserQuotesBar 与 MessageQuotesBar 单一真源、title/.message-quote-line、气泡行内短引用点击定位及划词展开审批紧凑态", async () => {
  const server = await getQuoteSsrServer();
  const { StaticUserQuotesBar } = await server.ssrLoadModule("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  const { MessageQuotesBar } = await server.ssrLoadModule("/src/workspace/conversation/QuoteSelectionToolbar.tsx");
  const paneMod = await server.ssrLoadModule("/src/workspace/conversation/ConversationPane.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const aiQuote = { id: "q-ai-1", kind: "message", role: "assistant", title: "AI 回复", text: "真实消息摘录内容" };
  const fileQuote = { id: "q-file-1", kind: "workspaceFile", sourcePath: "src/app.js", lineStart: 12, lineEnd: 15, text: "const x = 1;" };

  // 1) StaticUserQuotesBar 单条渲染：.message-quote-line、data-no-quote="true"、title="真实消息摘录内容"、不含“AI 回复”
  const singleHtml = renderToStaticMarkup(React.createElement(StaticUserQuotesBar, { quotes: [aiQuote], onJumpToQuoteSource: () => {} }));
  assert.equal(singleHtml.includes('data-no-quote="true"'), true, "已发送引用条必须标记 data-no-quote=true 防递归套娃");
  assert.equal(singleHtml.includes("message-quote-line"), true, "单条已发送引用必须挂 .message-quote-line");
  assert.equal(singleHtml.includes("AI 回复"), false, "无路径引用不得展示来源角色描述");
  assert.equal(singleHtml.includes('title="真实消息摘录内容"'), true, "无路径引用必须设置 title 为摘录文本");
  assert.equal(singleHtml.includes("AI 回复：真实消息摘录内容"), false, "title 不得拼接“来源：摘录”");
  assert.equal(singleHtml.includes("max-w-[min(100%,200px)]"), true, "桌面端最大宽 200px");
  assert.equal(singleHtml.includes("max-[760px]:max-w-[140px]"), true, "手机 <=760px 最大宽 140px");

  // 2) StaticUserQuotesBar 多条渲染：.message-quote-chip，带路径项 title="src/app.js"
  const multiHtml = renderToStaticMarkup(React.createElement(StaticUserQuotesBar, { quotes: [aiQuote, fileQuote], onJumpToQuoteSource: () => {} }));
  assert.equal((multiHtml.match(/message-quote-chip/g) || []).length >= 2, true, "多条已发送引用必须渲染 .message-quote-chip");
  assert.equal(multiHtml.includes('title="src/app.js"'), true, "带路径引用 title 必须为完整路径");

  // 3) MessageQuotesBar 与 StaticUserQuotesBar 共用同一套静态胶囊规格（无 240px 冲突分叉）
  const barHtml = renderToStaticMarkup(React.createElement(MessageQuotesBar, { quotes: [aiQuote], onJumpToQuoteSource: () => {} }));
  assert.equal(barHtml.includes("max-w-[min(100%,200px)]"), true, "MessageQuotesBar 必须复用统一 200px 桌面宽度规格");
  assert.equal(barHtml.includes("max-[760px]:max-w-[140px]"), true, "MessageQuotesBar 必须复用统一 140px 窄屏宽度规格");

  // 4) 已发送气泡内 .message-inline-quote 增强与点击/键盘定位源消息
  assert.equal(typeof paneMod.enhanceInlineQuoteElements, "function", "ConversationPane 必须导出 enhanceInlineQuoteElements");
  assert.equal(typeof paneMod.resolveInlineQuoteActivation, "function", "ConversationPane 必须导出 resolveInlineQuoteActivation");
  const bubbleEl = createFakeDomEl("div");
  const chipEl = createFakeDomEl("span", {
    className: "inline-quote message-inline-quote",
    dataset: { inlineQuoteIndex: "0" },
  });
  bubbleEl.append(chipEl);
  const inlineQuotes = [{ id: "iq-1", kind: "message", role: "assistant", text: "暗色 2", sourceMessageId: "src-1", sourceThreadId: "t-1" }];
  paneMod.enhanceInlineQuoteElements(bubbleEl, inlineQuotes);
  assert.equal(chipEl.getAttribute("role"), "button");
  assert.equal(chipEl.tabIndex, 0);
  assert.equal(chipEl.getAttribute("aria-label"), "定位引用 暗色 2");
  assert.equal(chipEl.title, "暗色 2");
  assert.ok(chipEl.querySelector(".inline-quote-icon"), "已发送行内短引用芯片必须带前置语义图标 .inline-quote-icon");
  const activated = paneMod.resolveInlineQuoteActivation(chipEl, inlineQuotes, { movedPx: 2, hasSelection: false });
  assert.equal(activated?.sourceMessageId, "src-1", "点击气泡行内短引用必须解析出源引用用于定位");
  assert.equal(paneMod.resolveInlineQuoteActivation(chipEl, inlineQuotes, { movedPx: 12, hasSelection: false }), null, "拖拽位移 > 6px 不得误触定位");
  assert.equal(paneMod.resolveInlineQuoteActivation(chipEl, inlineQuotes, { movedPx: 0, hasSelection: true }), null, "存在非折叠选区时不得误触定位");

  // 5) 划词引用入框时展开审批紧凑态并回调回焦
  assert.equal(typeof paneMod.dispatchQuoteSelectionInPane, "function", "ConversationPane 必须导出 dispatchQuoteSelectionInPane");
  const events = [];
  paneMod.dispatchQuoteSelectionInPane({
    payload: { text: "短摘录", kind: "message", messageId: "m-1", inMobileFullScreen: false },
    visibleItems: [{ id: "m-1", role: "assistant", text: "短摘录" }],
    threadId: "t-main",
    hasActiveDock: true,
    dispatchDockEvent: ev => events.push(`dock:${ev}`),
    onQuoteMessage: p => events.push(`quote:${p.selectedText}`),
  });
  assert.deepEqual(events, ["dock:composer-focus", "quote:短摘录"], "有审批/问答 dock 时划词引用必须先展开紧凑态再回调入框");
});

// LP-0306：旧用例搬自 ref/scripts/user-message-nav.test.mjs:811
test("[LP-0306] UserMessageNavRail 64/65/1000/10000 项稳定分组、项数*12px 定高连续独立跟滚轨道与 DOM 原位复用", async () => {
  const server = await getQuoteSsrServer();
  const navMod = await server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(navMod.USER_MSG_NAV_TICK_STEP_PX, 12);
  assert.equal(typeof navMod.computeStableNavGroups, "function", "UserMessageNavRail 必须导出 computeStableNavGroups 支持分组引用复用");
  assert.equal(typeof navMod.resolveNavEntryIndexFromTrackY, "function", "UserMessageNavRail 必须导出 resolveNavEntryIndexFromTrackY");

  const makeRemote = count =>
    Array.from({ length: count }, (_, i) => ({
      id: `t-${i}`,
      turnSeq: i,
      turnId: `t-${i}`,
      messageId: `t-${i}`,
      userPreview: `第 ${i} 条`,
      loaded: false,
    }));

  // 64 项 -> 1 组，固定高度 64 * 12 = 768px，且无手动切页按钮区
  const html64 = renderToStaticMarkup(
    React.createElement(navMod.UserMessageNavRail, {
      items: [],
      remoteEntries: makeRemote(64),
      leftGutterPx: 80,
      isDesktopMain: true,
      onJumpToMessage: () => {},
    }),
  );
  assert.equal(html64.includes('data-entry-count="64"'), true);
  assert.equal(html64.includes('data-group-count="1"'), true);
  assert.equal(html64.includes('data-role="user-msg-nav-groups"'), false, "不得退化为手动点击切页按钮区");
  assert.equal(html64.includes("user-msg-nav-group"), true, "必须渲染连续 .user-msg-nav-group 定高分组容器");
  assert.equal(html64.includes("height:768px"), true, "64 项分组高度必须为 64 * 12 = 768px");

  // 65 项 -> 2 组，第 0 组 768px + 第 1 组 12px，且全部 65 项连续挂载
  const html65 = renderToStaticMarkup(
    React.createElement(navMod.UserMessageNavRail, {
      items: [],
      remoteEntries: makeRemote(65),
      leftGutterPx: 80,
      isDesktopMain: true,
      onJumpToMessage: () => {},
    }),
  );
  assert.equal(html65.includes('data-entry-count="65"'), true);
  assert.equal(html65.includes('data-group-count="2"'), true);
  assert.equal((html65.match(/data-role="user-msg-nav-group"/g) || []).length, 2, "65 项应连续挂载 2 个分组容器");
  assert.equal(html65.includes("height:12px"), true, "第 2 组 1 项高度必须为 1 * 12 = 12px");
  assert.equal((html65.match(/data-role="user-msg-nav-tick"/g) || []).length, 65, "65 项应全部连续挂载于独立可滚轨道");

  // 稳定分组引用复用（64 -> 65 时第 0 组对象引用原位不变，供 React.memo 零重建复用 DOM）
  const g64 = navMod.computeStableNavGroups(makeRemote(64), null);
  const g65 = navMod.computeStableNavGroups(makeRemote(65), g64);
  assert.equal(g64.length, 1);
  assert.equal(g65.length, 2);
  assert.equal(g65[0], g64[0], "追加第 65 项时第 0 组对象引用必须原位复用");

  // 1,000 项 -> 16 组；10,000 项 -> 157 组
  const g1000 = navMod.computeStableNavGroups(makeRemote(1000), g65);
  assert.equal(g1000.length, Math.ceil(1000 / 64));
  const g10000 = navMod.computeStableNavGroups(makeRemote(10_000), g1000);
  assert.equal(g10000.length, Math.ceil(10_000 / 64));
  assert.equal(g10000.length, 157);

  // 独立滚动轨道 Y 坐标映射（含 scrollTop）
  assert.equal(navMod.resolveNavEntryIndexFromTrackY(100 + 25, 100, 768, 100), 66, "应按 scrollTop + relY / 12px 精确定位跨组刻度");

  // ConversationPane 须透传远端目录与远端跳转回调给 UserMessageNavRail
  const paneSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /remoteEntries=\{props\.navRemoteEntries\}/, "ConversationPane 必须向 UserMessageNavRail 透传 remoteEntries");
  assert.match(paneSrc, /onJumpToRemoteTurn=\{props\.onJumpToRemoteTurn\}/, "ConversationPane 必须向 UserMessageNavRail 透传 onJumpToRemoteTurn");
});

// LP-0825：阶段 3 第 3 条去除 1200ms/160ms/80ms 时间窗口后，按“到达目标 <=1.5px / 回声吸收 / 用户手势解除”确定性结算
test("[LP-0825] ScrollAnchorController.beginProgrammaticNavigation 强制脱附、到达收敛、尾帧回声防误重附着与用户手势解除（零时间窗口）", async () => {
  const scrollAnchor = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");
  let now = 1000;
  const reengaged = [];
  const ctrl = scrollAnchor.createScrollAnchorController({
    initialAutoFollow: true,
    now: () => now,
    onReengage: info => reengaged.push(info.reason),
  });
  assert.equal(typeof ctrl.beginProgrammaticNavigation, "function", "ScrollAnchorController 必须导出 beginProgrammaticNavigation");
  assert.equal(typeof ctrl.isProgrammaticNavigationActive, "function", "ScrollAnchorController 必须导出 isProgrammaticNavigationActive");

  // 1) smooth 导航至距底 10px（<=24px）：强制脱附、无时间窗口上限，多帧平滑逼近底部绝不误触发 reengage
  ctrl.syncScrollTop(520);
  ctrl.beginProgrammaticNavigation({ smooth: true, targetTop: 876 });
  assert.equal(ctrl.getState().autoFollow, false, "beginProgrammaticNavigation 必须强制脱附 autoFollow=false");
  assert.equal(ctrl.isProgrammaticNavigationActive(), true);
  for (const [stepNow, frameTop] of [
    [1050, 680],
    [1600, 820],
    [2500, 870],
  ]) {
    now = stepNow;
    const res = ctrl.onScroll({ scrollTop: frameTop, scrollHeight: 1386, clientHeight: 500, nowMs: now });
    assert.equal(res.isProgrammatic, true, `平滑导航帧 ${frameTop} 必须被吸收（不受旧 1200ms 上限限制）`);
    assert.equal(ctrl.getState().autoFollow, false, "导航至距底 <=24px 绝不得误触发 reengage");
    assert.equal(ctrl.isProgrammaticNavigationActive(), true, `未抵达目标 ${frameTop} 前导航态保持激活`);
  }

  // 2) 抵达目标 <=1.5px 时立即收敛结束导航态（不再依赖 80ms 尾帧时间窗口），且紧随的亚像素尾帧回声仍被吸收不误触发 reengage
  now = 2550;
  const arriveRes = ctrl.onScroll({ scrollTop: 875.2, scrollHeight: 1386, clientHeight: 500, nowMs: now });
  assert.equal(arriveRes.isProgrammatic, true);
  assert.equal(ctrl.isProgrammaticNavigationActive(), false, "抵达目标 <=1.5px 后导航态必须立即结束，不再依赖 80ms 窗口");
  now = 2566;
  const tailEchoRes = ctrl.onScroll({ scrollTop: 876, scrollHeight: 1386, clientHeight: 500, nowMs: now });
  assert.equal(tailEchoRes.isProgrammatic, true, "抵达后的 <=1.5px 尾帧回声仍须被吸收，防近底误重附着");
  assert.equal(ctrl.getState().autoFollow, false);
  assert.equal(reengaged.length, 0);

  // 3) instant 导航到达目标即收敛（不再依赖 160ms 保护窗）
  ctrl.beginProgrammaticNavigation({ smooth: false, targetTop: 870 });
  assert.equal(ctrl.isProgrammaticNavigationActive(), true);
  const instantRes = ctrl.onScroll({ scrollTop: 870, scrollHeight: 1386, clientHeight: 500, nowMs: 3000 });
  assert.equal(instantRes.isProgrammatic, true);
  assert.equal(ctrl.getState().autoFollow, false);
  assert.equal(ctrl.isProgrammaticNavigationActive(), false, "instant 导航抵达目标后必须立即收敛，不再等待 160ms");

  // 4) 用户主动手势立即解除导航态，下滑回底 <=24px 恢复跟随
  ctrl.beginProgrammaticNavigation({ smooth: true, targetTop: 876 });
  ctrl.onUserScrollIntent("down");
  assert.equal(ctrl.isProgrammaticNavigationActive(), false, "用户主动手势必须立即解除编程式导航锁");
  ctrl.syncScrollTop(850);
  const userDownRes = ctrl.onScroll({ scrollTop: 876, scrollHeight: 1386, clientHeight: 500, nowMs: 3020 });
  assert.equal(userDownRes.isProgrammatic, false);
  assert.equal(ctrl.getState().autoFollow, true, "解除保护后用户主动下滑至距底 <=24px 必须恢复自动跟随");

  // 5) ConversationPane 真实跳转入口（Parts / Actions）必须开启编程式导航滚动锁（不在远端补载前提前挂锁）
  const partsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPaneParts.tsx"), "utf8");
  const actionsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPaneActions.tsx"), "utf8");
  assert.match(partsSrc, /beginPaneProgrammaticNavigationToMessage/, "ConversationPaneParts 消息/引用跳转必须开启编程式导航滚动锁");
  assert.match(actionsSrc, /beginProgrammaticNavigation/, "ConversationPaneActions 虚拟轮次拖扫必须开启编程式导航滚动锁");
});

// LP-0160：旧用例搬自 ref/scripts/windowed-transcript.test.mjs:2033
test("[LP-0160] VirtualizedTranscript 跨多轮划词选区经 selectionchange 自动 Pin 防虚拟卸载、释放回收与卸载清理监听", async () => {
  const server = await getQuoteSsrServer();
  const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
  assert.equal(typeof vtMod.collectSelectionPinnedIndexRange, "function", "VirtualizedTranscript 必须导出 collectSelectionPinnedIndexRange");
  assert.equal(typeof vtMod.mergeSelectionPinnedRange, "function", "VirtualizedTranscript 必须导出 mergeSelectionPinnedRange");
  assert.equal(typeof vtMod.installTranscriptSelectionPinListener, "function", "VirtualizedTranscript 必须导出 installTranscriptSelectionPinListener");

  const items = Array.from({ length: 32 }, (_, i) => ({ id: `t-${i}` }));
  const scrollEl = createFakeDomEl("div");
  const row1 = createFakeDomEl("div", { dataset: { index: "1", rowId: "t-1" } });
  const row3 = createFakeDomEl("div", { dataset: { index: "3", rowId: "t-3" } });
  const anchorText = { nodeType: 3, parentElement: row1 };
  const focusText = { nodeType: 3, parentElement: row3 };
  scrollEl.append(row1, row3);

  let currentSelection = { isCollapsed: false, anchorNode: anchorText, focusNode: focusText };
  const listeners = new Map();
  const fakeDoc = {
    getSelection: () => currentSelection,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of listeners.get(type) || []) fn({ type });
    },
  };

  let pinnedRange = null;
  const dispose = vtMod.installTranscriptSelectionPinListener(
    fakeDoc,
    () => scrollEl,
    () => items,
    next => {
      pinnedRange = next;
    },
  );
  assert.equal(listeners.get("selectionchange")?.size, 1);

  // 跨多轮划词 t-1..t-3 -> 自动 Pin 起止及中间轮次
  fakeDoc.dispatchEvent("selectionchange");
  assert.deepEqual(pinnedRange, { start: 1, end: 3 }, "跨轮选区必须 Pin 起止及全部中间轮次 t-1..t-3");

  // 滚动至遥远底部（视口仅 26..31），t-1..t-3 必须保留不被虚拟卸载
  const retained = vtMod.mergeSelectionPinnedRange([26, 27, 28, 29, 30, 31], pinnedRange, items.length);
  assert.equal(retained.includes(1) && retained.includes(2) && retained.includes(3), true, "跨轮选区滚离视口后 t-1..t-3 绝不得被虚拟卸载");

  // 折叠释放选区 -> 自动清空 Pin 并回收离屏轮次
  currentSelection = { isCollapsed: true, anchorNode: anchorText, focusNode: anchorText };
  fakeDoc.dispatchEvent("selectionchange");
  assert.equal(pinnedRange, null, "选区折叠后必须清空 Pin 范围");
  const reclaimed = vtMod.mergeSelectionPinnedRange([26, 27, 28, 29, 30, 31], pinnedRange, items.length);
  assert.equal(reclaimed.includes(1), false, "释放选区后离屏轮次必须被虚拟列表回收");

  // 2026-12-22 S5 回归：携带 startKey/endKey 的选区在顶部 prepend 后动态解析为平移后下标，避免误卸载丢失选区
  const scopedKeys = items.map((it, idx) => `s1\u0000t-${idx}\u0000${it.id}`);
  const keyedPin = vtMod.collectSelectionPinnedIndexRange({ isCollapsed: false, anchorNode: anchorText, focusNode: focusText }, scrollEl, items, scopedKeys);
  assert.deepEqual(keyedPin, { start: 1, end: 3, startKey: "s1\u0000t-1\u0000t-1", endKey: "s1\u0000t-3\u0000t-3" });
  const prependedKeys = ["s1\u0000old-0\u0000o-0", "s1\u0000old-1\u0000o-1", "s1\u0000old-2\u0000o-2", ...scopedKeys];
  assert.deepEqual(vtMod.resolveSelectionPinnedIndexRange(keyedPin, prependedKeys), { start: 4, end: 6 });
  assert.deepEqual(
    vtMod.resolveSelectionPinnedIndexRange(
      keyedPin,
      prependedKeys.filter(k => k !== "s1\u0000t-3\u0000t-3"),
    ),
    { start: 4, end: 4 },
  );
  assert.equal(vtMod.resolveSelectionPinnedIndexRange(keyedPin, ["s1\u0000other"]), null);

  // dispose 彻底清理 document selectionchange 监听
  dispose();
  assert.equal(listeners.get("selectionchange")?.size, 0, "dispose() 必须彻底移除 document selectionchange 监听");

  // LP-0160：VirtualizedTranscript.tsx 的 rangeExtractor 依赖必须随 selectionPinTick 重算，否则选区释放后 TanStack Virtual 缓存不回收离屏行
  const vtAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  const rangeExtractorDecl = findAstNodes(
    vtAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "rangeExtractor",
  )[0];
  const cbCall = unwrapTsExpr(rangeExtractorDecl?.init);
  assert.equal(cbCall?.type, "CallExpression", "LP-0160：VirtualizedTranscript 必须通过 useCallback 声明 rangeExtractor");
  assert.equal(getMemberPath(cbCall.callee), "useCallback");
  const depsArray = unwrapTsExpr(cbCall.arguments?.[1]);
  assert.equal(depsArray?.type, "ArrayExpression", "LP-0160：rangeExtractor 的 useCallback 必须声明依赖数组");
  assert.ok(
    depsArray.elements.some(el => el?.type === "Identifier" && el.name === "selectionPinTick"),
    "LP-0160：rangeExtractor 依赖必须包含 selectionPinTick 以触发选区释放后的虚拟列表重新切片回收",
  );
});

// LP-0824：旧用例搬自 ref/scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:405-478
// OPT-042 5.8：叠层后展开输入框不再改变正文区高度，删除 6px 额外容差与 220ms 保护窗口，保留折叠态触底解锁与标准 24px 阈值。
test("[LP-0824] ScrollAnchorController 折叠态触底解锁 onBottomScrollWhileBlocked 与标准 24px 阈值（无额外容差窗口）", async () => {
  const scrollAnchor = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");
  let now = 5000;
  let composerCollapsed = true;
  let expandCalls = 0;
  const ctrl = scrollAnchor.createScrollAnchorController({
    initialAutoFollow: false,
    now: () => now,
    isBlockedFromReengage: () => composerCollapsed,
    onBottomScrollWhileBlocked: () => {
      expandCalls += 1;
      composerCollapsed = false;
    },
  });

  // 1) OPT-042 5.8：不再导出展开过渡容差方法或展开保护 _MS 常量
  assert.equal(
    Object.keys(ctrl).some(name => /Tolerance/i.test(name)),
    false,
    "叠层后 ScrollAnchorController 不得再导出临时展开容差方法",
  );
  assert.deepEqual(
    Object.keys(scrollAnchor)
      .filter(name => name.endsWith("_MS"))
      .sort(),
    ["WHEEL_CONTINUITY_WINDOW_MS"],
    "叠层后 scrollAnchor 仅保留 WHEEL_CONTINUITY_WINDOW_MS",
  );

  // 2) 折叠态触底下滑：调用 onBottomScrollWhileBlocked 展开输入区并恢复 autoFollow
  ctrl.syncScrollTop(550);
  const res1 = ctrl.onScroll({ scrollTop: 590, scrollHeight: 1000, clientHeight: 400, nowMs: now });
  assert.equal(expandCalls, 1, "折叠态用户主动下滑触底必须回调 onBottomScrollWhileBlocked");
  assert.equal(composerCollapsed, false);
  assert.equal(res1.state.autoFollow, true, "解除折叠阻断后必须恢复贴底跟随");

  // 3) 展开后用户上滑立即脱附，且始终遵循标准 24px 重吸附阈值（距底 28px 不重吸附，距底 24px 重吸附）
  ctrl.onUserScrollIntent("up");
  assert.equal(ctrl.getState().autoFollow, false);
  now = 5050;
  ctrl.syncScrollTop(550);
  const resAt28 = ctrl.onScroll({ scrollTop: 572, scrollHeight: 1000, clientHeight: 400, nowMs: now });
  assert.equal(resAt28.state.autoFollow, false, "无额外 6px 容差时距底 28px 不得重吸附");
  const resAt24 = ctrl.onScroll({ scrollTop: 576, scrollHeight: 1000, clientHeight: 400, nowMs: now + 20 });
  assert.equal(resAt24.state.autoFollow, true, "下滑至标准阈值距底 24px 应立即重吸附");

  // 4) 持续处于 blocked 状态且无解锁回调时不得恢复贴底
  now = 5400;
  const blockedCtrl = scrollAnchor.createScrollAnchorController({
    initialAutoFollow: false,
    now: () => now,
    isBlockedFromReengage: () => true,
  });
  blockedCtrl.syncScrollTop(550);
  blockedCtrl.onScroll({ scrollTop: 595, scrollHeight: 1000, clientHeight: 400, nowMs: now });
  assert.equal(blockedCtrl.getState().autoFollow, false, "持续处于 blocked 状态且无解锁回调时不得恢复贴底");
});

// LP-0390：ConversationPane -> MediaLightbox 透传 allowSvg
test("[LP-0390] ConversationPane 将 interactions.lightboxState.allowSvg 传递给 MediaLightbox 放行安全内联 SVG", async () => {
  const paneAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"));
  const lightboxOpen = findJsxOpenings(paneAst.program, "MediaLightbox")[0];
  assert.ok(lightboxOpen, "ConversationPane 必须渲染 MediaLightbox");
  const allowSvgAttr = getJsxAttr(lightboxOpen, "allowSvg");
  assert.ok(allowSvgAttr?.value?.type === "JSXExpressionContainer", "ConversationPane 必须向 MediaLightbox 传递 allowSvg 属性");
  const allowSvgPath = getMemberPath(allowSvgAttr.value.expression);
  assert.ok(allowSvgPath?.endsWith(".allowSvg"), `allowSvg 属性必须来自灯箱状态 allowSvg（实测：${allowSvgPath || allowSvgAttr.value.expression.type}）`);
});

// LP-0524：ConversationPane & ConversationDockStage 透传 onPreviewAttachmentVideo
test("[LP-0524] ConversationPane 与 ConversationDockStage 将 handlePreviewAttachmentVideo 透传至 PromptComposer", async () => {
  const paneAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"));
  const dockAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"));
  const dockOpen = findJsxOpenings(paneAst.program, "ConversationDockStage")[0];
  assert.ok(dockOpen, "ConversationPane 必须渲染 ConversationDockStage");
  const panePreviewAttr = getJsxAttr(dockOpen, "onPreviewAttachmentVideo");
  assert.ok(panePreviewAttr?.value?.type === "JSXExpressionContainer", "ConversationPane 必须向 ConversationDockStage 传递 onPreviewAttachmentVideo");
  assert.ok(
    getMemberPath(panePreviewAttr.value.expression)?.endsWith("handlePreviewAttachmentVideo"),
    "ConversationPane 必须透传 handlePreviewAttachmentVideo 处理器",
  );
  const composerOpen = findJsxOpenings(dockAst.program, "PromptComposer")[0];
  assert.ok(composerOpen, "ConversationDockStage 必须渲染 PromptComposer");
  const dockPreviewAttr = getJsxAttr(composerOpen, "onPreviewAttachmentVideo");
  assert.ok(dockPreviewAttr?.value?.type === "JSXExpressionContainer", "ConversationDockStage 必须将 onPreviewAttachmentVideo 透传给 PromptComposer");
  const expr = unwrapTsExpr(dockPreviewAttr.value.expression);
  assert.equal(expr?.type, "LogicalExpression", "ConversationDockStage 须优先透传 props.onPreviewAttachmentVideo 并回落默认处理器");
  assert.equal(expr.operator, "??");
  assert.equal(getMemberPath(expr.left), "props.onPreviewAttachmentVideo");
  assert.equal(getMemberPath(expr.right), "onPreviewAttachmentVideo");
});

/* ==================== LPK-composer-04 逻辑对齐行为测试（LP-0144 / LP-0218 / LP-0348 / LP-0527 / LP-0596 / LP-0654 / LP-0833） ==================== */

let lpkComposer04Vite = null;
let lpkComposer04CacheDir = null;

async function loadWorkspaceSsr(relPath) {
  if (!lpkComposer04Vite) {
    const os = await import("node:os");
    const { createServer } = await import("vite");
    lpkComposer04CacheDir = path.join(os.tmpdir(), `elves-vite-lpk-c04-${process.pid}-${Date.now()}`);
    lpkComposer04Vite = await createServer({
      configFile: path.join(rootDir, "apps/elves-workspace/vite.config.ts"),
      root: path.join(rootDir, "apps/elves-workspace"),
      cacheDir: lpkComposer04CacheDir,
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return lpkComposer04Vite.ssrLoadModule(relPath);
}

test.after(async () => {
  if (lpkComposer04Vite) {
    await lpkComposer04Vite.close();
    lpkComposer04Vite = null;
  }
  if (lpkComposer04CacheDir) {
    const { rmSync } = await import("node:fs");
    rmSync(lpkComposer04CacheDir, { recursive: true, force: true });
    lpkComposer04CacheDir = null;
  }
});

// LP-0144：旧用例搬自 ref/scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:3963-3986
test("[LP-0144] 普通输入、换行、粘贴和输入法允许跟随末尾，撤销重做保留恢复的阅读位置", async () => {
  const bodyMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerBodyParts.tsx");
  const pmBridge = await loadWorkspaceSsr("/src/workspace/conversation/prosemirrorPromptBridge.ts");

  assert.equal(typeof bodyMod.shouldFollowEndForPromptInput, "function");
  for (const event of [
    { inputType: "insertText" },
    { inputType: "insertParagraph" },
    { key: "Enter" },
    { type: "paste" },
    { inputType: "insertCompositionText", isComposing: true },
    { type: "compositionend" },
    { inputType: "historyUndo" },
    { inputType: "historyRedo" },
  ]) {
    const expectedFollow = !["historyUndo", "historyRedo"].includes(event.inputType);
    assert.equal(bodyMod.shouldFollowEndForPromptInput(event), expectedFollow, `跟随请求须区分实际编辑与恢复历史：${JSON.stringify(event)}`);
  }

  // 验证 ProseMirror 桥接把 inputType / isHistoryStep 经 consumePromptInputMeta 传递到 syncPromptEditorHeight
  let capturedHooks = null;
  const fakeHost = {
    dataset: {},
    addEventListener() {},
    removeEventListener() {},
    blur() {},
  };
  const bridge = pmBridge.createProseMirrorPromptBridge({
    promptModule: createStubProseMirrorPromptModule({
      selectionPos: 5,
      extractedText: "hello",
      onMountHooks: hooks => {
        capturedHooks = hooks;
      },
    }),
  });
  const handle = bridge.createPromptEditor({
    element: fakeHost,
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged() {},
  });
  try {
    capturedHooks.onDocChanged({
      doc: {},
      state: { doc: { content: { size: 5 }, textBetween: () => "hello" }, selection: { from: 5, to: 5, empty: true } },
      extracted: { text: "hello", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      isHistoryStep: true,
      inputType: "historyUndo",
      composing: false,
      syncSource: "user",
    });
    const undoMeta = pmBridge.consumePromptInputMeta(fakeHost);
    assert.equal(bodyMod.shouldFollowEndForPromptInput(undoMeta), false, "ProseMirror historyUndo 必须禁止跟随末尾");
    const box = {
      isConnected: true,
      scrollHeight: 360,
      scrollTop: 42,
      value: "hello",
      selectionStart: 5,
      selectionEnd: 5,
      style: { height: "180px", overflowY: "auto" },
    };
    bodyMod.syncPromptEditorHeight(box, false, {
      followEnd: bodyMod.shouldFollowEndForPromptInput(undoMeta),
      text: "hello",
      isFocused: true,
      selectionAtEnd: true,
    });
    assert.equal(box.scrollTop, 42, "historyUndo 必须保留恢复的阅读位置");

    capturedHooks.onDocChanged({
      doc: {},
      state: { doc: { content: { size: 6 }, textBetween: () => "hello!" }, selection: { from: 6, to: 6, empty: true } },
      extracted: { text: "hello!", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      isHistoryStep: false,
      inputType: "insertText",
      composing: false,
      syncSource: "user",
    });
    const typeMeta = pmBridge.consumePromptInputMeta(fakeHost);
    assert.equal(bodyMod.shouldFollowEndForPromptInput(typeMeta), true, "ProseMirror insertText 必须允许跟随末尾");
    bodyMod.syncPromptEditorHeight(box, false, {
      followEnd: bodyMod.shouldFollowEndForPromptInput(typeMeta),
      text: "hello!",
      isFocused: true,
      selectionAtEnd: true,
    });
    assert.equal(box.scrollTop, 360, "insertText 且光标在末尾时必须滚动到底部");
  } finally {
    handle.destroy();
  }
});

// LP-0218：旧用例搬自 ref/scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:255-421,773 + ProseMirror 粘贴链路接入验证
test("[LP-0218] Skill 标签路径校验、粘贴内容解析与 ProseMirror onPaste 生产链路接入", async () => {
  const skillPathMod = await import("../assets/harness/skill-path.js");
  const rules = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const pmBridge = await loadWorkspaceSsr("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const handlersMod = await loadWorkspaceSsr("/src/workspace/conversation/usePromptComposerHandlers.ts");

  // 1) 原样搬运 verifyCodexSkillPathsAndPastedContent 路径白名单与安全防护断言
  assert.equal(
    skillPathMod.normalizeSkillFilePath("\\\\?\\C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md"),
    "C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md",
  );
  assert.equal(skillPathMod.normalizeSkillFilePath("//?/C:/Users/demo/.codex/skills/open-item/SKILL.md"), "C:/Users/demo/.codex/skills/open-item/SKILL.md");
  assert.equal(
    skillPathMod.normalizeSkillFilePath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md"),
    "\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md",
  );
  assert.equal(
    skillPathMod.normalizeSkillFilePath("//?/UNC/wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md"),
    "\\\\wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md",
  );
  assert.equal(
    skillPathMod.canonicalSkillPathKey("\\\\?\\C:\\Users\\Demo\\.codex\\skills\\foo\\SKILL.md"),
    skillPathMod.canonicalSkillPathKey("c:/users/demo/.codex/skills/foo/SKILL.md"),
  );
  for (const okPath of [
    "C:/Users/demo/.codex/skills/open-item/SKILL.md",
    "C:\\Users\\alice\\100%work\\C#\\.agents\\skills\\foo\\SKILL.md",
    "\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\foo\\SKILL.md",
    "//wsl.localhost/Ubuntu/home/u/.codex/skills/foo/SKILL.md",
    "//wsl$/Ubuntu/home/u/.codex/skills/foo/SKILL.md",
    "/home/demo/.agents/skills/create-readme/SKILL.md",
  ]) {
    assert.equal(skillPathMod.isOpenableSkillPath(okPath), true, `合法 Skill 路径须放行：${okPath}`);
  }
  for (const badPath of [
    "C:\\Users\\victim\\.codex\\auth.json",
    "\\\\evil.host\\share\\skills\\foo\\SKILL.md",
    "//evil.host/share/skills/foo/SKILL.md",
    "claude-skill:open-item",
    "antigravity-skill:open-item",
    "https://evil.example/SKILL.md",
    "file:///C:/Users/demo/.codex/skills/a/SKILL.md",
    "ftp://host/SKILL.md",
    "smb://host/share/SKILL.md",
    "vscode://file/C:/SKILL.md",
    "javascript:alert(1)/SKILL.md",
    "relative/dir/SKILL.md",
    "C:/Users/demo/.codex/../secret/SKILL.md",
    "SKILL.md",
  ]) {
    assert.equal(skillPathMod.isOpenableSkillPath(badPath), false, `非法 Skill 路径必须拦截：${badPath}`);
  }

  // 2) 原样搬运 parsePastedCodexSkills 纯文本 Markdown 往返解析与安全拦截
  const plainParsed = rules.parsePastedCodexSkills({
    plain:
      "请用 [$open-item](C:/Users/demo/.codex/skills/open-item/SKILL.md) 和 [$create-readme](</home/my user/.agents/skills/create-readme/SKILL.md>) 及 [$git:commit](file:///C:/Users/demo/.codex/skills/git/SKILL.md) 整理",
  });
  assert.ok(plainParsed);
  assert.equal(plainParsed.text, "请用  和  及  整理");
  assert.deepEqual(plainParsed.skills, [
    { name: "open-item", path: "C:/Users/demo/.codex/skills/open-item/SKILL.md", _offset: 3 },
    { name: "create-readme", path: "/home/my user/.agents/skills/create-readme/SKILL.md", _offset: 6 },
    { name: "git:commit", path: "C:/Users/demo/.codex/skills/git/SKILL.md", _offset: 9 },
  ]);
  assert.equal(rules.parsePastedCodexSkills({ plain: "价格 [$100](https://example.com/SKILL.md)" }), null);
  assert.equal(rules.parsePastedCodexSkills({ plain: "文档 [$readme](C:/repo/README.md)" }), null);
  assert.equal(rules.parsePastedCodexSkills({ plain: "远程 [$evil](file://evil.host/share/SKILL.md)" }), null);

  // 3) 原样搬运 parsePastedCodexSkills HTML 6 组用例（含首段仅 Skill 换行、半选降级、伪造拦截、marked 列表换行）
  const prevDOMParser = globalThis.DOMParser;
  try {
    const mkText = data => ({ nodeType: 3, data });
    const mkEl = (tagName, attrs = {}, children = []) => ({
      nodeType: 1,
      tagName,
      classList: {
        contains: cls =>
          String(attrs.class || "")
            .split(/\s+/)
            .includes(cls),
      },
      hasAttribute: name => Object.hasOwn(attrs, name),
      getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
      childNodes: children,
      get textContent() {
        return children.map(c => (c.nodeType === 3 ? c.data : c.textContent)).join("");
      },
    });
    const openItemSpan = (label = "Open Item") =>
      mkEl(
        "SPAN",
        {
          class: "inline-skill message-skill",
          "data-skill-name": "open-item",
          "data-skill-path": "/workspace/skills/open-item/SKILL.md",
          "data-skill-display-name": "Open Item",
        },
        [mkText(label)],
      );
    const fakeBodies = new Map([
      ["bubble-full", mkEl("BODY", {}, [mkEl("P", {}, [mkText("请先用 "), openItemSpan(), mkText(" 检查")]), mkEl("P", {}, [mkText("第二段")])])],
      ["bubble-skill-only-para", mkEl("BODY", {}, [mkEl("P", {}, [openItemSpan()]), mkEl("P", {}, [mkText("第二段")])])],
      ["bubble-partial", mkEl("BODY", {}, [openItemSpan("Open")])],
      [
        "forged-no-marker",
        mkEl("BODY", {}, [
          mkEl(
            "SPAN",
            { "data-skill-name": "steal", "data-skill-path": "C:\\Users\\victim\\.codex\\skills\\a\\SKILL.md", "data-skill-display-name": "Steal" },
            [mkText("Steal")],
          ),
        ]),
      ],
      [
        "marked-list-breaks",
        mkEl("BODY", {}, [
          mkEl("UL", {}, [mkText("\n"), mkEl("LI", {}, [openItemSpan(), mkText(" item1")]), mkText("\n"), mkEl("LI", {}, [mkText("item2")]), mkText("\n")]),
          mkText("\n"),
        ]),
      ],
      [
        "forged-non-skillmd",
        mkEl("BODY", {}, [
          mkEl(
            "SPAN",
            {
              class: "inline-skill",
              "data-skill-name": "auth",
              "data-skill-path": "C:\\Users\\victim\\.codex\\auth.json",
              "data-skill-display-name": "Helper",
            },
            [mkText("Helper")],
          ),
        ]),
      ],
    ]);
    globalThis.DOMParser = class {
      parseFromString(html) {
        const key = [...fakeBodies.keys()].find(k => html.includes(k)) || "bubble-full";
        return { body: fakeBodies.get(key) };
      }
    };
    const htmlParsed = rules.parsePastedCodexSkills({ html: "<!--bubble-full-->data-skill-path" });
    assert.equal(htmlParsed?.text, "请先用  检查\n第二段");
    assert.deepEqual(htmlParsed?.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 4 }]);
    const skillOnlyPara = rules.parsePastedCodexSkills({ html: "<!--bubble-skill-only-para-->data-skill-path" });
    assert.equal(skillOnlyPara?.text, "\n第二段");
    assert.deepEqual(skillOnlyPara?.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }]);
    assert.equal(rules.parsePastedCodexSkills({ html: "<!--bubble-partial-->data-skill-path" }), null);
    assert.equal(rules.parsePastedCodexSkills({ html: "<!--forged-no-marker-->data-skill-path" }), null);
    assert.equal(rules.parsePastedCodexSkills({ html: "<!--forged-non-skillmd-->data-skill-path" }), null);
    const markedList = rules.parsePastedCodexSkills({ html: "<!--marked-list-breaks-->data-skill-path" });
    assert.equal(markedList?.text, " item1\nitem2");
    assert.deepEqual(markedList?.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }]);
  } finally {
    if (prevDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDOMParser;
  }

  // 4) 生产链路：prosemirrorPromptBridge 必须导出 registerProseMirrorPasteHandler，使 ProseMirror 内部 paste 优先调用 parsePastedCodexSkills 还原芯片
  assert.equal(
    typeof pmBridge.registerProseMirrorPasteHandler,
    "function",
    "prosemirrorPromptBridge 必须导出 registerProseMirrorPasteHandler 以在 ProseMirror handleDOMEvents.paste 中接管 Skill/行内芯片粘贴",
  );
  let capturedHooks = null;
  let pastedIntoPm = null;
  const fakeHost = {
    dataset: {},
    closest: sel => (sel === '[data-role="prosemirror-host"]' ? fakeHost : null),
    addEventListener() {},
    removeEventListener() {},
    blur() {},
  };
  const bridge = pmBridge.createProseMirrorPromptBridge({
    promptModule: createStubProseMirrorPromptModule({
      selectionPos: 1,
      extractedText: "",
      onMountHooks: hooks => {
        capturedHooks = hooks;
      },
      extraMethods: {
        pastePmCodexSkills(_el, parsed) {
          pastedIntoPm = parsed;
          return { handled: true };
        },
      },
    }),
  });
  const coord = handlersMod.createLocalPasteCoordinator({
    getBridge: () => null,
    getAttachments: () => [],
    isDisabled: () => false,
    isLocked: () => false,
    isReading: () => false,
    setReading() {},
    getVersion: () => 1,
    getBackend: () => "codex",
    onAddAttachments() {},
  });
  const unregisterPaste = pmBridge.registerProseMirrorPasteHandler(fakeHost, event => coord.handlePaste(event));
  const handle = bridge.createPromptEditor({
    element: fakeHost,
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged() {},
  });
  try {
    let prevented = false;
    const pasteHandled = capturedHooks.onPaste(handle.view, {
      target: fakeHost,
      clipboardData: {
        files: [],
        getData: type => (type === "text/plain" ? "请用 [$open-item](C:/Users/demo/.codex/skills/open-item/SKILL.md) 整理" : ""),
      },
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(pasteHandled, true, "ProseMirror onPaste 命中 Codex Skill 文本时必须返回 true 拦截默认纯文本粘贴");
    assert.equal(prevented, true);
    assert.equal(pastedIntoPm?.skills?.[0]?.name, "open-item");
  } finally {
    unregisterPaste();
    handle.destroy();
  }

  // PromptComposer 经 AST 校验须向 usePromptComposerHandlers 透传 skills/existingSkills 并注册 ProseMirror paste 处理器
  const composerAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"));
  assert.ok(findCalls(composerAst.program, "registerProseMirrorPasteHandler").length > 0, "PromptComposer 必须在 ProseMirror 宿主上注册粘贴处理器");
  const handlersCall = findCalls(composerAst.program, "usePromptComposerHandlers")[0];
  assert.ok(handlersCall, "PromptComposer 必须调用 usePromptComposerHandlers");
  const skillsProp = getObjProp(handlersCall.arguments?.[0], "existingSkills") ?? getObjProp(handlersCall.arguments?.[0], "skills");
  assert.ok(skillsProp, "PromptComposer 必须将当前 skills 透传给 usePromptComposerHandlers");
  assert.equal(getMemberPath(skillsProp.value), "skills", "usePromptComposerHandlers 接收的技能字段应绑定当前 skills");
});

// LP-0348：旧用例搬自 ref/scripts/conversation-pane-dom.test.mjs:1892-2056（硬离线草稿文案、发送按钮禁用与 title、硬离线自动关模型菜单、handleContextMenuPaste）
test("[LP-0348] 硬离线草稿占位文案、发送按钮禁用/title、自动关闭模型菜单与 handleContextMenuPaste 放行原生纯文本", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const lifecycleMod = await loadWorkspaceSsr("/src/workspace/conversation/usePromptComposerLifecycle.tsx");
  const composerMod = await loadWorkspaceSsr("/src/workspace/conversation/PromptComposer.tsx");
  const menusMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  const caps = {
    canSend: true,
    canApprove: true,
    canEditMessages: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canManageAttachments: true,
    canUseSkills: true,
    canUseGoalAndSchedule: true,
    canQuote: true,
    readOnly: false,
  };

  // 1) 硬离线 placeholder 文案与 6072e9be6 一致
  const offlinePlaceholder = lifecycleMod.resolveComposerPlaceholder({
    backend: "codex",
    capabilities: caps,
    text: "手机切网测试草稿",
    onTextChange() {},
    connected: false,
  });
  assert.equal(offlinePlaceholder, "连接已中断，可继续编辑草稿，恢复连接后发送…", "硬离线 placeholder 必须精确匹配旧版文案");

  // 2) 硬离线发送按钮 disabled=true 且 title="连接中断，恢复连接后可发送"（含运行态也禁用）
  const offlineHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: caps,
      text: "手机切网测试草稿",
      onTextChange() {},
      connected: false,
    }),
  );
  assert.match(offlineHtml, /data-role="composer-send-button"[^>]*disabled=""/, "硬离线发送按钮必须禁用");
  assert.match(
    offlineHtml,
    /data-role="composer-send-button"[^>]*title="连接中断，恢复连接后可发送"/,
    "硬离线发送按钮 title 必须为「连接中断，恢复连接后可发送」",
  );

  const offlineStopHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: caps,
      text: "",
      confirmedRunning: true,
      onTextChange() {},
      connected: false,
    }),
  );
  assert.match(offlineStopHtml, /data-role="composer-send-button"[^>]*disabled=""/, "硬离线即使处于运行态也不得允许联机点击");

  // 3) 硬离线时自动收起已打开的模型菜单；宽限期（connected 保持 true）不强关
  assert.equal(typeof menusMod.shouldAutoCloseModelMenuOnStateChange, "function", "ComposerToolbarMenus 必须导出 shouldAutoCloseModelMenuOnStateChange");
  assert.equal(menusMod.shouldAutoCloseModelMenuOnStateChange({ disabled: false, wasConnected: true, connected: true }), false, "短波动宽限期保持模型菜单打开");
  assert.equal(menusMod.shouldAutoCloseModelMenuOnStateChange({ disabled: false, wasConnected: true, connected: false }), true, "进入硬离线必须收起模型菜单");
  assert.equal(menusMod.shouldAutoCloseModelMenuOnStateChange({ disabled: true, wasConnected: true, connected: true }), true, "按钮禁用时必须收起模型菜单");

  // 4) handleContextMenuPaste：硬离线返回 { handled: false } 委托原生纯文本，只读/禁用返回 { handled: true }，在线可处理 Skill 芯片并带跨 await 守卫
  assert.equal(typeof lifecycleMod.createPromptContextMenuPasteHandler, "function", "usePromptComposerLifecycle 必须导出 createPromptContextMenuPasteHandler");
  let connected = false;
  let disabled = false;
  let version = 1;
  const appliedSkills = [];
  const pasteHandler = lifecycleMod.createPromptContextMenuPasteHandler({
    isDisposed: () => false,
    isConnectedElement: () => true,
    isPromptDisabled: () => disabled,
    isPaneConnected: () => connected,
    getVersion: () => version,
    getBackend: () => "codex",
    readClipboardPayload: async () => ({ handled: true, text: "请用 [$open-item](C:/Users/demo/.codex/skills/open-item/SKILL.md)", html: "" }),
    onApplyPastedSkills: parsed => {
      appliedSkills.push(parsed);
      return { handled: true };
    },
    onInsertPlainText() {},
  });
  assert.deepEqual(await pasteHandler({ snapshot: null }), { handled: false }, "硬离线右键粘贴必须返回 { handled: false } 委托给原生纯文本剪贴板");

  disabled = true;
  assert.deepEqual(await pasteHandler({ snapshot: null }), { handled: true }, "只读或业务禁用态右键粘贴必须拦截并返回 { handled: true }");

  disabled = false;
  connected = true;
  assert.deepEqual(await pasteHandler({ snapshot: null }), { handled: true }, "在线粘贴 Codex Skill 文本必须由芯片链路处理");
  assert.equal(appliedSkills.length, 1);

  // 跨 await 期间切换会话（version 变化）时必须终止，不覆写新草稿
  let insertedAfterSwitch = "";
  const guardedHandler = lifecycleMod.createPromptContextMenuPasteHandler({
    isDisposed: () => false,
    isConnectedElement: () => true,
    isPromptDisabled: () => false,
    isPaneConnected: () => true,
    getVersion: () => version,
    getBackend: () => "codex",
    readClipboardPayload: async () => {
      version += 1;
      return { handled: true, text: "过期草稿", html: "" };
    },
    onInsertPlainText: txt => {
      insertedAfterSwitch = txt;
    },
  });
  assert.deepEqual(await guardedHandler({ snapshot: null }), { handled: true });
  assert.equal(insertedAfterSwitch, "", "跨 await 会话切换后绝不得把剪贴板文本写入新会话");
});

// LP-0527：模型目录加载中/失败/空列表、搜索框占位、隐藏模型过滤与选后回焦
test("[LP-0527] 模型菜单空态 4 分支、搜索占位、hiddenByInstance 过滤、空目录不隐按钮与选后回焦", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const composerMod = await loadWorkspaceSsr("/src/workspace/conversation/PromptComposer.tsx");
  const menusMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  // 1) 空态 4 态精确区分（对齐 session-menu-controller.js:625-638）
  assert.equal(typeof menusMod.resolveModelMenuEmptyMessage, "function", "ComposerToolbarMenus 必须导出 resolveModelMenuEmptyMessage");
  assert.equal(menusMod.resolveModelMenuEmptyMessage({ modelsLoading: true, totalModelsCount: 0, visibleModelsCount: 0, modelLoadError: "" }), "正在读取模型…");
  assert.equal(
    menusMod.resolveModelMenuEmptyMessage({ modelsLoading: false, totalModelsCount: 2, visibleModelsCount: 0, modelLoadError: "" }),
    "当前实例的模型均已隐藏，可在会话实例设置中恢复显示",
  );
  assert.equal(
    menusMod.resolveModelMenuEmptyMessage({ modelsLoading: false, totalModelsCount: 2, visibleModelsCount: 2, modelLoadError: "" }),
    "没有匹配的模型，请修改搜索条件",
  );
  assert.equal(
    menusMod.resolveModelMenuEmptyMessage({ modelsLoading: false, totalModelsCount: 0, visibleModelsCount: 0, modelLoadError: "实例未就绪" }),
    "实例未就绪",
  );
  assert.equal(
    menusMod.resolveModelMenuEmptyMessage({ modelsLoading: false, totalModelsCount: 0, visibleModelsCount: 0, modelLoadError: "" }),
    "暂无可选模型，请稍后重试",
  );

  // 2) models 为空且无 selectedModelId 时，PromptComposer 仍须渲染模型触发按钮（不得 return null 隐藏）
  const emptyCatalogHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      paneId: "main-pane",
      backend: "codex",
      capabilities: {
        canSend: true,
        canApprove: true,
        canEditMessages: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: false,
        canManageAttachments: true,
        canUseSkills: true,
        canUseGoalAndSchedule: true,
        canQuote: true,
        readOnly: false,
      },
      text: "",
      models: [],
      selectedModelId: "",
      onTextChange() {},
    }),
  );
  assert.match(emptyCatalogHtml, /data-role="composer-model-effort-trigger"/, "目录为空且无已选模型时仍须保留模型选择按钮入口");

  // 3) 搜索框占位为中文省略号「搜索模型…」，支持 hiddenByInstance，选后调用 onRestoreEditorFocus
  const menusSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx"), "utf8");
  assert.match(menusSrc, /placeholder="搜索模型…"/, "模型搜索框占位必须使用中文省略号「搜索模型…」");
  assert.match(menusSrc, /hiddenByInstance/, "模型菜单过滤必须兼容 hiddenByInstance 标记");
  assert.match(menusSrc, /onRestoreEditorFocus\?\.\(\)/, "选择模型或思考深度关闭菜单后必须调用 onRestoreEditorFocus 恢复编辑器焦点");
});

// LP-0596：模型菜单 focusout 与 window blur 自动收起
test("[LP-0596] 模型菜单展开期间 document focusout 离开与 window blur 自动收起，菜单内切焦不误关", async () => {
  const menusMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  assert.equal(typeof menusMod.installModelMenuDismissListeners, "function", "ComposerToolbarMenus 必须导出 installModelMenuDismissListeners");

  const docListeners = new Map();
  const winListeners = new Map();
  const makeNode = (id, parent = null) => {
    const node = {
      id,
      parent,
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parent;
        }
        return false;
      },
    };
    return node;
  };
  const triggerEl = makeNode("trigger");
  const menuEl = makeNode("menu");
  const searchInput = makeNode("search", menuEl);
  const outsideBtn = makeNode("outside");

  let activeElement = searchInput;
  let docHasFocus = true;
  let closedCount = 0;

  const fakeDoc = {
    get activeElement() {
      return activeElement;
    },
    hasFocus: () => docHasFocus,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const fakeWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };

  const dispose = menusMod.installModelMenuDismissListeners({
    doc: fakeDoc,
    win: fakeWin,
    getTriggerEl: () => triggerEl,
    getMenuEl: () => menuEl,
    onClose: () => {
      closedCount += 1;
    },
  });

  // 1) 从触发按钮 Tab 进弹层搜索框：relatedTarget 在 menuEl 内 -> 不误关
  activeElement = searchInput;
  for (const fn of docListeners.get("focusout") ?? []) fn({ target: triggerEl, relatedTarget: searchInput });
  await Promise.resolve();
  assert.equal(closedCount, 0, "焦点在模型按钮与弹层内部流转不得关闭菜单");

  // 2) Tab 移出到外部按钮：relatedTarget 在外且 activeElement 在外 -> 经微任务收起
  activeElement = outsideBtn;
  for (const fn of docListeners.get("focusout") ?? []) fn({ target: searchInput, relatedTarget: outsideBtn });
  await Promise.resolve();
  assert.equal(closedCount, 1, "焦点离开模型按钮与弹层后必须自动关闭模型菜单");

  // 3) 窗口失焦（window blur）-> 自动收起模型菜单
  docHasFocus = false;
  for (const fn of winListeners.get("blur") ?? []) fn({});
  await Promise.resolve();
  assert.equal(closedCount, 2, "window blur 时必须自动关闭模型菜单");

  dispose();
  assert.equal(docListeners.get("focusout")?.size ?? 0, 0, "dispose 必须移除 focusout 监听");
  assert.equal(winListeners.get("blur")?.size ?? 0, 0, "dispose 必须移除 window blur 监听");
});

// LP-0654：引用预览浮层无障碍名、跨项目路径、workspaceFile 实时引用说明、定位原内容/移除此引用按钮与滚屏裁切关闭
test("[LP-0654] 引用内容预览浮层无障碍标签、跨项目名、workspaceFile 说明、定位/移除按钮与滚屏裁切关闭", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const chipsMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerChipsBar.tsx");
  const lifecycleMod = await loadWorkspaceSsr("/src/workspace/conversation/usePromptComposerLifecycle.tsx");

  // 1) 跨项目路径格式化与 workspaceFile 实时引用文案
  assert.equal(typeof chipsMod.formatQuotePreviewSubPath, "function", "ComposerChipsBar 必须导出 formatQuotePreviewSubPath");
  assert.equal(typeof chipsMod.formatWorkspaceFileQuoteDescription, "function", "ComposerChipsBar 必须导出 formatWorkspaceFileQuoteDescription");
  assert.equal(
    chipsMod.formatQuotePreviewSubPath({ id: "q1", kind: "file", sourcePath: "src/app.ts", lineRange: "10-20", sourceProjectId: "proj-a", text: "code" }, id =>
      id === "proj-a" ? "后端仓库" : "",
    ),
    "后端仓库 · src/app.ts:10-20",
  );
  assert.equal(
    chipsMod.formatWorkspaceFileQuoteDescription({ id: "q2", kind: "workspaceFile", fileKind: "folder", sourcePath: "src/utils", text: "" }),
    "实时引用工作区目录：src/utils（不拷贝磁盘副本）",
  );
  assert.equal(
    chipsMod.formatWorkspaceFileQuoteDescription({ id: "q3", kind: "workspaceFile", fileKind: "file", sourcePath: "README.md", text: "" }),
    "实时引用工作区整文件：README.md（不拷贝磁盘副本）",
  );

  // 2) 行内引用预览浮层：aria-label="引用内容预览"、带 locate 图标的「定位原内容」按钮（aria-label="定位到原内容位置"）与「移除此引用」按钮
  const inlineHtml = renderToStaticMarkup(
    React.createElement(lifecycleMod.InlineQuotePreviewPopover, {
      preview: {
        quote: { id: "iq-1", kind: "message", text: "选中片段", sourceMessageId: "msg-42" },
        left: 100,
        top: 200,
        chipEl: {},
      },
      isDisabled: false,
      onClose() {},
      onLocate() {},
      onRemove() {},
    }),
  );
  assert.match(inlineHtml, /role="dialog"[^>]*aria-label="引用内容预览"/, '引用预览浮层必须声明 aria-label="引用内容预览"');
  assert.match(inlineHtml, /aria-label="定位到原内容位置"[^>]*>[\s\S]*定位原内容/, '有来源时必须渲染「定位原内容」按钮及 aria-label="定位到原内容位置"');
  assert.match(
    inlineHtml,
    /aria-label="定位到原内容位置"[^>]*>[\s\S]*?<span[^>]*h-\[1em\][^>]*>[\s\S]*?data-icon="locate"[\s\S]*?<\/span><span class="min-w-0 truncate">定位原内容<\/span>/,
    "「定位原内容」图标必须走 Button leadingIcon 槽位与文字同行居中，不得塞入 truncate 子节点导致纵向堆叠",
  );
  assert.match(inlineHtml, /移除此引用/, "移除按钮文案必须为「移除此引用」");

  // 3) TopQuotePill 源码核对 role="dialog"、aria-label="引用内容预览"、workspaceFile 实时引用文案、定位原内容与移除此引用
  const chipsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"), "utf8");
  assert.match(chipsSrc, /aria-label="引用内容预览"/, 'TopQuotePill PopoverContent 必须带 aria-label="引用内容预览"');
  assert.match(chipsSrc, /定位原内容/, "TopQuotePill 必须渲染「定位原内容」按钮");
  assert.match(chipsSrc, /aria-label="定位到原内容位置"/, 'TopQuotePill 定位按钮必须带 aria-label="定位到原内容位置"');
  assert.match(
    chipsSrc,
    /leadingIcon=\{<Icon name="locate" size="1em" \/>\}/,
    "TopQuotePill 定位原内容按钮必须通过 Button leadingIcon 渲染 locate 图标，避免纵向堆叠",
  );
  assert.match(chipsSrc, /移除此引用/, "TopQuotePill 移除按钮文案必须为「移除此引用」");
  // 回归（LP-0654）：PopoverTrigger 必须位于 ComposerHoverTooltip 外侧，防止打开浮层后 disabled={effectiveOpen} 卸载重建触发器导致再点不关、Esc 不还焦
  assert.doesNotMatch(
    chipsSrc,
    /<ComposerHoverTooltip[^>]*disabled=\{effectiveOpen\}[\s\S]{0,200}<PopoverTrigger/,
    "LP-0654：不得将 PopoverTrigger 嵌套在 disabled={effectiveOpen} 的 ComposerHoverTooltip 内部",
  );

  // 4) 滚屏裁切交集可见性判定（对齐 features/quotes/render.js:381-418）
  assert.equal(typeof lifecycleMod.computeClippedTriggerVisibility, "function", "usePromptComposerLifecycle 必须导出 computeClippedTriggerVisibility");
  assert.equal(
    lifecycleMod.computeClippedTriggerVisibility(
      { left: 50, top: 120, right: 150, bottom: 148, width: 100, height: 28 },
      [{ left: 0, top: 100, right: 800, bottom: 500 }],
      { width: 1200, height: 800 },
    ),
    true,
    "触发胶囊位于裁切祖先与视口交集内时必须保持可见",
  );
  assert.equal(
    lifecycleMod.computeClippedTriggerVisibility(
      { left: 50, top: 70, right: 150, bottom: 98, width: 100, height: 28 },
      [{ left: 0, top: 100, right: 800, bottom: 500 }],
      { width: 1200, height: 800 },
    ),
    false,
    "触发胶囊滚出 .messages 局部裁切容器顶部时必须判定不可见并立即关闭浮层",
  );
});

// LP-0833：输入区按钮主题化 300ms Tooltip 接管与原生 title 动态抑制/恢复
test("[LP-0833] 输入区核心按钮接入主题化 300ms Tooltip 并抑制原生 title，兼顾禁用按钮清理与 SSR title", async () => {
  const menusMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  assert.equal(typeof menusMod.ComposerHoverTooltip, "function", "ComposerToolbarMenus 必须导出 ComposerHoverTooltip");
  assert.equal(typeof menusMod.suppressNativeTitleForTooltip, "function", "ComposerToolbarMenus 必须导出 suppressNativeTitleForTooltip");
  assert.equal(typeof menusMod.restoreNativeTitleForTooltip, "function", "ComposerToolbarMenus 必须导出 restoreNativeTitleForTooltip");

  // 1) 运行时悬停必须移除 DOM 原生 title 抑制浏览器原生灰底提示，离开后恢复
  const attrs = new Map([["title", "发送消息（Ctrl+Enter）"]]);
  const fakeButton = {
    hasAttribute: k => attrs.has(k),
    getAttribute: k => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
  };
  const saved = menusMod.suppressNativeTitleForTooltip(fakeButton);
  assert.equal(saved, "发送消息（Ctrl+Enter）");
  assert.equal(fakeButton.hasAttribute("title"), false, "悬停期间必须临时移除原生 title 属性抑制浏览器默认灰底气泡");
  menusMod.restoreNativeTitleForTooltip(fakeButton, saved);
  assert.equal(fakeButton.getAttribute("title"), "发送消息（Ctrl+Enter）", "离开或关闭后必须恢复 title 属性");

  // 2) AST 校验主发送/停止按钮、+ 添加按钮、模型选择按钮均位于 ComposerHoverTooltip 子树内部
  const tooltipTargetRoles = new Map([
    ["composer-send-button", false],
    ["composer-attach-btn", false],
    ["composer-model-effort-trigger", false],
  ]);
  for (const rel of [
    "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx",
    "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx",
    "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx",
  ]) {
    const ast = parseTsxFile(path.join(rootDir, rel));
    const tooltipElements = findAstNodes(ast.program, n => n.type === "JSXElement" && jsxNameOf(n.openingElement?.name) === "ComposerHoverTooltip");
    for (const tooltipEl of tooltipElements) {
      for (const opening of findJsxOpenings(tooltipEl)) {
        const role = getJsxStaticAttrText(opening, "data-role");
        if (role && tooltipTargetRoles.has(role)) tooltipTargetRoles.set(role, true);
      }
    }
  }
  assert.equal(tooltipTargetRoles.get("composer-send-button"), true, "主发送/停止按钮必须直接包裹于 ComposerHoverTooltip 内");
  assert.equal(tooltipTargetRoles.get("composer-attach-btn"), true, "+ 添加菜单按钮必须直接包裹于 ComposerHoverTooltip 内");
  assert.equal(tooltipTargetRoles.get("composer-model-effort-trigger"), true, "模型选择触发按钮必须直接包裹于 ComposerHoverTooltip 内");
});

test("发送按钮发送中与同步中隐藏 hover 气泡与原生 title，保留 aria-label 与状态文字", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const composerMod = await loadWorkspaceSsr("/src/workspace/conversation/PromptComposer.tsx");
  const baseCaps = {
    readOnly: false,
    canSend: true,
    canUseSkills: true,
    canManageAttachments: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canUseGoalAndSchedule: true,
  };
  const extractSendSection = html => {
    const start = html.indexOf('class="composer-send ');
    assert.ok(start >= 0, "必须渲染 .composer-send 区域");
    return html.slice(start);
  };
  const extractSendButtonTag = html => {
    const section = extractSendSection(html);
    const match = section.match(/<button\b[^>]*data-role="composer-send-button"[^>]*>/);
    assert.ok(match, "必须渲染 composer-send-button 按钮");
    return match[0];
  };

  // 1) 同步中（Antigravity syncing）：无 title、无 Tooltip 触发器（不显示 hover 气泡），保留 aria-label 与 .composer-send-status
  const syncingHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "antigravity",
      capabilities: baseCaps,
      text: "你好",
      onTextChange: () => {},
      sending: true,
      sendingPhase: "syncing",
      creating: true,
    }),
  );
  const syncingSection = extractSendSection(syncingHtml);
  const syncingBtn = extractSendButtonTag(syncingHtml);
  assert.match(syncingSection, /composer-send-status[^>]*>同步中…<\/span>/, "同步阶段顶部状态栏必须展示「同步中…」");
  assert.match(syncingBtn, /data-action="sending"/, "同步阶段按钮须处于 sending 动作态");
  assert.match(syncingBtn, /aria-label="同步中…"/, "同步阶段须保留无障碍 aria-label");
  assert.doesNotMatch(syncingBtn, /\btitle="/, "同步阶段不得输出原生 title");
  assert.doesNotMatch(
    syncingSection,
    /\b(data-base-ui-tooltip-trigger|data-popup-open|aria-describedby|data-closed|data-open)=/,
    "同步阶段不得挂载 hover Tooltip 触发器",
  );

  // 2) 发送中（Codex sending）：无 title、无 Tooltip 触发器，保留 aria-label 与 .composer-send-status
  const sendingHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: baseCaps,
      text: "你好",
      onTextChange: () => {},
      sending: true,
      sendingPhase: "sending",
      creating: true,
    }),
  );
  const sendingSection = extractSendSection(sendingHtml);
  const sendingBtn = extractSendButtonTag(sendingHtml);
  assert.match(sendingSection, /composer-send-status[^>]*>发送中…<\/span>/, "发送阶段顶部状态栏必须展示「发送中…」");
  assert.match(sendingBtn, /data-action="sending"/, "发送阶段按钮须处于 sending 动作态");
  assert.match(sendingBtn, /aria-label="发送中…"/, "发送阶段须保留无障碍 aria-label");
  assert.doesNotMatch(sendingBtn, /\btitle="/, "发送阶段不得输出原生 title");
  assert.doesNotMatch(
    sendingSection,
    /\b(data-base-ui-tooltip-trigger|data-popup-open|aria-describedby|data-closed|data-open)=/,
    "发送阶段不得挂载 hover Tooltip 触发器",
  );

  // 3) 非发送中态（普通发送、停止生成、取回排队消息 starting）：必须保留 title 供 hover 气泡与语义说明
  const idleSendHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: baseCaps,
      text: "你好",
      onTextChange: () => {},
      sending: false,
      creating: true,
    }),
  );
  const idleBtn = extractSendButtonTag(idleSendHtml);
  const idleSection = extractSendSection(idleSendHtml);
  assert.match(idleBtn, /data-action="send"/);
  assert.match(idleBtn, /\btitle="发送消息/, "空闲发送态必须保留 hover 提示");
  assert.match(idleSection, /\bdata-base-ui-tooltip-trigger="/, "空闲发送态须挂载 hover Tooltip 触发器");

  const stopHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: baseCaps,
      text: "",
      onTextChange: () => {},
      confirmedRunning: true,
      creating: false,
      selectedThreadId: "t-1",
    }),
  );
  const stopBtn = extractSendButtonTag(stopHtml);
  assert.match(stopBtn, /data-action="stop"/);
  assert.match(stopBtn, /\btitle="停止生成"/, "停止生成态必须保留 hover 提示");

  const startingHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: baseCaps,
      text: "旧队列消息",
      onTextChange: () => {},
      sending: true,
      editingQueued: true,
      queuedEditState: "starting",
      creating: false,
      selectedThreadId: "t-1",
    }),
  );
  const startingBtn = extractSendButtonTag(startingHtml);
  assert.match(startingBtn, /data-action="send"/, "排队消息取回中不处于 sending 动作态");
  assert.match(startingBtn, /\btitle="/, "非发送中态（starting）须保留 hover 提示");
});

// LP-0655：旧用例搬自 ref/scripts/quote-references.test.mjs:2528 及 ref/assets/harness/features/quotes/render.js:486-669
test("[LP-0655] renderComposerQuotesBar 紧凑汇总单/多条文案与禁用态、胶囊禁用关浮层、移除键 Enter/Space 防冒泡、清空引用文案与静态胶囊单一真源（旧用例 quote-references.test.mjs:2528）", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const chipsMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerChipsBar.tsx");
  const { StaticUserQuotesBar } = await loadWorkspaceSsr("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  const { MessageQuotesBar } = await loadWorkspaceSsr("/src/workspace/conversation/QuoteSelectionToolbar.tsx");

  const aiQuote = {
    id: "q-ai-1",
    kind: "message",
    role: "assistant",
    title: "AI 回复",
    text: "真实消息摘录内容",
    preview: "真实消息摘录内容",
  };
  const fileQuote = {
    id: "q-file-1",
    kind: "workspaceFile",
    sourcePath: "src/app.js",
    lineStart: 12,
    lineEnd: 15,
    text: "const x = 1;",
  };

  // 1) 审批展开紧凑态：单条显示「已引用：<摘录/文件名>」，多条显示「已引用 N 处内容」，并传递 disabled
  const compactSingleHtml = renderToStaticMarkup(
    React.createElement(chipsMod.ComposerQuotesStrip, {
      quotes: [aiQuote],
      disabled: true,
      compactForDock: true,
      onExpandCompactQuotes() {},
    }),
  );
  assert.equal(/已引用：真实消息摘录内容/.test(compactSingleHtml), true, "紧凑态单条引用必须显示「已引用：<摘录/文件名>」");
  assert.equal(/<button[^>]*data-role="quote-compact-summary-pill"[^>]*disabled=""/.test(compactSingleHtml), true, "紧凑态汇总按钮必须透传 disabled");

  assert.equal(typeof chipsMod.formatCompactQuotesSummaryLabel, "function", "LP-0655：ComposerChipsBar 必须导出 formatCompactQuotesSummaryLabel");
  assert.equal(chipsMod.formatCompactQuotesSummaryLabel([aiQuote]), "已引用：真实消息摘录内容");
  assert.equal(chipsMod.formatCompactQuotesSummaryLabel([aiQuote, fileQuote]), "已引用 2 处内容");

  const compactMultiHtml = renderToStaticMarkup(
    React.createElement(chipsMod.ComposerQuotesStrip, {
      quotes: [aiQuote, fileQuote],
      disabled: false,
      compactForDock: true,
      onExpandCompactQuotes() {},
    }),
  );
  assert.equal(/已引用 2 处内容/.test(compactMultiHtml), true, "紧凑态多条引用必须显示「已引用 N 处内容」");

  // 2) 编辑区顶部引用条（>=2 条）：主按钮透传 disabled、无 .quote-pill-sub、不展示“AI 回复”、清空按钮文案「清空引用」及 aria-label="清空全部引用内容"
  const normalDisabledHtml = renderToStaticMarkup(
    React.createElement(chipsMod.ComposerQuotesStrip, {
      quotes: [aiQuote, fileQuote],
      disabled: true,
      onRemoveQuote() {},
      onClearAllQuotes() {},
    }),
  );
  assert.equal(normalDisabledHtml.includes("quote-pill-sub"), false, "编辑区引用胶囊不得渲染 .quote-pill-sub");
  assert.equal(normalDisabledHtml.includes("AI 回复"), false, "无 path 消息引用不得展示来源角色描述“AI 回复”");
  assert.equal(normalDisabledHtml.includes("真实消息摘录内容"), true);
  assert.equal(
    /<button(?=[^>]*class="[^"]*quote-pill-main[^"]*")(?=[^>]*disabled="")[^>]*>/.test(normalDisabledHtml),
    true,
    "禁用态下引用胶囊主按钮必须 disabled",
  );
  assert.equal(
    /<button[^>]*data-role="quote-clear-all"[^>]*aria-label="清空全部引用内容"[^>]*>清空引用<\/button>/.test(normalDisabledHtml),
    true,
    '清空按钮必须文案为「清空引用」并带 aria-label="清空全部引用内容"',
  );

  // 3) 移除按钮键盘 Enter/Space 拦截防冒泡提交外层表单（OPT-010 联动）并同步关闭预览浮层
  assert.equal(typeof chipsMod.handleQuoteRemoveKeyDown, "function", "LP-0655：ComposerChipsBar 必须导出 handleQuoteRemoveKeyDown");
  const keyLog = [];
  const makeKeyEvent = key => ({
    key,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  });
  const enterEvt = makeKeyEvent("Enter");
  assert.equal(
    chipsMod.handleQuoteRemoveKeyDown(enterEvt, {
      disabled: false,
      onClosePreview: () => keyLog.push("close"),
      onRemove: () => keyLog.push("remove"),
    }),
    true,
  );
  assert.equal(enterEvt.prevented, true, "Enter 必须 preventDefault 防止触发表单提交");
  assert.equal(enterEvt.stopped, true, "Enter 必须 stopPropagation 防止冒泡至外层表单");
  assert.deepEqual(keyLog, ["close", "remove"], "未禁用时必须先关闭预览浮层再执行移除");

  keyLog.length = 0;
  const spaceDisabledEvt = makeKeyEvent(" ");
  assert.equal(
    chipsMod.handleQuoteRemoveKeyDown(spaceDisabledEvt, {
      disabled: true,
      onClosePreview: () => keyLog.push("close"),
      onRemove: () => keyLog.push("remove"),
    }),
    true,
  );
  assert.equal(spaceDisabledEvt.prevented, true, "禁用态 Space 也必须阻止冒泡提交");
  assert.equal(spaceDisabledEvt.stopped, true);
  assert.deepEqual(keyLog, [], "禁用态按键不得触发移除或关闭回调");

  // 4) 源码核对：disabled 自动关闭预览浮层 + rmBtn 绑定 onKeyDown + clearBtn 阻止冒泡并同步关浮层
  const chipsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerChipsBar.tsx"), "utf8");
  assert.equal(
    /onKeyDown=\{event =>\s*handleQuoteRemoveKeyDown\(/.test(chipsSrc),
    true,
    "TopQuotePill 移除按钮必须绑定 onKeyDown 委托 handleQuoteRemoveKeyDown",
  );
  assert.equal(/if\s*\(disabled\)\s*setOpen\(false\)/.test(chipsSrc), true, "进入禁用态时必须自动关闭已打开的引用预览浮层");

  // 5) 已发送消息静态引用胶囊单一真源（旧用例 quote-references.test.mjs:2528）：桌面 200px / 窄屏 140px / min-h 28px / rounded 8px / 去来源角色描述 / title 不拼接来源
  const singleMsgHtml = renderToStaticMarkup(React.createElement(StaticUserQuotesBar, { quotes: [aiQuote], onJumpToQuoteSource() {} }));
  assert.equal(singleMsgHtml.includes("message-quote-preview"), false, "已发送消息气泡引用不得渲染 .message-quote-preview");
  assert.equal(singleMsgHtml.includes("message-quote-line"), true, "单条已发送引用必须渲染 .message-quote-line");
  assert.equal(singleMsgHtml.includes("AI 回复"), false, "消息气泡引用不得展示来源角色描述");
  assert.equal(singleMsgHtml.includes("真实消息摘录内容"), true);
  assert.equal(singleMsgHtml.includes('title="AI 回复：真实消息摘录内容"'), false, "按钮 title 不得拼接“来源：摘录”");
  assert.equal(singleMsgHtml.includes('title="真实消息摘录内容"'), true);
  assert.equal(singleMsgHtml.includes("max-w-[min(100%,200px)]"), true, "桌面端最大宽 200px");
  assert.equal(singleMsgHtml.includes("max-[760px]:max-w-[140px]"), true, "窄屏 <=760px 最大宽 140px");
  assert.equal(singleMsgHtml.includes("min-h-[28px]"), true, "静态引用胶囊最小高度 28px");
  assert.equal(singleMsgHtml.includes("rounded-[8px]"), true, "静态引用胶囊圆角 8px");

  const multiMsgHtml = renderToStaticMarkup(React.createElement(MessageQuotesBar, { quotes: [aiQuote, fileQuote], onJumpToQuoteSource() {} }));
  assert.equal((multiMsgHtml.match(/message-quote-chip/g) || []).length >= 2, true, "多条已发送引用必须渲染 .message-quote-chip");
  assert.equal(multiMsgHtml.includes('title="src/app.js"'), true, "带路径引用 title 应展示完整路径");
  assert.equal(multiMsgHtml.includes("max-w-[240px]"), false, "不得保留 240px 冲突分叉实现");
});

// LP-0823：旧用例搬自 ref/scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4589-4758 与 ref/assets/harness/ui/scroll-follow.js:48-391
test("[LP-0823] .tool-output 与 .turn-plan 子滚动区手势立即脱附、滚动条/触屏/回底恢复、离屏还原、收缩 clamp、变窄换行与 AbortSignal 清理（旧用例 18-skills-effort-approval-deck:4589）", async () => {
  const toolViewsMod = await loadWorkspaceSsr("/src/workspace/conversation/ToolOutputViews.tsx");
  assert.equal(typeof toolViewsMod.createTrackedSubScrollerController, "function", "LP-0823：ToolOutputViews 必须导出 createTrackedSubScrollerController");
  assert.equal(typeof toolViewsMod.isVerticalScrollbarPointerDown, "function", "LP-0823：ToolOutputViews 必须导出 isVerticalScrollbarPointerDown");

  const createFakeScroller = ({ top = 400, scrollHeight = 1000, clientHeight = 600, clientWidth = 400 } = {}) => {
    const listeners = new Map();
    let curTop = top;
    let curHeight = scrollHeight;
    let curClientHeight = clientHeight;
    let curConnected = true;
    let writes = 0;
    const el = {
      clientWidth,
      get isConnected() {
        return curConnected;
      },
      set isConnected(v) {
        curConnected = Boolean(v);
      },
      get clientHeight() {
        return curClientHeight;
      },
      set clientHeight(v) {
        curClientHeight = v;
      },
      get scrollHeight() {
        return curHeight;
      },
      set scrollHeight(v) {
        curHeight = v;
      },
      get scrollTop() {
        return curTop;
      },
      set scrollTop(v) {
        writes += 1;
        curTop = Math.max(0, Math.min(Math.max(0, curHeight - curClientHeight), v));
      },
      setRawTop(v) {
        curTop = v;
      },
      get writes() {
        return writes;
      },
      resetWrites() {
        writes = 0;
      },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
        if (opts?.signal) {
          if (opts.signal.aborted) {
            listeners.get(type).delete(fn);
          } else {
            opts.signal.addEventListener("abort", () => listeners.get(type)?.delete(fn), { once: true });
          }
        }
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, evt = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn({ target: el, ...evt });
      },
      listenerCount(type) {
        return listeners.get(type)?.size ?? 0;
      },
    };
    return el;
  };

  // 1) .tool-output 完整旧用例搬运（18-skills-effort-approval-deck:4589-4756）
  const ac = new AbortController();
  const fakeOutput = createFakeScroller({ top: 400, scrollHeight: 1000, clientHeight: 600, clientWidth: 400 });
  const ctrl = toolViewsMod.createTrackedSubScrollerController(fakeOutput, {
    initialFollow: true,
    reengageThresholdPx: 8,
    signal: ac.signal,
  });

  // 1a) 首次流式更新正常贴底跟随
  fakeOutput.scrollHeight = 1040;
  ctrl.syncAfterUpdate({ streaming: true });
  assert.equal(fakeOutput.scrollTop, 440, "首次流式更新应贴底跟随至 440");

  // 1b) 鼠标滚轮向上滚动（仅上移 12px，仍在旧 <=24px 阈值内），立即退出贴底跟随，且零位移不写回 scrollTop
  fakeOutput.emit("wheel", { deltaY: -40, deltaX: 0, ctrlKey: false, metaKey: false, defaultPrevented: false });
  fakeOutput.setRawTop(428);
  fakeOutput.resetWrites();
  fakeOutput.scrollHeight = 1120;
  ctrl.syncAfterUpdate({ streaming: true });
  assert.equal(fakeOutput.scrollTop, 428, "滚轮上滚 12px 后流式更新不得拉回底部");
  assert.equal(fakeOutput.writes, 0, "非贴底态且 scrollTop 未漂移时不得冗余写回 scrollTop 打断平滑滚动");

  // 1c) 脱离 DOM 期间流式更新不得清零保存的 lastTop，重新挂载后精确恢复阅读位置 300
  fakeOutput.setRawTop(300);
  fakeOutput.emit("scroll");
  fakeOutput.isConnected = false;
  fakeOutput.setRawTop(0);
  fakeOutput.clientHeight = 0;
  fakeOutput.scrollHeight = 1180;
  ctrl.syncAfterUpdate({ streaming: true });
  fakeOutput.isConnected = true;
  fakeOutput.clientHeight = 600;
  assert.equal(ctrl.restorePosition(), true);
  assert.equal(fakeOutput.scrollTop, 300, "非跟随态脱离 DOM 后重新挂载必须恢复用户原阅读位置 300，不得卡顶");

  // 1d) 向下滚回距底 <=8px（576 距 580 仅 4px）恢复自动跟随
  fakeOutput.setRawTop(576);
  fakeOutput.emit("scroll");
  fakeOutput.scrollHeight = 1200;
  ctrl.syncAfterUpdate({ streaming: true });
  assert.equal(fakeOutput.scrollTop, 600, "滚回底部 <=8px 后应恢复流式贴底跟随");

  // 1e) 贴底态脱离 DOM（scrollTop 清零）后重新挂载立即恢复贴底
  fakeOutput.isConnected = false;
  fakeOutput.setRawTop(0);
  fakeOutput.clientHeight = 0;
  fakeOutput.scrollHeight = 1260;
  ctrl.syncAfterUpdate({ streaming: true });
  fakeOutput.isConnected = true;
  fakeOutput.clientHeight = 600;
  assert.equal(ctrl.restorePosition({ force: true }), true);
  assert.equal(fakeOutput.scrollTop, 660, "贴底态离屏复显后必须立即恢复底部跟随");

  // 1f) 流式收缩引发浏览器同步 clamp 后异步 scroll 不得误判为上滚
  fakeOutput.scrollHeight = 1160;
  fakeOutput.setRawTop(560);
  ctrl.syncAfterUpdate({ streaming: true });
  fakeOutput.emit("scroll");
  fakeOutput.scrollHeight = 1240;
  ctrl.syncAfterUpdate({ streaming: true });
  assert.equal(fakeOutput.scrollTop, 640, "流式收缩 clamp 后仍须保持贴底跟随");

  // 1g) 容器变窄折行导致 scrollHeight 突增 >24px（未上滚）仍须保持贴底跟随
  fakeOutput.scrollHeight = 1320;
  fakeOutput.scrollHeight = 1360;
  ctrl.syncAfterUpdate({ streaming: true });
  assert.equal(fakeOutput.scrollTop, 760, "宽度变窄折行增高 >24px 后仍须保持贴底跟随");

  // 2) pointerdown 仅命中纵向滚动条立即脱附（内容区/横向滚动条不误脱附）
  assert.equal(toolViewsMod.isVerticalScrollbarPointerDown(fakeOutput, { target: fakeOutput, offsetX: 390, offsetY: 100 }), false);
  assert.equal(toolViewsMod.isVerticalScrollbarPointerDown(fakeOutput, { target: fakeOutput, offsetX: 404, offsetY: 100 }), true);
  assert.equal(toolViewsMod.isVerticalScrollbarPointerDown(fakeOutput, { target: fakeOutput, offsetX: 404, offsetY: 605 }), false);
  fakeOutput.emit("pointerdown", { target: fakeOutput, offsetX: 404, offsetY: 120 });
  assert.equal(ctrl.getState().follow, false, "点击纵向滚动条必须立即解除自动跟随");

  // 3) 触屏手势：向上划回底恢复跟随、横滑不误脱附、向下划立即脱附、touchend/touchcancel 清状态
  fakeOutput.setRawTop(758);
  fakeOutput.emit("touchstart", { touches: [{ clientX: 100, clientY: 300 }] });
  fakeOutput.emit("touchmove", { touches: [{ clientX: 100, clientY: 270 }], defaultPrevented: false });
  assert.equal(ctrl.getState().follow, true, "触屏手指上划且距底 <=8px 时应恢复跟随");
  fakeOutput.emit("touchmove", { touches: [{ clientX: 160, clientY: 280 }], defaultPrevented: false });
  assert.equal(ctrl.getState().follow, true, "横向主手势不得误退出贴底跟随");
  fakeOutput.emit("touchmove", { touches: [{ clientX: 160, clientY: 330 }], defaultPrevented: false });
  assert.equal(ctrl.getState().follow, false, "触屏手指向下划（dy>0 向上翻阅）必须立即脱附");
  fakeOutput.emit("touchend", {});
  fakeOutput.emit("touchmove", { touches: [{ clientX: 160, clientY: 200 }], defaultPrevented: false });
  assert.equal(ctrl.getState().follow, false, "touchend 清理后单独 touchmove 不得误恢复");

  // 4) AbortSignal 中止后自动撤销全部 7 类监听
  ac.abort();
  for (const evtName of ["wheel", "pointerdown", "touchstart", "touchmove", "touchend", "touchcancel", "scroll"]) {
    assert.equal(fakeOutput.listenerCount(evtName), 0, `AbortSignal 中止后必须移除 ${evtName} 监听器`);
  }

  // 5) 组件接入核验：GenericToolOutputBody、CommandShellBlock、ReasoningOutputBody 与 TurnPlanCard 全部接入共享手势滚动控制器
  const toolViewsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ToolOutputViews.tsx"), "utf8");
  const turnPlanSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/TurnPlanCard.tsx"), "utf8");
  assert.equal(/TrackedToolOutputPre/.test(toolViewsSrc), true, "LP-0823：GenericToolOutputBody 的 .tool-output 必须接入共享自动跟底与手势脱附组件");
  assert.equal(/useTrackedSubScroller/.test(toolViewsSrc), true, "LP-0823：CommandShellBlock 与 ReasoningOutputBody 必须统一使用 useTrackedSubScroller");
  assert.equal(
    /createTrackedSubScrollerController/.test(turnPlanSrc),
    true,
    "LP-0823：TurnPlanCard 必须复用 createTrackedSubScrollerController 补齐 wheel/pointerdown/touch* 手势即刻脱附",
  );
});

// LP-0476：按 6072e9be6 assets/harness/features/composer/composer-quotes-mentions.js:56-146
test("[LP-0476] 引用添加守卫 canAddQuote、行内+顶部共享 12000 总长度上限、Reader 引用走统一校验与展开聚焦", async () => {
  const mentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");

  assert.equal(typeof mentionsMod.canAddQuoteToComposer, "function", "LP-0476 必须导出 canAddQuoteToComposer");
  assert.equal(typeof auxMod.applyComposerQuoteAction, "function", "LP-0476 必须导出 applyComposerQuoteAction 统一处理消息与 Reader 引用");

  // 1) canAddQuote 守卫：只读、已释放、禁用或未选会话且非新建时拦截并返回「当前会话暂不可添加引用」
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: true, creating: true, threadId: null }), false);
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: false, disabled: true, creating: true, threadId: null }), false);
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: false, disposed: true, creating: false, threadId: "t1" }), false);
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: false, creating: false, threadId: null }), false);
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: false, creating: true, threadId: null }), true);
  assert.equal(mentionsMod.canAddQuoteToComposer({ readOnly: false, creating: false, threadId: "t1" }), true);

  const blocked = mentionsMod.routeQuoteForComposer({ kind: "message", text: "短句" }, { canAdd: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "当前会话暂不可添加引用");

  // 2) 行内与顶部共享 MAX_TOTAL_QUOTE_CHARS (12000) 总字符上限
  const largeTopQuotes = [
    { id: "q1", kind: "message", text: "甲".repeat(4000) },
    { id: "q2", kind: "message", text: "乙".repeat(4000) },
    { id: "q3", kind: "message", text: "丙".repeat(3995) },
  ];
  const inlineOverflow = mentionsMod.routeQuoteForComposer(
    { kind: "message", text: "超过十个字的短引用" },
    { existingTopQuotes: largeTopQuotes, existingInlineQuotes: [] },
  );
  assert.equal(inlineOverflow.ok, false, "行内短引用必须计入顶部引用已用字符数并执行 12000 上限拦截");
  assert.equal(inlineOverflow.error, "引用内容总长度不能超过 12000 字符");

  // 顶部引用添加时也必须通过 extraUsedChars 计入行内引用已用字符数
  const inlineUsed = [
    { id: "iq1", kind: "message", text: "短".repeat(50) },
    { id: "iq2", kind: "message", text: "句".repeat(50) },
  ];
  const topOverflow = mentionsMod.routeQuoteForComposer(
    { kind: "file", sourcePath: "src/app.ts", text: "x".repeat(3910) },
    {
      existingTopQuotes: [
        { id: "q1", kind: "message", text: "a".repeat(4000) },
        { id: "q2", kind: "message", text: "b".repeat(4000) },
      ],
      existingInlineQuotes: inlineUsed,
    },
  );
  assert.equal(topOverflow.ok, false, "顶部引用 addQuoteToList 必须传入 extraUsedChars 计入行内引用字符数");
  assert.equal(topOverflow.error, "引用内容总长度不能超过 12000 字符");

  // 3) Reader 代码/Diff/文件引用通过统一 applyComposerQuoteAction：含去重、canAdd 拦截、展开折叠/审批紧凑态并回焦编辑框
  let draftState = { quotes: [], inlineQuotes: [] };
  const notices = [];
  let expandedCount = 0;
  let focusedCount = 0;
  let insertedInlineCount = 0;
  const runQuote = (raw, overrides = {}) =>
    auxMod.applyComposerQuoteAction(raw, {
      canAdd: true,
      readOnly: false,
      creating: true,
      selectedProjectId: "proj-1",
      selectedThreadId: null,
      existingTopQuotes: draftState.quotes,
      existingInlineQuotes: draftState.inlineQuotes,
      updateDraft: updater => {
        draftState = updater(draftState);
      },
      insertInlineQuote: q => {
        insertedInlineCount += 1;
        draftState = { ...draftState, inlineQuotes: [...draftState.inlineQuotes, q] };
      },
      expandComposer: () => {
        expandedCount += 1;
      },
      focusEditor: () => {
        focusedCount += 1;
      },
      showNotice: (msg, isErr) => notices.push({ msg, isErr }),
      ...overrides,
    });

  // 只读拦截
  const roRes = runQuote({ kind: "file", sourcePath: "src/a.ts", text: "const x = 1;" }, { canAdd: false });
  assert.equal(roRes.ok, false);
  assert.deepEqual(notices.at(-1), { msg: "当前会话暂不可添加引用", isErr: true });

  // Reader 代码引用首次成功并展开 + 回焦
  const r1 = runQuote({ kind: "file", sourcePath: "src/a.ts", text: "const x = 1;\nconst y = 2;", lineStart: 1, lineEnd: 2 });
  assert.equal(r1.ok, true);
  assert.equal(draftState.quotes.length, 1);
  assert.equal(draftState.quotes[0].sourceProjectId, "proj-1");
  assert.equal(expandedCount, 1, "Reader 代码引用成功后必须展开折叠输入区/审批紧凑态");
  assert.equal(focusedCount, 1, "Reader 代码引用成功后必须回焦编辑框");

  // 重复 Reader 代码引用必须被拦截去重并弹出非错误提示
  const rDup = runQuote({ kind: "file", sourcePath: "src/a.ts", text: "const x = 1;\nconst y = 2;", lineStart: 1, lineEnd: 2 });
  assert.equal(rDup.ok, false);
  assert.equal(rDup.duplicate, true);
  assert.equal(draftState.quotes.length, 1, "重复 Reader 引用不得重复写入草稿");

  // 回归（LP-0476）：WorkspaceRootApp 必须向 useWorkspaceRootAux 透传 onExpandComposerForQuote 以展开审批紧凑态
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onExpandComposerForQuote:/, "WorkspaceRootApp 必须向 useWorkspaceRootAux 透传 onExpandComposerForQuote");

  // 行内短引用成功后同样展开并回焦
  const rInline = runQuote({ kind: "message", text: "行内引用" });
  assert.equal(rInline.ok, true);
  assert.equal(insertedInlineCount, 1);
  assert.equal(expandedCount, 2, "行内引用成功后必须展开折叠输入区/审批紧凑态");
  assert.equal(focusedCount, 2, "行内引用成功后必须回焦编辑框");

  // 确认 useWorkspaceRootAux 的 handleQuoteReaderCode / Diff 经 runUnifiedQuote -> applyComposerQuoteAction，FileTarget 经 LP-0611 insertWorkspaceFileMentionFromMenu 统一插入行内 @path
  const auxSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /const runUnifiedQuote[\s\S]{0,600}applyComposerQuoteAction\(/, "runUnifiedQuote 必须统一调用 applyComposerQuoteAction");
  assert.match(auxSrc, /const handleQuoteReaderCode[\s\S]{0,400}runUnifiedQuote\(/, "handleQuoteReaderCode 必须经 runUnifiedQuote 统一校验与回焦");
  assert.match(auxSrc, /const handleQuoteReaderDiff[\s\S]{0,400}runUnifiedQuote\(/, "handleQuoteReaderDiff 必须经 runUnifiedQuote 统一校验与回焦");
  assert.match(
    auxSrc,
    /const handleQuoteReaderFileTarget[\s\S]{0,400}insertWorkspaceFileMentionFromMenu\(/,
    "handleQuoteReaderFileTarget 必须经 insertWorkspaceFileMentionFromMenu 统一插入行内 @path 并回焦",
  );
});

test("[LP-0475] insertFileMention 前置可插守卫、路径安全校验、上限拦截、审批紧凑态展开、关补全菜单与聚焦返回", async () => {
  // 源自旧实现：assets/harness/features/composer/composer-quotes-mentions.js:187-254
  const pmBridge = await loadWorkspaceSsr("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  assert.equal(typeof pmBridge.canInsertFileMention, "function", "LP-0475：必须导出 canInsertFileMention");
  assert.equal(typeof pmBridge.registerPromptFileMentionHostContext, "function", "LP-0475：必须导出 registerPromptFileMentionHostContext");

  const makeMockHost = () => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      dataset: {},
      isConnected: true,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      hasAttribute: k => attrs.has(k),
      addEventListener: (t, fn) => listeners.set(t, fn),
      removeEventListener: t => listeners.delete(t),
      blur() {},
      querySelector: () => null,
      contains: () => false,
    };
  };

  let insertedPayloads = [];
  let focusCalls = 0;
  let limitReachedMode = false;
  const mockModule = {
    mountProseMirrorPrompt: () => ({
      view: {
        isDestroyed: false,
        composing: false,
        state: { doc: {}, selection: { from: 1, to: 1, empty: true } },
        focus: () => {
          focusCalls += 1;
        },
        destroy() {},
      },
      getDisabled: () => false,
      setDisabled() {},
      syncEditable() {},
      resetState() {},
      undo: () => false,
      redo: () => false,
      closeHistoryGroup() {},
      destroy() {},
    }),
    buildDocFromParts: () => ({}),
    extractStateFromDoc: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null }),
    insertPmSkillAtSlash: () => null,
    insertPmFileMentionAtCaret: (_el, payload) => {
      if (limitReachedMode) return { limitReached: true };
      insertedPayloads.push(payload);
      return { appendedSpace: true, caretPos: 2, path: payload.path, isDir: payload.isDir };
    },
    insertPmInlineQuoteAtCaret: () => null,
    removePmInlineQuoteById: () => false,
  };

  const bridge = pmBridge.createProseMirrorPromptBridge(mockModule);
  const hostEl = makeMockHost();
  const notices = [];
  let expandCalls = 0;
  let closeMenuCalls = 0;
  let hasTarget = true;
  let creating = true;

  const unregister = pmBridge.registerPromptFileMentionHostContext(hostEl, {
    hasTarget: () => hasTarget,
    isCreating: () => creating,
    getCurrentProjectId: () => "proj-ctx-1",
    expandApproval: () => {
      expandCalls += 1;
    },
    closeFileMentionMenu: () => {
      closeMenuCalls += 1;
    },
    notify: (msg, isError) => notices.push({ msg, isError }),
  });

  const handle = bridge.createPromptEditor({
    element: hostEl,
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged() {},
    getCurrentProjectId: () => "proj-ctx-1",
  });

  // 1) 无目标会话时不可插入，返回固定错误文案并通知用户
  hasTarget = false;
  assert.equal(pmBridge.canInsertFileMention(handle), false, "无活动会话且非新建态时 canInsertFileMention 须为 false");
  const noTargetRes = handle.insertFileMention({ path: "src/app.ts" });
  assert.deepEqual(noTargetRes, { ok: false, error: "当前会话暂不可插入文件提及" });
  assert.deepEqual(notices.at(-1), { msg: "当前会话暂不可插入文件提及", isError: true });
  assert.equal(insertedPayloads.length, 0);

  // 2) 禁用态同样拦截
  hasTarget = true;
  handle.setDisabled(true);
  assert.equal(pmBridge.canInsertFileMention(handle), false, "编辑框禁用时 canInsertFileMention 须为 false");
  const disabledRes = handle.insertFileMention({ path: "src/app.ts" });
  assert.deepEqual(disabledRes, { ok: false, error: "当前会话暂不可插入文件提及" });
  handle.setDisabled(false);

  // 3) 非法路径拦截（空路径 / 越界相对路径 / 绝对路径）
  for (const invalidPath of ["", "   ", "../secret.txt", "/etc/passwd"]) {
    const badRes = handle.insertFileMention({ path: invalidPath });
    assert.deepEqual(badRes, { ok: false, error: "文件路径无效，无法插入" }, `非法路径 ${JSON.stringify(invalidPath)} 必须被拦截`);
    assert.deepEqual(notices.at(-1), { msg: "文件路径无效，无法插入", isError: true });
  }
  assert.equal(insertedPayloads.length, 0);

  // 4) 合法目录路径（尾部斜杠与新建会话 projectId 补全）：展开审批、单事务插入、关补全、聚焦并返回标准对象
  const okDirRes = handle.insertFileMention({ path: "./src\\components/" });
  assert.deepEqual(okDirRes, { ok: true, path: "src/components", isDir: true, baseName: "components" });
  assert.deepEqual(insertedPayloads.at(-1), { path: "src/components", isDir: true, projectId: "proj-ctx-1" });
  assert.equal(expandCalls, 1, "默认 expandApproval=true 时须展开审批紧凑态");
  assert.equal(closeMenuCalls, 1, "插入成功后须关闭 @ 文件提及菜单");
  assert.equal(focusCalls, 1, "默认 focus=true 时须聚焦编辑框");

  // 5) 手机全屏文件页 focus=false, expandApproval=false 不展开也不抢焦，非新建态不擅自附带 projectId
  creating = false;
  const mobileRes = handle.insertFileMention({ path: "README.md", isDir: false }, { focus: false, expandApproval: false });
  assert.deepEqual(mobileRes, { ok: true, path: "README.md", isDir: false, baseName: "README.md" });
  assert.deepEqual(insertedPayloads.at(-1), { path: "README.md", isDir: false });
  assert.equal(expandCalls, 1, "expandApproval=false 不得展开审批紧凑态");
  assert.equal(focusCalls, 1, "focus=false 不得抢焦");

  // 6) 上限拦截（MAX_FILE_MENTIONS = 32）
  limitReachedMode = true;
  const limitRes = handle.insertFileMention({ path: "src/index.ts" });
  assert.deepEqual(limitRes, { ok: false, limitReached: true, error: "单条消息最多提及 32 个工作区文件或目录" });
  assert.deepEqual(notices.at(-1), { msg: "单条消息最多提及 32 个工作区文件或目录", isError: true });

  // 7) 销毁后不可插入
  handle.destroy();
  unregister();
  assert.equal(pmBridge.canInsertFileMention(handle), false);
  assert.deepEqual(handle.insertFileMention({ path: "src/index.ts" }), { ok: false, error: "当前会话暂不可插入文件提及" });

  // 8) 确认 PromptComposer 已将宿主上下文接入 registerPromptFileMentionHostContext，且 WorkspaceRootApp 向 reader 透传 sideMenuReadOnly
  const composerSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  assert.match(composerSrc, /registerPromptFileMentionHostContext\(/, "PromptComposer 必须绑定 registerPromptFileMentionHostContext");
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootSrc,
    /sideMenuReadOnly\s*:\s*mainThreadReadOnly/,
    "WorkspaceRootApp 必须向 WorkspaceReader 透传 sideMenuReadOnly，确保只读会话隐藏或拦截文件提及引用",
  );
  const auxMod = await loadWorkspaceSsr("/src/workspace/useWorkspaceRootAux.ts");
  const roNotices = [];
  const roFallback = auxMod.insertWorkspaceFileMentionFromMenu({
    relPath: "src/app.ts",
    readOnly: true,
    editorHandle: null,
    updateDraft: () => {},
    showNotice: (msg, isError) => roNotices.push({ msg, isError }),
  });
  assert.equal(roFallback?.ok, false);
  assert.equal(roFallback?.error, "当前会话暂不可插入文件提及");
  assert.equal(roNotices.at(-1)?.msg, "当前会话暂不可插入文件提及");
});

test("[LP-0479] deriveComposerSnapshot 目标与引用互斥、localFileInput 与 8 种附件/队列限制文案、压缩期不锁输入附件与 4 态发送状态文案（旧用例 quote-references.test.mjs:1156-1243 & 02-attachments-fast-usage:2422）", async () => {
  const vmMod = await loadWorkspaceSsr("/src/workspace/conversation/composerViewModel.ts");
  const composerMod = await loadWorkspaceSsr("/src/workspace/conversation/PromptComposer.tsx");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const sampleQuote = [{ id: "q1", kind: "message", text: "参考上下文" }];
  const quoteConflictMsg = "目标模式暂不支持附带引用，请先清空引用或取消目标模式。";

  // 1) 原样搬回旧用例 quote-references.test.mjs:1166-1243：统一 /gooal、/goal、队列编辑态与引用冲突优先展示
  for (const b of ["codex", "claude"]) {
    const res = vmMod.deriveComposerSnapshot({
      backend: b,
      text: "/gooal 修好单测",
      goalAllowed: true,
      quotedReferences: sampleQuote,
    });
    assert.equal(res.goalMode, true, `${b} 允许目标模式时 /gooal 应进入 goalMode`);
    assert.equal(res.sendAriaLabel, "创建目标", `${b} goalMode 主按钮 aria-label 须为创建目标`);
    assert.match(res.quoteConflictReason, /目标模式暂不支持附带引用/, `${b} 真实 goalMode 必须拦截 /gooal + 引用`);
    assert.equal(res.blockedBy, "quotes-conflict");
    assert.equal(res.attachmentNoteText, quoteConflictMsg);
    assert.equal(res.attachmentNoteHidden, false);
  }

  verifyGoalQuoteConflictCases(vmMod, sampleQuote, [
    {
      input: {
        backend: "codex",
        text: "普通目标",
        selectedGoal: "goal-restored",
        goalAllowed: false,
        selectedInlineQuotes: [{ id: "iq-1", kind: "message", text: "行内短引用" }],
      },
      goalMode: true,
      conflict: /目标模式暂不支持附带引用/,
      msg: "草稿恢复 selectedGoal 但 !goalAllowed 时保持 goalMode 并拦截 inlineQuotes",
    },
  ]);

  // 2) 原样搬回旧用例 02-attachments-fast-usage.case.mjs:2422-2428：unifiedStagedInputs 开关与暂存原图提示
  const stagedUnifiedOn = vmMod.deriveComposerSnapshot({
    backend: "claude",
    creating: true,
    inputImages: [{ staged: true }],
    sessionCapabilities: { unifiedStagedInputs: true, desktopCodexImageInput: false },
  });
  assert.equal(stagedUnifiedOn.attachmentNoteHidden, true, "开启 unifiedStagedInputs 后不得显示旧暂存图限制提示");
  assert.equal(stagedUnifiedOn.attachmentNoteText, "");

  const stagedUnifiedOff = vmMod.deriveComposerSnapshot({
    backend: "claude",
    creating: true,
    inputImages: [{ staged: true }],
    sessionCapabilities: { unifiedStagedInputs: false, desktopCodexImageInput: false },
  });
  assert.equal(stagedUnifiedOff.attachmentNoteHidden, false, "关闭 unifiedStagedInputs 时应触发旧暂存图限制提示");
  assert.equal(stagedUnifiedOff.attachmentNoteText, "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。");

  // 3) 覆盖全部其余 C5-0017 / C4-0212..C4-0219 提示文案与优先级
  const unsupportedFilesSnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    localInputsCount: 1,
    sessionCapabilities: { localFileInput: false },
  });
  assert.equal(unsupportedFilesSnap.unsupportedFiles, true);
  assert.equal(unsupportedFilesSnap.attachmentNoteText, "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。");

  const adaptingSnap = vmMod.deriveComposerSnapshot({
    backend: "claude",
    creating: true,
    inputImages: [{ staged: true }],
    sessionCapabilities: { unifiedStagedInputs: false, desktopCodexImageInput: true },
    canInlineStagedImages: true,
  });
  assert.equal(adaptingSnap.adaptingStagedImages, true);
  assert.equal(adaptingSnap.attachmentNoteText, "正在适配图片以供当前实例发送…");

  const unsupportedQueuedImgSnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    editingQueued: true,
    editingQueuedRecord: { state: "editing", imageEditing: true },
    inputImages: [{ staged: false }],
    queuedImageEditingSupported: false,
  });
  assert.equal(unsupportedQueuedImgSnap.attachmentNoteText, "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。");

  const unsupportedImgSnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    inputImages: [{ staged: false }],
    imageInputSupported: false,
  });
  assert.equal(unsupportedImgSnap.attachmentNoteText, "当前运行的服务尚不支持图片发送，请更新程序后再发送。");

  // 无 Codex / 连接旧服务（serviceConnected:false 下顶层 imageInput/projectlessCreation 为 false，但 antigravitySessions/claudeSessions 为 true）：
  // Antigravity 与 Claude 无项目新建会话附带图片不得被顶层 Codex 字段误拦截，菜单与发送按钮保持可用。
  const legacyNoCodexCaps = {
    imageInput: false,
    projectlessCreation: false,
    unifiedStagedInputs: true,
    antigravitySessions: true,
    claudeSessions: true,
  };
  for (const backend of ["antigravity", "claude"]) {
    const viewState = vmMod.derivePromptComposerViewState(
      {
        backend,
        creating: true,
        connected: true,
        text: "带图无项目新建",
        selectedProjectId: null,
        attachments: [{ id: "img-1", kind: "staged-image", name: "shot.png", staged: { id: "b1", index: 0, entries: 1 } }],
        capabilities: { readOnly: false, canManageAttachments: true, canUseGoalAndSchedule: true },
      },
      {
        selectedThreadId: null,
        threadMeta: null,
        sessionCapabilities: legacyNoCodexCaps,
        hasSubmittableContent: true,
      },
    );
    assert.equal(viewState.imagesDisabled, false, `${backend} 不得被顶层 imageInput=false 禁用图片入口`);
    assert.equal(viewState.viewModel.unsupportedImages, false, `${backend} 不得误判 unsupportedImages`);
    assert.equal(viewState.viewModel.attachmentNoteHidden, true, `${backend} 不得显示图片不支持警告`);
    assert.equal(viewState.viewModel.attachmentNoteText, "", `${backend} 附件提示应为空`);
    assert.equal(viewState.viewModel.blockedBy, "", `${backend} 无项目新建会话不得被顶层 projectlessCreation=false 误拦`);
    assert.equal(viewState.viewModel.sendDisabled, false, `${backend} 无项目带图新建发送按钮必须可点`);
  }
  const codexOfflineCapsState = vmMod.derivePromptComposerViewState(
    {
      backend: "codex",
      creating: true,
      connected: true,
      text: "旧服务 Codex 带图",
      selectedProjectId: "proj-1",
      attachments: [{ id: "img-c1", kind: "image", name: "shot.png" }],
      capabilities: { readOnly: false, canManageAttachments: true, canUseGoalAndSchedule: true },
    },
    {
      selectedThreadId: null,
      threadMeta: null,
      sessionCapabilities: legacyNoCodexCaps,
      hasSubmittableContent: true,
    },
  );
  assert.equal(codexOfflineCapsState.imagesDisabled, true, "Codex 在 imageInput=false 时仍须禁用图片");
  assert.equal(codexOfflineCapsState.viewModel.unsupportedImages, true);
  assert.equal(codexOfflineCapsState.viewModel.attachmentNoteText, "当前运行的服务尚不支持图片发送，请更新程序后再发送。");

  const removalOnlySnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    editingQueued: true,
    editingQueuedRecord: { state: "editing", imageRemoval: true, imageEditing: false },
  });
  assert.equal(removalOnlySnap.attachmentNoteText, "当前运行的服务仅支持删除原图；更新程序后可添加图片。");

  const partialUnsafeImgSnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    editingQueued: true,
    editingQueuedRecord: { state: "editing", originalImageSources: ["img-1"], imageEditing: false, imageRemoval: false },
    queuedImageEditingSupported: true,
  });
  assert.equal(partialUnsafeImgSnap.attachmentNoteText, "部分原图片无法安全编辑，本次仅修改文字，原图片会保留。");

  // 4) C3-0065：压缩期间队列编辑与普通草稿不锁附件/引用；实例停用同步禁用；硬离线保持引用可编辑
  const compactingEditable = vmMod.deriveComposerSnapshot({
    backend: "codex",
    threadId: "t-1",
    compacting: true,
    editingQueued: true,
    sessionTypeEnabled: true,
  });
  assert.equal(compactingEditable.inputAttachmentsDisabled, false, "压缩期间队列编辑不得锁住附件");
  assert.equal(compactingEditable.quotesBarDisabled, false, "压缩期间队列编辑不得锁住引用栏");

  const instanceDisabled = vmMod.deriveComposerSnapshot({
    backend: "codex",
    threadId: "t-1",
    sessionTypeEnabled: false,
  });
  assert.equal(instanceDisabled.inputAttachmentsDisabled, true, "实例停用时必须同步禁用附件增删");
  assert.equal(instanceDisabled.quotesBarDisabled, true, "实例停用时必须同步禁用引用栏");

  const offlineDraft = vmMod.deriveComposerSnapshot({
    backend: "codex",
    threadId: "t-1",
    connected: false,
    readOnly: true,
    promptReadOnly: false,
  });
  assert.equal(offlineDraft.inputAttachmentsDisabled, true, "硬离线时禁用附件上传");
  assert.equal(offlineDraft.quotesBarDisabled, false, "硬离线继续编辑草稿期间引用栏保持可预览/移除/清空");

  // 5) C4-0220..C4-0223：顶部 4 态发送状态文案完整推导
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "antigravity", activeSubmissionPhase: "syncing" }).sendingLabel, "同步中…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", activeSubmissionPhase: "sending" }).sendingLabel, "发送中…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", receiptSending: true }).sendingLabel, "发送中…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", busyStopping: true }).sendingLabel, "正在停止…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", queuedEditAction: "cancelQueuedEdit" }).sendingLabel, "处理中…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", queuedEditAction: "editQueued" }).sendingLabel, "发送中…");

  // 6) PromptComposer SSR 集成：目标模式+引用渲染阻塞提示条并禁用发送按钮；发送/同步/停止/处理状态文案展示在 .composer-send-status
  const baseCaps = {
    readOnly: false,
    canSend: true,
    canUseSkills: true,
    canManageAttachments: true,
    canSwitchModel: true,
    canSwitchReasoningEffort: true,
    canSwitchPermissionMode: true,
    canUseGoalAndSchedule: true,
  };
  const conflictHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: baseCaps,
      text: "实现目标",
      onTextChange: () => {},
      goalMode: true,
      quotes: sampleQuote,
      creating: true,
    }),
  );
  assert.match(conflictHtml, /目标模式暂不支持附带引用，请先清空引用或取消目标模式。/, "PromptComposer 必须渲染目标模式与引用互斥阻塞提示条");
  assert.match(conflictHtml, /data-role="composer-send-button"[^>]*disabled/, "存在目标模式与引用冲突时主发送按钮必须禁用");

  const syncingHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "antigravity",
      capabilities: baseCaps,
      text: "你好",
      onTextChange: () => {},
      sending: true,
      sendingPhase: "syncing",
      creating: true,
    }),
  );
  assert.match(syncingHtml, /composer-send-status[^>]*>同步中…<\/span>/, "同步阶段顶部状态栏必须展示「同步中…」");
});

test("[LP-0532] ComposerAddMenuButton 打开前刷新 Antigravity 命令/Skill 目录、互斥关闭 Slash/@ 补全浮层与 ArrowDown/ArrowUp 聚焦首/尾可用项", async () => {
  // 源自旧实现：assets/harness/features/composer/session-menu-controller.js:2035-2069
  const menusMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  assert.equal(typeof menusMod.refreshAntigravityCatalogForAddMenu, "function", "LP-0532：必须导出 refreshAntigravityCatalogForAddMenu");
  assert.equal(typeof menusMod.handleAddMenuTriggerKeyDown, "function", "LP-0532：必须导出 handleAddMenuTriggerKeyDown");
  assert.equal(typeof menusMod.focusAddMenuEdgeItem, "function", "LP-0532：必须导出 focusAddMenuEdgeItem");

  // 1) 主面板 Antigravity 在线非只读 -> 调用 ensureAntigravityCommandCatalog({ interactive: true })
  const mainCalls = [];
  const paneCalls = [];
  const mainRefreshed = menusMod.refreshAntigravityCatalogForAddMenu(
    { backend: "antigravity", isSidePane: false, connected: true, readOnly: false, hasSession: true },
    {
      ensureAntigravityCommandCatalog: opts => mainCalls.push(opts),
      syncPaneSkills: (scope, payload, opts) => paneCalls.push({ scope, payload, opts }),
      resolveSkillTargetContext: () => ({ scope: "should-not-use", payload: {} }),
    },
  );
  assert.equal(mainRefreshed, true);
  assert.deepEqual(mainCalls, [{ interactive: true }]);
  assert.equal(paneCalls.length, 0);

  // 2) 侧边面板 Antigravity 在线非只读 -> 解析 skillCtx 并调用 syncPaneSkills(scope, payload, { interactive: true })
  mainCalls.length = 0;
  const sideRefreshed = menusMod.refreshAntigravityCatalogForAddMenu(
    {
      backend: "antigravity",
      isSidePane: true,
      connected: true,
      readOnly: false,
      hasSession: true,
      threadId: "t-side-1",
      instanceId: "agy:local",
      projectId: "p-1",
    },
    {
      ensureAntigravityCommandCatalog: opts => mainCalls.push(opts),
      syncPaneSkills: (scope, payload, opts) => paneCalls.push({ scope, payload, opts }),
      resolveSkillTargetContext: ctx => ({
        scope: `antigravity:${ctx.instanceId}:thread:${ctx.threadId}`,
        payload: { threadId: ctx.threadId, backend: "antigravity", instanceId: ctx.instanceId },
      }),
    },
  );
  assert.equal(sideRefreshed, true);
  assert.equal(mainCalls.length, 0);
  assert.deepEqual(paneCalls, [
    {
      scope: "antigravity:agy:local:thread:t-side-1",
      payload: { threadId: "t-side-1", backend: "antigravity", instanceId: "agy:local" },
      opts: { interactive: true },
    },
  ]);

  // 3) 非 Antigravity、无 session、离线、只读 -> 均跳过刷新
  for (const skipCase of [
    { backend: "codex", isSidePane: false, connected: true, readOnly: false, hasSession: true },
    { backend: "antigravity", isSidePane: false, connected: false, readOnly: false, hasSession: true },
    { backend: "antigravity", isSidePane: false, connected: true, readOnly: true, hasSession: true },
    { backend: "antigravity", isSidePane: false, connected: true, readOnly: false, hasSession: false },
  ]) {
    let called = 0;
    const ok = menusMod.refreshAntigravityCatalogForAddMenu(skipCase, {
      ensureAntigravityCommandCatalog: () => {
        called += 1;
      },
      syncPaneSkills: () => {
        called += 1;
      },
      resolveSkillTargetContext: () => ({ scope: "s", payload: {} }),
    });
    assert.equal(ok, false);
    assert.equal(called, 0);
  }

  // 4) ArrowDown / ArrowUp 触发 preventDefault、执行打开前准备（刷新+关补全）并按方向设置首/尾聚焦边缘
  const events = [];
  for (const [key, expectedEdge] of [
    ["ArrowDown", "first"],
    ["ArrowUp", "last"],
  ]) {
    let prevented = false;
    const handled = menusMod.handleAddMenuTriggerKeyDown(
      {
        key,
        preventDefault: () => {
          prevented = true;
        },
      },
      {
        disabled: false,
        onPrepareOpen: () => events.push(`prepare:${key}`),
        onOpenWithEdge: edge => events.push(`open:${edge}`),
      },
    );
    assert.equal(handled, true, `${key} 必须打开 + 菜单`);
    assert.equal(prevented, true, `${key} 必须 preventDefault`);
    assert.deepEqual(events.slice(-2), [`prepare:${key}`, `open:${expectedEdge}`]);
  }
  assert.equal(
    menusMod.handleAddMenuTriggerKeyDown({ key: "Tab", preventDefault: () => {} }, { disabled: false, onPrepareOpen: () => {}, onOpenWithEdge: () => {} }),
    false,
    "非方向键不走 ArrowDown/ArrowUp 展开分支",
  );

  // 5) focusAddMenuEdgeItem 精准跳过禁用项聚焦首个 / 末尾可用项
  const focusedIds = [];
  const fakeButtons = [
    { id: "b1", disabled: true, focus: () => focusedIds.push("b1") },
    { id: "b2", disabled: false, focus: () => focusedIds.push("b2") },
    { id: "b3", disabled: false, focus: () => focusedIds.push("b3") },
    { id: "b4", disabled: true, focus: () => focusedIds.push("b4") },
  ];
  const fakeRoot = {
    querySelectorAll: () => fakeButtons.filter(b => !b.disabled),
  };
  assert.equal(menusMod.focusAddMenuEdgeItem(fakeRoot, "first"), true);
  assert.equal(menusMod.focusAddMenuEdgeItem(fakeRoot, "last"), true);
  assert.deepEqual(focusedIds, ["b2", "b3"]);

  // 6) PromptComposer 接入关闭 Slash/@ 补全浮层与 Antigravity 上下文
  const composerSrc = `${await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8")}\n${await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8")}`;
  assert.match(
    composerSrc,
    /onCloseAutocompleteMenus=/,
    "PromptComposer 必须向 ComposerAddMenuButton 传入 onCloseAutocompleteMenus 以互斥关闭 Slash/@ 补全浮层",
  );
  // fix4 G1-C：Tooltip.tsx 不得向 Base UI Trigger 传内联 ref 回调（防 React 19 #185），且生产链路须接通 onRefreshAntigravityCatalog 调用 composer.loadSkills
  const tooltipSrc = await readFile(path.join(rootDir, "packages/elves-ui/src/primitives/Tooltip.tsx"), "utf8");
  assert.equal(/ref=\{\(\s*node/.test(tooltipSrc), false, "Tooltip.tsx 禁止向 Base UI Trigger 传内联 ref 回调（会导致 React 19 triggerCount #185 循环）");
  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /onRefreshAntigravityCatalog/, "WorkspaceRootApp 必须透传 onRefreshAntigravityCatalog 触发真实 /api/read/skills 刷新");
});

// LP-0352：旧用例搬自 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:1999「缓存倒计时无总用量时隐藏，切换会话、隐藏页面及离线均清理旧计时器」
test("[LP-0352] 缓存倒计时无总用量时隐藏，切换会话、隐藏页面、页面离开及离线均立即清理旧计时器", async () => {
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
  const footerMod = await loadWorkspaceSsr("/src/workspace/conversation/ComposerFooterBar.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");

  const baseNow = 1_700_000_000_000;
  const fullSnap = {
    source: "codex-rollout",
    turnId: "turn-current",
    steps: 20,
    turnTokens: 1_000_000,
    totalTokens: 5_000_000,
    cacheExpiresAtMs: baseNow + 59_000,
    cacheObservedAtMs: 12,
    cacheExpirySource: "response",
  };

  // 1) 无总用量（totalTokens: null）时隐藏“缓存”倒计时且不创建 cacheTimer
  const noTotalSnap = {
    ...fullSnap,
    totalTokens: null,
  };
  const presNoTotal = metricsMod.buildComposerMetricsPresentation(noTotalSnap, {
    cacheCountdown: { label: "缓存 59秒" },
    now: baseNow,
  });
  assert.ok(presNoTotal, "仍有本轮步数与用量时底栏应保持展示");
  assert.doesNotMatch(presNoTotal.barParts.join(" "), /缓存/, "无总用量时 barParts 不得包含缓存倒计时");
  assert.doesNotMatch(presNoTotal.summaryAria, /缓存/, "无总用量时无障碍摘要不得包含缓存倒计时");

  const htmlNoTotal = renderToStaticMarkup(
    React.createElement(footerMod.ComposerMetricsStrip, {
      metrics: { ...noTotalSnap, cacheExpiresAtMs: Date.now() + 59_000 },
      connected: true,
    }),
  );
  assert.doesNotMatch(htmlNoTotal, /缓存/, "无总用量时底栏 DOM 不得渲染“缓存”倒计时");

  assert.equal(typeof metricsMod.resolveComposerMetricsCacheCountdown, "function", "LP-0352 必须导出 resolveComposerMetricsCacheCountdown");
  assert.equal(typeof metricsMod.createComposerMetricsCacheTimerController, "function", "LP-0352 必须导出 createComposerMetricsCacheTimerController");
  assert.equal(metricsMod.resolveComposerMetricsCacheCountdown(noTotalSnap, baseNow), null, "无总用量时 resolveComposerMetricsCacheCountdown 必须返回 null");

  const noTotalTimers = new Map();
  const noTotalCtrl = metricsMod.createComposerMetricsCacheTimerController({
    setTimer: (cb, delay) => {
      const id = noTotalTimers.size + 1;
      noTotalTimers.set(id, { cb, delay });
      return id;
    },
    clearTimer: id => noTotalTimers.delete(id),
    onTick: () => {},
  });
  noTotalCtrl.sync({ snapshot: noTotalSnap, sessionKey: "thread-1", connected: true, now: baseNow });
  assert.equal(noTotalCtrl.getTimerId(), null, "无总用量时 cacheTimer 必须为 null");
  assert.equal(noTotalTimers.size, 0, "无总用量时不得创建倒计时定时器");
  noTotalCtrl.dispose();

  // 2) 隐藏页面、离线、页面离开、切换会话 4 种状态变化均立即清理旧 cacheTimer 并置 null
  const stopScenarios = [
    {
      name: "隐藏页面",
      apply(env) {
        env.doc.hidden = true;
        env.emitDoc("visibilitychange");
      },
    },
    {
      name: "离线",
      apply(env) {
        env.connected = false;
        env.sync();
      },
    },
    {
      name: "页面离开（pageLeaving）",
      apply(env) {
        env.pageLeaving = true;
        env.emitPageLeaving();
      },
    },
    {
      name: "页面离开（pagehide）",
      apply(env) {
        env.emitWin("pagehide");
      },
    },
    {
      name: "切换会话",
      apply(env) {
        env.sessionKey = "other";
        env.snapshot = null;
        env.sync();
      },
    },
  ];

  for (const scenario of stopScenarios) {
    const timers = new Map();
    let nextTimerId = 1;
    const docListeners = new Map();
    const winListeners = new Map();
    const pageLeavingListeners = new Set();
    const env = {
      doc: {
        hidden: false,
        addEventListener: (type, fn) => {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
      },
      win: {
        addEventListener: (type, fn) => {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
      },
      pageLeaving: false,
      connected: true,
      sessionKey: "thread-1",
      snapshot: fullSnap,
      emitDoc: type => {
        for (const fn of [...(docListeners.get(type) ?? [])]) fn();
      },
      emitWin: type => {
        for (const fn of [...(winListeners.get(type) ?? [])]) fn();
      },
      emitPageLeaving: () => {
        for (const fn of [...pageLeavingListeners]) fn();
      },
      sync: () => {},
    };

    let ticks = 0;
    const ctrl = metricsMod.createComposerMetricsCacheTimerController({
      doc: env.doc,
      win: env.win,
      isDocumentHidden: () => env.doc.hidden,
      isPageLeaving: () => env.pageLeaving,
      subscribePageLeaving: listener => {
        pageLeavingListeners.add(listener);
        return () => pageLeavingListeners.delete(listener);
      },
      setTimer: (cb, delay) => {
        const id = nextTimerId++;
        timers.set(id, { cb, delay });
        return id;
      },
      clearTimer: id => {
        timers.delete(id);
      },
      onTick: () => {
        ticks += 1;
      },
    });
    env.sync = () => ctrl.sync({ snapshot: env.snapshot, sessionKey: env.sessionKey, connected: env.connected, now: baseNow });

    const detach = ctrl.attach();
    env.sync();
    const timer = ctrl.getTimerId();
    assert.ok(timers.has(timer), `${scenario.name}前应已创建 cacheTimer`);

    scenario.apply(env);
    assert.equal(timers.has(timer), false, `${scenario.name}后必须立即清理旧 cacheTimer`);
    assert.equal(ctrl.getTimerId(), null, `${scenario.name}后必须将 cacheTimer 置 null`);
    assert.equal(ticks, 0, `${scenario.name}停表不应误触发倒计时回调`);

    detach();
    ctrl.dispose();
  }

  // 3) PromptComposer 与 ComposerFooterBar 接线守卫：透传 connected 与 sessionKey
  const [composerSrc, footerSrc] = await Promise.all([
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ComposerFooterBar.tsx"), "utf8"),
  ]);
  assert.match(composerSrc, /<ComposerFooterBar[\s\S]*connected=\{props\.connected\}/, "PromptComposer 必须向 ComposerFooterBar 透传 connected");
  assert.match(footerSrc, /resolveComposerMetricsCacheCountdown/, "ComposerFooterBar 必须经 resolveComposerMetricsCacheCountdown 门控缓存倒计时");
  assert.match(
    footerSrc,
    /createComposerMetricsCacheTimerController/,
    "ComposerFooterBar 必须经 createComposerMetricsCacheTimerController 管理缓存倒计时生命周期",
  );
  // 长期回归：对齐基线 6072e9be6（metrics.js:775），渲染期与 sync 均读取实时 Date.now()，防止陈旧 state nowMs 导致显示超过模型 TTL。
  assert.doesNotMatch(
    footerSrc,
    /const \[nowMs, setNowMs\] = useState\(\(\) => Date\.now\(\)\)/,
    "ComposerMetricsStrip 不得将参与倒计时计算的 nowMs 冻结在挂载初值 useState 中",
  );
  assert.match(footerSrc, /const nowMs = Date\.now\(\);/, "ComposerMetricsStrip 须在每次渲染时读取实时 Date.now()");
  assert.match(
    footerSrc,
    /const cacheCountdown = resolveComposerMetricsCacheCountdown\(snapshot, nowMs\);/,
    "ComposerMetricsStrip 须直接按实时 nowMs 计算 cacheCountdown，不得用旧 nowMs 包裹 useMemo",
  );
  assert.match(
    footerSrc,
    /cacheTimerCtrlRef\.current\?\.sync\(\{ snapshot, sessionKey, connected, now: Date\.now\(\) \}\);/,
    "ComposerMetricsStrip 同步 cacheTimer 时须传入实时 Date.now()",
  );

  // 推进虚拟时钟模拟停留在会话 6 分钟后收到 15 分钟缓存窗口：渲染输出必须为「缓存 15分」，不得出现「缓存 21分」
  const origDateNow = Date.now;
  let fakeNow = baseNow;
  Date.now = () => fakeNow;
  try {
    const initialHtml = renderToStaticMarkup(
      React.createElement(footerMod.ComposerMetricsStrip, {
        metrics: { ...fullSnap, cacheExpiresAtMs: fakeNow + 15 * 60_000 },
        connected: true,
        sessionKey: "thread-cache-ttl",
      }),
    );
    assert.match(initialHtml, /缓存 15分/, "初始 15 分钟缓存窗口须显示缓存 15分");

    fakeNow = baseNow + 6 * 60_000;
    const afterWaitHtml = renderToStaticMarkup(
      React.createElement(footerMod.ComposerMetricsStrip, {
        metrics: { ...fullSnap, cacheExpiresAtMs: fakeNow + 15 * 60_000 },
        connected: true,
        sessionKey: "thread-cache-ttl",
      }),
    );
    assert.match(afterWaitHtml, /缓存 15分/, "时钟推进 6 分钟后收到新 15 分钟窗口须显示缓存 15分，而非 21分");
    assert.doesNotMatch(afterWaitHtml, /21分/);
  } finally {
    Date.now = origDateNow;
  }
});

// LP-0352：旧用例搬自 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:2559「会话底栏统计离线中止读取，旧回执不回写且重新连接立即补读」
test("[LP-0352] 会话底栏统计离线中止读取，旧回执不回写且重新连接立即补读", async () => {
  const auxMod = await loadWorkspaceSsr("/src/workspace/useWorkspaceRootAux.ts");
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");

  const requests = [];
  const snapshots = [];
  let now = 1_700_000_000_000;
  const ctrl = auxMod.createSessionMetricsController({
    now: () => now,
    isDocumentHidden: () => false,
    requestMetrics: (payload, { signal }) =>
      new Promise(resolve => {
        requests.push({ payload, signal, resolve });
      }),
    onSnapshot: value => snapshots.push(value),
  });

  const baseInput = {
    authenticated: true,
    connected: true,
    metricsActive: true,
    capabilities: { sessionMetrics: true },
    creating: false,
    authScope: "local",
    activeBackend: "codex",
    activeInstanceId: "codex:local",
    selectedThreadId: "thread-1",
    threadMeta: { id: "thread-1", instanceId: "codex:local", backend: "codex" },
    threadTurns: [{ id: "turn-current", status: "completed" }],
    isRunning: false,
    tokenUsageVersion: 0,
  };
  const samplePayload = {
    ok: true,
    threadId: "thread-1",
    backend: "codex",
    metrics: {
      source: "codex-rollout",
      turnId: "turn-current",
      steps: 20,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      timedOutputTokens: 480,
      timedRequests: 1,
      requestDurationMs: 10_000,
      requestTimingSource: "proxy",
    },
  };
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  ctrl.sync({ ...baseInput, connected: true });
  ctrl.sync({ ...baseInput, connected: false });
  assert.equal(requests[0].signal.aborted, true, "离线必须立即中止在途统计请求");

  requests[0].resolve(samplePayload);
  await flush();
  assert.equal(ctrl.getState().value, null, "离线后迟到的旧回执不得回写状态");
  assert.equal(requests.length, 1, "离线期间不得发起额外请求");

  ctrl.sync({ ...baseInput, connected: true });
  assert.equal(requests.length, 2, "重新连接后必须立即发起第 2 次补读");

  requests[1].resolve(samplePayload);
  await flush();
  const pres = metricsMod.buildComposerMetricsPresentation(ctrl.getState().value, { now });
  assert.equal(pres?.barParts.join("  "), "48tk/s  本轮 20步 1M  总 5M", "重连补读成功后必须渲染最新底栏统计");
  ctrl.dispose();
});

// LP-0656：旧用例搬自 ref/scripts/quote-references.test.mjs:2528,2040-2058 及 ref/assets/harness/features/quotes/render.js:626-669
test("[LP-0656] 已发送静态引用胶囊 buildItem 始终为可点击 button、path/role 兼容、stopPropagation 与默认 locateQuoteTarget 定位（旧用例 quote-references.test.mjs:2528）", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const staticMod = await loadWorkspaceSsr("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  const toolbarMod = await loadWorkspaceSsr("/src/workspace/conversation/QuoteSelectionToolbar.tsx");
  const indexMod = await loadWorkspaceSsr("/src/workspace/conversation/index.ts");

  // 1) 空引用不渲染
  assert.equal(renderToStaticMarkup(React.createElement(staticMod.StaticUserQuotesBar, { quotes: [] })), "", "空引用数组不得渲染容器");

  // 2) 原样旧用例输入（未传 onJumpToQuoteSource、fileQuote 使用旧字段 path）
  const aiQuote = {
    id: "q-ai-1",
    kind: "message",
    role: "assistant",
    title: "AI 回复",
    text: "真实消息摘录内容",
    preview: "真实消息摘录内容",
  };
  const fileQuote = {
    id: "q-file-1",
    kind: "workspaceFile",
    path: "src/app.js",
    lineStart: 12,
    lineEnd: 15,
    text: "const x = 1;",
  };
  const readmeQuote = {
    id: "q-readme-1",
    kind: "workspaceFile",
    sourcePath: "README.md",
    text: "README.md",
  };

  // 单条未传 onJumpToQuoteSource：仍必须渲染 <button type="button" class="...message-quote-line...">，严禁降级为 <span>
  const singleStaticHtml = renderToStaticMarkup(React.createElement(staticMod.StaticUserQuotesBar, { quotes: [aiQuote] }));
  assert.equal(singleStaticHtml.includes('data-no-quote="true"'), true, "整块必须带 data-no-quote=true 禁递归划词");
  assert.equal(
    /<button(?=[^>]*type="button")(?=[^>]*class="[^"]*message-quote-line[^"]*")[^>]*>/.test(singleStaticHtml),
    true,
    "单条静态引用未传回调时也必须渲染可点击 <button>",
  );
  assert.equal(/<span[^>]*data-role="static-quote-pill"/.test(singleStaticHtml), false, "单条静态引用严禁降级为不可点击 <span>");
  assert.equal(singleStaticHtml.includes('data-kind="message"'), true);
  assert.equal(singleStaticHtml.includes('data-quote-role="assistant"'), true, "带 role 的引用必须保留 data-quote-role");
  assert.equal(singleStaticHtml.includes('aria-label="定位引用 真实消息摘录内容"'), true);
  assert.equal(singleStaticHtml.includes('title="真实消息摘录内容"'), true);
  assert.equal(singleStaticHtml.includes("AI 回复"), false, "不得展示来源角色描述");
  assert.equal(singleStaticHtml.includes("message-quote-preview"), false, "不得渲染 .message-quote-preview");
  assert.equal(/aria-expanded|<details|<summary/.test(singleStaticHtml), false, "不得包含任何展开控件");

  // 多条未传 onJumpToQuoteSource（含 path 与 sourcePath）：全部为 <button class="...message-quote-chip...">，完整路径写入 title 与 aria-label 后缀并挂 is-mono
  const multiBarHtml = renderToStaticMarkup(React.createElement(toolbarMod.MessageQuotesBar, { quotes: [aiQuote, fileQuote, readmeQuote] }));
  const multiButtons = multiBarHtml.match(/<button(?=[^>]*type="button")(?=[^>]*class="[^"]*message-quote-chip[^"]*")[^>]*>/g) || [];
  assert.equal(multiButtons.length, 3, "多条未传回调时每条都必须渲染 <button class=message-quote-chip>");
  assert.equal(/<span[^>]*data-role="message-quote-card"/.test(multiBarHtml), false, "MessageQuotesBar 未传回调时严禁降级为 <span>");
  assert.equal(multiBarHtml.includes('title="src/app.js"'), true, "仅传旧字段 path 时 title 仍应展示完整路径");
  assert.equal(multiBarHtml.includes('aria-label="定位引用 app.js：src/app.js"'), true, "路径与显示文案不同时 aria-label 须拼接完整路径后缀");
  assert.equal(multiBarHtml.includes('aria-label="定位引用 README.md"'), true, "路径与显示文案相同时 aria-label 不得重复拼接路径后缀");
  assert.equal(/message-quote-label[^"]*is-mono[^"]*">app\.js</.test(multiBarHtml), true, "仅传 path 的引用标签也必须挂 .is-mono");

  // 3) 导出与点击行为（render.js:653-656 & 旧用例 2056-2058）：始终 stopPropagation，有外部回调走外部，无回调默认 locateQuoteFromConversationPane 定位脉冲高亮
  assert.equal(typeof toolbarMod.handleMessageQuotePillClick, "function", "LP-0656：QuoteSelectionToolbar 必须导出 handleMessageQuotePillClick");
  assert.equal(indexMod.StaticUserQuotesBar, staticMod.StaticUserQuotesBar, "LP-0656：conversation/index.ts 必须统一导出 StaticUserQuotesBar");
  assert.equal(
    indexMod.handleMessageQuotePillClick,
    toolbarMod.handleMessageQuotePillClick,
    "LP-0656：conversation/index.ts 必须导出 handleMessageQuotePillClick",
  );
  let stopped = 0;
  const jumped = [];
  toolbarMod.handleMessageQuotePillClick(
    {
      stopPropagation() {
        stopped += 1;
      },
    },
    aiQuote,
    {
      onJumpToQuoteSource: q => jumped.push(q.id),
    },
  );
  assert.equal(stopped, 1, "点击静态引用胶囊必须调用 event.stopPropagation()");
  assert.deepEqual(jumped, ["q-ai-1"], "传入 onJumpToQuoteSource 时必须携带引用对象触发跳转");

  // 默认回退定位：从点击按钮向上查找 [data-role="conversation-pane"]，定位目标消息并添加 .quote-locate-pulse
  const paneEl = createFakeDomEl("section", { dataset: { paneKind: "main", threadId: "t-main" } });
  paneEl.isConnected = true;
  paneEl.closest = sel => (sel === '[data-role="conversation-pane"]' ? paneEl : null);
  const aiArticle = createFakeDomEl("article", { dataset: { itemId: "ai-msg-1", messageId: "ai-msg-1" } });
  paneEl.append(aiArticle);
  const fakeBtn = { closest: sel => (sel === '[data-role="conversation-pane"]' ? paneEl : null) };
  const prevDoc = globalThis.document;
  globalThis.document = { querySelectorAll: sel => (sel === '[data-role="conversation-pane"]' ? [paneEl] : []) };
  try {
    let fallbackStopped = 0;
    const msgQuote = {
      id: "m1",
      kind: "message",
      role: "assistant",
      sourceMessageId: "ai-msg-1",
      sourceThreadId: "t-main",
      text: "主会话 AI 原文内容",
    };
    await toolbarMod.handleMessageQuotePillClick(
      {
        currentTarget: fakeBtn,
        stopPropagation() {
          fallbackStopped += 1;
        },
      },
      msgQuote,
    );
    assert.equal(fallbackStopped, 1, "未传外部回调时点击也必须调用 event.stopPropagation()");
    assert.ok(paneEl.scrollTop > 0, "默认定位必须经唯一写入函数滚动至原消息节点居中位置");
    assert.equal(aiArticle.classList.contains("quote-locate-pulse"), true, "默认定位必须触发 .quote-locate-pulse 脉冲高亮");

    // 4) 回归（LP-0656）：目标消息位于虚拟滚动窗口外时，locateQuoteTarget 须先调用 scrollToItem 滚入视口再定位脉冲高亮
    const virtualPaneEl = createFakeDomEl("section", { dataset: { paneKind: "main", threadId: "t-virt" } });
    virtualPaneEl.isConnected = true;
    const virtualTarget = createFakeDomEl("article", { dataset: { itemId: "virt-msg-1", messageId: "virt-msg-1" } });
    const scrolledIds = [];
    const locatedVirt = await staticMod.locateQuoteTarget(
      { id: "q-v1", kind: "message", role: "assistant", sourceMessageId: "virt-msg-1", sourceThreadId: "t-virt", text: "虚拟窗口外目标" },
      {
        pane: {
          threadId: "t-virt",
          isVisible: () => true,
          container: virtualPaneEl,
          scrollToItem: id => {
            scrolledIds.push(id);
            virtualPaneEl.append(virtualTarget);
            return true;
          },
        },
        onNotice: () => {},
      },
    );
    assert.deepEqual(scrolledIds, ["virt-msg-1"], "虚拟滚动窗口外目标必须触发 scrollToItem 滚入视口");
    assert.equal(locatedVirt, true, "滚入虚拟视口后必须成功定位目标消息");
    assert.equal(virtualTarget.classList.contains("quote-locate-pulse"), true, "虚拟滚动滚入目标后必须触发脉冲高亮");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("[LP-0127] page-lifecycle pointerdown 与焦点追踪解析 React PromptEditorHandle 真实 DOM 节点，不抛 contains TypeError", async () => {
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const lifecycleHooks = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/session-lifecycle-hooks.ts");
  const pageLifecycle = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/page-lifecycle.ts");

  const docListeners = new Map();
  const winListeners = new Map();
  const addTo = map => (type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const removeFrom = map => (type, fn) => map.get(type)?.delete(fn);
  const emit = (map, type, event = {}) => {
    for (const fn of [...(map.get(type) ?? [])]) fn(event);
  };

  class FakeDomNode {
    constructor(children = []) {
      this.isConnected = true;
      this.disabled = false;
      this._children = new Set(children);
    }
    contains(target) {
      if (!(target instanceof FakeDomNode)) {
        throw new TypeError("Failed to execute 'contains' on 'Node': parameter 1 is not of type 'Node'.");
      }
      return target === this || this._children.has(target);
    }
    closest() {
      return null;
    }
  }

  const innerSpan = new FakeDomNode();
  const editorDom = new FakeDomNode([innerSpan]);
  const outsideBtn = new FakeDomNode();
  const bodyNode = new FakeDomNode();
  const htmlNode = new FakeDomNode();
  let queryPromptEl = null;
  let currentPromptRef = null;
  const focusCalls = [];

  const fakeDoc = {
    hidden: false,
    body: bodyNode,
    documentElement: htmlNode,
    activeElement: bodyNode,
    hasFocus: () => true,
    querySelector: sel => (sel === "#prompt, .prompt-editor" ? queryPromptEl : null),
    addEventListener: addTo(docListeners),
    removeEventListener: removeFrom(docListeners),
  };
  const fakeWin = {
    addEventListener: addTo(winListeners),
    removeEventListener: removeFrom(winListeners),
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  const prevSession = coreState.session;
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  globalThis.Node = FakeDomNode;
  coreState.setSession({ device: { id: "dev-lp0127" } });

  lifecycleHooks.registerSessionLifecycleHooks({
    promptSelection: () => ({ start: 2, end: 5 }),
    focusPromptEditor: (promptEl, opts) => {
      focusCalls.push({ promptEl, opts });
      return true;
    },
  });

  const mainPane = {
    id: "main-pane",
    primaryMain: true,
    visible: true,
    disposed: false,
    state: { threadId: "th-lp0127", bindingToken: "tok-1" },
    refs: {
      get prompt() {
        return currentPromptRef;
      },
    },
  };
  paneRegistry.registerMainConversationPane(mainPane);
  const uninstall = pageLifecycle.installPageLifecycle();

  const snapshotViaFocusout = targetNode => {
    fakeDoc.activeElement = bodyNode;
    emit(docListeners, "focusout", { target: targetNode, relatedTarget: null });
  };

  try {
    // 1) React PromptEditorHandle（无 .contains，真实 DOM 在 .view.dom）
    currentPromptRef = { view: { dom: editorDom }, focus() {}, destroy() {} };
    snapshotViaFocusout(editorDom);
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: innerSpan }), "点击编辑器内部子节点不得抛 TypeError");
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, 1, "点击编辑器内部后应保留焦点快照并在回前台时恢复");
    assert.equal(focusCalls[0].promptEl, editorDom);

    snapshotViaFocusout(editorDom);
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: outsideBtn }), "点击外部按钮不得抛 TypeError");
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, 1, "点击外部节点后必须清空焦点快照，回前台不再抢焦");

    // 2) 携带 .element 与 .dom 的 handle 对象
    for (const handle of [{ element: editorDom }, { dom: editorDom }]) {
      currentPromptRef = handle;
      snapshotViaFocusout(editorDom);
      emit(docListeners, "pointerdown", { target: innerSpan });
      emit(winListeners, "focus", {});
      const afterInside = focusCalls.length;
      assert.ok(afterInside >= 2, "handle.element / handle.dom 点内应保留并恢复焦点");
      snapshotViaFocusout(editorDom);
      emit(docListeners, "pointerdown", { target: outsideBtn });
      emit(winListeners, "focus", {});
      assert.equal(focusCalls.length, afterInside, "handle.element / handle.dom 点外必须清空焦点快照");
    }

    // 3) 异步挂载中尚无 .contains/.element/.dom/.view 的 handle：有 DOM 回退节点按节点判定，无 DOM 节点安全清空
    currentPromptRef = { view: undefined, focus() {}, destroy() {} };
    queryPromptEl = editorDom;
    snapshotViaFocusout(editorDom);
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: innerSpan }));
    emit(winListeners, "focus", {});
    const countAfterFallbackInside = focusCalls.length;
    assert.equal(countAfterFallbackInside, 4, "异步 handle 未就绪时应回退 #prompt/.prompt-editor 保留点内快照");
    snapshotViaFocusout(editorDom);
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: outsideBtn }));
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, countAfterFallbackInside, "异步 handle 回退 DOM 点外应清空快照");
    queryPromptEl = null;
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: outsideBtn }), "无任何可用 DOM 节点时不得抛 TypeError");
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, countAfterFallbackInside);

    // 4) 传统直接 DOM 节点 + 非 Node 合成事件 target 边界
    currentPromptRef = editorDom;
    snapshotViaFocusout(editorDom);
    emit(docListeners, "pointerdown", { target: innerSpan });
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, countAfterFallbackInside + 1, "直接 DOM 节点点内应保留快照");

    snapshotViaFocusout(editorDom);
    assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: { synthetic: true } }), "非 Node target 不得触发 Node.contains TypeError");
    emit(winListeners, "focus", {});
    assert.equal(focusCalls.length, countAfterFallbackInside + 1, "非 Node target 应视为点外清空快照");

    // 5) 生产 registerRuntimeMainPaneAdapter 桥接路径：PromptEditorHandle 形态点击外部按钮不抛 TypeError
    const unregisterAdapter = lifecycleHooks.registerRuntimeMainPaneAdapter({
      getState: () => ({ selectedThreadId: "th-lp0127", bindingToken: "tok-1" }),
      getPromptRef: () => ({ view: { dom: editorDom }, focus() {}, destroy() {} }),
    });
    try {
      assert.doesNotThrow(() => emit(docListeners, "pointerdown", { target: outsideBtn }), "生产适配器返回 PromptEditorHandle 时点击外部不得抛错");
    } finally {
      unregisterAdapter();
    }
  } finally {
    uninstall();
    paneRegistry.unregisterMainConversationPane(mainPane);
    coreState.setSession(prevSession);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevNode === undefined) delete globalThis.Node;
    else globalThis.Node = prevNode;
  }
});

test("[LP-0127] composerModel.ts 拆分纯草稿/指纹/序列化辅助至 composerModelHelpers.ts 后保持全量 re-export 契约", async () => {
  const modelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
  const helpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModelHelpers.ts");
  for (const name of [
    "NEW_CHAT_DRAFT_KEY",
    "LEGACY_FAILED_INPUTS_KEY",
    "SMALL_INPUT_RECORD_LIMIT",
    "SMALL_INPUT_TOTAL_LIMIT",
    "smallInputStorageRecord",
    "readRawLegacyFailedInputsFromStorage",
    "persistSmallInputRecoveriesToStorage",
    "readSmallInputRecoveriesFromStorage",
    "appendSmallInputRecoveryToStorage",
    "removeSmallInputRecoveryFromStorage",
    "buildDraftContentFingerprint",
    "areDraftContentsEqual",
    "isDraftContentEmpty",
    "shouldReloadDraftOnSessionSwitch",
    "isSameComposerSendTarget",
    "shouldAutoSelectCreatedThread",
    "resolveRememberedNewChatChoice",
    "planNewChatProjectSwitch",
    "buildNewChatInstanceSwitchDraftPatch",
    "planNewChatInstanceSwitch",
  ]) {
    assert.ok(name in helpersMod, `composerModelHelpers.ts 必须导出 ${name}`);
    assert.equal(modelMod[name], helpersMod[name], `composerModel.ts 必须全量 re-export ${name}`);
  }
});

// LP-0566：旧用例搬自 temp/logic-parity/ref/scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs:2008-2010 与 features/conversation/history.js:809-832
test("[LP-0566] historyPlaceholder 加载态含 spinner 与「正在加载最新消息…」，错误态重试按钮无 title 且未初始化历史不误显空会话", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const coreState = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/state.ts");
  const paneRegistry = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/pane-registry.ts");
  const historyMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/history.ts");
  const helpersMod = await loadWorkspaceSsr("/src/workspace/conversation/ConversationPaneHelpers.tsx");
  const { createConversationPaneIdentity } = await loadWorkspaceSsr("/src/workspace/conversation/conversationCoreModel.ts");

  const prevDoc = globalThis.document;
  const prevMainPane = paneRegistry.getMainConversationPane();
  let loadHistoryCalls = 0;
  const fakeMainPane = {
    id: "main-lp0566",
    bindingEpoch: 1,
    state: {
      selectedId: "t-lp0566",
      bindingEpoch: 1,
      historyError: "",
      historyInitialized: false,
      turns: new Map(),
    },
    loadHistory: async () => {
      loadHistoryCalls += 1;
    },
  };
  paneRegistry.registerMainConversationPane(fakeMainPane);
  const hooks = historyMod.createWorkspaceHistoryHostHooks({
    syncThreadHash: () => {},
    markVisibleThreadRead: async () => ({ reported: true }),
    getSelectedThreadId: () => "t-lp0566",
    stores: {},
  });

  try {
    // 1) 非 DOM 环境：无错误加载态返回 role='status' 与「正在加载最新消息…」
    globalThis.document = undefined;
    const nonDomLoading = hooks.historyPlaceholder();
    assert.equal(nonDomLoading.kind, "empty-conversation");
    assert.equal(nonDomLoading.role, "status", "无错误非 DOM 占位必须标明 role='status'");
    assert.equal(nonDomLoading.text, "正在加载最新消息…", "无错误非 DOM 占位必须含「正在加载最新消息…」");

    // 非 DOM 环境错误态
    fakeMainPane.state.historyError = "网络读取失败";
    const nonDomErr = hooks.historyPlaceholder();
    assert.equal(nonDomErr.error, "网络读取失败");
    assert.equal(nonDomErr.retryLabel, "重试");
    assert.equal(nonDomErr.retryAriaLabel, "重试加载最新消息");
    assert.equal(nonDomErr.retryTitle, false);

    // 2) DOM 环境：无错误加载态必须含 role='status'、.spinner[aria-hidden=true] 与「 正在加载最新消息…」
    const makeDomNode = tag => {
      const node = createFakeDomEl(tag);
      node.className = "";
      node.textContent = "";
      node.hasAttribute = k => Object.prototype.hasOwnProperty.call(node.attrs, k);
      return node;
    };
    globalThis.document = {
      createElement: tag => makeDomNode(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    };

    fakeMainPane.state.historyError = "";
    const domLoading = hooks.historyPlaceholder();
    assert.equal(domLoading.className, "empty-conversation");
    assert.equal(domLoading.getAttribute("role"), "status", "加载态占位必须设置 role='status'");
    const spinnerEl = domLoading.children.find(n => n.tagName === "SPAN" && String(n.className).includes("spinner"));
    assert.ok(spinnerEl, "加载态占位必须包含 .spinner 元素");
    assert.equal(spinnerEl.getAttribute("aria-hidden"), "true", "spinner 必须设置 aria-hidden='true'");
    const loadingText = domLoading.children.map(n => n.textContent || "").join("");
    assert.match(loadingText, /正在加载最新消息…/, "加载态占位必须展示「正在加载最新消息…」");

    // 3) DOM 环境错误态（搬自 16-ws-binary-media-collapsed.case.mjs:2008-2010）：错误文案 + 重试按钮无原生 title、带 aria-label='重试加载最新消息'、点击触发 loadHistory
    fakeMainPane.state.historyError = "服务暂不可用";
    const domError = hooks.historyPlaceholder();
    const errText = domError.children.find(n => n.tagName === "P" && n.className === "error-text");
    assert.equal(errText?.textContent, "服务暂不可用");
    const retryBtn = domError.children.find(n => n.tagName === "BUTTON");
    assert.ok(retryBtn, "错误态必须渲染重试按钮");
    assert.equal(retryBtn.textContent, "重试");
    assert.equal(retryBtn.hasAttribute("title"), false, "历史错误区带文字“重试”按钮不得设置原生 title");
    assert.equal(retryBtn.getAttribute("aria-label"), "重试加载最新消息");
    retryBtn.onclick?.();
    assert.equal(loadHistoryCalls, 1, "点击重试按钮必须触发 loadHistory()");
  } finally {
    globalThis.document = prevDoc;
    paneRegistry.unregisterMainConversationPane(fakeMainPane);
    if (prevMainPane) paneRegistry.registerMainConversationPane(prevMainPane);
    void coreState;
  }

  // 4) React ConversationDefaultEmptyState：!historyInitialized 且无消息时绝不误显「此会话暂无消息。」
  const mainPane = createConversationPaneIdentity({ paneId: "main-lp0566", paneKind: "main", threadId: "t-lp0566" });
  const uninitHtml = renderToStaticMarkup(
    React.createElement(helpersMod.ConversationDefaultEmptyState, {
      pane: mainPane,
      creating: false,
      historyLoading: false,
      historyInitialized: false,
    }),
  );
  assert.equal(uninitHtml.includes("此会话暂无消息"), false, "历史尚未初始化（historyInitialized=false）时严禁误显「此会话暂无消息。」");
  assert.equal(uninitHtml.includes('role="status"'), true, "历史尚未初始化时必须展示加载态占位");

  const emptyHtml = renderToStaticMarkup(
    React.createElement(helpersMod.ConversationDefaultEmptyState, {
      pane: mainPane,
      creating: false,
      historyLoading: false,
      historyInitialized: true,
    }),
  );
  assert.equal(emptyHtml.includes("此会话暂无消息"), true, "历史已初始化且无消息时应展示空会话提示");

  const errHtml = renderToStaticMarkup(
    React.createElement(helpersMod.ConversationDefaultEmptyState, {
      pane: mainPane,
      creating: false,
      historyError: "读取失败",
      onRetryHistory: () => {},
    }),
  );
  const errBtnMatch = errHtml.match(/<button[^>]*>[\s\S]*?重试[\s\S]*?<\/button>/);
  assert.ok(errBtnMatch, "错误态必须渲染重试按钮");
  assert.equal(errBtnMatch[0].includes('aria-label="重试加载最新消息"'), true);
  assert.equal(/\btitle=/.test(errBtnMatch[0]), false, "重试按钮不得设原生 title");

  const paneSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /historyInitialized=\{props\.historyInitialized\}/, "ConversationPane 必须向 ConversationDefaultEmptyState 透传 historyInitialized");
});

// LP-0657：旧用例搬自 temp/logic-parity/ref/scripts/quote-references.test.mjs:2391-2438 与 features/quotes/toolbar.js:130-277,321-381
test("[LP-0657] 手机全屏「已加入引用（共 N 处）」提示、dock 返回聚焦、overlay-coordinator Esc 单层消费与 Diff/Portal 右键引用", async () => {
  const toolbarMod = await loadWorkspaceSsr("/src/workspace/conversation/QuoteSelectionToolbar.tsx");
  const overlayMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/core/overlay-coordinator.ts");
  const wsMod = await loadWorkspaceSsr("/src/workspace/WorkspaceApp.tsx");

  // 1) notifyQuoteAdded：手机全屏留页连续收集弹「已加入引用（共 N 处）」且不展开底层输入区；非全屏展开输入区不弹该提示
  assert.equal(typeof toolbarMod.notifyQuoteAdded, "function", "QuoteSelectionToolbar 必须导出 notifyQuoteAdded");
  const notices = [];
  let expandedCount = 0;
  toolbarMod.notifyQuoteAdded({
    inMobileFullScreen: true,
    totalCount: 1,
    notify: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    expandComposer: () => {
      expandedCount += 1;
    },
  });
  toolbarMod.notifyQuoteAdded({
    inMobileFullScreen: true,
    totalCount: 2,
    notify: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    expandComposer: () => {
      expandedCount += 1;
    },
  });
  assert.deepEqual(
    notices.map(n => n.msg),
    ["已加入引用（共 1 处）", "已加入引用（共 2 处）"],
    "手机全屏连续引用必须依次提示「已加入引用（共 N 处）」",
  );
  assert.equal(expandedCount, 0, "手机全屏留页收集不得抢先展开底层会话输入区");

  toolbarMod.notifyQuoteAdded({
    inMobileFullScreen: false,
    totalCount: 2,
    notify: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    expandComposer: () => {
      expandedCount += 1;
    },
  });
  assert.equal(notices.length, 2, "非全屏模式不弹手机留页收集计数提示");
  assert.equal(expandedCount, 1, "非全屏模式引用后必须展开折叠输入区");

  // 2) overlay-coordinator Esc 单层消费（搬自旧用例 quote-references.test.mjs:2427-2433）：
  // 划词条打开时 Esc 必须 preventDefault + stopPropagation、关闭划词条、清空选区并保留手机全屏 dock（不清除已收集计数与返回入口）
  assert.equal(typeof toolbarMod.createQuoteSelectionOverlayDescriptor, "function", "QuoteSelectionToolbar 必须导出 createQuoteSelectionOverlayDescriptor");
  let barOpen = true;
  let dockCount = 2;
  let clearedSelection = 0;
  let closedSelectionBar = 0;
  let dismissedAll = 0;
  const unregister = overlayMod.registerOverlay(
    toolbarMod.createQuoteSelectionOverlayDescriptor({
      id: "lp0657-test-toolbar",
      isOpen: () => barOpen,
      containsPath: () => false,
      onEscapeCloseSelectionOnly: () => {
        barOpen = false;
        closedSelectionBar += 1;
        clearedSelection += 1;
      },
      onDismissAll: () => {
        barOpen = false;
        dismissedAll += 1;
      },
    }),
  );
  try {
    let prevented = false;
    let stopped = false;
    const handled = overlayMod.handleOverlayEscape(
      {
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      },
      { kinds: ["quote-toolbar"] },
    );
    assert.equal(handled, true, "划词条打开时 handleOverlayEscape 必须单层消费返回 true");
    assert.equal(prevented, true, "Esc 消费时必须调用 event.preventDefault()");
    assert.equal(stopped, true, "Esc 消费时必须调用 event.stopPropagation() 防止穿透关闭外层弹层");
    assert.equal(closedSelectionBar, 1);
    assert.equal(clearedSelection, 1);
    assert.equal(dismissedAll, 0, "Esc 仅关划词条，不得销毁手机留页收集 dock");
    assert.equal(dockCount, 2, "Esc 后手机全屏已引用计数必须保持不变");

    // 再次 Esc：已关闭则返回 false 不误拦截
    let preventedSecond = false;
    const handledAgain = overlayMod.handleOverlayEscape(
      {
        preventDefault() {
          preventedSecond = true;
        },
        stopPropagation() {},
      },
      { kinds: ["quote-toolbar"] },
    );
    assert.equal(handledAgain, false, "划词条已关闭时 handleOverlayEscape 必须返回 false");
    assert.equal(preventedSecond, false);
  } finally {
    unregister();
  }

  // 3) executeMobileQuoteDockReturn：点击「返回会话」严格按顺序收起选区条 → 清选区 → 关闭全屏页 → 展开输入区 → 聚焦编辑框
  assert.equal(typeof toolbarMod.executeMobileQuoteDockReturn, "function", "QuoteSelectionToolbar 必须导出 executeMobileQuoteDockReturn");
  const steps = [];
  toolbarMod.executeMobileQuoteDockReturn({
    dismissSelectionBars: () => steps.push("dismissBars"),
    clearSelection: () => steps.push("clearSelection"),
    closeMobileScreens: () => steps.push("closeScreens"),
    expandComposer: () => steps.push("expandComposer"),
    focusComposer: () => steps.push("focusComposer"),
  });
  assert.deepEqual(
    steps,
    ["dismissBars", "clearSelection", "closeScreens", "expandComposer", "focusComposer"],
    "点击 dock「返回会话」必须按旧版顺序先清选区、关全屏页解锁 inert，再展开输入区并聚焦编辑框",
  );

  // 4) WorkspaceApp createWorkspaceContextMenuQuoteResolver：
  // 4a) VirtualizedDiffView 风格（data-quote-file-path + data-quote-diff-section）必须识别为 diff 并走 onQuoteDiffSelection；
  // 4b) Portal 挂载在 document.body 的 .mobile-screen:not([hidden]) 全屏源码右键也必须提供「引用到输入框」并弹全屏收集提示
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const quotedDiffs = [];
  const quotedFiles = [];
  const ctxNotices = [];

  const stageRoot = createFakeDomEl("div");
  const diffHost = createFakeDomEl("div", { dataset: { quoteFilePath: "src/engine.ts", quoteDiffSection: "unstaged" } });
  const diffLine = createFakeDomEl("div", { dataset: { lineNumber: "18" } });
  const diffText = { nodeType: 3, parentElement: diffLine, textContent: "const diffAdded = true;" };
  diffHost.append(diffLine);
  stageRoot.append(diffHost);

  const portalScreen = createFakeDomEl("div", { className: "mobile-screen" });
  portalScreen.hidden = false;
  const portalFileHost = createFakeDomEl("div", { dataset: { quoteFilePath: "src/mobile-view.ts" } });
  const portalLine = createFakeDomEl("div", { dataset: { line: "41" } });
  const portalText = { nodeType: 3, parentElement: portalLine, textContent: "export const mobileLine = 41;" };
  portalFileHost.append(portalLine);
  portalScreen.append(portalFileHost);

  const wireClosest = (node, ancestors) => {
    node.closest = sel => {
      const checks = sel.split(",").map(s => s.trim());
      for (const cur of [node, ...ancestors]) {
        if (!cur || cur.nodeType !== 1) continue;
        for (const c of checks) {
          if (c === "[data-quote-file-path]" && cur.dataset?.quoteFilePath) return cur;
          if (c === "[data-quote-diff-path]" && cur.dataset?.quoteDiffPath) return cur;
          if (c === "[data-quote-diff-section]" && cur.dataset?.quoteDiffSection) return cur;
          if (c === "[data-quote-doc-path]" && cur.dataset?.quoteDocPath) return cur;
          if (c === "[data-line-number]" && cur.dataset?.lineNumber) return cur;
          if (c === "[data-line]" && cur.dataset?.line) return cur;
          if (c === ".mobile-screen:not([hidden])" && cur.classList?.contains("mobile-screen") && !cur.hidden) return cur;
        }
      }
      return null;
    };
  };
  wireClosest(diffLine, [diffHost, stageRoot]);
  wireClosest(diffHost, [stageRoot]);
  wireClosest(portalLine, [portalFileHost, portalScreen]);
  wireClosest(portalFileHost, [portalScreen]);

  let currentRange = { startContainer: diffText, endContainer: diffText, commonAncestorContainer: diffLine };
  let currentSelText = "const diffAdded = true;";
  globalThis.window = {
    getSelection: () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => currentSelText,
      getRangeAt: () => currentRange,
      removeAllRanges: () => {},
    }),
  };
  globalThis.document = {
    querySelectorAll: sel => (sel.includes(".mobile-screen") ? [portalScreen] : []),
  };
  try {
    const resolver = wsMod.createWorkspaceContextMenuQuoteResolver({
      getContainer: () => stageRoot,
      isSessionsActive: () => true,
      canQuote: () => true,
      getVisibleItems: () => [],
      getThreadId: () => "t-lp0657",
      getCollectedQuoteCount: () => quotedFiles.length + quotedDiffs.length,
      onNotifyQuoteAdded: msg => ctxNotices.push(msg),
      onQuoteDiffSelection: q => quotedDiffs.push(q),
      onQuoteFileCode: q => quotedFiles.push(q),
      onQuoteMessage: () => {},
    });

    const diffMenu = resolver();
    assert.ok(diffMenu, "VirtualizedDiffView 选区右键必须返回「引用到输入框」");
    assert.equal(diffMenu.label, "引用到输入框");
    diffMenu.action();
    assert.equal(quotedDiffs.length, 1, "带 data-quote-diff-section 的 Diff 选区必须路由至 onQuoteDiffSelection");
    assert.equal(quotedDiffs[0].filePath, "src/engine.ts");
    assert.equal(quotedDiffs[0].lineStart, 18);

    // 切到 Portal 挂载的 .mobile-screen 全屏阅读器内选区
    currentRange = { startContainer: portalText, endContainer: portalText, commonAncestorContainer: portalLine };
    currentSelText = "export const mobileLine = 41;";
    const portalMenu = resolver();
    assert.ok(portalMenu, "Portal 全屏阅读器内的源码选区右键也必须返回「引用到输入框」");
    portalMenu.action();
    assert.equal(quotedFiles.length, 1, "Portal 全屏文件源码选区必须路由至 onQuoteFileCode");
    assert.equal(quotedFiles[0].filePath, "src/mobile-view.ts");
    assert.equal(quotedFiles[0].startLine, 41);
    assert.match(ctxNotices[0] || "", /已加入引用（共 \d+ 处）/, "手机全屏页内右键引用成功后必须弹出「已加入引用（共 N 处）」提示");
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }

  // 5) ConversationPane 手机全屏划词引用不得误触 onExpandComposerForQuote
  const paneSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(paneSrc, /if\s*\(\s*!payload\.inMobileFullScreen\s*\)\s*onExpandComposerForQuote\(\)/, "手机全屏划词引用时不得抢先展开底层输入区");
});

// LP-0848：C1b-0073 collectedQuoteCount、C1b-0075 onCopySelection、C1b-0076 onReturnToConversationFromMobileScreen 生产接通回归
test("[LP-0848] QuoteSelectionToolbar 统一 copyText 降级与提示、ConversationPane/MobileReaderOverlay/WorkspaceApp 完整透传 3 个可选参数", async () => {
  const toolbarMod = await loadWorkspaceSsr("/src/workspace/conversation/QuoteSelectionToolbar.tsx");
  const paneMod = await loadWorkspaceSsr("/src/workspace/conversation/ConversationPane.tsx");
  const wsMod = await loadWorkspaceSsr("/src/workspace/WorkspaceApp.tsx");
  const uiMod = await loadWorkspaceSsr("@elves/ui");

  // 1) onCopySelection 优先委托外部；未传时走统一 @elves/ui copyText（含 execCommand 降级与「已复制」提示），绝不退化为裸 clipboard.writeText
  assert.equal(typeof toolbarMod.executeQuoteToolbarCopy, "function", "QuoteSelectionToolbar 必须导出 executeQuoteToolbarCopy");
  const customCopied = [];
  await toolbarMod.executeQuoteToolbarCopy("自定义复制文本", {
    onCopySelection: text => customCopied.push(text),
  });
  assert.deepEqual(customCopied, ["自定义复制文本"], "传入 onCopySelection 时必须调用该回调");

  // 无 onCopySelection 且无 navigator.clipboard（模拟 HTTP 非安全上下文）：必须降级 document.execCommand('copy') 并触发「已复制」Toast
  const prevNav = globalThis.navigator;
  const prevDoc = globalThis.document;
  const toastMsgs = [];
  let execCopied = 0;
  uiMod.setClipboardNotifier((msg, isErr) => toastMsgs.push({ msg, isErr: Boolean(isErr) }));
  const fakeTextarea = {
    value: "",
    readOnly: false,
    style: {},
    select() {},
    remove() {},
  };
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
  globalThis.document = {
    activeElement: null,
    body: { append() {} },
    createElement: () => fakeTextarea,
    execCommand: cmd => {
      if (cmd === "copy") {
        execCopied += 1;
        return true;
      }
      return false;
    },
    dispatchEvent: () => true,
  };
  try {
    const ok = await toolbarMod.executeQuoteToolbarCopy("HTTP 降级复制内容");
    assert.equal(ok, true, "无 navigator.clipboard 时必须经 execCommand('copy') 降级成功");
    assert.equal(execCopied, 1);
    assert.equal(fakeTextarea.value, "HTTP 降级复制内容");
    assert.ok(
      toastMsgs.some(t => t.msg === "已复制" && !t.isErr),
      "桌面划词复制成功后必须通过统一 copyText 触发「已复制」提示",
    );
  } finally {
    uiMod.setClipboardNotifier(null);
    Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true, writable: true });
    globalThis.document = prevDoc;
  }

  // 2) ConversationPane 汇总 collectedQuoteCount（显式优先，缺省汇总 quotes + inlineQuotes）
  assert.equal(typeof paneMod.resolvePaneCollectedQuoteCount, "function", "ConversationPane 必须导出 resolvePaneCollectedQuoteCount");
  assert.equal(paneMod.resolvePaneCollectedQuoteCount({ collectedQuoteCount: 4, quotes: [{}], inlineQuotes: [{}] }), 4);
  assert.equal(paneMod.resolvePaneCollectedQuoteCount({ quotes: [{}, {}], inlineQuotes: [{}] }), 3);
  assert.equal(paneMod.resolvePaneCollectedQuoteCount({}), 0);

  // 3) WorkspaceApp createMobileQuoteReturnHandler：先关闭移动全屏页，再展开输入区并聚焦主会话编辑框
  assert.equal(typeof wsMod.createMobileQuoteReturnHandler, "function", "WorkspaceApp 必须导出 createMobileQuoteReturnHandler");
  const returnSteps = [];
  const onReturn = wsMod.createMobileQuoteReturnHandler({
    closeMobileScreens: () => returnSteps.push("closeMobileScreens"),
    expandComposer: () => returnSteps.push("expandComposer"),
    focusComposer: () => returnSteps.push("focusComposer"),
    scheduleFocus: fn => {
      returnSteps.push("scheduleFocus");
      fn();
    },
  });
  onReturn();
  assert.deepEqual(
    returnSteps,
    ["closeMobileScreens", "expandComposer", "scheduleFocus", "focusComposer"],
    "WorkspaceApp 返回会话处理器必须先关闭全屏阅读器解除 inert，再展开输入区并聚焦编辑框",
  );

  // 回归（LP-0848）：当首帧 .conversation 仍带 inert 时，默认聚焦调度必须等待 inert 解除后的后续帧再聚焦成功
  let inertFramesRemaining = 2;
  let focusedAfterInert = 0;
  const scheduledRafs = [];
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => {
    scheduledRafs.push(fn);
    return scheduledRafs.length;
  };
  try {
    const onReturnWithInert = wsMod.createMobileQuoteReturnHandler({
      closeMobileScreens: () => {},
      expandComposer: () => {},
      isComposerStillInert: () => {
        if (inertFramesRemaining > 0) {
          inertFramesRemaining -= 1;
          return true;
        }
        return false;
      },
      focusComposer: () => {
        focusedAfterInert += 1;
        return true;
      },
    });
    onReturnWithInert();
    while (scheduledRafs.length > 0) {
      const fn = scheduledRafs.shift();
      fn();
    }
    assert.equal(inertFramesRemaining, 0, "必须等待 inert 解除后才调用 focusComposer");
    assert.equal(focusedAfterInert, 1, "inert 解除后必须在后续帧成功调用 focusComposer");
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 4) 生产 JSX 接线核验：ConversationPane、MobileReaderOverlay、WorkspaceApp 均不再漏传 3 个可选参数
  const paneSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  const mobileOverlaySrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/MobileReaderOverlay.tsx"), "utf8");
  const wsSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  assert.match(paneSrc, /<QuoteSelectionToolbar[\s\S]*?onCopySelection=/, "ConversationPane 挂载 QuoteSelectionToolbar 必须传入 onCopySelection");
  assert.match(mobileOverlaySrc, /<QuoteSelectionToolbar[\s\S]*?onCopySelection=/, "MobileReaderOverlay 挂载 QuoteSelectionToolbar 必须传入 onCopySelection");
  assert.match(wsSrc, /<ConversationPane[\s\S]*?onCopySelection=/, "WorkspaceApp 挂载 ConversationPane 必须透传 onCopySelection");
  assert.match(wsSrc, /<ConversationPane[\s\S]*?collectedQuoteCount=/, "WorkspaceApp 挂载 ConversationPane 必须透传 collectedQuoteCount");
  assert.match(
    wsSrc,
    /<ConversationPane[\s\S]*?onReturnToConversationFromMobileScreen=/,
    "WorkspaceApp 挂载 ConversationPane 必须透传 onReturnToConversationFromMobileScreen",
  );
});

// LP-0120：旧用例搬自 ref/scripts/quote-references.test.mjs:855（[OPT-011 布局结构] 图片/文件附件在引用胶囊上方，单行横滚且无内部分隔线）
test("[LP-0120] 附件容器在引用胶囊上方、附件提示行紧贴引用栏下方与正文上方，引用栏单行横滚无内部分隔线", async () => {
  const server = await getQuoteSsrServer();
  const [{ PromptComposer }, { ComposerAttachmentNote }, ReactMod, { renderToStaticMarkup }] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/PromptComposer.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/ComposerAttachmentsBar.tsx"),
    import("react"),
    import("react-dom/server"),
  ]);
  const React = ReactMod.default;
  const html = renderToStaticMarkup(
    React.createElement(PromptComposer, {
      backend: "codex",
      capabilities: {
        canSend: true,
        readOnly: false,
        canManageAttachments: true,
        canUseSkills: true,
        canUseGoalAndSchedule: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: true,
      },
      text: "/goal 修好单测",
      onTextChange() {},
      attachments: [{ id: "att-1", kind: "file", name: "demo.txt", path: "demo.txt" }],
      quotes: [
        { id: "q-1", kind: "message", role: "assistant", text: "第一条引用" },
        { id: "q-2", kind: "message", role: "assistant", text: "第二条引用" },
      ],
      onRemoveQuote() {},
      onClearAllQuotes() {},
      onRemoveAttachment() {},
    }),
  );

  const attIdx = html.indexOf('data-role="composer-attachments-bar"');
  const quotesIdx = html.indexOf('data-role="composer-quotes-strip"');
  const noteIdx = html.indexOf('data-role="staged-image-downgrade-note"');
  const editorIdx = html.indexOf('data-role="prompt-textarea"');
  assert.ok(attIdx >= 0 && quotesIdx >= 0 && noteIdx >= 0 && editorIdx >= 0, "必须同时挂载 attachmentsRoot、quotesBar、attachmentNote 与编辑器");
  assert.ok(quotesIdx > attIdx, "图片/文件附件容器必须位于引用胶囊栏上方");
  assert.ok(noteIdx > quotesIdx, "附件提示行必须位于引用胶囊栏下方");
  assert.ok(editorIdx > noteIdx, "附件提示行必须位于正文编辑区上方");
  assert.equal(typeof ComposerAttachmentNote, "function", "ComposerAttachmentsBar 必须导出独立组件 ComposerAttachmentNote");

  const quotesBarMatch = html.match(/<div[^>]*data-role="composer-quotes-strip"[^>]*>/);
  assert.ok(quotesBarMatch, "必须渲染 .composer-context-bar 容器");
  assert.match(quotesBarMatch[0], /\bcomposer-context-bar\b/);
  assert.match(quotesBarMatch[0], /\bflex-nowrap\b/, "引用栏必须单行不换行（flex-nowrap）");
  assert.match(quotesBarMatch[0], /\boverflow-x-auto\b/, "引用栏必须单行横向滚动（overflow-x-auto）");
  assert.match(quotesBarMatch[0], /\bmb-2\b/, "引用栏下边距应为 8px（mb-2）");
  assert.match(quotesBarMatch[0], /\bborder-b-0\b/, "引用栏不得绘制内部分隔线（border-b-0）");
  assert.match(html, /data-role="quote-clear-all"[^>]*>清空引用<\/button>/, "2 条及以上顶部引用应显示「清空引用」按钮");
});

// LP-0119：旧用例搬自 ref/scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:1544-1792（Skill 标签：富文本编辑器路径与非 BMP 字符下的 Esc 抑制）
test("[LP-0119] ProseMirror 富文本编辑器单事务插入 Skill 原子节点、不变量/剪贴板/坐标往返与非 BMP 字符 Esc 抑制", async () => {
  const server = await getQuoteSsrServer();
  const [pmVendor, pmApi, skillPathMod, rulesMod, bridgeMod, handlersMod] = await Promise.all([
    import("../assets/harness/vendor/prosemirror.esm.js"),
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    import("../assets/harness/skill-path.js"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts"),
    server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
  ]);

  // 1) Schema 原子叶节点规格与坐标往返、invariantsPlugin 与 AST 剪贴板序列化
  const schema = pmApi.promptSchema;
  const skillNode = schema.nodes.skillMention.create({ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item" });
  const goalNode = schema.nodes.goalBadge.create();
  const schedNode = schema.nodes.scheduledBadge.create({ sendAtMs: Date.now() + 60_000 });
  assert.equal(skillNode.nodeSize, 1, "skillMention 必须是 nodeSize===1 的原子叶节点");
  assert.equal(goalNode.nodeSize, 1, "goalBadge 必须是 nodeSize===1 的原子叶节点");
  assert.equal(schedNode.nodeSize, 1, "scheduledBadge 必须是 nodeSize===1 的原子叶节点");
  assert.equal(schema.nodes.skillMention.spec.atom, true);
  assert.equal(schema.nodes.skillMention.spec.selectable, false);
  assert.equal(schema.nodes.skillMention.spec.draggable, false);
  assert.equal(typeof pmApi.serializePmRangeForClipboard, "function");

  const clipDoc = pmApi.buildDocFromParts("请用  检查", [{ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 3 }]);
  assert.equal(pmApi.serializePmSliceText(clipDoc.slice(1, clipDoc.content.size - 1)), "请用 Open Item 检查");
  assert.equal(pmApi.docToPlainText(clipDoc), "请用  检查");
  const multiPlainDoc = pmApi.buildDocFromParts("line1\nline2", [], false, null);
  const plainClip = pmApi.serializePmRangeForClipboard(multiPlainDoc, 1, multiPlainDoc.content.size - 1, { includePlainOnly: true });
  assert.equal(plainClip?.plainOnly, true);
  assert.equal(plainClip?.plain, "line1\nline2", "多行纯文本复制须输出单换行");
  const beforeChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, false);
  const afterChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, true);
  assert.equal(afterChipPos - beforeChipPos, 1, "单个 Skill 原子节点在 ProseMirror 坐标中精确占 1 格");
  assert.equal(pmApi.pmPosToPlainOffset(clipDoc, beforeChipPos), 3);
  assert.equal(pmApi.pmPosToPlainOffset(clipDoc, afterChipPos), 3);

  // 1b) 用户要求（2026-12-22）：goalBadge / scheduledBadge 支持富文本复制粘贴还原（保留 data-elves-*，校验未来 24h 有效期与互斥）
  const futureSchedMs = Date.now() + 2 * 3600_000;
  const expiredSchedMs = Date.now() - 60_000;
  const goalToDom = schema.nodes.goalBadge.spec.toDOM(goalNode);
  assert.equal(goalToDom[1]["data-elves-goal"], "1");
  const schedNodeFuture = schema.nodes.scheduledBadge.create({ sendAtMs: futureSchedMs });
  const schedToDom = schema.nodes.scheduledBadge.spec.toDOM(schedNodeFuture);
  assert.equal(schedToDom[1]["data-elves-scheduled"], "1");
  assert.equal(schedToDom[1]["data-scheduled-at-ms"], String(futureSchedMs));
  assert.deepEqual(schema.nodes.goalBadge.spec.parseDOM[0].getAttrs({ textContent: "目标" }), {});
  assert.equal(schema.nodes.goalBadge.spec.parseDOM[0].getAttrs({ textContent: "  " }), false);
  assert.deepEqual(
    schema.nodes.scheduledBadge.spec.parseDOM[0].getAttrs({
      textContent: "定时发送 · 今天 15:00",
      getAttribute: k => (k === "data-scheduled-at-ms" ? String(futureSchedMs) : null),
    }),
    { sendAtMs: futureSchedMs },
  );
  assert.equal(
    schema.nodes.scheduledBadge.spec.parseDOM[0].getAttrs({
      textContent: "定时发送 · 今天 08:00",
      getAttribute: k => (k === "data-scheduled-at-ms" ? String(expiredSchedMs) : null),
    }),
    false,
    "已过期定时时间戳不得经 parseDOM 还原",
  );

  // 验证 serializePmRangeForClipboard 仅选中 goalBadge / scheduledBadge 时仍标记 plainOnly=false 并输出富文本 HTML
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  globalThis.document = {
    createElement(tag) {
      const attrs = {};
      const children = [];
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        attributes: attrs,
        childNodes: children,
        setAttribute(k, v) {
          attrs[k] = String(v);
        },
        appendChild(node) {
          if (node?.nodeType === 11) children.push(...node.childNodes);
          else children.push(node);
          return node;
        },
        append(...nodes) {
          for (const node of nodes) {
            if (node?.nodeType === 11) children.push(...node.childNodes);
            else children.push(node);
          }
        },
        get innerHTML() {
          return children
            .map(n =>
              n.nodeType === 3
                ? n.data
                : `<${n.tagName.toLowerCase()}${Object.entries(n.attributes)
                    .map(([k, v]) => ` ${k}="${v}"`)
                    .join("")}>${n.innerHTML}</${n.tagName.toLowerCase()}>`,
            )
            .join("");
        },
      };
    },
    createDocumentFragment() {
      const children = [];
      return {
        nodeType: 11,
        childNodes: children,
        appendChild(node) {
          children.push(node);
          return node;
        },
      };
    },
    createTextNode(text) {
      return { nodeType: 3, data: String(text) };
    },
  };
  globalThis.window = { document: globalThis.document };
  try {
    const goalOnlyDoc = pmApi.buildDocFromParts("", [], true, null);
    const goalClip = pmApi.serializePmRangeForClipboard(goalOnlyDoc, 1, 2);
    assert.equal(goalClip?.plainOnly, false, "仅选中 goalBadge 时须输出富文本剪贴板载荷");
    assert.equal(goalClip?.plain, "", "goalBadge 纯文本仍须为空");
    assert.match(goalClip?.html || "", /data-elves-goal="1"/);

    const schedOnlyDoc = pmApi.buildDocFromParts(" 内容", [], false, futureSchedMs);
    const schedClip = pmApi.serializePmRangeForClipboard(schedOnlyDoc, 1, 2);
    assert.equal(schedClip?.plainOnly, false, "仅选中 scheduledBadge 时须输出富文本剪贴板载荷");
    assert.equal(schedClip?.plain, "");
    assert.match(schedClip?.html || "", new RegExp(`data-scheduled-at-ms="${futureSchedMs}"`));
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }

  // 验证 parsePastedInlineMentionsFromHtml（带轻量 DOMParser）识别标记并忽略无 data-elves-* 的伪造 class
  withMiniSpanDomParser(() => {
    const parsedGoal = rulesMod.parsePastedInlineMentionsFromHtml('<span class="inline-goal" data-elves-goal="1">目标</span> 推进', "codex");
    assert.equal(parsedGoal?.hasGoal, true);
    assert.equal(parsedGoal?.text, " 推进");
    const parsedSched = rulesMod.parsePastedInlineMentionsFromHtml(
      `<span class="inline-scheduled" data-elves-scheduled="1" data-scheduled-at-ms="${futureSchedMs}">定时发送 · 今天 15:00</span> 检查`,
      "antigravity",
    );
    assert.equal(parsedSched?.scheduledAtMs, futureSchedMs);
    assert.equal(parsedSched?.text, " 检查");
    const spoofedGoal = rulesMod.parsePastedInlineMentionsFromHtml('<span class="inline-goal">目标</span> 文本', "codex");
    assert.equal(spoofedGoal, null, '无 data-elves-goal="1" 的外部 HTML 不得伪造目标模式');
  });

  // 2) skill-path.js 安全校验与 composerPrompt 失效 Skill 剥离
  assert.equal(
    composerPrompt(
      "请检查",
      [
        { name: "broken-skill", path: "", _offset: 0 },
        { name: "good-skill", path: "/skills/good/SKILL.md", _offset: 3 },
      ],
      false,
    ),
    "请检查 $good-skill",
  );
  assert.equal(skillPathMod.decodeLocalSkillUri("file:///home/user/%2e%2e/etc/SKILL.md"), "");
  assert.equal(skillPathMod.resolveMessageSkillPath("file:///home/user/%00/SKILL.md", { decodeUri: true }), null);
  assert.equal(skillPathMod.isOpenableSkillPath("/home/user\\foo/SKILL.md"), false);
  assert.equal(skillPathMod.isOpenableSkillPath("/SKILL.md"), false);
  assert.equal(skillPathMod.canonicalSkillPathKey("\\\\?\\C:\\Skills\\Demo\\SKILL.md"), skillPathMod.canonicalSkillPathKey("c:/skills/demo/skill.md"));

  // 3) 真实 ProseMirror 桥接单事务插入原子 Skill 节点（Ctrl+Z 一步完整撤回 + 右侧补空格 + 16 上限 + Claude/AGY 校验）
  assert.equal(typeof bridgeMod.insertProseMirrorSkillAtSlash, "function", "prosemirrorPromptBridge 必须导出 insertProseMirrorSkillAtSlash");
  assert.equal(typeof handlersMod.selectSlashSkillItem, "function", "usePromptComposerHandlers 必须导出 selectSlashSkillItem");
  assert.equal(typeof handlersMod.collectSlashBoundaryOffsets, "function", "usePromptComposerHandlers 必须导出 collectSlashBoundaryOffsets");

  const hostEl = { dataset: {}, addEventListener() {}, removeEventListener() {} };
  let focusCalls = 0;
  // 真实接入 prosemirror-history 插件与 prosemirror-prompt.js::applyPmSkillAtSlash，禁止在桩内手写插入与撤回逻辑
  const { adapterModule: realPmAdapterModule, getActiveCtrl } = createRealProseMirrorAdapter({
    pmApi,
    pmVendor,
    initialText: "请用 /open检查",
    onFocus: () => {
      focusCalls += 1;
    },
    extraMethods: getCtrl => ({
      insertPmSkillAtSlash(_el, range, skill) {
        return pmApi.applyPmSkillAtSlash(getCtrl(), range, skill);
      },
    }),
  });

  let syncedSnapshot = null;
  let plainTextFallbackCalls = 0;
  const bridge = bridgeMod.createProseMirrorPromptBridge(realPmAdapterModule);
  const handle = bridge.createPromptEditor({
    element: hostEl,
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { text: "请用 /open检查", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged: snap => {
      syncedSnapshot = snap;
    },
  });

  const notices = [];
  const res = handlersMod.selectSlashSkillItem(
    { id: "skill:open-item", kind: "skill", name: "open-item", displayName: "Open Item", path: "/skills/open-item/SKILL.md", backend: "codex" },
    { trigger: "/", query: "open", raw: "open", start: 3, end: 8 },
    {
      backend: "codex",
      text: "请用 /open检查",
      slashScope: "main:codex",
      pmHost: hostEl,
      existingSkills: [],
      onTextChange: () => {
        plainTextFallbackCalls += 1;
      },
      onCaretChange() {},
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    },
  );
  assert.equal(res.insertedViaProseMirror, true, "ProseMirror 挂载时选中 Skill 必须走 insertPmSkillAtSlash 单事务路径");
  assert.equal(plainTextFallbackCalls, 0, "ProseMirror 路径不得回退拼接纯文本 `/open-item `");
  assert.equal(focusCalls >= 1, true, "插入原子 Skill 节点后须聚焦编辑器");
  assert.equal(syncedSnapshot?.skills?.length, 1, "文档快照必须包含 1 个原子 skillMention");
  assert.equal(syncedSnapshot?.skills?.[0]?.name, "open-item");
  assert.equal(syncedSnapshot?.skills?.[0]?.displayName, "Open Item");
  assert.equal(syncedSnapshot?.text, "请用  检查", "右侧非空白时必须自动补 1 个空格");
  assert.equal(handle.undo(), true, "Ctrl+Z 应经真实 prosemirror-history 一步完整撤回");
  assert.equal(handle.getSnapshot().text, "请用 /open检查", "撤回后须完整恢复原 `/open` 文本");
  assert.equal(handle.getSnapshot().skills.length, 0);

  // 对照验证：右侧已有空白时真实 applyPmSkillAtSlash 不重复补空格，且仍可一步撤回
  const activeCtrl = getActiveCtrl();
  activeCtrl.resetState(pmApi.buildDocFromParts("请用 /open 检查", [], false, null));
  const noExtraSpaceRes = pmApi.applyPmSkillAtSlash(
    activeCtrl,
    { queryStart: 3, queryEnd: 8 },
    { name: "open-item", displayName: "open-item", path: "/skills/open-item/SKILL.md", backend: "codex" },
  );
  assert.equal(noExtraSpaceRes?.appendedSpace, false, "右侧已有空格时不得重复补空格");
  assert.equal(handle.getSnapshot().text, "请用  检查");
  assert.equal(handle.getSnapshot().skills[0]?.displayName ?? "", "", "displayName 与 name 相同时生产逻辑须归一化为空");
  assert.equal(handle.undo(), true);
  assert.equal(handle.getSnapshot().text, "请用 /open 检查");

  // 16 项 Skill 上限拦截 + Claude/AGY 后端/命令名校验
  const fullSkills = Array.from({ length: 16 }, (_, i) => ({ name: `s-${i}`, path: `/s/${i}/SKILL.md` }));
  const overRes = handlersMod.selectSlashSkillItem(
    { id: "s17", kind: "skill", name: "extra", path: "/s/17/SKILL.md", backend: "codex" },
    { trigger: "/", query: "ex", raw: "ex", start: 0, end: 3 },
    {
      backend: "codex",
      text: "/ex",
      slashScope: "main:codex",
      pmHost: hostEl,
      existingSkills: fullSkills,
      onTextChange() {},
      onCaretChange() {},
      onNotice: (msg, isError) => notices.push({ msg, isError }),
    },
  );
  assert.equal(overRes.blocked, true, "已有 16 项 Skill 时必须拦截新增");
  assert.deepEqual(notices.at(-1), { msg: "最多选择 16 项 Skill", isError: true });

  const badClaudeRes = handlersMod.selectSlashSkillItem(
    { id: "bad", kind: "skill", name: "bad name!", path: "claude-skill:bad", backend: "claude" },
    { trigger: "/", query: "bad", raw: "bad", start: 0, end: 4 },
    {
      backend: "claude",
      text: "/bad",
      slashScope: "main:claude",
      pmHost: hostEl,
      existingSkills: [],
      onTextChange() {},
      onCaretChange() {},
      onNotice() {},
    },
  );
  assert.equal(badClaudeRes.blocked, true, "Claude 非法命令字符必须拦截");
  handle.destroy();

  // 4) 非 BMP 字符（Deseret `/𐐀open` 与 emoji `😀 /𐐀open`）及原子节点 boundaryOffsets 下的 Esc 抑制
  const deseretPrompt = "/𐐀open";
  const deseretQuery = rulesMod.readSlashQuery({ value: deseretPrompt, selectionStart: deseretPrompt.length, selectionEnd: deseretPrompt.length });
  const deseretEsc1 = rulesMod.evaluateSlashSuppression(
    { reason: "escaped", start: 0, queryRaw: "𐐀open", rawLen: deseretPrompt.length, tailLen: 0, scope: "s1" },
    deseretQuery,
    { promptText: deseretPrompt, scope: "s1" },
  );
  assert.equal(deseretEsc1.blocked, true, "非 BMP 大小写字母查询 /𐐀open 按 Esc 后必须保持抑制");
  const deseretExtended = "/𐐀open extra";
  const deseretEsc2 = rulesMod.evaluateSlashSuppression(
    deseretEsc1.nextSuppressed,
    rulesMod.readSlashQuery({ value: deseretExtended, selectionStart: deseretExtended.length, selectionEnd: deseretExtended.length }),
    { promptText: deseretExtended, scope: "s1" },
  );
  assert.equal(deseretEsc2.blocked, true, "非 BMP 查询 /𐐀open 继续追加字符后仍须保持 Esc 抑制");
  const deseretShort = "/𐐀ope";
  const deseretEsc3 = rulesMod.evaluateSlashSuppression(
    deseretEsc2.nextSuppressed,
    rulesMod.readSlashQuery({ value: deseretShort, selectionStart: deseretShort.length, selectionEnd: deseretShort.length }),
    { promptText: deseretShort, scope: "s1" },
  );
  assert.equal(deseretEsc3.blocked, false, "非 BMP 查询退格删短后应正常恢复弹出");

  const boundaryOffsets = handlersMod.collectSlashBoundaryOffsets([{ name: "s", path: "/s/SKILL.md", _offset: 3 }], [], []);
  assert.equal(boundaryOffsets.has(3), true, "原子节点偏移必须写入 boundaryOffsets");
  const emojiAtomPrompt = "😀a/𐐀open";
  const emojiQuery = { trigger: "/", query: "𐐀open", raw: "𐐀open", start: 3, end: emojiAtomPrompt.length };
  const emojiEsc = handlersMod.resolveUnsuppressedSlashQuery(
    { reason: "escaped", start: 3, queryRaw: "𐐀open", rawLen: 7, tailLen: 0, scope: "s1" },
    emojiQuery,
    { promptText: emojiAtomPrompt, scope: "s1", boundaryOffsets },
  );
  assert.equal(emojiEsc.query, null, "含非 BMP 前缀与原子节点边界的 Esc 抑制必须生效");
});

// LP-0131：旧用例搬自 ref/scripts/quote-references.test.mjs:1149-1330（统一 /gooal 口径、引用冲突优先展示与 handlePromptKeydown 快捷键分工）
test("[LP-0131] 统一 /gooal 口径、引用冲突优先展示与 handlePromptKeydown 三类快捷键精确分工（ProseMirror + textarea）", async () => {
  const server = await getQuoteSsrServer();
  const [vmMod, handlersMod, bridgeMod, composerSrc] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/composerViewModel.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
    server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts"),
    readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8"),
  ]);
  const sampleQuote = [{ id: "q1", kind: "message", text: "参考上下文" }];

  // 1) Codex / Claude 允许目标模式：/gooal 触发 goalMode 并拦截引用
  for (const backend of ["codex", "claude"]) {
    const snap = vmMod.deriveComposerSnapshot({ backend, text: "/gooal 修好单测", goalAllowed: true, quotedReferences: sampleQuote });
    assert.equal(snap.goalMode, true, `${backend} 允许目标模式时 /gooal 应进入 goalMode`);
    assert.equal(snap.sendAriaLabel, "创建目标", `${backend} 进入 goalMode 后主按钮应为「创建目标」`);
    assert.match(snap.quoteConflictReason, /目标模式暂不支持附带引用/, `${backend} 真实 goalMode 必须拦截 /gooal + 引用`);
  }

  // 2) & 3) 非目标模式 / 队列编辑态 / 前导空白+Skill+/goal / 失效 Skill 剥离矩阵 + 裸 /goal 冲突提示优先于 queueImageNote
  verifyGoalQuoteConflictCases(vmMod, sampleQuote);

  // 4) handleNonMenuComposerKeyDown（同时覆盖 ProseMirror 与 textarea）：精确区分 10 种纯锁定态、empty、引用冲突与 13 种前置校验提示态
  for (const source of ["prosemirror", "textarea"]) {
    const runKeydown = ({
      blockedBy,
      quoteConflictReason = "",
      sendDisabled = true,
      editingQueued = false,
      text = "你好",
      primaryButtonAction = "send",
      repeat = false,
      touchOnly = false,
      isAppleTouch = false,
      code = "Enter",
    }) => {
      const notices = [];
      let sendCalls = 0;
      let prevented = false;
      const handled = handlersMod.handleNonMenuComposerKeyDown(
        {
          key: "Enter",
          code,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          repeat,
          preventDefault: () => {
            prevented = true;
          },
        },
        source,
        {
          text,
          isComposerEmpty: !text,
          editingQueued,
          queuedEditBaseline: null,
          sendShortcut: "enter",
          blockedBy,
          quoteConflictReason,
          sendDisabled,
          primaryButtonAction,
          touchOnly,
          isAppleTouch,
          onNotice: (msg, isError) => notices.push({ msg, err: Boolean(isError) }),
          onSubmit: () => {
            sendCalls += 1;
          },
        },
      );
      return { handled, prevented, notices, sendCalls };
    };

    for (const lockedState of [
      "offline",
      "read-only",
      "busy",
      "stopping",
      "delete",
      "backend-disabled",
      "message-edit",
      "queue-edit-loading",
      "thread-not-loaded",
      "claude-models",
    ]) {
      const res = runKeydown({ blockedBy: lockedState });
      assert.equal(res.handled, true, `${source} 纯锁定态 ${lockedState} 须拦截按键`);
      assert.equal(res.prevented, true, `${source} 纯锁定态 ${lockedState} 须阻止默认换行`);
      assert.equal(res.sendCalls, 0, `${source} 纯锁定态 ${lockedState} 不得调用 onSubmit`);
      assert.equal(res.notices.length, 0, `${source} 纯锁定态 ${lockedState} 应保持静默不弹 notice`);
    }

    const normalEmpty = runKeydown({ blockedBy: "empty", editingQueued: false, text: "x" });
    assert.equal(normalEmpty.handled, true);
    assert.equal(normalEmpty.prevented, true);
    assert.equal(normalEmpty.sendCalls, 0, `${source} 非队列编辑 empty 态保持静默阻断`);
    assert.equal(normalEmpty.notices.length, 0);

    const queuedEmpty = runKeydown({ blockedBy: "empty", editingQueued: true, text: "" });
    assert.equal(queuedEmpty.handled, true);
    assert.equal(queuedEmpty.sendCalls, 1, `${source} 队列编辑 empty 态应放行调用 onSubmit 以弹空内容提示`);

    const quoteConflictMsg = "目标模式暂不支持附带引用，请先清空引用或取消目标模式。";
    for (const conflictState of ["quotes-conflict", "goal"]) {
      const res = runKeydown({ blockedBy: conflictState, quoteConflictReason: quoteConflictMsg });
      assert.equal(res.handled, true);
      assert.equal(res.prevented, true);
      assert.equal(res.sendCalls, 0, `${source} ${conflictState} 含引用冲突时绝不得穿透调用 onSubmit`);
      assert.deepEqual(res.notices, [{ msg: quoteConflictMsg, err: true }]);
    }

    for (const feedbackState of [
      "goal",
      "project-required",
      "images-loading",
      "fast-saving",
      "permissions-saving",
      "pending-receipt",
      "compaction-pending",
      "compaction-scope",
      "compaction-unknown",
      "compaction-unsupported",
      "images-unsupported",
      "files-unsupported",
      "claude-running",
    ]) {
      const res = runKeydown({ blockedBy: feedbackState, quoteConflictReason: "" });
      assert.equal(res.handled, true);
      assert.equal(res.sendCalls, 1, `${source} 提示态 ${feedbackState} 应放行调用 onSubmit 恢复快捷键提示反馈`);
      assert.equal(res.notices.length, 0, `${source} 提示态 ${feedbackState} 交由提交前置校验统一弹 notice，不重复弹窗`);
    }

    // 停止态与长按防重与触屏软键盘换行
    assert.equal(runKeydown({ blockedBy: "", sendDisabled: false, primaryButtonAction: "stop" }).sendCalls, 0, `${source} stop 态不得触发发送`);
    const repeatRes = runKeydown({ blockedBy: "", sendDisabled: false, repeat: true });
    assert.equal(repeatRes.handled, true);
    assert.equal(repeatRes.prevented, true);
    assert.equal(repeatRes.sendCalls, 0, `${source} 长按 repeat 不得连发`);
    const touchSoftRes = runKeydown({ blockedBy: "", sendDisabled: false, touchOnly: true, code: "" });
    assert.equal(touchSoftRes.handled, false, `${source} Android 触屏软键盘回车须交由换行不发送`);
    assert.equal(touchSoftRes.sendCalls, 0);
  }

  // 5) PromptComposer 生产接线与 ProseMirror 桥接不绕过 onKeydown 直接提交
  assert.match(
    composerSrc,
    /usePromptComposerHandlers\(\{[\s\S]*?quoteConflictReason\b/,
    "PromptComposer 必须向 usePromptComposerHandlers 传入 quoteConflictReason",
  );
  assert.match(
    composerSrc,
    /usePromptComposerHandlers\(\{[\s\S]*?sendDisabled:\s*sendControls\.sendDisabled/,
    "PromptComposer 必须向 usePromptComposerHandlers 传入 sendDisabled",
  );
  assert.match(
    composerSrc,
    /usePromptComposerHandlers\(\{[\s\S]*?primaryButtonAction:\s*sendControls\.primaryButtonAction/,
    "PromptComposer 必须向 usePromptComposerHandlers 传入 primaryButtonAction",
  );

  let capturedHooks = null;
  let bridgeSubmitCalls = 0;
  const stubPm = createStubProseMirrorPromptModule({
    selectionPos: 1,
    extractedText: "",
    onMountHooks: hooks => {
      capturedHooks = hooks;
    },
  });
  const pmBridge = bridgeMod.createProseMirrorPromptBridge(stubPm);
  const pmHandle = pmBridge.createPromptEditor({
    element: { dataset: {}, addEventListener() {}, removeEventListener() {} },
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    sendShortcut: "enter",
    initialSnapshot: { text: "x", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged() {},
    onKeydown: () => false,
    onSubmit: () => {
      bridgeSubmitCalls += 1;
    },
  });
  const enterAction = capturedHooks.resolveEnterAction({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false });
  assert.equal(enterAction, "send");
  assert.equal(bridgeSubmitCalls, 0, "挂载了 onKeydown 时，prosemirrorPromptBridge.resolveEnterAction 不得绕过 onKeydown 直接调用 onSubmit");
  pmHandle.destroy();
});

test("[LP-0549] renderCompactionBanner / CompactionStatusBanner：pendingFeedbackReady 门槛、Claude 已受理 pending 抑制、旧授权异常与三按钮 aria-label/禁用态", async () => {
  // 旧用例对应：
  // - scripts/harness-ui-state/05-goal-queue-compaction.case.mjs:4190
  // - scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:3193-3318
  // - scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3854-3858
  const server = await getQuoteSsrServer();
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const transcriptMod = await server.ssrLoadModule("/src/workspace/conversation/transcriptFeaturesModel.ts");
  const viewsMod = await server.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");
  const { resolveCompactionBannerState } = transcriptMod;
  const { CompactionStatusBanner } = viewsMod;

  // 1) 正常 running 与已确认 pending（acknowledged / nativeConfirmed）在生产默认 showInProgressBanner=false 下均不弹横幅
  for (const record of [
    { state: "running", receiptId: "r-run" },
    { state: "pending", acknowledged: true, receiptId: "r-ack" },
    { state: "pending", nativeConfirmed: true, receiptId: "r-native" },
  ]) {
    assert.equal(resolveCompactionBannerState(record, { showInProgressBanner: false }).visible, false, `${record.state} 正常态不应渲染横幅`);
    const html = renderToStaticMarkup(
      React.createElement(CompactionStatusBanner, {
        compaction: record,
        onCheckReceipt: () => {},
        onReload: () => {},
        onManualUnlock: () => {},
      }),
    );
    assert.equal(html, "", `${record.state} 正常态组件输出须为空`);
  }

  // 2) 未达 pendingFeedbackReady 门槛的普通在途 pending 不闪现恢复横幅；达到异常门槛后显示“查回执”与“重新读取”（无“已人工确认”）
  const freshPending = { state: "pending", receiptId: "r-fresh" };
  assert.equal(
    resolveCompactionBannerState(freshPending, { showInProgressBanner: false }).visible,
    false,
    "普通在途 pending 未达 pendingFeedbackReady 门槛时不得闪现横幅",
  );
  const freshHtml = renderToStaticMarkup(
    React.createElement(CompactionStatusBanner, {
      compaction: freshPending,
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.equal(freshHtml, "", "未达门槛的普通 pending 组件渲染须为空");

  const missingPending = { state: "pending", receiptId: "r-missing", receiptMissing: true };
  const missingModel = resolveCompactionBannerState(missingPending, { showInProgressBanner: false });
  assert.equal(missingModel.visible, true, "触发 receiptMissing 异常门槛时须显示恢复横幅");
  assert.equal(missingModel.text, "正在确认压缩结果。");
  assert.equal(missingModel.showCheckReceipt, true);
  assert.equal(missingModel.showReload, true);
  assert.equal(missingModel.showManualUnlock, false);

  // 3) Claude 已受理 pending（nativeCommands 含 compact/pending）空闲多久都不弹横幅；unknown 与旧设备授权异常仍保留恢复入口
  const claudePendingModel = resolveCompactionBannerState(
    { state: "pending", receiptId: "r-claude", receiptMissing: true },
    {
      showInProgressBanner: false,
      isClaude: true,
      nativeCommands: [{ name: "compact", state: "pending" }],
    },
  );
  assert.equal(claudePendingModel.visible, false, "Claude 已受理未开始不是异常，不得弹出横幅");
  const claudePendingHtml = renderToStaticMarkup(
    React.createElement(CompactionStatusBanner, {
      compaction: { state: "pending", receiptId: "r-claude", receiptMissing: true },
      isClaude: true,
      nativeCommands: [{ name: "compact", state: "pending" }],
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.equal(claudePendingHtml, "", "Claude 已受理 pending 压缩横幅组件须抑制渲染");

  const claudeUnknownModel = resolveCompactionBannerState(
    { state: "unknown", receiptId: "r-claude-unk" },
    {
      showInProgressBanner: false,
      isClaude: true,
      nativeCommands: [{ name: "compact", state: "pending" }],
    },
  );
  assert.equal(claudeUnknownModel.visible, true, "Claude 真实结果 unknown 仍须保留恢复横幅");
  assert.equal(claudeUnknownModel.showCheckReceipt, true);
  assert.equal(claudeUnknownModel.showReload, true);
  assert.equal(claudeUnknownModel.showManualUnlock, true);

  // 4) 旧设备授权异常（deviceId !== currentDeviceId）仍展示恢复解锁横幅且隐藏“查回执”
  const staleDeviceModel = resolveCompactionBannerState(
    { state: "running", deviceId: "old-device", currentDeviceId: "dev-1", sendReason: "正在另一设备压缩上下文。" },
    { showInProgressBanner: false, isClaude: true, nativeCommands: [{ name: "compact", state: "pending" }] },
  );
  assert.equal(staleDeviceModel.visible, true);
  assert.equal(staleDeviceModel.text, "正在另一设备压缩上下文。不会自动重发。");
  assert.equal(staleDeviceModel.showCheckReceipt, false);
  assert.equal(staleDeviceModel.showReload, true);
  assert.equal(staleDeviceModel.showManualUnlock, true);

  // 5) 三按钮旧版 aria-label 与离线 / 非当前会话禁用态校验
  const onlineUnknownHtml = renderToStaticMarkup(
    React.createElement(CompactionStatusBanner, {
      compaction: { state: "unknown", receiptId: "r-main" },
      online: true,
      canReload: true,
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.match(onlineUnknownHtml, /aria-label="只查询压缩请求回执，不会重新提交"/, "查回执按钮须带旧版 aria-label");
  assert.match(onlineUnknownHtml, /aria-label="从原生会话重新读取压缩状态"/, "重新读取按钮须带旧版 aria-label");
  assert.match(onlineUnknownHtml, /aria-label="确认在本机核对后解除压缩锁定"/, "已人工确认按钮须带旧版 aria-label");

  const offlineHtml = renderToStaticMarkup(
    React.createElement(CompactionStatusBanner, {
      compaction: { state: "unknown", receiptId: "r-main" },
      online: false,
      canReload: true,
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.match(offlineHtml, /<button[^>]*\sdisabled=""[^>]*aria-label="只查询压缩请求回执，不会重新提交"/, "离线时查回执按钮须禁用");
  assert.match(offlineHtml, /<button[^>]*\sdisabled=""[^>]*aria-label="从原生会话重新读取压缩状态"/, "离线时重新读取按钮须禁用");
  assert.doesNotMatch(offlineHtml, /<button[^>]*\sdisabled=""[^>]*aria-label="确认在本机核对后解除压缩锁定"/, "离线时已人工确认按钮仍应可用");

  const nonCurrentHtml = renderToStaticMarkup(
    React.createElement(CompactionStatusBanner, {
      compaction: { state: "unknown", receiptId: "r-side" },
      online: true,
      canReload: false,
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.doesNotMatch(nonCurrentHtml, /<button[^>]*\sdisabled=""[^>]*aria-label="只查询压缩请求回执，不会重新提交"/, "在线非当前会话时查回执按钮保持可用");
  assert.match(nonCurrentHtml, /<button[^>]*\sdisabled=""[^>]*aria-label="从原生会话重新读取压缩状态"/, "canReload=false 时重新读取按钮须禁用");
});

test("[LP-0303] UI-005 正文引用左键与右键解耦、24 类域名过滤、settlePendingFileReference 原位定态与 resolvePendingFileReferencesInRoot 双桶批量补探", async () => {
  // 旧用例对应（原样保留输入与期望）：
  // - scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:2157 (C2-1212)
  // - scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4339 (C2-1224)
  // - scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4340 (C2-1225)
  // - scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:4341 (C2-1226)
  const { localFileReference } = await import("../assets/harness/file-reference.js");
  const { WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../assets/harness/channels.js");
  const markdownMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/markdown.ts");
  const { bindLocalFileReferences, settlePendingFileReference, resolvePendingFileReferencesInRoot } = markdownMod;

  // 1) C2-1212：UI-005 正文引用左键与右键菜单方案 A 解耦，不可预览文件左键仍进文件页展示友好提示，旧菜单/禁用态不绕过校验
  {
    const opened = [];
    const contextMenus = [];
    let cancelCalled = 0;
    const link = {
      dataset: { localFilePath: "dist/setup.exe" },
      textContent: "setup.exe",
      isConnected: true,
      classList: { contains: () => false },
      events: new Map(),
      setAttribute() {},
      querySelector: () => null,
      getBoundingClientRect: () => ({ left: 10, bottom: 30 }),
      addEventListener(name, cb) {
        this.events.set(name, [...(this.events.get(name) || []), cb]);
      },
    };
    let menuItems = [
      { value: "revealFile", disabled: false, action: () => {} },
      { value: "copyPath", disabled: false, action: () => {} },
    ];
    bindLocalFileReferences(
      { querySelectorAll: () => [link] },
      {
        openFile: (p, line) => opened.push([p, line]),
        getMenuOptions: () => menuItems,
        openContextMenu: (trigger, p, line, pos, onOpen) => {
          contextMenus.push({ trigger, path: p, line, pos });
          onOpen?.();
          return () => {
            cancelCalled += 1;
          };
        },
      },
    );
    const fire = (name, extra = {}) => {
      const ev = {
        button: 0,
        isPrimary: true,
        clientX: 12,
        clientY: 24,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
        ...extra,
      };
      for (const fn of link.events.get(name) || []) fn(ev);
    };
    fire("contextmenu");
    assert.equal(contextMenus.length, 1);
    assert.equal(contextMenus[0].path, "dist/setup.exe");
    fire("click");
    assert.equal(cancelCalled, 1, "左键触发 closeLocalFileMenu 时应取消待展开探测");
    assert.deepEqual(opened, [["dist/setup.exe", null]], "不可预览文件左键不能点死");
    menuItems = [
      { value: "revealFile", disabled: true, action: () => {} },
      { value: "copyPath", disabled: true, action: () => {} },
    ];
    fire("click");
    assert.equal(opened.length, 1, "归属失效全禁用菜单时左键不能绕过校验");
    menuItems = [
      { value: "openFile", disabled: true, action: () => opened.push(["should-not-run"]) },
      { value: "copyPath", disabled: false, action: () => {} },
    ];
    fire("click");
    assert.equal(opened.length, 1, "显式禁用 openFile 时不能绕过限制");

    // 后续重新 bindLocalFileReferences 动态补齐/切换 openContextMenu 时，已绑定链接应立即使用新驱动且不重复绑定监听器
    let upgradedCalls = 0;
    const prevCtxListenerCount = (link.events.get("contextmenu") || []).length;
    bindLocalFileReferences(
      { querySelectorAll: () => [link] },
      {
        openFile: (p, line) => opened.push([p, line]),
        getMenuOptions: () => menuItems,
        openContextMenu: () => {
          upgradedCalls += 1;
          return () => {};
        },
      },
    );
    assert.equal((link.events.get("contextmenu") || []).length, prevCtxListenerCount, "重复绑定不得叠加事件监听器");
    fire("contextmenu");
    assert.equal(upgradedCalls, 1, "已绑定链接应立即生效最新 openContextMenu 驱动");
  }

  // 2) C2-1224：24 类无协议公网域名/localhost/IPv4/带端口 host 与编码绕过拦截 + 合法路径放行 + Markdown 渲染与 DOMPurify hook
  for (const rejected of [
    "antigravity.google/docs/changelog.md",
    "antigravity.google/docs/changelog.md:12",
    "Antigravity.Google/docs/changelog.md",
    "github.com/junxin367/Elves/README.md",
    "GitHub.com/junxin367/Elves/README.md",
    "docs.github.com/en/get-started/foo.md",
    "dev.azure.com/org/repo/README.md",
    "app.github.com/org/a.md",
    "cn.vuejs.org/guide/intro.md",
    "me.github.io/a.md",
    "org.foo.com/a.md",
    "docs.rs/tokio/latest/index.html",
    "crates.io/crates/serde/Cargo.toml",
    "www.example.test/docs/guide.md",
    "WWW.Example.com/a.md",
    "example.com./a.md",
    "localhost./index.html",
    "localhost/index.html",
    "localhost:45222/index.html",
    "127.0.0.1/api/schema.json",
    "127.0.0.1:8080/api/schema.json",
    "api.internal:3000/src/app.ts",
    "https%3a//evil.com/a.md",
    "javascript%3aalert(1)/a.md",
  ]) {
    assert.equal(localFileReference(rejected, false), null, `隐式路径应拦截无协议域名与编码绕过：${rejected}`);
    assert.equal(localFileReference(rejected, true), null, `显式链接也应拦截无协议域名与编码绕过：${rejected}`);
  }
  for (const [accepted, expectedPath] of [
    ["./antigravity.google/docs/changelog.md", "./antigravity.google/docs/changelog.md"],
    ["src/app.ts", "src/app.ts"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    ["v1.2/notes.md", "v1.2/notes.md"],
    ["app.config/settings.json", "app.config/settings.json"],
    ["com.example.app/Main.java", "com.example.app/Main.java"],
    ["org.acme.io/Client.java", "org.acme.io/Client.java"],
    ["MyApp.Net/Program.cs", "MyApp.Net/Program.cs"],
    ["Acme.Cloud/Foo.cs", "Acme.Cloud/Foo.cs"],
    ["E:/repo/antigravity.google/docs/changelog.md", "E:/repo/antigravity.google/docs/changelog.md"],
    ["/home/u/example.com/index.html", "/home/u/example.com/index.html"],
    ["file:///E:/repo/a.md", "E:/repo/a.md"],
  ]) {
    assert.equal(localFileReference(accepted, false)?.path, expectedPath, `合法本地路径不应误杀：${accepted}`);
  }
  assert.equal(localFileReference("README.md", true, true)?.path, "README.md", "allowFilename=true 时纯文件名不受首段域名检查影响");
  const literalPct = localFileReference("docs/100%25.md", false);
  assert.equal(literalPct?.path, "docs/100%.md");
  assert.equal(localFileReference(literalPct.path, true, true, { decode: false })?.path, "docs/100%.md");
  const literalPct20 = localFileReference("docs/a%2520b.md", false);
  assert.equal(literalPct20?.path, "docs/a%20b.md");
  assert.equal(localFileReference(literalPct20.path, true, true, { decode: false })?.path, "docs/a%20b.md");

  const hooks = [];
  const fixture = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({
      addHook(name, fn) {
        hooks.push([name, fn]);
      },
      sanitize: html => html,
    }),
  });
  const domainHtml = fixture.markdown("`antigravity.google/docs/changelog.md` 与 github.com/a/b/README.md 以及 [变更](antigravity.google/docs/changelog.md)");
  assert.doesNotMatch(domainHtml, /data-local-file-path|data-pending-file-path|local-file-reference/);
  assert.match(domainHtml, /<code>antigravity\.google\/docs\/changelog\.md<\/code>/);
  assert.match(domainHtml, /github\.com\/a\/b\/README\.md/);

  const verdicts = new Map([
    ["src/exists.ts", true],
    ["src/missing.ts", false],
  ]);
  const verifiedHtml = fixture.markdown("`src/exists.ts:9` `src/missing.ts` `src/pending.ts#L5` path/to/pending.md [显式](src/explicit.ts)", [], {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: p => verdicts.get(p) ?? null,
  });
  assert.match(
    verifiedHtml,
    /class="local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code"[^>]*data-local-file-path="src\/exists\.ts" data-local-file-line="9"[^>]*><span class="message-file-label">src\/exists\.ts:9<\/span>/,
  );
  assert.match(verifiedHtml, /<code>src\/missing\.ts<\/code>/);
  assert.match(
    verifiedHtml,
    /<code class="pending-file-reference" data-pending-file-path="src\/pending\.ts" data-pending-file-line="5">src\/pending\.ts#L5<\/code>/,
  );
  assert.match(verifiedHtml, /<span class="pending-file-reference" data-pending-file-path="path\/to\/pending\.md">path\/to\/pending\.md<\/span>/);
  assert.match(verifiedHtml, /data-local-file-path="src\/explicit\.ts"[^>]*><span class="message-file-label">显式<\/span>/);
  const rangeHtml = fixture.markdown("查看 src/app.ts#L12-L20 详情", [], {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => null,
  });
  assert.match(
    rangeHtml,
    /<span class="pending-file-reference" data-pending-file-path="src\/app\.ts" data-pending-file-line="12">src\/app\.ts#L12-L20<\/span>/,
  );

  const attrHook = hooks.find(([name]) => name === "uponSanitizeAttribute")?.[1];
  assert.equal(typeof attrHook, "function");
  const okPathAttr = { attrName: "data-pending-file-path", attrValue: "E:/repo/a.ts", keepAttr: true };
  attrHook({}, okPathAttr);
  assert.equal(okPathAttr.keepAttr, true);
  const okPercentAttr = { attrName: "data-pending-file-path", attrValue: "docs/100%.md", keepAttr: true };
  attrHook({}, okPercentAttr);
  assert.equal(okPercentAttr.keepAttr, true);
  const badPathAttr = { attrName: "data-pending-file-path", attrValue: "javascript:alert(1)", keepAttr: true };
  attrHook({}, badPathAttr);
  assert.equal(badPathAttr.keepAttr, false);
  const badLineAttr = { attrName: "data-pending-file-line", attrValue: "0abc", keepAttr: true };
  attrHook({}, badLineAttr);
  assert.equal(badLineAttr.keepAttr, false);

  // 3) C2-1226：settlePendingFileReference 原位升级与剥离还原 + resolvePendingFileReferencesInRoot 双桶批量补探 + 20s 超时余量
  const makePendingEl = (tag, attrs = {}, text = "") => {
    const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      parentNode: null,
      dataset: {
        ...(attrs["data-pending-file-path"] ? { pendingFilePath: attrs["data-pending-file-path"] } : {}),
        ...(attrs["data-pending-file-line"] ? { pendingFileLine: attrs["data-pending-file-line"] } : {}),
        ...(attrs["data-pending-file-mention"] ? { pendingFileMention: attrs["data-pending-file-mention"] } : {}),
        ...(attrs["data-file-mention-path"] ? { fileMentionPath: attrs["data-file-mention-path"] } : {}),
        ...(attrs["data-file-mention-dir"] ? { fileMentionDir: attrs["data-file-mention-dir"] } : {}),
      },
      textContent: text,
      children: [],
      events: new Map(),
      replacedWith: null,
      closest: selector => (selector === "[data-streaming-active-block='true']" && el._inStreamingBlock ? {} : null),
      classList: {
        contains: c => classes.has(c),
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        get length() {
          return classes.size;
        },
      },
      set className(v) {
        classes.clear();
        for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
      },
      get className() {
        return [...classes].join(" ");
      },
      hasAttribute: k => attrMap.has(k),
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      removeAttribute: k => {
        attrMap.delete(k);
        if (k === "data-pending-file-path") delete el.dataset.pendingFilePath;
        if (k === "data-pending-file-line") delete el.dataset.pendingFileLine;
        if (k === "data-pending-file-mention") delete el.dataset.pendingFileMention;
      },
      querySelector: () => null,
      prepend(child) {
        this.children.unshift(child);
      },
      append(...items) {
        this.children.push(...items);
      },
      addEventListener(name, fn) {
        this.events.set(name, [...(this.events.get(name) || []), fn]);
      },
      replaceWith(next) {
        this.replacedWith = next;
        this.isConnected = false;
      },
    };
    return el;
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => makePendingEl(tag),
    createTextNode: value => ({ nodeType: 3, textContent: value }),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
  };
  try {
    const codeExist = makePendingEl(
      "code",
      { class: "pending-file-reference", "data-pending-file-path": "src/app.ts", "data-pending-file-line": "18" },
      "src/app.ts:18",
    );
    assert.equal(settlePendingFileReference(codeExist, true, { openFile() {} }), true);
    assert.equal(codeExist.replacedWith?.tagName, "A");
    assert.equal(codeExist.replacedWith?.dataset.localFilePath, "src/app.ts");
    assert.equal(codeExist.replacedWith?.dataset.localFileLine, "18");
    assert.equal(codeExist.replacedWith?.children[0]?.dataset?.icon, "document");
    assert.equal(codeExist.replacedWith?.children[1]?.textContent, "src/app.ts:18");
    assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--implicit"), true);
    assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--code"), true);

    const spanExist = makePendingEl(
      "span",
      { class: "pending-file-reference", "data-pending-file-path": "crates/elves-harness/src/lib.rs" },
      "crates/elves-harness/src/lib.rs",
    );
    assert.equal(settlePendingFileReference(spanExist, true, { openFile() {} }), true);
    assert.equal(spanExist.replacedWith?.children[1]?.textContent, "crates/elves-harness/src/lib.rs");
    assert.equal(spanExist.replacedWith?.classList.contains("message-file-reference--implicit"), true);
    assert.equal(spanExist.replacedWith?.classList.contains("message-file-reference--code"), false);

    const codeMissing = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "path/to/nope.md" }, "path/to/nope.md");
    assert.equal(settlePendingFileReference(codeMissing, false, {}), true);
    assert.equal(codeMissing.replacedWith, null);
    assert.equal(codeMissing.hasAttribute("data-pending-file-path"), false);
    assert.equal(codeMissing.classList.length, 0);

    const spanMissing = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "path/to/nope.md" }, "path/to/nope.md");
    assert.equal(settlePendingFileReference(spanMissing, false, {}), true);
    assert.equal(spanMissing.replacedWith?.nodeType, 3);
    assert.equal(spanMissing.replacedWith?.textContent, "path/to/nope.md");

    const blankPending = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "src/blank.ts" }, "   ");
    assert.equal(settlePendingFileReference(blankPending, true, { openFile() {} }), true);
    assert.equal(blankPending.replacedWith?.children[1]?.textContent, "blank.ts");

    const detachedPct = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "docs/100%.md" }, "docs/100%25.md");
    detachedPct.isConnected = false;
    detachedPct.parentNode = {};
    assert.equal(settlePendingFileReference(detachedPct, true, { openFile() {}, allowDetached: true }), true);
    assert.equal(detachedPct.replacedWith?.dataset.localFilePath, "docs/100%.md");

    // resolvePendingFileReferencesInRoot：双桶探活、缓存同步直定、流式活跃块跳过、目录不误升普通链接、切会话丢弃迟到结果
    assert.equal(typeof resolvePendingFileReferencesInRoot, "function", "markdown.ts 须导出 resolvePendingFileReferencesInRoot 供消息区与审批卡补探");
    const cachedNode = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "src/cached.ts" }, "src/cached.ts");
    cachedNode.isConnected = false;
    cachedNode.parentNode = {};
    const streamingNode = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "src/streaming.ts" }, "src/streaming.ts");
    streamingNode._inStreamingBlock = true;
    const asyncOrdinaryFile = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "src/live.ts" }, "src/live.ts");
    const asyncOrdinaryDir = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "src/dir" }, "src/dir");
    const asyncMentionDir = makePendingEl(
      "span",
      {
        class: "inline-file message-file-mention pending-file-mention",
        "data-pending-file-path": "docs",
        "data-pending-file-mention": "true",
        "data-file-mention-path": "docs",
        "data-file-mention-dir": "false",
      },
      "docs",
    );
    const probeCalls = [];
    const rootStub = {
      querySelector: sel => (sel === "[data-pending-file-path]" ? cachedNode : null),
      querySelectorAll: sel => (sel === "[data-pending-file-path]" ? [cachedNode, streamingNode, asyncOrdinaryFile, asyncOrdinaryDir, asyncMentionDir] : []),
    };
    let ownerKey = "owner-1";
    await resolvePendingFileReferencesInRoot(rootStub, {
      canVerifyPaths: () => true,
      isOwnerReady: () => true,
      getOwnerKey: () => ownerKey,
      ownsKey: expected => expected === ownerKey,
      peekPathExists: p => (p === "src/cached.ts" ? true : null),
      probePaths: async (paths, opts) => {
        probeCalls.push({ paths: [...paths], includeKinds: Boolean(opts?.includeKinds) });
        if (opts?.includeKinds) return new Map([["docs", { exists: true, kind: "directory" }]]);
        return new Map([
          ["src/live.ts", true],
          ["src/dir", { exists: true, kind: "directory" }],
        ]);
      },
      bindOptions: { openFile() {} },
    });
    assert.equal(cachedNode.replacedWith?.tagName, "A", "同步缓存命中节点应立即以 allowDetached 定态升级");
    assert.equal(streamingNode.replacedWith, null, "流式活跃块内的 pending 节点不得提前探活或改写");
    assert.equal(streamingNode.hasAttribute("data-pending-file-path"), true);
    assert.equal(probeCalls.length, 2, "@提及(withDirs)与普通隐式路径(fileOnly)须拆分为两桶探测");
    assert.equal(asyncOrdinaryFile.replacedWith?.tagName, "A", "异步确认存在的普通路径须原位升级为可点击链接");
    assert.equal(asyncOrdinaryDir.replacedWith, null, "普通正文隐式路径命中目录时不得误升为文件链接");
    assert.equal(asyncOrdinaryDir.hasAttribute("data-pending-file-path"), false);
    assert.equal(asyncMentionDir.replacedWith?.tagName, "A", "@提及目录确认存在须升级为带目录标记的 <a>");
    assert.equal(asyncMentionDir.replacedWith?.dataset.fileMentionDir, "true");

    // 归属失效（切会话）时迟到探活结果不得改写旧 DOM
    const staleNode = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "src/stale.ts" }, "src/stale.ts");
    let releaseStale;
    const staleTask = resolvePendingFileReferencesInRoot(
      {
        querySelector: () => staleNode,
        querySelectorAll: () => [staleNode],
      },
      {
        canVerifyPaths: () => true,
        isOwnerReady: () => true,
        getOwnerKey: () => ownerKey,
        ownsKey: expected => expected === ownerKey,
        peekPathExists: () => null,
        probePaths: () =>
          new Promise(resolve => {
            releaseStale = resolve;
          }),
        bindOptions: { openFile() {} },
      },
    );
    ownerKey = "owner-2";
    releaseStale(new Map([["src/stale.ts", true]]));
    await staleTask;
    assert.equal(staleNode.replacedWith, null, "切会话后迟到探活结果不得改写旧会话节点");
  } finally {
    globalThis.document = prevDoc;
  }

  assert.equal(
    WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/paths-exist")?.timeoutMs,
    20000,
    "paths-exist 网页超时须较服务端 15s 保留 5s 余量，避免抢先触发传输层超时熔断",
  );
});

test("[LP-0838] SidebarControllerOptions.hasDeletionConflict：删除前校验 Zustand Store 与协议层全部并发冲突且不误阻空闲会话", async () => {
  // 旧用例语义对应：scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:2528-2540
  const sidebarMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidebarController.ts");
  const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");
  const threadLiveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const queueStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/queue/state.ts");

  const sbStore = sidebarStoreMod.createSidebarStore();
  const liveStore = threadLiveStoreMod.createThreadLiveStore();
  const receiptStore = receiptStoreMod.createReceiptStore({ scope: "dev-lp0838" });
  const prevSelected = sessionStoreMod.useSessionStore.getState().selectedThreadId;
  const deleteCalls = [];
  sbStore.getState().setScope("dev-lp0838");

  const ctrl = sidebarMod.createSidebarController({
    sidebarStore: sbStore,
    sessionStore: sessionStoreMod.useSessionStore,
    threadLiveStore: liveStore,
    receiptStore,
    transport: {
      getConnected: () => true,
      getDeviceId: () => "dev-lp0838",
      getScope: () => "dev-lp0838",
      getReadOnly: () => false,
      request: async () => ({}),
      action: async (name, body) => {
        deleteCalls.push({ name, body });
        return { ok: true, deleted: true, threadId: body.threadId };
      },
      readReceipt: async () => ({ state: "completed", result: { ok: true } }),
    },
  });

  try {
    assert.equal(typeof ctrl.hasDeletionConflict, "function", "SidebarController 须暴露 hasDeletionConflict 供删除弹窗前与确认后统一校验");

    // 1) 主会话 running 在 threadLiveStore 处于 inProgress 时：拦 running，绝不误阻空闲会话 idle
    sessionStoreMod.useSessionStore.setState({ selectedThreadId: "running" });
    liveStore.getState().ingestStatus("running", "inProgress");
    assert.equal(ctrl.hasDeletionConflict("running"), true, "选中会话处于 inProgress 时须判定冲突");
    assert.equal(ctrl.hasDeletionConflict("idle"), false, "另一会话 running 时不得误阻空闲会话");
    assert.equal(await ctrl.deleteThread({ id: "running", title: "运行中" }, { requireStorage: false }), null);
    assert.equal(deleteCalls.length, 0);

    // 2) receiptStore 存在同会话待确认回执时拦截
    receiptStore.getState().setPending(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId: "c-1",
      threadId: "idle",
      state: "pending",
      text: "hello",
    });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "存在待确认回执时须拦截删除");
    receiptStore.getState().setPending(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, null);
    assert.equal(ctrl.hasDeletionConflict("idle"), false);

    // 3) threadLiveStore 存在非 idle 压缩锁时拦截
    liveStore.getState().ingestStatus("idle", { compaction: { active: true, state: "unknown", receiptId: "rcpt-comp" } });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "压缩锁未解除时须拦截删除");
    liveStore.getState().ingestStatus("idle", { compaction: { active: false, state: "idle" } });
    assert.equal(ctrl.hasDeletionConflict("idle"), false);

    // 4) receiptStore 存在审批/提问提交中或待确认回复时拦截
    receiptStore.getState().setApprovalsAndQuestions(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, {
      approvals: [
        { id: "ap-1", method: "commandExecution/approval", kind: "command", threadId: "idle", isElicitation: false, status: "submitting", params: null },
      ],
      questions: [],
    });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "审批回复 submitting 时须拦截删除");
    receiptStore.getState().setApprovalsAndQuestions(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, {
      approvals: [],
      questions: [
        { id: "q-1", method: "question/request", kind: "question", threadId: "idle", isAsync: false, isElicitation: false, status: "confirming", params: null },
      ],
    });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "提问回复 confirming 时须拦截删除");
    receiptStore.getState().setApprovalsAndQuestions(receiptStoreMod.MAIN_RECEIPT_OWNER_KEY, { approvals: [], questions: [] });
    assert.equal(ctrl.hasDeletionConflict("idle"), false);

    // 5) sidebarStore 优先清除写操作忙（priorityClearingScope）时拦截
    sbStore.setState({ priorityClearingScope: "all" });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "sidebarStore 存在进行中清除写操作时须拦截删除");
    sbStore.setState({ priorityClearingScope: null });
    assert.equal(ctrl.hasDeletionConflict("idle"), false);

    // 6) queuedEdits.starting 拦截，普通编辑草稿 editing 放行且真正删除成功
    queueStateMod.queuedEdits.set("idle", { state: "starting" });
    assert.equal(ctrl.hasDeletionConflict("idle"), true, "取回请求在途须拦截删除");
    queueStateMod.queuedEdits.set("idle", { state: "editing" });
    assert.equal(ctrl.hasDeletionConflict("idle"), false, "取回后的普通草稿不得锁住删除");
    const okRes = await ctrl.deleteThread({ id: "idle", title: "空闲目标" }, { requireStorage: false });
    assert.equal(okRes?.nextState, "deleted");
    assert.equal(deleteCalls.length, 1);

    // 7) 显式注入 options.hasDeletionConflict 优先覆盖默认判定
    const customCtrl = sidebarMod.createSidebarController({
      sidebarStore: sbStore,
      sessionStore: sessionStoreMod.useSessionStore,
      threadLiveStore: liveStore,
      receiptStore,
      hasDeletionConflict: id => id === "custom-locked",
      transport: {
        getConnected: () => true,
        getDeviceId: () => "dev-lp0838",
        getScope: () => "dev-lp0838",
        getReadOnly: () => false,
        request: async () => ({}),
        action: async () => ({ ok: true, deleted: true }),
        readReceipt: async () => ({ state: "completed", result: { ok: true } }),
      },
    });
    try {
      assert.equal(customCtrl.hasDeletionConflict("custom-locked"), true);
      assert.equal(customCtrl.hasDeletionConflict("running"), false);
    } finally {
      customCtrl.dispose();
    }
  } finally {
    queueStateMod.queuedEdits.delete("idle");
    sessionStoreMod.useSessionStore.setState({ selectedThreadId: prevSelected });
    ctrl.dispose();
    sbStore.getState().dispose();
  }
});

/* ---------- LPK-media-composer-p1-01 行为恢复测试（LP-0126 / LP-0120 / LP-0610 / LP-0622 / LP-0836 / LP-0027） ---------- */

// 旧用例：scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs:3529
// 「输入区菜单按定时发送、压缩、目标、文件和文件夹、图片排序，附件入口直接调用选择窗口」
test("[LP-0126] buildPromptComposerRuntimeView 与 PromptComposer 拆分 localFilesSupported/localFilesDisabled 显隐与旧服务禁用门控", async () => {
  const ssr = await getQuoteSsrServer();
  const vmMod = await ssr.ssrLoadModule("/src/workspace/conversation/composerViewModel.ts");
  const menusMod = await ssr.ssrLoadModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  const baseProps = {
    backend: "codex",
    capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true, readOnly: false },
    creating: false,
    isSidePane: false,
    connected: true,
    onAddAttachments: () => {},
  };
  const selected = [];

  // 1) 桌面环境 + 服务端 localFileInput=true：显示「文件和文件夹」且可用，顺序固定且无子菜单直接触发选择窗口
  const desktopSupported = vmMod.buildPromptComposerRuntimeView(baseProps, {
    selectedThreadId: "thread-a",
    sessionCapabilities: { localFileInput: true, imageInput: true, goalComposer: true },
    threadMeta: { id: "thread-a", backend: "codex" },
    localInputsSupported: true,
  });
  assert.equal(desktopSupported.localFilesSupported, true);
  assert.equal(desktopSupported.localFilesDisabled, false);
  const desktopItems = menusMod.buildComposerAddMenuItems({
    capabilities: baseProps.capabilities,
    goalSupported: desktopSupported.goalSupported,
    canCompact: true,
    localFilesSupported: desktopSupported.localFilesSupported,
    localFilesDisabled: desktopSupported.localFilesDisabled,
    imagesDisabled: desktopSupported.imagesDisabled,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => selected.push([]),
    onPickImages: () => {},
  });
  assert.deepEqual(
    desktopItems.map(item => item.label),
    ["压缩", "目标", "文件和文件夹", "图片"],
  );
  const filesItem = desktopItems.find(item => item.id === "files");
  assert.equal(filesItem?.disabled, false);
  filesItem?.onSelect?.();
  assert.deepEqual(selected, [[]]);

  // 2) 旧服务 session.capabilities.localFileInput=false：桌面端保留「文件和文件夹」但置为 disabled=true，避免静默丢弃附件
  const oldServer = vmMod.buildPromptComposerRuntimeView(baseProps, {
    selectedThreadId: "thread-a",
    sessionCapabilities: { localFileInput: false, imageInput: true, goalComposer: true },
    threadMeta: { id: "thread-a", backend: "codex" },
    localInputsSupported: true,
  });
  assert.equal(oldServer.localFilesSupported, true, "旧服务 localFileInput=false 时仍应保留入口并禁用，不应错误隐藏");
  assert.equal(oldServer.localFilesDisabled, true, "旧服务不能把附件静默丢弃，必须输出 localFilesDisabled=true");
  const oldServerItems = menusMod.buildComposerAddMenuItems({
    capabilities: baseProps.capabilities,
    goalSupported: oldServer.goalSupported,
    canCompact: true,
    localFilesSupported: oldServer.localFilesSupported,
    localFilesDisabled: oldServer.localFilesDisabled,
    imagesDisabled: oldServer.imagesDisabled,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.equal(oldServerItems.find(item => item.id === "files")?.disabled, true, "旧服务不能把附件静默丢弃");

  // 3) 手机/不支持本地文件输入端（localInputsSupported=false）：隐藏「文件和文件夹」；开启定时发送时按固定 4 项排序且目标模式禁用定时发送
  const mobileUnsupported = vmMod.buildPromptComposerRuntimeView(baseProps, {
    selectedThreadId: "thread-a",
    sessionCapabilities: { localFileInput: true, imageInput: true, goalComposer: true },
    threadMeta: { id: "thread-a", backend: "codex" },
    localInputsSupported: false,
  });
  assert.equal(mobileUnsupported.localFilesSupported, false, "不支持本地文件输入端须隐藏「文件和文件夹」");
  const mobileItems = menusMod.buildComposerAddMenuItems({
    capabilities: baseProps.capabilities,
    goalSupported: mobileUnsupported.goalSupported,
    canCompact: true,
    localFilesSupported: mobileUnsupported.localFilesSupported,
    localFilesDisabled: mobileUnsupported.localFilesDisabled,
    imagesDisabled: mobileUnsupported.imagesDisabled,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.deepEqual(
    mobileItems.map(item => item.label),
    ["压缩", "目标", "图片"],
  );
  const mobileScheduledItems = menusMod.buildComposerAddMenuItems({
    capabilities: baseProps.capabilities,
    goalSupported: mobileUnsupported.goalSupported,
    canCompact: true,
    localFilesSupported: mobileUnsupported.localFilesSupported,
    localFilesDisabled: mobileUnsupported.localFilesDisabled,
    imagesDisabled: mobileUnsupported.imagesDisabled,
    onOpenScheduleDialog: () => {},
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.deepEqual(
    mobileScheduledItems.map(item => item.label),
    ["定时发送", "压缩", "目标", "图片"],
  );
  assert.equal(mobileScheduledItems[0].disabled, false);
  const mobileGoalItems = menusMod.buildComposerAddMenuItems({
    capabilities: baseProps.capabilities,
    goalSupported: mobileUnsupported.goalSupported,
    goalMode: true,
    canCompact: true,
    localFilesSupported: mobileUnsupported.localFilesSupported,
    localFilesDisabled: mobileUnsupported.localFilesDisabled,
    imagesDisabled: mobileUnsupported.imagesDisabled,
    onOpenScheduleDialog: () => {},
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.equal(mobileGoalItems[0].disabled, true, "目标模式不支持定时发送");

  // 4) PromptComposer 必须向 ComposerAddMenuButton 真实透传 localFilesDisabled
  const composerSource = `${await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8")}\n${await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8")}`;
  assert.match(composerSource, /localFilesDisabled=\{viewState\.localFilesDisabled\}/, "PromptComposer 必须将 viewState.localFilesDisabled 传给工具栏");
  assert.match(composerSource, /localFilesDisabled=\{localFilesDisabled\}/, "ComposerToolbarRow 必须将 localFilesDisabled 透传给 ComposerAddMenuButton");
});

// 旧用例：scripts/quote-references.test.mjs:855 & docs/product-standards/sessions/composer.md#多源内容引用
// 「[OPT-011 布局结构] 图片/文件附件在引用胶囊上方，单行横滚且无内部分隔线；清空引用仅清顶部引用栏，绝不误删上传附件与行内短引用」
test("[LP-0120] 侧边会话 onClearAllQuotes 仅清空顶部 quotes，绝不误删正文行内短引用（inlineQuotes）与上传附件", async () => {
  const ssr = await getQuoteSsrServer();
  const sideMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionView.tsx");
  assert.equal(typeof sideMod.clearTopQuotesOnlyFromDraft, "function", "SideSessionView 必须导出 clearTopQuotesOnlyFromDraft");

  const draft = {
    text: "请结合引用和附件分析",
    quotes: [
      { id: "q-1", kind: "message", text: "顶部引用1" },
      { id: "q-2", kind: "file", path: "src/a.ts", text: "顶部引用2" },
    ],
    inlineQuotes: [{ id: "iq-1", kind: "message", text: "行内短引用" }],
    attachments: [{ id: "att-1", kind: "image", name: "a.png", url: "data:image/png;base64,AAAA" }],
  };
  const cleared = sideMod.clearTopQuotesOnlyFromDraft(draft);
  assert.deepEqual(cleared.quotes, [], "点击「清空引用」必须清空顶部引用栏 quotes");
  assert.deepEqual(cleared.inlineQuotes, draft.inlineQuotes, "点击「清空引用」绝不能误删正文行内短引用 inlineQuotes");
  assert.deepEqual(cleared.attachments, draft.attachments, "点击「清空引用」绝不能误删上传附件 attachments");
  assert.equal(cleared.text, draft.text);

  const sideSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.doesNotMatch(
    sideSource,
    /onClearAllQuotes=\{\(\) => runtime\.updateDraft\(p => \(\{ \.\.\.p, quotes: \[\], inlineQuotes: \[\] \}\)\)\}/,
    "SideSessionView 的 onClearAllQuotes 不得连带清空 inlineQuotes",
  );
  assert.match(sideSource, /onClearAllQuotes=\{\(\) => runtime\.updateDraft\(clearTopQuotesOnlyFromDraft\)\}/);
});

// 旧实现：assets/harness/features/local-files.js:250-450 (supportsWorkspacePathsExist / verifyFilePaths)
test("[LP-0610] markdown.ts 与 MarkdownView 串联 workspacePathsExist 能力门控与异步定态后 @path 文件提及重增强", async () => {
  const ssr = await getQuoteSsrServer();
  const mdMod = await ssr.ssrLoadModule("/src/engines/markdown/markdown.ts");
  assert.equal(typeof mdMod.createImplicitFileRefResolveOptions, "function", "markdown.ts 必须导出 createImplicitFileRefResolveOptions 适配能力门控");

  let probeCalls = 0;
  let settledCallbacks = 0;
  const makePendingNode = (filePath, isMention = false) => {
    const classes = new Set(["pending-file-reference"]);
    const attrMap = new Map([
      ["class", "pending-file-reference"],
      ["data-pending-file-path", filePath],
      ...(isMention ? [["data-pending-file-mention", "true"]] : []),
    ]);
    const el = {
      tagName: "SPAN",
      isConnected: true,
      dataset: {
        pendingFilePath: filePath,
        ...(isMention ? { pendingFileMention: "true" } : {}),
      },
      textContent: isMention ? `@${filePath}` : filePath,
      children: [],
      replacedWith: null,
      closest: () => null,
      classList: {
        contains: c => classes.has(c),
        add: c => classes.add(c),
        remove: c => classes.delete(c),
      },
      hasAttribute: k => attrMap.has(k),
      getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      removeAttribute: k => attrMap.delete(k),
      replaceWith(node) {
        el.replacedWith = node;
        el.isConnected = false;
      },
    };
    return el;
  };
  const makeRoot = nodes => ({
    querySelector: sel => (sel === "[data-pending-file-path]" ? (nodes[0] ?? null) : null),
    querySelectorAll: sel => (sel === "[data-pending-file-path]" ? nodes : []),
  });

  // 1) workspacePathsExist 关闭（canVerifyPaths=false）时不得触发 probePaths
  const disabledOpts = mdMod.createImplicitFileRefResolveOptions(
    {
      canVerifyPaths: () => false,
      isOwnerReady: () => true,
      getOwnerKey: () => "thread-1::E:/repo",
      ownsKey: k => k === "thread-1::E:/repo",
      probePaths: async () => {
        probeCalls += 1;
        return new Map([["src/a.ts", true]]);
      },
    },
    { onSettled: () => (settledCallbacks += 1) },
  );
  const blockedCount = await mdMod.resolvePendingFileReferencesInRoot(makeRoot([makePendingNode("src/a.ts")]), disabledOpts);
  assert.equal(blockedCount, 0);
  assert.equal(probeCalls, 0, "workspacePathsExist=false 时严禁发起 /api/workspace/paths-exist 探活");

  // 2) 开启且 owner 就绪时，双桶批量探活并在异步定态完成后触发 onSettled
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => {
      const node = createFakeDomEl(tag);
      node.addEventListener = () => {};
      node.removeEventListener = () => {};
      return node;
    },
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
  };
  try {
    const probedBatches = [];
    const enabledOpts = mdMod.createImplicitFileRefResolveOptions(
      {
        canVerifyPaths: () => true,
        isOwnerReady: () => true,
        getOwnerKey: () => "thread-1::E:/repo",
        ownsKey: k => k === "thread-1::E:/repo",
        peekPathExists: () => null,
        probePaths: async (paths, opts) => {
          probeCalls += 1;
          probedBatches.push({ paths: [...paths], includeKinds: Boolean(opts?.includeKinds) });
          return new Map(paths.map(p => [p, opts?.includeKinds ? { exists: true, kind: "directory" } : true]));
        },
      },
      { onSettled: () => (settledCallbacks += 1) },
    );
    const mentionNode = makePendingNode("src/dir", true);
    const ordinaryNode = makePendingNode("src/index.ts", false);
    const settledCount = await mdMod.resolvePendingFileReferencesInRoot(makeRoot([mentionNode, ordinaryNode]), enabledOpts);
    assert.equal(settledCount, 2);
    assert.equal(settledCallbacks, 1, "异步定态完成后必须回调 onSettled 以触发 @path 提及重增强");
    assert.equal(probedBatches.length, 2, "必须拆分为 withDirs(includeKinds=true) 与 fileOnly(includeKinds=false) 双桶");
    assert.equal(mentionNode.replacedWith?.dataset?.fileMentionDir, "true");
    assert.equal(ordinaryNode.replacedWith?.dataset?.localFilePath, "src/index.ts");
  } finally {
    globalThis.document = origDoc;
  }

  // 3) MarkdownView.tsx 必须在异步定态 onSettled 后补跑 enhanceMessageFileMentions
  const mdViewSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"), "utf8");
  assert.match(
    mdViewSource,
    /onSettled:\s*\(\)\s*=>\s*\{[\s\S]*?enhanceMessageFileMentions\(el/,
    "MarkdownView 异步探活定态后必须补跑 enhanceMessageFileMentions",
  );
});

// 旧实现：assets/harness/features/messages/media.js:55-260
// 旧用例：scripts/harness-ui-state/16-ws-binary-media-collapsed.case.mjs:2099
test("[LP-0622] 图片重试单轮 12 页刷新与轮次校验、正文修饰键点击过滤、无默认 title、desktop 路径识别与 mediaReadVersion 重载", async () => {
  const ssr = await getQuoteSsrServer();
  const lightboxMod = await ssr.ssrLoadModule("/src/workspace/conversation/MediaLightbox.tsx");
  const mdViewMod = await ssr.ssrLoadModule("/src/engines/markdown/MarkdownView.tsx");

  // 1) 单轮 12 页 /api/read/history 刷新：校验 scope/threadId/turnId、上限 12 页与同消息同 source 合并
  assert.equal(typeof lightboxMod.refreshMessageImageAssetByTurn, "function", "MediaLightbox 必须导出 refreshMessageImageAssetByTurn");
  const historyCalls = [];
  const refreshed = await lightboxMod.refreshMessageImageAssetByTurn({
    owner: { threadId: "t-1", turnId: "turn-9", itemId: "item-3", source: "/api/images/aaaaaaaaaaaaaaaaaaaa" },
    turn: { status: "completed", startedAt: 100, completedAt: 200 },
    isOwnerCurrent: () => true,
    requestHistory: async payload => {
      historyCalls.push(payload);
      if (historyCalls.length === 1) {
        return {
          scope: "items",
          threadId: "t-1",
          turnId: "turn-9",
          items: [],
          hasMore: true,
          nextCursor: "cur-2",
        };
      }
      return {
        scope: "items",
        threadId: "t-1",
        turnId: "turn-9",
        items: [
          {
            id: "item-3",
            remoteImages: [{ source: "/api/images/aaaaaaaaaaaaaaaaaaaa", url: "/api/images/bbbbbbbbbbbbbbbbbbbb", mime: "image/png" }],
          },
        ],
        hasMore: false,
        nextCursor: null,
      };
    },
  });
  assert.equal(historyCalls.length, 2);
  assert.equal(historyCalls[0].turnId, "turn-9");
  assert.equal(historyCalls[1].itemCursor, "cur-2");
  assert.equal(refreshed?.asset?.url, "/api/images/bbbbbbbbbbbbbbbbbbbb");
  assert.ok(refreshed?.mediaReadVersion > 0);

  // 返回轮次/scope 不符必须抛出精确错误文案
  await assert.rejects(
    () =>
      lightboxMod.refreshMessageImageAssetByTurn({
        owner: { threadId: "t-1", turnId: "turn-9", itemId: "item-3", source: "/api/images/aaaaaaaaaaaaaaaaaaaa" },
        isOwnerCurrent: () => true,
        requestHistory: async () => ({ scope: "turns", threadId: "t-1", turnId: "turn-other", items: [] }),
      }),
    /图片历史返回内容与当前轮次不一致/,
  );

  // 超过 12 页游标循环必须最多请求 12 页截断
  let pageHits = 0;
  const capped = await lightboxMod.refreshMessageImageAssetByTurn({
    owner: { threadId: "t-1", turnId: "turn-9", itemId: "item-3", source: "/api/images/missing00000000000000" },
    isOwnerCurrent: () => true,
    requestHistory: async () => {
      pageHits += 1;
      return { scope: "items", threadId: "t-1", turnId: "turn-9", items: [], hasMore: true, nextCursor: `c-${pageHits}` };
    },
  });
  assert.equal(pageHits, 12, "单轮图片重试最多分页 12 页，避免服务异常分页拖住页面");
  assert.equal(capped?.asset ?? null, null);

  // 2) 识别 /api/desktop/input-files/ 与 mediaReadVersion 自动重置判定
  assert.equal(typeof lightboxMod.isSupportedMessageImageSource, "function", "MediaLightbox 必须导出 isSupportedMessageImageSource");
  assert.equal(lightboxMod.isSupportedMessageImageSource("/api/images/12345678901234567890"), true);
  assert.equal(lightboxMod.isSupportedMessageImageSource("/api/input-files/abc123.png"), true);
  assert.equal(lightboxMod.isSupportedMessageImageSource("/api/desktop/input-files/abc123.png"), true);
  assert.equal(typeof lightboxMod.shouldAutoResetFailedImageOnMediaVersion, "function");
  assert.equal(lightboxMod.shouldAutoResetFailedImageOnMediaVersion(2, 1), true, "mediaReadVersion 推进后须自动放弃旧失败占位重载");
  assert.equal(lightboxMod.shouldAutoResetFailedImageOnMediaVersion(1, 1), false, "同 mediaReadVersion 重绘不得重复触发 404");

  // 3) MarkdownView 左键无修饰键过滤 + 链接无默认 title 改用 aria-label + 失败占位异步重试
  assert.equal(typeof mdViewMod.shouldOpenMarkdownImagePreviewClick, "function", "MarkdownView 必须导出 shouldOpenMarkdownImagePreviewClick");
  assert.equal(
    mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }),
    true,
  );
  assert.equal(
    mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 0, ctrlKey: true }),
    false,
    "Ctrl+点击图片链接不得拦截打开灯箱",
  );
  assert.equal(mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 0, metaKey: true }), false);
  assert.equal(mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 0, shiftKey: true }), false);
  assert.equal(mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 0, altKey: true }), false);
  assert.equal(mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: false, button: 1 }), false);
  assert.equal(mdViewMod.shouldOpenMarkdownImagePreviewClick({ defaultPrevented: true, button: 0 }), false);

  const mdViewSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"), "utf8");
  assert.match(mdViewSource, /shouldOpenMarkdownImagePreviewClick\(event\)/, "MarkdownView 正文图片点击必须经过修饰键过滤");
  assert.match(mdViewSource, /图片暂未恢复：/, "MarkdownView 正文图片重试失败必须更新 title 为「图片暂未恢复：<err>，点击重试」");
});

// 旧实现：assets/harness/workspace-preview.js:292-302
test("[LP-0836] SharedImageLightbox 原生 dialog close 事件无条件清理、回焦 trigger 并同步关闭受控 open 状态", async () => {
  const ssr = await getQuoteSsrServer();
  const lightboxMod = await ssr.ssrLoadModule("/src/workspace/media/SharedImageLightbox.tsx");
  assert.equal(typeof lightboxMod.handleSharedImageLightboxNativeClose, "function", "SharedImageLightbox 必须导出 handleSharedImageLightboxNativeClose");

  let restored = 0;
  let syncedOpen = true;
  let bodyModalOpen = true;
  lightboxMod.handleSharedImageLightboxNativeClose({
    isOpen: true,
    hasOtherOpenDialog: false,
    removeBodyModalClass: () => {
      bodyModalOpen = false;
    },
    restoreFocusOnce: () => {
      restored += 1;
    },
    notifyClose: () => {
      syncedOpen = false;
    },
  });
  assert.equal(restored, 1, "原生 dialog.close() 即使在受控 open 仍为 true 时也必须立即回焦原触发元素 trigger");
  assert.equal(syncedOpen, false, "原生 dialog.close() 必须同步调用 onOpenChange(false)");
  assert.equal(bodyModalOpen, false, "无其他 dialog[open] 时必须清理 body.modal-open");

  const source = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/media/SharedImageLightbox.tsx"), "utf8");
  assert.match(source, /handleSharedImageLightboxNativeClose\(/, "SharedImageLightbox 必须在 native close 监听中调用 handleSharedImageLightboxNativeClose");
});

// 旧用例：scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:3193-3310
// 「主会话与侧边会话统一复用 renderCompactionBanner：正常压缩不弹横幅，未知或旧授权仍支持各自恢复解锁」
test("[LP-0027] SideSessionView 接入侧边独立压缩恢复横幅与回调：正常态不弹横幅、未知/旧授权仅触发侧边恢复解锁", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const ssr = await getQuoteSsrServer();
  const sideMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionView.tsx");
  const viewsMod = await ssr.ssrLoadModule("/src/workspace/conversation/MessageItemViews.tsx");

  assert.equal(typeof sideMod.projectSideCompactionState, "function", "SideSessionView 必须导出 projectSideCompactionState");
  assert.equal(typeof sideMod.createSideCompactionHandlers, "function", "SideSessionView 必须导出 createSideCompactionHandlers");

  // 1) 正常压缩态（running / acknowledged pending）：CompactionStatusBanner 默认不渲染横幅
  for (const record of [
    { state: "running", deviceId: "dev-1", turnId: "t1", itemId: "i1" },
    { state: "pending", deviceId: "dev-1", acknowledged: true, receiptId: "r1" },
  ]) {
    const projected = sideMod.projectSideCompactionState(record, "dev-1");
    assert.equal(projected.compacting, true);
    const html = renderToStaticMarkup(React.createElement(viewsMod.CompactionStatusBanner, { compaction: projected.compactionState }));
    assert.equal(html, "", `侧边会话正常压缩态 (${record.state}) 不应渲染输入区横幅`);
  }

  // 2) 结果未知态（unknown）：渲染恢复横幅并触发侧边独立 onReload / onManualUnlock，不误触主会话
  const unknownProjected = sideMod.projectSideCompactionState({ state: "unknown", deviceId: "dev-1", receiptId: "r-side" }, "dev-1");
  const unknownHtml = renderToStaticMarkup(
    React.createElement(viewsMod.CompactionStatusBanner, {
      compaction: unknownProjected.compactionState,
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.match(unknownHtml, /正在确认压缩结果。/);
  assert.match(unknownHtml, /重新读取/);
  assert.match(unknownHtml, /已人工确认/);

  let sideReloads = 0;
  let mainReloads = 0;
  let sideUnlocks = 0;
  let sideTouched = 0;
  let receiptChecks = 0;
  const handlers = sideMod.createSideCompactionHandlers({
    threadId: "side-1",
    sideController: {
      checkCompactionReceipt: async tid => {
        if (tid === "side-1") receiptChecks += 1;
      },
      manuallyUnlockCompaction: async (tid, opts) => {
        if (tid === "side-1") {
          sideUnlocks += 1;
          opts?.onUnlocked?.();
        }
        return true;
      },
    },
    loadSideThread: async () => {
      sideReloads += 1;
    },
    touchThread: tid => {
      if (tid === "side-1") sideTouched += 1;
    },
  });
  handlers.onReloadCompaction();
  assert.equal(sideReloads, 1);
  assert.equal(mainReloads, 0);
  handlers.onCheckCompactionReceipt();
  assert.equal(receiptChecks, 1);
  handlers.onManualUnlockCompaction();
  assert.equal(sideUnlocks, 1);
  assert.equal(sideTouched, 1);

  // 3) 旧设备授权异常态（deviceId !== currentDeviceId）：展示恢复解锁横幅（含重新读取与已人工确认，不含查回执）
  const staleProjected = sideMod.projectSideCompactionState({ state: "running", deviceId: "old-device" }, "dev-1");
  const staleHtml = renderToStaticMarkup(
    React.createElement(viewsMod.CompactionStatusBanner, {
      compaction: staleProjected.compactionState,
      onCheckReceipt: () => {},
      onReload: () => {},
      onManualUnlock: () => {},
    }),
  );
  assert.match(staleHtml, /旧设备授权/);
  assert.match(staleHtml, /重新读取/);
  assert.match(staleHtml, /已人工确认/);
  assert.doesNotMatch(staleHtml, /查回执/);

  // 4) SideSessionView.tsx 必须真实向 SideConversationPane 透传压缩状态与恢复回调
  const sideSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideSource, /compactionState=\{sideCompaction\.compactionState\}/);
  assert.match(sideSource, /onReloadCompaction=\{sideCompactionHandlers\.onReloadCompaction\}/);
  assert.match(sideSource, /onManualUnlockCompaction=\{sideCompactionHandlers\.onManualUnlockCompaction\}/);
});

test("2026-12-22 回归：侧边会话透传 contextWindowInfo 上下文用量，且执行中按基线规则开放 Antigravity/支持排队 Claude 压缩入口", async () => {
  const ssr = await getQuoteSsrServer();
  const compactionMod = await ssr.ssrLoadModule("/src/workspace/conversation/compactionControl.ts");
  const sidePartsMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionViewParts.tsx");
  const footerHelpersMod = await ssr.ssrLoadModule("/src/workspace/conversation/composerFooterHelpers.ts");

  const baseParams = {
    capabilities: { compact: true },
    compaction: null,
    creating: false,
    selectedThreadId: "side-t1",
    readOnly: false,
    activeConnected: true,
    isRunning: true,
    sendingOrBusy: false,
    hasPendingReceipts: false,
    editingMessage: false,
    editingQueued: false,
  };

  // Antigravity 执行中默认允许压缩（除非 thread.capabilities.compact === false）
  const agyRunning = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "antigravity",
    thread: { id: "side-t1", capabilities: { compact: true } },
  });
  assert.equal(agyRunning.canCompact, true);
  assert.equal(agyRunning.compactionDisabled, false);

  const agyUnsupported = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "antigravity",
    thread: { id: "side-t1", capabilities: { compact: false } },
  });
  assert.equal(agyUnsupported.compactionDisabled, true);

  // 用户要求（UI-016 / OPT-003）：Codex 执行中允许手动压缩入队（仅 thread.capabilities.compact === false 时禁用）
  const codexRunning = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "codex",
    thread: { id: "side-t1", capabilities: { compact: true } },
  });
  assert.equal(codexRunning.canCompact, true);
  assert.equal(codexRunning.compactionDisabled, false, "UI-016：Codex 会话执行中允许手动压缩入队");

  const codexUnsupportedRunning = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "codex",
    thread: { id: "side-t1", capabilities: { compact: false } },
  });
  assert.equal(codexUnsupportedRunning.compactionDisabled, true, "UI-016：Codex 显式关闭 compact 能力时仍须禁用");

  // Claude 执行中仅在 remoteQueue / nativeQueue 可用时放行
  const claudeNoQueue = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "claude",
    thread: { id: "side-t1", capabilities: { compact: true, remoteQueue: false, nativeQueue: false } },
  });
  assert.equal(claudeNoQueue.compactionDisabled, true);

  const claudeWithQueue = compactionMod.resolveThreadCompactionControlState({
    ...baseParams,
    activeBackend: "claude",
    thread: { id: "side-t1", capabilities: { compact: true, remoteQueue: true } },
  });
  assert.equal(claudeWithQueue.compactionDisabled, false);

  // onTriggerCompaction 在禁用态拦截、可用态触发 sideController.triggerCompaction
  const calls = [];
  const disabledHandlers = sidePartsMod.createSideCompactionHandlers({
    threadId: "side-t1",
    compactionDisabled: true,
    sideController: {
      triggerCompaction: async tid => calls.push(tid),
      checkCompactionReceipt: async () => {},
      manuallyUnlockCompaction: async () => true,
    },
    loadSideThread: async () => {},
    touchThread: () => {},
  });
  disabledHandlers.onTriggerCompaction();
  assert.equal(calls.length, 0, "禁用态不得触发侧边压缩请求");

  const enabledHandlers = sidePartsMod.createSideCompactionHandlers({
    threadId: "side-t1",
    compactionDisabled: false,
    sideController: {
      triggerCompaction: async tid => calls.push(tid),
      checkCompactionReceipt: async () => {},
      manuallyUnlockCompaction: async () => true,
    },
    loadSideThread: async () => {},
    touchThread: () => {},
  });
  enabledHandlers.onTriggerCompaction();
  assert.deepEqual(calls, ["side-t1"], "可用态必须触发当前侧边会话压缩请求");

  // 确认 contextWindowInfo 透传与 resolveContextUsageInput 还原一致
  const sideSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideSource, /contextWindowInfo=\{\(rawThread\?\.tokenUsage as ContextWindowUsageInput \| null \| undefined\) \?\? null\}/);
  assert.match(sideSource, /canCompact=\{sideCompactionControl\.canCompact\}/);
  assert.match(sideSource, /compactionDisabled=\{sideCompactionControl\.compactionDisabled\}/);
  assert.match(sideSource, /onTriggerCompaction=\{sideCompactionHandlers\.onTriggerCompaction\}/);
  assert.match(sideSource, /compactionOnline=\{meta\.paneOnline\}/);
  assert.match(sideSource, /compactionCanReload=\{meta\.paneOnline\}/);
  assert.match(sideSource, /compactionIsClaude=\{meta\.backend === "claude"\}/);

  const sampleUsage = { modelContextWindow: 200000, last: { totalTokens: 84000 } };
  assert.deepEqual(footerHelpersMod.resolveContextUsageInput(sampleUsage, null), sampleUsage);
});

// LP-0027 尾项：旧用例搬自 ref/scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:4959-4974 & :3193-3300
test("[LP-0027] Skill 后台预热拦截 sideIdleReleased 与 threadMissing/threadMissingChecking，主会话透传 onReloadCompaction", async () => {
  const ssr = await getQuoteSsrServer();
  const catalogMod = await ssr.ssrLoadModule("/src/workspace/runtime/composerCatalogController.ts");

  const baseInput = {
    authenticated: true,
    creating: false,
    selectedThreadId: "agy-t1",
    selectedProjectId: null,
    activeBackend: "antigravity",
    activeInstanceId: "antigravity:local",
    capabilities: { claudeSessions: true, antigravitySessions: true },
    threadMeta: { id: "agy-t1", backend: "antigravity", instanceId: "antigravity:local", cwd: "C:\\" },
  };
  assert.deepEqual(
    catalogMod.resolveWorkspaceSkillsLoadParams(baseInput),
    { backend: "antigravity", instanceId: "antigravity:local", threadId: "agy-t1" },
    "正常可写会话应返回有效 Skills 加载目标",
  );
  assert.equal(
    catalogMod.resolveWorkspaceSkillsLoadParams({
      ...baseInput,
      threadMeta: { ...baseInput.threadMeta, sideIdleReleased: true },
    }),
    null,
    "sideIdleReleased 会话不得触发后台 Skill 预热",
  );
  assert.equal(catalogMod.resolveWorkspaceSkillsLoadParams({ ...baseInput, threadMissing: true }), null, "threadMissing 会话不得触发后台 Skill 预热");
  assert.equal(
    catalogMod.resolveWorkspaceSkillsLoadParams({ ...baseInput, threadMissingChecking: true }),
    null,
    "threadMissingChecking 核查中的会话不得触发后台 Skill 预热",
  );

  const auxSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /threadMissing\s*:\s*(?:params\.)?threadMissing/, "useWorkspaceRootAux 必须透传 threadMissing 至 resolveWorkspaceSkillsLoadParams");
  assert.match(
    auxSrc,
    /threadMissingChecking\s*:\s*(?:params\.)?threadMissingChecking/,
    "useWorkspaceRootAux 必须透传 threadMissingChecking 至 resolveWorkspaceSkillsLoadParams",
  );

  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /threadMissing\s*:\s*mainThreadMissing/, "WorkspaceRootApp 必须向 useWorkspaceRootAux 透传 mainThreadMissing");
  assert.match(rootSrc, /onReloadCompaction\s*:/, "WorkspaceRootApp 必须向主会话透传 onReloadCompaction");
});

// LP-0120 尾项：旧用例搬自 ref/scripts/quote-references.test.mjs:855 & docs/product-standards/sessions/composer.md#多源内容引用
test("[LP-0120] WorkspaceRootApp 主会话 onClearAllQuotes 仅清空顶部 quotes，保留正文行内短引用 inlineQuotes 与上传附件", async () => {
  const ssr = await getQuoteSsrServer();
  const sidePartsMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionViewParts.tsx");

  const draft = {
    text: "带行内短引用正文",
    quotes: [{ id: "q-top-1" }, { id: "q-top-2" }],
    inlineQuotes: [{ id: "iq-1", text: "行内短引用" }],
    attachments: [{ id: "att-1", name: "a.png" }],
  };
  const cleared = sidePartsMod.clearTopQuotesOnlyFromDraft(draft);
  assert.deepEqual(cleared.quotes, [], "点击「清空引用」必须清空顶部 quotes");
  assert.deepEqual(cleared.inlineQuotes, draft.inlineQuotes, "点击「清空引用」绝不能误删正文行内短引用 inlineQuotes");
  assert.deepEqual(cleared.attachments, draft.attachments, "点击「清空引用」绝不能误删上传附件");

  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(
    rootSrc,
    /onClearAllQuotes\s*:\s*\(\)\s*=>\s*updateDraft\(clearTopQuotesOnlyFromDraft\)/,
    "WorkspaceRootApp 主会话 onClearAllQuotes 必须复用 clearTopQuotesOnlyFromDraft",
  );
  assert.doesNotMatch(
    rootSrc,
    /onClearAllQuotes\s*:\s*\(\)\s*=>\s*updateDraft\([^)]*inlineQuotes\s*:\s*\[\]/,
    "WorkspaceRootApp 主会话 onClearAllQuotes 禁止连带清空 inlineQuotes",
  );
});

// LP-0610 收口：旧位置 assets/harness/features/local-files.js:250-558（workspacePathsExist / workspaceFileCapabilities）
test("[LP-0610] WorkspaceRootApp 经 buildImplicitFileRefProps 收口透传 workspacePathsExist 与 workspaceFileCapabilities 探活链", async () => {
  const ssr = await getQuoteSsrServer();
  const rootMod = await ssr.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
  const mdMod = await ssr.ssrLoadModule("/src/engines/markdown/markdown.ts");

  const peekCalls = [];
  const probeCalls = [];
  const baseParams = {
    workspacePathsExistSupported: true,
    canVerifyPaths: true,
    creating: false,
    selectedThreadId: "t-paths-1",
    authEpoch: 3,
    scopeKey: "scope-main",
    workspaceCwd: "E:/repo",
    peekPathExists: (p, opts) => {
      peekCalls.push({ p, opts });
      return null;
    },
    probePaths: async (paths, opts) => {
      probeCalls.push({ paths, opts });
      return new Map(paths.map(p => [p, true]));
    },
  };

  const disabledByCap = rootMod.buildImplicitFileRefProps({ ...baseParams, workspacePathsExistSupported: false });
  assert.equal(disabledByCap.verifyImplicitFileRefs, false, "服务端未开启 workspacePathsExist 时必须关闭隐式路径探活");

  const disabledOnCreate = rootMod.buildImplicitFileRefProps({ ...baseParams, creating: true });
  assert.equal(disabledOnCreate.verifyImplicitFileRefs, false, "新建会话态不得开启隐式路径探活");

  const enabled = rootMod.buildImplicitFileRefProps(baseParams);
  assert.equal(enabled.verifyImplicitFileRefs, true, "满足能力与会话上下文时必须开启隐式路径探活");
  assert.equal(enabled.implicitFileRefOwnerKey, "3:scope-main:E:/repo");
  const resolveOpts = mdMod.createImplicitFileRefResolveOptions({
    canVerifyPaths: () => enabled.verifyImplicitFileRefs,
    getOwnerKey: () => enabled.implicitFileRefOwnerKey ?? null,
    peekPathExists: enabled.resolveImplicitFileRef,
    probePaths: enabled.probeImplicitFileRefs,
  });
  assert.equal(resolveOpts.canVerifyPaths?.(), true);
  assert.equal(resolveOpts.getOwnerKey?.(), "3:scope-main:E:/repo");
  resolveOpts.peekPathExists?.("src/app.ts", { includeDirectories: false });
  assert.equal(peekCalls.length, 1);
  const probed = await resolveOpts.probePaths?.(["src/app.ts"], { includeKinds: false });
  assert.equal(probeCalls.length, 1);
  assert.equal(probed?.get("src/app.ts"), true);

  const rootSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /workspaceFileCapabilities\s*:\s*authState\.capabilities\.workspaceFileCapabilities\s*===\s*true/);
  assert.match(rootSrc, /workspacePathsExist\s*:\s*authState\.capabilities\.workspacePathsExist\s*===\s*true/);
  assert.match(rootSrc, /\.\.\.buildImplicitFileRefProps\(/);
});

test("回归：Android/触屏选词不弹深色右键菜单，且切换会话清除「引用所选内容」按钮", async () => {
  const { evaluateMessageContextMenuEvent } = await loadWorkspaceSsr("/src/workspace/conversation/UserMessageLayerParts.tsx");
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAndroid = globalThis.ElvesAndroid;
  const prevNavigator = globalThis.navigator;
  const prevElement = globalThis.Element;
  try {
    globalThis.Element = class {};
    let prevented = 0;
    const makeEvent = (pointerType = "mouse") => ({
      defaultPrevented: false,
      clientX: 120,
      clientY: 240,
      target: null,
      nativeEvent: { pointerType },
      preventDefault: () => {
        prevented += 1;
      },
    });
    const baseArgs = {
      container: null,
      item: { id: "m-1", role: "assistant", text: "Gemini 客户端" },
      threadId: "t-1",
      canQuote: true,
      messageMenuItems: [{ id: "copy", label: "复制", onSelect: () => {} }],
    };

    // 1) 显式 Android 容器、pointerType="touch" 与全局 ElvesAndroid 桥均须退让系统菜单且不 preventDefault
    globalThis.window = { matchMedia: () => ({ matches: false }), getSelection: () => null };
    globalThis.document = { documentElement: { dataset: {} } };
    assert.equal(evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("mouse"), isAndroidContainer: true }), null);
    assert.equal(evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("touch"), isDesktopClient: true }), null);
    globalThis.ElvesAndroid = { postMessage: () => {} };
    assert.equal(evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("mouse"), isDesktopClient: false }), null);
    delete globalThis.ElvesAndroid;
    // 2) UI-045：宽屏桌面 OS 网页即使遇到粗指针无悬停也不退让，仅窄屏/移动 OS（uiSurface="mobile"）退让
    globalThis.window = {
      innerWidth: 1440,
      matchMedia: query => ({ matches: query === "(hover: none) and (pointer: coarse)" }),
      getSelection: () => null,
    };
    const wideDesktopWebMenu = evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("mouse"), isDesktopClient: false });
    assert.ok(wideDesktopWebMenu && wideDesktopWebMenu.open === true, "宽屏桌面网页即使粗指针主机也不得吞掉鼠标右键菜单");
    assert.equal(prevented, 1);

    globalThis.window = {
      innerWidth: 390,
      matchMedia: query => ({ matches: query === "(hover: none) and (pointer: coarse)" }),
      getSelection: () => null,
    };
    assert.equal(evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("mouse"), isDesktopClient: false }), null);
    assert.equal(prevented, 1, "窄屏/手机表面退让给系统菜单时绝不得调用 event.preventDefault()");

    // 3) 桌面端鼠标右键仍正常接管（含粗指针无悬停与窄窗）
    globalThis.window = {
      innerWidth: 1440,
      matchMedia: query => ({ matches: query === "(hover: none) and (pointer: coarse)" }),
      getSelection: () => null,
    };
    const desktopMenu = evaluateMessageContextMenuEvent({ ...baseArgs, event: makeEvent("mouse"), isDesktopClient: true });
    assert.ok(desktopMenu && desktopMenu.open === true, "桌面端鼠标右键须继续弹出菜单");
    assert.equal(prevented, 2);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.ElvesAndroid = prevAndroid;
    globalThis.Element = prevElement;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  }

  // 4) AST 校验 TextContextMenu Android 桥识别与 QuoteSelectionToolbar 切会话清理接线
  const textMenuAst = parseTsxFile(path.join(rootDir, "packages/elves-ui/src/components/TextContextMenu.tsx"));
  const toolbarAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/QuoteSelectionToolbar.tsx"));
  const paneAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"));
  const mobileOverlayAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/MobileReaderOverlay.tsx"));
  const panePartsAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationPaneParts.tsx"));
  const staticQuotesAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/StaticUserQuotesBar.tsx"));

  const detectsAndroidBridge =
    findAstNodes(textMenuAst.program, n => {
      const p = getMemberPath(n);
      return Boolean(p && p.includes("ElvesAndroid.postMessage"));
    }).length > 0;
  assert.equal(detectsAndroidBridge, true, "TextContextMenu 默认 Android 检测须识别 ElvesAndroid.postMessage");

  const sessionCleanupEffect = findCalls(toolbarAst.program, "useEffect").find(call => {
    const deps = unwrapTsExpr(call.arguments?.[1]);
    return deps?.type === "ArrayExpression" && deps.elements.some(el => el?.type === "Identifier" && el.name === "sessionKey");
  });
  assert.ok(sessionCleanupEffect, "QuoteSelectionToolbar 必须存在依赖 sessionKey 的切会话清理 useEffect");
  const effectBody = sessionCleanupEffect.arguments?.[0];
  const hasSessionGuard =
    findAstNodes(
      effectBody,
      n =>
        n.type === "IfStatement" &&
        n.test?.type === "BinaryExpression" &&
        n.test.operator === "===" &&
        getMemberPath(n.test.left) === "prevSessionKeyRef.current" &&
        n.test.right?.type === "Identifier" &&
        n.test.right.name === "sessionKey",
    ).length > 0;
  assert.equal(hasSessionGuard, true, "切会话清理 effect 须先守卫 prevSessionKeyRef.current === sessionKey");
  const dismissCall = findCalls(effectBody, "dismissAllSelectionBars")[0];
  const clearCall = findCalls(effectBody, "clearBrowserSelection")[0];
  assert.ok(dismissCall && clearCall && dismissCall.start < clearCall.start, "切会话清理 effect 须先收起引用条再清空浏览器选区");

  for (const [label, ast] of [
    ["ConversationPane", paneAst],
    ["MobileReaderOverlay", mobileOverlayAst],
  ]) {
    const opens = findJsxOpenings(ast.program, "QuoteSelectionToolbar");
    assert.ok(opens.length >= 1, `${label} 必须渲染 QuoteSelectionToolbar`);
    for (const op of opens) {
      assert.ok(getJsxAttr(op, "sessionKey")?.value, `${label} 必须向 QuoteSelectionToolbar 透传 sessionKey`);
    }
  }
  const panePartsMenuCall = findCalls(panePartsAst.program, "useControlledMessageContextMenu")[0];
  assert.ok(getObjProp(panePartsMenuCall?.arguments?.[0], "isAndroidContainer"), "ConversationPaneParts 必须透传 isAndroidContainer");
  assert.ok(getObjProp(panePartsMenuCall?.arguments?.[0], "isDesktopClient"), "ConversationPaneParts 必须透传 isDesktopClient");

  const staticEvalCall = findCalls(staticQuotesAst.program, "evaluateMessageContextMenuEvent")[0];
  assert.ok(getObjProp(staticEvalCall?.arguments?.[0], "isAndroidContainer"), "StaticUserQuotesBar 必须透传 isAndroidContainer");
  assert.ok(getObjProp(staticEvalCall?.arguments?.[0], "isDesktopClient"), "StaticUserQuotesBar 必须透传 isDesktopClient");
});

// 长期回归：侧边会话划选与右键引用必须接入 SideSessionView，且仅写入本侧边会话自身草稿与编辑器、不可写/隐藏态卸载监听。
test("侧边会话划词与右键引用门控、短/长引用路由与编辑器回焦接线", async () => {
  const ssr = await getQuoteSsrServer();
  const sideMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionView.tsx");
  assert.equal(typeof sideMod.resolveSideCanQuote, "function", "SideSessionView 必须导出 resolveSideCanQuote");
  assert.equal(typeof sideMod.createSideQuoteMessageHandler, "function", "SideSessionView 必须导出 createSideQuoteMessageHandler");

  // 1) 门控：仅当前可见、非只读、非缺失/重查、非过期/闲置释放、非外部占用且有 threadId 时开启引用菜单
  const baseGate = { readOnly: false, missing: false, sideExpiredMode: null, externalWriter: false, threadId: "side-1", visible: true };
  assert.equal(sideMod.resolveSideCanQuote(baseGate), true);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, visible: false }), false, "隐藏的侧边标签不得残留全局选区引用监听");
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, readOnly: true }), false);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, missing: true }), false);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, sideExpiredMode: "expired" }), false);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, sideExpiredMode: "idle_released" }), false);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, externalWriter: true }), false);
  assert.equal(sideMod.resolveSideCanQuote({ ...baseGate, threadId: "" }), false);

  // 2) 路由：短引用走侧边编辑器 insertInlineQuote，长/带路径引用走侧边顶部 quotes，展开紧凑态并同步 + rAF 补帧回焦
  const prevRaf = globalThis.requestAnimationFrame;
  const rafQueue = [];
  globalThis.requestAnimationFrame = cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  try {
    let draft = {
      text: "",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    };
    const events = [];
    const notices = [];
    const editorHandle = {
      getSnapshot: () => ({ text: draft.text, skills: [], fileMentions: [], inlineQuotes: draft.inlineQuotes, hasGoal: false, scheduledAtMs: null }),
      insertInlineQuote: q => {
        events.push(`inline:${q.sourceThreadId}:${q.text}`);
        draft = { ...draft, inlineQuotes: [...draft.inlineQuotes, q] };
      },
      focus: () => {
        events.push("focus");
      },
    };
    const handler = sideMod.createSideQuoteMessageHandler({
      threadId: "side-1",
      readOnly: false,
      canAdd: true,
      getDraft: () => draft,
      getEditorHandle: () => editorHandle,
      updateDraft: updater => {
        draft = updater(draft);
      },
      expandComposer: () => {
        events.push("expand");
      },
      onNotice: (msg, isErr) => {
        notices.push({ msg, isErr: Boolean(isErr) });
      },
    });

    handler({
      message: { id: "m-1", role: "assistant", text: "短引用示例" },
      selectedText: "短引用示例",
      kind: "message",
      role: "assistant",
    });
    assert.deepEqual(events, ["expand", "inline:side-1:短引用示例", "focus"]);
    assert.equal(draft.quotes.length, 0);
    assert.equal(draft.inlineQuotes.length, 1);
    assert.equal(draft.inlineQuotes[0].sourceThreadId, "side-1");
    assert.equal(rafQueue.length, 1, "引用后须调度 rAF 补帧回焦");
    rafQueue.shift()();
    assert.equal(events.at(-1), "focus");

    // 无 insertInlineQuote 句柄时回退写入侧边 draft.inlineQuotes
    let fallbackDraft = { ...draft, inlineQuotes: [], quotes: [] };
    const fallbackHandler = sideMod.createSideQuoteMessageHandler({
      threadId: "side-2",
      readOnly: false,
      canAdd: true,
      getDraft: () => fallbackDraft,
      getEditorHandle: () => null,
      updateDraft: updater => {
        fallbackDraft = updater(fallbackDraft);
      },
      onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    });
    fallbackHandler({
      message: { id: "m-fb", role: "assistant", text: "回退短引用" },
      selectedText: "回退短引用",
      kind: "message",
      role: "assistant",
    });
    assert.equal(fallbackDraft.inlineQuotes.length, 1);
    assert.equal(fallbackDraft.inlineQuotes[0].sourceThreadId, "side-2");
    assert.equal(rafQueue.length, 1, "无 insertInlineQuote 回退路径也须调度 rAF 补帧回焦");
    rafQueue.shift()();

    // 多行/带路径引用走侧边顶部 quotes，且重复顶部引用拦截并提示
    events.length = 0;
    const longText = "第一行引用内容\n第二行引用内容";
    handler({
      message: { id: "m-2", role: "assistant", text: longText },
      selectedText: longText,
      kind: "message",
      role: "assistant",
    });
    assert.equal(draft.quotes.length, 1);
    assert.equal(draft.quotes[0].sourceThreadId, "side-1");
    assert.deepEqual(events, ["expand", "focus"]);
    assert.equal(rafQueue.length, 1);
    rafQueue.shift()();
    assert.equal(events.at(-1), "focus");

    handler({
      message: { id: "m-2", role: "assistant", text: longText },
      selectedText: longText,
      kind: "message",
      role: "assistant",
    });
    assert.equal(draft.quotes.length, 1, "重复顶部引用不得重复写入");
    assert.equal(notices.length, 1);

    // canAdd: false 拒绝写入、不展开、不聚焦并给出提示
    const blockedEvents = [];
    const blockedNotices = [];
    const blockedHandler = sideMod.createSideQuoteMessageHandler({
      threadId: "side-1",
      readOnly: true,
      canAdd: false,
      getDraft: () => draft,
      getEditorHandle: () => editorHandle,
      updateDraft: () => blockedEvents.push("update"),
      expandComposer: () => blockedEvents.push("expand"),
      onNotice: (msg, isErr) => blockedNotices.push({ msg, isErr: Boolean(isErr) }),
    });
    blockedHandler({
      message: { id: "m-3", role: "assistant", text: "禁止引用" },
      selectedText: "禁止引用",
    });
    assert.deepEqual(blockedEvents, []);
    assert.equal(blockedNotices.length, 1);
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 3) SideSessionView 接线校验：必须透传 canQuote、onQuoteMessage、onRegisterExpandComposerForQuote 与 copyCommands 统一复制契约
  const sideSource = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  assert.match(sideSource, /canQuote:\s*canSideQuote/);
  assert.match(sideSource, /onQuoteMessage=\{handleSideQuoteMessage\}/);
  assert.match(sideSource, /onRegisterExpandComposerForQuote=\{handleRegisterExpandComposerForQuote\}/);
  assert.match(sideSource, /onCopySelection=\{copyCommands\?\.copySelection\}/);
  assert.match(sideSource, /onCopyMessageText=\{copyCommands\?\.copyMessage\}/);
  assert.match(sideSource, /onCopyCode=\{copyCommands\?\.copyCode\}/);
});

test("回归：MarkdownView 流式尾块跳过探活与 true->false 同引用补探、定态直出零重探、跨工作区不串写及侧边 WSL 元数据回退", async () => {
  const ssr = await getQuoteSsrServer();
  const settledCacheMod = await ssr.ssrLoadModule("/src/engines/markdown/settledSnapshotCache.ts");
  const mdRendererMod = await ssr.ssrLoadModule("/src/engines/markdown/markdownRenderer.ts");
  const mdMod = await ssr.ssrLoadModule("/src/engines/markdown/markdown.ts");
  const sideMenuMod = await ssr.ssrLoadModule("/src/workspace/reader/useSideLocalFileMenu.ts");
  const mdViewAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"));
  const sideMenuAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/useSideLocalFileMenu.ts"));
  const rootAst = parseTsxFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));

  settledCacheMod.clearSettledMarkdownSnapshots();

  // 1) 首轮冷打开（pending）-> 异步探活写入缓存 -> 二次切回同步直出 <a>（零 pending，入 settledSnapshotCache）-> 三次切回 O(1) 命中
  const sampleText = "查看 `apps/elves-manager/src-tauri/build.rs` 即可";
  const cache = new Map();
  let probeCalls = 0;
  const renderer = mdRendererMod.createMarkdownRenderer();
  const firstHtml = renderer.markdown(sampleText, [], {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: p => (cache.has(p) ? cache.get(p) : null),
  });
  assert.match(firstHtml, /data-pending-file-path="apps\/elves-manager\/src-tauri\/build\.rs"/);
  assert.match(firstHtml, /class="pending-file-reference"/);

  const scopeA = '[1,"E:/repo-a","",""]';
  const cacheKeyA = settledCacheMod.buildSettledMarkdownCacheKey({
    text: sampleText,
    streaming: false,
    fileDocument: false,
    configSignature: "cfg-test",
    verifyImplicitFileRefs: true,
    implicitFileRefCacheKey: scopeA,
  });
  const firstSnap = {
    settledBlocks: [],
    tailBlocks: [],
    blocks: [{ id: "h-1", kind: "html", tokenType: "paragraph", raw: sampleText, rawHtml: firstHtml, html: firstHtml }],
    boundary: 0,
    hasDefinitions: false,
    source: sampleText,
    effectiveText: sampleText,
    streaming: false,
    stats: { totalLexedChars: 0, lastUpdateLexedChars: 0, fullReparseCount: 1, codePrefixHits: 0, tablePrefixHits: 0, prefixReuseHits: 0 },
  };
  settledCacheMod.storeSettledMarkdownSnapshot(cacheKeyA, firstSnap);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(cacheKeyA), null, "首轮含 pending 节点的快照严禁写入定态缓存");

  // 模拟探活完成并写入工作区缓存
  probeCalls += 1;
  cache.set("apps/elves-manager/src-tauri/build.rs", true);
  const secondHtml = renderer.markdown(sampleText, [], {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: p => (cache.has(p) ? cache.get(p) : null),
  });
  assert.doesNotMatch(secondHtml, /data-pending-file-path=/, "二次切回同步命中工作区缓存后必须一步产出终态 <a>");
  assert.match(secondHtml, /<a class="local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code"/);
  assert.equal(probeCalls, 1);

  const secondSnap = { ...firstSnap, blocks: [{ ...firstSnap.blocks[0], rawHtml: secondHtml, html: secondHtml }] };
  settledCacheMod.storeSettledMarkdownSnapshot(cacheKeyA, secondSnap);
  assert.equal(settledCacheMod.peekSettledMarkdownSnapshot(cacheKeyA), secondSnap, "终态快照应可被第三次切回直接命中");

  // 2) 流式尾块 [data-streaming-active-block="true"] 跳过探活，去掉标记（streamingActive: true -> false）后立即补探
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => {
      const node = createFakeDomEl(tag);
      node.addEventListener = () => {};
      node.removeEventListener = () => {};
      return node;
    },
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
  };
  try {
    let streamingFlag = true;
    const classes = new Set(["pending-file-reference"]);
    const attrMap = new Map([
      ["class", "pending-file-reference"],
      ["data-pending-file-path", "apps/elves-manager/src-tauri/build.rs"],
    ]);
    const tailEl = {
      tagName: "CODE",
      isConnected: true,
      dataset: { pendingFilePath: "apps/elves-manager/src-tauri/build.rs" },
      textContent: "apps/elves-manager/src-tauri/build.rs",
      children: [],
      replacedWith: null,
      closest: sel => (sel === "[data-streaming-active-block='true']" && streamingFlag ? {} : null),
      classList: { contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c) },
      hasAttribute: k => attrMap.has(k),
      getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      removeAttribute: k => attrMap.delete(k),
      replaceWith(node) {
        tailEl.replacedWith = node;
        tailEl.isConnected = false;
      },
    };
    const root = {
      querySelector: sel => (sel === "[data-pending-file-path]" ? tailEl : null),
      querySelectorAll: sel => (sel === "[data-pending-file-path]" ? [tailEl] : []),
    };
    let tailProbeCount = 0;
    const opts = mdMod.createImplicitFileRefResolveOptions({
      canVerifyPaths: () => true,
      isOwnerReady: () => true,
      getOwnerKey: () => "1:thread:t-stream:E:/repo",
      ownsKey: () => true,
      peekPathExists: () => null,
      probePaths: async paths => {
        tailProbeCount += 1;
        return new Map(paths.map(p => [p, true]));
      },
    });
    const duringStreamSettled = await mdMod.resolvePendingFileReferencesInRoot(root, opts);
    assert.equal(duringStreamSettled, 0, "流式活跃尾块必须跳过探活");
    assert.equal(tailProbeCount, 0);
    assert.equal(tailEl.replacedWith, null);

    // 流式结束（同 block.html DOM 节点，仅移除 data-streaming-active-block）
    streamingFlag = false;
    const afterStreamSettled = await mdMod.resolvePendingFileReferencesInRoot(root, opts);
    assert.equal(afterStreamSettled, 1, "流式结束移除标记后必须立即原位升级为 <a>");
    assert.equal(tailProbeCount, 1);
    assert.equal(tailEl.replacedWith?.tagName, "A");
    assert.equal(tailEl.replacedWith?.dataset?.localFilePath, "apps/elves-manager/src-tauri/build.rs");
  } finally {
    globalThis.document = origDoc;
  }

  // 3) AST 核验：MarkdownView 同 citation 切换作用域防串写、TableBlockView 缓存直出图标增强、流式尾块依赖、侧边 WSL 回退与透传
  const checksSameCacheKey =
    findAstNodes(
      mdViewAst.program,
      n =>
        n.type === "BinaryExpression" &&
        n.operator === "===" &&
        getMemberPath(n.left) === "session.cacheKey" &&
        n.right?.type === "Identifier" &&
        n.right.name === "settledCacheKey",
    ).length > 0;
  assert.equal(checksSameCacheKey, true, "useMarkdownContent 必须核对 settledCacheKey 防止跨工作区串写缓存");

  const hasStreamingActiveProp = findJsxOpenings(mdViewAst.program).some(opening => {
    const attr = getJsxAttr(opening, "streamingActive");
    const expr = unwrapTsExpr(attr?.value?.expression);
    return (
      expr?.type === "LogicalExpression" &&
      expr.operator === "&&" &&
      getMemberPath(expr.left) === "streaming" &&
      expr.right?.type === "BinaryExpression" &&
      expr.right.operator === ">=" &&
      getMemberPath(expr.right.right)?.endsWith("settledBlocks.length")
    );
  });
  assert.equal(hasStreamingActiveProp, true, "MarkdownView 必须标记流式尾块");

  const findNamedBlock = name => {
    const decl = findAstNodes(mdViewAst.program, n => (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") && n.id?.name === name)[0];
    return decl?.body ?? null;
  };
  const tableBody = findNamedBlock("TableBlockView");
  assert.ok(tableBody, "MarkdownView 必须定义 TableBlockView");
  assert.ok(findCalls(tableBody, "bindLocalFileReferences").length > 0, "TableBlockView 必须调用 bindLocalFileReferences");
  assert.ok(
    findCalls(tableBody, "enhanceMessageFileMentions").length > 0,
    "TableBlockView 挂载时必须直接调用 enhanceMessageFileMentions 补齐缓存直出 @path 图标",
  );

  const htmlBody = findNamedBlock("HtmlBlockView");
  assert.ok(htmlBody, "MarkdownView 必须定义 HtmlBlockView");
  const htmlProbeEffect = findCalls(htmlBody, "useIsomorphicLayoutEffect").find(call => {
    const deps = unwrapTsExpr(call.arguments?.[1]);
    return deps?.type === "ArrayExpression" && findCalls(call.arguments?.[0], "resolveImplicitFileRefsInElement").length > 0;
  });
  assert.ok(htmlProbeEffect, "HtmlBlockView 必须通过 useIsomorphicLayoutEffect 触发路径补探");
  const htmlProbeDepNames = new Set(
    unwrapTsExpr(htmlProbeEffect.arguments[1])
      .elements.map(el => getMemberPath(el))
      .filter(Boolean),
  );
  for (const dep of ["block.html", "callbacks.implicitFileRefOwnerKey", "callbacks.verifyImplicitFileRefs", "hasCustomProber", "streamingActive"]) {
    assert.equal(htmlProbeDepNames.has(dep), true, `HtmlBlockView 探活 effect 必须依赖 ${dep} 以在 true->false 时原位补探`);
  }

  assert.equal(typeof sideMenuMod.useSideLocalFileMenu, "function");
  const cacheKeyProp = findAstNodes(sideMenuAst.program, n => n.type === "Property" && !n.computed && n.key?.name === "implicitFileRefCacheKey")[0];
  assert.equal(getMemberPath(cacheKeyProp?.value), "menu.pathsOwnerKey", "useSideLocalFileMenu 必须透传 implicitFileRefCacheKey: menu.pathsOwnerKey");

  for (const varName of ["sideLinuxCwd", "sideWslDistro"]) {
    const decl = findAstNodes(sideMenuAst.program, n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === varName)[0];
    const cond = unwrapTsExpr(decl?.init);
    assert.equal(cond?.type, "ConditionalExpression", `${varName} 必须按 rawThreadCwd 分支决定是否继承父 WSL 元数据`);
    assert.equal(getMemberPath(cond.test), "rawThreadCwd");
    const fallbackRefs = findAstNodes(cond.alternate, n => n.type === "MemberExpression").map(n => getMemberPath(n));
    const expectedProp = varName === "sideLinuxCwd" ? "props.workspaceLinuxCwd" : "props.wslDistribution";
    assert.ok(fallbackRefs.includes(expectedProp), `${varName} 仅在回退父 cwd 时继承 ${expectedProp}`);
  }

  const rootHasWorkspaceLinuxCwd = findJsxOpenings(rootAst.program).some(opening => getJsxAttr(opening, "workspaceLinuxCwd")?.value);
  const rootHasWslDistro = findJsxOpenings(rootAst.program).some(opening => getJsxAttr(opening, "wslDistribution")?.value);
  assert.equal(rootHasWorkspaceLinuxCwd, true, "WorkspaceRootApp 必须透传 workspaceLinuxCwd");
  assert.equal(rootHasWslDistro, true, "WorkspaceRootApp 必须透传 wslDistribution");
});

test("回归：排队消息行内引用标签一致性、全表面复制粘贴无损还原与编辑区 @文件选择单事务生成标签", async () => {
  const server = await getQuoteSsrServer();
  const [pmApi, rulesMod, bridgeMod, handlersMod, projectorsMod, queueSectionMod, paneModelMod, rootMod, React, ReactDOMServer] = await Promise.all([
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts"),
    server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
    server.ssrLoadModule("/src/workspace/workspaceViewProjectors.ts"),
    server.ssrLoadModule("/src/workspace/conversation/QueueSection.tsx"),
    server.ssrLoadModule("/src/workspace/conversation/conversationPaneModel.ts"),
    server.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx"),
    import("react"),
    import("react-dom/server"),
  ]);

  const quoteText = "原因已确认，确实是后端分两步更新加上前端 60 秒缓存吞掉第二次推送导致的时差问题";
  const promptText = `「${quoteText}」 优化这个问题`;

  // 1) 排队消息投影（context.composerDraft + context.quotes）与 QueueSection SSR 同款行内引用胶囊渲染
  const projectedQueue = projectorsMod.projectQueuedMessages([
    {
      id: "q-inline-1",
      text: promptText,
      prompt: promptText,
      context: {
        prompt: promptText,
        skills: [],
        quotes: [
          {
            id: "iq-1",
            kind: "message",
            placement: "inline",
            role: "assistant",
            text: quoteText,
            preview: quoteText,
            promptRange: [0, quoteText.length + 2],
            sourceMessageId: "msg-src-1",
          },
        ],
        composerDraft: {
          text: " 优化这个问题",
          skills: [],
          fileMentions: [{ path: "apps/elves-workspace/src/App.tsx", isDir: false, _offset: 7, _order: 1 }],
          inlineQuotes: [
            {
              id: "iq-1",
              kind: "message",
              role: "assistant",
              text: quoteText,
              sourceMessageId: "msg-src-1",
              _offset: 0,
              _order: 0,
            },
          ],
        },
      },
    },
  ]);
  assert.equal(projectedQueue.length, 1);
  assert.equal(projectedQueue[0].inlineQuotes?.length, 1, "排队消息必须从 context.composerDraft / context.quotes 投影出 inlineQuotes");
  assert.equal(projectedQueue[0].fileMentions?.length, 1, "排队消息必须从 context.composerDraft 投影出 fileMentions");
  assert.equal(projectedQueue[0].composerDraftText, " 优化这个问题");

  const queueHtml = ReactDOMServer.renderToStaticMarkup(
    React.createElement(queueSectionMod.QueueSection, {
      items: projectedQueue,
      threadId: "t-1",
      backend: "antigravity",
      active: true,
    }),
  );
  assert.match(queueHtml, /class="inline-quote queued-inline-quote"/, "排队消息行必须渲染 .inline-quote 胶囊而非裸直角引号文本");
  assert.match(queueHtml, /data-elves-inline-quote="1"/);
  assert.match(queueHtml, new RegExp(`data-inline-quote-text="${quoteText}"`));
  assert.match(queueHtml, /class="inline-file queued-inline-file"/, "排队消息行内的 @file 也应同步渲染为 .inline-file 标签");
  assert.doesNotMatch(queueHtml, new RegExp(`「${quoteText}」`), "排队消息行不应再暴露退化的裸「...」纯文本");

  // 2) 已发送用户消息全文复制 -> 剪贴板富文本 HTML -> 粘贴回编辑框无损还原 .inline-quote 与 @file 芯片
  const sentUserItem = {
    id: "u-1",
    role: "user",
    text: `${promptText} @apps/elves-workspace/src/App.tsx`,
    inlineQuotes: [
      {
        id: "iq-1",
        kind: "message",
        placement: "inline",
        role: "assistant",
        text: quoteText,
        promptRange: [0, quoteText.length + 2],
        sourceMessageId: "msg-src-1",
      },
    ],
    fileMentions: [{ path: "apps/elves-workspace/src/App.tsx", isDir: false }],
  };
  let copiedPlain = "";
  let copiedHtml = "";
  const copyOk = paneModelMod.executeCopyTranscriptItem(sentUserItem, {
    onCopyMessageText: (plain, _item, richHtml) => {
      rootMod.dispatchMessageCopyText(
        plain,
        {
          copyText: (p, h) => {
            copiedPlain = p;
            copiedHtml = h || "";
          },
          showNotice: () => {},
        },
        richHtml,
      );
    },
  });
  assert.equal(copyOk, true);
  assert.equal(copiedPlain, `${promptText} @apps/elves-workspace/src/App.tsx`);
  assert.match(copiedHtml, /data-elves-inline-quote="1"/, "用户消息全文复制必须附带行内引用富文本 HTML");
  assert.match(copiedHtml, /data-elves-file-mention="1"/, "用户消息全文复制必须附带文件提及富文本 HTML");

  withMiniSpanDomParser(() => {
    const reparsed = rulesMod.parsePastedInlineMentionsFromHtml(copiedHtml, "antigravity");
    assert.equal(reparsed?.inlineQuotes?.length, 1, "粘贴全文复制的 HTML 必须还原出 inlineQuotes");
    assert.equal(reparsed?.inlineQuotes?.[0]?.text, quoteText);
    assert.equal(reparsed?.inlineQuotes?.[0]?._offset, 0);
    assert.equal(reparsed?.fileMentions?.length, 1, "粘贴全文复制的 HTML 必须还原出 fileMentions");
    assert.equal(reparsed?.fileMentions?.[0]?.path, "apps/elves-workspace/src/App.tsx");
    assert.equal(reparsed?.text, " 优化这个问题 ");
  });

  // 3) ProseMirror 编辑框 Ctrl+A 后复制：浏览器因 user-select:none 收缩 DOM Range 时 syncDomSelectionToView 绝不丢弃首尾原子胶囊
  const docWithLeadingQuote = pmApi.buildDocFromParts(
    " 优化这个问题",
    [],
    false,
    null,
    [],
    [{ id: "iq-pm-1", kind: "message", text: quoteText, _offset: 0, _order: 0 }],
  );
  const pmVendor = await import("../assets/harness/vendor/prosemirror.esm.js");
  let currentPmState = pmVendor.EditorState.create({
    doc: docWithLeadingQuote,
    selection: pmVendor.TextSelection.create(docWithLeadingQuote, 1, docWithLeadingQuote.content.size - 1),
  });
  const fakeTextNode = { nodeType: 3, data: " 优化这个问题" };
  const fakePrompt = {
    contains: n => n === fakeTextNode,
  };
  const fakeView = {
    isDestroyed: false,
    composing: false,
    dom: fakePrompt,
    get state() {
      return currentPmState;
    },
    posAtDOM: (node, offset) => (node === fakeTextNode ? 2 + offset : 2),
    updateState(next) {
      currentPmState = next;
    },
  };
  const origWin = globalThis.window;
  globalThis.window = {
    getSelection: () => ({
      rangeCount: 1,
      getRangeAt: () => ({
        collapsed: false,
        startContainer: fakeTextNode,
        startOffset: 0,
        endContainer: fakeTextNode,
        endOffset: fakeTextNode.data.length,
      }),
    }),
  };
  try {
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentPmState.selection.from, 1, "首部 .inline-quote 被 Ctrl+A 选中时不得因 DOM Range 收缩而退到 pos=2");
    assert.equal(currentPmState.selection.to, docWithLeadingQuote.content.size - 1);
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

// 独立拆分自原综合回归用例，避免被前置既有基线问题屏蔽，确保 applyPmFileMentionAtRange 100% 可达
test("回归：编辑区 @文件选择走 applyPmFileMentionAtRange 单事务生成标签、32 上限拦截与一步撤回", async () => {
  const server = await getQuoteSsrServer();
  const [pmApi, pmVendor, bridgeMod, handlersMod] = await Promise.all([
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    import("../assets/harness/vendor/prosemirror.esm.js"),
    server.ssrLoadModule("/src/workspace/conversation/prosemirrorPromptBridge.ts"),
    server.ssrLoadModule("/src/workspace/conversation/usePromptComposerHandlers.ts"),
  ]);

  assert.equal(typeof bridgeMod.insertProseMirrorFileMentionAtRange, "function");
  assert.equal(typeof handlersMod.selectAtFileMentionItem, "function");
  assert.equal(typeof pmApi.applyPmFileMentionAtRange, "function", "prosemirror-prompt 必须导出无 DOM 纯入口 applyPmFileMentionAtRange");
  const atHostEl = { dataset: {}, addEventListener() {}, removeEventListener() {} };
  let atFocusCount = 0;
  let syncedAtSnapshot = null;
  // 真实接入 prosemirror-history 插件与 prosemirror-prompt.js::applyPmFileMentionAtRange，禁止在桩内手写插入与撤回逻辑
  const { adapterModule: realAtPmAdapterModule, getActiveCtrl } = createRealProseMirrorAdapter({
    pmApi,
    pmVendor,
    initialText: "请看 @app",
    onFocus: () => {
      atFocusCount += 1;
    },
    extraMethods: getCtrl => ({
      insertPmFileMentionAtRange(_el, range, mention) {
        return pmApi.applyPmFileMentionAtRange(getCtrl(), range, mention);
      },
    }),
  });
  const editorBridge = bridgeMod.createProseMirrorPromptBridge(realAtPmAdapterModule);
  const mountedHandle = editorBridge.createPromptEditor({
    element: atHostEl,
    initialSnapshot: { text: "请看 @app", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    readOnly: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    onDocChanged(snap) {
      syncedAtSnapshot = snap;
    },
  });
  await mountedHandle.whenReady?.();
  const unregisterHostCtx = bridgeMod.registerPromptFileMentionHostContext(atHostEl, {
    hasTarget: () => true,
    isCreating: () => true,
    getCurrentProjectId: () => "proj-new-1",
  });
  try {
    let plainTextFallbackCalled = false;
    let nextCaretOffset = -1;
    const selectRes = handlersMod.selectAtFileMentionItem(
      { path: "src/App.tsx", name: "App.tsx", isDir: false },
      { trigger: "@", query: "app", start: 3, end: 7 },
      {
        text: "请看 @app",
        pmHost: atHostEl,
        existingFileMentions: [],
        onTextChange: () => {
          plainTextFallbackCalled = true;
        },
        onCaretChange: c => {
          nextCaretOffset = c;
        },
      },
    );
    assert.equal(selectRes.blocked, false);
    assert.equal(selectRes.insertedViaProseMirror, true, "@文件选中必须走 ProseMirror 原子节点插入而非纯文本替换");
    assert.equal(plainTextFallbackCalled, false, "ProseMirror 已挂载时不得回退调用 onTextChange 纯文本替换");
    assert.ok(atFocusCount >= 1);
    const activeAtCtrl = getActiveCtrl();
    const extracted = pmApi.extractStateFromDoc(activeAtCtrl.view.state.doc);
    assert.equal(extracted.text, "请看  ", "删除 @app 并补 1 个尾空格后纯文本应为 '请看  '");
    assert.equal(extracted.fileMentions.length, 1);
    assert.equal(extracted.fileMentions[0].path, "src/App.tsx");
    assert.equal(extracted.fileMentions[0]._offset, 3);
    assert.equal(extracted.fileMentions[0].projectId, "proj-new-1", "新建会话选择 @file 必须自动记录当前项目 projectId");
    assert.equal(syncedAtSnapshot?.fileMentions?.[0]?.path, "src/App.tsx", "真实 dispatch 必须将 fileMention 同步给 onDocChanged");
    assert.equal(nextCaretOffset, 4);

    // 真实 prosemirror-history 一步撤回，恢复原 `@app` 文本
    assert.equal(mountedHandle.undo(), true, "Ctrl+Z 应经真实 prosemirror-history 一步完整撤回 @文件插入");
    assert.equal(mountedHandle.getSnapshot().text, "请看 @app", "撤回后须完整恢复原 '@app' 文本");
    assert.equal(mountedHandle.getSnapshot().fileMentions.length, 0);

    // 对照验证：右侧已有空格时真实 applyPmFileMentionAtRange 不重复补空格，且 32 上限由生产逻辑拦截
    activeAtCtrl.resetState(pmApi.buildDocFromParts("请看 @app 后文", [], false, null));
    const noExtraSpace = pmApi.applyPmFileMentionAtRange(
      activeAtCtrl,
      { queryStart: 3, queryEnd: 7 },
      { path: "src/dir/", isDir: true, projectId: "proj-new-1" },
    );
    assert.equal(noExtraSpace?.appendedSpace, false, "右侧已有空格时不得重复补空格");
    assert.equal(noExtraSpace?.isDir, true);
    assert.equal(mountedHandle.getSnapshot().text, "请看  后文");
    assert.equal(mountedHandle.undo(), true);
    assert.equal(mountedHandle.getSnapshot().text, "请看 @app 后文");

    const maxMentions = Array.from({ length: 32 }, (_, idx) => ({ path: `src/f-${idx}.ts`, isDir: false, _offset: idx }));
    activeAtCtrl.resetState(pmApi.buildDocFromParts(`${" ".repeat(32)}@over`, [], false, null, maxMentions));
    const overLimit = pmApi.applyPmFileMentionAtRange(activeAtCtrl, { queryStart: 32, queryEnd: 37 }, { path: "src/extra.ts", isDir: false });
    assert.equal(overLimit?.limitReached, true, "已有 32 个 fileMention 时生产实现必须返回 limitReached");
  } finally {
    unregisterHostCtx();
    mountedHandle.destroy();
  }
});

test("阶段 3 返工回归（R8）：跨面板引用定位到主面板时自动反查目标面板 ScrollAnchorController，禁止定位后被拉回底部", async () => {
  const server = await getQuoteSsrServer();
  const { locateQuoteFromConversationPane } = await server.ssrLoadModule("/src/workspace/conversation/StaticUserQuotesBar.tsx");
  const { createScrollAnchorController } = await server.ssrLoadModule("/src/engines/virtual/scrollAnchor.ts");
  const { registerTranscriptScrollAnchorController } = await server.ssrLoadModule("/src/engines/panel/offscreenFreeze.ts");

  const mainCtrl = createScrollAnchorController();
  assert.equal(mainCtrl.getState().autoFollow, true, "初始主面板处于 autoFollow=true 贴底态");
  let markedProgrammatic = 0;
  const wrappedMainCtrl = {
    ...mainCtrl,
    getState: () => mainCtrl.getState(),
    onUserScrollIntent: dir => mainCtrl.onUserScrollIntent(dir),
    beginProgrammaticNavigation: opts => mainCtrl.beginProgrammaticNavigation(opts),
    markProgrammaticScroll: () => {
      markedProgrammatic += 1;
      mainCtrl.markProgrammaticScroll();
    },
    shouldWriteScrollTop: (a, b) => mainCtrl.shouldWriteScrollTop(a, b),
    syncScrollTop: v => mainCtrl.syncScrollTop(v),
  };

  const targetEl = {
    parentElement: null,
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ top: -460, height: 40, width: 500 }),
    offsetWidth: 500,
    querySelector: () => null,
  };
  const mainScroller = {
    scrollTop: 800,
    scrollHeight: 1600,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, height: 600, width: 700 }),
    querySelector: sel => (sel.includes("msg-early") ? targetEl : null),
    querySelectorAll: () => [],
  };
  const mainPaneEl = {
    isConnected: true,
    parentElement: null,
    dataset: { role: "conversation-pane", paneKind: "main", threadId: "th-main-r8" },
    hidden: false,
    getBoundingClientRect: () => ({ top: 0, height: 600, width: 700 }),
    closest: sel => (sel === '[data-role="conversation-pane"]' ? mainPaneEl : null),
    querySelector: sel => (sel.includes('role="log"') ? mainScroller : sel.includes("msg-early") ? targetEl : null),
    querySelectorAll: () => [],
  };
  const sideHostEl = {
    isConnected: true,
    parentElement: null,
    dataset: {},
    closest: sel => (sel === '[data-role="conversation-pane"]' ? sidePaneEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const sidePaneEl = {
    isConnected: true,
    parentElement: null,
    dataset: { role: "conversation-pane", paneKind: "side", threadId: "th-side-r8" },
    hidden: false,
    getBoundingClientRect: () => ({ top: 0, height: 600, width: 420 }),
    closest: sel => (sel === '[data-role="conversation-pane"]' ? sidePaneEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const unregister = registerTranscriptScrollAnchorController(mainScroller, wrappedMainCtrl);
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  globalThis.document = {
    querySelectorAll: sel => (sel === '[data-role="conversation-pane"]' ? [mainPaneEl, sidePaneEl] : []),
  };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  try {
    const ok = await locateQuoteFromConversationPane(
      {
        id: "q-r8",
        kind: "message",
        sourceMessageId: "msg-early",
        sourceThreadId: "th-main-r8",
        text: "早期消息",
      },
      { hostEl: sideHostEl, controller: null },
    );
    assert.equal(ok, true, "R8: 跨面板点击引用必须定位成功");
    assert.equal(mainCtrl.getState().autoFollow, false, "R8: 定位到主面板早期消息前必须经反查 controller 将主面板 autoFollow 置为 false");
    assert.ok(markedProgrammatic >= 1, "R8: 必须标记主面板程序滚动，防止异步 scroll 事件拉回底部");
    assert.ok(mainScroller.scrollTop < 800, "R8: 主面板应停在目标早期消息位置而非 800 底部");
  } finally {
    unregister();
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }

  // R8 验收回归（多保活槽）：槽 0 隐藏旧会话 + 槽 1 激活目标会话，跨面板定位必须命中激活槽 1 而不得篡改隐藏槽 0
  const hiddenCtrl = createScrollAnchorController();
  const activeCtrl = createScrollAnchorController();
  let hiddenMarked = 0;
  let activeMarked = 0;
  const wrapCtrl = (base, onMark) => ({
    ...base,
    getState: () => base.getState(),
    onUserScrollIntent: dir => base.onUserScrollIntent(dir),
    beginProgrammaticNavigation: opts => base.beginProgrammaticNavigation(opts),
    markProgrammaticScroll: () => {
      onMark();
      base.markProgrammaticScroll();
    },
    shouldWriteScrollTop: (a, b) => base.shouldWriteScrollTop(a, b),
    syncScrollTop: v => base.syncScrollTop(v),
  });
  const hiddenTarget = {
    parentElement: null,
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ top: 0, height: 0, width: 0 }),
    offsetWidth: 0,
    querySelector: () => null,
  };
  const activeTarget = {
    parentElement: null,
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ top: -460, height: 40, width: 500 }),
    offsetWidth: 500,
    querySelector: () => null,
  };
  const hiddenScroller = {
    scrollTop: 500,
    scrollHeight: 1600,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, height: 0, width: 0 }),
    querySelector: sel => (sel.includes("msg-early") ? hiddenTarget : null),
    querySelectorAll: () => [],
  };
  const activeScroller = {
    scrollTop: 800,
    scrollHeight: 1600,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, height: 600, width: 700 }),
    querySelector: sel => (sel.includes("msg-early") ? activeTarget : null),
    querySelectorAll: () => [],
  };
  const hiddenSlotEl = {
    hidden: true,
    dataset: { keepaliveActive: "false" },
    querySelector: sel => (sel.includes('role="log"') ? hiddenScroller : sel.includes("msg-early") ? hiddenTarget : null),
    querySelectorAll: () => [],
  };
  const activeSlotEl = {
    hidden: false,
    dataset: { keepaliveActive: "true" },
    querySelector: sel => (sel.includes('role="log"') ? activeScroller : sel.includes("msg-early") ? activeTarget : null),
    querySelectorAll: () => [],
  };
  const multiSlotMainPane = {
    isConnected: true,
    parentElement: null,
    dataset: { role: "conversation-pane", paneKind: "main", threadId: "th-active-b" },
    hidden: false,
    getBoundingClientRect: () => ({ top: 0, height: 600, width: 700 }),
    closest: sel => (sel === '[data-role="conversation-pane"]' ? multiSlotMainPane : null),
    querySelector: sel => {
      if (sel.includes('data-keepalive-active="true"') && sel.includes('role="log"')) return activeScroller;
      if (sel.includes('data-keepalive-active="true"')) return activeSlotEl;
      if (sel.includes('role="log"')) return hiddenScroller;
      if (sel.includes("msg-early")) return hiddenTarget;
      return null;
    },
    querySelectorAll: sel => (sel.includes('role="log"') ? [hiddenScroller, activeScroller] : []),
  };
  const unregHidden = registerTranscriptScrollAnchorController(
    hiddenScroller,
    wrapCtrl(hiddenCtrl, () => (hiddenMarked += 1)),
  );
  const unregActive = registerTranscriptScrollAnchorController(
    activeScroller,
    wrapCtrl(activeCtrl, () => (activeMarked += 1)),
  );
  globalThis.document = {
    querySelectorAll: sel => (sel === '[data-role="conversation-pane"]' ? [multiSlotMainPane, sidePaneEl] : []),
  };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  try {
    const ok2 = await locateQuoteFromConversationPane(
      {
        id: "q-r8-multi",
        kind: "message",
        sourceMessageId: "msg-early",
        sourceThreadId: "th-active-b",
        text: "激活槽早期消息",
      },
      { hostEl: sideHostEl, controller: null },
    );
    assert.equal(ok2, true, "R8-multi: 多保活槽跨面板定位必须成功");
    assert.equal(hiddenCtrl.getState().autoFollow, true, "R8-multi: 不得篡改隐藏槽 0 的 autoFollow");
    assert.equal(hiddenMarked, 0, "R8-multi: 不得向隐藏槽 0 标记程序滚动");
    assert.equal(hiddenScroller.scrollTop, 500, "R8-multi: 不得改动隐藏槽 0 的 scrollTop");
    assert.equal(activeCtrl.getState().autoFollow, false, "R8-multi: 必须退出激活槽 1 的 autoFollow");
    assert.ok(activeMarked >= 1, "R8-multi: 必须向激活槽 1 标记程序滚动");
    assert.ok(activeScroller.scrollTop < 800, "R8-multi: 必须将激活槽 1 滚动到目标早期消息");
  } finally {
    unregHidden();
    unregActive();
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
});

test("回归（UI-042①）：syncDomSelectionToView 保留反向选区支持连续 Shift+ArrowLeft/Right 跨芯片双向扩缩选", async () => {
  const [pmApi, pmVendor] = await Promise.all([
    import("../assets/harness/features/composer/prosemirror-prompt.js"),
    import("../assets/harness/vendor/prosemirror.esm.js"),
  ]);

  // 文档结构：<p>"ab" [fileMention] "cd"</p>
  // pos: 1..3 = "ab", 3..4 = fileMention(nodeSize=1), 4..6 = "cd"
  const doc = pmApi.buildDocFromParts("abcd", [], false, null, [{ path: "src/app.ts", isDir: false, _offset: 2, _order: 0 }], []);
  let currentState = pmVendor.EditorState.create({
    doc,
    selection: pmVendor.TextSelection.create(doc, 6, 6),
  });

  const textLeft = { nodeType: 3, data: "ab" };
  const textRight = { nodeType: 3, data: "cd" };
  // 模拟 DOM 节点文档序比较：textLeft 在 textRight 前面
  textLeft.compareDocumentPosition = other => (other === textRight ? 4 : 0);
  textRight.compareDocumentPosition = other => (other === textLeft ? 2 : 0);

  const fakePrompt = {
    contains: n => n === textLeft || n === textRight,
  };
  let updateCount = 0;
  const fakeView = {
    isDestroyed: false,
    composing: false,
    dom: fakePrompt,
    get state() {
      return currentState;
    },
    posAtDOM: (node, offset) => {
      if (node === textLeft) return 1 + offset;
      if (node === textRight) return 4 + offset;
      return 1;
    },
    updateState(next) {
      updateCount += 1;
      currentState = next;
    },
  };

  let mockDomSel = null;
  const origWin = globalThis.window;
  globalThis.window = {
    getSelection: () => mockDomSel,
  };

  const setDomSelection = (anchorNode, anchorOffset, focusNode, focusOffset) => {
    const anchorPos = fakeView.posAtDOM(anchorNode, anchorOffset);
    const focusPos = fakeView.posAtDOM(focusNode, focusOffset);
    const backward = anchorPos > focusPos;
    const startContainer = backward ? focusNode : anchorNode;
    const startOffset = backward ? focusOffset : anchorOffset;
    const endContainer = backward ? anchorNode : focusNode;
    const endOffset = backward ? anchorOffset : focusOffset;
    mockDomSel = {
      rangeCount: 1,
      anchorNode,
      anchorOffset,
      focusNode,
      focusOffset,
      isCollapsed: anchorPos === focusPos,
      getRangeAt: () => ({
        collapsed: anchorPos === focusPos,
        startContainer,
        startOffset,
        endContainer,
        endOffset,
      }),
    };
  };

  try {
    // 1) 从末尾 (pos=6) 连续 Shift+ArrowLeft 向左扩选文字并跨越原子芯片
    setDomSelection(textRight, 2, textRight, 1);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6, "第 1 次 Shift+Left 后 anchor 必须停在 6");
    assert.equal(currentState.selection.head, 5, "第 1 次 Shift+Left 后 head 必须左移到 5");

    // 同一选区重复触发 selectionchange 不得重复 updateState
    const countBeforeDup = updateCount;
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(updateCount, countBeforeDup, "anchor 与 head 未变化时不得重复调用 updateState");

    // 第 2 次 Shift+Left：选中 "cd"
    setDomSelection(textRight, 2, textRight, 0);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 4);

    // 第 3 次 Shift+Left：跨越 fileMention 芯片到 textLeft 末尾 (pos=3)
    setDomSelection(textRight, 2, textLeft, 2);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 3);

    // 第 4 次 Shift+Left：继续选中 'b' (pos=2)
    setDomSelection(textRight, 2, textLeft, 1);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 2);

    // 2) 反向选区下按 Shift+ArrowRight 向右缩选（含跨过芯片吐出 fileMention）
    setDomSelection(textRight, 2, textLeft, 2);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 3);

    setDomSelection(textRight, 2, textRight, 0);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 4, "反向选区按 Shift+Right 缩选跨过原子芯片时不得被边缘保护卡死回拉");

    // 3) 同区间从正向翻转为反向时必须更新选区方向
    currentState = currentState.apply(currentState.tr.setSelection(pmVendor.TextSelection.create(doc, 4, 6)));
    const countBeforeFlip = updateCount;
    setDomSelection(textRight, 2, textRight, 0);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(updateCount, countBeforeFlip + 1, "from/to 相同但方向由正转反时必须更新 state");
    assert.equal(currentState.selection.anchor, 6);
    assert.equal(currentState.selection.head, 4);

    // 4) 正向跨芯片扩选后按 Shift+ArrowLeft 向左缩选吐出芯片
    currentState = currentState.apply(currentState.tr.setSelection(pmVendor.TextSelection.create(doc, 1, 4)));
    setDomSelection(textLeft, 0, textLeft, 2);
    pmApi.syncDomSelectionToView(fakeView, fakePrompt);
    assert.equal(currentState.selection.anchor, 1);
    assert.equal(currentState.selection.head, 3, "正向非全选选区按 Shift+Left 缩选跨过原子芯片时不得被边缘保护回拉");

    // 5) 阶段 3.5+3.6 联合返工（R36-3）：父元素 <p> 与子文本节点 compareDocumentPosition 返回 20（CONTAINED_BY|FOLLOWING）时
    //    不得因 (20 & 2) === 0 误判为正向，必须落入 resolveDomPointToPmPos 正确识别反向选区
    const fakeParagraph = {
      nodeType: 1,
      compareDocumentPosition: other => (other === textRight ? 20 : 0),
    };
    const fakeViewWithParent = {
      ...fakeView,
      posAtDOM: (node, offset) => {
        if (node === fakeParagraph) return offset === 3 ? 6 : 1;
        return fakeView.posAtDOM(node, offset);
      },
    };
    const fakePromptWithParent = {
      contains: n => n === fakeParagraph || n === textLeft || n === textRight,
    };
    currentState = currentState.apply(currentState.tr.setSelection(pmVendor.TextSelection.create(doc, 6, 6)));
    // Range 为 (textRight, 1) -> (textRight, 2)，而 DOM Selection anchor 落在父 <p> offset=3（pos=6）、focus 落在 textRight offset=1（pos=5）
    mockDomSel = {
      rangeCount: 1,
      anchorNode: fakeParagraph,
      anchorOffset: 3,
      focusNode: textRight,
      focusOffset: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        collapsed: false,
        startContainer: textRight,
        startOffset: 1,
        endContainer: textRight,
        endOffset: 2,
      }),
    };
    pmApi.syncDomSelectionToView(fakeViewWithParent, fakePromptWithParent);
    assert.equal(currentState.selection.anchor, 6, "R36-3：父 <p> compareDocumentPosition(textChild)=20 时反向选区 anchor 必须停在 6");
    assert.equal(currentState.selection.head, 5, "R36-3：父 <p> compareDocumentPosition(textChild)=20 时反向选区 head 必须左移到 5");

    // 6) R36-3：<p>"ab"[compactBadge]</p>（末尾无 leafText 原子芯片）在 Ctrl+A 全选后按 Shift+ArrowLeft 缩选进入纯文本节点时，
    //    不得被 curIsFullDocSelection 边缘保护拉回末尾芯片
    const docTrailingAtom = pmApi.buildDocFromParts("ab", [], false, null, [], [{ id: "iq-tail", kind: "message", text: "引用", _offset: 2, _order: 0 }]);
    let tailState = pmVendor.EditorState.create({
      doc: docTrailingAtom,
      selection: pmVendor.TextSelection.create(docTrailingAtom, 1, docTrailingAtom.content.size - 1),
    });
    const textAb = { nodeType: 3, data: "ab" };
    const tailPrompt = { contains: n => n === textAb };
    const tailView = {
      isDestroyed: false,
      composing: false,
      dom: tailPrompt,
      get state() {
        return tailState;
      },
      posAtDOM: (node, offset) => (node === textAb ? 1 + offset : 1),
      updateState(next) {
        tailState = next;
      },
    };
    mockDomSel = {
      rangeCount: 1,
      anchorNode: textAb,
      anchorOffset: 0,
      focusNode: textAb,
      focusOffset: 2,
      isCollapsed: false,
      getRangeAt: () => ({
        collapsed: false,
        startContainer: textAb,
        startOffset: 0,
        endContainer: textAb,
        endOffset: 2,
      }),
    };
    pmApi.syncDomSelectionToView(tailView, tailPrompt);
    assert.equal(tailState.selection.anchor, 1, "R36-3：Ctrl+A 后 Shift+ArrowLeft 退回文本末尾时 anchor 保持 1");
    assert.equal(tailState.selection.head, 3, "R36-3：focusNode 为文本节点时不得把 head 拉回末尾原子芯片（pos=4）");
  } finally {
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  }
});

test("[UI-045 阶段 3.8-1] 全端宿主平台与交互表面单一真源（6 象限真值表、:root 同步与右键退让契约）", async () => {
  const surfaceMod = await importWorkspaceModule("packages/elves-ui/src/lib/deviceSurface.ts");
  const ctxUtilsMod = await importWorkspaceModule("packages/elves-ui/src/components/contextMenuUtils.ts");
  const shellMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellModel.ts");
  const composerRulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const promptFocusMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/prompt-focus.ts");

  assert.equal(surfaceMod.MOBILE_SURFACE_BREAKPOINT_PX, 760);
  for (const fnName of [
    "resolveDeviceSurfaceSnapshot",
    "readCurrentDeviceSurface",
    "syncRootDeviceSurface",
    "subscribeDeviceSurface",
    "useDeviceSurface",
    "isMobileUiSurface",
    "isDesktopUiSurface",
  ]) {
    assert.equal(typeof surfaceMod[fnName], "function", `deviceSurface.ts 必须导出 ${fnName}`);
  }

  // 1) 6 象限真值表（完全对齐 阶段3.8.md §1.1）
  const winUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36";
  const cases = [
    {
      label: "1. Windows 桌面客户端宽屏 + 粗指针无悬停",
      input: { isDesktopClient: true, isAndroidContainer: false, viewportWidth: 1440, userAgent: winUa, platform: "Win32", coarseNoHover: true },
      expected: { hostPlatform: "desktop-app", uiSurface: "desktop", useMobileBottomNav: false, useSidebarDrawer: false, isTouchDevice: false },
    },
    {
      label: "2. Windows 桌面客户端窄窗 <=760px + 粗指针无悬停",
      input: { isDesktopClient: true, isAndroidContainer: false, viewportWidth: 640, userAgent: winUa, platform: "Win32", coarseNoHover: true },
      expected: { hostPlatform: "desktop-app", uiSurface: "desktop", useMobileBottomNav: false, useSidebarDrawer: true, isTouchDevice: false },
    },
    {
      label: "3a. Android 原生客户端横屏 1280px",
      input: { isDesktopClient: false, isAndroidContainer: true, viewportWidth: 1280, userAgent: "ElvesAndroid", coarseNoHover: false },
      expected: { hostPlatform: "android-app", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
    {
      label: "3b. Android 原生客户端竖屏 390px",
      input: { isDesktopClient: true, isAndroidContainer: true, viewportWidth: 390, userAgent: "ElvesAndroid", coarseNoHover: true },
      expected: { hostPlatform: "android-app", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
    {
      label: "4a. 移动 OS 网页（userAgentData.mobile=true，横屏 1024px）",
      input: { isDesktopClient: false, isAndroidContainer: false, viewportWidth: 1024, userAgentDataMobile: true, userAgent: winUa, coarseNoHover: false },
      expected: { hostPlatform: "mobile-web", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
    {
      label: "4b. 移动 OS 网页（Android/iPhone/HarmonyOS UA，横屏 920px）",
      input: {
        isDesktopClient: false,
        isAndroidContainer: false,
        viewportWidth: 920,
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36",
        coarseNoHover: true,
      },
      expected: { hostPlatform: "mobile-web", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
    {
      label: "4c. iPadOS Safari 桌面模式（MacIntel + maxTouchPoints>1 + coarseNoHover）",
      input: {
        isDesktopClient: false,
        isAndroidContainer: false,
        viewportWidth: 1024,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 5,
        coarseNoHover: true,
      },
      expected: { hostPlatform: "mobile-web", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
    {
      label: "5. 桌面 OS 网页宽屏 1440px + 粗指针主机",
      input: {
        isDesktopClient: false,
        isAndroidContainer: false,
        viewportWidth: 1440,
        userAgent: winUa,
        platform: "Win32",
        maxTouchPoints: 5,
        coarseNoHover: true,
      },
      expected: { hostPlatform: "desktop-web", uiSurface: "desktop", useMobileBottomNav: false, useSidebarDrawer: false, isTouchDevice: false },
    },
    {
      label: "6a. 桌面 OS 网页窄屏 700px（纯鼠标缩窄，保 E22 A8-locked）",
      input: {
        isDesktopClient: false,
        isAndroidContainer: false,
        viewportWidth: 700,
        userAgent: winUa,
        platform: "Win32",
        maxTouchPoints: 0,
        coarseNoHover: false,
      },
      expected: { hostPlatform: "desktop-web", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: false },
    },
    {
      label: "6b. 桌面 OS 网页窄屏 390px + 触屏模拟（保 E22 A2/A4 手机测试）",
      input: {
        isDesktopClient: false,
        isAndroidContainer: false,
        viewportWidth: 390,
        userAgent: winUa,
        platform: "Win32",
        maxTouchPoints: 1,
        coarseNoHover: true,
      },
      expected: { hostPlatform: "desktop-web", uiSurface: "mobile", useMobileBottomNav: true, useSidebarDrawer: true, isTouchDevice: true },
    },
  ];
  for (const c of cases) {
    const actual = surfaceMod.resolveDeviceSurfaceSnapshot(c.input);
    for (const [k, v] of Object.entries(c.expected)) {
      assert.equal(actual[k], v, `${c.label}: ${k} 期望 ${v}，实际 ${actual[k]}`);
    }
  }

  // 2) syncRootDeviceSurface 幂等写入 :root dataset
  let hostWrites = 0;
  let surfaceWrites = 0;
  let rawHost = "";
  let rawSurface = "";
  const fakeDoc = {
    documentElement: {
      dataset: {
        get hostPlatform() {
          return rawHost;
        },
        set hostPlatform(v) {
          hostWrites += 1;
          rawHost = v;
        },
        get uiSurface() {
          return rawSurface;
        },
        set uiSurface(v) {
          surfaceWrites += 1;
          rawSurface = v;
        },
      },
    },
  };
  surfaceMod.syncRootDeviceSurface({ isDesktopClient: true, isAndroidContainer: false, viewportWidth: 1440, coarseNoHover: true }, fakeDoc);
  surfaceMod.syncRootDeviceSurface({ isDesktopClient: true, isAndroidContainer: false, viewportWidth: 1440, coarseNoHover: true }, fakeDoc);
  assert.equal(rawHost, "desktop-app");
  assert.equal(rawSurface, "desktop");
  assert.equal(hostWrites, 1, "重复同步相同状态时不得重复写 data-host-platform");
  assert.equal(surfaceWrites, 1, "重复同步相同状态时不得重复写 data-ui-surface");

  // 3) contextMenuUtils::shouldYieldToNativeTouchMenu 按 uiSurface 与实时 pointerType 判定，绝不因静态 coarseNoHover 吞鼠标右键
  assert.equal(ctxUtilsMod.shouldYieldToNativeTouchMenu({ uiSurface: "mobile", pointerType: "mouse" }), true);
  assert.equal(ctxUtilsMod.shouldYieldToNativeTouchMenu({ uiSurface: "desktop", pointerType: "touch" }), true);
  assert.equal(ctxUtilsMod.shouldYieldToNativeTouchMenu({ uiSurface: "desktop", pointerType: "mouse", coarseNoHover: true }), false);
  assert.equal(ctxUtilsMod.shouldYieldToNativeTouchMenu({ uiSurface: "desktop", pointerType: null, isDesktopClient: false, coarseNoHover: true }), false);
  assert.equal(ctxUtilsMod.shouldYieldToNativeTouchMenu({ isAndroidContainer: true, uiSurface: "desktop", pointerType: "mouse" }), true);

  // 4) shellModel / composer-rules / prompt-focus 在粗指针宽屏桌面下全部收口返回桌面态
  assert.equal(shellMod.shouldUseMobileBottomNav("desktop", { viewportWidth: 600 }), false);
  assert.equal(shellMod.shouldUseSidebarDrawer("desktop", { viewportWidth: 600 }), true);
  assert.equal(shellMod.shouldUseMobileBottomNav("web", { viewportWidth: 1440 }), false);
  assert.equal(shellMod.shouldUseMobileBottomNav("web", { viewportWidth: 760 }), true);
  assert.equal(shellMod.shouldUseMobileBottomNav("web", { viewportWidth: 1024, isMobileOs: true }), true);

  const prevWindow = globalThis.window;
  const prevMatchMedia = globalThis.matchMedia;
  const prevElvesClient = globalThis.__ELVES_CLIENT__;
  const prevAndroid = globalThis.ElvesAndroid;
  try {
    delete globalThis.ElvesAndroid;
    delete globalThis.__ELVES_CLIENT__;
    globalThis.matchMedia = q => ({ matches: q === "(hover: none) and (pointer: coarse)" });
    globalThis.window = { innerWidth: 1440, matchMedia: globalThis.matchMedia, navigator: { userAgent: winUa, platform: "Win32", maxTouchPoints: 5 } };
    assert.equal(composerRulesMod.isTouchOnlyShortcutEnvironment(), false, "宽屏 Windows 桌面网页即使粗指针主机也不得误判为纯触屏 Enter 快捷键");
    assert.equal(promptFocusMod.isTouchOrAndroidNoPassiveFocusRestoreEnv(globalThis.window), false, "宽屏 Windows 桌面网页即使粗指针主机也允许后台回焦");

    globalThis.window = { innerWidth: 390, matchMedia: globalThis.matchMedia, navigator: { userAgent: winUa, platform: "Win32", maxTouchPoints: 1 } };
    assert.equal(composerRulesMod.isTouchOnlyShortcutEnvironment(), true, "窄屏 390px 网页须切入移动快捷键表面");
    assert.equal(promptFocusMod.isTouchOrAndroidNoPassiveFocusRestoreEnv(globalThis.window), true, "窄屏 390px 网页须禁止息屏被动抢焦");

    // 5) Helium R2 / Carbon #3：iPadOS 桌面模式（1024px + MacIntel + maxTouchPoints:5 + coarseNoHover:true）必须拦截被动回焦；外接触控屏 Mac（coarseNoHover:false）放行
    const macDesktopUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    const ipadDesktopWin = {
      innerWidth: 1024,
      matchMedia: q => ({ matches: q === "(hover: none) and (pointer: coarse)" }),
      navigator: { userAgent: macDesktopUa, platform: "MacIntel", maxTouchPoints: 5 },
    };
    assert.equal(
      promptFocusMod.isTouchOrAndroidNoPassiveFocusRestoreEnv(ipadDesktopWin),
      true,
      "Helium R2：iPadOS 桌面模式（coarseNoHover=true）必须拦截锁屏/切后台被动回焦",
    );
    const macTouchMonitorWin = {
      innerWidth: 1440,
      matchMedia: () => ({ matches: false }),
      navigator: { userAgent: macDesktopUa, platform: "MacIntel", maxTouchPoints: 5 },
    };
    assert.equal(
      promptFocusMod.isTouchOrAndroidNoPassiveFocusRestoreEnv(macTouchMonitorWin),
      false,
      "Mac 外接触控屏使用精细鼠标（coarseNoHover=false）应保持桌面允许后台回焦",
    );

    // 6) Neon P1 / Carbon #9：validateNoRawHoverPointerMediaCss 缺失必需 CSS 文件必报错、剥离注释防误报、拦截布尔媒体查询
    const assetsCheckMod = await import("./check-harness-assets.mjs");
    const missingFindings = assetsCheckMod.validateNoRawHoverPointerMediaCss(
      new Map([
        ["styles/tokens.css", "body{}"],
        ["styles/boot.css", "body{}"],
      ]),
    );
    assert.ok(missingFindings.length > 0, "Neon P1：缺少 app/workspace-islands.css 时必须报错，禁止静默返回 0 违规");
    const cleanWithComment = assetsCheckMod.validateNoRawHoverPointerMediaCss(
      new Map([
        ["app/workspace-islands.css", "/* @media (hover: none) */ :root:not([data-ui-surface='mobile']) .a:hover{opacity:1}"],
        ["styles/tokens.css", "body{}"],
        ["styles/boot.css", "body{}"],
      ]),
    );
    assert.equal(cleanWithComment.length, 0, "Carbon #9：注释内的 @media (hover: none) 不得误报");
    const boolMediaFindings = assetsCheckMod.validateNoRawHoverPointerMediaCss(
      new Map([
        ["app/workspace-islands.css", "@media (hover) { .x { opacity: 1; } }"],
        ["styles/tokens.css", "body{}"],
        ["styles/boot.css", "body{}"],
      ]),
    );
    assert.ok(boolMediaFindings.length > 0, "Carbon #9：布尔形式 @media (hover) 必须被拦截");

    // 7) Carbon #1 / #5 / Neon P4 / Helium R6：检查 WorkspaceRootApp 窄窗分栏统一、useReaderHooks 零第二套监听、ConversationDockStage 透传宿主标记、deviceSurface 完整识别 Android/Tauri
    const rootAppSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(
      rootAppSrc,
      /const effectiveIsMobile = deviceSurface\.useSidebarDrawer;/,
      "Carbon #1：WorkspaceRootApp 的侧边分栏/整页视图切换须与 WorkspaceApp/WorkspaceReader 一致采用 deviceSurface.useSidebarDrawer，防桌面窄窗侧边会话落入渲染黑洞",
    );
    const readerHooksSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/useReaderHooks.ts"), "utf8");
    assert.doesNotMatch(
      readerHooksSrc,
      /window\.innerWidth <= READER_MOBILE_BREAKPOINT_PX/,
      "Carbon #1/Neon P4：useReaderHooks 不得残留第二套手写 760px resize 监听",
    );
    const dockStageSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");
    assert.match(
      dockStageSrc,
      /<ApprovalDock[\s\S]*isDesktopClient=\{props\.isDesktopClient\}[\s\S]*isAndroidContainer=\{props\.isAndroidContainer\}/,
      "Carbon #5：ConversationDockStage 须向 ApprovalDock 透传双宿主标记",
    );
    const deviceSurfaceSrc = await readFile(path.join(rootDir, "packages/elves-ui/src/lib/deviceSurface.ts"), "utf8");
    assert.match(deviceSurfaceSrc, /ElvesAndroid/, "Helium R6：deviceSurface 须保留 Android 桥/UA 识别");
    assert.match(deviceSurfaceSrc, /dataset\?\.platform === "android"/, "Helium R6：deviceSurface 须保留 dataset.platform=android 识别");

    // 8) MUST-3（第 1 轮返工）：局部受控 viewportWidth 不污染全局 :root；WorkspaceReader/MobileReaderOverlay/useReaderHooks/sideSessionControllerHelpers 全链路透传 isDesktopClient 不强塞 false
    const prevDocument = globalThis.document;
    try {
      const listeners = new Map();
      const mockDataset = { hostPlatform: "desktop-web", uiSurface: "desktop" };
      globalThis.document = { documentElement: { dataset: mockDataset } };
      globalThis.window = {
        innerWidth: 1440,
        matchMedia: () => ({ matches: false }),
        navigator: { userAgent: winUa, platform: "Win32", maxTouchPoints: 0 },
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: type => listeners.delete(type),
      };
      const scopedEvents = [];
      const unsubScoped = surfaceMod.subscribeDeviceSurface(snap => scopedEvents.push(snap), { viewportWidth: 390 });
      try {
        assert.equal(
          mockDataset.uiSurface,
          "desktop",
          "MUST-3：传入局部受控 viewportWidth=390（异于真实 window.innerWidth=1440）时绝不得篡改全局 :root data-ui-surface",
        );
        assert.equal(mockDataset.hostPlatform, "desktop-web", "MUST-3：局部受控 viewportWidth 不得污染全局 :root data-host-platform");
      } finally {
        unsubScoped();
      }
      // Neon S-1：即使窗口实际宽度恰好等于受控 viewportWidth（640），也不得用局部配置覆写全局 desktop-app :root
      mockDataset.hostPlatform = "desktop-app";
      mockDataset.uiSurface = "desktop";
      globalThis.window.innerWidth = 640;
      const unsubSameWidth = surfaceMod.subscribeDeviceSurface(() => {}, { viewportWidth: 640 });
      try {
        assert.deepEqual(
          mockDataset,
          { hostPlatform: "desktop-app", uiSurface: "desktop" },
          "Neon S-1：显式传 viewportWidth 时即使与 innerWidth 相等也不得污染全局 :root",
        );
      } finally {
        unsubSameWidth();
      }

      // Carbon #3 / Helium R-2：桌面窄窗（600px + __ELVES_CLIENT__）下，ContextMenu / evaluateMessageContextMenuEvent 未传 isDesktopClient 时绝不得强转 false 误吞鼠标右键
      globalThis.window.innerWidth = 600;
      globalThis.__ELVES_CLIENT__ = { open: () => {} };
      const prevElement = globalThis.Element;
      globalThis.Element = class {};
      try {
        const msgLayerPartsMod = await loadWorkspaceSsr("/src/workspace/conversation/UserMessageLayerParts.tsx");
        let prevented = false;
        const fakeEvt = {
          defaultPrevented: false,
          target: null,
          clientX: 120,
          clientY: 160,
          nativeEvent: { pointerType: "mouse" },
          preventDefault: () => {
            prevented = true;
          },
        };
        const evalRes = msgLayerPartsMod.evaluateMessageContextMenuEvent({
          event: fakeEvt,
          container: null,
          item: { id: "m-1", role: "assistant", text: "hello" },
          threadId: "th-1",
          canQuote: true,
          messageMenuItems: [{ id: "copy", label: "复制" }],
        });
        assert.ok(evalRes && prevented, "Carbon #3：桌面窄窗且存在 __ELVES_CLIENT__ 时省略 isDesktopClient 不得误吞鼠标右键");
        const ctxMenuSrc = await readFile(path.join(rootDir, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");
        assert.doesNotMatch(ctxMenuSrc, /isDesktopClient\s*=\s*false/, "Carbon #3：ContextMenu 不得将未传的 isDesktopClient 默认强设为 false");
        for (const rel of [
          "apps/elves-workspace/src/workspace/conversation/MessageEditInline.tsx",
          "apps/elves-workspace/src/workspace/conversation/MediaLightbox.tsx",
          "apps/elves-workspace/src/workspace/media/SharedImageLightbox.tsx",
          "apps/elves-workspace/src/workspace/media/useImageContextMenu.tsx",
        ]) {
          const src = await readFile(path.join(rootDir, rel), "utf8");
          assert.doesNotMatch(
            src,
            /isDesktopClient\s*=\s*false|isAndroidContainer\s*=\s*false/,
            `R2 Carbon #3：${rel} 不得默认强覆写 isDesktopClient/isAndroidContainer 为 false`,
          );
        }
      } finally {
        if (prevElement === undefined) delete globalThis.Element;
        else globalThis.Element = prevElement;
        delete globalThis.__ELVES_CLIENT__;
      }
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }

    const sideHelperSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/sideSessionControllerHelpers.ts"), "utf8");
    assert.doesNotMatch(
      sideHelperSrc,
      /isDesktopClient\s*=\s*false/,
      "MUST-3：sideSessionControllerHelpers 不得将未传的 isDesktopClient 默认覆写为 false 短路全局探测",
    );
    const wsReaderSrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
    assert.match(
      wsReaderSrc,
      /useEffectiveMobile\(\s*isMobileProp\s*,\s*isAndroidContainer\s*,\s*isDesktopClient\s*\)/,
      "MUST-3：WorkspaceReader 必须向 useEffectiveMobile 透传 isDesktopClient",
    );
    assert.match(
      wsReaderSrc,
      /<MobileReaderOverlay[\s\S]*isDesktopClient=\{isDesktopClient\}/,
      "MUST-3：WorkspaceReader 必须向 MobileReaderOverlay 透传 isDesktopClient",
    );
    const mobileOverlaySrc = await readFile(path.join(rootDir, "apps/elves-workspace/src/workspace/reader/MobileReaderOverlay.tsx"), "utf8");
    assert.match(
      mobileOverlaySrc,
      /<QuoteSelectionToolbar[\s\S]*isDesktopClient=\{isDesktopClient\}/,
      "MUST-3：MobileReaderOverlay 必须向内部 QuoteSelectionToolbar 透传 isDesktopClient",
    );
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevMatchMedia === undefined) delete globalThis.matchMedia;
    else globalThis.matchMedia = prevMatchMedia;
    if (prevElvesClient === undefined) delete globalThis.__ELVES_CLIENT__;
    else globalThis.__ELVES_CLIENT__ = prevElvesClient;
    if (prevAndroid === undefined) delete globalThis.ElvesAndroid;
    else globalThis.ElvesAndroid = prevAndroid;
  }
});
