// OPT-011 多源内容引用：纯逻辑单测 + 真实无头 Chromium 浏览器端到端验收测试。
// 覆盖 2026-12-08 用户拍板的全部 8 项硬性定稿口径：
// 1. 零私有 XML 标签纯净 Markdown（「引用在前、提问在后」、极短内联来源标头、自适应反引号围栏、0-based lineRange 脱壳）；
// 2. 外部上传附件（80x80/40x40 .composer-attachments）与引用胶囊栏（.composer-context-bar）物理分离，清空引用不误删附件；
// 3. 已发送气泡严格静态、彻底无展开效果、点击直接定位并脉冲高亮；历史行内编辑仅回填纯提问、顶部内嵌可移除胶囊条；
// 4. 允许空正文仅引用直接发送（方案 B），运行态切发送/排队、清空后恢复停止；上限 5 条 / 4,000 / 12,000 字；
// 5. 仅工作区内相对路径开放带路径与整文件引用，项目外路径自动降级纯文本无路径；PC 宽屏支持右侧只读子智能体划词引用到左侧主会话；
// 6. 手机端脱离文档流悬浮吸底条（z-index > 300），全屏文件/变更页点击引用后留页连续收集并提供一键返回会话；
// 7. 目标模式禁止带引用，技能标签与非 `/goal` 句首 `/` 指令可正常带引用且不弹拦截提示；排队/定时消息带引用撤回无损还原纯提问与引用。

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import * as realFormat from "../assets/harness/format.js";
import { mergeClassList, normalizeSize, setAttr } from "../assets/harness/ui/dom.js";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import path from "node:path";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { marked, Marked, Renderer } from "../assets/harness/vendor/marked.esm.js";
import { createMarkdownRenderer } from "../assets/harness/markdown-renderer.js";
import {
  MAX_INLINE_QUOTES,
  MAX_INLINE_QUOTE_CHARS,
  MAX_QUOTES,
  MAX_SINGLE_QUOTE_CHARS,
  MAX_TOTAL_QUOTE_CHARS,
  addQuoteToList,
  extractEditableQuotesFromItem,
  formatInlineQuoteToken,
  formatQuotesForCopy,
  isGoalSlashPrompt,
  isInlineQuoteCandidate,
  isLeadingSlashSkillPrompt,
  normalizeQuoteInput,
  normalizeWorkspaceRelativePath,
  reconcileInlineQuotesForPlainEdit,
  sameQuotesList,
  serializeQuotesPayload,
  splitQuotesByPlacement,
} from "../assets/harness/features/quotes/model.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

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
  const lines = md.split("\n");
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

  // 6) 技能命令与引用共存：去除斜杠命令附带引用拦截与提示（仅 `/goal` 目标模式互斥），句首 `/skill` 与后端同构拼装/还原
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

  // 带参技能：后端已按真实布局对齐 lineRange，直接切片无损还原（含多条引用与代码围栏）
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

  // 裸技能：Claude 落盘重读把 `\n\n` 规整为单空格时，须自动折叠展开再按 lineRange 切片还原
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
  const { markdown } = createMarkdownRenderer({
    marked,
    Marked,
    Renderer,
    createDOMPurify: () => ({ addHook() {}, sanitize: html => html }),
  });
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
  // 四个斜杠技能与一个 $skill 芯片必须各精确命中一次且无嵌套标签损坏
  for (const name of ["fai-ops", "app", "span", "a", "deploy-helper"]) {
    const matches = html.match(new RegExp(`<span class="message-skill-reference" data-skill-name="${name}"`, "g")) || [];
    assert.equal(matches.length, 1, `技能 ${name} 应准确渲染 1 次，实际 HTML: ${html}`);
  }
  assert.ok(!html.includes("<<span"), "禁止在 HTML 标签内部误插 <span>");
  assert.ok(!html.includes('"<span'), "禁止在 HTML 属性值内部误插 <span>");
  assert.ok(!html.includes("</<span"), "禁止破坏 </a> 或 </span> 闭合标签");
});

function createMiniDomElement(tag = "div", className = "", text = "") {
  const listeners = new Map();
  const classes = new Set(
    String(className || "")
      .split(/\s+/)
      .filter(Boolean),
  );
  const attrs = new Map();
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    nodeType: 1,
    value: "",
    type: "",
    name: "",
    title: "",
    placeholder: "",
    disabled: false,
    hidden: false,
    readOnly: false,
    isConnected: true,
    dataset: {},
    style: {
      setProperty() {},
      removeProperty() {},
    },
    children: [],
    parentNode: null,
    editHistory: { composing: false, commit() {}, reset() {} },
    get className() {
      return [...classes].join(" ");
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || "")
        .split(/\s+/)
        .filter(Boolean))
        classes.add(token);
    },
    classList: {
      add(...names) {
        for (const n of names) if (n) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    get textContent() {
      return this._text + this.children.map(c => (typeof c === "string" ? c : c?.textContent || "")).join("");
    },
    set textContent(val) {
      this._text = String(val ?? "");
      this.children = [];
    },
    _text: String(text ?? ""),
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event?.type) || [])]) fn(event);
      return true;
    },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        if (item.tagName === "FRAGMENT") {
          this.append(...item.children);
          continue;
        }
        if (item && typeof item === "object") item.parentNode = this;
        this.children.push(item);
      }
    },
    prepend(...items) {
      for (const item of items) if (item && typeof item === "object") item.parentNode = this;
      this.children.unshift(...items);
    },
    before(...items) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      for (const item of items) {
        if (item && typeof item === "object") item.parentNode = this.parentNode;
      }
      this.parentNode.children.splice(idx, 0, ...items);
    },
    after(...items) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      for (const item of items) {
        if (item && typeof item === "object") item.parentNode = this.parentNode;
      }
      this.parentNode.children.splice(idx + 1, 0, ...items);
    },
    replaceChildren(...items) {
      this._text = "";
      this.children = [];
      this.append(...items);
    },
    remove() {
      this.isConnected = false;
    },
    focus() {},
    blur() {},
    closest() {
      return null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const selectors = String(sel || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      const match = el =>
        selectors.some(s => {
          if (!el || typeof el !== "object") return false;
          if (s.startsWith(".")) return Boolean(el.classList?.contains(s.slice(1)));
          if (s.startsWith("#")) return el.id === s.slice(1);
          return el.tagName === s.toUpperCase();
        });
      const out = [];
      const walk = n => {
        for (const c of n.children || []) {
          if (match(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    contains(target) {
      return target === this || this.children.includes(target);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    },
    setRangeText(replacement, start = 0, end = this.value.length) {
      this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
    },
  };
  return node;
}

const MOCK_PROSEMIRROR_PROMPT = {
  buildDocFromParts: () => null,
  buildPlainTextSlice: () => null,
  clampInlinePos: pos => pos,
  createFileMentionChipElement: () => createMiniDomElement("span"),
  createInlineQuoteChipElement: () => createMiniDomElement("span"),
  createSkillChipElement: () => createMiniDomElement("span"),
  destroyProseMirrorPrompt: () => {},
  docToPlainText: () => "",
  docTokenPlacements: () => [],
  extractStateFromDoc: () => ({ skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null }),
  getPromptPmView: () => null,
  insertPmFileMentionAtCaret: () => false,
  insertPmFileMentionAtRange: () => false,
  insertPmGoalAtSlash: () => false,
  insertPmInlineQuoteAtCaret: () => false,
  insertPmInlineQuoteAtRange: () => false,
  insertPmSkillAtSlash: () => false,
  mountProseMirrorPrompt: () => null,
  pastePmCodexSkills: () => false,
  pastePmInlineMentions: () => false,
  plainOffsetToPmPos: offset => offset,
  pmFileMentionNodeKey: () => "",
  pmInlineQuoteNodeKey: () => "",
  pmPosToPlainOffset: pos => pos,
  pmSkillNodeKey: () => "",
  pmTokensBeforePos: () => [],
  readPmSlashSnapshot: () => null,
  removePmInlineQuoteById: () => false,
  resolvePmDocRange: () => null,
  serializePmRangeForClipboard: () => "",
  syncDomSelectionToView: () => {},
  syncPmSkillMentions: () => {},
  syncPromptEmptyClasses: () => {},
};

// 构造真实 ESM 会话输入区（createSessionComposer）测试夹具，完整运行 updateComposer 与 handlePromptKeydown。
async function withSessionComposerHarness(
  {
    backend = "codex",
    goalAllowed = true,
    editingQueued = null,
    selectedGoal = null,
    selectedSkills = [],
    quotedReferences = [],
    text = "",
    queueHasOriginalImages = false,
    queueImageEditingSupported = false,
    goalReasonValue = "",
    fastWriting = false,
    sendMessage = null,
  } = {},
  fn,
) {
  const notices = [];
  let capturedOnKeydown = null;
  const miniDoc = {
    hidden: false,
    body: createMiniDomElement("body"),
    documentElement: createMiniDomElement("html"),
    activeElement: null,
    createElement: tag => createMiniDomElement(tag),
    createTextNode: txt => ({ nodeType: 3, textContent: String(txt ?? "") }),
    createDocumentFragment: () => createMiniDomElement("fragment"),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const miniWin = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  let currentBackend = backend;
  let currentGoalAllowed = goalAllowed;
  let currentEditingQueued = editingQueued;
  let currentQueueHasOriginalImages = queueHasOriginalImages;
  let currentQueueImageEditingSupported = queueImageEditingSupported;
  let currentGoalReasonValue = goalReasonValue;
  let currentFastWriting = fastWriting;

  return withHarnessMocks(
    {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 10000,
        createComposerAttachmentsController: () => ({
          root: createMiniDomElement("div", "composer-attachments"),
          hasAttachments: () => false,
          isLoading: () => false,
          snapshot: () => [],
          imagesPayload: () => [],
          localInputsPayload: () => [],
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          inlineStagedImages: async () => {},
          setDisabled() {},
          clear() {},
          dispose() {},
          handleLocalPasteShortcut() {},
          handleLocalPaste: () => false,
          handleImagePaste: () => false,
          shouldFoldPastedText: () => false,
          foldPastedTextToAttachment: async () => false,
        }),
      },
      "background-tasks.js": { normalizeBackgroundTasks: () => [] },
      "channels.js": { prepareRemoteTunnelAccess: async () => {} },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || ""), effortLabels: {} },
      "permissions.js": { permissionOptions: () => [] },
      "platform.js": { isAndroidContainer: () => false },
      "session-files.js": { createWorkspaceBranch: async () => {} },
      "core/actions.js": { loadModels: async () => {} },
      "core/overlay-coordinator.js": {
        ...(await import("../assets/harness/core/overlay-coordinator.js")),
        registerOverlay: () => () => {},
      },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => false,
        canPaneTakeFocus: () => false,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({ selectedId: "t-1", thread: { id: "t-1", backend: currentBackend }, creating: false }),
        setFocusedConversationPane: () => {},
      },
      "core/state.js": {
        getConnected: () => true,
        getPageLeaving: () => false,
        session: { device: { id: "dev-1" }, capabilities: { quotedReferences: true } },
        getSidebar: () => ({ projects: [] }),
      },
      "core/util.js": { randomId: () => "rand-comp" },
      "ui/button.js": {
        createButton: (opts = {}) => {
          const btn = createMiniDomElement("button", opts.className || "", opts.label || "");
          btn.disabled = Boolean(opts.disabled);
          btn.title = opts.title || "";
          return btn;
        },
      },
      "ui/clipboard.js": {
        copyRichContent: async () => {},
        copyText: async () => {},
        serializeRichSkillSelection: () => "",
      },
      "ui/dom.js": {
        button: (cls = "", text = "") => createMiniDomElement("button", cls, text),
        element: (tag, cls = "", text = "") => createMiniDomElement(tag, cls, text),
        mergeClassList,
        normalizeSize,
        setAttr,
      },
      "ui/icons.js": {
        icon: () => createMiniDomElement("span"),
        promptOptimizationIcon: () => createMiniDomElement("span"),
      },
      "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err }) },
      "ui/popup.js": { activePopup: null, closePopup: () => {} },
      "ui/select.js": {
        selectControl: () => ({ root: createMiniDomElement("div"), select: createMiniDomElement("select") }),
        setSelectValue: () => {},
      },
      "ui/tooltip.js": {
        composerTooltips: { update() {}, reposition() {} },
        installComposerTooltips: () => ({ update() {}, reposition() {} }),
        setComposerTooltips: () => {},
      },
      "features/approval-deck.js": {
        cancelQuestionAutoAdvance: () => {},
        closeApprovalDeckOverlays: () => {},
        expandComposerForApprovalEditing: () => {},
        getApprovalPanelMode: () => "card",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: () => {},
        setApprovalPanelMode: () => {},
      },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionQueueSendReason: () => "",
        currentCompaction: () => null,
      },
      "features/conversation/receipt-context.js": {
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
      },
      "features/conversation/session-model.js": {
        isSessionMissing: () => false,
        resolveSessionComposerMode: () => "idle",
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => "",
        goalComposerPlaceholder: "描述目标…",
        setSelectedGoal: () => {},
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/media-state.js": { openImagePreview: () => {} },
      "features/messages/message-edit.js": {
        editingMessage: null,
        queuedEditSubmittingAction: () => "",
      },
      "features/queue/queued-edit.js": {
        maybeEditLastQueuedMessageFromKeydown: () => false,
        undoQueuedMessageEdit: async () => {},
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => currentEditingQueued,
        setPaneEditingQueuedMessage: () => {},
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => currentGoalAllowed,
        claudeCommandSupported: () => currentGoalAllowed,
      },
      "features/session/capabilities.js": {
        activeBackend: () => currentBackend,
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        conversationBackend: () => currentBackend,
        privateInputScope: () => "scope-1",
        queueCapability: name => (name === "queuedImageEditing" ? currentQueueImageEditingSupported : true),
        threadReadOnly: () => false,
        threadReadOnlyMessage: () => "",
      },
      "features/session/connection-state.js": {
        recordRuntimeDiagnostic: () => {},
        stream: { readyState: 1 },
      },
      "features/session/instances.js": {
        activeInstanceId: () => `${currentBackend}:local`,
        conversationInstanceId: () => `${currentBackend}:local`,
        newChatBackendOptions: () => [],
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/related.js": { sideThreadExpired: () => false },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ update() {}, dispose() {} }) },
      "features/composer/composer.js": {
        mountComposerScroll: () => ({ dispose() {} }),
        syncComposerMetrics: () => {},
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { settings: { sendShortcut: "enter", sessionSendMode: "queue" } },
        subscribeSharedSettings: () => () => {},
      },
      "features/composer/creation-state.js": {
        creationInstanceId: "codex:local",
        creationProject: "",
      },
      "features/composer/drafts.js": { newDraftKey: () => "$new" },
      "features/composer/metrics.js": {
        mountContextUsageFor: () => {},
        resetComposerMetrics: () => {},
        updateContextUsageFor: () => {},
      },
      "features/composer/model-catalog.js": {
        claudePendingSetting: () => null,
        modelForId: () => null,
        readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, retryAt: 0, error: null, promise: null }),
      },
      "features/composer/model-choice.js": {
        currentEffort: () => "",
        currentModelId: () => "gpt-5",
      },
      "features/composer/new-chat.js": {
        changeCreationBackend: () => {},
        changeCreationProject: () => {},
      },
      "features/composer/options-state.js": {
        defaultModelEffort: () => "",
        modelDefaults: {},
        modelLoadError: null,
        models: [],
        modelsLoadedAt: 1,
        modelsPromise: null,
      },
      "features/composer/permissions.js": {
        changeComposerPermissions: async () => {},
        loadInstancePermissionCatalog: async () => {},
      },
      "features/composer/prompt-edit-history.js": {
        configurePromptEditor: (_prompt, opts) => {
          capturedOnKeydown = opts?.pmHooks?.onKeydown || null;
        },
      },
      "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
      "features/composer/scheduled-state.js": {
        scheduledTimeLabel: () => "",
        setSelectedScheduledAt: () => {},
      },
      "features/composer/send-state.js": {
        composerDiagnosticState: "",
        queuedEditHasOriginalImages: () => currentQueueHasOriginalImages,
        sendSyncSatisfied: () => true,
        setComposerDiagnosticState: () => {},
      },
      "features/composer/skill-catalog.js": {
        catalogNeedsRefresh: () => false,
        globalSkillChoices: () => [],
        setSelectedSkills: () => {},
        skillCatalogs: new Map(),
        skillChoices: () => [],
      },
      "features/composer/warm.js": { warmSessionOnInput: () => {} },
      "features/quotes/render.js": {
        openQuotePreviewPopover: () => {},
        renderComposerQuotesBar: () => {},
      },
      "features/quotes/toolbar.js": { syncMobileQuoteDock: () => {} },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => ({
          getScheduleDialog: () => null,
          openSchedulePicker: () => {},
          isScheduledLoaded: () => true,
          loadScheduledMessages: async () => {},
          renderQueueArea: () => {},
          onQueueSnapshotApplied: () => null,
          renderScheduledArea: () => {},
          renderGoalStatus: () => {},
          stopGoalLiveTimer: () => {},
          renderPendingArea: () => {},
          renderApprovals: () => {},
          fitApprovalArea: () => {},
          syncMetricsPolling: () => {},
          resetMetrics: () => {},
          cancelOwnedQueueDrag: () => {},
          invalidateApprovalSignature: () => {},
          onRebind: () => {},
          dispose: () => {},
        }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => ({
          handleSlashKeydown: () => false,
          handleAtKeydown: () => false,
          closeSkillMenu: () => {},
          closeFileMentionMenu: () => {},
          closeModelMenu: () => {},
          closeMenus: () => {},
          closeOwnedOverlays: () => {},
          refitMenus: () => {},
          syncAddMenuOptions: () => {},
          syncSkillMentionsFromCatalog: () => {},
          updateSkillMenu: () => {},
          updateFileMentionMenu: () => {},
          onModelsUpdated: () => {},
          onSkillsUpdated: () => {},
          resetSlashSuppression: () => {},
          resetAtSuppression: () => {},
          cancelComposedSlashSelection: () => {},
          cancelComposedAtSelection: () => {},
          finishComposedSlashSelection: () => false,
          finishComposedAtSelection: () => false,
          dispose: () => {},
        }),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => ({
          goalComposerReason: () => currentGoalReasonValue,
          isFastWriting: () => currentFastWriting,
          hasPendingReceipt: () => false,
          currentPendingReceipt: () => null,
          isReceiptSending: () => false,
          syncOwnershipButtons: () => {},
          updateFastButton: () => {},
          updateOptimizationButton: () => {},
          retryOwnership: async () => {},
          releaseOwnership: async () => {},
          triggerCompaction: async () => {},
          draftSnapshot: () => ({}),
          rememberDraft: () => {},
          restoreDraft: () => {},
          clearSubmittedInput: () => {},
          restoreDraftFromRecovery: () => {},
          cancelPendingOptimization: () => {},
          activateOptimization: () => {},
          canRetryFailedTurn: () => false,
          isRetryingTurn: () => false,
          retryFailedTurn: async () => {},
          sendMessage: async () => {},
          stopGeneration: async () => {},
          onRebind: () => {},
          dispose: () => {},
        }),
      },
    },
    async loader => {
      // 真实加载 composer-rules.js、prompt-editor.js 与 session-composer.js，完整覆盖真实逻辑与跨模块协作。
      const { createSessionComposer } = await loader.importModule("features/composer/session-composer.js");
      let sendCalls = 0;
      const pane = {
        primaryMain: true,
        paneId: "main-pane",
        threadId: "t-1",
        bindingEpoch: 1,
        visible: true,
        root: createMiniDomElement("div"),
        capabilities: { queuedEdit: true, allowEdit: true, fixedThread: !currentGoalAllowed },
        state: {
          creating: false,
          thread: { id: "t-1", backend: currentBackend, status: { type: "idle" } },
          turns: new Map(),
        },
        getOwnerScope: () => "scope-1",
        isActiveThread: () => false,
        syncTabState: () => {},
        sendMessage: () => {
          sendCalls += 1;
          return sendMessage?.();
        },
      };
      const composer = createSessionComposer(pane, { queuedEdit: true, allowEdit: true, fixedThread: !currentGoalAllowed }, { deferInitialUpdate: true });
      composer.refs.prompt.value = text;
      composer.state.selectedGoal = selectedGoal;
      composer.state.selectedSkills = selectedSkills;
      composer.state.quotedReferences = quotedReferences;
      composer.updateComposer();
      try {
        return await fn({
          composer,
          pane,
          notices,
          get sendCalls() {
            return sendCalls;
          },
          resetSendCalls() {
            sendCalls = 0;
          },
          triggerKeydown(event) {
            assert.equal(typeof capturedOnKeydown, "function", "createSessionComposer 必须经 configurePromptEditor 注册 onKeydown");
            return capturedOnKeydown(null, event);
          },
          setConfig(next) {
            if ("backend" in next) {
              currentBackend = next.backend;
              pane.state.thread.backend = next.backend;
            }
            if ("goalAllowed" in next) currentGoalAllowed = next.goalAllowed;
            if ("editingQueued" in next) currentEditingQueued = next.editingQueued;
            if ("queueHasOriginalImages" in next) currentQueueHasOriginalImages = next.queueHasOriginalImages;
            if ("queueImageEditingSupported" in next) currentQueueImageEditingSupported = next.queueImageEditingSupported;
            if ("goalReasonValue" in next) currentGoalReasonValue = next.goalReasonValue;
            if ("fastWriting" in next) currentFastWriting = next.fastWriting;
          },
        });
      } finally {
        composer.dispose();
      }
    },
    {
      globals: {
        document: miniDoc,
        window: miniWin,
        matchMedia: miniWin.matchMedia,
        getComputedStyle: () => ({
          lineHeight: "20px",
          paddingTop: "0px",
          paddingBottom: "0px",
          borderTopWidth: "0px",
          borderBottomWidth: "0px",
          minHeight: "20px",
          maxHeight: "200px",
        }),
        requestAnimationFrame: fnCb => {
          fnCb();
          return 1;
        },
        cancelAnimationFrame: () => {},
      },
    },
  );
}

test("[OPT-011 单元测试] queueMessageDisplayPrompt 还原技能芯片 & antigravityUnsupportedGoalControl 显式 backend 隔离", async () => {
  // 1) queueMessageDisplayPrompt：经原生 ESM 加载真实 prompt-editor.js 与 queue/state.js，验证 Codex `$skill` + 引用与 Claude/AGY `/skill` + 引用均保留技能名
  await withHarnessMocks(
    {
      "platform.js": { performAndroidHapticFeedback: () => {}, isAndroidContainer: () => false },
      "sha256.js": { sha256Hex: async () => "0" },
      "ui/clipboard.js": { serializeRichSkillSelection: () => "" },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => false,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getPageLeaving: () => false, session: null },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing: () => {} },
      "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
      "features/composer/skill-catalog.js": { setSelectedSkills: () => {} },
      "features/goal/state.js": { setSelectedGoal: () => {} },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: () => {} },
      "features/session/capabilities.js": { privateInputScope: () => "scope-1" },
      "features/conversation/pending-state.js": {
        validQueuedImageSources: () => true,
        validSkillSelection: () => true,
      },
    },
    async loader => {
      const { queueMessageDisplayPrompt } = await loader.importModule("features/queue/state.js");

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
      assert.equal(queueMessageDisplayPrompt(codexQueued), "$fai-ops 排查报错", "Codex 队列项带引用展示必须经 composerPrompt 保留 $skill 名称");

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
    },
  );

  // 2) antigravityUnsupportedGoalControl：经原生 ESM 加载真实 features/goal/state.js，验证显式传入 backend 时严格隔离主面板 isAntigravity()
  let mainPanelIsAgy = true;
  await withHarnessMocks(
    {
      "ui/dom.js": { $: () => null },
      "ui/notice.js": { notice: () => {} },
      "format.js": {
        ...realFormat,
        formatDuration: () => "",
        formatExactTokenCount: () => "",
        formatTokenCount: () => "",
      },
      "core/pane-registry.js": {
        getMainPaneComposer: () => null,
        isWorkspaceVisible: () => true,
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getConnected: () => true, getPageLeaving: () => false, session: null },
      "features/composer/composer-rules.js": {
        SLASH_COMMAND_ALIASES: new Map(),
        scoreSlashCandidate: () => 0,
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        isAntigravity: () => mainPanelIsAgy,
      },
    },
    async loader => {
      const { antigravityUnsupportedGoalControl } = await loader.importModule("features/goal/state.js");
      // 主面板是 Antigravity 时，侧边 Codex/Claude 会话传入显式 backend 不得被误拦
      assert.equal(antigravityUnsupportedGoalControl("/goal clear", { backend: "codex" }), "", "主面板为 AGY 时显式 backend=codex 不得误拦 /goal clear");
      assert.equal(antigravityUnsupportedGoalControl("/goal pause", { backend: "claude" }), "", "主面板为 AGY 时显式 backend=claude 不得误拦 /goal pause");
      assert.ok(antigravityUnsupportedGoalControl("/goal clear", { backend: "antigravity" }), "显式 backend=antigravity 必须拦截 /goal clear");
      // 主面板是 Codex 时，侧边 Antigravity 会话传入显式 backend 必须照常拦截
      mainPanelIsAgy = false;
      assert.equal(antigravityUnsupportedGoalControl("/goal clear"), "", "未传 backend 且主面板非 AGY 时不拦截");
      assert.ok(
        antigravityUnsupportedGoalControl("/goal clear", { backend: "antigravity" }),
        "主面板为 Codex 时显式 backend=antigravity 仍必须拦截 /goal clear",
      );
      assert.ok(
        antigravityUnsupportedGoalControl("pause", { goalMode: true, backend: "antigravity" }),
        "主面板为 Codex 时显式 backend=antigravity + goalMode 必须拦截 pause",
      );
      assert.equal(antigravityUnsupportedGoalControl("/goal 修好测试", { backend: "antigravity" }), "", "合法 AGY /goal 目标正文应放行");
    },
    {
      globals: {
        window: { visualViewport: null, addEventListener() {}, removeEventListener() {} },
        document: { hidden: false, addEventListener() {}, removeEventListener() {} },
      },
    },
  );
});

test("[OPT-011 布局契约] 方案 B：图片/文件附件在引用胶囊上方，去除内部分隔线", async () => {
  // 真实执行 features/composer/composer-dom.js（经 createSessionComposer 挂载），验证附件容器、引用栏与附件提示行的 DOM 顺序
  await withSessionComposerHarness({}, h => {
    const quotesBar = h.composer.refs.quotesBar;
    const attachmentsRoot = h.composer.refs.attachmentsRoot;
    const attachmentNote = h.composer.refs.attachmentNote;
    assert.ok(quotesBar && attachmentsRoot && attachmentNote, "必须同时挂载 attachmentsRoot、quotesBar 与 attachmentNote");
    const siblings = quotesBar.parentNode?.children || [];
    const attIdx = siblings.indexOf(attachmentsRoot);
    const quoteIdx = siblings.indexOf(quotesBar);
    const noteIdx = siblings.indexOf(attachmentNote);
    assert.ok(attIdx >= 0 && quoteIdx > attIdx, "图片/文件附件容器必须位于引用胶囊栏上方");
    assert.ok(noteIdx > quoteIdx, "附件提示行应位于引用胶囊栏下方与正文上方");
  });
  const css = loadHarnessCss();
  const barDecls = css.getDeclarations(".composer-context-bar", { media: null });
  assert.equal(barDecls.get("padding"), "0", "引用胶囊栏应按方案 B 设为 padding:0");
  assert.equal(barDecls.get("margin"), "0 0 8px", "引用胶囊栏应按方案 B 保持 8px 下留白");
  assert.equal(barDecls.get("border-bottom"), "0", "引用胶囊栏应按方案 B 去除底分隔线");
});

test("[OPT-011 第 2 轮回归] 队列编辑前导空白+Skill+/goal、统一 /gooal 口径、引用冲突优先展示与 handlePromptKeydown 快捷键分工", async () => {
  const sampleQuote = [{ id: "q1", kind: "message", text: "参考上下文" }];

  // 1) 用户要求（2026-12-09）：排队消息取回后即为普通草稿，发送统一走普通发送路径；
  //    经原生 ESM 加载真实 queued-edit.js 与 prompt-editor.js 验证 mergeOrdinaryDrafts、submitQueuedMessageEdit、restoreUnfinishedQueuedMessageEdit 与目标+引用合并预检拦截。
  const queuedEditNotices = [];
  let queuedEditMutateCalls = 0;
  let currentDraftSnapshot = { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null };
  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: () => [] },
      "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
      "platform.js": { isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: () => "" },
      "ui/notice.js": {
        notice: (msg, err) => {
          queuedEditNotices.push({ msg, err: !!err });
        },
      },
      "ui/popup.js": { closePopup: () => {} },
      "core/actions.js": {
        closeComposerMenus: () => {},
        mutate: async () => {
          queuedEditMutateCalls += 1;
          return { ok: true };
        },
        updateComposer: () => {},
      },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => false,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => null,
        getMainPaneAttachments: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({ selectedId: "t1", creating: false, thread: { id: "t1", backend: "codex", queuedMessages: [] } }),
      },
      "core/state.js": {
        getBusy: () => false,
        getConnected: () => true,
        getPageLeaving: () => false,
        session: { device: { id: "d1", createdAtMs: 1 }, capabilities: {} },
        getStopping: () => false,
      },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing: () => {} },
      "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
      "features/composer/skill-catalog.js": { setSelectedSkills: () => {} },
      "features/goal/state.js": { setSelectedGoal: () => {} },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: () => {} },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => () => {},
        captureReceiptOwner: () => ({}),
        receiptActivityForThread: () => null,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": { restoreDraft: () => {} },
      "features/composer/input-content.js": {
        queuedMessageInputDraft: msg => ({
          text: msg?.text || "",
          skills: msg?.skills || [],
          fileMentions: msg?.fileMentions || [],
          inlineQuotes: msg?.inlineQuotes || [],
          quotes: msg?.quotes || [],
        }),
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: draft => !draft?.text && !draft?.skills?.length && !draft?.attachments?.length && !draft?.quotes?.length && !draft?.goalMode,
        normalizeQueueInsertBeforeIds: x => x,
        persistQueuedEditDraft: async () => {},
        persistQueuedEdits: () => {},
        recoveryGeneration: 1,
        snapshotDraft: () => currentDraftSnapshot,
        storeDraft: () => {},
        storedDraft: () => currentDraftSnapshot,
      },
      "features/composer/options-state.js": { setSelectedEffort: () => {}, setSelectedModel: () => {} },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: () => {},
        promptOptimizationScopeKey: () => "",
      },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: () => {} },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => null },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        editingQueuedPanesForEdit: () => [],
        getPaneEditingQueuedMessage: () => null,
        hasQueuedActionBusyForThread: () => false,
        queuedActionBusy: new Set(),
        queuedEditById: () => null,
        queuedEdits: new Map(),
        setEditingQueuedMessage: () => {},
        setPaneEditingQueuedMessage: () => {},
        validQueuedMessageEdit: () => false,
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: () => "scope-1",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
    },
    async loader => {
      const queuedEdit = await loader.importModule("features/queue/queued-edit.js");
      const promptEditor = await loader.importModule("features/composer/prompt-editor.js");

      assert.equal(await queuedEdit.submitQueuedMessageEdit(), false, "已取消受限排队编辑态，发送统一走普通发送路径");
      assert.equal(queuedEdit.restoreUnfinishedQueuedMessageEdit(), false, "不再跨端自动拉回服务端未提交排队编辑事务");
      assert.equal("hasLeadingSkillBeforeGoal" in queuedEdit, false, "queued-edit.js 不再保留脆弱的 _offset === 0 判定");

      const mergedWithLeadingSpace = queuedEdit.mergeOrdinaryDrafts(
        { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null },
        {
          text: "  /goal 说明",
          skills: [{ name: "fai-ops", path: "/repo/skills/fai-ops/SKILL.md", _offset: 2 }],
          quotes: sampleQuote,
        },
      );
      assert.equal(
        promptEditor.composerPrompt(mergedWithLeadingSpace.text, mergedWithLeadingSpace.skills, false),
        "$fai-ops /goal 说明",
        "取回为普通草稿后「前导空白 + Skill 芯片 + /goal + 引用」序列化结果保持一致",
      );
      assert.equal(mergedWithLeadingSpace.quotes.length, 1);

      // 目标模式普通草稿合并含引用的排队消息前必须预检拦截，绝不调用 mutate 移除队列项
      currentDraftSnapshot = {
        text: "制定发布计划",
        skills: [],
        fileMentions: [],
        inlineQuotes: [],
        attachments: [],
        quotes: [],
        goalMode: "goal-1",
      };
      queuedEditNotices.length = 0;
      queuedEditMutateCalls = 0;
      const blocked = await queuedEdit.beginQueuedMessageEdit("t1", {
        id: "q-with-quote",
        text: "含引用排队项",
        quotes: sampleQuote,
      });
      assert.equal(blocked, false, "目标模式普通草稿合并含引用的排队消息前必须预检拦截");
      assert.equal(queuedEditMutateCalls, 0, "预检拦截时绝不得调用 mutate 删原队列项");
      assert.match(queuedEditNotices.at(-1)?.msg || "", /当前草稿已开启目标模式，不支持合并带引用的排队消息/);
    },
  );

  // 2) 真实加载 session-composer.js，校验统一 /gooal 口径与 quoteConflictReason || queueImageNote 优先级
  const evalComposerState = async ({
    text = "",
    backend = "codex",
    goalAllowed = true,
    editingQueued = null,
    selectedGoal = null,
    selectedSkills = [],
    quotedReferences = [],
    queueHasOriginalImages = false,
  }) =>
    withSessionComposerHarness(
      {
        text,
        backend,
        goalAllowed,
        editingQueued,
        selectedGoal,
        selectedSkills,
        quotedReferences,
        queueHasOriginalImages,
        queueImageEditingSupported: false,
      },
      ({ composer }) => ({
        goalMode: composer.refs.sendBtn.getAttribute("aria-label") === "创建目标",
        quoteConflictReason: composer.state.quoteConflictReason,
        blockedBy: composer.state.blockedBy,
        noteText: composer.refs.attachmentNote.textContent,
        noteHidden: composer.refs.attachmentNote.hidden,
      }),
    );

  // Codex / Claude 正常允许目标模式：/gooal 触发真实 goalMode -> 拦截
  for (const b of ["codex", "claude"]) {
    const res = await evalComposerState({ text: "/gooal 修好单测", backend: b, goalAllowed: true, quotedReferences: sampleQuote });
    assert.equal(res.goalMode, true, `${b} 允许目标模式时 /gooal 应进入 goalMode`);
    assert.match(res.quoteConflictReason, /目标模式暂不支持附带引用/, `${b} 真实 goalMode 必须拦截 /gooal + 引用`);
  }
  // 不支持目标模式的临时侧边（!goalAllowed）：/gooal 不进 typedGoal/goalMode -> 放行；精确 /goal -> 拦截
  const sideGooal = await evalComposerState({
    text: "/gooal 修好单测",
    backend: "codex",
    goalAllowed: false,
    quotedReferences: sampleQuote,
  });
  assert.equal(sideGooal.goalMode, false, "!goalAllowed 时 resolveTypedGoalPrefix 须收到 backendGoalReady: goalAllowed 返回 null");
  assert.equal(sideGooal.quoteConflictReason, "", "非目标模式侧边输入 /gooal + 引用应与后端一致放行");

  const sideExactGoal = await evalComposerState({
    text: "/goal 修好单测",
    backend: "codex",
    goalAllowed: false,
    quotedReferences: sampleQuote,
  });
  assert.equal(sideExactGoal.goalMode, false);
  assert.match(sideExactGoal.quoteConflictReason, /目标模式暂不支持附带引用/, "非目标模式侧边输入精确 /goal + 引用必须拦截");

  // 队列编辑：/gooal 放行；仅 /goal（无后续文本）不得被 typedGoal.end 错切为空导致漏拦；前导空白 + Skill + /goal 放行；阻塞提示优先于 queueImageNote
  const queuedGooal = await evalComposerState({
    text: "/gooal 修好单测",
    backend: "codex",
    goalAllowed: true,
    editingQueued: { state: "editing" },
    quotedReferences: sampleQuote,
  });
  assert.equal(queuedGooal.goalMode, false);
  assert.equal(queuedGooal.quoteConflictReason, "", "队列编辑态 /gooal + 引用不触发 goalMode 也不拦截");

  const queuedBareGoal = await evalComposerState({
    text: "/goal",
    backend: "codex",
    goalAllowed: true,
    editingQueued: { state: "editing" },
    quotedReferences: sampleQuote,
    queueHasOriginalImages: true,
  });
  assert.match(queuedBareGoal.quoteConflictReason, /目标模式暂不支持附带引用/, "队列编辑态裸 /goal + 引用必须拦截");
  assert.equal(queuedBareGoal.noteText, queuedBareGoal.quoteConflictReason, "阻塞错误 quoteConflictReason 必须优先于非阻塞说明 queueImageNote 展示");
  assert.equal(queuedBareGoal.noteHidden, false);

  const queuedNoConflictNote = await evalComposerState({
    text: "普通修改",
    backend: "codex",
    goalAllowed: true,
    editingQueued: { state: "editing" },
    quotedReferences: sampleQuote,
    queueHasOriginalImages: true,
  });
  assert.equal(queuedNoConflictNote.noteText, "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。", "无引用冲突时应正常展示 queueImageNote");

  const queuedSpaceSkill = await evalComposerState({
    text: "  /goal 说明",
    backend: "codex",
    goalAllowed: true,
    editingQueued: { state: "editing" },
    selectedSkills: [{ name: "fai-ops", path: "/repo/skills/fai-ops/SKILL.md", _offset: 2 }],
    quotedReferences: sampleQuote,
  });
  assert.equal(queuedSpaceSkill.quoteConflictReason, "", "队列编辑前导空白 + Skill + /goal + 引用在按钮态同样不误拦");

  // 失效 Skill（path === ""）：序列化剥离后暴露 /goal -> 按钮态与提交态一致拦截
  const brokenSkillComposer = await evalComposerState({
    text: "/goal 说明",
    backend: "codex",
    goalAllowed: true,
    selectedSkills: [{ name: "broken", path: "", _offset: 0 }],
    quotedReferences: sampleQuote,
  });
  assert.match(brokenSkillComposer.quoteConflictReason, /目标模式暂不支持附带引用/, "失效 Skill 剥离后暴露 /goal 时按钮态必须同步拦截，杜绝按钮启用但提交拒发");

  // 真实运行 session-send-controller.js（createSessionSendController）：校验统一 resolveTypedGoalPrefix 口径、/gooal 与 quotes/inlineQuotes 互斥拦截
  {
    const scNotices = [];
    const scMutates = [];
    let scDraftText = "";
    let scSelectedGoal = null;
    let scSelectedSkills = [];
    let scQuotes = [];
    let scInlineQuotes = [];
    const scDoc = {
      hidden: false,
      head: createMiniDomElement("head"),
      body: createMiniDomElement("body"),
      documentElement: createMiniDomElement("html"),
      activeElement: null,
      createElement: tag => createMiniDomElement(tag),
      createTextNode: txt => ({ nodeType: 3, textContent: String(txt ?? "") }),
      getElementById: () => null,
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const scWin = {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    await withHarnessMocks(
      {
        "platform.js": { ...(await import("../assets/harness/platform.js")), isAndroidContainer: () => false },
        "ui/notice.js": {
          notice: (msg, err) => {
            scNotices.push({ msg, err: !!err });
          },
          syncNoticeOwner() {},
        },
        "ui/popup.js": { ...(await import("../assets/harness/ui/popup.js")), activePopup: null, closePopup() {} },
        "core/pane-registry.js": {
          ...(await import("../assets/harness/core/pane-registry.js")),
          getMainConversationPane: () => null,
          readMainSessionState: () => ({ selectedId: "t-send", creating: false, thread: { id: "t-send", backend: "codex" } }),
        },
        "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions({
          ...Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])),
          mutate: async (action, payload) => {
            scMutates.push({ action, payload });
            return { ok: true, confirmed: true, threadId: "t-send" };
          },
        });
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          device: { id: "d1", createdAtMs: 1 },
          readOnly: false,
          capabilities: { quotedReferences: true, sessionSendMode: true },
        });
        stateMod.setConnected(true);
        const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
        const promptNode = createMiniDomElement("textarea");
        const state = {
          sending: false,
          stopping: false,
          compactingSubmit: false,
          selectedModel: "gpt-5",
          selectedEffort: "",
          modelChoiceVersion: 0,
          get selectedSkills() {
            return scSelectedSkills;
          },
          set selectedSkills(v) {
            scSelectedSkills = v;
          },
          selectedFileMentions: [],
          get selectedInlineQuotes() {
            return scInlineQuotes;
          },
          set selectedInlineQuotes(v) {
            scInlineQuotes = v;
          },
          get quotedReferences() {
            return scQuotes;
          },
          set quotedReferences(v) {
            scQuotes = v;
          },
          get selectedGoal() {
            return scSelectedGoal;
          },
          set selectedGoal(v) {
            scSelectedGoal = v;
          },
          selectedScheduledAt: null,
        };
        const ctrl = createSessionSendController({
          pane: {
            id: "main",
            mode: "main",
            primaryMain: true,
            visible: true,
            bindingEpoch: 1,
            state: { thread: { id: "t-send", backend: "codex", status: { type: "idle" } }, turns: new Map() },
            isActiveThread: () => false,
            reloadThread: async () => {},
            scheduleMessages() {},
          },
          capabilities: { writable: true, fixedThread: false, allowGoal: true },
          dom: {
            prompt: promptNode,
            sendBtn: createMiniDomElement("button"),
            optimizeBtn: createMiniDomElement("button"),
            fastBtn: createMiniDomElement("button"),
            permissionsBtn: null,
            projectSelect: null,
            ownershipRetryBtn: createMiniDomElement("button"),
            ownershipReleaseBtn: createMiniDomElement("button"),
          },
          state,
          attachments: {
            hasPending: () => false,
            hasFailed: () => false,
            isLoading: () => false,
            snapshot: () => [],
            imagesPayload: () => [],
            localInputsPayload: () => [],
            isConvertingStagedImages: () => false,
            stagedImageConversionNote: () => "",
            clear() {},
          },
          getThreadId: () => "t-send",
          activeThread: () => ({ id: "t-send", backend: "codex", status: { type: "idle" } }),
          isCreating: () => false,
          isReadOnly: () => false,
          isScopeValid: () => true,
          isDisposed: () => false,
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          getOwnerScope: () => "scope-1",
          getDraftKey: () => "t-send",
          effectiveModelId: () => "gpt-5",
          effectiveEffort: () => "",
          canTakeFocus: () => false,
          updateComposer() {},
          renderPendingArea() {},
          loadScheduledMessages: async () => {},
        });

        // (a) /gooal 容错前缀 + 引用：经 resolveTypedGoalPrefix 统一口径拦截，不发起 mutate
        scNotices.length = 0;
        scMutates.length = 0;
        scDraftText = "/gooal 完成验收";
        promptNode.value = scDraftText;
        scSelectedGoal = null;
        scSelectedSkills = [];
        scQuotes = sampleQuote;
        scInlineQuotes = [];
        await ctrl.sendMessage();
        assert.equal(scMutates.length, 0, "Codex /gooal + 引用提交前必须拦截");
        assert.match(scNotices.at(-1)?.msg || "", /目标模式暂不支持附带引用/);

        // (b) goalMode + 行内引用 inlineQuotes：同样必须拦截
        scNotices.length = 0;
        scMutates.length = 0;
        scDraftText = "正常目标描述";
        promptNode.value = scDraftText;
        scSelectedGoal = "goal-1";
        scSelectedSkills = [];
        scQuotes = [];
        scInlineQuotes = [{ id: "iq-1", kind: "message", text: "行内摘录" }];
        await ctrl.sendMessage();
        assert.equal(scMutates.length, 0, "goalMode + inlineQuotes 提交前必须拦截");
        assert.match(scNotices.at(-1)?.msg || "", /目标模式暂不支持附带引用/);

        // (c) 前导空白 + 有效 Skill + /goal + 引用：不误判为目标模式，放行提交
        scNotices.length = 0;
        scMutates.length = 0;
        scDraftText = "  /goal 说明";
        promptNode.value = scDraftText;
        scSelectedGoal = null;
        scSelectedSkills = [{ name: "fai-ops", path: "/repo/skills/fai-ops/SKILL.md", _offset: 2 }];
        scQuotes = sampleQuote;
        scInlineQuotes = [];
        await ctrl.sendMessage();
        assert.equal(scMutates.length, 1, "前导空白 + 有效 Skill + /goal + 引用应由统一 resolveTypedGoalPrefix 放行");

        ctrl.dispose();
      },
      {
        globals: {
          document: scDoc,
          window: scWin,
          CustomEvent: class {
            constructor(t, o) {
              this.type = t;
              this.detail = o?.detail;
            }
          },
          matchMedia: scWin.matchMedia,
          location: new URL("http://127.0.0.1:45222/"),
          history: { state: null, pushState() {}, replaceState() {} },
          localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
          sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        },
      },
    );
  }

  // 3) 真实 handlePromptKeydown（通过 createSessionComposer 注册的 pmHooks.onKeydown）：精确区分引用冲突、纯锁定态与前置校验提示态
  await withSessionComposerHarness({}, h => {
    const runKeydown = ({ blockedBy, quoteConflictReason = "", disabled = true, editingQueued = null, text = "你好" }) => {
      h.notices.length = 0;
      h.resetSendCalls();
      h.setConfig({ editingQueued });
      h.composer.refs.prompt.value = text;
      h.composer.state.blockedBy = blockedBy;
      h.composer.state.quoteConflictReason = quoteConflictReason;
      h.composer.refs.sendBtn.disabled = disabled;
      h.composer.refs.sendBtn.dataset.action = "send";
      let prevented = false;
      const handled = h.triggerKeydown({
        key: "Enter",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      return { handled, prevented, notices: [...h.notices], sendCalls: h.sendCalls };
    };

    // 纯锁定态：静默拦截，不弹 notice 也不调用 sendMessage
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
      assert.equal(res.handled, true);
      assert.equal(res.prevented, true);
      assert.equal(res.sendCalls, 0, `纯锁定态 ${lockedState} 不得调用 sendMessage`);
      assert.equal(res.notices.length, 0, `纯锁定态 ${lockedState} 应保持静默不弹 notice`);
    }

    // 非队列编辑下的 empty 静默拦截；队列编辑下的 empty 放行交由 submitQueuedMessageEdit 弹提示
    const normalEmpty = runKeydown({ blockedBy: "empty", editingQueued: null, text: "x" });
    assert.equal(normalEmpty.sendCalls, 0, "非队列编辑 empty 态保持静默阻断");
    assert.equal(normalEmpty.notices.length, 0);

    const queuedEmpty = runKeydown({ blockedBy: "empty", editingQueued: { state: "editing" }, text: "" });
    assert.equal(queuedEmpty.sendCalls, 1, "队列编辑 empty 态应放行调用 sendMessage 以弹出空内容提示");

    // 引用冲突态（quotes-conflict 以及 goal + quoteConflictReason）：直接弹 notice 且绝不穿透调用 sendMessage
    const quoteConflictMsg = "目标模式暂不支持附带引用，请先清空引用或取消目标模式。";
    for (const conflictState of ["quotes-conflict", "goal"]) {
      const res = runKeydown({ blockedBy: conflictState, quoteConflictReason: quoteConflictMsg });
      assert.equal(res.sendCalls, 0, `${conflictState} 含引用冲突时绝不得穿透调用 sendMessage`);
      assert.deepEqual(res.notices, [{ msg: quoteConflictMsg, err: true }]);
    }

    // 前置校验提示态：放行调用 sendMessage，由 sendSessionMessage / submitQueuedMessageEdit 内部前置校验弹 notice 且不穿透后端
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
      assert.equal(res.sendCalls, 1, `提示态 ${feedbackState} 应放行调用 sendMessage 恢复快捷键提示反馈`);
      assert.equal(res.notices.length, 0, `提示态 ${feedbackState} 交由提交控制器统一弹 notice，不重复弹窗`);
    }
  });
});

test("[OPT-011 第 3 轮回归] 队列编辑 fast/permissions-saving 拦截、selectedGoal && !goalAllowed 对齐与 Antigravity Skill+/goal 序列化校验", async () => {
  // 构造真实 ESM session-send-controller 测试夹具，覆盖队列编辑保存守卫与 Antigravity Skill+/goal 序列化校验。
  const runSendController = async ({
    backend = "codex",
    text = "修改排队内容",
    skills = [],
    goalMode = null,
    fastWriting = false,
    permissionsSaving = false,
    editingQueued = null,
    triggerViaKeydown = false,
  }) => {
    const notices = [];
    let submitQueuedCalls = 0;
    let reachedMutate = false;
    let realAgyGoalControl = null;
    let activeQueuedEdit = editingQueued;
    const remoteFastWrites = new Map();
    if (fastWriting) {
      const fastOwner = JSON.stringify(["scope-1", `${backend}:local`, 1]);
      remoteFastWrites.set(JSON.stringify([fastOwner, "t-1"]), { pending: true });
    }

    const miniDoc = {
      hidden: false,
      body: createMiniDomElement("body"),
      documentElement: createMiniDomElement("html"),
      activeElement: null,
      createElement: tag => createMiniDomElement(tag),
      createTextNode: txt => ({ nodeType: 3, textContent: String(txt ?? "") }),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const miniWin = {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };

    const goalMocks = {
      "ui/dom.js": {
        $: () => null,
        button: (cls = "", text = "") => createMiniDomElement("button", cls, text),
        element: (tag, cls = "", text = "") => createMiniDomElement(tag, cls, text),
        mergeClassList,
        normalizeSize,
        setAttr,
      },
      "format.js": { ...realFormat, formatDuration: () => "", formatExactTokenCount: () => "", formatTokenCount: () => "" },
    };

    await withHarnessMocks(
      {
        ...goalMocks,
        "channels.js": { validateRemoteReceipt: () => true },
        "diagnostics.js": { recordDiagnostic: () => {} },
        "permissions.js": { permissionModeKnown: () => false },
        "platform.js": { isAndroidContainer: () => false },
        "ui/clipboard.js": { serializeRichSkillSelection: () => "" },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err }) },
        "ui/tooltip.js": { composerTooltips: { update() {} } },
        "core/actions.js": {
          applyQueuedSendResult: () => {},
          loadModels: async () => [],
          loadSidebar: async () => {},
          mutate: async () => {
            reachedMutate = true;
          },
          resolvePending: async () => {},
          selectThread: async () => {},
        },
        "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
        "core/pane-registry.js": {
          canMainPaneTakeFocus: () => false,
          conversationPaneFromNode: () => null,
          getFocusedConversationPane: () => null,
          getMainPaneAttachments: () => null,
          getMainPaneComposer: () => null,
          getMainPaneRef: () => null,
          isWorkspaceVisible: () => true,
          readMainComposerState: () => ({}),
          readMainSessionState: () => ({ selectedId: "t-1", thread: { id: "t-1", backend }, creating: false }),
        },
        "core/state.js": {
          getConnected: () => true,
          getNativeConnectionVersion: () => 1,
          getPageLeaving: () => false,
          session: {
            device: { id: "dev-1" },
            capabilities: { quotedReferences: true, goalComposer: true, fastMode: true, serviceFastMode: true },
          },
        },
        "core/stores.js": { recoveryStore: {} },
        "core/util.js": { randomId: () => "rand-send" },
        "features/api.js": { api: async () => ({}) },
        "features/approval-deck.js": { expandComposerForApprovalEditing: () => {} },
        "features/main-navigation.js": { isElvesClient: () => false },
        "features/conversation/compaction.js": {
          compactContextForThread: async () => {},
          compactionInProgress: () => false,
          compactionLocked: () => false,
          compactionModelChoice: () => null,
          compactionQueueSendReason: () => "",
          currentCompaction: () => null,
        },
        "features/conversation/history-state.js": {
          clearThreadInlineError: () => {},
          setThreadInlineError: () => {},
        },
        "features/conversation/receipt-context.js": {
          beginReceiptActivity: () => () => {},
          captureReceiptOwner: () => null,
          receiptActivityForPayload: () => null,
          receiptActivityForThread: () => null,
          receiptInView: () => true,
          receiptNotice: () => {},
          receiptOwnerKey: () => "",
        },
        "features/conversation/pending-state.js": { pending: null },
        "features/conversation/receipt-registry.js": {
          receiptById: () => null,
          receiptForPayload: () => null,
          retryReceipt: () => {},
        },
        "features/conversation/session-model.js": { isVersionedQueueSnapshot: () => false },
        "features/conversation/stream-pacer.js": { flushStreamPacer: () => {} },
        "features/conversation/turn-error.js": { isRetryableTurnError: () => false },
        "features/goal/composer-submission.js": { applyGoalComposerReceipt: async () => {} },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/messages/user-content.js": { messageCopyText: () => "" },
        "features/queue/queue.js": { isQueuedSendResult: () => false },
        "features/queue/queued-edit.js": {
          submitQueuedMessageEdit: async () => {
            submitQueuedCalls += 1;
            return true;
          },
        },
        "features/queue/sent-display.js": {
          confirmSendDisplay: () => {},
          finishSendDisplay: () => {},
          rememberSendDisplay: () => {},
        },
        "features/queue/state.js": {
          editingQueuedMessage: activeQueuedEdit,
          getPaneEditingQueuedMessage: () => activeQueuedEdit,
          queuedEdits: new Map(),
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => true,
          claudeCommandSupported: () => true,
        },
        "features/session/capabilities.js": {
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => true,
          isAntigravity: () => backend === "antigravity",
          privateInputScope: () => "scope-1",
          threadReadOnly: () => false,
        },
        "features/session/instances.js": {
          conversationInstanceId: () => `${backend}:local`,
          sessionInstanceEnabled: () => true,
        },
        "features/session/thread-cache.js": { currentThreadDisplay: () => null },
        "features/session/thread-display.js": { rememberThreadDisplay: () => {} },
        "features/settings/shared-state.js": { sharedSettingsState: { settings: {} } },
        "features/sidebar/deletion-state.js": {
          threadDeleted: () => false,
          threadDeletionLocked: () => false,
        },
        "features/composer/creation-state.js": {
          codexCreationDefaultsState: null,
          creationProject: "",
        },
        "features/composer/drafts.js": {
          deleteDraft: () => {},
          failedInputRecoveries: new Map(),
          inputDraftEmpty: () => false,
          isNewDraftKey: () => false,
          matchingDraft: () => false,
          newDraftKey: () => "$new",
          persistQueuedEditDraft: async () => {},
          persistQueuedEdits: () => {},
          persistSmallInputRecoveries: () => {},
          queueAnchorDrafts: new Map(),
          recoveryGeneration: 1,
          rememberQueuedMessageEdit: () => {},
          sameQueueInsertBeforeIds: () => true,
          scheduledMessageDrafts: new Map(),
          storeDraft: () => {},
          storedDraft: () => ({}),
          submittedDrafts: new Map(),
        },
        "features/composer/metrics.js": { tokenCount: () => 0 },
        "features/composer/model-catalog.js": {
          modelContext: () => 0,
          modelForId: () => null,
          readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1 }),
          rememberRemoteFastPreference: () => {},
        },
        "features/composer/new-chat-settings.js": {
          codexCreationDefaultsKey: () => "",
          loadCodexCreationDefaults: async () => null,
          newAntigravityPermissionMode: () => "",
          newChatPreferenceScope: () => "",
          newClaudePermissionMode: () => "",
          newCodexPermissionMode: () => "",
          rememberedNewChatModel: () => null,
          rememberedNewChatSettings: () => null,
          selectCreatedThread: async () => {},
        },
        "features/composer/options-state.js": {
          draftPermissionBackends: new Map(),
          draftPermissionChoices: new Map(),
          getModelSettingsVersion: () => 1,
          instancePermissionCatalogs: new Map(),
          modelDefaults: {},
          modelLoadError: null,
          modelSettingsVersion: 1,
          models: [],
          modelsLoadedAt: 1,
          remoteFastWrites,
          remoteFastWriting: fastWriting,
          selectedDraftFast: false,
          setRemoteFastState: () => {},
          setRemoteFastWriting: () => {},
          setSelectedDraftFast: () => {},
        },
        "features/composer/skill-catalog.js": {
          catalogUsable: () => true,
          setSelectedSkills: () => {},
        },
        "features/composer/permissions.js": { loadInstancePermissionCatalog: async () => {} },
        "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
        "features/composer/prompt-optimization-state.js": {
          cancelPromptOptimizationForScope: () => {},
          clampPromptOptimizationFileMentions: x => x,
          clampPromptOptimizationInlineQuotes: x => x,
          clampPromptOptimizationSkills: x => x,
          normalizePromptOptimizationText: x => x,
          promptOptimizationHosts: new Map(),
          promptOptimizationScopeKey: () => "",
          promptOptimizationSignature: () => "",
          promptOptimizations: new Map(),
          prunePromptOptimizations: () => {},
          registerPromptOptimizationHost: () => () => {},
        },
        "features/composer/scheduled-message.js": {
          reloadScheduledMessages: async () => {},
          submitScheduledMessage: async () => {},
        },
        "features/composer/scheduled-state.js": {
          scheduledTimeLabel: () => "",
          setSelectedScheduledAt: () => {},
        },
        "features/composer/send-state.js": {
          prepareClaudeProjectCreation: () => {},
          sendSyncSatisfied: () => true,
        },
        "features/composer/send-timing.js": { beginSendTiming: () => null },
        "features/goal/composer.js": {
          // 透传真实 features/goal/state.js 的 antigravityUnsupportedGoalControl，确保校验逻辑零 mock。
          antigravityUnsupportedGoalControl: (...args) => realAgyGoalControl(...args),
          goalComposerReason: () => "",
        },
      },
      async loader => {
        const goalState = await loader.importModule("features/goal/state.js");
        realAgyGoalControl = goalState.antigravityUnsupportedGoalControl;
        const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");

        const prompt = createMiniDomElement("textarea");
        prompt.value = text;
        const permissionsBtn = createMiniDomElement("button");
        permissionsBtn.dataset.saving = permissionsSaving ? "true" : "false";
        const pane = {
          primaryMain: true,
          bindingEpoch: 1,
          threadId: "t-1",
          root: createMiniDomElement("div"),
          state: { thread: { id: "t-1", backend, status: { type: "idle" } } },
          isActiveThread: () => false,
          scheduleMessages: () => {},
          renderMessages: () => {},
          reloadThread: async () => {},
        };
        const controller = createSessionSendController({
          pane,
          capabilities: { queuedEdit: true, allowEdit: true, allowCreating: false, fixedThread: false },
          getThreadId: () => "t-1",
          isCreating: () => false,
          getOwnerScope: () => "scope-1",
          getDraftKey: () => "t-1",
          dom: {
            prompt,
            optimizeBtn: createMiniDomElement("button"),
            fastBtn: createMiniDomElement("button"),
            ownershipRetryBtn: createMiniDomElement("button"),
            ownershipReleaseBtn: createMiniDomElement("button"),
            permissionsBtn,
            projectSelect: null,
          },
          state: {
            sending: false,
            stopping: false,
            selectedSkills: skills.map(s => ({ ...s })),
            selectedFileMentions: [],
            selectedInlineQuotes: [],
            quotedReferences: [],
            selectedGoal: goalMode,
            selectedScheduledAt: null,
            selectedModel: "",
            selectedEffort: "",
          },
          attachments: {
            isLoading: () => false,
            snapshot: () => [],
            imagesPayload: () => [],
            localInputsPayload: () => [],
            stagedImageConversionNote: () => "",
          },
          isDisposed: () => false,
          isScopeValid: () => true,
          isReadOnly: () => false,
          activeThread: () => pane.state.thread,
          activePaneBackend: () => backend,
          activePaneInstanceId: () => `${backend}:local`,
          effectiveModelId: () => "gpt-5",
          effectiveEffort: () => "",
          canTakeFocus: () => false,
          updateComposer: () => {},
          renderPendingArea: () => {},
          loadScheduledMessages: async () => {},
        });

        if (triggerViaKeydown) {
          let pendingSend = null;
          const blockedBy = permissionsSaving ? "permissions-saving" : fastWriting ? "fast-saving" : "ready";
          await withSessionComposerHarness(
            {
              editingQueued: activeQueuedEdit,
              text,
              sendMessage: () => {
                pendingSend = controller.sendMessage();
              },
            },
            async h => {
              h.composer.state.blockedBy = blockedBy;
              h.composer.state.quoteConflictReason = "";
              h.composer.refs.sendBtn.disabled = blockedBy !== "ready";
              h.composer.refs.sendBtn.dataset.action = "send";
              h.triggerKeydown({
                key: "Enter",
                ctrlKey: false,
                metaKey: false,
                altKey: false,
                shiftKey: false,
                repeat: false,
                preventDefault() {},
              });
              if (pendingSend) await pendingSend;
            },
          );
        } else {
          await controller.sendMessage();
        }
        controller.dispose();
      },
      {
        globals: {
          document: miniDoc,
          window: miniWin,
          matchMedia: miniWin.matchMedia,
        },
      },
    );
    return { notices, submitQueuedCalls, passed: reachedMutate };
  };

  // 1) Bug 1：队列编辑态 fast-saving / permissions-saving 按快捷键或调用 sendSessionMessage 必须弹 notice 且不穿透 submitQueuedMessageEdit / editQueued
  const editingQueuedSample = { state: "editing", threadId: "t-1", editId: "e-1", hydrating: false };
  for (const triggerViaKeydown of [false, true]) {
    const fastBlocked = await runSendController({ fastWriting: true, editingQueued: editingQueuedSample, triggerViaKeydown });
    assert.equal(fastBlocked.submitQueuedCalls, 0, `队列编辑 fast-saving (keydown=${triggerViaKeydown}) 绝不得调用 submitQueuedMessageEdit`);
    assert.equal(fastBlocked.notices.length, 1);
    assert.match(fastBlocked.notices[0].msg, /正在保存 Fast 设置/);

    const permBlocked = await runSendController({ permissionsSaving: true, editingQueued: editingQueuedSample, triggerViaKeydown });
    assert.equal(permBlocked.submitQueuedCalls, 0, `队列编辑 permissions-saving (keydown=${triggerViaKeydown}) 绝不得调用 submitQueuedMessageEdit`);
    assert.equal(permBlocked.notices.length, 1);
    assert.match(permBlocked.notices[0].msg, /正在保存权限/);
  }
  const queuedReady = await runSendController({
    fastWriting: false,
    permissionsSaving: false,
    editingQueued: editingQueuedSample,
    triggerViaKeydown: true,
  });
  assert.equal(queuedReady.submitQueuedCalls, 1, "非保存中队列编辑态应正常进入 submitQueuedMessageEdit");
  assert.equal(queuedReady.notices.length, 0);

  // 2) Bug 2：state.selectedGoal 非空但 !goalAllowed 时，session-composer.js 保持 goalMode === true、禁用按钮并提示 goalReason / quoteConflictReason
  const evalSelectedGoalDisallowed = async ({
    text = "继续优化",
    selectedGoal = "goal-draft-1",
    goalAllowed = false,
    editingQueued = null,
    quotedReferences = [],
    goalReasonValue = "当前会话不支持目标模式",
  }) =>
    withSessionComposerHarness(
      {
        text,
        backend: "codex",
        goalAllowed,
        editingQueued,
        selectedGoal,
        quotedReferences,
        goalReasonValue,
      },
      ({ composer }) => ({
        goalMode: composer.refs.sendBtn.getAttribute("aria-label") === "创建目标",
        quoteConflictReason: composer.state.quoteConflictReason,
        blockedBy: composer.state.blockedBy,
        disabled: composer.refs.sendBtn.disabled,
        title: composer.refs.sendBtn.title,
      }),
    );

  const restoredGoalNoQuotes = await evalSelectedGoalDisallowed({
    selectedGoal: "goal-draft-1",
    goalAllowed: false,
    quotedReferences: [],
    goalReasonValue: "临时侧边会话不创建持续目标，请返回主会话设置",
  });
  assert.equal(restoredGoalNoQuotes.goalMode, true, "草稿恢复 state.selectedGoal 但 !goalAllowed 时必须保持 goalMode === true");
  assert.equal(restoredGoalNoQuotes.blockedBy, "goal");
  assert.equal(restoredGoalNoQuotes.disabled, true, "此时必须同步禁用发送按钮");
  assert.equal(restoredGoalNoQuotes.title, "临时侧边会话不创建持续目标，请返回主会话设置");

  const restoredGoalWithQuotes = await evalSelectedGoalDisallowed({
    selectedGoal: "goal-draft-1",
    goalAllowed: false,
    quotedReferences: [{ id: "q1", kind: "message", text: "引用内容" }],
    goalReasonValue: "",
  });
  assert.equal(restoredGoalWithQuotes.goalMode, true);
  assert.match(restoredGoalWithQuotes.quoteConflictReason, /目标模式暂不支持附带引用/);
  assert.equal(restoredGoalWithQuotes.blockedBy, "quotes-conflict");
  assert.equal(restoredGoalWithQuotes.disabled, true);
  assert.equal(restoredGoalWithQuotes.title, restoredGoalWithQuotes.quoteConflictReason);

  const typedGoalDisallowed = await evalSelectedGoalDisallowed({
    text: "/goal 手打目标",
    selectedGoal: null,
    goalAllowed: false,
    quotedReferences: [],
  });
  assert.equal(typedGoalDisallowed.goalMode, false, "!goalAllowed 且无 selectedGoal 时 typedGoal 仍受 backendGoalReady 守卫为 null");

  // 3) Bug 3：Antigravity [Skill 芯片] + /goal 及 /goal clear 在普通发送与队列编辑均不被误拦；失效 path === "" Skill + /goal clear 仍正确拦截
  const agySkill = { name: "fai-ops", command: "fai-ops", backend: "antigravity", path: "antigravity-skill:fai-ops", _offset: 0 };
  const brokenSkill = { name: "broken", path: "", _offset: 0 };

  const runNormalAgyGoalCheck = async ({ text, skills = [], goalMode = null }) => {
    const res = await runSendController({ backend: "antigravity", text, skills, goalMode });
    return { passed: res.passed, notices: res.notices };
  };

  assert.deepEqual(
    await runNormalAgyGoalCheck({ text: "/goal", skills: [agySkill] }),
    { passed: true, notices: [] },
    "AGY 普通发送 [Skill] + /goal 不得被误拦",
  );
  assert.deepEqual(
    await runNormalAgyGoalCheck({ text: "/goal clear", skills: [agySkill] }),
    { passed: true, notices: [] },
    "AGY 普通发送 [Skill] + /goal clear 不得被误拦",
  );
  assert.deepEqual(
    await runNormalAgyGoalCheck({ text: "clear", skills: [agySkill], goalMode: "g-1" }),
    { passed: true, notices: [] },
    "AGY 目标模式 [Skill] + clear 序列化为 /fai-ops clear 不得被误拦",
  );
  const normalBrokenGoalClear = await runNormalAgyGoalCheck({ text: "/goal clear", skills: [brokenSkill] });
  assert.equal(normalBrokenGoalClear.passed, false, "AGY 普通发送失效 Skill (path === '') + /goal clear 剥离后必须拦截");
  assert.match(normalBrokenGoalClear.notices[0]?.msg || "", /Antigravity 仅支持 \/goal/);
  const normalBrokenGoalModeClear = await runNormalAgyGoalCheck({ text: "/goal clear", skills: [brokenSkill], goalMode: "g-1" });
  assert.equal(normalBrokenGoalModeClear.passed, false, "AGY 目标模式失效 Skill + /goal clear 剥离后必须拦截");
  assert.match(normalBrokenGoalModeClear.notices[0]?.msg || "", /Antigravity 仅支持 \/goal/);

  // 3b) 排队取回为普通草稿后同样走上述普通发送 AGY Skill + /goal 校验路径，不再存在独立受限 submitQueuedMessageEdit 路径
  let restoredAgyDraft = null;
  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: () => [] },
      "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
      "ui/notice.js": { notice: () => {} },
      "ui/popup.js": { closePopup: () => {} },
      "core/actions.js": { closeComposerMenus: () => {}, mutate: async fn => fn(), updateComposer: () => {} },
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => null,
        getMainPaneAttachments: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getBusy: () => false, getConnected: () => true, session: null, getStopping: () => false },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => {},
        captureReceiptOwner: () => null,
        receiptActivityForThread: () => null,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": { restoreDraft: () => {} },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32 },
      "features/composer/input-content.js": {
        queuedMessageInputDraft: msg => ({
          text: msg.context?.composerDraft?.text ?? msg.text ?? "",
          skills: msg.context?.composerDraft?.skills || [],
          fileMentions: [],
          inlineQuotes: [],
          quotes: [],
        }),
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: () => false,
        normalizeQueueInsertBeforeIds: x => x,
        persistQueuedEditDraft: async () => {},
        persistQueuedEdits: () => {},
        recoveryGeneration: 1,
        snapshotDraft: () => ({}),
        storeDraft: () => {},
        storedDraft: () => ({}),
      },
      "features/composer/options-state.js": { setSelectedEffort: () => {}, setSelectedModel: () => {} },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: () => {},
        promptOptimizationScopeKey: () => "",
      },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: () => {},
        resizeComposerInput: () => {},
        resizeEditorInput: () => {},
      },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: () => {} },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => null },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        editingQueuedPanesForEdit: () => [],
        getPaneEditingQueuedMessage: () => null,
        hasQueuedActionBusyForThread: () => false,
        queuedActionBusy: () => false,
        queuedEditById: () => null,
        queuedEdits: new Map(),
        setEditingQueuedMessage: () => {},
        setPaneEditingQueuedMessage: () => {},
        validQueuedMessageEdit: () => false,
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: () => "scope-1",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
    },
    async loader => {
      const { buildDraftFromQueuedPayload } = await loader.importModule("features/queue/queued-edit.js");
      restoredAgyDraft = buildDraftFromQueuedPayload({
        prompt: "/fai-ops /goal clear",
        skills: [],
        composerDraft: { text: "/goal clear", skills: [agySkill] },
      });
    },
  );
  assert.deepEqual(
    await runNormalAgyGoalCheck({ text: restoredAgyDraft.text, skills: restoredAgyDraft.skills }),
    { passed: true, notices: [] },
    "AGY 取回排队消息为普通草稿后，[Skill] + /goal clear 走普通发送不得被误拦",
  );
});

async function findChromiumExecutable() {
  return findHeadlessBrowserExecutable();
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.exceptions = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", err => reject(err), { once: true });
    });
    this.ws.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      }
      if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const handler of [...listeners]) {
            handler(msg.params || {});
          }
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener("close", () => {
      const err = new Error("CDP WebSocket closed");
      for (const { reject } of this.pending.values()) {
        reject(err);
      }
      this.pending.clear();
      const closeListeners = this.eventListeners.get("__close__");
      if (closeListeners) {
        for (const handler of [...closeListeners]) {
          handler(err);
        }
      }
    });
  }
  on(method, handler) {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
  }
  off(method, handler) {
    const set = this.eventListeners.get(method);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.eventListeners.delete(method);
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: result => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  /**
   * 导航至目标 URL 并严格等待新文档提交（Page.frameNavigated 匹配 loaderId）且触发 Page.loadEventFired 后再返回，
   * 替代导航后固定 setTimeout 盲等（ARCH-R29）。
   */
  async navigateAndWaitLoad(url, timeoutMs = 15000, _fromBlank = false) {
    const result = await new Promise((resolve, reject) => {
      const events = [];
      let navResult = null;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off("Page.frameNavigated", onFrameNavigated);
        this.off("Page.loadEventFired", onLoadEventFired);
        this.off("__close__", onClose);
      };

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };

      const checkDone = () => {
        if (!navResult?.loaderId) return;
        const navIdx = events.findIndex(item => item.type === "nav" && item.frameId === navResult.frameId && item.loaderId === navResult.loaderId);
        if (navIdx < 0) return;
        if (events.some((item, idx) => idx > navIdx && item.type === "load")) {
          finish(resolve, navResult);
        }
      };

      const onFrameNavigated = params => {
        if (params?.frame && !params.frame.parentId) {
          events.push({ type: "nav", frameId: params.frame.id, loaderId: params.frame.loaderId });
          checkDone();
        }
      };

      const onLoadEventFired = () => {
        events.push({ type: "load" });
        checkDone();
      };

      const onClose = err => {
        finish(reject, err || new Error(`CDP WebSocket closed during Page.navigate(${url})`));
      };

      const timer = setTimeout(() => {
        finish(reject, new Error(`CDP timeout waiting for Page.loadEventFired: ${url}`));
      }, timeoutMs);

      this.on("Page.frameNavigated", onFrameNavigated);
      this.on("Page.loadEventFired", onLoadEventFired);
      this.on("__close__", onClose);

      this.send("Page.navigate", { url }).then(
        res => {
          navResult = res;
          if (navResult?.errorText) {
            finish(reject, new Error(`Page.navigate failed (${url}): ${navResult.errorText}`));
            return;
          }
          if (!navResult?.loaderId) {
            finish(resolve, navResult);
            return;
          }
          checkDone();
        },
        err => finish(reject, err),
      );
    });

    if (!result?.loaderId && !_fromBlank && url !== "about:blank") {
      await this.navigateAndWaitLoad("about:blank", timeoutMs, true);
      return this.navigateAndWaitLoad(url, timeoutMs, true);
    }
    return result;
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page eval error: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result?.value;
  }
  async close() {
    this.eventListeners.clear();
    const err = new Error("CDP client closed");
    for (const { reject } of this.pending.values()) {
      reject(err);
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {}
  }
}

let sharedBrowserExe = null;
let sharedBrowser = null;

before(async () => {
  sharedBrowserExe = await findChromiumExecutable();
  if (!sharedBrowserExe) return;
  sharedBrowser = await launchHeadlessBrowserProcess({
    executablePath: sharedBrowserExe,
    prefix: "elves-quote-references-e2e-",
    windowSize: "1280,900",
  });
});

after(async () => {
  if (!sharedBrowser) return;
  const target = sharedBrowser;
  sharedBrowser = null;
  await target.close();
});

async function openIsolatedBrowserPage({ width = 1280, height = 900 } = {}) {
  const page = await sharedBrowser.openIsolatedPage();
  const cdp = new CdpClient(page.pageWsUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch (err) {
    await cdp.close();
    await page.close();
    throw err;
  }
  return {
    cdp,
    async close() {
      await cdp.close();
      await page.close();
    },
  };
}

async function startHarnessStaticServer() {
  const server = http.createServer(async (req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    if (cleanUrl === "/__quote-fixture.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <div id="notice" hidden></div>
  <div class="workspace">
    <main class="conversation conversation-pane" data-pane-id="main-pane" data-thread-id="t-main">
      <div class="messages" id="main-messages"></div>
      <div class="composer-area">
        <form class="composer" id="main-composer">
          <div class="composer-input">
            <div class="composer-attachments" id="main-attachments"><figure class="composer-attachment-card"><img alt="x"></figure></div>
            <div class="composer-input-content">
              <div class="composer-context-bar" id="main-quotes" hidden></div>
              <div class="prompt-editor" id="main-prompt" contenteditable="true"></div>
            </div>
          </div>
          <div class="composer-toolbar">
            <button type="button" class="send-button" id="main-send" data-action="send"></button>
          </div>
        </form>
      </div>
    </main>
    <aside class="workspace-reader-view">
      <section class="conversation-pane conversation-pane--subagent" data-pane-id="subagent-pane" data-thread-id="t-sub">
        <div class="messages" id="sub-messages">
          <article class="message agent-message" data-item-id="sub-msg-1">
            <div class="markdown"><p>来自只读子智能体的关键排查结论</p></div>
          </article>
        </div>
      </section>
      <section class="session-tools-screen" id="mobile-file-screen" hidden>
        <div class="session-tools-detail session-files-content" data-quote-file-path="src/server.rs" data-quote-file-lang="rust" data-quote-file-outside="false">
          <div class="session-files-source">
            <div class="session-files-source-line" data-line="41"><span class="session-files-row-number">41</span><span class="session-files-code-line">pub fn handle_quote() {</span></div>
            <div class="session-files-source-line" data-line="42"><span class="session-files-row-number">42</span><span class="session-files-code-line">    println!("hello");</span></div>
          </div>
        </div>
      </section>
    </aside>
  </div>
</body>
</html>`);
      return;
    }
    await serveHarnessStaticAsset(res, cleanUrl, {
      assetRoot,
      mimeTypes: MIME_TYPES,
      notFoundBody: "Not found",
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("[OPT-011 真实无头 Chromium 端到端验收] 划词工具条、弹性胶囊、静默禁止展开气泡、跨面板子智能体引用与手机全屏留页收集", async t => {
  if (!sharedBrowser) {
    t.skip("本机未检测到 Chromium/Edge，跳过浏览器端到端验收");
    return;
  }
  const { server, baseUrl } = await startHarnessStaticServer();
  let browserPage = null;

  try {
    browserPage = await openIsolatedBrowserPage({ width: 1280, height: 820 });
    const { cdp } = browserPage;
    await cdp.navigateAndWaitLoad(`${baseUrl}/__quote-fixture.html`);

    // 1) 在浏览器加载真实 ES Module：验证跨面板（右侧只读子智能体 -> 左侧主会话）、胶囊预览、清空不删外部附件、静态禁止展开气泡与定位脉冲
    const pcResult = await cdp.eval(`(async () => {
      const model = await import("/features/quotes/model.js");
      const selection = await import("/features/quotes/selection.js");
      const render = await import("/features/quotes/render.js");
      const toolbar = await import("/features/quotes/toolbar.js");
      const registry = await import("/core/pane-registry.js");
      const coordinator = await import("/core/overlay-coordinator.js");
      const userContent = await import("/features/messages/user-content.js");
      const inputContent = await import("/features/composer/input-content.js");
      const transcriptEvents = await import("/features/conversation/transcript-events.js");
      const queueState = await import("/features/queue/state.js");

      // 回归 R1-22：mergeItemProjection 必须保留已有 quotedReferences / quotePromptText 不被后续无此字段事件抹除
      const prevUserItem = {
        id: "u-merge-1",
        type: "userMessage",
        content: [{ type: "text", text: "> [AI] 原文\\n\\n提问" }],
        quotedReferences: [{ id: "q1", kind: "message", role: "assistant", preview: "原文", lineRange: [0, 1] }],
        quotePromptText: "提问"
      };
      const nextBareItem = {
        id: "u-merge-1",
        type: "userMessage",
        content: [{ type: "text", text: "> [AI] 原文\\n\\n提问" }]
      };
      const mergedItem = transcriptEvents.mergeItemProjection(prevUserItem, nextBareItem);
      const mergePreservesQuotes = Array.isArray(mergedItem.quotedReferences)
        && mergedItem.quotedReferences.length === 1
        && mergedItem.quotePromptText === "提问";

      // 回归 R1-06：queuedEditFingerprint 必须将 quotes 变化纳入指纹计算
      const fpA = await queueState.queuedEditFingerprint("editQueued", {
        prompt: "说明", quotes: [{ kind: "message", text: "A" }]
      });
      const fpB = await queueState.queuedEditFingerprint("editQueued", {
        prompt: "说明", quotes: [{ kind: "message", text: "B" }]
      });
      const fingerprintTracksQuotes = fpA !== fpB;

      // 回归 R1-20：steeringUserMessage 的 input 字段与 CRLF+尾换行附件块脱壳
      const steerText = userContent.textContent({
        type: "steeringUserMessage",
        input: [{ type: "text", text: "> [AI] 引导引用\\n\\n继续执行" }]
      });
      const crlfRestored = model.extractEditableQuotesFromItem({
        type: "userMessage",
        quotedReferences: [{ id: "q-crlf", kind: "message", role: "assistant", preview: "a", lineRange: [0, 1] }]
      }, "> [AI] a\\r\\n\\r\\n提问\\r\\n\\r\\n附加的本地文件和文件夹：\\r\\n\\"demo.txt\\"\\r\\n");
      const steeringAndCrlfOk = steerText.includes("引导引用") && crlfRestored.length === 1 && crlfRestored[0].text === "a";

      // 场景 0：userDisplayContent / messageEditText / messageCopyText 解耦 + 草稿/排队撤回无损还原
      const sampleQuotes = [
        model.normalizeQuoteInput({ kind: "message", role: "assistant", text: "第一行\\n第二行" }),
        model.normalizeQuoteInput({ kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", text: "const x = 1;" })
      ];
      const assembledMd = model.formatQuotesForCopy(sampleQuotes, "请修复这里");
      const sampleItem = {
        type: "userMessage",
        text: assembledMd,
        quotePromptText: "请修复这里",
        quotedReferences: [
          { id: "q1", kind: "message", role: "assistant", preview: "第一行 第二行", lineRange: [0, 2] },
          { id: "q2", kind: "file", path: "src/app.js", lineStart: 12, lineEnd: 14, language: "js", preview: "const x = 1;", lineRange: [3, 7] }
        ]
      };
      const editText = userContent.messageEditText(sampleItem);
      const copyTextValue = userContent.messageCopyText(sampleItem);
      const ordinaryDraft = inputContent.composerInputContent({ text: "看看这里", skills: [], quotes: sampleQuotes }, { goalMode: false });
      const goalDraft = inputContent.composerInputContent({ text: "实现目标", skills: [], quotes: sampleQuotes }, { goalMode: true });
      const queuedRestored = inputContent.queuedMessageInputDraft({
        text: assembledMd,
        context: {
          prompt: assembledMd,
          skills: [],
          quotes: model.serializeQuotesPayload(sampleQuotes),
          composerDraft: { text: "请修复这里", skills: [], quotes: model.serializeQuotesPayload(sampleQuotes) }
        }
      });
      const contentCheckOk = editText === "请修复这里"
        && copyTextValue === assembledMd
        && ordinaryDraft.quotes.length === 2
        && goalDraft.quotes.length === 0
        && queuedRestored.text === "请修复这里"
        && queuedRestored.quotes.length === 2;

      const quotesBar = document.getElementById("main-quotes");
      const promptEl = document.getElementById("main-prompt");
      const messagesEl = document.getElementById("main-messages");
      const attachmentsEl = document.getElementById("main-attachments");

      const state = { quotedReferences: [] };
      const mainPane = {
        id: "main-pane",
        mode: "main",
        visible: true,
        disposed: false,
        threadId: "t-main",
        capabilities: { writable: true },
        root: document.querySelector('[data-pane-id="main-pane"]'),
        refs: { messages: messagesEl, prompt: promptEl },
        composer: {
          state,
          isComposerReady: () => true,
          focusAfterQuote: () => { promptEl.focus(); return true; },
          addQuote(raw) {
            const res = model.addQuoteToList(state.quotedReferences, raw);
            if (!res.ok) return res;
            state.quotedReferences = res.quotes;
            syncBar();
            return res;
          },
          removeQuote(q) {
            state.quotedReferences = state.quotedReferences.filter(x => x.id !== q.id);
            syncBar();
          },
          clearQuotes() {
            state.quotedReferences = [];
            syncBar();
          }
        }
      };
      const subPane = {
        id: "subagent-pane",
        mode: "subagent",
        visible: true,
        disposed: false,
        threadId: "t-sub",
        capabilities: { writable: false },
        root: document.querySelector('[data-pane-id="subagent-pane"]'),
        refs: { messages: document.getElementById("sub-messages") },
        composer: null
      };
      function syncBar() {
        render.renderComposerQuotesBar(quotesBar, state.quotedReferences, {
          ownerPaneId: mainPane.id,
          pane: mainPane,
          onRemove: q => mainPane.composer.removeQuote(q),
          onClearAll: () => mainPane.composer.clearQuotes()
        });
      }
      registry.registerMainConversationPane(mainPane);
      registry.registerConversationPane(subPane);
      toolbar.installQuoteSelectionController();

      // 渲染一条历史 AI 回复供后续气泡点击定位
      const aiArticle = document.createElement("article");
      aiArticle.className = "message agent-message";
      aiArticle.dataset.itemId = "ai-msg-1";
      aiArticle.innerHTML = '<div class="markdown"><p>主会话 AI 原文内容用于定位验证</p></div>';
      messagesEl.append(aiArticle);

      // 场景 A：PC 宽屏从右侧只读子智能体划词，浮动工具条出现并引用到左侧主会话
      const subTextNode = document.querySelector('#sub-messages p').firstChild;
      const range = document.createRange();
      range.setStart(subTextNode, 0);
      range.setEnd(subTextNode, subTextNode.textContent.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      await new Promise(r => setTimeout(r, 60));

      const toolbarEl = document.querySelector(".quote-selection-toolbar");
      const toolbarVisible = Boolean(toolbarEl && !toolbarEl.hidden);
      // 验证选区右键菜单提供「引用到输入框」且不破坏当前选区
      const ctxAction = toolbar.resolveContextMenuQuoteAction();
      const ctxHasQuote = Boolean(ctxAction && ctxAction.label === "引用到输入框");
      toolbarEl?.querySelector(".quote-toolbar-btn.is-primary")?.click();
      await new Promise(r => setTimeout(r, 40));

      // 再加第二条主会话引用以出现「清空引用」
      mainPane.composer.addQuote({ kind: "message", role: "assistant", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main", text: "主会话 AI 原文内容" });

      const pillCountAfterAdd = quotesBar.querySelectorAll(".quote-pill").length;
      const composerPillTexts = [...quotesBar.querySelectorAll(".quote-pill-main")].map(el => el.textContent.trim());
      const hasClearAll = Boolean(quotesBar.querySelector(".quote-clear-all"));

      // 点击第一条胶囊打开预览 Popover，并验证：
      // 1) 头部样式类对齐（R1-24）；
      // 2) 重复 syncBar()（模拟运行态 updateComposer）原位复用胶囊 DOM、不破坏再次点击 toggle 关闭（R2-09）；
      // 3) 切入审批紧凑态 compactSummary=true 时自动关闭 Popover 不悬空（R2-09）；
      // 4) 外部点击经 coordinator 关闭（R1-19）。
      const firstPillBtn = quotesBar.querySelector(".quote-pill-main");
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      syncBar();
      const pillReusedOnSync = quotesBar.querySelector(".quote-pill-main") === firstPillBtn;
      const popoverNode = document.querySelector(".quote-preview-popover");
      const popoverOpen = Boolean(popoverNode);
      const popoverHeaderNode = popoverNode?.querySelector(".quote-preview-header");
      const popoverHeaderDisplay = popoverHeaderNode ? getComputedStyle(popoverHeaderNode).display : "";
      const popoverTitleText = popoverNode?.querySelector(".quote-preview-title")?.textContent?.trim() || "";
      // 再次点击同一胶囊切换关闭
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 150));
      const popoverToggledClosed = !document.querySelector(".quote-preview-popover");
      // 重新打开后切入 compactSummary 自动关闭
      firstPillBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      render.renderComposerQuotesBar(quotesBar, state.quotedReferences, {
        compactSummary: true,
        ownerPaneId: mainPane.id,
        pane: mainPane
      });
      const popoverClosedOnCompact = !document.querySelector(".quote-preview-popover");
      syncBar();
      // 重新打开后验证外部点击关闭
      quotesBar.querySelector(".quote-pill-main")?.click();
      await new Promise(r => setTimeout(r, 40));
      const outsideEvent = { target: document.body, composedPath: () => [document.body] };
      coordinator.dismissOverlaysOutside(outsideEvent, { kinds: ["quote-preview"] });
      await new Promise(r => setTimeout(r, 150));
      const popoverClosedOutside = !document.querySelector(".quote-preview-popover");
      render.closeQuotePreviewPopover({ immediate: true });

      // 点击「清空引用」，校验外部 .composer-attachments 完好无损
      quotesBar.querySelector(".quote-clear-all")?.click();
      const attachmentsIntact = attachmentsEl.querySelectorAll(".composer-attachment-card").length === 1;
      const quotesCleared = quotesBar.hidden && state.quotedReferences.length === 0;

      // 场景 B：已发送气泡单条与多条引用条——严格静态无展开效果、点击直接定位并触发脉冲高亮（且即使旁路带 label:"AI 回复" 也不展示来源描述）
      const singleBar = render.renderMessageQuotesBar({
        quotedReferences: [{ id: "m1", kind: "message", role: "assistant", label: "AI 回复", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main", preview: "主会话 AI 原文内容" }]
      }, { pane: mainPane });
      const singleLineText = singleBar.querySelector(".message-quote-line")?.textContent?.trim() || "";
      const singleLineTitle = singleBar.querySelector(".message-quote-line")?.title || "";
      const multiBar = render.renderMessageQuotesBar({
        quotedReferences: [
          { id: "m2", kind: "file", path: "src/server.rs", lineStart: 41, lineEnd: 42, preview: "pub fn handle_quote()" },
          { id: "m3", kind: "workspaceFile", path: "README.md", fileKind: "file", preview: "README.md" }
        ]
      }, { pane: mainPane });
      messagesEl.append(singleBar, multiBar);

      const hasAnyExpandControl = Boolean(
        singleBar.querySelector("details, summary, [aria-expanded], .quote-expand")
        || multiBar.querySelector("details, summary, [aria-expanded], .quote-expand")
      );
      singleBar.querySelector(".message-quote-line")?.click();
      await new Promise(r => setTimeout(r, 60));
      const locatedPulsed = aiArticle.classList.contains("quote-locate-pulse");

      // 场景 C：项目外文件划词降级为无路径代码片段 & 大文件非首段（无 data-line）不输出伪绝对行号
      const outsideWrap = document.createElement("div");
      outsideWrap.className = "session-tools-detail session-files-content";
      outsideWrap.dataset.quoteFilePath = "C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts";
      outsideWrap.dataset.quoteFileOutside = "true";
      outsideWrap.dataset.quoteFileLang = "text";
      outsideWrap.innerHTML = '<div class="session-files-source"><div class="session-files-source-line"><span class="session-files-code-line">127.0.0.1 localhost</span></div></div>';
      document.body.append(outsideWrap);
      const outText = outsideWrap.querySelector(".session-files-code-line").firstChild;
      const outRange = document.createRange();
      outRange.setStart(outText, 0);
      outRange.setEnd(outText, outText.textContent.length);
      sel.removeAllRanges();
      sel.addRange(outRange);
      const outsideCandidate = selection.extractSelectionQuote();
      outsideWrap.remove();
      const outsideSafe = Boolean(outsideCandidate?.quote && outsideCandidate.quote.kind === "code" && !outsideCandidate.quote.path && !outsideCandidate.quote.lineStart);

      // 场景 D（R1-17 + R2-07 + R2-14）：真实 renderTurnErrorNotice 挂载锚点、跨文档分节合并标题、经真实 markdown()+DOMPurify 清洗保留 data-code-lang
      const turnErrorMod = await import("/features/conversation/turn-error.js");
      const mdMod = await import("/markdown.js");
      const errNotice = turnErrorMod.renderTurnErrorNotice({ message: "上游返回 HTTP 502 Bad Gateway", statusCode: 502 }, {
        itemId: "turn-error:turn-42"
      });
      messagesEl.append(errNotice);
      const errText = errNotice.querySelector(".turn-error-text").lastChild;
      const errRange = document.createRange();
      errRange.setStart(errText, 0);
      errRange.setEnd(errText, errText.textContent.length);
      sel.removeAllRanges();
      sel.addRange(errRange);
      const errCandidate = selection.extractSelectionQuote();
      const errorQuoteOk = Boolean(errCandidate?.quote?.role === "error" && errCandidate?.quote?.sourceMessageId === "turn-error:turn-42");
      errNotice.remove();

      const docWrap = document.createElement("div");
      docWrap.className = "session-files-content";
      docWrap.dataset.quoteFilePath = "docs/manual.pdf";
      docWrap.dataset.quoteFileOutside = "false";
      docWrap.innerHTML = '<section class="session-files-document-section" data-section-title="第 1 页"><p>第一页末尾</p></section>'
        + '<section class="session-files-document-section" data-section-title="第 2 页"><p>第二页开头</p></section>';
      document.body.append(docWrap);
      const d1 = docWrap.querySelectorAll("p")[0].firstChild;
      const d2 = docWrap.querySelectorAll("p")[1].firstChild;
      const docRange = document.createRange();
      docRange.setStart(d1, 0);
      docRange.setEnd(d2, d2.textContent.length);
      sel.removeAllRanges();
      sel.addRange(docRange);
      const docCandidate = selection.extractSelectionQuote();
      const crossSectionDocOk = Boolean(docCandidate?.quote?.kind === "doc" && docCandidate?.quote?.location === "第 1 页 – 第 2 页");
      docWrap.remove();

      // 真实经 markdown() + DOMPurify 渲染代码块（R2-07 回归：绝不绕过 DOMPurify）
      if (!mdMod.isMarkdownRendererReady()) {
        const mdReady = new Promise(resolve => window.addEventListener("elves-markdown-ready", resolve, { once: true }));
        mdMod.markdown("init");
        await mdReady;
      }
      const codeArticle = document.createElement("article");
      codeArticle.className = "message agent-message";
      codeArticle.dataset.itemId = "code-msg-1";
      const mdBody = document.createElement("div");
      mdBody.className = "markdown";
      const fence = String.fromCharCode(96).repeat(3);
      mdBody.innerHTML = mdMod.markdown(fence + "rust\\nfn run() {}\\n" + fence);
      codeArticle.append(mdBody);
      messagesEl.append(codeArticle);
      const codeNode = codeArticle.querySelector("pre > code").firstChild;
      const codeRange = document.createRange();
      codeRange.setStart(codeNode, 0);
      codeRange.setEnd(codeNode, codeNode.textContent.length);
      sel.removeAllRanges();
      sel.addRange(codeRange);
      const codeCandidate = selection.extractSelectionQuote();
      const codeLangOk = Boolean(codeCandidate?.quote?.kind === "code" && codeCandidate?.quote?.language === "rust");
      const maliciousWrap = document.createElement("div");
      maliciousWrap.innerHTML = mdMod.markdown(fence + "rust;alert(1)\\nfn x() {}\\n" + fence);
      const maliciousLangStripped = !maliciousWrap.querySelector("[data-code-lang]");
      codeArticle.remove();

      // 场景 E（R3 架构收口回归）：路径安全对齐、Git 子目录/软链接/UNC 单源去重、同面板双容器 Popover 隔离、折叠活动组 manualOpen 同步与隐藏面板拒静默
      const badRelRejected = [
        "./C:/Users/victim/.ssh/id_rsa",
        "FILE:///etc/passwd",
        ".git./config",
        "src/foo:ads"
      ].every(p => model.normalizeWorkspaceRelativePath(p) === "");
      const subdirQuote = [{ kind: "workspaceFile", path: "packages/app/src/index.ts" }];
      const symlinkQuote = [{ kind: "workspaceFile", path: "src/alias.rs", resolvedPath: "E:\\\\repo\\\\real\\\\impl.rs" }];
      const repoInputFilesQuote = [{ kind: "workspaceFile", path: "tests/input-files/case1.json", resolvedPath: "E:\\\\repo\\\\tests\\\\input-files\\\\case1.json" }];
      const resolvedReadmeQuote = [{ kind: "workspaceFile", path: "README.md", resolvedPath: "E:\\\\projects\\\\app\\\\README.md" }];
      const legacyReadmeQuote = [{ kind: "workspaceFile", path: "README.md" }];
      const mentionDedupOk = model.isMentionOwnedByWorkspaceQuotes("E:\\\\repo\\\\packages\\\\app\\\\src\\\\index.ts", subdirQuote, "E:\\\\repo\\\\packages\\\\app")
        && model.isMentionOwnedByWorkspaceQuotes("\\\\\\\\?\\\\UNC\\\\wsl.localhost\\\\Ubuntu\\\\repo\\\\packages\\\\app\\\\src\\\\index.ts", subdirQuote, "//wsl.localhost/Ubuntu/repo/packages/app")
        && model.isMentionOwnedByWorkspaceQuotes("E:/repo/real/impl.rs", symlinkQuote, "E:/repo")
        && model.isMentionOwnedByWorkspaceQuotes("E:/repo/tests/input-files/case1.json", repoInputFilesQuote, "E:/repo")
        && !model.isMentionOwnedByWorkspaceQuotes("E:\\\\projects\\\\README.md", resolvedReadmeQuote, "E:\\\\projects\\\\app")
        && !model.isMentionOwnedByWorkspaceQuotes("C:\\\\Users\\\\u\\\\AppData\\\\remote-input-files\\\\dev1\\\\b1\\\\0\\\\README.md", legacyReadmeQuote, "")
        && !model.isMentionOwnedByWorkspaceQuotes("C:\\\\Users\\\\u\\\\AppData\\\\staged-input-files\\\\index.ts", subdirQuote, "E:\\\\repo\\\\packages\\\\app");

      // R3-C01 + C-02 + C-03 + C-05：同面板双容器隔离、打开后键盘焦点落入 Popover 内、window.resize 零 TypeError、切入 disabled 立即关闭 Popover
      const inlineBar = document.createElement("div");
      inlineBar.className = "composer-context-bar message-editor-quotes";
      quotesBar.after(inlineBar);
      const inlineQuotes = [model.normalizeQuoteInput({ id: "inline-q1", kind: "message", role: "assistant", text: "行内编辑引用" })];
      render.renderComposerQuotesBar(inlineBar, inlineQuotes, { ownerPaneId: "main", pane: mainPane, onRemove: () => {} });
      inlineBar.querySelector(".quote-pill-main")?.click();
      await new Promise(r => setTimeout(r, 30));
      const focusInsidePopover = Boolean(document.querySelector(".quote-preview-popover")?.contains(document.activeElement));
      // 触发 window.resize 必须零异常且 Popover 维持打开
      window.dispatchEvent(new Event("resize"));
      await new Promise(r => setTimeout(r, 40));
      const resizeNoCrashAndAlive = Boolean(document.querySelector(".quote-preview-popover"));
      render.renderComposerQuotesBar(quotesBar, [], { ownerPaneId: "main", pane: mainPane });
      const inlinePopoverSurvivedMainRefresh = Boolean(document.querySelector(".quote-preview-popover"));
      render.renderComposerQuotesBar(inlineBar, inlineQuotes, { disabled: true, ownerPaneId: "main", pane: mainPane, onRemove: () => {} });
      const popoverClosedOnDisabled = !document.querySelector(".quote-preview-popover");
      render.closeQuotePreviewPopover({ immediate: true, container: inlineBar });
      inlineBar.remove();

      // R3-B01 + B-01 回归：定位折叠态残留节点置 manualOpen=true；定位同轮普通可见消息绝不误展上方无关折叠活动组
      const collapsedDetails = document.createElement("details");
      collapsedDetails.className = "activity-group collapsible";
      collapsedDetails.dataset.activityKey = "turn-act:1";
      collapsedDetails.open = false;
      const collapsedBody = document.createElement("div");
      collapsedBody.className = "activity-body";
      const foldedItem = document.createElement("article");
      foldedItem.className = "message agent-message commentary";
      foldedItem.dataset.itemId = "folded-commentary-1";
      foldedItem.textContent = "折叠态残留 commentary";
      collapsedBody.append(foldedItem);
      collapsedDetails.append(collapsedBody);
      messagesEl.append(collapsedDetails);
      const unrelatedDetails = document.createElement("details");
      unrelatedDetails.className = "activity-group collapsible";
      unrelatedDetails.dataset.activityKey = "turn-act:unrelated";
      unrelatedDetails.open = false;
      messagesEl.append(unrelatedDetails);
      const actRecord = { node: collapsedDetails, body: collapsedBody, manualOpen: false, work: [{ id: "folded-commentary-1" }], turn: { items: [{ id: "folded-commentary-1" }, { id: "ai-msg-1" }] }, scheduleRender: () => {} };
      const unrelatedAct = { node: unrelatedDetails, body: document.createElement("div"), manualOpen: false, work: [{ id: "tool-other-1" }], turn: { items: [{ id: "tool-other-1" }, { id: "ai-msg-1" }] }, scheduleRender: () => {} };
      mainPane.state = { renderedActivities: new Map([["turn-act:1", actRecord], ["turn-act:unrelated", unrelatedAct]]) };
      await render.locateQuoteTarget({ kind: "message", sourceMessageId: "ai-msg-1", sourceThreadId: "t-main" }, { pane: mainPane });
      const unrelatedActivityStayedClosed = unrelatedAct.manualOpen === false && unrelatedDetails.open === false && actRecord.manualOpen === false;
      const locatedFolded = await render.locateQuoteTarget({ kind: "message", sourceMessageId: "folded-commentary-1", sourceThreadId: "t-main" }, { pane: mainPane });
      const foldedActivityKeptOpen = locatedFolded === true && actRecord.manualOpen === true && collapsedDetails.open === true && unrelatedDetails.open === false;
      collapsedDetails.remove();
      unrelatedDetails.remove();
      mainPane.state = {};

      // B-04 回归：源码第 41 行三击导致 endOffset === 0 落入第 42 行起点（中间夹 user-select:none 行号）时，行号必须归一化为 L41-L41
      const screenEl = document.getElementById("mobile-file-screen");
      const prevScreenHidden = screenEl.hidden;
      screenEl.hidden = false;
      const tripleStart = screenEl.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const tripleNext = screenEl.querySelector('[data-line="42"] .session-files-code-line').firstChild;
      const tripleRange = document.createRange();
      tripleRange.setStart(tripleStart, 0);
      tripleRange.setEnd(tripleNext, 0);
      sel.removeAllRanges();
      sel.addRange(tripleRange);
      const tripleCandidate = selection.extractSelectionQuote();
      const tripleClickLineExact = Boolean(tripleCandidate?.quote?.lineStart === 41 && tripleCandidate?.quote?.lineEnd === 41);
      sel.removeAllRanges();
      screenEl.hidden = prevScreenHidden;

      // B-04 回归扩展：多行源码带 user-select:none 行号在 endOffset===0 时必须保留换行且绝不混入行号；
      // 带 <br> 的用户消息三击跨过折叠 <details> 与 [hidden] 横幅落入下条消息起点时必须保留换行且不混入折叠残留文字
      const multiCodeWrap = document.createElement("div");
      multiCodeWrap.className = "session-files-content";
      multiCodeWrap.dataset.quoteFilePath = "src/demo.rs";
      multiCodeWrap.dataset.quoteFileOutside = "false";
      multiCodeWrap.dataset.quoteFileLang = "rust";
      multiCodeWrap.innerHTML = '<div class="session-files-source">'
        + '<div class="session-files-source-line" data-line="41"><span class="session-tools-line-number" style="user-select:none">41</span><span class="session-files-code-line">fn a() {</span></div>'
        + '<div class="session-files-source-line" data-line="42"><span class="session-tools-line-number" style="user-select:none">42</span><span class="session-files-code-line">  return 1;</span></div>'
        + '<div class="session-files-source-line" data-line="43"><span class="session-tools-line-number" style="user-select:none">43</span><span class="session-files-code-line">}</span></div>'
        + '</div>';
      document.body.append(multiCodeWrap);
      const ml41 = multiCodeWrap.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const ml43 = multiCodeWrap.querySelector('[data-line="43"] .session-files-code-line').firstChild;
      const mlRange = document.createRange();
      mlRange.setStart(ml41, 0);
      mlRange.setEnd(ml43, 0);
      sel.removeAllRanges();
      sel.addRange(mlRange);
      const mlCandidate = selection.extractSelectionQuote();
      const multiLineSourceClean = Boolean(
        mlCandidate?.quote?.lineStart === 41 && mlCandidate?.quote?.lineEnd === 42
        && mlCandidate?.quote?.text.includes("\\n")
        && !mlCandidate?.quote?.text.includes("42")
      );
      sel.removeAllRanges();
      multiCodeWrap.remove();

      const uMsg = document.createElement("article");
      uMsg.className = "message user-message";
      uMsg.dataset.itemId = "u-triple-1";
      uMsg.innerHTML = '<div class="user-bubble"><p>三击第一行<br>三击第二行</p></div>';
      const closedAct = document.createElement("details");
      closedAct.className = "activity-group collapsible";
      closedAct.open = false;
      closedAct.innerHTML = '<summary class="activity-summary">用时 2 秒</summary><div class="activity-body"><article class="message agent-message commentary">折叠残留幽灵文字</article></div>';
      const hiddenBanner = document.createElement("div");
      hiddenBanner.className = "side-thread-expired-banner";
      hiddenBanner.hidden = true;
      hiddenBanner.textContent = "隐藏横幅文字";
      const nextMsg = document.createElement("article");
      nextMsg.className = "message agent-message";
      nextMsg.dataset.itemId = "a-triple-2";
      nextMsg.innerHTML = '<div class="markdown"><p>下条消息开头</p></div>';
      messagesEl.append(uMsg, closedAct, hiddenBanner, nextMsg);
      const uTripleRange = document.createRange();
      uTripleRange.setStart(uMsg.querySelector("p").firstChild, 0);
      uTripleRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(uTripleRange);
      const uTripleCandidate = selection.extractSelectionQuote();
      const tripleAcrossClosedDetailsOk = Boolean(
        uTripleCandidate?.quote?.sourceMessageId === "u-triple-1"
        && uTripleCandidate?.quote?.text === "三击第一行\\n三击第二行"
        && !String(uTripleCandidate?.quote?.text || "").includes("折叠残留幽灵文字")
        && multiLineSourceClean
      );

      // B3-1 回归：Element startContainer（startOffset > 0 及 startOffset === childNodes.length）跨折叠 <details> 绝不吞入未选中前置内容
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-p1">未选中第一段</p><p id="b3-p2">选中第二段</p></div>';
      const b3Bubble = uMsg.querySelector(".user-bubble");
      const b3P1 = uMsg.querySelector("#b3-p1");
      const b3Range1 = document.createRange();
      b3Range1.setStart(b3Bubble, 1);
      b3Range1.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range1);
      const b3ElOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      const b3Range2 = document.createRange();
      b3Range2.setStart(b3P1, b3P1.childNodes.length);
      b3Range2.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range2);
      const b3ElEndOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-br">第一行<br>第二行</p></div>';
      const b3BrP = uMsg.querySelector("#b3-br");
      const b3Range3 = document.createRange();
      b3Range3.setStart(b3BrP, 2);
      b3Range3.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3Range3);
      const b3BrOffsetText = selection.extractSelectionQuote()?.quote?.text || "";
      const b3ElementStartOffsetOk = b3ElOffsetText === "选中第二段"
        && b3ElEndOffsetText === "选中第二段"
        && b3BrOffsetText === "第二行";

      // B3-2 回归：Element startContainer 内仅有被忽略节点跨折叠 <details> 时必须阻断返回 null，绝不越界吞入下条消息
      uMsg.innerHTML = '<div class="user-bubble"><p id="b3-ok">第一段</p><p id="b3-ignored"><span aria-hidden="true">•</span></p></div>';
      const b3IgnoredRange = document.createRange();
      b3IgnoredRange.setStart(uMsg.querySelector("#b3-ignored"), 0);
      b3IgnoredRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3IgnoredRange);
      const b3IgnoredBlocked = selection.extractSelectionQuote() === null;

      // B3-3 回归：文本节点末尾（startOffset === length）拖过被忽略节点与折叠 <details> 时必须返回 null，绝不回退泄露 rawText
      uMsg.innerHTML = '<div class="user-bubble"><p>用户消息<span aria-hidden="true">★</span></p></div>';
      const b3TailText = uMsg.querySelector("p").firstChild;
      const b3TailRange = document.createRange();
      b3TailRange.setStart(b3TailText, b3TailText.textContent.length);
      b3TailRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(b3TailRange);
      const b3EmptyClipBlocked = selection.extractSelectionQuote() === null;

      // B3-4 回归：真实 markdown() 渲染的表格/嵌套块单元格/列表/引用块/行内标签紧跟折叠 <details> 触发裁剪时，必须完整保留 \\t、单 \\n 与行内空格
      const mdMsg = document.createElement("article");
      mdMsg.className = "message agent-message";
      mdMsg.dataset.itemId = "a-md-b3";
      const mdContainer = document.createElement("div");
      mdContainer.className = "markdown";
      mdMsg.append(mdContainer);
      uMsg.before(mdMsg);
      uMsg.remove();

      mdContainer.innerHTML = mdMod.markdown("| 列A | 列B |\\n| --- | --- |\\n| 值1 | 值2 |");
      const tblRange = document.createRange();
      tblRange.setStart(mdContainer.querySelector("th").firstChild, 0);
      tblRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(tblRange);
      const b3TableText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = "<table><tbody><tr><td><div>A</div><div>B</div></td><td><div>C</div></td></tr></tbody></table>";
      const nestedTblRange = document.createRange();
      nestedTblRange.setStart(mdContainer.querySelector("td div").firstChild, 0);
      nestedTblRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(nestedTblRange);
      const b3NestedTableText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("- 第一项\\n- 第二项");
      const listRange = document.createRange();
      listRange.setStart(mdContainer.querySelector("li").firstChild, 0);
      listRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(listRange);
      const b3ListText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("> 引用一\\n> 引用二\\n\\n普通段落");
      const bqSoftRange = document.createRange();
      bqSoftRange.setStart(mdContainer.querySelector("blockquote p").firstChild, 0);
      bqSoftRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(bqSoftRange);
      const b3BlockquoteSoftText = selection.extractSelectionQuote()?.quote?.text || "";

      mdContainer.innerHTML = mdMod.markdown("> 引用一\\n>\\n> 引用二\\n\\n普通段落");
      const bqParaRange = document.createRange();
      bqParaRange.setStart(mdContainer.querySelector("blockquote p").firstChild, 0);
      bqParaRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(bqParaRange);
      const b3BlockquoteParaText = selection.extractSelectionQuote()?.quote?.text || "";

      const bt = String.fromCharCode(96);
      mdContainer.innerHTML = mdMod.markdown("请查看 " + bt + "foo()" + bt + " 和 **bar** 逻辑");
      const inlineRange = document.createRange();
      inlineRange.setStart(mdContainer.querySelector("p").firstChild, 0);
      inlineRange.setEnd(nextMsg.querySelector("p").firstChild, 0);
      sel.removeAllRanges();
      sel.addRange(inlineRange);
      const b3InlineText = selection.extractSelectionQuote()?.quote?.text || "";

      const b3MarkdownClipOk = b3TableText === "列A\\t列B\\n值1\\t值2"
        && b3NestedTableText === "A\\nB\\tC"
        && b3ListText === "第一项\\n第二项"
        && b3BlockquoteSoftText === "引用一 引用二\\n普通段落"
        && b3BlockquoteParaText === "引用一\\n引用二\\n普通段落"
        && b3InlineText === "请查看 foo() 和 bar 逻辑";

      sel.removeAllRanges();
      mdMsg.remove(); closedAct.remove(); hiddenBanner.remove(); nextMsg.remove();

      // R3-B02：隐藏态侧边面板无法激活恢复可见时，locateQuoteTarget 必须返回 false 而不对不可见 DOM 静默返回 true
      const hiddenPaneEl = document.createElement("div");
      hiddenPaneEl.hidden = true;
      const hiddenMsg = document.createElement("article");
      hiddenMsg.dataset.itemId = "hidden-side-msg-1";
      hiddenPaneEl.append(hiddenMsg);
      document.body.append(hiddenPaneEl);
      const hiddenPane = { id: "side-hidden-r3", mode: "side", threadId: "t-hidden-r3", root: hiddenPaneEl, visible: false, disposed: false };
      registry.registerConversationPane(hiddenPane);
      const hiddenLocateResult = await render.locateQuoteTarget({ kind: "message", sourceMessageId: "hidden-side-msg-1", sourceThreadId: "t-hidden-r3" }, { pane: mainPane });
      registry.unregisterConversationPane("side-hidden-r3");
      hiddenPaneEl.remove();

      return {
        contentCheckOk,
        mergePreservesQuotes,
        fingerprintTracksQuotes,
        steeringAndCrlfOk,
        toolbarVisible,
        ctxHasQuote,
        outsideSafe,
        errorQuoteOk,
        crossSectionDocOk,
        codeLangOk,
        maliciousLangStripped,
        badRelRejected,
        mentionDedupOk,
        focusInsidePopover,
        resizeNoCrashAndAlive,
        inlinePopoverSurvivedMainRefresh,
        popoverClosedOnDisabled,
        unrelatedActivityStayedClosed,
        foldedActivityKeptOpen,
        tripleClickLineExact,
        tripleAcrossClosedDetailsOk,
        b3ElementStartOffsetOk,
        b3IgnoredBlocked,
        b3EmptyClipBlocked,
        b3MarkdownClipOk,
        b3Debug: { b3ElOffsetText, b3ElEndOffsetText, b3BrOffsetText, b3TableText, b3NestedTableText, b3ListText, b3BlockquoteSoftText, b3BlockquoteParaText, b3InlineText },
        hiddenLocateResult,
        pillCountAfterAdd,
        hasClearAll,
        pillReusedOnSync,
        popoverOpen,
        popoverHeaderDisplay,
        popoverTitleText,
        composerPillTexts,
        popoverToggledClosed,
        popoverClosedOnCompact,
        popoverClosedOutside,
        attachmentsIntact,
        quotesCleared,
        singleLineCount: singleBar.querySelectorAll(".message-quote-line").length,
        singleLineText,
        singleLineTitle,
        multiChipCount: multiBar.querySelectorAll(".message-quote-chip").length,
        hasAnyExpandControl,
        locatedPulsed
      };
    })()`);

    assert.equal(pcResult.contentCheckOk, true, "userDisplayContent / messageEditText / messageCopyText 解耦及排队撤回草稿无损还原必须全部通过");
    assert.equal(pcResult.mergePreservesQuotes, true, "mergeItemProjection 必须保留既有 quotedReferences / quotePromptText");
    assert.equal(pcResult.fingerprintTracksQuotes, true, "queuedEditFingerprint 必须感知 quotes 变化");
    assert.equal(pcResult.steeringAndCrlfOk, true, "steeringUserMessage 的 input 提取与 CRLF 附件脱壳必须正确");
    assert.equal(pcResult.toolbarVisible, true, "PC 划词后应弹出浮动工具条");
    assert.equal(pcResult.ctxHasQuote, true, "选区右键菜单应提供「引用到输入框」入口");
    assert.equal(pcResult.outsideSafe, true, "项目外文件且无绝对行号时必须降级为无路径、无伪行号代码片段");
    assert.equal(pcResult.errorQuoteOk, true, "真实 renderTurnErrorNotice 错误详情划词应识别 role='error' 与稳定 itemId 锚点");
    assert.equal(pcResult.crossSectionDocOk, true, "跨文档/PDF 分节选区应合并起止分节标题");
    assert.equal(pcResult.codeLangOk, true, "经真实 markdown()+DOMPurify 渲染的代码块划词必须保留并提取 data-code-lang='rust'");
    assert.equal(pcResult.maliciousLangStripped, true, "非白名单恶意 data-code-lang 必须被 DOMPurify 拦截");
    assert.equal(pcResult.badRelRejected, true, "前端路径校验必须与后端一致拒绝 ./C:/、FILE:、.git. 与 NTFS ADS");
    assert.equal(pcResult.mentionDedupOk, true, "共享 mention 去重单源必须支持 Git 子目录、软链接 resolvedPath、WSL UNC 且绝不误删暂存上传附件");
    assert.equal(pcResult.focusInsidePopover, true, "打开预览 Popover 后焦点必须进入弹窗内部，确保键盘 Tab 可达");
    assert.equal(pcResult.resizeNoCrashAndAlive, true, "预览 Popover 打开期间触发 window.resize 必须零 TypeError 异常且维持打开");
    assert.equal(pcResult.inlinePopoverSurvivedMainRefresh, true, "主编辑框空重绘绝不能误杀同面板行内编辑器的引用预览 Popover");
    assert.equal(pcResult.popoverClosedOnDisabled, true, "胶囊栏切入 disabled 态时必须立即关闭归属预览 Popover");
    assert.equal(pcResult.unrelatedActivityStayedClosed, true, "定位普通可见消息绝不能误展开同轮无关折叠活动组");
    assert.equal(pcResult.foldedActivityKeptOpen, true, "定位折叠态残留活动组节点必须同步置 activity.manualOpen=true 防止下帧自动合拢");
    assert.equal(pcResult.tripleClickLineExact, true, "三击整行 endOffset===0 落入下一行起点时必须归一化不产生 +1 行号偏差");
    assert.equal(
      pcResult.tripleAcrossClosedDetailsOk,
      true,
      "三击用户消息末段跨过折叠 <details> 与 [hidden] 横幅落入下条消息起点时必须准确提取纯正文且不混入折叠残留文字",
    );
    assert.equal(
      pcResult.b3ElementStartOffsetOk,
      true,
      `Element startContainer 偏移跨折叠 <details> 绝不能吞入前置未选中内容: ${JSON.stringify(pcResult.b3Debug)}`,
    );
    assert.equal(pcResult.b3IgnoredBlocked, true, "Element startContainer 仅含被忽略节点跨折叠 <details> 时必须阻断返回 null");
    assert.equal(pcResult.b3EmptyClipBlocked, true, "文本节点末尾拖过被忽略节点与折叠 <details> 裁剪为空时必须返回 null 绝不回退 rawText");
    assert.equal(
      pcResult.b3MarkdownClipOk,
      true,
      `真实 markdown() 表格/嵌套块单元格/列表/引用块/行内标签裁剪必须完整保留制表符与单换行: ${JSON.stringify(pcResult.b3Debug)}`,
    );
    assert.equal(pcResult.hiddenLocateResult, false, "隐藏态面板无法恢复可见时不得静默返回 true");
    assert.equal(pcResult.pillCountAfterAdd, 2, "跨面板只读子智能体划词应引用到左侧主会话，且可累计多条");
    assert.equal(pcResult.hasClearAll, true, "2 条及以上引用应显示清空引用按钮");
    assert.equal(pcResult.pillReusedOnSync, true, "引用内容未变时重复渲染必须原位复用胶囊节点保护焦点与 Popover trigger");
    assert.equal(pcResult.popoverOpen, true, "点击编辑框胶囊应弹出预览 Popover");
    assert.equal(pcResult.popoverHeaderDisplay, "flex", "Popover 头部 .quote-preview-header 必须命中样式表 flex 布局");
    assert.equal(
      pcResult.composerPillTexts.some(t => /AI 回复|我的消息|思考过程|命令输出|错误详情|AI 代码|代码片段/.test(t)),
      false,
      `编辑区引用胶囊不得包含来源信息描述: ${JSON.stringify(pcResult.composerPillTexts)}`,
    );
    assert.equal(
      /AI 回复|我的消息|思考过程|命令输出|错误详情|AI 代码|代码片段/.test(pcResult.popoverTitleText),
      false,
      `预览 Popover 标题不得包含来源信息描述: ${pcResult.popoverTitleText}`,
    );
    assert.equal(pcResult.singleLineText, "主会话 AI 原文内容", "已发送气泡引用条应直接显示摘录文本而不前置「AI 回复」");
    assert.equal(pcResult.singleLineTitle, "主会话 AI 原文内容", "已发送气泡引用条 title 应直接显示摘录文本而不前置「AI 回复：」");
    assert.equal(pcResult.popoverToggledClosed, true, "再次点击同一胶囊必须能正常切换关闭预览 Popover");
    assert.equal(pcResult.popoverClosedOnCompact, true, "切入审批紧凑态时必须自动关闭预览 Popover 不悬空");
    assert.equal(pcResult.popoverClosedOutside, true, "点击外部区域必须关闭引用预览 Popover");
    assert.equal(pcResult.attachmentsIntact, true, "清空引用绝不能误删外部 .composer-attachments 附件");
    assert.equal(pcResult.quotesCleared, true, "点击清空引用后引用栏应清空并隐藏");
    assert.equal(pcResult.singleLineCount, 1, "已发送单条引用应渲染 1 行微引用条");
    assert.equal(pcResult.multiChipCount, 2, "已发送多条引用应渲染单行横排微胶囊");
    assert.equal(pcResult.hasAnyExpandControl, false, "已发送气泡严禁存在任何展开控件或 aria-expanded 展开交互");
    assert.equal(pcResult.locatedPulsed, true, "点击已发送气泡引用条应直接定位原消息并触发高亮脉冲");

    // 2) 手机窄屏全屏文件页（390×844 + 粗指针触屏模拟）：悬浮吸底条 z-index > 300、留页第 2 次划词不互挡、计数递增
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const mobileResult = await cdp.eval(`(async () => {
      const screen = document.getElementById("mobile-file-screen");
      screen.hidden = false;
      const line1 = screen.querySelector('[data-line="41"] .session-files-code-line').firstChild;
      const line2 = screen.querySelector('[data-line="42"] .session-files-code-line').firstChild;
      const range = document.createRange();
      range.setStart(line1, 0);
      range.setEnd(line1, line1.textContent.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));

      const mobileBar = document.querySelector(".quote-mobile-bar");
      const barStyle = mobileBar ? getComputedStyle(mobileBar) : null;
      const barVisible = Boolean(mobileBar && !mobileBar.hidden);
      const barPosition = barStyle?.position || "";
      const barZIndex = Number(barStyle?.zIndex || 0);

      mobileBar?.querySelector(".quote-mobile-bar-btn")?.click();
      await new Promise(r => setTimeout(r, 60));

      const screenStillOpen = !screen.hidden;
      const dock = document.querySelector(".quote-mobile-dock");
      const dockVisible = Boolean(dock && !dock.hidden);
      const dockText = dock?.querySelector(".quote-mobile-dock-count")?.textContent || "";
      const dockZIndex = dock ? Number(getComputedStyle(dock).zIndex || 0) : 0;

      // 回归 R1-13：手机全屏第 2 次划词时 dock 必须主动让位隐藏避免遮挡 mobileBar，点击后计数更新为 2 处
      const range2 = document.createRange();
      range2.setStart(line2, 0);
      range2.setEnd(line2, line2.textContent.length);
      sel.removeAllRanges();
      sel.addRange(range2);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));
      const dockHiddenDuringSecondSelect = Boolean(dock?.hidden);
      const barVisibleOnSecondSelect = Boolean(mobileBar && !mobileBar.hidden);
      mobileBar?.querySelector(".quote-mobile-bar-btn")?.click();
      await new Promise(r => setTimeout(r, 60));
      const dockTextAfterSecond = dock?.querySelector(".quote-mobile-dock-count")?.textContent || "";

      // C-04 / B-03 回归：留页收集后再次划词并按返回键/Esc 取消选区，mobileBar 关闭且留页收集条 dock 必须恢复可见
      const coordinatorMod = await import("/core/overlay-coordinator.js");
      const range3 = document.createRange();
      range3.setStart(line1, 0);
      range3.setEnd(line1, line1.textContent.length);
      sel.removeAllRanges();
      sel.addRange(range3);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise(r => setTimeout(r, 320));
      let backPrevented = false;
      coordinatorMod.handleOverlayEscape({ preventDefault() { backPrevented = true; }, stopPropagation() {} }, { kinds: ["quote-toolbar"] });
      const dockRestoredAfterEsc = Boolean(backPrevented && mobileBar?.hidden && dock && !dock.hidden && (dock.querySelector(".quote-mobile-dock-count")?.textContent || "").includes("已引用 2 处"));

      return {
        barVisible, barPosition, barZIndex, screenStillOpen, dockVisible, dockText, dockZIndex,
        dockHiddenDuringSecondSelect, barVisibleOnSecondSelect, dockTextAfterSecond, dockRestoredAfterEsc
      };
    })()`);

    assert.equal(mobileResult.barVisible, true, "手机全屏文件页划词后应展示悬浮吸底引用条");
    assert.equal(mobileResult.barPosition, "fixed", "手机吸底条必须 position: fixed 脱离文档流不顶飞选区");
    assert.ok(mobileResult.barZIndex > 300, `手机吸底条 z-index 必须 > 300，实际为 ${mobileResult.barZIndex}`);
    assert.equal(mobileResult.screenStillOpen, true, "手机全屏文件页点击引用后必须留在当前页方便连续收集");
    assert.equal(mobileResult.dockVisible, true, "留页收集后应展示计数与一键返回会话条");
    assert.match(mobileResult.dockText, /已引用 1 处/);
    assert.ok(mobileResult.dockZIndex > 300, `留页收集条 z-index 必须 > 300，实际为 ${mobileResult.dockZIndex}`);
    assert.equal(mobileResult.dockHiddenDuringSecondSelect, true, "第 2 次划词时计数条必须自动退让隐藏防止遮挡确认按钮");
    assert.equal(mobileResult.barVisibleOnSecondSelect, true, "第 2 次划词时悬浮引用条必须正常弹出");
    assert.match(mobileResult.dockTextAfterSecond, /已引用 2 处/);
    assert.equal(mobileResult.dockRestoredAfterEsc, true, "留页收集后再次划词按返回键/Esc 取消时必须恢复留页收集条而不销毁计数");

    assert.deepEqual(cdp.exceptions, [], `真实浏览器执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (browserPage) await browserPage.close();
    server.close();
  }
});

test("已发送消息气泡内引用胶囊与编辑区视觉/结构一致、桌面 200px/220px 且手机 140px、不展示来源角色描述", async () => {
  const css = loadHarnessCss();
  const barDecls = css.getDeclarations(".composer-context-bar", { media: null });
  assert.equal(barDecls.get("display"), "flex");
  assert.equal(barDecls.get("flex-wrap"), "nowrap");
  assert.equal(barDecls.get("align-items"), "center");
  assert.equal(barDecls.get("gap"), "6px");
  assert.equal(barDecls.get("min-width"), "0");
  assert.equal(barDecls.get("max-width"), "100%");
  assert.equal(barDecls.get("overflow-x"), "auto");
  assert.equal(barDecls.get("overflow-y"), "hidden");

  const pillDecls = css.getDeclarations(".quote-pill", { media: null });
  assert.equal(pillDecls.get("display"), "inline-flex");
  assert.equal(pillDecls.get("align-items"), "center");
  assert.equal(pillDecls.get("flex"), "0 0 auto");
  assert.equal(pillDecls.get("max-width"), "min(100%,220px)");

  assert.equal(css.getDeclarationValue(".quote-clear-all", "white-space", { media: null }), "nowrap");
  assert.equal(css.getDeclarationValue(".message-quotes-bar.is-single", "max-width", { media: null }), "min(100%,200px)");

  for (const sel of [".message-quote-line", ".message-quote-chip"]) {
    const decls = css.getDeclarations(sel, { media: null });
    assert.equal(decls.get("max-width"), "min(100%,200px)", `${sel} 桌面最大宽度须为 200px`);
    assert.equal(decls.get("min-height"), "28px", `${sel} 最小高度须为 28px`);
    assert.equal(decls.get("padding"), "4px 8px", `${sel} 内边距须为 4px 8px`);
    assert.equal(decls.get("border"), "1px solid var(--line)", `${sel} 边框须与编辑区一致`);
    assert.equal(decls.get("border-radius"), "8px", `${sel} 圆角须为 8px`);
    assert.equal(decls.get("background"), "color-mix(in srgb,var(--text) 4%,var(--composer-bg))", `${sel} 背景须与编辑区一致`);
  }

  for (const sel of [".quote-pill", ".message-quotes-bar.is-single", ".message-quote-line", ".message-quote-chip"]) {
    assert.equal(css.getDeclarationValue(sel, "max-width", { media: "(max-width: 760px)" }), "min(100%,140px)", `手机端 <=760px 下 ${sel} 最大宽度须为 140px`);
  }

  const iconDecls = css.getDeclarations(".message-quote-icon", { media: null });
  assert.equal(iconDecls.get("width"), "14px");
  assert.equal(iconDecls.get("height"), "14px");
  assert.equal(iconDecls.get("flex"), "0 0 14px");
  assert.equal(iconDecls.get("color"), "var(--muted)");

  assert.ok(
    css.findRules('.message-quote-line[data-kind="workspaceFile"] .message-quote-icon').length > 0,
    '须保留 .message-quote-line[data-kind="workspaceFile"] .message-quote-icon 规则',
  );
  assert.equal(css.findRules(".quote-pill-sub").length, 0, "不得残留 .quote-pill-sub 规则");
  assert.equal(css.findRules(".message-quote-preview").length, 0, "不得残留 .message-quote-preview 规则");
  assert.equal(
    css.hasAnyDeclaration(".quote-pill", "max-width", "100%", { media: "max-width: 760px" }),
    false,
    "粗指针/移动端不得将 .quote-pill max-width 覆写为 100%",
  );
  assert.equal(
    css.hasAnyDeclaration(".message-quotes-bar", "max-width", "100%", { media: "max-width: 760px" }),
    false,
    "粗指针/移动端不得将 .message-quotes-bar max-width 覆写为 100%",
  );

  // 真实运行 features/quotes/render.js：验证编辑区与已发送消息气泡引用不展示来源角色描述、无 .quote-pill-sub / .message-quote-preview、title 不拼接“来源：摘录”
  const rDoc = {
    hidden: false,
    body: createMiniDomElement("body"),
    documentElement: createMiniDomElement("html"),
    activeElement: null,
    createElement: tag => createMiniDomElement(tag),
    createTextNode: txt => ({ nodeType: 3, textContent: String(txt ?? "") }),
    createDocumentFragment: () => createMiniDomElement("fragment"),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  await withHarnessMocks(
    {
      "ui/dom.js": {
        $: () => null,
        element: (tag, cls = "", txt = "") => createMiniDomElement(tag, cls, txt),
        button: (tx, lb, cb, cls = "") => createMiniDomElement("button", cls, tx),
        mergeClassList,
        normalizeSize,
        setAttr,
      },
      "ui/icons.js": { icon: name => createMiniDomElement("span", "ui-icon", name) },
      "ui/motion.js": { canAnimateMotion: () => false, waitForMotionEnd: () => null },
      "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
      "core/overlay-coordinator.js": {
        ...(await import("../assets/harness/core/overlay-coordinator.js")),
        registerOverlay: () => () => {},
      },
      "core/pane-registry.js": { ...(await import("../assets/harness/core/pane-registry.js")) },
      "core/state.js": { getSidebar: () => null },
      "features/shell-state.js": { sessionTools: null },
      "features/messages/activity-state.js": { revealActivityItem() {} },
    },
    async loader => {
      const renderMod = await loader.importModule("features/quotes/render.js");
      const aiQuote = {
        id: "q-ai-1",
        kind: "message",
        role: "assistant",
        label: "AI 回复",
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

      const composerBar = createMiniDomElement("div", "composer-context-bar");
      renderMod.renderComposerQuotesBar(composerBar, [aiQuote, fileQuote], { onRemove() {}, onClearAll() {} });
      assert.equal(composerBar.querySelectorAll(".quote-pill-sub").length, 0, "编辑区引用胶囊不得渲染 .quote-pill-sub");
      const composerPills = composerBar.querySelectorAll(".quote-pill");
      assert.equal(composerPills.length, 2);
      assert.equal(composerPills[0].textContent.includes("AI 回复"), false, "无 path 消息引用不得展示来源角色描述“AI 回复”");
      assert.equal(composerPills[0].textContent.includes("真实消息摘录内容"), true);

      const singleMsgBar = renderMod.renderMessageQuotesBar({ quotedReferences: [aiQuote] });
      assert.ok(singleMsgBar);
      assert.equal(singleMsgBar.querySelectorAll(".message-quote-preview").length, 0, "已发送消息气泡引用不得渲染 .message-quote-preview");
      const lineBtn = singleMsgBar.querySelector(".message-quote-line");
      assert.ok(lineBtn);
      assert.equal(lineBtn.textContent.includes("AI 回复"), false, "消息气泡引用不得展示来源角色描述");
      assert.equal(lineBtn.textContent.includes("真实消息摘录内容"), true);
      assert.notEqual(lineBtn.title, "AI 回复：真实消息摘录内容", "按钮 title 不得拼接“来源：摘录”");
      assert.equal(lineBtn.title, "真实消息摘录内容");

      const multiMsgBar = renderMod.renderMessageQuotesBar({ quotedReferences: [aiQuote, fileQuote] });
      const chips = multiMsgBar.querySelectorAll(".message-quote-chip");
      assert.equal(chips.length, 2);
      assert.equal(chips[1].title, "src/app.js", "带路径引用 title 应展示完整路径");
    },
    { globals: { document: rDoc, window: { addEventListener() {}, removeEventListener() {} } } },
  );
});

test("[OPT-011 真实无头 Chromium 焦点回归] 划词引用后先清旧选区再聚焦 ProseMirror，焦点与可见光标同步返回编辑区且立即可输入", async t => {
  if (!sharedBrowser) {
    t.skip("本机未检测到 Chrome/Edge/Playwright Chromium，跳过无头浏览器焦点回归");
    return;
  }
  const { server, baseUrl } = await startHarnessStaticServer();
  let browserPage = null;

  try {
    browserPage = await openIsolatedBrowserPage({ width: 1280, height: 900 });
    const { cdp } = browserPage;
    await cdp.navigateAndWaitLoad(`${baseUrl}/__quote-fixture.html`);

    const setup = await cdp.eval(`(async () => {
      const registry = await import("/core/pane-registry.js");
      const pmPrompt = await import("/features/composer/prosemirror-prompt.js");
      const promptEditor = await import("/features/composer/prompt-editor.js");
      const model = await import("/features/quotes/model.js");
      const render = await import("/features/quotes/render.js");
      const toolbar = await import("/features/quotes/toolbar.js");

      const promptEl = document.getElementById("main-prompt");
      const quotesBar = document.getElementById("main-quotes");
      const messagesEl = document.getElementById("main-messages");
      const aiArticle = document.createElement("article");
      aiArticle.className = "message agent-message";
      aiArticle.dataset.itemId = "ai-focus-1";
      aiArticle.innerHTML = '<div class="markdown"><p id="ai-focus-p">一段用于验证划词引用后自动聚焦编辑区的正文</p></div>';
      messagesEl.append(aiArticle);

      const ctrl = pmPrompt.mountProseMirrorPrompt(promptEl, {
        isReadOnly: () => false,
        allowSkills: () => true,
        allowedSkillBackend: () => "codex"
      });
      const state = { quotedReferences: [] };
      const mainPane = {
        id: "main-pane",
        mode: "main",
        visible: true,
        disposed: false,
        threadId: "t-main",
        capabilities: { writable: true },
        root: document.querySelector('[data-pane-id="main-pane"]'),
        refs: { prompt: promptEl, quotesBar, messages: messagesEl },
        composer: {
          state,
          canAddQuote: () => true,
          focusAfterQuote() {
            const ok = promptEditor.focusPromptEditor(promptEl, { intent: "user-edit", requireFocusGuard: false });
            if (ok) registry.setFocusedConversationPane(mainPane);
            return ok;
          },
          addQuote(raw, { focus = true } = {}) {
            const res = model.addQuoteToList(state.quotedReferences, raw);
            if (!res.ok) return res;
            state.quotedReferences = res.quotes;
            render.renderComposerQuotesBar(quotesBar, state.quotedReferences, { ownerPaneId: mainPane.id, pane: mainPane });
            if (focus) mainPane.composer.focusAfterQuote();
            return res;
          }
        }
      };
      registry.registerMainConversationPane(mainPane);
      toolbar.installQuoteSelectionController();

      window.__focusInspect = () => {
        const sel = window.getSelection();
        return {
          activeIsPrompt: document.activeElement === promptEl,
          pmHasFocus: ctrl.view.hasFocus(),
          rangeCount: sel ? sel.rangeCount : 0,
          anchorInPrompt: Boolean(sel?.anchorNode && promptEl.contains(sel.anchorNode)),
          isCollapsed: sel ? sel.isCollapsed : false,
          quoteCount: state.quotedReferences.length,
          text: promptEl.textContent
        };
      };
      window.__triggerZombieAndRecover = () => {
        window.getSelection()?.removeAllRanges?.();
        const before = window.__focusInspect();
        promptEditor.focusPromptEditor(promptEl, { intent: "user-edit", requireFocusGuard: false });
        const after = window.__focusInspect();
        return { before, after };
      };

      const p = document.getElementById("ai-focus-p");
      const r = document.createRange();
      r.setStart(p.firstChild, 0);
      r.setEnd(p.firstChild, 10);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      await new Promise(res => setTimeout(res, 60));
      const btn = document.querySelector(".quote-toolbar-btn.is-primary");
      const rect = btn?.getBoundingClientRect();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
    })()`);

    assert.ok(setup, "划词后应展示浮动工具条引用按钮");
    // 用真实鼠标点击浮动工具条「引用」按钮
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: setup.x, y: setup.y, button: "none" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: setup.x, y: setup.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: setup.x, y: setup.y, button: "left", clickCount: 1 });
    await new Promise(r => setTimeout(r, 80));

    const afterQuote = await cdp.eval("window.__focusInspect()");
    assert.equal(afterQuote.quoteCount, 1, "引用应已加入编辑框");
    assert.equal(afterQuote.activeIsPrompt, true, "引用完成后焦点必须自动回到编辑区");
    assert.equal(afterQuote.pmHasFocus, true, "ProseMirror 必须处于聚焦态");
    assert.equal(afterQuote.rangeCount, 1, "引用完成后 DOM Selection 必须保持有效光标，禁止被 clearBrowserSelection 抹为 0");
    assert.equal(afterQuote.anchorInPrompt, true, "光标锚点必须落在编辑框内部");

    // 无需点击编辑框，直接敲键应立即输入文字
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: "A", key: "A", unmodifiedText: "A" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "A" });
    await new Promise(r => setTimeout(r, 50));
    const afterTyping = await cdp.eval("window.__focusInspect()");
    assert.equal(afterTyping.text, "A", "引用完成后无需再点任何区域即可直接打字");

    // 即使外部意外清空选区制造僵尸焦点，focusPromptEditor 也必须同步恢复 ProseMirror 光标
    const recovery = await cdp.eval("window.__triggerZombieAndRecover()");
    assert.equal(recovery.before.rangeCount, 0);
    assert.equal(recovery.after.rangeCount, 1, "focusPromptEditor 必须修复僵尸焦点并恢复 DOM 光标");
    assert.equal(recovery.after.anchorInPrompt, true);

    // 回归：点击已选中会话文本内部时，浮动工具条必须单次平稳隐藏，严禁在 pointerup 微任务中闪现重开再二次隐藏
    const pRect = await cdp.eval(`(() => {
      const r = document.getElementById("ai-focus-p").getBoundingClientRect();
      return { left: r.left, top: r.top, height: r.height };
    })()`);
    const lineY = pRect.top + pRect.height / 2;
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pRect.left + 8, y: lineY, button: "none" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pRect.left + 8, y: lineY, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pRect.left + 160, y: lineY, button: "left", buttons: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pRect.left + 160, y: lineY, button: "left", clickCount: 1 });
    await new Promise(r => setTimeout(r, 60));

    const openBeforeClick = await cdp.eval(`(() => {
      const bar = document.querySelector(".quote-selection-toolbar");
      window.__reopenCount = 0;
      const obs = new MutationObserver(() => {
        if (bar && !bar.hidden && !bar.classList.contains("is-closing")) window.__reopenCount++;
      });
      if (bar) obs.observe(bar, { attributes: true, attributeFilter: ["class", "hidden"] });
      window.__flashObs = obs;
      return Boolean(bar && !bar.hidden && !bar.classList.contains("is-closing"));
    })()`);
    assert.equal(openBeforeClick, true, "真实鼠标拖拽划选后应正常展示浮动工具条");

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pRect.left + 80, y: lineY, button: "none" });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pRect.left + 80, y: lineY, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pRect.left + 80, y: lineY, button: "left", clickCount: 1 });
    await new Promise(r => setTimeout(r, 180));

    const flashResult = await cdp.eval(`(() => {
      window.__flashObs?.disconnect();
      const bar = document.querySelector(".quote-selection-toolbar");
      return { reopenCount: window.__reopenCount, hidden: Boolean(bar?.hidden) };
    })()`);
    assert.equal(flashResult.reopenCount, 0, "点击已选中文本内部时浮动工具条不得在隐藏后再次闪现");
    assert.equal(flashResult.hidden, true, "点击已选中文本内部后浮动工具条应平稳隐藏");

    assert.deepEqual(cdp.exceptions, [], `执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (browserPage) await browserPage.close();
    server.close();
  }
});

test("[OPT-011 行内短引用单元测试] 单源路由阈值、纯 Markdown 序列化、精确 promptRange、普通编辑对账与气泡安全渲染", async () => {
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

  // 3) serializeComposerPromptParts：经原生 ESM 加载真实 prompt-editor.js 与 file-mentions.js，验证混合文本 + @file + $skill + 多个行内短引用 + Emoji 的精确 Unicode 码点 promptRange
  const mixed = await withHarnessMocks(
    {
      "platform.js": { isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: () => "" },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => false,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({}),
      },
      "core/state.js": { getPageLeaving: () => false, session: null },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing: () => {} },
      "features/composer/prosemirror-prompt.js": MOCK_PROSEMIRROR_PROMPT,
      "features/composer/skill-catalog.js": { setSelectedSkills: () => {} },
      "features/goal/state.js": { setSelectedGoal: () => {} },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: () => {} },
      "features/session/capabilities.js": { privateInputScope: () => "scope-1" },
    },
    async loader => {
      const { serializeComposerPromptParts } = await loader.importModule("features/composer/prompt-editor.js");
      // 中文紧贴「暗色 2」，英文代码 token 自动补齐空格避免粘连，且紧跟 @file 时强制补空格防路径吞入
      // 注：UTF-16 索引中 "  "(0..2) + "🚀"(2..4) + "请把"(4..6) + "改为"(6..8) + "然后检查"(8..12)
      return serializeComposerPromptParts(
        "  🚀请把改为然后检查",
        [],
        false,
        [{ path: "src/app.js", _offset: 6, _order: 0 }],
        [
          { id: "iq-1", kind: "message", role: "assistant", text: "暗色 2", placement: "inline", _offset: 6, _order: 1 },
          { id: "iq-2", kind: "code", text: "darkThemeV2", placement: "inline", _offset: 8, _order: 2 },
        ],
      );
    },
  );
  assert.equal(mixed.prompt, "🚀请把 @src/app.js 「暗色 2」改为 `darkThemeV2` 然后检查");
  assert.equal(mixed.inlineQuotesWithRanges.length, 2);
  const chars = Array.from(mixed.prompt);
  const sliceRange = r => chars.slice(r[0], r[1]).join("");
  assert.equal(sliceRange(mixed.inlineQuotesWithRanges[0].promptRange), "「暗色 2」", "含 Emoji 前缀与前导空白 trim 后 Unicode 码点区间必须精确命中");
  assert.equal(sliceRange(mixed.inlineQuotesWithRanges[1].promptRange), "`darkThemeV2`", "代码类行内引用 Unicode 码点区间必须精确命中");

  // 4) splitQuotesByPlacement、formatQuotesForCopy 与历史纯文本编辑对账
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

  // 5) markdown-renderer.js 精确 promptRange 替换：仅命中真实区间，绝不误伤手打同名文字或代码块
  const noopPurify = () => ({
    addHook() {},
    sanitize: html => html,
  });
  const renderer = createMarkdownRenderer({ marked, Marked, Renderer, createDOMPurify: noopPurify });
  const rawMsg = "使用「暗色 2」对比手打「暗色 2」与代码 `「暗色 2」`";
  const html = renderer.markdown(rawMsg, [], {
    userMessage: true,
    inlineQuotes: [
      {
        id: "iq-render-1",
        kind: "message",
        role: "assistant",
        text: "暗色 2",
        preview: "暗色 2",
        placement: "inline",
        promptRange: [2, 8],
      },
    ],
  });
  const matches = html.match(/class="inline-quote message-inline-quote"/g) || [];
  assert.equal(matches.length, 1, "仅 promptRange=[2,8] 对应的一处应渲染为 .message-inline-quote，手打同名文字与行内代码绝不误替换");
  assert.ok(html.includes("对比手打「暗色 2」"), "手打相同字面量必须保持纯文本");
  assert.ok(html.includes("<code>「暗色 2」</code>"), "行内代码中的相同字面量必须原样保留");

  // 6) 第 1 轮 Flash 审查回归：
  //    a) extractEditableQuotesFromItem 从 quotePromptText 按 promptRange 无损反解含前导/连续空格/制表符与代码反引号的行内短引用，
  //       确保纯文本历史编辑重提对账不丢失元数据；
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

  //    b) markdown-renderer.js 行内短引用占位符与 @path 紧邻互不破坏（前/后紧邻文本引用均正常渲染，代码引用后紧邻 @path 维持隔离）
  const adjAfterFile = "@src/app.js「暗色 2」";
  const adjAfterFileHtml = renderer.markdown(adjAfterFile, [], {
    userMessage: true,
    inlineQuotes: [{ id: "adj-1", kind: "message", role: "assistant", preview: "暗色 2", placement: "inline", promptRange: [11, 17] }],
  });
  assert.match(adjAfterFileHtml, /data-file-mention-path="src\/app\.js"/, "@path 紧跟行内短引用时不得吞并占位符破坏路径");
  assert.match(adjAfterFileHtml, /class="inline-quote message-inline-quote"/, "@path 后紧跟的行内短引用必须正常渲染为微标");

  const adjBeforeFile = "「暗色 2」 @src/app.js";
  const adjBeforeFileHtml = renderer.markdown(adjBeforeFile, [], {
    userMessage: true,
    inlineQuotes: [{ id: "adj-2", kind: "message", role: "assistant", preview: "暗色 2", placement: "inline", promptRange: [0, 6] }],
  });
  assert.match(adjBeforeFileHtml, /class="inline-quote message-inline-quote"/, "前置行内短引用必须正常渲染");
  assert.match(
    adjBeforeFileHtml,
    /class="inline-file message-file-mention"[^>]*data-file-mention-path="src\/app\.js"/,
    "空格分隔后的 @path 应正常识别文件芯片",
  );

  const adjTightBeforeFile = "「暗色 2」@src/app.js";
  const adjTightBeforeFileHtml = renderer.markdown(adjTightBeforeFile, [], {
    userMessage: true,
    inlineQuotes: [{ id: "adj-2b", kind: "message", role: "assistant", preview: "暗色 2", placement: "inline", promptRange: [0, 6] }],
  });
  assert.match(adjTightBeforeFileHtml, /class="inline-quote message-inline-quote"/);
  assert.doesNotMatch(
    adjTightBeforeFileHtml,
    /message-file-mention/,
    "无空格紧接 `」` 的 @path 不得渲染为文件芯片，与 file-mentions.js 及后端 quote_refs.rs 左边界严格三端同构",
  );

  const adjCodeBeforeFile = "`foo`@src/app.js";
  const adjCodeBeforeFileHtml = renderer.markdown(adjCodeBeforeFile, [], {
    userMessage: true,
    inlineQuotes: [{ id: "adj-3", kind: "code", role: "assistant", preview: "foo", placement: "inline", promptRange: [0, 5] }],
  });
  assert.match(adjCodeBeforeFileHtml, /class="inline-quote message-inline-quote"/);
  assert.doesNotMatch(adjCodeBeforeFileHtml, /message-file-mention/, "反引号代码类行内引用紧接 @path 应维持与行内代码一致的隔离规则");
});

test("[OPT-011 真实无头 Chromium 行内短引用 E2E 回归] 短引用插光标处、长/路径引用入顶部、序列化与已发送气泡行内渲染定位", async t => {
  if (!sharedBrowser) {
    t.skip("本机未检测到 Chrome/Edge/Playwright Chromium，跳过无头浏览器行内引用回归");
    return;
  }
  const { server, baseUrl } = await startHarnessStaticServer();
  let browserPage = null;

  try {
    browserPage = await openIsolatedBrowserPage({ width: 1280, height: 900 });
    const { cdp } = browserPage;
    await cdp.navigateAndWaitLoad(`${baseUrl}/__quote-fixture.html`);

    const result = await cdp.eval(`(async () => {
      const registry = await import("/core/pane-registry.js");
      const pmPrompt = await import("/features/composer/prosemirror-prompt.js");
      const promptEditor = await import("/features/composer/prompt-editor.js");
      const inputContent = await import("/features/composer/input-content.js");
      const model = await import("/features/quotes/model.js");
      const render = await import("/features/quotes/render.js");
      const mdMod = await import("/markdown.js");
      const mediaMod = await import("/features/messages/media.js");

      await mdMod.warmMarkdownRenderer();

      const promptEl = document.getElementById("main-prompt");
      const quotesBar = document.getElementById("main-quotes");
      const messagesEl = document.getElementById("main-messages");

      // 准备一条历史 AI 消息供短引用点击定位验证
      const aiArticle = document.createElement("article");
      aiArticle.className = "message agent-message";
      aiArticle.dataset.itemId = "ai-inline-src-1";
      aiArticle.innerHTML = '<div class="markdown"><p>推荐主题选项：暗色 2 与极简浅色。</p></div>';
      messagesEl.append(aiArticle);

      const state = { quotedReferences: [], selectedInlineQuotes: [] };
      const ctrl = pmPrompt.mountProseMirrorPrompt(promptEl, {
        isReadOnly: () => false,
        allowSkills: () => true,
        allowedSkillBackend: () => "codex",
        onDocChange: docState => {
          state.selectedInlineQuotes = docState.inlineQuotes || [];
        }
      });

      const mainPane = {
        id: "main-pane",
        mode: "main",
        visible: true,
        disposed: false,
        threadId: "t-main",
        capabilities: { writable: true },
        root: document.querySelector('[data-pane-id="main-pane"]'),
        refs: { prompt: promptEl, quotesBar, messages: messagesEl },
        composer: {
          state,
          canAddQuote: () => true,
          addQuote(raw) {
            const normalized = model.normalizeQuoteInput(raw);
            if (!normalized) return { ok: false };
            if (model.isInlineQuoteCandidate(normalized)) {
              const entry = { ...normalized, placement: "inline" };
              const inserted = pmPrompt.insertPmInlineQuoteAtCaret(promptEl, entry);
              if (!inserted) return { ok: false };
              state.selectedInlineQuotes = pmPrompt.extractStateFromDoc(ctrl.view.state.doc).inlineQuotes;
              return { ok: true, placement: "inline", quote: entry };
            }
            const res = model.addQuoteToList(state.quotedReferences, normalized);
            if (!res.ok) return res;
            state.quotedReferences = res.quotes;
            render.renderComposerQuotesBar(quotesBar, state.quotedReferences, { ownerPaneId: mainPane.id, pane: mainPane });
            return { ...res, placement: "top" };
          }
        }
      };
      registry.registerMainConversationPane(mainPane);

      // 1) 在编辑器写入「使用作为默认」，并将光标精确定位在「使用」之后（offset=2）
      promptEditor.writePromptContent(promptEl, "使用作为默认", [], false, [], []);
      promptEditor.focusPromptEditor(promptEl, { intent: "user-edit", requireFocusGuard: false });
      const posBetween = pmPrompt.plainOffsetToPmPos(ctrl.view.state.doc, 2);
      const { TextSelection } = await import("/vendor/prosemirror.esm.js");
      ctrl.view.dispatch(ctrl.view.state.tr.setSelection(TextSelection.create(ctrl.view.state.doc, posBetween)));

      // 2) 引用短内容「暗色 2」：应就地插入行内 chip，顶部栏保持隐藏
      const shortRes = mainPane.composer.addQuote({
        kind: "message",
        role: "assistant",
        sourceMessageId: "ai-inline-src-1",
        sourceThreadId: "t-main",
        text: "暗色 2"
      });
      const inlineChipAfterInsert = promptEl.querySelector(".inline-quote");
      const topBarHiddenAfterShort = quotesBar.hidden && state.quotedReferences.length === 0;
      const docAfterShort = pmPrompt.extractStateFromDoc(ctrl.view.state.doc);

      // 3) 再引用一条超过 60 字的长文本与一条带路径文件引用：应全部路由到顶部，不影响行内 chip
      const longRes = mainPane.composer.addQuote({
        kind: "message",
        role: "assistant",
        sourceMessageId: "ai-inline-src-1",
        text: "这是一段明显超过六十个字符的长引用内容，用于确认系统会自动将其路由到输入框顶部引用胶囊栏而不会塞入正文编辑行内干扰自然输入体验。"
      });
      const fileRes = mainPane.composer.addQuote({
        kind: "file",
        path: "src/theme.css",
        lineStart: 12,
        lineEnd: 15,
        text: ":root { --bg: #111; }"
      });

      // 4) 组装发送载荷，验证 prompt、quotes 与 composerDraft 完整精确
      const payload = inputContent.composerInputContent({
        text: docAfterShort.text,
        skills: [],
        fileMentions: [],
        inlineQuotes: docAfterShort.inlineQuotes,
        quotes: state.quotedReferences
      }, { goalMode: false });

      // 5) 点击行内 chip 打开预览浮层，点击移除按钮删除行内 chip
      const inlineQuoteObj = state.selectedInlineQuotes[0];
      render.openQuotePreviewPopover(inlineQuoteObj, inlineChipAfterInsert, {
        pane: mainPane,
        onRemove: () => {
          pmPrompt.removePmInlineQuoteById(promptEl, inlineQuoteObj.id);
          state.selectedInlineQuotes = pmPrompt.extractStateFromDoc(ctrl.view.state.doc).inlineQuotes;
        }
      });
      await new Promise(r => setTimeout(r, 30));
      const popoverOpened = Boolean(document.querySelector(".quote-preview-popover"));
      document.querySelector('.quote-preview-popover [aria-label="移除此引用"]')?.click();
      await new Promise(r => setTimeout(r, 30));
      const inlineCountAfterRemove = promptEl.querySelectorAll(".inline-quote").length;

      // 6) 已发送用户气泡渲染：纯行内短引用场景顶部不显示 .message-quotes-bar，正文行内渲染 .message-inline-quote，点击定位高亮源消息
      const inlinePayloadOnly = payload.quotes.filter(q => q.placement === "inline");
      const userArticle = document.createElement("article");
      userArticle.className = "message user-message";
      const bubble = document.createElement("div");
      bubble.className = "user-bubble";
      const mdEl = document.createElement("div");
      mdEl.className = "markdown";
      bubble.append(mdEl);
      userArticle.append(bubble);
      messagesEl.append(userArticle);
      const topBarForInlineOnly = render.renderMessageQuotesBar({ quotedReferences: [] }, { pane: mainPane });
      mediaMod.setMarkdown(mdEl, payload.prompt, [], {
        userMessage: true,
        inlineQuotes: inlinePayloadOnly,
        quotePane: mainPane
      });
      const sentInlineChip = mdEl.querySelector(".message-inline-quote");
      const sentChipText = sentInlineChip?.textContent?.trim() || "";
      const sentChipHasIcon = Boolean(sentInlineChip?.querySelector("svg"));
      // 点击已发送气泡内的行内短引用，验证定位并给源 AI 消息加脉冲高亮类（匹配点击坐标以通过 6px 拖拽防误触守卫）
      sentInlineChip?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      sentInlineChip?.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      await new Promise(r => setTimeout(r, 40));
      const sourceHighlighted = aiArticle.classList.contains("quote-locate-pulse");

      return {
        shortPlacement: shortRes.placement,
        longPlacement: longRes.placement,
        filePlacement: fileRes.placement,
        topBarHiddenAfterShort,
        inlineChipText: inlineChipAfterInsert?.textContent?.trim() || "",
        docText: docAfterShort.text,
        docInlineOffset: docAfterShort.inlineQuotes?.[0]?._offset ?? -1,
        topQuoteCount: state.quotedReferences.length,
        topBarVisibleAfterLong: !quotesBar.hidden && quotesBar.querySelectorAll(".quote-pill").length === 2,
        serializedPrompt: payload.prompt,
        serializedQuotesCount: payload.quotes.length,
        serializedInlineRange: inlinePayloadOnly[0]?.promptRange || null,
        draftTopQuotesCount: payload.composerDraft.quotes?.length || 0,
        draftInlineQuotesCount: payload.composerDraft.inlineQuotes?.length || 0,
        popoverOpened,
        inlineCountAfterRemove,
        topBarForInlineOnlyIsNull: topBarForInlineOnly === null,
        sentChipText,
        sentChipHasIcon,
        sourceHighlighted
      };
    })()`);

    assert.equal(result.shortPlacement, "inline", "单行短引用必须路由到行内");
    assert.equal(result.topBarHiddenAfterShort, true, "仅有行内短引用时顶部引用栏必须保持隐藏");
    assert.equal(result.inlineChipText, "暗色 2", "行内 chip 应直接展示极简引用文本");
    assert.equal(result.docText, "使用作为默认", "插入行内原子节点不得破坏前后纯文本");
    assert.equal(result.docInlineOffset, 2, "行内节点必须精确落在光标位置 offset=2 处");
    assert.equal(result.longPlacement, "top", "超过 60 字的长引用必须路由到顶部");
    assert.equal(result.filePlacement, "top", "带路径的文件引用必须路由到顶部");
    assert.equal(result.topQuoteCount, 2);
    assert.equal(result.topBarVisibleAfterLong, true, "顶部胶囊栏应展示 2 条块级引用");
    assert.equal(result.serializedPrompt, "使用「暗色 2」作为默认", "发送文本应自然形成「文字+引用+文字」零 XML 句式");
    assert.equal(result.serializedQuotesCount, 3, "顶层 quotes 应合并 2 条顶部引用 + 1 条行内引用");
    assert.deepEqual(result.serializedInlineRange, [2, 8], "行内引用 promptRange 必须精确指向「暗色 2」");
    assert.equal(result.draftTopQuotesCount, 2, "composerDraft.quotes 仅保存顶部引用");
    assert.equal(result.draftInlineQuotesCount, 1, "composerDraft.inlineQuotes 保存带 _offset 的行内引用");
    assert.equal(result.popoverOpened, true, "点击编辑区行内 chip 应打开预览浮层");
    assert.equal(result.inlineCountAfterRemove, 0, "点击预览浮层移除按钮应从编辑器删除对应行内 chip");
    assert.equal(result.topBarForInlineOnlyIsNull, true, "仅含行内引用的已发送气泡不得展示顶部引用栏");
    assert.equal(result.sentChipText, "暗色 2", "已发送气泡行内短引用应渲染紧凑微标");
    assert.equal(result.sentChipHasIcon, true, "已发送气泡行内短引用应带语义图标");
    assert.equal(result.sourceHighlighted, true, "点击已发送气泡内行内短引用必须定位并脉冲高亮源消息");

    // 7) 回归验证（2026-12-09 用户反馈 2 项）：
    //    a) 失焦后通过右键引用文件/短文本插入芯片，焦点与可见 DOM 光标必须准确落在芯片之后（末尾），真实键入文字紧跟芯片右侧；
    //    b) 行内短引用与行内 @文件气泡桌面端统一收紧为 <=200px，且采用确定宽度防止撑大 .user-bubble。
    await cdp.eval(`(async () => {
      const pmPrompt = await import("/features/composer/prosemirror-prompt.js");
      const promptEditor = await import("/features/composer/prompt-editor.js");
      const promptEl = document.getElementById("main-prompt");
      const ctrl = pmPrompt.getPromptPmView(promptEl);
      promptEditor.writePromptContent(promptEl, "测试引用后的焦点", [], false, null, {
        fileMentions: [],
        inlineQuotes: [],
        resetHistory: true
      });
      // 先聚焦到末尾形成真实的 DOM Selection，再模拟点击右键菜单导致编辑框失焦但浏览器 DOM Selection 仍留在「焦点」右侧
      promptEditor.focusPromptEditor(promptEl, { intent: "user-edit", requireFocusGuard: false, selectEnd: true });
      promptEl.blur();
      // 失焦态插入工作区文件提及芯片并同步回焦
      pmPrompt.insertPmFileMentionAtCaret(promptEl, { path: "docs/ui-components/conversation-and-composer-preview.html", isDir: false });
      promptEditor.focusPromptEditor(promptEl, { intent: "user-edit", requireFocusGuard: false, syncPmSelection: true });
      window.__caretCheckView = ctrl.view;
      window.__caretCheckPm = pmPrompt;
      window.__caretCheckEditor = promptEditor;
      window.__caretCheckPrompt = promptEl;
    })()`);
    await new Promise(r => setTimeout(r, 40));
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: "Z", key: "Z", unmodifiedText: "Z" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Z" });
    await new Promise(r => setTimeout(r, 40));

    const fileCaretResult = await cdp.eval(`(() => {
      const doc = window.__caretCheckView.state.doc;
      const extracted = window.__caretCheckPm.extractStateFromDoc(doc);
      // 接着再模拟失焦插入行内短引用芯片并回焦
      window.__caretCheckPrompt.blur();
      window.__caretCheckPm.insertPmInlineQuoteAtCaret(window.__caretCheckPrompt, {
        kind: "message",
        role: "assistant",
        text: "暗色 2"
      });
      window.__caretCheckEditor.focusPromptEditor(window.__caretCheckPrompt, {
        intent: "user-edit",
        requireFocusGuard: false,
        syncPmSelection: true
      });
      return {
        textAfterFileType: extracted.text,
        fileOffset: extracted.fileMentions?.[0]?._offset ?? -1,
        pmSelAfterInlineQuote: window.__caretCheckView.state.selection.from,
        pmDocEndAfterInlineQuote: window.__caretCheckView.state.doc.content.size - 1
      };
    })()`);
    await new Promise(r => setTimeout(r, 40));
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: "Y", key: "Y", unmodifiedText: "Y" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Y" });
    await new Promise(r => setTimeout(r, 40));

    const inlineAndWidthResult = await cdp.eval(`(async () => {
      const doc = window.__caretCheckView.state.doc;
      const extracted = window.__caretCheckPm.extractStateFromDoc(doc);
      const messagesEl = document.getElementById("main-messages");
      // 构造带 55 字行内短引用与长文件名 @提及 的已发送用户气泡，验证芯片 <=200px 且气泡不被未截断文本撑宽
      const longQuoteMsg = document.createElement("article");
      longQuoteMsg.className = "message user-message";
      longQuoteMsg.innerHTML = '<div class="user-bubble markdown"><p>请看<span class="inline-quote message-inline-quote"><span class="inline-quote-icon"></span><span class="inline-quote-label">这是一段接近六十个字符的短内容引用测试用来检测气泡宽度有没有被未截断宽度撑大</span></span>这里</p></div>';
      const longFileMsg = document.createElement("article");
      longFileMsg.className = "message user-message";
      longFileMsg.innerHTML = '<div class="user-bubble markdown"><p>请看<span class="inline-file message-file-mention"><span class="inline-file-icon"></span><span class="inline-file-name">conversation-and-composer-preview-very-long-filename.html</span></span>这里</p></div>';
      messagesEl.append(longQuoteMsg, longFileMsg);
      const qBubbleW = Math.round(longQuoteMsg.querySelector(".user-bubble").getBoundingClientRect().width);
      const qChipW = Math.round(longQuoteMsg.querySelector(".message-inline-quote").getBoundingClientRect().width);
      const fBubbleW = Math.round(longFileMsg.querySelector(".user-bubble").getBoundingClientRect().width);
      const fChipW = Math.round(longFileMsg.querySelector(".message-file-mention").getBoundingClientRect().width);
      return {
        textAfterInlineType: extracted.text,
        inlineOffset: extracted.inlineQuotes?.[0]?._offset ?? -1,
        qBubbleW, qChipW, fBubbleW, fChipW
      };
    })()`);

    assert.equal(fileCaretResult.textAfterFileType, "测试引用后的焦点 Z", "失焦插入文件芯片并回焦后，直接键入文字必须落在芯片右侧末尾而非芯片之前");
    assert.equal(fileCaretResult.fileOffset, 8, "文件芯片必须保持在「测试引用后的焦点」之后、新键入文字「Z」之前");
    assert.equal(fileCaretResult.pmSelAfterInlineQuote, fileCaretResult.pmDocEndAfterInlineQuote, "失焦插入行内短引用芯片后 ProseMirror 选区必须落在文档末尾");
    assert.equal(inlineAndWidthResult.textAfterInlineType, "测试引用后的焦点 ZY", "失焦插入行内短引用并回焦后，直接键入文字必须落在行内短引用芯片右侧末尾");
    assert.equal(inlineAndWidthResult.inlineOffset, 10, "行内短引用芯片必须保持在「Z」之后、新键入文字「Y」之前");
    assert.ok(inlineAndWidthResult.qChipW <= 200, `已发送行内短引用芯片宽度应 <= 200px，实际=${inlineAndWidthResult.qChipW}`);
    assert.ok(inlineAndWidthResult.fChipW <= 200, `已发送行内 @文件芯片宽度应 <= 200px，实际=${inlineAndWidthResult.fChipW}`);
    assert.ok(
      inlineAndWidthResult.qBubbleW <= 340,
      `含长行内短引用的 .user-bubble 不得被未截断文本撑大（旧 bug 为 ~593px），实际=${inlineAndWidthResult.qBubbleW}`,
    );
    assert.ok(
      inlineAndWidthResult.fBubbleW <= 340,
      `含长 @文件提及的 .user-bubble 不得被未截断文本撑大（旧 bug 为 ~578px），实际=${inlineAndWidthResult.fBubbleW}`,
    );
    assert.deepEqual(cdp.exceptions, [], `执行期间不应出现未捕获 JS 异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (browserPage) await browserPage.close();
    server.close();
  }
});
